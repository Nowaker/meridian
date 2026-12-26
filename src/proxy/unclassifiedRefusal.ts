/**
 * The recovery of a failure Meridian cannot name, and the record of what it
 * said, so that the wording can be given a reason later. Credentials and
 * e-mail or network addresses are taken out before the text is kept.
 */
import { scrubSecrets } from "../errorReporting/event"
import { diagnosticLog } from "../telemetry"
import { recoveryFor, type RefusalRecovery } from "./refusal"

const MAX_TEXT = 1_000
const EMAIL = /[^\s"'<>()[\]{},;:=]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi
const IPV4 = /\b\d{1,3}(?:\.\d{1,3}){3}\b/g
const IPV6 = /(?<![\w:])(?:[0-9a-f]{0,4}:){3,7}[0-9a-f]{0,4}(?![\w:])/gi

export function unclassifiedRefusal(text: string, requestId?: string): RefusalRecovery {
  const said = scrubSecrets(text).replace(EMAIL, "<address>").replace(IPV4, "<address>").replace(IPV6, "<address>")
    .replace(/\s+/g, " ").trim().slice(0, MAX_TEXT)
  const message = `unclassified refusal: ${said || "(no text)"}`
  diagnosticLog.log({ level: "warn", category: "error", message, requestId })
  console.warn(`[PROXY] ${requestId ? `${requestId} ` : ""}${message}`)
  return recoveryFor("unclassified")
}
