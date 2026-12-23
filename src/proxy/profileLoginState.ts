import { LRUMap } from "../utils/lruMap"
import { applyObservation, authLifecycleFor, authLifecycleLoggedOut, observeCredentialInBackground, type AuthLifecycleRecord, type UnauthedReason } from "./authLifecycle"
import { heldClaudeRenewalServes } from "./claudeRenewalCustody"
import { AUTH_STATUS_CACHE_TTL_MS, AUTH_STATUS_SPAWN_TIMEOUT_MS, type ClaudeAuthStatus } from "./models"
import { peekSuccessfulOAuthUsage } from "./oauthUsage"
import type { ResolvedProfile } from "./profiles"
import { createPlatformCredentialStore, readStoredCredentialSnapshot, type CredentialStore, type StoredCredentialPresence, type StoredCredentialSnapshot } from "./tokenRefresh"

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

const PROFILE_AUTH_FRESHNESS_MS = 5 * 60_000
/** The success TTL, up to one 45 s auth keepalive tick, and the check's own deadline. */
const PENDING_CLI_POSITIVE_MAX_AGE_MS = AUTH_STATUS_CACHE_TTL_MS + 45_000 + AUTH_STATUS_SPAWN_TIMEOUT_MS
/** macOS: five minutes past the TTL, when the failed re-check of the answer is first due. */
const FAILED_CLI_POSITIVE_MAX_AGE_MS = AUTH_STATUS_CACHE_TTL_MS + PROFILE_AUTH_FRESHNESS_MS

function recentProfileAuth(at: number, now: number, maxAge = PROFILE_AUTH_FRESHNESS_MS): boolean {
  return at > 0 && at <= now && now - at < maxAge
}

type VerifiedProfileAuth = {
  readonly at: number
  readonly storeKey: string
  readonly stored: StoredCredentialSnapshot
  readonly invalidated?: true
}

export class ClaudeProfileDisplayAuth {
  private readonly cliPositive = new LRUMap<string, VerifiedProfileAuth>(256)

  reconcile(input: {
    readonly profileId: string
    readonly state: ProfileLoginState
    readonly cliLoggedIn: boolean | undefined
    readonly check: { readonly lastSuccessAt: number; readonly isFailure: boolean; readonly revalidating?: boolean }
    readonly storeKey: string | undefined
    readonly stored: StoredCredentialSnapshot | undefined
    readonly refreshRejected: boolean
    readonly allowMacosFailureFallback: boolean
    readonly now: number
  }): ProfileLoginState {
    const { profileId, state, cliLoggedIn, check, storeKey, stored, refreshRejected, allowMacosFailureFallback, now } = input
    const lastCliSuccessAt = check.lastSuccessAt
    if (!stored) return state
    const expiresAt = stored.accessTokenExpiresAt
    const accessExpired = expiresAt !== undefined && expiresAt <= now
    const previous = this.cliPositive.get(profileId)
    const credentialChanged = previous !== undefined && (storeKey !== previous.storeKey || (
      stored.presence === "present" && (stored.accessTokenDigest !== previous.stored.accessTokenDigest ||
        (stored.refreshTokenId !== undefined && previous.stored.refreshTokenId !== undefined && stored.refreshTokenId !== previous.stored.refreshTokenId))
    ))
    if (previous && (state === "needs_login" || credentialChanged || accessExpired)) {
      this.cliPositive.set(profileId, { ...previous, invalidated: true })
    }
    if (storeKey !== undefined && state === "authenticated" && !accessExpired &&
      recentProfileAuth(lastCliSuccessAt, now) && (previous === undefined || previous.at < lastCliSuccessAt)) {
      this.cliPositive.set(profileId, { at: lastCliSuccessAt, storeKey, stored })
    }
    if (state !== "unverified" || cliLoggedIn === false) return state

    if (stored.accessTokenDigest && expiresAt !== undefined && !accessExpired) {
      const usage = peekSuccessfulOAuthUsage(profileId, stored.accessTokenDigest)
      if (usage && recentProfileAuth(usage.fetchedAt, now)) return "authenticated"
    }

    if (check.revalidating && refreshRejected) return state
    const maxCliAge = check.isFailure
      ? (allowMacosFailureFallback ? FAILED_CLI_POSITIVE_MAX_AGE_MS : 0)
      : (check.revalidating ? PENDING_CLI_POSITIVE_MAX_AGE_MS : 0)
    const previousExpiry = previous?.stored.accessTokenExpiresAt
    if (cliLoggedIn === true && previous && !previous.invalidated && !credentialChanged && !accessExpired &&
      lastCliSuccessAt === previous.at && recentProfileAuth(previous.at, now, maxCliAge) &&
      (previousExpiry === undefined || previousExpiry > now)) return "authenticated"
    return state
  }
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

export async function ownClaudeCredentialEvidence(store: CredentialStore, now = Date.now()): Promise<{
  readonly live: boolean
  readonly unexpired: boolean
  readonly presence: StoredCredentialPresence
}> {
  const cached = await readStoredCredentialSnapshot(store)
  const cachedLive = ownCredentialLive(store, cached, now)
  if (cachedLive && (cached.accessTokenExpiresAt ?? 0) > now) return { live: true, unexpired: true, presence: "present" }
  const stored = await readStoredCredentialSnapshot(store, "authoritative")
  const live = ownCredentialLive(store, stored, now)
  return { live: cachedLive || live, unexpired: live && (stored.accessTokenExpiresAt ?? 0) > now, presence: stored.presence }
}

export async function liveOwnClaudeCredential(store: CredentialStore, now = Date.now()): Promise<boolean> {
  return ownCredentialLive(store, await readStoredCredentialSnapshot(store), now)
    || ownCredentialLive(store, await readStoredCredentialSnapshot(store, "authoritative"), now)
}

function ownCredentialLive(store: CredentialStore, stored: StoredCredentialSnapshot, now: number): boolean {
  if (stored.presence !== "present" || !stored.refreshTokenId) return false
  const previous = authLifecycleFor(store.refreshKey)
  // Reconcile an out-of-band sign-in without waiting for /profiles/list to persist it.
  const record = previous?.refreshTokenId && previous.refreshTokenId !== stored.refreshTokenId
    ? applyObservation(previous, { ...stored, at: now }).record : previous
  return !storedLoginLoggedOut(record, stored, now)
}

export interface DeadClaudeLogin {
  readonly reason: UnauthedReason
  /** When authentication was first found failing, when the login history knows. */
  readonly since?: number
}

/**
 * Whether a profile's own login provably cannot authenticate: the stored
 * credential carries no access token, or the login history recorded a refused
 * refresh whose access token has since run out. Evidence only, no
 * `claude auth status`, so /health can ask it of every profile on every poll.
 * An unreadable store proves nothing and answers null.
 */
export async function deadClaudeLogin(store: CredentialStore, stored: StoredCredentialSnapshot, now = Date.now()): Promise<DeadClaudeLogin | null> {
  if (stored.presence === "unknown") return null
  const record = observeCredentialInBackground(store.refreshKey, stored)
  if (stored.presence === "present" && !storedLoginLoggedOut(record, stored, now)) return null
  const reason = stored.presence === "absent" ? "credentials_cleared" : record?.unauthedReason ?? "refresh_rejected"
  return record?.firstUnauthedAt ? { reason, since: record.firstUnauthedAt } : { reason }
}

/**
 * A profile's login state from `claude auth status` (`auth`, possibly the
 * answer remembered from an earlier check), how that check went (`check`,
 * from getAuthCacheInfo), the stored credential and its login history. A
 * renewed login this process still holds unsaved is a live positive answer:
 * the check does not run on it, and the renewal itself proved it.
 * `auth` comes back with `loggedIn` true for that login, and false when the
 * state is needs_login.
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
  const now = Date.now()
  const renewed = heldClaudeRenewalServes(profileStore, stored.refreshTokenId, stored.accessTokenExpiresAt, now)
  const state = profileLoginState({
    ...(renewed ? { loggedIn: true } : answer),
    presence: stored.presence,
    loggedOut: storedLoginLoggedOut(lifecycle, stored, now),
  })
  if (state === "needs_login") return { auth: { ...auth, loggedIn: false }, state }
  return { auth: renewed ? { ...auth, loggedIn: true } : auth, state }
}
