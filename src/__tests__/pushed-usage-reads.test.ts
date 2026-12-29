import { afterEach, describe, expect, it, setSystemTime } from "bun:test"
import { PushedUsageReads } from "../proxy/pushedUsageReads"

const NOW = 1_800_000_000_000
const settled = () => new Promise(resolve => setImmediate(resolve))

describe("reading the usage of accounts on pushed access", () => {
  afterEach(() => { setSystemTime() })

  const fixture = () => {
    setSystemTime(new Date(NOW))
    const order: string[] = []
    const failures: string[] = []
    const reads = new PushedUsageReads(key => { failures.push(key) })
    const read = (key: string, enough = true, digest = "bearer") => ({ key, digest, run: async () => { order.push(key); return enough } })
    return { order, failures, reads, read }
  }

  it("reads the account unread for longest first, so none is left out", async () => {
    const { order, reads, read } = fixture()
    for (let question = 0; question < 5; question++) {
      setSystemTime(new Date(NOW + question * 61_000))
      reads.start("claude", [read("a"), read("b"), read("c")])
      await settled()
    }
    expect(order).toEqual(["a", "b", "c", "a", "b"])
  })

  it("goes on to the next account until one is enough, past a read that fails", async () => {
    const { order, failures, reads, read } = fixture()
    const broken = { key: "broken", digest: "bearer", run: async () => { throw new Error("unreachable") } }
    reads.start("chatgpt", [broken, read("spent", false), read("room"), read("spare")])
    await settled()
    expect(order).toEqual(["spent", "room"])
    expect(failures).toEqual(["broken"])
  })

  it("reads the same bearer again only after two minutes, and a new one at once", async () => {
    const { order, reads, read } = fixture()
    for (const [after, digest] of [[0, "one"], [119_999, "one"], [119_999, "two"], [240_000, "two"]] as const) {
      setSystemTime(new Date(NOW + after))
      reads.start("chatgpt", [read(`${digest}@${after}`.split("@")[0]!, true, digest)].map(entry => ({ ...entry, key: "seat" })))
      await settled()
    }
    expect(order).toEqual(["one", "two", "two"])
  })

  it("runs one round per provider, and neither provider waits for the other", async () => {
    const { order, reads, read } = fixture()
    const held = Promise.withResolvers<boolean>()
    reads.start("claude", [{ key: "slow", digest: "bearer", run: () => held.promise }])
    reads.start("claude", [read("later")])
    reads.start("chatgpt", [read("seat")])
    await settled()
    expect(order).toEqual(["seat"])
    held.resolve(true)
    await settled()
    reads.start("claude", [read("later")])
    await settled()
    expect(order).toEqual(["seat", "later"])
  })
})
