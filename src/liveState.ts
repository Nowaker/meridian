/**
 * Keeps test processes away from the state of the person running them.
 *
 * On 2026-12-23 a test run started from `src/__tests__` found no bunfig.toml,
 * so its preload never redirected anything, and `clearSessionCache()` emptied
 * the live session store of a serving Meridian. Every default location under
 * the home directory therefore passes through here, before it is opened or
 * created. A Claude Code installed on the machine is live state too: it renews
 * the stored login, which only the Meridian serving it may do. Nothing changes
 * outside a test process.
 */
import { homedir, tmpdir } from "node:os"
import { realpathSync } from "node:fs"
import { isAbsolute, relative, resolve, sep } from "node:path"

export class LiveStateInTestError extends Error {
  override readonly name = "LiveStateInTestError"
  constructor(target: string, isolation: string) {
    super(`A test process must not use ${target}: ${isolation}. `
      + "Run tests from the repository root, whose bunfig.toml loads src/__tests__/preload.ts.")
  }
}

function real(path: string): string {
  try { return realpathSync(path) } catch { return resolve(path) }
}

function inside(path: string, directory: string): boolean {
  const from = relative(directory, path)
  return from === "" || (from !== ".." && !from.startsWith(`..${sep}`) && !isAbsolute(from))
}

const TEST_FILE = /[._](?:test|spec)\.[cm]?[jt]sx?$/

/**
 * `bun test` sets NODE_ENV=test but keeps an exported one, and it always names
 * the running file. NODE_ENV is bracketed so that no bundler replaces it with
 * the value at build time.
 */
export function inTestProcess(): boolean {
  return process.env["NODE_ENV"] === "test" || TEST_FILE.test(process.argv[1] ?? "")
}

export function inTemporaryDirectory(path: string): boolean {
  return inside(resolve(path), resolve(tmpdir())) || inside(real(path), real(tmpdir()))
}

/**
 * `path`, for a default under the home directory that nobody chose explicitly.
 * A test that did not redirect it gets an error saying how to (`isolation`),
 * unless its home is itself in the temporary directory.
 */
export function liveDefault(path: string, isolation: string): string {
  if (inTestProcess() && inside(resolve(path), resolve(homedir()))
    && !inTemporaryDirectory(homedir()) && !inTemporaryDirectory(path)) throw new LiveStateInTestError(path, isolation)
  return path
}

/** `path`, chosen explicitly. A test process may not name the live default (`standard`), or a place inside it, either. */
export function chosenDirectory(path: string, standard: string, isolation: string): string {
  if (inTestProcess() && (inside(resolve(path), resolve(standard)) || inside(real(path), real(standard)))) liveDefault(standard, isolation)
  return path
}

/** Before a `claude auth` command: only a fake one, in the temporary directory, may run in a test process. */
export function refuseInstalledClaude(executable: string): void {
  if (inTestProcess() && !inTemporaryDirectory(executable)) {
    throw new LiveStateInTestError(`the real Claude at ${executable}`, "point MERIDIAN_CLAUDE_PATH at a fake in the temporary directory")
  }
}

/**
 * Before a turn: the installed Claude may run in a test process whose login and
 * transcripts are all scratch. A scratch home is not enough: without
 * CLAUDE_CONFIG_DIR, Claude Code on macOS uses the default Keychain item.
 */
export function refuseClaudeOnLiveLogin(executable: string | undefined, configDir: string | undefined, secureStorageDir: string | undefined): void {
  if (!inTestProcess()) return
  const scratch = configDir !== undefined && inTemporaryDirectory(configDir)
    && (secureStorageDir === undefined || inTemporaryDirectory(secureStorageDir))
  if (executable === undefined || !scratch) refuseInstalledClaude(executable ?? "the SDK's default path")
}
