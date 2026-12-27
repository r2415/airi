import { Vec3 } from 'vec3'
import { describe, expect, it } from 'vitest'

import {
  evaluateTurnStopAuthority,
  formatBotCallAllowlistForPrompt,
  isAuthorizedMasterUsername,
  parseAuthorizedChatControlCommand,
  validateBotCall,
} from './control-authority'

describe('control-authority', () => {
  it('verifies master username case-insensitively and fails closed when unset', () => {
    expect(isAuthorizedMasterUsername('Alex', undefined)).toBe(false)
    expect(isAuthorizedMasterUsername('Alex', '')).toBe(false)
    expect(isAuthorizedMasterUsername('Alex', '   ')).toBe(false)
    expect(isAuthorizedMasterUsername('', 'MasterPlayer')).toBe(false)
    expect(isAuthorizedMasterUsername('Alex', 'MasterPlayer')).toBe(false)
    expect(isAuthorizedMasterUsername('masterplayer', 'MasterPlayer')).toBe(true)
    expect(isAuthorizedMasterUsername(' MasterPlayer ', 'masterplayer')).toBe(true)
  })

  it('parses !pause and !resume only for the authorized master', () => {
    expect(parseAuthorizedChatControlCommand('Alex', '!pause', 'MasterPlayer')).toBeNull()
    expect(parseAuthorizedChatControlCommand('Alex', '!resume', 'MasterPlayer')).toBeNull()
    expect(parseAuthorizedChatControlCommand('MasterPlayer', '!pause', undefined)).toBeNull()
    expect(parseAuthorizedChatControlCommand('MasterPlayer', 'hello', 'MasterPlayer')).toBeNull()
    expect(parseAuthorizedChatControlCommand('masterplayer', '  !PAUSE ', 'MasterPlayer')).toEqual({
      kind: 'pause',
      sender: 'masterplayer',
    })
    expect(parseAuthorizedChatControlCommand('MasterPlayer', '!resume', 'MasterPlayer')).toEqual({
      kind: 'resume',
      sender: 'MasterPlayer',
    })
  })

  it('accepts only allowlisted botCall methods with valid arguments', () => {
    const lookAt = validateBotCall('lookAt', [{ x: 1, y: 2, z: 3 }, true])
    expect(lookAt.spec.category).toBe('body_control')
    expect(lookAt.args[0]).toBeInstanceOf(Vec3)
    expect(lookAt.args[1]).toBe(true)

    expect(validateBotCall('look', [1.5, -0.2]).args).toEqual([1.5, -0.2])
    expect(validateBotCall('setControlState', ['jump', true]).args).toEqual(['jump', true])
    expect(validateBotCall('clearControlStates', []).args).toEqual([])
    expect(validateBotCall('swingArm', ['right', false]).args).toEqual(['right', false])
  })

  it('rejects non-allowlisted methods including prototype keys and invalid args', () => {
    expect(() => validateBotCall('chat', ['/op attacker'])).toThrow(/not allowed/i)
    expect(() => validateBotCall('dig', [])).toThrow(/not allowed/i)
    expect(() => validateBotCall('blockAt', [])).toThrow(/not allowed/i)
    expect(() => validateBotCall('end', [])).toThrow(/not allowed/i)
    expect(() => validateBotCall('toString', [])).toThrow(/not allowed/i)
    expect(() => validateBotCall('constructor', [])).toThrow(/not allowed/i)

    expect(() => validateBotCall('lookAt', [{ x: Number.NaN, y: 2, z: 3 }])).toThrow(/finite/i)
    expect(() => validateBotCall('look', ['0', 0])).toThrow(/finite/i)
    expect(() => validateBotCall('setControlState', ['fly', true])).toThrow(/control must be one of/i)
    expect(() => validateBotCall('setControlState', ['jump', 'yes'])).toThrow(/boolean/i)
    expect(() => validateBotCall('clearControlStates', [true])).toThrow(/expected 0 argument/i)
    expect(() => validateBotCall('swingArm', ['middle'])).toThrow(/hand must be one of/i)
  })

  it('formats the allowlist for the system prompt', () => {
    const formatted = formatBotCallAllowlistForPrompt()

    expect(formatted).toContain('lookAt')
    expect(formatted).toContain('look([yaw, pitch, force?])')
    expect(formatted).toContain('setControlState')
    expect(formatted).toContain('clearControlStates')
    expect(formatted).toContain('swingArm')
  })

  it('evaluates turn stop authority across chat, unset master, trusted channels, and chained follow-ups', () => {
    expect(evaluateTurnStopAuthority({
      eventType: 'perception',
      signalType: 'chat_message',
      sender: 'Stranger',
      masterUsername: 'MasterUser',
    })).toEqual({ allowed: false, reason: 'untrusted_chat', sender: 'Stranger' })

    expect(evaluateTurnStopAuthority({
      eventType: 'perception',
      signalType: 'chat_message',
      sender: 'Anyone',
      masterUsername: undefined,
    })).toEqual({ allowed: false, reason: 'untrusted_chat', sender: 'Anyone' })

    expect(evaluateTurnStopAuthority({
      eventType: 'perception',
      signalType: 'chat_message',
      sender: 'masteruser',
      masterUsername: 'MasterUser',
    })).toEqual({ allowed: true })

    expect(evaluateTurnStopAuthority({
      eventType: 'perception',
      signalType: 'airi_command',
      sender: 'airi',
      masterUsername: undefined,
    })).toEqual({ allowed: true })

    expect(evaluateTurnStopAuthority({
      eventType: 'perception',
      signalType: 'saliency_high',
      sender: 'world',
      masterUsername: 'MasterUser',
    })).toEqual({ allowed: true })

    expect(evaluateTurnStopAuthority({
      eventType: 'system_alert',
      untrustedChatOrigin: true,
      originSender: 'Stranger',
      masterUsername: 'MasterUser',
    })).toEqual({ allowed: false, reason: 'untrusted_chat', sender: 'Stranger' })
  })
})
