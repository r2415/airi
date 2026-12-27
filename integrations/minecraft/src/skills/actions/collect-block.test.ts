import type { Bot } from 'mineflayer'
import type { goals } from 'mineflayer-pathfinder'

import type { Mineflayer } from '../../libs/mineflayer'

import { EventEmitter } from 'node:events'

import minecraftData from 'minecraft-data'

import { Vec3 } from 'vec3'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { collectBlock } from './collect-block'
import { gatherWood } from './gather-wood'

const registry = minecraftData('1.21.8')

interface InventoryEntry {
  name: string
  count: number
}

function createHarness(options: {
  blocks: Array<{ pos: Vec3, name: string, canHarvest?: boolean }>
  inventory?: InventoryEntry[]
  gameMode?: 'survival' | 'creative'
  digImpl?: (block: { position: Vec3, name: string }) => Promise<void>
  equipForBlockImpl?: () => Promise<void>
}) {
  vi.useFakeTimers()
  const events = new EventEmitter()
  const emitter = new EventEmitter()
  const inventoryItems: InventoryEntry[] = [...(options.inventory ?? [])]
  const blockMap = new Map(options.blocks.map(entry => [entry.pos.toString(), {
    position: entry.pos,
    name: entry.name,
    canHarvest: () => entry.canHarvest ?? true,
  }]))

  const navigation = {
    goal: null as goals.Goal | null,
    isMining: vi.fn(() => false),
    isBuilding: vi.fn(() => false),
    setMovements: vi.fn(),
    setGoal: vi.fn((next: goals.Goal | null) => {
      navigation.goal = next
      events.emit('goal_updated', next, false)
      if (next != null) {
        queueMicrotask(() => {
          if (navigation.goal === next)
            events.emit('goal_reached', next)
        })
      }
    }),
  }

  const dig = vi.fn(async (block: { position: Vec3, name: string }) => {
    if (options.digImpl) {
      await options.digImpl(block)
      return
    }
    blockMap.delete(block.position.toString())
  })

  const nearestEntity = vi.fn(() => null)
  const bot = Object.assign(events, {
    registry,
    entity: { position: new Vec3(0, 64, 0) },
    game: { gameMode: options.gameMode ?? 'creative' },
    pathfinder: navigation,
    inventory: {
      items: () => inventoryItems.map(item => ({ ...item })),
      emptySlotCount: () => 20,
    },
    tool: {
      equipForBlock: vi.fn(options.equipForBlockImpl ?? (async () => {})),
    },
    heldItem: { type: registry.itemsByName.iron_pickaxe.id },
    chat: vi.fn(),
    canDigBlock: vi.fn(() => true),
    findBlocks: vi.fn(({ matching, count }: { matching: (block: { name: string }) => boolean, count?: number }) => {
      const matches = [...blockMap.values()]
        .filter(block => matching(block))
        .map(block => block.position)
      return typeof count === 'number' ? matches.slice(0, count) : matches
    }),
    findBlock: vi.fn(({ matching }: { matching: (block: { name: string }) => boolean }) => {
      return [...blockMap.values()].find(block => matching(block)) ?? null
    }),
    blockAt: vi.fn((pos: Vec3) => blockMap.get(pos.toString()) ?? null),
    dig,
    nearestEntity,
  }) as unknown as Bot

  const mineflayer = Object.assign(emitter, {
    bot,
    isCreative: (options.gameMode ?? 'creative') === 'creative',
    allowCheats: false,
    memory: { chatHistory: [] },
  }) as unknown as Mineflayer

  function addItem(name: string, count = 1) {
    const existing = inventoryItems.find(item => item.name === name)
    if (existing)
      existing.count += count
    else
      inventoryItems.push({ name, count })
  }

  function removeItem(name: string, count = 1) {
    const existing = inventoryItems.find(item => item.name === name)
    if (!existing)
      return
    existing.count = Math.max(0, existing.count - count)
  }

  async function settle<T>(promise: Promise<T>): Promise<T> {
    const state = { done: false }
    promise.finally(() => {
      state.done = true
    })
    for (let i = 0; i < 200; i++) {
      if (state.done)
        break
      await vi.advanceTimersByTimeAsync(10)
    }
    return promise
  }

  return {
    mineflayer,
    bot,
    emitter,
    navigation,
    blockMap,
    dig,
    nearestEntity,
    addItem,
    removeItem,
    settle,
  }
}

describe('collectBlock inventory-delta tracking', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('reports failed break_failed without calling pickup when block break returns false', async () => {
    const h = createHarness({
      blocks: [{ pos: new Vec3(2, 64, 0), name: 'oak_log' }],
    })
    ;(h.bot as unknown as { canDigBlock: ReturnType<typeof vi.fn> }).canDigBlock.mockReturnValue(false)

    const result = await h.settle(collectBlock(h.mineflayer, 'oak_log', 1, 16, { dropConfirmTimeoutMs: 50 }))

    expect(result).toEqual({
      target: 'oak_log',
      unit: 'blocks',
      requested: 1,
      broken: 0,
      collectedBlocks: 0,
      acquired: 0,
      acquiredByItem: {},
      status: 'failed',
      reason: 'break_failed',
      interrupted: false,
    })
    expect(h.nearestEntity).not.toHaveBeenCalled()
  })

  it('distinguishes broken blocks from drop_not_collected when inventory does not grow', async () => {
    const h = createHarness({
      blocks: [{ pos: new Vec3(2, 64, 0), name: 'oak_log' }],
    })

    const result = await h.settle(collectBlock(h.mineflayer, 'oak_log', 1, 16, { dropConfirmTimeoutMs: 100 }))

    expect(result.status).toBe('failed')
    expect(result.reason).toBe('drop_not_collected')
    expect(result.broken).toBe(1)
    expect(result.acquired).toBe(0)
    expect(result.acquiredByItem).toEqual({})
  })

  it('reports partial when only 1 of 3 requested logs exists', async () => {
    const h = createHarness({
      blocks: [{ pos: new Vec3(2, 64, 0), name: 'oak_log' }],
      digImpl: async (block) => {
        h.blockMap.delete(block.position.toString())
        h.addItem('oak_log', 1)
      },
    })

    const result = await h.settle(collectBlock(h.mineflayer, 'oak_log', 3, 16, { dropConfirmTimeoutMs: 50 }))

    expect(result).toEqual({
      target: 'oak_log',
      unit: 'blocks',
      requested: 3,
      broken: 1,
      collectedBlocks: 1,
      acquired: 1,
      acquiredByItem: { oak_log: 1 },
      status: 'partial',
      reason: 'resource_missing',
      interrupted: false,
    })
  })

  it('reports cancelled with hazard_escape and partial count 1/3', async () => {
    const pos1 = new Vec3(2, 64, 0)
    const pos2 = new Vec3(2, 65, 0)
    const pos3 = new Vec3(2, 66, 0)
    let brokenCount = 0
    const h = createHarness({
      blocks: [
        { pos: pos1, name: 'oak_log' },
        { pos: pos2, name: 'oak_log' },
        { pos: pos3, name: 'oak_log' },
      ],
      digImpl: async (block) => {
        brokenCount += 1
        h.blockMap.delete(block.position.toString())
        h.addItem('oak_log', 1)
        if (brokenCount === 1) {
          h.emitter.emit('interrupt', 'hazard_escape')
        }
      },
    })

    const result = await h.settle(collectBlock(h.mineflayer, 'oak_log', 3, 16, { dropConfirmTimeoutMs: 50 }))

    expect(result).toEqual({
      target: 'oak_log',
      unit: 'blocks',
      requested: 3,
      broken: 0,
      collectedBlocks: 1,
      acquired: 1,
      acquiredByItem: { oak_log: 1 },
      status: 'cancelled',
      reason: 'hazard_escape',
      interrupted: true,
    })
  })

  it('preserves hazard_escape reason even when 0 items were acquired', async () => {
    const h = createHarness({
      blocks: [{ pos: new Vec3(2, 64, 0), name: 'oak_log' }],
      digImpl: async () => {
        h.emitter.emit('interrupt', 'hazard_escape')
      },
    })

    const result = await h.settle(collectBlock(h.mineflayer, 'oak_log', 3, 16, { dropConfirmTimeoutMs: 50 }))

    expect(result).toEqual({
      target: 'oak_log',
      unit: 'blocks',
      requested: 3,
      broken: 0,
      collectedBlocks: 0,
      acquired: 0,
      acquiredByItem: {},
      status: 'cancelled',
      reason: 'hazard_escape',
      interrupted: true,
    })
  })

  it('reports completed when all 3 requested logs are acquired', async () => {
    const h = createHarness({
      blocks: [
        { pos: new Vec3(2, 64, 0), name: 'oak_log' },
        { pos: new Vec3(2, 65, 0), name: 'oak_log' },
        { pos: new Vec3(2, 66, 0), name: 'oak_log' },
      ],
      digImpl: async (block) => {
        h.blockMap.delete(block.position.toString())
        h.addItem('oak_log', 1)
      },
    })

    const result = await h.settle(collectBlock(h.mineflayer, 'oak_log', 3, 16, { dropConfirmTimeoutMs: 50 }))

    expect(result).toEqual({
      target: 'oak_log',
      unit: 'blocks',
      requested: 3,
      broken: 3,
      collectedBlocks: 3,
      acquired: 3,
      acquiredByItem: { oak_log: 3 },
      status: 'completed',
      reason: 'ok',
      interrupted: false,
    })
  })

  it('sums multiple wood species for generic log target', async () => {
    const h = createHarness({
      blocks: [
        { pos: new Vec3(2, 64, 0), name: 'oak_log' },
        { pos: new Vec3(4, 64, 0), name: 'birch_log' },
      ],
      digImpl: async (block) => {
        h.blockMap.delete(block.position.toString())
        h.addItem(block.name, 1)
      },
    })

    const result = await h.settle(collectBlock(h.mineflayer, 'log', 2, 16, { dropConfirmTimeoutMs: 50 }))

    expect(result.status).toBe('completed')
    expect(result.acquired).toBe(2)
    expect(result.acquiredByItem).toEqual({ oak_log: 1, birch_log: 1 })
  })

  it('tracks actual dropped raw_iron when mining iron_ore', async () => {
    const h = createHarness({
      blocks: [{ pos: new Vec3(2, 64, 0), name: 'iron_ore' }],
      digImpl: async (block) => {
        h.blockMap.delete(block.position.toString())
        h.addItem('raw_iron', 1)
      },
    })

    const result = await h.settle(collectBlock(h.mineflayer, 'iron_ore', 1, 16, { dropConfirmTimeoutMs: 50 }))

    expect(result.status).toBe('completed')
    expect(result.broken).toBe(1)
    expect(result.acquired).toBe(1)
    expect(result.acquiredByItem).toEqual({ raw_iron: 1 })
  })

  it('takes the inventory baseline after tool preparation so crafting consumption does not skew deltas', async () => {
    const h = createHarness({
      blocks: [{ pos: new Vec3(2, 64, 0), name: 'stone' }],
      inventory: [{ name: 'cobblestone', count: 3 }],
      gameMode: 'survival',
      equipForBlockImpl: async () => {
        // Simulate preparing/consuming cobblestone before breaking starts.
        h.removeItem('cobblestone', 3)
      },
      digImpl: async (block) => {
        h.blockMap.delete(block.position.toString())
        h.addItem('cobblestone', 1)
      },
    })

    const result = await h.settle(collectBlock(h.mineflayer, 'stone', 1, 16, { dropConfirmTimeoutMs: 50 }))

    expect(result.status).toBe('completed')
    expect(result.acquired).toBe(1)
    expect(result.acquiredByItem).toEqual({ cobblestone: 1 })
  })

  it('distinguishes items vs blocks unit on multi-drop copper_ore', async () => {
    const itemsHarness = createHarness({
      blocks: [
        { pos: new Vec3(2, 64, 0), name: 'copper_ore' },
        { pos: new Vec3(2, 65, 0), name: 'copper_ore' },
      ],
      digImpl: async (block) => {
        itemsHarness.blockMap.delete(block.position.toString())
        itemsHarness.addItem('raw_copper', 4)
      },
    })
    const itemsResult = await itemsHarness.settle(collectBlock(itemsHarness.mineflayer, 'copper_ore', 3, 16, { unit: 'items', dropConfirmTimeoutMs: 50 }))
    expect(itemsResult.status).toBe('completed')
    expect(itemsResult.broken).toBe(1)
    expect(itemsResult.acquired).toBe(4)

    const blocksHarness = createHarness({
      blocks: [
        { pos: new Vec3(2, 64, 0), name: 'copper_ore' },
        { pos: new Vec3(2, 65, 0), name: 'copper_ore' },
      ],
      digImpl: async (block) => {
        blocksHarness.blockMap.delete(block.position.toString())
        blocksHarness.addItem('raw_copper', 4)
      },
    })
    const blocksResult = await blocksHarness.settle(collectBlock(blocksHarness.mineflayer, 'copper_ore', 2, 16, { unit: 'blocks', dropConfirmTimeoutMs: 50 }))
    expect(blocksResult.status).toBe('completed')
    expect(blocksResult.broken).toBe(2)
    expect(blocksResult.collectedBlocks).toBe(2)
    expect(blocksResult.acquired).toBe(8)

    const partialBlocksHarness = createHarness({
      blocks: [{ pos: new Vec3(2, 64, 0), name: 'copper_ore' }],
      digImpl: async (block) => {
        partialBlocksHarness.blockMap.delete(block.position.toString())
        partialBlocksHarness.addItem('raw_copper', 4)
      },
    })
    const partialBlocksResult = await partialBlocksHarness.settle(collectBlock(partialBlocksHarness.mineflayer, 'copper_ore', 3, 16, { unit: 'blocks', dropConfirmTimeoutMs: 50 }))
    expect(partialBlocksResult.status).toBe('partial')
    expect(partialBlocksResult.collectedBlocks).toBe(1)
    expect(partialBlocksResult.requested).toBe(3)
    expect(partialBlocksResult.acquired).toBe(4)
  })
})

describe('gatherWood result tracking', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('tracks broken logs and acquired items and rejects failed breaks', async () => {
    const h = createHarness({
      blocks: [{ pos: new Vec3(2, 64, 0), name: 'oak_log' }],
      digImpl: async (block) => {
        h.blockMap.delete(block.position.toString())
        h.addItem('oak_log', 1)
      },
    })

    const result = await h.settle(gatherWood(h.mineflayer, 1, 16, { dropConfirmTimeoutMs: 50 }))

    expect(result).toEqual({
      target: 'log',
      unit: 'items',
      requested: 1,
      broken: 1,
      collectedBlocks: 1,
      acquired: 1,
      acquiredByItem: { oak_log: 1 },
      status: 'completed',
      reason: 'ok',
      interrupted: false,
    })
  })

  it('does not increment broken when breakBlockAt fails', async () => {
    const h = createHarness({
      blocks: [{ pos: new Vec3(2, 64, 0), name: 'oak_log' }],
    })
    ;(h.bot as unknown as { canDigBlock: ReturnType<typeof vi.fn> }).canDigBlock.mockReturnValue(false)

    const result = await h.settle(gatherWood(h.mineflayer, 1, 16, { dropConfirmTimeoutMs: 50 }))

    expect(result.status).toBe('failed')
    expect(result.reason).toBe('break_failed')
    expect(result.broken).toBe(0)
    expect(result.acquired).toBe(0)
  })
})
