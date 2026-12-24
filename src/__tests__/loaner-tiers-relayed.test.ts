/**
 * An instance serving on another Meridian's logins gets its loaner tiers
 * relayed, and needs them most while that Meridian cannot be reached.
 */
import { describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { InjectedAccessTokens } from "../proxy/injectedAccessTokens"
import { createLoanerTierSettings, RELAYED_TIER_MAX_AGE_MS } from "../proxy/loanerTiers"

const T = 1_798_000_000_000
const MINUTE = 60_000
const ROSTER = [{ id: "own" }, { id: "loaner" }]
const envelope = (observedAt: number, pool: Record<string, unknown> = {}) => ({ version: 1, pools: { anthropic: {
  observedAt, validUntil: observedAt + RELAYED_TIER_MAX_AGE_MS, profiles: ["own", "loaner"], prioritized: [], unrestricted: ["own", "loaner"], ...pool,
} } })
const settings = (relayed: boolean) => createLoanerTierSettings(provider => provider === "anthropic" ? ROSTER : [], () => relayed)

function commit(target: ReturnType<typeof settings>, value: unknown, now: number, managed: string[] = []): number {
  const prepared = target.prepare(value, now, managed)
  if ("error" in prepared) return prepared.error
  prepared.commit()
  return 200
}

describe("relayed loaner tiers", () => {
  it("keeps a relayed list for as long as an access token lasts, and not longer", () => {
    const target = settings(true)
    expect(commit(target, envelope(T), T + MINUTE)).toBe(200)
    expect(target.projection("anthropic", "unrestricted", T + 7 * 60 * MINUTE)?.order).toEqual(["own", "loaner"])
    expect(target.projection("anthropic", "unrestricted", T + RELAYED_TIER_MAX_AGE_MS)).toBeUndefined()
    expect(commit(target, envelope(T, { validUntil: T + RELAYED_TIER_MAX_AGE_MS + 1 }), T + MINUTE)).toBe(400)
  })

  it("still refuses more than two minutes on an instance that owns its logins", () => {
    expect(commit(settings(false), envelope(T), T + 1)).toBe(400)
    expect(commit(settings(false), envelope(T, { validUntil: T + 2 * MINUTE }), T + 1)).toBe(200)
  })

  it("takes a changed relief for the same observation, as the relay's own exclusions age", () => {
    const target = settings(true)
    expect(commit(target, envelope(T), T + MINUTE)).toBe(200)
    const aged = envelope(T, { relievedBaselineLoanerIds: ["loaner"] })
    expect(commit(target, aged, T + 31 * MINUTE, ["loaner"])).toBe(200)
    expect(target.relief("anthropic", "unrestricted", T + 31 * MINUTE).loaners).toEqual(["loaner"])
    // A list withdrawn by another settings write comes back from the same observation.
    target.clear()
    expect(commit(target, aged, T + 32 * MINUTE, ["loaner"])).toBe(200)
  })

  it("never goes back to an older observation", () => {
    const target = settings(true)
    expect(commit(target, envelope(T), T + MINUTE)).toBe(200)
    expect(commit(target, envelope(T - 1), T + MINUTE)).toBe(409)
  })

  it("counts an instance as relayed only while a pushed token is unexpired", () => {
    const previous = process.env.MERIDIAN_CONFIG_DIR
    const root = mkdtempSync(join(tmpdir(), "relayed-tiers-"))
    process.env.MERIDIAN_CONFIG_DIR = root
    try {
      const held = (expiresAt: number) => {
        writeFileSync(join(root, "injected-tokens.json"), JSON.stringify({
          version: 1, generatedAt: new Date().toISOString(), generation: crypto.randomUUID(),
          claude: [{ id: "own", accessToken: "fake-access", expiresAt }], chatgpt: [],
        }), { mode: 0o600 })
        return new InjectedAccessTokens().holdsLiveAccess()
      }
      expect(new InjectedAccessTokens().holdsLiveAccess()).toBe(false)
      expect(held(Date.now() + 60 * MINUTE)).toBe(true)
      expect(held(Date.now() - MINUTE)).toBe(false)
    } finally {
      if (previous === undefined) delete process.env.MERIDIAN_CONFIG_DIR
      else process.env.MERIDIAN_CONFIG_DIR = previous
      rmSync(root, { recursive: true, force: true })
    }
  })
})
