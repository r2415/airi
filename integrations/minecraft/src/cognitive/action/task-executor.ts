import type { Mineflayer } from '../../libs/mineflayer/core'
import type { Logger } from '../../utils/logger'
import type { CancellationToken } from '../conscious/task-state'
import type { ActionExecutionResult, ActionInstruction } from './types'

import { EventEmitter } from 'node:events'

import { errorMessageFrom } from '@moeru/std'

import { ActionError } from '../../utils/errors'
import { ActionRegistry } from './action-registry'
import { isActionOutcome, normalizeCancelReason } from './types'

interface TaskExecutorConfig {
  logger: Logger
}

export interface ExecuteActionOptions {
  actionId?: number | string
}

function resolvePreferredCancelReason(primary?: string, secondary?: string): string {
  if (primary && primary !== 'cancelled')
    return primary
  if (secondary) {
    const normalizedSecondary = normalizeCancelReason(secondary)
    if (normalizedSecondary !== 'cancelled')
      return normalizedSecondary
  }
  return primary ?? 'cancelled'
}

export class TaskExecutor extends EventEmitter {
  private logger: Logger
  private initialized = false
  private actionRegistry: ActionRegistry
  private mineflayer: Mineflayer | null = null
  private nextActionId = 0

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
    this.mineflayer = mineflayer
    this.actionRegistry.setMineflayer(mineflayer)
  }

  public async destroy(): Promise<void> {
    this.initialized = false
    this.mineflayer = null
  }

  public async executeAction(action: ActionInstruction, cancellationToken?: CancellationToken): Promise<void> {
    await this.executeActionWithResult(action, cancellationToken)
  }

  public async executeActionWithResult(
    action: ActionInstruction,
    cancellationToken?: CancellationToken,
    options?: ExecuteActionOptions,
  ): Promise<ActionExecutionResult> {
    if (!this.initialized) {
      throw new Error('TaskExecutor not initialized')
    }

    const actionId = options?.actionId ?? ++this.nextActionId

    if (cancellationToken?.isCancelled) {
      const reason = normalizeCancelReason(cancellationToken.reason)
      this.logger.log('Action execution cancelled before start')
      return {
        actionId,
        status: 'cancelled',
        reason,
        message: 'Action cancelled before start',
      }
    }

    return this.runSingleAction(action, actionId, cancellationToken)
  }

  private async runSingleAction(
    action: ActionInstruction,
    actionId: number | string,
    cancellationToken?: CancellationToken,
  ): Promise<ActionExecutionResult> {
    this.emit('action:started', { action, actionId })

    const abortController = new AbortController()
    let cancelReason: string | undefined

    const markCancelled = (rawReason?: string) => {
      const normalized = normalizeCancelReason(rawReason)
      if (!cancelReason || (cancelReason === 'cancelled' && normalized !== 'cancelled'))
        cancelReason = normalized
      if (!abortController.signal.aborted)
        abortController.abort(cancelReason)
    }

    if (cancellationToken?.isCancelled) {
      markCancelled(cancellationToken.reason)
    }
    cancellationToken?.onCancelled((reason) => {
      markCancelled(reason)
    })

    const onMineflayerInterrupt = (reason?: string) => {
      markCancelled(reason)
    }
    const listenInterrupt = action.tool !== 'stop'
    if (listenInterrupt) {
      this.mineflayer?.on?.('interrupt', onMineflayerInterrupt)
    }

    try {
      const step = {
        description: action.tool,
        tool: action.tool,
        params: action.params,
      }
      const rawResult = await this.actionRegistry.performAction(step, {
        signal: abortController.signal,
      })

      if (isActionOutcome(rawResult)) {
        if (cancelReason !== undefined || rawResult.status === 'cancelled') {
          const envelope: ActionExecutionResult = {
            actionId,
            status: 'cancelled',
            reason: resolvePreferredCancelReason(cancelReason, rawResult.reason),
            ...(rawResult.message !== undefined && { message: rawResult.message }),
            ...(rawResult.data !== undefined && { data: rawResult.data }),
          }
          this.logger.withFields({ tool: action.tool, actionId, reason: envelope.reason }).log('Action execution cancelled')
          this.emit('action:cancelled', { action, result: envelope })
          return envelope
        }

        const envelope: ActionExecutionResult = {
          actionId,
          status: rawResult.status,
          reason: rawResult.reason,
          ...(rawResult.message !== undefined && { message: rawResult.message }),
          ...(rawResult.data !== undefined && { data: rawResult.data }),
        }

        if (envelope.status === 'failed') {
          const failureError = new Error(envelope.message ?? envelope.reason)
          this.logger.withError(failureError).error('Action execution failed')
          this.emit('action:failed', { action, error: failureError, result: envelope })
          return envelope
        }

        this.emit('action:completed', { action, result: envelope })
        return envelope
      }

      if (cancelReason !== undefined) {
        const envelope: ActionExecutionResult = {
          actionId,
          status: 'cancelled',
          reason: cancelReason,
          data: rawResult,
        }
        this.logger.withFields({ tool: action.tool, actionId, reason: envelope.reason }).log('Action execution cancelled')
        this.emit('action:cancelled', { action, result: envelope })
        return envelope
      }

      const envelope: ActionExecutionResult = {
        actionId,
        status: 'completed',
        reason: 'ok',
        data: rawResult,
      }
      this.emit('action:completed', { action, result: envelope })
      return envelope
    }
    catch (error) {
      const isCancelled = cancelReason !== undefined || (error instanceof ActionError && error.code === 'INTERRUPTED')
      if (isCancelled) {
        const errorReason = error instanceof ActionError && typeof error.context?.reason === 'string'
          ? error.context.reason
          : undefined
        const errorData = error instanceof ActionError ? error.context?.data : undefined
        const message = errorMessageFrom(error) ?? String(error)
        const envelope: ActionExecutionResult = {
          actionId,
          status: 'cancelled',
          reason: resolvePreferredCancelReason(cancelReason, errorReason),
          message,
          ...(errorData !== undefined && { data: errorData }),
        }
        this.logger.withFields({ tool: action.tool, actionId, reason: envelope.reason }).log('Action execution interrupted')
        this.emit('action:cancelled', { action, error, result: envelope })
        return envelope
      }

      const message = errorMessageFrom(error) ?? String(error)
      const reason = error instanceof ActionError ? error.code.toLowerCase() : 'error'
      const data = error instanceof ActionError ? error.context : undefined
      const envelope: ActionExecutionResult = {
        actionId,
        status: 'failed',
        reason,
        message,
        ...(data !== undefined && { data }),
      }
      this.logger.withError(error).error('Action execution failed')
      this.emit('action:failed', { action, error, result: envelope })
      return envelope
    }
    finally {
      if (listenInterrupt) {
        this.mineflayer?.off?.('interrupt', onMineflayerInterrupt)
      }
    }
  }

  public getAvailableActions() {
    return this.actionRegistry.getAvailableActions()
  }
}
