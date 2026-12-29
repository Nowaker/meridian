/**
 * The secret Meridians of one fleet share for `GET /session-transfer/:id`
 * (sessionTransfer.ts). Whoever holds it may read conversations, so it is a
 * secret of its own: never the token route secret, which guards logins.
 *
 * Meridian only reads it; the fleet's main machine creates it and hands it to
 * every machine, which keeps `session-transfer.secret` in its config
 * directory, 0600. Line one is the secret; an optional line two is the one it
 * replaced and until when (ms since the epoch) that one is still accepted,
 * so a change needs no restart: `<previous> <until>`. The file is read on
 * every use. A file that is not a regular file of this user, or that group or
 * others may read, is refused: its value may already be known to someone else.
 * Secrets are compared in constant time and never logged. They travel as
 * `Authorization: Bearer <secret>`, the header the access log of the Caddy in
 * front of each Meridian writes as REDACTED by itself: a header of Meridian's
 * own name would be logged in clear.
 */
import { createHash, timingSafeEqual } from "node:crypto"
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs"
import { configPath } from "../configDir"

export const SESSION_TRANSFER_SECRET_FILE = "session-transfer.secret"
const SECRET = /^[A-Za-z0-9_-]{43}$/
const MAX_FILE_BYTES = 256

export interface SessionTransferSecrets {
  readonly current: string
  readonly previous?: { readonly secret: string; readonly until: number }
}

/** The secrets in the file, undefined when there is none. Throws when the file is unusable. */
export function readSessionTransferSecrets(path = configPath(SESSION_TRANSFER_SECRET_FILE)): SessionTransferSecrets | undefined {
  let fd: number
  try {
    // Non-blocking, so a FIFO planted at the path is refused below instead of hanging the open.
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) throw new Error(`${path} is not a regular file`)
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) throw new Error(`${path} belongs to another user`)
    if ((stat.mode & 0o077) !== 0) throw new Error(`${path} is readable by others`)
    if (stat.size > MAX_FILE_BYTES) throw new Error(`${path} does not hold session transfer secrets`)
    const buffer = Buffer.alloc(MAX_FILE_BYTES + 1)
    const lines = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0)).toString("utf8").trim().split("\n")
    const current = lines[0]?.trim() ?? ""
    if (!SECRET.test(current) || lines.length > 2) throw new Error(`${path} does not hold session transfer secrets`)
    if (lines.length === 1) return { current }
    const [secret = "", until = ""] = lines[1]!.trim().split(/\s+/)
    if (!SECRET.test(secret) || !/^\d{1,16}$/.test(until)) throw new Error(`${path} does not hold session transfer secrets`)
    return { current, previous: { secret, until: Number(until) } }
  } finally {
    closeSync(fd)
  }
}

const digest = (value: string) => createHash("sha256").update(value).digest()

/** The secret an `Authorization` header carries, or undefined when it carries none in that form. */
export function bearerSecret(authorization: string | undefined): string | undefined {
  const match = authorization === undefined ? null : /^Bearer ([A-Za-z0-9_-]{43})$/.exec(authorization)
  return match?.[1]
}

/** Whether `presented` is the current secret, or the previous one while it is still accepted. */
export function sessionTransferSecretMatches(presented: string | undefined, secrets: SessionTransferSecrets | undefined, now = Date.now()): boolean {
  if (presented === undefined || secrets === undefined) return false
  const given = digest(presented)
  const current = timingSafeEqual(given, digest(secrets.current))
  const previous = secrets.previous !== undefined && timingSafeEqual(given, digest(secrets.previous.secret)) && now < secrets.previous.until
  return current || previous
}
