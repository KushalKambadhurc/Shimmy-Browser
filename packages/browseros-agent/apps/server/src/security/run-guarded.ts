/** Keeps a request guard active for the life of one agent stream. */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { logger } from '../lib/logger'
import { type RequestGuard, startRequestGuard } from './request-guard'
import type { TaskContract } from './task-contract'

// Catches requests a page fires just after the agent's last step.
const GRACE_MS = 2000

function finish(guard: RequestGuard, contract: TaskContract): void {
  guard.close()
  try {
    mkdirSync('observability', { recursive: true })
    const path = join('observability', `guard-${contract.contractId}.json`)
    writeFileSync(path, JSON.stringify(guard.records, null, 2))
    logger.info('Request guard log written', { path })
  } catch (error) {
    logger.warn('Failed to write request guard log', {
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

export async function runGuarded<T>(
  cdpPort: number | undefined,
  contract: TaskContract,
  start: () => Promise<ReadableStream<T>>,
): Promise<ReadableStream<T>> {
  const guard = await startRequestGuard(cdpPort, contract)
  let ended = false
  const end = () => {
    if (ended) return
    ended = true
    setTimeout(() => finish(guard, contract), GRACE_MS)
  }

  let reader: ReadableStreamDefaultReader<T>
  try {
    reader = (await start()).getReader()
  } catch (error) {
    end()
    throw error
  }

  return new ReadableStream<T>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) {
          end()
          controller.close()
        } else {
          controller.enqueue(value)
        }
      } catch (error) {
        end()
        controller.error(error)
      }
    },
    async cancel(reason) {
      end()
      await reader.cancel(reason)
    },
  })
}
