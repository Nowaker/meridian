#!/usr/bin/env node
// Credential-free before/after probe: the upstream keeps running while the
// guarded consumer's event loop is frozen. Node: --experimental-strip-types.
import assert from 'node:assert/strict'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const modulePath = resolve(process.env.E2E_IDLE_GUARD_MODULE ?? 'src/proxy/streamIdleGuard.ts')
const { guardUpstreamIdle } = await import(pathToFileURL(modulePath).href)
const expectBaseline = process.argv.includes('--expect-baseline')
const writer = `
const net = require('node:net');
const mode = process.argv[1];
const freeze = process.argv[2] === 'freeze';
const sockets = new Set();
const server = net.createServer(socket => {
  sockets.add(socket);
  function sendProgress(start, end, written) {
    const rows = [];
    for (let count = start; count <= end; count++) rows.push(JSON.stringify({type:'progress',count})+'\\n');
    socket.write(rows.join(''), written);
  }
  if (freeze) socket.once('data', () => {
    function wrote(error) { if (!error) console.log(Date.now()); }
    if (mode === 'active') sendProgress(4, 12, wrote);
    if (mode === 'ping') socket.write(JSON.stringify({type:'stream_event',event:{type:'ping'}})+'\\n', wrote);
  });
  sendProgress(1, !freeze && mode === 'active' ? 12 : 3);
  socket.on('close', () => sockets.delete(socket));
  socket.on('error', error => { if (error.code !== 'ECONNRESET') process.exitCode = 1; });
});
server.listen(0, '127.0.0.1', () => console.log(server.address().port));
process.stdin.on('end', () => { for (const socket of sockets) socket.destroy(); server.close(); });
process.stdin.resume();
`

async function runCase(mode, freeze) {
  const upstream = spawn(process.execPath, ['--eval', writer, mode, freeze ? 'freeze' : 'normal'], {stdio:['pipe','pipe','pipe']})
  let upstreamError = ''
  upstream.stderr.on('data', chunk => { upstreamError += chunk })
  const exited = once(upstream, 'exit')
  const output = createInterface({input:upstream.stdout})
  const writerLines = []
  output.on('line', line => writerLines.push(line))
  const outputClosed = once(output, 'close')
  let freezeCount = 0
  let freezeStart, freezeEnd
  const late = [], stalls = []
  let count = 0, errorName = null
  try {
    const first = await Promise.race([once(output, 'line'), exited.then(() => { throw new Error('Upstream exited before readiness') })])
    const upstreamPort = Number(first[0])
    assert(upstreamPort > 0, 'Independent upstream did not publish its port')
    const socket = net.connect(upstreamPort, '127.0.0.1')
    const connected = once(socket, 'connect')
    const lines = createInterface({input:socket})
    async function* messages() { for await (const line of lines) yield JSON.parse(line) }
    const clock = {
      now: () => performance.now(),
      setTimeout(fn, ms) {
        if (!freeze || count !== 3 || freezeCount !== 0) return {timer: setTimeout(fn, ms)}
        // The guarded pull is armed. Model its expired timer running before
        // queued I/O, rather than depending on the runtime's poll ordering.
        return {freezeTurn: setImmediate(() => {
          freezeCount++
          freezeStart = Date.now()
          socket.write('produce')
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2700)
          freezeEnd = Date.now()
          fn()
        })}
      },
      clearTimeout(handle) {
        clearImmediate(handle.freezeTurn)
        clearTimeout(handle.timer)
      },
    }
    try {
      await connected
      for await (const message of guardUpstreamIdle(messages(), 250, ms => stalls.push(ms), clock, row => late.push(row))) {
        assert.equal(message.type, 'progress')
        count++
        if (count === 12) break
      }
    } finally {
      lines.close()
      socket.destroy()
    }
  } catch (error) {
    if (error.name !== 'UpstreamIdleError') throw error
    errorName = error.name
  } finally {
    upstream.stdin.end()
    const force = setTimeout(() => upstream.kill('SIGKILL'), 5000)
    const [[code]] = await Promise.all([exited, outputClosed]).finally(() => clearTimeout(force))
    assert.equal(code, 0, 'Independent upstream failed: ' + upstreamError)
  }
  let upstreamWriteAfterMs = null
  if (freeze && mode !== 'silent') {
    assert.equal(writerLines.length, 2, 'Expected one independent socket write after the freeze signal')
    upstreamWriteAfterMs = Number(writerLines[1]) - freezeStart
    assert(upstreamWriteAfterMs >= 0 && upstreamWriteAfterMs < freezeEnd - freezeStart,
      `Upstream write offset ${upstreamWriteAfterMs}ms was outside the ${freezeEnd - freezeStart}ms freeze`)
  }
  const row = {mode,freeze,freezeCount,count,errorName,stalls,late,upstreamWriteAfterMs}
  if (mode === 'active' && (!freeze || !expectBaseline)) {
    assert.equal(count, 12, 'Queued upstream progress was rejected after the consumer freeze')
    assert.equal(errorName, null)
    if (freeze) assert(late.some(event => event.resumed && event.lateMs > 2000))
  } else {
    assert.equal(errorName, 'UpstreamIdleError', 'The silent/ping-only stream or baseline must stall')
    assert.equal(stalls.length, 1)
    if (freeze) {
      assert(stalls[0] > 2250)
      if (!expectBaseline) assert(late.every(event => !event.resumed), 'Transport pings were reported as model progress')
    }
  }
  assert.equal(freezeCount, Number(freeze))
  console.log(JSON.stringify(row))
}
for (const [mode, freeze] of [['active',true],['silent',true],['ping',true],['silent',false],['active',false]]) await runCase(mode,freeze)
console.log(JSON.stringify({result:'PASS',runtime:process.versions.bun ? 'bun/'+process.versions.bun : 'node/'+process.versions.node,platform:process.platform+'/'+process.arch,expectBaseline,independentUpstream:true}))
