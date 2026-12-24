import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assistantMessage, withMockSdkSessionId } from "./helpers"
import { installSdkMock } from "./sdkMock"
import { installModelsMock } from "./modelsMock"

const generatorRoot = process.env.LOANER_QA_VIBETERM_ROOT

describe.skipIf(!generatorRoot)("cross-repo routing QA", () => {
  const selected: Array<string | null> = []
  installSdkMock(() => ({
    query: async function* (params: { options?: { env?: Record<string, string> } }) {
      selected.push(params.options?.env?.CLAUDE_CODE_OAUTH_TOKEN === "fixture-Claude-0" ? "claude-0"
        : params.options?.env?.CLAUDE_CODE_OAUTH_TOKEN === "fixture-Claude-1" ? "claude-1" : null)
      yield withMockSdkSessionId(assistantMessage([{ type: "text", text: "claude-ok" }]), params.options)
    },
    createSdkMcpServer: () => ({ type: "sdk", name: "test", instance: {} }),
    tool: () => ({}),
  }), "loaner-tier-cross-repo-qa.test.ts")
  installModelsMock(() => ({ getClaudeAuthStatusAsync: async () => ({ loggedIn: true, subscriptionType: "max" }) }))

test.skipIf(!generatorRoot)("four generated provider routes select synthetic seats over loopback", async () => {
  if (!generatorRoot) throw new Error("Set LOANER_QA_VIBETERM_ROOT to the Vibeterm generator worktree")
  const root = mkdtempSync(join(tmpdir(), "loaner-cross-repo-"))
  const poolPath = join(root, "pool.json")
  const apiKey = "scratch-loopback-key"
  const priorEnv = { ...process.env }
  const realFetch = globalThis.fetch
  const wire: Array<{ path: string; tier: string | null; method: string; auth: string | null }> = []
  const gptModel = "gpt-6-luna"
  const claudeModel = "claude-sonnet-4-6"
  let listener: ReturnType<typeof Bun.serve> | undefined
  try {
    process.env.MERIDIAN_API_KEY = apiKey
    process.env.MERIDIAN_CHATGPT_CREDENTIALS = "follow-external"
    process.env.MERIDIAN_CODEX_POOL_PATH = poolPath
    process.env.MERIDIAN_DESIGN_TOKEN_PATH = join(root, "missing-token.json")
    const observedAt = Date.now()
    writeFileSync(poolPath, JSON.stringify({ version: 3, activeIndex: 0, accounts: [0, 1].map(n => ({
      accountId: `workspace-${n}`, accountUserId: `user-${n}__workspace-${n}`, email: `seat${n}@example.test`,
      accessToken: `fixture-access-${n}`, refreshToken: `fixture-refresh-${n}`, expiresAt: observedAt + 3_600_000,
      addedAt: 1, lastUsed: 1,
    })) }))
    globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input)
      if (url === "https://chatgpt.com/backend-api/codex/responses" && init?.method === "POST") {
        selected.push(new Headers(init.headers).get("chatgpt-account-id"))
        const events = [
          { type: "response.created", response: { id: "r1", output: [] } },
          { type: "response.output_text.delta", delta: "gpt-ok" },
          { type: "response.completed", response: { id: "r1", model: gptModel, output: [], usage: { input_tokens: 1, output_tokens: 1 } } },
        ]
        return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
          headers: { "content-type": "text/event-stream" },
        })
      }
      if (url.startsWith("https://chatgpt.com/")) return Response.json({}, { status: 503 })
      throw new Error(`unexpected upstream URL: ${url}`)
    }, { preconnect: realFetch.preconnect })
    const { createProxyServer } = await import("../proxy/server")
    const { __setFetchOAuthUsageOverride } = await import("../proxy/oauthUsage")
    __setFetchOAuthUsageOverride(async () => null)
    const { applyLoanerTierProviders } = await import(join(generatorRoot, "_lib/meridian-profile-models/loaner-tiers.ts"))
    const { app } = createProxyServer({ host: "127.0.0.1", port: 0, pluginDir: join(root, "no-plugins"),
      pluginConfigPath: join(root, "no-plugins.json"), profiles: [0, 1].map(n => ({
        id: `claude-${n}`, type: "oauth-token", oauthToken: `fixture-Claude-${n}`,
      })) })
    listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
      const path = new URL(request.url).pathname
      if (path.startsWith("/loaner-tiers/")) wire.push({ path, method: request.method,
        tier: request.headers.get("x-meridian-loaner-tier"),
        auth: request.headers.has("x-api-key") ? "x-api-key" : request.headers.has("authorization") ? "authorization" : null,
      })
      return app.fetch(request)
    } })
    const origin = listener.url.origin
    const quota = { observedAt, validUntil: observedAt + 120_000 }
    const update = (body: object) => realFetch(`${origin}/settings/api/routing`, {
      method: "PUT", headers: { "content-type": "application/json", "x-api-key": apiKey },
      body: JSON.stringify(body), signal: AbortSignal.timeout(5_000),
    })
    const snapshot = await update({ routingLoanerTiers: { version: 1, pools: {
      anthropic: { ...quota, profiles: ["claude-0", "claude-1"], prioritized: ["claude-0"], unrestricted: ["claude-1"] },
      openai: { ...quota, profiles: ["seat0-pace-0", "seat1-pace-1"], prioritized: ["seat0-pace-0"], unrestricted: ["seat1-pace-1"] },
    } } })
    expect(snapshot.status, await snapshot.text()).toBe(200)
    const config = { provider: {
      anthropic: { options: { baseURL: origin, apiKey } },
      "openai-meridian": { options: { baseURL: `${origin}/v1`, apiKey } },
    } as Record<string, { options: { baseURL: string; headers?: Record<string, string> }; models?: Record<string, unknown> }> }
    const model = { family: "fixture", name: "Fixture", limit: { context: 100_000, output: 10_000 }, tool_call: true }
    applyLoanerTierProviders(config, { anthropic: { models: { [claudeModel]: model } }, openai: { models: { [gptModel]: model } } }, { claude: origin, chatgpt: origin })
    const binary = Bun.which("opencode")
    if (!binary) throw new Error("installed OpenCode v1 required on PATH")
    const providerIds = ["anthropic-prioritized", "anthropic-unrestricted", "openai-prioritized", "openai-unrestricted"]
    writeFileSync(join(root, "opencode.json"), JSON.stringify({ ...config, enabled_providers: providerIds }))
    const runV1 = async (args: string[]) => {
      const child = Bun.spawn([binary, ...args], { cwd: root, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 8_000,
        env: { HOME: root, OPENCODE_TEST_HOME: root, PATH: process.env.PATH, OPENCODE_DB: ":memory:",
          XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"), XDG_CACHE_HOME: join(root, "cache"),
          XDG_STATE_HOME: join(root, "state"), OPENCODE_TOOLS_DATA_DIR: join(root, "tools"), OPENCODE_PLUGINS_DATA_DIR: join(root, "plugins"),
          OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
          OPENCODE_DISABLE_EXTERNAL_SKILLS: "1", npm_config_offline: "true" },
      })
      const [code, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()])
      return { code, stdout, stderr }
    }
    const models = await runV1(["models"])
    expect(models.code, models.stderr).toBe(0)
    expect(models.stdout.split("\n").filter(line => /-(prioritized|unrestricted)\//.test(line)).sort()).toEqual(
      providerIds.map(id => `${id}/${id.startsWith("anthropic") ? claudeModel : gptModel}`),
    )
    const request = async (provider: string, vendor: "anthropic" | "openai", tier: string, modelId: string) => {
      const generated = config.provider[provider]
      if (!generated) throw new Error(`Missing generated provider: ${provider}`)
      expect(Object.keys(generated.models ?? {})).toEqual([modelId])
      const endpoint = vendor === "anthropic" ? "messages" : "responses"
      const body = vendor === "anthropic" ? { max_tokens: 32, messages: [{ role: "user", content: "hi" }] } : { input: "hi" }
      const response = await realFetch(`${generated.options.baseURL}/${endpoint}`, { method: "POST", headers: {
        "content-type": "application/json", ...generated.options.headers,
        ...(vendor === "anthropic" ? { "x-api-key": apiKey, "anthropic-version": "2023-06-01" } : { authorization: `Bearer ${apiKey}` }),
      }, body: JSON.stringify({ ...body, model: modelId, stream: false }), signal: AbortSignal.timeout(10_000) })
      expect(wire.at(-1)).toEqual({ method: "POST", path: `/loaner-tiers/v1/v1/${endpoint}`, tier,
        auth: vendor === "anthropic" ? "x-api-key" : "authorization" })
      return response
    }
    for (const [vendor, tier, modelId, account] of [
      ["anthropic", "prioritized", claudeModel, "claude-0"], ["anthropic", "unrestricted", claudeModel, "claude-1"],
      ["openai", "prioritized", gptModel, "workspace-0"], ["openai", "unrestricted", gptModel, "workspace-1"],
    ] as const) {
      const provider = `${vendor}-${tier}`
      const cursor = selected.length
      const response = await request(provider, vendor, tier, modelId)
      expect(response.status, await response.text()).toBe(200)
      expect(selected.slice(cursor)).toEqual([account])
      console.log(JSON.stringify({ provider, account, ...wire.at(-1), observedAt, validUntil: quota.validUntil }))
    }
    const excluded = await update({ routingHeldProfiles: ["claude-1"] })
    expect(excluded.status, await excluded.text()).toBe(200)
    const denied = await request("anthropic-unrestricted", "anthropic", "unrestricted", claudeModel)
    expect(denied.status).toBe(503)
    expect(await denied.json()).toMatchObject({ error: { code: "loaner_tier_unavailable" } })
    expect(selected).toHaveLength(4)
    console.log(JSON.stringify({ control: "held claude-1", status: denied.status, dispatched: false }))
    if (process.env.LOANER_QA_PROBE_V1 === "1") {
      const cursor = selected.length
      const probe = await runV1(["run", "--format", "json", "--model", `anthropic-prioritized/${claudeModel}`, "Reply with OK"])
      console.log(JSON.stringify({ v1Probe: probe, selected: selected.slice(cursor) }))
    }
  } finally {
    await listener?.stop(true)
    globalThis.fetch = realFetch
    for (const key of Object.keys(process.env)) if (!(key in priorEnv)) delete process.env[key]
    Object.assign(process.env, priorEnv)
    rmSync(root, { recursive: true, force: true })
  }
}, 45_000)
})
