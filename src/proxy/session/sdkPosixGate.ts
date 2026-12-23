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

const OPEN_SIGNAL = "open"

/** The wrapper blocks in the shell's builtin `read` on fd 4 until the parent
 *  writes the open signal after publishing the gate, so waiting starts no
 *  process. Only the parent holds the other end: a parent that dies before
 *  opening closes it, and the wrapper exits on EOF without running anything.
 *  The parent bounds the wait (`createSdkProcessGate`'s open deadline). */
export function spawnPosixGateWrapper(gatePath: string): ChildProcess {
  const wrapper = String.raw`
gate=$1
IFS= read -r opened <&4 || exit 75
[ "$opened" = ${OPEN_SIGNAL} ] || exit 75
exec 4<&-
[ -r "$gate" ] || exit 75
. "$gate"
exit $?
`
  return spawn("/bin/sh", ["-c", wrapper, "meridian-sdk-gate", gatePath], {
    stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"], windowsHide: true,
  })
}

export async function openPosixGate(child: ChildProcess): Promise<void> {
  const pipe = child.stdio[4]
  if (!(pipe instanceof Writable)) throw new Error("SDK gate open pipe is unavailable")
  await new Promise<void>((resolve, reject) => {
    pipe.once("error", reject)
    pipe.end(`${OPEN_SIGNAL}\n`, (error?: Error | null) => {
      if (error) reject(error)
      else resolve()
    })
  })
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
