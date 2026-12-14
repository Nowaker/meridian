import { realpathSync, statSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { configPath } from "../configDir"
import { withClaudeCredentialPublication } from "./claudeCredentialPublication"
import { claudeLog } from "../logger"
import { isCredentialsReadOnly } from "./credentialsMode"
import { fetchOAuthProfile } from "./oauthPlan"
import { extractAccountIdentity, organizationNames, organizationRecordMatchesCredential, rememberOrganization, type OrganizationRecord } from "./organizationName"
import { persistLoginCredentials, type redeemAuthorizationCode } from "./profileCli"
import { readProfileConfigForUpdate, withProfileConfigLock } from "./profileConfigStore"
import { discoversDiskProfiles, type ProfileConfig } from "./profiles"
import { createPlatformCredentialStore, type CredentialStore, type CredentialsFile } from "./tokenRefresh"

const renewalRefusals = {
  renewal_identity_mismatch: "That Claude account does not match a local profile. No credentials were changed. Try again with the right account, or use Add to sign in to a new profile.",
  renewal_identity_unverified: "Could not verify the Claude account and organization for this renewal. No credentials were changed. Try again, or use Add to sign in to a new profile.",
  renewal_identity_ambiguous: "More than one local profile matches that Claude account. No credentials were changed. Start renewal from the profile you want to renew.",
  renewal_shared_store: "A profile involved in this renewal shares its credential store. No credentials were changed. Use a profile with its own credential store.",
  renewal_target_changed: "Could not confirm the profile and its credentials are unchanged. No credentials were changed by this renewal. Start again from Profiles.",
} as const

export type RenewalErrorCode = keyof typeof renewalRefusals

export function renewalRefusal(code: RenewalErrorCode) {
  return { ok: false as const, code, status: 409, message: renewalRefusals[code] }
}

type RenewalBinding = {
  readonly id: string
  readonly directory?: string
  readonly key: string
  readonly realPath?: string
  readonly inode?: string
}

type RenewalRoster = {
  readonly profiles: readonly ProfileConfig[]
  readonly bindings: ReadonlyMap<string, RenewalBinding>
  readonly file?: string
}

export type RenewalTarget = {
  readonly binding: RenewalBinding
  readonly configured?: readonly ProfileConfig[]
  readonly file?: string
}

function pathMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT"
}

function canonicalFilePath(path: string): string {
  try {
    return realpathSync(path)
  } catch (error) {
    const parent = dirname(path)
    if (!pathMissing(error) || parent === path) throw error
    return join(canonicalFilePath(parent), basename(path))
  }
}

function fileInode(path: string): string | undefined {
  try {
    const stat = statSync(path, { bigint: true })
    return `${stat.dev}:${stat.ino}`
  } catch (error) {
    if (!pathMissing(error)) throw error
    return undefined
  }
}

export function readRenewalRoster(configured: readonly ProfileConfig[] = []): RenewalRoster | undefined {
  try {
    const file = discoversDiskProfiles() ? configPath("profiles.json") : undefined
    const configIds = new Set(configured.map(profile => profile.id))
    const disk = file ? readProfileConfigForUpdate(file) : []
    const profiles = [...configured, ...disk.filter(profile => !configIds.has(profile.id))]
    if (new Set(profiles.map(profile => profile.id)).size !== profiles.length) return undefined
    const bindings = new Map<string, RenewalBinding>()
    for (const profile of profiles) {
      if (profile.oauthToken || (profile.type !== undefined && profile.type !== "claude-max")) continue
      if (profile.claudeConfigDir !== undefined && typeof profile.claudeConfigDir !== "string") return undefined
      const directory = profile.claudeConfigDir || process.env.CLAUDE_CONFIG_DIR
      const { refreshKey: key } = createPlatformCredentialStore({ claudeConfigDir: directory })
      if (!key) return undefined
      const path = key.startsWith("file:") ? key.slice("file:".length) : undefined
      bindings.set(profile.id, { id: profile.id, directory, key, realPath: path && canonicalFilePath(path), inode: path && fileInode(path) })
    }
    return { file, profiles, bindings }
  } catch (error) {
    if (!(error instanceof Error)) throw error
    return undefined
  }
}

function sharedStore(binding: RenewalBinding, roster: RenewalRoster): boolean {
  return [...roster.bindings.values()].some(other => other.id !== binding.id && (
    other.key === binding.key
    || (binding.realPath !== undefined && other.realPath === binding.realPath)
    || (binding.inode !== undefined && other.inode === binding.inode)
  ))
}

function currentRoster(target: RenewalTarget, before?: RenewalRoster): RenewalRoster | undefined {
  const roster = readRenewalRoster(target.configured)
  if (!roster || roster.file !== target.file || !isDeepStrictEqual(roster.bindings.get(target.binding.id), target.binding)) return undefined
  return before && !isDeepStrictEqual(roster.bindings, before.bindings) ? undefined : roster
}

function readAuthoritative(store: CredentialStore): Promise<CredentialsFile | null> {
  return store.readAuthoritative?.() ?? store.read()
}

export async function observeRenewalTargets(target: RenewalTarget) {
  const roster = currentRoster(target)
  if (!roster) return renewalRefusal("renewal_target_changed")
  if (sharedStore(target.binding, roster)) return renewalRefusal("renewal_shared_store")
  const candidates = await Promise.all([...roster.bindings.values()].flatMap(binding => binding.directory ? [(async () => {
    const store = createPlatformCredentialStore({ claudeConfigDir: binding.directory })
    return { binding, credentials: structuredClone(await readAuthoritative(store)) }
  })()] : []))
  return { ok: true as const, target, roster, candidates }
}

type ObservedTargets = Extract<Awaited<ReturnType<typeof observeRenewalTargets>>, { ok: true }>
type Candidate = ObservedTargets["candidates"][number]
type RedeemedLogin = Extract<Awaited<ReturnType<typeof redeemAuthorizationCode>>, { ok: true }>
type Identity = { readonly accountUuid: string; readonly organizationUuid: string }

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

function verifiedUuid(value: string | null | undefined): string | undefined {
  return value && UUID.test(value) ? value : undefined
}

function verifiedPair(evidence: { readonly accountUuid?: string | null; readonly organizationUuid?: string | null } | undefined): Identity | undefined {
  const accountUuid = verifiedUuid(evidence?.accountUuid)
  const organizationUuid = verifiedUuid(evidence?.organizationUuid)
  return accountUuid && organizationUuid ? { accountUuid, organizationUuid } : undefined
}

function freshIdentity({ tokenIdentity, profileIdentity }: RedeemedLogin): Identity | undefined {
  for (const key of ["accountUuid", "organizationUuid"] as const) {
    const token = verifiedUuid(tokenIdentity[key])
    const profile = verifiedUuid(profileIdentity[key])
    if (token && profile && token !== profile) return undefined
  }
  return verifiedPair(profileIdentity) ?? verifiedPair(tokenIdentity)
}

type IdentityLookup = {
  readonly records: Readonly<Record<string, OrganizationRecord>>
  readonly fetchFn?: typeof fetch
  readonly now: number
}

/**
 * The account a profile holds, best evidence first: the organization record
 * read for exactly the stored bearer, a live read of a still-valid bearer, and
 * then the profile's last recorded account. Renewing an expired login is the
 * common case, and its record is often bound to an older bearer or to none
 * (a record copied from another machine), yet it still names the account the
 * profile was signed in to.
 */
async function storedIdentity(candidate: Candidate, lookup: IdentityLookup): Promise<Identity | undefined> {
  const record = lookup.records[candidate.binding.id]
  const oauth = candidate.credentials?.claudeAiOauth
  if (typeof oauth?.accessToken === "string" && oauth.accessToken && Number.isFinite(oauth.expiresAt)) {
    const exactCredential = organizationRecordMatchesCredential(record, oauth.expiresAt, {
      storeKey: candidate.binding.key, accessToken: oauth.accessToken,
    })
    const cached = exactCredential ? verifiedPair(record) : undefined
    if (cached) return cached
    if (oauth.expiresAt > lookup.now) {
      const live = verifiedPair(extractAccountIdentity((await fetchOAuthProfile(oauth.accessToken, lookup.fetchFn, false))?.body))
      if (live) return live
    }
  }
  return verifiedPair(record)
}

function matches(want: Identity, actual: Identity | undefined): boolean {
  return want.accountUuid === actual?.accountUuid && want.organizationUuid === actual.organizationUuid
}

export async function publishClaudeRenewal(observed: ObservedTargets, redeemed: RedeemedLogin, options: {
  readonly fetchFn?: typeof fetch
  readonly now?: number
}) {
  const { target, roster, candidates } = observed
  const requestedId = target.binding.id
  const requested = candidates.find(candidate => candidate.binding.id === requestedId)
  if (!requested || !currentRoster(target, roster)) return renewalRefusal("renewal_target_changed")

  // Only positive evidence that the login belongs to another account refuses
  // or reroutes a renewal. Missing evidence renews the profile the user asked
  // for, as renewal did before this guard: a lookup that failed is not a reason
  // to leave an account signed out.
  const identity = freshIdentity(redeemed)
  let selected = requested
  if (!identity) {
    claudeLog("renewal.identity_unverified", { profile: requestedId, missing: "fresh" })
  } else {
    const lookup = { records: organizationNames(), fetchFn: options.fetchFn, now: options.now ?? Date.now() }
    const priorIdentity = await storedIdentity(requested, lookup)
    if (!currentRoster(target, roster)) return renewalRefusal("renewal_target_changed")
    if (!matches(identity, priorIdentity)) {
      const alternatives = await Promise.all(candidates.filter(candidate => candidate !== requested).map(async candidate =>
        matches(identity, await storedIdentity(candidate, lookup)) ? candidate : undefined))
      if (!currentRoster(target, roster)) return renewalRefusal("renewal_target_changed")
      const [match, competing] = alternatives.filter(candidate => candidate !== undefined)
      if (competing) return renewalRefusal("renewal_identity_ambiguous")
      if (match) selected = match
      else if (priorIdentity) return renewalRefusal("renewal_identity_mismatch")
      else claudeLog("renewal.identity_unverified", { profile: requestedId, missing: "stored" })
    }
  }
  if (sharedStore(selected.binding, roster)) return renewalRefusal("renewal_shared_store")

  const publish = async () => {
    if (!currentRoster(target, roster)) return renewalRefusal("renewal_target_changed")
    const storesToCheck = selected === requested ? [] : candidates.filter(candidate => candidate !== selected)
    const unchanged = await Promise.all(storesToCheck.map(async candidate => isDeepStrictEqual(candidate.credentials, await readAuthoritative(
      createPlatformCredentialStore({ claudeConfigDir: candidate.binding.directory }),
    ))))
    if (unchanged.some(same => !same)) return renewalRefusal("renewal_target_changed")
    const store = createPlatformCredentialStore({ claudeConfigDir: selected.binding.directory })
    return withClaudeCredentialPublication(store, async () => {
      const latest = await (store.readAuthoritative?.("publication") ?? store.read())
      if (isCredentialsReadOnly() || store.refreshKey !== selected.binding.key || !isDeepStrictEqual(selected.credentials, latest)
        || !currentRoster(target, roster)) return renewalRefusal("renewal_target_changed")
      const written = await persistLoginCredentials(store, redeemed.credentials, false)
      if (!written.ok) return { ok: false as const, code: "write_failed" as const, status: 500,
        message: `Signed in, but the credentials for "${selected.binding.id}" could not be written.` }

      const profileId = selected.binding.id
      const { accessToken, expiresAt } = redeemed.credentials.claudeAiOauth
      if (identity) {
        rememberOrganization(profileId, { ...identity, name: redeemed.profileIdentity.name, email: redeemed.profileIdentity.email },
          expiresAt, { storeKey: store.refreshKey, accessToken })
      }
      return { ok: true as const, profileId, ...(profileId === requestedId ? {} : {
        requestedProfileId: requestedId,
        warning: `You signed in as ${profileId}, so ${profileId} was renewed instead. ${requestedId} still needs renewal.`,
      }) }
    })
  }

  return target.file ? withProfileConfigLock(target.file, publish) : publish()
}
