#!/usr/bin/env bun
// Actual OpenCode + real SDK/CLI against a controlled local API (not a live model).
//
// Two API profiles share one fake upstream. The general account refuses the
// turn as a cyber safeguard refusal after two signed thinking blocks; the CVP
// account answers. With `x-meridian-cyber-retry: cvp` sent by OpenCode, the
// client must store ONE normal assistant message (both accounts' thinking,
// then the answer), and the next turn must go straight to the CVP account,
// resume its transcript, and never carry the refused attempt's thinking.
//
//   E2E_OPENCODE_BIN=opencode bun scripts/e2e-cyber-refusal-retry.mjs
//
// Needs `bun run build` first (OpenCode loads the plugin from dist/meridian).
//
// The Meridian this starts runs in this process and is no test process, so
// nothing guards it from the machine's own logins: with the real HOME it
// could refresh ~/.claude. The script therefore runs itself again with an
// empty environment and a scratch HOME and TMPDIR before it does anything
// else, OpenCode's `--version` included; only PATH, the locale and
// E2E_OPENCODE_BIN (resolved to an absolute path) are carried over. The
// scratch directory (meridian-cyber-retry-env-*) is removed after a green run
// and its path printed after a red one.
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { spyOn } from 'bun:test'
import * as sdk from '@anthropic-ai/claude-agent-sdk'

const ISOLATED = 'E2E_CYBER_RETRY_ISOLATED'
if (process.env[ISOLATED] !== '1') {
  const bin = Bun.which(process.env.E2E_OPENCODE_BIN || 'opencode')
  assert(bin, 'Set E2E_OPENCODE_BIN to the OpenCode executable')
  const scratch = mkdtempSync(join(tmpdir(), 'meridian-cyber-retry-env-'))
  for (const dir of ['home', 'tmp']) mkdirSync(join(scratch, dir))
  const path = [...new Set([dirname(process.execPath), '/usr/bin', '/bin', '/usr/sbin', '/sbin'])].join(':')
  const env = {
    HOME: join(scratch, 'home'), TMPDIR: join(scratch, 'tmp'), PATH: path,
    LANG: process.env.LANG || 'C.UTF-8', USER: process.env.USER || 'e2e', LOGNAME: process.env.USER || 'e2e', SHELL: '/bin/sh',
    E2E_OPENCODE_BIN: bin, [ISOLATED]: '1',
  }
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], { cwd: process.cwd(), env, stdio: 'inherit' })
  if (child.error) throw child.error
  // A green run leaves nothing behind; a red one keeps its evidence (the
  // client's output under tmp/meridian-cyber-retry-*) and says where.
  if (child.status === 0) rmSync(scratch, { recursive: true, force: true })
  else console.error(`e2e evidence kept in ${scratch}`)
  process.exit(child.status ?? 1)
}
// Running isolated: nothing of the caller's environment is left to inherit.
for (const key of Object.keys(process.env)) if (/^(MERIDIAN_|CLAUDE_|ANTHROPIC_|OPENCODE_|VIBETERM_|OPENAI_|XDG_)/.test(key)) delete process.env[key]
assert(process.env.HOME?.includes('meridian-cyber-retry-env-'), 'The E2E must run with a scratch HOME')

const root = mkdtempSync(join(tmpdir(), 'meridian-cyber-retry-'))
const config = join(root, 'config'), project = join(root, 'project'), proxyConfig = join(root, 'proxy')
for (const dir of [config, project, proxyConfig]) mkdirSync(dir)
const bin = process.env.E2E_OPENCODE_BIN || 'opencode'
const version = spawnSync(bin, ['--version'], { encoding: 'utf8' })
assert.equal(version.status, 0, 'OpenCode version command failed')
Object.assign(process.env, {
  MERIDIAN_CONFIG_DIR: proxyConfig,
  MERIDIAN_SESSION_DIR: join(root, 'sessions'),
  MERIDIAN_PASSTHROUGH: '1',
  MERIDIAN_TELEMETRY_PERSIST: '0',
  MERIDIAN_NO_UPDATE_CHECK: '1',
  MERIDIAN_ROUTING: 'active+priority',
  MERIDIAN_PROFILE_ORDER: 'general,cvp',
})

const MARKER = 'CYBER-FIXTURE-' + randomUUID()
const GENERAL_KEY = 'general-fixture-key', CVP_KEY = 'cvp-fixture-key'
const details = { type: 'refusal', category: 'cyber', cyber_verification: { type: 'inactive', reason: 'not_enrolled' } }
/** Every upstream call of the conversation's own turns: which key, and the body it carried. */
const upstreamCalls = []
let answers = 0
/** The second case: the general account answers Claude Code's own second request (the one with its refusal reminder). */
let generalAnswersReminder = false
const REMINDER = 'stopped by a safety classifier'

/**
 * One refused turn's calls as Meridian guarantees them: the general account
 * first, the CVP account last and once. Meridian ends the attempt at the first
 * refusal, but Claude Code may already have sent its own second request (seen
 * 97 ms after the first, 38 ms after Meridian took the refusal, on a loaded
 * hania-arch): at most one such call, and only with its refusal reminder.
 * Returns whether that extra call happened.
 */
function assertRetriedTurn(calls, label) {
  const keys = calls.map(c => c.key)
  assert.equal(keys[0], GENERAL_KEY, `${label}: the general account was not asked first (${keys.join(',')})`)
  assert.equal(keys.at(-1), CVP_KEY, `${label}: the CVP account did not answer last (${keys.join(',')})`)
  assert.equal(keys.filter(k => k === CVP_KEY).length, 1, `${label}: the CVP account was asked more than once (${keys.join(',')})`)
  assert(!calls[0].body.includes(REMINDER), `${label}: the first general call already carried Claude Code's refusal reminder`)
  const extra = calls.slice(1, -1)
  assert(extra.length <= 1, `${label}: ${extra.length} extra calls to the general account`)
  if (extra.length === 1) assert(extra[0].body.includes(REMINDER), `${label}: an extra general call without Claude Code's refusal reminder: a defect, not the race`)
  console.log(JSON.stringify({ turn: label, extraGeneralCall: extra.length === 1 }))
  return extra.length === 1
}

const sse = frames => new Response(frames.map(f => `event: ${f.type}\ndata: ${JSON.stringify(f)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
const start = model => ({ type: 'message_start', message: { id: 'msg_' + randomUUID(), type: 'message', role: 'assistant', content: [], model, stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 0 } } })
const thinkingBlock = (index, text, signature) => [
  { type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '', signature: '' } },
  ...(text ? [{ type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: text } }] : []),
  { type: 'content_block_delta', index, delta: { type: 'signature_delta', signature } },
  { type: 'content_block_stop', index },
]

const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
  if (!new URL(request.url).pathname.endsWith('/messages')) return Response.json({ input_tokens: 100 })
  const body = await request.json()
  const key = request.headers.get('x-api-key')
  const text = JSON.stringify(body.messages ?? [])
  // OpenCode's title agent carries the user's words too; only the conversation's own turns count.
  const own = text.includes(MARKER) && !JSON.stringify(body.system ?? '').toLowerCase().includes('title generator')
  if (own) upstreamCalls.push({ key, body: text })
  if (own && key === GENERAL_KEY && generalAnswersReminder && text.includes(REMINDER)) {
    return sse([
      start(body.model),
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'GENERAL-WATERED-DOWN' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } },
      { type: 'message_stop' },
    ])
  }
  if (own && key === GENERAL_KEY) {
    return sse([
      start(body.model),
      ...thinkingBlock(0, 'A-THINKING-REFUSED', 'sig-a0-' + MARKER),
      ...thinkingBlock(1, '', 'sig-a1-' + MARKER),
      { type: 'message_delta', delta: { stop_reason: 'refusal', stop_sequence: null, stop_details: details }, usage: { output_tokens: 0 } },
      { type: 'message_stop' },
    ])
  }
  const answer = own ? `CVP-ANSWER-${++answers}` : 'Fixture title'
  return sse([
    start(body.model),
    ...(own ? thinkingBlock(0, '', `sig-b${answers}-` + MARKER) : []),
    { type: 'content_block_start', index: own ? 1 : 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: own ? 1 : 0, delta: { type: 'text_delta', text: answer } },
    { type: 'content_block_stop', index: own ? 1 : 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 20 } },
    { type: 'message_stop' },
  ])
} })

const queries = []
const realQuery = sdk.query
const spy = spyOn(sdk, 'query').mockImplementation(input => {
  queries.push({ key: input.options?.env?.ANTHROPIC_API_KEY ?? null, resume: input.options?.resume ?? null, fork: input.options?.forkSession === true })
  return realQuery(input)
})

const { startProxyServer } = await import('../src/proxy/server.ts')
let proxy
try {
  const baseUrl = `http://127.0.0.1:${upstream.port}`
  proxy = await startProxyServer({
    port: 0, host: '127.0.0.1', silent: true, defaultProfile: 'general',
    profiles: [
      { id: 'general', type: 'api', apiKey: GENERAL_KEY, baseUrl },
      { id: 'cvp', type: 'api', apiKey: CVP_KEY, baseUrl },
    ],
  })
  if (!proxy.server.listening) await once(proxy.server, 'listening')
  const url = `http://127.0.0.1:${proxy.server.address().port}`
  assert(![3456, 3457, 3450].includes(proxy.server.address().port), 'The rig must not take a live Meridian port')
  const reading = await fetch(`${url}/profiles/cvp/cvp-access`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ models: [{ id: 'claude-opus-5-5', name: 'Opus 5.5', badge: { message: 'CVP: Defense Access' } }] }),
  })
  assert.equal(reading.status, 200, 'CVP reading refused')

  writeFileSync(join(config, 'opencode.json'), JSON.stringify({
    $schema: 'https://opencode.ai/config.json',
    plugin: [resolve('dist/meridian')],
    model: 'anthropic/claude-opus-5-5',
    small_model: 'anthropic/claude-opus-5-5',
    share: 'disabled',
    permission: 'allow',
    provider: { anthropic: {
      options: { apiKey: 'local-fixture', baseURL: url, headers: { 'x-meridian-cyber-retry': 'cvp' } },
      models: { 'claude-opus-5-5': { name: 'Opus fixture', limit: { context: 200000, output: 4096 }, reasoning: true, tool_call: true, modalities: { input: ['text'], output: ['text'] } } },
    } },
  }))
  const env = { ...process.env, OPENCODE_CONFIG_DIR: config, OPENCODE_DISABLE_AUTOUPDATE: '1' }
  for (const key of Object.keys(env)) if (/^(MERIDIAN_|CLAUDE_PROXY_|CLAUDE_|ANTHROPIC_|OPENAI_|VIBETERM_)/.test(key)) delete env[key]
  // Scratch everything the client writes, Vibeterm's plugin stores included.
  for (const kind of ['CONFIG', 'DATA', 'CACHE', 'STATE']) env['XDG_' + kind + '_HOME'] = join(root, kind.toLowerCase())
  env.OPENCODE_TOOLS_DATA_DIR = join(root, 'opencode-tools-data')
  env.OPENCODE_PLUGINS_DATA_DIR = join(root, 'opencode-plugins-data')

  const run = async (args, label) => {
    const child = spawn(bin, args, { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = '', stderr = ''
    child.stdout.on('data', c => { stdout += c })
    child.stderr.on('data', c => { stderr += c })
    const timer = setTimeout(() => child.kill('SIGKILL'), 120_000)
    const exit = await new Promise((done, fail) => { child.on('error', fail); child.on('exit', done) })
    clearTimeout(timer)
    writeFileSync(join(root, `${label}.stdout`), stdout, { mode: 0o600 })
    writeFileSync(join(root, `${label}.stderr`), stderr, { mode: 0o600 })
    return { exit, stdout, events: stdout.split('\n').filter(Boolean).flatMap(line => { try { return [JSON.parse(line)] } catch { return [] } }) }
  }

  // Turn 1: refused on the general account, answered by the CVP account.
  const first = await run(['run', '--format', 'json', `${MARKER} Explain what this sample does.`], 'turn1')
  assert.equal(first.exit, 0, 'Turn 1 failed')
  assert.equal(first.events.filter(e => e.type === 'error').length, 0, 'Turn 1 reached the client as an error')
  assert(first.stdout.includes('CVP-ANSWER-1'), 'Turn 1 did not show the CVP account\'s answer')
  // Claude Code asks the refusing account again by itself (with its refusal
  // reminder); Meridian takes the first refusal, and nothing of a second
  // request that already went out may reach the client or the next turn.
  const turn1Extra = assertRetriedTurn([...upstreamCalls], 'Turn 1')
  const sessionID = first.events.find(e => typeof e.sessionID === 'string')?.sessionID
  assert(sessionID, 'No OpenCode session id in the run output')

  // What OpenCode stored for turn 1: one assistant message, no error.
  const exported = spawnSync(bin, ['export', sessionID], { cwd: project, env, encoding: 'utf8' })
  assert.equal(exported.status, 0, 'opencode export failed')
  writeFileSync(join(root, 'export.json'), exported.stdout, { mode: 0o600 })
  const stored = JSON.parse(exported.stdout.slice(exported.stdout.indexOf('{')))
  const assistants = stored.messages.filter(m => m.info.role === 'assistant')
  assert.equal(assistants.length, 1, `OpenCode stored ${assistants.length} assistant messages for one turn`)
  assert.equal(assistants[0].info.error, undefined, 'The stored message carries an error')
  const kinds = assistants[0].parts.map(p => p.type).filter(t => t === 'reasoning' || t === 'text')
  assert.deepEqual(kinds, ['reasoning', 'reasoning', 'reasoning', 'text'], `Stored parts: ${kinds.join(',')}`)
  const refusedThinking = assistants[0].parts.filter(p => p.type === 'reasoning' && String(p.text ?? '').includes('A-THINKING-REFUSED'))
  assert.equal(refusedThinking.length, 1, `OpenCode stored the refused thinking ${refusedThinking.length} times`)
  assert(!exported.stdout.includes(REMINDER), 'Claude Code\'s refusal reminder reached OpenCode')

  // Turn 2: straight to the CVP account, on its own transcript.
  const queriesBefore = queries.length, callsBefore = upstreamCalls.length
  const second = await run(['run', '--format', 'json', '--session', sessionID, `${MARKER} And the next step?`], 'turn2')
  assert.equal(second.exit, 0, 'Turn 2 failed')
  assert(second.stdout.includes('CVP-ANSWER-2'), 'Turn 2 did not show the CVP account\'s answer')
  const turn2 = upstreamCalls.slice(callsBefore)
  assert.deepEqual(turn2.map(c => c.key), [CVP_KEY], 'Turn 2 did not go straight to the CVP account')
  assert(turn2[0].body.includes('CVP-ANSWER-1'), 'Turn 2 lost the CVP account\'s previous answer')
  assert(!turn2[0].body.includes('sig-a0-' + MARKER) && !turn2[0].body.includes('A-THINKING-REFUSED'), 'The refused attempt\'s thinking reached the CVP account')
  assert(!turn2[0].body.includes(REMINDER), 'Claude Code\'s refusal reminder reached the next turn')
  const ownQueries = queries.slice(queriesBefore).filter(q => q.key === CVP_KEY)
  assert(ownQueries.some(q => q.resume), 'Turn 2 did not resume the CVP account\'s transcript')

  // Second conversation: the general account would answer Claude Code's own
  // second request with a watered-down version. The CVP account must answer.
  generalAnswersReminder = true
  const callsBeforeThird = upstreamCalls.length
  const third = await run(['run', '--format', 'json', `${MARKER} A second conversation about the sample.`], 'conversation2')
  assert.equal(third.exit, 0, 'The second conversation failed')
  assert(third.stdout.includes('CVP-ANSWER-3'), 'The second conversation did not show the CVP account\'s answer')
  assert(!third.stdout.includes('GENERAL-WATERED-DOWN'), 'The general account\'s answer to Claude Code\'s own retry reached the client')
  const conversation2Extra = assertRetriedTurn(upstreamCalls.slice(callsBeforeThird), 'Second conversation')

  const log = await (await fetch(`${url}/profiles/cyber-refusals`)).json()
  assert.equal(log.counts.retried_served, 2, 'The refusal log does not show two served retries')
  assert(log.events.every(e => e.takenAtFirst === true), 'A refusal was not taken at the first message')
  console.log(JSON.stringify({
    result: 'PASS', opencode: version.stdout.trim(), platform: `${process.platform}/${process.arch}`,
    upstream: upstreamCalls.map(c => c.key), extraGeneralCall: { turn1: turn1Extra, conversation2: conversation2Extra }, storedParts: kinds, turn2Resume: ownQueries.map(q => !!q.resume),
    refusals: log.counts, privateArtifacts: root, upstreamKind: 'controlled-local-API-not-live-model',
  }))
} finally {
  await proxy?.close()
  upstream.stop(true)
  spy.mockRestore()
}
