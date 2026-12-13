import type Database from "libsql"

export interface InjectedClaudeRefusalCount {
  readonly profileId: string
  readonly count: number
}

export const INJECTED_CLAUDE_REFUSAL_WINDOW_MS = 24 * 60 * 60 * 1000
const MAX_ROWS_PER_SOURCE = 100_000
const REFUSAL_MARKER_PREFIX = "injected_claude_access_refused:"
const LEGACY_REFUSAL = "HTTP 401 Unauthorized: injected Claude access was refused"

export function injectedClaudeRefusalMarker(profileId: string): string {
  return REFUSAL_MARKER_PREFIX + profileId
}

const COUNT_REFUSALS = `
WITH coverage AS MATERIALIZED (
  SELECT
    EXISTS (SELECT 1 FROM metrics INDEXED BY idx_metrics_ts WHERE timestamp <= @since)
    AND EXISTS (SELECT 1 FROM diagnostic_logs INDEXED BY idx_logs_ts WHERE timestamp <= @since)
    AND NOT EXISTS (
      SELECT 1 FROM metrics INDEXED BY idx_metrics_ts
      WHERE timestamp >= @since AND timestamp < @until LIMIT 1 OFFSET @cap
    )
    AND NOT EXISTS (
      SELECT 1 FROM diagnostic_logs INDEXED BY idx_logs_ts
      WHERE timestamp >= @since AND timestamp < @until LIMIT 1 OFFSET @cap
    ) AS known
), finalized AS MATERIALIZED (
  SELECT request_id, NULLIF(profile_id, '') AS profile_id, status, error, model
  FROM metrics INDEXED BY idx_metrics_ts
  WHERE timestamp >= @since AND timestamp < (SELECT CASE WHEN known THEN @until ELSE @since END FROM coverage)
    AND request_id <> '' AND COALESCE(adapter, '') NOT IN ('chatgpt', 'antigravity')
), markers AS MATERIALIZED (
  SELECT DISTINCT request_id,
    CASE WHEN category = 'auth' THEN substr(message, length(@prefix) + 1) END AS profile_id
  FROM diagnostic_logs INDEXED BY idx_logs_ts
  WHERE timestamp >= @since AND timestamp < (SELECT CASE WHEN known THEN @until ELSE @since END FROM coverage)
    AND request_id <> '' AND (
      (category = 'auth' AND level = 'warn' AND length(message) > length(@prefix)
        AND substr(message, 1, length(@prefix)) = @prefix)
      OR (category = 'error' AND level = 'error' AND (
        message = request_id || ' stream_handler_failed ' || @legacy
        OR (instr(message, request_id || ' sdk_termination reason=unknown ') = 1
          AND EXISTS (
            SELECT 1 FROM (
              SELECT
                -- The stream envelope has no quotes; trim back to the last JSON closing quote.
                rtrim(message, 'abcdefghijklmnopqrstuvwxyz0123456789_=/ ') AS fields,
                instr(substr(message, length(request_id) + 1), @legacyRaw || ' stderr="') AS stderrMarker
            )
            WHERE (fields = message
              OR substr(message, length(fields) + 1) GLOB ' envelope=open blocks=[0-9]* text=[0-9]* tools=[0-9]*/[0-9]*'
              OR substr(message, length(fields) + 1) GLOB ' envelope=unopened blocks=[0-9]* text=[0-9]* tools=[0-9]*/[0-9]*')
              AND (substr(fields, -length(@legacyRaw)) = @legacyRaw
                OR (stderrMarker > 0
                  AND json_valid(substr(fields, length(request_id) + stderrMarker + length(@legacyRaw || ' stderr=')))))
          ))
      ))
    )
), confirmed AS MATERIALIZED (
  SELECT profile_id, request_id FROM finalized
  WHERE (request_id, profile_id) IN (SELECT request_id, profile_id FROM markers WHERE profile_id IS NOT NULL)
), legacy_candidates AS (
  SELECT DISTINCT profile_id, request_id
  FROM finalized
  WHERE status = 401 AND error = 'authentication_error'
    AND (model IN ('haiku', 'sonnet', 'sonnet[1m]', 'opus', 'opus[1m]', 'fable', 'fable[1m]')
      OR model GLOB 'claude-*')
    AND request_id IN (SELECT request_id FROM markers WHERE profile_id IS NULL)
), attributed AS (
  SELECT profile_id, request_id FROM confirmed
  UNION
  SELECT CASE WHEN COUNT(*) = 1 THEN MIN(profile_id) END, request_id
  FROM legacy_candidates
  GROUP BY request_id
  HAVING COUNT(*) = 1 OR MAX(profile_id IS NULL
    OR (profile_id, request_id) NOT IN (SELECT profile_id, request_id FROM confirmed)) = 1
)
SELECT profile_id AS profileId, COUNT(*) AS count FROM attributed GROUP BY profile_id
UNION ALL SELECT NULL, 0 FROM coverage WHERE NOT known
ORDER BY profileId
`

export function countInjectedClaudeRefusals(
  db: Database.Database,
  until: number,
): readonly InjectedClaudeRefusalCount[] | undefined {
  const rows = db.prepare(COUNT_REFUSALS).all({
    since: until - INJECTED_CLAUDE_REFUSAL_WINDOW_MS,
    until,
    cap: MAX_ROWS_PER_SOURCE,
    prefix: REFUSAL_MARKER_PREFIX,
    legacy: LEGACY_REFUSAL,
    legacyRaw: ` raw=${JSON.stringify(LEGACY_REFUSAL)}`,
  })
  const counts: InjectedClaudeRefusalCount[] = []
  for (const row of rows) {
    if (typeof row !== "object" || row === null || !("profileId" in row) || !("count" in row) ||
      typeof row.profileId !== "string" || typeof row.count !== "number") return undefined
    counts.push({ profileId: row.profileId, count: row.count })
  }
  return counts
}
