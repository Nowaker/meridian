---
id: session
type: module-design
status: active
title: Sessions, lineage and bookkeeping
parent: architecture
depends-on: [telemetry-ui]
---

## Responsibility

Map each client conversation to a Claude SDK session and decide, per request,
whether the incoming history can **resume**, **fork** or must **replay**:

- lineage verification (continuation / compaction / undo / diverged) over
  structured v2 hashes;
- the in-memory session and fingerprint LRUs and the durable shared store that
  lets another proxy process resume the same conversation;
- turn serialization (in-process and cross-process), transcript publication
  leases and transcript garbage collection;
- the optional SQLite bookkeeping backend (`bookkeeping/`) and its offline
  `meridian-bookkeeping` maintenance CLI.

Code: `src/proxy/session/`, plus `sessionStore.ts`, `sessionLifecycle.ts` and
`executionHistory.ts` beside it.

## Boundary

- `lineage.ts` is **pure**: hashing and comparison only — no I/O, caches or
  server/cache imports; testable without mocks. `interruptedTurn.ts` (the
  interrupted-turn decisions below) is pure in the same way.
- `cache.ts` **owns all mutable session state**; no other module creates
  session LRUs.
- Never imports `server.ts`, adapters or provider backends. It may use the
  leaf `messages.ts`, `utils/lruMap.ts` and telemetry diagnostics.
- Lineage proof is the **original client history**; plugin-modified execution
  history may change what the SDK runs but never proves a resume.
- When it cannot prove the SDK session contains a section of client history,
  it starts fresh and replays — it never silently skips history.
- The Antigravity backend never uses this module; the ChatGPT backend reuses
  only its durability primitives (`durableFileSystem`, `processIncarnation`,
  `recoveryClaim`).
- This fork keeps session mappings and lifecycle rows in `sessions.db`; it does not enable the upstream `MERIDIAN_BOOKKEEPING=sqlite` backend.
- In upstream's optional bookkeeping backend, SQLite bootstrap inspection uses the bounded startup retry when a listed
  retirement intent disappears, or either the public hardlink or the directory
  listing changes before ownership can be established. A stable hardlink without
  matching provenance still fails closed.
- JSON durable mutations serialize per store path in invocation order and return
  promises. Callers await completion before reading their result or releasing
  publication ownership. Inputs are owned before the first yield, and the
  publication guard is checked immediately before rename. SQLite mutations and
  their commit continuations stay synchronous inside an admitted transaction;
  `storeMutationResult.ts` preserves that distinction. Cache clear resets memory
  immediately and again at the ordered durable commit, before the next writer.
  Successful eviction also invalidates its local cache after commit, so a read
  during a JSON write cannot repopulate a fallback entry that outlives eviction.
- A prompt-cache keepalive beat (see `proxy-core` → Decisions) only **reads**
  a published mapping: it resumes the mapping's current transcript as a
  non-persisted fork, takes no writer or publication lease, and never
  publishes, invalidates or reclassifies anything. The session's mapping,
  transcript and lineage are byte-identical before and after a beat. The
  source transcript is pinned against this process's GC until the beat's
  child is joined; collectors in other processes ignore that private pin, but
  the published mapping retains the source, and if another process retires it
  anyway the beat only fails and is retried or stopped.
- An auxiliary fork (an adapter's `forksAuxiliaryRequests` side call that
  `auxiliaryLineage` accepts: a side prompt of user text and system notes
  after the stored or realigned session, optionally after the turn in flight)
  also only
  **reads** the mapping. It resumes the mapping's current transcript into a
  managed fork target, holds no turn lease, takes the writer lease on its
  target alone (the conversation's own turn may hold the source's), neither
  attaches nor re-registers the source, writes no mapping, and abandons the
  target when it ends. Over a pending tool checkpoint it resumes at that
  checkpoint only when passthrough is enabled, the checkpoint has an assistant
  UUID, and the results settle exactly its calls;
  the checkpoint and `passthroughToolCallIds` stay on the mapping, so the
  conversation's next turn still settles them with the real results. A reply
  still streaming when the side call started, and the results the client
  filled in for its calls, never reached the session: the fork omits them, as
  every resume omits the assistant messages of its delta. Like a beat, its
  source is pinned only against this process's GC; a source retired meanwhile
  is refused by the SDK and the side call replays fresh without evicting
  anything. A legacy mapping without a transcript locator, a checkpoint delta
  the checkpoint resume would not accept (`checkpoint-delta`), a structured
  delta (media) with a system note before its last message, which a
  structured resume would drop (`structured-system-note`), or any other
  shape, is answered from a fresh replay.
- A branch (`x-meridian-branch-from`, `AgentIdentity.getBranchRequest`; OpenCode
  only) borrows its **parent's** mapping the way an auxiliary fork borrows its
  own conversation's: read only, no lease, no attach, no registration, source
  pinned against this process's GC, nothing evicted when the SDK refuses it.
  See *Branching off a parent*.
- Transcript GC here is the only Meridian-owned transcript deletion. Opt-in
  transcript retention (`proxy/transcriptRetention.ts`, off by default) hands
  Claude Code's own cleanup a period; that cleanup is outside this module's
  leases. Meridian refreshes the mtime of every mapped or pinned transcript the
  cleanup could reach before a child whose cleanup is due starts (`proxy-core`
  → *Decisions*), but a cleanup started elsewhere in the root can still retire
  one by age, after which the conversation replays (see `architecture` →
  *Transcript publication lifetime*).

Detailed contracts live in [`architecture`](../../../ARCHITECTURE.md): *Session
Management*, *Lineage Verification*, *SQLite bookkeeping boundary*, *Transcript
publication lifetime*, *Session store write cost*, *Lineage hash encoding* and
*Appended content and transient hooks*.

## Steps the session never produced

A resume sends the SDK only the user side of the new messages: the session
already holds the assistant side, which is its own last reply, returned by the
client right after the stored history as one message or split into several.
Any assistant message after the next user or system message is a step this
session never produced, and a resume would drop it without a word.
`hasForeignSteps` (`lineage.ts`) finds it, and the turn replays as an
execution replay (`replay=foreign-steps`), which keeps the session's tools for
a client that omits them and is not a lost commit race. The lineage itself is
unchanged, so forks, branches, side calls and the copy-elsewhere check read it
as before; a fork of the conversation and a durable checkpoint advanced by
interleaved calls and results are not checked.

A side call fork (`auxiliaryLineage`) leaves out one assistant message as the
reply in flight only at the position where the turn holding the conversation's
lease in this process answers: directly after that turn's last message, and
at the count of messages it sent unless the side call's history was regrouped
(then the message before decides alone). Anything else replays
(`no-turn-in-flight`): no turn running, or one that answers later, such as the
turn after a return from another provider, which replays and has produced
nothing yet while the side call carries that provider's reply. It does not read
the cross-process lock, because a lock a dead process left behind would omit a
reply that is not in flight; a turn held by another process costs the side call
its cache, never a step.

It covers:

- another provider's turns after an automatic switch (OpenCode moving between
  ChatGPT and Claude) and another Claude account's turns after a move and back
  whose newer copy is gone;
- an unclaimed partial answer: a turn that broke off without an
  interrupted-turn claim, whose partial the client kept, so the session never
  received it. It replays, after settled tool results too. A replay near the
  model's window drops the oldest history with a note (`trimReplayHistory`).
  A turn with an interrupted-turn claim is still decided by
  `classifyInterruptedContinuation` below and resumes when it may;
- rarely, a note or queued message the client places before the session's
  reply, which makes that reply look like a step after it: it replays.

A step can also take the reply's own place: another provider's tool call
right after the stored history, after the session's own text reply was undone.
In passthrough under the client's own key, a call there that the session does
not hold pending replays: a passthrough session publishes a reply that showed
the client calls only with exactly those calls pending, and every other such
turn drops its mapping (a tool turn without a completed early stop is
invalidated or evicted, `MERIDIAN_PASSTHROUGH_EARLY_STOP=0` included, and so
is a streamed turn whose calls were captured but sent only after the stream). Still
open: a text reply in that place, which cannot be told from the session's own.

## Packed chat identity

The trusted internal Chat Completions hop in unkeyed, packed-history mode
runs as `independent-request:packed-chat`. It neither looks up nor publishes
fingerprint mappings, including when it recovers tool calls at the SDK turn
cap. A later request carrying a derived tool-loop key can start a resumable
lineage. Mapping generation checks for resumable requests and the direct
Messages fingerprint fallback are unchanged.

## Undo after a retained tool result

In passthrough, undo normally forks at the adjacent SDK UUID. A saved client
tool-result message has no SDK UUID of its own. When the preceding assistant
has a UUID and that one retained user message settles its exact tool batch,
Meridian may fork at the assistant and send the native tool results followed
by the replacement user input. This keeps the tool outcome without retaining
the rewound turns. Use fresh replay for missing UUIDs, unsettled batches,
additional results or a partially regrouped prefix.

## Interrupted turns

A client that stops a streaming turn after output reached it (Stop, Esc, a
closed socket or a cancelled response body) leaves the session that turn
resumed exactly where it was: every resume writes an isolated managed fork, so
the source transcript still ends at the last completed turn. Whether that
session may be resumed depends on what the client did with the partial
output, which only its next request shows:

- **Discarded** (Pi 1.4 and Prime Agent 0.9.5 skip `stopReason: "aborted"`
  assistant messages; Oh My Pi drops a thinking-only one). The next request
  keeps the stopped user message and appends a new one, or resends the stopped
  request: after the stored prefix and the session's own reply it carries only
  user content (the real Pi 1.4.0 client, after its RPC `abort`, sent
  `…, assistant, user(stopped), user(new)`, plus its trailing `system`
  updates). Resuming then gives the model exactly the history the client
  holds, with the prompt cache.
- **Kept** (OpenCode, and Oh My Pi when the partial has text or a tool call,
  with a synthesized aborted result). The next request carries an assistant
  message the session never received (the real OpenCode 2.2.0 client, after
  `POST /api/session/:id/interrupt`, sent `…, user(stopped), assistant(partial
  text), user(new)`). Resuming would deliver only the user's
  side of it, so the model would answer without the output the user saw: a
  silent divergence, which is the failure this rule exists to prevent.

So the stopped turn's mapping is kept but marked interrupted, and the next
request is decided by `classifyInterruptedContinuation` (`interruptedTurn.ts`):
resume only when it keeps the stored prefix and the session's reply intact and
adds no assistant message (text, thinking, a tool call or an empty one) and no
tool result for a call the session never made. Anything else replays fresh, as
an evicted mapping would, with the check's verdict on the request line
(`diverged=interrupted-turn-kept:<reason>`). One request decides the record;
it is cleared either way. A side request that shares the key never takes it.

Marking applies only to a plain continuation that resumed the published
session it read, stopped by the client's own disconnect or body cancel before
any tool call reached the client. A turn that streamed a tool call, an
explicit subtree cancel (`POST /v1/sessions/:key/cancel` or a parent's abort),
the turn watchdog, shutdown, a published fork, a non-stream turn, a side
request and a priority publication keep their existing handling. For a
priority publication that handling leaves the routed mapping as the durable
route recorded it, so its next turn resumes the source whatever the client
kept (see *Known limitations*).

A turn that retried onto a fresh session (a refused resume or a model
fallback) is not that session's continuation either. The retry runs only
before anything reached the client, and it evicts the mapping before it
replays, so a marking would fail the store's generation check anyway. The
fork check that also refuses it (`forkStillCopiesCandidate`: a fresh target, a
superseded fork or a fork of another session) is therefore defensive: no
current path reaches it with a markable mapping.

**Storage.** The durable record keeps its session, transcript locators and
hashes, but its SDK reuse proof is withheld: an empty `lineageHash` with the
hash kept as `clientLineageHash`, the existing "lineage owned, resume
unproved" encoding that every reader, old or new, answers with a fresh replay.
What restores the proof after the check — the prefix and its hash, the
reply's message hashes and tool ids, and the exact generation the marking
wrote — lives only in the marking process's memory (`cache.ts`). Persisting a
marker field was rejected: the SQLite mapping codec refuses unknown fields,
so an older reader sharing the store would fail on the key, and a reader that
ignored such a field would resume without the check. Not keeping the mapping
at all was rejected too: an evicted source becomes collectable, and a
process-local copy would have to resurrect it outside the store's generations.
A restart, another process or a store write by anyone else therefore costs
one replay, never a resume without the check.

The marking is a mapping write by the stopped turn itself. A keyed request
that arrived before it and waited for the turn lease is not treated as having
lost a commit race. The marking completes before the stopped stream does, so
for keyed requests the turn lease never lets the next request read the
mapping before it. What holds that today is the order inside the body's
`cancel()`: it aborts the request synchronously and only then starts the
marking, so the pipeline sees the abort (its SDK iterator rejects, or its
check before the terminal frames throws) and its catch settles through the
same shared marking, awaiting it before `finally` runs. The catch skips
settlement only for an error with no abort, and that path reaches `finally`
with no await at which `cancel()` could start a marking, except on the
tool-recovery branch, which ends an aborted turn by evicting the mapping.
The stream's `finally` awaits a pending marking as well. No current path needs
that second wait, and no test can observe it (with a 150 ms marking delay
injected, removing it leaves every test green); it stays as a guard, so that
a terminal path added later cannot release the lease before the marking lands.

A headerless (fingerprint-keyed) conversation takes no turn lease, so a
request that arrives during the stopped turn's cleanup can read the mapping
before the marking, as it can read it before the eviction main performs
there. It then reads the unmarked source, where the kept partial follows the
stopped user message, so the request replays (*Steps the session never
produced*). If the marking lands first, that request's publication fails the store's
generation check (its answer is still delivered), and since the marked
session lacks that answer, the check replays the next request. If its
publication lands first, the marking fails and the publication stands. Both
outcomes are main's, with the eviction in place of the marking.

A prompt-cache keepalive stops tracking the session at the client abort, as
before; a later turn that writes the one-hour tier tracks it again.

## A reply asked for again

A client that undoes a reply and sends the same prompt again gets a fresh
replay (`replayed-request`), and the mapping keeps the session that ends with the
old reply until the new one is published. If the new one breaks off, the next
request holds the same prefix, so it would verify as a continuation, with the
partial answer taken for the old reply by its position, and the model would go on
from a reply the client no longer shows.

- Before it runs, the turn that asks again notes `lastReplyReasked` on the
  conversation's mapping, on every account that has one. It holds the turn lease
  and leaves the generation alone, so no turn or signed route loses its mapping
  to the note. A failed write is logged (`session.reask_mark_failed`) and the turn
  goes on.
- `asksForLastReply` recognizes the request, also when the client regrouped its
  user messages. It compares the whole history only when the message count or the
  last content block is the stored one's, so an ordinary turn hashes one message.
- A continuation or compaction of a noted session replays in full
  (`replay=reasked-reply`), unless the client shows the very tool call the
  session ends with: tool ids identify a reply, its position does not
  (`holdsLastReply`). This is decided after the turn-conflict guard, which still
  sees a continuation. An undo forks before that reply and needs no check.
- The note outlives a failed turn, a stopped one and a restart. It goes with the
  record at the next publication or eviction.

A request without a session key, a mapping from before `generationId`, and a
re-ask whose last message the client also gave another reminder are not noted.

## Branching off a parent

An OpenCode subsession can start with a copy of its parent's history. Its
session id is new, so without help it has no mapping and the history is
replayed as text, which no prompt cache holds. It names the parent instead, and
`branchLineage` decides from the parent's mapping and the child's own messages
where the parent's SDK session can be forked:

- The naming proves nothing. The child's messages must verify against the
  parent's stored hashes up to the fork point, so a request that names a foreign
  session learns only that its history does not match. The same proof decides
  where a child without an `<env>` block runs: in its parent's project when the
  history forks the parent, else where any such request does. A `continue` child
  that replayed therefore stays in Meridian's own directory, even when its
  history is the parent's and only the rollback point is missing. A child whose
  history does not match gets no `branchOrigin` either.
- The fork point is the last reply both histories hold. That is the end of the
  session or its pending tool call, or an older reply through its SDK UUID, the
  way an undo forks. An older tool call becomes the fork's checkpoint, so the
  child's results settle it natively. A UUID is known only for replies produced
  since the parent last replayed.
- A text reply at the session's end is recognized by its position, since the
  mapping holds no hash of it. That fails once the parent's client asks for the
  reply again (an undo, then the same prompt): the client may show the new
  answer there while the session still ends with the old one. The mapping notes
  that (*A reply asked for again*), and the branch then forks one reply earlier
  and gets what follows as text. A stopped stream evicts the mapping instead, so
  its branch replays.
- One reply the session never received may follow, the one the parent is still
  streaming. An auxiliary fork drops it; a branch passes it on as text
  (`renderUnheldReply`), because the child's client shows it and a published
  mapping claims it.
- `once` is an auxiliary request of the child: no lease, no mapping. `continue`
  takes the child's own turn lease and publishes under the child's key, with no
  `previousTranscript`, since the parent still owns that one.
- The headers count only while the child has no conversation of its own. A
  mapping of exactly the request's messages is not one: the first answer was
  lost and the client is asking again, so it forks again.
- `branchOrigin` stays on the child's mapping for life and passes to its own
  branches: the root key, which sticky routing hashes, and the parent's agent
  mode, which decides the model tier. A tier change would lose the cache and
  could shrink the window below the history. An in-memory copy covers an evicted
  mapping; once that is gone too (a restart), the child has its own mode's tier.

An auxiliary fork cannot publish an old reply, because it publishes nothing. It
does recognize the last reply by position too, so an Oh My Pi side call made
while its conversation asks for a reply again can still be answered from the old
one, once.

**Rollback to 1.100.0.** That version reads these mappings but knows neither
field. A branched child then runs on its own mode's tier, so it loses the
parent's cache and, as a subagent, the 1M window; its next publication drops
`branchOrigin`, which upgrading again does not bring back. `lastReplyReasked` is
ignored, so a conversation goes on from the old reply again when a re-asked one
breaks off, as it always did there.

`diverged` reasons never reach the client. The refusals that do are the fixed
words of `BranchRefusal` and those listed in `docs/agents.md`.

## Lost publications

A keyed turn publishes its mapping only against the generation it read at the
start. By the time that check fails, the model has answered, a streaming client
has the text, and its tools may have run, so the model call is never repeated.
What happens to the answer depends on why the check failed:

- **The turn started fresh.** It answered from the client's own history, so the
  answer stands.
- **It resumed, and the mapping is absent** (the store was cleared, or the
  mapping evicted or pruned). Nobody else advanced the conversation and nothing
  is left to resume, so the answer stands. The next request finds no mapping and
  replays the client's history, this answer and its tool results included. The
  same holds for a tool turn recovered at the SDK turn cap, which already grants
  its terminal after evicting the mapping itself.
- **It resumed, and another writer replaced the mapping.** The turn fails and
  the winner stays. If the winner answered the same client messages, the next
  request (those messages, the loser's answer, a new user message) verifies as a
  continuation of the winner's session. A resume sends only the user's side, so
  the model would go on without the answer the client shows and nothing would
  notice.
- **It is a priority publication.** It fails in either case, because its
  terminal needs the route and the mapping committed together.

An answer that stands is logged as `session.keyed_publication_lost`, writes no
mapping, and has its fork retired.

## Abandoned turn locks

A cross-process turn lock (`crossProcessTurnCoordinator.ts`) is recovered from
another owner only when that owner's exact process incarnation is dead and its
heartbeat has aged out; a live or unprovable owner fails closed (see #1223 for
why age alone is not enough).

A lock with no readable owner is the exception. A host crash can leave
`owner.json` with its size but not its data (338 NUL bytes on 2026-09-29), and
no incarnation can then be proved dead, so every later turn of that
conversation waited out the acquire timeout until someone deleted the directory
by hand. Such a lock is reclaimed once it is stale and its last activity (the
newest mtime of the directory, `owner.json` and every `heartbeat-*` file, since
the token is unknown) predates the current boot, derived from `os.uptime()`
with 5s of tolerance. Nothing from an earlier boot is still running, so this
cannot take a live holder's turn. An ownerless lock from the current boot stays
fail-closed however old it is: #1223 reclaimed one after ten minutes, and its
review probe (`scripts/e2e-turn-lock-ownerless-review.mjs`) then granted a
second lease while the paused holder was alive. A torn owner only comes from a
crash, so it always predates the boot that follows. Recovery of an ownerless
lock goes through the same recovery claim, keyed by the directory's identity,
and is logged.

That rule cannot clear a lock whose **own** release failed. Releasing renames
the lock directory away, and a filesystem error there (ENOSPC on a full disk
was observed) left the directory behind with a live owner: the proxy that
wrote it. Its heartbeat had stopped and its turn was over, but no process could
prove the owner dead, so every later turn on that conversation waited behind it
until the proxy restarted.

So a release that fails still ends the lease, and this process keeps the
tokens its registry holds (`liveLockTokens.ts`). A lock whose owner record
matches the process incarnation and registry ID is abandoned if the registry
no longer holds the token. An acquire in that context reclaims it at once through the normal recovery claim, with no
staleness wait. This grants nothing a successful release would not have; the
lease had already been released. A lease that is never released (the turn
watchdog's abort, or the fence kept after a mandatory cleanup failure) still
holds its token and is never reclaimed this way. The token is held from before
the lock directory is published, so no acquire in this process can see a live
lease's lock without its token. Copies of the module in one context share
the registry on `globalThis`. Each worker or other JavaScript context has a
distinct registry ID even when it shares a PID. Reader contexts with different
registry IDs, or older owner records without an ID, use the existing stale
and dead-owner rules.

Another process cannot prove the lock abandoned, so the owning process also
keeps clearing it in the background (`releaseRetryDelaysMs`, whose last delay
repeats) until it is gone, which unblocks those waiters once the error clears.
That retry goes through the same recovery claim and identity recheck as a
reclaim, not through a second `releaseOwned`: a bare release racing a
same-process reclaim could move a successor's live lock between its check and
its rename, breaking mutual exclusion.

## Abandoned lifecycle locks

The same failure wedges the session-lifecycle lock (`session-gc.json.lock`,
every `withSidecarLock` caller, including `reconcile` and transcript
publication). If unlinking the lock fails, the file is left behind with this
process's own owner record. The fork's `sessions.db` store uses SQLite
transactions, not a `sessions.json.lock` file, and does not support upstream's
offline JSON maintenance lock.

The lifecycle lock and recovery claims for lifecycle and turn locks follow
the turn-lock rule through the same token set:

- The owner token is held from before the lock (or claim) can be published
  until its release attempt is over, whatever the outcome. A claim whose
  publication fails partway is dropped at once, since nothing then holds it.
- A lock or claim owned by this registry whose token is no longer held is
  retired at once. Locks owned elsewhere still require staleness and a proven
  dead owner. Recovery claims owned elsewhere still require a proven dead
  owner. For the lifecycle lock, an unparseable owner still requires a lock
  that predates the current boot (#1548).
- A failed release of the lifecycle lock is retried in the
  background on the same schedule as turn locks (1 s, 5 s, 30 s, then every
  60 s, `DEFAULT_RELEASE_RETRY_DELAYS_MS`), so other processes sharing the store
  are unblocked once the error clears. The retry goes through stale recovery,
  with its claim and identity recheck, and stops once the file is gone or
  holds another owner.

A release that finds a different owner does not retry and drops the token
like any other finished release.

## Process-lifetime files

The `session-gc.json.lock` candidate (`sessionLifecycle.ts`), SDK process gates
(`sdkProcessGate.ts`) and deletion gates only matter while the process that
wrote them lives, so they are not fsynced, neither the file nor its directory.
Every process reads them through the page cache, so a process crash loses
nothing; only an OS crash or power loss can, and that ends their writers too.
Each fsync used to cost ~250 ms of journal wait on a loaded Linux host, about
two a second for the lifecycle lock alone.

A power loss can leave the lifecycle lock linked to an inode whose data never
reached the disk, so its owner cannot be parsed. A live holder never leaves
one: it writes the candidate completely before linking it. Stale recovery
therefore reclaims an unparseable lock once its mtime predates the current
boot (`predatesBoot` in `processIncarnation.ts`); one written during this boot
still fails closed. A parseable lock is still recovered only from a proven
dead owner, or from the same registry when its own release failed (above).

Kept fsynced: recovery claims, since an unreadable claim would block recovery
of its generation even after a reboot; `session-gc.json` and the store files;
and turn locks, whose ownerless recovery fails closed (#1223), so an owner
record a power loss tore would wedge its conversation for good.

## Split replacement user turns

When a shortened or same-length history preserves a positional prefix, an
undo can fork at the SDK UUID covering that prefix and submit an all-user
replacement suffix as one turn. This retains separate Oh My Pi context
messages alongside the new user prompt. An assistant edit in the suffix or
an absent adjacent UUID requires a fresh replay. After a partial regroup,
keep the existing single-message rollback rule. A split replacement in the
Oh My Pi background-turn incident still replays.

## Regrouped user messages

A client may regroup its user messages between requests without changing
what it claims: split or merge consecutive user messages, or drop or add a
user message holding only system reminders. Oh My Pi does the last when an
idle rebuild adds an eval-state note that its session file never keeps; after
a restart the note is gone and every later message shifts by one. Positional
lineage then stopped at the note and replayed the whole history (2026-11-07:
767 messages, a 409K-token cache write).

Consecutive user messages reach the SDK as one input (`getLastUserMessage`,
`coalesceStructuredUserMessages`), so its transcript never held those
boundaries, and `stripSystemReminders` already keeps reminder text out of
lineage identity. After the fast path misses, and before any suffix-based
verdict (a regroup near the end would read as a client compaction),
`verifyLineage` realigns the stored history (`alignRegroupedUserRuns`,
pure): across each incoming run of consecutive user messages, the stored
messages' block hashes must equal the run's in order, skipping blocks that
are empty once reminders are stripped; a stored reminder-only message before
a non-user message may be dropped. Both sides must sit on a message boundary
after the run.

The realigned session is the stored one in incoming positions: hashes from the
request through the realigned span and stored ones after it, SDK UUIDs moved
with their messages. It is classified as usual, so a full realignment resumes
as a continuation and a partial one can still undo at a moved assistant UUID.
The lineage proof is rebuilt only for a full realignment (in the encoding the
stored mapping used, so an interrupted mapping keeps its withheld proof);
every position-indexed field (`resumeFrom`, `prefixOverlap`, UUIDs,
`messagesHeld`) is then in incoming positions. The plugin `onSession` contract
is unchanged; its counts and mismatch index are in the realigned positions.

Still a divergence: an edited, reordered or moved block (including across an
assistant turn), a dropped user message with real text, a hash-ignored block
(thinking) in the run, a message with no blocks, text appended to the stored
history's last user message, a session without block hashes, and a run that
ends the request (a resent turn keeps its verdict). A reminder with any other
text beside it, even a newline, is content.

A turn that resumed a realigned session and was stopped mid-stream is not
marked interrupted (`interruptCandidateOf` skips it): the marking keeps the
durable mapping's hashes, which are in stored positions. It evicts, and the
next request replays, as main's fresh replay of that turn would have.

An auxiliary fork forks a realigned session as it forks a plain one. An Oh My
Pi side call can lack a reminder-only block the conversation's turns carry
(seen in production 2026-11-26; its cause in omp is not known). The fork
writes nothing back and is never marked interrupted (`interruptCandidateOf`
skips side requests), so the positions it resumed in never reach the mapping.

## Conversation retention

A mapping pins its conversation's transcripts until it is removed, and nothing removed mappings but the 10,000-entry store bound, so profile config directories grew with every conversation held (mini, 2026-12-19: 5 GiB, ~0.3 GB/h). Conversation retention (`conversationRetention.ts`, on by default) releases mappings on every session GC sweep: idle past `MERIDIAN_TRANSCRIPT_MAX_IDLE_HOURS` (72), then, per canonical config root whose mapped transcripts exceed `MERIDIAN_TRANSCRIPT_MAX_PROFILE_MB` (1024 MiB), least recently used first until the rest fit.

- *Built on profile-copy pruning.* Selection lives in `sessionStore.ts` beside `selectSupersededProfileCopies`; release goes through the same fenced path (`releaseFencedMappings` in `sessionLifecycle.ts`): turn leases taken with `tryAcquireIdle`, half of the pending backlog left for admission, reconciliation retiring what the removed mappings stop pinning, session GC deleting it after the retired grace. Deletion still happens only through the lifecycle, never by walking the filesystem.
- *Kept:* mappings used within the grace (`MERIDIAN_TRANSCRIPT_RETENTION_GRACE_MS`, 1 h), of a conversation active in this process or holding a cross-process turn lock, and priority-route authorities.
- *Sizes* come from a walk of each pinned root's `projects/` (transcript plus sidecar, by session id, roots canonicalized), cached for 10 minutes. A file two mappings pin counts once and is freed only when its last holder goes; an unmeasured file counts toward no cap. Over-cap roots that only protected mappings fill stay over the cap.
- *Why a default rather than opt-in like Claude Code's cleanup:* it deletes only transcripts Meridian itself mapped, through its own lifecycle, and a released conversation degrades to replay rather than losing client history.

## SQLite reconcile and batched deletion

This fork keeps the lifecycle journal in `sessions.db` and never installs upstream's SQLite bookkeeping backend: `sessionDeletionRuntime` refuses every deleting member, `deleteBatchWithSdkChild` included. The section below records upstream's design (#1682) so the modules it describes stay coherent when merged.

- **Clean pinned-page skipping** (`bookkeeping/lifecycleReconcileSql.ts`). Both
  `rescue` and `retire` passes query SQLite for candidate keys only (`PAGE_SIZE`
  128, bounded by the initial `upper` key) and merge in ephemeral pins from
  `options.pinProvider` / `pins` in JS (never as variable-length SQL bind lists):
  - `rescue` selects keys with any `resource_leases` row, `state = 'deleting'`,
    or `state IN ('prepared', 'retired', 'deleted')` with a matching
    `mapping_pins` row (`generation IS NULL OR generation = r.generation`).
  - `retire` selects `prepared` rows with `updated_at <= cutoff` and no leases,
    non-live rows with a matching `mapping_pins` row, and — only when
    `pendingCount < limit` — unpinned lease-free `live` rows.
  - Because cleanliness is computed directly from the committed SQLite snapshot
    (never cached in memory), crashes, restarts and generation changes cannot
    cause a dirty, leased, or un-retired row to be skipped.
  - After refreshing ephemeral pins outside the transaction, a page opens a
    write transaction only when at least one row needs mutation (dead lease,
    recoverable `deleting` row, pinned non-live row, due `prepared` row, or
    unpinned `live` row during `retire`). Inside the write transaction every
    mutation still checks `generation` and `row_version` CAS, durable pins and
    leases.
  - `resourcesPinned` is counted at the end from a read snapshot over
    `r.key <= upper` (durable matching pins plus distinct ephemeral matches,
    throwing if an ephemerally pinned row is `deleted`).

- **Batched SDK child deletion** (`bookkeeping/lifecycleDeletionSql.ts`,
  `sessionLifecycle.ts`). SQLite `runDeletionPhase` defaults to
  `deletionBatchSize = 32` (`positiveOption`, clamped to `[1, 32]` in
  `claimDeletionBatch`). It uses the single-item path when a custom `deleter` is
  supplied, when `batchSize === 1` or `remaining === 1`, or when a batch claims
  only one row. JSON `runGc` stays single-item.
  - `claimDeletionBatch` claims eligible `retired` rows (due `next_attempt_at`,
    no durable or ephemeral pin, no lease) sharing one `configDir` in oldest
    `(updated_at, key)` order inside one write transaction, scanning at most
    `MAX_BATCH_SCAN_PAGES = 4` pages once `targetConfigDir` is chosen. Every SQL
    statement uses fixed arity (at most 10 bind parameters, well below SQLite's
    variable limit).
  - `attachDeletionExecutorBatch` and `finishDeletionBatch` each update every
    item inside a single atomic write transaction under full
    `state='deleting'`, `deletion_token`, `deletion_owner_json`, `generation`
    and `row_version` CAS; any mismatch rolls back the entire batch.
    `finishDeletionBatch` calls `pruneTombstones` once after applying all
    settlements.
  - `deleteBatchWithSdkChild` passes the JSON batch payload over the child
    process's `stdin` pipe (`stdio: ["pipe", "pipe", "pipe"]`, reading from fd
    `0`, handling `EPIPE`/`ERR_STREAM_DESTROYED` safely, closing `stdin` after
    opening the gate, and destroying it on aborted or unopened teardown) so long
    paths across 32 items cannot hit OS `ARG_MAX` / environment-block limits and
    a parent crash leaves no extra temp file residue inside `deletion-gates/`.
    The child emits one random-UUID-prefixed verdict line to stdout immediately
    as each item finishes; diagnostic stdout/stderr are decoded via
    `StringDecoder("utf8")` and strictly capped, while verdict lines are parsed
    stream-wise independently of the capped stdout buffer (preserving split
    multi-byte UTF-8 chunks and flushing any partial final line without a
    trailing `\n` once the child closes). Execution uses a per-item inactivity
    timeout (`deletionTimeoutMs`, reset only when a new valid verdict arrives
    for an expected unsettled item), capped at `deletionTimeoutMs * batch.length`,
    and aborts immediately on `options.admissionSignal`. An unjoined batch child
    throws `DeletionStillRunningError` and leaves the whole batch fenced in
    `deleting` until recovery; once a child is reaped/joined (including after
    timeout, abort, or mid-batch crash), `runDeletionPhase` settles each item
    with its recorded verdict (clearing `admissionSignal` for the post-join
    durable settlement commit) and returns only un-verdicted items to `retired`
    with exponential backoff.

## Known limitations

- **Container host identity.** Inside containers the derived `hostId` changes on
  restart, and containers built from one image share a baked `machine-id`, so
  stale or foreign store locks can wedge requests. Workaround:
  `MERIDIAN_HOST_ID` (see `docs/configuration.md` → *Known limitations*).
- **Boot identity is required.** Without a host boot identity Meridian refuses
  to start (escape hatch `MERIDIAN_ALLOW_MISSING_BOOT_IDENTITY=1` still cannot
  serve).
- **An interrupted turn resumes only in the process that kept it.** After a
  restart, or on another process sharing the store, the next request replays.
- **A stopped priority-routed turn is not checked.** Under priority routing
  across several profiles, a conversation whose client signs its turns
  (OpenCode's V2 plugin, Pi's extension) has a durable route, and its turns
  are priority publications, which the interrupted-turn rule skips. A stopped
  turn there leaves the routed mapping resumable with its proof, as main
  does. A client that kept the partial (OpenCode) still has its next turn
  replayed with it: the partial follows the stopped user message, a step the
  session never produced (*Steps the session never produced*). Applying the
  check to priority publications, so that turn could resume, is a follow-up.
- **Mixed proxy versions replay.** v1 lineage digests cannot prove a v2 prefix,
  so alternating old and new proxies repeats a full-history replay until every
  participating proxy is upgraded.
- **Edited instructions reach a resumed conversation as a reminder, not as a
  new system prompt.** The SDK restores the system prompt it recorded; Meridian
  delivers changed OpenCode instruction files in the next turn's input
  (`instructionSections`, see `ARCHITECTURE.md`). Other clients' prompt edits,
  and prompt text outside instruction files, still need a reset
  (`x-meridian-system-prompt-reset`) to take effect.
- **A conversation returning to a pruned profile copy replays** instead of
  resuming (only with `MERIDIAN_SESSION_PROFILE_COPY_PRUNE=1`).
- **A conversation returning after conversation retention released it replays** instead of resuming: by default after 72 idle hours, or sooner when its profile's mapped transcripts exceed 1 GiB.
- **Windows writer-lease recovery** for a crashed proxy waits for a host reboot,
  because an executor's death does not prove its descendants gone.
- **Retention cleanup can race a resume** (only with opt-in transcript
  retention on). Claude Code's cleanup runs a few seconds after a request
  child starts, in any child sharing the config root, and deletes by mtime
  alone. A conversation idle for longer than the period whose resume is
  loading its transcript while a concurrent cleanup deletes it can lose its
  SDK-side history: the child keeps what it already read but appends to a new
  file without the earlier turns, so a later resume silently lacks them and
  lineage cannot detect it. A conversation
  whose transcript is already gone is refused and replays from client
  history instead. Meridian refreshes mapped and pinned transcripts before
  its own children's cleanup (`proxy-core` → *Decisions*), so this needs a
  cleanup started outside that protection: another process in the root, such
  as interactive Claude Code in a shared `~/.claude`.
