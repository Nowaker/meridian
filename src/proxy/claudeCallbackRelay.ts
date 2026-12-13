import type { HookDelivery } from "./hooks"
import {
  normalizePublicUrl,
  type OAuthCallbackCloseReason,
  type OAuthCallbackHandle,
  type OAuthCallbackPage,
  type OAuthCallbackRegistry,
  type OAuthCallbackRequest,
} from "./oauthCallbacks"

const CALLBACK_PATH = "/callback"
const PROBE_PREFIX = "/sign-in/claude/probe/"
const MAX_TIMER_DELAY_MS = 2_147_483_647

export function claudeLoopbackProbePath(flowId: string): string {
  return `${PROBE_PREFIX}${flowId}`
}

export function claudeLoopbackProbeMarker(flowId: string): string {
  return `meridian-claude-loopback:${flowId}`
}

type PrepareFlow = {
  readonly flowId: string
  readonly state: string
  readonly redirectUri: string | null | undefined
  readonly expiresAt: number
  readonly publicBaseUrl: string | null | undefined
}

type Flow = {
  readonly id: string
  readonly state: string
  readonly expiresAt: number
  readonly announced: Promise<HookDelivery[]>
  timer?: ReturnType<typeof setTimeout>
  exchanging: boolean
}

type PortRelay = {
  readonly port: number
  readonly publicBaseUrl: string
  readonly handle: OAuthCallbackHandle
  readonly flows: Map<string, Flow>
}

type ClaudeCallbackRelayOptions = {
  readonly registry: Pick<OAuthCallbackRegistry, "open">
  readonly handleCallback: (query: URLSearchParams) => Promise<OAuthCallbackPage>
}

function loopbackPort(redirectUri: PrepareFlow["redirectUri"]): number | undefined {
  if (!redirectUri) return undefined
  const match = /^http:\/\/localhost:([1-9][0-9]{3,4})\/callback$/.exec(redirectUri)
  if (!match || match[0] !== redirectUri) return undefined
  const port = Number(match[1])
  return port >= 1024 && port <= 65535 ? port : undefined
}

export function createClaudeCallbackRelay({ registry, handleCallback }: ClaudeCallbackRelayOptions) {
  const relays = new Map<number, PortRelay>()

  const release = (relay: PortRelay, flow: Flow, reason: OAuthCallbackCloseReason): void => {
    if (relay.flows.get(flow.id) !== flow) return
    clearTimeout(flow.timer)
    relay.flows.delete(flow.id)
    if (relay.flows.size !== 0 || relays.get(relay.port) !== relay) return
    relays.delete(relay.port)
    relay.handle.close(reason)
  }

  const dispatch = async (relay: PortRelay, request: OAuthCallbackRequest): Promise<OAuthCallbackPage | null> => {
    if (request.method !== "GET") return null
    const now = Date.now()
    if (request.path.startsWith(PROBE_PREFIX)) {
      const flow = relay.flows.get(request.path.slice(PROBE_PREFIX.length))
      return flow && !flow.exchanging && now < flow.expiresAt && request.query.toString() === ""
        ? { status: 200, html: claudeLoopbackProbeMarker(flow.id) }
        : null
    }
    if (request.path !== CALLBACK_PATH) return null
    const [state, duplicate] = request.query.getAll("state")
    if (!state || duplicate !== undefined) return null
    const flow = [...relay.flows.values()].find(candidate => candidate.state === state)
    if (!flow || flow.exchanging || now >= flow.expiresAt) return null

    flow.exchanging = true
    let reason: OAuthCallbackCloseReason = "failed"
    try {
      const page = await handleCallback(request.query)
      if (page.status >= 200 && page.status < 300) reason = "completed"
      return page
    } finally {
      release(relay, flow, Date.now() >= flow.expiresAt ? "expired" : reason)
    }
  }

  const prepared = async (relay: PortRelay, flow: Flow): Promise<boolean> => {
    await Promise.allSettled([flow.announced])
    return relay.flows.get(flow.id) === flow && !flow.exchanging && Date.now() < flow.expiresAt
  }

  return {
    async prepare({ flowId, state, redirectUri, expiresAt, publicBaseUrl }: PrepareFlow): Promise<boolean> {
      const base = normalizePublicUrl(publicBaseUrl)
      const port = loopbackPort(redirectUri)
      const now = Date.now()
      if (!base?.startsWith("https://") || port === undefined || !state || !flowId || /[^a-zA-Z0-9_-]/.test(flowId)
          || Number.isNaN(new Date(expiresAt).getTime()) || expiresAt <= now) return false

      for (const relay of relays.values()) {
        for (const flow of relay.flows.values()) {
          if (flow.expiresAt <= now) release(relay, flow, "expired")
        }
        const existing = relay.flows.get(flowId)
        if (existing) return relay.port === port && relay.publicBaseUrl === base && existing.state === state
          ? prepared(relay, existing)
          : false
        if ([...relay.flows.values()].some(flow => flow.state === state)) return false
      }

      let relay = relays.get(port)
      let announced: Promise<HookDelivery[]>
      if (relay) {
        if (relay.publicBaseUrl !== base) return false
        announced = relay.handle.extend(expiresAt)
      } else {
        const flows = new Map<string, Flow>()
        const opened = registry.open({
          provider: "claude",
          redirect: { host: "localhost", port, path: CALLBACK_PATH },
          expiresAt,
          localListener: false,
          publicBaseUrl: base,
          handle: async request => {
            const current = relays.get(port)
            return current?.flows === flows ? dispatch(current, request) : null
          },
        })
        relay = { port, publicBaseUrl: base, handle: opened.handle, flows }
        relays.set(port, relay)
        announced = opened.announced
      }

      const held = relay
      const flow: Flow = { id: flowId, state, expiresAt, announced, exchanging: false }
      held.flows.set(flowId, flow)
      const expire = () => {
        const remaining = expiresAt - Date.now()
        if (remaining <= 0) release(held, flow, "expired")
        else flow.timer = setTimeout(expire, Math.min(remaining, MAX_TIMER_DELAY_MS)).unref()
      }
      expire()
      return prepared(held, flow)
    },

    close(flowId: string, reason: OAuthCallbackCloseReason): void {
      for (const relay of relays.values()) {
        const flow = relay.flows.get(flowId)
        if (flow) return release(relay, flow, reason)
      }
    },

    closeAll(reason: OAuthCallbackCloseReason): void {
      for (const relay of relays.values()) {
        for (const flow of relay.flows.values()) release(relay, flow, reason)
      }
    },
  }
}
