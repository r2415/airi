import type { Bot } from 'mineflayer'
import type { Entity } from 'prismarine-entity'
import type { Item as PrismarineItem } from 'prismarine-item'

import type { Mineflayer } from '../libs/mineflayer'

import { EventEmitter } from 'node:events'

import EventEmitter3 from 'eventemitter3'
import minecraftData from 'minecraft-data'
import prismarineItem from 'prismarine-item'

import { Vec3 } from 'vec3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { giveToPlayer } from './inventory'

const registry = minecraftData('1.21.4')
const Item = prismarineItem('1.21.4')

function entity(id: number, username?: string, droppedItem?: PrismarineItem): Entity {
  const fields: Partial<Entity> = {
    id,
    username,
    position: new Vec3(0, 64, 0),
    ...(droppedItem && {
      name: 'item',
      getDroppedItem: () => droppedItem,
    }),
  }
  return fields as Entity
}

function fixture(options?: {
  inventoryItems?: PrismarineItem[]
  existingEntities?: Record<string, Entity>
}) {
  const recipient = entity(1, 'Alex')
  const bystander = entity(2, 'Bob')
  const bread = new Item(registry.itemsByName.bread.id, 1)
  const dirt = new Item(registry.itemsByName.dirt.id, 1)
  const drop = entity(3, undefined, bread)
  const unrelatedDrop = entity(4, undefined, dirt)
  const secondUnrelatedDrop = entity(5, undefined, dirt)
  const inventoryItems = options?.inventoryItems ? [...options.inventoryItems] : [bread]
  const toss = vi.fn<Bot['toss']>().mockResolvedValue()
  const chat = vi.fn<Bot['chat']>()
  const inventory: Partial<Bot['inventory']> = { items: () => [...inventoryItems] }
  const player: Partial<Bot['players'][string]> = { entity: recipient }
  const events = new EventEmitter()
  const fields: Partial<Bot> = {
    registry: registry as Bot['registry'],
    entities: options?.existingEntities ?? { 1: recipient, 2: bystander },
    players: { Alex: player as Bot['players'][string] },
    inventory: inventory as Bot['inventory'],
    lookAt: vi.fn<Bot['lookAt']>().mockResolvedValue(),
    toss,
    chat,
  }
  const bot = fields as Bot
  bot.on = (event, listener) => {
    events.on(event, listener)
    return bot
  }
  bot.once = (event, listener) => {
    events.once(event, listener)
    return bot
  }
  bot.removeListener = (event, listener) => {
    events.removeListener(event, listener)
    return bot
  }
  bot.emit = (event, ...args) => events.emit(event, ...args)
  bot.listenerCount = event => events.listenerCount(event)
  // Use the public teleport navigation path with a stubbed network boundary.
  // No live bot or server is needed to exercise gift collection.
  const mineflayer = Object.assign(new EventEmitter3(), { bot, allowCheats: true }) as Mineflayer

  return { mineflayer, bot, recipient, bystander, drop, unrelatedDrop, secondUnrelatedDrop, bread, dirt, toss, chat, inventoryItems }
}

function expectCleanedUp(mineflayer: Mineflayer) {
  expect(mineflayer.bot.listenerCount('entitySpawn')).toBe(0)
  expect(mineflayer.bot.listenerCount('itemDrop')).toBe(0)
  expect(mineflayer.bot.listenerCount('playerCollect')).toBe(0)
  expect(mineflayer.listenerCount('interrupt')).toBe(0)
  expect(vi.getTimerCount()).toBe(0)
}

describe('giveToPlayer collection', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  // ROOT CAUSE:
  // A once listener is removed even when an unrelated player collects an item.
  // Keep listening until the recipient collects, or the action ends.
  it('still accepts the recipient after another player collects an item', async () => {
    const { mineflayer, bot, recipient, bystander, drop, unrelatedDrop, bread, toss, chat } = fixture()
    const result = giveToPlayer(mineflayer, 'bread', 'Alex', 1)
    const assertion = expect(result).resolves.toBeUndefined()
    await vi.advanceTimersByTimeAsync(0)

    bot.emit('itemDrop', drop)
    bot.emit('playerCollect', bystander, unrelatedDrop)
    bot.emit('playerCollect', recipient, drop)
    await Promise.all([assertion, vi.advanceTimersByTimeAsync(3000)])
    expect(toss).toHaveBeenCalledExactlyOnceWith(bread.type, null, 1)
    expect(chat).toHaveBeenCalledExactlyOnceWith('/tp @s Alex')
    expectCleanedUp(mineflayer)
  })

  it('resolves and removes listeners when the recipient collects the tossed item', async () => {
    const { mineflayer, bot, recipient, drop } = fixture()
    const result = giveToPlayer(mineflayer, 'bread', 'Alex', 1)
    await vi.advanceTimersByTimeAsync(0)

    bot.emit('itemDrop', drop)
    bot.emit('playerCollect', recipient, drop)
    await expect(result).resolves.toBeUndefined()
    expectCleanedUp(mineflayer)
  })

  it('returns DELIVERY_UNCONFIRMED when the recipient only collects a different item', async () => {
    const { mineflayer, bot, recipient, unrelatedDrop, bread, toss } = fixture()
    const result = giveToPlayer(mineflayer, 'bread', 'Alex', 1)
    const assertion = expect(result).rejects.toMatchObject({
      code: 'DELIVERY_UNCONFIRMED',
      context: expect.objectContaining({
        received: 0,
        receiptConfirmed: false,
        retryToss: false,
      }),
    })
    await vi.advanceTimersByTimeAsync(0)

    bot.emit('itemDrop', unrelatedDrop)
    bot.emit('playerCollect', recipient, unrelatedDrop)
    await vi.advanceTimersByTimeAsync(3000)

    await assertion
    expect(toss).toHaveBeenCalledExactlyOnceWith(bread.type, null, 1)
    expectCleanedUp(mineflayer)
  })

  it('requires collecting the requested quantity across tossed stacks', async () => {
    const firstBread = new Item(registry.itemsByName.bread.id, 1)
    const secondBread = new Item(registry.itemsByName.bread.id, 1)
    const firstDrop = entity(10, undefined, firstBread)
    const secondDrop = entity(11, undefined, secondBread)
    const { mineflayer, bot, recipient, inventoryItems, toss } = fixture({
      inventoryItems: [firstBread, secondBread],
    })
    toss.mockImplementation(async () => {
      inventoryItems.shift()
    })

    const partialAttempt = giveToPlayer(mineflayer, 'bread', 'Alex', 2)
    const partialAssertion = expect(partialAttempt).rejects.toMatchObject({
      code: 'DELIVERY_UNCONFIRMED',
      context: expect.objectContaining({
        tossed: 2,
        received: 1,
        receiptConfirmed: false,
        retryToss: false,
      }),
    })
    await vi.advanceTimersByTimeAsync(0)
    bot.emit('itemDrop', firstDrop)
    bot.emit('itemDrop', secondDrop)
    bot.emit('playerCollect', recipient, firstDrop)
    await vi.advanceTimersByTimeAsync(3000)
    await partialAssertion
    expect(toss).toHaveBeenCalledTimes(2)
    expectCleanedUp(mineflayer)

    const thirdBread = new Item(registry.itemsByName.bread.id, 1)
    const fourthBread = new Item(registry.itemsByName.bread.id, 1)
    const thirdDrop = entity(12, undefined, thirdBread)
    const fourthDrop = entity(13, undefined, fourthBread)
    inventoryItems.push(thirdBread, fourthBread)

    const fullAttempt = giveToPlayer(mineflayer, 'bread', 'Alex', 2)
    await vi.advanceTimersByTimeAsync(0)
    bot.emit('itemDrop', thirdDrop)
    bot.emit('itemDrop', fourthDrop)
    bot.emit('playerCollect', recipient, thirdDrop)
    bot.emit('playerCollect', recipient, fourthDrop)
    await expect(fullAttempt).resolves.toBeUndefined()
    expect(toss).toHaveBeenCalledTimes(4)
    expectCleanedUp(mineflayer)
  })

  it('ignores pre-existing ground drops of the same item type', async () => {
    const existingBread = new Item(registry.itemsByName.bread.id, 1)
    const existingDrop = entity(99, undefined, existingBread)
    const { mineflayer, bot, recipient, toss } = fixture({
      existingEntities: { 99: existingDrop },
    })

    const result = giveToPlayer(mineflayer, 'bread', 'Alex', 1)
    const assertion = expect(result).rejects.toMatchObject({
      code: 'DELIVERY_UNCONFIRMED',
      context: expect.objectContaining({
        received: 0,
        receiptConfirmed: false,
        retryToss: false,
      }),
    })
    await vi.advanceTimersByTimeAsync(0)
    bot.emit('playerCollect', recipient, existingDrop)
    await vi.advanceTimersByTimeAsync(3000)

    await assertion
    expect(toss).toHaveBeenCalledTimes(1)
    expectCleanedUp(mineflayer)
  })

  // ROOT CAUSE:
  // onItemDrop tracked every new matching item without a tossed-quantity cap or origin check.
  // onCollect also accepted untracked matching items by item type alone.
  // Cap tracked drops to the tossed quantity, verify drop spawn origin against the bot, and ignore untracked collections.
  it('returns DELIVERY_UNCONFIRMED when the recipient only collects a matching item dropped by another player after the bot tosses', async () => {
    const otherDrop = entity(6, undefined, new Item(registry.itemsByName.bread.id, 1))
    const { mineflayer, bot, recipient, drop, bread, toss } = fixture()

    const result = giveToPlayer(mineflayer, 'bread', 'Alex', 1)
    const assertion = expect(result).rejects.toMatchObject({
      code: 'DELIVERY_UNCONFIRMED',
      context: expect.objectContaining({
        received: 0,
        receiptConfirmed: false,
        retryToss: false,
      }),
    })
    await vi.advanceTimersByTimeAsync(0)
    bot.emit('itemDrop', drop)
    bot.emit('itemDrop', otherDrop)
    bot.emit('playerCollect', recipient, otherDrop)
    await vi.advanceTimersByTimeAsync(3000)

    await assertion
    expect(toss).toHaveBeenCalledExactlyOnceWith(bread.type, null, 1)
    expectCleanedUp(mineflayer)
  })

  it('ignores a matching item dropped near another player before the bot drop spawns', async () => {
    const otherDrop = entity(6, undefined, new Item(registry.itemsByName.bread.id, 1))
    const botDrop = entity(7, undefined, new Item(registry.itemsByName.bread.id, 1))
    otherDrop.position = new Vec3(4, 65.3, 0)
    botDrop.position = new Vec3(0, 65.3, 0)

    const { mineflayer, bot, recipient, bystander, bread, toss } = fixture()
    bot.entity = entity(100, 'Bot')
    bystander.position = new Vec3(4, 64, 0)

    const result = giveToPlayer(mineflayer, 'bread', 'Alex', 1)
    const assertion = expect(result).rejects.toMatchObject({
      code: 'DELIVERY_UNCONFIRMED',
      context: expect.objectContaining({
        received: 0,
        receiptConfirmed: false,
        retryToss: false,
      }),
    })
    await vi.advanceTimersByTimeAsync(0)
    bot.emit('itemDrop', otherDrop)
    bot.emit('itemDrop', botDrop)
    bot.emit('playerCollect', recipient, otherDrop)
    await vi.advanceTimersByTimeAsync(3000)

    await assertion
    expect(toss).toHaveBeenCalledExactlyOnceWith(bread.type, null, 1)
    expectCleanedUp(mineflayer)
  })

  it('resolves when the recipient collects the bot drop after another player drops the same item first', async () => {
    const otherDrop = entity(6, undefined, new Item(registry.itemsByName.bread.id, 1))
    const botDrop = entity(7, undefined, new Item(registry.itemsByName.bread.id, 1))
    otherDrop.position = new Vec3(4, 65.3, 0)
    botDrop.position = new Vec3(0, 65.3, 0)

    const { mineflayer, bot, recipient, bystander, bread, toss } = fixture()
    bot.entity = entity(100, 'Bot')
    bystander.position = new Vec3(4, 64, 0)

    const result = giveToPlayer(mineflayer, 'bread', 'Alex', 1)
    await vi.advanceTimersByTimeAsync(0)
    bot.emit('itemDrop', otherDrop)
    bot.emit('itemDrop', botDrop)
    bot.emit('playerCollect', recipient, otherDrop)
    bot.emit('playerCollect', recipient, botDrop)

    await expect(result).resolves.toBeUndefined()
    expect(toss).toHaveBeenCalledExactlyOnceWith(bread.type, null, 1)
    expectCleanedUp(mineflayer)
  })

  it('returns DELIVERY_UNCONFIRMED when the recipient collects an untracked matching drop', async () => {
    const otherDrop = entity(6, undefined, new Item(registry.itemsByName.bread.id, 1))
    const { mineflayer, bot, recipient, bread, toss } = fixture()

    const result = giveToPlayer(mineflayer, 'bread', 'Alex', 1)
    const assertion = expect(result).rejects.toMatchObject({
      code: 'DELIVERY_UNCONFIRMED',
      context: expect.objectContaining({
        received: 0,
        receiptConfirmed: false,
        retryToss: false,
      }),
    })
    await vi.advanceTimersByTimeAsync(0)
    bot.emit('playerCollect', recipient, otherDrop)
    await vi.advanceTimersByTimeAsync(3000)

    await assertion
    expect(toss).toHaveBeenCalledExactlyOnceWith(bread.type, null, 1)
    expectCleanedUp(mineflayer)
  })

  it('stops tossing subsequent stacks when cancelled during the first toss', async () => {
    const stack1 = new Item(registry.itemsByName.bread.id, 1)
    const stack2 = new Item(registry.itemsByName.bread.id, 1)
    const abortController = new AbortController()
    const { mineflayer, inventoryItems, toss } = fixture({
      inventoryItems: [stack1, stack2],
    })

    toss.mockImplementation(async () => {
      inventoryItems.shift()
      abortController.abort('user_stop')
    })

    const result = giveToPlayer(mineflayer, 'bread', 'Alex', 2, { signal: abortController.signal })
    await expect(result).rejects.toMatchObject({
      code: 'INTERRUPTED',
      context: expect.objectContaining({
        reason: 'user_stop',
      }),
    })
    expect(toss).toHaveBeenCalledTimes(1)
    expectCleanedUp(mineflayer)
  })

  it('times out as DELIVERY_UNCONFIRMED without re-tossing after repeated unrelated collections', async () => {
    const { mineflayer, bot, bystander, unrelatedDrop, secondUnrelatedDrop, bread, toss } = fixture()
    const result = giveToPlayer(mineflayer, 'bread', 'Alex', 1)
    const assertion = expect(result).rejects.toMatchObject({
      code: 'DELIVERY_UNCONFIRMED',
      message: expect.stringContaining('not confirmed'),
      context: expect.objectContaining({
        receiptConfirmed: false,
        retryToss: false,
      }),
    })
    await vi.advanceTimersByTimeAsync(0)

    bot.emit('playerCollect', bystander, unrelatedDrop)
    await vi.advanceTimersByTimeAsync(2999)
    bot.emit('playerCollect', bystander, secondUnrelatedDrop)
    await vi.advanceTimersByTimeAsync(1)

    await assertion
    expect(toss).toHaveBeenCalledExactlyOnceWith(bread.type, null, 1)
    expectCleanedUp(mineflayer)
  })

  it('cancels on external AbortSignal without waiting for collection timeout', async () => {
    const { mineflayer, bot, recipient, drop } = fixture()
    const abortController = new AbortController()
    const result = giveToPlayer(mineflayer, 'bread', 'Alex', 1, { signal: abortController.signal })
    const assertion = expect(result).rejects.toMatchObject({
      code: 'INTERRUPTED',
      message: expect.stringContaining('cancelled'),
      context: expect.objectContaining({
        reason: 'user_stop',
      }),
    })
    await vi.advanceTimersByTimeAsync(0)

    abortController.abort('user_stop')
    bot.emit('playerCollect', recipient, drop)

    await assertion
    expectCleanedUp(mineflayer)
  })

  it('throws NAVIGATION_FAILED when movement stops without explicit cancellation', async () => {
    const { mineflayer, bot, toss } = fixture()
    mineflayer.allowCheats = false
    const events = new EventEmitter()
    const navigation = {
      goal: null as unknown,
      isMining: vi.fn(() => false),
      isBuilding: vi.fn(() => false),
      setMovements: vi.fn(),
      setGoal: vi.fn((next: unknown) => {
        navigation.goal = next
        events.emit('goal_updated', next, false)
      }),
    }
    Object.assign(bot, {
      registry,
      entity: { position: new Vec3(0, 64, 0) },
      pathfinder: navigation,
      on: events.on.bind(events),
      once: events.once.bind(events),
      removeListener: events.removeListener.bind(events),
      emit: events.emit.bind(events),
      listenerCount: events.listenerCount.bind(events),
    })

    const caught = giveToPlayer(mineflayer, 'bread', 'Alex', 1).catch(err => err)
    await vi.advanceTimersByTimeAsync(0)
    navigation.setGoal(null)
    await vi.advanceTimersByTimeAsync(1)

    const error = await caught
    expect(error).toMatchObject({
      code: 'NAVIGATION_FAILED',
      context: expect.objectContaining({ reason: 'interrupted' }),
    })
    expect(toss).not.toHaveBeenCalled()
    expectCleanedUp(mineflayer)
  })

  it('cancels after an unrelated collection and ignores later recipient events', async () => {
    const { mineflayer, bot, recipient, bystander, drop, unrelatedDrop } = fixture()
    const result = giveToPlayer(mineflayer, 'bread', 'Alex', 1)
    const assertion = expect(result).rejects.toMatchObject({ code: 'INTERRUPTED', message: expect.stringContaining('cancelled') })
    await vi.advanceTimersByTimeAsync(0)

    bot.emit('playerCollect', bystander, unrelatedDrop)
    mineflayer.emit('interrupt')
    bot.emit('playerCollect', recipient, drop)

    await assertion
    expectCleanedUp(mineflayer)
  })

  it('propagates toss failures without leaving collection listeners', async () => {
    const { mineflayer, toss } = fixture()
    toss.mockRejectedValueOnce(new Error('toss failed'))

    await expect(giveToPlayer(mineflayer, 'bread', 'Alex', 1)).rejects.toThrow('toss failed')
    expectCleanedUp(mineflayer)
  })

  it('reports missing items without tossing or leaving listeners', async () => {
    const { mineflayer, toss } = fixture()

    await expect(giveToPlayer(mineflayer, 'diamond', 'Alex', 1)).rejects.toMatchObject({ code: 'ITEM_NOT_FOUND' })
    expect(toss).not.toHaveBeenCalled()
    expectCleanedUp(mineflayer)
  })
})
