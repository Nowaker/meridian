/**
 * What a resumed passthrough transcript's model knows of the client's tools.
 * Claude Code restores a resumed session's tool list and deferred-tools note
 * from its first turn, so a tool that arrives later is reachable only through
 * ToolSearch, and one that left stays declared.
 */
import { describe, expect, it } from "bun:test"
import {
  isInstructionSectionState, isToolNoticeState, joinedResumeState, planToolNotice, renderToolNoticeReminder,
  storedResumeState, type ToolNoticeState,
} from "../proxy/session/instructionSections"

const told = (...names: string[]): ToolNoticeState => ({ toolSearch: true, names })
const current = (...names: string[]) => ({ toolSearch: true, names })

describe("tool notice state", () => {
  it("validates the stored notice on its own, and keeps the section shape strict", () => {
    expect(isToolNoticeState(told("mcp__p__a"))).toBe(true)
    expect(isToolNoticeState({ toolSearch: false, names: [] })).toBe(true)
    expect(isToolNoticeState({ toolSearch: "yes", names: [] })).toBe(false)
    expect(isToolNoticeState({ toolSearch: true, names: [1] })).toBe(false)
    expect(isToolNoticeState({ toolSearch: true, names: [""] })).toBe(false)
    expect(isToolNoticeState({ toolSearch: true, names: [], extra: 1 })).toBe(false)
    // Builds before the notice accept `seen` alone.
    expect(isInstructionSectionState({ seen: {}, tools: told("a") })).toBe(false)
  })

  it("stores the notice beside the section digests, never inside them", () => {
    const state = { seen: {}, tools: told("a") }
    expect(storedResumeState(state)).toEqual({ instructionSections: { seen: {} }, toolNotice: told("a") })
    expect(storedResumeState({ seen: {} })).toEqual({ instructionSections: { seen: {} } })
    expect(storedResumeState(undefined)).toEqual({ instructionSections: undefined })
    expect(joinedResumeState(storedResumeState(state))).toEqual(state)
    expect(joinedResumeState({ toolNotice: told("a") })).toEqual(state)
    expect(joinedResumeState({ instructionSections: { seen: {} } })).toEqual({ seen: {} })
  })

  it("records the tools of a fresh session, sorted, with whether tool search is on", () => {
    expect(planToolNotice(told("old"), { toolSearch: true, names: ["b", "a", "a"] }, false))
      .toEqual({ state: told("a", "b") })
    expect(planToolNotice(undefined, { toolSearch: false, names: ["a"] }, false))
      .toEqual({ state: { toolSearch: false, names: ["a"] } })
  })

  it("keeps the stored notice, and says nothing, when the resumed tool set is unchanged", () => {
    const stored = told("a", "b")
    const plan = planToolNotice(stored, current("b", "a"), true)
    expect(plan.state).toBe(stored)
    expect(plan.change).toBeUndefined()
  })

  it("reports added and removed names on resume and records the current set", () => {
    const plan = planToolNotice(told("a", "b"), current("a", "c"), true)
    expect(plan.change).toEqual({ added: ["c"], removed: ["b"], told: ["a", "b"], current: ["a", "c"] })
    expect(plan.state).toEqual(told("a", "c"))
  })

  it("stays silent for a conversation that started without tool search, whose tool list stays live", () => {
    const stored: ToolNoticeState = { toolSearch: false, names: ["a"] }
    const plan = planToolNotice(stored, current("a", "b"), true)
    expect(plan.state).toBe(stored)
    expect(plan.change).toBeUndefined()
  })

  it("names only the removed tools on a resumed turn with nothing deferred, whose tool list is live", () => {
    expect(planToolNotice(told("a", "b"), { toolSearch: false, names: ["a", "d"] }, true))
      .toEqual({ state: told("a", "d"), change: { added: [], removed: ["b"], told: ["a", "b"], current: ["a", "d"] } })
    expect(planToolNotice(told("a", "b"), { toolSearch: false, names: ["b", "a", "d"] }, true))
      .toEqual({ state: told("a", "b", "d") })
  })

  it("keeps the stored notice for a turn without passthrough tools", () => {
    const stored = told("a", "b")
    expect(planToolNotice(stored, undefined, true)).toEqual({ state: stored })
  })

  it("takes the current tools as told, silently, for a mapping published without a notice", () => {
    expect(planToolNotice(undefined, current("b", "a"), true)).toEqual({ state: told("a", "b") })
    expect(planToolNotice(undefined, { toolSearch: false, names: ["a"] }, true)).toEqual({ state: undefined })
  })
})

describe("tool notice reminder", () => {
  it("names tools to load with ToolSearch and tools that are away for now", () => {
    const text = renderToolNoticeReminder({ added: ["mcp__p__c"], removed: ["mcp__p__b"], told: ["mcp__p__b"], current: ["mcp__p__c"] })
    expect(text).toStartWith("<system-reminder>\n")
    expect(text).toEndWith("\n</system-reminder>")
    expect(text).toContain("select:mcp__p__c")
    expect(text).toContain("not available at the moment")
    expect(text).toContain("mcp__p__b")
  })

  it("leaves out a part with no names", () => {
    expect(renderToolNoticeReminder({ added: [], removed: ["x"], told: ["x"], current: [] })).not.toContain("ToolSearch")
    expect(renderToolNoticeReminder({ added: ["y"], removed: [], told: [], current: ["y"] })).not.toContain("not available")
  })
})

describe("the tool notice with a real-sized tool list", () => {
  // 450 tools on 15 servers of 30, as our sessions have; plus a few built-ins without a server part.
  const servers = Array.from({ length: 15 }, (_, i) => `mcp__oc__dh-claude-server${String(i).padStart(2, "0")}_`)
  const all = [...servers.flatMap(prefix => Array.from({ length: 30 }, (_, j) => `${prefix}tool_${j}`)), "mcp__oc__bash", "mcp__oc__read"].sort()
  const gmail = servers[3]!
  const without = (prefix: string) => all.filter(name => !name.startsWith(prefix))
  const notice = (stored: string[] | undefined, now: string[]) => {
    const plan = planToolNotice(stored && told(...stored), current(...now), true)
    return plan.change ? renderToolNoticeReminder(plan.change) : ""
  }
  const sizes: Record<string, number> = {}

  it("says nothing to a conversation without a stored notice", () => {
    sizes["nothing stored"] = notice(undefined, all).length
    expect(sizes["nothing stored"]).toBe(0)
  })

  it("names a server that went as a whole by its prefix and count", () => {
    const text = notice(all, without(gmail))
    sizes["one server gone"] = text.length
    expect(text).toContain(`all 30 tools starting with ${gmail}`)
    expect(text).not.toContain(`${gmail}tool_1`)
    expect(text.length).toBeLessThan(400)
  })

  it("names a server that came back by its prefix, for ToolSearch to find", () => {
    const text = notice(without(gmail), all)
    sizes["one server back"] = text.length
    expect(text).toContain(`all 30 tools starting with ${gmail} (search for that prefix)`)
    expect(text).not.toContain("select:")
    expect(text.length).toBeLessThan(400)
  })

  it("names single tools one by one, also when their server keeps others", () => {
    const fresh = `${gmail}tool_new`
    const text = notice(all, [...all, fresh])
    sizes["one tool new"] = text.length
    expect(text).toContain(`select:${fresh}`)
    expect(text).not.toContain("all ")
    const partly = notice(all, all.filter(name => name !== `${gmail}tool_1` && name !== `${gmail}tool_2`))
    expect(partly).toContain(`${gmail}tool_1\n${gmail}tool_2`)
    expect(partly).not.toContain("tools starting with")
    // A prefix with new tools is never "all gone", nor one the model knew tools of "all new".
    const swapped = notice(all, [...without(gmail), `${gmail}other`])
    expect(swapped).not.toContain("tools starting with")
    console.log(`tool notice sizes in characters: ${JSON.stringify(sizes)}`)
  })
})
