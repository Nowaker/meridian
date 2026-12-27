/**
 * Per-request stage clock: where Meridian spent a request's time before the
 * model answered, kept apart from the model's own time.
 *
 * Contract (src/proxy/SPEC.md, "Stage timings"): `meridian.*` stages are
 * disjoint and sequential, so a client may lay them end to end and sum them;
 * `meridian-info.*` entries are totals or overlapping measurements and are
 * never summed. The clock enforces the first rule itself: starting a
 * summable stage closes whichever summable stage is still open.
 *
 * One clock lives for one client request, carried in AsyncLocalStorage so the
 * stages deep in the request path need no extra parameter. Work outside a
 * request (keepalive beats, background refreshes) sees no clock and records
 * nothing.
 */
import { AsyncLocalStorage } from "node:async_hooks"
import { subscribe } from "node:diagnostics_channel"
import type { StageSpan } from "../telemetry/types"
import type { LoadMark } from "./processLoad"
import { upstreamTtftMs } from "../telemetry/stages"

export const STAGE_PREFIX = "meridian."
export const INFO_PREFIX = "meridian-info."

const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/

/** A caller's `x-request-id` when it is 1-128 chars of [A-Za-z0-9._:-]; otherwise undefined. */
export function acceptRequestId(value: string | null | undefined): string | undefined {
  return value && REQUEST_ID.test(value) ? value : undefined
}

const round = (ms: number) => Math.round(ms * 10) / 10

interface OpenStage {
  name: string
  detail?: string
  startedAt: number
}

export class StageClock {
  /** Set by the HTTP layer from the connection; absent off the wire. */
  clientAddress?: string
  /** What the client was already sent: how far it covers (ms since arrival) and how many spans it drew on. Later stages go in stream comments. */
  sent?: { readonly through: number; readonly stages: number; readonly infos: number }
  /** The process's load when the request arrived (processLoad.ts); absent off the wire. */
  loadMark?: LoadMark
  private readonly origin: number
  private readonly done: StageSpan[] = []
  private readonly infos: StageSpan[] = []
  private readonly attemptStarts: number[] = []
  private open: OpenStage | undefined

  constructor(readonly requestId: string, private readonly now: () => number = () => performance.now()) {
    this.origin = now()
  }

  /** Milliseconds since the request arrived. */
  elapsed(): number {
    return this.now() - this.origin
  }

  /** The upstream attempt now running, 1-based; 0 before the first. */
  get attempt(): number {
    return this.attemptStarts.length
  }

  /** Start the next upstream attempt (a seat, an account, a replay). */
  beginAttempt(): number {
    this.closeOpen()
    this.attemptStarts.push(this.elapsed())
    return this.attemptStarts.length
  }

  /**
   * Open a summable stage, closing the one still open. Returns a closer that
   * ends this stage only while it is still the open one.
   */
  start(name: string, detail?: string): () => void {
    this.closeOpen()
    const stage: OpenStage = { name, ...(detail ? { detail } : {}), startedAt: this.now() }
    this.open = stage
    return () => {
      if (this.open === stage) this.closeOpen()
    }
  }

  /** End the open summable stage when it has this name. */
  end(name: string): void {
    if (this.open?.name === name) this.closeOpen()
  }

  /** Record an informational span (never summed) that ends now. */
  info(name: string, durMs: number, detail?: string): void {
    const end = this.elapsed()
    this.infos.push({ name, ...(detail ? { detail } : {}), start: round(end - durMs), dur: round(durMs), attempt: this.attempt })
  }

  /**
   * Split the last finished stage of this attempt named `name` in two, end to
   * end under the same name: its first `firstMs` (capped at the stage) with
   * `firstDetail`, the rest with `restDetail`. The stages stay disjoint and the
   * name's total is unchanged, so rows from before the split still compare.
   */
  splitLast(name: string, firstMs: number, firstDetail: string, restDetail: string): void {
    const at = this.done.findLastIndex(span => span.name === name && span.attempt === this.attempt)
    if (at === -1) return
    const span = this.done[at]!
    const first = round(Math.min(Math.max(0, firstMs), span.dur))
    this.done.splice(at, 1,
      { ...span, detail: firstDetail, dur: first },
      { ...span, detail: restDetail, start: round(span.start + first), dur: round(span.dur - first) })
  }

  /** Rename the last finished stage of this attempt when it carries `from`. */
  relabelLast(from: string, to: string): void {
    const last = this.done.at(-1)
    if (last?.name === from && last.attempt === this.attempt) last.name = to
  }

  /** Finished summable stages, in the order they happened. */
  spans(): StageSpan[] {
    return [...this.done]
  }

  infoSpans(): StageSpan[] {
    return [...this.infos]
  }

  /** Every finished stage, summable first, as stored in telemetry. */
  snapshot(): StageSpan[] {
    return [...this.done, ...this.infos]
  }

  /** Where each attempt started, ms since arrival. */
  attempts(): readonly number[] {
    return this.attemptStarts
  }

  private closeOpen(): void {
    const stage = this.open
    if (!stage) return
    this.open = undefined
    const endedAt = this.now()
    this.done.push({
      name: stage.name,
      ...(stage.detail ? { detail: stage.detail } : {}),
      start: round(stage.startedAt - this.origin),
      dur: round(endedAt - stage.startedAt),
      attempt: this.attempt,
    })
  }
}

type ServerTimingEntry = { name: string; dur?: number; desc?: string }

/**
 * The Server-Timing value for the stages finished so far.
 *
 * Summable entries cover the time from arrival until the provider's response
 * headers (or, when none arrived yet, until the last Meridian stage of the
 * running attempt); `meridian.proxy` holds the part no stage named, so the
 * entries add up to that time exactly. Failed attempts collapse into one
 * `meridian.retry` before the final attempt's own stages.
 */
export function formatServerTiming(clock: StageClock): string {
  clock.sent = undefined
  return renderUnsent(clock)
}

/**
 * The stages finished since the header, for the SSE comment a Claude stream
 * writes once the CLI has started and only the provider is left to wait for
 * (SPEC: proxy -> Stage timings). Undefined while no header went out: that
 * header will carry them.
 */
export function formatUpstreamStartTiming(clock: StageClock): string | undefined {
  return clock.sent ? renderUnsent(clock, "upstream-start") : undefined
}

/** The stages finished since the last batch, for the SSE comment before a Claude stream's `message_start`. */
export function formatPostFlushTiming(clock: StageClock): string {
  return renderUnsent(clock, "message-start")
}

/** Every stage not sent yet, marked sent: batches continue where the previous one stopped. */
function renderUnsent(clock: StageClock, flush?: string): string {
  const { through: since, stages: sentStages, infos: sentInfos } = clock.sent ?? { through: 0, stages: 0, infos: 0 }
  const now = clock.elapsed()
  const attempts = clock.attempts()
  const final = attempts.length
  const spans = clock.spans()
  const infos = clock.infoSpans()
  const unsent = new Set(spans.slice(sentStages))
  const before = spans.filter(span => span.attempt === 0)
  const finalSpans = final > 0 ? spans.filter(span => span.attempt === final) : []
  const headers = [...finalSpans].reverse().find(span => span.name === "meridian.upstream.headers")
  const cutoff = Math.max(since, headers
    ? headers.start + headers.dur
    : final > 0
      ? Math.max(attempts[final - 1]!, ...finalSpans.map(span => span.start + span.dur))
      : Math.max(0, ...before.map(span => span.start + span.dur)))
  const retry = final > 1 ? Math.max(0, attempts[final - 1]! - Math.max(attempts[0]!, since)) : 0
  const counted = [...before, ...finalSpans].filter(span => unsent.has(span) && span.start + span.dur <= cutoff + 0.05)
  const named = counted.reduce((sum, span) => sum + span.dur, 0) + retry
  const proxy = round(Math.max(0, cutoff - since - named))

  const entry = (span: StageSpan): ServerTimingEntry => ({ name: span.name, dur: span.dur, ...(span.detail ? { desc: span.detail } : {}) })
  const out: ServerTimingEntry[] = [
    ...counted.filter(span => span.attempt === 0).map(entry),
    ...(proxy > 0 ? [{ name: "meridian.proxy", dur: proxy }] : []),
    ...(retry > 0 ? [{ name: "meridian.retry", dur: round(retry) }] : []),
    ...counted.filter(span => span.attempt !== 0).map(entry),
    ...infos.slice(sentInfos).filter(span => span.attempt === final).map(entry),
    { name: "meridian-info.total", dur: round(now) },
    ...(final > 1 ? [{ name: "meridian-info.attempts", desc: String(final) }] : []),
    { name: "meridian-info.flush", desc: flush ?? (headers ? "upstream-headers" : "before-upstream") },
  ]
  clock.sent = { through: cutoff, stages: spans.length, infos: infos.length }
  return serializeTiming(out)
}

function serializeTiming(entries: readonly ServerTimingEntry[]): string {
  return entries.map(({ name, dur, desc }) =>
    `${name}${dur !== undefined ? `;dur=${dur}` : ""}${desc !== undefined ? `;desc="${desc.replace(/["\\]/g, "")}"` : ""}`).join(", ")
}

/** The SSE comment carrying stage timings; parsers that do not know it skip it. */
export function serverTimingComment(timing: string): string {
  return `: meridian-server-timing ${timing}\n\n`
}

/** The model's time to first token, for the comment written before the first content delta; undefined when not measured. */
export function formatFirstTokenTiming(clock: StageClock): string | undefined {
  const ttft = [...clock.infoSpans()].reverse().find(span => span.name === "meridian-info.upstream.ttft")
  return ttft ? serializeTiming([{ name: ttft.name, dur: ttft.dur }]) : undefined
}

/** `response` with this request's Server-Timing and `x-request-id`; rebuilt only when its headers are immutable. */
export function withStageHeaders(response: Response, clock: StageClock): Response {
  const timing = formatServerTiming(clock)
  try {
    response.headers.set("server-timing", timing)
    response.headers.set("x-request-id", clock.requestId)
    return response
  } catch (error) {
    if (!(error instanceof TypeError)) throw error
    const headers = new Headers(response.headers)
    headers.set("server-timing", timing)
    headers.set("x-request-id", clock.requestId)
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
  }
}

/** The telemetry fields a request's clock supplies to its metric row. */
export function stageTelemetry(clock: StageClock | undefined): { stages?: StageSpan[]; upstreamTtftMs?: number; clientAddress?: string } {
  if (!clock) return {}
  const stages = clock.snapshot()
  const ttft = upstreamTtftMs(stages)
  return {
    ...(stages.length > 0 ? { stages } : {}),
    ...(ttft !== undefined ? { upstreamTtftMs: ttft } : {}),
    ...(clock.clientAddress ? { clientAddress: clock.clientAddress } : {}),
  }
}

/** Metric names of a Server-Timing value, in order. */
export function parseServerTimingNames(value: string): string[] {
  return value.split(",").map(part => part.trim().split(";", 1)[0]!).filter(Boolean)
}

const requestClocks = new AsyncLocalStorage<StageClock>()

export function currentStageClock(): StageClock | undefined {
  return requestClocks.getStore()
}

export function runWithStageClock<T>(clock: StageClock, fn: () => T): T {
  return requestClocks.run(clock, fn)
}

const noop = () => {}

/** Open a summable stage on the current request's clock; a no-op outside a request. */
export function stageStart(name: string, detail?: string): () => void {
  return currentStageClock()?.start(name, detail) ?? noop
}

/** Time `fn` as one summable stage of the current request. */
export async function timeStage<T>(name: string, fn: () => Promise<T>, detail?: string): Promise<T> {
  const end = stageStart(name, detail)
  try {
    return await fn()
  } finally {
    end()
  }
}

// --- Claude SDK stages -----------------------------------------------------
//
// The Claude request leaves from the SDK's CLI subprocess, out of Meridian's
// sight, so its stages come from the SDK's own messages: `sdk.spawn` runs from
// query() to the CLI's init message (process start, its credential read);
// `upstream.headers` from init to `message_start`, the first event Anthropic
// sends after its response headers; the model's first token is the first
// `content_block_delta`, measured from init, the closest observable moment to
// the request being sent. Without partial messages there are no stream events,
// so no headers stage is claimed and generation is never billed to Meridian.

export interface SdkStageObserver {
  begin(): void
  observe(message: unknown): void
  finish(): void
}

const idleObserver: SdkStageObserver = { begin: noop, observe: noop, finish: noop }

export function sdkStageObserver(clock: StageClock | undefined, partialMessages: boolean): SdkStageObserver {
  if (!clock) return idleObserver
  let startedAt: number | undefined
  let initAt: number | undefined
  let headersSeen = false
  let contentSeen = false
  return {
    begin() {
      startedAt = clock.elapsed()
      clock.start("meridian.sdk.spawn")
    },
    observe(message) {
      if (startedAt === undefined || contentSeen) return
      const { type, subtype, event } = message as { type?: unknown; subtype?: unknown; event?: { type?: unknown } }
      if (initAt === undefined && type === "system" && subtype === "init") {
        initAt = clock.elapsed()
        clock.end("meridian.sdk.spawn")
        if (partialMessages) clock.start("meridian.upstream.headers")
        return
      }
      if (type === "system") return
      clock.end("meridian.sdk.spawn")
      if (type !== "stream_event") return
      if (!headersSeen && event?.type === "message_start") {
        headersSeen = true
        clock.end("meridian.upstream.headers")
      } else if (event?.type === "content_block_delta") {
        contentSeen = true
        clock.info("meridian-info.upstream.ttft", clock.elapsed() - (initAt ?? startedAt))
      }
    },
    finish() {
      if (startedAt === undefined) return
      clock.end("meridian.sdk.spawn")
      clock.end("meridian.upstream.headers")
      clock.info("meridian-info.upstream.total", clock.elapsed() - startedAt)
      startedAt = undefined
    },
  }
}

// --- Upstream fetch timing -------------------------------------------------
//
// Node's fetch (undici) publishes per-request diagnostics channels. A fetch
// made inside `timeUpstreamFetch` is matched to its clock at creation, so the
// request-written and response-headers moments are the transport's own. Where
// no channel fires (Bun, a test double), headers end when fetch resolves and
// no connect stage is claimed.

interface FetchScope {
  clock: StageClock
  wrote: boolean
  sawHeaders: boolean
}

const fetchScopes = new AsyncLocalStorage<FetchScope>()
const undiciRequests = new WeakMap<object, FetchScope>()
let channelsInstalled = false

function requestOf(message: unknown): object | undefined {
  const request = (message as { request?: unknown } | null)?.request
  return typeof request === "object" && request !== null ? request : undefined
}

/** When the running attempt's request finished going out: connect's end, else headers' start. */
function requestSentAt(clock: StageClock): number | undefined {
  const own = clock.spans().filter(span => span.attempt === clock.attempt)
  const connect = own.find(span => span.name === "meridian.upstream.connect")
  if (connect) return connect.start + connect.dur
  return own.find(span => span.name === "meridian.upstream.headers")?.start
}

/** The model's first output token just arrived: its time from the request being sent. */
export function noteUpstreamFirstToken(clock: StageClock): void {
  const sentAt = requestSentAt(clock)
  if (sentAt !== undefined) clock.info("meridian-info.upstream.ttft", clock.elapsed() - sentAt)
}

/** The upstream response ended: the running attempt's time from its start. */
export function noteUpstreamTotal(clock: StageClock | undefined): void {
  const startedAt = clock?.attempts().at(-1)
  if (clock && startedAt !== undefined) clock.info("meridian-info.upstream.total", clock.elapsed() - startedAt)
}

function installUndiciChannels(): void {
  if (channelsInstalled) return
  channelsInstalled = true
  subscribe("undici:request:create", (message) => {
    const scope = fetchScopes.getStore()
    const request = requestOf(message)
    if (scope && request && !undiciRequests.has(request)) undiciRequests.set(request, scope)
  })
  subscribe("undici:request:bodySent", (message) => {
    const request = requestOf(message)
    const scope = request ? undiciRequests.get(request) : undefined
    if (!scope || scope.wrote) return
    scope.wrote = true
    scope.clock.start("meridian.upstream.headers")
  })
  subscribe("undici:request:headers", (message) => {
    const request = requestOf(message)
    const scope = request ? undiciRequests.get(request) : undefined
    if (!scope || scope.sawHeaders) return
    scope.sawHeaders = true
    scope.clock.end("meridian.upstream.headers")
  })
}

/**
 * Run one upstream fetch as the connect and headers stages of the current
 * attempt. Connect runs until the request is written; headers until the
 * provider's response headers arrive.
 */
export async function timeUpstreamFetch<T>(clock: StageClock | undefined, fetch: () => Promise<T>): Promise<T> {
  if (!clock) return fetch()
  installUndiciChannels()
  const scope: FetchScope = { clock, wrote: false, sawHeaders: false }
  clock.start("meridian.upstream.connect")
  try {
    return await fetchScopes.run(scope, fetch)
  } finally {
    if (!scope.wrote) {
      // The transport said nothing: the whole call is the headers stage.
      clock.end("meridian.upstream.connect")
      clock.relabelLast("meridian.upstream.connect", "meridian.upstream.headers")
    } else if (!scope.sawHeaders) {
      clock.end("meridian.upstream.headers")
    }
  }
}
