/**
 * When Meridian spends a ChatGPT seat's banked reset by itself.
 *
 * NOTE: agent-specific. Pure: no I/O, no clock of its own. The scheduler
 * (resetScheduler.ts) feeds it the seat's latest usage reading, the reset
 * ledger and the operator's decisions, and redeems what it says is due.
 *
 * A redeemed reset clears the seat's windows and starts its binding window
 * again: the seat renews a full window after the redemption, or after its
 * next request, not on its old date (measured 2026-12-01, chatgpt/SPEC.md).
 * So a reset is worth about the time the seat would otherwise sit spent.
 * A reset is spent as late as possible: as the seat runs out, which throws
 * away none of the window's quota, or just before the reset expires, when
 * that still gains. Only the binding window
 * counts (codex/windows.ts `codexBindingWindow`); a 5-hour window refills by
 * itself and never triggers. For the seat's soonest-expiring reset that may
 * still be tried (expiry E, binding window renewal R and length L, safety
 * margin M, renewal wait W = `renewalWaitHours`):
 *
 * - deadline: at E - M the reset is redeemed when that gains. Redeemed at t,
 *   it gives back the used share u of the binding window and moves the
 *   renewal out to t + L, so it goes ahead only when u > (L - (R - t)) / L:
 *   when the seat has used more of its window than the share of it that has
 *   passed. One that would break even or lose is left to expire, approved or
 *   not. With u or R unknown, or R before t (no reading covers t yet), it is
 *   redeemed at E - M as before;
 * - usage: once the binding window has at most `nearEmptyPoints` percentage
 *   points left, now or as projected from its pace, it is redeemed - when
 *   R >= E - M, or when R comes more than W after that moment. A seat that
 *   renews before the deadline and within W of running out gets its quota
 *   back for free soon, so the reset waits for the deadline instead. One
 *   that would sit spent for longer spends the reset as it runs out, rather
 *   than staying unusable until it renews and spending the reset at the
 *   deadline on a partly used window.
 *
 * Measured 2026-11-28 on ten live seats: ChatGPT reports a reset as
 * applicable (`applicable_available_count` > 0) only once the seat is limited
 * (`limit_reached`), and a seat Meridian stops sending work to at 100% may
 * never get there. So a due reset is tried regardless; a refusal does not
 * spend it, and it is tried again every RESET_RETRY_AFTER_REFUSAL_MS until it
 * expires.
 *
 * The plan is computed whether or not auto-redeem is on, so a supervisor can
 * see what would happen before it is turned on.
 */

import type { CodexResetCredit, CodexUsageWindow } from "../codex/types"
import { codexBindingWindow, isWindowNotStarted } from "../codex/windows"
import { isIntactRefusal, mayTryAutomatically, redemptionGain, RESET_RETRY_AFTER_REFUSAL_MS, resetCreditKey, type ResetAttempt, type ResetDecision } from "./resetRedeem"

export interface ResetAutoRedeemSettings {
  enabled: boolean
  /** Percentage points of the binding window left at which the usage trigger fires. */
  nearEmptyPoints: number
  /** How long before a reset expires the deadline trigger fires, in hours. */
  safetyMarginHours: number
  /** How long before a redeem a supervisor (Vibeterm) asks about it, in hours. Meridian only reports it. */
  askAheadHours: number
  /** How long a seat that renews before the deadline may sit spent waiting for its renewal, in hours, before the usage trigger fires. */
  renewalWaitHours: number
}

export type ResetTrigger = "deadline" | "usage" | "none"
export type ResetPlanDecision = "pending" | "approved" | "prevented"

export interface ResetPlanAttempt {
  trigger: ResetAttempt["trigger"]
  attemptedAt: number
  outcome: ResetAttempt["outcome"]
  error: string | null
}

export interface SeatResetPlan {
  seat: string
  available: number
  /** Whether ChatGPT listed the seat's resets; when false, `available` is 0 without saying that none is left. */
  listed: boolean
  /** The reset the next redemption spends, or null when none may be tried. */
  next: { creditKey: string; expiresAt: number | null } | null
  binding: { type: string; utilization: number | null; resetsAt: number | null } | null
  /** ChatGPT's own count of resets it would redeem right now. */
  applicable: number | null
  /** The trigger that fires next, or `none` when none will. */
  trigger: ResetTrigger
  /** True when `trigger` is due now. */
  due: boolean
  /** When the redemption happens: exact for the deadline, projected from the seat's pace for usage; null when unknown. */
  earliestRedeemAt: number | null
  /** The deadline of the next reset (E - M), or null when its expiry is unknown. */
  deadlineAt: number | null
  decision: ResetPlanDecision
  /** Until when a "don't redeem" decision holds this seat, or null. */
  heldUntil: number | null
  /** Why, in a sentence for a person. */
  reason: string
  lastAttempt: ResetPlanAttempt | null
}

export interface SeatResetInput {
  seat: string
  windows: readonly CodexUsageWindow[]
  credits: readonly CodexResetCredit[] | null
  applicable: number | null
  attempts: readonly ResetAttempt[]
  decisions: Readonly<Record<string, ResetDecision>>
  /** Per seat, until when a "don't redeem" decision holds it. */
  holds?: Readonly<Record<string, number>>
  settings: ResetAutoRedeemSettings
  now: number
}

const DECISION: Record<ResetDecision, ResetPlanDecision> = { approve: "approved", prevent: "prevented" }
const MINIMUM_PROJECTION_SAMPLE_MS = 30 * 60_000

/**
 * When the binding window reaches `threshold` used at the pace it has been
 * used since it started; null before enough time has elapsed, when nothing
 * is used yet, or when it renews first. An observed threshold is due now.
 */
function projectedEmpty(window: CodexUsageWindow, threshold: number, now: number): number | null {
  const u = window.utilization
  if (u === null || window.resetsAt === null || window.limitWindowSeconds === null) return null
  if (u >= threshold) return now
  const started = window.resetsAt - window.limitWindowSeconds * 1000
  const elapsed = now - started
  if (u <= 0 || elapsed < MINIMUM_PROJECTION_SAMPLE_MS) return null
  const at = now + (threshold - u) / (u / elapsed)
  return at < window.resetsAt ? at : null
}

const when = (ms: number) => new Date(ms).toISOString().replace(/:\d\d\.\d+Z$/, "Z")
const percent = (share: number) => `${Math.round(share * 100)}%`

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

/** A duration in the largest unit it spans at least twice: "5 days", "18 hours", "40 minutes". */
function span(ms: number): string {
  const unit = ms >= 2 * DAY_MS ? { ms: DAY_MS, name: "day" } : ms >= 2 * HOUR_MS ? { ms: HOUR_MS, name: "hour" } : { ms: MINUTE_MS, name: "minute" }
  const count = Math.max(1, Math.round(ms / unit.ms))
  return `${count} ${unit.name}${count === 1 ? "" : "s"}`
}

export function planSeatReset(input: SeatResetInput): SeatResetPlan {
  const { seat, settings, now } = input
  const window = codexBindingWindow(input.windows)
  const binding = window ? { type: window.type, utilization: window.utilization, resetsAt: isWindowNotStarted(window, now) ? null : window.resetsAt } : null
  const bySeat = input.attempts.filter(a => a.seat === seat)
  const credits = (input.credits ?? []).flatMap(c => c.id ? [{ creditKey: resetCreditKey(seat, c.id), expiresAt: c.expiresAt }] : [])
  const attemptsOf = (key: string) => bySeat.filter(a => a.creditKey === key)
  const decisionOf = (key: string): ResetPlanDecision => {
    const decided = input.decisions[key]
    return decided ? DECISION[decided] : "pending"
  }
  const candidates = credits.filter(c => (c.expiresAt === null || c.expiresAt > now) && input.decisions[c.creditKey] !== "prevent")
  // The credit to plan for: the soonest one a scheduled redemption may try
  // now, else the soonest one only waiting out a refusal's half hour.
  const next = candidates.find(c => mayTryAutomatically(attemptsOf(c.creditKey), now))
    ?? candidates.find(c => attemptsOf(c.creditKey).every(a => isIntactRefusal(a.outcome))) ?? null
  const last = next ? attemptsOf(next.creditKey).at(-1) : bySeat.at(-1)
  const heldUntil = (input.holds?.[seat] ?? 0) > now ? input.holds![seat]! : null
  const base = {
    seat, available: input.credits?.length ?? 0, listed: input.credits !== null, binding, applicable: input.applicable, heldUntil,
    lastAttempt: last ? { trigger: last.trigger, attemptedAt: last.attemptedAt, outcome: last.outcome, error: last.error } : null,
  }
  const none = (reason: string, nextCredit: SeatResetPlan["next"] = null): SeatResetPlan => ({
    ...base, next: nextCredit, trigger: "none", due: false, earliestRedeemAt: null, deadlineAt: null,
    decision: nextCredit ? decisionOf(nextCredit.creditKey) : "pending", reason,
  })

  if (input.credits === null) return none("ChatGPT did not list this seat's resets.")
  if (credits.length === 0) return none("This seat has no banked reset.")
  if (!next) return none("Every banked reset of this seat was prevented or already tried.")
  const nextCredit = { creditKey: next.creditKey, expiresAt: next.expiresAt }
  if (heldUntil !== null) {
    return none(`You said not to redeem a reset on this seat, so none of its resets is redeemed by itself until ${when(heldUntil)}, when its weekly window renews; one that expires before then is not used.`, nextCredit)
  }
  if (next.expiresAt === null) return none("The reset's expiry is unknown, so no deadline applies.", nextCredit)
  const expiresAt = next.expiresAt

  const deadlineAt = expiresAt - settings.safetyMarginHours * 3_600_000
  const threshold = 1 - settings.nearEmptyPoints / 100
  const refusedAt = last !== undefined && isIntactRefusal(last.outcome) ? last.attemptedAt : null
  const retryAt = refusedAt === null ? now : refusedAt + RESET_RETRY_AFTER_REFUSAL_MS
  if (retryAt >= expiresAt) return none(`ChatGPT refused the last try, and the reset expires ${when(expiresAt)}, before another.`, nextCredit)
  const retrying = refusedAt === null ? "" : ` The last try was refused or skipped; trying again from ${when(retryAt)}.`
  const plan = (trigger: ResetTrigger, at: number, reason: string): SeatResetPlan => {
    const earliest = Math.max(at, retryAt)
    return {
      ...base, next: nextCredit, trigger, due: earliest <= now, earliestRedeemAt: earliest, deadlineAt,
      decision: decisionOf(next.creditKey),
      reason: reason + (settings.enabled ? "" : " Auto-redeem is off on this instance, so it does not redeem this by itself."),
    }
  }
  const atDeadline = (reason: string): SeatResetPlan => {
    const t = Math.max(now, deadlineAt, retryAt)
    const judged = window ? redemptionGain(window, t) : null
    if (!window || judged === null || judged.gain > 0) return plan("deadline", deadlineAt, reason)
    const at = t <= now ? "now" : t === deadlineAt ? `at the deadline, ${when(t)},` : `at ${when(t)}`
    const unless = t <= now ? "" : ` unless the window is more than ${percent(judged.passed)} used by then`
    const outcome = judged.gain === 0 ? "breaking even" : "a net loss"
    return none(`Redeeming ${at} would give back ${percent(judged.used)} of the ${window.type} window and move its renewal ${span(judged.delay)} later, ${outcome}, so the reset is left to expire${unless}.`, nextCredit)
  }

  if (now >= deadlineAt) return atDeadline(`The reset expires ${when(expiresAt)}; its deadline has passed.${retrying}`)
  if (!window || window.resetsAt === null) return atDeadline("No binding window is known, so the reset waits for its deadline.")
  const renewsAt = window.resetsAt
  const used = `${Math.round((window.utilization ?? 0) * 100)}% used`
  const empty = projectedEmpty(window, threshold, now)
  if (renewsAt < deadlineAt) {
    if (empty === null) {
      return atDeadline(`The ${window.type} window renews ${when(renewsAt)}, before the reset's deadline, so the reset waits for its deadline.`)
    }
    const renewalWait = `${settings.renewalWaitHours} hour${settings.renewalWaitHours === 1 ? "" : "s"}`
    if (renewsAt - empty <= settings.renewalWaitHours * 3_600_000) {
      return atDeadline(empty <= now
        ? `The ${window.type} window is ${used} but renews ${when(renewsAt)}, within ${renewalWait} and before the reset's deadline, so the reset waits for its deadline.`
        : `At its pace the ${window.type} window runs out around ${when(empty)} but renews ${when(renewsAt)}, within ${renewalWait} of that and before the reset's deadline, so the reset waits for its deadline.`)
    }
    return empty <= now
      ? plan("usage", now, `The ${window.type} window is ${used} and renews only ${when(renewsAt)}, more than ${renewalWait} away.${retrying}`)
      : plan("usage", empty, `At its pace the ${window.type} window runs out around ${when(empty)} and renews only ${when(renewsAt)}, more than ${renewalWait} later.`)
  }
  if (empty !== null && empty <= now) {
    return plan("usage", now, `The ${window.type} window is ${used} and renews only ${when(renewsAt)}, after the reset's deadline.${retrying}`)
  }
  if (empty !== null && empty < deadlineAt) {
    return plan("usage", empty, `At its pace the ${window.type} window runs out around ${when(empty)}, before the reset's deadline.`)
  }
  return atDeadline(`No earlier usage trigger is projected for the ${window.type} window, so the reset waits for its deadline.`)
}
