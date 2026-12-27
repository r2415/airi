import type { ActionExecutionStatus, CollectActionData } from '../../cognitive/action/types'
import type { Mineflayer } from '../../libs/mineflayer'

import { sleepWithAbort } from '../../utils/abortable-sleep'
import { WOOD_TYPES } from '../../utils/mcdata'
import { expandCollectibleBlockAliases } from './block-type-normalizer'
import { computeAcquiredItemsDelta, getItemCountsByNames } from './inventory'

/** Default ceiling for waiting on delayed server inventory updates after drop pickup. */
const DEFAULT_DROP_CONFIRM_TIMEOUT_MS = 500
const DEFAULT_DROP_CONFIRM_POLL_MS = 100

/** Fallback drops used only when a bot registry omits `blocksByName[name].drops`. */
const FALLBACK_BLOCK_DROPS: Record<string, readonly string[]> = {
  iron_ore: ['raw_iron'],
  deepslate_iron_ore: ['raw_iron'],
  gold_ore: ['raw_gold'],
  deepslate_gold_ore: ['raw_gold'],
  copper_ore: ['raw_copper'],
  deepslate_copper_ore: ['raw_copper'],
  coal_ore: ['coal'],
  deepslate_coal_ore: ['coal'],
  diamond_ore: ['diamond'],
  deepslate_diamond_ore: ['diamond'],
  emerald_ore: ['emerald'],
  deepslate_emerald_ore: ['emerald'],
  lapis_ore: ['lapis_lazuli'],
  deepslate_lapis_ore: ['lapis_lazuli'],
  redstone_ore: ['redstone'],
  deepslate_redstone_ore: ['redstone'],
  stone: ['cobblestone'],
  grass_block: ['dirt'],
  wall_torch: ['torch'],
}

export interface CollectBlockResult extends CollectActionData {
  status: ActionExecutionStatus
  reason: string
  interrupted: boolean
}

function getAllLogBlockNames(mineflayer: Mineflayer): string[] {
  const blocksArray = mineflayer.bot.registry?.blocksArray
  if (Array.isArray(blocksArray) && blocksArray.length > 0) {
    const names = blocksArray
      .map(block => block.name)
      .filter(name => name.endsWith('_log') && !name.startsWith('stripped_'))
    if (names.length > 0)
      return [...new Set(names)]
  }
  return WOOD_TYPES.map(wood => `${wood}_log`)
}

/**
 * Resolves a requested block alias (such as `log` or `iron`) to concrete registry block names.
 *
 * @example
 * resolveCollectibleBlockNames(mineflayer, 'iron')
 * // => ['iron_ore', 'deepslate_iron_ore']
 */
export function resolveCollectibleBlockNames(mineflayer: Mineflayer, blockType: string): string[] {
  const normalized = blockType.trim().toLowerCase()
  if (!normalized)
    return []

  if (normalized === 'log')
    return getAllLogBlockNames(mineflayer)

  const expanded = expandCollectibleBlockAliases(normalized)
  const blocksByName = mineflayer.bot.registry?.blocksByName
  if (!blocksByName)
    return expanded

  const existing = expanded.filter(name => blocksByName[name] !== undefined)
  return existing.length > 0 ? existing : expanded
}

/**
 * Resolves item names that breaking `candidateBlockNames` can legitimately add to inventory.
 */
export function resolveExpectedDropItemNames(
  mineflayer: Mineflayer,
  requestedType: string,
  candidateBlockNames: readonly string[],
): Set<string> {
  const allowed = new Set<string>()
  const blocksByName = mineflayer.bot.registry?.blocksByName
  const itemsById = mineflayer.bot.registry?.items

  for (const blockName of candidateBlockNames) {
    allowed.add(blockName)

    const dropIds = blocksByName?.[blockName]?.drops
    if (Array.isArray(dropIds)) {
      for (const dropId of dropIds) {
        if (typeof dropId !== 'number')
          continue
        const itemName = itemsById?.[dropId]?.name
        if (itemName)
          allowed.add(itemName)
      }
    }

    const fallbackDrops = FALLBACK_BLOCK_DROPS[blockName]
    if (fallbackDrops) {
      for (const name of fallbackDrops)
        allowed.add(name)
    }
  }

  if (requestedType.trim().toLowerCase() === 'log') {
    for (const logName of getAllLogBlockNames(mineflayer))
      allowed.add(logName)
  }

  return allowed
}

export function mergeItemCounts(target: Record<string, number>, delta: Record<string, number>): void {
  for (const [itemName, count] of Object.entries(delta)) {
    if (count > 0)
      target[itemName] = (target[itemName] ?? 0) + count
  }
}

/**
 * Checks inventory immediately for gained target items, polling up to `timeoutMs`
 * if the server has not yet delivered pickup packets.
 */
export async function waitForAcquiredItemsDelta(
  mineflayer: Mineflayer,
  allowedDropItems: ReadonlySet<string>,
  beforeCounts: Record<string, number>,
  options?: {
    signal?: AbortSignal
    timeoutMs?: number
    pollMs?: number
  },
): Promise<{ acquired: number, acquiredByItem: Record<string, number> }> {
  const initialDelta = computeAcquiredItemsDelta(beforeCounts, getItemCountsByNames(mineflayer, allowedDropItems))
  if (initialDelta.acquired > 0 || options?.signal?.aborted)
    return initialDelta

  const timeoutMs = options?.timeoutMs ?? DEFAULT_DROP_CONFIRM_TIMEOUT_MS
  const pollMs = options?.pollMs ?? DEFAULT_DROP_CONFIRM_POLL_MS
  const deadline = Date.now() + Math.max(0, timeoutMs)
  let latestDelta = initialDelta

  while (Date.now() < deadline && !options?.signal?.aborted) {
    const remaining = deadline - Date.now()
    if (remaining <= 0)
      break
    await sleepWithAbort(Math.min(pollMs, remaining), options?.signal)
    if (options?.signal?.aborted)
      break
    latestDelta = computeAcquiredItemsDelta(beforeCounts, getItemCountsByNames(mineflayer, allowedDropItems))
    if (latestDelta.acquired > 0)
      return latestDelta
  }

  return computeAcquiredItemsDelta(beforeCounts, getItemCountsByNames(mineflayer, allowedDropItems))
}

export interface FinalizeCollectionInput {
  target: string
  unit: 'blocks' | 'items'
  requested: number
  broken: number
  collectedBlocks: number
  acquired: number
  acquiredByItem: Record<string, number>
  interrupted: boolean
  interruptReason?: string
  failureReason?: string
}

export function finalizeCollectionResult(input: FinalizeCollectionInput): CollectBlockResult {
  const completedCount = input.unit === 'blocks' ? input.collectedBlocks : input.acquired
  let status: ActionExecutionStatus
  let reason: string

  if (input.interrupted) {
    status = 'cancelled'
    reason = input.interruptReason?.trim() || 'cancelled'
  }
  else if (completedCount >= input.requested) {
    status = 'completed'
    reason = 'ok'
  }
  else if (input.acquired > 0) {
    status = 'partial'
    reason = input.failureReason?.trim() || 'resource_missing'
  }
  else {
    status = 'failed'
    reason = input.failureReason?.trim() || 'resource_missing'
  }

  return {
    target: input.target,
    unit: input.unit,
    requested: input.requested,
    broken: input.broken,
    collectedBlocks: input.collectedBlocks,
    acquired: input.acquired,
    acquiredByItem: input.acquiredByItem,
    status,
    reason,
    interrupted: input.interrupted,
  }
}
