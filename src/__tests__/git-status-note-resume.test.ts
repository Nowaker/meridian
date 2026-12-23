/**
 * The gitStatus note is part of the system prompt, which a resume must send
 * byte for byte. A fresh session publishes which note it carries, the resume
 * renders that one, and a session published before the variants keeps the
 * legacy note: changing it would write every running conversation again.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { installSdkMock } from "./sdkMock"
import { installLoggerMock } from "./loggerMock"
import { installMcpToolsMock } from "./mcpToolsMock"
import { assistantMessage, forwardThroughHook, withMockSdkSessionId } from "./helpers"

type QueryInput = { prompt: unknown; options?: { resume?: string; systemPrompt?: unknown } }
let captured: QueryInput[] = []
installSdkMock(() => ({
  query: (input: QueryInput) => {
    captured.push(input)
    const script = [assistantMessage([{ type: "text", text: `reply ${captured.length - 1}` }])]
    return (async function* () {
      for (const message of script) {
        yield withMockSdkSessionId(message as any, input.options)
        forwardThroughHook(message, input.options as any)
      }
    })()
  },
  createSdkMcpServer: () => ({ type: "sdk", name: "test", instance: { tool: () => {}, registerTool: () => ({}) } }),
  tool: () => ({}),
}), "git-status-note-resume.test.ts")
installLoggerMock(() => ({ claudeLog: () => {}, withClaudeLogContext: (_context: unknown, fn: () => unknown) => fn() }))
installMcpToolsMock(() => ({ createOpencodeMcpServer: () => ({ type: "sdk", name: "opencode", instance: {} }) }))

const { createProxyServer, clearSessionCache } = await import("../proxy/server")
const { getSessionStoreDir, lookupSharedSession, setSessionStoreDir, storeSharedSession } = await import("../proxy/sessionStore")
const { GIT_STATUS_PROVENANCE_NOTE, LEGACY_GIT_STATUS_PROVENANCE_NOTE } = await import("../proxy/query")

type Message = { role: string; content: unknown }
const FIRST: Message = { role: "user", content: "HEAD_MARKER start" }
const NEXT: Message = { role: "user", content: "and then?" }

describe("the gitStatus note across a resume", () => {
  let app: { fetch: (request: Request) => Response | Promise<Response> }
  let key: string
  let previousStore: string
  let store: string
  beforeEach(async () => {
    captured = []
    previousStore = getSessionStoreDir()
    store = mkdtempSync(join(tmpdir(), "meridian-git-note-test-"))
    setSessionStoreDir(store)
    await clearSessionCache()
    app = createProxyServer({ port: 0, host: "127.0.0.1" }).app
    key = `git-note-${crypto.randomUUID()}`
  })
  afterEach(async () => {
    await clearSessionCache()
    setSessionStoreDir(previousStore)
    rmSync(store, { recursive: true, force: true })
  })

  const post = async (messages: Message[]) => {
    const response = await app.fetch(new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-opencode-session": key },
      body: JSON.stringify({ model: "claude-sonnet-4-5-20250929", stream: false, max_tokens: 64, system: "You are a client.", messages }),
    }))
    expect(response.status).toBe(200)
    await response.json()
    const query = captured.at(-1)!
    return { resume: query.options?.resume, system: JSON.stringify(query.options?.systemPrompt) }
  }

  it("publishes the fresh session's note and sends it again on the resume", async () => {
    const first = await post([FIRST])
    expect(first.resume).toBeUndefined()
    expect(first.system).toContain(JSON.stringify(GIT_STATUS_PROVENANCE_NOTE).slice(1, -1))
    expect(lookupSharedSession(key)?.gitStatusNote).toBe("taken-at-start")
    const resumed = await post([FIRST, { role: "assistant", content: "reply 0" }, NEXT])
    expect(resumed.resume).toBeDefined()
    expect(resumed.system).toBe(first.system)
    expect(lookupSharedSession(key)?.gitStatusNote).toBe("taken-at-start")
  })

  it("resumes a session an older Meridian published with the legacy note, byte for byte", async () => {
    await post([FIRST])
    const stored = lookupSharedSession(key)!
    // An older writer: the same mapping without the variant.
    const { gitStatusNote: _dropped, ...legacy } = stored
    await storeSharedSession(key, legacy.claudeSessionId, undefined, undefined, undefined, undefined,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, null)
    expect(lookupSharedSession(key)?.gitStatusNote).toBeUndefined()
    const resumed = await post([FIRST, { role: "assistant", content: "reply 0" }, NEXT])
    expect(resumed.resume).toBeDefined()
    expect(resumed.system).toContain(JSON.stringify(LEGACY_GIT_STATUS_PROVENANCE_NOTE).slice(1, -1))
    expect(resumed.system).not.toContain(JSON.stringify(GIT_STATUS_PROVENANCE_NOTE).slice(1, -1))
    expect(lookupSharedSession(key)?.gitStatusNote).toBeUndefined()
  })
})
