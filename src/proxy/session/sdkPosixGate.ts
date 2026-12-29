import { spawn, type ChildProcess } from "node:child_process"
import { Writable } from "node:stream"
import type { SpawnOptions } from "@anthropic-ai/claude-agent-sdk"

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`
}

export function posixGateScript(options: SpawnOptions, hasPrivateAccessToken: boolean): string {
  const environment = Object.entries(options.env)
    .filter((entry): entry is [string, string] => entry[1] !== undefined
      && !(hasPrivateAccessToken && entry[0] === "CLAUDE_CODE_OAUTH_TOKEN"))
    .map(([key, value]) => shellQuote(`${key}=${value}`))
  const command = [options.command, ...options.args].map(shellQuote).join(" ")
  // The shell reads the bearer from a private pipe, not the gate file or env(1) argv.
  const launch = hasPrivateAccessToken
    ? `/bin/sh -c ${shellQuote('IFS= read -r CLAUDE_CODE_OAUTH_TOKEN <&3 && [ -n "$CLAUDE_CODE_OAUTH_TOKEN" ] || exit 75; export CLAUDE_CODE_OAUTH_TOKEN; exec "$@" 3<&-')} meridian-sdk-auth ${command}`
    : `${command} 3<&-`
  return [
    options.cwd ? `cd -- ${shellQuote(options.cwd)} || exit 72` : undefined,
    `exec /usr/bin/env -i ${environment.join(" ")} ${launch}`,
    "",
  ].filter((line): line is string => line !== undefined).join("\n")
}

export function spawnPosixGateWrapper(gatePath: string): ChildProcess {
  const wrapper = String.raw`
IFS= read -r ready <&4 && [ "$ready" = go ] || exit 75
exec 4<&-
[ -r "$1" ] || exit 75
. "$1"
exit $?
`
  return spawn("/bin/sh", ["-c", wrapper, "meridian-sdk-gate", gatePath], {
    stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"], windowsHide: true,
  })
}

export function armPosixGate(child: ChildProcess) {
  const pipe = child.stdio[4]
  if (!(pipe instanceof Writable)) throw new Error("SDK gate readiness pipe is unavailable")
  const timeoutMs = 60_000
  const deadline = performance.now() + timeoutMs
  let pending = true
  const cancel = (): void => {
    pending = false
    clearTimeout(timer)
    pipe.destroy()
  }
  const timer = setTimeout(cancel, timeoutMs)
  timer.unref?.()
  child.on("error", cancel)
  child.once("exit", cancel)
  pipe.on("error", cancel)
  return {
    cancel,
    signalReady(): void {
      if (!pending) return
      if (performance.now() >= deadline) {
        cancel()
        return
      }
      pending = false
      clearTimeout(timer)
      pipe.end("go\n")
    },
  }
}

export async function sendPosixGateAccessToken(child: ChildProcess, token: string): Promise<void> {
  const pipe = child.stdio[3]
  if (!(pipe instanceof Writable)) throw new Error("SDK OAuth credential pipe is unavailable")
  if (!token || token.length > 4096 || /\s|\0/.test(token)) {
    throw new Error("Invalid SDK OAuth access credential")
  }
  await new Promise<void>((resolve, reject) => {
    // Writable may emit an error as well as reporting it to end's callback.
    pipe.once("error", reject)
    pipe.end(`${token}\n`, (error?: Error | null) => {
      if (error) reject(error)
      else resolve()
    })
  })
}
