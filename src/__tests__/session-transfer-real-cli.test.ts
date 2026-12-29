/**
 * A conversation moved between two real Meridians, each in a process of its
 * own with its own folders and the real bundled Claude Code, against a
 * loopback API. Meridian A serves the first turn; Meridian B gets the second
 * with `x-meridian-session-from` naming A, pulls the bundle over HTTPS (a TLS
 * terminator stands in for Caddy, its CA trusted through NODE_EXTRA_CA_CERTS)
 * and resumes it. What B sends upstream must be what A itself sends for the
 * same turn. Then every refusal replays as before.
 *
 * No credentials and no network. Runs in its own `bun test` process
 * (package.json).
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { randomBytes } from "node:crypto"
import { createCaptureCertificates } from "../proxy/debugCapture"
import { SESSION_FROM_HEADER } from "../proxy/sessionTransfer"

const cli = join(dirname(createRequire(import.meta.url).resolve("@anthropic-ai/claude-code/package.json")), "bin/claude.exe")
const FIXTURE = resolve("src/__tests__/fixtures/session-transfer-meridian.ts")
const ORGANIZATION = "33333333-3333-4333-8333-333333333333"
const UUIDS: Record<string, string> = {
  acct1: "11111111-1111-4111-8111-111111111111",
  acct2: "22222222-2222-4222-8222-222222222222",
  acct3: "44444444-4444-4444-8444-444444444444",
}
const SECRET = randomBytes(32).toString("base64url")

type Sent = { key: string | null; body: string }
let root: string
let sent: Sent[] = []
let replies = 0
/** A request whose body holds this marker waits until `release` is called. */
let hold: { marker: string; release: () => void; held: Promise<void>; reached: () => void } | undefined
/** Paths of the peer's route the TLS terminator answers slower than a pull may wait. */
const slowSessions = new Set<string>()
let api: ReturnType<typeof Bun.serve>
let terminator: ReturnType<typeof Bun.serve>
let peerOrigin = ""
/** The Meridian behind the peer's direct name: A, or C for the packaged-CLI pair. */
let peerPort = () => A.port

const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`

type Meridian = { name: string; port: number; config: string; log: () => string; stop: () => void }
const meridians: Meridian[] = []

async function startMeridian(name: string, accounts: readonly string[], order: readonly string[], env: Record<string, string> = {}, settings?: object): Promise<Meridian> {
  const base = join(root, name)
  const config = join(base, "config")
  for (const dir of [config, join(base, "sessions"), join(base, "home")]) mkdirSync(dir, { recursive: true })
  if (settings) writeFileSync(join(config, "settings.json"), JSON.stringify(settings))
  const child = Bun.spawn([process.execPath, FIXTURE], {
    env: {
      PATH: process.env.PATH ?? "", TMPDIR: tmpdir(), HOME: join(base, "home"),
      MERIDIAN_CONFIG_DIR: config, MERIDIAN_SESSION_DIR: join(base, "sessions"),
      MERIDIAN_CLAUDE_PATH: cli, MERIDIAN_PASSTHROUGH: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      TRANSFER_FIXTURE: JSON.stringify({
        accounts: accounts.map(id => ({ id, accountUuid: UUIDS[id] })), order, upstream: `http://127.0.0.1:${api.port}`,
        peers: [peerOrigin], secret: SECRET, organizationUuid: ORGANIZATION,
      }),
      ...env,
    },
    stdout: "pipe", stderr: "pipe",
  })
  let log = ""
  void (async () => { for await (const chunk of child.stderr) log += new TextDecoder().decode(chunk) })()
  let out = ""
  const port = await (async () => {
    for await (const chunk of child.stdout) {
      out += new TextDecoder().decode(chunk)
      const ready = /READY (\d+)/.exec(out)
      if (ready) return Number(ready[1])
    }
    throw new Error(`${name} did not start: ${log.slice(-2000)}`)
  })()
  const meridian = { name, port, config, log: () => log, stop: () => child.kill() }
  meridians.push(meridian)
  return meridian
}

let A: Meridian
let B: Meridian

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "meridian-transfer-cli-"))
  const certificates = createCaptureCertificates("localhost")
  writeFileSync(join(root, "ca.pem"), certificates.caPem)
  api = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (!new URL(request.url).pathname.endsWith("/v1/messages")) return Response.json({ input_tokens: 1 })
      const body = await request.text()
      sent.push({ key: request.headers.get("x-api-key"), body })
      if (hold && body.includes(hold.marker)) {
        hold.reached()
        await hold.held
      }
      const { model } = JSON.parse(body) as { model: string }
      const n = ++replies
      return new Response([
        event("message_start", { message: { id: `msg_${n}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } }),
        event("content_block_start", { index: 0, content_block: { type: "thinking", thinking: "", signature: "" } }),
        event("content_block_delta", { index: 0, delta: { type: "thinking_delta", thinking: `thinking ${n}` } }),
        event("content_block_delta", { index: 0, delta: { type: "signature_delta", signature: `SIG-${n}-${"A".repeat(40)}` } }),
        event("content_block_stop", { index: 0 }),
        event("content_block_start", { index: 1, content_block: { type: "text", text: "" } }),
        event("content_block_delta", { index: 1, delta: { type: "text_delta", text: `Answer ${n}.` } }),
        event("content_block_stop", { index: 1 }),
        event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } }),
        event("message_stop", {}),
      ].join(""), { headers: { "content-type": "text/event-stream" } })
    },
  })
  // Caddy's place: TLS for the peer's direct name, forwarded to A on loopback.
  terminator = Bun.serve({
    hostname: "localhost", port: 0, tls: { cert: certificates.certPem, key: certificates.keyPem },
    async fetch(request) {
      const url = new URL(request.url)
      if ([...slowSessions].some(id => url.pathname.endsWith(`/${id}`))) await Bun.sleep(3_000)
      const headers = new Headers(request.headers)
      headers.set("host", `127.0.0.1:${peerPort()}`)
      // Passed through as Caddy does: the body's bytes as they are, still compressed.
      return fetch(`http://127.0.0.1:${peerPort()}${url.pathname}${url.search}`, { method: request.method, headers, redirect: "manual", decompress: false } as RequestInit)
    },
  })
  peerOrigin = `https://localhost:${terminator.port}`
  A = await startMeridian("A", ["acct2", "acct1", "acct3"], ["acct2", "acct1", "acct3"])
  B = await startMeridian("B", ["acct1", "acct2"], ["acct1", "acct2"], { NODE_EXTRA_CA_CERTS: join(root, "ca.pem") })
}, 60_000)

afterAll(() => {
  for (const meridian of meridians) meridian.stop()
  terminator?.stop(true)
  api?.stop(true)
  rmSync(root, { recursive: true, force: true })
})

type Message = { role: string; content: unknown }
const user = (text: string): Message => ({ role: "user", content: [{ type: "text", text }] })

/** One streamed turn of OpenCode's: the assistant message as the client keeps it, and what its Meridian sent upstream. */
async function turn(meridian: Meridian, session: string, messages: Message[], headers: Record<string, string> = {}): Promise<{ reply: Message; upstream: Sent | undefined; line: string }> {
  const before = sent.length
  const lines = () => meridian.log().split("\n").filter(line => line.includes("adapter=") && line.includes("msgCount="))
  const linesBefore = lines().length
  const response = await fetch(`http://127.0.0.1:${meridian.port}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-opencode-session": session, ...headers },
    body: JSON.stringify({ model: "claude-opus-5-5", max_tokens: 1024, stream: true, messages, thinking: { type: "enabled", budget_tokens: 1024 } }),
  })
  expect(response.status).toBe(200)
  const content: any[] = []
  for (const line of (await response.text()).split("\n")) {
    if (!line.startsWith("data: ")) continue
    const data = JSON.parse(line.slice(6))
    if (data.type === "content_block_start") content[data.index] = structuredClone(data.content_block)
    if (data.type === "content_block_delta") {
      const block = content[data.index]
      if (data.delta.type === "thinking_delta") block.thinking += data.delta.thinking
      if (data.delta.type === "signature_delta") block.signature = (block.signature ?? "") + data.delta.signature
      if (data.delta.type === "text_delta") block.text += data.delta.text
    }
  }
  const deadline = Date.now() + 10_000
  while (lines().length <= linesBefore && Date.now() < deadline) await Bun.sleep(20)
  return { reply: { role: "assistant", content: content.filter(Boolean) }, upstream: sent.slice(before).at(-1), line: lines().at(-1) ?? "" }
}
const pullOf = (line: string) => / pull=(\S+)/.exec(line)?.[1]

describe("a conversation moved between two real Meridians", () => {
  it("resumes on the other Meridian, on the same account, sending what the first one sends", async () => {
    const first = [user("S1 first question")]
    const one = await turn(A, "ses_s1", first)
    expect(one.upstream?.key).toBe("key-acct2")
    const history = [...first, one.reply, user("S1 second question")]

    const moved = await turn(B, "ses_s1", history, { [SESSION_FROM_HEADER]: peerOrigin })
    expect(pullOf(moved.line)).toBe("resumed")
    expect(moved.line).toContain("lineage=continuation")
    // B's own first account would have been acct1.
    expect(moved.upstream?.key).toBe("key-acct2")

    const stayed = await turn(A, "ses_s1", history)
    const b = JSON.parse(moved.upstream!.body), a = JSON.parse(stayed.upstream!.body)
    expect(b.tools).toEqual(a.tools)
    expect(b.system).toEqual(a.system)
    expect(JSON.stringify(b.messages)).toBe(JSON.stringify(a.messages))
    expect(moved.upstream!.body).not.toContain("<conversation_history>")
    expect(moved.upstream!.body).toContain(`SIG-${1}-`)
  })

  it("replays as before when its secret is not the peer's", async () => {
    const first = [user("S2 first question")]
    const one = await turn(A, "ses_s2", first)
    const secretFile = join(B.config, "session-transfer.secret")
    writeFileSync(secretFile, `${randomBytes(32).toString("base64url")}\n`, { mode: 0o600 })
    try {
      const moved = await turn(B, "ses_s2", [...first, one.reply, user("S2 second")], { [SESSION_FROM_HEADER]: peerOrigin })
      expect(pullOf(moved.line)).toBe("replay:peer-refused")
      expect(moved.upstream!.body).toContain("<conversation_history>")
    } finally {
      writeFileSync(secretFile, `${SECRET}\n`, { mode: 0o600 })
    }
  })

  it("never asks an origin that is not on its list", async () => {
    const first = [user("S3 first question")]
    const one = await turn(A, "ses_s3", first)
    const moved = await turn(B, "ses_s3", [...first, one.reply, user("S3 second")], { [SESSION_FROM_HEADER]: "https://evil.example" })
    expect(pullOf(moved.line)).toBe("replay:peer-unknown")
  })

  it("replays as before while the peer is still answering the session", async () => {
    const first = [user("S4 first question")]
    const one = await turn(A, "ses_s4", first)
    let release = () => {}
    let reached = () => {}
    const atUpstream = new Promise<void>(resolve => { reached = resolve })
    hold = { marker: "S4 held on A", held: new Promise<void>(resolve => { release = resolve }), release: () => release(), reached: () => reached() }
    const running = turn(A, "ses_s4", [...first, one.reply, user("S4 held on A")])
    await atUpstream
    try {
      const moved = await turn(B, "ses_s4", [...first, one.reply, user("S4 second")], { [SESSION_FROM_HEADER]: peerOrigin })
      expect(pullOf(moved.line)).toBe("replay:peer-refused")
    } finally {
      hold.release()
      hold = undefined
      await running
    }
  })

  it("replays within the pull's time limit when the peer is slow", async () => {
    const first = [user("S5 first question")]
    const one = await turn(A, "ses_s5", first)
    slowSessions.add("ses_s5")
    const moved = await turn(B, "ses_s5", [...first, one.reply, user("S5 second")], { [SESSION_FROM_HEADER]: peerOrigin })
    expect(pullOf(moved.line)).toBe("replay:peer-slow")
  })

  it("replays as before when the conversation ran on an account the other Meridian does not serve", async () => {
    const first = [user("S6 first question")]
    const one = await turn(A, "ses_s6", first, { "x-meridian-profile": "acct3" })
    expect(one.upstream?.key).toBe("key-acct3")
    const moved = await turn(B, "ses_s6", [...first, one.reply, user("S6 second")], { [SESSION_FROM_HEADER]: peerOrigin })
    expect(pullOf(moved.line)).toBe("replay:account-missing")
  })
})

describe("the system prompt a moved conversation started with", () => {
  // Claude Code 2.1.354 resumes with the system prompt its transcript recorded
  // (its prompt snapshot), so the bytes after a move are the first turn's
  // either way. What the transfer must carry is the record of which note the
  // session has, for Meridian's own view of it (query.ts, gitStatusNote).
  const systemOf = (sent: Sent | undefined) => JSON.stringify(JSON.parse(sent!.body).system)
  const CURRENT_NOTE = "taken when this SDK session started"
  /** The session store's files, write-ahead log included, as text. */
  const storeOf = (meridian: string) => {
    const dir = join(root, meridian, "sessions")
    return readdirSync(dir).filter(name => name.startsWith("sessions.db")).map(name => readFileSync(join(dir, name)).toString("latin1")).join("")
  }

  it("stays byte for byte after the move for a session with the current gitStatus note", async () => {
    const first = [user("S7 first question")]
    const one = await turn(A, "ses_s7", first)
    expect(systemOf(one.upstream)).toContain(CURRENT_NOTE)
    const moved = await turn(B, "ses_s7", [...first, one.reply, user("S7 second")], { [SESSION_FROM_HEADER]: peerOrigin })
    expect(pullOf(moved.line)).toBe("resumed")
    expect(systemOf(moved.upstream)).toBe(systemOf(one.upstream))
    expect(storeOf("B")).toContain('"gitStatusNote":"taken-at-start"')
  })

  it("stays byte for byte after the move for a session the packaged CLI started without the note", async () => {
    // Each resolves its packaged Claude Code (2.1.354), which runs without Git instructions.
    const packaged = { claudeExecutable: "bundled" }
    const C = await startMeridian("C", ["acct2", "acct1"], ["acct2", "acct1"], { MERIDIAN_CLAUDE_PATH: "" }, packaged)
    const D = await startMeridian("D", ["acct1", "acct2"], ["acct1", "acct2"], { MERIDIAN_CLAUDE_PATH: "", NODE_EXTRA_CA_CERTS: join(root, "ca.pem") }, packaged)
    peerPort = () => C.port
    try {
      const first = [user("S8 first question")]
      const one = await turn(C, "ses_s8", first)
      expect(one.upstream!.body).toContain("cc_version=2.1.354")
      expect(systemOf(one.upstream)).not.toContain("gitStatus")
      const moved = await turn(D, "ses_s8", [...first, one.reply, user("S8 second")], { [SESSION_FROM_HEADER]: peerOrigin })
      expect(pullOf(moved.line)).toBe("resumed")
      expect(systemOf(moved.upstream)).toBe(systemOf(one.upstream))
      expect(storeOf("D")).toContain('"gitStatusNote":"none"')
    } finally {
      peerPort = () => A.port
    }
  }, 60_000)
})
