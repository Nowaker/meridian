const POSITIVE_TTL_MS = 5 * 60_000
const NEAR_EXPIRY_MARGIN_MS = 15 * 60_000
const NEAR_EXPIRY_TTL_MS = 30_000
const EXPIRED_GRACE_MS = 5 * 60_000
const INITIAL_BACKOFF_MS = 5 * 60_000
const MAX_BACKOFF_MS = 60 * 60_000
const UNAVAILABLE = Object.freeze({ kind: "unavailable" as const })

export type MacosCredentialRead<T> =
  | { readonly kind: "available"; readonly value: T }
  | typeof UNAVAILABLE

type CacheState<T> =
  | { readonly kind: "empty" }
  | { readonly kind: "available"; readonly value: T; readonly expiresAt: number }
  | { readonly kind: "unavailable"; readonly delayMs: number; readonly retryAt: number; readonly lastGood?: T }

/** One instance per macOS service. Values must be structured-cloneable parsed data. */
export function createMacosCredentialCache<T>(options: {
  readonly read: () => Promise<MacosCredentialRead<T>>
  readonly now?: () => number
  /** Wall-clock epoch ms the value's access token expires, when it says. */
  readonly expiresAt?: (value: T) => number | undefined
  readonly wallNow?: () => number
}) {
  const now = options.now ?? (() => performance.now())
  const wallNow = options.wallNow ?? Date.now
  let state: CacheState<T> = { kind: "empty" }
  let inFlight: Promise<MacosCredentialRead<T>> | undefined
  let generation = 0

  function positiveTtl(value: T): number {
    const tokenExpiresAt = options.expiresAt?.(value)
    if (tokenExpiresAt === undefined) return POSITIVE_TTL_MS
    const wall = wallNow()
    const untilMargin = tokenExpiresAt - NEAR_EXPIRY_MARGIN_MS - wall
    if (untilMargin > 0) return Math.min(POSITIVE_TTL_MS, Math.max(NEAR_EXPIRY_TTL_MS, untilMargin))
    return wall < tokenExpiresAt + EXPIRED_GRACE_MS ? NEAR_EXPIRY_TTL_MS : POSITIVE_TTL_MS
  }

  function remember(value: T): T {
    const snapshot = structuredClone(value)
    state = { kind: "available", value: snapshot, expiresAt: now() + positiveTtl(snapshot) }
    return snapshot
  }

  /** A value whose access token is known and still unexpired, which a failed read does not make wrong. */
  function stillUsable(value: T | undefined): value is T {
    if (value === undefined) return false
    const tokenExpiresAt = options.expiresAt?.(value)
    return tokenExpiresAt !== undefined && tokenExpiresAt > wallNow()
  }

  function rememberUnavailable(): void {
    const time = now()
    if (state.kind === "unavailable" && time < state.retryAt) return
    const delayMs = state.kind === "unavailable"
      ? Math.min(state.delayMs * 2, MAX_BACKOFF_MS)
      : INITIAL_BACKOFF_MS
    const previous = state.kind === "available" ? state.value : state.kind === "unavailable" ? state.lastGood : undefined
    state = { kind: "unavailable", delayMs, retryAt: time + delayMs, ...(stillUsable(previous) ? { lastGood: previous } : {}) }
  }

  /** What an ordinary read answers when the Keychain could not be read: the last good value while its token lasts. */
  function fallback(authoritative: boolean): MacosCredentialRead<T> {
    const lastGood = state.kind === "unavailable" ? state.lastGood : undefined
    return !authoritative && stillUsable(lastGood) ? { kind: "available", value: structuredClone(lastGood) } : UNAVAILABLE
  }

  function load(started: number): Promise<MacosCredentialRead<T>> {
    return Promise.resolve()
      .then(() => started === generation ? options.read() : UNAVAILABLE)
      .catch(() => UNAVAILABLE)
      .then((result): MacosCredentialRead<T> => {
        if (started !== generation) return UNAVAILABLE
        if (result.kind === "available") return { kind: "available", value: remember(result.value) }

        rememberUnavailable()
        return UNAVAILABLE
      })
      .finally(() => {
        if (started === generation) inFlight = undefined
      })
  }

  async function read(authoritative: boolean, pastBackoff = false): Promise<MacosCredentialRead<T>> {
    const started = generation
    if (!inFlight) {
      const time = now()
      if (!pastBackoff && state.kind === "unavailable" && time < state.retryAt) return fallback(authoritative)
      if (state.kind === "available" && !authoritative && time < state.expiresAt) {
        return { kind: "available", value: structuredClone(state.value) }
      }
      inFlight = load(started)
    }
    const result = await inFlight
    if (started !== generation) return UNAVAILABLE
    return result.kind === "available" ? { kind: "available", value: structuredClone(result.value) } : fallback(authoritative)
  }

  function detachReads(): void {
    generation++
    inFlight = undefined
  }

  function invalidate(): void {
    detachReads()
    state = { kind: "empty" }
  }

  return {
    read: () => read(false),
    readAuthoritative: () => read(true),
    /** For a caller with its own bounded retry that cannot wait out the failure backoff. */
    readPastBackoff: () => read(true, true),
    markUnavailable(): void {
      detachReads()
      rememberUnavailable()
    },
    markWritten(value: T): void {
      invalidate()
      remember(value)
    },
    invalidate,
  }
}
