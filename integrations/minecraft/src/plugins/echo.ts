import type { MineflayerPlugin } from '../libs/mineflayer/plugin'

import { sendBotChat } from '../libs/mineflayer/chat-sender'
import { ChatMessageHandler } from '../libs/mineflayer/message'
import { useLogger } from '../utils/logger'

export function Echo(): MineflayerPlugin {
  const logger = useLogger()

  return {
    spawned(mineflayer) {
      const onChatHandler = new ChatMessageHandler(mineflayer.username).handleChat((username, message) => {
        logger.withFields({ username, message }).log('Chat message received')
        sendBotChat(mineflayer, message)
      })

      this.beforeCleanup = () => {
        mineflayer.bot.removeListener('chat', onChatHandler)
      }

      mineflayer.bot.on('chat', onChatHandler)
    },
  }
}
