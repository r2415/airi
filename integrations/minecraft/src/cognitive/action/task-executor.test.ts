import type { Mineflayer } from '../../libs/mineflayer/core'
import type { Logger } from '../../utils/logger'

import { Vec3 } from 'vec3'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { goToPosition } from '../../skills/movement'
import { createCancellationToken } from '../conscious/task-state'
import { TaskExecutor } from './task-executor'

vi.mock('../../skills/movement', () => ({
  goToPosition: vi.fn(),
  goToPlayer: vi.fn(),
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

function createMineflayer(): Mineflayer {
  return {
    bot: {
      entity: {
        position: new Vec3(0, 64, 0),
      },
    },
  } as unknown as Mineflayer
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

describe('taskExecutor cancellation handling', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('emits action:cancelled without logging an error when cancelled before navigation stops', async () => {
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
      cancellationToken.cancel()
      return stoppedNavigationResult()
    })

    const result = await executor.executeActionWithResult({
      tool: 'goToCoordinate',
      params: { x: 10, y: 64, z: 0, closeness: 1 },
    }, cancellationToken)

    expect(result).toBeUndefined()
    expect(logger.error).not.toHaveBeenCalled()
    expect(onFailed).not.toHaveBeenCalled()
    expect(onCancelled).toHaveBeenCalledTimes(1)
  })

  it('logs an error and emits action:failed when navigation stops without cancellation', async () => {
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

    await expect(executor.executeActionWithResult({
      tool: 'goToCoordinate',
      params: { x: 10, y: 64, z: 0, closeness: 1 },
    }, cancellationToken)).rejects.toThrow('Path was stopped')

    expect(logger.error).toHaveBeenCalledTimes(1)
    expect(onFailed).toHaveBeenCalledTimes(1)
    expect(onCancelled).not.toHaveBeenCalled()
  })
})
