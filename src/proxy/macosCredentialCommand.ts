import { execFile } from "node:child_process"
import { LiveStateInTestError, inTestProcess } from "../liveState"

export type MacosCredentialItem = {
  readonly service: string
  readonly account: string
}

export type MacosCredentialOwnership = "apple-tool" | "absent" | "incompatible" | "unavailable"

export type MacosCredentialCommandOptions = {
  // Use the same search list as security and prove exact, unambiguous ownership from metadata alone.
  readonly inspect: (item: MacosCredentialItem, signal: AbortSignal) => Promise<MacosCredentialOwnership>
  readonly timeoutMs?: number
  readonly securityCommand?: readonly [file: string, ...prefix: string[]]
}

export type MacosCredentialFailure =
  | "invalid-scope" | "invalid-value" | "value-too-large"
  | "incompatible-owner" | "precheck-failed" | "not-found" | "already-exists"
  | "command-failed" | "timeout"

type Failure = { readonly ok: false; readonly kind: MacosCredentialFailure }
type ReadResult = { readonly ok: true; readonly value: Buffer } | Failure
type WriteResult = { readonly ok: true } | Failure
type OwnershipResult = { readonly ok: true; readonly ownership: "apple-tool" | "absent" } | Failure
type CommandResult = { readonly ok: true; readonly stdout: Buffer; readonly stderr: Buffer } | Failure

const SECURITY_COMMAND = ["/usr/bin/security"] as const
const COMMAND_TIMEOUT_MS = 5000
const OUTPUT_LIMIT_BYTES = 64 * 1024
// Apple's interactive parser splits at 4095 bytes before consuming the newline.
const INTERACTIVE_LINE_LIMIT_BYTES = 4095
const ITEM_NOT_FOUND_EXIT_CODE = 44 // errSecItemNotFound (-25300), truncated by wait(2)
const DUPLICATE_ITEM_EXIT_CODE = 45 // errSecDuplicateItem (-25299), truncated by wait(2)

function failure(kind: MacosCredentialFailure): Failure {
  return { ok: false, kind }
}

function validScopePart(value: string): boolean {
  return value.length > 0 && !/[\x00-\x1f\x7f]/.test(value) && Buffer.from(value).toString("utf8") === value
}

async function checkOwnership(
  item: MacosCredentialItem, inspect: MacosCredentialCommandOptions["inspect"], signal: AbortSignal,
): Promise<OwnershipResult> {
  if (!validScopePart(item.service) || !validScopePart(item.account)) return failure("invalid-scope")

  let onAbort: () => void = () => undefined
  const expired = new Promise<"timeout">((resolve) => {
    onAbort = () => resolve("timeout")
    signal.addEventListener("abort", onAbort, { once: true })
  })
  try {
    const outcome = await Promise.race([expired, inspect(item, signal)])
    if (signal.aborted) return failure("timeout")
    switch (outcome) {
      case "apple-tool":
      case "absent":
        return { ok: true, ownership: outcome }
      case "incompatible":
        return failure("incompatible-owner")
      case "timeout":
        return failure("timeout")
      case "unavailable":
      default:
        return failure("precheck-failed")
    }
  } catch {
    return failure(signal.aborted ? "timeout" : "precheck-failed")
  } finally {
    signal.removeEventListener("abort", onAbort)
  }
}

function runSecurity(
  options: MacosCredentialCommandOptions, signal: AbortSignal,
  invocation: { readonly args: readonly string[]; readonly input?: string },
): Promise<CommandResult> {
  if (!options.securityCommand && inTestProcess()) {
    return Promise.reject(new LiveStateInTestError("the login Keychain", "mock macosCredentialCommand or pass a securityCommand"))
  }
  const [file, ...prefix] = options.securityCommand ?? SECURITY_COMMAND
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(failure("timeout"))
    let stdinFinished = false
    try {
      const child = execFile(file, [...prefix, ...invocation.args], {
        encoding: "buffer", shell: false, signal, killSignal: "SIGKILL", maxBuffer: OUTPUT_LIMIT_BYTES,
      }, (error, stdout, stderr) => {
        if (signal.aborted) return resolve(failure("timeout"))
        if (error?.code === ITEM_NOT_FOUND_EXIT_CODE) return resolve(failure("not-found"))
        if (error?.code === DUPLICATE_ITEM_EXIT_CODE) return resolve(failure("already-exists"))
        if (error || (invocation.input !== undefined && !stdinFinished)) return resolve(failure("command-failed"))
        resolve({ ok: true, stdout, stderr })
      })
      child.stdin?.once("error", () => { stdinFinished = false })
      child.stdin?.end(invocation.input, (error?: Error | null) => { stdinFinished = !error })
    } catch {
      resolve(failure("command-failed"))
    }
  })
}

// `find -w` conflates opaque bytes with stored ASCII hex. `find -g` marks its own hex framing.
function parsePassword(stderr: Buffer): Buffer | null {
  const output = stderr.toString("latin1")
  if (!output.startsWith("password: ") || !output.endsWith("\n")) return null
  const display = output.slice("password: ".length, -1)
  if (display.includes("\n") || display.includes("\r")) return null
  if (display === "") return Buffer.alloc(0)

  const binary = /^0x((?:[0-9A-F]{2})+) (?: "[\x20-\x7e]*")?$/.exec(display)?.[1]
  if (binary) return Buffer.from(binary, "hex")
  if (/^"[ -\[\]-~]*"$/.test(display)) return Buffer.from(display.slice(1, -1), "ascii")
  return null
}

function quoteSecurityArgument(value: string): string {
  return `"${value.replace(/["\\]/g, "\\$&")}"`
}

function writeSecurityLine(item: MacosCredentialItem, value: Uint8Array, update: boolean): string | null {
  // -U is an upsert, not an update-only primitive. For confirmed absence, omit it so a concurrent creator wins.
  const prefix = `add-generic-password${update ? " -U" : ""} -s ${quoteSecurityArgument(item.service)} -a ${quoteSecurityArgument(item.account)}`
  const payloadLimit = INTERACTIVE_LINE_LIMIT_BYTES - Buffer.byteLength(`${prefix} -w \n`)
  if (value.byteLength > payloadLimit) return null

  const bytes = Buffer.from(value)
  const text = bytes.toString("utf8")
  // Apple's tokenizer unescapes the quotes/backslashes; -w then stores the strlen-delimited bytes.
  if (!/[\x00-\x1f\x7f]/.test(text) && Buffer.from(text).equals(bytes)) {
    const quoted = quoteSecurityArgument(text)
    if (Buffer.byteLength(quoted) <= payloadLimit) return `${prefix} -w ${quoted}\n`
  }

  return bytes.length * 2 <= payloadLimit ? `${prefix} -X ${bytes.toString("hex")}\n` : null
}

export function macosCredentialValueFits(item: MacosCredentialItem, value: Uint8Array): boolean {
  return value.byteLength > 0 && validScopePart(item.service) && validScopePart(item.account)
    && writeSecurityLine(item, value, true) !== null
}

export async function readMacosCredential(
  item: MacosCredentialItem, options: MacosCredentialCommandOptions,
): Promise<ReadResult> {
  const target = { ...item }
  const signal = AbortSignal.timeout(options.timeoutMs ?? COMMAND_TIMEOUT_MS)
  const checked = await checkOwnership(target, options.inspect, signal)
  if (!checked.ok) return checked
  if (checked.ownership === "absent") return failure("not-found")

  const output = await runSecurity(options, signal, {
    args: ["find-generic-password", "-s", target.service, "-a", target.account, "-g"],
  })
  if (!output.ok) return output
  const value = parsePassword(output.stderr)
  return value === null ? failure("command-failed") : { ok: true, value }
}

export async function writeMacosCredential(
  item: MacosCredentialItem, value: Uint8Array, options: MacosCredentialCommandOptions,
): Promise<WriteResult> {
  const target = { ...item }
  const signal = AbortSignal.timeout(options.timeoutMs ?? COMMAND_TIMEOUT_MS)
  const checked = await checkOwnership(target, options.inspect, signal)
  if (!checked.ok) return checked
  if (value.byteLength === 0) return failure("invalid-value")

  const input = writeSecurityLine(target, value, checked.ownership === "apple-tool")
  if (input === null) return failure("value-too-large")
  const output = await runSecurity(options, signal, { args: ["-i"], input })
  if (!output.ok) return output
  return output.stderr.length === 0 && output.stdout.length === 0 ? { ok: true } : failure("command-failed")
}
