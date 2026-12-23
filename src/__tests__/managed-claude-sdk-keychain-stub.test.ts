/**
 * Claude Code on macOS reads two Keychain items at every start by running
 * `security`, found through PATH. A launch Meridian hands its access token
 * has an empty secure-storage root, so both reads always miss: on a busy host
 * they were about 1.5 process starts a second. Passthrough launches get a
 * `security` on PATH whose exec fails in the kernel, so no process runs.
 */
import { afterEach, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { prepareManagedClaudeSdkAccess } from "../proxy/managedClaudeSdkAuth"
import type { CredentialStore, CredentialsFile } from "../proxy/tokenRefresh"

const cli = join(import.meta.dir, "../../node_modules/@anthropic-ai/claude-code/bin/claude.exe")
const BOGUS_TOKEN = "sk-ant-oat01-bogus-keychain-stub-test-token"
const macOS = process.platform === "darwin"

function store(): CredentialStore {
  const file: CredentialsFile = {
    claudeAiOauth: { accessToken: BOGUS_TOKEN, refreshToken: "synthetic-grant", expiresAt: Date.now() + 3_600_000, scopes: ["user:inference"] },
  }
  return { read: async () => file, readAuthoritative: async () => file, write: async () => {} } as unknown as CredentialStore
}

const saved = process.env.MERIDIAN_CLAUDE_SDK_KEYCHAIN_STUB
const roots: string[] = []
afterEach(() => {
  if (saved === undefined) delete process.env.MERIDIAN_CLAUDE_SDK_KEYCHAIN_STUB
  else process.env.MERIDIAN_CLAUDE_SDK_KEYCHAIN_STUB = saved
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const firstPathEntry = (env: Record<string, string | undefined>) => (env.PATH ?? "").split(delimiter)[0]!

describe("Keychain stub for access-only launches", () => {
  it("puts a security that cannot run first on PATH and removes it on close", async () => {
    const access = await prepareManagedClaudeSdkAccess(store(), { keychainStub: true })
    const env = access.childEnv({ PATH: "/usr/bin:/bin", HOME: "/nowhere" })
    if (!macOS) {
      expect(env.PATH).toBe("/usr/bin:/bin")
      await access.close()
      return
    }
    const stubDir = firstPathEntry(env)
    expect(env.PATH).toBe(`${stubDir}${delimiter}/usr/bin:/bin`)
    const stub = join(stubDir, "security")
    expect(statSync(stub).mode & 0o777).toBe(0o700)
    expect(readFileSync(stub, "utf8").split("\n")[0]).toStartWith("#!/nonexistent/")
    const run = spawnSync(stub, ["find-generic-password"])
    expect((run.error as NodeJS.ErrnoException | undefined)?.code).toBe("ENOENT")
    await access.close()
    expect(existsSync(stubDir)).toBe(false)
  })

  it("keeps the inherited PATH when the caller asks for no stub", async () => {
    const access = await prepareManagedClaudeSdkAccess(store())
    try {
      expect(access.childEnv({ PATH: "/usr/bin:/bin" }).PATH).toBe("/usr/bin:/bin")
    } finally {
      await access.close()
    }
  })

  it("keeps the inherited PATH when MERIDIAN_CLAUDE_SDK_KEYCHAIN_STUB=0", async () => {
    process.env.MERIDIAN_CLAUDE_SDK_KEYCHAIN_STUB = "0"
    const access = await prepareManagedClaudeSdkAccess(store(), { keychainStub: true })
    try {
      expect(access.childEnv({ PATH: "/usr/bin:/bin" }).PATH).toBe("/usr/bin:/bin")
    } finally {
      await access.close()
    }
  })

  it("lets the real bundled CLI answer with the injected token and run no security", async () => {
    if (!macOS || !existsSync(cli)) return
    const root = mkdtempSync(join(tmpdir(), "meridian-keychain-stub-"))
    roots.push(root)
    // A security behind the stub logs every call; it touches no Keychain.
    const shimDir = join(root, "shim")
    const shimLog = join(root, "security.log")
    mkdirSync(shimDir)
    writeFileSync(join(shimDir, "security"), `#!/bin/sh\necho "$*" >> '${shimLog}'\nexit 44\n`, { mode: 0o700 })
    const configDir = join(root, "config")
    mkdirSync(configDir)

    const authorizations: string[] = []
    const api = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        authorizations.push(request.headers.get("authorization") ?? "")
        const body = await request.json().catch(() => ({})) as { model?: string; stream?: boolean }
        const message = { id: "msg_stub_test", type: "message", role: "assistant", model: body.model ?? "claude-haiku-5-5",
          content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }
        if (!body.stream) return Response.json(message)
        const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
        return new Response([
          event("message_start", { message: { ...message, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } }),
          event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
          event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "ok" } }),
          event("content_block_stop", { index: 0 }),
          event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }),
          event("message_stop", {}),
        ].join(""), { headers: { "content-type": "text/event-stream" } })
      },
    })

    const launch = async (keychainStub: boolean) => {
      writeFileSync(shimLog, "")
      const access = await prepareManagedClaudeSdkAccess(store(), { keychainStub })
      try {
        const env = access.childEnv({ HOME: root, PATH: `${shimDir}${delimiter}/usr/bin${delimiter}/bin` })
        const stubDir = firstPathEntry(env)
        // The shim sits right after the stub: a CLI that searched on would reach it.
        const childPath = keychainStub ? [stubDir, shimDir, "/usr/bin", "/bin"].join(delimiter) : env.PATH!
        const child = Bun.spawn([cli, "-p", "hi", "--output-format", "json", "--max-turns", "1"], {
          cwd: root, stdin: "ignore", stdout: "pipe", stderr: "pipe",
          env: Object.fromEntries(Object.entries({
            ...env, PATH: childPath, CLAUDE_CONFIG_DIR: configDir, CLAUDE_CODE_OAUTH_TOKEN: BOGUS_TOKEN,
            ANTHROPIC_BASE_URL: `http://127.0.0.1:${api.port}`, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
            DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1", DISABLE_AUTOUPDATER: "1", ENABLE_CLAUDEAI_MCP_SERVERS: "false",
          }).filter((entry): entry is [string, string] => entry[1] !== undefined)),
        })
        const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
        await child.exited
        return { result: JSON.parse(stdout) as { is_error: boolean; result: string }, stderr, calls: readFileSync(shimLog, "utf8") }
      } finally {
        await access.close()
      }
    }

    try {
      const control = await launch(false)
      expect(control.result.is_error).toBe(false)
      expect(control.calls.trim().split("\n").filter(line => line.includes("find-generic-password"))).toHaveLength(2)

      authorizations.length = 0
      const stubbed = await launch(true)
      expect(stubbed.result).toMatchObject({ is_error: false, result: "ok" })
      expect(stubbed.stderr).toBe("")
      expect(stubbed.calls).toBe("")
      expect(authorizations.length).toBeGreaterThan(0)
      expect(authorizations.every(value => value === `Bearer ${BOGUS_TOKEN}`)).toBe(true)
    } finally {
      api.stop(true)
    }
  }, 120_000)
})
