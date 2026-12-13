import { afterEach, beforeEach, expect, it } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  completeProfileAdd,
  completeProfileAddFromCallback,
  getProfileAddStatus,
  profileAddSignIn,
  resetPendingAdds,
  startProfileAdd,
  type StartAddParams,
} from "../proxy/profileAdd"
import { LOGIN_RESULT_TTL_MS } from "../proxy/profileLogin"
import { SignInFence } from "../proxy/signInFence"

const startedAt = 10_000
const loopbackBrowser = { hostHeader: "127.0.0.1:3457" } as const

function start(profileId: string, browser: Pick<StartAddParams, "hostHeader" | "forwardedFor" | "serverPort">, signInFence: SignInFence) {
  const result = startProfileAdd({ profiles: [], profileId, now: startedAt, signInFence, ...browser })
  if (!result.ok) throw new Error(`Add did not start: ${result.code}`)
  const state = new URL(result.pasteAuthorizeUrl).searchParams.get("state")
  if (!state) throw new Error("Add issued no OAuth state")
  return { ...result, state }
}

function tokenEndpoint(response: Response | Promise<Response>) {
  const grants: unknown[] = []
  const fetchFn: typeof fetch = Object.assign(
    async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      expect(String(url)).toBe("https://platform.claude.com/v1/oauth/token")
      grants.push(JSON.parse(String(init?.body)))
      return response
    },
    { preconnect: globalThis.fetch.preconnect },
  )
  return { fetchFn, grants }
}

let configDir: string
let savedConfigDir: string | undefined

beforeEach(() => {
  savedConfigDir = process.env.MERIDIAN_CONFIG_DIR
  configDir = mkdtempSync(join(tmpdir(), "meridian-add-callback-"))
  process.env.MERIDIAN_CONFIG_DIR = configDir
  resetPendingAdds()
})

afterEach(() => {
  resetPendingAdds()
  if (savedConfigDir === undefined) delete process.env.MERIDIAN_CONFIG_DIR
  else process.env.MERIDIAN_CONFIG_DIR = savedConfigDir
  rmSync(configDir, { recursive: true, force: true })
})

it("offers a probe before redirecting a remote browser, and defaults to redirect for a local forwarded browser", () => {
  const owner = new SignInFence()
  const browser = { hostHeader: "meridian.example.com", serverPort: 3456 }
  const remote = start("remote", { ...browser, forwardedFor: "192.0.2.10, 127.0.0.1" }, owner)
  const local = start("local", { ...browser, forwardedFor: "127.0.0.1" }, owner)

  expect(remote.mode).toBe("paste")
  expect(new URL(remote.authorizeUrl).searchParams.get("redirect_uri"))
    .toBe("https://platform.claude.com/oauth/code/callback")
  expect(remote.loopbackProbeUrl).toBe(`http://localhost:3456/sign-in/claude/probe/${remote.addId}`)
  expect(profileAddSignIn(remote.addId, owner, startedAt)?.decision).toBe("probe")
  expect(local.mode).toBe("redirect")
  expect(profileAddSignIn(local.addId, owner, startedAt)?.decision).toBe("forwarded")
  const redirect = new URL(local.authorizeUrl)
  const paste = new URL(local.pasteAuthorizeUrl)
  expect(redirect.searchParams.get("redirect_uri")).toBe("http://localhost:3456/callback")
  expect(redirect.searchParams.get("state")).toBe(local.state)
  expect(redirect.searchParams.get("code_challenge")).toBe(paste.searchParams.get("code_challenge"))
})

it("leaves the draft and fence untouched for incompatible callbacks and passive reads", async () => {
  const owner = new SignInFence()
  const other = new SignInFence()
  const draft = start("work", loopbackBrowser, owner)
  const pasteOnly = start("remote", {}, owner)
  const { fetchFn, grants } = tokenEndpoint(new Response(null, { status: 400 }))
  const callback = { code: "fixture-code", fetchFn, now: startedAt }

  expect(profileAddSignIn(draft.addId, owner, startedAt)).toMatchObject({
    decision: "direct", state: draft.state, loopbackRedirectUri: "http://localhost:3457/callback", loopbackAuthorizeUrl: draft.loopbackAuthorizeUrl,
  })
  expect(profileAddSignIn(pasteOnly.addId, owner, startedAt)).toMatchObject({ decision: "unavailable", loopbackAuthorizeUrl: undefined })
  expect(profileAddSignIn(draft.addId, other, startedAt)).toBeUndefined()
  expect(await completeProfileAddFromCallback({ ...callback, state: draft.state, signInFence: other }))
    .toMatchObject({ ok: false, code: "expired_add" })
  expect(await completeProfileAddFromCallback({ ...callback, state: "unknown", signInFence: owner }))
    .toMatchObject({ ok: false, code: "expired_add" })
  expect(await completeProfileAddFromCallback({ ...callback, state: pasteOnly.state, error: "access_denied", signInFence: owner }))
    .toMatchObject({ ok: false, code: "expired_add" })
  expect(getProfileAddStatus(draft.addId, startedAt, owner)).toEqual({ status: "waiting", profileId: "work" })
  expect(getProfileAddStatus(pasteOnly.addId, startedAt, owner)).toEqual({ status: "waiting", profileId: "remote" })
  expect(getProfileAddStatus(draft.addId, startedAt, other)).toBeNull()
  expect(owner.snapshot(startedAt).activeSignIns).toBe(0)
  expect(grants).toEqual([])
})

it("consumes the callback before exchange and holds its claim past the draft deadline", async () => {
  const owner = new SignInFence()
  const draft = start("work", loopbackBrowser, owner)
  const token = Promise.withResolvers<Response>()
  const { fetchFn, grants } = tokenEndpoint(token.promise)
  const rejected = Response.json({ error: "private-provider-detail" }, { status: 400 })
  const callback = { state: draft.state, code: "fixture-code", signInFence: owner, now: draft.expiresAt - 1 }
  const completion = completeProfileAddFromCallback({ ...callback, fetchFn })

  try {
    expect(grants).toEqual([expect.objectContaining({ code: "fixture-code", redirect_uri: "http://localhost:3457/callback" })])
    expect(profileAddSignIn(draft.addId, owner, callback.now)).toBeUndefined()
    expect(getProfileAddStatus(draft.addId, draft.expiresAt, owner)).toEqual({ status: "waiting", profileId: "work" })
    expect(owner.snapshot(draft.expiresAt).activeSignIns).toBe(1)
    const replay = tokenEndpoint(new Response(null, { status: 400 }))
    expect(await completeProfileAddFromCallback({ ...callback, fetchFn: replay.fetchFn }))
      .toMatchObject({ ok: false, code: "expired_add" })
    expect(replay.grants).toEqual([])
  } finally {
    token.resolve(rejected)
    await completion
  }

  const result = await completion
  if (result.ok) throw new Error("Expected the token endpoint to refuse the exchange")
  expect(result.code).toBe("exchange_failed")
  expect(result.message).not.toContain("private-provider-detail")
  expect(getProfileAddStatus(draft.addId, draft.expiresAt, owner))
    .toEqual({ status: "failed", profileId: "work", code: "exchange_failed", error: result.message })
  expect(owner.snapshot(draft.expiresAt).activeSignIns).toBe(0)
  expect(getProfileAddStatus(draft.addId, callback.now + LOGIN_RESULT_TTL_MS, owner)).toBeNull()
})

it("redeems a pasted loopback callback against the issued URI rather than the pasted port", async () => {
  const owner = new SignInFence()
  const draft = start("work", loopbackBrowser, owner)
  const pasted = new URL("http://localhost:9999/callback")
  pasted.searchParams.set("code", "fixture-code")
  pasted.searchParams.set("state", draft.state)
  const { fetchFn, grants } = tokenEndpoint(new Response(null, { status: 400 }))

  expect(await completeProfileAdd({ addId: draft.addId, input: pasted.href, now: startedAt, signInFence: owner, fetchFn }))
    .toMatchObject({ ok: false, code: "exchange_failed" })
  expect(grants).toEqual([expect.objectContaining({ code: "fixture-code", redirect_uri: "http://localhost:3457/callback" })])
})

it("keeps the draft open when a pasted loopback callback omits its state", async () => {
  const owner = new SignInFence()
  const draft = start("work", loopbackBrowser, owner)
  const { fetchFn, grants } = tokenEndpoint(new Response(null, { status: 400 }))

  expect(await completeProfileAdd({
    addId: draft.addId, input: "http://localhost:3457/callback?code=fixture-code", now: startedAt, signInFence: owner, fetchFn,
  })).toMatchObject({ ok: false, code: "state_mismatch", retryable: true })
  expect(getProfileAddStatus(draft.addId, startedAt, owner)).toEqual({ status: "waiting", profileId: "work" })
  expect(grants).toEqual([])
})
