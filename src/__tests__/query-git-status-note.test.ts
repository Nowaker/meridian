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
import { buildQueryOptions, GIT_STATUS_PROVENANCE_NOTE, LEGACY_GIT_STATUS_PROVENANCE_NOTE, REPLAY_PROVENANCE_NOTE, suppressesGitInstructions, type QueryContext } from "../proxy/query"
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

  it("applies to passthrough requests, where the bug was reported", () => {
    // #694 came from OpenCode, which defaults to passthrough. Passthrough turns
    // are exactly the ones that re-query most often (once per tool round-trip),
    // so they refresh the block most often.
    const append = presetAppend({ codeSystemPrompt: true, passthrough: true })
    expect(append).toContain(GIT_STATUS_PROVENANCE_NOTE.trim())
  })

  it("applies on resume, not just on fresh sessions", () => {
    // A resumed turn is where the claim is provably false.
    const append = presetAppend({ codeSystemPrompt: true, resumeSessionId: "abc-123", gitStatusNote: "taken-at-start" })
    expect(append).toContain(GIT_STATUS_PROVENANCE_NOTE.trim())
  })
})

describe("which gitStatus note a session carries for its life", () => {
  // Main's text before the variants, byte for byte: every running conversation carries it.
  const LEGACY = "\n\n<meridian-note>\nYou are reached through a proxy that issues a separate request per turn, so the `gitStatus` block in your system prompt is recomputed at the start of every turn — despite its claim to describe \"the start of the conversation\". Read it as the working tree as of this turn and nothing more. It is not evidence that a file predates the conversation: files you yourself created or edited in earlier turns appear in it exactly like pre-existing changes. To judge whether something predates the conversation, rely on the conversation history and your own prior tool calls, and run `git status` when you need the current tree.\n</meridian-note>"

  it("keeps the legacy note, byte for byte, on a resume of a session published without a variant", () => {
    expect(LEGACY_GIT_STATUS_PROVENANCE_NOTE).toBe(LEGACY)
    const append = presetAppend({ codeSystemPrompt: true, resumeSessionId: "sdk-old" })
    expect(append).toContain(LEGACY)
    expect(append).not.toContain(GIT_STATUS_PROVENANCE_NOTE)
    expect(buildQueryOptions(ctx({ resumeSessionId: "sdk-old" })).gitStatusNote).toBeUndefined()
  })

  it("gives a fresh session the current note and names it for publication", () => {
    const built = buildQueryOptions(ctx())
    expect(built.gitStatusNote).toBe("taken-at-start")
    expect(presetAppend({ codeSystemPrompt: true })).toContain(GIT_STATUS_PROVENANCE_NOTE)
    expect(presetAppend({ codeSystemPrompt: true })).not.toContain(LEGACY)
  })

  it("renders the variant a resumed session started with", () => {
    expect(presetAppend({ codeSystemPrompt: true, resumeSessionId: "sdk-new", gitStatusNote: "taken-at-start" })).toContain(GIT_STATUS_PROVENANCE_NOTE)
    const none = presetAppend({ codeSystemPrompt: true, resumeSessionId: "sdk-new", gitStatusNote: "none" })
    expect(none).not.toContain("gitStatus")
    expect(none).toContain(REPLAY_PROVENANCE_NOTE)
    // A fresh query ignores a stored variant: it starts a session of its own.
    expect(buildQueryOptions(ctx({ gitStatusNote: "none" })).gitStatusNote).toBe("taken-at-start")
  })

  it("turns Git instructions off only for a passthrough child of the resolved packaged 2.1.354", () => {
    expect(suppressesGitInstructions(false, "/usr/bin/claude")).toBe(false)
    expect(suppressesGitInstructions(true, "/usr/bin/claude")).toBe(false)
  })
})
