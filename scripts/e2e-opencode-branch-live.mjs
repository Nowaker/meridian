#!/usr/bin/env bun
// Live: what does an OpenCode subsession that branches off its parent pay for
// the shared history? (docs/agents.md, OpenCode, "Branching a subsession")
//
// Starts a scratch Meridian from this checkout and holds a three-turn parent
// conversation of about 5k tokens per turn, sent as the OpenCode plugin sends
// it. Then it sends, in order:
//
//   older-1    `continue` from the parent's first reply
//   older-2    `continue` from the parent's second reply
//   end        `continue` from the parent's last reply
//   once       `once` from the parent's last reply
//   replay     the same history without the branch headers (the control)
//   end-next   the second turn of `end`, an ordinary turn of the child
//   parent-4   the parent's own next turn
//
// and prints each request's uncached, cache-read and cache-write input tokens.
// Every request asks for the 5-minute cache lifetime. `--aged` spaces the
// parent's turns so that nothing has looked up the first turn's own cache
// entry for longer than that when older-1 needs it.
//
// It never touches a login: the account is an API key from ANTHROPIC_API_KEY,
// all state is scratch, and the Claude Code it runs is wrapped so that
// `claude auth status` is answered without running it. Ten model requests:
// about 26k cache-write and 95k cache-read tokens. `--upstream=<url>` sends
// them somewhere else, a local fixture for instance. `once` repeats the prompt
// of `end`, so it finds even that cached.
//
//   ANTHROPIC_API_KEY=... bun scripts/e2e-opencode-branch-live.mjs [--aged]
//     [--model=claude-opus-5-5] [--upstream=<url>]
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const arg = (name, fallback) => process.argv.find(value => value.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback
const model = arg('model', 'claude-opus-5-5')
const upstream = arg('upstream', 'https://api.anthropic.com')
const aged = process.argv.includes('--aged')
const apiKey = process.env.ANTHROPIC_API_KEY
assert(apiKey, 'ANTHROPIC_API_KEY is required')

const root = realpathSync(mkdtempSync(join(tmpdir(), 'meridian-branch-live-')))
for (const key of Object.keys(process.env)) {
  if (/^(MERIDIAN|CLAUDE|ANTHROPIC)_/.test(key)) delete process.env[key]
}
const { resolveClaudeExecutableAsync } = await import('../src/proxy/models.ts')
const claude = await resolveClaudeExecutableAsync()
const wrapper = join(root, 'claude')
writeFileSync(wrapper, `#!/bin/sh
if [ "$1" = auth ]; then echo '{"loggedIn":true,"authMethod":"api_key","subscriptionType":"max"}'; exit 0; fi
exec '${claude}' "$@"
`)
chmodSync(wrapper, 0o755)
for (const name of ['config', 'sessions', 'claude-home', 'work']) mkdirSync(join(root, name))
Object.assign(process.env, {
  MERIDIAN_CONFIG_DIR: join(root, 'config'), MERIDIAN_SESSION_DIR: join(root, 'sessions'), MERIDIAN_WORKDIR: join(root, 'work'),
  MERIDIAN_TELEMETRY_PERSIST: '0', MERIDIAN_PASSTHROUGH: '1', MERIDIAN_CLAUDE_PATH: wrapper,
  CLAUDE_CONFIG_DIR: join(root, 'claude-home'), CLAUDE_SECURESTORAGE_CONFIG_DIR: join(root, 'claude-home'),
})

const proxyLog = []
for (const key of ['log', 'error', 'warn']) {
  const original = console[key].bind(console)
  console[key] = (...args) => { const line = args.map(String).join(' '); if (line.startsWith('[PROXY]')) proxyLog.push(line); else original(...args) }
}
const { startProxyServer } = await import('../src/proxy/server.ts')
const instance = await startProxyServer({
  port: 0, host: '127.0.0.1', defaultProfile: 'scratch', profiles: [{ id: 'scratch', type: 'api', apiKey, baseUrl: upstream }],
})
const address = instance.server.address()
assert(address && typeof address === 'object')

const nonce = randomUUID()
const source = index => Array.from({ length: 110 }, (_, line) =>
  `export function step${index}_${line}(input: number): number { return input * ${line + 1} + ${index} } // module ${index} line ${line}`).join('\n')
const user = text => ({ role: 'user', content: text })
const material = index => user(`Module ${index} of project ${nonce}:\n${source(index)}\nReply with the single word "read".`)
const PROMPT = user('How many modules have you been shown so far? Reply with one number.')
const system = `You are a careful reviewer.\n<env>\n  Working directory: ${join(root, 'work')}\n</env>`
const tools = [{ name: 'read', description: 'Read a file.', input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }]

const parent = { 'x-opencode-session': `ses_parent_${nonce}`, 'x-opencode-agent-name': 'build', 'x-opencode-agent-mode': 'primary' }
const childOf = name => ({ 'x-opencode-session': `ses_${name}_${nonce}`, 'x-opencode-agent-name': 'general', 'x-opencode-agent-mode': 'subagent' })
const branch = kind => ({ 'x-meridian-branch-from': parent['x-opencode-session'], 'x-meridian-branch-kind': kind, 'x-meridian-branch-agent': 'build;primary' })

const rows = []
async function turn(name, messages, headers) {
  const before = proxyLog.length
  const response = await fetch(`http://127.0.0.1:${address.port}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-meridian-agent': 'opencode', 'x-meridian-cache-ttl': '5m', ...headers },
    body: JSON.stringify({ model, max_tokens: 64, stream: false, system, tools, messages }),
    signal: AbortSignal.timeout(180_000),
  })
  const raw = await response.text()
  assert.equal(response.status, 200, `${name}: ${raw}`)
  const answer = JSON.parse(raw)
  const text = answer.content.filter(block => block.type === 'text').map(block => block.text).join('')
  const line = proxyLog.slice(before).find(entry => entry.includes('msgCount=')) ?? ''
  rows.push({
    name, branch: response.headers.get('x-meridian-branch'), sdkModel: /model=(\S+)/.exec(line)?.[1], over: /over=(\S+)/.exec(line)?.[1],
    uncached: answer.usage.input_tokens ?? 0, read: answer.usage.cache_read_input_tokens ?? 0, write: answer.usage.cache_creation_input_tokens ?? 0, text,
  })
  return { role: 'assistant', content: text }
}

let ok = false
try {
  const history = []
  const ends = []
  for (const [index, pause] of [[1, 0], [2, 60_000], [3, 180_000]]) {
    if (aged) await delay(pause)
    history.push(material(index))
    history.push(await turn(`parent-${index}`, history, parent))
    ends.push(history.length)
  }
  // Turn 2 looked up turn 1's entry last, 180 s before turn 3.
  if (aged) await delay(160_000)
  await turn('older-1', [...history.slice(0, ends[0]), PROMPT], { ...childOf('older1'), ...branch('continue') })
  await turn('older-2', [...history.slice(0, ends[1]), PROMPT], { ...childOf('older2'), ...branch('continue') })
  const end = [...history, PROMPT]
  const reply = await turn('end', end, { ...childOf('end'), ...branch('continue') })
  await turn('once', end, { ...childOf('once'), ...branch('once') })
  await turn('replay', end, childOf('replay'))
  await turn('end-next', [...end, reply, user('Reply with the single word "done".')], childOf('end'))
  await turn('parent-4', [...history, user('Reply with the single word "done".')], parent)

  const row = name => rows.find(entry => entry.name === name)
  for (const name of ['older-1', 'older-2', 'end', 'once']) assert.equal(row(name).branch, 'forked', name)
  const shared = row('parent-3').read + row('parent-3').write
  assert(row('end').read >= shared * 0.95, `the branch read ${row('end').read} of the parent's ${shared} cached tokens`)
  assert(row('parent-4').read >= shared * 0.95, `the parent's next turn read ${row('parent-4').read} of ${shared}`)
  ok = true
} finally {
  console.log(`model=${model} aged=${aged} ${process.platform}/${process.arch}`)
  console.table(rows)
  await instance.close()
  rmSync(root, { recursive: true, force: true })
  console.log(ok ? 'PASS' : 'FAIL')
  process.exitCode = ok ? 0 : 1
}
