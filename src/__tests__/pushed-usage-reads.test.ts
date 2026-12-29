import { afterEach, describe, expect, it, setSystemTime } from "bun:test"
import { PushedUsageReads, settledWithin } from "../proxy/pushedUsageReads"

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

  describe("for a refused turn", () => {
    const held = () => {
      setSystemTime(new Date(NOW))
      const order: string[] = []
      const open = new Map<string, () => void>()
      const reads = new PushedUsageReads(() => {})
      const read = (key: string, digest = "bearer", enough = true) => ({ key, digest, run: async () => {
        order.push(`${key}:${digest}`)
        await new Promise<void>(resolve => { open.set(key, () => { open.delete(key); resolve() }) })
        return enough
      } })
      const answer = async (key: string) => { open.get(key)!(); await settled() }
      return { order, open, reads, read, answer }
    }
    const isSettled = async (work: Promise<unknown>) => { let done = false; void work.then(() => { done = true }); await settled(); return done }

    it("reads all of them, four at once", async () => {
      const { open, reads, read, answer } = held()
      const all = reads.readAll(["a", "b", "c", "d", "e", "f"].map(key => read(key)))
      expect([...open.keys()]).toEqual(["a", "b", "c", "d"])
      await answer("b")
      expect([...open.keys()]).toEqual(["a", "c", "d", "e"])
      for (const key of ["a", "c", "d", "e"]) await answer(key)
      expect(await isSettled(all)).toBe(false)
      await answer("f")
      expect(await isSettled(all)).toBe(true)
    })

    it("shares what is already being read, by another turn or by a round, and leaves a round's next account to it", async () => {
      const { order, reads, read, answer } = held()
      reads.start("chatgpt", [read("a", "bearer", false), read("b")])
      const [one, other] = [reads.readAll([read("a"), read("b")]), reads.readAll([read("b")])]
      expect(order).toEqual(["a:bearer", "b:bearer"])
      await answer("b")
      expect([await isSettled(one), await isSettled(other)]).toEqual([false, true])
      await answer("a")
      expect(await isSettled(one)).toBe(true)
      // The round went on past "a" and found "b" read.
      expect(order).toEqual(["a:bearer", "b:bearer"])
    })

    it("reads an access again only after two minutes, but a new one at once", async () => {
      const { order, reads, read, answer } = held()
      const first = reads.readAll([read("a")])
      const renewed = reads.readAll([read("a", "renewed")])
      expect(order).toEqual(["a:bearer", "a:renewed"])
      await answer("a")
      void first; void renewed
      setSystemTime(new Date(NOW + 119_999))
      expect(await isSettled(reads.readAll([read("a", "renewed")]))).toBe(true)
      expect(order).toHaveLength(2)
    })

    it("says when the reading it would wait for began: a queued one is still to begin, one too recent never comes", async () => {
      const { reads, read, answer } = held()
      expect(reads.startOf(read("a"))).toBe(NOW)
      void reads.readAll(["a", "b", "c", "d", "e"].map(key => read(key)))
      setSystemTime(new Date(NOW + 500))
      expect(reads.startOf(read("a"))).toBe(NOW)
      expect(reads.startOf(read("e"))).toBe(Number.POSITIVE_INFINITY)
      await answer("a")
      expect(reads.startOf(read("a"))).toBeUndefined()
      expect(reads.startOf(read("e"))).toBe(NOW + 500)
    })

    describe("and an access read before its account's 429", () => {
      const LIMITED = NOW + 30_000
      const limited = <T extends { key: string }>(read: T, more: { limitedAt?: number; heldOff?: () => boolean } = {}) => ({ ...read, limitedAt: LIMITED, ...more })
      const readBefore = async () => {
        const all = held()
        void all.reads.readAll([all.read("a")])
        await all.answer("a")
        setSystemTime(new Date(LIMITED + 10))
        return all
      }

      it("is read once more, which counts for the two minutes after it", async () => {
        const { order, reads, read, answer } = await readBefore()
        const a = limited(read("a"))
        expect(reads.startOf(a)).toBe(LIMITED + 10)
        const turns = [reads.readAll([a]), reads.readAll([a])]
        expect(order).toHaveLength(2)
        await answer("a")
        expect(await isSettled(Promise.all(turns))).toBe(true)
        setSystemTime(new Date(LIMITED + 120_009))
        expect(reads.startOf(a)).toBeUndefined()
        void reads.readAll([a])
        reads.start("chatgpt", [a])
        expect(order).toHaveLength(2)
        setSystemTime(new Date(LIMITED + 120_010))
        reads.start("chatgpt", [a])
        expect(order).toHaveLength(3)
      })

      it("is not read for a round", async () => {
        const { order, reads, read } = await readBefore()
        reads.start("chatgpt", [limited(read("a"))])
        expect(order).toHaveLength(1)
      })

      it("is not read while the endpoint holds it off, and keeps its reading for when that ends", async () => {
        const { order, reads, read } = await readBefore()
        let off = true
        const a = limited(read("a"), { heldOff: () => off })
        expect(reads.startOf(a)).toBeUndefined()
        expect(await isSettled(reads.readAll([a]))).toBe(true)
        expect(order).toHaveLength(1)
        off = false
        expect(reads.startOf(a)).toBe(LIMITED + 10)
        void reads.readAll([a])
        expect(order).toHaveLength(2)
      })

      it.each(["reads", "is held off", "is replaced"] as const)("waits for a running reading to end, then %s", async then => {
        const { order, reads, read, answer } = held()
        reads.start("chatgpt", [read("a")])
        setSystemTime(new Date(LIMITED + 10))
        let off = false
        const a = limited(read("a"), { heldOff: () => off })
        expect(reads.startOf(a)).toBe(Number.POSITIVE_INFINITY)
        const turns = [reads.readAll([a]), reads.readAll([a])]
        expect(reads.startOf(a)).toBe(Number.POSITIVE_INFINITY)
        expect(order).toEqual(["a:bearer"])
        if (then === "is held off") off = true
        if (then === "is replaced") {
          const first = [...order]
          void reads.readAll([{ ...read("b", "newer"), key: "a" }])
          expect(order).toEqual([...first, "b:newer"])
        }
        await answer("a")
        if (then === "reads") {
          expect(order).toEqual(["a:bearer", "a:bearer"])
          // A turn that comes only now shares it too.
          expect(reads.startOf(a)).toBe(LIMITED + 10)
          turns.push(reads.readAll([a]))
          expect(await isSettled(Promise.any(turns))).toBe(false)
          await answer("a")
        }
        expect(await isSettled(Promise.all(turns))).toBe(true)
        expect(order.filter(entry => entry === "a:bearer")).toHaveLength(then === "reads" ? 2 : 1)
        off = false
        expect(reads.startOf(a)).toBe(then === "reads" ? undefined : LIMITED + 10)
      })
    })

    it("waits no longer than its work, and goes on after a failure of it", async () => {
      const never = new AbortController().signal
      await settledWithin(Promise.reject(new Error("unread")), 60_000, never)
      await settledWithin(Promise.resolve(), 60_000, never)
      await settledWithin(new Promise(() => {}), 60_000, AbortSignal.abort())
    })
  })
})
