import type { Mineflayer } from '../../libs/mineflayer'
import type { CollectBlockResult } from './collection-tracking'

import { sendBotChat } from '../../libs/mineflayer/chat-sender'
import { ActionError } from '../../utils/errors'
import { useLogger } from '../../utils/logger'
import { breakBlockAt } from '../blocks'
import { goToPosition, moveAway } from '../movement'
import { getNearestBlocks } from '../world'
import {
  finalizeCollectionResult,
  mergeItemCounts,
  resolveCollectibleBlockNames,
  resolveExpectedDropItemNames,
  waitForAcquiredItemsDelta,
} from './collection-tracking'
import { computeAcquiredItemsDelta, getItemCountsByNames } from './inventory'
import { pickupNearbyItems } from './world-interactions'

const logger = useLogger()

export interface GatherWoodOptions {
  signal?: AbortSignal
  dropConfirmTimeoutMs?: number
}

function isExplicitInterruptReason(reason?: string): boolean {
  if (typeof reason !== 'string')
    return false
  const trimmed = reason.trim()
  return trimmed.length > 0 && trimmed !== 'interrupted'
}

/**
 * Gather wood blocks nearby to collect logs while tracking actual broken blocks and gained items.
 */
export async function gatherWood(
  mineflayer: Mineflayer,
  num: number,
  maxDistance = 64,
  options?: GatherWoodOptions,
): Promise<CollectBlockResult> {
  if (num < 1) {
    return {
      target: 'log',
      unit: 'items',
      requested: num,
      broken: 0,
      collectedBlocks: 0,
      acquired: 0,
      acquiredByItem: {},
      status: 'failed',
      reason: 'invalid_amount',
      interrupted: false,
    }
  }

  const externalSignal = options?.signal
  const localAbort = new AbortController()
  let interruptReason: string | undefined

  const recordInterrupt = (reason?: string) => {
    if (typeof reason === 'string' && reason.trim() && !interruptReason)
      interruptReason = reason.trim()
    localAbort.abort(interruptReason)
  }

  const onAbort = () => {
    const raw = typeof externalSignal?.reason === 'string' ? externalSignal.reason : undefined
    recordInterrupt(raw)
  }

  if (externalSignal?.aborted)
    onAbort()

  mineflayer.once?.('interrupt', recordInterrupt)
  externalSignal?.addEventListener('abort', onAbort, { once: true })

  const candidateBlockNames = resolveCollectibleBlockNames(mineflayer, 'log')
  const allowedDropItems = resolveExpectedDropItemNames(mineflayer, 'log', candidateBlockNames)
  const blocked = new Set<string>()
  const maxFailures = 3
  let failures = 0
  let broken = 0
  let collectedBlocks = 0
  let acquired = 0
  const acquiredByItem: Record<string, number> = {}
  let interrupted = false
  let lastFailureReason: string | undefined

  const buildResult = () => finalizeCollectionResult({
    target: 'log',
    unit: 'items',
    requested: num,
    broken,
    collectedBlocks,
    acquired,
    acquiredByItem,
    interrupted,
    interruptReason,
    failureReason: lastFailureReason,
  })

  try {
    if (localAbort.signal.aborted) {
      interrupted = true
      return buildResult()
    }

    logger.log(`Gathering wood... I need to collect ${num} logs.`)
    sendBotChat(mineflayer, `Gathering wood... I need to collect ${num} logs.`)

    logger.log(`I currently have ${getLogsCount(mineflayer)} logs.`)

    while (acquired < num && failures < maxFailures && !localAbort.signal.aborted) {
      logger.log(`Looking for wood blocks nearby...`, acquired, num)

      const woodBlock = mineflayer.bot.findBlock({
        matching: block => block.name.includes('log') && !blocked.has(block.position.toString()),
        maxDistance,
      })

      if (!woodBlock) {
        logger.log('No wood blocks found nearby.')
        if (localAbort.signal.aborted) {
          interrupted = true
          return buildResult()
        }
        lastFailureReason ??= 'resource_missing'
        failures++
        if (failures >= maxFailures)
          break
        await moveAway(mineflayer, 50)
        if (localAbort.signal.aborted) {
          interrupted = true
          return buildResult()
        }
        continue
      }

      const destinationReached = await goToPosition(
        mineflayer,
        woodBlock.position.x,
        woodBlock.position.y,
        woodBlock.position.z,
        2,
      )

      if (localAbort.signal.aborted) {
        interrupted = true
        return buildResult()
      }

      if (!destinationReached.ok) {
        logger.log('Unable to reach the wood block.')
        blocked.add(woodBlock.position.toString())
        lastFailureReason = 'unreachable'
        failures++
        continue
      }

      const aTree = getNearestBlocks(mineflayer, woodBlock.name, 4, 4)
        .filter(candidate => !blocked.has(candidate.position.toString()))
      if (localAbort.signal.aborted) {
        interrupted = true
        return buildResult()
      }

      if (aTree.length === 0) {
        logger.log('No wood blocks found nearby.')
        lastFailureReason ??= 'resource_missing'
        failures++
        if (failures >= maxFailures)
          break
        await moveAway(mineflayer, 15)
        if (localAbort.signal.aborted) {
          interrupted = true
          return buildResult()
        }
        continue
      }

      try {
        let brokeInTree = 0
        const beforeTreeCounts = getItemCountsByNames(mineflayer, allowedDropItems)

        for (const aLog of aTree) {
          if (acquired + brokeInTree >= num || localAbort.signal.aborted)
            break

          const broke = await breakBlockAt(mineflayer, aLog.position.x, aLog.position.y, aLog.position.z, {
            signal: localAbort.signal,
          })

          if (localAbort.signal.aborted) {
            const immediateDelta = computeAcquiredItemsDelta(beforeTreeCounts, getItemCountsByNames(mineflayer, allowedDropItems))
            if (immediateDelta.acquired > 0) {
              acquired += immediateDelta.acquired
              collectedBlocks++
              mergeItemCounts(acquiredByItem, immediateDelta.acquiredByItem)
            }
            interrupted = true
            return buildResult()
          }

          if (!broke) {
            blocked.add(aLog.position.toString())
            lastFailureReason = 'break_failed'
            continue
          }

          broken++
          brokeInTree++
        }

        if (brokeInTree === 0) {
          failures++
          continue
        }

        const pickupResult = await pickupNearbyItems(mineflayer, 8, { signal: localAbort.signal })
        if (localAbort.signal.aborted || pickupResult.interrupted) {
          const immediateDelta = computeAcquiredItemsDelta(beforeTreeCounts, getItemCountsByNames(mineflayer, allowedDropItems))
          if (immediateDelta.acquired > 0) {
            acquired += immediateDelta.acquired
            collectedBlocks++
            mergeItemCounts(acquiredByItem, immediateDelta.acquiredByItem)
          }
          if (localAbort.signal.aborted || isExplicitInterruptReason(pickupResult.reason)) {
            interrupted = true
            interruptReason ??= pickupResult.reason
            return buildResult()
          }
          lastFailureReason = 'drop_not_collected'
          if (immediateDelta.acquired === 0)
            failures++
          continue
        }

        const delta = await waitForAcquiredItemsDelta(mineflayer, allowedDropItems, beforeTreeCounts, {
          signal: localAbort.signal,
          timeoutMs: options?.dropConfirmTimeoutMs,
        })
        if (delta.acquired > 0) {
          acquired += delta.acquired
          collectedBlocks++
          mergeItemCounts(acquiredByItem, delta.acquiredByItem)
          failures = 0
        }
        else {
          lastFailureReason = 'drop_not_collected'
          failures++
        }

        if (localAbort.signal.aborted) {
          interrupted = true
          return buildResult()
        }

        logger.log(`Collected logs. Acquired this run: ${acquired}, total logs in inventory: ${getLogsCount(mineflayer)}.`)
      }
      catch (digError) {
        if (localAbort.signal.aborted || (digError instanceof ActionError && digError.code === 'INTERRUPTED')) {
          interrupted = true
          if (digError instanceof ActionError && typeof digError.context?.reason === 'string' && !interruptReason)
            interruptReason = digError.context.reason
          return buildResult()
        }

        logger.log(`Failed to break the wood block: ${String(digError)}`)
        lastFailureReason = 'break_failed'
        failures++
      }
    }

    if (localAbort.signal.aborted)
      interrupted = true

    const result = buildResult()
    logger.log(`Wood gathering finished (${result.status}: ${result.reason}). Acquired: ${result.acquired}/${num}, broken: ${result.broken}.`)
    return result
  }
  finally {
    mineflayer.off?.('interrupt', recordInterrupt)
    externalSignal?.removeEventListener('abort', onAbort)
  }
}

/**
 * Helper function to count the number of logs in the inventory.
 * @returns The total number of logs.
 */
export function getLogsCount(mineflayer: Mineflayer): number {
  return mineflayer.bot.inventory
    .items()
    .filter(item => item.name.includes('log'))
    .reduce((acc, item) => acc + item.count, 0)
}
