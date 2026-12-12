import { spawn } from "node:child_process"
import { isAbsolute } from "node:path"
import { claudeLog, withClaudeLogContext } from "../logger"

const NOTICE_TIMEOUT_MS = 2_000

let pendingHelper: string | undefined
let dispatching = false

function finishNotice(reason?: "spawn_failed" | "exit_failed" | "timeout"): void {
  if (reason) withClaudeLogContext({}, () => claudeLog("token_refresh.renewal_notice_failed", { reason }))
  dispatchNotice()
}

function dispatchNotice(): void {
  const helper = pendingHelper
  pendingHelper = undefined
  if (!helper) {
    dispatching = false
    return
  }

  const signal = AbortSignal.timeout(NOTICE_TIMEOUT_MS)
  try {
    const child = spawn(helper, ["renewed"], {
      shell: false, stdio: "ignore", signal, killSignal: "SIGKILL",
    })
    let failed = false
    child.on("error", () => { failed = true })
    child.once("close", code => {
      if (!failed && code === 0) return finishNotice()
      if (signal.aborted) return finishNotice("timeout")
      finishNotice(child.pid === undefined ? "spawn_failed" : "exit_failed")
    })
  } catch (error) {
    if (!(error instanceof Error)) throw error
    finishNotice("spawn_failed")
  }
}

export function notifyClaudeRenewal(): void {
  const helper = process.env.MERIDIAN_CLAUDE_ACCESS_REFRESH_HELPER
  if (!helper || !isAbsolute(helper) || helper.includes("\0")) return
  pendingHelper = helper
  if (dispatching) return
  dispatching = true
  setImmediate(dispatchNotice)
}
