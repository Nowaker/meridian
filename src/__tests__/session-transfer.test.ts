/**
 * A session that moved here from another Meridian (`x-meridian-session-from`):
 * its bundle is read where it ran last, checked against the request and
 * installed for the account it ran on, so the turn resumes instead of
 * replaying (proxy/sessionTransfer.ts). Every failure replays as before.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { installSdkMock } from "./sdkMock"
import { installLoggerMock } from "./loggerMock"
import { installMcpToolsMock } from "./mcpToolsMock"
import { assistantMessage, resolveMockSdkSessionId } from "./helpers"
import { createPriorityAttestation } from "../../plugin/priority-attestation"

type Query = { resume?: string; configDir?: string; cwd?: string }
let queries: Query[] = []
/** When set, the next query fails before it answers. */
let failNext = false
installSdkMock(() => ({
  query: (params: any) => {
    queries.push({ resume: params.options?.resume, configDir: params.options?.env?.CLAUDE_CONFIG_DIR, cwd: params.options?.cwd })
    const sessionId = resolveMockSdkSessionId(params.options, "test-session")
    const fail = failNext
    failNext = false
    return (async function* () {
      if (fail) throw new Error("Claude Code process exited with code 1")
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
const { loadSettings, saveSettings } = await import("../settings")
const { setSessionStoreDir, lookupSharedSession } = await import("../proxy/sessionStore")
const { computeLineageHash, computeMessageHashes, computeMessageBlockHashes } = await import("../proxy/session/lineage")
const transfer = await import("../proxy/sessionTransfer")
const {
  SESSION_FROM_HEADER, checkSessionBundle, claudeProjectDirName, createTranscriptFile, decodeSessionBundle, encodeSessionBundle, exportSessionBundle, transcriptPath,
} = transfer
const { rememberOrganization } = await import("../proxy/organizationName")
const { Hono } = await import("hono")
const { httpSessionBundleSource, sessionTransferRoute, SessionPullRefusal } = await import("../proxy/sessionTransferRoute")
const { bearerSecret, readSessionTransferSecrets, sessionTransferSecretMatches } = await import("../proxy/sessionTransferSecret")
const { CacheKeepaliveScheduler } = await import("../proxy/cacheKeepalive")
const { configPath } = await import("../configDir")
const { openCodePrimaryAgentContextHash } = await import("../proxy/adapters/opencodeAgentContext")
const bearer = (secret: string) => ({ authorization: `Bearer ${secret}` })
type SessionBundle = import("../proxy/sessionTransfer").SessionBundle
type SessionBundleSource = import("../proxy/sessionTransfer").SessionBundleSource
type StoredSession = import("../proxy/sessionStore").StoredSession

type Message = { role: string; content: unknown }
const user = (text: string): Message => ({ role: "user", content: [{ type: "text", text }] })
const assistant = (text: string): Message => ({ role: "assistant", content: [{ type: "text", text }] })
const CLAUDE_SESSION = "0b0c5b8e-3d4f-4c1a-9e2b-7f6a5d4c3b2a"
const REPLY_UUID = "5c0ffee0-1234-4abc-8def-0123456789ab"
const TRANSCRIPT = '{"type":"user","message":{"role":"user","content":"first"}}\n{"type":"assistant","message":{"role":"assistant","content":"one"}}\n'
const ACCOUNT = "11111111-1111-4111-8111-111111111111"
const ACCOUNT_1 = "55555555-5555-4555-8555-555555555555"
const ORGANIZATION = "33333333-3333-4333-8333-333333333333"

let root: string
// The settings file is the whole test run's: what these tests set (routing,
// profile order, session pull) put every later file on pool routing.
let settingsBefore: Record<string, unknown> = {}
beforeAll(() => { settingsBefore = { ...loadSettings() } })
afterAll(() => {
  const changed = { ...loadSettings() } as Record<string, unknown>
  saveSettings(Object.fromEntries([...new Set([...Object.keys(changed), ...Object.keys(settingsBefore)])].map(key => [key, settingsBefore[key]])))
})
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "meridian-transfer-")) })
afterEach(() => rmSync(root, { recursive: true, force: true }))

/** A peer's mapping after one turn of `[first]` answered `one`, its transcript on disk. */
function peerSession(history: Message[] = [user("first")], transcript = TRANSCRIPT, overrides: Partial<StoredSession> = {}): StoredSession {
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
    ...overrides,
  }
}

function peerSources(sessions: Record<string, StoredSession>, overrides: Partial<Parameters<typeof exportSessionBundle>[1]> = {}) {
  return {
    accounts: ["acct1", "acct2"],
    mappingKey: (profileId: string, sessionId: string) => `${profileId}:${sessionId}`,
    lookup: (key: string) => sessions[key] ? { session: sessions[key]!, generation: "g1" } : undefined,
    identityOf: (id: string) => id === "acct2" ? { accountUuid: ACCOUNT, organizationUuid: ORGANIZATION }
      : id === "acct1" ? { accountUuid: ACCOUNT_1, organizationUuid: ORGANIZATION } : undefined,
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
  it("creates it whole, readable only by this user, and leaves no temporary file", () => {
    const path = join(root, "projects", "p", `${CLAUDE_SESSION}.jsonl`)
    expect(createTranscriptFile(path, Buffer.from(TRANSCRIPT))).toBe("created")
    expect(readFileSync(path, "utf8")).toBe(TRANSCRIPT)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(readdirSync(dirname(path))).toEqual([`${CLAUDE_SESSION}.jsonl`])
  })

  it("never writes over a file already there", () => {
    const path = join(root, `${CLAUDE_SESSION}.jsonl`)
    writeFileSync(path, "own\n")
    expect(createTranscriptFile(path, Buffer.from(TRANSCRIPT))).toBe("exists")
    expect(readFileSync(path, "utf8")).toBe("own\n")
    expect(readdirSync(root)).toEqual([`${CLAUDE_SESSION}.jsonl`])
  })
})

describe("a bundle from the wire", () => {
  const bundle = (): SessionBundle => {
    const exported = exportSessionBundle("ses_moved", peerSources({ "acct2:ses_moved": peerSession() }))
    if (!exported.ok) throw new Error(exported.reason)
    return exported.bundle
  }

  /** The encoded bundle with its header line changed. */
  const withHeader = (change: (header: Record<string, any>) => Record<string, any>, transcript = Buffer.from(TRANSCRIPT)): Buffer => {
    const encoded = encodeSessionBundle(bundle())
    const header = JSON.parse(encoded.subarray(0, encoded.indexOf(0x0a)).toString("utf8"))
    return Buffer.concat([Buffer.from(`${JSON.stringify(change(header))}\n`), transcript])
  }

  it("carries the transcript's bytes as they are, after one line of everything else", () => {
    const encoded = encodeSessionBundle(bundle())
    expect(encoded.subarray(encoded.indexOf(0x0a) + 1).toString("utf8")).toBe(TRANSCRIPT)
    expect(decodeSessionBundle(encoded)).toEqual(bundle())
  })

  it("takes exactly the bundle's fields", () => {
    expect(decodeSessionBundle(withHeader(h => ({ ...h, token: "sk-ant" })))).toBeUndefined()
    expect(decodeSessionBundle(withHeader(h => ({ ...h, account: { ...h.account, accessToken: "x" } })))).toBeUndefined()
    expect(decodeSessionBundle(withHeader(h => ({ ...h, mapping: { ...h.mapping, currentTranscript: {} } })))).toBeUndefined()
    expect(decodeSessionBundle(Buffer.from("not a bundle"))).toBeUndefined()
  })

  it("carries the resume state beside the sections, and takes it only in its own shape", () => {
    const state = { toolNotice: { toolSearch: true, names: ["mcp__oc__read"] }, gitStatusNote: "none" as const }
    const exported = exportSessionBundle("ses_moved", peerSources({ "acct2:ses_moved": { ...peerSession(), ...state } }))
    if (!exported.ok) throw new Error(exported.reason)
    expect(exported.bundle.mapping).toMatchObject(state)
    expect(decodeSessionBundle(encodeSessionBundle(exported.bundle))?.mapping).toMatchObject(state)
    // Absent means what it means in the store: no notice yet, and the legacy note.
    expect(Object.keys(bundle().mapping)).not.toContain("gitStatusNote")
    for (const wrong of [{ gitStatusNote: "other" }, { toolNotice: { toolSearch: "yes", names: [] } }, { lastReplyReasked: false }]) {
      expect(decodeSessionBundle(withHeader(h => ({ ...h, mapping: { ...h.mapping, ...wrong } })))).toBeUndefined()
    }
  })

  it("refuses a session id that could name a path, a transcript over the limit, and a cut-off transcript", () => {
    expect(decodeSessionBundle(withHeader(h => ({ ...h, sessionId: "../x" })))).toBeUndefined()
    expect(decodeSessionBundle(withHeader(h => ({ ...h, transcriptBytes: transfer.SESSION_BUNDLE_MAX_BYTES + 1 })))).toBeUndefined()
    expect(decodeSessionBundle(withHeader(h => h, Buffer.from(TRANSCRIPT.slice(0, 20))))).toBeUndefined()
  })
})

describe("reading a session's bundle where it ran last", () => {
  it("takes the account the session used last, its mapping without local paths and its transcript", () => {
    const older = { ...peerSession(), lastUsedAt: 1 }
    const exported = exportSessionBundle("ses_moved", peerSources({ "acct1:ses_moved": older, "acct2:ses_moved": peerSession() }))

    expect(exported.ok && exported.bundle.account).toEqual({ profileId: "acct2", accountUuid: ACCOUNT, organizationUuid: ORGANIZATION })
    expect(exported.ok && exported.bundle.transcript.toString("utf8")).toBe(TRANSCRIPT)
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
  const bundle = (account: SessionBundle["account"] = { profileId: "acct2", accountUuid: ACCOUNT }): SessionBundle => {
    const exported = exportSessionBundle("ses_moved", peerSources({ "acct2:ses_moved": peerSession() }))
    if (!exported.ok) throw new Error(exported.reason)
    return { ...exported.bundle, account }
  }
  const request = (overrides: Partial<Parameters<typeof checkSessionBundle>[1]> = {}) => ({
    sessionId: "ses_moved",
    identityOf: (id: string) => id === "acct2" ? { accountUuid: ACCOUNT, organizationUuid: ORGANIZATION } : null,
    messages: [user("first"), assistant("one"), user("second")] as any,
    ...overrides,
  })

  it("accepts a continuation of the stored history on an account served here", () => {
    expect(checkSessionBundle(bundle(), request())).toEqual({ ok: true })
  })

  // Functions: the bundle needs the test's folder, which exists only once a test runs.
  it.each([
    ["another client session", () => bundle(), () => request({ sessionId: "ses_other" }), "session-mismatch"],
    ["an account not served here", () => bundle({ profileId: "acct9", accountUuid: ACCOUNT }), () => request(), "account-missing"],
    ["the same account name under another identity", () => bundle({ profileId: "acct2", accountUuid: "22222222-2222-4222-8222-222222222222" }), () => request(), "account-unproven"],
    ["the same account but another organization", () => bundle({ profileId: "acct2", accountUuid: ACCOUNT, organizationUuid: "44444444-4444-4444-8444-444444444444" }), () => request(), "account-unproven"],
    ["an account name with no identity on the sending side", () => bundle({ profileId: "acct2" }), () => request(), "account-unproven"],
    ["an account name with no identity here", () => bundle(), () => request({ identityOf: () => ({}) }), "account-unproven"],
    ["a history the stored one does not begin", () => bundle(), () => request({ messages: [user("other"), assistant("one"), user("second")] as any }), "lineage"],
    ["a session whose last reply the client asked for again", () => ({ ...bundle(), mapping: { ...bundle().mapping, lastReplyReasked: true as const } }), () => request(), "reasked"],
  ] as const)("refuses %s", (_name, candidate, req, reason) => {
    expect(checkSessionBundle(candidate(), req())).toEqual({ ok: false, reason })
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
    rememberOrganization("acct2", { name: null, accountUuid: ACCOUNT, organizationUuid: ORGANIZATION, email: null })
    rememberOrganization("acct1", { name: null, accountUuid: ACCOUNT_1, organizationUuid: ORGANIZATION, email: null })
    failNext = false
    process.env.MERIDIAN_OPENCODE_ATTESTATION_KEY = TURN_KEY.toString("base64url")
    logSpy?.mockRestore()
    logSpy = spyOn(console, "error")
  })
  afterEach(() => {
    logSpy?.mockRestore()
    if (savedAttestationKey === undefined) delete process.env.MERIDIAN_OPENCODE_ATTESTATION_KEY
    else process.env.MERIDIAN_OPENCODE_ATTESTATION_KEY = savedAttestationKey
  })
  const savedAttestationKey = process.env.MERIDIAN_OPENCODE_ATTESTATION_KEY
  const TURN_KEY = Buffer.alloc(32, 0x71)
  const signed = (message: string, issuedAt: number): Record<string, string> => ({
    "x-opencode-agent-name": "build", "x-opencode-agent-mode": "primary",
    "x-meridian-opencode-turn": createPriorityAttestation({ generation: "oc1", sessionId: "ses_moved", agentId: "build", humanMessageId: message, issuedAt }, TURN_KEY)!,
  })

  const configDir = (id: string) => join(root, `config-${id}`)
  const start = () => createProxyServer({
    port: 0, host: "127.0.0.1", defaultProfile: "acct1",
    profiles: ["acct1", "acct2"].map(id => ({ id, claudeConfigDir: configDir(id) })),
    sessionBundleSource: (origin, sessionId, signal) => {
      asked.push({ origin, sessionId })
      return source(origin, sessionId, signal)
    },
  }).app
  const fromPeer = (sessions: Record<string, StoredSession>, overrides: Partial<Parameters<typeof exportSessionBundle>[1]> = {}): SessionBundleSource => async (_origin, sessionId) => {
    const exported = exportSessionBundle(sessionId, peerSources(sessions, overrides))
    return exported.ok ? encodeSessionBundle(exported.bundle) : undefined
  }
  const post = (app: { fetch: (r: Request) => Response | Promise<Response> }, messages: Message[], headers: Record<string, string> = {}) =>
    app.fetch(new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-opencode-session": "ses_moved", ...headers },
      body: JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 64, messages }),
    }))
  const send = async (app: { fetch: (r: Request) => Response | Promise<Response> }, messages: Message[], headers: Record<string, string> = {}) => {
    const response = await post(app, messages, headers)
    const body = await response.json() as { error?: { message?: string } }
    expect({ status: response.status, error: body.error?.message }).toEqual({ status: 200, error: undefined })
    return queries.at(-1)!
  }
  /** The transcripts in an account's project folder whose content is the peer's. */
  const installedTranscripts = (account: string, cwd: string): string[] => {
    const dir = dirname(transcriptPath({ sessionId: CLAUDE_SESSION, configDir: configDir(account), projectDir: cwd })!)
    return existsSync(dir) ? readdirSync(dir).filter(name => name.endsWith(".jsonl")).map(name => readFileSync(join(dir, name), "utf8")) : []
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
    expect(requestLine()).toMatch(/ lineage=continuation session=[0-9a-f]{8} pull=resumed /)
    expect(installedTranscripts("acct2", query.cwd!)).toEqual([TRANSCRIPT])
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

  it("asks nobody for a session whose own copy here the request continues cleanly", async () => {
    source = fromPeer({ "acct2:ses_moved": peerSession() })
    const app = start()
    await send(app, [user("first")])
    await send(app, turn, { [SESSION_FROM_HEADER]: PEER })

    expect(asked).toEqual([])
    expect(pullField()).toBe("replay:local-current")
  })

  // The way back: the conversation ran here on acct1, moved, took a turn on
  // the other Meridian (`elsewhere`), and returns. This copy lacks that turn.
  const back = [user("first"), assistant("ok"), user("second"), assistant("elsewhere"), user("third")]
  // As the peer published it: under the same primary agent the signed turns name.
  const peerAfterMove = () => fromPeer({ "acct1:ses_moved": peerSession([user("first"), assistant("ok"), user("second")], undefined, {
    resumeContextHash: openCodePrimaryAgentContextHash("primary", "build"),
  }) })

  it("replaces its own older copy with the pulled one when the conversation comes back", async () => {
    const app = start()
    await send(app, [user("first")])
    source = peerAfterMove()

    const query = await send(app, back, { [SESSION_FROM_HEADER]: PEER })

    expect(asked).toHaveLength(1)
    expect(query.configDir).toBe(configDir("acct1"))
    expect(requestLine()).toMatch(/ lineage=continuation session=[0-9a-f]{8} pull=resumed /)
    expect(requestLine()).not.toContain("replay=")
  })

  it("keeps the route with the replaced copy, so the turn after needs no new proof", async () => {
    const app = start()
    await send(app, [user("first")], signed("m1", 1_000))
    source = peerAfterMove()
    await send(app, back, { ...signed("m2", 2_000), [SESSION_FROM_HEADER]: PEER })
    expect(pullField()).toBe("resumed")
    expect(requestLine()).toMatch(/ lineage=continuation session=[0-9a-f]{8} pull=resumed /)
    expect(requestLine()).not.toContain("replay=")

    const next = await send(app, [...back, assistant("ok"), user("fourth")], signed("m3", 3_000))

    expect(next.resume).toBeDefined()
    expect(requestLine()).toContain("lineage=continuation")
  })

  it("leaves the conversation as usable as before when the turn fails after the install", async () => {
    const app = start()
    await send(app, [user("first")], signed("m1", 1_000))
    source = peerAfterMove()
    failNext = true
    const failed = await post(app, back, { ...signed("m2", 2_000), [SESSION_FROM_HEADER]: PEER })
    await failed.text()
    expect(failed.status).not.toBe(200)
    expect(pullField()).toBe("resumed")

    // The next attempt of that message, without the header, is served as it
    // would have been without the pull.
    await send(app, back, signed("m3", 3_000))
    expect(requestLine()).not.toContain("pull=")
  })

  it("resumes its own old transcript untouched after a return whose turn failed, once the user undoes to before it", async () => {
    const app = start()
    const first = await send(app, [user("first")], signed("m1", 1_000))
    const oldSession = lookupSharedSession("acct1:ses_moved")!.claudeSessionId
    const oldFile = transcriptPath({ sessionId: oldSession, configDir: configDir("acct1"), projectDir: first.cwd })!
    mkdirSync(dirname(oldFile), { recursive: true })
    writeFileSync(oldFile, '{"turn":"first"}\n')

    // Return, and the turn fails after the install.
    source = peerAfterMove()
    failNext = true
    await (await post(app, back, { ...signed("m2", 2_000), [SESSION_FROM_HEADER]: PEER })).text()
    expect(pullField()).toBe("resumed")

    // Undo to the old point, then the next turn: no header, the history as it was.
    const undone = await send(app, [user("first"), assistant("ok"), user("again")], signed("m3", 3_000))

    // Whichever copy holds the conversation now, the turn never continues
    // over the undone steps: its own old transcript was never written to,
    // and the pulled copy, if it stayed, resumes only up to the undo point.
    expect(undone.resume).toBeDefined()
    expect(readFileSync(oldFile, "utf8")).toBe('{"turn":"first"}\n')
    const line = requestLine()!
    const resumedOld = line.includes(`lineage=continuation session=${oldSession.slice(0, 8)} `)
    const undoneToTheMessage = line.includes(` lineage=undo session=`) && line.includes(` rollback=${REPLY_UUID.slice(0, 8)}`)
    expect({ resumedOld, undoneToTheMessage, line }).toMatchObject(resumedOld ? { resumedOld: true } : { undoneToTheMessage: true })
  })

  /** The routing settings as a signed-in browser on this machine calls them. */
  const routingApi = (app: { fetch: (r: Request) => Response | Promise<Response> }, method: string, body?: unknown) => app.fetch(new Request("http://localhost/settings/api/routing", {
    method, headers: { "Content-Type": "application/json", origin: "http://localhost", "sec-fetch-site": "same-origin" },
    body: body === undefined ? undefined : JSON.stringify(body),
  }))
  /** The routing settings as Vibeterm writes them: on loopback, no browser headers. */
  const fromLoopback = (app: { fetch: (r: Request, env?: unknown) => Response | Promise<Response> }, body: unknown, headers: Record<string, string> = {}) =>
    app.fetch(new Request("http://127.0.0.1/settings/api/routing", {
      method: "PUT", headers: { host: "127.0.0.1", "Content-Type": "application/json", ...headers }, body: JSON.stringify(body),
    }), { incoming: { socket: { remoteAddress: "127.0.0.1" } } })

  it("keeps its peer list as HTTPS origins only, and says it can pull only with that list and the secret", async () => {
    const app = start()
    const capable = async () => ((await (await routingApi(app, "GET")).json()) as { capabilities: string[] }).capabilities.includes("session-transcript-pull-v1")
    for (const bad of [["http://meridian.test"], ["https://meridian.test/path"], ["https://u:p@meridian.test"], "https://meridian.test", Array(17).fill("https://a.test")]) {
      expect((await fromLoopback(app as any, { sessionPullPeers: bad })).status).toBe(400)
    }
    expect((await fromLoopback(app as any, { sessionPullPeers: ["https://meridian-dev.mini.ts.nowaker.net/", "https://meridian-dev.mini.ts.nowaker.net"] })).status).toBe(200)
    expect(((await (await routingApi(app, "GET")).json()) as { sessionPullPeers: string[] }).sessionPullPeers).toEqual(["https://meridian-dev.mini.ts.nowaker.net"])
    expect(await capable()).toBe(false)

    const secretFile = configPath("session-transfer.secret")
    writeFileSync(secretFile, `${"S".repeat(43)}\n`, { mode: 0o600 })
    try {
      expect(await capable()).toBe(true)
      expect((await fromLoopback(app as any, { sessionPullPeers: null })).status).toBe(200)
      expect(await capable()).toBe(false)
    } finally {
      rmSync(secretFile, { force: true })
    }
  })

  it("lets only a direct loopback caller change where the secret may be sent, never a browser", async () => {
    const app = start()
    expect((await routingApi(app, "PUT", { sessionPullPeers: ["https://evil.example"] })).status).toBe(403)
    expect((await fromLoopback(app as any, { sessionPullPeers: ["https://evil.example"] }, { cookie: "meridian_session=x" })).status).toBe(403)
    expect((await fromLoopback(app as any, { sessionPullPeers: ["https://evil.example"] }, { origin: "http://127.0.0.1" })).status).toBe(403)
    expect(((await (await routingApi(app, "GET")).json()) as { sessionPullPeers: string[] }).sessionPullPeers).toEqual([])
    // Other routing settings stay as they were for the page.
    expect((await routingApi(app, "PUT", { sessionPlacement: false })).status).toBe(200)
  })

  it("does not take a copy from another account than the one this conversation lives on here", async () => {
    const app = start()
    await send(app, [user("first")])
    source = fromPeer({ "acct2:ses_moved": peerSession([user("first"), assistant("ok"), user("second")]) })

    const query = await send(app, back, { [SESSION_FROM_HEADER]: PEER })

    expect(pullField()).toBe("replay:account-not-home")
    expect(query.resume).toBeUndefined()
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
    ["the account is not served here", () => async () => encodeSessionBundle({ ...(exportSessionBundle("ses_moved", peerSources({ "acct2:ses_moved": peerSession() })) as any).bundle, account: { profileId: "acct9", accountUuid: ACCOUNT } }), "replay:account-missing"],
    ["the account's identity is another", () => fromPeer({ "acct2:ses_moved": peerSession() }, { identityOf: () => ({ accountUuid: "22222222-2222-4222-8222-222222222222" }) }), "replay:account-unproven"],
    ["the stored history is not this conversation's", () => fromPeer({ "acct2:ses_moved": peerSession([user("other")]) }), "replay:lineage"],
    ["the answer is not a bundle", () => async () => Buffer.from('{"transcript":"x"}\n'), "replay:bundle-invalid"],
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

  it("never changes a transcript file of this Meridian's own: the pulled one gets a name of its own", async () => {
    source = fromPeer({ "acct2:ses_moved": peerSession() })
    const app = start()
    const probe = await send(app, [user("probe")], { "x-opencode-session": "ses_probe" })
    const own = transcriptPath({ sessionId: CLAUDE_SESSION, configDir: configDir("acct2"), projectDir: probe.cwd })!
    mkdirSync(dirname(own), { recursive: true })
    writeFileSync(own, '{"own":"transcript"}\n')

    await send(app, turn, { [SESSION_FROM_HEADER]: PEER })

    expect(pullField()).toBe("resumed")
    expect(readFileSync(own, "utf8")).toBe('{"own":"transcript"}\n')
    expect(installedTranscripts("acct2", probe.cwd!).sort()).toEqual([TRANSCRIPT, '{"own":"transcript"}\n'].sort())
  })
})

describe("the route a Meridian serves bundles on, and the source that asks it", () => {
  const SECRET = "S".repeat(43)
  const OLD = "O".repeat(43)
  let served: string[]
  let answering: boolean
  let server: ReturnType<typeof Bun.serve>

  beforeEach(() => {
    served = []
    answering = false
    const app = new Hono()
    app.get("/session-transfer/:sessionId", sessionTransferRoute({
      enabled: () => true,
      secrets: () => ({ current: SECRET, previous: { secret: OLD, until: Date.now() + 60_000 } }),
      sources: () => peerSources({ "acct2:ses_moved": peerSession() }, { answering: () => answering }),
      log: () => {},
      served: sessionId => { served.push(sessionId) },
    }))
    server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: app.fetch })
  })
  afterEach(() => server.stop(true))

  const ask = (sessionId: string, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${server.port}/session-transfer/${sessionId}`, { headers })
  const answer = async (response: Response) => ({ status: response.status, body: await response.text() })

  it("serves the bundle with the secret, and says the session lives elsewhere now", async () => {
    const response = await ask("ses_moved", bearer(SECRET))

    expect(response.status).toBe(200)
    expect(decodeSessionBundle(Buffer.from(await response.arrayBuffer()))?.transcript.toString("utf8")).toBe(TRANSCRIPT)
    expect(served).toEqual(["ses_moved"])
  })

  it("answers every request without the right secret the same 401, whether the session exists or not", async () => {
    const refused = await answer(await ask("ses_moved"))
    expect(refused.status).toBe(401)
    for (const [sessionId, headers] of [
      ["ses_other", {}], ["ses_moved", bearer("W".repeat(43))], ["ses_other", bearer("W".repeat(43))],
      ["ses_moved", { authorization: SECRET }], ["ses_moved", { "x-meridian-session-transfer-secret": SECRET }],
    ] as const) {
      expect(await answer(await ask(sessionId, headers))).toEqual(refused)
    }
    expect(served).toEqual([])
  })

  it("tells only a caller with the secret that a session is not here", async () => {
    expect((await ask("ses_other", bearer(SECRET))).status).toBe(404)
  })

  it("reads the secret only from a bearer token of its own form", () => {
    expect(bearerSecret(`Bearer ${SECRET}`)).toBe(SECRET)
    for (const value of [undefined, SECRET, `bearer ${SECRET}`, `Bearer ${SECRET} `, `Bearer ${SECRET}x`, "Bearer short"]) {
      expect(bearerSecret(value)).toBeUndefined()
    }
  })

  it("refuses a browser, whatever it sends", async () => {
    const browsers: Record<string, string>[] = [{ origin: "https://evil.example" }, { cookie: "a=b" }, { "sec-fetch-site": "cross-site" }]
    for (const header of browsers) {
      expect((await ask("ses_moved", { ...bearer(SECRET), ...header })).status).toBe(403)
    }
  })

  it("refuses a session whose turn runs there", async () => {
    answering = true
    expect((await ask("ses_moved", bearer(SECRET))).status).toBe(409)
  })

  it("takes the previous secret only until its time is up", () => {
    const secrets = { current: SECRET, previous: { secret: OLD, until: 1_000 } }
    expect(sessionTransferSecretMatches(OLD, secrets, 999)).toBe(true)
    expect(sessionTransferSecretMatches(OLD, secrets, 1_000)).toBe(false)
    expect(sessionTransferSecretMatches(SECRET, secrets, 5_000)).toBe(true)
    expect(sessionTransferSecretMatches(undefined, secrets)).toBe(false)
    expect(sessionTransferSecretMatches(SECRET, undefined)).toBe(false)
  })

  it("reads the secret file only when no one else may read it, and only in its own format", () => {
    const file = join(root, "session-transfer.secret")
    expect(readSessionTransferSecrets(file)).toBeUndefined()
    writeFileSync(file, `${SECRET}\n${OLD} 1234\n`, { mode: 0o600 })
    expect(readSessionTransferSecrets(file)).toEqual({ current: SECRET, previous: { secret: OLD, until: 1234 } })
    writeFileSync(file, `${SECRET}\n`, { mode: 0o644 })
    require("node:fs").chmodSync(file, 0o644)
    expect(() => readSessionTransferSecrets(file)).toThrow()
    require("node:fs").chmodSync(file, 0o600)
    writeFileSync(file, "short\n")
    expect(() => readSessionTransferSecrets(file)).toThrow()
  })

  const PEER = "https://peer.test"
  const viaPeer = (target: () => string) => ((url: string, init: RequestInit) =>
    fetch(url.replace(PEER, target()), init)) as unknown as typeof fetch
  const source = (overrides: Partial<Parameters<typeof httpSessionBundleSource>[0]> = {}) => httpSessionBundleSource({
    peers: () => [PEER], secrets: () => ({ current: SECRET }), fetch: viaPeer(() => `http://127.0.0.1:${server.port}`), ...overrides,
  })
  const refusal = (promise: Promise<unknown>) => promise.then(() => "answered", (error: unknown) => error instanceof SessionPullRefusal ? error.reason : String(error))

  it("fetches a bundle from a peer on its list", async () => {
    const bytes = await source()(PEER, "ses_moved", AbortSignal.timeout(5_000))
    expect(decodeSessionBundle(bytes!)?.sessionId).toBe("ses_moved")
  })

  it("never asks, and never sends the secret to, an origin that is not on its list or not HTTPS", async () => {
    let asked = 0
    const counting = (() => { asked++; return Promise.resolve(new Response("", { status: 404 })) }) as unknown as typeof fetch
    expect(await refusal(source({ fetch: counting })("https://evil.example", "ses_moved", AbortSignal.timeout(5_000)))).toBe("peer-unknown")
    expect(await refusal(source({ fetch: counting, peers: () => ["http://peer.test"] })("http://peer.test", "ses_moved", AbortSignal.timeout(5_000)))).toBe("peer-unknown")
    expect(await refusal(source({ fetch: counting })(`${PEER}/path`, "ses_moved", AbortSignal.timeout(5_000)))).toBe("peer-unknown")
    expect(await refusal(source({ fetch: counting, secrets: () => undefined })(PEER, "ses_moved", AbortSignal.timeout(5_000)))).toBe("no-secret")
    expect(asked).toBe(0)
  })

  it("follows no redirect, and reads a refusal as no bundle", async () => {
    const redirecting = (() => Promise.resolve(new Response("", { status: 302, headers: { location: "https://evil.example/" } }))) as unknown as typeof fetch
    expect(await refusal(source({ fetch: redirecting })(PEER, "ses_moved", AbortSignal.timeout(5_000)))).toBe("peer-failed")
    answering = true
    expect(await source()(PEER, "ses_moved", AbortSignal.timeout(5_000))).toBeUndefined()
    expect(await source({ secrets: () => ({ current: "W".repeat(43) }) })(PEER, "ses_moved", AbortSignal.timeout(5_000))).toBeUndefined()
  })

  it("asks once more with the previous secret while a changed one has not reached the peer", async () => {
    // This side moved on to NEW; the peer still holds only SECRET as its current one.
    const NEW = "N".repeat(43)
    const rotated = (until: number) => source({ secrets: () => ({ current: NEW, previous: { secret: SECRET, until } }), now: () => 1_000 })
    expect(decodeSessionBundle((await rotated(2_000)(PEER, "ses_moved", AbortSignal.timeout(5_000)))!)?.sessionId).toBe("ses_moved")
    expect(await rotated(1_000)(PEER, "ses_moved", AbortSignal.timeout(5_000))).toBeUndefined()
  })

  it("keeps the session's cache warm here again once it comes back, after serving its bundle stopped that", () => {
    let now = 0
    const beats: string[] = []
    const scheduler = new CacheKeepaliveScheduler<string>({
      now: () => now, currentSessionId: () => "sdk", retryMs: 30_000,
      beat: (_recipe, sessionId) => { beats.push(sessionId); return Promise.resolve("reached" as const) },
    })
    const turn = () => {
      scheduler.noteTurnStart("opencode:ses_moved", now)
      scheduler.noteTurnEnd("opencode:ses_moved", { recipe: "r", startedAt: now, tier: "1h" })
    }
    turn()
    // What serving its bundle does (server.ts, sessionTransferRoute's `served`).
    for (const key of scheduler.keysForSession("ses_moved")) scheduler.forget(key)
    now += 56 * 60_000
    scheduler.tick()
    expect(beats).toEqual([])

    // Its next turn here tracks it again by itself.
    turn()
    now += 56 * 60_000
    scheduler.tick()
    expect(beats).toEqual(["sdk"])
    scheduler.stop()
  })
})

describe("what a bundle carries of a session's mapping", () => {
  it("names every field of StoredSession, either carried or left out on purpose", () => {
    // The interface as written: a field added there and not here fails this test (and tsc).
    const source = readFileSync(join(import.meta.dir, "../proxy/sessionStore.ts"), "utf8")
    const body = /export interface StoredSession \{([\s\S]*?)\n\}/.exec(source)?.[1] ?? ""
    const fields = [...body.matchAll(/^  ([A-Za-z]+)\??:/gm)].map(match => match[1]!)
    expect(fields.length).toBeGreaterThan(15)
    const exported = exportSessionBundle("ses_moved", peerSources({ "acct2:ses_moved": {
      // Every optional field set, so each one the bundle carries shows.
      ...peerSession(), instructionSections: { seen: {} }, toolNotice: { toolSearch: true, names: ["x"] }, gitStatusNote: "none", lastReplyReasked: true,
      resumeContextHash: "a".repeat(64), passthroughToolCallAssistantUuid: "55555555-5555-4555-8555-555555555555", passthroughToolCallIds: ["t1"],
    } as any }))
    if (!exported.ok) throw new Error(exported.reason)
    const carried = new Set(Object.keys(exported.bundle.mapping))
    const leftOut = new Set(Object.keys(transfer.MAPPING_FIELDS_LEFT_OUT))
    expect(fields.filter(field => !carried.has(field) && !leftOut.has(field))).toEqual([])
    expect([...leftOut].filter(field => carried.has(field))).toEqual([])
  })
})
