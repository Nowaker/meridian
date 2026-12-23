/**
 * Sweeps that follow fork commits are spaced out. A sweep right after every
 * commit found only the one or two transcripts whose grace had just ended, so
 * each started its own deletion child; spaced sweeps find a batch.
 */
import { describe, expect, test } from "bun:test"
import { createSessionGcFollower } from "../proxy/sessionGcFollow"

function sweepCounter() {
  let count = 0
  let next: (() => void) | undefined
  return {
    sweep: () => {
      count++
      next?.()
    },
    get count() { return count },
    nextSweep: (timeoutMs = 2_000) => new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no sweep followed")), timeoutMs)
      next = () => {
        clearTimeout(timer)
        next = undefined
        resolve()
      }
    }),
  }
}

describe("session GC follower", () => {
  test("sweeps at once when no sweep started within the spacing", () => {
    const sweeps = sweepCounter()
    const follower = createSessionGcFollower(60_000, sweeps.sweep)
    follower.follow()
    expect(sweeps.count).toBe(1)
    follower.stop()
  })

  test("defers commits within the spacing into one sweep when it ends", async () => {
    const sweeps = sweepCounter()
    const follower = createSessionGcFollower(80, sweeps.sweep)
    follower.sweepStarted()
    const followed = sweeps.nextSweep()
    follower.follow()
    follower.follow()
    follower.follow()
    expect(sweeps.count).toBe(0)
    await followed
    expect(sweeps.count).toBe(1)
    follower.stop()
  })

  test("a spacing of 0 sweeps after every commit", () => {
    const sweeps = sweepCounter()
    const follower = createSessionGcFollower(0, sweeps.sweep)
    follower.sweepStarted()
    follower.follow()
    follower.sweepStarted()
    follower.follow()
    expect(sweeps.count).toBe(2)
    follower.stop()
  })

  test("once stopped, a commit sweeps at once and leaves no timer behind", () => {
    const sweeps = sweepCounter()
    const follower = createSessionGcFollower(60_000, sweeps.sweep)
    follower.sweepStarted()
    follower.follow()
    expect(sweeps.count).toBe(0)
    follower.stop()
    expect(sweeps.count).toBe(0)
    follower.follow()
    expect(sweeps.count).toBe(1)
  })
})
