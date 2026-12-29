import { expect, test } from "bun:test"
import { buildProfileCatalog, displayClaudeFacts, listChatGptPlaceholders, profileCatalogSchema } from "../proxy/profileCatalog"

test("catalog parsing keeps only version 1 identity and plan fields", () => {
  const response = buildProfileCatalog({ claude: [], chatgpt: [] })
  const input = {
    ...response, telemetry: ["test-history"],
    claude: [{ id: "work", type: "claude-max", organizationName: "Work", apiKey: "fake-api-key" }],
    chatgpt: [{ name: "work-gpt", accountUserId: "acct-user", accountId: "workspace", refreshToken: "fake-refresh", utilization: 0.8 }],
  }
  expect(profileCatalogSchema.parse(input)).toEqual({
    ...response,
    claude: [{ id: "work", type: "claude-max", organizationName: "Work" }],
    chatgpt: [{ name: "work-gpt", accountUserId: "acct-user", accountId: "workspace" }],
  })
  expect(profileCatalogSchema.safeParse({ ...input, version: 2 }).success).toBe(false)
})

test("catalog accepts optional aliases but rejects non-string alias entries", () => {
  const catalog = buildProfileCatalog({ claude: [], chatgpt: [] })
  const seat = { name: "work-gpt", accountUserId: "acct-user" }

  const valid = { ...catalog, chatgpt: [{ ...seat, aliases: ["old-work"] }] }
  expect(profileCatalogSchema.parse(valid)).toEqual(valid)
  const invalid = { ...catalog, chatgpt: [{ ...seat, aliases: [42] }] }
  expect(profileCatalogSchema.safeParse(invalid).success).toBe(false)
})

test("Claude catalog supplies missing fields, but never fills them from a different known account", () => {
  const cached = { accountUuid: "master-id", email: "work@example.test", organizationName: "Work", planLabel: "Team Premium" }
  expect(displayClaudeFacts({ accountUuid: "master-id", planLabel: "Team Standard" }, cached)).toMatchObject({
    planLabel: "Team Standard", email: "work@example.test", organizationName: "Work",
  })
  expect(displayClaudeFacts({ accountUuid: "different-id" }, cached)).toMatchObject({
    accountUuid: "different-id", email: null, organizationName: null, planLabel: null,
  })
})

test("a later local canonical name or alias hides an imported ChatGPT name collision", () => {
  const catalog = [
    { name: "renamed", accountUserId: "one" },
    { name: "claude", accountUserId: "two" },
    { name: "still-missing", accountUserId: "three", aliases: ["renamed", "old-three"] },
  ]
  const live = [{ id: "real", seat: "local", aliases: ["renamed"] }]
  expect(listChatGptPlaceholders(catalog, live, { reserved: new Set(["claude"]) }).map(({ id, aliases }) => ({ id, aliases })))
    .toEqual([{ id: "still-missing", aliases: ["old-three"] }])
})
