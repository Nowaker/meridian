/**
 * A profile the user made active although a supervisor keeps it out of work,
 * and the words a refused activation is explained in. A Claude profile and a
 * ChatGPT seat are forced on the same terms; each pool keeps its own force,
 * because each has its own active pointer.
 *
 * Leaf module: no imports. The rules are in profiles-routing.spec.md
 * ("Forcing a forbidden profile").
 */

/** How long a force holds when nobody releases it: one five-hour window. */
export const FORCED_PROFILE_HOLD_MS = 5 * 60 * 60 * 1000

/** How long a force on an account that already had no allowance left holds, unless it recovers first. */
export const DRAINED_FORCE_HOLD_MS = 15 * 60 * 1000

/** The longest supervisor reason kept, so a runaway writer cannot bloat settings. */
const MANAGED_REASON_MAX_LENGTH = 300

export interface ForcedProfile {
  readonly profile: string
  /** A ChatGPT seat's seat id (accountUserId); absent for a Claude profile. */
  readonly seat?: string
  readonly forcedAt: number
  readonly until: number
  /** The account had no allowance left when it was forced, so this force holds only `DRAINED_FORCE_HOLD_MS`. */
  readonly drained?: true
}

export function forcedProfileFor(profile: string, now: number, options: { readonly seat?: string; readonly drained?: boolean } = {}): ForcedProfile {
  const { seat, drained } = options
  return {
    profile, ...(seat === undefined ? {} : { seat }), forcedAt: now,
    until: now + (drained ? DRAINED_FORCE_HOLD_MS : FORCED_PROFILE_HOLD_MS), ...(drained ? { drained: true as const } : {}),
  }
}

/**
 * What a live force becomes once its account's allowance is read again: null
 * when the account ran out under it, the full hold when an account forced
 * while drained has allowance again, else the same record.
 */
export function settledForce(forced: ForcedProfile, drainedNow: boolean): ForcedProfile | null {
  if (!forced.drained) return drainedNow ? null : forced
  if (drainedNow) return forced
  const { drained: _drained, ...rest } = forced
  return { ...rest, until: forced.forcedAt + FORCED_PROFILE_HOLD_MS }
}

/** The saved force while it holds; null when there is none, it expired, or it is malformed. */
export function liveForcedProfile(value: unknown, now: number): ForcedProfile | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const { profile, seat, forcedAt, until, drained } = value as Record<string, unknown>
  if (typeof profile !== "string" || profile === "") return null
  if (typeof forcedAt !== "number" || typeof until !== "number" || !Number.isFinite(until)) return null
  if (now >= until) return null
  return { profile, ...(typeof seat === "string" && seat !== "" ? { seat } : {}), forcedAt, until, ...(drained === true ? { drained } : {}) }
}

/** A supervisor's list, less the profiles the user forced (a Claude profile, a ChatGPT seat by id or seat id). */
export function withoutForcedProfile(ids: readonly string[], forced: string | readonly string[] | null): string[] {
  const lifted = forced === null ? [] : typeof forced === "string" ? [forced] : forced
  return lifted.length === 0 ? [...ids] : ids.filter(id => !lifted.includes(id))
}

/** `routingManagedReasons`: per profile id, why the supervisor keeps it out. */
export function parseRoutingManagedReasons(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {}
  const reasons: Record<string, string> = {}
  for (const [id, reason] of Object.entries(value as Record<string, unknown>)) {
    if (typeof reason !== "string") continue
    const text = reason.trim().slice(0, MANAGED_REASON_MAX_LENGTH)
    if (text) reasons[id] = text
  }
  return reasons
}

export type ActivationRefusalKind =
  | "managed_excluded"
  | "excluded"
  | "held"
  | "usage_reserve"
  | "needs_login"
  | "following"
  | "forced_elsewhere"

/** What a page shows when `POST /profiles/active` will not switch. */
export interface ActivationRefusal {
  readonly kind: ActivationRefusalKind
  readonly profile: string
  /** Who keeps the profile out, in words. */
  readonly by: string
  /** Why, in words. */
  readonly reason: string
  /** Whether "Allow forcing a forbidden profile" can override this refusal. */
  readonly forceable: boolean
  /** Whether a request with `force: true` alone can override this refusal. */
  readonly forceAllowed: boolean
  /** What forcing would take, or why it cannot. */
  readonly forceNote: string
  /** The live force, even when it is not what blocked the switch. */
  readonly forced?: ForcedProfile
  readonly releaseAndForce?: true
}

const FORCEABLE: ReadonlySet<ActivationRefusalKind> = new Set(["managed_excluded", "held", "usage_reserve"])

const SETTING = "Settings, Routing, \u201cAllow forcing a forbidden profile\u201d"

export function describeActivationRefusal(input: {
  readonly kind: ActivationRefusalKind
  readonly profile: string
  /** The supervisor's own words (`routingManagedReasons`). */
  readonly supervisorReason?: string
  /** The message the route has always answered with. */
  readonly detail?: string
  readonly allowForcing: boolean
  readonly forced?: ForcedProfile
  readonly targetBlocker?: ActivationRefusal
  /** The account has no allowance left, for anyone. */
  readonly drained?: boolean
}): ActivationRefusal {
  const { kind, profile } = input
  const forceable = FORCEABLE.has(kind)
  const forceAllowed = forceable && input.allowForcing
  const base = { kind, profile, forceable, forceAllowed }
  const hold = input.drained
    ? `for ${DRAINED_FORCE_HOLD_MS / 60_000} minutes, because it has no allowance left; if it has some again by then, the force stays for its full ${FORCED_PROFILE_HOLD_MS / 3_600_000} hours`
    : `for up to ${FORCED_PROFILE_HOLD_MS / 3_600_000} hours, or until it runs out of allowance`
  const reach = "Only the unrestricted providers use it; ordinary work still keeps off it."
  let by: string
  let reason: string
  switch (kind) {
    case "managed_excluded":
      by = "the routing supervisor (its managed exclusion list, routingManagedExcludedProfiles), such as Vibeterm\u2019s fleet policy"
      reason = input.supervisorReason ?? "The supervisor did not say why; it wrote no reason for this profile."
      break
    case "excluded":
      by = "you: Meridian\u2019s own exclusion list (routingExcludedProfiles)"
      reason = `"${profile}" is on the exclusion list you keep in Meridian, so no work goes to it.`
      break
    case "held":
      by = "the routing supervisor (its held list, routingHeldProfiles)"
      reason = input.supervisorReason ?? `"${profile}" is held out of rotation for a measured run; only requests pinned to it reach it.`
      break
    case "usage_reserve":
      by = "the routing supervisor\u2019s usage reserve for this profile (usageReserves)"
      reason = input.detail ?? `"${profile}" is at the share of its usage the reserve keeps back.`
      break
    case "needs_login":
      by = "Anthropic: the account is not signed in"
      reason = input.detail ?? `"${profile}" needs a login before it can be activated.`
      break
    case "following":
      by = "the Meridian this one follows (MERIDIAN_FOLLOW_ACTIVE)"
      reason = input.detail ?? "This instance takes its active profile from another Meridian."
      break
    case "forced_elsewhere": {
      const { forced, targetBlocker } = input
      by = "you: another profile is forced active"
      const sourceReason = forced ? `"${forced.profile}" is forced active.` : "Another profile is forced active."
      if (forced && input.allowForcing && targetBlocker?.forceAllowed) {
        return {
          ...base, forced, releaseAndForce: true,
          by: `${by}; ${targetBlocker.by}`,
          reason: `${sourceReason} "${profile}" is also blocked: ${targetBlocker.reason}`,
          forceNote: `Confirming releases the force on "${forced.profile}" and forces "${profile}" active ${hold}. ${reach} If the switch fails, the current force stays in place.`,
        }
      }
      reason = `${sourceReason} Release that force to switch.`
      break
    }
  }
  const forceNote = forceAllowed
    ? `Activate anyway makes "${profile}" the active profile ${hold}. You can release it earlier. ${reach}`
    : forceable
      ? `Forcing is off. Turn on ${SETTING} to activate it anyway.`
      : kind === "excluded"
        ? "Your own exclusion is never forced past: remove the profile from the exclusion list instead."
        : kind === "forced_elsewhere"
          ? "Release and switch ends the force and activates this profile, if nothing else keeps it out."
          : "This cannot be forced."
  return { ...base, by, reason, forceNote, ...(input.forced ? { forced: input.forced } : {}) }
}
