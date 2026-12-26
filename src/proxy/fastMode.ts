/**
 * Claude fast mode: which requests ask for it, which models have it, and what
 * a request really ran at. Pure; the contract is SPEC.md, *Fast mode*.
 */

import type { RequestMetric, RequestSpeed } from "../telemetry/types"
import type { TokenUsage } from "./session/lineage"

/**
 * The models Anthropic serves in fast mode on its own API. Claude Code drops
 * the setting by itself for models it knows to lack it, but still sends it for
 * Opus 4.8, whose fast mode Anthropic removed on 2026-11-30 and now refuses.
 * https://code.claude.com/docs/en/fast-mode
 */
const FAST_MODE_MODELS: ReadonlySet<string> = new Set(["claude-fable-5-2", "claude-mythos-5-2", "claude-opus-5-5", "claude-opus-5"])

export function supportsFastMode(model: string): boolean {
  return FAST_MODE_MODELS.has(model.trim().toLowerCase().replace(/\[1m\]$/, "").replace(/-\d{8}$/, ""))
}

function speedOf(value: unknown): RequestSpeed | undefined {
  return value === "fast" || value === "standard" ? value : undefined
}

/** The speed the client asked for in the Messages API's `speed` field, if any. */
export function requestedSpeedOf(body: { readonly speed?: unknown } | undefined): RequestSpeed | undefined {
  return speedOf(body?.speed)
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
