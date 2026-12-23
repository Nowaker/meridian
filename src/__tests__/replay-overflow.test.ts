/**
 * A replay the model refuses as too long is cut by what the refusal counted,
 * so the second try fits and keeps nearly all that can.
 *
 * The fake model counts the way real ones do: a fixed cost for the system
 * prompt, and 2.3 characters per token (measured on 370 replays), which is more
 * tokens than Meridian's estimate. It refuses in the bundled CLI's shapes: a
 * synthetic "Prompt is too long" to the SDK, Anthropic's counts only in the
 * transcript (bundled-cli-context-window.test.ts pins that against the CLI).
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { installSdkMock } from "./sdkMock"
import { installLoggerMock } from "./loggerMock"
import { installMcpToolsMock } from "./mcpToolsMock"
import * as models from "../proxy/models"
import { assistantMessage, blockStop, messageDelta, messageStop, resolveMockSdkSessionId, streamEvent, textBlockStart, textDelta } from "./helpers"

let window = 200_000
let charsPerToken = 2.3
const SYSTEM = "s".repeat(80_000)
const count = (prompt: string) => Math.round((prompt.length + SYSTEM.length) / charsPerToken)

let prompts: string[] = []
/** Errors the next queries fail with before the model sees the prompt. */
let failures: string[] = []
let writesCounts: boolean | "cut-off" = true

installSdkMock(() => ({
  query: (params: { prompt: unknown; options: Record<string, any> }) => (async function* () {
    const parts: string[] = []
    if (typeof params.prompt === "string") parts.push(params.prompt)
    else for await (const part of params.prompt as AsyncIterable<any>) {
      const content = part.message.content
      // A document counts for what it holds.
      for (const block of typeof content === "string" ? [{ text: content }] : content) parts.push(block.text ?? (block.type === "document" ? block.source.data : ""))
    }
    const prompt = parts.join("\n")
    prompts.push(prompt)
    const failure = failures.shift()
    if (failure) throw new Error(failure)
    const session_id = resolveMockSdkSessionId(params.options, "overflow-session")
    const tokens = count(prompt)
    if (tokens > window) {
      const refusal = { type: "assistant", uuid: crypto.randomUUID(), parent_tool_use_id: null, error: "invalid_request",
        message: { id: "refusal", type: "message", role: "assistant", model: "<synthetic>", stop_reason: "stop_sequence", usage: { input_tokens: 0, output_tokens: 0 },
          content: [{ type: "text", text: "Prompt is too long" }] } }
      if (writesCounts) {
        const project = join(params.options.env.CLAUDE_CONFIG_DIR, "projects", "-any-project")
        mkdirSync(project, { recursive: true })
        writeFileSync(join(project, `${params.options.sessionId}.jsonl`), [
          { type: "user", message: { role: "user", content: `${prompt.slice(0, 200_000)} prompt is too long: 9 tokens > 1 maximum` } },
          { ...refusal, isApiErrorMessage: true, errorDetails: `400 ${JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: `prompt is too long: ${tokens} tokens > ${window} maximum` } })}` },
          { type: "last-prompt" },
        ].map(line => JSON.stringify(line)).join("\n").slice(0, writesCounts === "cut-off" ? -60 : undefined))
      }
      yield { ...refusal, session_id }
      yield { type: "result", subtype: "success", is_error: true, result: "Prompt is too long", terminal_reason: "prompt_too_long", usage: { input_tokens: 0, output_tokens: 0 }, session_id }
      throw new Error("Claude Code returned an error result: Prompt is too long")
    }
    const usage = { input_tokens: tokens, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 }
    const answer = assistantMessage([{ type: "text", text: "the answer" }])
    for (const event of [
      ...(params.options.includePartialMessages ? [streamEvent({ type: "message_start", message: { ...answer.message, id: "msg_1", content: [], stop_reason: null, usage } }), textBlockStart(0), textDelta(0, "the answer"), blockStop(0), messageDelta("end_turn"), messageStop()] : []),
      { ...answer, message: { ...answer.message, usage } },
      { type: "result", subtype: "success", is_error: false, usage },
    ]) yield { ...event, session_id }
  })(),
  createSdkMcpServer: () => ({ type: "sdk", name: "test", instance: {} }),
  tool: () => ({}),
}), "replay-overflow.test.ts")
installLoggerMock(() => ({ claudeLog: () => {}, withClaudeLogContext: (_context: unknown, run: () => unknown) => run() }))
installMcpToolsMock(() => ({ createOpencodeMcpServer: () => ({ type: "sdk", name: "opencode", instance: {} }) }))

const { createProxyServer, clearSessionCache } = await import("../proxy/server")
const { storeSession } = await import("../proxy/session/cache")

type Message = { role: string; content: unknown }
const OBJECTIVE = { role: "user", content: "the objective" }
const LIVE = { role: "user", content: "the live question" }
const turn = (index: number): Message[] => [
  { role: "user", content: `question ${index}` },
  { role: "assistant", content: [{ type: "tool_use", id: `call_${index}`, name: "read", input: { path: `file-${index}` } }] },
  { role: "user", content: [{ type: "tool_result", tool_use_id: `call_${index}`, content: `result ${index} ${"r".repeat(3_000)}` }] },
  { role: "assistant", content: `reply ${index}` },
]
const historyOf = (turns: number, live: Message = LIVE): Message[] => [OBJECTIVE, ...Array.from({ length: turns }, (_, index) => turn(index)).flat(), live]

/** The same conversation later: the live question was answered, and turns `from` to `to` followed. */
const later = (history: Message[], from: number, to: number): Message[] =>
  [...history, { role: "assistant", content: "the answer" }, ...historyOf(to).slice(1 + from * 4)]

let root = ""
const app = () => createProxyServer({ port: 0, host: "127.0.0.1", profiles: [{ id: "only", claudeConfigDir: root }], defaultProfile: "only" }).app
const post = async (target: ReturnType<typeof app>, messages: Message[], stream = false, session = "ses_overflow", model = "claude-sonnet-4-6", headers: Record<string, string> = { "x-opencode-session": session }) => {
  const response = await target.fetch(new Request("http://localhost/v1/messages", {
    method: "POST", headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ model, max_tokens: 64, stream, system: SYSTEM, messages }),
  }))
  const text = await response.text()
  return { status: response.status, text }
}
/** What the last try sent: it fits, and holds at least this share of the window. */
const expectNearlyFull = (prompt: string, share: number) => {
  expect(count(prompt)).toBeLessThanOrEqual(window)
  expect(count(prompt)).toBeGreaterThan(window * share)
  expect(prompt).toContain("the objective")
  expect(prompt).toContain("the live question")
  // The kept part is contiguous up to the live question, and no result lost its call.
  const kept = [...prompt.matchAll(/question (\d+)\b/g)].map(match => Number(match[1]))
  expect(kept).toEqual(Array.from({ length: kept.length }, (_, index) => kept[0]! + index))
  expect([...prompt.matchAll(/result (\d+) r/g)].map(match => Number(match[1]))).toEqual(kept)
}

describe("a replay the model refuses as too long", () => {
  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "meridian-replay-overflow-")))
    prompts = []
    failures = []
    writesCounts = true
    window = 200_000
    charsPerToken = 2.3
    await clearSessionCache()
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it("does not cut a history that fits", async () => {
    const history = historyOf(110)
    expect((await post(app(), history)).status).toBe(200)
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).not.toContain("were omitted")
    expect(count(prompts[0]!)).toBeGreaterThan(window * 0.85)
  })

  describe.each([false, true])("with counts (stream=%p)", (stream) => {
    it("fits on the second try and keeps nearly all that can fit", async () => {
      const { status, text } = await post(app(), historyOf(400), stream)
      expect(status).toBe(200)
      expect(prompts).toHaveLength(2)
      expect(count(prompts[0]!)).toBeGreaterThan(window)
      expectNearlyFull(prompts[1]!, 0.85)
      expect(text).toContain("the answer")
      expect(text).not.toContain("Prompt is too long")
    })

    it("does so with media in the live turn", async () => {
      const live = { role: "user", content: [{ type: "text", text: "the live question" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "aGVsbG8=" } }] }
      expect((await post(app(), historyOf(400, live), stream)).status).toBe(200)
      expect(prompts).toHaveLength(2)
      expectNearlyFull(prompts[1]!, 0.85)
    })

    it.each([
      ["a refused resume", "No message found with message.uuid of: 6f1c0f4e-0a1e-4d61-9a2f-7b0c1d2e3f40"],
      ["a resume without Extra Usage", "extra usage required for 1m"],
    ])("does so for the replay after %s", async (_name, refusal) => {
      const prior = historyOf(400).slice(0, -1)
      await storeSession("only:ses_overflow", prior, "overflow-prior", "/tmp/test", prior.map(() => null))
      failures = [refusal]
      const { status, text } = await post(app(), [...prior, LIVE], stream)
      expect(status).toBe(200)
      expect(prompts).toHaveLength(3)
      expectNearlyFull(prompts[2]!, 0.85)
      expect(text).toContain("the answer")
      expect(text).not.toContain("Prompt is too long")
    })
  })

  describe("once it has seen how the conversation counts", () => {
    /** Replay again: the client went on, and the session it had is gone. */
    const again = async (target: ReturnType<typeof app>, history: Message[], session?: string, model?: string, headers?: Record<string, string>) => {
      await clearSessionCache()
      prompts = []
      expect((await post(target, history, false, session, model, headers)).status).toBe(200)
      return prompts
    }

    it.each([["a refusal", 400, false], ["a replay that fitted", 110, false], ["a streamed answer", 110, true]] as const)("cuts the next replay right the first time, learned from %s", async (_name, turns, stream) => {
      const target = app()
      const first = historyOf(turns)
      expect((await post(target, first, stream)).status).toBe(200)
      const second = later(first, turns, 450)
      const tries = await again(target, second)
      expect(tries).toHaveLength(1)
      expectNearlyFull(tries[0]!, 0.85)
      // Learned from a replay that was cut itself, and still right.
      const third = await again(target, later(second, 450, 500))
      expect(third).toHaveLength(1)
      expectNearlyFull(third[0]!, 0.85)
      const fits = await again(target, historyOf(110))
      expect(fits).toHaveLength(1)
      expect(fits[0]).not.toContain("were omitted")
    })

    describe("with a long document, which Meridian's estimate counts as 1,600 tokens", () => {
      const withDocument = (turns: number): Message[] => [OBJECTIVE,
        { role: "user", content: [{ type: "document", source: { type: "text", media_type: "text/plain", data: "d".repeat(180_000) } }, { type: "text", text: "read this" }] },
        { role: "assistant", content: "read" },
        ...historyOf(turns).slice(1)]

      it("does not cut a longer history that fits", async () => {
        const target = app()
        const first = withDocument(58)
        expect((await post(target, first)).status).toBe(200)
        expect(prompts).toHaveLength(1)
        const tries = await again(target, later(first, 58, 61))
        expect(count(tries[0]!)).toBeGreaterThan(window * 0.95)
        expect(tries).toHaveLength(1)
        expect(tries[0]).not.toContain("were omitted")
      })

      it("forgets the document once the client's history no longer holds it", async () => {
        const target = app()
        expect((await post(target, withDocument(58))).status).toBe(200)
        const tries = await again(target, historyOf(110))
        expect(tries).toHaveLength(1)
        expect(tries[0]).not.toContain("were omitted")
      })

      it("forgets it when only the message that held it was rewritten", async () => {
        const target = app()
        const first = withDocument(58)
        expect((await post(target, first)).status).toBe(200)
        const rewritten = first.map((message, index) => index === 1 ? { role: "user", content: "never mind the document" } : message)
        const tries = await again(target, later(rewritten, 58, 110))
        expect(tries).toHaveLength(1)
        expect(tries[0]).not.toContain("were omitted")
      })
    })

    it("is not misled by a side call that replays under the conversation's key", async () => {
      const main = { "x-meridian-agent": "pi", "x-session-affinity": "omp-main" }
      const target = app()
      const first = historyOf(110)
      expect((await post(target, first, false, undefined, undefined, main)).status).toBe(200)
      const side = [...first, { role: "assistant", content: "the answer" }, { role: "user", content: "a side question" }]
      expect(await again(target, side, undefined, undefined, { ...main, "x-claude-code-session-id": "omp-main:side:1" })).toHaveLength(1)
      expect(await again(target, later(first, 110, 450), undefined, undefined, main)).toHaveLength(1)
    })

    it("measures the results a refused resume replays as they are sent, not as the client sent them", async () => {
      const saved = process.env.MERIDIAN_MAX_TOOL_RESULT_BYTES
      process.env.MERIDIAN_MAX_TOOL_RESULT_BYTES = "4000"
      try {
        const target = app()
        const first = historyOf(103)
        expect((await post(target, first)).status).toBe(200)
        const next = later(first, 103, 108).map((message): Message => JSON.stringify(message.content).includes("result 107 ")
          ? { role: "user", content: [{ type: "tool_result", tool_use_id: "call_107", content: `result 107 ${"r".repeat(300_000)}` }] } : message)
        await clearSessionCache()
        const prior = next.slice(0, -1)
        await storeSession("only:ses_overflow", prior, "overflow-prior", "/tmp/test", prior.map(() => null))
        prompts = []
        failures = ["No message found with message.uuid of: 6f1c0f4e-0a1e-4d61-9a2f-7b0c1d2e3f40"]
        expect((await post(target, next)).status).toBe(200)
        expect(prompts).toHaveLength(2)
        expect(count(prompts[1]!)).toBeLessThanOrEqual(window)
        expect(prompts[1]).not.toContain("were omitted")
      } finally {
        if (saved === undefined) delete process.env.MERIDIAN_MAX_TOOL_RESULT_BYTES
        else process.env.MERIDIAN_MAX_TOOL_RESULT_BYTES = saved
      }
    })

    it.each([
      ["another model with the same window", "claude-opus-4-6", "opus[1m]", "claude-sonnet-4-6", "sonnet[1m]"],
      ["another version of the same model", "claude-sonnet-5-6", "sonnet[1m]", "claude-sonnet-4-6", "sonnet[1m]"],
      ["another version of Fable", "claude-fable-5-1", "fable[1m]", "claude-fable-5-2", "fable[1m]"],
    ] as const)("does not apply it to %s", async (_name, first, alias, second, secondAlias) => {
      let served: models.ClaudeModel = alias
      const mapped = spyOn(models, "mapModelToClaudeModel").mockImplementation(() => served)
      try {
        window = 1_000_000
        const target = app()
        expect((await post(target, historyOf(780), false, undefined, first)).status).toBe(200)
        expect(prompts).toHaveLength(2)
        served = secondAlias
        charsPerToken = 3.5
        const tries = await again(target, historyOf(780), undefined, second)
        expect(tries).toHaveLength(1)
        expect(tries[0]).not.toContain("were omitted")
      } finally {
        mapped.mockRestore()
      }
    })

    it("does not apply it to another conversation, or after a restart", async () => {
      const target = app()
      await post(target, historyOf(400))
      expect(await again(target, historyOf(400), "ses_other")).toHaveLength(2)
      expect(await again(app(), historyOf(400))).toHaveLength(2)
    })
  })

  it("answers on the third try when what is long is a recent document", async () => {
    // Cutting by the counts alone removes older text, which is not what is dense.
    const recent = [{ role: "user", content: [{ type: "document", source: { type: "text", media_type: "text/plain", data: "d".repeat(300_000) } }, { type: "text", text: "read this" }] }, { role: "assistant", content: "read" }]
    const history = historyOf(80)
    expect((await post(app(), [...history.slice(0, -1), ...recent, LIVE])).status).toBe(200)
    expect(prompts).toHaveLength(3)
    expect(prompts[2]).toContain("d".repeat(300_000))
  })

  it.each([["there are no counts", false], ["the transcript was cut off", "cut-off"]] as const)("halves the budget when %s", async (_name, written) => {
    writesCounts = written
    expect((await post(app(), historyOf(400))).status).toBe(200)
    expect(prompts).toHaveLength(2)
    expect(prompts[1]!.length / prompts[0]!.length).toBeCloseTo(0.5, 1)
  })
})
