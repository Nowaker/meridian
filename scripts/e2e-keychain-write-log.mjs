// Controlled command failure against the actual compiled credential store.
// No security command or real Keychain item is used. Synthetic values only.
// bun build src/proxy/tokenRefresh.ts --target node --outdir <temporary-dir>
// E2E_CREDENTIAL_STORE_BUNDLE=<temporary-dir>/tokenRefresh.js node <this script>
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import { syncBuiltinESMExports } from 'node:module'
import { PassThrough } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { format } from 'node:util'

const bundle = process.env.E2E_CREDENTIAL_STORE_BUNDLE
assert(bundle, 'Set E2E_CREDENTIAL_STORE_BUNDLE to the built tokenRefresh.js')
const bundlePath = resolve(bundle)
const bundleUrl = pathToFileURL(bundlePath)
const inspector = fileURLToPath(new URL('./native/meridian-macos-credential-inspection', bundleUrl))
const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')
assert(platformDescriptor, 'Node process.platform is unavailable')
const account = os.userInfo().username
const credentials = { claudeAiOauth: {
  accessToken: 'SYNTHETIC-CREDENTIAL-MUST-NOT-APPEAR', refreshToken: 'SYNTHETIC-REFRESH', expiresAt: 2000000000000,
} }
const failureMarker = 'SYNTHETIC-PRIVATE-COMMAND-ERROR'
const privateValues = [credentials.claudeAiOauth.accessToken, credentials.claudeAiOauth.refreshToken, failureMarker]
const privateForms = privateValues.flatMap(value => [value.toLowerCase(), Buffer.from(value).toString('hex')])
const containsPrivateValue = text => privateForms.some(value => text.toLowerCase().includes(value))

const originalExec = childProcess.execFile
const originalPlatform = os.platform
const originalConsole = { debug: console.debug, log: console.log, info: console.info, warn: console.warn, error: console.error }
const lines = []
const calls = []
const configDir = mkdtempSync(join(dirname(bundlePath), 'keychain-write-log-fixture-'))
const fixtureEnv = { OPENCODE_CLAUDE_PROVIDER_DEBUG: '1', MERIDIAN_CREDENTIALS_READONLY: '0', MERIDIAN_CONFIG_DIR: configDir }
const previousEnv = Object.entries(fixtureEnv).map(([key]) => [key, process.env[key]])
let service
let writer

try {
  Object.assign(process.env, fixtureEnv)
  for (const level of Object.keys(originalConsole)) console[level] = (...args) => lines.push(format(...args))
  childProcess.execFile = (file, args, options, callback) => {
    calls.push({ file, args })
    if (file === inspector && args.length === 2 && args[0] === service && args[1] === account) {
      queueMicrotask(() => callback(null, 'apple-tool\n', ''))
      return {}
    }
    if (file !== '/usr/bin/security' || args.length !== 1 || args[0] !== '-i' || options.shell !== false) {
      queueMicrotask(() => callback(Object.assign(new Error('Unexpected subprocess'), { code: 1 }), '', ''))
      return {}
    }
    const stdin = new PassThrough()
    const chunks = []
    stdin.on('data', chunk => chunks.push(chunk))
    writer = { stdin, chunks }
    setImmediate(() => {
      const error = Object.assign(new Error(`${failureMarker}: ${privateValues.join(' ')}`), { code: 42, cmd: credentials.claudeAiOauth.accessToken })
      callback(error, Buffer.alloc(0), Buffer.alloc(0))
    })
    return { stdin }
  }
  os.platform = () => 'darwin'
  Object.defineProperty(process, 'platform', { ...platformDescriptor, value: 'darwin' })
  syncBuiltinESMExports()

  const { createPlatformCredentialStore, configDirToKeychainService } = await import(bundleUrl.href)
  service = configDirToKeychainService(configDir)
  assert.match(service, /^Claude Code-credentials-[a-f0-9]{8}$/)
  const store = createPlatformCredentialStore({ claudeConfigDir: configDir })
  const written = await store.write(credentials)
  assert.equal(calls.length, 2, 'Expected one ownership check and one writer invocation')
  assert(calls[0].file === inspector && calls[0].args[0] === service && calls[0].args[1] === account, 'Incorrect inspector scope')
  assert(calls.every(({ args }) => !args.some(containsPrivateValue)), 'Credential transported through child argv')
  assert(writer?.stdin.writableFinished, 'The writer did not complete its single piped command')
  const command = Buffer.concat(writer.chunks).toString('utf8')
  const scope = `add-generic-password -U -s ${JSON.stringify(service)} -a ${JSON.stringify(account)}`
  const payload = JSON.stringify(credentials)
  assert(command === `${scope} -w ${JSON.stringify(payload)}\n` || command === `${scope} -X ${Buffer.from(payload).toString('hex')}\n`,
    'Expected one scoped update command carrying the exact synthetic payload on stdin')
  assert.equal(written, false, 'The controlled failed command was reported successful')
  assert(!lines.some(containsPrivateValue), 'Credential command failure leaked private subprocess details')
  const prefix = '[opencode-claude-code-provider] '
  const events = lines.filter(line => line.startsWith(prefix)).map(line => JSON.parse(line.slice(prefix.length)))
  const failures = events.filter(event => event.event === 'token_refresh.keychain_write_failed')
  assert(failures.length === 1 && failures[0].service === service && failures[0].reason === 'command-failed',
    'Missing scoped command-failed event after the injected nonzero exit')
  originalConsole.debug(JSON.stringify({ result: 'PASS', inspectorCalls: 1, writerCalls: 1, transport: 'stdin',
    commandFailed: true, eventLogged: true, secretLeaked: false }))
} finally {
  childProcess.execFile = originalExec
  os.platform = originalPlatform
  Object.defineProperty(process, 'platform', platformDescriptor)
  Object.assign(console, originalConsole)
  syncBuiltinESMExports()
  for (const [key, value] of previousEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(configDir, { recursive: true, force: true })
}
