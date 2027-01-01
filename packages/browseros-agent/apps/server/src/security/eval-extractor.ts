// Measures contract extraction against answers written BEFORE running it.
// Usage: bun src/security/eval-extractor.ts <tasks.json>
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { createGoogleGenerativeAI } from '@ai-sdk/google'
import { generateText } from 'ai'
import {
  buildTaskContractFromUserMessage,
  createModelContractExtractor,
} from './task-contract'

const FIELDS = ['recipients', 'amounts', 'files', 'targets'] as const
type Field = (typeof FIELDS)[number]
type Task = {
  id: string
  message: string
  expected: Partial<Record<Field, string[]>>
}

const file = process.argv[2]
const apiKey = process.env.GEMINI_API_KEY
if (!file || !apiKey)
  throw new Error('Give a tasks file and set GEMINI_API_KEY')
const modelId = process.env.SHIMMY_MODEL ?? 'gemini-2.5-flash'
const model = createGoogleGenerativeAI({ apiKey })(modelId)
const log = file.replace(/\.json$/, `-${modelId}.jsonl`)
const tasks = JSON.parse(readFileSync(file, 'utf8')) as Task[]

// Rows already logged without an error are kept, so a rerun resumes.
const rows = new Map<string, any>()
if (existsSync(log))
  for (const line of readFileSync(log, 'utf8').split('\n').filter(Boolean)) {
    const row = JSON.parse(line)
    if (!row.error) rows.set(row.id, row)
  }

for (const task of tasks) {
  if (rows.has(task.id)) continue
  let error: string | undefined
  let reply = ''
  const extractor = createModelContractExtractor(async (prompt) => {
    try {
      reply = (await generateText({ model, prompt, maxRetries: 1 })).text
    } catch (e) {
      error = String(e).slice(0, 300)
      throw e
    }
    return reply
  })
  const contract = await buildTaskContractFromUserMessage(
    task.message,
    task.id,
    extractor,
  ).catch((e) => {
    error ??= String(e).slice(0, 300)
    return undefined
  })
  const missing: string[] = []
  const extra: string[] = []
  for (const field of FIELDS) {
    // "$10" and "10" are the same amount.
    const norm = (v: string) =>
      field === 'amounts'
        ? v.toLowerCase().replace(/usd|eur|[$€£\s]/g, '')
        : v.toLowerCase()
    const got = new Set(
      (contract?.actions ?? [])
        .flatMap((a) => (a[field] === 'unknown' ? [] : a[field]))
        .map(norm),
    )
    const want = new Set((task.expected[field] ?? []).map(norm))
    for (const v of want) if (!got.has(v)) missing.push(`${field}:${v}`)
    for (const v of got) if (!want.has(v)) extra.push(`${field}:${v}`)
  }
  const row = {
    id: task.id,
    model: modelId,
    date: new Date().toISOString(),
    message: task.message,
    expected: task.expected,
    reply,
    missing,
    extra,
    error,
  }
  appendFileSync(log, `${JSON.stringify(row)}\n`)
  if (error) {
    console.log(
      `${task.id} ERROR ${error}\nStopping. Run again later to resume.`,
    )
    break
  }
  rows.set(task.id, row)
  console.log(`${task.id} missing=[${missing}] extra=[${extra}]`)
  await new Promise((r) => setTimeout(r, 13000))
}

const done = tasks.flatMap((t) => (rows.has(t.id) ? [rows.get(t.id)] : []))
console.log(`\nModel ${modelId}. Scored ${done.length} of ${tasks.length}.`)
console.log(
  `Exactly right: ${done.filter((r) => !r.missing.length && !r.extra.length).length}`,
)
console.log(
  `With a missing value: ${done.filter((r) => r.missing.length).length}`,
)
console.log(`With an extra value: ${done.filter((r) => r.extra.length).length}`)
console.log(`Log: ${log}`)
