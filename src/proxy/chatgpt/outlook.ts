/**
 * Which ChatGPT seat a session works on, how long the seats can carry the work
 * at its present rate, and when one session's cache expires, all by the ledger
 * that places Claude sessions (sessionAdmission.ts).
 *
 * Pure: the caller passes readings, prices come from the credit rate card.
 * Costs are in units of one uncached GPT-6.2 Sol input token.
 */

import type { UsageStep } from "../../telemetry/types"
import { SessionAdmission, type AccountView, type AdmissionAccount, type AdmissionWindow, type Outlook, type Placement, type SessionOutlook, type TokenCounts } from "../sessionAdmission"
import { codexCreditRate, turnCredits, type CreditRate } from "./creditRates"
import type { SeatWindowsReading } from "./profiles"

const M = 1_000_000
const HOUR = 60 * 60_000
/** Credits per 1M uncached GPT-6.2 Sol input tokens. */
const UNIT_CREDITS = 50
/** An unpriced model counts as GPT-6.2 Sol, which does nearly all the work. */
const SOL: CreditRate = { input: 50, cachedInput: 2.5, output: 250 }
/** OpenAI keeps a cached prefix for at least this long after its last use. */
export const CHATGPT_CACHE_MS = 30 * 60_000
/** Work done elsewhere shows only between readings, so a pace needs this long. */
const PACE_MS = HOUR

/**
 * Units in one percent of a seat's window, measured on 2026-12-27 over 16
 * whole weeks and 13 five-hour windows of ten seats: 1x, 5x and 20x plans.
 * Between those sizes a straight line; only the 1x plan has five hours.
 */
export function seatUnitsPerPoint(window: AdmissionWindow, planWeight: number | null): number {
  const weight = planWeight ?? 5
  if (window === "five_hour") return 0.05 * M * weight
  if (weight <= 1) return 0.23 * M * weight
  return weight <= 5 ? 0.23 * M + (weight - 1) * 2.27 * M / 4 : 2.5 * M + (weight - 5) * 2.3 * M / 15
}

/** A seat's week against a 5x plan's, by what was measured: 9.6 for a 20x plan, 0.46 for 1x. Null while the plan is unknown. */
export function measuredSeatWeight(planWeight: number | null): number | null {
  return planWeight === null ? null : 5 * seatUnitsPerPoint("seven_day", planWeight) / seatUnitsPerPoint("seven_day", 5)
}

/** `tokens.input` is without the cached ones, as telemetry records them. */
export function chatGptUnits(model: string, tokens: TokenCounts, at: number): number {
  const priced = codexCreditRate(model, at)
  const credits = turnCredits({ uncachedInput: tokens.input, cachedInput: tokens.cacheRead, output: tokens.output }, priced.ok ? priced.rate : SOL)
  return credits * M / UNIT_CREDITS
}

/** A seat by its profile id. `limits` is what its usage reserve and the supervisor let work use now. */
export interface SeatReading extends AdmissionAccount {
  readonly reading: Pick<SeatWindowsReading, "windows" | "fetchedAt">
}

export interface ChatGptTurn {
  readonly account: string
  readonly sessionId: string | undefined
  readonly model: string
  readonly tokens: TokenCounts
  readonly at: number
  /** A keepalive beat: it spends, and the session's cache lives on. */
  readonly keepalive?: boolean
}

const keyOf = (sessionId: string | undefined): string | null => sessionId === undefined ? null : `chatgpt:${sessionId}`

export class ChatGptOutlook {
  private readonly ledger = new SessionAdmission({}, seatUnitsPerPoint)
  private watchedSince: number | undefined

  served({ account, sessionId, model, tokens, at, keepalive }: ChatGptTurn): void {
    this.ledger.observeStep({
      key: keyOf(sessionId), account, at, model, tokens, keepalive,
      units: chatGptUnits(model, tokens, at), cacheTtlMs: CHATGPT_CACHE_MS,
    })
  }

  /** Recorded answers, oldest first. `accountOf` gives a renamed seat its present name. */
  restore(steps: readonly UsageStep[], accountOf: (profileId: string) => string): void {
    for (const step of steps) {
      this.served({
        account: accountOf(step.profileId), sessionId: step.clientSessionId, model: step.model, at: step.timestamp, keepalive: step.keepalive,
        tokens: { input: step.inputTokens, output: step.outputTokens, cacheRead: step.cacheReadInputTokens, cacheWrite: step.cacheCreationInputTokens },
      })
    }
  }

  /** What is known of every seat, open or not: spent ones show what was used elsewhere too. */
  watch(seats: readonly SeatReading[]): void {
    for (const { id, planWeight, reading } of seats) {
      const { fetchedAt } = reading
      if (fetchedAt === null) continue
      for (const { type, utilization, resetsAt } of reading.windows) {
        if ((type !== "five_hour" && type !== "seven_day") || utilization === null) continue
        this.watchedSince = Math.min(this.watchedSince ?? fetchedAt, fetchedAt)
        this.ledger.observeReading({ account: id, window: type, utilization, resetsAt, at: fetchedAt, planWeight })
      }
    }
  }

  outlook(open: readonly SeatReading[], now: number): Outlook {
    if (this.watchedSince === undefined || now - this.watchedSince < PACE_MS) {
      return { hoursLeft: null, atLeast: false, unknownBecause: "not_measured_yet", unmeasured: [] }
    }
    return this.ledger.outlook(open, now)
  }

  /**
   * The seat for this turn, booked before it returns. A session stays while
   * its cache is warm and its seat is open; any other goes where there is most
   * room. OpenAI keeps most of a history when its session changes seat, so a
   * move is counted as a plain reload at most. `read` is asked for the open
   * seats only when they have to be compared.
   */
  place({ sessionId, model, size, now, open, picked, read }: {
    readonly sessionId: string | undefined
    readonly model: string
    /** The request in characters (`requestSize`). */
    readonly size: number
    readonly now: number
    /** Profile ids of the seats that may serve it. */
    readonly open: readonly string[]
    /** The one a person made active, which is offered sessions first. */
    readonly picked?: string
    readonly read: () => readonly SeatReading[]
  }): Placement | undefined {
    const request = {
      key: keyOf(sessionId), model, size, now, picked, byRoom: true, cacheTtlMs: CHATGPT_CACHE_MS,
      reloadWeight: chatGptUnits(model, { input: 1, output: 0, cacheRead: 0, cacheWrite: 0 }, now),
    }
    return this.ledger.settled({ ...request, accounts: open.map(id => ({ id })) })
      ?? this.ledger.place({ ...request, accounts: read().filter(({ id }) => open.includes(id)) })
  }

  view(seats: readonly SeatReading[], now: number): AccountView[] {
    return this.ledger.view(seats, now)
  }

  renameSeat(from: string, to: string): void {
    this.ledger.renameAccount(from, to)
  }

  session(sessionId: string): SessionOutlook | undefined {
    return this.ledger.sessionOutlook(sessionId)
  }
}
