/**
 * Space out the session GC sweeps that follow fork commits.
 *
 * A commit right after a sweep began does not sweep again at once: one sweep
 * follows when `spacingMs` has passed since that start, however many commits
 * arrived meanwhile. Retired transcripts become due one by one as their grace
 * ends, so a sweep after every commit found one or two and started a deletion
 * child for each; a spaced sweep finds a batch. Once stopped (the proxy is
 * draining), a commit sweeps at once again and no timer outlives the proxy.
 */
export interface SessionGcFollower {
  /** A sweep began now, whoever started it. */
  sweepStarted(): void
  /** A fork commit asks for a sweep. */
  follow(): void
  stop(): void
}

export function createSessionGcFollower(spacingMs: number, sweep: () => void): SessionGcFollower {
  let lastStartedAt = Number.NEGATIVE_INFINITY
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  return {
    sweepStarted() {
      lastStartedAt = Date.now()
    },
    follow() {
      if (timer) return
      const wait = lastStartedAt + spacingMs - Date.now()
      if (stopped || wait <= 0) {
        sweep()
        return
      }
      timer = setTimeout(() => {
        timer = undefined
        sweep()
      }, wait)
      timer.unref?.()
    },
    stop() {
      stopped = true
      if (timer) clearTimeout(timer)
      timer = undefined
    },
  }
}
