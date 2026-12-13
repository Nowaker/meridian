import { afterEach, expect, it, setSystemTime } from "bun:test"
import {
  claudeLoopbackProbeMarker,
  claudeLoopbackProbePath,
  createClaudeCallbackRelay,
} from "../proxy/claudeCallbackRelay"
import type { HookDelivery, HookEventName } from "../proxy/hooks"
import { createOAuthCallbackRegistry, type OAuthCallbackPage } from "../proxy/oauthCallbacks"

const NOW = 1_800_000_000_000
const PAGE = { status: 200, html: "Signed in" } as const
const cleanup: Array<() => void> = []

afterEach(() => {
  for (const close of cleanup.splice(0)) close()
  setSystemTime()
})

function flow(flowId: string, port = 3456, expiresAt = NOW + 60_000) {
  return {
    flowId,
    state: `state-${flowId}`,
    redirectUri: `http://localhost:${port}/callback`,
    publicBaseUrl: " https://meridian.example/prefix/ ",
    expiresAt,
  }
}

function fixture(options: {
  announce?: (index: number) => Promise<HookDelivery[]>
  handleCallback?: (query: URLSearchParams) => Promise<OAuthCallbackPage>
  onClosed?: () => void
} = {}) {
  const events: Array<{ event: HookEventName; id: string; callback: object }> = []
  const handled: string[] = []
  const registry = createOAuthCallbackRegistry({
    emit: async (event, { callback }) => {
      if (!callback || typeof callback !== "object" || !("id" in callback) || typeof callback.id !== "string") {
        throw new TypeError("Missing opaque callback ID in hook event")
      }
      events.push({ event, id: callback.id, callback })
      if (event === "oauth.callback.closed") options.onClosed?.()
      return event === "oauth.callback.listening" ? options.announce?.(events.length - 1) ?? [] : []
    },
  })
  const relay = createClaudeCallbackRelay({
    registry,
    handleCallback: async query => {
      handled.push(query.toString())
      return options.handleCallback ? options.handleCallback(query) : PAGE
    },
  })
  cleanup.push(() => relay.closeAll("shutdown"))

  const announcedId = (index = 0) => {
    const id = events.filter(e => e.event === "oauth.callback.listening")[index]?.id
    if (!id) throw new TypeError("No callback ID announced")
    return id
  }
  const dispatch = (id: string, path: string, query = "") => registry.dispatch(id, {
    method: "GET", path, query: new URLSearchParams(query),
  })
  const closed = () => events.filter(e => e.event === "oauth.callback.closed").map(e => e.callback)
  return { relay, events, handled, announcedId, dispatch, closed }
}

it("announces the same opaque ID when a second flow joins the port, not when one repeats Continue", async () => {
  setSystemTime(NOW)
  const { relay, events, announcedId } = fixture()
  const first = flow("first")
  const second = flow("second", 3456, NOW + 80_000)

  expect(await relay.prepare(first)).toBe(true)
  expect(await relay.prepare({ ...first, expiresAt: NOW + 120_000 })).toBe(true)
  expect(await relay.prepare(second)).toBe(true)

  const id = announcedId()
  expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/)
  expect(events.map(e => e.callback)).toEqual([first, second].map(({ expiresAt }) => ({
    id,
    provider: "claude",
    redirect: { host: "localhost", port: 3456, path: "/callback", url: "http://localhost:3456/callback" },
    url: `https://meridian.example/prefix/callback/${id}`,
    localListener: false,
    expiresAt: new Date(expiresAt).toISOString(),
    expiresAtMs: expiresAt,
  })))
})

it("only forwards one matching state to its own port and only probes exact live flows", async () => {
  setSystemTime(NOW)
  const { relay, announcedId, dispatch, handled } = fixture()
  await relay.prepare(flow("one"))
  await relay.prepare(flow("sibling"))
  await relay.prepare(flow("other-port", 3457))
  const id = announcedId()
  const other = announcedId(2)

  for (const [relayId, path, query] of [
    [id, "/callback", "state=state-other-port"],
    [other, "/callback", "state=state-one"],
    [id, "/callback", "state=state-inactive"],
    [id, "/callback", "state=state-one&state=state-sibling"],
    [id, "/callback/", "state=state-one"],
    [id, claudeLoopbackProbePath("other-port"), ""],
    [id, claudeLoopbackProbePath("inactive"), ""],
    [id, `${claudeLoopbackProbePath("one")}/`, ""],
    [id, claudeLoopbackProbePath("one"), "state=state-one"],
  ] as const) {
    expect(await dispatch(relayId, path, query)).toBeNull()
  }
  expect(await dispatch(id, "/sign-in/claude/probe/one")).toEqual({ status: 200, html: claudeLoopbackProbeMarker("one") })
  expect(await dispatch(id, "/callback", "code=fixture&state=state-one")).toEqual(PAGE)
  expect(await dispatch(id, "/callback", "code=again&state=state-one")).toBeNull()
  expect(await dispatch(id, claudeLoopbackProbePath("one"))).toBeNull()
  expect(await dispatch(id, claudeLoopbackProbePath("sibling"))).toEqual({ status: 200, html: claudeLoopbackProbeMarker("sibling") })
  expect(handled).toEqual(["code=fixture&state=state-one"])
})

it("keeps a port open for only its unexpired flows and closes its ID once", async () => {
  setSystemTime(NOW)
  const { relay, announcedId, dispatch, closed, handled } = fixture()
  await relay.prepare(flow("short", 3456, NOW + 1000))
  await relay.prepare(flow("long"))
  const id = announcedId()
  expect(await dispatch(id, claudeLoopbackProbePath("short"))).toEqual({ status: 200, html: claudeLoopbackProbeMarker("short") })

  setSystemTime(NOW + 1000)
  expect(await dispatch(id, claudeLoopbackProbePath("short"))).toBeNull()
  expect(await dispatch(id, "/callback", "state=state-short")).toBeNull()
  expect(await dispatch(id, claudeLoopbackProbePath("long"))).toEqual({ status: 200, html: claudeLoopbackProbeMarker("long") })
  expect(handled).toEqual([])
  expect(closed()).toEqual([])

  relay.close("short", "expired")
  relay.close("long", "cancelled")
  relay.closeAll("shutdown")
  expect(await dispatch(id, claudeLoopbackProbePath("long"))).toBeNull()
  expect(closed()).toEqual([expect.objectContaining({ id, reason: "cancelled" })])
})

it("announces expiry of the last flow without any request to its ID", async () => {
  const expired = Promise.withResolvers<void>()
  const { relay, announcedId, closed } = fixture({ onClosed: expired.resolve })
  const expiresAt = Date.now() + 100
  await relay.prepare(flow("last", 3456, expiresAt))

  await expired.promise

  expect(closed()).toEqual([expect.objectContaining({ id: announcedId(), reason: "expired" })])
})

it("does not restore a closed flow when an older hook announcement settles last", async () => {
  setSystemTime(NOW)
  const first = Promise.withResolvers<HookDelivery[]>()
  const later = Promise.withResolvers<HookDelivery[]>()
  const { relay, announcedId, dispatch } = fixture({ announce: index => (index === 0 ? first : later).promise })
  const one = relay.prepare(flow("one"))
  const repeat = relay.prepare(flow("one"))
  const two = relay.prepare(flow("two"))

  later.resolve([])
  expect(await two).toBe(true)
  relay.close("one", "cancelled")
  first.resolve([])

  expect(await one).toBe(false)
  expect(await repeat).toBe(false)
  expect(await dispatch(announcedId(), claudeLoopbackProbePath("one"))).toBeNull()
  expect(await dispatch(announcedId(), claudeLoopbackProbePath("two"))).toEqual({ status: 200, html: claudeLoopbackProbeMarker("two") })
})

it("leaves a replacement port relay alone when an already-admitted callback finishes after expiry", async () => {
  setSystemTime(NOW)
  const admitted = Promise.withResolvers<void>()
  const complete = Promise.withResolvers<OAuthCallbackPage>()
  const { relay, announcedId, dispatch, closed } = fixture({
    handleCallback: () => { admitted.resolve(); return complete.promise },
  })
  await relay.prepare(flow("same-id", 3456, NOW + 1000))
  const oldId = announcedId()
  const response = dispatch(oldId, "/callback", "state=state-same-id")
  await admitted.promise
  expect(await dispatch(oldId, "/callback", "state=state-same-id")).toBeNull()

  setSystemTime(NOW + 1000)
  expect(await relay.prepare({ ...flow("same-id"), state: "replacement-state" })).toBe(true)
  const replacementId = announcedId(1)
  complete.resolve(PAGE)

  expect(await response).toEqual(PAGE)
  expect(replacementId).not.toBe(oldId)
  expect(await dispatch(replacementId, claudeLoopbackProbePath("same-id"))).toEqual({ status: 200, html: claudeLoopbackProbeMarker("same-id") })
  expect(closed()).toEqual([expect.objectContaining({ id: oldId, reason: "expired" })])
})

it("refuses invalid public bases and noncanonical loopback redirects before announcing", async () => {
  setSystemTime(NOW)
  const { relay, events } = fixture()
  const candidate = flow("flow")

  for (const publicBaseUrl of [undefined, null, "", "//untrusted.example", "http://untrusted.example", "https://x@untrusted.example", "https://untrusted.example/?q=x", "https://untrusted.example/#x"]) {
    expect(await relay.prepare({ ...candidate, publicBaseUrl })).toBe(false)
  }
  for (const redirectUri of ["http://localhost:1023/callback", "http://localhost:65536/callback", "http://localhost:03456/callback", "http://127.0.0.1:3456/callback", "https://localhost:3456/callback", "http://localhost:3456/callback?", "http://localhost:3456/callback/", "http://localhost:3456/callback\n"]) {
    expect(await relay.prepare({ ...candidate, redirectUri })).toBe(false)
  }
  expect(events).toEqual([])
})
