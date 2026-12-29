/**
 * Follow another instance's usage figures — the companion to followActive.ts.
 *
 * Anthropic's OAuth usage endpoint is rate limited per account, and that
 * budget is shared by every process holding the account's credentials. Two
 * Meridian instances on one box therefore compete for it: measured here, a
 * second instance polling ten accounts got 429 on all ten, indefinitely,
 * while the first kept fetching normally. The loser has no way to tell that
 * apart from a broken account by looking at its own result.
 *
 * Independent followers use the peer's cache only. During an outage, local
 * usage reads resume gradually. The legacy active-profile follower keeps its
 * original fetch and fallback behavior. Neither mode waits on a peer poll in
 * the request path.
 *
 * Leaf module — no imports from server.ts, session/ or profiles.ts. The
 * oauthUsage import is types-only, so there is no runtime cycle with the
 * module that consumes this one.
 */

import { followTarget } from "./followActive"
import { randomUUID } from "node:crypto"
import { claudeLog } from "../logger"
import { parseFollowUsageFrom } from "../settings"
import type { OAuthBankedResets, OAuthExtraUsageInfo, OAuthUsageSnapshot, OAuthUsageWindow, ResetAssumed } from "./oauthUsage"

/**
 * Poll cadence.
 *
 * Deliberately much longer than the followed instance's own 30s usage cache.
 * Polling AT that cache's TTL would find it expired almost every time and so
 * would make the followed instance fetch from Anthropic on our behalf, once
 * per profile, forever — trading a follower that competes for the rate limit
 * for a follower that drives the other instance into it instead. Measured on
 * a ten-account box, a 30s poll means twenty upstream fetches a minute that
 * nobody asked for.
 *
 * Usage percentages move over hours, so a two-minute cadence loses nothing
 * that anyone can see, and FOLLOW_USAGE_MAX_AGE_MS still covers several
 * consecutive failures before the figures are withdrawn.
 */
export const FOLLOW_USAGE_POLL_INTERVAL_MS = 120_000

/** Per-poll timeout. Longer than followActive's 2s: the followed instance may
 *  have to fetch from Anthropic before it can answer. */
export const FOLLOW_USAGE_FETCH_TIMEOUT_MS = 8_000

/**
 * How old followed figures may be before they stop being served.
 *
 * Unlike the followed ACTIVE PROFILE — where a stale value is still the best
 * available answer and is served indefinitely — stale usage is a number that
 * silently drifts from the truth. Past this bound the follower says nothing
 * and lets its own credential read decide, which is the honest answer.
 */
export const FOLLOW_USAGE_MAX_AGE_MS = 10 * 60_000

/** Past two missed polls, followed figures are still served but marked stale. */
export const FOLLOW_USAGE_STALE_AFTER_MS = 5 * 60_000

interface FollowedUsage {
  byProfile: Map<string, OAuthUsageSnapshot>
  fetchedAt: number
}

let followed: FollowedUsage | undefined
let timer: ReturnType<typeof setInterval> | undefined
let generation = 0
let polling = false

export const followUsageInstanceId = randomUUID()

interface IndependentSource {
  origin: string
  instanceId: string
  availableAt: number
  covered?: Set<string>
  snapshots: Map<string, OAuthUsageSnapshot>
  readonly latestFreshByProfile: Map<string, number>
  onFreshSnapshot?: (profileId: string, snapshot: OAuthUsageSnapshot) => void
  inFlight?: AbortController
}

let independent: IndependentSource | undefined
let configuredOrigin: string | null = null
let configuredInstanceId: string | undefined
let configuredIsOwnOrigin = false
let selfPeer = false
let fallbackInFlight = false
let nextFallbackAt = 0
const fallbackWaiters = new Map<string, number>()
const fallbackCadence = 30_000 + Math.floor(Math.random() * 15_000)

export function configureFollowUsage({ source, ownOrigin, instanceId, onFreshSnapshot }: {
  source: string | null
  ownOrigin: string
  instanceId: string
  readonly onFreshSnapshot?: IndependentSource["onFreshSnapshot"]
}): void {
  source = parseFollowUsageFrom(source) ?? null
  const own = source !== null && source === parseFollowUsageFrom(ownOrigin)
  if (source === configuredOrigin && instanceId === configuredInstanceId && own === configuredIsOwnOrigin) {
    if (independent) independent.onFreshSnapshot = onFreshSnapshot
    return
  }
  const previous = configuredOrigin
  configuredOrigin = source
  configuredInstanceId = instanceId
  configuredIsOwnOrigin = own
  if (!source && !previous) return
  generation++
  independent?.inFlight?.abort()
  followed = undefined
  fallbackWaiters.clear()
  selfPeer = own
  independent = source && !own
    ? { origin: source, instanceId, availableAt: Date.now(), snapshots: new Map(), latestFreshByProfile: new Map(), onFreshSnapshot }
    : undefined
  if (own) claudeLog("follow_usage.self", { url: source })
  if (polling && (source || previous)) {
    if (timer) clearInterval(timer)
    timer = undefined
    startFollowUsagePolling()
  }
}

export function isIndependentFollowUsageEnabled(): boolean {
  return independent !== undefined
}

export function getEffectiveFollowUsageFrom(): string | null {
  return independent?.origin ?? null
}

type FollowedUsageAuthority =
  | { kind: "followed"; snapshot: OAuthUsageSnapshot }
  | { kind: "covered" }
  | { kind: "local" }
  | { kind: "fallback"; snapshot?: OAuthUsageSnapshot }

export function followedUsageAuthority(profileId: string, { locallyOwned = true } = {}): FollowedUsageAuthority {
  const source = independent
  if (!source) {
    const snapshot = followedUsageSnapshot(profileId)
    return snapshot ? { kind: "followed", snapshot } : { kind: "local" }
  }
  if (locallyOwned && source.covered && !source.covered.has(profileId)) return { kind: "local" }
  const now = Date.now()
  const snapshot = source.snapshots.get(profileId)
  if (now - source.availableAt >= FOLLOW_USAGE_MAX_AGE_MS) return { kind: "fallback", snapshot }
  if (!snapshot) return { kind: "covered" }
  return {
    kind: "followed",
    snapshot: !snapshot.stale && (now - source.availableAt > FOLLOW_USAGE_STALE_AFTER_MS || now - snapshot.fetchedAt > FOLLOW_USAGE_STALE_AFTER_MS || snapshot.fetchedAt > now)
      ? { ...snapshot, stale: true }
      : snapshot,
  }
}

export function acquireFollowUsageFallback(profileId: string, identity?: { locallyOwned?: boolean }): (() => void) | undefined {
  const now = Date.now()
  if (followedUsageAuthority(profileId, identity).kind !== "fallback") return undefined
  for (const [id, lastRequestedAt] of fallbackWaiters) {
    if (now - lastRequestedAt > 2 * FOLLOW_USAGE_POLL_INTERVAL_MS) fallbackWaiters.delete(id)
  }
  fallbackWaiters.set(profileId, now)
  if (fallbackInFlight || now < nextFallbackAt || fallbackWaiters.keys().next().value !== profileId) return undefined
  fallbackWaiters.delete(profileId)
  fallbackInFlight = true
  nextFallbackAt = now + fallbackCadence
  let released = false
  return () => {
    if (!released) fallbackInFlight = false
    released = true
  }
}

function asFiniteOrNull(raw: unknown): number | null {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : null
}

/**
 * A followed instance that predates `exponent` serves Anthropic's minor units
 * (cents) as `monthlyLimit`/`usedCredits`; convert them so this instance never
 * shows $500 for a $5.00 limit. Cents is the only unit those versions saw.
 */
const LEGACY_EXTRA_USAGE_EXPONENT = 2

function readExtraUsage(raw: unknown): OAuthExtraUsageInfo | null {
  if (!raw || typeof raw !== "object" || typeof (raw as { isEnabled?: unknown }).isEnabled !== "boolean") return null
  const value = raw as Omit<OAuthExtraUsageInfo, "exponent"> & { exponent?: unknown }
  if (typeof value.exponent === "number") return value as OAuthExtraUsageInfo
  const scale = 10 ** LEGACY_EXTRA_USAGE_EXPONENT
  return {
    ...value,
    monthlyLimit: (asFiniteOrNull(value.monthlyLimit) ?? 0) / scale,
    usedCredits: (asFiniteOrNull(value.usedCredits) ?? 0) / scale,
    exponent: LEGACY_EXTRA_USAGE_EXPONENT,
  }
}

function readBankedResets(raw: unknown): OAuthBankedResets | null {
  if (!raw || typeof raw !== "object") return null
  const value = raw as { eligible?: unknown; grants?: unknown }
  if (typeof value.eligible !== "boolean" || !Array.isArray(value.grants)) return null
  return raw as OAuthBankedResets
}

function readResetAssumed(raw: unknown): ResetAssumed | null {
  if (!raw || typeof raw !== "object") return null
  const { at, windows } = raw as { at?: unknown; windows?: unknown }
  if (asFiniteOrNull(at) === null || !Array.isArray(windows)) return null
  return { at: at as number, windows: windows.filter((type): type is string => typeof type === "string") }
}

/**
 * Pure: the usable snapshots in a `/v1/usage/quota/all` body.
 *
 * Entries carrying an `error`, or with no windows at all, are DROPPED rather
 * than imported as empty snapshots. A `stale` entry (the followed instance's
 * last good reading, inside its own stale bound) is kept and stays marked. The followed instance failing to read an
 * account is not evidence about that account — importing its failure would
 * launder the peer's transient 429 into ours, and would also stop the
 * follower's own credential read from ever being tried.
 */
export function readFollowedUsage(body: unknown): Map<string, OAuthUsageSnapshot> {
  const out = new Map<string, OAuthUsageSnapshot>()
  if (!body || typeof body !== "object") return out
  const profiles = (body as { profiles?: unknown }).profiles
  if (!Array.isArray(profiles)) return out

  for (const raw of profiles) {
    if (!raw || typeof raw !== "object") continue
    const entry = raw as {
      id?: unknown
      windows?: unknown
      extraUsage?: unknown
      bankedResets?: unknown
      fetchedAt?: unknown
      stale?: unknown
      error?: unknown
      resetAssumed?: unknown
    }
    const id = typeof entry.id === "string" ? entry.id : undefined
    if (!id || (entry.error != null && entry.error !== "")) continue
    if (!Array.isArray(entry.windows)) continue

    const windows: OAuthUsageWindow[] = []
    for (const w of entry.windows) {
      if (!w || typeof w !== "object") continue
      const win = w as { type?: unknown; utilization?: unknown; resetsAt?: unknown }
      if (typeof win.type !== "string") continue
      windows.push({
        type: win.type,
        utilization: asFiniteOrNull(win.utilization),
        resetsAt: asFiniteOrNull(win.resetsAt),
      })
    }
    if (windows.length === 0) continue

    const resetAssumed = readResetAssumed(entry.resetAssumed)
    out.set(id, {
      windows,
      extraUsage: readExtraUsage(entry.extraUsage),
      bankedResets: readBankedResets(entry.bankedResets),
      fetchedAt: asFiniteOrNull(entry.fetchedAt) ?? Date.now(),
      ...(entry.stale === true ? { stale: true } : {}),
      ...(resetAssumed ? { resetAssumed } : {}),
    })
  }
  return out
}

/**
 * The followed instance's snapshot for a profile, if there is a fresh one.
 * Called on the usage path — synchronous, cache-only, no I/O. `profileId` is
 * the id the quota routes report, so the unscoped account is `default`.
 */
export function followedUsageSnapshot(profileId: string): OAuthUsageSnapshot | undefined {
  if (independent) {
    const authority = followedUsageAuthority(profileId)
    return authority.kind === "followed" ? authority.snapshot : undefined
  }
  if (selfPeer) return undefined
  if (!followed || !followTarget()) return undefined
  const age = Date.now() - followed.fetchedAt
  if (age > FOLLOW_USAGE_MAX_AGE_MS) return undefined
  const snapshot = followed.byProfile.get(profileId)
  if (!snapshot || snapshot.stale || age <= FOLLOW_USAGE_STALE_AFTER_MS) return snapshot
  return { ...snapshot, stale: true }
}

/** One poll of the followed instance's usage. Never throws. */
export async function pollFollowedUsage(): Promise<void> {
  if (independent) return pollIndependentUsage(independent)
  if (selfPeer) return
  const target = followTarget()
  if (!target) return
  const started = generation
  try {
    const res = await fetch(`${target.url}/v1/usage/quota/all`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(FOLLOW_USAGE_FETCH_TIMEOUT_MS),
    })
    if (!res.ok) {
      claudeLog("follow_usage.upstream_error", { url: target.url, status: res.status })
      return
    }
    const byProfile = readFollowedUsage(await res.json())
    if (started !== generation) return
    if (byProfile.size === 0) {
      claudeLog("follow_usage.empty", { url: target.url })
      return
    }
    followed = { byProfile, fetchedAt: Date.now() }
    claudeLog("follow_usage.updated", { url: target.url, profiles: byProfile.size })
  } catch (err) {
    claudeLog("follow_usage.fetch_failed", {
      url: target.url,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

async function pollIndependentUsage(source: IndependentSource): Promise<void> {
  if (source.inFlight) return
  const controller = new AbortController()
  source.inFlight = controller
  try {
    const response = await fetch(`${source.origin}/v1/usage/quota/all?cached=1`, {
      headers: { Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(FOLLOW_USAGE_FETCH_TIMEOUT_MS)]),
    })
    if (!response.ok) {
      claudeLog("follow_usage.upstream_error", { url: source.origin, status: response.status })
      return
    }
    const body: unknown = await response.json()
    if (independent !== source || controller.signal.aborted || !body || typeof body !== "object") return
    if ("instanceId" in body && body.instanceId === source.instanceId) {
      selfPeer = true
      independent = undefined
      if (timer) clearInterval(timer)
      timer = undefined
      claudeLog("follow_usage.self", { url: source.origin })
      return
    }
    if ("instanceId" in body && (typeof body.instanceId !== "string" || !body.instanceId)) return
    if (!("profiles" in body) || !Array.isArray(body.profiles)) return
    const covered = new Set<string>()
    const usable: unknown[] = []
    for (const entry of body.profiles as unknown[]) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return
      const profile = entry as { id?: unknown; type?: unknown; provider?: unknown; windows?: unknown; fetchedAt?: unknown; stale?: unknown; error?: unknown }
      if (typeof profile.id !== "string" || !profile.id) return
      if (profile.type === "chatgpt" || profile.provider === "chatgpt") continue
      if (!Array.isArray(profile.windows) || covered.has(profile.id)) return
      if (profile.stale !== undefined && typeof profile.stale !== "boolean") return
      if (profile.error != null && typeof profile.error !== "string") return
      const fetchedAt = asFiniteOrNull(profile.fetchedAt)
      if (profile.fetchedAt === null ? profile.windows.length !== 0 : fetchedAt === null || fetchedAt <= 0) return
      for (const raw of profile.windows as unknown[]) {
        if (!raw || typeof raw !== "object") return
        const window = raw as { type?: unknown; utilization?: unknown; resetsAt?: unknown }
        if (typeof window.type !== "string" || !window.type) return
        if (window.utilization != null && asFiniteOrNull(window.utilization) === null) return
        if (window.resetsAt != null && asFiniteOrNull(window.resetsAt) === null) return
      }
      covered.add(profile.id)
      if (fetchedAt !== null) usable.push(fetchedAt > Date.now() ? { ...entry, stale: true } : entry)
    }
    const snapshots = readFollowedUsage({ profiles: usable })
    for (const id of covered) {
      const previous = source.snapshots.get(id)
      const next = snapshots.get(id)
      if (previous && (!next || next.fetchedAt < previous.fetchedAt || (previous.stale && next.fetchedAt === previous.fetchedAt))) {
        snapshots.set(id, { ...previous, stale: true })
      }
    }
    if (Date.now() - source.availableAt >= FOLLOW_USAGE_MAX_AGE_MS) fallbackWaiters.clear()
    source.covered = covered
    source.snapshots = snapshots
    source.availableAt = Date.now()
    for (const [id, snapshot] of snapshots) {
      if (snapshot.stale || snapshot.fetchedAt > source.availableAt || source.availableAt - snapshot.fetchedAt > FOLLOW_USAGE_STALE_AFTER_MS) continue
      if (snapshot.fetchedAt <= (source.latestFreshByProfile.get(id) ?? 0)) continue
      source.latestFreshByProfile.set(id, snapshot.fetchedAt)
      source.onFreshSnapshot?.(id, snapshot)
    }
  } catch (err) {
    if (!controller.signal.aborted) claudeLog("follow_usage.fetch_failed", { url: source.origin, error: err instanceof Error ? err.message : String(err) })
  } finally {
    if (source.inFlight === controller) source.inFlight = undefined
  }
}

/** Start background polling. No-op when not following. */
export function startFollowUsagePolling(): void {
  polling = true
  if (timer || selfPeer || (!independent && !followTarget())) return
  void pollFollowedUsage()
  timer = setInterval(() => void pollFollowedUsage(), FOLLOW_USAGE_POLL_INTERVAL_MS)
  timer.unref?.()
}

export function stopFollowUsagePolling(): void {
  polling = false
  generation++
  independent?.inFlight?.abort()
  if (independent) independent.inFlight = undefined
  if (!timer) return
  clearInterval(timer)
  timer = undefined
}

/** Test-only — clears polled state and any running timer. */
export function resetFollowedUsage(): void {
  stopFollowUsagePolling()
  followed = undefined
  independent = undefined
  configuredOrigin = null
  configuredInstanceId = undefined
  configuredIsOwnOrigin = false
  selfPeer = false
  fallbackInFlight = false
  nextFallbackAt = 0
  fallbackWaiters.clear()
}

/** Test-only — seed followed figures without a network round trip. */
export function setFollowedUsageForTesting(
  byProfile: Map<string, OAuthUsageSnapshot>,
  fetchedAt = Date.now(),
): void {
  followed = { byProfile, fetchedAt }
}
