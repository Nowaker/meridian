import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { env, envBool } from "../env"
import { claudeLog } from "../logger"
import { getSetting } from "../settings"
import type { CredentialStore } from "./tokenRefresh"

type UnavailableReason = "credential" | "storage" | "platform" | "process-gate"

export class ManagedClaudeSdkUnavailable extends Error {
  constructor(readonly reason: UnavailableReason) {
    super("Managed Claude SDK access is temporarily unavailable; retry shortly.")
    this.name = "ManagedClaudeSdkUnavailable"
    claudeLog("sdk.access_only_unavailable", { reason })
  }
}

export function managedClaudeSdkAccessOnly(): boolean {
  return env("CLAUDE_SDK_ACCESS_ONLY") === undefined
    ? getSetting("claudeSdkAccessOnly") === true
    : envBool("CLAUDE_SDK_ACCESS_ONLY")
}

export async function prepareManagedClaudeSdkAccess(store: CredentialStore | undefined) {
  if (process.platform !== "linux" && process.platform !== "darwin") throw new ManagedClaudeSdkUnavailable("platform")
  if (!store) throw new ManagedClaudeSdkUnavailable("credential")
  const credentials = await (store.readAuthoritative?.() ?? store.read()).catch(() => null)
  const oauth = credentials?.claudeAiOauth
  if (!oauth) throw new ManagedClaudeSdkUnavailable("credential")
  const { accessToken } = oauth
  if (typeof accessToken !== "string" || !accessToken || accessToken.length > 4096 || /\s|\0/.test(accessToken)
    || typeof oauth.expiresAt !== "number" || !Number.isFinite(oauth.expiresAt) || oauth.expiresAt <= Date.now()) {
    throw new ManagedClaudeSdkUnavailable("credential")
  }

  const root = await mkdtemp(join(tmpdir(), "meridian-claude-auth-")).catch(() => {
    throw new ManagedClaudeSdkUnavailable("storage")
  })
  return {
    accessToken,
    childEnv(original: Record<string, string | undefined>): Record<string, string | undefined> {
      const child = { ...original }
      for (const key of [
        "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_UNIX_SOCKET",
        "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
        "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR", "CLAUDE_CODE_REMOTE_SESSION_ID",
      ]) delete child[key]
      const customHeaders = child.ANTHROPIC_CUSTOM_HEADERS
      if (customHeaders) {
        child.ANTHROPIC_CUSTOM_HEADERS = customHeaders.split(/\r?\n/)
          .filter(line => !/^\s*(?:authorization|x-api-key)\s*:/i.test(line)).join("\n")
      }
      return {
        ...child,
        CLAUDE_SECURESTORAGE_CONFIG_DIR: root,
        CLAUDE_CODE_OAUTH_SCOPES: oauth.scopes?.join(" "),
        CLAUDE_CODE_SUBSCRIPTION_TYPE: oauth.subscriptionType,
        CLAUDE_CODE_RATE_LIMIT_TIER: oauth.rateLimitTier,
      }
    },
    async close(): Promise<void> {
      await rm(root, { recursive: true, force: true }).catch(() => claudeLog("sdk.access_only_cleanup_failed"))
    },
  }
}
