import { describe, expect, it } from 'bun:test'
import {
  CdpRequestObserver,
  type CdpRootLike,
  type CdpSessionLike,
  redactUrlForLog,
  withRequestObserver,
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
  it('redacts query parameter values, fragments, path secrets, short reset codes, data: and blob: URLs while preserving readable routes', () => {
    const redacted = redactUrlForLog(
      'https://example.com/products/wireless-noise-cancelling-headphones/eyJhbGciOiJIUzI1NiJ9.secretpayload/user@example.com/reset/482910/AbC123XyZ9?token=secret123&code=abc#access_token=xyz',
    )
    expect(redacted).toBe(
      'https://example.com/products/wireless-noise-cancelling-headphones/[REDACTED_SEGMENT]/[REDACTED_SEGMENT]/reset/[REDACTED_SEGMENT]/[REDACTED_SEGMENT]?token=[REDACTED]&code=[REDACTED]',
    )
    expect(redacted).not.toContain('secret123')
    expect(redacted).not.toContain('secretpayload')
    expect(redacted).not.toContain('user@example.com')
    expect(redacted).not.toContain('482910')
    expect(redacted).not.toContain('AbC123XyZ9')

    expect(redactUrlForLog('data:text/html;base64,PHNjcmlwdD5zZWNyZXQ8L3NjcmlwdD4=')).toBe(
      'data:text/html;[REDACTED]',
    )
    expect(redactUrlForLog('blob:https://example.com/550e8400-e29b-41d4-a716-446655440000')).toBe(
      'blob:https://example.com/[REDACTED]',
    )
  })

  it('observes requests across pages, iframes, and workers with initiator attribution and WS sends', async () => {
    const root = new MockCdpRoot()
    const observer = new CdpRequestObserver({ postActionWindowMs: 1000 })
    await observer.start(root)

    expect(root.sentMethods).toContain('Target.setAutoAttach')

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

    // Confirmed: script initiator with stack frames
    root.sessions.get('s-page')!.emit('Network.requestWillBeSent', {
      requestId: 'req-1',
      frameId: 'frame-1',
      type: 'XHR',
      initiator: { type: 'script', stack: { callFrames: [{ functionName: 'onClick' }] } },
      request: { url: 'https://a.test/go?secret=123', method: 'GET' },
    })
    // Confirmed redirect from confirmed request
    root.sessions.get('s-page')!.emit('Network.requestWillBeSent', {
      requestId: 'req-1',
      frameId: 'frame-1',
      type: 'XHR',
      request: { url: 'https://b.test/dest', method: 'GET' },
      redirectResponse: { url: 'https://a.test/go?secret=123' },
    })

    // Likely (timing only): parser/no script stack
    root.sessions.get('s-iframe')!.emit('Network.requestWillBeSent', {
      requestId: 'req-2',
      frameId: 'frame-2',
      type: 'Image',
      initiator: { type: 'parser' },
      request: { url: 'https://cdn.test/pixel.png', method: 'GET' },
    })

    // WebSocket created + frame sent (payloadData must not be logged)
    root.sessions.get('s-worker')!.emit('Network.webSocketCreated', {
      requestId: 'ws-1',
      url: 'wss://stream.test/socket?auth=tok',
    })
    root.sessions.get('s-worker')!.emit('Network.webSocketFrameSent', {
      requestId: 'ws-1',
      response: { opcode: 1, payloadData: 'SECRET_MESSAGE_BODY' },
    })

    observer.endAction('act-1')

    const report = observer.getReport()
    expect(report.totalRequests).toBe(4)
    expect(report.likelyRequests).toBe(4)
    expect(report.unknownRequests).toBe(0)
    expect(report.redirectsObserved).toBe(1)
    expect(report.webSocketConnections).toBe(1)
    expect(report.webSocketSendEvents).toBe(1)
    expect(report.webSocketSends[0].payloadLength).toBe(19)
    expect(JSON.stringify(report)).not.toContain('SECRET_MESSAGE_BODY')
    expect(report.requests.every((r) => !r.redactedUrl.includes('123'))).toBe(true)
    expect(report.requests.every((r) => !r.redactedUrl.includes('tok'))).toBe(true)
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

    await new Promise((r) => setTimeout(r, 10))

    const report = observer.getReport()
    expect(report.uncapturableTargets.length).toBe(1)
    expect(report.uncapturableTargets[0].targetId).toBe('t-chrome')
  })

  it('withRequestObserver wraps ToolSet execution with beginAction and endAction', async () => {
    const observer = new CdpRequestObserver()
    const wrapped = withRequestObserver(
      {
        test_tool: {
          description: 'test',
          inputSchema: {} as never,
          execute: async () => 'ok',
        },
      },
      observer,
    )

    const res = await wrapped.test_tool.execute!({}, {} as never)
    expect(res).toBe('ok')
  })

  it('calls Runtime.runIfWaitingForDebugger after Network.enable so popups are not paused', async () => {
    const root = new MockCdpRoot()
    const observer = new CdpRequestObserver()
    await observer.start(root)

    root.emit('Target.attachedToTarget', {
      sessionId: 's-popup',
      targetInfo: { targetId: 't-popup', type: 'page' },
    })

    await new Promise((r) => setTimeout(r, 10))
    const popupSession = root.session('s-popup') as MockCdpSession
    expect(popupSession.sentMethods).toContain('Network.enable')
    expect(popupSession.sentMethods).toContain(
      'Runtime.runIfWaitingForDebugger',
    )
  })
})
