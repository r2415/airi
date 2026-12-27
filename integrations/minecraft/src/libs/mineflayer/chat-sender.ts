import type { Bot } from 'mineflayer'

/** Maximum character length for one outgoing Minecraft chat packet line. */
export const DEFAULT_MAX_CHAT_LENGTH = 150

/** Options controlling how a {@link ChatSender} normalizes, splits, and deduplicates lines. */
export interface ChatSenderOptions {
  /** @default 150 */
  maxChunkLength?: number
  /** @default true */
  dedupeConsecutive?: boolean
  /** Invoked whenever a line or post-split chunk is blocked because it starts with `/`. */
  onBlockedCommand?: (line: string) => void
}

/** Per-call options for sending chat text through the single outbound wrapper. */
export interface SendChatOptions {
  /** Urgent messages bypass consecutive-duplicate suppression, but never bypass `/` blocking. */
  priority?: 'normal' | 'urgent'
}

/** Outcome returned by {@link ChatSender.send} and {@link sendBotChat}. */
export interface SendChatResult {
  sentLines: string[]
  blockedLines: string[]
  skippedDuplicates: string[]
}

/** Minimal structural shape accepted by {@link sendBotChat}. */
export interface BotChatTarget {
  bot: Pick<Bot, 'chat'>
  sendChat?: (message: string, options?: SendChatOptions) => SendChatResult
}

/** Minimal structural shape accepted by {@link sendCheatCommand}. */
export interface CheatCommandTarget {
  bot: Pick<Bot, 'chat'>
  allowCheats?: boolean
}

const LEADING_IGNORABLE_CHARS = /^[\s\u200B-\u200F\u2060]+/
const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/g
const fallbackSendersByBot = new WeakMap<object, ChatSender>()

/**
 * Reports whether a chat line would be interpreted as a server command.
 * Strips leading whitespace and invisible Unicode format marks before checking for `/`.
 */
export function isServerCommandLine(line: string): boolean {
  return line.replace(LEADING_IGNORABLE_CHARS, '').startsWith('/')
}

/**
 * Splits one normalized chat line into chunks at or below `maxLength`.
 * Prefers whitespace boundaries so words stay intact, and falls back to hard slices.
 */
export function splitChatLine(line: string, maxLength = DEFAULT_MAX_CHAT_LENGTH): string[] {
  const limit = Math.max(1, Math.floor(maxLength))
  const trimmed = line.trim()
  if (!trimmed)
    return []

  const chunks: string[] = []
  let remaining = trimmed

  while (remaining.length > limit) {
    const window = remaining.slice(0, limit + 1)
    let splitAt = -1
    for (let i = Math.min(limit, window.length - 1); i >= 1; i--) {
      if (/\s/.test(window[i])) {
        splitAt = i
        break
      }
    }

    if (splitAt <= 0) {
      chunks.push(remaining.slice(0, limit).trim())
      remaining = remaining.slice(limit).trimStart()
      continue
    }

    chunks.push(remaining.slice(0, splitAt).trim())
    remaining = remaining.slice(splitAt + 1).trimStart()
  }

  if (remaining.trim())
    chunks.push(remaining.trim())

  return chunks.filter(chunk => chunk.length > 0)
}

/**
 * Single outbound chat gate for one Mineflayer bot instance.
 * Blocks server commands (lines and post-split chunks starting with `/`), splits long lines,
 * and suppresses consecutive duplicate lines unless `priority: 'urgent'`.
 */
export class ChatSender {
  private readonly maxChunkLength: number
  private readonly dedupeConsecutive: boolean
  private readonly onBlockedCommand?: (line: string) => void
  private lastSentLine: string | null = null

  constructor(options: ChatSenderOptions = {}) {
    this.maxChunkLength = options.maxChunkLength ?? DEFAULT_MAX_CHAT_LENGTH
    this.dedupeConsecutive = options.dedupeConsecutive ?? true
    this.onBlockedCommand = options.onBlockedCommand
  }

  /** Sends normalized chat text through `bot.chat`, returning sent, blocked, and deduplicated lines. */
  public send(bot: Pick<Bot, 'chat'>, message: string, options: SendChatOptions = {}): SendChatResult {
    const sentLines: string[] = []
    const blockedLines: string[] = []
    const skippedDuplicates: string[] = []
    const isUrgent = options.priority === 'urgent'

    const rawLines = String(message).split(/\r\n|\r|\n/)
    for (const rawLine of rawLines) {
      const normalized = rawLine.replace(CONTROL_CHARS, '').trim()
      if (!normalized)
        continue

      if (isServerCommandLine(normalized)) {
        blockedLines.push(normalized)
        this.onBlockedCommand?.(normalized)
        continue
      }

      const chunks = splitChatLine(normalized, this.maxChunkLength)
      for (const rawChunk of chunks) {
        const chunk = rawChunk.trim()
        if (!chunk)
          continue

        // Re-check after splitting because a long line can expose a leading `/` on a later chunk.
        if (isServerCommandLine(chunk)) {
          blockedLines.push(chunk)
          this.onBlockedCommand?.(chunk)
          continue
        }

        if (this.dedupeConsecutive && !isUrgent && this.lastSentLine === chunk) {
          skippedDuplicates.push(chunk)
          continue
        }

        bot.chat(chunk)
        this.lastSentLine = chunk
        sentLines.push(chunk)
      }
    }

    return { sentLines, blockedLines, skippedDuplicates }
  }

  /** Clears duplicate-suppression state, for example when replacing the underlying bot socket. */
  public reset(): void {
    this.lastSentLine = null
  }
}

/**
 * Routes a non-cheat chat message through `mineflayer.sendChat` when available, or through a
 * per-bot {@link ChatSender} instance for minimal test doubles.
 */
export function sendBotChat(
  mineflayer: BotChatTarget,
  message: string,
  options?: SendChatOptions,
): SendChatResult {
  if (typeof mineflayer.sendChat === 'function')
    return mineflayer.sendChat(message, options)

  let sender = fallbackSendersByBot.get(mineflayer.bot)
  if (!sender) {
    sender = new ChatSender()
    fallbackSendersByBot.set(mineflayer.bot, sender)
  }
  return sender.send(mineflayer.bot, message, options)
}

/**
 * Sends a server cheat command (such as `/setblock` or `/tp`) only when `allowCheats` is true.
 * Rejects non-command text and strips control characters and line breaks before sending.
 */
export function sendCheatCommand(mineflayer: CheatCommandTarget, command: string): void {
  if (mineflayer.allowCheats !== true)
    throw new Error('Cheat command blocked: allowCheats is disabled')

  const normalized = String(command).replace(/[\r\n]+/g, ' ').replace(CONTROL_CHARS, '').trim()
  if (!normalized.startsWith('/'))
    throw new Error(`Cheat command must start with "/": ${normalized}`)

  mineflayer.bot.chat(normalized)
}
