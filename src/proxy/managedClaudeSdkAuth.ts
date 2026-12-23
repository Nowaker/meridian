import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { env, envBool } from "../env"
import { claudeLog } from "../logger"
import { getSetting } from "../settings"
import { heldClaudeRenewal, saveClaudeRenewal } from "./claudeRenewalCustody"
import type { CredentialStore } from "./tokenRefresh"
import type { ClaudeAccess } from "./injectedAccessTokens"

type UnavailableReason = "credential" | "storage" | "platform" | "process-gate" | "unsaved-renewal"

export class ManagedClaudeSdkUnavailable extends Error {
  /** `loginDead`: the store and the login history prove the login signed out, so waiting for its token is pointless. */
  constructor(readonly reason: UnavailableReason, readonly loginDead = false) {
    super(reason === "unsaved-renewal"
      ? "This account's renewed login is not in its credential store yet; retry shortly."
      : "Managed Claude SDK access is temporarily unavailable; retry shortly.")
    this.name = "ManagedClaudeSdkUnavailable"
    claudeLog("sdk.access_only_unavailable", { reason })
  }
}

export function managedClaudeSdkAccessOnly(): boolean {
  return env("CLAUDE_SDK_ACCESS_ONLY") === undefined
    ? getSetting("claudeSdkAccessOnly") === true
    : envBool("CLAUDE_SDK_ACCESS_ONLY")
}

const RENEWAL_BUFFER_MS = 5 * 60_000

async function currentAccess(store: CredentialStore) {
  const cached = await store.read().catch(() => null)
  const oauth = cached?.claudeAiOauth
  if (oauth && typeof oauth.expiresAt === "number" && oauth.expiresAt - Date.now() > RENEWAL_BUFFER_MS) return oauth
  if (!store.readAuthoritative) return oauth
  return (await store.readAuthoritative().catch(() => null))?.claudeAiOauth
}

export interface ClaudeSdkAccessOptions {
  /** Only for a child whose tools run on the client: its Bash tool inherits PATH. */
  readonly keychainStub?: boolean
}

export async function prepareManagedClaudeSdkAccess(store: CredentialStore | undefined, options: ClaudeSdkAccessOptions = {}) {
  if (!store) throw new ManagedClaudeSdkUnavailable("credential")
  const oauth = await currentAccess(store)
  if (!oauth) throw new ManagedClaudeSdkUnavailable("credential")
  return prepareClaudeAccess(oauth, options)
}

/**
 * For a Claude child that reads the store itself (access-only off). While the
 * store still has a login a renewal has retired, the child would send its
 * refresh token, be refused and clear the store, which costs the renewed one.
 */
export async function requireSavedClaudeLogin(store: CredentialStore): Promise<void> {
  const renewal = heldClaudeRenewal(store)
  if (renewal && (await saveClaudeRenewal(renewal)).outcome === "unsaved") throw new ManagedClaudeSdkUnavailable("unsaved-renewal")
}

export function prepareInjectedClaudeSdkAccess(access: ClaudeAccess, options: ClaudeSdkAccessOptions = {}) {
  return prepareClaudeAccess(access, options)
}

/**
 * Claude Code on macOS runs `security`, found through PATH, to read its OAuth
 * and API-key Keychain items at every start. A child given its token here has
 * an empty secure-storage root, so both reads always miss. This `security`
 * names an interpreter that does not exist: the kernel refuses the exec, no
 * process runs, and the CLI carries on as after any missed read.
 */
async function writeKeychainStub(root: string): Promise<string | undefined> {
  if (process.platform !== "darwin" || env("CLAUDE_SDK_KEYCHAIN_STUB") === "0") return undefined
  const directory = join(root, "bin")
  try {
    await mkdir(directory, { mode: 0o700 })
    await writeFile(join(directory, "security"), "#!/nonexistent/meridian-keychain-stub\n", { mode: 0o700 })
    return directory
  } catch {
    claudeLog("sdk.keychain_stub_unavailable")
    return undefined
  }
}

async function prepareClaudeAccess(oauth: { readonly accessToken: string; readonly expiresAt: number;
  readonly scopes?: string[]; readonly subscriptionType?: string; readonly rateLimitTier?: string }, options: ClaudeSdkAccessOptions) {
  if (process.platform !== "linux" && process.platform !== "darwin") throw new ManagedClaudeSdkUnavailable("platform")
  const { accessToken } = oauth
  if (typeof accessToken !== "string" || !accessToken || accessToken.length > 4096 || /\s|\0/.test(accessToken)
    || typeof oauth.expiresAt !== "number" || !Number.isFinite(oauth.expiresAt) || oauth.expiresAt <= Date.now()) {
    throw new ManagedClaudeSdkUnavailable("credential")
  }

  const root = await mkdtemp(join(tmpdir(), "meridian-claude-auth-")).catch(() => {
    throw new ManagedClaudeSdkUnavailable("storage")
  })
  const keychainStub = options.keychainStub ? await writeKeychainStub(root) : undefined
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
      if (keychainStub) {
        child.PATH = [keychainStub, child.PATH ?? process.env.PATH].filter(Boolean).join(delimiter)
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
