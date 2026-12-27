import { EventEmitter } from 'node:events'

import { describe, expect, it, vi } from 'vitest'

import { attackEntity, shouldKeepWaitingForDrops } from './combat'

// ROOT CAUSE:
//
// collectNearbyDrops scanned for dropped items immediately after the kill and did `if (!drop) break`
// — it gave up on the FIRST empty scan. But drop entities (mutton/wool) spawn a few hundred ms AFTER
// the mob dies, so that first scan is almost always empty: the bot killed the sheep and reported
// "生羊肉 0 块". The fix keeps polling within a grace window (this decision) so late drops are
// collected, while still stopping promptly when nothing more appears or the hard deadline hits.

describe('shouldKeepWaitingForDrops', () => {
  const base = { deadline: 10_000, idleGraceMs: 1500 }

  it('keeps waiting shortly after the kill, before drops have spawned', () => {
    // 300ms since the last activity — well within the 1500ms grace, so do NOT give up (the old bug)
    expect(shouldKeepWaitingForDrops({ ...base, now: 300, lastFoundAt: 0 })).toBe(true)
  })

  it('stops once no new drop has appeared for the whole grace window', () => {
    expect(shouldKeepWaitingForDrops({ ...base, now: 1500, lastFoundAt: 0 })).toBe(false)
    expect(shouldKeepWaitingForDrops({ ...base, now: 1600, lastFoundAt: 0 })).toBe(false)
  })

  it('resets the grace window each time a drop is collected', () => {
    // a drop was just collected at t=5000; 1s later we are still within grace -> keep going
    expect(shouldKeepWaitingForDrops({ ...base, now: 6000, lastFoundAt: 5000 })).toBe(true)
  })

  it('stops at the hard deadline even while still within the grace window', () => {
    expect(shouldKeepWaitingForDrops({ ...base, now: 10_000, lastFoundAt: 9_900 })).toBe(false)
  })
})

describe('attackEntity interruption', () => {
  interface CombatTarget {
    id: number
    name: string
    position: { x: number, y: number, z: number, distanceTo: () => number }
  }

  function createCombatBot(target: CombatTarget) {
    const emitter = new EventEmitter()
    const pvpStop = vi.fn()
    const pvpAttack = vi.fn()
    const bot = {
      entity: {
        position: { x: 0, y: 64, z: 0, distanceTo: () => 2 },
      },
      inventory: { items: () => [] },
      entities: { 1: target },
      pvp: {
        attack: pvpAttack,
        stop: pvpStop,
      },
      pathfinder: {
        goal: null,
        setGoal: vi.fn(),
      },
    }

    const mineflayer = Object.assign(emitter, {
      bot,
      memory: { chatHistory: [] },
    })

    return { mineflayer, emitter, pvpStop, pvpAttack }
  }

  it('exits combat loop immediately on signal abort, skips drops, and removes interrupt listener', async () => {
    const target: CombatTarget = {
      id: 1,
      name: 'zombie',
      position: { x: 2, y: 64, z: 0, distanceTo: () => 2 },
    }
    const { mineflayer, emitter, pvpStop } = createCombatBot(target)
    const controller = new AbortController()

    const attackPromise = attackEntity(
      mineflayer as unknown as Parameters<typeof attackEntity>[0],
      target as unknown as Parameters<typeof attackEntity>[1],
      true,
      { signal: controller.signal },
    )
    await Promise.resolve()
    controller.abort()

    const result = await attackPromise
    expect(result).toBe(false)
    expect(pvpStop).toHaveBeenCalledTimes(1)
    expect(emitter.listenerCount('interrupt')).toBe(0)
  })

  it('exits combat loop immediately on mineflayer interrupt event without collecting drops', async () => {
    const target: CombatTarget = {
      id: 1,
      name: 'zombie',
      position: { x: 2, y: 64, z: 0, distanceTo: () => 2 },
    }
    const { mineflayer, emitter, pvpStop } = createCombatBot(target)

    const attackPromise = attackEntity(
      mineflayer as unknown as Parameters<typeof attackEntity>[0],
      target as unknown as Parameters<typeof attackEntity>[1],
      true,
    )
    await Promise.resolve()
    mineflayer.emit('interrupt')

    const result = await attackPromise
    expect(result).toBe(false)
    expect(pvpStop).toHaveBeenCalledTimes(1)
    expect(emitter.listenerCount('interrupt')).toBe(0)
  })

  it('does not call pvp.attack when interrupted while equipping a weapon without external signal', async () => {
    const target: CombatTarget = {
      id: 1,
      name: 'zombie',
      position: { x: 2, y: 64, z: 0, distanceTo: () => 2 },
    }
    const { mineflayer, emitter, pvpAttack, pvpStop } = createCombatBot(target)
    let resolveEquip: () => void = () => {}
    const equip = vi.fn(() => new Promise<void>((resolve) => {
      resolveEquip = resolve
    }))
    Object.assign(mineflayer.bot, {
      equip,
      inventory: {
        items: () => [{ name: 'iron_sword', attackDamage: 6 }],
      },
    })

    const attackPromise = attackEntity(
      mineflayer as unknown as Parameters<typeof attackEntity>[0],
      target as unknown as Parameters<typeof attackEntity>[1],
      true,
    )
    expect(equip).toHaveBeenCalledTimes(1)

    mineflayer.emit('interrupt')
    resolveEquip()

    const result = await attackPromise
    expect(result).toBe(false)
    expect(pvpAttack).not.toHaveBeenCalled()
    expect(pvpStop).toHaveBeenCalledTimes(1)
    expect(emitter.listenerCount('interrupt')).toBe(0)
  })
})
