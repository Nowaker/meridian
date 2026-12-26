import { describe, expect, it } from "bun:test"
import {
  evaluateRoutingProfileAccess,
  noEligibleProfilesResponse,
  profileExcludedResponse,
  replacementForExcludedActive,
} from "../proxy/routingExclusionRuntime"

const ORIGIN = { machine: "mini", instance: null, port: 3456 }

const profiles = [
  { id: "primary", env: {} },
  { id: "reserved", env: {} },
]

const renamedProfiles = [
  { id: "employer", aliases: ["work"], env: {} },
  { id: "personal", env: {} },
]

describe("routing exclusion runtime", () => {
  it("returns only work-eligible profiles and an eligible default", () => {
    const result = evaluateRoutingProfileAccess({
      profiles,
      defaultProfile: "reserved",
      purpose: "work",
      excludedProfileIds: ["reserved"],
    })

    expect(result.access.kind).toBe("allowed")
    expect(result.profiles.map(profile => profile.id)).toEqual(["primary"])
    expect(result.defaultProfile).toBeUndefined()
  })

  it("keeps excluded profiles available to the warm purpose", () => {
    const result = evaluateRoutingProfileAccess({
      profiles,
      defaultProfile: "reserved",
      purpose: "warm",
      explicitProfileId: "reserved",
      excludedProfileIds: ["reserved"],
    })

    expect(result.profiles.map(profile => profile.id)).toEqual(["primary", "reserved"])
    expect(result.defaultProfile).toBe("reserved")
  })

  it("moves an excluded active profile to the first eligible profile", () => {
    expect(replacementForExcludedActive({
      profiles,
      activeProfile: "reserved",
      excludedProfileIds: ["reserved"],
    })).toEqual({ change: true, profileId: "primary" })
  })

  it("canonicalizes alias exclusions before filtering automatic work", () => {
    const result = evaluateRoutingProfileAccess({
      profiles: renamedProfiles,
      defaultProfile: "employer",
      purpose: "work",
      excludedProfileIds: ["work"],
    })

    expect(result.profiles.map(profile => profile.id)).toEqual(["personal"])
    expect(result.excludedProfileIds).toEqual(["employer"])
  })

  it("rejects an excluded canonical profile requested through an alias", () => {
    const result = evaluateRoutingProfileAccess({
      profiles: renamedProfiles,
      purpose: "work",
      explicitProfileId: "work",
      excludedProfileIds: ["employer"],
    })

    expect(result.access).toEqual({ kind: "explicit_excluded", profileId: "employer" })
  })

  it("preserves an eligible default expressed through an alias", () => {
    const result = evaluateRoutingProfileAccess({
      profiles: renamedProfiles,
      defaultProfile: "work",
      purpose: "work",
      excludedProfileIds: [],
    })

    expect(result.defaultProfile).toBe("employer")
  })

  it("moves an active canonical profile excluded through an alias", () => {
    expect(replacementForExcludedActive({
      profiles: renamedProfiles,
      activeProfile: "employer",
      excludedProfileIds: ["work"],
    })).toEqual({ change: true, profileId: "personal" })
  })

  describe("with a priority order", () => {
    const pool = [{ id: "a", env: {} }, { id: "b", env: {} }, { id: "c", env: {} }]
    const replace = (profileOrder: string[] | undefined, excludedProfileIds: string[], activeProfile = "a") =>
      replacementForExcludedActive({ profiles: pool, activeProfile, excludedProfileIds, ...(profileOrder ? { profileOrder } : {}) })

    it("moves an excluded active profile to the first eligible one in that order", () => {
      expect(replace(["c", "b", "a"], ["a"])).toEqual({ change: true, profileId: "c" })
      expect(replace(["c", "b", "a"], ["a", "c"])).toEqual({ change: true, profileId: "b" })
    })

    it("skips ids that no longer exist and falls back to config order for unlisted ones", () => {
      expect(replace(["gone", "a"], ["a"])).toEqual({ change: true, profileId: "b" })
    })

    it("leaves an active profile that is not excluded where it is", () => {
      expect(replace(["c", "b", "a"], ["b"])).toEqual({ change: false })
    })

    it("names no profile when all are excluded", () => {
      expect(replace(["c", "b", "a"], ["a", "b", "c"])).toEqual({ change: true, profileId: undefined })
    })
  })

  it("returns stable error envelopes", async () => {
    const excluded = profileExcludedResponse("reserved", ORIGIN)
    const empty = noEligibleProfilesResponse(ORIGIN)
    expect(excluded.status).toBe(409)
    expect(await excluded.json()).toEqual({
      type: "error",
      error: {
        type: "profile_excluded",
        message: "Profile \"reserved\" is excluded from work routing (decided by Meridian on mini, port 3456)",
        recovery: { kind: "person", retry_at: null, reason: "account_excluded" },
        decided_by: ORIGIN,
      },
    })
    expect(empty.status).toBe(503)
  })
})
