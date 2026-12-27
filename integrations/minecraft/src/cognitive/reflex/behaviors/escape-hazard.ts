import type { MineflayerWithAgents } from '../../types'
import type { ReflexBehavior } from '../types/behavior'

import { Vec3 } from 'vec3'

import { sleepWithAbort } from '../../../utils/abortable-sleep'

/** Oxygen (out of 20) at or below which the bot is drowning and must surface. */
const LOW_OXYGEN = 6
/** How far to look for a safe block to climb out onto. */
const ESCAPE_RADIUS = 6
/** Hard cap on one escape attempt so the reflex never hangs. */
const ESCAPE_TIMEOUT_MS = 6000
/** Re-aim/re-check cadence while escaping. */
const TICK_MS = 150
/** Highest priority — getting out of lava/water beats fighting (900) or eating (1000). */
const SCORE = 2000

const CONTROL_STATES = ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak'] as const

interface BlockLike { name?: string, boundingBox?: string }

interface HazardBotLike {
  entity?: {
    isInLava?: boolean
    isInWater?: boolean
    position: { x: number, y: number, z: number }
  }
  oxygenLevel?: number
  blockAt?: (pos: Vec3) => BlockLike | null | undefined
  lookAt?: (point: Vec3, force?: boolean) => Promise<void> | void
  setControlState?: (control: (typeof CONTROL_STATES)[number], state: boolean) => void
  clearControlStates?: () => void
  pathfinder?: { setGoal?: (goal: unknown) => void }
  pvp?: { stop?: () => void }
  stopDigging?: () => void
  deactivateItem?: () => void
}

const HAZARD_BLOCK = /lava|fire|magma/
const WATER_BLOCK = /water|bubble_column/

function isHazardBlock(b: BlockLike | null | undefined): boolean {
  return !!b?.name && HAZARD_BLOCK.test(b.name)
}

function isWaterBlock(b: BlockLike | null | undefined): boolean {
  return !!b?.name && WATER_BLOCK.test(b.name)
}

/** A block the bot can stand ON: full solid, and not a burning hazard. */
function isStandable(b: BlockLike | null | undefined): boolean {
  return !!b && b.boundingBox === 'block' && !isHazardBlock(b)
}

/** A block the bot can occupy (feet/head): non-solid and not lava/fire (optionally excluding water). */
function isClear(b: BlockLike | null | undefined, avoidWater = false): boolean {
  return !!b && b.boundingBox !== 'block' && !isHazardBlock(b) && (!avoidWater || !isWaterBlock(b))
}

/**
 * Nearest position the bot could safely stand (solid non-hazard ground, clear feet+head), searched
 * around `origin`. Pure (takes a `blockAt`), so it is unit-testable without a live world.
 */
export function findNearestSafeStand(
  blockAt: (x: number, y: number, z: number) => BlockLike | null | undefined,
  origin: { x: number, y: number, z: number },
  radius: number,
  options?: { avoidWater?: boolean },
): { x: number, y: number, z: number } | null {
  const avoidWater = options?.avoidWater ?? false
  const ox = Math.floor(origin.x)
  const oy = Math.floor(origin.y)
  const oz = Math.floor(origin.z)
  let best: { x: number, y: number, z: number } | null = null
  let bestScore = Number.POSITIVE_INFINITY

  for (let dx = -radius; dx <= radius; dx++) {
    for (let dz = -radius; dz <= radius; dz++) {
      // Prefer level/above so the bot climbs out rather than diving deeper.
      for (let dy = -1; dy <= 3; dy++) {
        const x = ox + dx
        const y = oy + dy
        const z = oz + dz
        if (
          isStandable(blockAt(x, y - 1, z))
          && isClear(blockAt(x, y, z), avoidWater)
          && isClear(blockAt(x, y + 1, z), avoidWater)
        ) {
          const score = Math.abs(dx) + Math.abs(dz) + Math.abs(dy) * 0.5
          if (score < bestScore) {
            bestScore = score
            best = { x, y, z }
          }
        }
      }
    }
  }
  return best
}

function inLava(bot: HazardBotLike): boolean {
  return Boolean(bot.entity?.isInLava)
}

function drowning(bot: HazardBotLike): boolean {
  return Boolean(bot.entity?.isInWater) && typeof bot.oxygenLevel === 'number' && bot.oxygenLevel <= LOW_OXYGEN
}

export function isInHazard(bot: HazardBotLike): boolean {
  return inLava(bot) || drowning(bot)
}

/**
 * Stop active body controllers before an urgent escape reflex takes over.
 * Releases pathfinder, pvp, digging, consuming, and held movement states.
 */
export function interruptBotBody(mineflayer: MineflayerWithAgents, reason = 'hazard_escape'): void {
  const bot = mineflayer.bot as unknown as HazardBotLike | undefined
  if (!bot)
    return

  try {
    bot.pathfinder?.setGoal?.(null)
  }
  catch {}

  try {
    bot.pvp?.stop?.()
  }
  catch {}

  try {
    bot.stopDigging?.()
  }
  catch {}

  try {
    bot.deactivateItem?.()
  }
  catch {}

  try {
    if (typeof bot.clearControlStates === 'function') {
      bot.clearControlStates()
    }
    else {
      for (const control of CONTROL_STATES) {
        bot.setControlState?.(control, false)
      }
    }
  }
  catch {}

  try {
    mineflayer.emit?.('interrupt', reason)
  }
  catch {}
}

/**
 * Escape reflex: the moment the bot is in lava or is drowning, it climbs/swims OUT itself — fast,
 * reflexive, no LLM. Drives the body directly with look + forward + jump (jump = swim up / climb),
 * aiming at the nearest safe block to stand on (or straight up while oxygen is critical in water).
 * After surfacing from water, continues onto a nearby dry stand if one is within range so the bot
 * does not sink back down immediately.
 */
export const escapeHazardBehavior: ReflexBehavior = {
  id: 'escape-hazard',
  modes: ['idle', 'social', 'alert', 'wander', 'work'],
  canPreempt: true,
  score: () => SCORE,
  when: (_ctx, api) => {
    if (!api)
      return false
    return isInHazard(api.bot.bot as unknown as HazardBotLike)
  },
  run: async (api) => {
    const bot = api.bot.bot as unknown as HazardBotLike
    const isCurrent = () => api.execution ? api.execution.isCurrent() : true
    const signal = api.execution?.signal

    if (!isInHazard(bot) || !isCurrent())
      return

    api.context.updateAutonomy({ reflexEngaged: true })
    // When invoked through ReflexRuntime, preemption already calls interruptBotBody before starting.
    // Call it here only for direct standalone invocations without an execution guard.
    if (!api.execution)
      interruptBotBody(api.bot, 'hazard_escape')

    const startedInWater = Boolean(bot.entity?.isInWater)
    const deadline = Date.now() + ESCAPE_TIMEOUT_MS
    try {
      while (Date.now() < deadline && isCurrent()) {
        const entity = bot.entity
        if (!entity)
          break

        const pos = entity.position
        const inLavaNow = inLava(bot)
        const drowningNow = drowning(bot)
        const inWaterNow = Boolean(entity.isInWater)
        const dryStand = startedInWater && inWaterNow && !inLavaNow && typeof bot.blockAt === 'function'
          ? findNearestSafeStand((x, y, z) => bot.blockAt!(new Vec3(x, y, z)), pos, ESCAPE_RADIUS, { avoidWater: true })
          : null

        // Continue escaping while still in lava, critically low on oxygen, or still in water with a reachable dry ledge.
        const shouldContinue = inLavaNow || drowningNow || (startedInWater && inWaterNow && dryStand !== null)
        if (!shouldContinue)
          break

        let target: { x: number, y: number, z: number }
        if (drowningNow && !inLavaNow) {
          target = { x: pos.x, y: pos.y + 3, z: pos.z }
        }
        else if (inLavaNow) {
          target = typeof bot.blockAt === 'function'
            ? (findNearestSafeStand((x, y, z) => bot.blockAt!(new Vec3(x, y, z)), pos, ESCAPE_RADIUS)
              ?? { x: pos.x, y: pos.y + 2, z: pos.z })
            : { x: pos.x, y: pos.y + 2, z: pos.z }
        }
        else {
          target = dryStand!
        }

        try {
          await bot.lookAt?.(new Vec3(target.x + 0.5, target.y, target.z + 0.5), true)
        }
        catch {}

        if (!isCurrent())
          break

        bot.setControlState?.('sprint', false)
        bot.setControlState?.('forward', true)
        bot.setControlState?.('jump', true)
        await sleepWithAbort(TICK_MS, signal)
      }
    }
    finally {
      if (isCurrent()) {
        bot.setControlState?.('forward', false)
        bot.setControlState?.('jump', false)
        // Release reflexEngaged only once the bot is out of danger so timeouts while still
        // drowning/burning keep the Brain control queue paused.
        if (!isInHazard(bot)) {
          api.context.updateAutonomy({ reflexEngaged: false })
        }
      }
    }
  },
}
