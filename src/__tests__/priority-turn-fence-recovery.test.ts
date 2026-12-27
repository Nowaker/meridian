/**
 * Fenced priority turns on this fork's session store (sessions.db). Upstream's
 * bookkeeping-session-turn-fence-recovery.test.ts covers the same on the SQLite
 * bookkeeping backend, which this build refuses to run.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createHash } from "node:crypto"
import { installSdkMock } from "./sdkMock"
import { installLoggerMock } from "./loggerMock"
import { installMcpToolsMock } from "./mcpToolsMock"
import { createOwnedCredentialStore } from "./modelsMock"
import {
  assistantMessage,
  blockStop,
  messageDelta,
  messageStart,
  messageStop,
  textBlockStart,
  textDelta,
  withMockSdkSessionId,
} from "./helpers"
import { createPriorityAttestation } from "../../plugin/priority-attestation"
import { BookkeepingCommitUncertainError } from "../proxy/session/bookkeeping/database"
import { processSessionTurns } from "../proxy/session/turnCoordinator"

const PRIORITY_KEY = Buffer.alloc(32, 0x71)
const PRIORITY_KEY_B64 = PRIORITY_KEY.toString("base64url")

let loggedEvents: Array<{ event: string; fields?: Record<string, unknown> }> = []
let failProfileConfigDir: string | undefined

installSdkMock(() => ({
  query: (params: { options?: { sessionId?: string; resume?: string; includePartialMessages?: boolean; env?: Record<string, string> } }) =>
    (async function* () {
      const configDir = params.options?.env?.CLAUDE_CONFIG_DIR ?? ""
      if (failProfileConfigDir && configDir.includes(failProfileConfigDir)) {
        throw new Error("API Error: 429 rate limited")
      }
      if (params.options?.includePartialMessages) {
        yield withMockSdkSessionId(messageStart(), params.options)
        yield withMockSdkSessionId(textBlockStart(0), params.options)
        yield withMockSdkSessionId(textDelta(0, "ok"), params.options)
        yield withMockSdkSessionId(blockStop(0), params.options)
        yield withMockSdkSessionId(messageDelta("end_turn"), params.options)
        yield withMockSdkSessionId(messageStop(), params.options)
      }
      yield withMockSdkSessionId(assistantMessage([{ type: "text", text: "ok" }]), params.options)
    })(),
  createSdkMcpServer: () => ({ type: "sdk", name: "test", instance: {} }),
  tool: () => ({}),
}), "priority-turn-fence-recovery.test.ts")

installLoggerMock(() => ({
  claudeLog: (event: string, fields?: Record<string, unknown>) => {
    loggedEvents.push({ event, fields })
  },
  withClaudeLogContext: (_ctx: unknown, callback: () => unknown) => callback(),
}))

installMcpToolsMock(() => ({
  createOpencodeMcpServer: () => ({ type: "sdk", name: "opencode", instance: {} }),
}))

const { createProxyServer, clearSessionCache } = await import("../proxy/server")
const sessionStore = await import("../proxy/sessionStore")
const { resetActiveProfile } = await import("../proxy/profiles")
const { __setFetchOAuthUsageOverride, resetOAuthUsageCache } = await import("../proxy/oauthUsage")
const { rateLimitStore } = await import("../proxy/rateLimitStore")

const SECRET_TOKEN = "sk-ant-oat01-SENSITIVE_SECRET_12345"

function turnLockPath(storeDir: string, sessionId: string): string {
  const hash = createHash("sha256").update(`session:${sessionId}`).digest("hex")
  return join(storeDir, "turn-locks", `${hash}.lock`)
}

function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const tick = () => {
      if (predicate()) return resolve()
      if (Date.now() - started > timeoutMs) return reject(new Error("Timed out waiting for condition"))
      setTimeout(tick, 10)
    }
    tick()
  })
}

function signedOpenCodeHeaders(sessionId: string, humanMessageId: string, issuedAt: number): Record<string, string> {
  const token = createPriorityAttestation({
    generation: "oc1",
    sessionId,
    agentId: "build",
    humanMessageId,
    issuedAt,
  }, PRIORITY_KEY)
  if (!token) throw new Error("failed to create priority attestation")
  return {
    "content-type": "application/json",
    "x-opencode-session": sessionId,
    "x-opencode-request": humanMessageId,
    "x-opencode-agent-name": "build",
    "x-opencode-agent-mode": "primary",
    "x-meridian-opencode-turn": token,
  }
}

let root: string
let directory: string
let proxy: ReturnType<typeof createProxyServer> | undefined
let spies: Array<ReturnType<typeof spyOn>>
let plogLines: string[]
let consoleErrorSpy: ReturnType<typeof spyOn> | undefined
let consoleLogSpy: ReturnType<typeof spyOn> | undefined
let storeOverride: ReturnType<typeof spyOn> | undefined
let baseIssuedAt = Math.floor(Date.now() / 1000)

const savedEnv: Record<string, string | undefined> = {}
const envKeys = [
  "MERIDIAN_ROUTING",
  "MERIDIAN_PROFILE_ORDER",
  "MERIDIAN_OPENCODE_ATTESTATION_KEY",
  "MERIDIAN_PRIORITY_FAILBACK",
  "MERIDIAN_PASSTHROUGH",
  "MERIDIAN_SESSION_GC_GRACE_MS",
  "MERIDIAN_NO_UPDATE_CHECK",
  "MERIDIAN_CONFIG_DIR",
  "MERIDIAN_WORKDIR",
  "MERIDIAN_PROFILES_DIR",
  "MERIDIAN_SESSION_TURN_FENCE_RETRY_MS",
  "MERIDIAN_SESSION_TURN_FENCE_RETRY_MAX_MS",
  "MERIDIAN_PROFILES",
]

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "meridian-priority-fence-")))
  directory = join(root, "sessions")
  const configDir = join(root, "config")
  const profilesDir = join(root, "profiles")
  const workDir = join(profilesDir, "prof-work")
  const spareDir = join(profilesDir, "prof-spare")
  mkdirSync(configDir, { recursive: true })
  mkdirSync(workDir, { recursive: true })
  mkdirSync(spareDir, { recursive: true })
  const expiresAt = Date.now() + 6 * 3_600_000
  for (const [id, dir] of [["prof-work", workDir], ["prof-spare", spareDir]] as const) {
    writeFileSync(join(dir, ".credentials.json"), JSON.stringify({
      claudeAiOauth: { accessToken: `fake-${id}`, refreshToken: "fake-refresh", expiresAt, subscriptionType: "max" },
    }))
  }
  const tokens = await import("../proxy/tokenRefresh")
  tokens.setCredentialStorePlatformForTests("linux")
  storeOverride = spyOn(tokens, "createPlatformCredentialStore").mockImplementation(options =>
    createOwnedCredentialStore(root, options?.claudeConfigDir ?? workDir))
  baseIssuedAt = Math.floor(Date.now() / 1000)
  for (const key of envKeys) savedEnv[key] = process.env[key]
  Object.assign(process.env, {
    MERIDIAN_ROUTING: "active+priority",
    MERIDIAN_PROFILE_ORDER: "prof-work,prof-spare",
    MERIDIAN_OPENCODE_ATTESTATION_KEY: PRIORITY_KEY_B64,
    MERIDIAN_PRIORITY_FAILBACK: "next-user-turn",
    MERIDIAN_PASSTHROUGH: "0",
    MERIDIAN_SESSION_GC_GRACE_MS: "3600000",
    MERIDIAN_NO_UPDATE_CHECK: "1",
    MERIDIAN_CONFIG_DIR: configDir,
    MERIDIAN_WORKDIR: root,
    MERIDIAN_PROFILES_DIR: profilesDir,
    MERIDIAN_SESSION_TURN_FENCE_RETRY_MS: "25",
    MERIDIAN_SESSION_TURN_FENCE_RETRY_MAX_MS: "50",
  })
  delete process.env.MERIDIAN_PROFILES
  resetOAuthUsageCache()
  resetActiveProfile()
  rateLimitStore.clear()
  __setFetchOAuthUsageOverride(async () => null)
  sessionStore.setSessionStoreDir(directory)
  loggedEvents = []
  spies = []
  failProfileConfigDir = undefined
  plogLines = []
  consoleErrorSpy = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    plogLines.push(args.map(String).join(" "))
  })
  consoleLogSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    plogLines.push(args.map(String).join(" "))
  })

  await clearSessionCache()
  proxy = createProxyServer({
    port: 0,
    host: "127.0.0.1",
    silent: false,
    profiles: [
      { id: "prof-work", claudeConfigDir: workDir },
      { id: "prof-spare", claudeConfigDir: spareDir },
    ],
    defaultProfile: "prof-work",
  })
})

afterEach(async () => {
  for (const spy of spies) spy.mockRestore()
  storeOverride?.mockRestore()
  storeOverride = undefined
  consoleErrorSpy?.mockRestore()
  consoleLogSpy?.mockRestore()
  proxy?.beginDrain?.()
  await proxy?.closeBackend?.()
  proxy = undefined
  await clearSessionCache()
  sessionStore.setSessionStoreDir(null)
  __setFetchOAuthUsageOverride(null)
  rateLimitStore.clear()
  resetActiveProfile()
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(root, { recursive: true, force: true })
})

const opening = [{ role: "user", content: "hello priority" }]
const followUp = [...opening, { role: "assistant", content: "ok" }, { role: "user", content: "switch account" }]

function turn(sessionId: string, humanMessageId: string, issuedAt: number, body: Record<string, unknown>, signal?: AbortSignal) {
  return proxy!.app.fetch(new Request("http://localhost/v1/messages", {
    method: "POST",
    headers: signedOpenCodeHeaders(sessionId, humanMessageId, issuedAt),
    body: JSON.stringify({ model: "haiku", ...body }),
    ...(signal ? { signal } : {}),
  }))
}

/** Publishes the first turn on prof-work and returns what the store holds of it. */
async function publishOnWork(sessionId: string) {
  const publish = sessionStore.storeSharedSessionAndPriorityAssignment
  let published: { key: string; routeKey: string; claudeSessionId: string } | undefined
  const spy = spyOn(sessionStore, "storeSharedSessionAndPriorityAssignment").mockImplementation((options, beforePublish) => {
    published = { key: options.key, routeKey: options.priority.routeKey, claudeSessionId: options.claudeSessionId }
    return publish(options, beforePublish)
  })
  const response = await turn(sessionId, "turn-1", baseIssuedAt - 10, { stream: false, messages: opening })
  expect(response.status).toBe(200)
  await response.text()
  spy.mockRestore()
  if (!published) throw new Error("the first turn published no route")
  return { ...published, publish }
}

function expectRestoredTo(first: { key: string; routeKey: string; claudeSessionId: string }) {
  const state = sessionStore.lookupPriorityRecoveryState(first.routeKey, first.key)
  if (state.status !== "ok" || state.assignment.status !== "found" || state.mapping.status !== "found") throw new Error("route or mapping is missing")
  expect(state.assignment.assignment).toMatchObject({ profileId: "prof-work", mappingKey: first.key })
  expect(state.assignment.attempt).toMatchObject({ blocked: true, ownerToken: null })
  expect(state.mapping.session.claudeSessionId).toBe(first.claudeSessionId)
  expect(state).toMatchObject({ rollbackMarker: null, mappingRollbackProtected: false })
  expect(Object.keys(sessionStore.readSessionStoreSnapshot())).toEqual([first.key])
}

describe("fenced priority turns on sessions.db", () => {
  it("holds a failed rollback until mapping, route, protection and attempt are settled together", async () => {
    const sessionId = "priority-rollback-1"
    const turnKey = `session:${sessionId}`
    const first = await publishOnWork(sessionId)

    failProfileConfigDir = "prof-work"
    const recover = sessionStore.recoverPriorityPublicationRollback
    let recoverCalls = 0
    let allowRecover = false
    const abort = new AbortController()
    spies.push(
      spyOn(sessionStore, "rollbackSharedSessionAndPriorityAssignment").mockImplementation(() =>
        Promise.reject(Object.assign(new Error(`rollback fault ${SECRET_TOKEN}`), { code: "SQLITE_BUSY" }))),
      spyOn(sessionStore, "recoverPriorityPublicationRollback").mockImplementation(options => {
        recoverCalls++
        return allowRecover ? recover(options) : Promise.resolve(false)
      }),
      // The client goes away right after the second turn is published on prof-spare.
      spyOn(sessionStore, "storeSharedSessionAndPriorityAssignment").mockImplementation(async (options, beforePublish) => {
        const result = await first.publish(options, beforePublish)
        if (result) abort.abort()
        return result
      }),
    )
    await (await turn(sessionId, "turn-2", baseIssuedAt - 5, { stream: true, messages: followUp }, abort.signal)).text()

    await waitFor(() => recoverCalls >= 2)
    expect(processSessionTurns.getFenceReason(turnKey)).toBe("priority_rollback_exception")
    expect(existsSync(turnLockPath(directory, sessionId))).toBe(true)
    expect(`${plogLines.join("\n")}\n${JSON.stringify(loggedEvents)}`).not.toContain(SECRET_TOKEN)
    const held = sessionStore.lookupPriorityRecoveryState(first.routeKey, first.key)
    expect(held).toMatchObject({ status: "ok", mappingRollbackProtected: true, rollbackMarker: { mappingKey: first.key } })

    allowRecover = true
    await waitFor(() => processSessionTurns.getFenceReason(turnKey) === undefined && !existsSync(turnLockPath(directory, sessionId)))
    expectRestoredTo(first)
    expect(loggedEvents.some(entry => entry.event === "session.turn_fence_recovered")).toBe(true)
  })

  it("takes back a publication that landed although its commit reported a failure", async () => {
    const sessionId = "priority-uncertain-1"
    const turnKey = `session:${sessionId}`
    const first = await publishOnWork(sessionId)

    failProfileConfigDir = "prof-work"
    const block = sessionStore.blockPriorityAttempt
    let blockCalls = 0
    spies.push(
      // The attempt stays pending, so the recovery has to settle it with the rest.
      spyOn(sessionStore, "blockPriorityAttempt").mockImplementation((route, token) =>
        ++blockCalls === 1 ? Promise.resolve(false) : block(route, token)),
      spyOn(sessionStore, "storeSharedSessionAndPriorityAssignment").mockImplementation(async (options, beforePublish) => {
        await first.publish(options, beforePublish)
        throw new BookkeepingCommitUncertainError(`commit fault ${SECRET_TOKEN}`)
      }),
    )
    const second = await turn(sessionId, "turn-2", baseIssuedAt - 5, { stream: false, messages: followUp })
    expect(second.status).toBe(503)
    expect(await second.text()).not.toContain(SECRET_TOKEN)
    expect(processSessionTurns.getFenceReason(turnKey)).toBe("publication_commit_uncertain")

    await waitFor(() => processSessionTurns.getFenceReason(turnKey) === undefined && !existsSync(turnLockPath(directory, sessionId)))
    expectRestoredTo(first)
  })
})
