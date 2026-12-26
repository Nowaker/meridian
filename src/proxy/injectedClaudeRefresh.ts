import { spawn } from "node:child_process"
import { isAbsolute } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { claudeLog } from "../logger"
import type { ClaudeAccess, Injected, InjectedAccessTokens } from "./injectedAccessTokens"

const DEMAND_TIMEOUT_MS = 5_000
const RECEIPT_POLL_MS = 100
const EXPLICIT_AUTH_REFUSAL = /^\s*(?:(?:error|claude code returned an error result):\s*)*(?:api error:\s*401(?=\s|[:{]|$)|(?:http\s+)?401\s+(?:unauthorized|authentication_error)\b)/i

export function isExplicitClaudeAccessRefusal(message: string): boolean {
  return EXPLICIT_AUTH_REFUSAL.test(message)
}

export class InjectedClaudeAccessRefused extends Error {
  /** `said` is what Claude Code reported, kept off the wording clients read. */
  constructor(readonly said?: string) {
    super("HTTP 401 Unauthorized: injected Claude access was refused")
    this.name = "InjectedClaudeAccessRefused"
  }
}

type Access = Injected<ClaudeAccess>
type Receipt = { readonly replacement: Access } | { readonly reason: "no_usable_replacement" | "same_bearer" | "unexpected_source" }
type RefreshOutcome = Receipt | { readonly reason: "not_configured" | "invalid_helper_path" | "missing_source" | "helper_failed" | "helper_timeout" | "cancelled" }
type SharedDemand = {
  readonly path: string
  readonly reuseUntil: number
  readonly controller: AbortController
  readonly acknowledgement: Promise<boolean>
  waiters: number
}

function runDemand(path: string, signal: AbortSignal): Promise<boolean> {
  return new Promise(resolve => {
    try {
      const child = spawn(path, ["demand"], { shell: false, stdio: "ignore", signal, killSignal: "SIGKILL" })
      let failed = false
      child.once("error", () => { failed = true })
      child.once("close", code => resolve(!failed && code === 0))
    } catch (error) {
      if (!(error instanceof Error)) throw error
      resolve(false)
    }
  })
}

export class InjectedClaudeRefresh {
  private demand: SharedDemand | undefined

  constructor(private readonly store: InjectedAccessTokens) {}

  private readReplacement(rejected: Access): Receipt {
    const { injection } = this.store.claude(rejected.id)
    if (!injection || injection.generation === rejected.generation) return { reason: "no_usable_replacement" }
    if (injection.source !== rejected.source) return { reason: "unexpected_source" }
    if (injection.accessToken === rejected.accessToken) return { reason: "same_bearer" }
    return { replacement: injection }
  }

  private async acknowledge(path: string, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return false
    const now = performance.now()
    let demand = this.demand
    if (!demand || demand.path !== path || demand.reuseUntil <= now) {
      const controller = new AbortController()
      demand = { path, reuseUntil: now + DEMAND_TIMEOUT_MS, controller, waiters: 0,
        acknowledgement: runDemand(path, AbortSignal.any([controller.signal, AbortSignal.timeout(DEMAND_TIMEOUT_MS)])) }
      this.demand = demand
    }

    demand.waiters++
    const { promise, resolve } = Promise.withResolvers<boolean>()
    const cancel = () => resolve(false)
    signal.addEventListener("abort", cancel, { once: true })
    try {
      return await Promise.race([demand.acknowledgement, promise])
    } finally {
      signal.removeEventListener("abort", cancel)
      if (--demand.waiters === 0 && signal.aborted) demand.controller.abort()
    }
  }

  async replacement(rejected: Access, requestSignal: AbortSignal): Promise<RefreshOutcome> {
    const path = process.env.MERIDIAN_CLAUDE_ACCESS_REFRESH_HELPER
    if (!path) return { reason: "not_configured" }
    if (!isAbsolute(path) || path.includes("\0")) return { reason: "invalid_helper_path" }
    if (!rejected.source) return { reason: "missing_source" }
    if (requestSignal.aborted) return { reason: "cancelled" }

    const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(DEMAND_TIMEOUT_MS)])
    const proactive = this.readReplacement(rejected)
    if ("replacement" in proactive) return proactive

    const acknowledged = await this.acknowledge(path, signal)
    if (requestSignal.aborted) return { reason: "cancelled" }
    if (signal.aborted) return { reason: "helper_timeout" }
    let receipt = this.readReplacement(rejected)
    if ("replacement" in receipt) return receipt
    if (!acknowledged) return { reason: "helper_failed" }

    claudeLog("injected_access.awaiting_push")
    while (!signal.aborted) {
      try {
        await delay(RECEIPT_POLL_MS, undefined, { signal })
      } catch (error) {
        if (!signal.aborted) throw error
      }
      if (signal.aborted) break
      receipt = this.readReplacement(rejected)
      if ("replacement" in receipt) return receipt
    }
    return requestSignal.aborted ? { reason: "cancelled" } : receipt
  }
}
