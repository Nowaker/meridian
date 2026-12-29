import { expect, spyOn, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assistantMessage, resolveMockSdkSessionId } from "./helpers"
import { createOwnedCredentialStore } from "./modelsMock"
import { installSdkMock } from "./sdkMock"

const MINUTE = 60_000
const QUOTA = "/v1/usage/quota/all"
const ACCOUNTS = [["full", 100], ["near-a", 96], ["near-b", 98], ["room-a", 24], ["room-b", 29], ["room-c", 34]] as const
const CHECKPOINTS = [1, 6, 11, 20, 45, 46, 47] as const
const accountByDirectory = new Map(ACCOUNTS.map(([id]) => [createHash("sha256").update(id).digest("hex"), id]))
const access = (id: string) => `synthetic-pushed-${id}`

let sdkAttempts: string[] = []
let resetsAt: number
installSdkMock(() => ({
  query: async function* (params: { readonly options?: Parameters<typeof resolveMockSdkSessionId>[0] & {
    readonly env?: Readonly<Record<string, string | undefined>>
  } }) {
    const dir = params.options?.env?.CLAUDE_CONFIG_DIR ?? ""
    const account = accountByDirectory.get(dir.split("/").at(-1) ?? "")
    if (!account) throw new Error(`Expected pushed access, got SDK config directory ${dir}`)
    sdkAttempts.push(account)
    if (account === "full") {
      yield { type: "rate_limit_event", rate_limit_info: {
        status: "rejected", rateLimitType: "seven_day", utilization: 1, resetsAt: resetsAt / 1000,
      } }
      throw new Error("Claude Code returned an error result: You've hit your weekly limit")
    }
    const answer = assistantMessage([{ type: "text", text: `Answer from ${account}` }])
    yield { ...answer, session_id: resolveMockSdkSessionId(params.options), message: { ...answer.message,
      usage: { ...answer.message.usage, input_tokens: 100, output_tokens: 10, cache_creation_input_tokens: 10_000 },
    } }
  },
  createSdkMcpServer: () => ({ type: "sdk", name: "test", instance: {} }),
  tool: () => ({}),
}), "follow-usage-outage-http.test.ts")

const { startProxyServer } = await import("../proxy/server")
const { pollFollowedUsage, stopFollowUsagePolling, resetFollowedUsage } = await import("../proxy/followUsage")
const { resetOAuthUsageCache } = await import("../proxy/oauthUsage")
const { resetActiveProfile } = await import("../proxy/profiles")
const { rateLimitStore } = await import("../proxy/rateLimitStore")
const { ensureTokenRouteSecret, TOKEN_ROUTE_SECRET_HEADER } = await import("../proxy/tokenRouteSecret")
const tokens = await import("../proxy/tokenRefresh")

type Message = { readonly role: "user" | "assistant"; readonly content: string }
type Session = { readonly id: string; readonly messages: Message[]; home?: string }
type ProviderRead = { readonly at: number; readonly account: string }

test.each(["warm", "cold"] as const)("a %s pushed-access companion serves and retains sessions through a 45-minute usage-source outage", async startMode => {
  const root = mkdtempSync(join(tmpdir(), "meridian-pushed-outage-"))
  const t0 = Math.floor(Date.now() / 1000) * 1000
  let now = t0
  resetsAt = t0 + 24 * 60 * MINUTE
  sdkAttempts = []
  const realFetch = globalThis.fetch
  const providerReads: ProviderRead[] = []
  const unexpectedOutbound: string[] = []
  const listenPeer = (port: number) => Bun.serve({ hostname: "127.0.0.1", port, fetch(request) {
    const { pathname, search } = new URL(request.url)
    if (request.method !== "GET" || pathname + search !== `${QUOTA}?cached=1`) return new Response(null, { status: 404 })
    return Response.json({ instanceId: "synthetic-peer", profiles: ACCOUNTS.map(([id, used]) => ({
      id, fetchedAt: now, windows: [{ type: "seven_day", utilization: used / 100, resetsAt }],
    })) })
  } })
  let peer = listenPeer(0)
  const source = peer.url.origin
  const port = peer.port
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const token = request.headers.get("authorization")
    const profile = ACCOUNTS.find(([id]) => token === `Bearer ${access(id)}`)
    if (request.method !== "GET" || new URL(request.url).pathname !== "/api/oauth/usage" || !profile) {
      unexpectedOutbound.push(`${request.method} ${new URL(request.url).pathname} (known pushed access: ${!!profile})`)
      return new Response(null, { status: 403 })
    }
    const [account, utilization] = profile
    providerReads.push({ at: now - t0, account })
    return Response.json({ seven_day: { utilization, resets_at: new Date(resetsAt).toISOString() } })
  } })
  const environment = {
    MERIDIAN_CONFIG_DIR: root, CLAUDE_CONFIG_DIR: join(root, "default"), MERIDIAN_SESSION_STORE_DIR: join(root, "sessions"),
    MERIDIAN_ROUTING: "active+priority", MERIDIAN_SESSION_PLACEMENT: "1", MERIDIAN_PROFILE_ORDER: ACCOUNTS.map(([id]) => id).join(","),
    MERIDIAN_FOLLOW_ACTIVE: undefined, MERIDIAN_FOLLOW_USAGE_FROM: source, MERIDIAN_CREDENTIALS_READONLY: "1",
    MERIDIAN_TEST_DISABLE_SDK_PROCESS_GATE: undefined, MERIDIAN_CACHE_KEEPALIVE: "0",
  }
  const savedEnv = Object.entries(environment).map(([key, value]) => {
    const saved = process.env[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
    return [key, saved] as const
  })
  const clock = spyOn(Date, "now").mockImplementation(() => now)
  const scratchCredentials = spyOn(tokens, "createPlatformCredentialStore").mockImplementation(options =>
    createOwnedCredentialStore(root, options?.claudeConfigDir ?? join(root, "default")))
  let proxy: Awaited<ReturnType<typeof startProxyServer>> | undefined
  try {
    tokens.setCredentialStorePlatformForTests("linux")
    resetActiveProfile()
    resetFollowedUsage()
    resetOAuthUsageCache()
    rateLimitStore.clear()
    globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input)
      if (url.origin === source) return realFetch(input, init)
      if (url.origin === "https://api.anthropic.com") {
        return realFetch(new URL(url.pathname + url.search, provider.url.origin), { ...init, redirect: "error" })
      }
      unexpectedOutbound.push(url.origin + url.pathname)
      throw new Error(`Unexpected outbound origin ${url.origin}`)
    }, { preconnect: realFetch.preconnect })

    if (startMode === "cold") await peer.stop(true)
    proxy = await startProxyServer({ backend: "claude", port: 0, host: "127.0.0.1", silent: true,
      profiles: ACCOUNTS.map(([id]) => ({ id, type: "claude-max", claudeConfigDir: join(root, id) })), defaultProfile: "full" })
    stopFollowUsagePolling()
    const address = proxy.server.address()
    if (!address || typeof address === "string" || port === undefined) throw new Error("Expected loopback TCP listeners")
    const request = (path: string, init?: RequestInit) =>
      realFetch(`http://127.0.0.1:${address.port}${path}`, { signal: AbortSignal.timeout(4_000), ...init })
    const push = await request("/profiles/injected-tokens", {
      method: "POST", headers: { "content-type": "application/json", [TOKEN_ROUTE_SECRET_HEADER]: ensureTokenRouteSecret() },
      body: JSON.stringify({ version: 1, generatedAt: new Date(t0).toISOString(), source: "synthetic-master", chatgpt: [],
        claude: ACCOUNTS.map(([id]) => ({ id, accessToken: access(id), expiresAt: t0 + 4 * 60 * MINUTE })),
      }),
    })
    expect(push.status).toBe(200)
    expect(await push.json()).toMatchObject({ accepted: { claude: ACCOUNTS.map(([id]) => id) } })
    expect(await (await request("/settings/api/routing")).json()).toMatchObject({ routing: "active+priority", sessionPlacement: true })
    await pollFollowedUsage()
    if (startMode === "warm") {
      expect(await (await request(QUOTA)).json()).toMatchObject({ profiles: ACCOUNTS.map(([id, percent]) => ({
        id, fetchedAt: t0, windows: [{ utilization: percent / 100 }],
      })) })
      await peer.stop(true)
    } else {
      // This separate pinned refusal supplies the evidence a cold companion cannot infer.
      const probe = await request("/v1/messages", {
        method: "POST", headers: { "Content-Type": "application/json", "x-meridian-profile": "full" },
        body: JSON.stringify({ model: "sonnet", max_tokens: 128, messages: [{ role: "user", content: "Check this account." }] }),
      })
      expect(probe.status, await probe.text()).toBe(429)
      expect(sdkAttempts).toContain("full")
      sdkAttempts = []
    }

    const violations: string[] = []
    const session = (id: string): Session => ({ id: `${startMode}-${id}`, messages: [] })
    const residents = [session("resident-a"), session("resident-b")]
    const turn = async (session: Session, at: number) => {
      const label = `${at / MINUTE}m ${session.id}`
      const before = sdkAttempts.length
      session.messages.push({ role: "user", content: `Turn ${session.messages.length + 1}: summarize the simulated outage for ${session.id}.` })
      const response = await request("/v1/messages", {
        method: "POST", headers: { "Content-Type": "application/json", "x-opencode-session": session.id },
        body: JSON.stringify({ model: "sonnet", max_tokens: 128, messages: session.messages }),
      })
      const body: unknown = await response.json()
      if (sdkAttempts.slice(before).includes("full")) violations.push(`${label}: tried the full account`)
      const block: unknown = body && typeof body === "object" && "content" in body && Array.isArray(body.content) ? body.content[0] : null
      const text = block && typeof block === "object" && "text" in block && typeof block.text === "string" ? block.text : ""
      const served = /^Answer from ([a-z-]+)$/.exec(text)?.[1]
      if (response.status !== 200 || !served) {
        violations.push(`${label}: HTTP ${response.status}: ${JSON.stringify(body)}`)
        return
      }
      if (session.home !== undefined && session.home !== served) violations.push(`${label}: moved from ${session.home} to ${served}`)
      session.home ??= served
      session.messages.push({ role: "assistant", content: `Answer from ${served}` })
    }

    const checkpoints: number[] = []
    for (let at = 0; at <= 47 * MINUTE; at += MINUTE / 4) {
      now = t0 + at
      if (at !== 0 && at % (2 * MINUTE) === 0) await pollFollowedUsage()
      await turn(session(`new-${at}`), at)
      if (CHECKPOINTS.some(minute => at === minute * MINUTE) || at === 0) {
        for (const resident of residents) await turn(resident, at)
        if (at !== 0) checkpoints.push(at / MINUTE)
      }
      const quota = await request(QUOTA)
      const body = await quota.json()
      if (quota.status !== 200) violations.push(`${at / MINUTE}m: quota HTTP ${quota.status}`)
      if (at === 46 * MINUTE) expect(body).toMatchObject({ profiles: ACCOUNTS.map(([id, percent]) => ({
        id, fetchedAt: now, windows: [{ utilization: percent / 100 }],
      })) })
      if (at === 45 * MINUTE) peer = listenPeer(port)
    }

    expect({
      checkpoints, violations, unexpectedOutbound,
      tooClose: providerReads.filter((read, index) => index > 0 && read.at - (providerReads[index - 1]?.at ?? 0) < 30_000),
      beforeFailover: providerReads.filter(read => read.at <= 6 * MINUTE),
      accountsReadDuringOutage: [...new Set(providerReads.filter(read => read.at >= 10 * MINUTE && read.at <= 45 * MINUTE).map(read => read.account))].sort(),
      afterReturn: providerReads.filter(read => read.at >= 46 * MINUTE),
    }).toEqual({ checkpoints: [...CHECKPOINTS], violations: [], unexpectedOutbound: [], tooClose: [],
      beforeFailover: [], accountsReadDuringOutage: ACCOUNTS.map(([id]) => id).sort(), afterReturn: [],
    })
  } finally {
    try { await proxy?.close() }
    finally {
      await Promise.all([peer.stop(true), provider.stop(true)])
      globalThis.fetch = realFetch
      clock.mockRestore()
      scratchCredentials.mockRestore()
      tokens.setCredentialStorePlatformForTests(null)
      resetFollowedUsage()
      resetOAuthUsageCache()
      resetActiveProfile()
      rateLimitStore.clear()
      for (const [key, saved] of savedEnv) {
        if (saved === undefined) delete process.env[key]
        else process.env[key] = saved
      }
      rmSync(root, { recursive: true, force: true })
    }
  }
}, 60_000)
