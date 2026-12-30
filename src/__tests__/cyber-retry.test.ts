/**
 * Pure parts of the cyber refusal retry: the header, the splice that continues
 * a refused answer with the retry's, the affinity and the refusal log.
 */
import { describe, it, expect } from "bun:test"
import {
  CYBER_RETRY_MEMORY_MS,
  CYBER_REFUSAL_OUTCOMES,
  CyberAffinity,
  cyberRetryOutcomeOf,
  restateCyberRetryBody,
  restateCyberRetryFrames,
  withCyberRetryOutcome,
  CyberRefusalLog,
  CyberSplice,
  firstCyberRefusalOf,
  firstRefusalError,
  noteCyberRefusal,
  noteCyberShown,
  stopsAtFirstRefusal,
  takeFirstCyberRefusal,
  parseCyberRetryHeader,
  resetCyberWatch,
  type CyberWatch,
} from "../proxy/cyberRetry"

const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}`
const data = (raw: string) => JSON.parse(raw.slice(raw.indexOf("data: ") + 6))
const eventOf = (raw: string) => raw.slice("event: ".length, raw.indexOf("\n"))

const messageStart = (id: string, usage: Record<string, unknown> = { input_tokens: 10, output_tokens: 1 }) =>
  frame("message_start", { type: "message_start", message: { id, type: "message", role: "assistant", content: [], model: "claude-opus-5-6", usage } })
const blockStart = (index: number, block: Record<string, unknown>) => frame("content_block_start", { type: "content_block_start", index, content_block: block })
const blockDelta = (index: number, delta: Record<string, unknown>) => frame("content_block_delta", { type: "content_block_delta", index, delta })
const blockStop = (index: number) => frame("content_block_stop", { type: "content_block_stop", index })
const cyberDetails = { type: "refusal", category: "cyber", cyber_verification: { type: "inactive", reason: "not_enrolled" } }
const refusalDelta = (details: unknown = cyberDetails) =>
  frame("message_delta", { type: "message_delta", delta: { stop_reason: "refusal", stop_sequence: null, stop_details: details }, usage: { output_tokens: 0 } })
const cliRefusal = (category = "cyber") =>
  frame("error", { type: "error", error: { type: "api_error", message: `Claude Code returned an error result: API Error: Opus 5.6's safeguards flagged this message.\n\nDetails: \`[${category}]\`\n\nRequest ID: req_1` } })
const messageStop = frame("message_stop", { type: "message_stop" })
const endDelta = (usage: Record<string, unknown> = { output_tokens: 20 }) =>
  frame("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage })

/** A refused answer that showed two thinking blocks, as mini's refusals do. */
const thinkingRefusal = [
  messageStart("msg_a"),
  blockStart(0, { type: "thinking", thinking: "", signature: "" }),
  blockDelta(0, { type: "signature_delta", signature: "sig-a0" }),
  blockStop(0),
  blockStart(1, { type: "thinking", thinking: "" }),
  blockStop(1),
  refusalDelta(),
  cliRefusal(),
  messageStop,
]

const answer = [
  messageStart("msg_b", { input_tokens: 4, cache_read_input_tokens: 9000, cache_creation_input_tokens: 300, output_tokens: 1 }),
  blockStart(0, { type: "thinking", thinking: "", signature: "" }),
  blockDelta(0, { type: "signature_delta", signature: "sig-b0" }),
  blockStop(0),
  blockStart(1, { type: "text", text: "" }),
  blockDelta(1, { type: "text_delta", text: "Here is the analysis." }),
  blockStop(1),
  endDelta(),
  messageStop,
]

function feedFirst(splice: CyberSplice, frames: string[]): string[] {
  return frames.flatMap(f => splice.first(f))
}

function feedRetry(splice: CyberSplice, frames: string[]): string[] {
  return frames.flatMap(f => splice.retry(f))
}

describe("parseCyberRetryHeader", () => {
  it("is off without the header and on for cvp, in any case", () => {
    expect(parseCyberRetryHeader(undefined)).toEqual({ ok: true, enabled: false })
    expect(parseCyberRetryHeader("cvp")).toEqual({ ok: true, enabled: true })
    expect(parseCyberRetryHeader(" CVP ")).toEqual({ ok: true, enabled: true })
  })

  it("refuses every other value", () => {
    for (const value of ["", "on", "restricted", "cvp,restricted", "1"]) {
      expect(parseCyberRetryHeader(value).ok).toBe(false)
    }
  })
})

describe("CyberWatch", () => {
  it("keeps the first thing shown and starts over on a new account", () => {
    const watch: CyberWatch = { role: "first" }
    noteCyberShown(watch, "sdk_tool")
    noteCyberShown(watch, "text")
    expect(watch.shown).toBe("sdk_tool")
    resetCyberWatch(watch, "b")
    expect(watch).toEqual({ role: "first", profileId: "b", shown: undefined, refusal: undefined, sdkStarted: undefined, stoppedAtFirst: undefined })
  })
})

describe("the first cyber refusal", () => {
  const delta = (details: unknown, stop = "refusal") => ({ type: "stream_event", event: { type: "message_delta", delta: { stop_reason: stop, stop_details: details } } })
  const row = (details: unknown, parent: string | null = null) => ({
    type: "assistant", parent_tool_use_id: parent,
    message: { stop_reason: "refusal", stop_details: details, content: [{ type: "text", text: "API Error: flagged.\n\nDetails: `[cyber]`" }] },
  })

  it("is read from the message_delta or the assistant row, cyber only, never a subagent's", () => {
    expect(firstCyberRefusalOf(delta(cyberDetails))).toEqual({ stopDetails: cyberDetails, text: undefined })
    expect(firstCyberRefusalOf(row(cyberDetails))?.text).toContain("Details: `[cyber]`")
    expect(firstCyberRefusalOf(delta({ type: "refusal", category: "bio" }))).toBeNull()
    expect(firstCyberRefusalOf(delta(cyberDetails, "end_turn"))).toBeNull()
    expect(firstCyberRefusalOf(delta(null))).toBeNull()
    expect(firstCyberRefusalOf(row(cyberDetails, "toolu_1"))).toBeNull()
    expect(firstCyberRefusalOf({ type: "stream_event", event: { type: "content_block_start" } })).toBeNull()
  })

  it("ends only a first attempt with nothing shown that a CVP account could retry", () => {
    const watch: CyberWatch = { role: "first", canRetry: id => id !== "only-cvp" }
    expect(stopsAtFirstRefusal(watch, "a")).toBe(true)
    expect(stopsAtFirstRefusal(watch, "only-cvp")).toBe(false)
    expect(stopsAtFirstRefusal(undefined, "a")).toBe(false)
    expect(stopsAtFirstRefusal({ role: "retry", canRetry: () => true }, "a")).toBe(false)
    expect(stopsAtFirstRefusal({ role: "first" }, "a")).toBe(false)
    expect(stopsAtFirstRefusal({ ...watch, shown: "text" }, "a")).toBe(false)
    expect(stopsAtFirstRefusal({ ...watch, stoppedAtFirst: true }, "a")).toBe(false)
  })

  it("asks whether a CVP account can retry only once a refusal arrives, never per thinking delta", () => {
    let asked = 0
    const watch: CyberWatch = { role: "first", canRetry: () => { asked++; return true } }
    const thinkingDelta = { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "x" } } }
    for (let i = 0; i < 500; i++) expect(takeFirstCyberRefusal(watch, thinkingDelta, "a")).toBeNull()
    expect(takeFirstCyberRefusal(watch, delta(cyberDetails, "end_turn"), "a")).toBeNull()
    expect(asked).toBe(0)
    expect(takeFirstCyberRefusal(watch, delta(cyberDetails), "a")).toEqual({ stopDetails: cyberDetails, text: undefined })
    expect(asked).toBe(1)
    expect(watch.stoppedAtFirst).toBe(true)
    // Claude Code's second try, if any message of it still arrives, is not taken again.
    expect(takeFirstCyberRefusal(watch, delta(cyberDetails), "a")).toBeNull()
    expect(asked).toBe(1)
    expect(takeFirstCyberRefusal({ role: "retry", canRetry: () => { asked++; return true } }, delta(cyberDetails), "a")).toBeNull()
    expect(asked).toBe(1)
  })

  it("fails with an error the CLI's Details line marks as cyber", () => {
    expect(firstRefusalError(undefined).message).toMatch(/\nDetails: `\[cyber\]`$/)
    expect(firstRefusalError("API Error: flagged.\n\nDetails: `[cyber]`").message).toBe("Claude Code returned an error result: API Error: flagged.\n\nDetails: `[cyber]`")
  })
})

describe("CyberSplice: the refused attempt", () => {
  it("passes content through and holds only the terminal frames", () => {
    const splice = new CyberSplice()
    const sent = feedFirst(splice, thinkingRefusal)
    expect(sent).toEqual(thinkingRefusal.slice(0, 6))
    expect(splice.firstHeld()).toEqual(thinkingRefusal.slice(6))
    expect(splice.firstVerdict()).toEqual({
      refused: true, category: { category: "cyber", source: "structured" }, shown: "thinking", released: false,
      error: { type: "api_error", code: null },
    })
  })

  it("reads a refusal with nothing shown, and one without a message, from the CLI's text", () => {
    const splice = new CyberSplice()
    expect(feedFirst(splice, [": ping", cliRefusal()])).toEqual([": ping"])
    expect(splice.firstVerdict()).toMatchObject({ refused: true, category: { category: "cyber", source: "text" }, shown: "none", released: false })
  })

  it("says what a client saw: text or a tool call", () => {
    const text = new CyberSplice()
    feedFirst(text, [messageStart("m"), blockStart(0, { type: "text", text: "" }), blockStop(0), refusalDelta()])
    expect(text.firstVerdict().shown).toBe("text")
    const tool = new CyberSplice()
    feedFirst(tool, [messageStart("m"), blockStart(0, { type: "thinking", thinking: "" }), blockStop(0), blockStart(1, { type: "tool_use", id: "t", name: "read", input: {} }), refusalDelta()])
    expect(tool.firstVerdict().shown).toBe("tool")
  })

  it("reports another category and a plain answer as they are", () => {
    const other = new CyberSplice()
    feedFirst(other, [messageStart("m"), refusalDelta({ type: "refusal", category: "bio" }), cliRefusal("cyber")])
    expect(other.firstVerdict().category).toEqual({ category: "bio", source: "structured" })
  })

  it("sends a normal ending at once instead of holding it until the stream closes", () => {
    const plain = new CyberSplice()
    expect(feedFirst(plain, answer)).toEqual(answer)
    expect(plain.firstVerdict()).toMatchObject({ refused: false, category: null, released: true, error: null })
    expect(plain.firstReleased()).toBe(true)
    expect(plain.firstHeld()).toEqual([])

    // max_tokens is also how a failure ends, so it waits for what follows.
    const truncated = new CyberSplice()
    const maxTokens = frame("message_delta", { type: "message_delta", delta: { stop_reason: "max_tokens", stop_sequence: null }, usage: { output_tokens: 9 } })
    expect(truncated.first(messageStart("m"))).toHaveLength(1)
    expect(truncated.first(maxTokens)).toEqual([])
    expect(truncated.first(messageStop)).toEqual([maxTokens, messageStop])

    const failed = new CyberSplice()
    const limit = frame("error", { type: "error", error: { type: "rate_limit_error", code: "no_routable_account", message: "No routable Claude account" } })
    feedFirst(failed, [messageStart("m"), maxTokens, limit, messageStop])
    expect(failed.firstHeld()).toEqual([maxTokens, limit, messageStop])
    expect(failed.firstVerdict()).toMatchObject({ refused: false, released: false, error: { type: "rate_limit_error", code: "no_routable_account" } })
  })

  it("takes a message closed with another stop reason as no refusal, whatever the error text says", () => {
    // A subagent's refusal reaches the CLI's error text, not the client's turn.
    const splice = new CyberSplice()
    feedFirst(splice, [
      messageStart("m"),
      frame("message_delta", { type: "message_delta", delta: { stop_reason: "max_tokens", stop_sequence: null }, usage: { output_tokens: 0 } }),
      cliRefusal(),
      messageStop,
    ])
    expect(splice.firstVerdict()).toMatchObject({ refused: false, category: null })
  })

  it("releases held frames if content follows them", () => {
    const splice = new CyberSplice()
    feedFirst(splice, [messageStart("m"), refusalDelta()])
    expect(splice.first(blockStart(0, { type: "text", text: "" }))).toEqual([refusalDelta(), blockStart(0, { type: "text", text: "" })])
    expect(splice.firstVerdict().released).toBe(true)
    expect(splice.firstHeld()).toEqual([])
  })
})

describe("CyberSplice: the retry continues the same answer", () => {
  it("drops the retry's message_start, shifts its blocks after the refused ones and ends with its own terminal", () => {
    const splice = new CyberSplice()
    feedFirst(splice, thinkingRefusal)
    const sent = feedRetry(splice, answer)
    expect(sent.map(eventOf)).toEqual(["content_block_start", "content_block_delta", "content_block_stop", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"])
    expect(sent.slice(0, 6).map(f => data(f).index)).toEqual([2, 2, 2, 3, 3, 3])
    expect(data(sent[1]!).delta).toEqual({ type: "signature_delta", signature: "sig-b0" })
    // The client kept the refused attempt's message_start; the retry's input
    // and cache tokens reach it on the final usage.
    expect(data(sent[6]!).usage).toEqual({ output_tokens: 20, input_tokens: 4, cache_read_input_tokens: 9000, cache_creation_input_tokens: 300 })
    expect(splice.retryReleased()).toBe(true)
    expect(splice.retryEnd()).toEqual({ outcome: "served", frames: [] })
  })

  it("keeps the retry's own message when the refused attempt never opened one", () => {
    const splice = new CyberSplice()
    feedFirst(splice, [cliRefusal()])
    const sent = feedRetry(splice, answer)
    expect(sent).toEqual(answer)
    expect(splice.retryEnd()).toEqual({ outcome: "served", frames: [] })
  })

  it("ends with the original refusal when the retry refuses too", () => {
    const splice = new CyberSplice()
    feedFirst(splice, thinkingRefusal)
    feedRetry(splice, [messageStart("msg_b"), blockStart(0, { type: "thinking", thinking: "" }), blockStop(0), refusalDelta(), cliRefusal(), messageStop])
    expect(splice.retryReleased()).toBe(false)
    expect(splice.retryRefusal()).toEqual({ category: "cyber", source: "structured" })
    expect(splice.retryEnd()).toEqual({ outcome: "refused", frames: thinkingRefusal.slice(6) })
  })

  it("ends with the second attempt's own refusal when it took over after a failure", () => {
    const splice = new CyberSplice()
    feedFirst(splice, [messageStart("msg_a"), frame("error", { type: "error", error: { type: "rate_limit_error", message: "limit" } })])
    const second = [blockStart(0, { type: "thinking", thinking: "" }), blockStop(0), refusalDelta(), cliRefusal(), messageStop]
    feedRetry(splice, [messageStart("msg_b"), ...second])
    const end = splice.retryEnd(true)
    expect(end.outcome).toBe("refused")
    expect(end.frames.map(eventOf)).toEqual(["message_delta", "error", "message_stop"])
    expect(data(end.frames[0]!).delta.stop_details).toEqual(cyberDetails)
  })

  it("gives an honest end when the retry fails after thinking, and closes what it left open", () => {
    const failed = new CyberSplice()
    feedFirst(failed, thinkingRefusal)
    const failure = [
      frame("message_delta", { type: "message_delta", delta: { stop_reason: "max_tokens", stop_sequence: null }, usage: { output_tokens: 0 } }),
      frame("error", { type: "error", error: { type: "api_error", message: "upstream 500" } }),
      messageStop,
    ]
    feedRetry(failed, [messageStart("msg_b"), blockStart(0, { type: "thinking", thinking: "" }), blockStop(0), ...failure])
    const end = failed.retryEnd()
    expect(end.outcome).toBe("failed")
    expect(end.frames.map(eventOf)).toEqual(["message_delta", "error", "message_stop"])

    const cut = new CyberSplice()
    feedFirst(cut, thinkingRefusal)
    feedRetry(cut, [messageStart("msg_b"), blockStart(0, { type: "thinking", thinking: "" })])
    const cutEnd = cut.retryEnd()
    expect(cutEnd.outcome).toBe("cut")
    expect(cutEnd.frames.map(eventOf)).toEqual(["content_block_stop", "message_delta", "error", "message_stop"])
    expect(data(cutEnd.frames[0]!).index).toBe(2)
    expect(data(cutEnd.frames[1]!).delta.stop_reason).toBe("max_tokens")
  })

  it("ends a retry cut short after the refusal as that refusal's one retry, which ends the turn", () => {
    const cut = new CyberSplice()
    feedFirst(cut, thinkingRefusal)
    feedRetry(cut, [messageStart("msg_b"), blockStart(0, { type: "thinking", thinking: "" })])
    const end = cut.retryEnd()
    expect(end.outcome).toBe("cut")
    const error = data(end.frames.find(f => eventOf(f) === "error")!).error
    expect(error.cyber_retry).toBe("failed")
    expect(error.recovery).toEqual({ kind: "request", retry_at: null, reason: "safeguard_refusal" })
    // The caller restates it with the request's outcome; the line comes last.
    const told = restateCyberRetryFrames(end.frames, "failed", true)
    expect(data(told.find(f => eventOf(f) === "error")!).error.message).toBe("The retried answer ended before it was complete\n\n[cyber-retry: failed]")
  })

  it("keeps a second attempt cut short without a refusal before it an ordinary failure to retry", () => {
    const cut = new CyberSplice()
    feedFirst(cut, [messageStart("msg_a"), frame("error", { type: "error", error: { type: "rate_limit_error", message: "limit" } })])
    feedRetry(cut, [messageStart("msg_b"), blockStart(0, { type: "thinking", thinking: "" })])
    const end = cut.retryEnd(true)
    expect(end.outcome).toBe("cut")
    const error = data(end.frames.find(f => eventOf(f) === "error")!).error
    expect(error).not.toHaveProperty("cyber_retry")
    expect(error.recovery).toEqual({ kind: "retry", retry_at: null, reason: "unclassified" })
    expect(restateCyberRetryFrames(end.frames, "failed", true)).toEqual(end.frames)
  })

  it("lets the refusal stand when every CVP account failed before answering", () => {
    const splice = new CyberSplice()
    feedFirst(splice, thinkingRefusal)
    const noAccount = frame("error", { type: "error", error: { type: "rate_limit_error", message: "No routable Claude account" } })
    expect(feedRetry(splice, [": ping", noAccount])).toEqual([": ping"])
    expect(splice.retryEnd()).toEqual({ outcome: "unavailable", frames: thinkingRefusal.slice(6) })
  })

  it("passes keepalives through in both attempts", () => {
    const splice = new CyberSplice()
    expect(splice.first(": ping")).toEqual([": ping"])
    expect(splice.retry(frame("ping", { type: "ping" }))).toEqual([frame("ping", { type: "ping" })])
  })
})

describe("CyberAffinity", () => {
  const entry = (servedAt: number, ttlMs = 60_000) => ({ profileId: "cvp-b", model: "claude-opus-5-6", servedAt, ttlMs })

  it("keeps a conversation while its cache is warm, for its model only", () => {
    const affinity = new CyberAffinity()
    affinity.set("opencode:s1", entry(1_000))
    expect(affinity.current("opencode:s1", "claude-opus-5-6", 30_000).entry?.profileId).toBe("cvp-b")
    expect(affinity.current("opencode:s2", "claude-opus-5-6", 30_000)).toEqual({})
    expect(affinity.current("opencode:s1", "claude-sonnet-5-6", 30_000)).toEqual({ ended: "model" })
    expect(affinity.current("opencode:s1", "claude-opus-5-6", 30_000)).toEqual({})
  })

  it("ends once the cache is cold, and remembers the retry for a while after", () => {
    const affinity = new CyberAffinity()
    affinity.set("k", entry(1_000))
    expect(affinity.current("k", "claude-opus-5-6", 61_000)).toEqual({ ended: "cold" })
    expect(affinity.hadRetry("k", 61_000)).toBe(true)
    expect(affinity.hadRetry("k", 1_000 + CYBER_RETRY_MEMORY_MS)).toBe(false)
  })

  it("ends on request", () => {
    const affinity = new CyberAffinity()
    affinity.set("k", entry(1_000))
    expect(affinity.end("k", "not_continuation")).toBe("not_continuation")
    expect(affinity.current("k", "claude-opus-5-6", 2_000)).toEqual({})
    expect(affinity.hadRetry("k", 2_000)).toBe(true)
  })
})

describe("CyberRefusalLog", () => {
  it("counts every outcome and refusals after an earlier retry, newest event first", () => {
    const log = new CyberRefusalLog()
    const base = {
      requestId: "r", sessionKey: "k", profile: "a", model: "claude-opus-5-6", mode: "stream" as const,
      category: "cyber", categorySource: "structured" as const, shown: "thinking" as const, servedBy: null, takenAtFirst: false,
    }
    log.record({ ...base, at: 1, outcome: "retried_served", servedBy: "b", afterEarlierRetry: false })
    log.record({ ...base, at: 2, outcome: "not_retried_shown", shown: "text", afterEarlierRetry: true })
    const snapshot = log.snapshot()
    expect(snapshot.refusals).toBe(2)
    expect(snapshot.counts.retried_served).toBe(1)
    expect(snapshot.counts.not_retried_shown).toBe(1)
    expect(snapshot.counts.no_cvp_candidate).toBe(0)
    expect(snapshot.refusedAgainAfterRetry).toBe(1)
    expect(snapshot.events.map(e => e.at)).toEqual([2, 1])
  })
})

describe("what a cyber refusal says about its retry", () => {
  const REFUSAL = "API Error: Opus 5.5's safeguards flagged this message.\n\nDetails: `[cyber]`"

  it("tells refused, failed or none from every recorded outcome", () => {
    expect(Object.fromEntries(CYBER_REFUSAL_OUTCOMES.map(outcome => [outcome, cyberRetryOutcomeOf(outcome)]))).toEqual({
      retried_served: "none", retried_refused: "refused", retried_failed: "failed", retried_cut: "failed",
      no_cvp_candidate: "none", not_retried_shown: "none", not_retried_category: "none",
      not_retried_on_cvp: "refused", not_retried_after_cvp_failure: "failed", cancelled: "none",
    })
  })

  it("adds the last line only for a request that sent the header, and replaces an earlier one", () => {
    const error = { type: "invalid_request_error", message: REFUSAL }
    expect(withCyberRetryOutcome(error, "none", false)).toEqual({ ...error, cyber_retry: "none" })
    const told = withCyberRetryOutcome(error, "none", true)
    expect(told.message).toBe(`${REFUSAL}\n\n[cyber-retry: none]`)
    expect(withCyberRetryOutcome(told, "refused", true).message).toBe(`${REFUSAL}\n\n[cyber-retry: refused]`)
    expect(withCyberRetryOutcome(told, "failed", false)).toMatchObject({ message: REFUSAL, cyber_retry: "failed" })
  })

  it("restates only errors Meridian marked as cyber refusals, in either shape", () => {
    const marked = { type: "error", error: withCyberRetryOutcome({ type: "invalid_request_error", message: REFUSAL }, "none", true) }
    expect(JSON.parse(restateCyberRetryBody(JSON.stringify(marked), "refused", true)).error)
      .toMatchObject({ cyber_retry: "refused", message: `${REFUSAL}\n\n[cyber-retry: refused]` })
    const openai = { error: { code: null, ...marked.error } }
    expect(JSON.parse(restateCyberRetryBody(JSON.stringify(openai), "failed", true)).error).toMatchObject({ code: null, cyber_retry: "failed" })
    const other = JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "429" } })
    expect(restateCyberRetryBody(other, "failed", true)).toBe(other)
    expect(restateCyberRetryBody("not json", "failed", true)).toBe("not json")

    const frames = [frame("message_delta", { type: "message_delta", delta: { stop_reason: "refusal" } }), frame("error", marked), frame("message_stop", { type: "message_stop" })]
    const restated = restateCyberRetryFrames(frames, "refused", true)
    expect([restated[0], restated[2]]).toEqual([frames[0]!, frames[2]!])
    expect(eventOf(restated[1]!)).toBe("error")
    expect(data(restated[1]!).error).toMatchObject({ cyber_retry: "refused", message: `${REFUSAL}\n\n[cyber-retry: refused]` })
  })
})

describe("noteCyberRefusal", () => {
  const row = (stop_reason: string | null, details?: unknown, parent: string | null = null) =>
    ({ parent_tool_use_id: parent, message: { stop_reason, ...(details ? { stop_details: details } : {}) } })

  it("follows the attempt's newest top-level row, and ignores a subagent's", () => {
    const watch: CyberWatch = { role: "first" }
    noteCyberRefusal(watch, row("refusal", cyberDetails))
    expect(watch.refusal).toEqual({ category: "cyber", source: "structured" })
    noteCyberRefusal(watch, row("end_turn", undefined, "toolu_subagent"))
    noteCyberRefusal(watch, row("refusal", { type: "refusal", category: "bio" }, "toolu_subagent"))
    expect(watch.refusal).toEqual({ category: "cyber", source: "structured" })
    // Claude Code's own second try went on and ended otherwise (a 429).
    noteCyberRefusal(watch, row("stop_sequence"))
    expect(watch.refusal).toBeUndefined()
  })
})
