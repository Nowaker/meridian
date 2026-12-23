import { spyOn } from "bun:test"
import { AntigravityRun } from "../proxy/backends/antigravityRuntime"

/** Holds each client tool call at the MCP bridge until `ready` resolves for its input. Returns the restore step. */
export function holdToolCalls(ready: (input: Record<string, unknown>) => Promise<void> | undefined): () => Promise<void> {
  const dispatchCall = AntigravityRun.prototype.dispatchCall
  const spy = spyOn(AntigravityRun.prototype, "dispatchCall").mockImplementation(async function (this: AntigravityRun, id, name, input) {
    await ready(input)
    return dispatchCall.call(this, id, name, input)
  })
  return async () => { spy.mockRestore() }
}

/**
 * Dispatches client tool calls in groups of `count`, each once its last call has arrived. The runtime
 * batches what arrives within 25 ms of the first call, while the fixture CLI's concurrent requests
 * spread out by more than that on a loaded machine.
 */
export function gatherToolCalls(count: number): () => Promise<void> {
  let arrived = 0
  let group = Promise.withResolvers<void>()
  return holdToolCalls(() => {
    const { promise, resolve } = group
    if (++arrived % count === 0) {
      group = Promise.withResolvers<void>()
      resolve()
    }
    return promise
  })
}
