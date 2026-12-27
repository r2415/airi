import type { Bot } from 'mineflayer'
import type { goals } from 'mineflayer-pathfinder'

import type { Mineflayer } from '../libs/mineflayer/core'

import { EventEmitter } from 'node:events'

import minecraftData from 'minecraft-data'
import pathfinder from 'mineflayer-pathfinder'

import { Vec3 } from 'vec3'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ReflexManager } from '../cognitive/reflex/reflex-manager'
import { ActionError } from '../utils/errors'
import { collectBlock } from './actions/collect-block'
import { ensureCobblestone, ensurePlanks } from './actions/ensure'
import { pickupNearbyItems } from './actions/world-interactions'
import { explore } from './exploration'
import { patchedGoto } from './patched-goto'

function createNavigator() {
  vi.useFakeTimers()
  const events: Pick<Bot, 'emit'> = new EventEmitter()
  const bot = events as Bot
  const goal = new pathfinder.goals.GoalNear(30, 64, 0, 1)
  const position = new Vec3(0, 64, 0)
  const navigation = {
    goal: null as goals.Goal | null,
    isMining: vi.fn(() => false),
    isBuilding: vi.fn(() => false),
    stop: vi.fn(),
    setGoal: vi.fn((next: goals.Goal | null) => {
      navigation.goal = next
      bot.emit('goal_updated', next, false)
    }),
  }
  Object.assign(bot, { entity: { position }, pathfinder: navigation })
  return { bot, goal, position, navigation }
}

describe('navigation progress', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('replans once and releases a blocked route within six seconds', async () => {
    const { bot, goal, navigation } = createNavigator()
    const result = patchedGoto(bot, goal)
    await vi.advanceTimersByTimeAsync(3000)
    expect(navigation.setGoal).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(3001)
    expect(navigation.goal).toBeNull()
    expect(await result).toMatchObject({ ok: false, reason: 'stagnation' })
    expect(bot.listenerCount('goal_updated')).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('counts slow continuous movement, digging and building as progress', async () => {
    const { bot, goal, navigation, position } = createNavigator()
    const result = patchedGoto(bot, goal)
    for (let i = 0; i < 7; i++) {
      position.x += 0.55
      await vi.advanceTimersByTimeAsync(1000)
    }
    navigation.isMining.mockReturnValue(true)
    await vi.advanceTimersByTimeAsync(3000)
    navigation.isMining.mockReturnValue(false)
    navigation.isBuilding.mockReturnValue(true)
    await vi.advanceTimersByTimeAsync(3000)
    expect(navigation.setGoal).toHaveBeenCalledTimes(1)
    position.x = 30
    bot.emit('goal_reached', goal)
    await vi.advanceTimersByTimeAsync(1)
    expect(await result).toMatchObject({ ok: true })
  })

  it('leaves a replacement goal alone after interruption', async () => {
    const { bot, goal, navigation } = createNavigator()
    const result = patchedGoto(bot, goal)
    const replacement = new pathfinder.goals.GoalXZ(5, 10)
    navigation.setGoal(replacement)
    await vi.advanceTimersByTimeAsync(20000)
    expect(await result).toMatchObject({ reason: 'interrupted' })
    expect(navigation.goal).toBe(replacement)
    expect(navigation.stop).not.toHaveBeenCalled()
  })

  it('ends a search on discovery before the next waypoint', async () => {
    const { bot, goal, navigation } = createNavigator()
    const result = patchedGoto(bot, goal, { stopWhen: () => true })
    await vi.advanceTimersByTimeAsync(1001)
    expect(navigation.goal).toBeNull()
    expect(await result).toMatchObject({ ok: true, elapsedMs: 1000 })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('lets a partial path compute without starting over', async () => {
    const { bot, goal, navigation } = createNavigator()
    const result = patchedGoto(bot, goal)
    const partial = { status: 'partial' as const, cost: 1, time: 1, visitedNodes: 1, generatedNodes: 1, path: [] }
    bot.emit('path_update', partial)
    await vi.advanceTimersByTimeAsync(4000)
    expect(navigation.setGoal).toHaveBeenCalledTimes(1)
    bot.emit('path_update', { ...partial, status: 'noPath' })
    await vi.advanceTimersByTimeAsync(1)
    expect(await result).toMatchObject({ ok: false, reason: 'noPath' })
    expect(navigation.goal).toBeNull()
  })

  it('recovers when a prior stop left stopPathing latched on startup', async () => {
    const { bot, goal, position, navigation } = createNavigator()
    let latched = true
    navigation.setGoal.mockImplementation((next: goals.Goal | null) => {
      navigation.goal = next
      bot.emit('goal_updated', next, false)
      if (latched) {
        latched = false
        navigation.goal = null
        bot.emit('path_stop')
      }
    })
    const result = patchedGoto(bot, goal)
    expect(navigation.setGoal).toHaveBeenCalledTimes(2)
    expect(navigation.goal).toBe(goal)
    position.x = 30
    bot.emit('goal_reached', goal)
    await vi.advanceTimersByTimeAsync(1)
    expect(await result).toMatchObject({ ok: true, reason: 'success' })
  })

  it('settles immediately when the goal is cleared to null', async () => {
    const { bot, goal, navigation } = createNavigator()
    const result = patchedGoto(bot, goal)
    navigation.setGoal(null)
    await vi.advanceTimersByTimeAsync(1)
    expect(await result).toMatchObject({ ok: false, reason: 'interrupted', message: 'Path was stopped' })
    expect(bot.listenerCount('goal_updated')).toBe(0)
    expect(bot.listenerCount('path_stop')).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('exploration', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('scans while walking and restores movement settings after finding a log', async () => {
    const { bot, position, navigation } = createNavigator()
    const registry = minecraftData('1.21.8')
    const findBlock = vi.fn().mockReturnValueOnce(null).mockReturnValue({
      name: 'birch_log',
      position: new Vec3(15, 65, 0),
    })
    const original = { canDig: true }
    const setMovements = vi.fn((movements: object) => Object.assign(navigation, { movements }))
    Object.assign(navigation, { setMovements, movements: original })
    Object.assign(bot, { registry, findBlock })
    const result = explore(bot, 48, 0, 'log')
    expect(navigation.goal).toBeInstanceOf(pathfinder.goals.GoalNearXZ)
    expect(setMovements).toHaveBeenCalledWith(expect.objectContaining({ canDig: false, scafoldingBlocks: [] }))
    position.x += 5
    await vi.advanceTimersByTimeAsync(1001)
    expect(await result).toMatchObject({ found: 'birch_log', position: { x: 15, y: 65, z: 0 } })
    expect(findBlock).toHaveBeenCalledTimes(2)
    expect(setMovements).toHaveBeenLastCalledWith(original)
    expect(navigation.goal).toBeNull()
  })

  it('uses one bounded route until a mob enters range', async () => {
    const { bot, position, navigation } = createNavigator()
    const cow = { name: 'cow', position: new Vec3(56, 64, 0) }
    const nearestEntity = vi.fn((matches: (entity: typeof cow) => boolean) => matches(cow) ? cow : null)
    const setMovements = vi.fn((movements: object) => Object.assign(navigation, { movements }))
    Object.assign(navigation, { setMovements, movements: { canDig: true } })
    Object.assign(bot, { registry: minecraftData('1.21.8'), nearestEntity })
    const result = explore(bot, 100, 0, 'cow')
    expect(navigation.goal).toMatchObject({ x: 48, z: 0 })
    for (let step = 1; step <= 10; step++) {
      position.x = step * 4
      await vi.advanceTimersByTimeAsync(1000)
    }
    await vi.advanceTimersByTimeAsync(1)
    expect(await result).toMatchObject({ found: 'cow' })
    expect(navigation.setGoal.mock.calls.filter(([goal]) => goal != null)).toHaveLength(1)
    expect(nearestEntity).toHaveBeenCalledTimes(11)
  })

  it('skips travel when the target is already in reach', async () => {
    const { bot, navigation } = createNavigator()
    Object.assign(bot, {
      registry: minecraftData('1.21.8'),
      findBlock: () => ({ name: 'oak_log', position: new Vec3(3, 64, 0) }),
    })
    expect(await explore(bot, 0, 48, 'oak_log')).toMatchObject({ found: 'oak_log' })
    expect(navigation.setGoal).not.toHaveBeenCalled()
  })
})

describe('collection routes', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('does not queue the same unreachable block again', async () => {
    const { bot, navigation } = createNavigator()
    const pos = new Vec3(4, 64, 0)
    const block = { position: pos, name: 'oak_log' }
    const findBlocks = vi.fn().mockReturnValueOnce([pos]).mockReturnValueOnce([pos]).mockReturnValue([])
    Object.assign(bot, {
      registry: minecraftData('1.21.8'),
      findBlocks,
      blockAt: (at: Vec3) => at.equals(pos) ? block : null,
      game: { gameMode: 'creative' },
    })
    const run = collectBlock({ bot } as Mineflayer, 'oak_log')
    const failPath = () => bot.emit('path_update', {
      status: 'noPath',
      path: [],
      time: 1,
      cost: 0,
      visitedNodes: 2,
      generatedNodes: 2,
    })
    failPath()
    await vi.advanceTimersByTimeAsync(1)
    if (navigation.goal)
      failPath()
    await vi.advanceTimersByTimeAsync(1)
    expect(await run).toMatchObject({
      status: 'failed',
      reason: 'unreachable',
      broken: 0,
      acquired: 0,
    })
    expect(navigation.setGoal.mock.calls.filter(([goal]) => goal != null)).toHaveLength(1)
  })

  it('stops pickupNearbyItems immediately after an interrupted route without setting another goal', async () => {
    const { bot, navigation } = createNavigator()
    const item = { name: 'item', onGround: true, position: new Vec3(2, 64, 0) }
    const nearestEntity = vi.fn(() => item)
    const emitter = new EventEmitter()
    Object.assign(bot, { nearestEntity })
    const mineflayer = Object.assign(emitter, { bot }) as unknown as Mineflayer

    const pickup = pickupNearbyItems(mineflayer, 8)
    expect(navigation.setGoal.mock.calls.filter(([goal]) => goal != null)).toHaveLength(1)

    emitter.emit('interrupt')
    navigation.setGoal(null)
    await vi.advanceTimersByTimeAsync(10)

    expect(await pickup).toMatchObject({
      ok: false,
      interrupted: true,
      pickedUp: 0,
    })
    expect(navigation.setGoal.mock.calls.filter(([goal]) => goal != null)).toHaveLength(1)
    expect(emitter.listenerCount('interrupt')).toBe(0)
  })

  it('does not start pickup pathfinding when collectBlock is interrupted during dig', async () => {
    const { bot, navigation } = createNavigator()
    const pos = new Vec3(2, 64, 0)
    const block = { position: pos, name: 'oak_log' }
    const item = { name: 'item', onGround: true, position: new Vec3(2, 64, 0) }
    let resolveDig: () => void = () => {}
    const dig = vi.fn(() => new Promise<void>((resolve) => {
      resolveDig = resolve
    }))
    const nearestEntity = vi.fn(() => item)
    const emitter = new EventEmitter()

    Object.assign(bot, {
      registry: minecraftData('1.21.8'),
      findBlocks: vi.fn(() => [pos]),
      blockAt: (at: Vec3) => at.equals(pos) ? block : null,
      game: { gameMode: 'creative' },
      inventory: { emptySlotCount: () => 10 },
      dig,
      nearestEntity,
    })

    const mineflayer = Object.assign(emitter, {
      bot,
      isCreative: true,
      allowCheats: false,
      memory: { chatHistory: [] },
    }) as unknown as Mineflayer

    const run = collectBlock(mineflayer, 'oak_log', 1)
    await vi.advanceTimersByTimeAsync(0)
    bot.emit('goal_reached', navigation.goal)
    await vi.advanceTimersByTimeAsync(5)

    expect(dig).toHaveBeenCalledTimes(1)
    emitter.emit('interrupt')
    resolveDig()
    await vi.advanceTimersByTimeAsync(10)

    expect(await run).toMatchObject({
      status: 'cancelled',
      interrupted: true,
      broken: 0,
      acquired: 0,
    })
    expect(nearestEntity).not.toHaveBeenCalled()
    expect(emitter.listenerCount('interrupt')).toBe(0)
  })

  it('aborts ensureCobblestone without calling moveAway when interrupted during collection', async () => {
    const { bot, navigation } = createNavigator()
    const pos = new Vec3(2, 64, 0)
    const block = { position: pos, name: 'stone', canHarvest: () => true }
    const emitter = new EventEmitter()

    Object.assign(bot, {
      registry: minecraftData('1.21.8'),
      findBlocks: vi.fn(() => [pos]),
      blockAt: (at: Vec3) => at.equals(pos) ? block : null,
      game: { gameMode: 'creative' },
      inventory: {
        items: () => [],
        emptySlotCount: () => 10,
      },
      dig: vi.fn(async () => {}),
      nearestEntity: vi.fn(() => null),
    })

    const mineflayer = Object.assign(emitter, {
      bot,
      isCreative: true,
      allowCheats: false,
      memory: { chatHistory: [] },
    }) as unknown as Mineflayer

    const promise = ensureCobblestone(mineflayer, 1, 16)
    await vi.advanceTimersByTimeAsync(0)
    expect(navigation.setGoal.mock.calls.filter(([goal]) => goal != null)).toHaveLength(1)

    const caught = promise.catch(err => err)
    emitter.emit('interrupt')
    navigation.setGoal(null)
    await vi.advanceTimersByTimeAsync(10)

    const error = await caught
    expect(error).toBeInstanceOf(ActionError)
    expect(error.code).toBe('INTERRUPTED')
    // No follow-up moveAway path should be created after cancellation.
    expect(navigation.setGoal.mock.calls.filter(([goal]) => goal != null)).toHaveLength(1)
    expect(emitter.listenerCount('interrupt')).toBe(0)
  })

  it('does not start bot.dig in survival mode when interrupted while equipping tool', async () => {
    const { bot, navigation } = createNavigator()
    const pos = new Vec3(2, 64, 0)
    const block = { position: pos, name: 'oak_log', canHarvest: () => true }
    let resolveEquip: () => void = () => {}
    let equipCalls = 0
    const equipForBlock = vi.fn(() => {
      equipCalls += 1
      if (equipCalls === 1)
        return Promise.resolve()
      return new Promise<void>((resolve) => {
        resolveEquip = resolve
      })
    })
    const dig = vi.fn(async () => {})
    const nearestEntity = vi.fn(() => null)
    const emitter = new EventEmitter()

    Object.assign(bot, {
      registry: minecraftData('1.21.8'),
      findBlocks: vi.fn(() => [pos]),
      blockAt: (at: Vec3) => at.equals(pos) ? block : null,
      game: { gameMode: 'survival' },
      heldItem: { type: 1 },
      tool: { equipForBlock },
      inventory: { emptySlotCount: () => 10 },
      dig,
      nearestEntity,
    })

    const mineflayer = Object.assign(emitter, {
      bot,
      isCreative: false,
      allowCheats: false,
      memory: { chatHistory: [] },
    }) as unknown as Mineflayer

    const run = collectBlock(mineflayer, 'oak_log', 1)
    await vi.advanceTimersByTimeAsync(0)
    bot.emit('goal_reached', navigation.goal)
    await vi.advanceTimersByTimeAsync(5)

    expect(equipCalls).toBe(2)
    emitter.emit('interrupt')
    resolveEquip()
    await vi.advanceTimersByTimeAsync(10)

    expect(await run).toMatchObject({
      status: 'cancelled',
      interrupted: true,
      broken: 0,
      acquired: 0,
    })
    expect(dig).not.toHaveBeenCalled()
    expect(nearestEntity).not.toHaveBeenCalled()
    expect(emitter.listenerCount('interrupt')).toBe(0)
  })

  it('aborts ensurePlanks immediately when hazard escape preempts gatherWood movement', async () => {
    const { bot, navigation } = createNavigator()
    const pos = new Vec3(2, 64, 0)
    const logBlock = { position: pos, name: 'oak_log', canHarvest: () => true }
    const emitter = new EventEmitter()
    let preempted = false
    let setGoalCallsAfterPreempt = 0
    let digCallsAfterPreempt = 0
    let pickupCallsAfterPreempt = 0
    let findBlockCalls = 0
    let oxygenLevel = 20

    const originalSetGoal = navigation.setGoal
    let onFirstGoalSet: (() => void) | null = null
    navigation.setGoal = vi.fn((next: goals.Goal | null) => {
      if (preempted && next != null)
        setGoalCallsAfterPreempt += 1
      originalSetGoal(next)
      if (next != null && onFirstGoalSet) {
        const trigger = onFirstGoalSet
        onFirstGoalSet = null
        trigger()
      }
    })

    const dig = vi.fn(async () => {
      if (preempted)
        digCallsAfterPreempt += 1
    })
    const nearestEntity = vi.fn(() => {
      if (preempted)
        pickupCallsAfterPreempt += 1
      return null
    })
    const findBlock = vi.fn(() => {
      findBlockCalls += 1
      return logBlock
    })

    Object.assign(navigation, { setMovements: vi.fn() })
    Object.assign(bot, {
      registry: minecraftData('1.21.8'),
      entity: {
        position: new Vec3(0, 64, 0),
        isInWater: true,
        isInLava: false,
      },
      players: {},
      chat: vi.fn(),
      findBlock,
      findBlocks: vi.fn(() => [pos]),
      blockAt: (at: Vec3) => at.equals(pos) ? logBlock : null,
      lookAt: vi.fn(async () => {}),
      setControlState: vi.fn(),
      clearControlStates: vi.fn(),
      stopDigging: vi.fn(),
      deactivateItem: vi.fn(),
      pvp: { stop: vi.fn() },
      game: { gameMode: 'creative' },
      inventory: {
        items: () => [],
        emptySlotCount: () => 10,
      },
      dig,
      nearestEntity,
    })
    Object.defineProperty(bot, 'oxygenLevel', {
      configurable: true,
      get: () => oxygenLevel,
    })

    const mineflayer = Object.assign(emitter, {
      bot,
      isCreative: true,
      allowCheats: false,
      memory: { chatHistory: [] },
    }) as unknown as Mineflayer & { reflexManager?: ReflexManager }

    const taskExecutor = new EventEmitter()
    const eventBus = { subscribe: vi.fn(() => () => {}) }
    const logger = {
      log: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      withError: vi.fn().mockReturnThis(),
      withFields: vi.fn().mockReturnThis(),
    }
    const reflexManager = new ReflexManager({
      eventBus: eventBus as unknown as ConstructorParameters<typeof ReflexManager>[0]['eventBus'],
      taskExecutor: taskExecutor as unknown as ConstructorParameters<typeof ReflexManager>[0]['taskExecutor'],
      logger: logger as unknown as ConstructorParameters<typeof ReflexManager>[0]['logger'],
    })
    reflexManager.init(mineflayer as unknown as Parameters<ReflexManager['init']>[0])

    onFirstGoalSet = () => {
      preempted = true
      oxygenLevel = 4
      bot.emit('physicsTick')
    }

    const caught = ensurePlanks(mineflayer, 4).catch(err => err)
    await vi.advanceTimersByTimeAsync(10)

    const error = await caught
    expect(reflexManager.isReflexEngaged()).toBe(true)
    expect(error).toBeInstanceOf(ActionError)
    expect(error.code).toBe('INTERRUPTED')
    expect(digCallsAfterPreempt).toBe(0)
    expect(pickupCallsAfterPreempt).toBe(0)
    expect(setGoalCallsAfterPreempt).toBe(0)
    expect(findBlockCalls).toBe(1)
    expect(emitter.listenerCount('interrupt')).toBe(0)

    reflexManager.destroy()
  })
})
