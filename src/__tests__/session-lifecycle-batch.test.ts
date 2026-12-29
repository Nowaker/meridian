import { expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import {
  abandonFork, getTranscriptResourceKey, prepareFork, readSessionGcSnapshot, runGc,
} from "../proxy/sessionLifecycle"
import { releaseStoreDatabase } from "./storeDatabaseHelpers"

const stub = String.raw`
import { appendFileSync, unlinkSync } from "node:fs"
import { createServer } from "node:net"
import { join } from "node:path"
export async function deleteSession(id, options) {
  const root = process.env.CLAUDE_CONFIG_DIR
  appendFileSync(join(root, "calls"), JSON.stringify({ id, dir: options?.dir, pid: process.pid }) + "\n")
  if (id === "hang") {
    const server = createServer()
    server.listen(0)
    await new Promise(() => {})
  }
  if (id === "failure") throw new Error("SDK metadata not found")
  if (id === "absent" || (id === "fallback" && options)) throw new Error("Session " + id + " not found")
  unlinkSync(join(options?.dir ?? root, id))
}
`

async function fixture(body: (root: string, sdkModuleUrl: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "meridian-deletion-batch-"))
  try {
    const sdkPath = join(root, "sdk.mjs")
    await writeFile(sdkPath, stub)
    await body(root, pathToFileURL(sdkPath).href)
  } finally {
    await releaseStoreDatabase(join(root, "store"))
    await rm(root, { recursive: true, force: true, maxRetries: 5 })
  }
}

async function calls(configDir: string): Promise<Array<{ id: string; dir?: string; pid: number }>> {
  return (await readFile(join(configDir, "calls"), "utf8")).trim().split("\n").map(line => JSON.parse(line))
}

test("due deletions share a Node PID per config root and settle mixed SDK verdicts independently", async () => {
  await fixture(async (root, sdkModuleUrl) => {
    const storeDir = join(root, "store")
    const configDir = join(root, "config")
    const otherConfig = join(root, "other-config")
    const projectDir = join(root, "other-project")
    for (const dir of [configDir, otherConfig, projectDir]) await mkdir(dir)
    await writeFile(join(projectDir, "success"), "transcript")
    await writeFile(join(configDir, "fallback"), "transcript")
    await writeFile(join(configDir, "failure"), "transcript")
    await writeFile(join(otherConfig, "other"), "transcript")
    const options = { storeDir, sdkModuleUrl, retiredGraceMs: 0, maxDeletesPerRun: 5, now: () => 10_000 }
    const entries = [
      { sessionId: "success", configDir, projectDir },
      { sessionId: "absent", configDir },
      { sessionId: "fallback", configDir, projectDir },
      { sessionId: "failure", configDir },
      { sessionId: "other", configDir: otherConfig },
    ]
    for (const entry of entries) await abandonFork(await prepareFork(entry, options), options)

    expect(await runGc([], options)).toEqual({ deleted: 3, notFound: 1, failed: 1, deferred: 1 })

    const first = await calls(configDir)
    const second = await calls(otherConfig)
    expect(new Set(first.map(call => call.pid)).size).toBe(1)
    expect(second.map(call => call.id)).toEqual(["other"])
    expect(second[0]?.pid).not.toBe(first[0]?.pid)
    expect(first.filter(call => call.id === "fallback").map(call => call.dir)).toEqual([projectDir, undefined])
    expect(await readdir(projectDir)).toEqual([])
    expect((await readdir(configDir)).sort()).toEqual(["calls", "failure"])
    const { resources } = readSessionGcSnapshot(storeDir)
    expect(entries.map(entry => resources[getTranscriptResourceKey(entry)]?.state))
      .toEqual(["deleted", "deleted", "deleted", "retired", "deleted"])
    expect(resources[getTranscriptResourceKey({ sessionId: "failure", configDir })]).toMatchObject({ attempts: 1 })
  })
}, 60_000)

test("a timed-out batch joins its executor, retaining completed verdicts and retrying only unfinished deletion", async () => {
  await fixture(async (root, sdkModuleUrl) => {
    const storeDir = join(root, "store")
    const configDir = join(root, "config")
    await mkdir(configDir)
    await writeFile(join(configDir, "success"), "transcript")
    await writeFile(join(configDir, "hang"), "transcript")
    const options = { storeDir, sdkModuleUrl, retiredGraceMs: 0, maxDeletesPerRun: 2, deletionTimeoutMs: 1_000 }
    const hang = { sessionId: "hang", configDir }
    const success = { sessionId: "success", configDir }
    for (const entry of [hang, success]) await abandonFork(await prepareFork(entry, options), options)

    expect(await runGc([], options)).toEqual({ deleted: 1, notFound: 0, failed: 1, deferred: 1 })

    const observed = await calls(configDir)
    expect(new Set(observed.map(call => call.id))).toEqual(new Set(["hang", "success"]))
    expect(new Set(observed.map(call => call.pid)).size).toBe(1)
    expect((await readdir(configDir)).sort()).toEqual(["calls", "hang"])
    expect(await readdir(join(storeDir, "deletion-gates"))).toEqual([])
    const { resources } = readSessionGcSnapshot(storeDir)
    const retired = resources[getTranscriptResourceKey(hang)]
    expect(retired).toMatchObject({ state: "retired", attempts: 1, lastError: expect.stringContaining("timed out") })
    expect(retired?.deletionExecutor).toBeUndefined()
    expect(resources[getTranscriptResourceKey(success)]?.state).toBe("deleted")
  })
}, 60_000)

test("a member that loses its deletion token before the shared handshake never enters the SDK", async () => {
  await fixture(async (root, sdkModuleUrl) => {
    const storeDir = join(root, "store")
    const configDir = join(root, "config")
    await mkdir(configDir)
    for (const id of ["success", "moved"]) await writeFile(join(configDir, id), "transcript")
    const options = { storeDir, sdkModuleUrl, retiredGraceMs: 0, maxDeletesPerRun: 2 }
    const success = { sessionId: "success", configDir }
    const moved = { sessionId: "moved", configDir }
    for (const entry of [success, moved]) await abandonFork(await prepareFork(entry, options), options)
    const movedKey = getTranscriptResourceKey(moved)
    let replaced = false

    const sweep = runGc([], { ...options, onLockWait: () => {
      if (replaced) return
      const snapshot = readSessionGcSnapshot(storeDir)
      const row = snapshot.resources[movedKey]
      if (row?.state !== "deleting" || row.deletionExecutor) return
      row.deletionToken = "successor-token"
      const legacyJournal = join(storeDir, "session-gc.json")
      writeFileSync(legacyJournal, JSON.stringify(snapshot))
      replaced = true
    } })

    await expect(sweep).rejects.toThrow("was lost")
    expect((await calls(configDir)).map(call => call.id)).toEqual(["success"])
    expect(await readFile(join(configDir, "moved"), "utf8")).toBe("transcript")
    const { resources } = readSessionGcSnapshot(storeDir)
    expect(resources[movedKey]).toMatchObject({ state: "deleting", deletionToken: "successor-token" })
    expect(resources[movedKey]?.deletionExecutor).toBeUndefined()
    expect(resources[getTranscriptResourceKey(success)]?.state).toBe("deleted")
  })
}, 60_000)
