/**
 * Session admission: which account a conversation lives on under
 * `active+priority`. See profiles-routing.spec.md, "Every session has a home
 * account".
 *
 * A prompt cache belongs to one account, so a conversation that changes
 * account writes its whole history again. This module gives each conversation
 * a home, keeps it there while the account serves it, and picks a new home
 * only at a moment when the history has to be written anyway, or when the home
 * is closed. The pick is a budget: what the move costs plus what the session
 * is expected to use must fit beside what the account's residents will use.
 *
 * Pure: no I/O, no clock of its own, no imports from `server.ts` or
 * `session/`. A decision and its booking are one synchronous step, so the next
 * decision already counts it, however many requests arrive together.
 *
 * Costs are in units of one uncached Opus input token.
 */

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const M = 1_000_000

export const UNIT_WEIGHTS = { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 2 } as const

export type AdmissionWindow = "five_hour" | "seven_day"
const WINDOWS: readonly AdmissionWindow[] = ["five_hour", "seven_day"]
const WINDOW_MS: Readonly<Record<AdmissionWindow, number>> = { five_hour: 5 * HOUR, seven_day: 7 * DAY }

export interface AdmissionTuning {
  /** A move may be at most this share of what the session costs on its new account. */
  readonly payoff: number
  /** How far ahead residents' use is reserved. */
  readonly horizonMs: number
  /** Share of a window kept free, for estimates that are off. */
  readonly margin: number
  /** A running session is pulled onto allowance about to be lost if it is expected to use this many times what loading its history there and back costs. */
  readonly pullPayoff: number
  /** One pull at a time: the next one waits this long. */
  readonly pullEveryMs: number
  /** How much of the work that has lately come by itself is expected to go on coming. */
  readonly pullArrivals: number
}

export const ADMISSION_TUNING: AdmissionTuning = { payoff: 0.3, horizonMs: 5 * HOUR, margin: 0.03, pullPayoff: 2, pullEveryMs: 3 * MINUTE, pullArrivals: 0.5 }

/** How old a usage reading may be and still prove room. */
export const READING_PROVES_ROOM_MS = 15 * MINUTE
export const SPEND_HISTORY_MS = DAY
const LEDGER_MAX = 5000
const FORGET_AFTER_MS = 2 * DAY
/** A booked move whose first answer never arrived stops counting. */
const BOOKING_MS = 30 * MINUTE
/** Below this a request is no conversation yet, and shrinking says nothing. */
const COMPACTION_MIN_TOKENS = 50_000
const COMPACTED_SHARE = 0.45
/** Without a measured size of the previous request the estimate is rough. */
const COMPACTED_SHARE_ROUGH = 0.3
const CHARS_PER_TOKEN = 3.5

export interface TokenCounts {
  readonly input: number
  readonly output: number
  readonly cacheRead: number
  readonly cacheWrite: number
}

/** `modelWeight` is the model's list price relative to Opus. */
export function unitsOf(tokens: TokenCounts, modelWeight = 1): number {
  return modelWeight * (tokens.input * UNIT_WEIGHTS.input + tokens.output * UNIT_WEIGHTS.output
    + tokens.cacheRead * UNIT_WEIGHTS.cacheRead + tokens.cacheWrite * UNIT_WEIGHTS.cacheWrite)
}

/** One answered request. */
export interface AdmissionStep {
  /** Null for a request of no identifiable conversation: it only spends. */
  readonly key: string | null
  readonly account: string
  readonly at: number
  readonly tokens: TokenCounts
  /** What it cost, where another price table than Claude's applies. */
  readonly units?: number
  readonly modelWeight?: number
  readonly model?: string
  /** Characters of the request (`requestSize`), when known. */
  readonly size?: number
  readonly cacheTtlMs?: number
  /** A side call or a one-off elsewhere: it spends, and says nothing about the conversation. */
  readonly spendOnly?: boolean
  /** A keepalive beat: the conversation's cache lives on, and nothing else about it changes. */
  readonly keepalive?: boolean
  readonly sharedKey?: boolean
}

export interface AdmissionReading {
  readonly account: string
  readonly window: AdmissionWindow
  /** Used share, 0..1. */
  readonly utilization: number
  readonly resetsAt: number | null
  readonly at: number
  /** The account's plan size, which says what the points are worth. */
  readonly planWeight?: number | null
}

export interface AdmissionAccount {
  readonly id: string
  /** Plan size relative to Pro (planAllowance.ts); null when unknown. */
  readonly planWeight: number | null
  /** Where this account stops taking work, as a share of the window; absent means all of it. */
  readonly limits?: Readonly<Partial<Record<AdmissionWindow, number>>>
  /** When it stops taking work whatever is used. */
  readonly closesAt?: number
  /** What is left of its week will be lost: a reload due anyway is best paid from it, and no margin is kept. */
  readonly useUpFirst?: boolean
}

export interface AdmissionRequest<Account extends { readonly id: string } = AdmissionAccount> {
  readonly key: string | null
  readonly now: number
  /** The accounts that may serve this request, best first. */
  readonly accounts: readonly Account[]
  /** Size of the request in characters (`requestSize`). */
  readonly size: number
  readonly model?: string
  readonly modelWeight?: number
  readonly cacheTtlMs?: number
  /** Everything goes here while it may serve. */
  readonly forced?: string
  /** A side call of `key`'s conversation, which reads that conversation's cache. It never moves it. */
  readonly sideCall?: boolean
  /** Several conversations may carry this key, so a smaller request proves no compaction. */
  readonly sharedKey?: boolean
  /** The conversation another agent of the same client session belongs to. */
  readonly besideKey?: string
  /** The home known from the stored route or session mapping when this ledger has none. */
  readonly knownHome?: string
}

export type PlacementMoment = "resident" | "new" | "compacted" | "cold" | "closed"
export type PlacementChoice = "home" | "fits" | "most_room" | "forced" | "beside" | "pulled"

export interface Placement {
  readonly account: string
  readonly from: string | undefined
  readonly moment: PlacementMoment
  readonly choice: PlacementChoice
  /** Tokens a new account has to write. */
  readonly context: number
  /** Units the move costs, and units expected after it. */
  readonly moveCost: number
  readonly expectedUse: number
  /** Uncommitted units of the chosen account before this placement; null when nothing limits it. */
  readonly room: number | null
  readonly passedOver: readonly { readonly account: string; readonly why: "no_room" | "reload_too_large" | "unproven" }[]
}

interface Served { readonly account: string; readonly context: number; readonly at: number; readonly warmUntil: number }

interface Session {
  home: string
  /** Tokens of the conversation as last counted, or as estimated for a request under way. */
  context: number
  /** Characters of the request `context` belongs to; undefined after a restart. */
  size: number | undefined
  model: string | undefined
  modelWeight: number
  /** Units an hour at Opus prices: a decaying average, without rewritten history. */
  rate: number | undefined
  firstAt: number
  lastAt: number
  warmUntil: number
  served: Served | undefined
  compactions: number
  compactsAt: number
  compactsTo: number
  booking: { readonly units: number; readonly at: number } | undefined
  /** It was pulled onto an account and is not pulled again before that account's window ends. */
  pulledUntil?: number
}

interface Spend {
  readonly at: number
  readonly units: number
  /** Of it, history written again because the conversation changed account while its cache was warm. */
  readonly moved: number
  /** Of it, history written again because the cache had expired. */
  readonly cold: number
  /** Cache writes of the first step after any change of account, warm or not. */
  readonly firstStep: number
  readonly change: boolean
}
interface Reading { readonly utilization: number; readonly resetsAt: number | null; readonly at: number }
interface AccountState {
  readonly spends: Spend[]
  readonly readings: Partial<Record<AdmissionWindow, Reading>>
  /** The reading the next lesson starts from. */
  readonly anchors: Partial<Record<AdmissionWindow, Reading>>
  /** Units an hour that did not come through here: the owner, other machines. */
  readonly foreign: Partial<Record<AdmissionWindow, number>>
  /** Hours `foreign` has been averaged over; it starts from nothing and is too low until then. */
  readonly watched: Partial<Record<AdmissionWindow, number>>
}

/** Units in one percent of a window by plan, measured on 2026-12-26 for 6.25x and 20x. */
export function defaultUnitsPerPoint(window: AdmissionWindow, planWeight: number | null): number {
  const weight = planWeight ?? 5
  if (window === "five_hour") return 0.8 * M * weight / 6.25
  return weight <= 6.25 ? 7.4 * M * weight / 6.25 : 7.4 * M + (weight - 6.25) * 9.6 * M / 13.75
}

/** How much of a steady pace an average over about five hours shows after `hours`. */
const seenShare = (hours: number): number => 1 - Math.exp(-hours / 5)

/** Rise of a window, in points, worth learning from: readings are whole percents. */
const LEARN_POINTS: Readonly<Record<AdmissionWindow, number>> = { five_hour: 5, seven_day: 2 }
const LEARN_SAMPLES = 40
const LEARN_MIN_SAMPLES = 3

export interface UseEstimate {
  /** Units an hour at Opus prices; undefined before the second step. */
  readonly rate: number | undefined
  readonly ageMs: number
  readonly idleMs: number
  readonly compactions: number
}

/**
 * Units a session is expected to use in the next `ms`. Fitted on 48 h of a
 * fleet's traffic (411 sessions): use returns to a steady pace that is higher
 * for sessions with several compactions behind them, the recent pace matters
 * for a few hours, and an idle session is ever less likely to go on.
 */
export function expectedUse(session: UseEstimate, ms: number): number {
  const hours = Math.max(0, ms) / HOUR
  const going = 1 / (1 + Math.max(0, session.idleMs) / HOUR / 0.8)
  if (session.rate === undefined || session.ageMs < HOUR) {
    return going * M * (0.55 * hours + 1.4 * (1 - Math.exp(-hours)))
  }
  const steady = 1.2 * M * (1 + 0.2 * Math.min(session.compactions, 4))
  return going * Math.max(0, steady * hours + 2.5 * (1 - Math.exp(-hours / 3.5)) * (session.rate - steady))
}

/** Characters a request brings, thinking left out: grows with the conversation and is cheap to count. */
export function requestSize(body: { readonly system?: unknown; readonly tools?: unknown; readonly messages?: unknown }): number {
  return sizeOf(body.system) + sizeOf(body.tools) + sizeOf(body.messages)
}

function sizeOf(value: unknown): number {
  if (typeof value === "string") return value.length
  if (Array.isArray(value)) {
    let total = 0
    for (const item of value) total += sizeOf(item)
    return total
  }
  if (!value || typeof value !== "object") return 0
  const type: unknown = Reflect.get(value, "type")
  if (type === "image" || type === "document" || type === "file") return 1600 * CHARS_PER_TOKEN
  if (type === "thinking" || type === "redacted_thinking") return 0
  let total = 0
  for (const [key, item] of Object.entries(value)) total += key.length + sizeOf(item)
  return total
}

interface Room {
  /** Units nobody has claimed; Infinity where nothing limits the account. */
  readonly free: number
  readonly proven: boolean
  readonly windows: readonly WindowRoom[]
}

export interface WindowRoom {
  readonly window: AdmissionWindow
  readonly capacity: number
  readonly used: number
  readonly committed: number
  readonly free: number
  readonly proven: boolean
  readonly endsAt: number
  readonly unitsPerPoint: number
}

export interface AccountSpend {
  readonly units: number
  /** History written again because of a change of account with a warm cache. */
  readonly movedUnits: number
  /** History written again because the cache had expired. */
  readonly coldUnits: number
  /** Cache writes of every first step after a change of account. */
  readonly firstStepUnits: number
  readonly changes: number
}

export interface ResidentView {
  readonly key: string
  readonly model: string | undefined
  readonly context: number
  readonly ratePerHour: number | null
  readonly lastAt: number
  readonly warmUntil: number
  readonly firstAt: number
  readonly compactions: number
  readonly compactsAt: number | null
  readonly compactsTo: number | null
  /** Units reserved for it within the horizon. */
  readonly committed: number
}

export interface AccountView {
  readonly account: string
  readonly residents: readonly ResidentView[]
  readonly free: number | null
  readonly proven: boolean
  readonly windows: readonly WindowRoom[]
  readonly last24h: AccountSpend
}

/** How long the accounts can carry on, for a client that may send work elsewhere. */
export interface Outlook {
  /** Null when unknown; 0 when no account has room. */
  readonly hoursLeft: number | null
  /** The count stopped at `OUTLOOK_MAX_HOURS`. */
  readonly atLeast: boolean
  readonly unknownBecause?: "no_reading" | "not_measured_yet"
  /** Accounts without a recent reading, counted as empty. */
  readonly unmeasured: readonly string[]
}

export interface SessionOutlook {
  readonly account: string
  /** Its last turn. */
  readonly at: number
  readonly warmUntil: number
  readonly contextTokens: number
}

export const OUTLOOK_MAX_HOURS = 24
const OUTLOOK_STEP_MS = 10 * MINUTE
/** The present rate is an average over this long, so a burst is no pace. */
const OUTLOOK_RATE_MS = 2 * HOUR

export class SessionAdmission {
  /** Least recently used first. */
  private readonly sessions = new Map<string, Session>()
  private readonly accounts = new Map<string, AccountState>()
  /** Units per point by window and plan, from own traffic between two readings. */
  private readonly learned = new Map<string, number[]>()
  private readonly plans = new Map<string, number | null>()
  private readonly tuning: AdmissionTuning
  private pulledAt = Number.NEGATIVE_INFINITY
  /** What new, compacted and cold sessions brought to their accounts lately, and since when that is counted. */
  private readonly arrivals: { readonly at: number; readonly units: number }[] = []
  private arrivalsSince: number | undefined

  constructor(tuning: Partial<AdmissionTuning> = {}, private readonly measuredUnitsPerPoint = defaultUnitsPerPoint) {
    this.tuning = { ...ADMISSION_TUNING, ...tuning }
  }

  homeOf(key: string): string | undefined {
    return this.sessions.get(key)?.home
  }

  /** An answered request, live or read back from telemetry after a restart. */
  observeStep(step: AdmissionStep): void {
    const weight = step.modelWeight ?? 1
    const units = step.units ?? unitsOf(step.tokens, weight)
    const context = step.tokens.input + step.tokens.cacheRead + step.tokens.cacheWrite
    let known = step.key === null || step.spendOnly || step.keepalive || context === 0 ? undefined : this.sessions.get(step.key)
    const shrunk = known?.served !== undefined && known.served.context > COMPACTION_MIN_TOKENS
      && context < known.served.context * COMPACTED_SHARE
    // A small request on another model, or under a key several conversations
    // share, is something beside the conversation. A conversation that really
    // compacted and changed model shows it with its next request.
    const besides = known !== undefined && shrunk && (step.sharedKey === true || !sameModel(known.model, step.model))
    if (known && besides) {
      if (!step.sharedKey) known.model = step.model
      known = undefined
    }
    const last = known?.served
    const change = last !== undefined && last.account !== step.account
    const compacted = last !== undefined && shrunk
    const rewritten = last === undefined || compacted ? 0
      : weight * UNIT_WEIGHTS.cacheWrite * Math.min(step.tokens.cacheWrite, last.context)
    const expired = last !== undefined && step.at > last.warmUntil
    const moved = change && !expired ? rewritten : 0
    const cold = expired ? rewritten : 0
    addSpend(this.account(step.account).spends, {
      at: step.at, units, moved, cold, change,
      firstStep: change ? weight * UNIT_WEIGHTS.cacheWrite * step.tokens.cacheWrite : 0,
    })
    if (step.key === null || step.spendOnly || context === 0 || besides) return

    const ttl = step.cacheTtlMs ?? HOUR
    if (step.keepalive) {
      const kept = this.sessions.get(step.key)
      if (!kept?.served || kept.served.account !== step.account) return
      kept.served = { ...kept.served, warmUntil: Math.max(kept.served.warmUntil, step.at + ttl) }
      if (kept.home === step.account) kept.warmUntil = Math.max(kept.warmUntil, step.at + ttl)
      return
    }
    const session: Session = known ?? {
      home: step.account, context, size: undefined, model: undefined, modelWeight: weight, rate: undefined,
      firstAt: step.at, lastAt: step.at, warmUntil: 0, served: undefined, compactions: 0, compactsAt: 0, compactsTo: 0, booking: undefined,
    }
    if (last) {
      const hours = Math.max((step.at - last.at) / HOUR, 1 / 120)
      const share = Math.min(1, hours / 0.5)
      const own = (units - (moved + cold) * (1 - UNIT_WEIGHTS.cacheRead / UNIT_WEIGHTS.cacheWrite)) / weight
      const pace = Math.min(own / hours, 20 * M)
      session.rate = session.rate === undefined ? pace : session.rate * (1 - share) + pace * share
    }
    if (compacted) {
      session.compactions++
      session.compactsAt = last.context
      session.compactsTo = context
    }
    // An answer from the old account that arrives after the move was booked
    // does not undo the move.
    const overtaken = session.booking !== undefined && session.home !== step.account && step.at - session.booking.at < BOOKING_MS
    if (!overtaken) {
      session.home = step.account
      session.booking = undefined
      session.context = context
      session.size = step.size
      session.warmUntil = step.at + ttl
      session.served = { account: step.account, context, at: step.at, warmUntil: step.at + ttl }
    }
    session.model = step.model ?? session.model
    session.modelWeight = weight
    session.lastAt = Math.max(session.lastAt, step.at)
    this.touch(step.key, session)
  }

  observeReading(reading: AdmissionReading): void {
    if (!Number.isFinite(reading.utilization)) return
    const { window } = reading
    if (reading.planWeight !== undefined) this.plans.set(reading.account, reading.planWeight)
    const account = this.account(reading.account)
    const current = account.readings[window]
    if (current && reading.at <= current.at) return
    const next: Reading = { utilization: reading.utilization, resetsAt: reading.resetsAt, at: reading.at }
    account.readings[window] = next
    const anchor = account.anchors[window]
    if (!anchor || anchor.utilization > next.utilization || !sameWindow(anchor, next)) {
      account.anchors[window] = next
      return
    }
    const points = (next.utilization - anchor.utilization) * 100
    const hours = (next.at - anchor.at) / HOUR
    if (points < LEARN_POINTS[window] && hours < 1) return
    const own = spentSince(account.spends, anchor.at, next.at)
    const plan = this.plans.get(reading.account) ?? null
    if (points >= LEARN_POINTS[window] && own > 0) {
      const samples = this.learned.get(`${window}|${plan}`) ?? []
      samples.push(own / points)
      if (samples.length > LEARN_SAMPLES) samples.shift()
      this.learned.set(`${window}|${plan}`, samples)
    }
    // An average over about five hours: a jump between two readings close
    // together is no pace to go on with.
    const foreign = Math.max(0, points * this.unitsPerPoint(window, plan) - own) / hours
    const weight = seenShare(hours)
    account.watched[window] = (account.watched[window] ?? 0) + hours
    account.foreign[window] = (account.foreign[window] ?? 0) * (1 - weight) + foreign * weight
    account.anchors[window] = next
  }

  /**
   * Units in one percent of a window. Use from elsewhere can only make a
   * sample too small, so a high quantile over accounts of one plan is taken,
   * within a factor of two of the measured default.
   */
  unitsPerPoint(window: AdmissionWindow, planWeight: number | null): number {
    const base = this.measuredUnitsPerPoint(window, planWeight)
    const samples = this.learned.get(`${window}|${planWeight}`)
    if (!samples || samples.length < LEARN_MIN_SAMPLES) return base
    const sorted = [...samples].sort((a, b) => a - b)
    return Math.min(base * 2, Math.max(base / 2, sorted[Math.floor((sorted.length - 1) * 0.8)]!))
  }

  /**
   * Moves a busy conversation with a warm cache onto an account whose week is
   * about to be lost. Placement alone fills such an account with new,
   * compacted and cold sessions, and a quiet hour has hardly any. Loading the
   * history is paid there and the way back at home, so only a conversation
   * that will use a multiple of both goes, one at a time, and only into
   * proven room that nothing else is going to fill. Undefined when it stays;
   * `accountsOf` is asked only when it might go.
   */
  pull(request: AdmissionRequest<{ readonly id: string }>, accountsOf: () => readonly AdmissionAccount[]): Placement | undefined {
    const { now } = request
    this.arrivalsSince ??= now
    if (request.forced !== undefined || request.sharedKey || request.sideCall || now - this.pulledAt < this.tuning.pullEveryMs) return undefined
    const { session, moment, moveCost, use, result } = this.look(request)
    if (moment !== "resident" || !session?.served || session.served.account !== session.home || session.rate === undefined || now < (session.pulledUntil ?? 0)) return undefined
    const arriving = this.arrivingPerHour(now)
    if (arriving === undefined) return undefined
    const accounts = accountsOf()
    if (accounts.find(account => account.id === session.home)?.useUpFirst) return undefined
    const residents = this.residentsByAccount()
    for (const account of accounts) {
      if (!account.useUpFirst) continue
      const room = this.room(account, now, residents.get(account.id) ?? [], request.key)
      const until = Math.min(now + this.tuning.horizonMs, account.closesAt ?? Number.POSITIVE_INFINITY)
      const expected = use(until)
      if (!room.proven || expected < this.tuning.pullPayoff * 2 * moveCost || room.windows.some(w => {
        const end = Math.min(until, w.endsAt)
        return w.free - this.tuning.pullArrivals * arriving * (end - now) / HOUR < moveCost + use(end)
      })) continue
      this.pulledAt = now
      session.pulledUntil = room.windows[0]!.endsAt
      return result(account.id, "pulled", room)
    }
    return undefined
  }

  /** Units an hour that sessions bring which have to be placed anyway; undefined until an hour has been counted. */
  private arrivingPerHour(now: number): number | undefined {
    if (this.arrivalsSince === undefined || now - this.arrivalsSince < HOUR) return undefined
    while (this.arrivals.length > 0 && this.arrivals[0]!.at < now - HOUR) this.arrivals.shift()
    return this.arrivals.reduce((sum, { units }) => sum + units, 0)
  }

  /**
   * The placement of a request whose account is settled without looking at
   * room: a session that stays, a force, an agent beside its parent. Undefined
   * means `place` has to compare accounts. Booked like `place`.
   */
  settled(request: AdmissionRequest<{ readonly id: string }>): Placement | undefined {
    const { session, moment, context, open, result } = this.look(request)
    if (request.forced !== undefined && open.has(request.forced)) return result(request.forced, "forced", undefined)
    if (session && moment === "resident") return result(session.home, "home", undefined)
    const beside = !session && request.besideKey !== undefined ? this.sessions.get(request.besideKey) : undefined
    return beside && open.has(beside.home) && request.now <= beside.warmUntil && context >= beside.context / 2
      ? result(beside.home, "beside", undefined) : undefined
  }

  /** Where a running conversation lives with a cache worth keeping: not for a side call, a shared key, a move under way or a history just compacted. */
  restingPlace(request: Pick<AdmissionRequest, "key" | "size" | "model" | "sideCall" | "sharedKey">): { account: string; contextTokens: number; warmUntil: number } | undefined {
    const session = request.key === null || request.sideCall || request.sharedKey ? undefined : this.sessions.get(request.key)
    if (!session?.served || session.served.account !== session.home) return undefined
    const context = estimateContext(session, request.size)
    if (sameModel(session.model, request.model) && hasCompacted(session, context)) return undefined
    return { account: session.home, contextTokens: context, warmUntil: session.served.warmUntil }
  }

  private look(request: AdmissionRequest<{ readonly id: string }>) {
    const { now, accounts } = request
    const open = new Set(accounts.map(account => account.id))
    const weight = request.modelWeight ?? 1
    const ttl = request.cacheTtlMs ?? HOUR
    let session = request.key === null ? undefined : this.sessions.get(request.key)
    if (!session && !request.sideCall && request.key !== null && request.knownHome !== undefined) {
      session = {
        home: request.knownHome, context: Math.round(request.size / CHARS_PER_TOKEN), size: request.size, model: undefined, modelWeight: weight,
        rate: undefined, firstAt: now, lastAt: now, warmUntil: now + ttl, served: undefined,
        compactions: 0, compactsAt: 0, compactsTo: 0, booking: undefined,
      }
      this.touch(request.key, session)
    }
    const context = request.sideCall ? Math.round(request.size / CHARS_PER_TOKEN) : estimateContext(session, request.size)
    const moment: PlacementMoment = !session ? "new"
      : !open.has(session.home) ? "closed"
        : request.sideCall ? "resident"
          : !request.sharedKey && sameModel(session.model, request.model) && hasCompacted(session, context) ? "compacted"
            : now > session.warmUntil ? "cold" : "resident"
    const from = session?.served?.account ?? session?.home
    const moveCost = weight * UNIT_WEIGHTS.cacheWrite * context
    const estimate: UseEstimate = {
      rate: session?.rate, ageMs: session ? now - session.firstAt : 0, idleMs: 0, compactions: session?.compactions ?? 0,
    }
    const use = (until: number) => weight * expectedUse(estimate, until - now)
    const result = (account: string, choice: PlacementChoice, room: Room | undefined, passedOver: Placement["passedOver"] = []): Placement => {
      if (request.key !== null && !request.sideCall) {
        this.book(request, session, account, account === session?.home && moment === "resident" ? undefined : moveCost, context, weight, ttl)
      }
      return {
        account, from, moment, choice, context, moveCost: account === session?.home && moment === "resident" ? 0 : moveCost,
        expectedUse: use(now + this.tuning.horizonMs), room: room && Number.isFinite(room.free) ? room.free : null, passedOver,
      }
    }
    return { session, moment, context, moveCost, open, use, result }
  }

  /**
   * The account for this request, booked before it returns. Undefined only
   * without accounts. After a refusal the caller asks again without the
   * account that refused, and the booking moves on with it.
   */
  place(request: AdmissionRequest): Placement | undefined {
    const { now, accounts } = request
    if (accounts.length === 0) return undefined
    for (const { id, planWeight } of accounts) this.plans.set(id, planWeight)
    const settled = this.settled(request)
    if (settled) return settled
    const { session, moment, moveCost, use, result } = this.look(request)
    this.arrivalsSince ??= now
    if (moment !== "closed") this.arrivals.push({ at: now, units: moveCost + use(now + this.tuning.horizonMs / 2) })
    const residents = this.residentsByAccount()
    // The account it was moved to refused its first turn: its cache is still where it was.
    if (moment === "closed" && session?.served && session.served.account !== session.home && now <= session.served.warmUntil
      && accounts.some(account => account.id === session.served!.account)) return result(session.served.account, "home", undefined)
    const rooms = accounts.map(account => ({ account, room: this.room(account, now, residents.get(account.id) ?? [], request.key) }))
    const passedOver: { account: string; why: "no_room" | "reload_too_large" | "unproven" }[] = []
    let unproven: typeof rooms[number] | undefined
    for (const candidate of rooms) {
      const { account, room } = candidate
      const closesAt = account.closesAt ?? Number.POSITIVE_INFINITY
      const fits = room.windows.every(w => w.free >= moveCost + use(Math.min(now + this.tuning.horizonMs, w.endsAt, closesAt)))
      const worth = account.useUpFirst || moveCost <= this.tuning.payoff * (moveCost + use(Math.min(now + this.tuning.horizonMs, closesAt)))
      if (!fits || !worth) {
        passedOver.push({ account: account.id, why: fits ? "reload_too_large" : "no_room" })
      } else if (room.proven) {
        return result(account.id, "fits", room, passedOver)
      } else {
        unproven ??= candidate
        passedOver.push({ account: account.id, why: "unproven" })
      }
    }
    if (unproven) {
      const { account, room } = unproven
      return result(account.id, "fits", room, passedOver.filter(p => p.account !== account.id))
    }
    const home = moment === "cold" ? rooms.find(r => r.account.id === session?.home) : undefined
    const best = home ?? rooms.reduce((a, b) => freeForFallback(b.room) > freeForFallback(a.room) ? b : a)
    return result(best.account.id, home ? "home" : "most_room", best.room, passedOver.filter(p => p.account !== best.account.id))
  }

  /** A renamed account keeps its residents and its history. */
  renameAccount(from: string, to: string): void {
    const state = this.accounts.get(from)
    if (state) {
      this.accounts.delete(from)
      this.accounts.set(to, state)
    }
    for (const session of this.sessions.values()) {
      if (session.home === from) session.home = to
      if (session.served?.account === from) session.served = { ...session.served, account: to }
    }
  }

  /** What lives where, for the endpoint and the profiles page. */
  view(accounts: readonly AdmissionAccount[], now: number): AccountView[] {
    for (const { id, planWeight } of accounts) this.plans.set(id, planWeight)
    const residents = this.residentsByAccount()
    return accounts.map(account => {
      const living = (residents.get(account.id) ?? []).filter(([, s]) => now - s.lastAt < SPEND_HISTORY_MS)
      const room = this.room(account, now, living, null)
      const until = Math.min(now + this.tuning.horizonMs, account.closesAt ?? Number.POSITIVE_INFINITY)
      return {
        account: account.id,
        residents: living.map(([key, s]) => ({
          key, model: s.model, context: s.context, ratePerHour: s.rate === undefined ? null : s.rate * s.modelWeight,
          lastAt: s.lastAt, warmUntil: s.warmUntil, firstAt: s.firstAt, compactions: s.compactions,
          compactsAt: s.compactsAt || null, compactsTo: s.compactsTo || null, committed: claim(s, now, until),
        })).sort((a, b) => b.committed - a.committed),
        free: Number.isFinite(room.free) ? room.free : null,
        proven: room.proven,
        windows: room.windows,
        last24h: this.spendOf(account.id, now),
      }
    })
  }

  /**
   * How long `accounts` can carry the work at its present rate, windows that
   * renew meanwhile included. The rate is the higher of the last two hours and
   * the last day: where work has just moved away, the quiet hours after it say
   * nothing about what would come back.
   */
  outlook(accounts: readonly AdmissionAccount[], now: number): Outlook {
    const rooms = accounts.map(account => ({ account, room: this.room(account, now, [], null) }))
    const unmeasured = rooms.filter(({ room }) => !room.proven).map(({ account }) => account.id)
    if (accounts.length > 0 && unmeasured.length === accounts.length) return { hoursLeft: null, atLeast: false, unknownBecause: "no_reading", unmeasured }
    const open = rooms.filter(({ room }) => room.proven).map(({ account, room }) => ({
      closesAt: account.closesAt ?? Number.POSITIVE_INFINITY,
      windows: room.windows.map(({ window, capacity, used, endsAt }) => ({ capacity, left: capacity - used, endsAt, span: WINDOW_MS[window] })),
    }))
    const need = this.unitsPerHour(now) * OUTLOOK_STEP_MS / HOUR
    for (let at = now; at < now + OUTLOOK_MAX_HOURS * HOUR; at += OUTLOOK_STEP_MS) {
      let missing = need
      let room = 0
      for (const { windows } of open) {
        for (const window of windows) {
          if (at < window.endsAt) continue
          window.left = window.capacity
          window.endsAt += window.span
        }
      }
      // What renews first is used first.
      const usable = open.filter(({ closesAt }) => at < closesAt)
        .sort((a, b) => Math.min(...a.windows.map(w => w.endsAt)) - Math.min(...b.windows.map(w => w.endsAt)))
      for (const { windows } of usable) {
        const free = Math.max(0, Math.min(...windows.map(w => w.left)))
        const taken = Math.min(missing, free)
        for (const window of windows) window.left -= taken
        missing -= taken
        room += free
      }
      if (missing > 0 || room === 0) {
        const hours = (at - now + (need > 0 ? 1 - missing / need : 0) * OUTLOOK_STEP_MS) / HOUR
        return { hoursLeft: Math.round(hours * 10) / 10, atLeast: false, unmeasured }
      }
    }
    return { hoursLeft: OUTLOOK_MAX_HOURS, atLeast: true, unmeasured }
  }

  /** All work now: what came through here, and what recent readings show from elsewhere. */
  private unitsPerHour(now: number): number {
    let recent = 0
    let day = 0
    let since = now
    let foreign = 0
    for (const { spends, readings, foreign: others, watched } of this.accounts.values()) {
      recent += spentSince(spends, now - OUTLOOK_RATE_MS, now)
      day += spentSince(spends, now - SPEND_HISTORY_MS, now)
      since = Math.min(since, spends.find(spend => spend.at > now - SPEND_HISTORY_MS)?.at ?? now)
      if (!WINDOWS.some(window => now - (readings[window]?.at ?? 0) <= READING_PROVES_ROOM_MS)) continue
      const window = WINDOWS.find(window => others[window] !== undefined)
      if (window) foreign += others[window]! / seenShare(Math.max(1, watched[window]!))
    }
    return Math.max(recent / OUTLOOK_RATE_MS, day / Math.max(OUTLOOK_RATE_MS, now - since)) * HOUR + foreign
  }

  /** What moving every conversation with a warm cache to another account once would cost. */
  movingAll(now: number): { sessions: number; units: number } {
    let sessions = 0
    let units = 0
    for (const { served, modelWeight } of this.sessions.values()) {
      if (!served || now > served.warmUntil) continue
      sessions++
      units += modelWeight * served.context * (UNIT_WEIGHTS.cacheWrite - UNIT_WEIGHTS.cacheRead)
    }
    return { sessions, units }
  }

  /** The account whose first window to run out holds least: its five hours, or its week where it has none. */
  smallest(accounts: readonly AdmissionAccount[], now: number): { account: string; window: AdmissionWindow; windowUnits: number } | undefined {
    const sizes = accounts.flatMap(account => {
      const first = this.room(account, now, [], null).windows[0]
      return first ? [{ account: account.id, window: first.window, windowUnits: first.capacity }] : []
    })
    return sizes.length === 0 ? undefined : sizes.reduce((a, b) => b.windowUnits < a.windowUnits ? b : a)
  }

  /** A client session's own conversation, else the latest one an agent runs under its id. */
  sessionOutlook(sessionId: string): SessionOutlook | undefined {
    let found: Session | undefined
    for (const [key, session] of this.sessions) {
      const id = key.slice(key.indexOf(":") + 1)
      if (id !== sessionId && !id.startsWith(`${sessionId}#`)) continue
      if (id === sessionId) { found = session; break }
      found = session
    }
    return found?.served && { account: found.home, at: found.served.at, warmUntil: found.served.warmUntil, contextTokens: found.served.context }
  }

  private spendOf(account: string, now: number): AccountSpend {
    const total = { units: 0, movedUnits: 0, coldUnits: 0, firstStepUnits: 0, changes: 0 }
    for (const spend of this.accounts.get(account)?.spends ?? []) {
      if (spend.at < now - SPEND_HISTORY_MS) continue
      total.units += spend.units
      total.movedUnits += spend.moved
      total.coldUnits += spend.cold
      total.firstStepUnits += spend.firstStep
      if (spend.change) total.changes++
    }
    return total
  }

  private residentsByAccount(): Map<string, [string, Session][]> {
    const by = new Map<string, [string, Session][]>()
    for (const entry of this.sessions) {
      const list = by.get(entry[1].home)
      if (list) list.push(entry)
      else by.set(entry[1].home, [entry])
    }
    return by
  }

  private room(account: AdmissionAccount, now: number, residents: readonly [string, Session][], except: string | null): Room {
    const state = this.account(account.id)
    const measured = WINDOWS.some(window => state.readings[window] !== undefined)
    const windows: WindowRoom[] = []
    for (const window of WINDOWS) {
      // An account read without a five-hour window has none (20x plans).
      if (window === "five_hour" && !state.readings[window] && (measured || (account.planWeight ?? 0) > 6.25)) continue
      const unitsPerPoint = this.unitsPerPoint(window, account.planWeight)
      const full = 100 * unitsPerPoint
      const { used, proven, endsAt } = usedNow(state, window, full, now)
      const capacity = full * Math.min(1, account.limits?.[window] ?? 1)
      const until = Math.min(now + this.tuning.horizonMs, endsAt, account.closesAt ?? Number.POSITIVE_INFINITY)
      // The owner and other machines go on as well, less surely the further ahead.
      let committed = (state.foreign[window] ?? 0) * 2 * (1 - Math.exp(-Math.max(0, until - now) / (2 * HOUR)))
      for (const [key, session] of residents) if (key !== except) committed += claim(session, now, until)
      windows.push({ window, capacity, used, committed, proven, endsAt, unitsPerPoint, free: capacity - (account.useUpFirst ? 0 : full * this.tuning.margin) - used - committed })
    }
    return { windows, free: Math.min(...windows.map(w => w.free)), proven: windows.every(w => w.proven) }
  }

  private book(request: Pick<AdmissionRequest, "key" | "now" | "size">, known: Session | undefined, account: string, units: number | undefined, context: number, weight: number, ttl: number): void {
    const { now } = request
    const session: Session = known ?? {
      home: account, context, size: request.size, model: undefined, modelWeight: weight, rate: undefined, firstAt: now, lastAt: now,
      warmUntil: 0, served: undefined, compactions: 0, compactsAt: 0, compactsTo: 0, booking: undefined,
    }
    session.home = account
    session.lastAt = now
    if (units !== undefined) {
      session.booking = { units, at: now }
      session.modelWeight = weight
      session.warmUntil = now + ttl
      session.context = context
      session.size = request.size
    }
    this.touch(request.key!, session)
  }

  private touch(key: string, session: Session): void {
    this.sessions.delete(key)
    this.sessions.set(key, session)
    for (const [oldest, { lastAt }] of this.sessions) {
      if (this.sessions.size <= LEDGER_MAX && session.lastAt - lastAt < FORGET_AFTER_MS) break
      this.sessions.delete(oldest)
    }
  }

  private account(id: string): AccountState {
    let state = this.accounts.get(id)
    if (!state) {
      state = { spends: [], readings: {}, anchors: {}, foreign: {}, watched: {} }
      this.accounts.set(id, state)
    }
    return state
  }
}

/** What a resident is still expected to take by `until`: a booked move that has not been answered yet, and its use. */
function claim(session: Session, now: number, until: number): number {
  const booked = session.booking && now - session.booking.at < BOOKING_MS ? session.booking.units : 0
  return booked + session.modelWeight * expectedUse({
    rate: session.rate, ageMs: now - session.firstAt, idleMs: now - session.lastAt, compactions: session.compactions,
  }, until - now)
}

/** Unknown on either side counts as the same. */
function sameModel(a: string | undefined, b: string | undefined): boolean {
  return a === undefined || b === undefined || a === b
}

function estimateContext(session: Session | undefined, size: number): number {
  return session?.size ? Math.round(session.context * size / session.size) : Math.round(size / CHARS_PER_TOKEN)
}

function hasCompacted(session: Session, context: number): boolean {
  return session.context > COMPACTION_MIN_TOKENS
    && context < session.context * (session.size ? COMPACTED_SHARE : COMPACTED_SHARE_ROUGH)
}

/** Room for the last resort: figures nobody confirmed count half. */
function freeForFallback(room: Room): number {
  return room.proven || room.free < 0 ? room.free : room.free / 2
}

function sameWindow(a: Reading, b: Reading): boolean {
  if (a.resetsAt === null || b.resetsAt === null) return a.resetsAt === b.resetsAt
  return Math.abs(a.resetsAt - b.resetsAt) < 10 * MINUTE
}

/** Units used of a window that holds `full` units: the last reading, own traffic since, and what others usually add. */
function usedNow(state: AccountState, window: AdmissionWindow, full: number, now: number): { used: number; proven: boolean; endsAt: number } {
  const span = WINDOW_MS[window]
  const reading = state.readings[window]
  const foreign = (state.foreign[window] ?? 0) / HOUR
  if (!reading) return { used: Math.max(full / 2, spentSince(state.spends, now - span, now)), proven: false, endsAt: now + span }
  if (reading.resetsAt !== null && reading.resetsAt <= now) {
    // It has renewed since. A five-hour window starts with the first use after that.
    const first = window === "five_hour" ? state.spends.find(s => s.at > reading.resetsAt! && s.at > now - span)?.at ?? now : reading.resetsAt
    return {
      used: spentSince(state.spends, reading.resetsAt, now) + foreign * (now - reading.resetsAt),
      proven: now - reading.resetsAt <= READING_PROVES_ROOM_MS || now - reading.at <= READING_PROVES_ROOM_MS,
      endsAt: first + span * Math.max(1, Math.ceil((now + 1 - first) / span)),
    }
  }
  return {
    used: reading.utilization * full + spentSince(state.spends, reading.at, now) + foreign * (now - reading.at),
    proven: now - reading.at <= READING_PROVES_ROOM_MS,
    endsAt: reading.resetsAt ?? now + span,
  }
}

function spentSince(spends: readonly Spend[], after: number, until: number): number {
  let total = 0
  for (let i = spends.length - 1; i >= 0 && spends[i]!.at > after; i--) if (spends[i]!.at <= until) total += spends[i]!.units
  return total
}

function addSpend(spends: Spend[], spend: Spend): void {
  let at = spends.length
  while (at > 0 && spends[at - 1]!.at > spend.at) at--
  spends.splice(at, 0, spend)
  const newest = spends[spends.length - 1]!.at
  let old = 0
  while (spends[old]!.at < newest - SPEND_HISTORY_MS) old++
  if (old > 0) spends.splice(0, old)
}
