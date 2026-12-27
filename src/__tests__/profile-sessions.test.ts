/** The session lines of a Claude card: `telemetry/profileSessions.ts`. */
import { describe, expect, it } from "bun:test"
import { profileSessionsJs, sessionsFacts, type AccountSessions } from "../telemetry/profileSessions"

const NOW = 1_800_000_000_000
const account: AccountSessions = {
  residents: [{ key: "opencode:a", context: 612_000, lastAt: NOW - 60_000 }, { key: "opencode:b", context: 90_000, lastAt: NOW - 3 * 3_600_000 }],
  windows: [
    { window: "five_hour", capacity: 80, used: 40, committed: 20, free: 17.6, proven: true },
    { window: "seven_day", capacity: 740, used: 100, committed: 20, free: 600, proven: true },
  ],
  last24h: { units: 1000, movedUnits: 3, coldUnits: 120 },
}

describe("sessionsFacts", () => {
  it("names the tightest window and keeps moves apart from pauses", () => {
    expect(sessionsFacts(account, NOW).map(f => [f.label, f.value])).toEqual([
      ["Sessions", "2 (1 in the last hour) \u00b7 25% of its five hours set aside, 22% free"],
      ["Reread, 24 h", "0.3% after moves \u00b7 12% after a pause"],
    ])
    expect(sessionsFacts(account, NOW)[0]!.title).toContain("opencode:a: 612k tokens")
  })

  it("says when nothing is free or no reading proves it, and nothing without data", () => {
    const full: AccountSessions = { residents: [], windows: [{ ...account.windows[0]!, free: -5, proven: false }], last24h: { units: 0, movedUnits: 0, coldUnits: 0 } }
    expect(sessionsFacts(full, NOW).map(f => f.value)).toEqual(["0 \u00b7 25% of its five hours set aside, nothing free (no recent reading)"])
    expect(sessionsFacts(null, NOW)).toEqual([])
  })

  it("runs in the page as it does here", () => {
    const inPage = new Function("account", "now", `${profileSessionsJs}; return meridianSessionsFacts(account, now)`)
    expect(inPage(account, NOW)).toEqual(sessionsFacts(account, NOW))
  })
})
