import { z } from "zod"
import { classifyConnectionFailure } from "./upstreamReachability"

const authStatusPayload = z.looseObject({ loggedIn: z.boolean() })

export type CompletedAuthStatusProcess = {
  readonly status: number
  readonly stdout: string
  readonly stderr: string
}

export type ClaudeAuthProbe =
  | {
      readonly kind: "verified"
      readonly status: { readonly loggedIn: boolean; readonly email?: string; readonly subscriptionType?: string }
      readonly payload: z.infer<typeof authStatusPayload>
      readonly exitedWithLogout: boolean
    }
  | { readonly kind: "provider_unreachable" | "unverifiable"; readonly reason: string }

export function readClaudeAuthStatus({ status: exitCode, stdout, stderr }: CompletedAuthStatusProcess): ClaudeAuthProbe {
  const connectionFailure = classifyConnectionFailure(stderr) ?? classifyConnectionFailure(stdout)
  if (connectionFailure) return { kind: "provider_unreachable", reason: `provider connection failure (${connectionFailure})` }

  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    return { kind: "unverifiable", reason: exitCode === 0
      ? "`claude auth status` answered with output that is not JSON"
      : `\`claude auth status\` exited with code ${exitCode}` }
  }
  const answer = authStatusPayload.safeParse(parsed)
  const exitedWithLogout = exitCode === 1 && answer.success && !answer.data.loggedIn
  if (exitCode !== 0 && !exitedWithLogout) {
    const reported = answer.success ? ` reporting loggedIn: ${answer.data.loggedIn}` : ""
    return { kind: "unverifiable", reason: `\`claude auth status\` exited with code ${exitCode}${reported}` }
  }
  if (!answer.success) return { kind: "unverifiable", reason: "`claude auth status` did not report a boolean loggedIn" }
  const { loggedIn, email, subscriptionType } = answer.data
  return {
    kind: "verified", exitedWithLogout, payload: answer.data,
    status: {
      loggedIn,
      ...(typeof email === "string" ? { email } : {}),
      ...(typeof subscriptionType === "string" ? { subscriptionType } : {}),
    },
  }
}
