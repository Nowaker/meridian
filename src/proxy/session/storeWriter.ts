import { Worker } from "node:worker_threads"
import type { SqlValue, WriteOp } from "./storeDatabase"

type Request =
  | { kind: "exec"; sql: string }
  | { kind: "run"; ops: ReadonlyArray<readonly [string, readonly SqlValue[]]> }
  | { kind: "close" }

export type WriterRequest = Request & { id: number }

export type WriterReply =
  | { id: number; ok: true }
  | { id: number; ok: false; message: string; code?: string }

/** A writer-side SQLite error, carrying SQLite's result-code name as `code`. */
export class WriterError extends Error {
  constructor(message: string, readonly code: string | undefined) {
    super(message)
  }
}

type Pending = { resolve: () => void; reject: (error: Error) => void }

/**
 * The main thread's end of the writer worker (storeWriterWorker.ts). Requests
 * run in the order they are sent. The worker holds the process open only while
 * a request is in flight, so an idle store never keeps Meridian from exiting.
 */
export class WorkerWriter {
  private readonly worker: Worker
  private readonly pending = new Map<number, Pending>()
  private nextId = 0
  private failure: Error | undefined
  private closing = false
  readonly closed: Promise<void>

  constructor(path: string) {
    const extension = import.meta.url.endsWith(".ts") ? "ts" : "js"
    this.worker = new Worker(new URL(`./storeWriterWorker.${extension}`, import.meta.url), { workerData: { path } })
    this.worker.on("message", (reply: WriterReply) => {
      const waiting = this.pending.get(reply.id)
      if (!waiting) return
      this.pending.delete(reply.id)
      if (this.pending.size === 0 && !this.closing) this.worker.unref()
      if (reply.ok) waiting.resolve()
      else waiting.reject(new WriterError(reply.message, reply.code))
    })
    this.worker.on("error", (error) => this.fail(error))
    this.closed = new Promise((resolve) => {
      this.worker.once("exit", (code) => {
        this.fail(new Error(`session store writer exited (code ${code})`))
        resolve()
      })
    })
    // Last: Bun refs the worker again when a "message" listener is added.
    this.worker.unref()
  }

  private fail(error: Error): void {
    this.failure ??= error
    for (const waiting of this.pending.values()) waiting.reject(this.failure)
    this.pending.clear()
  }

  private send(request: Request): Promise<void> {
    if (this.failure) return Promise.reject(this.failure)
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.worker.ref()
      this.worker.postMessage({ ...request, id } satisfies WriterRequest)
    })
  }

  exec(sql: string): Promise<void> {
    return this.send({ kind: "exec", sql })
  }

  run(ops: readonly WriteOp[]): Promise<void> {
    return this.send({ kind: "run", ops })
  }

  /**
   * Close the connection once every request sent before it has run; `closed`
   * settles when the thread is gone. The worker holds the process open until
   * then, so a caller awaiting `closed` is never left behind by its exit.
   * The thread is ended here once its reply is in: a worker that has closed
   * its port does not always exit by itself (Bun on Windows), and nothing
   * else is left for it to do.
   */
  close(): void {
    this.closing = true
    const end = () => { void this.worker.terminate() }
    void this.send({ kind: "close" }).then(end, end)
  }
}
