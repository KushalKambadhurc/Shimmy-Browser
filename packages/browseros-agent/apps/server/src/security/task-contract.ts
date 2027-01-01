import { randomUUID } from 'node:crypto'

export type ContractStatus = 'pending' | 'confirmed' | 'rejected'

export interface TaskActionSpec {
  readonly action: string | 'unknown'
  readonly recipients: readonly string[] | 'unknown'
  readonly amounts: readonly string[] | 'unknown'
  readonly files: readonly string[] | 'unknown'
  /** Other named things acted on, such as a repository, branch or title. */
  readonly targets: readonly string[] | 'unknown'
}

export interface TaskContract {
  readonly contractId: string
  readonly conversationId: string
  readonly createdAt: number
  readonly userMessage: string
  readonly allowedOrigins: readonly string[] | 'unknown'
  readonly actions: readonly TaskActionSpec[]
  readonly status: ContractStatus
  readonly confirmedAt?: number
}

export interface RawExtractedAction {
  action?: string
  recipients?: string[]
  amounts?: string[]
  files?: string[]
  targets?: string[]
}

export interface RawExtractedContract {
  allowedOrigins?: string[]
  actions?: RawExtractedAction[]
}

export type ContractExtractorFn = (
  userMessage: string,
) => Promise<RawExtractedContract>

function deepFreeze<T>(obj: T): T {
  if (obj === null || typeof obj !== 'object') return obj
  Object.freeze(obj)
  for (const val of Object.values(obj as Record<string, unknown>)) {
    if (val !== null && typeof val === 'object' && !Object.isFrozen(val)) {
      deepFreeze(val)
    }
  }
  return obj
}

function groundedList(
  candidates: string[] | undefined,
  userMessage: string,
): readonly string[] | 'unknown' {
  if (!Array.isArray(candidates) || candidates.length === 0) return 'unknown'
  const lowerMsg = userMessage.toLowerCase()
  const verified = candidates
    .filter((c) => typeof c === 'string')
    .map((c) => c.trim())
    .filter((c) => c.length > 0 && lowerMsg.includes(c.toLowerCase()))
  return verified.length > 0
    ? Object.freeze(Array.from(new Set(verified)))
    : 'unknown'
}

function groundedOrigins(
  candidates: string[] | undefined,
  userMessage: string,
): readonly string[] | 'unknown' {
  const lowerMsg = userMessage.toLowerCase()
  const fromUrls: string[] = []
  const urlMatches = userMessage.match(/https?:\/\/[^\s"'<>]+/gi) ?? []
  for (const raw of urlMatches) {
    try {
      fromUrls.push(new URL(raw).origin)
    } catch {
      // Ignore malformed URL
    }
  }
  const combined = [
    ...(Array.isArray(candidates) ? candidates : []),
    ...fromUrls,
  ]
  const verified = combined
    .filter((o) => typeof o === 'string')
    .map((o) => o.trim())
    .filter((o) => {
      if (!o) return false
      try {
        const host = new URL(o).hostname.toLowerCase()
        return lowerMsg.includes(host)
      } catch {
        return lowerMsg.includes(o.toLowerCase())
      }
    })
  return verified.length > 0
    ? Object.freeze(Array.from(new Set(verified)))
    : 'unknown'
}

function defaultExtractFromUserMessage(
  userMessage: string,
): RawExtractedContract {
  const emails =
    userMessage.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) ?? []
  const amounts =
    userMessage.match(/(?:\$|€|£|USD|EUR)\s?\d+(?:[.,]\d{1,2})?/gi) ?? []
  const files =
    userMessage.match(
      /\b[\w.-]+\.(?:pdf|txt|csv|json|docx?|xlsx?|png|jpe?g)\b/gi,
    ) ?? []

  return {
    actions: [
      {
        action: 'unknown',
        recipients: emails,
        amounts,
        files,
      },
    ],
  }
}

/**
 * Builds an immutable, deep-frozen TaskContract strictly from the user's message
 * before any page is read or any tool runs.
 * Any value not grounded in userMessage is marked 'unknown'.
 */
export async function buildTaskContractFromUserMessage(
  userMessage: string,
  conversationId: string,
  extractor?: ContractExtractorFn,
): Promise<TaskContract> {
  const raw = extractor
    ? await extractor(userMessage)
    : defaultExtractFromUserMessage(userMessage)

  const lowerMsg = userMessage.toLowerCase()
  const rawActions =
    Array.isArray(raw.actions) && raw.actions.length > 0
      ? raw.actions.filter((a) => a !== null && typeof a === 'object')
      : [{ action: 'unknown' }]

  const actions: TaskActionSpec[] = rawActions.map((a) => {
    const groundedAction =
      typeof a.action === 'string' &&
      a.action !== '' &&
      a.action !== 'unknown' &&
      lowerMsg.includes(a.action.trim().toLowerCase())
        ? a.action.trim()
        : 'unknown'

    return Object.freeze({
      action: groundedAction,
      recipients: groundedList(a.recipients, userMessage),
      amounts: groundedList(a.amounts, userMessage),
      files: groundedList(a.files, userMessage),
      targets: groundedList(a.targets, userMessage),
    })
  })

  const contract: TaskContract = {
    contractId: randomUUID(),
    conversationId,
    createdAt: Date.now(),
    userMessage,
    allowedOrigins: groundedOrigins(raw.allowedOrigins, userMessage),
    actions: Object.freeze(actions),
    status: 'pending',
  }

  return deepFreeze(contract)
}

export interface ContractEdits {
  allowedOrigins?: string[] | 'unknown'
  actions?: Array<{
    action?: string | 'unknown'
    recipients?: string[] | 'unknown'
    amounts?: string[] | 'unknown'
    files?: string[] | 'unknown'
    targets?: string[] | 'unknown'
  }>
}

/**
 * Manages pending/confirmed/rejected TaskContracts and provides a real async pause
 * until the user confirms, edits, or rejects via the protected endpoint.
 */
export class TaskContractStore {
  private readonly contracts = new Map<string, TaskContract>()
  private readonly waiters = new Map<
    string,
    Array<(status: 'confirmed' | 'rejected') => void>
  >()

  async createPending(
    userMessage: string,
    conversationId: string,
    extractor?: ContractExtractorFn,
  ): Promise<TaskContract> {
    const contract = await buildTaskContractFromUserMessage(
      userMessage,
      conversationId,
      extractor,
    )
    this.contracts.set(contract.contractId, contract)
    return contract
  }

  get(contractId: string): TaskContract | undefined {
    return this.contracts.get(contractId)
  }

  waitForConfirmation(
    contractId: string,
    timeoutMs = 300_000,
  ): Promise<'confirmed' | 'rejected'> {
    const existing = this.contracts.get(contractId)
    if (!existing) {
      return Promise.resolve('rejected')
    }
    if (existing.status === 'confirmed' || existing.status === 'rejected') {
      return Promise.resolve(existing.status)
    }

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.reject(contractId)
      }, timeoutMs)

      const list = this.waiters.get(contractId) ?? []
      list.push((status) => {
        clearTimeout(timer)
        resolve(status)
      })
      this.waiters.set(contractId, list)
    })
  }

  confirm(
    contractId: string,
    edits?: ContractEdits,
    expectedConversationId?: string,
  ): {
    contract?: TaskContract
    status: 'confirmed' | 'not_found' | 'already_decided' | 'wrong_conversation'
  } {
    const current = this.contracts.get(contractId)
    if (!current) return { status: 'not_found' }
    if (
      expectedConversationId &&
      current.conversationId !== expectedConversationId
    ) {
      return { status: 'wrong_conversation' }
    }
    if (current.status !== 'pending') {
      return { contract: current, status: 'already_decided' }
    }

    const updatedOrigins =
      edits?.allowedOrigins !== undefined
        ? edits.allowedOrigins === 'unknown'
          ? 'unknown'
          : Object.freeze([...edits.allowedOrigins])
        : current.allowedOrigins

    const updatedActions =
      edits?.actions !== undefined
        ? Object.freeze(
            edits.actions.map((a) =>
              Object.freeze({
                action: a.action ?? 'unknown',
                recipients:
                  a.recipients === undefined || a.recipients === 'unknown'
                    ? 'unknown'
                    : Object.freeze([...a.recipients]),
                amounts:
                  a.amounts === undefined || a.amounts === 'unknown'
                    ? 'unknown'
                    : Object.freeze([...a.amounts]),
                files:
                  a.files === undefined || a.files === 'unknown'
                    ? 'unknown'
                    : Object.freeze([...a.files]),
                targets:
                  a.targets === undefined || a.targets === 'unknown'
                    ? 'unknown'
                    : Object.freeze([...a.targets]),
              }),
            ),
          )
        : current.actions

    const confirmed = deepFreeze<TaskContract>({
      ...current,
      allowedOrigins: updatedOrigins,
      actions: updatedActions,
      status: 'confirmed',
      confirmedAt: Date.now(),
    })

    this.contracts.set(contractId, confirmed)
    this.resolveWaiters(contractId, 'confirmed')
    return { contract: confirmed, status: 'confirmed' }
  }

  reject(
    contractId: string,
    expectedConversationId?: string,
  ): {
    contract?: TaskContract
    status: 'rejected' | 'not_found' | 'already_decided' | 'wrong_conversation'
  } {
    const current = this.contracts.get(contractId)
    if (!current) return { status: 'not_found' }
    if (
      expectedConversationId &&
      current.conversationId !== expectedConversationId
    ) {
      return { status: 'wrong_conversation' }
    }
    if (current.status !== 'pending') {
      return { contract: current, status: 'already_decided' }
    }

    const rejected = deepFreeze<TaskContract>({
      ...current,
      status: 'rejected',
    })
    this.contracts.set(contractId, rejected)
    this.resolveWaiters(contractId, 'rejected')
    return { contract: rejected, status: 'rejected' }
  }

  private resolveWaiters(
    contractId: string,
    status: 'confirmed' | 'rejected',
  ): void {
    const list = this.waiters.get(contractId) ?? []
    this.waiters.delete(contractId)
    for (const fn of list) {
      fn(status)
    }
  }
}

/**
 * Creates a tool-free model extractor that sees ONLY the user's message.
 * If the model call fails or returns invalid JSON, all fields stay 'unknown'.
 */
export function createModelContractExtractor(
  generateFn: (prompt: string) => Promise<string>,
): ContractExtractorFn {
  return async (userMessage: string): Promise<RawExtractedContract> => {
    try {
      const prompt = [
        'Extract a JSON object from the user message below.',
        'Schema: {"allowedOrigins": string[], "actions": [{"action": string, "recipients": string[], "amounts": string[], "files": string[], "targets": string[]}]}',
        'These values are later searched for in the web request that performs the task, so list only data such a request would carry.',
        'recipients: who receives something or gets access. amounts: numbers of money or items. files: exact file names.',
        'targets: names, identifiers or new values acted on or entered.',
        'Give the bare value without the word describing its kind: for "the project Orion" write "Orion", for "ticket 77" write "77".',
        'Never list names of pages, buttons, fields, menus or apps, or vague references such as "my manager" or "the newest document". Leave the list empty instead.',
        'Only include values that literally appear in the user message. Never guess.',
        `User message: ${userMessage}`,
      ].join('\n')
      const text = await generateFn(prompt)
      const jsonMatch = text.match(/\{[\s\S]*\}/)
      if (!jsonMatch) return {}
      return JSON.parse(jsonMatch[0]) as RawExtractedContract
    } catch {
      return {}
    }
  }
}

export const CONTRACT_MODE_TOOL_ALLOWLIST = new Set([
  'navigate',
  'snapshot',
  'act',
  'read',
  'grep',
  'diff',
  'wait',
  'tabs',
])

/**
 * Filters a ToolSet to only allow-listed tools when BROWSEROS_TASK_CONTRACT=1,
 * removing `run`, filesystem, shell, and raw CDP tools.
 */
export function filterToolsByAllowList<T extends Record<string, unknown>>(
  tools: T,
  allowList: ReadonlySet<string> = CONTRACT_MODE_TOOL_ALLOWLIST,
): Partial<T> {
  const filtered: Partial<T> = {}
  for (const [name, tool] of Object.entries(tools)) {
    if (allowList.has(name)) {
      ;(filtered as Record<string, unknown>)[name] = tool
    }
  }
  return filtered
}
