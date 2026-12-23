/**
 * Cross-platform OAuth token refresh for Claude Code credentials.
 *
 * Storage backends:
 *   macOS  — Apple-tool-owned generic passwords in the system Keychain
 *   Linux  — ~/.claude/.credentials.json
 *
 * The credential store is dependency-injectable for testing. Production code
 * uses createPlatformCredentialStore() which picks the right backend
 * automatically.
 *
 * Concurrent calls to refreshOAuthToken() are deduplicated: if a refresh is
 * already in flight, subsequent callers wait for the same promise rather than
 * issuing a second network request and racing on the write.
 */

import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync } from "node:fs"
import { homedir, platform, userInfo } from "node:os"
import { dirname, join, resolve } from "node:path"
import { z } from "zod"
import { configDir, defaultConfigDir } from "../configDir"
import { liveDefault } from "../liveState"
import { claudeLog } from "../logger"
import { authLifecycleFor, noteRefreshRejected, noteRefreshSucceeded, recordInBackground, refreshTokenId } from "./authLifecycle"
import { ClaudeCredentialPublicationError, claudeFilePublicationLockTarget, withClaudeCredentialPublication } from "./claudeCredentialPublication"
import { notifyClaudeRenewal } from "./claudeRenewalNotice"
import { awaitingClaudeRenewal, heldClaudeRenewal, holdClaudeRenewal, resetClaudeRenewals, saveClaudeRenewal, withHeldClaudeRenewal, type TokenPair } from "./claudeRenewalCustody"
import { isCredentialsReadOnly, refuseCredentialWrite } from "./credentialsMode"
import { overwriteFile } from "./lockedFile"
import { createMacosCredentialCache } from "./macosCredentialCache"
import { macosCredentialValueFits, readMacosCredential, writeMacosCredential } from "./macosCredentialCommand"
import type { MacosCredentialFailure } from "./macosCredentialCommand"
import { inspectMacosCredential } from "./macosCredentialInspection"
import { planReadingDue, readPlanUpdate, resetPlanRecheck, runCredentialMaintenance } from "./planRecheck"

const OAUTH_TOKEN_URL = "https://platform.claude.com/v1/oauth/token"
const OAUTH_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e"
const KEYCHAIN_SERVICE = "Claude Code-credentials"
const CREDENTIALS_FILE = `${homedir()}/.claude/.credentials.json`
const DEFAULT_CLAUDE_DIR = `${homedir()}/.claude`

/**
 * Map a `claudeConfigDir` to the keychain service name claude-code uses
 * for that directory.
 *
 * Default `~/.claude` uses the bare service name `Claude Code-credentials`.
 * Any other directory uses `Claude Code-credentials-<sha256(absPath).slice(0,8)>` —
 * matching claude-code's own convention so we can read OAuth tokens for
 * additional Meridian profiles without prompting the user.
 */
export function configDirToKeychainService(claudeConfigDir: string): string {
  const abs = resolve(claudeConfigDir)
  if (abs === resolve(DEFAULT_CLAUDE_DIR)) return KEYCHAIN_SERVICE
  const hash = createHash("sha256").update(abs).digest("hex").slice(0, 8)
  return `${KEYCHAIN_SERVICE}-${hash}`
}

/** Map `claudeConfigDir` to the file-based credentials path. */
export function configDirToCredentialsFile(claudeConfigDir: string): string {
  return join(resolve(claudeConfigDir), ".credentials.json")
}

export interface OAuthCredentials {
  accessToken: string
  refreshToken: string
  expiresAt: number
  /**
   * When the *refresh* token itself stops working — i.e. when the login dies
   * and an interactive `claude login` becomes mandatory. Written by the CLI at
   * login; optional because nothing guarantees its presence.
   *
   * Distinct from `expiresAt`, which is the ~8h access-token lifetime that the
   * background scheduler rolls on its own. No amount of refreshing extends
   * this one unless Anthropic hands back a new value (see `doRefresh`).
   */
  refreshTokenExpiresAt?: number
  scopes?: string[]
  subscriptionType?: string
  rateLimitTier?: string
  /**
   * Which seat a Team member holds. The only field that separates a Premium
   * seat from a Standard one: measured across twelve live accounts, every
   * Premium seat reports `rate_limit_tier: "default_claude_max_5x"` — what a
   * personal Max 5x reports — and a Standard seat reports `default_raven`,
   * which names no published allotment at all.
   */
  seatTier?: string | null
  planCheckedAt?: number
}

export interface CredentialsFile {
  claudeAiOauth: OAuthCredentials
  [key: string]: unknown
}

// ---------------------------------------------------------------------------
// Credential store interface — injectable for testing
// ---------------------------------------------------------------------------

export interface CredentialStore {
  /** Stable identity for in-flight refresh deduplication across store instances. */
  refreshKey?: string
  readonly publicationLockTarget?: () => string
  read(): Promise<CredentialsFile | null>
  /** Publication also refuses to reuse an in-flight read that began outside the lock. */
  readAuthoritative?(purpose?: "refresh" | "publication"): Promise<CredentialsFile | null>
  /**
   * What the backend itself holds, read now, without a renewal still waiting
   * to be saved laid over it. Only the renewal's own save needs the difference.
   */
  readStored?(): Promise<CredentialsFile | null>
  /**
   * After a null read: whether something may be stored all the same. False
   * when nothing is, or when the item belongs to another tool.
   */
  unreadable?(): Promise<boolean>
  fitsWrite?(credentials: CredentialsFile): boolean
  write(credentials: CredentialsFile): Promise<boolean>
}

/**
 * Wrap a store so that, under MERIDIAN_CREDENTIALS_READONLY, `write()` refuses
 * and logs instead of touching the backend. Reads still re-read the store,
 * which is how this instance picks up a rotation performed by the other one.
 *
 * Reads also see a renewal this process holds but could not save yet
 * (claudeRenewalCustody.ts), so no caller goes back to the login it replaced.
 *
 * Applied inside the two builders rather than at `createPlatformCredentialStore`
 * so that EVERY store this module can hand out is guarded, including the
 * module-level singletons and any backend added later. That is the point of
 * putting the refusal at the store seam: a caller nobody anticipated (a new
 * route, a CLI command, a plugin reaching through an exported store) fails
 * loudly here rather than silently corrupting a token file that a production
 * instance depends on.
 *
 * Returning false rather than throwing keeps every existing caller on the
 * write-failed path it already handles (`doRefresh` returns false, the CLI
 * prints its failure, callers fall back to the token on disk).
 */
function guardCredentialWrites(store: CredentialStore, backend: "file" | "keychain"): CredentialStore {
  const { readAuthoritative } = store
  return {
    ...store,
    async read() { return withHeldClaudeRenewal(store, await store.read()) },
    ...(readAuthoritative ? {
      async readAuthoritative(purpose) { return withHeldClaudeRenewal(store, await readAuthoritative(purpose)) },
    } satisfies Partial<CredentialStore> : {}),
    readStored: store.readStored ?? store.read,
    async write(credentials) {
      if (isCredentialsReadOnly()) {
        return refuseCredentialWrite("credential-store", backend)
      }
      const grant = credentials.claudeAiOauth?.refreshToken
      const written = await store.write(credentials)
      if (written) {
        invalidateCredentialFacts(store.refreshKey)
        announceCredentialWrite(store.refreshKey)
        claudeLog("token_refresh.store_written", {
          backend,
          ...(backend === "file" ? { writerKind: "meridian", writerPid: process.pid } : { writerKind: "apple-security" }),
          refreshTokenId: refreshTokenId(typeof grant === "string" ? grant : undefined),
        })
      }
      return written
    },
  }
}

/**
 * Serialize a credentials object to the on-disk / Keychain format Claude Code
 * expects.
 *
 * MUST be compact (no whitespace) — Claude Code's credential parser cannot
 * read pretty-printed JSON and treats the user as logged out when it
 * encounters one. See issue #452.
 *
 * Exported so the regression test can pin the output format directly.
 */
export function serializeCredentials(credentials: CredentialsFile): string {
  return JSON.stringify(credentials)
}

// ---------------------------------------------------------------------------
// macOS Keychain backend
// ---------------------------------------------------------------------------
//
// Claude Code stores credentials as hex-encoded JSON in the Keychain after
// `claude login`. Older installs may store raw JSON. We detect on read and
// preserve the original encoding on write so Claude Code can always read back
// what we write.

const keychainCredentialsSchema = z.looseObject({
  claudeAiOauth: z.looseObject({
    accessToken: z.string().default(""),
    refreshToken: z.string().default(""),
    expiresAt: z.number().default(0),
    refreshTokenExpiresAt: z.number().optional(),
    scopes: z.array(z.string()).optional(),
    subscriptionType: z.string().optional(),
    rateLimitTier: z.string().optional(),
    seatTier: z.string().nullable().optional(),
    planCheckedAt: z.number().optional(),
  }),
})

type KeychainEncoding = "json" | "hex"
type KeychainCredential = { readonly credentials: CredentialsFile; readonly encoding: KeychainEncoding }

function parseKeychainValue(value: Buffer): KeychainCredential | null {
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true })
    const text = decoder.decode(value).trim()
    const encoding = /^(?:[\da-f]{2})+$/i.test(text) ? "hex" : "json"
    const json = encoding === "hex" ? decoder.decode(Buffer.from(text, "hex")) : text
    const parsed = keychainCredentialsSchema.safeParse(JSON.parse(json))
    return parsed.success ? { credentials: parsed.data, encoding } : null
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) return null
    throw error
  }
}

function encodeKeychainValue({ credentials, encoding }: KeychainCredential): Buffer {
  const json = Buffer.from(serializeCredentials(credentials))
  return encoding === "hex" ? Buffer.from(json.toString("hex")) : json
}

const macosStores = new Map<string, CredentialStore>()
const KEYCHAIN_DIAGNOSTIC_INTERVAL_MS = 5 * 60_000

export type MacosCredentialAccessFailure = {
  readonly key: string
  readonly operation: "read" | "write" | "refresh"
  readonly reason: MacosCredentialFailure | "invalid-credentials"
}

const macosCredentialFailureListeners = new Set<(failure: MacosCredentialAccessFailure) => void>()

export function onMacosCredentialAccessFailure(listener: (failure: MacosCredentialAccessFailure) => void): () => void {
  macosCredentialFailureListeners.add(listener)
  return () => { macosCredentialFailureListeners.delete(listener) }
}

function macosStoreFor(service: string): CredentialStore {
  const existing = macosStores.get(service)
  if (existing) return existing

  const item = { service, account: userInfo().username }
  const options = { inspect: inspectMacosCredential }
  const key = `keychain:${service}`
  const nextDiagnosticAt = new Map<MacosCredentialAccessFailure["operation"], number>()
  function reportFailure(operation: MacosCredentialAccessFailure["operation"], reason: MacosCredentialAccessFailure["reason"]): void {
    if (macosCredentialFailureListeners.size === 0 || (operation === "read" && reason === "not-found")) return
    const now = performance.now()
    if (now < (nextDiagnosticAt.get(operation) ?? 0)) return
    nextDiagnosticAt.set(operation, now + KEYCHAIN_DIAGNOSTIC_INTERVAL_MS)
    for (const listener of macosCredentialFailureListeners) {
      try {
        listener({ key, operation, reason })
      } catch {
        claudeLog("token_refresh.keychain_diagnostic_failed", { service, operation })
      }
    }
  }

  const cache = createMacosCredentialCache<KeychainCredential>({ expiresAt: ({ credentials }) => validStoredExpiry(credentials.claudeAiOauth?.expiresAt), async read() {
    const result = await readMacosCredential(item, options)
    const parsed = result.ok ? parseKeychainValue(result.value) : null
    if (parsed) return { kind: "available", value: parsed }
    const reason = result.ok ? "invalid-credentials" : result.kind
    claudeLog("token_refresh.keychain_read_failed", { service, reason })
    reportFailure("read", reason)
    return { kind: "unavailable" }
  } })

  const encodingBySnapshot = new WeakMap<CredentialsFile, KeychainEncoding>()
  let lastEncoding: KeychainEncoding = "json"
  const encodingFor = (credentials: CredentialsFile) => encodingBySnapshot.get(credentials) ?? lastEncoding
  const fitsWrite = (credentials: CredentialsFile) => macosCredentialValueFits(item,
    encodeKeychainValue({ credentials, encoding: encodingFor(credentials) }))
  const lockId = createHash("sha256").update(JSON.stringify([item.account, item.service])).digest("hex")
  let pendingRead: ReturnType<typeof cache.read> | undefined

  async function readCached(authoritative: boolean, purpose?: "refresh" | "publication" | "custody"): Promise<CredentialsFile | null> {
    if ((purpose === "publication" || purpose === "custody") && pendingRead) await pendingRead
    const reading = purpose === "custody" ? cache.readPastBackoff() : authoritative ? cache.readAuthoritative() : cache.read()
    pendingRead = reading
    try {
      const result = await reading
      if (result.kind === "unavailable") return null
      const { credentials, encoding } = result.value
      encodingBySnapshot.set(credentials, encoding)
      lastEncoding = encoding
      if (purpose === "refresh" && !fitsWrite(credentials)) {
        claudeLog("token_refresh.keychain_refresh_skipped", { service, reason: "value-too-large" })
        reportFailure("refresh", "value-too-large")
        return null
      }
      return credentials
    } finally {
      if (pendingRead === reading) pendingRead = undefined
    }
  }

  const store = guardCredentialWrites({
    refreshKey: key,
    publicationLockTarget: () => join(credentialStorePlatformOverrideForTests === null
      ? liveDefault(defaultConfigDir(), "call setCredentialStorePlatformForTests") : configDir(),
      "claude-keychain-publications", lockId),
    read: () => readCached(false),
    readAuthoritative: (purpose) => readCached(true, purpose),
    readStored: () => readCached(true, "custody"),
    async unreadable() {
      const found = await inspectMacosCredential(item)
      return found === "apple-tool" || found === "unavailable"
    },
    fitsWrite,
    async write(credentials) {
      const encoding = encodingFor(credentials)
      const persisted = { credentials: structuredClone(credentials), encoding }
      const result = await writeMacosCredential(item, encodeKeychainValue(persisted), options)
      if (!result.ok) {
        if (result.kind === "incompatible-owner" || result.kind === "precheck-failed") cache.markUnavailable()
        claudeLog("token_refresh.keychain_write_failed", { service, reason: result.kind })
        reportFailure("write", result.kind)
        return false
      }
      lastEncoding = encoding
      cache.markWritten(persisted)
      return true
    },
  }, "keychain")
  macosStores.set(service, store)
  return store
}

// ---------------------------------------------------------------------------
// Linux / file backend
// ---------------------------------------------------------------------------

function buildFileStore(filePath: string): CredentialStore {
  const absPath = resolve(filePath)
  // At each use, because the default store exists as soon as this module loads.
  const refuseLiveLogin = () => liveDefault(absPath, "give the profile a scratch claudeConfigDir")
  return guardCredentialWrites({
    refreshKey: `file:${absPath}`,
    publicationLockTarget: () => claudeFilePublicationLockTarget(refuseLiveLogin()),

    async read() {
      try {
        refuseLiveLogin()
        if (!existsSync(absPath)) return null
        return JSON.parse(readFileSync(absPath, "utf-8")) as CredentialsFile
      } catch (error) {
        claudeLog("token_refresh.file_read_failed", { reason: error instanceof SyntaxError ? "invalid-json" : "read-failed" })
        return null
      }
    },
    async unreadable() { return existsSync(absPath) },

    async write(credentials) {
      refuseLiveLogin()
      try {
        // Ensure parent dir exists for non-default paths.
        mkdirSync(dirname(absPath), { recursive: true })
        overwriteFile(absPath, serializeCredentials(credentials))
        return true
      } catch {
        claudeLog("token_refresh.file_write_failed", { reason: "write-failed" })
        return false
      }
    },
  }, "file")
}


const fileStore: CredentialStore = buildFileStore(CREDENTIALS_FILE)

/**
 * Returns the appropriate credential store for the current platform.
 *
 * If `claudeConfigDir` is provided, returns a profile-specific store that
 * reads from the matching keychain entry (macOS) or `<dir>/.credentials.json`
 * (Linux). Default behaviour (no opts) is unchanged — reads from the
 * standard `~/.claude` location.
 */
let credentialStorePlatformOverrideForTests: NodeJS.Platform | null = null

/** Test-only override so file-backed credential routes can run on macOS without touching the login Keychain. */
export function setCredentialStorePlatformForTests(override: NodeJS.Platform | null): void {
  credentialStorePlatformOverrideForTests = override
}

export function usesMacosCredentialStore(): boolean {
  return (credentialStorePlatformOverrideForTests ?? platform()) === "darwin"
}

export function createPlatformCredentialStore(opts?: { claudeConfigDir?: string }): CredentialStore {
  const configDir = opts?.claudeConfigDir
  if (usesMacosCredentialStore()) {
    return macosStoreFor(configDir ? configDirToKeychainService(configDir) : KEYCHAIN_SERVICE)
  }
  return configDir ? buildFileStore(configDirToCredentialsFile(configDir)) : fileStore
}

/** Look up the appropriate file path for a profile (Linux convention even on macOS for inspection). */
export function credentialsFilePathForProfile(claudeConfigDir?: string): string {
  return claudeConfigDir ? configDirToCredentialsFile(claudeConfigDir) : CREDENTIALS_FILE
}

/**
 * What the stored credential says about this account's ability to authenticate.
 *
 * `unknown` is deliberately NOT a soft `absent`. `read()` answers `null` both
 * for a credential that is not there and for one it could not parse, so from
 * here the two are indistinguishable - and a Keychain that momentarily refuses,
 * or a file caught mid-write, must never be allowed to report a working account
 * as logged out. Only a credential that was read successfully and carries no
 * access token is `absent`.
 */
export type StoredCredentialPresence = "present" | "absent" | "unknown"

/** Credential facts read through the store; deadlines do not establish auth. */
export interface StoredCredentialSnapshot {
  presence: StoredCredentialPresence
  refreshTokenExpiresAt?: number
  accessTokenExpiresAt?: number
  readonly accessTokenDigest?: string
  /** Which refresh token is stored, as authLifecycle identifies it; never the token. */
  refreshTokenId?: string
}

function validStoredExpiry(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 8.64e15
    ? value : undefined
}

export async function readStoredCredentialSnapshot(store: CredentialStore, mode: "cached" | "authoritative" = "cached"): Promise<StoredCredentialSnapshot> {
  let credentials: CredentialsFile | null
  try {
    credentials = await (mode === "authoritative" ? store.readAuthoritative?.() ?? store.read() : store.read())
  } catch {
    return { presence: "unknown" }
  }
  if (!credentials) return { presence: "unknown" }
  const oauth = credentials.claudeAiOauth
  const accessToken = oauth?.accessToken
  if (accessToken !== undefined && typeof accessToken !== "string") return { presence: "unknown" }
  return {
    presence: accessToken ? "present" : "absent",
    refreshTokenExpiresAt: validStoredExpiry(oauth?.refreshTokenExpiresAt),
    accessTokenExpiresAt: validStoredExpiry(oauth?.expiresAt),
    accessTokenDigest: accessToken ? createHash("sha256").update(accessToken).digest("hex") : undefined,
    refreshTokenId: refreshTokenId(typeof oauth?.refreshToken === "string" ? oauth.refreshToken : undefined),
  }
}

export async function readStoredCredentialPresence(store: CredentialStore): Promise<StoredCredentialPresence> {
  return (await readStoredCredentialSnapshot(store)).presence
}

// ---------------------------------------------------------------------------
// OAuth refresh
// ---------------------------------------------------------------------------

/**
 * Refresh the Claude Code OAuth access token.
 *
 * Reads the stored refresh token, exchanges it for a new access token via
 * Anthropic's OAuth endpoint, and writes the updated credentials back.
 *
 * Returns true when readers of the store in this process now get a renewed
 * token, false on any failure. That includes a renewal the store could not
 * take yet: it is held and saved in the background (claudeRenewalCustody.ts),
 * and asking again saves it rather than renewing a second time, unless its
 * access token is within `dueWithinMs` of expiry or was refused upstream
 * (`noteClaudeTokenRejected`). Concurrent calls share one in-flight
 * request so only one network round-trip is made.
 *
 * @param store  Override the credential store (for testing).
 */
export async function refreshOAuthToken(store?: CredentialStore, dueWithinMs = 5 * 60 * 1000): Promise<boolean> {
  const s = store ?? createPlatformCredentialStore()

  // Refusing the WRITE is not sufficient, and stopping here is not merely an
  // optimisation. A refresh_token grant rotates the token server-side: the
  // moment this instance calls the endpoint, the refresh token on disk can
  // stop working — and having refused to persist the replacement, we would
  // have invalidated the other instance's credentials AND thrown away the
  // only thing that could have repaired them. Not making the call is the
  // only safe behaviour, so the refusal has to sit above the network round
  // trip rather than at the store.
  if (isCredentialsReadOnly()) {
    return refuseCredentialWrite("oauth-refresh", "claude-credential-store")
  }

  return runCredentialMaintenance(s, { kind: "token", run: () => doRefresh(s, dueWithinMs) })
}

/**
 * Re-read the plan of a credential whose access token is still valid, and
 * write only the plan fields the reading carried.
 */
async function recheckStoredPlan(store: CredentialStore): Promise<boolean> {
  // A plan write would publish the held renewal without its compare; the next recheck reads the plan.
  if (heldClaudeRenewal(store)) return true
  const credentials = await store.read()
  const oauth = credentials?.claudeAiOauth
  if (!oauth?.accessToken) return false
  const { accessToken, refreshToken } = oauth
  const update = await readPlanUpdate(oauth, store)
  if (!update) return true
  try {
    return await withClaudeCredentialPublication(store, async () => {
      const current = await (store.readAuthoritative?.("publication") ?? store.read())
      if (current?.claudeAiOauth?.accessToken !== accessToken || current.claudeAiOauth.refreshToken !== refreshToken) return true
      const replacement = withPlanUpdate(current, update)
      if (!(await store.write(replacement))) return false
      invalidateCredentialFacts(store.refreshKey)
      claudeLog("auth.plan_rechecked", { fields: update.fields, checkedAt: update.checkedAt })
      return true
    })
  } catch (error) {
    if (!(error instanceof ClaudeCredentialPublicationError)) throw error
    claudeLog("auth.plan_recheck_skipped", { reason: "publication-lock-unavailable" })
    return false
  }
}

function withPlanUpdate(credentials: CredentialsFile, update: NonNullable<Awaited<ReturnType<typeof readPlanUpdate>>>): CredentialsFile {
  const oauth = { ...credentials.claudeAiOauth, ...update.fields, planCheckedAt: update.checkedAt }
  if (update.fields.seatTier === null) delete oauth.seatTier
  return { ...credentials, claudeAiOauth: oauth }
}

/** How long a renewal waits for the account's plan before it is saved without it; the background recheck reads it later. */
const RENEWAL_PLAN_WAIT_MS = 2_500

/** The plan for a renewal being held: a lookup that fails or hangs must not delay the save. */
async function planForRenewal(...lookup: Parameters<typeof readPlanUpdate>): ReturnType<typeof readPlanUpdate> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), RENEWAL_PLAN_WAIT_MS) })
  const plan = readPlanUpdate(...lookup).catch(() => {
    claudeLog("auth.plan_lookup_failed", {})
    return null
  })
  try { return await Promise.race([plan, late]) } finally { clearTimeout(timer) }
}

const tokenPair = ({ accessToken, refreshToken }: OAuthCredentials): TokenPair => ({ accessToken, refreshToken })

async function doRefresh(store: CredentialStore, dueWithinMs: number): Promise<boolean> {
  const held = heldClaudeRenewal(store)
  if (held) {
    const { outcome } = await saveClaudeRenewal(held)
    if (outcome !== "superseded") {
      const renewed = held.over(held.base)
      if (!held.rejected && renewed.claudeAiOauth.expiresAt - Date.now() > dueWithinMs) return true
      // The store still has a retired refresh token, so the held one is the only one that can renew.
      if (outcome === "unsaved") return exchangeRefreshToken(store, renewed, [...held.replaced, held.pair])
    }
  }
  const credentials = await (store.readAuthoritative?.("refresh") ?? store.read())
  if (!credentials) {
    claudeLog("token_refresh.no_credentials", {})
    return false
  }
  return exchangeRefreshToken(store, credentials)
}

/** `replaced`: see ClaudeRenewal; by default the pair in `credentials`, as read from the store. */
async function exchangeRefreshToken(store: CredentialStore, credentials: CredentialsFile, replaced?: readonly TokenPair[]): Promise<boolean> {
  const priorOauth = credentials.claudeAiOauth
  const refreshToken = priorOauth?.refreshToken
  if (typeof refreshToken !== "string" || !refreshToken) {
    claudeLog("token_refresh.no_refresh_token", {})
    return false
  }
  return awaitingClaudeRenewal(store, () => sendRefreshToken(store, credentials, replaced ?? [tokenPair(priorOauth)]))
}

async function sendRefreshToken(store: CredentialStore, credentials: CredentialsFile, replaced: readonly TokenPair[]): Promise<boolean> {
  const priorOauth = credentials.claudeAiOauth
  const { refreshToken } = priorOauth
  const previousAccessToken = priorOauth.accessToken
  const sentRefreshTokenId = refreshTokenId(refreshToken)
  let response: Response
  try {
    response = await fetch(OAUTH_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grant_type: "refresh_token",
        client_id: OAUTH_CLIENT_ID,
        refresh_token: refreshToken,
      }),
      signal: AbortSignal.timeout(15_000),
    })
  } catch {
    claudeLog("token_refresh.request_failed", {})
    return false
  }

  if (!response.ok) {
    const body = await response.text().catch(() => "")
    // Only RFC 6749 `invalid_grant` says the refresh token itself is no good.
    // `invalid_request`, `invalid_client`, a throttle or an outage says nothing
    // about whether the login is alive.
    const code = oauthErrorCode(body)
    claudeLog("token_refresh.bad_response", {
      pid: process.pid, status: response.status, reason: code === "invalid_grant" ? code : "other", refreshTokenId: sentRefreshTokenId,
    })
    if (code === "invalid_grant") recordInBackground(() => noteRefreshRefused(store, refreshToken))
    return false
  }

  let tokenData: {
    access_token: string
    refresh_token?: unknown
    expires_in?: number
    expires_at?: number
    refresh_token_expires_at?: number
    refresh_token_expires_in?: number
  }
  try {
    tokenData = await response.json() as typeof tokenData
  } catch {
    claudeLog("token_refresh.parse_failed", { reason: "invalid_json" })
    return false
  }

  const now = Date.now()
  const renewedToken = typeof tokenData.refresh_token === "string" ? tokenData.refresh_token : refreshToken
  const expiresAt =
    tokenData.expires_at ??
    (tokenData.expires_in ? now + tokenData.expires_in * 1000 : now + 8 * 60 * 60 * 1000)

  // The refresh token is rotated on every refresh, so its expiry may roll
  // forward too. Anthropic does not currently document returning this. The
  // previous code preserved any on-disk value through the spread below but
  // never parsed a new one from the response, so the stored expiry could only
  // ever be as old as the last interactive login — leaving any countdown built
  // on it pessimistic. Persist it when offered; keep the previous value when
  // not, which is the conservative direction (warn early rather than never).
  const refreshTokenExpiresAtRaw =
    tokenData.refresh_token_expires_at ??
    (tokenData.refresh_token_expires_in ? now + tokenData.refresh_token_expires_in * 1000 : undefined)
  // A refresh that just succeeded proves the refresh token is still valid, so
  // its expiry must lie in the future. Reject anything else — a seconds-rather
  // -than-ms value would land in 1970 and read downstream as "login already
  // expired", turning a healthy proxy into a permanent alert.
  const refreshTokenExpiresAt =
    typeof refreshTokenExpiresAtRaw === "number" && refreshTokenExpiresAtRaw > now ? refreshTokenExpiresAtRaw : undefined

  const accessToken = tokenData.access_token
  const rotation = {
    accessToken,
    refreshToken: renewedToken,
    expiresAt,
    ...(refreshTokenExpiresAt ? { refreshTokenExpiresAt } : {}),
  }

  let planUpdate: Awaited<ReturnType<typeof readPlanUpdate>> = null
  // The endpoint has retired the token it was sent, so from here on this is
  // the only copy of the login: hold it before anything can fail or wait.
  const held = holdClaudeRenewal(store, {
    pair: { accessToken, refreshToken: renewedToken },
    replaced,
    base: credentials,
    over(stored) {
      const rotated = { ...stored, claudeAiOauth: { ...stored.claudeAiOauth, ...rotation } }
      const enriched = planUpdate ? withPlanUpdate(rotated, planUpdate) : undefined
      return enriched && store.fitsWrite?.(enriched) !== false ? enriched : rotated
    },
    onSettled(save) {
      // A profile rename may have moved the renewal to another store meanwhile.
      const { refreshKey } = held.store
      invalidateCredentialFacts(refreshKey)
      if (save.outcome !== "saved") return
      if (!save.written) announceCredentialWrite(refreshKey)
      if (typeof accessToken === "string" && accessToken.length > 0 && accessToken !== previousAccessToken) notifyClaudeRenewal()
      const planSaved = planUpdate && save.credentials.claudeAiOauth.planCheckedAt === planUpdate.checkedAt
      claudeLog("token_refresh.success", {
        pid: process.pid,
        sentRefreshTokenId,
        refreshTokenId: refreshTokenId(renewedToken),
        expiresAt: typeof expiresAt === "number" ? expiresAt : undefined,
        refreshTokenExpiresAt,
        backfilledPlan: Object.keys((planSaved && planUpdate?.fields) || {}),
      })
    },
  })
  invalidateCredentialFacts(store.refreshKey)
  planUpdate = await planForRenewal({ ...priorOauth, ...rotation }, store)

  const save = await saveClaudeRenewal(held)
  if (save.outcome !== "saved" && save.reason !== "write-failed") {
    claudeLog("token_refresh.publication_skipped", { reason: save.reason, sentRefreshTokenId })
  }
  if (save.outcome === "superseded") return false
  const { refreshTokenExpiresAt: renewedDeadline } = held.over(credentials).claudeAiOauth
  recordInBackground(() => noteRefreshSucceeded(store.refreshKey, { refreshTokenExpiresAt: renewedDeadline, refreshToken: renewedToken }))
  return true
}

/**
 * The `error` code of a refused token request: a fixed vocabulary such as
 * `invalid_grant`, never a secret. Accepts the OAuth shape (`error: "…"`) and
 * the Anthropic API shape (`error: { type: "…" }`).
 */
export function oauthErrorCode(body: string): string | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return undefined
  }
  if (typeof parsed !== "object" || parsed === null) return undefined
  const error = (parsed as { error?: unknown }).error
  const code = typeof error === "string"
    ? error
    : typeof error === "object" && error !== null ? (error as { type?: unknown }).type : undefined
  return typeof code === "string" && /^[a-z_]{1,40}$/.test(code) ? code : undefined
}

/** How long a Claude Code process that rotated the token first may take to write its replacement down. */
export const ROTATION_SETTLE_MS = 750

/**
 * Record an `invalid_grant` as a logout only when the refused refresh token is
 * provably still the stored one. Claude Code refreshes the same credential
 * from its own processes, and a token rotated there a moment earlier is
 * refused for that reason alone. The store is read twice, ROTATION_SETTLE_MS
 * apart, because the rotating process may still be writing. A read that fails
 * or returns nothing proves nothing, so it records nothing: unknown stays
 * unknown.
 */
async function noteRefreshRefused(store: CredentialStore, sentRefreshToken: string): Promise<void> {
  if (!store.refreshKey || authLifecycleFor(store.refreshKey)?.firstUnauthedAt) return
  const stillStored = async (): Promise<boolean | undefined> => {
    let onDisk: CredentialsFile | null
    try {
      onDisk = await (store.readAuthoritative?.() ?? store.read())
    } catch {
      return undefined
    }
    const token = onDisk?.claudeAiOauth?.refreshToken
    return typeof token === "string" && token.length > 0 ? token === sentRefreshToken : undefined
  }
  let verdict = await stillStored()
  if (verdict === true) {
    await new Promise(resolve => setTimeout(resolve, ROTATION_SETTLE_MS))
    verdict = await stillStored()
  }
  if (verdict === true) {
    await noteRefreshRejected(store.refreshKey, { detail: "invalid_grant", refreshToken: sentRefreshToken })
    return
  }
  claudeLog(verdict === false ? "token_refresh.rotated_elsewhere" : "token_refresh.refusal_unverified", {
    detail: "invalid_grant", refreshTokenId: refreshTokenId(sentRefreshToken),
  })
}

/**
 * Refresh the access token if it is within `bufferMs` of expiry.
 *
 * Cheap to call before every SDK request: when the token isn't due yet this
 * is just one credential-store read. When it is due, the underlying
 * `refreshOAuthToken()` call is in-flight-deduplicated so concurrent callers
 * share one network round-trip.
 *
 * Returns true when the token is fresh after the call (already valid OR
 * successfully refreshed), false on any failure (no credentials, no
 * expiresAt, refresh request failed). False is non-fatal — the caller
 * proceeds with whatever token is on disk and falls back to the reactive
 * refresh-on-401 path if Anthropic rejects it.
 *
 * `recheckPlan` is for the background maintenance loop only: a valid token
 * then also gets its plan re-read when that reading is due. The request path
 * leaves it off, so admitting a request never waits on the profile endpoint.
 */
export async function ensureFreshToken(
  store?: CredentialStore,
  bufferMs = 5 * 60 * 1000,
  recheckPlan = false,
): Promise<boolean> {
  const s = store ?? createPlatformCredentialStore()
  const credentials = await s.read()
  const expiresAt = credentials?.claudeAiOauth?.expiresAt
  if (!expiresAt) return false
  if (expiresAt - Date.now() > bufferMs) {
    if (recheckPlan && !isCredentialsReadOnly() && planReadingDue(credentials.claudeAiOauth, s)) {
      await runCredentialMaintenance(s, { kind: "plan", run: () => recheckStoredPlan(s) })
    }
    return true
  }
  // Read-only instances report the token as they found it instead of routing
  // into a refusal. This runs before every SDK request, so the refusal log
  // would repeat per request for the whole buffer window; the refusal belongs
  // on deliberate refresh attempts. False is already the documented non-fatal
  // result — the caller proceeds with the on-disk token, which the instance
  // that OWNS the refresh keeps current.
  if (isCredentialsReadOnly()) return false
  return refreshOAuthToken(s, bufferMs)
}

/**
 * Default warning window before the login dies, in days.
 *
 * Three, matching the CLI's own `tff` constant — the window outside which it
 * suppresses the expiry tip entirely. The login only lasts 30 days, so a wider
 * window would spend a tenth of every cycle in the alerting state and train
 * the alert to be ignored. Override with MERIDIAN_AUTH_RENEWAL_WARN_DAYS.
 */
export const DEFAULT_RENEWAL_WARN_DAYS = 3

/**
 * Parse the MERIDIAN_AUTH_RENEWAL_WARN_DAYS window, falling back to the
 * default for anything unusable.
 *
 * An explicit finite check rather than `Number(raw) || DEFAULT`: `0` is a
 * legitimate setting — warn only once the login has actually lapsed — and the
 * shortcut would swallow it as falsy. Negative windows are rejected too; they
 * would mean "warn only after the login has been dead for N days", which no
 * monitor wants.
 */
export function resolveRenewalWarnDays(raw: string | undefined): number {
  const parsed = raw ? Number(raw) : NaN
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_RENEWAL_WARN_DAYS
}

export interface AuthRenewalStatus {
  /** Epoch ms the refresh token stops working, when known. */
  refreshTokenExpiresAt?: number
  /** Whole days until then. Negative once it has passed. */
  daysUntilRenewal?: number
  /** True once inside the warning window — the field monitors should alert on. */
  renewalRequiredSoon: boolean
}

/**
 * Report how long the *login* has left, as opposed to the access token.
 *
 * This is the signal behind Claude Code's "your login expires in N days"
 * warning: when the refresh token dies, the background scheduler can no longer
 * keep the proxy alive and someone must run `claude login` interactively.
 * Nothing in the automated path recovers from it.
 *
 * `renewalRequiredSoon` stays false when the expiry is unknown — an absent
 * field is not evidence of an imminent problem, and alerting on it would fire
 * on every deployment that predates the CLI writing it.
 */
const CREDENTIAL_FACTS_TTL_MS = 5 * 60_000

/**
 * The fields read off a credential file that describe the *account* rather
 * than the current access token. One read serves all of them because they
 * arrive in one file and are wanted by the same request: `/health` reports the
 * login window and the plan together.
 */
interface StoredCredentialFacts {
  refreshTokenExpiresAt?: number
  subscriptionType?: string
  rateLimitTier?: string
  seatTier?: string | null
}

const credentialFactsCache = new Map<string, { value: StoredCredentialFacts; at: number }>()
const credentialFactsInflight = new Map<string, Promise<StoredCredentialFacts>>()
// Bumped by every successful write, so a read that started before the write
// cannot cache the value it saw once it finishes.
const credentialFactsVersions = new Map<string, number>()
let credentialFactsGeneration = 0

function invalidateCredentialFacts(key: string | undefined): void {
  if (!key) return
  credentialFactsVersions.set(key, (credentialFactsVersions.get(key) ?? 0) + 1)
  credentialFactsCache.delete(key)
  credentialFactsInflight.delete(key)
}

const credentialWriteListeners = new Set<(key: string) => void>()

/** Hear about every credential this process writes: a refresh, a plan re-read, a login. Returns an unsubscribe. */
export function onCredentialWritten(listener: (key: string) => void): () => void {
  credentialWriteListeners.add(listener)
  return () => {
    credentialWriteListeners.delete(listener)
  }
}

function announceCredentialWrite(key: string | undefined): void {
  if (!key) return
  for (const listener of credentialWriteListeners) {
    try {
      listener(key)
    } catch (err) {
      console.warn(`[meridian] Credential write listener failed: ${err instanceof Error ? err.message : err}`)
    }
  }
}

/** Drop cached credential facts — for tests, and after a re-login. */
export function resetAuthRenewalCache(): void {
  credentialFactsGeneration++
  credentialFactsVersions.clear()
  credentialFactsCache.clear()
  credentialFactsInflight.clear()
}

/**
 * Read the account-describing credential fields, cached per credential store.
 *
 * The Keychain store already bounds reads and knows when recovery is due.
 * A second cache could mask that recovery or outlive a new ownership refusal.
 * Other stores cache by `refreshKey`; stores without an identity are uncached.
 */
async function readCredentialFacts(s: CredentialStore): Promise<StoredCredentialFacts> {
  const key = s.refreshKey?.startsWith("keychain:") ? undefined : s.refreshKey
  if (key) {
    const cached = credentialFactsCache.get(key)
    if (cached && Date.now() - cached.at < CREDENTIAL_FACTS_TTL_MS) return cached.value
    const inflight = credentialFactsInflight.get(key)
    if (inflight) return inflight
  }

  const generation = credentialFactsGeneration
  const version = key ? credentialFactsVersions.get(key) ?? 0 : 0
  const read = (async (): Promise<StoredCredentialFacts> => {
    let credentials: CredentialsFile | null = null
    try {
      credentials = await s.read()
    } catch {
      return {}
    }
    const oauth = credentials?.claudeAiOauth
    const value: StoredCredentialFacts = {
      refreshTokenExpiresAt: oauth?.refreshTokenExpiresAt,
      subscriptionType: oauth?.subscriptionType,
      rateLimitTier: oauth?.rateLimitTier,
      seatTier: oauth?.seatTier,
    }
    if (key && generation === credentialFactsGeneration && version === (credentialFactsVersions.get(key) ?? 0)) {
      credentialFactsCache.set(key, { value, at: Date.now() })
    }
    return value
  })()

  if (!key) return read
  credentialFactsInflight.set(key, read)
  try {
    return await read
  } finally {
    if (credentialFactsInflight.get(key) === read) credentialFactsInflight.delete(key)
  }
}

/**
 * The plan fields a login persisted, as stored.
 *
 * `claude auth status` reports `subscriptionType` and nothing else, so the
 * tier that separates Max 5x from Max 20x is only ever available here. Both
 * fields are optional on disk — a credential file written before Meridian
 * persisted them has neither — and absent keys are omitted rather than nulled
 * so a caller can spread the result over a live status without erasing it.
 */
export interface StoredPlanFields {
  subscriptionType?: string
  rateLimitTier?: string
  seatTier?: string
}

export async function getStoredPlanFields(
  store?: CredentialStore,
): Promise<StoredPlanFields> {
  const s = store ?? createPlatformCredentialStore()
  const { subscriptionType, rateLimitTier, seatTier } = await readCredentialFacts(s)
  return {
    ...(subscriptionType ? { subscriptionType } : {}),
    ...(rateLimitTier ? { rateLimitTier } : {}),
    ...(seatTier ? { seatTier } : {}),
  }
}

export async function getAuthRenewalStatus(
  store?: CredentialStore,
  warnDays = DEFAULT_RENEWAL_WARN_DAYS,
): Promise<AuthRenewalStatus> {
  const s = store ?? createPlatformCredentialStore()
  // Only the READ is cached. The day count and the flag are recomputed every
  // call so elapsed time and a changed warnDays are always reflected.
  const { refreshTokenExpiresAt } = await readCredentialFacts(s)
  return renewalStatusFor(refreshTokenExpiresAt, warnDays)
}

/** The existing /health rounded-day warning rule, reused for profile expiry. */
export function renewalStatusFor(
  refreshTokenExpiresAt: number | undefined,
  warnDays = DEFAULT_RENEWAL_WARN_DAYS,
  now: number = Date.now(),
): AuthRenewalStatus {
  if (!refreshTokenExpiresAt) return { renewalRequiredSoon: false }

  const msRemaining = refreshTokenExpiresAt - now
  // Ceil, matching the CLI's own `Math.ceil(remaining / 86400000)` so this
  // number reads identically to the "Your login expires in N days" warning
  // Claude Code prints. Flooring here would report one day fewer than the
  // terminal does and make the two impossible to reconcile.
  const daysUntilRenewal = Math.ceil(msRemaining / 86_400_000)
  return {
    refreshTokenExpiresAt,
    daysUntilRenewal,
    renewalRequiredSoon: daysUntilRenewal <= warnDays,
  }
}

// ---------------------------------------------------------------------------
// Background refresh scheduler
// ---------------------------------------------------------------------------

let scheduledRefreshTimer: ReturnType<typeof setTimeout> | null = null
let scheduledRefreshActive = false
// Generation counter — bumped on every start/stop. Each scheduleNext chain
// captures the generation it began with and re-checks it after every await;
// if the global generation has moved on, the chain has been superseded and
// must bail rather than arm a follow-up timer. Without this, a stop()+start()
// that interleaves with an in-flight read leaves the first chain alive,
// arming a timer that overwrites scheduledRefreshTimer (so stop() can't
// clear it) and keeps firing in parallel with the live chain.
let scheduledRefreshGeneration = 0

/**
 * Start a self-rescheduling timer that refreshes the access token shortly
 * before each expiry — regardless of incoming traffic.
 *
 * Idempotent: a second call while one is already running is a no-op. Safe to
 * call from any code path; returns synchronously and schedules in the
 * background.
 *
 * Why traffic-independent matters: without this, an idle proxy never fires
 * either the proactive (`ensureFreshToken`) or reactive (401-retry) refresh
 * path. Anthropic's OAuth refresh tokens appear to be invalidated server-side
 * after sitting unused for an extended period (observed 2026-05-03: two NAS
 * instances idle past expiry both got `400 invalid_grant` on a manual refresh
 * attempt; only fix was OAuth-flow re-login). Running a refresh every ~8h
 * keeps the refresh chain warm.
 *
 * On `refreshOAuthToken()` failure (network, transient API error, refresh
 * token rejected) we retry every `failureRetryMs` — gives operators a window
 * to `claude login` and have the new tokens picked up automatically on the
 * next tick.
 */
export function startBackgroundRefresh(
  store?: CredentialStore,
  bufferMs = 5 * 60 * 1000,
  failureRetryMs = 5 * 60 * 1000,
): void {
  // Refreshing on a timer regardless of traffic is precisely what a read-only
  // instance must never do. Never arming the scheduler — rather than arming it
  // and refusing on each tick — keeps isBackgroundRefreshActive() an honest
  // answer to "is this process refreshing tokens?".
  if (isCredentialsReadOnly()) return
  if (scheduledRefreshActive) return
  scheduledRefreshActive = true
  const gen = ++scheduledRefreshGeneration
  void scheduleNext(store ?? createPlatformCredentialStore(), bufferMs, failureRetryMs, gen)
}

/** Stop the background scheduler. Idempotent. */
export function stopBackgroundRefresh(): void {
  scheduledRefreshActive = false
  scheduledRefreshGeneration++
  if (scheduledRefreshTimer) clearTimeout(scheduledRefreshTimer)
  scheduledRefreshTimer = null
}

async function scheduleNext(
  store: CredentialStore,
  bufferMs: number,
  failureRetryMs: number,
  gen: number,
): Promise<void> {
  if (!scheduledRefreshActive || gen !== scheduledRefreshGeneration) return

  const credentials = await store.read().catch(() => null)
  if (!scheduledRefreshActive || gen !== scheduledRefreshGeneration) return

  const expiresAt = credentials?.claudeAiOauth?.expiresAt

  if (!expiresAt) {
    // Operator hasn't logged in yet (no credentials) or credentials are
    // missing the field. Re-poll periodically — once `claude login` writes
    // the file, the next tick picks it up.
    armTimer(failureRetryMs, store, bufferMs, failureRetryMs, gen)
    return
  }

  const dueIn = expiresAt - Date.now() - bufferMs
  if (dueIn <= 0) {
    // Already due (or past) — fire now, schedule the follow-up based on the
    // new expiresAt (or retry in failureRetryMs if refresh failed).
    const ok = await refreshOAuthToken(store)
    if (!scheduledRefreshActive || gen !== scheduledRefreshGeneration) return
    claudeLog("token_refresh.scheduled", { ok, immediate: true })
    armTimer(ok ? 0 : failureRetryMs, store, bufferMs, failureRetryMs, gen)
    return
  }

  armTimer(dueIn, store, bufferMs, failureRetryMs, gen)
}

/** Largest delay setTimeout accepts before Node clamps it to 1ms (2^31 - 1). */
const MAX_TIMEOUT_MS = 2_147_483_647

function armTimer(
  delayMs: number,
  store: CredentialStore,
  bufferMs: number,
  failureRetryMs: number,
  gen: number,
): void {
  // A token lifetime beyond ~24.8 days produces a delay above the 32-bit
  // signed max. Node then clamps it to 1ms and emits TimeoutOverflowWarning;
  // the 1ms timer fires, scheduleNext recomputes the same huge delay, and it
  // loops forever (#515). Cap the delay — the callback re-runs scheduleNext,
  // which recomputes the remaining time and arms the next (also-capped) timer.
  const safeDelayMs = delayMs > MAX_TIMEOUT_MS ? MAX_TIMEOUT_MS : delayMs
  scheduledRefreshTimer = setTimeout(async () => {
    if (!scheduledRefreshActive || gen !== scheduledRefreshGeneration) return
    // The dueIn re-check inside scheduleNext distinguishes "fire-now" from
    // "reschedule-only" ticks: when the disk-state recompute lands inside the
    // buffer window, scheduleNext fires a refresh and emits the debug-gated
    // `token_refresh.scheduled` telemetry; otherwise it just arms the next
    // timer. Neither path writes to stderr (the unconditional log was removed
    // in #518 to stop polluting embedded TUI hosts).
    void scheduleNext(store, bufferMs, failureRetryMs, gen)
  }, safeDelayMs)
  if (scheduledRefreshTimer && (scheduledRefreshTimer as { unref?: () => void }).unref) {
    (scheduledRefreshTimer as { unref: () => void }).unref()
  }
}

/** For testing only. */
export function isBackgroundRefreshActive(): boolean {
  return scheduledRefreshActive
}

/** Reset in-flight state — for testing only. */
export function resetInflightRefresh(): void {
  resetPlanRecheck()
  resetClaudeRenewals()
}
