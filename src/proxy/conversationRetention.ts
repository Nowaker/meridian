/**
 * Conversation retention: how long Meridian keeps a conversation's mapping,
 * and with it the Claude Code transcripts it pins, and how many bytes of them
 * each config root may hold. Rationale and limits: `src/proxy/session/SPEC.md`
 * (Decisions) and `docs/configuration.md` (Conversation retention).
 *
 * Session GC deletes only transcripts no mapping pins, and a mapping stays
 * until MERIDIAN_MAX_STORED_SESSIONS (10,000) pushes it out, so without these
 * limits the profile config directories grow with every conversation ever
 * held. A released conversation that comes back is replayed from the history
 * its client sends.
 *
 * Resolved on every sweep, so a change applies to the next one.
 */

import { readdir, stat } from "node:fs/promises"
import { join } from "node:path"
import { envIntValue } from "../env"
import { getSetting } from "../settings"
import type { TranscriptLocator, TranscriptSize } from "./sessionStore"
import { canonicalConfigDir } from "./transcriptSweep"

const HOUR_MS = 60 * 60_000
const MB = 1024 * 1024

export interface ConversationRetentionSettings {
  /** 0: no age limit. */
  maxIdleMs: number
  /** 0: no size cap. */
  maxBytesPerRoot: number
  graceMs: number
}

/** Three days idle, 1 GiB of mapped transcripts per config root, never the last hour's. */
export const DEFAULT_CONVERSATION_RETENTION: ConversationRetentionSettings = {
  maxIdleMs: 72 * HOUR_MS,
  maxBytesPerRoot: 1024 * MB,
  graceMs: HOUR_MS,
}

function wholeNonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function envWhole(suffix: string): number | undefined {
  return wholeNonNegative(envIntValue(suffix))
}

/** The environment wins over settings.json; a value that is not a whole non-negative number is ignored. */
export function conversationRetentionSettings(): ConversationRetentionSettings {
  const idleHours = envWhole("TRANSCRIPT_MAX_IDLE_HOURS") ?? wholeNonNegative(getSetting("transcriptMaxIdleHours"))
  const profileMb = envWhole("TRANSCRIPT_MAX_PROFILE_MB") ?? wholeNonNegative(getSetting("transcriptMaxProfileMb"))
  const graceMs = envWhole("TRANSCRIPT_RETENTION_GRACE_MS")
  return {
    maxIdleMs: idleHours === undefined ? DEFAULT_CONVERSATION_RETENTION.maxIdleMs : idleHours * HOUR_MS,
    maxBytesPerRoot: profileMb === undefined ? DEFAULT_CONVERSATION_RETENTION.maxBytesPerRoot : profileMb * MB,
    graceMs: graceMs ?? DEFAULT_CONVERSATION_RETENTION.graceMs,
  }
}

export interface TranscriptMeasurement {
  measure: (locator: TranscriptLocator) => TranscriptSize | undefined
  files: number
  bytes: number
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")
}

async function entriesOf(path: string) {
  try {
    return await readdir(path, { withFileTypes: true })
  } catch (error) {
    if (isMissing(error)) return []
    throw error
  }
}

async function treeBytes(path: string): Promise<number> {
  let total = 0
  for (const entry of await entriesOf(path)) {
    const child = join(path, entry.name)
    if (entry.isDirectory()) total += await treeBytes(child)
    else if (entry.isFile()) total += (await stat(child).catch((error: unknown) => {
      if (isMissing(error)) return undefined
      throw error
    }))?.size ?? 0
  }
  return total
}

/**
 * Size every transcript under each root's `projects/`: the `<session>.jsonl`
 * file plus its `<session>/` sidecar directory. Found by session id, without
 * decoding Claude Code's project directory naming; roots are compared after
 * resolving symlinks. A transcript that vanishes mid-walk is left out.
 */
export async function measureTranscripts(roots: Iterable<string>): Promise<TranscriptMeasurement> {
  const sizes = new Map<string, number>()
  let files = 0
  let bytes = 0
  for (const root of new Set([...roots].map(canonicalConfigDir))) {
    const projects = join(root, "projects")
    for (const project of await entriesOf(projects)) {
      if (!project.isDirectory()) continue
      const projectDir = join(projects, project.name)
      for (const entry of await entriesOf(projectDir)) {
        if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue
        const sessionId = entry.name.slice(0, -".jsonl".length)
        const info = await stat(join(projectDir, entry.name)).catch((error: unknown) => {
          if (isMissing(error)) return undefined
          throw error
        })
        if (!info) continue
        const size = info.size + await treeBytes(join(projectDir, sessionId))
        const key = `${root}\u0000${sessionId}`
        sizes.set(key, (sizes.get(key) ?? 0) + size)
        files++
        bytes += size
      }
    }
  }
  return {
    files,
    bytes,
    measure: (locator) => {
      const root = canonicalConfigDir(locator.configDir)
      const size = sizes.get(`${root}\u0000${locator.sessionId}`)
      return size === undefined ? undefined : { root, bytes: size }
    },
  }
}
