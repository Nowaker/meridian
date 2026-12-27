/**
 * Staying for a renewal: a session whose home account has used up its five
 * hours may wait for them to renew, instead of loading its whole history on
 * another account. See profiles-routing.spec.md, "A session may wait for its
 * account's renewal".
 *
 * Pure leaf module: no I/O, the caller passes the clock and what it knows.
 */

export const RENEWAL_WAIT_CAPABILITY = "renewal-wait-v1"
export const RENEWAL_WAIT_DEFAULT_MINUTES = 10
/** OpenCode repeats a refused request five times, at most five minutes apart, then ends the turn. */
export const RENEWAL_WAIT_MAX_MINUTES = 20
/** A shorter history is loaded elsewhere for less than the wait costs. */
export const RENEWAL_WAIT_MIN_TOKENS = 50_000

const MINUTE = 60_000
/** The cache has to outlive the renewal by this much. */
const CACHE_MARGIN_MS = 5 * MINUTE
/** Waiting sessions come back this long after the renewal, spread out. */
const RETURN_AFTER_MS = 10_000
const RETURN_SPREAD_MS = 20_000
/** A supervisor needs a while to see a renewal; until then its exclusion as spent is an old one. */
const EXCLUSION_LAGS_MS = 5 * MINUTE

/** Where a session lives, by what its last answer showed. */
export interface RestingPlace {
  readonly account: string
  readonly contextTokens: number
  /** When its prompt cache there expires. */
  readonly warmUntil: number
}

/** Why the session's home takes no work now. */
export interface ClosedHome {
  /** When the used-up five hours renew; null when they are not the reason. */
  readonly renewsAt: number | null
  /** Something else keeps it closed after that. */
  readonly closedBeyond: boolean
}

export interface RenewalWait {
  readonly account: string
  readonly renewsAt: number
  /** When the session was first told to wait. */
  readonly since: number
}

/** A setting, an environment value or a request field: whole minutes in range, else undefined. */
export function parseRenewalWaitMinutes(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= RENEWAL_WAIT_MAX_MINUTES ? value : undefined
}

export class RenewalWaits {
  private readonly waits = new Map<string, RenewalWait & { readonly released?: true }>()

  /** The wait for this session and when it should ask again, or undefined when it is to be placed as usual. */
  decide(key: string, home: RestingPlace, closed: ClosedHome, maxMinutes: number, now: number): (RenewalWait & { readonly retryAt: number; readonly started: boolean }) | undefined {
    this.prune(now)
    const { renewsAt } = closed
    if (renewsAt === null || renewsAt <= now || closed.closedBeyond || home.contextTokens < RENEWAL_WAIT_MIN_TOKENS) return undefined
    const known = this.waits.get(key)
    if (known?.account === home.account && known.released) return undefined
    // A renewal that keeps moving away is no reason to wait again.
    const since = known?.account === home.account ? known.since : now
    if (renewsAt - since > maxMinutes * MINUTE) return undefined
    if (renewsAt + CACHE_MARGIN_MS > home.warmUntil) return undefined
    const wait = { account: home.account, renewsAt, since }
    this.waits.set(key, wait)
    return { ...wait, retryAt: renewsAt + RETURN_AFTER_MS + spread(key), started: known?.account !== home.account }
  }

  /** The account this session waited for, shortly after its renewal. */
  renewed(key: string | null, now: number): string | undefined {
    const wait = key === null ? undefined : this.waits.get(key)
    return wait && now >= wait.renewsAt && now < wait.renewsAt + EXCLUSION_LAGS_MS ? wait.account : undefined
  }

  /** A person picked another account: whoever waits now may go there. Sessions that would wait later still do. */
  release(): void {
    for (const [key, wait] of this.waits) this.waits.set(key, { ...wait, released: true })
  }

  /** Ends it: the session was served. */
  served(key: string | null): void {
    if (key !== null) this.waits.delete(key)
  }

  view(now: number): (RenewalWait & { readonly key: string })[] {
    this.prune(now)
    return [...this.waits].filter(([, wait]) => wait.renewsAt > now && !wait.released)
      .map(([key, { account, renewsAt, since }]) => ({ key, account, renewsAt, since }))
  }

  private prune(now: number): void {
    for (const [key, wait] of this.waits) if (now >= wait.renewsAt + EXCLUSION_LAGS_MS) this.waits.delete(key)
  }
}

/** The same for every try of one session. */
function spread(key: string): number {
  let hash = 0
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) % RETURN_SPREAD_MS
  return hash
}
