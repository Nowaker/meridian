import { afterEach, beforeEach, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { rememberOrganization } from "../proxy/organizationName"
import { OAUTH_TOKEN_URL } from "../proxy/profileCli"
import {
  completeProfileLogin,
  completeProfileLoginFromCallback,
  getProfileLoginStatus,
  resetPendingLogins,
  startProfileLogin,
} from "../proxy/profileLogin"
import { discoversDiskProfiles, enableDiskProfileDiscovery, resetDiskProfileDiscovery } from "../proxy/profiles"
import { createPlatformCredentialStore, setCredentialStorePlatformForTests } from "../proxy/tokenRefresh"

const sharedDisplayIdentity = { name: "Fixture Workspace", email: "shared@example.invalid" } as const
type ProviderIdentity = { readonly accountUuid: string; readonly organizationUuid: string }
type ProfileIdentity = ProviderIdentity & { readonly id: string }
const accountA = {
  id: "account-a",
  accountUuid: "11111111-1111-4111-8111-111111111111",
  organizationUuid: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
} as const
const accountB = {
  id: "account-b",
  accountUuid: "22222222-2222-4222-8222-222222222222",
  organizationUuid: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
} as const
const otherAccount = {
  accountUuid: "33333333-3333-4333-8333-333333333333",
  organizationUuid: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
} as const
const authorizationCode = "fixture-authorization-code"

let root: string
let now: number
let restoreFixture: () => void

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "meridian-login-identity-"))
  now = Date.now()
  const previousConfig = process.env.MERIDIAN_CONFIG_DIR
  const previousClaudeConfig = process.env.CLAUDE_CONFIG_DIR
  const previousFetch = globalThis.fetch
  const diskDiscoveryWasEnabled = discoversDiskProfiles()
  restoreFixture = () => {
    globalThis.fetch = previousFetch
    resetPendingLogins()
    setCredentialStorePlatformForTests(null)
    if (diskDiscoveryWasEnabled) enableDiskProfileDiscovery()
    else resetDiskProfileDiscovery()
    if (previousConfig === undefined) delete process.env.MERIDIAN_CONFIG_DIR
    else process.env.MERIDIAN_CONFIG_DIR = previousConfig
    if (previousClaudeConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = previousClaudeConfig
    rmSync(root, { recursive: true, force: true })
  }
  process.env.MERIDIAN_CONFIG_DIR = join(root, "meridian")
  process.env.CLAUDE_CONFIG_DIR = join(root, "default-claude")
  resetDiskProfileDiscovery()
  setCredentialStorePlatformForTests("linux")
})

afterEach(() => restoreFixture())

function seedExpiredProfile(identity: ProfileIdentity, expiresAt: number) {
  const { id, ...uuidPair } = identity
  const claudeConfigDir = join(root, id)
  const path = join(claudeConfigDir, ".credentials.json")
  const profile = { id, claudeConfigDir }
  const oauth = {
    accessToken: `fixture-${id}-old-access`,
    refreshToken: `fixture-${id}-old-refresh`,
    expiresAt,
    scopes: ["user:inference", "user:profile"],
  }
  mkdirSync(claudeConfigDir)
  writeFileSync(path, JSON.stringify({ claudeAiOauth: oauth }, null, 2) + "\n", { mode: 0o600 })
  rememberOrganization(id, { ...sharedDisplayIdentity, ...uuidPair }, expiresAt, {
    storeKey: createPlatformCredentialStore(profile).refreshKey,
    accessToken: oauth.accessToken,
  })
  return { profile, path, oauth, before: readFileSync(path) }
}

type SeededProfile = ReturnType<typeof seedExpiredProfile>

function accountProfile(identity: ProviderIdentity): Response {
  return Response.json({
    account: { uuid: identity.accountUuid, email: sharedDisplayIdentity.email },
    organization: { uuid: identity.organizationUuid, name: sharedDisplayIdentity.name, organization_type: "claude_max" },
  })
}

function mockGrantFor(account: string, profileResponse: () => Response, tokenIdentity?: ProviderIdentity) {
  const issued = {
    accessToken: `fixture-${account}-new-access`,
    refreshToken: `fixture-${account}-new-refresh`,
    expiresAt: now + 3_600_000,
  }
  const fetchFn: typeof fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const request = input instanceof Request ? new Request(input, init) : new Request(input.toString(), init)
      if (request.url === OAUTH_TOKEN_URL && request.method === "POST") {
        const grant: unknown = await request.json()
        if (typeof grant !== "object" || grant === null || !("grant_type" in grant) || !("code" in grant)
          || grant.grant_type !== "authorization_code" || grant.code !== authorizationCode) {
          return Response.json({ error: "invalid_grant" }, { status: 400 })
        }
        return Response.json({
          access_token: issued.accessToken,
          refresh_token: issued.refreshToken,
          expires_at: issued.expiresAt,
          scope: "user:inference user:profile",
          ...(tokenIdentity ? {
            account: { uuid: tokenIdentity.accountUuid },
            organization: { uuid: tokenIdentity.organizationUuid },
          } : {}),
        })
      }
      if (request.url === "https://api.anthropic.com/api/oauth/profile" && request.method === "GET") {
        return request.headers.get("authorization") === `Bearer ${issued.accessToken}`
          ? profileResponse()
          : new Response(null, { status: 401 })
      }
      throw new Error(`Unexpected fixture request: ${request.method} ${request.url}`)
    },
    { preconnect: () => { throw new Error("Unexpected fixture preconnect") } },
  )
  globalThis.fetch = fetchFn
  return { fetchFn, issued }
}

async function completeRenewal(profiles: SeededProfile["profile"][], fetchFn: typeof fetch, mode: "paste" | "redirect" = "paste") {
  const started = startProfileLogin({
    profiles,
    profileId: accountA.id,
    hostHeader: mode === "redirect" ? "localhost:3456" : "meridian.example.invalid",
    now,
  })
  if (!started.ok) throw new Error(`Fixture login did not start: ${started.code}`)
  const state = new URL(started.authorizeUrl).searchParams.get("state")
  if (!state) throw new Error("Fixture login has no OAuth state")
  const completion = mode === "paste"
    ? await completeProfileLogin({ loginId: started.loginId, input: authorizationCode, fetchFn, now })
    : await completeProfileLoginFromCallback({ state, code: authorizationCode, fetchFn, now })
  return { completion, status: getProfileLoginStatus(started.loginId, now) }
}

it.each(["paste", "redirect"] as const)("via %s, renews the verified account without overwriting the requested profile", async mode => {
  const a = seedExpiredProfile(accountA, now - 120_000)
  const b = seedExpiredProfile(accountB, now - 60_000)
  const { fetchFn, issued } = mockGrantFor("b", () => accountProfile(accountB))

  const result = await completeRenewal([a.profile, b.profile], fetchFn, mode)

  const storedInB = await createPlatformCredentialStore(b.profile).read()
  const rerouted = {
    profileId: b.profile.id,
    requestedProfileId: a.profile.id,
    warning: expect.stringMatching(/\S/),
  }
  expect({
    ...result,
    aUnchanged: readFileSync(a.path).equals(a.before),
    bUnchanged: readFileSync(b.path).equals(b.before),
    bOAuth: storedInB?.claudeAiOauth,
  }).toMatchObject({
    completion: { ok: true, ...rerouted },
    status: { status: "completed", ...rerouted },
    aUnchanged: true,
    bUnchanged: false,
    bOAuth: issued,
  })
})

it("renews the requested profile when its credential and the new grant attest the same account", async () => {
  const a = seedExpiredProfile(accountA, now - 120_000)
  const b = seedExpiredProfile(accountB, now - 60_000)
  const { fetchFn, issued } = mockGrantFor("a", () => accountProfile(accountA))

  const result = await completeRenewal([a.profile, b.profile], fetchFn)

  expect(result).toEqual({
    completion: { ok: true, profileId: a.profile.id },
    status: { status: "completed", profileId: a.profile.id },
  })
  const storedInA = await createPlatformCredentialStore(a.profile).read()
  expect(storedInA?.claudeAiOauth).toMatchObject(issued)
  expect(readFileSync(b.path)).toEqual(b.before)
})

const refusals = [
  { reason: "unmatched account and organization", response: () => accountProfile(otherAccount), code: "renewal_identity_mismatch" },
  {
    reason: "matching email, organization name, and account UUID but a different organization UUID",
    response: () => accountProfile({ ...accountA, organizationUuid: otherAccount.organizationUuid }),
    code: "renewal_identity_mismatch",
  },
  {
    reason: "two other profiles holding the verified account",
    response: () => accountProfile(accountB),
    extraProfile: { ...accountB, id: "account-b-duplicate" },
    code: "renewal_identity_ambiguous",
  },
  {
    reason: "disagreement between the fresh token and profile account UUIDs",
    response: () => accountProfile(accountA),
    tokenIdentity: { ...accountA, accountUuid: accountB.accountUuid },
    code: "renewal_identity_unverified",
  },
  {
    reason: "disagreement between the fresh token and profile organization UUIDs",
    response: () => accountProfile(accountA),
    tokenIdentity: { ...accountA, organizationUuid: accountB.organizationUuid },
    code: "renewal_identity_unverified",
  },
  {
    reason: "a known requested-account mismatch with only a historical match for the alternative",
    response: () => accountProfile(accountB),
    staleAlternative: true,
    code: "renewal_identity_mismatch",
  },
]

it.each(refusals)("leaves every credential untouched on $reason", async scenario => {
  const a = seedExpiredProfile(accountA, now - 120_000)
  const b = seedExpiredProfile(accountB, now - 60_000)
  if (scenario.staleAlternative) {
    writeFileSync(b.path, JSON.stringify({ claudeAiOauth: { ...b.oauth, accessToken: "fixture-b-replaced-expired-bearer" } }))
  }
  const profiles = [a, { ...b, before: readFileSync(b.path) }]
  if (scenario.extraProfile) profiles.push(seedExpiredProfile(scenario.extraProfile, now - 30_000))
  const { response, code, tokenIdentity } = scenario
  const { fetchFn } = mockGrantFor("refused", response, tokenIdentity)

  const result = await completeRenewal(profiles.map(item => item.profile), fetchFn)

  expect({
    ...result,
    changedProfiles: profiles.filter(item => !readFileSync(item.path).equals(item.before)).map(item => item.profile.id),
  }).toMatchObject({
    changedProfiles: [],
    completion: { ok: false, code },
    status: { status: "failed", profileId: accountA.id, code },
  })
})

async function expectRenewedAsRequested(profiles: SeededProfile[], fetchFn: typeof fetch, issued: { accessToken: string }) {
  const [a, ...others] = profiles
  const result = await completeRenewal(profiles.map(item => item.profile), fetchFn)
  expect(result).toEqual({
    completion: { ok: true, profileId: a!.profile.id },
    status: { status: "completed", profileId: a!.profile.id },
  })
  expect((await createPlatformCredentialStore(a!.profile).read())?.claudeAiOauth.accessToken).toBe(issued.accessToken)
  for (const other of others) expect(readFileSync(other.path)).toEqual(other.before)
}

const unverifiedFresh = [
  { reason: "unavailable fresh identity", response: () => new Response(null, { status: 503 }) },
  { reason: "malformed fresh identity", response: () => Response.json({ account: { uuid: accountA.accountUuid }, organization: { uuid: 123 } }) },
]

it.each(unverifiedFresh)("renews the requested profile on $reason, since nothing proves a different account", async ({ response }) => {
  const profiles = [seedExpiredProfile(accountA, now - 120_000), seedExpiredProfile(accountB, now - 60_000)]
  const { fetchFn, issued } = mockGrantFor("a", response)
  await expectRenewedAsRequested(profiles, fetchFn, issued)
})

it("renews from the profile's last known account when its stored bearer is no longer the one that record was read for", async () => {
  const a = seedExpiredProfile(accountA, now - 120_000)
  writeFileSync(a.path, JSON.stringify({ claudeAiOauth: { ...a.oauth, accessToken: "fixture-different-expired-bearer" } }))
  const { fetchFn, issued } = mockGrantFor("a", () => accountProfile(accountA))
  await expectRenewedAsRequested([{ ...a, before: readFileSync(a.path) }], fetchFn, issued)
})

it("renews an expired login whose organization record carries no credential binding (copied from another machine)", async () => {
  const a = seedExpiredProfile(accountA, now - 120_000)
  const file = join(root, "meridian", "organizations.json")
  const records = JSON.parse(readFileSync(file, "utf-8")) as Record<string, Record<string, unknown>>
  delete records[accountA.id]!["credentialBinding"]
  writeFileSync(file, JSON.stringify(records))
  const { fetchFn, issued } = mockGrantFor("a", () => accountProfile(accountA))
  await expectRenewedAsRequested([a], fetchFn, issued)
})

it("renews the requested profile when nothing is known about its account and no other profile holds the new one", async () => {
  const a = seedExpiredProfile(accountA, now - 120_000)
  const b = seedExpiredProfile(accountB, now - 60_000)
  rmSync(join(root, "meridian", "organizations.json"))
  const { fetchFn, issued } = mockGrantFor("a", () => accountProfile(otherAccount))
  await expectRenewedAsRequested([a, b], fetchFn, issued)
})

it.each(["credential", "configured directory"] as const)("leaves all stores intact when the matched profile's %s changes during exchange", async change => {
  const a = seedExpiredProfile(accountA, now - 120_000)
  const credentialMark = now - 60_000
  const b = seedExpiredProfile(accountB, credentialMark)
  const moved = seedExpiredProfile({ ...accountB, id: "account-b-moved" }, now - 30_000)
  const profiles = [a.profile, b.profile]
  const replacement = JSON.stringify({ claudeAiOauth: {
    accessToken: "fixture-concurrent-access",
    refreshToken: "fixture-concurrent-refresh",
    expiresAt: credentialMark,
  } })
  const { fetchFn } = mockGrantFor("b", () => {
    if (change === "credential") writeFileSync(b.path, replacement)
    else profiles[1] = { id: b.profile.id, claudeConfigDir: moved.profile.claudeConfigDir }
    return accountProfile(accountB)
  })

  const result = await completeRenewal(profiles, fetchFn)

  expect({
    ...result,
    requestedUnchanged: readFileSync(a.path).equals(a.before),
    originalPreserved: readFileSync(b.path).equals(change === "credential" ? Buffer.from(replacement) : b.before),
    movedUnchanged: readFileSync(moved.path).equals(moved.before),
  }).toMatchObject({
    requestedUnchanged: true,
    originalPreserved: true,
    movedUnchanged: true,
    completion: { ok: false, code: "renewal_target_changed" },
    status: { status: "failed", profileId: accountA.id, code: "renewal_target_changed" },
  })
})
