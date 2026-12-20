/**
 * Read-side arithmetic over a request's stored stages (StageSpan). Pure.
 */
import type { StageSpan } from "./types"

const WAIT_STAGE = /^meridian\.(admit|queue|park|lock\..+)$/

export function isSummableStage(name: string): boolean {
  return name.startsWith("meridian.")
}

/** Time spent waiting on Meridian's own admission, queues, locks and parks. */
export function stageWaitMs(stages: readonly StageSpan[]): number {
  return stages.filter(span => WAIT_STAGE.test(span.name)).reduce((sum, span) => sum + span.dur, 0)
}

/** When the first upstream attempt started sending, ms after arrival; undefined when none did. */
export function upstreamStartMs(stages: readonly StageSpan[]): number | undefined {
  const first = stages.find(span => span.name.startsWith("meridian.upstream.") || span.name === "meridian.sdk.spawn")
  return first?.start
}

/** The served attempt's model time to first token, from the request being sent. */
export function upstreamTtftMs(stages: readonly StageSpan[]): number | undefined {
  return [...stages].reverse().find(span => span.name === "meridian-info.upstream.ttft")?.dur
}

/** Each stage name's total for one request: repeated entries (attempts, queues) add up. */
export function stageTotalsByName(stages: readonly StageSpan[]): Map<string, number> {
  const totals = new Map<string, number>()
  for (const span of stages) totals.set(span.name, (totals.get(span.name) ?? 0) + span.dur)
  return totals
}
