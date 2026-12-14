import type { Context } from "hono"
import { getConnInfo } from "@hono/node-server/conninfo"
import { isCredentialsReadOnly } from "./credentialsMode"
import { isLoopbackHost, isLoopbackPeer } from "./inflight"
import { TOKEN_ROUTE_SECRET_FILE, TOKEN_ROUTE_SECRET_HEADER, tokenRouteSecretMatches } from "./tokenRouteSecret"
import { MAX_TOKEN_PUSH_BYTES, readAccessTokenPush, type AccessTokenPush, type InjectedAccessTokens } from "./injectedAccessTokens"

type Refusal = { readonly id: string; readonly reason: string } | { readonly name: string; readonly reason: string }

function trustedLoopback(c: Context): boolean {
  const { headers } = c.req.raw
  if (headers.has("origin") || headers.has("sec-fetch-site") || !isLoopbackHost(c.req.header("host"))) return false
  try {
    return isLoopbackPeer(getConnInfo(c).remote.address, headers)
  } catch (error) {
    if (error instanceof Error) return false
    throw error
  }
}

export function injectedTokenRoutes(deps: {
  readonly tokens: InjectedAccessTokens
  readonly exportOwn: () => Promise<Pick<AccessTokenPush, "claude" | "chatgpt">>
  readonly acceptClaude: (id: string) => Promise<string | undefined>
  readonly acceptChatGpt: (accountUserId: string) => string | undefined
}) {
  const loopback = (c: Context) => {
    if (!trustedLoopback(c)) return c.json({ code: "loopback_required", error: "Use a direct, non-browser connection to this machine's loopback address." }, 403)
    let matches: boolean
    try {
      matches = tokenRouteSecretMatches(c.req.header(TOKEN_ROUTE_SECRET_HEADER))
    } catch (error) {
      if (!(error instanceof Error)) throw error
      console.error(`[PROXY] Token route secret unavailable: ${error.message}`)
      return c.json({ code: "token_secret_unavailable", error: "This Meridian's token route secret file is unusable; see its log." }, 503)
    }
    return matches ? undefined : c.json({ code: "token_secret_required", error: `Send this instance's ${TOKEN_ROUTE_SECRET_FILE} from its config directory in ${TOKEN_ROUTE_SECRET_HEADER}.` }, 403)
  }
  return {
    async export(c: Context): Promise<Response> {
      const refused = loopback(c)
      if (refused) return refused
      try {
        const now = Date.now()
        const own = await deps.exportOwn()
        const document = JSON.stringify({ version: 1, generatedAt: new Date(now).toISOString(), ...own })
        if (Buffer.byteLength(document) > MAX_TOKEN_PUSH_BYTES || own.claude.length > 256 || own.chatgpt.length > 256) {
          return c.json({ code: "too_large", error: "The access token inventory exceeds the transfer limit." }, 413)
        }
        return c.body(document, 200, { "Content-Type": "application/json; charset=UTF-8" })
      } catch (error) {
        if (error instanceof Error) return c.json({ code: "export_failed", error: "Could not read the local access tokens." }, 500)
        throw error
      }
    },

    async replace(c: Context): Promise<Response> {
      const refused = loopback(c)
      if (refused) return refused
      if (isCredentialsReadOnly()) return c.json({ code: "credentials_readonly", error: "MERIDIAN_CREDENTIALS_READONLY forbids writing injected credentials." }, 403)
      const parsed = await readAccessTokenPush(c.req.raw)
      if (!parsed.ok) return parsed.oversized
        ? c.json({ code: "too_large", error: "Access token push exceeds the transfer limit." }, 413)
        : c.json({ code: "invalid_push", error: "Expected a version 1 access token push." }, 400)

      try {
        const { value } = parsed
        const ignored: Refusal[] = []
        const claude: AccessTokenPush["claude"] = []
        const chatgpt: AccessTokenPush["chatgpt"] = []
        const seenClaude = new Set<string>(), seenSeats = new Set<string>(), seenNames = new Set<string>()
        for (const entry of value.claude) {
          const { id } = entry
          const reason = seenClaude.has(id) ? "duplicate_profile" : entry.expiresAt <= Date.now() ? "expired" : await deps.acceptClaude(id)
          seenClaude.add(id)
          if (reason) ignored.push({ id, reason })
          else claude.push(entry)
        }
        for (const entry of value.chatgpt) {
          const { accountUserId, name } = entry
          const reason = seenSeats.has(accountUserId) || seenNames.has(name) ? "duplicate_seat"
            : entry.expiresAt <= Date.now() ? "expired" : deps.acceptChatGpt(accountUserId)
          seenSeats.add(accountUserId)
          seenNames.add(name)
          if (reason) ignored.push({ name, reason })
          else chatgpt.push(entry)
        }
        await deps.tokens.replace({ ...value, claude, chatgpt })
        return c.json({ accepted: { claude: claude.map(entry => entry.id), chatgpt: chatgpt.map(entry => entry.name) }, ignored })
      } catch (error) {
        if (error instanceof Error) return c.json({ code: "store_write_failed", error: "Could not replace the injected token set." }, 500)
        throw error
      }
    },
  }
}
