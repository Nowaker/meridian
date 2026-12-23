/**
 * History left out of a replay is reported to the client and to the operator:
 * a header, an SSE comment right before `message_start` that is always the
 * final word, a stored log line and telemetry fields.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { installSdkMock } from "./sdkMock"
import { installLoggerMock } from "./loggerMock"
import { installMcpToolsMock } from "./mcpToolsMock"
import { assistantMessage, blockStop, messageDelta, messageStart, messageStop, resolveMockSdkSessionId, textBlockStart, textDelta } from "./helpers"

const OVERFLOW = "Claude Code returned an error result: Prompt is too long"
type Step = object | { fail: string }
/** One script per query; a query without one answers "ok". */
let scripts: Step[][] = []
const prompts: string[] = []

const ANSWER = [messageStart("msg_1"), textBlockStart(0), textDelta(0, "ok"), blockStop(0), messageDelta("end_turn"), messageStop()]

installSdkMock(() => ({
  query: (params: { prompt: unknown; options: Record<string, unknown> }) => (async function* () {
    const parts: unknown[] = []
    if (typeof params.prompt !== "string") for await (const part of params.prompt as AsyncIterable<unknown>) parts.push(part)
    prompts.push(typeof params.prompt === "string" ? params.prompt : JSON.stringify(parts))
    const session_id = resolveMockSdkSessionId(params.options, "omission-session")
    const script = scripts.shift() ?? [
      ...(params.options.includePartialMessages ? ANSWER : []),
      assistantMessage([{ type: "text", text: "ok" }]),
      { type: "result", subtype: "success", is_error: false },
    ]
    for (const step of script) {
      if ("fail" in step) throw new Error(step.fail)
      yield { ...step, session_id }
    }
  })(),
  createSdkMcpServer: () => ({ type: "sdk", name: "test", instance: {} }),
  tool: () => ({}),
}), "history-omission.test.ts")
installLoggerMock(() => ({ claudeLog: () => {}, withClaudeLogContext: (_context: unknown, run: () => unknown) => run() }))
installMcpToolsMock(() => ({ createOpencodeMcpServer: () => ({ type: "sdk", name: "opencode", instance: {} }) }))

const { createProxyServer, clearSessionCache } = await import("../proxy/server")
const { storeSession } = await import("../proxy/session/cache")
const { diagnosticLog, telemetryStore } = await import("../telemetry")
const { formatHistoryOmission } = await import("../proxy/historyOmission")

const BUDGET = "MERIDIAN_REPLAY_BUDGET_TOKENS"
const SECRET = "the-words-of-the-user"
const turn = (index: number) => [
  { role: "user", content: `question ${index} ${SECRET}` },
  { role: "assistant", content: `answer ${index} ${"x".repeat(3_500)}` },
]
const HISTORY = [...Array.from({ length: 10 }, (_, index) => turn(index)).flat(), { role: "user", content: "live question" }]
const HEADERS = { "content-type": "application/json", "x-opencode-session": "ses_omission", "x-request-id": "req-omission" }

const post = async (stream: boolean, messages: unknown[] = HISTORY) => {
  const { app } = createProxyServer({ port: 0, host: "127.0.0.1" })
  const response = await app.fetch(new Request("http://localhost/v1/messages", {
    method: "POST", headers: HEADERS, body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 64, stream, messages }),
  }))
  const text = await response.text()
  const comments = text.split("\n").filter(line => line.startsWith(": meridian-history-omitted "))
  return { response, text, comments, header: response.headers.get("x-meridian-history-omitted"), row: telemetryStore.getRecent({ limit: 1 })[0]! }
}
const omittedIn = (prompt: string) => Number(prompt.match(/\[Meridian: (\d+) earlier messages/)?.[1] ?? 0)
const lines = () => diagnosticLog.getRecent({ limit: 100 }).map(entry => entry.message).filter(message => message.includes("replay_trimmed"))

describe("history left out of a replay", () => {
  const saved = process.env[BUDGET]
  beforeEach(async () => {
    scripts = []
    prompts.length = 0
    process.env[BUDGET] = "5000"
    await clearSessionCache()
    diagnosticLog.clear()
    telemetryStore.clear()
  })
  afterEach(() => {
    if (saved === undefined) delete process.env[BUDGET]
    else process.env[BUDGET] = saved
  })

  it("says nothing when the whole history was sent", async () => {
    process.env[BUDGET] = "50000"
    for (const stream of [false, true]) {
      const { header, comments, row } = await post(stream)
      expect(header).toBeNull()
      expect(comments).toEqual([])
      expect(row.historyOmittedMessages).toBeUndefined()
      await clearSessionCache()
    }
    expect(lines()).toEqual([])
  })

  it("is in the header, the telemetry row and one stored line of counts", async () => {
    const { header, row } = await post(false)
    const messages = omittedIn(prompts[0]!)
    expect(messages).toBeGreaterThan(0)
    expect(header).toBe(`messages=${messages};of=21;tokens=${row.historyOmittedTokens}`)
    expect(row).toMatchObject({ requestId: "req-omission", historyOmittedMessages: messages, historyTrimTries: 1 })
    expect(lines()).toHaveLength(1)
    expect(lines()[0]).toMatch(new RegExp(`^req-omission replay_trimmed session=ses_omission messages=${messages} of=21 bytes=\\d+ tokens=~\\d+ budget=5000 try=1 cause=first_try `))
    expect(lines()[0]).not.toContain(SECRET)
  })

  it("reaches a stream's client before message_start with the last try's value", async () => {
    scripts = [[{ fail: OVERFLOW }]]
    const { text, comments, header, row } = await post(true)
    const [first, last] = prompts.map(omittedIn)
    expect(last!).toBeGreaterThan(first!)
    // The headers left with the first try's value.
    expect(header).toStartWith(`messages=${first};of=21;`)
    expect(comments).toEqual([`: meridian-history-omitted messages=${last};of=21;tokens=${row.historyOmittedTokens}`])
    expect(text.indexOf(comments[0]!)).toBeLessThan(text.indexOf("event: message_start"))
    expect(text.slice(text.indexOf(comments[0]!)).split("\n\n")[1]).toStartWith("event: message_start")
    expect(row).toMatchObject({ historyOmittedMessages: last, historyTrimTries: 2 })
    expect(lines().map(line => line.match(/try=\d cause=\w+/)![0]).sort()).toEqual(["try=1 cause=first_try", "try=2 cause=overflow"])
  })

  it("counts what a non-streamed answer's last try left out", async () => {
    scripts = [[{ fail: OVERFLOW }]]
    const { header } = await post(false)
    expect(header).toStartWith(`messages=${omittedIn(prompts[1]!)};of=21;`)
  })

  describe("is final once message_start was written", () => {
    // Each path that builds a replay: the main one, a resume that was refused, and a model that needs Extra Usage.
    const paths = [
      ["a fresh replay", undefined],
      ["a refused resume", "No message found with message.uuid of: 6f1c0f4e-0a1e-4d61-9a2f-7b0c1d2e3f40"],
      ["a resume without Extra Usage", "extra usage required for 1m"],
    ] as const
    it.each(paths)("on %s", async (_name, refusal) => {
      if (refusal) {
        const prior = HISTORY.slice(0, -1)
        await storeSession("ses_omission", prior, "omission-prior", "/tmp/test", prior.map(() => null))
        scripts.push([{ fail: refusal }])
      }
      // The answer has begun, then the same refusal that shrinks a replay arrives.
      scripts.push([messageStart("msg_1"), { fail: OVERFLOW }], [messageStart("msg_2")])
      const { comments, row } = await post(true)
      expect(prompts).toHaveLength(refusal ? 2 : 1)
      expect(comments).toEqual([`: meridian-history-omitted messages=${omittedIn(prompts.at(-1)!)};of=21;tokens=${row.historyOmittedTokens}`])
      expect(row.historyOmittedMessages).toBe(omittedIn(prompts.at(-1)!))
    })
  })

  it("is on the error a refused request gets, but not in a stream whose headers left", async () => {
    scripts = [[{ fail: OVERFLOW }], [{ fail: OVERFLOW }], [{ fail: OVERFLOW }]]
    const { response, header, row } = await post(false)
    expect(response.status).toBe(400)
    expect(header).toStartWith(`messages=${omittedIn(prompts.at(-1)!)};of=21;`)
    expect(row.historyOmittedMessages).toBe(omittedIn(prompts.at(-1)!))
    scripts = [[{ fail: "Not logged in" }]]
    expect((await post(true)).comments).toEqual([])
  })

  it("has one format for the header and the comment", () => {
    expect(formatHistoryOmission({ messages: 2460, of: 2770, tokens: 1890000.4 })).toBe("messages=2460;of=2770;tokens=1890000")
  })
})
