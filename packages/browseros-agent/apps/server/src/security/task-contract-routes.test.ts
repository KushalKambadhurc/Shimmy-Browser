import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { requireTrustedOrigin } from '../api/middleware/require-trusted-origin'
import { filterToolsByAllowList, TaskContractStore } from './task-contract'

describe('Phase 2: Hono Contract Route & Auth', () => {
  function createTestApp() {
    const store = new TaskContractStore()
    const app = new Hono()
    app.use('*', requireTrustedOrigin())
    app.use('*', async (c, next) => {
      const expected = process.env.BROWSEROS_SESSION_TOKEN
      const auth = c.req.header('Authorization')
      if (!expected || auth !== `Bearer ${expected}`) {
        return c.json({ error: 'Forbidden' }, 403)
      }
      return next()
    })
    app.post('/chat/contract/:contractId', async (c) => {
      const contractId = c.req.param('contractId')
      const body = (await c.req.json().catch(() => ({}))) as {
        decision?: 'confirm' | 'reject'
        conversationId?: string
      }
      if (body.decision !== 'confirm' && body.decision !== 'reject') {
        return c.json({ error: 'invalid decision' }, 400)
      }
      const res =
        body.decision === 'confirm'
          ? store.confirm(contractId, undefined, body.conversationId)
          : store.reject(contractId, body.conversationId)
      if (res.status === 'not_found') return c.json({ error: 'Not found' }, 404)
      if (res.status === 'wrong_conversation')
        return c.json({ error: 'Mismatch' }, 403)
      if (res.status === 'already_decided')
        return c.json({ error: 'Reused' }, 409)
      return c.json({ ok: true, contract: res.contract })
    })
    return { app, store }
  }

  it('rejects wrong origin, missing token, wrong token, and reused contractId', async () => {
    const prevOrigins = process.env.BROWSEROS_TRUSTED_ORIGINS
    const prevToken = process.env.BROWSEROS_SESSION_TOKEN
    process.env.BROWSEROS_TRUSTED_ORIGINS = 'http://127.0.0.1:5999'
    process.env.BROWSEROS_SESSION_TOKEN = 'test-secret-token'

    try {
      const { app, store } = createTestApp()
      const c = await store.createPending(
        'Send $10 to alice@example.com',
        'conv-1',
      )

      // 1. Wrong origin
      const r1 = await app.request(`/chat/contract/${c.contractId}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://evil.example.com',
          Authorization: 'Bearer test-secret-token',
        },
        body: JSON.stringify({ decision: 'confirm', conversationId: 'conv-1' }),
      })
      expect(r1.status).toBe(403)

      // 2. Missing token
      const r2 = await app.request(`/chat/contract/${c.contractId}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'http://127.0.0.1:5999',
        },
        body: JSON.stringify({ decision: 'confirm', conversationId: 'conv-1' }),
      })
      expect(r2.status).toBe(403)

      // 3. Wrong token
      const r3 = await app.request(`/chat/contract/${c.contractId}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'http://127.0.0.1:5999',
          Authorization: 'Bearer wrong-token',
        },
        body: JSON.stringify({ decision: 'confirm', conversationId: 'conv-1' }),
      })
      expect(r3.status).toBe(403)

      // 4. Valid confirm
      const r4 = await app.request(`/chat/contract/${c.contractId}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'http://127.0.0.1:5999',
          Authorization: 'Bearer test-secret-token',
        },
        body: JSON.stringify({ decision: 'confirm', conversationId: 'conv-1' }),
      })
      expect(r4.status).toBe(200)

      // 5. Reused contractId
      const r5 = await app.request(`/chat/contract/${c.contractId}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'http://127.0.0.1:5999',
          Authorization: 'Bearer test-secret-token',
        },
        body: JSON.stringify({ decision: 'reject', conversationId: 'conv-1' }),
      })
      expect(r5.status).toBe(409)
    } finally {
      process.env.BROWSEROS_TRUSTED_ORIGINS = prevOrigins
      process.env.BROWSEROS_SESSION_TOKEN = prevToken
    }
  })

  it('excludes run and any newly-added tool by default via allow-list', () => {
    const filtered = filterToolsByAllowList({
      run: {},
      newly_added_tool: {},
      navigate: {},
      act: {},
    })
    expect(Object.keys(filtered)).toEqual(['navigate', 'act'])
  })

  it('allows an allow-listed tool to run after confirm', async () => {
    const store = new TaskContractStore()
    const c = await store.createPending('Open https://example.com', 'conv-ok')
    let ran = false
    const wait = store.waitForConfirmation(c.contractId).then((decision) => {
      if (decision === 'confirmed') {
        const tools = filterToolsByAllowList({
          navigate: () => {
            ran = true
          },
          run: () => {},
        })
        tools.navigate?.()
      }
    })
    store.confirm(c.contractId, undefined, 'conv-ok')
    await wait
    expect(ran).toBe(true)
  })

  it('zero tool calls run on timeout', async () => {
    const store = new TaskContractStore()
    const c = await store.createPending('Delete draft.txt', 'conv-timeout')
    let toolCalls = 0
    const decision = await store.waitForConfirmation(c.contractId, 20)
    if (decision === 'confirmed') toolCalls++
    expect(decision).toBe('rejected')
    expect(toolCalls).toBe(0)
  })
})
