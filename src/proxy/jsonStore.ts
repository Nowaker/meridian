/**
 * One small JSON document of Meridian's own in the config directory: read on
 * every use, kept in memory until the file changes, replaced whole.
 *
 * Leaf module: no imports from server.ts or session/.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { configPath } from "../configDir"

export interface JsonStore<T> {
  read(): T
  /** False when the document could not be saved, which is also logged. */
  write(data: T): boolean
  /** Forget the copy in memory, so the next read goes to the file. */
  forget(): void
}

/** `parse` answers undefined for a document it does not accept, which then reads as `empty()`. */
export function createJsonStore<T>(name: string, parse: (raw: unknown) => T | undefined, empty: () => T): JsonStore<T> {
  let cached: { file: string; mtimeMs: number; data: T } | undefined
  return {
    read() {
      const file = configPath(name)
      try {
        if (!existsSync(file)) {
          cached = { file, mtimeMs: 0, data: empty() }
          return cached.data
        }
        const mtimeMs = statSync(file).mtimeMs
        if (cached?.file === file && cached.mtimeMs === mtimeMs) return cached.data
        const parsed = parse(JSON.parse(readFileSync(file, "utf-8")))
        if (parsed === undefined) console.warn(`[meridian] Ignoring malformed ${file}`)
        cached = { file, mtimeMs, data: parsed ?? empty() }
        return cached.data
      } catch (err) {
        console.warn(`[meridian] Failed to read ${file}: ${err instanceof Error ? err.message : err}`)
        return cached?.file === file ? cached.data : empty()
      }
    },
    write(data) {
      const file = configPath(name)
      // Written beside the file and renamed over it, so another instance never
      // reads half a file.
      const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
      try {
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(temporary, JSON.stringify(data, null, 2) + "\n", { mode: 0o600, flag: "wx" })
        renameSync(temporary, file)
        cached = { file, mtimeMs: statSync(file).mtimeMs, data }
        return true
      } catch (err) {
        console.warn(`[meridian] Failed to write ${file}: ${err instanceof Error ? err.message : err}`)
        try {
          rmSync(temporary, { force: true })
        } catch (cleanupErr) {
          console.warn(`[meridian] Failed to remove ${temporary}: ${cleanupErr instanceof Error ? cleanupErr.message : cleanupErr}`)
        }
        cached = { file, mtimeMs: -1, data }
        return false
      }
    },
    forget() {
      cached = undefined
    },
  }
}
