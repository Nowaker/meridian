/**
 * Prompt-cache keepalive for ChatGPT conversations: which ones are worth a
 * beat, the request a beat repeats, and what is kept in memory for it. The
 * schedule is `cacheKeepalive.ts`, shared with Claude, on a shorter cache.
 *
 * Meridian stores nothing of a ChatGPT conversation, so a beat needs the last
 * request itself: OpenAI caches what a request sent, and only the same bytes
 * read it again. Rationale and measurements are in SPEC.md, "Keepalive".
 *
 * No HTTP and no seat rules: the backend sends a beat (`keepWarm`), the
 * server says which seats may take one.
 */

import type { UsageStep } from "../../telemetry/types"
import { CACHE_KEEPALIVE_PROMPT, CacheKeepaliveScheduler, type CacheBeatRequestOutcome, type CacheKeepaliveBeatOutcome } from "../cacheKeepalive"
import { CHATGPT_CACHE_MS } from "./outlook"
import type { ChatGptUsage } from "./tap"

/** Five minutes before the cache may be gone: a slow tick, a beat under way and a retry fit in. */
export const CHATGPT_KEEPALIVE_INTERVAL_MS = CHATGPT_CACHE_MS - 5 * 60_000
/** A third beat brings next to nothing. */
export const CHATGPT_KEEPALIVE_MAX_BEATS = 2
/** Shorter conversations, by requests answered or tokens, are not worth a beat. */
export const CHATGPT_KEEPALIVE_MIN_REQUESTS = 11
export const CHATGPT_KEEPALIVE_MIN_TOKENS = 50_000
/** All kept requests together; the conversations idle longest go first. */
export const CHATGPT_KEEPALIVE_MAX_BYTES = 200_000_000
const COUNTED_CONVERSATIONS_MAX = 5_000

/** One conversation's last answered request, as it was sent. */
export interface KeptRequest {
  /** The client's id of the conversation. */
  readonly sessionId: string
  readonly seat: string
  readonly model: string
  readonly body: Buffer
  readonly contextTokens: number
}

/** What the backend knows of an answered request. */
export interface ServedRequest {
  readonly seat: string
  readonly model: string
  /** The body as sent to OpenAI. */
  readonly body: string
  readonly contextTokens: number
}

export type PingResult =
  /** Nothing was sent; it may be tried again. */
  | { readonly sent: false; readonly reason: string }
  | { readonly sent: true; readonly status: number; readonly usage: ChatGptUsage | null; readonly model: string | null; readonly error: string | null }

export interface PingReport {
  readonly kept: KeptRequest
  readonly result: PingResult & { readonly sent: true }
  /** Whether it read the conversation from the cache. */
  readonly found: boolean
  readonly startedAt: number
}

/**
 * The conversation a request belongs to when it may be kept warm, and whether
 * the request is a turn of it. Only a client that names its session and would
 * name a parent is understood: of any other nobody can say whether it is a
 * subagent, which rarely comes back.
 */
export function keepableConversation(headers: Headers, body: unknown): { readonly sessionId: string; readonly turn: boolean } | undefined {
  const sessionId = headers.get("x-opencode-session-id")
  if (!sessionId || headers.has("x-opencode-parent-session-id") || headers.has("x-parent-session-id")) return undefined
  const purpose = headers.get("x-meridian-purpose")
  if (purpose !== null && purpose !== "chat") return undefined
  if (typeof body !== "object" || body === null) return undefined
  const { prompt_cache_key: cacheKey, tools, input } = body as Record<string, unknown>
  // A title request carries the session's id and no cache key.
  if (typeof cacheKey !== "string" || cacheKey === "") return undefined
  // A compaction sends the history without tools; what it leaves is another prompt.
  return { sessionId, turn: Array.isArray(tools) && tools.length > 0 && Array.isArray(input) }
}

/** The kept request with a short line after it. No tool may run, and the answer is never read. */
export function pingBody(kept: Pick<KeptRequest, "body">): Record<string, unknown> {
  const body = JSON.parse(kept.body.toString("utf8")) as Record<string, unknown> & { input: unknown[] }
  return {
    ...body,
    input: [...body.input, { type: "message", role: "user", content: [{ type: "input_text", text: CACHE_KEEPALIVE_PROMPT }] }],
    tool_choice: "none",
  }
}

export interface ChatGptKeepaliveOptions {
  readonly enabled: () => boolean
  /** Whether beats start on their own; off, only a client's request starts one. */
  readonly autoBeats: () => boolean
  /** The configured number of beats per idle period. */
  readonly maxBeats: () => number
  readonly ping: (kept: KeptRequest, signal: AbortSignal) => Promise<PingResult>
  readonly sent: (report: PingReport) => void
  readonly maxKeptBytes?: number
  readonly now?: () => number
}

/** A request of a conversation under way. */
export interface KeepableTurn {
  /** It was answered in full. */
  served(request: ServedRequest): void
  /** Its response is over, however it went. */
  ended(): void
}

export class ChatGptKeepalive {
  private readonly scheduler: CacheKeepaliveScheduler<KeptRequest>
  /** Requests answered per conversation, least recently used first. */
  private readonly answered = new Map<string, number>()
  private readonly now: () => number
  private readonly beats = { found: 0, missed: 0, failed: 0 }

  constructor(private readonly options: ChatGptKeepaliveOptions) {
    this.now = options.now ?? Date.now
    this.scheduler = new CacheKeepaliveScheduler<KeptRequest>({
      enabled: options.enabled,
      autoBeats: options.autoBeats,
      maxBeats: () => Math.min(CHATGPT_KEEPALIVE_MAX_BEATS, options.maxBeats()),
      intervalMs: CHATGPT_KEEPALIVE_INTERVAL_MS,
      ttlMs: CHATGPT_CACHE_MS,
      // The kept request is the conversation's prompt until its next turn.
      currentSessionId: kept => kept.sessionId,
      beat: (kept, _sessionId, signal) => this.beat(kept, signal),
      now: this.now,
    })
  }

  /** A turn of `sessionId` arrived. Every call is followed by one `ended`. */
  turnStarted(sessionId: string): KeepableTurn {
    const key = `chatgpt:${sessionId}`
    const startedAt = this.now()
    let kept: KeptRequest | undefined
    let ended = false
    this.scheduler.noteTurnStart(key, startedAt)
    return {
      served: ({ seat, model, body, contextTokens }) => {
        const count = this.count(sessionId)
        if (count < CHATGPT_KEEPALIVE_MIN_REQUESTS || contextTokens < CHATGPT_KEEPALIVE_MIN_TOKENS || !this.options.enabled()) return
        kept = { sessionId, seat, model, contextTokens, body: Buffer.from(body, "utf8") }
      },
      ended: () => {
        if (ended) return
        ended = true
        // An unanswered turn says nothing about what is cached now, so its conversation is dropped.
        if (kept) this.scheduler.noteTurnEnd(key, { recipe: kept, startedAt, tier: "1h" })
        else this.scheduler.noteTurnEnd(key, { recipe: { sessionId, seat: "", model: "", body: Buffer.alloc(0), contextTokens: 0 }, startedAt, tier: "none" })
        this.trim()
      },
    }
  }

  /** The conversation's prompt is about to change: nothing kept of it is worth a beat. */
  forget(sessionId: string): void {
    this.scheduler.forget(`chatgpt:${sessionId}`)
  }

  /** Counts the requests recorded before a restart. */
  restore(steps: readonly UsageStep[]): void {
    for (const { clientSessionId, keepalive } of steps) if (clientSessionId && !keepalive) this.count(clientSessionId)
  }

  tick(): void {
    this.scheduler.tick()
  }

  stop(): void {
    this.scheduler.stop()
  }

  get inFlight(): number {
    return this.scheduler.inFlight
  }

  keysForSession(sessionId: string): string[] {
    return this.scheduler.keysForSession(sessionId)
  }

  beatNow(key: string): Promise<CacheBeatRequestOutcome> {
    return this.scheduler.beatNow(key)
  }

  /** For the settings route: what is kept now, and what became of the beats since the start. */
  status() {
    const kept = this.scheduler.tracked()
    return {
      sessions: kept.length,
      keptBytes: kept.reduce((sum, { recipe }) => sum + recipe.body.byteLength, 0),
      maxKeptBytes: this.options.maxKeptBytes ?? CHATGPT_KEEPALIVE_MAX_BYTES,
      maxBeats: Math.min(CHATGPT_KEEPALIVE_MAX_BEATS, this.options.maxBeats()),
      beats: { ...this.beats },
    }
  }

  private count(sessionId: string): number {
    const count = (this.answered.get(sessionId) ?? 0) + 1
    this.answered.delete(sessionId)
    this.answered.set(sessionId, count)
    if (this.answered.size > COUNTED_CONVERSATIONS_MAX) this.answered.delete(this.answered.keys().next().value!)
    return count
  }

  private trim(): void {
    const kept = this.scheduler.tracked()
    let bytes = kept.reduce((sum, { recipe }) => sum + recipe.body.byteLength, 0)
    const max = this.options.maxKeptBytes ?? CHATGPT_KEEPALIVE_MAX_BYTES
    if (bytes <= max) return
    for (const { key, recipe } of kept.sort((a, b) => a.lastTurnAt - b.lastTurnAt)) {
      this.scheduler.forget(key)
      bytes -= recipe.body.byteLength
      if (bytes <= max) return
    }
  }

  private async beat(kept: KeptRequest, signal: AbortSignal): Promise<CacheKeepaliveBeatOutcome> {
    const startedAt = this.now()
    const result = await this.options.ping(kept, signal)
    if (!result.sent) return "retry"
    const found = result.usage !== null && result.usage.cachedInputTokens >= kept.contextTokens / 2
    this.beats[result.usage === null ? "failed" : found ? "found" : "missed"]++
    this.options.sent({ kept, result, found, startedAt })
    // A refusal ends the pause's beats, and so does a miss: the next one might
    // be paid in full again.
    return found ? "reached" : "stop"
  }
}
