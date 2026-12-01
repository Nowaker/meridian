import { spawnSync } from "node:child_process"
import { mkdir, readFile, readlink, rename, writeFile } from "node:fs/promises"
import { networkInterfaces } from "node:os"
import { join } from "node:path"
import { clearTimeout, setTimeout } from "node:timers"
import { settleAuthLifecycleWrites } from "../../../src/proxy/authLifecycle"
import { isExpiredTokenError } from "../../../src/proxy/errors"
import { createPlatformCredentialStore, ensureFreshToken, refreshOAuthToken } from "../../../src/proxy/tokenRefresh"
import type { CredentialsFile } from "../../../src/proxy/tokenRefresh"
import { cli, currentLock, filePresent, legacyLock, nativeContended, ownerFile, profile, recover, sdkChild, tryFixtureLease, waitForWitness } from "./refresh-writer-cases"
import type { ChildOutcome } from "./refresh-writer-cases"
import { runManagedRoute, syntheticMessageReply } from "./refresh-writer-route"

const credentialFile = join(profile, ".credentials.json")
const tokenPath = "/v1/oauth/token"
const scopes = ["user:profile", "user:inference"]
const variants = ["initial", "earlier", "later"] as const
type Variant = typeof variants[number]
const modes = ["real", "controlled", "cli-first", "meridian-first", "meridian-first-legacy", "native-stale", "native-dead", "access-only-shape", "access-only-route"] as const
type Mode = typeof modes[number]

function state(variant: Variant, expiresAt: number): CredentialsFile {
  return { claudeAiOauth: {
    accessToken: `sk-ant-oat01-fixture-${variant}`,
    refreshToken: `sk-ant-ort01-fixture-${variant}`,
    expiresAt, scopes, subscriptionType: "max", rateLimitTier: "default_claude_max_5x",
    planCheckedAt: Date.now(),
  } }
}

function reply(variant: "earlier" | "later"): Response {
  const oauth = state(variant, 0).claudeAiOauth
  return Response.json({
    access_token: oauth.accessToken, refresh_token: oauth.refreshToken,
    expires_in: 3600, scope: scopes.join(" "), token_type: "Bearer",
  })
}

async function initialGrantSent(request: Request): Promise<boolean> {
  const expected = state("initial", 1).claudeAiOauth.refreshToken
  if (request.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded")) {
    const body = new URLSearchParams(await request.text())
    return body.get("grant_type") === "refresh_token" && body.get("refresh_token") === expected
  }
  const body: unknown = await request.json()
  return typeof body === "object" && body !== null && "grant_type" in body && "refresh_token" in body
    && body.grant_type === "refresh_token" && body.refresh_token === expected
}

async function within<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([work, new Promise<undefined>(resolve => { timer = setTimeout(resolve, ms) })])
  } finally {
    clearTimeout(timer)
  }
}

async function run(mode: Mode): Promise<number> {
  const netns = await readlink("/proc/self/ns/net")
  if (process.env.FIXTURE_SANDBOX_NETNS !== netns || process.env.HOME !== "/home/fixture"
    || Object.keys(networkInterfaces()).some(name => name !== "lo")) {
    console.log("fixture-isolation-missing")
    return 11
  }

  await mkdir(profile, { mode: 0o700 })
  await writeFile(credentialFile, JSON.stringify(state("initial", mode === "access-only-route" ? Date.now() + 3_600_000 : 1)), { mode: 0o600, flag: "wx" })
  if (mode !== "controlled") {
    const version = spawnSync(cli, ["--version"], {
      cwd: "/home/fixture", env: { ...process.env, CLAUDE_CONFIG_DIR: profile },
      encoding: "utf8", timeout: 3_000,
    })
    if (version.status !== 0 || !/^2\.1\.322\b/.test(version.stdout)) {
      console.log("pinned-cli-version-unverified")
      return 11
    }
    console.log("pinned-cli-version-verified")
  }

  const store = createPlatformCredentialStore({ claudeConfigDir: profile })
  async function storedVariant(): Promise<Variant | "other"> {
    const oauth = (await store.read())?.claudeAiOauth
    return variants.find(variant => {
      const candidate = state(variant, 0).claudeAiOauth
      return candidate.accessToken === oauth?.accessToken && candidate.refreshToken === oauth.refreshToken
    }) ?? "other"
  }

  const firstRequest = Promise.withResolvers<void>()
  const releaseEarlier = Promise.withResolvers<void>()
  let tokenRequests = 0
  let matchingRequests = 0
  let otherRequests = 0
  let deniedMessages = 0
  let acceptedMessages = 0
  using server = Bun.serve({
    hostname: "127.0.0.1", port: 443,
    tls: { key: await readFile("/tmp/fixture.key"), cert: await readFile("/tmp/fixture.crt") },
    async fetch(request) {
      const path = new URL(request.url).pathname
      if (request.method === "POST" && path === tokenPath) {
        const ordinal = ++tokenRequests
        if (!(await initialGrantSent(request))) return new Response(null, { status: 400 })
        matchingRequests++
        if (ordinal === 1) {
          const earlierReply = reply("earlier")
          firstRequest.resolve()
          await releaseEarlier.promise
          return earlierReply
        }
        if (ordinal === 2) return reply("later")
        return new Response(null, { status: 409 })
      }
      otherRequests++
      if ((mode === "access-only-shape" || mode === "access-only-route") && path === "/v1/messages") {
        if (mode === "access-only-route" && request.headers.get("authorization") === `Bearer ${state("earlier", 1).claudeAiOauth.accessToken}`) {
          acceptedMessages++
          return syntheticMessageReply()
        }
        if (request.headers.get("authorization") === `Bearer ${state("initial", 1).claudeAiOauth.accessToken}`) deniedMessages++
        return Response.json({ type: "error", error: { type: "authentication_error", message: "OAuth token has expired" } }, { status: 401 })
      }
      if (path === "/api/oauth/profile") {
        return Response.json({ organization: { organization_type: "claude_max", rate_limit_tier: "default_claude_max_5x" } })
      }
      return Response.json({ type: "error", error: { type: "invalid_request_error", message: "Fixture finished." } }, { status: 400 })
    },
    error() { return new Response(null, { status: 500 }) },
  })
  void server

  const initialOnDisk = await storedVariant()
  const firstArrived = () => within(firstRequest.promise.then(() => true), 3_000)
  const release = releaseEarlier.resolve
  const locksCleared = async () => !await filePresent(currentLock) && !await filePresent(legacyLock) && !await filePresent(ownerFile)

  if (mode === "access-only-route") {
    release()
    const delivered = await runManagedRoute()
    const final = await storedVariant()
    const passed = delivered && deniedMessages > 0 && acceptedMessages === 1 && tokenRequests === 1
      && matchingRequests === 1 && final === "earlier" && await locksCleared()
    console.log(`mode=${mode} denied_messages=${deniedMessages} accepted_messages=${acceptedMessages} token_requests=${tokenRequests} final=${final} result=${passed ? "renewed-once" : "inconclusive"}`)
    return passed ? 0 : 11
  }

  if (mode === "access-only-shape") {
    let authAssistant = 0
    let authResult = 0
    let authThrown = 0
    const emptyRoot = "/home/fixture/empty"
    await mkdir(emptyRoot, { mode: 0o700 })
    const child = sdkChild("plain", {
      env: { CLAUDE_SECURESTORAGE_CONFIG_DIR: emptyRoot, CLAUDE_CODE_OAUTH_TOKEN: state("initial", 1).claudeAiOauth.accessToken },
      observe(message) {
        if (message.type === "assistant" && message.error === "authentication_failed") authAssistant++
        if (message.type === "result" && "errors" in message && message.errors.some(isExpiredTokenError)) authResult++
      },
      rejection(message) { if (isExpiredTokenError(message)) authThrown++ },
    })
    const outcome = await child.outcome
    console.log(`mode=${mode} child=${outcome} denied_messages=${deniedMessages} auth_assistant=${authAssistant} auth_result=${authResult} auth_thrown=${authThrown} token_requests=${tokenRequests}`)
    return deniedMessages > 0 && tokenRequests === 0 && await storedVariant() === "initial" ? 0 : 11
  }

  async function ordered(): Promise<number> {
    let blocked = false
    let bothNativeLocks = false
    let refreshSucceeded = false
    let childOutcome: ChildOutcome
    if (mode === "cli-first") {
      const child = sdkChild()
      try {
        if (await firstArrived()) {
          bothNativeLocks = await filePresent(currentLock) && await filePresent(legacyLock)
          const waiting = async (): Promise<boolean> => {
            let releaseLease: (() => void) | undefined
            const acquired = await waitForWitness(async () => {
              releaseLease = tryFixtureLease([currentLock, legacyLock])
              blocked ||= !releaseLease
              return releaseLease !== undefined
            })
            if (!acquired || !releaseLease) return false
            try { return await ensureFreshToken(store) }
            finally { releaseLease() }
          }
          const meridian = waiting()
          release()
          refreshSucceeded = await meridian
        }
      } finally { release() }
      childOutcome = await child.outcome
    } else {
      const paths = mode === "meridian-first-legacy" ? [legacyLock] : [currentLock, legacyLock]
      const releaseLease = tryFixtureLease(paths)
      if (!releaseLease) return 11
      const meridian = ensureFreshToken(store)
      const child = await firstArrived() ? sdkChild("trace") : undefined
      try { if (child) blocked = await nativeContended(paths[0] ?? currentLock) }
      finally {
        release()
        try { refreshSucceeded = await meridian }
        finally { releaseLease() }
      }
      childOutcome = await child?.outcome ?? "failed"
    }
    const final = await storedVariant()
    await settleAuthLifecycleWrites()
    const locksClear = await locksCleared()
    const passed = blocked && (mode !== "cli-first" || bothNativeLocks) && childOutcome !== "timeout"
      && refreshSucceeded && tokenRequests === 1 && matchingRequests === 1 && final === "earlier" && locksClear
    console.log(`mode=${mode} controlled_meridian_lease=true contender_blocked=${blocked} native_locks_witnessed=${bothNativeLocks} token_requests=${tokenRequests} matching_requests=${matchingRequests} final=${final} locks_clear=${locksClear} child=${childOutcome} result=${passed ? "preserved" : "inconclusive"}`)
    return passed ? 0 : 11
  }

  if (mode === "native-stale" || mode === "native-dead") {
    return await recover(mode, { firstArrived, release, storedVariant, locksCleared, counts: () => ({ tokenRequests, matchingRequests }) })
  }
  if (mode !== "real" && mode !== "controlled") return await ordered()
  const refresh = refreshOAuthToken(store)
  let externalOnDisk: Variant | "other" = "other"
  let boundary: "settled" | "failed" | "timeout" | "not-run" = "not-run"
  try {
    const arrived = await firstArrived()
    if (arrived && initialOnDisk === "initial") {
      if (mode === "real") {
        boundary = await sdkChild().outcome
      } else {
        const stagedFile = join(profile, ".credentials.next")
        await writeFile(stagedFile, JSON.stringify(state("later", Date.now() + 3_600_000)), { mode: 0o600 })
        await rename(stagedFile, credentialFile)
        boundary = "settled"
      }
      externalOnDisk = await storedVariant()
    }
  } finally {
    release()
  }

  const refreshSucceeded = await refresh
  const finalOnDisk = await storedVariant()
  await settleAuthLifecycleWrites()
  const expectedRequests = mode === "real" ? 2 : 1
  const witnessed = tokenRequests === expectedRequests && matchingRequests === expectedRequests
    && initialOnDisk === "initial" && externalOnDisk === "later"
  const result = !witnessed ? "inconclusive"
    : finalOnDisk === "later" ? "preserved"
    : refreshSucceeded && finalOnDisk === "earlier" ? "overwrite"
    : "inconclusive"
  console.log(`mode=${mode} token_requests=${tokenRequests} matching_requests=${matchingRequests} other_requests=${otherRequests}`)
  console.log(`writer=${boundary} initial=${initialOnDisk} external=${externalOnDisk} final=${finalOnDisk} refresh_succeeded=${refreshSucceeded} result=${result}`)
  return result === "overwrite" ? 10 : result === "preserved" ? 0 : 11
}

const mode = modes.find(candidate => candidate === process.env.FIXTURE_MODE)
if (mode === undefined) {
  console.log("fixture-mode-invalid")
  process.exitCode = 11
} else {
  try {
    process.exitCode = await run(mode)
  } catch { // no-excuse-ok: catch
    console.log("fixture-runtime-failed")
    process.exitCode = 11
  }
}
