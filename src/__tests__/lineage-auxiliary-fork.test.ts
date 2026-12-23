/**
 * Which auxiliary requests fork the conversation's session (auxiliaryLineage):
 * a side call that adds, after the stored session, at most the turn in flight
 * and a side prompt of user text and system notes. Regrouped histories are
 * realigned. The reply still streaming is left out of the fork. Every other shape replays fresh, because a resumed
 * fork would hand the model a history the client does not hold, and says why.
 */

import { describe, expect, it } from "bun:test"
import { auxiliaryLineage, hashMessage, type AuxiliaryFork, type LineageResult, type SessionState } from "../proxy/session/lineage"

const session = (overrides: Partial<SessionState> = {}): SessionState => ({
  claudeSessionId: "sdk-main",
  lastAccess: 0,
  messageCount: 1,
  lineageHash: "h",
  ...overrides,
})
const continuation = (overrides: Partial<SessionState> = {}, resumeFrom = 1): LineageResult => ({
  type: "continuation",
  session: session(overrides),
  resumeFrom,
})

/** The running turn sent `messages` up to `at`: its reply streams right after them. */
const runningAt = (messages: ReadonlyArray<{ role: string; content: unknown }>, at: number) =>
  ({ at, lastMessageHash: hashMessage((messages[at - 1] ?? { role: "user", content: "beyond this request" }) as any) })

const FIRST = { role: "user", content: "read the config" }
const REPLY = { role: "assistant", content: [{ type: "text", text: "done" }] }
const RECAP = { role: "user", content: [{ type: "text", text: "Summarise where this session stands." }] }
const SIDE = { role: "user", content: "<system-reminder>Ephemeral side-channel turn</system-reminder>" }
const CALL = { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] }
const NO_RESULT = { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "No result provided", is_error: true }] }

describe("auxiliaryLineage", () => {
  it("forks a side call that adds user text after the session's last reply", () => {
    const result = continuation()
    expect(auxiliaryLineage(result, [FIRST, REPLY, RECAP], runningAt([FIRST, REPLY, RECAP], 3))).toEqual({ lineage: result })
    // omp's side-channel reminder and the prompt as two user messages.
    expect(auxiliaryLineage(result, [FIRST, REPLY, { role: "user", content: "<system-reminder>side</system-reminder>" }, RECAP], runningAt([FIRST, REPLY, { role: "user", content: "<system-reminder>side</system-reminder>" }, RECAP], 3)).lineage).toBe(result)
  })

  it("forks a side call whose prompt carries a mid-conversation system note", () => {
    // Captured from omp 18.20.3: `… → assistant[text] → user[text] → system[] → user[text]`.
    const result = continuation()
    const note = { role: "system", content: [] }
    expect(auxiliaryLineage(result, [FIRST, REPLY, { role: "user", content: "a note" }, note, RECAP], runningAt([FIRST, REPLY, { role: "user", content: "a note" }, note, RECAP], 3)).lineage).toBe(result)
  })

  it("forks a side call sent while the next turn streams, leaving out the reply in flight", () => {
    // omp 19.1.1 `/btw` during a reply: the prompt that started the turn, the
    // reply streamed so far, then the side call's reminder and prompt.
    const result = continuation()
    const streaming = { role: "assistant", content: [{ type: "thinking", thinking: "hm" }, { type: "text", text: "Running" }] }
    const probe = [FIRST, REPLY, { role: "user", content: "and the tests?" }, streaming, SIDE, RECAP]
    expect(auxiliaryLineage(result, probe, runningAt(probe, 3))).toEqual({ lineage: result, inFlight: { from: 3, to: 4 } })
  })

  it("replays a reply no running turn accounts for, which another provider may have given", () => {
    const result = continuation()
    const elsewhere = { role: "assistant", content: [{ type: "text", text: "answered on ChatGPT" }] }
    const probe = [FIRST, REPLY, { role: "user", content: "and the tests?" }, elsewhere, SIDE, RECAP]
    const refused: AuxiliaryFork = { lineage: { type: "diverged", reason: "independent-request" }, refusal: "no-turn-in-flight" }
    expect(auxiliaryLineage(result, probe, undefined)).toEqual(refused)
    // A turn is running, but it answers after more messages: it is the turn
    // after a return from another provider, which has produced nothing yet.
    expect(auxiliaryLineage(result, probe, runningAt(probe, 5))).toEqual(refused)
    expect(auxiliaryLineage(result, [FIRST, REPLY, RECAP], undefined)).toEqual({ lineage: result })
  })

  it("leaves a reply out only right after the running turn's own last message", () => {
    const result = continuation()
    const goOn = { role: "user", content: "go on" }
    const elsewhere = { role: "assistant", content: [{ type: "text", text: "answered on ChatGPT" }] }
    const probe = [FIRST, REPLY, goOn, elsewhere, SIDE, RECAP]
    const refused: AuxiliaryFork = { lineage: { type: "diverged", reason: "independent-request" }, refusal: "no-turn-in-flight" }
    // The running turn ended with another message at that position.
    expect(auxiliaryLineage(result, probe, { at: 3, lastMessageHash: hashMessage({ role: "user", content: "something else" }) })).toEqual(refused)
    // The same last message, but sent at a later position: a repeated prompt.
    expect(auxiliaryLineage(result, probe, { at: 5, lastMessageHash: hashMessage(goOn) })).toEqual(refused)
    // Regrouped: positions move, so the message right before the reply decides.
    const regrouped: LineageResult = { ...result, regrouped: { runs: 1, storedMessages: 1, incomingMessages: 3 } }
    expect(auxiliaryLineage(regrouped, probe, { at: 1, lastMessageHash: hashMessage({ role: "user", content: "something else" }) })).toEqual(refused)
    expect(auxiliaryLineage(regrouped, probe, { at: 1, lastMessageHash: hashMessage(goOn) })).toEqual({ lineage: regrouped, inFlight: { from: 3, to: 4 } })
  })

  it("forks over a pending tool checkpoint whose calls the side call settles", () => {
    // A completion probe while the subagent's tool runs: omp fills in a result
    // for the running call, with or without echoing the call first.
    const stored = continuation({ passthroughToolCallIds: ["t1"], messageCount: 2 }, 2)
    expect(auxiliaryLineage(stored, [FIRST, CALL, NO_RESULT, SIDE, RECAP], runningAt([FIRST, CALL, NO_RESULT, SIDE, RECAP], 3))).toEqual({ lineage: stored })
    const echoed = continuation({ passthroughToolCallIds: ["t1"] })
    expect(auxiliaryLineage(echoed, [FIRST, CALL, NO_RESULT, SIDE, RECAP], runningAt([FIRST, CALL, NO_RESULT, SIDE, RECAP], 3))).toEqual({ lineage: echoed })
  })

  it("forks over a checkpoint settled by the turn in flight, leaving out its reply", () => {
    const stored = continuation({ passthroughToolCallIds: ["t1"], messageCount: 2 }, 2)
    const realResult = { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "42 lines" }] }
    const thinking = { role: "assistant", content: [{ type: "thinking", thinking: "the file has" }] }
    expect(auxiliaryLineage(stored, [FIRST, CALL, realResult, thinking, SIDE, RECAP], runningAt([FIRST, CALL, realResult, thinking, SIDE, RECAP], 3)).inFlight).toEqual({ from: 3, to: 4 })
  })

  it("leaves out a tool call in flight together with the result the client filled in", () => {
    const result = continuation()
    const calling = { role: "assistant", content: [{ type: "text", text: "Let me look" }, { type: "tool_use", id: "t9", name: "read", input: {} }] }
    const filled = { role: "user", content: [{ type: "tool_result", tool_use_id: "t9", content: "No result provided", is_error: true }] }
    const probe = [FIRST, REPLY, { role: "user", content: "and the tests?" }, calling, filled, SIDE, RECAP]
    expect(auxiliaryLineage(result, probe, runningAt(probe, 3))).toEqual({ lineage: result, inFlight: { from: 3, to: 5 } })
  })

  it("replays a pending checkpoint the side call does not settle exactly", () => {
    expect(auxiliaryLineage(continuation({ passthroughToolCallIds: ["t1"] }), [FIRST, REPLY, RECAP], runningAt([FIRST, REPLY, RECAP], 3)).refusal).toBe("pending-tool")
    const twoCalls = continuation({ passthroughToolCallIds: ["t1", "t2"], messageCount: 2 }, 2)
    expect(auxiliaryLineage(twoCalls, [FIRST, CALL, NO_RESULT, RECAP], runningAt([FIRST, CALL, NO_RESULT, RECAP], 3)).refusal).toBe("pending-tool")
    const unknown = { role: "user", content: [{ type: "tool_result", tool_use_id: "t7", content: "x" }] }
    expect(auxiliaryLineage(continuation({ passthroughToolCallIds: ["t1"], messageCount: 2 }, 2), [FIRST, CALL, NO_RESULT, unknown, RECAP], runningAt([FIRST, CALL, NO_RESULT, unknown, RECAP], 3)).refusal).toBe("not-side-prompt")
  })

  it("replays a tool call or result the session and the turn in flight do not account for", () => {
    // A call without the result the client fills in for it.
    expect(auxiliaryLineage(continuation(), [FIRST, CALL, RECAP], runningAt([FIRST, CALL, RECAP], 1)).refusal).toBe("not-side-prompt")
    // A result for a call the session never made.
    expect(auxiliaryLineage(continuation(), [FIRST, REPLY, NO_RESULT, RECAP], runningAt([FIRST, REPLY, NO_RESULT, RECAP], 3)).refusal).toBe("not-side-prompt")
    // Two replies after the stored session: more than one turn the session lacks.
    const twoReplies = [FIRST, REPLY, { role: "user", content: "next" }, REPLY, { role: "user", content: "and then" }, REPLY, RECAP]
    expect(auxiliaryLineage(continuation(), twoReplies, runningAt(twoReplies, 3)).refusal).toBe("not-side-prompt")
    // Two calls in flight, but the client's results name only one of them.
    const twoCalls = { role: "assistant", content: [{ type: "tool_use", id: "a", name: "read", input: {} }, { type: "tool_use", id: "b", name: "read", input: {} }] }
    const twiceA = { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: "x" }, { type: "tool_result", tool_use_id: "a", content: "x" }] }
    expect(auxiliaryLineage(continuation(), [FIRST, REPLY, { role: "user", content: "go" }, twoCalls, twiceA, RECAP], runningAt([FIRST, REPLY, { role: "user", content: "go" }, twoCalls, twiceA, RECAP], 3)).refusal).toBe("not-side-prompt")
    // A reply without calls does not echo a pending checkpoint.
    const pending = continuation({ passthroughToolCallIds: ["t1"] })
    expect(auxiliaryLineage(pending, [FIRST, REPLY, NO_RESULT, RECAP], runningAt([FIRST, REPLY, NO_RESULT, RECAP], 3)).refusal).toBe("pending-tool")
  })

  it("replays a request that adds nothing, or one the conversation does not continue", () => {
    expect(auxiliaryLineage(continuation(), [FIRST, REPLY], runningAt([FIRST, REPLY], 3)).refusal).toBe("not-side-prompt")
    const undo: LineageResult = { type: "undo", session: session(), prefixOverlap: 1, rollbackUuid: "u1" }
    expect(auxiliaryLineage(undo, [FIRST, RECAP], runningAt([FIRST, RECAP], 3)).refusal).toBe("lineage-undo")
    expect(auxiliaryLineage({ type: "diverged", reason: "not-found" }, [FIRST, RECAP], runningAt([FIRST, RECAP], 3))).toEqual({
      lineage: { type: "diverged", reason: "independent-request" },
      refusal: "lineage-diverged:not-found",
    })
  })

  it("replays a partial-message resume", () => {
    const partial: LineageResult = { type: "continuation", session: session(), resumeFrom: 1, resumeContentFrom: 2 }
    expect(auxiliaryLineage(partial, [FIRST, REPLY, RECAP], runningAt([FIRST, REPLY, RECAP], 3)).refusal).toBe("partial-message")
  })

  it("forks a regrouped continuation as it would a plain one", () => {
    const regrouped: LineageResult = { ...continuation(), regrouped: { runs: 1, storedMessages: 1, incomingMessages: 1 } }
    expect(auxiliaryLineage(regrouped, [FIRST, REPLY, RECAP], runningAt([FIRST, REPLY, RECAP], 3))).toEqual({ lineage: regrouped })
    // A regroup does not relax the side-prompt rule.
    expect(auxiliaryLineage(regrouped, [FIRST, REPLY, { role: "user", content: "and?" }, REPLY, { role: "user", content: "then?" }, REPLY, RECAP], runningAt([FIRST, REPLY, { role: "user", content: "and?" }, REPLY, { role: "user", content: "then?" }, REPLY, RECAP], 3)).refusal).toBe("not-side-prompt")
  })
})
