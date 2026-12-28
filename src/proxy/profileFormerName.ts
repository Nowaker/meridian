/**
 * An account another Meridian renamed, met here under the name it had.
 *
 * The catalog import calls this for each former name an incoming entry
 * carries, so the account stays one profile. Policy: profiles-routing.spec.md,
 * *Profile catalog*.
 */

import { readdirSync } from "node:fs"
import { join } from "node:path"
import { getSetting, saveSettings } from "../settings"
import { renewalInProgress } from "./claudeRenewalCustody"
import { isCredentialsReadOnly } from "./credentialsMode"
import { organizationNames } from "./organizationName"
import type { ClaudeCatalogEntry, ClaudeCatalogFacts } from "./profileCatalog"
import { applyProfileRemove } from "./profileRemove"
import { applyProfileRename } from "./profileRename"
import { getEffectiveProfiles, invalidateDiskProfileCache, loadProfilesFromDisk, type ProfileConfig } from "./profiles"
import { createPlatformCredentialStore, readStoredCredentialSnapshot } from "./tokenRefresh"

export interface AdoptedRename {
  readonly from: string
  readonly to: string
  readonly aliases: readonly string[]
  readonly profiles: ProfileConfig[]
  /** Both names were profiles here, and one took the other in. */
  readonly joined: boolean
}

export type FormerNameResult =
  | { readonly ok: true; readonly rename: AdoptedRename }
  /** `sameProfile`: the account is here already, under its old name, so the new name needs no slot. */
  | { readonly ok: false; readonly reason: string; readonly sameProfile: boolean }

interface FormerNameContext {
  readonly configured: ProfileConfig[] | undefined
  readonly cached: ReadonlyMap<string, ClaudeCatalogFacts>
  /** Another incoming entry carries this former name too. */
  readonly contested: boolean
}

const kept = (reason: string, sameProfile = true): FormerNameResult => ({ ok: false, reason, sameProfile })

export async function adoptCatalogRename(old: ProfileConfig, entry: ClaudeCatalogEntry, context: FormerNameContext): Promise<FormerNameResult> {
  const { id: from } = old
  const { id: to } = entry
  if (context.contested) return kept("more than one catalog entry had this name", false)
  const slot = getEffectiveProfiles(context.configured).find(profile => profile.id === to)
  const both = slot ? [old, slot] : [old]
  if (both.some(profile => profile.oauthToken || (profile.type ?? "claude-max") !== "claude-max")) return kept("it is not a Claude subscription profile", false)
  const known = [entry, ...both.flatMap(({ id }) => [organizationNames()[id], context.cached.get(id)])]
  for (const key of ["accountUuid", "organizationUuid"] as const) {
    if (new Set(known.map(facts => facts?.[key]).filter(Boolean)).size > 1) return kept("it is another account", false)
  }
  const disk = new Set(loadProfilesFromDisk().map(profile => profile.id))
  if (both.some(({ id }) => !disk.has(id) || context.configured?.some(profile => profile.id === id))) return kept("it is not defined in this machine's profiles.json")
  // A read-only instance never renews: there a refresh token without an access
  // token serves nothing, and its account is renewed where the entry comes from.
  const oldFacts = [organizationNames()[from], context.cached.get(from)]
  const sameAccount = (["accountUuid", "organizationUuid"] as const).every(key => entry[key] && oldFacts.some(facts => facts?.[key] === entry[key]))
  let leftover = false
  for (const profile of both) {
    const login = await storedLogin(profile)
    if (login === "none") continue
    leftover = login === "leftover" && profile === old && sameAccount && isCredentialsReadOnly()
    if (!leftover) return kept(login === "leftover" ? `"${profile.id}" has its own login here, without an access token` : login.problem)
  }

  // Nothing below waits, so no request sees the names halfway.
  const before = namingSettings()
  let aliases: readonly string[]
  let profiles: ProfileConfig[]
  if (slot && !holdsNothing(slot)) {
    if (!holdsNothing(old)) return kept(`both it and "${to}" have a history here`)
    if (leftover) return kept(`its folder holds a login without an access token, and joining it with "${to}" would delete that`)
    const removed = applyProfileRemove(from)
    if (!removed.ok) return kept(removed.error)
    aliases = [...(slot.aliases ?? []), ...(old.aliases ?? []), from]
    profiles = removed.profiles
  } else {
    if (slot) {
      const removed = applyProfileRemove(to)
      if (!removed.ok) return kept(removed.error)
    }
    const renamed = applyProfileRename(from, to)
    invalidateDiskProfileCache()
    if (!renamed.ok) return kept(renamed.error, !slot)
    aliases = [...renamed.aliases, ...(slot?.aliases ?? [])]
    profiles = renamed.profiles
  }
  invalidateDiskProfileCache()
  if (slot) saveSettings(joinedSettings(before, to, new Set([from, ...aliases])))
  return { ok: true, rename: { from, to, aliases, profiles, joined: slot !== undefined } }
}

/** `none` only when that is proven; `leftover` is a refresh token whose access token is gone. */
async function storedLogin({ id, claudeConfigDir }: ProfileConfig): Promise<"none" | "leftover" | { readonly problem: string }> {
  if (!claudeConfigDir) return { problem: `"${id}" uses this machine's own Claude login` }
  const store = createPlatformCredentialStore({ claudeConfigDir })
  if (renewalInProgress(id, store)) return { problem: `the login of "${id}" is being renewed` }
  const stored = await readStoredCredentialSnapshot(store, "authoritative")
  if (stored.presence === "present") return { problem: `"${id}" has its own login here` }
  // A null read means both "nothing stored" and "could not look"; the store knows which.
  if (stored.presence === "unknown" && await store.unreadable?.() !== false) return { problem: `the login of "${id}" could not be read` }
  return stored.refreshTokenId ? "leftover" : "none"
}

/** What `claude auth status` leaves in a folder that never served anything. The login is judged apart. */
const isSlotFile = (name: string) => name === "backups" || name === ".credentials.json" || name.startsWith(".claude.json")

function holdsNothing({ claudeConfigDir }: ProfileConfig): boolean {
  if (!claudeConfigDir) return false
  try {
    return readdirSync(claudeConfigDir, { withFileTypes: true }).every(entry => isSlotFile(entry.name)
      || (entry.isDirectory() && readdirSync(join(claudeConfigDir, entry.name)).length === 0))
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ENOENT"
  }
}

const namingSettings = () => ({
  activeProfile: getSetting("activeProfile"),
  cvpActiveProfile: getSetting("cvpActiveProfile"),
  profileOrder: getSetting("profileOrder"),
  cvpProfileOrder: getSetting("cvpProfileOrder"),
  routingManagedExcludedProfiles: getSetting("routingManagedExcludedProfiles"),
  cvpManagedExcludedProfiles: getSetting("cvpManagedExcludedProfiles"),
})

/**
 * The settings as they were before a join, under the one name left. Where both
 * names stood, the present one's place counts. A supervisor's exclusion of the
 * old name goes: as an alias it would close the profile it was not meant for.
 */
function joinedSettings(before: ReturnType<typeof namingSettings>, to: string, former: ReadonlySet<string>): ReturnType<typeof namingSettings> {
  const pointer = (id: string | undefined) => id !== undefined && former.has(id) ? to : id
  const order = (ids: string[] | undefined) => ids && (ids.includes(to)
    ? ids.filter(id => !former.has(id)) : [...new Set(ids.map(id => former.has(id) ? to : id))])
  const without = (ids: string[] | undefined) => ids?.filter(id => !former.has(id))
  return {
    activeProfile: pointer(before.activeProfile),
    cvpActiveProfile: pointer(before.cvpActiveProfile),
    profileOrder: order(before.profileOrder),
    cvpProfileOrder: order(before.cvpProfileOrder),
    routingManagedExcludedProfiles: without(before.routingManagedExcludedProfiles),
    cvpManagedExcludedProfiles: without(before.cvpManagedExcludedProfiles),
  }
}
