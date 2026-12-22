import { describe, expect, test } from "bun:test"
import { createMacosCredentialCache, type MacosCredentialRead } from "../proxy/macosCredentialCache"

const MINUTE = 60_000
const unavailable = { kind: "unavailable" } as const

type Value = { nested: { revision: number } }
type Read = MacosCredentialRead<Value>

function available(revision: number): { readonly kind: "available"; readonly value: Value } {
  return { kind: "available", value: { nested: { revision } } }
}

function fixture(initial: Read) {
  let now = 0
  let result = Promise.resolve(initial)
  let signalRead: (() => void) | undefined
  let reads = 0
  const cache = createMacosCredentialCache({
    now: () => now,
    read: () => {
      reads++
      signalRead?.()
      signalRead = undefined
      return result
    },
  })
  return {
    cache,
    advance: (ms: number) => { now += ms },
    resolve: (value: Read) => { result = Promise.resolve(value) },
    defer: () => {
      const pending = Promise.withResolvers<Read>()
      const started = Promise.withResolvers<void>()
      result = pending.promise
      signalRead = started.resolve
      return { started: started.promise, finish: pending.resolve }
    },
    readCount: () => reads,
  }
}

describe("macOS credential read cache", () => {
  test("coalesces concurrent denied reads and suppresses repeats for five minutes from failure", async () => {
    const { cache, advance, defer, readCount } = fixture(available(1))
    const { started, finish } = defer()
    const first = cache.read()
    const second = cache.readAuthoritative()
    await started
    advance(25)
    finish(unavailable)

    expect(await Promise.all([first, second])).toEqual([unavailable, unavailable])
    advance(5 * MINUTE - 1)
    expect(await cache.read()).toEqual(unavailable)
    expect(await cache.readAuthoritative()).toEqual(unavailable)
    expect(readCount()).toBe(1)
  })

  test("retries at the exponential backoff boundaries and caps repeated failures at an hour", async () => {
    const { cache, advance, readCount } = fixture(unavailable)
    await cache.read()

    for (const [index, wait] of [5, 10, 20, 40, 60, 60].entries()) {
      advance(wait * MINUTE - 1)
      await cache.readAuthoritative()
      expect(readCount()).toBe(index + 1)
      advance(1)
      expect(await cache.read()).toEqual(unavailable)
      expect(readCount()).toBe(index + 2)
    }
  })

  test("resumes after backoff and starts the next failure at five minutes", async () => {
    const { cache, advance, resolve, readCount } = fixture(unavailable)
    await cache.read()
    advance(5 * MINUTE)
    await cache.read()
    resolve(available(3))
    advance(10 * MINUTE)

    expect(await cache.read()).toEqual(available(3))
    resolve(unavailable)
    expect(await cache.readAuthoritative()).toEqual(unavailable)
    resolve(available(4))
    advance(5 * MINUTE)
    expect(await cache.read()).toEqual(available(4))
    expect(readCount()).toBe(5)
  })

  test("detaches nested values from the transport and from every concurrent reader", async () => {
    const value = { nested: { revision: 1 } }
    const { cache, readCount } = fixture({ kind: "available", value })
    const [first, second] = await Promise.all([cache.read(), cache.read()])
    if (first.kind !== "available") throw new Error("initial read did not return a value")

    first.value.nested.revision = 2
    value.nested.revision = 3

    expect(second).toEqual(available(1))
    expect(await cache.read()).toEqual(available(1))
    expect(readCount()).toBe(1)
  })

  test("serves a positive read for five minutes, then reads the Keychain again", async () => {
    const { cache, advance, resolve, readCount } = fixture(available(1))
    await cache.read()
    resolve(available(2))

    advance(5 * MINUTE - 1)
    expect(await cache.read()).toEqual(available(1))
    advance(1)
    expect(await cache.read()).toEqual(available(2))
    expect(readCount()).toBe(2)
  })

  test("keeps a read only until fifteen minutes before its access token expires, then re-reads every thirty seconds", async () => {
    let wall = 1_000_000
    let now = 0
    let expiresAt = wall + 18 * MINUTE
    let reads = 0
    const cache = createMacosCredentialCache<{ expiresAt: number }>({
      now: () => now,
      wallNow: () => wall,
      expiresAt: value => value.expiresAt,
      read: async () => { reads++; return { kind: "available", value: { expiresAt } } },
    })
    const advance = (ms: number) => { now += ms; wall += ms }

    await cache.read()
    advance(3 * MINUTE - 1)
    await cache.read()
    expect(reads).toBe(1)
    advance(1)
    await cache.read()
    expect(reads).toBe(2)
    advance(30_000 - 1)
    await cache.read()
    expect(reads).toBe(2)
    advance(1)
    expiresAt = wall + 8 * 60 * MINUTE
    expect(await cache.read()).toEqual({ kind: "available", value: { expiresAt } })
    expect(reads).toBe(3)
    advance(5 * MINUTE - 1)
    await cache.read()
    expect(reads).toBe(3)
  })

  test("a token expired more than five minutes ago, as a dead login keeps it, goes back to the five-minute cache", async () => {
    let now = 0
    let wall = 10 * MINUTE
    let reads = 0
    const cache = createMacosCredentialCache<{ expiresAt: number }>({
      now: () => now,
      wallNow: () => wall,
      expiresAt: value => value.expiresAt,
      read: async () => { reads++; return { kind: "available", value: { expiresAt: 6 * MINUTE } } },
    })
    await cache.read()
    now += 30_000
    wall += 30_000
    await cache.read()
    expect(reads).toBe(2)
    now += 4 * MINUTE
    wall += 4 * MINUTE
    await cache.read()
    expect(reads).toBe(3)
    now += 5 * MINUTE - 1
    wall += 5 * MINUTE - 1
    await cache.read()
    expect(reads).toBe(3)
  })

  test("a value without an access-token expiry keeps the five-minute cache", async () => {
    let now = 0
    let reads = 0
    const cache = createMacosCredentialCache<{ expiresAt?: number }>({
      now: () => now,
      wallNow: () => 0,
      expiresAt: value => value.expiresAt,
      read: async () => { reads++; return { kind: "available", value: {} } },
    })
    await cache.read()
    now += 5 * MINUTE - 1
    await cache.read()
    expect(reads).toBe(1)
  })

  test("bypasses a warm cache for authoritative reads and publishes the fresh value", async () => {
    const { cache, resolve, readCount } = fixture(available(1))
    await cache.read()
    resolve(available(2))

    expect(await cache.readAuthoritative()).toEqual(available(2))
    expect(await cache.read()).toEqual(available(2))
    expect(readCount()).toBe(2)
  })

  test("does not return an older cached value when an authoritative read fails", async () => {
    const { cache, defer, readCount } = fixture(available(1))
    await cache.read()
    const { started, finish } = defer()

    const fresh = cache.readAuthoritative()
    await started
    const ordinary = cache.read()
    finish(unavailable)

    expect(await Promise.all([fresh, ordinary])).toEqual([unavailable, unavailable])
    expect(await cache.read()).toEqual(unavailable)
    expect(await cache.readAuthoritative()).toEqual(unavailable)
    expect(readCount()).toBe(2)
  })

  test("a failed read keeps serving ordinary readers the last value while its access token is unexpired", async () => {
    let now = 0
    let wall = 0
    let result: MacosCredentialRead<{ expiresAt: number }> = { kind: "available", value: { expiresAt: 20 * MINUTE } }
    const cache = createMacosCredentialCache<{ expiresAt: number }>({
      now: () => now,
      wallNow: () => wall,
      expiresAt: value => value.expiresAt,
      read: async () => result,
    })
    await cache.read()
    result = unavailable

    expect(await cache.readAuthoritative()).toEqual(unavailable)
    expect(await cache.read()).toEqual({ kind: "available", value: { expiresAt: 20 * MINUTE } })
    expect(await cache.readAuthoritative()).toEqual(unavailable)
    now += 5 * MINUTE
    wall += 5 * MINUTE
    expect(await cache.read()).toEqual({ kind: "available", value: { expiresAt: 20 * MINUTE } })
    now += 15 * MINUTE
    wall += 15 * MINUTE
    expect(await cache.read()).toEqual(unavailable)
  })

  test("turns a rejected transport read into unavailable without a repeat attempt", async () => {
    const cache = createMacosCredentialCache({ now: () => 0, read })
    let reads = 0
    async function read(): Promise<Read> {
      reads++
      throw new Error("synthetic transport rejection")
    }

    expect(await cache.readAuthoritative()).toEqual(unavailable)
    expect(await cache.read()).toEqual(unavailable)
    expect(reads).toBe(1)
  })

  test("an older successful read cannot supersede a confirmed write", async () => {
    const { cache, defer, readCount } = fixture(available(1))
    const { started, finish } = defer()
    const old = cache.readAuthoritative()
    await started
    const written = { nested: { revision: 2 } }

    cache.markWritten(written)
    written.nested.revision = 3
    finish(available(1))

    expect(await old).toEqual(unavailable)
    expect(await cache.read()).toEqual(available(2))
    expect(readCount()).toBe(1)
  })

  test("invalidation detaches pending reads so an old failure cannot impose backoff", async () => {
    const { cache, defer, readCount } = fixture(available(1))
    const older = defer()
    const old = cache.read()
    await older.started

    cache.invalidate()
    const newer = defer()
    const current = cache.readAuthoritative()
    await newer.started
    older.finish(unavailable)
    expect(await old).toEqual(unavailable)
    const joined = cache.read()
    newer.finish(available(2))

    expect(await Promise.all([current, joined])).toEqual([available(2), available(2)])
    expect(await cache.read()).toEqual(available(2))
    expect(readCount()).toBe(2)
  })

  test("a confirmed write or explicit invalidation clears existing backoff", async () => {
    const { cache, resolve } = fixture(unavailable)
    await cache.read()
    resolve(available(2))

    cache.markWritten(available(2).value)
    expect(await cache.readAuthoritative()).toEqual(available(2))
    resolve(unavailable)
    await cache.readAuthoritative()
    resolve(available(3))

    cache.invalidate()
    expect(await cache.readAuthoritative()).toEqual(available(3))
  })
})
