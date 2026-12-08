import { readFileSync } from "node:fs"
import { hostname } from "node:os"
import { z } from "zod"
import { configPath } from "../configDir"
import { chatGptSeatLabel, type ChatGptOwner } from "./chatgpt/profiles"

const text = z.string().min(1).max(512)
const aliases = z.array(text).max(256).optional()
const claudeFacts = z.object({
  email: text.optional(),
  organizationName: text.optional(),
  accountUuid: text.optional(),
  organizationUuid: text.optional(),
  subscriptionType: text.optional(),
  rateLimitTier: text.optional(),
  planLabel: text.optional(),
})
const claudeEntry = claudeFacts.extend({
  id: text,
  aliases,
  type: z.enum(["claude-max", "api", "oauth-token"]),
})
const chatGptEntry = z.object({
  name: text,
  aliases,
  accountUserId: text,
  accountId: text.optional(),
  email: text.optional(),
  planLabel: text.optional(),
})
const catalogStore = z.object({
  version: z.literal(1),
  claude: z.array(claudeEntry),
  chatgpt: z.array(chatGptEntry),
})
export const profileCatalogSchema = catalogStore.extend({ generatedAt: z.iso.datetime(), hostname: text })

export type ClaudeCatalogFacts = Readonly<z.infer<typeof claudeFacts>>
export type ClaudeCatalogEntry = Readonly<z.infer<typeof claudeEntry>>
export type ChatGptCatalogEntry = Readonly<z.infer<typeof chatGptEntry>>
export type ProfileCatalog = Readonly<z.infer<typeof profileCatalogSchema>>

type CatalogStore = z.infer<typeof catalogStore>
const emptyCatalog: CatalogStore = { version: 1, claude: [], chatgpt: [] }
export const profileCatalogPath = () => configPath("profile-catalog.json")

export function readProfileCatalog(file = profileCatalogPath()): CatalogStore {
  try {
    return catalogStore.parse(JSON.parse(readFileSync(file, "utf8")))
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return emptyCatalog
    throw error
  }
}

export function cachedProfileCatalog(): CatalogStore {
  try {
    return readProfileCatalog()
  } catch (error) {
    if (error instanceof Error) return emptyCatalog
    throw error
  }
}

type LocalClaudeFacts = { readonly [K in keyof ClaudeCatalogFacts]?: string | null }

export function displayClaudeFacts(local: LocalClaudeFacts, cached: ClaudeCatalogFacts | undefined) {
  const fallback = (local.accountUuid && cached?.accountUuid && local.accountUuid !== cached.accountUuid)
    || (local.organizationUuid && cached?.organizationUuid && local.organizationUuid !== cached.organizationUuid)
    || (local.email && cached?.email && local.email.toLowerCase() !== cached.email.toLowerCase())
    ? undefined : cached
  return {
    email: local.email || fallback?.email || null,
    organizationName: local.organizationName || fallback?.organizationName || null,
    accountUuid: local.accountUuid || fallback?.accountUuid || null,
    organizationUuid: local.organizationUuid || fallback?.organizationUuid || null,
    subscriptionType: local.subscriptionType || fallback?.subscriptionType || null,
    rateLimitTier: local.rateLimitTier || fallback?.rateLimitTier || null,
    planLabel: local.planLabel || fallback?.planLabel || null,
  }
}

export function buildProfileCatalog(entries: Pick<CatalogStore, "claude" | "chatgpt">): ProfileCatalog {
  return profileCatalogSchema.parse({
    version: 1,
    generatedAt: new Date().toISOString(),
    hostname: hostname(),
    claude: [...entries.claude].sort((a, b) => a.id.localeCompare(b.id)),
    chatgpt: [...entries.chatgpt].sort((a, b) => a.name.localeCompare(b.name)),
  })
}

export function listChatGptPlaceholders(catalog: readonly ChatGptCatalogEntry[], live: readonly { readonly id: string; readonly seat: string; readonly aliases?: readonly string[] }[], options: { readonly reserved: ReadonlySet<string>; readonly owner?: ChatGptOwner }) {
  const liveSeats = new Set(live.map(seat => seat.seat))
  const taken = new Set([...options.reserved, ...live.flatMap(seat => [seat.id, ...(seat.aliases ?? [])])])
  return catalog.filter(seat => !liveSeats.has(seat.accountUserId) && !taken.has(seat.name)).map(seat => ({
    id: seat.name,
    type: "chatgpt" as const,
    provider: "chatgpt" as const,
    catalogPlaceholder: true as const,
    credentialSource: null,
    seat: seat.accountUserId,
    label: chatGptSeatLabel(seat.accountUserId, seat.email ?? null),
    aliases: seat.aliases?.filter(alias => !taken.has(alias)),
    email: seat.email ?? null,
    planLabel: seat.planLabel ?? null,
    isActive: false,
    loginState: "needs_login" as const,
    loggedIn: false,
    tokenState: "no_token" as const,
    authProvenance: "never" as const,
    owner: options.owner,
  }))
}
