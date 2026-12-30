#!/usr/bin/env bun
// Real SDK/CLI through the proxy's process gate + local API: the picture copy
// Claude Code writes for a prompt exists while the turn runs and is gone once
// the turn ends, and the conversation goes on without it.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
const root = realpathSync(mkdtempSync(join(tmpdir(), "meridian-pictures-")))
for (const key of Object.keys(process.env)) {
  if (key.startsWith("MERIDIAN_") || key.startsWith("CLAUDE_PROXY_") || key === "CLAUDE_CODE_TMPDIR") delete process.env[key]
}
// Claude Code's temp root: TMPDIR on Linux, CLAUDE_CODE_TMPDIR where TMPDIR is ignored (macOS).
const temp = join(root, "tmp")
mkdirSync(temp)
if (process.platform === "darwin") process.env.CLAUDE_CODE_TMPDIR = temp
else process.env.TMPDIR = temp
Object.assign(process.env, { MERIDIAN_CONFIG_DIR: join(root, "config"), MERIDIAN_SESSION_DIR: join(root, "sessions"),
  MERIDIAN_WORKDIR: root, MERIDIAN_PASSTHROUGH: "1", MERIDIAN_TELEMETRY_PERSIST: "0" })
const pictures = () => {
  const found = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (/\/images\/\d+\.\w+$/.test(path)) found.push(path)
    }
  }
  walk(temp)
  return found
}
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII="
const seenDuringTurn = []
const upstreamBodies = []
const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
  if (!new URL(request.url).pathname.endsWith("/messages")) return Response.json({ input_tokens: 100 })
  const body = await request.json()
  upstreamBodies.push(JSON.stringify(body))
  seenDuringTurn.push(pictures())
  const text = `answer ${upstreamBodies.length}`
  const events = [
    { type: "message_start", message: { id: `msg_pic_${upstreamBodies.length}`, type: "message", role: "assistant", content: [], model: body.model,
      stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ]
  return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } })
} })
const { startProxyServer } = await import("../src/proxy/server.ts")
const proxy = await startProxyServer({ port: 0, host: "127.0.0.1", silent: true,
  profiles: [{ id: "fixture", type: "api", apiKey: "local-test-key", baseUrl: `http://127.0.0.1:${upstream.port}` }],
})
const address = proxy.server.address()
assert(address && typeof address === "object")
async function turn(messages) {
  const response = await fetch(`http://127.0.0.1:${address.port}/v1/messages`, {
    method: "POST", headers: { "content-type": "application/json", "x-opencode-session": "picture-fixture" },
    body: JSON.stringify({ model: "haiku", stream: false, max_tokens: 256, messages }), signal: AbortSignal.timeout(120_000),
  })
  const raw = await response.text()
  assert.equal(response.status, 200, raw)
  return JSON.parse(raw).content.filter(block => block.type === "text").map(block => block.text).join("")
}
try {
  const first = [{ role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: PNG } }, { type: "text", text: "what is it?" }] }]
  const answer = await turn(first)
  assert.equal(answer, "answer 1")
  assert.equal(seenDuringTurn[0].length, 1, `Claude Code wrote no picture copy under ${temp}: the probe proves nothing`)
  assert.deepEqual(pictures(), [], "the picture copy outlived the turn")

  const second = await turn([...first, { role: "assistant", content: answer }, { role: "user", content: "and again?" }])
  assert.equal(second, "answer 2")
  assert(upstreamBodies[1].includes(PNG), "the second turn no longer sent the picture")
  assert.deepEqual(pictures(), [], "the second turn left a picture copy")
  console.log(`ok: picture copy ${seenDuringTurn[0][0].slice(temp.length)} removed after the turn; the conversation went on`)
} finally {
  await proxy.close()
  upstream.stop(true)
  rmSync(root, { recursive: true, force: true })
}
