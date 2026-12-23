/**
 * Which account serves an OpenCode subsession that branches off its parent
 * (`x-meridian-branch-from`): the parent's own, the only one holding the
 * parent's session and prompt cache, for as long as that account may serve
 * work. Exclusions, usage reserves and benches apply to a branch as to any
 * request; it then replays on another account and says `other-account`.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { installSdkMock } from "./sdkMock"
import { installLoggerMock } from "./loggerMock"
import { installMcpToolsMock } from "./mcpToolsMock"
import { installModelsMock } from "./modelsMock"
import { assistantMessage, blockStop, messageDelta, messageStart, messageStop, resolveMockSdkSessionId, textBlockStart, textDelta } from "./helpers"
import { createPriorityAttestation } from "../../plugin/priority-attestation"
import { setSessionStoreDir } from "../proxy/sessionStore"

type Query = { account: string; resume?: string; resumeAt?: string; target?: string; prompt?: unknown }
let queries: Query[] = []
/** The SDK UUID of each query's reply. */
let replyUuids: string[] = []
let failing = new Set<string>()
/** The next query sends the start of an answer, then waits for this and fails. */
let cutOff: Promise<void> | undefined

installSdkMock(() => ({
  query: (params: { prompt?: unknown; options?: Record<string, unknown> }) => {
    const options = params.options ?? {}
    const env = options.env as Record<string, string | undefined> | undefined
    const account = String(env?.CLAUDE_CODE_OAUTH_TOKEN ?? "").replace("token-", "")
    queries.push({
      account,
      resume: typeof options.resume === "string" ? options.resume : undefined,
      resumeAt: typeof options.resumeSessionAt === "string" ? options.resumeSessionAt : undefined,
      target: typeof options.sessionId === "string" ? options.sessionId : undefined,
      prompt: params.prompt,
    })
    const session_id = resolveMockSdkSessionId(options, "branch-routing-session")
    const answer = assistantMessage([{ type: "text", text: "ok" }])
    replyUuids.push(String(answer.uuid))
    const cut = cutOff
    cutOff = undefined
    return (async function* () {
      if (cut) {
        for (const message of [messageStart(), textBlockStart(0), textDelta(0, "a different ans")]) yield { ...message, session_id }
        await cut
        throw new Error("upstream exploded")
      }
      if (failing.has(account)) throw new Error("429 rate limit reached for this account")
      const frames = options.includePartialMessages
        ? [messageStart(), textBlockStart(0), textDelta(0, "ok"), blockStop(0), messageDelta("end_turn"), messageStop()]
        : []
      for (const message of [...frames, answer, { type: "result", subtype: "success", is_error: false }]) {
        yield { ...message, session_id }
      }
    })()
  },
  createSdkMcpServer: () => ({ type: "sdk", name: "test", instance: {} }),
  tool: () => ({}),
}), "opencode-branch-routing.test.ts")

installLoggerMock(() => ({
  claudeLog: () => {},
  withClaudeLogContext: (_context: unknown, run: () => unknown) => run(),
}))

installMcpToolsMock(() => ({
  createOpencodeMcpServer: () => ({ type: "sdk", name: "opencode", instance: {} }),
}))

installModelsMock(() => ({
  getClaudeAuthStatusAsync: async () => ({ loggedIn: true, subscriptionType: "max" }),
}))

const { createProxyServer, clearSessionCache } = await import("../proxy/server")
const { resetActiveProfile, setActiveProfile } = await import("../proxy/profiles")
const { rateLimitStore } = await import("../proxy/rateLimitStore")
const { __setFetchOAuthUsageOverride } = await import("../proxy/oauthUsage")
const { setSetting } = await import("../settings")
const { telemetryStore } = await import("../telemetry")

const PROFILES = [
  { id: "work", type: "oauth-token" as const, oauthToken: "token-work" },
  { id: "personal", type: "oauth-token" as const, oauthToken: "token-personal" },
]
type App = { fetch: (request: Request) => Response | Promise<Response> }
const createApp = (): App => createProxyServer({ port: 0, host: "127.0.0.1", profiles: PROFILES, defaultProfile: "work" }).app

const PARENT = "ses_parent"
const parentHeaders = { "x-opencode-session": PARENT, "x-opencode-agent-name": "build", "x-opencode-agent-mode": "primary" }
const childHeaders = { "x-opencode-session": "ses_child", "x-opencode-agent-name": "general", "x-opencode-agent-mode": "subagent" }
const branching = (kind: "once" | "continue") => ({
  ...childHeaders,
  "x-meridian-branch-from": PARENT, "x-meridian-branch-kind": kind, "x-meridian-branch-agent": "build;primary",
})
const user = (content: string) => ({ role: "user", content })
const reply = { role: "assistant", content: "ok" }
const BRANCHED = [user("first"), reply, user("branch prompt")]
const SECOND = [...BRANCHED, reply, user("and then")]

async function post(app: App, messages: unknown[], headers: Record<string, string>, stream = false): Promise<string | null> {
  const response = await app.fetch(new Request("http://localhost/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ model: "claude-opus-5-5", max_tokens: 64, stream, messages }),
  }))
  const text = await response.text()
  expect(`${response.status} ${response.status === 200 ? "" : text}`).toBe("200 ")
  return response.headers.get("x-meridian-branch")
}
/** Put the parent's conversation on `personal`, which no routing mode prefers. */
const parentOnPersonal = (app: App) => post(app, [user("first")], { ...parentHeaders, "x-meridian-profile": "personal" })
const accounts = () => queries.map(query => query.account)

const ENV = ["MERIDIAN_ROUTING", "MERIDIAN_PROFILE_ORDER", "MERIDIAN_OPENCODE_ATTESTATION_KEY", "MERIDIAN_RATE_LIMIT_BASE_DELAY_MS"] as const
const savedEnv: Partial<Record<(typeof ENV)[number], string>> = {}

describe("the account of a branch", () => {
  let storeDir = ""

  const resetRouting = () => {
    rateLimitStore.clear()
    resetActiveProfile()
    setSetting("usageReserves", {})
    setSetting("routingExcludedProfiles", [])
    setSetting("routingManagedExcludedProfiles", [])
    setSetting("routingHeldProfiles", [])
  }

  beforeEach(async () => {
    storeDir = mkdtempSync(join(tmpdir(), "meridian-branch-routing-"))
    setSessionStoreDir(storeDir)
    for (const name of ENV) savedEnv[name] = process.env[name]
    queries = []
    replyUuids = []
    failing = new Set()
    cutOff = undefined
    telemetryStore.clear()
    await clearSessionCache()
    resetRouting()
    __setFetchOAuthUsageOverride(async () => null)
    process.env.MERIDIAN_ROUTING = "priority"
    process.env.MERIDIAN_PROFILE_ORDER = "work,personal"
    process.env.MERIDIAN_RATE_LIMIT_BASE_DELAY_MS = "1"
  })

  afterEach(async () => {
    for (const name of ENV) {
      if (savedEnv[name] === undefined) delete process.env[name]
      else process.env[name] = savedEnv[name]
    }
    resetRouting()
    __setFetchOAuthUsageOverride(null)
    await clearSessionCache()
    setSessionStoreDir(null)
    rmSync(storeDir, { recursive: true, force: true })
  })

  it.each(["priority", "active+priority"])("is the parent's under %s, not the head of the order", async (routing) => {
    process.env.MERIDIAN_ROUTING = routing
    const app = createApp()
    await parentOnPersonal(app)
    expect(await post(app, BRANCHED, branching("once"))).toBe("forked")
    expect(await post(app, BRANCHED, branching("continue"), true)).toBe("forked")
    expect(accounts()).toEqual(["personal", "personal", "personal"])
    expect(queries[2]!.resume).toBe(queries[1]!.resume)
    // Naming the parent moves nothing else: a new conversation starts at the head.
    await post(app, [user("unrelated")], { "x-opencode-session": "ses_other" })
    expect(accounts().at(-1)).toBe("work")
  })

  it("stays there on the child's later turns, across a restart", async () => {
    const app = createApp()
    await parentOnPersonal(app)
    await post(app, BRANCHED, branching("continue"))
    await post(app, SECOND, childHeaders)
    await post(createApp(), [...SECOND, reply, user("more")], childHeaders)
    expect(accounts()).toEqual(["personal", "personal", "personal", "personal"])
    expect(queries[2]!.resume).toBe(queries[1]!.target)
    expect(queries[3]!.resume).toBe(queries[2]!.target)
  })

  it("is the parent's for a child whose own agent signs its turns", async () => {
    const key = Buffer.alloc(32, 0x71)
    process.env.MERIDIAN_OPENCODE_ATTESTATION_KEY = key.toString("base64url")
    const signed = (turn: string, issuedAt: number) => ({
      "x-opencode-session": "ses_child", "x-opencode-agent-name": "build", "x-opencode-agent-mode": "primary",
      "x-meridian-opencode-turn": createPriorityAttestation({ generation: "oc1", sessionId: "ses_child", agentId: "build", humanMessageId: turn, issuedAt }, key)!,
    })
    const now = Math.floor(Date.now() / 1000)
    const app = createApp()
    await parentOnPersonal(app)
    expect(await post(app, BRANCHED, { ...branching("continue"), ...signed("msg_1", now) })).toBe("forked")
    await post(app, SECOND, signed("msg_2", now + 1))
    expect(accounts()).toEqual(["personal", "personal", "personal"])
    expect(queries[2]!.resume).toBe(queries[1]!.target)
  })

  const preserve = async (app: App) => {
    const response = await app.fetch(new Request("http://localhost/settings/api/routing", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        routingManagedExcludedProfiles: ["personal"],
        routingManagedExclusionEvidence: { version: 1, observedAt: Date.now(), reasons: { personal: "cybersec-preserved" } },
      }),
    }))
    expect(response.status).toBe(200)
  }
  describe.each(["priority", "active+priority"])("under %s", (routing) => {
    it.each([
      ["is excluded by hand", () => setSetting("routingExcludedProfiles", ["personal"])],
      ["is excluded by the supervisor", () => setSetting("routingManagedExcludedProfiles", ["personal"])],
      ["is held", () => setSetting("routingHeldProfiles", ["personal"])],
      ["is preserved for cybersec work", preserve],
      ["is held back by its usage reserve", () => {
        setSetting("usageReserves", { personal: { seven_day: { floor: 95, ceiling: 95 } } })
        rateLimitStore.record("personal", { status: "allowed", rateLimitType: "seven_day", utilization: 0.97, resetsAt: Date.now() + 86_400_000 })
      }],
    ] as const)("is another one while the parent's %s, for repeated requests too", async (_why, close) => {
      process.env.MERIDIAN_ROUTING = routing
      const app = createApp()
      await parentOnPersonal(app)
      await close(app)
      for (const kind of ["once", "once", "continue", "continue"] as const) {
        expect(await post(app, BRANCHED, branching(kind))).toBe("replayed;reason=other-account")
      }
      expect(accounts()).toEqual(["personal", "work", "work", "work", "work"])
    })
  })

  it.each([false, true])("fails over like any request when the parent's refuses (stream=%s)", async (stream) => {
    const app = createApp()
    await parentOnPersonal(app)
    failing.add("personal")
    const header = await post(app, BRANCHED, branching("continue"), stream)
    // A stream's headers leave before the account refuses; its telemetry row knows better.
    expect(header).toBe(stream ? "forked" : "replayed;reason=other-account")
    expect(accounts().at(-1)).toBe("work")
    expect(telemetryStore.getRecent({ limit: 1 })[0]).toMatchObject({ profileId: "work", branch: "replayed;reason=other-account" })
  })

  it("does not fork the reply its parent is asking for again on another account", async () => {
    const app = createApp()
    await parentOnPersonal(app)
    const second = [user("first"), reply, user("again")]
    await post(app, second, { ...parentHeaders, "x-meridian-profile": "personal" })
    // The re-ask is refused on `work`, so the mapping on `personal` stays the newest.
    failing.add("work")
    const refused = await app.fetch(new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", ...parentHeaders, "x-meridian-profile": "work" },
      body: JSON.stringify({ model: "claude-opus-5-5", max_tokens: 64, stream: false, messages: second }),
    }))
    expect(refused.status).toBe(429)
    expect(await post(app, [...second, { role: "assistant", content: "new wor" }, user("branch prompt")], branching("once"))).toBe("forked")
    expect(queries.at(-1)).toMatchObject({ account: "personal", resumeAt: replyUuids[0] })
  })

  it.each([
    ["broke off", true], ["broke off", false], ["was stopped", true], ["was stopped", false],
  ] as const)("a signed conversation does not go on from a reply it asked for again when the new one %s (partial kept: %p)", async (how, kept) => {
    const key = Buffer.alloc(32, 0x71)
    process.env.MERIDIAN_OPENCODE_ATTESTATION_KEY = key.toString("base64url")
    const now = Math.floor(Date.now() / 1000)
    const signed = (turn: number) => ({
      ...parentHeaders,
      "x-meridian-opencode-turn": createPriorityAttestation({ generation: "oc1", sessionId: PARENT, agentId: "build", humanMessageId: `msg_${turn}`, issuedAt: now + turn }, key)!,
    })
    const app = createApp()
    const second = [user("first"), reply, user("again")]
    await post(app, [user("first")], signed(1), true)
    await post(app, second, signed(2), true)
    const stop = Promise.withResolvers<void>()
    cutOff = stop.promise
    const response = await app.fetch(new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", ...signed(3) },
      body: JSON.stringify({ model: "claude-opus-5-5", max_tokens: 64, stream: true, messages: second }),
    }))
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let seen = ""
    while (!seen.includes("a different ans")) seen += decoder.decode((await reader.read()).value, { stream: true })
    if (how === "broke off") {
      stop.resolve()
      while (!(await reader.read()).done);
    } else {
      await reader.cancel()
      stop.resolve()
    }
    const next = [...second, ...(kept ? [{ role: "assistant", content: "a different ans" }] : []), user("go on")]
    await post(createApp(), next, signed(4), true)
    expect(queries[3]).toMatchObject({ account: "work", resume: undefined })
    const sent = String(queries[3]!.prompt)
    for (const text of ["again", "go on", ...(kept ? ["a different ans"] : [])]) expect(sent).toContain(text)
    // The route went on with the new session.
    await post(createApp(), [...next, reply, user("more")], signed(5), true)
    expect(queries[4]).toMatchObject({ account: "work", resume: queries[3]!.target })
  })

  it("is the pointer's in active mode, which routes every unpinned request", async () => {
    process.env.MERIDIAN_ROUTING = "active"
    const app = createApp()
    await parentOnPersonal(app)
    expect(await post(app, BRANCHED, branching("once"))).toBe("replayed;reason=other-account")
    setActiveProfile("personal")
    expect(await post(app, BRANCHED, branching("once"))).toBe("forked")
  })

  it("is the parent's in sticky mode, on every turn of the child", async () => {
    process.env.MERIDIAN_ROUTING = "sticky"
    const app = createApp()
    const arms = new Set<string>()
    for (const suffix of ["a", "b", "c", "d", "e", "f"]) {
      queries = []
      const parent = `ses_parent_${suffix}`
      const child = { ...childHeaders, "x-opencode-session": `ses_child_${suffix}` }
      await post(app, [user("first")], { ...parentHeaders, "x-opencode-session": parent })
      expect(await post(app, BRANCHED, { ...branching("continue"), ...child, "x-meridian-branch-from": parent })).toBe("forked")
      await post(app, SECOND, child)
      expect(new Set(accounts()).size).toBe(1)
      arms.add(accounts()[0]!)
    }
    // The six parents hash to both accounts, so following them is not luck.
    expect(arms.size).toBe(2)
  })
})
