/**
 * When an account served on pushed access has its usage read. Nothing polls
 * such an account, so what needs its usage starts the read: a question about
 * its room (profiles-routing.spec.md, "An account signed in by a push answers
 * too") or a refused turn ("An instance with pushed seats proves capacity").
 */
export type PushedUsageProvider = "claude" | "chatgpt"

export interface PushedUsageRead {
  /** The account, unique across providers. */
  readonly key: string
  /** The bearer it is read with; a new one is due at once. */
  readonly digest: string
  /** Resolves true when the round needs no further account. */
  readonly run: () => Promise<boolean>
}

/** The instance that owns the login polls the same rate-limited endpoint. */
const READ_INTERVAL_MS = 2 * 60_000
const PARALLEL_READS = 4
/** How long a refused turn waits for the readings its proof lacks. */
export const REFUSAL_READ_WAIT_MS = 3_000

const access = ({ key, digest }: PushedUsageRead) => `${key}\u0000${digest}`

export class PushedUsageReads {
  /** Per account, its last read; infinite while that waits for a slot. */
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
   * whoever began it: two callers share the read of one access.
   */
  async readAll(reads: readonly PushedUsageRead[]): Promise<void> {
    await Promise.all(reads.map(read => this.running.get(access(read)) ??
      (this.due(read) ? this.track(read, Number.POSITIVE_INFINITY, () => this.inSlot(() => this.read(read))) : undefined)))
  }

  /** When the reading `readAll` would wait for starts, or started; undefined when the access was read too recently. */
  startOf(read: PushedUsageRead): number | undefined {
    if (this.running.has(access(read))) return this.startedAt.get(read.key)?.at
    return this.due(read) ? Date.now() : undefined
  }

  private due(read: PushedUsageRead): boolean {
    const last = this.startedAt.get(read.key)
    return last?.digest !== read.digest || Date.now() - last.at >= READ_INTERVAL_MS
  }

  private async round(due: readonly PushedUsageRead[]): Promise<void> {
    for (const read of due) {
      // A refused turn may have had it read since the round began.
      if (this.due(read) && await this.track(read, Date.now(), () => this.read(read))) return
    }
  }

  private track(read: PushedUsageRead, at: number, run: () => Promise<boolean>): Promise<boolean> {
    this.startedAt.set(read.key, { digest: read.digest, at })
    const done = run().finally(() => { this.running.delete(access(read)) })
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
