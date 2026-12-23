/**
 * The real bundled CLI behind the real Agent SDK, against a local fake API
 * (fixtures/tool-notice-cli.ts, in a child so the suite's SDK mocks cannot
 * reach it). The resumed session's own deferred-tools note stays at turn 1;
 * the tool notice in each turn's input carries what changed, and ToolSearch
 * loads every tool it names as added.
 */
import { describe, expect, it } from "bun:test"
import { existsSync } from "node:fs"
import { join } from "node:path"

const cli = join(import.meta.dir, "../../node_modules/@anthropic-ai/claude-code/bin/claude.exe")

describe("tool notice with the real bundled CLI", () => {
  it("keeps a resumed model's tool knowledge current: A,B -> +C -> -B -> A,B -> A,D (none deferred) -> A,B,C", () => {
    if (!existsSync(cli)) return
    const child = Bun.spawnSync({
      cmd: [process.execPath, join(import.meta.dir, "fixtures/tool-notice-cli.ts")],
      cwd: join(import.meta.dir, "../.."), stdout: "pipe", stderr: "pipe", env: { ...process.env },
    })
    expect(child.exitCode, child.stderr.toString()).toBe(0)
    const turns = child.stdout.toString().trim().split("\n").map(line => JSON.parse(line))
    expect(turns.map(turn => ({ resumed: turn.resumed, deferredNote: turn.deferredNote, loaded: turn.loaded }))).toEqual([
      { resumed: false, deferredNote: ["beta"], loaded: ["alpha"] },
      // What the CLI restores on resume: turn 1's note and tool list.
      { resumed: true, deferredNote: ["beta"], loaded: ["alpha"] },
      { resumed: true, deferredNote: ["beta"], loaded: ["alpha"] },
      { resumed: true, deferredNote: ["beta"], loaded: ["alpha"] },
      // Nothing deferred: the tool list is live, the recorded note is not.
      { resumed: true, deferredNote: ["beta"], loaded: ["alpha", "delta"] },
      // Tool search again: delta, gone since, is still declared.
      { resumed: true, deferredNote: ["beta"], loaded: ["alpha", "delta"] },
    ])
    expect(turns[4].requestTools).toEqual(["alpha", "delta"])
    expect(turns.map(turn => ({ added: turn.added, removed: turn.removed, told: turn.told, reminder: turn.reminderInRequest, found: turn.toolSearchFound }))).toEqual([
      { added: [], removed: [], told: ["alpha", "beta"], reminder: false, found: [] },
      { added: ["gamma"], removed: [], told: ["alpha", "beta", "gamma"], reminder: true, found: ["gamma"] },
      { added: [], removed: ["beta"], told: ["alpha", "gamma"], reminder: true, found: [] },
      { added: ["beta"], removed: ["gamma"], told: ["alpha", "beta"], reminder: true, found: ["beta"] },
      { added: [], removed: ["beta"], told: ["alpha", "delta"], reminder: true, found: [] },
      { added: ["beta", "gamma"], removed: ["delta"], told: ["alpha", "beta", "gamma"], reminder: true, found: ["beta", "gamma"] },
    ])
  }, 180_000)
})
