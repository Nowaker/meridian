import { spawn } from "node:child_process"
import { mkdirSync, rmdirSync } from "node:fs"
import { lstat, mkdir, readFile, utimes } from "node:fs/promises"
import { once } from "node:events"
import { setTimeout as pause } from "node:timers/promises"
import { query, type SDKMessage } from "@anthropic-ai/claude-agent-sdk"

export const cli = "/work/fixture-bin/claude"
export const profile = "/home/fixture/claude-profile"
export const currentLock = `${profile}/.oauth_refresh.lock`
export const legacyLock = `${profile}.lock`
export const ownerFile = `${profile}/.oauth_refresh.lock.owner`
const tracePath = "/tmp/fixture-mkdirs"

function fileError(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code
}

export async function filePresent(path: string): Promise<boolean> {
  try { await lstat(path); return true }
  catch (error) { if (fileError(error, "ENOENT")) return false; throw error }
}

export async function waitForWitness(check: () => Promise<boolean>): Promise<boolean> {
  const deadline = performance.now() + 5_000
  do {
    if (await check()) return true
    await pause(20)
  } while (performance.now() < deadline)
  return false
}

export async function nativeContended(path: string): Promise<boolean> {
  return waitForWitness(async () => {
    try {
      const trace = await readFile(tracePath, "utf8")
      return trace.split("\n").some(line => line.includes(`"${path}"`) && line.includes("EEXIST"))
    } catch (error) {
      if (fileError(error, "ENOENT")) return false
      throw error
    }
  })
}

export type ChildOutcome = "settled" | "failed" | "timeout"
type Child = {
  readonly outcome: Promise<ChildOutcome>
  readonly terminate: () => Promise<boolean>
  readonly pid: () => number | undefined
}

type ChildFixtureOptions = {
  readonly env?: Readonly<Record<string, string>>
  readonly observe?: (message: SDKMessage) => void
  readonly rejection?: (message: string) => void
}

export function sdkChild(launch: "plain" | "trace" | "crash" = "plain", fixture: ChildFixtureOptions = {}): Child {
  const abortController = new AbortController()
  let processHandle: { readonly pid: number | undefined; readonly kill: () => Promise<boolean> } | undefined
  async function drain(): Promise<ChildOutcome> {
    const timer = setTimeout(() => abortController.abort(), 18_000)
    try {
      const stream = query({
        prompt: "Answer with one word.",
        options: {
          pathToClaudeCodeExecutable: cli, cwd: "/home/fixture", abortController,
          env: { ...process.env, CLAUDE_CONFIG_DIR: profile, ...fixture.env },
          settingSources: [], tools: [], persistSession: false, maxTurns: 1,
          stderr: () => undefined,
          ...(launch === "plain" ? {} : {
            spawnClaudeCodeProcess({ command, args, cwd, env, signal }) {
              const child = launch === "trace"
                ? spawn("/usr/bin/strace", ["-qq", "-f", "-e", "trace=mkdir,mkdirat", "-o", tracePath, "--", command, ...args], { cwd, env, signal })
                : spawn(command, args, { cwd, env, signal })
              child.stderr.resume()
              if (launch === "crash") {
                const closed = once(child, "close").then(([, exitSignal]) => exitSignal === "SIGKILL", () => false)
                processHandle = {
                  pid: child.pid,
                  kill: async () => child.kill("SIGKILL") && await closed,
                }
              }
              return child
            },
          }),
        },
      })
      for await (const message of stream) fixture.observe?.(message)
      return "settled"
    } catch (error) {
      if (error instanceof Error) fixture.rejection?.(error.message)
      return abortController.signal.aborted ? "timeout" : "failed"
    } finally {
      clearTimeout(timer)
    }
  }
  return { outcome: drain(), terminate: async () => await processHandle?.kill() ?? false, pid: () => processHandle?.pid }
}

async function ownsNativeRecord(pid: number | undefined): Promise<boolean> {
  if (pid === undefined || !await filePresent(ownerFile)) return false
  const value: unknown = JSON.parse(await readFile(ownerFile, "utf8"))
  return typeof value === "object" && value !== null && "pid" in value && value.pid === pid
}

export function tryFixtureLease(paths: readonly string[]): (() => void) | undefined {
  const owned: string[] = []
  const release = () => { for (const path of owned.reverse()) rmdirSync(path) }
  try {
    for (const path of paths) {
      mkdirSync(path, { mode: 0o700 })
      owned.push(path)
    }
  } catch (error) {
    release()
    if (fileError(error, "EEXIST")) return undefined
    throw error
  }
  return release
}

type RecoveryFixture = {
  readonly firstArrived: () => Promise<boolean | undefined>
  readonly release: () => void
  readonly storedVariant: () => Promise<string>
  readonly locksCleared: () => Promise<boolean>
  readonly counts: () => { readonly tokenRequests: number; readonly matchingRequests: number }
}

export async function recover(mode: "native-stale" | "native-dead", fixture: RecoveryFixture): Promise<number> {
  const { firstArrived, release, storedVariant, locksCleared, counts } = fixture
  let witnessed: boolean
  let end: ChildOutcome
  let early: "not-applicable" | "recovered" | "retained" | "unexpected" = "not-applicable"
  if (mode === "native-stale") {
    const old = new Date(Date.now() - 65_000)
    const before = await Promise.all([currentLock, legacyLock].map(async path => {
      await mkdir(path, { mode: 0o700 })
      await utimes(path, old, old)
      return (await lstat(path)).ino
    }))
    const child = sdkChild()
    try {
      witnessed = Boolean(await firstArrived()) &&
        (await lstat(currentLock)).ino !== before[0] && (await lstat(legacyLock)).ino !== before[1]
    } finally { release() }
    end = await child.outcome
  } else {
    const owner = sdkChild("crash")
    try {
      witnessed = Boolean(await firstArrived()) && await ownsNativeRecord(owner.pid())
        && await filePresent(currentLock) && await filePresent(legacyLock) && await owner.terminate()
      witnessed = witnessed && await filePresent(currentLock) && await filePresent(legacyLock)
        && await ownsNativeRecord(owner.pid()) && await storedVariant() === "initial"
    } finally { release() }
    await owner.outcome
    if (!witnessed) {
      console.log(`mode=${mode} dead_owner_witnessed=false result=inconclusive`)
      return 11
    }
    const dirs = [currentLock, legacyLock]
    const orphaned = await Promise.all(dirs.map(path => lstat(path)))
    end = await sdkChild().outcome
    if (await storedVariant() === "later" && await locksCleared()) {
      early = "recovered"
    } else if (counts().tokenRequests === 1 && await storedVariant() === "initial" && await ownsNativeRecord(owner.pid())
      && await filePresent(currentLock) && await filePresent(legacyLock)) {
      const held = await Promise.all(dirs.map(path => lstat(path)))
      if (held.every((dir, index) => dir.ino === orphaned[index]?.ino && dir.mtimeMs === orphaned[index]?.mtimeMs)) {
        early = "retained"
        await pause(Math.max(0, Math.max(...held.map(dir => dir.mtimeMs)) + 61_000 - Date.now()))
        end = await sdkChild().outcome
      } else early = "unexpected"
    } else early = "unexpected"
  }

  const final = await storedVariant()
  const clear = await locksCleared()
  const expectedCount = mode === "native-stale" ? 1 : 2
  const { tokenRequests, matchingRequests } = counts()
  const passed = witnessed && early !== "unexpected" && end !== "timeout" && tokenRequests === expectedCount
    && matchingRequests === expectedCount && final === (mode === "native-stale" ? "earlier" : "later") && clear
  console.log(`mode=${mode} recovery_input_witnessed=${witnessed} early=${early} child=${end} token_requests=${tokenRequests} matching_requests=${matchingRequests} final=${final} locks_clear=${clear} result=${passed ? "recovered" : "inconclusive"}`)
  return passed ? 0 : 11
}
