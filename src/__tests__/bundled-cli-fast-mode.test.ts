/**
 * What Meridian's fast mode rests on, checked against the bundled CLI itself:
 * the `fastMode` flag setting alone turns the wire's `speed` on or off, and a
 * refused fast request is repeated at standard speed with `usage.speed` saying
 * so, while `fast_mode_state` keeps saying "on".
 *
 * Loopback API: no credentials, no network.
 */
import { afterAll, beforeAll, expect, it } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const cli = join(import.meta.dir, "../../node_modules/@anthropic-ai/claude-code/bin/claude.exe")

let home: string
let server: ReturnType<typeof Bun.serve>
let speeds: unknown[] = []
let refuseFast = false

const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "meridian-cli-fast-"))
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (!new URL(req.url).pathname.endsWith("/v1/messages")) return Response.json({}, { status: 404 })
      const { model, speed } = await req.json() as { model: string; speed?: string }
      speeds.push(speed)
      if (speed === "fast" && refuseFast) {
        return Response.json(
          { type: "error", error: { type: "rate_limit_error", message: "Fast mode requires usage credits" } },
          { status: 429, headers: { "anthropic-ratelimit-unified-overage-disabled-reason": "out_of_credits" } },
        )
      }
      return new Response([
        event("message_start", { message: {
          id: "msg_fixture", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1, speed: speed === "fast" ? "fast" : "standard" },
        } }),
        event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
        event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "OK" } }),
        event("content_block_stop", { index: 0 }),
        event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } }),
        event("message_stop", {}),
      ].join(""), { headers: { "content-type": "text/event-stream" } })
    },
  })
})

afterAll(() => {
  server.stop(true)
  rmSync(home, { recursive: true, force: true })
})

async function run(fastMode: boolean) {
  speeds = []
  const child = Bun.spawn([cli, "-p", "--model", "claude-opus-5-5", "--output-format", "json", "--settings", JSON.stringify({ fastMode })], {
    cwd: home,
    stdin: new Blob(["hi"]),
    stdout: "pipe",
    stderr: "ignore",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      CLAUDE_CONFIG_DIR: join(home, ".claude"),
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}`,
      ANTHROPIC_API_KEY: "sk-fixture",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    },
  })
  const result = JSON.parse(await new Response(child.stdout).text()) as { usage: { speed?: string }; fast_mode_state?: string }
  await child.exited
  return { speeds, speed: result.usage.speed, state: result.fast_mode_state }
}

it("sends fast only when the setting is true, and falls back by itself when refused", async () => {
  expect(await run(true)).toEqual({ speeds: ["fast"], speed: "fast", state: "on" })
  expect(await run(false)).toEqual({ speeds: [undefined], speed: "standard", state: "off" })
  refuseFast = true
  expect(await run(true)).toEqual({ speeds: ["fast", undefined], speed: "standard", state: "on" })
}, 90_000)
