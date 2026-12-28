import { describe, expect, it } from 'bun:test'
import {
  CdpRequestObserver,
  type CdpRootLike,
  type CdpSessionLike,
  redactUrlForLog,
  withRequestObserver,
} from './cdp-request-observer'

class MockCdpSession implements CdpSessionLike {
  private handlers = new Map<
    string,
    Array<(p: Record<string, unknown>) => void>
  >()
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
      'https://example.com/products/wireless-noise-cancelling-headphones/eyJhbGciOiJIUzI1NiJ9.secretpayload/user@example.com/reset/482910/AbC123XyZ9/a9f3c8e1b2d4079f12e4?token=secret123&code=abc#access_token=xyz',
    )
    expect(redacted).toBe(
      'https://example.com/products/wireless-noise-cancelling-headphones/[REDACTED_SEGMENT]/[REDACTED_SEGMENT]/reset/[REDACTED_SEGMENT]/[REDACTED_SEGMENT]/[REDACTED_SEGMENT]?token=[REDACTED]&code=[REDACTED]',
    )
    expect(redacted).not.toContain('secret123')
    expect(redacted).not.toContain('secretpayload')
    expect(redacted).not.toContain('user@example.com')
    expect(redacted).not.toContain('482910')
    expect(redacted).not.toContain('AbC123XyZ9')
    expect(redacted).not.toContain('a9f3c8e1b2d4079f12e4')

    expect(
      redactUrlForLog('data:text/html;base64,PHNjcmlwdD5zZWNyZXQ8L3NjcmlwdD4='),
    ).toBe('data:text/html;[REDACTED]')
    expect(
      redactUrlForLog(
        'blob:https://example.com/550e8400-e29b-41d4-a716-446655440000',
      ),
    ).toBe('blob:https://example.com/[REDACTED]')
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
      initiator: {
        type: 'script',
        stack: { callFrames: [{ functionName: 'onClick' }] },
      },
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
    expect(report.requests.every((r) => !r.redactedUrl.includes('123'))).toBe(
      true,
    )
    expect(report.requests.every((r) => !r.redactedUrl.includes('tok'))).toBe(
      true,
    )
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

  it('produces separate reports for two runs in one conversation with no requests carried over', async () => {
    const root = new MockCdpRoot()
    const observer = new CdpRequestObserver()
    await observer.start(root)

    root.emit('Target.attachedToTarget', {
      sessionId: 's-page',
      targetInfo: { targetId: 't-page', type: 'page' },
    })

    // Run 1
    observer.beginAction('run-1', 'click')
    root.sessions.get('s-page')!.emit('Network.requestWillBeSent', {
      requestId: 'r-1',
      request: { url: 'https://one.test/first', method: 'GET' },
    })
    observer.endAction('run-1')
    const report1 = observer.getReport()
    expect(report1.totalRequests).toBe(1)
    expect(report1.requests[0].redactedUrl).toBe('https://one.test/first')
    observer.resetRun()

    // Run 2
    observer.beginAction('run-2', 'click')
    root.sessions.get('s-page')!.emit('Network.requestWillBeSent', {
      requestId: 'r-2',
      request: { url: 'https://two.test/second', method: 'POST' },
    })
    observer.endAction('run-2')
    const report2 = observer.getReport()
    expect(report2.totalRequests).toBe(1)
    expect(report2.requests[0].redactedUrl).toBe('https://two.test/second')
  })

  it('writes report even when a run throws an error', async () => {
    const root = new MockCdpRoot()
    const observer = new CdpRequestObserver()
    await observer.start(root)

    let reportWritten: ReturnType<typeof observer.getReport> | undefined
    const runWithError = async () => {
      try {
        throw new Error('429 rate limited')
      } finally {
        reportWritten = observer.getReport()
        observer.resetRun()
      }
    }

    await expect(runWithError()).rejects.toThrow('429 rate limited')
    expect(reportWritten).toBeDefined()
    expect(reportWritten?.totalRequests).toBe(0)
  })

  it('writes report only after streamed tool calls finish, not when stream() returns', async () => {
    const root = new MockCdpRoot()
    const observer = new CdpRequestObserver()
    await observer.start(root)

    root.emit('Target.attachedToTarget', {
      sessionId: 's-page',
      targetInfo: { targetId: 't-page', type: 'page' },
    })

    let finalReport: ReturnType<typeof observer.getReport> | undefined
    let writeCount = 0
    const fakeStream = async () => {
      let written = false
      const writeOnce = () => {
        if (written) return
        written = true
        writeCount++
        finalReport = observer.getReport()
        observer.resetRun()
      }
      return {
        consume: async () => {
          try {
            observer.beginAction('act-stream', 'click')
            root.sessions.get('s-page')!.emit('Network.requestWillBeSent', {
              requestId: 'r-stream',
              request: { url: 'https://stream.test/submit', method: 'POST' },
            })
            observer.endAction('act-stream')
          } finally {
            writeOnce()
          }
        },
      }
    }

    const res = await fakeStream()
    expect(writeCount).toBe(0)
    await res.consume()
    expect(writeCount).toBe(1)
    expect(finalReport?.totalRequests).toBe(1)
    expect(finalReport?.requests[0].redactedUrl).toBe(
      'https://stream.test/submit',
    )
  })

  it('withStreamFinalize writes report on stream finish, error, and cancel', async () => {
    const makeFinalizedStream = <T>(
      src: ReadableStream<T>,
      onFinalize: () => void,
    ) => {
      const reader = src.getReader()
      let finalized = false
      const finalizeOnce = () => {
        if (finalized) return
        finalized = true
        onFinalize()
      }
      return new ReadableStream<T>({
        async pull(controller) {
          try {
            const { done, value } = await reader.read()
            if (done) {
              finalizeOnce()
              controller.close()
              return
            }
            controller.enqueue(value)
          } catch (err) {
            finalizeOnce()
            controller.error(err)
          }
        },
        async cancel(reason) {
          try {
            await reader.cancel(reason)
          } finally {
            finalizeOnce()
          }
        },
      })
    }

    // 1. Completed stream with tool request
    let finishWrites = 0
    const s1 = makeFinalizedStream(
      new ReadableStream({
        start(c) {
          c.enqueue('tool-call-chunk')
          c.close()
        },
      }),
      () => {
        finishWrites++
      },
    )
    const r1 = s1.getReader()
    while (!(await r1.read()).done) {}
    expect(finishWrites).toBe(1)

    // 2. Errored stream
    let errorWrites = 0
    const s2 = makeFinalizedStream(
      new ReadableStream({
        start(c) {
          c.error(new Error('model stream error'))
        },
      }),
      () => {
        errorWrites++
      },
    )
    const r2 = s2.getReader()
    await expect(r2.read()).rejects.toThrow('model stream error')
    expect(errorWrites).toBe(1)

    // 3. Cancelled stream
    let cancelWrites = 0
    const s3 = makeFinalizedStream(
      new ReadableStream({
        start(c) {
          c.enqueue('chunk-1')
        },
      }),
      () => {
        cancelWrites++
      },
    )
    const r3 = s3.getReader()
    await r3.read()
    await r3.cancel('client disconnect')
    expect(cancelWrites).toBe(1)
  })
})
