/**
 * What Meridian knows about each Claude model, and the one place that turns it
 * into a limit. No other module names a model id to decide something: a model
 * without an entry takes its nearest relative's, so the next release works
 * before Meridian has heard of it. Policy: SPEC.md, "A model's limits have one
 * source".
 *
 * Leaf module, pure: no I/O, no state, no imports from proxy/.
 */

import { findClaudeModel } from "../claudeModelId"

const LONG_CONTEXT = 1_000_000
export const BASE_CONTEXT = 200_000

export interface ClaudeModelEntry {
  /** The largest context window the model has, in tokens. */
  readonly window: number
  /**
   * The model has `window` only on its `[1m]` tier and 200k on the plain one:
   * included in Max, Team and Enterprise (`plan`), or billed as Extra Usage.
   * Without it the plain tier runs at `window` as well.
   */
  readonly longContextTier?: "plan" | "extra-usage"
  /** Anthropic takes no `thinking.type: enabled` for it. */
  readonly adaptiveOnly?: true
  /**
   * Thinking options refused before dispatch: everything but adaptive, or the
   * two Claude Code cannot pass on for Haiku. Evidence about this very model,
   * so relatives never inherit it (haikuCompatibility.ts).
   */
  readonly refusedThinking?: "not-adaptive" | "disabled-or-omitted"
  /**
   * Anthropic serves it in fast mode on its own API. Relatives never inherit
   * it: Claude Code still sends fast for a model that lost it (Opus 4.8, since
   * 2026-11-30), and Anthropic refuses that (fastMode.ts).
   * https://code.claude.com/docs/en/fast-mode
   */
  readonly fastMode?: true
}

const LONG = { window: LONG_CONTEXT } as const
const BASE = { window: BASE_CONTEXT } as const

export const CLAUDE_MODELS = {
  "claude-opus-5-6": { ...LONG, adaptiveOnly: true, refusedThinking: "not-adaptive" },
  "claude-opus-5-5": { ...LONG, adaptiveOnly: true, fastMode: true },
  "claude-opus-5": { ...LONG, fastMode: true },
  "claude-opus-4-8": LONG,
  "claude-opus-4-7": LONG,
  "claude-opus-4-6": { ...LONG, longContextTier: "plan" },
  "claude-opus-4-5": BASE,
  "claude-opus-4-1": BASE,
  "claude-opus-4": BASE,
  "claude-3-opus": BASE,

  "claude-sonnet-5-6": { ...LONG, adaptiveOnly: true, refusedThinking: "not-adaptive" },
  "claude-sonnet-5-5": LONG,
  "claude-sonnet-5": LONG,
  "claude-sonnet-4-6": { ...LONG, longContextTier: "extra-usage" },
  "claude-sonnet-4-5": BASE,
  "claude-sonnet-4": { ...LONG, longContextTier: "extra-usage" },
  "claude-3-7-sonnet": BASE,

  "claude-haiku-5-5": { ...LONG, adaptiveOnly: true, refusedThinking: "disabled-or-omitted" },
  "claude-haiku-4-5": BASE,
  "claude-3-5-haiku": BASE,
  "claude-3-haiku": BASE,

  "claude-fable-5-2": { ...LONG, adaptiveOnly: true, fastMode: true },
  "claude-fable-5-1": LONG,
  "claude-fable-5": LONG,

  "claude-mythos-5-2": { ...LONG, adaptiveOnly: true, fastMode: true },
  "claude-mythos-5-1": { ...LONG, adaptiveOnly: true },
  "claude-mythos-5": LONG,
} as const satisfies Record<string, ClaudeModelEntry>

export type KnownClaudeModel = keyof typeof CLAUDE_MODELS

const KNOWN_IDS = Object.keys(CLAUDE_MODELS)

/** The entry for `model`, or its nearest relative's; `exact` says which. Undefined for a name of no Claude family. */
export function claudeModelEntry(model: string): (ClaudeModelEntry & { readonly id: KnownClaudeModel; readonly exact: boolean }) | undefined {
  const found = findClaudeModel(model, KNOWN_IDS)
  if (!found) return undefined
  const id = found.id as KnownClaudeModel
  const entry: ClaudeModelEntry = CLAUDE_MODELS[id]
  return { ...entry, id, exact: found.exact }
}

export interface ContextWindowOptions {
  /** 1M is switched off for this request, or its `[1m]` tier was just refused. */
  readonly disable1mContext?: boolean
  /** `max_input_tokens` from the account's own model list. */
  readonly listedWindow?: number
}

/**
 * The context window of a request, in tokens. `tier` is what the SDK is asked
 * for (`opus`, `opus[1m]`), `resolvedModel` the id that tier runs on. The
 * account's list decides first, then the model's entry, then its relative's.
 * The list states the model's largest window whatever the tier, so the entry
 * still says whether the plain tier has it.
 */
export function contextWindowFor(tier: string, resolvedModel = tier, options: ContextWindowOptions = {}): number {
  if (options.disable1mContext) return BASE_CONTEXT
  const entry = claudeModelEntry(resolvedModel)
  const longTier = tier.endsWith("[1m]")
  const window = options.listedWindow ?? entry?.window ?? (longTier ? LONG_CONTEXT : BASE_CONTEXT)
  return entry?.longContextTier && !longTier ? Math.min(window, BASE_CONTEXT) : window
}
