import { contextWindowFor, type ContextWindowOptions } from "./claudeModels"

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
  options?: ContextWindowOptions,
): number {
  return Math.min(REPLAY_RESERVE_TOKENS, Math.floor(contextWindowFor(model, resolvedModel, options) * 0.1))
}

export function replayBudgetFor(
  model: string,
  resolvedModel?: string,
  options?: ContextWindowOptions,
): number {
  const configured = replayBudgetOverride()
  if (configured !== undefined) return configured
  return Math.floor(contextWindowFor(model, resolvedModel, options) * 0.9) - replayReserveFor(model, resolvedModel, options)
}

/**
 * The history budget, in estimateTokens' units, for a prompt whose real size is
 * known to be `scale` tokens per estimated one. `fixed` is the estimate of what
 * goes along with every replay: the system prompt and the tools. The model
 * counts them too, and with some hundred tools they are 150k tokens of the
 * window. A twentieth of the window stays free, at least 20k tokens, for the
 * answer and for what the estimate of a different cut gets wrong.
 */
export function replayBudgetWithin(limit: number, scale: number, fixed: number): number {
  const room = limit - Math.max(20_000, limit * 0.05)
  return Math.max(0, Math.floor(room / scale - fixed))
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

/** The history budget of a request's first replay, in estimateTokens' units. */
export function firstReplayBudget(input: {
  /** The model's own budget (replayBudgetFor): never exceeded. */
  readonly cap: number
  readonly window: number
  /** Tokens the model counted per estimated one in this conversation, if seen. */
  readonly scale?: number
  readonly fixed: number
  /** The estimate of the whole history. */
  readonly history: number
}): number {
  const { cap, window, scale, fixed, history } = input
  if (scale === undefined) return Math.min(cap, UNMEASURED_REPLAY_BUDGET)
  if (scale * (history + fixed) <= window) return cap
  // The fixed part is an estimate as well. In a much smaller window than the one
  // measured it can seem to fill it, so a quarter is always tried.
  return Math.min(cap, Math.max(replayBudgetWithin(window, scale, fixed), Math.floor(cap / 4)))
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
