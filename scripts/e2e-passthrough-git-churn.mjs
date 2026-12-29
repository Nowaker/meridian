// macOS: env -i PATH=/opt/homebrew/bin:/usr/bin:/bin bun scripts/e2e-passthrough-git-churn.mjs /absolute/path/to/claude [meridian-checkout]
// Without a checkout: direct CLI, restoring the same transcript for each legacy resume.
// With a checkout: real Meridian/SDK, independent control and treatment conversations.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const cli = realpathSync(process.argv[2])
const root = realpathSync(mkdtempSync('/tmp/meridian-git-churn-wire.'))
const cwd = join(root, 'fixture')
const home = join(root, 'home')
const config = join(root, 'config')
for (const dir of [cwd, home, config]) mkdirSync(dir)
const env = { PATH: '/usr/bin:/bin', HOME: home, CLAUDE_CONFIG_DIR: config, GIT_CONFIG_NOSYSTEM: '1',
  MERIDIAN_CONFIG_DIR: join(root, 'meridian-config'), MERIDIAN_SESSION_DIR: join(root, 'meridian-sessions'),
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_DISABLE_ATTACHMENTS: '1', DISABLE_AUTOUPDATER: '1',
  ENABLE_CLAUDEAI_MCP_SERVERS: 'false', ENABLE_TOOL_SEARCH: 'false', ANTHROPIC_API_KEY: 'synthetic-loopback-key' }
const git = (...args) => assert.equal(spawnSync('/usr/bin/git', args, { cwd, env, encoding: 'utf8' }).status, 0)
git('init', '-b', 'meridian-git-churn-branch')
git('-c', 'user.email=fixture@invalid', '-c', 'user.name=Fixture', 'commit', '--allow-empty', '-m', 'MERIDIAN_GIT_CHURN_COMMIT')
writeFileSync(join(cwd, 'MERIDIAN_GIT_CHURN_UNTRACKED'), '')

const marker = 'MERIDIAN_GIT_CHURN_ASSISTANT'
const events = [
  { type: 'message_start', message: { id: 'msg_git_churn_fixture', type: 'message', role: 'assistant', content: [], model: 'claude-sonnet-4-6', stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 0 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: marker } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } },
  { type: 'message_stop' },
]
const bodies = []
const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
  if (new URL(request.url).pathname !== '/v1/messages') return Response.json({ input_tokens: 100 })
  const raw = await request.text()
  bodies.push(raw)
  return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
} })
const sandbox = `(version 1)(allow default)(deny network*)(allow network-outbound (remote ip "localhost:${upstream.port}"))(deny mach-lookup (global-name "com.apple.securityd"))`
const id = randomUUID()
const settings = { autoMemoryEnabled: false, autoDreamEnabled: false }
async function run(label, resume, mode) {
  const trace = join(root, `${label}.git.jsonl`)
  writeFileSync(trace, '')
  bodies.length = 0
  const prompt = resume ? 'MERIDIAN_GIT_CHURN_RESUME' : 'MERIDIAN_GIT_CHURN_START'
  const child = Bun.spawn(['/usr/bin/sandbox-exec', '-p', sandbox, cli, '--print', '--output-format', 'json',
    '--model', 'claude-sonnet-4-6', '--tools', '', '--strict-mcp-config', '--setting-sources', '',
    '--settings', JSON.stringify(mode === 'setting' ? { ...settings, includeGitInstructions: false } : settings),
    '--append-system-prompt', 'MERIDIAN_GIT_CHURN_SYSTEM', resume ? '--resume' : '--session-id', id, prompt], {
    cwd, env: { ...env, ANTHROPIC_BASE_URL: `http://127.0.0.1:${upstream.port}`, GIT_TRACE2_EVENT: trace,
      ...(mode === 'env' ? { CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: '1' } : {}) },
    stdout: 'pipe', stderr: 'pipe', signal: AbortSignal.timeout(30_000),
  })
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  assert.equal(code, 0, `${label}: ${stdout}\n${stderr}`)
  assert(stdout.includes(marker), `${label}: ${stdout}`)
  const matches = bodies.filter(raw => raw.includes(prompt))
  assert.equal(matches.length, 1, label)
  const [raw] = matches
  const body = JSON.parse(raw)
  if (resume) assert(body.messages.some(message => message.role === 'assistant' && JSON.stringify(message.content).includes(marker)), label)
  writeFileSync(join(root, `${label}.wire.json`), raw)
  const gitProcesses = readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(event => event.event === 'start').map(event => event.argv)
  const commands = gitProcesses.map(args => {
    let index = 1
    while (args[index] === '-c' || args[index] === '--no-optional-locks') index += args[index] === '-c' ? 2 : 1
    return args.slice(index)
  })
  console.log(JSON.stringify({ label, gitCount: commands.length, commands, gitPrompt: raw.includes('MERIDIAN_GIT_CHURN_COMMIT'), systemBytes: Buffer.byteLength(JSON.stringify(body.system)) }))
  return { body, raw }
}

function snapshot(from, to) {
  for (const dir of ['home', 'config']) {
    const dest = join(to, dir)
    rmSync(dest, { recursive: true, force: true })
    cpSync(join(from, dir), dest, { recursive: true })
  }
}

async function proxyRun(source) {
  const managed = process.argv.includes('--managed')
  const wrapper = managed ? resolve(source, 'node_modules/@anthropic-ai/claude-code-darwin-arm64/claude') : join(root, 'claude-fixture')
  const trace = join(root, 'proxy-active.git.jsonl')
  const flag = join(root, 'proxy-use-switch')
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`
  // In managed mode the scratch platform package must have no executable yet.
  // Controls explicitly opt out; treatments exercise Meridian's own default.
  const toggle = managed ? `if ! test -f ${quote(flag)}; then export CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS=0; fi`
    : `if test -f ${quote(flag)}; then export CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS=1; fi`
  writeFileSync(wrapper, `#!/bin/sh\nexport GIT_TRACE2_EVENT=${quote(trace)}\n${toggle}\nexec /usr/bin/sandbox-exec -p ${quote(sandbox)} ${quote(cli)} "$@"\n`, { mode: 0o700, flag: 'wx' })
  const serverPath = resolve(source, 'src/proxy/server.ts')
  Object.assign(process.env, env, { PATH: process.env.PATH, ...(!managed ? { MERIDIAN_CLAUDE_PATH: wrapper } : {}),
    MERIDIAN_WORKDIR: cwd, MERIDIAN_PASSTHROUGH: '1', MERIDIAN_TELEMETRY_PERSIST: '0' })
  const { startProxyServer } = await import(serverPath)
  const proxy = await startProxyServer({ port: 0, host: '127.0.0.1', silent: true,
    profiles: [{ id: 'fixture', type: 'api', apiKey: env.ANTHROPIC_API_KEY, baseUrl: `http://127.0.0.1:${upstream.port}` }] })
  async function request(label, session, messages, suppress) {
    if (suppress) writeFileSync(flag, '')
    else rmSync(flag, { force: true })
    bodies.length = 0
    writeFileSync(trace, '')
    const response = await fetch(`http://127.0.0.1:${proxy.server.address().port}/v1/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-opencode-session': session },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', stream: false, max_tokens: 256, messages }), signal: AbortSignal.timeout(30_000),
    })
    const text = await response.text()
    assert.equal(response.status, 200, text)
    assert(text.includes(marker), text)
    const prompt = messages.at(-1).content
    const matches = bodies.filter(raw => raw.includes(prompt))
    assert.equal(matches.length, 1, label)
    const [raw] = matches
    const body = JSON.parse(raw)
    const gitLog = readFileSync(trace, 'utf8')
    writeFileSync(join(root, `${label}.git.jsonl`), gitLog)
    writeFileSync(join(root, `${label}.wire.json`), raw)
    const gitCount = gitLog.split('\n').filter(Boolean).filter(line => JSON.parse(line).event === 'start').length
    const gitPrompt = raw.includes('MERIDIAN_GIT_CHURN_COMMIT')
    const assistantHistory = body.messages.some(message => message.role === 'assistant' && JSON.stringify(message.content).includes(marker))
    console.log(JSON.stringify({ label, gitCount, gitPrompt, assistantHistory }))
    return { raw, body, gitCount, gitPrompt, assistantHistory }
  }
  try {
    const first = { role: 'user', content: 'MERIDIAN_GIT_CHURN_START' }
    const next = [first, { role: 'assistant', content: marker }, { role: 'user', content: 'MERIDIAN_GIT_CHURN_RESUME' }]
    const runs = []
    for (const [label, suppressStart, suppressResume] of [['baseline', false, false], ['control', false, false], ['legacy', false, true], ['new', true, true]]) {
      const start = await request(`proxy-${label}-start`, `git-churn-${label}`, [first], suppressStart)
      if (managed) {
        assert.equal(start.gitPrompt, !suppressStart, label)
        assert.equal(start.gitCount === 0, suppressStart, label)
      }
      runs.push(await request(`proxy-${label}-resume`, `git-churn-${label}`, next, suppressResume))
    }
    const [baseline, control, legacy, fresh] = runs
    const changedKeys = (before, after) => [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(key => JSON.stringify(before[key]) !== JSON.stringify(after[key]))
    // Independent sessions get different IDs. Older CLI billing headers also
    // contain a varying cch field. Keep the raw bodies alongside this comparison.
    const comparable = raw => raw.replace(/(\\"session_id\\":\\")[^"\\]+/g, '$1<session>')
      .replace(/(x-anthropic-billing-header:[^"\n]*?\bcch=)[a-f0-9]+/g, '$1<cch>')
    console.log(JSON.stringify({ controlResumeRawSame: baseline.raw === control.raw, legacyResumeRawSame: baseline.raw === legacy.raw,
      controlResumeChangedKeys: changedKeys(baseline.body, control.body), legacyResumeChangedKeys: changedKeys(baseline.body, legacy.body),
      controlResumeSameWithoutSessionIdAndCch: comparable(baseline.raw) === comparable(control.raw),
      legacyResumeSameWithoutSessionIdAndCch: comparable(baseline.raw) === comparable(legacy.raw) }))
    if (managed) {
      const sessionOnly = raw => raw.replace(/(\\"session_id\\":\\")[^"\\]+/g, '$1<session>')
      assert.notEqual(baseline.raw, control.raw, 'independent control resumes must have different session IDs')
      assert.equal(sessionOnly(baseline.raw), sessionOnly(control.raw))
      assert.equal(sessionOnly(baseline.raw), sessionOnly(legacy.raw))
      assert(legacy.gitPrompt && legacy.assistantHistory)
      assert(!fresh.gitPrompt && fresh.assistantHistory)
    }
  } finally {
    await proxy.close()
    if (managed) rmSync(wrapper)
  }
}

try {
  console.log(root)
  if (process.argv[3]) await proxyRun(process.argv[3])
  else {
  const empty = join(root, 'empty')
  snapshot(root, empty)
  const { body: fresh } = await run('baseline-start', false)
  const seed = join(root, 'seed')
  snapshot(root, seed)
  const { body: resumed, raw: baselineRaw } = await run('baseline-resume', true)
  snapshot(seed, root)
  const control = await run('control-resume', true)
  console.log(JSON.stringify({ controlResumeRawSame: baselineRaw === control.raw }))
  for (const mode of ['env', 'setting']) {
    snapshot(seed, root)
    const { body: existing, raw } = await run(`${mode}-legacy-resume`, true, mode)
    snapshot(empty, root)
    const { body: start } = await run(`${mode}-start`, false, mode)
    const { body: next } = await run(`${mode}-new-resume`, true, mode)
    const bytes = value => JSON.stringify(value)
    console.log(JSON.stringify({ mode,
      changedFreshKeys: Object.keys(fresh).filter(key => bytes(start[key]) !== bytes(fresh[key])),
      changedLegacyResumeKeys: Object.keys(resumed).filter(key => bytes(existing[key]) !== bytes(resumed[key])),
      legacyResumeRawSame: baselineRaw === raw,
      legacyResumeSystemSame: bytes(existing.system) === bytes(resumed.system),
      newSessionSystemSameOnResume: bytes(start.system) === bytes(next.system),
    }))
  }
  }
} finally {
  await upstream.stop(true)
}
