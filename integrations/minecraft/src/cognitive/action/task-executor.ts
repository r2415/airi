import type { Mineflayer } from '../../libs/mineflayer/core'
import type { Logger } from '../../utils/logger'
import type { CancellationToken } from '../conscious/task-state'
import type { ActionInstruction } from './types'

import { EventEmitter } from 'node:events'

import { ActionError } from '../../utils/errors'
import { ActionRegistry } from './action-registry'

interface TaskExecutorConfig {
  logger: Logger
}

export class TaskExecutor extends EventEmitter {
  private logger: Logger
  private initialized = false
  private actionRegistry: ActionRegistry

  constructor(config: TaskExecutorConfig) {
    super()
    this.logger = config.logger
    this.actionRegistry = new ActionRegistry()
  }

  public async initialize(): Promise<void> {
    if (this.initialized)
      return

    this.logger.log('Initializing Task Executor')
    this.initialized = true
  }

  /**
   * Set the mineflayer instance for action execution
   */
  public setMineflayer(mineflayer: Mineflayer): void {
    this.actionRegistry.setMineflayer(mineflayer)
  }

  public async destroy(): Promise<void> {
    this.initialized = false
  }

  public async executeAction(action: ActionInstruction, cancellationToken?: CancellationToken): Promise<void> {
    try {
      await this.executeActionWithResult(action, cancellationToken)
    }
    catch {
      // Errors handled in runSingleAction event emission
    }
  }

  public async executeActionWithResult(action: ActionInstruction, cancellationToken?: CancellationToken): Promise<unknown> {
    if (!this.initialized) {
      throw new Error('TaskExecutor not initialized')
    }

    if (cancellationToken?.isCancelled) {
      this.logger.log('Action execution cancelled before start')
      return 'Action cancelled'
    }

    return this.runSingleAction(action, cancellationToken)
  }

  private async runSingleAction(action: ActionInstruction, cancellationToken?: CancellationToken): Promise<unknown> {
    this.emit('action:started', { action })

    const abortController = new AbortController()
    if (cancellationToken?.isCancelled) {
      abortController.abort()
    }
    cancellationToken?.onCancelled(() => {
      abortController.abort()
    })

    try {
      const step = {
        description: action.tool,
        tool: action.tool,
        params: action.params,
      }
      const result = await this.actionRegistry.performAction(step, {
        signal: abortController.signal,
      })

      if (cancellationToken?.isCancelled) {
        this.emit('action:cancelled', { action })
        return result
      }

      this.emit('action:completed', { action, result })
      return result
    }
    catch (error) {
      if (cancellationToken?.isCancelled || (error instanceof ActionError && error.code === 'INTERRUPTED')) {
        this.logger.withFields({ tool: action.tool }).log('Action execution interrupted')
        this.emit('action:cancelled', { action, error })
        return undefined
      }

      this.logger.withError(error).error('Action execution failed')
      this.emit('action:failed', { action, error })
      throw error
    }
  }

  public getAvailableActions() {
    return this.actionRegistry.getAvailableActions()
  }
}
