/**
 * Whether the Claude Code executable knows a model: read from answers recorded
 * from two real versions, trusted only while its controls hold, and asked
 * through a child process that is gone, directory included, once it is over.
 */
import { afterAll, beforeEach, describe, expect, it } from "bun:test"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import recorded from "./fixtures/sdk-model-answers.json"
import { installLoggerMock } from "./loggerMock"
import { installSdkMock } from "./sdkMock"

let question: (params: any) => unknown = () => { throw new Error("no question expected") }
installSdkMock(() => ({ query: (params: any) => question(params) }), "sdk-model-knowledge.test.ts")
installLoggerMock(() => ({ claudeLog: () => {} }))

const { createSdkModelKnowledge, inventedSibling, listSdkModels, readModelAnswer } = await import("../proxy/sdkModelKnowledge")

const CURRENT: Record<string, unknown> = recorded.versions["2.1.354"]
const OLD: Record<string, unknown> = recorded.versions["2.1.141"]
const root = mkdtempSync(join(tmpdir(), "meridian-knowledge-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

describe("a recorded answer", () => {
  const known = ["claude-opus-5-6", "claude-opus-5-5", "claude-opus-5", "claude-opus-4-8", "claude-sonnet-4-5", "claude-haiku-5-5", "claude-haiku-4-5",
    "claude-fable-5-2", "claude-fable-5-1", "claude-fable-5", "claude-mythos-5-2", "claude-3-7-sonnet"]

  it("tells the models 2.1.354 knows from the invented ones, Fable's included", () => {
    expect(Object.fromEntries(Object.keys(CURRENT).map(id => [id, readModelAnswer(CURRENT[id], id)])))
      .toEqual(Object.fromEntries(Object.keys(CURRENT).map(id => [id, known.includes(id)])))
    // Fable's trap: an invented one is shown under the tier's newest name.
    expect(CURRENT["claude-fable-5-3"]).toContainEqual(expect.objectContaining({ value: "claude-fable-5-3", displayName: "Fable" }))
  })

  it("settles nothing for 2.1.141, whose aliases do not say what they resolve to", () => {
    for (const [id, rows] of Object.entries(OLD)) expect(readModelAnswer(rows, id)).toBeNull()
  })

  it("settles nothing once the wording or the shape changed", () => {
    const rows = CURRENT["claude-opus-5-7"] as Array<Record<string, string>>
    expect(readModelAnswer(rows.map(row => ({ ...row, description: "A Claude model" })), "claude-opus-5-7")).toBeNull()
    expect(readModelAnswer(rows.filter(row => row.value !== "claude-opus-5-7"), "claude-opus-5-7")).toBeNull()
    for (const other of [undefined, [], [{ value: "opus" }]]) expect(readModelAnswer(other, "claude-opus-5-7")).toBeNull()
  })
})

describe("asking", () => {
  const executable = join(root, "claude")
  let version: string | null
  let versionReads: number
  let listed: string[]
  let rowsFor: (model: string) => unknown

  const knowledge = () => createSdkModelKnowledge({
    resolveExecutable: async () => executable,
    readVersion: async () => { versionReads++; return version },
    listModels: async (path, model) => {
      expect(path).toBe(executable)
      listed.push(model)
      return rowsFor(model)
    },
  })
  const { signal } = new AbortController()

  beforeEach(() => {
    writeFileSync(executable, "first")
    version = "2.1.354"
    versionReads = 0
    listed = []
    rowsFor = model => CURRENT[model]
  })

  it("checks an invented model of the same family once per version", async () => {
    const asking = knowledge()
    expect(inventedSibling("claude-fable-5-3")).toBe("claude-fable-99-9")
    expect(await asking.knows("claude-fable-5-3", signal)).toEqual({ version: "2.1.354", known: false })
    expect(await asking.knows("claude-fable-5-1", signal)).toEqual({ version: "2.1.354", known: true })
    expect(await asking.knows("claude-opus-5-7", signal)).toEqual({ version: "2.1.354", known: false })
    expect(listed).toEqual(["claude-fable-5-3", "claude-fable-99-9", "claude-fable-5-1", "claude-opus-5-7", "claude-opus-99-9"])
    expect(versionReads).toBe(1)
  })

  it("answers nothing when the invented model reads as known", async () => {
    rowsFor = model => (CURRENT["claude-opus-5-5"] as Array<Record<string, string>>).map(row => row.value !== "claude-opus-5-5" ? row
      : { ...row, value: model, displayName: `Opus ${model.split("-").slice(2).join(".")}` })
    expect(await knowledge().knows("claude-opus-5-7", signal)).toBeNull()
  })

  it("answers nothing when the question fails or no version can be read", async () => {
    rowsFor = () => { throw new Error("the process ended") }
    expect(await knowledge().knows("claude-opus-5-7", signal)).toBeNull()
    version = null
    expect(await knowledge().knows("claude-opus-5-7", signal)).toBeNull()
    expect(await knowledge().version(signal)).toBeNull()
  })

  it("reads the version again only when the executable was replaced", async () => {
    const asking = knowledge()
    await asking.version(signal)
    expect(await asking.version(signal)).toBe("2.1.354")
    expect(versionReads).toBe(1)
    writeFileSync(executable, "a longer second one")
    version = "2.1.400"
    expect(await asking.version(signal)).toBe("2.1.400")
  })
})

describe("the question's process", () => {
  let child: any
  let options: any
  const ask = (answer: (started: Promise<void>) => Promise<unknown>) => {
    question = params => {
      options = params.options
      child = options.spawnClaudeCodeProcess({ command: process.execPath, args: ["-e", "process.stdin.resume(); console.log('up')"], cwd: options.cwd, env: options.env, signal: new AbortController().signal })
      const started = new Promise<void>(resolve => child.stdout.once("data", () => resolve()))
      return { supportedModels: () => answer(started), close: () => {} }
    }
  }
  const over = () => {
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
    expect(existsSync(options.cwd)).toBe(false)
  }

  it("runs without a login or a reachable API and is gone after the answer", async () => {
    process.env.ANTHROPIC_AUTH_TOKEN = "must-not-travel"
    ask(async started => { await started; return ["rows"] })
    try {
      expect(await listSdkModels("/opt/claude", "claude-opus-5-7", new AbortController().signal)).toEqual(["rows"])
    } finally {
      delete process.env.ANTHROPIC_AUTH_TOKEN
    }
    expect(options).toMatchObject({ pathToClaudeCodeExecutable: "/opt/claude", model: "claude-opus-5-7", settingSources: [], persistSession: false })
    expect(options.env).toMatchObject({ HOME: options.cwd, CLAUDE_CONFIG_DIR: options.cwd, ANTHROPIC_BASE_URL: "http://127.0.0.1:9", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" })
    expect(Object.keys(options.env)).not.toContain("ANTHROPIC_AUTH_TOKEN")
    over()
  })

  it("is gone after a cancelled question", async () => {
    const shutdown = new AbortController()
    ask(async started => { await started; shutdown.abort(new Error("shutting down")); return new Promise(() => {}) })
    await expect(listSdkModels("/opt/claude", "claude-opus-5-7", shutdown.signal)).rejects.toThrow("shutting down")
    over()
  })
})
