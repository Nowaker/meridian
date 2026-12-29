/** Every session has a home account under active+priority, through the whole server with a mocked SDK. */
import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { installSdkMock } from "./sdkMock"
import { installLoggerMock } from "./loggerMock"
import { installMcpToolsMock } from "./mcpToolsMock"
import { createPriorityAttestation } from "../../plugin/priority-attestation"
import { assistantMessage, resolveMockSdkSessionId } from "./helpers"

let served: string[] = []
let failing = new Set<string>()
let written = 50_000
const SESSION_LIMIT = "You've hit your session limit · resets 12:30am (America/Chicago)"
let limit = SESSION_LIMIT

installSdkMock(() => ({
  query: (params: any) => {
    const account = String(params.options?.env?.CLAUDE_CONFIG_DIR ?? "default").replace(/^.*meridian-sp-/, "")
    served.push(account)
    const sessionId = resolveMockSdkSessionId(params.options, "test-session")
    return (async function* () {
      if (failing.has(account)) throw new Error(`Claude Code returned an error result: ${limit}`)
      const answer = assistantMessage([{ type: "text", text: `ok from ${account}` }]) as any
      answer.message.usage = { input_tokens: 10, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: written }
      yield { ...answer, session_id: sessionId }
    })()
  },
  createSdkMcpServer: () => ({ type: "sdk", name: "test", instance: {} }),
  tool: () => ({}),
}), "session-placement-integration.test.ts")
installLoggerMock(() => ({ claudeLog: () => {}, withClaudeLogContext: (_ctx: unknown, fn: () => unknown) => fn() }))
installMcpToolsMock(() => ({ createOpencodeMcpServer: () => ({ type: "sdk", name: "opencode", instance: {} }) }))

const { createProxyServer, clearSessionCache } = await import("../proxy/server")
const { resetActiveProfile } = await import("../proxy/profiles")
const { __setFetchOAuthUsageOverride } = await import("../proxy/oauthUsage")
const { rateLimitStore } = await import("../proxy/rateLimitStore")
const { saveSettings, getSetting } = await import("../settings")
const { telemetryStore } = await import("../telemetry")
const { setCredentialStorePlatformForTests } = await import("../proxy/tokenRefresh")
const { forgetCvpAccess, recordCvpRefusal } = await import("../proxy/cvpAccess")

const PROFILES = ["loaner", "own1", "own2", "own3"].map(id => ({ id, claudeConfigDir: `/tmp/meridian-sp-${id}` }))
type App = { fetch: (r: Request) => Response | Promise<Response> }
const start = (): App => createProxyServer({ port: 0, host: "127.0.0.1", profiles: PROFILES, defaultProfile: "own1" }).app

/** Sends one turn and answers with the account that served it. */
async function turn(app: App, session: string, options: { tokens?: number; agent?: string; path?: string; headers?: Record<string, string> } = {}): Promise<string> {
  const res = await app.fetch(new Request(`http://localhost${options.path ?? ""}/v1/messages`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json", "x-opencode-session": session,
      ...(options.agent ? { "x-opencode-agent-mode": "subagent", "x-opencode-agent-name": options.agent } : {}), ...options.headers,
    },
    body: JSON.stringify({ model: "claude-opus-5-6", max_tokens: 128, messages: [{ role: "user", content: `${session} ${"x".repeat((options.tokens ?? 50_000) * 3.5)}` }] }),
  }))
  const body = await res.json() as { content?: { text: string }[]; error?: { message: string } }
  expect(body.error?.message).toBeUndefined()
  return body.content![0]!.text.replace("ok from ", "")
}
const send = (app: App, method: string, path: string, body?: unknown) => app.fetch(new Request(`http://localhost${path}`, {
  method, headers: { "Content-Type": "application/json", origin: "http://localhost", "sec-fetch-site": "same-origin" }, body: body === undefined ? undefined : JSON.stringify(body),
}))
async function put(app: App, body: unknown): Promise<void> {
  const res = await send(app, "PUT", "/settings/api/routing", body)
  expect({ status: res.status, body: await res.json() }).toEqual({ status: 200, body: { success: true } })
}
const routing = async (app: App) => await (await send(app, "GET", "/settings/api/routing")).json() as Record<string, any>
const activate = async (app: App, profile: string, extra = {}) => {
  const res = await send(app, "POST", "/profiles/active", { profile, ...extra })
  expect(res.status).toBe(200)
  return await res.json() as Record<string, unknown>
}
function used(id: string, fiveHour: number): void {
  const now = Date.now()
  rateLimitStore.record(id, { status: "allowed", rateLimitType: "five_hour", utilization: fiveHour, resetsAt: Math.round(now / 1000) + 4 * 3600 }, now)
  rateLimitStore.record(id, { status: "allowed", rateLimitType: "seven_day", utilization: 0.3, resetsAt: Math.round(now / 1000) + 80 * 3600 }, now)
}

const TURN_KEY = Buffer.alloc(32, 0x71)
const signed = (session: string, message: string, issuedAt: number): Record<string, string> => ({
  "x-opencode-agent-name": "build", "x-opencode-agent-mode": "primary",
  "x-meridian-opencode-turn": createPriorityAttestation({ generation: "oc1", sessionId: session, agentId: "build", humanMessageId: message, issuedAt }, TURN_KEY)!,
})

const KEYS = ["MERIDIAN_OPENCODE_ATTESTATION_KEY", "MERIDIAN_ROUTING", "MERIDIAN_PROFILE_ORDER", "MERIDIAN_SESSION_PLACEMENT",
  "MERIDIAN_TRANSCRIPT_MAX_IDLE_HOURS", "MERIDIAN_TRANSCRIPT_MAX_PROFILE_MB"] as const
const savedEnv = Object.fromEntries(KEYS.map(key => [key, process.env[key]]))

beforeEach(async () => {
  served = []; failing = new Set(); written = 50_000; limit = SESSION_LIMIT
  await clearSessionCache()
  resetActiveProfile()
  rateLimitStore.clear()
  telemetryStore.clear()
  __setFetchOAuthUsageOverride(async () => null)
  for (const key of KEYS) delete process.env[key]
  process.env.MERIDIAN_OPENCODE_ATTESTATION_KEY = TURN_KEY.toString("base64url")
  saveSettings({
    routing: "active+priority", profileOrder: ["loaner", "own1", "own2", "own3"], activeProfile: undefined, activeProfilePicked: undefined, sessionPlacement: undefined,
    routingAccountLimits: undefined, routingManagedExcludedProfiles: [], forcedActiveProfile: undefined, allowForcingForbiddenProfile: undefined,
    routingManagedExclusionEvidence: undefined, usageReserves: {}, cybersecPreservationDefault: undefined,
    // The refusals here name 12:30am, which is near once a day.
    renewalWaitMinutes: 0, routingHeldProfiles: undefined, routingStrategy: undefined,
  })
  for (const { id } of PROFILES) used(id, 0)
})
afterEach(() => {
  for (const key of KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  __setFetchOAuthUsageOverride(null)
  rateLimitStore.clear()
  resetActiveProfile()
  setSystemTime()
})

describe("a session's home", () => {
  it("starts on the first account of the published order and stays when order and pointer change", async () => {
    const app = start()
    expect(await turn(app, "s")).toBe("loaner")
    await put(app, { profileOrder: ["own2", "loaner", "own1", "own3"] })
    await activate(app, "own3", { automatic: true })
    expect(await turn(app, "s")).toBe("loaner")
    expect(await turn(app, "new")).toBe("own2")
  })

  it("gives new sessions, and only them, to an account a person picked, until it refuses", async () => {
    const app = start()
    expect(await turn(app, "old")).toBe("loaner")
    expect((await activate(app, "own2")).runningSessionsStay).toBe(true)
    expect(await turn(app, "old")).toBe("loaner")
    expect(await turn(app, "new")).toBe("own2")
    failing.add("own2")
    expect(await turn(app, "new2")).toBe("loaner")
    expect(getSetting("activeProfilePicked")).toBeUndefined()
  })

  it("moves with a refusal, once, and is not pulled back", async () => {
    const app = start()
    expect(await turn(app, "s")).toBe("loaner")
    failing.add("loaner")
    expect(await turn(app, "s")).toBe("own1")
    failing.clear()
    served = []
    expect(await turn(app, "s")).toBe("own1")
    expect(served).toEqual(["own1"])
  })

  it("survives a restart, though the order now starts elsewhere", async () => {
    expect(await turn(start(), "s")).toBe("loaner")
    saveSettings({ profileOrder: ["own3", "own2", "own1", "loaner"] })
    const restarted = start()
    expect(await turn(restarted, "s")).toBe("loaner")
    expect(await turn(restarted, "new")).toBe("own3")
  })

  it("is left alone by a subagent, which gets its own", async () => {
    const app = start()
    expect(await turn(app, "s", { tokens: 200_000 })).toBe("loaner")
    await put(app, { profileOrder: ["own1", "loaner", "own2", "own3"] })
    expect(await turn(app, "s", { agent: "explore", tokens: 5_000 })).toBe("own1")
    expect(await turn(app, "s", { tokens: 200_000 })).toBe("loaner")
  })
})

describe("a stored route", () => {
  it("still moves only with a signed human turn, and then by placement", async () => {
    const app = start()
    const now = Math.floor(Date.now() / 1000)
    expect(await turn(app, "s", { headers: signed("s", "m1", now) })).toBe("loaner")
    await put(app, { profileOrder: ["own2", "loaner", "own1", "own3"] })
    expect(await turn(app, "s", { headers: signed("s", "m2", now + 1) })).toBe("loaner")
    expect(await turn(app, "s")).toBe("loaner")

    await put(app, { routingManagedExcludedProfiles: ["loaner"] })
    served = []
    const unsigned = await send(app, "POST", "/v1/messages", undefined)
    expect(unsigned.status).toBe(400)
    const res = await app.fetch(new Request("http://localhost/v1/messages", {
      method: "POST", headers: { "Content-Type": "application/json", "x-opencode-session": "s" },
      body: JSON.stringify({ model: "claude-opus-5-6", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
    }))
    expect(res.status).toBe(503)
    expect(((await res.json()) as any).error.recovery.reason).toBe("account_unavailable")
    expect(served).toEqual([])
    expect(await turn(app, "s", { headers: signed("s", "m3", now + 2) })).toBe("own2")
    expect(await turn(app, "s")).toBe("own2")
  })
})

describe("room", () => {
  it("shares the sessions of a closing account out, though they all ask at once", async () => {
    const app = start()
    rateLimitStore.clear()
    used("loaner", 0); used("own1", 0.75); used("own2", 0); used("own3", 0)
    const sessions = Array.from({ length: 10 }, (_, i) => `s${i}`)
    for (const s of sessions) expect(await turn(app, s)).toBe("loaner")
    // The loaner's week has renewed: the supervisor closes it on its next reading.
    await put(app, { routingManagedExcludedProfiles: ["loaner"], profileOrder: ["own1", "own2", "own3", "loaner"] })
    const homes = await Promise.all(sessions.map(s => turn(app, s)))
    const on = (id: string) => homes.filter(h => h === id).length
    expect(on("loaner")).toBe(0)
    expect(on("own1")).toBeGreaterThan(0)
    expect(on("own1")).toBeLessThan(5)
    expect(on("own2")).toBe(10 - on("own1"))
    expect(await Promise.all(sessions.map(s => turn(app, s)))).toEqual(homes)
  })

  it("serves every request when no account has room", async () => {
    const app = start()
    used("loaner", 0.99); used("own1", 0.98); used("own2", 0.95); used("own3", 0.97)
    expect(await turn(app, "s", { tokens: 500_000 })).toBe("own2")
  })

  it("keeps ordinary sessions, not those of a loaner tier, off an account about to close", async () => {
    const app = start()
    const now = Date.now()
    await put(app, {
      routingManagedExcludedProfiles: [],
      routingLoanerTiers: { version: 1, pools: { anthropic: {
        observedAt: now, validUntil: now + 60_000, profiles: PROFILES.map(p => p.id), prioritized: ["loaner", "own1"], unrestricted: ["loaner", "own1"],
      } } },
      routingAccountLimits: { version: 1, observedAt: now, limits: { loaner: { sevenDay: 0.3001, closesAt: now + 60_000 }, nobody: { sevenDay: 0.5 } } },
    })
    expect(await turn(app, "ordinary")).toBe("own1")
    for (const tier of ["prioritized", "unrestricted"]) {
      expect(await turn(app, tier, { path: "/loaner-tiers/v1", headers: { "x-meridian-loaner-tier": tier } })).toBe("loaner")
    }
  })
})

describe("a force", () => {
  it("takes every session once the account may serve, and they stay after it", async () => {
    const app = start()
    expect(await turn(app, "s")).toBe("loaner")
    await put(app, { allowForcingForbiddenProfile: true, routingManagedExcludedProfiles: ["own3"] })
    await activate(app, "own3", { force: true })
    expect(await turn(app, "s")).toBe("loaner")
    await put(app, { routingManagedExcludedProfiles: [] })
    expect(await turn(app, "s")).toBe("own3")
    expect((await send(app, "POST", "/profiles/forced/release", {})).status).toBe(200)
    expect(await turn(app, "s")).toBe("own3")
  })
})

describe("the setting", () => {
  it("is on by default and brings back the active pointer when off", async () => {
    const app = start()
    expect(await routing(app)).toMatchObject({ sessionPlacement: true, routingAccountLimits: null })
    expect((await routing(app)).capabilities).toEqual(expect.arrayContaining(["session-placement-v1", "account-limits-v1", "follow-usage-outage-v1"]))
    expect(await turn(app, "s")).toBe("loaner")
    await put(app, { sessionPlacement: false })
    expect((await activate(app, "own2")).runningSessionsStay).toBeUndefined()
    expect(await turn(app, "s")).toBe("own2")
    expect((await send(app, "PUT", "/settings/api/routing", { sessionPlacement: "yes" })).status).toBe(400)
  })

  it("names a strategy per provider; the older switch reads and writes the same choice", async () => {
    const app = start()
    const strategies = async () => {
      const { routingStrategy, sessionPlacement } = await routing(app)
      return [routingStrategy.claude.setting, routingStrategy.claude.inUse, sessionPlacement, routingStrategy.chatgpt.setting, routingStrategy.chatgpt.inUse]
    }
    expect((await routing(app)).capabilities).toContain("routing-strategy-v1")
    expect(await strategies()).toEqual(["automatic", "balanced", true, "automatic", "round-robin"])
    expect(await turn(app, "s")).toBe("loaner")
    await activate(app, "own2")
    await put(app, { routingStrategy: { claude: "round-robin" } })
    expect(await strategies()).toEqual(["round-robin", "round-robin", false, "automatic", "round-robin"])
    expect(await turn(app, "s")).toBe("own2")
    expect(await turn(app, "new")).toBe("own2")
    // What was counted meanwhile is where they stay.
    await put(app, { routingStrategy: { claude: "balanced", chatgpt: "round-robin" } })
    await activate(app, "own3", { automatic: true })
    expect(await turn(app, "s")).toBe("own2")
    expect(await strategies()).toEqual(["balanced", "balanced", true, "round-robin", "round-robin"])
    await put(app, { sessionPlacement: false })
    expect(await strategies()).toEqual(["round-robin", "round-robin", false, "round-robin", "round-robin"])
    await put(app, { routingStrategy: null })
    expect(await strategies()).toEqual(["automatic", "balanced", true, "automatic", "round-robin"])
    expect((await send(app, "PUT", "/settings/api/routing", { routingStrategy: { claude: "sticky" } })).status).toBe(400)
    expect((await send(app, "PUT", "/settings/api/routing", { routingStrategy: { chatgpt: "balanced" } })).status).toBe(400)
    const view = await (await send(app, "GET", "/profiles/sessions")).json() as any
    expect(view.strategies.claude).toMatchObject({ setting: "automatic", inUse: "balanced", figures: { window: "five_hour" }, balanceAbove: 0.05, roundRobinBelow: 0.025 })
    expect(view.strategies.claude.text).toStartWith("Balanced, chosen automatically: moving the")
  })
})

describe("automatic, where only large accounts are open", () => {
  const MIN = 60_000
  let root = ""
  beforeEach(() => {
    setCredentialStorePlatformForTests("linux")
    root = mkdtempSync(join(tmpdir(), "meridian-strategy-"))
  })
  afterEach(() => {
    setCredentialStorePlatformForTests(null)
    rmSync(root, { recursive: true, force: true })
  })

  it("stays balanced for the small one that is spent, so nobody follows it when it renews", async () => {
    const tiers = { small: "default_claude_max_5x", big1: "default_claude_max_20x", big2: "default_claude_max_20x", big3: "default_claude_max_20x" }
    const profiles = Object.entries(tiers).map(([id, rateLimitTier]) => {
      const claudeConfigDir = join(root, `meridian-sp-${id}`)
      mkdirSync(claudeConfigDir)
      writeFileSync(join(claudeConfigDir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "fixture", refreshToken: "fixture", expiresAt: Date.now() + 30 * 86_400_000, subscriptionType: "max", rateLimitTier } }))
      return { id, claudeConfigDir }
    })
    const week = () => {
      for (const id of ["big1", "big2", "big3"]) rateLimitStore.record(id, { status: "allowed", rateLimitType: "seven_day", utilization: 0.1, resetsAt: Math.round(Date.now() / 1000) + 80 * 3600 }, Date.now())
    }
    saveSettings({
      profileOrder: ["small", "big1", "big2", "big3"], routingManagedExcludedProfiles: ["small"],
      routingManagedExclusionEvidence: { version: 1, observedAt: Date.now(), reasons: { small: "spent" } },
    })
    used("small", 1)
    week()
    const app: App = createProxyServer({ port: 0, host: "127.0.0.1", profiles, defaultProfile: "big1" }).app
    const claude = async () => ((await (await send(app, "GET", "/profiles/sessions")).json()) as any).strategies.claude
    // Before plan sizes are read every account would look small.
    expect(await claude()).toMatchObject({ inUse: "balanced", why: "unknown", figures: null })
    written = 600_000
    const sessions = Array.from({ length: 30 }, (_, i) => `s${i}`)
    const homes = new Map<string, string>()
    const began = Date.now()
    for (const minutes of [0, 40, 80]) {
      setSystemTime(new Date(began + minutes * MIN))
      week()
      for (const s of sessions) homes.set(s, await turn(app, s, { tokens: 1_000 }))
      setSystemTime(new Date(began + (minutes + 2) * MIN))
      // Against the large accounts alone the move would look cheap: 34M of 1,700M.
      expect(await claude()).toMatchObject({ setting: "automatic", inUse: "balanced", figures: { sessions: 30, account: "small", window: "five_hour" } })
    }
    expect([...homes.values()]).not.toContain("small")

    used("small", 0)
    await put(app, { routingManagedExcludedProfiles: [] })
    await activate(app, "small", { automatic: true })
    for (const s of sessions) expect(await turn(app, s, { tokens: 1_000 })).toBe(homes.get(s)!)
    expect(await turn(app, "new", { tokens: 1_000 })).toBe("small")

    // A small account that a person keeps out is no part of the pool.
    await put(app, { routingExcludedProfiles: ["small"] })
    setSystemTime(new Date(Date.now() + 2 * MIN))
    expect((await claude()).figures).toMatchObject({ window: "seven_day" })
    await put(app, { routingExcludedProfiles: [] })
  }, 60_000)
})

describe("reading the settings", () => {
  /** Settings reads of one turn: every read parses the file, which alone holds this order. */
  async function readsOf(action: () => Promise<unknown>): Promise<number> {
    const parse = spyOn(JSON, "parse")
    try {
      await action()
      return parse.mock.calls.filter(([text]) => typeof text === "string" && text.includes('"profileOrder"')).length
    } finally {
      parse.mockRestore()
    }
  }

  it("adds at most two reads to a turn that stays and three to one that is placed, with four accounts", async () => {
    // A committed turn starts the session GC sweep without waiting for it, and
    // a sweep still running absorbs the next one, so its two settings reads
    // (conversation retention) land in whichever window it finishes in: on a
    // slow runner one window held four more than another. The environment
    // wins over the file there; these are the defaults, so nothing else changes.
    process.env.MERIDIAN_TRANSCRIPT_MAX_IDLE_HOURS = "72"
    process.env.MERIDIAN_TRANSCRIPT_MAX_PROFILE_MB = "1024"
    // Automatic looks at the accounts once a minute besides.
    saveSettings({ routingStrategy: { claude: "balanced" } })
    const app = start()
    await turn(app, "s")
    const resident = await readsOf(() => turn(app, "s"))
    const placed = await readsOf(() => turn(app, "new"))
    process.env.MERIDIAN_SESSION_PLACEMENT = "0"
    const off = await readsOf(() => turn(app, "s"))
    expect(off).toBeGreaterThan(0)
    expect(resident - off).toBeLessThanOrEqual(2)
    expect(placed - off).toBeLessThanOrEqual(3)
  })
})

describe("routingAccountLimits", () => {
  it("is returned as written, replaced by an empty map and cleared by null", async () => {
    const app = start()
    const map = { version: 1, observedAt: Date.now() - 20 * 60_000, limits: { unknown: { sevenDay: 0.9, note: "kept" } } }
    await put(app, { routingAccountLimits: map })
    expect((await routing(app)).routingAccountLimits).toEqual(map)
    const empty = { version: 1, observedAt: Date.now(), limits: {} }
    await put(app, { routingAccountLimits: empty })
    expect((await routing(app)).routingAccountLimits).toEqual(empty)
    await put(app, { routingAccountLimits: null })
    expect((await routing(app)).routingAccountLimits).toBeNull()
  })

  it("never blocks the write that carries it when it is broken, old or from the future", async () => {
    const app = start()
    const held = { version: 1, observedAt: Date.now() - 1_000, limits: { loaner: { sevenDay: 0.9 } } }
    await put(app, { routingAccountLimits: held })
    const bad = [
      "text", { ...held, version: 2 }, { ...held, observedAt: held.observedAt - 1 }, { ...held, observedAt: Date.now() + 60_000 },
      { ...held, observedAt: Date.now(), limits: { loaner: { sevenDay: 90 } } }, { ...held, observedAt: Date.now(), limits: { loaner: null } }, { ...held, observedAt: Date.now(), limits: { loaner: { useUpFirst: 1 } } },
    ]
    for (const [i, routingAccountLimits] of bad.entries()) {
      const closed = [i % 2 ? "loaner" : "own1"]
      await put(app, { routingAccountLimits, routingManagedExcludedProfiles: closed })
      expect(await routing(app)).toMatchObject({ routingAccountLimits: held, routingManagedExcludedProfiles: closed })
    }
  })

  it("leaves tiers and exclusion evidence alone when it comes by itself", async () => {
    const app = start()
    const now = Date.now()
    await put(app, {
      routingManagedExcludedProfiles: ["loaner"], routingManagedExclusionEvidence: { version: 1, observedAt: now, reasons: { loaner: "spent" } },
      routingLoanerTiers: { version: 1, pools: { anthropic: { observedAt: now, validUntil: now + 60_000, profiles: PROFILES.map(p => p.id), prioritized: ["own1"], unrestricted: ["own1"] } } },
    })
    const before = await routing(app)
    await put(app, { routingAccountLimits: { version: 1, observedAt: now, limits: {} } })
    expect((await routing(app)).routingLoanerTiers).toEqual(before.routingLoanerTiers)
    expect(before.routingLoanerTiers.pools.anthropic).toBeDefined()
    expect(getSetting("routingManagedExclusionEvidence")?.reasons).toEqual({ loaner: "spent" })
  })
})

describe("routingLoanerExceptions", () => {
  const closed = (reason: string) => ({
    routingManagedExcludedProfiles: ["loaner"], routingManagedExclusionEvidence: { version: 1, observedAt: Date.now(), reasons: { loaner: reason } },
  })
  const exception = () => ({ version: 1, observedAt: Date.now(), validUntil: Date.now() + 110_000, profiles: { loaner: { sevenDay: 0.9, fiveHour: 0.9 } } })

  it("opens a closed loaner to new sessions where the order has it, leaves running ones alone, and closes it again", async () => {
    const app = start()
    await put(app, closed("loaner-gate"))
    expect(await turn(app, "running")).toBe("own1")
    const map = exception()
    await put(app, { routingLoanerExceptions: map })
    expect(await routing(app)).toMatchObject({ routingLoanerExceptions: map, routingManagedExcludedProfiles: ["loaner"] })
    expect((await routing(app)).capabilities).toContain("loaner-exceptions-v1")
    expect(await turn(app, "running")).toBe("own1")
    expect(await turn(app, "new")).toBe("loaner")
    expect((await send(app, "POST", "/profiles/active", { profile: "loaner" })).status).toBe(409)
    await put(app, { profileOrder: ["own2", "loaner", "own1", "own3"] })
    expect(await turn(app, "newer")).toBe("own2")
    expect(await turn(app, "new")).toBe("loaner")
    await put(app, { routingLoanerExceptions: null })
    expect(await turn(app, "new")).toBe("own2")
  })

  it("keeps a CVP holder from a request that turns preservation on where the default is off", async () => {
    recordCvpRefusal("loaner", "claude-opus-5-6", { type: "active", tier: "c" })
    try {
      const app = start()
      saveSettings({ cybersecPreservationDefault: false })
      await put(app, { ...closed("loaner-gate"), routingLoanerExceptions: exception() })
      expect(await turn(app, "plain")).toBe("loaner")
      expect(await turn(app, "preserving", { headers: { "x-meridian-cybersec-preservation": "on" } })).toBe("own1")
    } finally {
      forgetCvpAccess("loaner")
    }
  })

  it("does not outlive a restart, another reason for closing, or its share of the week", async () => {
    const app = start()
    await put(app, { ...closed("loaner-gate"), routingLoanerExceptions: exception() })
    expect(await turn(app, "a")).toBe("loaner")
    expect(await turn(start(), "b")).toBe("own1")
    await put(app, closed("usage-reserve"))
    expect(await turn(app, "c")).toBe("own1")
    await put(app, closed("loaner-gate"))
    expect(await turn(app, "d")).toBe("loaner")
    rateLimitStore.record("loaner", { status: "allowed", rateLimitType: "seven_day", utilization: 0.9, resetsAt: Math.round(Date.now() / 1000) + 3600 }, Date.now() + 1)
    expect(await turn(app, "e")).toBe("own1")
  })

  it("never fails the write that carries it, and is not taken from another origin", async () => {
    const app = start()
    await put(app, { ...closed("loaner-gate"), routingLoanerExceptions: { ...exception(), validUntil: Date.now() + 600_000 } })
    const res = await app.fetch(new Request("http://localhost/settings/api/routing", {
      method: "PUT", headers: { "Content-Type": "application/json", origin: "http://elsewhere.example", "sec-fetch-site": "cross-site" },
      body: JSON.stringify({ routingLoanerExceptions: exception() }),
    }))
    expect([200, 403]).toContain(res.status)
    expect(await routing(app)).toMatchObject({ routingLoanerExceptions: null, routingManagedExcludedProfiles: ["loaner"] })
  })
})

describe("an account that renews within minutes", () => {
  const MIN = 60_000
  /** A time as the CLI words it: whole minutes, Chicago. */
  const clock = (at: number) => new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", hour: "numeric", minute: "2-digit", hour12: true }).format(at).replace(/\s/g, "").toLowerCase()
  /** The next request there is refused: the five hours are used up and renew in `minutes`, less the seconds the wording drops. */
  const spent = (id: string, minutes: number) => {
    failing.add(id)
    limit = `You've hit your session limit · resets ${clock(Date.now() + minutes * MIN)} (America/Chicago)`
  }
  const ask = (app: App, session: string, options: { stream?: boolean; headers?: Record<string, string> } = {}) => app.fetch(new Request("http://localhost/v1/messages", {
    method: "POST", headers: { "Content-Type": "application/json", "x-opencode-session": session, ...options.headers },
    body: JSON.stringify({ model: "claude-opus-5-6", max_tokens: 128, stream: options.stream === true, messages: [{ role: "user", content: `${session} ${"x".repeat(175_000)}` }] }),
  }))
  beforeEach(() => { saveSettings({ renewalWaitMinutes: undefined }) })

  it("keeps its running sessions waiting, says until when, and serves them after it", async () => {
    const app = start()
    expect(await turn(app, "s")).toBe("loaner")
    spent("loaner", 8)
    expect((await ask(app, "s")).status).toBe(429)
    served = []
    const res = await ask(app, "s")
    const { error } = await res.json() as { error: Record<string, any> }
    expect({ status: res.status, type: error.type, code: error.code, recovery: error.recovery }).toMatchObject({ status: 429, type: "rate_limit_error", code: undefined, recovery: { kind: "retry", reason: "renewal_near" } })
    expect(error.message).toMatch(/^Waiting for loaner to renew in [78] minutes, .*Try again in \d+ seconds/)
    const seconds = Number(res.headers.get("retry-after"))
    expect(seconds).toBeGreaterThanOrEqual(7 * 60)
    expect(seconds).toBeLessThanOrEqual(8 * 60 + 31)
    expect(error.retry_after).toBe(seconds)
    expect(served).toEqual([])
    const view = await (await send(app, "GET", "/profiles/sessions")).json() as any
    expect(view.waiting).toMatchObject([{ key: "opencode:s", account: "loaner" }])
    // Others are placed as usual: a new session and an agent have nothing to keep there.
    expect(await turn(app, "new")).toBe("own1")
    expect(await turn(app, "s", { agent: "explore", tokens: 5_000 })).toBe("own1")

    setSystemTime(new Date(Date.now() + 9 * MIN))
    failing.clear()
    // The supervisor hasn't seen the renewal yet.
    await put(app, { routingManagedExcludedProfiles: ["loaner"], routingManagedExclusionEvidence: { version: 1, observedAt: Date.now() - 2 * MIN, reasons: { loaner: "spent" } } })
    expect(await turn(app, "s")).toBe("loaner")
    expect(await turn(app, "newer")).toBe("own1")
    expect(((await (await send(app, "GET", "/profiles/sessions")).json()) as any).waiting).toEqual([])
  })

  it("holds a session back when the refusal itself says so, streaming or not", async () => {
    for (const stream of [false, true]) {
      setSystemTime()
      const app = start()
      expect(await turn(app, `r${stream}`)).toBe("loaner")
      spent("loaner", 8)
      served = []
      const res = await ask(app, `r${stream}`, { stream })
      const text = await res.text()
      expect(text).toContain('"reason":"renewal_near"')
      expect(text).not.toContain("ok from")
      expect({ stream, status: res.status, served }).toEqual({ stream, status: stream ? 200 : 429, served: ["loaner"] })
      failing.clear()
      rateLimitStore.clear()
      for (const { id } of PROFILES) used(id, 0)
    }
  })

  it("moves them where waiting is off, too long, or would not open the account", async () => {
    const cases: [string, number, Record<string, unknown>][] = [
      ["off", 8, { renewalWaitMinutes: 0 }],
      ["too long", 15, {}],
      ["excluded for more", 8, { routingManagedExcludedProfiles: ["loaner"], routingManagedExclusionEvidence: { version: 1, observedAt: Date.now(), reasons: { loaner: "loaner-gate" } } }],
      ["a reserve on more than its five hours", 8, { usageReserves: { loaner: { five_hour: { floor: 95, ceiling: 95 }, seven_day: { floor: 30, ceiling: 30 } } }, routingManagedExcludedProfiles: ["loaner"], routingManagedExclusionEvidence: { version: 1, observedAt: Date.now(), reasons: { loaner: "usage-reserve" } } }],
      ["a reserve not known here", 8, { routingManagedExcludedProfiles: ["loaner"], routingManagedExclusionEvidence: { version: 1, observedAt: Date.now(), reasons: { loaner: "usage-reserve" } } }],
      ["held", 8, { routingHeldProfiles: ["loaner"] }],
      ["excluded by the user", 8, { routingExcludedProfiles: ["loaner"] }],
      ["a loaner's own limit", 8, { routingAccountLimits: { version: 1, observedAt: Date.now(), limits: { loaner: { sevenDay: 0.9 } } } }],
    ]
    for (const [name, minutes, settings] of cases) {
      saveSettings({ renewalWaitMinutes: undefined, routingManagedExcludedProfiles: [], routingManagedExclusionEvidence: undefined, routingHeldProfiles: undefined, routingExcludedProfiles: undefined, routingAccountLimits: undefined, usageReserves: {} })
      rateLimitStore.clear()
      failing.clear()
      for (const { id } of PROFILES) used(id, 0)
      const app = start()
      expect(await turn(app, name)).toBe("loaner")
      spent("loaner", minutes)
      if (minutes < 10) expect({ name, status: (await ask(app, name)).status }).toEqual({ name, status: 429 })
      await put(app, settings)
      expect({ name, account: await turn(app, name) }).toEqual({ name, account: "own1" })
    }
    saveSettings({ routingExcludedProfiles: undefined })
  })

  it("waits behind a reserve on the five hours", async () => {
    const reserved = { routingManagedExcludedProfiles: ["loaner"], routingManagedExclusionEvidence: { version: 1, observedAt: Date.now(), reasons: { loaner: "usage-reserve" } } }
    const app = start()
    saveSettings({ usageReserves: { loaner: { five_hour: { floor: 95, ceiling: 95 } } } })
    expect(await turn(app, "s")).toBe("loaner")
    spent("loaner", 8)
    expect((await ask(app, "s")).status).toBe(429)
    await put(app, reserved)
    expect((await ask(app, "s")).status).toBe(429)
    setSystemTime(new Date(Date.now() + 9 * MIN))
    failing.clear()
    await put(app, { ...reserved, routingManagedExclusionEvidence: { ...reserved.routingManagedExclusionEvidence, observedAt: Date.now() } })
    expect(await turn(app, "s")).toBe("loaner")
    expect(await turn(app, "new")).toBe("own1")
  })

  it("lets a session go that waits when a person makes another account active", async () => {
    const app = start()
    expect(await turn(app, "s")).toBe("loaner")
    expect(await turn(app, "later")).toBe("loaner")
    spent("loaner", 8)
    expect((await ask(app, "s")).status).toBe(429)
    await activate(app, "own2", { automatic: true })
    expect((await ask(app, "s")).status).toBe(429)
    await activate(app, "own3")
    expect(await turn(app, "s")).toBe("own3")
    expect((await ask(app, "later")).status).toBe(429)
  })

  it("lets a force through, and takes the setting from 0 to 20", async () => {
    const app = start()
    expect(await turn(app, "s")).toBe("loaner")
    spent("loaner", 8)
    expect((await ask(app, "s")).status).toBe(429)
    expect((await routing(app)).renewalWaitMinutes).toBe(10)
    expect((await routing(app)).capabilities).toContain("renewal-wait-v1")
    expect((await send(app, "PUT", "/settings/api/routing", { renewalWaitMinutes: 21 })).status).toBe(400)
    await put(app, { renewalWaitMinutes: 20 })
    expect((await routing(app)).renewalWaitMinutes).toBe(20)
    await put(app, { renewalWaitMinutes: null, allowForcingForbiddenProfile: true, routingManagedExcludedProfiles: ["own3"] })
    expect((await routing(app)).renewalWaitMinutes).toBe(10)
    await activate(app, "own3", { force: true })
    await put(app, { routingManagedExcludedProfiles: [] })
    expect(await turn(app, "s")).toBe("own3")
  })
})

describe("what is visible", () => {
  it("says how long the accounts can go on and when a session's cache expires, with placement off as well", async () => {
    for (const sessionPlacement of [true, false]) {
      telemetryStore.clear()
      saveSettings({ sessionPlacement })
      const app = start()
      expect((await routing(app)).capabilities).toContain("session-outlook-v1")
      const before = Date.now()
      const account = await turn(app, "s")
      const view = await (await send(app, "GET", "/profiles/sessions?session=s")).json() as any
      expect(Object.keys(view).sort()).toEqual(["outlook", "session", "version"])
      expect(view.outlook.claude).toMatchObject({ hoursLeft: 24, atLeast: true, unmeasured: [] })
      expect(view.outlook.claude.validUntil - view.outlook.claude.asOf).toBe(300_000)
      // This Meridian serves no ChatGPT.
      expect(view.outlook.chatgpt).toMatchObject({ hoursLeft: null, unknownBecause: "not_measured_yet" })
      expect(view.session).toMatchObject({ id: "s", account, contextTokens: 50_010 })
      expect(view.session.warmUntil).toBeGreaterThanOrEqual(before + 3_600_000)
      const unknown = await (await send(app, "GET", "/profiles/sessions?session=never-seen")).json() as any
      expect(unknown.session).toEqual({ id: "never-seen", account: null, warmUntil: null, contextTokens: null })
      await put(app, { routingManagedExcludedProfiles: PROFILES.map(p => p.id) })
      expect(((await (await send(app, "GET", "/profiles/sessions")).json()) as any).outlook.claude.hoursLeft).toBe(0)
      await put(app, { routingManagedExcludedProfiles: [] })
    }
  })

  it("lists homes, room and rereads per account, and records the session key", async () => {
    const app = start()
    await turn(app, "s")
    await turn(app, "s", { agent: "explore", tokens: 5_000 })
    failing.add("loaner")
    await turn(app, "s")
    const view = await (await send(app, "GET", "/profiles/sessions")).json() as any
    expect(view).toMatchObject({ version: 1, enabled: true, first: null, forced: null })
    const account = (id: string) => view.accounts.find((a: any) => a.account === id)
    expect(account("loaner").open).toBe(false)
    expect(account("loaner").residents.map((r: any) => r.key)).toEqual(["opencode:s#explore"])
    expect(account("own1").residents.map((r: any) => r.key)).toEqual(["opencode:s"])
    expect(account("own1").last24h).toMatchObject({ movedUnits: 100_000, coldUnits: 0, changes: 1 })
    expect(account("own1").windows.map((w: any) => w.window)).toEqual(["five_hour", "seven_day"])
    expect(telemetryStore.getUsageSteps(0).map(step => step.sessionKey)).toEqual(["opencode:s", "opencode:s#explore", "opencode:s"])
  })
})
