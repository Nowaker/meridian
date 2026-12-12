import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { closeStoreDatabase } from "../../proxy/session/storeDatabase"
import { abandonFork, getTranscriptResourceKey, prepareFork, readSessionGcSnapshot, runGc } from "../../proxy/sessionLifecycle"

const [, , oldNode, newNode, scenario] = process.argv
assert(oldNode && newNode, "expected two private Node executable paths")
assert(scenario === "pruned" || scenario === "non-executable", "expected a Node rotation scenario")
const root = process.cwd()
const storeDir = join(root, "sessions")
const configDir = join(root, "profile")
const projectDir = join(root, "project")
const transcriptsDir = join(configDir, "projects", projectDir.replace(/[^a-zA-Z0-9]/g, "-"))
const nodeLink = join(root, "bin", "node")
const options = { storeDir, retiredGraceMs: 0, deletionTimeoutMs: 5_000 }
mkdirSync(projectDir)
mkdirSync(transcriptsDir, { recursive: true })

function writeTranscript() {
  const sessionId = randomUUID()
  const file = join(transcriptsDir, `${sessionId}.jsonl`)
  const content = `${JSON.stringify({ type: "user", sessionId, message: { role: "user", content: "orphan" } })}\n`
  writeFileSync(file, content)
  return { file, content, locator: { sessionId, configDir, projectDir } }
}

function assertNodeOnPath(expectedPath: string) {
  const probe = spawnSync("node", ["-p", "process.execPath"], { encoding: "utf8", timeout: 5_000 })
  assert.ifError(probe.error)
  assert.equal(probe.status, 0, probe.stderr)
  assert.equal(probe.stdout.trim(), expectedPath, "PATH must select the expected Node executable")
}

async function sweepTranscript(transcript: ReturnType<typeof writeTranscript>, phase: string) {
  const locator = await prepareFork(transcript.locator, options)
  await abandonFork(locator, options)
  const gc = await runGc([], options)
  assert(existsSync(join(storeDir, "sessions.db")), "GC must use the fork's sessions.db")
  await closeStoreDatabase(storeDir)
  const record = readSessionGcSnapshot(storeDir).resources[getTranscriptResourceKey(locator)]
  const outcome = { gc, fileExists: existsSync(transcript.file), state: record?.state, lastError: record?.lastError }
  console.log(`${phase}: ${JSON.stringify(outcome)}`)
  return outcome
}

function assertDeleted(outcome: Awaited<ReturnType<typeof sweepTranscript>>, phase: string) {
  assert.deepEqual(outcome, {
    gc: { deleted: 1, notFound: 0, failed: 0, deferred: 0 },
    fileExists: false,
    state: "deleted",
    lastError: undefined,
  }, `${phase}: GC must delete the exact SDK transcript and persist its tombstone`)
}

try {
  const first = writeTranscript()
  const second = writeTranscript()
  assertNodeOnPath(oldNode)
  assertDeleted(await sweepTranscript(first, "Before rotation"), "Before rotation")
  assert(existsSync(second.file), "the first sweep must leave the second fixture in place")

  const pendingLink = `${nodeLink}.next`
  symlinkSync(newNode, pendingLink)
  renameSync(pendingLink, nodeLink)
  unlinkSync(oldNode)
  assertNodeOnPath(newNode)

  if (scenario === "pruned") {
    assertDeleted(await sweepTranscript(second, "After rotation and prune"), "After rotation and prune")
  } else {
    writeFileSync(oldNode, "not executable\n", { mode: 0o600 })
    const { gc, state, lastError } = await sweepTranscript(second, "After replacing cached Node with a non-executable file")
    assert.deepEqual(gc, { deleted: 0, notFound: 0, failed: 1, deferred: 1 })
    assert.equal(state, "retired")
    assert.equal(readFileSync(second.file, "utf8"), second.content)
    assert.match(lastError ?? "", /\bEACCES\b/, "the journal must keep the spawn errno rather than a generic no-PID failure")
  }
} finally {
  await closeStoreDatabase(storeDir)
}
