import { describe, expect, it } from "bun:test"
import {
  StageClock,
  acceptRequestId,
  currentStageClock,
  formatPostFlushTiming,
  formatServerTiming,
  formatUpstreamStartTiming,
  parseServerTimingNames,
  runWithStageClock,
  stageStart,
  timeStage,
} from "../proxy/stageClock"

function manualClock(requestId = "req-1") {
  let t = 1000
  const clock = new StageClock(requestId, () => t)
  return { clock, advance: (ms: number) => { t += ms } }
}

function entries(header: string): Array<{ name: string; dur?: number; desc?: string }> {
  return header.split(",").map(part => {
    const [name, ...params] = part.trim().split(";")
    const out: { name: string; dur?: number; desc?: string } = { name: name! }
    for (const param of params) {
      const [key, value] = param.split("=")
      if (key === "dur") out.dur = Number(value)
      if (key === "desc") out.desc = value!.replace(/^"|"$/g, "")
    }
    return out
  })
}

describe("acceptRequestId", () => {
  it("accepts a caller id of 1-128 safe characters as-is", () => {
    expect(acceptRequestId("7f1c2d3e-0a1b-4c2d-8e3f-123456789abc")).toBe("7f1c2d3e-0a1b-4c2d-8e3f-123456789abc")
    expect(acceptRequestId("a.b:c_d-e")).toBe("a.b:c_d-e")
    expect(acceptRequestId("x".repeat(128))).toBe("x".repeat(128))
  })
  it("refuses missing, empty, oversized or unsafe ids", () => {
    expect(acceptRequestId(undefined)).toBeUndefined()
    expect(acceptRequestId("")).toBeUndefined()
    expect(acceptRequestId("x".repeat(129))).toBeUndefined()
    expect(acceptRequestId("has space")).toBeUndefined()
    expect(acceptRequestId("semi;colon")).toBeUndefined()
  })
})

describe("StageClock", () => {
  it("records disjoint summable stages and puts unattributed Meridian time in meridian.proxy", () => {
    const { clock, advance } = manualClock()
    advance(2)
    const admit = clock.start("meridian.admit")
    advance(3)
    admit()
    advance(5) // parsing, not timed
    clock.start("meridian.queue", "session")
    advance(800)
    clock.start("meridian.account") // closes the queue span
    advance(40)
    clock.end("meridian.account")
    clock.beginAttempt()
    clock.start("meridian.upstream.connect")
    advance(95)
    clock.start("meridian.upstream.headers")
    advance(2100)
    clock.end("meridian.upstream.headers")
    advance(500)

    const header = entries(formatServerTiming(clock))
    const summable = header.filter(e => e.name.startsWith("meridian."))
    expect(summable.map(e => e.name)).toEqual([
      "meridian.admit", "meridian.queue", "meridian.account", "meridian.proxy",
      "meridian.upstream.connect", "meridian.upstream.headers",
    ])
    expect(summable.find(e => e.name === "meridian.queue")!.dur).toBe(800)
    // 2 before admit + 5 parsing = 7 ms nobody named.
    expect(summable.find(e => e.name === "meridian.proxy")!.dur).toBe(7)
    // Summable entries add up to the time until the provider's headers, not past it.
    const sum = summable.reduce((acc, e) => acc + (e.dur ?? 0), 0)
    expect(sum).toBe(2 + 3 + 5 + 800 + 40 + 95 + 2100)
    expect(header.find(e => e.name === "meridian-info.total")!.dur).toBe(sum + 500)
    expect(header.find(e => e.name === "meridian-info.flush")!.desc).toBe("upstream-headers")
  })

  it("never overlaps summable stages: starting one closes the open one", () => {
    const { clock, advance } = manualClock()
    clock.start("meridian.account")
    advance(10)
    clock.start("meridian.lock.transcript")
    advance(4)
    clock.end("meridian.account") // no longer open: ignored
    clock.end("meridian.lock.transcript")
    const spans = clock.spans()
    expect(spans.map(s => [s.name, s.start, s.dur])).toEqual([
      ["meridian.account", 0, 10],
      ["meridian.lock.transcript", 10, 4],
    ])
  })

  it("collapses failed attempts into meridian.retry, placed before the final attempt", () => {
    const { clock, advance } = manualClock()
    clock.start("meridian.account")
    advance(10)
    clock.end("meridian.account")
    clock.beginAttempt()
    clock.start("meridian.upstream.connect")
    advance(50)
    clock.start("meridian.upstream.headers")
    advance(300)
    clock.end("meridian.upstream.headers")
    clock.start("meridian.account", "credentials")
    advance(20)
    clock.end("meridian.account")
    clock.beginAttempt()
    clock.start("meridian.upstream.connect")
    advance(30)
    clock.start("meridian.upstream.headers")
    advance(200)
    clock.end("meridian.upstream.headers")

    const header = entries(formatServerTiming(clock))
    const names = header.filter(e => e.name.startsWith("meridian.")).map(e => e.name)
    expect(names).toEqual(["meridian.account", "meridian.retry", "meridian.upstream.connect", "meridian.upstream.headers"])
    expect(header.find(e => e.name === "meridian.retry")!.dur).toBe(370)
    expect(header.find(e => e.name === "meridian-info.attempts")!.desc).toBe("2")
    // Every attempt stays in the stored record.
    expect(clock.spans().filter(s => s.name === "meridian.upstream.headers").map(s => s.attempt)).toEqual([1, 2])
  })

  it("stops the summable sum at the last finished Meridian stage when no upstream headers arrived yet", () => {
    const { clock, advance } = manualClock()
    clock.start("meridian.account")
    advance(10)
    clock.end("meridian.account")
    advance(5)
    clock.beginAttempt()
    clock.start("meridian.queue", "sdk")
    advance(1000) // still waiting when headers go out
    const header = entries(formatServerTiming(clock))
    expect(header.filter(e => e.name.startsWith("meridian.")).map(e => [e.name, e.dur])).toEqual([
      ["meridian.account", 10],
      ["meridian.proxy", 5],
    ])
    expect(header.find(e => e.name === "meridian-info.flush")!.desc).toBe("before-upstream")
  })

  it("continues in the stream comment exactly where the header stopped", () => {
    const { clock, advance } = manualClock()
    clock.start("meridian.queue", "session")
    advance(100)
    clock.start("meridian.account")
    advance(20)
    clock.end("meridian.account")
    advance(5)
    const header = entries(formatServerTiming(clock))
    advance(30) // stream setup after the headers went out
    clock.beginAttempt()
    clock.start("meridian.queue", "sdk")
    advance(200)
    clock.start("meridian.sdk.spawn")
    advance(1500)
    clock.start("meridian.upstream.headers")
    advance(900)
    clock.end("meridian.upstream.headers")
    const comment = entries(formatPostFlushTiming(clock))

    const sum = (list: typeof header) => list.filter(e => e.name.startsWith("meridian.")).reduce((acc, e) => acc + (e.dur ?? 0), 0)
    expect(sum(header)).toBe(120)
    expect(comment.filter(e => e.name.startsWith("meridian.")).map(e => [e.name, e.dur])).toEqual([
      ["meridian.proxy", 35], ["meridian.queue", 200], ["meridian.sdk.spawn", 1500], ["meridian.upstream.headers", 900],
    ])
    expect(sum(header) + sum(comment)).toBe(100 + 20 + 5 + 30 + 200 + 1500 + 900)
    expect(comment.find(e => e.name === "meridian-info.flush")!.desc).toBe("message-start")
  })

  it("splits the stream's stages at the upstream start, each one sent once", () => {
    const { clock, advance } = manualClock()
    clock.start("meridian.account")
    advance(20)
    clock.end("meridian.account")
    const header = entries(formatServerTiming(clock))
    advance(30)
    clock.beginAttempt()
    clock.start("meridian.queue", "sdk")
    advance(200)
    clock.start("meridian.account", "credentials") // 0 ms, on the boundary of its neighbours
    clock.start("meridian.sdk.spawn")
    advance(500)
    clock.start("meridian.lock.process-gate") // 0 ms, on the boundary of the two comments
    clock.start("meridian.upstream.headers")
    const early = entries(formatUpstreamStartTiming(clock)!)
    advance(7900)
    clock.end("meridian.upstream.headers")
    const late = entries(formatPostFlushTiming(clock))

    const summable = (list: typeof header) => list.filter(e => e.name.startsWith("meridian.")).map(e => [e.name, e.dur] as const)
    expect(summable(header)).toEqual([["meridian.account", 20]])
    expect(summable(early)).toEqual([
      ["meridian.proxy", 30], ["meridian.queue", 200], ["meridian.account", 0], ["meridian.sdk.spawn", 500], ["meridian.lock.process-gate", 0],
    ])
    expect(early.find(e => e.name === "meridian-info.flush")!.desc).toBe("upstream-start")
    expect(summable(late)).toEqual([["meridian.upstream.headers", 7900]])
    expect(late.find(e => e.name === "meridian-info.flush")!.desc).toBe("message-start")
    const sum = [header, early, late].flatMap(summable).reduce((acc, [, dur]) => acc + (dur ?? 0), 0)
    expect(sum).toBe(late.find(e => e.name === "meridian-info.total")!.dur!)
  })

  it("counts a replay after an early comment only from where that comment stopped", () => {
    const { clock, advance } = manualClock()
    advance(10)
    const header = entries(formatServerTiming(clock))
    const attempt = (spawnMs: number) => {
      clock.beginAttempt()
      clock.start("meridian.sdk.spawn")
      advance(spawnMs)
      clock.start("meridian.upstream.headers")
      return entries(formatUpstreamStartTiming(clock)!)
    }
    const first = attempt(100)
    advance(300) // refused before output, then a backoff nobody timed
    clock.end("meridian.upstream.headers")
    advance(50)
    const second = attempt(80)
    advance(900)
    clock.end("meridian.upstream.headers")
    const late = entries(formatPostFlushTiming(clock))

    expect(second.find(e => e.name === "meridian.retry")!.dur).toBe(350)
    const sum = [header, first, second, late].flat().filter(e => e.name.startsWith("meridian.")).reduce((acc, e) => acc + (e.dur ?? 0), 0)
    expect(sum).toBe(late.find(e => e.name === "meridian-info.total")!.dur!)
  })

  it("has no upstream-start timing before the headers went out: the header will carry those stages", () => {
    const { clock, advance } = manualClock()
    clock.beginAttempt()
    clock.start("meridian.sdk.spawn")
    advance(5)
    clock.start("meridian.upstream.headers")
    expect(formatUpstreamStartTiming(clock)).toBeUndefined()
    expect(entries(formatServerTiming(clock)).find(e => e.name === "meridian.sdk.spawn")!.dur).toBe(5)
  })

  it("reports info spans without summing them", () => {
    const { clock, advance } = manualClock()
    clock.beginAttempt()
    clock.start("meridian.upstream.headers")
    advance(100)
    clock.end("meridian.upstream.headers")
    advance(900)
    clock.info("meridian-info.upstream.ttft", 1000)
    const header = entries(formatServerTiming(clock))
    expect(header.find(e => e.name === "meridian-info.upstream.ttft")!.dur).toBe(1000)
    expect(clock.infoSpans().map(s => s.name)).toEqual(["meridian-info.upstream.ttft"])
  })

  it("keeps the Server-Timing header to standard tokens", () => {
    const { clock, advance } = manualClock()
    clock.start("meridian.lock.session-xproc")
    advance(1.25)
    clock.end("meridian.lock.session-xproc")
    const header = formatServerTiming(clock)
    expect(header).toMatch(/^[A-Za-z0-9.!#$%&'*+^_`|~-]+(;[a-z]+=("[^"]*"|[0-9.]+))*(, [A-Za-z0-9.!#$%&'*+^_`|~-]+(;[a-z]+=("[^"]*"|[0-9.]+))*)*$/)
    expect(parseServerTimingNames(header)).toContain("meridian.lock.session-xproc")
  })
})

describe("request-scoped helpers", () => {
  it("time stages only inside a request's clock", async () => {
    expect(currentStageClock()).toBeUndefined()
    await timeStage("meridian.account", async () => undefined)
    const end = stageStart("meridian.queue")
    end()

    const { clock } = manualClock()
    await runWithStageClock(clock, async () => {
      expect(currentStageClock()).toBe(clock)
      await timeStage("meridian.account", async () => undefined)
      await new Promise(resolve => setTimeout(resolve, 1))
      expect(currentStageClock()).toBe(clock)
    })
    expect(clock.spans().map(s => s.name)).toEqual(["meridian.account"])
  })
})
