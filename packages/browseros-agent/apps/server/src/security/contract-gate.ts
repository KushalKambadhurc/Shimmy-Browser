import type { UIMessageChunk } from 'ai'
import type {
  ContractExtractorFn,
  TaskContract,
  TaskContractStore,
} from './task-contract'

export interface ContractGateOptions {
  store: TaskContractStore
  conversationId: string
  userMessage: string
  extractor: ContractExtractorFn
  abortSignal?: AbortSignal
  /** Called once if the agent is never allowed to start. */
  onNotConfirmed: () => Promise<void> | void
  /** Starts the agent. Only called after the user confirms. */
  run: (contract: TaskContract) => Promise<ReadableStream<UIMessageChunk>>
}

/**
 * Returns a stream at once, emits the pending contract on it, and waits inside
 * the stream for the user's decision before the agent is started.
 */
export function gateStreamOnContract(
  options: ContractGateOptions,
): ReadableStream<UIMessageChunk> {
  const { store, conversationId, abortSignal } = options
  let cancelled = false
  let contractId: string | undefined
  let reader: ReadableStreamDefaultReader<UIMessageChunk> | undefined

  const reject = () => {
    cancelled = true
    if (contractId) store.reject(contractId, conversationId)
  }

  return new ReadableStream<UIMessageChunk>({
    async start(controller) {
      abortSignal?.addEventListener('abort', reject, { once: true })
      try {
        const contract = await store.createPending(
          options.userMessage,
          conversationId,
          options.extractor,
        )
        contractId = contract.contractId
        if (cancelled || abortSignal?.aborted) reject()
        else {
          controller.enqueue({
            type: 'data-task-contract',
            data: contract,
          } as UIMessageChunk)
        }

        const decision = await store.waitForConfirmation(contract.contractId)
        if (decision !== 'confirmed' || cancelled) {
          await options.onNotConfirmed()
          if (!cancelled) controller.close()
          return
        }

        reader = (
          await options.run(store.get(contract.contractId) as TaskContract)
        ).getReader()
        while (true) {
          const { done, value } = await reader.read()
          if (done || cancelled) break
          controller.enqueue(value)
        }
        if (!cancelled) controller.close()
      } catch (error) {
        if (!cancelled) controller.error(error)
      } finally {
        abortSignal?.removeEventListener('abort', reject)
      }
    },
    async cancel(reason) {
      reject()
      await reader?.cancel(reason)
    },
  })
}
