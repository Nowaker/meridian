import Database from "libsql"
import { statSync } from "node:fs"
import type { RequestMetric, TelemetrySummary, ITelemetryStore, IDiagnosticLogStore, DiagnosticLog, TelemetryRetention, StageSpan, UsageStep } from "./types"
import { CACHE_KEEPALIVE_REQUEST_SOURCE, computeSummary } from "./percentiles"
import { getPricingOverrides } from "./pricingStore"
import { countInjectedClaudeRefusals, INJECTED_CLAUDE_REFUSAL_WINDOW_MS } from "./injectedClaudeRefusals"
import type { InjectedClaudeRefusalCount } from "./injectedClaudeRefusals"

const METRICS_SCHEMA = `
CREATE TABLE IF NOT EXISTS metrics (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id           TEXT    NOT NULL,
  timestamp            INTEGER NOT NULL,
  adapter              TEXT,
  request_source       TEXT,
  model                TEXT    NOT NULL,
  request_model        TEXT,
  mode                 TEXT    NOT NULL,
  is_resume            INTEGER NOT NULL,
  is_passthrough       INTEGER NOT NULL,
  lineage_type         TEXT,
  has_deferred_tools   INTEGER,
  deferred_tool_count  INTEGER,
  tool_count           INTEGER,
  discovered_tools     TEXT,
  session_discovered_count INTEGER,
  message_count        INTEGER,
  sdk_session_id       TEXT,
  client_session_id    TEXT,
  status               INTEGER NOT NULL,
  queue_wait_ms        REAL    NOT NULL,
  session_queue_wait_ms REAL   NOT NULL DEFAULT 0,
  sdk_queue_wait_ms     REAL   NOT NULL DEFAULT 0,
  proxy_overhead_ms    REAL    NOT NULL,
  ttfb_ms              REAL,
  upstream_duration_ms REAL    NOT NULL,
  total_duration_ms    REAL    NOT NULL,
  content_blocks       INTEGER NOT NULL,
  text_events          INTEGER NOT NULL,
  error                TEXT,
  input_tokens         INTEGER,
  output_tokens        INTEGER,
  cache_read_input_tokens INTEGER,
  cache_creation_input_tokens INTEGER,
  cache_hit_rate       REAL,
  profile_id           TEXT,
  envelope_violations  TEXT,
  route_kind           TEXT,
  route_group_id       TEXT,
  route_attempt        INTEGER,
  route_refused_bucket TEXT,
  reasoning_output_tokens INTEGER,
  chatgpt_fetch_reset_retries INTEGER,
  fallback_from_model  TEXT,
  resolved_model       TEXT,
  routing_require      TEXT,
  cybersec_preservation TEXT,
  cybersec_preservation_source TEXT,
  cyber_retry          TEXT,
  client_name          TEXT,
  client_version       TEXT,
  client_installation  TEXT,
  client_device        TEXT,
  purpose              TEXT,
  stages               TEXT,
  upstream_ttft_ms     REAL,
  client_address       TEXT,
  session_key          TEXT,
  requested_speed      TEXT,
  effective_speed      TEXT,
  history_omitted_messages INTEGER,
  history_omitted_tokens   INTEGER,
  history_trim_tries       INTEGER
);
CREATE INDEX IF NOT EXISTS idx_metrics_ts    ON metrics(timestamp);
CREATE INDEX IF NOT EXISTS idx_metrics_model ON metrics(model);
CREATE INDEX IF NOT EXISTS idx_metrics_session_success ON metrics(sdk_session_id, timestamp DESC, id DESC);
`

/**
 * Additive column migrations for existing databases. SQLite doesn't fail
 * the CREATE TABLE IF NOT EXISTS when new columns are added to the schema,
 * so any DB created before a given column existed needs ALTER TABLE.
 * Each entry runs at startup; errors (column already exists) are ignored.
 */
const METRICS_MIGRATIONS = [
  "ALTER TABLE metrics ADD COLUMN request_source TEXT",
  "ALTER TABLE metrics ADD COLUMN profile_id TEXT",
  "ALTER TABLE metrics ADD COLUMN envelope_violations TEXT",
  "ALTER TABLE metrics ADD COLUMN session_queue_wait_ms REAL NOT NULL DEFAULT 0",
  "ALTER TABLE metrics ADD COLUMN sdk_queue_wait_ms REAL NOT NULL DEFAULT 0",
  "ALTER TABLE metrics ADD COLUMN route_kind TEXT",
  "ALTER TABLE metrics ADD COLUMN route_group_id TEXT",
  "ALTER TABLE metrics ADD COLUMN route_attempt INTEGER",
  "ALTER TABLE metrics ADD COLUMN route_refused_bucket TEXT",
  "ALTER TABLE metrics ADD COLUMN reasoning_output_tokens INTEGER",
  "ALTER TABLE metrics ADD COLUMN chatgpt_fetch_reset_retries INTEGER",
  "ALTER TABLE metrics ADD COLUMN fallback_from_model TEXT",
  "ALTER TABLE metrics ADD COLUMN resolved_model TEXT",
  "ALTER TABLE metrics ADD COLUMN routing_require TEXT",
  "ALTER TABLE metrics ADD COLUMN cybersec_preservation TEXT",
  "ALTER TABLE metrics ADD COLUMN cybersec_preservation_source TEXT",
  "ALTER TABLE metrics ADD COLUMN cyber_retry TEXT",
  "ALTER TABLE metrics ADD COLUMN client_session_id TEXT",
  "ALTER TABLE metrics ADD COLUMN client_name TEXT",
  "ALTER TABLE metrics ADD COLUMN client_version TEXT",
  "ALTER TABLE metrics ADD COLUMN client_installation TEXT",
  "ALTER TABLE metrics ADD COLUMN client_device TEXT",
  "ALTER TABLE metrics ADD COLUMN purpose TEXT",
  "ALTER TABLE metrics ADD COLUMN stages TEXT",
  "ALTER TABLE metrics ADD COLUMN upstream_ttft_ms REAL",
  "ALTER TABLE metrics ADD COLUMN client_address TEXT",
  "ALTER TABLE metrics ADD COLUMN session_key TEXT",
  "ALTER TABLE metrics ADD COLUMN requested_speed TEXT",
  "ALTER TABLE metrics ADD COLUMN effective_speed TEXT",
  "ALTER TABLE metrics ADD COLUMN history_omitted_messages INTEGER",
  "ALTER TABLE metrics ADD COLUMN history_omitted_tokens INTEGER",
  "ALTER TABLE metrics ADD COLUMN history_trim_tries INTEGER",
]

const LOGS_SCHEMA = `
CREATE TABLE IF NOT EXISTS diagnostic_logs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  timestamp  INTEGER NOT NULL,
  level      TEXT    NOT NULL,
  category   TEXT    NOT NULL,
  request_id TEXT,
  message    TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_logs_ts  ON diagnostic_logs(timestamp);
CREATE INDEX IF NOT EXISTS idx_logs_cat ON diagnostic_logs(category);
`

const CLEANUP_INTERVAL = 1000

/**
 * How long a write waits for another connection's write lock. libsql's own
 * default is zero, so a row recorded while anything else writes the file - a
 * second process importing history, an operator's sqlite3 - fails at once and
 * is dropped, and a migration below fails as if its column already existed.
 * The driver is synchronous, so the wait blocks the event loop: long enough
 * for another connection's ordinary transaction. This cap applies to each
 * write, including diagnostic logs; a held lock can therefore stall every
 * stream for one second per attempted write and still drop that write.
 */
const BUSY_TIMEOUT_MS = 1000

function initializeDatabase(db: Database.Database): void {
  db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`)
  try {
    db.pragma("journal_mode = DELETE")
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "SQLITE_BUSY")) throw error
  }
  db.pragma("synchronous = NORMAL")
  db.exec(METRICS_SCHEMA)
  db.exec(LOGS_SCHEMA)
  // Additive schema migrations for existing DBs. Swallow "duplicate column"
  // errors so this is safe to rerun on every boot.
  for (const sql of METRICS_MIGRATIONS) {
    try { db.exec(sql) } catch { /* column already exists */ }
  }
}

interface TelemetryCoverage {
  lastLossAt: number
}

class SqliteTelemetryStore implements ITelemetryStore {
  private db: Database.Database
  private retentionMs: number
  private retentionDays: number
  private insertCount = 0
  private insertStmt: Database.Statement
  private countStmt: Database.Statement
  private oldestStmt: Database.Statement
  private readonly dbPath: string

  constructor(db: Database.Database, { retentionDays, dbPath }: { retentionDays: number; dbPath: string }, private readonly coverage: TelemetryCoverage) {
    this.db = db
    this.dbPath = dbPath
    this.retentionDays = retentionDays
    this.retentionMs = retentionDays * 24 * 60 * 60 * 1000

    this.insertStmt = db.prepare(`
      INSERT INTO metrics (
        request_id, timestamp, adapter, request_source, model, request_model, resolved_model, mode,
        is_resume, is_passthrough, lineage_type,
        has_deferred_tools, deferred_tool_count, tool_count, discovered_tools, session_discovered_count,
        message_count, sdk_session_id, client_session_id,
        status, queue_wait_ms, session_queue_wait_ms, sdk_queue_wait_ms, proxy_overhead_ms, ttfb_ms,
        upstream_duration_ms, total_duration_ms, content_blocks, text_events, error,
        input_tokens, output_tokens, cache_read_input_tokens,
        cache_creation_input_tokens, cache_hit_rate, profile_id, envelope_violations,
        route_kind, route_group_id, route_attempt, route_refused_bucket,
        reasoning_output_tokens, chatgpt_fetch_reset_retries, fallback_from_model, routing_require,
        cybersec_preservation, cybersec_preservation_source, cyber_retry,
        client_name, client_version, client_installation, client_device, purpose,
        stages, upstream_ttft_ms, client_address, session_key, requested_speed, effective_speed,
        history_omitted_messages, history_omitted_tokens, history_trim_tries
      ) VALUES (
        @requestId, @timestamp, @adapter, @requestSource, @model, @requestModel, @resolvedModel, @mode,
        @isResume, @isPassthrough, @lineageType,
        @hasDeferredTools, @deferredToolCount, @toolCount, @discoveredTools, @sessionDiscoveredCount,
        @messageCount, @sdkSessionId, @clientSessionId,
        @status, @queueWaitMs, @sessionQueueWaitMs, @sdkQueueWaitMs, @proxyOverheadMs, @ttfbMs,
        @upstreamDurationMs, @totalDurationMs, @contentBlocks, @textEvents, @error,
        @inputTokens, @outputTokens, @cacheReadInputTokens,
        @cacheCreationInputTokens, @cacheHitRate, @profileId, @envelopeViolations,
        @routeKind, @routeGroupId, @routeAttempt, @routeRefusedBucket,
        @reasoningOutputTokens, @chatGptFetchResetRetries, @fallbackFromModel, @routingRequire,
        @cybersecPreservation, @cybersecPreservationSource, @cyberRetry,
        @clientName, @clientVersion, @clientInstallation, @clientDevice, @purpose,
        @stages, @upstreamTtftMs, @clientAddress, @sessionKey, @requestedSpeed, @effectiveSpeed,
        @historyOmittedMessages, @historyOmittedTokens, @historyTrimTries
      )
    `)

    this.countStmt = db.prepare("SELECT COUNT(*) as cnt FROM metrics")
    // Served by idx_metrics_ts, so this stays a b-tree seek rather than the
    // table scan a MIN() over an unindexed column would be.
    this.oldestStmt = db.prepare("SELECT MIN(timestamp) as oldest FROM metrics")
  }

  record(metric: RequestMetric): void {
    try {
      this.insertStmt.run({
        requestId: metric.requestId,
        timestamp: metric.timestamp,
        adapter: metric.adapter ?? null,
        requestSource: metric.requestSource ?? null,
        model: metric.model,
        requestModel: metric.requestModel ?? null,
        resolvedModel: metric.resolvedModel ?? null,
        mode: metric.mode,
        isResume: metric.isResume ? 1 : 0,
        isPassthrough: metric.isPassthrough ? 1 : 0,
        lineageType: metric.lineageType ?? null,
        hasDeferredTools: metric.hasDeferredTools ? 1 : metric.hasDeferredTools === false ? 0 : null,
        deferredToolCount: metric.deferredToolCount ?? null,
        toolCount: metric.toolCount ?? null,
        discoveredTools: metric.discoveredTools ? JSON.stringify(metric.discoveredTools) : null,
        sessionDiscoveredCount: metric.sessionDiscoveredCount ?? null,
        messageCount: metric.messageCount ?? null,
        sdkSessionId: metric.sdkSessionId ?? null,
        clientSessionId: metric.clientSessionId ?? null,
        status: metric.status,
        queueWaitMs: metric.queueWaitMs,
        sessionQueueWaitMs: metric.sessionQueueWaitMs ?? 0,
        sdkQueueWaitMs: metric.sdkQueueWaitMs ?? 0,
        proxyOverheadMs: metric.proxyOverheadMs,
        ttfbMs: metric.ttfbMs ?? null,
        upstreamDurationMs: metric.upstreamDurationMs,
        totalDurationMs: metric.totalDurationMs,
        contentBlocks: metric.contentBlocks,
        textEvents: metric.textEvents,
        error: metric.error ?? null,
        inputTokens: metric.inputTokens ?? null,
        outputTokens: metric.outputTokens ?? null,
        cacheReadInputTokens: metric.cacheReadInputTokens ?? null,
        cacheCreationInputTokens: metric.cacheCreationInputTokens ?? null,
        cacheHitRate: metric.cacheHitRate ?? null,
        profileId: metric.profileId ?? null,
        // JSON text; the common clean case stays NULL.
        envelopeViolations: metric.envelopeViolations && metric.envelopeViolations.length > 0
          ? JSON.stringify(metric.envelopeViolations)
          : null,
        routeKind: metric.routeKind ?? null,
        routeGroupId: metric.routeGroupId ?? null,
        routeAttempt: metric.routeAttempt ?? null,
        routeRefusedBucket: metric.routeRefusedBucket ?? null,
        reasoningOutputTokens: metric.reasoningOutputTokens ?? null,
        chatGptFetchResetRetries: metric.chatGptFetchResetRetries ?? null,
        fallbackFromModel: metric.fallbackFromModel ?? null,
        routingRequire: metric.routingRequire && metric.routingRequire.length > 0 ? JSON.stringify(metric.routingRequire) : null,
        cybersecPreservation: metric.cybersecPreservation ?? null,
        cybersecPreservationSource: metric.cybersecPreservationSource ?? null,
        cyberRetry: metric.cyberRetry ?? null,
        clientName: metric.client?.name ?? null,
        clientVersion: metric.client?.version ?? null,
        clientInstallation: metric.client?.installation ?? null,
        clientDevice: metric.client?.device ?? null,
        purpose: metric.purpose ?? null,
        stages: metric.stages && metric.stages.length > 0 ? JSON.stringify(metric.stages) : null,
        upstreamTtftMs: metric.upstreamTtftMs ?? null,
        clientAddress: metric.clientAddress ?? null,
        sessionKey: metric.sessionKey ?? null,
        requestedSpeed: metric.requestedSpeed ?? null,
        effectiveSpeed: metric.effectiveSpeed ?? null,
        historyOmittedMessages: metric.historyOmittedMessages ?? null,
        historyOmittedTokens: metric.historyOmittedTokens ?? null,
        historyTrimTries: metric.historyTrimTries ?? null,
      })
    } catch (err) {
      this.coverage.lastLossAt = Date.now()
      console.error("[telemetry] SQLite write failed, skipping:", err)
      return
    }
    if (++this.insertCount % CLEANUP_INTERVAL === 0) {
      this.cleanup()
    }
  }

  countInjectedClaudeRefusals(until: number): readonly InjectedClaudeRefusalCount[] | undefined {
    if (this.retentionMs < INJECTED_CLAUDE_REFUSAL_WINDOW_MS ||
      this.coverage.lastLossAt >= until - INJECTED_CLAUDE_REFUSAL_WINDOW_MS) return undefined
    try {
      return countInjectedClaudeRefusals(this.db, until)
    } catch (error) {
      if (error instanceof Error) return undefined
      throw error
    }
  }

  get size(): number {
    try {
      return (this.countStmt.get() as { cnt: number }).cnt
    } catch {
      return 0
    }
  }

  describe(): TelemetryRetention {
    let oldestTimestamp: number | null = null
    try {
      oldestTimestamp = (this.oldestStmt.get() as { oldest: number | null }).oldest ?? null
    } catch { /* reported as unknown rather than failing the whole page */ }
    return {
      kind: "sqlite",
      held: this.size,
      retentionDays: this.retentionDays,
      dbPath: this.dbPath,
      dbBytes: this.fileBytes(),
      oldestTimestamp,
    }
  }

  /** Database plus its write-ahead log, which after a busy hour and before a
   *  checkpoint holds a real share of the bytes on disk. */
  private fileBytes(): number | undefined {
    let total: number | undefined
    for (const suffix of ["", "-wal"]) {
      try {
        total = (total ?? 0) + statSync(`${this.dbPath}${suffix}`).size
      } catch { /* absent: no WAL yet, or the db itself is gone */ }
    }
    return total
  }

  getRecent(options: { limit?: number; since?: number; until?: number; model?: string } = {}): RequestMetric[] {
    const { limit = 50, since, until, model } = options
    const conditions: string[] = []
    const params: Record<string, unknown> = { limit }

    if (since !== undefined) {
      conditions.push("timestamp >= @since")
      params.since = since
    }
    if (until !== undefined) {
      conditions.push("timestamp < @until")
      params.until = until
    }
    if (model !== undefined) {
      conditions.push("model = @model")
      params.model = model
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : ""
    const sql = `SELECT * FROM metrics ${where} ORDER BY timestamp DESC, id DESC LIMIT @limit`

    try {
      const rows = this.db.prepare(sql).all(params) as Record<string, unknown>[]
      return rows.map(rowToMetric)
    } catch {
      return []
    }
  }

  getUsageSteps(since: number, provider: "claude" | "chatgpt" = "claude"): UsageStep[] {
    const text = (value: unknown): string | undefined => typeof value === "string" ? value : undefined
    try {
      const rows = this.db.prepare(`
        SELECT timestamp, adapter, profile_id, session_key, client_session_id, request_source, coalesce(request_model, model) AS model,
          input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens
        FROM metrics
        WHERE timestamp >= ? AND error IS NULL AND profile_id IS NOT NULL AND input_tokens IS NOT NULL
          AND ${provider === "chatgpt" ? "adapter = 'chatgpt'" : "(adapter IS NULL OR adapter != 'chatgpt')"}
        ORDER BY timestamp, id`).all(since) as Record<string, unknown>[]
      return rows.map(r => ({
        timestamp: Number(r.timestamp), adapter: text(r.adapter), profileId: String(r.profile_id),
        sessionKey: text(r.session_key), clientSessionId: text(r.client_session_id),
        keepalive: r.request_source === CACHE_KEEPALIVE_REQUEST_SOURCE,
        model: String(r.model), inputTokens: Number(r.input_tokens), outputTokens: Number(r.output_tokens ?? 0),
        cacheReadInputTokens: Number(r.cache_read_input_tokens ?? 0), cacheCreationInputTokens: Number(r.cache_creation_input_tokens ?? 0),
      }))
    } catch (error) {
      console.error("[telemetry] SQLite read of recent use failed; sessions are placed without it:", error)
      return []
    }
  }

  getLastForSession(sdkSessionId: string): RequestMetric | undefined {
    try {
      const row = this.db.prepare(
        `SELECT * FROM metrics WHERE sdk_session_id = ? AND error IS NULL
           AND (request_source IS NULL OR request_source != ?)
         ORDER BY timestamp DESC, id DESC LIMIT 1`
      ).get(sdkSessionId, CACHE_KEEPALIVE_REQUEST_SOURCE) as Record<string, unknown> | undefined
      return row ? rowToMetric(row) : undefined
    } catch {
      return undefined
    }
  }

  summarize(windowMs: number = 60 * 60 * 1000): TelemetrySummary {
    const since = Date.now() - windowMs
    const metrics = this.getRecent({ limit: 100_000, since })
    return computeSummary(metrics, windowMs, getPricingOverrides())
  }

  clear(): void {
    try {
      this.db.exec("DELETE FROM metrics")
      this.coverage.lastLossAt = Date.now()
    } catch { /* ignore */ }
  }

  cleanup(): void {
    try {
      const cutoff = Date.now() - this.retentionMs
      this.db.prepare("DELETE FROM metrics WHERE timestamp < ?").run(cutoff)
      this.db.prepare("DELETE FROM diagnostic_logs WHERE timestamp < ?").run(cutoff)
      this.db.pragma("wal_checkpoint(TRUNCATE)")
    } catch (err) {
      console.error("[telemetry] SQLite cleanup failed:", err)
    }
  }
}

class SqliteDiagnosticLogStore implements IDiagnosticLogStore {
  private db: Database.Database
  private insertStmt: Database.Statement

  constructor(db: Database.Database, private readonly coverage: TelemetryCoverage) {
    this.db = db
    this.insertStmt = db.prepare(`
      INSERT INTO diagnostic_logs (timestamp, level, category, request_id, message)
      VALUES (@timestamp, @level, @category, @requestId, @message)
    `)
  }

  log(entry: Omit<DiagnosticLog, "timestamp">): void {
    try {
      this.insertStmt.run({
        timestamp: Date.now(),
        level: entry.level,
        category: entry.category,
        requestId: entry.requestId ?? null,
        message: entry.message,
      })
    } catch (err) {
      this.coverage.lastLossAt = Date.now()
      console.error("[telemetry] SQLite log write failed:", err)
    }
  }

  session(message: string, requestId?: string): void {
    this.log({ level: "info", category: "session", message, requestId })
  }

  lineage(message: string, requestId?: string): void {
    this.log({ level: "warn", category: "lineage", message, requestId })
  }

  error(message: string, requestId?: string): void {
    this.log({ level: "error", category: "error", message, requestId })
  }

  getRecent(options: { limit?: number; since?: number; category?: string } = {}): DiagnosticLog[] {
    const { limit = 100, since, category } = options
    const conditions: string[] = []
    const params: Record<string, unknown> = { limit }

    if (since !== undefined) {
      conditions.push("timestamp >= @since")
      params.since = since
    }
    if (category !== undefined) {
      conditions.push("category = @category")
      params.category = category
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : ""
    const sql = `SELECT * FROM diagnostic_logs ${where} ORDER BY timestamp DESC, id DESC LIMIT @limit`

    try {
      const rows = this.db.prepare(sql).all(params) as Record<string, unknown>[]
      return rows.map((r) => ({
        timestamp: r.timestamp as number,
        level: r.level as DiagnosticLog["level"],
        category: r.category as DiagnosticLog["category"],
        requestId: (r.request_id as string) ?? undefined,
        message: r.message as string,
      }))
    } catch {
      return []
    }
  }

  clear(): void {
    try {
      this.db.exec("DELETE FROM diagnostic_logs")
      this.coverage.lastLossAt = Date.now()
    } catch { /* ignore */ }
  }
}

function parseStringList(raw: unknown): string[] | undefined {
  if (typeof raw !== "string" || raw.length === 0) return undefined
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((v) => typeof v === "string") : undefined
  } catch {
    return undefined
  }
}

function rowToMetric(r: Record<string, unknown>): RequestMetric {
  const { client_name: name, client_version: version, client_installation: installation, client_device: device, purpose } = r
  const { requested_speed: requestedSpeed, effective_speed: effectiveSpeed } = r
  const { cybersec_preservation: preservation, cybersec_preservation_source: preservationSource, cyber_retry: cyberRetry } = r
  return {
    requestId: r.request_id as string,
    timestamp: r.timestamp as number,
    adapter: (r.adapter as string) ?? undefined,
    requestSource: (r.request_source as string) ?? undefined,
    model: r.model as string,
    requestModel: (r.request_model as string) ?? undefined,
    resolvedModel: (r.resolved_model as string) ?? undefined,
    mode: r.mode as RequestMetric["mode"],
    isResume: r.is_resume === 1,
    isPassthrough: r.is_passthrough === 1,
    lineageType: (r.lineage_type as RequestMetric["lineageType"]) ?? undefined,
    hasDeferredTools: r.has_deferred_tools === 1 ? true : r.has_deferred_tools === 0 ? false : undefined,
    deferredToolCount: (r.deferred_tool_count as number) ?? undefined,
    toolCount: (r.tool_count as number) ?? undefined,
    discoveredTools: r.discovered_tools ? JSON.parse(r.discovered_tools as string) : undefined,
    sessionDiscoveredCount: (r.session_discovered_count as number) ?? undefined,
    messageCount: (r.message_count as number) ?? undefined,
    sdkSessionId: (r.sdk_session_id as string) ?? undefined,
    clientSessionId: typeof r.client_session_id === "string" ? r.client_session_id : undefined,
    status: r.status as number,
    queueWaitMs: r.queue_wait_ms as number,
    sessionQueueWaitMs: (r.session_queue_wait_ms as number) ?? 0,
    sdkQueueWaitMs: (r.sdk_queue_wait_ms as number) ?? 0,
    proxyOverheadMs: r.proxy_overhead_ms as number,
    ttfbMs: (r.ttfb_ms as number) ?? null,
    upstreamDurationMs: r.upstream_duration_ms as number,
    totalDurationMs: r.total_duration_ms as number,
    contentBlocks: r.content_blocks as number,
    textEvents: r.text_events as number,
    error: (r.error as string) ?? null,
    inputTokens: (r.input_tokens as number) ?? undefined,
    outputTokens: (r.output_tokens as number) ?? undefined,
    cacheReadInputTokens: (r.cache_read_input_tokens as number) ?? undefined,
    cacheCreationInputTokens: (r.cache_creation_input_tokens as number) ?? undefined,
    cacheHitRate: (r.cache_hit_rate as number) ?? undefined,
    profileId: (r.profile_id as string) ?? undefined,
    envelopeViolations: parseStringList(r.envelope_violations),
    routeKind: (r.route_kind as RequestMetric["routeKind"]) ?? undefined,
    routeGroupId: (r.route_group_id as string) ?? undefined,
    routeAttempt: (r.route_attempt as number) ?? undefined,
    routeRefusedBucket: (r.route_refused_bucket as string) ?? undefined,
    reasoningOutputTokens: (r.reasoning_output_tokens as number) ?? undefined,
    chatGptFetchResetRetries: (r.chatgpt_fetch_reset_retries as number) ?? undefined,
    fallbackFromModel: (r.fallback_from_model as string) ?? undefined,
    routingRequire: parseStringList(r.routing_require),
    ...(preservation === "on" || preservation === "off" ? { cybersecPreservation: preservation } : {}),
    ...(preservationSource === "header" || preservationSource === "default" ? { cybersecPreservationSource: preservationSource } : {}),
    ...(cyberRetry === "retry" || cyberRetry === "affinity" ? { cyberRetry } : {}),
    ...(typeof name === "string" ? {
      client: {
        name,
        ...(typeof version === "string" ? { version } : {}),
        ...(typeof installation === "string" ? { installation } : {}),
        ...(typeof device === "string" ? { device } : {}),
      },
    } : {}),
    ...(typeof purpose === "string" ? { purpose } : {}),
    ...parseStages(r.stages),
    ...(typeof r.upstream_ttft_ms === "number" ? { upstreamTtftMs: r.upstream_ttft_ms } : {}),
    ...(typeof r.client_address === "string" ? { clientAddress: r.client_address } : {}),
    ...(typeof r.session_key === "string" ? { sessionKey: r.session_key } : {}),
    ...(requestedSpeed === "fast" || requestedSpeed === "standard" ? { requestedSpeed } : {}),
    ...(effectiveSpeed === "fast" || effectiveSpeed === "standard" ? { effectiveSpeed } : {}),
    ...(typeof r.history_omitted_messages === "number" ? { historyOmittedMessages: r.history_omitted_messages } : {}),
    ...(typeof r.history_omitted_tokens === "number" ? { historyOmittedTokens: r.history_omitted_tokens } : {}),
    ...(typeof r.history_trim_tries === "number" ? { historyTrimTries: r.history_trim_tries } : {}),
  }
}

function parseStages(raw: unknown): { stages?: StageSpan[] } {
  if (typeof raw !== "string" || raw.length === 0) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return {}
    const stages = parsed.filter((span): span is StageSpan =>
      typeof span === "object" && span !== null && typeof span.name === "string" &&
      typeof span.start === "number" && typeof span.dur === "number" && typeof span.attempt === "number")
    return stages.length > 0 ? { stages } : {}
  } catch {
    return {}
  }
}

export function createSqliteStores(dbPath: string, retentionDays: number) {
  const db = new Database(dbPath)
  try {
    initializeDatabase(db)
    const coverage = { lastLossAt: -Infinity }
    return {
      telemetry: new SqliteTelemetryStore(db, { retentionDays, dbPath }, coverage) as ITelemetryStore,
      diagnostics: new SqliteDiagnosticLogStore(db, coverage) as IDiagnosticLogStore,
      close: () => { try { db.close() } catch { /* ignore */ } },
    }
  } catch (error) {
    db.close()
    throw error
  }
}
