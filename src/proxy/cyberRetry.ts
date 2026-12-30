/**
 * One silent retry of a cyber safeguard refusal on an account holding Cyber
 * Verification Program access, for requests that send
 * `x-meridian-cyber-retry: cvp`. Policy and contract: profiles-routing.spec.md,
 * "A cyber refusal is retried once on a CVP account".
 *
 * Pure parts only: the header, the per-attempt watch the handler fills in,
 * the SSE splice that continues a refused answer with the retry's, the
 * per-conversation affinity, and the refusal log. server.ts owns routing,
 * attempts and I/O.
 *
 * Leaf module: no imports from server.ts or session/.
 */

import { assistantRefusalOf, refusalCategoryOf, type RefusalCategory } from "./errors"
import { errorEnvelope, recoveryFor, type RefusalError } from "./refusal"
import { unclassifiedRefusal } from "./unclassifiedRefusal"

export const CYBER_RETRY_HEADER = "x-meridian-cyber-retry"
export const CYBER_RETRY_CAPABILITY = "cyber-refusal-retry-v1"
/** Every cyber refusal a client receives says what became of its retry (`error.cyber_retry`). */
export const CYBER_RETRY_OUTCOME_CAPABILITY = "cyber-refusal-retry-v2"

/**
 * What a client is told about a cyber refusal's retry: `refused`, a CVP
 * account was asked and refused too; `failed`, one was tried and ended
 * without an answer; `none`, none was tried.
 */
export type CyberRetryOutcome = "refused" | "failed" | "none"

/** What a client is told, from what became of the refusal. */
export function cyberRetryOutcomeOf(outcome: CyberRefusalOutcome): CyberRetryOutcome {
  switch (outcome) {
    case "retried_refused":
    case "not_retried_on_cvp":
      return "refused"
    case "retried_failed":
    case "retried_cut":
    case "not_retried_after_cvp_failure":
      return "failed"
    default:
      return "none"
  }
}

const OUTCOME_LINE = /\n*\[cyber-retry: (?:refused|failed|none)\]$/

/**
 * `error` with its retry outcome: the `cyber_retry` field always, and, for a
 * request that sent the header, the fixed last line `[cyber-retry: <outcome>]`
 * of its message (the only part some clients store). The rest of the message
 * stays as it was; an earlier outcome line is replaced, not repeated.
 */
export function withCyberRetryOutcome<E extends { readonly message?: unknown }>(error: E, outcome: CyberRetryOutcome, line: boolean): E & { cyber_retry: CyberRetryOutcome } {
  if (typeof error.message !== "string") return { ...error, cyber_retry: outcome }
  const message = error.message.replace(OUTCOME_LINE, "")
  return { ...error, message: line ? `${message}\n\n[cyber-retry: ${outcome}]` : message, cyber_retry: outcome }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** An error payload (either shape) restated with `outcome`, when its error is a cyber refusal Meridian marked. */
export function restateCyberRetryPayload(payload: unknown, outcome: CyberRetryOutcome, line: boolean): unknown {
  if (!isObject(payload) || !isObject(payload.error) || !("cyber_retry" in payload.error)) return payload
  return { ...payload, error: withCyberRetryOutcome(payload.error, outcome, line) }
}

/** A JSON error body restated with `outcome`; any other body is returned as it is. */
export function restateCyberRetryBody(text: string, outcome: CyberRetryOutcome, line: boolean): string {
  let payload: unknown
  try { payload = JSON.parse(text) } catch { return text }
  const restated = restateCyberRetryPayload(payload, outcome, line)
  return restated === payload ? text : JSON.stringify(restated)
}

/** SSE frames (without their blank line) with every marked cyber refusal error restated with `outcome`. */
export function restateCyberRetryFrames(frames: readonly string[], outcome: CyberRetryOutcome, line: boolean): string[] {
  return frames.map(raw => {
    const frame = parseFrame(raw)
    if (frame.event !== "error") return raw
    const restated = restateCyberRetryPayload(frame.data, outcome, line)
    return restated === frame.data ? raw : serialize("error", restated)
  })
}

export type CyberRetryHeader = { ok: true; enabled: boolean } | { ok: false; error: string }

/** Read `x-meridian-cyber-retry`: absent is off, `cvp` is on, anything else is refused (400). */
export function parseCyberRetryHeader(value: string | undefined): CyberRetryHeader {
  if (value === undefined) return { ok: true, enabled: false }
  if (value.trim().toLowerCase() === "cvp") return { ok: true, enabled: true }
  return { ok: false, error: `${CYBER_RETRY_HEADER} accepts only "cvp". Omit it to leave refusals as they are.` }
}

/** What reached, or acted for, the client that a second account must never repeat. */
export type CyberShown = "text" | "tool" | "sdk_tool" | "structured"

/** What one attempt of an opted-in request is: the request's own, the retry, or a turn kept on the retry's account. */
export type CyberRole = "first" | "retry" | "affinity"

/** Filled in by the handler while one attempt of an opted-in request runs. */
export interface CyberWatch {
  readonly role: CyberRole
  /** The account the attempt ran on; a later pool attempt overwrites it. */
  profileId?: string
  /** The first thing a retry could not take back. Thinking never sets it. */
  shown?: CyberShown
  /** The refusal row's own category, when the attempt ended in one. */
  refusal?: RefusalCategory
  /** The SDK child started: the attempt is no longer a routing refusal. */
  sdkStarted?: boolean
  /**
   * The request's own first attempt: whether a CVP account other than the
   * refusing one could take a retry now. When it could, the attempt ends at
   * its first cyber refusal (takeFirstCyberRefusal).
   */
  canRetry?: (refusingProfile: string) => boolean
  /** The attempt was ended at its first cyber refusal. */
  stoppedAtFirst?: boolean
}

/** A new attempt on an account resets what the previous one saw. */
export function resetCyberWatch(watch: CyberWatch, profileId: string): void {
  watch.profileId = profileId
  watch.shown = undefined
  watch.refusal = undefined
  watch.sdkStarted = undefined
  watch.stoppedAtFirst = undefined
}

/**
 * Claude Code answers a safeguard refusal itself: within the same query,
 * 55 to 120 ms later, it sends the request again to the same account with a
 * reminder added to the last user message (seen with Claude Code 2.1.354,
 * CLAUDE_CODE_REFUSAL_RETRY_REMINDER below). A second refusal shows the client
 * the refused thinking twice; an answer to it is the refusing account's
 * declined or watered-down version, and the CVP account is never asked. So an
 * attempt a CVP account could retry ends at its first cyber refusal: the
 * refused message's own message_delta, or its assistant row when no stream
 * events come. A subagent's refusal never counts.
 */
export const CLAUDE_CODE_REFUSAL_RETRY_REMINDER = "Your response above was stopped by a safety classifier — this is not a tool or API error. The rest of it was withheld, and tool calls in it that had not finished did not run. Do not produce that content again, even reworded."

/** The cyber refusal one SDK message ends with, if it is one. */
export function firstCyberRefusalOf(message: unknown): { stopDetails: object; text: string | undefined } | null {
  if (typeof message !== "object" || message === null) return null
  const row = message as { type?: unknown; parent_tool_use_id?: unknown; event?: any; message?: any }
  if (row.parent_tool_use_id) return null
  let stopReason: unknown
  let details: unknown
  let text: string | undefined
  if (row.type === "stream_event" && row.event?.type === "message_delta") {
    stopReason = row.event.delta?.stop_reason
    details = row.event.delta?.stop_details
  } else if (row.type === "assistant") {
    stopReason = row.message?.stop_reason
    details = row.message?.stop_details
    const content = row.message?.content
    if (Array.isArray(content)) {
      text = content.filter((block: any) => block?.type === "text" && typeof block.text === "string").map((block: any) => block.text).join("\n") || undefined
    }
  } else {
    return null
  }
  if (stopReason !== "refusal" || typeof details !== "object" || details === null) return null
  return (details as { category?: unknown }).category === "cyber" ? { stopDetails: details, text } : null
}

/**
 * The environment that asks Claude Code not to send a refused request again
 * by itself. After a refusal Claude Code 2.1.354 asks the same model again
 * with its reminder (REFUSAL_RETRY) and then an older model without it
 * (REFUSAL_FALLBACK, claude-opus-4-8 for claude-opus-5-5); only both
 * variables together leave one request (cyber-refusal-real-cli.test.ts). A
 * versioned model id's pin already sets the second (explicitModelPin); a bare
 * alias does not. Neither is documented, so an attempt that sets them still
 * ends at its first refusal.
 */
export const CLAUDE_CODE_REFUSAL_RETRY_OFF: Readonly<Record<string, string>> = {
  CLAUDE_CODE_DISABLE_REFUSAL_RETRY: "1",
  CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: "1",
}

/** Whether this attempt ends at its first cyber refusal instead of letting Claude Code ask the same account again. */
export function stopsAtFirstRefusal(watch: CyberWatch | undefined, profileId: string): boolean {
  return watch?.role === "first" && watch.shown === undefined && !watch.stoppedAtFirst && watch.canRetry?.(profileId) === true
}

/**
 * The cyber refusal `message` ends the attempt with, or null. The message is
 * looked at first, since that costs a type check; only a refusal asks the
 * watch, so `canRetry` (which reads settings and profiles) runs at most once
 * per refusal, never per thinking delta.
 */
export function takeFirstCyberRefusal(watch: CyberWatch | undefined, message: unknown, profileId: string): { stopDetails: object; text: string | undefined } | null {
  if (watch?.role !== "first") return null
  const found = firstCyberRefusalOf(message)
  if (!found || !stopsAtFirstRefusal(watch, profileId)) return null
  watch.stoppedAtFirst = true
  return found
}

/** The error an attempt ended at its first cyber refusal fails with: the CLI's own wording when the row carried it. */
export function firstRefusalError(text: string | undefined): Error {
  const said = text?.trim() || "API Error: the safeguards flagged this message (https://www.anthropic.com/legal/aup)."
  return new Error(`Claude Code returned an error result: ${said}${said.includes("[cyber]") ? "" : "\n\nDetails: `[cyber]`"}`)
}

export function noteCyberShown(watch: CyberWatch | undefined, shown: CyberShown): void {
  if (watch && watch.shown === undefined) watch.shown = shown
}

/**
 * The attempt's refusal, from its newest top-level assistant row: that row's
 * structured category, or none when it is not a refusal (Claude Code's own
 * second try went on after a refusal and ended otherwise). A subagent's row
 * never counts. The CLI's wording is read later, from the answer.
 */
export function noteCyberRefusal(
  watch: CyberWatch | undefined,
  row: Parameters<typeof assistantRefusalOf>[0],
): void {
  if (!watch || row.parent_tool_use_id) return
  watch.refusal = refusalCategoryOf(assistantRefusalOf(row), undefined) ?? undefined
}

/** What a client saw of an attempt, from the frames themselves. */
export type WireShown = "none" | "thinking" | "text" | "tool"

interface Frame {
  readonly raw: string
  readonly event: string | null
  readonly data: any
}

function parseFrame(raw: string): Frame {
  let event: string | null = null
  let data: string | null = null
  for (const line of raw.split(/\r\n|\n|\r/)) {
    if (line === "" || line.startsWith(":")) continue
    const colon = line.indexOf(":")
    if (colon === -1) continue
    const field = line.slice(0, colon)
    let value = line.slice(colon + 1)
    if (value.startsWith(" ")) value = value.slice(1)
    if (field === "event") event = value
    else if (field === "data") data = data === null ? value : `${data}\n${value}`
  }
  let parsed: any = null
  if (data !== null) {
    try { parsed = JSON.parse(data) } catch { parsed = null }
  }
  return { raw, event: event ?? (typeof parsed?.type === "string" ? parsed.type : null), data: parsed }
}

const serialize = (event: string, data: unknown): string => `event: ${event}\ndata: ${JSON.stringify(data)}`

const TERMINAL_EVENTS = new Set(["message_delta", "message_stop", "error"])
const THINKING_BLOCKS = new Set(["thinking", "redacted_thinking"])
const TOOL_BLOCKS = new Set(["tool_use", "server_tool_use", "mcp_tool_use"])
const RANK: Record<WireShown, number> = { none: 0, thinking: 1, text: 2, tool: 3 }
const USAGE_FROM_START = ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "cache_creation"] as const

function blockShown(type: unknown): WireShown {
  if (typeof type !== "string") return "text"
  if (THINKING_BLOCKS.has(type)) return "thinking"
  if (TOOL_BLOCKS.has(type)) return "tool"
  return "text"
}

function more(current: WireShown, next: WireShown): WireShown {
  return RANK[next] > RANK[current] ? next : current
}

/** How an attempt's stream ended, read from its held terminal frames. */
interface Terminal {
  stopReason?: string
  stopDetails?: unknown
  errorMessage?: string
  errorType?: string
  errorCode?: string
  sawDelta: boolean
  sawStop: boolean
  sawError: boolean
}

/**
 * A message that closed with another stop reason was not refused, whatever
 * the error text says: a subagent's refusal reaches the error text but not the
 * client's turn. The CLI's text decides only when no message_delta came.
 */
function refusalOf(terminal: Terminal): { refused: boolean; category: RefusalCategory | null } {
  if (terminal.sawDelta && terminal.stopReason !== "refusal") return { refused: false, category: null }
  const details = terminal.stopDetails
  const category = refusalCategoryOf(
    terminal.stopReason === "refusal" ? { stopDetails: typeof details === "object" && details !== null ? details : null } : null,
    terminal.errorMessage,
  )
  return { refused: terminal.stopReason === "refusal" || category !== null, category }
}

/**
 * An answer ended normally, so nothing more needs holding: a stop other than
 * a refusal or max_tokens (which a failure reports too), or a message_stop
 * with neither a refusal nor an error before it.
 */
function settled(terminal: Terminal): boolean {
  if (terminal.sawError || terminal.stopReason === "refusal") return false
  if (terminal.stopReason !== undefined && terminal.stopReason !== "max_tokens") return true
  return terminal.sawStop
}

function noteTerminal(terminal: Terminal, frame: Frame): void {
  if (frame.event === "message_delta") {
    terminal.sawDelta = true
    terminal.stopReason = frame.data?.delta?.stop_reason ?? undefined
    terminal.stopDetails = frame.data?.delta?.stop_details
  } else if (frame.event === "message_stop") {
    terminal.sawStop = true
  } else if (frame.event === "error") {
    terminal.sawError = true
    const { message, type, code } = frame.data?.error ?? {}
    if (typeof message === "string") terminal.errorMessage = message
    if (typeof type === "string") terminal.errorType = type
    if (typeof code === "string") terminal.errorCode = code
  }
}

export type FirstVerdict = {
  /** The attempt ended in a safeguard refusal. */
  refused: boolean
  /** Its category, from the refusal's details or, without them, the CLI's text. */
  category: RefusalCategory | null
  shown: WireShown
  /** The held frames already went out: the answer ended normally, or content followed them. */
  released: boolean
  /** The error frame that ended the attempt, if one did. */
  error: { type: string | null; code: string | null } | null
}

/** `unavailable`: the retry never started a message, so no account answered it. */
export type RetryOutcome = "served" | "refused" | "failed" | "cut" | "unavailable"

/**
 * Relays the refused attempt (A) and then the retry (B) as one answer.
 *
 * A's frames pass through as they come, except its terminal frames
 * (message_delta, error, message_stop), which are held until A ends. If A was
 * a refusal worth retrying, B continues the same message: B's message_start is
 * dropped when A's went out, and B's block indexes follow A's. B's terminal
 * frames are held too, so a second refusal ends the answer with A's original
 * refusal.
 *
 * Frames are SSE frames without their blank-line terminator; every frame this
 * returns is to be sent followed by one.
 */
export class CyberSplice {
  private readonly heldA: string[] = []
  private readonly terminalA: Terminal = { sawDelta: false, sawStop: false, sawError: false }
  private startedA = false
  private maxIndexA = -1
  private shownA: WireShown = "none"
  private released = false

  private readonly heldB: Frame[] = []
  private readonly terminalB: Terminal = { sawDelta: false, sawStop: false, sawError: false }
  private startedB = false
  private contentB = false
  private releasedB = false
  private shownB: WireShown = "none"
  private readonly openB = new Set<number>()
  private startUsageB: Record<string, unknown> | undefined

  /** One frame of A: what to send now. */
  first(raw: string): string[] {
    const frame = parseFrame(raw)
    if (frame.event === null || frame.event === "ping") return [raw]
    if (TERMINAL_EVENTS.has(frame.event)) {
      noteTerminal(this.terminalA, frame)
      if (this.released) return [raw]
      this.heldA.push(raw)
      if (!settled(this.terminalA)) return []
      this.released = true
      return this.heldA.splice(0)
    }
    const out = this.heldA.length > 0 && !this.released ? this.heldA.splice(0) : []
    if (out.length > 0) this.released = true
    if (frame.event === "message_start") this.startedA = true
    if (frame.event === "content_block_start") {
      const index = frame.data?.index
      if (typeof index === "number") this.maxIndexA = Math.max(this.maxIndexA, index)
      this.shownA = more(this.shownA, blockShown(frame.data?.content_block?.type))
    }
    out.push(raw)
    return out
  }

  firstVerdict(): FirstVerdict {
    const terminal = this.terminalA
    return {
      ...refusalOf(terminal),
      shown: this.shownA,
      released: this.released,
      error: terminal.sawError ? { type: terminal.errorType ?? null, code: terminal.errorCode ?? null } : null,
    }
  }

  /** A's held terminal frames: its answer as it would have ended. */
  firstHeld(): string[] {
    return this.released ? [] : [...this.heldA]
  }

  /** One frame of B: what to send now. */
  retry(raw: string): string[] {
    const frame = parseFrame(raw)
    if (frame.event === null || frame.event === "ping") return [raw]
    if (TERMINAL_EVENTS.has(frame.event)) {
      noteTerminal(this.terminalB, frame)
      if (this.releasedB) return [this.withRetryUsage(frame)]
      this.heldB.push(frame)
      // A normal end goes out at once; only a refusal or a failure waits for the stream to close.
      if (!this.contentB || !settled(this.terminalB)) return []
      this.releasedB = true
      return this.heldB.splice(0).map(held => this.withRetryUsage(held))
    }
    this.contentB = true
    if (frame.event === "message_start") {
      this.startedB = true
      const usage = frame.data?.message?.usage
      if (usage && typeof usage === "object") this.startUsageB = usage
      return this.startedA ? [] : [raw]
    }
    if (frame.event.startsWith("content_block_") && typeof frame.data?.index === "number") {
      const index = frame.data.index + this.offset()
      if (frame.event === "content_block_start") {
        this.openB.add(index)
        this.shownB = more(this.shownB, blockShown(frame.data?.content_block?.type))
      } else if (frame.event === "content_block_stop") {
        this.openB.delete(index)
      }
      return this.offset() === 0 ? [raw] : [serialize(frame.event, { ...frame.data, index })]
    }
    return [raw]
  }

  retryShown(): WireShown {
    return this.shownB
  }

  /** A's ending already went out (a normal end, or content after it). */
  firstReleased(): boolean {
    return this.released
  }

  /** B's normal ending already went out: B answered, whatever the client does next. */
  retryReleased(): boolean {
    return this.releasedB
  }

  /** B's refusal, when it ended in one. */
  retryRefusal(): RefusalCategory | null | undefined {
    const { refused, category } = refusalOf(this.terminalB)
    return refused ? category : undefined
  }

  /**
   * How B ended, and the frames that end the answer. A refused B ends with A's
   * original ending, unless `ownRefusal`: B was not a retry of A's refusal but
   * took over after A failed, so its refusal is the answer.
   *
   * B cut short after A's refusal was that refusal's one retry: its error is
   * a marked cyber refusal (`cyber_retry`, restated by the caller) whose
   * recovery ends the turn, so no client retries the step on a timer. Cut
   * short after anything else it stays an unclassified failure to retry.
   */
  retryEnd(ownRefusal = false): { outcome: RetryOutcome; frames: string[] } {
    if (this.releasedB) return { outcome: this.terminalB.sawError ? "failed" : "served", frames: [] }
    const { refused } = refusalOf(this.terminalB)
    // Every account failed before answering: A's ending stands as it was.
    if (!this.contentB && !refused) return { outcome: "unavailable", frames: this.firstHeld() }
    const closeOpen = [...this.openB].sort((a, b) => a - b)
      .map(index => serialize("content_block_stop", { type: "content_block_stop", index }))
    this.openB.clear()
    if (refused && !ownRefusal && (this.startedA || !this.startedB)) {
      return { outcome: "refused", frames: [...closeOpen, ...this.firstHeld()] }
    }
    const ended = this.terminalB.sawDelta || this.terminalB.sawError || this.terminalB.sawStop
    if (!ended) {
      const open = this.startedA || this.startedB
      const message = "The retried answer ended before it was complete"
      const error: RefusalError = !ownRefusal && refusalOf(this.terminalA).refused
        ? withCyberRetryOutcome({ type: "api_error", message, recovery: recoveryFor("safeguard_refusal") }, "failed", false)
        : { type: "api_error", message, recovery: unclassifiedRefusal(message) }
      return {
        outcome: "cut",
        frames: [
          ...closeOpen,
          ...(open ? [serialize("message_delta", { type: "message_delta", delta: { stop_reason: "max_tokens", stop_sequence: null }, usage: { output_tokens: 0 } })] : []),
          serialize("error", errorEnvelope("anthropic", error)),
          ...(open ? [serialize("message_stop", { type: "message_stop" })] : []),
        ],
      }
    }
    return {
      outcome: refused ? "refused" : this.terminalB.sawError ? "failed" : "served",
      frames: [...closeOpen, ...this.heldB.map(frame => this.withRetryUsage(frame))],
    }
  }

  private offset(): number {
    return this.startedA ? this.maxIndexA + 1 : 0
  }

  /** The client kept A's message_start, so B's input and cache tokens travel on B's final usage. */
  private withRetryUsage(frame: Frame): string {
    if (frame.event !== "message_delta" || !this.startedA || !this.startUsageB) return frame.raw
    const usage = { ...(frame.data?.usage ?? {}) }
    let changed = false
    for (const key of USAGE_FROM_START) {
      if (usage[key] === undefined && this.startUsageB[key] !== undefined) {
        usage[key] = this.startUsageB[key]
        changed = true
      }
    }
    return changed ? serialize("message_delta", { ...frame.data, usage }) : frame.raw
  }
}

/** How often the gap between a refusal and its retry's first frame is kept alive. */
export const CYBER_RETRY_PING_MS = 15_000
let retryPingMs = CYBER_RETRY_PING_MS

/** Test-only: a shorter keepalive in the gap. */
export function __setCyberRetryPingMsForTests(ms: number | undefined): void {
  retryPingMs = ms ?? CYBER_RETRY_PING_MS
}

export function cyberRetryPingMs(): number {
  return retryPingMs
}

let retryFrameForTests: ((frame: string, signal: AbortSignal) => Promise<void>) | undefined

/** Test-only: runs after each frame of a second attempt has gone to the client. */
export function __setCyberRetryFrameForTests(hook: ((frame: string, signal: AbortSignal) => Promise<void>) | undefined): void {
  retryFrameForTests = hook
}

/** A second attempt's frame reached the client; a no-op outside tests. */
export async function cyberRetryFrameSent(frame: string, signal: AbortSignal): Promise<void> {
  await retryFrameForTests?.(frame, signal)
}

let retryGapForTests: (() => Promise<void>) | undefined

/** Test-only: runs between the refused attempt's end and the retry's start. */
export function __setCyberRetryGapForTests(hook: (() => Promise<void>) | undefined): void {
  retryGapForTests = hook
}

/** The moment between a refusal and its retry; a no-op outside tests. */
export async function cyberRetryGap(): Promise<void> {
  await retryGapForTests?.()
}

/** A conversation kept on the account whose retry answered it. */
export interface CyberAffinityEntry {
  readonly profileId: string
  readonly model: string
  /** When the account last served the conversation. */
  readonly servedAt: number
  /** How long its prompt cache stays warm after that. */
  readonly ttlMs: number
}

/** Why an affinity ended: gone cold, another model, a copy that no longer continues, the account unroutable or failing. */
export type CyberAffinityEnd = "cold" | "model" | "not_continuation" | "unroutable" | "account_failure"

/** Remembers a retry this long after its affinity ends, to see refusals on the way back. */
export const CYBER_RETRY_MEMORY_MS = 24 * 60 * 60_000
const CYBER_AFFINITY_LIMIT = 2_000

/**
 * In-memory affinity per conversation key. A restart forgets it: the next
 * refusal is retried once more. Nothing here touches routes or pointers.
 */
export class CyberAffinity {
  private readonly entries = new Map<string, CyberAffinityEntry>()
  private readonly retried = new Map<string, number>()

  /** The live entry for `model`; an entry gone cold, or for another model, ends here. */
  current(key: string, model: string, now: number): { entry?: CyberAffinityEntry; ended?: CyberAffinityEnd } {
    const entry = this.entries.get(key)
    if (!entry) return {}
    if (entry.model !== model) return { ended: this.end(key, "model") }
    if (now - entry.servedAt >= entry.ttlMs) return { ended: this.end(key, "cold") }
    return { entry }
  }

  set(key: string, entry: CyberAffinityEntry): void {
    this.entries.delete(key)
    this.entries.set(key, entry)
    this.retried.delete(key)
    this.retried.set(key, entry.servedAt)
    trim(this.entries)
    trim(this.retried)
  }

  end(key: string, reason: CyberAffinityEnd): CyberAffinityEnd {
    this.entries.delete(key)
    return reason
  }

  /** A retry answered this conversation within the memory window. */
  hadRetry(key: string, now: number): boolean {
    const at = this.retried.get(key)
    if (at === undefined) return false
    if (now - at < CYBER_RETRY_MEMORY_MS) return true
    this.retried.delete(key)
    return false
  }

  /** Test-only. */
  clear(): void {
    this.entries.clear()
    this.retried.clear()
  }
}

function trim<V>(map: Map<string, V>): void {
  while (map.size > CYBER_AFFINITY_LIMIT) {
    const oldest = map.keys().next().value
    if (oldest === undefined) return
    map.delete(oldest)
  }
}

export type CyberRefusalOutcome =
  | "retried_served"
  | "retried_refused"
  | "retried_failed"
  | "retried_cut"
  | "no_cvp_candidate"
  | "not_retried_shown"
  | "not_retried_category"
  | "not_retried_on_cvp"
  | "not_retried_after_cvp_failure"
  | "cancelled"

export const CYBER_REFUSAL_OUTCOMES: readonly CyberRefusalOutcome[] = [
  "retried_served", "retried_refused", "retried_failed", "retried_cut", "no_cvp_candidate",
  "not_retried_shown", "not_retried_category", "not_retried_on_cvp", "not_retried_after_cvp_failure", "cancelled",
]

export interface CyberRefusalEvent {
  readonly at: number
  readonly requestId: string
  readonly sessionKey: string | null
  readonly profile: string | null
  readonly model: string
  readonly mode: "stream" | "non-stream"
  readonly category: string | null
  readonly categorySource: RefusalCategory["source"] | null
  /** What the client had seen of the refused attempt. */
  readonly shown: WireShown | "sdk_tool" | "structured"
  readonly outcome: CyberRefusalOutcome
  readonly servedBy: string | null
  /** The conversation had a retry answered earlier: its refused content went back to the general accounts. */
  readonly afterEarlierRetry: boolean
  /** The refused attempt was ended at its first refusal, before Claude Code asked the same account again. */
  readonly takenAtFirst: boolean
}

const CYBER_REFUSAL_EVENT_LIMIT = 200

/** Counters since start plus the latest events, for GET /profiles/cyber-refusals. */
export class CyberRefusalLog {
  private readonly events: CyberRefusalEvent[] = []
  private readonly counts = new Map<CyberRefusalOutcome, number>()
  private afterEarlierRetry = 0
  private readonly since = Date.now()

  record(event: CyberRefusalEvent): void {
    this.events.push(event)
    if (this.events.length > CYBER_REFUSAL_EVENT_LIMIT) this.events.shift()
    this.counts.set(event.outcome, (this.counts.get(event.outcome) ?? 0) + 1)
    if (event.afterEarlierRetry) this.afterEarlierRetry += 1
  }

  snapshot(): {
    since: number
    refusals: number
    counts: Record<CyberRefusalOutcome, number>
    refusedAgainAfterRetry: number
    events: CyberRefusalEvent[]
  } {
    const counts = Object.fromEntries(CYBER_REFUSAL_OUTCOMES.map(outcome => [outcome, this.counts.get(outcome) ?? 0])) as Record<CyberRefusalOutcome, number>
    return {
      since: this.since,
      refusals: Object.values(counts).reduce((sum, n) => sum + n, 0),
      counts,
      refusedAgainAfterRetry: this.afterEarlierRetry,
      events: [...this.events].reverse(),
    }
  }
}
