import { describe, expect, it } from 'bun:test'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CdpRequestObserver,
  type CdpRootLike,
  type CdpSessionLike,
  withRequestObserver,
} from './cdp-request-observer'

const CHROME_PATH =
  process.env.BROWSEROS_CHROME_PATH ??
  process.env.CHROME_PATH ??
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'

class RawCdpClient implements CdpRootLike {
  private nextId = 1
  private pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >()
  private globalHandlers = new Map<
    string,
    Array<(p: Record<string, unknown>) => void>
  >()
  private sessionHandlers = new Map<
    string,
    Map<string, Array<(p: Record<string, unknown>) => void>>
  >()
  private sessionCache = new Map<string, CdpSessionLike>()

  constructor(private readonly ws: WebSocket) {
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data)) as {
        id?: number
        method?: string
        params?: Record<string, unknown>
        sessionId?: string
        result?: unknown
        error?: { message: string }
      }
      if (typeof msg.id === 'number') {
        const p = this.pending.get(msg.id)
        if (p) {
          this.pending.delete(msg.id)
          if (msg.error) p.reject(new Error(msg.error.message))
          else p.resolve(msg.result)
        }
        return
      }
      if (msg.method) {
        const params = msg.params ?? {}
        if (msg.sessionId) {
          const map = this.sessionHandlers.get(msg.sessionId)
          for (const h of map?.get(msg.method) ?? []) h(params)
        } else {
          for (const h of this.globalHandlers.get(msg.method) ?? []) h(params)
        }
      }
    })
  }

  send(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<unknown> {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP no reply: ${method}`))
      }, 5000)
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer)
          resolve(v)
        },
        reject: (e) => {
          clearTimeout(timer)
          reject(e)
        },
      })
      this.ws.send(JSON.stringify({ id, method, params, sessionId }))
    })
  }

  on(event: string, handler: (params: Record<string, unknown>) => void): void {
    const list = this.globalHandlers.get(event) ?? []
    list.push(handler)
    this.globalHandlers.set(event, list)
  }

  session(sessionId: string): CdpSessionLike {
    let cached = this.sessionCache.get(sessionId)
    if (!cached) {
      cached = {
        send: (method, params) => this.send(method, params, sessionId),
        on: (event, handler) => {
          let map = this.sessionHandlers.get(sessionId)
          if (!map) {
            map = new Map()
            this.sessionHandlers.set(sessionId, map)
          }
          const list = map.get(event) ?? []
          list.push(handler)
          map.set(event, list)
        },
      }
      this.sessionCache.set(sessionId, cached)
    }
    return cached
  }
}

describe('Phase 1 E2E: Real Chromium + Local Server', () => {
  it('observes background timer, cross-origin iframe, worker, popup, and WS send', async () => {
    const server: {
      port: number | undefined
      stop: (closeActive?: boolean) => void
    } = Bun.serve({
      port: 0,
      fetch(req, srv) {
        const url = new URL(req.url)
        if (url.pathname === '/ws') {
          if (srv.upgrade(req)) return undefined
          return new Response('WS upgrade failed', { status: 400 })
        }
        if (url.pathname === '/worker.js') {
          return new Response(
            `fetch('/api/from-worker?secret=w123').catch(()=>{});`,
            { headers: { 'Content-Type': 'application/javascript' } },
          )
        }
        if (url.pathname === '/iframe') {
          return new Response(
            `<script>fetch('/api/from-iframe?token=i123').catch(()=>{});</script>`,
            { headers: { 'Content-Type': 'text/html' } },
          )
        }
        if (url.pathname === '/popup') {
          return new Response(
            `<script>fetch('/api/from-popup?code=p123').catch(()=>{});</script>`,
            { headers: { 'Content-Type': 'text/html' } },
          )
        }
        if (url.pathname === '/') {
          const crossOrigin = `http://127.0.0.1:${server.port}/iframe`
          return new Response(
            `<!doctype html><html><body>
              <button id="btn" onclick="
                fetch('/api/from-click?a=1');
                const ws = new WebSocket('ws://localhost:${server.port}/ws');
                ws.onopen = () => ws.send('TOP_SECRET_WS_PAYLOAD');
                new Worker('/worker.js');
                window.open('/popup', '_blank');
              ">Go</button>
              <iframe src="${crossOrigin}"></iframe>
              <script>
                setTimeout(() => fetch('/api/from-timer?t=1'), 50);
              </script>
            </body></html>`,
            { headers: { 'Content-Type': 'text/html' } },
          )
        }
        return new Response('ok')
      },
      websocket: {
        message() {},
      },
    })

    const userDataDir = mkdtempSync(join(tmpdir(), 'shimmy-cdp-e2e-'))
    const chrome = spawn(
      CHROME_PATH,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-sandbox',
        '--remote-debugging-port=0',
        `--user-data-dir=${userDataDir}`,
        'about:blank',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    )

    try {
      const wsUrl = await new Promise<string>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error('Timed out waiting for DevTools WS URL')),
          10000,
        )
        chrome.stderr?.on('data', (chunk) => {
          const text = String(chunk)
          const match = text.match(/DevTools listening on (ws:\/\/[^\s]+)/)
          if (match) {
            clearTimeout(timeout)
            resolve(match[1])
          }
        })
      })

      const ws = new WebSocket(wsUrl)
      await new Promise<void>((resolve) =>
        ws.addEventListener('open', () => resolve()),
      )

      const cdp = new RawCdpClient(ws)
      const observer = new CdpRequestObserver({ postActionWindowMs: 1500 })
      await observer.start(cdp)

      const { targetId } = (await cdp.send('Target.createTarget', {
        url: `http://localhost:${server.port}/`,
      })) as { targetId: string }

      // Wait for page, iframe, and background timer to settle
      await new Promise((r) => setTimeout(r, 1200))

      // Trigger click action through the real tool wrapper (withRequestObserver)
      const wrappedTools = withRequestObserver(
        {
          click_button: {
            description: 'Click button',
            inputSchema: {} as never,
            execute: async () => {
              const { sessionId } = (await cdp.send('Target.attachToTarget', {
                targetId,
                flatten: true,
              })) as { sessionId: string }

              await cdp.session(sessionId).send('Runtime.evaluate', {
                expression: `
                  setTimeout(() => fetch('/api/from-timer-during-action?t=1'), 10);
                  document.getElementById('btn').click();
                `,
                userGesture: true,
              })
              await new Promise((r) => setTimeout(r, 1000))
              return 'clicked'
            },
          },
        },
        observer,
      )

      await wrappedTools.click_button.execute!({}, {} as never)

      const report = observer.getReport()
      const urls = report.requests.map((r) => r.redactedUrl)
      const timerReq = report.requests.find((r) =>
        r.redactedUrl.includes('/api/from-timer-during-action'),
      )

      expect(urls.some((u) => u.includes('/api/from-click'))).toBe(true)
      expect(urls.some((u) => u.includes('/api/from-iframe'))).toBe(true)
      expect(urls.some((u) => u.includes('/api/from-worker'))).toBe(true)
      expect(urls.some((u) => u.includes('/api/from-popup'))).toBe(true)
      expect(timerReq).toBeDefined()
      expect((timerReq?.attributionConfidence as string) !== 'confirmed').toBe(
        true,
      )
      expect(report.webSocketConnections).toBeGreaterThanOrEqual(1)
      expect(report.webSocketSendEvents).toBeGreaterThanOrEqual(1)
      expect(JSON.stringify(report)).not.toContain('TOP_SECRET_WS_PAYLOAD')
      expect(JSON.stringify(report)).not.toContain('w123')
      expect(JSON.stringify(report)).not.toContain('i123')

      ws.close()
    } finally {
      const exited = new Promise((r) => chrome.once('exit', r))
      if (chrome.exitCode === null) {
        chrome.kill()
        await Promise.race([exited, new Promise((r) => setTimeout(r, 3000))])
      }
      server.stop(true)
      try {
        rmSync(userDataDir, {
          recursive: true,
          force: true,
          maxRetries: 10,
          retryDelay: 200,
        })
      } catch (err) {
        console.warn('Temp profile not removed:', err)
      }
    }
  }, 60000)
})
