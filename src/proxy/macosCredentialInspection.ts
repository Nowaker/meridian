import { execFile } from "node:child_process"
import { fileURLToPath } from "node:url"
import { LiveStateInTestError, inTemporaryDirectory, inTestProcess } from "../liveState"

type CredentialInspection = "apple-tool" | "absent" | "incompatible" | "unavailable"
type CredentialItem = { readonly service: string; readonly account: string }

export function inspectMacosCredential(item: CredentialItem, signal?: AbortSignal): Promise<CredentialInspection> {
  const args = [item.service, item.account]
  if (process.platform !== "darwin" || signal?.aborted || args.some((id) => !id || id.includes("\0") || Buffer.from(id).toString() !== id)) {
    return Promise.resolve("unavailable")
  }

  const moduleUrl = new URL(import.meta.url)
  const runningFromSource = moduleUrl.pathname.endsWith("/src/proxy/macosCredentialInspection.ts")
  const helper = fileURLToPath(new URL(
    runningFromSource
      ? "../../dist/native/meridian-macos-credential-inspection"
      : "./native/meridian-macos-credential-inspection",
    moduleUrl,
  ))
  if (inTestProcess() && !inTemporaryDirectory(helper)) {
    return Promise.reject(new LiveStateInTestError("the login Keychain", "mock macosCredentialCommand and macosCredentialInspection"))
  }
  return new Promise((resolve) => {
    execFile(helper, args, {
      encoding: "utf8",
      killSignal: "SIGKILL",
      maxBuffer: 64,
      signal,
      timeout: 1_500,
    }, (error, stdout) => {
      if (error || signal?.aborted) return resolve("unavailable")
      switch (stdout) {
        case "apple-tool\n": return resolve("apple-tool")
        case "absent\n": return resolve("absent")
        case "incompatible\n": return resolve("incompatible")
        default: return resolve("unavailable")
      }
    })
  })
}
