/**
 * `error.recovery` through the HTTP layer with a mocked SDK: what each group
 * of refusals that ended turns in November and December 2026 says now, where
 * a dead login moves the request and where it does not, and that a request
 * sent again on a `retry` neither doubles nor loses a step.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assistantMessage, blockStop, inputJsonDelta, messageDelta, messageStart, parseSSE, resolveMockSdkSessionId, textBlockStart, textDelta, toolUseBlockStart } from "./helpers"
import { installLoggerMock } from "./loggerMock"
import { installMcpToolsMock } from "./mcpToolsMock"
import { installSdkMock } from "./sdkMock"

type Exposure = "text" | "client tool" | "own tool"
interface Failure { readonly error: string; readonly after?: Exposure; readonly stderr?: string }

const RESULT = "Claude Code returned an error result: "
const LIMIT = `${RESULT}You've hit your session limit · resets 12:30am (America/Chicago)`
const EXPIRED = `${RESULT}Failed to authenticate: OAuth session expired and could not be refreshed`

let failures: Record<string, Failure | undefined> = {}
/** Played once, before `failures`. */
let nextFailure: Failure | undefined
let nextAnswer: "text" | "tool" = "text"
let queries: Array<{ account: string; resume?: string; resumeSessionAt?: string; prompt: string }> = []
const accounts = () => queries.map(query => query.account)

async function promptText(prompt: unknown): Promise<string> {
  if (typeof prompt === "string") return prompt
  const parts: unknown[] = []
  for await (const part of prompt as AsyncIterable<unknown>) parts.push(part)
  return JSON.stringify(parts)
}

const toolCall = { type: "tool_use", id: "toolu_1", name: "read", input: { file_path: "x" } }

installSdkMock(() => ({
  query: (params: any) => (async function* () {
    const account = String(params.options?.env?.CLAUDE_CONFIG_DIR ?? "").split("/").at(-1)!
    const session_id = resolveMockSdkSessionId(params.options, `recovery-${account}`)
    queries.push({ account, resume: params.options?.resume, resumeSessionAt: params.options?.resumeSessionAt, prompt: await promptText(params.prompt) })
    const callTool = async () => {
      for (const { hooks } of params.options?.hooks?.PreToolUse ?? []) {
        for (const hook of hooks) await hook({ hook_event_name: "PreToolUse", tool_name: "read", tool_use_id: "toolu_1", tool_input: toolCall.input },
          "toolu_1", { signal: new AbortController().signal })
      }
    }
    const failure = nextFailure ?? failures[account]
    nextFailure = undefined
    if (failure) {
      if (failure.after === "text") {
        for (const message of [messageStart(), textBlockStart(0), textDelta(0, "already shown"), blockStop(0),
          assistantMessage([{ type: "text", text: "already shown" }])]) yield { ...message, session_id }
      } else if (failure.after) {
        for (const message of [messageStart(), toolUseBlockStart(0, "read", "toolu_1"), inputJsonDelta(0, '{"file_path":"x"}'), blockStop(0),
          assistantMessage([toolCall])]) yield { ...message, session_id }
        // The client's call is held until its answer is handed over; Claude Code's own runs here.
        if (failure.after === "client tool") void callTool()
        else await callTool()
      }
      if (failure.stderr) params.options?.stderr?.(failure.stderr)
      throw new Error(failure.error)
    }
    if (nextAnswer === "tool") {
      nextAnswer = "text"
      yield { ...assistantMessage([toolCall]), session_id }
      void callTool()
      yield { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "forwarded to client", is_error: true }] },
        parent_tool_use_id: null, uuid: crypto.randomUUID(), session_id }
      yield { type: "result", subtype: "success", is_error: false, session_id }
      return
    }
    for (const message of [messageStart(), textBlockStart(0), textDelta(0, `ok from ${account}`), blockStop(0), messageDelta("end_turn"),
      assistantMessage([{ type: "text", text: `ok from ${account}` }])]) yield { ...message, session_id }
  })(),
  createSdkMcpServer: () => ({ type: "sdk", name: "test", instance: { tool: () => {}, registerTool: () => ({}) } }),
  tool: () => ({}),
}), "refusal-recovery-integration.test.ts")
installLoggerMock(() => ({ claudeLog: () => {}, withClaudeLogContext: (_context: unknown, run: () => unknown) => run() }))
installMcpToolsMock(() => ({ createOpencodeMcpServer: () => ({ type: "sdk", name: "opencode", instance: { tool: () => {}, registerTool: () => ({}) } }) }))

const { createProxyServer, clearSessionCache } = await import("../proxy/server")
const { resetActiveProfile } = await import("../proxy/profiles")
const { __setFetchOAuthUsageOverride } = await import("../proxy/oauthUsage")
const { rateLimitStore } = await import("../proxy/rateLimitStore")
const { setSessionStoreDir } = await import("../proxy/sessionStore")
const { diagnosticLog } = await import("../telemetry")
const { setSetting } = await import("../settings")

const root = mkdtempSync(join(tmpdir(), "meridian-recovery-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))
const PROFILES = ["work", "personal", "spare"].map(id => ({ id, claudeConfigDir: join(root, id) }))
const READ_TOOL = { name: "read", description: "Read a file", input_schema: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] } }
const ENVIRONMENT = { MERIDIAN_ROUTING: "active+priority", MERIDIAN_PROFILE_ORDER: "work,personal,spare", MERIDIAN_PASSTHROUGH: "1" }
const saved = new Map<string, string | undefined>()

let app: ReturnType<typeof createProxyServer>["app"]
let store: string

beforeEach(async () => {
  for (const [key, value] of Object.entries(ENVIRONMENT)) { saved.set(key, process.env[key]); process.env[key] = value }
  store = mkdtempSync(join(root, "store-"))
  setSessionStoreDir(store)
  await clearSessionCache()
  resetActiveProfile()
  rateLimitStore.clear()
  __setFetchOAuthUsageOverride(async () => null)
  failures = {}
  nextFailure = undefined
  nextAnswer = "text"
  queries = []
  app = createProxyServer({ port: 0, host: "127.0.0.1", silent: true, profiles: PROFILES, defaultProfile: "work" }).app
})

afterEach(() => {
  for (const [key, value] of saved) if (value === undefined) delete process.env[key]; else process.env[key] = value
  setSetting("routingExcludedProfiles", [])
  setSetting("routingManagedExcludedProfiles", [])
  __setFetchOAuthUsageOverride(null)
  rateLimitStore.clear()
  resetActiveProfile()
  setSessionStoreDir(null)
})

interface Sent { readonly status: number; readonly text: string; readonly error?: { type: string; code?: string; message: string; recovery?: unknown } }

async function send(options: { stream?: boolean; pin?: string; messages?: unknown[]; session?: string; path?: string } = {}): Promise<Sent> {
  const response = await app.fetch(new Request(`http://localhost${options.path ?? "/v1/messages"}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(options.pin ? { "x-meridian-profile": options.pin } : {}),
      ...(options.session ? { "x-opencode-session": options.session, "user-agent": "opencode/1.0.0" } : {}),
    },
    body: JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 128, stream: options.stream ?? false, tools: [READ_TOOL],
      messages: options.messages ?? [{ role: "user", content: "hello" }] }),
  }))
  const text = await response.text()
  if (!text.startsWith("event:") && !text.startsWith(":")) return { status: response.status, text, error: JSON.parse(text).error }
  const frames = parseSSE(text).filter(frame => frame.event === "error")
  expect(frames.length).toBeLessThanOrEqual(1)
  return { status: response.status, text, error: frames[0]?.data.error as Sent["error"] }
}

const recovery = (kind: string, reason: string, retry_at: unknown = null) => ({ kind, retry_at, reason })
const everyone = (failure: Failure) => ({ work: failure, personal: failure, spare: failure })

const DEAD_LOGINS = [
  "Failed to authenticate: OAuth session expired and could not be refreshed",
  "Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again, or use `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN for unattended jobs",
  "Failed to authenticate: OAuth token revoked. Log in again.",
  "Not logged in · Please run /login",
  "OAuth token has expired and could not be refreshed automatically",
  'Failed to authenticate. API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired. Please obtain a new token or refresh your existing token."}}',
  "HTTP 401 Unauthorized",
]
const OTHER_REFUSALS = [
  'Failed to authenticate. API Error: 403 {"type":"error","error":{"type":"permission_error","message":"OAuth token does not meet scope requirement user:inference"}}',
  "Failed to authenticate. API Error: 403 Your organization has disabled Claude subscription access for Claude Code · Use an Anthropic API key instead, or ask your admin to enable access",
  'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"This credential is only authorized for use with Claude Code and cannot be used for other API requests."}}',
]

for (const stream of [false, true]) describe(`a login that failed (stream=${stream})`, () => {
  it.each(DEAD_LOGINS)("moves an unpinned request to another account before anything was shown: %s", async wording => {
    failures.work = { error: RESULT + wording }
    const sent = await send({ stream })
    expect(sent.error).toBeUndefined()
    expect(sent.text).toContain("ok from personal")
    expect([...new Set(accounts())]).toEqual(["work", "personal"])
    queries = []
    expect((await send({ stream, messages: [{ role: "user", content: "the next one" }] })).text).toContain("ok from personal")
    expect(accounts()).toEqual(["personal"])
  })

  it.each(OTHER_REFUSALS)("does not take another refusal for a dead login: %s", async wording => {
    failures.work = { error: RESULT + wording }
    const sent = await send({ stream })
    if (sent.error) expect(sent.error.recovery).toEqual(recovery("person", "access_refused"))
    queries = []
    failures = {}
    // Whether or not the pool passed it over, the account is not held for a dead login.
    expect((await send({ stream, pin: "work", messages: [{ role: "user", content: "the next one" }] })).text).toContain("ok from work")
  })

  it("stays where it is after output, and the next request goes elsewhere", async () => {
    failures.work = { error: EXPIRED, after: "text" }
    const sent = await send({ stream })
    expect(sent.error?.recovery).toEqual(recovery("retry", "account_ruled_out"))
    expect(accounts()).toEqual(["work"])
    if (stream) expect(sent.status).toBe(200)
    expect((await send({ stream })).text).toContain("ok from personal")
    expect(accounts()).toEqual(["work", "personal"])
  })

  it("stays where it is after a tool call reached the client, and the next request goes elsewhere", async () => {
    failures.work = { error: EXPIRED, after: "client tool" }
    const sent = await send({ stream })
    expect(sent.error?.recovery).toEqual(recovery("retry", "account_ruled_out"))
    if (stream) expect(sent.text).toContain('"id":"toolu_1"')
    expect(accounts()).toEqual(["work"])
    expect((await send({ stream })).text).toContain("ok from personal")
    expect(accounts()).toEqual(["work", "personal"])
  })

  it("does not invite the same request again once Claude Code ran a tool itself", async () => {
    process.env.MERIDIAN_PASSTHROUGH = "0"
    failures.work = { error: EXPIRED, after: "own tool" }
    expect((await send({ stream })).error?.recovery).toEqual(recovery("request", "tool_already_ran"))
    expect(accounts()).toEqual(["work"])
  })

  it("never moves a pinned request, and asks for a sign-in", async () => {
    failures.work = { error: EXPIRED }
    for (const _attempt of [1, 2]) expect((await send({ stream, pin: "work" })).error?.recovery).toEqual(recovery("person", "signed_out"))
    expect([...new Set(accounts())]).toEqual(["work"])
  })

  it("asks for a sign-in when no login is left, and waits while one account is only spent", async () => {
    failures = everyone({ error: EXPIRED })
    expect((await send({ stream })).error).toMatchObject({ code: "no_routable_account", recovery: recovery("person", "signed_out") })
    app = createProxyServer({ port: 0, host: "127.0.0.1", silent: true, profiles: PROFILES, defaultProfile: "work" }).app
    failures.spare = { error: LIMIT }
    expect((await send({ stream })).error).toMatchObject({ code: "no_routable_account", recovery: { kind: "wait", reason: "no_capacity" } })
  })
})

for (const stream of [false, true]) describe(`the other old groups (stream=${stream})`, () => {
  it("every candidate refused: wait, timed by a reset the provider named", async () => {
    failures = everyone({ error: LIMIT })
    const { error } = await send({ stream })
    expect(error).toMatchObject({ code: "no_routable_account", recovery: recovery("wait", "no_capacity", expect.any(String)) })
  })

  it("Claude Max rate limit reached, on a pin: wait for that account, with no time when nothing names one", async () => {
    failures.work = { error: "429 Too Many Requests - rate limit exceeded" }
    const { error } = await send({ stream, pin: "work" })
    expect(error).toMatchObject({ type: "rate_limit_error", recovery: recovery("wait", "account_spent") })
    expect([...new Set(accounts())]).toEqual(["work"])
  })

  it("every profile is excluded: wait for the supervisor, a person for the user's own list", async () => {
    setSetting("routingManagedExcludedProfiles", ["work", "personal", "spare"])
    expect((await send({ stream })).error?.recovery).toEqual(recovery("wait", "no_capacity"))
    setSetting("routingManagedExcludedProfiles", [])
    setSetting("routingExcludedProfiles", ["work", "personal", "spare"])
    expect((await send({ stream })).error?.recovery).toEqual(recovery("person", "account_excluded"))
    expect(queries).toEqual([])
  })

  it("an unknown pin and a malformed body", async () => {
    expect((await send({ stream, pin: "nobody" })).error?.recovery).toEqual(recovery("person", "unknown_profile"))
    expect((await send({ stream, messages: [] })).error?.recovery).toEqual(recovery("request", "invalid_request"))
  })

  it("logs what an unclassified failure said, without credentials or addresses", async () => {
    failures.work = { error: "Something nobody has seen: token=abc123secret for someone@example.test at 203.0.113.7" }
    expect((await send({ stream, pin: "work" })).error?.recovery).toEqual(recovery("retry", "unclassified"))
    const logged = diagnosticLog.getRecent({ limit: 20 }).map(entry => entry.message).filter(message => message.startsWith("unclassified refusal: "))
    expect(logged[0]).toContain("Something nobody has seen")
    for (const secret of ["abc123secret", "someone@example.test", "203.0.113.7"]) expect(logged[0]).not.toContain(secret)
  })

  it.each<[said: string, failure: Failure]>([
    ["ENOENT credentials.json", { error: "ENOENT credentials.json" }],
    ["authentication module not found", { error: `${RESULT}tool said: authentication module not found` }],
    ["the user is not logged in to the wiki", { error: `${RESULT}tool said: the user is not logged in to the wiki` }],
    ["oauth helper answered 401", { error: "Claude Code process exited with code 1", stderr: "oauth helper answered 401" }],
  ])("asks nobody to sign in because a failure mentions it: %s", async (said, failure) => {
    failures.work = failure
    const { error } = await send({ stream, pin: "work" })
    // The words still choose the type, as before; what ends it is not known.
    expect(error).toMatchObject({ type: "authentication_error", recovery: recovery("retry", "unclassified") })
    const logged = diagnosticLog.getRecent({ limit: 20 }).map(entry => entry.message).find(message => message.startsWith("unclassified refusal: "))
    expect(logged).toContain(said)
  })
})

describe("the same request sent again on a retry", () => {
  const history = [
    { role: "user", content: "READ-THE-FILE" },
    { role: "assistant", content: [toolCall] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "THE-FILE-SAYS-HI" }] },
  ]
  const FAILURES: ReadonlyArray<readonly [reason: string, error: string]> = [
    ["claude_code_exited", "Claude Code process exited with code 1"],
    ["session_conflict", "SDK writer could not be joined; transcript remains fenced"],
    ["session_conflict", "fork 3f2b8c1d-0a4e-4c55-9f3e-2b7f8f7f1f00 was not prepared"],
    ["session_conflict", "Shared session mapping changed before publication"],
    ["meridian_busy", "ownership capacity is full"],
    ["restarting", "Claude Code process terminated by signal SIGTERM"],
  ]

  for (const stream of [false, true]) for (const after of [undefined, "text"] as const) {
    it.each(FAILURES)(`tells every step once after a tool ran at the client (stream=${stream}, shown=${after ?? "nothing"}): %s, %s`, async (reason, error) => {
      const session = `again-${crypto.randomUUID()}`
      nextAnswer = "tool"
      expect((await send({ session, pin: "work", messages: history.slice(0, 1) })).error).toBeUndefined()

      nextFailure = { error, after }
      const failed = await send({ session, pin: "work", stream, messages: history })
      expect(failed.error?.recovery).toEqual(recovery("retry", reason))
      expect((await send({ session, pin: "work", stream, messages: history })).error).toBeUndefined()
      const sent = queries.at(-1)!
      const count = (text: string) => sent.prompt.split(text).length - 1
      expect(count("THE-FILE-SAYS-HI")).toBe(1)
      // A resumed transcript ends at the tool call itself; a fresh one is told everything.
      if (sent.resume) {
        expect(count("READ-THE-FILE")).toBe(0)
        expect(sent.resumeSessionAt).toBeString()
      } else expect(count("READ-THE-FILE")).toBe(1)

      const next = await send({ session, pin: "work", stream, messages: [...history,
        { role: "assistant", content: "ok from work" }, { role: "user", content: "AND-NOW" }] })
      expect(next.error).toBeUndefined()
      const last = queries.at(-1)!
      expect(last.prompt.split("AND-NOW").length - 1).toBe(1)
      expect(last.prompt.split("THE-FILE-SAYS-HI").length - 1).toBe(last.resume ? 0 : 1)
    })
  }
})
