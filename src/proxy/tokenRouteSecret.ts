/**
 * The shared secret that `GET /profiles/access-tokens` and
 * `POST /profiles/injected-tokens` require on top of a loopback peer and Host.
 *
 * A loopback check alone admits every process that can reach 127.0.0.1: a
 * container on the host network, a VM forwarding to the host, another local
 * user. The secret narrows the token routes to whoever can read this
 * instance's config directory. Meridian creates it at start (0600, never
 * overwritten): written whole to a private temporary file, then linked into
 * place, so a reader never sees a partial file and a concurrent creator never
 * replaces the winner. Callers read it from the same file and send it in
 * `X-Meridian-Token-Secret`. Deleting the file rotates it: Meridian makes a
 * new one on the next token request or start.
 *
 * A file that is not a regular file of this user with no group or other
 * permission bits is refused rather than repaired: its value may already be
 * known to someone else.
 */
import { randomBytes, createHash, timingSafeEqual } from "node:crypto"
import { closeSync, fstatSync, linkSync, mkdirSync, openSync, readSync, unlinkSync, writeFileSync, constants } from "node:fs"
import { configDir, configPath } from "../configDir"

export const TOKEN_ROUTE_SECRET_FILE = "token-routes.secret"
export const TOKEN_ROUTE_SECRET_HEADER = "x-meridian-token-secret"
const SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/
const MAX_SECRET_BYTES = 64

function readSecret(path: string): string {
  // Non-blocking, so a FIFO planted at the path is refused below instead of hanging the open.
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) throw new Error(`${path} is not a regular file`)
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) throw new Error(`${path} belongs to another user`)
    if ((stat.mode & 0o077) !== 0) throw new Error(`${path} is readable by others; delete it so Meridian makes a new one`)
    if (stat.size > MAX_SECRET_BYTES) throw new Error(`${path} does not hold a Meridian token secret`)
    const buffer = Buffer.alloc(MAX_SECRET_BYTES + 1)
    const secret = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0)).toString("utf8").trim()
    if (!SECRET_PATTERN.test(secret)) throw new Error(`${path} does not hold a Meridian token secret`)
    return secret
  } finally {
    closeSync(fd)
  }
}

/** Publish a new secret at `path` unless one is already there. */
function publishSecret(path: string): void {
  const temporary = `${path}.${randomBytes(8).toString("hex")}.tmp`
  writeFileSync(temporary, `${randomBytes(32).toString("base64url")}\n`, { flag: "wx", mode: 0o600 })
  try {
    linkSync(temporary, path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
  } finally {
    unlinkSync(temporary)
  }
}

/** This instance's token secret, created on first use. Throws when the file is unusable. */
export function ensureTokenRouteSecret(): string {
  const path = configPath(TOKEN_ROUTE_SECRET_FILE)
  try {
    return readSecret(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
  mkdirSync(configDir(), { recursive: true, mode: 0o700 })
  publishSecret(path)
  return readSecret(path)
}

const digest = (value: string) => createHash("sha256").update(value).digest()

/** Whether `presented` is this instance's secret. Throws when the secret file is unusable. */
export function tokenRouteSecretMatches(presented: string | undefined, mode: "ensure" | "existing" = "ensure"): boolean {
  const secret = mode === "existing" ? readSecret(configPath(TOKEN_ROUTE_SECRET_FILE)) : ensureTokenRouteSecret()
  return presented !== undefined && timingSafeEqual(digest(presented), digest(secret))
}
