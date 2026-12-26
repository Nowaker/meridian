/**
 * The process load sampler (processLoad.ts), the transcript lock's wait/hold
 * split (StageClock.splitLast) and the lifecycle lock's wait report, each with
 * an injected clock: nothing here depends on real timing.
 */
import { afterEach, describe, expect, it } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ProcessLoadSampler, describeLoadWindow, type ProcessLoadDeps } from "../proxy/processLoad"
import { StageClock } from "../proxy/stageClock"
import { ensureTranscriptJournaled } from "../proxy/sessionLifecycle"

function fakeDeps(faults: boolean = true) {
  let t = 0
  let cpu = 0
  let major = 10
  let tick: (() => void) | undefined
  let stopped = 0
  const deps: ProcessLoadDeps = {
    now: () => t,
    cpuMicros: () => cpu,
    majorFaults: () => (faults ? major : undefined),
    every: (_ms, fn) => { tick = fn; return () => { tick = undefined; stopped += 1 } },
  }
  return {
    deps,
    /** Advance the clock by `ms` and run the timer once, as a tick that fired then. */
    tickAfter: (ms: number) => { t += ms; tick?.() },
    advance: (ms: number) => { t += ms },
    useCpu: (micros: number) => { cpu += micros },
    fault: (n: number) => { major += n },
    running: () => tick !== undefined,
    stopped: () => stopped,
  }
}

describe("ProcessLoadSampler", () => {
  it("starts one timer on the first mark and reports the worst late tick, own CPU and major faults in the window", () => {
    const f = fakeDeps()
    const sampler = new ProcessLoadSampler(f.deps, 100)
    f.tickAfter(100)
    expect(f.running()).toBe(false)
    const mark = sampler.mark()
    expect(f.running()).toBe(true)
    sampler.mark()
    f.tickAfter(100)
    f.tickAfter(2_600) // 2.5 s late
    f.tickAfter(150)
    f.useCpu(40_000)
    f.fault(3)
    expect(sampler.since(mark)).toEqual({ windowMs: 2_850, maxLagMs: 2_500, lagTotalMs: 2_550, cpuMs: 40, majorFaults: 3 })
  })

  it("adds up many short stalls, which the longest alone would hide", () => {
    const f = fakeDeps()
    const sampler = new ProcessLoadSampler(f.deps, 100)
    const mark = sampler.mark()
    for (let i = 0; i < 20; i++) f.tickAfter(1_100) // twenty stalls of 1 s
    const load = sampler.since(mark)
    expect(load.maxLagMs).toBe(1_000)
    expect(load.lagTotalMs).toBe(20_000)
  })

  it("counts a stall that straddles the mark only from the mark on, for the longest and the total", () => {
    const f = fakeDeps()
    const sampler = new ProcessLoadSampler(f.deps, 100)
    const arrival = sampler.mark()
    f.tickAfter(100)
    f.advance(1_000)
    const lock = sampler.mark()
    f.tickAfter(1_000) // one stall of 1,900 ms, 900 of it before the second mark
    expect(sampler.since(arrival)).toMatchObject({ maxLagMs: 1_900, lagTotalMs: 1_900 })
    expect(sampler.since(lock)).toMatchObject({ windowMs: 1_000, maxLagMs: 1_000, lagTotalMs: 1_000 })
    f.advance(600) // a stall still running, 500 ms late so far
    expect(sampler.since(lock)).toMatchObject({ maxLagMs: 1_000, lagTotalMs: 1_500 })
  })

  it("counts a stall still running at the read, and a stall over before the mark not at all", () => {
    const f = fakeDeps()
    const sampler = new ProcessLoadSampler(f.deps, 100)
    sampler.mark()
    f.tickAfter(5_100) // late before the window
    const mark = sampler.mark()
    f.tickAfter(100)
    f.advance(900) // no tick for 900 ms: 800 ms late so far
    expect(sampler.since(mark).maxLagMs).toBe(800)
  })

  it("leaves major faults out where the runtime reports none", () => {
    const f = fakeDeps(false)
    const sampler = new ProcessLoadSampler(f.deps, 100)
    const mark = sampler.mark()
    f.tickAfter(100)
    const load = sampler.since(mark)
    expect("majorFaults" in load).toBe(false)
    expect(describeLoadWindow(load, "arrival")).toBe("from=arrival window=100 lag-total=0 cpu=0")
    expect(describeLoadWindow({ ...load, cpuMs: 12.6, lagTotalMs: 340.4, majorFaults: 4 }, "lock")).toBe("from=lock window=100 lag-total=340 cpu=13 major-faults=4")
  })

  it("stops its timer on stop, and a later mark starts it again", () => {
    const f = fakeDeps()
    const sampler = new ProcessLoadSampler(f.deps, 100)
    sampler.mark()
    sampler.stop()
    expect(f.running()).toBe(false)
    expect(f.stopped()).toBe(1)
    sampler.mark()
    expect(f.running()).toBe(true)
  })
})

describe("StageClock.splitLast", () => {
  it("splits the transcript lock into wait and hold, end to end, with the same total", () => {
    let t = 1000
    const clock = new StageClock("req", () => t)
    clock.beginAttempt()
    clock.start("meridian.lock.transcript")
    t += 900
    clock.start("meridian.lock.process-gate")
    t += 50
    clock.end("meridian.lock.process-gate")
    // The lock stage is no longer the last one: splitLast finds it by name.
    clock.splitLast("meridian.lock.transcript", 700, "wait", "hold")
    expect(clock.spans().map(s => [s.name, s.detail, s.start, s.dur])).toEqual([
      ["meridian.lock.transcript", "wait", 0, 700],
      ["meridian.lock.transcript", "hold", 700, 200],
      ["meridian.lock.process-gate", undefined, 900, 50],
    ])
  })

  it("caps the first part at the stage and never goes negative", () => {
    let t = 0
    const clock = new StageClock("req", () => t)
    clock.start("meridian.lock.transcript")
    t += 10
    clock.end("meridian.lock.transcript")
    clock.splitLast("meridian.lock.transcript", 25, "wait", "hold")
    expect(clock.spans().map(s => [s.detail, s.dur])).toEqual([["wait", 10], ["hold", 0]])
    clock.splitLast("meridian.lock.missing", 5, "wait", "hold")
    expect(clock.spans()).toHaveLength(2)
  })
})

describe("the lifecycle lock's wait report", () => {
  const roots: string[] = []
  afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

  it("tells onLockWait once, with the time from the call until the lock is held", async () => {
    const root = mkdtempSync(join(tmpdir(), "meridian-lock-wait-"))
    roots.push(root)
    for (const dir of ["config", "project", "store"]) mkdirSync(join(root, dir))
    const readings = [100, 130]
    const waits: number[] = []
    await ensureTranscriptJournaled(
      { sessionId: randomUUID(), configDir: join(root, "config"), projectDir: join(root, "project") },
      { storeDir: join(root, "store"), monotonicNow: () => readings.shift() ?? 999, onLockWait: ms => waits.push(ms) },
    )
    expect(waits).toEqual([30])
  })
})
