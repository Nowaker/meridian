/**
 * A keyed turn must not lose its answer to an unrelated conversation.
 *
 * A turn whose key has no mapping yet (a conversation's first turn on an
 * account, including one that just moved there) fences publication on the
 * key's absence generation, which is named by one of 65,536 shared slots.
 * Every write to any mapping in that slot used to advance it, so each turn of
 * a busy conversation in the same slot failed the fresh turn with "Shared
 * session mapping changed before publication" after the model had answered,
 * and the next turn, fresh again, failed the same way.
 *
 * A resumed turn whose mapping is gone by then is no different: the client has
 * the answer, and nothing is left that a later turn could wrongly resume.
 */
import { installModelsMock } from "./modelsMock"
import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { installSdkMock } from "./sdkMock"
import { installLoggerMock } from "./loggerMock"
import { installMcpToolsMock } from "./mcpToolsMock"
import { readSessionGcSnapshot } from "../proxy/sessionLifecycle"
import {
  evictSharedSession,
  lookupPriorityAssignmentResult,
  lookupSharedSession,
  lookupSharedSessionResult,
  setSessionStoreDir,
  storeSharedSession,
} from "../proxy/sessionStore"
import {
  assistantMessage,
  blockStop,
  messageDelta,
  messageStart,
  messageStop,
  resolveMockSdkSessionId,
  textBlockStart,
  textDelta,
} from "./helpers"

let releaseTurn: () => void = () => {}
let turnStarted: Promise<void> = Promise.resolve()
let markTurnStarted: () => void = () => {}
let queryCalls = 0
let lastQuery: { prompt?: unknown; options?: { resume?: string; sessionId?: string } } = {}
const logged: string[] = []

function armTurn(): void {
  turnStarted = new Promise<void>(resolve => { markTurnStarted = resolve })
}

installSdkMock(() => ({
  query: (params: { prompt?: unknown; options?: { resume?: string; sessionId?: string } }) => {
    queryCalls++
    lastQuery = params
    const sessionId = resolveMockSdkSessionId(params?.options, `sdk-keyed-cas-${queryCalls}`)
    const held = new Promise<void>(resolve => { releaseTurn = resolve })
    const generator = (async function* () {
      yield { ...messageStart(), session_id: sessionId }
      markTurnStarted()
      await held
      yield { ...textBlockStart(0), session_id: sessionId }
      yield { ...textDelta(0, "ok"), session_id: sessionId }
      yield { ...blockStop(0), session_id: sessionId }
      yield { ...messageDelta("end_turn"), session_id: sessionId }
      yield { ...messageStop(), session_id: sessionId }
      yield { ...assistantMessage([{ type: "text", text: "ok" }]), session_id: sessionId }
    })()
    return Object.assign(generator, { close: () => {} })
  },
  createSdkMcpServer: () => ({ type: "sdk", name: "test", instance: {} }),
  tool: () => ({}),
}), "keyed-publication-cas.test.ts")

installLoggerMock(() => ({
  claudeLog: (event: string) => { logged.push(event) },
  withClaudeLogContext: (_ctx: unknown, fn: () => unknown) => fn(),
}))

installMcpToolsMock(() => ({
  createOpencodeMcpServer: () => ({ type: "sdk", name: "opencode", instance: {} }),
}))

installModelsMock(() => ({
  mapModelToClaudeModel: () => "sonnet",
  resolveClaudeExecutableAsync: async () => "claude",
  getClaudeAuthStatusAsync: async () => ({ loggedIn: true, email: "test@test.com", subscriptionType: "max" }),
  getAuthCacheInfo: () => ({ lastCheckedAt: 0, lastSuccessAt: 0, isFailure: false }),
  hasExtendedContext: () => false,
  stripExtendedContext: (m: string) => m,
  isClosedControllerError: (e: unknown) => e instanceof Error && e.message.includes("controller is closed"),
  recordExtendedContextUnavailable: () => {},
  isExtendedContextKnownUnavailable: () => false,
}))

const { createProxyServer, clearSessionCache } = await import("../proxy/server")
const { resetActiveProfile } = await import("../proxy/profiles")
const { __setFetchOAuthUsageOverride } = await import("../proxy/oauthUsage")
const { telemetryStore } = await import("../telemetry")

// Profile config dirs live under a private temporary root, never the host's
// real home: the proxy resolves them on disk.
const profileRoot = mkdtempSync(join(tmpdir(), "meridian-keyed-cas-profiles-"))
afterAll(() => rmSync(profileRoot, { recursive: true, force: true }))
const profiles = [{ id: "personal", claudeConfigDir: join(profileRoot, "personal") }]

const FIRST_TURN = [{ role: "user", content: "hi" }]
const SECOND_TURN = [...FIRST_TURN, { role: "assistant", content: "ok" }, { role: "user", content: "again" }]

/** Another mapping key whose absence generation shares `key`'s slot. */
function slotNeighbor(key: string): string {
  const slot = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 4)
  const target = slot(key)
  for (let index = 0; ; index++) {
    const candidate = `personal:neighbor-${index}`
    if (candidate !== key && slot(candidate) === target) return candidate
  }
}

function generationOf(key: string): string | undefined {
  const found = lookupSharedSessionResult(key)
  if (found.status === "error") throw found.error
  return found.generation
}

function turn(sessionId: string, messages = FIRST_TURN, stream = false): Request {
  return new Request("http://localhost/v1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-opencode-session": sessionId },
    body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 128, stream, messages }),
  })
}

type ProxyApp = ReturnType<typeof createProxyServer>["app"]

/** Everything the last SDK query was given to read, whether as text or as messages. */
async function promptText(): Promise<string> {
  const { prompt } = lastQuery
  if (typeof prompt === "string") return prompt
  const messages: unknown[] = []
  for await (const message of prompt as AsyncIterable<unknown>) messages.push(message)
  return JSON.stringify(messages)
}

/** Run one turn, doing `whileHeld` after the model started and before it answers. */
async function turnWith(app: ProxyApp, request: Request, whileHeld: () => Promise<void> = async () => {}) {
  armTurn()
  const pending = app.fetch(request)
  await turnStarted
  await whileHeld()
  releaseTurn()
  const response = await pending
  return { status: response.status, text: await response.text() }
}

describe("absence generation slots", () => {
  let sessionDir = ""

  beforeEach(() => {
    sessionDir = mkdtempSync(join(tmpdir(), "meridian-keyed-cas-store-"))
    setSessionStoreDir(sessionDir)
  })

  afterEach(() => {
    rmSync(sessionDir, { recursive: true, force: true })
  })

  it("does not move when another mapping in the slot is written", async () => {
    const key = "personal:fresh"
    const neighbor = slotNeighbor(key)
    const absent = generationOf(key)

    expect(await storeSharedSession(neighbor, "sdk-neighbor", 1)).toBeTruthy()
    expect(await storeSharedSession(neighbor, "sdk-neighbor", 3)).toBeTruthy()

    expect(generationOf(key)).toBe(absent)
    expect(await storeSharedSession(key, "sdk-fresh", 1, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, absent)).toBeTruthy()
  }, 20_000)

  it("still fences a key that was created and removed again", async () => {
    const key = "personal:aba"
    const absent = generationOf(key)

    const created = await storeSharedSession(key, "sdk-other", 1)
    expect(created).toBeTruthy()
    expect(await evictSharedSession(key, created || undefined)).toBe(true)

    expect(lookupSharedSessionResult(key).status).toBe("missing")
    expect(generationOf(key)).not.toBe(absent)
    expect(await storeSharedSession(key, "sdk-stale", 1, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, absent)).toBe(false)
  }, 20_000)
})

describe("keyed turn publication", () => {
  let sessionDir = ""

  beforeEach(async () => {
    sessionDir = mkdtempSync(join(tmpdir(), "meridian-keyed-cas-"))
    setSessionStoreDir(sessionDir)
    resetActiveProfile()
    await clearSessionCache()
    queryCalls = 0
    logged.length = 0
    armTurn()
  })

  afterEach(async () => {
    releaseTurn()
    await Bun.sleep(25)
    rmSync(sessionDir, { recursive: true, force: true })
  })

  for (const stream of [false, true]) {
    const mode = stream ? "stream" : "non-stream"

    it(`publishes a fresh ${mode} turn while a slot neighbor keeps writing`, async () => {
      const { app } = createProxyServer({ port: 0, host: "127.0.0.1", silent: true, profiles })
      const id = `neighbor-${mode}`
      const neighbor = slotNeighbor(`personal:${id}`)

      const first = await turnWith(app, turn(id, FIRST_TURN, stream), async () => {
        expect(await storeSharedSession(neighbor, "sdk-neighbor", 1)).toBeTruthy()
      })
      expect(first.text).not.toContain("Shared session mapping changed")
      expect(first.status).toBe(200)
      expect(lookupSharedSession(`personal:${id}`)?.messageCount).toBe(FIRST_TURN.length)
    }, 20_000)
  }

  const key = (id: string) => `personal:${id}`
  const losses = {
    cleared: () => clearSessionCache(),
    evicted: async (id: string) => { expect(await evictSharedSession(key(id))).toBe(true) },
  }

  for (const stream of [false, true]) for (const loss of ["cleared", "evicted"] as const) {
    const mode = stream ? "stream" : "non-stream"

    it(`delivers a resumed ${mode} turn whose mapping was ${loss} meanwhile, and the next one replays everything`, async () => {
      const { app } = createProxyServer({ port: 0, host: "127.0.0.1", silent: true, profiles })
      const id = `${loss}-${mode}`
      await turnWith(app, turn(id, FIRST_TURN, stream))
      const source = lookupSharedSession(key(id))?.claudeSessionId
      expect(source).toBeString()

      const second = await turnWith(app, turn(id, SECOND_TURN, stream), () => losses[loss](id))
      expect(lastQuery.options?.resume).toBe(source)
      expect(second.status).toBe(200)
      expect(second.text).toContain("ok")
      expect(second.text).not.toContain('"type":"error"')
      if (stream) expect(second.text).toContain("event: message_stop")
      expect(logged).toContain("session.keyed_publication_lost")
      expect(lookupSharedSessionResult(key(id)).status).toBe("missing")

      const fork = lastQuery.options?.sessionId
      expect(fork).toBeString()

      const third = await turnWith(app, turn(id, [...SECOND_TURN,
        { role: "assistant", content: "the lost answer" }, { role: "user", content: "and now" }], stream))
      expect(third.status).toBe(200)
      expect(lastQuery.options?.resume).toBeUndefined()
      const replayed = await promptText()
      for (const text of ["hi", "again", "the lost answer", "and now"]) expect(replayed).toContain(text)
      expect(lookupSharedSession(key(id))?.messageCount).toBe(5)

      // The lost turn's fork is retired, not left live without a mapping. The
      // third turn waited for the second to finish, cleanup included.
      const resource = Object.values(readSessionGcSnapshot(sessionDir).resources as Record<string, { locator: { sessionId: string }; state: string }>)
        .find(candidate => candidate.locator.sessionId === fork)
      expect(resource?.state).toBe("retired")
    }, 20_000)
  }

  for (const stream of [false, true]) {
    it(`still fails a resumed ${stream ? "stream" : "non-stream"} turn whose mapping another writer replaced`, async () => {
      const { app } = createProxyServer({ port: 0, host: "127.0.0.1", silent: true, profiles })
      const id = `replaced-${stream}`
      await turnWith(app, turn(id, FIRST_TURN, stream))
      const second = await turnWith(app, turn(id, SECOND_TURN, stream), async () => {
        expect(await storeSharedSession(key(id), "sdk-winner", 3)).toBeTruthy()
      })
      expect(second.text).toContain("Shared session mapping changed before publication")
      expect(lookupSharedSession(key(id))?.claudeSessionId).toBe("sdk-winner")

      // Sent again as it says, the turn neither resumes the other writer's
      // transcript nor its own failed one, and tells every step once.
      expect(second.text).toContain('"recovery":{"kind":"retry","retry_at":null,"reason":"session_conflict"}')
      const failed = lastQuery.options?.sessionId
      const again = await turnWith(app, turn(id, SECOND_TURN, stream))
      expect(again.status).toBe(200)
      expect(again.text).not.toContain('"type":"error"')
      expect(lastQuery.options?.resume).toBeUndefined()
      expect(lastQuery.options?.sessionId).not.toBe(failed)
      expect((await promptText()).split("again").length - 1).toBe(1)
    }, 20_000)
  }

  it("delivers a resumed stream turn routed active+priority without a signed turn when the store was cleared meanwhile", async () => {
    // How the turns lost on 2026-12-23 were routed. Without a signed turn
    // identity a pool hop makes no priority publication, so its answer stands.
    const savedRouting = process.env.MERIDIAN_ROUTING
    const savedOrder = process.env.MERIDIAN_PROFILE_ORDER
    process.env.MERIDIAN_ROUTING = "active+priority"
    process.env.MERIDIAN_PROFILE_ORDER = "personal,spare"
    __setFetchOAuthUsageOverride(async () => null)
    try {
      const { app } = createProxyServer({ port: 0, host: "127.0.0.1", silent: true, defaultProfile: "personal",
        profiles: [...profiles, { id: "spare", claudeConfigDir: join(profileRoot, "spare") }] })
      const id = "pool-hop"
      const hop = async (requestId: string, messages: typeof FIRST_TURN, whileHeld?: () => Promise<void>) => {
        const request = turn(id, messages, true)
        request.headers.set("x-request-id", requestId)
        const result = await turnWith(app, request, whileHeld)
        const row = telemetryStore.getRecent({ limit: 50 }).find(candidate => candidate.requestId === requestId)
        return { ...result, row }
      }
      const noDurableRoute = () => expect(lookupPriorityAssignmentResult(`opencode:${id}`))
        .toMatchObject({ status: "missing", attempt: undefined })

      expect((await hop("pool-hop-1", FIRST_TURN)).status).toBe(200)
      const source = lookupSharedSession(key(id))?.claudeSessionId
      expect(source).toBeString()
      noDurableRoute()

      const second = await hop("pool-hop-2", SECOND_TURN, () => clearSessionCache())
      expect(lastQuery.options?.resume).toBe(source)
      expect(second.text).not.toContain('"type":"error"')
      expect(second.text).toContain("ok")
      expect(second.text).toContain("event: message_stop")
      expect(second.row).toMatchObject({ routeKind: "active+priority-hop", profileId: "personal", status: 200, isResume: true, error: null })
      expect(logged).toContain("session.keyed_publication_lost")
      noDurableRoute()

      const third = await hop("pool-hop-3", [...SECOND_TURN,
        { role: "assistant", content: "the lost answer" }, { role: "user", content: "and now" }])
      expect(third.text).not.toContain('"type":"error"')
      expect(third.row).toMatchObject({ routeKind: "active+priority-hop", status: 200 })
      expect(lastQuery.options?.resume).toBeUndefined()
      const replayed = await promptText()
      for (const text of ["hi", "again", "the lost answer", "and now"]) expect(replayed).toContain(text)
      expect(lookupSharedSession(key(id))?.messageCount).toBe(5)
    } finally {
      __setFetchOAuthUsageOverride(null)
      if (savedRouting === undefined) delete process.env.MERIDIAN_ROUTING
      else process.env.MERIDIAN_ROUTING = savedRouting
      if (savedOrder === undefined) delete process.env.MERIDIAN_PROFILE_ORDER
      else process.env.MERIDIAN_PROFILE_ORDER = savedOrder
    }
  }, 20_000)
})
