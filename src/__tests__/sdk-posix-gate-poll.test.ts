/**
 * The POSIX gate wrapper's wait for its gate file: every 10 ms for the first
 * half second, every 100 ms after that, 60 s in all, then exit 75. A `sleep`
 * on PATH that records its argument and returns at once runs the whole
 * schedule in milliseconds.
 */
import { afterEach, describe, expect, it } from "bun:test"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnPosixGateWrapper } from "../proxy/session/sdkPosixGate"

const savedPath = process.env.PATH
const roots: string[] = []

afterEach(() => {
  process.env.PATH = savedPath
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

/** A recording `sleep` that, after `gateAfter` calls, publishes a gate ending in `exit 7`. */
function fakeSleep(gateAfter?: number) {
  const root = mkdtempSync(join(tmpdir(), "meridian-gate-poll-"))
  roots.push(root)
  const log = join(root, "sleeps.log")
  const gate = join(root, "gate.sh")
  writeFileSync(log, "")
  writeFileSync(join(root, "sleep"), [
    "#!/bin/sh",
    `printf '%s\\n' "$1" >> '${log}'`,
    ...(gateAfter === undefined ? [] : [`n=$(wc -l < '${log}'); [ $n -ge ${gateAfter} ] && printf 'exit 7\\n' > '${gate}'`]),
    "exit 0",
    "",
  ].join("\n"))
  chmodSync(join(root, "sleep"), 0o755)
  process.env.PATH = `${root}:${savedPath}`
  return { gate, sleeps: () => readFileSync(log, "utf8").split("\n").filter(Boolean) }
}

function exitOf(child: ReturnType<typeof spawnPosixGateWrapper>): Promise<number | null> {
  return new Promise(resolve => child.once("exit", code => resolve(code)))
}

describe.skipIf(process.platform === "win32")("POSIX gate wrapper polling", () => {
  it("looks every 10 ms for half a second, then every 100 ms, and gives up with 75 after 60 s", async () => {
    const { gate, sleeps } = fakeSleep()
    const code = await exitOf(spawnPosixGateWrapper(gate))
    expect(code).toBe(75)
    const seen = sleeps()
    expect(seen.slice(0, 50)).toEqual(Array(50).fill("0.01"))
    expect(seen.slice(50)).toEqual(Array(595).fill("0.1"))
  })

  it("sources a gate that appears after the fast phase", async () => {
    const { gate, sleeps } = fakeSleep(60)
    const code = await exitOf(spawnPosixGateWrapper(gate))
    expect(code).toBe(7)
    expect(sleeps()).toHaveLength(60)
  })
})
