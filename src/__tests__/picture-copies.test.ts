import { describe, expect, it, onTestFinished } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { childSessionIds, claudeTempRoot, removeChildPictures } from "../proxy/pictureCopies"
import { abandonFork, prepareFork, runGc, type TranscriptLocator } from "../proxy/sessionLifecycle"
import { claudeProjectDirName } from "../proxy/sessionTransfer"

const ID = "11111111-2222-4333-8444-555555555555"
const OTHER = "66666666-7777-4888-9999-000000000000"
const HOUR = 60 * 60_000

function scratch(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "meridian-pictures-")))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function file(path: string, ageMs = 0): string {
  mkdirSync(join(path, ".."), { recursive: true })
  writeFileSync(path, "x")
  if (ageMs > 0) {
    const at = (Date.now() - ageMs) / 1000
    utimesSync(path, at, at)
  }
  return path
}

describe("claudeTempRoot", () => {
  it("follows Claude Code: CLAUDE_CODE_TMPDIR, else TMPDIR on Linux only, else /tmp", () => {
    expect(claudeTempRoot({ TMPDIR: "/t" }, "linux", 7)).toBe("/t/claude-7")
    expect(claudeTempRoot({ TMPDIR: "/t", CLAUDE_CODE_TMPDIR: "/c" }, "linux", 7)).toBe("/c/claude-7")
    expect(claudeTempRoot({}, "linux", 7)).toBe("/tmp/claude-7")
    expect(claudeTempRoot({ TMPDIR: "/var/folders/x/T/" }, "darwin", 501)).toBe("/tmp/claude-501")
    expect(claudeTempRoot({ CLAUDE_CODE_TMPDIR: "/c" }, "darwin", 501)).toBe("/c/claude-501")
    expect(claudeTempRoot({ TMPDIR: "/t" }, "win32", 1)).toBeUndefined()
  })
})

describe("childSessionIds", () => {
  it("takes the child's own id: --session-id, or a resume it did not fork", () => {
    expect(childSessionIds(["--resume", OTHER, "--fork-session", "--session-id", ID])).toEqual([ID])
    expect(childSessionIds(["--resume", ID])).toEqual([ID])
    expect(childSessionIds(["--resume", OTHER, "--fork-session"])).toEqual([])
    expect(childSessionIds(["--session-id", "../../etc"])).toEqual([])
  })
})

describe("removeChildPictures", () => {
  it("removes the pictures of the child's own session only, and the folders they leave empty", async () => {
    const dir = scratch()
    const project = join(dir, "project")
    mkdirSync(project)
    const root = join(dir, "tmp", `claude-${process.getuid!()}`)
    const folder = join(root, claudeProjectDirName(project)!)
    file(join(folder, ID, "images", "1.png"))
    file(join(folder, ID, "images", "2.jpg"))
    const sibling = file(join(folder, OTHER, "images", "1.png"))

    const removed = await removeChildPictures({ env: { TMPDIR: join(dir, "tmp") }, cwd: project, args: ["--session-id", ID] }, [], "linux")

    expect(removed).toBe(2)
    expect(existsSync(join(folder, ID))).toBe(false)
    expect(existsSync(sibling)).toBe(true)
  })

  it("leaves a file that is no numbered picture, and the folder holding it", async () => {
    const dir = scratch()
    const root = join(dir, `claude-${process.getuid!()}`)
    const images = join(root, claudeProjectDirName(dir)!, ID, "images")
    file(join(images, "1.webp"))
    const note = file(join(images, "notes.txt"))

    expect(await removeChildPictures({ env: { CLAUDE_CODE_TMPDIR: dir }, cwd: dir, args: [] }, [ID], "darwin")).toBe(1)
    expect(existsSync(note)).toBe(true)
  })

  it("follows no symlinked images folder", async () => {
    const dir = scratch()
    const elsewhere = file(join(dir, "elsewhere", "1.png"))
    const session = join(dir, `claude-${process.getuid!()}`, claudeProjectDirName(dir)!, ID)
    mkdirSync(session, { recursive: true })
    symlinkSync(join(dir, "elsewhere"), join(session, "images"))

    expect(await removeChildPictures({ env: { CLAUDE_CODE_TMPDIR: dir }, cwd: dir, args: ["--session-id", ID] }, [], "linux")).toBe(0)
    expect(existsSync(elsewhere)).toBe(true)
  })
})

describe("pictures with their transcript", () => {
  // The session GC takes the temp folder of Meridian's own environment.
  function ownTempFolder(dir: string): string {
    const before = process.env.CLAUDE_CODE_TMPDIR
    process.env.CLAUDE_CODE_TMPDIR = dir
    onTestFinished(() => {
      if (before === undefined) delete process.env.CLAUDE_CODE_TMPDIR
      else process.env.CLAUDE_CODE_TMPDIR = before
    })
    return join(dir, `claude-${process.getuid!()}`)
  }

  async function deleteTranscript(dir: string, locator: TranscriptLocator) {
    const options = { storeDir: join(dir, "store"), preparedGraceMs: 0, retiredGraceMs: 0, lockWaitMs: 2_000, lockRetryMs: 1 }
    await abandonFork(await prepareFork(locator, options), options)
    return runGc([], { ...options, deleter: async () => undefined })
  }

  it("removes a crash leftover when the transcript is deleted, and keeps another session's pictures however old", async () => {
    const dir = scratch()
    const project = join(dir, "project")
    mkdirSync(project)
    const folder = join(ownTempFolder(dir), claudeProjectDirName(project)!)
    file(join(folder, ID, "images", "1.png"), 30 * 24 * HOUR)
    file(join(folder, ID, "images", "2.png"))
    const other = file(join(folder, OTHER, "images", "1.png"), 30 * 24 * HOUR)

    const result = await deleteTranscript(dir, { sessionId: ID, configDir: join(dir, "config"), projectDir: project })

    expect(result.deleted).toBe(1)
    expect(existsSync(join(folder, ID))).toBe(false)
    expect(existsSync(other)).toBe(true)
  })

  it("deletes the transcript although its pictures cannot be removed", async () => {
    if (process.getuid!() === 0) return
    const dir = scratch()
    const project = join(dir, "project")
    mkdirSync(project)
    const images = join(ownTempFolder(dir), claudeProjectDirName(project)!, ID, "images")
    const picture = file(join(images, "1.png"))
    chmodSync(images, 0o500)
    try {
      const result = await deleteTranscript(dir, { sessionId: ID, configDir: join(dir, "config"), projectDir: project })

      expect(result).toEqual({ deleted: 1, notFound: 0, failed: 0, deferred: 0 })
      expect(existsSync(picture)).toBe(true)
    } finally {
      chmodSync(images, 0o700)
    }
  })
})
