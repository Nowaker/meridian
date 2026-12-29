/**
 * When an account served on pushed access has its usage read. Nothing polls
 * such an account, so a question about its room starts the read
 * (profiles-routing.spec.md, "An account signed in by a push answers too").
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

export class PushedUsageReads {
  private readonly startedAt = new Map<string, { readonly digest: string; readonly at: number }>()
  private readonly running = new Set<PushedUsageProvider>()

  constructor(private readonly failed: (key: string, error: unknown) => void) {}

  /**
   * One round per provider at a time, so neither waits on the other's
   * accounts. A round reads the due accounts one after another, the one
   * unread for longest first, until one says the round is done.
   */
  start(provider: PushedUsageProvider, reads: readonly PushedUsageRead[]): void {
    if (this.running.has(provider)) return
    const now = Date.now()
    const lastAt = (read: PushedUsageRead) => this.startedAt.get(read.key)?.at ?? Number.NEGATIVE_INFINITY
    const due = reads
      .filter(read => this.startedAt.get(read.key)?.digest !== read.digest || now - lastAt(read) >= READ_INTERVAL_MS)
      .sort((a, b) => lastAt(a) === lastAt(b) ? 0 : lastAt(a) - lastAt(b))
    if (due.length === 0) return
    this.running.add(provider)
    void this.round(due).finally(() => { this.running.delete(provider) })
  }

  private async round(due: readonly PushedUsageRead[]): Promise<void> {
    for (const { key, digest, run } of due) {
      this.startedAt.set(key, { digest, at: Date.now() })
      try {
        if (await run()) return
      } catch (error) {
        this.failed(key, error)
      }
    }
  }
}
