import { it } from "bun:test"
import { chmodSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

function runGcScenario(scenario: "pruned" | "broken" | "broken-no-other" | "both-broken" | "non-executable" | "search-denied") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "meridian-gc-node-rotation-")))
  const oldNodeDir = join(root, "old", "bin")
  let oldNodeDirMode: number | undefined
  try {
    const bin = join(root, "bin")
    const env = {
      PATH: `${bin}:/usr/bin:/bin`,
      HOME: root,
      TMPDIR: root,
      XDG_CONFIG_HOME: join(root, "config"),
      XDG_CACHE_HOME: join(root, "cache"),
      XDG_DATA_HOME: join(root, "data"),
      XDG_STATE_HOME: join(root, "state"),
      MERIDIAN_CONFIG_DIR: join(root, "config", "meridian"),
      MERIDIAN_SESSION_DIR: join(root, "sessions"),
      MERIDIAN_TELEMETRY_PERSIST: "0",
    }
    const probe = Bun.spawnSync(["node", "-p", "process.execPath"], {
      cwd: root, env: { ...env, PATH: process.env.PATH }, timeout: 5_000, stderr: "pipe",
    })
    if (!probe.success) throw new Error(`Could not locate Node: ${probe.stderr.toString()}`)
    const node = realpathSync(probe.stdout.toString().trim())
    const oldNode = join(oldNodeDir, "node")
    const newNode = join(root, "new", "bin", "node")
    for (const target of [oldNode, newNode]) {
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(node, target, constants.COPYFILE_FICLONE)
      // Homebrew's macOS Node loads libnode via @loader_path/../lib.
      const runtimeLib = join(dirname(node), "..", "lib")
      if (process.platform === "darwin" && existsSync(runtimeLib)) {
        symlinkSync(runtimeLib, join(dirname(target), "..", "lib"))
      }
    }
    mkdirSync(bin)
    symlinkSync(oldNode, join(bin, "node"))
    if (scenario === "search-denied") oldNodeDirMode = statSync(oldNodeDir).mode & 0o7777

    const fixture = join(import.meta.dir, "fixtures", "session-gc-node-rotation.ts")
    const child = Bun.spawnSync([process.execPath, "run", "--no-env-file", fixture, oldNode, newNode, scenario], {
      cwd: root, env, timeout: 25_000, stdout: "pipe", stderr: "pipe",
    })
    if (!child.success) {
      throw new Error(`GC subprocess exited ${child.exitCode}:\n${child.stdout.toString()}${child.stderr.toString()}`)
    }
  } finally {
    if (oldNodeDirMode !== undefined) chmodSync(oldNodeDir, oldNodeDirMode)
    rmSync(root, { recursive: true, force: true })
  }
}

const posixTest = it.skipIf(process.platform === "win32")

posixTest("GC deletes real SDK transcripts after the Node executable on PATH is rotated and pruned", () => {
  runGcScenario("pruned")
}, 30_000)

posixTest("GC deletes the transcript with the Node on PATH when the cached one is still there but dies before it runs anything", () => {
  runGcScenario("broken")
}, 30_000)

posixTest("GC starts the cached Node once and keeps its error when PATH has no other", () => {
  runGcScenario("broken-no-other")
}, 30_000)

posixTest("GC tries one other Node and no more", () => {
  runGcScenario("both-broken")
}, 30_000)

posixTest("GC records a permission error and retains the transcript when the cached Node path is not executable", () => {
  runGcScenario("non-executable")
}, 30_000)

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "GC retains the transcript when the cached Node directory denies search even with a valid Node on PATH", () => {
    runGcScenario("search-denied")
  }, 30_000,
)
