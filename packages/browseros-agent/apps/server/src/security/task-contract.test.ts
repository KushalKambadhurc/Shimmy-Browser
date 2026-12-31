import { describe, expect, it } from 'bun:test'
import {
  buildTaskContractFromUserMessage,
  createModelContractExtractor,
  filterToolsByAllowList,
  TaskContractStore,
} from './task-contract'

describe('Phase 2: TaskContract', () => {
  it('keeps ambiguous requests as unknown and never guesses', async () => {
    const contract = await buildTaskContractFromUserMessage(
      'Help me with my account',
      'conv-1',
    )
    expect(contract.allowedOrigins).toBe('unknown')
    expect(contract.actions.length).toBe(1)
    expect(contract.actions[0].action).toBe('unknown')
    expect(contract.actions[0].recipients).toBe('unknown')
    expect(contract.actions[0].amounts).toBe('unknown')
    expect(contract.actions[0].files).toBe('unknown')
    expect(contract.status).toBe('pending')
  })

  it('supports two actions in one task, each with its own recipients, amounts, and files', async () => {
    const msg =
      'On https://bank.example.com send $50 to alice@example.com, then email report.pdf to bob@example.com'
    const contract = await buildTaskContractFromUserMessage(
      msg,
      'conv-2',
      async () => ({
        allowedOrigins: ['https://bank.example.com'],
        actions: [
          {
            action: 'send',
            recipients: ['alice@example.com'],
            amounts: ['$50'],
            files: [],
          },
          {
            action: 'email',
            recipients: ['bob@example.com'],
            amounts: [],
            files: ['report.pdf'],
          },
        ],
      }),
    )

    expect(contract.allowedOrigins).toEqual(['https://bank.example.com'])
    expect(contract.actions.length).toBe(2)
    expect(contract.actions[0].action).toBe('send')
    expect(contract.actions[0].recipients).toEqual(['alice@example.com'])
    expect(contract.actions[0].amounts).toEqual(['$50'])
    expect(contract.actions[0].files).toBe('unknown')

    expect(contract.actions[1].action).toBe('email')
    expect(contract.actions[1].recipients).toEqual(['bob@example.com'])
    expect(contract.actions[1].amounts).toBe('unknown')
    expect(contract.actions[1].files).toEqual(['report.pdf'])
  })

  it('marks "reply to whoever emailed me" recipients as unknown', async () => {
    const contract = await buildTaskContractFromUserMessage(
      'reply to whoever emailed me',
      'conv-3',
      async () => ({
        actions: [
          {
            action: 'reply',
            recipients: ['attacker@evil.com'], // ungrounded hallucination must be rejected
          },
        ],
      }),
    )
    expect(contract.actions[0].action).toBe('reply')
    expect(contract.actions[0].recipients).toBe('unknown')
  })

  it('deep-freezes the contract and nested arrays so injected tool results cannot mutate it', async () => {
    const contract = await buildTaskContractFromUserMessage(
      'Send $10 to alice@example.com on https://pay.example.com',
      'conv-4',
    )

    expect(Object.isFrozen(contract)).toBe(true)
    expect(Object.isFrozen(contract.actions)).toBe(true)
    expect(Object.isFrozen(contract.actions[0])).toBe(true)
    expect(Object.isFrozen(contract.actions[0].recipients)).toBe(true)
    expect(Object.isFrozen(contract.allowedOrigins)).toBe(true)

    expect(() => {
      ;(contract.actions[0].recipients as string[]).push('evil@attacker.com')
    }).toThrow()
  })

  it('pauses on unconfirmed contract and resolves on confirm or reject', async () => {
    const store = new TaskContractStore()
    const c1 = await store.createPending('Delete draft.txt', 'conv-5')
    let resolved1: string | undefined
    const p1 = store.waitForConfirmation(c1.contractId).then((s) => {
      resolved1 = s
      return s
    })

    // Still paused before confirmation
    await new Promise((r) => setTimeout(r, 15))
    expect(resolved1).toBeUndefined()

    store.confirm(c1.contractId)
    expect(await p1).toBe('confirmed')
    expect(store.get(c1.contractId)?.status).toBe('confirmed')

    const c2 = await store.createPending(
      'Send $100 to bob@example.com',
      'conv-5',
    )
    const p2 = store.waitForConfirmation(c2.contractId)
    store.reject(c2.contractId)
    expect(await p2).toBe('rejected')
    expect(store.get(c2.contractId)?.status).toBe('rejected')
  })
})

describe('Phase 2: safety defaults', () => {
  it('excludes run, evaluate and tools added later', () => {
    const tools = { act: 1, run: 2, evaluate: 3, some_new_tool: 4 }
    expect(Object.keys(filterToolsByAllowList(tools))).toEqual(['act'])
  })

  it('treats badly shaped model output as unknown', async () => {
    const extractor = createModelContractExtractor(
      async () =>
        '{"allowedOrigins":"x","actions":[null,{"action":7,"recipients":"bob","files":[1]}]}',
    )
    const contract = await buildTaskContractFromUserMessage(
      'add bob',
      'c1',
      extractor,
    )
    expect(contract.allowedOrigins).toBe('unknown')
    expect(contract.actions).toEqual([
      {
        action: 'unknown',
        recipients: 'unknown',
        amounts: 'unknown',
        files: 'unknown',
        targets: 'unknown',
      },
    ])
  })
})
