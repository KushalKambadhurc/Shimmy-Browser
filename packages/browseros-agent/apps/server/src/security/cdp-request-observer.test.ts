import { describe, expect, it } from 'bun:test'
import {
  CdpRequestObserver,
  type CdpRootLike,
  type CdpSessionLike,
  redactUrlForLog,
} from './cdp-request-observer'

class MockCdpSession implements CdpSessionLike {
  private handlers = new Map<string, Array<(p: Record<string, unknown>) => void>>()
  public sentMethods: string[] = []
  public failNetworkEnable = false

  async send(method: string): Promise<unknown> {
    this.sentMethods.push(method)
    if (method === 'Network.enable' && this.failNetworkEnable) {
      throw new Error('Target closed or restricted')
    }
    return {}
  }

  on(event: string, handler: (params: Record<string, unknown>) => void): void {
    const list = this.handlers.get(event) ?? []
    list.push(handler)
    this.handlers.set(event, list)
  }

  emit(event: string, params: Record<string, unknown>): void {
    for (const handler of this.handlers.get(event) ?? []) {
      handler(params)
    }
  }
}

class MockCdpRoot extends MockCdpSession implements CdpRootLike {
  public sessions = new Map<string, MockCdpSession>()

  session(sessionId: string): CdpSessionLike {
    let s = this.sessions.get(sessionId)
    if (!s) {
      s = new MockCdpSession()
      this.sessions.set(sessionId, s)
    }
    return s
  }
}

describe('Phase 1: CdpRequestObserver (Observe Only)', () => {
  it('redacts query parameter values and fragments from URLs', () => {
    const redacted = redactUrlForLog(
      'https://example.com/callback?token=secret123&code=abc#access_token=xyz',
    )
    expect(redacted).toBe(
      'https://example.com/callback?token=[REDACTED]&code=[REDACTED]',
    )
    expect(redacted).not.toContain('secret123')
    expect(redacted).not.toContain('access_token')
  })

  it('observes requests across pages, iframes, and workers and correlates to actions', async () => {
    const root = new MockCdpRoot()
    const observer = new CdpRequestObserver({ postActionWindowMs: 1000 })
    await observer.start(root)

    expect(root.sentMethods).toContain('Target.setAutoAttach')

    // Attach page, iframe, and worker targets
    root.emit('Target.attachedToTarget', {
      sessionId: 's-page',
      targetInfo: { targetId: 't-page', type: 'page' },
    })
    root.emit('Target.attachedToTarget', {
      sessionId: 's-iframe',
      targetInfo: { targetId: 't-iframe', type: 'iframe' },
    })
    root.emit('Target.attachedToTarget', {
      sessionId: 's-worker',
      targetInfo: { targetId: 't-worker', type: 'service_worker' },
    })

    observer.beginAction('act-1', 'click')

    // Page request with redirect
    root.sessions.get('s-page')!.emit('Network.requestWillBeSent', {
      requestId: 'req-1',
      frameId: 'frame-1',
      type: 'Document',
      request: { url: 'https://a.test/go?secret=123', method: 'GET' },
    })
    root.sessions.get('s-page')!.emit('Network.requestWillBeSent', {
      requestId: 'req-1',
      frameId: 'frame-1',
      type: 'Document',
      request: { url: 'https://b.test/dest', method: 'GET' },
      redirectResponse: { url: 'https://a.test/go?secret=123' },
    })

    // Worker WebSocket
    root.sessions.get('s-worker')!.emit('Network.webSocketCreated', {
      requestId: 'ws-1',
      url: 'wss://stream.test/socket?auth=tok',
    })

    observer.endAction('act-1')

    const report = observer.getReport()
    expect(report.totalRequests).toBe(3)
    expect(report.tracedRequests).toBe(3)
    expect(report.redirectsObserved).toBe(1)
    expect(report.webSocketConnections).toBe(1)
    expect(report.requests.every((r) => !r.redactedUrl.includes('123'))).toBe(true)
    expect(report.requests.every((r) => !r.redactedUrl.includes('tok'))).toBe(true)
    expect(report.knownBlindSpots.length).toBeGreaterThan(0)
  })

  it('records uncapturable targets when Network.enable fails', async () => {
    const root = new MockCdpRoot()
    const observer = new CdpRequestObserver()
    await observer.start(root)

    const restricted = root.session('s-restricted') as MockCdpSession
    restricted.failNetworkEnable = true

    root.emit('Target.attachedToTarget', {
      sessionId: 's-restricted',
      targetInfo: { targetId: 't-chrome', type: 'page' },
    })

    // Allow microtask for Network.enable rejection
    await new Promise((r) => setTimeout(r, 10))

    const report = observer.getReport()
    expect(report.uncapturableTargets.length).toBe(1)
    expect(report.uncapturableTargets[0].targetId).toBe('t-chrome')
  })
})
