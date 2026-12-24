/**
 * Credentialless HTTP gate for the four profile-expiry fields and the five
 * login-history fields on GET /profiles/list. Credential stores and native/SDK/network boundaries are
 * injected; this does not prove real Keychain, file-store, provider or client
 * operation.
 */
import assert from "node:assert/strict"
import * as childProcess from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, it, mock, spyOn } from "bun:test"
import type { ClaudeAuthStatus } from "../proxy/models"
import type { ProfileConfig } from "../proxy/profiles"
import type { CredentialStore, CredentialsFile } from "../proxy/tokenRefresh"

const selfPath = fileURLToPath(import.meta.url)
const scenarios = [
  "stores",
  "isolation",
  "presence",
  "timestamps",
  "warning",
  "replacement",
  "single-snapshot",
  "provenance",
  "provider-evidence",
  "cli-pending",
  "cli-pending-precedence",
  "cli-grace",
  "history",
] as const
type Scenario = (typeof scenarios)[number]

function isScenario(value: string | undefined): value is Scenario {
  return typeof value === "string" && (scenarios as readonly string[]).includes(value)
}

interface WorkerSummary {
  result: string
  scenario: Scenario
  requests: number
  assertions: number
  nativeCalls: number
  sdkCalls: number
  networkCalls: number
  storeReads: number
  backend: string
  actualNative: boolean
  actualProvider: boolean
}

interface StoreState {
  value: CredentialsFile | null
  reads: number
  throws: boolean
  reader?: (count: number) => CredentialsFile | null
  store: CredentialStore
}

interface CacheState {
  lastCheckedAt: number
  lastSuccessAt: number
  isFailure: boolean
  providerUnreachable: boolean
  revalidating?: true
}

interface FetchApp {
  fetch: (request: Request) => Response | Promise<Response>
}

const arg = process.argv[2]

if (!isScenario(arg)) {
  it("the four profile expiry fields preserve HTTP identity, auth and credential boundaries", async () => {
    const controls: Array<{ scenario: Scenario; exit: number; result?: WorkerSummary }> = []
    for (const name of scenarios) {
      const child = Bun.spawn([process.execPath, selfPath, name], {
        env: { ...process.env }, stdout: "pipe", stderr: "pipe",
      })
      const timer = setTimeout(() => child.kill(), 20_000)
      try {
        const [stdout, stderr, exit] = await Promise.all([
          new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
        ])
        expect({ scenario: name, exit, stderr }).toEqual({ scenario: name, exit: 0, stderr: "" })
        const result = JSON.parse(stdout) as WorkerSummary
        controls.push({ scenario: name, exit, result })
      } finally {
        clearTimeout(timer)
      }
    }
    expect(controls).toHaveLength(scenarios.length)
    const assertions = controls.reduce((total, control) => total + (control.result?.assertions ?? 0), 0)
    expect(assertions).toBeGreaterThan(100)
    expect(
      controls.every(
        control =>
          control.exit === 0
          && control.result?.result === "PASS"
          && control.result.actualNative === false
          && control.result.actualProvider === false
          && control.result.nativeCalls === 0
          && control.result.sdkCalls === 0
          && control.result.networkCalls === 0,
      ),
    ).toBe(true)
  }, 40_000)
} else {
  const scenario: Scenario = arg
  const root = mkdtempSync(join(tmpdir(), "meridian-profile-expiry-"))
  const originalFetch = globalThis.fetch
  const restores: Array<() => void> = []
  let settleHistoryWrites: (() => Promise<void>) | undefined
  let assertions = 0
  let requests = 0
  let nativeCalls = 0
  let sdkCalls = 0
  let networkCalls = 0
  const check = (condition: unknown, message: string) => { assertions++; assert(condition, message) }
  const equal = (actual: unknown, expected: unknown, message: string) => { assertions++; assert.deepEqual(actual, expected, message) }
  try {
    for (const key of Object.keys(process.env)) {
      if (/^(MERIDIAN_|CLAUDE_PROXY_|CLAUDE_|ANTHROPIC_)/.test(key)) delete process.env[key]
    }
    Object.assign(process.env, {
      MERIDIAN_CONFIG_DIR: join(root, "config"),
      MERIDIAN_SESSION_DIR: join(root, "sessions"),
      MERIDIAN_DESIGN_TOKEN_PATH: join(root, "design-token.json"),
      MERIDIAN_TELEMETRY_PERSIST: "0",
      MERIDIAN_NO_UPDATE_CHECK: "1",
      MERIDIAN_CREDENTIALS_READONLY: "1",
    })
    // A file lock names its owner by OS identity, read once per process with
    // native commands on macOS. Not what this gate is about: read it first.
    ;(await import("../proxy/session/processIncarnation")).captureProcessIncarnation()
    const refuseNative = () => { nativeCalls++; throw new Error("Unexpected native command in mock-store HTTP gate") }
    mock.module("node:child_process", () => ({
      ...childProcess,
      exec: refuseNative,
      execSync: refuseNative,
      execFile: refuseNative,
      execFileSync: refuseNative,
      fork: refuseNative,
      spawn: refuseNative,
      spawnSync: refuseNative,
    }))
    globalThis.fetch = Object.assign(
      (): Promise<Response> => { networkCalls++; throw new Error("Unexpected external request in mock-store HTTP gate") },
      { preconnect: originalFetch.preconnect },
    )
    // Source build provenance normally probes git during import. That unrelated
    // boundary is a fixed fixture here so the native-command trap stays strict.
    mock.module("../proxy/buildRuntime", () => ({
      buildRuntime: { local: false, info: () => ({ version: "synthetic", source: "npm" }), status: () => ({ state: "unknown" }) },
    }))
    const { setLoggerMock } = await import("./loggerMock")
    setLoggerMock(() => ({ claudeLog: () => {}, withClaudeLogContext: (_context: unknown, fn: () => unknown) => fn() }))
    const { setSdkMock } = await import("./sdkMock")
    setSdkMock(() => ({
      query: () => { sdkCalls++; throw new Error("Profile metadata must not query a model") },
      createSdkMcpServer: () => ({}),
      tool: () => ({}),
    }), "profile-expiry-fields-gate")
    const models = await import("../proxy/models")
    const tokens = await import("../proxy/tokenRefresh")
    const organizations = await import("../proxy/organizationName")
    const clock = Date.UTC(2026, 9, 4, 12)
    const DAY = 86_400_000
    const HOUR = 3_600_000
    const clockSpy = spyOn(Date, "now").mockReturnValue(clock)
    restores.push(() => clockSpy.mockRestore())
    const statusById = new Map<string, ClaudeAuthStatus | null>()
    const cacheById = new Map<string, CacheState>()
    const stores = new Map<string, StoreState>()
    const requestedStores: string[] = []
    const authSpy = spyOn(models, "getClaudeAuthStatusAsync").mockImplementation(async (id?: string) =>
      statusById.has(id ?? "default") ? statusById.get(id ?? "default") ?? null : { loggedIn: true })
    const cacheSpy = spyOn(models, "getAuthCacheInfo").mockImplementation((id?: string) =>
      cacheById.get(id ?? "default") ?? { lastCheckedAt: clock - 1000, lastSuccessAt: clock - 1000, isFailure: false, providerUnreachable: false })
    const storeSpy = spyOn(tokens, "createPlatformCredentialStore").mockImplementation(options => {
      const dir = options?.claudeConfigDir ?? "default"
      requestedStores.push(dir)
      const registered = stores.get(dir)
      check(Boolean(registered), "Profile selected an unregistered credential store")
      return registered!.store
    })
    const organizationSpy = spyOn(organizations, "refreshOrganizationNameSoon").mockImplementation(() => {})
    restores.push(
      () => authSpy.mockRestore(),
      () => cacheSpy.mockRestore(),
      () => storeSpy.mockRestore(),
      () => organizationSpy.mockRestore(),
    )
    const { createProxyServer } = await import("../proxy/server")
    const { settleAuthLifecycleWrites } = await import("../proxy/authLifecycle")
    settleHistoryWrites = settleAuthLifecycleWrites
    const { resetActiveProfile } = await import("../proxy/profiles")
    const expiryFields = ["refreshTokenExpiresAt", "daysUntilRenewal", "renewalRequiredSoon", "accessTokenExpiresAt"] as const
    const historyFields = ["authObtainedAt", "authObtainedVia", "lastRefreshAt", "firstUnauthedAt", "unauthedReason"] as const
    // Duplicate-account, post-sign-in and forced-activation status (see the API
    // contract), reported for every profile.
    const statusFields = ["duplicateOf", "duplicateBasis", "factsRefresh", "forced"] as const
    // Account identity cached for the profile catalog, and which credential serves the profile
    // (its own, a pushed access token, or none), reported for every profile.
    const catalogFields = ["accountUuid", "organizationUuid", "credentialSource"] as const
    const baseFields = [
      "id", "type", "isActive", "email", "subscriptionType", "organizationName", "cvpAccess", "rateLimitTier",
      "seatTier", "allowance", "allowanceWeight", "planLabel", "accountType", "planName", "loggedIn", "loginState",
      "lastCheckedAt", "lastSuccessAt", "authProvenance", "credentialDir", "renewalUnsaved",
    ]
    const credential = (
      deadline: unknown = clock + 2 * DAY,
      accessExpiry: unknown = clock + HOUR,
      accessToken = "synthetic-access",
      refreshToken = "synthetic-refresh",
    ): CredentialsFile => {
      const file: CredentialsFile = {
        claudeAiOauth: {
          accessToken,
          refreshToken,
          expiresAt: clock + HOUR,
          subscriptionType: "max",
          rateLimitTier: "default_claude_max_20x",
        },
      }
      if (accessExpiry === undefined) Reflect.deleteProperty(file.claudeAiOauth, "expiresAt")
      else Reflect.set(file.claudeAiOauth, "expiresAt", accessExpiry)
      if (deadline !== undefined) Reflect.set(file.claudeAiOauth, "refreshTokenExpiresAt", deadline)
      return file
    }
    const emptyCredentialsObject = (): CredentialsFile => {
      const file = credential()
      Reflect.deleteProperty(file, "claudeAiOauth")
      return file
    }
    const fixture = (name: string, value: CredentialsFile | null = credential()) => {
      const dir = name === "default" ? "default" : join(root, name)
      const state: StoreState = {
        value,
        reads: 0,
        throws: false,
        reader: undefined,
        store: {
          refreshKey: `mock-store:${dir}`,
          read: async () => {
            state.reads++
            if (state.throws) throw new Error("Synthetic store unavailable")
            return state.reader ? state.reader(state.reads) : state.value
          },
          write: async () => { throw new Error("Profile metadata must not write credentials") },
        },
      }
      stores.set(dir, state)
      return { dir, state }
    }
    const profile = (id: string, dir: string, extras: Partial<ProfileConfig> = {}): ProfileConfig => ({
      id,
      type: "claude-max",
      ...(dir !== "default" ? { claudeConfigDir: dir } : {}),
      ...extras,
    })
    const open = (profiles: ProfileConfig[]): FetchApp => {
      resetActiveProfile()
      return createProxyServer({ profiles, defaultProfile: profiles[0]!.id, silent: true }).app
    }
    const list = async (app: FetchApp, profiles: ProfileConfig[]): Promise<Array<Record<string, unknown>>> => {
      requests++
      const response = await app.fetch(new Request("http://localhost/profiles/list"))
      equal(response.status, 200, "Profile list route failed")
      const raw = await response.text()
      check(!/synthetic-access|synthetic-refresh/.test(raw), "Profile response leaked credential values")
      const body = JSON.parse(raw) as { profiles: Array<Record<string, unknown>>; activeProfile: string }
      equal(body.profiles.map(item => item.id), profiles.map(item => item.id), "Profile identity/order changed")
      equal(body.activeProfile, profiles[0]!.id, "Active profile identity changed")
      for (let i = 0; i < profiles.length; i++) {
        const item = body.profiles[i]!
        const input = profiles[i]!
        for (const field of expiryFields) check(Object.hasOwn(item, field), `Four-field expiry contract missing ${field}`)
        for (const field of historyFields) check(Object.hasOwn(item, field), `Login history field ${field} missing`)
        equal(
          Object.keys(item).sort(),
          [...baseFields, ...expiryFields, ...historyFields, ...statusFields, ...catalogFields, ...(input.aliases ? ["aliases"] : [])].sort(),
          "Profile response changed fields beyond the expiry (four), login history (five), #1446 duplicate/factsRefresh (three) and catalog/credential-source (three) additions",
        )
        equal(item.type, input.type ?? "claude-max", "Existing profile type changed")
        equal(item.isActive, i === 0, "Existing active-profile flag changed")
        if (input.aliases) equal(item.aliases, input.aliases, "Existing aliases changed")
      }
      const history = join(root, "config", "auth-lifecycle.json")
      check(!existsSync(history) || !/synthetic-access|synthetic-refresh/.test(readFileSync(history, "utf8")),
        "Login history persisted credential values")
      return body.profiles
    }
    const facts = (item: Record<string, unknown>, deadline: unknown, accessExpiry: unknown, warnDays = 3) => {
      const known = typeof deadline === "number" && Number.isFinite(deadline) && deadline > 0 && deadline <= 8.64e15
      const accessKnown = typeof accessExpiry === "number" && Number.isFinite(accessExpiry) && accessExpiry > 0 && accessExpiry <= 8.64e15
      // JSON serializes the ceil of a sub-day past expiry (-0) as ordinary 0.
      const rounded = known ? Math.ceil((deadline - clock) / DAY) : null
      const days = Object.is(rounded, -0) ? 0 : rounded
      equal(
        expiryFields.map(field => item[field]),
        [known ? deadline : null, days, Boolean(known && days !== null && days <= warnDays), accessKnown ? accessExpiry : null],
        "Current stored expiry facts were not reported together",
      )
    }

    if (scenario === "stores") {
      const own = fixture("own", credential(clock + 9 * DAY, clock + HOUR))
      const shared = fixture("shared", credential(clock + 2 * DAY, clock + 2 * HOUR))
      const defaultStore = fixture("default", credential(clock + 5 * DAY, clock + 3 * HOUR))
      const profiles = [
        profile("own", own.dir, { aliases: ["former-own"] }),
        profile("shared-a", shared.dir),
        profile("shared-b", shared.dir),
        profile("default", defaultStore.dir),
      ]
      // Advance time during credential enrichment, after the response clock
      // was captured, without depending on how often routing reads the clock.
      const app = open(profiles)
      clockSpy.mockClear()
      clockSpy.mockImplementation(() => (requestedStores.length === 0 ? clock : clock + 10 * DAY))
      const items = await list(app, profiles)
      check(clockSpy.mock.results.some(result => result.value === clock + 10 * DAY), "Profile enrichment did not read the advanced clock")
      clockSpy.mockReturnValue(clock)
      facts(items[0]!, clock + 9 * DAY, clock + HOUR)
      facts(items[1]!, clock + 2 * DAY, clock + 2 * HOUR)
      facts(items[2]!, clock + 2 * DAY, clock + 2 * HOUR)
      facts(items[3]!, clock + 5 * DAY, clock + 3 * HOUR)
      equal(requestedStores, [own.dir, shared.dir, shared.dir, "default"], "Profiles did not resolve their own/shared/default store")
      for (const item of items) equal([item.loggedIn, item.authProvenance], [true, "live"], "Expiry metadata changed existing authentication")
      equal(items.map(item => item.credentialDir), [own.dir, shared.dir, shared.dir, null], "Credential-sharing identity changed")
    } else if (scenario === "isolation") {
      const profiles: ProfileConfig[] = [
        { id: "api", type: "api", apiKey: "synthetic-api-key" },
        { id: "setup", type: "oauth-token", oauthToken: "synthetic-setup-token" },
        { id: "inferred-setup", oauthToken: "synthetic-setup-token" },
      ]
      const items = await list(open(profiles), profiles)
      for (const item of items) {
        facts(item, undefined, undefined)
        equal(item.loggedIn, true, "Unrelated stored grant demoted supplied credentials")
        equal(item.credentialDir, null, "Supplied credential became shareable native state")
      }
      equal(requestedStores, [], "API/setup-token metadata accessed a native credential store")
      statusById.set("api", { loggedIn: false })
      const second = await list(open(profiles), profiles)
      equal(second[0]!.loggedIn, false, "Absent expiry facts made an unauthenticated API profile healthy")
      equal(requestedStores, [], "API/setup-token negative control accessed a native store")
    } else if (scenario === "presence") {
      const cases: Array<[string, CredentialsFile | null, boolean, boolean]> = [
        ["null", null, false, true],
        ["throws", null, true, true],
        ["empty", { claudeAiOauth: { accessToken: "", refreshToken: "synthetic-refresh", expiresAt: 0 } }, false, false],
        ["no-oauth", emptyCredentialsObject(), false, false],
      ]
      for (const [name, value, throws, expected] of cases) {
        const { dir, state } = fixture(name, value)
        state.throws = throws
        const profiles = [profile(name, dir)]
        const [item] = await list(open(profiles), profiles)
        equal(item!.loggedIn, expected, "Unknown stored state was confused with a successfully empty credential")
        equal(item!.authProvenance, "live", "Store observation changed auth-status provenance")
        facts(item!, undefined, undefined)
      }
    } else if (scenario === "timestamps") {
      const { dir, state } = fixture("timestamps")
      const profiles = [profile("timestamps", dir)]
      const app = open(profiles)
      for (const value of [
        undefined, null, "1791115200000", NaN, Infinity, -Infinity, 1e100, 8.64e15 + 1, 0, -1,
        clock - HOUR, clock + HOUR, clock + HOUR + 0.25, 8.64e15,
      ]) {
        state.value = credential(value, value)
        if (value === undefined) {
          Reflect.deleteProperty(state.value.claudeAiOauth, "refreshTokenExpiresAt")
          Reflect.deleteProperty(state.value.claudeAiOauth, "expiresAt")
        }
        const [item] = await list(app, profiles)
        facts(item!, value, value)
        equal(item!.loggedIn, true, "Timestamp metadata changed usable-token presence")
        equal(item!.authProvenance, "live", "Timestamp metadata changed auth provenance")
      }
    } else if (scenario === "warning") {
      const { dir, state } = fixture("warning")
      const profiles = [profile("warning", dir)]
      const app = open(profiles)
      const cases: Array<[number, number]> = [
        [3, 3], [3 + 1 / DAY, 3], [2.5, 2.5], [2, 2.5], [0.5, 0],
        [0, 0], [-0.5, 0], [-1, 0], [1, 1.5], [1.5, 1.5],
      ]
      for (const [days, warnDays] of cases) {
        process.env.MERIDIAN_AUTH_RENEWAL_WARN_DAYS = String(warnDays)
        state.value = credential(clock + days * DAY, clock + HOUR)
        const [item] = await list(app, profiles)
        facts(item!, clock + days * DAY, clock + HOUR, warnDays)
        equal(item!.loggedIn, true, "Expired renewal metadata marked a serving account logged out")
      }
    } else if (scenario === "replacement") {
      const { dir, state } = fixture("replacement", credential(clock + 29 * DAY))
      const profiles = [profile("stable", dir, { aliases: ["stable-old-name"] })]
      const app = open(profiles)
      for (const days of [29, 28, 28, 30, undefined] as const) {
        state.value = credential(days === undefined ? undefined : clock + days * DAY, clock + 2 * HOUR)
        if (days === undefined) Reflect.deleteProperty(state.value.claudeAiOauth, "refreshTokenExpiresAt")
        const [item] = await list(app, profiles)
        facts(item!, days === undefined ? undefined : clock + days * DAY, clock + 2 * HOUR)
        equal(
          [item!.loggedIn, item!.authProvenance, item!.credentialDir],
          [true, "live", dir],
          "Credential replacement changed authentication or stable profile identity",
        )
      }
    } else if (scenario === "single-snapshot") {
      const { dir, state } = fixture("snapshot", credential(clock + 29 * DAY))
      const profiles = [profile("snapshot", dir)]
      await tokens.getStoredPlanFields(state.store)
      state.reads = 0
      state.reader = count =>
        count === 1
          ? credential(clock + 2 * DAY, clock + HOUR)
          : credential(clock + 30 * DAY, clock + 2 * HOUR, "")
      const [item] = await list(open(profiles), profiles)
      equal(state.reads, 1, "Presence and the two expiries were read from different stored snapshots")
      facts(item!, clock + 2 * DAY, clock + HOUR)
      equal(item!.loggedIn, true, "A second store read demoted the first available snapshot")
    } else if (scenario === "provenance") {
      const cases: Array<[string, ClaudeAuthStatus | null, CacheState, boolean | null, string, string]> = [
        ["live-out", { loggedIn: false }, { lastCheckedAt: clock, lastSuccessAt: 0, isFailure: false, providerUnreachable: false }, false, "live", "needs_login"],
        ["cached", { loggedIn: true }, { lastCheckedAt: clock, lastSuccessAt: clock - HOUR, isFailure: true, providerUnreachable: false }, true, "cached", "unverified"],
        ["never", null, { lastCheckedAt: clock, lastSuccessAt: 0, isFailure: true, providerUnreachable: false }, null, "never", "unverified"],
      ]
      for (const [name, auth, cache, loggedIn, provenance, loginState] of cases) {
        const { dir } = fixture(name, credential(clock - HOUR, clock + HOUR))
        statusById.set(name, auth)
        cacheById.set(name, cache)
        const profiles = [profile(name, dir)]
        const [item] = await list(open(profiles), profiles)
        equal([item!.loggedIn, item!.authProvenance, item!.loginState], [loggedIn, provenance, loginState], "Expiry fields replaced existing auth evidence")
        equal(
          [item!.lastCheckedAt, item!.lastSuccessAt],
          [cache.lastCheckedAt, cache.lastSuccessAt || null],
          "Existing auth check timestamps changed",
        )
        facts(item!, clock - HOUR, clock + HOUR)
      }
    } else if (scenario === "provider-evidence") {
      const { fetchOAuthUsage } = await import("../proxy/oauthUsage")
      const { noteAuthLogin, noteRefreshRejected } = await import("../proxy/authLifecycle")
      const defaults = { lastCheckedAt: clock, lastSuccessAt: clock, isFailure: true, providerUnreachable: false }
      const { dir, state } = fixture("provider-evidence")
      const profiles = [profile("provider-evidence", dir)]
      const id = profiles[0]!.id
      const app = open(profiles)
      check(await fetchOAuthUsage({
        profileId: id, store: state.store, force: true,
        fetchImpl: async () => Response.json({ five_hour: { utilization: 10, resets_at: new Date(clock + HOUR).toISOString() } }),
      }), "Synthetic provider did not accept the stored access token")

      const afterCliCacheExpires = clock + 61_000
      clockSpy.mockReturnValue(afterCliCacheExpires)
      cacheById.set(id, { ...defaults, isFailure: false, revalidating: true })
      await tokens.getStoredPlanFields(state.store)
      const readsBefore = state.reads
      const [pending] = await list(app, profiles)
      equal(state.reads - readsBefore, 1, "Auth evidence caused another credential-store read")
      equal([pending?.loginState, pending?.loggedIn, pending?.authProvenance], ["authenticated", true, "cached"],
        "The active CLI recheck discarded fresh provider proof for the same credential")

      cacheById.set(id, defaults)
      statusById.set(id, null)
      const [failed] = await list(app, profiles)
      equal([failed?.loginState, failed?.loggedIn, failed?.authProvenance], ["authenticated", true, "never"],
        "A failed CLI check without a previous answer hid current provider proof")

      statusById.set(id, { loggedIn: false })
      cacheById.set(id, { ...defaults, isFailure: false, lastCheckedAt: clock + 62_000 })
      const [refused] = await list(app, profiles)
      equal(refused?.loginState, "needs_login", "Older usage proof masked a definitive negative CLI answer")
      cacheById.set(id, defaults)
      const [rememberedNegative] = await list(app, profiles)
      equal([rememberedNegative?.loginState, rememberedNegative?.loggedIn], ["unverified", null],
        "Old usage proof overrode a remembered negative, or the negative became a logout again")

      statusById.set(id, null)
      cacheById.set(id, { ...defaults, providerUnreachable: true })
      const [unreachable] = await list(app, profiles)
      equal(unreachable?.loginState, "provider_unreachable", "Provider proof hid a classified connection failure")
      cacheById.set(id, defaults)

      state.value = credential(clock + 2 * DAY, clock + HOUR, "synthetic-access-replaced")
      const [replaced] = await list(app, profiles)
      equal(replaced?.loginState, "unverified", "A different access token inherited proof even though its expiry and grant stayed the same")
      state.value = null
      const [unreadable] = await list(app, profiles)
      equal(unreadable?.loginState, "unverified", "Usage without a known current credential became live proof")
      state.value = credential(clock + 2 * DAY, clock + HOUR, "")
      const [cleared] = await list(app, profiles)
      equal(cleared?.loginState, "needs_login", "Old usage hid confirmed credential absence")

      state.value = credential(clock + 2 * DAY, clock + HOUR)
      clockSpy.mockReturnValue(clock + 5 * 60_000)
      const [stale] = await list(app, profiles)
      equal(stale?.loginState, "unverified", "Historical usage proof outlived its freshness bound")
      clockSpy.mockReturnValue(clock + 70_000)
      await noteAuthLogin(state.store.refreshKey, { at: clock, refreshToken: "synthetic-refresh" })
      await noteRefreshRejected(state.store.refreshKey, { at: clock + 62_000, refreshToken: "synthetic-refresh" })
      state.value = credential(clock + 2 * DAY, clock + 65_000)
      const [expired] = await list(app, profiles)
      equal(expired?.loginState, "needs_login", "Provider proof hid a confirmed renewal rejection past access expiry")
    } else if (scenario === "cli-pending") {
      tokens.setCredentialStorePlatformForTests("linux")
      const id = "cli-pending"
      const { dir } = fixture(id)
      const profiles = [profile(id, dir)]
      const app = open(profiles)
      const answered = { lastCheckedAt: clock, lastSuccessAt: clock, isFailure: false, providerUnreachable: false }
      const pending = { ...answered, revalidating: true } as const
      cacheById.set(id, pending)
      const [unobserved] = await list(app, profiles)
      equal(unobserved?.loginState, "unverified", "A remembered answer without a verified display observation earned grace")
      cacheById.set(id, answered)
      await list(app, profiles)

      clockSpy.mockReturnValue(clock + 104_999)
      cacheById.set(id, pending)
      const [refreshing] = await list(app, profiles)
      equal([refreshing?.loginState, refreshing?.loggedIn, refreshing?.authProvenance, refreshing?.lastSuccessAt],
        ["authenticated", true, "cached", clock], "A file-backed profile discarded the verified positive during a pending refresh")

      const failure = { ...answered, isFailure: true, lastCheckedAt: clock + 105_000 }
      clockSpy.mockReturnValue(clock + 105_000)
      cacheById.set(id, failure)
      const [failed] = await list(app, profiles)
      equal([failed?.loginState, failed?.authProvenance], ["unverified", "cached"], "A completed generic failure kept pending-only grace")
      clockSpy.mockReturnValue(clock + 110_000)
      cacheById.set(id, { ...failure, revalidating: true })
      const [retrying] = await list(app, profiles)
      equal(retrying?.loginState, "unverified", "Starting a retry hid a completed generic failure")

      const nextAnswer = { ...answered, lastCheckedAt: clock + 120_000, lastSuccessAt: clock + 120_000 }
      clockSpy.mockReturnValue(nextAnswer.lastSuccessAt)
      cacheById.set(id, nextAnswer)
      await list(app, profiles)
      cacheById.set(id, { ...nextAnswer, revalidating: true })
      clockSpy.mockReturnValue(nextAnswer.lastSuccessAt + 734_999)
      const [withinBound] = await list(app, profiles)
      equal(withinBound?.loginState, "authenticated", "The pending hold did not cover the auth sweep and probe deadline")
      clockSpy.mockReturnValue(nextAnswer.lastSuccessAt + 735_000)
      const [pastBound] = await list(app, profiles)
      equal(pastBound?.loginState, "unverified", "A repeated pending poll extended the original verification's fixed bound")
    } else if (scenario === "cli-pending-precedence") {
      tokens.setCredentialStorePlatformForTests("linux")
      const { noteRefreshRejected } = await import("../proxy/authLifecycle")
      const id = "cli-pending-precedence"
      const expiry = clock + 100_000
      const { dir, state } = fixture(id, credential(clock + 2 * DAY, expiry))
      const profiles = [profile(id, dir)]
      const app = open(profiles)
      const answered = { lastCheckedAt: clock, lastSuccessAt: clock, isFailure: false, providerUnreachable: false }
      cacheById.set(id, answered)
      await list(app, profiles)
      const pending = { ...answered, revalidating: true } as const
      clockSpy.mockReturnValue(clock + 80_000)
      cacheById.set(id, { ...pending, isFailure: true, providerUnreachable: true })
      const [offline] = await list(app, profiles)
      equal(offline?.loginState, "provider_unreachable", "A pending retry hid a classified transport failure")

      cacheById.set(id, pending)
      state.value = credential(clock + 2 * DAY, expiry, "synthetic-access-other")
      const [replaced] = await list(app, profiles)
      equal(replaced?.loginState, "unverified", "The pending check carried an earlier credential's positive")
      state.throws = true
      const [unknown] = await list(app, profiles)
      equal(unknown?.loginState, "unverified", "An unreadable store resurrected the invalidated positive")
      state.throws = false

      const nextAnswer = { ...answered, lastCheckedAt: clock + 81_000, lastSuccessAt: clock + 81_000 }
      clockSpy.mockReturnValue(nextAnswer.lastSuccessAt)
      cacheById.set(id, nextAnswer)
      await list(app, profiles)
      cacheById.set(id, { ...nextAnswer, revalidating: true })
      const [refreshing] = await list(app, profiles)
      equal(refreshing?.loginState, "authenticated", "The invalidation fenced off a newer verified generation")

      clockSpy.mockReturnValue(clock + 90_000)
      await noteRefreshRejected(state.store.refreshKey, { at: clock + 90_000, refreshToken: "synthetic-refresh" })
      const [refused] = await list(app, profiles)
      equal([refused?.loginState, refused?.loggedIn, refused?.unauthedReason], ["unverified", true, "refresh_rejected"],
        "Grace hid a refused renewal or turned it into a logout before access expiry")
      clockSpy.mockReturnValue(expiry)
      const [expired] = await list(app, profiles)
      equal([expired?.loginState, expired?.loggedIn], ["needs_login", false], "A pending refresh hid the expired, rejected login")
    } else if (scenario === "cli-grace") {
      tokens.setCredentialStorePlatformForTests("darwin")
      const id = "cli-grace"
      const { dir, state } = fixture(id)
      const profiles = [profile(id, dir)]
      const app = open(profiles)
      const answered = { lastCheckedAt: clock, lastSuccessAt: clock, isFailure: false, providerUnreachable: false }
      cacheById.set(id, answered)
      const [live] = await list(app, profiles)
      equal(live?.loginState, "authenticated", "The initial positive CLI answer was not reported")

      clockSpy.mockReturnValue(clock + 61_000)
      cacheById.set(id, { ...answered, revalidating: true })
      const [pending] = await list(app, profiles)
      equal([pending?.loginState, pending?.authProvenance, pending?.lastSuccessAt], ["authenticated", "cached", clock],
        "Starting a replacement CLI probe immediately discarded a recent verified login")

      const failure = { ...answered, isFailure: true, lastCheckedAt: clock + 70_000 }
      clockSpy.mockReturnValue(clock + 90_000)
      cacheById.set(id, failure)
      state.throws = true
      const [genericFailure] = await list(app, profiles)
      equal([genericFailure?.loginState, genericFailure?.authProvenance], ["authenticated", "cached"],
        "An unreadable store and generic CLI failure discarded a recent verified login")
      cacheById.set(id, { ...failure, providerUnreachable: true })
      const [outage] = await list(app, profiles)
      equal(outage?.loginState, "provider_unreachable", "Historical CLI proof hid a classified connection failure")
      cacheById.set(id, failure)

      clockSpy.mockReturnValue(clock + 15 * 60_000 - 1)
      const [lateFailure] = await list(app, profiles)
      equal(lateFailure?.loginState, "authenticated", "A failed re-check due at the TTL discarded the verified login at once")
      clockSpy.mockReturnValue(clock + 15 * 60_000)
      const [old] = await list(app, profiles)
      equal(old?.loginState, "unverified", "Remembering a CLI positive extended its original freshness")
      clockSpy.mockReturnValue(clock + 91_000)
      state.throws = false
      state.value = credential(clock + 2 * DAY, clock + HOUR, "synthetic-access-other")
      const [changed] = await list(app, profiles)
      equal(changed?.loginState, "unverified", "A known credential change inherited CLI grace")
      state.throws = true
      const [afterChange] = await list(app, profiles)
      equal(afterChange?.loginState, "unverified", "An unreadable store brought invalidated CLI grace back")

      state.throws = false
      state.value = credential(clock + 2 * DAY, clock + 100_000)
      const nextAnswer = { ...answered, lastCheckedAt: clock + 92_000, lastSuccessAt: clock + 92_000 }
      clockSpy.mockReturnValue(clock + 92_000)
      cacheById.set(id, nextAnswer)
      const [newLive] = await list(app, profiles)
      equal(newLive?.loginState, "authenticated", "A newer positive CLI answer did not supersede the old generation")
      clockSpy.mockReturnValue(clock + 100_000)
      cacheById.set(id, { ...nextAnswer, isFailure: true })
      state.throws = true
      const [expired] = await list(app, profiles)
      equal(expired?.loginState, "unverified", "Historical CLI proof outlived the known access-token expiry")

      statusById.set(id, { loggedIn: false })
      cacheById.set(id, { ...nextAnswer, lastCheckedAt: clock + 101_000 })
      const [negative] = await list(app, profiles)
      equal(negative?.loginState, "needs_login", "A definitive CLI negative did not win")
      cacheById.set(id, { ...nextAnswer, isFailure: true })
      const [rememberedNegative] = await list(app, profiles)
      equal([rememberedNegative?.loginState, rememberedNegative?.loggedIn], ["unverified", null],
        "The CLI grace retained a remembered negative")
    } else if (scenario === "history") {
      const lifecycle = await import("../proxy/authLifecycle")
      const history = (item: Record<string, unknown>) => historyFields.map(field => item[field])
      const { dir, state } = fixture("history", credential(clock + 29 * DAY, clock + 3 * HOUR))
      const profiles = [profile("history", dir)]
      const app = open(profiles)
      const [unrecorded] = await list(app, profiles)
      equal(history(unrecorded!), [null, null, null, null, null], "A credential with no recorded login invented history")
      check(existsSync(join(root, "config", "auth-lifecycle.json")), "The observed credential identity was not kept")

      await lifecycle.noteAuthLogin(state.store.refreshKey, { at: clock - DAY, refreshToken: "synthetic-refresh", refreshTokenExpiresAt: clock + 29 * DAY })
      const [loggedIn] = await list(app, profiles)
      equal(history(loggedIn!), [clock - DAY, "login", null, null, null], "The recorded login was not reported")

      // Finding 5: a refused renewal while the access token still works serves.
      await lifecycle.noteRefreshRejected(state.store.refreshKey, { at: clock - HOUR, refreshToken: "synthetic-refresh", detail: "invalid_grant" })
      const [serving] = await list(app, profiles)
      equal(history(serving!), [clock - DAY, "login", null, clock - HOUR, "refresh_rejected"], "The refusal was not reported")
      equal(serving!.loggedIn, true, "An account whose access token still works was reported logged out")
      state.value = credential(clock + 29 * DAY, clock - 1)
      const [expired] = await list(app, profiles)
      equal(expired!.loggedIn, false, "A refused account whose access token ran out was reported logged in")

      // Finding 4: a different refresh token with a nearer deadline is a new
      // login, and nothing of the refused grant survives it.
      state.value = credential(clock + 28 * DAY, clock + 8 * HOUR, "synthetic-access", "synthetic-refresh-relogin")
      const [relogin] = await list(app, profiles)
      equal(history(relogin!), [clock, "observed", null, null, null], "A replacement login kept the previous grant's state")
      equal(relogin!.loggedIn, true, "A replacement login stayed logged out")
      facts(relogin!, clock + 28 * DAY, clock + 8 * HOUR)
    }
    equal(nativeCalls, 0, "Mock-store HTTP gate executed a native command")
    equal(sdkCalls, 0, "Profile metadata reached the SDK/model")
    equal(networkCalls, 0, "Mock-store HTTP gate made an external request")
    console.log(JSON.stringify({
      result: "PASS",
      scenario,
      requests,
      assertions,
      nativeCalls,
      sdkCalls,
      networkCalls,
      storeReads: [...stores.values()].reduce((total, state) => total + state.reads, 0),
      backend: "mock-store",
      actualNative: false,
      actualProvider: false,
    }))
  } finally {
    await settleHistoryWrites?.()
    for (const restore of restores.reverse()) restore()
    globalThis.fetch = originalFetch
    rmSync(root, { recursive: true, force: true })
  }
}
