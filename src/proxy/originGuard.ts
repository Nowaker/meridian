/**
 * Which names Meridian answers under, which browser pages may call it, and
 * which of them get a CORS read.
 *
 * Without MERIDIAN_API_KEY nothing but the browser's same-origin policy keeps
 * an arbitrary web page from spending the subscription through 127.0.0.1 and
 * reading the reply. Two things defeat that policy, and both are refused on
 * every route:
 *
 * - A wildcard CORS grant. A page's `Origin` must be Meridian's own (the
 *   request's `Host`, `:443`/`:80` implied by https/http), Meridian's own
 *   page on another of its names - `https://<name>` on the default port for
 *   an exact MERIDIAN_ALLOWED_HOSTS entry or the public URL, since a failover
 *   ingress may hand the request on under a different `Host` - listed in
 *   MERIDIAN_ALLOWED_ORIGINS, or a GET of a sign-in status probe - the one
 *   cross-origin read Meridian's own page makes, keyed by an unguessable
 *   sign-in id. Allowed origins get their own origin echoed, never `*`. An
 *   allowed origin may call even when the browser says it is cross-site.
 * - DNS rebinding: an attacker's name resolving to 127.0.0.1 makes the page
 *   same-origin with Meridian, so it sends whatever `Origin`, `X-Forwarded-*`
 *   or no headers it likes. Its request still carries the attacker's name in
 *   `Host`, so `Host` must be a name Meridian is served under: loopback
 *   (`localhost`, `*.localhost`, 127.0.0.0/8, `[::1]`), an IP literal, or a
 *   name configured in MERIDIAN_ALLOWED_HOSTS (`.example.com` also admits its
 *   subdomains), MERIDIAN_ALLOWED_ORIGINS, or the public URL
 *   (MERIDIAN_PUBLIC_URL or the saved `publicUrl` setting, which is read from
 *   disk only for a name nothing else admits).
 *
 * Requests with no `Origin` (SDKs, curl, the CLI) are otherwise untouched. A
 * browser request marked `Sec-Fetch-Site: cross-site` without an allowed
 * `Origin` is refused unless it is the identity provider's top-level redirect
 * to a sign-in callback (`/callback`, `/callback/<id>/...`), which checks its
 * own single-use state.
 */
import type { Context, MiddlewareHandler } from "hono"
import { cors } from "hono/cors"
import { isIP } from "node:net"
import { env } from "../env"
import { getSetting } from "../settings"
import { isLoopbackHost } from "./inflight"
import { normalizePublicUrl } from "./oauthCallbacks"
import { errorEnvelope, recoveryFor } from "./refusal"

const PROBE_PATHS = ["/profiles/login/status"]
const PROBE_PREFIXES = ["/sign-in/claude/probe/"]

/**
 * `value` as an http(s) origin, or undefined. A browser's `Origin` must
 * already be canonical; a configured one may differ in case, spell out the
 * default port or end in `/`, but carries no credentials, path, query or
 * fragment.
 */
function canonicalOrigin(value: string, configured = false): string | undefined {
  try {
    const url = new URL(value)
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined
    if (!configured) return url.origin === value ? url.origin : undefined
    return url.username === "" && url.password === "" && url.pathname === "/" && url.search === "" && url.hash === "" && !value.includes("?") && !value.includes("#")
      ? url.origin : undefined
  } catch {
    return undefined
  }
}

function listSetting(name: string): string[] {
  return (env(name) ?? "").split(",").map(item => item.trim().toLowerCase()).filter(Boolean)
}

function configuredOrigins(): Set<string> {
  return new Set(listSetting("ALLOWED_ORIGINS").flatMap(item => canonicalOrigin(item, true) ?? []))
}

function hostnameOfUrl(value: string | null): string | undefined {
  return value === null ? undefined : new URL(value).hostname
}

/** Exact names, and `.suffix` entries that admit every subdomain of `suffix`. */
function configuredHosts(): string[] {
  const hosts = listSetting("ALLOWED_HOSTS")
  for (const origin of configuredOrigins()) hosts.push(new URL(origin).hostname)
  const publicHost = hostnameOfUrl(normalizePublicUrl(env("PUBLIC_URL")))
  if (publicHost !== undefined) hosts.push(publicHost)
  return hosts
}

function hostnameOf(authority: string): string | undefined {
  try {
    const url = new URL(`http://${authority}`)
    return url.host === authority.toLowerCase() || url.host === authority.toLowerCase().replace(/:80$/, "") ? url.hostname : undefined
  } catch {
    return undefined
  }
}

/** Whether `hostname` is a name configured for Meridian, as opposed to loopback or an IP literal. */
function configuredName(hostname: string): boolean {
  if (configuredHosts().some(entry => entry.startsWith(".") ? hostname.endsWith(entry) || hostname === entry.slice(1) : hostname === entry)) return true
  return hostnameOfUrl(normalizePublicUrl(getSetting("publicUrl"))) === hostname
}

/**
 * Whether `https://<hostname>` on the default port is one of Meridian's own
 * pages: an exact MERIDIAN_ALLOWED_HOSTS entry or the public URL's name. A
 * `.suffix` entry or a name that only MERIDIAN_ALLOWED_ORIGINS supplies does
 * not count, so this never widens to other services under a domain or port.
 */
function ownPageName(hostname: string): boolean {
  if (listSetting("ALLOWED_HOSTS").includes(hostname)) return true
  if (hostnameOfUrl(normalizePublicUrl(env("PUBLIC_URL"))) === hostname) return true
  return hostnameOfUrl(normalizePublicUrl(getSetting("publicUrl"))) === hostname
}

/** Whether Meridian is served under this `Host` authority, so a page under it is not a rebound attacker's. */
export function trustedHost(authority: string): boolean {
  if (isLoopbackHost(authority)) return true
  const hostname = hostnameOf(authority)
  if (hostname === undefined) return false
  if (hostname === "localhost" || hostname.endsWith(".localhost")) return true
  if (isIP(hostname.replace(/^\[|\]$/g, "")) !== 0) return true
  return configuredName(hostname)
}

/** The `Host` authorities a page at `origin` reaches Meridian under: the default port may be spelled out or left off. */
function originAuthorities(origin: string): string[] | undefined {
  const canonical = canonicalOrigin(origin)
  if (canonical === undefined) return undefined
  const url = new URL(canonical)
  if (url.port !== "") return [url.host]
  return [url.host, `${url.hostname}:${url.protocol === "https:" ? 443 : 80}`]
}

function requestHost(c: Context): string {
  return (c.req.header("host") ?? new URL(c.req.url).host).toLowerCase()
}

function isProbe(c: Context, method: string): boolean {
  if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") return false
  const path = c.req.path
  return PROBE_PATHS.includes(path) || PROBE_PREFIXES.some(prefix => path.startsWith(prefix))
}

/** Whether a browser page at `origin` may make this request, whose `Host` is already trusted. */
export function originAllowed(c: Context, origin: string): boolean {
  const authorities = originAuthorities(origin)
  if (authorities === undefined) return false
  if (configuredOrigins().has(origin)) return true
  if (authorities.includes(requestHost(c))) return true
  const page = new URL(origin)
  if (page.protocol === "https:" && page.port === "" && ownPageName(page.hostname)) return true
  const method = c.req.method === "OPTIONS" ? (c.req.header("access-control-request-method") ?? "").toUpperCase() : c.req.method
  return isProbe(c, method)
}

function refuse(c: Context, code: string, why: string): Response {
  return c.json({ ...errorEnvelope("anthropic", { type: "permission_error", message: why, recovery: recoveryFor("origin_not_allowed") }), code }, 403, { "Cache-Control": "no-store" })
}

function isCallbackNavigation(c: Context): boolean {
  const path = c.req.path
  return (c.req.method === "GET" || c.req.method === "HEAD") && c.req.header("sec-fetch-mode") === "navigate"
    && (path === "/callback" || path.startsWith("/callback/"))
}

export function originGuard(): MiddlewareHandler {
  const grant = cors({ origin: (origin, c) => originAllowed(c, origin) ? origin : null })
  return async (c, next) => {
    const host = requestHost(c)
    if (!trustedHost(host)) return refuse(c, "forbidden_host", `Meridian is not served under ${host}. Add it to MERIDIAN_ALLOWED_HOSTS if it is.`)
    const origin = c.req.header("origin")
    if (origin === undefined) {
      if (c.req.header("sec-fetch-site") === "cross-site" && !isCallbackNavigation(c)) return refuse(c, "forbidden_origin", "Cross-site browser requests are not allowed.")
      return next()
    }
    if (!originAllowed(c, origin)) return refuse(c, "forbidden_origin", `Origin ${origin} may not call Meridian. Add it to MERIDIAN_ALLOWED_ORIGINS if it should.`)
    return grant(c, next)
  }
}
