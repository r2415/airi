import type { MineflayerPlugin } from '../libs/mineflayer/plugin'

import { sendBotChat } from '../libs/mineflayer/chat-sender'
import { useLogger } from '../utils/logger'

export function Status(): MineflayerPlugin {
  return {
    created(bot) {
      const logger = useLogger()
      logger.log('Loading status component')

      bot.onCommand('status', () => {
        logger.log('Status command received')
        const status = bot.status.toOneLiner()
        sendBotChat(bot, status)
      })
    },
  }
}
