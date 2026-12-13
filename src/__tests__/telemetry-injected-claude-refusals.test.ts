import { afterEach, beforeEach, expect, it, setSystemTime, spyOn } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import Database from "libsql"
import { extractSdkTermination, formatSdkTermination } from "../proxy/errors"
import { injectedClaudeRefusalMarker } from "../telemetry/injectedClaudeRefusals"
import { createTelemetryRoutes } from "../telemetry/routes"
import { createSqliteStores } from "../telemetry/sqlite"
import type { DiagnosticLog, RequestMetric } from "../telemetry/types"

const UNTIL = Date.UTC(2026, 11, 12)
const SINCE = UNTIL - 86_400_000
const LEGACY_REFUSAL = "HTTP 401 Unauthorized: injected Claude access was refused"
const STREAM_ENVELOPE = " envelope=unopened blocks=0 text=0 tools=0/0"

let dir: string
let db: Database.Database
let stores: ReturnType<typeof createSqliteStores>

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "meridian-refusals-"))
  const dbPath = join(dir, "telemetry.db")
  stores = createSqliteStores(dbPath, 7)
  db = new Database(dbPath)
})

afterEach(() => {
  db.close()
  stores.close()
  rmSync(dir, { recursive: true, force: true })
})

function metric(requestId: string, profileId: string, overrides: Partial<RequestMetric> = {}): void {
  stores.telemetry.record({
    requestId, profileId, timestamp: SINCE + 1, adapter: "opencode", model: "opus[1m]",
    mode: "stream", isResume: false, isPassthrough: false, status: 401, error: "authentication_error",
    queueWaitMs: 0, proxyOverheadMs: 0, ttfbMs: null, upstreamDurationMs: 0, totalDurationMs: 0,
    contentBlocks: 0, textEvents: 0, ...overrides,
  })
}

function log(entry: DiagnosticLog): void {
  db.prepare("INSERT INTO diagnostic_logs (timestamp, level, category, request_id, message) VALUES (?, ?, ?, ?, ?)")
    .run(entry.timestamp, entry.level, entry.category, entry.requestId ?? null, entry.message)
}

function legacy(requestId: string, overrides: Partial<DiagnosticLog> = {}): void {
  log({
    requestId, timestamp: SINCE + 1, level: "error", category: "error",
    message: `${requestId} sdk_termination reason=unknown model=opus abort=none raw="HTTP 401 Unauthorized: injected Claude access was refused" envelope=unopened blocks=0 text=0 tools=0/0`,
    ...overrides,
  })
}

function marker(requestId: string, profileId: string, timestamp = SINCE + 1): void {
  log({ requestId, timestamp, level: "warn", category: "auth", message: injectedClaudeRefusalMarker(profileId) })
}

function coverWindow(): void {
  metric("history", "test-profile", { timestamp: SINCE - 1, status: 200, error: null })
  log({ level: "info", category: "session", timestamp: SINCE - 1, message: "synthetic history" })
}

it("counts finalized refusals by profile and request, including recovery without double-counting", () => {
  coverWindow()
  metric("failed", "work", { timestamp: SINCE })
  metric("failed", "work", { timestamp: SINCE })
  legacy("failed", { timestamp: SINCE })
  legacy("failed", { timestamp: SINCE })
  marker("failed", "work", SINCE)

  metric("recovered", "work", { status: 200, error: null })
  metric("recovered", "other-hop", { status: 200, error: null })
  marker("recovered", "work")
  marker("recovered", "work")

  metric("distinct", "personal", { timestamp: UNTIL - 1 })
  legacy("distinct", {
    timestamp: UNTIL - 1,
    message: "distinct stream_handler_failed HTTP 401 Unauthorized: injected Claude access was refused",
  })

  metric("both", "work")
  metric("both", "personal")
  marker("both", "work")
  marker("both", "personal")
  legacy("both")

  expect(stores.telemetry.countInjectedClaudeRefusals?.(UNTIL)).toEqual([
    { profileId: "personal", count: 2 }, { profileId: "work", count: 3 },
  ])
})

it("pairs a persisted recovery marker with the finalized profile even when its model uses a new spelling", () => {
  coverWindow()
  setSystemTime(SINCE + 1)
  try {
    stores.diagnostics.log({
      requestId: "retry", level: "warn", category: "auth", message: injectedClaudeRefusalMarker("work"),
    })
    metric("retry", "work", {
      model: "mythos[1m]", requestModel: "mythos", status: 200, error: null, timestamp: SINCE + 2,
    })
    metric("retry", "other-hop", { status: 200, error: null, timestamp: SINCE + 2 })
  } finally {
    setSystemTime()
  }
  stores.close()
  stores = createSqliteStores(join(dir, "telemetry.db"), 7)

  expect(stores.telemetry.countInjectedClaudeRefusals?.(UNTIL)).toEqual([{ profileId: "work", count: 1 }])
})

it.each([
  ["raw at end", "non-stream", false],
  ["raw then envelope", "stream", false],
  ["raw then stderr at end", "non-stream", true],
  ["raw then stderr then envelope", "stream", true],
] as const)("counts a persisted legacy refusal with %s", (_shape, mode, hasStderr) => {
  coverWindow()
  const abort = { cause: "none", aborted: false } as const
  const stderr = hasStderr ? '\nSubprocess stderr: synthetic "quote" and \\ and envelope=open' : ""
  const termination = extractSdkTermination(LEGACY_REFUSAL + stderr)
  const envelope = mode === "stream" ? STREAM_ENVELOPE : ""
  metric("legacy-shape", "work", { mode })
  legacy("legacy-shape", { message: `legacy-shape ${formatSdkTermination(termination, { model: "opus", abort })}${envelope}` })

  expect(stores.telemetry.countInjectedClaudeRefusals?.(UNTIL)).toEqual([{ profileId: "work", count: 1 }])
})

it("ignores out-of-window, non-Claude, unrelated and non-definite refusal evidence", () => {
  coverWindow()
  metric("old-metric", "old-metric", { timestamp: SINCE - 1 })
  legacy("old-metric")
  metric("old-log", "old-log")
  legacy("old-log", { timestamp: SINCE - 1 })
  metric("future-metric", "future-metric", { timestamp: UNTIL })
  legacy("future-metric")
  metric("future-log", "future-log")
  marker("future-log", "future-log", UNTIL)

  metric("chatgpt", "chatgpt", { adapter: "chatgpt" })
  legacy("chatgpt")
  marker("chatgpt", "chatgpt")
  metric("gemini", "gemini", { model: "gemini-3-pro" })
  legacy("gemini")
  metric("quota", "quota", { status: 429, error: "rate_limit_error" })
  legacy("quota")
  metric("plain-success", "plain-success", { status: 200, error: null })
  legacy("plain-success")
  metric("plain-auth", "plain-auth")
  legacy("plain-auth", { message: 'plain-auth sdk_termination reason=unknown raw="HTTP 401 Unauthorized: invalid key"' })
  metric("quote", "quote")
  legacy("quote", { message: 'quote sdk_termination reason=unknown raw="unrelated: injected Claude access was refused"' })
  metric("source-quote", "source-quote")
  legacy("source-quote", { message: 'source-quote sdk_termination reason=unknown source= raw="HTTP 401 Unauthorized: injected Claude access was refused" abort=none raw="HTTP 401 Unauthorized: invalid key"' })
  const quoted = `synthetic raw=${JSON.stringify(LEGACY_REFUSAL)} stderr="not a field"${STREAM_ENVELOPE}`
  metric("quoted-fields", "quoted-fields")
  legacy("quoted-fields", { message: `quoted-fields ${formatSdkTermination({ reason: "unknown", rawTail: quoted, stderrTail: quoted }, {
    abort: { cause: "none", aborted: false },
  })}${STREAM_ENVELOPE}` })
  metric("malformed-stderr", "malformed-stderr")
  legacy("malformed-stderr", { message: `malformed-stderr sdk_termination reason=unknown abort=none raw=${JSON.stringify(LEGACY_REFUSAL)} stderr="unfinished${STREAM_ENVELOPE}` })
  metric("untrusted-log-kind", "untrusted-log-kind")
  legacy("untrusted-log-kind", { category: "session" })
  metric("wrong-profile", "other-hop", { status: 200, error: null })
  marker("wrong-profile", "different")
  metric("different-request", "other-hop")
  legacy("unrelated-request")

  expect(stores.telemetry.countInjectedClaudeRefusals?.(UNTIL)).toEqual([])
})

it("does not turn missing or unreadable persisted coverage into a known zero", () => {
  metric("history", "test-profile", { timestamp: SINCE - 1, status: 200, error: null })
  log({ level: "info", category: "session", timestamp: SINCE + 1, message: "late history" })
  expect(stores.telemetry.countInjectedClaudeRefusals?.(UNTIL)).toBeUndefined()

  coverWindow()
  db.exec("DROP INDEX idx_logs_ts")
  expect(stores.telemetry.countInjectedClaudeRefusals?.(UNTIL)).toBeUndefined()
})

it("reports unknown after the running store loses a diagnostic write despite having older history", () => {
  coverWindow()
  db.exec(`CREATE TRIGGER refuse_diagnostic BEFORE INSERT ON diagnostic_logs
    BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END`)
  const reportError = spyOn(console, "error").mockImplementation(() => undefined)
  setSystemTime(SINCE + 1)
  try {
    stores.diagnostics.log({
      requestId: "retry", level: "warn", category: "auth", message: injectedClaudeRefusalMarker("work"),
    })
    metric("retry", "work", { status: 200, error: null })

    expect(stores.telemetry.countInjectedClaudeRefusals?.(UNTIL)).toBeUndefined()
  } finally {
    setSystemTime()
    reportError.mockRestore()
  }
})

it("refuses to guess the profile of a legacy refusal when two auth hops share the request ID", () => {
  coverWindow()
  metric("ambiguous", "first")
  metric("ambiguous", "second")
  legacy("ambiguous")

  expect(stores.telemetry.countInjectedClaudeRefusals?.(UNTIL)).toBeUndefined()
})

it("refuses a diagnostic window that exceeds the row budget instead of tallying a sample", () => {
  coverWindow()
  metric("refusal", "work")
  legacy("refusal")
  db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 100000)
    INSERT INTO diagnostic_logs (timestamp, level, category, message)
    SELECT ?, 'info', 'session', 'unrelated diagnostic' FROM n`).run(SINCE + 2)

  expect(stores.telemetry.countInjectedClaudeRefusals?.(UNTIL)).toBeUndefined()
})

it("returns 503 instead of a zero for the memory-only telemetry backend", async () => {
  const response = await createTelemetryRoutes().request("/injected-claude-refusals")

  expect(response.status).toBe(503)
})

it("serves only the aggregate through the real auth gate and configured SQLite store", () => {
  const now = Date.now()
  const old = now - 25 * 60 * 60 * 1000
  metric("history", "work", { timestamp: old, status: 200, error: null })
  log({ level: "info", category: "session", timestamp: old, message: "synthetic history" })
  metric("refusal", "work", { timestamp: now - 1_000 })
  legacy("refusal", { timestamp: now - 1_000 })

  const probe = Bun.spawnSync([process.execPath, "-e", `
    const { createProxyServer } = await import('./src/proxy/server');
    const { app } = createProxyServer({ port: 0, host: '127.0.0.1' });
    const endpoint = 'http://localhost/telemetry/injected-claude-refusals';
    const denied = await app.fetch(new Request(endpoint));
    const allowed = await app.fetch(new Request(endpoint, { headers: { 'x-api-key': 'synthetic-key' } }));
    console.log(JSON.stringify([denied.status, allowed.status, allowed.headers.get('cache-control'), await allowed.json()]));
    process.exit(0);
  `], {
    cwd: join(import.meta.dir, "../.."),
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      MERIDIAN_CONFIG_DIR: dir,
      MERIDIAN_SESSION_DIR: join(dir, "sessions"),
      MERIDIAN_TELEMETRY_PERSIST: "1",
      MERIDIAN_TELEMETRY_DB: join(dir, "telemetry.db"),
      MERIDIAN_API_KEY: "synthetic-key",
      MERIDIAN_QUIET: "1",
    },
  })

  expect(probe.exitCode, probe.stderr.toString()).toBe(0)
  expect(JSON.parse(probe.stdout.toString())).toEqual([401, 200, "no-store", { counts: [{ profileId: "work", count: 1 }] }])
})
