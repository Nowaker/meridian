---
id: proxy-core
type: module-design
status: active
title: Proxy core (HTTP orchestration and Claude request path)
parent: architecture
depends-on: [adapters, session, profiles-routing, plugins, antigravity-backend, chatgpt-backend, telemetry-ui]
references: [api-contract]
---

## Responsibility

The server and the default Claude request path:

- `server.ts` — owns the public listener and route registration (it mounts the
  Hono sub-app built in `telemetry/routes.ts`; adapters and `auth` use Hono's
  `Context` type only), backend selection
  (`claude` / `antigravity` / `combined`), request orchestration, SSE
  streaming, health/readiness, settings and operator routes;
- the Claude turn: SDK query options (`query.ts`), model mapping (`models.ts`),
  content normalization and sanitizing, passthrough tool forwarding, replay
  rendering, structured output, idle/stall guards;
- admission and lifecycle: concurrency semaphore, generation admission and the
  `/drain` hold, per-request abort, `sessionTree.ts` subtree cancellation,
  shutdown drain, upstream reachability;
- errors and throttling (`errors.ts`, `retryAfter.ts`, `sseFailureSniff.ts`);
- protocol translation (`openai.ts`, `openaiResponses.ts`) and build
  provenance / update check (`build*.ts`, `updateCheck.ts`, and
  `pluginUpdateCheck.ts` for loaded plugins' npm packages in the same opt-in
  pass — see [`plugins`](plugins/SPEC.md));
- process-level services beside it: settings/config (`src/settings.ts`,
  `src/configDir.ts`, `src/headerSettings.ts`, `src/sameOrigin.ts`), logging,
  MCP tool definitions (`src/mcpTools.ts`) and opt-in crash reporting
  (`src/errorReporting/`, off without a DSN and never changes whether the
  process dies).

## Boundary

- `server.ts` **orchestrates**; route handlers stay thin and delegate to
  extracted modules. New pure logic becomes a new leaf module with unit tests.
- The shared `inflight.ts` loopback guard uses the socket peer address and denies requests carrying [forwarding headers](../../docs/configuration.md#restarting-when-idle) by name alone. A loopback socket peer may be a proxy relaying another client, so header values cannot establish direct access.
- `signInFence.ts` owns the process-local sign-in barrier independently of the generation hold. The worker acquires it before observing sign-in idleness so a new claim cannot slip between observation and restart. The aggregate contains no provider, flow or account identity; see the [operator protocol](../../docs/configuration.md#fencing-sign-ins-before-a-restart).
- Leaf modules (`errors`, `retryAfter`, `toolChanges`, `toolInputJson`, `toolResultLimits`, `compactionNote`, `models`, `tools`,
  `messages`, `profiles`, `profileCli`, `buildInfo`, `updateCheck`,
  `pluginUpdateCheck`, `sseFailureSniff`, `refusal`, `accountLimits`, `loanerExceptions`, `sessionAdmission`, `sessionPlacement`) never import `server.ts`, `session/` or `adapter.ts`;
  `buildInfo`, `retryAfter`, `toolChanges`, `toolInputJson`, `toolResultLimits`, `compactionNote`, `refusal`, `accountLimits`, `loanerExceptions`, `sessionAdmission` are additionally pure.
- `query.ts` builds SDK options **through the adapter interface**, never from
  tool constants directly.
- Meridian attribution headers stay local, including on translated and tool-passthrough requests. Before SDK dispatch, `claudeEgress.ts` removes case-insensitive `x-meridian-*` entries from the effective subprocess `ANTHROPIC_CUSTOM_HEADERS` (one `name: value` per line), preserving unrelated configured headers and profile env.
- Claude Design builds outbound MCP requests from an explicit protocol and upstream-auth header allowlist; it never forwards client-supplied `x-meridian-*` headers.
- No `as any`, `@ts-ignore`, `@ts-expect-error` or empty catch blocks.

The full file-level rules, throttling and cancellation contracts are in
[`architecture`](../../ARCHITECTURE.md) → *Dependency Rules*, *Throttling
Contract*, *Cancellation Contract*; public routes and headers are in
[`api-contract`](../../.agents/references/api-contract.md).

## Decisions

- **A Claude client stop is not an upstream failure.** A request signal or response-body cancellation records one `499 request_cancelled` without an upstream failure event or unclassified refusal. When the SDK throws, the proxy identifies a client stop before joining the child and releasing its transcript lease. A disconnect during that cleanup cannot turn a failure already observed into a client stop. A failure to clean up or fence the transcript still takes its own error path.

- **A model's limits have one source, and the next model works before Meridian knows it.** On 2026-12-21 every OpenCode compaction on Opus 5.6 failed, because something on the way took an id it did not know for a 200k model. Meridian had the same habit in its own code, id by id. `claudeModels.ts` is now the only place that says what a Claude model can do, and no other module names a model version to decide something (`next-claude-model.test.ts` runs an invented next release of every family through each decision and fails on a version named elsewhere). For the model a tier really runs on (`servedClaudeModel`: the request's pin, the profile's or shell's, else the canonical one) the context window is, in this order:
  1. `max_input_tokens` in the account's own model list (`listedAccountModel`). Only the list already in memory counts: no request fetches one or waits for one. An expired list, or one whose later read failed, still answers; signing the profile in again forgets it.
  2. The model's entry in `CLAUDE_MODELS`, found by name and not by spelling (`claudeModelId.ts`: snapshot dates, `[1m]`, provider prefixes and effort suffixes are the same model).
  3. The entry of its nearest relative: the newest known model of its family that is not newer than the model. That is the newest one for a new release, while an unlisted old model never inherits a window it did not have.

  An id of no known family has 200k, or 1M on a `[1m]` tier. With `CLAUDE_CODE_DISABLE_1M_CONTEXT`, and after a refused `[1m]` attempt within the same request, every model has 200k.
- **The list says how large a model's window is, the entry says on which tier.** Accounts list 1,000,000 for Opus 4.6 and Sonnet 4.6 as well, whose plain tier has 200k and whose 1M needs `[1m]` (`longContextTier`; read from 22 accounts on 2026-12-26). Every other 1M model has it on the plain tier too, which is what subagent requests run on, so `MERIDIAN_OPUS_MODEL=opus`, `MERIDIAN_FABLE_MODEL=fable` and `MERIDIAN_1M_CONTEXT_SUPPORT=0` do not shrink those. Between 2026-12-14 and 2026-12-26 Anthropic served 217 plain Opus 5.5 requests of 160k to 988k tokens.
- **Only a model's own entry refuses a request.** `thinkingCompatibilityError` refuses what evidence shows this very model or Claude Code cannot honor (`refusedThinking`). A relative's refusal is not inherited: a wrong guess would block a request Anthropic accepts, and a right one only saves Anthropic saying so. The account's list is no ground either: it calls `thinking.type: enabled` unsupported on Opus 5.5, where Claude Code turns it into adaptive.
- **What a window decides here.** How much history a fresh replay may carry (`replayBudget.ts`) and the optional tool result limits. A window taken too small cuts history that fits and leaves one line saying so; one taken too large is corrected by the overflow retry. The last user message is never cut, so a compaction sent as one message is whole either way.

- **Advertise Opus and Sonnet 5.6 as explicit native 1M models.** Both are
  subject to the existing context opt-out; bare `opus` and `sonnet` aliases
  stay on 5.5. Both `server.ts` and `buildQueryOptions` share
  `thinkingCompatibilityError` in `haikuCompatibility.ts`, rejecting disabled or
  manual thinking before SDK dispatch for these adaptive-only models rather than
  silently changing the requested behaviour. Sonnet 5.6 list pricing uses its
  0.05× cache read rate ($0.10/MTok) instead of Sonnet 5.5's 0.10× rate.

- **Build provenance reads never refresh the checkout's Git index on disk.** Git status still detects staged and working-tree changes, but a killed provenance reader cannot leave an optional index lock behind for other Git operations.

- **Checkpoint resumes retain a single trailing tool reminder.** Claude Code,
  Oh My Pi, OpenCode, and LiteLLM can send a final text `system` message after
  tool results. With a validated history prefix and one echo of the exact
  pending tool IDs, the SDK receives the results followed by the reminder as
  ordinary user text. Changed history or an incomplete batch still requires
  fresh replay.

- **Streaming failure events describe unrecovered turns.** After SDK error
  classification, a usable captured/uncaptured tool handoff or capped-turn
  truncation logs `upstream.completed` with the normal streaming fields plus
  `sdkTermination` and `recovery` (`tool_use`, `tool_use_uncaptured`, or
  `max_tokens`), not `upstream.failed` / `proxy.anthropic.error`. Other exits,
  including failed recovery publication, retain both failure events exactly
  once with their original classification and stderr. This changes no recovery,
  telemetry, idle-streak or wire behavior. See
  [exit audit and live log evidence](../../docs/maintenance/PASSTHROUGH_HANDOFF_LOGGING.md).

- **CLI-rejected unparseable tool JSON under `maxTurns=1` surfaces a retryable
  502 `api_error` without leaking the turn-cap string.** When a single-turn
  passthrough query fails with `max_turns` and zero captured calls, and every
  tool call was explicitly rejected by CLI dispatch (matched by exact ID and
  resolved name, at least one with `InputValidationError: … could not be parsed
  as JSON`), Meridian keeps the error path (preserving the #552 invariant that
  an already-streamed broken `tool_use` block is never authorized as `tool_use`
  or masked behind `max_tokens`), keeps the `uncaptured_veto=incomplete_json`
  diagnostic on streaming turns (refusing `unclosed`/`unforwarded` blocks), and
  abandons any unpublished fork so the prior session mapping stays intact.
  When the error would otherwise fall through to the default 500 `api_error`,
  both streaming and non-streaming replace the raw `Reached maximum number of
  turns (1)` error and subprocess stderr with a retryable 502 `api_error`
  naming the rejected tool(s). Global auth, billing, rate-limit,
  context-overflow, and CLI-version classifications retain precedence, and
  `MERIDIAN_PASSTHROUGH_UNCAPTURED_TOOL_RECOVERY=0` keeps the kill-switch
  behavior unchanged.

- **Externally stopped Claude Code processes are transient.** SDK exits 143
  (SIGTERM) and 137 (SIGKILL), including the SDK's null-code `terminated by
  signal SIGTERM/SIGKILL` form, return 503 `api_error` with “Service temporarily
  unavailable” and retry advice, not login advice. A null-code signal name
  comes only from the SDK text before `Subprocess stderr:`, never quoted stderr.
  Earlier global auth, entitlement, quota and request-error classification
  keeps precedence. This
  does not enable account failover.
  Shutdown still drains admitted work before its deadline; deadline expiry
  force-closes sockets rather than promising delivery of an SSE error. See
  [signal/drain evidence](../../docs/maintenance/SIGNAL_EXIT_TRANSIENT.md).

- **Terminal OAuth refusal.** The SDK boundary recognizes the thrown `Claude Code returned an error result: ` followed by one of Claude Code's dead-login sentences, before stderr is appended (`claudeSdkOAuthRefusal.ts`). Wordings Meridian can answer with a renewal of its own (`isExpiredTokenError`) are renewed first and count only when that fails. It does not infer this decision from stderr, from a sentence quoted in other text, or from a refusal about permission, organization or client; a credential precheck counts only when the stored login is proven dead. For pushed access, it first offers the rejected generation to the existing one-shot replacement path. If no safe replacement is used, the refusal remains available to priority routing, subject to the existing no-replay exposure barrier. See [profile routing](./profiles-routing.spec.md).

- **Every error envelope is built with its recovery.** `errorEnvelope` and `errorFrame` (`refusal.ts`) require `recovery`, and `refusal-producers.test.ts` fails on any error literal without one outside the management routes it names. The meaning of the field is in [profile routing](./profiles-routing.spec.md). Errors nothing else handled answer JSON 500 `api_error` in the route's envelope instead of plain text.

- **OpenAI Responses (`/v1/responses`) for Codex** is pure translation
  forwarded in-process to `/v1/messages`, reusing auth, model mapping, sessions
  and the tool loop.
  - The Claude translation path rejects malformed JSON before forwarding. It matches the Messages 400 status, `invalid_request_error` type and `Request body must be valid JSON` message, but uses the OpenAI `{"error":{"type":...,"message":...,"code":null}}` envelope. Bodies must be JSON objects. A non-null `input` must be a string or array, and a non-null `tools` field must be an array. Shape errors use the same 400 envelope and are rejected before SDK dispatch.
  - A turn that fails after its headers ends with `response.failed` carrying the error and its recovery, not with `response.incomplete`, which Codex reads as a truncated answer.
  - Only developer messages **before** the conversation starts fold into
    `system`; later ones stay in history, because rewriting `system` invalidated
    the whole prompt cache (observed 14/14 collapses).
  - Incoming reasoning items are dropped; when reasoning is requested an empty
    placeholder reasoning item is emitted, because Codex 0.144 hangs without
    one. Cross-turn thinking comes from SDK session resume, one session per
    Codex thread: turn metadata comes from the `x-codex-turn-metadata` header,
    else the body's `client_metadata`; the key is its `thread_id`, else
    `prompt_cache_key`. Spawned subagent threads (which inherit the parent's
    `prompt_cache_key`) and side requests such as `compact` or `title` get
    keys of their own, because keying them on the thread alone made them
    rewrite the live conversation's session.
  - A mid-stream upstream error emits `response.failed` so Codex does not hang.
  - Codex is a tool-driving client, so this path always runs in passthrough.
- **OpenAI Chat Completions:** unkeyed clients get prior turns packed into one
  history block (full history every turn would otherwise read as undo or
  divergence); clients with a recognized session key keep real history so
  lineage can resume.
  - Malformed JSON and non-object bodies receive HTTP 400 before translation
    or SDK dispatch. The route uses its existing Anthropic-shaped
    `invalid_request_error` envelope for these input errors.
  - Content parts map to Claude blocks: `text` and assistant `refusal` to
    text, data-URL `image_url` to image, a base64 PDF data URL in `file` to
    document, through the same `parseDataUrlImage` / `parseDataUrlPdf` the
    Responses adapter uses. In user, assistant and tool messages a part that
    cannot be delivered (remote image URL, `file_id`, another file type,
    `input_audio`, an unknown type) becomes a bracketed omission note, never a
    silent drop (#1482): a dropped part let the request succeed while Claude
    never saw the input and nothing said so. System messages are flattened to
    text. Packed history renders an earlier turn's images and documents as
    `[Image attached]` / `[Document attached]`, so unkeyed, only the latest
    turn's media reaches the model (media nested in a packed tool result is
    still dropped).
  - `tool_choice` maps to Anthropic's shape only when translated `tools` is
    non-empty (#1666): `"auto"` → `{ type: "auto" }`, `"required"` →
    `{ type: "any" }`, and `{ type: "function", function: { name } }`
    (non-empty string name) → `{ type: "tool", name }` (enabling
    forced-single-tool capture on `/v1/messages`). `"none"`, unknown or
    malformed values, and requests without tools leave `tool_choice` unset.
  - Packed requests neither look up nor publish a fingerprint mapping. Their
    translated first user message can be the latest turn shared by otherwise
    unrelated conversations. An echoed tool-call ID still derives a key for
    later rounds that preserve full history.
- **Explicit Claude versions disable refusal model switching.** The existing
  per-request family pin also sets `CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK=1`
  for recognized versioned Claude IDs. Native refusal fallback can otherwise
  change the model after initial alias resolution. Bare aliases keep their
  inherited behavior: Claude Code 2.1.354 answers a refusal of `opus` from an
  older model (`claude-opus-4-8` for Opus 5.5), and the client is not told.
  None reaches Meridian today: of 245,009 Claude requests on mini from
  2026-12-22 to 2026-12-28, none named a bare alias. A client that starts
  sending them needs the same switch for aliases. Refusals and same-model
  refusal retries are unchanged; an independently configured SDK
  `fallbackModel` remains outside this switch.
- **Per-model 1M override.** `[1m]` stays the default for Opus and Fable;
  `MERIDIAN_OPUS_MODEL=opus` / `MERIDIAN_FABLE_MODEL=fable` opt a tier out
  (Mythos follows Fable). Values are normalized; an unrecognized value warns
  once and keeps the default, because with Extra Usage enabled a silent 1M
  choice is silently billed. A generic multi-tier switch was rejected.
- **Mid-conversation tool changes (`toolChanges.ts`, beta
  `inline-tools-2026-09-15`).** Only `role: "system"` array entries are
  inspected, without mutating `body.tools` or `body.messages` (so lineage and
  SDK UUID mappings stay intact). Valid `tool_addition` blocks require
  `tool: { type: "tool_definition", definition }` with a trimmed non-empty
  `name`, optional string `description`, and `input_schema` object with
  `type: "object"` (optional record `properties` and string-array `required`).
  Valid `tool_removal` blocks require `tool: { type: "tool_reference", name }`
  with a trimmed non-empty `name`; malformed wrappers and blocks in
  `user`/`assistant` messages are ignored without changing the tool list.
  `server.ts` folds changes **after** `sessionToolCache` recovery/inheritance
  restoration so removing every tool on a continued session clears the set
  without resurrecting cached tools, and omitting `tools` with a
  `tool_addition` preserves cached tools and folds the addition on top.
- **Passthrough tool sets are shared by content, and built sets are bounded
  by count, not by session.** Sessions sending identical tools share one built
  definition set (#1410) and one raw tool list (#1444), found through
  process-wide indexes keyed by a digest of the exact bytes (tool, key and
  schema property order included). Shared values are read-only; each query
  still builds its own MCP server from them.
  - *Raw lists* are indexed by `WeakRef`, so the session tool cache alone
    bounds them (about 80 KiB of extra heap per session after sharing).
  - *Built sets* are kept in a process-wide LRU of the 16 most recently used
    distinct sets (`RECENT_DEFINITION_SETS`); the per-session MCP cache holds
    the tool-set key (names and schemas) and the build inputs, with the
    content-shared raw list, never the built set. Until 2026-12-22 each session
    entry held its built set, so the 1,000-entry session cache kept one set per
    distinct tool list it had seen. A fleet's OpenCode sessions send many
    distinct lists (each project brings its own MCP servers and skills: 214
    sessions and 43 distinct tool counts in a day on mini), one 400-tool set is
    about 20-25 MiB, and mini's Meridian grew from 0.7 GB to 5.6 GB in a day.
    Measured through the whole server with a mocked SDK and the 230-tool
    fixture made distinct per session: 40 sessions held +523 MiB before (13 MiB
    each, still rising), +224 MiB after (flat once 16 sets are held).
  - A turn whose tools differ from the session's only in descriptions or
    order keeps the session's definitions, as before. A set dropped from the
    LRU is rebuilt on its next use from the session's stored inputs, so it
    advertises exactly what the evicted set did (about 30 ms for 230 tools).
    A running query keeps its set alive until it ends.
- **A client that defers tools is never auto-deferred; one that also brings
  its own `ToolSearch` gets the only search path.** The session pin holds the
  auto-defer answer (#861), so a threshold crossing cannot flip the tool
  block, `ENABLE_TOOL_SEARCH` or `maxTurns` mid-session. With a client
  `ToolSearch` (Claude Code): eager tools stay registered, a deferred tool
  joins them eagerly once referenced, unreferenced ones stay unregistered,
  Meridian adds no inner ToolSearch, `tool_reference` blocks reach the model
  as text naming the registered tool (a copied client name is undispatchable,
  #1107), and each discovery re-primes the prompt cache by changing the
  registered set. Other client-deferral keeps the inner ToolSearch and maps
  `tool_reference` names to the registered names at a checkpoint.
- **A search call under the client prefix is the SDK's when Meridian owns the
  search.** On fresh passthrough SDK queries (including fresh replays), when attachments are suppressed and the included client system prompt has one valid standalone `<deferred_tools>` JSON catalog covering every deferred tool by exact, unaliased name, the note gives only the runtime prefix and the native `ToolSearch` selector `select:<prefixed-name>`. Missing, hidden, partial or ambiguous catalogs and aliased names retain the full list. Native resumes and forks keep the legacy option text to avoid rewriting existing context. The legacy note lists `mcp__oc__*` names, and a model can
  call `mcp__oc__ToolSearch`. With deferred tools and no client tool behind
  that name, it is filtered like the bare `ToolSearch` and never arms the
  early-stop tracker, so the CLI's refusal stays inside the SDK and the model
  retries with the real search. Known limit, the same as for the bare name: a
  turn whose budget runs out on repeated refusals ends as a max-turns error.
- **JSON passthrough groups assistant fragments by model-response identity.**
  One response can arrive as separate SDK assistant fragments for parallel
  calls. Counting fragments as turns dropped later CLI-refused calls: those
  calls never reached the PreToolUse hook, so the captured-call merge could
  not restore them. Once a fragment adds a `tool_use` to the JSON response,
  accept later content and stop reasons only when their nonempty Anthropic
  `message.id` matches that first tool-bearing response. Missing, empty or
  different IDs fail closed for the entire later fragment, including text,
  thinking and new calls. Tracker growth, settlement, its kill switch and SDK
  fragment UUIDs do not prove response membership.
  - The client assistant UUID follows the same response once a client-forwarded
    call is visible, including clearing it for an accepted UUID-less fragment.
    Internal tools such as `StructuredOutput` do not freeze this map: a schema
    retry must still record the successful attempt's UUID.
  - Same-response refused batches preserve IDs, inputs and order, matching SSE.
    Hidden digest content, stop reasons and UUIDs stay internal. This changes
    neither SSE delivery, checkpoint eligibility nor max-turns error recovery.
    HTTP regressions are in `passthrough-early-stop-integration.test.ts`.
  - When `tool_choice` forces a single tool (`type: "tool"` or
    `disable_parallel_tool_use: true`), the JSON merge caps the response to
    the first non-dropped `tool_use` block even when overflow calls skipped
    the PreToolUse hook (such as CLI-refused parallel calls), removes any
    dropped IDs from `capturedToolUses`, and marks the turn as a
    forced-single overflow so its diverging SDK transcript is not stored for
    resume. Omitted captured `tool_use` blocks are inserted at their
    first-seen causal position (`content_block_start`, `PreToolUse` capture,
    or assistant fragment arrival) relative to existing `tool_use` blocks
    rather than appended at the tail, so a later refused call present in
    `contentBlocks` cannot displace an earlier omitted captured call.
- **Fast mode runs when the request asks for it, and what ran is what the answer says** (owner-requested 2026-12-26; `fastMode.ts`). Until then a body's `speed: "fast"` was dropped without a trace, while clients priced the turn as fast.
  - Every query carries an explicit `fastMode` flag setting: `true` only when that request's body has `speed: "fast"` and the model it is served on has fast mode on Anthropic's API (`fastMode` on its own entry in `claudeModels.ts`: Fable 5.2, Mythos 5.2, Opus 5.5, Opus 5). A conversation's next request without it is back at standard speed, and a cache keepalive beat never runs fast. Claude Code adds the beta header itself.
  - A model without fast mode runs at standard speed, not an error, and so does one without an entry yet: relatives do not inherit it. The list is ours because Claude Code still sends fast for Opus 4.8, which Anthropic refuses since 2026-11-30.
  - Subscription accounts pay for fast mode only from usage credits. Meridian neither checks for credits nor routes by them: Claude Code repeats a refused fast request at standard speed within the same query, so an account without credits answers at standard speed. The refusal is a 429 "Usage credits are required for fast mode." or a 400 "Fast mode is not enabled for your organization." and costs about 0.3 s per turn; the repeat reads the prompt cache as before (measured on real accounts 2026-12-26). The refused attempt stays inside Claude Code: it reports no rate-limit event for it, whatever window the refusal names, so nothing marks the account spent and the pool keeps it (`scripts/e2e-fast-mode-refused.mjs`, real CLI, loopback API).
  - The effective speed comes only from the answer's `usage.speed`, which reaches the client in `message_start` (streaming) and `usage` (JSON). `fast_mode_state` is not used: it stays `on` for a turn that was refused in fast mode and repeated. Telemetry keeps both speeds, `requestedSpeed` also for models without fast mode, and the cost estimate follows the effective one.
  - A ChatGPT row records only the speed asked for: `fast` for a `service_tier` of `priority` (the older name) or `fast` in the body sent on, `standard` for an explicit `default`, nothing for `auto`, `flex`, `ultrafast` or no tier. It never has an effective speed. With a ChatGPT sign-in the answer ends in `service_tier: "default"` whatever was asked (11 models, 2026-12-27), also on `gpt-6.1-sol` and `gpt-6.2-sol` turns that wrote 1.32 and 1.21 times as fast in five alternating pairs each, and [OpenAI says](https://github.com/openai/codex/issues/14204#issuecomment-4033184620) the field does not tell there. Recording it would call those turns standard.
  - `bundled-cli-fast-mode.test.ts` checks these Claude Code facts against the bundled CLI on a loopback API; `proxy-fast-mode.test.ts` covers the HTTP path.
- **Transcript retention is opt-in and delegated to Claude Code (#1261,
  owner decision 2026-10-27).** Meridian's empty `settingSources` (#490/#634)
  also skips Claude Code's retention cleanup, so transcripts Meridian's own GC
  no longer tracks accumulate. `MERIDIAN_TRANSCRIPT_RETENTION_DAYS` /
  `transcriptRetentionDays` (1-3650; env `0` pins off) pass `cleanupPeriodDays`
  as a flag setting to request children; unset passes nothing, so an
  unconfigured instance sends exactly what it did before. `0` is never sent:
  Claude Code validates the key as a positive integer and older versions read
  `0` as "write no transcripts".
  - *Why opt-in:* the cleanup deletes every file of its kind older than the
    period in the whole config directory (file history, plans, tasks, uploads,
    shell snapshots, debug logs, backups…), by mtime only. That is a
    data-deletion choice for the operator.
  - *Transcripts Meridian still needs survive it.* Before a child whose
    cleanup is due (`.last-cleanup` a day old) starts, every transcript the
    session store maps or a request has pinned in that root, and that the
    cleanup could reach, gets a current mtime, its sidecar directory included
    (`transcriptSweep.ts` → `protectPinnedTranscripts`). Files are found by
    session id under `projects/`; roots are compared after resolving
    symlinks. If any pinned file cannot be read or touched (other than being
    gone), the request child runs without a period and the idle sweep skips
    the root, so the cleanup never runs unprotected. Cost: one walk of
    `projects/` per root per day, at most once an hour.
  - *Idle sweep* (`transcriptSweep.ts`, only where retention is on). The
    cleanup runs only inside a CLI process, so a root that serves no requests,
    or only requests shorter than ~5 s, is never cleaned. Every three hours
    (`MERIDIAN_TRANSCRIPT_SWEEP_INTERVAL_MS`, `0` off) Meridian starts one
    promptless, network-less CLI process per due root, one root at a time, and
    stops it once `.last-cleanup` advances (10-minute cap). Its custody:
    - the child runs on the same gated path as a request (SDK process gate,
      close-and-join) without the stall guard or reachability tracking, and
      takes only a free SDK permit that leaves one for a client turn;
    - the permit is released only once the exact process is joined; a child
      that outlives the join budget keeps it until it does exit;
    - `close()` stops the child before draining and joins it before the
      backend closes, so it never succeeds with the child alive (past the
      shutdown deadline it rejects with ownership retained);
    - the root is reserved before its login is read and kept until the join;
      request admission refuses the reservation while a request runs there and
      preempts it when one arrives, so the child is stopped, never started;
    - every outbound connection goes to a loopback proxy that refuses it, a
      login due for refresh within 30 minutes is skipped, and
      `MERIDIAN_CREDENTIALS_READONLY` starts nothing;
    - an instance under `MERIDIAN_FOLLOW_ACTIVE` sweeps nothing: it shares
      the followed instance's directories, whose pins live in that store;
    - the stored login is compared before and after; a login that is usable
      and expires no earlier afterwards was renewed elsewhere (the child has
      no network) and is logged, any other change stops the sweep until
      restart.
    The sweep is internal: neither `ProxyServer` nor `ProxyInstance` carries
    it (`proxy-server-no-transcript-sweep` test); `startProxyServer` finds it
    in a module-level `WeakMap`, so embedders using `createProxyServer().app`
    get none.
  - Settings writes are same-origin only (`transcriptRetentionSettings.ts`).
- **`max_tokens` is not enforced by default:** the Agent SDK exposes no output
  cap, and the CLI's cap counts thinking plus text, so an answer-sized cap can
  leave no room for an answer. `MERIDIAN_ENFORCE_MAX_TOKENS=1` honors it exactly.
- **Per-request cache lifetime** (`cacheTtl.ts`, #1618).
  On the three Claude generation routes, `x-meridian-cache-ttl: 5m` sets
  `FORCE_PROMPT_CACHING_5M=1` on that request's Claude Code subprocess.
  Auxiliary requests retain their existing pin, except a side-call fork over
  a conversation whose durable mapping was last used more than an hour ago
  (`PROMPT_CACHE_TTL_MS`, logged `auxiliary=fork:cold`).
  - *Cold fork.* Such a fork finds the conversation's one-hour cache expired
    and writes the whole history. Written at five minutes, that entry did not
    serve the conversation's next turn, which looks it up at the one-hour
    tier and wrote the history again (2026-12-02, `opus[1m]` on Max: 33k
    rewritten; evidence `omp-cold-fork-cache-tier-20261202`). At the CLI's
    default tier the next turn reads it. A warm fork writes only its own
    tail, which no later turn reads, so it keeps the cheaper pin. The age is
    the durable mapping's `lastUsedAt`, which only a published turn moves:
    further side calls before the next turn, or a conversation a keepalive
    kept warm, also count as cold and write their small tail at the default
    tier. The pin is dropped only once the fork is certain to resume; a fork
    turned into a fresh replay, before or after the SDK starts, keeps it.
  - Interactive and short-lived batch callers can share a Claude profile
    while choosing the cache write tier that fits each workload. The
    override follows the request through translation and profile failover.
  - The token `5m` is case-insensitive. Surrounding whitespace is ignored.
    Absent or blank uses the CLI default. Other values get a 400 before
    generation.
  - Existing entries retain their lifetime. A turn that makes a five-minute
    write stops keepalive tracking for its session.
- **Prompt-cache keepalive** (#1193, contributed by @XInTheDark, redesigned
  with the owner 2026-10-26; `cacheKeepalive.ts` schedules, pure;
  `cacheKeepaliveRunner.ts` sends one beat).
  - *Measured TTL.* On the owner's Max account through the Agent SDK, turn 1
    wrote 42,663 tokens to the one-hour tier (`ephemeral_1h_input_tokens`,
    `ephemeral_5m_input_tokens: 0`) and turn 2, after 7 idle minutes, read all
    of them from cache (evidence `1193-cache-ttl-20261026`). The contributor's
    five-minute model therefore beat subscription sessions twelve times an
    hour for nothing; the benefit is only for idles longer than an hour.
  - *Operator switch, no header.* Off by default; `MERIDIAN_CACHE_KEEPALIVE`
    (wins) or the `cacheKeepalive` setting, re-read per turn and per tick. A
    beat is billed background traffic, so the operator decides; the
    contributor's `x-meridian-cache-keepalive` header was dropped rather than
    added to the public contract.
  - *A supervisor's default is a field of its own* (`cacheKeepaliveSettings.ts`).
    A program that runs many instances writes its default again and again.
    Under one key it would either undo a person's choice or could not tell it
    from its own. So a person's `cacheKeepalive` outranks
    `cacheKeepaliveSupervisor`, and the route shows both.
  - *Eligibility from usage.* Only a real turn of a keyed passthrough session
    on a `claude-max` profile is tracked, and only while its latest turn wrote
    the one-hour tier (any five-minute write, no tier breakdown, or a failed
    turn stops tracking; a pure cache read keeps the current period). A
    five-minute prefix would expire long before a beat.
  - *55 minutes, 3 beats.* One beat 55 minutes after the latest real turn
    started, and 55 minutes after each reached beat: five minutes of margin
    under the hour for tick jitter (10 s), the 15 s settle after a new
    mapping, a retry, and SDK start-up. At most three per idle period (≈3 h;
    `MERIDIAN_CACHE_KEEPALIVE_MAX_BEATS` changes it) bounds the cost of a session that never comes back. A real turn ends the
    period (and no beat runs while one is running); auxiliary/independent
    requests never touch the schedule.
  - *What is kept is plain data.* A recipe outlives its request by hours. A
    function made in the request handler keeps the handler's whole scope
    alive, and with it the client's body and the prompt; two such functions
    held every tracked session's last request, which came to 3.6 GB on an
    instance with some 180 conversations. So a recipe holds the inputs of the
    client tools and the request as the exclusion lists see it, and the beat
    builds the server and asks the lists itself. The built tool definitions
    stay bounded by count that way too.
    `keepalive-request-memory.test.ts` checks that a finished request is
    garbage while its session is tracked, for Claude and ChatGPT.
  - *Main conversations only.* Subagent and one-shot requests (OpenCode's
    title and summary, delegated children) are never tracked: the live A/B
    showed OpenCode's title request keyed apart and carrying the full prefix,
    so a beat on it cost as much as the useful one for a conversation never
    resumed. They do not forget the key either, because an older V2 plugin
    sends compaction as a subagent source under the primary key.
  - *Measured* (2026-10-27, OpenCode 1.18.34, Sonnet 5.5, Max account, ~90k
    token unique prefix, 65 min idle): without keepalive the next turn
    rewrote 86,385 tokens; with it, one beat at 55.3 min read 90,018 and the
    next turn read 90,018 and wrote 340, about 89% cheaper in input-token
    equivalents net of the beat.
  - *Client mode* (deploy-only). `MERIDIAN_CACHE_KEEPALIVE=client` tracks the
    same sessions but starts no beat on its own; `POST
    /v1/sessions/:key/cache-beat` runs one now and answers with its outcome.
    Only the operator chooses this mode; otherwise the endpoint answers
    `disabled`. A client that knows whether its user is coming back picks the
    time, within the same per-period cap (`MERIDIAN_CACHE_KEEPALIVE_MAX_BEATS`,
    default 3) and no sooner than 20 minutes after the latest turn or beat;
    eligibility, the account rules, the in-flight cap and "never refresh an
    expired prefix" still apply. The key must match the session key exactly.
  - *Never on someone's money or an exhausted window.* No beat on API-key or
    token profiles, while any live window reports `isUsingOverage`, a
    rejected or fully used window, priority cooldown, a spent refusal, or a
    `[1m]` bench for the session's model, nor while the account is closed to the
    session's own work (profiles-routing spec). A beat always uses the profile the
    mapping was published under (the mapping key is profile-scoped) and never
    routes or fails over; a blocked beat retries 30 s later.
  - *Same lifecycle as a turn.* Beats run through `runGatedSdkQuery`, the
    gated, joined core of `runSdkQueryAttempt`: process gate, close and join,
    permit released only after the join. A beat takes no writer lease (it
    writes nothing and must not refuse a real turn on the same transcript);
    it pins the source transcript against GC until joined. Beats count in
    `getInFlightCount`, `beginDrain` aborts them, and `closeBackend` waits for
    them, so no CLI child is orphaned.
  - *Never ahead of real turns.* A beat takes an SDK permit only with
    `tryAcquire(1)`: never queued, never ahead of a waiter, never the last free
    permit; otherwise it is skipped and retried. A global in-flight cap
    (default 1, at most 2) bounds beats across sessions.
  - *Read-only.* `forkSession: true`, `persistSession: false`, `maxTurns: 1`,
    `DISABLE_AUTO_COMPACT`, stopped at `message_start`: no transcript, mapping
    or lineage change. A beat that read nothing (cache already gone) or wrote
    the five-minute tier stops tracking instead of paying again.
  - *The tier is a fact of the request upstream received.* A turn's tier is
    read from the usage it reported, whatever ended it: a tool-boundary stop
    (the single-turn cap's `max_turns`, the single-step abort) keeps the
    session tracked, since an agent waiting at a tool call is the main case.
    Only a client abort drops tracking. It usually evicts the session too; a
    session it keeps behind the interrupted-turn check (see `session` →
    *Interrupted turns*) stays untracked until a later turn writes the
    one-hour tier.
- **Opt-in client tool result bounds (`toolResultLimits.ts`).** Disabled by
  default when `MERIDIAN_MAX_TOOL_RESULT_PCT`, `MERIDIAN_MAX_TURN_RESULTS_PCT`,
  and `MERIDIAN_MAX_TOOL_RESULT_BYTES` are unset (`0` or non-numeric/negative
  values leave a bound at `Infinity`). When enabled, every turn (partitioned by
  `assistant` messages so fresh replays enforce the exact same per-result and
  per-turn allowances on historical turns as on live turns while giving each
  turn its own full budget) charges UTF-8 bytes of BOTH text and non-text/media
  blocks (plus emitted notices) against the turn allowance (tokens estimated at
  2 bytes each). Any result exceeding its per-result limit or remaining turn
  budget has its entire `tool_result.content` replaced with a code-point/UTF-8-safe
  bounded `is_error` notice (`sliceUtf8Safe`) sizing at most the remaining
  budget. Every primary-attempt cut (live or historical) emits out-of-band
  `x-meridian-tool-results-withheld`, `x-meridian-tool-results-withheld-live`,
  and `x-meridian-tool-results-withheld-tools` response headers on
  `/v1/messages`, `/v1/chat/completions`, and `/v1/responses` (JSON and SSE)
  without mutating assistant prose; fallback-replay cuts are logged as
  `session.tool_result_withheld`. Inline assistant `[meridian] Withheld …` notes
  are opt-in (`MERIDIAN_TOOL_RESULT_NOTE=1`, overridden off by
  `MERIDIAN_NO_TOOL_RESULT_NOTE=1`), emitted only for live-turn cuts by
  prepending to the first real non-empty assistant text block, and suppressed on
  structured output (including `/v1/responses` `text.format` and
  `/v1/chat/completions` `response_format` alongside tools), auxiliary/keyless
  one-shots (e.g. Zed title/summary via `adapter.isAuxiliaryRequest`),
  tool-only turns, and silent/empty turns. For every resumed delta (including
  append-only tool-result continuations, consecutive user messages, single-echo
  or alternating `[assistant A, user A, assistant B, user B]` checkpoint
  resumes, and tool-result undos), `capClientToolResults` runs on the
  uncoalesced delta seeded by `priorSameTurnPrefix` BEFORE
  `coalesceCompleteToolResultContinuation` collapses tool-call echoes, so every
  resumed path and fresh/fallback replay apply identical assistant-partition
  turn budgets. The cap runs once per request on the
  prompt messages before replay budgeting and lineage-neutral rendering, and
  inside `runFallbackReplay` for fallback replays; lineage and SDK UUID mappings
  retain the client's original messages.
- **Compaction observability and opt-in notes (`compactionNote.ts`).** Every
  SDK `system`/`compact_boundary` message is logged (`context_compacted` in
  `/telemetry/logs`, `session.context_compacted` in structured logs) and exposed
  on non-stream JSON responses (`/v1/messages`, `/v1/chat/completions`, and
  `/v1/responses`) via out-of-band `x-meridian-context-compacted` and
  `x-meridian-context-compacted-trigger` headers (SSE HTTP headers flush before
  in-turn compaction arrives). Inline `[meridian] Claude Code compacted …`
  assistant notes are **opt-in and disabled by default** (`MERIDIAN_COMPACTION_NOTE=1`,
  overridden off by `MERIDIAN_NO_COMPACTION_NOTE=1`). When opted in, notes
  inject cleanly before the first real non-empty `text_delta` (or first real
  text block non-stream), inside a clean closed trailing text block on a
  pure-prose stream (`openClientBlocks.size === 0`), or as the turn's answer on
  a compaction-only turn (such as manual `/compact`) — never nested inside open
  SSE blocks and suppressed on tool-only turns, auxiliary/keyless requests (e.g.
  Zed title/summary via `adapter.isAuxiliaryRequest`), and structured outputs
  (including `/v1/responses` `text.format` and `/v1/chat/completions`
  `response_format` alongside tools). Non-stream and unstreamed-envelope
  responses observe the full turn before writing, so `result.is_error` and
  `stop_reason: "refusal"` suppress all compaction notes even when assistant text
  is present; on live SSE streams, `result.is_error` and `stop_reason: "refusal"`
  suppress unemitted, compaction-only, trailing, and subsequent notes (a note
  already flushed before streamed `text_delta` cannot be retracted retroactively).

- **Debug capture stops at the provider boundary, not before it.** A request
  carrying `x-meridian-debug: capture` takes the normal path: session and
  lineage handling, transforms, injections, tool and context shaping, account
  routing and model mapping. Only the send is replaced. On Claude the bundled
  CLI still builds the final body, so it runs for real against a per-attempt
  recorder (`debugCapture.ts`): an HTTPS server on a private unix socket,
  reached through `ANTHROPIC_UNIX_SOCKET` and trusted through
  `NODE_EXTRA_CA_CERTS` for a throwaway CA whose key is never stored. That
  route, not `ANTHROPIC_BASE_URL`, is the one on which the CLI sends its real
  first-party request: with a base URL it drops betas and request-class
  headers and writes a different billing line (measured on CLI 2.1.354). A
  profile with its own non-Anthropic base URL is recorded on a loopback copy
  of that URL; a cloud-provider profile is refused. The child runs on a random
  placeholder of the account's credential kind and an empty secure store, so
  no real credential reaches it and nothing reaches Anthropic. Every Messages
  request is written to a file and answered with the reply text, which the
  normal stream/non-stream code delivers as an ordinary turn. A local CLI
  refusal (its synthetic `Prompt is too long` message and error result) is
  rewritten into an ordinary reply that says nothing was sent. On ChatGPT the
  capture replaces the one `dispatch` call after the seat and its credential
  were chosen, and returns a Responses stream through the normal tap. Files
  live in `<config>/debug-captures/` (0700), one 0600 file per request,
  removed after 24 hours or past the newest 20, checked at each capture,
  when Meridian starts and every hour. Headers keep every name;
  credential values become `****` with the scheme and a known non-secret
  prefix kept (`Bearer sk-ant-oat01-****`, `glpat-****`); secrets in the body
  are masked the same way, and a body with none is stored byte for byte. The
  token figure is Meridian's replay estimate, not a tokenizer count:
  Anthropic's `count_tokens` would send the conversation upstream. Prompt-cache
  keepalive never tracks a capture.

- **Picture copies go once the turn ends.** For every picture in a prompt,
  Claude Code writes `<root>/<project>/<session id>/images/<n>.<ext>` and never
  removes it, also in passthrough where none of its own tools runs. The
  picture is in the transcript as well, and a conversation goes on from there
  without the file (measured on CLI 2.1.354), so Meridian removes the copies
  (`pictureCopies.ts`). `<root>` is `claude-<uid>` under `CLAUDE_CODE_TMPDIR`,
  else on Linux the child's `TMPDIR`, else `/tmp`; macOS ignores `TMPDIR`
  (measured on 2.1.354, both platforms). `<project>` is
  `claudeProjectDirName` of the child's working directory. Once a request's
  child has exited and been joined, while its turn still holds the session,
  the numbered pictures of the child's own session go (its `--session-id`, a
  resume it did not fork, and the session ids it reported), then the folders
  they leave empty. What a crash left goes with the transcript: when the
  session GC deletes a transcript of Meridian's own (retired, idle, or a
  deletion a dead process left and the next one recovered; also when the SDK
  finds it already gone), the numbered pictures of that one session id go,
  under the root of Meridian's own environment and `claudeProjectDirName` of
  the locator's project folder, then the empty folders. A project folder name
  Claude Code hashes (over 200 characters) is not guessed; those pictures
  stay. Nothing runs on a timer, and nothing else below the root is touched
  (other sessions' pictures, and scratchpads and task folders of Claude Code
  sessions on the same machine, live beside them), however old; no symlink is
  followed. A failure is logged (`picture_copies.remove_failed`, or
  `[sessionLifecycle]` on stderr for the GC) and never fails a request or a
  transcript's deletion. No Claude Code setting stops the copies; Windows,
  where the root is not known, is not cleaned.

## Stage timings

Requested by the owner (2026-12-20): say whether a slow first byte was Meridian (admission, queues, locks, account choice) or the model. `stageClock.ts` owns it.

- **One clock per client request.** `/v1/messages`, `/messages`, `/v1/responses`, `/v1/chat/completions` and `/v1/images/*` each get one clock, carried in AsyncLocalStorage. An internal hop (Chat Completions translation, priority failover) shares the clock of the request that made it; work outside a request (keepalive beats, background refreshes) has none and records nothing. The SDK path is handed its clock explicitly, because a keepalive timer inherits the context of the turn that scheduled it.
- **`x-request-id` is the join key.** A caller's id is kept when it is 1-128 characters of `[A-Za-z0-9._:-]`; otherwise Meridian generates a UUID. That id is the telemetry row's `requestId` on both providers and is echoed on every response from those routes, refusals included.
- **Summable stages are disjoint and sequential.** Opening a `meridian.*` stage closes the one still open, so a client may lay them end to end and add them up. Time no stage names is `meridian.proxy`, so the summable entries add up exactly to the time until the provider's response headers (or the last Meridian stage before them). Totals and overlapping measurements use `meridian-info.*` and are never summed. Failed attempts before the final one collapse into `meridian.retry` in the header; telemetry keeps every attempt's stages with their 1-based attempt number.
- **Names.** `meridian.admit` (drain hold), `meridian.queue` (desc `session` or `sdk`), `meridian.lock.store-writes`, `meridian.lock.session-xproc`, `meridian.lock.transcript` (two entries end to end: desc `wait` for the time queued for the lifecycle lock, `hold` for the rest), `meridian.lock.process-gate`, `meridian.account` (desc `credentials` for an attempt's token, Keychain or injected-token read), `meridian.proxy`, `meridian.retry`, `meridian.sdk.spawn`, `meridian.upstream.connect`, `meridian.upstream.headers`; `meridian-info.upstream.ttft`, `meridian-info.upstream.total`, `meridian-info.total`, `meridian-info.attempts`, `meridian-info.flush` (desc `upstream-headers`, `before-upstream`, `upstream-start` or `message-start`). No in-request park exists: a pool with no routable account answers non-2xx and the client parks.
- **`meridian-info.loop-lag` says whether a slow start was this process or the host.** One sampler per process (`processLoad.ts`) ticks every 100 ms on an unref'd timer, started by the first request and stopped by `close()`. At each Claude SDK query the attempt records two entries, one per window: from the request's arrival (desc `from=arrival`) and from the start of its `meridian.lock.transcript` stage (`from=lock`), both ending at the query. A tick that runs late by L ms marks the last L ms before it as a stall, and only the part of a stall inside the window counts, a stall still running at the query included. `dur` is the longest stall in the window; the desc is `from=<arrival|lock> window=<ms> lag-total=<ms> cpu=<ms> major-faults=<n>`: every stall added up, the process's own CPU time (`process.cpuUsage`, user plus system over all its threads, garbage collection included, so it can exceed the window) and its major page faults (`process.resourceUsage().majorPageFault`), the faults left out where the runtime reports none. High lag with high own CPU is this process's own work; high lag with little own CPU, or with many faults, is the host out of CPU or memory.
- **The model's time to first token is measured from the request being sent** to the first content delta: the first Responses output frame on ChatGPT, the first `content_block_delta` on Claude, never `message_start` or `ping`. On ChatGPT, connect and headers come from undici's `diagnostics_channel` events; where none fire (Bun, a test double) the whole fetch is the headers stage and no connect is claimed. On Claude the HTTP request leaves from the CLI subprocess, so `sdk.spawn` runs from `query()` to the CLI's `init` message and `upstream.headers` from `init` to `message_start`. Without partial messages (Claude non-stream, non-passthrough) neither headers nor TTFT is claimed, so generation is never billed to Meridian.
- **Server-Timing goes out with the response headers, not earlier.** Every pre-output guarantee is kept: a ChatGPT turn reads the provider's stream up to the first output frame before answering, so a seat that fails inside its stream is replaced before any byte; its header therefore already holds every Meridian stage, the upstream stages and `meridian-info.upstream.ttft`. A Claude stream's headers go out before the SDK starts (keepalives, in-stream error frames, replays after headers), so its header holds the stages up to that hand-off (`flush=before-upstream`). The rest follows in the body as SSE comment lines in the same syntax: `: meridian-server-timing <entries>`. The first is written at the CLI's `init`, where `upstream.headers` starts, and carries every stage finished since the header (SDK queue, transcript and process-gate locks, credentials, `sdk.spawn`, the setup time between them as `meridian.proxy`) with `meridian-info.flush;desc="upstream-start"`: a live client learns that Meridian is done before the provider answers, not after. The second, right before the forwarded `message_start`, carries what finished since (`upstream.headers`) with `flush;desc="message-start"`. The third, `: meridian-server-timing meridian-info.upstream.ttft;dur=N`, comes right before the first forwarded `content_block_delta`. A replay before output writes its own upstream-start comment, with the abandoned attempt's time since the previous one as `meridian.retry`. Each batch starts where the previous one stopped and a stage is sent once, so the summable entries of header and comments add up without counting time twice. None of these comments is output: like the heartbeat, they do not bar a replay or an account failover. SSE parsers skip comment lines, as Meridian's heartbeat `: ping` already relies on. Refusals answered before any byte carry the header too.

## History left out of a replay

`replayBudget.ts` cuts a replay to a budget, `historyOmission.ts` tells the client. Every place that builds a replay reports its cut through `noteReplayTrim`: the first try, an overflow retry, a smaller window after a model fallback, and the prompts that follow a refused resume. It stores one `replay_trimmed` line (counts and ids, never message text) and sets the telemetry fields.

The value goes out as `x-meridian-history-omitted` with the headers and, on a `/v1/messages` stream, as an SSE comment directly before `message_start`. The comment is final because every retry that can cut again runs only until the attempt's first stream event, and `message_start` is one or comes after the last attempt ended. A retry allowed after it would break that promise to clients.

**A refused replay is cut by what the refusal counted.** The CLI reduces Anthropic's `prompt is too long: N tokens > M maximum` to its first words, but keeps the text in the refused session's transcript, where `overflowRefusal.ts` reads it (`bundled-cli-context-window.test.ts` pins that against the bundled CLI). N against Meridian's own estimate gives the real size of an estimated token. The estimate must include the system prompt and the tools, which the model counts and the budget does not. A refused resume or a model fallback replays through `runFallbackReplay`, which cuts and retries the same way. A prompt the CLI refuses by its own estimate has no counts; the budget is halved then.

**The first try is optimistic, later ones measured.** Until a conversation was measured, a 1M replay holds up to `UNMEASURED_REPLAY_BUDGET`: cutting too much loses history for good, trying too much costs one refused request. An accepted replay's own usage is kept in memory per session key, with the concrete model and a hash of the messages it covered. The next replay counts that much for what was measured and only the growth at the optimistic size: a ratio would carry one long document, which the estimate counts as 1,600 tokens, over to all text after it. The measurement no longer applies once the history lacks any of those messages. A side call under the same key is not measured. Tool results are bounded before a replay is estimated, on every path. A first try always holds at least a quarter of the budget, and the try after a second refusal at most half of the last one, because counts give an average and what is dense may be recent. A resumed session is never measured: its usage includes thinking, and it may lack what an earlier replay cut.

## Zed Chat Completions

- **Zed's thinking switch is authoritative for its request.** Zed's Chat
  Completions client sends `reasoning_effort: "none"` with thinking off. The
  adapter disables SDK thinking for that turn and omits effort. A supported
  effort stays explicit and an omitted effort uses the adapter default.
  Chat Completions selects Zed by its User-Agent or the explicit adapter tag.

## Codex Responses wire contract

Captured from real Codex 0.143 traffic; a stand-in server emitting exactly these
events drove a clean Codex turn. Tests mirror these shapes.

```
request  model, instructions (~21KB), input[ message(developer|user|assistant,
         input_text|output_text) | function_call | function_call_output |
         reasoning ], tools[function, strict, parameters], tool_choice:"auto",
         parallel_tool_calls:true, reasoning{effort}, text{verbosity},
         stream:true, store:false, include:["reasoning.encrypted_content"],
         prompt_cache_key, client_metadata (carries the x-codex-turn-metadata
         fallback used for thread keying)
response response.created → response.in_progress → output_item.added →
         content_part.added → output_text.delta* → output_text.done →
         content_part.done → output_item.done → response.completed{usage}
         tool call: output_item.added(function_call) →
         function_call_arguments.delta*/.done → output_item.done
```

## Known limitations

- **Keepalive needs two SDK slots.** A beat never takes the last free permit,
  so with `MERIDIAN_MAX_CONCURRENT=1` keepalive never runs.
- **Keepalive tracking is unbounded in count.** Each tracked session holds its
  latest request recipe (system prompt, tool definitions, but never the
  request itself) for up to about three idle hours; a busy shared instance
  with keepalive on holds one per active session.
- **Bun misses early disconnects:** under Bun the HTTP server does not notice a
  client that leaves before the first byte (a startup warning says so).
- **Anthropic server tools** (`web_search_*`, `web_fetch_*`) cannot be produced
  through the subscription path and are rejected with a 400.
- **Git instructions in passthrough** are disabled by default for Meridian-packaged Claude Code 2.1.354 only. The CLI skips the fresh-turn Git snapshot and preserves the original snapshot in native resumed history. A remote lookup can still run on resume. Other versions and operator-selected executables keep their existing behavior, and an explicit environment value takes precedence.
- **Implicit SDK attachments** in passthrough are suppressed by default
  (`CLAUDE_CODE_DISABLE_ATTACHMENTS=1`), which also bypasses the CLI's
  kept-deferred-tools optimization.
- **No proxy-side compaction in passthrough:** the CLI's auto-compaction is
  off (`DISABLE_AUTO_COMPACT=1`) because the client owns the history. A turn
  over the context window fails with the canonical prompt-too-long error
  (400 `invalid_request_error`), which the client answers by compacting.
  Inherited env or profile `envOverrides` may set another value.
- **A debug capture is a turn of its session.** Meridian stores the capture
  reply like any answer, so a client that keeps the conversation and switches
  back to a real model continues after it.
- **Passthrough turns default to `maxTurns=1`** to stop at the tool boundary;
  the client must send another request after executing tools.

Further user-visible limitations: `docs/configuration.md` → *Known
limitations*.

## Fork-only heap diagnostics

`GET /diagnostics/heap` is an internal operator route, not a plugin interface. It requires a direct loopback socket and loopback Host; browser and forwarding headers are refused. The configured API key applies in addition to the mandatory `X-Meridian-Token-Secret` from the existing private `token-routes.secret` file. This endpoint never creates or repairs the secret. Responses are `Cache-Control: no-store`.

The default response reports `pid`, UTC `asOf`, `memory` from `process.memoryUsage()` (bytes), `bunHeapSize` (bytes, `null` on Node), and `inFlight` using the shutdown work counter, including admitted generation and outstanding provider work. It does not walk the heap. `?types=1` on Bun requires `MERIDIAN_HEAP_DIAGNOSTICS_TYPES=1` at proxy creation, zero in-flight work, a reported Bun heap of at most 64 MiB, and at least 60 seconds since the last process-wide walk attempt. Refusals retain the scalar data with a machine-readable code: `types_disabled` (409), `types_busy`, `types_heap_limit` or `types_failed` (503), `types_cooldown` (429 with `Retry-After`), or `types_unsupported` on Node (501).

An admitted walk returns at most 128 `{type, count}` rows (names at most 128 bytes) and a `truncated` flag. It does not collect object contents, produce a full snapshot, or request garbage collection. The walk blocks the event loop; the heap-size check uses the last collection's survivors plus their extra memory, not all currently allocated cells, so it does not bound the duration. Leave type collection disabled except for an intentional diagnostic window; counts do not establish ownership or retention paths.
