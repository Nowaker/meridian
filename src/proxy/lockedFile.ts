/** Cross-process writer lock and atomic snapshots for Meridian's own files.
 * No server imports. A lock is never stolen for its age alone: one left by an
 * interrupted writer is taken over only once the OS proves that writer dead
 * (session/processIncarnation.ts), and stays in place while that is unknown.
 */
import { randomUUID } from "node:crypto"
import { accessSync, constants, closeSync, existsSync, fsyncSync, ftruncateSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync, writeSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { withWriterRecoveryClaim } from "./chatgpt/recovery"
import { captureProcessIncarnation, parseProcessIncarnation, predatesBoot, processIncarnationIsDead } from "./session/processIncarnation"

const LOCK_WAIT_MS = 5000
const IDENTITY_RETRY_MS = 60_000
const pause = new Int32Array(new SharedArrayBuffer(4))

interface HeldLock {
  readonly path: string
  /** What this acquisition wrote into it; nobody else writes the same. */
  readonly contents: string
}

const heldLocks = new Set<HeldLock>()
let releasesOnExit = false
let identityRetryAt = 0

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code
}

/** What lets another process prove this one dead. Without an OS identity the lock works, but nobody can take it over. */
function ownerRecord(): string {
  const incarnation = Date.now() >= identityRetryAt ? captureProcessIncarnation() : undefined
  // A failed capture can cost seconds of blocking probes; do not repeat it for every lock.
  if (!incarnation && identityRetryAt <= Date.now()) identityRetryAt = Date.now() + IDENTITY_RETRY_MS
  return JSON.stringify({ token: randomUUID(), pid: process.pid, ...(incarnation ? { incarnation } : {}) })
}

function acquire(file: string, contents: string): HeldLock | undefined {
  const path = `${file}.lock`
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  let fd: number
  try { fd = openSync(path, "wx", 0o600) }
  catch (error) {
    if (hasCode(error, "EEXIST")) return undefined
    throw error
  }
  let lock: HeldLock = { path, contents }
  try { writeFileSync(fd, contents) }
  catch {
    // A full disk must not refuse the lock to a writer whose data goes
    // elsewhere (the Keychain); it only leaves nothing to prove its owner by.
    ftruncateSync(fd)
    lock = { path, contents: "" }
  } finally { closeSync(fd) }
  if (!releasesOnExit) {
    releasesOnExit = true
    // process.exit() skips every pending `finally`, and with it the release.
    process.on("exit", releaseHeldLocks)
  }
  heldLocks.add(lock)
  return lock
}

function release(lock: HeldLock): void {
  heldLocks.delete(lock)
  try {
    if (readFileSync(lock.path, "utf8") === lock.contents) unlinkSync(lock.path)
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error
  }
}

function releaseHeldLocks(): void {
  for (const lock of heldLocks) {
    try { release(lock) }
    catch (error) { console.error(`[meridian] Could not release ${lock.path} on exit: ${error instanceof Error ? error.message : error}`) }
  }
}

/**
 * Remove a lock whose owner is provably gone: a process that no longer exists,
 * or, for a lock without a readable owner, one that predates this boot. False
 * leaves it in place.
 */
function retireAbandoned(file: string): boolean {
  const path = `${file}.lock`
  const observe = () => {
    try {
      const { ino, dev, mtimeMs } = lstatSync(path)
      return { ino, dev, mtimeMs, contents: readFileSync(path, "utf8") }
    } catch (error) {
      if (hasCode(error, "ENOENT")) return undefined
      throw error
    }
  }
  const seen = observe()
  if (!seen) return true
  const owner = ownerIncarnation(seen.contents)
  if (!(owner ? processIncarnationIsDead(owner) : predatesBoot(seen.mtimeMs))) return false
  // The claim keeps a second process that saw the same dead lock from removing its successor.
  return withWriterRecoveryClaim(path, `${seen.dev}:${seen.ino}:${seen.mtimeMs}:${seen.contents}`, () => {
    const now = observe()
    if (now && now.ino === seen.ino && now.dev === seen.dev && now.mtimeMs === seen.mtimeMs && now.contents === seen.contents) unlinkSync(path)
    return true
  })
}

function ownerIncarnation(contents: string) {
  try {
    const record: unknown = JSON.parse(contents)
    return typeof record === "object" && record !== null && "incarnation" in record ? parseProcessIncarnation(record.incarnation) : undefined
  } catch (error) {
    if (error instanceof SyntaxError) return undefined
    throw error
  }
}

/**
 * The lock, or undefined while another writer may hold it. The owner is looked
 * into only when the wait is over: an ordinary holder is done in milliseconds,
 * and on macOS the probe is a child process.
 */
function attempt(file: string, contents: string, deadline: number, busy: string): HeldLock | undefined {
  const lock = acquire(file, contents)
  if (lock || Date.now() < deadline) return lock
  const recovered = retireAbandoned(file) ? acquire(file, contents) : undefined
  if (!recovered) throw new Error(busy)
  return recovered
}

/** Waits by blocking the thread: for CLI paths and callers already synchronous. */
export function withFileLockSync<T>(file: string, busy: string, operation: () => T): T {
  const contents = ownerRecord()
  const deadline = Date.now() + LOCK_WAIT_MS
  for (;;) {
    const lock = attempt(file, contents, deadline, busy)
    if (lock) {
      try { return operation() }
      finally { release(lock) }
    }
    Atomics.wait(pause, 0, 0, 10)
  }
}

export async function withFileLock<T>(file: string, busy: string, operation: () => T | Promise<T>): Promise<T> {
  const contents = ownerRecord()
  const deadline = Date.now() + LOCK_WAIT_MS
  for (;;) {
    const lock = attempt(file, contents, deadline, busy)
    if (lock) {
      try { return await operation() }
      finally { release(lock) }
    }
    await new Promise<void>(resolve => setTimeout(resolve, 10))
  }
}

/**
 * Replace a credential file's contents where it is: a rename would replace a
 * symlink or a bind-mounted file. It writes over the old contents instead of
 * emptying the file first, so a write that fails part way (a full disk) can
 * put them back into the space the file still has. `mode` is for a new file.
 */
export function overwriteFile(file: string, contents: string, mode?: number): void {
  const previous = existsSync(file) ? readFileSync(file) : undefined
  const fd = openSync(file, previous ? "r+" : "w", mode)
  const overwrite = (bytes: Buffer) => {
    for (let at = 0; at < bytes.length;) at += writeSync(fd, bytes, at, bytes.length - at, at)
    ftruncateSync(fd, bytes.length)
  }
  try {
    overwrite(Buffer.from(contents))
  } catch (error) {
    if (previous) overwrite(previous)
    throw error
  } finally {
    closeSync(fd)
  }
}

/** Call under the writer lock; readers see the old or complete new snapshot. */
export function publishFileSnapshot(file: string, contents: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  // Atomic rename must not bypass an existing read-only file permission.
  if (existsSync(file)) accessSync(file, constants.W_OK)
  const temporary = join(dirname(file), `.${basename(file)}-${process.pid}-${randomUUID()}.tmp`)
  try {
    const fd = openSync(temporary, "wx", 0o600)
    try { writeFileSync(fd, contents); fsyncSync(fd) }
    finally { closeSync(fd) }
    renameSync(temporary, file)
    if (process.platform !== "win32") {
      const directory = openSync(dirname(file), "r")
      try { fsyncSync(directory) } finally { closeSync(directory) }
    }
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary)
  }
}
