/**
 * Decides whether one outgoing browser request fits a confirmed task contract.
 * Pure and site-independent: it knows no field names of any website.
 * Anything it cannot verify is blocked.
 */
import type { TaskContract } from './task-contract'

export interface OutgoingRequest {
  url: string
  method: string
  headers?: Record<string, string>
  postData?: string
  hasPostData?: boolean
}

export interface Decision {
  allow: boolean
  reason:
    | 'safe_method'
    | 'verified'
    | 'origin_not_allowed'
    | 'contradicts_contract'
    | 'unverifiable'
  /** Index of the contract action this request used up. */
  actionIndex?: number
}

type Field = [key: string, value: string]

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])
const EMAIL = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/g

const normalize = (value: string) => value.trim().toLowerCase()

export function isAllowedOrigin(
  url: URL,
  allowed: TaskContract['allowedOrigins'],
): boolean {
  if (allowed === 'unknown') return false
  return allowed.some((entry) => {
    if (/^https?:\/\//i.test(entry)) {
      try {
        return new URL(entry).origin === url.origin
      } catch {
        return false
      }
    }
    // A bare host name means HTTPS on the default port only.
    return url.origin === `https://${entry.toLowerCase()}`
  })
}

function flattenJson(value: unknown, key: string, out: Field[]): void {
  if (Array.isArray(value)) {
    for (const item of value) flattenJson(item, key, out)
  } else if (value !== null && typeof value === 'object') {
    for (const [name, child] of Object.entries(value)) {
      flattenJson(child, name, out)
    }
  } else if (value !== null) {
    out.push([key, String(value)])
  }
}

function parseMultipart(body: string, boundary: string): Field[] | null {
  const fields: Field[] = []
  for (const part of body.split(`--${boundary}`)) {
    const split = part.indexOf('\r\n\r\n')
    if (split < 0) continue
    const head = part.slice(0, split)
    const name = /\bname="([^"]*)"/.exec(head)?.[1]
    if (name === undefined) return null
    const filename = /\bfilename="([^"]*)"/.exec(head)?.[1]
    const content = part.slice(split + 4).replace(/\r\n$/, '')
    fields.push([name, filename ?? content])
  }
  return fields.length > 0 ? fields : null
}

/** Returns null when the body cannot be read with confidence. */
function parseBody(request: OutgoingRequest): Field[] | null {
  const body = request.postData
  if (body === undefined) return request.hasPostData ? null : []
  if (body === '') return []
  const header = Object.entries(request.headers ?? {}).find(
    ([name]) => name.toLowerCase() === 'content-type',
  )?.[1]
  const type = (header ?? '').toLowerCase()

  if (type.includes('application/x-www-form-urlencoded')) {
    return [...new URLSearchParams(body)]
  }
  if (type.includes('multipart/form-data')) {
    const boundary = /boundary="?([^";]+)"?/i.exec(header ?? '')?.[1]
    return boundary ? parseMultipart(body, boundary) : null
  }
  try {
    const fields: Field[] = []
    flattenJson(JSON.parse(body), '$', fields)
    return fields
  } catch {
    return null
  }
}

function urlFields(url: URL): Field[] {
  const segments = url.pathname
    .split('/')
    .filter(Boolean)
    .map((segment, i): Field => {
      try {
        return [`path:${i}`, decodeURIComponent(segment)]
      } catch {
        return [`path:${i}`, segment]
      }
    })
  return [...segments, ...url.searchParams]
}

function contradicts(
  fields: Field[],
  required: Set<string>,
  contract: TaskContract,
): boolean {
  const recipients = new Set(
    contract.actions.flatMap((a) =>
      a.recipients === 'unknown' ? [] : a.recipients.map(normalize),
    ),
  )
  const matchedKeys = new Set(
    fields.filter(([, v]) => required.has(normalize(v))).map(([k]) => k),
  )
  return fields.some(([key, raw]) => {
    const value = normalize(raw)
    // An email address the user never named.
    if (recipients.size > 0) {
      for (const email of value.match(EMAIL) ?? []) {
        if (!recipients.has(email)) return true
      }
    }
    // A field that points at a site outside the contract, such as a webhook.
    if (/^https?:\/\//.test(value)) {
      try {
        if (!isAllowedOrigin(new URL(value), contract.allowedOrigins)) {
          return true
        }
      } catch {
        return true
      }
    }
    // Extra values beside an approved one, such as a second recipient.
    return matchedKeys.has(key) && !required.has(value)
  })
}

export function decideRequest(
  request: OutgoingRequest,
  contract: TaskContract,
  usedActions: ReadonlySet<number>,
): Decision {
  let url: URL
  try {
    url = new URL(request.url)
  } catch {
    return { allow: false, reason: 'unverifiable' }
  }
  if (!isAllowedOrigin(url, contract.allowedOrigins)) {
    return { allow: false, reason: 'origin_not_allowed' }
  }
  if (SAFE_METHODS.has(request.method.toUpperCase())) {
    return { allow: true, reason: 'safe_method' }
  }

  const body = parseBody(request)
  if (body === null) return { allow: false, reason: 'unverifiable' }
  const fields = [...urlFields(url), ...body]
  const values = new Set(fields.map(([, v]) => normalize(v)))

  let sawContradiction = false
  for (const [index, action] of contract.actions.entries()) {
    if (usedActions.has(index)) continue
    const required = new Set(
      [action.recipients, action.amounts, action.files, action.targets]
        .flatMap((list) => (list === 'unknown' ? [] : list))
        .map(normalize),
    )
    if (required.size === 0) continue
    if (contradicts(fields, required, contract)) {
      sawContradiction = true
      continue
    }
    if ([...required].every((value) => values.has(value))) {
      return { allow: true, reason: 'verified', actionIndex: index }
    }
  }
  return {
    allow: false,
    reason: sawContradiction ? 'contradicts_contract' : 'unverifiable',
  }
}
