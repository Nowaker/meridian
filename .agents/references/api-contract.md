---
id: api-contract
type: architecture-design
title: Stable public API and plugin contract
status: active
parent: architecture
---

# Plugin API boundaries

## Stable API Contract

External plugins depend on these interfaces. **Changes require project owner approval; an explicit request for that contract change supplies it.**

| Interface | Location | Used by |
|-----------|----------|---------|
| `startProxyServer(config)` → `ProxyInstance` | `server.ts` | Plugins that spawn proxy instances |
| `ProxyInstance.close()` | `types.ts` | Plugins for graceful shutdown |
| `initializeProxyBookkeeping()` → opaque `ProxyBookkeepingHandle` with `close(): Promise<void>` | `session/bookkeeping/embedding.ts`, exported by `server.ts` | Owner-approved #1277 opt-in SQL embedding; JSON returns undefined, native SQL/path/readers stay private, successful close joins admitted durable work |
| `clearSessionCache(): Promise<void>` | `session/cache.ts`, exported by `server.ts` | Owner-approved #1244/#1277 cleanup: reset memory immediately; await ordered durable cleanup, retaining its best-effort error policy |
| `ProxyConfig` type | `types.ts` | Plugin configuration |
| `x-opencode-session` header | `adapters/opencode.ts` | Session tracking from agent plugins |
| Generic OpenAI `x-session-id` on `/v1/chat/completions` | `adapters/openai.ts`, `server.ts` | Owner-approved #1441: distinct conversation identity after the existing OpenCode/session-affinity keys and agent scoping; blank values keep the headerless path |
| Request header `x-meridian-system-prompt-reset: 1` (`1`, `true` or `yes`) and `POST /v1/sessions/:key/system-prompt-reset` answering `{session, pending: true}` | `server.ts`, `systemPromptReset.ts` | Owner-approved 2026-11-18 (qst_1ed9ade84001LMCKfukbbmorRD). A conversation with a stored SDK session replays its client history into a fresh one (`replay=system-prompt-reset`), so Claude Code renders the client's current system prompt instead of the one its transcript recorded. The endpoint arms the reset for a raw client session key (OpenCode's `x-opencode-session`) until a turn of that key publishes; it is process-local and gated by `/v1/*` auth. Additive: requests without either are unchanged |
| `x-meridian-profile` header | `server.ts`, `profiles.ts` | Per-request profile selection. A name matching no profile, alias or ChatGPT seat is answered `400 unknown_profile`; `default` keeps its old resolution (owner-approved 2026-11-16, #1529) |
| `x-meridian-cache-ttl` header | `cacheTtl.ts`, `server.ts` | Owner-approved in [#1618](https://github.com/rynfar/meridian/issues/1618). On Claude Messages, Chat Completions and Responses, `5m` (case-insensitive) sets `FORCE_PROMPT_CACHING_5M=1` on that request's Claude Code subprocess. An absent or blank value preserves the CLI default. Other values receive `400 invalid_request_error` before generation |
| `x-meridian-tool-results-withheld`, `x-meridian-tool-results-withheld-live`, `x-meridian-tool-results-withheld-tools` response headers; opt-in env vars `MERIDIAN_MAX_TOOL_RESULT_PCT`, `MERIDIAN_MAX_TURN_RESULTS_PCT`, `MERIDIAN_MAX_TOOL_RESULT_BYTES`, `MERIDIAN_TOOL_RESULT_NOTE`, `MERIDIAN_NO_TOOL_RESULT_NOTE` | `toolResultLimits.ts`, `server.ts` | Disabled by default (unset env passes client `tool_result` blocks untouched). When a size limit is configured and triggered on `/v1/messages`, `/v1/chat/completions` or `/v1/responses` (JSON or SSE), responses expose total withheld count, live-turn withheld count and bounded deduplicated tool names out-of-band without changing assistant prose unless opt-in `MERIDIAN_TOOL_RESULT_NOTE=1` is set |
| `x-meridian-context-compacted`, `x-meridian-context-compacted-trigger` response headers; opt-in env vars `MERIDIAN_COMPACTION_NOTE`, `MERIDIAN_NO_COMPACTION_NOTE` | `compactionNote.ts`, `server.ts` | Inline assistant compaction notes are disabled by default (default logs `context_compacted` on stream/non-stream and emits `x-meridian-context-compacted*` headers on non-stream `/v1/messages`, `/v1/chat/completions`, and `/v1/responses` JSON responses). Opt-in `MERIDIAN_COMPACTION_NOTE=1` adds `[meridian] Claude Code compacted …` notes (`MERIDIAN_NO_COMPACTION_NOTE=1` suppresses); suppressed on structured output, auxiliary/keyless requests, and tool-only turns |
| `GET /health` response shape | `server.ts` | Plugin health checks |
| `/health` `backend` field | `server.ts` / `backends/antigravity.ts` | Desktop provider compatibility check (#1073) |
| Antigravity `/v1/responses` and `/v1/responses/:id` | `backends/antigravityOpenai.ts`, `backends/antigravityResponses.ts` | OpenAI clients; bounded continuation/retrieval/deletion, optional durable state, background cancellation/event replay/input listing and input-token estimates (#1073) |
| `/providers/status` and `/antigravity/*` | `server.ts` / `backends/` | Shared provider UI and Antigravity clients (#1073) |
| `/health` optional `sessionGc` block (`pending`, `maxPending`, `awaitingRetirement`, `dueForDeletion`, `saturated`, `observedAt`) | `server.ts`, `sessionLifecycle.ts` | Owner-requested 2026-11-12: additive, healthy responses only, present after the first GC sweep; never changes `status` |
| `/health` `build` block | `buildInfo.ts` | Version/provenance drift detection |
| `/health` `claudeLogins` block (`profiles`, `dead[{profile, reason, firstUnauthedAt}]`) and optional `warning` | `server.ts`, `profileLoginState.ts` | Owner-requested 2026-12-09: a profile whose refresh was refused served nothing for six weeks behind a healthy `/health`. Every Claude profile is judged on stored evidence alone (no `claude auth status`); `reason` is `refresh_rejected` or `credentials_cleared`. All dead is `status: "unhealthy"` with 503 naming them; some dead keeps the status and adds `warning`. Additive otherwise: an injected-token or non-OAuth profile counts as live |
| `GET /health` optional top-level `claudeRoutability: {status: "unavailable", reason: "no_routable_profile"}` | `server.ts`, `claudeRoutability.ts` | Additive negative witness for ordinary unpinned and unflagged Claude work in `active` and `active+priority`. Omission is not a readiness guarantee. No change to HTTP status, aggregate/backend status, auth, setup, `/readyz` or dispatch. See [`profiles-routing`](../../src/proxy/profiles-routing.spec.md). |
| `/health` optional `build.latest` / `build.updateAvailable`, authenticated `GET` / `PUT /settings/api/updates` | `server.ts`, `updateCheck.ts`, `pluginUpdateCheck.ts` | Explicit opt-in registry checks and shared settings UI (#1226). Owner-approved 2026-10-26 (#1445): the response adds `plugins[]`, one entry per loaded plugin with `name`, `path`, `status`, `checkable`, `reason`, `package`, `installed`, `latest`, `updateAvailable`, `checkedAt`, `error` (optional fields absent when unknown); the list is present while the check is off, and the same `checkForUpdates` toggle governs sending plugin package names to the registry |
| `/health` optional `hostname`, authenticated `GET` / `PUT /settings/api/header` | `headerSettings.ts`, `server.ts`, `backends/antigravity.ts` | Default-off `showHostname` setting naming the machine in the shared header; owner-approved in #1259 |
| Authenticated `GET` / `PUT /settings/api/layout` | `server.ts`, `telemetry/pageLayout.ts` | Contained/wide page layout setting and shared settings UI. Owner-requested 2026-12-24: also reads and sets `hideLowUseFableResets` (boolean, default false) and `lowFableUsePercent` (whole number 1-100, default 25), display only; `null` unsets, an invalid value is 400 and nothing in that request is saved |
| Authenticated `GET` / `PUT /settings/api/claude-executable`; `/health` `claudeExecutable.source` value `custom` | `claudeExecutableSettings.ts`, `claudeExecutablePreference.ts`, `models.ts` | System/bundled/custom Claude Code executable choice, applied to the next turn; same-origin browser writes; `MERIDIAN_CLAUDE_PATH` still wins |
| Authenticated `GET` / `PUT /settings/api/transcripts`; `transcriptRetentionDays` setting and `MERIDIAN_TRANSCRIPT_RETENTION_DAYS` | `transcriptRetentionSettings.ts`, `transcriptRetention.ts`, `query.ts` | Owner-approved 2026-10-27 (#1261). Opt-in, default off: unset passes no `cleanupPeriodDays`, so request children get exactly the pre-#1261 settings. 1-3650 passes that period to Claude Code's own cleanup in request children (never `0`); PUT accepts 1-3650, or `0`/`null` to turn it off; env `0` pins off. GET/PUT answer `{saved,effective{days,source},envOverride,envSources{transcriptRetentionDays},default,limits}` with `Cache-Control: no-store`; same-origin browser writes (403 otherwise). Owner-approved 2026-11-20 (#1551): with retention on, a Meridian-owned idle sweep runs Claude Code's cleanup in idle config roots every `MERIDIAN_TRANSCRIPT_SWEEP_INTERVAL_MS` (default 3 h, `0` off), none under `MERIDIAN_FOLLOW_ACTIVE`. No `ProxyServer`/`ProxyInstance` member; [behavior](../../docs/configuration.md#transcript-retention) |
| `POST /v1/sessions/:key/cache-beat`; `cacheKeepalive` setting value `"client"` and `MERIDIAN_CACHE_KEEPALIVE=client`; `MERIDIAN_CACHE_KEEPALIVE_MAX_BEATS` | `server.ts`, `cacheKeepalive.ts`, `settings.ts` | Owner-approved 2026-11-19 (#1518). Operator-chosen client mode: Meridian tracks keepalive-eligible sessions but beats only when a client asks. Answers `{session,outcome}` with `reached`, `retry`, `busy`, `stop`, `early`, `expired`, `untracked` or `disabled` (any mode other than `client`). Same per-period cap as automatic mode (default 3, `MAX_BEATS` at least 1), at least 20 minutes after the latest turn or beat, and the retry backoff after a failed beat. The session key must match exactly; [behavior](../../docs/configuration.md#client-requested-beats) |
| `GET /build-status` | `buildRuntime.ts` | Local/dev runtime versus disk provenance (#1170); optional API-key protection, npm returns 404 |
| Response headers `x-request-id` and `Server-Timing` on `/v1/messages`, `/messages`, `/v1/responses`, `/v1/chat/completions`, `/v1/images/*`; `GET /telemetry/requests` optional row fields `stages`, `upstreamTtftMs`, `clientAddress`; `GET /telemetry/summary` fields `upstreamTtft`, `stages` | `stageClock.ts`, `server.ts`, `backends/chatgpt.ts`, `telemetry/` | Owner-requested 2026-12-20 with the opencode fork. A caller's `x-request-id` of 1-128 `[A-Za-z0-9._:-]` is kept and echoed; another value is replaced by a generated UUID, which is echoed. `Server-Timing` entries named `meridian.*` are disjoint and summable, `meridian-info.*` are never summed; names in [`proxy` → Stage timings](../../src/proxy/SPEC.md#stage-timings). A Claude stream sends the stages after its headers as `: meridian-server-timing` SSE comments at the CLI's start (added 2026-12-22), before `message_start` and before the first content delta. Additive otherwise |
| `GET /telemetry/requests` optional row field `clientSessionId` | `telemetry/`, `server.ts` | Collectors count client conversations independently of SDK transcripts. Additive; `sdkSessionId` is unchanged, and records without a client key omit `clientSessionId`. |
| `POST /v1/messages` request/response format | `server.ts`, `backends/antigravity.ts` | All agents (Anthropic API contract; Antigravity deviates on multi-call `usage`, see below) |
| `x-meridian-client`, `x-meridian-installation`, `x-meridian-device`, `x-meridian-purpose`, `x-meridian-session` | `clientIdentity.ts` | Optional [client attribution headers](../../docs/client-attribution.md) for model requests; never provider headers or routing inputs. `x-meridian-session` fills telemetry `clientSessionId` only if the native client identity is absent. |
| `GET /telemetry/requests` optional entry fields `client: {name, version?, installation?, device?}` and `purpose` | `telemetry/types.ts`, `telemetry/sqlite.ts`, `backends/chatgpt.ts` | Additive request attribution; `client` is omitted when unattributed and `purpose` when absent. ChatGPT turn events carry the same fields. |
| `GET /v1/usage/quota/all` `bankedResets`; `POST /v1/usage/quota/reset` | `server.ts`, `oauthUsage.ts` | Owner-approved 2026-10-26 (#1429). Inventory: per profile `bankedResets{eligible,nextGrantId,ineligibleReason,grants[{id,resetsLeft,expiresAt,startsAt,paused,usableNow}]}` (epoch ms, unreadable values `null`; `null` block when unavailable or not OAuth). Redemption is explicit-only, never automatic or retried: body `{profile,grantId,requestId}` (all required, strict), API-key auth, same-origin browser writes, `Cache-Control: no-store`. 200 returns the IDs plus `result,reason,resetsLeft,cleared,weeklyResetsAt,cooldownUntil,replayed`; failures return `{code,error,indeterminate}`, plus `replayed` on every failure from a redemption attempt (validation, not-found, origin and 409 responses omit it; `replayed: true` only for a remembered outcome) with codes `invalid_request`, `profile_not_found`, `not_oauth`, `forbidden_origin`, `no_token`, `no_organization`, `upstream_auth`, `rate_limited`, `upstream_error`, `reset_indeterminate`, `invalid_response`, 409 `reset_in_progress` (another redemption for the profile in flight, nothing sent), 409 `request_id_conflict` (same requestId, different grantId). `indeterminate: true` means the grant may have been spent. Dispatched outcomes, uncertain ones included, are remembered per (profile, requestId) for 15 min (256 max) and replayed with `replayed: true` without an upstream call. Behavior corrections: inferred/mislabelled token profiles report type `oauth-token` / `not_oauth` on quota routes, and `/v1/usage/quota` returns `oauth: null` for non-`claude-max` targets; owner-requested 2026-12-24: after `result: "reset"` the profile's entry is its last reading with the cleared windows at 0 and the spent grant counted down, `stale: true`, `fetchedAt` the time of the reset, and optional `resetAssumed{at,windows}` (epoch ms; the window types assumed at 0), all until the next successful reading; [contract](../../MONITORING.md#redeeming-a-banked-reset) |
| `GET /profiles/chatgpt-resets/plan`, `PUT /profiles/chatgpt-resets/decisions`, `/profiles/events` kinds `reset_planned`/`reset_redeemed`/`reset_redeem_failed` with `reset{creditKey,expiresAt,trigger,earliestRedeemAt,outcome,error}`; ChatGPT settings `resetAutoRedeem`, `resetNearEmptyPoints`, `resetSafetyMarginHours`, `resetAskAheadHours`, `resetRenewalWaitHours` (plan `settings.renewalWaitHours`, 2026-12-01) | `server.ts`, `chatgpt/resetPolicy.ts`, `chatgpt/resetScheduler.ts`, `profileHealth.ts`, `chatgpt/features.ts` | Owner-requested 2026-11-28. `resetAutoRedeem` defaults to false (2026-11-28: two instances owning one account both redeemed). Plan `{settings,seats[{profile,seat,available,listed,next,binding,applicable,trigger,due,earliestRedeemAt,deadlineAt,decision,heldUntil,reason,lastAttempt}],asOf}`, 409 `not_owned` off an owned instance; additive 2026-12-01 for Vibeterm's reset notices: `listed` is false when ChatGPT's credit list for the seat was not read, so `available: 0` there does not mean none is left; decisions `{creditKey,decision:"approve"|"prevent"}` -> `{creditKey,decision,profile,expiresAt,heldUntil}` (a prevent holds the seat until its binding window renews), 400/403/404/409. New event kinds are additive; consumers that list kinds skip unknown ones; [contract](../../MONITORING.md#auto-redeeming-chatgpt-banked-resets) |
| `POST /profiles/:id/chatgpt-resets/redeem` | `server.ts`, `chatgpt/resetRedeem.ts` | Owner-requested 2026-11-28. No body; spends the seat's soonest-expiring banked reset on an `owned` instance holding the writer lease. 200 `{profile,result:"redeemed",creditKey,expiresAt,windowsReset,redeemedAt,remaining,usage}`; failures `{profile,code,error}` with codes 403 `forbidden_origin`, 404 `profile_not_found`/`no_reset`, 409 `not_owned`/`redeem_in_progress`, 502 `redeem_failed` (+`creditKey,expiresAt,indeterminate`), 503 `unavailable`. A credit is recorded before its consume is sent and never retried once its outcome is unknown. Additive 2026-12-01: a 200 appends `reset_redeemed` (`trigger: "manual"`, `earliestRedeemAt: null`) to `/profiles/events`; a failure appends nothing; [contract](../../MONITORING.md#redeeming-a-chatgpt-seats-banked-reset) |
| `GET /v1/usage/quota/all` per-grant scope metadata | `oauthResetGrants.ts`, `oauthUsage.ts` | Additive inventory fields: `kind` (`full`, `fable` or `unknown`), `providerType` (raw `type`), `clears` (provider window IDs), `givesBackWeekly` (raw flag), `description` (raw `label`) and `percentUsed` (per-window numbers in 0..100, not ratios). Provider fields are omitted when absent or unreadable; older followed instances may omit all six fields. See [banked reset scope](../../src/proxy/profiles-routing.spec.md#banked-reset-scope). Redemption and eligibility are unchanged. |
| `GET /v1/usage/quota/all` and `GET /v1/usage/quota` `extraUsage` amounts | `oauthUsage.ts`, `followUsage.ts`, `server.ts` | **Awaiting owner approval.** `monthlyLimit` and `usedCredits` are major units of `currency` (dollars for USD), converted from Anthropic's minor units; the added `exponent` (decimal places applied, normally 2) marks the converted shape, so a consumer that finds no `exponent` is reading an older Meridian that served cents. `usedCredits` may exceed `monthlyLimit`. |
| `GET /profiles/list` response shape | `server.ts` | Profile management UI and CLI |
| `GET /profiles/catalog`, `POST /profiles/catalog/import` and signed-out ChatGPT `catalogPlaceholder: true` on `GET /profiles/list` | `server.ts`, `profileCatalog.ts`, `profileCatalogImport.ts`, `chatgpt/profileSurface.ts` | Fork-only, additive. Transfers profile identity and cached display facts only. See [Profile catalog v1](#profile-catalog-v1). |
| `GET /profiles/list` entries' `loginState`; Claude `POST /profiles/:id/refresh` `loginState`; quota `provider_unreachable` error | `server.ts`, `profileLoginState.ts`, `oauthUsage.ts` | Owner-approved offline-vs-logged-out distinction. `loginState` is `authenticated`, `needs_login`, `unverified` or `provider_unreachable`; only `needs_login` is a confirmed sign-in requirement. Unknown checks never synthesize `loggedIn: false`. Consumers of older instances without `loginState` treat it as unverified. A classified Claude quota transport failure is `provider_unreachable`, including as `failure.reason` when an older reading is retained; it is not `no_token`. These observations are not routing exclusions. |
| `GET /profiles/list` entries' `duplicateOf`, `duplicateBasis` and `factsRefresh` (`{state,since,at,error}` or `null`); a Claude entry's `email` from the account read | `server.ts`, `duplicateProfiles.ts`, `profileFactsRefresh.ts`, `organizationName.ts` | Owner-approved 2026-10-26 (#1446): additive, informational duplicate-account and post-sign-in status on every entry |
| `GET /profiles/list` owned ChatGPT entries' `renewalRetryAt` (epoch ms or `null`) | `chatgpt/owned.ts`, `chatgpt/profiles.ts`, `chatgpt/profileSurface.ts` | Owner-approved 2026-11-22 (#1523): additive; when Meridian next renews a seat whose access token chatgpt.com refused, `null` otherwise, including once renewing stops a day after the first refusal |
| `GET /profiles/list` entries' `authObtainedAt`, `authObtainedVia` (`login`/`observed`), `lastRefreshAt`, `firstUnauthedAt`, `unauthedReason` (`refresh_rejected`/`credentials_cleared`), each `null` when unknown; `loggedIn: false` once a refused grant's access token has expired; persistent `auth-lifecycle.json` and diagnostics category `auth` | `server.ts`, `authLifecycle.ts`, `tokenRefresh.ts` | Owner-approved 2026-11-22 (#1543, #1545): per-credential login history and logout records; history writes are best-effort and never awaited by a request; removing a profile deletes the history of the credential directories it removes; semantics in [profiles](../../docs/profiles.md#login-history) |
| `GET /profiles/list` Claude entries' `renewalUnsaved` (boolean) | `server.ts`, `claudeRenewalCustody.ts` | Owner-requested 2026-12-23, after four logins were lost to failed Keychain writes. `true` while this process serves a renewed login its credential store has not taken yet: `accessTokenExpiresAt` and the other login fields then describe the renewed login, and the store still has the retired one, so nothing outside this process may use what is stored there. `false` means only that this process holds nothing; an instance that does not renew the profile itself reports `false` whatever the renewing one holds. Additive: always present on Claude entries, absent on ChatGPT entries and older instances. See [`profiles-routing`](../../src/proxy/profiles-routing.spec.md) |
| `seatRenewalHours` in `GET` / `PATCH /settings/api/chatgpt` `features` (seat id -> hours 6-240; a PATCH names profiles, `null` removes) and each `seats[]` entry's `renewalHours`; `/profiles/list` ChatGPT entries' `renewalHours` (number or `null`) and `renewals` (`[{at, outcome, cause?, issuedAt?, expiresAt?}]`, oldest first) | `chatgpt/features.ts`, `chatgpt/profileSurface.ts`, `chatgpt/refresh.ts`, `server.ts` | Owner-approved 2026-11-22 (#1546), with a six-hour minimum interval. Additive and present only where ChatGPT is enabled. `outcome` is `rotated`, `kept`, `refused` or `unverified`; a seat Meridian does not own lists `null` and `[]`. Nothing changes for a seat without an interval |
| `GET /inflight` response shape and loopback-only access | `server.ts`, `inflight.ts` | Loopback supervisors observing `scope: client-http`; not a restart/admission barrier (#1216) |
| `POST`/`DELETE /drain` request/response and local operator access | `server.ts`, `admissionHold.ts` | Owner-approved #1282: bounded per-instance generation delay; actual loopback/no forwarding/no Origin, configured API key required; aggregate `draining`/`drain` in `GET /inflight`, no restart guarantee |
| `POST`/`GET`/`DELETE /drain/sign-ins` | `server.ts`, `signInFence.ts` | Owner-approved restart fence, independent from generation drain. Same operator access as `/drain`; POST and DELETE take only `{fenceId: UUID}`. Success returns `{activeSignIns,earliestExpiryAt,fence:{id,expiresAt}\|null}` (epoch ms). Acquisition lasts 16 minutes, same-ID retries do not extend it, different owners get 409, and DELETE without a live fence is idempotent. No flow or account identity. [Operator protocol](../../docs/configuration.md#fencing-sign-ins-before-a-restart) |
| Claude `POST /profiles/login/start` and `POST /profiles/add/start` authorize URLs; `GET`/`POST /sign-in/claude/:mode/:id` | `server.ts`, `claudeSignInRelay.ts`, `profileLogin.ts`, `profileAdd.ts` | Owner-approved: existing authorize URL fields carry absolute same-instance links. GET presents a passive confirmation; same-origin POST activates the minted, expiring handle and sends a 303 to the provider, without an API key on the relay itself. No verifier is returned. New activation gets 409 while fenced; unknown/expired handles get 410 with Profiles guidance. [Browser flow](../../docs/profiles.md#from-the-web-ui-re-authenticate-a-profile-without-a-terminal) |
| Claude `POST /profiles/login/complete` and `GET /profiles/login/status` renewal outcomes | `server.ts`, `profileLogin.ts` | Owner-requested: success names the profile actually renewed (`profile` on completion, `profileId` on status). If another configured account was renewed, both add `requestedProfileId` and `warning`, and the requested profile was not written. A refusal never writes credentials. See [browser renewal](../../docs/profiles.md#from-the-web-ui-re-authenticate-a-profile-without-a-terminal). |
| Claude browser `autoAuthorizeUrl` and `GET /profiles/add/status` | `server.ts`, `claudeSignInRelay.ts`, `claudeCallbackRelay.ts`, `profileAdd.ts` | Additive: `login/start` and `add/start` offer the passive same-instance `autoAuthorizeUrl` when a loopback redirect is available; existing `authorizeUrl` links remain supported. `add/start` also returns `mode`, `pasteAuthorizeUrl`, optional `loopbackAuthorizeUrl` and `loopbackProbeUrl`. Add status is API-key-gated and returns `{status: "waiting"\|"completed"\|"failed", profileId, error?, code?}` (410 for an expired or unknown handle). Explicit confirmation can announce a configured HTTPS relay on the existing callback hooks. The public, no-store probe matches an opaque waiting flow and returns only a capability marker. The provider receives its existing loopback or hosted redirect URI, never the relay URL. |
| `GET /readyz` status and `upstream-claude` check, `/health` `upstream.claude` block, loopback-only `PUT /upstream-reachability` | `server.ts`, `probes.ts`, `upstreamReachability.ts` | Instance-local native-Claude transport failure observations, default readiness policy and bounded operator override; owner-approved in #1281 |
| `POST /profiles/active` request/response | `server.ts` | Profile switching from CLI and UI |
| `POST /profiles/active` accepts optional `releaseForceFor: {profile: string, forcedAt: number}` alongside `releaseForce: true`; combined 409 refusal adds `refusal.releaseAndForce: true` | `server.ts`, `forcedProfile.ts` | Additive: `forced_elsewhere` keeps `forceable` and `forceAllowed` false. A malformed `releaseForceFor` returns 400 on the Claude switch path. A live force on another profile must match the supplied pair before and after auth, else 409 `profile_forced` describes the current force without switching or releasing it. No other live force means ordinary activation checks apply; omitting `releaseForceFor` preserves boolean release behavior. Existing same-origin requirements remain. See [`profiles-routing`](../../src/proxy/profiles-routing.spec.md) |
| `POST /profiles/active` refusals add `refusal {kind, profile, by, reason, forceable, forceAllowed, forceNote, forced?}`; request adds `force` and `releaseForce`, success adds `forced` when a force holds; 409 codes `force_disabled`, `profile_forced`; new `POST /profiles/forced/release`; `GET`/`PUT /settings/api/routing` add `allowForcingForbiddenProfile` (same-origin writes), `routingManagedReasons`, read-only `forcedActiveProfile`, capabilities `forced-active-profile`, `managed-exclusion-reasons`, `usage-refresh`; `/profiles/list` adds `forcedActiveProfile` and per-entry `forced`; new `POST /profiles/:id/usage/refresh` `{profile, refreshed, note, usage}`, 429 `refresh_too_soon`; new `POST /profiles/:id/refresh` `{profile, parts: {login, usage, models?, cvp?}}`, each `{state: fresh\|rate_limited\|failed\|skipped\|unavailable, note, retryAfterMs?}`, capability `profile-refresh` | `server.ts`, `forcedProfile.ts`, `usageRefresh.ts`, `profileRefresh.ts` | Owner-requested 2026-11-19 (forbidden-profile modal, boss override, refresh usage, refresh a whole profile). Additive: a request without the new fields behaves as before. See [`profiles-routing`](../../src/proxy/profiles-routing.spec.md) |
| `POST /profiles/active` forces a ChatGPT seat on the Claude terms (`force`, `releaseForce`, `releaseForceFor`, the same refusal kinds, `force_disabled`, `profile_forced`); the seat's success adds `forced {profile, seat, forcedAt, until}`; `GET /settings/api/routing` and `/profiles/list` add read-only `forcedActiveChatGptProfile` (null unless live), capability `forced-active-chatgpt-profile`; `POST /profiles/forced/release` accepts optional `{profile}` and answers `releasedProfiles` beside `released` | `server.ts`, `forcedProfile.ts` | Owner-requested 2026-12-19 ("same rules" for ChatGPT). Additive: a seat refusal no longer reports `forceable: false` for a managed exclusion, hold or reserve, and its reason drops the "Only a Claude profile can be forced" sentence; a release without a body ends every force. See [`profiles-routing`](../../src/proxy/profiles-routing.spec.md) |
| `usageReserves` in authenticated `GET` / `PUT /settings/api/routing`; `POST /profiles/active` 409 `code: "usage_reserve"`; 429 `rate_limit_error` with `Retry-After` for work only held profiles could take; optional `reserve` on `GET /v1/usage/quota/all` entries | `server.ts`, `usageReserve.ts`, `backends/chatgpt.ts` | Supervisors writing per-profile usage reserves; usage cards |
| `POST /v1/messages` `rate_limit_error` with `code: "no_routable_account"` (429 + `Retry-After`, or the same `error` object in the SSE error frame) carrying `reset_at`, `incident_id`, `request_id`, `profiles[{id,reason,resets_at}]`, `decided_by {machine, instance, port}` and a message `No routable Claude account: <summary> (decided by Meridian <instance> on <machine>, port <port>) (incident <id>)`; `GET /profiles/events` `pool_exhausted` adds `incidentId`, `requestId`, `profiles[{id,reason,resetsAt}]`, `resetAt`, and kind `pool_recovered` closes the incident; the same 429 replaces 503 `no_eligible_profiles` when a profile is out only by `routingManagedExcludedProfiles`, and `GET /settings/api/routing` adds `capabilities: ["managed-exclusion-no-routable"]` | `server.ts`, `profileHealth.ts` | Owner-requested 2026-11-16: clients (OpenCode) pause a session instead of failing it when no Claude account can serve; supervisors open one incident per outage. Additive: the type stays `rate_limit_error`; the profile reasons and incident rules are in [`profiles-routing`](../../src/proxy/profiles-routing.spec.md) |
| A request pinned with `x-meridian-profile` to a profile only `routingManagedExcludedProfiles` names is served there instead of 409 `profile_excluded`; `routingExcludedProfiles` still refuses it; `GET /settings/api/routing` adds `"pin-bypasses-managed-exclusion"` to `capabilities` | `server.ts`, `routingExclusions.ts`, `routingExclusionRuntime.ts`, `chatgpt/profileSurface.ts` | Owner-requested 2026-11-17: the managed list is a supervisor's policy for unpinned work, and a pin is the user choosing the account (Claude Mythos on Team accounts the switcher had rested). See [`profiles-routing`](../../src/proxy/profiles-routing.spec.md) |
| `GET /v1/models` with `x-meridian-profile` naming a Claude profile answers that account's own Claude models (entries add `max_output_tokens`), header `x-meridian-models-source: account|static`, 400 `unknown_profile` for an unknown pin; `GET /settings/api/routing` adds `"profile-model-list"` to `capabilities` | `server.ts`, `accountModels.ts` | Owner-requested 2026-11-17: clients (Vibeterm) offer each pinned account the models it actually has, Claude Mythos on Team accounts. Additive: the unpinned answer is unchanged. See [`profiles-routing`](../../src/proxy/profiles-routing.spec.md) |
| Pinned `GET /v1/models` entries for which the account's list gives no window or `capabilities` take those of the model's nearest known relative; `GET /telemetry/summary` `costEstimate.byModel` entries add optional `ratesOf: string`, the model whose rates value one that has none | `accountModels.ts`, `telemetry/pricing.ts` | Owner-requested 2026-12-26: a model released after this Meridian works as well as a known one. The shape is unchanged. See [`proxy` spec](../../src/proxy/SPEC.md#decisions) |
| Request header `x-meridian-require: cvp` (comma list; an unknown token is 400 `invalid_request_error`) limits unpinned `POST /v1/messages` to profiles whose CVP map shows access on the requested model, else 429 `no_routable_account` with profile reason `no_cvp`; `GET /v1/models` with it lists only CVP models (pinned: that account's; unpinned: every reachable account's, entries add `cvp_profiles`), and every pinned entry the map knows adds `cyber_verification {type, tier, reason, source, at}`; `POST /profiles/:id/cvp-access` `{models:[{id, name?, badge?, selector_badge?}]}` stores a claude.ai reading (403 cross-origin, 400 unknown profile or body) and answers `{profile, cvpAccess}`; `/profiles/list` entries add `cvpAccess[{model, type, tier, reason, source, at, name?}]`; `GET /settings/api/routing` adds `"cvp-routing"` to `capabilities` | `server.ts`, `cvpAccess.ts`, `profileHealth.ts` | Owner-requested 2026-11-18: an `anthropic-cvp` provider (Vibeterm) offers only CVP models and lands each request on the first account in active+priority order holding CVP on it. Additive: requests without the header are unchanged. See [`profiles-routing`](../../src/proxy/profiles-routing.spec.md) |
| `GET /settings/api/routing` adds `cvpProfileOrder: string[]`, `cvpEffectiveProfileOrder: string[]`, `cvpActiveProfile: string \| null`, `cvpManagedExcludedProfiles: string[]`, `cvpHolders: Record<model, string[]>` and `"cvp-order"` in `capabilities`; `PUT` accepts `cvpProfileOrder` (Claude ids, `[]` clears), `cvpActiveProfile` (Claude id or `null`) and `cvpManagedExcludedProfiles`, 400 on an unknown id; unpinned `x-meridian-require: cvp` work follows them in place of `activeProfile`, `profileOrder` and `routingManagedExcludedProfiles`; `GET /telemetry/requests` rows add `routingRequire: string[]` when the request named a requirement | `server.ts`, `settings.ts`, `profileRename.ts`, `profileRemove.ts`, `cvpAccess.ts`, `telemetry/` | Owner-requested 2026-11-18: a cybersec switcher (Vibeterm) keeps its own pointer and order over CVP-holding accounts, apart from the general switcher, and reads cvp demand from telemetry. Additive: unflagged work never reads the new settings. See [`profiles-routing`](../../src/proxy/profiles-routing.spec.md) |
| `cvpAccess` entries on `/profiles/list`, `/profiles/:id/cvp-access` answers and `/v1/models` `cyber_verification` may carry `source: "organization"` with `inferredFrom: string` (the profile of the same organization whose own reading it is); `GET /settings/api/routing` adds `cvpInferredHolders: Record<model, Record<profile, profile>>` and `"cvp-organization-inference"` in `capabilities` | `server.ts`, `cvpAccess.ts` | Owner-requested 2026-11-25: the claude.ai reading reaches Meridian only for one person's accounts, so every other account of a CVP organization read as `no_cvp` and unpinned cvp work was refused. Additive: a reader that only knows `claude_ai` and `observed` still sees `type`, and `cvpHolders` keeps its shape. See [`profiles-routing`](../../src/proxy/profiles-routing.spec.md) |
| Request header `x-meridian-require: restricted` limits unpinned `POST /v1/messages` to profiles whose CVP map (organization inference included) shows access on no model, under the general `activeProfile`, `profileOrder` and routing lists, else 429 `no_routable_account` with profile reason `no_restricted` when every profile holds access, or the ordinary refusal when the rest are spent or out; `cvp,restricted` together is 400 `invalid_request_error`; a pin carrying it to a holder is 403 `profile_has_cvp`; `GET /v1/models` with it lists unpinned the models reachable restricted profiles serve (entries add `restricted_profiles`), pinned that account's own or `[]` for a holder; `GET /settings/api/routing` adds `restrictedProfiles: string[]` and `"restricted-routing"` in `capabilities`; telemetry `routingRequire` may name `restricted` | `server.ts`, `cvpAccess.ts`, `profileHealth.ts`, `routingExclusionRuntime.ts` | Owner-requested 2026-11-25: an `anthropic-restricted` provider (Vibeterm) keeps work that needs no cybersec exemption off CVP accounts, leaving their weekly allowance to `anthropic-cybersec` work. Additive: requests without the token are unchanged. See [`profiles-routing`](../../src/proxy/profiles-routing.spec.md) |
| `POST /profiles/claude/remove` request/response | `server.ts`, `profileRemove.ts` | Profile management UI; same removal as `meridian profile remove`. Proposed in #1488, owner-approved 2026-11-16: body `{profile}`; same-origin browser writes and `MERIDIAN_CREDENTIALS_READONLY` (403); 400 invalid body; 409 `owned_elsewhere` for a configured or followed profile; 404 `unknown_profile`; 409 `renewal_in_progress` with `Retry-After` while Meridian is renewing that login (nothing changed; `POST /profiles/rename` answers the same); 503 `store_write_failed`. 200 returns `success, profile, provider: "claude", activeProfile` (only when the pointer moved, `null` when none remain), `remaining`, `dirsOrphaned[{dir,reason}]` |
| ChatGPT additions: OpenAI model ids on `/v1/responses` routed to ChatGPT seats; new `POST /v1/images/generations` and `/v1/images/edits` (ChatGPT only, 404 without it); `/health` `chatgpt` and `backends`; `/profiles/list` entries with `type: "chatgpt"`, `activeProfiles`, `chatgpt.owner`; `provider` on `POST /profiles/active`; `chatgpt` in `GET /inflight`; `/profiles/chatgpt/*`, `/settings/api/chatgpt` | `server.ts`, `upstream/`, `backends/chatgpt.ts`, `chatgpt/` | Additive and absent unless `MERIDIAN_CHATGPT_CREDENTIALS` (or a populated owned store) enables ChatGPT; existing fields keep their meaning: `activeProfile` stays the Claude pointer wherever Claude profiles exist |
| Every routing refusal (`no_routable_account` Claude and ChatGPT, `profile_excluded`, `profile_held`, `no_eligible_profiles`, `profile_no_cvp`, `profile_has_cvp`, ChatGPT no-seat 401/429/503) adds `error.decided_by {machine: string, instance: string \| null, port: number \| null}` and ends its message with `(decided by Meridian <instance> on <machine>, port <port>)`, before a trailing `(incident <id>)`; env `MERIDIAN_MACHINE`, `MERIDIAN_INSTANCE` name it | `refusalOrigin.ts`, `routingExclusionRuntime.ts`, `profileHealth.ts`, `chatgpt/routeRefusal.ts`, `backends/chatgpt.ts`, `server.ts` | Owner-requested 2026-12-19: a parked session must show which Meridian refused it. Additive field; the message text grows, its prefix and trailing incident token are unchanged. See [`profiles-routing`](../../src/proxy/profiles-routing.spec.md) |
| Pilot route evidence: HTTP 429 `error.route_refusal` and `GET /profiles/route-availability` | `server.ts`, `routeAvailability.ts`, `chatgpt/routeRefusal.ts` | Additive, fork-only. Opt-in request binding and no-content capacity hint for the exact Claude or ChatGPT route. ChatGPT attests only direct `POST /v1/responses`, with a local response marker and the exact wire model and reasoning effort. See [cross-provider evidence](../../src/proxy/profiles-routing.spec.md#cross-provider-evidence). |
| `error.recovery {kind: "retry" \| "wait" \| "person" \| "request", retry_at: ISO string \| null, reason: string}` on every refusal of `/v1/messages`, `/messages`, `/v1/responses`, `/v1/chat/completions` and `/v1/images/*`, in the JSON body, the SSE error event and `response.failed` (`response.error.recovery`); `GET /settings/api/routing` adds `"refusal-recovery-v1"` to `capabilities`; `GET /profiles/route-availability` answers for a pinned profile (`x-meridian-profile`), for `x-meridian-require: cvp` and for accounts served on pushed access | `refusal.ts`, `server.ts`, `chatgpt/refusalBody.ts`, `unclassifiedRefusal.ts` | Owner-requested 2026-12-26: a session must not end because no account has room or a login has expired, and a client could not tell which refusals pass. Additive to the errors Meridian states itself. Three bodies changed shape: a ChatGPT gateway page is now an OpenAI error object, a Responses turn that fails after its headers ends in `response.failed` instead of `response.incomplete`, and an unhandled error is JSON instead of plain text. New reasons may be added; clients act on `kind`. See [every refusal says how it ends](../../src/proxy/profiles-routing.spec.md#decisions). |
| Claude priority pool exhaustion on a dead login | `server.ts`, `claudeSdkOAuthRefusal.ts` | Reuses the existing `no_routable_account` park envelope and `logged_out` / `awaiting_push` profile reasons. No new wire fields and no `error.route_refusal` attestation: the SDK had already been invoked. |
| `GET /settings/api/routing` advertises `managed-exclusion-evidence-v1`; `PUT` accepts `routingManagedExclusionEvidence` | `server.ts`, `managedExclusionEvidence.ts` | Supervisor-authored coverage for fleet capacity exclusions, kept in settings with the managed list so a restart routes as before it (2026-12-20); a list write without replacement evidence clears it. See [cross-provider evidence](../../src/proxy/profiles-routing.spec.md#cross-provider-evidence) for the reason vocabulary and freshness contract. |
| `routingManagedExclusionEvidence.reasons` accepts `cybersec-preserved`; `GET /settings/api/routing` adds `"managed-exclusion-cybersec-preserved"` to `capabilities` | `server.ts`, `managedExclusionEvidence.ts` | Owner-requested 2026-11-25: Vibeterm's cybersec preservation managed-excludes every CVP holder, which left them without a valid reason, so a pool whose other accounts were spent parked instead of attesting `quota_exhausted` and the engine never switched to GPT. Additive: older reasons are unchanged; a supervisor gates the new value on the capability, since an older build rejects the payload. See [`profiles-routing`](../../src/proxy/profiles-routing.spec.md#cross-provider-evidence) |
| Request header `x-meridian-cybersec-preservation: on\|off` (case-insensitive; another value is 400 `invalid_request_error` on `POST /v1/messages` and `GET /v1/models`, unavailable on `GET /profiles/route-availability`) decides for unpinned Claude work without `x-meridian-require` whether managed exclusions with evidence `cybersec-preserved` apply; `GET`/`PUT /settings/api/routing` add `cybersecPreservationDefault: boolean` (`PUT` also takes `null`; unset reads `true`), read-only `cybersecPreservedProfiles: string[]` and `"cybersec-preservation-per-request"` in `capabilities`; while the default is `false`, `POST /profiles/active` accepts a preserved holder and `/profiles/list` may report one active; `GET /telemetry/requests` rows of that work add `cybersecPreservation: "on"\|"off"` and `cybersecPreservationSource: "header"\|"default"` | `server.ts`, `managedExclusionEvidence.ts`, `settings.ts`, `telemetry/` | Owner-requested 2026-11-28 ([`qst_215c0235b001ztvUR4HJnEBD2U`](https://portal.vibeterm.desktop.ts.nowaker.net/question/qst_215c0235b001ztvUR4HJnEBD2U): per session, machine default): Vibeterm sends each session's preservation and writes its machine setting as the default. Additive: a request without the header and an instance without the setting behave as before. See [`profiles-routing`](../../src/proxy/profiles-routing.spec.md) |
| Request header `x-meridian-debug: capture` (case-insensitive; another value is 400 `invalid_request_error`) on `POST /v1/messages` (Claude) and `POST /v1/responses` (ChatGPT; the Images API is 400) runs the request through Meridian's normal path and, in place of sending it upstream, writes it to a 0600 file under `<config>/debug-captures/` (24 h, newest 20) and answers with an ordinary assistant turn naming the host, file, account, model, masked headers, body size and token estimate; a local Claude CLI refusal is answered as an ordinary turn saying nothing was sent | `server.ts`, `debugCapture.ts`, `backends/chatgpt.ts` | Owner-requested 2026-12-22 ([`qst_29c56a71a0014q7KsvDO6lAOwj`](https://portal.vibeterm.desktop.ts.nowaker.net/question/qst_29c56a71a0014q7KsvDO6lAOwj)): `anthropic-debug`/`openai-debug` providers (Vibeterm) show the exact outgoing request. Additive: requests without the header are unchanged. See [`proxy` spec](../../src/proxy/SPEC.md) |

On the private `main-nowaker` fork only, the existing authenticated `GET`/`PUT /settings/api/routing` advertises `loaner-routing-tiers-v1` in `capabilities`. A supervisor that sees it may publish `routingLoanerTiers` in the same PUT as the legacy managed list. Clients use `/loaner-tiers/v1` followed by the actual API path (e.g. `/loaner-tiers/v1/v1/messages` or `/loaner-tiers/v1/v1/responses`) and `x-meridian-loaner-tier: prioritized` or `x-meridian-loaner-tier: unrestricted`. HTTP 503 `error.code: "loaner_tier_unavailable"` adds `error.reason: "tier_empty"` only when initial dispatch finds a fresh, valid projection whose requested tier is explicitly empty. Other tier refusals omit `reason`. A request that cannot pass the tier gate never retries plain. See [exact loaner tiers](../../src/proxy/profiles-routing.spec.md#exact-loaner-tiers-main-nowaker-only) for the wire and refusal semantics. This is not an upstream Meridian API.

The exact-tier `tier_empty` JSON subreason is accompanied by the Meridian-owned response header `x-meridian-loaner-tier-refusal: tier_empty`; do not interpret an upstream JSON error alone as that signal. Only unrestricted ignores local usage reserves and may honor a separate `relievedBaselineReserveIds` receipt for a legacy managed reserve exclusion. See the exact-tier spec above.

The existing authenticated `GET /profiles/route-availability` accepts optional `loaner_tier=prioritized|unrestricted` on `main-nowaker`. Selectors require exact route echo and a future bounded `valid_until` for a positive proof; without the selector the response is unchanged. See [exact loaner tiers](../../src/proxy/profiles-routing.spec.md#exact-loaner-tiers-main-nowaker-only).

If you need to modify any of these, open an issue first — breaking changes affect downstream plugin authors.

The owner approved #1446's `/profiles/list` additions on 2026-10-26. Every
entry gains `duplicateOf` (ids of other profiles signed in to the same account,
`[]` when none), `duplicateBasis` (`account-organization`, `email-organization`,
`seat`, `workspace-email` or `null`) and `factsRefresh` (`null` when idle,
`{ state: "updating", since }` after a finished sign-in, or
`{ state: "failed", since, at, error }` for five minutes after its re-read
failed). A Claude entry's existing `email` now prefers the email
`GET /api/oauth/profile` reported for the credential the profile stores now
over `claude auth status`, which can still name the account signed in before.
The fields are informational: they do not change routing, cooldowns or any
other entry field.
Usage reserves were requested explicitly by the owner on 2026-10-14. A supervisor writes `usageReserves` as one whole map from profile id (Claude or ChatGPT) to `{ five_hour?, seven_day? }`, each `{ floor, ceiling }` in percent with `0 < floor <= ceiling <= 100`; a write with any entry that cannot be drawn, or naming an unknown profile, is refused whole with 400 and nothing from it is saved. At elapsed fraction t of a window the allowance is `clamp(100t, floor, ceiling)`, and a profile at or above its allowance in either window is held back from new work. Work that only defaulted to a held profile goes to the first unheld profile in priority order and the active pointer stays where it was; work that named a held profile, and work every eligible profile of which is held, is answered 429 `rate_limit_error` without being sent, with `Retry-After` at the soonest opening, clamped to 24 hours. Warm hops are exempt, as they are from routing exclusions. A ChatGPT seat held while its plan has quota is not served on credits either; a seat whose plan is spent keeps its credits policy. `POST /profiles/active` naming a held profile answers 409 `{ error, code: "usage_reserve" }` and leaves the pointer. Entries of `GET /v1/usage/quota/all` for a reserved profile carry `reserve: { held, reason, opensAt, windows }`, judged on the readings dispatch judges.

The owner approved the generic OpenAI conversation-header contract in #1441
on 2026-10-21. `x-opencode-session` and `x-session-affinity` retain precedence
over `x-session-id`, including their existing agent scoping. A nonblank
`x-session-id` must be distinct per conversation and follows the same serialized,
append-only history, fork and retry behavior as the other explicit keys.
Other adapters retain their identity rules; request-body and CORS policy are
unchanged. Actual affected-flow evidence and final-head checks remain required.

The owner approved executable selection in #1319 on 2026-10-08. System remains
the default; `MERIDIAN_CLAUDE_PATH` has highest priority. The authenticated
GET/PUT uses no-store responses and the existing same-origin browser-write
policy. Custom paths must be absolute and pass a bounded shell-free version
check. Changes apply to subsequent turns; a started turn retains its selected
path through retries. Concurrent selection changes during vetting return 409;
cancelled/unconfirmed path-vetting probes return 503 before saving the choice. The health
contract adds only `custom` to the existing executable-source enum.

As with an HTTP write whose response is interrupted, a completed preference
write is not rolled back if a subsequent state-description probe or disconnect
fails. Read GET to confirm the saved preference after an ambiguous response.

The hostname contract was approved by the owner on 2026-10-04 in #1259's
review conversation. Claude and standalone Antigravity share the persisted
setting and header API behind their existing optional API-key gate. Only an
explicit boolean `true` adds the OS hostname to unauthenticated `/health`;
`false` hides it, `null` removes the stored field, and an omitted field is a
no-op. `/livez` and `/readyz` retain their existing contracts. Header settings
and health use `Cache-Control: no-store`, and consent is re-read after health
probes. Browser writes require the same origin, with a bounded HTTPS-origin
bridge for an HTTP TLS-termination hop that preserves public Host/port
(including explicit default 443). Foreign/opaque/malformed origins and
different ports are rejected; forwarding headers confer no trust.

The Pi extension (#1408, owner-approved) adds three client contracts: the
`pi1` generation on the existing `x-meridian-opencode-turn` header, signed with
the same `opencode-turn.key`/`MERIDIAN_OPENCODE_ATTESTATION_KEY` and accepted
only by the Pi adapter (OpenCode rejects it, and Pi rejects OpenCode
generations); `plugin.pi` (`"configured"`/`"not-configured"`) beside
`plugin.opencode` in `/health`; and `MERIDIAN_SOURCE` in a child Pi process's
environment, which the extension sends as `x-meridian-source`. On
`fork-side-call` requests (#1450), the extension also sends
`x-parent-session-id` naming the parent conversation's session ID; the Pi
adapter uses it read-only to check that conversation's active `[1m]`
rate-limit pause on the same profile (`pi1` attestation and subtree
cancellation are unchanged).

Antigravity additionally accepts `statePath`, `plugins` and `pluginPaths` under its
backend options. These are provider-specific and do not change Claude plugin
contracts. Persistence is opt-in and bounded; background jobs are not restart
resumable. `AntigravityPlugin` request results are revalidated and response/telemetry
observers cannot mutate saved responses. Owner authorization is tracked in #1073.

`antigravity.adaptThinkingBudgets` (default `false`; opt in via `true` or
`MERIDIAN_AGY_ADAPT_THINKING_BUDGETS=1`) enables approximate mapping of
Anthropic numeric thinking budgets to the closest discovered Gemini effort
variant (preferring `-high` over `-low` when `-medium` is absent). Without
enabled numeric thinking, explicit `-low`/`-medium`/`-high`/`-xhigh` suffixes in the
requested Gemini model remain authoritative over `output_config.effort` and set
effective effort to the suffix; for unsuffixed Gemini models, explicit effort
levels (`minimal` -> `low`, `xhigh`/`max` -> discovered `-xhigh` or `-high`) map and select the
closest discovered Gemini effort variant even when numeric budget adaptation is
off. Responses emit `x-meridian-thinking-budgets: approximate-effort` only when
numeric budget adaptation occurred, and `x-meridian-effective-model` /
`x-meridian-effective-effort` only when model or effort adaptation occurred;
health exposes `thinkingBudgets`, and effective model IDs appear in responses
and telemetry. This does not provide native token limits.

Antigravity token counts are planning estimates. `estimation.method`
identifies the ASCII byte/4 estimate, `0.75` tokens per 2-byte UTF-8 code point
(`U+0080`–`U+07FF`), and a 1-token-per-byte allowance for 3+/4-byte UTF-8 text.
Dense 3+/4-byte Unicode input can return a higher estimate and hit the per-step
guard at a lower byte count than under the previous byte-only policy. The
estimate does not include hidden CLI context or establish an exact tokenizer.
Owner-approved 2026-11-22 (#1567), together with cold replay dropping whole older
completed turns by default (with a note to the model) when history exceeds the
budget. The context budget is selected by model as documented in the
[backend spec](../../src/proxy/backends/SPEC.md#input-and-context-budgets).
`MERIDIAN_AGY_MAX_CONTEXT_TOKENS` overrides it across models.

When Antigravity Messages (`/v1/messages`, `/v1/messages/count_tokens`) drops
unsupported hosted server tools without `input_schema` (`web_search_*`,
`web_fetch_*`, `code_execution_*`), the response exposes the comma-separated
`x-meridian-dropped-tools` header (the first 16 names) and total in
`x-meridian-dropped-tools-count` (and emits one bounded warning per request) without
changing `contractKey` or prompt rendering. Owner-approved 2026-11-22 (#1562),
together with accepting and ignoring numeric `temperature`, `top_p` and `top_k`
on the Antigravity path rather than rejecting them as #1074 did.

`antigravity.turnMaxDurationMs` (environment `MERIDIAN_AGY_TURN_MAX_DURATION_MS`,
default 7,200,000 ms) is an absolute per-turn deadline that includes client tool
waits and is passed to agy as `--print-timeout`; `turnTimeoutMs` now bounds each
model phase and pauses while client tools run. An agy process orphaned by a
Meridian crash may therefore survive up to this cap (previously 300 s).
Owner-approved 2026-11-22 (#1560).

Antigravity Messages exact tool-result retries may return a bounded saved terminal
text answer with `x-meridian-response-replayed: true`, preserving message ID and
usage without a new model invocation. This cache is separate from OpenAI Responses
storage and does not change `store: false`. Explicit `idempotency-key` headers or
`meridian_request_id` body fields additionally enable scoped tool-batch/ordinary-turn
replay. Reusing an ID for a changed request is 409; consumed/in-progress tool
results prohibit redelivery of the old call. IDs are bounded and snapshots share
the existing answer budget. Native-grant requests are excluded. This is bounded
request idempotency, not an exactly-once client-tool execution contract; see the
backend guide and integrations for supported retry boundaries (#1073).

Antigravity intentionally relaxes #1074's changed-delivered-history/batch rule:
a validated complete client history may retire and join its single idle owner
before cold replay, with matching model/session/execution controls and native
grants disabled. Known completed IDs without live owners may be included; active
responses and mixed live owners still conflict. This recovers production Claude
Code dropped-stream histories without re-executing the old pending call.
Exact consumed-result continuations can retry after joined 401/408/429/499/5xx
failures, before another client tool was delivered. Other deterministic failures
remain 409; failed fingerprint persistence logs an error and preserves the
original status and Retry-After. This is not exactly-once external execution. Owner-approved
2026-11-22 (#1561), on the condition that the recovery never re-executes a client
tool.

Identified Antigravity Messages requests may set `x-meridian-replay-only: true`
to recover a saved response without starting generation. The same fingerprint,
credential scope and consumed-tool checks apply; a missing snapshot returns 404.
The header requires an explicit request ID and native grants disabled; invalid
values and non-Anthropic use are rejected. JSON/SSE selection may change.
This supports the OpenCode incremental-text recovery integration (#1073).

With Antigravity state persistence, identified Messages requests without a saved
response after an unclean restart return HTTP 409 with recovery guidance. A
hash-only unfinished-request journal is bounded to 128 entries/30 minutes; clean
cleanup removes entries, and full admission returns 429 rather than evicting an
unresolved guard. This is not active-process restoration or client-tool execution
journaling. Failed official read-only probes impose a five-second readiness
cooldown with HTTP 503 and Retry-After. Both changes are within #1073's recovery
and failure-handling scope.

On Antigravity, top-level response `usage` (JSON, SSE `message_delta`,
`onResponse` observers, saved-answer replay, and OpenAI Chat Completions /
Responses translations) reports the `input_tokens`, `cache_read_input_tokens`,
and `output_tokens` of the latest parent `agent_response` model call consumed by
that response (`cache_creation_input_tokens` is always `0`), deliberately
departing from Anthropic's summed-iterations convention so context-reading
clients do not double-count multi-call turns. Child `tool`/`subagent` usage
frames do not overwrite response `usage`. Within a turn, a response that consumes
no new parent model call (such as a separately delivered queued tool call)
repeats the current turn's latest parent call; a new warm turn resets this state
and reports zeros if no parent call reports in that turn. `/telemetry/*`,
`onTelemetry`, and totals still sum every emitted model-call usage frame consumed
by the request plus emitted history priming (#1652).

Streaming Antigravity Messages responses (and foreground OpenAI translations)
hold committing HTTP `200 text/event-stream` until the first validated
deliverable output or `MERIDIAN_AGY_STREAM_HOLD_MS` (default `45000`, capped at
`90000`, `0` disables; invalid or whitespace-only values fall back to default) so
pre-output failures return real HTTP status codes and `Retry-After` instead of
`200` + SSE `event: error`. Usage events, discarded forced-tool text, and
pre-validation errors never commit the stream; failures after commit or hold
timeout continue to emit SSE `event: error` (#1073).

The `POST /login` and `POST /logout` browser session flow applies solely to the
proxy server's admin web UI and backing admin endpoints (`/telemetry*`,
`/profiles*`, `/plugins*`, `/settings*`, `/providers*`, `/build-status`,
`GET /v1/usage/quota/all`, and `POST /v1/usage/quota/reset`). It preserves
`hasValidApiKey`, `requireAuth`, `/v1/messages`, `/v1/models`, `/v1/sessions/*`,
`/antigravity/*`, and standalone Antigravity strictly as API-key header
authenticated routes and adds no new exported proxy configuration keys.

The fork's machine-to-machine profile routes (`/profiles/access-tokens`, `/profiles/injected-tokens`, `/profiles/route-availability`, `/profiles/catalog`, and `/profiles/catalog/import`) remain API-key-header-only; admin cookies do not satisfy their API-key gate or change their other requirements.

The owner approved #1281's corrected full reachability contract on 2026-10-05.
Claude/combined health adds aggregate `upstream.claude` observations without raw
errors or account identities. The state is local and ephemeral; configured-egress
transport answers do not prove Anthropic origin, account validity or inference.
Default readiness requires three definite connection failures spanning 120 seconds
and holds until 300 seconds after the latest failure; the subsequent probing state
is passive. Null retry statuses and generic read timeouts do not establish failure.
The loopback override has optional configured-key protection, the exact existing
hostname Origin policy and a bounded TTL; no public ProxyConfig or global CORS
expansion is approved. Standalone/mounted Antigravity probes remain unchanged.
Correctness, actual affected-flow evidence and final-head CI remain acceptance
gates distinct from this approval. No release is authorized.

## Profile catalog v1

`GET /profiles/catalog` returns `200` JSON under the same API-key gate as `/profiles/list`. `POST /profiles/catalog/import` takes exactly that document shape (unknown fields at every level are discarded). `?` denotes an optional field, omitted when unknown. Neither route exposes credential values or paths, credential lifetimes or history, usage, quota, telemetry, routing order, or reserves. Both send `Cache-Control: no-store` on their route responses.

```text
{ version: 1, generatedAt: ISO-8601 UTC string, hostname: string,
  claude: [{ id: string, type: "claude-max" | "api" | "oauth-token", aliases?: string[],
    email?: string, organizationName?: string, accountUuid?: string, organizationUuid?: string,
    subscriptionType?: string, rateLimitTier?: string, planLabel?: string }],
  chatgpt: [{ name: string, aliases?: string[], accountUserId: string,
    accountId?: string, email?: string, planLabel?: string }] }
```

Import also requires a matching `Origin` (including the normal matching HTTPS public origin behind TLS termination), or if `Origin` is absent, a loopback peer and loopback Host with no forwarding headers. The peer is the actual connection, not a forwarded address. An explicitly foreign Origin is refused even on loopback. The standard API-key gate still applies. The import uses `generatedAt` and `hostname` as source metadata, not an ordering protocol or trusted identity.

`200` returns `{created, updated, unchanged, localOnly, refused}`. Every field is an array of `{provider: "claude" | "chatgpt", id: string}`; `refused` entries also have `reason: string`. Claude uses its canonical `id`; ChatGPT uses the profile name, not `accountUserId`. A refused entry does not prevent independent entries from importing. The import does not remove or rename destination-only profiles. Conflicting or invalid incoming aliases are skipped; a name that cannot be imported is refused. Malformed JSON, schema errors and unsupported versions return `400 invalid_catalog`; cross-origin or non-loopback CLI writes return `403 forbidden_origin`; profile changes in credential read-only mode return `403 credentials_readonly`; an import storage failure returns `500 catalog_write_failed`. Route errors are `{code, error}`. Retry a storage failure after correcting it: an earlier slot or settings write in the batch may already have succeeded.

On `/profiles/list`, known local Claude facts take precedence and the catalog fills missing display fields only. ChatGPT placeholders are additive entries in `profiles[]` with `type: "chatgpt"`, `provider: "chatgpt"`, `catalogPlaceholder: true`, `seat` equal to `accountUserId`, `loginState: "needs_login"`, `loggedIn: false` and `isActive: false`. When that seat exists in the configured credential source the ordinary row replaces it. On an owned instance, `POST /profiles/chatgpt/connect/start` and `/profiles/chatgpt/connect/device` accept the placeholder's name in `profile` (or `name`) and require OAuth to return the matching `accountUserId` before saving a local login.

## Injected access tokens v1

`GET /profiles/access-tokens` returns `200` with the shape below. `POST /profiles/injected-tokens` accepts the same shape plus optional `source: string`. These are **secret documents**. Both routes require a direct loopback TCP peer and Host, with no forwarded headers or browser indicators (`Origin`, `Sec-Fetch-Site`), plus the normal API-key gate, plus `X-Meridian-Token-Secret` carrying the contents of `token-routes.secret` in the receiving instance's config directory. Meridian creates that file at start (mode 0600, 43 base64url characters), publishing it whole and never overwriting it; deleting it rotates it, and Meridian makes a new one on the next token request or start. A file that is not a regular 0600-or-stricter file of the running user is refused, not repaired. All responses are `Cache-Control: no-store`.

```text
{ version: 1, generatedAt: ISO-8601 UTC string,
  claude: [{ id: string, accessToken: string, expiresAt: epoch milliseconds }],
  chatgpt: [{ name: string, accountUserId: string, accountId: string,
    email: string | null, accessToken: string, expiresAt: epoch milliseconds }] }
```

Export selects only unexpired access credentials from the configured Claude subscription profiles and Meridian-owned ChatGPT seats. It does not export adopted/followed, injected, setup-token or API-key credentials and does not renew them. The transfer cap is 1 MiB and 256 entries per provider. POST rejects unknown fields at every level, including `refreshToken`, before changing the saved snapshot.

`200` import response: `{accepted: {claude: string[], chatgpt: string[]}, ignored: [{id: string, reason: string} | {name: string, reason: string}]}`. Claude uses canonical profile IDs and ChatGPT uses the submitted names. `ignored` reasons: `expired`, `unknown_profile`, `not_claude_subscription`, `own_credential`, `duplicate_profile`, `duplicate_seat`, `chatgpt_not_configured` (explicitly off). An empty push clears the snapshot. A pusher sends its set when it changes and at least every 30 minutes; after 40 minutes without one, a refusal no longer names the next push as its end. Route errors are `{code, error}`: 400 `invalid_push`, 403 `loopback_required`, `token_secret_required` or `credentials_readonly` (POST), 413 `too_large`, 500 `export_failed` or `store_write_failed`, 503 `token_secret_unavailable` (the secret file is unusable; the log says why).

`GET /profiles/list` entries expose `credentialSource: "own" | "injected" | null`; injected entries add `injectedExpiresAt` and, if supplied, `injectedSource`. The own sign-in is still `loginState: "needs_login"`, `loggedIn: false` when borrowing. `/health` sets `auth.credentialSource: "injected"`, `auth.injectedExpiresAt`, `auth.loginState: "needs_login"` and **`auth.loggedIn: true`** for serving Claude access. `auth.loggedIn` remains the serving gate there, not a local-sign-in indicator. `chatgpt.ready` includes usable injected seats.

`GET /telemetry/injected-claude-refusals` uses the telemetry authorization gate and returns `200` JSON `{counts: [{profileId: string, count: number}]}` for distinct confirmed refusal attempts by profile in the preceding 24 hours. A request that recovered still counts; repeated diagnostic rows for the same request and profile count once. An empty `counts` array means zero under sufficient telemetry coverage. An instance without adequate retained evidence returns a non-success response rather than a partial count or an invented zero. The response contains no diagnostic text or credentials.
