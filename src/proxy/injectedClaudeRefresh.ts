import { spawn } from "node:child_process"
import { isAbsolute } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { claudeLog } from "../logger"
import type { ClaudeAccess, Injected, InjectedAccessTokens } from "./injectedAccessTokens"
import { settledWithin } from "./pushedUsageReads"

const DEMAND_TIMEOUT_MS = 5_000
/** How long an account's turns wait for the push that replaces its refused access, the demand for it included. */
const PUSH_WAIT_MS = 15_000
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
type Wait = { readonly accessToken: string; readonly outcome: Promise<RefreshOutcome>; over: boolean }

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

/**
 * What follows when Anthropic refuses a pushed access. The login's owner has
 * usually just renewed it, which soon ends the old access, and the new one is
 * on its way: the account's turns wait for that one instead of moving their
 * conversations to other accounts (profiles-routing.spec.md, "Injected serving
 * access").
 */
export class InjectedClaudeRefresh {
  /** Per account, the wait its last refused access began. */
  private readonly waits = new Map<string, Wait>()

  constructor(private readonly store: InjectedAccessTokens) {}

  private readReplacement(rejected: Access): Receipt {
    const { injection } = this.store.claude(rejected.id)
    if (!injection || injection.generation === rejected.generation) return { reason: "no_usable_replacement" }
    if (injection.source !== rejected.source) return { reason: "unexpected_source" }
    if (injection.accessToken === rejected.accessToken) return { reason: "same_bearer" }
    return { replacement: injection }
  }

  /**
   * Asks for the access that replaces a refused one. Called in the same step
   * that refuses it, so that no turn sees the account closed in between, and
   * the asking starts once that refusal is `recorded`. One access is asked for
   * and waited for once, however many turns it is refused to.
   */
  expect(rejected: Access, recorded?: Promise<void>): Promise<RefreshOutcome> {
    const receipt = this.readReplacement(rejected)
    if ("replacement" in receipt) return Promise.resolve(receipt)
    const known = this.waits.get(rejected.id)
    if (known?.accessToken === rejected.accessToken) return known.outcome
    const wait: Wait = { accessToken: rejected.accessToken, over: false,
      outcome: this.receive(rejected, recorded).finally(() => { wait.over = true }) }
    this.waits.set(rejected.id, wait)
    return wait.outcome
  }

  /** Whether an access that replaces the account's refused one may still arrive. */
  awaiting(id: string): boolean {
    return this.waits.get(id)?.over === false
  }

  /** Resolves once the account's wait is over, at once when there is none. */
  async settled(id: string, signal: AbortSignal): Promise<void> {
    const wait = this.waits.get(id)
    if (!wait || wait.over) return
    claudeLog("injected_access.turn_waiting", { profile: id })
    await settledWithin(wait.outcome, PUSH_WAIT_MS, signal)
  }

  async replacement(rejected: Access, requestSignal: AbortSignal): Promise<RefreshOutcome> {
    const outcome = this.expect(rejected)
    await settledWithin(outcome, PUSH_WAIT_MS, requestSignal)
    return requestSignal.aborted ? { reason: "cancelled" } : outcome
  }

  private async receive(rejected: Access, recorded?: Promise<void>): Promise<RefreshOutcome> {
    await recorded
    const path = process.env.MERIDIAN_CLAUDE_ACCESS_REFRESH_HELPER
    if (!path) return { reason: "not_configured" }
    if (!isAbsolute(path) || path.includes("\0")) return { reason: "invalid_helper_path" }
    if (!rejected.source) return { reason: "missing_source" }

    const until = performance.now() + PUSH_WAIT_MS
    const demandSignal = AbortSignal.timeout(DEMAND_TIMEOUT_MS)
    let acknowledged: boolean | undefined
    void runDemand(path, demandSignal).then(answer => {
      acknowledged = answer
      if (answer) claudeLog("injected_access.awaiting_push")
    })
    for (;;) {
      await delay(RECEIPT_POLL_MS)
      const refused = acknowledged === false
      const receipt = this.readReplacement(rejected)
      if ("replacement" in receipt) return receipt
      if (refused) return { reason: demandSignal.aborted ? "helper_timeout" : "helper_failed" }
      if (performance.now() >= until) return receipt
    }
  }
}
