/**
 * How a provider's accounts share the work: `balanced` gives every session an
 * account of its own, `round-robin` puts all work on one account until that
 * closes and then moves everything to the next, `automatic` takes whichever
 * the cost of such a move allows, which for ChatGPT is always `balanced`. See profiles-routing.spec.md, "Two
 * strategies".
 *
 * Pure leaf module: no I/O, the caller passes the clock and the figures.
 */

export const ROUTING_STRATEGY_CAPABILITY = "routing-strategy-v1"
/** `automatic` places ChatGPT sessions by room. */
export const CHATGPT_PLACEMENT_CAPABILITY = "chatgpt-placement-v1"
export const ROUTING_STRATEGIES = ["automatic", "balanced", "round-robin"] as const
export type RoutingStrategy = typeof ROUTING_STRATEGIES[number]
export type StrategyInUse = Exclude<RoutingStrategy, "automatic">
/** ChatGPT's `automatic` always balances: OpenAI keeps most of a session's cache across seats, so nothing speaks for piling the work on one. */
export const PROVIDER_STRATEGIES = { claude: ROUTING_STRATEGIES, chatgpt: ["automatic", "round-robin"] } as const satisfies Record<string, readonly RoutingStrategy[]>
export type StrategyProvider = keyof typeof PROVIDER_STRATEGIES
export type RoutingStrategies = Partial<Record<StrategyProvider, RoutingStrategy>>

/** Moving every running session once may cost this share of an account's window. */
export const BALANCE_ABOVE = 0.05
/** It has to stay below this for an hour before everything shares one account again. */
export const ROUND_ROBIN_BELOW = 0.025
const SETTLE_MS = 60 * 60_000

/** What moving every session with a warm cache once would cost, against the smallest account of the pool. */
export interface MoveFigures {
  readonly sessions: number
  readonly units: number
  readonly account: string
  readonly window: "five_hour" | "seven_day"
  readonly windowUnits: number
}

export type StrategyReason = "set" | "above" | "below" | "between" | "unknown" | "by_room"

export interface StrategyStatus {
  readonly setting: RoutingStrategy
  readonly inUse: StrategyInUse
  /** Since when, epoch ms; null for a strategy somebody set. */
  readonly since: number | null
  readonly why: StrategyReason
  readonly figures: MoveFigures | null
  /** `figures.units` over `figures.windowUnits`. */
  readonly share: number | null
  readonly balanceAbove: number
  readonly roundRobinBelow: number
}

const shareOf = (figures: MoveFigures | null): number | null => figures && figures.windowUnits > 0 ? figures.units / figures.windowUnits : null
const LIMITS = { balanceAbove: BALANCE_ABOVE, roundRobinBelow: ROUND_ROBIN_BELOW } as const

/** A `routingStrategy` as a client writes it; undefined when it is not one. */
export function parseRoutingStrategies(value: unknown): RoutingStrategies | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const out: RoutingStrategies = {}
  for (const [provider, strategy] of Object.entries(value)) {
    if (provider !== "claude" && provider !== "chatgpt") return undefined
    const named = PROVIDER_STRATEGIES[provider].find(s => s === strategy)
    if (!named) return undefined
    out[provider] = named
  }
  return out
}

/** A strategy somebody chose. */
export function chosenStrategy(setting: StrategyInUse, figures: MoveFigures | null): StrategyStatus {
  return { setting, inUse: setting, since: null, why: "set", figures, share: shareOf(figures), ...LIMITS }
}

/** ChatGPT: automatic balances by room, and so does a `balanced` saved by an old version. */
export function chatGptStrategy(setting: RoutingStrategy | undefined): StrategyStatus {
  return setting === "round-robin" ? chosenStrategy(setting, null) : { ...chosenStrategy("balanced", null), setting: "automatic", why: "by_room" }
}

export class AutomaticStrategy {
  private inUse: StrategyInUse
  private since: number | undefined
  private lowSince: number | undefined

  /** `start` holds until the figures say otherwise. */
  constructor(start: StrategyInUse) {
    this.inUse = start
  }

  /**
   * Spreading out is immediate: a pile on one account is what costs. Coming
   * together waits until the cost has been low for an hour, so a quiet spell
   * between two bursts changes nothing.
   */
  decide(figures: MoveFigures | null, now: number): StrategyStatus {
    this.since ??= now
    const share = shareOf(figures)
    if (share === null || share >= ROUND_ROBIN_BELOW) this.lowSince = undefined
    else this.lowSince ??= now
    if (share !== null && share > BALANCE_ABOVE) this.use("balanced", now)
    else if (this.lowSince !== undefined && now - this.lowSince >= SETTLE_MS) this.use("round-robin", now)
    const why = share === null ? "unknown" : share > BALANCE_ABOVE ? "above" : share < ROUND_ROBIN_BELOW ? "below" : "between"
    return { setting: "automatic", inUse: this.inUse, since: this.since, why, figures, share, ...LIMITS }
  }

  private use(strategy: StrategyInUse, now: number): void {
    if (this.inUse === strategy) return
    this.inUse = strategy
    this.since = now
  }
}

const NAMES = { balanced: "Balanced", "round-robin": "Round-robin" } as const
const percent = (share: number): string => `${Number((100 * share).toFixed(100 * share < 9.95 ? 1 : 0))}%`

/** The status in one sentence, for a person. */
export function describeStrategy(status: StrategyStatus): string {
  const { setting, inUse, why, figures, share } = status
  if (why === "by_room") return "By room: a session stays on its seat while its cache is warm, and otherwise goes to the seat with the most left until it renews. OpenAI keeps most of a session's cache when it changes seat, so spreading costs next to nothing."
  const cost = figures && share !== null
    ? `moving ${figures.sessions === 1 ? "the one running session" : `the ${figures.sessions} running sessions`} once would use ${percent(share)} of ${figures.account}'s ${figures.window === "five_hour" ? "five hours" : "week"}`
    : undefined
  if (setting !== "automatic") return `${NAMES[inUse]}, as set${cost ? `: ${cost}` : ""}.`
  if (!cost) return `${NAMES[inUse]}, until it is known what moving the running sessions would cost.`
  const rule = inUse === "balanced"
    ? why === "above" ? `the limit is ${percent(BALANCE_ABOVE)}` : `below ${percent(ROUND_ROBIN_BELOW)} for an hour they share one account`
    : `above ${percent(BALANCE_ABOVE)} each gets an account of its own`
  return `${NAMES[inUse]}, chosen automatically: ${cost}; ${rule}.`
}
