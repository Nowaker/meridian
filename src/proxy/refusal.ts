/**
 * What a refusal means for the client that got it: `error.recovery` on every
 * refusal Meridian decides or classifies, and the envelopes that carry it.
 * Policy and wire contract: profiles-routing.spec.md, "Every refusal says how
 * it ends".
 *
 * Leaf module: no I/O, no state, no imports.
 */

/** Advertised in `GET /settings/api/routing` `capabilities`. */
export const REFUSAL_RECOVERY_CAPABILITY = "refusal-recovery-v1"

/**
 * - `retry`: the same request may be sent again, at `retry_at` or now.
 * - `wait`: nothing to do until an account is free.
 * - `person`: it ends only when somebody signs in or changes a setting.
 * - `request`: the request itself cannot succeed; do not repeat it unchanged.
 */
export type RecoveryKind = "retry" | "wait" | "person" | "request"

/** Every reason has exactly one kind, so the two can never disagree. */
const KIND_OF = {
  /** The account that failed is out for a while; the next request goes to another one. */
  account_ruled_out: "retry",
  /** The session's account renews within minutes; moving would load its whole history elsewhere (renewalWait.ts). */
  renewal_near: "retry",
  upstream_error: "retry",
  upstream_timeout: "retry",
  /** Meridian's own load: bookkeeping full, a lock busy, a credential store not readable right now. */
  meridian_busy: "retry",
  /** A strict usage reserve, and no recent reading of what the account has used. */
  usage_unread: "retry",
  /** This turn's bookkeeping lost to another writer; nothing of it was recorded. */
  session_conflict: "retry",
  /** Meridian or the Claude Code process is being restarted. */
  restarting: "retry",
  claude_code_exited: "retry",
  cancelled: "retry",
  unclassified: "retry",

  /** Every account this request may use is spent, held or excluded by the supervisor. */
  no_capacity: "wait",
  /** The one account this request is bound to is spent. */
  account_spent: "wait",
  /** The one account this request is bound to is held back by its usage reserve. */
  account_held: "wait",
  /** The one account this request is bound to cannot take work now. */
  account_unavailable: "wait",
  /** Pushed access has run out or was refused, and whoever pushes it is still doing so. */
  awaiting_push: "wait",
  loaner_tier: "wait",

  signed_out: "person",
  no_account: "person",
  account_excluded: "person",
  /** The account's access, organization or credential does not allow this work. */
  access_refused: "person",
  billing: "person",
  unknown_profile: "person",
  /** Meridian's own API key is missing or wrong. */
  client_unauthorized: "person",
  claude_code_outdated: "person",

  invalid_request: "request",
  stale_history: "request",
  prompt_too_long: "request",
  safeguard_refusal: "request",
  model_unavailable: "request",
  /** A person withheld this model until Claude Code knows it (unknownModels.ts). */
  model_withheld: "request",
  over_budget: "request",
  repeated_stall: "request",
  /** Claude Code ran a tool of its own before this turn failed; the same request would run it again. */
  tool_already_ran: "request",
  /** A signed turn that was already attempted; only a newer human message is accepted. */
  needs_new_message: "request",
  origin_not_allowed: "request",
} as const satisfies Record<string, RecoveryKind>

export type RecoveryReason = keyof typeof KIND_OF

export const RECOVERY_REASONS = Object.keys(KIND_OF) as readonly RecoveryReason[]

export interface RefusalRecovery {
  readonly kind: RecoveryKind
  /** ISO time, from evidence only: null means nothing says when. */
  readonly retry_at: string | null
  readonly reason: RecoveryReason
}

/** `retryAtMs` is epoch ms from a reading, a named reset or the provider's own wait, never one of Meridian's defaults. */
export function recoveryFor(reason: RecoveryReason, retryAtMs: number | null = null): RefusalRecovery {
  const kind = KIND_OF[reason]
  const timed = (kind === "retry" || kind === "wait") && retryAtMs !== null && Number.isFinite(retryAtMs)
  return { kind, retry_at: timed ? new Date(retryAtMs).toISOString() : null, reason }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** The recovery an error envelope already carries, read back on an internal hop. */
export function recoveryOf(payload: unknown): RefusalRecovery | undefined {
  const error = isRecord(payload) ? payload.error : undefined
  const recovery = isRecord(error) ? error.recovery : undefined
  if (!isRecord(recovery) || typeof recovery.reason !== "string" || !Object.hasOwn(KIND_OF, recovery.reason)) return undefined
  const retryAt = typeof recovery.retry_at === "string" ? Date.parse(recovery.retry_at) : Number.NaN
  return recoveryFor(recovery.reason as RecoveryReason, Number.isFinite(retryAt) ? retryAt : null)
}

/** `payload` with its error's recovery replaced; a payload without an error object is returned as it is. */
export function withRecovery(payload: unknown, recovery: RefusalRecovery): unknown {
  return isRecord(payload) && isRecord(payload.error)
    ? { ...payload, error: { ...payload.error, recovery } }
    : payload
}

/** An error as Meridian states it. `recovery` is required, so no refusal is built without one. */
export interface RefusalError {
  readonly type: string
  readonly message: string
  readonly recovery: RefusalRecovery
  readonly [field: string]: unknown
}

/** Which error envelope a public route speaks. */
export type ErrorShape = "anthropic" | "openai"

export function errorEnvelope(shape: ErrorShape, error: RefusalError): Record<string, unknown> {
  return shape === "anthropic" ? { type: "error", error } : { error: { code: null, ...error } }
}

/** One Anthropic SSE error frame, blank line included. */
export function errorFrame(error: RefusalError): string {
  return errorFrameOf(errorEnvelope("anthropic", error))
}

/** The same frame for an envelope an inner attempt already built. */
export function errorFrameOf(payload: unknown): string {
  return `event: error\ndata: ${JSON.stringify(payload)}\n\n`
}
