type BrowserFlow = "renew" | "add"
type CompletionVia = "redirect" | "relay" | "paste" | "delegated"
type SignInMode = "redirect" | "hosted" | "delegated"
type TerminalOutcome = { readonly ok: true } | { readonly ok: false; readonly code: string }
type Log = (line: string) => void

export function logClaudeSignInStart(log: Log, flow: BrowserFlow | "cli", profile: string, mode: SignInMode, decision: string): void {
  log(`[PROXY] Claude sign-in started flow=${flow} profile=${JSON.stringify(profile)} mode=${mode} loopback=${decision}`)
}

export function logClaudeSignInEnd(log: Log, flow: BrowserFlow | "cli", profile: string, via: CompletionVia, result: TerminalOutcome): void {
  const outcome = result.ok ? "outcome=completed" : `outcome=failed reason=${result.code}`
  log(`[PROXY] Claude sign-in ended flow=${flow} profile=${JSON.stringify(profile)} via=${via} ${outcome}`)
}

interface Start {
  readonly id: string
  readonly state: string
  readonly flow: BrowserFlow
  readonly profile: string
  readonly mode: "redirect" | "hosted"
  readonly decision: string
  readonly expiresAt: number
}

interface Active {
  readonly start: Start
  readonly timer: ReturnType<typeof setTimeout>
}

export function createClaudeSignInLog(log: Log) {
  const byId = new Map<string, Active>()
  const byState = new Map<string, Active>()

  function finish(active: Active, via: CompletionVia, result: TerminalOutcome): void {
    const { start, timer } = active
    clearTimeout(timer)
    byId.delete(start.id)
    byState.delete(start.state)
    logClaudeSignInEnd(log, start.flow, start.profile, via, result)
  }

  return {
    start(start: Start): void {
      if (byId.has(start.id)) return
      const timer = setTimeout(() => {
        const active = byId.get(start.id)
        if (active) finish(active, start.mode === "hosted" ? "paste" : "redirect", { ok: false, code: "expired" })
      }, Math.max(0, start.expiresAt - Date.now()))
      timer.unref?.()
      const active = { start, timer }
      byId.set(start.id, active)
      byState.set(start.state, active)
      logClaudeSignInStart(log, start.flow, start.profile, start.mode, start.decision)
    },
    callbackId(state: string | null): string | undefined {
      return state ? byState.get(state)?.start.id : undefined
    },
    exchanging(id: string | undefined): void {
      const active = id ? byId.get(id) : undefined
      if (active) clearTimeout(active.timer)
    },
    complete(id: string | undefined, via: CompletionVia, result: TerminalOutcome): void {
      const active = id ? byId.get(id) : undefined
      if (active) finish(active, via, result)
    },
    close(): void {
      for (const active of byId.values()) {
        finish(active, active.start.mode === "hosted" ? "paste" : "redirect", { ok: false, code: "shutdown" })
      }
    },
  }
}
