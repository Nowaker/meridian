import { afterEach, expect, test } from "bun:test"
import { parseFollowUsageFrom } from "../settings"
import {
  acquireFollowUsageFallback, configureFollowUsage, FOLLOW_USAGE_MAX_AGE_MS,
  followedUsageAuthority, getEffectiveFollowUsageFrom, isIndependentFollowUsageEnabled, pollFollowedUsage, resetFollowedUsage,
} from "../proxy/followUsage"

const realFetch = globalThis.fetch
const realNow = Date.now
const ownOrigin = "https://own.example"
const instanceId = "own"
const source = "https://peer.example"

afterEach(() => {
  resetFollowedUsage()
  globalThis.fetch = realFetch
  Date.now = realNow
})

test("normalizes origins but rejects userinfo, paths, queries and fragments before URL normalization", () => {
  expect(parseFollowUsageFrom("HTTPS://EXAMPLE.COM:443/")).toBe("https://example.com")
  expect(parseFollowUsageFrom(null)).toBeNull()
  for (const value of ["https://user@host", "https://host/a/..", "https://host?", "https://host#", "ftp://host", "https:///host"]) {
    expect(parseFollowUsageFrom(value)).toBeUndefined()
  }
})

test("retains capture time, distinguishes cold and unlisted profiles, and paces outage reads", async () => {
  let now = 1_000_000
  Date.now = () => now
  const fetchedAt = now - 1_000
  configureFollowUsage({ source, ownOrigin, instanceId })
  expect(followedUsageAuthority("cold").kind).toBe("covered")
  globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
    expect(String(input)).toBe(`${source}/v1/usage/quota/all?cached=1`)
    expect(init?.redirect).toBe("error")
    return Response.json({ instanceId: "peer", profiles: [
      { id: "warm", fetchedAt, stale: true, windows: [{ type: "five_hour", utilization: 12 }] },
      { id: "cold", fetchedAt: null, windows: [] },
    ] })
  }, { preconnect: realFetch.preconnect })
  await pollFollowedUsage()
  expect(followedUsageAuthority("warm")).toMatchObject({ kind: "followed", snapshot: { stale: true, fetchedAt } })
  expect(followedUsageAuthority("cold").kind).toBe("covered")
  expect(followedUsageAuthority("local").kind).toBe("local")
  now += FOLLOW_USAGE_MAX_AGE_MS
  expect(followedUsageAuthority("warm", { locallyOwned: false }).kind).toBe("fallback")
  expect(followedUsageAuthority("warm").kind).toBe("fallback")
  const release = acquireFollowUsageFallback("warm")
  expect(release).toBeDefined()
  now += 60_000
  expect(acquireFollowUsageFallback("cold")).toBeUndefined()
  release?.()
  expect(acquireFollowUsageFallback("warm")).toBeUndefined()
  const second = acquireFollowUsageFallback("cold")
  expect(second).toBeDefined()
  second?.()
  expect(acquireFollowUsageFallback("warm")).toBeUndefined()
})

test("discards late results after a target change and rejects a self alias", async () => {
  configureFollowUsage({ source, ownOrigin, instanceId })
  let finish: (response: Response) => void = () => { throw new Error("poll did not start") }
  globalThis.fetch = Object.assign(() => new Promise<Response>(resolve => { finish = resolve }), { preconnect: realFetch.preconnect })
  const pending = pollFollowedUsage()
  configureFollowUsage({ source: "https://alias.example", ownOrigin, instanceId })
  finish(Response.json({ instanceId: "peer", profiles: [] }))
  await pending
  expect(followedUsageAuthority("local").kind).toBe("covered")
  globalThis.fetch = Object.assign(async () => Response.json({ instanceId, profiles: [] }), { preconnect: realFetch.preconnect })
  await pollFollowedUsage()
  expect(isIndependentFollowUsageEnabled()).toBe(false)
  expect(getEffectiveFollowUsageFrom()).toBeNull()
  expect(followedUsageAuthority("local").kind).toBe("local")
})

test("retries a malformed reply and imports only Claude readings from an older peer", async () => {
  const fetchedAt = Date.now() - 25_000
  const resetsAt = fetchedAt + 60_000
  const reading = { fetchedAt, windows: [{ type: "five_hour", utilization: 12, resetsAt }], stale: false }
  configureFollowUsage({ source, ownOrigin, instanceId })
  let calls = 0
  globalThis.fetch = Object.assign(async () => {
    calls++
    return Response.json({ asOf: fetchedAt + 500, profiles: calls === 1 ? [{ id: "invalid" }] : [
      { id: "default", isActive: true, ...reading, extraUsage: null, bankedResets: null, error: null, failure: null, spent: null, reserve: {} },
      { id: "chatgpt:seat", isActive: true, type: "chatgpt", provider: "chatgpt", ...reading },
    ] })
  }, { preconnect: realFetch.preconnect })
  await pollFollowedUsage()
  expect(followedUsageAuthority("local").kind).toBe("covered")
  await pollFollowedUsage()
  expect(calls).toBe(2)
  expect(followedUsageAuthority("default")).toMatchObject({ kind: "followed", snapshot: { fetchedAt, windows: reading.windows } })
  expect(followedUsageAuthority("chatgpt:seat").kind).toBe("local")
})
