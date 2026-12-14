/**
 * Real HTTP ownership cases, run alone by npm test because their namespace and
 * SDK/log controls must outlive every proxy and its background maintenance.
 * The SDK is mocked; no Claude model or host transcript is used.
 */
import { describe, it, expect, beforeAll } from "bun:test"
import { AsyncLocalStorage } from "node:async_hooks"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk"
import { assertSyntheticClaudeBoundary, setSdkMock } from "./sdkMock"
import { setLoggerMock } from "./loggerMock"
import { setMcpToolsMock } from "./mcpToolsMock"
import { getSessionStoreDir, readSessionStoreSnapshot } from "../proxy/sessionStore"
import { closeStoreDatabase, peekStoreDatabase, STORE_DATABASE_NAME, type StoreDatabase } from "../proxy/session/storeDatabase"
import { computeLineageHash } from "../proxy/session/lineage"
import { assistantMessage, withMockSdkSessionId } from "./helpers"

type MockQueryParams = Parameters<typeof import("@anthropic-ai/claude-agent-sdk").query>[0]
let heldQuery: ((params: MockQueryParams) => AsyncGenerator<SDKMessage>) | undefined

interface ConcurrentLog {
  requestId?: string
  event: string
  error?: string
  reason?: string
  targetSessionId?: string
}
let concurrentLogs: ConcurrentLog[] | undefined
const mockLogContext = new AsyncLocalStorage<{ requestId?: string }>()
const concurrentLogEvents = new Set([
  "session.fresh_prepared", "session.publication_deferred", "session.fingerprint_publication_lost",
  "session.fork_abandon_failed", "upstream.completed", "response.completed", "error.unhandled", "proxy.error",
])

function stringField(value: unknown, key: string): string | undefined {
  if (value !== null && typeof value === "object" && key in value) {
    const field = Reflect.get(value, key)
    if (typeof field === "string") return field
  }
  return undefined
}

const namespaceKeys = ["MERIDIAN_CONFIG_DIR", "MERIDIAN_SESSION_DIR", "CLAUDE_CONFIG_DIR", "MERIDIAN_WORKDIR"] as const
let retainedFixtureRoot: string | undefined

beforeAll(async () => {
  // These process-owned mocks are not reset by a hook that could run before a
  // timed-out backend has joined. The dedicated Bun process owns their lifetime.
  setSdkMock(() => ({
    query: (params: MockQueryParams) => {
      if (!heldQuery) throw new Error("Concurrent SDK query has no fixture owner")
      return heldQuery(params)
    },
    createSdkMcpServer: () => ({ type: "sdk", name: "test", instance: {} }),
    tool: () => ({}),
  }), "integration-concurrent.test.ts")
  setMcpToolsMock(() => ({
    createOpencodeMcpServer: () => ({ type: "sdk", name: "opencode", instance: {} }),
  }))
  await assertSyntheticClaudeBoundary()
})

beforeAll(() => setLoggerMock(() => ({
  claudeLog: (event: string, data: unknown) => {
    if (concurrentLogs && concurrentLogEvents.has(event)) {
      concurrentLogs.push({
        requestId: mockLogContext.getStore()?.requestId,
        event,
        error: stringField(data, "error"),
        reason: stringField(data, "reason"),
        targetSessionId: stringField(data, "targetSessionId"),
      })
    }
  },
  withClaudeLogContext: (ctx: unknown, fn: () => unknown) =>
    mockLogContext.run({ requestId: stringField(ctx, "requestId") }, fn),
})))

const { createProxyServer } = await import("../proxy/server")

type OwnedResource = {
  state: string
  locator: { sessionId: string; configDir: string; projectDir?: string }
  activeLeases?: Record<string, { purpose?: "publication" }>
}
function allocateFixtureRoot(): string {
  try {
    // Preload must not delete paths that an unjoined owner can still use.
    return mkdtempSync(join(realpathSync(dirname(tmpdir())), "meridian-concurrent-"))
  } catch (cause) {
    throw new Error("Concurrent fixture failed during namespace allocation", { cause })
  }
}

// ============================================================
// CONCURRENT HEADERLESS REQUESTS
// ============================================================

describe("Integration: Concurrent independent headerless requests", () => {
  for (const completionOrder of ["together", "reverse order"] as const) {
    it(`publishes all 3 overlapping requests when they finish ${completionOrder}`, async () => {
      if (retainedFixtureRoot) {
        throw new Error(`Concurrent fixture setup blocked: prior cleanup retained ownership at ${retainedFixtureRoot}`)
      }
      const savedNamespace = new Map(namespaceKeys.map(key => [key, process.env[key]]))
      const fixtureRoot = retainedFixtureRoot = allocateFixtureRoot()
      const configDirectory = join(fixtureRoot, "meridian")
      const sessionDirectory = join(fixtureRoot, "sessions")
      const claudeDirectory = join(fixtureRoot, "claude")
      const workingDirectory = join(fixtureRoot, "workdir")
      // A completed immediate generator does not prove that all three SDK
      // queries overlap. Keep every writer active until the HTTP fixture has
      // observed all three, then drive their terminal publication explicitly.
      const fixtureId = crypto.randomUUID()
      const barrier = Promise.withResolvers<void>()
      const fixtures = Array.from({ length: 3 }, (_, index) => ({
        index,
        requestId: `concurrent-${fixtureId}-${index}`,
        prompt: `Concurrent ${fixtureId} request ${index}`,
        release: Promise.withResolvers<void>(),
        abort: new AbortController(),
        sdkTarget: undefined as string | undefined,
        status: undefined as number | undefined,
        sessionHeader: undefined as string | null | undefined,
        body: undefined as unknown,
      }))
      const started = new Set<number>()
      const finished: number[] = []
      let activeQueries = 0
      concurrentLogs = []
      const ownership: Array<{ stage: string; resources: OwnedResource[] }> = []
      const readOwnedResources = (database: StoreDatabase, stage: string): OwnedResource[] => {
        expect(getSessionStoreDir()).toBe(sessionDirectory)
        // Read committed rows, not the lifecycle cache. A separate libsql
        // connection can see a stale WAL view while native SQLite owns the store.
        const resources = database.all<{ record: string }>("SELECT record FROM lifecycle_resources ORDER BY key")
          .map(({ record }) => JSON.parse(record) as OwnedResource)
        ownership.push({ stage, resources })
        const expectedSessionIds = fixtures.map(({ index, sdkTarget }) => {
          if (typeof sdkTarget !== "string" || sdkTarget.length === 0) throw new Error(`SDK writer ${index} has no session ID`)
          return sdkTarget
        })
        expect(resources.map(resource => resource.locator.sessionId).sort()).toEqual(expectedSessionIds.sort())
        for (const resource of resources) {
          expect(resource.locator.configDir).toBe(claudeDirectory)
          expect(resource.locator.projectDir).toBe(workingDirectory)
        }
        return resources
      }
      const diagnostics = () => JSON.stringify({
        requests: fixtures.map(({ index, requestId, sdkTarget, status, sessionHeader, body }) =>
          ({ index, requestId, sdkTarget, status, sessionHeader, body })),
        started: [...started], finished, activeQueries, ownership, events: concurrentLogs,
      }).replaceAll(sessionDirectory, "<test-session-store>")
        .replaceAll(fixtureRoot, "<concurrent-fixture>")

      const mainDeadline = performance.now() + 10_000
      const bounded = async <T>(pending: Promise<T>, stage: string, timeoutMs = Math.max(1, mainDeadline - performance.now())): Promise<T> => {
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          return await Promise.race([pending, new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error(`Concurrent fixture did not reach ${stage}`)), timeoutMs)
          })])
        } finally {
          if (timer) clearTimeout(timer)
        }
      }

      heldQuery = params => (async function* () {
        const fixture = fixtures.find(candidate => params.prompt === candidate.prompt)
        if (!fixture) throw new Error("Concurrent SDK query did not match a fixture request")
        expect(params.options?.cwd).toBe(workingDirectory)
        expect(params.options?.env?.CLAUDE_CONFIG_DIR).toBe(claudeDirectory)
        fixture.sdkTarget = params.options?.sessionId
        const signal = params.options?.abortController?.signal
        const releaseOnAbort = () => fixture.release.resolve()
        signal?.addEventListener("abort", releaseOnAbort, { once: true })
        if (signal?.aborted) releaseOnAbort()
        activeQueries++
        started.add(fixture.index)
        if (started.size === fixtures.length) barrier.resolve()
        try {
          await fixture.release.promise
          signal?.throwIfAborted()
          yield withMockSdkSessionId(
            assistantMessage([{ type: "text", text: `Done ${fixture.index}.` }]), params.options,
          )
        } finally {
          activeQueries--
          finished.push(fixture.index)
          signal?.removeEventListener("abort", releaseOnAbort)
        }
      })()

      let proxy: ReturnType<typeof createProxyServer> | undefined
      let settled: Promise<unknown> | undefined
      let phase = "namespace setup"
      let failure: { phase: string; cause: unknown } | undefined
      let cleanupFailure: { phase: string; cause: unknown } | undefined
      let primaryEvidence = ""
      const cleanup: string[] = []
      try {
        for (const directory of [configDirectory, sessionDirectory, claudeDirectory, workingDirectory]) {
          mkdirSync(directory, { mode: 0o700 })
        }
        Object.assign(process.env, {
          MERIDIAN_CONFIG_DIR: configDirectory,
          MERIDIAN_SESSION_DIR: sessionDirectory,
          CLAUDE_CONFIG_DIR: claudeDirectory,
          MERIDIAN_WORKDIR: workingDirectory,
        })
        phase = "empty store verification"
        expect(getSessionStoreDir()).toBe(sessionDirectory)
        expect(existsSync(join(sessionDirectory, STORE_DATABASE_NAME))).toBe(false)
        expect(Object.values(readSessionStoreSnapshot(sessionDirectory))).toHaveLength(0)

        phase = "proxy creation"
        proxy = createProxyServer({
          port: 0, host: "127.0.0.1", maxConcurrent: 3,
          profiles: [{ id: "concurrent-fixture", claudeConfigDir: claudeDirectory }],
          defaultProfile: "concurrent-fixture",
        })
        const app = proxy.app
        phase = "SDK admission"
        const send = async (fixture: (typeof fixtures)[number]) => {
          const response = await app.fetch(new Request("http://localhost/v1/messages", {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-api-key": "dummy", "x-request-id": fixture.requestId },
            signal: fixture.abort.signal,
            body: JSON.stringify({
              model: "claude-sonnet-4-5",
              max_tokens: 1024,
              stream: false,
              messages: [{ role: "user", content: fixture.prompt }],
            }),
          }))
          fixture.status = response.status
          fixture.sessionHeader = response.headers.get("x-claude-session-id")
          fixture.body = await response.json()
          return response
        }
        const requests = fixtures.map(fixture => ({ fixture, response: send(fixture) }))
        const responses = requests.map(request => request.response)
        const httpSettled = settled = Promise.allSettled(responses)
        const earlyResponse = await bounded(Promise.race([barrier.promise, ...responses]), "all three SDK writers")
        if (earlyResponse) throw new Error(`HTTP ${earlyResponse.status} before all three SDK writers entered`)
        expect(activeQueries).toBe(3)
        expect(new Set(fixtures.map(fixture => fixture.sdkTarget)).size).toBe(3)
        phase = "held transcript ownership"
        const database = peekStoreDatabase(sessionDirectory)
        if (!database) throw new Error("SDK writers did not open the fixture store")
        for (const resource of readOwnedResources(database, phase)) {
          expect(resource.state).toBe("prepared")
          const leases = Object.values(resource.activeLeases ?? {})
          expect(leases.filter(lease => lease.purpose === "publication")).toHaveLength(1)
          expect(leases.filter(lease => lease.purpose !== "publication")).toHaveLength(1)
        }

        if (completionOrder === "together") {
          for (const fixture of fixtures) fixture.release.resolve()
        }
        for (const { fixture, response: pending } of requests.reverse()) {
          phase = `response ${fixture.index}`
          fixture.release.resolve()
          const response = await bounded(pending, phase)
          expect(response.status).toBe(200)
          expect(fixture.sessionHeader).toBe(fixture.sdkTarget)
          expect(fixture.body).toMatchObject({
            type: "message", role: "assistant", stop_reason: "end_turn",
            content: [{ type: "text", text: `Done ${fixture.index}.` }],
          })
        }
        phase = "HTTP settlement"
        await bounded(httpSettled, phase)
        expect([...finished].sort()).toEqual([0, 1, 2])
        if (completionOrder === "reverse order") expect(finished).toEqual([2, 1, 0])
        expect(activeQueries).toBe(0)
        expect(proxy.getInFlightCount?.()).toBe(0)

        phase = "committed store writes"
        await bounded(database.settled(), phase)
        phase = "published response lineage"
        const mappings = Object.values(readSessionStoreSnapshot(sessionDirectory))
        expect(mappings).toHaveLength(fixtures.length)
        for (const fixture of fixtures) {
          const ownedMappings = mappings.filter(mapping => mapping.claudeSessionId === fixture.sdkTarget)
          expect(ownedMappings).toHaveLength(1)
          expect(ownedMappings[0]?.messageCount).toBe(1)
          expect(ownedMappings[0]?.lineageHash).toBe(computeLineageHash([{ role: "user", content: fixture.prompt }]))
          expect(ownedMappings[0]?.currentTranscript?.sessionId).toBe(fixture.sdkTarget)
          expect(ownedMappings[0]?.currentTranscript?.configDir).toBe(claudeDirectory)
          expect(ownedMappings[0]?.currentTranscript?.projectDir).toBe(workingDirectory)
        }
        phase = "published transcript ownership"
        for (const resource of readOwnedResources(database, phase)) {
          expect(resource.state).toBe("live")
          expect(Object.keys(resource.activeLeases ?? {})).toHaveLength(0)
        }
      } catch (cause) {
        failure = { phase, cause }
      } finally {
        // Save the assertion evidence before cleanup can fail or stall. The
        // early failure record also survives an outer test-runner timeout.
        primaryEvidence = diagnostics()
        if (failure) console.error(`[concurrent fixture failure: ${failure.phase}] ${primaryEvidence}`)
        let cleanupPhase = "release held requests"
        const joinCleanup = async (name: string, operation: () => Promise<unknown>): Promise<void> => {
          cleanupPhase = name
          await bounded(operation(), `cleanup ${name}`, 4_000)
          cleanup.push(name)
        }
        try {
          for (const fixture of fixtures) {
            fixture.release.resolve()
            if (failure) fixture.abort.abort(new Error("Concurrent fixture cleanup"))
          }
          const httpSettled = settled
          if (httpSettled) await joinCleanup("HTTP requests", () => httpSettled)
          const ownedProxy = proxy
          if (ownedProxy) {
            await joinCleanup("GC sweep", () => {
              if (!ownedProxy.sweepSessionGc) throw new Error("Concurrent proxy has no GC join")
              return ownedProxy.sweepSessionGc()
            })
            await joinCleanup("backend close", () => {
              if (!ownedProxy.closeBackend) throw new Error("Concurrent proxy has no backend join")
              return ownedProxy.closeBackend()
            })
          }
          await joinCleanup("store database close", () => closeStoreDatabase(sessionDirectory))
          cleanupPhase = "namespace restoration"
          heldQuery = undefined
          concurrentLogs = undefined
          for (const [key, value] of savedNamespace) {
            if (value === undefined) delete process.env[key]
            else process.env[key] = value
          }
          retainedFixtureRoot = undefined
          cleanupPhase = "fixture directory removal"
          rmSync(fixtureRoot, { recursive: true })
          cleanup.push(cleanupPhase)
        } catch (cause) {
          cleanupFailure = { phase: cleanupPhase, cause }
          const message = cause instanceof Error ? cause.message : String(cause)
          console.error(`[concurrent fixture cleanup: ${cleanupPhase}] ${message}; fixture path: ${fixtureRoot}`)
        }
      }
      if (failure || cleanupFailure) {
        const errors: Error[] = []
        if (failure) errors.push(new Error(failure.phase, { cause: failure.cause }))
        if (cleanupFailure) errors.push(new Error(`cleanup: ${cleanupFailure.phase}`, { cause: cleanupFailure.cause }))
        const phases = errors.map(error => error.message).join(", ")
        throw new Error(`Concurrent fixture failed during ${phases}\n${primaryEvidence}\ncleanup completed=${JSON.stringify(cleanup)}`, {
          cause: errors.length === 1 ? errors[0] : new AggregateError(errors),
        })
      }
    }, 30_000)
  }
})
