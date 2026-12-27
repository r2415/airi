import type { Mineflayer } from '../../libs/mineflayer'

import { sendBotChat } from '../../libs/mineflayer/chat-sender'
import { ActionError } from '../../utils/errors'
import { useLogger } from '../../utils/logger'
import { McData } from '../../utils/mcdata'
import { craftRecipe } from '../crafting'
import { moveAway } from '../movement'
import { collectBlock } from './collect-block'
import { gatherWood } from './gather-wood'
import { getItemCount } from './inventory'

// Constants for crafting and gathering
const PLANKS_PER_LOG = 4
const STICKS_PER_PLANK = 2
const logger = useLogger()

export async function ensureCraftingTable(mineflayer: Mineflayer, options?: EnsureOptions): Promise<boolean> {
  logger.log('Bot: Checking for a crafting table...')
  if (options?.signal?.aborted)
    throw new ActionError('INTERRUPTED', 'Interrupted while ensuring crafting table')
  if (getItemCount(mineflayer, 'crafting_table') > 0)
    return true

  await ensurePlanks(mineflayer, 4, options)
  if (options?.signal?.aborted)
    throw new ActionError('INTERRUPTED', 'Interrupted while ensuring crafting table')
  const result = await craftRecipe(mineflayer, 'crafting_table', 1)
  if (result)
    return true

  throw new ActionError('CRAFTING_FAILED', 'Failed to ensure crafting table')
}

// Helper function to ensure a specific amount of planks
export async function ensurePlanks(
  mineflayer: Mineflayer,
  neededAmount: number,
  options?: EnsureOptions,
): Promise<boolean> {
  const externalSignal = options?.signal
  const localAbort = new AbortController()
  if (externalSignal?.aborted)
    localAbort.abort()

  const onInterrupt = () => {
    localAbort.abort()
  }

  mineflayer.once?.('interrupt', onInterrupt)
  externalSignal?.addEventListener('abort', onInterrupt, { once: true })

  try {
    if (localAbort.signal.aborted)
      throw new ActionError('INTERRUPTED', 'Interrupted while ensuring planks')

    logger.log('Bot: Checking for planks...')

    let planksCount = getItemCount(mineflayer, 'planks')

    if (neededAmount <= planksCount) {
      logger.log('Bot: Have enough planks.')
      return true
    }

    const maxRetries = 3
    let retries = 0

    while (neededAmount > planksCount && retries < maxRetries && !localAbort.signal.aborted) {
      retries++
      const logsNeeded = Math.ceil((neededAmount - planksCount) / PLANKS_PER_LOG)

      // Get all available log types in inventory
      const availableLogs = mineflayer.bot.inventory
        .items()
        .filter(item => item.name.includes('log'))

      // If no logs available, gather more wood
      if (availableLogs.length === 0) {
        logger.log(`Bot: Not enough logs. Gathering ${logsNeeded} logs.`)
        let gatherResult
        try {
          gatherResult = await gatherWood(mineflayer, logsNeeded, 80, { signal: localAbort.signal })
        }
        catch (error) {
          if (localAbort.signal.aborted || (error instanceof ActionError && error.code === 'INTERRUPTED'))
            throw new ActionError('INTERRUPTED', 'Interrupted while gathering wood for planks', { item: 'log', count: logsNeeded, originalError: error })
          throw new ActionError('RESOURCE_MISSING', 'Could not gather wood', { item: 'log', count: logsNeeded, originalError: error })
        }

        if (gatherResult.interrupted || gatherResult.status === 'cancelled' || localAbort.signal.aborted) {
          throw new ActionError('INTERRUPTED', 'Interrupted while gathering wood for planks', {
            item: 'log',
            count: logsNeeded,
            reason: gatherResult.reason,
            data: gatherResult,
          })
        }

        if (gatherResult.acquired <= 0) {
          throw new ActionError('RESOURCE_MISSING', `Could not gather wood (${gatherResult.reason})`, {
            item: 'log',
            count: logsNeeded,
            reason: gatherResult.reason,
            data: gatherResult,
          })
        }

        // Check if we actually got wood
        const newLogs = mineflayer.bot.inventory.items().filter(item => item.name.includes('log'))
        if (newLogs.length === 0) {
          throw new ActionError('RESOURCE_MISSING', 'Gathered wood but inventory still empty of logs', { item: 'log' })
        }
        // Continue to next iteration to craft
        continue
      }

      // Iterate over each log type to craft planks
      let anyCrafted = false
      for (const log of availableLogs) {
        if (localAbort.signal.aborted)
          throw new ActionError('INTERRUPTED', 'Interrupted while ensuring planks')

        const logType = log.name.replace('_log', '') // Get log type without "_log" suffix
        const logsToCraft = Math.min(log.count, logsNeeded)

        logger.log(`Trying to make ${logsToCraft * PLANKS_PER_LOG} ${logType}_planks`)

        const crafted = await craftRecipe(
          mineflayer,
          `${logType}_planks`,
          logsToCraft,
        )
        if (localAbort.signal.aborted)
          throw new ActionError('INTERRUPTED', 'Interrupted while ensuring planks')

        if (crafted) {
          planksCount = getItemCount(mineflayer, 'planks')
          sendBotChat(mineflayer, `I have crafted ${logsToCraft * PLANKS_PER_LOG} ${logType} planks.`)
          anyCrafted = true
        }
        else {
          // If we have logs but failed to craft planks, it might be due to full inventory or other issues
          logger.error(`Bot: Failed to craft ${logType} planks.`)
        }

        // Check if we have enough planks after crafting
        if (planksCount >= neededAmount)
          break
      }

      if (!anyCrafted && availableLogs.length > 0) {
        // We had logs but couldn't craft anything? That's a problem.
        throw new ActionError('CRAFTING_FAILED', 'Has logs but failed to craft planks', { availableLogs: availableLogs.map(l => l.name) })
      }
    }

    if (localAbort.signal.aborted)
      throw new ActionError('INTERRUPTED', 'Interrupted while ensuring planks')

    if (planksCount >= neededAmount) {
      return true
    }

    throw new ActionError('RESOURCE_MISSING', 'Failed to ensure enough planks after retries', { needed: neededAmount, current: planksCount })
  }
  finally {
    mineflayer.off?.('interrupt', onInterrupt)
    externalSignal?.removeEventListener('abort', onInterrupt)
  }
}

// Helper function to ensure a specific amount of sticks
export async function ensureSticks(
  mineflayer: Mineflayer,
  neededAmount: number,
  options?: EnsureOptions,
): Promise<boolean> {
  logger.log('Bot: Checking for sticks...')

  if (options?.signal?.aborted)
    throw new ActionError('INTERRUPTED', 'Interrupted while ensuring sticks')

  let sticksCount = getItemCount(mineflayer, 'stick')

  if (neededAmount <= sticksCount) {
    logger.log('Bot: Have enough sticks.')
    return true
  }

  const maxRetries = 2
  let retries = 0

  while (neededAmount > sticksCount && retries < maxRetries) {
    if (options?.signal?.aborted)
      throw new ActionError('INTERRUPTED', 'Interrupted while ensuring sticks')
    retries++
    const planksCount = getItemCount(mineflayer, 'planks')
    const planksNeeded = Math.max(
      Math.ceil((neededAmount - sticksCount) / STICKS_PER_PLANK),
      2, // Minimum craft is usually 2 planks -> 4 sticks
    )

    if (planksCount >= planksNeeded) {
      try {
        const mcData = McData.fromBot(mineflayer.bot)
        const sticksId = mcData.getItemId('stick')
        const recipe = mineflayer.bot.recipesFor(sticksId, null, 1, null)[0]
        if (!recipe) {
          throw new ActionError('CRAFTING_FAILED', 'No recipe for sticks found')
        }
        await mineflayer.bot.craft(recipe, Math.ceil((neededAmount - sticksCount) / 4)) // Crafting usually gives 4 sticks
        if (options?.signal?.aborted)
          throw new ActionError('INTERRUPTED', 'Interrupted while ensuring sticks')
        sticksCount = getItemCount(mineflayer, 'stick')
        sendBotChat(mineflayer, `I have made sticks.`)
      }
      catch (err) {
        if (options?.signal?.aborted || (err instanceof ActionError && err.code === 'INTERRUPTED'))
          throw new ActionError('INTERRUPTED', 'Interrupted while crafting sticks', { error: err })
        logger.withError(err).error('Bot: Failed to craft sticks.')
        throw new ActionError('CRAFTING_FAILED', 'Failed to craft sticks', { error: err })
      }
    }
    else {
      await ensurePlanks(mineflayer, planksNeeded, options)
    }
    sticksCount = getItemCount(mineflayer, 'stick')
  }

  if (options?.signal?.aborted)
    throw new ActionError('INTERRUPTED', 'Interrupted while ensuring sticks')

  if (sticksCount >= neededAmount)
    return true

  throw new ActionError('RESOURCE_MISSING', 'Failed to ensure sticks', { needed: neededAmount, current: sticksCount })
}

// Ensure a specific number of chests
export async function ensureChests(mineflayer: Mineflayer, quantity: number = 1): Promise<boolean> {
  logger.log(`Bot: Checking for ${quantity} chest(s)...`)

  const chestCount = getItemCount(mineflayer, 'chest')

  if (chestCount >= quantity) {
    return true
  }

  await ensurePlanks(mineflayer, 8 * (quantity - chestCount))
  const crafted = await craftRecipe(mineflayer, 'chest', quantity - chestCount)

  if (!crafted) {
    throw new ActionError('CRAFTING_FAILED', 'Failed to craft chests')
  }

  return true
}

// Ensure a specific number of furnaces
export async function ensureFurnaces(mineflayer: Mineflayer, quantity: number = 1): Promise<boolean> {
  logger.log(`Bot: Checking for ${quantity} furnace(s)...`)

  const furnaceCount = getItemCount(mineflayer, 'furnace')

  if (furnaceCount >= quantity) {
    return true
  }

  const stoneNeeded = 8 * (quantity - furnaceCount)
  try {
    await ensureCobblestone(mineflayer, stoneNeeded)
  }
  catch (e) {
    throw new ActionError('RESOURCE_MISSING', 'Failed to gather cobblestone for furnace', { error: e })
  }

  const crafted = await craftRecipe(mineflayer, 'furnace', quantity - furnaceCount)
  if (!crafted) {
    throw new ActionError('CRAFTING_FAILED', 'Failed to craft furnace')
  }

  return true
}

// Ensure a specific number of torches
export async function ensureTorches(mineflayer: Mineflayer, quantity: number = 1): Promise<boolean> {
  logger.log(`Bot: Checking for ${quantity} torch(es)...`)

  const torchCount = getItemCount(mineflayer, 'torch')

  if (torchCount >= quantity) {
    return true
  }

  const needed = quantity - torchCount
  await ensureSticks(mineflayer, Math.ceil(needed / 4))

  try {
    await ensureCoal(mineflayer, Math.ceil(needed / 4))
  }
  catch (e) {
    throw new ActionError('RESOURCE_MISSING', 'Failed to gather coal for torches', { error: e })
  }

  const crafted = await craftRecipe(mineflayer, 'torch', Math.ceil(needed / 4))
  if (!crafted) {
    throw new ActionError('CRAFTING_FAILED', 'Failed to craft torches')
  }
  return true
}

// Ensure a campfire
// Todo: rework
export async function ensureCampfire(mineflayer: Mineflayer): Promise<boolean> {
  logger.log('Bot: Checking for a campfire...')

  const hasCampfire = getItemCount(mineflayer, 'campfire') > 0
  if (hasCampfire)
    return true

  await ensurePlanks(mineflayer, 3)
  await ensureSticks(mineflayer, 3)
  try {
    await ensureCoal(mineflayer, 1)
  }
  catch (e) {
    throw new ActionError('RESOURCE_MISSING', 'Failed to gather coal/charcoal for campfire', { error: e })
  }

  const crafted = await craftRecipe(mineflayer, 'campfire', 1)
  if (!crafted) {
    throw new ActionError('CRAFTING_FAILED', 'Failed to craft campfire')
  }

  return true
}

export interface EnsureOptions {
  signal?: AbortSignal
}

async function ensureMined(
  mineflayer: Mineflayer,
  itemName: string,
  blockType: string,
  requiredCount: number,
  maxDistance: number,
  moveAwayOnEmpty: boolean,
  options?: EnsureOptions,
): Promise<boolean> {
  const externalSignal = options?.signal
  const localAbort = new AbortController()
  if (externalSignal?.aborted)
    localAbort.abort()

  const onInterrupt = () => {
    localAbort.abort()
  }

  mineflayer.once?.('interrupt', onInterrupt)
  externalSignal?.addEventListener('abort', onInterrupt, { once: true })

  try {
    if (localAbort.signal.aborted)
      throw new ActionError('INTERRUPTED', `Interrupted while gathering ${itemName}`)

    let count = getItemCount(mineflayer, itemName)
    let retries = 0
    const maxRetries = 3

    while (count < requiredCount && retries < maxRetries && !localAbort.signal.aborted) {
      retries++
      logger.log(`Bot: Gathering more ${itemName}...`)
      try {
        const collectResult = await collectBlock(mineflayer, blockType, requiredCount - count, maxDistance, {
          signal: localAbort.signal,
          unit: 'items',
        })
        if (collectResult.interrupted || collectResult.status === 'cancelled' || localAbort.signal.aborted) {
          throw new ActionError('INTERRUPTED', `Interrupted while gathering ${itemName}`, {
            reason: collectResult.reason,
            data: collectResult,
          })
        }

        if (collectResult.acquired <= 0 && moveAwayOnEmpty) {
          await moveAway(mineflayer, 10)
          if (localAbort.signal.aborted)
            throw new ActionError('INTERRUPTED', `Interrupted while gathering ${itemName}`)
        }
      }
      catch (err: unknown) {
        if (localAbort.signal.aborted || (err instanceof ActionError && err.code === 'INTERRUPTED'))
          throw new ActionError('INTERRUPTED', `Interrupted while gathering ${itemName}`, { error: err })

        if (err instanceof Error && err.message.includes('right tools')) {
          await ensurePickaxe(mineflayer, 1, { signal: localAbort.signal })
          if (localAbort.signal.aborted)
            throw new ActionError('INTERRUPTED', `Interrupted while gathering ${itemName}`)
        }
        else {
          throw new ActionError('RESOURCE_MISSING', `Error collecting ${itemName}`, { error: err })
        }
      }
      count = getItemCount(mineflayer, itemName)
    }

    if (localAbort.signal.aborted)
      throw new ActionError('INTERRUPTED', `Interrupted while gathering ${itemName}`)

    if (count >= requiredCount)
      return true
    throw new ActionError('RESOURCE_MISSING', `Could not gather enough ${itemName}`, { required: requiredCount, current: count })
  }
  finally {
    mineflayer.off?.('interrupt', onInterrupt)
    externalSignal?.removeEventListener('abort', onInterrupt)
  }
}

export async function ensureCobblestone(
  mineflayer: Mineflayer,
  requiredCobblestone: number,
  maxDistance: number = 4,
  options?: EnsureOptions,
): Promise<boolean> {
  logger.log('Bot: Checking for cobblestone...')
  return ensureMined(mineflayer, 'cobblestone', 'stone', requiredCobblestone, maxDistance, true, options)
}

export async function ensureCoal(
  mineflayer: Mineflayer,
  neededAmount: number,
  maxDistance: number = 4,
  options?: EnsureOptions,
): Promise<boolean> {
  logger.log('Bot: Checking for coal...')
  return ensureMined(mineflayer, 'coal', 'coal_ore', neededAmount, maxDistance, false, options)
}

// Define the valid tool types as a union type
type ToolType = 'pickaxe' | 'sword' | 'axe' | 'shovel' | 'hoe'

// Define the valid materials as a union type
type MaterialType = 'diamond' | 'golden' | 'iron' | 'stone' | 'wooden'

// Constants for crafting tools
const TOOLS_MATERIALS: MaterialType[] = [
  'diamond',
  'golden',
  'iron',
  'stone',
  'wooden',
]

export function materialsForTool(tool: ToolType): number {
  switch (tool) {
    case 'pickaxe':
    case 'axe':
      return 3
    case 'sword':
    case 'hoe':
      return 2
    case 'shovel':
      return 1
    default:
      return 0
  }
}

// Helper function to ensure a specific tool, checking from best materials to wood
async function ensureTool(
  mineflayer: Mineflayer,
  toolType: ToolType,
  quantity: number = 1,
  options?: EnsureOptions,
): Promise<boolean> {
  logger.log(`Bot: Checking for ${quantity} ${toolType}(s)...`)

  if (options?.signal?.aborted)
    throw new ActionError('INTERRUPTED', `Interrupted while ensuring ${toolType}`)

  let toolCount = mineflayer.bot.inventory
    .items()
    .filter(item => item.name.includes(toolType))
    .length

  if (toolCount >= quantity) {
    return true
  }

  // Iterate over the tool materials from best (diamond) to worst (wooden)
  for (const material of TOOLS_MATERIALS) {
    if (options?.signal?.aborted)
      throw new ActionError('INTERRUPTED', `Interrupted while ensuring ${toolType}`)
    const toolRecipe = `${material}_${toolType}`
    const neededMaterials = materialsForTool(toolType)
    const hasResources = await hasResourcesForTool(mineflayer, material, neededMaterials)

    if (hasResources) {
      try {
        await ensureCraftingTable(mineflayer, options)
        await ensureSticks(mineflayer, 2, options)

        const crafted = await craftRecipe(mineflayer, toolRecipe, 1)
        if (crafted) {
          toolCount++
          sendBotChat(mineflayer, `I have crafted a ${material} ${toolType}.`)
          if (toolCount >= quantity)
            return true
        }
      }
      catch (err) {
        if (options?.signal?.aborted || (err instanceof ActionError && err.code === 'INTERRUPTED'))
          throw new ActionError('INTERRUPTED', `Interrupted while ensuring ${toolType}`, { error: err })
        if (err instanceof ActionError && err.code === 'RESOURCE_MISSING') {
          // Just fall through to next material if resources missing
        }
        else {
          logger.error(`Failed to craft ${material} ${toolType}, trying next material.`)
        }
      }
    }
    else if (material === 'wooden') {
      // Last resort: make wooden tools
      // This will try to gather wood if needed, or throw if it fails
      try {
        await ensurePlanks(mineflayer, 4, options)
        await ensureCraftingTable(mineflayer, options)
        await ensureSticks(mineflayer, 2, options)
        const crafted = await craftRecipe(mineflayer, `wooden_${toolType}`, 1)
        if (crafted)
          return true
      }
      catch (err) {
        if (options?.signal?.aborted || (err instanceof ActionError && err.code === 'INTERRUPTED'))
          throw new ActionError('INTERRUPTED', `Interrupted while ensuring ${toolType}`, { error: err })
        throw new ActionError('CRAFTING_FAILED', `Could not craft any ${toolType}`, { error: err })
      }
    }
  }

  throw new ActionError('CRAFTING_FAILED', `Failed to ensure ${toolType} of any material`)
}

// Helper function to check if the bot has enough materials to craft a tool of a specific material
export async function hasResourcesForTool(
  mineflayer: Mineflayer,
  material: MaterialType,
  num = 3,
): Promise<boolean> {
  switch (material) {
    case 'diamond':
      return getItemCount(mineflayer, 'diamond') >= num
    case 'golden':
      return getItemCount(mineflayer, 'gold_ingot') >= num
    case 'iron':
      return getItemCount(mineflayer, 'iron_ingot') >= num
    case 'stone':
      return getItemCount(mineflayer, 'cobblestone') >= num
    case 'wooden':
      return getItemCount(mineflayer, 'planks') >= num
    default:
      return false
  }
}

export function ensurePickaxe(mineflayer: Mineflayer, quantity: number = 1, options?: EnsureOptions): Promise<boolean> {
  return ensureTool(mineflayer, 'pickaxe', quantity, options)
}

export function ensureSword(mineflayer: Mineflayer, quantity: number = 1): Promise<boolean> {
  return ensureTool(mineflayer, 'sword', quantity)
}

export function ensureAxe(mineflayer: Mineflayer, quantity: number = 1): Promise<boolean> {
  return ensureTool(mineflayer, 'axe', quantity)
}

export function ensureShovel(mineflayer: Mineflayer, quantity: number = 1): Promise<boolean> {
  return ensureTool(mineflayer, 'shovel', quantity)
}

export function ensureHoe(mineflayer: Mineflayer, quantity: number = 1): Promise<boolean> {
  return ensureTool(mineflayer, 'hoe', quantity)
}
