import { afterEach, describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { closeStoreDatabase, openStoreDatabase, type StoreDatabase } from "../proxy/session/storeDatabase"
import { holdWriteLock, storeIntegrity } from "./storeDatabaseHelpers"

const STORE_MODULE = new URL("../proxy/session/storeDatabase.ts", import.meta.url).href
const ROUNDS = 60
const directories: string[] = []

afterEach(async () => {
  for (const dir of directories.splice(0)) {
    await closeStoreDatabase(dir)
    rmSync(dir, { recursive: true, force: true })
  }
})

function storeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "meridian-store-native-"))
  directories.push(dir)
  return dir
}

/** One read-modify-write of a counter: loses an increment unless build() sees every commit before it. */
function increment(db: StoreDatabase) {
  return db.transact({
    lockWaitMs: 10_000,
    build: () => {
      const counter = db.get<{ counter: number }>("SELECT counter FROM generation_slots WHERE slot = ?", "race")?.counter ?? 0
      return { ops: [["INSERT OR REPLACE INTO generation_slots (slot, counter) VALUES (?, ?)", ["race", counter + 1]]] as const, result: counter }
    },
  })
}

/** This build: the store's own reader and worker writer, in a separate process. */
function currentBuildWriter(dir: string): string {
  return `
    const { openStoreDatabase, closeStoreDatabase } = await import(${JSON.stringify(STORE_MODULE)})
    const db = openStoreDatabase(${JSON.stringify(dir)}, 10000)
    process.stdout.write("ready\\n")
    for await (const _ of process.stdin) break
    for (let round = 0; round < ${ROUNDS}; round++) {
      await db.transact({ lockWaitMs: 10000, build: () => {
        const counter = db.get("SELECT counter FROM generation_slots WHERE slot = ?", "race")?.counter ?? 0
        return { ops: [["INSERT OR REPLACE INTO generation_slots (slot, counter) VALUES (?, ?)", ["race", counter + 1]]], result: counter }
      } })
    }
    await closeStoreDatabase(${JSON.stringify(dir)})
  `
}

/** The build before this change: libsql's sync reader and promise writer, as an older Meridian runs them. */
function libsqlBuildWriter(dir: string): string {
  const path = JSON.stringify(join(dir, "sessions.db"))
  return `
    import SyncDatabase from "libsql"
    import AsyncDatabase from "libsql/promise"
    const reader = new SyncDatabase(${path})
    reader.exec("PRAGMA busy_timeout = 10000")
    const writer = new AsyncDatabase(${path}, {})
    await writer.exec("PRAGMA busy_timeout = 10000")
    await writer.exec("PRAGMA synchronous = NORMAL")
    const read = reader.prepare("SELECT counter FROM generation_slots WHERE slot = ?")
    const write = await writer.prepare("INSERT OR REPLACE INTO generation_slots (slot, counter) VALUES (?, ?)")
    process.stdout.write("ready\\n")
    for await (const _ of process.stdin) break
    for (let round = 0; round < ${ROUNDS}; round++) {
      await writer.exec("BEGIN IMMEDIATE")
      write.run("race", (read.get("race")?.counter ?? 0) + 1)
      await writer.exec("COMMIT")
    }
    writer.close()
    reader.close()
  `
}

/** Start every writer, wait until each has its connections open, then release them at once. */
async function race(scripts: readonly string[]): Promise<void> {
  const children = scripts.map((script) => Bun.spawn({ cmd: [process.execPath, "-e", script], stdin: "pipe", stdout: "pipe", stderr: "pipe" }))
  try {
    for (const child of children) {
      const reader = child.stdout.getReader()
      let output = ""
      while (!output.includes("ready")) {
        const { value, done } = await reader.read()
        if (done) throw new Error(`writer exited before it was ready: ${await new Response(child.stderr).text()}`)
        output += new TextDecoder().decode(value)
      }
      reader.releaseLock()
    }
    for (const child of children) child.stdin.write("go\n")
    for (const child of children) {
      const code = await child.exited
      expect(code, await new Response(child.stderr).text()).toBe(0)
    }
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill()
  }
}

function counter(dir: string): number {
  const db = openStoreDatabase(dir, 10_000)
  return db.get<{ counter: number }>("SELECT counter FROM generation_slots WHERE slot = ?", "race")?.counter ?? 0
}

describe("session store on the runtime's own SQLite", () => {
  it("waits for another process's write lock off the event loop, then commits", async () => {
    const dir = storeDir()
    const db = openStoreDatabase(dir, 10_000)
    await increment(db)
    const holder = await holdWriteLock(dir)
    const write = increment(db)
    let landed = false
    void write.then(() => { landed = true }, () => { landed = true })
    // Ten timer turns of the event loop while BEGIN IMMEDIATE waits on the holder.
    await new Promise<void>((resolve) => {
      let ticks = 0
      const ticker = setInterval(() => { if (++ticks === 10) { clearInterval(ticker); resolve() } }, 10)
    })
    expect(landed).toBe(false)
    await holder.release()
    expect((await write).committed).toBe(true)
    expect(counter(dir)).toBe(2)
  }, 20_000)

  it("loses no write when two processes share the file, each with its reader and worker writer", async () => {
    const dir = storeDir()
    openStoreDatabase(dir, 10_000)
    await closeStoreDatabase(dir)
    await race([currentBuildWriter(dir), currentBuildWriter(dir)])
    expect(counter(dir)).toBe(2 * ROUNDS)
    expect(storeIntegrity(dir)).toBe("ok")
  }, 60_000)

  it("shares one WAL with an older libsql build during a rollout without losing a write", async () => {
    const dir = storeDir()
    openStoreDatabase(dir, 10_000)
    await closeStoreDatabase(dir)
    await race([currentBuildWriter(dir), libsqlBuildWriter(dir)])
    expect(counter(dir)).toBe(2 * ROUNDS)
    expect(storeIntegrity(dir)).toBe("ok")
  }, 60_000)
})
