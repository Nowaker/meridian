/** Which ChatGPT conversations are kept warm, when, and how much memory that takes: `proxy/chatgpt/keepalive.ts`. */
import { describe, expect, it } from "bun:test"
import {
  CHATGPT_KEEPALIVE_INTERVAL_MS, CHATGPT_KEEPALIVE_MIN_REQUESTS, ChatGptKeepalive, keepableConversation, pingBody,
  type KeptRequest, type PingReport, type PingResult,
} from "../proxy/chatgpt/keepalive"

const MIN = 60_000
const T0 = Date.UTC(2026, 11, 27)
const BODY = JSON.stringify({ model: "gpt-6.2-sol", service_tier: "priority", input: [{ role: "user", content: "hello" }], tools: [{ name: "read" }], tool_choice: "auto" })
const answer = (cachedInputTokens: number): PingResult => ({ sent: true, status: 200, model: "gpt-6.2-sol", error: null, usage: { inputTokens: 80_010, cachedInputTokens, outputTokens: 5, reasoningTokens: 0 } })
const refused = (status: number, error: string): PingResult => ({ sent: true, status, error, usage: null, model: null })

function setup(options: { maxBeats?: number; maxKeptBytes?: number; results?: PingResult[] } = {}) {
  let now = T0
  let enabled = true
  const pinged: { kept: KeptRequest; minute: number }[] = []
  const reports: PingReport[] = []
  const results = [...options.results ?? []]
  const keepalive = new ChatGptKeepalive({
    enabled: () => enabled, autoBeats: () => true, maxBeats: () => options.maxBeats ?? 7, maxKeptBytes: options.maxKeptBytes, now: () => now,
    ping: async kept => {
      pinged.push({ kept, minute: (now - T0) / MIN })
      return results.shift() ?? answer(80_000)
    },
    sent: report => { reports.push(report) },
  })
  const turn = (sessionId: string, { tokens = 80_000, body = BODY } = {}) => {
    const under = keepalive.turnStarted(sessionId)
    under.served({ seat: "seat-a", model: "gpt-6.2-sol", body, contextTokens: tokens })
    under.ended()
  }
  return {
    keepalive, pinged, reports, turn,
    long: (sessionId: string, over: Parameters<typeof turn>[1] = {}) => { for (let i = 0; i < CHATGPT_KEEPALIVE_MIN_REQUESTS; i++) turn(sessionId, over) },
    /** Ten-second ticks up to `minute`; a beat has settled before the next. */
    async until(minute: number) {
      while (now < T0 + minute * MIN) {
        now += 10_000
        keepalive.tick()
        for (let i = 0; i < 6; i++) await Promise.resolve()
      }
    },
    minutes: () => pinged.map(({ minute }) => minute),
    switchOff: () => { enabled = false },
  }
}

describe("a pause", () => {
  it("gets a beat after 25 minutes and one after 25 more, and then the cache may go", async () => {
    const { long, until, minutes, keepalive } = setup()
    long("s")
    await until(120)
    expect(CHATGPT_KEEPALIVE_INTERVAL_MS).toBe(25 * MIN)
    expect(minutes()).toEqual([25, 50])
    expect(keepalive.status()).toMatchObject({ sessions: 0, keptBytes: 0, maxBeats: 2, beats: { found: 2, missed: 0, failed: 0 } })
  })

  it("starts anew with the next turn, and takes a smaller configured number", async () => {
    const { long, turn, until, minutes } = setup({ maxBeats: 1 })
    long("s")
    await until(30)
    turn("s")
    await until(120)
    expect(minutes()).toEqual([25, 55])
  })

  it.each([["a rate limit", refused(429, "rate_limited")], ["a refused login", refused(401, "requires_reauth")], ["a cache that is gone", answer(0)]])("ends its beats after %s", async (_name, result) => {
    const { long, turn, until, minutes, reports } = setup({ results: [result] })
    long("s")
    await until(120)
    expect(minutes()).toEqual([25])
    expect(reports.map(report => report.found)).toEqual([false])
    turn("s")
    await until(150)
    expect(minutes()).toEqual([25, 145])
  })

  it("tries again after half a minute when nothing was sent, while the cache lives", async () => {
    const { long, until, pinged, reports } = setup({ results: Array.from({ length: 30 }, () => ({ sent: false, reason: "seat_closed" }) as const) })
    long("s")
    await until(60)
    expect(pinged).toHaveLength(10)
    expect(reports).toEqual([])
  })
})

describe("what is kept", () => {
  it("is nothing of a conversation of ten requests or under 50,000 tokens, or with the switch off", async () => {
    const { long, turn, until, pinged, keepalive, switchOff } = setup()
    for (let i = 1; i < CHATGPT_KEEPALIVE_MIN_REQUESTS; i++) turn("few")
    long("small", { tokens: 49_999 })
    expect(keepalive.status().sessions).toBe(0)
    long("s")
    expect(keepalive.status()).toMatchObject({ sessions: 1, keptBytes: BODY.length })
    switchOff()
    await until(60)
    expect(pinged).toEqual([])
    turn("s")
    expect(keepalive.status().sessions).toBe(0)
  })

  it("counts the requests recorded before a restart, beats left out", () => {
    const { keepalive, turn } = setup()
    const step = (keepaliveRow: boolean) => ({
      timestamp: T0, adapter: "chatgpt", profileId: "a", sessionKey: undefined, clientSessionId: "s", keepalive: keepaliveRow, model: "gpt-6.2-sol",
      inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0,
    })
    keepalive.restore([...Array.from({ length: 9 }, () => step(false)), step(true)])
    turn("s")
    expect(keepalive.status().sessions).toBe(0)
    turn("s")
    expect(keepalive.status().sessions).toBe(1)
  })

  it("stays under the limit, the conversation idle longest going first", async () => {
    const { long, until, pinged, keepalive } = setup({ maxKeptBytes: 2 * BODY.length })
    long("old")
    await until(1)
    long("mid")
    await until(2)
    long("new")
    expect(keepalive.status()).toMatchObject({ sessions: 2, keptBytes: 2 * BODY.length })
    await until(30)
    expect(pinged.map(({ kept }) => kept.sessionId)).toEqual(["mid", "new"])
  })

  it("goes when a turn is not answered or the history is compacted", () => {
    const { long, keepalive } = setup()
    long("s")
    keepalive.turnStarted("s").ended()
    expect(keepalive.status().sessions).toBe(0)
    long("s")
    keepalive.forget("s")
    expect(keepalive.status().sessions).toBe(0)
  })
})

it("repeats the last request with one line after it, on the same service tier and without tools", () => {
  const sent = pingBody({ body: Buffer.from(BODY) })
  const { input, ...rest } = JSON.parse(BODY)
  expect(sent).toEqual({ ...rest, tool_choice: "none", input: [...input, { type: "message", role: "user", content: [{ type: "input_text", text: "Reply with OK." }] }] })
})

describe("whose request it is", () => {
  const body = { prompt_cache_key: "s", tools: [{ name: "read" }], input: [] }
  const of = (headers: Record<string, string>, over: object = {}) => keepableConversation(new Headers(headers), { ...body, ...over })

  it("knows a main conversation's turn, and its compaction by the missing tools", () => {
    expect(of({ "x-opencode-session-id": "s" })).toEqual({ sessionId: "s", turn: true })
    expect(of({ "x-opencode-session-id": "s", "x-meridian-purpose": "chat" })?.turn).toBe(true)
    expect(of({ "x-opencode-session-id": "s" }, { tools: undefined })).toEqual({ sessionId: "s", turn: false })
  })

  it("leaves subagents, titles and clients that say nothing of a parent alone", () => {
    expect(of({ "x-opencode-session-id": "s", "x-parent-session-id": "p" })).toBeUndefined()
    expect(of({ "x-opencode-session-id": "s", "x-opencode-parent-session-id": "p" })).toBeUndefined()
    expect(of({ "x-opencode-session-id": "s", "x-meridian-purpose": "subagent" })).toBeUndefined()
    expect(of({ "x-opencode-session-id": "s" }, { prompt_cache_key: undefined })).toBeUndefined()
    expect(of({ "x-session-affinity": "s" })).toBeUndefined()
  })
})
