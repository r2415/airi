import { Vec3 } from 'vec3'
import { describe, expect, it, vi } from 'vitest'

import { escapeHazardBehavior, findNearestSafeStand } from './escape-hazard'

const STONE = { name: 'stone', boundingBox: 'block' }
const AIR = { name: 'air', boundingBox: 'empty' }
const WATER = { name: 'water', boundingBox: 'empty' }
const LAVA = { name: 'lava', boundingBox: 'empty' } // liquid: not standable, and a hazard so not "clear"

/**
 * Fake world: a small lava pool. Columns with |x|>=2 or |z|>=2 are dry land (stone floor at y<=63,
 * air above); inside the pool lava fills up to y=64 (the bot's feet) with air above.
 */
function poolBlockAt(x: number, y: number, z: number) {
  if (Math.abs(x) >= 2 || Math.abs(z) >= 2)
    return y <= 63 ? STONE : AIR
  return y <= 64 ? LAVA : AIR
}

describe('findNearestSafeStand', () => {
  it('finds the nearest dry edge to climb out of a lava pool', () => {
    const stand = findNearestSafeStand(poolBlockAt, { x: 0, y: 64, z: 0 }, 6)
    expect(stand).not.toBeNull()
    // an edge column (|x|==2 or |z|==2), standing at the bot's level on the stone lip
    expect(Math.abs(stand!.x) === 2 || Math.abs(stand!.z) === 2).toBe(true)
    expect(stand!.y).toBe(64)
  })

  it('never returns a spot standing on lava (the pool centre)', () => {
    const stand = findNearestSafeStand(poolBlockAt, { x: 0, y: 64, z: 0 }, 6)
    // the centre columns are lava under the feet -> must not be chosen
    expect(stand && Math.abs(stand.x) < 2 && Math.abs(stand.z) < 2).toBeFalsy()
  })

  it('returns null when no safe stand is within range (all lava)', () => {
    const allLava = (_x: number, y: number, _z: number) => (y <= 64 ? LAVA : AIR)
    expect(findNearestSafeStand(allLava, { x: 0, y: 64, z: 0 }, 4)).toBeNull()
  })

  it('excludes water blocks when avoidWater is enabled', () => {
    const waterPool = (x: number, y: number, z: number) => {
      if (Math.abs(x) >= 2 || Math.abs(z) >= 2)
        return y <= 63 ? STONE : AIR
      return y <= 62 ? STONE : (y <= 64 ? WATER : AIR)
    }

    const dryStand = findNearestSafeStand(waterPool, { x: 0, y: 63, z: 0 }, 6, { avoidWater: true })
    expect(dryStand).not.toBeNull()
    expect(Math.abs(dryStand!.x) >= 2 || Math.abs(dryStand!.z) >= 2).toBe(true)
  })
})

describe('escapeHazardBehavior re-entry guard', () => {
  // https://github.com/moeru-ai/airi/pull/1915 (Codex P1)
  it('re-arms after an escape completes so a later hazard still triggers the reflex', async () => {
    // ROOT CAUSE:
    // run() sets the module-level escapeInFlight=true, but the finally block never reset it. After the
    // first lava/drown escape, when() therefore returned false forever and the reflex went dead for the
    // rest of the process. Fixed by removing module-global state and managing active runs per runtime.
    const state = { lava: true }
    const bot: any = {
      entity: {
        get isInLava() {
          return state.lava
        },
        isInWater: false,
        position: new Vec3(0, 64, 0),
      },
      oxygenLevel: 20,
      pathfinder: { setGoal: vi.fn() },
      blockAt: () => null,
      lookAt: async () => {
        state.lava = false // simulate the bot climbing out partway through the attempt
      },
      setControlState: () => {},
    }
    const api: any = { bot: { bot }, context: { updateAutonomy: () => {} } }

    // in a hazard -> reflex eligible
    expect(escapeHazardBehavior.when(undefined as any, api)).toBe(true)
    await escapeHazardBehavior.run(api)
    expect(bot.pathfinder.setGoal).toHaveBeenCalledWith(null)
    // a fresh hazard after the first escape must STILL trigger (was false before the fix)
    state.lava = true
    expect(escapeHazardBehavior.when(undefined as any, api)).toBe(true)
  })

  it('continues moving toward a dry ledge after surfacing until out of water', async () => {
    let ticks = 0
    const state = { inWater: true, oxygen: 5 }
    const lookTargets: Vec3[] = []
    const waterPool = (x: number, y: number, z: number) => {
      if (Math.abs(x) >= 2 || Math.abs(z) >= 2)
        return y <= 63 ? STONE : AIR
      return y <= 62 ? STONE : (y <= 64 ? WATER : AIR)
    }

    const bot = {
      entity: {
        isInLava: false,
        get isInWater() { return state.inWater },
        position: new Vec3(0, 64, 0),
      },
      get oxygenLevel() { return state.oxygen },
      blockAt: (pos: Vec3) => waterPool(pos.x, pos.y, pos.z),
      lookAt: async (point: Vec3) => {
        lookTargets.push(point)
        ticks += 1
        if (ticks === 1) {
          state.oxygen = 20
        }
        else if (ticks === 2) {
          state.inWater = false
        }
      },
      setControlState: vi.fn(),
    }
    const updateAutonomy = vi.fn()
    const api = { bot: { bot }, context: { updateAutonomy } } as unknown as Parameters<typeof escapeHazardBehavior.run>[0]

    await escapeHazardBehavior.run(api)
    expect(ticks).toBe(2)
    expect(lookTargets[0]!.y).toBeGreaterThan(65)
    expect(Math.abs(Math.floor(lookTargets[1]!.x)) >= 2 || Math.abs(Math.floor(lookTargets[1]!.z)) >= 2).toBe(true)
    expect(updateAutonomy).toHaveBeenLastCalledWith({ reflexEngaged: false })
  })

  it('stops after surfacing in open water when no dry ledge is within range', async () => {
    let ticks = 0
    const state = { inWater: true, oxygen: 5 }
    const openWater = (_x: number, y: number, _z: number) => (y <= 64 ? WATER : AIR)

    const bot = {
      entity: {
        isInLava: false,
        get isInWater() { return state.inWater },
        position: new Vec3(0, 64, 0),
      },
      get oxygenLevel() { return state.oxygen },
      blockAt: (pos: Vec3) => openWater(pos.x, pos.y, pos.z),
      lookAt: async () => {
        ticks += 1
        state.oxygen = 20
      },
      setControlState: vi.fn(),
    }
    const updateAutonomy = vi.fn()
    const api = { bot: { bot }, context: { updateAutonomy } } as unknown as Parameters<typeof escapeHazardBehavior.run>[0]

    await escapeHazardBehavior.run(api)
    expect(ticks).toBe(1)
    expect(updateAutonomy).toHaveBeenLastCalledWith({ reflexEngaged: false })
  })

  it('does not release controls or reflexEngaged when invalidated mid-escape', async () => {
    let current = true
    const controller = new AbortController()
    const setControlState = vi.fn()
    const updateAutonomy = vi.fn()
    const bot = {
      entity: {
        isInLava: true,
        isInWater: false,
        position: new Vec3(0, 64, 0),
      },
      oxygenLevel: 20,
      blockAt: () => null,
      lookAt: async () => {
        current = false
        controller.abort()
      },
      setControlState,
    }
    const api = {
      bot: { bot },
      context: { updateAutonomy },
      execution: {
        runId: 1,
        isCurrent: () => current,
        signal: controller.signal,
      },
    } as unknown as Parameters<typeof escapeHazardBehavior.run>[0]

    await escapeHazardBehavior.run(api)
    expect(setControlState).not.toHaveBeenCalled()
    expect(updateAutonomy).toHaveBeenCalledTimes(1)
    expect(updateAutonomy).toHaveBeenCalledWith({ reflexEngaged: true })
  })

  it('keeps reflexEngaged high after timeout when danger persists', async () => {
    vi.useFakeTimers()
    try {
      const setControlState = vi.fn()
      const updateAutonomy = vi.fn()
      const bot = {
        entity: {
          isInLava: false,
          isInWater: true,
          position: new Vec3(0, 60, 0),
        },
        oxygenLevel: 4,
        blockAt: () => null,
        lookAt: async () => {},
        setControlState,
      }
      const api = {
        bot: { bot },
        context: { updateAutonomy },
        execution: {
          runId: 1,
          isCurrent: () => true,
          signal: new AbortController().signal,
        },
      } as unknown as Parameters<typeof escapeHazardBehavior.run>[0]

      const escapePromise = escapeHazardBehavior.run(api)
      await vi.advanceTimersByTimeAsync(6500)
      await escapePromise

      expect(updateAutonomy).toHaveBeenCalledWith({ reflexEngaged: true })
      expect(updateAutonomy).not.toHaveBeenCalledWith({ reflexEngaged: false })
      expect(setControlState).toHaveBeenCalledWith('forward', false)
      expect(setControlState).toHaveBeenCalledWith('jump', false)
    }
    finally {
      vi.useRealTimers()
    }
  })
})
