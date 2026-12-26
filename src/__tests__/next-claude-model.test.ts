/**
 * The next release of every Claude family, before Meridian has an entry for
 * it, through every decision Meridian takes by model. The invented ids are
 * counted up from the newest entry, so this stays a test of the next model
 * after each real release. The last test finds a decision that names a model
 * id outside the tables.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import ts from "typescript"
import { installLoggerMock } from "./loggerMock"
import { installMcpToolsMock } from "./mcpToolsMock"
import { installModelsMock } from "./modelsMock"
import { installSdkMock } from "./sdkMock"
import { assistantMessage, resolveMockSdkSessionId } from "./helpers"

let sent = ""
installSdkMock(() => ({
  query: ({ prompt, options }: any) => (async function* () {
    if (typeof prompt === "string") sent += prompt
    else for await (const part of prompt) sent += JSON.stringify(part)
    yield { ...assistantMessage([{ type: "text", text: "ok" }]), session_id: resolveMockSdkSessionId(options, "next-model") }
  })(),
  createSdkMcpServer: () => ({ type: "sdk", name: "test", instance: {} }),
  tool: () => ({}),
}), "next-claude-model.test.ts")
installLoggerMock(() => ({ claudeLog: () => {}, withClaudeLogContext: (_context: unknown, run: () => unknown) => run() }))
installMcpToolsMock(() => ({ createOpencodeMcpServer: () => ({ type: "sdk", name: "opencode", instance: {} }) }))
installModelsMock(() => ({ getClaudeAuthStatusAsync: async () => ({ loggedIn: true, subscriptionType: "max" }) }))

const { createProxyServer, clearSessionCache } = await import("../proxy/server")
const { clearAccountModels, fetchAccountModels, listedAccountModel, toAccountModelList } = await import("../proxy/accountModels")
const { findClaudeModel, normalizeClaudeModelId } = await import("../claudeModelId")
const { CLAUDE_MODELS, claudeModelEntry, contextWindowFor } = await import("../proxy/claudeModels")
const { thinkingCompatibilityError } = await import("../proxy/haikuCompatibility")
const { explicitModelPin, mapModelToClaudeModel, servedClaudeModel } = await import("../proxy/models")
const { buildModelList } = await import("../proxy/openai")
const { buildQueryOptions } = await import("../proxy/query")
const { replayBudgetFor } = await import("../proxy/replayBudget")
const { isExactClaudeWireModel } = await import("../proxy/routeAvailability")
const { BUILTIN_MODEL_PRICING, computeCostEstimate, resolveModelPricing } = await import("../telemetry/pricing")

const FAMILIES = ["opus", "sonnet", "haiku", "fable", "mythos"] as const
const versionOf = (id: string) => id.split("-").slice(2).map(Number)
/** The newest entry of each family, and the ids Anthropic would give its next minor and major release. */
const RELEASES = FAMILIES.map(family => {
  const newest = Object.keys(CLAUDE_MODELS).filter(id => id.startsWith(`claude-${family}-`))
    .sort((a, b) => { const [x, y] = [versionOf(a), versionOf(b)]; return x[0]! - y[0]! || (x[1] ?? 0) - (y[1] ?? 0) }).at(-1)!
  const [major = 0, minor = 0] = versionOf(newest)
  return { family, newest, next: [`claude-${family}-${major}-${minor + 1}`, `claude-${family}-${major + 1}`, `claude-${family}-${major}-${minor + 1}-20270131`] }
})
const everyNext = RELEASES.flatMap(({ family, newest, next }) => next.map(id => ({ family, newest, id })))
const list = async (profile: string, ...data: object[]) => fetchAccountModels({
  cacheKey: profile, auth: async () => ({ Authorization: "Bearer fixture" }), fetchImpl: async () => Response.json({ data, has_more: false }),
})

beforeEach(() => clearAccountModels())

describe("the model an id names", () => {
  it("is the same in every spelling", () => {
    for (const spelling of ["claude-opus-5-6", " Claude-Opus-5.6 ", "claude-opus-5-6[1m]", "claude-opus-5-6-20261220[1m]", "anthropic/claude-opus-5-6",
      "us.anthropic.claude-opus-5-6-20261220-v1:0", "claude-opus-5-6@20261220", "claude-opus-5-6-latest", "claude-opus-5-6-high"]) {
      expect({ spelling, id: normalizeClaudeModelId(spelling) }).toEqual({ spelling, id: "claude-opus-5-6" })
    }
    expect(claudeModelEntry("claude-opus-4-0")).toEqual(claudeModelEntry("claude-opus-4-20250514"))
  })

  it("without an entry inherits from the newest of its family that is not newer", () => {
    const known = ["claude-opus-5", "claude-3-opus", "claude-opus-5-6", "claude-opus-4-5", "claude-sonnet-5-6"]
    const relative = (id: string) => findClaudeModel(id, known)
    for (const id of ["claude-opus-5-7", "claude-opus-5-60", "claude-opus-6", "claude-opus-10-1", "opus"]) expect(relative(id)).toEqual({ id: "claude-opus-5-6", exact: false })
    expect(relative("claude-opus-5-2")).toEqual({ id: "claude-opus-5", exact: false })
    expect(relative("claude-opus-4-7")).toEqual({ id: "claude-opus-4-5", exact: false })
    expect(relative("claude-2-opus")).toEqual({ id: "claude-3-opus", exact: false })
    for (const id of ["claude-novel-1", "gpt-6-sol", "", "<synthetic>"]) expect(relative(id)).toBeUndefined()
  })
})

describe("the next release of each family", () => {
  it("has no entry and takes the newest one's", () => {
    for (const { id, newest } of everyNext) expect(claudeModelEntry(id)).toMatchObject({ id: newest, exact: false })
  })

  it("runs under its own id, on the tier of its family", () => {
    for (const { id, family } of everyNext) {
      const tier = family === "mythos" ? "fable" : family
      const primary = mapModelToClaudeModel(id, "max", "primary")
      const subagent = mapModelToClaudeModel(id, "max", "subagent")
      expect([id, primary, subagent]).toEqual([id, tier === "opus" || tier === "fable" ? `${tier}[1m]` : tier, tier])
      for (const model of [primary, subagent]) expect(servedClaudeModel(model, explicitModelPin(id), {})).toBe(id)
    }
    for (const { next } of RELEASES) for (const id of next.slice(0, 2)) expect(isExactClaudeWireModel(id)).toBe(true)
  })

  it("has the newest one's window on both tiers, and 200k with 1M switched off", () => {
    for (const { id, family } of everyNext) for (const tier of [family, `${family}[1m]`]) {
      expect({ id, tier, window: contextWindowFor(tier, id), budget: replayBudgetFor(tier, id) }).toEqual({ id, tier, window: 1_000_000, budget: 836_000 })
      expect(contextWindowFor(tier, id, { disable1mContext: true })).toBe(200_000)
      expect(contextWindowFor(tier, id, { listedWindow: 2_000_000 })).toBe(2_000_000)
      expect(contextWindowFor(tier, id, { listedWindow: 500_000 })).toBe(500_000)
    }
  })

  it("is never refused for a thinking option its relative does not take", () => {
    for (const { id, family, newest } of everyNext) for (const thinking of [{ type: "disabled" as const }, { type: "enabled" as const, budgetTokens: 2_000 }, { type: "adaptive" as const, display: "omitted" as const }]) {
      expect(thinkingCompatibilityError(id, thinking)).toBeUndefined()
      const tier = mapModelToClaudeModel(id, "max", "subagent")
      const { options } = buildQueryOptions({
        prompt: "hello", model: tier, workingDirectory: "/tmp", systemContext: "", claudeExecutable: "/usr/bin/claude", passthrough: false, stream: false,
        sdkAgents: {}, cleanEnv: {}, envOverrides: explicitModelPin(id), hasDeferredTools: false, isUndo: false, blockedTools: [], incompatibleTools: [],
        mcpServerName: "opencode", allowedMcpTools: [], transcriptRetentionDays: 0, thinking,
      })
      expect({ family, newest, model: options.model }).toEqual({ family, newest, model: tier })
    }
  })

  it("is listed with the account's own facts, and the newest one's where the account gives none", () => {
    const staticModels = buildModelList(true, 0)
    for (const { id, newest } of everyNext) {
      const [bare] = toAccountModelList([{ id }], staticModels, { disable1mContext: false, now: 0 })
      const relative = findClaudeModel(id, staticModels.map(model => model.id))
      expect(bare).toMatchObject({ id, display_name: id, context_window: 1_000_000 })
      // Mythos is not in the static list, so its capabilities stay unsaid.
      expect(bare!.capabilities as unknown).toEqual(staticModels.find(model => model.id === relative?.id)?.capabilities)
      if (!newest.includes("mythos")) expect(relative?.id).toBe(newest)
      const own = { effort: { supported: true, high: { supported: true } } }
      expect(toAccountModelList([{ id, max_input_tokens: 2_000_000, capabilities: own }], staticModels, { disable1mContext: false, now: 0 })[0])
        .toMatchObject({ context_window: 2_000_000, capabilities: own })
    }
  })

  it("costs what the newest one costs, and says that this is a guess", () => {
    for (const { id, newest } of everyNext) {
      expect(resolveModelPricing(id)).toBe(BUILTIN_MODEL_PRICING[newest]!)
      const metric = { requestId: id, timestamp: 0, model: "opus", requestModel: id, mode: "stream" as const, isResume: false, isPassthrough: true, status: 200,
        queueWaitMs: 0, proxyOverheadMs: 0, ttfbMs: 0, upstreamDurationMs: 0, totalDurationMs: 0, contentBlocks: 0, textEvents: 0, error: null, inputTokens: 1_000 }
      expect(computeCostEstimate([metric]).byModel[id]!.ratesOf).toBe(newest)
      expect(computeCostEstimate([{ ...metric, requestModel: newest }]).byModel[newest]!.ratesOf).toBeUndefined()
      expect(computeCostEstimate([metric], { [normalizeClaudeModelId(id)]: { inputPerMTok: 1, outputPerMTok: 1, cacheReadPerMTok: 1, cacheWritePerMTok: 1 } })
        .byModel[id]!.ratesOf).toBe(id === normalizeClaudeModelId(id) ? undefined : newest)
    }
  })
})

describe("a known model keeps its own limits", () => {
  it("whatever its relatives have", () => {
    for (const id of ["claude-opus-4-5", "claude-opus-4-1", "claude-sonnet-4-5", "claude-haiku-4-5", "claude-haiku-4-5-20251001", "claude-3-5-haiku-20241022"]) {
      for (const tier of ["opus", "opus[1m]"]) expect({ id, window: contextWindowFor(tier, id) }).toEqual({ id, window: 200_000 })
    }
    for (const id of ["claude-opus-5-5", "claude-opus-4-8", "claude-fable-5-1", "claude-mythos-5-2", "claude-haiku-5-5", "claude-sonnet-5"]) {
      expect({ id, window: contextWindowFor("opus", id) }).toEqual({ id, window: 1_000_000 })
    }
  })

  it("of 200k on the plain tier when 1M needs [1m], though the account's list says 1M", () => {
    for (const [tier, id] of [["opus", "claude-opus-4-6"], ["sonnet", "claude-sonnet-4-6"]] as const) {
      expect(contextWindowFor(tier, id, { listedWindow: 1_000_000 })).toBe(200_000)
      expect(contextWindowFor(`${tier}[1m]`, id, { listedWindow: 1_000_000 })).toBe(1_000_000)
    }
  })
})

describe("the account's list", () => {
  it("answers from memory, however old, until the account is signed in anew", async () => {
    let status = 200
    let now = 0
    const read = () => fetchAccountModels({ cacheKey: "work", auth: async () => ({ Authorization: "Bearer t" }), now: () => now,
      fetchImpl: async () => status === 200 ? Response.json({ data: [{ id: "claude-haiku-5-5-20261007", max_input_tokens: 1_000_000 }] }) : new Response("{}", { status }) })
    expect(listedAccountModel("work", "claude-haiku-5-5")).toBeUndefined()
    await read()
    now += 60 * 60_000
    status = 503
    expect(await read()).toBeNull()
    expect(listedAccountModel("work", "claude-haiku-5-5")?.max_input_tokens).toBe(1_000_000)
    // A relative's facts are the entry's business, not the list's.
    expect(listedAccountModel("work", "claude-haiku-5-6")).toBeUndefined()
    expect(listedAccountModel("other", "claude-haiku-5-5")).toBeUndefined()
    clearAccountModels("work")
    expect(listedAccountModel("work", "claude-haiku-5-5")).toBeUndefined()
  })
})

describe("a long subagent conversation replayed whole", () => {
  const PIN = "ANTHROPIC_DEFAULT_HAIKU_MODEL"
  const OFF = "CLAUDE_CODE_DISABLE_1M_CONTEXT"
  const saved = [PIN, OFF].map(name => [name, process.env[name]] as const)
  const messages = Array.from({ length: 61 }, (_, index) => ({ role: index % 2 === 0 ? "user" : "assistant", content: `[[${index}]] ${"word ".repeat(3_000)}` }))
  const missing = () => messages.flatMap((_, index) => sent.includes(`[[${index}]]`) ? [] : [index])

  const replay = async (model: string) => {
    sent = ""
    const { app } = createProxyServer({ port: 0, host: "127.0.0.1", silent: true, profiles: [{ id: "one", type: "oauth-token", oauthToken: "fixture" }] })
    const response = await app.fetch(new Request("http://localhost/v1/messages", {
      method: "POST", headers: { "content-type": "application/json", "x-opencode-agent-mode": "subagent" }, body: JSON.stringify({ model, max_tokens: 64, messages }),
    }))
    expect(response.status).toBe(200)
  }

  beforeEach(async () => {
    delete process.env[OFF]
    // Fable's window once came from the Haiku pin.
    process.env[PIN] = "claude-haiku-4-5"
    await clearSessionCache()
  })
  afterEach(() => { for (const [name, value] of saved) if (value === undefined) delete process.env[name]; else process.env[name] = value })

  for (const { newest, next } of RELEASES) it(`reaches ${newest} and ${next[0]} without a gap`, async () => {
    for (const model of [newest, next[0]!]) {
      await replay(model)
      expect({ model, missing: missing() }).toEqual({ model, missing: [] })
    }
  })

  it("follows the account's list before anything else", async () => {
    await list("one", { id: "claude-opus-5-7", max_input_tokens: 100_000 })
    await replay("claude-opus-5-7")
    expect(missing().length).toBeGreaterThan(0)
  })

  it("is cut to 200k for a 200k model, and for every model with 1M switched off", async () => {
    await replay("claude-opus-4-5")
    expect(missing().length).toBeGreaterThan(0)
    process.env[OFF] = "1"
    await replay("claude-opus-5-7")
    expect(missing().length).toBeGreaterThan(0)
  })
})

/** Files that may name a model: the tables, the pins, and text for people. */
const MAY_NAME_MODELS: Record<string, readonly RegExp[]> = {
  "proxy/claudeModels.ts": [/^claude-/],
  "telemetry/pricing.ts": [/^claude-/],
  "proxy/openai.ts": [/^claude-/], // LISTED_MODELS, typed as keys of the table
  "proxy/models.ts": [/^claude-(?:fable-5-1|opus-5-5|sonnet-5-5|haiku-5-5)$/], // the canonical pins
  "proxy/haikuCompatibility.ts": [/^Claude Haiku 5\.5 through/],
  "proxy/server.ts": [/^claude-haiku-4-5$/], // the smallest turn that warms an account
  "proxy/oauthResetGrants.ts": [/^launch-/], // ids of Anthropic's reset grants
  "telemetry/settingsPage.ts": [/placeholder/],
}

it("finds no model version named outside the tables", () => {
  const root = join(import.meta.dir, "..")
  const versioned = /(?:opus|sonnet|haiku|fable|mythos)(?:\)|\\)?[-_ .]+(?:\(\?:)?\d|\b\d[-.]\d[-. ](?:opus|sonnet|haiku|fable|mythos)|^-?\d[-.]\d$/i
  const found: string[] = []
  for (const file of readdirSync(root, { recursive: true, encoding: "utf8" })) {
    // Antigravity and ChatGPT serve models of their own.
    if (!file.endsWith(".ts") || /^(?:__tests__|proxy\/(?:backends|chatgpt)\/|proxy\/antigravity)/.test(file)) continue
    const source = ts.createSourceFile(file, readFileSync(join(root, file), "utf8"), ts.ScriptTarget.Latest, true)
    const visit = (node: ts.Node): void => {
      const text = ts.isStringLiteralLike(node) || node.kind === ts.SyntaxKind.TemplateHead || ts.isTemplateMiddleOrTemplateTail(node) ? (node as ts.LiteralLikeNode).text
        : ts.isRegularExpressionLiteral(node) ? node.text : undefined
      if (text !== undefined && versioned.test(text) && !MAY_NAME_MODELS[file]?.some(allowed => allowed.test(text))) {
        found.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${text.slice(0, 120)}`)
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  expect(found).toEqual([])
})
