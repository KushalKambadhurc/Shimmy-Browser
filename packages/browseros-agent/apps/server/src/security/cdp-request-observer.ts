export type ObservedTargetType =
  | 'page'
  | 'iframe'
  | 'worker'
  | 'shared_worker'
  | 'service_worker'
  | 'other'

export interface RedactedRequestRecord {
  requestId: string
  sessionId: string
  targetId: string
  targetType: ObservedTargetType
  frameId?: string
  method: string
  /** Origin + pathname only; query values and fragments are redacted */
  redactedUrl: string
  resourceType?: string
  timestamp: number
  isWebSocket: boolean
  isRedirect: boolean
  redirectFromUrl?: string
  actionId?: string
  toolName?: string
  tracedToAction: boolean
  untracedReason?: string
}

export interface UncapturableTargetRecord {
  targetId: string
  targetType: string
  reason: string
  timestamp: number
}

export interface ObserverReport {
  totalRequests: number
  tracedRequests: number
  untracedRequests: number
  webSocketConnections: number
  redirectsObserved: number
  uncapturableTargets: UncapturableTargetRecord[]
  requests: RedactedRequestRecord[]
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

/**
 * Redacts query parameter values and URL fragments so secrets in URLs are never logged.
 */
export function redactUrlForLog(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    const keys = Array.from(parsed.searchParams.keys())
    const querySummary =
      keys.length > 0 ? `?${keys.map((k) => `${k}=[REDACTED]`).join('&')}` : ''
    return `${parsed.origin}${parsed.pathname}${querySummary}`
  } catch {
    // Non-standard or relative URL: strip everything after ? or #
    return rawUrl.split(/[?#]/)[0]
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
 * Attaches to pages, iframes, and workers via Target.setAutoAttach,
 * records Network.requestWillBeSent and Network.webSocketCreated,
 * correlates them to agent actions, and blocks nothing.
 */
export class CdpRequestObserver {
  private readonly attachedSessions = new Map<
    string,
    { targetId: string; targetType: ObservedTargetType }
  >()
  private readonly requests: RedactedRequestRecord[] = []
  private readonly uncapturableTargets: UncapturableTargetRecord[] = []
  private readonly actions: ActiveAction[] = []
  private readonly postActionWindowMs: number

  constructor(options: { postActionWindowMs?: number } = {}) {
    this.postActionWindowMs = options.postActionWindowMs ?? 1500
  }

  /**
   * Attach to the root CDP connection and auto-attach to all pages, frames, and workers.
   */
  async start(root: CdpRootLike): Promise<void> {
    root.on('Target.attachedToTarget', (params) => {
      const sessionId = params.sessionId as string | undefined
      const targetInfo = params.targetInfo as
        | { targetId?: string; type?: string }
        | undefined
      if (!sessionId || !targetInfo?.targetId) return

      const targetType = normalizeTargetType(targetInfo.type)
      this.attachedSessions.set(sessionId, {
        targetId: targetInfo.targetId,
        targetType,
      })

      const session = root.session(sessionId)
      this.wireSessionEvents(session, sessionId, targetInfo.targetId, targetType)
      void session.send('Network.enable', {}).catch((err: unknown) => {
        this.uncapturableTargets.push({
          targetId: targetInfo.targetId!,
          targetType: targetInfo.type ?? 'unknown',
          reason:
            err instanceof Error ? err.message : 'Network.enable failed',
          timestamp: Date.now(),
        })
      })
    })

    root.on('Target.detachedFromTarget', (params) => {
      const sessionId = params.sessionId as string | undefined
      if (sessionId) {
        this.attachedSessions.delete(sessionId)
      }
    })

    await root.send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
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
    const action = this.actions.find((a) => a.actionId === actionId && !a.endedAt)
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

      const redirectResponse = params.redirectResponse as
        | { url?: string }
        | undefined
      const now = Date.now()
      const matchedAction = this.findMatchingAction(now)

      this.requests.push({
        requestId: String(params.requestId ?? ''),
        sessionId,
        targetId,
        targetType,
        frameId: params.frameId ? String(params.frameId) : undefined,
        method: request.method ?? 'GET',
        redactedUrl: redactUrlForLog(request.url),
        resourceType: params.type ? String(params.type) : undefined,
        timestamp: now,
        isWebSocket: false,
        isRedirect: Boolean(redirectResponse),
        redirectFromUrl: redirectResponse?.url
          ? redactUrlForLog(redirectResponse.url)
          : undefined,
        actionId: matchedAction?.actionId,
        toolName: matchedAction?.toolName,
        tracedToAction: Boolean(matchedAction),
        untracedReason: matchedAction
          ? undefined
          : 'Outside active/recent agent action window (e.g. background timer or service worker sync)',
      })
    })

    session.on('Network.webSocketCreated', (params) => {
      const url = params.url as string | undefined
      if (!url) return

      const now = Date.now()
      const matchedAction = this.findMatchingAction(now)

      this.requests.push({
        requestId: String(params.requestId ?? ''),
        sessionId,
        targetId,
        targetType,
        method: 'WEBSOCKET',
        redactedUrl: redactUrlForLog(url),
        resourceType: 'WebSocket',
        timestamp: now,
        isWebSocket: true,
        isRedirect: false,
        actionId: matchedAction?.actionId,
        toolName: matchedAction?.toolName,
        tracedToAction: Boolean(matchedAction),
        untracedReason: matchedAction
          ? undefined
          : 'WebSocket opened outside active/recent agent action window',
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

  getReport(): ObserverReport {
    const tracedRequests = this.requests.filter((r) => r.tracedToAction).length
    const webSocketConnections = this.requests.filter((r) => r.isWebSocket).length
    const redirectsObserved = this.requests.filter((r) => r.isRedirect).length

    return {
      totalRequests: this.requests.length,
      tracedRequests,
      untracedRequests: this.requests.length - tracedRequests,
      webSocketConnections,
      redirectsObserved,
      uncapturableTargets: [...this.uncapturableTargets],
      requests: [...this.requests],
      knownBlindSpots: [
        'WebSocket frames (webSocketFrameSent/Received) after handshake are not HTTP requests and cannot be traced to individual DOM actions.',
        'Server-initiated 3xx redirects are only observed once the redirect fires; the destination is unknown beforehand.',
        'Requests triggered by background timers or service workers outside the post-action window are marked untraced.',
        'Restricted targets (e.g. chrome:// or closed targets) where Network.enable fails are recorded in uncapturableTargets.',
      ],
    }
  }
}
