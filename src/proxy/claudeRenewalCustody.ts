/**
 * Custody of a renewed Claude login until the credential store holds it.
 *
 * A renewal retires the refresh token it sent, so from the endpoint's reply
 * until the store has the replacement, this process holds the only copy of
 * the login. Rules: profiles-routing.spec.md, *Renewed Claude logins*.
 *
 * In memory only: a second copy on disk would be another credential store.
 * No imports from server.ts or session/; tokenRefresh.ts only for types.
 */

import { claudeLog, withClaudeLogContext } from "../logger"
import { refreshTokenId } from "./authLifecycle"
import { ClaudeCredentialPublicationError, withClaudeCredentialPublication } from "./claudeCredentialPublication"
import { pendingCredentialMaintenance } from "./planRecheck"
import type { CredentialsFile, CredentialStore } from "./tokenRefresh"

const RETRY_INITIAL_MS = 1_000
const RETRY_MAX_MS = 30_000

export interface TokenPair {
  readonly accessToken: string
  readonly refreshToken: string
}

type UnsavedReason = "unverified" | "publication-lock-unavailable" | "write-failed" | "save-error"
type SupersededReason = "grant-changed" | "signed-out"

export type RenewalSave =
  /** `written` is false when an earlier write that reported failure turns out to have landed. */
  | { readonly outcome: "saved"; readonly credentials: CredentialsFile; readonly written: boolean }
  | { readonly outcome: "superseded"; readonly reason: SupersededReason }
  | { readonly outcome: "unsaved"; readonly reason: UnsavedReason }

type SettledSave = Exclude<RenewalSave, { outcome: "unsaved" }>

export interface ClaudeRenewal {
  readonly pair: TokenPair
  /**
   * Every pair the store may still hold from before this renewal: the one it
   * held at first, then each earlier replacement whose write may have landed.
   */
  readonly replaced: readonly TokenPair[]
  /** What the store held when the renewal was asked for; stands in while it cannot be read. */
  readonly base: CredentialsFile
  /** The renewal laid over what the store holds. */
  readonly over: (stored: CredentialsFile) => CredentialsFile
  /** Runs once, when the store holds the renewal or a different login. */
  readonly onSettled: (save: SettledSave) => void
}

export interface HeldClaudeRenewal extends ClaudeRenewal {
  store: CredentialStore
  saving?: Promise<RenewalSave>
  settled?: SettledSave
  /** A save was tried before, so an earlier write may have landed or the store may have moved on. */
  tried?: boolean
  /** Upstream answered 401 to the held access token, so serving it on is no use. */
  rejected?: boolean
  timer?: ReturnType<typeof setTimeout>
  retryMs: number
  /** The last notice sent, so only a change is reported. */
  noticed?: string
  /** Resolves when this renewal is settled, replaced by the next one or forgotten. */
  readonly released: PromiseWithResolvers<void>
}

const held = new Map<string | CredentialStore, HeldClaudeRenewal>()
/** Stores whose refresh token is at the endpoint: it may be retired already, and the reply is not here yet. */
const sent = new Set<string | CredentialStore>()

const keyOf = (store: CredentialStore) => store.refreshKey ?? store
const isHeld = (renewal: HeldClaudeRenewal) => held.get(keyOf(renewal.store)) === renewal

export function heldClaudeRenewal(store: CredentialStore): HeldClaudeRenewal | undefined {
  return held.get(keyOf(store))
}

/**
 * Upstream refused `accessToken`. If it is the held one, the next refresh
 * renews it with the held refresh token. A 401 for the login it replaced, from
 * a request that started earlier, says nothing about it.
 */
export function noteClaudeTokenRejected(store: CredentialStore, accessToken: string): void {
  const renewal = heldClaudeRenewal(store)
  if (renewal?.pair.accessToken === accessToken) renewal.rejected = true
}

/**
 * Whether the login just read (`loginId`, expiring at `expiresAt`) is one the
 * endpoint issued to this process, still unsaved and good to serve. That reply
 * is newer evidence than any `claude auth status`, which does not run now.
 */
export function heldClaudeRenewalServes(store: CredentialStore, loginId: string | undefined, expiresAt: number | undefined, now = Date.now()): boolean {
  const renewal = heldClaudeRenewal(store)
  return renewal !== undefined && !renewal.rejected
    && refreshTokenId(renewal.pair.refreshToken) === loginId && expiresAt !== undefined && expiresAt > now
}

/**
 * Run a renewal that sends its request at once, so an exit meanwhile can tell
 * it from one still reading its store, which has nothing to lose.
 */
export async function awaitingClaudeRenewal<T>(store: CredentialStore, exchange: () => Promise<T>): Promise<T> {
  const key = keyOf(store)
  sent.add(key)
  try { return await exchange() } finally { sent.delete(key) }
}

/** Take custody of a renewal. Synchronous and first after the reply, so nothing can fail in between. */
export function holdClaudeRenewal(store: CredentialStore, renewal: ClaudeRenewal): HeldClaudeRenewal {
  const previous = heldClaudeRenewal(store)
  if (previous) release(previous)
  const next: HeldClaudeRenewal = {
    ...renewal, store, retryMs: 0, noticed: previous?.noticed, released: Promise.withResolvers<void>(),
  }
  held.set(keyOf(store), next)
  sent.delete(keyOf(store))
  return next
}

function release(renewal: HeldClaudeRenewal): void {
  clearTimeout(renewal.timer)
  renewal.timer = undefined
  if (isHeld(renewal)) held.delete(keyOf(renewal.store))
  renewal.released.resolve()
}

// --- Which login does the store hold? ----------------------------------------

type Standing = "unreadable" | "replaced" | "saved" | SupersededReason

function standingOf(renewal: ClaudeRenewal, stored: CredentialsFile | null): Standing {
  if (!stored) return "unreadable"
  const oauth = stored.claudeAiOauth
  const holds = (pair: TokenPair) => oauth?.accessToken === pair.accessToken && oauth.refreshToken === pair.refreshToken
  if (renewal.replaced.some(holds)) return "replaced"
  if (holds(renewal.pair)) return "saved"
  return oauth?.accessToken || oauth?.refreshToken ? "grant-changed" : "signed-out"
}

/**
 * What a credential reader should see: the held renewal while the store still
 * has the login it replaced or cannot be read, otherwise what the store has.
 */
export function withHeldClaudeRenewal(store: CredentialStore, stored: CredentialsFile | null): CredentialsFile | null {
  const renewal = heldClaudeRenewal(store)
  if (!renewal) return stored
  switch (standingOf(renewal, stored)) {
    case "unreadable": return renewal.over(structuredClone(renewal.base))
    case "replaced": return renewal.over(stored ?? renewal.base)
    default: return stored
  }
}

// --- Saving -------------------------------------------------------------------

async function save(renewal: HeldClaudeRenewal): Promise<RenewalSave> {
  const { store, tried } = renewal
  renewal.tried = true
  const inspect = async (): Promise<RenewalSave | { readonly outcome: "writable"; readonly stored: CredentialsFile }> => {
    const stored = await (store.readStored?.() ?? store.readAuthoritative?.("publication") ?? store.read())
    const standing = standingOf(renewal, stored)
    if (standing === "unreadable" || !stored) return { outcome: "unsaved", reason: "unverified" }
    if (standing === "saved") return { outcome: "saved", credentials: stored, written: false }
    return standing === "replaced" ? { outcome: "writable", stored } : { outcome: "superseded", reason: standing }
  }
  try {
    // A retry looks first without the lock: taking it creates the store's
    // directory, which must not bring back a removed profile's, and a stale
    // lock must not hide a write that landed or a new sign-in.
    if (tried) {
      const before = await inspect()
      if (before.outcome !== "writable") return before
    }
    return await withClaudeCredentialPublication(store, async () => {
      const current = await inspect()
      if (current.outcome !== "writable") return current
      const credentials = renewal.over(current.stored)
      return await store.write(credentials)
        ? { outcome: "saved", credentials, written: true }
        : { outcome: "unsaved", reason: "write-failed" }
    })
  } catch (error) {
    if (error instanceof ClaudeCredentialPublicationError) return { outcome: "unsaved", reason: "publication-lock-unavailable" }
    claudeLog("token_refresh.renewal_save_error", { error: error instanceof Error ? error.name : typeof error })
    return { outcome: "unsaved", reason: "save-error" }
  }
}

/** Try once to save a held renewal; one that stays unsaved is retried in the background. Never rejects. */
export function saveClaudeRenewal(renewal: HeldClaudeRenewal): Promise<RenewalSave> {
  if (renewal.settled) return Promise.resolve(renewal.settled)
  renewal.saving ??= save(renewal).then(result => {
    renewal.saving = undefined
    if (result.outcome === "unsaved") {
      if (!isHeld(renewal)) return result
      scheduleRetry(renewal)
      notice(renewal, { state: renewal.noticed ? "retrying" : "held", reason: result.reason, retryInMs: renewal.retryMs })
      return result
    }
    renewal.settled = result
    const current = isHeld(renewal)
    release(renewal)
    if (current) renewal.onSettled(result)
    if (current && renewal.noticed) {
      notice(renewal, result.outcome === "saved" ? { state: "saved" } : { state: "dropped", reason: result.reason })
    }
    return result
  })
  return renewal.saving
}

function scheduleRetry(renewal: HeldClaudeRenewal): void {
  if (renewal.timer) return
  renewal.retryMs = Math.min(renewal.retryMs * 2 || RETRY_INITIAL_MS, RETRY_MAX_MS)
  renewal.timer = setTimeout(() => {
    renewal.timer = undefined
    // Not the log context of the request that happened to renew.
    void withClaudeLogContext({}, () => saveClaudeRenewal(renewal))
  }, renewal.retryMs)
  renewal.timer.unref?.()
}

/** Try every held renewal now, and start its backoff over. */
export function retryClaudeRenewals(): void {
  for (const renewal of held.values()) {
    clearTimeout(renewal.timer)
    renewal.timer = undefined
    renewal.retryMs = 0
    void saveClaudeRenewal(renewal)
  }
}

/**
 * Before the process exits: wait for renewals still at the endpoint and save
 * what is held, for at most `budgetMs`. `idle` is when no new renewal can
 * start. Reports each login still unsaved, and each renewal the endpoint has
 * not answered, and returns how many there are.
 */
export async function settleClaudeRenewals(options: { readonly budgetMs: number; readonly idle?: Promise<unknown> }): Promise<number> {
  let idle = false
  const becameIdle = (options.idle ?? Promise.resolve()).then(() => { idle = true }, () => { idle = true })
  let expired = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<void>(resolve => {
    timer = setTimeout(() => { expired = true; resolve() }, options.budgetMs)
  })
  retryClaudeRenewals()
  while (!expired) {
    const work = [...[...pendingCredentialMaintenance().values()].map(pending => pending.promise), ...[...held.values()].map(renewal => renewal.released.promise)]
    if (work.length === 0 && idle) break
    await Promise.race([deadline, work.length > 0 ? Promise.allSettled(work) : becameIdle])
  }
  clearTimeout(timer)
  for (const renewal of held.values()) notice(renewal, { state: "unsaved-at-exit" })
  // The endpoint may have rotated these already; their reply would be the only copy.
  const unanswered = [...sent].filter(key => !held.has(key))
  for (const key of unanswered) announce(typeof key === "string" ? key : undefined, { state: "unanswered-at-exit" })
  return held.size + unanswered.length
}

// --- Store moves ----------------------------------------------------------------

/**
 * Why the profile whose credential is in `store` cannot be renamed or removed
 * right now: a renewal under way would be saved where the
 * credential was, bringing a removed directory back or leaving a renamed one
 * with the retired login.
 */
export function renewalInProgress(profileId: string, store: CredentialStore) {
  if (!store.refreshKey || !pendingCredentialMaintenance().has(store.refreshKey)) return undefined
  return {
    ok: false as const,
    code: "renewal_in_progress" as const,
    error: `Meridian is renewing the login of "${profileId}" right now, so nothing was changed.`,
    hint: "Try again in a few seconds.",
  }
}

/** A profile rename moved the credential, and with it the store the renewal belongs in. */
export function moveClaudeRenewal(from: CredentialStore, to: CredentialStore): void {
  const renewal = heldClaudeRenewal(from)
  if (!renewal) return
  held.delete(keyOf(from))
  renewal.store = to
  held.set(keyOf(to), renewal)
}

/** The credential was deleted with its profile, so there is nothing to save the renewal into. */
export function forgetClaudeRenewal(store: CredentialStore): void {
  const renewal = heldClaudeRenewal(store)
  if (renewal) release(renewal)
}

/** For testing only. */
export function resetClaudeRenewals(): void {
  for (const renewal of [...held.values()]) release(renewal)
  sent.clear()
}

// --- Notices ----------------------------------------------------------------------

/** Never carries a token. `key` is the credential store's, naming a file or a Keychain service. */
export type ClaudeRenewalNotice = { readonly key?: string } & (
  | { readonly state: "held" | "retrying"; readonly reason: UnsavedReason; readonly retryInMs: number }
  | { readonly state: "saved" | "unsaved-at-exit" | "unanswered-at-exit" }
  | { readonly state: "dropped"; readonly reason: SupersededReason }
)

type NoticeListener = (notice: ClaudeRenewalNotice) => void
const listeners = new Set<NoticeListener>()

/** Hear about renewals that could not be saved at once, until they are. Returns an unsubscribe. */
export function onClaudeRenewalNotice(listener: NoticeListener): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function notice(renewal: HeldClaudeRenewal, change: ClaudeRenewalNotice): void {
  const signature = "retryInMs" in change ? `${change.reason} ${change.retryInMs}` : change.state
  if (renewal.noticed === signature) return
  renewal.noticed = signature
  announce(renewal.store.refreshKey, change, refreshTokenId(renewal.pair.refreshToken))
}

function announce(key: string | undefined, change: ClaudeRenewalNotice, tokenId?: string): void {
  claudeLog("token_refresh.renewal_custody", { ...change, refreshTokenId: tokenId })
  for (const listener of listeners) {
    try {
      listener({ key, ...change })
    } catch (error) {
      // A listener is a log line; it must never cost the login it reports.
      console.warn(`[meridian] Claude renewal listener failed: ${error instanceof Error ? error.message : error}`)
    }
  }
}

const UNSAVED_WORDS: Record<UnsavedReason, string> = {
  "unverified": "the credential store cannot be read",
  "publication-lock-unavailable": "the credential publication lock is unavailable",
  "write-failed": "the credential store refused the write",
  "save-error": "saving failed unexpectedly",
}

/** The log line's words, after the profile's name. */
export function describeClaudeRenewalNotice(change: ClaudeRenewalNotice): string {
  switch (change.state) {
    case "held":
      return `renewed its login, but ${UNSAVED_WORDS[change.reason]}; serving from memory and retrying in ${change.retryInMs / 1000}s`
    case "retrying":
      return `still has an unsaved renewed login: ${UNSAVED_WORDS[change.reason]}; retrying every ${change.retryInMs / 1000}s`
    case "saved":
      return "saved its renewed login"
    case "dropped":
      return change.reason === "grant-changed"
        ? "dropped its unsaved renewed login: the credential store holds a different sign-in"
        : "dropped its unsaved renewed login: the stored credential was signed out"
    case "unsaved-at-exit":
      return "is losing its renewed login: Meridian is exiting and could not save it; sign in again"
    case "unanswered-at-exit":
      return "may be losing its login: Meridian is exiting before Anthropic answered its renewal; sign in again if it stops working"
  }
}
