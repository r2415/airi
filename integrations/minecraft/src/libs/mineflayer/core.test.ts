import { EventEmitter } from 'node:events'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { Mineflayer } from './core'

const createBotMock = vi.hoisted(() => vi.fn())

vi.mock('mineflayer', () => ({
  default: {
    createBot: createBotMock,
  },
}))

function createFakeBot() {
  const emitter = new EventEmitter()
  return Object.assign(emitter, {
    chat: vi.fn(),
    quit: vi.fn(),
    time: { timeOfDay: 1000 },
    game: { gameMode: 'survival' },
    health: 20,
    acceptResourcePack: vi.fn(),
    respawn: vi.fn(),
  })
}

describe('mineflayer command chat authorization', () => {
  beforeEach(() => {
    createBotMock.mockReset()
  })

  it('ignores # commands when masterUsername is unset (fail closed)', async () => {
    const fakeBot = createFakeBot()
    createBotMock.mockReturnValueOnce(fakeBot)
    const mineflayer = await Mineflayer.asyncBuild({
      botConfig: { host: 'localhost', port: 25565, username: 'AiriBot' },
    })
    const statusHandler = vi.fn()
    mineflayer.onCommand('status', statusHandler)

    fakeBot.emit('spawn')
    await new Promise(resolve => setImmediate(resolve))

    fakeBot.emit('chat', 'Alex', '#status')
    fakeBot.emit('chat', 'Alex', '#help')

    expect(statusHandler).not.toHaveBeenCalled()
    expect(fakeBot.chat).not.toHaveBeenCalled()

    await mineflayer.stop()
  })

  it('ignores # commands from non-master players and allows the verified master', async () => {
    const fakeBot = createFakeBot()
    createBotMock.mockReturnValueOnce(fakeBot)
    const mineflayer = await Mineflayer.asyncBuild({
      botConfig: { host: 'localhost', port: 25565, username: 'AiriBot' },
      masterUsername: 'MasterUser',
    })
    const statusHandler = vi.fn()
    mineflayer.onCommand('status', statusHandler)

    fakeBot.emit('spawn')
    await new Promise(resolve => setImmediate(resolve))

    fakeBot.emit('chat', 'Stranger', '#status')
    fakeBot.emit('chat', 'Stranger', '#help')
    expect(statusHandler).not.toHaveBeenCalled()
    expect(fakeBot.chat).not.toHaveBeenCalled()

    fakeBot.emit('chat', 'masteruser', '#status')
    expect(statusHandler).toHaveBeenCalledTimes(1)

    fakeBot.emit('chat', 'MasterUser', '#help')
    expect(fakeBot.chat).toHaveBeenCalledWith('Available commands: #status, #help')

    await mineflayer.stop()
  })
})
