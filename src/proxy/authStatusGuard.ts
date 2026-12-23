/**
 * Whether `claude auth status` may run on a profile's stored login.
 *
 * The CLI is not a read: once the access token has about five minutes left it
 * renews the login with the stored refresh token, saves the result itself,
 * empties the login when it is refused, and exits after some eight seconds
 * even with its renewal unanswered (measured on 2.1.354, 2026-12-23). Only
 * Meridian may spend that refresh token. Rules: profiles-routing.spec.md.
 *
 * No imports from server.ts, models.ts or session/.
 */
import { mkdirSync } from "node:fs"
import { configPath } from "../configDir"
import { authLifecycleFor, authLifecycleLoggedOut, refreshTokenId } from "./authLifecycle"
import { heldClaudeRenewal } from "./claudeRenewalCustody"
import { pendingCredentialMaintenance } from "./planRecheck"
import { createPlatformCredentialStore } from "./tokenRefresh"

/**
 * The CLI's own five minutes, up to 45 s to find the executable, and the 90 s
 * a check may take on a loaded host (AUTH_STATUS_SPAWN_TIMEOUT_MS): a check
 * that starts just above this limit still ends with over seven minutes left. Below Meridian's twenty-minute renewal lead, so a login that
 * renews on time is never skipped for its age.
 */
export const AUTH_STATUS_MIN_TOKEN_LIFE_MS = 10 * 60_000

export interface UncheckedClaudeLogin {
  readonly reason: string
  /** Its renewal was refused and its access token has run out: it needs a new login. */
  readonly dead: boolean
}

/** Why the check must not run now, or undefined when it may. `env` is what the check would run with. */
export async function uncheckedClaudeLogin(env: Readonly<Record<string, string | undefined>>, now = Date.now()): Promise<UncheckedClaudeLogin | undefined> {
  // With a setup token the CLI leaves the stored login alone. With an API key it does not.
  if (env.CLAUDE_CODE_OAUTH_TOKEN) return undefined
  const store = createPlatformCredentialStore(env.CLAUDE_CONFIG_DIR ? { claudeConfigDir: env.CLAUDE_CONFIG_DIR } : undefined)
  if (heldClaudeRenewal(store)) return { reason: "its renewed login is not saved yet", dead: false }
  if (store.refreshKey && pendingCredentialMaintenance().get(store.refreshKey)?.kind === "token") return { reason: "its login is being renewed", dead: false }

  const record = authLifecycleFor(store.refreshKey)
  const credentials = await store.read()
  if (!credentials) {
    // Only a login Meridian has seen there: a host without a usable Keychain is unreadable for good.
    const known = record?.refreshTokenId !== undefined && record.unauthedReason !== "credentials_cleared"
    return known && await store.unreadable?.() ? { reason: "its stored login cannot be read right now", dead: false } : undefined
  }
  const { refreshToken, expiresAt } = credentials.claudeAiOauth ?? {}
  if (typeof refreshToken !== "string" || !refreshToken) return undefined
  const left = typeof expiresAt === "number" ? expiresAt - now : 0
  if (left >= AUTH_STATUS_MIN_TOKEN_LIFE_MS) return undefined

  const refused = record?.refreshTokenId === refreshTokenId(refreshToken) && authLifecycleLoggedOut(record, expiresAt, now)
  return left > 0
    ? { reason: `its access token expires in ${Math.ceil(left / 60_000)} min`, dead: false }
    : { reason: "its access token has expired", dead: refused }
}

export type AuthStatusPlan =
  | { readonly run: true; /** To add to the environment the check runs with. */ readonly env: Readonly<Record<string, string>> }
  | { readonly run: false; readonly unchecked: UncheckedClaudeLogin }

/**
 * How to ask `claude auth status` in `env`, if at all. With an API key, the
 * profile's or the process's, the answer does not depend on the stored login,
 * so a login the CLI could renew is hidden from it: it looks for one in an
 * empty place instead.
 */
export async function planAuthStatus(env: Readonly<Record<string, string | undefined>>): Promise<AuthStatusPlan> {
  const unchecked = await uncheckedClaudeLogin(env)
  if (!unchecked) return { run: true, env: {} }
  if (!env.ANTHROPIC_API_KEY) return { run: false, unchecked }
  const empty = configPath("no-claude-login")
  try {
    mkdirSync(empty, { recursive: true, mode: 0o700 })
  } catch {
    return { run: false, unchecked }
  }
  return { run: true, env: { CLAUDE_SECURESTORAGE_CONFIG_DIR: empty } }
}
