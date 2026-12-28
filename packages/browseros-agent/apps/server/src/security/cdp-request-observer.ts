import { randomUUID } from 'node:crypto'
import type { ToolSet } from 'ai'

export type ObservedTargetType =
  | 'page'
  | 'iframe'
  | 'worker'
  | 'shared_worker'
  | 'service_worker'
  | 'other'

export type AttributionConfidence = 'likely' | 'unknown'

export interface RedactedRequestRecord {
  requestId: string
  sessionId: string
  targetId: string
  targetType: ObservedTargetType
  frameId?: string
  method: string
  /** Origin + redacted pathname + redacted query keys; no fragments, no secret values */
  redactedUrl: string
  resourceType?: string
  initiatorType?: string
  timestamp: number
  isWebSocket: boolean
  isRedirect: boolean
  redirectFromUrl?: string
  actionId?: string
  toolName?: string
  attributionConfidence: AttributionConfidence
  untracedReason?: string
}

export interface WebSocketSendRecord {
  requestId: string
  sessionId: string
  targetId: string
  targetType: ObservedTargetType
  timestamp: number
  opcode: number
  payloadLength: number
  actionId?: string
  toolName?: string
  attributionConfidence: AttributionConfidence
}

export interface UncapturableTargetRecord {
  targetId: string
  targetType: string
  reason: string
  timestamp: number
}

export interface ObserverReport {
  totalRequests: number
  likelyRequests: number
  unknownRequests: number
  webSocketConnections: number
  webSocketSendEvents: number
  redirectsObserved: number
  uncapturableTargets: UncapturableTargetRecord[]
  requests: RedactedRequestRecord[]
  webSocketSends: WebSocketSendRecord[]
  knownBlindSpots: string[]
}

/**
 * Minimal CDP session interface compatible with @browseros/cdp-protocol ProtocolApi
 * and mockable in unit tests.
 */
export interface CdpSessionLike {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>
  on(event: string, handler: (params: Record<string, unknown>) => void): void
}

export interface CdpRootLike extends CdpSessionLike {
  session(sessionId: string): CdpSessionLike
}

interface ActiveAction {
  actionId: string
  toolName: string
  startedAt: number
  endedAt?: number
}

const JWT_SEGMENT = /^eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/
const UUID_SEGMENT =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const HEX_TOKEN_SEGMENT = /^[0-9a-f]{16,}$/i
const LOWER_ALNUM_TOKEN_SEGMENT = /^(?=.*[a-z])(?=.*\d)[a-z0-9]{16,}$/
const MIXED_TOKEN_SEGMENT =
  /^(?=.*[A-Z])(?=.*[a-z])(?=.*\d)[A-Za-z0-9\-._~+/=]{8,}$/
const SHORT_RESET_CODE_SEGMENT = /^\d{4,10}$/

function redactPathSegments(pathname: string): string {
  return pathname
    .split('/')
    .map((seg) => {
      if (!seg) return seg
      if (
        seg.includes('@') ||
        JWT_SEGMENT.test(seg) ||
        UUID_SEGMENT.test(seg) ||
        HEX_TOKEN_SEGMENT.test(seg) ||
        LOWER_ALNUM_TOKEN_SEGMENT.test(seg) ||
        MIXED_TOKEN_SEGMENT.test(seg) ||
        SHORT_RESET_CODE_SEGMENT.test(seg)
      ) {
        return '[REDACTED_SEGMENT]'
      }
      return seg
    })
    .join('/')
}

/**
 * Redacts query parameter values, fragments, data:/blob: payloads,
 * and secret-like path segments so secrets in URLs are never logged.
 */
export function redactUrlForLog(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  if (/^data:/i.test(trimmed)) {
    const mimeMatch = trimmed.match(/^data:([^;,]+)/i)
    const mime = mimeMatch ? mimeMatch[1] : 'opaque'
    return `data:${mime};[REDACTED]`
  }
  if (/^blob:/i.test(trimmed)) {
    try {
      const inner = new URL(trimmed.slice(5))
      return `blob:${inner.origin}/[REDACTED]`
    } catch {
      return 'blob:[REDACTED]'
    }
  }

  try {
    const parsed = new URL(trimmed)
    const redactedPath = redactPathSegments(parsed.pathname)
    const keys = Array.from(parsed.searchParams.keys())
    const querySummary =
      keys.length > 0 ? `?${keys.map((k) => `${k}=[REDACTED]`).join('&')}` : ''
    return `${parsed.origin}${redactedPath}${querySummary}`
  } catch {
    return redactPathSegments(trimmed.split(/[?#]/)[0])
  }
}

function normalizeTargetType(rawType?: string): ObservedTargetType {
  if (
    rawType === 'page' ||
    rawType === 'iframe' ||
    rawType === 'worker' ||
    rawType === 'shared_worker' ||
    rawType === 'service_worker'
  ) {
    return rawType
  }
  return 'other'
}

/**
 * Phase 1: Observe-only CDP request recorder.
 * Recursively attaches to pages, iframes, and workers via Target.setAutoAttach,
 * records Network.requestWillBeSent and Network.webSocketFrameSent,
 * attributes requests using CDP initiator data + action windows, and blocks nothing.
 */
export class CdpRequestObserver {
  private readonly attachedSessions = new Map<
    string,
    { targetId: string; targetType: ObservedTargetType }
  >()
  private readonly requests: RedactedRequestRecord[] = []
  private readonly webSocketSends: WebSocketSendRecord[] = []
  private readonly uncapturableTargets: UncapturableTargetRecord[] = []
  private readonly actions: ActiveAction[] = []
  private readonly postActionWindowMs: number

  constructor(options: { postActionWindowMs?: number } = {}) {
    this.postActionWindowMs = options.postActionWindowMs ?? 1500
  }

  /**
   * Attach to the root CDP connection and recursively auto-attach to all
   * pages, frames, popups, and workers.
   */
  async start(root: CdpRootLike): Promise<void> {
    this.listenForTargetAttach(root, root)
    await root.send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
    })
  }

  private listenForTargetAttach(
    emitter: CdpSessionLike,
    root: CdpRootLike,
  ): void {
    emitter.on('Target.attachedToTarget', (params) => {
      const sessionId = params.sessionId as string | undefined
      const targetInfo = params.targetInfo as
        | { targetId?: string; type?: string }
        | undefined
      if (!sessionId || !targetInfo?.targetId) return
      if (this.attachedSessions.has(sessionId)) return

      const targetType = normalizeTargetType(targetInfo.type)
      this.attachedSessions.set(sessionId, {
        targetId: targetInfo.targetId,
        targetType,
      })

      const session = root.session(sessionId)
      this.wireSessionEvents(
        session,
        sessionId,
        targetInfo.targetId,
        targetType,
      )

      // Recursively auto-attach, enable Network, and resume back to back without awaiting
      this.listenForTargetAttach(session, root)
      void session
        .send('Target.setAutoAttach', {
          autoAttach: true,
          waitForDebuggerOnStart: true,
          flatten: true,
        })
        .catch(() => {
          // Some targets (e.g. dedicated workers) do not support Target.setAutoAttach
        })

      void session.send('Network.enable', {}).catch((err: unknown) => {
        this.uncapturableTargets.push({
          targetId: targetInfo.targetId!,
          targetType: targetInfo.type ?? 'unknown',
          reason: err instanceof Error ? err.message : 'Network.enable failed',
          timestamp: Date.now(),
        })
      })

      void session.send('Runtime.runIfWaitingForDebugger', {}).catch(() => {})
    })

    emitter.on('Target.detachedFromTarget', (params) => {
      const sessionId = params.sessionId as string | undefined
      if (sessionId) {
        this.attachedSessions.delete(sessionId)
      }
    })
  }

  beginAction(actionId: string, toolName: string): void {
    this.actions.push({
      actionId,
      toolName,
      startedAt: Date.now(),
    })
  }

  endAction(actionId: string): void {
    const action = this.actions.find(
      (a) => a.actionId === actionId && !a.endedAt,
    )
    if (action) {
      action.endedAt = Date.now()
    }
  }

  private wireSessionEvents(
    session: CdpSessionLike,
    sessionId: string,
    targetId: string,
    targetType: ObservedTargetType,
  ): void {
    session.on('Network.requestWillBeSent', (params) => {
      const request = params.request as
        | { url?: string; method?: string }
        | undefined
      if (!request?.url) return

      const requestId = String(params.requestId ?? '')
      const redirectResponse = params.redirectResponse as
        | { url?: string }
        | undefined
      const initiator = params.initiator as
        | { type?: string; stack?: { callFrames?: unknown[] }; url?: string }
        | undefined
      const resourceType = params.type ? String(params.type) : undefined
      const now = Date.now()
      const matchedAction = this.findMatchingAction(now)

      const attributionConfidence: AttributionConfidence = matchedAction
        ? 'likely'
        : 'unknown'

      this.requests.push({
        requestId,
        sessionId,
        targetId,
        targetType,
        frameId: params.frameId ? String(params.frameId) : undefined,
        method: request.method ?? 'GET',
        redactedUrl: redactUrlForLog(request.url),
        resourceType,
        initiatorType: initiator?.type,
        timestamp: now,
        isWebSocket: false,
        isRedirect: Boolean(redirectResponse),
        redirectFromUrl: redirectResponse?.url
          ? redactUrlForLog(redirectResponse.url)
          : undefined,
        actionId: matchedAction?.actionId,
        toolName: matchedAction?.toolName,
        attributionConfidence,
        untracedReason:
          attributionConfidence === 'unknown'
            ? 'Outside active/recent agent action window'
            : undefined,
      })
    })

    session.on('Network.webSocketCreated', (params) => {
      const url = params.url as string | undefined
      if (!url) return

      const requestId = String(params.requestId ?? '')
      const initiator = params.initiator as
        | { type?: string; stack?: { callFrames?: unknown[] } }
        | undefined
      const now = Date.now()
      const matchedAction = this.findMatchingAction(now)
      const attributionConfidence: AttributionConfidence = matchedAction
        ? 'likely'
        : 'unknown'

      this.requests.push({
        requestId,
        sessionId,
        targetId,
        targetType,
        method: 'WEBSOCKET',
        redactedUrl: redactUrlForLog(url),
        resourceType: 'WebSocket',
        initiatorType: initiator?.type,
        timestamp: now,
        isWebSocket: true,
        isRedirect: false,
        actionId: matchedAction?.actionId,
        toolName: matchedAction?.toolName,
        attributionConfidence,
        untracedReason:
          attributionConfidence === 'unknown'
            ? 'WebSocket opened outside active/recent agent action window'
            : undefined,
      })
    })

    session.on('Network.webSocketFrameSent', (params) => {
      const response = params.response as
        | { opcode?: number; payloadData?: string }
        | undefined
      const now = Date.now()
      const matchedAction = this.findMatchingAction(now)

      // Never log payloadData; only record metadata and length
      this.webSocketSends.push({
        requestId: String(params.requestId ?? ''),
        sessionId,
        targetId,
        targetType,
        timestamp: now,
        opcode: typeof response?.opcode === 'number' ? response.opcode : 1,
        payloadLength:
          typeof response?.payloadData === 'string'
            ? response.payloadData.length
            : 0,
        actionId: matchedAction?.actionId,
        toolName: matchedAction?.toolName,
        attributionConfidence: matchedAction ? 'likely' : 'unknown',
      })
    })
  }

  private findMatchingAction(timestamp: number): ActiveAction | undefined {
    for (let i = this.actions.length - 1; i >= 0; i--) {
      const action = this.actions[i]
      if (timestamp < action.startedAt) continue
      if (
        action.endedAt === undefined ||
        timestamp - action.endedAt <= this.postActionWindowMs
      ) {
        return action
      }
    }
    return undefined
  }

  resetRun(): void {
    this.requests.length = 0
    this.webSocketSends.length = 0
    this.uncapturableTargets.length = 0
    this.actions.length = 0
  }

  getReport(): ObserverReport {
    const likelyRequests = this.requests.filter(
      (r) => r.attributionConfidence === 'likely',
    ).length
    const unknownRequests = this.requests.filter(
      (r) => r.attributionConfidence === 'unknown',
    ).length

    return {
      totalRequests: this.requests.length,
      likelyRequests,
      unknownRequests,
      webSocketConnections: this.requests.filter((r) => r.isWebSocket).length,
      webSocketSendEvents: this.webSocketSends.length,
      redirectsObserved: this.requests.filter((r) => r.isRedirect).length,
      uncapturableTargets: [...this.uncapturableTargets],
      requests: [...this.requests],
      webSocketSends: [...this.webSocketSends],
      knownBlindSpots: [
        'New targets are briefly paused (waitForDebuggerOnStart: true) until Network.enable completes and Runtime.runIfWaitingForDebugger resumes them.',
        'WebSocket send events are recorded with payloadLength and opcode only (no contents); attributing individual frames to a specific DOM cause is timing-only (likely/unknown).',
        'Server-initiated 3xx redirects are only observed once the redirect fires; the destination is unknown beforehand.',
        'Background timers firing during an action window can be labeled likely (timing only) if they share the window without a distinct initiator.',
        'Restricted targets (e.g. chrome:// or closed targets) where Network.enable fails are recorded in uncapturableTargets.',
      ],
    }
  }
}

/**
 * Observe-only wrapper for AI SDK ToolSet: calls beginAction/endAction around
 * every real agent tool execution without altering or blocking execution.
 */
export function withRequestObserver(
  tools: ToolSet,
  observer?: CdpRequestObserver,
): ToolSet {
  if (!observer) return tools
  const wrapped: ToolSet = {}
  for (const [name, t] of Object.entries(tools)) {
    const originalExecute = t.execute
    wrapped[name] = {
      ...t,
      execute: originalExecute
        ? async (...args: Parameters<NonNullable<typeof originalExecute>>) => {
            const actionId = randomUUID()
            observer.beginAction(actionId, name)
            try {
              return await originalExecute(...args)
            } finally {
              observer.endAction(actionId)
            }
          }
        : undefined,
    }
  }
  return wrapped
}

/**
 * Opens a separate WebSocket CDP connection to the running browser on cdpPort,
 * starts CdpRequestObserver, and returns a close() handle to detach/close it.
 */
export async function connectObserverToBrowserCdp(cdpPort: number): Promise<{
  observer: CdpRequestObserver
  close: () => void
}> {
  const versionRes = await fetch(`http://127.0.0.1:${cdpPort}/json/version`)
  if (!versionRes.ok) {
    throw new Error(`CDP /json/version returned ${versionRes.status}`)
  }
  const { webSocketDebuggerUrl } = (await versionRes.json()) as {
    webSocketDebuggerUrl?: string
  }
  if (!webSocketDebuggerUrl) {
    throw new Error('Missing webSocketDebuggerUrl from CDP /json/version')
  }

  const ws = new WebSocket(webSocketDebuggerUrl)
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(
      () => reject(new Error('Timed out connecting observer CDP WebSocket')),
      5000,
    )
    ws.addEventListener('open', () => {
      clearTimeout(t)
      resolve()
    })
    ws.addEventListener('error', () => {
      clearTimeout(t)
      reject(new Error('Observer CDP WebSocket connection error'))
    })
  })

  let nextId = 1
  const pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >()
  const globalHandlers = new Map<
    string,
    Array<(p: Record<string, unknown>) => void>
  >()
  const sessionHandlers = new Map<
    string,
    Map<string, Array<(p: Record<string, unknown>) => void>>
  >()
  const sessionCache = new Map<string, CdpSessionLike>()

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
      const p = pending.get(msg.id)
      if (p) {
        pending.delete(msg.id)
        if (msg.error) p.reject(new Error(msg.error.message))
        else p.resolve(msg.result)
      }
      return
    }
    if (msg.method) {
      const params = msg.params ?? {}
      if (msg.sessionId) {
        const map = sessionHandlers.get(msg.sessionId)
        for (const h of map?.get(msg.method) ?? []) h(params)
      } else {
        for (const h of globalHandlers.get(msg.method) ?? []) h(params)
      }
    }
  })

  const send = (
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<unknown> => {
    const id = nextId++
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params, sessionId }))
    })
  }

  const root: CdpRootLike = {
    send: (method, params) => send(method, params),
    on: (event, handler) => {
      const list = globalHandlers.get(event) ?? []
      list.push(handler)
      globalHandlers.set(event, list)
    },
    session: (sessionId: string) => {
      let cached = sessionCache.get(sessionId)
      if (!cached) {
        cached = {
          send: (method, params) => send(method, params, sessionId),
          on: (event, handler) => {
            let map = sessionHandlers.get(sessionId)
            if (!map) {
              map = new Map()
              sessionHandlers.set(sessionId, map)
            }
            const list = map.get(event) ?? []
            list.push(handler)
            map.set(event, list)
          },
        }
        sessionCache.set(sessionId, cached)
      }
      return cached
    },
  }

  const observer = new CdpRequestObserver()
  await observer.start(root)

  return {
    observer,
    close: () => {
      try {
        ws.close()
      } catch {
        // Ignore close errors
      }
    },
  }
}
