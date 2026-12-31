import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { closeStoreDatabase } from "../../proxy/session/storeDatabase"
import { abandonFork, getTranscriptResourceKey, prepareFork, readSessionGcSnapshot, runGc } from "../../proxy/sessionLifecycle"

const [, , oldNode, newNode, scenario] = process.argv
assert(oldNode && newNode, "expected two private Node executable paths")
assert(scenario === "pruned" || scenario === "broken" || scenario === "broken-no-other" || scenario === "both-broken"
  || scenario === "non-executable" || scenario === "search-denied", "expected a Node rotation scenario")
const root = process.cwd()
const storeDir = join(root, "sessions")
const configDir = join(root, "profile")
const projectDir = join(root, "project")
const transcriptsDir = join(configDir, "projects", projectDir.replace(/[^a-zA-Z0-9]/g, "-"))
const nodeLink = join(root, "bin", "node")
const sweepTime = 10_000
const retryBaseMs = 1_000
const options = { storeDir, now: () => sweepTime, retiredGraceMs: 0, retryBaseMs, deletionTimeoutMs: 5_000 }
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
  const outcome = {
    gc, fileExists: existsSync(transcript.file), state: record?.state, attempts: record?.attempts,
    nextAttemptAt: record?.nextAttemptAt, lastError: record?.lastError,
  }
  console.log(`${phase}: ${JSON.stringify(outcome)}`)
  return outcome
}

function assertDeleted(outcome: Awaited<ReturnType<typeof sweepTranscript>>, phase: string) {
  assert.deepEqual(outcome, {
    gc: { deleted: 1, notFound: 0, failed: 0, deferred: 0 },
    fileExists: false,
    state: "deleted",
    attempts: 0,
    nextAttemptAt: undefined,
    lastError: undefined,
  }, `${phase}: GC must delete the exact SDK transcript and persist its tombstone`)
}

function assertPermissionFailure(outcome: Awaited<ReturnType<typeof sweepTranscript>>, transcript: ReturnType<typeof writeTranscript>) {
  const { gc, state, attempts, nextAttemptAt, lastError } = outcome
  assert.deepEqual(gc, { deleted: 0, notFound: 0, failed: 1, deferred: 1 })
  assert.equal(state, "retired")
  assert.equal(attempts, 1)
  assert.equal(nextAttemptAt, sweepTime + retryBaseMs)
  assert.equal(readFileSync(transcript.file, "utf8"), transcript.content)
  assert.match(lastError ?? "", /\bEACCES\b/, "the journal must keep the permission error")
}

const launches = join(root, "broken-launches")

/** What Homebrew leaves of an old Node once a library it needs is gone: it starts, says so and aborts. */
function breakNode(path: string, answersLookup: boolean) {
  unlinkSync(path)
  writeFileSync(path, `#!/bin/sh
if [ "$1" = "-p" ]; then ${answersLookup ? `echo "${path}"; exit 0` : "kill -ABRT $$"}; fi
echo "${path}" >> "${launches}"
echo "Library not loaded: libsimdjson.39.dylib" >&2
kill -ABRT $$
`, { mode: 0o755 })
}

const brokenLaunches = () => readFileSync(launches, "utf8").trim().split("\n")

function assertLaunchFailure(outcome: Awaited<ReturnType<typeof sweepTranscript>>, transcript: ReturnType<typeof writeTranscript>) {
  assert.deepEqual(outcome.gc, { deleted: 0, notFound: 0, failed: 1, deferred: 1 })
  assert.equal(outcome.state, "retired")
  assert.equal(outcome.attempts, 1, "both starts belong to one attempt")
  assert.equal(readFileSync(transcript.file, "utf8"), transcript.content)
}

try {
  const first = writeTranscript()
  const second = writeTranscript()
  assertNodeOnPath(oldNode)
  assertDeleted(await sweepTranscript(first, "Before rotation"), "Before rotation")
  assert(existsSync(second.file), "the first sweep must leave the second fixture in place")

  if (scenario !== "broken-no-other") {
    const pendingLink = `${nodeLink}.next`
    symlinkSync(newNode, pendingLink)
    renameSync(pendingLink, nodeLink)
    assertNodeOnPath(newNode)
  }

  switch (scenario) {
    case "pruned": {
      unlinkSync(oldNode)
      assertDeleted(await sweepTranscript(second, "After rotation and prune"), "After rotation and prune")
      break
    }
    case "broken": {
      breakNode(oldNode, false)
      const third = writeTranscript()
      assertDeleted(await sweepTranscript(second, "After breaking the cached Node"), "After breaking the cached Node")
      assert.deepEqual(brokenLaunches(), [oldNode])
      assertDeleted(await sweepTranscript(third, "The sweep after that"), "The sweep after that")
      assert.deepEqual(brokenLaunches(), [oldNode], "the broken Node must stay forgotten")
      break
    }
    case "broken-no-other": {
      breakNode(oldNode, true)
      assertLaunchFailure(await sweepTranscript(second, "After breaking the only Node"), second)
      assert.deepEqual(brokenLaunches(), [oldNode])
      break
    }
    case "both-broken": {
      breakNode(oldNode, false)
      breakNode(newNode, true)
      assertLaunchFailure(await sweepTranscript(second, "After breaking both"), second)
      assert.deepEqual(brokenLaunches(), [oldNode, newNode])
      break
    }
    case "non-executable": {
      unlinkSync(oldNode)
      writeFileSync(oldNode, "not executable\n", { mode: 0o600 })
      assertPermissionFailure(await sweepTranscript(second, "After replacing cached Node with a non-executable file"), second)
      break
    }
    case "search-denied": {
      const directory = dirname(oldNode)
      chmodSync(directory, statSync(directory).mode & 0o7666)
      assert.throws(() => statSync(oldNode), { code: "EACCES" })
      assertPermissionFailure(await sweepTranscript(second, "After denying search in the cached Node directory"), second)
      break
    }
    default: {
      const unreachable: never = scenario
      throw new TypeError(`unexpected Node rotation scenario: ${unreachable}`)
    }
  }
} finally {
  await closeStoreDatabase(storeDir)
}
