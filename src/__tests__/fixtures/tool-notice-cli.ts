/**
 * Child process for tool-notice-cli.test.ts: one passthrough conversation run
 * through the real Agent SDK and bundled Claude Code against a local fake API,
 * with Meridian's own tool registration, query options and tool notice. The
 * client's tools go A,B -> +C -> -B -> A,B -> A,D (nothing deferred) -> A,B,C;
 * each resumed turn also asks
 * ToolSearch for every tool the notice named as added. Prints one JSON line
 * per turn: what the model's request carried, and what it was told.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { query } from "@anthropic-ai/claude-agent-sdk"
import { createPassthroughMcpServer } from "../../proxy/passthroughTools"
import { buildQueryOptions } from "../../proxy/query"
import { planToolNotice, renderToolNoticeReminder, type ToolNoticeState } from "../../proxy/session/instructionSections"
import { BLOCKED_BUILTIN_TOOLS, CLAUDE_CODE_ONLY_TOOLS, MCP_SERVER_NAME, ALLOWED_MCP_TOOLS } from "../../proxy/tools"

const cli = join(import.meta.dir, "../../../node_modules/@anthropic-ai/claude-code/bin/claude.exe")
const root = mkdtempSync(join(tmpdir(), "meridian-tool-notice-cli-"))
const cwd = join(root, "cwd"), config = join(root, "config")
mkdirSync(cwd); mkdirSync(config)

const bodies: any[] = []
let search: string | undefined
const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
const api = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(request) {
    const body = await request.json().catch(() => ({})) as any
    bodies.push(body)
    const last = body.messages?.at(-1)
    const answered = Array.isArray(last?.content) && last.content.some((block: any) => block.type === "tool_result")
    const toolUse = search && (body.tools?.length ?? 0) > 1 && !answered
    const message = { id: `msg_${bodies.length}`, type: "message", role: "assistant", model: body.model ?? "claude-haiku-5-5", usage: { input_tokens: 1, output_tokens: 1 } }
    const block = toolUse
      ? { type: "tool_use", id: `toolu_${randomUUID().replace(/-/g, "").slice(0, 20)}`, name: "ToolSearch", input: { query: search, max_results: 20 } }
      : { type: "text", text: "ok" }
    if (!body.stream) return Response.json({ ...message, content: [block], stop_reason: toolUse ? "tool_use" : "end_turn", stop_sequence: null })
    return new Response(
      event("message_start", { message: { ...message, content: [], stop_reason: null } })
      + (toolUse
        ? event("content_block_start", { index: 0, content_block: { ...block, input: {} } })
          + event("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify((block as any).input) } })
        : event("content_block_start", { index: 0, content_block: { type: "text", text: "" } })
          + event("content_block_delta", { index: 0, delta: { type: "text_delta", text: "ok" } }))
      + event("content_block_stop", { index: 0 })
      + event("message_delta", { delta: { stop_reason: toolUse ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } })
      + event("message_stop", {}),
      { headers: { "content-type": "text/event-stream" } })
  },
})

const tool = (name: string, deferred: boolean) => ({
  name, description: `client tool ${name}`, input_schema: { type: "object", properties: { x: { type: "string" } } },
  ...(deferred ? { defer_loading: true } : {}),
})
const A = tool("alpha", false), B = tool("beta", true), C = tool("gamma", true), D = tool("delta", false)
const short = (name: string) => name.replace(/^mcp__.+?__/, "")

let stored: ToolNoticeState | undefined
let sessionId = randomUUID()
const turns: Array<{ tools: unknown[]; prompt: string }> = [
  { tools: [A, B], prompt: "hi" },
  { tools: [A, B, C], prompt: "turn two" },
  { tools: [A, C], prompt: "turn three" },
  { tools: [A, B], prompt: "turn four" },
  // Nothing deferred any more: Meridian passes no ToolSearch and tool search off.
  { tools: [A, D], prompt: "turn five" },
  { tools: [A, B, C], prompt: "turn six" },
]

try {
  for (const [index, turn] of turns.entries()) {
    const resumed = index > 0
    const passthroughMcp = createPassthroughMcpServer(turn.tools as any)
    const plan = planToolNotice(stored, { toolSearch: passthroughMcp.hasDeferredTools, names: passthroughMcp.toolNames }, resumed)
    stored = plan.state
    const reminder = plan.change ? renderToolNoticeReminder(plan.change) : undefined
    const next = randomUUID()
    const { options } = buildQueryOptions({
      prompt: reminder ? `${reminder}\n\n${turn.prompt}` : turn.prompt,
      model: "haiku", workingDirectory: cwd, systemContext: "You are a client.", claudeExecutable: cli,
      passthrough: true, stream: true, sdkAgents: {}, passthroughMcp, hasDeferredTools: passthroughMcp.hasDeferredTools,
      cleanEnv: {
        HOME: root, PATH: "/usr/bin:/bin", CLAUDE_CONFIG_DIR: config,
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${api.port}`, CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-bogus-tool-notice-cli",
      },
      envOverrides: undefined, isUndo: false, blockedTools: BLOCKED_BUILTIN_TOOLS, incompatibleTools: CLAUDE_CODE_ONLY_TOOLS,
      mcpServerName: MCP_SERVER_NAME, allowedMcpTools: ALLOWED_MCP_TOOLS, transcriptRetentionDays: 0,
      ...(resumed ? { resumeSessionId: sessionId, forkSessionId: next } : { forkSessionId: next }),
    } as any)
    sessionId = next
    search = plan.change && plan.change.added.length > 0 ? `select:${plan.change.added.join(",")}` : undefined
    const start = bodies.length
    for await (const _ of query({ prompt: reminder ? `${reminder}\n\n${turn.prompt}` : turn.prompt, options: { ...options, maxTurns: 2 } as any })) { /* drain */ }
    search = undefined
    const requests = bodies.slice(start).filter(body => (body.tools?.length ?? 0) > 1)
    const first = requests[0]
    const searched = requests[1]?.messages.at(-1)?.content.find((block: any) => block.type === "tool_result")
    const system = JSON.stringify(first.system)
    const noteNames = [A, B, C].map(candidate => candidate.name).filter(name => new RegExp(`__${name}\\b`).test(system.split("available via ToolSearch")[1] ?? ""))
    console.log(JSON.stringify({
      turn: index + 1,
      clientTools: (turn.tools as any[]).map(candidate => candidate.name),
      resumed: Boolean(options.resume),
      requestTools: (first.tools as any[]).map(candidate => `${short(candidate.name)}${candidate.defer_loading ? "(deferred)" : ""}`).sort(),
      loaded: (first.tools as any[]).filter(candidate => !candidate.defer_loading && candidate.name !== "ToolSearch").map(candidate => short(candidate.name)).sort(),
      deferredNote: noteNames,
      reminderInRequest: reminder ? JSON.stringify(first.messages.at(-1)).includes("client tools") || JSON.stringify(first.messages.at(-1)).includes("tool list") : false,
      added: plan.change?.added.map(short) ?? [],
      removed: plan.change?.removed.map(short) ?? [],
      told: stored?.names.map(short) ?? [],
      toolSearchFound: Array.isArray(searched?.content) ? searched.content.filter((block: any) => block.type === "tool_reference").map((block: any) => short(block.tool_name)) : [],
    }))
  }
} finally {
  api.stop(true)
  rmSync(root, { recursive: true, force: true })
}
