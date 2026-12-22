/**
 * `x-meridian-debug: capture` on the ChatGPT backend: the seat is chosen and
 * its credential read as for a real turn, the request Meridian built is
 * written to the capture file instead of being sent, and the reply arrives
 * through the backend's normal stream and non-stream paths.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createChatGptBackend } from "../proxy/backends/chatgpt"
import { createExternalCredentialSource } from "../proxy/chatgpt/external"
import { ProfileExhaustion } from "../proxy/routing"

const NOW = 1_800_000_000_000
const ACCESS = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJyZWFsLXNlYXQtdG9rZW4ifQ.c2lnbmF0dXJlLW11c3Qtbm90LWxlYWs"

let dir: string
let configDir: string
const savedConfigDir = process.env.MERIDIAN_CONFIG_DIR

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "chatgpt-capture-"))
  configDir = mkdtempSync(join(tmpdir(), "chatgpt-capture-config-"))
  process.env.MERIDIAN_CONFIG_DIR = configDir
  writeFileSync(join(dir, "pool.json"), JSON.stringify({ version: 3, activeIndex: 0, accounts: [{
    accountId: "workspace-0", accountUserId: "user-0__workspace-0", email: "seat0@example.test", planType: "pro",
    refreshToken: "rt-0", accessToken: ACCESS, expiresAt: NOW + 3_600_000, addedAt: 1, lastUsed: 1,
  }] }))
})
afterEach(() => {
  if (savedConfigDir === undefined) delete process.env.MERIDIAN_CONFIG_DIR
  else process.env.MERIDIAN_CONFIG_DIR = savedConfigDir
  rmSync(dir, { recursive: true, force: true })
  rmSync(configDir, { recursive: true, force: true })
})

function backend(headers: Record<string, string>, stream: boolean) {
  let fetched = 0
  const instance = createChatGptBackend<object>({
    source: createExternalCredentialSource({ path: join(dir, "pool.json"), now: () => NOW }),
    exhaustion: new ProfileExhaustion(() => NOW),
    now: () => NOW,
    inboundRequest: () => new Request("http://localhost/v1/responses", {
      method: "POST", headers,
      body: JSON.stringify({ model: "gpt-5.6-luna", stream, prompt_cache_key: "ses_debug", input: "my key is sk-proj-PastedSecretValue123456" }),
    }),
    fetchImpl: async () => { fetched++; return new Response("unexpected", { status: 500 }) },
  })
  return { turn: () => instance.handle({ context: {}, endpoint: "responses", route: "/v1/responses" }), fetched: () => fetched }
}

describe("ChatGPT debug capture", () => {
  it("writes the outgoing request instead of sending it and streams the reply", async () => {
    const h = backend({ "x-meridian-debug": "capture" }, true)
    const response = await h.turn()
    expect(response.status).toBe(200)
    const text = await response.text()
    expect(h.fetched()).toBe(0)
    expect(text).toContain("Nothing was sent to OpenAI")
    expect(text).toContain("Account: `user-0__workspace-0`")

    const captures = join(configDir, "debug-captures")
    const [name] = readdirSync(captures)
    const saved = readFileSync(join(captures, name!), "utf8")
    expect(saved).not.toContain("c2lnbmF0dXJlLW11c3Qtbm90LWxlYWs")
    expect(saved).not.toContain("PastedSecretValue")
    const record = JSON.parse(saved) as { requests: Array<{ url: string; headers: Array<[string, string]>; body: string }> }
    const request = record.requests[0]!
    expect(request.url).toBe("https://chatgpt.com/backend-api/codex/responses")
    expect(request.headers).toContainEqual(["authorization", "Bearer eyJ****"])
    expect(request.headers).toContainEqual(["chatgpt-account-id", "workspace-0"])
    expect(JSON.parse(request.body)).toMatchObject({ model: "gpt-5.6-luna", store: false, stream: true })
  })

  it("answers a non-stream client with one Responses document", async () => {
    const h = backend({ "x-meridian-debug": "capture" }, false)
    const response = await h.turn()
    expect(response.status).toBe(200)
    const body = await response.json() as { output: Array<{ content: Array<{ text: string }> }> }
    expect(body.output[0]!.content[0]!.text).toStartWith("**Meridian debug capture.**")
    expect(h.fetched()).toBe(0)
  })

  it("refuses an unknown header value before choosing a seat", async () => {
    const h = backend({ "x-meridian-debug": "on" }, true)
    expect((await h.turn()).status).toBe(400)
    expect(h.fetched()).toBe(0)
  })
})
