/**
 * The real bundled CLI against a local fake API: with the env Meridian sets
 * for a passthrough child, Claude Code computes no gitStatus block, so it runs
 * none of the git commands behind it and sends no git context, and a
 * conversation resumed across the switch keeps its cached prefix. Guards a CLI
 * bump that renames the switch or changes what a resume resends.
 */
import { afterEach, describe, expect, it } from "bun:test"
import { installSdkMock } from "./sdkMock"
installSdkMock(() => ({
  query: () => { throw new Error("This test runs the CLI directly") },
  createSdkMcpServer: () => ({ type: "sdk", name: "passthrough", instance: {} }),
  tool: () => ({}),
}), "passthrough-git-context-cli.test.ts")
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { buildQueryOptions } from "../proxy/query"
import { BLOCKED_BUILTIN_TOOLS, CLAUDE_CODE_ONLY_TOOLS, MCP_SERVER_NAME, ALLOWED_MCP_TOOLS } from "../proxy/tools"

const cli = join(import.meta.dir, "../../node_modules/@anthropic-ai/claude-code/bin/claude.exe")
// A system git by absolute path: a PATH wrapper could find the shim again and recurse.
const realGit = ["/usr/bin/git", "/opt/homebrew/bin/git", "/usr/local/bin/git"].find(path => existsSync(path))
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function passthroughEnv(): Record<string, string> {
  const { options } = buildQueryOptions({
    prompt: "hi", model: "haiku", workingDirectory: "/tmp", systemContext: "", claudeExecutable: cli,
    passthrough: true, stream: false, sdkAgents: {}, cleanEnv: {}, envOverrides: undefined, hasDeferredTools: false,
    isUndo: false, blockedTools: BLOCKED_BUILTIN_TOOLS, incompatibleTools: CLAUDE_CODE_ONLY_TOOLS,
    mcpServerName: MCP_SERVER_NAME, allowedMcpTools: ALLOWED_MCP_TOOLS, transcriptRetentionDays: 0,
  })
  const env = options.env ?? {}
  return Object.fromEntries(["CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS"]
    .filter(key => env[key] !== undefined).map(key => [key, env[key]!]))
}

describe("passthrough git context with the real bundled CLI", () => {
  it("runs no git status or log and sends no gitStatus block", async () => {
    if (!existsSync(cli) || !realGit) return
    const root = mkdtempSync(join(tmpdir(), "meridian-git-context-"))
    roots.push(root)
    const repo = join(root, "repo")
    mkdirSync(repo)
    const git = (...args: string[]) => spawnSync(realGit, ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null", ...args], { cwd: repo })
    git("init", "-q")
    writeFileSync(join(repo, "f"), "1")
    git("add", "f")
    git("commit", "-qm", "c1")
    const home = join(root, "home")
    mkdirSync(home)
    const shimDir = join(root, "shim")
    const log = join(root, "git.log")
    mkdirSync(shimDir)
    writeFileSync(join(shimDir, "git"), `#!/bin/sh\necho "$*" >> '${log}'\nexec '${realGit}' "$@"\n`, { mode: 0o700 })

    const bodies: string[] = []
    const api = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(request) {
        const text = await request.text()
        bodies.push(text)
        const body = JSON.parse(text || "{}") as { model?: string; stream?: boolean }
        const message = { id: "msg_git_test", type: "message", role: "assistant", model: body.model ?? "claude-haiku-5-5",
          content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }
        if (!body.stream) return Response.json(message)
        const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
        return new Response([
          event("message_start", { message: { ...message, content: [], stop_reason: null } }),
          event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
          event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "ok" } }),
          event("content_block_stop", { index: 0 }),
          event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }),
          event("message_stop", {}),
        ].join(""), { headers: { "content-type": "text/event-stream" } })
      },
    })

    const launch = async (extra: Record<string, string>, configDir: string, args: string[]) => {
      writeFileSync(log, "")
      bodies.length = 0
      mkdirSync(configDir, { recursive: true })
      const child = Bun.spawn([cli, ...args, "--output-format", "json", "--max-turns", "1"], {
        cwd: repo, stdin: "ignore", stdout: "pipe", stderr: "ignore",
        env: {
          HOME: home, PATH: [shimDir, "/usr/bin", "/bin"].join(delimiter), CLAUDE_CONFIG_DIR: configDir,
          CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-bogus-git-context-test", ANTHROPIC_BASE_URL: `http://127.0.0.1:${api.port}`,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1",
          DISABLE_AUTOUPDATER: "1", ENABLE_CLAUDEAI_MCP_SERVERS: "false", ...extra,
        },
      })
      const result = JSON.parse(await new Response(child.stdout).text()) as { is_error: boolean }
      await child.exited
      const commands = readFileSync(log, "utf8").split("\n").filter(Boolean)
      const main = bodies.map(text => JSON.parse(text) as { tools?: unknown[]; system?: unknown; messages?: unknown[] })
        .filter(body => (body.tools?.length ?? 0) > 2).at(-1)
      return { result, commands, sent: bodies.join("\n"), prefix: main && JSON.stringify([main.tools, main.system, main.messages?.[0]]) }
    }
    const ranStatusOrLog = (commands: string[]) => commands.filter(line => / (status|log) /.test(` ${line} `))

    try {
      const controlSession = randomUUID()
      const control = await launch({}, join(root, "config-control"), ["-p", "hi", "--session-id", controlSession])
      expect(control.result.is_error).toBe(false)
      expect(ranStatusOrLog(control.commands).length).toBeGreaterThan(0)
      expect(control.sent).toContain("gitStatus")
      expect(control.prefix).toBeDefined()

      const suppressed = await launch(passthroughEnv(), join(root, "config-suppressed"), ["-p", "hi"])
      expect(suppressed.result.is_error).toBe(false)
      expect(ranStatusOrLog(suppressed.commands)).toEqual([])
      expect(suppressed.commands.length).toBeLessThan(control.commands.length)
      expect(suppressed.sent).not.toContain("gitStatus")

      // A conversation that began before the switch, resumed after a commit
      // the way Meridian resumes: the CLI restores its first turn's prompt, so
      // the cached prefix is unchanged while the git commands stop.
      writeFileSync(join(repo, "g"), "2")
      git("add", "g")
      git("commit", "-qm", "c2")
      const resumed = await launch(passthroughEnv(), join(root, "config-control"),
        ["-p", "again", "--resume", controlSession, "--fork-session", "--session-id", randomUUID()])
      expect(resumed.result.is_error).toBe(false)
      expect(resumed.prefix).toBe(control.prefix)
      expect(ranStatusOrLog(resumed.commands)).toEqual([])
    } finally {
      api.stop(true)
    }
  }, 120_000)
})
