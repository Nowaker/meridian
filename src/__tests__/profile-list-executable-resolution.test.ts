import { describe, expect, it, spyOn } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { profileList } from "../proxy/profileCli"
import type { ProfileConfig } from "../proxy/profiles"

describe("profile list executable resolution", () => {
  for (const resolved of [{ path: "/owned/claude", source: "path-lookup" as const }, null]) {
    it(`resolves once for multiple browser profiles, including ${resolved ? "success" : "a miss"}`, async () => {
      let resolves = 0
      const checked: Array<{ directory: string; path: string | null | undefined }> = []
      const profiles: ProfileConfig[] = Array.from({ length: 14 }, (_, index) => ({
        id: `profile-${index}`, type: "claude-max", claudeConfigDir: `/owned/profile-${index}`,
      }))
      const log = spyOn(console, "log").mockImplementation(() => {})
      try {
        await profileList({
          loadProfiles: () => profiles,
          resolveExecutable: () => { resolves++; return resolved },
          authStatus: (directory, executable) => {
            checked.push({ directory, path: executable === null ? null : executable?.path })
            return { kind: "unverifiable", reason: "fixture does not run auth" }
          },
        })
      } finally { log.mockRestore() }
      expect(resolves).toBe(1)
      expect(checked).toEqual(profiles.map(profile => ({
        directory: profile.claudeConfigDir ?? "", path: resolved?.path ?? null,
      })))
    })
  }

  it("does not probe an executable for token-only profiles", async () => {
    let resolves = 0
    let checks = 0
    const log = spyOn(console, "log").mockImplementation(() => {})
    try {
      await profileList({
        loadProfiles: () => [{ id: "token", type: "oauth-token", oauthToken: "owned-fixture" }],
        resolveExecutable: () => { resolves++; return null },
        authStatus: () => { checks++; return { kind: "unverifiable", reason: "fixture does not run auth" } },
      })
    } finally { log.mockRestore() }
    expect(resolves).toBe(0)
    expect(checks).toBe(0)
  })
})

describe("profile list auth status", () => {
  // The fixture is an executable POSIX script, not the installed Claude CLI.
  const testWithCli = it.skipIf(process.platform === "win32")

  testWithCli.each([
    ["explicit logout with exit 0", "printf '%s\\n' '{\"loggedIn\":false}'; exit 0", "not logged in"],
    ["explicit logout with exit 1", "printf '%s\\n' '{\"loggedIn\":false}'; exit 1", "not logged in"],
    ["DNS failure on stderr alongside logout JSON", "printf '%s\\n' '{\"loggedIn\":false}'; printf '%s\\n' \"API Error: Can't reach the API server (ENOTFOUND)\" >&2; exit 1", "cannot reach provider (provider connection failure (dns))"],
    ["connection refused on stderr alongside logout JSON", `printf '%s\\n' '{"loggedIn":false}'; printf '%s\\n' 'API Error: Connection refused (ECONNREFUSED)' >&2; exit 1`, "cannot reach provider (provider connection failure (refused))"],
    ["transport stdout", "printf '%s\\n' 'API Error: Connection refused (ECONNREFUSED)'; exit 2", "cannot reach provider"],
    ["invalid status JSON", "printf '%s\\n' '{\"loggedIn\":\"false\"}'; exit 0", "could not verify auth status"],
    ["killed after writing logout JSON", "printf '%s\\n' '{\"loggedIn\":false}'; kill -KILL $$", "could not verify auth status"],
    ["executable with a missing interpreter", null, "could not verify auth status"],
  ] as const)("distinguishes %s", (_case, script, status) => {
    const dir = mkdtempSync(join(tmpdir(), "meridian-profile-list-auth-"))
    try {
      const executable = join(dir, "claude")
      writeFileSync(executable, script === null ? `#!${join(dir, "missing-interpreter")}\n` : `#!/bin/sh\n${script}\n`, { mode: 0o700 })
      writeFileSync(join(dir, "profiles.json"), JSON.stringify([{ id: "probe-fixture", type: "claude-max", claudeConfigDir: dir }]))

      const cli = fileURLToPath(new URL("../../bin/cli.ts", import.meta.url))
      const result = Bun.spawnSync([process.execPath, "run", cli, "profile", "list"], {
        env: { HOME: dir, PATH: process.env.PATH, MERIDIAN_CONFIG_DIR: dir, MERIDIAN_CLAUDE_PATH: executable },
        timeout: 10_000,
      })

      expect(result.exitCode, result.stderr.toString()).toBe(0)
      const line = result.stdout.toString().split("\n").find(line => line.includes("probe-fixture"))?.toLowerCase()
      expect(line).toContain(status)
      if (status === "not logged in") expect(result.stderr.toString()).toBe("")
      else expect(line).not.toContain("not logged in")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 15_000)
})
