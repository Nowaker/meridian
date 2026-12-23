/**
 * A test process must never reach the state of whoever runs it, wherever it
 * was started from. On 2026-12-23 `cd src/__tests__ && bun test` skipped the
 * preload and emptied a live session store.
 *
 * Every child gets a throwaway HOME outside its own TMPDIR, so to it that home
 * is the real one, and a missing guard can only damage the throwaway.
 */
import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const SOURCE = resolve(import.meta.dir, "..")
let root: string
let home: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "meridian-live-state-"))
  home = join(root, "home")
  for (const dir of [join(home, ".cache", "meridian"), join(home, ".config", "meridian"), join(home, ".claude"), join(root, "tmp"), join(root, "cwd")]) mkdirSync(dir, { recursive: true })
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

function run(args: string[], cwd: string, extra: Record<string, string> = {}) {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(MERIDIAN_|CLAUDE_|OPENCODE_|XDG_|NODE_ENV$|PI_)/.test(key)))
  const child = Bun.spawnSync([process.execPath, ...args], {
    cwd, env: { ...inherited, HOME: home, USERPROFILE: home, TMPDIR: join(root, "tmp"), TMP: join(root, "tmp"), TEMP: join(root, "tmp"),
      // Bun would otherwise keep its transpiler cache in that home.
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0", ...extra },
    stdout: "pipe", stderr: "pipe",
  })
  return { status: child.exitCode, output: child.stdout.toString() + child.stderr.toString(), stdout: child.stdout.toString() }
}

const filesInHome = () => readdirSync(home, { recursive: true, withFileTypes: true }).filter(entry => !entry.isDirectory()).map(entry => entry.name).sort()

// `bun test` keeps an exported NODE_ENV, so the running file has to tell too.
test.each<Record<string, string>>([{}, { NODE_ENV: "development" }])("without the preload, every default location is refused before anything is opened or created (%j)", extra => {
  const store = join(home, ".cache", "meridian", "sessions.db")
  const login = join(home, ".claude", ".credentials.json")
  writeFileSync(store, "live sessions")
  writeFileSync(login, JSON.stringify({ claudeAiOauth: { accessToken: "live", refreshToken: "live", expiresAt: 1 } }))
  const { status, output } = run(["test", join(SOURCE, "__tests__", "fixtures", "live-state-probe.ts")], join(root, "cwd"), extra)
  expect({ status, output }).toMatchObject({ status: 0 })
  expect(readFileSync(store, "utf8")).toBe("live sessions")
  expect(filesInHome()).toEqual([".credentials.json", "sessions.db"])
}, 60_000)

test("a run started from src/__tests__ loads the preload and is isolated", () => {
  const probe = join(root, "cwd", "isolated.test.ts")
  writeFileSync(probe, `
    import { expect, test } from "bun:test"
    import { configDir } from ${JSON.stringify(join(SOURCE, "configDir.ts"))}
    import { getSessionStoreDir } from ${JSON.stringify(join(SOURCE, "proxy/sessionStore.ts"))}
    test("isolated", () => {
      for (const dir of [configDir(), getSessionStoreDir()]) expect(dir).toStartWith(${JSON.stringify(join(root, "tmp"))})
    })
  `)
  const { status, output } = run(["test", probe], join(SOURCE, "__tests__"))
  expect({ status, output }).toMatchObject({ status: 0 })
  expect(filesInHome()).toEqual([])
}, 30_000)

test("outside a test process the defaults are what they always were", () => {
  const code = `
    const { configDir } = await import(${JSON.stringify(join(SOURCE, "configDir.ts"))})
    const { getSessionStoreDir } = await import(${JSON.stringify(join(SOURCE, "proxy/sessionStore.ts"))})
    const { defaultDesignTokenPath } = await import(${JSON.stringify(join(SOURCE, "proxy/design.ts"))})
    console.log(JSON.stringify([configDir(), getSessionStoreDir(), defaultDesignTokenPath()]))
  `
  for (const extra of [undefined, { NODE_ENV: "production" }, { NODE_ENV: "development" }]) {
    const { status, output, stdout } = run(["-e", code], join(root, "cwd"), extra)
    expect({ status, output }).toMatchObject({ status: 0 })
    expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toEqual([
      join(home, ".config", "meridian"), join(home, ".cache", "meridian"), join(home, ".config", "meridian", "design-token.json"),
    ])
  }
}, 30_000)
