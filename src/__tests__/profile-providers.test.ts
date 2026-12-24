/**
 * Provider groups, chips and brand colours on / and /profiles.
 *
 * profileProviders.ts ships browser source, so the module tests evaluate that
 * exact text, as profile-facts.test.ts does. The page tests run each page's
 * own inline script against a stub document and call its render functions,
 * so what is asserted about a card is the markup the browser receives.
 */
import { describe, expect, test } from "bun:test"
import { createContext, runInContext } from "node:vm"
import { landingHtml } from "../telemetry/landing"
import { themeCss } from "../telemetry/profileBar"
import { profilePageHtml } from "../telemetry/profilePage"
import {
  HIDDEN_PROVIDERS_KEY,
  PROFILE_PROVIDERS,
  PROVIDERS_NONE_SHOWN_HTML,
  profileProvidersCss,
  profileProvidersJs,
} from "../telemetry/profileProviders"
import {
  HIDDEN_LOGIN_STATES_KEY,
  LOGIN_STATES,
  LOGIN_STATES_NONE_SHOWN_HTML,
  profileLoginStatesJs,
} from "../telemetry/profileLoginStates"
import { isUnusableJs } from "../telemetry/profileSpent"
import { FULL_RESETS_KEY, FULL_RESETS_NONE_SHOWN_HTML, profileFullResetsJs } from "../telemetry/profileFullResets"
import { freeResetView } from "../telemetry/freeResets"
import { profileFactsJs } from "../telemetry/profileFacts"

interface Group { provider: string; items: unknown[] }
interface Slot { item: unknown; provider: string; place: number; size: number }
interface Providers {
  providerOf(p: unknown): string
  group(items: unknown[], keyOf: (item: never) => string): Group[]
  slots(groups: Group[]): Slot[]
  readHidden(storage: unknown): string[]
  visibleIn(id: string, present: string[], hidden: string[]): boolean
  isHidden(id: string): boolean
  visible(id: string, present: string[]): boolean
  fromLocation(): void
  setHidden(id: string, hide: boolean): void
  showAll(): void
  anyShown(present: string[]): boolean
  chipsHtml(groups: Group[]): string
  headingHtml(group: Group, hidden: boolean): string
  badgeHtml(id: string, extraClass?: string): string
  syncChips(root: unknown): void
  onClick(target: unknown): string | null
}

class MemoryStorage {
  readonly data = new Map<string, string>()
  getItem(key: string): string | null { return this.data.has(key) ? this.data.get(key)! : null }
  setItem(key: string, value: string): void { this.data.set(key, String(value)) }
  removeItem(key: string): void { this.data.delete(key) }
}

function loadProviders(storage?: unknown, at?: Address): Providers {
  return new Function("localStorage", "location", "history", profileProvidersJs + "\nreturn meridianProviders;")(storage, at?.location, at?.history) as Providers
}

/**
 * A page address the scripts can read and rewrite: location follows the
 * href, and history.replaceState moves it and records the new address.
 */
interface Address {
  location: { href: string; hash: string; search: string; pathname: string; origin: string; port: string; hostname: string; host: string }
  history: { state: unknown; replaceState(state: unknown, title: string, url: string): void }
  replaced: string[]
}

function address(href: string): Address {
  let url = new URL(href)
  const replaced: string[] = []
  const location = {
    get href() { return url.toString() }, set href(v: string) { url = new URL(v, url) },
    get hash() { return url.hash }, set hash(v: string) { url.hash = v },
    get search() { return url.search },
    get pathname() { return url.pathname },
    get origin() { return url.origin },
    get port() { return url.port },
    get hostname() { return url.hostname },
    get host() { return url.host },
  }
  const history = {
    state: null as unknown,
    replaceState(_state: unknown, _title: string, next: string) { url = new URL(next, url); replaced.push(url.toString()) },
  }
  return { location, history, replaced }
}

const claude = (id: string, extra: Record<string, unknown> = {}) => ({ id, type: "claude-max", loggedIn: true, loginState: "authenticated", ...extra })
const seat = (id: string, extra: Record<string, unknown> = {}) => ({ id, provider: "chatgpt", type: "chatgpt", seat: `seat-${id}`, loggedIn: true, loginState: "authenticated", ...extra })
const signedOut = { loggedIn: false, loginState: "needs_login" }
/** The saved order interleaves the providers on purpose: the pages must group it anyway. */
const mixed = () => [seat("g1"), claude("c1", { isActive: true }), seat("g2", { isActive: true }), claude("c2")]

describe("which provider an account belongs to", () => {
  const p = loadProviders()

  test("a seat says chatgpt; a Claude account says nothing and is Claude", () => {
    expect(p.providerOf({ provider: "chatgpt" })).toBe("chatgpt")
    expect(p.providerOf({ type: "chatgpt" })).toBe("chatgpt")
    expect(p.providerOf({ type: "claude-max" })).toBe("claude")
    expect(p.providerOf({ type: "api" })).toBe("claude")
    expect(p.providerOf({})).toBe("claude")
    expect(p.providerOf(null)).toBe("claude")
  })

  test("a provider id no entry claims is not a provider", () => {
    expect(p.providerOf({ provider: "constructor" })).toBe("claude")
    expect(p.providerOf({ provider: "toString" })).toBe("claude")
  })
})

describe("grouping", () => {
  const p = loadProviders()
  const ids = (groups: Group[]) => JSON.parse(JSON.stringify(groups.map(g => [g.provider, g.items.map(i => (i as { id: string }).id)])))

  test("groups come in registry order, each keeping its items' order", () => {
    expect(ids(p.group(mixed(), p.providerOf))).toEqual([["claude", ["c1", "c2"]], ["chatgpt", ["g1", "g2"]]])
  })

  test("a provider with no accounts has no group", () => {
    expect(ids(p.group([seat("a"), seat("b")], p.providerOf))).toEqual([["chatgpt", ["a", "b"]]])
  })

  test("a key no provider claims keeps its cards, after the known groups", () => {
    const items = [{ id: "x", k: "elsewhere" }, { id: "y", k: "chatgpt" }, { id: "z", k: "claude" }]
    expect(ids(p.group(items, (i: { k: string }) => i.k))).toEqual([["claude", ["z"]], ["chatgpt", ["y"]], ["elsewhere", ["x"]]])
  })

  test("slots flatten the groups in drawing order, with each card's place in its own group", () => {
    const slots = p.slots(p.group(mixed(), p.providerOf)).map(s => [(s.item as { id: string }).id, s.provider, s.place, s.size])
    expect(JSON.parse(JSON.stringify(slots))).toEqual([
      ["c1", "claude", 0, 2], ["c2", "claude", 1, 2], ["g1", "chatgpt", 0, 2], ["g2", "chatgpt", 1, 2],
    ])
  })
})

describe("the chip choice is remembered", () => {
  test("hiding a provider persists it, and the next page load reads it back", () => {
    const storage = new MemoryStorage()
    const first = loadProviders(storage)
    expect(first.isHidden("chatgpt")).toBe(false)
    first.setHidden("chatgpt", true)
    expect(storage.getItem(HIDDEN_PROVIDERS_KEY)).toBe('["chatgpt"]')
    const reloaded = loadProviders(storage)
    expect(reloaded.isHidden("chatgpt")).toBe(true)
    expect(reloaded.isHidden("claude")).toBe(false)
    reloaded.showAll()
    expect(storage.getItem(HIDDEN_PROVIDERS_KEY)).toBe("[]")
    expect(loadProviders(storage).isHidden("chatgpt")).toBe(false)
  })

  test("garbage, unknown ids and duplicates in storage hide nothing they should not", () => {
    const p = loadProviders()
    const stored = (raw: string | null) => JSON.parse(JSON.stringify(p.readHidden({ getItem: () => raw })))
    expect(stored(null)).toEqual([])
    expect(stored("{not json")).toEqual([])
    expect(stored('{"chatgpt":true}')).toEqual([])
    expect(stored('["chatgpt","chatgpt","antigravity",7,"constructor"]')).toEqual(["chatgpt"])
    expect(JSON.parse(JSON.stringify(p.readHidden({ getItem: () => { throw new Error("blocked") } })))).toEqual([])
  })

  test("blocked storage still toggles for the page in hand", () => {
    const blocked = { getItem: () => { throw new Error("blocked") }, setItem: () => { throw new Error("blocked") } }
    const p = loadProviders(blocked)
    p.setHidden("claude", true)
    expect(p.isHidden("claude")).toBe(true)
  })
})

describe("chips", () => {
  test("a lone provider gets no chips and cannot be hidden", () => {
    const storage = new MemoryStorage()
    storage.setItem(HIDDEN_PROVIDERS_KEY, '["chatgpt"]')
    const p = loadProviders(storage)
    const groups = p.group([seat("a"), seat("b")], p.providerOf)
    expect(p.chipsHtml(groups)).toBe("")
    expect(p.visible("chatgpt", ["chatgpt"])).toBe(true)
    expect(p.anyShown(["chatgpt"])).toBe(true)
  })

  test("one chip per provider with accounts, pressed while shown, with its count", () => {
    const storage = new MemoryStorage()
    storage.setItem(HIDDEN_PROVIDERS_KEY, '["chatgpt"]')
    const p = loadProviders(storage)
    const html = p.chipsHtml(p.group([...mixed(), seat("g3")], p.providerOf))
    const chips = [...html.matchAll(/data-provider-chip="([^"]+)" aria-pressed="(true|false)"/g)].map(m => [m[1], m[2]])
    expect(chips).toEqual([["claude", "true"], ["chatgpt", "false"]])
    expect(html).toContain('class="provider-chip provider-chatgpt"')
    expect(html).toContain('<span class="provider-chip-count">3</span>')
    expect(html).toContain('title="Show ChatGPT seats"')
    expect(html).toContain('title="Hide Claude accounts"')
  })

  test("with every chip off nothing is shown, and Show all brings everything back", () => {
    const storage = new MemoryStorage()
    const p = loadProviders(storage)
    const present = ["claude", "chatgpt"]
    p.setHidden("claude", true)
    expect(p.visible("claude", present)).toBe(false)
    expect(p.visible("chatgpt", present)).toBe(true)
    p.setHidden("chatgpt", true)
    expect(p.anyShown(present)).toBe(false)
    const showAll = { closest: () => ({ getAttribute: () => "*" }) }
    expect(p.onClick(showAll)).toBe("*")
    expect(p.anyShown(present)).toBe(true)
    expect(storage.getItem(HIDDEN_PROVIDERS_KEY)).toBe("[]")
    expect(PROVIDERS_NONE_SHOWN_HTML).toContain('data-provider-chip="*"')
  })

  test("a click on a chip toggles its provider; a click elsewhere is not a chip click", () => {
    const p = loadProviders(new MemoryStorage())
    const chip = { closest: () => ({ getAttribute: () => "chatgpt" }) }
    expect(p.onClick(chip)).toBe("chatgpt")
    expect(p.isHidden("chatgpt")).toBe(true)
    expect(p.onClick(chip)).toBe("chatgpt")
    expect(p.isHidden("chatgpt")).toBe(false)
    expect(p.onClick({ closest: () => null })).toBeNull()
  })

  test("syncChips updates the chips in place", () => {
    const p = loadProviders(new MemoryStorage())
    const attrs: Record<string, Record<string, string>> = { claude: {}, chatgpt: {} }
    const chip = (id: string) => ({
      getAttribute: (k: string) => (k === "data-provider-chip" ? id : null),
      setAttribute: (k: string, v: string) => { attrs[id]![k] = v },
    })
    const root = { querySelectorAll: () => [chip("claude"), chip("chatgpt")] }
    p.setHidden("claude", true)
    p.syncChips(root)
    expect(attrs.claude).toEqual({ "aria-pressed": "false", title: "Show Claude accounts" })
    expect(attrs.chatgpt).toEqual({ "aria-pressed": "true", title: "Hide ChatGPT seats" })
  })
})

describe("brand colours", () => {
  const token = (name: string) => themeCss.match(new RegExp(`--${name}:\\s*([^;]+);`))?.[1]?.trim()
  const rgbOf = (hex: string) => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16))

  test("Claude is #c15f3c and ChatGPT #74aa9c, the latter clear of the violet --accent2", () => {
    expect(token("claude")).toBe("#c15f3c")
    expect(token("chatgpt")).toBe("#74aa9c")
    expect(token("accent2")).toBe("#bc8cff")
  })

  test("every provider has its three tokens, and -rgb and -bright derive from the brand", () => {
    for (const { id } of PROFILE_PROVIDERS) {
      const brand = token(id)
      expect(brand, `--${id}`).toMatch(/^#[0-9a-f]{6}$/)
      expect(token(`${id}-rgb`), `--${id}-rgb`).toBe(rgbOf(brand!).join(","))
      // 30% toward white, each channel rounded either way.
      const bright = rgbOf(token(`${id}-bright`)!)
      rgbOf(brand!).forEach((c, i) => expect(Math.abs(bright[i]! - (c + (255 - c) * 0.3)), `--${id}-bright channel ${i}`).toBeLessThanOrEqual(0.5))
    }
  })

  test("a card's provider class points --brand at that provider's tokens", () => {
    for (const { id } of PROFILE_PROVIDERS) {
      expect(profileProvidersCss).toContain(
        `.provider-${id} { --brand: var(--${id}); --brand-bright: var(--${id}-bright); --brand-rgb: var(--${id}-rgb); }`,
      )
    }
  })

  for (const [name, html] of [["landing", landingHtml], ["profiles", profilePageHtml]] as const) {
    test(`${name}: the active card's border and ring are its provider's brand`, () => {
      const rule = html.slice(html.indexOf("  .profile-card.active {"), html.indexOf("}", html.indexOf("  .profile-card.active {")))
      expect(rule).toContain("border-color: var(--brand, var(--accent))")
      expect(rule).toContain("box-shadow: 0 0 0 1px var(--brand, var(--accent))")
    })

    test(`${name}: embeds the provider module and its CSS exactly once`, () => {
      expect(html.split("var meridianProviders = (function () {").length - 1).toBe(1)
      expect(html.split(".provider-chips { display: flex;").length - 1).toBe(1)
    })
  }

  test("landing: hovering a switchable card lights it in the brighter brand", () => {
    expect(landingHtml).toContain(".profile-card.switchable:hover { border-color: var(--brand-bright, var(--accent));")
  })

  test("landing: the activation strip is a 12px band of the card's brand, inked to read on every brand", () => {
    const css = landingHtml.slice(0, landingHtml.indexOf("</style>"))
    const rule = (selector: string) => css.slice(css.indexOf(`  ${selector} {`), css.indexOf("}", css.indexOf(`  ${selector} {`)))
    const strip = rule(".card-strip")
    for (const decl of ["position: absolute;", "top: 0; left: 0; right: 0;", "height: 12px;", "background: var(--brand, var(--accent));",
      "color: var(--on-brand);", "font-size: 9px;", "text-transform: uppercase;", "text-align: center;"]) expect(strip).toContain(decl)
    const hint = rule(".card-strip.strip-hint")
    expect(hint).toContain("background: var(--brand-bright, var(--accent));")
    expect(hint).toContain("clip-path: inset(0 0 100% 0);")
    expect(css).toContain(".profile-card.switchable:hover > .strip-hint, .profile-card.switchable:focus-visible > .strip-hint { clip-path: inset(0); }")
    // Hover lifts a dimmed card's fade; keyboard focus lifts it from the hint, which it reveals.
    expect(css).toContain(".profile-card.spend-fading:focus-visible > .strip-hint, .profile-card.spend-spent:focus-visible > .strip-hint { filter: none; opacity: 1; }")
    // The fade dims a card's children; the active strip is spared with the name row.
    expect(css).toContain(".profile-card.active.spend-fading > .card-strip, .profile-card.active.spend-spent > .card-strip { filter: none; opacity: 1; }")
    expect(css).not.toContain(".switch-hint")
    expect(themeCss).toContain("--on-brand:       #000000;")
  })

  test("landing: the strip's ink clears WCAG AA on each brand and its hover tint", () => {
    const hex = (name: string) => themeCss.match(new RegExp(`--${name}:\\s+(#[0-9a-f]{6});`))![1]!
    const luminance = (h: string) => {
      const [r, g, b] = [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255)
        .map(v => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
    }
    const contrast = (a: string, b: string) => {
      const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
      return (hi! + 0.05) / (lo! + 0.05)
    }
    for (const p of PROFILE_PROVIDERS) {
      expect(contrast(hex(p.id), hex("on-brand"))).toBeGreaterThanOrEqual(4.5)
      expect(contrast(hex(`${p.id}-bright`), hex("on-brand"))).toBeGreaterThanOrEqual(4.5)
    }
  })

  test("landing: on a phone, a card that can show a strip has room for it above its name row", () => {
    expect(landingHtml).toContain("  @media (max-width: 720px) {\n    .profile-card.active, .profile-card.switchable { padding-top: 18px; }\n  }")
  })

  test("landing: a needs-login border is solid red, and an active card keeps its brand ring outside it", () => {
    // Beside the Claude brand the red differs in hue alone, which a protanope
    // cannot see; the active card's ring, which this rule leaves alone, is what
    // still says which account is active.
    const css = landingHtml.slice(0, landingHtml.indexOf("</style>"))
    expect(css).toContain(".profile-card.needs-login { border-color: var(--red); }")
    expect(css).not.toContain(".profile-card.active.needs-login")
    expect(css).not.toContain("dashed")
    // Declared after the active rule, so red wins the border and the ring stays.
    expect(css.indexOf(".profile-card.needs-login {")).toBeGreaterThan(css.indexOf(".profile-card.active {"))
  })

  test("landing: a spent active card dims its figures, never its name row", () => {
    // The spent badge lives in that row, and with the Active strip it is what
    // says which account is serving and why the rest of the card is dimmed.
    const spare = ".profile-card.active.spend-fading > .profile-head, .profile-card.active.spend-spent > .profile-head { filter: none; opacity: 1; }"
    expect(landingHtml).toContain(spare)
    expect(landingHtml.indexOf(spare)).toBeGreaterThan(landingHtml.indexOf(".profile-card.spend-fading > *, .profile-card.spend-spent > * {"))
  })

  test("landing: a spent card never dims a refresh's outcome", () => {
    // Its states are told apart by colour; greyed, "refreshed" and "rate
    // limited" read alike on the very card someone just refreshed.
    const spare = ".profile-card.spend-fading > .refresh-outcome, .profile-card.spend-spent > .refresh-outcome { filter: none; opacity: 1; }"
    expect(landingHtml).toContain(spare)
    expect(landingHtml.indexOf(spare)).toBeGreaterThan(landingHtml.indexOf(".profile-card.spend-fading > *, .profile-card.spend-spent > * {"))
  })

  test("profiles: under the wide layout a provider heading spans the card grid and leaves spacing to its gap", () => {
    expect(profileProvidersCss).toContain("grid-column: 1 / -1;")
    expect(profilePageHtml).toContain('html[data-layout="wide"] #content > .provider-group-head { margin-bottom: 0; }')
  })

  test("profiles: the switch button is in the brand of the account it switches to", () => {
    expect(profilePageHtml).toContain(".switch-btn.switch-to { color: var(--brand-bright, var(--accent)); border-color: var(--brand, var(--accent)); }")
  })
})

// ---------------------------------------------------------------------------
// The pages themselves, run against a stub document.
// ---------------------------------------------------------------------------

type Stub = Record<string, unknown> & { innerHTML: string; hidden: boolean; attrs: Map<string, string> }

function stubElement(): Stub {
  const attrs = new Map<string, string>()
  let text = ""
  const el = {
    attrs, hidden: false, value: "", innerHTML: "", style: {}, dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    addEventListener() {}, removeEventListener() {},
    setAttribute: (k: string, v: string) => { attrs.set(k, String(v)) },
    getAttribute: (k: string) => (attrs.has(k) ? attrs.get(k)! : null),
    removeAttribute: (k: string) => { attrs.delete(k) },
    querySelector: () => null, querySelectorAll: () => [],
    replaceChildren() {}, appendChild() {}, focus() {}, closest: () => null,
    getBoundingClientRect: () => ({ top: 0, height: 0 }),
  }
  Object.defineProperty(el, "textContent", { get: () => text, set: (v: unknown) => { text = String(v) } })
  return el as unknown as Stub
}

interface Page {
  run<T>(expression: string): T
  element(id: string): Stub
  select(selector: string, elements: unknown[]): void
  /** Runs the page's window listeners for an event, as the browser would. */
  dispatch(type: string): void
  /** Clicks a chip; `selector` names its group's attribute when it is not a provider's. */
  clickChip(rootId: string, id: string, selector?: string): void
  at: Address
}

function loadPage(html: string, storage: MemoryStorage, href = "http://127.0.0.1:3459/"): Page {
  const at = address(href)
  const listeners = new Map<string, Array<() => void>>()
  const clicks = new Map<string, Array<(event: { target: unknown }) => void>>()
  const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1] ?? "").join("\n")
  const elements = new Map<string, Stub>()
  const selections = new Map<string, unknown[]>()
  const element = (id: string) => {
    if (!elements.has(id)) {
      const el = stubElement()
      el.addEventListener = (type: string, fn: (event: { target: unknown }) => void) => {
        if (type === "click") clicks.set(id, [...(clicks.get(id) ?? []), fn])
      }
      elements.set(id, el)
    }
    return elements.get(id)!
  }
  const document = {
    getElementById: element,
    querySelector: (s: string) => selections.get(s)?.[0] ?? null,
    querySelectorAll: (s: string) => selections.get(s) ?? [],
    addEventListener() {},
    activeElement: null,
    // What esc() relies on: textContent in, escaped markup out.
    createElement: () => {
      let text = ""
      return {
        set textContent(v: unknown) { text = String(v) },
        get textContent() { return text },
        get innerHTML() { return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;") },
      }
    },
  }
  const sandbox: Record<string, unknown> = {
    document, localStorage: storage, URL, AbortController, console,
    location: at.location,
    history: at.history,
    navigator: { clipboard: { writeText() {} } },
    fetch: () => new Promise(() => {}),
    setInterval: () => 0, clearInterval() {}, setTimeout: () => 0, clearTimeout() {},
    requestAnimationFrame: () => 0, cancelAnimationFrame() {},
    MutationObserver: class { observe() {} disconnect() {} },
    addEventListener(type: string, fn: () => void) { listeners.set(type, [...(listeners.get(type) ?? []), fn]) },
    alert() {}, innerHeight: 800, scrollY: 0, scrollTo() {},
  }
  sandbox.window = sandbox
  // One context for the page's life: Bun's runInNewContext makes a new one
  // per call, and a later call would not see what the page's functions see.
  const context = createContext(sandbox)
  runInContext(script, context)
  return {
    run: <T>(expression: string) => runInContext(expression, context) as T,
    element,
    select: (selector, list) => { selections.set(selector, list) },
    dispatch: type => { for (const fn of listeners.get(type) ?? []) fn() },
    clickChip: (rootId, id, selector = "[data-provider-chip]") => {
      const target = { closest: (s: string) => (s === selector ? { getAttribute: () => id } : null) }
      for (const fn of clicks.get(rootId) ?? []) fn({ target })
    },
    at,
  }
}

/** Opening tags of the cards, in drawing order: their classes and attributes. */
function cardsOf(html: string) {
  return [...html.matchAll(/<div class="profile-card ([^"]*)"([^>]*)>/g)].map(m => {
    const attr = (name: string) => m[2]!.match(new RegExp(` ${name}="([^"]*)"`))?.[1] ?? null
    return { classes: m[1]!.split(" "), id: attr("data-id"), group: attr("data-group"), index: attr("data-index"), loginState: attr("data-login-state"), hidden: / hidden(\s|$)/.test(m[2]!) }
  })
}

const headingsOf = (html: string) => [...html.matchAll(/<div class="provider-group-head provider-(\w+)" data-group="\w+" role="heading" aria-level="3"( hidden)?>/g)].map(m => [m[1], !!m[2]])
const orderIndexes = (html: string) => [...html.matchAll(/<span class="order-index">(\d+)<\/span>/g)].map(m => Number(m[1]))

describe("the landing page draws one grid, grouped by provider", () => {
  const section = (storage: MemoryStorage, profiles: unknown[]) =>
    loadPage(landingHtml, storage).run<{ html: string }>(
      `profileSection(null, {}, ${JSON.stringify({ profiles, routing: "active" })}, { auth: { loggedIn: true } })`,
    ).html

  test("Claude first, then ChatGPT, each under its heading, in the saved order", () => {
    const html = section(new MemoryStorage(), mixed())
    expect(cardsOf(html).map(c => [c.id, c.group])).toEqual([["c1", "claude"], ["c2", "claude"], ["g1", "chatgpt"], ["g2", "chatgpt"]])
    expect(headingsOf(html)).toEqual([["claude", false], ["chatgpt", false]])
    expect(html.indexOf('data-group="chatgpt" role="heading"')).toBeLessThan(html.indexOf('data-id="g1"'))
    expect(html.indexOf('data-id="c2"')).toBeLessThan(html.indexOf('data-group="chatgpt" role="heading"'))
  })

  test("one active card per provider, each carrying its provider's class, stripe and badge", () => {
    const cards = cardsOf(section(new MemoryStorage(), mixed()))
    expect(cards.filter(c => c.classes.includes("active")).map(c => [c.id, c.classes[0]])).toEqual([["c1", "provider-claude"], ["g2", "provider-chatgpt"]])
    for (const c of cards) expect(c.classes[0]).toBe(`provider-${c.group}`)
    const html = section(new MemoryStorage(), mixed())
    expect(html).toContain('<span class="provider-pill provider-badge">Claude</span>')
    expect(html).toContain('<span class="provider-pill provider-badge">ChatGPT</span>')
  })

  test("handles number each provider from 1, while indexes run across the page", () => {
    const html = section(new MemoryStorage(), mixed())
    expect(orderIndexes(html)).toEqual([1, 2, 1, 2])
    expect(cardsOf(html).map(c => c.index)).toEqual(["0", "1", "2", "3"])
    expect(html).toContain("a card moves only among its provider")
  })

  test("chips show both providers, and a hidden one's cards stay in the page, hidden", () => {
    const storage = new MemoryStorage()
    storage.setItem(HIDDEN_PROVIDERS_KEY, '["chatgpt"]')
    const html = section(storage, mixed())
    expect(html).toContain('data-provider-chip="claude" aria-pressed="true"')
    expect(html).toContain('data-provider-chip="chatgpt" aria-pressed="false"')
    expect(cardsOf(html).map(c => [c.id, c.hidden])).toEqual([["c1", false], ["c2", false], ["g1", true], ["g2", true]])
    expect(headingsOf(html)).toEqual([["claude", false], ["chatgpt", true]])
    expect(html).toContain('<div class="provider-none" hidden>')
  })

  test("with every provider hidden, the page says so and offers Show all", () => {
    const storage = new MemoryStorage()
    storage.setItem(HIDDEN_PROVIDERS_KEY, '["claude","chatgpt"]')
    const html = section(storage, mixed())
    expect(html).toContain(`<div class="provider-none">${PROVIDERS_NONE_SHOWN_HTML}</div>`)
  })

  test("a ChatGPT-only instance: no chips or headings, the brand still on every card", () => {
    const storage = new MemoryStorage()
    storage.setItem(HIDDEN_PROVIDERS_KEY, '["chatgpt"]')
    const html = section(storage, [seat("a"), seat("b", { isActive: true }), seat("c")])
    expect(html).not.toContain("data-provider-chip")
    expect(headingsOf(html)).toEqual([])
    expect(cardsOf(html).map(c => [c.id, c.classes.includes("provider-chatgpt"), c.classes.includes("active"), c.hidden]))
      .toEqual([["a", true, false, false], ["b", true, true, false], ["c", true, false, false]])
  })

  test("a provider's only card gets no handle", () => {
    const html = section(new MemoryStorage(), [claude("c1", { isActive: true }), seat("g1"), seat("g2", { isActive: true })])
    expect(orderIndexes(html)).toEqual([1, 2])
    expect(html.indexOf('class="drag-handle"')).toBeGreaterThan(html.indexOf('data-id="g1"'))
  })
})

describe("the landing page marks activation with a strip across a card's top", () => {
  const render = (q: unknown, pl: unknown) =>
    loadPage(landingHtml, new MemoryStorage()).run<{ html: string }>(
      `profileSection(${JSON.stringify(q)}, {}, ${JSON.stringify(pl)}, { auth: { loggedIn: true } })`,
    ).html
  /** Each card's id and the strip drawn as its first child, if any. */
  const strips = (html: string) =>
    [...html.matchAll(/<div class="profile-card [^"]*"[^>]* data-id="(\w+)"[^>]*>(?:<div class="(card-strip[^"]*)">([^<]*)<\/div>)?/g)]
      .map(m => [m[1], m[2] ?? null, m[3] ?? null])

  test("the active card of each provider says Active; every switchable one offers Click to activate", () => {
    const html = render(null, { profiles: mixed(), routing: "active" })
    expect(strips(html)).toEqual([
      ["c1", "card-strip", "Active"],
      ["c2", "card-strip strip-hint", "Click to activate"],
      ["g1", "card-strip strip-hint", "Click to activate"],
      ["g2", "card-strip", "Active"],
    ])
    expect(html).not.toContain("switch-hint")
  })

  test("the strip is the active card's only Active label: no pill repeats it in the name row", () => {
    const html = render(null, { profiles: mixed(), routing: "active" })
    expect(html.split('<div class="card-strip">Active</div>').length - 1).toBe(2)
    expect(html).not.toContain("active-pill")
    expect(landingHtml.slice(0, landingHtml.indexOf("</style>"))).not.toContain(".active-pill")
  })

  test("name row badges sit one container gap apart, with no margin of their own to stack on it", () => {
    // The row's gap alone spaces the name from the first badge and each badge
    // from the next; a badge margin would add to it between badges only.
    const rules = (html: string, selector: string) => {
      const css = html.slice(0, html.indexOf("</style>")) + profileProvidersCss
      return [...css.matchAll(new RegExp(`(?:^|[\\s,}])${selector.replace(/[.-]/g, "\\$&")}(?:[\\s,][^{]*)?\\{([^}]*)\\}`, "g"))].map(m => m[1]!)
    }
    const nameRow = rules(landingHtml, ".profile-name").join("")
    expect(nameRow).toContain("display: flex;")
    expect(nameRow).toContain("gap: 8px;")
    for (const badge of [".provider-pill", ".provider-badge", ".plan-chip", ".pool-chip", ".spend-pill"]) {
      expect(rules(landingHtml, badge).length).toBeGreaterThan(0)
      for (const body of rules(landingHtml, badge)) expect(body).not.toMatch(/margin/)
    }
    expect(rules(profilePageHtml, ".profile-card-header").join("")).toContain("gap: 8px 12px;")
    for (const body of rules(profilePageHtml, ".profile-badge")) expect(body).not.toMatch(/margin/)
  })

  test("pure priority routing gives a Claude card no strip, while a seat keeps its own", () => {
    const html = render(null, { profiles: mixed(), routing: "priority", profileOrder: ["c1", "c2", "g1", "g2"] })
    expect(strips(html)).toEqual([
      ["c1", null, null],
      ["c2", null, null],
      ["g1", "card-strip strip-hint", "Click to activate"],
      ["g2", "card-strip", "Active"],
    ])
  })

  test("an active card that needs a login keeps its strip beside the needs-login flag", () => {
    const html = render(null, { profiles: [claude("c1", { isActive: true, ...signedOut }), claude("c2")], routing: "active" })
    expect(strips(html)[0]).toEqual(["c1", "card-strip", "Active"])
    expect(html).toMatch(/<div class="profile-card provider-claude active needs-login"/)
  })

  test("a seat's credits pace takes the row's full width, with no label", () => {
    const quota = {
      id: "g1",
      credits: { hasCredits: true, unlimited: false, overageLimitReached: false, balance: 62500 },
      creditsPolicy: "reserve",
      creditsBurn: { status: "burning", creditsPerHour: 40000, windowMinutes: 60, turns: 12, mix: [{ model: "gpt-6-sol", share: 1 }], approximate: [] },
    }
    const html = render({ profiles: [quota] }, { profiles: mixed(), routing: "active" })
    expect(html).toContain('"><span class="w-credits-note credits-pace">after all seats\u2019 plan limits; lasts ~1h34m at current pace</span></div>')
    expect(html).not.toContain('<span class="w-label">lasts</span>')
  })
})

describe("the profiles page draws the same groups", () => {
  const rendered = (storage: MemoryStorage, profiles: unknown[]) => {
    const page = loadPage(profilePageHtml, storage)
    page.run(`lastProfiles = ${JSON.stringify({ profiles })}; render(lastProfiles, null)`)
    return { page, html: page.element("content").innerHTML, chips: page.element("profiles-provider-chips").innerHTML }
  }

  test("grouped cards, one active per provider, chips beside the search", () => {
    const { html, chips } = rendered(new MemoryStorage(), mixed())
    const cards = cardsOf(html)
    expect(cards.map(c => [c.id, c.group, c.index])).toEqual([["c1", "claude", "0"], ["c2", "claude", "1"], ["g1", "chatgpt", "2"], ["g2", "chatgpt", "3"]])
    expect(cards.filter(c => c.classes.includes("active")).map(c => [c.id, c.classes[0]])).toEqual([["c1", "provider-claude"], ["g2", "provider-chatgpt"]])
    expect(headingsOf(html)).toEqual([["claude", false], ["chatgpt", false]])
    expect(orderIndexes(html)).toEqual([1, 2, 1, 2])
    expect(chips).toContain('data-provider-chip="claude" aria-pressed="true"')
    expect(chips).toContain('data-provider-chip="chatgpt" aria-pressed="true"')
  })

  test("the provider badge replaces a seat's type badge; a Claude account keeps its type", () => {
    const { html } = rendered(new MemoryStorage(), mixed())
    expect(html).toContain('<span class="profile-badge provider-badge">Claude</span><span class="profile-badge badge-type">claude-max</span>')
    expect(html).toContain('<span class="profile-badge provider-badge">ChatGPT</span>')
    expect(html).not.toContain('badge-type">chatgpt<')
    expect(html).toContain('class="switch-btn switch-to"')
  })

  test("the header badge names an account's allowance, with its plan and tier on hover, in place of the type", () => {
    const { html } = rendered(new MemoryStorage(), [
      claude("c1", { isActive: true, allowance: "20x", planLabel: "Claude Max 20x", rateLimitTier: "default_claude_max_20x" }),
      claude("c2", { allowance: "5x", planLabel: "Claude Max 5x" }),
      claude("c3"),
      seat("g1", { isActive: true, allowance: "1x", planLabel: "ChatGPT Plus" }),
    ])
    expect(html).toContain('<span class="profile-badge provider-badge">Claude</span><span class="profile-badge badge-type" title="Claude Max 20x \u00b7 default_claude_max_20x">20x</span>')
    expect(html).toContain('<span class="profile-badge provider-badge">Claude</span><span class="profile-badge badge-type" title="Claude Max 5x">5x</span>')
    expect(html).toContain('<span class="profile-badge provider-badge">ChatGPT</span><span class="profile-badge badge-type" title="ChatGPT Plus">1x</span>')
    expect(html.split('badge-type">claude-max<').length - 1).toBe(1)
  })

  test("a chip and the search compose; the count covers only the providers on screen", () => {
    const storage = new MemoryStorage()
    const { page } = rendered(storage, mixed())
    const card = (id: string, group: string) => {
      const el = stubElement()
      el.attrs.set("data-id", id)
      el.attrs.set("data-group", group)
      return el
    }
    const cards = [card("c1", "claude"), card("c2", "claude"), card("g1", "chatgpt"), card("g2", "chatgpt")]
    const head = (group: string) => { const el = stubElement(); el.attrs.set("data-group", group); return el }
    const heads = [head("claude"), head("chatgpt")]
    page.select("#content .profile-card[data-id]", cards)
    page.select("#content .provider-group-head", heads)
    const shown = () => cards.filter(c => !c.hidden).map(c => c.attrs.get("data-id"))

    page.run("meridianProviders.setHidden('chatgpt', true); applyProfileFilter()")
    expect(shown()).toEqual(["c1", "c2"])
    expect(heads.map(h => h.hidden)).toEqual([false, true])
    expect(page.element("profiles-provider-none").hidden).toBe(true)

    page.run("setProfileQuery('c2')")
    expect(shown()).toEqual(["c2"])
    expect(page.element("profiles-filter-count").textContent).toBe("1 of 2")

    page.run("setProfileQuery('g1')")
    expect(shown()).toEqual([])
    expect(heads.map(h => h.hidden)).toEqual([true, true])
    expect(page.element("profiles-no-match").hidden).toBe(false)

    page.run("setProfileQuery(''); meridianProviders.setHidden('claude', true); applyProfileFilter()")
    expect(shown()).toEqual([])
    expect(page.element("profiles-provider-none").hidden).toBe(false)
    expect(storage.getItem(HIDDEN_PROVIDERS_KEY)).toBe('["chatgpt","claude"]')
  })

  test("a card updating after a sign-in stays visible during a search for its old email", () => {
    const storage = new MemoryStorage()
    const profiles = [claude("c1", { email: "old@example.com" }), claude("c2", { email: "other@example.com" })]
    // A seat on the page too, so turning the Claude chip off is not refused
    // as hiding the last provider.
    const { page } = rendered(storage, [...profiles, seat("g1")])
    const cards = ["c1", "c2"].map(id => {
      const el = stubElement()
      el.attrs.set("data-id", id)
      el.attrs.set("data-group", "claude")
      return el
    })
    page.select("#content .profile-card[data-id]", cards)
    const shown = () => cards.filter(c => !c.hidden).map(c => c.attrs.get("data-id"))
    page.run("setProfileQuery('old@example.com')")
    expect(shown()).toEqual(["c1"])

    // The re-login landed on another account: the email changed under the
    // search, and the card is still updating.
    const updating = [claude("c1", { email: "new@example.com", factsRefresh: { state: "updating", since: 1 } }), profiles[1]]
    page.run(`lastProfiles = ${JSON.stringify({ profiles: updating })}; applyProfileFilter()`)
    expect(shown()).toEqual(["c1"])
    expect(page.element("profiles-filter-count").textContent).toBe("1 of 2")

    // The page's own memory of the sign-in keeps it too, before the server says so.
    page.run(`lastProfiles = ${JSON.stringify({ profiles: [claude("c1", { email: "new@example.com" }), profiles[1]] })}; applyProfileFilter()`)
    expect(shown()).toEqual([])
    page.run("meridianCardStatus.beginUpdate('c1'); applyProfileFilter()")
    expect(shown()).toEqual(["c1"])

    // A hidden provider still hides it: the exemption is from the search only.
    page.run("meridianProviders.setHidden('claude', true); applyProfileFilter()")
    expect(shown()).toEqual([])
  })

  test("a link to an account of a hidden provider shows that provider again", () => {
    const storage = new MemoryStorage()
    storage.setItem(HIDDEN_PROVIDERS_KEY, '["chatgpt"]')
    const page = loadPage(profilePageHtml, storage)
    page.run(`lastProfiles = ${JSON.stringify({ profiles: mixed() })}; render(lastProfiles, null)`)
    const target = stubElement()
    target.attrs.set("data-group", "chatgpt")
    page.element("profile-g1").getAttribute = target.getAttribute
    page.run("location.hash = '#g1'; jumpToProfileAnchor()")
    expect(page.run<boolean>("meridianProviders.isHidden('chatgpt')")).toBe(false)
    expect(storage.getItem(HIDDEN_PROVIDERS_KEY)).toBe("[]")
  })

  test("every card can be removed, each through its own provider's route", () => {
    const { page, html } = rendered(new MemoryStorage(), mixed())
    const removeButtons = [...html.matchAll(/title="(Remove [a-z]+)" onclick="startRemove\(&quot;([^&]+)&quot;\)"/g)].map(m => [m[2], m[1]])
    expect(removeButtons).toEqual([["c1", "Remove profile"], ["c2", "Remove profile"], ["g1", "Remove seat"], ["g2", "Remove seat"]])

    page.run("var removeRoutes = []; fetch = function (url, init) { removeRoutes.push([url, init.body]); return new Promise(function () {}); }")
    page.run("commitRemove('c2'); commitRemove('g1')")
    expect(page.run<string[][]>("removeRoutes")).toEqual([
      ["/profiles/claude/remove", '{"profile":"c2"}'],
      ["/profiles/chatgpt/remove", '{"profile":"g1"}'],
    ])
  })
})

// ---------------------------------------------------------------------------
// Login-state chips: Authenticated, Expires soon, Needs auth.
// ---------------------------------------------------------------------------

interface LoginStates {
  stateOf(p: unknown): string
  counts(states: string[]): Record<string, number>
  isHidden(id: string): boolean
  visible(id: string, total: number): boolean
  fromLocation(): void
  setHidden(id: string, hide: boolean): void
  showAll(): void
  chipsHtml(counts: Record<string, number>, total: number): string
  onClick(target: unknown): string | null
}

function loadLoginStates(storage?: unknown, at?: Address): LoginStates {
  return new Function("localStorage", "location", "history", isUnusableJs + "\n" + profileLoginStatesJs + "\nreturn meridianLoginStates;")(storage, at?.location, at?.history) as LoginStates
}

/** Two of each state, split across the providers; the saved order interleaves them. */
const byState = () => [
  claude("c-ok", { isActive: true }),
  seat("g-out", signedOut),
  claude("c-soon", { renewalRequiredSoon: true }),
  seat("g-ok", { isActive: true }),
  claude("c-out", { ...signedOut, renewalRequiredSoon: true }),
  seat("g-ok2"),
]
const STATE_OF: Record<string, string> = {
  "c-ok": "authenticated", "g-ok": "authenticated", "g-ok2": "authenticated",
  "c-soon": "expires-soon",
  "c-out": "needs-auth", "g-out": "needs-auth",
}

describe("login states", () => {
  const s = loadLoginStates()

  test("each account is in exactly one state, from the server's login state and renewalRequiredSoon", () => {
    expect(s.stateOf({ loginState: "authenticated", loggedIn: true })).toBe("authenticated")
    expect(s.stateOf({ loginState: "authenticated", loggedIn: true, renewalRequiredSoon: true })).toBe("expires-soon")
    expect(s.stateOf({ loginState: "needs_login", loggedIn: false })).toBe("needs-auth")
    // Needs auth outranks an expiring deadline and an unreachable provider.
    expect(s.stateOf({ loginState: "needs_login", renewalRequiredSoon: true })).toBe("needs-auth")
    expect(s.stateOf({ loginState: "needs_login", error: "provider_unreachable" })).toBe("needs-auth")
    // A seat states no login deadline: logged in is authenticated.
    expect(s.stateOf({ loginState: "authenticated", renewalRequiredSoon: false })).toBe("authenticated")
  })

  test("a provider Meridian cannot reach and an unverified login are states of their own, never needs auth", () => {
    expect(s.stateOf({ loginState: "provider_unreachable", loggedIn: true })).toBe("provider-unreachable")
    expect(s.stateOf({ loginState: "provider_unreachable", loggedIn: false, error: "no_token" })).toBe("provider-unreachable")
    // A usage read that could not connect says the same of a verified login.
    expect(s.stateOf({ loginState: "authenticated", loggedIn: true, error: "provider_unreachable" })).toBe("provider-unreachable")
    expect(s.stateOf({ loginState: "unverified", loggedIn: null, renewalRequiredSoon: true })).toBe("unverified")
    expect(s.stateOf({ loginState: "unverified", loggedIn: false, error: "no_token" })).toBe("unverified")
    expect(s.stateOf({ loginState: "unverified", error: "provider_unreachable" })).toBe("provider-unreachable")
    // An instance too old to send loginState proves nothing either way.
    expect(s.stateOf({ loggedIn: false })).toBe("unverified")
    expect(s.stateOf({ loggedIn: true })).toBe("unverified")
  })

  test("every chip is on by default, with a count per state", () => {
    const html = s.chipsHtml(s.counts(["authenticated", "needs-auth", "authenticated", "provider-unreachable"]), 4)
    expect([...html.matchAll(/data-login-chip="([\w-]+)" aria-pressed="(\w+)"/g)].map(m => [m[1], m[2]]))
      .toEqual([["authenticated", "true"], ["expires-soon", "true"], ["unverified", "true"], ["provider-unreachable", "true"], ["needs-auth", "true"]])
    expect([...html.matchAll(/>([^<>]+)<span class="provider-chip-count">(\d+)</g)].map(m => [m[1], m[2]]))
      .toEqual([["Authenticated", "2"], ["Expires soon", "0"], ["Unverified", "0"], ["Cannot reach the provider", "1"], ["Needs auth", "1"]])
    expect(html).toContain('class="provider-chip login-needs-auth"')
    expect(html).toContain('class="provider-chip login-provider-unreachable"')
  })

  test("one account draws no chips and hides nothing", () => {
    const storage = new MemoryStorage()
    storage.setItem(HIDDEN_LOGIN_STATES_KEY, '["authenticated"]')
    const one = loadLoginStates(storage)
    expect(one.chipsHtml(one.counts(["authenticated"]), 1)).toBe("")
    expect(one.visible("authenticated", 1)).toBe(true)
    expect(one.visible("authenticated", 2)).toBe(false)
  })

  test("the choice is remembered, and storage holding garbage hides nothing", () => {
    const storage = new MemoryStorage()
    const first = loadLoginStates(storage)
    first.setHidden("needs-auth", true)
    expect(storage.getItem(HIDDEN_LOGIN_STATES_KEY)).toBe('["needs-auth"]')
    expect(loadLoginStates(storage).isHidden("needs-auth")).toBe(true)
    storage.setItem(HIDDEN_LOGIN_STATES_KEY, '["bogus","expires-soon","expires-soon"]')
    expect(LOGIN_STATES.map(x => loadLoginStates(storage).isHidden(x.id))).toEqual([false, true, false, false, false])
    storage.setItem(HIDDEN_LOGIN_STATES_KEY, "{not json")
    expect(LOGIN_STATES.some(x => loadLoginStates(storage).isHidden(x.id))).toBe(false)
  })

  test("a click toggles its chip, and Show all states turns every one back on", () => {
    const storage = new MemoryStorage()
    const st = loadLoginStates(storage)
    const target = (id: string) => ({ closest: () => ({ getAttribute: () => id }) })
    expect(st.onClick(target("expires-soon"))).toBe("expires-soon")
    expect(st.isHidden("expires-soon")).toBe(true)
    st.onClick(target("needs-auth"))
    expect(st.onClick(target("*"))).toBe("*")
    expect(storage.getItem(HIDDEN_LOGIN_STATES_KEY)).toBe("[]")
    expect(st.onClick({ closest: () => null })).toBeNull()
  })

  test("on a phone, Show all and Show all states are 40px tap targets, as the chips are", () => {
    const phone = profileProvidersCss.slice(profileProvidersCss.indexOf("@media (max-width: 720px)"))
    expect(phone).toContain(".provider-chip { min-height: 40px;")
    expect(phone).toContain(".provider-show-all { display: inline-flex; align-items: center; min-height: 40px; }")
    expect(LOGIN_STATES_NONE_SHOWN_HTML).toContain('class="provider-show-all"')
  })

  for (const [name, html] of [["landing", landingHtml], ["profiles", profilePageHtml]] as const) {
    test(`${name}: embeds the login-state module and its CSS exactly once`, () => {
      expect(html.split("var meridianLoginStates = (function () {").length - 1).toBe(1)
      expect(html.split(".chip-row { display: flex;").length - 1).toBe(1)
    })
  }
})

describe("the landing page filters by login state", () => {
  const section = (storage: MemoryStorage) =>
    loadPage(landingHtml, storage).run<{ html: string }>(
      `profileSection(null, {}, ${JSON.stringify({ profiles: byState(), routing: "active" })}, { auth: { loggedIn: true } })`,
    ).html
  const visible = (html: string) => cardsOf(html).filter(c => !c.hidden).map(c => c.id).sort()

  test("every card is tagged with its state, all chips on, every card shown, beside the provider chips", () => {
    const html = section(new MemoryStorage())
    expect(Object.fromEntries(cardsOf(html).map(c => [c.id, c.loginState]))).toEqual(STATE_OF)
    expect(visible(html)).toEqual(Object.keys(STATE_OF).sort())
    expect(html).toMatch(/<div class="chip-row"><div class="provider-chips" [^>]*>.*<\/div><div class="provider-chips login-chips"/)
    expect([...html.matchAll(/data-login-chip="([\w-]+)" aria-pressed="(\w+)"[^>]*>.*?<span class="provider-chip-count">(\d+)</g)].map(m => [m[1], m[2], m[3]]))
      .toEqual([["authenticated", "true", "3"], ["expires-soon", "true", "1"], ["unverified", "true", "0"], ["provider-unreachable", "true", "0"], ["needs-auth", "true", "2"]])
    expect(html).toContain('<div class="provider-none login-none" hidden>')
  })

  for (const state of LOGIN_STATES.map(x => x.id)) {
    test(`turning off ${state} hides exactly its cards`, () => {
      const storage = new MemoryStorage()
      storage.setItem(HIDDEN_LOGIN_STATES_KEY, JSON.stringify([state]))
      const html = section(storage)
      expect(visible(html)).toEqual(Object.keys(STATE_OF).filter(id => STATE_OF[id] !== state).sort())
      expect(html).toContain(`data-login-chip="${state}" aria-pressed="false"`)
    })
  }

  test("provider and login state combine with AND; a heading hides with its last card", () => {
    const storage = new MemoryStorage()
    storage.setItem(HIDDEN_PROVIDERS_KEY, '["chatgpt"]')
    storage.setItem(HIDDEN_LOGIN_STATES_KEY, '["needs-auth"]')
    let html = section(storage)
    expect(visible(html)).toEqual(["c-ok", "c-soon"])
    storage.setItem(HIDDEN_PROVIDERS_KEY, "[]")
    storage.setItem(HIDDEN_LOGIN_STATES_KEY, '["authenticated","needs-auth"]')
    html = section(storage)
    expect(visible(html)).toEqual(["c-soon"])
    expect(headingsOf(html)).toEqual([["claude", false], ["chatgpt", true]])
  })

  test("with every state hidden, the page says so and offers Show all states", () => {
    const storage = new MemoryStorage()
    storage.setItem(HIDDEN_LOGIN_STATES_KEY, JSON.stringify(LOGIN_STATES.map(x => x.id)))
    const html = section(storage)
    expect(visible(html)).toEqual([])
    expect(html).toContain(`<div class="provider-none login-none">${LOGIN_STATES_NONE_SHOWN_HTML}</div>`)
  })

  test("a card updating after a sign-in stays on screen while its state's chip is off, not its provider's", () => {
    // Signing in moves the card out of Needs auth, so ?login=needs-auth would
    // otherwise drop it at the moment it is being fixed.
    const profiles = byState().map(p => p.id === "c-out" ? { ...p, factsRefresh: { state: "updating", since: 1 } } : p)
    const sectionOf = (storage: MemoryStorage) => loadPage(landingHtml, storage).run<{ html: string }>(
      `profileSection(null, {}, ${JSON.stringify({ profiles, routing: "active" })}, { auth: { loggedIn: true } })`,
    ).html
    const storage = new MemoryStorage()
    storage.setItem(HIDDEN_LOGIN_STATES_KEY, '["needs-auth"]')
    expect(visible(sectionOf(storage))).toEqual(["c-ok", "c-out", "c-soon", "g-ok", "g-ok2"])
    storage.setItem(HIDDEN_PROVIDERS_KEY, '["claude"]')
    expect(visible(sectionOf(storage))).toEqual(["g-ok", "g-ok2"])
  })
})

describe("the profiles page filters by login state", () => {
  const rendered = (storage: MemoryStorage) => {
    const page = loadPage(profilePageHtml, storage)
    page.run(`lastProfiles = ${JSON.stringify({ profiles: byState() })}; render(lastProfiles, null)`)
    return { page, html: page.element("content").innerHTML, chips: page.element("profiles-login-chips").innerHTML }
  }
  const stubCards = (page: Page) => {
    const cards = Object.entries(STATE_OF).map(([id, state]) => {
      const el = stubElement()
      el.attrs.set("data-id", id)
      el.attrs.set("data-group", id.startsWith("c") ? "claude" : "chatgpt")
      el.attrs.set("data-login-state", state)
      return el
    })
    page.select("#content .profile-card[data-id]", cards)
    return () => cards.filter(c => !c.hidden).map(c => c.attrs.get("data-id")).sort()
  }

  test("cards carry their state and the chips sit in their own slot, all on", () => {
    const { html, chips } = rendered(new MemoryStorage())
    expect(Object.fromEntries(cardsOf(html).map(c => [c.id, c.loginState]))).toEqual(STATE_OF)
    expect([...chips.matchAll(/data-login-chip="([\w-]+)" aria-pressed="(\w+)"[^>]*>.*?<span class="provider-chip-count">(\d+)</g)].map(m => [m[1], m[2], m[3]]))
      .toEqual([["authenticated", "true", "3"], ["expires-soon", "true", "1"], ["unverified", "true", "0"], ["provider-unreachable", "true", "0"], ["needs-auth", "true", "2"]])
    expect(profilePageHtml).toContain('<div class="chip-row"><div id="profiles-provider-chips"></div><div id="profiles-login-chips"></div><div id="profiles-reset-chips"></div></div>')
  })

  test("each chip hides exactly its state's cards, AND the provider chips, AND the search", () => {
    const storage = new MemoryStorage()
    const { page } = rendered(storage)
    const shown = stubCards(page)
    page.run("applyProfileFilter()")
    expect(shown()).toEqual(Object.keys(STATE_OF).sort())
    for (const state of LOGIN_STATES.map(x => x.id)) {
      page.run(`meridianLoginStates.showAll(); meridianLoginStates.setHidden('${state}', true); applyProfileFilter()`)
      expect(shown()).toEqual(Object.keys(STATE_OF).filter(id => STATE_OF[id] !== state).sort())
    }
    page.run("meridianLoginStates.showAll(); meridianLoginStates.setHidden('authenticated', true); meridianProviders.setHidden('claude', true); applyProfileFilter()")
    expect(shown()).toEqual(["g-out"])
    page.run("setProfileQuery('g-out')")
    expect(page.element("profiles-filter-count").textContent).toBe("1 of 1")
    page.run("setProfileQuery(''); meridianLoginStates.setHidden('needs-auth', true); applyProfileFilter()")
    expect(shown()).toEqual([])
    expect(page.element("profiles-login-none").hidden).toBe(false)
    expect(page.element("profiles-provider-none").hidden).toBe(true)
    expect(storage.getItem(HIDDEN_LOGIN_STATES_KEY)).toBe('["authenticated","needs-auth"]')
  })

  test("a link to an account in a hidden state shows that state again", () => {
    const storage = new MemoryStorage()
    storage.setItem(HIDDEN_LOGIN_STATES_KEY, '["needs-auth"]')
    const { page } = rendered(storage)
    const target = stubElement()
    target.attrs.set("data-group", "claude")
    target.attrs.set("data-login-state", "needs-auth")
    page.element("profile-c-out").getAttribute = target.getAttribute
    page.run("location.hash = '#c-out'; jumpToProfileAnchor()")
    expect(storage.getItem(HIDDEN_LOGIN_STATES_KEY)).toBe("[]")
  })

  test("a card updating after a sign-in stays on screen while its state's chip is off, not its provider's", () => {
    const storage = new MemoryStorage()
    storage.setItem(HIDDEN_LOGIN_STATES_KEY, '["needs-auth"]')
    const { page } = rendered(storage)
    const shown = stubCards(page)
    page.run("applyProfileFilter()")
    expect(shown()).not.toContain("c-out")
    const profiles = byState().map(p => p.id === "c-out" ? { ...p, factsRefresh: { state: "updating", since: 1 } } : p)
    page.run(`lastProfiles = ${JSON.stringify({ profiles })}; applyProfileFilter()`)
    expect(shown()).toContain("c-out")
    page.run("meridianProviders.setHidden('claude', true); applyProfileFilter()")
    expect(shown()).toEqual(["g-ok", "g-ok2"])
  })
})

describe("a provider Meridian cannot reach is not a needed login, on either page", () => {
  const fleet = () => [
    claude("c-ok"),
    claude("c-offline", { loginState: "provider_unreachable", loggedIn: true }),
    claude("c-unverified", { loginState: "unverified", loggedIn: null }),
    claude("c-out", signedOut),
    claude("c-quota-down"),
  ]
  const transport = { reason: "provider_unreachable", consecutiveFailures: 3, lastFailureAt: 1 }
  // A stale reading keeps `error` null and names the failure in `failure`.
  const quota = { profiles: [
    { id: "c-offline", windows: [], error: "provider_unreachable", failure: transport },
    { id: "c-quota-down", windows: [{ type: "seven_day", utilization: 0.2, resetsAt: null }], stale: true, error: null, failure: transport },
    { id: "c-unverified", windows: [], error: "no_token", failure: null },
    { id: "c-out", windows: [], error: "no_token", failure: null },
  ] }
  const EXPECTED = {
    "c-ok": "authenticated", "c-offline": "provider-unreachable", "c-unverified": "unverified",
    "c-out": "needs-auth", "c-quota-down": "provider-unreachable",
  }
  const chipCounts = (html: string) => Object.fromEntries([...html.matchAll(/data-login-chip="([\w-]+)"[^>]*>.*?<span class="provider-chip-count">(\d+)</g)].map(m => [m[1], Number(m[2])]))

  test("/ files each card under its own state, and only the signed-out one is red", () => {
    const html = loadPage(landingHtml, new MemoryStorage()).run<{ html: string }>(
      `profileSection(${JSON.stringify(quota)}, {}, ${JSON.stringify({ profiles: fleet(), routing: "active" })}, { auth: { loggedIn: true } })`,
    ).html
    const cards = cardsOf(html)
    expect(Object.fromEntries(cards.map(c => [c.id, c.loginState]))).toEqual(EXPECTED)
    expect(cards.filter(c => c.classes.includes("needs-login")).map(c => c.id)).toEqual(["c-out"])
    expect(html.split('class="spend-pill unreachable"').length - 1).toBe(2)
    expect(html.split("this login could not be checked").length - 1).toBe(1)
    expect(html.split("The login is verified").length - 1).toBe(1)
    expect(html.split('spend-pill needs-login').length - 1).toBe(1)
    expect(chipCounts(html)).toEqual({ authenticated: 1, "expires-soon": 0, unverified: 1, "provider-unreachable": 2, "needs-auth": 1 })
  })

  test("/profiles does the same, and asks for re-authentication only on the signed-out card", () => {
    const page = loadPage(profilePageHtml, new MemoryStorage())
    page.run(`lastProfiles = ${JSON.stringify({ profiles: fleet() })}; render(lastProfiles, ${JSON.stringify(quota)})`)
    const html = page.element("content").innerHTML
    const cards = cardsOf(html)
    expect(Object.fromEntries(cards.map(c => [c.id, c.loginState]))).toEqual(EXPECTED)
    expect(cards.filter(c => c.classes.includes("needs-login")).map(c => c.id)).toEqual(["c-out"])
    expect(html.split('profile-badge badge-unreachable').length - 1).toBe(2)
    expect(html.split("this login could not be checked").length - 1).toBe(1)
    expect(html.split("The login is verified").length - 1).toBe(1)
    expect(html.split("Needs re-authentication").length - 1).toBe(1)
    expect(chipCounts(page.element("profiles-login-chips").innerHTML))
      .toEqual({ authenticated: 1, "expires-soon": 0, unverified: 1, "provider-unreachable": 2, "needs-auth": 1 })
  })
})


// ---------------------------------------------------------------------------
// ?provider= in the address (profileFilterUrl.ts).
// ---------------------------------------------------------------------------

/** Storage that also notices any write, so "left alone" means no write at all. */
class WatchedStorage extends MemoryStorage {
  writes = 0
  override setItem(key: string, value: string): void { this.writes++; super.setItem(key, value) }
}

const remembering = (hidden: string[]) => {
  const storage = new WatchedStorage()
  storage.setItem(HIDDEN_PROVIDERS_KEY, JSON.stringify(hidden))
  storage.writes = 0
  return storage
}

describe("?provider= names the chips that are on", () => {
  const shownBy = (search: string, storage = remembering(["claude"])) => {
    const p = loadProviders(storage, address(`http://127.0.0.1:3459/profiles${search}`))
    return PROFILE_PROVIDERS.map(x => x.id).filter(id => !p.isHidden(id))
  }

  test("one id, a list, and the order and spacing a hand-typed link may have", () => {
    expect(shownBy("?provider=chatgpt")).toEqual(["chatgpt"])
    expect(shownBy("?provider=claude")).toEqual(["claude"])
    expect(shownBy("?provider=chatgpt,claude")).toEqual(["claude", "chatgpt"])
    expect(shownBy("?provider=chatgpt%2C%20claude")).toEqual(["claude", "chatgpt"])
  })

  test("unknown ids are dropped; with none known left the remembered choice stands", () => {
    expect(shownBy("?provider=claude,antigravity,constructor")).toEqual(["claude"])
    expect(shownBy("?provider=antigravity")).toEqual(["chatgpt"])
    expect(shownBy("?provider=constructor,toString")).toEqual(["chatgpt"])
    expect(shownBy("?provider=%20")).toEqual(["chatgpt"])
    expect(shownBy("?provider=,")).toEqual(["chatgpt"])
    expect(shownBy("?q=work")).toEqual(["chatgpt"])
    expect(shownBy("")).toEqual(["chatgpt"])
  })

  test("an explicitly empty parameter selects no chips, even with a saved preference", () => {
    expect(shownBy("?provider=")).toEqual([])
    expect(shownBy("?provider")).toEqual([])
    expect(shownBy("?provider=", remembering([]))).toEqual([])
  })

  test("opening a link never writes the remembered choice", () => {
    const storage = remembering(["claude"])
    loadProviders(storage, address("http://127.0.0.1:3459/profiles?provider=claude"))
    expect(storage.writes).toBe(0)
    expect(storage.getItem(HIDDEN_PROVIDERS_KEY)).toBe('["claude"]')
  })

  test("a click on a group the link named rewrites the address, not storage, and keeps the rest of it", () => {
    const storage = remembering(["claude"])
    const at = address("http://127.0.0.1:3459/profiles?q=work&provider=chatgpt#d-dh-c2")
    const p = loadProviders(storage, at)
    p.setHidden("claude", false)
    expect(at.location.href).toBe("http://127.0.0.1:3459/profiles?q=work&provider=claude,chatgpt#d-dh-c2")
    p.setHidden("chatgpt", true)
    expect(at.location.href).toBe("http://127.0.0.1:3459/profiles?q=work&provider=claude#d-dh-c2")
    p.showAll()
    expect(at.location.href).toBe("http://127.0.0.1:3459/profiles?q=work&provider=claude,chatgpt#d-dh-c2")
    expect(storage.writes).toBe(0)
    expect(storage.getItem(HIDDEN_PROVIDERS_KEY)).toBe('["claude"]')
    // The rewritten address is a link of its own: a reload shows the same chips.
    expect(loadProviders(storage, address(at.location.href)).isHidden("claude")).toBe(false)
  })

  test("without the parameter a click saves as before and leaves the address alone", () => {
    const storage = remembering([])
    const at = address("http://127.0.0.1:3459/profiles#d-dh-c2")
    const p = loadProviders(storage, at)
    p.setHidden("chatgpt", true)
    expect(storage.getItem(HIDDEN_PROVIDERS_KEY)).toBe('["chatgpt"]')
    expect(at.replaced).toEqual([])
  })

  test("fromLocation follows the address back and forth", () => {
    const storage = remembering(["claude"])
    const at = address("http://127.0.0.1:3459/profiles?provider=claude")
    const p = loadProviders(storage, at)
    at.location.href = "http://127.0.0.1:3459/profiles"
    p.fromLocation()
    expect(p.isHidden("claude")).toBe(true)
    at.location.href = "http://127.0.0.1:3459/profiles?provider=claude"
    p.fromLocation()
    expect(p.isHidden("claude")).toBe(false)
    expect(p.isHidden("chatgpt")).toBe(true)
    expect(storage.writes).toBe(0)
  })
})

describe("?provider= on the landing page", () => {
  const visibleOn = (search: string, storage: MemoryStorage) => {
    const html = loadPage(landingHtml, storage, `http://127.0.0.1:3459/${search}`).run<{ html: string }>(
      `profileSection(null, {}, ${JSON.stringify({ profiles: mixed(), routing: "active" })}, { auth: { loggedIn: true } })`,
    ).html
    return { html, ids: cardsOf(html).filter(c => !c.hidden).map(c => c.id) }
  }

  test("each link shows its provider's cards only, and the remembered choice is untouched", () => {
    const storage = remembering(["claude"])
    expect(visibleOn("?provider=claude", storage).ids).toEqual(["c1", "c2"])
    expect(visibleOn("?provider=chatgpt", storage).ids).toEqual(["g1", "g2"])
    const { html } = visibleOn("?provider=claude", storage)
    expect(html).toContain('data-provider-chip="claude" aria-pressed="true"')
    expect(html).toContain('data-provider-chip="chatgpt" aria-pressed="false"')
    expect(visibleOn("", storage).ids).toEqual(["g1", "g2"])
    expect(storage.writes).toBe(0)
  })
})

describe("?provider= on the profiles page", () => {
  const open = (href: string, storage: MemoryStorage) => {
    const page = loadPage(profilePageHtml, storage, href)
    page.run(`lastProfiles = ${JSON.stringify({ profiles: mixed() })}; render(lastProfiles, null)`)
    const cards = [["c1", "claude"], ["c2", "claude"], ["g1", "chatgpt"], ["g2", "chatgpt"]].map(([id, group]) => {
      const el = stubElement()
      el.attrs.set("data-id", id!)
      el.attrs.set("data-group", group!)
      return el
    })
    page.select("#content .profile-card[data-id]", cards)
    const shown = () => { page.run("applyProfileFilter()"); return cards.filter(c => !c.hidden).map(c => c.attrs.get("data-id")) }
    return { page, shown }
  }

  test("the link shows its provider only; the chips say so", () => {
    const storage = remembering([])
    const { page, shown } = open("http://127.0.0.1:3459/profiles?provider=chatgpt", storage)
    expect(shown()).toEqual(["g1", "g2"])
    expect(page.element("profiles-provider-chips").innerHTML).toContain('data-provider-chip="claude" aria-pressed="false"')
    expect(storage.writes).toBe(0)
  })

  test("a profile anchor rides along with the query; following it to a hidden provider rewrites the query, not storage", () => {
    const storage = remembering([])
    const { page, shown } = open("http://127.0.0.1:3459/profiles?provider=chatgpt#c1", storage)
    expect(shown()).toEqual(["g1", "g2"])
    const target = stubElement()
    target.attrs.set("data-group", "claude")
    page.element("profile-c1").getAttribute = target.getAttribute
    page.run("jumpToProfileAnchor()")
    expect(shown()).toEqual(["c1", "c2", "g1", "g2"])
    expect(page.at.location.href).toBe("http://127.0.0.1:3459/profiles?provider=claude,chatgpt#c1")
    expect(storage.writes).toBe(0)
  })

  test("back to an entry with another ?provider= redraws the chips from it", () => {
    const storage = remembering(["chatgpt"])
    const { page, shown } = open("http://127.0.0.1:3459/profiles?provider=chatgpt", storage)
    expect(shown()).toEqual(["g1", "g2"])
    page.at.location.href = "http://127.0.0.1:3459/profiles?provider=claude#c2"
    page.dispatch("popstate")
    expect(shown()).toEqual(["c1", "c2"])
    page.at.location.href = "http://127.0.0.1:3459/profiles"
    page.dispatch("popstate")
    expect(shown()).toEqual(["c1", "c2"])
    expect(page.run<boolean>("meridianProviders.isHidden('chatgpt')")).toBe(true)
    expect(storage.writes).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// ?login= in the address, alone and with ?provider= (profileFilterUrl.ts).
// ---------------------------------------------------------------------------

const rememberingStates = (hidden: string[]) => {
  const storage = new WatchedStorage()
  storage.setItem(HIDDEN_LOGIN_STATES_KEY, JSON.stringify(hidden))
  storage.writes = 0
  return storage
}

describe("?login= names the login-state chips that are on", () => {
  const shownBy = (search: string, storage = rememberingStates(["needs-auth"])) => {
    const s = loadLoginStates(storage, address(`http://127.0.0.1:3459/profiles${search}`))
    return LOGIN_STATES.map(x => x.id).filter(id => !s.isHidden(id))
  }

  test("one id, a list, and unknown ids", () => {
    expect(shownBy("?login=needs-auth")).toEqual(["needs-auth"])
    expect(shownBy("?login=needs-auth,authenticated")).toEqual(["authenticated", "needs-auth"])
    expect(shownBy("?login=needs-auth,spent,constructor")).toEqual(["needs-auth"])
    expect(shownBy("?login=spent")).toEqual(["authenticated", "expires-soon", "unverified", "provider-unreachable"])
    expect(shownBy("?login=")).toEqual([])
    expect(shownBy("?provider=claude")).toEqual(["authenticated", "expires-soon", "unverified", "provider-unreachable"])
  })

  test("Needs auth is the needs-login rule only: a spent or unreachable account is not in it", () => {
    const s = loadLoginStates()
    expect(s.stateOf({ loginState: "authenticated", error: "rate_limited" })).toBe("authenticated")
    expect(s.stateOf({ loginState: "authenticated", error: "provider_unreachable" })).toBe("provider-unreachable")
    expect(s.stateOf({ loginState: "authenticated", error: "no_token" })).toBe("authenticated")
    expect(s.stateOf({ loginState: "needs_login" })).toBe("needs-auth")
  })

  test("opening a link writes nothing; a click rewrites ?login= and keeps ?provider= and the anchor", () => {
    const storage = rememberingStates(["needs-auth"])
    const at = address("http://127.0.0.1:3459/profiles?login=needs-auth&provider=claude#d-dh-c2")
    const s = loadLoginStates(storage, at)
    expect(storage.writes).toBe(0)
    s.setHidden("expires-soon", false)
    expect(at.location.href).toBe("http://127.0.0.1:3459/profiles?login=expires-soon,needs-auth&provider=claude#d-dh-c2")
    s.showAll()
    expect(at.location.href).toBe("http://127.0.0.1:3459/profiles?login=authenticated,expires-soon,unverified,provider-unreachable,needs-auth&provider=claude#d-dh-c2")
    expect(storage.writes).toBe(0)
    expect(storage.getItem(HIDDEN_LOGIN_STATES_KEY)).toBe('["needs-auth"]')
  })

  test("without ?login= a click saves as before, even when ?provider= is in the address", () => {
    const storage = rememberingStates([])
    const at = address("http://127.0.0.1:3459/profiles?provider=claude")
    loadLoginStates(storage, at).setHidden("authenticated", true)
    expect(storage.getItem(HIDDEN_LOGIN_STATES_KEY)).toBe('["authenticated"]')
    expect(at.replaced).toEqual([])
  })
})

/** Links a client's needs-login warning can open, and the accounts each must show. */
const AUTH_LINKS: Array<[string, string[]]> = [
  ["?login=needs-auth", ["c-out", "g-out"]],
  ["?login=needs-auth&provider=claude", ["c-out"]],
  ["?login=needs-auth&provider=chatgpt", ["g-out"]],
]

describe("needs-auth links on the landing page", () => {
  const landingAt = (search: string, storage: MemoryStorage) =>
    loadPage(landingHtml, storage, `http://127.0.0.1:3459/${search}`).run<{ html: string }>(
      `profileSection(null, {}, ${JSON.stringify({ profiles: byState(), routing: "active" })}, { auth: { loggedIn: true } })`,
    ).html

  test("without ?provider= the provider chips stay as remembered: a hidden provider stays hidden", () => {
    const storage = rememberingStates([])
    storage.setItem(HIDDEN_PROVIDERS_KEY, '["claude"]')
    storage.writes = 0
    expect(cardsOf(landingAt("?login=needs-auth", storage)).filter(c => !c.hidden).map(c => c.id)).toEqual(["g-out"])
    expect(cardsOf(landingAt("?login=needs-auth&provider=claude,chatgpt", storage)).filter(c => !c.hidden).map(c => c.id).sort()).toEqual(["c-out", "g-out"])
    expect(storage.writes).toBe(0)
  })

  for (const [search, expected] of AUTH_LINKS) {
    test(`${search} shows exactly ${expected.join(", ")} and saves nothing`, () => {
      const storage = rememberingStates(["needs-auth"])
      const html = landingAt(search, storage)
      expect(cardsOf(html).filter(c => !c.hidden).map(c => c.id).sort()).toEqual(expected)
      expect(html).toContain('data-login-chip="needs-auth" aria-pressed="true"')
      expect(html).toContain('data-login-chip="authenticated" aria-pressed="false"')
      expect(storage.writes).toBe(0)
    })
  }
})

describe("needs-auth links on the profiles page", () => {
  const open = (href: string, storage: MemoryStorage) => {
    const page = loadPage(profilePageHtml, storage, href)
    page.run(`lastProfiles = ${JSON.stringify({ profiles: byState() })}; render(lastProfiles, null)`)
    const cards = Object.entries(STATE_OF).map(([id, state]) => {
      const el = stubElement()
      el.attrs.set("data-id", id)
      el.attrs.set("data-group", id.startsWith("c") ? "claude" : "chatgpt")
      el.attrs.set("data-login-state", state)
      return el
    })
    page.select("#content .profile-card[data-id]", cards)
    const shown = () => { page.run("applyProfileFilter()"); return cards.filter(c => !c.hidden).map(c => c.attrs.get("data-id")).sort() }
    return { page, shown }
  }

  for (const [search, expected] of AUTH_LINKS) {
    test(`${search} shows exactly ${expected.join(", ")} and saves nothing`, () => {
      const storage = rememberingStates(["needs-auth"])
      const { page, shown } = open(`http://127.0.0.1:3459/profiles${search}`, storage)
      expect(shown()).toEqual(expected)
      expect(page.element("profiles-login-chips").innerHTML).toContain('data-login-chip="needs-auth" aria-pressed="true"')
      expect(storage.writes).toBe(0)
    })
  }

  test("an anchor to an account the link hides turns its chip on in the address, not in storage", () => {
    const storage = rememberingStates([])
    const { page, shown } = open("http://127.0.0.1:3459/profiles?login=needs-auth&provider=claude#c-ok", storage)
    expect(shown()).toEqual(["c-out"])
    const target = stubElement()
    target.attrs.set("data-group", "claude")
    target.attrs.set("data-login-state", "authenticated")
    page.element("profile-c-ok").getAttribute = target.getAttribute
    page.run("jumpToProfileAnchor()")
    expect(shown()).toEqual(["c-ok", "c-out"])
    expect(page.at.location.href).toBe("http://127.0.0.1:3459/profiles?login=authenticated,needs-auth&provider=claude#c-ok")
    expect(storage.writes).toBe(0)
  })

  test("back and forward re-read both parameters", () => {
    const storage = rememberingStates([])
    const { page, shown } = open("http://127.0.0.1:3459/profiles?login=needs-auth&provider=chatgpt", storage)
    expect(shown()).toEqual(["g-out"])
    page.at.location.href = "http://127.0.0.1:3459/profiles?login=needs-auth"
    page.dispatch("popstate")
    expect(shown()).toEqual(["c-out", "g-out"])
    page.at.location.href = "http://127.0.0.1:3459/profiles"
    page.dispatch("popstate")
    expect(shown()).toEqual(Object.keys(STATE_OF).sort())
    expect(storage.writes).toBe(0)
  })
})

for (const [name, html, path, rootId, selector, apply] of [
  ["landing", landingHtml, "/", "content", ".profile-card[data-group]", "applyProviderFilter()"],
  ["profiles", profilePageHtml, "/profiles", "profiles-section", "#content .profile-card[data-id]", "applyProfileFilter()"],
] as const) {
  test(`${name}: last chip off survives reload, history and Show all without saving a preference`, () => {
    const storage = remembering(["claude"])
    const base = `http://127.0.0.1:3459${path}?fixture=roundtrip`
    const open = (href: string) => {
      const page = loadPage(html, storage, href)
      if (name === "profiles") page.run(`lastProfiles = ${JSON.stringify({ profiles: mixed() })}; render(lastProfiles, null)`)
      else page.run(`profileSection(null, {}, ${JSON.stringify({ profiles: mixed() })}, { auth: { loggedIn: true } })`)
      const cards = [["c1", "claude"], ["g1", "chatgpt"]].map(([id, group]) => {
        const el = stubElement()
        el.attrs.set("data-id", id!)
        el.attrs.set("data-group", group!)
        return el
      })
      if (name === "landing") page.element("content").querySelectorAll = (s: string) => s === selector ? cards : []
      else page.select(selector, cards)
      page.run(apply)
      return { page, shown: () => cards.filter(c => !c.hidden).map(c => c.attrs.get("data-id")) }
    }
    const first = open(`${base}&provider=chatgpt`)
    expect(first.shown()).toEqual(["g1"])
    first.page.clickChip(rootId, "chatgpt")
    expect(first.shown()).toEqual([])
    const emptyUrl = `${base}&provider=`
    expect(first.page.at.location.href).toBe(emptyUrl)

    const reloaded = open(emptyUrl)
    expect(reloaded.shown()).toEqual([])
    if (name === "profiles") expect(reloaded.page.element("profiles-provider-none").hidden).toBe(false)
    reloaded.page.clickChip(rootId, "*")
    expect(reloaded.shown()).toEqual(["c1", "g1"])
    expect(reloaded.page.at.location.href).toBe(`${base}&provider=claude,chatgpt`)

    // Back to an earlier all-hidden entry, then forward to a plain visit.
    // Dispatch only popstate: the page listener must apply the new filter.
    for (const [href, shown] of [[emptyUrl, []], [base, ["g1"]], [emptyUrl, []]] as const) {
      reloaded.page.at.location.href = href
      reloaded.page.dispatch("popstate")
      expect(reloaded.shown()).toEqual([...shown])
    }
    expect(storage.writes).toBe(0)
    expect(storage.getItem(HIDDEN_PROVIDERS_KEY)).toBe('["claude"]')
    expect(open(base).shown()).toEqual(["g1"])
  })
}

describe("a refused account explains itself in its out-of badge's tooltip, not a permanent block", () => {
  const until = () => Date.now() + (3 * 60 + 46) * 60_000
  const spent = () => ({ at: Date.now() - 21 * 60_000, until: until(), diagnosis: { bucket: "five_hour", reported: true, rationale: "the SDK reported this window rejected" } })
  /** The markup from an element's opening tag to the opening tag that follows it. */
  const after = (html: string, marker: string, end: string) => {
    const start = html.indexOf(marker)
    expect(start).toBeGreaterThanOrEqual(0)
    return html.slice(start, html.indexOf(end, start))
  }

  test("/profiles: the badge is focusable and described by a tooltip carrying the note", () => {
    const page = loadPage(profilePageHtml, new MemoryStorage())
    const quota = { profiles: [{ id: "c1", windows: [], spent: spent() }] }
    page.run(`lastProfiles = ${JSON.stringify({ profiles: [claude("c1", { isActive: true })] })}; render(lastProfiles, ${JSON.stringify(quota)})`)
    const html = page.element("content").innerHTML
    expect(html).not.toContain('<div class="spent-note')
    expect(html).toContain('<span class="profile-badge badge-spent" tabindex="0" aria-describedby="spent-tip-c1">out of 5h</span>')
    const tip = after(html, '<span class="spent-note spent-pop" id="spent-tip-c1" role="tooltip">', '<span class="profile-card-actions">')
    expect(tip).toContain('<strong style="color:var(--red)">\u26a0 Anthropic is refusing this account</strong> - out of <strong>5h</strong>, expected back in 3h 4')
    expect(tip).toContain(". Refused 21m ago.")
    expect(tip).toContain('<span class="spent-why">the SDK reported this window rejected. The percentages below are the last successful read, not live.</span>')
    // Inside the header row, where the badge is: never under it as its own block.
    expect(html.indexOf("spent-tip-c1")).toBeLessThan(html.indexOf('<span class="profile-card-actions">'))
  })

  test("/profiles: a healthy account draws neither", () => {
    const page = loadPage(profilePageHtml, new MemoryStorage())
    page.run(`lastProfiles = ${JSON.stringify({ profiles: [claude("c1")] })}; render(lastProfiles, ${JSON.stringify({ profiles: [{ id: "c1", windows: [] }] })})`)
    const html = page.element("content").innerHTML
    expect(html).not.toContain("badge-spent")
    expect(html).not.toContain("spent-pop")
  })

  test("/profiles: hover or keyboard focus on the badge shows the tooltip", () => {
    expect(profilePageHtml).toContain(".spent-tip:hover .spent-pop, .spent-tip:focus-within .spent-pop { opacity: 1; visibility: visible; }")
  })

  test("landing: the out-of chip carries the banner as its tooltip, in the name row", () => {
    const html = loadPage(landingHtml, new MemoryStorage()).run<{ html: string }>(
      `profileSection(${JSON.stringify({ profiles: [{ id: "c1", windows: [], spent: spent() }] })}, {}, ${JSON.stringify({ profiles: [claude("c1", { isActive: true })], routing: "active" })}, { auth: { loggedIn: true } })`,
    ).html
    expect(html).not.toContain('<div class="spent-banner')
    expect(html).toContain('<span class="pool-chip exhausted" tabindex="0" aria-describedby="spent-tip-c1">out of 5h</span>')
    const tip = after(html, '<span class="spent-banner spent-pop" id="spent-tip-c1" role="tooltip">', '<span class="profile-cost">')
    expect(tip).toContain("<strong>\u26a0 Anthropic is refusing this account</strong> - out of 5h, back in 3h 4")
    expect(tip).toContain('<span class="spent-banner-sub">the SDK reported this window rejected; figures below are the last successful read, not live</span>')
  })

  test("landing: hover or keyboard focus shows it, and neither switches the account", () => {
    expect(landingHtml).toContain(".spent-tip:hover .spent-pop, .spent-tip:focus-within .spent-pop { opacity: 1; visibility: visible; }")
    expect(landingHtml).toContain("e.target.closest('.prof-info, .spent-tip')")
  })
})

// ---------------------------------------------------------------------------
// The "With full resets" chip (profileFullResets.ts).
// ---------------------------------------------------------------------------

interface FullResets {
  update(profiles: unknown[], quota: unknown): void
  isOn(): boolean
  visible(id: string): boolean
  setOn(on: boolean): void
  fromLocation(): void
  chipsHtml(): string
  syncChips(root: unknown): void
  onClick(target: unknown): string | null
}

function loadFullResets(storage?: unknown, at?: Address): FullResets {
  return new Function("localStorage", "location", "history",
    `${profileFactsJs}\nvar freeResetView = ${freeResetView.toString()};\n${profileFullResetsJs}\nreturn meridianFullResets;`)(storage, at?.location, at?.history) as FullResets
}

const DAY_MS = 86_400_000
const banked = (id: string, kind: string, over: Record<string, unknown> = {}) => ({
  id, bankedResets: { eligible: true, nextGrantId: null, grants: [{ id: `${id}-${kind}`, kind, resetsLeft: 1, expiresAt: Date.now() + DAY_MS, usableNow: true, paused: false, ...over }] },
  windows: [], error: null,
})
const resetFleet = () => [
  claude("c-full", { isActive: true }), claude("c-held"), claude("c-out", signedOut), claude("c-fable"), claude("c-expired"),
  claude("c-redeemed"), claude("c-odd"), claude("c-unread"), seat("g-seat", { isActive: true }),
]
const resetQuota = () => ({ profiles: [
  banked("c-full", "full", { resetsLeft: 2 }), banked("c-held", "full", { usableNow: false }), banked("c-out", "full"),
  banked("c-fable", "fable"), banked("c-expired", "full", { expiresAt: Date.now() - 1 }), banked("c-redeemed", "full", { resetsLeft: 0 }),
  banked("c-odd", "unknown"), { id: "c-unread", bankedResets: null, windows: [], error: "rate_limited" },
  { ...banked("g-seat", "full"), provider: "chatgpt" },
] })
const WITH_FULL = ["c-full", "c-held", "c-out"]
const RESET_FLEET_IDS = resetFleet().map(p => p.id).sort()
const rememberingFullResets = (on: boolean) => {
  const storage = new WatchedStorage()
  storage.setItem(FULL_RESETS_KEY, String(on))
  storage.writes = 0
  return storage
}
const resetChip = (html: string) => {
  const m = html.match(/data-reset-chip="full" aria-pressed="(\w+)" title="([^"]*)">.*?With full resets<span class="provider-chip-count">([^<]*)</)
  return m && { pressed: m[1], title: m[2], count: m[3] }
}

describe("the full-reset chip", () => {
  const shownBy = (r: FullResets) => resetFleet().map(p => p.id).filter(id => r.visible(id)).sort()
  const loaded = (storage?: unknown, at?: Address) => {
    const r = loadFullResets(storage, at)
    r.update(resetFleet(), resetQuota())
    return r
  }

  test("starts off and hides nothing; on, it keeps only accounts with an unexpired, unused full reset", () => {
    const r = loaded(new MemoryStorage())
    expect(resetChip(r.chipsHtml())).toEqual({ pressed: "false", title: "Show only accounts with an unused full reset", count: "3" })
    expect(shownBy(r)).toEqual(RESET_FLEET_IDS)
    r.setOn(true)
    // Not a Fable, expired, redeemed, unrecognised or unread one, nor a ChatGPT seat's.
    expect(shownBy(r)).toEqual(WITH_FULL)
    expect(resetChip(r.chipsHtml())).toEqual({ pressed: "true", title: "Show all accounts again", count: "3" })
  })

  test("the count stays at 0 rather than dropping the chip, and one account draws no chip and hides nothing", () => {
    const r = loadFullResets(rememberingFullResets(true))
    r.update([claude("a"), claude("b")], { profiles: [] })
    expect(resetChip(r.chipsHtml())?.count).toBe("0")
    expect(r.visible("a")).toBe(false)
    r.update([claude("a")], { profiles: [] })
    expect(r.chipsHtml()).toBe("")
    expect(r.visible("a")).toBe(true)
  })

  test("before the first usage answer it hides nothing and claims no count; a failed poll keeps the last answer", () => {
    const r = loadFullResets(rememberingFullResets(true))
    for (const missing of [null, undefined, { error: "unavailable" }]) {
      r.update(resetFleet(), missing)
      expect(shownBy(r)).toEqual(RESET_FLEET_IDS)
      expect(resetChip(r.chipsHtml())).toMatchObject({ pressed: "true", count: "\u2014" })
    }
    r.update(resetFleet(), resetQuota())
    expect(shownBy(r)).toEqual(WITH_FULL)
    for (const missing of [null, { error: "unavailable" }]) {
      r.update(resetFleet(), missing)
      expect(shownBy(r)).toEqual(WITH_FULL)
      expect(resetChip(r.chipsHtml())?.count).toBe("3")
    }
  })

  test("the choice is remembered, and storage that is garbage or blocked leaves it off", () => {
    const storage = new MemoryStorage()
    loadFullResets(storage).setOn(true)
    expect(loadFullResets(storage).isOn()).toBe(true)
    loadFullResets(storage).setOn(false)
    expect(loadFullResets(storage).isOn()).toBe(false)
    storage.setItem(FULL_RESETS_KEY, "{not json")
    expect(loadFullResets(storage).isOn()).toBe(false)
    const blocked = { getItem: () => { throw new Error("blocked") }, setItem: () => { throw new Error("blocked") } }
    const r = loadFullResets(blocked)
    r.setOn(true)
    expect(r.isOn()).toBe(true)
  })

  test("?resets=full turns it on, an empty value off, anything else leaves the remembered choice; a link saves nothing", () => {
    const at = (search: string, on: boolean) => {
      const storage = rememberingFullResets(on)
      const isOn = loadFullResets(storage, address(`http://127.0.0.1:3459/profiles${search}`)).isOn()
      expect(storage.writes).toBe(0)
      return isOn
    }
    expect([at("?resets=full", false), at("?resets=", true), at("?resets", true)]).toEqual([true, false, false])
    for (const on of [true, false]) for (const search of ["", "?resets=fable", "?login=needs-auth"]) expect(at(search, on)).toBe(on)
  })

  test("a click under a link rewrites the address and not the remembered choice; without one it saves", () => {
    const chip = (id: string) => ({ closest: () => ({ getAttribute: () => id }) })
    const storage = rememberingFullResets(false)
    const at = address("http://127.0.0.1:3459/profiles?resets=full&login=needs-auth#c1")
    const r = loadFullResets(storage, at)
    expect(r.onClick(chip("full"))).toBe("full")
    expect(at.location.href).toBe("http://127.0.0.1:3459/profiles?resets=&login=needs-auth#c1")
    r.onClick(chip("full"))
    expect(at.location.href).toBe("http://127.0.0.1:3459/profiles?resets=full&login=needs-auth#c1")
    expect(r.onClick(chip("*"))).toBe("*")
    expect(r.isOn()).toBe(false)
    expect(r.onClick({ closest: () => null })).toBeNull()
    expect(storage.writes).toBe(0)
    const plain = address("http://127.0.0.1:3459/profiles?login=needs-auth")
    loadFullResets(storage, plain).onClick(chip("full"))
    expect(plain.replaced).toEqual([])
    expect(loadFullResets(storage).isOn()).toBe(true)
  })

  test("syncChips updates the chip in place", () => {
    const attrs: Record<string, string> = {}
    const r = loaded(new MemoryStorage())
    r.setOn(true)
    r.syncChips({ querySelectorAll: () => [{ setAttribute: (k: string, v: string) => { attrs[k] = v } }] })
    expect(attrs).toEqual({ "aria-pressed": "true", title: "Show all accounts again" })
  })

  for (const [name, html] of [["landing", landingHtml], ["profiles", profilePageHtml]] as const) {
    test(`${name}: embeds the full-reset module once`, () => {
      expect(html.split("var meridianFullResets = (function () {").length - 1).toBe(1)
    })
  }
})

const inTableView = (storage: MemoryStorage, page: "home" | "profiles") => {
  storage.setItem(`meridian.profileTable.${page}`, '{"view":"table"}')
  return storage
}
/** Table rows by id, with whether each is hidden. */
const rowsOf = (html: string) => [...html.matchAll(/data-profile-row="([^"]+)"( hidden)?>/g)].map(m => ({ id: m[1]!, hidden: !!m[2] }))

describe("the landing page filters by full reset", () => {
  const RESET_NONE = `<div class="provider-none reset-none">${FULL_RESETS_NONE_SHOWN_HTML}</div>`
  const open = (storage: MemoryStorage, search = "", quota: unknown = resetQuota(), profiles: unknown[] = resetFleet()) => {
    const page = loadPage(landingHtml, storage, `http://127.0.0.1:3459/${search}`)
    const draw = (q: unknown) => page.run<{ html: string }>(
      `profileSection(${JSON.stringify(q)}, {}, ${JSON.stringify({ profiles, routing: "active" })}, { auth: { loggedIn: true } })`,
    ).html
    return { page, draw, html: draw(quota) }
  }
  const visible = (html: string) => cardsOf(html).filter(c => !c.hidden).map(c => c.id).sort()
  const noneLines = (html: string) => [...html.matchAll(/<div class="provider-none([^"]*)">/g)].map(m => m[1])

  test("the chip follows the login-state chips; off shows every card, on only those with a full reset", () => {
    const { html } = open(new MemoryStorage())
    expect(html).toMatch(/<div class="provider-chips login-chips".*?<\/div><div class="provider-chips reset-chips"/)
    expect(resetChip(html)).toMatchObject({ pressed: "false", count: "3" })
    expect(visible(html)).toEqual(RESET_FLEET_IDS)
    const on = open(rememberingFullResets(true)).html
    expect(visible(on)).toEqual(WITH_FULL)
    expect(headingsOf(on)).toEqual([["claude", false], ["chatgpt", true]])
    expect(noneLines(on)).toEqual([])
  })

  test("table mode filters the same rows", () => {
    const { html } = open(inTableView(rememberingFullResets(true), "home"))
    expect(rowsOf(html).filter(r => !r.hidden).map(r => r.id).sort()).toEqual(WITH_FULL)
  })

  test("it narrows what the other chips leave, and says so once when nothing is left", () => {
    const narrowed = open(rememberingFullResets(true), "?login=needs-auth").html
    expect(visible(narrowed)).toEqual(["c-out"])
    expect(resetChip(narrowed)?.count).toBe("3")
    const none = open(rememberingFullResets(true), "?provider=chatgpt").html
    expect(visible(none)).toEqual([])
    expect(none).toContain(RESET_NONE)
    expect(noneLines(none)).toEqual([" reset-none"])
    // Whatever the other chips already emptied is explained by their own line.
    expect(noneLines(open(rememberingFullResets(true), "?provider=").html)).toEqual([""])
    expect(noneLines(open(rememberingFullResets(true), "?login=expires-soon").html)).toEqual([" login-none"])
    const table = open(inTableView(rememberingFullResets(true), "home"), "?provider=chatgpt").html
    expect(rowsOf(table)).toEqual([])
    expect(noneLines(table)).toEqual([" reset-none"])
  })

  test("a remembered filter empties nothing before the first usage answer, and survives a failed poll", () => {
    const { draw, html } = open(rememberingFullResets(true), "", null)
    expect(visible(html)).toEqual(RESET_FLEET_IDS)
    expect(noneLines(html)).toEqual([])
    expect(visible(draw(resetQuota()))).toEqual(WITH_FULL)
    expect(visible(draw(null))).toEqual(WITH_FULL)
  })

  test("a card updating after a sign-in stays on screen", () => {
    const profiles = resetFleet().map(p => p.id === "c-fable" ? { ...p, factsRefresh: { state: "updating", since: 1 } } : p)
    expect(visible(open(rememberingFullResets(true), "", resetQuota(), profiles).html)).toEqual(["c-fable", ...WITH_FULL].sort())
  })

  test("a click and going back apply to the cards already drawn, and move the empty line", () => {
    const storage = rememberingFullResets(false)
    const { page } = open(storage, "?provider=chatgpt,claude")
    const cards = resetFleet().map(p => {
      const el = stubElement()
      el.attrs.set("data-id", p.id)
      el.attrs.set("data-group", p.id.startsWith("g") ? "chatgpt" : "claude")
      el.attrs.set("data-login-state", p.loginState === "needs_login" ? "needs-auth" : "authenticated")
      return el
    })
    const line = stubElement()
    const root = page.element("content")
    root.querySelectorAll = (s: string) => s === ".profile-card[data-group]" ? cards : []
    root.querySelector = (s: string) => s === ".reset-none" ? line : null
    const shown = () => cards.filter(c => !c.hidden).map(c => c.attrs.get("data-id")).sort()
    page.clickChip("content", "full", "[data-reset-chip]")
    expect(shown()).toEqual(WITH_FULL)
    expect(line.hidden).toBe(true)
    page.at.location.href = "http://127.0.0.1:3459/?provider=chatgpt&resets=full"
    page.dispatch("popstate")
    expect(shown()).toEqual([])
    expect(line.hidden).toBe(false)
    page.at.location.href = "http://127.0.0.1:3459/?resets="
    page.dispatch("popstate")
    expect(shown()).toEqual(RESET_FLEET_IDS)
    expect(line.hidden).toBe(true)
  })
})

describe("the profiles page filters by full reset", () => {
  for (const view of ["card", "table"] as const) {
    const open = (storage: MemoryStorage, search = "", quota: unknown = resetQuota(), profiles: unknown[] = resetFleet()) => {
      const page = loadPage(profilePageHtml, view === "table" ? inTableView(storage, "profiles") : storage, `http://127.0.0.1:3459/profiles${search}`)
      if (storage instanceof WatchedStorage) storage.writes = 0
      const cards = resetFleet().map(p => {
        const el = stubElement()
        el.attrs.set(view === "table" ? "data-profile-row" : "data-id", p.id)
        if (view === "card") {
          el.attrs.set("data-group", p.id.startsWith("g") ? "chatgpt" : "claude")
          el.attrs.set("data-login-state", p.loginState === "needs_login" ? "needs-auth" : "authenticated")
        }
        return el
      })
      page.select(view === "table" ? "#content [data-profile-row]" : "#content .profile-card[data-id]", cards)
      const draw = (q: unknown) => { page.run(`lastProfiles = ${JSON.stringify({ profiles })}; render(lastProfiles, ${JSON.stringify(q)})`) }
      draw(quota)
      return {
        page, draw,
        shown: () => cards.filter(c => !c.hidden).map(c => c.attrs.get(view === "table" ? "data-profile-row" : "data-id")).sort(),
        lines: () => ["profiles-provider-none", "profiles-login-none", "profiles-reset-none", "profiles-no-match"].filter(id => !page.element(id).hidden),
        chip: () => resetChip(page.element("profiles-reset-chips").innerHTML),
      }
    }

    test(`${view} view: off shows all, on only accounts with a full reset, and the chip counts them`, () => {
      const storage = rememberingFullResets(false)
      const { page, shown, lines, chip } = open(storage)
      expect(chip()).toMatchObject({ pressed: "false", count: "3" })
      expect(shown()).toEqual(RESET_FLEET_IDS)
      page.run("meridianFullResets.setOn(true); applyProfileFilter()")
      expect(shown()).toEqual(WITH_FULL)
      expect(lines()).toEqual([])
      expect(open(storage).shown()).toEqual(WITH_FULL)
    })

    test(`${view} view: it narrows the other chips and the search, with one empty line at a time`, () => {
      const storage = rememberingFullResets(false)
      const { page, shown, lines } = open(storage, "?resets=full&login=needs-auth")
      expect(shown()).toEqual(["c-out"])
      page.run("setProfileQuery('c-full')")
      expect([shown(), lines()]).toEqual([[], ["profiles-no-match"]])
      page.run("setProfileQuery('')")
      for (const [search, line] of [["?resets=full&provider=chatgpt", "profiles-reset-none"], ["?resets=full&provider=", "profiles-provider-none"], ["?resets=full&login=expires-soon", "profiles-login-none"]] as const) {
        page.at.location.href = `http://127.0.0.1:3459/profiles${search}`
        page.dispatch("popstate")
        expect([shown(), lines()]).toEqual([[], [line]])
      }
      expect(storage.writes).toBe(0)
    })

    test(`${view} view: unread usage empties nothing, an updating card stays, and an expired reset drops at the next poll`, () => {
      const updating = resetFleet().map(p => p.id === "c-fable" ? { ...p, factsRefresh: { state: "updating", since: 1 } } : p)
      const { draw, shown, lines, chip } = open(rememberingFullResets(true), "", null, updating)
      expect([shown(), lines(), chip()?.count]).toEqual([RESET_FLEET_IDS, [], "\u2014"])
      draw(resetQuota())
      expect(shown()).toEqual(["c-fable", ...WITH_FULL].sort())
      const later = resetQuota()
      later.profiles[0] = banked("c-full", "full", { expiresAt: Date.now() - 1 })
      draw(later)
      expect(shown()).toEqual(["c-fable", "c-held", "c-out"])
      expect(chip()?.count).toBe("2")
    })

    test(`${view} view: a link to an account the filter hides turns it off, in the address when the address set it`, () => {
      for (const [search, href, stored] of [["", "http://127.0.0.1:3459/profiles#c-fable", "false"], ["?resets=full", "http://127.0.0.1:3459/profiles?resets=#c-fable", "true"]] as const) {
        const storage = rememberingFullResets(true)
        const { page, shown } = open(storage, search)
        const target = stubElement()
        if (view === "table") target.attrs.set("data-profile-row", "c-fable")
        else { target.attrs.set("data-group", "claude"); target.attrs.set("data-login-state", "authenticated") }
        page.element("profile-c-fable").getAttribute = target.getAttribute
        page.run("location.hash = '#c-fable'; jumpToProfileAnchor()")
        expect(shown()).toEqual(RESET_FLEET_IDS)
        expect(page.at.location.href).toBe(href)
        expect(storage.getItem(FULL_RESETS_KEY)).toBe(stored)
      }
    })
  }

  test("a click on the chip and on the empty line's button filters the cards in place", () => {
    const page = loadPage(profilePageHtml, new MemoryStorage(), "http://127.0.0.1:3459/profiles?provider=chatgpt")
    page.run(`lastProfiles = ${JSON.stringify({ profiles: resetFleet() })}; render(lastProfiles, ${JSON.stringify(resetQuota())})`)
    const card = stubElement()
    card.attrs.set("data-id", "g-seat")
    card.attrs.set("data-group", "chatgpt")
    card.attrs.set("data-login-state", "authenticated")
    page.select("#content .profile-card[data-id]", [card])
    page.clickChip("profiles-section", "full", "[data-reset-chip]")
    expect([card.hidden, page.element("profiles-reset-none").hidden]).toEqual([true, false])
    expect(profilePageHtml).toContain(`id="profiles-reset-none" hidden>${FULL_RESETS_NONE_SHOWN_HTML}</div>`)
    page.clickChip("profiles-section", "*", "[data-reset-chip]")
    expect([card.hidden, page.element("profiles-reset-none").hidden]).toEqual([false, true])
  })
})

describe("an account right after a reset, before Anthropic confirms it", () => {
  const at = Date.parse("2026-12-24T20:00:00Z")
  const renews = Date.now() + 3 * DAY_MS
  const limited = { reason: "rate_limited", consecutiveFailures: 2, lastFailureAt: at }
  const assumed = (over: Record<string, unknown> = {}) => ({
    ...banked("c1", "full", { resetsLeft: 0, usableNow: false }), stale: true, fetchedAt: at, failure: limited,
    windows: [{ type: "five_hour", utilization: 0.6, resetsAt: renews }, { type: "seven_day", utilization: 0, resetsAt: renews }, { type: "seven_day_fable", utilization: 0, resetsAt: renews }],
    resetAssumed: { at, windows: ["seven_day", "seven_day_fable"] }, ...over,
  })
  const pending = { id: "c1", windows: [], bankedResets: null, fetchedAt: null, stale: false, error: "rate_limited", failure: limited, resetAssumed: { at, windows: [] } }
  const MARK = "reset used, not confirmed yet"
  const TITLE = `A reset was used at ${new Date(at).toLocaleString()}. 7d, 7d Fable assumed to be at 0% until Anthropic confirms it; other figures are from the last reading before it.`
  const profiles = [claude("c1", { isActive: true }), claude("c2")]
  const draw = (page: "home" | "profiles", quota: unknown, table = false) => {
    const storage = table ? inTableView(new MemoryStorage(), page) : new MemoryStorage()
    if (page === "home") return loadPage(landingHtml, storage).run<{ html: string }>(
      `profileSection(${JSON.stringify({ profiles: [quota] })}, {}, ${JSON.stringify({ profiles, routing: "active" })}, { auth: { loggedIn: true } })`).html
    const loaded = loadPage(profilePageHtml, storage)
    loaded.run(`lastProfiles = ${JSON.stringify({ profiles })}; render(lastProfiles, ${JSON.stringify({ profiles: [quota] })})`)
    return loaded.element("content").innerHTML
  }

  test("/profiles: one calm mark in place of the age, assumed windows tagged, and no failed-check line for a rate limit", () => {
    const html = draw("profiles", assumed())
    expect(html).toContain(`<span class="usage-as-of" title="${TITLE}">${MARK}</span>`)
    expect(html.split(MARK).length - 1).toBe(1)
    expect([...html.matchAll(/<span class="usage-label">([^<]+)<\/span><span class="usage-pct">(\d+%)<span class="cached-tag">\((\w+)\)/g)].map(m => m.slice(1)))
      .toEqual([["5h", "60%", "cached"], ["7d", "0%", "assumed"], ["7d Fable", "0%", "assumed"]])
    expect(html).not.toContain("usage-stale-note")
    expect(html).not.toContain("Redeem full reset")
  })

  test("/profiles: another kind of failure is still said, without calling the assumed figures a reading", () => {
    const html = draw("profiles", assumed({ failure: { ...limited, reason: "provider_unreachable" } }))
    expect(html).toContain('<div class="usage-stale-note">Last 2 checks failed (usage endpoint unavailable), retrying.</div>')
  })

  test("/: the card carries the mark once under its figures", () => {
    const html = draw("home", assumed())
    expect(html).toContain(`<div class="usage-row credits-row" title="${TITLE}"><span class="w-credits-note credits-pace">${MARK}</span></div>`)
    expect(html.split(MARK).length - 1).toBe(1)
  })

  for (const page of ["home", "profiles"] as const) {
    test(`${page} table: the assumed weekly cell says so, the five-hour one stays a last reading`, () => {
      const row = draw(page, assumed(), true).split('data-profile-row="c1"')[1]!.split("</tr>")[0]!
      const cells = Object.fromEntries([...row.matchAll(/data-key="(fiveHour|weekly)">(.*?)<\/td>/g)].map(m => [m[1], m[2]]))
      expect(cells.weekly).toMatch(/^0%/)
      expect(cells.weekly).toContain(`<span title="${TITLE}">Reset used, not confirmed yet</span>`)
      expect(cells.weekly).not.toContain("Last reading")
      expect(cells.fiveHour).toContain("Last reading")
    })

    test(`${page}: a reset with no reading before it says the first reading is pending`, () => {
      for (const table of [false, true]) {
        const html = draw(page, pending, table)
        expect(html).toMatch(/reset used, first reading pending/i)
        expect(html).not.toMatch(/No reading yet|no usage data yet/)
      }
    })

    test(`${page}: without the mark a missing reading is not called a first one`, () => {
      const html = draw(page, { ...pending, resetAssumed: undefined })
      expect(html).toMatch(/no current reading/i)
      expect(html).not.toMatch(/No reading yet|no usage data yet|reset used/i)
    })
  }
})

describe("Fable resets on accounts that barely use Fable", () => {
  // Two days into the week: 1% used is heading for 3.5%, 6% for 21%, 10% for 35%.
  const account = (id: string, used: number | null, kinds: string[]) => ({
    id, error: null, stale: true, fetchedAt: Date.now(),
    windows: used === null ? [] : [{ type: "seven_day_fable", utilization: used / 100, resetsAt: Date.now() + 5 * DAY_MS }],
    bankedResets: { eligible: true, nextGrantId: null, grants: kinds.map(kind => ({ id: `${id}-${kind}`, kind, resetsLeft: 1, expiresAt: Date.now() + DAY_MS, usableNow: true })) },
  })
  const quota = () => ({ profiles: [
    account("c-both", 1, ["full", "fable"]), account("c-only", 1, ["fable"]), account("c-some", 6, ["fable", "unknown"]),
    account("c-heavy", 10, ["fable"]), account("c-unread", null, ["fable"]),
  ] })
  const profiles = ["c-both", "c-only", "c-some", "c-heavy", "c-unread"].map(id => claude(id))
  const KINDS = [["full", /full reset/i], ["fable", /fable reset/i], ["other", /(other|unrecognised) reset/i]] as const

  /** What each account shows after the page's own poll, with the given display settings. */
  const polled = async (page: "home" | "profiles", settings: unknown, table = false) => {
    const storage = table ? inTableView(new MemoryStorage(), page) : new MemoryStorage()
    if (table && page === "home") storage.setItem("meridian.profileTable.home", '{"view":"table","order":["name","fullReset","fableReset","otherReset"],"hidden":[]}')
    const loaded = loadPage(page === "home" ? landingHtml : profilePageHtml, storage)
    const poll = async (display: unknown) => {
      const answers = { "/profiles/list": { profiles, routing: "active" }, "/v1/usage/quota/all": quota(), "/health": { auth: { loggedIn: true } },
        "/telemetry/summary?window=86400000": { totalRequests: 0, errorCount: 0 }, "/settings/api/routing": {}, "/settings/api/layout": display }
      loaded.run(`var answers = ${JSON.stringify(answers)}; fetch = function (url) { return answers[url] ? Promise.resolve({ ok: true, json: function () { return Promise.resolve(answers[url]); } }) : Promise.reject(new Error(url)); }`)
      await loaded.run<Promise<void>>("refresh()")
      const html = loaded.element("content").innerHTML
      const chunks = table ? html.split('data-profile-row="').slice(1) : html.split(/<div class="profile-card /).slice(1)
      return Object.fromEntries(chunks.map((chunk, i) => {
        const text = table ? [...chunk.matchAll(/data-key="(full|fable|other)Reset">(?!&#8212;)/g)].map(m => `${m[1]} reset`).join() : chunk.replace(/title="[^"]*"/g, "")
        return [profiles[i]!.id, KINDS.filter(([, name]) => name.test(text)).map(([kind]): string => kind)]
      }))
    }
    return { poll, shown: await poll(settings) }
  }
  const ALL = { "c-both": ["full", "fable"], "c-only": ["fable"], "c-some": ["fable", "other"], "c-heavy": ["fable"], "c-unread": ["fable"] }

  for (const page of ["home", "profiles"] as const) for (const table of [false, true]) {
    test(`${page} ${table ? "table" : "cards"}: hidden only when asked, at the pace asked for, from the next poll on`, async () => {
      const { poll, shown } = await polled(page, { hideLowUseFableResets: false, lowFableUsePercent: 25 }, table)
      expect(shown).toEqual(ALL)
      expect(await poll({ hideLowUseFableResets: true, lowFableUsePercent: 25 })).toEqual({ ...ALL, "c-both": ["full"], "c-only": [], "c-some": ["other"] })
      // A poll that cannot read the settings keeps the last answer.
      expect(await poll(undefined)).toEqual({ ...ALL, "c-both": ["full"], "c-only": [], "c-some": ["other"] })
      expect(await poll({ hideLowUseFableResets: true, lowFableUsePercent: 20 })).toEqual({ ...ALL, "c-both": ["full"], "c-only": [] })
      expect(await poll({ hideLowUseFableResets: false, lowFableUsePercent: 20 })).toEqual(ALL)
    })
  }

  test("an instance that cannot say hides nothing", async () => {
    for (const page of ["home", "profiles"] as const) expect((await polled(page, undefined)).shown).toEqual(ALL)
  })
})
