import type { Logg } from '@guiiai/logg'

import type { TaskExecutor } from '../action/task-executor'
import type { EventBus, TracedEvent } from '../event-bus'
import type { PerceptionSignal } from '../perception/types/signals'
import type { MineflayerWithAgents } from '../types'
import type { ReflexContextState } from './context'

import { computed, effect, signal } from 'alien-signals'

import { DebugService } from '../../debug'
import { autoEatBehavior } from './behaviors/auto-eat'
import { defendBehavior } from './behaviors/defend'
import { escapeHazardBehavior, isInHazard } from './behaviors/escape-hazard'
import { ReflexRuntime } from './runtime'

export type ReflexEngagedChangeReason = 'normal' | 'disconnected' | 'destroyed'

/**
 * Whether a perception signal should wake the conscious brain.
 *
 * - `entity_attention` (movement/punch attention) is handled entirely by reflex behaviors → never
 *   forwarded.
 * - While the bot is actively attacking (`isAttacking`), routine `damage` signals are suppressed so
 *   the brain does not re-plan on every incoming hit and `stop` its own attack — the combat-thrashing
 *   that got it killed against a kiting pillager. Critical health still reaches the brain via the
 *   separate `low_health` signal (action !== 'damage'), so it can still choose to retreat.
 */
export function shouldForwardSignalToConscious(
  signal: Pick<PerceptionSignal, 'type' | 'metadata'>,
  isAttacking: boolean,
): boolean {
  if (signal.type === 'entity_attention')
    return false
  if (isAttacking && signal.metadata?.action === 'damage')
    return false
  return true
}

export class ReflexManager {
  private bot: MineflayerWithAgents | null = null
  private readonly runtime: ReflexRuntime
  private unsubscribe: (() => void) | null = null
  private unsubscribeTaskExecutor: (() => void) | null = null
  private unsubscribeBotListeners: (() => void) | null = null
  private readonly reflexEngagedListeners = new Set<(engaged: boolean, reason: ReflexEngagedChangeReason) => void>()
  private invalidationReason: ReflexEngagedChangeReason = 'normal'
  private lastReflexEngaged = false
  private readonly botSignal = signal<MineflayerWithAgents | null>(null)
  private readonly inFlightActionsCount = signal(0)
  private readonly isWorking = computed(() => this.inFlightActionsCount() > 0)
  private readonly physicsTickHandler = () => {
    if (!this.bot)
      return
    this.runtime.tickHazardFastPath(this.bot)
    // Emit transitions when a transient hazard cleared between physics ticks without starting an escape run.
    this.syncReflexEngagedState()
  }

  private readonly disconnectHandler = () => {
    this.invalidationReason = 'disconnected'
    this.runtime.invalidateAllRuns('disconnected')
    this.syncReflexEngagedState()
    this.detachListeners()
    this.botSignal(null)
    this.bot = null
  }

  constructor(
    private readonly deps: {
      eventBus: EventBus
      taskExecutor: TaskExecutor
      logger: Logg
    },
  ) {
    this.runtime = new ReflexRuntime({
      logger: this.deps.logger,
    })

    this.runtime.registerBehavior(escapeHazardBehavior)
    this.runtime.registerBehavior(defendBehavior)
    this.runtime.registerBehavior(autoEatBehavior)

    effect(() => {
      const bot = this.botSignal()
      if (!bot)
        return

      this.runtime.transitionMode(this.isWorking() ? 'work' : 'idle', bot)
    })

    effect(() => {
      if (!this.botSignal())
        return

      const snapshot = this.runtime.getContext().getSnapshot()
      this.syncReflexEngagedState()

      DebugService.getInstance().emitReflexState({
        mode: this.runtime.getMode(),
        activeBehaviorId: this.runtime.getActiveBehaviorId(),
        context: snapshot,
      })
    })
  }

  public init(bot: MineflayerWithAgents): void {
    this.detachListeners()

    this.invalidationReason = 'normal'
    this.bot = bot
    this.botSignal(bot)
    this.lastReflexEngaged = this.runtime.getContext().autonomy().reflexEngaged
    this.runtime.setActiveBot(bot)
    // Subscribe to all signals produced by the perception rules
    this.unsubscribe = this.deps.eventBus.subscribe('signal:*', (event) => {
      this.onSignal(event as TracedEvent<PerceptionSignal>)
    })

    const onStarted = () => {
      this.inFlightActionsCount(this.inFlightActionsCount() + 1)
    }

    const onEnded = () => {
      this.inFlightActionsCount(Math.max(0, this.inFlightActionsCount() - 1))
    }

    this.deps.taskExecutor.on('action:started', onStarted)
    this.deps.taskExecutor.on('action:completed', onEnded)
    this.deps.taskExecutor.on('action:cancelled', onEnded)
    this.deps.taskExecutor.on('action:failed', onEnded)

    this.unsubscribeTaskExecutor = () => {
      this.deps.taskExecutor.off('action:started', onStarted)
      this.deps.taskExecutor.off('action:completed', onEnded)
      this.deps.taskExecutor.off('action:cancelled', onEnded)
      this.deps.taskExecutor.off('action:failed', onEnded)
    }

    const rawBot = bot.bot as {
      on?: (event: string, listener: (...args: unknown[]) => void) => void
      once?: (event: string, listener: (...args: unknown[]) => void) => void
      off?: (event: string, listener: (...args: unknown[]) => void) => void
      removeListener?: (event: string, listener: (...args: unknown[]) => void) => void
    }
    rawBot.on?.('physicsTick', this.physicsTickHandler)
    rawBot.once?.('end', this.disconnectHandler)
    this.unsubscribeBotListeners = () => {
      if (typeof rawBot.off === 'function') {
        rawBot.off('physicsTick', this.physicsTickHandler)
        rawBot.off('end', this.disconnectHandler)
      }
      else {
        rawBot.removeListener?.('physicsTick', this.physicsTickHandler)
        rawBot.removeListener?.('end', this.disconnectHandler)
      }
    }
  }

  public destroy(): void {
    this.invalidationReason = 'destroyed'
    this.runtime.invalidateAllRuns('destroyed')
    this.syncReflexEngagedState()
    if (this.bot)
      this.runtime.transitionMode('idle', this.bot)

    this.detachListeners()
    this.reflexEngagedListeners.clear()
    this.lastReflexEngaged = false
    this.inFlightActionsCount(0)
    this.runtime.setActiveBot(null)
    this.botSignal(null)
    this.bot = null
  }

  private detachListeners(): void {
    if (this.unsubscribeBotListeners) {
      this.unsubscribeBotListeners()
      this.unsubscribeBotListeners = null
    }
    if (this.unsubscribe) {
      this.unsubscribe()
      this.unsubscribe = null
    }
    if (this.unsubscribeTaskExecutor) {
      this.unsubscribeTaskExecutor()
      this.unsubscribeTaskExecutor = null
    }
  }

  public isDisconnected(): boolean {
    return this.invalidationReason !== 'normal'
  }

  private computeEffectiveReflexEngaged(): boolean {
    if (this.runtime.getContext().autonomy().reflexEngaged)
      return true
    if (this.isDisconnected() || !this.bot)
      return false
    return isInHazard(this.bot.bot as Parameters<typeof isInHazard>[0])
  }

  private syncReflexEngagedState(): void {
    const engaged = this.computeEffectiveReflexEngaged()
    if (engaged === this.lastReflexEngaged)
      return
    this.lastReflexEngaged = engaged
    const reason = this.invalidationReason
    for (const listener of this.reflexEngagedListeners) {
      listener(engaged, reason)
    }
  }

  public isReflexEngaged(): boolean {
    const engaged = this.computeEffectiveReflexEngaged()
    // Latch hazard-driven holds so the next physicsTick emits (false, 'normal') if danger clears between ticks.
    if (engaged)
      this.lastReflexEngaged = true
    return engaged
  }

  public onReflexEngagedChange(listener: (engaged: boolean, reason: ReflexEngagedChangeReason) => void): () => void {
    this.reflexEngagedListeners.add(listener)
    return () => {
      this.reflexEngagedListeners.delete(listener)
    }
  }

  public getActiveBehaviorId(): string | null {
    return this.runtime.getActiveBehaviorId()
  }

  public getContextSnapshot(): ReflexContextState {
    return this.runtime.getContext().getSnapshot()
  }

  public getMode(): ReturnType<ReflexRuntime['getMode']> {
    return this.runtime.getMode()
  }

  public updateEnvironment(patch: Partial<ReflexContextState['environment']>): void {
    this.runtime.getContext().updateEnvironment(patch)
  }

  public setFollowTarget(playerName: string, followDistance = 2): void {
    this.runtime.setAutoFollowTarget(playerName, followDistance)
  }

  public clearFollowTarget(): void {
    this.runtime.clearAutoFollowTarget(this.bot)
  }

  public refreshFromBotState(): void {
    if (!this.bot)
      return

    this.runtime.tick(this.bot, 0)
  }

  private onSignal(event: TracedEvent<PerceptionSignal>): void {
    const bot = this.bot
    if (!bot)
      return

    const signal = event.payload
    const now = Date.now()

    // Update Context
    this.runtime.getContext().updateNow(now)
    this.runtime.getContext().updateAttention({
      lastSignalType: signal.type,
      lastSignalSourceId: signal.sourceId ?? null,
      lastSignalAt: now,
    })

    if (signal.type === 'social_gesture') {
      this.runtime.getContext().updateSocial({
        lastGesture: (signal.metadata as any)?.gesture ?? 'unknown',
        lastGestureAt: now,
      })
    }

    if (signal.type === 'chat_message') {
      const username = typeof (signal.metadata as any)?.username === 'string'
        ? String((signal.metadata as any).username)
        : (signal.sourceId ?? null)

      const message = typeof (signal.metadata as any)?.message === 'string'
        ? String((signal.metadata as any).message)
        : null

      this.runtime.getContext().updateSocial({
        lastSpeaker: username,
        lastMessage: message,
        lastMessageAt: now,
      })
    }

    // If it's a chat message (simulated via signal for now, or direct?)
    // For now we rely on signal metadata or separate chat event.
    // Assuming 'signal:social:chat' or similar might exist later.

    // Trigger behavior selection
    this.runtime.tick(bot, 0)

    // Forward signals to conscious layer (Brain) ONLY when Reflex decides.
    if (this.shouldForwardToConscious(signal)) {
      this.deps.eventBus.emitChild(event, {
        type: `conscious:signal:${signal.type}`,
        payload: signal,
        source: { component: 'reflex', id: 'reflexManager' },
      })
    }
  }

  private shouldForwardToConscious(signal: PerceptionSignal): boolean {
    return shouldForwardSignalToConscious(signal, this.isAttacking())
  }

  /** mineflayer-pvp sets `bot.pvp.target` while the bot is actively attacking an entity. */
  private isAttacking(): boolean {
    return Boolean((this.bot?.bot as any)?.pvp?.target)
  }
}
