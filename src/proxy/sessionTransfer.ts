/**
 * A conversation's session moved between Meridians: its bundle, read on the
 * Meridian that served it last and installed on the one it moved to, so the
 * next turn resumes the transcript instead of replaying the whole history.
 *
 * A resume sends Claude Code's stored transcript byte for byte, and a copy of
 * that transcript resumes the same way from another config directory and
 * another working directory: the prompt cache of the same account still reads
 * the whole history. A replay rewrites it. See session/SPEC.md "A session
 * moved from another Meridian".
 *
 * The bundle holds the transcript, the session mapping without its local
 * paths, and the account by profile id and identity. Never a login or token.
 */
import { randomBytes } from "node:crypto"
import { linkSync, mkdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { z } from "zod"
import type { SessionState } from "./session/lineage"
import { verifyLineage } from "./session/lineage"
import type { StoredSession, TranscriptLocator } from "./sessionStore"
import { isGitStatusNote, isToolNoticeState, type GitStatusNote, type ToolNoticeState } from "./session/instructionSections"

/**
 * Fetches a client session's bundle from the Meridian at `origin`: its bytes
 * as sent (`encodeSessionBundle`), undefined when that Meridian refused or
 * holds no such session, and an error when it could not be asked in time.
 */
export type SessionBundleSource = (origin: string, sessionId: string, signal: AbortSignal) => Promise<Uint8Array | undefined>

/** How long a request waits for a moved session's bundle before it replays. */
export const SESSION_PULL_TIMEOUT_MS = 2_000

/** Names the Meridian that served a moved session last; set by the proxy in front. */
export const SESSION_FROM_HEADER = "x-meridian-session-from"
/** The largest transcript a bundle carries. Mini's largest of three days was 15.8 MB. */
export const SESSION_BUNDLE_MAX_BYTES = 16 * 1024 * 1024
export const SESSION_BUNDLE_VERSION = 1

/** A client session id: letters, digits, `_` and `-` only, so it never names a path. */
const CLIENT_SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** Claude Code names a project directory after the path, up to this many characters (its `M0`). */
const PROJECT_DIR_NAME_MAX = 200

export function isClientSessionId(value: unknown): value is string {
  return typeof value === "string" && CLIENT_SESSION_ID.test(value)
}

const uuid = z.string().regex(UUID)
const digest = z.string().min(1).max(128)
const MAX_MESSAGES = 100_000

/** The largest header line a bundle may have: the mapping's hashes of a very long conversation. */
const MAX_HEADER_BYTES = 8 * 1024 * 1024

const headerSchema = z.object({
  version: z.literal(SESSION_BUNDLE_VERSION),
  sessionId: z.string().regex(CLIENT_SESSION_ID),
  account: z.object({
    profileId: z.string().min(1).max(128),
    accountUuid: uuid.optional(),
    organizationUuid: uuid.optional(),
  }).strict(),
  mapping: z.object({
    claudeSessionId: uuid,
    createdAt: z.number().finite(),
    lastUsedAt: z.number().finite(),
    messageCount: z.number().int().min(1).max(MAX_MESSAGES),
    lineageHash: digest,
    resumeContextHash: z.string().min(1).max(256).optional(),
    instructionSections: z.object({ seen: z.record(z.string().max(128), z.string().max(128)) }).strict().optional(),
    // The resume state beside the sections (instructionSections.ts). Absent means
    // what it means in the store: no notice yet, and the legacy gitStatus note.
    toolNotice: z.custom<ToolNoticeState>(isToolNoticeState).optional(),
    gitStatusNote: z.custom<GitStatusNote>(isGitStatusNote).optional(),
    lastReplyReasked: z.literal(true).optional(),
    messageHashes: z.array(digest).max(MAX_MESSAGES).optional(),
    messageBlockHashes: z.array(z.array(digest).max(10_000)).max(MAX_MESSAGES).optional(),
    sdkMessageUuids: z.array(uuid.nullable()).max(MAX_MESSAGES + 1).optional(),
    passthroughToolCallAssistantUuid: uuid.optional(),
    passthroughToolCallIds: z.array(z.string().min(1).max(256)).max(1_000).optional(),
  }).strict(),
  transcriptBytes: z.number().int().min(1).max(SESSION_BUNDLE_MAX_BYTES),
}).strict()

type BundleHeader = z.infer<typeof headerSchema>
export type SessionBundle = Omit<BundleHeader, "transcriptBytes"> & { transcript: Buffer }
export type BundledMapping = SessionBundle["mapping"]

/**
 * The bundle as sent: one line of JSON with everything but the transcript,
 * then the transcript's bytes as they are on disk. Neither side encodes or
 * parses the transcript, which for a long conversation would hold Meridian's
 * event loop for longer than a request may wait.
 */
export function encodeSessionBundle(bundle: SessionBundle): Buffer {
  const { transcript, ...rest } = bundle
  const header: BundleHeader = { ...rest, transcriptBytes: transcript.byteLength }
  return Buffer.concat([Buffer.from(`${JSON.stringify(header)}\n`), transcript])
}

/** A bundle from the wire, or undefined when it is not exactly one. */
export function decodeSessionBundle(raw: Uint8Array): SessionBundle | undefined {
  const bytes = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)
  const end = bytes.indexOf(0x0a)
  if (end < 0 || end > MAX_HEADER_BYTES) return undefined
  let header: unknown
  try { header = JSON.parse(bytes.subarray(0, end).toString("utf8")) } catch { return undefined }
  const parsed = headerSchema.safeParse(header)
  if (!parsed.success) return undefined
  const transcript = bytes.subarray(end + 1)
  if (transcript.byteLength !== parsed.data.transcriptBytes) return undefined
  const { transcriptBytes: _length, ...rest } = parsed.data
  return { ...rest, transcript }
}

/**
 * Claude Code's directory under `projects/` for a working directory: the real
 * path in NFC with every other character than a letter or digit as `-`. A
 * longer name than 200 characters gets a hash of Claude Code's own, which is
 * not reproduced here: undefined, and the session replays.
 */
export function claudeProjectDirName(projectDir: string): string | undefined {
  let real = projectDir
  try { real = realpathSync(projectDir) } catch { /* Claude Code keeps the path as given */ }
  const name = real.normalize("NFC").replace(/[^a-zA-Z0-9]/g, "-")
  return name.length <= PROJECT_DIR_NAME_MAX ? name : undefined
}

/** Where Claude Code keeps a located transcript, or undefined when it cannot be said. */
export function transcriptPath(locator: Pick<TranscriptLocator, "sessionId" | "configDir" | "projectDir">): string | undefined {
  if (!locator.projectDir || !UUID.test(locator.sessionId)) return undefined
  const dir = claudeProjectDirName(locator.projectDir)
  return dir === undefined ? undefined : join(locator.configDir, "projects", dir, `${locator.sessionId}.jsonl`)
}

export type ExportRefusal = "invalid-session" | "not-found" | "busy" | "unproved" | "no-transcript" | "too-large" | "unsettled"

export interface ExportSources {
  /** Every account this Meridian serves. */
  readonly accounts: readonly string[]
  /** The key of a client session's mapping on an account. */
  readonly mappingKey: (profileId: string, sessionId: string) => string
  /** The stored mapping under a key, with its generation; undefined when absent or unreadable. */
  readonly lookup: (key: string) => { readonly session: StoredSession; readonly generation: string } | undefined
  readonly identityOf: (profileId: string) => { readonly accountUuid?: string; readonly organizationUuid?: string } | undefined
  /** Whether a turn of the session runs on this Meridian now. */
  readonly answering: (sessionId: string) => boolean
  readonly maxBytes?: number
}

/**
 * The bundle of a client session as this Meridian holds it: the account it ran
 * on last, that account's mapping and the transcript the mapping names.
 * Refused while a turn of it runs here, or when the mapping changed while the
 * transcript was read, so the bundle is never a transcript halfway through a
 * turn.
 */
export function exportSessionBundle(sessionId: string, sources: ExportSources): { ok: true; bundle: SessionBundle } | { ok: false; reason: ExportRefusal } {
  if (!isClientSessionId(sessionId)) return { ok: false, reason: "invalid-session" }
  if (sources.answering(sessionId)) return { ok: false, reason: "busy" }
  let newest: { profileId: string; key: string; session: StoredSession; generation: string } | undefined
  for (const profileId of sources.accounts) {
    const key = sources.mappingKey(profileId, sessionId)
    const found = sources.lookup(key)
    if (found && (!newest || found.session.lastUsedAt > newest.session.lastUsedAt)) newest = { profileId, key, ...found }
  }
  if (!newest) return { ok: false, reason: "not-found" }
  const { session } = newest
  // Without a lineage proof the transcript's prefix is not the client's history.
  if (!session.lineageHash || !UUID.test(session.claudeSessionId)) return { ok: false, reason: "unproved" }
  const locator = session.currentTranscript
  const path = locator && locator.sessionId === session.claudeSessionId ? transcriptPath(locator) : undefined
  if (!path) return { ok: false, reason: "no-transcript" }
  const maxBytes = sources.maxBytes ?? SESSION_BUNDLE_MAX_BYTES
  let transcript: Buffer
  try {
    if (statSync(path).size > maxBytes) return { ok: false, reason: "too-large" }
    transcript = readFileSync(path)
  } catch {
    return { ok: false, reason: "no-transcript" }
  }
  if (transcript.byteLength > maxBytes) return { ok: false, reason: "too-large" }
  if (transcript.byteLength === 0 || transcript[transcript.byteLength - 1] !== 0x0a) return { ok: false, reason: "unsettled" }
  if (sources.answering(sessionId) || sources.lookup(newest.key)?.generation !== newest.generation) {
    return { ok: false, reason: "busy" }
  }
  const identity = sources.identityOf(newest.profileId)
  return {
    ok: true,
    bundle: {
      version: SESSION_BUNDLE_VERSION,
      sessionId,
      account: {
        profileId: newest.profileId,
        ...(identity?.accountUuid && UUID.test(identity.accountUuid) ? { accountUuid: identity.accountUuid } : {}),
        ...(identity?.organizationUuid && UUID.test(identity.organizationUuid) ? { organizationUuid: identity.organizationUuid } : {}),
      },
      mapping: bundledMapping(session),
      transcript,
    },
  }
}

function bundledMapping(session: StoredSession): BundledMapping {
  return {
    claudeSessionId: session.claudeSessionId,
    createdAt: session.createdAt,
    lastUsedAt: session.lastUsedAt,
    messageCount: session.messageCount,
    lineageHash: session.lineageHash!,
    ...(session.resumeContextHash ? { resumeContextHash: session.resumeContextHash } : {}),
    ...(session.instructionSections ? { instructionSections: session.instructionSections } : {}),
    ...(session.toolNotice ? { toolNotice: session.toolNotice } : {}),
    ...(session.gitStatusNote ? { gitStatusNote: session.gitStatusNote } : {}),
    ...(session.lastReplyReasked ? { lastReplyReasked: true as const } : {}),
    ...(session.messageHashes ? { messageHashes: session.messageHashes } : {}),
    ...(session.messageBlockHashes ? { messageBlockHashes: session.messageBlockHashes } : {}),
    ...(session.sdkMessageUuids ? { sdkMessageUuids: session.sdkMessageUuids } : {}),
    ...(session.passthroughToolCallAssistantUuid ? { passthroughToolCallAssistantUuid: session.passthroughToolCallAssistantUuid } : {}),
    ...(session.passthroughToolCallIds ? { passthroughToolCallIds: session.passthroughToolCallIds } : {}),
  }
}

/**
 * The mapping fields a bundle leaves out, and why. Every other StoredSession
 * field travels; the check below and session-transfer.test.ts fail when a new
 * field is in neither.
 */
export const MAPPING_FIELDS_LEFT_OUT = {
  revision: "this store's counter; the install starts its own",
  generationId: "this store's publication token; the install mints one",
  clientLineageHash: "the install hashes the request's own messages",
  contextUsage: "the client's usage, which its next turn reports again",
  previousClaudeSessionId: "a session id of the other machine's",
  currentTranscript: "a path on the other machine; the install names its own",
  previousTranscript: "a path on the other machine",
} as const satisfies Partial<Record<keyof StoredSession, string>>

type Unaccounted = Exclude<keyof StoredSession, keyof BundledMapping | keyof typeof MAPPING_FIELDS_LEFT_OUT>
// Fails to compile when StoredSession gains a field the bundle neither carries nor leaves out above.
const everyMappingFieldAccountedFor: [Unaccounted] extends [never] ? true : Unaccounted = true
void everyMappingFieldAccountedFor

export type InstallRefusal = "session-mismatch" | "account-missing" | "account-unproven" | "lineage" | "reasked"

/**
 * Whether this Meridian may resume the bundle for this request: the same
 * client session, an account it serves under the same identity, and a
 * history whose stored part the request continues. Checked before anything
 * is written. The identity is proven when at least one of account and
 * organization is known on both sides and equal, and none differs: a name
 * alone proves nothing, since two Meridians may give one name to two logins.
 */
export function checkSessionBundle(bundle: SessionBundle, request: {
  readonly sessionId: string
  /** This Meridian's identity of an account it serves; null when it serves none of that id. */
  readonly identityOf: (profileId: string) => { readonly accountUuid?: string; readonly organizationUuid?: string } | null
  readonly messages: Array<{ role: string; content: any }>
}): { ok: true } | { ok: false; reason: InstallRefusal } {
  if (bundle.sessionId !== request.sessionId) return { ok: false, reason: "session-mismatch" }
  // The client asked for the session's last reply again. Installed under a new
  // id the note would go (sessionStore.ts keeps it only for the same session),
  // and the model would go on from a reply the client no longer shows. Here
  // the conversation would replay anyway (replay=reasked-reply).
  if (bundle.mapping.lastReplyReasked) return { ok: false, reason: "reasked" }
  const local = request.identityOf(bundle.account.profileId)
  if (local === null) return { ok: false, reason: "account-missing" }
  let matched = false
  for (const field of ["accountUuid", "organizationUuid"] as const) {
    const theirs = bundle.account[field]?.toLowerCase()
    const ours = local[field]?.toLowerCase()
    if (theirs && ours && theirs !== ours) return { ok: false, reason: "account-unproven" }
    if (theirs && ours) matched = true
  }
  if (!matched) return { ok: false, reason: "account-unproven" }
  const lineage = verifyLineage(sessionStateOf(bundle.mapping), request.messages, { compactionSurvival: false })
  if (lineage.type !== "continuation") return { ok: false, reason: "lineage" }
  return { ok: true }
}

/** A mapping as the lineage check reads it: a bundle's, or one this Meridian stores. */
export function sessionStateOf(mapping: BundledMapping | StoredSession): SessionState {
  return {
    claudeSessionId: mapping.claudeSessionId,
    lastAccess: Date.now(),
    messageCount: mapping.messageCount,
    lineageHash: mapping.lineageHash ?? "",
    resumeContextHash: mapping.resumeContextHash,
    instructionSections: mapping.instructionSections,
    messageHashes: mapping.messageHashes,
    messageBlockHashes: mapping.messageBlockHashes,
    sdkMessageUuids: mapping.sdkMessageUuids,
    passthroughToolCallAssistantUuid: mapping.passthroughToolCallAssistantUuid,
    passthroughToolCallIds: mapping.passthroughToolCallIds,
  }
}

/**
 * Put a pulled transcript where Claude Code reads it, under a session id of
 * its own: created through a temporary file and a link, so a reader sees no
 * file or the whole one, and never over a file already there. A copy resumes
 * byte for byte under another name (measured with Claude Code 2.1.354): the
 * id names the file, and the prompt Claude Code sends does not contain it.
 */
export function createTranscriptFile(path: string, transcript: Buffer): "created" | "exists" | "unwritable" {
  const temporary = join(dirname(path), `.${randomBytes(8).toString("hex")}.transfer.tmp`)
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(temporary, transcript, { mode: 0o600, flag: "wx" })
    linkSync(temporary, path)
    return "created"
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EEXIST" ? "exists" : "unwritable"
  } finally {
    try { unlinkSync(temporary) } catch { /* never created */ }
  }
}

/** Take back a transcript this Meridian created for a bundle whose mapping was never published. */
export function removeTranscriptFile(path: string): void {
  try { unlinkSync(path) } catch { /* already gone */ }
}
