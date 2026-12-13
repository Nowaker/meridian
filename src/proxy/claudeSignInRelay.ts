import { randomBytes } from "node:crypto"
import { isSameOriginRequest } from "../sameOrigin"
import { CLAUDE_AUTO_CONFIRM_DECISIONS, renderLoginCallbackPage, renderLoginConfirmationPage } from "../telemetry/loginCallbackPage"
import { claudeLoopbackProbeMarker, claudeLoopbackProbePath } from "./claudeCallbackRelay"
import { type ClaudeSignIn, claudeSignInExpired } from "./claudeSignIn"
import { DrainBodyError, readDrainBody } from "./drainBody"
import { signInFenced } from "./signInFence"

export const CLAUDE_SIGN_IN_RELAY = "/sign-in/claude"

export type ClaudeRelayMode = "paste" | "redirect" | "add" | "add-redirect" | "auto" | "add-auto"

const claudeRelayModes: ReadonlySet<string> = new Set(["paste", "redirect", "add", "add-redirect", "auto", "add-auto"])
export function isClaudeRelayMode(mode: string): mode is ClaudeRelayMode {
  return claudeRelayModes.has(mode)
}

export function claudeSignInRelayUrl(request: Request, mode: ClaudeRelayMode, id: string): string {
  const url = new URL(`${CLAUDE_SIGN_IN_RELAY}/${mode}/${id}`, request.url)
  if (url.protocol === "http:" && request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() === "https") {
    url.protocol = "https:"
  }
  return url.toString()
}

export type ClaudeLoopbackDecision = "direct" | "forwarded" | "probe" | "unavailable"

export interface ClaudeRelayFlow {
  readonly profileId: string
  readonly state: string
  readonly signIn: ClaudeSignIn
  readonly pasteAuthorizeUrl: string
  readonly loopbackAuthorizeUrl?: string
  readonly loopbackRedirectUri?: string
  readonly decision: ClaudeLoopbackDecision
}

interface ClaudeRelayOptions {
  readonly mode: ClaudeRelayMode
  readonly id: string
  readonly flow: () => ClaudeRelayFlow | undefined
  readonly prepare: (flow: ClaudeRelayFlow) => Promise<unknown>
  readonly started: (flow: ClaudeRelayFlow, mode: "redirect" | "hosted", decision: string) => void
  readonly shutdown: AbortSignal
}

const continuationDecisions: ReadonlySet<string> = new Set(Object.values(CLAUDE_AUTO_CONFIRM_DECISIONS))

export async function handleClaudeSignInRelay(request: Request, options: ClaudeRelayOptions): Promise<Response> {
  const { mode, id } = options
  const auto = mode === "auto" || mode === "add-auto"
  const nonce = auto && request.method === "GET" ? randomBytes(16).toString("base64") : null
  const headers = new Headers({
    "Cache-Control": "no-store",
    "Referrer-Policy": request.method === "POST" ? "no-referrer" : "same-origin",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'"
      + (nonce ? `; script-src 'nonce-${nonce}'; connect-src 'self' http://localhost:*` : ""),
    "Content-Type": "text/html; charset=utf-8",
  })
  const refused = (status: number, message: string) => new Response(renderLoginCallbackPage({ ok: false, message }), { status, headers })
  if (request.method === "POST" && !isSameOriginRequest(request)) {
    return refused(403, "Continue from the sign-in page on this Meridian instance.")
  }
  let flow = options.flow()
  if (!flow) return refused(410, claudeSignInExpired.message)
  const loopback = mode === "redirect" || mode === "add-redirect"
  if ((auto || loopback) && !flow.loopbackAuthorizeUrl) return refused(410, claudeSignInExpired.message)
  if (request.method === "GET") {
    const params = nonce ? { nonce, pasteHref: `${CLAUDE_SIGN_IN_RELAY}/${mode === "add-auto" ? "add" : "paste"}/${id}` } : undefined
    return new Response(renderLoginConfirmationPage(params), { headers })
  }

  let redirect = loopback
  let decision = loopback ? flow.decision === "probe" ? "explicit_loopback" : flow.decision : "hosted_link"
  if (auto) {
    let body: URLSearchParams
    try {
      body = new URLSearchParams(await readDrainBody(request, options.shutdown))
    } catch (error) {
      if (error instanceof DrainBodyError) return refused(error.status, "Could not read the sign-in confirmation. Start again from Profiles.")
      throw error
    }
    flow = options.flow()
    if (!flow) return refused(410, claudeSignInExpired.message)
    const step = body.get("step")
    if (step === "prepare" && flow.loopbackRedirectUri) {
      if (!flow.signIn.activate(Date.now())) return refused(signInFenced.status, signInFenced.message)
      await options.prepare(flow)
      if (!options.flow()) return refused(410, claudeSignInExpired.message)
      const probeUrl = new URL(claudeLoopbackProbePath(id), flow.loopbackRedirectUri)
      headers.set("Content-Type", "application/json; charset=utf-8")
      return new Response(JSON.stringify({ probeUrl: probeUrl.href, marker: claudeLoopbackProbeMarker(id) }), { headers })
    }
    const observed = body.get("decision")
    if (step === "continue" && observed && continuationDecisions.has(observed)) {
      redirect = observed === CLAUDE_AUTO_CONFIRM_DECISIONS.ok
      decision = observed
    } else {
      decision = "probe_unavailable"
    }
  }

  if (!flow.signIn.activate(Date.now())) return refused(signInFenced.status, signInFenced.message)
  const bypassPaste = redirect && flow.loopbackAuthorizeUrl
  options.started(flow, bypassPaste ? "redirect" : "hosted", decision)
  headers.set("Location", bypassPaste || flow.pasteAuthorizeUrl)
  return new Response(null, { status: 303, headers })
}
