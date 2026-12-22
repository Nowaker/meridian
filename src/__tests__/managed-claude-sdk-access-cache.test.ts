import { expect, mock, test } from "bun:test"
import { ManagedClaudeSdkUnavailable, prepareManagedClaudeSdkAccess } from "../proxy/managedClaudeSdkAuth"
import type { CredentialStore, CredentialsFile } from "../proxy/tokenRefresh"

const MINUTE = 60_000

function credentials(accessToken: string, expiresIn: number): CredentialsFile {
  return { claudeAiOauth: { accessToken, refreshToken: "synthetic-grant", expiresAt: Date.now() + expiresIn, scopes: ["user:inference"] } }
}

/** A store whose plain read is the in-memory cache and whose authoritative read is the Keychain. */
function store(cached: CredentialsFile | null, stored: CredentialsFile | null) {
  const read = mock(async () => cached)
  const readAuthoritative = mock(async () => stored)
  return { store: { read, readAuthoritative, write: async () => {} } as unknown as CredentialStore, read, readAuthoritative }
}

async function launchWith(s: CredentialStore): Promise<string> {
  const access = await prepareManagedClaudeSdkAccess(s)
  await access.close()
  return access.accessToken
}

test("launches inside the renewal window's margin use the verified cached token without a Keychain read", async () => {
  const s = store(credentials("cached-access", 60 * MINUTE), credentials("stored-access", 60 * MINUTE))
  for (let i = 0; i < 5; i++) expect(await launchWith(s.store)).toBe("cached-access")
  expect(s.read).toHaveBeenCalledTimes(5)
  expect(s.readAuthoritative).toHaveBeenCalledTimes(0)
})

test.each([
  ["within five minutes of expiry", credentials("cached-access", 4 * MINUTE)],
  ["already expired", credentials("cached-access", -MINUTE)],
  ["missing", null],
])("a cached token %s is read again from the store before launch", async (_label, cached) => {
  const s = store(cached, credentials("stored-access", 60 * MINUTE))
  expect(await launchWith(s.store)).toBe("stored-access")
  expect(s.readAuthoritative).toHaveBeenCalledTimes(1)
})

test("a store without an authoritative read still launches from its plain read", async () => {
  const read = mock(async () => credentials("plain-access", 60 * MINUTE))
  expect(await launchWith({ read, write: async () => {} } as unknown as CredentialStore)).toBe("plain-access")
})

test("an unusable stored token after the reread never launches", async () => {
  const s = store(credentials("cached-access", MINUTE), credentials("stored-access", -MINUTE))
  await expect(prepareManagedClaudeSdkAccess(s.store)).rejects.toBeInstanceOf(ManagedClaudeSdkUnavailable)
})

test("the child gets the access token but no refresh grant, so only Meridian can renew", async () => {
  const s = store(credentials("cached-access", 60 * MINUTE), null)
  const access = await prepareManagedClaudeSdkAccess(s.store)
  try {
    const env = access.childEnv({ CLAUDE_CONFIG_DIR: "/profiles/work", CLAUDE_CODE_OAUTH_TOKEN: "inherited" })
    expect(JSON.stringify(env)).not.toContain("synthetic-grant")
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined()
    expect(env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBeString()
    expect(env.CLAUDE_SECURESTORAGE_CONFIG_DIR).not.toBe("/profiles/work")
  } finally {
    await access.close()
  }
})
