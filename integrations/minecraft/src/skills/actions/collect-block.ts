import type { Block } from 'prismarine-block'

import type { Mineflayer } from '../../libs/mineflayer'
import type { CollectBlockResult } from './collection-tracking'

import pathfinder from 'mineflayer-pathfinder'

import { ActionError } from '../../utils/errors'
import { useLogger } from '../../utils/logger'
import { breakBlockAt } from '../blocks'
import { patchedGoto } from '../patched-goto'
import { getNearestBlocks } from '../world'
import {
  finalizeCollectionResult,
  mergeItemCounts,
  resolveCollectibleBlockNames,
  resolveExpectedDropItemNames,
  waitForAcquiredItemsDelta,
} from './collection-tracking'
import { ensurePickaxe } from './ensure'
import { computeAcquiredItemsDelta, getItemCountsByNames } from './inventory'
import { pickupNearbyItems } from './world-interactions'

export type { CollectBlockResult } from './collection-tracking'

export interface CollectBlockOptions {
  signal?: AbortSignal
  unit?: 'blocks' | 'items'
  dropConfirmTimeoutMs?: number
}

const logger = useLogger()

function isMessagable(err: unknown): err is { message: string } {
  return (err instanceof Error || (typeof err === 'object' && !!err && 'message' in err && typeof err.message === 'string'))
}

function isExplicitInterruptReason(reason?: string): boolean {
  if (typeof reason !== 'string')
    return false
  const trimmed = reason.trim()
  return trimmed.length > 0 && trimmed !== 'interrupted'
}

export async function collectBlock(
  mineflayer: Mineflayer,
  blockType: string,
  num = 1,
  range = 16,
  options?: CollectBlockOptions,
): Promise<CollectBlockResult> {
  const unit = options?.unit ?? 'blocks'
  const normalizedBlockType = blockType.trim().toLowerCase()

  if (num < 1) {
    logger.log(`Invalid number of blocks to collect: ${num}.`)
    return {
      target: normalizedBlockType,
      unit,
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

  const candidateBlockNames = resolveCollectibleBlockNames(mineflayer, normalizedBlockType)
  const blockTypes = new Set(candidateBlockNames)
  const allowedDropItems = resolveExpectedDropItemNames(mineflayer, normalizedBlockType, candidateBlockNames)

  // A failed vein can contain many adjacent targets behind the same obstacle.
  const blocked = new Set<string>()
  const maxFailures = 2
  let failures = 0
  let broken = 0
  let collectedBlocks = 0
  let acquired = 0
  const acquiredByItem: Record<string, number> = {}
  let interrupted = false
  let lastFailureReason: string | undefined

  const buildResult = () => finalizeCollectionResult({
    target: normalizedBlockType,
    unit,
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

    while ((unit === 'blocks' ? collectedBlocks < num : acquired < num) && failures < maxFailures && !localAbort.signal.aborted) {
      const blocks = getNearestBlocks(mineflayer, [...blockTypes], range, blocked.size + 1)
      const block = blocks.find(candidate => !blocked.has(candidate.position.toString()))

      if (!block) {
        if (acquired === 0)
          logger.log(`No ${blockType} nearby to collect.`)
        else logger.log(`No more ${blockType} nearby to collect.`)
        lastFailureReason ??= 'resource_missing'
        break
      }

      try {
        // Prepare tools before recording the inventory baseline so crafting consumption does not skew deltas.
        if (mineflayer.bot.game.gameMode !== 'creative') {
          await mineflayer.bot.tool.equipForBlock(block)
          if (localAbort.signal.aborted) {
            interrupted = true
            return buildResult()
          }
          let itemId = mineflayer.bot.heldItem ? mineflayer.bot.heldItem.type : null
          if (!block.canHarvest(itemId)) {
            logger.log(`Don't have right tools to harvest ${block.name}.`)
            if (block.name.includes('ore') || block.name.includes('stone')) {
              await ensurePickaxe(mineflayer, 1, { signal: localAbort.signal })
              if (localAbort.signal.aborted) {
                interrupted = true
                return buildResult()
              }
              // Re-equip after crafting/ensuring tool and re-check harvestability.
              await mineflayer.bot.tool.equipForBlock(block)
              if (localAbort.signal.aborted) {
                interrupted = true
                return buildResult()
              }
              itemId = mineflayer.bot.heldItem ? mineflayer.bot.heldItem.type : null
            }
            if (!block.canHarvest(itemId)) {
              throw new ActionError(
                'RESOURCE_MISSING',
                `Don't have right tools to harvest ${block.name}`,
                { blockType: block.name },
              )
            }
          }
        }

        // Implement vein mining
        const veinBlocks = findVeinBlocks(mineflayer, block, 100, range, 1)

        for (const veinBlock of veinBlocks) {
          if ((unit === 'blocks' ? collectedBlocks >= num : acquired >= num) || localAbort.signal.aborted)
            break

          const key = veinBlock.position.toString()
          if (blocked.has(key))
            continue

          // Move to the block using pathfinder
          const goal = new pathfinder.goals.GoalGetToBlock(
            veinBlock.position.x,
            veinBlock.position.y,
            veinBlock.position.z,
          )
          const navResult = await patchedGoto(mineflayer.bot, goal)
          if (localAbort.signal.aborted) {
            interrupted = true
            return buildResult()
          }
          if (!navResult.ok) {
            logger.log(`Failed to reach ${blockType} block: ${navResult.reason} - ${navResult.message}`)
            lastFailureReason = 'unreachable'
            blocked.add(key)
            failures++
            if (failures >= maxFailures)
              break
            continue
          }

          const beforeBreakCounts = getItemCountsByNames(mineflayer, allowedDropItems)
          const broke = await breakBlockAt(mineflayer, veinBlock.position.x, veinBlock.position.y, veinBlock.position.z, {
            signal: localAbort.signal,
          })

          if (localAbort.signal.aborted) {
            const immediateDelta = computeAcquiredItemsDelta(beforeBreakCounts, getItemCountsByNames(mineflayer, allowedDropItems))
            if (immediateDelta.acquired > 0) {
              acquired += immediateDelta.acquired
              collectedBlocks++
              mergeItemCounts(acquiredByItem, immediateDelta.acquiredByItem)
            }
            interrupted = true
            return buildResult()
          }

          if (!broke) {
            lastFailureReason = 'break_failed'
            blocked.add(key)
            failures++
            if (failures >= maxFailures)
              break
            continue
          }

          broken++

          const pickupResult = await pickupNearbyItems(mineflayer, 5, { signal: localAbort.signal })
          if (localAbort.signal.aborted || pickupResult.interrupted) {
            const immediateDelta = computeAcquiredItemsDelta(beforeBreakCounts, getItemCountsByNames(mineflayer, allowedDropItems))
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
            if (immediateDelta.acquired === 0) {
              failures++
              if (failures >= maxFailures)
                break
            }
            continue
          }

          const delta = await waitForAcquiredItemsDelta(mineflayer, allowedDropItems, beforeBreakCounts, {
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

          // Check if inventory is full
          if (mineflayer.bot.inventory?.emptySlotCount?.() === 0) {
            logger.log('Inventory is full, cannot collect more items.')
            lastFailureReason = 'inventory_full'
            return buildResult()
          }
        }
      }
      catch (err) {
        if (localAbort.signal.aborted || (err instanceof ActionError && err.code === 'INTERRUPTED')) {
          interrupted = true
          if (err instanceof ActionError && typeof err.context?.reason === 'string' && !interruptReason)
            interruptReason = err.context.reason
          return buildResult()
        }

        logger.log(`Failed to collect ${blockType}: ${err}.`)
        if (isMessagable(err) && err.message.includes('Digging aborted')) {
          lastFailureReason = 'break_failed'
          break
        }

        if (err instanceof ActionError && (err.code === 'CRAFTING_FAILED' || err.code === 'RESOURCE_MISSING')) {
          lastFailureReason = err.code.toLowerCase()
          if (acquired > 0)
            return buildResult()
          // Don't get stuck in retry loop when nothing was gathered yet.
          throw err
        }

        lastFailureReason = 'break_failed'
        failures++
      }
    }

    if (localAbort.signal.aborted)
      interrupted = true

    const result = buildResult()
    logger.log(`Collected ${result.acquired} ${blockType} item(s) from ${result.broken} broken block(s).`)
    return result
  }
  finally {
    mineflayer.off?.('interrupt', recordInterrupt)
    externalSignal?.removeEventListener('abort', onAbort)
  }
}

// Function to find connected blocks (vein mining)
function findVeinBlocks(
  mineflayer: Mineflayer,
  startBlock: Block,
  maxBlocks = 100,
  maxDistance = 16,
  floodRadius = 1,
): Block[] {
  const veinBlocks: Block[] = []
  const visited = new Set<string>()
  const queue: Block[] = [startBlock]

  while (queue.length > 0 && veinBlocks.length < maxBlocks) {
    const block = queue.shift()
    if (!block)
      continue
    const key = block.position.toString()

    if (visited.has(key))
      continue
    visited.add(key)

    if (block.name !== startBlock.name)
      continue
    if (block.position.distanceTo(startBlock.position) > maxDistance)
      continue

    veinBlocks.push(block)

    // Check neighboring blocks within floodRadius
    for (let dx = -floodRadius; dx <= floodRadius; dx++) {
      for (let dy = -floodRadius; dy <= floodRadius; dy++) {
        for (let dz = -floodRadius; dz <= floodRadius; dz++) {
          if (dx === 0 && dy === 0 && dz === 0)
            continue // Skip the current block
          const neighborPos = block.position.offset(dx, dy, dz)
          const neighborBlock = mineflayer.bot.blockAt(neighborPos)
          if (neighborBlock && !visited.has(neighborPos.toString())) {
            queue.push(neighborBlock)
          }
        }
      }
    }
  }

  return veinBlocks
}
