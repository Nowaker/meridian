// Runs one part of `npm test`: bulk-N is its first step split over 8 runners,
// solo-N its other steps, each in a process of its own as in the script.
// A red file is run again by itself, and both results are printed.
import { spawnSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs"

const BULK = 8, SOLO = 2
const [kind, n] = process.argv[2].split("-")
const steps = JSON.parse(readFileSync("package.json", "utf8")).scripts.test.split(" && ")
const sh = command => spawnSync("bash", ["-c", command], { stdio: "inherit" }).status ?? 1

if (kind === "solo") {
  const mine = steps.slice(1).filter((_, i) => i % SOLO === Number(n) - 1)
  if (mine.length === 0) throw new Error("no steps")
  const red = mine.filter(step => { console.log(`\n### ${step}`); return sh(step) !== 0 })
  const alone = red.filter(step => { console.log(`\n### AGAIN ${step}`); return sh(step) !== 0 })
  console.log(`\nRESULT steps ${mine.length}, red ${red.length}, red twice ${alone.length}`)
  for (const step of red) console.log(`${alone.includes(step) ? "RED TWICE" : "RED ONCE"} ${step}`)
  process.exit(alone.length ? 1 : 0)
}

const ignored = [...steps[0].matchAll(/--path-ignore-patterns '\*\*\/\*(.+?)\*'/g)].map(m => m[1])
const flags = [...steps[0].matchAll(/--path-ignore-patterns/g)].length
if (ignored.length !== flags) throw new Error(`understood ${ignored.length} of ${flags} ignore patterns`)
const all = readdirSync("src/__tests__", { recursive: true }).map(f => f.replaceAll("\\", "/"))
  .filter(f => /[._](test|spec)\.[cm]?[jt]sx?$/.test(f) && !ignored.some(p => f.split("/").at(-1).includes(p))).sort()
const files = all.filter((_, i) => i % BULK === Number(n) - 1).map(f => `./src/__tests__/${f}`)
console.log(`${files.length} of ${all.length} files`)
const timeout = /--timeout (\d+)/.exec(steps[0])?.[1] ?? "30000"
const run = list => {
  rmSync("junit.xml", { force: true })
  const status = sh(`bun test --timeout ${timeout} --reporter=junit --reporter-outfile=junit.xml ${list.join(" ")}`)
  const xml = existsSync("junit.xml") ? readFileSync("junit.xml", "utf8") : ""
  const red = new Set()
  for (const [tag] of xml.matchAll(/<testsuite [^>]*>/g)) {
    const file = /file="([^"]+)"/.exec(tag)?.[1] ?? /name="([^"]+\.[jt]sx?)"/.exec(tag)?.[1]
    if (file && /failures="[1-9]/.test(tag)) red.add(`./${file.replace(/^\.\//, "")}`)
  }
  return { status, red: [...red] }
}
const first = run(files)
const twice = first.red.filter(file => { console.log(`\n### AGAIN ALONE ${file}`); return run([file]).status !== 0 })
console.log(`\nRESULT files ${files.length}, exit ${first.status}, red ${first.red.length}, red alone too ${twice.length}`)
for (const file of first.red) console.log(`${twice.includes(file) ? "RED ALONE TOO" : "RED ONCE"} ${file}`)
const unexplained = first.status !== 0 && first.red.length === 0
if (unexplained) console.log("RED without a named file: the run crashed or a file did not load")
process.exit(twice.length || unexplained ? 1 : 0)
