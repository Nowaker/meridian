import { randomUUID } from "node:crypto"
import { lstatSync, readFileSync } from "node:fs"
import { z } from "zod"
import { configPath } from "../configDir"
import { isCredentialsReadOnly } from "./credentialsMode"
import { publishFileSnapshot, withFileLock } from "./lockedFile"
import type { CredentialStore } from "./tokenRefresh"

export const MAX_TOKEN_PUSH_BYTES = 1024 * 1024
/** A pusher sends its set when it changes and at least every half hour (api-contract.md); past that and a missed round, nobody is pushing. */
const PUSH_SILENCE_MS = 40 * 60_000
const label = z.string().min(1).max(512).refine(value => !/[\x00-\x1f\x7f]/.test(value))
const access = {
  accessToken: z.string().min(1).max(8192),
  expiresAt: z.number().int().positive().max(8.64e15),
}
const printableToken = (value: string) => !/[^\x21-\x7e]/.test(value)
const claudeToken = z.strictObject({ id: label, ...access, accessToken: access.accessToken.max(4096).refine(printableToken) })
const chatGptToken = z.strictObject({ name: label, accountUserId: label, accountId: label, email: label.nullable(), ...access, accessToken: access.accessToken.refine(printableToken),
  /** Nothing renews the login this access comes from: without a sign-in at its own machine it ends then. */
  signInBy: access.expiresAt.optional() })
export const accessTokenPush = z.strictObject({
  version: z.literal(1),
  generatedAt: z.iso.datetime(),
  source: label.optional(),
  claude: z.array(claudeToken).max(256),
  chatgpt: z.array(chatGptToken).max(256),
})
const diskSchema = accessTokenPush.extend({ generation: z.uuid(), refused: z.array(z.string()).max(512).optional() })

export type ClaudeAccess = Readonly<z.infer<typeof claudeToken>>
export type ChatGptAccess = Readonly<z.infer<typeof chatGptToken>>
export type AccessTokenPush = z.infer<typeof accessTokenPush>
export type CredentialSource = "own" | "injected" | null
export type Injected<T> = T & { readonly generation: string; readonly source: string | undefined }

export function ownClaudeAccess(id: string, value: { readonly accessToken?: unknown; readonly expiresAt?: unknown } | undefined, now: number): ClaudeAccess | undefined {
  const parsed = claudeToken.safeParse({ id, accessToken: value?.accessToken, expiresAt: value?.expiresAt })
  return parsed.success && parsed.data.expiresAt > now ? parsed.data : undefined
}

export function ownChatGptAccess(value: ChatGptAccess, now: number): ChatGptAccess | undefined {
  const parsed = chatGptToken.safeParse(value)
  return parsed.success && parsed.data.expiresAt > now ? parsed.data : undefined
}

/** A pushed bearer as the reads that take a credential store see it: nothing to renew, nothing to write. */
export function pushedClaudeStore(access: ClaudeAccess): CredentialStore {
  return {
    read: async () => ({ claudeAiOauth: { accessToken: access.accessToken, refreshToken: "", expiresAt: access.expiresAt } }),
    write: async () => false,
  }
}

type DiskSnapshot = z.infer<typeof diskSchema>
type ClaudeInjection =
  | { readonly state: "missing" | "expired" | "refused"; readonly injection?: undefined }
  | { readonly state: "usable"; readonly injection: Injected<ClaudeAccess> }

export class InjectedAccessTokens {
  private readonly file = configPath("injected-tokens.json")
  private cached: { readonly key: string; readonly snapshot: DiskSnapshot } | undefined
  private generation = ""
  private readonly refused = new Set<string>()

  private snapshot(): DiskSnapshot | undefined {
    try {
      const stat = lstatSync(this.file)
      if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.size > MAX_TOKEN_PUSH_BYTES * 2) return undefined
      const key = `${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.size}`
      if (this.cached?.key === key) return this.cached.snapshot
      const snapshot = diskSchema.parse(JSON.parse(readFileSync(this.file, "utf8")))
      this.cached = { key, snapshot }
      return snapshot
    } catch (error) {
      if (error instanceof Error) return undefined
      throw error
    }
  }

  private current(): DiskSnapshot | undefined {
    const snapshot = this.snapshot()
    if (snapshot && snapshot.generation !== this.generation) {
      this.generation = snapshot.generation
      this.refused.clear()
    }
    for (const key of snapshot?.refused ?? []) this.refused.add(key)
    return snapshot
  }

  claude(id: string): ClaudeInjection {
    const snapshot = this.current()
    const entry = snapshot?.claude.find(token => token.id === id)
    if (!snapshot || !entry) return { state: "missing" }
    if (entry.expiresAt <= Date.now()) return { state: "expired" }
    if (this.refused.has(`claude:${id}`)) return { state: "refused" }
    return { state: "usable", injection: { ...entry, generation: snapshot.generation, source: snapshot.source } }
  }

  chatgpt(): Injected<ChatGptAccess>[] {
    const snapshot = this.current()
    if (!snapshot) return []
    const at = Date.now()
    return snapshot.chatgpt.filter(entry => entry.expiresAt > at && !this.refused.has(`chatgpt:${entry.accountUserId}`))
      .map(entry => ({ ...entry, generation: snapshot.generation, source: snapshot.source }))
  }

  /** The pushed seats whose access has run out or was refused, so that nothing serves or reads them until the next push. */
  chatgptLapsed(): string[] {
    const usable = new Set(this.chatgpt().map(entry => entry.accountUserId))
    return (this.current()?.chatgpt ?? []).map(entry => entry.accountUserId).filter(seat => !usable.has(seat))
  }

  /** Whether this instance serves on another Meridian's logins: it holds pushed access that has not lapsed. */
  holdsLiveAccess(): boolean {
    const snapshot = this.current()
    const at = Date.now()
    return snapshot !== undefined && [...snapshot.claude, ...snapshot.chatgpt].some(entry => entry.expiresAt > at)
  }

  /** Whether the machine these accesses come from is still pushing, so that a newer one is to be expected. */
  expectsPush(): boolean {
    const snapshot = this.current()
    return snapshot !== undefined && Date.now() - Date.parse(snapshot.generatedAt) < PUSH_SILENCE_MS
  }

  hasChatGptInventory(): boolean {
    return (this.current()?.chatgpt.length ?? 0) > 0
  }

  async refuse(provider: "claude" | "chatgpt", id: string, generation: string): Promise<void> {
    if (this.current()?.generation !== generation) return
    const key = `${provider}:${id}`
    this.refused.add(key)
    if (!isCredentialsReadOnly()) {
      await withFileLock(this.file, "Injected access token store is busy", () => {
        const snapshot = this.snapshot()
        if (snapshot?.generation !== generation || snapshot.refused?.includes(key)) return
        publishFileSnapshot(this.file, JSON.stringify({ ...snapshot, refused: [...(snapshot.refused ?? []), key] }) + "\n")
      }).catch(error => {
        if (!(error instanceof Error)) throw error
        console.warn("[meridian] Could not persist an injected access refusal; this process will still refuse it.")
      })
    }
  }

  async replace(push: AccessTokenPush): Promise<void> {
    await withFileLock(this.file, "Injected access token store is busy", () => {
      publishFileSnapshot(this.file, JSON.stringify({ ...push, generation: randomUUID() }) + "\n")
    })
  }
}

export async function readAccessTokenPush(request: Request): Promise<
  { readonly ok: true; readonly value: AccessTokenPush } | { readonly ok: false; readonly oversized: boolean }
> {
  const size = request.headers.get("content-length")
  if (size !== null && Number(size) > MAX_TOKEN_PUSH_BYTES) return { ok: false, oversized: true }
  if (!request.body) return { ok: false, oversized: false }
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > MAX_TOKEN_PUSH_BYTES) {
        void reader.cancel().catch(() => undefined)
        return { ok: false, oversized: true }
      }
      chunks.push(value)
    }
    const parsed = accessTokenPush.safeParse(JSON.parse(Buffer.concat(chunks, length).toString("utf8")))
    return parsed.success ? { ok: true, value: parsed.data } : { ok: false, oversized: false }
  } catch (error) {
    if (error instanceof Error) return { ok: false, oversized: false }
    throw error
  } finally {
    reader.releaseLock()
  }
}
