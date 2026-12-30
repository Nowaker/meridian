/**
 * Picture copies: Claude Code writes every picture of a prompt to
 * `<root>/<project>/<session id>/images/<n>.<ext>` and never removes it.
 * The picture is in the transcript as well, and a conversation goes on from
 * there without the file, so Meridian removes the copies once the process
 * that wrote them has exited, and sweeps up what a crash leaves behind.
 * See src/proxy/SPEC.md "Picture copies".
 */
import type { Dirent } from "node:fs"
import { lstat, readdir, rmdir, unlink } from "node:fs/promises"
import { join } from "node:path"
import { claudeProjectDirName } from "./sessionTransfer"

/** A picture Claude Code numbered; nothing else in the folder is touched. */
const PICTURE_FILE = /^\d+\.(?:jpe?g|png|gif|webp)$/i
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** How old a picture must be before the sweep removes it. */
export const PICTURE_SWEEP_MIN_AGE_MS = 60 * 60_000
export const PICTURE_SWEEP_INTERVAL_MS = 60 * 60_000

/** What Meridian started a Claude Code child with. */
export interface ClaudeChild {
  readonly env: Readonly<Record<string, string | undefined>>
  readonly cwd?: string
  readonly args: readonly string[]
}

/**
 * Claude Code's per-user temp folder for a child with this environment, as
 * Claude Code 2.1.354 chooses it: `CLAUDE_CODE_TMPDIR`, else on Linux
 * `TMPDIR`, else `/tmp` (macOS ignores `TMPDIR`), then `claude-<uid>`.
 * Undefined on Windows, where it is not known.
 */
export function claudeTempRoot(
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
  uid: number | undefined = process.getuid?.(),
): string | undefined {
  if (platform === "win32" || uid === undefined) return undefined
  const base = env.CLAUDE_CODE_TMPDIR || (platform === "darwin" ? undefined : env.TMPDIR) || "/tmp"
  return join(base, `claude-${uid}`)
}

/** The session ids a child ran as: its `--session-id`, or a resumed id it did not fork. */
export function childSessionIds(args: readonly string[]): string[] {
  const value = (flag: string) => {
    const at = args.indexOf(flag)
    return at >= 0 ? args[at + 1] : undefined
  }
  const own = value("--session-id") ?? (args.includes("--fork-session") ? undefined : value("--resume"))
  return own !== undefined && SESSION_ID.test(own) ? [own] : []
}

async function isRealDirectory(path: string): Promise<boolean> {
  const info = await lstat(path).catch(() => null)
  return info !== null && info.isDirectory() && !info.isSymbolicLink()
}

async function entries(dir: string): Promise<Dirent[]> {
  return readdir(dir, { withFileTypes: true }).catch(() => [] as Dirent[])
}

/**
 * Remove the numbered pictures of one session folder older than `minAgeMs`,
 * then its `images` folder and the session folder once they are empty.
 * Symlinks are never followed. Returns how many pictures went.
 */
async function prunePictures(sessionDir: string, minAgeMs: number, now: number): Promise<number> {
  const images = join(sessionDir, "images")
  if (!await isRealDirectory(sessionDir) || !await isRealDirectory(images)) return 0
  let removed = 0
  for (const entry of await entries(images)) {
    if (!entry.isFile() || !PICTURE_FILE.test(entry.name)) continue
    const path = join(images, entry.name)
    if (minAgeMs > 0) {
      const info = await lstat(path).catch(() => null)
      if (info === null || !info.isFile() || now - info.mtimeMs < minAgeMs) continue
    }
    await unlink(path)
    removed++
  }
  await rmdir(images).catch(() => undefined)
  await rmdir(sessionDir).catch(() => undefined)
  return removed
}

/**
 * Remove the pictures a child that has exited wrote, from the folder its own
 * environment, working directory and session id name. Ids the child reported
 * besides its arguments may be added.
 */
export async function removeChildPictures(
  child: ClaudeChild,
  reportedIds: Iterable<string> = [],
  platform: NodeJS.Platform = process.platform,
  uid: number | undefined = process.getuid?.(),
): Promise<number> {
  const root = claudeTempRoot(child.env, platform, uid)
  const project = child.cwd ? claudeProjectDirName(child.cwd) : undefined
  if (root === undefined || project === undefined || !await isRealDirectory(root)) return 0
  const ids = new Set([...childSessionIds(child.args), ...[...reportedIds].filter(id => SESSION_ID.test(id))])
  let removed = 0
  for (const id of ids) removed += await prunePictures(join(root, project, id), 0, Date.now())
  return removed
}

/**
 * Remove numbered pictures older than `minAgeMs` under `<root>/<project>/<uuid>/images/`,
 * then the folders they leave empty. Nothing else below the root is looked at.
 */
export async function sweepPictureCopies(root: string, now = Date.now(), minAgeMs = PICTURE_SWEEP_MIN_AGE_MS): Promise<number> {
  if (!await isRealDirectory(root)) return 0
  let removed = 0
  for (const project of await entries(root)) {
    if (!project.isDirectory()) continue
    for (const session of await entries(join(root, project.name))) {
      if (!session.isDirectory() || !SESSION_ID.test(session.name)) continue
      removed += await prunePictures(join(root, project.name, session.name), minAgeMs, now)
    }
  }
  return removed
}

/** Sweep every root now, then every `intervalMs`, until the returned stop is called. */
export function startPictureCopiesSweep(options: {
  readonly roots: () => Iterable<string>
  readonly onError: (error: unknown) => void
  readonly onSwept?: (removed: number) => void
  readonly intervalMs?: number
  readonly minAgeMs?: number
}): () => void {
  const { roots, onError, onSwept, intervalMs = PICTURE_SWEEP_INTERVAL_MS, minAgeMs = PICTURE_SWEEP_MIN_AGE_MS } = options
  const sweep = () => {
    void (async () => {
      let removed = 0
      for (const root of new Set(roots())) removed += await sweepPictureCopies(root, Date.now(), minAgeMs).catch((error: unknown) => { onError(error); return 0 })
      onSwept?.(removed)
    })()
  }
  sweep()
  const timer = setInterval(sweep, intervalMs)
  timer.unref?.()
  return () => clearInterval(timer)
}
