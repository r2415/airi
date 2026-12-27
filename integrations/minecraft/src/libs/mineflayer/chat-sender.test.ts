import type { Bot } from 'mineflayer'

import { describe, expect, it, vi } from 'vitest'

import {
  ChatSender,
  DEFAULT_MAX_CHAT_LENGTH,
  isServerCommandLine,
  sendBotChat,
  sendCheatCommand,
  splitChatLine,
} from './chat-sender'

function createMockBot() {
  const chat = vi.fn<Bot['chat']>()
  return { chat }
}

describe('chat-sender', () => {
  it('detects server command lines including leading whitespace and zero-width marks', () => {
    expect(isServerCommandLine('/op attacker')).toBe(true)
    expect(isServerCommandLine('   /tp @s 0 0 0')).toBe(true)
    expect(isServerCommandLine('\u200B\uFEFF/say hello')).toBe(true)
    expect(isServerCommandLine('hello /not-a-command')).toBe(false)
    expect(isServerCommandLine('normal text')).toBe(false)
  })

  it('splits lines to at most DEFAULT_MAX_CHAT_LENGTH characters', () => {
    const line = Array.from({ length: 40 }).fill('wood').join(' ')
    const chunks = splitChatLine(line)

    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks.every(chunk => chunk.length <= DEFAULT_MAX_CHAT_LENGTH)).toBe(true)
    expect(chunks.join(' ')).toBe(line)
  })

  it('blocks direct, whitespace-prefixed, zero-width-prefixed, and embedded command lines', () => {
    const bot = createMockBot()
    const onBlockedCommand = vi.fn()
    const sender = new ChatSender({ onBlockedCommand })

    const result = sender.send(bot, 'hello\n/op attacker\n  /ban master\n\u200B/tp @s 0 0 0\nbye')

    expect(bot.chat.mock.calls.map(call => call[0])).toEqual(['hello', 'bye'])
    expect(result.sentLines).toEqual(['hello', 'bye'])
    expect(result.blockedLines).toHaveLength(3)
    expect(onBlockedCommand).toHaveBeenCalledTimes(3)
  })

  it('blocks a chunk when splitting exposes a leading slash', () => {
    const bot = createMockBot()
    const sender = new ChatSender({ maxChunkLength: 12 })

    const result = sender.send(bot, '123456789012 /op attacker')

    expect(bot.chat.mock.calls.map(call => call[0])).toEqual(['123456789012'])
    expect(result.sentLines).toEqual(['123456789012'])
    expect(result.blockedLines).toEqual(['/op attacker'])
  })

  it('suppresses consecutive duplicate lines unless priority is urgent', () => {
    const bot = createMockBot()
    const sender = new ChatSender()

    const first = sender.send(bot, 'Got 1 oak log.')
    const second = sender.send(bot, 'Got 1 oak log.')
    const urgent = sender.send(bot, 'Got 1 oak log.', { priority: 'urgent' })
    const urgentCommand = sender.send(bot, '/op attacker', { priority: 'urgent' })

    expect(first.sentLines).toEqual(['Got 1 oak log.'])
    expect(second.sentLines).toEqual([])
    expect(second.skippedDuplicates).toEqual(['Got 1 oak log.'])
    expect(urgent.sentLines).toEqual(['Got 1 oak log.'])
    expect(urgentCommand.blockedLines).toEqual(['/op attacker'])
    expect(bot.chat).toHaveBeenCalledTimes(2)
  })

  it('delegates sendBotChat to mineflayer.sendChat when present', () => {
    const bot = createMockBot()
    const sendChat = vi.fn(() => ({
      sentLines: ['hi'],
      blockedLines: [],
      skippedDuplicates: [],
    }))

    sendBotChat({ bot, sendChat }, 'hi', { priority: 'urgent' })

    expect(sendChat).toHaveBeenCalledWith('hi', { priority: 'urgent' })
    expect(bot.chat).not.toHaveBeenCalled()
  })

  it('gates sendCheatCommand on allowCheats and leading slash', () => {
    const bot = createMockBot()

    expect(() => sendCheatCommand({ bot, allowCheats: false }, '/tp @s 0 64 0')).toThrow(/allowCheats/i)
    expect(() => sendCheatCommand({ bot, allowCheats: true }, 'hello')).toThrow(/must start with "\/"/i)
    expect(bot.chat).not.toHaveBeenCalled()

    sendCheatCommand({ bot, allowCheats: true }, '/tp @s 0 64 0\nextra')
    expect(bot.chat).toHaveBeenCalledWith('/tp @s 0 64 0 extra')
  })
})
