import { expect, test } from "bun:test"
import { withClaudeCredentialPublication } from "../proxy/claudeCredentialPublication"
import { refreshOAuthToken, type CredentialStore, type CredentialsFile } from "../proxy/tokenRefresh"

test.each(["accessToken", "refreshToken"] as const)(
  "a delayed rotation leaves a login with a changed %s in the credential store",
  async changed => {
    const oauth = {
      accessToken: "fixture-old-access", refreshToken: "fixture-old-refresh", expiresAt: 1,
      subscriptionType: "max", rateLimitTier: "fixture-tier", planCheckedAt: Date.now(),
    }
    const previous = { claudeAiOauth: { ...oauth } }
    const login = { claudeAiOauth: { ...oauth, [changed]: "fixture-login-token", expiresAt: 1_900_000_000_000 } }
    let stored: CredentialsFile = previous
    const store: CredentialStore = {
      async read() { return previous },
      async readAuthoritative() { return stored },
      async write(credentials) { stored = credentials; return true },
    }

    const originalFetch = globalThis.fetch
    const started = Promise.withResolvers<void>()
    const response = Promise.withResolvers<Response>()
    const timeout = setTimeout(() => started.reject(new Error("Fixture token exchange did not start")), 1_000)
    globalThis.fetch = Object.assign(async (url: Parameters<typeof fetch>[0]) => {
      if (String(url) !== "https://platform.claude.com/v1/oauth/token") throw new Error("Unexpected fixture request")
      started.resolve()
      return response.promise
    }, { preconnect: originalFetch.preconnect })
    const refreshing = refreshOAuthToken(store)
    try {
      await started.promise
      await withClaudeCredentialPublication(store, () => store.write(structuredClone(login)))
    } finally {
      clearTimeout(timeout)
      response.resolve(Response.json({ access_token: "fixture-older-rotation", expires_in: 3600 }))
      try { await refreshing } finally { globalThis.fetch = originalFetch }
    }

    expect(await store.readAuthoritative?.()).toEqual(login)
    expect(previous.claudeAiOauth).toEqual(oauth)
  },
)
