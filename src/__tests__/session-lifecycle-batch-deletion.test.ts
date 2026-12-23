/**
 * One deletion child per claimed batch and config directory. A child per
 * transcript started a Node process that loaded the SDK for every deletion:
 * on a busy host about one every 1.4 s, beside the Claude Code launches.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import {
  getTranscriptResourceKey,
  prepareFork,
  readSessionGcSnapshot,
  runGc,
  type TranscriptLocator,
} from "../proxy/sessionLifecycle"

interface StoredResource {
  state: string
  lastError?: string
  deletionToken?: string
  deletionExecutor?: unknown
}

interface DeletionRecord {
  pid: number
  sessionId: string
  configDir: string
  dir: string | null
}

const tempRoots: string[] = []

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

/** Stand-in for the SDK: logs which child deleted what, and fails or hangs on request. */
function stubSdkSource(log: string): string {
  return `\
import { appendFileSync } from "node:fs"
import { createServer } from "node:net"
export async function deleteSession(sessionId, options) {
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({
    pid: process.pid, sessionId, configDir: process.env.CLAUDE_CONFIG_DIR, dir: options?.dir ?? null,
  }) + "\\n")
  if (sessionId.startsWith("fail-")) throw new Error("injected deletion failure")
  if (sessionId.startsWith("hang-")) {
    createServer().listen(0)
    await new Promise(() => {})
  }
}
`
}

async function makeFixture() {
  const root = await mkdtemp(join(tmpdir(), "meridian-batch-deletion-"))
  tempRoots.push(root)
  const log = join(root, "deleted.jsonl")
  const sdkPath = join(root, "stub-sdk.mjs")
  await writeFile(sdkPath, stubSdkSource(log), "utf8")
  const options = {
    storeDir: join(root, "store"),
    preparedGraceMs: 0,
    retiredGraceMs: 0,
    lockWaitMs: 2_000,
    lockRetryMs: 5,
    sdkModuleUrl: pathToFileURL(sdkPath).href,
  }
  const locator = (sessionId: string, config = "config"): TranscriptLocator => ({
    sessionId, configDir: join(root, config), projectDir: join(root, "project"),
  })
  const records = (): DeletionRecord[] => existsSync(log)
    ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as DeletionRecord)
    : []
  const resource = (target: TranscriptLocator): StoredResource | undefined =>
    (readSessionGcSnapshot(options.storeDir) as { resources: Record<string, StoredResource> })
      .resources[getTranscriptResourceKey(target)]
  return { options, locator, records, resource }
}

describe("session GC batch deletion child", () => {
  test("deletes a claimed batch with one child per config directory", async () => {
    if (process.platform === "win32") return
    const fixture = await makeFixture()
    const first = ["a-1", "a-2", "a-3"].map((id) => fixture.locator(id, "config-a"))
    const second = ["b-1", "b-2"].map((id) => fixture.locator(id, "config-b"))
    for (const target of [...first, ...second]) await prepareFork(target, fixture.options)

    const result = await runGc([], fixture.options)

    expect(result).toEqual({ deleted: 5, notFound: 0, failed: 0, deferred: 0 })
    const records = fixture.records()
    expect(records.map((record) => record.sessionId).sort()).toEqual(["a-1", "a-2", "a-3", "b-1", "b-2"])
    const childByConfig = new Map<string, Set<number>>()
    for (const record of records) {
      const pids = childByConfig.get(record.configDir) ?? new Set<number>()
      pids.add(record.pid)
      childByConfig.set(record.configDir, pids)
      expect(record.dir).toBe(first[0]!.projectDir!)
    }
    expect([...childByConfig.values()].map((pids) => pids.size)).toEqual([1, 1])
    expect(new Set(records.map((record) => record.pid)).size).toBe(2)
    for (const target of [...first, ...second]) expect(fixture.resource(target)?.state).toBe("deleted")
  }, 30_000)

  test("records a verdict per transcript: one failure leaves the rest deleted", async () => {
    if (process.platform === "win32") return
    const fixture = await makeFixture()
    const targets = ["ok-1", "fail-2", "ok-3"].map((id) => fixture.locator(id))
    for (const target of targets) await prepareFork(target, fixture.options)

    const result = await runGc([], fixture.options)

    expect(result).toMatchObject({ deleted: 2, notFound: 0, failed: 1 })
    expect(new Set(fixture.records().map((record) => record.pid)).size).toBe(1)
    expect(fixture.resource(targets[0]!)?.state).toBe("deleted")
    expect(fixture.resource(targets[2]!)?.state).toBe("deleted")
    const failed = fixture.resource(targets[1]!)
    expect(failed?.state).toBe("retired")
    expect(failed?.lastError).toContain("injected deletion failure")
    expect(failed?.deletionToken).toBeUndefined()
  }, 30_000)

  test("kills a hung batch, keeps what it deleted and fails what it never reported", async () => {
    if (process.platform === "win32") return
    const fixture = await makeFixture()
    const targets = ["ok-1", "hang-2", "ok-3", "ok-4"].map((id) => fixture.locator(id))
    for (const target of targets) await prepareFork(target, fixture.options)

    const result = await runGc([], { ...fixture.options, deletionTimeoutMs: 1_000 })

    const records = fixture.records()
    expect(new Set(records.map((record) => record.pid)).size).toBe(1)
    const attempted = new Set(records.map((record) => record.sessionId))
    expect(attempted.has("hang-2")).toBe(true)
    let deleted = 0
    for (const target of targets) {
      const resource = fixture.resource(target)
      expect(resource?.deletionExecutor).toBeUndefined()
      if (target.sessionId !== "hang-2" && attempted.has(target.sessionId)) {
        expect(resource?.state).toBe("deleted")
        deleted++
      } else {
        expect(resource?.state).toBe("retired")
        expect(resource?.lastError).toContain("timed out")
      }
    }
    expect(result).toMatchObject({ deleted, failed: targets.length - deleted })
  }, 30_000)
})
