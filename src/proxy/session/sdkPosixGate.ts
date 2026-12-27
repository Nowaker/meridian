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

/**
 * The wrapper waits up to 60 s for its gate file, then exits 75. It looks
 * every 10 ms for the first half second, where a gate normally appears, and
 * every 100 ms after that, so a full wait costs 645 wake-ups rather than
 * 6,000. The wait is counted in hundredths of a second.
 */
export function spawnPosixGateWrapper(gatePath: string): ChildProcess {
  const wrapper = String.raw`
gate=$1
waited=0
while [ ! -r "$gate" ]; do
  [ "$waited" -ge 6000 ] && exit 75
  if [ "$waited" -lt 50 ]; then
    sleep 0.01
    waited=$((waited + 1))
  else
    sleep 0.1
    waited=$((waited + 10))
  fi
done
. "$gate"
exit $?
`
  return spawn("/bin/sh", ["-c", wrapper, "meridian-sdk-gate", gatePath], {
    stdio: ["pipe", "pipe", "pipe", "pipe"], windowsHide: true,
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
