import type { Mineflayer } from '../../libs/mineflayer/core'
import type { Logger } from '../../utils/logger'

import { EventEmitter } from 'node:events'

import { Vec3 } from 'vec3'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { collectBlock } from '../../skills/actions/collect-block'
import { giveToPlayer } from '../../skills/inventory'
import { goToPosition } from '../../skills/movement'
import { ActionError } from '../../utils/errors'
import { createCancellationToken } from '../conscious/task-state'
import { TaskExecutor } from './task-executor'

vi.mock('../../skills/movement', () => ({
  goToPosition: vi.fn(),
  goToPlayer: vi.fn(),
}))

vi.mock('../../skills/actions/collect-block', () => ({
  collectBlock: vi.fn(),
}))

vi.mock('../../skills/inventory', () => ({
  giveToPlayer: vi.fn(),
}))

function createLogger() {
  const logger = {
    log: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    withFields: vi.fn(),
    withError: vi.fn(),
  }
  logger.withFields.mockReturnValue(logger)
  logger.withError.mockReturnValue(logger)
  return logger
}

function createMineflayer(): Mineflayer & EventEmitter {
  const emitter = new EventEmitter()
  return Object.assign(emitter, {
    bot: {
      entity: {
        position: new Vec3(0, 64, 0),
      },
    },
    interrupt: vi.fn((reason?: string) => {
      emitter.emit('interrupt', reason)
    }),
  }) as unknown as Mineflayer & EventEmitter
}

function stoppedNavigationResult() {
  return {
    ok: false,
    reason: 'interrupted' as const,
    message: 'Path was stopped',
    startPos: { x: 0, y: 64, z: 0 },
    endPos: { x: 0, y: 64, z: 0 },
    distanceTraveled: 0,
    distanceToTarget: 10,
    elapsedMs: 100,
    estimatedTimeMs: 1000,
    pathCost: 1,
  }
}

describe('taskExecutor result envelope and cancellation handling', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('emits action:cancelled and returns a cancelled envelope without logging an error when cancelled before navigation stops', async () => {
    const logger = createLogger()
    const executor = new TaskExecutor({ logger: logger as unknown as Logger })
    await executor.initialize()
    executor.setMineflayer(createMineflayer())

    const cancellationToken = createCancellationToken()
    const onCancelled = vi.fn()
    const onFailed = vi.fn()
    executor.on('action:cancelled', onCancelled)
    executor.on('action:failed', onFailed)

    vi.mocked(goToPosition).mockImplementation(async () => {
      cancellationToken.cancel('user_stop')
      return stoppedNavigationResult()
    })

    const result = await executor.executeActionWithResult({
      tool: 'goToCoordinate',
      params: { x: 10, y: 64, z: 0, closeness: 1 },
    }, cancellationToken, { actionId: 42 })

    expect(result).toMatchObject({
      actionId: 42,
      status: 'cancelled',
      reason: 'user_stop',
    })
    expect(logger.error).not.toHaveBeenCalled()
    expect(onFailed).not.toHaveBeenCalled()
    expect(onCancelled).toHaveBeenCalledTimes(1)
  })

  it('logs an error and returns a failed envelope when navigation stops without cancellation', async () => {
    const logger = createLogger()
    const executor = new TaskExecutor({ logger: logger as unknown as Logger })
    await executor.initialize()
    executor.setMineflayer(createMineflayer())

    const cancellationToken = createCancellationToken()
    const onCancelled = vi.fn()
    const onFailed = vi.fn()
    executor.on('action:cancelled', onCancelled)
    executor.on('action:failed', onFailed)

    vi.mocked(goToPosition).mockResolvedValue(stoppedNavigationResult())

    const result = await executor.executeActionWithResult({
      tool: 'goToCoordinate',
      params: { x: 10, y: 64, z: 0, closeness: 1 },
    }, cancellationToken, { actionId: 7 })

    expect(result).toMatchObject({
      actionId: 7,
      status: 'failed',
      reason: 'navigation_failed',
      message: 'Path was stopped',
    })
    expect(logger.error).toHaveBeenCalledTimes(1)
    expect(onFailed).toHaveBeenCalledTimes(1)
    expect(onCancelled).not.toHaveBeenCalled()
  })

  it('preserves hazard_escape reason and partial collection payload when interrupted during collectBlocks', async () => {
    const logger = createLogger()
    const executor = new TaskExecutor({ logger: logger as unknown as Logger })
    await executor.initialize()
    const mineflayer = createMineflayer()
    executor.setMineflayer(mineflayer)

    const onCancelled = vi.fn()
    const onFailed = vi.fn()
    executor.on('action:cancelled', onCancelled)
    executor.on('action:failed', onFailed)

    vi.mocked(collectBlock).mockImplementation(async () => {
      mineflayer.emit('interrupt', 'hazard_escape')
      return {
        target: 'oak_log',
        unit: 'blocks',
        requested: 3,
        broken: 1,
        collectedBlocks: 1,
        acquired: 1,
        acquiredByItem: { oak_log: 1 },
        status: 'cancelled',
        reason: 'hazard_escape',
        interrupted: true,
      }
    })

    const result = await executor.executeActionWithResult({
      tool: 'collectBlocks',
      params: { type: 'oak_log', num: 3 },
    }, undefined, { actionId: 9 })

    expect(result).toMatchObject({
      actionId: 9,
      status: 'cancelled',
      reason: 'hazard_escape',
      data: {
        target: 'oak_log',
        unit: 'blocks',
        requested: 3,
        broken: 1,
        collectedBlocks: 1,
        acquired: 1,
        acquiredByItem: { oak_log: 1 },
      },
    })
    expect(onCancelled).toHaveBeenCalledTimes(1)
    expect(onFailed).not.toHaveBeenCalled()
    expect(mineflayer.listenerCount('interrupt')).toBe(0)
  })

  it('reports DELIVERY_UNCONFIRMED as failed rather than cancelled', async () => {
    const logger = createLogger()
    const executor = new TaskExecutor({ logger: logger as unknown as Logger })
    await executor.initialize()
    executor.setMineflayer(createMineflayer())

    const onCancelled = vi.fn()
    const onFailed = vi.fn()
    executor.on('action:cancelled', onCancelled)
    executor.on('action:failed', onFailed)

    vi.mocked(giveToPlayer).mockRejectedValue(
      new ActionError('DELIVERY_UNCONFIRMED', 'Failed to give bread to Alex: receipt was not confirmed', {
        receiptConfirmed: false,
        retryToss: false,
      }),
    )

    const result = await executor.executeActionWithResult({
      tool: 'givePlayer',
      params: { player_name: 'Alex', item_name: 'bread', num: 1 },
    }, undefined, { actionId: 12 })

    expect(result).toMatchObject({
      actionId: 12,
      status: 'failed',
      reason: 'delivery_unconfirmed',
    })
    expect(onFailed).toHaveBeenCalledTimes(1)
    expect(onCancelled).not.toHaveBeenCalled()
  })

  it('does not cancel the stop action itself when mineflayer.interrupt emits', async () => {
    const logger = createLogger()
    const executor = new TaskExecutor({ logger: logger as unknown as Logger })
    await executor.initialize()
    const mineflayer = createMineflayer()
    executor.setMineflayer(mineflayer)

    const onCompleted = vi.fn()
    const onCancelled = vi.fn()
    executor.on('action:completed', onCompleted)
    executor.on('action:cancelled', onCancelled)

    const result = await executor.executeActionWithResult({
      tool: 'stop',
      params: {},
    }, undefined, { actionId: 15 })

    expect(result).toMatchObject({
      actionId: 15,
      status: 'completed',
      reason: 'ok',
    })
    expect(onCompleted).toHaveBeenCalledTimes(1)
    expect(onCancelled).not.toHaveBeenCalled()
  })
})
