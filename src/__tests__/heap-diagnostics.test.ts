import { test } from "bun:test"

for (const name of [
  "heap diagnostics require direct authenticated HTTP, never create a secret, and default to scalars",
  "cache counts rise with the sessions a passthrough request adds and expose no keys",
  "an explicitly enabled idle type walk returns counts and cools down the next request",
]) {
  test(name, () => {
    const fixture = `${import.meta.dir}/heap-diagnostics.fixture.ts`
    const child = Bun.spawnSync([process.execPath, "test", fixture, "-t", name], { timeout: 15_000 })
    if (child.exitCode !== 0) {
      throw new Error(`Heap fixture exited with ${child.exitCode} (signal ${child.signalCode})\n${child.stdout.toString()}${child.stderr.toString()}`)
    }
  }, 20_000)
}
