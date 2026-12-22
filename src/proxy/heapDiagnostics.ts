import type { Context } from "hono"
import { trustedLoopback } from "./injectedTokenRoutes"
import { TOKEN_ROUTE_SECRET_HEADER, tokenRouteSecretMatches } from "./tokenRouteSecret"

const MAX_HEAP_BYTES = 64 * 1024 * 1024
const COOLDOWN_MS = 60_000
const MAX_TYPE_ROWS = 128
const MAX_TYPE_NAME_BYTES = 128
const BUN_JSC_MODULE: string = "bun:jsc"
let nextWalkAt = 0

export interface HeapDiagnosticsSources {
  inFlightCount(): number
  /** Entry count per long-lived in-memory collection. Each must be O(1): this runs on every request to the route. */
  cacheCounts(): Record<string, number>
}

export function heapDiagnostics({ inFlightCount, cacheCounts }: HeapDiagnosticsSources) {
  const typesEnabled = process.env.MERIDIAN_HEAP_DIAGNOSTICS_TYPES === "1"
  return async (c: Context): Promise<Response> => {
    if (!trustedLoopback(c)) return c.json({ code: "loopback_required" }, 403)
    const secret = c.req.header(TOKEN_ROUTE_SECRET_HEADER)
    if (secret === undefined) return c.json({ code: "token_secret_required" }, 403)
    try {
      if (!tokenRouteSecretMatches(secret, "existing")) return c.json({ code: "token_secret_required" }, 403)
    } catch (error) {
      if (!(error instanceof Error)) throw error
      return c.json({ code: "token_secret_unavailable" }, 503)
    }

    const jsc: typeof import("bun:jsc") | undefined = process.versions.bun ? await import(BUN_JSC_MODULE) : undefined
    const scalar = {
      pid: process.pid,
      asOf: new Date().toISOString(),
      memory: process.memoryUsage(),
      bunHeapSize: jsc?.heapSize() ?? null,
      inFlight: inFlightCount(),
      caches: cacheCounts(),
    }
    if (c.req.raw.method !== "GET" || c.req.query("types") !== "1") return c.json(scalar)
    if (!jsc || scalar.bunHeapSize === null) return c.json({ ...scalar, code: "types_unsupported" }, 501)
    if (!typesEnabled) return c.json({ ...scalar, code: "types_disabled" }, 409)
    if (scalar.inFlight !== 0) return c.json({ ...scalar, code: "types_busy" }, 503)
    if (!Number.isFinite(scalar.bunHeapSize) || scalar.bunHeapSize > MAX_HEAP_BYTES) {
      return c.json({ ...scalar, code: "types_heap_limit" }, 503)
    }
    const now = performance.now()
    if (now < nextWalkAt) return c.json({ ...scalar, code: "types_cooldown" }, 429, {
      "Retry-After": String(Math.ceil((nextWalkAt - now) / 1000)),
    })
    nextWalkAt = now + COOLDOWN_MS

    try {
      const counts = Object.entries(jsc.heapStats().objectTypeCounts)
      const types = counts.filter(([type, count]) => Buffer.byteLength(type) <= MAX_TYPE_NAME_BYTES && Number.isSafeInteger(count) && count >= 0)
        .slice(0, MAX_TYPE_ROWS).map(([type, count]) => ({ type, count }))
      return c.json({ ...scalar, types, truncated: types.length < counts.length })
    } catch (error) {
      if (!(error instanceof Error)) throw error
      return c.json({ ...scalar, code: "types_failed" }, 503)
    }
  }
}
