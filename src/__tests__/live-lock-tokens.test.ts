/**
 * Every lock this process takes holds its owner token from before the lock can
 * be seen until the release attempt is over, so only a lock whose release
 * failed reads as abandoned by this process (see lock-release-leak.test.ts).
 */
import { afterEach, describe, expect, it } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  abandonedBySelf,
  dropLockToken,
  holdLockToken,
  lockRegistryId,
  lockTokenIsHeld,
} from "../proxy/session/liveLockTokens"
import { captureProcessIncarnation, type ProcessIncarnation } from "../proxy/session/processIncarnation"
import { reconcile } from "../proxy/sessionLifecycle"
import { releaseStoreDatabase } from "./storeDatabaseHelpers"

type LockOwner = { token: string, incarnation: ProcessIncarnation }

const roots: string[] = []
function makeRoot(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `meridian-live-lock-tokens-${label}-`))
  roots.push(root)
  return root
}
afterEach(async () => {
  for (const root of roots.splice(0)) {
    await releaseStoreDatabase(root)
    rmSync(root, { recursive: true, force: true })
  }
})

describe("live lock tokens", () => {
  it("are shared through globalThis by every copy of the module", () => {
    const registry = (globalThis as typeof globalThis & Record<symbol, { id: string, held: Set<string> } | undefined>)[Symbol.for("meridian.session.liveLockTokens")]
    expect(registry?.id).toBe(lockRegistryId)
    holdLockToken("shared-token")
    try {
      expect(registry?.held.has("shared-token")).toBe(true)
    } finally {
      dropLockToken("shared-token")
    }
    expect(registry?.held.has("shared-token")).toBe(false)
  })

  it("only the owning registry can abandon a lock in this exact incarnation", () => {
    const current = captureProcessIncarnation()
    if (!current) throw new Error("test process incarnation unavailable")
    expect(abandonedBySelf({ token: "not-held", incarnation: current, lockRegistryId })).toBe(true)
    expect(abandonedBySelf({ token: "legacy", incarnation: current })).toBe(false)
    expect(abandonedBySelf({ token: "other-context", incarnation: current, lockRegistryId: "other" })).toBe(false)
    holdLockToken("held")
    try {
      expect(abandonedBySelf({ token: "held", incarnation: current, lockRegistryId })).toBe(false)
    } finally {
      dropLockToken("held")
    }
    expect(abandonedBySelf({ token: "other-start", lockRegistryId, incarnation: { ...current, startId: `${current.startId}-other` } })).toBe(false)
    expect(abandonedBySelf({ token: "other-pid", lockRegistryId, incarnation: { ...current, pid: current.pid + 1 } })).toBe(false)
  })

  it("are held while a lifecycle operation runs, then dropped", async () => {
    const storeDir = makeRoot("lifecycle")
    let owner: LockOwner | undefined
    await reconcile([], {
      storeDir,
      pinProvider: () => {
        owner = JSON.parse(readFileSync(join(storeDir, "session-gc.json.lock"), "utf8").split("\n", 1)[0]!) as LockOwner
        expect(lockTokenIsHeld(owner.token)).toBe(true)
        return []
      },
    })
    expect(owner).toBeDefined()
    expect(lockTokenIsHeld(owner!.token)).toBe(false)
  })
})
