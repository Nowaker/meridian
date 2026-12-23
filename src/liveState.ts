/**
 * Keeps test processes away from the state of the person running them.
 *
 * On 2026-12-23 a test run started from `src/__tests__` found no bunfig.toml,
 * so its preload never redirected anything, and `clearSessionCache()` emptied
 * the live session store of a serving Meridian. Every default location under
 * the home directory therefore passes through here, before it is opened or
 * created. Nothing changes outside NODE_ENV=test, which `bun test` sets.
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

/** Bracketed so that no bundler replaces it with the value at build time. */
export function inTestProcess(): boolean {
  return process.env["NODE_ENV"] === "test"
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
