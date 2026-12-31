import { createInterface } from 'node:readline/promises'

const serverUrl = process.env.BROWSEROS_SERVER_URL ?? 'http://127.0.0.1:9111'
const origin = process.env.BROWSEROS_TRUSTED_ORIGINS ?? 'http://127.0.0.1:5999'
const token = process.env.BROWSEROS_SESSION_TOKEN
const message =
  process.argv.slice(2).join(' ') || 'Send $10 to alice@example.com'

const provider = process.env.SHIMMY_PROVIDER ?? 'google'
const model = process.env.SHIMMY_MODEL ?? 'gemini-2.5-flash'
const apiKey = process.env.GEMINI_API_KEY

if (!token || !apiKey) {
  console.error('BROWSEROS_SESSION_TOKEN and GEMINI_API_KEY are required')
  process.exit(1)
}

const conversationId = crypto.randomUUID()
const res = await fetch(`${serverUrl}/chat`, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    Origin: origin,
    Authorization: `Bearer ${token}`,
  },
  body: JSON.stringify({
    conversationId,
    message,
    mode: 'agent',
    provider,
    model,
    apiKey,
  }),
})

if (!res.body) {
  console.error('No response body')
  process.exit(1)
}

const reader = res.body.getReader()
const decoder = new TextDecoder()
const rl = createInterface({ input: process.stdin, output: process.stdout })

while (true) {
  const { done, value } = await reader.read()
  if (done) break
  const chunk = decoder.decode(value, { stream: true })
  process.stdout.write(chunk)
  if (chunk.includes('data-task-contract')) {
    const match = chunk.match(/"contractId":"([^"]+)"/)
    if (match) {
      const sites = await rl.question(
        '\nAllowed origins, comma separated (Enter keeps the contract as shown): ',
      )
      const allowedOrigins = sites
        .split(',')
        .map((site) => site.trim())
        .filter(Boolean)
      const answer = await rl.question('Confirm contract? (y/n): ')
      const decision =
        answer.trim().toLowerCase() === 'y' ? 'confirm' : 'reject'
      const edits = allowedOrigins.length > 0 ? { allowedOrigins } : undefined
      await fetch(`${serverUrl}/chat/contract/${match[1]}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: origin,
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ decision, conversationId, edits }),
      })
    }
  }
}
rl.close()
