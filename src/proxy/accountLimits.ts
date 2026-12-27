/**
 * `routingAccountLimits`: where a supervisor will close an account, told ahead
 * so that sessions are not placed on one that is about to lose them. Advisory:
 * it opens no account, refuses no request, and the supervisor's exclusions stay
 * the only gate. See profiles-routing.spec.md, "Every session has a home
 * account".
 *
 * Pure leaf module: no I/O.
 */

export const ACCOUNT_LIMITS_CAPABILITY = "account-limits-v1"
/** A map older than this says nothing. */
export const ACCOUNT_LIMITS_MAX_AGE_MS = 15 * 60_000

export interface AccountLimit {
  /** Used share of the window, 0..1, at which the account closes. */
  readonly sevenDay?: number
  readonly fiveHour?: number
  /** When it closes whatever is used, epoch ms. */
  readonly closesAt?: number
  /** What is left of its week would be lost, so it is to be used up before others. */
  readonly useUpFirst?: boolean
}

export interface AccountLimitsMap {
  readonly version: 1
  /** When the usage behind the figures was read, epoch ms. */
  readonly observedAt: number
  readonly limits: Readonly<Record<string, AccountLimit>>
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isShare(value: unknown): boolean {
  return value === undefined || (typeof value === "number" && value >= 0 && value <= 1)
}

export function isTime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
}

function isAccountLimitsMap(value: unknown): value is AccountLimitsMap {
  return isObject(value) && value.version === 1 && isTime(value.observedAt) && isObject(value.limits)
    && Object.values(value.limits).every(limit => isObject(limit) && isShare(limit.sevenDay) && isShare(limit.fiveHour)
      && (limit.closesAt === undefined || isTime(limit.closesAt)) && (limit.useUpFirst === undefined || typeof limit.useUpFirst === "boolean"))
}

/** The map to keep, as it was written, or why it is ignored. It never fails the write that carries it. */
export function acceptAccountLimits(raw: unknown, held: unknown, now: number): { readonly map: AccountLimitsMap } | { readonly ignored: string } {
  if (!isAccountLimitsMap(raw)) return { ignored: "invalid" }
  if (raw.observedAt > now) return { ignored: "dated in the future" }
  if (isAccountLimitsMap(held) && raw.observedAt < held.observedAt) return { ignored: "older than the one held" }
  return { map: raw }
}

/** The limits that count now, or why none do. */
export function currentAccountLimits(held: unknown, now: number): { readonly limits: Readonly<Record<string, AccountLimit>>; readonly gap?: "missing" | "old" } {
  if (!isAccountLimitsMap(held)) return { limits: {}, gap: "missing" }
  return now - held.observedAt <= ACCOUNT_LIMITS_MAX_AGE_MS ? { limits: held.limits } : { limits: {}, gap: "old" }
}
