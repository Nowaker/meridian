/**
 * Debug capture (src/proxy/debugCapture.ts): masking, the capture file, the
 * local-refusal rewrite, and the real bundled CLI talking to the recorder over
 * its unix socket, with no credentials and no network.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  CAPTURE_MAX_AGE_MS, CAPTURE_MAX_FILES, maskBody, maskHeaders, maskSecretValue, maskText, parseDebugCapture, pruneDebugCaptures, startDebugCaptureSweep,
  rewriteLocalRefusal, startClaudeCapture, type CaptureContext,
} from "../proxy/debugCapture"

const cli = join(import.meta.dir, "../../node_modules/@anthropic-ai/claude-code/bin/claude.exe")
const REAL_TOKEN = "sk-ant-oat01-REALSECRETdoNotLeakAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
const PASTED_GITLAB = "glpat-PastedIntoChat1234567890"

let configDir: string
const savedConfigDir = process.env.MERIDIAN_CONFIG_DIR

beforeAll(() => {
  configDir = mkdtempSync(join(tmpdir(), "meridian-capture-test-"))
  process.env.MERIDIAN_CONFIG_DIR = configDir
})

afterAll(() => {
  if (savedConfigDir === undefined) delete process.env.MERIDIAN_CONFIG_DIR
  else process.env.MERIDIAN_CONFIG_DIR = savedConfigDir
  rmSync(configDir, { recursive: true, force: true })
})

const context: CaptureContext = { requestId: "req_test", provider: "claude", profileId: "work", profileType: "claude-max", requestedModel: "claude-opus-5-5", sdkModel: "claude-opus-5-5" }

describe("parseDebugCapture", () => {
  it("turns capture on for its one value and refuses any other", () => {
    expect(parseDebugCapture(undefined)).toEqual({ capture: false, error: null })
    expect(parseDebugCapture(" Capture ")).toEqual({ capture: true, error: null })
    expect(parseDebugCapture("yes").error).toContain("unknown value")
  })
})

describe("masking", () => {
  it("keeps the scheme and known prefix of a secret and masks the rest", () => {
    expect(maskSecretValue(`Bearer ${REAL_TOKEN}`)).toBe("Bearer sk-ant-oat01-****")
    expect(maskSecretValue("sk-ant-api03-abcdefghijklmnop")).toBe("sk-ant-api03-****")
    expect(maskSecretValue("glpat-abcdefghijkl")).toBe("glpat-****")
    expect(maskSecretValue("opaque-value")).toBe("****")
  })

  it("masks secrets inside text and counts them", () => {
    const counter = { masked: 0 }
    const text = maskText(`export GITLAB_TOKEN="${PASTED_GITLAB}"\ncurl -H "Authorization: Bearer abcdefghijklmnopqrstuvwxyz" x\nCookie: session=abcdef123456`, counter)
    expect(text).not.toContain("PastedIntoChat")
    expect(text).toContain("glpat-****")
    expect(text).toContain("Bearer ****")
    expect(text).toContain("Cookie: ****")
    expect(counter.masked).toBe(3)
  })

  it("leaves a body with no secrets byte-for-byte", () => {
    const raw = '{"model":"claude-opus-5-5","max_tokens":32000,"messages":[{"role":"user","content":"hi \\u00e9"}]}'
    expect(maskBody(raw)).toEqual({ text: raw, masked: 0 })
  })

  it("masks a string under a secret-named key", () => {
    const { text, masked } = maskBody(JSON.stringify({ input: { password: "hunter22", max_tokens: 5 } }))
    expect(JSON.parse(text)).toEqual({ input: { password: "****", max_tokens: 5 } })
    expect(masked).toBe(1)
  })

  it("keeps every header name and masks only credential values", () => {
    expect(maskHeaders([["Authorization", `Bearer ${REAL_TOKEN}`], ["x-api-key", "sk-ant-api03-zzzzzzzzzzzzzz"], ["anthropic-beta", "oauth-2025-04-20"]]))
      .toEqual([["Authorization", "Bearer sk-ant-oat01-****"], ["x-api-key", "sk-ant-api03-****"], ["anthropic-beta", "oauth-2025-04-20"]])
  })
})

describe("pruneDebugCaptures", () => {
  it("drops files past a day and keeps the newest past the count cap", async () => {
    const dir = mkdtempSync(join(tmpdir(), "meridian-prune-"))
    const now = Date.now()
    for (let i = 0; i < CAPTURE_MAX_FILES + 3; i++) {
      const path = join(dir, `f${String(i).padStart(2, "0")}.json`)
      writeFileSync(path, "{}")
      const at = (now - i * 60_000) / 1000
      utimesSync(path, at, at)
    }
    const old = join(dir, "old.json")
    writeFileSync(old, "{}")
    utimesSync(old, (now - 25 * 3600_000) / 1000, (now - 25 * 3600_000) / 1000)
    await pruneDebugCaptures(dir, now)
    const left = readdirSync(dir).sort()
    expect(left).toHaveLength(CAPTURE_MAX_FILES)
    expect(left).not.toContain("old.json")
    expect(left[0]).toBe("f00.json")
    rmSync(dir, { recursive: true, force: true })
  })
})

describe("startDebugCaptureSweep", () => {
  it("removes a capture past its age at start and on each later sweep, until stopped", async () => {
    const dir = mkdtempSync(join(tmpdir(), "meridian-sweep-"))
    const aged = (name: string) => {
      const path = join(dir, name)
      writeFileSync(path, "{}")
      const at = (Date.now() - CAPTURE_MAX_AGE_MS - 60_000) / 1000
      utimesSync(path, at, at)
    }
    aged("before-restart.json")
    writeFileSync(join(dir, "fresh.json"), "{}")
    let swept = Promise.withResolvers<void>()
    const errors: unknown[] = []
    const stop = startDebugCaptureSweep({ dir, intervalMs: 20, onError: error => errors.push(error), onSwept: () => swept.resolve() })
    try {
      await swept.promise
      expect(readdirSync(dir)).toEqual(["fresh.json"])
      aged("later.json")
      // A sweep already under way may have listed the folder before the file
      // was there; the next one must take it.
      while (readdirSync(dir).includes("later.json")) {
        swept = Promise.withResolvers<void>()
        await swept.promise
      }
      expect(readdirSync(dir)).toEqual(["fresh.json"])
      expect(errors).toEqual([])
    } finally {
      stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("rewriteLocalRefusal", () => {
  // Shapes observed from CLI 2.1.354 refusing a prompt over its window.
  const refusal = {
    type: "assistant", session_id: "s1", uuid: "u1", parent_tool_use_id: null,
    error: "invalid_request", is_api_error_message: true,
    message: { id: "m1", model: "<synthetic>", role: "assistant", type: "message", stop_reason: "stop_sequence", content: [{ type: "text", text: "Prompt is too long" }] },
  }
  const result = { type: "result", subtype: "success", is_error: true, result: "Prompt is too long", terminal_reason: "blocking_limit", session_id: "s1" }

  it("turns the refusal into an ordinary streamed reply naming the CLI's message", () => {
    const out = rewriteLocalRefusal(refusal, { ...context, clientTokenEstimate: 1_200_000 }, true)!
    expect(out.map(m => m.type)).toEqual(["stream_event", "stream_event", "stream_event", "stream_event", "stream_event", "stream_event", "assistant"])
    const assistant = out.at(-1) as { error?: unknown; message: { content: Array<{ text: string }>; stop_reason: string } }
    expect(assistant.error).toBeUndefined()
    expect(assistant.message.stop_reason).toBe("end_turn")
    expect(assistant.message.content[0]!.text).toContain('CLI message: "Prompt is too long"')
    expect(assistant.message.content[0]!.text).toContain("1,200,000")
  })

  it("clears the result's error and leaves other messages alone", () => {
    expect(rewriteLocalRefusal(result, context, false)).toEqual([expect.objectContaining({ is_error: false, stop_reason: "end_turn" })])
    expect(rewriteLocalRefusal({ type: "assistant", message: { content: [] } }, context, false)).toBeNull()
  })
})

describe("real bundled CLI against the recorder", () => {
  it("captures the exact first-party request, masked, and answers with the reply", async () => {
    const home = mkdtempSync(join(tmpdir(), "meridian-capture-cli-"))
    mkdirSync(join(home, ".claude"))
    const capture = await startClaudeCapture(context, {
      PATH: process.env.PATH ?? "", HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude"),
      CLAUDE_CODE_OAUTH_TOKEN: REAL_TOKEN, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    })
    try {
      expect(JSON.stringify(capture.env)).not.toContain(REAL_TOKEN)
      const child = Bun.spawn([cli, "-p", "--model", "claude-opus-5-5", "--output-format", "json"], {
        cwd: home, stdin: new Blob([`remember ${PASTED_GITLAB}`]), stdout: "pipe", stderr: "ignore",
        env: Object.fromEntries(Object.entries(capture.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
      })
      const { result } = JSON.parse(await new Response(child.stdout).text()) as { result: string }
      await child.exited
      expect(capture.answered()).toBe(1)
      expect(result).toStartWith("**Meridian debug capture.** Nothing was sent to Anthropic")

      const dir = join(configDir, "debug-captures")
      const [name] = readdirSync(dir)
      const file = join(dir, name!)
      expect(statSync(dir).mode & 0o777).toBe(0o700)
      expect(statSync(file).mode & 0o777).toBe(0o600)
      expect(result).toContain(file)

      const text = readFileSync(file, "utf8")
      expect(text).not.toContain("REALSECRET")
      expect(text).not.toContain("PastedIntoChat")
      const record = JSON.parse(text) as { requests: Array<{ method: string; url: string; headers: Array<[string, string]>; body: string }> }
      const main = record.requests.at(-1)!
      expect(main.method).toBe("POST")
      expect(main.url).toBe("https://api.anthropic.com/v1/messages?beta=true")
      expect(main.headers).toContainEqual(["Authorization", "Bearer sk-ant-oat01-****"])
      expect(main.headers.find(([header]) => header.toLowerCase() === "anthropic-beta")?.[1]).toContain("oauth-2025-04-20")
      const body = JSON.parse(main.body) as { model: string; messages: Array<{ content: unknown }> }
      expect(body.model).toBe("claude-opus-5-5")
      expect(JSON.stringify(body.messages)).toContain("glpat-****")
    } finally {
      await capture.close()
      rmSync(home, { recursive: true, force: true })
    }
  }, 60_000)
})
