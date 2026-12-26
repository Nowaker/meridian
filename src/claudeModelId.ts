/**
 * Claude model ids read as names of models: which spellings are the same
 * model, and which known model stands in for one nobody has an entry for.
 *
 * Lives at the src root, like env.ts, because proxy/ (limits) and telemetry/
 * (prices) both need it and telemetry may not import from proxy.
 *
 * Pure: every export is a function of its arguments. Policy:
 * proxy/SPEC.md, "A model's limits have one source".
 */

/** What a spelling may add after the model's own name: a window, a snapshot, a platform version, an effort or speed tier. */
const VARIANT = /(?:\[[^\]]*\]|[-@]20\d{6}|-v\d+(?::\d+)?|-latest|-(?:minimal|low|medium|high|xhigh|max|fast|ultrafast|thinking))$/

/**
 * The model an id names, whatever the spelling: `anthropic/claude-opus-5.6`,
 * `us.anthropic.claude-opus-5-6-20261220-v1:0` and `claude-opus-5-6[1m]` are
 * all `claude-opus-5-6`.
 */
export function normalizeClaudeModelId(model: string): string {
  let id = model.trim().toLowerCase().replace(/^.*[./](?=claude-)/, "")
  for (let shorter = id.replace(VARIANT, ""); shorter !== id; shorter = id.replace(VARIANT, "")) id = shorter
  return id.replace(/(\d)\.(?=\d)/g, "$1-").replace(/^(claude-[a-z]+-\d+)-0$/, "$1")
}

/** Whether a normalized id can name a Claude model. Claude Code's own messages carry `<synthetic>`. */
export function isClaudeModelId(id: string): boolean {
  return id.length <= 64 && /^claude-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)
}

/** `claude-opus-5-6` and the older `claude-3-opus` order alike; a bare `opus` has no version. */
const FAMILY_AND_VERSION = /(?:(?:^|-)(\d+(?:-\d+)*)-)?\b(opus|sonnet|haiku|fable|mythos)\b(?:-(\d+(?:-\d+)*))?/

function familyAndVersion(id: string): { readonly family: string; readonly version: readonly number[] } | undefined {
  const match = FAMILY_AND_VERSION.exec(id)
  if (!match) return undefined
  return { family: match[2]!, version: (match[3] ?? match[1])?.split("-").map(Number) ?? [] }
}

function compareVersions(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0)
    if (difference !== 0) return difference
  }
  return 0
}

/**
 * The entry of `known` that answers for `model`: its own (`exact`), else its
 * nearest relative, which is the newest of its family that is not newer than
 * the model itself. For a model released after this table that is the newest
 * one; an unlisted old model never inherits from a newer generation. Without
 * a version the newest answers, and one older than every entry takes the
 * oldest. Undefined when the id names no family `known` has.
 */
export function findClaudeModel(model: string, known: Iterable<string>): { readonly id: string; readonly exact: boolean } | undefined {
  const wanted = normalizeClaudeModelId(model)
  const name = familyAndVersion(wanted)
  let nearest: { id: string; version: readonly number[] } | undefined
  let oldest: typeof nearest
  for (const id of known) {
    const normalized = normalizeClaudeModelId(id)
    if (normalized === wanted) return { id, exact: true }
    const candidate = familyAndVersion(normalized)
    if (!name || candidate?.family !== name.family) continue
    const { version } = candidate
    if (!oldest || compareVersions(version, oldest.version) < 0) oldest = { id, version }
    if (name.version.length > 0 && compareVersions(version, name.version) > 0) continue
    if (!nearest || compareVersions(version, nearest.version) > 0) nearest = { id, version }
  }
  const relative = nearest ?? oldest
  return relative && { id: relative.id, exact: false }
}
