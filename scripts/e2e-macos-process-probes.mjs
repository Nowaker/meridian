#!/usr/bin/env bun
// Run on macOS: bun scripts/e2e-macos-process-probes.mjs
// Count actual /bin/ps launches by Meridian, without sampling the process table.
import assert from "node:assert/strict"
import childProcess from "node:child_process"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { mock } from "bun:test"
import { tmpdir } from "node:os"
import { join } from "node:path"

assert.equal(process.platform, "darwin")
if (process.argv[2] !== "--isolated") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "meridian-macos-probes-")))
  try {
    const run = childProcess.spawnSync(process.execPath, [process.argv[1], "--isolated"], {
      stdio: "inherit",
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, USER: "meridian-fixture", TMPDIR: root,
        CLAUDE_CONFIG_DIR: join(root, "claude"), MERIDIAN_CONFIG_DIR: join(root, "config"),
        MERIDIAN_SESSION_DIR: join(root, "sessions"), MERIDIAN_WORKDIR: root,
        MERIDIAN_PASSTHROUGH: "1", MERIDIAN_TELEMETRY_PERSIST: "0",
        DISABLE_TELEMETRY: "1", DISABLE_NON_ESSENTIAL_MODEL_CALLS: "1",
        ANTHROPIC_BASE_URL: "http://127.0.0.1:1",
      },
      timeout: 90_000,
    })
    if (run.error) throw run.error
    process.exitCode = run.status ?? 1
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
} else {
  assert.equal(process.env.HOME, process.env.MERIDIAN_WORKDIR)
  assert.equal(process.env.MERIDIAN_CONFIG_DIR, join(process.env.HOME, "config"))
  assert.equal(process.env.MERIDIAN_SESSION_DIR, join(process.env.HOME, "sessions"))
  assert.equal(process.env.ANTHROPIC_BASE_URL, "http://127.0.0.1:1")
  await runFixture()
}

async function runFixture() {
  const count = { sync: 0, async: 0, meridianSecurity: 0 }
  const detailed = new Map()
  const { execFile, spawn, spawnSync } = childProcess
  function record(kind, file, args) {
    if (file === "/usr/bin/security") count.meridianSecurity++
    if (file !== "/bin/ps") return
    count[kind]++
    const witness = `${kind} ${args.join(" ")}`
    detailed.set(witness, (detailed.get(witness) ?? 0) + 1)
  }
  mock.module("node:child_process", () => ({
    ...childProcess,
    execFile(file, args, ...rest) {
      record("async", file, args)
      return execFile(file, args, ...rest)
    },
    spawnSync(file, args, ...rest) {
      record("sync", file, args)
      return spawnSync(file, args, ...rest)
    },
    spawn(file, args, ...rest) {
      record("spawn", file, args)
      return spawn(file, args, ...rest)
    },
  }))

  const { captureProcessIncarnation } = await import("../src/proxy/session/processIncarnation.ts")
  assert(captureProcessIncarnation())
  assert.equal(count.sync, 1, "counter must see the real cold self probe")
  const { startProxyServer } = await import("../src/proxy/server.ts")
  const { runGc } = await import("../src/proxy/sessionLifecycle.ts")
  const concurrency = 4
  const allArrived = Promise.withResolvers()
  const release = Promise.withResolvers()
  let held = 0
  let warmup = true
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (new URL(request.url).pathname !== "/v1/messages") return Response.json({ input_tokens: 10 })
    if (!warmup) {
      if (++held === concurrency) allArrived.resolve()
      await release.promise
    }
    const events = [
      { type: "message_start", message: { id: "msg_fixture", type: "message", role: "assistant", content: [],
        model: "fixture", stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "fixture reply" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } },
      { type: "message_stop" },
    ]
    return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
      headers: { "content-type": "text/event-stream", "request-id": "req_fixture" },
    })
  } })
  let proxy
  const turns = []
  try {
    proxy = await startProxyServer({ port: 0, host: "127.0.0.1", silent: true,
      profiles: [{ id: "fixture", type: "api", apiKey: "local-test-key", baseUrl: `http://127.0.0.1:${upstream.port}` }],
    })
    const address = proxy.server.address()
    assert(address && typeof address === "object")
    async function request(i) {
      const response = await fetch(`http://127.0.0.1:${address.port}/v1/messages`, {
        method: "POST", headers: { "content-type": "application/json", "x-opencode-session": `process-fixture-${i}` },
        body: JSON.stringify({ model: "haiku", stream: false, max_tokens: 256,
          messages: [{ role: "user", content: `Fixture request number ${i}.` }] }),
        signal: AbortSignal.timeout(30_000),
      })
      const raw = await response.text()
      assert.equal(response.status, 200, raw)
      assert.match(raw, /fixture reply/)
    }
    const phases = []
    function sample(phase) {
      phases.push({ phase, ...count, probes: [...detailed] })
      count.sync = 0
      count.async = 0
      count.meridianSecurity = 0
      detailed.clear()
    }
    sample("startup")
    await request(0)
    sample("first request, no peers")
    await request(5)
    sample("second request, no peers")
    warmup = false
    for (let i = 1; i <= concurrency; i++) turns.push(request(i))
    await Promise.race([allArrived.promise, Promise.all(turns).then(() => assert.fail("no held requests"))])
    sample("four requests to upstream")
    await runGc([], { storeDir: process.env.MERIDIAN_SESSION_DIR })
    sample("one sweep with four active requests")
    release.resolve()
    await Promise.all(turns)
    sample("four requests finishing")
    console.log(JSON.stringify({ result: "PASS", phases }, null, 2))
  } finally {
    release.resolve()
    await Promise.allSettled(turns)
    try {
      await proxy?.close()
    } finally {
      await upstream.stop(true)
    }
  }
}
