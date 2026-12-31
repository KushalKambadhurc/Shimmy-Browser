/**
 * Pauses every HTTP request the browser makes during a guarded run and applies
 * decideRequest() before it is sent. Uses its own CDP connection.
 *
 * Known limits (keep in step with docs/SECURITY_SPEC.md):
 * - It guards the whole browser, so use a dedicated profile.
 * - Pages already open when a run starts can still open WebSockets.
 * - WebRTC and WebTransport are not intercepted.
 * - GET requests to allowed origins are not checked.
 * - The kind of action is not verified, only values and origins.
 * - Requests made after the run (plus a short grace period) are not checked.
 * - If this connection drops, Chrome releases paused requests.
 */
import { redactUrlForLog } from './cdp-request-observer'
import { type Decision, decideRequest } from './request-policy'
import type { TaskContract } from './task-contract'

export interface GuardRecord {
  timestamp: number
  method: string
  redactedUrl: string
  allow: boolean
  reason: Decision['reason'] | 'websocket_policy_failed' | 'target_unguarded'
}

export interface RequestGuard {
  readonly records: readonly GuardRecord[]
  close(): void
}

type Params = Record<string, unknown>

// Blocks ws: and wss: in documents and workers; Fetch cannot pause WebSockets.
const CONNECT_POLICY = 'connect-src http: https: data: blob:'
const SKIPPED_TARGET_URLS = /^(chrome-extension|chrome|devtools):/

let activeGuard = false

async function openSocket(cdpPort: number): Promise<WebSocket> {
  const response = await fetch(`http://127.0.0.1:${cdpPort}/json/version`)
  if (!response.ok) throw new Error(`CDP returned ${response.status}`)
  const { webSocketDebuggerUrl } = (await response.json()) as {
    webSocketDebuggerUrl?: string
  }
  if (!webSocketDebuggerUrl) throw new Error('CDP gave no debugger URL')
  const socket = new WebSocket(webSocketDebuggerUrl)
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CDP timeout')), 5000)
    socket.addEventListener('open', () => {
      clearTimeout(timer)
      resolve()
    })
    socket.addEventListener('error', () => {
      clearTimeout(timer)
      reject(new Error('CDP connection error'))
    })
  })
  return socket
}

export async function startRequestGuard(
  cdpPort: number | undefined,
  contract: TaskContract,
): Promise<RequestGuard> {
  if (!cdpPort) throw new Error('Request guard needs a CDP port')
  if (contract.status !== 'confirmed') {
    throw new Error('Request guard needs a confirmed contract')
  }
  if (activeGuard) throw new Error('Another guarded run is already active')
  activeGuard = true

  let socket: WebSocket
  try {
    socket = await openSocket(cdpPort)
  } catch (error) {
    activeGuard = false
    throw error
  }

  const records: GuardRecord[] = []
  const usedActions = new Set<number>()
  // An approved request paused by its page is paused again browser-wide.
  const approved = new Set<string>()
  const pending = new Map<
    number,
    { resolve: (v: Params) => void; reject: (e: Error) => void }
  >()
  const enabling: Promise<unknown>[] = []
  let nextId = 1

  const send = (method: string, params: Params = {}, sessionId?: string) =>
    new Promise<Params>((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      socket.send(JSON.stringify({ id, method, params, sessionId }))
    })
  const ignore = () => {}

  const record = (
    method: string,
    url: string,
    allow: boolean,
    reason: GuardRecord['reason'],
  ) =>
    records.push({
      timestamp: Date.now(),
      method,
      redactedUrl: redactUrlForLog(url),
      allow,
      reason,
    })

  const onRequest = (params: Params, sessionId?: string) => {
    const requestId = params.requestId as string
    if (SKIPPED_TARGET_URLS.test((params.request as { url: string }).url)) {
      void send('Fetch.continueRequest', { requestId }, sessionId).catch(
        () => {},
      )
      return
    }
    const request = params.request as {
      url: string
      method: string
      headers?: Record<string, string>
      postData?: string
      hasPostData?: boolean
    }
    const key = JSON.stringify([
      params.frameId,
      request.method,
      request.url,
      request.postData,
    ])
    if (!sessionId && approved.delete(key)) {
      void send('Fetch.continueRequest', { requestId }).catch(ignore)
      return
    }
    let decision: Decision
    try {
      decision = decideRequest(request, contract, usedActions)
    } catch {
      decision = { allow: false, reason: 'unverifiable' }
    }
    if (decision.actionIndex !== undefined) {
      usedActions.add(decision.actionIndex)
      if (sessionId) approved.add(key)
    }
    record(request.method, request.url, decision.allow, decision.reason)
    void (
      decision.allow
        ? send('Fetch.continueRequest', { requestId }, sessionId)
        : send(
            'Fetch.failRequest',
            { requestId, errorReason: 'BlockedByClient' },
            sessionId,
          )
    ).catch(ignore)
  }

  const onResponse = async (params: Params, sessionId?: string) => {
    const requestId = params.requestId as string
    if (SKIPPED_TARGET_URLS.test((params.request as { url: string }).url)) {
      void send('Fetch.continueRequest', { requestId }, sessionId).catch(
        () => {},
      )
      return
    }
    const request = params.request as { url: string; method: string }
    const status = params.responseStatusCode as number | undefined
    const type = params.resourceType as string
    const release = () =>
      send('Fetch.continueRequest', { requestId }, sessionId).catch(ignore)

    const mayOpenSockets = ['Document', 'Script', 'Other'].includes(type)
    const hasBody = status !== undefined && status !== 204 && status !== 304
    if (!mayOpenSockets || !hasBody || (status >= 300 && status < 400)) {
      await release()
      return
    }
    try {
      const { body, base64Encoded } = await send(
        'Fetch.getResponseBody',
        { requestId },
        sessionId,
      )
      // The body arrives decoded, so the encoding headers no longer apply.
      const headers = (
        (params.responseHeaders ?? []) as { name: string; value: string }[]
      ).filter((h) => !/^(content-encoding|content-length)$/i.test(h.name))
      await send(
        'Fetch.fulfillRequest',
        {
          requestId,
          responseCode: status,
          responseHeaders: [
            ...headers,
            { name: 'Content-Security-Policy', value: CONNECT_POLICY },
          ],
          body: base64Encoded
            ? body
            : Buffer.from(body as string).toString('base64'),
        },
        sessionId,
      )
    } catch {
      if (type !== 'Document') {
        await release()
        return
      }
      record(request.method, request.url, false, 'websocket_policy_failed')
      await send(
        'Fetch.failRequest',
        { requestId, errorReason: 'BlockedByClient' },
        sessionId,
      ).catch(ignore)
    }
  }

  const autoAttach = {
    autoAttach: true,
    waitForDebuggerOnStart: true,
    flatten: true,
  }

  const onAttached = (params: Params) => {
    const sessionId = params.sessionId as string
    const target = params.targetInfo as {
      targetId: string
      type: string
      url: string
    }
    const resume = () =>
      void send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(ignore)
    if (SKIPPED_TARGET_URLS.test(target.url)) {
      resume()
      return
    }
    void send('Target.setAutoAttach', autoAttach, sessionId).catch(ignore)
    // Dedicated workers have no Fetch domain; their page pauses their requests.
    if (target.type !== 'worker') {
      enabling.push(
        send(
          'Fetch.enable',
          {
            patterns: [
              { urlPattern: '*', requestStage: 'Request' },
              { urlPattern: '*', requestStage: 'Response' },
            ],
          },
          sessionId,
        ).catch(async () => {
          // Fail closed: a target that cannot be guarded is closed.
          record('-', target.url, false, 'target_unguarded')
          await send('Target.closeTarget', {
            targetId: target.targetId,
          }).catch(ignore)
        }),
      )
    }
    resume()
  }

  socket.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data))
    if (message.id) {
      const waiter = pending.get(message.id)
      pending.delete(message.id)
      if (message.error) waiter?.reject(new Error(message.error.message))
      else waiter?.resolve(message.result)
      return
    }
    if (message.method === 'Target.attachedToTarget') {
      onAttached(message.params)
    } else if (message.method === 'Fetch.requestPaused') {
      const { responseStatusCode, responseErrorReason } = message.params
      if (responseStatusCode !== undefined || responseErrorReason) {
        void onResponse(message.params, message.sessionId)
      } else {
        onRequest(message.params, message.sessionId)
      }
    }
  })

  const close = () => {
    activeGuard = false
    socket.close()
  }

  // Both levels are needed: browser-wide interception covers new pages before
  // they run, and attaching covers tabs that were already open.
  try {
    await send('Fetch.enable', {
      patterns: [
        { urlPattern: '*', requestStage: 'Request' },
        { urlPattern: '*', requestStage: 'Response' },
      ],
    })
    await send('Target.setAutoAttach', autoAttach)
    // Wait until the targets that already exist are guarded.
    await Promise.all(enabling)
  } catch (error) {
    close()
    throw error
  }

  return { records, close }
}
