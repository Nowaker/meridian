/**
 * Which Meridian refused a request: a fleet runs several (one per machine, and
 * a dev beside the main one), and a client that parks on a refusal has to be
 * able to say which of them it was.
 */
import { describe, expect, it } from "bun:test"
import { decidedByNote, refusalOrigin } from "../proxy/refusalOrigin"
import {
  noEligibleProfilesResponse,
  profileExcludedResponse,
  profileHasCvpResponse,
  profileHeldResponse,
  profileNoCvpResponse,
} from "../proxy/routingExclusionRuntime"
import { noRoutableAccountError } from "../proxy/profileHealth"
import { chatGptNoRoutableResponse } from "../proxy/chatgpt/routeRefusal"

const ORIGIN = { machine: "m4max", instance: "dev", port: 3457 }
const NOTE = "(decided by Meridian dev on m4max, port 3457)"

describe("refusalOrigin", () => {
  it("names the machine and instance the launcher set, and the port", () => {
    expect(refusalOrigin(3457, { MERIDIAN_MACHINE: "m4max", MERIDIAN_INSTANCE: "dev" }, "nwkr-m4max.local"))
      .toEqual(ORIGIN)
  })

  it("falls back to the OS hostname and no instance when the launcher set neither", () => {
    expect(refusalOrigin(3456, {}, "nwkr-m4max.local"))
      .toEqual({ machine: "nwkr-m4max.local", instance: null, port: 3456 })
  })

  it("ignores blank names and an unbound port", () => {
    expect(refusalOrigin(0, { MERIDIAN_MACHINE: " ", MERIDIAN_INSTANCE: "" }, "host"))
      .toEqual({ machine: "host", instance: null, port: null })
    expect(refusalOrigin(undefined, {}, "host").port).toBeNull()
  })

  it("says it in words, leaving out what is unknown", () => {
    expect(decidedByNote(ORIGIN)).toBe(NOTE)
    expect(decidedByNote({ machine: "mini", instance: null, port: 3456 })).toBe("(decided by Meridian on mini, port 3456)")
    expect(decidedByNote({ machine: "mini", instance: "main", port: null })).toBe("(decided by Meridian main on mini)")
  })
})

type ErrorBody = { error: { type: string; message: string; decided_by?: unknown } }

describe("every refusal names the Meridian that decided it", () => {
  const cases: Array<[string, () => Response]> = [
    ["profile_excluded", () => profileExcludedResponse("work", ORIGIN)],
    ["profile_held", () => profileHeldResponse("work", ORIGIN)],
    ["no_eligible_profiles", () => noEligibleProfilesResponse(ORIGIN)],
    ["profile_no_cvp", () => profileNoCvpResponse("work", "claude-opus-5-5", ORIGIN)],
    ["profile_has_cvp", () => profileHasCvpResponse("work", ORIGIN)],
  ]
  for (const [type, build] of cases) {
    it(type, async () => {
      const body = await build().json() as ErrorBody
      expect(body.error.type).toBe(type)
      expect(body.error.decided_by).toEqual(ORIGIN)
      expect(body.error.message.endsWith(` ${NOTE}`)).toBe(true)
    })
  }

  it("no_routable_account keeps the incident as the message's last token", () => {
    const error = noRoutableAccountError({
      summary: "every profile is excluded from work routing", incidentId: "inc_1_1", requestId: "req", profiles: [], decidedBy: ORIGIN,
    })
    expect(error.decided_by).toEqual(ORIGIN)
    expect(error.message).toBe(`No routable Claude account: every profile is excluded from work routing ${NOTE} (incident inc_1_1)`)
  })

  it("ChatGPT no_routable_account", async () => {
    const body = await chatGptNoRoutableResponse({ requestId: "req", profiles: [], now: 0, decidedBy: ORIGIN }).json() as ErrorBody
    expect(body.error.decided_by).toEqual(ORIGIN)
    expect(body.error.message.endsWith(` ${NOTE}`)).toBe(true)
  })
})
