/**
 * The ChatGPT upstream backend: one complete provider request, passed through.
 *
 * The upstream already speaks Responses, so nothing is translated. The body is
 * adapted only where the Codex backend requires it (chatgpt/body.ts) and the
 * response stream comes back byte for byte. This path never enters the Claude
 * pipeline: no adapter detection, no system-prompt handling, no plugin
 * `onRequest`/`onResponse` hooks - which is what keeps a Claude-oriented
 * plugin such as opencode-scrub from rewriting a ChatGPT request. It is still
 * observed: every client turn produces one `ChatGptTurnEvent` for telemetry.
 *
 * Both directions are contained. Outbound headers are built from nothing
 * (chatgpt/request.ts), so nothing the client sent reaches the provider but
 * the body; and only an allowlist of response headers comes back, so a client
 * is never handed chatgpt.com's cookies.
 *
 * Seats and tokens come from a `ChatGptCredentialSource` (owned or
 * follow-external). What is decided here is rotation: try a seat, read far
 * enough into the answer to know whether the SEAT failed, and move on if it
 * did. Retrying stops where the failure sniffer stops - after the client could
 * have seen output, serving the turn again would bill a second account for the
 * same work.
 *
 * Hook points for later features (Max Budget, fallback model, pricing) are the
 * `hooks` option; see ChatGptHooks.
 */
import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { CACHE_KEEPALIVE_TIMEOUT_MS } from "../cacheKeepalive"
import { meridianWarmAttribution, readClientAttribution } from "../clientIdentity"
import { AssignmentStore, type ProfileExhaustion } from "../routing"
import { isImageEndpoint, type UpstreamBackend, type UpstreamRequest } from "../upstream/backend"
import { adaptResponsesBody, type BodyAdaptation, type ReasoningSummaryLevel } from "../chatgpt/body"
import { chatGptFetchDiagnostic, type ChatGptDispatchDiagnostic } from "../chatgpt/dispatchFailure"
import { buildCodexImagesRequest, buildCodexRequest } from "../chatgpt/request"
import { pingBody, type KeptRequest, type PingResult, type ServedRequest } from "../chatgpt/keepalive"
import { isModelRefusal, sniffChatGptFailure, type ChatGptFailureKind } from "../chatgpt/stream"
import { aggregateResponsesStream, tapResponsesStream, usageFromResponse, type ChatGptUsage, type TapSummary } from "../chatgpt/tap"
import { chatGptCooldownUntil, chatGptCreditsFromHeaders, chatGptRateLimitFromHeaders, creditsCanServe, type ChatGptRateLimit } from "../chatgpt/windows"
import type { CodexCredits, CodexUsageWindow } from "../codex/types"
import type { ChatGptCreditsPolicy, ChatGptFreeSeatOrder } from "../chatgpt/features"
import { seatWindows } from "../chatgpt/profiles"
import type { ChatGptCredentialSource, SeatUnavailableReason } from "../chatgpt/source"
import type { RequestAttribution, RequestSpeed, StageSpan } from "../../telemetry/types"
import { currentStageClock, noteUpstreamFirstToken, noteUpstreamTotal, timeUpstreamFetch } from "../stageClock"
import { errorEnvelope, recoveryFor, type RecoveryReason, type RefusalRecovery } from "../refusal"
import { parseRetryAfterMs, retryAfterHeaders, retryAfterSeconds } from "../retryAfter"
import { annotateRefusal, annotateRefusalText, annotateResponsesStream } from "../chatgpt/refusalBody"
import { chatGptNoRoutableResponse, chatGptRefusalBinding, chatGptRefusalPoolKey, type ChatGptRefusalInput, type ChatGptRouteRefusalProof } from "../chatgpt/routeRefusal"
import { loanerTierResponse, stripLoanerTierRefusalHeader, type LoanerTier } from "../loanerTiers"
import { boundRecovery, poolRecovery, type NoRoutableProfile, type NoRoutableReason } from "../profileHealth"
import { decidedByNote, refusalOrigin, type RefusalOrigin } from "../refusalOrigin"
import { chatGptCaptureResponse, DEBUG_CAPTURE_HEADER, parseDebugCapture } from "../debugCapture"
import { requestedSpeedOfTier } from "../fastMode"
import {
  describeUsageReserveHold,
  soonestOpening,
  strictReserveHold,
  strictReserveUnread,
  USAGE_RESERVE_READING_MAX_AGE_MS,
  usageReserveHold,
  type ReserveWindowReading,
  type StrictReserveReading,
  type UsageReserve,
  type UsageReserveState,
} from "../usageReserve"

export type UpstreamFetch = (url: string, init: RequestInit) => Promise<Response>

/** What a hook sees of a turn before it is dispatched. */
export interface ChatGptTurnInfo {
  requestId: string
  model: string | undefined
  /** The client's body as received, before adaptation. Do not mutate. */
  body: Readonly<Record<string, unknown>>
  headers: Headers
}

export interface ChatGptAttempt {
  seat: string
  status: number
  failure: ChatGptFailureKind | null
}

/** One per client turn, success or failure. Carries no credential. */
export interface ChatGptTurnEvent extends RequestAttribution, Partial<ChatGptDispatchDiagnostic> {
  readonly chatGptFetchResetRetries?: number
  readonly fetchResetRetrySeats?: readonly string[]
  requestId: string
  startedAt: number
  requestModel: string | null
  /** The model the provider says answered, when it said. */
  model: string | null
  seat: string | null
  status: number
  stream: boolean
  adaptations: BodyAdaptation[]
  attempts: ChatGptAttempt[]
  usage: ChatGptUsage | null
  /** The speed the body sent on asks for, when its tier names one. */
  requestedSpeed?: RequestSpeed
  ttfbMs: number | null
  durationMs: number
  error: string | null
  reasoningSummaryEvents: number
  requestSource?: string
  readonly clientSessionId?: string
  /** Set when the seat served with its plan quota spent, paying with Codex credits. */
  servedOnCredits?: boolean
  /** The turn's stages so far (proxy/stageClock.ts); absent off a client request. */
  stages?: StageSpan[]
  clientAddress?: string
}

/** A seat said no to a turn: benched until `until`. Carries no credential. */
export interface ChatGptSeatRefusal {
  requestId: string
  seat: string
  kind: Exclude<ChatGptFailureKind, "transient">
  status: number
  until: number
  /** The limit state the refusing response stated, when it stated one. */
  rateLimit: ChatGptRateLimit | null
  /** When the refused attempt started, so a refusal of a token since renewed can be told apart. */
  startedAt: number
  /** A 429 that arrived while an earlier one benched the seat: it answers a request that was under way, and only extends the bench. */
  repeatsBench: boolean
}

export interface ChatGptHooks {
  /**
   * Admission before any seat is tried - the Max Budget seam. Return a
   * Response to refuse the turn; it is returned to the client as is.
   */
  admit?(turn: ChatGptTurnInfo): Response | undefined | Promise<Response | undefined>
  /**
   * Every seat was unavailable or refused - the Fallback Model seam. Return a
   * Response to serve the turn another way, or undefined for the default error.
   */
  onPoolExhausted?(turn: ChatGptTurnInfo & { reasons: ReadonlySet<SeatUnavailableReason> }): Promise<Response | undefined>
  /** Usage/telemetry seam: called once per client turn when it ends. */
  onTurn?(event: ChatGptTurnEvent): void
  /**
   * Refusal seam for an account supervisor: each seat that refused, and how
   * the turn ended for the refused seats - `servedBy` another seat, or every
   * candidate refused (`servedBy: null`).
   */
  onSeatRefused?(refusal: ChatGptSeatRefusal): void
  onRefusalsSettled?(outcome: { requestId: string; refused: readonly ChatGptSeatRefusal[]; servedBy: string | null }): void
}

/**
 * Which seats may serve this turn, decided by the caller (server.ts owns the
 * active pointer, the routing exclusions and the trust of internal headers).
 *
 * - `pool`: every eligible seat, `preferred` first when it can serve, the
 *   `excluded` ones never. The rest follow `order` (the saved profile
 *   order) where given, then the credential owner's order.
 * - `pinned`: that seat only, no failover - an explicit profile header, or a
 *   warm.
 * - `refuse`: answered before any seat is tried.
 *
 * `spendCredits: false` keeps the turn off seats that could serve only on
 * purchased Codex credits (a warm has no business spending them); absent
 * means they may serve once no seat has plan quota left.
 *
 * `warm` marks a warm, which a usage reserve does not hold back, as an
 * exclusion does not.
 *
 * `choose` picks the seat by room (chatgpt/outlook.ts): it gets the seats
 * that may lead this turn and its answer goes first, before `preferred`.
 *
 * `free` names the seats on ChatGPT's free plan. They serve a pool turn only
 * after every paid seat with plan quota, `preferred` or not, and then either
 * before any seat serves on credits or after all of them (`freeSeatOrder`,
 * chatgpt/features.ts).
 */
export type ChatGptRoute =
  | {
    kind: "pool"; preferred?: string; excluded: ReadonlySet<string>; order?: readonly string[]; spendCredits?: boolean
    free?: ReadonlySet<string>; freeSeatOrder?: ChatGptFreeSeatOrder; warm?: boolean
    loanerAllows?: (seat: string) => boolean
    loanerTier?: LoanerTier
    choose?: (seats: readonly string[], clientSessionId: string | undefined) => string | undefined
  }
  | { kind: "pinned"; seat: string; spendCredits?: boolean; warm?: boolean }
  | { kind: "refuse"; response: Response; error: string }

export interface ChatGptBackendOptions<Ctx> {
  source: ChatGptCredentialSource
  /** Rebuild the inbound request; dispatch has already read the original's body. */
  inboundRequest: (context: Ctx) => Request | Promise<Request>
  /** A ChatGPT-only exhaustion tracker; never shared with Claude profiles. */
  exhaustion: ProfileExhaustion
  /** Seat selection per turn; without it every eligible seat serves in the owner's order. */
  route?: (turn: ChatGptTurnInfo, context: Ctx) => ChatGptRoute
  /**
   * A seat's Codex credits from the last usage read, with when it was taken;
   * null when unknown. Response headers observed later take precedence.
   */
  credits?: (seat: string) => { credits: CodexCredits; at: number } | null
  /**
   * Bring `credits` and `planWindows` up to date, bounded. Awaited at most
   * once per turn: when a seat that may not spend credits was never read, or
   * a credits seat is needed and its balance is unknown.
   */
  refreshCredits?: () => Promise<void>
  /**
   * The seat's credits policy (chatgpt/features.ts). Absent means `never`:
   * a backend nobody configured does not spend money.
   */
  creditsPolicy?: (seat: string) => ChatGptCreditsPolicy
  /** Proves a turn refused before any dispatch. It may wait a moment for evidence on its way, never past `signal`. */
  routeRefusalProof?: (input: ChatGptRefusalInput, context: Ctx, signal: AbortSignal) => Promise<ChatGptRouteRefusalProof | undefined>
  /** Told of a turn refused by the seats it was sent to, so that the evidence its repetition needs is on its way. */
  routeRefused?: (input: ChatGptRefusalInput, context: Ctx) => void
  /** True only when current evidence shows the seat's plan does not offer `model`; unknown is false. */
  planLacksModel?: (seat: string, model: string) => boolean
  /** The profile id a seat is known by, for the seats a refusal names. */
  profileId?: (seat: string) => string
  /** Why a seat routing keeps out comes back only when somebody acts: no login, or the user's own list. Undefined for the supervisor's. */
  seatNeeds?: (seat: string) => "signed_out" | "account_excluded" | undefined
  /** The Meridian a refusal names as deciding it; without it, this machine and instance with no port. */
  refusalOrigin?: () => RefusalOrigin
  /** A seat's plan windows from the last usage read, with when it was taken; null when never read. */
  planWindows?: (seat: string) => { windows: readonly CodexUsageWindow[]; at: number } | null
  /**
   * The usage reserve on a seat (usageReserve.ts) and the profile id it is
   * known by; null for a seat without one. A seat its reserve holds back takes
   * no work while its plan has quota left - not on credits either, because
   * the plan is billed first and the turn would spend the share kept back.
   */
  usageReserve?: (seat: string) => { profile: string; reserve: UsageReserve } | null
  /** Whether the reserve on a seat also stops the unrestricted tier and warms, which pass any other, and holds until a recent reading shows room. */
  strictReserve?: (seat: string) => boolean
  /** A seat's plan windows as last read with access another instance pushed, which `planWindows` leaves out; only a strict reserve is judged on them. */
  pushedWindows?: (seat: string) => { windows: readonly CodexUsageWindow[]; at: number } | null
  /** Has these seats' usage read, as far as their last reads allow another. Resolves when that is in, bounded, or once `signal` aborts. */
  readUsage?: (seats: readonly string[], signal: AbortSignal) => Promise<void>
  /** The operator's Reasoning Summary level, read per turn; undefined keeps the client's. */
  reasoningSummary?: () => ReasoningSummaryLevel | undefined
  /** A pool turn on plan quota was answered in full: what a keepalive beat could repeat. */
  served?: (request: ServedRequest, context: Ctx) => void
  hooks?: ChatGptHooks
  fetchImpl?: UpstreamFetch
  now?: () => number
}

export interface ObservedSeatLimits {
  rateLimit: ChatGptRateLimit
  at: number
}

/** Where a seat stands on its credits, for its card. */
export interface ChatGptSeatCreditState {
  /** The plan's quota is spent: the owner stamped it, a refusal benched it, or the newest reading says so. */
  planSpent: boolean
  /** The plan is spent and the seat's latest served turn was paid with credits. */
  servingOnCredits: boolean
}

export interface ChatGptBackend<Ctx> extends UpstreamBackend<Ctx> {
  planSeatAvailable(seat: string, model: string, tier?: LoanerTier): boolean
  /** Latest `x-codex-*` window headers per seat, from real responses. */
  observedLimits(): ReadonlyMap<string, ObservedSeatLimits>
  seatCreditState(seat: string): ChatGptSeatCreditState
  /** The window a seat's usage reserve holds it back on, from its newest reading; null when none does. */
  reserveHold(seat: string): UsageReserveState | null
  /** Before `reserveHold` decides about work: has the seats under a strict reserve read whose reading is missing or too old, and waits for that, bounded. */
  readStrictReserves(seats: readonly string[], signal: AbortSignal): Promise<void>
  /**
   * The soonest the seat may take work again, from what keeps it out now: its
   * bench, its spent plan window, or its usage reserve. Null when nothing
   * known holds it back, or nothing says when it lets go.
   */
  seatOpensAt(seat: string): number | null
  /**
   * Drop every quota bench a newer reading has overtaken: one taken after the
   * bench that names the seat's windows and none of them spent, so the window
   * that benched it has renewed. A read that failed (no newer reading) or named
   * no window proves nothing and leaves the bench.
   */
  releaseRenewedBenches(): void
  /**
   * One keepalive beat on the seat that answered last, and on no other. It
   * says nothing about the seat to anybody: whatever comes back, no seat is
   * benched, no conversation moves and no pushed access is refused.
   */
  keepWarm(kept: KeptRequest, signal: AbortSignal): Promise<PingResult>
  /** Drop everything learned about a removed seat: observed windows, credits, refusals, bench. */
  forgetSeat(seat: string): void
}

/** How long a spent seat sits out when the refusal named no reset. */
const DEFAULT_COOLDOWN_MS = 10 * 60_000
/**
 * A refused token is benched briefly: in follow-external mode the owner may
 * refresh it at any moment, and the next request re-reads it anyway.
 */
const REAUTH_COOLDOWN_MS = 60_000
/**
 * How long a seat that refused a model sits that model out. Which models a
 * seat may use follows its plan, which rarely changes; a model later opened to
 * that plan is picked up once this runs out, for the price of one refusal.
 */
const MODEL_REFUSAL_MS = 6 * 60 * 60_000
const MAX_CONVERSATIONS = 5_000

const FORWARDED_RESPONSE_HEADERS = ["content-type", "cache-control", "retry-after"] as const

function errorResponse(status: number, type: string, message: string, recovery: RefusalRecovery, headers: Record<string, string> = {}, origin?: RefusalOrigin): Response {
  const error = origin ? { type, message: `${message} ${decidedByNote(origin)}`, decided_by: origin, recovery } : { type, message, recovery }
  return new Response(JSON.stringify(errorEnvelope("openai", error)), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })
}

function forwardHeaders(upstream: Response): Headers {
  const headers = new Headers()
  for (const name of FORWARDED_RESPONSE_HEADERS) {
    const value = upstream.headers.get(name)
    if (value !== null) headers.set(name, value)
  }
  return headers
}

/**
 * Codex Responses streams have arrived as `text/plain; charset=UTF-8` or
 * without a media type. Normalize only those labels at ingress, before seat
 * failure sniffing, summary stripping and output-budget enforcement.
 */
function asEventStream(upstream: Response): Response {
  const mediaType = upstream.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase()
  if (!upstream.ok || !upstream.body || (mediaType && mediaType !== "text/plain")) return upstream
  const headers = new Headers(upstream.headers)
  headers.set("content-type", "text/event-stream")
  return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers })
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** Seats the order names first, in its order; the rest after them, as they came. */
function inSavedOrder(seats: readonly string[], order: readonly string[]): string[] {
  const rank = new Map(order.map((seat, index) => [seat, index]))
  return seats
    .map((seat, index) => ({ seat, index, rank: rank.get(seat) ?? Number.MAX_SAFE_INTEGER }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(entry => entry.seat)
}

/**
 * The backend's answer to a request it refuses as a request - an unsupported
 * model, a field it rejects - rather than as a seat failure.
 *
 * The Codex backend states such refusals as `{"detail": "..."}`, which an
 * OpenAI client does not read: it looks for `error.message` and would show a
 * generic failure instead of the reason. That one shape is re-enveloped, with
 * the backend's status and its own words; anything else keeps what the backend
 * sent and gains `error.recovery` (chatgpt/refusalBody.ts).
 * This touches the RESPONSE only, and only on a refusal.
 */
function refusalResponse(status: number, text: string, headers: Headers, reason: RecoveryReason): Response {
  const recovery = recoveryFor(status === 408 || status === 409 || status === 425 ? "upstream_error" : reason)
  let detail: string | undefined
  try {
    const parsed = asRecord(JSON.parse(text) as unknown)
    detail = parsed && !parsed.error && typeof parsed.detail === "string" ? parsed.detail : undefined
  } catch {
    detail = undefined
  }
  return detail === undefined
    ? annotateRefusalText(status, text, headers, recovery)
    : errorResponse(status, "invalid_request_error", detail, recovery)
}

export function createChatGptBackend<Ctx>(options: ChatGptBackendOptions<Ctx>): ChatGptBackend<Ctx> {
  const dispatch: UpstreamFetch = options.fetchImpl ?? ((url, init) => fetch(url, init))
  const now = options.now ?? Date.now
  const decidedBy = options.refusalOrigin ?? (() => refusalOrigin(undefined))
  const { source, exhaustion, hooks } = options
  const affinity = new AssignmentStore(MAX_CONVERSATIONS)
  const observed = new Map<string, ObservedSeatLimits>()
  const observedCredits = new Map<string, { credits: CodexCredits; at: number }>()
  /** When each seat last said something that a usage reading begun before cannot answer for. */
  const newestEvidenceAt = new Map<string, number>()
  /** The end of the bench each seat's 429s put it on. */
  const limitedUntil = new Map<string, number>()
  const reserveRefusedUntil = new Map<string, number>()
  const modelRefusedUntil = new Map<string, number>()
  const reserveKey = (seat: string, model: string | undefined) => `${seat}\u0000${model ?? ""}`
  const refusesModel = (seat: string, model: string | undefined) => (modelRefusedUntil.get(reserveKey(seat, model)) ?? 0) > now()

  /** The newer of what a response stated and what the usage read found. */
  const creditsOf = (seat: string): CodexCredits | null => {
    const seen = observedCredits.get(seat)
    const read = options.credits?.(seat) ?? null
    if (seen && (!read || seen.at >= read.at)) return seen.credits
    return read?.credits ?? null
  }

  /** Whether the newer of the usage read and the last response's headers says a plan window is spent and not yet reset. */
  const readingSpent = (seat: string): boolean => {
    const seen = observed.get(seat)
    const read = options.planWindows?.(seat) ?? null
    if (seen && (!read || seen.at >= read.at)) return (chatGptCooldownUntil(seen.rateLimit, seen.at) ?? 0) > now()
    return !!read && read.windows.some(window => window.utilization !== null && window.utilization >= 1
      && (window.resetsAt === null || window.resetsAt > now()))
  }

  /** The seat's windows by the rule its quota entry is drawn by, so a card and dispatch hold the same seat back. */
  const newestReading = (seat: string, read = options.planWindows?.(seat) ?? null) => seatWindows({
    usage: read ? { windows: [...read.windows], fetchedAt: read.at, stale: false } : undefined,
    observed: observed.get(seat),
  })
  const newestWindows = (seat: string): ReserveWindowReading[] => newestReading(seat).windows

  /** What a strict reserve is judged on: pushed access's readings count as well, which nothing else here sees. */
  const strictReading = (seat: string): StrictReserveReading => {
    const own = options.planWindows?.(seat) ?? null
    const pushed = options.pushedWindows?.(seat) ?? null
    const { windows, fetchedAt } = newestReading(seat, pushed && pushed.at > (own?.at ?? 0) ? pushed : own)
    return { windows, readAt: () => fetchedAt }
  }

  const reserveHold = (seat: string): UsageReserveState | null => {
    const declared = options.usageReserve?.(seat)
    if (!declared) return null
    return options.strictReserve?.(seat) ? strictReserveHold(strictReading(seat), declared.reserve, now())
      : usageReserveHold(newestWindows(seat), declared.reserve, now())
  }

  /** The hold no route passes. */
  const unpassableHold = (seat: string): UsageReserveState | null => options.strictReserve?.(seat) ? reserveHold(seat) : null

  const readStrictReserves = async (seats: readonly string[], signal: AbortSignal): Promise<void> => {
    const unreadFor = (maxAgeMs?: number) => seats.filter(seat => {
      const declared = options.strictReserve?.(seat) ? options.usageReserve?.(seat) : null
      return !!declared && strictReserveUnread(strictReading(seat), declared.reserve, now(), maxAgeMs)
    })
    const unread = unreadFor()
    if (unread.length > 0) return options.readUsage?.(unread, signal)
    // Work keeps the reading young, so that the next turns need not wait for one.
    const aging = unreadFor(USAGE_RESERVE_READING_MAX_AGE_MS)
    if (aging.length > 0) void options.readUsage?.(aging, signal)
  }

  /** When the seat's spent plan window resets, by the newer of its usage reading and its last response; null when none is spent. */
  const planResetOf = (seat: string): number | null => {
    const seen = observed.get(seat)
    const resets = [
      ...(options.planWindows?.(seat)?.windows ?? []).flatMap(window => window.utilization !== null && window.utilization >= 1 &&
        window.resetsAt !== null && window.resetsAt > now() ? [window.resetsAt] : []),
      ...(seen ? [chatGptCooldownUntil(seen.rateLimit, seen.at)] : []).filter((at): at is number => at !== null && at > now()),
    ]
    return resets.length > 0 ? Math.min(...resets) : null
  }

  /** `seats` in the owner's rotation for `model`: its active seat first, then store order. */
  const inOwnerOrder = (seats: readonly string[], model: string | undefined): string[] => {
    const views = source.seats(model)
    const all = views.map(view => view.id)
    const start = Math.max(0, views.findIndex(view => view.active === true))
    const rank = new Map([...all.slice(start), ...all.slice(0, start)].map((seat, index) => [seat, index]))
    return [...new Set(seats)].sort((a, b) => (rank.get(a) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b) ?? Number.MAX_SAFE_INTEGER))
  }

  const lastServedOnCredits = new Map<string, boolean>()

  /** When each seat's quota bench was last set, so only a reading taken later can lift it. */
  const quotaBenchedAt = new Map<string, number>()
  const markQuotaBench = (seat: string, until: number, reason: "rate_limited" | "quota_spent") => {
    exhaustion.mark(seat, until, reason)
    quotaBenchedAt.set(seat, now())
  }

  const bench = (seat: string, kind: ChatGptFailureKind, rateLimit: ChatGptRateLimit | null): number => {
    const until = kind === "requires_reauth"
      ? now() + REAUTH_COOLDOWN_MS
      : chatGptCooldownUntil(rateLimit, now()) ?? now() + DEFAULT_COOLDOWN_MS
    if (kind === "rate_limited") markQuotaBench(seat, until, kind)
    else exhaustion.mark(seat, until, kind)
    return until
  }

  const renewedSince = (seat: string, benchedAt: number): boolean => {
    const read = options.planWindows?.(seat) ?? null
    const seen = observed.get(seat)
    const newest = Math.max(read?.at ?? 0, seen?.at ?? 0)
    if (newest <= benchedAt) return false
    const fromHeaders = seen !== undefined && seen.at >= (read?.at ?? 0)
    const namesWindows = fromHeaders || (read?.windows ?? []).some(window => window.utilization !== null)
    return namesWindows && !readingSpent(seat)
  }

  const releaseRenewedBenches = (): void => {
    for (const mark of exhaustion.snapshot()) {
      if (mark.reason !== "rate_limited" && mark.reason !== "quota_spent") continue
      const benchedAt = quotaBenchedAt.get(mark.id)
      if (benchedAt === undefined || !renewedSince(mark.id, benchedAt)) continue
      exhaustion.forget(mark.id)
      quotaBenchedAt.delete(mark.id)
    }
  }

  const planSeatAvailable = (seat: string, model: string | undefined, tier?: LoanerTier): boolean =>
    source.candidateSeats(model).includes(seat) && !(source.reserveSeats?.(model) ?? []).includes(seat) &&
    !exhaustion.isExhausted(seat) && !refusesModel(seat, model) && !readingSpent(seat) && (tier === "unrestricted" ? unpassableHold(seat) : reserveHold(seat)) === null

  return {
    provider: "chatgpt",
    observedLimits: () => observed,
    reserveHold,
    readStrictReserves,
    releaseRenewedBenches,
    seatOpensAt(seat) {
      const bench = exhaustion.snapshot().find(mark => mark.id === seat)?.until
      const opens = [bench, planResetOf(seat), reserveHold(seat)?.opensAt]
        .filter((at): at is number => typeof at === "number" && at > now())
      return opens.length > 0 ? Math.min(...opens) : null
    },
    planSeatAvailable,

    async keepWarm(kept, signal) {
      const { seat, model } = kept
      await readStrictReserves([seat], signal)
      if (!planSeatAvailable(seat, model)) return { sent: false, reason: "seat_unavailable" }
      const credential = await source.credentials(seat, { model, spendCredits: false })
      if (!credential.ok) return { sent: false, reason: credential.reason }
      const body = pingBody(kept)
      const { url, headers } = buildCodexRequest(body, credential.account)
      const timeout = AbortSignal.timeout(CACHE_KEEPALIVE_TIMEOUT_MS)
      const outcome = (status: number, error: string | null, response: Record<string, unknown> | null = null): PingResult =>
        ({ sent: true, status, error, usage: usageFromResponse(response), model: typeof response?.model === "string" ? response.model : null })
      let upstream: Response
      try {
        upstream = asEventStream(await dispatch(url, { method: "POST", headers, body: JSON.stringify(body), redirect: "error", signal: AbortSignal.any([signal, timeout]) }))
      } catch {
        if (timeout.aborted) return outcome(0, "timeout")
        return { sent: false, reason: signal.aborted ? "stopped" : "upstream_unreachable" }
      }
      const sniffed = await sniffChatGptFailure(upstream)
      if (sniffed.failure || !upstream.ok) {
        void sniffed.body.cancel().catch(() => {})
        return outcome(upstream.status, sniffed.failure?.kind ?? "request_refused")
      }
      const response = await aggregateResponsesStream(sniffed.body)
      return outcome(upstream.status, response === null ? "interrupted" : response.status === "completed" ? null : `response_${String(response.status)}`, response)
    },

    forgetSeat(seat) {
      quotaBenchedAt.delete(seat)
      observed.delete(seat)
      observedCredits.delete(seat)
      newestEvidenceAt.delete(seat)
      limitedUntil.delete(seat)
      lastServedOnCredits.delete(seat)
      exhaustion.forget(seat)
      for (const map of [reserveRefusedUntil, modelRefusedUntil]) {
        for (const key of [...map.keys()]) if (key.startsWith(`${seat}\u0000`)) map.delete(key)
      }
    },

    seatCreditState(seat) {
      const planSpent = (source.reserveSeats?.() ?? []).includes(seat)
        || exhaustion.snapshot().some(mark => mark.id === seat && mark.reason === "quota_spent")
        || readingSpent(seat)
      return { planSpent, servingOnCredits: planSpent && lastServedOnCredits.get(seat) === true }
    },

    async handle(request: UpstreamRequest<Ctx>) {
      const startedAt = now()
      const clock = currentStageClock()
      const requestId = clock?.requestId ?? randomUUID()
      const imageOperation = isImageEndpoint(request.endpoint) ? request.endpoint : undefined
      if (request.endpoint !== "responses" && !imageOperation) {
        return errorResponse(404, "not_found_error",
          `This model is served by ChatGPT, which Meridian reaches through the Responses and Images APIs only. ${request.route} is not available for it.`, recoveryFor("invalid_request"))
      }

      const inbound = await options.inboundRequest(request.context)
      const rawBody = await inbound.text()
      let parsed: Record<string, unknown> | undefined
      try {
        parsed = asRecord(JSON.parse(rawBody) as unknown)
      } catch {
        parsed = undefined
      }
      if (!parsed) return errorResponse(400, "invalid_request_error", "Request body must be a JSON object", recoveryFor("invalid_request"))
      // A debug capture takes every step below and is answered by the capture
      // at the one point the request would leave for OpenAI (src/proxy/SPEC.md).
      const debugCapture = parseDebugCapture(inbound.headers.get(DEBUG_CAPTURE_HEADER) ?? undefined)
      if (debugCapture.error !== null) return errorResponse(400, "invalid_request_error", debugCapture.error, recoveryFor("invalid_request"))
      if (debugCapture.capture && imageOperation) return errorResponse(400, "invalid_request_error", "Meridian debug capture covers the Responses API only", recoveryFor("invalid_request"))

      const model = typeof parsed.model === "string" ? parsed.model : undefined
      const requestSource = inbound.headers.get("x-meridian-source")?.slice(0, 64) || undefined
      const attribution = request.meridianWarm ? meridianWarmAttribution : readClientAttribution(inbound.headers)
      const turn: ChatGptTurnInfo = { requestId, model, body: parsed, headers: inbound.headers }
      // An image request goes as the client wrote it: the Responses
      // adaptations (forced stream, store=false) mean nothing to that endpoint.
      const adapted = imageOperation
        ? { body: parsed, clientWantsStream: parsed.stream === true, applied: [] }
        : adaptResponsesBody(parsed, { reasoningSummary: options.reasoningSummary?.() })
      const attempts: ChatGptAttempt[] = []
      const fetchResetRetrySeats: string[] = []

      const requestedSpeed = requestedSpeedOfTier(adapted.body)

      const report = (fields: Partial<ChatGptTurnEvent> & { status: number }) => {
        hooks?.onTurn?.({
          requestId, startedAt, requestModel: model ?? null, model: model ?? null, seat: null,
          clientSessionId: request.clientSessionId,
          stream: adapted.clientWantsStream, adaptations: adapted.applied, attempts,
          usage: null, ttfbMs: null, durationMs: now() - startedAt, error: null,
          reasoningSummaryEvents: 0, ...(requestedSpeed ? { requestedSpeed } : {}), ...(requestSource ? { requestSource } : {}), ...attribution,
          ...(fetchResetRetrySeats.length ? { chatGptFetchResetRetries: fetchResetRetrySeats.length, fetchResetRetrySeats } : {}),
          ...(clock ? { stages: clock.snapshot(), ...(clock.clientAddress ? { clientAddress: clock.clientAddress } : {}) } : {}),
          ...fields,
        })
      }
      const fail = (response: Response, error: string) => {
        report({ status: response.status, error })
        return response
      }

      clock?.start("meridian.account")
      const route = options.route?.(turn, request.context) ?? { kind: "pool", excluded: new Set<string>() }
      if (route.kind === "refuse") return fail(route.response, route.error)
      const loanerAllows = route.kind === "pool" ? route.loanerAllows : undefined
      const applyLocalReserve = route.kind !== "pool" || route.loanerTier !== "unrestricted"

      if (hooks?.admit) clock?.start("meridian.admit")
      const refused = await hooks?.admit?.(turn)
      if (refused) return fail(refused, "refused_by_admission")
      clock?.start("meridian.account")

      const refusalBinding = !loanerAllows && request.route === "/v1/responses" && route.kind === "pool" && !route.warm && options.routeRefusalProof
        ? chatGptRefusalBinding(inbound.headers, parsed) : undefined
      const refusalPoolKey = refusalBinding && route.kind === "pool"
        ? chatGptRefusalPoolKey(source.refusalPool?.(refusalBinding.model, route.excluded)) : undefined

      // Serialized once: every seat is offered exactly the same bytes.
      const outbound = JSON.stringify(adapted.body)
      const reasons = new Set<SeatUnavailableReason>()
      const cacheKey = typeof parsed.prompt_cache_key === "string" && parsed.prompt_cache_key ? parsed.prompt_cache_key : undefined
      // A warm has no business spending credits, whatever the policy says.
      const policyOf = (seat: string): ChatGptCreditsPolicy =>
        route.spendCredits === false ? "never" : options.creditsPolicy?.(seat) ?? "never"

      // Every seat this turn may reach, in the owner's order. A pinned seat is
      // tried even when the owner would not pick it: its own credential check
      // below says why it cannot serve, if it cannot.
      const stampedSpent = source.reserveSeats?.(model) ?? []
      const listed = route.kind === "pinned" ? [route.seat] : inOwnerOrder([...source.candidateSeats(model), ...stampedSpent], model)
        .filter(seat => !loanerAllows || loanerAllows(seat))
      // A seat whose plan lacks the model is never asked for it, unless no
      // listed seat's plan has it: then the backend's own refusal answers.
      const lacksModel = new Set(route.kind === "pool" && model && options.planLacksModel
        ? listed.filter(seat => options.planLacksModel!(seat, model)) : [])
      if (!loanerAllows && lacksModel.size === listed.length) lacksModel.clear()
      const routable = route.kind === "pool" ? listed.filter(seat => !route.excluded.has(seat) && !lacksModel.has(seat)) : listed
      if (route.kind === "pool" && listed.some(seat => route.excluded.has(seat))) reasons.add("excluded")
      const anotherSeatHasModel = () => listed.some(seat => !refusesModel(seat, model) && !lacksModel.has(seat))

      // A seat nobody has read yet may be drained already, and the backend
      // would bill its credits without being asked. Read once, bounded,
      // before such a seat is sent work it may not be allowed to pay for.
      let refreshed = false
      const refreshOnce = async () => {
        if (refreshed || !options.refreshCredits) return
        refreshed = true
        await options.refreshCredits()
      }
      if (options.planWindows && routable.some(seat => policyOf(seat) !== "immediately" && options.planWindows!(seat) === null && !observed.has(seat))) {
        await refreshOnce()
      }

      await readStrictReserves(routable.filter(seat => !stampedSpent.includes(seat)), inbound.signal)

      // Plan quota first; a spent plan only as the seat's policy allows. A
      // seat benched for any reason but its plan stays out entirely, and so
      // does one its usage reserve holds back while its plan has quota left.
      // A seat whose plan is spent outright has nothing left to keep, so its
      // credits serve as its policy says. Only a strict reserve holds back a warm.
      releaseRenewedBenches()
      const benched = new Map(exhaustion.snapshot().map(mark => [mark.id, mark.reason]))
      if ([...benched.values()].includes("requires_reauth")) {
        // A local credential's 401 is not evidence against the injected bearer replacing it.
        for (const seat of source.seats(model)) {
          if (seat.injected && benched.get(seat.id) === "requires_reauth") benched.delete(seat.id)
        }
      }
      const planTier: string[] = []
      const immediate: string[] = []
      const reserve: string[] = []
      const reserveHeld = new Map<string, UsageReserveState>()
      const uncertainty = new Set<string>()
      for (const seat of routable) {
        const reason = benched.get(seat)
        if (reason !== undefined && reason !== "quota_spent") { uncertainty.add(seat); reasons.add("quota_exhausted"); continue }
        const planLeft = !stampedSpent.includes(seat) && reason === undefined && !readingSpent(seat)
        const hold = !planLeft ? null : route.warm !== true && applyLocalReserve ? reserveHold(seat) : unpassableHold(seat)
        if (hold) { reasons.add("reserved"); reserveHeld.set(seat, hold); continue }
        if (planLeft) { planTier.push(seat); continue }
        reasons.add("quota_exhausted")
        if (loanerAllows) continue
        if ((reserveRefusedUntil.get(reserveKey(seat, model)) ?? 0) > now()) continue
        const policy = policyOf(seat)
        if (policy === "immediately") immediate.push(seat)
        else if (policy === "reserve") reserve.push(seat)
      }
      const payable = async (candidates: readonly string[]): Promise<string[]> => {
        if (candidates.length === 0) return []
        if (candidates.some(seat => creditsOf(seat) === null)) await refreshOnce()
        return candidates.filter(seat => creditsCanServe(creditsOf(seat)))
      }
      const onCreditsNow = new Set(await payable(immediate))

      // Free-plan seats with quota left, held out of the normal order: they
      // follow every paid seat with plan quota, then come before the seats
      // serving on credits or, under `after-credits`, after the reserve tier.
      const freeSeats = route.kind === "pool" ? route.free ?? new Set<string>() : new Set<string>()
      const lateFree: string[] = []
      const seats = ((): string[] => {
        const eligible = routable.filter(seat => planTier.includes(seat) || onCreditsNow.has(seat))
        const live = route.kind === "pool" && route.order ? inSavedOrder(eligible, route.order) : eligible
        if (loanerAllows) return live
        const freePlan = live.filter(seat => freeSeats.has(seat) && planTier.includes(seat))
        const rest = live.filter(seat => !freePlan.includes(seat))
        let tiers: string[][]
        if (freePlan.length === 0) tiers = [live]
        else if (route.kind === "pool" && route.freeSeatOrder === "after-credits") {
          tiers = [rest]
          lateFree.push(...freePlan)
        } else {
          tiers = [rest.filter(seat => planTier.includes(seat)), freePlan, rest.filter(seat => !planTier.includes(seat))]
        }
        // The seat chosen by room leads its tier. Without that choice the
        // active seat does: a supervisor that moved the pointer wants the next
        // turn there, at the price of a cold cache. Otherwise a conversation
        // stays on the seat holding its prompt-cache prefix while that seat can
        // serve. None lifts a free seat over a paid one.
        const lead = tiers.find(tier => tier.length > 0) ?? []
        const cached = cacheKey ? affinity.get(cacheKey)?.profileId : undefined
        const choose = route.kind === "pool" ? route.choose : undefined
        const leaders = choose
          // Without a session only the affinity knows where the conversation is.
          ? [request.clientSessionId === undefined && cached !== undefined && lead.includes(cached) ? cached
            : choose(lead.filter(seat => !refusesModel(seat, model)), request.clientSessionId)]
          : [route.kind === "pool" ? route.preferred : undefined, cached]
        const first = leaders.find(seat => seat !== undefined && lead.includes(seat))
        const ordered = tiers.flat()
        return first === undefined ? ordered : [first, ...ordered.filter(seat => seat !== first)]
      })()

      const refusals: ChatGptSeatRefusal[] = []
      let settled = false
      const settle = (servedBy: string | null) => {
        if (settled || refusals.length === 0) return
        settled = true
        hooks?.onRefusalsSettled?.({ requestId, refused: refusals, servedBy })
      }
      const failDispatch = (error: "cancelled" | "upstream_unreachable", diagnostic?: ChatGptDispatchDiagnostic) => {
        settle(null)
        const response = errorResponse(502, "api_error", "The ChatGPT upstream could not be reached.",
          recoveryFor(error === "cancelled" ? "cancelled" : "upstream_error"))
        report({ status: response.status, error, ...diagnostic })
        return response
      }

      // The reserve tier: seats under the `reserve` policy whose plan quota is
      // spent but whose credits can still pay, offered only once every seat
      // above has been tried. A seat that already answered this turn is not
      // asked twice, and one that refused a credits turn for this model sits
      // out until its refusal's reset.
      const creditReserve = async (dispatched: ReadonlySet<string>): Promise<string[]> => {
        const held = await payable(reserve.filter(seat => !dispatched.has(seat)))
        return route.kind === "pool" && route.order ? inSavedOrder(held, route.order) : held
      }

      let spent: Response | undefined
      let spentKind: ChatGptFailureKind | undefined
      let modelRefusal: { seat: string; status: number; text: string; headers: Headers } | undefined
      // A seat that refused this model sits it out (MODEL_REFUSAL_MS). It is
      // asked again only when no listed seat may have the model, so a model
      // every seat refuses still gets the backend's own answer, and one that
      // waits on a seat routing keeps out parks without asking again.
      const queue: Array<{ seat: string; onCredits: boolean }> = []
      const sittingOut: Array<{ seat: string; onCredits: boolean }> = []
      const enqueue = (seat: string, onCredits: boolean) => (refusesModel(seat, model) ? sittingOut : queue).push({ seat, onCredits })
      for (const seat of seats) enqueue(seat, onCreditsNow.has(seat))
      const dispatched = new Set<string>()
      const credentialRefused = new Map<string, SeatUnavailableReason>()
      const pushRefused = new Set<string>()
      const askSittingOut = !loanerAllows && !anotherSeatHasModel()
      let reserveQueued = false
      for (let next = 0; ; next++) {
        if (next === queue.length && !reserveQueued) {
          reserveQueued = true
          for (const seat of await creditReserve(dispatched)) enqueue(seat, true)
          for (const seat of lateFree) enqueue(seat, false)
        }
        if (next === queue.length && askSittingOut && dispatched.size === 0 && sittingOut.length > 0) queue.push(sittingOut.shift()!)
        if (next === queue.length) break
        const { seat, onCredits } = queue[next]!
        clock?.start("meridian.account", "credentials")
        let credential = await source.credentials(seat, { model, spendCredits: onCredits })
        // An expired token may have been rotated by its owner since the last
        // read: look once more before giving up on the seat.
        if (!credential.ok && credential.reason === "expired") credential = await source.credentials(seat, { model, reread: true, spendCredits: onCredits })
        if (!credential.ok) { reasons.add(credential.reason); credentialRefused.set(seat, credential.reason); continue }
        clock?.end("meridian.account")
        let authAttemptStartedAt = now()
        dispatched.add(seat)

        let retriedAuth = false
        let retriedReset = false
        for (;;) {
          if (loanerAllows && (!loanerAllows(seat) || onCredits || !planSeatAvailable(seat, model, route.kind === "pool" ? route.loanerTier : undefined) ||
              model !== undefined && options.planLacksModel?.(seat, model))) break
          const { url, headers } = imageOperation
            ? buildCodexImagesRequest(imageOperation, credential.account)
            : buildCodexRequest(adapted.body, credential.account)
          let upstream: Response
          clock?.beginAttempt()
          try {
            if (debugCapture.capture) {
              upstream = await chatGptCaptureResponse({ requestId, provider: "chatgpt", profileId: seat, profileType: "chatgpt", requestedModel: model }, url, headers, outbound)
            } else {
              const init: RequestInit = { method: "POST", headers, body: outbound, redirect: "error", signal: inbound.signal }
              const fetchStartedAt = now()
              try {
                upstream = await timeUpstreamFetch(clock, () => dispatch(url, init))
              } catch (error) {
                if (retriedReset || inbound.signal.aborted || now() - fetchStartedAt > 2_000 ||
                    chatGptFetchDiagnostic(error).errorCode !== "ECONNRESET") throw error
                retriedReset = true
                fetchResetRetrySeats.push(seat)
                upstream = await timeUpstreamFetch(clock, () => dispatch(url, { ...init, keepalive: false }))
              }
            }
          } catch (error) {
            const reason = inbound.signal.aborted ? "cancelled" : "upstream_unreachable"
            return failDispatch(reason, chatGptFetchDiagnostic(error))
          }
          try {
            upstream = stripLoanerTierRefusalHeader(upstream)
            if (!imageOperation) upstream = asEventStream(upstream)
          } catch {
            return failDispatch("upstream_unreachable")
          }

          const sniffed = await sniffChatGptFailure(upstream)
          if (sniffed.sawOutput && clock) noteUpstreamFirstToken(clock)
          const rateLimit = chatGptRateLimitFromHeaders(upstream.headers)
          const stated = chatGptCreditsFromHeaders(upstream.headers)
          const repeatsBench = sniffed.failure?.kind === "rate_limited" && exhaustion.isExhausted(seat) && (limitedUntil.get(seat) ?? 0) > now()
          const statesNews = (rateLimit !== null && !(repeatsBench && chatGptCooldownUntil(rateLimit, now()) !== null)) ||
            (stated !== null && !(repeatsBench && isDeepStrictEqual(stated, observedCredits.get(seat)?.credits)))
          if (statesNews) newestEvidenceAt.set(seat, now())
          if (rateLimit) observed.set(seat, { rateLimit, at: now() })
          if (stated) observedCredits.set(seat, { credits: stated, at: now() })
          attempts.push({ seat, status: upstream.status, failure: sniffed.failure?.kind ?? null })
          const headersOut = forwardHeaders(upstream)

          // Not a seat failure yet not a success: the request itself was
          // refused, and every other seat would refuse it the same way, so
          // no seat is benched and none is tried. Treating it as a success
          // would hand a non-stream client a bogus "stream ended" 502.
          // A refusal of the model itself is the exception: which models a
          // seat may use follows its plan, so the next seat is asked, and
          // this one sits out that model alone.
          if (!sniffed.failure && upstream.status >= 400) {
            const text = await new Response(sniffed.body).text()
            if (isModelRefusal(upstream.status, text)) {
              modelRefusedUntil.set(reserveKey(seat, model), now() + MODEL_REFUSAL_MS)
              modelRefusal = { seat, status: upstream.status, text, headers: headersOut }
              break
            }
            settle(null)
            report({ status: upstream.status, seat, error: "request_refused" })
            return refusalResponse(upstream.status, text, headersOut, "invalid_request")
          }

          if (!sniffed.failure) {
            const until = chatGptCooldownUntil(rateLimit, now())
            if (until !== null) markQuotaBench(seat, until, "quota_spent")
            if (cacheKey) affinity.set(cacheKey, { profileId: seat, requestId: undefined })
            lastServedOnCredits.set(seat, onCredits)
            settle(seat)
            // An image answer is one JSON document with no Responses events
            // to tap: it passes through as the provider sent it.
            if (imageOperation) {
              report({
                status: upstream.status, seat, ttfbMs: now() - startedAt,
                ...(onCredits ? { servedOnCredits: true } : {}),
              })
              return new Response(sniffed.body, { status: upstream.status, headers: headersOut })
            }
            const onDone = (summary: TapSummary) => {
              noteUpstreamTotal(clock)
              if (summary.outcome === "completed" && !summary.interrupted && summary.usage && model !== undefined
                && route.kind === "pool" && !route.loanerTier && !route.warm && !onCredits && !debugCapture.capture) {
                options.served?.({ seat, model, body: outbound, contextTokens: summary.usage.inputTokens }, request.context)
              }
              report({
              status: upstream.status, seat, model: summary.model ?? model ?? null, usage: summary.usage,
              ...(onCredits ? { servedOnCredits: true } : {}),
              ttfbMs: summary.firstOutputAt === null ? null : summary.firstOutputAt - startedAt,
              reasoningSummaryEvents: summary.reasoningSummaryEvents,
              error: summary.interrupted ?? (summary.outcome && summary.outcome !== "completed" ? `response_${summary.outcome}` : null),
              })
            }
            const tapped = tapResponsesStream(annotateResponsesStream(sniffed.body, route.kind === "pinned"), onDone, now)
            if (adapted.clientWantsStream) return new Response(tapped, { status: upstream.status, headers: headersOut })
            const final = await aggregateResponsesStream(tapped)
            if (!final) return errorResponse(502, "api_error", "The ChatGPT stream ended without a final response.", recoveryFor("upstream_error"))
            return new Response(JSON.stringify(final), { status: 200, headers: { "content-type": "application/json" } })
          }

          // A provider-side fault says nothing about this seat; benching
          // healthy accounts during an incident would only deepen it.
          const failureKind = sniffed.failure.kind
          if (failureKind === "transient") {
            settle(null)
            report({ status: upstream.status, seat, error: "transient" })
            const statedWaitMs = parseRetryAfterMs(upstream.headers.get("retry-after"), now())
            return annotateRefusal(new Response(sniffed.body, { status: upstream.status, headers: headersOut }),
              recoveryFor("upstream_error", statedWaitMs === null ? null : now() + statedWaitMs))
          }

          if (failureKind === "requires_reauth" && credential.account.injectedGeneration) {
            await source.rejectInjected?.(seat, credential.account.injectedGeneration)
            // The same access may be pushed again.
            newestEvidenceAt.set(seat, now())
            pushRefused.add(seat)
            reasons.add("requires_reauth")
            void sniffed.body.cancel().catch(() => undefined)
            break
          }
          if (failureKind === "requires_reauth" && !retriedAuth) {
            // Re-read once: the owner may have rotated this token after we read it.
            const fresh = await source.credentials(seat, { model, reread: true, spendCredits: onCredits })
            if (fresh.ok && fresh.account.accessToken !== credential.account.accessToken) {
              void sniffed.body.cancel().catch(() => {})
              credential = fresh
              authAttemptStartedAt = now()
              retriedAuth = true
              continue
            }
          }

          const refusal: ChatGptSeatRefusal = {
            requestId, seat, kind: failureKind, status: upstream.status, repeatsBench,
            until: bench(seat, failureKind, rateLimit), rateLimit, startedAt: authAttemptStartedAt,
          }
          if (failureKind === "rate_limited") limitedUntil.set(seat, Math.max(refusal.until, repeatsBench ? limitedUntil.get(seat) ?? 0 : 0))
          refusals.push(refusal)
          if (onCredits) reserveRefusedUntil.set(reserveKey(seat, model), refusal.until)
          hooks?.onSeatRefused?.(refusal)
          if (failureKind === "requires_reauth") reasons.add("requires_reauth")
          void spent?.body?.cancel().catch(() => {})
          spent = new Response(sniffed.body, { status: upstream.status, headers: headersOut })
          spentKind = failureKind
          break
        }
      }
      settle(null)

      if (loanerAllows) {
        if (modelRefusal) {
          void spent?.body?.cancel().catch(() => {})
          return fail(refusalResponse(modelRefusal.status, modelRefusal.text, modelRefusal.headers, "model_unavailable"), "request_refused")
        }
        if (spent && spentKind !== "requires_reauth") return fail(await annotateRefusal(spent, recoveryFor("loaner_tier")), spentKind ?? "refused")
        void spent?.body?.cancel().catch(() => {})
        return fail(loanerTierResponse(true), "loaner_tier_unavailable")
      }

      // Why each seat this turn could reach did not serve it, and when it
      // may again: what a pool refusal names, as a Claude pool's does.
      const benchedMarks = new Map(exhaustion.snapshot().map(mark => [mark.id, mark]))
      const refusedSeats = new Map(refusals.map(refusal => [refusal.seat, refusal]))
      const unroutable = listed.map((seat): NoRoutableProfile => {
        const named = (reason: NoRoutableReason, resetsAt: number | null, end: Pick<NoRoutableProfile, "ends" | "provenAt"> = {}) =>
          ({ id: options.profileId?.(seat) ?? seat, reason, resetsAt, ...end })
        // A bench stands until the seat's own reset or Meridian's default wait.
        const provenAt = planResetOf(seat)
        if (lacksModel.has(seat)) return named("model_benched", null, { ends: "access_refused" })
        if (route.kind === "pool" && route.excluded.has(seat)) return named("excluded", planResetOf(seat), { ends: options.seatNeeds?.(seat) })
        const refusal = refusedSeats.get(seat)
        if (refusal) return named(refusal.kind === "requires_reauth" ? "logged_out" : "spent", refusal.until, { provenAt })
        if (refusesModel(seat, model)) return named("model_benched", modelRefusedUntil.get(reserveKey(seat, model)) ?? null, { provenAt: null })
        if (pushRefused.has(seat)) return named("spent", planResetOf(seat), { ends: source.expectsPush?.() ? "awaiting_push" : "signed_out" })
        const refusedCredential = credentialRefused.get(seat)
        // The credential's owner renews an expired token; only a refused or missing login needs somebody.
        if (refusedCredential) return named("logged_out", null, refusedCredential === "expired" || refusedCredential === "no_authority" ? { ends: "account_unavailable" } : {})
        const hold = reserveHeld.get(seat)
        if (hold) return named("reserve_held", hold.opensAt, hold.unread ? { ends: "usage_unread" } : {})
        const mark = benchedMarks.get(seat)
        if (mark) return named(mark.reason === "requires_reauth" ? "logged_out" : "spent", mark.until, { provenAt })
        return named("spent", planResetOf(seat))
      })
      if (route.kind === "pool") {
        for (const view of source.seats(model)) {
          if (listed.includes(view.id)) continue
          const reason: NoRoutableReason = view.reason === "disabled" || view.reason === "excluded" ? "excluded"
            : view.reason === undefined || view.reason === "cooling_down" || view.reason === "quota_exhausted" || view.reason === "reserved" ? "spent"
              : "logged_out"
          const ends = reason === "excluded" ? options.seatNeeds?.(view.id) ?? (view.reason === "disabled" ? "account_excluded" : undefined)
            : reason === "logged_out" && (view.reason === "expired" || view.reason === "no_authority") ? "account_unavailable" : undefined
          unroutable.push({ id: options.profileId?.(view.id) ?? view.id, reason, resetsAt: reason === "spent" ? planResetOf(view.id) : null, ends })
        }
      }
      // A pool turn that a seat could take once one frees parks the client:
      // only a pool needing sign-ins everywhere is an error to show instead.
      const parks = route.kind === "pool" && !inbound.signal.aborted && unroutable.some(profile => profile.reason !== "logged_out")

      const statedWaitMs = spent && spentKind !== "requires_reauth" ? parseRetryAfterMs(spent.headers.get("retry-after"), now()) : null
      /** What ends a refusal that is not the pool's own: no seat at all, the pinned seat, or a pool of sign-ins. */
      const ending = (): RefusalRecovery => {
        if (route.kind === "pool" && source.seats().length === 0) return recoveryFor(source.expectsPush?.() ? "awaiting_push" : "no_account")
        const known = route.kind === "pinned" && unroutable[0] ? boundRecovery(unroutable[0]) : poolRecovery(unroutable)
        return known.retry_at === null && statedWaitMs !== null ? recoveryFor(known.reason, now() + statedWaitMs) : known
      }

      // A quota refusal of a pinned seat is returned as the provider sent it,
      // keeping its status and stated wait. A refused credential is not: its
      // body means nothing actionable to the client, the reason below does.
      if (spent && spentKind !== "requires_reauth" && !parks) {
        report({ status: spent.status, error: spentKind ?? "refused" })
        return annotateRefusal(spent, ending())
      }
      void spent?.body?.cancel().catch(() => {})

      if (modelRefusal && !(parks && anotherSeatHasModel())) {
        report({ status: modelRefusal.status, seat: modelRefusal.seat, error: "request_refused" })
        return refusalResponse(modelRefusal.status, modelRefusal.text, modelRefusal.headers, "model_unavailable")
      }

      const fallback = await hooks?.onPoolExhausted?.({ ...turn, reasons })
      if (fallback) return fallback

      const message = source.describeUnavailable(reasons)
      if (refusalBinding && route.kind === "pool" && !inbound.signal.aborted) {
        const input: ChatGptRefusalInput = {
          binding: refusalBinding, poolKey: refusalPoolKey, excluded: route.excluded, listed: new Set(listed), reserveHeld, uncertainty,
          newerSeatEvidence: (seat, at) => (newestEvidenceAt.get(seat) ?? 0) > at ||
            refusesModel(seat, model) || (reserveRefusedUntil.get(reserveKey(seat, model)) ?? 0) > now(),
        }
        const unsent = dispatched.size === 0 && queue.length === 0 && sittingOut.length === 0
        if (!unsent) options.routeRefused?.(input, request.context)
        const proof = unsent ? await options.routeRefusalProof?.(input, request.context, inbound.signal) : undefined
        if (proof && !inbound.signal.aborted) {
          return fail(chatGptNoRoutableResponse({ requestId, profiles: unroutable, now: now(), decidedBy: decidedBy(), attested: { binding: refusalBinding, proof } }),
            "chatgpt_no_routable_account")
        }
      }
      const reserveDetail = reserveHeld.size === 0 ? undefined : `Held back by a usage reserve: ${[...reserveHeld]
        .map(([seat, hold]) => `${options.usageReserve?.(seat)?.profile ?? seat} (${describeUsageReserveHold(hold)})`)
        .join("; ")}. The rest of each window is kept for use elsewhere, so this request was not sent.`
      if (parks) {
        const response = chatGptNoRoutableResponse({
          requestId, profiles: unroutable, now: now(), decidedBy: decidedBy(), detail: reserveDetail, retryAfter: spent?.headers.get("retry-after"),
        })
        const reserveOnly = unroutable.every(profile => profile.reason === "reserve_held" || profile.reason === "excluded")
        return fail(response, reserveDetail && reserveOnly ? "chatgpt_usage_reserve" : "chatgpt_pool_exhausted")
      }
      // No seat at all is a sign-in to do, not an outage to wait out.
      const auth = reasons.has("expired") || reasons.has("requires_reauth") || source.seats().length === 0
      const quota = !auth && reasons.size > 0
        && [...reasons].every(r => r === "quota_exhausted" || r === "cooling_down" || r === "reserved")
      // Every seat left was held back by its usage reserve: a rate limit,
      // named, and timed by the soonest a reserve or a bench lets one back in.
      if (quota && reserveDetail) {
        const benchedUntil = exhaustion.snapshot().filter(mark => routable.includes(mark.id)).map(mark => mark.until)
        const opens = [soonestOpening([...reserveHeld.values()]), ...benchedUntil].filter((at): at is number => at !== null)
        const seconds = retryAfterSeconds({ status: 429, resetAtMs: opens.length > 0 ? Math.min(...opens) : null, now: now() })
        return fail(errorResponse(429, "rate_limit_error", `${message} ${reserveDetail}`, ending(), retryAfterHeaders(seconds), decidedBy()), "chatgpt_usage_reserve")
      }
      const response = auth
        ? errorResponse(401, "authentication_error", message, ending(), {}, decidedBy())
        : quota ? errorResponse(429, "rate_limit_error", message, ending(), {}, decidedBy()) : errorResponse(503, "overloaded_error", message, ending(), {}, decidedBy())
      return fail(response, auth ? "chatgpt_auth_unavailable" : quota ? "chatgpt_quota_exhausted" : "chatgpt_unavailable")
    },
  }
}
