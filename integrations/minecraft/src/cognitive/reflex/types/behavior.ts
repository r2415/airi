import type { MineflayerWithAgents } from '../../types'
import type { ReflexContext } from '../context'
import type { ReflexModeId } from '../modes'

export interface ReflexExecutionGuard {
  readonly runId: number
  isCurrent: () => boolean
  readonly signal: AbortSignal
}

export interface ReflexApi {
  bot: MineflayerWithAgents
  context: ReflexContext
  execution?: ReflexExecutionGuard
}

export interface ReflexBehavior {
  id: string
  modes: ReflexModeId[]
  cooldownMs?: number
  canPreempt?: boolean
  when: (ctx: ReturnType<ReflexContext['getSnapshot']>, api?: ReflexApi) => boolean
  score: (ctx: ReturnType<ReflexContext['getSnapshot']>, api?: ReflexApi) => number
  run: (api: ReflexApi) => Promise<void> | void
}

export interface BehaviorRunRecord {
  lastRunAt: number
}
