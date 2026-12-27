import { EventEmitter } from 'node:events'

import { describe, expect, it, vi } from 'vitest'

import { ReflexManager, shouldForwardSignalToConscious } from './reflex-manager'

// The bot died against a kiting pillager because every incoming arrow woke the brain, which then
// `stop`ped its own in-flight attack (combat thrashing). While attacking, routine `damage` signals
// are now suppressed; critical health still reaches the brain via the separate `low_health` signal.

function sig(type: string, action?: string): any {
  return { type, metadata: action ? { action } : {} }
}

describe('shouldForwardSignalToConscious', () => {
  it('never forwards entity_attention (handled by reflex behaviors)', () => {
    expect(shouldForwardSignalToConscious(sig('entity_attention'), false)).toBe(false)
    expect(shouldForwardSignalToConscious(sig('entity_attention'), true)).toBe(false)
  })

  it('forwards damage when NOT attacking (normal hurt reaction)', () => {
    expect(shouldForwardSignalToConscious(sig('saliency_high', 'damage'), false)).toBe(true)
  })

  it('suppresses damage WHILE attacking, to stop the brain cancelling its own attack', () => {
    expect(shouldForwardSignalToConscious(sig('saliency_high', 'damage'), true)).toBe(false)
  })

  it('still forwards critical low_health while attacking, so it can choose to retreat', () => {
    expect(shouldForwardSignalToConscious(sig('saliency_high', 'low_health'), true)).toBe(true)
  })

  it('forwards chat and other signals regardless of combat', () => {
    expect(shouldForwardSignalToConscious(sig('chat_message'), true)).toBe(true)
    expect(shouldForwardSignalToConscious(sig('system_message'), true)).toBe(true)
  })
})

describe('reflexManager action lifecycle', () => {
  it('returns to idle mode when an in-flight action emits action:cancelled', () => {
    const taskExecutor = new EventEmitter()
    const eventBus = { subscribe: vi.fn(() => () => {}) }
    const logger = {
      withError: vi.fn().mockReturnThis(),
      withFields: vi.fn().mockReturnThis(),
      error: vi.fn(),
      warn: vi.fn(),
      log: vi.fn(),
    }
    const manager = new ReflexManager({
      eventBus: eventBus as any,
      taskExecutor: taskExecutor as any,
      logger: logger as any,
    })

    manager.init({ bot: { pathfinder: { goal: null } } } as any)
    taskExecutor.emit('action:started')
    expect(manager.getMode()).toBe('work')

    taskExecutor.emit('action:cancelled')
    expect(manager.getMode()).toBe('idle')
    manager.destroy()
  })
})

describe('reflexManager physicsTick hazard fast path', () => {
  function createManagerDeps() {
    const taskExecutor = new EventEmitter()
    const eventBus = { subscribe: vi.fn(() => () => {}) }
    const logger = {
      withError: vi.fn().mockReturnThis(),
      withFields: vi.fn().mockReturnThis(),
      error: vi.fn(),
      warn: vi.fn(),
      log: vi.fn(),
    }
    return { taskExecutor, eventBus, logger }
  }

  function createEventBot() {
    const emitter = new EventEmitter()
    let playersReads = 0
    const bot = {
      username: 'AiriBot',
      entity: {
        isInLava: false,
        isInWater: true,
        position: { x: 0, y: 60, z: 0 },
      },
      oxygenLevel: 20,
      get players() {
        playersReads += 1
        return {}
      },
      blockAt: () => null,
      lookAt: vi.fn(async () => {}),
      setControlState: vi.fn(),
      clearControlStates: vi.fn(),
      stopDigging: vi.fn(),
      deactivateItem: vi.fn(),
      pvp: { stop: vi.fn() },
      pathfinder: { goal: null, setGoal: vi.fn() },
      on: emitter.on.bind(emitter),
      once: emitter.once.bind(emitter),
      off: emitter.off.bind(emitter),
      removeListener: emitter.removeListener.bind(emitter),
    }

    return {
      mineflayer: { bot, emit: vi.fn() } as unknown as Parameters<ReflexManager['init']>[0],
      emitter,
      bot,
      getPlayersReads: () => playersReads,
    }
  }

  it('keeps exactly one physicsTick subscription across duplicate init and reconnect', () => {
    const deps = createManagerDeps()
    const manager = new ReflexManager(deps as unknown as ConstructorParameters<typeof ReflexManager>[0])
    const first = createEventBot()

    manager.init(first.mineflayer)
    manager.init(first.mineflayer)
    expect(first.emitter.listenerCount('physicsTick')).toBe(1)

    manager.destroy()
    expect(first.emitter.listenerCount('physicsTick')).toBe(0)

    const second = createEventBot()
    manager.init(second.mineflayer)
    expect(second.emitter.listenerCount('physicsTick')).toBe(1)

    manager.destroy()
    expect(second.emitter.listenerCount('physicsTick')).toBe(0)
  })

  it('triggers escape-hazard on physicsTick without perception signals and skips player scans when safe', () => {
    const deps = createManagerDeps()
    const manager = new ReflexManager(deps as unknown as ConstructorParameters<typeof ReflexManager>[0])
    const { mineflayer, emitter, bot, getPlayersReads } = createEventBot()
    const engagedChanges: boolean[] = []

    manager.onReflexEngagedChange(engaged => engagedChanges.push(engaged))
    manager.init(mineflayer)

    emitter.emit('physicsTick')
    expect(manager.getActiveBehaviorId()).toBeNull()
    expect(getPlayersReads()).toBe(0)

    bot.oxygenLevel = 6
    emitter.emit('physicsTick')
    expect(manager.getActiveBehaviorId()).toBe('escape-hazard')
    expect(manager.isReflexEngaged()).toBe(true)
    expect(engagedChanges).toContain(true)
    expect(getPlayersReads()).toBe(0)

    manager.destroy()
    expect(manager.isReflexEngaged()).toBe(false)
    expect(engagedChanges.at(-1)).toBe(false)
  })

  it('invalidates active runs on bot end event with disconnected reason', () => {
    const deps = createManagerDeps()
    const manager = new ReflexManager(deps as unknown as ConstructorParameters<typeof ReflexManager>[0])
    const { mineflayer, emitter, bot } = createEventBot()
    const changes: Array<{ engaged: boolean, reason: string }> = []

    manager.onReflexEngagedChange((engaged, reason) => changes.push({ engaged, reason }))
    manager.init(mineflayer)
    bot.oxygenLevel = 4
    emitter.emit('physicsTick')
    expect(manager.getActiveBehaviorId()).toBe('escape-hazard')
    expect(manager.isReflexEngaged()).toBe(true)
    expect(manager.isDisconnected()).toBe(false)

    emitter.emit('end')
    expect(manager.getActiveBehaviorId()).toBeNull()
    expect(manager.isDisconnected()).toBe(true)
    expect(manager.isReflexEngaged()).toBe(false)
    expect(changes.at(-1)).toEqual({ engaged: false, reason: 'disconnected' })

    manager.destroy()
  })

  it('keeps reflexEngaged high across escape timeout while still in hazard and releases once safe', async () => {
    vi.useFakeTimers()
    try {
      const deps = createManagerDeps()
      const manager = new ReflexManager(deps as unknown as ConstructorParameters<typeof ReflexManager>[0])
      const { mineflayer, emitter, bot } = createEventBot()

      manager.init(mineflayer)
      bot.oxygenLevel = 4
      emitter.emit('physicsTick')
      expect(manager.isReflexEngaged()).toBe(true)

      await vi.advanceTimersByTimeAsync(6500)
      expect(manager.isReflexEngaged()).toBe(true)

      // Once danger passes, the next physicsTick clears the held latch.
      bot.oxygenLevel = 20
      bot.entity.isInWater = false
      emitter.emit('physicsTick')
      expect(manager.isReflexEngaged()).toBe(false)

      manager.destroy()
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('emits normal release on physicsTick when hazard cleared between ticks', () => {
    const deps = createManagerDeps()
    const manager = new ReflexManager(deps as unknown as ConstructorParameters<typeof ReflexManager>[0])
    const { mineflayer, emitter, bot } = createEventBot()
    const changes: Array<{ engaged: boolean, reason: string }> = []

    manager.onReflexEngagedChange((engaged, reason) => changes.push({ engaged, reason }))
    manager.init(mineflayer)

    bot.oxygenLevel = 6
    expect(manager.isReflexEngaged()).toBe(true)

    // Hazard recovers before the next physicsTick runs.
    bot.oxygenLevel = 7
    emitter.emit('physicsTick')

    expect(manager.isReflexEngaged()).toBe(false)
    expect(changes).toContainEqual({ engaged: false, reason: 'normal' })

    manager.destroy()
  })
})
