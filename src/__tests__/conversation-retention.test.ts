/**
 * Conversation retention: which session mappings are released by idle age and
 * by each profile's transcript size cap, what they always keep, and how the
 * released transcripts reach deletion through the transcript lifecycle.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { createHash, randomUUID } from "node:crypto"
import { closeSync, fsyncSync, mkdirSync, mkdtempSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  conversationRetentionSettings,
  DEFAULT_CONVERSATION_RETENTION,
  measureTranscripts,
} from "../proxy/conversationRetention"
import {
  readSessionGcSnapshot,
  reconcile,
  registerLiveTranscript,
  releaseExpiredConversations,
  runGc,
  type SessionLifecycleOptions,
  type TranscriptLocator,
} from "../proxy/sessionLifecycle"
import {
  pruneExpiredConversations,
  readSessionStoreSnapshot,
  setSessionStoreDir,
  type ConversationRetentionOptions,
} from "../proxy/sessionStore"

const META_KEY = "\u0000meridian-session-store"
const HOUR = 60 * 60_000
const MB = 1024 * 1024
const PROFILES = ["work", "personal"]

interface FixtureMapping {
  key: string
  ageMs: number
  /** Config root of its transcripts; "work" unless given. */
  root?: string
  /** Also pin a previous transcript in the same root. */
  previous?: boolean
  /** Reuse this session id for the current transcript (a file two mappings pin). */
  sessionId?: string
}

type FixtureDocument = Record<string, Record<string, unknown>>

function writeStore(dir: string, mappings: FixtureMapping[], decorate: (document: FixtureDocument) => void = () => {}): void {
  const now = Date.now()
  const document: FixtureDocument = { [META_KEY]: { version: 1, slots: {} } }
  for (const mapping of mappings) {
    const configDir = join(dir, mapping.root ?? "work")
    const claudeSessionId = mapping.sessionId ?? `cur-${mapping.key}`
    const previousClaudeSessionId = `prev-${mapping.key}`
    document[mapping.key] = {
      claudeSessionId,
      revision: 1,
      generationId: randomUUID(),
      createdAt: now - mapping.ageMs,
      lastUsedAt: now - mapping.ageMs,
      messageCount: 1,
      messageHashes: ["m"],
      currentTranscript: { sessionId: claudeSessionId, configDir, projectDir: join(dir, "project") },
      ...(mapping.previous ? {
        previousClaudeSessionId,
        previousTranscript: { sessionId: previousClaudeSessionId, configDir, projectDir: join(dir, "project") },
      } : {}),
    }
  }
  decorate(document)
  const temp = join(dir, `sessions.json.tmp-${randomUUID()}`)
  const fd = openSync(temp, "wx", 0o600)
  writeFileSync(fd, JSON.stringify(document))
  fsyncSync(fd)
  closeSync(fd)
  renameSync(temp, join(dir, "sessions.json"))
}

function storedKeys(): string[] {
  return Object.keys(readSessionStoreSnapshot()).sort()
}

/** Every pinned transcript measures `bytes` (default 1 MB), in the root it names. */
function sizes(bytes: (locator: TranscriptLocator) => number = () => MB) {
  return (locator: TranscriptLocator) => ({ root: locator.configDir, bytes: bytes(locator) })
}

function prune(overrides: Partial<ConversationRetentionOptions> = {}): Promise<number> {
  return pruneExpiredConversations({
    profileIds: PROFILES,
    maxIdleMs: 0,
    maxBytesPerRoot: 0,
    graceMs: HOUR,
    measure: sizes(),
    maxUnpinnedTranscripts: 1_000,
    isConversationActive: () => false,
    ...overrides,
  })
}

describe("pruneExpiredConversations", () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "conversation-retention-"))
    setSessionStoreDir(dir)
  })

  afterEach(() => {
    setSessionStoreDir(null)
    rmSync(dir, { recursive: true, force: true })
  })

  it("releases conversations idle past the age limit and keeps the rest", async () => {
    writeStore(dir, [
      { key: "work:old", ageMs: 80 * HOUR },
      { key: "work:older", ageMs: 200 * HOUR },
      { key: "work:recent", ageMs: 70 * HOUR },
    ])
    expect(await prune({ maxIdleMs: 72 * HOUR })).toBe(2)
    expect(storedKeys()).toEqual(["work:recent"])
  })

  it("holds each profile's size cap by releasing its least recently used conversations first", async () => {
    writeStore(dir, [
      { key: "work:a", ageMs: 9 * HOUR },
      { key: "work:b", ageMs: 7 * HOUR },
      { key: "work:c", ageMs: 5 * HOUR },
      { key: "work:d", ageMs: 3 * HOUR },
      { key: "personal:e", ageMs: 50 * HOUR, root: "personal" },
    ])
    // work pins 4 MB against a 2 MB cap: a and b go, oldest first; personal is under its cap.
    expect(await prune({ maxBytesPerRoot: 2 * MB })).toBe(2)
    expect(storedKeys()).toEqual(["personal:e", "work:c", "work:d"])
    expect(await prune({ maxBytesPerRoot: 2 * MB })).toBe(0)
  })

  it("counts a previous transcript toward the cap and releases both with their mapping", async () => {
    writeStore(dir, [
      { key: "work:a", ageMs: 9 * HOUR, previous: true },
      { key: "work:b", ageMs: 3 * HOUR, previous: true },
    ])
    expect(await prune({ maxBytesPerRoot: 3 * MB })).toBe(1)
    expect(storedKeys()).toEqual(["work:b"])
  })

  it("counts a transcript two mappings pin once, and frees it only when neither pins it", async () => {
    writeStore(dir, [
      { key: "work:a", ageMs: 9 * HOUR, sessionId: "shared" },
      { key: "personal:a", ageMs: 8 * HOUR, sessionId: "shared" },
      { key: "work:b", ageMs: 3 * HOUR },
    ])
    // Two files, 2 MB: within a 2 MB cap.
    expect(await prune({ maxBytesPerRoot: 2 * MB })).toBe(0)
    // Releasing work:a alone frees nothing, so both holders of the shared file go.
    expect(await prune({ maxBytesPerRoot: 1 * MB })).toBe(2)
    expect(storedKeys()).toEqual(["work:b"])
  })

  it("never releases a conversation used within the grace window, even over the cap", async () => {
    writeStore(dir, [
      { key: "work:a", ageMs: 30 * 60_000 },
      { key: "work:b", ageMs: 10 * 60_000 },
    ])
    expect(await prune({ maxBytesPerRoot: 1, graceMs: HOUR })).toBe(0)
    expect(await prune({ maxIdleMs: 1, graceMs: HOUR })).toBe(0)
    expect(storedKeys()).toEqual(["work:a", "work:b"])
  })

  it("never releases a conversation with a request in flight", async () => {
    writeStore(dir, [
      { key: "work:a", ageMs: 300 * HOUR },
      { key: "work:b", ageMs: 300 * HOUR },
    ])
    expect(await prune({ maxIdleMs: 72 * HOUR, isConversationActive: (id) => id === "a" })).toBe(1)
    expect(storedKeys()).toEqual(["work:a"])
  })

  it("never releases a mapping a priority route depends on", async () => {
    writeStore(dir, [{ key: "work:a", ageMs: 300 * HOUR }], (document) => {
      const digest = createHash("sha256").update("work:a").digest("hex")
      document[META_KEY] = {
        version: 3,
        slots: {},
        priorityAssignments: {
          "route-a": {
            profileId: "work",
            lastHumanTurnDigest: "A".repeat(43),
            lastHumanTurnIssuedAt: 1,
            mappingKey: "work:a",
            mappingGeneration: `p:${digest}:${document["work:a"]!.generationId}`,
            generationId: randomUUID(),
            updatedAt: Date.now(),
          },
        },
        priorityAttempts: {},
        priorityRollbackMappings: {},
      }
    })
    expect(await prune({ maxIdleMs: 72 * HOUR, maxBytesPerRoot: 1 })).toBe(0)
    expect(storedKeys()).toEqual(["work:a"])
  })

  it("does nothing with both limits off", async () => {
    writeStore(dir, [{ key: "work:a", ageMs: 9_000 * HOUR }])
    expect(await prune()).toBe(0)
    expect(storedKeys()).toEqual(["work:a"])
  })

  it("leaves a transcript it could not measure out of the cap, but still applies the age limit", async () => {
    writeStore(dir, [
      { key: "work:a", ageMs: 9 * HOUR },
      { key: "work:b", ageMs: 100 * HOUR },
    ])
    const unmeasured = () => undefined
    expect(await prune({ maxBytesPerRoot: 1, measure: unmeasured })).toBe(0)
    expect(await prune({ maxIdleMs: 72 * HOUR, measure: unmeasured })).toBe(1)
    expect(storedKeys()).toEqual(["work:a"])
  })

  it("stops once the released mappings would unpin more transcripts than the budget, oldest first", async () => {
    writeStore(dir, [
      { key: "work:a", ageMs: 300 * HOUR, previous: true },
      { key: "work:b", ageMs: 200 * HOUR },
      { key: "work:c", ageMs: 100 * HOUR },
    ])
    // a costs 2 and b 1 against a budget of 3; c would exceed it.
    expect(await prune({ maxIdleMs: 72 * HOUR, maxUnpinnedTranscripts: 3 })).toBe(2)
    expect(storedKeys()).toEqual(["work:c"])
  })
})

describe("releaseExpiredConversations through the transcript lifecycle", () => {
  let dir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "conversation-retention-lifecycle-"))
    setSessionStoreDir(dir)
  })

  afterEach(() => {
    setSessionStoreDir(null)
    rmSync(dir, { recursive: true, force: true })
  })

  it("retires and deletes the released conversations' transcripts and keeps the active one live", async () => {
    writeStore(dir, [
      { key: "work:oldest", ageMs: 300 * HOUR, previous: true },
      { key: "work:older", ageMs: 9 * HOUR },
      { key: "work:active", ageMs: 400 * HOUR },
      { key: "work:recent", ageMs: 10 * 60_000 },
    ])
    const pins = (): TranscriptLocator[] => Object.values(readSessionStoreSnapshot()).flatMap((session) => [
      ...(session.currentTranscript ? [session.currentTranscript] : []),
      ...(session.previousTranscript ? [session.previousTranscript] : []),
    ])
    const deleted: string[] = []
    const options: SessionLifecycleOptions = {
      storeDir: dir,
      maxPending: 64,
      retiredGraceMs: 0,
      deleter: async (locator) => { deleted.push(locator.sessionId) },
    }
    for (const locator of pins()) await registerLiveTranscript({ ...locator }, options)
    options.pinProvider = pins

    const released = await releaseExpiredConversations({
      profileIds: PROFILES,
      maxIdleMs: 72 * HOUR,
      maxBytesPerRoot: 2 * MB,
      graceMs: HOUR,
      measure: sizes(),
      isConversationActive: (id) => id === "active",
    }, options)
    // oldest by age; older by the cap (active + recent + older = 3 MB > 2 MB).
    expect(released).toBe(2)
    expect(storedKeys()).toEqual(["work:active", "work:recent"])

    await reconcile(pins(), options)
    await runGc(pins(), options)
    expect(deleted.sort()).toEqual(["cur-work:older", "cur-work:oldest", "prev-work:oldest"])
    const live = Object.values(readSessionGcSnapshot(dir).resources)
      .filter((resource) => resource.state === "live").map((resource) => resource.locator.sessionId).sort()
    expect(live).toEqual(["cur-work:active", "cur-work:recent"])
  })
})

describe("measureTranscripts", () => {
  it("sizes each transcript with its sidecar directory, keyed by root and session id", async () => {
    const root = mkdtempSync(join(tmpdir(), "conversation-retention-measure-"))
    try {
      const project = join(root, "projects", "-some-project")
      mkdirSync(join(project, "s1", "subagents"), { recursive: true })
      writeFileSync(join(project, "s1.jsonl"), "x".repeat(100))
      writeFileSync(join(project, "s1", "subagents", "agent.jsonl"), "y".repeat(50))
      writeFileSync(join(project, "s2.jsonl"), "z".repeat(7))
      writeFileSync(join(project, "notes.txt"), "ignored")
      const measured = await measureTranscripts([root, join(root, "missing")])
      const measure = measured.measure
      expect(measure({ sessionId: "s1", configDir: root, projectDir: "/p" })?.bytes).toBe(150)
      expect(measure({ sessionId: "s2", configDir: root, projectDir: "/p" })?.bytes).toBe(7)
      expect(measure({ sessionId: "s3", configDir: root, projectDir: "/p" })).toBeUndefined()
      expect(measured.files).toBe(2)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("conversationRetentionSettings", () => {
  let dir: string
  const saved = { ...process.env }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "conversation-retention-settings-"))
    for (const name of Object.keys(process.env)) {
      if (/^(MERIDIAN|CLAUDE_PROXY)_TRANSCRIPT_(MAX_IDLE_HOURS|MAX_PROFILE_MB|RETENTION_GRACE_MS)$/.test(name)) delete process.env[name]
    }
    process.env.MERIDIAN_CONFIG_DIR = dir
  })

  afterEach(() => {
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name]
    Object.assign(process.env, saved)
    rmSync(dir, { recursive: true, force: true })
  })

  it("defaults to three days idle and 1 GiB per profile, keeping the last hour", () => {
    expect(conversationRetentionSettings()).toEqual(DEFAULT_CONVERSATION_RETENTION)
    expect(DEFAULT_CONVERSATION_RETENTION).toEqual({ maxIdleMs: 72 * HOUR, maxBytesPerRoot: 1024 * MB, graceMs: HOUR })
  })

  it("takes settings.json, lets the environment win, and reads 0 as off", () => {
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ transcriptMaxIdleHours: 24, transcriptMaxProfileMb: 500 }))
    expect(conversationRetentionSettings()).toMatchObject({ maxIdleMs: 24 * HOUR, maxBytesPerRoot: 500 * MB })
    process.env.MERIDIAN_TRANSCRIPT_MAX_IDLE_HOURS = "0"
    process.env.MERIDIAN_TRANSCRIPT_MAX_PROFILE_MB = "2048"
    process.env.MERIDIAN_TRANSCRIPT_RETENTION_GRACE_MS = "600000"
    expect(conversationRetentionSettings()).toEqual({ maxIdleMs: 0, maxBytesPerRoot: 2048 * MB, graceMs: 600_000 })
  })

  it("ignores a value that is not a whole non-negative number", () => {
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ transcriptMaxIdleHours: -5, transcriptMaxProfileMb: 1.5 }))
    process.env.MERIDIAN_TRANSCRIPT_MAX_IDLE_HOURS = "soon"
    expect(conversationRetentionSettings()).toEqual(DEFAULT_CONVERSATION_RETENTION)
  })
})
