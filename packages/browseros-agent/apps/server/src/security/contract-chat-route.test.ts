import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  mock,
} from 'bun:test'
import * as _ai from 'ai'

// Real ChatService, real createAgentUIStream, real ToolLoopAgent and real
// routes. Only the language model and the agent factory are replaced.
const { ToolLoopAgent, tool, simulateReadableStream } = _ai
const { MockLanguageModelV3 } = await import('ai/test')
const { z } = await import('zod')

let toolRuns = 0
let modelCalls = 0
let extractorPrompts: string[] = []
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
}

const model = new MockLanguageModelV3({
  doGenerate: async ({ prompt }) => {
    extractorPrompts.push(JSON.stringify(prompt))
    return {
      content: [
        {
          type: 'text',
          text: '{"actions":[{"action":"add","recipients":["bob","mallory"]}]}',
        },
      ],
      finishReason: { unified: 'stop', raw: 'stop' },
      usage,
      warnings: [],
    }
  },
  doStream: async () => {
    modelCalls += 1
    const first = modelCalls === 1
    return {
      stream: simulateReadableStream({
        chunks: [
          ...(first
            ? [
                {
                  type: 'tool-call' as const,
                  toolCallId: 'c1',
                  toolName: 'act',
                  input: '{}',
                },
              ]
            : []),
          {
            type: 'finish' as const,
            finishReason: {
              unified: first ? ('tool-calls' as const) : ('stop' as const),
              raw: 'x',
            },
            usage,
          },
        ],
      }),
    }
  },
})

const fakeAgent = () => ({
  toolLoopAgent: new ToolLoopAgent({
    model,
    tools: {
      act: tool({
        inputSchema: z.object({}),
        execute: async () => {
          toolRuns += 1
          return 'ok'
        },
      }),
    },
  }),
  toolNames: new Set(['act']),
  messages: [] as unknown[],
  appendUserMessage(text: string) {
    this.messages.push({
      id: crypto.randomUUID(),
      role: 'user',
      parts: [{ type: 'text', text }],
    })
  },
  dispose: async () => {},
})

import * as agentModule from '../agent/ai-sdk-agent'
import * as providerModule from '../agent/provider-factory'
import * as llmConfigModule from '../lib/clients/llm/config'
import * as providerStoreModule from '../lib/providers/provider-store'

mock.module('../agent/ai-sdk-agent', () => ({
  ...agentModule,
  AiSdkAgent: { create: async () => fakeAgent() },
}))
mock.module('../agent/provider-factory', () => ({
  ...providerModule,
  createLanguageModel: async () => ({ model }),
}))
mock.module('../lib/clients/llm/config', () => ({
  ...llmConfigModule,
  resolveLLMConfig: async () => ({
    provider: 'openai',
    model: 'm',
    apiKey: 'k',
  }),
}))

mock.module('../lib/providers/provider-store', () => ({
  ...providerStoreModule,
  dbProviderStore: {
    getWithCredentials: async () => null,
    getDefaultWithCredentials: async () => null,
  },
}))

const { createChatRoutes } = await import('../api/routes/chat')

const ORIGIN = 'http://127.0.0.1:5999'
const TOKEN = 'test-token'
const saved = { ...process.env }

beforeAll(() => {
  process.env.BROWSEROS_TASK_CONTRACT = '1'
  process.env.BROWSEROS_SESSION_TOKEN = TOKEN
  process.env.BROWSEROS_TRUSTED_ORIGINS = ORIGIN
})
afterAll(() => {
  process.env = saved
})
beforeEach(() => {
  toolRuns = 0
  modelCalls = 0
  extractorPrompts = []
})

const { Hono } = await import('hono')
const { requireTrustedOrigin } = await import(
  '../api/middleware/require-trusted-origin'
)

// Same composition as api/routes/index.ts uses for /chat.
const createApp = () =>
  new Hono().use('/*', requireTrustedOrigin()).route(
    '/chat',
    createChatRoutes({
      browser: {} as never,
      browserMcp: {
        createLease: () => ({
          token: 't',
          updateBrowserContext: () => {},
          revoke: () => {},
        }),
      } as never,
      serverPort: 32123,
    } as never) as never,
  )

const trusted = { Origin: ORIGIN, Authorization: `Bearer ${TOKEN}` }
// Passing an env object makes the request count as coming from localhost.
const localhost = {
  server: { requestIP: () => ({ address: '127.0.0.1' }) },
}

function post(
  app: ReturnType<typeof createApp>,
  path: string,
  body: unknown,
  headers: Record<string, string> = trusted,
) {
  return app.request(
    `http://127.0.0.1${path}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Host: '127.0.0.1',
        ...headers,
      },
      body: JSON.stringify(body),
    },
    localhost as never,
  )
}

async function startChat(extra: Record<string, unknown> = {}) {
  const app = createApp()
  const conversationId = crypto.randomUUID()
  const response = await post(app, '/chat', {
    conversationId,
    message: 'add bob to alpha',
    mode: 'agent',
    provider: 'openai',
    model: 'm',
    apiKey: 'k',
    ...extra,
  })
  return { app, conversationId, response }
}

async function readContract(response: Response) {
  const reader = response.body!.getReader()
  let text = ''
  while (!/data-task-contract[^\n]*\n/.test(text)) {
    const { done, value } = await reader.read()
    if (done) throw new Error(`stream ended without a contract: ${text}`)
    text += new TextDecoder().decode(value)
  }
  const line = text.split('\n').find((l) => l.includes('data-task-contract'))!
  const drain = async () => {
    while (!(await reader.read()).done) {}
  }
  return { contract: JSON.parse(line.slice('data: '.length)).data, drain }
}

const settle = () => new Promise((r) => setTimeout(r, 100))

describe('task contract through the real /chat route', () => {
  it('runs no tool before confirm, then runs one after', async () => {
    const { app, conversationId, response } = await startChat()
    expect(response.status).toBe(200)
    const { contract, drain } = await readContract(response)
    await settle()
    expect(toolRuns).toBe(0)
    expect(modelCalls).toBe(0)

    const decided = await post(app, `/chat/contract/${contract.contractId}`, {
      decision: 'confirm',
      conversationId,
    })
    expect(decided.status).toBe(200)
    await drain()
    expect(toolRuns).toBe(1)
  })

  it('uses the model extractor and drops values not in the message', async () => {
    const { app, conversationId, response } = await startChat()
    const { contract, drain } = await readContract(response)
    expect(extractorPrompts).toHaveLength(1)
    expect(contract.actions[0].action).toBe('add')
    expect(contract.actions[0].recipients).toEqual(['bob'])
    await post(app, `/chat/contract/${contract.contractId}`, {
      decision: 'reject',
      conversationId,
    })
    await drain()
  })

  it('runs nothing after reject', async () => {
    const { app, conversationId, response } = await startChat()
    const { contract, drain } = await readContract(response)
    await post(app, `/chat/contract/${contract.contractId}`, {
      decision: 'reject',
      conversationId,
    })
    await drain()
    expect(toolRuns).toBe(0)
    expect(modelCalls).toBe(0)
  })

  it('refuses a decision without the right origin and token', async () => {
    const { app, conversationId, response } = await startChat()
    const { contract, drain } = await readContract(response)
    const path = `/chat/contract/${contract.contractId}`
    const body = { decision: 'confirm', conversationId }
    const attempts: Record<string, string>[] = [
      {},
      { Authorization: `Bearer ${TOKEN}` },
      { Origin: ORIGIN },
      { Origin: ORIGIN, Authorization: 'Bearer wrong' },
      { Origin: 'https://evil.example', Authorization: `Bearer ${TOKEN}` },
    ]
    for (const headers of attempts) {
      expect((await post(app, path, body, headers)).status).toBe(403)
    }
    await settle()
    expect(toolRuns).toBe(0)

    const reject = { decision: 'reject', conversationId }
    expect((await post(app, path, reject)).status).toBe(200)
    expect((await post(app, path, body)).status).toBe(409)
    await drain()
    expect(toolRuns).toBe(0)
  })

  it('does not run the agent if the browser cannot be guarded', async () => {
    process.env.BROWSEROS_REQUEST_GUARD = '1'
    try {
      // These routes have no CDP port, so the guard cannot start.
      const { app, conversationId, response } = await startChat()
      const { contract, drain } = await readContract(response)
      await post(app, `/chat/contract/${contract.contractId}`, {
        decision: 'confirm',
        conversationId,
      })
      await drain().catch(() => {})
      await settle()
      expect(modelCalls).toBe(0)
      expect(toolRuns).toBe(0)
    } finally {
      delete process.env.BROWSEROS_REQUEST_GUARD
    }
  })

  it('refuses other agent targets', async () => {
    for (const type of ['claude', 'codex', 'custom']) {
      const { response } = await startChat({
        target: { type, agentId: 'a1' },
        provider: undefined,
        model: undefined,
      })
      expect(response.status).not.toBe(200)
      expect(toolRuns).toBe(0)
    }
  })
})
