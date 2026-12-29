/**
 * What the real bundled Claude Code reports for a 429 that names a spent
 * five-hour window, signed in with an OAuth token, against a loopback API.
 * It leaves the window's own utilization out and states it only in
 * `unifiedWindows`, which the SDK's types do not name; the store reads it
 * there, so the refusal attests a spent window (freshPlanExhaustion). This
 * file goes red when a Claude Code bump moves or drops that field.
 *
 * No credentials and no network. Runs in its own `bun test` process
 * (package.json), because other files replace the SDK for the whole process.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { query } from "@anthropic-ai/claude-agent-sdk"
import { _RateLimitStoreForTests } from "../proxy/rateLimitStore"
import { freshPlanExhaustion } from "../proxy/freshPlanExhaustion"

const cli = join(dirname(createRequire(import.meta.url).resolve("@anthropic-ai/claude-code/package.json")), "bin/claude.exe")

let root: string
let api: ReturnType<typeof Bun.serve>
let reset = 0

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "meridian-rate-limit-cli-"))
  api = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      if (!new URL(request.url).pathname.endsWith("/v1/messages")) return Response.json({}, { status: 404 })
      return new Response(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "You've hit your 5-hour limit" } }), {
        status: 429,
        headers: {
          "content-type": "application/json",
          "retry-after": "3600",
          "anthropic-ratelimit-unified-status": "rejected",
          "anthropic-ratelimit-unified-reset": String(reset),
          "anthropic-ratelimit-unified-representative-claim": "five_hour",
          "anthropic-ratelimit-unified-5h-status": "rejected",
          "anthropic-ratelimit-unified-5h-utilization": "1.0",
          "anthropic-ratelimit-unified-5h-reset": String(reset),
          "anthropic-ratelimit-unified-7d-status": "allowed",
          "anthropic-ratelimit-unified-7d-utilization": "0.4",
          "anthropic-ratelimit-unified-7d-reset": String(reset + 86_400),
          "anthropic-ratelimit-unified-overage-status": "rejected",
          "anthropic-ratelimit-unified-overage-disabled-reason": "org_level_disabled",
        },
      })
    },
  })
})

afterAll(() => {
  api.stop(true)
  rmSync(root, { recursive: true, force: true })
})

describe("a refused five-hour window, from the bundled Claude Code", () => {
  it("reaches the store with its utilization and attests the window spent", async () => {
    reset = Math.floor(Date.now() / 1000) + 3600
    const home = join(root, "home")
    mkdirSync(join(root, "project"), { recursive: true })
    mkdirSync(home, { recursive: true })
    const store = new _RateLimitStoreForTests()
    const options = {
      pathToClaudeCodeExecutable: cli, cwd: join(root, "project"), model: "claude-opus-5-5", settingSources: [],
      env: {
        PATH: process.env.PATH ?? "", HOME: home, CLAUDE_CONFIG_DIR: home,
        CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-loopback-fixture", ANTHROPIC_BASE_URL: `http://127.0.0.1:${api.port}`,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_MAX_RETRIES: "0",
      },
    }
    const events: unknown[] = []
    try {
      for await (const message of query({ prompt: "hello", options })) {
        if (message.type === "rate_limit_event") {
          events.push(message.rate_limit_info)
          store.record("work", message.rate_limit_info)
        }
      }
    } catch { /* the 429 ends the query with an error */ }

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ status: "rejected", rateLimitType: "five_hour", unifiedWindows: { five_hour: { utilization: 1 } } })
    expect(store.get("work", "five_hour")?.utilization).toBe(1)
    expect(freshPlanExhaustion({ now: Date.now(), policy: "never", sdk: store.getAll("work") })).toBe(reset * 1000)
  }, 120_000)
})
