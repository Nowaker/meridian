# Monitoring and Usage

[← Back to README](README.md)

Meridian records request metrics, diagnostic events, and token/cache anomalies. These explain traffic through this proxy; account quota comes from upstream and can include usage outside Meridian.

## Where to Look

| Surface | What it shows |
|---------|---------------|
| `/` | Account usage, active profile, and recent aggregate metrics |
| `/profiles` | Profile authentication and usage |
| `/telemetry` | Requests, timings, token/cache metrics, diagnostic logs, and envelope audits |
| `/health` | Health, authentication, build provenance, and available renewal information |
| `/metrics` | Prometheus request counters and duration histograms |

The default URL is `http://127.0.0.1:3456`. Protected routes require `x-api-key` or a Bearer token when `MERIDIAN_API_KEY` is set; `/` and `/health` remain open, but the landing page's protected data requests still require authentication.

## Usage Limits

- `GET /v1/usage/quota` returns usage information for the selected profile; use `?profile=<id>` to select a particular account.
- `GET /v1/usage/quota/all` returns per-profile snapshots. Available windows depend on the account and may include five-hour, weekly, or model-specific limits.
- Read utilization together with the reset time and snapshot freshness. An unavailable or stale value is **not zero usage**. `no_token`, `rate_limited`, and `upstream_error` mean different things; an API-key profile may report `not_oauth`.
- Quota reads use a cached upstream OAuth endpoint (normally a 30-second cache), not a local conversion from tokens to subscription percentage. SDK rate-limit events provide additional information when available. Frequent polling cannot make missing upstream data authoritative.

Claude profiles in `/v1/usage/quota/all` also include `bankedResets`:

```json
{
  "bankedResets": {
    "eligible": true,
    "ineligibleReason": null,
    "nextGrantId": "example-reset-grant",
    "grants": [
      {
        "id": "example-reset-grant",
        "resetsLeft": 1,
        "expiresAt": 1792684800000,
        "startsAt": null,
        "paused": false,
        "usableNow": true
      }
    ]
  }
}
```

Each grant keeps its own remaining reset count and expiration date.
`expiresAt` is Unix epoch milliseconds, or `null` when the date is unknown.
`id` is the provider's grant identifier, or `null` when unavailable.
`startsAt` (epoch milliseconds), `paused` and `usableNow` are the provider's
own per-grant flags; `nextGrantId` is the grant the provider would redeem next
(only when it names a listed grant) and `ineligibleReason` is the provider's
reason the account is not eligible (for example `cli_version`). Each is `null`
when absent or unreadable. Meridian passes these through and never chooses a
grant for you.
The list preserves provider inventory, including exhausted, paused,
not-yet-started and expired grants. It is not a count of resets usable now,
and `eligible` does not establish that a particular grant can be used.
`bankedResets: null` means reset information is unavailable, including for
non-OAuth profiles. A valid empty `grants` list means the provider returned
no grants. Read reset data with the profile's `fetchedAt`, `stale` and `failure`
fields, just like its usage windows. This endpoint only lists grants; it
does not redeem them.

Subscription limits, context occupancy, and API-equivalent cost are different measures. A cache hit does not mean zero subscription usage, and a large context window does not mean that much quota remains.

### Redeeming a banked reset

`POST /v1/usage/quota/reset` consumes a reset if Claude accepts the request.
It is an explicit action, not a quota poll or health check. Send a JSON object:

```json
{
  "profile": "work",
  "grantId": "chosen-grant-id",
  "requestId": "client-operation-uuid"
}
```

All three fields are required. Use the profile and grant IDs from
`/v1/usage/quota/all`; there is no active-profile or next-grant fallback.
Use `profile: "default"` for the single-account entry when no profiles are
configured. API-key and static token-only profiles cannot redeem Claude grants
and report `not_oauth`; token-only profiles also cannot read the host account's
grant inventory under their own profile ID.
`grantId` accepts 1–40 lowercase letters, digits, underscores or hyphens.
`requestId` accepts 1–64 letters, digits, underscores or hyphens.
Generate a request ID once per intentional redemption and retain it with
that operation.

The endpoint uses the selected profile's OAuth token to resolve its organization.
It inherits API-key authentication and rejects cross-origin browser requests.
Responses use `Cache-Control: no-store`.

A parsed provider response returns HTTP 200 with the requested IDs and
`result`, `reason`, `resetsLeft`, `cleared`, `weeklyResetsAt` and `cooldownUntil`.
Only `result: "reset"` confirms redemption. Other results are `already_used`,
`not_limited`, `cooldown`, `ineligible` and `unavailable`.
Times are epoch milliseconds, or `null` when unavailable; timezone-free provider
timestamps are UTC. Invalid optional metadata becomes unknown without hiding
a confirmed `result: "reset"`.
An `already_used` or uncertain outcome invalidates the selected account's cached
usage. Superseded quota polls join the current read rather than reporting a false
upstream failure.

A confirmed reset instead corrects the cached usage, because Anthropic often
refuses the next usage read for a while. Until a read succeeds, the account's
entry in `/v1/usage/quota/all` is its last reading with the cleared windows at 0
and the spent grant counted down, plus:

```json
{ "stale": true, "fetchedAt": 1798142400000, "resetAssumed": { "at": 1798142400000, "windows": ["seven_day", "seven_day_fable"] } }
```

`resetAssumed` names the windows Meridian set to 0 and when; Anthropic has not
confirmed them. `fetchedAt` is the time of the reset, and the other windows are
from the reading before it. With no earlier reading `resetAssumed.windows` and the
entry's `windows` are empty. The field disappears with the next successful reading.

Only a confirmed reset clears local SDK windows explicitly listed in `cleared`
and matching reported refusal state. Uncleared weekly/model limits and independent
overage metadata survive. Unknown, non-quota and unrelated routing exclusions
remain conservative; an uncertain outcome never erases known refusal state.

Missing upstream OAuth credentials return HTTP 503 with `code: "no_token"`. An
account served on access that another Meridian pushes returns `access_expired`
once that has run out. Nothing has been sent in either case.
HTTP 401 remains the Meridian API-key authentication failure.

Meridian sends one redemption POST and does not retry it automatically.
Transport failures or invalid responses after dispatch can return
`indeterminate: true`: the reset may have been consumed even though the response
was lost. Re-read quota and confirm the outcome before another intentional
attempt.

Only one redemption per profile runs at a time: another request for that
profile while one is in flight returns HTTP 409 `reset_in_progress` and sends
nothing upstream. Once Meridian has sent the mutation, it remembers the outcome
for that profile and `requestId` for 15 minutes (up to 256 outcomes, oldest
dropped first; a restart forgets them). Repeating the same `requestId` with the
same `grantId` returns the remembered response again, with the same status and
`replayed: true`, without contacting Claude — this includes uncertain outcomes,
so a blind retry cannot spend a second grant. Repeating a `requestId` with a
different `grantId` returns HTTP 409 `request_id_conflict`. Fresh responses carry
`replayed: false`. Failures before the mutation was sent (`no_token`,
`no_organization`, an unreadable organization) are not remembered. To make a new
intentional attempt, use a new `requestId`. Claude's client reuses IDs after
uncertain outcomes, but server-side deduplication is not guaranteed.

Every Claude OAuth usage, identity and reset request identifies itself as the
Claude Code version installed with Meridian.

### Redeeming a ChatGPT seat's banked reset

`POST /profiles/:id/chatgpt-resets/redeem` spends one of a ChatGPT seat's banked rate-limit resets: the one that expires soonest. `:id` is the seat's profile id, seat id or an alias. There is no body. ChatGPT clears the seat's usage windows and starts its binding window again: the seat renews a full window after the redemption, or after its next request, not on its old date.

Only an instance in `owned` mode that holds the writer lease (and is not
`MERIDIAN_CREDENTIALS_READONLY`) redeems; any other answers HTTP 409
`not_owned`. The route inherits API-key authentication, rejects cross-origin
browser requests (403 `forbidden_origin`), and answers 404 `profile_not_found`
for an id that names no seat.

Meridian lists the seat's credits again, writes the chosen credit to
`chatgpt-reset-ledger.json` beside the seat store before the consume is sent,
and records how it ended. The consume carries an idempotency key derived from
the credit id alone, the same key oc-codex-multi-auth's `codex-reset` sends.
A credit whose consume may have gone through (no answer, a 5xx, an unreadable
answer, or a success while ChatGPT still lists the credit) is never tried
again; one ChatGPT refused may be redeemed again by hand. One redemption runs
per seat at a time (409 `redeem_in_progress`).

HTTP 200 returns `{profile, result: "redeemed", creditKey, expiresAt,
windowsReset, redeemedAt, remaining, usage}`: `creditKey` is a short hash
naming the credit, never its id; `usage` is the seat's reading taken after the
reset, and the seat's quota bench is lifted. Failures return `{profile, code,
error}`: 502 `redeem_failed` (with `creditKey`, `expiresAt` and
`indeterminate`; `indeterminate: true` means the reset may have been spent, so
re-read the seat before trying again), 404 `no_reset` (none banked, or every
banked one already tried), 503 `unavailable` (the seat's token cannot be used
or the credit list could not be read; nothing was sent).

A redemption that went through is also announced on `/profiles/events` ([`reset_redeemed`](#auto-redeeming-chatgpt-banked-resets)).

### Auto-redeeming ChatGPT banked resets

On an `owned` instance Meridian plans every seat's banked resets once a minute and, with the `resetAutoRedeem` ChatGPT setting on, redeems the due one by itself. It is off by default: two instances owning the same ChatGPT accounts must never both redeem them, so a supervisor (Vibeterm) turns it on for exactly one. A redeemed reset clears the seat's usage and starts its binding window again: the seat renews a full window after the redemption, or after its next request, not on its old date. A reset is worth about the time the seat would otherwise sit spent, and it is spent as late as possible. For the seat's soonest-expiring reset that may still be tried (expiry E, the binding window's renewal R, margin `resetSafetyMarginHours`, 2 by default, and renewal wait `resetRenewalWaitHours`, 24 by default):

- **usage**: once the binding window (the widest one at least a week wide; 5-hour windows never count) has at most `resetNearEmptyPoints` (0.5) percentage points left, now or as projected from its pace so far, when R is at or after E - margin, or when R comes more than the renewal wait after that moment. A seat that renews before E - margin and within the renewal wait of running out gets its quota back soon, so its reset waits for the deadline: with the defaults, a seat used up 6 days before its renewal redeems at once, and one that renews in 5 hours waits;
- **deadline**: at E - margin, when that gains. Redeemed at t, a reset gives back the used share u of the binding window and moves its renewal R out to t + L, the window's length L later, so it goes ahead only when `u > (L - (R - t)) / L`: when the seat has used more of its window than the share of it that has passed. At break-even or a loss, the plan's `trigger` is `none`, its `reason` says what the redemption would give back and cost (ahead of the deadline, also how much use would make it gain), and the reset is left to expire. An approval does not override this, and a redeem from the seat's card is not judged. With the usage or the renewal unknown, or a window that renews before the deadline, the reset is redeemed at E - margin as before until a reading of the window covering the deadline exists.

ChatGPT counts a reset as applicable only once a seat is limited, so a due
reset is tried even when it is not: a refusal leaves it banked and it is tried
again every 30 minutes, each time with an idempotency key of its own. A reset
that went through but left the binding window as used as before is
`spent_without_reset` and is reported as a failure.

Right before the irreversible consume, a scheduled redemption lists the seat's credits and reads its usage again, with no cache, and stops, recorded `superseded` (the credit stays banked), when the credit is gone, the binding window started within the last 15 minutes and is not near empty (another instance, or a renewal, just reset it), a usage-triggered redemption finds the window no longer near empty, or a deadline-triggered one finds that redeeming now would no longer gain. Credits are taken soonest expiry first, ties by credit id, so two instances redeeming one seat at once name the same credit and send the same idempotency key, and ChatGPT spends it once. A person's redeem from the card skips this gate: ChatGPT decides.

`GET /profiles/chatgpt-resets/plan` answers `{settings, seats, asOf}`. `settings` holds `enabled`, `nearEmptyPoints`, `safetyMarginHours`, `renewalWaitHours` and `askAheadHours` (how far ahead a supervisor such as Vibeterm asks; Meridian only reports it). Each seat is `{profile, seat, available, listed, next: {creditKey, expiresAt} | null, binding: {type, utilization, resetsAt} | null, applicable, trigger: "usage" | "deadline" | "none", due, earliestRedeemAt, deadlineAt, decision: "pending" | "approved" | "prevented", heldUntil, reason, lastAttempt}`. `earliestRedeemAt` is exact for the deadline and projected from the window's pace so far for usage; `reason` is a sentence for a person. The plan is computed while auto-redeem is off too. `listed` is true when ChatGPT listed the seat's resets: `available` is then their count, so `available: 0` with `next: null` means the seat has none left. It is false when the list could not be read, and `available: 0` then says nothing about how many are left.

`PUT /profiles/chatgpt-resets/decisions` with `{creditKey, decision:
"approve" | "prevent"}` records the operator's say on one reset (same-origin
only; 400 `invalid_request`, 404 `reset_not_found`). A prevented reset is never
auto-redeemed, and its seat is held: none of its resets is redeemed by itself
until the seat's binding window renews (`heldUntil` on the plan and in the
answer), so "don't" never turns into "spend the next one". Approving that
reset lifts the hold. An approval is otherwise recorded and shown only, since
an unanswered plan proceeds as well.

`GET /profiles/events` carries `reset_planned` (a seat's next redemption
changed: another reset, trigger, or a time that moved an hour or more),
`reset_redeemed` and `reset_redeem_failed`, each with `provider: "chatgpt"`
and `reset: {creditKey, expiresAt, trigger, earliestRedeemAt, outcome,
error}`. A refusal ChatGPT counted no reset applicable for is reported only
when no later try fits before the reset expires.
A redemption from the seat's card appends `reset_redeemed` too, with `trigger: "manual"` and `earliestRedeemAt: null`; a refused or failed one from the card appends no event.


## Reading Token and Cache Metrics

The SDK separates uncached input, cache reads, and cache creation. Meridian calculates:

```text
cache hit rate = cache-read tokens /
                 (uncached input + cache-read tokens + cache-creation tokens)
```

With no measured input, there is no defined rate. A low `inputTokens` value alone does not mean a small prompt: most of it may have been served from cache.

| Pattern | How to interpret it |
|---------|---------------------|
| First request has no cache reads | Usually normal warm-up |
| Repeated continuations have high cache reuse | Expected for a stable prefix and short gaps; no fixed percentage is guaranteed |
| One miss after a restart, account/model switch, or long gap | Investigate in context; it does not by itself prove a bug |
| Repeated low reuse on a stable conversation | Check identity, lineage, prompt/tool changes, account routing, and replay events |
| Large uncached input or cache writes | May be a large tool result, changed prefix, or full-history replay |

Prompt caching is controlled upstream. Session persistence preserves conversation mappings and SDK transcripts; it does not guarantee that an upstream prompt cache stays warm. Meridian stabilizes tool registration order, but changes to the prompt, model, account, or history can still reduce reuse.

## Where a Slow First Byte Went

Every model request gets a request ID and a stage breakdown. Send your own `x-request-id` (1-128 characters of letters, digits and `._:-`, a UUID qualifies) to find the request later; Meridian echoes the ID it used on every response.

The `Server-Timing` response header lists Meridian's stages so far. Entries named `meridian.*` follow one another without overlap, so adding them up gives the time Meridian spent before the provider answered; entries named `meridian-info.*` are totals or overlapping measurements and are not added. For example, `meridian.admit;dur=3, meridian.queue;dur=812;desc="session", meridian.account;dur=40, meridian.upstream.connect;dur=95, meridian.upstream.headers;dur=2100, meridian-info.upstream.ttft;dur=4300, meridian-info.total;dur=6420` says the request waited 812 ms for an earlier turn of its session and the model took 4.3 s to its first token after the request was sent. A Claude stream sends its headers before the SDK starts, so its header ends at that point (`meridian-info.flush;desc="before-upstream"`); the stages after it arrive in the body as SSE comment lines, `: meridian-server-timing ...`: one when Claude Code has started and only Anthropic is left to wait for (`flush;desc="upstream-start"`), one just before `message_start` with that wait (`flush;desc="message-start"`), and one with the model's time to first token just before the first text. Add the `meridian.*` entries of the header and all comments together. SSE clients skip comment lines.

The full record, every attempt included, is in telemetry: the request table's waterfall colors Meridian's waits, its own work, the wait for the provider and the model's response, the TTFB cell shows the model's own time to first token, and `/telemetry/summary` reports percentiles per stage (`stages`) and for the model's first token (`upstreamTtft`). The stage names are listed in [`src/proxy/SPEC.md`](src/proxy/SPEC.md#stage-timings).

## Anomaly Detection

Thresholds come from [`src/proxy/tokenHealth.ts`](src/proxy/tokenHealth.ts):

| Anomaly | Trigger | Severity |
|---------|---------|----------|
| Context spike | Uncached input grows more than 60% from a previous baseline of at least 1,000 tokens | Warning; critical above 200% growth |
| Cache miss on resume | Cache hit rate ≤5%, with positive uncached input | Warning without a previous session metric; otherwise critical |
| Output explosion | Output exceeds twice the previous turn and 2,000 tokens | Warning |

These are investigation signals, not proof of cache corruption. Alerts appear in stderr as `TOKEN WARN` / `TOKEN ALERT`, in the dashboard's token logs, and at `/telemetry/logs?category=token`. Meridian currently exposes these in logs and the web UI; it does not send native desktop notifications.

For malformed or undelivered responses, inspect the dashboard's **Envelope** card and correlate its diagnostic events with the request ID. Silent-turn and upstream-idle events help distinguish empty responses, stalls, and client cancellation from successful completion.

## Diagnostic Queries

These examples assume local proxy authentication is disabled. Add `-H "x-api-key: $MERIDIAN_API_KEY"` when enabled.

```bash
curl -s 'http://127.0.0.1:3456/health' | python3 -m json.tool
curl -s 'http://127.0.0.1:3456/v1/usage/quota/all' | python3 -m json.tool
curl -s 'http://127.0.0.1:3456/telemetry/requests?limit=10' | python3 -m json.tool
curl -s 'http://127.0.0.1:3456/telemetry/logs?category=token' | python3 -m json.tool
curl -s 'http://127.0.0.1:3456/telemetry/summary?window=3600000' | python3 -m json.tool
curl -s 'http://127.0.0.1:3456/telemetry/timeseries?window=86400000&bucket=3600000' | python3 -m json.tool
```

Request queries support `limit` (up to 500), `since` (epoch milliseconds), and `model`. Logs support `limit` (up to 500), `since`, and `category`. Summary `window` is milliseconds and defaults to one hour.

For conversation counts, use distinct `clientSessionId` values. A request without a client conversation key, a keepalive beat, or an older stored row may omit it. `sdkSessionId` identifies a provider SDK transcript; multiple SDK transcripts can belong to one client conversation.

Timeseries covers `start` (inclusive) to `end` (exclusive, default now) in buckets of `bucket` milliseconds (default one hour, at least one minute) aligned to `start`, so passing local midnight yields local-hour buckets. `window` (default 24 hours) can replace `start`. A range over 31 days or 1,000 buckets, or with `start` not before `end`, answers 400 with `{error}`. Every bucket is returned, empty ones included, with `requests`, `errors`, the four token totals, `cacheHitRate`, `p50TotalMs`, `p50TtfbMs`, `costUsd` and `unpricedRequests`; the rates and latencies are `null` where a bucket has nothing to measure, and `costUsd` is `null` when every request in the bucket is unpriced. Buckets count what summary counts, so they sum to its totals for the same range. `truncated: true` means the store no longer holds the whole range (the in-memory ring has evicted older rows, or the range reaches past SQLite retention) or the read hit its 100,000-row bound.

The CLI writes logs to stderr. The supervisor/service may redirect them to `~/.cache/meridian/proxy.err`; this is not a universal CLI log file. Use `docker logs <container>` or `journalctl --user -u meridian` for those deployments.

### ChatGPT dispatch errors

The ChatGPT turn summary and `/telemetry/requests` distinguish `cancelled` (the inbound signal was aborted when fetch rejected) from `upstream_unreachable` (fetch rejected without that signal being aborted, or Meridian received a response but threw while labeling its stream). These are diagnostic reasons; the backend still returns its generic HTTP 502 and existing fallback rules still apply.

For fetch failures, the stderr journal adds `error_stage=fetch` to the turn summary. Optional `error_name` and `error_code` fields contain only recognized runtime values; `error_code` can come from the immediate cause when the error itself has no recognized code. These fields are not stored in request telemetry. Stream relabeling failures do not have fetch diagnostics. Error messages, URLs, abort reasons and raw causes are never serialized into the diagnostics.

## Prompt-Cache Keepalive

When the operator turns on [prompt-cache keepalive](docs/configuration.md#prompt-cache-keepalive), its background requests are recorded with `requestSource: "cache-keepalive"`. They answer no client, so the request, error, cache-hit, route and cost figures leave them out; the dashboard's **Cache Keepalive** section, `cacheKeepalive` in `/telemetry/summary` (beats, reached, not reached, tokens, `estimatedUsd`) and `meridian_cache_keepalive_beats_total{outcome}` in `/metrics` report them separately. A beat that never reached upstream was skipped and is not an error.

## Persistence

By default, request metrics and diagnostic logs live in bounded memory stores and disappear on restart. Enable SQLite history before starting Meridian:

```bash
MERIDIAN_TELEMETRY_PERSIST=1 meridian
```

The default database is `~/.config/meridian/telemetry.db`, with seven-day retention. Override these with `MERIDIAN_TELEMETRY_DB` and `MERIDIAN_TELEMETRY_RETENTION_DAYS`. Check startup output: initialization failure falls back to memory. Containers must persist the database directory to retain history across recreation.

## Prometheus Scope

`/metrics` renders counters and histograms from retained request records (up to 10,000), rather than independent lifetime accumulators. Values can fall as records leave the in-memory buffer or retention window. Treat them as a view of retained traffic; do not assume monotonic lifetime counters for alerting or `rate()` calculations.

## Estimated Cost

The dashboard and `/telemetry/summary` expose `costEstimate`: an **API-equivalent estimate**, not an invoice or remaining subscription budget. Actual billing depends on the configured authentication profile, plan, and upstream rules.

Rates come from [`src/telemetry/pricing.ts`](src/telemetry/pricing.ts), plus local overrides. They are not fetched live. A Claude model without an entry, such as a new release, is valued at the rates of the newest known model of its family that is not newer than it; the table says `at <model> rates` beside it and the API names that model in `ratesOf`. Other models without an entry are excluded from the total and shown as unpriced; totals can therefore be incomplete.

OpenAI (GPT/Codex) rates live in the generated [`src/telemetry/openaiPricingData.ts`](src/telemetry/openaiPricingData.ts): Standard tier, with a model's long-context rate for a prompt over its threshold where the table lists one (272K tokens); Fast mode requests are underestimated. They apply only to requests an OpenAI model served, which is every GPT request when [ChatGPT subscriptions](docs/configuration.md#chatgpt-subscriptions) are served. Where they are not, a GPT model id sent to the OpenAI-compatible endpoints is answered by Claude and valued as the Claude model that answered it; a request that recorded no such model stays unpriced unless you add an override for that id. Effort and date suffixes (`gpt-6-sol-high`, `gpt-5.5-2026-04-23`) price as the base model.

`bun scripts/update-openai-pricing.ts` regenerates that table from [models.dev](https://models.dev), cross-checked against LiteLLM, and checks it against the official rates kept by hand in [`src/telemetry/openaiOfficialPricing.ts`](src/telemetry/openaiOfficialPricing.ts). It changes nothing and exits 1 when a model has no cached-input price, a known model disappears (unless `DELISTED_OPENAI_MODELS` names it, which keeps its last known price), or two sources differ by more than 1%. `--check` exits 2 when the table would change. The `Update OpenAI pricing` workflow runs it daily and opens a PR when rates change.

Edit rates under **Model Pricing** at `/settings`. Overrides persist to `~/.config/meridian/model-pricing.json` (`MERIDIAN_PRICING_CONFIG` overrides the path), and apply on the next refresh. The API is `GET /settings/api/pricing`, `PUT /settings/api/pricing/:model`, and `DELETE /settings/api/pricing/:model`.
