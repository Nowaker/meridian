/**
 * History a replay left out to fit the model's window (replayBudget.ts), as
 * the client is told. The model reads a marker in its prompt; without this the
 * person in the conversation sees nothing.
 *
 * One value, two places. A response header carries what is known when the
 * headers leave. A stream's leave before Claude Code starts, and a later try
 * can leave out more, so the stream repeats it as an SSE comment right before
 * `message_start`: no retry can follow that, so the comment is final. Readers
 * must skip keys they do not know. Pure: no I/O.
 */

export const HISTORY_OMITTED_HEADER = "x-meridian-history-omitted"

export interface HistoryOmission {
  /** The client's messages the model did not get... */
  readonly messages: number
  /** ...out of this many it sent. */
  readonly of: number
  /** Meridian's estimate of what they hold, not Claude's count. */
  readonly tokens: number
}

export function formatHistoryOmission(omission: HistoryOmission): string {
  return `messages=${omission.messages};of=${omission.of};tokens=${Math.round(omission.tokens)}`
}

export function historyOmissionHeaders(omission: HistoryOmission | undefined): Record<string, string> {
  return omission ? { [HISTORY_OMITTED_HEADER]: formatHistoryOmission(omission) } : {}
}

export function historyOmissionComment(omission: HistoryOmission): string {
  return `: meridian-history-omitted ${formatHistoryOmission(omission)}\n\n`
}
