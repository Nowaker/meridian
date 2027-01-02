/**
 * When an account served on pushed access has its usage read. Nothing polls
 * such an account, so what needs its usage starts the read: a question about
 * its room (profiles-routing.spec.md, "An account signed in by a push answers
 * too"), a refused turn ("An instance with pushed seats proves capacity") or
 * work that wants an account under a strict usage reserve, which has a Claude
 * account with a login of its own read here as well.
 */
export type PushedUsageProvider = "claude" | "chatgpt"

export interface PushedUsageRead {
  /** The account, unique across providers. */
  readonly key: string
  /** The bearer it is read with; a new one is due at once. */
  readonly digest: string
  /** The 429 that began the account's bench: what was read before cannot explain it. Only `readAll` heeds it. */
  readonly limitedAt?: number
  /** Whether the usage endpoint would turn the read away now. Only `readAll` heeds it. */
  readonly heldOff?: () => boolean
  /** Resolves true when the round needs no further account. */
  readonly run: () => Promise<boolean>
}

/** The instance that owns the login polls the same rate-limited endpoint. */
const READ_INTERVAL_MS = 2 * 60_000
const PARALLEL_READS = 4
/** How long a refused turn waits for the readings its proof lacks, and work for the one a strict usage reserve lacks. */
export const REFUSAL_READ_WAIT_MS = 3_000

const access = ({ key, digest }: PushedUsageRead) => `${key}\u0000${digest}`

export class PushedUsageReads {
  /** Per account, its last read; infinite while that is still to begin. */
  private readonly startedAt = new Map<string, { readonly digest: string; readonly at: number }>()
  private readonly rounds = new Set<PushedUsageProvider>()
  private readonly running = new Map<string, Promise<boolean>>()
  private readonly waiting: Array<() => void> = []
  private parallel = 0

  constructor(private readonly failed: (key: string, error: unknown) => void) {}

  /**
   * One round per provider at a time, so neither waits on the other's
   * accounts. A round reads the due accounts one after another, the one
   * unread for longest first, until one says the round is done.
   */
  start(provider: PushedUsageProvider, reads: readonly PushedUsageRead[]): void {
    if (this.rounds.has(provider)) return
    const lastAt = (read: PushedUsageRead) => this.startedAt.get(read.key)?.at ?? Number.NEGATIVE_INFINITY
    const due = reads.filter(read => this.due(read)).sort((a, b) => lastAt(a) === lastAt(b) ? 0 : lastAt(a) - lastAt(b))
    if (due.length === 0) return
    this.rounds.add(provider)
    void this.round(due).finally(() => { this.rounds.delete(provider) })
  }

  /**
   * Reads every due account, a few at once. Resolves when each is in,
   * whoever began it: two callers share the read of one access. An access
   * last read before its account's 429 is read once more ahead of its time.
   */
  async readAll(reads: readonly PushedUsageRead[]): Promise<void> {
    await Promise.all(reads.map(read => this.begins(read) ? this.queue(read) : this.running.get(access(read))))
  }

  /** When the reading `readAll` would wait for starts, or started; undefined when none would come. */
  startOf(read: PushedUsageRead): number | undefined {
    const running = this.running.has(access(read))
    if (this.begins(read)) return running ? Number.POSITIVE_INFINITY : Date.now()
    return running ? this.startedAt.get(read.key)?.at : undefined
  }

  /** Whether `readAll` begins a reading of its own rather than sharing one or having none. */
  private begins(read: PushedUsageRead): boolean {
    const last = this.startedAt.get(read.key)
    // The reading begun for a 429 is itself later than it, so there is one at most.
    const outdated = last?.digest === read.digest && last.at < (read.limitedAt ?? 0)
    return (outdated || (!this.running.has(access(read)) && this.due(read))) && !read.heldOff?.()
  }

  private due(read: PushedUsageRead): boolean {
    const last = this.startedAt.get(read.key)
    return last?.digest !== read.digest || Date.now() - last.at >= READ_INTERVAL_MS
  }

  private async round(due: readonly PushedUsageRead[]): Promise<void> {
    for (const read of due) {
      // A refused turn may have had it read since the round began.
      if (this.due(read) && await this.track(read, () => this.read(read))) return
    }
  }

  /** Reads once a slot is free, and after a running read of the same access. */
  private queue(read: PushedUsageRead): Promise<boolean> {
    const last = this.startedAt.get(read.key), earlier = this.running.get(access(read))
    const queued = { digest: read.digest, at: Number.POSITIVE_INFINITY }
    this.startedAt.set(read.key, queued)
    const begin = () => this.inSlot(async () => {
      // A newer access has taken its place.
      if (this.startedAt.get(read.key) !== queued) return false
      if (!read.heldOff?.()) return this.read(read)
      // The read before this one was refused: none begins, and none is used up.
      if (last) this.startedAt.set(read.key, last)
      else this.startedAt.delete(read.key)
      return false
    })
    return this.track(read, () => earlier ? earlier.then(begin) : begin())
  }

  private track(read: PushedUsageRead, run: () => Promise<boolean>): Promise<boolean> {
    const done = run().finally(() => { if (this.running.get(access(read)) === done) this.running.delete(access(read)) })
    this.running.set(access(read), done)
    return done
  }

  private async read({ key, digest, run }: PushedUsageRead): Promise<boolean> {
    this.startedAt.set(key, { digest, at: Date.now() })
    try {
      return await run()
    } catch (error) {
      this.failed(key, error)
      return false
    }
  }

  private async inSlot(run: () => Promise<boolean>): Promise<boolean> {
    if (this.parallel < PARALLEL_READS) this.parallel++
    else await new Promise<void>(resolve => this.waiting.push(resolve))
    try {
      return await run()
    } finally {
      const next = this.waiting.shift()
      if (next) next()
      else this.parallel--
    }
  }
}

/** Resolves once `work` has settled, `ms` have passed or `signal` aborts, whichever is first. */
export function settledWithin(work: Promise<unknown>, ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const end = () => {
      clearTimeout(timer)
      signal.removeEventListener("abort", end)
      resolve()
    }
    const timer = setTimeout(end, ms)
    signal.addEventListener("abort", end, { once: true })
    if (signal.aborted) end()
    void work.then(end, end)
  })
}
