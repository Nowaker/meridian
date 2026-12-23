/**
 * What becomes of a writer lock whose process ends while holding it. Each
 * holder is a real child process, because its exit and its death are what is
 * being tested.
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { withFileLock, withFileLockSync } from "../proxy/lockedFile"

const MODULE = resolve(import.meta.dir, "../proxy/lockedFile.ts")
const BUSY = "fixture lock is busy"
let root: string
let file: string
let lock: string
let children: Bun.Subprocess<"pipe", "pipe", "inherit">[]

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "meridian-locked-file-"))
  file = join(root, "store")
  lock = `${file}.lock`
  children = []
})

afterEach(async () => {
  spyOn(Date, "now").mockRestore()
  for (const child of children) child.kill("SIGKILL")
  await Promise.all(children.map(child => child.exited))
  rmSync(root, { recursive: true, force: true })
})

/** A process holding the lock; `ending` runs in it once told to go on. */
async function holder(ending: string) {
  const child = Bun.spawn([process.execPath, "-e", `
    const { withFileLock } = await import(${JSON.stringify(MODULE)})
    const { writeFileSync } = await import("node:fs")
    void withFileLock(${JSON.stringify(file)}, "busy", () => new Promise(() => {
      process.stdout.write("held\\n")
      process.stdin.once("data", () => { ${ending} })
    }))
  `], { stdin: "pipe", stdout: "pipe", stderr: "inherit" })
  children.push(child)
  const { value } = await child.stdout.getReader().read()
  expect(new TextDecoder().decode(value)).toBe("held\n")
  return { child, async end() { child.stdin.write("go\n"); child.stdin.flush(); await child.exited } }
}

/** Lets the five-second lock wait pass without waiting for it. */
function hurry(): void {
  const start = Date.now()
  let calls = 0
  spyOn(Date, "now").mockImplementation(() => start + 1_000 * calls++)
}

test("a process that exits while holding a lock takes the lock with it", async () => {
  await (await holder("process.exit(0)")).end()

  expect(existsSync(lock)).toBe(false)
})

test("an exiting process leaves a lock that is no longer its own", async () => {
  await (await holder(`writeFileSync(${JSON.stringify(lock)}, "another owner"); process.exit(0)`)).end()

  expect(readFileSync(lock, "utf8")).toBe("another owner")
})

test.each(["async", "sync"] as const)("a lock left by a killed process is taken over once its owner is proven dead (%s)", async kind => {
  const { child } = await holder("")
  child.kill("SIGKILL")
  await child.exited
  expect(existsSync(lock)).toBe(true)
  hurry()

  const taken = kind === "async" ? await withFileLock(file, BUSY, () => "taken") : withFileLockSync(file, BUSY, () => "taken")

  expect(taken).toBe("taken")
  expect(readdirSync(root)).toEqual([])
})

test("a lock whose owner is alive, or cannot be told, is never taken over", async () => {
  const { child } = await holder("")
  const held = readFileSync(lock, "utf8")
  hurry()
  await expect(withFileLock(file, BUSY, () => "taken")).rejects.toThrow(BUSY)
  expect(readFileSync(lock, "utf8")).toBe(held)

  child.kill("SIGKILL")
  await child.exited
  for (const unknown of ["", "{}", held.replace(/"hostId":"[0-9a-f]+"/, `"hostId":"${"0".repeat(64)}"`)]) {
    writeFileSync(lock, unknown)
    await expect(withFileLock(file, BUSY, () => "taken")).rejects.toThrow(BUSY)
    expect(readFileSync(lock, "utf8")).toBe(unknown)
  }
})

test("a lock without an owner record is taken over only when it predates this boot", async () => {
  writeFileSync(lock, "")
  utimesSync(lock, 1, 1)
  hurry()

  expect(await withFileLock(file, BUSY, () => "taken")).toBe("taken")
})
