import { authLifecycleLoggedOut, observeCredentialInBackground, type AuthLifecycleRecord } from "./authLifecycle"
import type { ClaudeAuthStatus } from "./models"
import type { ResolvedProfile } from "./profiles"
import { createPlatformCredentialStore, readStoredCredentialSnapshot, type CredentialStore, type StoredCredentialPresence } from "./tokenRefresh"

export type ProfileLoginState = "authenticated" | "needs_login" | "unverified" | "provider_unreachable"

/**
 * One login state for every surface that reports it. Policy:
 * profiles-routing.spec.md. In order:
 *  - `loggedOut` (the login history's verdict, see storedLoginLoggedOut) or an
 *    absent credential: needs_login, whatever the connection is doing.
 *  - a check that failed because it could not reach the provider:
 *    provider_unreachable.
 *  - a check that answered: authenticated or needs_login, as it said.
 *  - no answer, or only a remembered one: provider_unreachable while the
 *    instance's configured egress is unreachable, otherwise unverified.
 * Callers that do not know whether the check failed (`checkFailed` omitted)
 * treat `loggedIn` as a live answer.
 */
export function profileLoginState(input: {
  readonly loggedIn?: boolean
  readonly presence?: StoredCredentialPresence
  readonly loggedOut?: boolean
  readonly checkFailed?: boolean
  readonly checkUnreachable?: boolean
  readonly egressUnreachable?: boolean
}): ProfileLoginState {
  if (input.loggedOut || input.presence === "absent") return "needs_login"
  if (input.checkUnreachable) return "provider_unreachable"
  if (!input.checkFailed && input.loggedIn === false) return "needs_login"
  if (!input.checkFailed && input.loggedIn === true) return "authenticated"
  return input.egressUnreachable ? "provider_unreachable" : "unverified"
}

/**
 * The legacy `loggedIn` boolean for a state: false only for needs_login, true
 * for authenticated, and for the two uncertain states the last known `true`
 * when there is one, else null. Never false without evidence of a logout.
 */
export function legacyLoggedIn(state: ProfileLoginState, lastKnown: boolean | undefined): boolean | null {
  if (state === "authenticated") return true
  if (state === "needs_login") return false
  return lastKnown === true ? true : null
}

/**
 * Whether the answer getAuthCacheInfo describes is only a remembered one: the
 * latest check failed, or a refresh is pending behind a served last-known
 * answer (`revalidating`). Neither says the provider is offline.
 */
export function authCheckUncertain(check: { readonly isFailure: boolean; readonly revalidating?: boolean }): boolean {
  return check.isFailure || check.revalidating === true
}

/** The login history's logout verdict, taken only from a credential store that could be read. */
export function storedLoginLoggedOut(
  record: AuthLifecycleRecord | undefined,
  stored: { readonly presence: StoredCredentialPresence; readonly accessTokenExpiresAt?: number } | undefined,
  now: number,
): boolean {
  if (!stored || stored.presence === "unknown") return false
  return authLifecycleLoggedOut(record, stored.accessTokenExpiresAt, now)
}

/**
 * A profile's login state from `claude auth status` (`auth`, possibly the
 * answer remembered from an earlier check), how that check went (`check`,
 * from getAuthCacheInfo), the stored credential and its login history.
 * `auth` comes back with `loggedIn: false` when the state is needs_login.
 */
export async function reconcileClaudeProfileAuth(
  auth: ClaudeAuthStatus | null,
  profile: ResolvedProfile,
  input: {
    readonly check: { readonly isFailure: boolean; readonly providerUnreachable: boolean; readonly revalidating?: boolean }
    readonly egressUnreachable: boolean
    readonly store?: CredentialStore
  },
): Promise<{ auth: ClaudeAuthStatus | null; state: ProfileLoginState }> {
  const answer = {
    loggedIn: auth?.loggedIn,
    checkFailed: authCheckUncertain(input.check) || !auth,
    checkUnreachable: input.check.providerUnreachable,
    egressUnreachable: input.egressUnreachable,
  }
  if (profile.type !== "claude-max") return { auth, state: profileLoginState(answer) }
  const profileStore = input.store ?? createPlatformCredentialStore({ claudeConfigDir: profile.env.CLAUDE_CONFIG_DIR })
  const stored = await readStoredCredentialSnapshot(profileStore)
  const lifecycle = observeCredentialInBackground(profileStore.refreshKey, stored)
  const state = profileLoginState({ ...answer, presence: stored.presence, loggedOut: storedLoginLoggedOut(lifecycle, stored, Date.now()) })
  return { auth: state === "needs_login" ? { ...auth, loggedIn: false } : auth, state }
}
