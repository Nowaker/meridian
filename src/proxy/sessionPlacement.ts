/**
 * What `sessionAdmission.ts` needs from the running server: who a request
 * belongs to, what is known about each account, and the words for a decision.
 * See profiles-routing.spec.md, "Every session has a home account".
 *
 * No I/O and no imports from `server.ts` or `session/`; the server passes
 * readings, plans and limits in.
 */

import { normalizeClaudeModelId } from "../claudeModelId"
import { resolveModelPricing } from "../telemetry/pricing"
import type { UsageStep } from "../telemetry/types"
import type { AccountLimit } from "./accountLimits"
import type { RestingPlace } from "./renewalWait"
import type { MoveFigures } from "./routingStrategy"
import {
  requestSize, SessionAdmission,
  type AccountView, type AdmissionAccount, type AdmissionWindow, type Outlook, type Placement, type SessionOutlook, type TokenCounts,
} from "./sessionAdmission"

export const SESSION_PLACEMENT_CAPABILITY = "session-placement-v1"
export const SESSION_OUTLOOK_CAPABILITY = "session-outlook-v1"
/** How long an answer about the hours left holds. */
export const OUTLOOK_VALID_MS = 5 * 60_000

const FIVE_MINUTES = 5 * 60_000
const HOUR = 60 * 60_000
/** A look compares accounts, which a turn that stays otherwise never does. */
const PULL_LOOK_EVERY_MS = 30_000

/** Who a request belongs to, as far as its account is concerned. */
export interface PlacementIdentity {
  /** Null when nothing identifies the conversation. */
  readonly key: string | null
  /** The key is a fingerprint, which several conversations may share. */
  readonly sharedKey: boolean
  readonly sideCall: boolean
  readonly besideKey: string | undefined
  readonly size: number
  readonly model: string
  readonly modelWeight: number
  readonly cacheTtlMs: number
}

export function identifyPlacement(input: {
  readonly adapter: string
  /** The request's own session key, its conversation's root, and the client's session. */
  readonly sessionId: string | undefined
  readonly rootId: string | undefined
  readonly clientId: string | undefined
  readonly fingerprintKey: string | null
  readonly sideCall: boolean
  readonly fiveMinuteCache: boolean
  readonly body: { readonly model?: unknown; readonly system?: unknown; readonly tools?: unknown; readonly messages?: unknown }
}): PlacementIdentity {
  const { sessionId } = input
  const parent = [input.rootId, input.clientId].find(id => id !== undefined && id !== sessionId)
  const model = normalizeClaudeModelId(typeof input.body.model === "string" ? input.body.model : "")
  return {
    key: sessionId ? `${input.adapter}:${sessionId}` : input.fingerprintKey,
    sharedKey: !sessionId,
    sideCall: input.sideCall,
    besideKey: sessionId && parent ? `${input.adapter}:${parent}` : undefined,
    size: requestSize(input.body),
    model,
    modelWeight: modelWeightOf(model),
    cacheTtlMs: input.fiveMinuteCache ? FIVE_MINUTES : HOUR,
  }
}

const OPUS_INPUT_PRICE = resolveModelPricing("opus")?.inputPerMTok ?? 4

/** A model's list price relative to Opus; an unknown one counts as Opus. */
export function modelWeightOf(model: string): number {
  return (resolveModelPricing(model)?.inputPerMTok ?? OPUS_INPUT_PRICE) / OPUS_INPUT_PRICE
}

/** Usage counters of one answer, as the SDK reports them. */
export interface ServedUsage {
  readonly input_tokens?: number
  readonly output_tokens?: number
  readonly cache_read_input_tokens?: number
  readonly cache_creation_input_tokens?: number
}

/** One observed usage window of an account, from any source. */
export interface WindowObservation {
  readonly type: string | undefined
  readonly utilization: number | null | undefined
  readonly resetsAt: number | null | undefined
  readonly at: number
}

export interface AccountFacts {
  readonly planWeight: number | null
  readonly observations: readonly WindowObservation[]
  /** Share of each window the account's reserves let work use now. */
  readonly reserves?: Readonly<Partial<Record<AdmissionWindow, number>>>
  readonly limit?: AccountLimit
}

export interface FactsScope {
  readonly reserves: boolean
  readonly limits: boolean
}

/** What is known about the accounts at one moment. */
export interface FactsReader {
  readonly factsOf: (id: string) => AccountFacts
  /** Why published account limits did not count, when they were wanted. */
  readonly limitsGap?: "missing" | "old"
}

export class SessionPlacement {
  private readonly admission = new SessionAdmission()
  private pullLookedAt = Number.NEGATIVE_INFINITY

  /** `read` is called once for a decision that compares accounts, and not at all for a session that stays. */
  constructor(private readonly read: (scope: FactsScope) => FactsReader) {}

  /** The account for this request, booked before it returns. Undefined without accounts. */
  place(identity: PlacementIdentity, options: {
    readonly now: number
    readonly accounts: readonly string[]
    readonly forced?: string
    readonly knownHome?: string
    /** One of the accounts holds allowance about to be lost: a running session may be pulled onto it. */
    readonly pull?: boolean
  } & FactsScope): (Placement & Pick<FactsReader, "limitsGap">) | undefined {
    const { now, forced, knownHome, accounts } = options
    if (accounts.length === 0) return undefined
    const request = { ...identity, now, forced, knownHome }
    const named = { ...request, accounts: accounts.map(id => ({ id })) }
    const known = (reader: FactsReader) => accounts.map(id => this.account(id, reader.factsOf(id)))
    if (options.pull && now - this.pullLookedAt >= PULL_LOOK_EVERY_MS) {
      const pulled = this.admission.pull(named, () => {
        this.pullLookedAt = now
        return known(this.read(options))
      })
      if (pulled) return pulled
    }
    const settled = this.admission.settled(named)
    if (settled) return settled
    const reader = this.read(options)
    const placement = this.admission.place({ ...request, accounts: known(reader) })
    return placement && { ...placement, limitsGap: reader.limitsGap }
  }

  restingPlace(identity: PlacementIdentity): RestingPlace | undefined {
    return this.admission.restingPlace(identity)
  }

  /** An answered request. `spendOnly` for work that is not the conversation's own turn. */
  served(identity: PlacementIdentity, account: string, usage: ServedUsage, at: number, spendOnly: boolean): void {
    this.admission.observeStep({
      key: identity.key, sharedKey: identity.sharedKey, account, at, size: identity.size, model: identity.model, modelWeight: identity.modelWeight,
      cacheTtlMs: wroteFiveMinuteCache(usage) ? FIVE_MINUTES : identity.cacheTtlMs, spendOnly: spendOnly || identity.sideCall,
      tokens: tokensOf(usage),
    })
  }

  /** A keepalive beat read the session's cache on `account`: it lives on from `at`. */
  keptWarm(key: string, account: string, model: string, usage: ServedUsage, at: number): void {
    const known = normalizeClaudeModelId(model)
    this.admission.observeStep({
      key, account, at, model: known, modelWeight: modelWeightOf(known), keepalive: true,
      cacheTtlMs: wroteFiveMinuteCache(usage) ? FIVE_MINUTES : HOUR, tokens: tokensOf(usage),
    })
  }

  renameAccount(from: string, to: string): void {
    this.admission.renameAccount(from, to)
  }

  /** Homes, sizes and spending from recorded answers, oldest first. `accountOf` gives a renamed account its present name. */
  restore(steps: readonly UsageStep[], accountOf: (profileId: string) => string = id => id): void {
    for (const step of steps) {
      // Rows from before session keys were recorded name the client's session only.
      const key = step.sessionKey ?? (step.clientSessionId === undefined ? "" : `${step.adapter ?? "opencode"}:${step.clientSessionId}`)
      const model = normalizeClaudeModelId(step.model)
      this.admission.observeStep({
        key: key || null, sharedKey: key.startsWith("fp:"), account: accountOf(step.profileId), at: step.timestamp, model, modelWeight: modelWeightOf(model), spendOnly: key === "", keepalive: step.keepalive,
        tokens: { input: step.inputTokens, output: step.outputTokens, cacheRead: step.cacheReadInputTokens, cacheWrite: step.cacheCreationInputTokens },
      })
    }
  }

  view(accounts: readonly string[], now: number): AccountView[] {
    const { factsOf } = this.read({ reserves: true, limits: true })
    return this.admission.view(accounts.map(id => this.account(id, factsOf(id))), now)
  }

  /** How long the named accounts can carry ordinary work. */
  outlook(accounts: readonly string[], now: number): Outlook {
    const { factsOf } = this.read({ reserves: true, limits: true })
    return this.admission.outlook(accounts.map(id => this.account(id, factsOf(id))), now)
  }

  /** Moving everything once, against the smallest of the named accounts; null without one. */
  moveFigures(accounts: readonly string[], now: number): MoveFigures | null {
    const { factsOf } = this.read({ reserves: true, limits: true })
    const smallest = this.admission.smallest(accounts.map(id => this.account(id, factsOf(id))), now)
    return smallest ? { ...this.admission.movingAll(now), ...smallest } : null
  }

  sessionOutlook(sessionId: string): SessionOutlook | undefined {
    return this.admission.sessionOutlook(sessionId)
  }

  private account(id: string, facts: AccountFacts): AdmissionAccount {
    for (const { type, utilization, resetsAt, at } of [...facts.observations].sort((a, b) => a.at - b.at)) {
      if ((type !== "five_hour" && type !== "seven_day") || typeof utilization !== "number") continue
      this.admission.observeReading({ account: id, window: type, utilization, resetsAt: resetsAt ?? null, at, planWeight: facts.planWeight })
    }
    const lowest = (...shares: (number | undefined)[]) => Math.min(1, ...shares.filter(share => share !== undefined))
    return {
      id, planWeight: facts.planWeight, closesAt: facts.limit?.closesAt, useUpFirst: facts.limit?.useUpFirst,
      limits: {
        five_hour: lowest(facts.reserves?.five_hour, facts.limit?.fiveHour),
        seven_day: lowest(facts.reserves?.seven_day, facts.limit?.sevenDay),
      },
    }
  }
}

function tokensOf(usage: ServedUsage): TokenCounts {
  return {
    input: usage.input_tokens ?? 0, output: usage.output_tokens ?? 0,
    cacheRead: usage.cache_read_input_tokens ?? 0, cacheWrite: usage.cache_creation_input_tokens ?? 0,
  }
}

function wroteFiveMinuteCache(usage: ServedUsage): boolean {
  const creation: unknown = Reflect.get(usage, "cache_creation")
  if (typeof creation !== "object" || creation === null) return false
  const written: unknown = Reflect.get(creation, "ephemeral_5m_input_tokens")
  return typeof written === "number" && written > 0
}

const MOMENT = {
  resident: "it lives there", new: "a new session", compacted: "just compacted", cold: "its prompt cache had expired",
  closed: "its account takes no work now",
} as const
const CHOICE = {
  home: "it stays", fits: "first in the order with room", most_room: "no account has room for it, this one has the most left",
  forced: "the account is forced", beside: "it carries most of its parent's history, which is cached there",
  pulled: "a busy session, because what is left of this account's week would be lost",
} as const
const PASSED = { no_room: "no room", reload_too_large: "closes too soon to be worth loading its history", unproven: "no recent usage reading" } as const

const count = (tokens: number): string => tokens >= 1_000_000 ? `${(tokens / 1_000_000).toFixed(1)}M` : `${Math.round(tokens / 1000)}k`

/** A placement in plain words, for the log. */
export function describePlacement(identity: PlacementIdentity, placement: Placement & Pick<FactsReader, "limitsGap">): string {
  const passed = placement.passedOver.map(p => `${p.account} (${PASSED[p.why]})`).join(", ")
  return `${identity.key ?? "a request without a session"} -> ${placement.account}`
    + `${placement.from !== undefined && placement.from !== placement.account ? `, from ${placement.from}` : ""}`
    + `: ${placement.choice === "pulled" ? "moved with a warm cache" : MOMENT[placement.moment]}, about ${count(placement.context)} tokens to load; ${CHOICE[placement.choice]}`
    + `${placement.room === null ? "" : `, ${count(Math.max(0, placement.room))} units free before it`}`
    + `${passed ? `. Passed over: ${passed}` : ""}`
    + `${placement.limitsGap ? `. Counted without the supervisor's account limits (${placement.limitsGap === "old" ? "older than 15 minutes" : "none published"})` : ""}`
}
