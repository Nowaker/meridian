import { spawnSync } from "node:child_process"
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs"
import { isAbsolute, resolve } from "node:path"
import { createRequire } from "node:module"
import { buildStore, certifyBuild, type BuildManifest } from "../src/proxy/buildArtifacts"
import { NO_DEADLINE } from "../src/proxy/buildFingerprint"
import { BuildProvenanceError, snapshotSource } from "../src/proxy/buildSnapshot"

const root = resolve(import.meta.dir, "..")
function run(command: string, args: readonly string[]): void {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit" })
  if (result.status !== 0) throw new BuildProvenanceError("gate")
}

function buildMacosCredentialInspector(): void {
  if (process.platform !== "darwin") return

  const compiler = process.env.MERIDIAN_MACOS_INSPECTOR_CC
  if (compiler !== undefined && !isAbsolute(compiler)) {
    console.error("MERIDIAN_MACOS_INSPECTOR_CC must be an absolute path to a macOS Clang compiler.")
    throw new BuildProvenanceError("gate")
  }

  const name = "meridian-macos-credential-inspection"
  const nativeDir = resolve(root, "dist/native")
  const stagingDir = mkdtempSync(resolve(root, "dist/.native-"))
  try {
    const stagedBinary = resolve(stagingDir, name)
    const args = ["-Wall", "-Wextra", "-Werror", "-Wno-deprecated-declarations", "-fobjc-arc",
      "-framework", "Foundation", "-framework", "Security", "src/proxy/macosCredentialInspection.m", "-o", stagedBinary]
    const result = spawnSync(compiler ?? "/usr/bin/xcrun", compiler === undefined
      ? ["--sdk", "macosx", "clang", "-arch", "arm64", "-arch", "x86_64", "-mmacosx-version-min=11.0", ...args]
      : args, { cwd: root, stdio: "inherit" })
    if (result.status !== 0) {
      const reason = result.error?.message ?? result.signal ?? `exit ${result.status}`
      const toolchain = compiler === undefined ? "Check the Xcode Command Line Tools and macOS SDK (xcode-select -p)." : "Check the configured Clang compiler and macOS SDK."
      console.error(`Could not build ${name}: ${reason}. ${toolchain}`)
      throw new BuildProvenanceError("gate")
    }
    accessSync(stagedBinary, constants.X_OK)
    mkdirSync(nativeDir, { recursive: true })
    renameSync(stagedBinary, resolve(nativeDir, name))
  } finally {
    rmSync(stagingDir, { recursive: true, force: true })
  }
}

function build(identity?: BuildManifest["build"]): void {
  const common = ["--target", "node", "--splitting", "--external", "@anthropic-ai/claude-agent-sdk", "--external", "jsonc-parser", "--entry-naming", "[name].js"]
  run("bun", ["build", "bin/cli.ts", "bin/session-bookkeeping.ts", "src/proxy/server.ts", "plugin/meridian-v2.ts", "--outdir", "dist", ...common, "--external", "libsql", ...(identity ? ["--define", `MERIDIAN_ARTIFACT_IDENTITY=${JSON.stringify(identity)}`] : [])])
  run("bun", ["build", "src/proxy/buildObservationWorker.ts", "src/proxy/session/storeWriterWorker.ts", "--outdir", "dist", ...common])
  run("bun", ["build", "plugin/meridian/index.js", "--outdir", "dist/meridian", ...common])
  run("bun", ["build", "plugin/meridian-v2/index.js", "--outdir", "dist/meridian-v2", ...common])
  run("node", ["scripts/package-opencode-plugins.mjs"])
  run("node", [createRequire(import.meta.url).resolve("typescript/bin/tsc"), "-p", "tsconfig.build.json"])
  run("node", ["scripts/fix-bun-exports.mjs"])
  for (const entry of ["cli.js", "server.js", "buildObservationWorker.js", "storeWriterWorker.js", "meridian-v2.js", "meridian/index.js", "meridian-v2/index.js"]) run("node", ["--check", `dist/${entry}`])
  if (!existsSync(resolve(root, "dist/proxy/server.d.ts"))) throw new BuildProvenanceError("gate")
  buildMacosCredentialInspector()
}

export function canCertifyBuild(directory: string): boolean {
  if (!existsSync(resolve(directory, ".git"))) return false
  try {
    buildStore(directory, NO_DEADLINE)
    snapshotSource(directory, NO_DEADLINE)
    return true
  } catch (error) {
    if (error instanceof BuildProvenanceError && error.reason === "git") return false
    throw error
  }
}

if (import.meta.main) {
  if (canCertifyBuild(root)) {
    const manifest = certifyBuild(root, build)
    console.log(`Certified local build ${manifest.build.counter} (${manifest.build.attemptId})`)
  } else {
    console.warn("Local Git provenance unavailable; building uncertified archive")
    rmSync(resolve(root, "dist"), { recursive: true, force: true })
    build()
    console.log("Built source archive without local Git provenance")
  }
}
