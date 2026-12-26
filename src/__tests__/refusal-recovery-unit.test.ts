/**
 * `error.recovery`: the vocabulary itself, what a pool refusal says, and what
 * a failure says that no account owns.
 */
import { describe, expect, it } from "bun:test"
import { classifyError } from "../proxy/errors"
import { boundRecovery, poolRecovery, type NoRoutableProfile } from "../proxy/profileHealth"
import { errorEnvelope, errorFrame, RECOVERY_REASONS, recoveryFor, recoveryOf, withRecovery } from "../proxy/refusal"

const SOON = 1_800_000_000_000
const LATER = SOON + 3_600_000
const iso = (at: number) => new Date(at).toISOString()

describe("recovery vocabulary", () => {
  it("uses all four kinds and times only what ends by itself", () => {
    const kinds = new Set(RECOVERY_REASONS.map(reason => recoveryFor(reason).kind))
    expect([...kinds].sort()).toEqual(["person", "request", "retry", "wait"])
    for (const reason of RECOVERY_REASONS) {
      const timed = recoveryFor(reason, SOON)
      expect(timed.retry_at).toBe(timed.kind === "wait" || timed.kind === "retry" ? iso(SOON) : null)
      expect(recoveryFor(reason).retry_at).toBeNull()
    }
  })

  it("travels in both envelopes and in a stream frame", () => {
    const error = { type: "rate_limit_error", message: "spent", recovery: recoveryFor("no_capacity", SOON) }
    const recovery = { kind: "wait", retry_at: iso(SOON), reason: "no_capacity" }
    expect(errorEnvelope("anthropic", error)).toEqual({ type: "error", error: { type: "rate_limit_error", message: "spent", recovery } })
    expect(errorEnvelope("openai", error)).toEqual({ error: { type: "rate_limit_error", message: "spent", code: null, recovery } })
    expect(errorFrame(error)).toBe(`event: error\ndata: ${JSON.stringify({ type: "error", error })}\n\n`)
  })

  it("is read back from an inner answer and refuses one it does not know", () => {
    const recovery = recoveryFor("account_spent", SOON)
    expect(recoveryOf(errorEnvelope("anthropic", { type: "x", message: "y", recovery }))).toEqual(recovery)
    for (const foreign of [null, "text", { error: null }, { error: {} }, { error: { recovery: { kind: "retry", retry_at: null, reason: "toString" } } }]) {
      expect(recoveryOf(foreign)).toBeUndefined()
    }
    expect(withRecovery({ error: { type: "x", recovery } }, recoveryFor("billing"))).toEqual({ error: { type: "x", recovery: recoveryFor("billing") } })
    expect(withRecovery(null, recovery)).toBeNull()
  })
})

describe("what a pool refusal says", () => {
  const profile = (reason: NoRoutableProfile["reason"], extra: Partial<NoRoutableProfile> = {}): NoRoutableProfile =>
    ({ id: `${reason}-${JSON.stringify(extra)}`, reason, resetsAt: null, ...extra })

  it.each<[string, NoRoutableProfile[], ReturnType<typeof recoveryFor>]>([
    ["the soonest proven reset", [profile("spent", { resetsAt: LATER }), profile("reserve_held", { resetsAt: SOON })], recoveryFor("no_capacity", SOON)],
    ["no time for a bench Meridian timed itself", [profile("spent", { resetsAt: SOON, provenAt: null })], recoveryFor("no_capacity")],
    ["a proven reset behind an estimated one", [profile("spent", { resetsAt: SOON, provenAt: null }), profile("weekly_held", { resetsAt: LATER })], recoveryFor("no_capacity", LATER)],
    ["a wait while one account frees by itself", [profile("logged_out", { resetsAt: SOON, provenAt: null }), profile("spent", { resetsAt: LATER })], recoveryFor("no_capacity", LATER)],
    ["a wait on the supervisor's exclusion", [profile("logged_out"), profile("excluded")], recoveryFor("no_capacity")],
    ["a sign-in when every login is gone", [profile("logged_out", { resetsAt: SOON }), profile("logged_out")], recoveryFor("signed_out")],
    ["a sign-in before the user's own exclusion", [profile("excluded", { ends: "account_excluded" }), profile("logged_out")], recoveryFor("signed_out")],
    ["the user's own exclusions", [profile("excluded", { ends: "account_excluded", resetsAt: SOON }), profile("held")], recoveryFor("account_excluded")],
    ["access nobody holds", [profile("no_cvp"), profile("no_cvp")], recoveryFor("access_refused")],
    ["the next push", [profile("awaiting_push", { resetsAt: SOON, provenAt: null }), profile("logged_out")], recoveryFor("awaiting_push")],
    ["a wait when nothing is known", [], recoveryFor("no_capacity")],
  ])("names %s", (_name, profiles, expected) => {
    expect(poolRecovery(profiles)).toEqual(expected)
  })

  it("speaks of the one account a pinned request may use", () => {
    expect(boundRecovery(profile("spent", { resetsAt: SOON }))).toEqual(recoveryFor("account_spent", SOON))
    expect(boundRecovery(profile("spent", { resetsAt: SOON, provenAt: null }))).toEqual(recoveryFor("account_spent"))
    expect(boundRecovery(profile("reserve_held", { resetsAt: SOON }))).toEqual(recoveryFor("account_held", SOON))
    expect(boundRecovery(profile("logged_out", { resetsAt: SOON }))).toEqual(recoveryFor("signed_out"))
    expect(boundRecovery(profile("logged_out", { ends: "account_unavailable" }))).toEqual(recoveryFor("account_unavailable"))
  })
})

describe("what an unowned failure says by itself", () => {
  it.each([
    ["Prompt is too long", "request"],
    ["API Error: 400 Claude Code 2.1.198 does not support this model; version 2.1.251 or newer is required.", "person"],
    ["Claude Code process terminated by signal SIGTERM", "retry"],
    ["Claude Code process exited with code 143", "retry"],
    ["Claude Code process exited with code 1", "retry"],
    ["Timed out waiting for lock on session-lifecycle", "retry"],
    ["ownership capacity is full", "retry"],
    ["request timed out", "retry"],
    ["API Error: 500 Internal server error", "retry"],
    ["Overloaded", "retry"],
    ["Shared session mapping changed before publication\nSubprocess stderr: Warning: Custom betas are only available for API key users.", "retry"],
    ["SDK writer could not be joined; transcript remains fenced", "retry"],
    ["fork 3f2b8c1d-0a4e-4c55-9f3e-2b7f8f7f1f00 was not prepared", "retry"],
    ["Claude Code returned an error result: API Error: Opus 5.6's safeguards flagged this message.\n\nDetails: `[cyber]`", "request"],
    ["You've hit your session limit · resets 12:30am", "wait"],
    ["Credit balance is too low", "person"],
    ["Your organization has disabled Claude subscription access for Claude Code", "person"],
    ["something nobody has seen before", "retry"],
  ] as const)("%s", (message, kind) => {
    expect(recoveryFor(classifyError(message).reason).kind).toBe(kind)
  })

  it("tells Meridian's own conflicts from an unknown failure", () => {
    for (const message of ["Session mapping changed before managed fork preparation; retry the turn", "SDK writer could not be joined; transcript remains fenced"]) {
      expect(classifyError(message).reason).toBe("session_conflict")
    }
  })
})
