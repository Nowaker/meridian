// What a change to the gitStatus note costs running conversations, with the
// real packaged Claude Code and a fake API on loopback:
//
//   bun scripts/e2e-git-status-note-resume.mjs /path/to/old-checkout /path/to/new-checkout
//
// Each turn runs in its own process (a restart), over one session store and one
// Claude config directory, so a conversation the old code started is resumed by
// the new code exactly as after an upgrade. It compares:
// - baseline: old start, old resume;
// - upgrade: old start, new resume, which must send the baseline's bytes but
//   for the session id and the billing header's cch;
// - fresh: new start, new resume, whose system prompt must stay the same.
// Needs `bun install` in both checkouts (the packaged CLI comes from there).
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const marker = 'MERIDIAN_GIT_NOTE_ASSISTANT'
const START = 'MERIDIAN_GIT_NOTE_START'
const RESUME = 'MERIDIAN_GIT_NOTE_RESUME'

if (process.argv[2] === 'turn') {
  // One turn in a process of its own: start Meridian from a checkout, send one request, close.
  const [, , , checkout, session, turn, port] = process.argv
  const { startProxyServer } = await import(resolve(checkout, 'src/proxy/server.ts'))
  const proxy = await startProxyServer({ port: 0, host: '127.0.0.1', silent: true,
    profiles: [{ id: 'fixture', type: 'api', apiKey: process.env.ANTHROPIC_API_KEY, baseUrl: `http://127.0.0.1:${port}` }] })
  const first = { role: 'user', content: START }
  const messages = turn === 'start' ? [first] : [first, { role: 'assistant', content: marker }, { role: 'user', content: RESUME }]
  try {
    const response = await fetch(`http://127.0.0.1:${proxy.server.address().port}/v1/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-opencode-session': session },
      body: JSON.stringify({ model: 'claude-sonnet-4-6', stream: false, max_tokens: 256, system: 'MERIDIAN_GIT_NOTE_CLIENT_SYSTEM', messages }),
      signal: AbortSignal.timeout(60_000),
    })
    const text = await response.text()
    assert.equal(response.status, 200, text)
    assert(text.includes(marker), text)
  } finally {
    await proxy.close()
  }
  process.exit(0)
}

const [oldCheckout, newCheckout] = process.argv.slice(2).map(path => realpathSync(path))
assert(oldCheckout && newCheckout, 'usage: bun scripts/e2e-git-status-note-resume.mjs OLD_CHECKOUT NEW_CHECKOUT')
const root = realpathSync(mkdtempSync(join(tmpdir(), 'meridian-git-note.')))
const cwd = join(root, 'fixture')
for (const dir of ['fixture', 'home', 'config', 'meridian-config', 'meridian-sessions']) mkdirSync(join(root, dir))
const env = { PATH: '/usr/bin:/bin', HOME: join(root, 'home'), CLAUDE_CONFIG_DIR: join(root, 'config'), GIT_CONFIG_NOSYSTEM: '1',
  MERIDIAN_CONFIG_DIR: join(root, 'meridian-config'), MERIDIAN_SESSION_DIR: join(root, 'meridian-sessions'), MERIDIAN_WORKDIR: cwd,
  MERIDIAN_PASSTHROUGH: '1', MERIDIAN_TELEMETRY_PERSIST: '0', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  CLAUDE_CODE_DISABLE_ATTACHMENTS: '1', DISABLE_AUTOUPDATER: '1', ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
  ANTHROPIC_API_KEY: 'loopback-fake' }
const git = (...args) => assert.equal(spawnSync('/usr/bin/git', args, { cwd, env, encoding: 'utf8' }).status, 0)
git('init', '-b', 'meridian-git-note-branch')
git('-c', 'user.email=fixture@invalid', '-c', 'user.name=Fixture', 'commit', '--allow-empty', '-m', 'MERIDIAN_GIT_NOTE_COMMIT')

const events = [
  { type: 'message_start', message: { id: 'msg_git_note_fixture', type: 'message', role: 'assistant', content: [], model: 'claude-sonnet-4-6', stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 0 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: marker } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 10 } },
  { type: 'message_stop' },
]
const bodies = []
const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
  if (new URL(request.url).pathname !== '/v1/messages') return Response.json({ input_tokens: 100 })
  bodies.push(await request.text())
  return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
} })

async function turn(label, checkout, session, which) {
  bodies.length = 0
  const child = Bun.spawn([process.execPath, import.meta.path, 'turn', checkout, session, which, String(upstream.port)],
    { cwd: checkout, env, stdout: 'pipe', stderr: 'pipe' })
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  assert.equal(code, 0, `${label}: ${stdout}\n${stderr}`)
  const prompt = which === 'start' ? START : RESUME
  const matches = bodies.filter(raw => raw.includes(prompt))
  assert.equal(matches.length, 1, `${label}: ${matches.length} matching requests`)
  writeFileSync(join(root, `${label}.wire.json`), matches[0])
  const body = JSON.parse(matches[0])
  return { raw: matches[0], body, system: JSON.stringify(body.system) }
}

const comparable = raw => raw.replace(/(\\?"session_id\\?":\s*\\?")[^"\\]+/g, '$1<session>')
  .replace(/(x-anthropic-billing-header:[^"\n]*?\bcch=)[a-f0-9]+/g, '$1<cch>')
try {
  console.log(root)
  await turn('baseline-start', oldCheckout, 'git-note-baseline', 'start')
  const baseline = await turn('baseline-resume', oldCheckout, 'git-note-baseline', 'resume')
  await turn('upgrade-start', oldCheckout, 'git-note-upgrade', 'start')
  const upgrade = await turn('upgrade-resume', newCheckout, 'git-note-upgrade', 'resume')
  const freshStart = await turn('fresh-start', newCheckout, 'git-note-fresh', 'start')
  const freshResume = await turn('fresh-resume', newCheckout, 'git-note-fresh', 'resume')
  // The mapping may still sit in the write-ahead log.
  const store = readdirSync(join(root, 'meridian-sessions')).filter(name => name.startsWith('sessions.db'))
    .map(name => readFileSync(join(root, 'meridian-sessions', name)).toString('latin1')).join('')
  const result = {
    upgradeSystemSame: baseline.system === upgrade.system,
    upgradeResumeSameWithoutSessionIdAndCch: comparable(baseline.raw) === comparable(upgrade.raw),
    upgradeHasLegacyNote: upgrade.system.includes('is recomputed at the start of'),
    freshSystemSameOnResume: freshStart.system === freshResume.system,
    freshHasGitBlock: freshStart.raw.includes('MERIDIAN_GIT_NOTE_COMMIT'),
    freshHasAnyGitNote: freshStart.system.includes('gitStatus'),
    freshVariantStored: store.includes('"gitStatusNote":"none"') ? 'none' : store.includes('"gitStatusNote":"taken-at-start"') ? 'taken-at-start' : 'absent',
    systemBytes: { baseline: Buffer.byteLength(baseline.system), upgrade: Buffer.byteLength(upgrade.system), fresh: Buffer.byteLength(freshStart.system) },
  }
  console.log(JSON.stringify(result))
  assert(result.upgradeSystemSame, 'a resume by the new code sends another system prompt than the old code did')
  assert(result.upgradeResumeSameWithoutSessionIdAndCch, 'a resume by the new code sends other bytes than the old code did')
  assert(result.freshSystemSameOnResume, 'a fresh session sends another system prompt on its resume')
} finally {
  upstream.stop(true)
}
