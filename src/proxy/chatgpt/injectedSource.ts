import type { ChatGptAccess, InjectedAccessTokens } from "../injectedAccessTokens"
import type { CodexPoolAccount } from "../codex/pool"
import { decodeCodexToken } from "../codex/token"
import type { ChatGptCredentialSource, ChatGptSeatView } from "./source"

export function chatGptSeatBlocksInjection(seat: ChatGptSeatView, mode: ChatGptCredentialSource["mode"]): boolean {
  if (mode !== "owned") return true
  // "expired": a read-only instance's login ran out, and it may not renew it.
  // "requires_reauth": its access ran out or was refused, and nothing renews it.
  return seat.reason !== "expired" && seat.reason !== "requires_reauth"
}

const asPoolAccount = (seat: ChatGptAccess): CodexPoolAccount => ({
  accountUserId: seat.accountUserId, accountId: seat.accountId, email: seat.email, accessToken: seat.accessToken, expiresAt: seat.expiresAt,
  organizationId: null, accountLabel: null, planType: decodeCodexToken(seat.accessToken)?.planType ?? null, enabled: true,
})

export function withInjectedChatGptSeats(own: ChatGptCredentialSource | undefined, tokens: InjectedAccessTokens): ChatGptCredentialSource {
  const servedByOwn = (ownSeats: readonly ChatGptSeatView[]) =>
    new Set(ownSeats.filter(seat => own && chatGptSeatBlocksInjection(seat, own.mode)).map(seat => seat.id))
  const injectedOnly = (ownSeats: readonly ChatGptSeatView[]) => {
    const connected = servedByOwn(ownSeats)
    return tokens.chatgpt().filter(seat => !connected.has(seat.accountUserId))
  }
  return {
    ...own,
    mode: own?.mode ?? "owned",
    seats(model) {
      const seats = own?.seats(model) ?? []
      const injected = injectedOnly(seats)
      const replaced = new Set(injected.map(seat => seat.accountUserId))
      return [...seats.filter(seat => !replaced.has(seat.id)), ...injected.map((seat): ChatGptSeatView => ({
        id: seat.accountUserId, accountId: seat.accountId, email: seat.email,
        planType: decodeCodexToken(seat.accessToken)?.planType ?? null,
        expiresAt: seat.expiresAt, eligible: true,
        injected: { name: seat.name, source: seat.source, signInBy: seat.signInBy },
      }))]
    },
    candidateSeats(model) {
      return [...new Set([...(own?.candidateSeats(model) ?? []), ...injectedOnly(own?.seats(model) ?? []).map(seat => seat.accountUserId)])]
    },
    async credentials(seat, options) {
      const injected = injectedOnly(own?.seats(options?.model) ?? []).find(entry => entry.accountUserId === seat)
      if (!injected) return own?.credentials(seat, options) ?? { ok: false, reason: "unknown" }
      const { accountUserId, accountId, accessToken, generation: injectedGeneration } = injected
      return { ok: true, account: { accountUserId, accountId, accessToken, injectedGeneration } }
    },
    rejectInjected: (seat, generation) => tokens.refuse("chatgpt", seat, generation),
    isServing: () => own?.isServing() === true || injectedOnly(own?.seats() ?? []).length > 0,
    usagePool: () => own?.usagePool() ?? { error: null, pool: { path: "injected-access", accounts: [] } },
    expectsPush: () => tokens.hasChatGptInventory() && tokens.expectsPush(),
    pushedUsagePool: () => ({ error: null, pool: { path: "injected-access", accounts: injectedOnly(own?.seats() ?? []).map(asPoolAccount) } }),
    // Each seat is witnessed by what it serves on: a pushed one by the push,
    // whatever lapsed login of its own is here, every other one by its own.
    refusalPool(model, keptOut) {
      const seats = own?.seats(model) ?? []
      const connected = servedByOwn(seats)
      const injected = injectedOnly(seats)
      const lapsed = tokens.chatgptLapsed().filter(seat => !connected.has(seat))
      if (injected.length === 0 && lapsed.length === 0) return own?.refusalPool?.(model, keptOut)
      // In the fleet, yet unlisted until the next push: nothing says what it has left.
      if (lapsed.some(seat => !keptOut.has(seat))) return
      const notOwn = new Set([...keptOut, ...injected.map(seat => seat.accountUserId)])
      const ownPool = seats.every(seat => notOwn.has(seat.id)) ? { accounts: [] } : own?.refusalPool?.(model, notOwn)?.pool
      if (!ownPool) return
      return { error: null, pool: { path: "injected-access",
        accounts: [...ownPool.accounts, ...injected.filter(seat => !keptOut.has(seat.accountUserId)).map(asPoolAccount)] } }
    },
    describeUnavailable: reasons => own?.describeUnavailable(reasons) ?? "No usable injected ChatGPT access token; wait for a new push or connect a local seat.",
    acquire: async () => { await own?.acquire() },
    release: () => { own?.release() },
  }
}
