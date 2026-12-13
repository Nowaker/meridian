/**
 * Browser-completable creation of a new claude-max profile.
 *
 * Backs `POST /profiles/add/start` and `POST /profiles/add/complete`. Adding an
 * account no longer requires a shell on the box Meridian runs on, which is the
 * same gap `profileLogin.ts` closed for re-authenticating one.
 *
 * Deliberately a SEPARATE route from the login flow rather than a loosened
 * guard on it. `/profiles/login/start` refuses unknown ids, and that refusal is
 * what stops "re-authenticate enrique-corp" from silently creating
 * "enrique-crop" on a typo. Creating an account slot is a different act from
 * re-authenticating one that exists, so it gets its own button, its own route
 * and its own refusals.
 *
 * The slot is written only after Anthropic has returned credentials — see
 * `completeProfileAdd`. Names are checked at `/start` and again when publishing
 * the slot, since another creator can take the name while OAuth is in flight.
 *
 * This is a leaf module — no imports from server.ts or session/.
 */

import { randomBytes } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { dirname, join } from "node:path"
import { envBool } from "../env"
import {
  buildAuthorizeUrl,
  createOAuthPkce,
  createProfileSlotAsync,
  exchangeAuthorizationCodeForCredentials,
  isValidProfileId,
  OAUTH_REDIRECT_URI,
  parseAuthorizationCodeInput,
  profileConfigDirFor,
  loadProfileIds,
} from "./profileCli"
import {
  clientIsOnThisHost,
  isLoopbackCallbackInput,
  LOGIN_RESULT_TTL_MS,
  LOGIN_TTL_MS,
  loopbackRedirectUriForPort,
  resolveLoopbackRedirectUri,
  type CallbackParams,
  type LoginMode,
} from "./profileLogin"
import { getEffectiveProfiles, type ProfileConfig } from "./profiles"
import { claudeLoopbackProbePath } from "./claudeCallbackRelay"
import { ClaudeSignIn, claudeSignInExpired } from "./claudeSignIn"
import { signInFenced, type SignInFence } from "./signInFence"

interface PendingAdd {
  profileId: string
  claudeConfigDir: string
  codeVerifier: string
  state: string
  signIn: ClaudeSignIn
  readonly pasteAuthorizeUrl: string
  readonly loopback?: {
    readonly authorizeUrl: string
    readonly redirectUri: string
    readonly decision: "direct" | "forwarded" | "probe"
  }
}

/**
 * Started-but-unfinished creations, keyed by the opaque id handed to the
 * browser. Server-side for the same reason as pending logins: the PKCE
 * verifier is half of the proof and must not travel to the browser holding
 * the other half.
 *
 * Minting a second draft supersedes an earlier draft for the same name, but
 * leaves active sign-ins alone. Nothing is on disk between
 * `/start` and `/complete`. In-flight exchanges no longer have a reservation;
 * isolated credential stores keep a later rejected completion from changing
 * the credentials of whichever creation published the slot first.
 */
const pendingAdds = new Map<string, PendingAdd>()
const addIdByState = new Map<string, string>()
const exchangingAdds = new Map<string, Pick<PendingAdd, "profileId" | "signIn">>()
const finishedAdds = new Map<string, {
  readonly owner?: SignInFence
  readonly expiresAt: number
  readonly report: FinishedAddStatus
}>()

export type AddErrorCode =
  | "credentials_readonly"
  | "invalid_request"
  | "invalid_profile_id"
  | "profile_exists"
  | "expired_add"
  | "no_code"
  | "state_mismatch"
  | "login_denied"
  | "exchange_failed"
  | "write_failed"
  | "create_failed"
  | "sign_in_fenced"

export interface AddFailure {
  ok: false
  code: AddErrorCode
  status: number
  message: string
  /**
   * The pending creation is still open — paste again, no second sign-in.
   * Set exactly when the paste was rejected locally, before any code reached
   * Anthropic. Same contract as `LoginFailure.retryable`, read by the same
   * page code.
   */
  retryable?: boolean
}

export interface StartAddSuccess {
  ok: true
  profileId: string
  addId: string
  readonly mode: LoginMode
  authorizeUrl: string
  readonly pasteAuthorizeUrl: string
  readonly loopbackAuthorizeUrl?: string
  readonly loopbackProbeUrl?: string
  expiresAt: number
}

export interface CompleteAddSuccess {
  ok: true
  profileId: string
  claudeConfigDir: string
}

export interface StartAddParams {
  profiles: ProfileConfig[] | undefined
  profileId: string
  readonly hostHeader?: string
  readonly forwardedFor?: string
  readonly serverPort?: number
  now?: number
  signInFence?: SignInFence
}

export interface CompleteAddParams {
  addId: string
  input: string
  now?: number
  fetchFn?: typeof fetch
  signInFence?: SignInFence
}

type FinishedAddStatus =
  | { readonly status: "completed"; readonly profileId: string }
  | { readonly status: "failed"; readonly profileId: string; readonly code: AddErrorCode; readonly error: string }

export type AddStatusReport = FinishedAddStatus | { readonly status: "waiting"; readonly profileId: string }

const expiredAdd = { ...claudeSignInExpired, code: "expired_add" } as const

function removePendingAdd(addId: string, add: PendingAdd): void {
  pendingAdds.delete(addId)
  addIdByState.delete(add.state)
}

function prune(now: number): void {
  for (const [id, add] of pendingAdds) {
    if (add.signIn.expiresAt <= now) {
      add.signIn.release()
      removePendingAdd(id, add)
    }
  }
  for (const [id, add] of finishedAdds) {
    if (add.expiresAt <= now) finishedAdds.delete(id)
  }
}

/**
 * Refuse when this instance must not write credential files.
 *
 * Creating a profile writes both credentials and profiles.json, so a readonly
 * instance can do even less of it than a re-login. Refused at `/start` for the
 * reason the login flow refuses there: the button is present on an instance
 * that shares another's credential files, so it is there to be clicked.
 */
function readonlyRefusal(profileId: string): AddFailure | null {
  if (!envBool("CREDENTIALS_READONLY")) return null
  return {
    ok: false,
    code: "credentials_readonly",
    status: 409,
    message:
      "This Meridian instance runs with MERIDIAN_CREDENTIALS_READONLY=1 and must not write credential files, "
      + "so it cannot create a profile. Use the instance that owns these credentials, "
      + `or a terminal on the box that holds them: meridian profile add ${profileId}`,
  }
}

/**
 * Every id this instance would consider taken: the profiles it serves plus the
 * ones already written to profiles.json.
 *
 * Both, because they can differ. An instance configured from MERIDIAN_PROFILES
 * does not read profiles.json at all, so the effective list alone would let a
 * write land on top of an existing entry; and with disk discovery on, a profile
 * added seconds ago may not have reached the effective list's cache yet.
 */
function takenIds(profiles: ProfileConfig[] | undefined): Set<string> {
  const taken = new Set<string>()
  for (const p of getEffectiveProfiles(profiles)) taken.add(p.id)
  for (const id of loadProfileIds()) taken.add(id)
  return taken
}

/**
 * Create a pending profile: validate the name, refuse everything refusable,
 * reserve the id, and mint PKCE. Nothing is written to disk here.
 */
export function startProfileAdd(params: StartAddParams): StartAddSuccess | AddFailure {
  const now = params.now ?? Date.now()
  const profileId = params.profileId.trim()
  if (!profileId) {
    return { ok: false, code: "invalid_request", status: 400, message: "Missing 'profile' in request body" }
  }

  const readonly = readonlyRefusal(profileId)
  if (readonly) return readonly

  // Before anything else touches it: this name becomes a directory.
  if (!isValidProfileId(profileId)) {
    return {
      ok: false,
      code: "invalid_profile_id",
      status: 400,
      message: "Profile names may use only letters, numbers, hyphens and underscores.",
    }
  }

  if (takenIds(params.profiles).has(profileId)) {
    return {
      ok: false,
      code: "profile_exists",
      status: 409,
      message: `Profile "${profileId}" already exists. To sign it in again, use "Log in from browser" on its card.`,
    }
  }

  prune(now)
  for (const [id, pending] of pendingAdds) {
    if (pending.profileId === profileId && pending.signIn.owner === params.signInFence && !pending.signIn.active) {
      removePendingAdd(id, pending)
    }
  }

  const pkce = createOAuthPkce()
  const directRedirectUri = resolveLoopbackRedirectUri(params.hostHeader)
  const loopbackRedirectUri = directRedirectUri ?? loopbackRedirectUriForPort(params.serverPort)
  const authorize = { codeChallenge: pkce.codeChallenge, state: pkce.state }
  const pasteAuthorizeUrl = buildAuthorizeUrl({ ...authorize, redirectUri: OAUTH_REDIRECT_URI })
  const loopback: PendingAdd["loopback"] = loopbackRedirectUri ? {
    authorizeUrl: buildAuthorizeUrl({ ...authorize, redirectUri: loopbackRedirectUri }),
    redirectUri: loopbackRedirectUri,
    decision: directRedirectUri ? "direct" : clientIsOnThisHost(params.forwardedFor) ? "forwarded" : "probe",
  } : undefined
  const addId = randomBytes(16).toString("base64url")
  const expiresAt = now + LOGIN_TTL_MS
  pendingAdds.set(addId, {
    profileId,
    claudeConfigDir: profileConfigDirFor(profileId),
    codeVerifier: pkce.codeVerifier,
    state: pkce.state,
    signIn: new ClaudeSignIn(expiresAt, params.signInFence),
    pasteAuthorizeUrl,
    loopback,
  })
  if (loopback) addIdByState.set(pkce.state, addId)

  const mode: LoginMode = loopback && loopback.decision !== "probe" ? "redirect" : "paste"
  return {
    ok: true, profileId, addId, expiresAt, mode,
    authorizeUrl: mode === "redirect" && loopback ? loopback.authorizeUrl : pasteAuthorizeUrl,
    pasteAuthorizeUrl,
    ...(loopback ? {
      loopbackAuthorizeUrl: loopback.authorizeUrl,
      loopbackProbeUrl: new URL(claudeLoopbackProbePath(addId), loopback.redirectUri).href,
    } : {}),
  }
}

export function profileAddSignIn(id: string, owner: SignInFence, now = Date.now()) {
  prune(now)
  const pending = pendingAdds.get(id)
  if (!pending || pending.signIn.owner !== owner) return undefined
  return {
    profileId: pending.profileId,
    state: pending.state,
    signIn: pending.signIn,
    pasteAuthorizeUrl: pending.pasteAuthorizeUrl,
    loopbackAuthorizeUrl: pending.loopback?.authorizeUrl,
    loopbackRedirectUri: pending.loopback?.redirectUri,
    decision: pending.loopback?.decision ?? "unavailable",
  } as const
}

/**
 * Finish a creation from what the user pasted — a bare code, or the whole
 * callback URL from the browser's address bar.
 *
 * Order matters: the credentials are exchanged FIRST and the profiles.json
 * entry is written only once they are in hand. Each attempt owns a fresh
 * directory, never the name-derived CLI directory or another attempt's store.
 * Keep its path unchanged after writing: macOS Keychain services hash that path.
 */
export async function completeProfileAdd(params: CompleteAddParams): Promise<CompleteAddSuccess | AddFailure> {
  const now = params.now ?? Date.now()
  prune(now)

  const pending = pendingAdds.get(params.addId)
  if (!pending || pending.signIn.owner !== params.signInFence) return expiredAdd

  // Parsed before the pending entry is consumed: a mistyped paste should not
  // force the user back through Anthropic's sign-in.
  const parsed = parseAuthorizationCodeInput(params.input)
  if (!parsed) {
    return {
      ok: false,
      code: "no_code",
      status: 400,
      message: "No authorization code found in that paste. Paste the code Claude showed you, or the whole callback URL.",
      retryable: true,
    }
  }

  const loopbackPaste = isLoopbackCallbackInput(params.input)
  if ((loopbackPaste || parsed.state !== undefined) && parsed.state !== pending.state) {
    return {
      ok: false, code: "state_mismatch", status: 400, retryable: true,
      message: "OAuth state did not match this sign-in. Paste the code from the tab this sign-in opened.",
    }
  }
  const redirectUri = loopbackPaste ? pending.loopback?.redirectUri : OAUTH_REDIRECT_URI
  if (!redirectUri) {
    return {
      ok: false, code: "invalid_request", status: 400, retryable: true,
      message: "This sign-in did not issue a localhost callback. Paste the code Claude showed you instead.",
    }
  }
  return exchangeProfileAdd(params.addId, pending, {
    code: parsed.code,
    redirectUri,
    fetchFn: params.fetchFn,
    now: params.now,
  })
}

export async function completeProfileAddFromCallback(params: CallbackParams): Promise<CompleteAddSuccess | AddFailure> {
  const now = params.now ?? Date.now()
  const addId = params.state ? addIdByState.get(params.state) : undefined
  const pending = addId ? pendingAdds.get(addId) : undefined
  if (!addId || !pending?.loopback || pending.signIn.owner !== params.signInFence || pending.signIn.expiresAt <= now) {
    return expiredAdd
  }

  if (params.error || !params.code) {
    const failure: AddFailure = params.error
      ? { ok: false, code: "login_denied", status: 400, message: "Claude did not authorize this sign-in. Start the add again." }
      : { ok: false, code: "no_code", status: 400, message: "That sign-in came back without an authorization code. Start the add again." }
    removePendingAdd(addId, pending)
    finishAdd(addId, pending, { now, failure })
    return failure
  }
  return exchangeProfileAdd(addId, pending, {
    code: params.code, redirectUri: pending.loopback.redirectUri, fetchFn: params.fetchFn, now: params.now,
  })
}

function finishAdd(addId: string, add: PendingAdd, outcome: { readonly now: number; readonly failure?: AddFailure }): void {
  exchangingAdds.delete(addId)
  add.signIn.release()
  const { profileId } = add
  finishedAdds.set(addId, {
    owner: add.signIn.owner,
    expiresAt: outcome.now + LOGIN_RESULT_TTL_MS,
    report: outcome.failure
      ? { status: "failed", profileId, code: outcome.failure.code, error: outcome.failure.message }
      : { status: "completed", profileId },
  })
}

type AddGrant = {
  readonly code: string
  readonly redirectUri: string
  readonly fetchFn?: typeof fetch
  readonly now?: number
}

async function exchangeProfileAdd(addId: string, pending: PendingAdd, grant: AddGrant): Promise<CompleteAddSuccess | AddFailure> {
  if (!pending.signIn.beginExchange(grant.now ?? Date.now())) return signInFenced
  removePendingAdd(addId, pending)
  exchangingAdds.set(addId, { profileId: pending.profileId, signIn: pending.signIn })
  let failure: AddFailure | undefined
  try {
    const result = await createSignedInProfile(pending, grant)
    if (!result.ok) failure = result
    return result
  } catch (error) {
    failure = { ok: false, code: "create_failed", status: 500, message: "Could not create the profile. Start again." }
    throw error
  } finally {
    finishAdd(addId, pending, { now: grant.now ?? Date.now(), failure })
  }
}

async function createSignedInProfile(pending: PendingAdd, grant: AddGrant): Promise<CompleteAddSuccess | AddFailure> {
  let claudeConfigDir: string
  try {
    const parent = dirname(pending.claudeConfigDir)
    mkdirSync(parent, { recursive: true })
    // The dot excludes this namespace from valid CLI profile names. mkdtemp
    // reserves it exclusively even across independent Meridian processes.
    claudeConfigDir = mkdtempSync(join(parent, ".add-"))
  } catch (error) {
    if (!(error instanceof Error)) throw error
    return {
      ok: false, code: "write_failed", status: 500,
      message: "Could not create a credential directory for the new profile.",
    }
  }

  const exchange = await exchangeAuthorizationCodeForCredentials({
    code: grant.code,
    sessionState: pending.state,
    codeVerifier: pending.codeVerifier,
    claudeConfigDir,
    redirectUri: grant.redirectUri,
    fetchFn: grant.fetchFn,
  })

  if (!exchange.ok) {
    rmSync(claudeConfigDir, { recursive: true, force: true })
    if (exchange.reason === "write_failed") {
      return {
        ok: false,
        code: "write_failed",
        status: 500,
        message: `Signed in, but the credentials for "${pending.profileId}" could not be written, so the profile was not created.`,
      }
    }
    // The token endpoint's own error body is deliberately not forwarded — it is
    // one-time-credential-adjacent and belongs nowhere near a rendered page.
    return {
      ok: false,
      code: "exchange_failed",
      status: 502,
      message: exchange.status
        ? `Anthropic rejected the authorization code (HTTP ${exchange.status}). Codes expire quickly — start again.`
        : "Could not reach Anthropic to exchange the authorization code. Start again.",
    }
  }

  const created = await createProfileSlotAsync(pending.profileId, { claudeConfigDir })
  if (!created.ok) {
    // File credentials are discarded with our own directory only. The current
    // store API cannot delete a macOS Keychain item; a rejected add may leave an
    // unreferenced item there, but never writes the winner's service.
    rmSync(claudeConfigDir, { recursive: true, force: true })
    if (created.reason === "already_exists") {
      return {
        ok: false,
        code: "profile_exists",
        status: 409,
        message: `Profile "${pending.profileId}" was created elsewhere while you were signing in. `
          + "Its credentials were not changed. Start again with a different name.",
      }
    }
    return {
      ok: false,
      code: "create_failed",
      status: 500,
      message: `Signed in, but "${pending.profileId}" could not be written to profiles.json. Start again.`,
    }
  }

  return { ok: true, profileId: created.profile.id, claudeConfigDir }
}

export function getProfileAddStatus(addId: string, now = Date.now(), owner?: SignInFence): AddStatusReport | null {
  prune(now)
  const add = pendingAdds.get(addId) ?? exchangingAdds.get(addId)
  if (add) return add.signIn.owner === owner ? { status: "waiting", profileId: add.profileId } : null
  const finished = finishedAdds.get(addId)
  return finished && finished.owner === owner ? finished.report : null
}

export function pendingAddCount(): number {
  return pendingAdds.size
}

/** Drop all pending creations — for testing only. */
export function resetPendingAdds(): void {
  for (const add of pendingAdds.values()) add.signIn.release()
  for (const add of exchangingAdds.values()) add.signIn.release()
  pendingAdds.clear()
  addIdByState.clear()
  exchangingAdds.clear()
  finishedAdds.clear()
}
