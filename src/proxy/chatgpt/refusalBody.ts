/**
 * Meridian's reading of a provider refusal it hands on: `error.recovery`
 * inside the provider's own error, everything else as the provider sent it.
 *
 * A refusal arrives as an OpenAI error object, as a stream that announced its
 * own failure, or - from a gateway in between - as neither. The last kind has
 * no error to add to, so it is told in OpenAI's shape with the provider's
 * text as the message; its status and forwarded headers stay.
 */
import { errorEnvelope, recoveryFor, withRecovery, type RecoveryReason, type RefusalRecovery } from "../refusal"

const MAX_MESSAGE_CHARS = 500
const FAILURE_EVENTS: ReadonlySet<unknown> = new Set(["response.failed", "error"])

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function parseRecord(text: string): Record<string, unknown> | undefined {
  try {
    return asRecord(JSON.parse(text))
  } catch {
    return undefined
  }
}

/** The event with the recovery in the error it carries: `response.error`, `error`, or the flat `error` event itself. */
function annotateEvent(event: Record<string, unknown>, recovery: RefusalRecovery): Record<string, unknown> {
  const response = asRecord(event.response)
  if (response) return { ...event, response: withRecovery({ ...response, error: asRecord(response.error) ?? {} }, recovery) }
  return asRecord(event.error) ? withRecovery(event, recovery) as Record<string, unknown> : { ...event, recovery }
}

function annotateStream(text: string, recovery: (event: Record<string, unknown>) => RefusalRecovery): string {
  return text.replace(/^data:[ \t]*(\{.*\})[ \t]*$/gm, (line: string, data: string) => {
    const event = parseRecord(data)
    return event && FAILURE_EVENTS.has(event.type) ? `data: ${JSON.stringify(annotateEvent(event, recovery(event)))}` : line
  })
}

/** Codes a failure inside a relayed stream carries, where they say more than that the provider failed. */
const STREAM_CODES: ReadonlyMap<string, RecoveryReason> = new Map([
  ["invalid_request_error", "invalid_request"],
  ["invalid_prompt", "invalid_request"],
  ["string_above_max_length", "invalid_request"],
  ["context_length_exceeded", "prompt_too_long"],
  ["content_filter", "safeguard_refusal"],
])
const QUOTA_CODES: ReadonlySet<string> = new Set(["usage_limit_reached", "rate_limit_exceeded", "insufficient_quota"])

function streamFailureRecovery(event: Record<string, unknown>, pinned: boolean): RefusalRecovery {
  const error = asRecord(asRecord(event.response)?.error) ?? asRecord(event.error) ?? event
  const code = [error.code, error.type].find((value): value is string => typeof value === "string") ?? ""
  if (QUOTA_CODES.has(code)) return recoveryFor(pinned ? "account_spent" : "account_ruled_out")
  return recoveryFor(STREAM_CODES.get(code) ?? "upstream_error")
}

/**
 * A stream already being relayed, with the recovery in any failure it
 * announces. Every other frame passes with the provider's own bytes, a frame
 * at a time, since a client can act on nothing less.
 */
export function annotateResponsesStream(body: ReadableStream<Uint8Array>, pinned: boolean): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  let pending = ""
  const annotated = (frames: string) => encoder.encode(/response\.failed|"error"/.test(frames)
    ? annotateStream(frames, event => streamFailureRecovery(event, pinned)) : frames)
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      pending += decoder.decode(chunk, { stream: true })
      const lf = pending.lastIndexOf("\n\n"), crlf = pending.lastIndexOf("\r\n\r\n")
      const end = Math.max(lf < 0 ? 0 : lf + 2, crlf < 0 ? 0 : crlf + 4)
      if (end === 0) return
      controller.enqueue(annotated(pending.slice(0, end)))
      pending = pending.slice(end)
    },
    flush(controller) {
      pending += decoder.decode()
      if (pending) controller.enqueue(annotated(pending))
    },
  }))
}

export function annotateRefusalText(status: number, text: string, headers: Headers, recovery: RefusalRecovery): Response {
  const init = { status, headers: new Headers(headers) }
  if ((headers.get("content-type") ?? "").includes("text/event-stream")) return new Response(annotateStream(text, () => recovery), init)
  const body = parseRecord(text)
  if (body && asRecord(body.error)) return new Response(JSON.stringify(withRecovery(body, recovery)), init)
  const detail = body ? typeof body.detail === "string" ? body.detail : "" : text.trim()
  init.headers.set("content-type", "application/json")
  return new Response(JSON.stringify({
    ...body,
    ...errorEnvelope("openai", {
      type: status >= 500 ? "api_error" : status === 429 ? "rate_limit_error" : "invalid_request_error",
      message: detail.slice(0, MAX_MESSAGE_CHARS) || `ChatGPT answered HTTP ${status}.`,
      recovery,
    }),
  }), init)
}

/** The same for a refusal whose body has not been read: it has ended, or is a short error document. One that breaks off is told by its status. */
export async function annotateRefusal(refusal: Response, recovery: RefusalRecovery): Promise<Response> {
  return annotateRefusalText(refusal.status, await refusal.text().catch(() => ""), refusal.headers, recovery)
}
