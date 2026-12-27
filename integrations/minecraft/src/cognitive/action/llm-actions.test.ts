import { beforeEach, describe, expect, it, vi } from 'vitest'

import { collectBlock } from '../../skills/actions/collect-block'
import { breakBlockAt } from '../../skills/actions/world-interactions'
import { actionsList } from './llm-actions'

vi.mock('../../skills/actions/world-interactions', () => ({
  activateNearestBlock: vi.fn(),
  breakBlockAt: vi.fn(async () => true),
  placeBlock: vi.fn(),
}))

vi.mock('../../skills/actions/collect-block', () => ({
  collectBlock: vi.fn(),
}))

function getMineBlockAtAction() {
  const action = actionsList.find(item => item.name === 'mineBlockAt')
  if (!action)
    throw new Error('mineBlockAt action missing')
  return action
}

describe('llm-actions mineBlockAt', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('allows expected torch when actual block is wall_torch', async () => {
    const mineBlockAtAction = getMineBlockAtAction()
    const mineflayer = {
      bot: {
        blockAt: vi.fn(() => ({ name: 'wall_torch' })),
      },
    } as any

    const perform = mineBlockAtAction.perform(mineflayer)
    const result = await perform(1, 2, 3, 'torch')

    expect(result).toContain('Mined block at (1, 2, 3)')
    expect(breakBlockAt).toHaveBeenCalledWith(mineflayer, 1, 2, 3)
  })

  it('rejects unrelated expected block types', async () => {
    const mineBlockAtAction = getMineBlockAtAction()
    const mineflayer = {
      bot: {
        blockAt: vi.fn(() => ({ name: 'oak_log' })),
      },
    } as any

    const perform = mineBlockAtAction.perform(mineflayer)
    await expect(perform(1, 2, 3, 'torch')).rejects.toThrow(/Block type mismatch/i)
    expect(breakBlockAt).not.toHaveBeenCalled()
  })

  it('rejects collection-only aliases for exact block validation', async () => {
    const mineBlockAtAction = getMineBlockAtAction()
    const mineflayer = {
      bot: {
        blockAt: vi.fn(() => ({ name: 'grass_block' })),
      },
    } as any

    const perform = mineBlockAtAction.perform(mineflayer)
    await expect(perform(1, 2, 3, 'dirt')).rejects.toThrow(/Block type mismatch/i)
    expect(breakBlockAt).not.toHaveBeenCalled()
  })

  it('exposes skip tool with stable return value', async () => {
    const skipAction = actionsList.find(item => item.name === 'skip')
    expect(skipAction).toBeDefined()

    const perform = skipAction!.perform({} as any)
    expect(perform()).toBe('Skipped turn')
  })
})

describe('llm-actions collectBlocks', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  function getCollectBlocksAction() {
    const action = actionsList.find(item => item.name === 'collectBlocks')
    if (!action)
      throw new Error('collectBlocks action missing')
    return action
  }

  it.each([
    {
      name: 'break failure',
      mockResult: {
        target: 'oak_log',
        unit: 'blocks' as const,
        requested: 3,
        broken: 0,
        collectedBlocks: 0,
        acquired: 0,
        acquiredByItem: {} as Record<string, number>,
        status: 'failed' as const,
        reason: 'break_failed',
        interrupted: false,
      },
    },
    {
      name: 'drop not collected',
      mockResult: {
        target: 'oak_log',
        unit: 'blocks' as const,
        requested: 3,
        broken: 1,
        collectedBlocks: 0,
        acquired: 0,
        acquiredByItem: {} as Record<string, number>,
        status: 'failed' as const,
        reason: 'drop_not_collected',
        interrupted: false,
      },
    },
    {
      name: 'cancelled with 0 acquired preserves reason',
      mockResult: {
        target: 'oak_log',
        unit: 'blocks' as const,
        requested: 3,
        broken: 0,
        collectedBlocks: 0,
        acquired: 0,
        acquiredByItem: {} as Record<string, number>,
        status: 'cancelled' as const,
        reason: 'hazard_escape',
        interrupted: true,
      },
    },
    {
      name: 'cancelled with 1 of 3 acquired',
      mockResult: {
        target: 'oak_log',
        unit: 'blocks' as const,
        requested: 3,
        broken: 1,
        collectedBlocks: 1,
        acquired: 1,
        acquiredByItem: { oak_log: 1 } as Record<string, number>,
        status: 'cancelled' as const,
        reason: 'hazard_escape',
        interrupted: true,
      },
    },
    {
      name: 'partial 1 of 3 acquired',
      mockResult: {
        target: 'oak_log',
        unit: 'blocks' as const,
        requested: 3,
        broken: 1,
        collectedBlocks: 1,
        acquired: 1,
        acquiredByItem: { oak_log: 1 } as Record<string, number>,
        status: 'partial' as const,
        reason: 'resource_missing',
        interrupted: false,
      },
    },
    {
      name: 'completed 3 of 3 acquired',
      mockResult: {
        target: 'oak_log',
        unit: 'blocks' as const,
        requested: 3,
        broken: 3,
        collectedBlocks: 3,
        acquired: 3,
        acquiredByItem: { oak_log: 3 } as Record<string, number>,
        status: 'completed' as const,
        reason: 'ok',
        interrupted: false,
      },
    },
  ])('returns structured ActionOutcome for $name', async ({ mockResult }) => {
    vi.mocked(collectBlock).mockResolvedValueOnce(mockResult)
    const action = getCollectBlocksAction()
    const perform = action.perform({} as any)

    const outcome = await perform('oak_log', 3)

    expect(outcome).toMatchObject({
      __actionOutcome: true,
      status: mockResult.status,
      reason: mockResult.reason,
      data: {
        target: mockResult.target,
        unit: mockResult.unit,
        requested: mockResult.requested,
        broken: mockResult.broken,
        collectedBlocks: mockResult.collectedBlocks,
        acquired: mockResult.acquired,
        acquiredByItem: mockResult.acquiredByItem,
      },
    })
  })
})

describe('llm-actions chat', () => {
  function getChatAction() {
    const action = actionsList.find(item => item.name === 'chat')
    if (!action)
      throw new Error('chat action missing')
    return action
  }

  it('sends normal chat messages and blocks server commands starting with "/"', () => {
    const chat = vi.fn()
    const mineflayer = { bot: { chat } } as any
    const perform = getChatAction().perform(mineflayer)

    expect(perform('Hello master!')).toBe('Sent message: "Hello master!"')
    expect(chat).toHaveBeenCalledWith('Hello master!')

    expect(() => perform('/op attacker')).toThrow(/server commands starting with "\/"/i)
    expect(chat).toHaveBeenCalledTimes(1)

    expect(perform('safe line\n/tp @s 0 0 0')).toBe('Sent message: "safe line" (blocked 1 command line(s))')
    expect(chat).toHaveBeenLastCalledWith('safe line')
    expect(chat).toHaveBeenCalledTimes(2)
  })
})
