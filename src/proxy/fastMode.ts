/**
 * Claude fast mode: which requests ask for it, which models have it, and what
 * a request really ran at; and which ChatGPT requests ask for theirs. Pure; the
 * contract is SPEC.md, *Fast mode*.
 */

import type { RequestMetric, RequestSpeed } from "../telemetry/types"
import { claudeModelEntry } from "./claudeModels"
import type { TokenUsage } from "./session/lineage"

/** Whether this very model has fast mode; a model without an entry of its own does not. */
export function supportsFastMode(model: string): boolean {
  const entry = claudeModelEntry(model)
  return entry?.exact === true && entry.fastMode === true
}

function speedOf(value: unknown): RequestSpeed | undefined {
  return value === "fast" || value === "standard" ? value : undefined
}

/** The speed the client asked for in the Messages API's `speed` field, if any. */
export function requestedSpeedOf(body: { readonly speed?: unknown } | undefined): RequestSpeed | undefined {
  return speedOf(body?.speed)
}

/**
 * The speed a ChatGPT request asks for in the `service_tier` that is sent on.
 * `priority` is Fast mode's older name. Ultrafast is a mode of its own with its
 * own rates, so it is not recorded as fast.
 */
export function requestedSpeedOfTier(body: { readonly service_tier?: unknown }): RequestSpeed | undefined {
  if (body.service_tier === "priority" || body.service_tier === "fast") return "fast"
  return body.service_tier === "default" ? "standard" : undefined
}

/**
 * Telemetry's two speeds. The effective one comes only from the answer's
 * `usage.speed`: Claude Code's `fast_mode_state` stays "on" for a turn that
 * Anthropic refused in fast mode and Claude Code repeated at standard speed.
 */
export function speedTelemetry(
  body: { readonly speed?: unknown } | undefined,
  usage?: TokenUsage,
): Pick<RequestMetric, "requestedSpeed" | "effectiveSpeed"> {
  const requestedSpeed = requestedSpeedOf(body)
  const effectiveSpeed = speedOf(usage?.speed)
  return { ...(requestedSpeed ? { requestedSpeed } : {}), ...(effectiveSpeed ? { effectiveSpeed } : {}) }
}
