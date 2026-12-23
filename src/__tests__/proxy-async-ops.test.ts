import { installModelsMock, syntheticClaudeBoundary } from "./modelsMock"
installModelsMock(() => syntheticClaudeBoundary)
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import type { ProfileConfig } from "../proxy/profiles"
import type { CredentialStore } from "../proxy/tokenRefresh"
import { DEFAULT_PROXY_CONFIG, type ProxyInstance } from "../proxy/types"

const { createProxyServer, startProxyServer } = await import("../proxy/server")
const { runCli } = await import("../../bin/cli")
const { enableDiskProfileDiscovery, invalidateDiskProfileCache, resetDiskProfileDiscovery } = await import("../proxy/profiles")
const tokens = await import("../proxy/tokenRefresh")
const { setCredentialStorePlatformForTests } = tokens
const models = await import("../proxy/models")

const stubStart = (onStart: () => void) => async (): Promise<ProxyInstance> => {
  onStart()
  return { server: createServer(), config: DEFAULT_PROXY_CONFIG, close: async () => {} }
}

describe("proxy async ops", () => {
  const originalConfigDir = process.env.MERIDIAN_CONFIG_DIR
  let configDir: string

  beforeEach(() => {
    configDir = mkdtempSync(join(tmpdir(), "meridian-async-ops-"))
    process.env.MERIDIAN_CONFIG_DIR = configDir
    invalidateDiskProfileCache()
  })

  afterEach(() => {
    if (originalConfigDir === undefined) delete process.env.MERIDIAN_CONFIG_DIR
    else process.env.MERIDIAN_CONFIG_DIR = originalConfigDir
    resetDiskProfileDiscovery()
    invalidateDiskProfileCache()
    rmSync(configDir, { recursive: true, force: true })
  })

  it("starts server with async executable resolution", async () => {
    const proxyA = await startProxyServer({ port: 0, host: "127.0.0.1" })
    const proxyB = await startProxyServer({ port: 0, host: "127.0.0.1" })

    const firstClose = proxyA.close()
    const repeatedClose = proxyA.close()
    expect(repeatedClose).toBe(firstClose)
    await Promise.all([firstClose, repeatedClose])
    await proxyA.close()
    await proxyB.close()

    expect(typeof proxyA.server.keepAliveTimeout).toBe("number")
    expect(typeof proxyB.server.keepAliveTimeout).toBe("number")
  })

  it("serves async health endpoint with correct response schema", async () => {
    const { app } = createProxyServer({ port: 0, host: "127.0.0.1" })
    const response = await app.fetch(new Request("http://localhost/health"))
    const body = await response.json() as any

    expect(typeof body.status).toBe("string")
    expect(body.backend).toBe("claude")
    expect(typeof body.version).toBe("string")
    expect(["healthy", "degraded", "unhealthy"]).toContain(body.status)

    if (body.status === "healthy") {
      expect(typeof body.mode).toBe("string")
      expect(typeof body.auth.loggedIn).toBe("boolean")
      expect(body.auth.loggedIn).toBe(true)
      // claudeExecutable is present when the resolver has run (lazy init —
      // populated on the first SDK call or eager by startProxyServer). When
      // present it carries the resolved path + which step produced it
      // (added in #478 follow-up so users can self-diagnose "wrong claude
      // got picked"). Accept either shape so this test is independent of
      // whether a sibling test already triggered resolution in the same
      // process.
      const expectedKeys = ["auth", "backend", "build", "claudeLogins", "mode", "plugin", "status", "upstream", "version"]
      expect(typeof body.claudeLogins.profiles).toBe("number")
      expect(Array.isArray(body.claudeLogins.dead)).toBe(true)
      // Only while some, not all, profiles' logins are dead.
      if (body.warning !== undefined) expectedKeys.push("warning")
      if (body.claudeExecutable !== undefined) {
        expect(typeof body.claudeExecutable.path).toBe("string")
        expect([
          "env",
          "bundled",
          "platform-package",
          "path-lookup",
          "legacy-cli-js",
        ]).toContain(body.claudeExecutable.source)
        expectedKeys.push("claudeExecutable")
      }
      expect(Object.keys(body).sort()).toEqual(expectedKeys.sort())
    }

    if (body.status === "unhealthy") {
      expect(typeof body.error).toBe("string")
      expect(body.auth.loggedIn).toBe(false)
      expect(Object.keys(body).sort()).toEqual(["auth", "backend", "build", "error", "status", "upstream", "version"])
    }

    if (body.status === "degraded") {
      expect(typeof body.mode).toBe("string")
      expect(typeof body.error).toBe("string")
      expect(Object.keys(body).sort()).toEqual(["backend", "build", "error", "mode", "status", "upstream", "version"])
    }

    expect(response.status).toBe(body.status === "unhealthy" ? 503 : 200)
  })

  // "returns degraded health when auth status is null" moved to
  // proxy-health-degraded.test.ts — needs mock.module before server import

  it("keeps CLI missing-binary warning behavior", async () => {
    const warn = spyOn(console, "error").mockImplementation(() => {})
    let startCalled = 0
    try {
      await runCli(stubStart(() => { startCalled++ }), async () => { throw new Error("spawn ENOENT") })
      expect(startCalled).toBe(1)
      const stderr = warn.mock.calls.flat().join("\n")
      expect(stderr).toContain("Could not verify Claude auth status")
      expect(stderr).not.toContain("claude login")
    } finally {
      warn.mockRestore()
    }
  })

  it.skipIf(process.platform === "win32").each([
    ["offline with a negative JSON answer", '{"loggedIn":false}', "API Error: Can't reach the API server (ENOTFOUND)", 1, "Cannot reach Claude provider", false],
    ["invalid status payload", '{"loggedIn":"false","subscriptionType":"max"}', "", 0, "Could not verify Claude auth status", false],
    ["explicit logout", '{"loggedIn":false}', "", 1, "Not logged in to Claude", true],
  ] as const)("handles CLI startup preflight for %s", async (_case, stdout, stderr, code, message, needsLogin) => {
    const executable = join(configDir, "fixture-claude")
    writeFileSync(executable, `#!/bin/sh\nprintf '%s\\n' '${stdout}'\nprintf '%s\\n' "${stderr}" >&2\nexit ${code}\n`, { mode: 0o700 })
    const resolver = spyOn(models, "resolveClaudeExecutableAsync").mockResolvedValue(executable)
    const originalClaudeDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = configDir
    setCredentialStorePlatformForTests("linux")
    const warn = spyOn(console, "error").mockImplementation(() => {})
    const stopped = new Error("CLI chose to exit")
    const exit = spyOn(process, "exit").mockImplementation(() => { throw stopped })
    let started = false
    try {
      await runCli(stubStart(() => { started = true })).catch(error => { if (error !== stopped) throw error })
      const warning = warn.mock.calls.flat().join("\n")
      expect(warning).toContain(message)
      expect(warning.includes("claude login")).toBe(needsLogin)
      expect(warning).not.toContain("ENOTFOUND")
      expect(exit).not.toHaveBeenCalled()
      expect(started).toBe(true)
    } finally {
      setCredentialStorePlatformForTests(null)
      if (originalClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
      else process.env.CLAUDE_CONFIG_DIR = originalClaudeDir
      exit.mockRestore()
      warn.mockRestore()
      resolver.mockRestore()
    }
  })

  it.skipIf(process.platform === "win32").each([0, 1])("serves unhealthy status and Profiles when Claude reports logout with exit %i", async (authExit) => {
    const claude = join(configDir, "claude")
    writeFileSync(claude, `#!/bin/sh
[ "$#" -eq 2 ] && [ "$1" = auth ] && [ "$2" = status ] || exit 2
printf '%s\\n' '{"loggedIn":false}'
exit ${authExit}
`, { mode: 0o700 })
    const preload = join(configDir, "file-credentials.ts")
    writeFileSync(preload, `import { setCredentialStorePlatformForTests } from ${JSON.stringify(new URL("../proxy/tokenRefresh.ts", import.meta.url).href)}
setCredentialStorePlatformForTests("linux")
`)
    const cli = join(import.meta.dir, "../../bin/cli.ts")
    const child = Bun.spawn([process.execPath, "--no-env-file", "--preload", preload, cli], {
      cwd: configDir,
      env: {
        HOME: configDir, PATH: "/usr/bin:/bin", CLAUDE_CONFIG_DIR: configDir,
        MERIDIAN_CONFIG_DIR: configDir, MERIDIAN_SESSION_DIR: join(configDir, "sessions"),
        MERIDIAN_CLAUDE_PATH: claude, MERIDIAN_CREDENTIALS_READONLY: "1", MERIDIAN_NO_UPDATE_CHECK: "1",
        MERIDIAN_HOST: "127.0.0.1", MERIDIAN_PORT: "0",
      },
      stdout: "pipe", stderr: "pipe", timeout: 10_000, killSignal: "SIGKILL",
    })
    const stderr = child.stderr.text()
    const stdout = child.stdout.pipeThrough(new TextDecoderStream()).getReader()
    let warnings: string
    try {
      let output = ""
      let origin: string | undefined
      while (!origin) {
        const { done, value } = await stdout.read()
        if (done) throw new Error(`Meridian exited before listening (exit ${await child.exited}):\n${await stderr}`)
        output += value
        origin = /^Meridian running at (http:\/\/127\.0\.0\.1:\d+)\r?\n/m.exec(output)?.[1]
      }
      const options = { redirect: "manual", signal: AbortSignal.timeout(6_000) } as const
      const health = await fetch(new URL("/health", origin), options)
      expect(health.status).toBe(503)
      expect(await health.json()).toMatchObject({ auth: { loggedIn: false } })

      const profiles = await fetch(new URL("/profiles", origin), options)
      expect(profiles.status).toBe(200)
      expect(profiles.headers.get("content-type")).toContain("text/html")
      await profiles.body?.cancel()
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
      await child.exited
      stdout.releaseLock()
      warnings = await stderr
    }
    expect(warnings).toContain("claude login")
    expect(warnings).not.toContain("Could not verify Claude auth status")
  }, 15_000)

  it("skips the CLI pre-flight auth check when profiles are configured", async () => {
    writeFileSync(join(configDir, "profiles.json"), JSON.stringify([{ id: "p", claudeConfigDir: join(configDir, "p") }]))

    let startCalled = 0
    let authChecks = 0
    await runCli(
      stubStart(() => { startCalled += 1 }),
      async () => {
        authChecks += 1
        return { stdout: JSON.stringify({ loggedIn: true, subscriptionType: "max" }) }
      },
    )

    expect(startCalled).toBe(1)
    expect(authChecks).toBe(0)
  })

  it("runs the CLI pre-flight auth check when a profile uses the default context", async () => {
    writeFileSync(join(configDir, "profiles.json"), JSON.stringify([{ id: "p", claudeConfigDir: join(configDir, "p") }, { id: "bare" }]))

    let startCalled = 0
    let authChecks = 0
    await runCli(
      stubStart(() => { startCalled += 1 }),
      async () => {
        authChecks += 1
        return { stdout: JSON.stringify({ loggedIn: true, subscriptionType: "max" }) }
      },
    )

    expect(startCalled).toBe(1)
    expect(authChecks).toBe(1)
  })

  it("keeps each profile's auth status warm, and the default context's only once no profile is left", async () => {
    const profileDir = join(configDir, "p")
    writeFileSync(join(configDir, "profiles.json"), JSON.stringify([{ id: "p", claudeConfigDir: profileDir }]))
    enableDiskProfileDiscovery()
    // File-backed stores, so the profile token refresh armed beside the
    // keepalive never reaches the macOS Keychain when its tick runs below.
    setCredentialStorePlatformForTests("linux")

    const authCalls: Array<[string | undefined, Record<string, string> | undefined]> = []
    const authSpy = spyOn(models, "getClaudeAuthStatusAsync").mockImplementation(async (profileId, envOverrides) => {
      authCalls.push([profileId, envOverrides])
      return null
    })
    const ticks: Array<() => void> = []
    const realSetInterval = globalThis.setInterval
    const intervalSpy = spyOn(globalThis, "setInterval").mockImplementation(((handler: () => void, ms?: number) => {
      if (ms === 45_000) ticks.push(handler)
      return realSetInterval(handler, ms)
    }) as typeof setInterval)

    let proxy: ProxyInstance | undefined
    try {
      proxy = await startProxyServer({ port: 0, host: "127.0.0.1" })
      intervalSpy.mockRestore()
      const tick = () => { authCalls.length = 0; for (const run of ticks) run() }

      tick()
      expect(authCalls).toEqual([["p", { CLAUDE_CONFIG_DIR: profileDir }]])

      writeFileSync(join(configDir, "profiles.json"), "[]")
      invalidateDiskProfileCache()
      tick()
      expect(authCalls).toEqual([[undefined, undefined]])
    } finally {
      intervalSpy.mockRestore()
      authSpy.mockRestore()
      setCredentialStorePlatformForTests(null)
      await proxy?.close()
    }
  })

  describe("default credential maintenance", () => {
    interface MaintenanceFixture {
      readonly reads: readonly string[]
      readonly schedulerStarts: ReadonlyArray<Parameters<typeof tokens.startBackgroundRefresh>>
      readonly renewalLeads: ReadonlyArray<number | undefined>
      readonly start: (profiles?: ProfileConfig[]) => Promise<void>
      readonly tick: () => Promise<void>
    }

    function writeProfiles(profiles: ProfileConfig[]): void {
      writeFileSync(join(configDir, "profiles.json"), JSON.stringify(profiles))
      invalidateDiskProfileCache()
    }

    async function observeMaintenance(
      platform: NodeJS.Platform,
      run: (fixture: MaintenanceFixture) => Promise<void>,
    ): Promise<void> {
      const reads: string[] = []
      const profileTicks: Array<() => void> = []
      const defaultDir = join(homedir(), ".claude")
      function storeFor(dir?: string): CredentialStore {
        const key = !dir || dir === defaultDir ? "bare" : "named"
        return {
          refreshKey: key,
          async read() { reads.push(key); return null },
          async write() { throw new Error("Maintenance fixture must not write credentials") },
        }
      }

      const realEnsure = tokens.ensureFreshToken
      const factory = spyOn(tokens, "createPlatformCredentialStore").mockImplementation(opts => storeFor(opts?.claudeConfigDir))
      const scheduler = spyOn(tokens, "startBackgroundRefresh").mockImplementation(() => undefined)
      const sweep = spyOn(tokens, "ensureFreshToken").mockImplementation((store = storeFor(), ...args) => realEnsure(store, ...args))
      const refuseNetwork = () => { throw new Error("Maintenance fixture must not fetch") }
      const network = spyOn(globalThis, "fetch").mockImplementation(Object.assign(refuseNetwork, { preconnect: refuseNetwork }))
      const setRealInterval = globalThis.setInterval
      const interval = spyOn(globalThis, "setInterval").mockImplementation((...[callback, delay, ...args]: Parameters<typeof setRealInterval>) => {
        if (delay === 45_000) profileTicks.push(() => callback(...args))
        return setRealInterval(callback, delay, ...args)
      })
      setCredentialStorePlatformForTests(platform)
      enableDiskProfileDiscovery()

      const proxies: ProxyInstance[] = []
      try {
        await run({
          reads,
          get schedulerStarts() { return scheduler.mock.calls },
          get renewalLeads() { return sweep.mock.calls.map(call => call[1]) },
          async start(profiles) {
            proxies.push(await startProxyServer({ port: 0, host: "127.0.0.1", silent: true, profiles }))
          },
          async tick() {
            reads.length = 0
            for (const tick of profileTicks) tick()
            await new Promise<void>(resolve => setImmediate(resolve))
          },
        })
        expect(network).not.toHaveBeenCalled()
      } finally {
        try { await Promise.all(proxies.map(proxy => proxy.close())) } finally {
          setCredentialStorePlatformForTests(null)
          interval.mockRestore()
          network.mockRestore()
          sweep.mockRestore()
          scheduler.mockRestore()
          factory.mockRestore()
        }
      }
    }

    it.each([
      { profile: "named", expected: "named" },
      { profile: "bare", expected: "bare" },
      { profile: "explicit default dir", expected: "bare" },
      { profile: "none", expected: "bare" },
    ] as const)("uses only the profile sweep at macOS startup with $profile profiles", async ({ profile, expected }) => {
      const dir = profile === "named" ? join(configDir, "named")
        : profile === "explicit default dir" ? join(homedir(), ".claude") : undefined
      writeProfiles(profile === "none" ? [] : [{ id: "p", claudeConfigDir: dir }])
      await observeMaintenance("darwin", async fixture => {
        await fixture.start()
        expect(fixture.reads).toEqual([expected])
        expect(fixture.schedulerStarts).toEqual([])
      })
    })

    it("renews a profile's token twenty minutes before it expires, ahead of the export's fifteen-minute check", async () => {
      await observeMaintenance("darwin", async fixture => {
        await fixture.start([{ id: "named", claudeConfigDir: join(configDir, "named") }])
        await fixture.tick()
        expect(fixture.renewalLeads.length).toBeGreaterThan(0)
        expect(new Set(fixture.renewalLeads)).toEqual(new Set([20 * 60_000]))
      })
    })

    it.each(["api", "oauth-token"] as const)("maintains the bare macOS store for a %s profile without overrides", async type => {
      await observeMaintenance("darwin", async fixture => {
        await fixture.start([{ id: "fallback", type }])
        expect(fixture.reads).toEqual(["bare"])
        await fixture.tick()
        expect(fixture.reads).toEqual(["bare"])
      })
    })

    it("does not read the bare macOS store for profiles with auth overrides", async () => {
      await observeMaintenance("darwin", async fixture => {
        await fixture.start([
          { id: "api", type: "api", apiKey: "fixture-key" },
          { id: "base-url", type: "api", baseUrl: "https://example.invalid" },
          { id: "setup-token", type: "oauth-token", oauthToken: "fixture-token" },
          { id: "named", claudeConfigDir: join(configDir, "named") },
        ])
        expect(fixture.reads).toEqual(["named"])
      })
    })

    it("does not poll the bare macOS store again for fallback profiles when a Max profile already uses it", async () => {
      await observeMaintenance("darwin", async fixture => {
        await fixture.start([
          { id: "api-fallback", type: "api" },
          { id: "max", claudeConfigDir: join(homedir(), ".claude") },
          { id: "token-fallback", type: "oauth-token" },
        ])
        expect(fixture.reads).toEqual(["bare"])
      })
    })

    it("keeps the default scheduler as well as the profile sweep on Linux", async () => {
      await observeMaintenance("linux", async fixture => {
        await fixture.start([
          { id: "named", claudeConfigDir: join(configDir, "named") },
          { id: "fallback", type: "api" },
        ])
        expect(fixture.schedulerStarts).toEqual([[]])
        expect(fixture.reads).toEqual(["named"])
      })
    })

    it("stops reading the bare macOS store after adding a named profile and resumes after removal", async () => {
      writeProfiles([])
      await observeMaintenance("darwin", async fixture => {
        await fixture.start()
        writeProfiles([{ id: "p", claudeConfigDir: join(configDir, "named") }])
        await fixture.tick()
        expect(fixture.reads).toEqual(["named"])

        writeProfiles([])
        await fixture.tick()
        expect(fixture.reads).toEqual(["bare"])
      })
    })

    it("maintains each macOS listener's own profiles without a shared default scheduler", async () => {
      writeProfiles([])
      await observeMaintenance("darwin", async fixture => {
        await fixture.start()
        await fixture.start([{ id: "named", claudeConfigDir: join(configDir, "named") }])
        await fixture.tick()
        expect(fixture.reads).toEqual(["bare", "named"])
        expect(fixture.schedulerStarts).toEqual([])
      })
    })
  })
})
