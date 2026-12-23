/**
 * Where a subsession forks its parent's session (branchLineage): at the last
 * reply their histories share, with everything after it accounted for. A shape
 * it cannot account for replays, with a fixed word saying why.
 */

import { describe, expect, it } from "bun:test"
import { asksForLastReply, branchLineage, computeLineageHash, computeMessageBlockHashes, computeMessageHashes, verifyLineage, type SessionState } from "../proxy/session/lineage"

type Message = { role: string; content: unknown }
const user = (text: string): Message => ({ role: "user", content: text })
const says = (text: string): Message => ({ role: "assistant", content: [{ type: "text", text }] })
const calls = (...ids: string[]): Message => ({ role: "assistant", content: ids.map(id => ({ type: "tool_use", id, name: "read", input: {} })) })
const results = (ids: string[], prompt?: string): Message => ({ role: "user", content: [
  ...ids.map(id => ({ type: "tool_result", tool_use_id: id, content: `result ${id}` })),
  ...(prompt ? [{ type: "text", text: prompt }] : []),
] })

/** The parent's mapping after it answered `messages`; `uuids[i]` is message i's. */
const stored = (messages: Message[], uuids: Array<string | null>, pending: string[] = []): SessionState => ({
  claudeSessionId: "sdk-parent",
  lastAccess: 0,
  messageCount: messages.length,
  lineageHash: computeLineageHash(messages),
  messageHashes: computeMessageHashes(messages),
  messageBlockHashes: computeMessageBlockHashes(messages),
  sdkMessageUuids: uuids,
  ...(pending.length > 0 ? { passthroughToolCallIds: pending, passthroughToolCallAssistantUuid: uuids.at(-1)! } : {}),
})
const branch = (parent: SessionState, child: Message[]) => branchLineage(verifyLineage(parent, child), child)

const HISTORY = [user("one"), says("first"), user("two"), says("second"), user("three")]
const PARENT = stored(HISTORY, [null, "u1", null, "u3", null, "u5"])

describe("branchLineage", () => {
  it("forks at the end of the parent's session after its last reply", () => {
    expect(branch(PARENT, [...HISTORY, says("third"), user("branch")])).toEqual({
      lineage: { type: "continuation", session: PARENT, resumeFrom: 5 },
    })
  })

  it("forks at an older reply, as the session stood then", () => {
    const fork = branch(PARENT, [...HISTORY.slice(0, 2), user("branch")])
    expect(fork.rewindUuid).toBe("u1")
    expect(fork.lineage).toMatchObject({ type: "continuation", resumeFrom: 1, session: {
      claudeSessionId: "sdk-parent", messageCount: 1, sdkMessageUuids: [null, "u1"], lineageHash: computeLineageHash(HISTORY.slice(0, 1)),
    } })
  })

  it("forks before a reply the child leaves out, however the client groups the prompt", () => {
    // From the parent's last user message, as its own message or joined to it.
    expect(branch(PARENT, [...HISTORY, user("branch")]).rewindUuid).toBe("u3")
    const joined = { role: "user", content: [{ type: "text", text: "three" }, { type: "text", text: "branch" }] }
    expect(branch(PARENT, [...HISTORY.slice(0, 4), joined]).rewindUuid).toBe("u3")
  })

  it("does not take a reply by position once the parent's client asked for it again", () => {
    const reasked = { ...PARENT, lastReplyReasked: true }
    const child = [...HISTORY, says("anoth"), user("branch")]
    expect(branch(reasked, child)).toMatchObject({ rewindUuid: "u3", lineage: { resumeFrom: 3 }, inFlight: { from: 5, to: 7 } })
    expect(branch({ ...stored([user("one")], [null, "u1"]), lastReplyReasked: true }, [user("one"), says("anoth"), user("branch")]).refusal).toBe("no-shared-reply")
    // Tool ids still prove which reply it is.
    const pending = { ...stored([user("one")], [null, "u1"], ["a"]), lastReplyReasked: true }
    expect(branch(pending, [user("one"), calls("a"), results(["a"], "branch")]).lineage).toMatchObject({ type: "continuation", resumeFrom: 1 })
  })

  it("takes a history for the parent's own only when more than one message is shared", () => {
    // Every history OpenCode compacted opens with the same question.
    const compacted = (summary: string, ...rest: Message[]) => [user("What did we do so far?"), says(summary), ...rest]
    const parent = stored(compacted("built the parser", user("two"), says("second"), user("three")), [])
    const foreign = branch(parent, [...compacted("wrote a poem", user("rhyme it"), says("done"), user("again"), says("ok")), user("branch")])
    expect(foreign).toMatchObject({ refusal: "history-mismatch" })
    expect(foreign.relatedHistory).toBeUndefined()
    const edited = branch(parent, [...compacted("built the parser", user("two, edited"), says("other"), user("four"), says("ok")), user("branch")])
    expect(edited).toMatchObject({ refusal: "history-mismatch", relatedHistory: true })
  })

  it("settles the tool calls of the reply it forks at, pending or older", () => {
    const history = [user("one"), calls("a", "b"), results(["a", "b"]), calls("c")]
    const pending = stored(history.slice(0, 3), [null, "u1", null, "u3"], ["c"])
    // The parent's own checkpoint.
    expect(branch(pending, [...history, results(["c"], "branch")])).toEqual({
      lineage: { type: "continuation", session: pending, resumeFrom: 3 },
    })
    // An older call becomes the checkpoint; the results it had are sent again.
    const older = branch(pending, [...history.slice(0, 2), results(["a", "b"], "branch")])
    expect(older.rewindUuid).toBeUndefined()
    expect(older.lineage).toMatchObject({ resumeFrom: 1, session: {
      passthroughToolCallAssistantUuid: "u1", passthroughToolCallIds: ["a", "b"],
    } })
    expect(branch(pending, [...history, results([], "branch")]).refusal).toBe("pending-tool")
    expect(branch(pending, [...history.slice(0, 2), results(["a"], "branch")]).refusal).toBe("pending-tool")
    expect(branch(pending, [...history, results(["c", "x"], "branch")]).refusal).toBe("pending-tool")
  })

  it("reports the one reply the session never received", () => {
    const streaming = [...HISTORY, says("third"), user("four"), calls("z"), results(["z"], "branch")]
    expect(branch(PARENT, streaming)).toEqual({
      lineage: { type: "continuation", session: PARENT, resumeFrom: 5 }, inFlight: { from: 7, to: 9 },
    })
    expect(branch(PARENT, [...HISTORY, says("third"), user("four"), says("x"), user("five"), says("y"), user("branch")]).refusal).toBe("beyond-parent")
  })

  it("refuses what it cannot prove", () => {
    expect(branchLineage({ type: "diverged", reason: "not-found" }, HISTORY).refusal).toBe("no-parent-session")
    expect(branch(PARENT, [user("other"), says("first"), user("branch")]).refusal).toBe("history-mismatch")
    expect(branch(PARENT, HISTORY).refusal).toBe("no-new-prompt")
    expect(branch(PARENT, [...HISTORY, says("third")]).refusal).toBe("no-new-prompt")
    expect(branch(stored(HISTORY, [null, null, null, "u3", null, "u5"]), [...HISTORY.slice(0, 2), user("branch")]).refusal).toBe("no-rollback-point")
    expect(branch(stored([user("one")], [null, "u1"]), [user("one"), user("branch")]).refusal).toBe("no-shared-reply")
    const stopped = { ...PARENT, lineageHash: "", clientLineageHash: PARENT.lineageHash }
    expect(branch(stopped, [...HISTORY, says("third"), user("branch")]).refusal).toBe("unproved-history")
  })
})

describe("asksForLastReply", () => {
  const block = (text: string) => ({ type: "text", text })
  const session = stored([...HISTORY.slice(0, 4), user("a"), user("b")], [])

  it("recognizes the same messages, however the client groups its user messages", () => {
    expect(asksForLastReply(session, [...HISTORY.slice(0, 4), user("a"), user("b")])).toBe(true)
    expect(asksForLastReply(session, [...HISTORY.slice(0, 4), { role: "user", content: [block("a"), block("b")] }])).toBe(true)
    const split = stored([{ role: "user", content: [block("x"), block("y")] }, says("first"), user("two")], [])
    expect(asksForLastReply(split, [user("x"), user("y"), says("first"), user("two")])).toBe(true)
  })

  it("is not taken in by another turn of the conversation", () => {
    expect(asksForLastReply(session, [...HISTORY.slice(0, 4), user("a"), user("b"), says("new"), user("b")])).toBe(false)
    expect(asksForLastReply(session, [...HISTORY.slice(0, 4), user("a"), user("c")])).toBe(false)
    expect(asksForLastReply(session, HISTORY.slice(0, 3))).toBe(false)
    expect(asksForLastReply(session, [])).toBe(false)
  })
})
