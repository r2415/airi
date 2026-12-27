import { Vec3 } from 'vec3'

/** Control states permitted through `botCall('setControlState', ...)`. */
export const BOT_CONTROL_STATES = ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak'] as const
export type BotControlState = (typeof BOT_CONTROL_STATES)[number]

/** Hands permitted through `botCall('swingArm', ...)`. */
export const SWING_ARM_HANDS = ['right', 'left'] as const
export type SwingArmHand = (typeof SWING_ARM_HANDS)[number]

const CONTROL_STATE_SET = new Set<string>(BOT_CONTROL_STATES)
const SWING_ARM_HAND_SET = new Set<string>(SWING_ARM_HANDS)

/** Parsed in-game chat control command from an authorized master. */
export interface ChatControlCommand {
  kind: 'pause' | 'resume'
  sender: string
}

/** Trusted AIRI cognitive control action carried on `control:cognitive`. */
export type CognitiveControlAction = 'pause' | 'resume'

/** Payload for `control:cognitive` emitted by trusted control channels. */
export interface CognitiveControlEventPayload {
  action: CognitiveControlAction
  commandId: string
  interrupt: 'force' | 'soft' | false
  source: 'airi'
}

/** Reasons why a direct body-control `botCall` is denied. */
export type BodyControlAuthorityReason
  = | 'bot_disconnected'
    | 'brain_paused'
    | 'reflex_preempted'
    | 'hazard_escape'
    | 'control_action_active'
    | 'untrusted_chat'

/** Input evaluated to determine whether a cognitive turn may call `stop()`. */
export interface TurnStopAuthorityInput {
  eventType: string
  signalType?: string
  sender?: string
  masterUsername?: string
  untrustedChatOrigin?: boolean
  originSender?: string
}

/** Result of checking whether a cognitive turn is allowed to cancel running or queued work. */
export type TurnStopAuthorityResult
  = | { allowed: true }
    | { allowed: false, reason: 'untrusted_chat', sender: string }

/** Result of checking whether sandbox code currently holds body-control authority. */
export type BodyControlAuthorityResult
  = | { allowed: true }
    | { allowed: false, reason: BodyControlAuthorityReason, detail?: string }

/** Allowlist entry defining one permitted `botCall` method and its runtime validator. */
export interface BotCallSpec {
  readonly name: string
  readonly category: 'body_control'
  readonly signature: string
  readonly description: string
  readonly validateArgs: (args: unknown[]) => unknown[]
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function assertArgCount(method: string, args: unknown[], min: number, max: number): void {
  if (args.length < min || args.length > max) {
    const expected = min === max ? `${min}` : `${min}..${max}`
    throw new TypeError(`botCall(${method}): expected ${expected} argument(s), got ${args.length}`)
  }
}

function assertOptionalBoolean(method: string, value: unknown, label: string): boolean | undefined {
  if (value === undefined)
    return undefined
  if (typeof value !== 'boolean')
    throw new TypeError(`botCall(${method}): ${label} must be a boolean`)
  return value
}

function assertPointVec3(method: string, value: unknown): Vec3 {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new TypeError(`botCall(${method}): point must be an object with finite x, y, z numbers`)

  const record = value as Record<string, unknown>
  if (!isFiniteNumber(record.x) || !isFiniteNumber(record.y) || !isFiniteNumber(record.z))
    throw new TypeError(`botCall(${method}): point x, y, z must be finite numbers`)

  return new Vec3(record.x, record.y, record.z)
}

/**
 * Explicit allowlist of low-level Mineflayer methods exposed to the planner sandbox via `botCall`.
 * Reads must go through `query`; world mutations and chat must go through dedicated tools.
 */
export const BOT_CALL_ALLOWLIST: ReadonlyArray<BotCallSpec> = Object.freeze([
  {
    name: 'lookAt',
    category: 'body_control',
    signature: 'lookAt([{ x, y, z }, force?])',
    description: 'Turn head to face a world coordinate (position object is converted to Vec3).',
    validateArgs: (args) => {
      assertArgCount('lookAt', args, 1, 2)
      const point = assertPointVec3('lookAt', args[0])
      const force = assertOptionalBoolean('lookAt', args[1], 'force')
      return args.length === 2 ? [point, force] : [point]
    },
  },
  {
    name: 'look',
    category: 'body_control',
    signature: 'look([yaw, pitch, force?])',
    description: 'Set yaw and pitch angles in radians.',
    validateArgs: (args) => {
      assertArgCount('look', args, 2, 3)
      if (!isFiniteNumber(args[0]) || !isFiniteNumber(args[1]))
        throw new TypeError('botCall(look): yaw and pitch must be finite numbers')
      const force = assertOptionalBoolean('look', args[2], 'force')
      return args.length === 3 ? [args[0], args[1], force] : [args[0], args[1]]
    },
  },
  {
    name: 'setControlState',
    category: 'body_control',
    signature: `setControlState([${BOT_CONTROL_STATES.map(s => `'${s}'`).join('|')}, state])`,
    description: 'Press or release one movement control state.',
    validateArgs: (args) => {
      assertArgCount('setControlState', args, 2, 2)
      if (typeof args[0] !== 'string' || !CONTROL_STATE_SET.has(args[0])) {
        throw new TypeError(
          `botCall(setControlState): control must be one of ${BOT_CONTROL_STATES.join(', ')}`,
        )
      }
      if (typeof args[1] !== 'boolean')
        throw new TypeError('botCall(setControlState): state must be a boolean')
      return [args[0], args[1]]
    },
  },
  {
    name: 'clearControlStates',
    category: 'body_control',
    signature: 'clearControlStates([])',
    description: 'Release all held movement control states.',
    validateArgs: (args) => {
      assertArgCount('clearControlStates', args, 0, 0)
      return []
    },
  },
  {
    name: 'swingArm',
    category: 'body_control',
    signature: 'swingArm([hand?, showHand?])',
    description: 'Play an arm swing animation for left or right hand.',
    validateArgs: (args) => {
      assertArgCount('swingArm', args, 0, 2)
      if (args[0] !== undefined && (typeof args[0] !== 'string' || !SWING_ARM_HAND_SET.has(args[0]))) {
        throw new TypeError(
          `botCall(swingArm): hand must be one of ${SWING_ARM_HANDS.join(', ')}`,
        )
      }
      const showHand = assertOptionalBoolean('swingArm', args[1], 'showHand')
      if (args.length === 0)
        return []
      if (args.length === 1)
        return [args[0]]
      return [args[0], showHand]
    },
  },
])

const BOT_CALL_ALLOWLIST_MAP = new Map<string, BotCallSpec>(
  BOT_CALL_ALLOWLIST.map(spec => [spec.name, spec]),
)

const ALLOWED_METHOD_NAMES = BOT_CALL_ALLOWLIST.map(spec => spec.name).join(', ')

/**
 * Checks whether `sender` matches the configured `masterUsername`.
 * Fails closed whenever either value is missing or blank.
 */
export function isAuthorizedMasterUsername(
  sender: string | undefined,
  masterUsername: string | undefined,
): boolean {
  const normalizedSender = sender?.trim()
  const normalizedMaster = masterUsername?.trim()
  if (!normalizedSender || !normalizedMaster)
    return false
  return normalizedSender.toLowerCase() === normalizedMaster.toLowerCase()
}

/**
 * Parses `!pause` and `!resume` chat commands only when `sender` is the verified master.
 * Returns `null` for unauthorized senders or ordinary chat lines.
 */
export function parseAuthorizedChatControlCommand(
  sender: string,
  message: string,
  masterUsername?: string,
): ChatControlCommand | null {
  if (!isAuthorizedMasterUsername(sender, masterUsername))
    return null

  const normalized = message.trim().toLowerCase()
  if (normalized === '!pause')
    return { kind: 'pause', sender }
  if (normalized === '!resume')
    return { kind: 'resume', sender }
  return null
}

/**
 * Validates a `botCall` method name against {@link BOT_CALL_ALLOWLIST} and validates/marshals
 * its argument list. Using a `Map` ensures prototype keys such as `toString` never match.
 */
export function validateBotCall(
  method: string,
  rawArgs: unknown,
): { spec: BotCallSpec, args: unknown[] } {
  const spec = BOT_CALL_ALLOWLIST_MAP.get(method)
  if (!spec)
    throw new Error(`botCall: method "${method}" is not allowed. Allowed methods: ${ALLOWED_METHOD_NAMES}`)

  if (rawArgs !== undefined && !Array.isArray(rawArgs))
    throw new TypeError(`botCall(${method}): args must be an array`)

  const args = spec.validateArgs(rawArgs ?? [])
  return { spec, args }
}

/**
 * Determines whether a cognitive turn may invoke `stop()` (or unguarded `giveUp()`).
 * Turns originating from unauthorized player chat, including chained follow-ups, are denied.
 */
export function evaluateTurnStopAuthority(
  input: TurnStopAuthorityInput,
): TurnStopAuthorityResult {
  if (input.untrustedChatOrigin === true) {
    return {
      allowed: false,
      reason: 'untrusted_chat',
      sender: input.originSender?.trim() || input.sender?.trim() || 'unknown',
    }
  }

  if (input.eventType === 'perception' && input.signalType === 'chat_message') {
    if (!isAuthorizedMasterUsername(input.sender, input.masterUsername)) {
      return {
        allowed: false,
        reason: 'untrusted_chat',
        sender: input.sender?.trim() || 'unknown',
      }
    }
  }

  return { allowed: true }
}

/** Formats the runtime `botCall` allowlist for injection into the Brain system prompt. */
export function formatBotCallAllowlistForPrompt(): string {
  return BOT_CALL_ALLOWLIST
    .map(spec => `- \`${spec.signature}\`: ${spec.description}`)
    .join('\n')
}
