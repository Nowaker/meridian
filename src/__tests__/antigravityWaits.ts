import { spyOn } from "bun:test"
import { AntigravityRun } from "../proxy/backends/antigravityRuntime"

/**
 * Dispatches client tool calls in groups of `count`, each once its last call has reached the MCP bridge.
 * The runtime batches what it is given within 25 ms of the first call, while the fixture CLI's concurrent
 * requests spread out by more than that on a loaded machine. Everything behind the bridge stays real.
 * Returns the restore step.
 */
export function gatherToolCalls(count: number, timeoutMs = 5_000): () => Promise<void> {
  const dispatchCall = AntigravityRun.prototype.dispatchCall
  let arrived = 0
  let group = Promise.withResolvers<void>()
  let timer: ReturnType<typeof setTimeout> | undefined
  const spy = spyOn(AntigravityRun.prototype, "dispatchCall").mockImplementation(async function (this: AntigravityRun, id, name, input) {
    const current = group
    if (++arrived === 1) timer = setTimeout(() => current.reject(new Error(`Only ${arrived} of ${count} parallel calls arrived within ${timeoutMs} ms`)), timeoutMs)
    if (arrived === count) {
      clearTimeout(timer)
      arrived = 0
      group = Promise.withResolvers<void>()
      current.resolve()
    }
    await current.promise
    return dispatchCall.call(this, id, name, input)
  })
  return async () => { clearTimeout(timer); spy.mockRestore() }
}

type Arguments<F> = F extends (...args: infer A) => unknown ? A : never

/** The arguments of the next call of `target[method]`, once the real method has been called with them. */
export function nextCall<T extends object, K extends keyof T>(target: T, method: K, timeoutMs = 20_000): Promise<Arguments<T[K]>> {
  const original = target[method] as (...args: Arguments<T[K]>) => unknown
  const { promise, resolve, reject } = Promise.withResolvers<Arguments<T[K]>>()
  const restore = () => { clearTimeout(timer); target[method] = original as T[K] }
  const timer = setTimeout(() => { restore(); reject(new Error(`${String(method)} was not called within ${timeoutMs} ms`)) }, timeoutMs)
  target[method] = ((...args: Arguments<T[K]>) => {
    restore()
    const result = original.apply(target, args)
    resolve(args)
    return result
  }) as T[K]
  // A test that fails before it awaits this must not fail the next one as well.
  promise.catch(() => undefined)
  return promise
}
