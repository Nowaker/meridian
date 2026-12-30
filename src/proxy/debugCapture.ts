/**
 * Debug capture: a request takes Meridian's real path and stops at the
 * provider boundary. What would have gone upstream is written to a private
 * file, and the client gets an ordinary assistant reply naming that file.
 * See src/proxy/SPEC.md "Debug capture" for the contract and its limits.
 *
 * Claude: the bundled CLI builds the final body, so it runs for real against a
 * per-request recorder on a unix socket (`ANTHROPIC_UNIX_SOCKET`), trusting a
 * throwaway CA for `api.anthropic.com`. On that route the CLI sends exactly the
 * first-party request it would send Anthropic; with `ANTHROPIC_BASE_URL` it
 * sends a different one (fewer betas, no request-class headers). The child
 * never holds a real credential: it runs on a placeholder of the same kind.
 *
 * ChatGPT: Meridian builds the request itself, so the capture happens at the
 * point it would be sent (`chatGptCaptureResponse`).
 */
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto"
import { chmod, mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises"
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { createServer as createHttpsServer } from "node:https"
import { hostname, tmpdir } from "node:os"
import { join } from "node:path"
import { configPath } from "../configDir"
import { estimateTokens } from "./replayBudget"

/** Request header that turns a request into a debug capture. */
export const DEBUG_CAPTURE_HEADER = "x-meridian-debug"
const CAPTURE_VALUE = "capture"

/** A capture file lives this long, and at most this many are kept. */
export const CAPTURE_MAX_AGE_MS = 24 * 60 * 60_000
export const CAPTURE_MAX_FILES = 20

export function parseDebugCapture(value: string | undefined): { capture: boolean; error: string | null } {
  const token = value?.trim().toLowerCase()
  if (!token) return { capture: false, error: null }
  if (token === CAPTURE_VALUE) return { capture: true, error: null }
  return { capture: false, error: `${DEBUG_CAPTURE_HEADER}: unknown value "${value}"; the only value is "${CAPTURE_VALUE}"` }
}

export function debugCaptureDir(): string {
  return configPath("debug-captures")
}

// --- Masking ---------------------------------------------------------------

const MASK = "****"
/** Non-secret prefixes kept in front of a masked value. */
const KNOWN_PREFIX = /^(?:sk-ant-[a-z]+\d*-|sk-(?:proj|svcacct|admin)-|sk-|glpat-|gldt-|glrt-|glptt-|glcbt-|glsoat-|github_pat_|gh[pousr]_|xox[abposr]-|xapp-|npm_|hf_|AKIA|ASIA|AIza|ya29\.|eyJ)/
const CREDENTIAL_HEADER = /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key)$|token|secret|password|api[-_]?key|credential/i
const SECRET_KEY = /(?:^|[_-])(?:token|secret|password|passwd|api[_-]?key|apikey|cookie|authorization|credential|private[_-]?key|access[_-]?key|client[_-]?secret)s?$/i

/** Mask one secret value: an auth scheme and a known prefix stay, the rest becomes `****`. */
export function maskSecretValue(value: string): string {
  const scheme = /^(?:Bearer|Basic|Token|Bot)\s+/i.exec(value)?.[0] ?? ""
  const rest = value.slice(scheme.length)
  if (!rest) return value
  return `${scheme}${KNOWN_PREFIX.exec(rest)?.[0] ?? ""}${MASK}`
}

const TEXT_PATTERNS: RegExp[] = [
  /(?<![A-Za-z0-9_-])(?:sk-ant-[a-z]+\d*-|sk-(?:proj|svcacct|admin)-|sk-|glpat-|gldt-|glrt-|glptt-|glcbt-|glsoat-|github_pat_|gh[pousr]_|xox[abposr]-|xapp-|npm_|hf_)[A-Za-z0-9_-]{12,}/g,
  /(?<![A-Z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])/g,
  /(?<![A-Za-z0-9_-])AIza[A-Za-z0-9_-]{30,}/g,
  /(?<![A-Za-z0-9_-])ya29\.[A-Za-z0-9_.-]{20,}/g,
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
]

/** Mask the secrets inside free text; counts what it masked into `counter`. */
export function maskText(text: string, counter = { masked: 0 }): string {
  let out = text
  const replace = (pattern: RegExp, fn: (...groups: string[]) => string) => {
    out = out.replace(pattern, (...args: string[]) => {
      const result = fn(...args)
      if (result !== args[0]) counter.masked++
      return result
    })
  }
  for (const pattern of TEXT_PATTERNS) replace(pattern, match => maskSecretValue(match))
  // A bearer token with no known prefix, as in a pasted curl command.
  replace(/\b(Bearer\s+)([A-Za-z0-9._~+/-]{16,}=*)/g, (match, scheme, token) =>
    token.endsWith(MASK) ? match : `${scheme}${maskSecretValue(token)}`)
  // `GITLAB_TOKEN=...`, `API_KEY: ...`
  replace(/\b([A-Z][A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|ACCESS_KEY|PRIVATE_KEY|COOKIE)[A-Z0-9_]*\s*[=:]\s*["']?)([^\s"'`\\]{6,})/g,
    (_match, lead, value) => `${lead}${maskSecretValue(value)}`)
  // `Cookie: ...`, `x-api-key: ...` lines.
  replace(/\b((?:set-cookie|cookie|x-api-key)\s*:\s*)([^\r\n"'\\]{6,})/gi,
    (match, lead, value) => value.endsWith(MASK) ? match : `${lead}${MASK}`)
  return out
}

function maskJson(value: unknown, key: string | undefined, counter: { masked: number }): unknown {
  if (typeof value === "string") {
    if (key !== undefined && SECRET_KEY.test(key) && value.length > 0) {
      const masked = maskSecretValue(value)
      if (masked !== value) counter.masked++
      return masked
    }
    return maskText(value, counter)
  }
  if (Array.isArray(value)) return value.map(item => maskJson(item, undefined, counter))
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskJson(v, k, counter)]))
  }
  return value
}

/**
 * Mask a request body. A JSON body is walked value by value; when nothing is
 * masked the raw text is returned untouched, so the file holds the exact bytes.
 */
export function maskBody(raw: string): { text: string; masked: number } {
  const counter = { masked: 0 }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    const text = maskText(raw, counter)
    return { text, masked: counter.masked }
  }
  const walked = maskJson(parsed, undefined, counter)
  return { text: counter.masked === 0 ? raw : JSON.stringify(walked), masked: counter.masked }
}

export function maskHeaders(headers: ReadonlyArray<readonly [string, string]>): Array<[string, string]> {
  return headers.map(([name, value]) => [name, CREDENTIAL_HEADER.test(name) ? maskSecretValue(value) : maskText(value)])
}

// --- Token estimate --------------------------------------------------------

export const TOKEN_ESTIMATE_METHOD =
  "Meridian's replay-budget estimate (ASCII characters / 3.5, other characters / 1.5) over the system prompt, " +
  "messages and tool definitions; it is not a tokenizer count. Anthropic's count_tokens was not called: " +
  "it would send the conversation to Anthropic"

/** Estimated input tokens of an Anthropic Messages body. */
export function estimateMessagesTokens(body: unknown): number {
  if (!body || typeof body !== "object") return 0
  const { system, messages, tools } = body as { system?: unknown; messages?: unknown; tools?: unknown }
  let total = 0
  if (typeof system === "string" || Array.isArray(system)) total += estimateTokens(system)
  if (Array.isArray(messages)) {
    for (const message of messages) total += estimateTokens((message as { content?: unknown })?.content ?? "")
  }
  if (Array.isArray(tools) && tools.length > 0) total += estimateTokens(JSON.stringify(tools))
  return total
}

// --- Throwaway CA ------------------------------------------------------------

function derLength(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length])
  const bytes: number[] = []
  for (let n = length; n > 0; n >>= 8) bytes.unshift(n & 0xff)
  return Buffer.from([0x80 | bytes.length, ...bytes])
}
const der = (tag: number, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts)
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body])
}
const seq = (...parts: Buffer[]) => der(0x30, ...parts)
const oid = (dotted: string): Buffer => {
  const [first = 0, second = 0, ...rest] = dotted.split(".").map(Number)
  const out = [40 * first + second]
  for (const value of rest) {
    const group = [value & 0x7f]
    for (let n = value >> 7; n > 0; n >>= 7) group.unshift((n & 0x7f) | 0x80)
    out.push(...group)
  }
  return der(0x06, Buffer.from(out))
}
const integer = (bytes: Buffer): Buffer => {
  let b = bytes
  while (b.length > 1 && b[0] === 0 && !((b[1] ?? 0) & 0x80)) b = b.subarray(1)
  return der(0x02, (b[0] ?? 0) & 0x80 ? Buffer.concat([Buffer.from([0]), b]) : b)
}
const utcTime = (date: Date) => der(0x17, Buffer.from(`${date.toISOString().replace(/[-:T]/g, "").slice(2, 14)}Z`))
const bitString = (bytes: Buffer, unused = 0) => der(0x03, Buffer.from([unused]), bytes)
const name = (commonName: string) => seq(der(0x31, seq(oid("2.5.4.3"), der(0x0c, Buffer.from(commonName)))))
const extension = (id: string, critical: boolean, value: Buffer) =>
  seq(oid(id), ...(critical ? [der(0x01, Buffer.from([0xff]))] : []), der(0x04, value))
const ECDSA_SHA256 = seq(oid("1.2.840.10045.4.3.2"))

function certificate(options: {
  subject: string; issuer: string; publicKey: KeyObject; signingKey: KeyObject; extensions: Buffer[]; notBefore: Date; notAfter: Date
}): string {
  const tbs = seq(
    der(0xa0, integer(Buffer.from([2]))),
    integer(randomBytes(16)),
    ECDSA_SHA256,
    name(options.issuer),
    seq(utcTime(options.notBefore), utcTime(options.notAfter)),
    name(options.subject),
    options.publicKey.export({ type: "spki", format: "der" }),
    der(0xa3, seq(...options.extensions)),
  )
  const cert = seq(tbs, ECDSA_SHA256, bitString(sign("sha256", tbs, options.signingKey)))
  const lines = cert.toString("base64").match(/.{1,64}/g) ?? []
  return `-----BEGIN CERTIFICATE-----\n${lines.join("\n")}\n-----END CERTIFICATE-----\n`
}

export interface CaptureCertificates {
  caPem: string
  certPem: string
  keyPem: string
  createdAt: number
}

/** A throwaway CA and a leaf for `host`, both valid for one day. The CA key is discarded. */
export function createCaptureCertificates(host = "api.anthropic.com", now = Date.now()): CaptureCertificates {
  const ca = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  const leaf = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  const keyId = (key: KeyObject) => createHash("sha1").update(key.export({ type: "spki", format: "der" })).digest()
  const notBefore = new Date(now - 60 * 60_000)
  const notAfter = new Date(now + 24 * 60 * 60_000)
  const issuer = "Meridian debug capture CA"
  const caPem = certificate({
    subject: issuer, issuer, publicKey: ca.publicKey, signingKey: ca.privateKey, notBefore, notAfter,
    extensions: [
      extension("2.5.29.19", true, seq(der(0x01, Buffer.from([0xff])))),
      extension("2.5.29.15", true, bitString(Buffer.from([0x06]), 1)),
      extension("2.5.29.14", false, der(0x04, keyId(ca.publicKey))),
    ],
  })
  const certPem = certificate({
    subject: host, issuer, publicKey: leaf.publicKey, signingKey: ca.privateKey, notBefore, notAfter,
    extensions: [
      extension("2.5.29.19", true, seq()),
      extension("2.5.29.15", true, bitString(Buffer.from([0x80]), 7)),
      extension("2.5.29.37", false, seq(oid("1.3.6.1.5.5.7.3.1"))),
      extension("2.5.29.17", false, seq(der(0x82, Buffer.from(host)))),
      extension("2.5.29.35", false, seq(der(0x80, keyId(ca.publicKey)))),
    ],
  })
  return { caPem, certPem, keyPem: String(leaf.privateKey.export({ type: "pkcs8", format: "pem" })), createdAt: now }
}

let certificates: CaptureCertificates | undefined
function currentCertificates(): CaptureCertificates {
  if (!certificates || Date.now() - certificates.createdAt > 12 * 60 * 60_000) certificates = createCaptureCertificates()
  return certificates
}

// --- Capture file ------------------------------------------------------------

export interface CapturedRequest {
  method: string
  url: string
  headers: Array<[string, string]>
  bodyBytes: number
  maskedValues: number
  body: string
}

export interface CaptureContext {
  requestId: string
  provider: "claude" | "chatgpt"
  /** The account the request was routed to. */
  profileId: string
  profileType?: string
  /** The model the client asked for. */
  requestedModel?: string
  /** What Meridian handed the CLI (`opus[1m]`, a pinned id). */
  sdkModel?: string
  /** The account's plan, when known, so the placeholder login carries it. */
  subscriptionType?: string
  /** Estimated input tokens of the client's own request, for a local refusal. */
  clientTokenEstimate?: number
}

/** Remove capture files past the age cap, then the oldest past the count cap. */
export async function pruneDebugCaptures(dir = debugCaptureDir(), now = Date.now()): Promise<void> {
  const names = (await readdir(dir).catch(() => [] as string[])).filter(entry => entry.endsWith(".json"))
  const files = (await Promise.all(names.map(async entry => {
    const path = join(dir, entry)
    const info = await stat(path).catch(() => null)
    return info ? { path, mtime: info.mtimeMs } : null
  }))).filter((file): file is { path: string; mtime: number } => file !== null).sort((a, b) => b.mtime - a.mtime)
  const doomed = files.filter((file, index) => index >= CAPTURE_MAX_FILES || now - file.mtime > CAPTURE_MAX_AGE_MS)
  await Promise.all(doomed.map(file => rm(file.path, { force: true })))
}

/** How often captures past the caps are looked for besides at each capture. */
export const CAPTURE_SWEEP_INTERVAL_MS = 60 * 60_000

/**
 * Prune now, then every `intervalMs`, until the returned stop is called. A
 * capture's own removal timer dies with the process, so without this a
 * capture written before a restart outlived its 24 hours until the next one.
 */
export function startDebugCaptureSweep(options: {
  readonly onError: (error: unknown) => void
  readonly onSwept?: () => void
  readonly dir?: string
  readonly intervalMs?: number
}): () => void {
  const { onError, onSwept, dir = debugCaptureDir(), intervalMs = CAPTURE_SWEEP_INTERVAL_MS } = options
  const sweep = () => { pruneDebugCaptures(dir).catch(onError).finally(onSwept) }
  sweep()
  const timer = setInterval(sweep, intervalMs)
  timer.unref?.()
  return () => clearInterval(timer)
}

/** Write one capture under the private directory (0700) as a 0600 file; returns its path. */
export async function writeDebugCapture(context: CaptureContext, requests: CapturedRequest[], extra: Record<string, unknown> = {}): Promise<string> {
  const dir = debugCaptureDir()
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await chmod(dir, 0o700)
  const stamp = new Date().toISOString().replace(/[:.]/g, "-")
  const path = join(dir, `${stamp}-${context.provider}-${context.requestId.replace(/[^A-Za-z0-9_-]/g, "_")}.json`)
  const record = {
    capturedAt: new Date().toISOString(),
    host: hostname(),
    provider: context.provider,
    meridian: {
      requestId: context.requestId,
      profile: context.profileId,
      ...(context.profileType ? { profileType: context.profileType } : {}),
      ...(context.requestedModel ? { requestedModel: context.requestedModel } : {}),
      ...(context.sdkModel ? { sdkModel: context.sdkModel } : {}),
    },
    ...extra,
    requests,
  }
  await writeFile(path, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600, flag: "wx" })
  await pruneDebugCaptures(dir)
  const timer = setTimeout(() => { void rm(path, { force: true }) }, CAPTURE_MAX_AGE_MS)
  timer.unref?.()
  return path
}

// --- Reply text --------------------------------------------------------------

const PROVIDER_NAME = { claude: "Anthropic", chatgpt: "OpenAI" } as const

function accountLine(context: CaptureContext): string {
  return `- Account: \`${context.profileId}\`${context.profileType ? ` (${context.profileType})` : ""}`
}

function modelLine(context: CaptureContext, sentModel: string | undefined): string {
  const notes = [
    context.requestedModel && context.requestedModel !== sentModel ? `requested \`${context.requestedModel}\`` : undefined,
    context.sdkModel && context.sdkModel !== sentModel ? `Meridian asked the CLI for \`${context.sdkModel}\`` : undefined,
  ].filter(Boolean)
  return `- Model: \`${sentModel ?? context.requestedModel ?? "unknown"}\`${notes.length ? ` (${notes.join(", ")})` : ""}`
}

export function captureReply(context: CaptureContext, request: CapturedRequest, path: string, tokens: number, note?: string): string {
  const sentModel = (() => {
    try { return (JSON.parse(request.body) as { model?: unknown }).model as string | undefined } catch { return undefined }
  })()
  return [
    `**Meridian debug capture.** Nothing was sent to ${PROVIDER_NAME[context.provider]}, so no account usage was spent.`,
    "",
    `- Host: \`${hostname()}\``,
    `- File: \`${path}\``,
    accountLine(context),
    modelLine(context, typeof sentModel === "string" ? sentModel : undefined),
    `- Request: \`${request.method} ${request.url}\``,
    `- Body: ${request.bodyBytes.toLocaleString("en-US")} bytes${request.maskedValues > 0 ? `; ${request.maskedValues} secret value(s) masked in the file` : ""}`,
    `- Input tokens: about ${tokens.toLocaleString("en-US")}, by ${TOKEN_ESTIMATE_METHOD}.`,
    ...(note ? [`- ${note}`] : []),
    "",
    "Headers, credentials masked:",
    "```",
    ...request.headers.map(([header, value]) => `${header}: ${value}`),
    "```",
  ].join("\n")
}

export function refusalReply(context: CaptureContext, cliMessage: string): string {
  return [
    "**Meridian debug capture: nothing was sent.** The Claude CLI refused the prompt on its own, before making any request, so there is no outgoing request to show and no file was written.",
    "",
    `- CLI message: "${cliMessage}"`,
    "- CLI token figure: none; the CLI does not say which count it used.",
    `- Host: \`${hostname()}\``,
    accountLine(context),
    modelLine(context, undefined),
    ...(context.clientTokenEstimate !== undefined
      ? [`- The client's request: about ${context.clientTokenEstimate.toLocaleString("en-US")} input tokens, by ${TOKEN_ESTIMATE_METHOD}.`]
      : []),
  ].join("\n")
}

// --- Claude recorder ---------------------------------------------------------

const CLOUD_PROVIDER_ENV_KEYS = [
  "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_ANTHROPIC_AWS", "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD", "CLAUDE_CODE_USE_MANTLE",
]

const sse = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
const ZERO_USAGE = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }

function answerMessages(res: ServerResponse, model: string, stream: boolean, text: string): void {
  const id = `msg_debug_${randomBytes(8).toString("hex")}`
  if (!stream) {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ id, type: "message", role: "assistant", model, content: [{ type: "text", text }],
      stop_reason: "end_turn", stop_sequence: null, usage: ZERO_USAGE }))
    return
  }
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
  res.end([
    sse("message_start", { message: { id, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: ZERO_USAGE } }),
    sse("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
    sse("content_block_delta", { index: 0, delta: { type: "text_delta", text } }),
    sse("content_block_stop", { index: 0 }),
    sse("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 0 } }),
    sse("message_stop", {}),
  ].join(""))
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    req.on("data", chunk => chunks.push(Buffer.from(chunk)))
    req.on("end", () => resolve(Buffer.concat(chunks)))
    req.on("error", reject)
  })
}

export interface ClaudeCapture {
  /** The child's env: the recorder's route and a placeholder login. */
  readonly env: Record<string, string | undefined>
  /** Messages requests answered so far. */
  readonly answered: () => number
  close(): Promise<void>
}

function placeholderCredentials(env: Record<string, string | undefined>, context: CaptureContext, root: string): Record<string, string | undefined> {
  const next: Record<string, string | undefined> = { ...env }
  for (const key of ["CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR", "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR", "CLAUDE_CODE_REMOTE_SESSION_ID"]) delete next[key]
  const random = () => randomBytes(64).toString("base64url").slice(0, 86)
  if (next.ANTHROPIC_API_KEY) {
    next.ANTHROPIC_API_KEY = `sk-ant-api03-${random()}`
    delete next.CLAUDE_CODE_OAUTH_TOKEN
  } else if (next.ANTHROPIC_AUTH_TOKEN) {
    next.ANTHROPIC_AUTH_TOKEN = random()
    delete next.CLAUDE_CODE_OAUTH_TOKEN
  } else {
    next.CLAUDE_CODE_OAUTH_TOKEN = `sk-ant-oat01-${random()}`
    if (context.subscriptionType && !next.CLAUDE_CODE_SUBSCRIPTION_TYPE) next.CLAUDE_CODE_SUBSCRIPTION_TYPE = context.subscriptionType
  }
  // An empty secure store: the child cannot reach the account's stored login.
  next.CLAUDE_SECURESTORAGE_CONFIG_DIR = root
  return next
}

/**
 * Start a recorder for one Claude SDK attempt. The returned env routes the CLI
 * to it; every Messages request is written to a capture file and answered with
 * the reply text, so the turn completes through Meridian's normal path.
 */
export async function startClaudeCapture(context: CaptureContext, env: Record<string, string | undefined>): Promise<ClaudeCapture> {
  for (const key of CLOUD_PROVIDER_ENV_KEYS) {
    const value = env[key]?.trim().toLowerCase()
    if (value && !["0", "false", "no", "off"].includes(value)) {
      throw new Error(`Debug capture does not support a cloud-provider profile (${key}); its requests do not go to the Anthropic API`)
    }
  }
  const baseUrl = env.ANTHROPIC_BASE_URL ? new URL(env.ANTHROPIC_BASE_URL) : undefined
  const firstParty = !baseUrl || baseUrl.host === "api.anthropic.com"
  const root = await mkdtemp(join(tmpdir(), "meridian-capture-"))
  const pending: CapturedRequest[] = []
  let answered = 0

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const raw = await readBody(req)
    const path = req.url ?? "/"
    const host = req.headers.host ?? baseUrl?.host ?? "api.anthropic.com"
    const pairs: Array<[string, string]> = []
    for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) pairs.push([req.rawHeaders[i]!, req.rawHeaders[i + 1]!])
    const text = raw.toString("utf8")
    const masked = maskBody(text)
    const origin = firstParty ? `https://${host}` : `${baseUrl!.protocol}//${baseUrl!.host}`
    const request: CapturedRequest = {
      method: req.method ?? "GET",
      url: `${origin}${path}`,
      headers: maskHeaders(pairs),
      bodyBytes: raw.length,
      maskedValues: masked.masked,
      body: masked.text,
    }
    const pathname = path.split("?")[0] ?? ""
    if (req.method !== "POST" || !pathname.endsWith("/v1/messages")) {
      pending.push(request)
      res.writeHead(404, { "content-type": "application/json" })
      res.end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "Meridian debug capture answers only Messages requests" } }))
      return
    }
    let parsed: { model?: string; stream?: boolean } = {}
    try { parsed = JSON.parse(text) } catch { /* a non-JSON body is recorded as sent */ }
    const tokens = estimateMessagesTokens(parsed)
    const note = !firstParty ? `The profile's ANTHROPIC_BASE_URL is ${baseUrl!.origin}; the CLI was pointed at a loopback copy of it.` : undefined
    const requests = [...pending.splice(0), request]
    const file = await writeDebugCapture(context, requests, {
      credential: "The CLI ran on a placeholder login of the account's kind; credential values in the file are masked either way.",
      tokenEstimate: { tokens, method: TOKEN_ESTIMATE_METHOD },
    })
    answered++
    answerMessages(res, typeof parsed.model === "string" ? parsed.model : context.requestedModel ?? "claude", parsed.stream !== false,
      captureReply(context, request, file, tokens, note))
  }
  const onRequest = (req: IncomingMessage, res: ServerResponse) => {
    handle(req, res).catch(error => {
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" })
      res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: `Meridian debug capture failed: ${error instanceof Error ? error.message : String(error)}` } }))
    })
  }

  let server: Server
  const childEnv = placeholderCredentials(env, context, root)
  if (firstParty) {
    const certs = currentCertificates()
    const caPath = join(root, "ca.pem")
    await writeFile(caPath, certs.caPem, { mode: 0o600 })
    const socket = join(root, "api.sock")
    server = createHttpsServer({ cert: certs.certPem, key: certs.keyPem }, onRequest)
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(socket, () => resolve()) })
    delete childEnv.ANTHROPIC_BASE_URL
    childEnv.ANTHROPIC_UNIX_SOCKET = socket
    childEnv.NODE_EXTRA_CA_CERTS = caPath
  } else {
    server = createHttpServer(onRequest)
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolve()) })
    const address = server.address()
    const port = typeof address === "object" && address ? address.port : 0
    childEnv.ANTHROPIC_BASE_URL = `http://127.0.0.1:${port}${baseUrl!.pathname.replace(/\/$/, "")}`
  }

  return {
    env: childEnv,
    answered: () => answered,
    async close() {
      await new Promise<void>(resolve => {
        server.close(() => resolve())
        server.closeAllConnections?.()
      })
      await rm(root, { recursive: true, force: true })
    },
  }
}

// --- Local refusal -----------------------------------------------------------

type SdkLike = Record<string, unknown> & { type?: unknown }

/**
 * The CLI refused locally ("Prompt is too long"): it answers with a synthetic
 * assistant message carrying `error`, then an error result, and sends nothing.
 * In a capture that becomes an ordinary reply saying so. Returns the messages
 * to yield in place of `message`, or null when it is not such a refusal.
 */
export function rewriteLocalRefusal(message: SdkLike, context: CaptureContext, includePartialMessages: boolean): SdkLike[] | null {
  if (message.type === "assistant" && typeof message.error === "string") {
    const inner = (message.message ?? {}) as { content?: Array<{ type?: string; text?: string }>; model?: string }
    const cliMessage = (inner.content ?? []).filter(block => block.type === "text").map(block => block.text ?? "").join("\n").trim() || message.error
    const text = refusalReply(context, cliMessage)
    const { error: _error, is_api_error_message: _flag, api_error: _apiError, ...rest } = message
    const base = { parent_tool_use_id: null, session_id: message.session_id }
    const event = (payload: Record<string, unknown>) => ({ type: "stream_event", event: payload, uuid: crypto.randomUUID(), ...base })
    const id = `msg_debug_${randomBytes(8).toString("hex")}`
    const model = context.requestedModel ?? inner.model ?? "claude"
    const events = includePartialMessages ? [
      event({ type: "message_start", message: { id, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: ZERO_USAGE } }),
      event({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
      event({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }),
      event({ type: "content_block_stop", index: 0 }),
      event({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 0 } }),
      event({ type: "message_stop" }),
    ] : []
    return [...events, { ...rest, message: { ...inner, id, model, content: [{ type: "text", text }], stop_reason: "end_turn", stop_sequence: null } }]
  }
  if (message.type === "result" && message.is_error === true && message.subtype === "success") {
    const cliMessage = typeof message.result === "string" ? message.result : "refused"
    return [{ ...message, is_error: false, stop_reason: "end_turn", result: refusalReply(context, cliMessage) }]
  }
  return null
}

// --- ChatGPT -----------------------------------------------------------------

/**
 * The capture for a ChatGPT request at the point Meridian would send it: the
 * file is written, and the returned Responses stream carries the reply so the
 * backend's normal tap and non-stream aggregation deliver it.
 */
export async function chatGptCaptureResponse(context: CaptureContext, url: string, headers: Headers, body: string): Promise<Response> {
  const pairs: Array<[string, string]> = []
  headers.forEach((value, key) => pairs.push([key, value]))
  const masked = maskBody(body)
  const request: CapturedRequest = {
    method: "POST", url, headers: maskHeaders(pairs), bodyBytes: Buffer.byteLength(body), maskedValues: masked.masked, body: masked.text,
  }
  let parsed: Record<string, unknown> = {}
  try { parsed = JSON.parse(body) as Record<string, unknown> } catch { /* recorded as sent */ }
  const tokens = Math.ceil(JSON.stringify(parsed.instructions ?? "").length / 4 + JSON.stringify(parsed.input ?? "").length / 4 + JSON.stringify(parsed.tools ?? []).length / 4)
  const method = "characters of the JSON-encoded instructions, input and tools / 4; it is not a tokenizer count, and nothing was sent to OpenAI to count it"
  const file = await writeDebugCapture(context, [request], { tokenEstimate: { tokens, method } })
  const reply = captureReply(context, request, file, tokens).replace(`by ${TOKEN_ESTIMATE_METHOD}`, `by ${method}`)
  const model = typeof parsed.model === "string" ? parsed.model : context.requestedModel ?? "gpt"
  const id = `resp_debug_${randomBytes(8).toString("hex")}`
  const item = { id: `msg_debug_${randomBytes(8).toString("hex")}`, type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: reply, annotations: [] }] }
  const usage = { input_tokens: 0, input_tokens_details: { cached_tokens: 0 }, output_tokens: 0, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 0 }
  const events = [
    { type: "response.created", response: { id, object: "response", model, status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
    { type: "response.content_part.added", output_index: 0, content_index: 0, item_id: item.id, part: { type: "output_text", text: "", annotations: [] } },
    { type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: item.id, delta: reply },
    { type: "response.output_text.done", output_index: 0, content_index: 0, item_id: item.id, text: reply },
    { type: "response.content_part.done", output_index: 0, content_index: 0, item_id: item.id, part: item.content[0] },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id, object: "response", model, status: "completed", output: [item], usage } },
  ]
  return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
    status: 200, headers: { "content-type": "text/event-stream" },
  })
}
