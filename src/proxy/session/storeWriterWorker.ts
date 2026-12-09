/**
 * The session store's writer connection (storeDatabase.ts), on its own thread,
 * so BEGIN IMMEDIATE waiting for another process's write lock and COMMIT
 * waiting for its fsync never block the event loop. It runs one request at a
 * time, in the order they arrive, and keeps every statement it prepares for as
 * long as the connection lives: nothing on the main thread ever holds one.
 */
import { parentPort, workerData } from "node:worker_threads"
import { closeDriver, openDriver, type NativeDriverStatement } from "./bookkeeping/nativeDatabase"
import type { WriterReply, WriterRequest } from "./storeWriter"

const port = parentPort
if (!port) throw new Error("storeWriterWorker runs only as a worker thread")

const driver = openDriver((workerData as { path: string }).path)
const statements = new Map<string, NativeDriverStatement>()

function statement(sql: string): NativeDriverStatement {
  let prepared = statements.get(sql)
  if (!prepared) {
    prepared = driver.prepare(sql)
    statements.set(sql, prepared)
  }
  return prepared
}

/** SQLite's result-code name, the same from bun:sqlite (`code`) and node:sqlite (`errcode`). */
function sqliteCode(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined
  const code = (error as { code?: unknown }).code
  if (typeof code === "string" && code.startsWith("SQLITE_")) return code
  const errcode = (error as { errcode?: unknown }).errcode
  if (typeof errcode !== "number") return undefined
  return ({ 5: "SQLITE_BUSY", 6: "SQLITE_LOCKED", 19: "SQLITE_CONSTRAINT" } as Record<number, string>)[errcode & 0xff]
    ?? `SQLITE_ERROR_${errcode}`
}

function handle(request: WriterRequest): void {
  switch (request.kind) {
    case "exec":
      driver.exec(request.sql)
      return
    case "run": {
      // Prepare every statement before running any, so a statement that does
      // not compile leaves the transaction untouched.
      const prepared = request.ops.map(([sql, params]) => [statement(sql), params] as const)
      for (const [compiled, params] of prepared) compiled.run(...params)
      return
    }
    case "close":
      for (const compiled of statements.values()) if ("finalize" in compiled) compiled.finalize()
      statements.clear()
      closeDriver(driver)
      return
  }
}

port.on("message", (request: WriterRequest) => {
  let reply: WriterReply
  try {
    handle(request)
    reply = { id: request.id, ok: true }
  } catch (error) {
    reply = { id: request.id, ok: false, message: error instanceof Error ? error.message : String(error), code: sqliteCode(error) }
  }
  port.postMessage(reply)
  if (request.kind === "close") port.close()
})
