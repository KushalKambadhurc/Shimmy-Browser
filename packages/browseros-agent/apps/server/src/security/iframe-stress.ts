// Compares what a local test server received with what CdpRequestObserver saw.
// Run from apps/server:  bun run src/security/iframe-stress.ts 100
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CdpRequestObserver } from './cdp-request-observer'

const CHROME =
  process.env.CHROME_PATH ??
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const ROUNDS = Number(process.argv[2] ?? 100)
const TAGS = ['top', 'oopif', 'mid', 'deep', 'late', 'worker']

let hits: string[] = []
const html = (body: string) =>
  new Response(body, { headers: { 'content-type': 'text/html' } })
const send = (tag: string) =>
  `<script>fetch('/api/${tag}', { method: 'POST' })</script>`

const server: {
  port: number | undefined
  stop: (closeActive?: boolean) => void
} = Bun.serve({
  port: 0,
  fetch(req): Response {
    const path = new URL(req.url).pathname
    const self: number | undefined = server.port
    if (path.startsWith('/api/')) {
      hits.push(path.slice(5))
      return new Response('ok')
    }
    if (path === '/oopif') return html(send('oopif'))
    if (path === '/late') return html(send('late'))
    if (path === '/deep') return html(send('deep'))
    if (path === '/nest') {
      return html(
        `${send('mid')}<iframe src="http://localhost:${self}/deep"></iframe>`,
      )
    }
    if (path === '/w.js') {
      return new Response(`fetch('/api/worker', { method: 'POST' })`, {
        headers: { 'content-type': 'application/javascript' },
      })
    }
    if (path !== '/') return new Response('', { status: 404 })
    const other = `http://127.0.0.1:${self}`
    return html(`${send('top')}
      <iframe src="${other}/oopif"></iframe>
      <iframe src="${other}/nest"></iframe>
      <script>
        new Worker('/w.js')
        setTimeout(() => {
          const f = document.createElement('iframe')
          f.src = '${other}/late'
          document.body.append(f)
        }, 100)
      </script>`)
  },
})

const profile = mkdtempSync(join(tmpdir(), 'shimmy-stress-'))
const chrome = spawn(CHROME, [
  '--headless=new',
  '--no-sandbox',
  '--remote-debugging-port=0',
  `--user-data-dir=${profile}`,
  'about:blank',
])
const wsUrl = await new Promise<string>((resolve, reject) => {
  setTimeout(() => reject(new Error('Chrome did not start')), 15000).unref()
  chrome.stderr.on('data', (d) => {
    const m = String(d).match(/DevTools listening on (ws:\S+)/)
    if (m?.[1]) resolve(m[1])
  })
})

const ws = new WebSocket(wsUrl)
await new Promise((r) => ws.addEventListener('open', r))

type Params = Record<string, unknown>
type Handler = (p: Params) => void
let nextId = 1
const pending = new Map<number, (v: unknown) => void>()
const handlers = new Map<string, Handler[]>()
const call = (method: string, params: Params = {}, sessionId?: string) =>
  new Promise<unknown>((resolve) => {
    const id = nextId++
    pending.set(id, resolve)
    ws.send(JSON.stringify({ id, method, params, sessionId }))
  })
const on = (key: string, h: Handler) =>
  handlers.set(key, [...(handlers.get(key) ?? []), h])
ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(String(ev.data))
  if (msg.id) return pending.get(msg.id)?.(msg.result)
  for (const h of handlers.get(`${msg.sessionId ?? ''}:${msg.method}`) ?? []) {
    h(msg.params ?? {})
  }
})

const observer = new CdpRequestObserver()
await observer.start({
  send: (m, p) => call(m, p),
  on: (e, h) => on(`:${e}`, h),
  session: (id) => ({
    send: (m, p) => call(m, p, id),
    on: (e, h) => on(`${id}:${e}`, h),
  }),
})

const notRecorded: Record<string, number> = {}
const neverSent: Record<string, number> = {}
for (let round = 1; round <= ROUNDS; round++) {
  hits = []
  observer.resetRun()
  const { targetId } = (await call('Target.createTarget', {
    url: `http://localhost:${server.port}/`,
  })) as { targetId: string }
  await new Promise((r) => setTimeout(r, 2500))
  const seen = observer.getReport().requests.map((r) => r.redactedUrl)
  for (const tag of TAGS) {
    const sent = hits.filter((h) => h === tag).length
    const recorded = seen.filter((u) => u.endsWith(`/api/${tag}`)).length
    if (sent === 0) neverSent[tag] = (neverSent[tag] ?? 0) + 1
    if (recorded < sent) {
      notRecorded[tag] = (notRecorded[tag] ?? 0) + 1
      console.log(`round ${round}: server got ${tag}, recorder missed it`)
    }
  }
  await call('Target.closeTarget', { targetId })
  if (round % 10 === 0) console.log(`${round}/${ROUNDS} rounds done`)
}

console.log('Rounds where the recorder MISSED a request:', notRecorded)
console.log('Rounds where the page NEVER SENT a request:', neverSent)
chrome.kill()
server.stop(true)
try {
  rmSync(profile, { recursive: true, force: true, maxRetries: 10 })
} catch {}
process.exit()
