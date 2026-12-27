/**
 * Wait for `durationMs` unless `signal` aborts first.
 * Resolves immediately on abort without rejecting so cooperative loops can exit cleanly.
 *
 * @example
 * await sleepWithAbort(150, controller.signal)
 */
export function sleepWithAbort(durationMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted)
    return Promise.resolve()

  return new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const onAbort = () => {
      if (timer !== undefined)
        clearTimeout(timer)
      resolve()
    }

    timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, durationMs)

    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
