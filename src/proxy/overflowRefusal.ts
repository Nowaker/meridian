/**
 * The token counts behind "Prompt is too long".
 *
 * Anthropic names them: `prompt is too long: 1187233 tokens > 1000000 maximum`.
 * The CLI passes on the bare phrase only, to the SDK stream and the thrown
 * error alike, and keeps the original text in the transcript of the refused
 * session (`errorDetails` of its synthetic message). A prompt the CLI refuses by
 * its own estimate was never counted, so there is nothing to find then.
 */

import { open, readdir } from "node:fs/promises"
import { join } from "node:path"
import type { TranscriptLocator } from "./sessionStore"

export interface OverflowCounts {
  /** Input tokens the refused request held. */
  readonly tokens: number
  /** Most input tokens that would have been accepted. */
  readonly limit: number
}

export function parseOverflowCounts(text: string): OverflowCounts | undefined {
  const plain = text.match(/(\d+)\s*tokens\s*>\s*(\d+)\s*maximum/i)
  if (plain) return { tokens: Number(plain[1]), limit: Number(plain[2]) }
  const withOutput = text.match(/exceed context limit:\s*(\d+)\s*\+\s*(\d+)\s*>\s*(\d+)/i)
  if (withOutput) return { tokens: Number(withOutput[1]), limit: Number(withOutput[3]) - Number(withOutput[2]) }
  return undefined
}

/** The refusal is the last message; the prompt before it can be megabytes. */
const TAIL_BYTES = 64 * 1024

async function readTail(path: string): Promise<string> {
  const file = await open(path, "r")
  try {
    const { size } = await file.stat()
    const length = Math.min(size, TAIL_BYTES)
    const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, size - length)
    return buffer.toString("utf8", 0, bytesRead)
  } finally {
    await file.close()
  }
}

/** The counts of the refusal that ended this session, if its transcript has them. */
export async function recordedOverflowCounts(locator: TranscriptLocator): Promise<OverflowCounts | undefined> {
  const projects = join(locator.configDir, "projects")
  // The directory name is the CLI's own encoding of the working directory.
  for (const project of await readdir(projects).catch(() => [])) {
    const tail = await readTail(join(projects, project, `${locator.sessionId}.jsonl`)).catch(() => undefined)
    if (tail === undefined) continue
    for (const line of tail.split("\n").reverse()) {
      // Only the CLI's own error message counts, not a prompt that quotes one.
      if (!line.startsWith("{") || !line.includes('"isApiErrorMessage":true')) continue
      let entry: { type?: unknown; isApiErrorMessage?: unknown; errorDetails?: unknown }
      try {
        entry = JSON.parse(line)
      } catch {
        // Cut off as it was written: the refusal stands, without its counts.
        continue
      }
      if (entry.type === "assistant" && entry.isApiErrorMessage === true && typeof entry.errorDetails === "string") {
        return parseOverflowCounts(entry.errorDetails)
      }
    }
    return undefined
  }
  return undefined
}
