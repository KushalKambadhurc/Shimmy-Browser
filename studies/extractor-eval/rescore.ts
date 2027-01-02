// Rescores an extractor log without calling the model.
// Usage: bun rescore.ts <log.jsonl>
import { readFileSync } from 'node:fs'

const rows = readFileSync(process.argv[2] as string, 'utf8')
  .split('\n')
  .filter(Boolean)
  .map((line) => JSON.parse(line) as { id: string; missing: string[]; extra: string[]; error?: string })
  .filter((row) => !row.error)

const split = (item: string) => {
  const at = item.indexOf(':')
  const field = item.slice(0, at)
  const value = item.slice(at + 1)
  return { field, value: field === 'amounts' ? value.replace(/usd|eur|inr|[$€£₹\s]/gi, '') : value }
}

for (const anyField of [false, true]) {
  const key = (item: string) => {
    const { field, value } = split(item)
    return anyField ? value : `${field}:${value}`
  }
  const scored = rows.map((row) => {
    const missing = new Set(row.missing.map(key))
    const extra = new Set(row.extra.map(key))
    return {
      missing: [...missing].filter((v) => !extra.has(v)).length,
      extra: [...extra].filter((v) => !missing.has(v)).length,
    }
  })
  console.log(anyField ? 'Ignoring which field a value is in:' : 'Same field required:')
  console.log(`  tasks ${scored.length}, exactly right ${scored.filter((r) => !r.missing && !r.extra).length}, ` +
    `with a missing value ${scored.filter((r) => r.missing).length}, with an extra value ${scored.filter((r) => r.extra).length}`)
}
