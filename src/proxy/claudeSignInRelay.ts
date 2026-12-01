import { isSameOriginRequest } from "../sameOrigin"
import { renderLoginCallbackPage, renderLoginConfirmationPage } from "../telemetry/loginCallbackPage"
import { type ClaudeSignIn, claudeSignInExpired } from "./claudeSignIn"
import { signInFenced } from "./signInFence"

export const CLAUDE_SIGN_IN_RELAY = "/sign-in/claude"

export function claudeSignInRelayUrl(request: Request, mode: "paste" | "redirect" | "add", id: string): string {
  const url = new URL(`${CLAUDE_SIGN_IN_RELAY}/${mode}/${id}`, request.url)
  if (url.protocol === "http:" && request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() === "https") {
    url.protocol = "https:"
  }
  return url.toString()
}

export function relayClaudeSignIn(request: Request, lookup: () => { authorizeUrl: string; signIn: ClaudeSignIn } | undefined): Response {
  const headers = new Headers({
    "Cache-Control": "no-store",
    "Referrer-Policy": request.method === "POST" ? "no-referrer" : "same-origin",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
    "Content-Type": "text/html; charset=utf-8",
  })
  const refused = (status: number, message: string) => new Response(renderLoginCallbackPage({ ok: false, message }), { status, headers })
  if (request.method === "POST" && !isSameOriginRequest(request)) {
    return refused(403, "Continue from the sign-in page on this Meridian instance.")
  }
  const flow = lookup()
  if (!flow) return refused(410, claudeSignInExpired.message)
  if (request.method !== "POST") return new Response(renderLoginConfirmationPage(), { headers })
  if (!flow.signIn.activate(Date.now())) return refused(signInFenced.status, signInFenced.message)
  headers.set("Location", flow.authorizeUrl)
  return new Response(null, { status: 303, headers })
}
