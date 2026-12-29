/**
 * One Meridian of session-transfer-real-cli.test.ts, in a process of its own:
 * its folders come from the environment (MERIDIAN_CONFIG_DIR,
 * MERIDIAN_SESSION_DIR, HOME), its accounts are API keys against the test's
 * loopback API, and TRANSFER_FIXTURE says the rest. Prints `READY <port>`.
 */
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { configPath } from "../../configDir"
import { rememberOrganization } from "../../proxy/organizationName"
import { startProxyServer } from "../../proxy/server"
import { saveSettings } from "../../settings"

const spec = JSON.parse(process.env.TRANSFER_FIXTURE!) as {
  readonly accounts: ReadonlyArray<{ readonly id: string; readonly accountUuid: string }>
  readonly order: readonly string[]
  readonly upstream: string
  readonly peers: readonly string[]
  readonly secret: string
  readonly organizationUuid: string
}
saveSettings({ routing: "active+priority", profileOrder: [...spec.order], sessionPlacement: false, sessionPullPeers: [...spec.peers] })
for (const account of spec.accounts) {
  rememberOrganization(account.id, { name: null, accountUuid: account.accountUuid, organizationUuid: spec.organizationUuid, email: null })
}
writeFileSync(configPath("session-transfer.secret"), `${spec.secret}\n`, { mode: 0o600 })
const instance = await startProxyServer({
  port: 0, host: "127.0.0.1", silent: false, defaultProfile: spec.order[0],
  profiles: spec.accounts.map(account => ({
    id: account.id, type: "api" as const, apiKey: `key-${account.id}`, baseUrl: spec.upstream,
    claudeConfigDir: join(process.env.MERIDIAN_CONFIG_DIR!, `claude-${account.id}`),
  })),
})
const address = instance.server.address()
console.log(`READY ${typeof address === "object" && address !== null ? address.port : ""}`)
