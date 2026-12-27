#!/usr/bin/env bun
// Real SDK and bundled Claude Code against a controlled local API (not a live model).
//
// An account without usage credits refuses every fast mode request with a 429
// that carries the full unified rate-limit headers, and Claude Code repeats it
// at standard speed. That refusal says nothing about the plan: it must leave no
// rejected window, no spent mark and no failover behind, or one -fast turn
// would take a healthy account out of the pool.
//
//   bun scripts/e2e-fast-mode-refused.mjs
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { spyOn } from 'bun:test'
import * as sdk from '@anthropic-ai/claude-agent-sdk'

const root = mkdtempSync(join(tmpdir(), 'meridian-fast-refused-'))
for (const dir of ['first', 'second']) mkdirSync(join(root, dir))
for (const key of Object.keys(process.env)) if (/^(MERIDIAN_|CLAUDE_|ANTHROPIC_)/.test(key)) delete process.env[key]

const calls = []
let refusal = {}
const inOneHour = () => String(Math.floor(Date.now() / 1000) + 3600)
const window = (status, utilization) => ({
  'anthropic-ratelimit-unified-5h-status': status, 'anthropic-ratelimit-unified-5h-utilization': utilization, 'anthropic-ratelimit-unified-5h-reset': inOneHour(),
})
const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
  if (!new URL(request.url).pathname.endsWith('/messages')) return Response.json({}, { status: 404 })
  const { model, speed } = await request.json()
  calls.push({ account: request.headers.get('authorization')?.replace('Bearer ', '') ?? null, speed: speed ?? null })
  if (speed === 'fast') {
    const { claim, reason, real } = refusal
    if (real) return Response.json({ type: 'error', error: real.error }, { status: real.status, headers: { 'x-should-retry': 'false', ...real.headers } })
    return Response.json({ type: 'error', error: { type: 'rate_limit_error', message: 'Fast mode requires usage credits' } }, { status: 429, headers: {
      'anthropic-ratelimit-unified-status': 'rejected', 'anthropic-ratelimit-unified-representative-claim': claim, 'anthropic-ratelimit-unified-reset': inOneHour(),
      'anthropic-ratelimit-unified-overage-status': 'rejected', ...(reason ? { 'anthropic-ratelimit-unified-overage-disabled-reason': reason } : {}),
      ...(claim === 'five_hour' ? window('rejected', '1') : window('allowed', '0.2')), 'retry-after': '3600',
    } })
  }
  return new Response([
    { type: 'message_start', message: { id: 'msg_' + randomUUID(), type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1, speed: 'standard' } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } },
    { type: 'message_stop' },
  ].map(f => `event: ${f.type}\ndata: ${JSON.stringify(f)}\n\n`).join(''), { headers: {
    'content-type': 'text/event-stream', 'anthropic-ratelimit-unified-status': 'allowed', 'anthropic-ratelimit-unified-representative-claim': 'five_hour',
    'anthropic-ratelimit-unified-reset': inOneHour(), ...window('allowed', '0.2'),
  } })
} })

Object.assign(process.env, {
  MERIDIAN_CONFIG_DIR: join(root, 'config'), MERIDIAN_SESSION_DIR: join(root, 'sessions'), MERIDIAN_PASSTHROUGH: '1',
  MERIDIAN_NO_UPDATE_CHECK: '1', MERIDIAN_TELEMETRY_PERSIST: '0', MERIDIAN_ROUTING: 'active+priority', MERIDIAN_PROFILE_ORDER: 'first,second',
})
// Meridian drops an inherited base URL, so the child gets it here; the dead proxy keeps a made-up token off the network.
const realQuery = sdk.query
spyOn(sdk, 'query').mockImplementation(input => realQuery({ ...input, options: { ...input.options, env: {
  ...input.options.env, ANTHROPIC_BASE_URL: `http://127.0.0.1:${upstream.port}`, HTTPS_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1',
} } }))
const { startProxyServer } = await import('../src/proxy/server.ts')
const { rateLimitStore } = await import('../src/proxy/rateLimitStore.ts')
const { telemetryStore } = await import('../src/telemetry/index.ts')
const reported = []
const record = rateLimitStore.record.bind(rateLimitStore)
rateLimitStore.record = (id, info, at) => { reported.push(info?.status); return record(id, info, at) }
let proxy
// A fresh one for each case: every new session books room on its account, and enough of them send the next one
// elsewhere. A new Meridian reads those bookings back from telemetry.
const start = async () => {
  await proxy?.close()
  rateLimitStore.clear()
  telemetryStore.clear()
  proxy = await startProxyServer({ port: 0, host: '127.0.0.1', silent: true, defaultProfile: 'first',
    profiles: ['first', 'second'].map(id => ({ id, type: 'oauth-token', oauthToken: `${id}-fixture`, claudeConfigDir: join(root, id) })) })
  if (!proxy.server.listening) await once(proxy.server, 'listening')
  return `http://127.0.0.1:${proxy.server.address().port}`
}
try {
  let url
  const json = async path => (await fetch(url + path)).json()
  const ask = async (session, body) => {
    const response = await fetch(`${url}/v1/messages`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-opencode-session': session },
      body: JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }], ...body }) })
    const text = await response.text()
    assert.equal(response.status, 200, text)
    assert(text.includes('"speed":"standard"'), 'The answer does not say it ran at standard speed: ' + text)
  }

  // What Anthropic answered two subscription accounts without credits on 2026-12-26.
  const recorded = [
    { status: 429, headers: { 'anthropic-ratelimit-unified-overage-disabled-reason': 'out_of_credits', 'anthropic-ratelimit-unified-reset': inOneHour() },
      error: { type: 'rate_limit_error', message: 'Usage credits are required for fast mode.' } },
    { status: 400, headers: {}, error: { type: 'invalid_request_error', message: 'Fast mode is not enabled for your organization. An organization admin must enable this feature.' } },
  ]
  // And harsher ones, with headers that name a plan window.
  const harsh = ['overage', 'five_hour'].flatMap(claim => ['out_of_credits', 'org_level_disabled', ''].map(reason => ({ claim, reason })))
  for (const variant of [...recorded.map(real => ({ real })), ...harsh]) for (const stream of [true, false]) {
    const { real, claim, reason } = variant
    const label = `${real ? `recorded ${real.status}` : `${claim}, ${reason || 'no reason'}`}, ${stream ? 'stream' : 'JSON'}`
    refusal = variant
    url = await start()
    calls.length = 0
    reported.length = 0
    const session = randomUUID()
    await ask(session, { stream, speed: 'fast' })
    await ask(randomUUID(), { stream })
    assert.deepEqual(calls, [
      { account: 'first-fixture', speed: 'fast' }, { account: 'first-fixture', speed: null }, { account: 'first-fixture', speed: null },
    ], `${label}: the next plain request did not stay on the account`)
    assert(reported.length > 0 && reported.every(status => status === 'allowed'), `${label}: Claude Code reported ${reported.join(',')}`)
    const quota = await json('/v1/usage/quota?profile=first')
    assert(!JSON.stringify(quota).includes('rejected'), `${label}: the account holds a rejected window: ${JSON.stringify(quota)}`)
    const all = (await json('/v1/usage/quota/all')).profiles.find(p => p.id === 'first')
    assert.equal(all.spent ?? null, null, `${label}: the account is marked spent`)
    const rows = await json('/telemetry/requests?limit=2')
    assert.deepEqual(rows.map(r => [r.profileId, r.status, r.requestedSpeed ?? null, r.effectiveSpeed]), [['first', 200, null, 'standard'], ['first', 200, 'fast', 'standard']], label)
    console.log(`ok ${label}: reported ${reported.join(',')}`)
  }
  console.log('PASS')
} finally {
  await proxy?.close()
  upstream.stop(true)
  rmSync(root, { recursive: true, force: true })
}
process.exit(0)
