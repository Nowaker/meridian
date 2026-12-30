import { describe, expect, it, onTestFinished } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { childSessionIds, claudeTempRoot, removeChildPictures, startPictureCopiesSweep, sweepPictureCopies } from "../proxy/pictureCopies"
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

describe("sweepPictureCopies", () => {
  it("removes numbered pictures past the age in <uuid>/images and nothing else", async () => {
    const root = scratch()
    const old = file(join(root, "-proj", ID, "images", "1.png"), 2 * HOUR)
    const fresh = file(join(root, "-proj", OTHER, "images", "1.png"))
    const scratchpad = file(join(root, "-proj", ID, "scratchpad", "1.png"), 2 * HOUR)
    const task = file(join(root, "-proj", "tasks", "images", "1.png"), 2 * HOUR)
    const elsewhere = file(join(root, "..", `${ID}-target`, "images", "1.png"), 2 * HOUR)
    symlinkSync(join(root, "..", `${ID}-target`), join(root, "-proj", "99999999-2222-4333-8444-555555555555"))
    onTestFinished(() => rmSync(join(root, "..", `${ID}-target`), { recursive: true, force: true }))

    expect(await sweepPictureCopies(root, Date.now(), HOUR)).toBe(1)
    expect(existsSync(old)).toBe(false)
    expect(existsSync(join(root, "-proj", ID, "images"))).toBe(false)
    for (const kept of [fresh, scratchpad, task, elsewhere]) expect(existsSync(kept)).toBe(true)
  })

  it("sweeps at start and on each interval until stopped", async () => {
    const root = scratch()
    file(join(root, "-proj", ID, "images", "1.png"), 2 * HOUR)
    let swept = Promise.withResolvers<number>()
    const errors: unknown[] = []
    const stop = startPictureCopiesSweep({ roots: () => [root], intervalMs: 20, onError: error => errors.push(error), onSwept: removed => swept.resolve(removed) })
    onTestFinished(stop)
    expect(await swept.promise).toBe(1)
    const later = file(join(root, "-proj", OTHER, "images", "3.gif"), 2 * HOUR)
    // A sweep already under way may have listed the folder before the file
    // was there; a later one must take it.
    while (existsSync(later)) {
      swept = Promise.withResolvers<number>()
      await swept.promise
    }
    expect(errors).toEqual([])
  })
})
