import { ChildProcess } from "node:child_process"
import { PassThrough, Writable } from "node:stream"
import { finished } from "node:stream/promises"

export function fakeHookCommand(output: string, onClose: (stdin: string) => void, finishAfter?: Promise<void>): ChildProcess {
  const child = new ChildProcess()
  const chunks: Buffer[] = []
  const stdin = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk)
      callback()
    },
  })
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  Object.defineProperties(child, {
    stdin: { value: stdin },
    stdout: { value: stdout },
    stderr: { value: stderr },
  })

  stdin.once("finish", () => {
    const drained = Promise.all([finished(stdout, { cleanup: true }), finished(stderr, { cleanup: true })])
    stdout.end(output)
    stderr.end()
    child.emit("exit", 0, null)
    void Promise.all([drained, finishAfter]).then(() => {
      child.emit("close", 0, null)
      onClose(Buffer.concat(chunks).toString("utf8"))
    }, (error: unknown) => child.emit("error", error))
  })
  return child
}
