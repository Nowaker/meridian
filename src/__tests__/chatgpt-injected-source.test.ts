import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { CodexPoolResult } from "../proxy/codex/pool"
import { withInjectedChatGptSeats } from "../proxy/chatgpt/injectedSource"
import { chatGptRefusalPoolKey } from "../proxy/chatgpt/routeRefusal"
import type { ChatGptCredentialSource, ChatGptSeatView } from "../proxy/chatgpt/source"
import { InjectedAccessTokens } from "../proxy/injectedAccessTokens"

describe("the credentials a refused ChatGPT turn is proven on", () => {
  const configDir = process.env.MERIDIAN_CONFIG_DIR
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "injected-source-"))
    process.env.MERIDIAN_CONFIG_DIR = dir
  })
  afterEach(() => {
    if (configDir === undefined) delete process.env.MERIDIAN_CONFIG_DIR
    else process.env.MERIDIAN_CONFIG_DIR = configDir
    rmSync(dir, { recursive: true, force: true })
  })

  const push = async (seats: Readonly<Record<string, string>>, lapsesInMs = 3_600_000) => {
    const tokens = new InjectedAccessTokens()
    await tokens.replace({ version: 1, generatedAt: new Date().toISOString(), claude: [], chatgpt: Object.entries(seats).map(([seat, accessToken]) => ({
      name: seat, accountUserId: seat, accountId: "workspace", email: null, accessToken, expiresAt: Date.now() + lapsesInMs })) })
    return tokens
  }
  /** An instance's own logins; one that has lapsed cannot be witnessed. */
  const ownSource = (logins: Readonly<Record<string, "live" | "lapsed">>): ChatGptCredentialSource => {
    const pool = (seats: readonly string[]): CodexPoolResult => ({ error: null, pool: { path: "own", accounts: seats.map(seat => ({
      accountUserId: seat, accountId: "workspace", email: null, accessToken: `own-${seat}`, expiresAt: null, organizationId: null, accountLabel: null, planType: null, enabled: true })) } })
    return {
      mode: "owned",
      seats: () => Object.entries(logins).map(([id, state]): ChatGptSeatView => ({ id, email: null, planType: null, expiresAt: null, eligible: state === "live", ...(state === "lapsed" ? { reason: "expired" } : {}) })),
      candidateSeats: () => Object.keys(logins),
      credentials: async () => ({ ok: false, reason: "unknown" }),
      isServing: () => true,
      usagePool: () => pool(Object.keys(logins)),
      refusalPool: (_model, keptOut) => {
        const reachable = Object.entries(logins).filter(([seat]) => !keptOut.has(seat))
        return reachable.some(([, state]) => state === "lapsed") ? undefined : pool(reachable.map(([seat]) => seat))
      },
      describeUnavailable: () => "none",
      acquire: async () => {},
      release: () => {},
    }
  }
  const witness = (source: ChatGptCredentialSource, keptOut: readonly string[] = []) =>
    source.refusalPool?.("gpt-6.2-sol", new Set(keptOut))?.pool?.accounts.map(account => account.accessToken)

  it("are the pushed access of every seat but those kept out", async () => {
    const source = withInjectedChatGptSeats(undefined, await push({ a: "pushed-a", b: "pushed-b" }))
    expect(witness(source)).toEqual(["pushed-a", "pushed-b"])
    expect(witness(source, ["a"])).toEqual(["pushed-b"])
  })

  it("are each seat's own where the instance has a login, and the push where that has lapsed", async () => {
    const source = withInjectedChatGptSeats(ownSource({ live: "live", lapsed: "lapsed" }), await push({ lapsed: "pushed-lapsed", live: "unused" }))
    expect(witness(source)).toEqual(["own-live", "pushed-lapsed"])
    expect(witness(source, ["live"])).toEqual(["pushed-lapsed"])
  })

  it("are the push where the instance's own login serves no longer, though its token has time left", async () => {
    const own = ownSource({ refused: "live", serving: "live" })
    const source = withInjectedChatGptSeats({ ...own, seats: () => own.seats().map(seat => ({ ...seat, expiresAt: Date.now() + 3_600_000,
      ...(seat.id === "refused" ? { eligible: false, reason: "requires_reauth" as const } : { renewalLost: { at: 1, reason: "refresh_unverified" as const, signInBy: Date.now() + 3_600_000 } }) })) },
    await push({ refused: "pushed-refused", serving: "unused" }))
    expect(witness(source)).toEqual(["own-serving", "pushed-refused"])
  })

  it("change with a push that replaces one of them, and with no other", async () => {
    const key = (tokens: InjectedAccessTokens, keptOut: readonly string[] = []) =>
      chatGptRefusalPoolKey(withInjectedChatGptSeats(undefined, tokens).refusalPool?.("gpt-6.2-sol", new Set(keptOut)))
    const now = Date.now
    const at = now()
    Date.now = () => at
    try {
      const before = await push({ a: "pushed-a", b: "pushed-b" })
      const [whole, withoutB] = [key(before), key(before, ["b"])]
      const same = await push({ a: "pushed-a", b: "pushed-b" })
      expect(key(same)).toBe(whole!)
      const after = await push({ a: "pushed-a", b: "newer-b" })
      expect(key(after)).not.toBe(whole!)
      expect(key(after, ["b"])).toBe(withoutB!)
    } finally {
      Date.now = now
    }
  })

  it("are none while a reachable seat has only lapsed or refused access", async () => {
    const tokens = await push({ a: "pushed-a", b: "pushed-b" })
    const source = withInjectedChatGptSeats(undefined, tokens)
    await tokens.refuse("chatgpt", "b", tokens.chatgpt()[0]!.generation)
    expect(witness(source)).toBeUndefined()
    expect(witness(source, ["b"])).toEqual(["pushed-a"])
    expect(witness(withInjectedChatGptSeats(ownSource({ a: "lapsed" }), await push({})))).toBeUndefined()
  })

  it("are the instance's own witness unchanged where nothing is pushed", async () => {
    const own = ownSource({ a: "live" })
    expect(withInjectedChatGptSeats(own, await push({})).refusalPool?.("gpt-6.2-sol", new Set())).toEqual(own.refusalPool!("gpt-6.2-sol", new Set())!)
    expect(withInjectedChatGptSeats(undefined, await push({})).refusalPool?.("gpt-6.2-sol", new Set())).toBeUndefined()
  })
})
