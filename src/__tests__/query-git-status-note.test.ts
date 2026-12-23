/**
 * Tests for GIT_STATUS_PROVENANCE_NOTE — the addendum that corrects the
 * `claude_code` preset's claim that its `gitStatus` block describes "the start
 * of the conversation".
 *
 * Meridian issues one `query()` per turn, so the SDK recomputes that block
 * every turn while still labelling it the conversation's starting state. The
 * model then reads files it created in earlier turns as pre-existing work and
 * reports having destroyed the user's uncommitted changes (#694).
 */
import { describe, it, expect } from "bun:test"
import { installSdkMock } from "./sdkMock"
installSdkMock(() => ({
  query: () => { throw new Error("Options builder must not query a model") },
  createSdkMcpServer: () => ({ type: "sdk", name: "passthrough", instance: {} }),
  tool: () => ({}),
}), "query-git-status-note.test.ts")
import { buildQueryOptions, GIT_STATUS_PROVENANCE_NOTE, REPLAY_PROVENANCE_NOTE, type QueryContext } from "../proxy/query"
import { BLOCKED_BUILTIN_TOOLS, CLAUDE_CODE_ONLY_TOOLS, MCP_SERVER_NAME, ALLOWED_MCP_TOOLS } from "../proxy/tools"

/** Mirrors the shared context helper in query.test.ts. */
function ctx(overrides: Partial<QueryContext> = {}): QueryContext {
  return {
    prompt: "Hello",
    model: "sonnet[1m]",
    workingDirectory: "/tmp/test",
    systemContext: "",
    claudeExecutable: "/usr/bin/claude",
    passthrough: false,
    stream: false,
    sdkAgents: {},
    cleanEnv: {},
    envOverrides: undefined,
    hasDeferredTools: false,
    isUndo: false,
    blockedTools: BLOCKED_BUILTIN_TOOLS,
    incompatibleTools: CLAUDE_CODE_ONLY_TOOLS,
    mcpServerName: MCP_SERVER_NAME,
    allowedMcpTools: ALLOWED_MCP_TOOLS,
    transcriptRetentionDays: 0,
    ...overrides,
  }
}

/** The append string for a request that resolves to the preset. */
function presetAppend(overrides: Partial<QueryContext> = {}): string {
  const { options } = buildQueryOptions(ctx(overrides))
  const sp = options.systemPrompt
  if (typeof sp !== "object" || sp === null) {
    throw new Error(`expected preset object, got ${JSON.stringify(sp)}`)
  }
  return (sp as { append?: string }).append ?? ""
}

describe("GIT_STATUS_PROVENANCE_NOTE", () => {
  it("contradicts the preset's 'start of the conversation' claim", () => {
    // The note is useful only if it names the preset's false temporal claim;
    // a vague "git status may be stale" would not explain that the snapshot is
    // taken when the SDK session starts, which a replay moves past the
    // conversation's start.
    expect(GIT_STATUS_PROVENANCE_NOTE).toContain("start of the conversation")
    expect(GIT_STATUS_PROVENANCE_NOTE).toContain("does not update afterwards")
    expect(GIT_STATUS_PROVENANCE_NOTE).toContain("replays an earlier conversation into a fresh session")
  })

  it("tells the model the block is not evidence of provenance", () => {
    // This is the inference that produced #694: the model treated the block as
    // proof the files predated its own work.
    expect(GIT_STATUS_PROVENANCE_NOTE).toContain("not")
    expect(GIT_STATUS_PROVENANCE_NOTE).toContain("predates the conversation")
    expect(GIT_STATUS_PROVENANCE_NOTE).toContain("earlier turns")
  })

  it("points at what to trust instead", () => {
    expect(GIT_STATUS_PROVENANCE_NOTE).toContain("conversation history")
    expect(GIT_STATUS_PROVENANCE_NOTE).toContain("git status")
  })

  it("is wrapped in the meridian-note tag used by the cwd addendum", () => {
    expect(GIT_STATUS_PROVENANCE_NOTE).toContain("<meridian-note>")
    expect(GIT_STATUS_PROVENANCE_NOTE).toContain("</meridian-note>")
  })
})

describe("buildQueryOptions — gitStatus note placement", () => {
  it("appends the note when the preset is used with no client system prompt", () => {
    // The bug does not require a client system prompt, so neither can the fix.
    const append = presetAppend({ codeSystemPrompt: true })
    expect(append).toContain(GIT_STATUS_PROVENANCE_NOTE.trim())
  })

  it("appends the note when the client also sent a system prompt", () => {
    const append = presetAppend({ codeSystemPrompt: true, systemContext: "You are helpful." })
    expect(append).toContain("You are helpful.")
    expect(append).toContain(GIT_STATUS_PROVENANCE_NOTE.trim())
  })

  it("keeps the client's system prompt first so the note reads as an addendum", () => {
    const append = presetAppend({ codeSystemPrompt: true, systemContext: "You are helpful." })
    expect(append.indexOf("You are helpful.")).toBeLessThan(append.indexOf("<meridian-note>"))
  })

  it("keeps the note after the cwd override, which must stay the first env block", () => {
    // buildCwdNote documents that its <env> block has to come first so the
    // subprocess does not inject a competing one; the git note must not
    // displace it.
    const append = presetAppend({
      codeSystemPrompt: true,
      workingDirectory: "/srv/proxy",
      clientWorkingDirectory: "/Users/alice/app",
    })
    expect(append.indexOf("<env>")).toBeLessThan(append.indexOf("gitStatus"))
  })

  it("omits the note when the preset is not used", () => {
    // Without the preset there is no gitStatus block, so the note would be
    // describing context the model cannot see.
    const { options } = buildQueryOptions(ctx({
      codeSystemPrompt: false,
      systemContext: "You are helpful.",
    }))
    expect(options.systemPrompt).toBe("You are helpful." + REPLAY_PROVENANCE_NOTE)
  })

  it("keeps the preset off while retaining transport provenance", () => {
    // Regression guard for the #489 follow-up: `{}` would let the SDK
    // reintroduce the preset.
    const { options } = buildQueryOptions(ctx({ codeSystemPrompt: false }))
    expect(options.systemPrompt).toBe(REPLAY_PROVENANCE_NOTE)
  })

  // A passthrough child's gitStatus describes the proxy's own checkout, not the
  // client's project, and computing it ran about five git processes per start.
  it("turns the CLI's git context off for passthrough and drops the note with it", () => {
    const { options } = buildQueryOptions(ctx({ codeSystemPrompt: true, passthrough: true }))
    expect(options.env?.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS).toBe("1")
    const sp = options.systemPrompt as { append?: string }
    expect(sp.append ?? "").not.toContain("gitStatus")
  })

  it("keeps the CLI's git context for non-passthrough requests, whose Bash tool uses git", () => {
    const { options } = buildQueryOptions(ctx({ codeSystemPrompt: true }))
    expect(options.env?.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS).toBeUndefined()
  })

  it("keeps the git context and its note for passthrough with MERIDIAN_SUPPRESS_GIT_CONTEXT=0", () => {
    const saved = process.env.MERIDIAN_SUPPRESS_GIT_CONTEXT
    process.env.MERIDIAN_SUPPRESS_GIT_CONTEXT = "0"
    try {
      const { options } = buildQueryOptions(ctx({ codeSystemPrompt: true, passthrough: true }))
      expect(options.env?.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS).toBeUndefined()
      expect((options.systemPrompt as { append?: string }).append).toContain(GIT_STATUS_PROVENANCE_NOTE.trim())
    } finally {
      if (saved === undefined) delete process.env.MERIDIAN_SUPPRESS_GIT_CONTEXT
      else process.env.MERIDIAN_SUPPRESS_GIT_CONTEXT = saved
    }
  })

  it("applies on resume, not just on fresh sessions", () => {
    // A resumed turn is where the claim is provably false.
    const append = presetAppend({ codeSystemPrompt: true, resumeSessionId: "abc-123" })
    expect(append).toContain(GIT_STATUS_PROVENANCE_NOTE.trim())
  })
})
