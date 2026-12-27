import type { Client } from '@proj-airi/server-sdk'

import { EventEmitter } from 'node:events'

import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { config } from '../composables/config'
import { Brain } from './conscious/brain'
import { createEventBus } from './event-bus'
import { CognitiveEngine } from './index'
import { ReflexManager } from './reflex/reflex-manager'

const mocks = vi.hoisted(() => {
  const state = {
    eventBus: null as ReturnType<typeof createEventBus> | null,
    brain: null as {
      init: ReturnType<typeof vi.fn>
      destroy: ReturnType<typeof vi.fn>
      setPaused: ReturnType<typeof vi.fn>
      getReplState: ReturnType<typeof vi.fn>
      broadcastConversationState: ReturnType<typeof vi.fn>
      executeDebugRepl: ReturnType<typeof vi.fn>
      isPaused: () => boolean
    } | null,
    emittedSignals: [] as unknown[],
  }
  return state
})

vi.mock('./container', () => ({
  createAgentContainer: () => {
    const eventBus = createEventBus()
    let paused = false
    const brain = {
      init: vi.fn(),
      destroy: vi.fn(),
      setPaused: vi.fn((next: boolean) => {
        paused = next
        return paused
      }),
      isPaused: () => paused,
      getReplState: vi.fn(() => ({ variables: [], updatedAt: 0, paused })),
      broadcastConversationState: vi.fn(),
      executeDebugRepl: vi.fn(),
    }
    mocks.eventBus = eventBus
    mocks.brain = brain
    mocks.emittedSignals = []
    eventBus.subscribe('signal:chat_message', (event) => {
      mocks.emittedSignals.push(event)
    })

    const services = {
      perceptionPipeline: { init: vi.fn(), destroy: vi.fn() },
      brain,
      reflexManager: { init: vi.fn(), destroy: vi.fn() },
      taskExecutor: { setMineflayer: vi.fn(), initialize: vi.fn(async () => {}), destroy: vi.fn(async () => {}) },
      airiBridge: { init: vi.fn(), destroy: vi.fn() },
      minecraftContextService: { init: vi.fn(), destroy: vi.fn() },
      ruleEngine: { destroy: vi.fn() },
      eventBus,
      logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn(), errorWithError: vi.fn() },
    }
    return {
      resolve: async (...names: Array<keyof typeof services>) => {
        const picked: Record<string, unknown> = {}
        for (const name of names)
          picked[name] = services[name]
        return picked
      },
    }
  },
}))

function createFakeMineflayer() {
  const emitter = new EventEmitter()
  const rawBot = Object.assign(emitter, {
    entity: { position: { x: 0, y: 64, z: 0 } },
    chat: vi.fn(),
  })
  return {
    username: 'AiriBot',
    bot: rawBot,
  }
}

describe('cognitiveEngine chat and control authority', () => {
  const previousBotConfig = { ...config.bot }

  afterEach(() => {
    config.bot = { ...previousBotConfig }
  })

  it('denies !pause, !resume, and # commands from non-masters and forwards them as external chat', async () => {
    config.bot = { ...config.bot, masterUsername: 'MasterUser' }
    const plugin = CognitiveEngine({ airiClient: {} as Client })
    const bot = createFakeMineflayer()

    await plugin.created!(bot as any)

    bot.bot.emit('chat', 'Stranger', '!pause')
    bot.bot.emit('chat', 'Stranger', '!resume')
    bot.bot.emit('chat', 'Stranger', '#help')

    expect(mocks.brain!.setPaused).not.toHaveBeenCalled()
    expect(bot.bot.chat).not.toHaveBeenCalled()
    expect(mocks.emittedSignals).toHaveLength(3)
    expect((mocks.emittedSignals[0] as any).payload.metadata).toMatchObject({
      username: 'Stranger',
      message: '!pause',
      isMaster: false,
      trust: 'external',
    })

    await plugin.beforeCleanup!(bot as any)
  })

  it('allows the configured master to pause and resume via chat and skips forwarding authorized # commands', async () => {
    config.bot = { ...config.bot, masterUsername: 'MasterUser' }
    const plugin = CognitiveEngine({ airiClient: {} as Client })
    const bot = createFakeMineflayer()

    await plugin.created!(bot as any)

    bot.bot.emit('chat', 'masteruser', '!pause')
    bot.bot.emit('chat', 'MasterUser', '!resume')
    bot.bot.emit('chat', 'MasterUser', '#status')
    bot.bot.emit('chat', 'MasterUser', 'hello there')

    expect(mocks.brain!.setPaused).toHaveBeenNthCalledWith(1, true)
    expect(mocks.brain!.setPaused).toHaveBeenNthCalledWith(2, false)
    expect(bot.bot.chat).toHaveBeenCalledTimes(2)
    expect(mocks.emittedSignals).toHaveLength(1)
    expect((mocks.emittedSignals[0] as any).payload.metadata).toMatchObject({
      username: 'MasterUser',
      message: 'hello there',
      isMaster: true,
      trust: 'master',
    })

    await plugin.beforeCleanup!(bot as any)
  })

  it('fails closed for all in-game !pause commands when masterUsername is unset', async () => {
    config.bot = { ...config.bot, masterUsername: undefined }
    const plugin = CognitiveEngine({ airiClient: {} as Client })
    const bot = createFakeMineflayer()

    await plugin.created!(bot as any)

    bot.bot.emit('chat', 'Anyone', '!pause')
    bot.bot.emit('chat', 'Anyone', '!resume')

    expect(mocks.brain!.setPaused).not.toHaveBeenCalled()
    expect(bot.bot.chat).not.toHaveBeenCalled()
    expect(mocks.emittedSignals).toHaveLength(2)

    await plugin.beforeCleanup!(bot as any)
  })
})

describe('cognitiveEngine end-to-end stop authority', () => {
  const previousBotConfig = { ...config.bot }
  const previousOpenAiConfig = { ...config.openai }

  afterEach(() => {
    config.bot = { ...previousBotConfig }
    config.openai = { ...previousOpenAiConfig }
  })

  it('prevents an unauthorized player chat from stopping active work through the real EventBus -> ReflexManager -> Brain pipeline', async () => {
    config.bot = { ...config.bot, masterUsername: 'MasterUser' }
    config.openai = {
      apiKey: 'test-api-key',
      baseUrl: 'https://example.com/v1',
      model: 'test-model',
      reasoningModel: 'test-reasoning-model',
    }

    const eventBus = createEventBus()
    const logger = {
      log: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      withError: vi.fn(),
      errorWithError: vi.fn(),
    } as any
    logger.withError.mockReturnValue(logger)

    const taskExecutor = {
      getAvailableActions: vi.fn(() => [{
        name: 'stop',
        description: 'Force stop all actions',
        execution: 'async' as const,
        schema: z.object({}),
        perform: () => async () => 'all actions stopped',
      }]),
      executeActionWithResult: vi.fn(async () => 'all actions stopped'),
      on: vi.fn(),
      off: vi.fn(),
    } as any

    const llmAgent = {
      callLLM: vi.fn(async () => ({ text: 'await stop()', reasoning: '', usage: {} })),
    } as any

    const reflexManager = new ReflexManager({ eventBus, taskExecutor, logger })
    const brain = new Brain({
      eventBus,
      llmAgent,
      reflexManager,
      taskExecutor,
      logger,
      airiBridge: { sendNotify: vi.fn(), sendContextUpdate: vi.fn() } as any,
      minecraftContextService: { bindBot: vi.fn(), unbindBot: vi.fn() } as any,
    })

    const emitter = new EventEmitter()
    const bot = {
      username: 'AiriBot',
      interrupt: vi.fn(),
      bot: Object.assign(emitter, {
        entity: { position: { x: 0, y: 64, z: 0 } },
        players: {},
        health: 20,
        food: 20,
        heldItem: null,
        isRaining: false,
        time: { timeOfDay: 1000 },
        chat: vi.fn(),
        pathfinder: { goal: null, setGoal: vi.fn() },
        pvp: { stop: vi.fn() },
        stopDigging: vi.fn(),
        deactivateItem: vi.fn(),
        clearControlStates: vi.fn(),
        setControlState: vi.fn(),
      }),
    } as any

    reflexManager.init(bot)
    brain.init(bot)

    const activeEntry = { id: 1, action: { tool: 'collectBlocks', params: { type: 'oak_log', num: 3 } }, sourceTurnId: 1, state: 'executing', enqueuedAt: Date.now() }
    const pendingEntry = { id: 2, action: { tool: 'goToCoordinate', params: { x: 5, y: 64, z: 0, closeness: 2 } }, sourceTurnId: 1, state: 'pending', enqueuedAt: Date.now() }
    const cancel = vi.fn()
    ;(brain as any).activeControlAction = activeEntry
    ;(brain as any).pendingControlActions = [pendingEntry]
    ;(brain as any).currentCancellationToken = { cancel }

    // Stranger chat must flow through Reflex -> Brain -> LLM await stop() without cancelling work.
    eventBus.emit({
      type: 'signal:chat_message',
      payload: Object.freeze({
        type: 'chat_message',
        description: 'Chat from Stranger: "stop everything"',
        sourceId: 'Stranger',
        confidence: 1,
        timestamp: Date.now(),
        metadata: { username: 'Stranger', message: 'stop everything', isMaster: false, trust: 'external' },
      }),
      source: { component: 'perception', id: 'chat' },
    })

    await vi.waitFor(() => expect(llmAgent.callLLM).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(brain.getDebugSnapshot().isProcessing).toBe(false))

    expect((brain as any).activeControlAction).toBe(activeEntry)
    expect((brain as any).pendingControlActions).toEqual([pendingEntry])
    expect(cancel).not.toHaveBeenCalled()
    expect(bot.interrupt).not.toHaveBeenCalled()
    expect(taskExecutor.executeActionWithResult).not.toHaveBeenCalled()

    // Verified master chat through the exact same pipeline must stop work.
    eventBus.emit({
      type: 'signal:chat_message',
      payload: Object.freeze({
        type: 'chat_message',
        description: 'Chat from MasterUser: "stop everything"',
        sourceId: 'MasterUser',
        confidence: 1,
        timestamp: Date.now(),
        metadata: { username: 'MasterUser', message: 'stop everything', isMaster: true, trust: 'master' },
      }),
      source: { component: 'perception', id: 'chat' },
    })

    await vi.waitFor(() => expect(llmAgent.callLLM).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(taskExecutor.executeActionWithResult).toHaveBeenCalledWith({ tool: 'stop', params: {} }))

    expect((brain as any).pendingControlActions).toEqual([])
    expect(cancel).toHaveBeenCalledWith('user_stop')
    expect(bot.interrupt).toHaveBeenCalledWith('user_stop')

    brain.destroy()
    reflexManager.destroy()
  })
})
