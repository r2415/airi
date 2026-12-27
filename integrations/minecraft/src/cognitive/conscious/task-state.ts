import type { Plan } from '../../libs/mineflayer/base-agent'

export type TaskStatus = 'idle' | 'planning' | 'executing' | 'responding' | 'cancelling'

export interface CancellationToken {
  readonly isCancelled: boolean
  readonly reason?: string
  cancel: (reason?: string) => void
  onCancelled: (callback: (reason?: string) => void) => void
}

export interface TaskContext {
  id: string
  goal: string
  status: TaskStatus
  startTime: number
  currentStep?: string
  plan?: Plan
  cancellationToken: CancellationToken
}

export function createCancellationToken(): CancellationToken {
  let isCancelled = false
  let cancelReason: string | undefined
  const callbacks: Array<(reason?: string) => void> = []

  return {
    get isCancelled() {
      return isCancelled
    },
    get reason() {
      return cancelReason
    },
    cancel(reason?: string) {
      if (isCancelled)
        return
      isCancelled = true
      cancelReason = reason ?? 'cancelled'
      callbacks.forEach(cb => cb(cancelReason))
    },
    onCancelled(callback: (reason?: string) => void) {
      if (isCancelled) {
        callback(cancelReason)
        return
      }
      callbacks.push(callback)
    },
  }
}
