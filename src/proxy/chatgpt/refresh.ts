/**
 * Exchanging a ChatGPT refresh token, as the only process allowed to.
 *
 * A refresh token is spent by being used, and its replacement exists nowhere
 * but in the response. So the failure this module is built around is not a
 * failed refresh - it is a SUCCESSFUL one whose replacement was never written
 * down. That account is then unreachable by any amount of retrying, and only
 * an interactive login brings it back.
 *
 * Three rules follow, and every branch below is one of them:
 *
 *   PROVE YOU CAN WRITE BEFORE YOU SPEND. The intent to exchange is committed
 *   to disk first. A process that cannot record the result never dispatches.
 *
 *   COMMIT BEFORE YOU RETURN. A caller can only obtain the new access token
 *   from a write that already reached disk, so there is no window in which the
 *   rotated token lives only in memory.
 *
 *   NEVER RETRY WHAT MIGHT HAVE BEEN SPENT. If a dispatched exchange's outcome
 *   cannot be established, the stamp survives and every later attempt reports
 *   the account as needing a human. Retrying is what converts "we may have
 *   lost the replacement" into a reused token and a dead account.
 *
 * The stamp is cleared only by the commit that records a result, or when the
 * failure proves the request never left this machine: the address could not be
 * looked up, or the connection was refused. Nothing else proves that, a
 * timeout and a reset least of all.
 *
 * Each exchange opens its own connection. Renewals in a row are a minute
 * apart, and a grant sent down the last one's connection just as the provider
 * closes it is lost with no answer.
 *
 * Every exchange the provider saw also goes into the seat's renewal history
 * (`ChatGptAccount.renewals`): a renewal in the same commit as its tokens, a
 * refusal or an unverifiable result beside the stamp it leaves. An attempt
 * that never reached the provider - an interrupted one, one without write
 * authority - is not a renewal and records nothing.
 */

import { decodeCodexToken } from "../codex/token"
import { WriterLeaseRequiredError, type ChatGptAccount, type ChatGptCredentialStore, type ChatGptRenewal } from "./credentials"
import { WriterLeaseLostError } from "./lease"

/** A seat's record in authLifecycle.ts, kept apart from Claude's, which are keyed by credential path. */
export function chatGptAuthLifecycleKey(accountUserId: string): string {
  return `chatgpt:${accountUserId}`
}

export const CHATGPT_TOKEN_URL = "https://auth.openai.com/oauth/token"
/** The Codex CLI's OAuth client. Logins and refreshes must use the same one. */
export const CHATGPT_OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann"
/** An exchange that has not answered by now is abandoned, so a stamp older than this belongs to no exchange still out. */
export const EXCHANGE_TIMEOUT_MS = 15_000

/** Renewals kept per seat: two months of renewing daily. */
export const MAX_SEAT_RENEWALS = 64

/** The seat's history with one more renewal, trimmed to the newest `MAX_SEAT_RENEWALS`. */
function withRenewal(account: ChatGptAccount, renewal: ChatGptRenewal): ChatGptAccount {
  return { ...account, renewals: [...(account.renewals ?? []), renewal].slice(-MAX_SEAT_RENEWALS) }
}

export type RequiresReauthReason =
  /** The provider processed the grant and refused it. */
  | "rejected"
  /** An earlier exchange was dispatched and its result never recorded. */
  | "interrupted"
  /** This exchange was dispatched and its result could not be established. */
  | "unverifiable"

export type UnavailableReason =
  | "unknown-account"
  | "no-write-authority"
  /** The exchange provably never left this machine, so the token is intact and a later attempt may send it. */
  | "provider-unreachable"

export type RefreshOutcome =
  | { status: "refreshed"; accountUserId: string; accessToken: string; expiresAt: number }
  | {
    status: "requires-reauth"
    accountUserId: string
    reason: RequiresReauthReason
    /** Which refusal, or which failed status, in this module's words. Absent when the provider named neither. */
    cause?: string
  }
  | { status: "unavailable"; accountUserId: string; reason: UnavailableReason; cause?: string }

/**
 * The refusals the Codex CLI itself tells apart, keyed by the provider's code.
 * Only the value is ever emitted, so a cause cannot carry the provider's text.
 */
const REFUSAL_CAUSES = new Map([
  ["refresh_token_expired", "refresh token expired"],
  ["refresh_token_reused", "refresh token already used"],
  ["refresh_token_invalidated", "refresh token revoked"],
])

/** The cause a refusal names, read where the Codex CLI reads it: `error.code`, an `error` string, or a top-level `code`. */
function refusalCause(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined
  const { error, code } = body as Record<string, unknown>
  const nested = typeof error === "object" && error !== null ? (error as Record<string, unknown>).code : undefined
  const named = typeof error === "string" ? error : typeof nested === "string" ? nested : code
  return typeof named === "string" ? REFUSAL_CAUSES.get(named.toLowerCase()) : undefined
}

/** Errors met before a connection exists, so nothing can have been sent over it. */
const UNSENT_CAUSES = new Map([
  ["ENOTFOUND", "address not found"],
  ["EAI_AGAIN", "address lookup failed"],
  ["ECONNREFUSED", "connection refused"],
])
const LOST_CONNECTION = new Set(["ECONNRESET", "EPIPE", "UND_ERR_SOCKET"])

/** The system's or runtime's short name for an error: on the error itself in Bun, on its cause in Node. */
function errorCode(error: unknown): string | undefined {
  for (let at: unknown = error; at instanceof Error; at = at.cause) {
    const { code } = at as { code?: unknown }
    if (typeof code === "string" && /^\w{1,40}$/.test(code)) return code
  }
  return undefined
}

/** Why an exchange got no answer, in this module's words and never the error's own message. */
function exchangeFailure(error: unknown): { cause: string; unsent: boolean } {
  if (error instanceof Error && error.name === "TimeoutError") return { cause: "timed out", unsent: false }
  const code = errorCode(error)
  if (code === undefined) return { cause: "request failed", unsent: false }
  const unsent = UNSENT_CAUSES.get(code)
  if (unsent) return { cause: unsent, unsent: true }
  if (LOST_CONNECTION.has(code)) return { cause: "connection lost", unsent: false }
  if (/CERT|SSL|TLS|EPROTO/.test(code)) return { cause: `TLS failed (${code})`, unsent: false }
  return { cause: `request failed (${code})`, unsent: false }
}

/** Narrower than `typeof fetch` so a test double is an ordinary function. */
export type TokenExchangeFetch = (url: string, init: RequestInit) => Promise<Response>

export interface ChatGptRefresherOptions {
  /** Carries the writer lease. A store without one refuses every write, which is what stops the dispatch. */
  store: ChatGptCredentialStore
  fetchImpl?: TokenExchangeFetch
  now?: () => number
}

export interface ChatGptRefresher {
  refreshAccount(accountUserId: string): Promise<RefreshOutcome>
  /**
   * Resolves once every exchange already dispatched has recorded its result.
   * Shutdown waits for it before giving up the lease: an exchange cut off
   * after spending its refresh token leaves the seat needing a sign-in.
   */
  settle(): Promise<void>
  /** Whether an exchange for this seat is out right now, from this process. */
  exchanging(accountUserId: string): boolean
}

interface TokenExchangeResult {
  accessToken: string
  refreshToken: string | null
  expiresIn: number
}

function parseTokenResponse(value: unknown): TokenExchangeResult | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null
  const body = value as Record<string, unknown>
  const accessToken = body.access_token
  const expiresIn = body.expires_in
  if (typeof accessToken !== "string" || accessToken.length === 0) return null
  if (typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0) return null
  const rotated = body.refresh_token
  return {
    accessToken,
    // Absent means the provider kept the existing token alive, matching the
    // reference implementation's `json.refresh_token ?? refreshToken`.
    refreshToken: typeof rotated === "string" && rotated.length > 0 ? rotated : null,
    expiresIn,
  }
}

async function discardBody(response: Response): Promise<void> {
  // Drained so the connection can be reused, and deliberately not read into
  // any message: an OAuth error body quotes the token back at us.
  try {
    await response.text()
  } catch (error) {
    console.error("[chatgpt] draining a token-endpoint response failed:", (error as Error).message)
  }
}

const UNREADABLE = "unreadable answer"

/** The answer's JSON, or why there is none: the connection can still fail after the headers. */
async function readJson(response: Response): Promise<{ body?: unknown; failure?: string }> {
  try {
    return { body: await response.json() }
  } catch (error) {
    return { failure: error instanceof SyntaxError ? UNREADABLE : exchangeFailure(error).cause }
  }
}

export function createChatGptRefresher(options: ChatGptRefresherOptions): ChatGptRefresher {
  const { store } = options
  const exchangeFetch: TokenExchangeFetch = options.fetchImpl ?? ((url, init) => fetch(url, init))
  const now = options.now ?? Date.now
  const inflight = new Map<string, Promise<RefreshOutcome>>()

  const reportUnrefreshable = (
    accountUserId: string,
    reason: RequiresReauthReason,
    cause?: string,
  ): RefreshOutcome => {
    // Said out loud on purpose. An account that can no longer be refreshed is
    // a thing only a person can fix, and an instance that keeps it to itself
    // goes on serving until the access token expires and then falls over. The
    // reason is this module's own vocabulary, never the provider's wording.
    const detail = cause ? `${reason}: ${cause}` : reason
    console.error(`[chatgpt] account ${accountUserId} needs an interactive login (${detail})`)
    if (reason !== "interrupted") {
      recordRenewal(accountUserId, { at: now(), outcome: reason === "rejected" ? "refused" : "unverified", ...(cause ? { cause } : {}) })
    }
    return { status: "requires-reauth", accountUserId, reason, ...(cause ? { cause } : {}) }
  }

  // Kept beside the stamp the failed exchange leaves, which this commit
  // carries over unchanged. The history is a record, not a credential, so
  // failing to write it costs the entry and nothing else.
  const recordRenewal = (accountUserId: string, renewal: ChatGptRenewal): void => {
    try {
      store.commitAccount(accountUserId, current => {
        if (!current) throw new Error(`[chatgpt] account ${accountUserId} disappeared mid-exchange`)
        return withRenewal(current, renewal)
      })
    } catch (error) {
      console.error(`[chatgpt] recording account ${accountUserId}'s renewal failed: ${(error as Error).message}`)
    }
  }

  const stampExchange = (accountUserId: string, startedAt: number | null): boolean => {
    try {
      store.commitAccount(accountUserId, current => {
        if (!current) throw new Error(`[chatgpt] account ${accountUserId} disappeared mid-exchange`)
        return { ...current, exchangeStartedAt: startedAt }
      })
      return true
    } catch (error) {
      if (error instanceof WriterLeaseRequiredError || error instanceof WriterLeaseLostError) return false
      throw error
    }
  }

  const exchangeOnce = async (accountUserId: string): Promise<RefreshOutcome> => {
    const account = store.readAccount(accountUserId)
    if (!account) return { status: "unavailable", accountUserId, reason: "unknown-account" }
    if (account.exchangeStartedAt !== null) return reportUnrefreshable(accountUserId, "interrupted")

    // Write authority is proven before the token leaves this process. Spending
    // one and only then discovering the replacement cannot be recorded loses
    // the account just as completely as deleting the file would.
    if (!stampExchange(accountUserId, now())) {
      return { status: "unavailable", accountUserId, reason: "no-write-authority" }
    }

    let response: Response
    try {
      response = await exchangeFetch(CHATGPT_TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Connection: "close" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: account.refreshToken,
          client_id: CHATGPT_OAUTH_CLIENT_ID,
        }).toString(),
        // A refresh token must never be replayed to a redirect target.
        redirect: "error",
        signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
      })
    } catch (error) {
      const { cause, unsent } = exchangeFailure(error)
      // A stamp that cannot be taken back stays, and with it the seat's sign-in.
      if (!unsent || !stampExchange(accountUserId, null)) return reportUnrefreshable(accountUserId, "unverifiable", cause)
      console.error(`[chatgpt] account ${accountUserId} not renewed (${cause}); nothing was sent, so it can be tried again`)
      return { status: "unavailable", accountUserId, reason: "provider-unreachable", cause }
    }

    if (response.status === 429 || response.status >= 500) {
      // A gateway/status failure does not prove the grant was unconsumed.
      // Keep durable intent so neither this process nor its successor replays it.
      await discardBody(response)
      return reportUnrefreshable(accountUserId, "unverifiable", `HTTP ${response.status}`)
    }

    if (!response.ok) {
      return reportUnrefreshable(accountUserId, "rejected", refusalCause((await readJson(response)).body) ?? `HTTP ${response.status}`)
    }

    const { body, failure } = await readJson(response)
    const parsed = parseTokenResponse(body)
    if (!parsed) return reportUnrefreshable(accountUserId, "unverifiable", failure ?? UNREADABLE)

    const accessToken = parsed.accessToken
    const expiresAt = now() + parsed.expiresIn * 1000
    let superseded = false
    const committed = store.commitAccount(accountUserId, current => {
      if (!current) throw new Error(`[chatgpt] account ${accountUserId} disappeared mid-exchange`)
      // A sign-in finished while this exchange was out and replaced the chain
      // it spent from. That login is the newer one, so this result is dropped
      // rather than written over it.
      if (current.refreshToken !== account.refreshToken) {
        superseded = true
        return current
      }
      const issuedAt = decodeCodexToken(accessToken)?.issuedAt ?? null
      return {
        ...withRenewal(current, {
          at: now(),
          outcome: parsed.refreshToken ? "rotated" : "kept",
          ...(issuedAt !== null ? { issuedAt } : {}),
          expiresAt,
        }),
        refreshToken: parsed.refreshToken ?? current.refreshToken,
        accessToken,
        expiresAt,
        tokenRotatedAt: parsed.refreshToken ? now() : current.tokenRotatedAt,
        exchangeStartedAt: null,
      }
    })
    if (superseded) {
      console.log(`[chatgpt] account ${accountUserId} was signed in again while it was being renewed; keeping the new sign-in`)
      return committed.accessToken && committed.expiresAt !== null
        ? { status: "refreshed", accountUserId, accessToken: committed.accessToken, expiresAt: committed.expiresAt }
        : { status: "unavailable", accountUserId, reason: "unknown-account" }
    }
    // One line per renewal, so the operator can see a refresh happen. The
    // seat id is an identity, not a credential.
    console.log(`[chatgpt] account ${accountUserId} refreshed${parsed.refreshToken ? " (refresh token rotated)" : ""}; access token valid until ${new Date(expiresAt).toISOString()}`)
    return { status: "refreshed", accountUserId, accessToken, expiresAt }
  }

  return {
    refreshAccount(accountUserId) {
      // Two callers noticing one expiry must produce ONE exchange. This is the
      // same shape as tokenRefresh.ts's in-process map, and it is only sound
      // here because the store underneath it holds a cross-process lease -
      // that map alone protects nothing against a second process.
      const existing = inflight.get(accountUserId)
      if (existing) return existing
      const attempt = exchangeOnce(accountUserId).finally(() => { inflight.delete(accountUserId) })
      inflight.set(accountUserId, attempt)
      return attempt
    },

    async settle() {
      while (inflight.size > 0) await Promise.allSettled([...inflight.values()])
    },

    exchanging(accountUserId) {
      return inflight.has(accountUserId)
    },
  }
}
