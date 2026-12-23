import { CANONICAL_HAIKU_MODEL, hasExtendedContext, opusHasNative1mContext, sonnetHasNative1mContext, type ClaudeModel } from "./models"

/** Approximate replay estimate: overestimates Cyrillic-like scripts, but can
 * underestimate CJK, base64, and multi-page documents. Reactive overflow
 * retries cover underestimates when more history can be dropped. */
export function estimateTokens(content: unknown): number {
  if (typeof content === "string") {
    let ascii = 0
    for (let i = 0; i < content.length; i++) if (content.charCodeAt(i) < 128) ascii++
    return Math.ceil(ascii / 3.5 + (content.length - ascii) / 1.5)
  }
  if (!Array.isArray(content)) return estimateTokens(String(content))
  return content.reduce((sum, block) => {
    switch (block?.type) {
      case "text": return sum + estimateTokens(block.text)
      case "image": case "document": case "file": return sum + 1600
      case "tool_use": return sum + estimateTokens(block.name + JSON.stringify(block.input))
      case "tool_result": return sum + estimateTokens(block.content)
      case "thinking": case "redacted_thinking": return sum
      default: return sum + estimateTokens(JSON.stringify(block))
    }
  }, 0)
}

/** resolvedModel is the effective SDK tier pin, including profile/shell and
 * per-request overrides. Haiku 5.5's 1M window is native, not a [1m] beta,
 * plain `sonnet` on Sonnet 5+ already runs with a 1M window (#1212), and
 * plain `opus` on Opus 5.6 runs natively at 1M unless 1M is disabled. */
export function contextWindowFor(
  model: string,
  resolvedModel = model === "haiku" ? CANONICAL_HAIKU_MODEL : model,
  disable1mContext = false,
): number {
  if (disable1mContext) return 200_000
  if (resolvedModel === "claude-haiku-5-5") return 1_000_000
  if (hasExtendedContext(model as ClaudeModel)) return 1_000_000
  if (model === "opus" && opusHasNative1mContext(resolvedModel)) return 1_000_000
  return model === "sonnet" && sonnetHasNative1mContext(resolvedModel) ? 1_000_000 : 200_000
}

// Leave space for system instructions, tool schemas, and the generated answer.
export const REPLAY_RESERVE_TOKENS = 64_000

/** The reserve is capped at a tenth of the window so it stays proportionate.
 *  A flat 64k is 6.4% of a 1M window but 32% of a 200k one, and stacked on the
 *  0.9 factor and an estimator that overestimates Latin text it put the 200k
 *  budget at 58% of the window: history was dropped from about 101k real
 *  English tokens, roughly half the window, for conversations that used to fit.
 *  Capping keeps the 1M budget byte-for-byte unchanged and lifts 200k models to
 *  the same ~80% share. Underestimates are still covered by the overflow retry. */
export function replayReserveFor(
  model: string,
  resolvedModel?: string,
  disable1mContext = false,
): number {
  return Math.min(REPLAY_RESERVE_TOKENS, Math.floor(contextWindowFor(model, resolvedModel, disable1mContext) * 0.1))
}

export function replayBudgetFor(
  model: string,
  resolvedModel?: string,
  disable1mContext = false,
): number {
  const configured = replayBudgetOverride()
  if (configured !== undefined) return configured
  return Math.floor(contextWindowFor(model, resolvedModel, disable1mContext) * 0.9) - replayReserveFor(model, resolvedModel, disable1mContext)
}

/** What a cut replay may fill of the window: the rest is for the answer and for
 *  what the estimate of a different cut gets wrong. */
const replayRoom = (window: number): number => window - Math.max(20_000, window * 0.05)

/**
 * The history budget, in estimateTokens' units, for a prompt whose real size is
 * known to be `scale` tokens per estimated one. `fixed` is the estimate of what
 * goes along with every replay: the system prompt and the tools. The model
 * counts them too, and with some hundred tools they are 150k tokens of the
 * window.
 */
export function replayBudgetWithin(limit: number, scale: number, fixed: number): number {
  return Math.max(0, Math.floor(replayRoom(limit) / scale - fixed))
}

/**
 * The most history a first try holds while the real size of an estimated token
 * is unknown, at 3.0 characters each instead of the estimate's 3.5. Only 1M
 * windows reach it. Of 370 replays of large histories to Opus 5.5 and 5.6, none
 * held more than 2.91 characters per token (median 2.26, the fixed part taken
 * off), so this cuts nothing that would have fitted, while a tighter guess of
 * 2.0 would have in one case of eight. Too large a try costs one refused request
 * that names the counts. A larger one still can be refused by the CLI's own
 * estimate, which starts at 2.9M characters of dense text and names none.
 */
export const UNMEASURED_REPLAY_BUDGET = 716_000

/** What the model counted when it last accepted a replay of a conversation. */
export interface MeasuredReplay {
  readonly tokens: number
  /** The estimate of the same input: the history it kept and the fixed part. */
  readonly estimate: number
}

/** Tokens per estimated one at 3.0 characters per token (UNMEASURED_REPLAY_BUDGET). */
const OPTIMISTIC_SCALE = 3.5 / 3

/**
 * The history budget of a request's first replay, in estimateTokens' units.
 *
 * A measurement speaks for what it measured only: one long document, which the
 * estimate counts as 1,600 tokens, says nothing about the text after it. So what
 * was added since counts at the optimistic size, and history is cut before the
 * first try only when even that cannot fit. Cutting too much loses it for good;
 * trying too much costs one refused request.
 */
export function firstReplayBudget(input: {
  /** The model's own budget (replayBudgetFor): never exceeded. */
  readonly cap: number
  readonly window: number
  readonly fixed: number
  /** The estimate of the whole history. */
  readonly history: number
  /** Of a replay this history still holds. */
  readonly measured?: MeasuredReplay
}): number {
  const { cap, window, fixed, history, measured } = input
  const unmeasured = Math.min(cap, UNMEASURED_REPLAY_BUDGET)
  // Taken in a larger window, it does not say what fits this one.
  if (!measured || measured.tokens > window) return unmeasured
  const accepted = measured.estimate - fixed
  if (measured.tokens + (history - accepted) * OPTIMISTIC_SCALE <= window) return cap
  const growth = Math.max(0, Math.floor(replayRoom(window) - measured.tokens)) / OPTIMISTIC_SCALE
  // The fixed part is an estimate too, and tools added since can seem to leave
  // no room at all, so a quarter is always tried. A refusal can still cut lower.
  return Math.min(cap, Math.max(accepted, Math.min(unmeasured, Math.floor(accepted + growth)), Math.floor(cap / 4)))
}

/** Test-only override. Proving the trim against a real model otherwise needs a
 *  six-figure-token conversation, which no gate can afford; with this the live
 *  gate drives the same code path from a handful of turns. */
function replayBudgetOverride(): number | undefined {
  const raw = process.env.MERIDIAN_REPLAY_BUDGET_TOKENS
  if (!raw) return undefined
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined
  return parsed
}

function startsReplayGroup(message: { role: string; content: unknown }): boolean {
  return message.role === "user" && !(Array.isArray(message.content) && message.content.length > 0 &&
    message.content.every(block => block?.type === "tool_result"))
}

/** A replay cut to a budget. Tokens are estimateTokens', not the model's. */
export interface ReplayTrim<T> {
  messages: T[]
  omittedMessages: number
  omittedTokens: number
  omittedBytes: number
  keptTokens: number
}

/** Keep the objective and a contiguous suffix; result-only turns belong to
 * the preceding user request, not a new independently droppable group. */
export function trimReplayHistory<T extends { role: string; content: unknown }>(
  messages: T[], budget: number,
): ReplayTrim<T> {
  const costs = messages.map(message => estimateTokens(message.content))
  const total = costs.reduce((sum, cost) => sum + cost, 0)
  const whole = { messages, omittedMessages: 0, omittedTokens: 0, omittedBytes: 0, keptTokens: total }
  if (total <= budget) return whole
  const lastUser = messages.findLastIndex(startsReplayGroup)
  // No user boundary means there is no safe historical group to discard.
  const liveStart = Math.max(0, lastUser)
  let keptStart = liveStart
  let keptTokens = costs.slice(liveStart).reduce((sum, cost) => sum + cost, 0)
  const keepHead = liveStart > 0 && keptTokens + costs[0]! <= budget && costs[0]! <= budget * 0.1
  if (keepHead) keptTokens += costs[0]!
  const middleStart = keepHead ? 1 : 0
  let end = liveStart
  while (end > middleStart) {
    let start = end - 1
    while (start >= middleStart && !startsReplayGroup(messages[start]!)) start--
    if (start < middleStart) break
    const cost = costs.slice(start, end).reduce((sum, value) => sum + value, 0)
    if (keptTokens + cost > budget) break
    keptTokens += cost
    keptStart = start
    end = start
  }
  const omittedMessages = keptStart - (keepHead ? 1 : 0)
  const omittedTokens = total - keptTokens
  if (!omittedMessages) return whole
  const marker = {
    role: "user",
    content: `[Meridian: ${omittedMessages} earlier messages (~${Math.round(omittedTokens)} tokens) were omitted from this replay to fit the model's context window.]`,
  } as T
  return {
    messages: [...(keepHead ? [messages[0]!] : []), marker, ...messages.slice(keptStart)],
    omittedMessages,
    omittedTokens,
    omittedBytes: messages.slice(middleStart, keptStart).reduce((sum, { content }) =>
      sum + Buffer.byteLength(typeof content === "string" ? content : JSON.stringify(content) ?? ""), 0),
    keptTokens,
  }
}
