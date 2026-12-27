import { EventEmitter } from 'node:events'

import { describe, expect, it, vi } from 'vitest'

import { ReflexContext } from '../context'
import { defendBehavior, isEngageableMob } from './defend'

vi.mock('../../perception/events/definitions/attacker-tracker', () => ({
  recentAttacker: vi.fn(() => ({ type: 'hostile', name: 'zombie', position: { x: 2, y: 64, z: 0 } })),
}))

// The defense reflex must fight hostile mobs but NEVER players — the master (or any player) attacking
// the bot is handled by the master-identity rules / brain, not by the reflex swinging back.
describe('isEngageableMob', () => {
  it('engages hostile mobs', () => {
    expect(isEngageableMob({ type: 'hostile', name: 'zombie' })).toBe(true)
    expect(isEngageableMob({ type: 'mob', name: 'skeleton' })).toBe(true)
    expect(isEngageableMob({ type: 'hostile', name: 'pillager' })).toBe(true)
  })

  it('never engages a player (master or otherwise)', () => {
    expect(isEngageableMob({ type: 'player', name: 'dssadg' })).toBe(false)
  })

  it('does not engage friendly/passive entities', () => {
    expect(isEngageableMob({ type: 'mob', name: 'iron_golem' })).toBe(false)
    expect(isEngageableMob({ type: 'animal', name: 'cow' })).toBe(false)
  })

  it('ignores no/environmental attacker', () => {
    expect(isEngageableMob(null)).toBe(false)
    expect(isEngageableMob(undefined)).toBe(false)
  })
})

describe('defendBehavior.when', () => {
  // Regression: while another reflex owns the body (reflexEngaged) — e.g. an in-progress auto-eat
  // survival bite — defend must yield. Otherwise its attackEntity re-equips a weapon and cancels the
  // bite mid-animation in the low-health-in-combat case auto-eat is meant to handle.
  it('yields while another reflex holds reflexEngaged', () => {
    expect(defendBehavior.when({ autonomy: { reflexEngaged: true } } as any, undefined as any)).toBe(false)
  })

  it('does not release reflexEngaged when invalidated mid-combat', async () => {
    let current = true
    const controller = new AbortController()
    const context = new ReflexContext()
    const emitter = new EventEmitter()
    const pvpStop = vi.fn()
    const bot = Object.assign(emitter, {
      bot: {
        entity: { position: { x: 0, y: 64, z: 0, distanceTo: () => 2 } },
        inventory: { items: () => [] },
        entities: {},
        pvp: {
          attack: vi.fn(() => {
            current = false
            controller.abort()
          }),
          stop: pvpStop,
        },
      },
    })

    await defendBehavior.run({
      bot: bot as unknown as Parameters<typeof defendBehavior.run>[0]['bot'],
      context,
      execution: {
        runId: 1,
        isCurrent: () => current,
        signal: controller.signal,
      },
    })

    expect(pvpStop).toHaveBeenCalledTimes(1)
    expect(context.autonomy().reflexEngaged).toBe(true)
  })
})
