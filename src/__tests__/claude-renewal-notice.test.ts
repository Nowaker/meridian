import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test"
import { AsyncLocalStorage } from "node:async_hooks"
import { EventEmitter, once } from "node:events"
import { existsSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { withClaudeLogContext } from "../logger"
import { settleAuthLifecycleWrites } from "../proxy/authLifecycle"
import { createPlatformCredentialStore, ensureFreshToken, refreshOAuthToken, resetInflightRefresh, setCredentialStorePlatformForTests } from "../proxy/tokenRefresh"
import { installLoggerMock, setLoggerMock } from "./loggerMock"

const HELPER = "MERIDIAN_CLAUDE_ACCESS_REFRESH_HELPER"
const READONLY = "MERIDIAN_CREDENTIALS_READONLY"
const TOKEN_URL = "https://platform.claude.com/v1/oauth/token"
const PROFILE_URL = "https://api.anthropic.com/api/oauth/profile"
const OLD_ACCESS = "synthetic-original-access"
const NEW_ACCESS = "synthetic-replacement-access"
const NEW_GRANT = "synthetic-replacement-grant"
const QUIET_MS = 250
const RECEIPT_TIMEOUT_MS = 3_000
const originalFetch = globalThis.fetch

describe.skipIf(process.platform === "win32")("Claude renewal notice through the local helper", () => {
  let root: string
  let store: ReturnType<typeof createPlatformCredentialStore>
  let savedEnv: readonly [string | undefined, string | undefined]
  const diagnostics: unknown[] = []
  const diagnosticEvents = new EventEmitter()
  const logContext = new AsyncLocalStorage<unknown>()
  installLoggerMock(() => ({
    withClaudeLogContext: (context, run) => logContext.run(context, run),
    claudeLog: (event: string, fields: Record<string, unknown>) => {
      if (event !== "token_refresh.renewal_notice_failed") return
      const context = logContext.getStore()
      diagnostics.push({ ...(typeof context === "object" ? context : {}), ...fields })
      diagnosticEvents.emit("failure")
    },
  }))
  afterAll(() => setLoggerMock(() => ({})))

  function observe(check: () => boolean, timeout = RECEIPT_TIMEOUT_MS): Promise<boolean> {
    return new Promise((resolve, reject) => {
      const watcher = watch(root, () => {
        if (check()) finish(true)
      })
      const timer = setTimeout(() => finish(check()), timeout)
      function finish(result: boolean) {
        clearTimeout(timer)
        watcher.close()
        resolve(result)
      }
      watcher.once("error", error => {
        clearTimeout(timer)
        watcher.close()
        reject(error)
      })
      if (check()) finish(true)
    })
  }

  const file = (name: string) => join(root, name)
  const wasCalled = () => existsSync(file("calls"))

  function stubFetch(route: (url: string) => Response) {
    const calls: string[] = []
    globalThis.fetch = Object.assign(async (url: string | URL | Request) => {
      const target = String(url)
      calls.push(target)
      return route(target)
    }, { preconnect: originalFetch.preconnect })
    return calls
  }

  function tokenReply(access = NEW_ACCESS) {
    return Response.json({ access_token: access, refresh_token: NEW_GRANT, expires_in: 3_600 })
  }

  function serveToken(access = NEW_ACCESS) {
    return stubFetch(url => {
      if (url !== TOKEN_URL) throw new Error("Unexpected synthetic test fetch")
      return tokenReply(access)
    })
  }

  beforeEach(async () => {
    diagnostics.length = 0
    root = mkdtempSync(join(tmpdir(), "meridian-claude-renewal-notice-"))
    savedEnv = [process.env[HELPER], process.env[READONLY]]
    process.env[HELPER] = file("renewal helper")
    process.env[READONLY] = "0"
    setCredentialStorePlatformForTests("linux")
    store = createPlatformCredentialStore({ claudeConfigDir: root })
    await store.write({ claudeAiOauth: {
      accessToken: OLD_ACCESS, refreshToken: "synthetic-original-grant", expiresAt: Date.now() + 3_600_000,
      subscriptionType: "max", rateLimitTier: "default_claude_max_5x", planCheckedAt: Date.now(),
    } })
    serveToken()
    writeFileSync(file("renewal helper"), `#!/bin/sh
root=\${0%/*}
printf '%s\n' "$$" >> "$root/calls"
if [ -f "$root/refuse" ]; then
  /bin/rm "$root/refuse"
  printf '%s\n' '${NEW_ACCESS}'
  printf '%s\n' '${NEW_GRANT}' >&2
  exit 17
fi
if [ -f "$root/stall" ]; then
  if [ ! -f "$root/stalled" ]; then
    trap '' TERM
    printf '%s\n' "$$" > "$root/pid.tmp"
    /bin/mv "$root/pid.tmp" "$root/stalled"
    exec /bin/sleep 30
  fi
  read -r first < "$root/stalled"
  if kill -0 "$first" 2>/dev/null; then
    : > "$root/overlap"
  fi
fi
{
  printf '%s\n' "$#" "$@"
  if IFS= read -r input; then printf '%s\n' "$input"; fi
  /bin/cat "$root/.credentials.json"
} > "$root/receipt.$$"
/bin/mv "$root/receipt.$$" "$root/receipt"
`, { mode: 0o700 })
  })

  afterEach(async () => {
    resetInflightRefresh()
    await settleAuthLifecycleWrites()
    if (existsSync(file("stalled")) && (!existsSync(file("receipt")) || existsSync(file("overlap")))) {
      const pid = Number(readFileSync(file("stalled"), "utf8"))
      try {
        process.kill(pid, "SIGKILL")
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error
      }
    }
    globalThis.fetch = originalFetch
    setCredentialStorePlatformForTests(null)
    for (const [key, value] of [[HELPER, savedEnv[0]], [READONLY, savedEnv[1]]] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(root, { recursive: true, force: true })
  })

  it("lets the helper read the committed replacement with only renewed on argv and no stdin", async () => {
    const enteredWrite = Promise.withResolvers<void>()
    const releaseWrite = Promise.withResolvers<void>()
    const result = refreshOAuthToken({ ...store, async write(credentials) {
      enteredWrite.resolve()
      await releaseWrite.promise
      return store.write(credentials)
    } })
    try {
      await enteredWrite.promise
      expect(await observe(wasCalled, QUIET_MS)).toBe(false)
    } finally {
      releaseWrite.resolve()
    }

    expect(await result).toBe(true)
    expect(await observe(() => existsSync(file("receipt")))).toBe(true)
    const [count, action, snapshot, ...extra] = readFileSync(file("receipt"), "utf8").split("\n")
    expect([count, action, ...extra]).toEqual(["1", "renewed"])
    if (!snapshot) throw new Error("Helper did not read the synthetic credential")
    expect(JSON.parse(snapshot)).toMatchObject({ claudeAiOauth: { accessToken: NEW_ACCESS, refreshToken: NEW_GRANT } })
  })

  for (const kind of ["provider refusal", "write failure", "read-only mode", "unchanged bearer"] as const) {
    it(`does not notify after ${kind}`, async () => {
      const target = kind === "write failure" ? { ...store, async write() { return false } } : store
      if (kind === "provider refusal") stubFetch(() => new Response(null, { status: 503 }))
      if (kind === "read-only mode") process.env[READONLY] = "1"
      if (kind === "unchanged bearer") serveToken(OLD_ACCESS)

      // A failed write leaves the renewal held in memory, so it counts as renewed but is not announced yet.
      expect(await refreshOAuthToken(target)).toBe(kind === "unchanged bearer" || kind === "write failure")

      expect(JSON.parse(readFileSync(file(".credentials.json"), "utf8")).claudeAiOauth).toMatchObject({
        accessToken: OLD_ACCESS, refreshToken: kind === "unchanged bearer" ? NEW_GRANT : "synthetic-original-grant",
      })
      expect(await observe(wasCalled, QUIET_MS)).toBe(false)
    })
  }

  it("does not notify when the guarded writer persists only plan changes", async () => {
    const initial = await store.read()
    if (!initial) throw new Error("Missing synthetic credential")
    await store.write({ ...initial, claudeAiOauth: { ...initial.claudeAiOauth, planCheckedAt: 0 } })
    const calls = stubFetch(url => {
      if (url !== PROFILE_URL) throw new Error("Unexpected synthetic test fetch")
      return Response.json({ organization: { organization_type: "claude_max", rate_limit_tier: "default_claude_max_20x" } })
    })

    expect(await ensureFreshToken(store, undefined, true)).toBe(true)

    expect(calls).toEqual([PROFILE_URL])
    expect((await store.read())?.claudeAiOauth).toMatchObject({ accessToken: OLD_ACCESS, rateLimitTier: "default_claude_max_20x" })
    expect(await observe(wasCalled, QUIET_MS)).toBe(false)
  })

  it("ignores a relative helper path without affecting refresh", async () => {
    process.env[HELPER] = relative(process.cwd(), file("renewal helper"))

    expect(await refreshOAuthToken(store)).toBe(true)

    expect(await observe(wasCalled, QUIET_MS)).toBe(false)
  })

  for (const reason of ["spawn_failed", "exit_failed"] as const) {
    it(`reports only ${reason} and still dispatches a later renewal`, async () => {
      if (reason === "spawn_failed") process.env[HELPER] = file("missing helper")
      else writeFileSync(file("refuse"), "")
      const deadline = performance.now() + RECEIPT_TIMEOUT_MS
      const failed = once(diagnosticEvents, "failure", { signal: AbortSignal.timeout(RECEIPT_TIMEOUT_MS) })
      const [refreshed] = await Promise.all([
        withClaudeLogContext({ profile: "synthetic-private-profile" }, () => refreshOAuthToken(store)),
        failed,
      ])
      expect(refreshed).toBe(true)
      expect((await store.read())?.claudeAiOauth.accessToken).toBe(NEW_ACCESS)

      process.env[HELPER] = file("renewal helper")
      serveToken("synthetic-later-access")
      expect(await refreshOAuthToken(store)).toBe(true)

      expect(await observe(() => existsSync(file("receipt")), deadline - performance.now())).toBe(true)
      expect(diagnostics).toEqual([{ reason }])
    })
  }

  it("times out and reaps a stuck helper without blocking renewals, then delivers one trailing notice", async () => {
    writeFileSync(file("stall"), "")
    const stalled = observe(() => existsSync(file("stalled")))
    expect(await refreshOAuthToken(store)).toBe(true)
    expect(await stalled).toBe(true)
    const stalledPid = Number(readFileSync(file("stalled"), "utf8"))
    expect(() => process.kill(stalledPid, 0)).not.toThrow()

    for (const access of ["synthetic-intermediate-access", "synthetic-latest-access"]) {
      serveToken(access)
      expect(await refreshOAuthToken(store)).toBe(true)
    }

    expect(await observe(() => existsSync(file("receipt")))).toBe(true)
    const countCalls = () => readFileSync(file("calls"), "utf8").trim().split("\n").length
    expect(await observe(() => countCalls() > 2, QUIET_MS)).toBe(false)
    expect(countCalls()).toBe(2)
    expect(existsSync(file("overlap"))).toBe(false)
    expect(diagnostics).toEqual([{ reason: "timeout" }])
    const snapshot = readFileSync(file("receipt"), "utf8").split("\n")[2]
    if (!snapshot) throw new Error("Trailing helper did not read the synthetic credential")
    expect(JSON.parse(snapshot)).toMatchObject({ claudeAiOauth: { accessToken: "synthetic-latest-access" } })
  })
})
