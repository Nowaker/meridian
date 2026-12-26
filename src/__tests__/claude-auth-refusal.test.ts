/** What each wording of a Claude authentication failure means: a dead login, another refusal, or something that passes. */
import { describe, expect, it } from "bun:test"
import { claudeAuthRefusalOf, ClaudeSdkAuthenticationFailed, ClaudeSdkOAuthRefusal, readClaudeAuthRefusal } from "../proxy/claudeSdkOAuthRefusal"
import { isExpiredTokenError } from "../proxy/errors"
import { InjectedClaudeAccessRefused } from "../proxy/injectedClaudeRefresh"
import { ManagedClaudeSdkUnavailable } from "../proxy/managedClaudeSdkAuth"

const RESULT = "Claude Code returned an error result: "
const api = (status: number, type: string, message?: string) =>
  `${status} ${JSON.stringify({ type: "error", error: { type, ...(message === undefined ? {} : { message }) }, request_id: "req_fixture" })}`

// The bundled CLI's own sentences (claude-code 2.1.354) and the API bodies it
// passes on, with the ones the fleet recorded in December 2026 among them.
const DEAD_LOGINS = [
  "Failed to authenticate: OAuth session expired and could not be refreshed",
  "Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again, or use `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN for unattended jobs",
  "Failed to authenticate: this login reached its time limit · Sign in again to continue",
  "Failed to authenticate: your claude.ai login expired. Claude Code tried to renew it",
  "Failed to authenticate: OAuth token revoked. Log in again.",
  "Failed to authenticate: OAuth token revoked. Set CLAUDE_CODE_OAUTH_TOKEN to a new token from `claude setup-token`, or unset it and run `claude auth login`.",
  "OAuth token revoked · Please run /login",
  "Login expired · Please run /login",
  "Login expired · Sign in again to continue",
  "Login reached its time limit · Please run /login",
  "Not logged in · Please run /login",
  "OAuth token has expired and could not be refreshed automatically",
  `Failed to authenticate. API Error: ${api(401, "authentication_error", "OAuth token has expired. Please obtain a new token or refresh your existing token.")}`,
  `Failed to authenticate. API Error: ${api(401, "authentication_error", "Invalid authentication credentials")}`,
  `API Error: ${api(401, "authentication_error", "Invalid bearer token")}`,
  `API Error: ${api(401, "authentication_error", "OAuth access token is invalid")}`,
  `API Error: ${api(403, "permission_error", "OAuth token has been revoked. Please obtain a new token.")}`,
  "API Error: 401 Invalid authentication credentials · Please run /login",
  `API Error: ${api(401, "authentication_error")}`,
]

const OTHER_REFUSALS = [
  `Failed to authenticate. API Error: ${api(403, "permission_error", "OAuth token does not meet scope requirement user:inference")}`,
  `Failed to authenticate. API Error: ${api(401, "authentication_error", "OAuth token does not meet scope requirement user:inference")}`,
  `Failed to authenticate. API Error: 403 Your organization has disabled Claude subscription access for Claude Code · Use an Anthropic API key instead, or ask your admin to enable access`,
  `API Error: ${api(401, "authentication_error", "This credential is only authorized for use with Claude Code and cannot be used for other API requests.")}`,
  `API Error: ${api(401, "authentication_error", "OAuth authentication is currently not allowed for this organization.")}`,
  `API Error: ${api(401, "authentication_error", "OAuth authentication is currently not supported.")}`,
  `API Error: ${api(401, "authentication_error", "OAuth token application has been deactivated")}`,
  `API Error: ${api(401, "authentication_error", "Token lacks associated organization")}`,
  `API Error: ${api(401, "authentication_error", "invalid x-api-key")}`,
  `API Error: ${api(401, "permission_error")}`,
  "API Error: 403 Request not allowed",
  "HTTP 403",
]

describe("what a Claude authentication failure says", () => {
  it.each(DEAD_LOGINS)("reads a dead login: %s", text => {
    expect(readClaudeAuthRefusal(RESULT + text)).toBe("login")
    expect(readClaudeAuthRefusal(text)).toBe("login")
    expect(claudeAuthRefusalOf(new Error(RESULT + text))).toBe("login")
  })

  it.each(OTHER_REFUSALS)("does not read a dead login: %s", text => {
    expect(readClaudeAuthRefusal(RESULT + text)).toBe("access")
    expect(claudeAuthRefusalOf(new Error(RESULT + text))).toBe("access")
    expect(ClaudeSdkOAuthRefusal.fromTerminalError(new Error(RESULT + text), () => undefined)).toBeUndefined()
  })

  it.each([
    "Failed to refresh OAuth token: another Claude Code process is refreshing it or exited mid-refresh. This is usually transient; retry in a minute",
    "Authentication error · This may be a temporary network issue, please try again",
  ])("reads a passing failure: %s", text => {
    expect(readClaudeAuthRefusal(RESULT + text)).toBe("transient")
  })

  it.each([
    `${RESULT}${DEAD_LOGINS[0]} (quoted by a tool)`,
    `The run printed: ${DEAD_LOGINS[0]}`,
    "Claude Code process exited with code 1",
    `Claude Code process exited with code 1\nSubprocess stderr: ${DEAD_LOGINS[10]}`,
    "You've hit your session limit · resets 12:30am (America/Chicago)",
    "Not logged in, so this conversation can't be resumed.",
    "handler.js:401:15 threw",
  ])("does not take this for a dead login: %s", text => {
    expect(readClaudeAuthRefusal(text)).not.toBe("login")
  })

  it("leaves a wording Meridian can renew to the renewal, and takes the rest as Claude Code's verdict", () => {
    for (const text of DEAD_LOGINS) {
      const error = new Error(RESULT + text)
      const refusal = ClaudeSdkOAuthRefusal.fromTerminalError(error, () => ({ kind: "own", id: "digest" }))
      expect(refusal === undefined).toBe(isExpiredTokenError(error.message))
      if (refusal) expect([refusal.message, refusal.credential]).toEqual([error.message, { kind: "own", id: "digest" }])
    }
    expect(ClaudeSdkOAuthRefusal.fromTerminalError(new Error(RESULT + DEAD_LOGINS[1]), () => undefined)).toBeDefined()
    // Without the SDK's own wrapper the sentence is not the turn's result.
    expect(ClaudeSdkOAuthRefusal.fromTerminalError(new Error(DEAD_LOGINS[0]), () => undefined)).toBeUndefined()
  })

  it("judges an SDK authentication row by its own text, and a bare one as a dead login", () => {
    expect(claudeAuthRefusalOf(new ClaudeSdkAuthenticationFailed(undefined, false))).toBe("login")
    expect(claudeAuthRefusalOf(new ClaudeSdkAuthenticationFailed("Not logged in · Please run /login", true))).toBe("login")
    expect(claudeAuthRefusalOf(new ClaudeSdkAuthenticationFailed(OTHER_REFUSALS[0], false))).toBe("access")
    expect(claudeAuthRefusalOf(new ClaudeSdkAuthenticationFailed("authentication module not found", false))).toBeUndefined()
    expect(claudeAuthRefusalOf(new InjectedClaudeAccessRefused())).toBe("login")
    expect(claudeAuthRefusalOf(new InjectedClaudeAccessRefused(OTHER_REFUSALS[3]))).toBe("access")
    expect(claudeAuthRefusalOf(new ManagedClaudeSdkUnavailable("credential"))).toBeUndefined()
    expect(claudeAuthRefusalOf(new ManagedClaudeSdkUnavailable("credential", true))).toBe("login")
  })
})
