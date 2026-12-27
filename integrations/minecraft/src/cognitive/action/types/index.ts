/**
 * Unified action instruction format.
 * All actions are tool invocations with a tool name and parameters.
 */
export interface ActionInstruction {
  tool: string
  params: Record<string, unknown>
}

/**
 * PlanStep for action planning - compatible with ActionInstruction
 */
export interface PlanStep {
  description: string
  tool: string
  params: Record<string, unknown>
}

export type ActionExecutionStatus = 'completed' | 'partial' | 'cancelled' | 'failed'

/**
 * Common terminal envelope shared by TaskExecutor, Brain's action queue, and feedback prompts.
 */
export interface ActionExecutionResult<TData = unknown> {
  actionId: number | string
  status: ActionExecutionStatus
  reason: string
  message?: string
  data?: TData
}

/**
 * Collection payload carried inside `ActionExecutionResult.data` for block/item gathering tools.
 */
export interface CollectActionData {
  target: string
  unit: 'blocks' | 'items'
  requested: number
  broken: number
  collectedBlocks: number
  acquired: number
  acquiredByItem: Record<string, number>
}

/**
 * Structured outcome returned by action handlers before TaskExecutor attaches `actionId`.
 */
export interface ActionOutcome<TData = unknown> {
  readonly __actionOutcome: true
  status: ActionExecutionStatus
  reason: string
  message?: string
  data?: TData
}

export function createActionOutcome<TData = unknown>(
  status: ActionExecutionStatus,
  reason: string,
  data?: TData,
  message?: string,
): ActionOutcome<TData> {
  return {
    __actionOutcome: true,
    status,
    reason,
    ...(message !== undefined && { message }),
    ...(data !== undefined && { data }),
  }
}

function isActionExecutionStatus(value: unknown): value is ActionExecutionStatus {
  return value === 'completed' || value === 'partial' || value === 'cancelled' || value === 'failed'
}

export function isActionOutcome(value: unknown): value is ActionOutcome {
  if (!value || typeof value !== 'object')
    return false
  const candidate = value as Record<string, unknown>
  return candidate.__actionOutcome === true
    && isActionExecutionStatus(candidate.status)
    && typeof candidate.reason === 'string'
}

export function isActionExecutionResult(value: unknown): value is ActionExecutionResult {
  if (!value || typeof value !== 'object')
    return false
  const candidate = value as Record<string, unknown>
  return (typeof candidate.actionId === 'number' || typeof candidate.actionId === 'string')
    && isActionExecutionStatus(candidate.status)
    && typeof candidate.reason === 'string'
}

export function isCollectActionData(value: unknown): value is CollectActionData {
  if (!value || typeof value !== 'object')
    return false
  const candidate = value as Record<string, unknown>
  return typeof candidate.target === 'string'
    && (candidate.unit === 'blocks' || candidate.unit === 'items')
    && typeof candidate.requested === 'number'
    && typeof candidate.broken === 'number'
    && typeof candidate.collectedBlocks === 'number'
    && typeof candidate.acquired === 'number'
    && !!candidate.acquiredByItem
    && typeof candidate.acquiredByItem === 'object'
    && !Array.isArray(candidate.acquiredByItem)
}

/**
 * Computes the remaining requested quantity in the unit that the collection task tracks.
 *
 * @example
 * getRemainingCollectionCount({ target: 'copper_ore', unit: 'blocks', requested: 3, broken: 1, collectedBlocks: 1, acquired: 4, acquiredByItem: { raw_copper: 4 } })
 * // => 2
 */
export function getRemainingCollectionCount(data: CollectActionData): number {
  const completed = data.unit === 'blocks' ? data.collectedBlocks : data.acquired
  return Math.max(0, data.requested - completed)
}

/**
 * Normalizes a raw cancellation or interrupt reason into a stable lowercase identifier.
 *
 * @example
 * normalizeCancelReason('stop requested by brain')
 * // => 'user_stop'
 */
export function normalizeCancelReason(raw?: string): string {
  if (typeof raw !== 'string')
    return 'cancelled'
  const trimmed = raw.trim()
  if (!trimmed)
    return 'cancelled'
  const lower = trimmed.toLowerCase()
  if (lower === 'hazard_escape')
    return 'hazard_escape'
  if (lower === 'user_stop' || lower.includes('stop'))
    return 'user_stop'
  if (lower === 'disconnected')
    return 'disconnected'
  if (lower === 'destroyed')
    return 'destroyed'
  return trimmed
}
