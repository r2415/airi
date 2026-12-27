import type { Mineflayer } from '../../libs/mineflayer'

import { sleepWithAbort } from '../../utils/abortable-sleep'
import { ActionError } from '../../utils/errors'
import { useLogger } from '../../utils/logger'
import { breakBlockAt } from '../blocks'
import { goToPosition, moveAway } from '../movement'
import { getNearestBlocks } from '../world'
import { pickupNearbyItems } from './world-interactions'

const logger = useLogger()

export interface GatherWoodOptions {
  signal?: AbortSignal
}

/**
 * Gather wood blocks nearby to collect logs.
 *
 * @param mineflayer The mineflayer instance.
 * @param num The number of wood logs to gather.
 * @param maxDistance The maximum distance to search for wood blocks.
 * @param options Optional cancellation signal.
 * @returns Whether the wood gathering was successful.
 */
export async function gatherWood(
  mineflayer: Mineflayer,
  num: number,
  maxDistance = 64,
  options?: GatherWoodOptions,
): Promise<boolean> {
  const externalSignal = options?.signal
  const localAbort = new AbortController()
  if (externalSignal?.aborted)
    localAbort.abort()

  const onInterrupt = () => {
    localAbort.abort()
  }

  mineflayer.once?.('interrupt', onInterrupt)
  externalSignal?.addEventListener('abort', onInterrupt, { once: true })

  try {
    if (localAbort.signal.aborted)
      throw new ActionError('INTERRUPTED', 'Interrupted while gathering wood')

    logger.log(`Gathering wood... I need to collect ${num} logs.`)
    mineflayer.bot.chat(`Gathering wood... I need to collect ${num} logs.`)

    let logsCount = getLogsCount(mineflayer)
    logger.log(`I currently have ${logsCount} logs.`)

    while (logsCount < num && !localAbort.signal.aborted) {
      logger.log(`Looking for wood blocks nearby...`, logsCount, num)

      const woodBlock = mineflayer.bot.findBlock({
        matching: block => block.name.includes('log'),
        maxDistance,
      })

      if (!woodBlock) {
        logger.log('No wood blocks found nearby.')
        if (localAbort.signal.aborted)
          throw new ActionError('INTERRUPTED', 'Interrupted while gathering wood')
        await moveAway(mineflayer, 50)
        if (localAbort.signal.aborted)
          throw new ActionError('INTERRUPTED', 'Interrupted while gathering wood')
        continue
      }

      const destinationReached = await goToPosition(
        mineflayer,
        woodBlock.position.x,
        woodBlock.position.y,
        woodBlock.position.z,
        2,
      )

      if (localAbort.signal.aborted || (!destinationReached.ok && destinationReached.reason === 'interrupted')) {
        throw new ActionError('INTERRUPTED', 'Interrupted while moving to wood block')
      }

      if (!destinationReached.ok) {
        logger.log('Unable to reach the wood block.')
        continue // Try finding another wood block
      }

      const aTree = await getNearestBlocks(mineflayer, woodBlock.name, 4, 4)
      if (localAbort.signal.aborted)
        throw new ActionError('INTERRUPTED', 'Interrupted while gathering wood')

      if (aTree.length === 0) {
        logger.log('No wood blocks found nearby.')
        await moveAway(mineflayer, 15)
        if (localAbort.signal.aborted)
          throw new ActionError('INTERRUPTED', 'Interrupted while gathering wood')
        continue
      }

      try {
        for (const aLog of aTree) {
          if (localAbort.signal.aborted)
            throw new ActionError('INTERRUPTED', 'Interrupted while gathering wood')
          await breakBlockAt(mineflayer, aLog.position.x, aLog.position.y, aLog.position.z, {
            signal: localAbort.signal,
          })
          if (localAbort.signal.aborted)
            throw new ActionError('INTERRUPTED', 'Interrupted while gathering wood')
          await sleepWithAbort(1200, localAbort.signal) // Simulate gathering delay
          if (localAbort.signal.aborted)
            throw new ActionError('INTERRUPTED', 'Interrupted while gathering wood')
        }
        const picked = await pickupNearbyItems(mineflayer, 8, { signal: localAbort.signal })
        if (!picked || localAbort.signal.aborted)
          throw new ActionError('INTERRUPTED', 'Interrupted while picking up wood drops')
        await sleepWithAbort(2500, localAbort.signal)
        if (localAbort.signal.aborted)
          throw new ActionError('INTERRUPTED', 'Interrupted while gathering wood')
        logsCount = getLogsCount(mineflayer)
        logger.log(`Collected logs. Total logs now: ${logsCount}.`)
      }
      catch (digError) {
        if (localAbort.signal.aborted || (digError instanceof ActionError && digError.code === 'INTERRUPTED'))
          throw new ActionError('INTERRUPTED', 'Interrupted while gathering wood', { error: digError })

        console.error('Failed to break the wood block:', digError)
        continue // Attempt to find and break another wood block
      }
    }

    if (localAbort.signal.aborted)
      throw new ActionError('INTERRUPTED', 'Interrupted while gathering wood')

    logger.log(`Wood gathering complete! Total logs collected: ${logsCount}.`)
    return true
  }
  catch (error) {
    if (localAbort.signal.aborted || (error instanceof ActionError && error.code === 'INTERRUPTED'))
      throw new ActionError('INTERRUPTED', 'Interrupted while gathering wood', { error })

    console.error('Failed to gather wood:', error)
    return false
  }
  finally {
    mineflayer.off?.('interrupt', onInterrupt)
    externalSignal?.removeEventListener('abort', onInterrupt)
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
