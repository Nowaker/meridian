import { createHash } from "node:crypto"

/** One instruction file as the client's system prompt carries it, header line included. */
export interface InstructionSection {
  /** Stable identity of the section within a conversation, e.g. the file path. */
  key: string
  text: string
}

/**
 * Digests of a conversation's instruction sections, published with its SDK
 * mapping. Keys and values are sha256 hex of the section key and text, so the
 * store holds no prompt text or paths.
 */
export interface InstructionSectionState {
  /** The sections the resumed transcript's model has been given most recently. */
  seen: Record<string, string>
  /** The passthrough tools it has been told about (planToolNotice). Held here
   *  in memory, stored as the mapping's own `toolNotice` (storedResumeState). */
  tools?: ToolNoticeState
  /** The gitStatus note its system prompt carries (query.ts), stored as `gitStatusNote`. */
  gitStatusNote?: GitStatusNote
}

/**
 * Which gitStatus note a session's system prompt carries: the current note, or
 * none for one that started without the block. Absent on a mapping published
 * before the variants: that one carries the legacy note (query.ts).
 */
export type GitStatusNote = "taken-at-start" | "none"

export function isGitStatusNote(value: unknown): value is GitStatusNote {
  return value === "taken-at-start" || value === "none"
}

/**
 * Passthrough tool names a transcript's model has been told about: loaded in
 * its tool list or named in its deferred-tools note. Names, not digests: a
 * removed tool has to be named to say it is gone.
 */
export interface ToolNoticeState {
  /** Tool search was on when the session started. Without it Claude Code keeps
   *  tool search off for the conversation and sends the live tool list. */
  toolSearch: boolean
  /** Sorted SDK tool names. */
  names: string[]
}

const DIGEST = /^[a-f0-9]{64}$/

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

export function hashInstructionSections(sections: readonly InstructionSection[]): Record<string, string> {
  return Object.fromEntries(sections.map(section => [sha256(section.key), sha256(section.text)]))
}

/** The state of a session whose system prompt was rendered from `sections`. */
export function instructionSectionState(sections: readonly InstructionSection[]): InstructionSectionState {
  return { seen: hashInstructionSections(sections) }
}

function isDigestMap(value: unknown): value is Record<string, string> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    && Object.entries(value).every(([key, digest]) => DIGEST.test(key) && typeof digest === "string" && DIGEST.test(digest))
}

const MAX_TOOL_NAMES = 4096
const MAX_TOOL_NAME_LENGTH = 512

export function isToolNoticeState(value: unknown): value is ToolNoticeState {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const { toolSearch, names, ...rest } = value as Record<string, unknown>
  return Object.keys(rest).length === 0 && typeof toolSearch === "boolean" && Array.isArray(names)
    && names.length <= MAX_TOOL_NAMES
    && names.every(name => typeof name === "string" && name.length > 0 && name.length <= MAX_TOOL_NAME_LENGTH)
}

/** The stored shape, `seen` alone: builds before the tool notice reject any other key. */
export function isInstructionSectionState(value: unknown): value is InstructionSectionState {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const keys = Object.keys(value)
  return keys.length === 1 && keys[0] === "seen" && isDigestMap((value as { seen: unknown }).seen)
}

/**
 * How a mapping stores the state: the section digests under
 * `instructionSections`, exactly as builds before the tool notice read them,
 * and the notice as its own `toolNotice`, which those builds ignore and drop
 * on their next write. After such a rollback the next turn takes the current
 * tools as told, silently, as for any mapping without a notice.
 */
export function storedResumeState(state: InstructionSectionState | undefined): {
  instructionSections?: InstructionSectionState
  toolNotice?: ToolNoticeState
  gitStatusNote?: GitStatusNote
} {
  if (!state) return { instructionSections: undefined }
  const { tools, gitStatusNote, ...sections } = state
  return { instructionSections: sections, ...(tools ? { toolNotice: tools } : {}), ...(gitStatusNote ? { gitStatusNote } : {}) }
}

/** The in-memory state of a stored mapping (storedResumeState, reversed). */
export function joinedResumeState(entry: {
  readonly instructionSections?: InstructionSectionState
  readonly toolNotice?: ToolNoticeState
  readonly gitStatusNote?: GitStatusNote
}): InstructionSectionState | undefined {
  if (!entry.toolNotice && !entry.gitStatusNote) return entry.instructionSections
  return {
    seen: entry.instructionSections?.seen ?? {},
    ...(entry.toolNotice ? { tools: entry.toolNotice } : {}),
    ...(entry.gitStatusNote ? { gitStatusNote: entry.gitStatusNote } : {}),
  }
}

export interface InstructionSectionChange {
  /** Current sections that are new or differ from the stored digests. */
  changed: InstructionSection[]
  /** Number of stored sections the client no longer sends. */
  removed: number
}

/** Sections of `sections` that differ from `seen`, and how many `seen` holds that are gone. */
export function diffInstructionSections(
  seen: Record<string, string>,
  sections: readonly InstructionSection[],
): InstructionSectionChange {
  const current = new Set<string>()
  const changed = sections.filter(section => {
    const key = sha256(section.key)
    current.add(key)
    return seen[key] !== sha256(section.text)
  })
  return { changed, removed: Object.keys(seen).filter(key => !current.has(key)).length }
}

export function hasInstructionSectionChange(change: InstructionSectionChange): boolean {
  return change.changed.length > 0 || change.removed > 0
}

/**
 * The reminder that delivers a change to a resumed conversation, whose system
 * prompt still holds the instruction files its first turn recorded. Each
 * changed file is given whole: a full replacement is unambiguous where a line
 * diff is easy to misapply. Only digests of removed files are stored, so a
 * removal is stated by naming the files that still apply.
 */
export function renderInstructionSectionReminder(
  change: InstructionSectionChange,
  current: readonly InstructionSection[],
): string {
  const parts = [
    "The client's instruction files changed after your system prompt was recorded. "
      + "Where this reminder and the instruction files in your system prompt disagree, this reminder applies.",
  ]
  if (change.changed.length > 0) {
    parts.push("Current content of each new or changed file, superseding any earlier version of the same file:")
    parts.push(...change.changed.map(section => section.text))
  }
  if (change.removed > 0) {
    const names = current.map(section => section.key)
    parts.push(names.length > 0
      ? `The client's current instruction files are: ${names.join(", ")}. Instructions from any other file in your system prompt no longer apply.`
      : "The client sends no instruction files any more. Instructions from files in your system prompt no longer apply.")
  }
  return `<system-reminder>\n${parts.join("\n\n")}\n</system-reminder>`
}

/**
 * The state to publish for a turn, and what changed relative to the stored one.
 *
 * A fresh SDK session renders the current system prompt natively, so its
 * state is the current sections. A resumed transcript keeps the prompt its
 * first turn recorded (Claude Code's prompt snapshot), so resuming does not
 * advance what its model has seen. A mapping published before this state
 * existed is adopted as the baseline: what it pinned is unknown.
 */
export function planInstructionSections(
  stored: InstructionSectionState | undefined,
  sections: readonly InstructionSection[],
  resumed: boolean,
): { state: InstructionSectionState; change: InstructionSectionChange } {
  const current = instructionSectionState(sections)
  if (!resumed || !stored) return { state: current, change: { changed: [], removed: 0 } }
  return { state: stored, change: diffInstructionSections(stored.seen, sections) }
}

export interface ToolNoticeChange {
  /** Tools the model has not been told about: not in its restored tool list. */
  added: string[]
  /** Tools it has been told about that the client no longer sends. */
  removed: string[]
  /** The names this turn's notice compares with (`added` and `removed` come from them). */
  told: readonly string[]
  current: readonly string[]
}

/**
 * The tool notice to publish for a turn, and what to tell a resumed model.
 *
 * A resumed Claude Code session keeps the tool list and deferred-tools note
 * its first turn recorded (measured on 2.1.354): a tool the client adds later,
 * deferred or not, is reachable only through ToolSearch, and one it drops stays
 * declared. `current` is this turn's passthrough tools, with `toolSearch` true
 * when its deferred-tools note applies; undefined without passthrough tools.
 * A notice is due only in a session that started with tool search. On a turn
 * with nothing deferred the CLI sends the current tools in full, so only the
 * removed ones are named: the recorded note still offers them through a
 * ToolSearch the turn does not have. A mapping published without a notice
 * takes the current tools as told, silently: listing hundreds of tools in every
 * running conversation would cost more than the model's view of them is worth,
 * and it knows them as well as before. It is told from the next change on.
 */
export function planToolNotice(
  stored: ToolNoticeState | undefined,
  current: { toolSearch: boolean; names: readonly string[] } | undefined,
  resumed: boolean,
): { state: ToolNoticeState | undefined; change?: ToolNoticeChange } {
  if (!current) return { state: stored }
  const names = [...new Set(current.names)].sort()
  if (!resumed) return { state: { toolSearch: current.toolSearch, names } }
  if (stored?.toolSearch === false || (!stored && !current.toolSearch)) return { state: stored }
  if (!stored) return { state: { toolSearch: true, names } }
  const told = new Set(stored.names)
  const now = new Set(names)
  const added = names.filter(name => !told.has(name))
  const removed = stored.names.filter(name => !now.has(name))
  if (added.length === 0 && removed.length === 0) return { state: stored }
  const state = { toolSearch: true, names }
  // Without tool search the added tools arrive loaded in full: nothing to say.
  if (!current.toolSearch) return removed.length > 0 ? { state, change: { added: [], removed, told: stored.names, current: names } } : { state }
  return { state, change: { added, removed, told: stored.names, current: names } }
}

/** The server part of a tool name: `mcp__oc__dh-claude-gmail_` of `mcp__oc__dh-claude-gmail_create_draft`. */
function toolPrefix(name: string): string | undefined {
  return /^((?:mcp__.+?__)?[^_]+_)./.exec(name)?.[1]
}

/**
 * `names` with every prefix (toolPrefix) that `other` has no tool of folded
 * into one entry: each says what it covers literally, so a server that went or
 * came as a whole is one line and ToolSearch finds its tools by the prefix.
 */
function foldByPrefix(names: readonly string[], other: readonly string[]): { prefixes: Array<{ prefix: string; count: number }>; single: string[] } {
  const elsewhere = new Set(other.map(toolPrefix))
  const counts = new Map<string, number>()
  for (const name of names) {
    const prefix = toolPrefix(name)
    if (prefix !== undefined && !elsewhere.has(prefix)) counts.set(prefix, (counts.get(prefix) ?? 0) + 1)
  }
  const folded = new Set([...counts].filter(([, count]) => count > 1).map(([prefix]) => prefix))
  return {
    prefixes: [...folded].sort().map(prefix => ({ prefix, count: counts.get(prefix)! })),
    single: names.filter(name => { const prefix = toolPrefix(name); return prefix === undefined || !folded.has(prefix) }),
  }
}

/** The reminder that brings a resumed model's view of the client's tools up to date. */
export function renderToolNoticeReminder(change: ToolNoticeChange): string {
  const parts: string[] = []
  const all = ({ prefix, count }: { prefix: string; count: number }) => `all ${count} tools starting with ${prefix}`
  if (change.added.length > 0) {
    const { prefixes, single } = foldByPrefix(change.added, change.told)
    const lines = [
      ...(single.length > 0 ? [`\`select:${single.join(",")}\``] : []),
      ...prefixes.map(group => `${all(group)} (search for that prefix)`),
    ]
    parts.push("These client tools became available after your tool list was recorded, so they are not in it. Load "
      + "the ones you need with ToolSearch before calling them:\n" + lines.join("\n"))
  }
  if (change.removed.length > 0) {
    const { prefixes, single } = foldByPrefix(change.removed, change.current)
    parts.push("These client tools are not available at the moment, though they may come back. Do not call them, "
      + "even where your tool list still declares them.\n" + [...prefixes.map(all), ...single].join("\n"))
  }
  return `<system-reminder>\n${parts.join("\n\n")}\n</system-reminder>`
}
