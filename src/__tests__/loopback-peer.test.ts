import { describe, expect, it } from "bun:test"
import { isLoopbackPeer } from "../proxy/inflight"

describe("isLoopbackPeer forwarding header names", () => {
  it.each([
    ["X-Forwarded-Proto", "https"],
    ["X-fOrWaRdEd-Example", ""],
  ])("refuses a loopback peer with %s even if the value is empty", (name, value) => {
    expect(isLoopbackPeer("127.0.0.1", new Headers([[name, value]]))).toBe(false)
  })

  it("accepts loopback when similar header names do not start with X-Forwarded-", () => {
    const headers = new Headers({ "X-Forwarded": "", "X-Example-X-Forwarded-Proto": "https" })
    expect(isLoopbackPeer("127.0.0.1", headers)).toBe(true)
  })
})
