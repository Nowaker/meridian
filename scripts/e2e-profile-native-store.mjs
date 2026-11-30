#!/usr/bin/env bun
// Actual OS credential store with synthetic OAuth transport. This is native
// persistence/CLI-format evidence, not a real-account OAuth or model E2E claim.
import { accessSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeSync } from 'node:fs'
import { randomBytes, randomUUID } from 'node:crypto'
import { tmpdir, userInfo } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'

const metadataWitness = String.raw`
#import <Foundation/Foundation.h>
#import <Security/Security.h>

static OSStatus findItem(SecKeychainRef keychain, const char *service, const char *account, SecKeychainItemRef *item) {
  return SecKeychainFindGenericPassword(keychain, (UInt32)strlen(service), service,
    (UInt32)strlen(account), account, NULL, NULL, item);
}

int main(int argc, const char **argv) {
  @autoreleasepool {
    if ((argc != 2 && argc != 4) || SecKeychainSetUserInteractionAllowed(false)) return 1;
    SecKeychainRef keychain = NULL;
    CFArrayRef searchRef = NULL;
    CFArrayRef userSearchRef = NULL;
    if (SecKeychainCopyDefault(&keychain) || SecKeychainCopySearchList(&searchRef) ||
        SecKeychainCopyDomainSearchList(kSecPreferencesDomainUser, &userSearchRef)) return 1;
    if (CFArrayGetCount(userSearchRef) != 1 || !CFEqual(keychain, CFArrayGetValueAtIndex(userSearchRef, 0))) return 1;
    char path[PATH_MAX + 1] = {0};
    UInt32 length = PATH_MAX;
    SecKeychainStatus flags = 0;
    SecKeychainStatus required = kSecUnlockStateStatus | kSecReadPermStatus | kSecWritePermStatus;
    if (SecKeychainGetPath(keychain, &length, path) || strcmp(path, argv[1]) ||
        SecKeychainGetStatus(keychain, &flags) || (flags & required) != required) return 1;
    unsigned fixtureCount = 0, systemCount = 0;
    for (CFIndex i = 0; i < CFArrayGetCount(searchRef); i++) {
      SecKeychainRef candidate = (SecKeychainRef)CFArrayGetValueAtIndex(searchRef, i);
      if (CFEqual(candidate, keychain)) {
        fixtureCount++;
      } else {
        length = PATH_MAX;
        if (++systemCount != 1 || SecKeychainGetPath(candidate, &length, path) ||
            strcmp(path, "/Library/Keychains/System.keychain")) return 1;
        SecKeychainItemRef nonFixtureItem = NULL;
        if (argc == 4 && findItem(candidate, argv[2], argv[3], &nonFixtureItem) != errSecItemNotFound) return 1;
      }
    }
    if (fixtureCount != 1) return 1;
    if (argc == 2) return 0;

    SecKeychainItemRef item = NULL;
    if (findItem(keychain, argv[2], argv[3], &item)) return 1;
    CFDataRef persistentRef = NULL;
    if (SecKeychainItemCreatePersistentReference(item, &persistentRef)) return 1;
    NSData *reference = CFBridgingRelease(persistentRef);
    SecKeychainAttribute attributes[] = {{kSecLabelItemAttr, 0, NULL}, {kSecCreationDateItemAttr, 0, NULL}};
    SecKeychainAttributeList metadata = {2, attributes};
    if (SecKeychainItemCopyContent(item, NULL, &metadata, NULL, NULL)) return 1;
    if (!reference.length || !attributes[0].length || !attributes[1].length) return 1;
    NSData *label = [NSData dataWithBytes:attributes[0].data length:attributes[0].length];
    NSData *created = [NSData dataWithBytes:attributes[1].data length:attributes[1].length];
    if (SecKeychainItemFreeContent(&metadata, NULL)) return 1;

    SecAccessRef access = NULL;
    CFArrayRef aclRef = NULL;
    if (SecKeychainItemCopyAccess(item, &access) || SecAccessCopyACLList(access, &aclRef)) return 1;
    NSArray *acls = CFBridgingRelease(aclRef);
    NSMutableArray *policy = [NSMutableArray array];
    for (id entry in acls) {
      SecACLRef acl = (__bridge SecACLRef)entry;
      NSArray *rights = CFBridgingRelease(SecACLCopyAuthorizations(acl));
      if (!rights.count) return 1;
      if (rights.count == 1 && [rights containsObject:(__bridge NSString *)kSecACLAuthorizationIntegrity]) continue;
      CFArrayRef appsRef = NULL;
      CFStringRef descriptionRef = NULL;
      SecKeychainPromptSelector prompt = 0;
      if (SecACLCopyContents(acl, &appsRef, &descriptionRef, &prompt)) return 1;
      NSArray *apps = CFBridgingRelease(appsRef);
      NSString *description = CFBridgingRelease(descriptionRef);
      NSMutableArray *paths = [NSMutableArray array];
      for (id app in apps) {
        CFDataRef pathRef = NULL;
        if (SecTrustedApplicationCopyData((__bridge SecTrustedApplicationRef)app, &pathRef)) return 1;
        NSData *appPath = CFBridgingRelease(pathRef);
        [paths addObject:[appPath base64EncodedStringWithOptions:0]];
      }
      NSArray *row = @[[rights sortedArrayUsingSelector:@selector(compare:)], @(prompt), description ?: NSNull.null,
        apps ? [paths sortedArrayUsingSelector:@selector(compare:)] : NSNull.null];
      NSData *encoded = [NSJSONSerialization dataWithJSONObject:row options:0 error:NULL];
      if (!encoded) return 1;
      [policy addObject:[encoded base64EncodedStringWithOptions:0]];
    }
    if (!policy.count) return 1;
    NSArray *snapshot = @[[reference base64EncodedStringWithOptions:0], [label base64EncodedStringWithOptions:0],
      [created base64EncodedStringWithOptions:0], [policy sortedArrayUsingSelector:@selector(compare:)]];
    NSData *encoded = [NSJSONSerialization dataWithJSONObject:snapshot options:0 error:NULL];
    return !encoded || fwrite(encoded.bytes, 1, encoded.length, stdout) != encoded.length;
  }
}
`

const proofMode = process.argv.length === 3 && process.argv[2] === '--github-hosted-native'
const security = '/usr/bin/security'
let stage = 'harness-started'
let root
let keychainDir
let keychain
let result = 'FAIL'
const verified = []

function check(condition) {
  if (!condition) throw new Error('Native profile store proof failed')
}

function command(file, args, input) {
  const output = spawnSync(file, args, { input, timeout: 15_000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 })
  check(output.status === 0)
  return output.stdout
}

function reportStage(state) {
  const line = `${JSON.stringify({ result: state, platform: process.platform, transport: 'synthetic', realAccount: false,
    verified, ...(state === 'FAIL' ? { failedStage: stage } : state === 'STARTED' ? { stage } : {}) })}\n`
  if (!proofMode) return process.stdout.write(line)
  const report = fstatSync(3)
  check(report.isFile() && report.uid === process.getuid() && (report.mode & 0o077) === 0)
  check(writeSync(3, line) === Buffer.byteLength(line))
  fsyncSync(3)
}

function requireDisposableRunner() {
  stage = 'runner-platform'
  check(proofMode && process.platform === 'darwin' && process.arch === 'x64')
  stage = 'runner-os-arch'
  check(process.env.RUNNER_OS === 'macOS' && process.env.RUNNER_ARCH === 'X64')
  stage = 'runner-ci-context'
  check(process.env.GITHUB_ACTIONS === 'true' && process.env.CI === 'true' && process.env.GITHUB_JOB === 'native-profile-store'
    && process.env.MERIDIAN_NATIVE_PROOF_RUNNER === 'github-hosted'
    && /^(pull_request|push)$/.test(process.env.GITHUB_EVENT_NAME ?? ''))
  stage = 'runner-os-account'
  const uid = process.getuid()
  check(uid > 0 && uid === process.geteuid() && command('/usr/bin/id', ['-un']).toString().trim() === 'runner')
  stage = 'runner-bun-account'
  const account = userInfo()
  check(account.username === 'runner' && account.uid === uid)
  stage = 'runner-home'
  check(account.homedir === '/Users/runner' && process.env.HOME === account.homedir)
  const home = realpathSync(account.homedir)
  const homeStat = lstatSync(home)
  check(homeStat.isDirectory() && homeStat.uid === uid)
  stage = 'runner-vm-sysctl'
  const vm = command('/usr/sbin/sysctl', ['-n', 'kern.hv_vmm_present']).toString().trim()
  stage = 'runner-vm-not-virtualized'
  check(vm === '1')
  stage = 'runner-temp-path'
  const temp = process.env.RUNNER_TEMP
  check(temp && isAbsolute(temp))
  const resolved = realpathSync(temp)
  stage = 'runner-temp-ownership'
  const stat = lstatSync(resolved)
  check(resolved.startsWith(`${home}/`) && stat.isDirectory() && stat.uid === uid)
  return { temp: resolved, account }
}

// Bun's TCP layer can replace the native EPERM with ECONNREFUSED.
const networkWitness = `
require 'socket'
def probe(kind, family, type, address)
  listener = Socket.new(family, type, 0)
  listener.bind(Socket.sockaddr_in(0, address))
  listener.listen(1) if type == Socket::SOCK_STREAM
  client = Socket.new(family, type, 0)
  begin
    client.connect(listener.getsockname)
    client.send('x', 0) if type == Socket::SOCK_DGRAM
  rescue Errno::EPERM, Errno::EACCES
    return
  rescue Errno::ECONNREFUSED
    abort "#{kind}-connection-refused"
  rescue SystemCallError
    abort "#{kind}-unexpected-errno"
  end
  abort "#{kind}-allowed"
rescue SystemCallError
  abort "#{kind}-setup"
ensure
  client.close if client
  listener.close if listener
end
probe('tcp4', Socket::AF_INET, Socket::SOCK_STREAM, '127.0.0.1')
probe('udp4', Socket::AF_INET, Socket::SOCK_DGRAM, '127.0.0.1')
probe('tcp6', Socket::AF_INET6, Socket::SOCK_STREAM, '::1')
probe('udp6', Socket::AF_INET6, Socket::SOCK_DGRAM, '::1')
puts 'denied'
`

function verifyNetworkSandbox() {
  const probe = spawnSync('/usr/bin/ruby', ['-'], {
    input: networkWitness, encoding: 'utf8', timeout: 5_000, killSignal: 'SIGKILL', maxBuffer: 1024,
  })
  if (probe.status === 0 && probe.stdout === 'denied\n' && probe.stderr === '') return
  const reason = probe.stderr?.trim()
  stage = probe.status === 1 && /^(tcp[46]|udp[46])-(setup|allowed|connection-refused|unexpected-errno)$/.test(reason ?? '')
    ? `sandbox-network-${reason}` : 'sandbox-network-witness-failed'
  check(false)
}

function provisionFixture(account) {
  stage = 'compile-metadata-witness'
  const witness = join(root, 'keychain-metadata')
  command('/usr/bin/xcrun', ['--sdk', 'macosx', 'clang', '-fobjc-arc', '-Wall', '-Wextra', '-Werror',
    '-Wno-deprecated-declarations', '-framework', 'Foundation', '-framework', 'Security', '-x', 'objective-c', '-', '-o', witness], metadataWitness)
  const libraryKeychains = join(account.homedir, 'Library', 'Keychains')
  stage = 'create-partitioned-fixture-keychain'
  const library = lstatSync(libraryKeychains)
  check(library.isDirectory() && library.uid === account.uid && realpathSync(libraryKeychains) === libraryKeychains)
  // Apple creates partitioned keychains only in a user's Library/Keychains.
  keychainDir = mkdtempSync(join(libraryKeychains, 'meridian-native-proof-'))
  const requestedPath = join(keychainDir, 'fixture.keychain')
  const path = `${requestedPath}-db`
  check(!existsSync(requestedPath) && !existsSync(path))
  const password = randomBytes(32).toString('hex')
  command(security, ['-i'], `create-keychain -p ${password} ${JSON.stringify(requestedPath)}\n`)
  const stat = lstatSync(path)
  check(stat.isFile() && stat.uid === account.uid && realpathSync(path) === path)
  keychain = path
  stage = 'unlock-fixture-keychain'
  command(security, ['-i'], `unlock-keychain -p ${password} ${JSON.stringify(path)}\n`)
  stage = 'verify-isolated-fixture-scope'
  command(security, ['list-keychains', '-d', 'user', '-s', path])
  command(security, ['default-keychain', '-d', 'user', '-s', path])
  command(witness, [path])
  return (item) => command(witness, [path, item.service, item.account])
}

const initial = { accessToken: 'fixture-access-no-real-auth', refreshToken: 'fixture-refresh-no-real-auth' }

async function createFixtureProfile() {
  const { startProfileAdd, completeProfileAdd } = await import('../src/proxy/profileAdd.ts')
  const started = startProfileAdd({ profiles: [], profileId: 'native-fixture' })
  check(started.ok)
  const state = new URL(started.authorizeUrl).searchParams.get('state')
  check(state)
  let tokenRequests = 0
  let profileRequests = 0
  const fetchFn = async (input, init) => {
    if (String(input) === 'https://platform.claude.com/v1/oauth/token') {
      tokenRequests++
      const body = JSON.parse(init.body)
      check(init.method === 'POST' && body.state === state && body.grant_type === 'authorization_code' && body.code_verifier)
      return Response.json({ access_token: initial.accessToken, refresh_token: initial.refreshToken, expires_in: 3600 })
    }
    check(String(input) === 'https://api.anthropic.com/api/oauth/profile' && (init.method ?? 'GET') === 'GET')
    profileRequests++
    return Response.json({ account: { subscription_type: 'max' }, organization: { rate_limit_tier: 'default_claude_max_20x' } })
  }
  const added = await completeProfileAdd({ addId: started.addId, input: `fixture-code#${state}`, fetchFn })
  check(added.ok)
  const profiles = JSON.parse(readFileSync(join(root, 'profiles.json'), 'utf8'))
  check(profiles.length === 1 && profiles[0].id === 'native-fixture'
    && profiles[0].claudeConfigDir === added.claudeConfigDir && tokenRequests === 1 && profileRequests === 1)
  return added.claudeConfigDir
}

async function verifyNativeUpdate({ item, store, saved, snapshot }) {
  const { readMacosCredential, writeMacosCredential } = await import('../src/proxy/macosCredentialCommand.ts')
  const { inspectMacosCredential } = await import('../src/proxy/macosCredentialInspection.ts')
  const options = { inspect: inspectMacosCredential }
  const sentinel = { service: `Meridian-native-proof-${randomUUID()}`, account: item.account }
  const sentinelBytes = Buffer.from('unrelated-synthetic-fixture')
  stage = 'duplicate-create-control'
  let createdInRace = false
  const rejected = await writeMacosCredential(sentinel, Buffer.from('rejected-synthetic-fixture'), {
    timeoutMs: 15_000,
    async inspect(target, signal) {
      const before = await inspectMacosCredential(target, signal)
      check(before === 'absent' && (await writeMacosCredential(target, sentinelBytes, options)).ok)
      createdInRace = true
      return before
    },
  })
  check(createdInRace && !rejected.ok && rejected.kind === 'already-exists' && Reflect.ownKeys(rejected).length === 2)
  const sentinelBefore = await readMacosCredential(sentinel, options)
  check(sentinelBefore.ok && sentinelBefore.value.equals(sentinelBytes))
  const sentinelMetadata = snapshot(sentinel)
  verified.push(stage)

  stage = 'update-fixture'
  check(await inspectMacosCredential(item) === 'apple-tool')
  const original = await readMacosCredential(item, options)
  check(original.ok && isDeepStrictEqual(JSON.parse(original.value.toString()), saved))
  const before = snapshot(item)
  const updated = { ...saved, claudeAiOauth: { ...saved.claudeAiOauth, accessToken: 'rotated-"fixture"-\\-access',
    refreshToken: 'rotated-fixture-refresh', expiresAt: saved.claudeAiOauth.expiresAt + 1000 } }
  check(await store.write(updated))
  const readback = await readMacosCredential(item, options)
  check(readback.ok && !readback.value.equals(original.value) && readback.value.equals(Buffer.from(JSON.stringify(updated))))
  check(await inspectMacosCredential(item) === 'apple-tool' && before.equals(snapshot(item)))
  verified.push(stage)

  stage = 'sentinel-unchanged'
  const sentinelAfter = await readMacosCredential(sentinel, options)
  check(sentinelAfter.ok && sentinelAfter.value.equals(sentinelBytes) && sentinelMetadata.equals(snapshot(sentinel)))
  verified.push(stage)
}

try {
  if (proofMode) reportStage('STARTED')
  const fixture = process.platform === 'darwin' || proofMode ? requireDisposableRunner() : null
  if (fixture) {
    verified.push('disposable-runner')
    stage = 'sandbox-network-denied'
    verifyNetworkSandbox()
    verified.push(stage)
    stage = 'built-inspector'
    accessSync(new URL('../dist/native/meridian-macos-credential-inspection', import.meta.url), constants.X_OK)
    verified.push(stage)
    stage = 'fixture-admitted'
    reportStage('STARTED')
  } else {
    check(process.argv.length === 2)
  }
  stage = 'fixture-scratch'
  root = realpathSync(mkdtempSync(join(fixture?.temp ?? tmpdir(), 'meridian-native-profile-store-')))
  for (const key of Object.keys(process.env)) if (/^(MERIDIAN_|CLAUDE_|ANTHROPIC_|OPENAI_)/.test(key)) delete process.env[key]
  process.env.MERIDIAN_CONFIG_DIR = root
  globalThis.fetch = async () => { throw new Error('Unexpected outbound fetch in synthetic OAuth proof') }
  const snapshot = fixture ? provisionFixture(fixture.account) : null
  if (snapshot) verified.push(stage)

  stage = 'synthetic-profile-create'
  const claudeConfigDir = await createFixtureProfile()
  const { createPlatformCredentialStore, configDirToKeychainService } = await import('../src/proxy/tokenRefresh.ts')
  const store = createPlatformCredentialStore({ claudeConfigDir })
  const saved = await (store.readAuthoritative ? store.readAuthoritative() : store.read())
  check(saved?.claudeAiOauth?.accessToken === initial.accessToken && saved.claudeAiOauth.refreshToken === initial.refreshToken)
  verified.push(stage)
  if (fixture && snapshot) {
    const service = configDirToKeychainService(claudeConfigDir)
    check(/^Claude Code-credentials-[a-f0-9]{8}$/.test(service) && !existsSync(join(claudeConfigDir, '.credentials.json')))
    await verifyNativeUpdate({ item: { service, account: fixture.account.username }, store, saved, snapshot })
  }
  result = 'PASS'
} catch {
  process.exitCode = 1
} finally {
  try {
    if (keychain) command(security, ['delete-keychain', keychain])
    if (keychainDir) rmSync(keychainDir, { recursive: true, force: true })
    if (root) rmSync(root, { recursive: true, force: true })
  } catch {
    stage = result === 'PASS' ? 'fixture-cleanup' : stage
    result = 'FAIL'
    process.exitCode = 1
  }
  try {
    reportStage(result)
  } catch {
    process.exitCode = 1
  }
}
