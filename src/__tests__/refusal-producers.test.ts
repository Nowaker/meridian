/**
 * No refusal without `error.recovery`: every error object the proxy builds as
 * a literal states one, or is named below as a route no model request takes.
 * `errorEnvelope` and `errorFrame` need no entry: their type requires it.
 */
import { expect, it } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import ts from "typescript"

const ROOT = join(import.meta.dir, "..", "proxy")

/** Files whose errors never answer a Claude or ChatGPT model request. */
const OTHER_SURFACES = [
  /^antigravity/, /^backends\/antigravity/, // a separate provider with its own contract
  /^design\.ts$/, // Claude Design's sign-in
  /^debugCapture\.ts$/, // the recorder a debug capture's child talks to
]

/** Management routes in server.ts, by their words. */
const MANAGEMENT = [
  "Antigravity is not enabled",
  "is answered only to loopback clients", // the drain, sign-in fence and reachability controls
  "/drain is not answered to browser pages",
  "message: error.message }", "body could not be read", "body must be JSON", "message: options }", // their bodies
  "body must contain only a UUID fenceId", "Another restart worker owns the sign-in fence",
  "Unknown profile: ",
  "Request body must be JSON with a 'code' field.", "Run /design-login to authorize Claude Design",
  'type: "upstream_error", message: err instanceof Error ? err.message : String(err)', // Claude Design's proxy
]

const named = (literal: ts.ObjectLiteralExpression, name: string) =>
  literal.properties.find(property => property.name && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) && property.name.text === name)

function errorLiterals(path: string): Array<{ line: number; text: string }> {
  const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true)
  const found: Array<{ line: number; text: string }> = []
  const visit = (node: ts.Node): void => {
    if (ts.isObjectLiteralExpression(node)) {
      const error = named(node, "error")
      const value = error && ts.isPropertyAssignment(error) ? error.initializer : undefined
      if (value && ts.isObjectLiteralExpression(value) && named(value, "message") && !named(value, "recovery")) {
        found.push({ line: source.getLineAndCharacterOfPosition(value.getStart()).line + 1, text: value.getText().replace(/\s+/g, " ") })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

it("finds no error literal without a recovery on a model request's way", () => {
  const files = readdirSync(ROOT, { recursive: true, encoding: "utf8" }).filter(file => file.endsWith(".ts"))
  expect(files.length).toBeGreaterThan(50)
  const missing = files.filter(file => !OTHER_SURFACES.some(surface => surface.test(file))).flatMap(file =>
    errorLiterals(join(ROOT, file)).map(({ line, text }) => ({ at: `${relative(ROOT, join(ROOT, file))}:${line}`, text })))
    .filter(({ text }) => !MANAGEMENT.some(message => text.includes(message)))
  expect(missing).toEqual([])
})
