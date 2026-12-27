import type { Bot } from 'mineflayer'

import pathfinder from 'mineflayer-pathfinder'

import { ActionError } from '../utils/errors'
import { patchedGoto } from './patched-goto'

/** Keep targets within the collection radius when control returns to the planner. */
const scanRadius = 16

function createScanner(bot: Bot, target: string) {
  const name = target.trim().toLowerCase()
  if (bot.registry.entitiesByName[name]) {
    return () => bot.nearestEntity(entity =>
      entity.name === name && entity.position.distanceTo(bot.entity.position) <= scanRadius,
    )
  }

  const ids = name === 'log'
    ? bot.registry.blocksArray.filter(block => block.name.endsWith('_log') && !block.name.startsWith('stripped_')).map(block => block.id)
    : [bot.registry.blocksByName[name]?.id].filter(id => id != null)
  if (!ids.length)
    throw new ActionError('TARGET_NOT_FOUND', `Unknown search target ${name}`)

  return () => bot.findBlock({ matching: ids, maxDistance: scanRadius })
}

/**
 * Walk one bounded route across terrain. Scan for a resource or mob during the walk.
 * A new goal from another behavior takes ownership of the pathfinder immediately.
 */
export async function explore(bot: Bot, dx: number, dz: number, target?: string) {
  const scan = target ? createScanner(bot, target) : undefined
  let found = scan?.()
  if (!found) {
    const start = bot.entity.position.clone()
    const distance = Math.hypot(dx, dz)
    if (distance <= 2)
      throw new ActionError('NAVIGATION_FAILED', 'Choose an exploration route longer than two blocks.')

    const scale = Math.min(1, 48 / distance)
    const goal = new pathfinder.goals.GoalNearXZ(start.x + dx * scale, start.z + dz * scale, 2)
    const previous = bot.pathfinder.movements
    const walking = new pathfinder.Movements(bot)
    walking.canDig = false
    walking.scafoldingBlocks = []
    walking.allow1by1towers = false

    let lastScan = start
    bot.pathfinder.setMovements(walking)
    try {
      const result = await patchedGoto(bot, goal, {
        stopWhen() {
          if (!scan || lastScan.distanceTo(bot.entity.position) < 4)
            return false
          lastScan = bot.entity.position.clone()
          found = scan()
          return Boolean(found)
        },
      })
      if (!result.ok)
        throw new ActionError('NAVIGATION_FAILED', result.message, { reason: result.reason })
      found ??= scan?.()
    }
    finally {
      if (bot.pathfinder.movements === walking && !bot.pathfinder.goal)
        bot.pathfinder.setMovements(previous)
    }
  }

  const { x, y, z } = found?.position ?? bot.entity.position
  return { found: found?.name ?? null, position: { x, y, z } }
}
