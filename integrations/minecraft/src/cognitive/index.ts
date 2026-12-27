import type { MineflayerPlugin } from '../libs/mineflayer'
import type { CognitiveEngineOptions, MineflayerWithAgents } from './types'

import { config } from '../composables/config'
import { DebugService } from '../debug'
import { McpReplServer } from '../debug/mcp-repl-server'
import {
  ChatMessageHandler,
  isAuthorizedMasterUsername,
  parseAuthorizedChatControlCommand,
  parseCommand,
  sendBotChat,
} from '../libs/mineflayer'
import { createAgentContainer } from './container'

export function CognitiveEngine(options: CognitiveEngineOptions): MineflayerPlugin {
  let container: ReturnType<typeof createAgentContainer>
  let spawnHandler: (() => void) | null = null
  let chatListener: ((username: string, message: string) => void) | null = null
  let mcpReplServer: McpReplServer | null = null
  let started = false

  return {
    async created(bot) {
      // Create container and get required services
      container = createAgentContainer(options.airiClient)

      const { perceptionPipeline, brain, reflexManager, taskExecutor, airiBridge, minecraftContextService, eventBus, logger } = await container.resolve(
        'perceptionPipeline',
        'brain',
        'reflexManager',
        'taskExecutor',
        'airiBridge',
        'minecraftContextService',
        'eventBus',
        'logger',
      )
      const debugService = DebugService.getInstance()

      airiBridge.init()
      minecraftContextService.init()

      if (config.debug.mcp) {
        mcpReplServer = new McpReplServer(brain)
        mcpReplServer.start()
      }

      debugService.onCommand('request_repl_state', () => {
        debugService.emit('debug:repl_state', brain.getReplState())
      })

      debugService.onCommand('request_conversation', () => {
        brain.broadcastConversationState()
      })

      debugService.onCommand('execute_repl', async (command) => {
        if (command.type !== 'execute_repl')
          return

        const code = command.payload?.code
        if (typeof code !== 'string') {
          debugService.emit('debug:repl_result', {
            source: 'manual',
            code: '',
            logs: [],
            actions: [],
            error: 'Invalid REPL request: code must be a string',
            durationMs: 0,
            timestamp: Date.now(),
          })
          return
        }

        const result = await brain.executeDebugRepl(code)
        debugService.emit('debug:repl_result', result)
      })

      // Initialize task executor with mineflayer instance
      taskExecutor.setMineflayer(bot)
      await taskExecutor.initialize()

      // Type conversion
      const botWithAgents = bot as unknown as MineflayerWithAgents
      botWithAgents.reflexManager = reflexManager

      const startCognitive = async () => {
        if (started)
          return
        started = true

        // Initialize layers
        reflexManager.init(botWithAgents)
        brain.init(botWithAgents)

        // The container builds a service on its first resolve, so the rule engine starts here, before perception.
        await container.resolve('ruleEngine')

        // Initialize perception pipeline (raw events + detectors)
        perceptionPipeline.init(botWithAgents)

        // NOTICE: EventBus trace forwarding disabled - trace logs removed to reduce noise
        // All events from EventBus were being forwarded to DebugService as trace events,
        // causing thousands of 'raw:sighted:entity_moved' entries in the logs.
        // Conscious layer (LLM) events are still logged separately.

        // Set message handling via EventBus
        const chatHandler = new ChatMessageHandler(bot.username)
        chatListener = (username, message) => {
          if (chatHandler.isBotMessage(username)) {
            // The bot's own chat line — it must not react to its own messages.
            return
          }

          const controlCommand = parseAuthorizedChatControlCommand(username, message, config.bot.masterUsername)
          if (controlCommand) {
            const paused = brain.setPaused(controlCommand.kind === 'pause')
            sendBotChat(
              bot,
              `[debug] Cognitive engine ${paused ? 'paused' : 'resumed'} (by ${username}).`,
              { priority: 'urgent' },
            )
            return
          }

          const isMaster = isAuthorizedMasterUsername(username, config.bot.masterUsername)
          if (parseCommand(username, message).isCommand && isMaster) {
            // Authorized `#` commands are executed by Mineflayer's command chat handler.
            return
          }

          // Bridge chat directly into EventBus as external data so Reflex/Brain can inspect sender trust.
          eventBus.emit({
            type: 'signal:chat_message',
            payload: Object.freeze({
              type: 'chat_message',
              description: `Chat from ${username}: "${message}"`,
              sourceId: username,
              confidence: 1.0,
              timestamp: Date.now(),
              metadata: {
                username,
                message,
                isMaster,
                trust: isMaster ? 'master' : 'external',
              },
            }),
            source: {
              component: 'perception',
              id: 'chat',
            },
          })

          // Chat is handled via signal:chat_message only; no extra perception emission needed.
        }
        bot.bot.on('chat', chatListener)
      }

      if (bot.bot.entity) {
        await startCognitive()
      }
      else {
        spawnHandler = () => {
          void startCognitive().catch(error => logger.errorWithError('Failed to start the cognitive engine', error))
        }
        bot.bot.once('spawn', spawnHandler)
      }
    },

    async beforeCleanup(bot) {
      if (mcpReplServer) {
        mcpReplServer.stop()
        mcpReplServer = null
      }

      if (container) {
        const { minecraftContextService, airiBridge, brain, taskExecutor, perceptionPipeline, ruleEngine, reflexManager } = await container.resolve(
          'minecraftContextService',
          'airiBridge',
          'brain',
          'taskExecutor',
          'perceptionPipeline',
          'ruleEngine',
          'reflexManager',
        )
        minecraftContextService.destroy()
        airiBridge.destroy()
        brain.destroy()
        await taskExecutor.destroy()
        perceptionPipeline.destroy()
        ruleEngine.destroy()
        reflexManager.destroy()
      }

      if (spawnHandler) {
        bot.bot.off('spawn', spawnHandler)
        spawnHandler = null
      }
      if (chatListener) {
        bot.bot.off('chat', chatListener)
        chatListener = null
      }
      started = false
    },
  }
}
