import { claudeModelEntry } from "./claudeModels"

/**
 * Reject thinking options the resolved model cannot honor, before dispatch.
 *
 * Only a model's own entry refuses. A model Meridian has no entry for is let
 * through: what its relative refuses may work there, and Anthropic says so
 * itself when it does not. The account's list is no ground either: it calls
 * `enabled` unsupported on models where Claude Code turns it into adaptive.
 *
 * `disabled-or-omitted` (Haiku 5.5): native CLI 2.1.296 / SDK 0.2.141 do not
 * preserve these controls. Disabled is omitted (the API defaults to adaptive),
 * and omitted display becomes updates. Refuse rather than silently changing
 * explicit intent. Requalify this guard against native evidence before lifting
 * it; it does not claim that the model's API itself lacks these capabilities.
 */
export function thinkingCompatibilityError(
  resolvedModel: string | undefined,
  thinking?: { type: string; display?: string },
): string | undefined {
  if (!resolvedModel || !thinking) return undefined
  const entry = claudeModelEntry(resolvedModel)
  if (!entry?.exact) return undefined
  if (entry.refusedThinking === "not-adaptive" && thinking.type !== "adaptive") {
    const named = resolvedModel.trim().toLowerCase().replace(/\[1m\]$/, "")
    return `${named} requires adaptive thinking. Omit thinking or use thinking.type: adaptive with effort.`
  }
  if (entry.refusedThinking !== "disabled-or-omitted") return undefined
  if (thinking.type === "disabled") {
    return "Claude Haiku 5.5 through the Claude Code SDK cannot reliably honor thinking: disabled. Use adaptive thinking with effort, or explicitly select claude-haiku-4-5."
  }
  if (thinking.display === "omitted") {
    return "Claude Haiku 5.5 through the Claude Code SDK cannot reliably honor thinking.display: omitted. Omit display or use summarized, or explicitly select claude-haiku-4-5."
  }
  return undefined
}
