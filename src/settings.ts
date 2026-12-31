/**
 * Persistent server settings.
 *
 * Stored in ~/.config/meridian/settings.json (MERIDIAN_CONFIG_DIR moves the
 * directory). Survives proxy restarts.
 * Shared between CLI, UI, and API — browser localStorage is only used
 * for client-only preferences (theme, collapsed sections, etc.).
 *
 * Lives at the src root, beside env.ts, rather than under proxy/, because
 * telemetry reads it too and telemetry may not import from proxy —
 * dependencies flow proxy → telemetry only. env.ts is the existing precedent
 * for "configuration both layers need"; a copy of the path logic in each
 * would be two things to keep agreeing about MERIDIAN_CONFIG_DIR.
 *
 * Leaf module: node builtins only, no imports from anywhere in the tree.
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"
import { configPath } from "./configDir"
import type { ClaudeExtraUsagePolicy, PriorityFailbackPolicy } from "./proxy/routing"
import type { UsageReserveMap } from "./proxy/usageReserve"
import type { ClaudeExecutableMode } from "./proxy/claudeExecutablePreference"
import type { PageLayout } from "./telemetry/pageLayout"
import type { ForcedProfile } from "./proxy/forcedProfile"
import type { AccountLimitsMap } from "./proxy/accountLimits"
import type { RoutingStrategies } from "./proxy/routingStrategy"

/**
 * Resolve the settings file path.
 *
 * Resolved per call rather than frozen at import time so tests can redirect
 * it via MERIDIAN_CONFIG_DIR (see `src/__tests__/preload.ts`). Without the
 * override the path is exactly what it has always been, so existing installs
 * are unaffected. See configDir.ts for the resolution rule itself.
 */
function settingsFile(): string {
  return configPath("settings.json")
}

export interface CacheKeepaliveDefault {
  enabled: boolean
  /** Beats per idle period. MERIDIAN_CACHE_KEEPALIVE_MAX_BEATS wins. */
  maxBeats: number
}

export interface MeridianSettings {
  /** Last active profile ID — restored on proxy startup */
  activeProfile?: string
  /** Profile routing mode (#383, priority spec): "active" (default),
   *  "sticky", or "priority". MERIDIAN_ROUTING env var takes precedence. */
  routing?: string
  /** Priority-mode pool order (highest priority first). Falls back to
   *  profiles.json order. MERIDIAN_PROFILE_ORDER env var takes precedence. */
  profileOrder?: string[]
  priorityFailback?: PriorityFailbackPolicy
  /** Pool-routing weekly reserve per profile id, in percent (e.g.
   *  `{ "personal": 20 }`). MERIDIAN_WEEKLY_RESERVE env var takes precedence. */
  weeklyReserve?: Record<string, number>
  routingExcludedProfiles?: string[]
  routingManagedExcludedProfiles?: string[]
  /**
   * The order `x-meridian-require: cvp` work tries Claude profiles in, owned
   * by a cybersec switcher apart from `profileOrder`; empty or unset falls
   * back to the pool order. Unflagged work never reads it.
   */
  cvpProfileOrder?: string[]
  /** The profile that leads `x-meridian-require: cvp` work when it holds access on the model. */
  cvpActiveProfile?: string
  /**
   * The cybersec switcher's own managed exclusions: out of unpinned cvp work,
   * which reads this list instead of `routingManagedExcludedProfiles`.
   */
  cvpManagedExcludedProfiles?: string[]
  /**
   * The supervisor's last `routingManagedExclusionEvidence` for the Claude
   * managed list, as it was accepted, so a restart routes as before it until
   * the supervisor pushes again. Written only through `PUT /settings/api/routing`.
   */
  routingManagedExclusionEvidence?: { version: 1; observedAt: number; reasons: Record<string, string> }
  /**
   * Whether unpinned plain Claude work without `x-meridian-cybersec-preservation`
   * keeps off the profiles managed-excluded as `cybersec-preserved`. Unset is on.
   */
  cybersecPreservationDefault?: boolean
  /**
   * Profiles held out of rotation by a supervisor, for a measured run: no
   * unpinned work, failover or warm reaches them, but a request pinned with
   * `x-meridian-profile` is served there. Written through
   * `PUT /settings/api/routing`; re-read per request.
   */
  routingHeldProfiles?: string[]
  /**
   * Per profile id, why the supervisor keeps it out of work, in its own
   * words; shown when someone tries to activate it. Written through
   * `PUT /settings/api/routing` with the lists.
   */
  routingManagedReasons?: Record<string, string>
  /**
   * The boss's override: `POST /profiles/active` with `force: true` may
   * activate a Claude profile or a ChatGPT seat a supervisor keeps out
   * (managed exclusion, hold or usage reserve). Off unless switched on in
   * Settings, Routing.
   */
  allowForcingForbiddenProfile?: boolean
  /** The Claude profile forced active and until when (proxy/forcedProfile.ts). */
  forcedActiveProfile?: ForcedProfile
  /** The ChatGPT seat forced active, with its seat id, and until when; apart from the Claude force because its pointer is. */
  forcedActiveChatGptProfile?: ForcedProfile
  /**
   * Per profile id, how far work may take its 5-hour and weekly windows
   * (proxy/usageReserve.ts). Written by a supervisor through
   * `PUT /settings/api/routing`; re-read per request.
   */
  usageReserves?: UsageReserveMap
  /**
   * `active+priority`: whether each session keeps a home account of its own
   * (proxy/sessionPlacement.ts). `routingStrategy.claude` says the same with a
   * third choice and wins; false here reads as `round-robin`, true as
   * `balanced`. MERIDIAN_SESSION_PLACEMENT wins over both.
   */
  sessionPlacement?: boolean
  /**
   * Whether a session that moved here from another Meridian is pulled from it
   * and resumed instead of replayed (proxy/sessionTransfer.ts). Unset is on;
   * MERIDIAN_SESSION_PULL wins.
   */
  sessionPull?: boolean
  /**
   * The Meridians a moved session may be pulled from, as HTTPS origins
   * (`https://meridian-dev.mini.ts.nowaker.net`). Nothing else is asked, and
   * an address a request names is used only when it is on this list.
   * MERIDIAN_SESSION_PULL_PEERS (comma-separated) wins.
   */
  sessionPullPeers?: string[]
  /** How each provider's accounts share the work (proxy/routingStrategy.ts). Unset is `automatic`. */
  routingStrategy?: RoutingStrategies
  /**
   * The longest a session may wait for its account's five hours to renew, in
   * minutes, 0 to 20 (proxy/renewalWait.ts). Unset is 10, 0 never waits.
   * MERIDIAN_RENEWAL_WAIT_MINUTES wins.
   */
  renewalWaitMinutes?: number
  /** The supervisor's last accepted `routingAccountLimits`, as written (proxy/accountLimits.ts). */
  routingAccountLimits?: AccountLimitsMap
  /**
   * The Claude profile a person made active: it is offered new sessions first
   * until it closes or the pointer moves. Unset when something else moved it.
   */
  activeProfilePicked?: string
  /** Pool routing: when an account on Extra Usage may take work (`reserve`
   *  default). MERIDIAN_CLAUDE_EXTRA_USAGE env var takes precedence. */
  claudeExtraUsage?: ClaudeExtraUsagePolicy
  /** The ChatGPT seat (accountUserId) unpinned ChatGPT turns go to first; POST /profiles/active. */
  chatGptActiveSeat?: string
  /** `chatGptActiveSeat` while a person's pick: under placement by room it is offered new sessions first, until it is refused or the pointer moves. */
  chatGptActiveSeatPicked?: string
  /** Operator-chosen profile ids for ChatGPT seats, keyed by seat id (accountUserId). */
  chatGptProfileNames?: Record<string, string>
  /**
   * Former ids of renamed ChatGPT seats, keyed by seat id. The ChatGPT half of
   * a Claude profile's `aliases`: a request, link or exclusion naming one still
   * reaches the seat until a profile takes that name again.
   */
  chatGptProfileAliases?: Record<string, string[]>

  /**
   * Keep telemetry in SQLite instead of memory, so it survives a restart.
   * MERIDIAN_TELEMETRY_PERSIST takes precedence.
   *
   * The four telemetry keys below differ from every other setting here in one
   * way that the UI must not hide: the stores are built once at startup, so a
   * change to any of them does nothing until the proxy is restarted. Routing
   * is re-read per request; these are not, and cannot be without swapping a
   * store out from under in-flight writes.
   */
  telemetryPersist?: boolean
  /** Days before persisted telemetry is deleted. MERIDIAN_TELEMETRY_RETENTION_DAYS wins. */
  telemetryRetentionDays?: number
  /** Rows the in-memory ring holds. Ignored when persisting. MERIDIAN_TELEMETRY_SIZE wins. */
  telemetrySize?: number
  /** Entries the in-memory diagnostic log ring holds. MERIDIAN_DIAGNOSTIC_LOG_SIZE wins. */
  diagnosticLogSize?: number

  integrations?: MeridianIntegrationSettings

  /** ChatGPT gateway features. Re-read per request; resolved in proxy/chatgpt/features.ts. */
  chatgpt?: ChatGptFeatureSettings

  /** Event hook targets; validated and delivered in proxy/hooks.ts. Re-read per event. */
  hooks?: MeridianHookSettings
  /**
   * The address people reach this instance at, e.g. https://meridian.example.
   * Public OAuth callback URLs are built on it. MERIDIAN_PUBLIC_URL wins; when
   * neither is set, the address the sign-in was started from is used.
   */
  publicUrl?: string
  /** Usage-only peer origin; MERIDIAN_FOLLOW_USAGE_FROM wins. Null turns it off. */
  followUsageFrom?: string | null
  /**
   * Sentry-protocol DSN (GlitchTip, Sentry) that Meridian's own uncaught
   * exceptions and unhandled rejections are reported to. Unset means off.
   * MERIDIAN_ERROR_REPORTING_DSN wins. Read once at startup.
   */
  errorReportingDsn?: string
  /**
   * Opt-in: when set (1-3650), Claude Code's own retention cleanup runs in
   * Meridian's SDK children and deletes its files older than this many days in
   * each profile's config directory. Unset is off.
   * MERIDIAN_TRANSCRIPT_RETENTION_DAYS wins, and a profile whose own
   * settings.json names `cleanupPeriodDays` keeps that. Re-read on every
   * request; see proxy/transcriptRetention.ts.
   */
  transcriptRetentionDays?: number
  /**
   * Conversation retention (proxy/conversationRetention.ts): release a
   * conversation's mapping, and the transcripts it pins, once unused for this
   * many hours. Default 72; 0 is off. MERIDIAN_TRANSCRIPT_MAX_IDLE_HOURS wins.
   */
  transcriptMaxIdleHours?: number
  /**
   * Conversation retention: most MiB of mapped transcripts one profile's
   * config directory may hold; the least recently used conversations are
   * released past it. Default 1024; 0 is off.
   * MERIDIAN_TRANSCRIPT_MAX_PROFILE_MB wins.
   */
  transcriptMaxProfileMb?: number
  /** Ask the npm registry once a day whether a newer Meridian is published.
   *  Off unless switched on: an instance only reaches a third party on a timer
   *  because someone asked it to. The header shows the running version either
   *  way. MERIDIAN_NO_UPDATE_CHECK=1 forces it off regardless. */
  checkForUpdates?: boolean
  /** Keep idle one-hour-cache sessions warm with a few small cache-read
   *  requests (prompt-cache keepalive). Off unless switched on, because each
   *  one counts against the account's usage. MERIDIAN_CACHE_KEEPALIVE wins.
   *  Re-read per turn and per scheduler tick. `"client"` tracks sessions but
   *  beats only when a client asks (`POST /v1/sessions/:key/cache-beat`). */
  cacheKeepalive?: boolean | "client"
  /** The default of whoever runs this instance, where a person set no
   *  `cacheKeepalive`. Written through `PUT /settings/api/cache-keepalive`. */
  cacheKeepaliveSupervisor?: CacheKeepaliveDefault
  /** Name the machine Meridian runs on beside the site header's status, so
   *  several instances can be told apart at a glance. Off unless switched on,
   *  because it also publishes the hostname in the unauthenticated /health. */
  showHostname?: boolean
  /** How much of the window the web pages use: "contained" (default) keeps
   *  them in a centered column, "wide" spans the window. Read on every page
   *  load, so a change shows on the next reload. */
  layout?: PageLayout
  /** Leave Fable resets off `/` and `/profiles` for an account on pace to use
   *  at most `lowFableUsePercent` of its weekly Fable allowance. Display only;
   *  off unless switched on. */
  hideLowUseFableResets?: boolean
  /** What counts as low Fable use, in percent of the week's allowance (default
   *  25). Kept while `hideLowUseFableResets` is off. */
  lowFableUsePercent?: number
  /** Which Claude Code executable runs each turn: "system" (default) prefers
   *  the `claude` on PATH, "bundled" the copy Meridian ships with, "custom"
   *  `claudeExecutablePath`. MERIDIAN_CLAUDE_PATH wins over all three. Read
   *  whenever the executable is resolved, so a change applies to the next turn. */
  claudeExecutable?: ClaudeExecutableMode
  /** The absolute path custom mode runs. Kept when another mode is chosen, so
   *  switching back does not mean typing it again. */
  claudeExecutablePath?: string
  claudeSdkAccessOnly?: boolean

  /**
   * When `/readyz` declares a connection outage on this instance's configured
   * Claude egress: after at
   * least `upstreamUnreachableMinFailures` connection failures (default 3)
   * spanning `upstreamUnreachableAfterMs` (default 120000) with no qualifying configured-egress transport answer
   * in between. It then holds for `upstreamUnreachableHoldMs` after
   * the latest failure (default 300000; 0 never fails readiness) before letting
   * traffic back in. MERIDIAN_UPSTREAM_UNREACHABLE_AFTER_MS / _HOLD_MS /
   * _MIN_FAILURES win over CLAUDE_PROXY_* aliases and persisted numeric
   * fields. Invalid values fall back safely. Re-read on every evaluation.
   */
  upstreamUnreachableAfterMs?: number
  upstreamUnreachableHoldMs?: number
  upstreamUnreachableMinFailures?: number
}

/** Webhooks get the event as a JSON POST body, commands as JSON on stdin. Absent `events` = all. */
export type MeridianHookSettings = {
  webhooks?: Array<{ url: string; events?: string[] }>
  commands?: Array<{ command: string; events?: string[] }>
}

/** What the operator saved; absent keys take the defaults in proxy/chatgpt/features.ts. */
export type ChatGptFeatureSettings = {
  thinkingPassthrough?: boolean
  /** "client" | "auto" | "concise" | "detailed"; see ChatGptReasoningSummary. */
  reasoningSummary?: string
  maxBudgetUsd?: number
  fallbackModel?: string
  /** "never" | "reserve" | "immediately"; see ChatGptCreditsPolicy. */
  creditsPolicy?: string
  /** Seat id (accountUserId) -> policy overriding `creditsPolicy` for that seat. */
  seatCreditsPolicy?: Record<string, string>
  /** "before-credits" | "after-credits"; see ChatGptFreeSeatOrder. */
  freeSeatOrder?: string
  /** Seat id (accountUserId) -> hours between renewals, overriding the default for that seat. */
  seatRenewalHours?: Record<string, number>
  /** Banked reset auto-redeem; see ResetAutoRedeemSettings in proxy/chatgpt/resetPolicy.ts. */
  resetAutoRedeem?: boolean
  resetNearEmptyPoints?: number
  resetSafetyMarginHours?: number
  resetAskAheadHours?: number
  resetRenewalWaitHours?: number
}

/**
 * A type alias rather than an interface so it carries an implicit index
 * signature: flags written by a newer build survive a round-trip through an
 * older one.
 */
export type MeridianIntegrationSettings = {
  /** ChatGPT account usage windows, read with the accounts' own access tokens. Never refreshes. */
  codexUsage?: boolean
}

/** On unless the operator turned it off; off means no usage request at all. */
export function isCodexUsageEnabled(settings: MeridianSettings): boolean {
  return settings.integrations?.codexUsage ?? true
}

/**
 * Accepted range for each numeric telemetry setting, and the reason for it.
 *
 * Lives here rather than in the route so the form and the validator read the
 * same numbers: a page that offers a value the API rejects is a worse bug than
 * either bound being slightly wrong.
 *
 * The upper bounds guard a value that only takes effect on the next start, so
 * a typo is not discovered until a restart that then fails or thrashes. Both
 * ring sizes are whole request/log records held in memory; a million rows is
 * hundreds of megabytes of resident heap, which is not a setting anyone means
 * to type. Retention is capped at ten years because SQLite cleanup deletes by
 * a cutoff, and a cutoff further out than the data's usefulness simply never
 * deletes anything.
 */
export const TELEMETRY_SETTING_LIMITS = {
  telemetryRetentionDays: { min: 1, max: 3650 },
  telemetrySize: { min: 10, max: 1_000_000 },
  diagnosticLogSize: { min: 10, max: 1_000_000 },
} as const satisfies Record<string, { min: number; max: number }>

/** Accepted range and default of `lowFableUsePercent`. Most accounts use a tenth
 *  of their Fable or less, so a quarter separates them from the ones that do use it. */
export const LOW_FABLE_USE_PERCENT = { min: 1, max: 100, default: 25 } as const

export function isLowFableUsePercent(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= LOW_FABLE_USE_PERCENT.min && value <= LOW_FABLE_USE_PERCENT.max
}

/** The Fable reset display settings in force; a value that is not usable reads as the default. */
export function resolveFableResetDisplay(settings: MeridianSettings): { hideLowUseFableResets: boolean; lowFableUsePercent: number } {
  const { hideLowUseFableResets, lowFableUsePercent } = settings
  return {
    hideLowUseFableResets: hideLowUseFableResets === true,
    lowFableUsePercent: isLowFableUsePercent(lowFableUsePercent) ? lowFableUsePercent : LOW_FABLE_USE_PERCENT.default,
  }
}

/** Read settings from disk. Returns empty object if file doesn't exist or is invalid. */
export function loadSettings(): MeridianSettings {
  const file = settingsFile()
  try {
    if (!existsSync(file)) return {}
    return JSON.parse(readFileSync(file, "utf-8"))
  } catch {
    return {}
  }
}

/** Undefined indicates invalid input; null is an explicit off switch. */
export function parseFollowUsageFrom(value: unknown): string | null | undefined {
  if (value === null) return null
  if (typeof value !== "string" || !/^https?:\/\/[^/?#@\\\s]+\/?$/i.test(value)) return undefined
  try {
    return new URL(value).origin
  } catch {
    return undefined
  }
}

export function resolveFollowUsageFrom(settings: MeridianSettings): string | null {
  const env = process.env.MERIDIAN_FOLLOW_USAGE_FROM ?? process.env.CLAUDE_PROXY_FOLLOW_USAGE_FROM
  return parseFollowUsageFrom(env === undefined ? settings.followUsageFrom : env) ?? null
}

/** Write settings to disk. Merges with existing settings (doesn't clobber unknown keys). */
export function saveSettings(patch: Partial<MeridianSettings>): MeridianSettings {
  const file = settingsFile()
  const current = loadSettings()
  const merged = { ...current, ...patch }
  if (patch.followUsageFrom !== undefined) {
    const origin = parseFollowUsageFrom(patch.followUsageFrom)
    if (origin === undefined) throw new TypeError("followUsageFrom must be an HTTP(S) origin or null")
    merged.followUsageFrom = origin
  }
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(merged, null, 2) + "\n", { encoding: "utf-8", mode: 0o600 })
  return merged
}

/** Get a single setting value, or undefined if not set. */
export function getSetting<K extends keyof MeridianSettings>(key: K): MeridianSettings[K] {
  return loadSettings()[key]
}

/** Update a single setting. */
export function setSetting<K extends keyof MeridianSettings>(key: K, value: MeridianSettings[K]): MeridianSettings {
  return saveSettings({ [key]: value })
}
