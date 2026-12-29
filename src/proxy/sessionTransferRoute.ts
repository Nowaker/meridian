/**
 * The two ends of a pulled session (sessionTransfer.ts): the route a Meridian
 * serves a conversation's bundle on, and the source a Meridian fetches one
 * with from the Meridian that served the conversation last.
 *
 * The route reaches other machines through the tailnet's direct Meridian
 * names, so nothing about the caller's address is trusted: every request must
 * carry the fleet's session transfer secret (sessionTransferSecret.ts) as
 * `Authorization: Bearer`. Without it every request gets the same 401,
 * whether the session exists or not; only a caller with the secret learns
 * that one does not (404). Browser requests are refused outright.
 */
import type { Context } from "hono"
import { promisify } from "node:util"
import { gzip } from "node:zlib"
import { encodeSessionBundle, exportSessionBundle, isClientSessionId, SESSION_BUNDLE_MAX_BYTES, type ExportSources, type SessionBundleSource } from "./sessionTransfer"
import { bearerSecret, sessionTransferSecretMatches, type SessionTransferSecrets } from "./sessionTransferSecret"

export const SESSION_TRANSFER_PATH = "/session-transfer"
/** In `GET /settings/api/routing` while this Meridian serves and pulls moved sessions. */
export const SESSION_TRANSFER_CAPABILITY = "session-transcript-pull-v1"
/** Bundles served at once; a third caller is told to come back. */
const MAX_CONCURRENT_EXPORTS = 2
/** What the source reads at most: the largest transcript plus the header line. */
const MAX_RESPONSE_BYTES = SESSION_BUNDLE_MAX_BYTES + 8 * 1024 * 1024 + 1

const gzipAsync = promisify(gzip)

export function sessionTransferRoute(deps: {
  readonly enabled: () => boolean
  readonly secrets: () => SessionTransferSecrets | undefined
  readonly sources: () => ExportSources
  readonly log: (event: string, fields: Record<string, unknown>) => void
  /** Called with each session whose bundle was served. */
  readonly served?: (sessionId: string) => void
}): (c: Context) => Promise<Response> {
  let running = 0
  return async (c) => {
    const headers = c.req.raw.headers
    if (headers.has("origin") || headers.has("cookie") || headers.has("sec-fetch-site")) {
      return c.json({ code: "browser_refused" }, 403, { "Cache-Control": "no-store" })
    }
    const unauthorized = () => c.json({ code: "unauthorized" }, 401, { "Cache-Control": "no-store", "WWW-Authenticate": "Bearer" })
    const notFound = () => c.json({ code: "not_found" }, 404, { "Cache-Control": "no-store" })
    let secrets: SessionTransferSecrets | undefined
    try {
      secrets = deps.secrets()
    } catch (error) {
      deps.log("session.transfer_secret_unusable", { error: error instanceof Error ? error.message : String(error) })
      return unauthorized()
    }
    if (!sessionTransferSecretMatches(bearerSecret(c.req.header("authorization")), secrets)) return unauthorized()
    const sessionId = c.req.param("sessionId")
    if (!deps.enabled() || !isClientSessionId(sessionId)) return notFound()
    if (running >= MAX_CONCURRENT_EXPORTS) return c.json({ code: "busy" }, 503, { "Cache-Control": "no-store" })
    running += 1
    try {
      const exported = exportSessionBundle(sessionId, deps.sources())
      if (!exported.ok) {
        deps.log("session.transfer_refused", { reason: exported.reason })
        if (exported.reason === "busy") return c.json({ code: "busy" }, 409, { "Cache-Control": "no-store" })
        if (exported.reason === "too-large") return c.json({ code: "too_large" }, 413, { "Cache-Control": "no-store" })
        return notFound()
      }
      const encoded = encodeSessionBundle(exported.bundle)
      const compressed = /\bgzip\b/.test(c.req.header("accept-encoding") ?? "")
      const body = compressed ? await gzipAsync(encoded) : encoded
      deps.log("session.transfer_served", { bytes: encoded.byteLength, sent: body.byteLength })
      deps.served?.(sessionId)
      return new Response(body, {
        headers: {
          "Content-Type": "application/octet-stream",
          "Cache-Control": "no-store",
          ...(compressed ? { "Content-Encoding": "gzip" } : {}),
        },
      })
    } finally {
      running -= 1
    }
  }
}

/** Why a pull never asked, or could not use the answer: the request's `pull=replay:<reason>`. */
export class SessionPullRefusal extends Error {
  constructor(readonly reason: string) {
    super(reason)
    this.name = "SessionPullRefusal"
  }
}

/** An HTTPS origin and nothing else, or undefined. */
export function peerOrigin(value: string): string | undefined {
  let url: URL
  try { url = new URL(value) } catch { return undefined }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return undefined
  if (url.pathname !== "/" && url.pathname !== "") return undefined
  return url.origin
}

/**
 * Fetches bundles over HTTPS, and only from an origin this Meridian's own
 * peer list names: an address that arrives in the header alone is never
 * asked, so the secret goes nowhere else. Redirects are not followed.
 * While a changed secret is still reaching every machine, a peer that holds
 * only the one before refuses the current one: the previous one is tried
 * once more, for as long as it is accepted.
 */
export function httpSessionBundleSource(deps: {
  readonly peers: () => readonly string[]
  readonly secrets: () => SessionTransferSecrets | undefined
  readonly fetch?: typeof fetch
  readonly now?: () => number
}): SessionBundleSource {
  return async (from, sessionId, signal) => {
    const origin = peerOrigin(from)
    if (!origin || !deps.peers().some(peer => peerOrigin(peer) === origin)) throw new SessionPullRefusal("peer-unknown")
    if (!isClientSessionId(sessionId)) throw new SessionPullRefusal("no-session")
    let secrets: SessionTransferSecrets | undefined
    try { secrets = deps.secrets() } catch { secrets = undefined }
    if (!secrets) throw new SessionPullRefusal("no-secret")
    const ask = (secret: string) => (deps.fetch ?? fetch)(`${origin}${SESSION_TRANSFER_PATH}/${sessionId}`, {
      headers: { Authorization: `Bearer ${secret}`, "Accept-Encoding": "gzip" },
      redirect: "manual",
      signal,
    })
    let response = await ask(secrets.current)
    const previous = secrets.previous
    if (response.status === 401 && previous && (deps.now ?? Date.now)() < previous.until) {
      await response.body?.cancel()
      response = await ask(previous.secret)
    }
    if ([401, 404, 409, 413, 503].includes(response.status)) {
      await response.body?.cancel()
      return undefined
    }
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel()
      throw new SessionPullRefusal("peer-failed")
    }
    const chunks: Uint8Array[] = []
    let bytes = 0
    for await (const chunk of response.body) {
      bytes += chunk.byteLength
      if (bytes > MAX_RESPONSE_BYTES) {
        await response.body.cancel().catch(() => undefined)
        throw new SessionPullRefusal("too-large")
      }
      chunks.push(chunk)
    }
    return Buffer.concat(chunks, bytes)
  }
}
