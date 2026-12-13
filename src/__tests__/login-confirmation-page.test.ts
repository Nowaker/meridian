/**
 * The Claude sign-in confirmation page: the plain no-script form, and the
 * automatic variant's script run against a fake form, fetch and timers. No
 * request leaves the process.
 */
import { describe, expect, it } from "bun:test"
import { CLAUDE_AUTO_CONFIRM_DECISIONS, renderLoginConfirmationPage } from "../telemetry/loginCallbackPage"

const FLOW_PATH = "/sign-in/claude/auto/flow_1"
const PROBE_URL = "http://localhost:54545/sign-in/claude/probe/flow_1"
const MARKER = "meridian-claude-loopback:flow_1"
const AUTO = { pasteHref: "/sign-in/claude/paste/flow_1", nonce: "n0nce" }

type FetchInit = RequestInit & { signal: AbortSignal }
type FetchCall = { url: string; init: FetchInit }

function scriptOf(html: string): string {
  const match = /<script nonce="[^"]*">([\s\S]*)<\/script>/.exec(html)
  if (!match?.[1]) throw new Error("page has no script")
  return match[1]
}

function harness(answer: (call: FetchCall) => Promise<Response>) {
  const calls: FetchCall[] = []
  const timers: Array<{ ms: number; fire: () => void }> = []
  const submitListeners: Array<(event: { isTrusted: boolean; preventDefault: () => void }) => void> = []
  const appended: Array<{ name: string; value: string }> = []
  const attributes = new Map<string, string>([["action", AUTO.pasteHref]])
  const status = { textContent: "" }
  const button = { attributes: new Map<string, string>(), setAttribute(name: string, value: string) { this.attributes.set(name, value) }, removeAttribute(name: string) { this.attributes.delete(name) } }
  let submitted: (value: { action: string | undefined; fields: Record<string, string> }) => void = () => {}
  const submission = new Promise<{ action: string | undefined; fields: Record<string, string> }>(resolve => { submitted = resolve })
  let submits = 0
  const form = {
    querySelector: (selector: string) => selector === "button" ? button : status,
    querySelectorAll: () => [],
    getAttribute: (name: string) => attributes.get(name),
    setAttribute: (name: string, value: string) => { attributes.set(name, value) },
    addEventListener: (_type: string, listener: (typeof submitListeners)[number]) => { submitListeners.push(listener) },
    append: (input: { name: string; value: string }) => { appended.push(input) },
    submit: () => {
      submits++
      submitted({ action: attributes.get("action"), fields: Object.fromEntries(appended.map(input => [input.name, input.value])) })
    },
  }
  const document = { querySelector: () => form, createElement: () => ({ type: "", name: "", value: "" }) }
  const fetch = (url: string, init: FetchInit) => {
    const call = { url, init }
    calls.push(call)
    return answer(call)
  }
  const setTimeout = (fire: () => void, ms: number) => { timers.push({ ms, fire }); return timers.length }
  const run = new Function("document", "fetch", "location", "setTimeout", "clearTimeout", "addEventListener", scriptOf(renderLoginConfirmationPage(AUTO)))
  run(document, fetch, { pathname: FLOW_PATH }, setTimeout, () => {}, () => {})
  const submit = (isTrusted = true) => {
    const event = { isTrusted, prevented: false, preventDefault() { this.prevented = true } }
    for (const listener of submitListeners) listener(event)
    return event
  }
  return { calls, timers, submit, submission, status, button, submits: () => submits }
}

const prepared = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } }))

function pending(call: FetchCall): Promise<Response> {
  return new Promise((_resolve, reject) => {
    call.init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))
  })
}

describe("renderLoginConfirmationPage", () => {
  it("keeps the plain same-origin form and no script without the automatic option", () => {
    const html = renderLoginConfirmationPage()
    expect(html).toContain('<form method="post"><button type="submit">Continue to Claude</button></form>')
    expect(html).not.toContain("<script")
  })

  it("escapes the paste action and the nonce, and offers one Continue control", () => {
    const html = renderLoginConfirmationPage({ pasteHref: '/x"><img src=x>', nonce: '"><b>' })
    expect(html).toContain('action="/x&quot;&gt;&lt;img src=x&gt;"')
    expect(html).toContain('<script nonce="&quot;&gt;&lt;b&gt;">')
    expect(html.match(/<button/g)?.length).toBe(1)
    expect(scriptOf(html)).not.toContain("/x")
  })
})

describe("automatic confirmation script", () => {
  it("does nothing until the form is submitted", () => {
    const page = harness(() => prepared({}))
    expect(page.calls).toEqual([])
    expect(page.timers).toEqual([])
  })

  it("prepares, probes the exact loopback URL without credentials, and continues with probe_ok", async () => {
    const page = harness(call => call.url === FLOW_PATH ? prepared({ probeUrl: PROBE_URL, marker: MARKER }) : Promise.resolve(new Response(MARKER)))
    expect(page.submit().prevented).toBe(true)
    expect(page.status.textContent).not.toBe("")
    expect(page.button.attributes.get("aria-disabled")).toBe("true")

    expect(await page.submission).toEqual({ action: FLOW_PATH, fields: { step: "continue", decision: CLAUDE_AUTO_CONFIRM_DECISIONS.ok } })
    const [prepare, probe] = page.calls
    expect(prepare?.init).toMatchObject({ method: "POST", credentials: "same-origin", redirect: "error", cache: "no-store" })
    expect(String(prepare?.init.body)).toBe("step=prepare")
    expect(probe?.url).toBe(PROBE_URL)
    expect(probe?.init).toMatchObject({ method: "GET", credentials: "omit", redirect: "manual", cache: "no-store" })
    expect(page.timers.map(timer => timer.ms)).toEqual([5000, 2000])
  })

  it("reports probe_mismatch for a different answer and for a non-success status", async () => {
    for (const answer of [new Response("someone else"), new Response(MARKER, { status: 404 })]) {
      const page = harness(call => call.url === FLOW_PATH ? prepared({ probeUrl: PROBE_URL, marker: MARKER }) : Promise.resolve(answer))
      page.submit()
      expect((await page.submission).fields.decision).toBe(CLAUDE_AUTO_CONFIRM_DECISIONS.mismatch)
    }
  })

  it("reports probe_unreachable when the probe request is rejected", async () => {
    const page = harness(call => call.url === FLOW_PATH ? prepared({ probeUrl: PROBE_URL, marker: MARKER }) : Promise.reject(new TypeError("Failed to fetch")))
    page.submit()
    expect((await page.submission).fields.decision).toBe(CLAUDE_AUTO_CONFIRM_DECISIONS.unreachable)
  })

  it("reports probe_timeout when the probe outlives its deadline", async () => {
    let probing: () => void = () => {}
    const started = new Promise<void>(resolve => { probing = resolve })
    const page = harness(call => {
      if (call.url === FLOW_PATH) return prepared({ probeUrl: PROBE_URL, marker: MARKER })
      probing()
      return pending(call)
    })
    page.submit()
    await started
    page.timers.find(timer => timer.ms === 2000)?.fire()
    expect((await page.submission).fields.decision).toBe(CLAUDE_AUTO_CONFIRM_DECISIONS.timeout)
  })

  it("reports probe_unavailable without probing when prepare yields no safe candidate", async () => {
    const unsafe = [
      {},
      { probeUrl: "https://localhost:54545/sign-in/claude/probe/flow_1", marker: MARKER },
      { probeUrl: "http://evil.example:54545/sign-in/claude/probe/flow_1", marker: MARKER },
      { probeUrl: "http://user:pw@localhost:54545/sign-in/claude/probe/flow_1", marker: MARKER },
      { probeUrl: `${PROBE_URL}#x`, marker: MARKER },
      { probeUrl: `${PROBE_URL}?x=1`, marker: MARKER },
      { probeUrl: "http://localhost:54545/callback", marker: MARKER },
      { probeUrl: PROBE_URL, marker: "" },
    ]
    for (const body of unsafe) {
      const page = harness(() => prepared(body))
      page.submit()
      expect((await page.submission).fields.decision).toBe(CLAUDE_AUTO_CONFIRM_DECISIONS.unavailable)
      expect(page.calls.map(call => call.url)).toEqual([FLOW_PATH])
    }
  })

  it("reports probe_unavailable when prepare fails or outlives its deadline", async () => {
    const failed = harness(() => Promise.resolve(new Response("no", { status: 409 })))
    failed.submit()
    expect((await failed.submission).fields.decision).toBe(CLAUDE_AUTO_CONFIRM_DECISIONS.unavailable)

    const slow = harness(pending)
    slow.submit()
    slow.timers.find(timer => timer.ms === 5000)?.fire()
    expect((await slow.submission).fields.decision).toBe(CLAUDE_AUTO_CONFIRM_DECISIONS.unavailable)
  })

  it("ignores repeated and untrusted submits and submits natively once", async () => {
    const page = harness(call => call.url === FLOW_PATH ? prepared({ probeUrl: PROBE_URL, marker: MARKER }) : Promise.resolve(new Response(MARKER)))
    expect(page.submit(false).prevented).toBe(true)
    expect(page.calls).toEqual([])
    page.submit()
    expect(page.submit().prevented).toBe(true)
    await page.submission
    expect(page.calls.filter(call => call.url === FLOW_PATH)).toHaveLength(1)
    expect(page.submits()).toBe(1)
  })
})
