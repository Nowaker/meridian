import type { ClaudeRefusalEvidence } from "./claudeRoutability"

const TERMINAL_OAUTH_REFUSAL = "Claude Code returned an error result: Failed to authenticate: OAuth session expired and could not be refreshed"
const RETRY_WINDOW_MS = 60_000

type Credential = ClaudeRefusalEvidence["credential"]

export class ClaudeSdkOAuthRefusal extends Error {
  static fromTerminalError(error: unknown, credential: () => Credential | undefined): ClaudeSdkOAuthRefusal | undefined {
    if (error instanceof Error && error.message === TERMINAL_OAUTH_REFUSAL) {
      return new ClaudeSdkOAuthRefusal(credential())
    }
  }

  private constructor(readonly credential?: Credential) {
    super(TERMINAL_OAUTH_REFUSAL)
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
