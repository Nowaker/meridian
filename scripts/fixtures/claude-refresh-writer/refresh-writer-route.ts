import { settleAuthLifecycleWrites } from "../../../src/proxy/authLifecycle"
import { cli, profile } from "./refresh-writer-cases"

export function syntheticMessageReply(): Response {
  const model = "claude-haiku-4-5-20251001"
  const frames = [
    { type: "message_start", message: { id: "msg_fixture", type: "message", role: "assistant", content: [], model, stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "fixture-ok" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
    { type: "message_stop" },
  ]
  return new Response(frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  })
}

export async function runManagedRoute(): Promise<boolean> {
  process.env.MERIDIAN_CLAUDE_PATH = cli
  process.env.MERIDIAN_CLAUDE_SDK_ACCESS_ONLY = "1"
  process.env.MERIDIAN_SESSION_STORE_DIR = "/home/fixture/session-store"
  const { createProxyServer } = await import("../../../src/proxy/server")
  const proxy = createProxyServer({ port: 0, host: "127.0.0.1", silent: true,
    profiles: [{ id: "fixture-profile", type: "claude-max", claudeConfigDir: profile }],
  })
  try {
    const response = await proxy.app.fetch(new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-meridian-profile": "fixture-profile" },
      body: JSON.stringify({ model: "claude-haiku-4-5-20251001", max_tokens: 12, messages: [{ role: "user", content: "Answer with one word." }] }),
    }))
    const text = await response.text()
    console.log(`managed_route_status=${response.status}`)
    return response.status === 200 && text.includes("fixture-ok")
  } finally {
    await proxy.closeBackend?.()
    await settleAuthLifecycleWrites()
  }
}
