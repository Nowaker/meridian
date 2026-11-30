import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const item = { service: "fixture service", account: "fixture account" }

test("the bundled inspector fails closed when its metadata helper cannot be used", async () => {
  const root = await mkdtemp(join(tmpdir(), "meridian-metadata-wrapper-"))
  try {
    const entry = fileURLToPath(new URL("../proxy/macosCredentialInspection.ts", import.meta.url))
    await Bun.build({ entrypoints: [entry], outdir: root, target: "node" })
    const url = pathToFileURL(join(root, "macosCredentialInspection.js"))
    const { inspectMacosCredential }: typeof import("../proxy/macosCredentialInspection") = await import(url.href)
    if (process.platform === "darwin") {
      expect(await inspectMacosCredential(item)).toBe("unavailable")
    }
    const nativeDir = join(root, "native")
    const helper = join(nativeDir, "meridian-macos-credential-inspection")
    await mkdir(nativeDir)
    await writeFile(helper, "#!/bin/sh\nprintf 'apple-tool\\n'\n", { mode: 0o700 })
    expect(await inspectMacosCredential(item)).toBe(process.platform === "darwin" ? "apple-tool" : "unavailable")
    if (process.platform === "darwin") {
      await writeFile(helper, "#!/bin/sh\nprintf 'apple-tool\\nextra\\n'\n")
      expect(await inspectMacosCredential(item)).toBe("unavailable")
      await writeFile(helper, "#!/bin/sh\nprintf 'apple-tool\\n'\nexit 1\n")
      expect(await inspectMacosCredential(item)).toBe("unavailable")
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
