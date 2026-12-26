import type { ClaudeRefusalEvidence } from "./claudeRoutability"
import { isExpiredTokenError } from "./errors"
import { InjectedClaudeAccessRefused } from "./injectedClaudeRefresh"
import { ManagedClaudeSdkUnavailable } from "./managedClaudeSdkAuth"

const SDK_ERROR_RESULT = /^claude code returned an error result:\s*/i
const WRAPPERS = /^(?:(?:error|claude code returned an error result):\s*)+/i
const RETRY_WINDOW_MS = 60_000

/**
 * The sentences Claude Code ends a turn with when the login itself is dead,
 * as the bundled CLI (2.1.354) words them. The sentence has to open the error
 * and end where Claude Code ends it - the end, a full stop or its " · advice"
 * - so prose that quotes one does not count.
 */
const DEAD_LOGIN = new RegExp(String.raw`^(?:${[
  String.raw`failed to authenticate: oauth session expired and could not be refreshed`,
  String.raw`failed to authenticate: this login reached its time limit(?: and cannot be renewed)?`,
  String.raw`failed to authenticate: your claude\.ai login expired`,
  String.raw`(?:failed to authenticate: )?oauth token revoked`,
  String.raw`login (?:expired|reached its time limit)`,
  String.raw`not logged in`,
  String.raw`oauth (?:access )?token has (?:expired|been revoked)(?: and could not be refreshed(?: automatically)?)?`,
  String.raw`oauth refresh token is no longer valid`,
].join("|")})(?=\s*$|[.;]|\s*·)`, "i")

/** An HTTP refusal as the CLI, the API or Meridian words it: the status, then whatever was said. */
const HTTP_REFUSAL = /^(?:failed to authenticate\.?\s+)?(?:api error:\s*)?(?:http\s+)?(401|403)\b[\s:]*(?:unauthorized\b[\s:]*)?([\s\S]*)$/i
/** What the API says of a credential that no longer authenticates anyone. */
const DEAD_TOKEN = /^(?:the )?(?:oauth )?(?:access |refresh |bearer )?token (?:has |is )?(?:expired|been revoked|revoked|invalid)\b|^invalid (?:authentication credentials|bearer token)\b|^credential is invalid\b|^(?:invalid_token|token_expired)\b/i
const TRANSIENT = /temporary network issue|another claude code process/i

/**
 * What a Claude authentication failure says: the login is dead (`login`),
 * something else keeps this account from the work - a missing permission, a
 * disabled organization, the wrong client (`access`) - or it may pass
 * (`transient`). Undefined for text that is no authentication failure.
 */
export type ClaudeAuthRefusal = "login" | "access" | "transient"

function httpDetail(rest: string): { type?: string; message: string } {
  const at = rest.indexOf("{")
  if (at !== 0) return { message: rest.trim() }
  try {
    const parsed = JSON.parse(rest.slice(0, rest.lastIndexOf("}") + 1)) as { error?: { type?: unknown; message?: unknown } } | null
    const { type, message } = parsed?.error ?? {}
    return {
      ...(typeof type === "string" ? { type } : {}),
      message: typeof message === "string" ? message.trim() : "",
    }
  } catch {
    return { message: rest.trim() }
  }
}

export function readClaudeAuthRefusal(text: string): ClaudeAuthRefusal | undefined {
  // Appended subprocess stderr is context, never the refusal.
  const said = (text.split(/\r?\n(?=subprocess stderr:)/i)[0] ?? "").replace(WRAPPERS, "").trim()
  if (DEAD_LOGIN.test(said)) return "login"
  if (TRANSIENT.test(said)) return "transient"
  const http = HTTP_REFUSAL.exec(said)
  if (!http) return /^failed to authenticate\b/i.test(said) ? "access" : undefined
  const { type, message } = httpDetail(http[2] ?? "")
  if (DEAD_TOKEN.test(message)) return "login"
  // A 401 that gives no reason says only that the credential was not accepted.
  if (http[1] === "401" && (message === "" || message === "authentication_error") &&
    (type === undefined || type === "authentication_error")) return "login"
  return "access"
}

/** Claude Code reported `authentication_failed`; `said` is its own text, kept off the wording clients read. */
export class ClaudeSdkAuthenticationFailed extends Error {
  constructor(readonly said: string | undefined, injected: boolean) {
    super(`HTTP 401 Unauthorized: ${injected ? "injected " : ""}Claude SDK authentication failed`)
    this.name = "ClaudeSdkAuthenticationFailed"
  }
}

/** What an attempt's final error says about the account's login, once every renewal of it has been tried. */
export function claudeAuthRefusalOf(error: unknown): ClaudeAuthRefusal | undefined {
  if (error instanceof ClaudeSdkOAuthRefusal) return "login"
  if (error instanceof ManagedClaudeSdkUnavailable) return error.loginDead ? "login" : undefined
  if (error instanceof ClaudeSdkAuthenticationFailed || error instanceof InjectedClaudeAccessRefused) {
    return error.said ? readClaudeAuthRefusal(error.said) ?? "access" : "login"
  }
  return error instanceof Error ? readClaudeAuthRefusal(error.message) : undefined
}

type Credential = ClaudeRefusalEvidence["credential"]

/**
 * Claude Code's own verdict that the login is dead, thrown as the turn's
 * result. Wordings Meridian can still answer with a renewal
 * (`isExpiredTokenError`) are left to that path first.
 */
export class ClaudeSdkOAuthRefusal extends Error {
  static fromTerminalError(error: unknown, credential: () => Credential | undefined): ClaudeSdkOAuthRefusal | undefined {
    if (error instanceof Error && SDK_ERROR_RESULT.test(error.message) &&
      readClaudeAuthRefusal(error.message) === "login" && !isExpiredTokenError(error.message)) {
      return new ClaudeSdkOAuthRefusal(error.message, credential())
    }
  }

  private constructor(message: string, readonly credential?: Credential) {
    super(message)
  }
}

export class ClaudeSdkOAuthRejections {
  private readonly profiles = new Map<string, Map<string, number>>()

  record(profile: string, credential: Credential | undefined, now: number): number {
    let entries = this.prune(profile, now)
    if (!entries) {
      entries = new Map()
      this.profiles.set(profile, entries)
    }
    const retryAt = now + RETRY_WINDOW_MS
    entries.set(this.key(credential), retryAt)
    return retryAt
  }

  hasRecent(profile: string, now: number): boolean {
    return this.prune(profile, now) !== undefined
  }

  retryAt(profile: string, credential: Credential | undefined, now: number): number | undefined {
    return this.prune(profile, now)?.get(this.key(credential))
  }

  private prune(profile: string, now: number): Map<string, number> | undefined {
    const entries = this.profiles.get(profile)
    if (!entries) return undefined
    for (const [key, until] of entries) if (until <= now) entries.delete(key)
    if (entries.size > 0) return entries
    this.profiles.delete(profile)
  }

  private key(credential?: Credential): string {
    return credential ? `${credential.kind}:${credential.id}` : "unknown"
  }
}
