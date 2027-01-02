---
id: profiles-routing
type: module-design
status: active
title: Profiles, auth and account routing
parent: architecture
---

## Responsibility

Own the operator's **Claude accounts** and decide which one serves a request:

- profiles — resolve, list, add, rename, switch, browser/pasted-code OAuth
  login, token refresh/health, plan and usage facts, and the cross-process
  profile config store (`profile*.ts`, `auth*.ts`, `tokenHealth.ts`,
  `tokenRefresh.ts`, `oauth*.ts`,
  `planAllowance.ts`, `credentialsMode.ts`), the account each profile is
  signed in to (`organizationName.ts`), the models that account may use
  (`accountModels.ts`), the models Meridian has no entry for
  (`unknownModels.ts`), the models it holds Cyber Verification Program
  access on (`cvpAccess.ts`), profiles signed in to one account
  (`duplicateProfiles.ts`) the post-sign-in re-read state
  (`profileFactsRefresh.ts`) and each credential's login history
  (`authLifecycle.ts`);
- routing modes (`routing.ts`): `active` (default), `sticky` (rendezvous
  hashing), `priority` (fail-over pool) and `active+priority`, plus
  follow-another-instance mode (`followActive.ts`, with its usage figures in
  `followUsage.ts`);
- per-profile rate-limit and exhaustion tracking (`rateLimitStore.ts`,
  `limitDetection.ts`) and human-turn attestation verification for priority
  failback (`priorityAttestation.ts`).

## Boundary

- Does not import `server.ts`, `session/` or adapters. The core supplies the
  session/assignment key and performs dispatch and failover. One deliberate
  exception to the downward flow: `profileCli.ts` (the `meridian profile` CLI)
  calls `chatgpt/seatCli`, because one CLI covers Claude profiles and ChatGPT
  seats.
- Rate-limit facts are **keyed per profile**, and `profileId` is a required
  argument, so no call site can read one account's window for another. A
  profile switch clears nothing; `/auth/refresh` clears only its own profile.
  The one fact scoped wider is a priority exhaustion mark from a quota
  refusal, which also lands on the profiles verified at that moment to hold
  the same account (see *A quota refusal speaks for every profile signed in
  to that account*); the windows, spent records and usage snapshots behind it
  stay per profile.
- The `x-meridian-profile` pin always wins over any routing mode.
- Claude profiles never hold ChatGPT credentials (those live in
  [`chatgpt-backend`](chatgpt/SPEC.md)); routing never crosses providers.

User-facing behavior: `docs/profiles.md`. Throttling and `[1m]` bench scope:
[`architecture`](../../ARCHITECTURE.md) → *Throttling Contract*.

## Decisions

- **Automatic account switching is opt-in.** Several users explicitly do not
  want it, so the default stays `active`. `MERIDIAN_ROUTING` /
  `MERIDIAN_PROFILE_ORDER` fall back to settings; unknown ids are logged and
  unlisted profiles go last — a typo must never change routing.
- **Priority keeps cache affinity.** An existing session stays on a healthy
  account (prompt cache is per account); each profile is tried at most once per
  request; an exhausted pool answers `no_routable_account` (below); only new
  conversations drain back to a recovered preferred account
  (`priorityFailback: next-user-turn` additionally allows an attested human turn
  to fail back).
- A durable priority attempt is released after an explicit Haiku thinking
  validation rejection before SDK execution. The router settles the exact
  claim before returning the validation error. The client can then correct
  and retry the same attested turn. Other validation or runtime errors do
  not by themselves authorize relinquishing the claim.
- **Every session has a home account under `active+priority`** while Claude's strategy is `balanced` (next item; owner decision 2026-12-26). The prompt cache is per account, so a conversation that changes account writes its whole history again. While the active profile outranked assignments, one closing account moved every running conversation at once: measured over 48 hours on one fleet, 411 sessions changed account 7.6 times each and the first step after a change was 21% of all spend, 34-62% on 6.25x accounts. `sessionAdmission.ts` (pure) decides, `sessionPlacement.ts` supplies identity, facts and words, `server.ts` calls them.
  - **Staying.** A session stays on its home while the account may serve it, whatever the pointer or the order does. It is placed anew only when its history has to be written anyway (a new session, right after a compaction, a cache older than the lifetime it was written with) or when its account is closed to it. A missing or stale usage reading never closes an account. A session that asks for nothing while its account is briefly closed keeps its home; after a longer closure it returns only with a warm cache, or when it is placed there anew. Once moved, it is not pulled back.
  - **Eligibility comes first.** Exclusions, holds, reserves, benches, Extra Usage, requirements, loaner tiers and preservation decide which accounts may serve, exactly as without placement. Placement picks among those and is asked again after every refusal, so a filter for one request belongs before it.
  - **Admission.** The first account in the order where the reload plus the expected use fits every window, and where the reload is at most 30% of what the session is expected to cost there. An account marked `useUpFirst` is exempt from that share: its week is about to be lost, so a reload due anyway is best paid from it. Room is the window up to the account's reserves and published limits, less 3% (nothing on an account marked `useUpFirst`), less use so far, less what its residents are expected to use in the next five hours or until the window ends, less what other users of the account have been adding. Accounts whose reading is older than 15 minutes come after those with proven room. With no fit, a cold session keeps its home and any other takes the account with the most uncommitted room: budgets order the choice, they never refuse a request.
  - **One step.** A decision and its booking are synchronous, so requests arriving together see each other's bookings. A booked reload stops counting after its first answer or 30 minutes.
  - **Units** are uncached Opus input tokens: input 1, output 5, cache read 0.1, cache write 2, times the model's list price relative to Opus. That usage windows follow list prices is an assumption. One percent of a five-hour window starts at 0.8M units and one of a week at 7.4M on a 6.25x plan (17M on 20x), and is then learned from own traffic between two readings: the 80th percentile over accounts of the plan, within a factor of two of the start value, because use from elsewhere can only make a sample too small.
  - **Expected use** is fitted on the same 48 hours: a steady 1.2M an hour, more with every compaction up to four, the recent pace fading over a few hours, less the longer a session is idle. The figures are constants; they describe that fleet.
  - **Identity.** The adapter and the request's own session key. A subagent therefore has a home of its own and never moves its parent; one that starts with at least half of its parent's history starts beside it, where that is cached. A side call goes to the conversation's home without booking or moving anything. Under a fingerprint key several conversations may hide, so there a smaller request proves no compaction; neither does one on another model.
  - **Who goes first.** An account a person made active is offered sessions before the order until it refuses, is closed, or the pointer moves (`activeProfilePicked`). `POST /profiles/active` with `automatic: true` says a supervisor moved it, and then the order alone decides. Without any configured order the active account leads. A live force takes every session that may use the account, warm ones included. `cvp` work is led by `cvpActiveProfile`, `restricted` work by the general pick, loaner tiers by their own order and force. Pins and cyber retries are not placed, but what they use counts.
  - **Stored routes and signed turns are unchanged.** Work that may only retain its route is not placed; when its account closes it gets the same refusal as before.
  - **After a restart** the owned server reads the last 24 hours of answered requests from telemetry (`sessionKey`), which gives homes, sizes and spending back; without telemetry the session's stored route or newest mapping names its home. Plan sizes are read in the background, and an account counts as 5x until then.
  - **Not used** by an instance that follows another one's active profile, nor in the other routing modes. Two instances serving the same accounts do not see each other's bookings, only the use in later readings.
  - **No pull of warm sessions onto an expiring loaner.** Modelled on 2026-12-27 with the recorded steps and the real renewals: sessions that are new, compacted, cold or homeless already use such a loaner up to within a point or two of the old behaviour or better, except one that renewed three hours after a start with every session warm elsewhere, where both lost the same. Moving warm sessions as well cost 70-250 more rereads and gained at most two points in most cases, 5-7 in that one.
  - **Keepalive beats count as warmth, not as turns.** A beat that reached upstream moves the moment a session's cache expires, on its home and nowhere else, live and when read back after a restart; its use counts against the account. Without that a session kept warm for hours was placed like a cold one, and the beats were wasted. A beat runs only while the lists the session's own work answers to (exclusions, holds, the supervisor's, `cvp`'s or a loaner tier's) leave its account open: otherwise the next turn goes elsewhere and the beat only spends. A pinned session answers to the user's exclusions alone.
  - **A session may wait for its account's renewal** (`renewalWait.ts`, `renewalWaitMinutes`, 0 to 20, default 10, `MERIDIAN_RENEWAL_WAIT_MINUTES` wins; capability `renewal-wait-v1`; owner decision 2026-12-26). When only its used-up five hours close a session's home and they renew within that time, the session is told to come back then instead of being placed: 429 with `Retry-After`, recovery `retry`, reason `renewal_near`, `retry_at` 10 to 30 seconds after the renewal, spread by session. It never waits longer than the setting in all, nor beyond what its cache survives (five minutes less than its lifetime), nor with under 50,000 tokens of history, nor right after a compaction, nor for an account that something else keeps closed after the renewal: its week, a reserve, a hold, the user's list, a longer bench, a loaner's limits, or a supervisor's exclusion that names anything but `spent` or a `usage-reserve` on its five hours. An exclusion for one of those, or without a reason, counts as over for that session for five minutes after the renewal, because a supervisor needs a while to see it. New sessions, subagents and side calls are placed as usual. A force ends the wait, and so does a person making another account active, for the sessions waiting then: they are placed again when they next ask. The message begins with what the session waits for and how long, because a client's status line shows no more than that, and says how to move it at once. Loaner tiers never wait. It is a refusal the client repeats, not `no_routable_account`: that one parks the session until any account is free, and others are free. Twenty minutes is the limit because OpenCode repeats a request five times at most, at most five minutes apart. Modelled on 13 days of one fleet's traffic, placement leaves 4 of 147 windows of small accounts running dry; waiting saves part of what is left, and filling windows further only makes more of them run dry. `GET /profiles/sessions` lists who is `waiting`.
  - **Settings are read once per comparison**, and accounts are not looked at for a session that stays.
- **`routingAccountLimits` says where a supervisor will close an account** (`accountLimits.ts`, capability `account-limits-v1`): `{version: 1, observedAt, limits: {<profile>: {sevenDay?, fiveHour?, closesAt?, useUpFirst?}}}`, shares 0..1 and epoch ms, the whole map each time. Without it placement would fill a loaner to 100% and lose every session at its 90%. It is advisory: it opens no account and refuses nothing. It counts for ordinary and `restricted` work, never for loaner tiers or `cvp`, which have lists of their own. A map older than 15 minutes and ids nobody has are skipped when used, but `GET` returns the map as it was accepted, so that its writer can compare. The same request often carries exclusions that must land, so a map that is invalid, dated in the future or older than the one held is ignored and logged and the rest is applied: this field never answers 400 or 409. Writing it alone clears neither tiers nor exclusion evidence; `null` clears it.
- **A loaner may be opened for four minutes at a time** (`loanerExceptions.ts`, capability `loaner-exceptions-v1`): `routingLoanerExceptions: {version: 1, observedAt, validUntil, profiles: {<profile>: {sevenDay, fiveHour?}}}`, for a loaner with an unused full reset, whose use beyond its normal limit costs its owner nothing. The supervisor leaves the account in `routingManagedExcludedProfiles` and repeats the map for as long as the exception should hold, which can be days; when it stops, the account closes by itself. It fails closed: `validUntil` is at most `LOANER_EXCEPTION_MAX_MS` (four minutes: the longest gap between two decisions seen in a day was 192 s) after `observedAt`, the time of the decision; the map is in memory only; both shares are at most 0.9; and the account opens only while this instance's own weekly reading, at most ten minutes old and with its reset ahead, is below `sevenDay`. With `fiveHour` the five-hour reading has to show room too, or that window has ended. The exception replaces the supervisor's rule on when a loaner may use its five hours, which reaches Meridian only as the exclusion. Evidence naming anything but `loaner-gate`, `unmeasured-loaner` or `unmeasured-loaner-cap` keeps the account closed; missing evidence does not, because the supervisor sends evidence only from current readings and lists only accounts that nothing but its loaner limits closes. The user's exclusions, holds, reserves, benches, Extra Usage, `cvp` work, loaner tiers, the active pointer and activation do not see it. Ordinary and `restricted` work, route availability and `/health` do. Placement offers it where `profileOrder` has it, because only the supervisor knows what is lost for good and has to go first, and treats it as `useUpFirst`; running sessions are not moved onto it. The supervisor judges by this instance's `cybersecPreservationDefault`: where that is off, a request that turns preservation on does not reach an opened CVP holder. A map that is invalid, over, valid for too long, older than one seen or from another origin is ignored and logged and never fails the write. `null` or an empty map ends it.
- **`GET /profiles/sessions`** (as `/profiles/list`) shows per account its residents, used, committed and free units per window, and the last 24 hours: `movedUnits` is history written again because a session changed account with a warm cache, `coldUnits` after its cache had expired. Every placement that is not simply "stays" is one `PLACEMENT` log line with its reason. A Claude card on `/profiles` shows the same in two rows, *Sessions* and *Reread, 24 h* (`telemetry/profileSessions.ts`), and Settings, Routing has the switch. The line also says when account limits were missing or older than 15 minutes. Because activating a profile leaves running sessions where they are, the pages say so at the button and `POST /profiles/active` answers `runningSessionsStay: true`.
- **Two strategies, chosen per provider** (`routingStrategy.ts`, `routingStrategy: {claude?, chatgpt?}` on `GET` / `PUT /settings/api/routing`, capability `routing-strategy-v1`; owner decision 2026-12-26). `balanced` gives every session a home account (above). `round-robin` puts all work on one account until that closes or the pointer moves, then moves every session: `active+priority` with placement off (below). `automatic`, the default, compares what moving every session with a warm cache once would cost with the first window to run out of the smallest account that ordinary work may use at all: its five hours or, without them, its week. An account that is closed for now counts as well, because it leads the order once it renews: compared with large open accounts alone, a pool looks cheap to move for hours, and then every session follows the small one. Accounts the user excludes, held ones and those kept for cybersec work do not count. It compares with the size of that window up to its limits, not with what is left, which shrinks towards every renewal and would flip the choice each time. Above 5% the accounts are balanced at once; below 2.5% for a whole hour they come together again, so a quiet spell changes nothing. It is judged at most once a minute, starts as `balanced`, and stays as it is while there are no figures.
  - The ledger keeps count under either, so a change to `balanced` moves nobody: every session stays where it was last served.
  - `sessionPlacement` is the older switch for the same choice: `false` reads as `round-robin`, `true` as `balanced`, and writing either setting clears the other. `MERIDIAN_SESSION_PLACEMENT` wins over both. `GET` answers `sessionPlacement` with whether sessions have homes now, whoever decided it.
  - **ChatGPT sessions are placed by room** (`chatgpt/outlook.ts`, capability `chatgpt-placement-v1`; coordinator decision 2026-12-31, replacing round-robin of 2026-12-27). `automatic`, the default, means this; `round-robin` brings back one active seat for all; `balanced` is still refused and one saved by an earlier version reads as `automatic`. Only under `active+priority`.
    - A session stays on its seat while its cache is warm (30 minutes after its last turn or beat) and the seat is open. New sessions, and those whose cache has expired, whose history was just compacted or whose seat has closed go to the seat that can give most an hour until its windows renew, as long as the session fits there. The saved order does not count: it is made for one account after another, and by it the first seat is emptied before the second is touched.
    - Why spreading is cheap: OpenAI keeps most of a session's cache when it changes seat. Over 13 days and 207,000 requests about 83% of the history was still cached after a change, and all changes together cost 1.3% of the use; on 2026-12-31 it was 97.5% of the history of 37 warm sessions, but only 29% on the same seat after a break of over 30 minutes.
    - Why at all: on 2026-12-31 one seat carried 87% of ten hours' work and lost half its week while three empty ones waited.
    - Room is counted in the units of the `outlook` below, by the measured size of a week (20x is 1.9 times 5x, not four times), never by the plan's nominal multiplier. A seat with a usage reserve counts only up to it, one in `routingAccountLimits` only up to its limits. Those are borrowed: they come after all others, except under `useUpFirst`, which goes first.
    - A seat a person made active (`chatGptActiveSeatPicked`) is offered sessions first until it refuses for its quota or the pointer moves; `automatic: true` is no pick. A pointer nobody picked says nothing. A live force takes every session. Loaner tiers keep their own order, pins their seat. A request without a session stays with its `prompt_cache_key`.
    - A seat without a reading from the last 15 minutes comes after those with one, and has the seats read again.
  - The answer of `GET` and `strategies` in `GET /profiles/sessions` say what is in use, since when, why (`set`, `above`, `below`, `between`, `unknown`, `by_room` for ChatGPT), the figures behind it, and the same in a sentence (`text`), which the profiles and settings pages show.
- **`outlook` on `GET /profiles/sessions` says how long an account pool can go on** (capability `session-outlook-v1`), for a client that may send work to another provider: `{version: 1, claude, chatgpt}`, each `{hoursLeft, atLeast, unknownBecause?, unmeasured, asOf, validUntil}`. It counts the accounts open to ordinary work, up to their reserves and limits, windows that renew meanwhile included, Extra Usage and credits not. The rate is the higher of the averages of the last two hours and of the last day, plus what recent readings show from elsewhere: where work has just moved away, the quiet hours after it would promise room that its return uses up at once. Counting stops at 24 hours (`atLeast: true`), also where nothing is used. `0` means no open account has room, `null` unknown (`no_reading`, `not_measured_yet`), never a guess; `unmeasured` names open accounts without a reading from the last 15 minutes, which count as empty. For ChatGPT (`chatgpt/outlook.ts`) the same ledger counts, in units of one uncached GPT-6.2 Sol token at the credit rates. One percent of a seat's week holds 0.23M of them on a 1x plan, 2.5M on 5x and 4.8M on 20x (16 whole weeks, 2026-12-27), refined from own traffic within a factor of two. Free, spent, benched and excluded seats and those at their reserve do not count as open, and credits and banked resets are not counted. It answers `not_measured_yet` until the seats have been watched for an hour, because work from elsewhere shows only between two readings, and where no ChatGPT is served. Nothing polls for it: every answer states its seat's windows, and asking has the usage read for the next answer, pushed seats at most once in ten minutes. With `?session=<client session id>` the answer has only `outlook` and `session: {id, account, warmUntil, contextTokens}`; `warmUntil` runs from the last turn or keepalive beat, 30 minutes on ChatGPT (OpenAI's documented minimum), and is null for a session this instance has not served. A session that changed provider is answered for where its later turn went. The ledger therefore keeps count while placement is off, and in every routing mode.
- **`active+priority` with placement off** puts the manually active profile first and the priority
  order behind it, and the active profile **outranks** an existing session
  assignment: here the head moves only because a human or supervisor moved it,
  and moving running conversations is what they moved it for. Affinity still
  applies below the active profile, so an outage costs one cold cache rather
  than one per turn.
- **Keyless affinity.** The priority assignment key is the root session id, else
  `fp:<fingerprint>`, else none. It is only an *account* key, never a session
  key, so a collision merely shares an account. Subagents use their root
  session and stay on the parent's account, except under session placement (above), where the key is the request's own. Assignments are an LRU (cap 5000);
  keyed routes are additionally durable in SQLite bookkeeping.
- **A restart keeps a running conversation on its account.** The LRU lives in
  process memory, so after a restart an unattested session (Pi, Oh My Pi,
  OpenCode without its plugin) has no assignment. The account holding the most
  recently used mapping (`<profile>:<session>`) of the conversation's root or
  of the request's own key stands in for it; otherwise the conversation would
  start on the head of the order and replay its whole history there, though
  its prompt cache is warm on the old account. The root counts because a
  subagent keyed apart has no mapping on its first request, and its dispatch
  would assign the head of the order to the whole conversation. The stand-in
  only retains, like the lost assignment: a benched or removed account still
  falls through to the order, and it never grants promotion authority. A store
  read error answers 503, like the durable route lookups beside it, rather
  than guessing an account.
- **Keyless forks share the parent's account on purpose.** This deliberately
  diverges from the session-resume guard, which forces keyless `fork-` /
  `subagent-` requests to replay fresh: a *session* collision would
  cross-contaminate history, while an *assignment* collision only pins two
  conversations to one account and keeps its prompt cache warm. Do not "fix"
  the two into consistency.
- **The weekly reserve is approximate and never fetches.** A profile with a
  `weeklyReserve` percentage (`MERIDIAN_WEEKLY_RESERVE` wins over the setting)
  leaves the pool-routing candidate list once the newest observed `seven_day`
  utilization, from SDK rate-limit events or the cached OAuth snapshot, reaches
  100% minus the reserve. It adds no usage requests, because the usage endpoint
  rate-limits. A reading past its reset is ignored, so the hold lifts at the
  reset without new data; a reading with no reset counts for one hour, because
  a held profile gets no traffic that could refresh it. A profile with no
  reading is never held, and a newer reading without a utilization figure does
  not lift a hold, since it says nothing about the level. Unlike exhaustion, a
  held profile is not a last resort: when every pool member is held the request
  gets 429 with the earliest reset as a capped `Retry-After`. Retain-only work
  (no promotion authority) keeps its route even while held, because the
  alternative is failing it. Cache-keepalive beats skip held profiles. Pins and
  the `active` / `sticky` modes ignore the reserve. Invalid values and reserves
  naming no profile are logged once and ignored.
- **Extra Usage is a last resort under pool routing** (`claudeExtraUsage` /
  `MERIDIAN_CLAUDE_EXTRA_USAGE`, default `reserve`). An account whose next
  turn would be paid with Extra Usage moves behind every account with plan
  allowance and is no home for an existing assignment, so a conversation on
  it moves on its next turn; when no account with plan allowance can take
  work, the pool keeps its order. The evidence is already observed, never
  fetched (the usage endpoint rate-limits): the newest of the SDK's
  `isUsingOverage` from an account-wide bucket (`five_hour`, `seven_day`,
  `default`, `overage`; a per-model bucket such as `seven_day_opus` says
  nothing about other models, as in #1524) and a cached OAuth snapshot whose
  `five_hour` or `seven_day` window is at 100%. `extraUsage.isEnabled` is not
  consulted: Team seats can report it off while organisation overage serves
  them (#1347). A reading past its reset, or one with no reset older than an
  hour, says nothing. `never` drops such accounts and answers 429 with the
  earliest plan reset as `Retry-After` when none is left; it is not a spend
  cap, because evidence arrives only after a paid turn and retain-only work
  still runs on the account. `immediately` changes nothing. Retain-only
  work keeps its route, as with the weekly reserve. Cache-keepalive beats
  skip such accounts under every mode. The three words match the ChatGPT
  Codex credits policy.
- **Every refusal names the Meridian that decided it.** A fleet runs several
  Meridians (one per machine, a dev beside the main one, legs that forward to
  another machine's), and a client that parks on a refusal shows only its
  message; on 2026-12-19 a pause on m4max named no instance, and the refusal
  came from m4max's dev whose logins had run out. So `no_routable_account`
  (Claude and ChatGPT), `profile_excluded`, `profile_held`,
  `no_eligible_profiles`, `profile_no_cvp`, `profile_has_cvp` and the
  ChatGPT backend's own no-seat refusals carry `error.decided_by {machine, instance, port}` and say
  `(decided by Meridian <instance> on <machine>, port <port>)` at the end of
  the message (before the incident token where there is one). `machine` is
  `MERIDIAN_MACHINE`, else the OS hostname; `instance` is `MERIDIAN_INSTANCE`,
  else null and left out of the words; `port` is the configured port, null
  when unbound. The OpenAI translations keep only `type`, `message` and
  `recovery`, so there the words carry it.
- **A pool no Claude account can serve answers `no_routable_account`.** Under
  pool routing, when every candidate refused before exposure with at least one
  quota or dead-login refusal among them (including a configured pool of one), or when nothing is sent because every candidate is
  held (usage reserve, weekly reserve, Extra Usage `never`), the client gets
  `rate_limit_error` with `code: "no_routable_account"`, a message starting
  `No routable Claude account: ` and ending
  `(decided by Meridian <instance> on <machine>, port <port>) (incident <id>)`,
  `reset_at` (the soonest profile reset, ISO, or null), `incident_id`,
  `request_id`, `profiles[{id, reason, resets_at}]` and `decided_by`: 429 with
  `Retry-After` before the stream, the same `error` object in the SSE error
  frame after it. The incident is the message's last token because client SDKs
  keep only `type` and `message` of a stream error. `reason` is `excluded`, `held`,
  `no_cvp`, `no_restricted`, `reserve_held`, `weekly_held`, `spent`,
  `model_benched` or `extra_usage_off`, first match in that order. For a priority candidate whose login is dead (*Every refusal says how it ends*), `logged_out` describes local access and `awaiting_push` describes pushed access. A local rejection lasts at most one minute and does not apply to a different observed bearer. It neither benches quota nor speaks for account twins. No retry or park occurs after exposure, or on pinned or retain-only work for this auth failure. This SDK-originated refusal never carries a `before_inference` attestation.
  `awaiting_push` names a profile with an expired or refused push and no permitted native fallback (see *Injected serving access*). Its `resets_at` is one minute out (the push cadence): the client parks for the next push instead of failing the turn. A
  profile with none of them (outside a retained route's single candidate) is
  left out. Unpinned `active`/`sticky` work every eligible profile of which is
  reserve-held gets the same error, and so does unpinned work in any mode
  whose pool is empty while at least one profile is out only because the
  supervisor's `routingManagedExcludedProfiles` names it: the supervisor
  allows no account, which is a capacity wait. `excluded` and `held` entries
  carry the profile's known usage reset (a refused window it is spent on,
  from SDK events or the cached usage snapshot) or null. A pool the user's
  own `routingExcludedProfiles` (with held profiles) empties alone stays 503
  `no_eligible_profiles`, a configuration error. `GET /settings/api/routing`
  lists `managed-exclusion-no-routable` in `capabilities` so a supervisor can
  tell this build from one that answers 503. An account's own refusal in
  `active`/`sticky`, a retained route's own hold, and pins keep their own
  errors. A pool only
  billing refusals ran out keeps the last-tried account's error and status:
  waiting will not reopen it, so it is not a rate limit.
- **Every refusal says how it ends.** A client could not tell a refusal that passes from one that never will, so sessions ended on "no account had room" and on an expired login that the next request would have walked around (717 failures without an account and 73 with a dead login in 30 days of November and December 2026). Every refusal Meridian decides or classifies carries `error.recovery {kind, retry_at, reason}`, Claude and ChatGPT, in the JSON body and in the stream's error event (`refusal.ts`; `refusal-recovery-v1` in the `capabilities` of `GET /settings/api/routing`). Clients act on `kind`; `reason` is for display and logs, and each reason has exactly one kind:
  - `retry`: the same request may be sent again, at `retry_at` or now. An account that failed after output or a tool call is ruled out for a while, so the next request goes to another one (`account_ruled_out`); a session that stays for its account's renewal (`renewal_near`); a provider fault (`upstream_error`, `upstream_timeout`); Meridian's own passing load, a lost race for the conversation's record, a restart or a Claude Code process that ended (`meridian_busy`, `session_conflict`, `restarting`, `claude_code_exited`); an account under a strict usage reserve whose usage could not be read (`usage_unread`); `cancelled`; and `unclassified`.
  - `wait`: nothing to do until an account is free (`no_capacity`, `account_spent`, `account_held`, `account_unavailable`, `awaiting_push`, `loaner_tier`). Whether one is free is answered by `GET /profiles/route-availability` for the same route.
  - `person`: it ends when somebody signs in or changes a setting (`signed_out`, `no_account`, `account_excluded`, `access_refused`, `billing`, `unknown_profile`, `client_unauthorized`, `claude_code_outdated`). A push from another machine can end it as well, so the same availability question turns positive then.
  - `request`: the request itself cannot succeed; do not repeat it unchanged (`invalid_request`, `stale_history`, `prompt_too_long`, `safeguard_refusal`, `model_unavailable`, `model_withheld`, `over_budget`, `repeated_stall`, `needs_new_message`, `tool_already_ran`, `origin_not_allowed`).
- **`retry_at` is evidence, never a default.** It is a reset the provider named or reported, a usage reading's, or the provider's own `Retry-After`; otherwise null, and always null for `person` and `request`. `reset_at`, `retry_after` and `Retry-After` keep their meaning and may still be Meridian's own default waits.
- **A pool is `person` only when every account in it needs somebody.** One account that frees by itself makes it a `wait`. The supervisor's exclusions count as freeing by themselves, the user's own and holds do not. Work bound to one account - a pin, a retained route, the modes without a pool - gets that account's own ending and never another account.
- **`awaiting_push` needs somebody who pushes.** A pusher sends its set at least every half hour (`api-contract.md`), so pushed access that has run out or was refused is a `wait` while the last push is under 40 minutes old, or while the process that owns the login beside it can still renew it. Otherwise it is `signed_out`.
- **`retry` promises that repeating loses and doubles nothing.** A failed turn publishes no session mapping, and a continued one wrote only to its own fork, so the same request resumes from the same step or is replayed whole. Where Claude Code runs the tools itself (passthrough off) and one was handed to it, repeating would run it again: such a refusal is `tool_already_ran` whatever the cause. A signed turn whose attempt stays on record is `needs_new_message`.
- **What nothing names is `retry` and is logged.** Every `unclassified` refusal writes `unclassified refusal: <text>` to the diagnostic log and stderr with credentials and addresses removed, so that the wording can be given a reason. A failure that only mentions a login, credentials or a 401 is one of them: it keeps its 401 `authentication_error`, but only a recognised authentication refusal (next item) asks for a person.
- **A dead login is judged by Claude Code's own sentence.** Its endings for an expired, revoked, time-limited or missing login, an API 401 or 403 whose message says the token expired, was revoked or is invalid, and a 401 that gives no reason mean the login is dead (`claudeSdkOAuthRefusal.ts`, worded as in claude-code 2.1.354). They fail over like a quota refusal: before anything was shown, unpinned pool work moves to another account, and the rejected credential is passed over for one minute. A 401 or 403 that names something else - a missing scope, a disabled organization, the wrong client, an API key - is not a dead login: a request bound to the account gets `access_refused`, and only a disabled organization still fails over, as the billing refusal it always was. A sentence quoted inside other text does not count. Renewing the same login goes first where Meridian can do it.
- **A pin passes the supervisor's exclusions, never the user's.** Work pinned
  with `x-meridian-profile` to a profile that only
  `routingManagedExcludedProfiles` names is served on that profile, Claude
  and ChatGPT alike: the managed list is a supervisor's policy for work
  nobody assigned, and a pin is the user choosing the account. The user's own
  `routingExcludedProfiles` still answers 409 `profile_excluded` for a pin,
  whether or not the managed list names it too. Unpinned work, the active
  pointer (`POST /profiles/active`) and warms keep treating both lists alike.
  `GET /settings/api/routing` lists `pin-bypasses-managed-exclusion` in
  `capabilities`.
- **Forcing a forbidden profile.** A supervisor may write
  `routingManagedReasons` (`{profileId: text}`, whole map, at most 300
  characters each) beside its lists; it is shown, verbatim, when someone tries
  to activate that profile. Every refusal of `POST /profiles/active` carries
  `refusal {kind, profile, by, reason, forceable, forceAllowed, forceNote,
  forced?, releaseAndForce?}` beside its existing fields; `kind` is `managed_excluded`,
  `excluded`, `held`, `usage_reserve`, `needs_login`, `following` or
  `forced_elsewhere`. With `allowForcingForbiddenProfile` on (a boolean set
  through `PUT /settings/api/routing`, same-origin only, off by default),
  `{profile, force: true}` activates a profile kept out only by the
  supervisor (managed exclusion, hold or usage reserve) and saves the force,
  five hours out: `forcedActiveProfile {profile, forcedAt, until}` for a
  Claude profile, `forcedActiveChatGptProfile {profile, seat, forcedAt,
  until}` for a ChatGPT seat. A ChatGPT seat is forced on exactly the Claude
  terms below; its force is saved apart because its active pointer
  (`chatGptActiveSeat`) is, so a seat force and a Claude force hold together
  and neither releases the other. The user's own `routingExcludedProfiles`, a
  missing login and follow mode are never forced; a force while the setting is
  off answers 409 `force_disabled`. While a force holds, its profile keeps its
  pool's active pointer past those lists, and `unrestricted` tier work tries it
  first (*Exact loaner tiers*). Ordinary unpinned work meets the supervisor's
  managed exclusions, holds and reserves exactly as written, the forced profile
  included: when they leave no account it gets `no_routable_account`, with the
  usual route-refusal attestation, because the supervisor's verdict is what a
  client waits on and a force is not a way around it (2026-12-24: a session
  paused on a spent fleet ran on after its user forced a held-back account).
  A force ends the moment its account has no allowance left for anyone: a
  five-hour or weekly window at its limit or refused with its reset ahead for a
  Claude profile, a spent plan for a seat. That is read at every recorded
  Claude refusal and every 15 seconds, and puts the ordinary rules back like
  `until`. An account that is already drained when it is forced is saved with
  `drained: true` and holds 15 minutes from `forcedAt`; if it has allowance
  again before then, `until` becomes the ordinary five hours.
  A switch away from a live force without `releaseForce: true` answers 409 `profile_forced` (`refusal.kind: "forced_elsewhere"`, with `forceable` and `forceAllowed` both false). If the target is also blocked only by a supervisor exclusion, hold or usage reserve and forcing is enabled, the same refusal names both reasons, includes the source force in `refusal.forced`, and adds `releaseAndForce: true`, even on a `force: true` request. Confirming that combined action sends `releaseForce: true` and `force: true` together in a same-origin request.
  Release consent can also carry `releaseForceFor: {profile, forcedAt}` from the displayed force. A supplied value must contain a non-empty profile string and a finite timestamp number or the Claude switch returns 400. With `releaseForce: true`, the pair must match the live force on another profile both before and after the auth check; a mismatch returns a fresh 409 `profile_forced` describing that force. If no force stands in the way, activation continues under the ordinary rules. Omitting `releaseForceFor` retains the plain boolean behavior. The route changes the pointer and releases or replaces the old force only after the login and current policy checks pass; a refused switch leaves both unchanged.
  Before startup reconciliation, a CLI restart with `MERIDIAN_PROFILES` clears an unexpired saved force if forcing is off or the saved `activeProfile` differs from the force's profile. Selecting that profile as an ordinary fallback cannot then revive the force. For a matching force with forcing enabled, the CLI restores the local active pointer in memory only if the profile's exact ID is configured. An existing local active pointer, follow mode or a personal exclusion prevents restoration. A matching force is neither rewritten nor renewed. Disk discovery and programmatic startup are unchanged.
  The force also ends at `until`, on `POST /profiles/forced/release`
  (optional `{profile}`, a Claude profile or a seat by id or seat id, names
  the force to end; without it every force ends; the answer carries `released`,
  the first profile released or null, and `releasedProfiles`), and when the
  setting is turned off; each puts the ordinary rules back at once, so the
  pointer moves off a profile the supervisor still keeps out, to the first
  eligible one in the priority order. `GET
  /settings/api/routing` reports `allowForcingForbiddenProfile`,
  `routingManagedReasons`, `forcedActiveProfile` and
  `forcedActiveChatGptProfile` (each null unless live) and lists
  `forced-active-profile`, `forced-active-chatgpt-profile` and
  `managed-exclusion-reasons` in `capabilities`; `/profiles/list` adds
  `forcedActiveProfile`, `forcedActiveChatGptProfile` and per entry
  `forced {forcedAt, until}` or null.
- **Refreshing a profile's usage on request.** `POST /profiles/:id/usage/refresh`
  (API key, same-origin browser writes) reads the profile's usage now: a
  Claude profile through the OAuth usage cache with `force` (the 429 cooldown
  still applies, a followed instance's copy is skipped), every ChatGPT seat
  through one forced usage call. The fresh snapshot replaces the shared cache,
  so `/v1/usage/quota/all`, reserves and dispatch see it at once, and the
  windows it shows below their limit clear the refusals remembered for them as
  a redeemed free reset does (rate-limit buckets, the spent mark). A quota
  bench ends by the rule for any fresh reading (*A fresh usage reading may end
  a quota bench before its reset*); while one stays, so do its refusals. One read per profile, and one for all seats, per 30 seconds; another
  answers 429 `refresh_too_soon` with `Retry-After`. 200 answers
  `{profile, refreshed, note, usage}`, `usage` in the `/v1/usage/quota/all`
  entry shape; 404 `profile_not_found`, 400 `not_oauth` for an API-key
  profile. `GET /settings/api/routing` lists `usage-refresh` in
  `capabilities`. A note never says "the last reading stays" for a profile
  Meridian holds no reading of: there is none to stay.
- **Refreshing a profile.** `POST /profiles/:id/refresh` (API key, same-origin
  browser writes) re-reads everything Meridian can about one profile, for a
  reset, top-up or re-login made outside it, and answers
  `{profile, parts: {login, usage, models?, cvp?}}`, each part
  `{state, note, retryAfterMs?}` with `state` one of `fresh`, `rate_limited`
  (the provider's limit or the part's own budget), `failed`, `skipped` (the
  login it needs is gone) or `unavailable` (nothing Meridian can read for it).
  One endpoint, so the card has one control and one outcome; each part keeps
  its own 30-second slot, so a part refused as too soon does not hold the
  others back, and the usage slot is the one `usage/refresh` uses.
  The login part runs first: `claude auth status` again for that profile only,
  waited for rather than served from its cache (`recheckClaudeAuthStatus`);
  the stored credential read as `/profiles/list` reads it; and, signed in,
  the account read again (`refreshOrganizationNow`). A login that now holds
  another account drops the previous one's usage, health, model list and CVP
  map (`clearSignedInProfileFacts`) before the other parts run. With no usable
  login, usage and models are `skipped`. The models part re-lists the
  account's `/v1/models` past its ten-minute cache; a failed forced read keeps
  the list read before and says how old it is. The cvp part is always
  `unavailable` (see "CVP access is learned, never fetched") and names the age
  of the last claude.ai reading, which the next one replaces. A ChatGPT seat
  answers `login` and `usage` from one forced usage call, which is also what
  says whether its token is accepted. An API-key profile answers `login` and
  `usage` `unavailable` and re-lists its models. 404 `profile_not_found`;
  `capabilities` lists `profile-refresh`.
- **A pinned model list is that account's own.** `GET /v1/models` with
  `x-meridian-profile` naming a Claude profile answers the Claude models
  Anthropic's `GET /v1/models?limit=1000` lists for that profile's own
  credential (OAuth with `anthropic-beta: oauth-2025-04-20`, or its API key),
  read through the same store, expiry renewal and one 401 refresh as every
  other account call. Accounts differ: Team accounts list Claude Mythos and
  personal Max accounts do not. Each entry keeps the static shape (`id`,
  `object`, `created`, `owned_by: "anthropic"`, `display_name`,
  `context_window` from `max_input_tokens`, capped at 200k under
  `CLAUDE_CODE_DISABLE_1M_CONTEXT`) plus `max_output_tokens` from
  `max_tokens`; a model the static list names keeps its static
  capabilities, any other has Anthropic's. What the account's list leaves out
  comes from the static entry of the model, or of its nearest relative there
  (`claudeModelId.ts`). The list is cached per profile for 10 minutes, a failed read
  for 1 minute, and dropped when the profile's credential is cleared. A read
  that fails answers the static list. `x-meridian-models-source` reads
  `account` or `static`. An unknown pin answers 400 `unknown_profile`;
  exclusions do not hide the list, since a pin may be served on a managed
  exclusion. Without the header, or with one naming a ChatGPT seat, the
  answer is unchanged. The credential is never logged or returned.
  `GET /settings/api/routing` lists `profile-model-list` in `capabilities`.
- **A model Meridian has no entry for is offered, and a person may withhold it.** Meridian has an entry for a Claude model when `CLAUDE_MODELS` (`claudeModels.ts`) names it, which includes every model it lists, prices or pins a tier to. Ids are compared as models, not as text (`claudeModelId.ts`): case, a provider or region prefix, a dot in the version, `[1m]`, a snapshot date, a Bedrock `-v1:0`, `-latest` and an effort or speed suffix name the same model, so none of them makes a new one. Everything else that names a Claude model is new, is kept once in `unknown-models.json` beside settings, and works like any other model until somebody decides.
  - **Evidence, not names.** A model gets on the list when an account's own catalog names it or when Anthropic names it on an answer. A request's `model` alone never does: it may be a typo, and Claude Code's own error rows carry `<synthetic>`. An entry disappears once a Meridian update knows the model.
  - **A listed model is never answered by another one.** A new release of a known family runs on that family's tier under its own id. One of a new family (`claude-novel-1`) has no tier in the SDK, so it rides the sonnet tier with that tier pinned to its id, as Mythos rides Fable's: Claude Code sends the id as it is, and Anthropic answers as that model or refuses it. Before, Sonnet answered in its name. A `claude-*` name that no account lists and that never answered, and every name that is not `claude-*`, still falls to the sonnet pin.
  - **`GET /settings/api/unknown-models`** answers `{sdkVersion, models: [{id, knownToSdk, firstSeenAt, decision, decidedAt?}]}`, times in epoch ms. `sdkVersion` is the version of the Claude Code executable that turns run on (system, bundled or custom), because that is what was asked; the npm package's version says nothing about it. It is `"unknown"` when it cannot be read within two seconds. `knownToSdk` is true, false, or null while this version has not been asked or could not answer.
  - **`PUT /settings/api/unknown-models/<id>`** takes `{decision: "use" | "withhold"}` and answers the entry; 404 for a model not on the list, 400 for another decision or for withholding a model Claude Code knows, 500 when it could not be saved.
  - **Withheld** means missing from every `GET /v1/models` answer, no positive `GET /profiles/route-availability`, and HTTP 400 `invalid_request_error`, code `model_withheld`, recovery kind `request`, before an account is chosen, on every route and for every spelling. It ends by itself, and the decision with it, once the executable knows the model. `GET /settings/api/routing` lists `unknown-models-v1` in `capabilities`.
- **Claude Code is asked about one model by name, and its display text is the answer.** The SDK has no question for this. `Query.supportedModels()` lists aliases and the newest model of each tier only, so a model missing there may well be known. With the model chosen in the question's options the list has a row for it (measured 2026-12-26 on SDK 0.2.141; full rows in `src/__tests__/fixtures/sdk-model-answers.json`):

  | Asked about | Claude Code 2.1.354 says | 2.1.141 says | Read as |
  |---|---|---|---|
  | `claude-opus-5-5` | "Opus 5.5" | | known |
  | `claude-mythos-5-2` | "Mythos 5.2" | | known |
  | `claude-fable-5-1` | "Fable 5.1", "Fable 5.1 · For your toughest challenges" | | known |
  | `claude-opus-5-6` | no row of its own; `opus` has `resolvedModel` `claude-opus-5-6` | "claude-opus-5-6", "Custom model" | known by 2.1.354 |
  | `claude-opus-5-7`, `claude-haiku-5-6`, `claude-mythos-5-3` (invented) | the id itself, "Custom model" | | not known |
  | `claude-fable-5-3`, `claude-fable-6` (invented) | "Fable", "Fable 5.2 · For your toughest challenges" | | not known |

  A model is therefore known when an alias resolves to it or its own row names its family beside its own version; "has a proper name" would have called every future Fable known. Anthropic may reword this text, so an answer counts only while two controls hold: an alias row of the same answer still names the model in its `resolvedModel`, and an invented model of the same family (`claude-fable-99-9`) still reads as not known. Otherwise the answer is null, never false. 2.1.141 sends no `resolvedModel`, so it always answers null; 2.1.332 sends it and reads `claude-opus-5-7` as not known. Searching the executable for the id was rejected: ids run together there without separators, and a wrapper script holds none.
- **Asking costs a process, so it is rare and never in a request's way.** One question is one Claude Code process (0.2-0.9 s warm, 2.4 s at worst), run in the background, one at a time, outside the SDK slots, with an empty `CLAUDE_CONFIG_DIR`, a made-up key and an API address where nothing listens: it needs no login, no network and no inference, and the answer about a named model was the same for an API key and an OAuth token. Its environment is an allowlist, it is stopped after 90 s, and nothing goes on before the process has exited and its directory is removed. A model is asked about once per executable version: a yes stands, a no and a null are asked again when the version changes, which is noticed from the file (at start, on `GET`, and at most every ten minutes while such a model is in use). A question without an answer is repeated after 1, 4, 16... minutes, up to six hours apart, per model.
- **CVP access is learned, never fetched.** Anthropic tells which models an
  account holds Cyber Verification Program access on only in claude.ai's
  model selector (`GET /api/organizations/{org}/model_selector/{surface}` and
  `/api/bootstrap/{org}/app_start`, `models[].badge.message` "CVP: Defense
  Access", sent only with `anthropic-client-platform: web_claude_ai` or
  `desktop_app`). The same paths on `api.anthropic.com` with an OAuth
  credential answer the same lists without badges, and the program endpoints
  refuse OAuth tokens (verified 2026-11-18), so Meridian keeps a per-profile,
  per-model map (`cvp-access.json` beside settings, replaced atomically) fed
  by two sources. `POST /profiles/:id/cvp-access` takes one surface's
  `models[]` from something holding that account's claude.ai session: a
  badged model is `active` with the badge's tier (Defense `c`, Red Team `b`,
  Specialized `a`), an unbadged one `inactive`, and it replaces that
  profile's previous reading. A refusal's `stop_details.cyber_verification`
  (`{type: "active", tier}` or `{type: "inactive", reason}`, subagent rows
  included) is recorded for the model the refusal names, or for the
  requested model when the row names none or one that is not a Claude model
  id: Claude Code's synthetic messages carry `<synthetic>`, which no request
  names. Entries already stored under such an id are ignored on read and
  pruned on the profile's next write. A claude.ai reading under 24 hours old
  decides; past that the newer of the two does. Model ids are compared
  lowercase without `[1m]` or a `-YYYYMMDD` snapshot date, and never by
  family: Mythos holds access where Fable, its tier, does not. A Meridian
  sign-in forgets the profile's map, since it may be another account; a token
  refresh does not. `/profiles/list` lists each profile's map as `cvpAccess`.
- **A profile without a reading takes its organization's.** CVP access is
  granted to an organization, and the claude.ai reading reaches Meridian only
  for the accounts of whoever runs the reader, so a profile with neither a
  claude.ai nor an observed reading for a model takes the effective reading
  that the other profiles of the same organization (equal `organizationUuid`
  in `organizations.json`, never the name) hold there from their own
  readings, never from an inferred one. When those siblings disagree on
  `active` and `inactive` nothing is inferred; a profile whose organization
  is unknown infers nothing. The freshest sibling reading supplies tier,
  reason and time, with `source: "organization"` and `inferredFrom` naming
  that sibling. The map is a routing hint, not a grant: Anthropic checks
  access on every request, so the first cyber refusal on an inferred holder
  records the profile's own observed reading, which decides from then on.
  Inference is computed on read and never stored. It applies everywhere the
  map is read: `cvpAccess` on `/profiles/list`, `cyber_verification` on
  `/v1/models`, `cvpHolders`, cvp routing and the pin check.
- **`x-meridian-require: cvp` routes unpinned work to CVP access, in its own
  order.** Two switchers run side by side: the general one owns
  `activeProfile`, `profileOrder` and `routingManagedExcludedProfiles`, a
  cybersec one owns `cvpActiveProfile`, `cvpProfileOrder` and
  `cvpManagedExcludedProfiles`. cvp work walks `cvpProfileOrder` (empty or
  unset: the pool order), skips the user's `routingExcludedProfiles`, the held
  profiles and `cvpManagedExcludedProfiles` but not
  `routingManagedExcludedProfiles` (an account rested from general work may
  still take cvp work), and is cut to profiles whose map shows `active` access
  on the requested model before any other rule runs. `cvpActiveProfile` heads
  it when it qualifies, else the first that does; the general active profile
  never heads cvp work. Reserve, weekly, bench and Extra Usage skips apply and
  failover stays in that set; a retained route that does not qualify is
  refused. Under `active` and `sticky` a resolved profile without access (or
  outside that set) is replaced by `cvpActiveProfile`, else the first in the
  cvp order, that qualifies and is not reserve-held; sticky keeps its hashed
  profile while it qualifies. Unflagged work reads none of the three cvp
  settings. A profile out by an exclusion reports reason `excluded`. With none, the request is refused unsent with
  `no_routable_account` and reason `no_cvp` (null `resets_at`: waiting will
  not grant access). Pins, warms and priority hops are exempt from that
  routing, but a pin carrying the header whose account's map shows the model
  `inactive` is refused unsent with `403 profile_no_cvp` (a profile with no
  reading for the model is sent, and its refusal teaches the map); an unknown
  requirement token is 400, so a newer client's requirement is never routed
  as if met. `GET /v1/models` with the header lists only models with access:
  a pinned account's own, or unpinned every reachable account's, each with
  `cvp_profiles` in that order; every pinned entry the map knows carries
  `cyber_verification`. `GET /settings/api/routing` lists `cvp-routing` and
  `cvp-order` in `capabilities` and reports `cvpProfileOrder` (as saved, `[]`
  when unset), `cvpEffectiveProfileOrder` (what cvp work walks),
  `cvpActiveProfile` (`null` when unset), `cvpManagedExcludedProfiles` and
  `cvpHolders` (per normalized model, the profiles whose map shows `active`
  access, in the effective order, exclusions not applied) with
  `cvpInferredHolders` (per model, those of them holding it by organization
  inference, each mapped to its `inferredFrom` sibling; capability
  `cvp-organization-inference`). `PUT` takes each
  independently, atomically with the rest of the body: the order and the
  pointer name Claude profiles only (400 otherwise; `null` clears the pointer,
  `[]` the order), the managed list any strings. A rename rewrites the order
  and pointer, a removal drops the profile from them. They are an instance's
  own and `meridian instance import` leaves them behind, as it does every
  Claude-profile setting. Telemetry rows record the known tokens a request
  named as `routingRequire` (absent without the header).
- **`x-meridian-require: restricted` keeps unpinned work off every CVP
  holder.** A CVP-holding account spends one weekly allowance on every model,
  so work that needs no exemption is kept off all of them and leaves that
  allowance to cvp work. A holder is a profile whose map, organization
  inference included, shows `active` access on any model, the same reading
  `cvpHolders` reports; the test is account-wide, not per model. `cvp` and
  `restricted` in one header answer 400 `invalid_request_error`, as an
  unknown token does. Unpinned restricted work is cut to the other profiles
  before any other rule runs, and within them the general switcher's routing
  applies unchanged: `activeProfile` (a pointer on a holder is passed for the
  first in `profileOrder`), `profileOrder`, `routingExcludedProfiles`,
  `routingManagedExcludedProfiles`, held profiles, reserve, weekly, bench and
  Extra Usage skips, retained routes, failover inside the set and route-refusal
  attestation over the set alone. It reads none of the three cvp settings.
  Holders are left out of every refusal's `profiles`, so their resets never
  name the wait. When every profile is a holder, the request is refused
  unsent with `no_routable_account` and reason `no_restricted` for every
  profile (null `resets_at`: waiting will not take access away); a retained
  route on a holder is refused the same way. With some outside but all spent
  or out, the refusal is the ordinary one with its reasons and resets. A pin
  carrying the header to a holder is refused unsent with `403
  profile_has_cvp`; a pin with no reading is sent. Warms and priority hops are
  exempt. `GET /v1/models` with the header lists unpinned only the models some
  reachable restricted profile (not excluded or held) serves, each with
  `restricted_profiles` in the general order; pinned, the account's own list,
  or an empty one for a holder. `GET /profiles/route-availability` with it
  judges a Claude return over the restricted profiles alone.
  `GET /settings/api/routing` lists `restricted-routing` in `capabilities`
  and reports `restrictedProfiles`: the profiles that are not holders, in the
  effective general order, exclusions not applied. Telemetry records the
  token in `routingRequire`.
- **`x-meridian-cybersec-preservation` decides per request whether plain work keeps off preserved holders.** A supervisor keeping CVP holders for cybersec work lists them in `routingManagedExcludedProfiles` with evidence value `cybersec-preserved`. Whether unpinned Claude work with no `x-meridian-require` meets those exclusions is the request's preservation: the header's `on` or `off` (case-insensitive), else `cybersecPreservationDefault`, a boolean on `GET/PUT /settings/api/routing` written atomically with the rest of the body (`null` clears it; unset is `true`, which is how every earlier build behaved). Any other header value answers 400 `invalid_request_error`. On, those exclusions apply as written. Off, the profiles the evidence names `cybersec-preserved` are not managed-excluded for that request, and every other rule still applies: the user's own list, holds, every other managed value, reserve, weekly, bench and Extra Usage skips. Which managed exclusions are preserved is read from the last evidence the supervisor wrote, whatever its age, because a policy describes the list as written and the evidence goes with any write of the lists that does not replace it; with no evidence (none written yet, or cleared by a write that did not replace it) nothing is bypassed. The last accepted evidence is kept in settings with the list it describes, so a restart routes as before it: on 2026-12-20 mini's dev restarted with its list and without its evidence, and its only holder left for `off` work counted as excluded, so every plain request got "every profile is excluded" until the supervisor wrote again. A pointer an `on` request keeps off is passed for the first eligible in `profileOrder`, as restricted work does. Refusal `profiles` and route-refusal attestation follow the request's set, so `off` work on a pool where only preserved holders are left is served there rather than attested. cvp and restricted work ignore the header, since cvp work never reads the general managed list and restricted work keeps off every holder; pins, warms and priority hops are exempt. The default also governs the pointer: while it is `false`, `POST /profiles/active` may activate a preserved holder, the reconcile after a routing write leaves the pointer on one and `/profiles/list` reports it active; while it is `true` they treat preserved holders as managed-excluded, as before. `GET /profiles/route-availability` judges a plain Claude return under the request's preservation and answers unavailable for an invalid value; `GET /v1/models` refuses an invalid value and otherwise answers as before, since the plain list never depends on exclusions. `GET /settings/api/routing` lists `cybersec-preservation-per-request` in `capabilities` and reports `cybersecPreservationDefault` (effective: `true` when unset) and `cybersecPreservedProfiles` (the profiles the last evidence names `cybersec-preserved`). Telemetry rows of unpinned Claude work with no requirement record `cybersecPreservation` (`on` or `off`) and `cybersecPreservationSource` (`header` or `default`); pinned, warm and `x-meridian-require` rows carry neither.
- **A cyber refusal is retried once on a CVP account.** A request sending `x-meridian-cyber-retry: cvp` opts in; any other value answers 400 `invalid_request_error`, and without the header nothing changes. With a pin, a warm or any `x-meridian-require` the header does nothing: the client already chose. Who may send it is the client's decision (Vibeterm's), not Meridian's. The request routes as usual. If its answer ends in a safeguard refusal whose category is `cyber`, read from the refusal row's `stop_details` (the CLI's ``Details: `[cyber]` `` line counts only when no message_delta named the stop, so a subagent's refusal never does), and nothing irreversible came first, the same request is asked once more as `x-meridian-require: cvp` work would be: the cvp order, pointer, managed list and every skip rule, without the refusing profile and the profiles signed in to its account. Irreversible is text, a tool call, SDK tool work or structured output. Thinking is not, because Meridian never sends a client's thinking upstream (a resume sends the user's side, a replay keeps text and tool calls, and the lineage hash ignores thinking), so the refused attempt's thinking reaches no other account. The refusing profile gets no cooldown, spent record or event. Pre-content account failures inside the retry move on to the next cvp account as usual; a second refusal, or no cvp account that can take it, ends the answer with the original refusal, unchanged but for its outcome below. Never more than one cvp attempt per request. Claude Code answers a refusal itself: within the same query, 55 to 120 ms later, it asks the same account again with ``<system-reminder> Your response above was stopped by a safety classifier — this is not a tool or API error. The rest of it was withheld, and tool calls in it that had not finished did not run. Do not produce that content again, even reworded. </system-reminder>`` added to the last user message (observed with Claude Code 2.1.354 on 2026-12-26). Its second answer would show the refused thinking twice, and an answer to it is the refusing account's declined or watered-down version. So when a CVP account other than the refusing one could take the retry now (CVP access on the model, not excluded from cvp work or held, not benched for the model, not held by its usage reserve), the request's first attempt ends at its first cyber refusal, the refused message's own message_delta or, without stream events, its assistant row: the SDK query is closed and joined like any failed one and nothing of Claude Code's second try reaches the client, the transcript, the affinity or the counts. Without the header, without such an account, for another category, after shown text or a tool call, and on the retry or a kept turn, Claude Code's own second try runs as before. After a refusal Claude Code 2.1.354 sends the request again twice by itself: to the same model with that reminder, then to an older model (`claude-opus-4-8` for `claude-opus-5-5`) without it; the binary names `CLAUDE_CODE_DISABLE_REFUSAL_RETRY` and `CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK` for them, undocumented, and only both together leave one request (measured 2026-12-29, `cyber-refusal-real-cli.test.ts`). A versioned model id's pin already sets the second on every query; such a first attempt is launched with both set to `1`, a bare alias included, but Meridian does not rely on them and still ends the attempt at its first cyber refusal. When no CVP account can take the retry any more by the time of the refusal, that refusal goes to the client as it is, without Claude Code's own second try on the refusing account. The retry ignores the request's loaner tier, which names ordinary accounts, and the instance's own reserves apply. On a stream the retry continues the refused message: the refused attempt's frames reach the client as they come except its message_delta, error and message_stop, which are held unless the answer ended normally (a stop other than refusal or max_tokens, or a message_stop with neither a refusal nor an error before it), and keepalives fill the gap until the retry streams; the retry's message_start is dropped when the refused one went out, its block indexes follow the refused attempt's, and its final usage carries its own input and cache tokens. A retry that fails after showing thinking ends as a failed turn does (max_tokens, error, message_stop); one cut short is closed the same way. A client gone between the refusal and the retry starts nothing. Without a stream the retry's answer replaces the refusal. Afterwards the conversation (the client's session key; a title, summary or subagent has its own) stays on the account that answered while the request still sends the header, asks the same model, that account passes every cvp skip rule, its copy still continues (`continuation`: compaction or any divergence ends it), and its cache is warm (one hour since it last served, five minutes with `x-meridian-cache-ttl: 5m`). When that account cannot take a kept turn at all (excluded, held, out of every cvp skip rule), nothing was asked of it, so the turn routes as usual and keeps its retry. A kept turn that fails on that account itself (a limit, a login, no account) before anything irreversible ends the affinity and routes the same request as usual without a retry, since a CVP account was asked, continuing the message when only thinking was shown; a refusal there is recorded as `not_retried_after_cvp_failure`. Only a served turn extends the affinity, and a kept turn's refusal stands. Once an attempt's normal ending reached the client, a client leaving right after it no longer stops that attempt, and the outcome is what the attempt did. That affinity is in memory only, and neither it nor the retry writes the durable route, the priority assignment or a pointer, so when it ends the conversation goes back to its own account with nothing to undo; a restart forgets it and the next refusal is retried once more. `GET /profiles/cyber-refusals` reports what became of every refusal of an opted-in request since start (`retried_served`, `retried_refused`, `retried_failed`, `retried_cut`, `no_cvp_candidate`, `not_retried_shown`, `not_retried_category`, `not_retried_on_cvp` for a turn kept on a CVP account, `not_retried_after_cvp_failure`, `cancelled`; a retry that could not start or whose relay failed is `retried_failed`, so every refusal is recorded once), `refusedAgainAfterRetry` for refusals of conversations a retry had answered before, and the latest events, each with `takenAtFirst` when its attempt was ended at its first refusal. Each refusal and each affinity that ends early is also written to the diagnostic log (category `routing`, persisted with telemetry, `GET /telemetry/logs`) with its time, session, account and outcome. Telemetry rows of the retry and of kept turns carry `cyberRetry` (`retry` or `affinity`) under the account that served them; the refused attempt keeps its own row. Every safeguard refusal of category `cyber` a client receives, with the header or without, says what became of its retry in `error.cyber_retry`: in the JSON body, in the SSE error event (which follows the refusal's `stop_reason: refusal` message_delta; that delta keeps Anthropic's shape), and on the OpenAI-compatible routes in the error chunk and `response.failed`. `refused`: a CVP account was asked and refused too (`retried_refused`, or `not_retried_on_cvp` on a kept turn). `failed`: one was tried and ended without an answer (`retried_failed`, `retried_cut`, `not_retried_after_cvp_failure`). `none`: none was tried (no header, a pin, `x-meridian-require`, a warm, no CVP account free, text or a tool already out, the client gone). For a request that sent the header the same value is also the message's fixed last line, `[cyber-retry: <value>]` after a blank line; the rest of the message is the refusal's word for word, since OpenCode stores only the message. A retry that fails after showing thinking ends with its own error, as a failed turn does; that error is not a refusal and carries nothing. A retry cut short (its stream closed before any ending, or the relay failed while it ran) is that refusal's one retry: Meridian ends the message itself with an error that is marked `failed` (`retried_cut`) and whose recovery is `request` (`safeguard_refusal`), so the turn ends and no client asks again on a timer. A second attempt cut short with no refusal before it (one taking over a kept turn after the CVP account failed) stays an ordinary `retry` failure (`unclassified`). On a stream, a retry whose CVP account started and then failed before any message is `retried_failed`, as without a stream, not `no_cvp_candidate`. The OpenAI-compatible routes pass the header on to their internal `/v1/messages` hop. `GET /settings/api/routing` lists `cyber-refusal-retry-v1` and, for the outcome, `cyber-refusal-retry-v2` in `capabilities`.
- **One incident per outage.** The first `pool_exhausted` event on
  `/profiles/events` since a Claude account last served work opens an
  incident `inc_<epoch ms>_<seq>` (that event's own `at` and `seq`); every
  later one carries it, with `requestId`, `profiles[{id, reason, resetsAt}]`
  and `resetAt` (ISO) beside the existing fields, until the next Claude
  request served by any account appends `pool_recovered` with the same
  `incidentId` and closes it. Warm hops do not close it. In memory only, like
  the event ring.
- **Cooldowns are layered:** Anthropic's named reset first, then the profile's
  own observed window (5-hour or 7-day, capped per window), then a 10-minute
  default. An OAuth-usage refinement may only *extend* a cooldown, runs only at
  full utilization, is not awaited, and is skipped for non-`claude-max` and
  billing refusals.
- **A fresh usage reading may end a quota bench before its reset** (`canClearQuotaMarkFromUsage` in `routing.ts`; coordinator decision 2026-12-27). A reset made outside this process can take a window from 100% to 0% without moving its renewal, and the bench would keep an account with room out for days. Each mark therefore remembers when the refusal was, the windows it named, when those were to renew, and any other refusal it overlaps with; none of that is on an HTTP route.
  - The reading was asked for after the refusal and shows room in every refused window: 95% or less, or below 100% with a renewal more than ten minutes later than the refused one, which means the window has renewed. Anything between 95% and 100% waits for the reset, because readings lag and are rounded. Measured on one fleet over 48 hours: the first reading asked for after a five-hour or weekly refusal said 100% in 70 of 71 cases where the window had not renewed, and 99% in the other; readings of 77-93% beside a refusal were all older ones shown again.
  - A refusal for one model's window ends only by that window. A refusal that named no window ends only when both the five hours and the week show room.
  - A refusal within ten minutes after such an early end makes the next bench final: it runs to its reset. That counts per account, shared-quota twins of the refused profile included. A new login starts over.
  - An assumed reading (`resetAssumed`), a stale one, a window without a percentage and a refusal that was not about quota never end a bench. Neither does a reading while the other account-wide window is at 100%, a rejection event newer than the reading, or one about an account-wide window the reading does not show. A week above the profile's `weeklyReserve` limit keeps it as well.
  - Upstream also keeps the bench while an event says Extra Usage is refused (`overageStatus`). Here that is not looked at: it says so on every account whose Extra Usage is off, which was all 20 accounts of the fleet, so no bench would ever have ended.
  - The readings come from `/v1/usage/quota`, `/v1/usage/quota/all`, a usage refresh, the read a usage reserve asks for, and a background read by the owned server of accounts benched for at least 15 minutes, at most every 15 minutes each. That read is skipped with read-only credentials, on a follower, for final benches, and for accounts served on pushed access, which nothing polls. A follower counts its leader's reading as asked for ten seconds before it was filed, since only the end of that read is known. The read after a refusal only extends the bench, and only while the very mark it was started for is still live.
  - A usage refresh leaves a bench it may not end, and the refusal behind it, as they are.
- **A per-model weekly refusal benches only that model.** When Anthropic
  names a per-model weekly bucket (`seven_day_opus`, `seven_day_sonnet`,
  `seven_day_fable`) for a refused request of that same model family, pool
  routing skips the profile only for requests of that family (the tier
  `mapModelToClaudeModel` sends the request to; Mythos is fable), until that
  bucket's named reset, else its own exhausted window, capped like `seven_day`,
  else the 10-minute default. Other models keep using the profile. An inferred
  (`cached_usage`) bucket, an unknown one, or one naming another family keeps
  the profile-wide bench: a wrong per-model guess would keep sending every
  other request into an account that refuses them all. A confirmed reset that
  clears the bucket lifts its model bench. `/profiles/list` (pool modes) and
  `/profiles/health` list these as `exhaustedModels`
  (`{id, modelFamily, until, reason}`); `exhausted` keeps profile-wide marks
  only. The `spent` record (`/v1/usage/quota/all`, `/profiles/list`,
  `/profiles/health`) keeps its fields and adds `modelFamily`
  (`"opus" | "sonnet" | "fable" | null`): non-null exactly when this refusal
  took the per-model path, so the profile is benched for that family alone.
  `diagnosis.bucket` cannot say that on its own, because a rejected SDK event
  from an earlier refusal can name a bucket this refusal was not benched for.
- **Account identity is Meridian's own record, re-read per credential.**
  `GET /api/oauth/profile` supplies the organization name, account and
  organization UUIDs and email; they are kept in `organizations.json` beside
  settings (never in a credential file, which Claude Code owns and rewrites),
  keyed by profile, with the stored access token's expiry they were read for.
  The page path only reads the file; a record is refreshed in the background
  when it is a day old or when the stored token changes (login, re-login,
  renewal), and a finished Meridian sign-in reads it at once. The file is
  replaced atomically (temporary file + rename, owner-only).
- **Only a record read for the current token is trusted.** The shown email
  comes from that account read in preference to `claude auth status`, whose
  cached email still names the previous account after a Meridian sign-in; a
  record read for an earlier (or unreadable) token falls back to
  `claude auth status` and contributes nothing to duplicate detection, so a
  profile re-logged into another account with `claude login` is never flagged
  from its previous account's record.
- **A failed check leaves Claude login unverified.** `meridian profile list`
  distinguishes subprocess and provider failures from an explicit logout.
  Claude Code can exit 1 with valid `loggedIn: false` JSON. The background
  cache accepts that answer when neither output stream reports a provider
  connection failure. On failure it retains the prior status and retries with
  the existing backoff. An unexplained missing quota observation is an upstream
  error. A confirmed missing credential stays `no_token`.
- **Login history is Meridian's own record, per credential.**
  `auth-lifecycle.json` beside settings (Claude Code owns and wipes the
  credential file) keeps, keyed by the credential store's `refreshKey`: when
  the current grant was obtained and whether Meridian performed the login
  (`login`) or found it on disk (`observed`, timed when noticed), Meridian's
  last renewal of that grant, the last deadline seen, a truncated SHA-256 of
  the refresh token (never the token), and when and why authentication was
  first found failing. A rename that moves the credential directory moves
  the record, and removing a profile deletes the records of the credential
  directories it removed. Every transition is logged and stored in
  diagnostics under `auth`.
- **Writers serialize across processes.** The server and
  `meridian profile login` both write the file. Each update reads, applies
  and publishes under one exclusive lock file (`lockedFile.ts`, shared with
  `profileConfigStore.ts`), so no transition is overwritten by a stale copy.
  A file that cannot be parsed is never replaced, and a held or failed lock
  leaves the file as it was. Reads for display take no lock.
- **A writer lock does not outlive its process.** Every `lockedFile.ts` lock,
  the credential publication lock included, records its owner's OS identity. A
  process that exits removes the locks it still holds. One left by a killed
  process is taken over after the ordinary five-second wait, and only when the
  OS proves its owner dead, as for the ChatGPT writer lease. A lock without an
  owner record (an older version's, or one written on a full disk) is taken
  over only when it predates this boot. Any other lock stays, and its writers
  keep reporting it as busy.
- **The history never holds up a request.** Token refreshes and
  `/profiles/list` queue their history writes in the background, one at a
  time, and never await them; `/profiles/list` shows the record the
  observation leads to before it is written. A lock left behind by an
  interrupted writer therefore costs only skipped history entries, never a
  slower refresh or page. Only `meridian profile login`, a rename and a
  removal wait for the lock.
- **Only a grant rejection is a logout.** A refresh answered with RFC 6749
  `invalid_grant` is `refresh_rejected`, and only when a successful re-read
  shows the refused refresh token is still the stored one, twice, 750 ms
  apart (another Claude Code process may have just rotated it). Other OAuth
  errors, statuses without that code, outages and unreadable stores record
  nothing: unknown stays unknown. A credential read successfully with no
  access token is `credentials_cleared`.
- **Claude credential diagnostics report evidence, not inferred writers.** On Linux, the platform store reads `<CLAUDE_CONFIG_DIR>/.credentials.json` (default `~/.claude/.credentials.json`); neither SQLite bookkeeping nor login history is a credential source. The debug refresh success event identifies both the grant sent and the grant persisted, and an HTTP rejection identifies the grant sent even if the store changes before the reply. IDs are 16 lowercase hex characters of SHA-256 over the refresh token; they are correlation hints, not proof of writer identity. A successful guarded store write records the written grant ID, if present, and the verified writer kind: the Meridian process and its PID for a file write; Apple's `security` tool for Keychain, without a PID because the command result does not report one. Failed or refused writes do not emit write success. These diagnostics do not emit credential values, raw source paths or unclassified error text.
- **A new grant replaces the record.** The refresh token identifies the
  grant: a different one with a different deadline, nearer or later, is a
  new login (`new_grant`, `observed`); with the same deadline it is the same
  grant rotated elsewhere; where either side's token or deadline is unknown
  and what is known differs, the record keeps no login time
  (`credential_replaced`) rather than a wrong one. A new grant or a Meridian
  login drops the previous grant's renewal time, deadline and logout.
- **A refused renewal still serves.** Its access token keeps working until it
  expires, so until then `/profiles/list` keeps `loggedIn` and the card says
  "Renewal refused, stops in …" next to the access-token countdown. Only
  after that expiry, or for a cleared credential, is the account logged out
  (`loggedIn: false`, "Logged out … ago").
- **`/health` judges every Claude profile's login.** Beside the active profile's `claude auth status` check, it reads each profile's stored credential and login history (`deadClaudeLogin`): a cleared credential, or a refused renewal whose access token has run out, is a dead login, listed in `claudeLogins.dead` with its reason. Dead logins beside a live one leave the status alone and add a `warning`; when every profile is dead, the instance is `unhealthy` (503) whatever the CLI says. A profile serving on an injected access token, or without an OAuth store, is live. Nothing here spawns a check or touches the network, so pollers pay one cached store read per profile.
- **`/health` can report no routable Claude profile without reporting a failed login.** The optional `claudeRoutability: {status: "unavailable", reason: "no_routable_profile"}` judges ordinary unpinned Claude work with no routing requirement and the instance's default preservation policy. `active` judges the selected active/default profile, including the possible fallbacks around exclusions, a usage reserve, or unusable injected access; `active+priority` with a pool considers every potentially eligible profile. A profile is unavailable only when policy keeps it out, its serving credential is affirmatively unavailable, or a terminal account-wide refusal with a future reset still describes the same local access credential or injected generation. A bare 429, a model-family limit, a stale or unknown quota sample, an unverified login, or a contradictory observation of allowance or Extra Usage does not establish exhaustion. Soft priority skips alone are not proof. Other routing modes omit the field. The field adds no upstream request or CLI probe, exposes no account details, and changes neither dispatch nor the existing health, readiness, login or setup verdicts.
- **A failed check is not a logout.** `/profiles/list` reports `loginState` separately from cached account metadata and probe provenance. An authoritative negative CLI answer, confirmed credential absence, or a confirmed refused renewal whose access-token expiry is known and past can establish `needs_login`. With no current answer, the state is `unverified`, or `provider_unreachable` for a classified connection failure or known provider outage. These two states never synthesize `loggedIn: false` and do not exclude a profile from routing.
- **A `claude auth status` answer is cached for 10 minutes per profile and dropped when its credential changes.** Each check spawns the Claude binary (about 240 MB and a second of CPU), and the 60-second TTL it replaces spawned several per minute on a nine-profile host for an answer that changes only with a credential. A profile's answer is dropped on a login, a logout or a credential found replaced on disk (an auth lifecycle transition), on any credential this process writes (a token refresh or plan re-read), on profile removal, and when an upstream request fails with an expired or refused token. The last is skipped while the answer already reads logged out or is under a minute old, so a refused account, or a companion serving on injected access tokens with no login of its own, does not spawn a check per failed request. Failed checks keep their 5-second to 5-minute backoff. `MERIDIAN_CREDENTIALS_READONLY` keeps its credential-mtime invalidation.
- **`claude auth status` is not run on a login it might renew.** The command is not a read: with about five minutes left on the access token, or none, the CLI (measured on 2.1.354) renews the login itself, saves the result, empties the login when it is refused, and exits after some eight seconds even while its renewal is unanswered. An API key in its environment does not stop that; a setup token does. Only Meridian may spend that refresh token, so neither the server, the check `meridian` makes as it starts, nor `meridian profile` starts it while the stored access token has under ten minutes left, has expired, or a renewal is under way or unsaved, with access-only on or off (`authStatusGuard.ts`). Ten minutes covers the CLI's five, up to 45 s to find the executable and the 90 s a check may take, and stays below the twenty-minute renewal lead.
  - A skipped check changes no timestamp and is not a failure. A remembered positive answer is served and marked as one being revalidated, so the login reads `unverified` once its display grace ends; a remembered logout is not served, since it says nothing about the login stored now. The verdict stands for 30 seconds or until the credential changes.
  - What Meridian knows still decides: a refused renewal whose access token has run out is `needs_login`, and `meridian profile list` says "not logged in" for it and "not checked" with the reason otherwise. The start-up check asks for a login or names the reason in the same way.
  - A profile without a stored login, or with a setup token, is checked as before. So is one whose check has an API key, its own or the process's, with any login the CLI could renew hidden from it. A login the login history knows but the store cannot be read for is not checked either.
- **A pending CLI check does not immediately discard a verified display login.** On any platform, `/profiles/list` may report a Claude subscription profile as `authenticated` with `authProvenance: "cached"` while the replacement check is pending, if this surface already saw the positive answer for that profile and credential store. The answer must be strictly under 735 seconds old (10-minute success TTL + up to 45 seconds to the next auth sweep + 90-second probe timeout). The cap is measured from the original CLI success, never from the start of a retry or a page poll. A completed generic failure ends this pending-only grace; starting a retry of that failure does not bring it back. macOS separately retains a CLI fallback after a generic failure, for an answer under 15 minutes old (the 10-minute TTL plus five minutes), even if the store is temporarily unreadable.
- **Harder evidence beats remembered CLI positives.** Credential change, known access-token expiry, or a definitive logout invalidates the display observation; another positive CLI generation is required. A classified transport failure or known egress outage stays `provider_unreachable` rather than using a fallback. A recorded refused renewal suppresses remembered CLI evidence during a pending check: it is a warning, not a logout, before the access token expires. A successful local OAuth usage response less than five minutes old for the exact known, unexpired access token remains independent positive evidence for an otherwise unverified profile; a remembered negative prevents its use. None of these display rules rewrites probe timestamps or adds a command, credential read or network request. `/health`, routing and activation do not use the display fallbacks.
- **Duplicate badges are informational.** `duplicateOf` /
  `duplicateBasis` on `/profiles/list` name profiles holding one account: a
  Claude account is account UUID **and** organization UUID (email **and**
  organization name only while the UUIDs are unknown); a ChatGPT seat is its
  seat id, or the same email in the same workspace; email alone never matches,
  and providers never match each other. Nothing is removed, renamed or
  excluded because of a badge.
- **A quota refusal speaks for every profile signed in to that account.**
  Profiles holding one Claude account hold one quota, so under pool routing a
  quota refusal on one marks every other such profile exhausted until the same
  reset (and the OAuth-usage refinement extends them with it), and the
  request's remaining candidates skip them instead of spending an attempt each
  to hear the same answer. The proof is stricter than the badge's: the account
  UUID **and** organization UUID only, never email and organization name, and
  only from records read for the access token each profile stores at the
  moment of the refusal, the refused profile's own included
  (`organizationRecordCurrent`). A profile re-logged into another account with
  `claude login` still carries its previous account's record until the
  background re-read lands, and benching it on that record would park a
  healthy account until someone else's reset. Credentials are read only for
  profiles whose saved record already names the refused account, so a fleet
  without twins pays no read. A failed lookup benches no one beyond the
  refused profile. Billing and other refusals stay per profile: only a quota
  refusal carries a reset that is the account's own.
  A per-model weekly refusal benches each such profile for that model family
  only, the same way it benches the refused profile.
- **A finished sign-in reports its re-read.** Every completed sign-in marks the
  profile `factsRefresh: updating` before the route answers, re-reads account,
  usage and auth status, then clears it or reports `failed` with the reason for
  five minutes; a newer sign-in supersedes an older run, and rename/removal
  forgets it.
- **Sticky routing is stateless** (rendezvous hashing): stickiness survives
  restarts without a persisted map, and adding a profile moves only the
  sessions that hash to it.
- **The default Claude context is checked only while a request can reach it**
  (#1471). With profiles configured, `resolveProfile` never yields the implicit
  `default`, so the CLI's start-up `claude auth status` pre-flight runs only
  when no profile exists or an effective profile has no credential override of
  its own (a bare `claude-max` profile, or an `api`/`oauth-token` one without
  its key or token), and the 45 s auth keepalive refreshes the default context
  only once no profile is left (`usesDefaultAuthContext`,
  `authKeepaliveTargets`). A signed-out host login therefore neither stops nor
  warns a profiles-only instance; the active profile's sign-in state surfaces
  on `/health`, and every profile's on `/profiles/list` and in the keepalive's
  log. A profile without an override is cached under its own id, which the
  default-context refresh never served, so the keepalive skips it and requests
  refresh it.
- **On macOS only the per-server profile sweep schedules OAuth token maintenance.** It runs at startup and every 45 seconds, resolves the current profiles on each pass, and renews access tokens twenty minutes before they expire. The lead outruns the Keychain cache's fifteen-minute expiry margin, so on a healthy host neither the export nor a companion ever holds a token that close to expiry, and a token inside that window means renewal or distribution failed (the signal Vibeterm's early warning reads). It includes the default Keychain item when there are no profiles, a Claude subscription profile uses that item, or an `api` or `oauth-token` profile has no resolved environment overrides and falls back to the default Claude context. Fallback profiles share one default check and do not add another when a subscription profile already checks that item. This replaces the separate process-wide timer on macOS, not the `claude auth status` keepalive. File-backed scheduling is unchanged.
- **Meridian only opens Keychain items already authorized for Apple's tool.** It inspects the exact current-user service before an Apple tool read or write, without requesting item data or permitting UI in the inspection. A duplicate, uninspectable item, or an item owned by another client does not fall back to `/usr/bin/security`. This keeps a Vibeterm-owned bare item separate from the Apple-tool-owned named items; it neither changes grants nor makes the owner's credential readable through a new broker. An unknown read is not evidence of logout.
- **A rate limit renews no login.** A Claude login is renewed for its age, after a definite 401, or because a person asks; a 429 from the usage endpoint only backs off. Upstream renews after three 429s in a row (#1389), since the limit belongs to the access token and a new one can read again. This fork took that out on 2026-12-30: on the instance that owns 22 logins a renewal brought the readings back for about 15 minutes (12 to 17 in 17 cases), and it ended the access that every companion was serving on. All 26 renewals timed that day followed at least 197 seconds without a reading, and logins were replaced after 1.4 to 4.2 hours instead of nearly 8. An expired token, which the endpoint can also answer with 429, is still renewed before the call. An instance that meets the limit reads less often (`MERIDIAN_USAGE_CACHE_TTL_MS`).
- **Keychain maintenance is bounded per service.** Concurrent reads share one operation; a successful read is served from the cache for five minutes, but only until fifteen minutes before the access token it holds expires; inside that window it is re-read every 30 seconds, until five minutes past expiry; after that the item is treated as a dead login and goes back to the five-minute cache, so a profile whose grant was refused costs 12 reads an hour, not 120. Failures back off from five minutes to an hour. During that backoff an ordinary (cached) read still answers the last value it read, as long as that value names an access-token expiry that has not passed; authoritative reads get nothing. On 2026-12-22 07:43Z mini, under load 110-150 with access-only on, failed prechecks put 13 profiles into backoff at once, and the blank cached reads emptied the access-token export (a 9-profile push), made every own login look not live so a stale injected set refused the pool with `awaiting_push`, and failed access-only launches with 503. A value without a known expiry, or whose token has expired, is not kept. Each uncached read spawns two processes (the ownership helper, then `security`), and `/health`, `/profiles/list`, the access-token export, injection checks and request routing each read every profile: with a five-second cache and authoritative reads in the injection check and export, a 17-profile host spawned about 110,000 processes an hour (2026-12-19). Token refresh, the refused-refresh check, credential publication, a profile's Refresh and access-only SDK dispatch read past the positive cache without bypassing failure backoff, and their result replaces the cached one; a verified Keychain write does the same after persistence. The access-token export reads through the cache: it can offer a token that a Claude Code process has since replaced, which still works until it expires, but never one within fifteen minutes of expiry without first reading the Keychain again, so a renewal made outside Meridian reaches the next push at least ten minutes before the old token lapses (2026-12-19 22:05Z: with a plain five-minute cache the export kept an expired token, no push went out, and companions and the master's own injection check refused work for a minute). Detecting outside writes from the login keychain file's change time was rejected: on mini it changed twice in two minutes, so invalidating on it would re-read every profile about once a minute. The injection check trusts a cached live answer but reads past the cache before it reports the own credential not live, so a stale snapshot never sends a profile to an expired injection. Display reads use the cache. A Keychain item changed outside Meridian (`claude login`, a Claude Code process renewing its own token) is therefore seen within five minutes (30 seconds once its token is within fifteen minutes of expiry), and at once by the reads above, including the refresh an upstream 401 or `invalid_grant` triggers. Requests are unaffected by the cache: the SDK's Claude process reads the Keychain itself. Linux and other file-backed reads and writes keep their existing behavior.
- **Keychain failures are auth diagnostics, not logout events.** Warnings identify the reachable profile, attempted operation, and classified reason, no more than once per operation and credential in five minutes. Missing items and unrelated default credentials do not generate warnings. The diagnostic never contains item data or child output.
- **Keychain writes keep credential bytes off argv.** After inspection identifies an eligible item, one `security -i` command updates it in place through stdin, with no delete, ACL edit or partition rewrite. A positively absent item can be created without overwriting a concurrent creator. A rotating refresh grant is not sent when the current stored value is unreadable or already exceeds the transport's line limit. Inspection and the Apple tool call are separate operations: another process can still change an item in between, and the length of a new credential is only known after the exchange.
- **Renewed Claude logins stay in custody until the store has them.** A renewal retires the refresh token it sent, so its reply is the only copy of the login until it is written. On 2026-12-23 mini lost four logins to one failed Keychain precheck or read each, right after the exchange: the next renewal sent the retired token and was refused. `claudeRenewalCustody.ts` therefore holds the reply, in memory and per credential store, before anything else can fail or wait (the plan lookup that shares the write gets 2.5 s), and keeps it until the store has it:
  - The save still runs under the publication lock and writes only over a pair this process renewed from: the one first read, or an earlier held replacement whose write may have landed unseen. A store that already has the replacement counts as saved, whatever its write reported. A store with any other login, or a signed-out one, wins; the held login is dropped and never written.
  - An unsaved login is retried after 1 s, doubling to 30 s, for as long as the process lives. Its Keychain reads go past the read-failure backoff, which can last an hour; the 30 s cap bounds them instead.
  - While it is held, every platform store read in this process (requests, status, `/health`, the access-token export) returns it if the store still has the replaced pair or cannot be read. An unreadable store is not a logout.
  - `/health` and activation count it as logged in: `claude auth status` does not run on it, and the renewal itself proved it. That ends when its access token runs out or upstream refuses it. Without this, a restart whose first renewal could not be saved read as unverified until its restart check gave up.
  - Asking for a renewal first tries the save, and counts as renewed while the held access token is good. Only one that is itself due, or that upstream answered 401 to, renews, with the held refresh token; the retired one is never sent again.
  - Shutdown stops the profile sweep from starting renewals, waits for those at the endpoint, and saves what is held, within 80% of `MERIDIAN_SHUTDOWN_CLEANUP_DEADLINE_MS`. A login still unsaved is reported as lost, and a renewal still unanswered as possibly lost.
  - A profile is not renamed or removed while its own renewal is under way in this process: the reply would be saved where the credential was. The caller gets `renewal_in_progress` and can repeat the call a moment later. A held login moves with a rename and goes with a removal. A `meridian profile` command runs in another process and cannot see either.
  - The first failure, each change of the retry's reason or interval, and the end (saved, dropped or lost) are auth diagnostics with the profile names and never a token.
  - No copy goes anywhere but the credential store, so a killed process loses what it holds.
  - A Claude Code child that reads the store itself (access-only off) would send the retired token, be refused and clear the store, and the held login would then be dropped as signed out. So no request or keepalive child starts for that profile until the login is saved: the caller gets a retryable `overloaded_error` (503) after one more save attempt. Access-only children get the held access token and are not held back.
- **A failed file write leaves the stored login in place.** `overwriteFile` (credential files and the Claude Design token) writes over the old contents and then trims, and puts them back when a write fails part way, into space the file still has. A process killed between the two can still leave a torn file. It does not replace the file, which may be a symlink or a bind mount.
- **Managed SDK access-only auth is opt-in on Linux and macOS.** `claudeSdkAccessOnly` (overridable by `MERIDIAN_CLAUDE_SDK_ACCESS_ONLY`) makes each managed `claude-max` attempt, retry and keepalive take the profile's current access token and an empty secure-storage root. The token comes from the credential store's cache while it is more than five minutes from expiry, because Meridian is the only renewer of an access-only grant and updates that cache when it renews; otherwise the store is read authoritatively. On macOS this keeps a launch from costing a Keychain job. On macOS that root also selects separate OAuth and API-key Keychain services; it does not change the parent's Keychain store. It leaves transcript location alone. Only the access token crosses the SDK process gate, via a private pipe; it is not part of the SDK options, saved recipe, gate file or argv. An unusable credential or unsupported platform prevents the child launch and is retryable, not evidence of logout. A pre-exposure 401 uses the existing one-renewal retry budget; a fresh launch uses the current token. A token another writer replaced is picked up when the cache expires (at most five minutes) or through that 401 renewal. Read-only mode still forbids Meridian from renewing. Native status, setup, login, offline sweeps and non-subscription profiles are unchanged. This does not serialize independent writers. On macOS a passthrough launch given its token this way (access-only or injected) also gets a `security` first on PATH that cannot exec, so the CLI's two Keychain reads at start, which always miss in the empty root, start no process; `MERIDIAN_CLAUDE_SDK_KEYCHAIN_STUB=0` turns it off. Non-passthrough launches keep the real `security`, because their Bash tool inherits PATH.
- **Banked resets are explicit-only** (owner-approved 2026-10-26, #1429).
  `GET /v1/usage/quota/all` lists each Claude profile's grants; only
  `POST /v1/usage/quota/reset` with an explicit `profile`, `grantId` and
  `requestId` redeems one. Meridian never redeems automatically (not on a
  refusal, failover, cooldown or poll) and never retries the mutation: a reset
  spends a scarce grant, and Anthropic does not promise to deduplicate it.
- **Resets and usage with pushed access** (capability `pushed-access-resets-v1`, owner-requested 2026-12-27). Banked resets run out at one moment, and the machine holding the logins may be down then. An account served on access another Meridian pushes, with no usable login of its own, has its usage refreshed (`POST /profiles/:id/usage/refresh`) and its reset redeemed (`POST /v1/usage/quota/reset`) with that access. No login is renewed for it, and nothing polls: the reading stands in `GET /v1/usage/quota/all` as of its `fetchedAt` until the next refresh. When the access has run out or was refused, a redemption answers 503 `access_expired` (`no_token` where this machine cannot tell whether it holds a login) with `indeterminate: false` before anything is sent, though a remembered outcome is still replayed, and a refresh answers `refreshed: false` with a note. A login of the account's own goes first.
- **One redemption per profile, remembered per request ID.** While a
  redemption is in flight for a profile, any other for that profile gets 409
  `reset_in_progress` with no upstream call. Once the mutation POST has been
  dispatched, its outcome — confirmed, rejected *or uncertain* — is remembered
  in memory by (profile, requestId), bounded (256 entries, oldest evicted) and
  for 15 minutes. A repeat with the same requestId and grantId replays that
  response with `replayed: true` and sends nothing; the same requestId with a
  different grantId is 409 `request_id_conflict`. Uncertain outcomes are
  reported as `indeterminate: true`, never as success or failure, and replaying
  them is the point: a blind client retry after a lost response must not spend
  a second grant. Failures before dispatch (no token, unreadable organization)
  are not remembered, since nothing was sent. A restart forgets the ledger.
- **A confirmed reset is an explicit exception to "refinement may only extend
  a cooldown" and "a profile switch clears nothing".** Only a fresh (not
  replayed) `result: "reset"` may clear local state, and only the SDK buckets
  the provider lists in `cleared`, plus spent/exhaustion marks for that same
  profile whose reported bucket was cleared and that are quota refusals within
  the expected window. Uncleared weekly/model buckets, independent overage
  state, unknown-bucket and non-quota refusals, and other profiles are
  untouched; `already_used`, other results and uncertain outcomes clear
  nothing.
- **Usage reads resolve the profile type first.** `/v1/usage/quota`,
  `/v1/usage/quota/all`, cooldown refinement and redemption run
  `resolveProfile` before touching credentials, so a profile whose type is
  inferred from `oauthToken` (or mislabelled `claude-max` with a token) reports
  type `oauth-token` / `not_oauth` instead of reading the host's on-disk OAuth
  account under its id, and `/v1/usage/quota` returns `oauth: null` for any
  non-`claude-max` target.
- **Quota transport errors are not credential evidence.** A classified connection failure reports `provider_unreachable`; ambiguous read or renewal failures report `upstream_error`. A retained last-good quota reading carries the failure in `failure.reason` rather than top-level `error`. `no_token` requires affirmative absence, not a store read that could not tell whether a credential was present.
- **Usage can follow independently of routing.** `followUsageFrom` names one HTTP(S) origin (`null` disables independent following); `MERIDIAN_FOLLOW_USAGE_FROM` overrides it. Independent followers poll `/v1/usage/quota/all?cached=1` every two minutes. Older peers that omit `instanceId` still work and may refresh their own quota; ChatGPT entries are ignored. Readings keep their original timestamp and stale bit. While the source remains available, covered accounts do not issue their own usage requests, even for forced refresh or pushed-access probes; a locally owned account absent from the source's roster can read normally. When the source has been unavailable for ten minutes, reads fall back one at a time with spacing. Self-origin and instance-ID checks stop self-following. This setting changes neither the active profile, placement strategy, nor bench refresh schedule. Each new non-stale peer reading can end an existing quota bench using the time it was taken minus the upstream usage timeout, never the time it reached the follower. A followed snapshot does not prove ownership of a credential.
- **A usage-source outage does not erase the last reading at takeover.** Once the ten-minute outage budget expires, the quota poll can use a companion's existing pushed access for a paced local read; it never renews that access. Until a local reading replaces it, the peer's reading remains stale with its original timestamp, subject to the same 15-minute default age limit as a stale local reading. It cannot lift a bench or serve as fresh route-availability proof.
- `GET /settings/api/routing` advertises `follow-usage-outage-v1` when the companion supports paced pushed-access fallback and stale peer-reading retention; supervisors should require it before enabling `followUsageFrom`.
- **An active-profile follower reads usage from the instance it follows.** Under
  `MERIDIAN_FOLLOW_ACTIVE`, unforced usage reads serve the followed
  instance's `/v1/usage/quota/all` figures (matched by profile id, polled every
  two minutes, marked `stale` after five, withdrawn after ten) and make no
  Anthropic call. Forced reads, and profiles the followed instance could not
  read, use this instance's own credentials; a forced read newer than the
  followed copy is not replaced by it.
- **Usage polling cooldown is per profile.** After the existing token-refresh
  retry, a final 429 cooldown has an effective floor of
  `min(15 min, rateLimitBackoffMs)` and an effective cap of
  `min(15 min, max(staleMaxMs, floor))` (so a configured floor above `staleMaxMs`
  still prevents poll storms, while 15 minutes bounds both); negative or
  non-finite `rateLimitBackoffMs` and `staleMaxMs` values fall back to their
  defaults (`60 s` and `15 min`), and an explicit `rateLimitBackoffMs: 0`
  disables unhinted backoff while still honoring positive `Retry-After` up to
  `cap`. A positive `Retry-After` sets the wait within `[floor, cap]` without
  jitter; without a usable hint, the wait grows exponentially with `+/-20%`
  jitter clamped to `[floor, cap]`. Escalation persists across hinted 429s and
  non-429 failures, and a successful read or profile reset clears it. The wait
  applies to uncached ordinary polls and forced reads (cache hits and followed
  reads make no upstream call and are not suppressed), even if the display
  snapshot expires during the wait.
- **OAuth usage request identity.** Usage, identity and reset requests send
  `User-Agent: claude-cli/<version> (external, cli)`, where `<version>` is the
  `@anthropic-ai/claude-code` package installed with Meridian
  (`bundledClaudeCodeVersion`), because Anthropic gates banked-reset
  eligibility by client version (`ineligible_reason: "cli_version"`) and the
  identity should match the client Meridian actually ships. Only when that
  package cannot be read does it fall back to a pinned `2.1.304`, the client
  the cedar_ember contract was read from; bump it with that contract. The usage
  GET adds only `?cedar_ember=1` (not Claude Code's `skip_spend=1`, which would
  drop `extra_usage`); it is on every usage read because all reads share one
  per-profile snapshot cache, and it only adds the `cedar_ember` block —
  windows and `extraUsage` parse identically with or without it. The identity
  and reset requests carry no query flags.
- **Extra Usage amounts are served in major units.** The usage endpoint's
  `extra_usage.monthly_limit` / `used_credits` are minor units (cents):
  claude.ai's admin API reports the same member's limit as
  `{amount_minor: 500, exponent: 2}` where this endpoint says `500`.
  `extraUsage.monthlyLimit` / `usedCredits` are divided by
  `10^decimal_places` (2 when absent) and carry that as `exponent`, whose
  presence tells a consumer the amounts are dollars; a followed instance or
  service without it still serves cents and is converted. Used may exceed the
  limit (a turn that starts under it can finish past it), and Anthropic clamps
  `utilization` at 100, so displays take the share from the amounts and show
  the overshoot.
- **Grant-selection fields are passed through, not computed.** `bankedResets`
  exposes the provider's `nextGrantId` (null unless it names a listed grant)
  and `ineligibleReason`, and per grant `startsAt`, `paused` and `usableNow`;
  malformed values become `null`. Meridian never picks a grant itself. The one
  exception to "passed through" is a grant Meridian has just seen redeemed,
  below.

### Banked reset scope

- `kind: "full"` means the provider lists `seven_day` in `clears`. For example, `full-reset-2611` has `type: "weekly"` and clears `seven_day` and `seven_day_overage_included`. A Team grant with `type: "full"` also counts as full if it clears `seven_day`; the raw type does not determine scope.
- `kind: "fable"` identifies the known Fable launch grants (`launch-2610-fable`, `launch-2610-fable-6mo`, `launch-2610-fable-12mo`) when `clears` contains `seven_day_overage_included` and no other window except optional `five_hour`, and `gives_back_weekly` is not explicitly false. Personal grants have been observed clearing only the former; Team grants clear both. The observed grants have `type: "full"` and `gives_back_weekly: true`. Order and repeated window IDs do not affect classification or change the reported `clears`. Other grant IDs do not become Fable grants just because they share these windows and flags.
- If `clears` is absent or null, those exact IDs are a fallback when `gives_back_weekly` does not contradict the known scope. An explicit empty or different list, or an unreadable list, does not trigger that fallback. If no rule identifies the scope, `kind` is `"unknown"` and the provider's ID, type and label remain available.
- `providerType`, `clears`, `givesBackWeekly`, `description` and `percentUsed` preserve the corresponding readable provider metadata. `description` is the provider's `label`, not a scope rule. `percentUsed` keeps finite numeric values from 0 through 100 inclusive, including `seven_day_overage_included` and unfamiliar window IDs, without rescaling or coercing them. These fields describe the inventory only; 0% does not override the provider's `usableNow` flag.

### Reading after a confirmed reset

Anthropic often answers the usage read that follows a reset with 429, so dropping the cached reading left the account with no figures, and readers kept the ones from before the reset. After `result: "reset"`, and no other outcome, Meridian replaces the cached reading with what it most likely is now (`readingAfterReset` in `oauthUsage.ts`):

- It is a copy of the last good reading, whatever its age. The windows named in `cleared` are at 0; if the answer names none, the grant's own `clears` is used. `seven_day_overage_included` is `seven_day_fable` here (`claudeFamilyAllowanceBuckets`), and a name without a window is ignored. A Fable reset leaves the week as last read, because nothing says how much it gives back. A cleared weekly window renews at the answer's `weeklyResetsAt`, else when it already did: observed full resets do not move the renewal. A cleared `five_hour` window has no `resetsAt`, because none is running.
- The redeemed grant has the answer's `resetsLeft`, else one less. At 0 it is not `usableNow` and not `nextGrantId`.
- The entry carries `resetAssumed: {at, windows}`, the time of the reset and the window types set to 0. The field is absent otherwise. The next successful reading replaces the whole entry and ends it; polls keep trying for one from the first request on.
- `fetchedAt` is the time of the reset, so an SDK limit event or a followed instance's copy from before it does not outrank the zeros in the usage and weekly reserves. Windows the reset left alone take a newer SDK observation first. `stale` is true, so nothing that asks for proof (exhaustion attestation, preferred-return evidence, a Fable redeem) treats the figures as read. An account counts as off Extra Usage on this evidence only when the week was among the cleared windows.
- A usage read already running when the reset is confirmed is superseded and cannot restore the old figures. A follower passes `resetAssumed` on.
- With no last reading, or nothing that says what was cleared, there is nothing to correct: `windows` is empty, `fetchedAt` null, and `resetAssumed.windows` is empty.
- `already_used` and uncertain outcomes drop the cached reading and assume nothing.

## Cross-provider evidence

- Direct `POST /v1/responses` ChatGPT requests opt in with `x-meridian-route-refusal: 1` and a fresh UUID v4 `x-request-id`. Before any inference dispatch, Meridian can answer an OpenAI-envelope HTTP 429 JSON with response header `x-meridian-route-refusal: 1` and `error: {type:"rate_limit_error",code:"no_routable_account",request_id,route_refusal:{version:1,phase:"before_inference",sent:false,provider:"chatgpt",model,variant,reason}}`. `model` and explicitly present `reasoning.effort` are the exact wire strings; `reason` is `quota_exhausted`, `reserve_held` or `managed_pool_blocked` (below). Trust only the configured Meridian connection, HTTP status/content type, local response marker, matching UUID and exact route together. The marker is never forwarded from the upstream. No SSE, internal hop, image or translated format carries GPT proof.
- GPT capacity proof (`quota_exhausted`, `reserve_held`) is emitted only when the normal work queue, including eligible free/loaner seats and any allowed purchased credits, cannot dispatch. The full known fleet must be in scope. Each seat is proven by itself. One the supervisor keeps out needs only its fresh typed reason (`routingManagedChatGptExclusionEvidence`, below): no ordinary request reaches it, whatever its usage, login or plan says. Every other seat needs exact catalog model/effort support and successful account-wide usage evidence tied to its current credentials, at most two minutes old; for a seat served on pushed access those are the push, never a lapsed login of its own (next items). For those seats model/generic cooldowns no later reading explains and unknown/stale usage or allowed credit balance prevent the proof; manual exclusions/holds, pins, CVP, fallback models, budget policy and any already-attempted dispatch, one retried after a dropped connection included, cannot attest. The answer is `reserve_held` when any seat only keeps capacity back (a typed reason other than `spent`, or its own usage reserve), otherwise `quota_exhausted`; `reset_at` is the soonest proven opening, or null: a spent seat opens once all its spent windows have renewed, one kept out as `spent` only when its own fresh reading says when, and one kept out for any other reason names none, because its plan renewing reopens nothing. Failure to prove capacity leaves the ordinary route and response unchanged, unless `managed_pool_blocked` applies.
- **An instance with pushed seats proves capacity on the second try.** Nothing polls a pushed seat, and OpenCode repeats a step refused without a proof once, milliseconds later, before it parks the session. So a turn refused by the seats it was sent to starts the readings its repetition needs: every reachable pushed seat whose reading is missing, older than two minutes, or from before the refusal that decides (below). The provider's refusal is answered as ever, at once. A turn refused before any dispatch that lacks nothing but such readings, or the model list, starts what is missing and waits for it at most 3 seconds (`REFUSAL_READ_WAIT_MS`), no longer than its client stays. Then it is judged anew from what holds at that moment: lists, benches, and pushes, whose access must be both the one witnessed when the turn began and the one read. Without the readings by then it is refused without a proof, and they go on for the next turn. A turn that would fail for any other reason, or for a reading that cannot come (its access was read less than two minutes ago and has no extra reading left, next item, or the usage endpoint's cooldown stands), does not wait.
- **The readings of refused turns share the limits of route availability's (below), and run four at once.** Each access has a limit of its own upstream, so several may be read together, while the same one is read at most every two minutes, whoever asks: turns refused at the same time share a running reading. **One extra reading per access and per 429 is the only exception, and only a refused turn has it.** A seat last read before its 429, which that reading cannot explain, is read once more at once; a reading still running from before the 429 is let finish first, never shared. The extra reading is shared by every turn that waits for it and counts for the two minutes after it. A 429 that arrives while the seat is still benched by an earlier one (it answers a request that was under way) gives no further reading. When the usage endpoint itself answered 429, its cooldown comes first and the extra reading is kept until that ends. Access pushed after the 429 is new, so it is read at once anyway and has no extra reading besides. A reading asks for the plan windows and credits alone, one request a seat. A pool kept out whole needs none.
- **A reading begun after a 429 outweighs the bench it left.** A 429 benches the seat for a cause unknown, which prevents a proof; a reading of its current access or login begun since says whether it was the plan. What counts is when the reading began, not when it ended. **It must have begun after the 429 that started the bench, and say `spent` with a reset still to come.** A further 429 during that bench answers a request that was under way; it adds nothing the reading does not know, so it does not make the reading too old, unless its own headers state room or other credits. After any other refusal of the seat that last one decides: of its login or permission, also when the same access is pushed again, or a stream that failed by itself. A refusal of the model prevents the proof for that model while it stands. A 429 after the bench has ended starts a new one, and only a reading begun since that counts. Route availability keeps its own rule: there any refusal since the reading rules it out. This holds for a seat on its own login too, but its readings are left to the usage service that polls it: a refused turn neither starts one nor waits for it, so there the proof follows the next poll.
- **A pushed seat is part of the fleet even while its access has run out or was refused.** Nothing says what it has left, and since it is not listed meanwhile a supervisor can state no reason for it either, so the turn stays unproven until the next push.
- A supervisor can send `routingManagedChatGptExclusionEvidence: {version:1,observedAt,reasons}` to the authenticated same-origin `PUT /settings/api/routing` if GET advertises `managed-chatgpt-exclusion-evidence-v1`. Use epoch milliseconds for `observedAt` (oldest trustworthy governing observation), and canonical ChatGPT public profile IDs from the resulting managed exclusion list as keys. Typed values: `spent`, `usage-reserve`, `weekly-reserve`, `loaner-gate`. Evidence is process-local, expires after two minutes, and is cleared by `null` or a related policy write without replacement. If a governing poll is inconclusive and GET reports `routingManagedChatGptExclusionEvidenceActive: true`, the supervisor sends `null` even if the exclusions are unchanged. Delayed samples cannot restore cleared or broader evidence at an equal or older timestamp. Partial evidence may be published; a managed-excluded seat it does not name is unproven, so the pool attests no capacity reason. A named seat needs no usage reading, credentials or plan of its own; the request-wide policy guards still apply. No Claude IDs or display text are accepted on this field.

- A Claude client can supply `x-meridian-route-refusal: 1` and a fresh UUID v4 in `x-request-id`, then verify the same value in the refusal's existing `error.request_id`. Before dispatch the normal unpinned pool can answer HTTP 429 JSON `error.route_refusal: {version:1, phase:"before_inference", sent:false, provider:"claude", model, reason}`. `model` is the incoming wire model verbatim. `reserve_held` means every profile has the same usage-reserve or weekly-reserve hold. `quota_exhausted` requires at least one eligible Claude Max profile and every eligible profile's latest account-wide five-hour or weekly reading to be at least 100% with a future reset and no older than `claudeReadingMaxAgeMs` in `GET /settings/api/routing`: two minutes, or `MERIDIAN_USAGE_CACHE_TTL_MS` plus one minute where that is longer. The proof is needed for every account at once, so the oldest reading decides; with 22 accounts read at spread times and a 180-second cache, two minutes covered them all at no time, 210 seconds 87% of the time and 240 seconds practically always (simulated 2026-12-30 at the real sending times of a supervisor). A usage reading with Extra Usage on, or unread, proves nothing at any age or policy. A limit event Claude Code reports counts for two minutes; a Claude Code refusal (429) is such a reading when it names the window's utilization: Claude Code 2.1.354 leaves the event's own `utilization` out and states it in `unifiedWindows`, which the store reads (`rate-limit-event-real-cli.test.ts`), so a throttle whose window has room attests nothing; accounts excluded by the supervisor do not participate. A manual exclusion, forced account, unknown or stale quota, and any available or uncertain Extra Usage leave ordinary dispatch in place. This treats model-specific limits as insufficient evidence of an account-wide cap. No attestation is added to SSE frames, account retries already dispatched, retained or pinned routes, no-CVP, no-restricted, or billing refusals; restricted work attests over the restricted profiles alone. Clients without the request binding keep their existing behavior.
- `GET /profiles/route-availability?provider=chatgpt&model=<wire model>&variant=<wire effort>` uses the existing `/profiles/*` API-key gate and returns `Cache-Control: no-store`. Its response is `{version:1,provider,model,variant,available,routable_allotment,observed_at}`, and `reason` beside a no (below). A positive answer requires the upstream catalog to list that exact effort and the eligible seat's plan, a currently routable seat, and identity-confirmed plan windows from that seat's current credential: read at most 30 seconds ago, or at most five minutes ago when the seat answered a turn on its plan in the last 30 seconds, with any window a later response stated in place of the one read. A turn paid with credits is no such answer. A refusal by the seat since the reading rules it out either way, and a missing reading, or one whose credential was refused, never counts. With the request's `x-meridian-profile` the question is about that seat alone, past the exclusions a pin passes; a seat served on pushed access answers by its own reading (below). Forced routes, routing requirements, and unknown, stale or missing evidence return `available:false`, zero and null; invalid queries return 400. `routable_allotment` is the remaining fraction, in its tightest observed plan window, of the eligible seat with the most room; `observed_at` is, in epoch milliseconds, the newer of that seat's reading and its answer, and the newest among seats with as much room. The check does not refresh a token, spend/reset credits, send inference, reveal seats, or reserve admission. Ordinary target admission still applies and can disagree if conditions change.
- Preferred-return checks use the same endpoint with `provider=claude`. It accepts exact lowercase, numerically versioned Claude wire IDs for Opus, Fable, Mythos, Sonnet and Haiku, and requires a literal SDK effort (`low`, `medium`, `high`, `xhigh`, `max`) explicitly supported for that model in the account's upstream catalog. No missing, default, or guessed effort is attested. An omitted query value returns 400; a well-formed query without proof returns false, zero and null. The same wire ID qualification applies to the opt-in Claude refusal; it neither certifies GPT origin nor changes legacy dispatch or error shape.
- Claude return evidence requires a subscription account the request may use, with a present, unexpired credential and no known auth failure: any account of the ordinary pool for unpinned work, the CVP holders on that model under their own lists with `x-meridian-require: cvp`, and with `x-meridian-profile` that account alone, past the supervisor's exclusions, holds, the weekly reserve and the pool's bench, but never past the user's own exclusion or the account's usage reserve. Both the successful OAuth usage reading and the catalog must come from the currently stored credential; a followed instance's display quota does not prove credential ownership. Governing windows are the account's five-hour and weekly limits plus reported family and exact model windows. An account that reports no five-hour window (20x plans) is governed by its weekly ones; a window Anthropic sent but Meridian could not read still disqualifies it. A clean reading counts on its own for the effective `MERIDIAN_USAGE_CACHE_TTL_MS` (30 seconds by default, bounded to 30 seconds–5 minutes) plus 30 seconds, so proof does not expire before the cache normally refreshes. Clients act only on an `observed_at` of the last 30 seconds, so an account observed within them is named before one with more room and an older reading; among the recent ones, or when none is recent, the most room decides. A later failed read removes that standalone proof. An account that answered work in the last 30 seconds may still use a reading at most five minutes old as context; `observed_at` is the newest qualifying reading or answer. A refusal, or a governed request paid from Extra Usage, since the reading disqualifies the account either way. Mythos retains its exact model entitlement but follows Fable's routing bench and weekly allowance, which Anthropic may report as `seven_day_fable` or `seven_day_overage_included` (included allowance, not purchased Extra Usage). Fable-tier allowance must be observed; a reported unreadable or exhausted governing window, stale evidence, newer governing SDK refusal, routing bench, reserve hold, exclusion, or drawing or unknown Extra Usage disqualifies the account. Unpinned work outside pool routing or under the `immediately` Extra Usage policy, forced routes, a pin or CVP requirement together with a loaner tier, and `api` or `oauth-token` profiles do not qualify. A missing or obsolete catalog may start a bounded account-model read without refreshing credentials; the current request stays unavailable until there is positive evidence. The probe never spends paid credits or sends inference, and reads usage upstream only for pushed access (next item).
- **A no says why.** `available:false` comes with `reason`, one word for the account nearest to a yes; it never says which account that is. From farthest to nearest: `unsupported_request` (a query, header or tier this check does not answer), `pool_routing_off` (unpinned Claude work outside pool routing or under the `immediately` policy), `tier_not_published`, `no_account`, `account_excluded` (kept out by the lists or holds the request meets), `login_unusable`, `account_held_back` (benched, at a reserve, or refusing the model), `model_not_offered` (its catalog lacks the model, effort or plan), `no_room` (a window read as spent), `refused_since_reading`, `usage_unconfirmed` (the reading lacks what a yes needs, such as the account's identity or a governing window), `usage_unread`, `usage_read_failed`, `usage_stale`, `models_unread`. It is for people and logs: a client acts on `available` alone, and reasons may be added.
- **An account signed in by a push answers too.** Nothing polls the usage of an account served on another machine's access, so a question about one starts a background usage read with the pushed bearer, and a later question gets the answer. A read starts whenever no account has an observation younger than 15 seconds that says yes, so the next account is read before the last yes lapses. Judging that by the accounts that merely have a reading once left four instances without an answer for good (2026-12-29): the first reading aged past its 30 seconds, still counted as one, and nothing read again. Each provider reads on its own, one account at a time, the one unread for longest first: a slow or busy provider does not keep the other waiting, and no account is passed over while earlier ones come due again. A Claude question reads one account, and when that reading shows room, the account's model list right after it, so the next question can be answered yes. Until 2026-12-30 each of the two waited for a question of its own, and the second question also read another account's usage: on the NAS both reads together take about 0.5 seconds, but the first yes came 21 to 60 seconds after the first question. A ChatGPT question reads one seat after another until one has room. The same bearer is read again only after two minutes, because the Meridian that owns the login polls the same rate-limited endpoint; reading accounts in turn rather than together is what bridges that interval. These readings and the model catalog read with the bearer are kept under `<profile> (pushed)`, apart from the account's own, and the evidence rules above apply to them unchanged. A client asking every 15 to 30 seconds sees such an account turn positive after the push, and stay so while enough accounts have room: an idle instance asked every 15 seconds needs seven of them, and with fewer says no for the rest of the two minutes.
- A supervisor on a build advertising `managed-exclusion-evidence-v1` can include `routingManagedExclusionEvidence: {version:1,observedAt,reasons}` in its authenticated `PUT /settings/api/routing`. Keys are canonical Claude IDs on the resulting managed exclusion list. Values are `spent`, `usage-reserve`, `weekly-reserve`, `extra-usage`, `loaner-gate`, `unmeasured-loaner` or `unmeasured-loaner-cap`; display reason text is not evidence. `observedAt` is the oldest governing source observation in epoch milliseconds. It counts toward attestation until it is `claudeReadingMaxAgeMs` old (previous item); a supervisor holds the readings it cites to the same limit. It is kept in settings (`routingManagedExclusionEvidence`) and survives a restart, and an exclusion/hold/reserve write without replacement evidence clears it. Explicit `null` also clears it. Invalid and future samples return 400; an out-of-order update returns 409. Partial submissions are accepted. A fully managed-excluded pool can attest `quota_exhausted` only with fresh typed evidence covering every account and at least one account explicitly marked `spent`. Reserve, Extra Usage, loaner, and CVP preservation reasons count toward coverage but cannot establish quota exhaustion on their own. Without complete coverage or a `spent` reason, Meridian does not attest `quota_exhausted`; the separate `managed_pool_blocked` receipt below can still apply. A build advertising `managed-exclusion-cybersec-preserved` also accepts the policy value `cybersec-preserved`: a CVP holder the supervisor keeps out of general work so its allowance stays for cvp work. A preserved account's own usage reset never names the refusal's `reset_at` or its `resets_at` (null), since it reopens nothing. Evidence changes routing only through per-request preservation (`x-meridian-cybersec-preservation`, above): with preservation on a preserved holder stays out of unflagged work, and cvp work, which does not read `routingManagedExcludedProfiles`, is unchanged. A build without the capability rejects the whole payload carrying the value, as it does any unknown value.

- A separate `managed_pool_blocked` receipt, on both providers, certifies routing policy, not quota. It uses the same request binding and is emitted only for plain unpinned pool work when request-effective managed exclusions cover every seat in the nonempty pool, no seat is manually excluded or held, and no inference was dispatched. It can attest without complete, fresh quota evidence; when that evidence covers the pool and includes `spent`, the existing `quota_exhausted` receipt still takes precedence, and for ChatGPT so does a proven `reserve_held`. Of the Claude receipts only this one carries the local response header `x-meridian-route-refusal: 1`; every ChatGPT receipt does. A provider response cannot supply that marker. Warm, forced, pinned, loaner-tier, CVP and restricted work do not get `managed_pool_blocked`, nor does a ChatGPT turn under a fallback model or a budget. For ChatGPT it needs no usage reading, catalog or usable login, and apart from the receipt and the bound `request_id` the body is the refusal an unbound client gets.

## Exact loaner tiers (`main-nowaker` only)

The private fork consumes the collector's positive policy decisions rather than calculating supervisor loaner budgets a second time. An authenticated `GET /settings/api/routing` advertises `loaner-routing-tiers-v1`. Only after seeing it, publish the whole replacement envelope through the existing same-origin `PUT` and existing authority, in the same transaction as any accompanying legacy list or typed evidence write:

```text
routingLoanerTiers: { version: 1, pools: { anthropic?: Pool, openai?: Pool } }
Pool: { observedAt: integer, validUntil: integer, profiles: string[],
        prioritized: string[], unrestricted: string[], relievedBaselineLoanerIds?: string[],
        relievedBaselineReserveIds?: string[] }
```

`profiles` must be the complete configured provider roster of canonical IDs, not aliases or seat strings masquerading as profile IDs. Duplicate IDs or an ambiguous roster fail closed. Both tier arrays are duplicate-free ordered subsets; an empty tier is valid and admits nothing. The optional `relievedBaselineLoanerIds` must be a duplicate-free canonical subset of the union of the two tier arrays and the resulting legacy managed list. It certifies a purely local loaner budget gate, never a hard exclusion or provider refusal; reason prose is never read. A typed hard reason already supplied to Meridian still vetoes relief. A name in the legacy managed list without a matching receipt stays excluded.

Times are epoch milliseconds. `observedAt` is the oldest actual governing observation, never the PUT time; `observedAt <= now < validUntil <= observedAt + 120000`. The publisher additionally sets `validUntil` no later than any relevant reset. The current listener keeps a per-provider observation watermark: equal observations may be retried or narrowed, but not reordered, widened or extended; a cleared pool cannot be put back at its old observation. Invalid payloads are 400; older or widening observations are 409. A rejected PUT does not apply any part of its payload. A successful PUT publishes the entire envelope; omitted pools are withdrawn and `pools: {}` clears both. A legacy write touching routing restrictions without replacement evidence withdraws the tier data, not its watermark; ordering-only updates do not. GET echoes only current, roster-valid pools. This evidence is listener-local and deliberately does not survive restart. The plain managed list and its persistence are unchanged.

An instance holding unexpired access tokens pushed to `/profiles/injected-tokens` serves on another Meridian's logins and advertises `loaner-routing-tiers-relayed-v1`. Its supervisor relays that Meridian's tiers, which are needed most while it cannot be reached. There `validUntil` may be up to eight hours after `observedAt`, about the life of the access tokens relayed with it, and an equal observation may be written again with another list or relief. An older observation is still 409, and every per-attempt check below applies unchanged.

Use `/loaner-tiers/v1` plus the existing paths: `POST /v1/messages`, `/messages`, `/v1/responses`, `/v1/chat/completions`, `/v1/images/generations`, `/v1/images/edits`, and `GET /v1/models`. The header is exactly `x-meridian-loaner-tier: prioritized` or `x-meridian-loaner-tier: unrestricted`; mixing the header with an unprefixed path or omitting it on a supported prefixed path is 400. The existing route guards and authentication still apply via canonical routing; an older instance does not recognize the prefixed generation paths and returns 404. Model discovery uses the existing catalog rather than certifying capacity. There is no plain-URL fallback. Exact-tier work with an explicit pin is refused rather than redirected; ordinary pinned work is unchanged. While a force holds, `unrestricted` work tries the forced Claude profile or ChatGPT seat first, past the supervisor's exclusion, hold and reserve and without needing a published projection, then the rest of the tier; the user's own exclusions and a real refusal still keep it out. `prioritized` work takes no notice of a force.

Both tiers require positive current membership at dispatch and at each retry. Tier relief affects only the legacy supervisor loaner budget: manual exclusions, holds, independent managed exclusions, CVP access and preservation, provider benches, model-specific refusals, quota and reserves still apply. A fresh cached Claude family window at 100% with a known future reset vetoes that family before any refusal has been observed. Fable and Mythos share the Fable allowance (`seven_day_fable` or `seven_day_overage_included`); other families are unaffected, and missing, stale or reset readings do not prove spend. A positive list cannot reopen a warm-only account; it lists work-eligible accounts only. The tier never opens Extra Usage or ChatGPT purchased-credit fallback on a known spent plan. Actual provider model refusals retain their provider shape; a locally blocked exact-tier request responds with 503 `error.code: "loaner_tier_unavailable"` (or the corresponding error on an already opened stream), not a statement that upstream quota is exhausted and never a cross-provider exhaustion receipt.

`prioritized` retains local usage and weekly reserves; `unrestricted` does not apply those request-local budget limits. To lift a legacy managed exclusion solely for a proven usage or weekly reserve, the authenticated publisher supplies `relievedBaselineReserveIds`, a duplicate-free canonical subset of the resulting legacy managed list and the unrestricted list. It must not overlap the prioritized list or `relievedBaselineLoanerIds`. The receipt only applies to unrestricted requests, cannot contradict a stored typed hard exclusion or replace a separate CVP restriction, and equal-time updates cannot add names to it. Provider quota, model refusals, local holds, and paid-use controls are still checked on every attempt. Plain routing is unchanged. A usage reserve written with `strict: true` (capability `usage-reserve-strict-v1`) also holds for `unrestricted`, checked before every attempt and in route availability whatever the lists say, so an account cannot pass it between two writes or on lists relayed hours ago. Only a live force passes it, because a person decided that.

**A strict reserve holds until a recent reading shows room.** An instance that had never read an account treated it as unused: on 2027-01-02 the first warm of each of two reserved seats was served on four companions, although both seats were at their limit. Now `read, and nothing is running` and `never read, or too old` are told apart (`strictReserveHold` in `usageReserve.ts`). A window that has not started is open, otherwise the week could never start. A reading counts for `STRICT_RESERVE_READING_MAX_AGE_MS` (six minutes: a follower's copy is normally up to five old); the account's own answers and limit events count as readings, the zeros assumed after a redeemed reset do not, and neither does a window whose use the reading leaves out. Work that wants such an account has it read first and waits at most `REFUSAL_READ_WAIT_MS`: ordinary, placed, pinned, warm and loaner-tier work, stand-ins, moves and activation, for Claude and ChatGPT, with the account's own login or with pushed access. Nobody waits while a recent reading is there; one older than a minute is renewed in the background. An account is read at most every two minutes this way (a ChatGPT seat of the instance's own with the usual refresh of all its seats, at most every 30 seconds), so after a failed read it stays closed until the next. Without a reading it is passed over, and work that only it could take is refused with `usage_unread`, which invites the same request again; a loaner tier answers its usual 503. Such a refusal never carries a `route_refusal`: nothing proves the pool out of capacity. Keepalive beats follow the same rule. `/health`, `GET /profiles/sessions` and the quota cards do not call an account closed merely because it is unread, since the next request reads it. An account whose usage nothing can read, such as an `oauth-token` profile before its first limit event, stays closed under a strict reserve. Reserves without `strict` are as they were.

The initial generation decision adds `error.reason: "tier_empty"` and `x-meridian-loaner-tier-refusal: tier_empty` to that HTTP 503 only when a fresh, valid projection explicitly lists zero profiles for the requested tier, regardless of the other tier's list. Missing, expired, malformed or roster-mismatched evidence, a nonempty list reduced to zero by hard checks, and refusals on retries (including model fallback) omit both. The marker is local to Meridian; forwarded upstream responses cannot supply it. It is a supervisor-policy result, not a provider exhaustion claim. It lets a client park on, and later check, that exact tier; Meridian does not itself park the client.

For exact-tier readiness, add the single query parameter `loaner_tier=prioritized|unrestricted` to the existing authenticated `GET /profiles/route-availability?provider=claude|chatgpt&model=<wire id>&variant=<wire effort>`. An invalid or repeated selector is 400. The version 1 JSON echoes `loaner_tier` alongside the exact route and adds `valid_until` (epoch milliseconds). A positive response requires a current matching projection, a candidate passing the requested tier's routing checks, and the existing credential-bound plan and exact catalog evidence for that same candidate. `valid_until` is bounded by the tier projection, the usage observation plus 30 seconds (also where a longer usage cache lets a Claude reading prove room for longer, so such a reading answers a tier question with `usage_stale`), each governing quota reset, the credential expiry and the catalog expiry. Incomplete evidence returns `available: false`, `routable_allotment: 0`, `observed_at: null`, `valid_until: null` and a `reason`, not proof that the tier is empty. The answer rests on evidence already in memory. What an account of the tier lacks starts the same background reads as the same question without a tier, within the same limits, and only for accounts the tier may use: until 2026-12-30 it started none, so a quiet instance with pushed access answered every tier question no. The check sends no inference and reserves no admission. It does not positively attest CVP requests or Claude routes lacking the existing local OAuth evidence. Omitting the selector preserves the existing probe.

## Browser sign-in custody

- Claude browser reauthentication and profile creation keep draft PKCE state on the issuing instance. Background link minting, status reads and GET previews do not acquire a restart claim. Explicit POST on the issued confirmation link, or a locally valid completion before the exchange, claims the flow. An admitted exchange holds its claim through credential persistence and, for a profile add, slot publication. The link's waiting TTL does not terminate an exchange already admitted. See [browser login](../../docs/profiles.md#from-the-web-ui-re-authenticate-a-profile-without-a-terminal).
- Browser renewal compares provider account and organization UUIDs, never display names or email. If the token response and profile lookup disagree on a valid UUID, renewal refuses without writing. If neither source supplies a complete pair and there is no conflict, renewal stays on the requested profile. With a fresh pair, the requested profile uses its last recorded pair only when neither an exact credential binding nor a live read identifies its stored bearer, so an expired same-account login can still be renewed. If the requested profile does not match, only a unique alternative with an exact bearer, store and expiry binding or a successful identity read of its current bearer can receive the new grant. This renews only that profile and warns that the requested profile still needs renewal. An alternative's historical record alone neither authorizes rerouting nor contributes to ambiguity. Multiple verified alternatives, or a known requested-account mismatch with no verified alternative, cause renewal to refuse without writing. An unknown requested identity with no verified alternative keeps the write on the requested profile. Profile creation and sign-in outside Meridian's browser renewal are separate operations.
- Browser Add and renewal both offer the provider's registered loopback callback, plus hosted paste. For uncertain browser reachability, only a successful bounded probe of the exact pending flow selects loopback. A configured HTTPS public base lets an operator hook forward the probe and callback from a remote browser's loopback. The existing callback registry owns one relay handle per port, keyed to live flow state; previews do not announce, and expiry, terminal completion and shutdown close the handle when no other flow uses it. Add still publishes a new slot only once the provider exchange has succeeded.
- Claude sign-in lifecycle lines distinguish renewal, Add and CLI, the selected mode and probe decision, and terminal redirect, relay, paste or failure. Drafts do not count. Neither these lines nor the relay hooks include provider codes, state, verifiers, tokens or account email. A native CLI subprocess is reported as delegated because Meridian cannot observe its completion mode.

## Profile catalog

- A companion can learn names and account facts without sharing a sign-in that another Meridian would lose on token rotation. The [version 1 catalog](../../.agents/references/api-contract.md#profile-catalog-v1) explicitly allows only identity, aliases and plan labels/tier metadata. Export uses the stored plan and cached organization and auth-status facts, not a new provider probe; source list order is not exported. Import strips unknown fields and never opens a credential writer or changes provider mode.
- Profile imports merge under a catalog writer lock. The separate `profile-catalog.json` is a versioned, atomic, owner-only snapshot; it is not a credential source. New Claude subscription slots use the existing profile writer and cannot attach an already existing directory. Local profile IDs and existing aliases take precedence over imported aliases. Missing profiles are never cleaned up by import. Cached facts on `/profiles/list` are display fallbacks; they never establish a login, duplicate account, routing capacity or CVP entitlement.
- An account the source has renamed stays one profile here (`profileFormerName.ts`). Pushed access names the account by its present name only, so a second slot would leave the old profile signed out for good. When a former name of an incoming Claude subscription entry is the id of a profile in this machine's `profiles.json`, and the source no longer uses that name for another entry, the import renames that profile as `POST /profiles/rename` does. When both names are already here it joins them: the present name wins, the old profile's folder and history stay, and the slot removed is one that holds nothing but what an auth check leaves. If only the present name has a history, the old profile is the one removed. The former name stays as an alias, and access already pushed for the present name goes on serving. In a join, a supervisor's managed exclusion of the old name is dropped, because through the alias it would close the profile it did not name; the operator's own exclusion follows the alias.
- The import moves no profile that has a login of its own, expired or not, or one that cannot be read or is being renewed; none that `profiles.json` does not define; none whose known account or organization UUID differs; none whose old name two incoming entries claim; and it does not join two profiles that both have a history. Each is reported in `refused` under its old name. Where the account is already here under that name, the new name gets no slot; where the old profile is, or may be, another account, the new name gets one as before. This is also why a read-only instance on pushed access may do it while its rename and remove routes stay refused: no credential is touched.
- ChatGPT catalog rows are not credential-store entries. A real seat with the same `accountUserId` takes the placeholder's place in the list. A connection from an owned placeholder must return that exact seat before the existing OAuth flow stores it. The placeholder does not take part in routing, usage reads or active selection.

## Injected serving access

- [Access token transfer](../../.agents/references/api-contract.md#injected-access-tokens-v1) is deliberately separate from the credential-free catalog. Only direct non-browser loopback requests can export own access or replace the companion's set. The versioned private snapshot is an atomic `0600` file, never a refresh source. The same local-only Claude check governs import, serving, and background maintenance: the stored access credential must be present, have a refresh grant, and not be logged out under the existing lifecycle rule. A rejected grant's unexpired access token still wins. A different grant observed on disk is reconciled with the old history without requiring a list poll. An owned ChatGPT seat blocks injection unless its source reports `requires_reauth` and it has no unexpired access token, or reports `expired`, as a read-only instance does for a token it may not renew; the local seat's auth cooldown does not transfer to the injection. Followed seats and non-auth routing restrictions keep their precedence.
- An expired Claude push is different from a refusal of still-current access. An expired entry does not gate native request routing on a writable process unless a successful credential read establishes that the native access credential is absent. An unknown read does not prove absence; routing uses the same native or opt-in managed custody as with no injection. A read-only process can share the same native credential files; the flag limits what the process may do, not who owns those files. With an expired push it uses native access only when the local check proves an unexpired usable login, otherwise it waits for a push rather than risk an SDK refresh of the shared grant. This decision applies to direct and pool routing and the health routability check. It does not enable background refresh or cache keepalives for injected access. A refused push that has not expired still fences that generation, and usable native precedence over a current injection is unchanged.
- A Claude injection uses a separate stable transcript/config root for its profile and a fresh empty secure-storage root for every SDK attempt. The latter selects a different OAuth/keychain service, and together they prevent the CLI's documented `401` recovery from using the host or profile's own login. The SDK gate publishes no injected bearer in its launch file; it feeds `CLAUDE_CODE_OAUTH_TOKEN` only over the private process pipe. No proactive or 401 exchange takes an injected credential store; cached prompt keepalives do not retain or spend this access.
- Every push gives all accounts a new generation, also those whose bearer did not change. A Claude turn therefore takes the account's current injection right before its child starts, also when a push arrived after the account was chosen. From there on the refusal fence, the replay and the refusal evidence name that generation. An account left without usable pushed access at that point ends the attempt with the retryable `meridian_busy`. The replay after a refusal (next point) takes only the replacement it was given. ChatGPT seats read their access when they dispatch and compare no generation.
- A definite injected Claude 401 fences only the generation that was rejected. Before exposing output or running tools, the request may use a different, unexpired bearer delivered through the existing receiver for the same profile and source. It checks the local snapshot, signals the configured distribution helper with `demand`, and can replay the request once. A helper acknowledgement is not a delivery receipt. No qualifying replacement, a second refusal, or already-visible output or tool work leaves the normal reasoned failure path in charge. Neither a new snapshot ID alone nor a source change authorizes replay.
- **The account's other turns wait for that bearer too.** Anthropic refuses the old access token within seconds of its renewal, so every turn on a companion meets the refusal until the push arrives. Until 2026-12-30 the first one closed the account: on the NAS 15 refusals in 28 hours moved 38 conversations to other accounts, about 21 million tokens to load again, although the new bearer arrived 2 to 57 seconds later. Now the refusal starts one wait per account and bearer in the same step; the account stays in the pool while it runs, and a turn that comes to it waits before its attempt. The wait ends with the new bearer, at once when no helper is configured or the helper fails (five seconds at most), and after 15 seconds in any case. Then the account closes as before: a turn that waited in vain leaves for another account the way the refused turn does, as a login refusal and without a bench. The same bearer is asked for and waited for once; pushed again and refused again, it closes the account without a wait. A refused turn that cannot be replayed still starts the wait, for the others.
- A successful Meridian-owned Claude renewal that durably changes access can signal the same helper with `renewed`. Both operations are bounded and carry no credential data. The helper cannot write the owned credential store or change which source may publish; regeneration by a native writer still relies on the periodic distribution check.
- ChatGPT serving uses a read-through overlay, never the owned store or lease for injected entries. It does not present those entries as inputs to renewal, credential-backed usage polling or reset redemption. A provider auth refusal disables the rejected snapshot entry, not a concurrently received replacement or any local sign-in; a new accepted push clears the refusal. Expired and refused access is not dispatched.

## API key & admin browser sessions

When `MERIDIAN_API_KEY` is configured:

- **Strict API boundary (`requireAuth` / `hasValidApiKey`):** `/v1/*` inference and operational routes (except the admin dashboard's `GET /v1/usage/quota/all` and `POST /v1/usage/quota/reset`), `/messages`, `/metrics`, `/design-login`, `/drain`, `/upstream-reachability`, `/auth/*`, `/antigravity/*`, and standalone Antigravity accept only a matching `x-api-key` or `Authorization: Bearer` header. Admin cookies are never accepted on these routes and never redirect to `/login`.
- **Admin UI & backing API boundary:** The browser pages and their backing APIs under `/telemetry`, `/profiles`, `/plugins`, `/settings`, and `/providers`, plus `/build-status`, `GET /v1/usage/quota/all`, and `POST /v1/usage/quota/reset`, accept either an explicit API-key header or a valid admin session cookie (`meridian_session`). If an explicit key header is supplied, it is authoritative; a wrong header is never rescued by a valid cookie.
- **Fork rollout exceptions:** Browser auth does not extend to credential transfer (`GET /profiles/access-tokens`, `POST /profiles/injected-tokens`) or machine-only automation, even under a browser route prefix. `GET /profiles/route-availability` retains its API-key gate. Credential transfer retains its API-key, direct non-browser loopback, and per-instance token-secret checks. Machine-only routes retain their existing header-auth and route-specific checks, without cookie fallback or login redirects.
- **Opaque revocable sessions (`createAdminSessionStore`):** Each server instance maintains a bounded (256-entry, oldest-evicted when full) in-memory map of SHA-256-hashed random 256-bit tokens bound with a per-process HMAC salt to the active `MERIDIAN_API_KEY`, with a server-enforced 30-day TTL. `POST /logout` revokes the presented session server-side, rotating `MERIDIAN_API_KEY` invalidates prior sessions, and server restart invalidates all prior sessions.
- **CSRF & transport security:** Every cookie-authenticated non-safe request (`POST`/`PUT`/`PATCH`/`DELETE`), as well as `POST /login` and `POST /logout`, must pass strict same-origin validation (`Sec-Fetch-Site === "same-origin"` when present, and matching `Origin` or `Referer`, rejecting cross-site, sibling-port/subdomain `same-site`, opaque `"null"`, or headerless requests with `403`). `Secure` is set when Node receives `https:` or when `Origin`/`Referer` shows a same-host `https:` public origin behind a TLS terminator (`Host` preserved); forwarding headers such as `X-Forwarded-Proto` are never consulted.
- **Safe redirect (`next`):** `/login` restricts `next` to single-leading-slash relative path+query strings, rejecting control characters, backslashes, `//` or dot-normalized protocol-relative paths, non-local origins, and `/login`, `/logout`, and their subpaths, falling back to `/profiles`.

## Known limitations

- A refresh token rotated by another process and given a new deadline in the
  same rotation reads as a new login found on disk. Rotations measured so
  far keep the deadline.
- A refresh Claude Code performs itself is not a Meridian renewal, so it never sets `lastRefreshAt`. An SDK child or explicit `claude auth login` invocation can be identified at spawn; a successful exit or later credential read, hash change or mtime change does not prove that PID performed the write. Outside the guarded store, exact writer attribution requires OS-level write attribution or a receipt from the writer. Meridian does not infer it from timing.
- A withheld model is refused by its name only. A bare alias (`opus`) that the operator pinned to it with `MERIDIAN_DEFAULT_*_MODEL` still runs on it, and so does a Fallback Model or advisor setting that names it.
- Exhaustion and cooldown state is in memory; a restart forgets it.
- A twin benched by a shared-quota refusal and then signed in to another
  account with `claude login` stays benched until that reset, exactly as the
  refused profile itself would; a Meridian sign-in or `/auth/refresh` clears
  it.
- A twin whose access token was renewed after its account was last read is not
  recognized until that record is read again, which happens when something
  polls `/profiles/list` (any open Meridian page does). On an instance with no
  page open, the busy twin has usually renewed, so the request still tries it
  once and hears the same refusal, as it did before.
- **No failover after content streams.** A rate limit arriving after the first
  real SSE frame is relayed to the client instead of failing over —
  deliberately, so a stream the client is consuming is never yanked.
- A followed instance behind `MERIDIAN_API_KEY` always fails the follow poll
  (no credentials are sent) and the follower falls back to its local profile.
- Clients with no session identity bench `[1m]` profile-wide on a rate limit,
  because there is nothing narrower to scope it to.
