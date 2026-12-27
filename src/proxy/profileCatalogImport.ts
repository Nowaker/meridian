import { isDeepStrictEqual } from "node:util"
import { configPath } from "../configDir"
import { loadSettings, saveSettings } from "../settings"
import { chatGptNameProblem } from "./chatgpt/profiles"
import { publishFileSnapshot, withFileLock } from "./lockedFile"
import { profileCatalogPath, readProfileCatalog, type ChatGptCatalogEntry, type ClaudeCatalogEntry, type ProfileCatalog } from "./profileCatalog"
import { createProfileSlotAsync, isValidProfileId } from "./profileCli"
import { adoptCatalogRename, type AdoptedRename } from "./profileFormerName"
import { publishProfileConfig, readProfileConfigForUpdate, withProfileConfigLock } from "./profileConfigStore"
import { discoversDiskProfiles, getEffectiveProfiles, invalidateDiskProfileCache, type ProfileConfig } from "./profiles"

type ProfileRef = { readonly provider: "claude" | "chatgpt"; readonly id: string }
type ImportReport = {
  readonly created: ProfileRef[]
  readonly updated: ProfileRef[]
  readonly unchanged: ProfileRef[]
  readonly localOnly: ProfileRef[]
  readonly refused: Array<ProfileRef & { readonly reason: string }>
}
type ConnectedSeat = Pick<ChatGptCatalogEntry, "accountUserId" | "name" | "aliases">
type LocalProfiles = {
  readonly configured?: ProfileConfig[]
  readonly connectedChatGpt: () => readonly ConnectedSeat[]
  /** A profile took the name its account has in the catalog; what the running instance holds under the old one follows. */
  readonly onRenamed: (rename: AdoptedRename) => void
}

function namesOf(profile: { readonly id: string; readonly aliases?: readonly string[] }): string[] {
  return [profile.id, ...(profile.aliases ?? [])]
}

function aliasesFor(id: string, current: readonly string[], incoming: readonly string[], taken: ReadonlySet<string>): string[] {
  return [...new Set([...current, ...incoming.filter(alias => alias !== id && !taken.has(alias))])]
}

async function addDiskAliases(id: string, aliases: readonly string[], taken: ReadonlySet<string>): Promise<boolean> {
  const file = configPath("profiles.json")
  return withProfileConfigLock(file, () => {
    const profiles = readProfileConfigForUpdate(file)
    const profile = profiles.find(p => p.id === id)
    if (!profile) return false
    const occupied = new Set([...taken, ...profiles.filter(p => p !== profile).flatMap(namesOf)])
    const merged = aliasesFor(id, profile.aliases ?? [], aliases, occupied)
    if (isDeepStrictEqual(merged, profile.aliases ?? [])) return false
    publishProfileConfig(file, profiles.map(p => p === profile ? { ...p, aliases: merged } : p))
    invalidateDiskProfileCache()
    return true
  })
}

function importChatGpt(input: ProfileCatalog, cached: Map<string, ChatGptCatalogEntry>, local: LocalProfiles, report: ImportReport): void {
  const connected = new Map(local.connectedChatGpt().map(seat => [seat.accountUserId, seat]))
  const settings = loadSettings()
  const names = new Map(Object.entries(settings.chatGptProfileNames ?? {}))
  const aliases = new Map(Object.entries(settings.chatGptProfileAliases ?? {}))
  const occupiedByClaude = ["default", ...getEffectiveProfiles(local.configured).flatMap(namesOf)]
  const seen = new Set<string>()
  let settingsChanged = false
  for (const seat of input.chatgpt) {
    const key = seat.accountUserId
    const live = connected.get(key)
    const ref: ProfileRef = { provider: "chatgpt", id: live && names.has(key) ? live.name : seat.name }
    if (seen.has(key)) {
      report.refused.push({ ...ref, reason: "Duplicate ChatGPT accountUserId in catalog" })
      continue
    }
    seen.add(key)
    if (live && names.has(key)) {
      report.unchanged.push(ref)
      continue
    }
    const occupied = new Set(occupiedByClaude)
    for (const [other, name] of names) if (other !== key) occupied.add(name)
    for (const [other, values] of aliases) if (other !== key) for (const alias of values) occupied.add(alias)
    for (const [other, profile] of connected) if (other !== key) {
      for (const name of [profile.name, ...(profile.aliases ?? [])]) occupied.add(name)
    }
    for (const [other, profile] of cached) if (other !== key && !connected.has(other)) occupied.add(profile.name)
    const problem = chatGptNameProblem(seat.name, occupied)
    if (problem) {
      report.refused.push({ ...ref, reason: problem })
      continue
    }
    const previous = cached.get(key)
    const priorAliases = aliases.get(key) ?? []
    const previousName = names.get(key)
    const retained = priorAliases.filter(alias => alias !== seat.name && !occupied.has(alias))
    const imported = (seat.aliases ?? []).filter(alias => !chatGptNameProblem(alias, occupied))
    const merged = live ? priorAliases : aliasesFor(seat.name, retained, [
      ...(previousName && !chatGptNameProblem(previousName, occupied) ? [previousName] : []), ...imported,
    ], occupied)
    const { aliases: _incomingAliases, ...facts } = seat
    const entry = { ...facts, ...(merged.length ? { aliases: merged } : {}) }
    const nameChanged = previousName !== seat.name
    const aliasesChanged = !isDeepStrictEqual(merged, priorAliases)
    if (nameChanged) names.set(key, seat.name)
    if (aliasesChanged) aliases.set(key, merged)
    if (nameChanged || aliasesChanged) settingsChanged = true
    if (!live) cached.set(key, entry)
    const outcome = !live && !previous ? "created"
      : nameChanged || aliasesChanged || (!live && !isDeepStrictEqual(previous, entry)) ? "updated" : "unchanged"
    report[outcome].push(ref)
  }
  if (settingsChanged) saveSettings({ chatGptProfileNames: Object.fromEntries(names), chatGptProfileAliases: Object.fromEntries(aliases) })
  for (const [key, seat] of new Map([...cached, ...connected])) {
    if (!seen.has(key)) report.localOnly.push({ provider: "chatgpt", id: seat.name })
  }
}

export async function importProfileCatalog(input: ProfileCatalog, local: LocalProfiles): Promise<ImportReport> {
  const file = profileCatalogPath()
  return withFileLock(file, "Profile catalog is locked; retry after the other import finishes.", async () => {
    const previous = readProfileCatalog(file)
    const claude = new Map(previous.claude.map(profile => [profile.id, profile]))
    const chatgpt = new Map(previous.chatgpt.map(seat => [seat.accountUserId, seat]))
    const report: ImportReport = { created: [], updated: [], unchanged: [], localOnly: [], refused: [] }
    const seen = new Set<string>()
    const incomingIds = new Set(input.claude.map(entry => entry.id))
    const claimants = (name: string) => new Set(input.claude.filter(entry => entry.aliases?.includes(name)).map(entry => entry.id)).size
    for (const entry of input.claude) {
      const { id } = entry
      const ref: ProfileRef = { provider: "claude", id }
      if (seen.has(id)) {
        report.refused.push({ ...ref, reason: "Duplicate Claude profile ID in catalog" })
        continue
      }
      seen.add(id)
      let effective = getEffectiveProfiles(local.configured)
      let current = effective.find(profile => profile.id === id)
      const currentType = current?.oauthToken ? "oauth-token" : current?.type ?? "claude-max"
      if (current && currentType !== entry.type) {
        report.refused.push({ ...ref, reason: "Local Claude profile has a different type" })
        continue
      }
      const reserved = new Set(["default", ...[...local.connectedChatGpt(), ...chatgpt.values()].flatMap(seat => [seat.name, ...(seat.aliases ?? [])])])
      const incomingAliases = (entry.aliases ?? []).filter(isValidProfileId)
      let renamed = false
      let underOldName = false
      // Latest name first: a rename appends the name it left.
      for (const from of entry.type === "claude-max" && discoversDiskProfiles() ? [...incomingAliases].reverse() : []) {
        const old = effective.find(p => p.id === from)
        if (!old || incomingIds.has(from) || reserved.has(id) || effective.some(p => p !== old && p.id !== id && p.aliases?.includes(id))) continue
        const adopted = await adoptCatalogRename(old, entry, { configured: local.configured, cached: claude, contested: claimants(from) > 1 })
        if (adopted.ok) {
          renamed = true
          claude.delete(from)
          incomingAliases.push(...adopted.rename.aliases)
          local.onRenamed(adopted.rename)
        } else {
          underOldName ||= adopted.sameProfile
          report.refused.push({ provider: "claude", id: from, reason: `Not renamed to "${id}": ${adopted.reason}` })
        }
        effective = getEffectiveProfiles(local.configured)
        current = effective.find(p => p.id === id)
      }
      if (!current && underOldName) continue
      const taken = new Set([...reserved, ...effective.filter(p => p !== current).flatMap(namesOf)])
      let aliasesChanged = false
      if (!current) {
        if (taken.has(id) || !isValidProfileId(id)) {
          report.refused.push({ ...ref, reason: "Claude profile ID is invalid or already in use" })
          continue
        }
        if (entry.type !== "claude-max" || !discoversDiskProfiles()) {
          report.refused.push({ ...ref, reason: entry.type !== "claude-max"
            ? "Only Claude subscription profiles can be created without credentials"
            : "Disk profile discovery is disabled" })
          continue
        }
        const result = await createProfileSlotAsync(id, { fresh: { aliases: aliasesFor(id, [], incomingAliases, taken) } })
        if (!result.ok) {
          report.refused.push({ ...ref, reason: result.reason === "already_exists"
            ? "Claude profile name or directory already exists" : "Could not create Claude profile slot" })
          continue
        }
        invalidateDiskProfileCache()
      } else if (discoversDiskProfiles() && !local.configured?.some(p => p.id === id)) {
        aliasesChanged = await addDiskAliases(id, incomingAliases, taken)
      }
      const old = claude.get(id)
      const { aliases: _aliases, ...facts } = entry
      claude.set(id, facts)
      report[!current ? "created" : renamed || aliasesChanged || !isDeepStrictEqual(old, facts) ? "updated" : "unchanged"].push(ref)
    }
    for (const profile of getEffectiveProfiles(local.configured)) {
      if (!seen.has(profile.id)) report.localOnly.push({ provider: "claude", id: profile.id })
    }
    importChatGpt(input, chatgpt, local, report)
    const next = { version: 1, claude: [...claude.values()], chatgpt: [...chatgpt.values()] }
    if (!isDeepStrictEqual(next, previous)) publishFileSnapshot(file, JSON.stringify(next, null, 2) + "\n")
    return report
  })
}
