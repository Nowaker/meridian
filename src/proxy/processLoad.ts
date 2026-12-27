/**
 * What the process went through while a request waited: how late its timers
 * ran (event-loop lag), how much CPU it used itself, and how many major page
 * faults it took. Lag alone cannot tell a busy thread from a starved process:
 * high lag with high own CPU is this process's own work; high lag with little
 * own CPU, or with many faults, is the host out of CPU or memory.
 *
 * One sampler per process, on an unref'd timer started by the first mark and
 * stopped by the server's close. A request marks its arrival, and again where
 * its transcript lock stage starts, and reads both windows when it reaches the
 * SDK query (SPEC: proxy -> Stage timings, `meridian-info.loop-lag`).
 *
 * A tick that runs late by L ms says the loop was stalled for the last L ms
 * before it. Only the part of that stall inside a window counts for the
 * window, so a stall that began before the mark counts from the mark on.
 */

export interface LoadMark {
  readonly at: number
  readonly cpuMicros: number
  readonly majorFaults: number | undefined
}

export interface LoadWindow {
  readonly windowMs: number
  /** The longest stall within the window, a stall still running included. */
  readonly maxLagMs: number
  /** Every stall within the window added up, so many short stalls show too. */
  readonly lagTotalMs: number
  /** This process's own CPU time (user + system, every thread, garbage collection included) within the window; it can exceed the window. */
  readonly cpuMs: number
  /** Major page faults within the window; absent where the runtime reports none. */
  readonly majorFaults?: number
}

export interface ProcessLoadDeps {
  readonly now: () => number
  /** User + system CPU time of this process, in microseconds. */
  readonly cpuMicros: () => number
  /** Major page faults of this process so far, or undefined where not reported. */
  readonly majorFaults: () => number | undefined
  /** Call `tick` every `ms` until stopped; must not keep the process alive. */
  readonly every: (ms: number, tick: () => void) => () => void
}

export const LOAD_SAMPLE_MS = 100
/** Fifteen minutes of ticks: longer than any wait before an SDK query. */
const CAPACITY = 9_000

const defaultDeps: ProcessLoadDeps = {
  now: () => performance.now(),
  cpuMicros: () => {
    const usage = process.cpuUsage()
    return usage.user + usage.system
  },
  majorFaults: () => {
    const faults = process.resourceUsage?.().majorPageFault
    return typeof faults === "number" && Number.isFinite(faults) ? faults : undefined
  },
  every: (ms, tick) => {
    const timer = setInterval(tick, ms)
    timer.unref?.()
    return () => clearInterval(timer)
  },
}

export class ProcessLoadSampler {
  private readonly times = new Float64Array(CAPACITY)
  private readonly lags = new Float64Array(CAPACITY)
  private stored = 0
  private next = 0
  private lastTick: number | undefined
  private stopTimer: (() => void) | undefined

  constructor(private readonly deps: ProcessLoadDeps = defaultDeps, private readonly intervalMs = LOAD_SAMPLE_MS) {}

  /** The reading a window starts from; starts the sampler if it is not running. */
  mark(): LoadMark {
    this.start()
    return { at: this.deps.now(), cpuMicros: this.deps.cpuMicros(), majorFaults: this.deps.majorFaults() }
  }

  /** What happened between `mark` and now. */
  since(mark: LoadMark): LoadWindow {
    const now = this.deps.now()
    // The part of a stall that ended at `end` after `lag` ms which lies after the mark.
    const inside = (end: number, lag: number): number => end > mark.at ? Math.min(lag, end - mark.at) : 0
    let maxLagMs = 0
    let lagTotalMs = 0
    const count = (lag: number): void => {
      if (lag > maxLagMs) maxLagMs = lag
      lagTotalMs += lag
    }
    for (let i = 0; i < this.stored; i++) count(inside(this.times[i]!, this.lags[i]!))
    if (this.lastTick !== undefined) count(inside(now, Math.max(0, now - this.lastTick - this.intervalMs)))
    const faults = this.deps.majorFaults()
    return {
      windowMs: Math.max(0, now - mark.at),
      maxLagMs,
      lagTotalMs,
      cpuMs: Math.max(0, this.deps.cpuMicros() - mark.cpuMicros) / 1000,
      ...(faults !== undefined && mark.majorFaults !== undefined ? { majorFaults: Math.max(0, faults - mark.majorFaults) } : {}),
    }
  }

  stop(): void {
    this.stopTimer?.()
    this.stopTimer = undefined
    this.lastTick = undefined
  }

  private start(): void {
    if (this.stopTimer) return
    this.lastTick = this.deps.now()
    this.stopTimer = this.deps.every(this.intervalMs, () => this.tick())
  }

  private tick(): void {
    const now = this.deps.now()
    if (this.lastTick !== undefined) {
      this.times[this.next] = now
      this.lags[this.next] = Math.max(0, now - this.lastTick - this.intervalMs)
      this.next = (this.next + 1) % CAPACITY
      this.stored = Math.min(this.stored + 1, CAPACITY)
    }
    this.lastTick = now
  }
}

/** The process's one sampler. */
export const processLoad = new ProcessLoadSampler()

/** Where a window starts: the request's arrival, or the start of its transcript lock stage. */
export type LoadWindowStart = "arrival" | "lock"

/** A window as a Server-Timing desc: whole milliseconds and counts. */
export function describeLoadWindow(load: LoadWindow, from: LoadWindowStart): string {
  return `from=${from} window=${Math.round(load.windowMs)} lag-total=${Math.round(load.lagTotalMs)} cpu=${Math.round(load.cpuMs)}${load.majorFaults === undefined ? "" : ` major-faults=${load.majorFaults}`}`
}
