/**
 * The list of Claude models Meridian has no entry for: which spellings count
 * as one, when the executable is asked again, and what a decision does.
 */
import { beforeEach, describe, expect, it } from "bun:test"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { configPath } from "../configDir"
import { isClaudeModelId, normalizeClaudeModelId } from "../claudeModelId"
import { BUILTIN_MODEL_PRICING } from "../telemetry/pricing"
import { claudeModelEntry } from "../proxy/claudeModels"
import { createUnknownModels, forgetUnknownModelsForTests, type UnknownModels } from "../proxy/unknownModels"

const NEW = "claude-opus-9-9"
const FILE = configPath("unknown-models.json")

let version: string | null
/** What the executable answers per model; a model left out cannot be asked. */
let answers: Record<string, boolean>
let asked: string[]
let clock: number
let timers: Array<{ readonly callback: () => void; readonly at: number }>

function create(): UnknownModels {
  return createUnknownModels({
    knowledge: {
      version: async () => version,
      knows: async id => {
        asked.push(id)
        return version !== null && id in answers ? { version, known: answers[id]! } : null
      },
    },
    now: () => clock,
    later: (callback, ms) => {
      const timer = { callback, at: clock + ms }
      timers.push(timer)
      return () => { timers = timers.filter(other => other !== timer) }
    },
  })
}

/** Move the clock to the next timer and run it. */
async function nextTimer(models: UnknownModels): Promise<number> {
  const timer = timers.sort((a, b) => a.at - b.at).shift()!
  const waited = timer.at - clock
  clock = timer.at
  timer.callback()
  await models.idle()
  return waited
}

beforeEach(() => {
  rmSync(FILE, { force: true })
  forgetUnknownModelsForTests()
  version = "2.1.354"
  answers = { [NEW]: false }
  asked = []
  clock = 1_800_000_000_000
  timers = []
})

it("has an entry for every model it prices, and none for a mistyped or newer one", () => {
  const listed = (id: string) => claudeModelEntry(id)?.exact === true
  for (const id of Object.keys(BUILTIN_MODEL_PRICING).filter(id => id.startsWith("claude-"))) expect({ id, listed: listed(id) }).toEqual({ id, listed: true })
  for (const id of ["claude-opus-5-7", "claude-opus-5-60", "claude-opus-55", "claude-novel-1"]) expect({ id, listed: listed(id) }).toEqual({ id, listed: false })
  for (const id of ["<synthetic>", "gpt-6-sol", "opus", "claude-", "claude-opus 5"]) expect(isClaudeModelId(normalizeClaudeModelId(id))).toBe(false)
})

describe("the list", () => {
  it("holds a new model once, whatever its spelling, and no known one", async () => {
    const models = create()
    models.notice([`${NEW}-20270101`, NEW, "claude-opus-5-6", "claude-haiku-4-5-20251001", "<synthetic>"])
    models.notice([`${NEW}[1m]`])
    await models.idle()
    expect(await models.list()).toEqual({ sdkVersion: "2.1.354", models: [{ id: NEW, knownToSdk: false, firstSeenAt: 1_800_000_000_000, decision: null }] })
    expect(asked).toEqual([NEW])
    expect([NEW, `${NEW}[1m]`, "claude-opus-5-6", "claude-opus-55"].map(id => models.listed(id))).toEqual([true, true, false, false])
  })

  it("asks once per version and model, not per sighting or listing", async () => {
    const models = create()
    for (let i = 0; i < 5; i++) {
      models.notice([NEW])
      await models.idle()
      await models.list()
      await models.idle()
    }
    clock += 24 * 60 * 60_000
    models.notice([NEW])
    await models.idle()
    expect(asked).toEqual([NEW])
  })

  it("asks a new version about a no, never again about a yes", async () => {
    answers["claude-fable-9"] = true
    const models = create()
    models.notice([NEW, "claude-fable-9"])
    await models.idle()
    asked = []
    version = "2.1.400"
    expect((await models.list()).models.map(({ id, knownToSdk }) => [id, knownToSdk])).toEqual([[NEW, null], ["claude-fable-9", true]])
    await models.idle()
    expect(asked).toEqual([NEW])
    expect((await models.list()).models[0]).toMatchObject({ id: NEW, knownToSdk: false })
  })

  it("answers null while the executable cannot say, and tries again with growing pauses", async () => {
    answers = {}
    const models = create()
    models.notice([NEW])
    await models.idle()
    expect((await models.list()).models[0]!.knownToSdk).toBeNull()
    models.notice([NEW])
    await models.idle()
    expect(asked).toEqual([NEW])
    const pauses: number[] = []
    for (let i = 0; i < 7; i++) pauses.push(await nextTimer(models) / 60_000)
    expect(pauses).toEqual([1, 4, 16, 64, 256, 360, 360])
    expect(asked).toHaveLength(8)
    // One that cannot be answered holds up no other.
    answers["claude-fable-9"] = true
    models.notice(["claude-fable-9"])
    await models.idle()
    expect((await models.list()).models.at(-1)).toMatchObject({ id: "claude-fable-9", knownToSdk: true })
    expect(asked).toHaveLength(9)
  })

  it("starts no question without an executable and names no version", async () => {
    version = null
    const models = create()
    models.notice([NEW])
    await models.idle()
    expect(await models.list()).toMatchObject({ sdkVersion: "unknown", models: [{ id: NEW, knownToSdk: null }] })
    expect(asked).toEqual([])
    version = "2.1.354"
    await nextTimer(models)
    expect(asked).toEqual([NEW])
  })

  it("leaves no retry behind for a model that is off the list", async () => {
    answers = {}
    const models = create()
    models.notice([NEW, "claude-fable-9"])
    await models.idle()
    const { models: saved } = JSON.parse(readFileSync(FILE, "utf8"))
    writeFileSync(FILE, JSON.stringify({ models: { "claude-fable-9": saved["claude-fable-9"] } }))
    forgetUnknownModelsForTests()
    answers["claude-fable-9"] = true
    await nextTimer(models)
    expect((await models.list()).models).toMatchObject([{ id: "claude-fable-9", knownToSdk: true }])
    expect(timers).toEqual([])
  })

  it("starts no question for a model it could not save", async () => {
    const models = create()
    mkdirSync(FILE)
    try {
      models.notice([NEW])
      models.notice([NEW])
      await models.idle()
      expect(asked).toEqual([])
    } finally {
      rmSync(FILE, { recursive: true, force: true })
    }
    models.notice([NEW])
    await models.idle()
    expect(asked).toEqual([NEW])
  })

  it("asks nothing more once closed", async () => {
    answers = {}
    const models = create()
    models.notice([NEW])
    await models.close()
    expect(timers).toEqual([])
    models.notice(["claude-fable-9"])
    await models.idle()
    expect(asked).not.toContain("claude-fable-9")
  })
})

describe("a decision", () => {
  it("withholds every spelling of the model and nothing else, and survives a restart", async () => {
    const models = create()
    models.notice([NEW])
    await models.idle()
    expect(models.withheld(NEW)).toBe(false)
    expect(models.decide(`${NEW}[1m]`, "withhold")).toEqual({ id: NEW, knownToSdk: false, firstSeenAt: clock, decision: "withhold", decidedAt: clock })
    forgetUnknownModelsForTests()
    const restarted = create()
    for (const spelling of [NEW, `${NEW}-20270101`, `anthropic/${NEW}`]) expect(restarted.withheld(spelling)).toBe(true)
    for (const other of ["claude-opus-5-6", "claude-opus-9", "gpt-6-sol"]) expect(restarted.withheld(other)).toBe(false)
    expect(restarted.decide(NEW, "use")).toMatchObject({ decision: "use" })
    expect(restarted.withheld(NEW)).toBe(false)
  })

  it("is refused for a model that is not listed or that the executable knows", async () => {
    answers["claude-fable-9"] = true
    const models = create()
    models.notice(["claude-fable-9"])
    await models.idle()
    expect(models.decide(NEW, "withhold")).toBe("not_listed")
    expect(models.decide("claude-opus-5-6", "withhold")).toBe("not_listed")
    expect(models.decide("claude-fable-9", "withhold")).toBe("known_to_sdk")
    expect(models.withheld("claude-fable-9")).toBe(false)
  })

  it("to withhold ends once a new executable knows the model", async () => {
    const models = create()
    models.notice([NEW])
    await models.idle()
    models.decide(NEW, "withhold")
    version = "2.1.400"
    answers[NEW] = true
    models.ask()
    await models.idle()
    expect(models.withheld(NEW)).toBe(false)
    expect(await models.list()).toEqual({ sdkVersion: "2.1.400", models: [{ id: NEW, knownToSdk: true, firstSeenAt: clock, decision: null }] })
  })

  it("taken while the question runs is kept", async () => {
    let answer!: () => void
    const held = new Promise<void>(resolve => { answer = resolve })
    const models = createUnknownModels({ knowledge: {
      version: async () => "2.1.354",
      knows: async () => { await held; return { version: "2.1.354", known: false } },
    } })
    models.notice([NEW])
    models.decide(NEW, "withhold")
    answer()
    await models.idle()
    expect(models.withheld(NEW)).toBe(true)
    expect(existsSync(FILE)).toBe(true)
    expect(JSON.parse(readFileSync(FILE, "utf8")).models[NEW]).toMatchObject({ decision: "withhold", answer: { version: "2.1.354", known: false } })
  })
})
