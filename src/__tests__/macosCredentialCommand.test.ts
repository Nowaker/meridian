import { describe, expect, test } from "bun:test"
import { macosCredentialValueFits, readMacosCredential, writeMacosCredential } from "../proxy/macosCredentialCommand"
import type { MacosCredentialCommandOptions } from "../proxy/macosCredentialCommand"

const item = { service: "Claude Code-credentials-12ab34cd", account: "local user" }
const bytes = Buffer.from([0, 10, 34, 92, 255])
const largeJson = JSON.stringify({ sample: 'café "quotes" and \\ slashes', padding: "x".repeat(2400) })
const largeStoredHex = Buffer.from(JSON.stringify({ padding: "x".repeat(1200) })).toString("hex")

const fakeSecurity = String.raw`
const fs = require("node:fs")
const [service, account, fixture, ...args] = process.argv.slice(1)
const input = fs.readFileSync(0, "utf8")
if (fixture === "hang") setInterval(() => {}, 60000)
else if (fixture === "silent") process.exitCode = 0
else if (fixture === "error") {
  process.stdout.write("synthetic private stdout\n")
  process.stderr.write("synthetic private diagnostic\n")
} else if (fixture === "duplicate") {
  process.stderr.write("security: SecKeychainItemCreateFromContent (<default>): The specified item already exists in the keychain.\n")
  process.stderr.write("add-generic-password: returned -25299\n")
  process.exitCode = 45
} else if (args[0] === "find-generic-password" && args.includes("-g")) {
  if (args[args.indexOf("-s") + 1] !== service || args[args.indexOf("-a") + 1] !== account || input) {
    process.exitCode = 44
  } else {
    process.stdout.write("nonsecret synthetic item metadata\n")
    process.stderr.write("password: " + fixture + "\n")
  }
} else if (args.length === 1 && args[0] === "-i") {
  const expected = "add-generic-password" + (fixture === "create" ? "" : " -U") +
    ' -s "' + service + '" -a "' + account + '"'
  const payload = input.startsWith(expected) ? input.slice(expected.length) : ""
  const textArg = /^ -w ("(?:[^"\\\r\n]|\\["\\])*")\n$/.exec(payload)?.[1]
  const hexArg = /^ -X ((?:[0-9a-f]{2})+)\n$/.exec(payload)?.[1]
  const received = textArg ? Buffer.from(JSON.parse(textArg)) : Buffer.from(hexArg ?? "", "hex")
  const expectedBytes = fixture === "large-json" ? Buffer.from(${JSON.stringify(largeJson)})
    : fixture === "large-stored-hex" ? Buffer.from(${JSON.stringify(largeStoredHex)})
    : fixture === "limit-text" ? Buffer.from("x".repeat(4011)) : Buffer.from([0, 10, 34, 92, 255])
  if (Buffer.byteLength(input) > 4095 || !received.equals(expectedBytes)) {
    process.stderr.write("synthetic rejected input\n")
  }
} else process.exitCode = 2
`

function options(fixture: string, metadata: "apple-tool" | "absent" | "incompatible" | "unavailable" = "apple-tool"): MacosCredentialCommandOptions {
  return {
    inspect: async () => metadata,
    securityCommand: [process.execPath, "-e", fakeSecurity, "--", item.service, item.account, fixture],
  }
}

describe("macOS scoped Keychain command", () => {
  test.each([
    ['"7b7d"', Buffer.from("7b7d")],
    ['" {"raw":true} "', Buffer.from(' {"raw":true} ')],
    ['0x000A225CFF  "\\000\\012"\\134\\377"', bytes],
    ["0x000AFF ", Buffer.from([0, 10, 255])],
    ["", Buffer.alloc(0)],
  ])("returns the stored bytes without interpreting payload encoding (%s)", async (display, expected) => {
    expect(await readMacosCredential(item, options(display))).toEqual({ ok: true, value: expected })
  })

  test("forwards the same scope to metadata and to the password lookup", async () => {
    const inspect: MacosCredentialCommandOptions["inspect"] = async (scope) =>
      scope.service === item.service && scope.account === item.account ? "apple-tool" : "incompatible"

    expect(await readMacosCredential(item, { ...options('"fixture"'), inspect }))
      .toEqual({ ok: true, value: Buffer.from("fixture") })
  })

  test.each([
    ["absent", "not-found"],
    ["incompatible", "incompatible-owner"],
    ["unavailable", "precheck-failed"],
  ] as const)("does not read password data for %s metadata", async (metadata, kind) => {
    expect(await readMacosCredential(item, options('"would read if invoked"', metadata)))
      .toEqual({ ok: false, kind })
  })

  test("does not return an echoed secret from failed or ambiguous read output", async () => {
    expect(await readMacosCredential(item, options("error"))).toEqual({ ok: false, kind: "command-failed" })
  })

  test.each([
    ["update", "apple-tool"],
    ["create", "absent"],
  ] as const)("asks Apple to %s one item, with binary data confined to stdin", async (fixture, metadata) => {
    expect(await writeMacosCredential(item, bytes, options(fixture, metadata))).toEqual({ ok: true })
  })

  test.each([
    ["large-json", largeJson],
    ["large-stored-hex", largeStoredHex],
  ])("preserves %s bytes too long for -X through the single stdin line", async (fixture, text) => {
    expect(await writeMacosCredential(item, Buffer.from(text), options(fixture))).toEqual({ ok: true })
  })

  test("does not write data for an incompatible owner", async () => {
    expect(await writeMacosCredential(item, bytes, options("update", "incompatible")))
      .toEqual({ ok: false, kind: "incompatible-owner" })
  })

  test("rejects a duplicate during create rather than retrying as an update", async () => {
    expect(await writeMacosCredential(item, bytes, options("duplicate", "absent")))
      .toEqual({ ok: false, kind: "already-exists" })
  })

  test("rejects a zero exit with a diagnostic and returns no command output", async () => {
    expect(await writeMacosCredential(item, bytes, options("error"))).toEqual({ ok: false, kind: "command-failed" })
  })

  test("rejects a line break in the scope before passing input to security -i", async () => {
    expect(await writeMacosCredential({ ...item, service: "fixture\nsecond line" }, bytes, options("silent")))
      .toEqual({ ok: false, kind: "invalid-scope" })
  })

  test("refuses a command line that Apple's stdin reader would split", async () => {
    expect(await writeMacosCredential(item, Buffer.alloc(2048), options("silent")))
      .toEqual({ ok: false, kind: "value-too-large" })
  })

  test("counts encoded UTF-8 bytes, not characters, against Apple's line limit", async () => {
    expect(await writeMacosCredential(item, Buffer.from("é".repeat(2050)), options("silent")))
      .toEqual({ ok: false, kind: "value-too-large" })
  })

  test("writes text whose encoded command fits exactly before Apple's line split", async () => {
    expect(await writeMacosCredential(item, Buffer.from("x".repeat(4011)), options("limit-text")))
      .toEqual({ ok: true })
  })

  test("preflight reserves update overhead and counts quote escapes in the text budget", () => {
    expect([
      macosCredentialValueFits(item, Buffer.from("x".repeat(4011))),
      macosCredentialValueFits(item, Buffer.from("x".repeat(4012))),
      macosCredentialValueFits(item, Buffer.from("x".repeat(4009) + '"')),
      macosCredentialValueFits(item, Buffer.from("x".repeat(4010) + '"')),
    ]).toEqual([true, false, true, false])
  })

  test("terminates a command that does not complete by the deadline", async () => {
    expect(await writeMacosCredential(item, bytes, { ...options("hang"), timeoutMs: 250 }))
      .toEqual({ ok: false, kind: "timeout" })
  })
})
