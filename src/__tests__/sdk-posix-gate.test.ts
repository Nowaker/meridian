import { describe, expect, it, spyOn } from "bun:test"
import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { once } from "node:events"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Writable } from "node:stream"
import { setTimeout as delay } from "node:timers/promises"
import { pathToFileURL } from "node:url"
import { armPosixGate, spawnPosixGateWrapper } from "../proxy/session/sdkPosixGate"

async function withWrapper(run: (fixture: {
  gate: string
  child: ChildProcess
  exited: Promise<[number | null, NodeJS.Signals | null]>
  signal: Writable
}) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "meridian-posix-gate-"))
  const gate = join(root, "gate.sh")
  const child = spawnPosixGateWrapper(gate)
  const exited = new Promise<[number | null, NodeJS.Signals | null]>((resolve, reject) => {
    child.once("exit", (code, signal) => resolve([code, signal]))
    child.once("error", reject)
  })
  try {
    const signal = child.stdio[4]
    if (!(signal instanceof Writable)) throw new Error("Wrapper did not open readiness descriptor 4")
    await run({ gate, child, exited, signal })
  } finally {
    child.kill()
    await exited
    rmSync(root, { recursive: true, force: true })
  }
}

function processRunning(pid: number): boolean {
  const result = spawnSync("/bin/ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" })
  if (result.error) throw result.error
  if (result.status === 1 && !result.stdout.trim() && !result.stderr.trim()) return false
  if (result.status !== 0 || !result.stdout.trim()) throw new Error(`ps failed: ${result.stderr}`)
  return !result.stdout.trimStart().startsWith("Z")
}

describe.skipIf(process.platform === "win32")("POSIX gate wrapper", () => {
  it("exits 75 on EOF even if a gate is already readable", async () => {
    await withWrapper(async ({ gate, exited, signal }) => {
      writeFileSync(gate, "exit 91\n")
      signal.end()
      expect(await exited).toEqual([75, null])
    })
  })

  it("rejects a complete line other than go", async () => {
    await withWrapper(async ({ gate, exited, signal }) => {
      writeFileSync(gate, "exit 91\n")
      signal.end("stop\n")
      expect(await exited).toEqual([75, null])
    })
  })

  it("runs the completed gate on go and closes descriptor 4 before exec", async () => {
    await withWrapper(async ({ gate, exited, signal }) => {
      writeFileSync(gate, [
        "exec /bin/sh -c '( : <&4 ) 2>/dev/null && exit 92; exit 7'",
        "",
      ].join("\n"))
      signal.end("go\n")
      expect(await exited).toEqual([7, null])
    })
  })

  it("exits 75 at the parent deadline and ignores late readiness", async () => {
    await withWrapper(async ({ gate, child, exited }) => {
      const timers = spyOn(globalThis, "setTimeout")
      const { readiness, timeout } = (() => {
        try {
          const readiness = armPosixGate(child)
          return { readiness, timeout: timers.mock.calls.find(([, delayMs]) => delayMs === 60_000)?.[0] }
        } finally {
          timers.mockRestore()
        }
      })()
      if (!timeout) throw new Error("The parent did not arm a 60-second deadline")
      timeout()
      writeFileSync(gate, "exit 91\n")
      readiness.signalReady()
      expect(await exited).toEqual([75, null])
    })
  })

  it("does not leave a running wrapper when its real parent is killed", async () => {
    const root = mkdtempSync(join(tmpdir(), "meridian-posix-parent-death-"))
    const gate = join(root, "gate.sh")
    const marker = join(root, "launched")
    const module = pathToFileURL(join(import.meta.dir, "../proxy/session/sdkPosixGate.ts")).href
    const parent: ChildProcess = spawn(process.execPath, ["-e", `
      import { spawnPosixGateWrapper } from ${JSON.stringify(module)}
      const wrapper = spawnPosixGateWrapper(${JSON.stringify(gate)})
      wrapper.once("spawn", () => console.log(wrapper.pid))
    `], { stdio: ["ignore", "pipe", "inherit"] })
    const parentExited = once(parent, "exit")
    let wrapperPid: number | undefined
    try {
      if (!parent.stdout) throw new Error("Fixture parent has no stdout")
      let readiness = ""
      for await (const chunk of parent.stdout) {
        readiness += String(chunk)
        if (readiness.includes("\n")) break
      }
      const pid = Number(readiness.trim())
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Fixture parent did not report its wrapper PID")
      wrapperPid = pid
      expect(parent.kill("SIGKILL")).toBe(true)
      expect(await parentExited).toEqual([null, "SIGKILL"])
      writeFileSync(gate, `: > '${marker.replaceAll("'", "'\"'\"'")}'\n`)

      const deadline = performance.now() + 2_000
      while (processRunning(pid) && performance.now() < deadline) await delay(10)
      expect(processRunning(pid)).toBe(false)
      expect(existsSync(marker)).toBe(false)
    } finally {
      parent.kill("SIGKILL")
      await parentExited
      if (wrapperPid !== undefined && processRunning(wrapperPid)) process.kill(wrapperPid, "SIGKILL")
      rmSync(root, { recursive: true, force: true })
    }
  })
})
