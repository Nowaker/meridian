---
id: chatgpt-backend
type: module-design
status: active
title: ChatGPT backend
parent: architecture
depends-on: [session, profiles-routing, telemetry-ui]
references: [api-contract]
---

## Responsibility

Serve OpenAI models from the operator's **ChatGPT subscription seats** (opt-in):
`/v1/responses` turns for OpenAI model ids and the OpenAI Images routes are
passed through to the Codex backend on one seat, with seat failover, plan/credit
policy, usage and cost telemetry. Also owns seat sign-in and renewal, the
`meridian chatgpt-migrate` and `meridian instance-import` commands, and the
read-only oc-codex usage view on the dashboard.

Code: `src/proxy/chatgpt/` (incl. `migrate/`), `src/proxy/codex/`,
`src/proxy/upstream/`, `src/proxy/instanceImport/`, `backends/chatgpt*.ts`.

## Boundary

- **Provider is decided first.** `upstream/provider.ts` (pure) maps a model to
  its provider *before* profile resolution, session lookup and transcript work,
  because all of those are Claude-shaped. `upstream/backend.ts` is the
  provider-neutral seam; it is a separate axis from `AgentAdapter` (which
  describes the client), so a Codex client can be served by Claude or ChatGPT.
- **Never enters the Claude pipeline:** no Agent SDK, adapter detection, system
  prompt, or plugin hooks, so a Claude-oriented plugin cannot rewrite a GPT
  request. Bodies are adapted only where the Codex backend requires it; the
  response streams back byte for byte, except for `error.recovery` in a failure. A GPT model is never answered by Claude
  (`/v1/messages` returns 404 when ChatGPT is configured).
- **Client attribution stays local.** Turn events retain the optional client and purpose for request telemetry, including retries and Images requests. Codex request headers are assembled separately and never contain a Meridian header.
- **Normalize the observed Responses stream label.** ChatGPT has sent successful Responses streams with no media type or as `text/plain; charset=UTF-8`. Label those bodies `text/event-stream` before inspecting them for seat failover, reasoning-summary filtering or output budget enforcement. Other media types, bodyless or unsuccessful responses, and Images replies are not relabeled.
- **Exactly one program refreshes a seat.** ChatGPT refresh tokens are
  single-use: exchanging one invalidates every other copy and breaks the account
  (`refresh_token_reused`). Hence:
  - `owned` mode holds a machine-wide **writer lease**, taken explicitly at
    startup (never in `createProxyServer`, which tests and embedders call), and
    fails rather than degrades if it cannot;
  - `follow-external` and `codex/` only **read** the oc-codex-multi-auth pool
    and never write it, its locks or the token endpoint;
  - migration *moves* refresh authority rather than copying it;
  - the `exchangeStartedAt` stamp, written before an exchange goes out and
    cleared by the commit of its result, is what stops a second exchange: the
    refresher and renewal pass refuse any stamped seat. Only an error that
    proves the request never left (the lookup failed, the connection was
    refused) takes the stamp back; a timeout or a reset never does. Each
    exchange has its own connection, so none is lost on a reused one that the
    provider is just closing;
  - a stamp no exchange can still clear means "cannot be renewed any more", not
    "closed": the seat serves on its access token until that runs out or
    chatgpt.com refuses it, and is listed with `signInBy` until then. The
    lease holder asks its refresher which exchanges it has out; other readers
    (`MERIDIAN_CREDENTIALS_READONLY`) treat a stamp younger than the exchange
    timeout plus 5 s as in flight, so they may lag a lost sign-in by up to
    about 20 s, and a stamp dated in the future is not trusted (#1463).
  - the renewal pass falls due 80% into a token's life, or at the seat's own
    `seatRenewalHours` interval (6-240 hours) after the token's `iat`, never later than a
    request would renew it; a token without `iat` is left to the request path.
    Each exchange the provider saw is recorded on the seat's own store record
    (`renewals`, newest 64), in the commit of its tokens or beside the stamp a
    failure leaves; an attempt that never reached the provider records
    nothing. The history is never a credential, so a malformed entry is
    dropped on read rather than failing the store. Owner approval pending.
- An explicit device or browser-redirect sign-in claims the current instance's [restart fence](../../../docs/configuration.md#fencing-sign-ins-before-a-restart) before the first provider request or listener operation. Waiting uses the existing 15-minute device and 10-minute redirect TTLs. An exchange already admitted stays counted through persistence; a fenced start never contacts the provider or binds a listener.
- **Banked resets are spent only by the owner, once each.** Only `owned` mode
  holding the writer lease redeems (`resetRedeem.ts`); the consume lives in
  `chatgpt/resetCredits.ts` because `codex/` only ever reads. A credit is
  written to `chatgpt-reset-ledger.json` before its consume is sent, so a
  crash leaves it marked as tried, never free to try again; one whose outcome
  is unknown is never retried, and the idempotency key is oc-codex-multi-auth's
  derivation from the credit id, so the two tools cannot spend one credit
  twice. After a confirmed redemption the seat's cached usage is dropped, its
  quota bench lifted and its usage read again.
  Every confirmed redemption, scheduled or from the seat's card, appends `reset_redeemed` to `/profiles/events`, so a supervisor can retire what it asked about that reset.
  - **A redemption starts the binding window again; it does not keep the renewal date.** The seat renews a full window after the redemption, or after its next request. Desktop's reset ledger, joined with its plan on 2026-12-01, shows it: two seats renew exactly 7 days and 2 seconds after their redemptions, and no seat renews sooner than 7 days after its last one. A reset spent as the window runs out throws away none of the window's quota; one spent earlier gives back only what was used, while the renewal moves out by up to a full window.
- **Auto-redeem spends a reset as late as it can** (`resetPolicy.ts`, pure; `resetScheduler.ts`, a one-minute tick started by `startProxyServer` on an owned instance). Only the binding window triggers, a seat that renews before a reset's deadline waits for the deadline unless it would sit spent for more than `resetRenewalWaitHours` first, a prevented reset is skipped, and a refused one is retried every 30 minutes with a fresh idempotency key. It is off by default (`resetAutoRedeem`), so of several instances owning the same accounts only the one a supervisor turns on redeems. Before the consume a scheduled redemption reads the seat afresh and stops, as `superseded`, when another instance already reset it; credits are picked soonest expiry first, ties by id, so a race spends one credit under one idempotency key. A "don't redeem" decision holds its seat until the binding window renews. The plan is computed while auto-redeem is off, so a supervisor can ask ahead of it; Meridian never asks anyone itself. Each seat says whether ChatGPT listed its resets (`listed`), so a supervisor can tell a seat with none left from one whose credit list was not read.
  - **Usage forecasts need 30 minutes of elapsed window time.** Before then, the plan falls back to the deadline unless observed usage is already at or above the threshold and eligible for usage redemption. The fixed minimum keeps the first few minutes from driving a forecast without making fast burns wait hours or days for a fraction of the weekly or monthly window to pass. `askAheadHours` controls when the supervisor asks, not when the estimate becomes available. Both due triggers retain their existing rules.
  - **A spent seat does not wait days for its renewal** (`resetRenewalWaitHours`, 24 by default). When the binding window renews before the reset's deadline, the usage trigger still fires if the renewal comes more than that many hours after the window runs out, observed or projected; otherwise the reset waits for its deadline. Waiting for the deadline regardless left seats unusable for days and then spent the reset on a partly used window (2026-12-01: three seats at 100% renewing 5 to 7 days out, their resets due in 11). A redemption starts the binding window again (see above), so a reset is worth about the time the seat would otherwise sit spent: most of a week's quota with the renewal 6 days out, almost none 5 hours out. A close renewal still keeps the reset, because it gives the quota back for free (the owner's 2026-11-28 example: a renewal in 5 hours waits). The maximum, 720 hours (a free plan's 30-day window), never redeems before a renewal. For a usage redemption the redeemer's fresh-read gate checks that the seat is still near empty, not how far away its renewal is.
  - **A deadline redemption must gain** (2026-12-01). Redeemed at t, a reset gives back the used share u of the binding window and moves the renewal R out to t + L, the window's length later, so at the deadline it goes ahead only when `u > (L - (R - t)) / L`: when the seat has used more of its window than the share of it that has passed. Compute elapsed time before dividing so subtracting a rounded remaining share from 1 cannot turn break-even into a gain. At break-even or a loss, the plan's trigger is `none`, its reason says what the redemption would give back and cost (and, ahead of the deadline, how much use would make it gain), and the reset is left to expire. An operator's approval does not override it, and a redeem from the seat's card is not judged. Unknown usage or renewal, or a window that renews before the deadline, keeps the redemption at the deadline until a reading covers it. The redeemer judges the gain again on its fresh read right before the consume (`redemptionGain` in `resetRedeem.ts`, shared with the plan), and supersedes the plan if that read shows a loss or break-even. Redeeming at the deadline whatever the usage gives quota away on a seat that has used less of its window than has passed, because the renewal moves out by all the time the window has run: on 2026-12-01 two seats redeemed in the evening had their next resets due 18 hours later, early in their new windows. A window nothing has used yet reports its renewal a full window after each reading (measured the same evening: both seats' renewals moved from 12-08T20:50Z to 21:07Z and 21:46Z with the readings), so it is judged as starting at the reading, and a reset on a seat still unused at its deadline is left to expire.
- Seats are profiles with `type: "chatgpt"` and their own active pointer; they
  never live in Claude's profile config. All additions are absent unless
  ChatGPT is enabled, and existing fields keep their meaning
  ([`api-contract`](../../../.agents/references/api-contract.md)).
- **A provider refusal is handed on with Meridian's reading of it** (`refusalBody.ts`): [`recovery`](../profiles-routing.spec.md#decisions) inside the provider's own `error`, at `response.error.recovery` in a stream's `response.failed`, also one that comes after output. Status, forwarded headers and every other field and frame stay the provider's. A `recovery` in the provider's own body is replaced. A refusal that is no OpenAI error, such as a gateway's page, is told in that shape with its text as the message.
- **Keepalive: an idle conversation gets its last request again** (`keepalive.ts`, `keepWarm` in `backends/chatgpt.ts`; owner decision 2026-12-27). It runs on the one switch there is, [`cacheKeepalive`](../SPEC.md), with the schedule Claude's beats use.
  - *Why, and why beats.* OpenAI keeps a cached prompt for 30 minutes at least and seldom longer: of the history of sessions that went on after one to two hours, 13% was still cached. The Codex backend refuses the fields that ask for a longer cache (`prompt_cache_options`, `prompt_cache_breakpoint`, `prompt_cache_retention`) on every model tried on 2026-12-27. In a trial on one seat all 11 conversations with beats still had their cache after 50 to 100 minutes, two of them with 119,000 tokens, on GPT-6.2 Sol and GPT-6.3 Astra.
  - *25 minutes, two beats at most.* Counted from the start of the last request or beat. `maxBeats` counts up to two here, because this cache lives half as long: over 13 recorded days one beat saved a net 3.0% of the ChatGPT use, two 6.1%, three 6.3%; the gain shrinks from about four on and is gone at about twenty. By day the gain ran from 0.3% to 15%.
  - *Main conversations only,* with more than ten answered requests (counted over a restart from telemetry) and 50,000 tokens. Two thirds of the subagents' pauses never end. OpenCode names a subagent's parent in `x-parent-session-id`; a client that does not send `x-opencode-session-id`, and so would not say, gets no beats. Titles carry no `prompt_cache_key`. A compaction carries no tools and ends the beats, because the prompt changes after it. Pinned work, warms, loaner tiers and turns paid with credits are never tracked, nor one a Fallback Model answered.
  - *The same request, one line longer.* Meridian holds nothing of a conversation, so the last request is kept as it was sent, and the beat adds one short user message and `tool_choice: "none"`. Model, tools, reasoning and `service_tier` are the request's own. `store` is false and nobody reads the answer. The requests kept are bounded at 200 MB together, the conversation idle longest going first; they are never written to disk, and a restart forgets them.
  - *On the seat that answered last, and it tells nobody anything about it.* Skipped while that seat takes no ordinary work: excluded, held, signed out, free plan, benched, spent, or at its usage reserve, which a warm may pass, unless it is strict, and a beat may not. Under a strict reserve the seat's usage is read first when no recent reading shows room. Whatever comes back, no seat is benched, no window reading taken, no conversation moved and no pushed access refused. A refusal, a timeout or a beat that missed the cache ends the beats of that pause.
  - *Cost, not a turn.* A telemetry row with `requestSource: "cache-keepalive"`; `cacheHitRate` says whether it found the cache. It is left out of requests, errors and the credits pace, spends in the outlook, and moves `warmUntil` on. One beat runs at a time, beside Claude's own one.
- Direct Responses requests can opt in to [pre-dispatch route refusal evidence](../profiles-routing.spec.md#cross-provider-evidence). The ChatGPT backend waits until ordinary seat policy has yielded no dispatch; the provider-specific HTTP proof excludes proxy fallback and billing policies, sits outside streaming, and never authenticates an upstream error body as Meridian-local evidence.
- `chatgpt/migrate/` and `instanceImport/` are CLI-only — **the server never
  imports them**.
- Reuses only `session` durability primitives (durable file writes, process
  incarnation, recovery claims) — never session lineage or caches.
- `chatgpt.com` can drop a connection after about a minute of idleness while Bun 1.4.5 still tries to reuse it: unauthenticated probes against `chatgpt.com` on December 29, 2026 saw 8 of 9 resets after 60 seconds idle and 0 of 9 after 35–45 seconds idle. The probe does not establish whether the first POST reached the upstream application.
- If fetch rejects with `ECONNRESET` before returning response headers and the client has not cancelled, dispatch immediately resends the same request once for that seat with connection reuse disabled (`keepalive: false`). The reset does not bench the seat, advance the seat queue, or count as a seat response. Turn telemetry records `chatGptFetchResetRetries` and the operational log records `fetch_reset_retries` when a retry is sent. Any other fetch rejection, or a rejection not eligible for a retry, stops dispatch without trying another seat or benching the seat and keeps the generic HTTP 502. Turn telemetry records `cancelled` when the request signal is aborted and `upstream_unreachable` otherwise; an exception name is not evidence of cancellation. The internal turn event and operational log record the fetch stage and only allowlisted exception names and codes (direct code, then one cause). Raw errors, messages, URLs and abort reasons are never included; unreadable metadata leaves only the stage. A response relabeling exception keeps its existing 502 path without fetch diagnostics. The outer Responses wrapper still applies configured model fallback. See [monitoring](../../../MONITORING.md#chatgpt-dispatch-errors) for the journal fields.

User-facing behavior: `docs/configuration.md` → *ChatGPT subscriptions*,
*ChatGPT migration*, *Moving ChatGPT seats between instances*.

## Known limitations

- Only the Responses and Images APIs reach ChatGPT; `/v1/chat/completions` and
  `/v1/messages` refuse a ChatGPT-served model rather than serving it.
- Cost figures use OpenAI list prices; Fast-mode requests are underestimated, because the answer does not say which mode served it. Their rows record that Fast was asked for ([`proxy`](../SPEC.md), *Fast mode*).
- With `MERIDIAN_CREDENTIALS_READONLY=1`, owned seats are not renewed ahead of
  expiry by this instance.
- The reset retry is eligible only during the first 2,000 ms from fetch dispatch, inclusive, using the backend clock. A later reset is not replayed, including for image generation, because the upstream may already have done the work.
