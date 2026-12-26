import type { ProfileConfig } from "./profiles"
import { findProfileByIdOrAlias } from "./profiles"
import { resolvePriorityOrder } from "./routing"
import { filterEligibleProfileIds, resolveRoutingAccess, type RoutingAccess, type RoutingPurpose } from "./routingExclusions"
import { errorEnvelope, recoveryFor, type RecoveryReason } from "./refusal"
import { decidedByNote, type RefusalOrigin } from "./refusalOrigin"

export interface RoutingProfileAccess {
  readonly access: RoutingAccess
  readonly profiles: readonly ProfileConfig[]
  readonly excludedProfileIds: readonly string[]
  readonly defaultProfile: string | undefined
}

function canonicalProfileId(profiles: readonly ProfileConfig[], profileId: string): string {
  return findProfileByIdOrAlias(profiles, profileId)?.id ?? profileId
}

export function canonicalRoutingExcludedProfileIds(
  profiles: readonly ProfileConfig[],
  excludedProfileIds: readonly string[],
): string[] {
  return [...new Set(excludedProfileIds.map(profileId => canonicalProfileId(profiles, profileId)))]
}

export function evaluateRoutingProfileAccess(input: {
  readonly profiles: readonly ProfileConfig[]
  readonly defaultProfile?: string
  readonly purpose: RoutingPurpose
  readonly explicitProfileId?: string
  /** The user's own exclusions: refused even when pinned. */
  readonly excludedProfileIds: readonly string[]
  /** The supervisor's exclusions: out of unpinned work, served when pinned. */
  readonly managedExcludedProfileIds?: readonly string[]
  readonly heldProfileIds?: readonly string[]
}): RoutingProfileAccess {
  const heldProfileIds = canonicalRoutingExcludedProfileIds(input.profiles, input.heldProfileIds ?? [])
  const managedExcludedProfileIds = canonicalRoutingExcludedProfileIds(input.profiles, input.managedExcludedProfileIds ?? [])
  // What unpinned routing (the priority pool) must pass by: the excluded
  // profiles, managed or not, and the held ones alike.
  const excludedProfileIds = canonicalRoutingExcludedProfileIds(
    input.profiles,
    [...input.excludedProfileIds, ...managedExcludedProfileIds, ...heldProfileIds],
  )
  const explicitProfileId = input.explicitProfileId
    ? canonicalProfileId(input.profiles, input.explicitProfileId)
    : undefined
  const defaultProfile = input.defaultProfile
    ? canonicalProfileId(input.profiles, input.defaultProfile)
    : undefined
  const availableProfileIds = input.profiles.length > 0 ? input.profiles.map(profile => profile.id) : ["default"]
  const access = resolveRoutingAccess({
    purpose: input.purpose,
    availableProfileIds,
    excludedProfileIds: canonicalRoutingExcludedProfileIds(input.profiles, input.excludedProfileIds),
    managedExcludedProfileIds,
    heldProfileIds,
    ...(explicitProfileId ? { explicitProfileId } : {}),
  })
  if (access.kind !== "allowed") {
    return { access, profiles: [], excludedProfileIds, defaultProfile: undefined }
  }
  const eligible = new Set(access.eligibleProfileIds)
  const profiles = input.profiles.filter(profile => eligible.has(profile.id))
  return {
    access,
    profiles,
    excludedProfileIds,
    defaultProfile: profiles.some(profile => profile.id === defaultProfile)
      ? defaultProfile
      : undefined,
  }
}

/** Where the active pointer goes when it rests on an excluded profile: the first eligible one in the priority order. */
export function replacementForExcludedActive(input: {
  readonly profiles: readonly ProfileConfig[]
  readonly defaultProfile?: string
  readonly activeProfile?: string
  /** The priority order (`profileOrder`); without one, config order decides. */
  readonly profileOrder?: readonly string[]
  readonly excludedProfileIds: readonly string[]
}): { readonly change: false } | { readonly change: true; readonly profileId: string | undefined } {
  const excludedProfileIds = canonicalRoutingExcludedProfileIds(input.profiles, input.excludedProfileIds)
  const selectedProfile = input.activeProfile ?? input.defaultProfile ?? input.profiles[0]?.id
  const activeProfile = selectedProfile ? canonicalProfileId(input.profiles, selectedProfile) : undefined
  if (!activeProfile || !excludedProfileIds.includes(activeProfile)) return { change: false }
  const eligibleProfileIds = filterEligibleProfileIds(
    resolvePriorityOrder(input.profiles.map(profile => profile.id), input.profileOrder).order,
    excludedProfileIds,
  )
  return { change: true, profileId: eligibleProfileIds[0] }
}

/** A refusal body: its message ends by naming the Meridian that decided it, and `decided_by` carries the same. */
function refusalResponse(status: number, type: string, message: string, reason: RecoveryReason, origin: RefusalOrigin, extra?: Record<string, unknown>): Response {
  return new Response(JSON.stringify({
    ...errorEnvelope("anthropic", { type, message: `${message} ${decidedByNote(origin)}`, decided_by: origin, recovery: recoveryFor(reason) }),
    ...extra,
  }), { status, headers: { "Content-Type": "application/json" } })
}

/** `extra` adds fields beside the error, such as the activation route's `refusal`. */
export function profileExcludedResponse(profileId: string, origin: RefusalOrigin, extra?: Record<string, unknown>): Response {
  return refusalResponse(409, "profile_excluded", `Profile "${profileId}" is excluded from work routing`, "account_excluded", origin, extra)
}

export function profileHeldResponse(profileId: string, origin: RefusalOrigin, extra?: Record<string, unknown>): Response {
  return refusalResponse(409, "profile_held",
    `Profile "${profileId}" is held out of rotation; only requests pinned to it reach it`, "account_excluded", origin, extra)
}

export function profileNoCvpResponse(profileId: string, model: string, origin: RefusalOrigin): Response {
  return refusalResponse(403, "profile_no_cvp", `Profile "${profileId}" holds no CVP access on ${model}`, "access_refused", origin)
}

export function profileHasCvpResponse(profileId: string, origin: RefusalOrigin): Response {
  return refusalResponse(403, "profile_has_cvp",
    `Profile "${profileId}" holds CVP access, which restricted work never reaches`, "access_refused", origin)
}

export function noEligibleProfilesResponse(origin: RefusalOrigin): Response {
  return refusalResponse(503, "no_eligible_profiles", "No profiles are eligible for work routing", "account_excluded", origin)
}
