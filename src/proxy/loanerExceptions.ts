/**
 * `routingLoanerExceptions`: a loaner its supervisor keeps closed may take
 * ordinary work up to a share of its windows, because an unused full reset of
 * it would otherwise expire. Unlike `routingAccountLimits` this opens an
 * account, so it fails closed: a map lasts `LOANER_EXCEPTION_MAX_MS` at most
 * and has to be repeated, lives in memory only, and needs usage readings of our
 * own that show room. See profiles-routing.spec.md, "A loaner may be opened for
 * four minutes at a time".
 *
 * Pure leaf module: no I/O, the caller passes the clock.
 */

import { isObject, isTime } from "./accountLimits"
import type { WeeklyUsageReading } from "./routing"

export const LOANER_EXCEPTIONS_CAPABILITY = "loaner-exceptions-v1"
/** How long one map may hold after it was decided. */
export const LOANER_EXCEPTION_MAX_MS = 240_000
/** No exception reaches further into a loaner's windows than this. */
export const LOANER_EXCEPTION_MAX_SHARE = 0.9
/** An older reading proves no room. */
const READING_MAX_AGE_MS = 10 * 60_000

/** The supervisor's own loaner gates; any other reason it names for an exclusion stands. */
const LIFTABLE_REASONS: ReadonlySet<string> = new Set(["loaner-gate", "unmeasured-loaner", "unmeasured-loaner-cap"])

export interface LoanerExceptions {
  readonly version: 1
  /** When the supervisor decided it, epoch ms. */
  readonly observedAt: number
  /** At most `LOANER_EXCEPTION_MAX_MS` after `observedAt`. */
  readonly validUntil: number
  readonly profiles: Readonly<Record<string, LoanerException>>
}

/** The used share of each window, above 0 and at most 0.9, at which the account closes again. */
export interface LoanerException {
  readonly sevenDay: number
  /** Left out for an account without a five-hour window. */
  readonly fiveHour?: number
}

const isShare = (value: unknown): boolean => typeof value === "number" && value > 0 && value <= LOANER_EXCEPTION_MAX_SHARE

function isLoanerExceptions(value: unknown): value is LoanerExceptions {
  return isObject(value) && value.version === 1 && isTime(value.observedAt) && isTime(value.validUntil) && isObject(value.profiles)
    && Object.values(value.profiles).every(entry => isObject(entry) && isShare(entry.sevenDay)
      && (entry.fiveHour === undefined || isShare(entry.fiveHour)))
}

export class LoanerExceptionStore {
  private held: LoanerExceptions | undefined
  private newest = 0

  /** Why the map cannot be used, or undefined when `set` may take it. It never fails the write that carries it. */
  refuse(raw: unknown, now: number): string | undefined {
    if (raw === null) return undefined
    if (!isLoanerExceptions(raw)) return "invalid"
    if (raw.observedAt > now) return "dated in the future"
    if (raw.validUntil <= now) return "already over"
    if (raw.validUntil - raw.observedAt > LOANER_EXCEPTION_MAX_MS) return "valid for too long"
    return raw.observedAt < this.newest ? "older than one already seen" : undefined
  }

  /** Replaces the whole map; null ends it. Anything `refuse` names is left out. */
  set(raw: unknown, now: number): void {
    if (this.refuse(raw, now) !== undefined) return
    this.held = isLoanerExceptions(raw) ? raw : undefined
    if (this.held) this.newest = this.held.observedAt
  }

  current(now: number): LoanerExceptions | undefined {
    if (this.held && (now >= this.held.validUntil || now < this.held.observedAt)) this.held = undefined
    return this.held
  }

  /** The excluded accounts open now, each with the shares at which it closes again. */
  open(input: {
    readonly now: number
    readonly managed: readonly string[]
    readonly reasonOf: (id: string) => string | undefined
    readonly readings: (id: string, window: "five_hour" | "seven_day") => readonly WeeklyUsageReading[]
  }): ReadonlyMap<string, LoanerException> {
    const { now } = input
    const profiles = this.current(now)?.profiles
    const open = new Map<string, LoanerException>()
    if (!profiles) return open
    for (const id of input.managed) {
      if (!Object.hasOwn(profiles, id)) continue
      const reason = input.reasonOf(id)
      if (reason !== undefined && !LIFTABLE_REASONS.has(reason)) continue
      const exception = profiles[id]!
      const week = newestReading(input.readings(id, "seven_day"))
      if (!week || now - week.observedAt > READING_MAX_AGE_MS || typeof week.resetsAt !== "number" || week.resetsAt <= now) continue
      if (week.utilization >= exception.sevenDay) continue
      if (exception.fiveHour !== undefined) {
        const five = newestReading(input.readings(id, "five_hour"))
        if (!five) continue
        // A window that has ended leaves the next one whole.
        const ended = typeof five.resetsAt === "number" && five.resetsAt <= now
        if (!ended && (now - five.observedAt > READING_MAX_AGE_MS || five.utilization >= exception.fiveHour)) continue
      }
      open.set(id, exception)
    }
    return open
  }
}

function newestReading(readings: readonly WeeklyUsageReading[]): (WeeklyUsageReading & { readonly utilization: number }) | undefined {
  let newest: (WeeklyUsageReading & { readonly utilization: number }) | undefined
  for (const { utilization, resetsAt, observedAt } of readings) {
    if (typeof utilization === "number" && (!newest || observedAt > newest.observedAt)) newest = { utilization, resetsAt, observedAt }
  }
  return newest
}
