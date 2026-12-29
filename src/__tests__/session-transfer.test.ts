/**
 * A session that moved here from another Meridian (`x-meridian-session-from`):
 * its bundle is read where it ran last, checked against the request and
 * installed for the account it ran on, so the turn resumes instead of
 * replaying (proxy/sessionTransfer.ts). Every failure replays as before.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { installSdkMock } from "./sdkMock"
import { installLoggerMock } from "./loggerMock"
import { installMcpToolsMock } from "./mcpToolsMock"
import { assistantMessage, resolveMockSdkSessionId } from "./helpers"

type Query = { resume?: string; configDir?: string; cwd?: string }
let queries: Query[] = []
installSdkMock(() => ({
  query: (params: any) => {
    queries.push({ resume: params.options?.resume, configDir: params.options?.env?.CLAUDE_CONFIG_DIR, cwd: params.options?.cwd })
    const sessionId = resolveMockSdkSessionId(params.options, "test-session")
    return (async function* () {
      yield { ...assistantMessage([{ type: "text", text: "ok" }]), session_id: sessionId } as any
    })()
  },
  createSdkMcpServer: () => ({ type: "sdk", name: "test", instance: {} }),
  tool: () => ({}),
}), "session-transfer.test.ts")
installLoggerMock(() => ({ claudeLog: () => {}, withClaudeLogContext: (_ctx: unknown, fn: () => unknown) => fn() }))
installMcpToolsMock(() => ({ createOpencodeMcpServer: () => ({ type: "sdk", name: "opencode", instance: {} }) }))

const { createProxyServer, clearSessionCache } = await import("../proxy/server")
const { resetActiveProfile } = await import("../proxy/profiles")
const { saveSettings } = await import("../settings")
const { setSessionStoreDir, lookupSharedSession } = await import("../proxy/sessionStore")
const { computeLineageHash, computeMessageHashes, computeMessageBlockHashes } = await import("../proxy/session/lineage")
const transfer = await import("../proxy/sessionTransfer")
const {
  SESSION_FROM_HEADER, checkSessionBundle, claudeProjectDirName, exportSessionBundle, parseSessionBundle, transcriptPath, writeTranscriptFile,
} = transfer
type SessionBundle = import("../proxy/sessionTransfer").SessionBundle
type SessionBundleSource = import("../proxy/sessionTransfer").SessionBundleSource
type StoredSession = import("../proxy/sessionStore").StoredSession

type Message = { role: string; content: unknown }
const user = (text: string): Message => ({ role: "user", content: [{ type: "text", text }] })
const assistant = (text: string): Message => ({ role: "assistant", content: [{ type: "text", text }] })
const CLAUDE_SESSION = "0b0c5b8e-3d4f-4c1a-9e2b-7f6a5d4c3b2a"
const REPLY_UUID = "5c0ffee0-1234-4abc-8def-0123456789ab"
const TRANSCRIPT = '{"type":"user","message":{"role":"user","content":"first"}}\n{"type":"assistant","message":{"role":"assistant","content":"one"}}\n'

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "meridian-transfer-")) })
afterEach(() => rmSync(root, { recursive: true, force: true }))

/** A peer's mapping after one turn of `[first]` answered `one`, its transcript on disk. */
function peerSession(history: Message[] = [user("first")], transcript = TRANSCRIPT): StoredSession {
  const locator = { sessionId: CLAUDE_SESSION, configDir: join(root, "peer-config"), projectDir: join(root, "peer-project") }
  mkdirSync(locator.projectDir, { recursive: true })
  const path = transcriptPath(locator)!
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, transcript)
  return {
    claudeSessionId: CLAUDE_SESSION, createdAt: 1, lastUsedAt: 2, messageCount: history.length,
    lineageHash: computeLineageHash(history as any), messageHashes: computeMessageHashes(history as any),
    messageBlockHashes: computeMessageBlockHashes(history as any), sdkMessageUuids: [null, REPLY_UUID],
    currentTranscript: locator,
  }
}

function peerSources(sessions: Record<string, StoredSession>, overrides: Partial<Parameters<typeof exportSessionBundle>[1]> = {}) {
  return {
    accounts: ["acct1", "acct2"],
    mappingKey: (profileId: string, sessionId: string) => `${profileId}:${sessionId}`,
    lookup: (key: string) => sessions[key] ? { session: sessions[key]!, generation: "g1" } : undefined,
    identityOf: () => undefined,
    answering: () => false,
    ...overrides,
  }
}

describe("where Claude Code keeps a transcript", () => {
  it("names the project directory after the path, every other character than a letter or digit as -", () => {
    expect(claudeProjectDirName("/nonexistent/a.b_c d")).toBe("-nonexistent-a-b-c-d")
  })

  it("says nothing for a path whose name Claude Code shortens with a hash of its own", () => {
    expect(claudeProjectDirName(`/${"x".repeat(250)}`)).toBeUndefined()
    expect(transcriptPath({ sessionId: CLAUDE_SESSION, configDir: "/c", projectDir: `/${"x".repeat(250)}` })).toBeUndefined()
  })

  it("never builds a path from a session id that is not a UUID", () => {
    expect(transcriptPath({ sessionId: "../../etc/passwd", configDir: "/c", projectDir: "/p" })).toBeUndefined()
  })
})

describe("writing a pulled transcript", () => {
  it("creates it through a temporary file, readable only by this user", () => {
    const path = join(root, "projects", "p", `${CLAUDE_SESSION}.jsonl`)
    expect(writeTranscriptFile(path, TRANSCRIPT)).toBe("created")
    expect(readFileSync(path, "utf8")).toBe(TRANSCRIPT)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(readdirSync(dirname(path))).toEqual([`${CLAUDE_SESSION}.jsonl`])
  })

  it("replaces a file only with a transcript that extends it, never one of this Meridian's own it lacks", () => {
    const path = join(root, `${CLAUDE_SESSION}.jsonl`)
    writeFileSync(path, TRANSCRIPT)
    expect(writeTranscriptFile(path, TRANSCRIPT)).toBe("unchanged")
    expect(writeTranscriptFile(path, `${TRANSCRIPT}{"later":1}\n`)).toBe("extended")
    expect(writeTranscriptFile(path, TRANSCRIPT)).toBe("local-newer")
    expect(readFileSync(path, "utf8")).toBe(`${TRANSCRIPT}{"later":1}\n`)
  })
})

describe("a bundle from the wire", () => {
  const bundle = (): SessionBundle => {
    const exported = exportSessionBundle("ses_moved", peerSources({ "acct2:ses_moved": peerSession() }))
    if (!exported.ok) throw new Error(exported.reason)
    return exported.bundle
  }

  it("takes exactly the bundle's fields", () => {
    expect(parseSessionBundle(JSON.parse(JSON.stringify(bundle())))).toEqual(bundle())
    expect(parseSessionBundle({ ...bundle(), token: "sk-ant" })).toBeUndefined()
    expect(parseSessionBundle({ ...bundle(), account: { ...bundle().account, accessToken: "x" } })).toBeUndefined()
    expect(parseSessionBundle({ ...bundle(), mapping: { ...bundle().mapping, currentTranscript: {} } })).toBeUndefined()
  })

  it("refuses a session id that could name a path, and a transcript over the limit", () => {
    expect(parseSessionBundle({ ...bundle(), sessionId: "../x" })).toBeUndefined()
    expect(parseSessionBundle({ ...bundle(), transcript: "x".repeat(transfer.SESSION_BUNDLE_MAX_BYTES + 1) })).toBeUndefined()
  })
})

describe("reading a session's bundle where it ran last", () => {
  it("takes the account the session used last, its mapping without local paths and its transcript", () => {
    const older = { ...peerSession(), lastUsedAt: 1 }
    const exported = exportSessionBundle("ses_moved", peerSources({ "acct1:ses_moved": older, "acct2:ses_moved": peerSession() }))

    expect(exported.ok && exported.bundle.account).toEqual({ profileId: "acct2" })
    expect(exported.ok && exported.bundle.transcript).toBe(TRANSCRIPT)
    expect(exported.ok && Object.keys(exported.bundle.mapping)).not.toContain("currentTranscript")
  })

  it.each([
    ["a session id that could name a path", "../x", {}, "invalid-session"],
    ["a session it does not hold", "ses_other", {}, "not-found"],
    ["a session whose turn runs here", "ses_moved", { answering: () => true }, "busy"],
    ["a transcript over the limit", "ses_moved", { maxBytes: 10 }, "too-large"],
  ] as const)("refuses %s", (_name, sessionId, overrides, reason) => {
    expect(exportSessionBundle(sessionId, peerSources({ "acct2:ses_moved": peerSession() }, overrides))).toEqual({ ok: false, reason })
  })

  it("refuses a mapping without a lineage proof, and a transcript that is gone or ends mid-line", () => {
    expect(exportSessionBundle("ses_moved", peerSources({ "acct2:ses_moved": { ...peerSession(), lineageHash: "" } }))).toEqual({ ok: false, reason: "unproved" })
    const gone = peerSession()
    rmSync(transcriptPath(gone.currentTranscript!)!)
    expect(exportSessionBundle("ses_moved", peerSources({ "acct2:ses_moved": gone }))).toEqual({ ok: false, reason: "no-transcript" })
    expect(exportSessionBundle("ses_moved", peerSources({ "acct2:ses_moved": peerSession(undefined, '{"half":') }))).toEqual({ ok: false, reason: "unsettled" })
  })

  it("refuses a mapping that changed while its transcript was read", () => {
    let reads = 0
    const session = peerSession()
    const lookup = (key: string) => key === "acct2:ses_moved" ? { session, generation: `g${++reads}` } : undefined
    expect(exportSessionBundle("ses_moved", peerSources({}, { lookup }))).toEqual({ ok: false, reason: "busy" })
  })
})

describe("checking a bundle against the request", () => {
  const bundle = (account: SessionBundle["account"] = { profileId: "acct2" }): SessionBundle => {
    const exported = exportSessionBundle("ses_moved", peerSources({ "acct2:ses_moved": peerSession() }))
    if (!exported.ok) throw new Error(exported.reason)
    return { ...exported.bundle, account }
  }
  const request = (overrides: Partial<Parameters<typeof checkSessionBundle>[1]> = {}) => ({
    sessionId: "ses_moved",
    identityOf: (id: string) => id === "acct2" ? { accountUuid: "11111111-1111-4111-8111-111111111111" } : null,
    messages: [user("first"), assistant("one"), user("second")] as any,
    ...overrides,
  })

  it("accepts a continuation of the stored history on an account served here", () => {
    expect(checkSessionBundle(bundle(), request())).toEqual({ ok: true })
  })

  it.each([
    ["another client session", bundle(), request({ sessionId: "ses_other" }), "session-mismatch"],
    ["an account not served here", bundle({ profileId: "acct9" }), request(), "account-missing"],
    ["the same account name under another identity", bundle({ profileId: "acct2", accountUuid: "22222222-2222-4222-8222-222222222222" }), request(), "account-differs"],
    ["a history the stored one does not begin", bundle(), request({ messages: [user("other"), assistant("one"), user("second")] as any }), "lineage"],
  ] as const)("refuses %s", (_name, candidate, req, reason) => {
    expect(checkSessionBundle(candidate, req)).toEqual({ ok: false, reason })
  })
})

describe("a request for a session that moved here (opencode, active+priority)", () => {
  let logSpy: ReturnType<typeof spyOn>
  let source: SessionBundleSource
  let asked: Array<{ origin: string; sessionId: string }>
  const PEER = "https://meridian-dev.peer.example"

  beforeEach(async () => {
    queries = []
    asked = []
    setSessionStoreDir(join(root, "store"))
    await clearSessionCache()
    resetActiveProfile()
    saveSettings({ routing: "active+priority", profileOrder: ["acct1", "acct2"], sessionPlacement: false, sessionPull: undefined })
    logSpy?.mockRestore()
    logSpy = spyOn(console, "error")
  })
  afterEach(() => logSpy?.mockRestore())

  const configDir = (id: string) => join(root, `config-${id}`)
  const start = () => createProxyServer({
    port: 0, host: "127.0.0.1", defaultProfile: "acct1",
    profiles: ["acct1", "acct2"].map(id => ({ id, claudeConfigDir: configDir(id) })),
    sessionBundleSource: (origin, sessionId, signal) => {
      asked.push({ origin, sessionId })
      return source(origin, sessionId, signal)
    },
  }).app
  const fromPeer = (sessions: Record<string, StoredSession>): SessionBundleSource => async (_origin, sessionId) => {
    const exported = exportSessionBundle(sessionId, peerSources(sessions))
    return exported.ok ? JSON.parse(JSON.stringify(exported.bundle)) : undefined
  }
  const send = async (app: { fetch: (r: Request) => Response | Promise<Response> }, messages: Message[], headers: Record<string, string> = {}) => {
    const response = await app.fetch(new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-opencode-session": "ses_moved", ...headers },
      body: JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 64, messages }),
    }))
    expect(response.status).toBe(200)
    await response.json()
    return queries.at(-1)!
  }
  const requestLine = (): string | undefined => logSpy.mock.calls.map((call: unknown[]) => String(call[0]))
    .filter((line: string) => line.includes("adapter=") && line.includes("msgCount=")).at(-1)
  const pullField = (): string | undefined => requestLine()?.match(/ pull=(\S+)/)?.[1]
  const turn = [user("first"), assistant("one"), user("second")]

  it("resumes the pulled transcript on the account it ran on, not the first in the order", async () => {
    source = fromPeer({ "acct2:ses_moved": peerSession() })
    const query = await send(start(), turn, { [SESSION_FROM_HEADER]: PEER })

    expect(asked).toEqual([{ origin: PEER, sessionId: "ses_moved" }])
    expect(query.configDir).toBe(configDir("acct2"))
    // Resumed through Meridian's managed fork of the pulled session, as every resume is.
    expect(query.resume).toBeDefined()
    expect(requestLine()).toContain(`lineage=continuation session=${CLAUDE_SESSION.slice(0, 8)} pull=resumed`)
    const installed = transcriptPath({ sessionId: CLAUDE_SESSION, configDir: configDir("acct2"), projectDir: query.cwd })!
    expect(readFileSync(installed, "utf8").startsWith(TRANSCRIPT)).toBe(true)
    expect(lookupSharedSession("acct2:ses_moved")).toBeDefined()
    expect(lookupSharedSession("acct1:ses_moved")).toBeUndefined()
  })

  it("asks nobody without the header", async () => {
    source = fromPeer({ "acct2:ses_moved": peerSession() })
    const query = await send(start(), turn)

    expect(asked).toEqual([])
    expect(query.resume).toBeUndefined()
    expect(pullField()).toBeUndefined()
  })

  it("asks nobody for a session this Meridian holds a mapping of", async () => {
    source = fromPeer({ "acct2:ses_moved": peerSession() })
    const app = start()
    await send(app, [user("first")])
    await send(app, turn, { [SESSION_FROM_HEADER]: PEER })

    expect(asked).toEqual([])
    expect(pullField()).toBe("replay:local-mapping")
  })

  it("asks nobody when the pull is switched off", async () => {
    saveSettings({ sessionPull: false })
    source = fromPeer({ "acct2:ses_moved": peerSession() })
    const query = await send(start(), turn, { [SESSION_FROM_HEADER]: PEER })

    expect(asked).toEqual([])
    expect(query.resume).toBeUndefined()
    expect(pullField()).toBe("replay:off")
  })

  it.each([
    ["the peer holds no such session", () => fromPeer({}), "replay:peer-refused"],
    ["the account is not served here", () => async () => ({ ...JSON.parse(JSON.stringify((exportSessionBundle("ses_moved", peerSources({ "acct2:ses_moved": peerSession() })) as any).bundle)), account: { profileId: "acct9" } }), "replay:account-missing"],
    ["the stored history is not this conversation's", () => fromPeer({ "acct2:ses_moved": peerSession([user("other")]) }), "replay:lineage"],
    ["the answer is not a bundle", () => async () => ({ transcript: "x" }), "replay:bundle-invalid"],
    ["the peer fails", () => async () => { throw new Error("connection refused") }, "replay:peer-failed"],
  ] as const)("replays as before when %s", async (_name, make, outcome) => {
    source = make() as SessionBundleSource
    const query = await send(start(), turn, { [SESSION_FROM_HEADER]: PEER })

    expect(query.resume).toBeUndefined()
    expect(pullField()).toBe(outcome)
    expect(lookupSharedSession("acct2:ses_moved")?.claudeSessionId).not.toBe(CLAUDE_SESSION)
  })

  it("replays within the pull's time limit when the peer does not answer", async () => {
    source = (_origin, _sessionId, signal) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)))
    const started = Date.now()
    const query = await send(start(), turn, { [SESSION_FROM_HEADER]: PEER })

    expect(Date.now() - started).toBeLessThan(transfer.SESSION_PULL_TIMEOUT_MS + 3_000)
    expect(query.resume).toBeUndefined()
    expect(pullField()).toBe("replay:peer-slow")
  })

  it("keeps a transcript of this Meridian's own that the pulled one does not contain", async () => {
    source = fromPeer({ "acct2:ses_moved": peerSession() })
    const app = start()
    const probe = await send(app, [user("probe")], { "x-opencode-session": "ses_probe" })
    const target = transcriptPath({ sessionId: CLAUDE_SESSION, configDir: configDir("acct2"), projectDir: probe.cwd })!
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, '{"own":"newer"}\n')

    const query = await send(app, turn, { [SESSION_FROM_HEADER]: PEER })

    expect(query.resume).toBeUndefined()
    expect(pullField()).toBe("replay:local-newer")
    expect(readFileSync(target, "utf8")).toBe('{"own":"newer"}\n')
    expect(existsSync(target)).toBe(true)
  })
})
