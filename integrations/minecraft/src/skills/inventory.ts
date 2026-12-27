import type { Entity } from 'prismarine-entity'

import type { Mineflayer } from '../libs/mineflayer'

import { ActionError } from '../utils/errors'
import { log } from './base'
import { withContainer } from './containers'
import { goToPlayer, goToPosition } from './movement'
import { getNearestBlock } from './world'

export async function equip(mineflayer: Mineflayer, itemName: string): Promise<boolean> {
  const item = mineflayer.bot.inventory.slots.find(slot => slot && slot.name === itemName)
  if (!item) {
    log(mineflayer, `You do not have any ${itemName} to equip.`)
    return false
  }

  if (itemName.includes('leggings')) {
    await mineflayer.bot.equip(item, 'legs')
  }
  else if (itemName.includes('boots')) {
    await mineflayer.bot.equip(item, 'feet')
  }
  else if (itemName.includes('helmet')) {
    await mineflayer.bot.equip(item, 'head')
  }
  else if (itemName.includes('chestplate') || itemName.includes('elytra')) {
    await mineflayer.bot.equip(item, 'torso')
  }
  else if (itemName.includes('shield')) {
    await mineflayer.bot.equip(item, 'off-hand')
  }
  else {
    await mineflayer.bot.equip(item, 'hand')
  }

  log(mineflayer, `Equipped ${itemName}.`)
  return true
}

export interface DiscardOptions {
  signal?: AbortSignal
}

function getAbortReason(signal?: AbortSignal): string | undefined {
  return typeof signal?.reason === 'string' && signal.reason.trim() ? signal.reason : undefined
}

interface DroppedItemInfo {
  type?: number
  name?: string
  count: number
}

function extractDroppedItemInfo(mineflayer: Mineflayer, entity: Entity): DroppedItemInfo | null {
  if (typeof entity.getDroppedItem === 'function') {
    const dropped = entity.getDroppedItem()
    if (dropped) {
      return {
        type: dropped.type,
        name: dropped.name,
        count: Math.max(1, dropped.count ?? 1),
      }
    }
  }

  const metadata = entity.metadata
  if (!metadata || typeof metadata !== 'object')
    return null

  const entries = Array.isArray(metadata) ? metadata : Object.values(metadata)
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object')
      continue
    const slot = entry as {
      itemId?: unknown
      blockId?: unknown
      type?: unknown
      itemCount?: unknown
      count?: unknown
      name?: unknown
    }
    const rawType = typeof slot.itemId === 'number'
      ? slot.itemId
      : typeof slot.blockId === 'number'
        ? slot.blockId
        : typeof slot.type === 'number'
          ? slot.type
          : undefined
    const rawName = typeof slot.name === 'string'
      ? slot.name
      : (rawType !== undefined ? mineflayer.bot.registry?.items?.[rawType]?.name : undefined)
    if (rawType === undefined && rawName === undefined)
      continue
    const rawCount = typeof slot.itemCount === 'number'
      ? slot.itemCount
      : typeof slot.count === 'number'
        ? slot.count
        : 1
    return {
      type: rawType,
      name: rawName,
      count: Math.max(1, rawCount),
    }
  }

  return null
}

export async function discard(
  mineflayer: Mineflayer,
  itemName: string,
  num = -1,
  options?: DiscardOptions,
): Promise<boolean> {
  const externalSignal = options?.signal
  const localAbort = new AbortController()
  let interruptReason: string | undefined

  const recordInterrupt = (reason?: string) => {
    if (typeof reason === 'string' && reason.trim() && !interruptReason)
      interruptReason = reason.trim()
    localAbort.abort(interruptReason)
  }

  const onAbort = () => {
    recordInterrupt(getAbortReason(externalSignal))
  }

  if (externalSignal?.aborted)
    onAbort()

  mineflayer.once?.('interrupt', recordInterrupt)
  externalSignal?.addEventListener('abort', onAbort, { once: true })

  let discarded = 0
  try {
    while (true) {
      if (localAbort.signal.aborted) {
        throw new ActionError('INTERRUPTED', `Interrupted while discarding ${itemName}`, {
          item: itemName,
          tossed: discarded,
          reason: interruptReason ?? 'cancelled',
        })
      }

      const item = mineflayer.bot.inventory.items().find(item => item.name === itemName)
      if (!item) {
        break
      }

      const toDiscard = num === -1 ? item.count : Math.min(num - discarded, item.count)
      await mineflayer.bot.toss(item.type, null, toDiscard)
      discarded += toDiscard

      if (localAbort.signal.aborted) {
        throw new ActionError('INTERRUPTED', `Interrupted while discarding ${itemName}`, {
          item: itemName,
          tossed: discarded,
          reason: interruptReason ?? 'cancelled',
        })
      }

      if (num !== -1 && discarded >= num) {
        break
      }
    }

    if (discarded === 0) {
      log(mineflayer, `You do not have any ${itemName} to discard.`)
      return false
    }

    log(mineflayer, `Discarded ${discarded} ${itemName}.`)
    return true
  }
  finally {
    mineflayer.off?.('interrupt', recordInterrupt)
    externalSignal?.removeEventListener('abort', onAbort)
  }
}

export async function putInChest(mineflayer: Mineflayer, itemName: string, num = -1): Promise<boolean> {
  const chest = getNearestBlock(mineflayer, 'chest', 32)
  if (!chest) {
    log(mineflayer, 'Could not find a chest nearby.')
    return false
  }

  const item = mineflayer.bot.inventory.items().find(item => item.name === itemName)
  if (!item) {
    log(mineflayer, `You do not have any ${itemName} to put in the chest.`)
    return false
  }

  const toPut = num === -1 ? item.count : Math.min(num, item.count)
  await goToPosition(mineflayer, chest.position.x, chest.position.y, chest.position.z, 2)
  await withContainer(mineflayer, chest, container => container.deposit(item.type, null, toPut))
  log(mineflayer, `Successfully put ${toPut} ${itemName} in the chest.`)
  return true
}

export async function takeFromChest(mineflayer: Mineflayer, itemName: string, num = -1): Promise<boolean> {
  const chest = getNearestBlock(mineflayer, 'chest', 32)
  if (!chest) {
    log(mineflayer, 'Could not find a chest nearby.')
    return false
  }

  await goToPosition(mineflayer, chest.position.x, chest.position.y, chest.position.z, 2)
  return withContainer(mineflayer, chest, async (container) => {
    const item = container.containerItems().find(item => item.name === itemName)
    if (!item) {
      log(mineflayer, `Could not find any ${itemName} in the chest.`)
      return false
    }
    const toTake = num === -1 ? item.count : Math.min(num, item.count)
    await container.withdraw(item.type, null, toTake)
    log(mineflayer, `Successfully took ${toTake} ${itemName} from the chest.`)
    return true
  })
}

export async function viewChest(mineflayer: Mineflayer): Promise<boolean> {
  const chest = getNearestBlock(mineflayer, 'chest', 32)
  if (!chest) {
    log(mineflayer, 'Could not find a chest nearby.')
    return false
  }

  await goToPosition(mineflayer, chest.position.x, chest.position.y, chest.position.z, 2)
  await withContainer(mineflayer, chest, async (container) => {
    const items = container.containerItems()
    if (items.length === 0) {
      log(mineflayer, 'The chest is empty.')
    }
    else {
      log(mineflayer, 'The chest contains:')
      for (const item of items) {
        log(mineflayer, `${item.count} ${item.name}`)
      }
    }
  })
  return true
}

/**
 * Consume (eat/drink) an item from the bot's inventory.
 * @param mineflayer The mineflayer instance.
 * @param itemName The name of the item to consume.
 * @throws {ActionError} When the item is not found in inventory.
 */
export async function consume(mineflayer: Mineflayer, itemName = ''): Promise<void> {
  const item = mineflayer.bot.inventory.items().find(item => itemName ? item.name === itemName : item.name.includes('food'))

  if (!item) {
    const name = itemName || 'food'
    log(mineflayer, `You do not have any ${name} to eat.`)
    throw new ActionError('ITEM_NOT_FOUND', `You do not have any ${name} to eat`, { item: name })
  }

  await mineflayer.bot.equip(item, 'hand')
  await mineflayer.bot.consume()
  log(mineflayer, `Consumed ${item.name}.`)
}

export interface GiveToPlayerOptions {
  signal?: AbortSignal
}

export async function giveToPlayer(
  mineflayer: Mineflayer,
  itemType: string,
  username: string,
  num = 1,
  options?: GiveToPlayerOptions,
): Promise<void> {
  if (options?.signal?.aborted) {
    throw new ActionError('INTERRUPTED', `Failed to give ${itemType} to ${username}, action was cancelled`, {
      item: itemType,
      target: username,
      reason: getAbortReason(options.signal) ?? 'cancelled',
    })
  }

  const player = mineflayer.bot.players[username]?.entity
  if (!player) {
    log(mineflayer, `Could not find ${username}.`)
    throw new ActionError('TARGET_NOT_FOUND', `Could not find ${username}`, { target: username })
  }

  // Move to player position
  const navResult = await goToPlayer(mineflayer, username, 3)
  if (!navResult.ok) {
    if (options?.signal?.aborted) {
      throw new ActionError('INTERRUPTED', `Interrupted while moving to ${username}`, {
        item: itemType,
        target: username,
        reason: getAbortReason(options.signal) ?? 'cancelled',
      })
    }
    throw new ActionError('NAVIGATION_FAILED', navResult.message, {
      target: username,
      reason: navResult.reason,
    })
  }

  if (options?.signal?.aborted) {
    throw new ActionError('INTERRUPTED', `Failed to give ${itemType} to ${username}, action was cancelled`, {
      item: itemType,
      target: username,
      reason: getAbortReason(options.signal) ?? 'cancelled',
    })
  }

  // Look at player before dropping items
  await mineflayer.bot.lookAt(player.position)

  if (options?.signal?.aborted) {
    throw new ActionError('INTERRUPTED', `Failed to give ${itemType} to ${username}, action was cancelled`, {
      item: itemType,
      target: username,
      reason: getAbortReason(options.signal) ?? 'cancelled',
    })
  }

  // Drop items and wait for collection
  await dropItemsAndWaitForCollection(mineflayer, itemType, username, num, options)
}

async function dropItemsAndWaitForCollection(
  mineflayer: Mineflayer,
  itemType: string,
  username: string,
  num: number,
  options?: GiveToPlayerOptions,
): Promise<void> {
  const matchingItems = mineflayer.bot.inventory.items().filter(item => item.name === itemType)
  if (matchingItems.length === 0) {
    log(mineflayer, `You do not have any ${itemType} to discard.`)
    throw new ActionError('ITEM_NOT_FOUND', `You do not have any ${itemType} to give`, { item: itemType })
  }

  const tossedItemTypeIds = new Set<number>(matchingItems.map(item => item.type))
  const registryItemId = mineflayer.bot.registry?.itemsByName?.[itemType]?.id
  if (typeof registryItemId === 'number')
    tossedItemTypeIds.add(registryItemId)

  const existingEntityIds = new Set(
    Object.values(mineflayer.bot.entities ?? {})
      .filter((entity): entity is Entity => Boolean(entity))
      .map(entity => entity.id),
  )

  const externalSignal = options?.signal
  const localAbort = new AbortController()
  let interruptReason: string | undefined

  const matchesExpectedItem = (info: DroppedItemInfo): boolean => {
    if (info.type !== undefined && tossedItemTypeIds.has(info.type))
      return true
    if (info.name === itemType)
      return true
    return false
  }

  return new Promise((resolve, reject) => {
    let settled = false
    let tossingFinished = false
    let receivedCount = 0
    const trackedDrops = new Map<number, number>()
    const countedEntityIds = new Set<number>()

    let timeout: ReturnType<typeof setTimeout> | null = null
    let onItemDrop: (entity: Entity) => void = () => {}
    let onCollect: (collector: Entity, collected?: Entity) => void = () => {}
    let onInterrupt: (reason?: string) => void = () => {}
    let onAbort: () => void = () => {}

    const cleanup = () => {
      if (timeout !== null) {
        clearTimeout(timeout)
        timeout = null
      }
      mineflayer.bot.removeListener('itemDrop', onItemDrop)
      mineflayer.bot.removeListener('playerCollect', onCollect)
      mineflayer.removeListener('interrupt', onInterrupt)
      externalSignal?.removeEventListener('abort', onAbort)
    }

    const finishResolve = () => {
      if (settled)
        return
      settled = true
      cleanup()
      resolve()
    }

    const finishReject = (error: unknown) => {
      if (settled)
        return
      settled = true
      cleanup()
      reject(error)
    }

    const triggerInterrupt = (reason?: string) => {
      if (typeof reason === 'string' && reason.trim() && !interruptReason)
        interruptReason = reason.trim()
      if (!localAbort.signal.aborted)
        localAbort.abort(interruptReason)
      finishReject(new ActionError('INTERRUPTED', `Failed to give ${itemType} to ${username}, action was cancelled`, {
        item: itemType,
        target: username,
        tossed: num,
        received: receivedCount,
        reason: interruptReason ?? 'cancelled',
      }))
    }

    onItemDrop = (entity: Entity) => {
      if (!entity || existingEntityIds.has(entity.id))
        return
      const info = extractDroppedItemInfo(mineflayer, entity)
      if (info) {
        if (!matchesExpectedItem(info))
          return
        trackedDrops.set(entity.id, info.count)
      }
      else if (entity.name === 'item') {
        trackedDrops.set(entity.id, 1)
      }
    }

    onCollect = (collector: Entity, collected?: Entity) => {
      if (collector.username !== username || !collected)
        return
      if (existingEntityIds.has(collected.id) || countedEntityIds.has(collected.id))
        return

      const info = extractDroppedItemInfo(mineflayer, collected)
      let matchedCount: number
      if (info) {
        if (!matchesExpectedItem(info))
          return
        matchedCount = info.count
      }
      else if (trackedDrops.has(collected.id)) {
        matchedCount = trackedDrops.get(collected.id)!
      }
      else {
        // Ignore unidentifiable drops that were not correlated with this toss.
        return
      }

      countedEntityIds.add(collected.id)
      receivedCount += matchedCount
      if (tossingFinished && receivedCount >= num) {
        log(mineflayer, `${username} received ${receivedCount} ${itemType}.`)
        finishResolve()
      }
    }

    onInterrupt = (reason?: string) => {
      triggerInterrupt(reason)
    }

    onAbort = () => {
      triggerInterrupt(getAbortReason(externalSignal))
    }

    if (externalSignal?.aborted) {
      onAbort()
      return
    }

    // Register listeners before tossing so pickups emitted mid-toss are correlated and multi-stack tosses stop on cancel.
    mineflayer.bot.on('itemDrop', onItemDrop)
    mineflayer.bot.on('playerCollect', onCollect)
    mineflayer.once('interrupt', onInterrupt)
    externalSignal?.addEventListener('abort', onAbort, { once: true })

    void discard(mineflayer, itemType, num, { signal: localAbort.signal })
      .then((discarded) => {
        if (settled)
          return
        if (localAbort.signal.aborted) {
          triggerInterrupt(interruptReason)
          return
        }
        if (!discarded) {
          finishReject(new ActionError('ITEM_NOT_FOUND', `You do not have any ${itemType} to give`, { item: itemType }))
          return
        }

        tossingFinished = true
        if (receivedCount >= num) {
          log(mineflayer, `${username} received ${receivedCount} ${itemType}.`)
          finishResolve()
          return
        }

        timeout = setTimeout(() => {
          // Never re-toss on unconfirmed receipt so the recipient cannot receive duplicate items.
          finishReject(new ActionError('DELIVERY_UNCONFIRMED', `Failed to give ${itemType} to ${username}: receipt was not confirmed`, {
            item: itemType,
            target: username,
            tossed: num,
            received: receivedCount,
            receiptConfirmed: false,
            retryToss: false,
          }))
        }, 3000)
      })
      .catch((error) => {
        if (settled)
          return
        if (localAbort.signal.aborted || (error instanceof ActionError && error.code === 'INTERRUPTED')) {
          const errorReason = error instanceof ActionError && typeof error.context?.reason === 'string'
            ? error.context.reason
            : undefined
          triggerInterrupt(errorReason ?? interruptReason)
          return
        }
        finishReject(error)
      })
  })
}
