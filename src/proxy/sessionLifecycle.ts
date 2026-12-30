import { createHash, randomUUID } from "node:crypto"
import { claudeTempRoot, removeSessionPictures } from "./pictureCopies"
import { spawn, spawnSync } from "node:child_process"
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs"
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  unlink,
} from "node:fs/promises"
import { hostname } from "node:os"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"
import { setTimeout as waitForLockRetry } from "node:timers/promises"
import { lifecycleLockQueue } from "./session/lifecycleLockQueue"
import {
  SessionLifecycleError,
  SessionLifecycleLockError,
  SessionLifecycleCorruptError,
  SessionLifecycleBacklogError,
} from "./session/lifecycleErrors"
export {
  SessionLifecycleError,
  SessionLifecycleLockError,
  SessionLifecycleCorruptError,
  SessionLifecycleBacklogError,
  SessionLifecycleQueueCapacityError,
  SessionLifecycleQueueStalledError,
  SessionLifecycleReentrancyError,
} from "./session/lifecycleErrors"
import {
  getMaxStoredSessionsLimit,
  getSessionStoreDir,
  pruneSupersededProfileCopies,
  listSupersededProfileConversations,
  listExpiredConversations,
  pruneExpiredConversations,
  type ConversationRetentionOptions,
  type ProfileCopyPruneOptions,
} from "./sessionStore"
import { CrossProcessTurnCoordinator, type CrossProcessTurnLease } from "./session/crossProcessTurnCoordinator"
import {
  fileDigest,
  getStoreLockWaitMs,
  openStoreDatabase,
  retireImportedFile,
  STORE_DATABASE_NAME,
  type StoreDatabase,
  type WriteOp,
} from "./session/storeDatabase"
import {
  directoryRenameWasBlocked,
  syncDirectoryDurably,
} from "./session/durableFileSystem"
import {
  createRecoveryClaimOwner,
  getRecoveryClaimPath,
  getRecoveryClaimTombstonePath,
  parseRecoveryClaimOwnerJson,
  recoveryClaimIsAbandoned,
  type RecoveryClaimOwner,
} from "./session/recoveryClaim"
import {
  abandonedBySelf,
  dropLockToken,
  holdLockToken,
  lockRegistryId,
  retryAbandonedLockRelease,
} from "./session/liveLockTokens"
import {
  captureProcessIncarnation,
  deadDarwinProcessIncarnations,
  parseProcessIncarnation,
  predatesBoot,
  processIncarnationIsDead,
  processIncarnationPredatesBoot,
  processIncarnationProbeBudgetMs,
  type ProcessIncarnation,
} from "./session/processIncarnation"

const SIDECAR_VERSION = 2
const SIDECAR_NAME = "session-gc.json"
const DEFAULT_MAX_PENDING = 256
const DEFAULT_MAX_TOMBSTONES = 256
const DEFAULT_MAX_DELETES = 16
const DEFAULT_LOCK_WAIT_MS = 2_000
const DEFAULT_LOCK_RETRY_MS = 25
const DEFAULT_LOCK_STALE_MS = 60_000
const DEFAULT_PREPARED_GRACE_MS = 5 * 60_000
const DEFAULT_DELETING_LEASE_MS = 60_000
const DEFAULT_RETIRED_GRACE_MS = 11 * 60_000
// Deliberately its own knob, not the prepared grace: a deployment may size the
// grace small to expire prepared forks fast, which must not expire leases a
// live request still holds.
const DEFAULT_UNARMED_LEASE_TTL_MS = 11 * 60_000
const DEFAULT_RETRY_BASE_MS = 5_000
const DEFAULT_RETRY_MAX_MS = 60 * 60_000
const DEFAULT_DELETE_TIMEOUT_MS = 30_000
const DELETION_BATCH_SIZE = 8
// How long a deletion child waits for its gate beyond its own budget. The
// parent opens the gate only after its executor handshake commits, and that
// handshake queues in the lifecycle FIFO, whose holder may stall for two 60s
// windows before waiters are rejected. The parent kills the child on every
// failure path, so the wait cannot outlive a failed handshake.
const DELETION_GATE_ADMISSION_MS = 150_000
// "Nothing to delete" travels as an exit code because child output is clipped,
// and a Node crash report can bury the verdict. 75 is the gate timeout.
const SESSION_GC_NOT_FOUND_EXIT_CODE = 69

export interface TranscriptLocator {
  sessionId: string
  /** The absolute CLAUDE_CONFIG_DIR which owns this transcript. */
  configDir: string
  /** SDK project directory, passed as deleteSession(..., { dir }). */
  projectDir?: string
  /** Opaque physical-ownership fence. Omitted only on legacy store locators. */
  lifecycleGeneration?: string
}

export type TranscriptResourceState = "prepared" | "live" | "retired" | "deleting" | "deleted"

interface ActiveTranscriptLeaseRecord {
  token: string
  owner: ProcessIncarnation
  /** Absent on SDK writer leases, including all legacy records. */
  purpose?: "publication"
  executor?: ProcessIncarnation
  executorRecoverable?: boolean
  createdAt: number
}

interface TranscriptResource {
  key: string
  generation: string
  locator: TranscriptLocator
  state: TranscriptResourceState
  createdAt: number
  updatedAt: number
  attempts: number
  nextAttemptAt?: number
  lastError?: string
  deletionToken?: string
  deletionOwner?: ProcessIncarnation
  deletionExecutor?: ProcessIncarnation
  deletionProcessGroupId?: number
  activeLeases?: Record<string, ActiveTranscriptLeaseRecord>
}

type LegacyTranscriptResource = Omit<TranscriptResource, "generation">

interface SessionGcSidecar {
  version: typeof SIDECAR_VERSION
  meta: { fenceSlots: Record<string, number> }
  resources: Record<string, TranscriptResource>
}

export type SessionDeleter = (locator: TranscriptLocator) => Promise<void>

export interface SessionLifecycleOptions {
  /** Cancel queued/external-lock admission only, never a running durable transaction. */
  admissionSignal?: AbortSignal
  /** Test seam. Production callers should use getSessionStoreDir(). */
  storeDir?: string
  deleter?: SessionDeleter
  now?: () => number
  /** Maximum non-live ownership backlog (prepared/retired/deleting). */
  maxPending?: number
  /** Hard ceiling across every non-deleted owned transcript. */
  maxOwned?: number
  maxTombstones?: number
  maxDeletesPerRun?: number
  /** Lower the remaining attempt allowance cooperatively, never replenish it.
   * Checked before claims and after settlement; an active deletion completes
   * and counts toward a lowered allowance before another claim can start. */
  maxRemainingDeletes?: () => number
  lockWaitMs?: number
  /** Told, once the lock is held, how long this operation waited for it: the in-process queue plus the lock file. */
  onLockWait?: (waitedMs: number) => void
  /** Clock for onLockWait (test seam); defaults to performance.now. */
  monotonicNow?: () => number
  lockRetryMs?: number
  lockStaleMs?: number
  preparedGraceMs?: number
  deletingLeaseMs?: number
  /** Quarantine after retirement so old readers and rolling upgrades can drain. */
  retiredGraceMs?: number
  /** Lifetime of an unarmed lease; sized by the caller's turn watchdog. */
  unarmedLeaseTtlMs?: number
  retryBaseMs?: number
  retryMaxMs?: number
  deletionTimeoutMs?: number
  /** Refresh durable mapping pins before each destructive claim. */
  pinProvider?: () => readonly TranscriptLocator[]
  /** Stop claiming new deletions after this long. A claimed deletion keeps its whole budget. */
  runTimeoutMs?: number
  /** Checked before each claim: true stops the run after the batch already claimed. */
  shouldStop?: () => boolean
  /** Called after every sweep with the transcript backlog it left behind. */
  onBacklog?: (backlog: GcBacklog) => void
  /** Upstream's SQLite bookkeeping batch size; this build never runs that backend. */
  deletionBatchSize?: number
  /** Test seam. Overrides the resolved @anthropic-ai/claude-agent-sdk module the
   * deletion child imports, so the fenced-delete path can run against a stub. */
  sdkModuleUrl?: string
}

export interface BatchDeletionItem {
  key: string
  locator: TranscriptLocator
  deletionToken: string
}

export interface BatchDeletionVerdict {
  key: string
  status: "deleted" | "not_found" | "failed"
  error?: string
}

export interface BatchDeletionResult {
  verdicts: Map<string, BatchDeletionVerdict>
  failure?: unknown
}

export interface ActiveTranscriptLease {
  token: string
  resourceKeys: string[]
}

export interface ReconcileResult {
  preparedRetired: number
  liveRetired: number
  resourcesPinned: number
  deletingRecovered: number
}

export interface GcResult {
  deleted: number
  notFound: number
  failed: number
  deferred: number
}

/** The transcript backlog as a sweep left it. */
export interface GcBacklog {
  /** Prepared, retired and deleting transcripts. */
  pending: number
  maxPending: number
  /** Unpinned, unleased live transcripts: superseded, waiting for a pending slot. */
  awaitingRetirement: number
  /** Retired transcripts a sweep could claim right now. */
  dueForDeletion: number
  /** Retirement is held back by a full pending budget. */
  saturated: boolean
}

/** Stable ownership key. The separator prevents ambiguous concatenation. */
export function getTranscriptResourceKey(locator: TranscriptLocator): string {
  validateLocator(locator)
  return createHash("sha256")
    .update(locator.configDir)
    .update("\0")
    .update(locator.sessionId)
    .digest("hex")
}

function physicalLocator(locator: TranscriptLocator): TranscriptLocator {
  const { lifecycleGeneration: _generation, ...physical } = locator
  return physical
}

function exactLocator(resource: TranscriptResource): TranscriptLocator {
  return { ...resource.locator, lifecycleGeneration: resource.generation }
}

function assertExactLifecycleGeneration(resource: TranscriptResource, locator: TranscriptLocator): void {
  if (locator.lifecycleGeneration !== resource.generation) {
    throw new SessionLifecycleError(`stale or missing lifecycle generation for transcript ${resource.key}`)
  }
}

/** Persist a cross-process writer lease before an SDK child can touch transcripts. */
export async function acquireActiveTranscriptLease(
  locators: readonly TranscriptLocator[],
  options: SessionLifecycleOptions = {},
): Promise<ActiveTranscriptLease> {
  const normalized = [...new Map(
    locators.map(canonicalizeTranscriptLocator).map((locator) => [getTranscriptResourceKey(locator), locator]),
  ).entries()]
  if (normalized.length === 0) throw new TypeError("active transcript lease requires at least one locator")
  const owner = captureProcessIncarnation()
  if (!owner) throw new SessionLifecycleError("cannot capture active transcript owner incarnation")
  const token = randomUUID()
  await withSidecarLock(options, async (paths) => {
    const sidecar = await readSidecar(paths)
    const unarmedLeaseTtlMs = nonNegativeOption(options.unarmedLeaseTtlMs, DEFAULT_UNARMED_LEASE_TTL_MS, "unarmedLeaseTtlMs")
    for (const [key, locator] of normalized) {
      const resource = sidecar.resources[key]
      if (!resource) throw new SessionLifecycleError(`cannot lease unjournaled transcript ${key}`)
      assertSameLocator(resource.locator, locator)
      assertExactLifecycleGeneration(resource, locator)
      pruneDeadActiveLeases(resource, nowMs(options), unarmedLeaseTtlMs)
      if (Object.values(resource.activeLeases ?? {}).some(lease => lease.purpose !== "publication")) {
        throw new SessionLifecycleError(`transcript ${key} already has an active SDK writer`)
      }
      if (resource.state === "deleting" || resource.state === "deleted") {
        throw new SessionLifecycleError(`cannot lease transcript ${key} from state ${resource.state}`)
      }
      resource.activeLeases ??= {}
      resource.activeLeases[token] = { token, owner, createdAt: nowMs(options) }
    }
    await writeSidecar(paths, sidecar)
  })
  return { token, resourceKeys: normalized.map(([key]) => key) }
}

/** Arm a writer lease with the exact gated shell/CLI process incarnation. */
export async function attachActiveTranscriptExecutor(
  lease: ActiveTranscriptLease,
  executor: ProcessIncarnation,
  options: SessionLifecycleOptions = {},
  executorRecoverable = true,
): Promise<void> {
  const parsedExecutor = parseProcessIncarnation(executor)
  if (!parsedExecutor) throw new TypeError("invalid active transcript executor incarnation")
  await withSidecarLock(options, async (paths) => {
    const sidecar = await readSidecar(paths)
    for (const key of lease.resourceKeys) {
      const record = sidecar.resources[key]?.activeLeases?.[lease.token]
      if (!record) throw new SessionLifecycleError(`active transcript lease ${lease.token} was lost`)
      if (record.purpose === "publication") throw new SessionLifecycleError("cannot arm a publication lease")
      record.executor = parsedExecutor
      record.executorRecoverable = executorRecoverable
    }
    await writeSidecar(paths, sidecar)
  })
}

/** Release only this exact writer lease after its child has been joined. */
export async function releaseActiveTranscriptLease(
  lease: ActiveTranscriptLease,
  options: SessionLifecycleOptions = {},
): Promise<void> {
  await withSidecarLock(options, async (paths) => {
    const sidecar = await readSidecar(paths)
    let changed = false
    for (const key of lease.resourceKeys) {
      const resource = sidecar.resources[key]
      if (!resource?.activeLeases?.[lease.token]) continue
      delete resource.activeLeases[lease.token]
      if (Object.keys(resource.activeLeases).length === 0) delete resource.activeLeases
      changed = true
    }
    if (changed) await writeSidecar(paths, sidecar)
  })
}

/** Joined writers' leases whose release met a busy lock, by store directory. */
const deferredLeaseReleases = new Map<string, Map<string, ActiveTranscriptLease>>()

/**
 * Release the lease of a writer that has already been joined.
 *
 * Once the writer has exited, only the bookkeeping is late, so a busy lock must
 * not fail the finished turn. Throwing also stranded the lease: an armed win32
 * lease outlives its owner until the host reboots, so its transcript could not
 * be leased or collected and it held a retirement-backlog slot all that time.
 * The next GC sweep, including the one at shutdown, retries the release.
 */
export async function releaseJoinedTranscriptLease(
  lease: ActiveTranscriptLease,
  options: SessionLifecycleOptions = {},
): Promise<void> {
  try {
    await releaseActiveTranscriptLease(lease, options)
  } catch (error) {
    if (!(error instanceof SessionLifecycleLockError)) throw error
    const storeDir = getStoreDir(options)
    let pending = deferredLeaseReleases.get(storeDir)
    if (!pending) deferredLeaseReleases.set(storeDir, pending = new Map())
    pending.set(lease.token, lease)
  }
}

async function retryDeferredLeaseReleases(options: SessionLifecycleOptions): Promise<void> {
  const pending = deferredLeaseReleases.get(getStoreDir(options))
  if (!pending) return
  for (const lease of pending.values()) {
    await releaseActiveTranscriptLease(lease, options)
    pending.delete(lease.token)
  }
}

/** Persist ownership before the SDK process which can create the transcript starts. */
export async function prepareFork(
  locator: TranscriptLocator,
  options: SessionLifecycleOptions = {},
): Promise<TranscriptLocator> {
  return prepareForkIntent(locator, options)
}

/**
 * Keep a new request's target alive through SDK shutdown and mapping publication.
 * This is separate from the exclusive physical-writer lease. Storing it as an
 * unarmed active lease also makes older collectors retain it until owner death.
 */
export async function prepareForkForPublication(
  locator: TranscriptLocator,
  options: SessionLifecycleOptions = {},
): Promise<TranscriptLocator> {
  const owner = captureProcessIncarnation()
  if (!owner) throw new SessionLifecycleError("cannot capture publication owner incarnation")
  return prepareForkIntent(locator, options, owner)
}

async function prepareForkIntent(
  locator: TranscriptLocator,
  options: SessionLifecycleOptions,
  publicationOwner?: ProcessIncarnation,
): Promise<TranscriptLocator> {
  const normalized = canonicalizeTranscriptLocator(locator)
  const key = getTranscriptResourceKey(normalized)
  return withSidecarLock(options, async (paths) => {
    const sidecar = await readSidecar(paths)
    const existing = sidecar.resources[key]
    if (existing) {
      if (publicationOwner) throw new SessionLifecycleError(`publication target ${key} already exists`)
      assertSameLocator(existing.locator, normalized)
      assertExactLifecycleGeneration(existing, normalized)
      if (existing.state === "deleted") {
        throw new SessionLifecycleError(`transcript resource ${key} is already deleted`)
      }
      Object.assign(locator, exactLocator(existing))
      return exactLocator(existing)
    }
    const now = nowMs(options)
    deferRetirementForAdmission(sidecar, options, now)
    assertResourceCapacity(sidecar, options, "prepared")
    const resource: TranscriptResource = {
      key,
      generation: allocateLifecycleGeneration(sidecar, key),
      locator: physicalLocator(normalized),
      state: "prepared",
      createdAt: now,
      updatedAt: now,
      attempts: 0,
    }
    if (publicationOwner) {
      const token = randomUUID()
      resource.activeLeases = {
        [token]: { token, owner: publicationOwner, purpose: "publication", createdAt: now },
      }
    }
    sidecar.resources[key] = resource
    pruneTombstones(sidecar, options)
    await writeSidecar(paths, sidecar)
    Object.assign(locator, exactLocator(resource))
    return exactLocator(resource)
  })
}

/** Ensure a legacy/direct-resume locator is journaled without promoting a prepared target. */
export async function ensureTranscriptJournaled(
  locator: TranscriptLocator,
  options: SessionLifecycleOptions = {},
): Promise<TranscriptLocator> {
  const normalized = canonicalizeTranscriptLocator(locator)
  const key = getTranscriptResourceKey(normalized)
  return withSidecarLock(options, async (paths) => {
    const sidecar = await readSidecar(paths)
    const existing = sidecar.resources[key]
    if (existing) {
      assertSameLocator(existing.locator, normalized)
      if (normalized.lifecycleGeneration !== undefined) assertExactLifecycleGeneration(existing, normalized)
      if (existing.state === "deleting" || existing.state === "deleted") {
        throw new SessionLifecycleError(`cannot journal transcript ${key} from state ${existing.state}`)
      }
      Object.assign(locator, exactLocator(existing))
      return exactLocator(existing)
    }
    if (normalized.lifecycleGeneration !== undefined) {
      throw new SessionLifecycleError(`stale lifecycle generation for missing transcript ${key}`)
    }
    assertResourceCapacity(sidecar, options, "live")
    const now = nowMs(options)
    const resource: TranscriptResource = {
      key,
      generation: allocateLifecycleGeneration(sidecar, key),
      locator: physicalLocator(normalized),
      state: "live",
      createdAt: now,
      updatedAt: now,
      attempts: 0,
    }
    sidecar.resources[key] = resource
    pruneTombstones(sidecar, options)
    await writeSidecar(paths, sidecar)
    Object.assign(locator, exactLocator(resource))
    return exactLocator(resource)
  })
}

/** Register an existing SDK transcript as Meridian-owned without a fork intent. */
export async function registerLiveTranscript(
  locator: TranscriptLocator,
  options: SessionLifecycleOptions = {},
): Promise<TranscriptLocator> {
  const normalized = canonicalizeTranscriptLocator(locator)
  const key = getTranscriptResourceKey(normalized)
  return withSidecarLock(options, async (paths) => {
    const sidecar = await readSidecar(paths)
    let resource = sidecar.resources[key]
    if (!resource) {
      if (normalized.lifecycleGeneration !== undefined) {
        throw new SessionLifecycleError(`stale lifecycle generation for missing transcript ${key}`)
      }
      assertResourceCapacity(sidecar, options, "live")
      const now = nowMs(options)
      resource = {
        key,
        generation: allocateLifecycleGeneration(sidecar, key),
        locator: physicalLocator(normalized),
        state: "live",
        createdAt: now,
        updatedAt: now,
        attempts: 0,
      }
      sidecar.resources[key] = resource
      pruneTombstones(sidecar, options)
      await writeSidecar(paths, sidecar)
      Object.assign(locator, exactLocator(resource))
      return exactLocator(resource)
    }
    assertSameLocator(resource.locator, normalized)
    if (normalized.lifecycleGeneration !== undefined) assertExactLifecycleGeneration(resource, normalized)
    if (resource.state === "live") {
      Object.assign(locator, exactLocator(resource))
      return exactLocator(resource)
    }
    if (resource.state === "deleting" || resource.state === "deleted") {
      throw new SessionLifecycleError(`cannot register transcript ${key} from state ${resource.state}`)
    }
    resource.state = "live"
    resource.updatedAt = nowMs(options)
    delete resource.nextAttemptAt
    delete resource.lastError
    await writeSidecar(paths, sidecar)
    Object.assign(locator, exactLocator(resource))
    return exactLocator(resource)
  })
}

/** Mark a successfully spawned, Meridian-owned fork as live. */
export async function commitFork(
  locator: TranscriptLocator,
  options: SessionLifecycleOptions = {},
): Promise<void> {
  const normalized = canonicalizeTranscriptLocator(locator)
  const key = getTranscriptResourceKey(normalized)
  await withSidecarLock(options, async (paths) => {
    const sidecar = await readSidecar(paths)
    const resource = sidecar.resources[key]
    if (!resource) {
      throw new SessionLifecycleError(`fork ${key} was not prepared`)
    }
    assertSameLocator(resource.locator, normalized)
    assertExactLifecycleGeneration(resource, normalized)
    if (resource.state === "live") return
    if (resource.state !== "prepared") {
      throw new SessionLifecycleError(`cannot commit fork ${key} from state ${resource.state}`)
    }
    resource.state = "live"
    resource.updatedAt = nowMs(options)
    delete resource.nextAttemptAt
    delete resource.lastError
    await writeSidecar(paths, sidecar)
  })
}

/**
 * Fence durable mapping publication against GC's final claim transaction.
 * The callback must perform the session-store CAS; the lifecycle lock is held
 * until it settles.
 * A normal publisher must refer to an already journaled resource. This makes
 * tombstone pruning safe: a delayed old publisher cannot recreate a locator
 * that GC already deleted.
 */
export async function publishPinnedTranscript<T extends boolean | string>(
  locator: TranscriptLocator,
  publish: () => T | Promise<T>,
  options: SessionLifecycleOptions = {},
): Promise<T> {
  return updatePinnedTranscript(locator, publish, options, false)
}

/**
 * Atomically attach a legacy mapping whose source predates lifecycle metadata.
 * Missing-resource creation is allowed only inside the same lifecycle critical
 * section as the exact session-store CAS, so there is no stale publish gap.
 */
export async function attachPinnedTranscript<T extends boolean | string>(
  locator: TranscriptLocator,
  publish: () => T | Promise<T>,
  options: SessionLifecycleOptions = {},
): Promise<T> {
  return updatePinnedTranscript(locator, publish, options, true)
}

async function updatePinnedTranscript<T extends boolean | string>(
  locator: TranscriptLocator,
  publish: () => T | Promise<T>,
  options: SessionLifecycleOptions,
  allowMissing: boolean,
): Promise<T> {
  const normalized = canonicalizeTranscriptLocator(locator)
  const key = getTranscriptResourceKey(normalized)
  const originalGeneration = locator.lifecycleGeneration
  return withSidecarLock(options, async (paths) => {
    const sidecar = await readSidecar(paths)
    const beforeMutation = structuredClone(sidecar)
    let resource = sidecar.resources[key]
    let changed = false
    const now = nowMs(options)
    if (!resource) {
      if (!allowMissing) {
        throw new SessionLifecycleError(`cannot publish unjournaled transcript ${key}`)
      }
      assertResourceCapacity(sidecar, options, "live")
      resource = sidecar.resources[key] = {
        key,
        generation: allocateLifecycleGeneration(sidecar, key),
        locator: physicalLocator(normalized),
        state: "live",
        createdAt: now,
        updatedAt: now,
        attempts: 0,
      }
      changed = true
    } else {
      assertSameLocator(resource.locator, normalized)
      if (!allowMissing || normalized.lifecycleGeneration !== undefined) {
        assertExactLifecycleGeneration(resource, normalized)
      }
      if (resource.state === "deleting" || resource.state === "deleted") {
        throw new SessionLifecycleError(`cannot publish transcript ${key} from state ${resource.state}`)
      }
      if (resource.state !== "live") {
        resource.state = "live"
        resource.updatedAt = now
        delete resource.nextAttemptAt
        delete resource.lastError
        changed = true
      }
    }
    // Release publication ownership in the same locked transaction as the
    // mapping CAS. A failed CAS restores the complete lease record.
    if (releasePublicationLease(resource)) changed = true
    if (changed) {
      pruneTombstones(sidecar, options)
      await writeSidecar(paths, sidecar)
    }
    // Keep the lifecycle lock held across the session-store CAS.
    locator.lifecycleGeneration = resource.generation
    try {
      const result = await publish()
      if (result === false) {
        if (changed) await writeSidecar(paths, beforeMutation)
        if (originalGeneration === undefined) delete locator.lifecycleGeneration
        else locator.lifecycleGeneration = originalGeneration
      }
      return result
    } catch (error) {
      if (changed) await writeSidecar(paths, beforeMutation)
      if (originalGeneration === undefined) delete locator.lifecycleGeneration
      else locator.lifecycleGeneration = originalGeneration
      throw error
    }
  })
}

/** Retire an intent when spawn fails. It remains tracked until SDK deletion succeeds. */
export async function abandonFork(
  locator: TranscriptLocator,
  options: SessionLifecycleOptions = {},
): Promise<void> {
  const normalized = canonicalizeTranscriptLocator(locator)
  const key = getTranscriptResourceKey(normalized)
  await withSidecarLock(options, async (paths) => {
    const sidecar = await readSidecar(paths)
    const resource = sidecar.resources[key]
    if (!resource) {
      throw new SessionLifecycleError(`fork ${key} was not prepared`)
    }
    assertSameLocator(resource.locator, normalized)
    assertExactLifecycleGeneration(resource, normalized)
    const releasedPublication = releasePublicationLease(resource)
    if (resource.state === "prepared" || resource.state === "live") {
      if (resource.state === "live") assertPendingCapacity(sidecar, options)
      resource.state = "retired"
      resource.updatedAt = nowMs(options)
      resource.nextAttemptAt = resource.updatedAt + retiredGraceMs(options)
      await writeSidecar(paths, sidecar)
    } else if (releasedPublication) {
      await writeSidecar(paths, sidecar)
    }
  })
}

/**
 * Reconcile durable ownership with caller-provided current and previous pins.
 * Pins are the retention authority. Callers should pass both generations.
 */
export async function reconcile(
  pins: readonly TranscriptLocator[],
  options: SessionLifecycleOptions = {},
): Promise<ReconcileResult> {
  // Validate caller pins before waiting for the lock. The authoritative pin
  // provider is refreshed again while the lifecycle lock is held.
  indexPins(pins)
  return withSidecarLock(options, paths => reconcileUnderLock(pins, options, paths))
}

async function reconcileUnderLock(
  pins: readonly TranscriptLocator[],
  options: SessionLifecycleOptions,
  paths: SidecarPaths,
): Promise<ReconcileResult> {
    const effectivePins = indexPins(options.pinProvider?.() ?? pins)
    const sidecar = await readSidecar(paths)
    const pinKeys = new Set(Object.values(sidecar.resources)
      .filter((resource) => resourceIsPinned(resource, effectivePins))
      .map((resource) => resource.key))
    const result: ReconcileResult = {
      preparedRetired: 0,
      liveRetired: 0,
      resourcesPinned: 0,
      deletingRecovered: 0,
    }
    const now = nowMs(options)
    const preparedCutoff = now - nonNegativeOption(options.preparedGraceMs, DEFAULT_PREPARED_GRACE_MS, "preparedGraceMs")
    let changed = false
    const unarmedLeaseTtlMs = nonNegativeOption(options.unarmedLeaseTtlMs, DEFAULT_UNARMED_LEASE_TTL_MS, "unarmedLeaseTtlMs")
    if (pruneDeadResourceLeases(Object.values(sidecar.resources), now, unarmedLeaseTtlMs)) changed = true
    let pending = pendingResourceCount(sidecar)
    const retirementLimit = passiveRetirementLimit(
      option(options.maxPending, DEFAULT_MAX_PENDING, "maxPending"),
    )

    // A deletion claim is recoverable only after the exact persisted executor
    // is provably dead. Before the executor handshake, authoritative death of
    // the claiming proxy is enough because the gated child cannot start the
    // physical SDK deletion without that handshake.
    for (const resource of Object.values(sidecar.resources)) {
      if (resource.state !== "deleting") continue
      // The incarnation probe (pid + OS start id) is immune to pid reuse. On
      // POSIX the group probe additionally waits out surviving descendants.
      // win32 has no process groups and recycles pids aggressively: probing
      // the stored pid there could misread an unrelated process as a live
      // deleter forever, permanently blocking recovery of this claim, and a
      // single-pid probe observes no descendants anyway — executor death is
      // the entire win32 signal (the un-detached deletion child spawns none;
      // see deleteWithSdkChild).
      const executorDead = resource.deletionExecutor
        && resource.deletionProcessGroupId !== undefined
        ? processIncarnationIsDead(resource.deletionExecutor)
          && (process.platform === "win32"
            || processGroupIsEmpty(resource.deletionProcessGroupId))
        : false
      const ownerDiedBeforeHandshake = !resource.deletionExecutor
        && resource.deletionOwner !== undefined
        && processIncarnationIsDead(resource.deletionOwner)
      if (!executorDead && !ownerDiedBeforeHandshake) continue
      resource.state = "retired"
      resource.updatedAt = now
      resource.nextAttemptAt = now
      delete resource.deletionToken
      delete resource.deletionOwner
      delete resource.deletionExecutor
      delete resource.deletionProcessGroupId
      result.deletingRecovered++
      changed = true
    }

    // Rescue durable pins first. This releases pending capacity before any
    // unpinned live resource tries to enter the bounded retirement backlog.
    for (const resource of Object.values(sidecar.resources)) {
      if (!pinKeys.has(resource.key)) continue
      result.resourcesPinned++
      if (resource.state === "deleted") {
        throw new SessionLifecycleError(`pinned transcript ${resource.key} was already deleted`)
      }
      if (resource.state === "prepared" || resource.state === "retired") {
        resource.state = "live"
        resource.updatedAt = now
        delete resource.nextAttemptAt
        delete resource.lastError
        pending--
        changed = true
      }
      // A deleting resource may have an in-flight child. It cannot be rescued safely.
    }

    for (const resource of Object.values(sidecar.resources)) {
      if (pinKeys.has(resource.key) || hasActiveTranscriptLease(resource)) continue
      if (resource.state === "prepared" && resource.updatedAt <= preparedCutoff) {
        // prepared and retired both consume one pending slot.
        resource.state = "retired"
        resource.updatedAt = now
        resource.nextAttemptAt = now + retiredGraceMs(options)
        result.preparedRetired++
        changed = true
      } else if (resource.state === "live" && pending < retirementLimit) {
        resource.state = "retired"
        resource.updatedAt = now
        resource.nextAttemptAt = now + retiredGraceMs(options)
        result.liveRetired++
        pending++
        changed = true
      }
    }

    if (changed) await writeSidecar(paths, sidecar)
    return result
}

/**
 * Remove superseded cross-profile mappings no faster than the transcript
 * backlog can absorb them. Fresh-request admission draws on the same pending
 * budget and, when it is full, returns the newest retired transcripts to live
 * (deferRetirementForAdmission) - which would undo this prune's retirements
 * one request at a time. The transcripts unpinned here are therefore capped to
 * keep at least half of the budget free: a large first prune drains over
 * successive sweeps, as retired transcripts are deleted, instead of filling
 * the backlog at once.
 * Reconciliation reserves retirement capacity before releasing the same lock.
 * An authoritative pin provider is required. Returns mappings removed.
 */
export async function releaseSupersededProfileCopies(
  copies: Omit<ProfileCopyPruneOptions, "maxUnpinnedTranscripts">,
  options: SessionLifecycleOptions = {},
  turnCoordinator = new CrossProcessTurnCoordinator(join(options.storeDir ?? getSessionStoreDir(), "turn-locks")),
): Promise<number> {
  return releaseFencedMappings("profile-copy pruning", copies, listSupersededProfileConversations,
    pruneSupersededProfileCopies, options, turnCoordinator)
}

/**
 * Remove the mappings conversation retention selects (idle age, each config
 * root's size cap), paced and fenced exactly as releaseSupersededProfileCopies.
 * Returns mappings removed.
 */
export async function releaseExpiredConversations(
  retention: Omit<ConversationRetentionOptions, "maxUnpinnedTranscripts">,
  options: SessionLifecycleOptions = {},
  turnCoordinator = new CrossProcessTurnCoordinator(join(options.storeDir ?? getSessionStoreDir(), "turn-locks")),
): Promise<number> {
  return releaseFencedMappings("conversation retention", retention, listExpiredConversations,
    pruneExpiredConversations, options, turnCoordinator)
}

async function releaseFencedMappings<B extends { isConversationActive: (conversationId: string) => boolean }>(
  purpose: string,
  base: B,
  listConversations: (selection: B & { maxUnpinnedTranscripts: number }) => string[],
  prune: (selection: B & { maxUnpinnedTranscripts: number }) => Promise<number>,
  options: SessionLifecycleOptions,
  turnCoordinator: CrossProcessTurnCoordinator,
): Promise<number> {
  const maxPending = option(options.maxPending, DEFAULT_MAX_PENDING, "maxPending")
  if (!options.pinProvider) throw new SessionLifecycleError(`${purpose} requires an authoritative pin provider`)
  return withSidecarLock(options, async paths => {
    // Recover unrecorded retirements from an earlier failed publication before
    // granting more capacity; a pin-provider/write failure must precede pruning.
    await reconcileUnderLock([], options, paths)
    const sidecar = await readSidecar(paths)
    const budget = Math.floor(maxPending / 2) - pendingResourceCount(sidecar)
    if (budget <= 0) return 0
    const selection = { ...base, maxUnpinnedTranscripts: budget }
    const conversations = listConversations(selection).slice(0, 64)
    const leases: CrossProcessTurnLease[] = []
    const fenced = new Set<string>()
    try {
      // Never wait while holding the sidecar lock: a request holding a turn
      // may itself need lifecycle metadata. Busy conversations wait for a later sweep.
      for (const conversation of conversations) {
        const lease = await turnCoordinator.tryAcquireIdle(`session:${conversation}`)
        if (!lease) continue
        leases.push(lease)
        fenced.add(conversation)
      }
      const removed = await prune({ ...selection,
        isConversationActive: id => !fenced.has(id) || base.isConversationActive(id),
      })
      if (removed) await reconcileUnderLock([], options, paths)
      return removed
    } finally {
      const releases = await Promise.allSettled(leases.map(lease => lease.release()))
      const failed = releases.find(result => result.status === "rejected")
      if (failed?.status === "rejected") throw failed.reason
    }
  })
}

/**
 * Delete a bounded batch of unpinned retired transcripts through the supported
 * SDK API, after retrying deferred lease releases that would otherwise fence them.
 *
 * Claims are taken in batches of DELETION_BATCH_SIZE: one transaction claims a
 * batch, each config root uses one SDK child, and one transaction records their
 * verdicts. The run deadline only stops the next claim. A deletion already
 * claimed gets its whole budget, because truncating it to the run's remainder
 * doomed the last claim of nearly every sweep on a loaded host: its child gave
 * up waiting for a gate the parent's queued handshake had not opened yet.
 */
export async function runGc(
  pins: readonly TranscriptLocator[],
  options: SessionLifecycleOptions = {},
): Promise<GcResult> {
  await retryDeferredLeaseReleases(options)
  await reconcile(pins, options)
  let currentPins = indexPins(pins)
  let limit = option(options.maxDeletesPerRun, DEFAULT_MAX_DELETES, "maxDeletesPerRun")
  const deletionTimeout = option(options.deletionTimeoutMs, DEFAULT_DELETE_TIMEOUT_MS, "deletionTimeoutMs")
  // Lower the attempt allowance cooperatively, never replenish it: deletions
  // already counted stay counted, and `maxRemainingDeletes` caps what may be
  // claimed from `counted` on (see SessionLifecycleOptions).
  const lowerLimit = (counted: number): void => {
    limit = Math.min(limit, counted + nonNegativeOption(
      options.maxRemainingDeletes?.(), limit - counted, "maxRemainingDeletes",
    ))
  }
  const result: GcResult = { deleted: 0, notFound: 0, failed: 0, deferred: 0 }
  const runTimeoutMs = option(options.runTimeoutMs, DEFAULT_DELETE_TIMEOUT_MS, "runTimeoutMs")
  const deadline = Date.now() + runTimeoutMs
  let claimed = 0
  let deletionStillRunning = false

  while (!deletionStillRunning && !options.shouldStop?.()) {
    lowerLimit(claimed)
    if (claimed >= limit || Date.now() >= deadline) break
    const refreshedPins = options.pinProvider?.()
    if (refreshedPins) {
      currentPins = indexPins(refreshedPins)
    }
    const batch = await claimDeletions(currentPins, Math.min(DELETION_BATCH_SIZE, limit - claimed), options)
    if (batch.length === 0) break
    const countedBefore = claimed
    claimed += batch.length

    // Shutdown may begin while the batch runs: each settled deletion re-reads
    // the allowance, and the whole batch counts toward the lowered one.
    const groups = new Map<string, TranscriptResource[]>()
    for (const candidate of batch) {
      const key = options.deleter ? candidate.key : candidate.locator.configDir
      const group = groups.get(key)
      if (group) group.push(candidate)
      else groups.set(key, [candidate])
    }
    const outcomes = (await Promise.all([...groups.values()].map(async ([first, ...rest]) => {
      if (!first) return []
      const verdicts = rest.length
        ? await deleteClaimedBatch([first, ...rest], deletionTimeout, options)
        : [{ candidate: first, outcome: await deleteClaimed(first, deletionTimeout, options) }]
      lowerLimit(countedBefore)
      return verdicts
    }))).flat()
    const verdicts: DeletionVerdict[] = []
    for (const { candidate, outcome } of outcomes) {
      if (outcome === "still-running") {
        // The SDK has no deletion fencing token. Keep the resource permanently
        // deleting until an operator proves the old deleter is gone; retrying
        // could let an old physical delete race a newly pinned generation.
        result.deferred++
        deletionStillRunning = true
        continue
      }
      verdicts.push({ candidate, outcome })
    }
    try {
      await finishDeletions(verdicts, options)
    } finally {
      await removeDeletedSessionPictures(verdicts)
    }
    for (const { outcome } of verdicts) {
      if (outcome === "deleted") result.deleted++
      else if (outcome === "not-found") result.notFound++
      else result.failed++
    }
    // Shutdown may also begin during the batch's settlement.
    lowerLimit(countedBefore)
  }

  const backlog = await readBacklog(currentPins, options)
  result.deferred += backlog.deferred
  options.onBacklog?.(backlog.report)
  return result
}

type DeletionOutcome = "deleted" | "not-found" | "still-running" | { failure: unknown }

/**
 * The picture copies of each session whose transcript is gone go with it:
 * what a crash left behind before the removal after its answer ran
 * (`pictureCopies.ts`). The children of this process run in its own temp
 * folder. A failure is only logged; the transcript is deleted either way.
 */
async function removeDeletedSessionPictures(verdicts: readonly DeletionVerdict[]): Promise<void> {
  const root = claudeTempRoot(process.env)
  for (const { candidate, outcome } of verdicts) {
    if (typeof outcome !== "string") continue
    await removeSessionPictures(root, candidate.locator.projectDir, candidate.locator.sessionId).catch((error: unknown) => {
      console.error("[sessionLifecycle] picture copies of a deleted transcript could not be removed:", errorMessage(error))
    })
  }
}

interface DeletionVerdict {
  candidate: TranscriptResource
  outcome: Exclude<DeletionOutcome, "still-running">
}

async function deleteClaimed(
  candidate: TranscriptResource,
  timeoutMs: number,
  options: SessionLifecycleOptions,
): Promise<DeletionOutcome> {
  try {
    if (options.deleter) {
      await awaitCustomDeleter(options.deleter(candidate.locator), timeoutMs)
    } else {
      await deleteWithSdkChild(
        candidate.locator,
        candidate.deletionToken!,
        timeoutMs,
        (executor, processGroupId) => attachDeletionExecutor(
          [candidate],
          { executor, processGroupId },
          options,
        ).then((armed) => {
          if (!armed.length) throw new SessionLifecycleError(`deletion lease for ${candidate.key} was lost before executor handshake`)
        }),
        options,
      )
    }
    return "deleted"
  } catch (error) {
    if (error instanceof DeletionStillRunningError) return "still-running"
    if (isNotFoundError(error, candidate.locator.sessionId)) return "not-found"
    return { failure: error }
  }
}

async function claimDeletions(
  pins: PinIndex,
  count: number,
  options: SessionLifecycleOptions,
): Promise<TranscriptResource[]> {
  return withSidecarLock(options, async (paths) => {
    const sidecar = await readSidecar(paths)
    const refreshedPins = options.pinProvider?.()
    const finalPins = refreshedPins ? indexPins(refreshedPins) : pins
    const now = nowMs(options)
    const unarmedLeaseTtlMs = nonNegativeOption(options.unarmedLeaseTtlMs, DEFAULT_UNARMED_LEASE_TTL_MS, "unarmedLeaseTtlMs")
    const leasesChanged = pruneDeadResourceLeases(Object.values(sidecar.resources), now, unarmedLeaseTtlMs)
    const candidates = Object.values(sidecar.resources)
      .filter((resource) => resourceIsDue(resource, finalPins, now))
      .sort((left, right) => left.updatedAt - right.updatedAt || left.key.localeCompare(right.key))
      .slice(0, count)
    if (candidates.length === 0) {
      if (leasesChanged) await writeSidecar(paths, sidecar)
      return []
    }
    const deletionOwner = captureProcessIncarnation()
    if (!deletionOwner) throw new SessionLifecycleError("cannot capture deletion owner process incarnation")
    for (const candidate of candidates) {
      candidate.state = "deleting"
      candidate.updatedAt = now
      candidate.deletionToken = randomUUID()
      candidate.deletionOwner = deletionOwner
      delete candidate.deletionExecutor
      delete candidate.deletionProcessGroupId
    }
    // Every deletion starts after this commit. Durable, so a power loss cannot
    // bring back a mapping to a transcript already deleted: syncing it syncs
    // the retirement before it.
    await writeSidecar(paths, sidecar, true)
    return structuredClone(candidates)
  })
}

function resourceIsDue(resource: TranscriptResource, pins: PinIndex, now: number): boolean {
  return resource.state === "retired"
    && !resourceIsPinned(resource, pins)
    && !hasActiveTranscriptLease(resource)
    && (resource.nextAttemptAt ?? 0) <= now
}

async function attachDeletionExecutor(
  candidates: readonly TranscriptResource[],
  fence: { readonly executor: ProcessIncarnation; readonly processGroupId: number },
  options: SessionLifecycleOptions,
): Promise<TranscriptResource[]> {
  return withSidecarLock(options, async (paths) => {
    const sidecar = await readSidecar(paths)
    const armed: TranscriptResource[] = []
    for (const candidate of candidates) {
      const resource = sidecar.resources[candidate.key]
      if (resource?.state !== "deleting" || !candidate.deletionToken
        || resource.deletionToken !== candidate.deletionToken || resource.generation !== candidate.generation) continue
      resource.deletionExecutor = fence.executor
      resource.deletionProcessGroupId = fence.processGroupId
      resource.updatedAt = nowMs(options)
      armed.push(candidate)
    }
    if (armed.length) await writeSidecar(paths, sidecar)
    return armed
  })
}

/** Record a batch's verdicts in one transaction. A lost lease fails the sweep after the rest are recorded. */
async function finishDeletions(
  verdicts: readonly DeletionVerdict[],
  options: SessionLifecycleOptions,
): Promise<void> {
  if (verdicts.length === 0) return
  await withSidecarLock(options, async (paths) => {
    const sidecar = await readSidecar(paths)
    const now = nowMs(options)
    const lost: string[] = []
    for (const { candidate, outcome } of verdicts) {
      const resource = sidecar.resources[candidate.key]
      if (!resource || resource.state !== "deleting" || resource.deletionToken !== candidate.deletionToken
        || resource.generation !== candidate.generation) {
        lost.push(candidate.key)
        continue
      }
      resource.updatedAt = now
      delete resource.deletionToken
      delete resource.deletionOwner
      delete resource.deletionExecutor
      delete resource.deletionProcessGroupId
      if (typeof outcome === "string") {
        resource.state = "deleted"
        delete resource.nextAttemptAt
        delete resource.lastError
      } else {
        resource.state = "retired"
        resource.attempts++
        resource.lastError = errorMessage(outcome.failure).slice(0, 1_000)
        const base = option(options.retryBaseMs, DEFAULT_RETRY_BASE_MS, "retryBaseMs")
        const maximum = option(options.retryMaxMs, DEFAULT_RETRY_MAX_MS, "retryMaxMs")
        const delay = Math.min(maximum, base * (2 ** Math.min(resource.attempts - 1, 20)))
        resource.nextAttemptAt = now + delay
      }
    }
    if (lost.length < verdicts.length) {
      pruneTombstones(sidecar, options)
      await writeSidecar(paths, sidecar)
    }
    if (lost.length > 0) {
      throw new SessionLifecycleError(`deletion lease for ${lost.join(", ")} was lost`)
    }
  })
}

async function readBacklog(
  pins: PinIndex,
  options: SessionLifecycleOptions,
): Promise<{ deferred: number; report: GcBacklog }> {
  return withSidecarLock(options, async (paths) => {
    const sidecar = await readSidecar(paths)
    const now = nowMs(options)
    const maxPending = option(options.maxPending, DEFAULT_MAX_PENDING, "maxPending")
    let deferred = 0
    let awaitingRetirement = 0
    let dueForDeletion = 0
    for (const resource of Object.values(sidecar.resources)) {
      const pinned = resourceIsPinned(resource, pins)
      if ((resource.state === "retired" || resource.state === "deleting") && !pinned) deferred++
      if (resource.state === "live" && !pinned && !hasActiveTranscriptLease(resource)) awaitingRetirement++
      if (resourceIsDue(resource, pins, now)) dueForDeletion++
    }
    const pending = pendingResourceCount(sidecar)
    return {
      deferred,
      report: {
        pending,
        maxPending,
        awaitingRetirement,
        dueForDeletion,
        saturated: awaitingRetirement > 0 && pending >= passiveRetirementLimit(maxPending),
      },
    }
  })
}

class DeletionStillRunningError extends Error {}

/** The SDK reported the transcript already gone: there is nothing left to delete. */
class TranscriptAlreadyAbsentError extends Error {}

async function awaitCustomDeleter(deletion: Promise<void>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new DeletionStillRunningError("custom deleter did not settle before timeout")), timeoutMs)
    timer.unref?.()
  })
  try {
    await Promise.race([deletion, timeout])
  } catch (error) {
    if (error instanceof DeletionStillRunningError) {
      void deletion.catch(() => undefined)
    }
    throw error
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function processGroupIsEmpty(processGroupId: number): boolean {
  // POSIX only: a negative pid probes the whole process group, and a stale
  // pgid cannot be recycled until the pid space wraps. On win32 a pid is
  // reusable the moment its last handle closes, so a pid probe can pin
  // "still running" on an unrelated process indefinitely while observing no
  // descendants; win32 callers must join the leader through its ChildProcess
  // handle or the persisted executor incarnation instead.
  if (process.platform === "win32") {
    throw new SessionLifecycleError("process-group probes are POSIX-only")
  }
  try {
    process.kill(-processGroupId, 0)
    return false
  } catch (error) {
    return hasCode(error, "ESRCH")
  }
}

function signalProcessGroup(processGroupId: number, signal: NodeJS.Signals): void {
  if (process.platform === "win32") {
    // No POSIX process groups on Windows. taskkill /T force-terminates the
    // deletion child together with any descendants it may have spawned; the
    // requested POSIX signal collapses to a forced kill (both call sites pass
    // SIGKILL). Call sites only reach this while the un-reaped ChildProcess
    // handle still pins the pid, so the kill cannot land on a reused pid.
    // Best effort beyond that: losing a race to an already-exiting tree is
    // fine.
    spawnSync("taskkill", ["/PID", String(processGroupId), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    })
    return
  }
  try {
    process.kill(-processGroupId, signal)
  } catch (error) {
    if (!hasCode(error, "ESRCH")) throw error
  }
}

async function waitForProcessGroupEmpty(
  processGroupId: number,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (processGroupIsEmpty(processGroupId)) return true
    await new Promise<void>((resolveWait) => {
      const timer = setTimeout(resolveWait, Math.min(25, Math.max(1, deadline - Date.now())))
      timer.unref?.()
    })
  }
  return processGroupIsEmpty(processGroupId)
}

async function waitForDeletionExit(
  exited: Promise<unknown>,
  timeoutMs: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<false>((resolveTimeout) => {
    timer = setTimeout(() => resolveTimeout(false), timeoutMs)
    timer.unref?.()
  })
  try {
    return await Promise.race([exited.then(() => true, () => true), timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function deleteWithSdkChild(
  locator: TranscriptLocator,
  deletionToken: string,
  timeoutMs: number,
  attachExecutor: (executor: ProcessIncarnation, processGroupId: number) => Promise<void>,
  options: SessionLifecycleOptions,
): Promise<void> {
  const status = await runGatedDeletionChild({
    configDir: locator.configDir,
    gateToken: deletionToken,
    script: `${DELETION_CHILD_SCRIPT}
const verdict = await deleteTranscript(process.env.MERIDIAN_GC_SESSION_ID,
  process.env.MERIDIAN_GC_PROJECT_DIR, process.env.MERIDIAN_GC_ABSENT_PHRASE);
if (verdict === "not-found") process.exit(${SESSION_GC_NOT_FOUND_EXIT_CODE});
`,
    env: {
      MERIDIAN_GC_SESSION_ID: locator.sessionId,
      MERIDIAN_GC_ABSENT_PHRASE: sessionAbsentPhrase(locator.sessionId),
      MERIDIAN_GC_PROJECT_DIR: locator.projectDir ?? "",
    },
    attachExecutor,
  }, timeoutMs, options)
  if (status === SESSION_GC_NOT_FOUND_EXIT_CODE) {
    throw new TranscriptAlreadyAbsentError(
      `session deletion child reported transcript ${locator.sessionId} already absent`,
    )
  }
}

const DELETION_CHILD_SCRIPT = `
const { existsSync } = await import("node:fs");
const { setTimeout: wait } = await import("node:timers/promises");
const gateDeadline = Date.now() + Number(process.env.MERIDIAN_GC_GATE_TIMEOUT_MS);
while (!existsSync(process.env.MERIDIAN_GC_GATE_PATH)) {
  if (Date.now() >= gateDeadline) process.exit(75);
  await wait(10);
}
const sdk = await import(process.env.MERIDIAN_GC_SDK_URL);
// Only the SDK's session-specific verdict means "already absent". A generic
// "not found" can be the SDK or the child itself failing to load, and must stay
// a retryable failure rather than tombstone a transcript still on disk.
const messageOf = (error) => error instanceof Error ? error.message : String(error);
async function deleteTranscript(sessionId, projectDir, absentPhrase) {
  try {
    await sdk.deleteSession(sessionId, projectDir ? { dir: projectDir } : undefined);
  } catch (error) {
    const message = messageOf(error);
    if (!message.includes("not found")) throw error;
    if (projectDir) {
      try {
        await sdk.deleteSession(sessionId);
        return "deleted";
      } catch (fallbackError) {
        if (!messageOf(fallbackError).includes(absentPhrase)) throw fallbackError;
        return "not-found";
      }
    }
    if (!message.includes(absentPhrase)) throw error;
    return "not-found";
  }
  return "deleted";
}
`

async function deleteClaimedBatch(
  candidates: readonly [TranscriptResource, ...TranscriptResource[]],
  timeoutMs: number,
  options: SessionLifecycleOptions,
): Promise<Array<{ candidate: TranscriptResource; outcome: DeletionOutcome }>> {
  const gateToken = randomUUID()
  const prefix = `${gateToken}:`
  const expected = new Set(candidates.map(candidate => candidate.deletionToken))
  const verdicts = new Map<string, DeletionVerdict["outcome"]>()
  let partial: string | undefined = ""
  const collect = (chunk: string): void => {
    const lines = chunk.split("\n")
    const tail = lines.pop() ?? ""
    for (const fragment of lines) {
      const line = partial === undefined ? "" : partial + fragment
      partial = ""
      if (line.length > 8_192 || !line.startsWith(prefix)) continue
      let frame: unknown
      try { frame = JSON.parse(line.slice(prefix.length)) }
      catch (error) {
        if (error instanceof SyntaxError) continue
        throw error
      }
      if (!isRecord(frame) || typeof frame.token !== "string"
        || !expected.has(frame.token) || verdicts.has(frame.token)) continue
      if (frame.status === "deleted" || frame.status === "not-found") verdicts.set(frame.token, frame.status)
      else if (frame.status === "failed" && typeof frame.error === "string") {
        verdicts.set(frame.token, { failure: new Error(frame.error) })
      }
    }
    partial = partial !== undefined && partial.length + tail.length <= 8_192 ? partial + tail : undefined
  }
  let failure: unknown = new SessionLifecycleError("session deletion child returned no verdict for this claim")
  try {
    await runGatedDeletionChild({
      configDir: candidates[0].locator.configDir,
      gateToken,
      script: `${DELETION_CHILD_SCRIPT}
process.stdin.setEncoding("utf8");
let payload = "";
for await (const chunk of process.stdin) payload += chunk;
await Promise.all(JSON.parse(payload).map(async ({ token, sessionId, projectDir, absentPhrase }) => {
  let verdict;
  try { verdict = { status: await deleteTranscript(sessionId, projectDir, absentPhrase) }; }
  catch (error) { verdict = { status: "failed", error: messageOf(error).slice(0, 1000) }; }
  process.stdout.write("\\n" + ${JSON.stringify(prefix)} + JSON.stringify({ token, ...verdict }) + "\\n");
}));
`,
      attachExecutor: async (executor, processGroupId) => {
        const armed = await attachDeletionExecutor(candidates, { executor, processGroupId }, options)
        if (!armed.length) throw new SessionLifecycleError("all deletion leases were lost before executor handshake")
        return JSON.stringify(armed.map(candidate => ({
          token: candidate.deletionToken,
          sessionId: candidate.locator.sessionId,
          projectDir: candidate.locator.projectDir,
          absentPhrase: sessionAbsentPhrase(candidate.locator.sessionId),
        })))
      },
      collect,
    }, timeoutMs, options)
  } catch (error) {
    if (error instanceof DeletionStillRunningError) {
      return candidates.map(candidate => ({ candidate, outcome: "still-running" }))
    }
    failure = error
  }
  return candidates.map(candidate => ({
    candidate, outcome: verdicts.get(candidate.deletionToken ?? "") ?? { failure },
  }))
}

interface GatedDeletionChild {
  readonly configDir: string
  readonly gateToken: string
  readonly script: string
  readonly env?: NodeJS.ProcessEnv
  readonly attachExecutor: (executor: ProcessIncarnation, processGroupId: number) => Promise<string | void>
  readonly collect?: (chunk: string) => void
}

async function runGatedDeletionChild(
  execution: GatedDeletionChild,
  timeoutMs: number,
  options: SessionLifecycleOptions,
): Promise<number> {
  const sdkUrl = options.sdkModuleUrl ?? import.meta.resolve("@anthropic-ai/claude-agent-sdk")
  const gateDirectory = join(getStoreDir(options), "deletion-gates")
  await mkdir(gateDirectory, { recursive: true, mode: 0o700 })
  const gatePath = join(gateDirectory, `${execution.gateToken}.go`)
  await unlink(gatePath).catch((error) => {
    if (!hasCode(error, "ENOENT")) throw error
  })
  const child = spawn(getSessionGcNodeExecutable(), ["--input-type=module", "--eval", execution.script], {
    env: {
      ...process.env,
      ...execution.env,
      CLAUDE_CONFIG_DIR: execution.configDir,
      MERIDIAN_GC_SDK_URL: sdkUrl,
      MERIDIAN_GC_GATE_PATH: gatePath,
      // The child counts its gate deadline from its own start, but the parent
      // only opens the gate after capturing the child's incarnation — a
      // PowerShell round trip on win32 that may consume its entire probe
      // budget. Without that allowance the child can exit 75 before the gate
      // ever appears, turning every deletion into a retryable failure on a
      // loaded Windows host.
      MERIDIAN_GC_GATE_TIMEOUT_MS: String(timeoutMs + processIncarnationProbeBudgetMs() + DELETION_GATE_ADMISSION_MS),
    },
    stdio: [execution.collect ? "pipe" : "ignore", "pipe", "pipe"],
    windowsHide: true,
    detached: process.platform !== "win32",
  })
  let output = ""
  const collect = (chunk: Buffer | string): void => {
    if (output.length < 64 * 1024) output += chunk.toString().slice(0, 64 * 1024 - output.length)
  }
  child.stdout?.on("data", collect)
  child.stderr?.on("data", collect)
  if (execution.collect) child.stdout?.setEncoding("utf8").on("data", execution.collect)
  child.stdin?.on("error", collect)
  const closed = execution.collect ? new Promise<void>(resolveClose => child.once("close", resolveClose)) : undefined
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null } | { error: Error }>((resolveExit) => {
    child.once("error", (error) => resolveExit({ error }))
    child.once("exit", (code, signal) => resolveExit({ code, signal }))
  })
  let joined = false
  let unjoined = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const joinTimeoutMs = Math.max(100, Math.min(2_000, timeoutMs))
  const processGroupId = child.pid
  // win32 recycles a pid the instant the child is reaped, so pid-level kills
  // are only safe while our un-reaped handle still pins it. If the leader is
  // already gone there, so is its taskkill-visible tree.
  let deletionTreeKilled = false
  const killDeletionTree = (): void => {
    if (!processGroupId || deletionTreeKilled) return
    if (process.platform === "win32" && (child.exitCode !== null || child.signalCode !== null)) return
    signalProcessGroup(processGroupId, "SIGKILL")
    // macOS can reject a second signal to a killed, not-yet-reaped group
    // with EPERM. Join the original kill instead of masking its timeout.
    deletionTreeKilled = true
  }
  try {
    if (!processGroupId) {
      if (!await waitForDeletionExit(exited, joinTimeoutMs)) {
        throw new SessionLifecycleError("session deletion child launch timed out without a PID")
      }
      const status = await exited
      if ("error" in status) throw deletionLaunchError("cannot launch session deletion child", status.error)
      throw new SessionLifecycleError("session deletion child exited without a PID")
    }
    const executor = captureProcessIncarnation(processGroupId)
    if (!executor) throw new Error("cannot capture session deletion executor incarnation")
    const payload = await execution.attachExecutor(executor, processGroupId)
    // Not fsynced: only the live child polls for it, and an OS crash ends it.
    const gateHandle = await open(gatePath, "wx", 0o600)
    try {
      await gateHandle.writeFile("go\n", "utf8")
    } finally {
      await gateHandle.close()
    }
    if (payload !== undefined) child.stdin?.end(payload)

    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new Error("session deletion process group timed out and was killed"))
      }, timeoutMs)
      timer.unref?.()
    })
    const status = await Promise.race([exited, timeout])
    if ("error" in status) throw status.error
    // The leader was just joined through its own ChildProcess handle, which
    // is immune to pid reuse. On win32 the un-detached leader is the entire
    // observable "group" (the SDK's deleteSession spawns no descendants) and
    // its pid is already reusable, so probing it could only misread a reused
    // pid as a still-running deleter and wedge this resource in permanent
    // deferral; the handle join is the fence. POSIX still waits out group
    // survivors.
    joined = process.platform === "win32"
      ? true
      : await waitForProcessGroupEmpty(processGroupId, joinTimeoutMs)
    if (!joined) {
      throw new Error("session deletion process group remains active after leader exit")
    }
    if (status.code !== 0 && (execution.collect || status.code !== SESSION_GC_NOT_FOUND_EXIT_CODE)) {
      throw new Error(`session deletion child exited ${status.code ?? status.signal}: ${clipChildOutput(output)}`)
    }
    return status.code
  } finally {
    if (timer) clearTimeout(timer)
    child.stdin?.destroy()
    let killFailure: Error | undefined
    if (!joined && processGroupId) {
      try { killDeletionTree() }
      catch (error) {
        if (!(error instanceof Error)) throw error
        killFailure = error
      }
      const [leaderExited, groupEmpty] = await Promise.all([
        waitForDeletionExit(exited, joinTimeoutMs),
        // win32: the leader's ChildProcess handle is the only reuse-proof
        // join signal; see the comment on the un-timed-out path above.
        process.platform === "win32"
          ? Promise.resolve(true)
          : waitForProcessGroupEmpty(processGroupId, joinTimeoutMs),
      ])
      joined = leaderExited && groupEmpty
      unjoined = !joined
    }
    if (closed && !await waitForDeletionExit(closed, joinTimeoutMs)) {
      child.stdout?.destroy()
      child.stderr?.destroy()
    }
    await unlink(gatePath).catch((error) => {
      if (!hasCode(error, "ENOENT")) {
        console.error("[sessionLifecycle] deletion gate cleanup failed:", errorMessage(error))
      }
    })
    if (unjoined) {
      throw new DeletionStillRunningError("session deletion process group remains unjoined", { cause: killFailure })
    }
  }
}

/** Keep both ends of child output within the storage budget: the verdict sits
 *  at the head, while a Node crash report floods the tail with vendor source. */
export function clipChildOutput(output: string): string {
  const halfBudget = 2_000
  if (output.length <= halfBudget * 2) return output
  const elided = output.length - halfBudget * 2
  return `${output.slice(0, halfBudget)}\n…[${elided} chars elided]…\n${output.slice(-halfBudget)}`
}

function getStoreDir(options: SessionLifecycleOptions): string {
  if (options.storeDir) return options.storeDir
  return getSessionStoreDir()
}

interface SidecarPaths {
  sidecar: string
  lock: string
}

interface SidecarLockCandidate {
  /** Become the lock. False means somebody else already holds it. */
  publish: () => Promise<boolean>
  /** Drop the staging name. A published candidate stays alive as the lock. */
  discard: () => Promise<void>
}

/** Initialise one lock candidate for a whole acquisition, not one per attempt:
 *  each attempt is then one link, a metadata operation.
 *
 *  It is not fsynced. The lock only matters while its holder lives, and every
 *  process reads it through the page cache, so a process crash loses nothing.
 *  An OS crash or power loss can leave the lock linked to an unwritten inode,
 *  whose owner nobody can parse; stale recovery reclaims such a lock once it
 *  predates the current boot (lifecycleLockIsAbandoned). The fsync used to
 *  cost ~250ms of journal wait on a loaded filesystem, several times a second.
 */
export async function createInitializedSidecarLockCandidate(
  path: string,
  contents: string,
): Promise<SidecarLockCandidate> {
  const staging = `${path}.candidate-${process.pid}-${randomUUID()}`
  const discard = async (): Promise<void> => {
    await unlink(staging).catch((error) => {
      if (!hasCode(error, "ENOENT")) {
        console.error("[sessionLifecycle] lock staging cleanup failed:", errorMessage(error))
      }
    })
  }
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(staging, "wx", 0o600)
    await handle.writeFile(contents, "utf8")
    await handle.close()
    handle = undefined
  } catch (error) {
    await handle?.close().catch(() => undefined)
    await discard()
    throw error
  }
  return {
    publish: async () => {
      try {
        await link(staging, path)
        return true
      } catch (error) {
        if (hasCode(error, "EEXIST")) return false
        throw error
      }
    },
    discard,
  }
}

async function withSidecarLock<T>(
  options: SessionLifecycleOptions,
  operation: (paths: SidecarPaths) => Promise<T>,
): Promise<T> {
  const dir = getStoreDir(options)
  const paths = { sidecar: join(dir, SIDECAR_NAME), lock: join(dir, `${SIDECAR_NAME}.lock`) }
  const monotonicNow = options.monotonicNow ?? (() => performance.now())
  const queuedAt = monotonicNow()
  return lifecycleLockQueue.run(paths.lock, options.admissionSignal, async () => {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await chmod(dir, 0o700)
    options.admissionSignal?.throwIfAborted()
    const incarnation = captureProcessIncarnation()
    if (!incarnation) throw new SessionLifecycleLockError("cannot capture lock owner process incarnation")
    const ownerToken = randomUUID()
    const token = JSON.stringify({ pid: process.pid, hostname: hostname(), token: ownerToken, lockRegistryId, incarnation })
    const deadline = performance.now() + nonNegativeOption(options.lockWaitMs, DEFAULT_LOCK_WAIT_MS, "lockWaitMs")
    const retryMs = option(options.lockRetryMs, DEFAULT_LOCK_RETRY_MS, "lockRetryMs")
    const staleMs = option(options.lockStaleMs, DEFAULT_LOCK_STALE_MS, "lockStaleMs")
    // Only the local head creates a durable candidate; local backlog consumes
    // neither the external acquisition budget nor candidate-file I/O.
    const candidate = await createInitializedSidecarLockCandidate(
      paths.lock,
      `${token}\n${Date.now()}\n`,
    )
    let acquired = false
    // Held until the release attempt is over, so a lock file that a failed
    // release leaves behind reads as abandoned, not live (liveLockTokens).
    holdLockToken(ownerToken)
    try {
      try {
        while (!acquired) {
          options.admissionSignal?.throwIfAborted()
          acquired = await candidate.publish()
          if (acquired) break
          await recoverStaleLock(paths.lock, staleMs)
          options.admissionSignal?.throwIfAborted()
          if (performance.now() >= deadline) {
            throw new SessionLifecycleLockError(`timed out waiting for ${paths.lock}`)
          }
          await waitForLockRetry(Math.min(retryMs, Math.max(1, deadline - performance.now())), undefined, {
            signal: options.admissionSignal,
          })
        }
      } finally {
        await candidate.discard()
      }
      options.admissionSignal?.throwIfAborted()
      options.onLockWait?.(monotonicNow() - queuedAt)
      return await operation(paths)
    } finally {
      // Only the owner may release. A stale-lock recovery must not unlink a successor.
      let releaseFailed = false
      try {
        if (acquired) {
          const contents = await readFile(paths.lock, "utf8")
          if (contents.startsWith(`${token}\n`)) await unlink(paths.lock)
        }
      } catch (error) {
        if (!hasCode(error, "ENOENT")) {
          releaseFailed = true
          console.error("[sessionLifecycle] lock release failed:", errorMessage(error))
        }
      }
      // The operation is over whether or not the file went away.
      dropLockToken(ownerToken)
      if (releaseFailed) retryLifecycleLockRelease(paths.lock, token, staleMs)
    }
  })
}

/** Keep clearing a lock this process's failed release left behind, so other
 *  processes waiting on it are unblocked once the error clears. It goes
 *  through stale recovery, whose claim and identity recheck guard a successor. */
function retryLifecycleLockRelease(lockPath: string, token: string, staleMs: number): void {
  const stillLeaked = async (): Promise<boolean> => {
    try {
      return (await readFile(lockPath, "utf8")).startsWith(`${token}\n`)
    } catch (error) {
      if (hasCode(error, "ENOENT")) return false
      throw error
    }
  }
  retryAbandonedLockRelease("sessionLifecycle", async () => {
    if (!await stillLeaked()) return
    await recoverStaleLock(lockPath, staleMs)
    if (await stillLeaked()) throw new Error(`abandoned lock ${lockPath} is still present`)
  })
}

interface CanonicalLifecycleLockOwner {
  pid: number
  hostname: string
  token: string
  lockRegistryId?: string
  incarnation: ProcessIncarnation
}

function parseCanonicalLifecycleLockOwner(contents: string): CanonicalLifecycleLockOwner | undefined {
  const token = contents.split("\n", 1)[0] ?? ""
  try {
    const owner = JSON.parse(token) as unknown
    if (!isRecord(owner)) return undefined
    const incarnation = parseProcessIncarnation(owner.incarnation)
    if (
      typeof owner.pid !== "number"
      || !Number.isInteger(owner.pid)
      || owner.pid <= 0
      || typeof owner.hostname !== "string"
      || owner.hostname.length === 0
      || typeof owner.token !== "string"
      || owner.token.length === 0
      || !incarnation
    ) return undefined
    return {
      pid: owner.pid,
      hostname: owner.hostname,
      token: owner.token,
      lockRegistryId: typeof owner.lockRegistryId === "string" ? owner.lockRegistryId : undefined,
      incarnation,
    }
  } catch {
    return undefined
  }
}

/** Whether no running operation can hold this lock. One this live process
 *  left behind when its release failed is abandoned at once. Otherwise the
 *  lock must be stale, and its owner proven dead or, when no owner is
 *  readable, the lock written before this boot. */
function lifecycleLockIsAbandoned(contents: string, mtimeMs: number, staleMs: number): boolean {
  const owner = parseCanonicalLifecycleLockOwner(contents)
  if (owner && abandonedBySelf(owner)) return true
  if (Date.now() - mtimeMs <= staleMs) return false
  return owner ? processIncarnationIsDead(owner.incarnation) : predatesBoot(mtimeMs)
}

interface LifecycleRecoveryClaimSnapshot {
  dev: number
  ino: number
  owner?: RecoveryClaimOwner
}

async function snapshotLifecycleRecoveryClaim(
  claimPath: string,
): Promise<LifecycleRecoveryClaimSnapshot | undefined> {
  let info: Awaited<ReturnType<typeof lstat>>
  try {
    info = await lstat(claimPath)
  } catch (error) {
    if (hasCode(error, "ENOENT")) return undefined
    throw error
  }
  if (!info.isDirectory() || info.isSymbolicLink()) return { dev: info.dev, ino: info.ino }

  let owner: RecoveryClaimOwner | undefined
  try {
    owner = parseRecoveryClaimOwnerJson(await readFile(join(claimPath, "owner.json"), "utf8"))
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error
  }
  return { dev: info.dev, ino: info.ino, owner }
}

/** Atomically publish a fully initialized, non-empty recovery owner directory. */
async function publishLifecycleRecoveryClaim(
  claimPath: string,
  owner: RecoveryClaimOwner,
): Promise<boolean> {
  // Held until the recoverer releases the claim (see liveLockTokens).
  holdLockToken(owner.token)
  let claimed = false
  const candidate = `${claimPath}.candidate-${process.pid}-${owner.token}`
  let handle: Awaited<ReturnType<typeof open>> | undefined
  let published = false
  try {
    await mkdir(candidate, { mode: 0o700 })
    // Fsynced, unlike the lock: an unreadable claim blocks every later
    // recovery of this generation, after a reboot too. Claims are rare.
    handle = await open(join(candidate, "owner.json"), "wx", 0o600)
    await handle.writeFile(JSON.stringify(owner), "utf8")
    await handle.sync()
    await handle.close()
    handle = undefined
    await syncDirectoryDurably(candidate)

    try {
      await lstat(claimPath)
      return false
    } catch (error) {
      if (!hasCode(error, "ENOENT")) throw error
    }
    try {
      await rename(candidate, claimPath)
      published = true
      await syncDirectoryDurably(dirname(claimPath))
      claimed = true
      return true
    } catch (error) {
      if (await directoryRenameWasBlocked(error, claimPath)) return false
      throw error
    }
  } finally {
    // Unless the caller now owns the claim, nothing here holds it.
    if (!claimed) dropLockToken(owner.token)
    await handle?.close().catch(() => undefined)
    if (!published) await rm(candidate, { recursive: true, force: true }).catch(() => undefined)
  }
}

/** Retire only the observed abandoned claim generation. Its tombstone fences ABA. */
async function retireDeadLifecycleRecoveryClaim(
  claimPath: string,
  generation: string,
): Promise<boolean> {
  const observed = await snapshotLifecycleRecoveryClaim(claimPath)
  if (!observed) return true
  if (
    !observed.owner
    || observed.owner.generation !== generation
    || !recoveryClaimIsAbandoned(observed.owner)
  ) return false

  const tombstone = getRecoveryClaimTombstonePath(claimPath, observed.owner.token)
  try {
    await lstat(tombstone)
    return false
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error
  }

  const current = await snapshotLifecycleRecoveryClaim(claimPath)
  if (!current) return true
  const currentOwner = current.owner
  if (
    current.dev !== observed.dev
    || current.ino !== observed.ino
    || !currentOwner
    || currentOwner.token !== observed.owner.token
    || currentOwner.generation !== generation
    || !recoveryClaimIsAbandoned(currentOwner)
  ) return false

  try {
    await rename(claimPath, tombstone)
  } catch (error) {
    if (hasCode(error, "ENOENT")) return true
    if (await directoryRenameWasBlocked(error, tombstone)) return false
    throw error
  }

  const moved = await snapshotLifecycleRecoveryClaim(tombstone)
  if (
    !moved
    || moved.dev !== observed.dev
    || moved.ino !== observed.ino
    || moved.owner?.token !== observed.owner.token
    || moved.owner?.generation !== generation
  ) throw new SessionLifecycleLockError("recovery claim identity changed during retirement")
  return true
}

async function releaseLifecycleRecoveryClaim(
  claimPath: string,
  owner: RecoveryClaimOwner,
): Promise<void> {
  try {
    const current = await snapshotLifecycleRecoveryClaim(claimPath)
    if (current?.owner?.token === owner.token && current.owner.generation === owner.generation) {
      await rm(claimPath, { recursive: true })
    }
  } catch (error) {
    console.error("[sessionLifecycle] stale recovery claim cleanup failed:", errorMessage(error))
  }
}

async function cleanupLifecycleRecoveryTombstones(claimPath: string): Promise<void> {
  const prefix = `${basename(claimPath)}.orphan-`
  try {
    for (const name of await readdir(dirname(claimPath))) {
      if (!name.startsWith(prefix)) continue
      const path = join(dirname(claimPath), name)
      const info = await lstat(path)
      if (info.isDirectory() && !info.isSymbolicLink()) {
        await rm(path, { recursive: true })
      }
    }
  } catch (error) {
    if (!hasCode(error, "ENOENT")) {
      console.error("[sessionLifecycle] stale recovery tombstone cleanup failed:", errorMessage(error))
    }
  }
}

async function recoverStaleLock(lockPath: string, staleMs: number): Promise<void> {
  let contents: string
  let info: Awaited<ReturnType<typeof stat>>
  try {
    contents = await readFile(lockPath, "utf8")
    info = await stat(lockPath)
  } catch (error) {
    if (hasCode(error, "ENOENT")) return
    throw error
  }
  if (!lifecycleLockIsAbandoned(contents, info.mtimeMs, staleMs)) return

  const generation = contents
  const claimPath = getRecoveryClaimPath(lockPath, generation)
  const claimOwner = createRecoveryClaimOwner(generation)
  if (!await publishLifecycleRecoveryClaim(claimPath, claimOwner)) {
    if (!await retireDeadLifecycleRecoveryClaim(claimPath, generation)) return
    if (!await publishLifecycleRecoveryClaim(claimPath, claimOwner)) return
  }

  let generationResolved = false
  try {
    let currentContents: string
    let currentInfo: Awaited<ReturnType<typeof stat>>
    try {
      currentContents = await readFile(lockPath, "utf8")
      currentInfo = await stat(lockPath)
    } catch (error) {
      if (hasCode(error, "ENOENT")) {
        generationResolved = true
        return
      }
      throw error
    }
    if (
      currentContents !== contents
      || currentInfo.dev !== info.dev
      || currentInfo.ino !== info.ino
    ) {
      generationResolved = true
      return
    }
    if (!lifecycleLockIsAbandoned(currentContents, currentInfo.mtimeMs, staleMs)) return

    const quarantine = `${lockPath}.stale-${process.pid}-${randomUUID()}`
    await rename(lockPath, quarantine)
    generationResolved = true
    const movedContents = await readFile(quarantine, "utf8")
    if (movedContents !== currentContents) {
      throw new SessionLifecycleLockError("claimed lock identity changed during stale recovery")
    }
    await unlink(quarantine)
  } catch (error) {
    if (hasCode(error, "ENOENT")) generationResolved = true
    else throw error
  } finally {
    await releaseLifecycleRecoveryClaim(claimPath, claimOwner)
    // A claim whose cleanup failed now reads as abandoned, not live.
    dropLockToken(claimOwner.token)
    if (generationResolved) await cleanupLifecycleRecoveryTombstones(claimPath)
  }
}

interface LifecycleInfoRow {
  seq: number
  commit_token: string | null
  imported_json_sha256: string | null
}

interface LifecycleRows {
  /** Each resource's record, serialized. A stored record not here is deleted. */
  records: ReadonlyMap<string, string>
  /** Counters that may have advanced. Any other is left as stored. */
  fenceSlots: ReadonlyMap<string, number>
}

interface LifecycleCache {
  /** The lifecycle commit the cache reflects. Every lifecycle commit advances it. */
  seq: number
  /** Each resource's record, exactly as stored. Every one has been checked. */
  records: ReadonlyMap<string, string>
  /**
   * The fence counters, checked. A transaction's journal reads them through
   * its prototype chain, so they are advanced in place rather than copied:
   * they only ever advance, and lifecycle transactions run one at a time.
   */
  fenceSlots: Record<string, number>
}

// The journal as of the latest lifecycle commit this process has read, each
// row checked once, when it was read. While nothing changed, a transaction's
// read of it touches one row; after another process commits, only the rows it
// wrote are read and checked again.
const lifecycleCaches = new WeakMap<StoreDatabase, LifecycleCache>()

const UPSERT_RESOURCE = "INSERT INTO lifecycle_resources (key, seq, record) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET seq = excluded.seq, record = excluded.record"
const DELETE_RESOURCE = "DELETE FROM lifecycle_resources WHERE key = ?"
const UPSERT_FENCE_SLOT = "INSERT INTO lifecycle_fence_slots (slot, counter, seq) VALUES (?, ?, ?) ON CONFLICT(slot) DO UPDATE SET counter = excluded.counter, seq = excluded.seq"
const UPDATE_LIFECYCLE_INFO = "UPDATE lifecycle_info SET seq = ?, commit_token = ? WHERE id = 1"
const RECORD_LIFECYCLE_IMPORT = "UPDATE lifecycle_info SET imported_json_sha256 = ?, imported_json_at = ? WHERE id = 1"

function lifecycleDatabase(dir: string): StoreDatabase {
  return openStoreDatabase(dir, getStoreLockWaitMs())
}

function readLifecycleInfo(database: StoreDatabase): LifecycleInfoRow {
  const info = database.get<LifecycleInfoRow>(
    "SELECT seq, commit_token, imported_json_sha256 FROM lifecycle_info WHERE id = 1",
  )
  if (!info || !Number.isSafeInteger(info.seq) || info.seq < 0) {
    throw new SessionLifecycleCorruptError(`${database.path} has no valid lifecycle_info row`)
  }
  return info
}

/** The cache, brought up to the database's latest lifecycle commit. */
function freshLifecycleCache(database: StoreDatabase): LifecycleCache {
  const cached = lifecycleCaches.get(database)
  if (cached && readLifecycleInfo(database).seq === cached.seq) return cached
  const fresh = database.snapshot((): LifecycleCache => {
    const info = readLifecycleInfo(database)
    if (cached?.seq === info.seq) return cached
    return cached && cached.seq < info.seq
      ? caughtUpLifecycleCache(database, cached, info.seq)
      : loadLifecycleCache(database, info.seq)
  })
  lifecycleCaches.set(database, fresh)
  return fresh
}

function loadLifecycleCache(database: StoreDatabase, seq: number): LifecycleCache {
  const fenceSlots = Object.create(null) as Record<string, number>
  for (const { slot, counter } of database.all<{ slot: string; counter: number }>(
    "SELECT slot, counter FROM lifecycle_fence_slots",
  )) {
    assertValidFenceSlot(slot, counter, database.path)
    fenceSlots[slot] = counter
  }
  const records = new Map<string, string>()
  for (const { key, record } of database.all<{ key: string; record: string }>(
    "SELECT key, record FROM lifecycle_resources",
  )) {
    assertValidRecord(key, record, fenceSlots, database.path)
    records.set(key, record)
  }
  return { seq, records, fenceSlots }
}

/** `cached` with what other processes committed since, read and checked. */
function caughtUpLifecycleCache(database: StoreDatabase, cached: LifecycleCache, seq: number): LifecycleCache {
  // Rows carry the sequence of the lifecycle commit that last wrote them.
  const slots = database.all<{ slot: string; counter: number }>(
    "SELECT slot, counter FROM lifecycle_fence_slots WHERE seq > ?",
    cached.seq,
  )
  for (const { slot, counter } of slots) assertValidFenceSlot(slot, counter, database.path)
  // The cached records were checked against the counters the cache holds, so
  // a counter moved back could leave one ahead of it unnoticed. Counters only
  // ever advance; for a journal where one did not, check every row again.
  if (slots.some(({ slot, counter }) => counter < (cached.fenceSlots[slot] ?? 0))) {
    return loadLifecycleCache(database, seq)
  }
  for (const { slot, counter } of slots) cached.fenceSlots[slot] = counter
  const present = new Set(database.all<{ key: string }>("SELECT key FROM lifecycle_resources").map((row) => row.key))
  const records = new Map([...cached.records].filter(([key]) => present.has(key)))
  for (const { key, record } of database.all<{ key: string; record: string }>(
    "SELECT key, record FROM lifecycle_resources WHERE seq > ?",
    cached.seq,
  )) {
    assertValidRecord(key, record, cached.fenceSlots, database.path)
    records.set(key, record)
  }
  return { seq, records, fenceSlots: cached.fenceSlots }
}

function assertValidFenceSlot(slot: string, counter: unknown, source: string): void {
  if (!isValidFenceSlot(slot, counter)) {
    throw new SessionLifecycleCorruptError(`invalid lifecycle fence slot ${slot} in ${source}`)
  }
}

/** Throws unless `record` is a valid record of transcript `key` under these fence counters. */
function assertValidRecord(
  key: string,
  record: string,
  fenceSlots: Readonly<Record<string, number>>,
  source: string,
): void {
  let resource: unknown
  try {
    resource = JSON.parse(record)
  } catch (error) {
    throw new SessionLifecycleCorruptError(`cannot parse transcript ${key} in ${source}: ${errorMessage(error)}`)
  }
  if (!isValidResource(resource, key, fenceSlots)) {
    throw new SessionLifecycleCorruptError(`invalid transcript ${key} in ${source}`)
  }
}

/** The journal for a transaction to change. Its fence counters read through to the cache's. */
function draftSidecar(cache: LifecycleCache): SessionGcSidecar {
  const resources: Record<string, TranscriptResource> = {}
  for (const [key, record] of cache.records) resources[key] = JSON.parse(record) as TranscriptResource
  return {
    version: SIDECAR_VERSION,
    meta: { fenceSlots: Object.create(cache.fenceSlots) as Record<string, number> },
    resources,
  }
}

/** The rows of `sidecar`. A transaction's journal holds as its own only the counters it advanced. */
function lifecycleRowsOf(sidecar: SessionGcSidecar): LifecycleRows {
  return {
    records: new Map(Object.entries(sidecar.resources).map(([key, resource]) => [key, JSON.stringify(resource)])),
    fenceSlots: new Map(Object.entries(sidecar.meta.fenceSlots)),
  }
}

/**
 * Make the stored journal `next` in one transaction, writing only the rows
 * that differ. Fence counters only ever advance, whatever `next` holds, and a
 * record the next transaction could not read is refused before anything is
 * committed. Returns whether anything was committed.
 */
async function commitLifecycleRows(
  database: StoreDatabase,
  next: LifecycleRows,
  extraOps: readonly WriteOp[] = [],
  durable = false,
): Promise<boolean> {
  const commitToken = randomUUID()
  const { committed, result } = await database.transact<{
    base: LifecycleCache
    cache: LifecycleCache
    advanced: ReadonlyMap<string, number>
  } | undefined>({
    lockWaitMs: getStoreLockWaitMs(),
    durable,
    build: () => {
      const base = freshLifecycleCache(database)
      const seq = base.seq + 1
      const ops: WriteOp[] = []
      const source = `${database.path} (not committed)`
      const fenceSlots = Object.create(base.fenceSlots) as Record<string, number>
      const advanced = new Map<string, number>()
      for (const [slot, counter] of next.fenceSlots) {
        if (counter <= (base.fenceSlots[slot] ?? 0)) continue
        assertValidFenceSlot(slot, counter, source)
        fenceSlots[slot] = counter
        advanced.set(slot, counter)
        ops.push([UPSERT_FENCE_SLOT, [slot, counter, seq]])
      }
      for (const [key, record] of next.records) {
        if (base.records.get(key) === record) continue
        assertValidRecord(key, record, fenceSlots, source)
        ops.push([UPSERT_RESOURCE, [key, seq, record]])
      }
      for (const key of base.records.keys()) {
        if (!next.records.has(key)) ops.push([DELETE_RESOURCE, [key]])
      }
      if (ops.length === 0 && extraOps.length === 0) return { ops, result: undefined }
      ops.push(...extraOps, [UPDATE_LIFECYCLE_INFO, [seq, commitToken]])
      const cache = { seq, records: next.records, fenceSlots: base.fenceSlots }
      return { ops, result: { base, cache, advanced } }
    },
    landedDespiteError: () => readLifecycleInfo(database).commit_token === commitToken,
  })
  if (committed && result) {
    if (lifecycleCaches.get(database) === result.base) {
      for (const [slot, counter] of result.advanced) result.base.fenceSlots[slot] = counter
      lifecycleCaches.set(database, result.cache)
    } else if ((lifecycleCaches.get(database)?.seq ?? -1) < result.cache.seq) {
      lifecycleCaches.delete(database)
    }
  }
  return committed
}

/** Parse and validate a session-gc.json, upgrading the v1 format. */
function parseLegacySidecar(raw: Buffer, path: string): SessionGcSidecar {
  let value: unknown
  try {
    value = JSON.parse(raw.toString("utf8"))
  } catch (error) {
    throw new SessionLifecycleCorruptError(`cannot parse ${path}: ${errorMessage(error)}`)
  }
  const upgraded = upgradeLegacySidecar(value)
  if (!isValidSidecar(upgraded)) {
    throw new SessionLifecycleCorruptError(`invalid or unsupported ${path}`)
  }
  return upgraded
}

/**
 * The journal after taking a session-gc.json into `base`.
 *
 * An empty journal takes the file whole. A journal that already holds records
 * received the file from a Meridian still on the JSON journal: once the first
 * import renamed the file aside, that process found none and wrote only what
 * it did since. Its records replace the stored copies of the same transcripts,
 * no stored record is removed, and fence counters only ever advance.
 */
function mergeLegacySidecar(base: LifecycleCache, legacy: SessionGcSidecar): LifecycleRows {
  const records = new Map(base.records)
  for (const [key, resource] of Object.entries(legacy.resources)) records.set(key, JSON.stringify(resource))
  // Committing them advances only the counters ahead of the stored ones.
  return { records, fenceSlots: new Map(Object.entries(legacy.meta.fenceSlots)) }
}

/**
 * Take in a session-gc.json before the transaction that found it reads the
 * journal. Every version writes that file only under the lifecycle lock this
 * transaction holds, so nothing changes it or the stored rows meanwhile. The
 * file stays authoritative until the import commits; the recorded digest
 * turns a file found again after a crash between the commit and the rename
 * into a plain rename. A file that does not parse fails the transaction and
 * is left untouched.
 */
async function importLegacySidecar(database: StoreDatabase, legacyPath: string): Promise<void> {
  if (!existsSync(legacyPath)) return
  let raw: Buffer
  try {
    raw = await readFile(legacyPath)
  } catch (error) {
    if (hasCode(error, "ENOENT")) return
    throw error
  }
  const digest = fileDigest(raw)
  if (readLifecycleInfo(database).imported_json_sha256 !== digest) {
    const legacy = parseLegacySidecar(raw, legacyPath)
    const merged = mergeLegacySidecar(freshLifecycleCache(database), legacy)
    await commitLifecycleRows(database, merged, [[RECORD_LIFECYCLE_IMPORT, [digest, Date.now()]]])
    console.error(`[sessionLifecycle] imported ${Object.keys(legacy.resources).length} transcript records from ${SIDECAR_NAME} into ${basename(database.path)}`)
  }
  try {
    const retiredPath = await retireImportedFile(legacyPath, digest)
    if (retiredPath) {
      console.error(`[sessionLifecycle] ${SIDECAR_NAME} is in the database now; the file is kept as ${basename(retiredPath)}`)
    }
  } catch (error) {
    console.error(`[sessionLifecycle] renaming the imported ${SIDECAR_NAME} aside failed; it is retried by the next transaction:`, errorMessage(error))
  }
}

async function readSidecar(paths: SidecarPaths): Promise<SessionGcSidecar> {
  const database = lifecycleDatabase(dirname(paths.sidecar))
  await importLegacySidecar(database, paths.sidecar)
  return draftSidecar(freshLifecycleCache(database))
}

/** Commit the rows of `sidecar` that changed. Once it returns the commit
 *  survives a process crash, and with `durable` a power loss too. */
async function writeSidecar(paths: SidecarPaths, sidecar: SessionGcSidecar, durable = false): Promise<void> {
  await commitLifecycleRows(lifecycleDatabase(dirname(paths.sidecar)), lifecycleRowsOf(sidecar), [], durable)
}

/**
 * The transcript lifecycle journal as the next lifecycle transaction will
 * read it, for diagnostics and tests. A session-gc.json not taken in yet is
 * still the journal, so that is what this returns.
 */
export function readSessionGcSnapshot(storeDir: string = getSessionStoreDir()): SessionGcSidecar {
  const legacyPath = join(storeDir, SIDECAR_NAME)
  let raw: Buffer | undefined
  try {
    raw = readFileSync(legacyPath)
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error
  }
  if (!existsSync(join(storeDir, STORE_DATABASE_NAME))) {
    return raw
      ? parseLegacySidecar(raw, legacyPath)
      : { version: SIDECAR_VERSION, meta: { fenceSlots: {} }, resources: {} }
  }
  const database = lifecycleDatabase(storeDir)
  const cache = freshLifecycleCache(database)
  const snapshot = draftSidecar(cache)
  // A copy of the counters, not a view of the cache's, for callers that list them.
  snapshot.meta.fenceSlots = { ...cache.fenceSlots }
  if (raw && readLifecycleInfo(database).imported_json_sha256 !== fileDigest(raw)) {
    // The next transaction takes the file in first.
    const legacy = parseLegacySidecar(raw, legacyPath)
    Object.assign(snapshot.resources, legacy.resources)
    for (const [slot, counter] of Object.entries(legacy.meta.fenceSlots)) {
      if (counter > (snapshot.meta.fenceSlots[slot] ?? 0)) snapshot.meta.fenceSlots[slot] = counter
    }
  }
  return snapshot
}

function isValidActiveLeases(value: unknown): value is Record<string, ActiveTranscriptLeaseRecord> {
  if (!isRecord(value)) return false
  return Object.entries(value).every(([token, lease]) =>
    token.length > 0
    && isRecord(lease)
    && lease.token === token
    && parseProcessIncarnation(lease.owner) !== undefined
    && (lease.purpose === undefined || lease.purpose === "publication")
    && (lease.purpose !== "publication" || (lease.executor === undefined && lease.executorRecoverable === undefined))
    && (lease.executor === undefined || parseProcessIncarnation(lease.executor) !== undefined)
    && (lease.executorRecoverable === undefined || typeof lease.executorRecoverable === "boolean")
    && (lease.executorRecoverable === undefined || lease.executor !== undefined)
    && isFiniteNumber(lease.createdAt)
  )
}

function fenceSlotForKey(key: string): string {
  return key.slice(0, 4)
}

function allocateLifecycleGeneration(sidecar: SessionGcSidecar, key: string): string {
  const slot = fenceSlotForKey(key)
  const current = sidecar.meta.fenceSlots[slot] ?? 0
  if (!Number.isSafeInteger(current) || current < 0 || current === Number.MAX_SAFE_INTEGER) {
    throw new SessionLifecycleCorruptError(`lifecycle fence slot ${slot} is exhausted or corrupt`)
  }
  const next = current + 1
  sidecar.meta.fenceSlots[slot] = next
  return `r:${key}:${next}`
}

function lifecycleGenerationIsValid(value: unknown, key: string): value is string {
  if (typeof value !== "string") return false
  const prefix = `r:${key}:`
  if (!value.startsWith(prefix)) return false
  const counter = Number(value.slice(prefix.length))
  return Number.isSafeInteger(counter) && counter > 0
}

function hasValidTranscriptResourceFields(
  value: unknown,
  key: string,
): value is Record<string, unknown> & LegacyTranscriptResource {
  if (!/^[a-f0-9]{64}$/.test(key) || !isRecord(value)) return false
  if (value.key !== key || !isValidLocator(value.locator)) return false
  if (getTranscriptResourceKey(value.locator) !== key || !isState(value.state)) return false
  if (!isFiniteNumber(value.createdAt) || !isFiniteNumber(value.updatedAt)) return false
  if (typeof value.attempts !== "number"
    || !Number.isSafeInteger(value.attempts)
    || value.attempts < 0) return false
  if (value.nextAttemptAt !== undefined && !isFiniteNumber(value.nextAttemptAt)) return false
  if (value.lastError !== undefined && typeof value.lastError !== "string") return false
  if (value.deletionToken !== undefined && typeof value.deletionToken !== "string") return false
  if (value.deletionOwner !== undefined && !parseProcessIncarnation(value.deletionOwner)) return false
  if (value.deletionExecutor !== undefined && !parseProcessIncarnation(value.deletionExecutor)) return false
  if (value.deletionProcessGroupId !== undefined && (
    typeof value.deletionProcessGroupId !== "number"
    || !Number.isSafeInteger(value.deletionProcessGroupId)
    || value.deletionProcessGroupId <= 0
  )) return false
  // Legacy deleting entries without exact owners/group identity remain permanently fenced.
  if (value.state !== "deleting" && (
    value.deletionToken !== undefined
    || value.deletionOwner !== undefined
    || value.deletionExecutor !== undefined
    || value.deletionProcessGroupId !== undefined
  )) return false
  if (value.deletionExecutor !== undefined && value.deletionOwner === undefined) return false
  if (value.deletionProcessGroupId !== undefined && value.deletionExecutor === undefined) return false
  return value.activeLeases === undefined || isValidActiveLeases(value.activeLeases)
}

function upgradeLegacySidecar(value: unknown): unknown {
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.resources)) return value
  const upgraded: SessionGcSidecar = {
    version: SIDECAR_VERSION,
    meta: { fenceSlots: {} },
    resources: {},
  }
  for (const [key, raw] of Object.entries(value.resources)) {
    if (!hasValidTranscriptResourceFields(raw, key)) return value
    const generation = allocateLifecycleGeneration(upgraded, key)
    upgraded.resources[key] = {
      ...raw,
      key,
      generation,
    }
  }
  return upgraded
}

function isValidFenceSlot(slot: string, counter: unknown): boolean {
  return /^[a-f0-9]{4}$/.test(slot)
    && typeof counter === "number"
    && Number.isSafeInteger(counter)
    && counter > 0
}

/** Whether `resource` is a valid record of transcript `key` under these fence counters. */
function isValidResource(
  resource: unknown,
  key: string,
  fenceSlots: Readonly<Record<string, unknown>>,
): resource is TranscriptResource {
  if (!hasValidTranscriptResourceFields(resource, key)) return false
  if (!lifecycleGenerationIsValid(resource.generation, key)) return false
  return Number(fenceSlots[fenceSlotForKey(key)] ?? 0)
    >= Number(resource.generation.slice(`r:${key}:`.length))
}

function isValidSidecar(value: unknown): value is SessionGcSidecar {
  if (!isRecord(value) || value.version !== SIDECAR_VERSION
    || !isRecord(value.meta) || !isRecord(value.meta.fenceSlots)
    || !isRecord(value.resources)) return false
  const meta = value.meta as { fenceSlots: Record<string, unknown> }
  if (!Object.entries(meta.fenceSlots).every(([slot, counter]) => isValidFenceSlot(slot, counter))) return false
  return Object.entries(value.resources).every(([key, resource]) => isValidResource(resource, key, meta.fenceSlots))
}

function assertResourceCapacity(
  sidecar: SessionGcSidecar,
  options: SessionLifecycleOptions,
  nextState: "prepared" | "live",
): void {
  const resources = Object.values(sidecar.resources)
  const owned = resources.filter((resource) => resource.state !== "deleted").length
  const maxPending = option(options.maxPending, DEFAULT_MAX_PENDING, "maxPending")
  // One durable mapping can pin its current transcript and direct predecessor.
  // Keep a separate hard ownership ceiling so normal live mappings cannot
  // consume the crash/deletion backlog allowance or deadlock fresh allocation
  // at the much smaller pending limit.
  const defaultMaxOwned = Math.min(
    Number.MAX_SAFE_INTEGER,
    getMaxStoredSessionsLimit() * 2 + maxPending,
  )
  const maxOwned = option(options.maxOwned, defaultMaxOwned, "maxOwned")
  if (owned >= maxOwned) {
    throw new SessionLifecycleBacklogError("session transcript ownership capacity is full")
  }
  if (nextState === "prepared" && pendingResourceCount(sidecar) >= maxPending) {
    throw new SessionLifecycleBacklogError("session transcript ownership backlog is full")
  }
}

/** Pinned resource keys, each with the lifecycle generations its pins name. */
type PinIndex = ReadonlyMap<string, ReadonlySet<string | undefined>>

/**
 * Canonicalise and hash every pin once. Matching resources against the raw pin
 * list rehashed each pin for each resource: with ~1,400 resources and ~800 pins
 * that is over a million SHA-256 digests, which kept every sweep inside the
 * lifecycle lock for more than a second and starved all other requests.
 */
function indexPins(pins: readonly TranscriptLocator[]): PinIndex {
  const realpaths = new Map<string, string>()
  const index = new Map<string, Set<string | undefined>>()
  for (const pin of pins) {
    const canonical = canonicalizeLocator(pin, realpaths)
    const key = getTranscriptResourceKey(canonical)
    let generations = index.get(key)
    if (!generations) index.set(key, generations = new Set())
    generations.add(canonical.lifecycleGeneration)
  }
  return index
}

function resourceIsPinned(resource: TranscriptResource, pins: PinIndex): boolean {
  const generations = pins.get(resource.key)
  return generations !== undefined
    // Legacy mappings conservatively pin the physical locator until their
    // first exact-CAS lifecycle attachment stores a generation.
    && (generations.has(undefined) || generations.has(resource.generation))
}

function hasActiveTranscriptLease(resource: TranscriptResource): boolean {
  return resource.activeLeases !== undefined && Object.keys(resource.activeLeases).length > 0
}

function releasePublicationLease(resource: TranscriptResource): boolean {
  if (!resource.activeLeases) return false
  let changed = false
  for (const [token, lease] of Object.entries(resource.activeLeases)) {
    if (lease.purpose !== "publication") continue
    delete resource.activeLeases[token]
    changed = true
  }
  if (Object.keys(resource.activeLeases).length === 0) delete resource.activeLeases
  return changed
}

function leaseDeathProbe(resources: readonly TranscriptResource[], now: number, ttl: number) {
  if (process.platform !== "darwin") return processIncarnationIsDead
  const owners: ProcessIncarnation[] = []
  for (const resource of resources) {
    for (const lease of Object.values(resource.activeLeases ?? {})) {
      const owner = leaseProbeOwner(lease, now, ttl)
      if (owner) owners.push(owner)
    }
  }
  const dead = deadDarwinProcessIncarnations(owners)
  return (owner: ProcessIncarnation) => dead.has(owner)
}

function leaseProbeOwner(lease: NonNullable<TranscriptResource["activeLeases"]>[string], now: number, ttl: number) {
  if (lease.executor) return lease.executorRecoverable === false ? undefined : lease.executor
  return now - lease.createdAt > ttl ? undefined : lease.owner
}

function pruneDeadResourceLeases(resources: readonly TranscriptResource[], now: number, ttl: number): boolean {
  const isDead = leaseDeathProbe(resources, now, ttl)
  let changed = false
  for (const resource of resources) {
    if (pruneDeadActiveLeases(resource, now, ttl, isDead)) changed = true
  }
  return changed
}

function pruneDeadActiveLeases(
  resource: TranscriptResource, now: number, unarmedLeaseTtlMs: number,
  isDead = processIncarnationIsDead,
): boolean {
  if (!resource.activeLeases) return false
  let changed = false
  for (const [token, lease] of Object.entries(resource.activeLeases)) {
    // An executor whose death cannot prove its descendants gone (win32) is
    // still provably gone, with them, once the host has rebooted.
    const rebooted = lease.executor && lease.executorRecoverable === false
      && processIncarnationPredatesBoot(lease.executor)
    // An unarmed lease cannot have started a physical writer: production opens
    // the SDK gate only after attachActiveTranscriptExecutor commits. The TTL is
    // sized by the turn watchdog, so one that outlives it with its owner still
    // alive can only be a release that failed — collect it by age instead of
    // fencing the conversation until restart. Age is checked first because an
    // owner probe can spawn a process.
    const unarmedLeaseExpired = !lease.executor && now - lease.createdAt > unarmedLeaseTtlMs
    const owner = leaseProbeOwner(lease, now, unarmedLeaseTtlMs)
    if (!rebooted && !unarmedLeaseExpired && !(owner && isDead(owner))) continue
    delete resource.activeLeases[token]
    changed = true
  }
  if (Object.keys(resource.activeLeases).length === 0) delete resource.activeLeases
  return changed
}

/**
 * Passive retirement must leave room for one active preallocation. Without
 * that headroom, a profile switch can unpin enough live transcripts to fill
 * the backlog and block every fresh request until the quarantine expires.
 * A one-slot configuration cannot reserve capacity without disabling
 * passive cleanup entirely, so preserve its existing behavior.
 */
function passiveRetirementLimit(maxPending: number): number {
  return maxPending > 1 ? maxPending - 1 : maxPending
}

function pendingResourceCount(sidecar: SessionGcSidecar): number {
  return Object.values(sidecar.resources).filter((resource) =>
    resource.state === "prepared"
    || resource.state === "retired"
    || resource.state === "deleting"
  ).length
}

/**
 * A request's preallocation outranks transcript cleanup. Passive retirement
 * fills the pending budget up to one free slot, and every in-flight turn holds
 * a prepared slot until it publishes, so a strict budget would refuse
 * concurrent turns whenever deletion lags behind retirement. A retired
 * transcript that no deletion has claimed is merely waiting for cleanup:
 * returning the newest one to live only postpones its deletion until reconcile
 * finds room again, while the oldest keep their place at the head of the
 * deletion queue. Admission is refused only when the whole budget is in-flight
 * preparations and deletions.
 */
function deferRetirementForAdmission(
  sidecar: SessionGcSidecar,
  options: SessionLifecycleOptions,
  now: number,
): void {
  const maximum = option(options.maxPending, DEFAULT_MAX_PENDING, "maxPending")
  let excess = pendingResourceCount(sidecar) - maximum + 1
  if (excess <= 0) return
  const newestRetired = Object.values(sidecar.resources)
    .filter((resource) => resource.state === "retired")
    .sort((left, right) => right.updatedAt - left.updatedAt || left.key.localeCompare(right.key))
  for (const resource of newestRetired) {
    if (excess <= 0) return
    resource.state = "live"
    resource.updatedAt = now
    delete resource.nextAttemptAt
    delete resource.lastError
    excess--
  }
}

function assertPendingCapacity(
  sidecar: SessionGcSidecar,
  options: SessionLifecycleOptions,
): void {
  const maximum = option(options.maxPending, DEFAULT_MAX_PENDING, "maxPending")
  if (pendingResourceCount(sidecar) >= maximum) {
    throw new SessionLifecycleBacklogError("session transcript ownership backlog is full")
  }
}

function pruneTombstones(sidecar: SessionGcSidecar, options: SessionLifecycleOptions): void {
  const maximum = option(options.maxTombstones, DEFAULT_MAX_TOMBSTONES, "maxTombstones")
  const tombstones = Object.values(sidecar.resources)
    .filter((resource) => resource.state === "deleted")
    .sort((left, right) => right.updatedAt - left.updatedAt || left.key.localeCompare(right.key))
  for (const resource of tombstones.slice(maximum)) delete sidecar.resources[resource.key]
}

function canonicalLocatorPath(path: string, realpaths: Map<string, string> | undefined): string {
  const lexical = resolve(path)
  const known = realpaths?.get(lexical)
  if (known !== undefined) return known
  let canonical: string
  try {
    canonical = realpathSync.native(lexical)
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error
    canonical = lexical
  }
  realpaths?.set(lexical, canonical)
  return canonical
}

export function canonicalizeTranscriptLocator(locator: TranscriptLocator): TranscriptLocator {
  return canonicalizeLocator(locator, undefined)
}

/** `realpaths` memoises resolution across one batch; its pins share a few directories. */
function canonicalizeLocator(
  locator: TranscriptLocator,
  realpaths: Map<string, string> | undefined,
): TranscriptLocator {
  validateLocator(locator)
  return {
    sessionId: locator.sessionId,
    configDir: canonicalLocatorPath(locator.configDir, realpaths),
    ...(locator.projectDir ? { projectDir: canonicalLocatorPath(locator.projectDir, realpaths) } : {}),
    ...(locator.lifecycleGeneration ? { lifecycleGeneration: locator.lifecycleGeneration } : {}),
  }
}

function validateLocator(locator: TranscriptLocator): void {
  if (!locator || typeof locator.sessionId !== "string" || locator.sessionId.length === 0) {
    throw new TypeError("sessionId must be a non-empty string")
  }
  if (typeof locator.configDir !== "string" || !isAbsolute(locator.configDir)) {
    throw new TypeError("configDir must be an absolute path")
  }
  if (locator.projectDir !== undefined
    && (typeof locator.projectDir !== "string" || !isAbsolute(locator.projectDir))) {
    throw new TypeError("projectDir must be an absolute path when provided")
  }
  if (locator.lifecycleGeneration !== undefined
    && (typeof locator.lifecycleGeneration !== "string" || locator.lifecycleGeneration.length === 0)) {
    throw new TypeError("lifecycleGeneration must be a non-empty string when provided")
  }
}

function isValidLocator(value: unknown): value is TranscriptLocator {
  if (!isRecord(value)) return false
  return typeof value.sessionId === "string"
    && value.sessionId.length > 0
    && typeof value.configDir === "string"
    && isAbsolute(value.configDir)
    && (value.projectDir === undefined
      || (typeof value.projectDir === "string" && isAbsolute(value.projectDir)))
    && (value.lifecycleGeneration === undefined
      || (typeof value.lifecycleGeneration === "string" && value.lifecycleGeneration.length > 0))
    && Object.keys(value).every((key) =>
      key === "sessionId" || key === "configDir" || key === "projectDir" || key === "lifecycleGeneration")
}

function assertSameLocator(left: TranscriptLocator, right: TranscriptLocator): void {
  if (left.sessionId !== right.sessionId
    || left.configDir !== right.configDir
    || left.projectDir !== right.projectDir) {
    throw new SessionLifecycleCorruptError("resource key collision or locator mismatch")
  }
}

function isState(value: unknown): value is TranscriptResourceState {
  return value === "prepared" || value === "live" || value === "retired"
    || value === "deleting" || value === "deleted"
}

/** The SDK's UUID-specific absence verdict — the only wording either the parent
 *  or the deletion child may read as "already gone". ENOENT and generic "not
 *  found" can mean the child or the SDK failed to load, and must be retried. */
function sessionAbsentPhrase(sessionId: string): string {
  return `Session ${sessionId} not found`
}

function isNotFoundError(error: unknown, sessionId: string): boolean {
  if (error instanceof TranscriptAlreadyAbsentError) return true
  return errorMessage(error).includes(sessionAbsentPhrase(sessionId))
}

/** Resolve a real Node runtime even when Meridian itself is bundled under Bun. */
let sessionGcNodeExecutable: string | undefined

export function getSessionGcNodeExecutable(): string {
  if (typeof process.versions.bun !== "string") return process.execPath
  if (sessionGcNodeExecutable) {
    try {
      statSync(sessionGcNodeExecutable)
      return sessionGcNodeExecutable
    } catch (cause) {
      if (!hasCode(cause, "ENOENT")) throw deletionLaunchError("cannot inspect cached Node executable for session deletion", cause)
    }
  }

  // PATH may select a version-manager shim rather than Node. Volta on Windows
  // loses multiline --eval arguments, and its PID identifies the shim instead
  // of the executor we need to fence. Use a short single-line probe, then spawn
  // the actual Node binary directly. Re-resolve if an upgrade removed it.
  const probe = spawnSync("node", ["-p", "process.execPath"], {
    encoding: "utf8",
    timeout: 5_000,
    maxBuffer: 16 * 1024,
    windowsHide: true,
  })
  const executable = probe.stdout?.trim()
  if (probe.error) throw deletionLaunchError("cannot resolve Node executable for session deletion", probe.error)
  if (probe.status !== 0 || !executable || !isAbsolute(executable)) {
    throw new SessionLifecycleError("cannot resolve Node executable for session deletion")
  }
  try {
    sessionGcNodeExecutable = realpathSync(executable)
    return sessionGcNodeExecutable
  } catch (cause) {
    throw deletionLaunchError("cannot resolve Node executable for session deletion", cause)
  }
}

function deletionLaunchError(message: string, cause: unknown): SessionLifecycleError {
  const code = isRecord(cause) && typeof cause.code === "string" ? cause.code : undefined
  return new SessionLifecycleError(code ? `${message} (${code})` : message, { cause })
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function hasCode(error: unknown, code: string): boolean {
  return isRecord(error) && error.code === code
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value)
}

function nowMs(options: SessionLifecycleOptions): number {
  const value = (options.now ?? Date.now)()
  if (!Number.isFinite(value)) throw new TypeError("now() must return a finite number")
  return value
}

function option(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback
  if (!Number.isSafeInteger(resolved) || resolved <= 0) throw new TypeError(`${name} must be a positive integer`)
  return resolved
}

function nonNegativeOption(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback
  if (!Number.isSafeInteger(resolved) || resolved < 0) throw new TypeError(`${name} must be a non-negative integer`)
  return resolved
}

function retiredGraceMs(options: SessionLifecycleOptions): number {
  return nonNegativeOption(options.retiredGraceMs, DEFAULT_RETIRED_GRACE_MS, "retiredGraceMs")
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

const SQLITE_BOOKKEEPING_UNSUPPORTED =
  "SQLite bookkeeping is not supported by this build: the lifecycle journal is kept in sessions.db"

/**
 * What upstream's SQLite bookkeeping modules take from this file. This build
 * never installs that backend (bookkeepingMode refuses it), so everything here
 * but the read-only process probe refuses instead of acting on sessions.db.
 */
export const sessionDeletionRuntime = Object.freeze({
  processGroupIsEmpty,
  deleteWithSdkChild: async (
    _locator: TranscriptLocator,
    _deletionToken: string,
    _timeoutMs: number,
    _attachExecutor: (executor: ProcessIncarnation, processGroupId: number, signal: AbortSignal) => Promise<void>,
    _options: SessionLifecycleOptions,
  ): Promise<void> => { throw new Error(SQLITE_BOOKKEEPING_UNSUPPORTED) },
  awaitCustomDeleter: async (_deletion: Promise<void>, _timeoutMs: number, _directory?: string): Promise<void> => {
    throw new Error(SQLITE_BOOKKEEPING_UNSUPPORTED)
  },
  deleteBatchWithSdkChild: async (
    _configDir: string,
    _items: readonly BatchDeletionItem[],
    _timeoutMs: number,
    _attachExecutor: (executor: ProcessIncarnation, processGroupId: number, signal: AbortSignal) => Promise<void>,
    _options: SessionLifecycleOptions,
  ): Promise<BatchDeletionResult> => { throw new Error(SQLITE_BOOKKEEPING_UNSUPPORTED) },
  isNotFoundError, DeletionStillRunningError,
  maxDeletes: DEFAULT_MAX_DELETES, timeoutMs: DEFAULT_DELETE_TIMEOUT_MS,
  retryBaseMs: DEFAULT_RETRY_BASE_MS, retryMaxMs: DEFAULT_RETRY_MAX_MS,
})

/** For upstream's bookkeeping migration, which this build refuses to run. */
export function withLegacyLifecycleMaintenanceLock<T>(_directory: string, _operation: () => Promise<T>): Promise<T> {
  return Promise.reject(new Error(SQLITE_BOOKKEEPING_UNSUPPORTED))
}
