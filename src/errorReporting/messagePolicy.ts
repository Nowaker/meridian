/**
 * What the text of an error may say when it leaves the process.
 *
 * An error's type, stack and causes are what an issue is grouped and found by.
 * Its message is free text, and free text routinely quotes what was being
 * worked on: a request body, the input of a JSON parse, a header value. That
 * cannot be told from diagnostics by looking at it, so a message is kept only
 * up to the first quotation, bracket or line break. The exception is an error
 * the engine itself raises, whose quotations are names from the source code.
 *
 * Pure leaf module, like `event.ts`. Secrets and e-mail addresses are replaced
 * by the caller (`scrubSecrets`) before anything is cut here, so that no cut
 * leaves half a token its pattern no longer matches.
 */

const MAX_MESSAGE = 200
/** Longer than a name in source code, so a quotation of data. */
const MAX_QUOTED_NAME = 40
const CUT = "<cut>"

/** An apostrophe inside a word opens no quotation. */
const QUOTE = /["`\u201c\u201d\u201e]|(?<![A-Za-z])'/
const DATA_START = new RegExp(`${QUOTE.source}|[{[]`)
/** The engine errors that do quote data: `Header 'x' has invalid value: '...'`, `"..." is an invalid header value`. */
const QUOTES_A_VALUE = /invalid (?:header )?value/i

const ENGINE_ERRORS: readonly object[] = [TypeError.prototype, ReferenceError.prototype, RangeError.prototype]

/**
 * Raised by the engine as far as can be told: exactly one of its classes, and
 * without the `code` that marks an API's complaint about an argument, which
 * goes on to show the argument. A SyntaxError quotes what it could not parse.
 */
function fromEngine(error: Error): boolean {
  return ENGINE_ERRORS.includes(Object.getPrototypeOf(error)) && (error as { code?: unknown }).code === undefined
}

/** Where a quotation starts that is too long to be a name, or never ends; the length of the text when there is none. */
function longQuotation(text: string): number {
  let from = 0
  for (;;) {
    const opened = QUOTE.exec(text.slice(from))
    if (opened === null) return text.length
    const start = from + opened.index
    const end = text.indexOf(opened[0], start + 1)
    if (end === -1 || end - start > MAX_QUOTED_NAME) return start
    from = end + 1
  }
}

export function sendableMessage(scrubbed: string, error?: Error): string {
  const line = scrubbed.split(/[\r\n\u2028\u2029]/, 1)[0]!
  const quotesNames = error !== undefined && fromEngine(error) && !QUOTES_A_VALUE.test(line)
  const dataAt = quotesNames ? longQuotation(line) : line.search(DATA_START)
  const kept = line.slice(0, Math.min(dataAt === -1 ? line.length : dataAt, MAX_MESSAGE))
  return kept.length === scrubbed.length ? kept : `${kept.trimEnd()} ${CUT}`.trimStart()
}

const NAME = /^[A-Za-z_$][\w$-]{0,39}$/
const MAX_FIELDS = 20

/** A thrown value that is no Error: what kind it is and the names of its fields, never a value. */
export function describeNonError(value: unknown): string {
  if (value === null) return "null"
  if (typeof value !== "object") return typeof value
  let kind = "Object"
  try {
    if (Array.isArray(value)) return "Array"
    const name: unknown = value.constructor?.name
    if (typeof name === "string" && NAME.test(name)) kind = name
    const fields = Object.keys(value).filter((key) => NAME.test(key)).slice(0, MAX_FIELDS)
    return fields.length === 0 ? kind : `${kind} with fields ${fields.join(", ")}`
  } catch {
    // A proxy or getter that throws; its error is not the one being reported.
    return kind
  }
}

/** The code and system call of the outermost error that has a code, in the forms the runtime gives them. */
export function systemErrorTags(errors: readonly unknown[]): { readonly code?: string; readonly syscall?: string } {
  for (const error of errors) {
    if (!(error instanceof Error)) continue
    const { code, syscall } = error as { code?: unknown; syscall?: unknown }
    if (typeof code !== "string" || !/^[A-Z][A-Z0-9_]{1,63}$/.test(code)) continue
    return { code, ...(typeof syscall === "string" && /^[a-z][a-z0-9_]{1,31}$/i.test(syscall) ? { syscall } : {}) }
  }
  return {}
}
