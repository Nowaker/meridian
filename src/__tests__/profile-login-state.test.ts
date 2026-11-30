import { describe, expect, it } from "bun:test"
import { applyLogin, applyObservation, applyRefreshRejected, applyRefreshSucceeded, authLifecycleLoggedOut } from "../proxy/authLifecycle"
import { authCheckUncertain, legacyLoggedIn, profileLoginState, storedLoginLoggedOut } from "../proxy/profileLoginState"

const START = 1_790_000_000_000
const HOUR = 3_600_000

describe("one profile login state across surfaces", () => {
  it("counts a refused renewal as logged out only once the access token it left has run out", () => {
    const rejected = applyRefreshRejected(undefined, { at: START }).record

    const serving = authLifecycleLoggedOut(rejected, START + HOUR, START + 1)
    const lapsed = authLifecycleLoggedOut(rejected, START + HOUR, START + HOUR + 1)

    expect(profileLoginState({ loggedIn: true, presence: "present", loggedOut: serving })).toBe("authenticated")
    expect(profileLoginState({ loggedIn: true, presence: "present", loggedOut: lapsed })).toBe("needs_login")
  })

  it("counts a cleared credential as logged out whatever its stored access expiry says", () => {
    const cleared = applyObservation(undefined, { at: START, presence: "absent" }).record
    expect(profileLoginState({ loggedIn: true, presence: "absent", loggedOut: authLifecycleLoggedOut(cleared, START + HOUR, START) }))
      .toBe("needs_login")
  })

  it("keeps a transiently unreadable store distinct from absent credentials", () => {
    expect(profileLoginState({ loggedIn: true, presence: "unknown" })).toBe("authenticated")
    expect(profileLoginState({ presence: "unknown" })).toBe("unverified")
    expect(profileLoginState({ loggedIn: true, presence: "absent" })).toBe("needs_login")
    expect(profileLoginState({ loggedIn: false, presence: "present" })).toBe("needs_login")
  })

  it("tells a provider Meridian cannot reach apart from an account that needs a login", () => {
    // The check failed because it could not reach the provider: whatever it
    // last said is no evidence about the login either way.
    expect(profileLoginState({ loggedIn: true, presence: "present", checkFailed: true, checkUnreachable: true })).toBe("provider_unreachable")
    expect(profileLoginState({ loggedIn: false, presence: "present", checkFailed: true, checkUnreachable: true })).toBe("provider_unreachable")
    expect(profileLoginState({ presence: "unknown", checkFailed: true, checkUnreachable: true })).toBe("provider_unreachable")
  })

  it("lets Meridian's own logout evidence outrank an unreachable provider", () => {
    expect(profileLoginState({ loggedIn: true, presence: "absent", checkFailed: true, checkUnreachable: true })).toBe("needs_login")
    expect(profileLoginState({ loggedIn: true, presence: "present", loggedOut: true, checkFailed: true, checkUnreachable: true, egressUnreachable: true }))
      .toBe("needs_login")
  })

  it("keeps a live answer over the instance's egress state, and a remembered one out of the classification", () => {
    expect(profileLoginState({ loggedIn: true, presence: "present", egressUnreachable: true })).toBe("authenticated")
    expect(profileLoginState({ loggedIn: false, presence: "present", egressUnreachable: true })).toBe("needs_login")
    // A failed check serves the last known answer; it no longer says signed in.
    expect(profileLoginState({ loggedIn: true, presence: "present", checkFailed: true })).toBe("unverified")
    expect(profileLoginState({ loggedIn: true, presence: "present", checkFailed: true, egressUnreachable: true })).toBe("provider_unreachable")
    expect(profileLoginState({ presence: "present" })).toBe("unverified")
    expect(profileLoginState({ presence: "present", egressUnreachable: true })).toBe("provider_unreachable")
  })

  it("reports the legacy boolean only where the state is evidence for it", () => {
    expect(legacyLoggedIn("authenticated", true)).toBe(true)
    expect(legacyLoggedIn("needs_login", true)).toBe(false)
    expect(legacyLoggedIn("unverified", true)).toBe(true)
    expect(legacyLoggedIn("provider_unreachable", true)).toBe(true)
    expect(legacyLoggedIn("unverified", undefined)).toBeNull()
    expect(legacyLoggedIn("provider_unreachable", false)).toBeNull()
  })

  it("counts a pending revalidation as a remembered answer, never as an unreachable provider", () => {
    expect(authCheckUncertain({ isFailure: false })).toBe(false)
    expect(authCheckUncertain({ isFailure: true })).toBe(true)
    expect(authCheckUncertain({ isFailure: false, revalidating: true })).toBe(true)
    expect(profileLoginState({ loggedIn: true, presence: "present", checkFailed: authCheckUncertain({ isFailure: false, revalidating: true }) })).toBe("unverified")
  })

  it("takes no logout evidence from a credential store that could not be read", () => {
    const cleared = applyObservation(undefined, { at: START, presence: "absent" }).record
    expect(storedLoginLoggedOut(cleared, { presence: "unknown" }, START + 1)).toBe(false)
    expect(storedLoginLoggedOut(cleared, { presence: "present", accessTokenExpiresAt: START + HOUR }, START + 1)).toBe(true)
    expect(storedLoginLoggedOut(cleared, undefined, START + 1)).toBe(false)
  })

  it("clears a recorded refusal after a completed login or token refresh", () => {
    const rejected = applyRefreshRejected(undefined, { at: START }).record

    const loggedIn = applyLogin(rejected, { at: START + 1 }).record
    const refreshed = applyRefreshSucceeded(rejected, { at: START + 1 }).record

    expect(loggedIn.firstUnauthedAt).toBeUndefined()
    expect(refreshed.firstUnauthedAt).toBeUndefined()
  })
})
