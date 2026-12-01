import { OAUTH_PLAN_TIMEOUT_MS } from "./oauthPlan"
import { OAUTH_CODE_EXCHANGE_TIMEOUT_MS } from "./profileCli"
import type { SignInClaim, SignInFence } from "./signInFence"

export const claudeSignInExpired = {
  ok: false,
  code: "expired_login",
  status: 410,
  message: "This sign-in is no longer open. Start a new sign-in from the Profiles page on this Meridian instance.",
} as const

export class ClaudeSignIn {
  private claim: SignInClaim | undefined

  constructor(readonly expiresAt: number, readonly owner?: SignInFence) {}

  get active(): boolean {
    return this.claim !== undefined
  }

  activate(now: number): boolean {
    if (!this.owner || this.claim) return true
    const claim = this.owner.claim(this.expiresAt, now)
    if (!claim) return false
    this.claim = claim
    return true
  }

  beginExchange(now: number): boolean {
    if (!this.activate(now)) return false
    this.claim?.beginExchange(now + OAUTH_CODE_EXCHANGE_TIMEOUT_MS + OAUTH_PLAN_TIMEOUT_MS)
    return true
  }

  release(): void {
    this.claim?.release()
  }
}
