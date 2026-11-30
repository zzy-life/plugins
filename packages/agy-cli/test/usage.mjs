import assert from "node:assert/strict"
import childProcess, { spawnSync } from "node:child_process"
import { getEventListeners } from "node:events"
import { readFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { agyRefusal, createUsageReader, DUE_FOR_RENEWAL, fetchUsage, parseUsageReport, STILL_READING } from "../usage.mjs"
import http from "node:http"
import https from "node:https"
import { modelsInGroup, storeCatalogRows } from "../model-ids.mjs"
import { forgetStoredSignIn, isDead, readStoredSignIn } from "../signin.mjs"
import { currentHome, inAccount, tokenFile } from "../account.mjs"
import { gatewayFreeDir } from "../gateway-free.mjs"

// Live data captured from `agy -p /usage --output-format json` (agy 1.5.9,
// 2026-11-15), group descriptions pasted verbatim.
const LIVE_REPORT = {
  status: "SUCCESS",
  command: {
    name: "usage",
    data: {
      description: "Within each group, models share a weekly limit and a 5-hour limit. Quota is consumed proportionally to the cost of the tokens. Thus, limits will last longer with shorter tasks or using more cost-effective models. The 5-hour limit smooths out aggregate demand to fairly distribute global capacity across all users, while your weekly limit is tied directly to your individual tier.",
      groups: [
        {
          name: "Gemini Models",
          description: "Models within this group: Gemini 4 Hydrogen, Gemini 3.8 Flash",
          buckets: [
            { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1, reset_time: "2026-11-22T11:19:33Z" },
            { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1, reset_time: "2026-11-15T16:19:33Z" },
          ],
        },
        {
          name: "Claude and GPT models",
          description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5, GPT-OSS 120B",
          buckets: [
            { id: "3p-weekly", name: "Weekly Limit Remaining", description: "You have used some of your weekly limit, it will fully refresh in 4 days, 21 hours.", window: "weekly", remaining_fraction: 0.3360503911972046, reset_time: "2026-11-20T09:01:10Z" },
            { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1, reset_time: "2026-11-15T16:19:33Z" },
          ],
        },
        {
          name: "Gemini 4 Argon",
          description: "For paid Pro plans, Argon quota is separate. Higher Argon quota (included as part of the larger Gemini quota bucket) is available on Ultra plans.",
          buckets: [
            { id: "gemini-argon-wtu-weekly", name: "Gemini 4 Argon Weekly Limit", window: "weekly", remaining_fraction: 1, reset_time: "2026-11-22T11:19:33Z" },
          ],
        },
      ],
    },
  },
}

// The rows `agy models` listed for the same account, verbatim.
const LIVE_MODEL_ROWS = [
  { id: "gemini-4-argon-medium", name: "Gemini 4 Argon (Medium)", effort: "medium" },
  { id: "gemini-4-argon-high", name: "Gemini 4 Argon (High)", effort: "high" },
  { id: "gemini-4-argon-low", name: "Gemini 4 Argon (Low)", effort: "low" },
  { id: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)", effort: "high" },
  { id: "gemini-4-hydrogen-xhigh", name: "Gemini 4 Hydrogen (XHigh)", effort: "xhigh" },
  { id: "gemini-4-hydrogen-medium", name: "Gemini 4 Hydrogen (Medium)", effort: "medium" },
  { id: "gemini-4-hydrogen-low", name: "Gemini 4 Hydrogen (Low)", effort: "low" },
  { id: "gemini-pro-orchestrator-g1-pro", name: "Orchestrator (Argon)" },
  { id: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)", effort: "high" },
  { id: "gemini-3.8-flash-medium", name: "Gemini 3.8 Flash (Medium)", effort: "medium" },
  { id: "gemini-3.8-flash-low", name: "Gemini 3.8 Flash (Low)", effort: "low" },
  { id: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)", effort: "low" },
  { id: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)", effort: "medium" },
  { id: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)", effort: "high" },
  { id: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (Low)", effort: "low" },
  { id: "claude-sonnet-5-5-medium", name: "Claude Sonnet 5.5 (Medium)", effort: "medium" },
  { id: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 (High)", effort: "high" },
  { id: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)", effort: "medium" },
]

test("a live report names on each window the ids the listed catalog serves", () => {
  storeCatalogRows(LIVE_MODEL_ROWS)
  const result = parseUsageReport(structuredClone(LIVE_REPORT))
  assert.deepEqual(result.windows.map(w => w.models), [
    ["gemini-3.8-flash", "gemini-3.8-flash-high", "gemini-3.8-flash-low", "gemini-3.8-flash-medium", "gemini-4-hydrogen", "gemini-4-hydrogen-high", "gemini-4-hydrogen-low", "gemini-4-hydrogen-medium", "gemini-4-hydrogen-xhigh"],
    ["gemini-3.8-flash", "gemini-3.8-flash-high", "gemini-3.8-flash-low", "gemini-3.8-flash-medium", "gemini-4-hydrogen", "gemini-4-hydrogen-high", "gemini-4-hydrogen-low", "gemini-4-hydrogen-medium", "gemini-4-hydrogen-xhigh"],
    ["claude-opus-5-5", "claude-opus-5-5-high", "claude-opus-5-5-low", "claude-opus-5-5-medium", "claude-sonnet-5-5", "claude-sonnet-5-5-high", "claude-sonnet-5-5-low", "claude-sonnet-5-5-medium", "gpt-oss-120b", "gpt-oss-120b-medium"],
    ["claude-opus-5-5", "claude-opus-5-5-high", "claude-opus-5-5-low", "claude-opus-5-5-medium", "claude-sonnet-5-5", "claude-sonnet-5-5-high", "claude-sonnet-5-5-low", "claude-sonnet-5-5-medium", "gpt-oss-120b", "gpt-oss-120b-medium"],
    // Argon's description names no model; its group name is a catalog name.
    ["gemini-4-argon", "gemini-4-argon-high", "gemini-4-argon-low", "gemini-4-argon-medium"],
  ])
  assert.deepEqual(result.windows.map(w => w.used), [0, 0, 66.394961, 0, 0])
  // agy names a family in the description even though it lists no bare id.
  assert.ok(result.windows[2].models.includes("gpt-oss-120b"))
  storeCatalogRows(null)
})

test("ids on windows follow the catalog, and names agy adds match nothing until it lists them", () => {
  storeCatalogRows(LIVE_MODEL_ROWS)
  // A renamed model: the description keeps the old name, the catalog the new.
  assert.deepEqual(modelsInGroup({ description: "Models within this group: Claude Opus 5.5", name: "x" }),
    ["claude-opus-5-5", "claude-opus-5-5-high", "claude-opus-5-5-low", "claude-opus-5-5-medium"])
  assert.deepEqual(modelsInGroup({ description: "Models within this group: Claude Opus 6", name: "x" }), [])
  assert.deepEqual(modelsInGroup({ description: "Models within this group: Claude Opus 5.5 and Claude Opus 6", name: "x" }),
    ["claude-opus-5-5", "claude-opus-5-5-high", "claude-opus-5-5-low", "claude-opus-5-5-medium"])
  // A group whose name matches no catalog name gets no ids, not guesses.
  assert.deepEqual(modelsInGroup({ name: "Veo models" }), [])
  // No catalog yet: no ids at all, windows stay account-level.
  storeCatalogRows(null)
  assert.deepEqual(modelsInGroup({ description: "Models within this group: Claude Opus 5.5" }), [])
  // The separator list "A, B and C" also splits with no comma before "and".
  storeCatalogRows([{ id: "m1", name: "Model One" }, { id: "m2", name: "Model Two" }])
  assert.deepEqual(modelsInGroup({ description: "Models within this group: Model One and Model Two" }), ["m1", "m2"])
  // One display name used by two families matches neither.
  storeCatalogRows([{ id: "a-high", name: "Twin (High)", effort: "high" }, { id: "b", name: "Twin" }, { id: "c", name: "Solo" }])
  assert.deepEqual(modelsInGroup({ description: "Models within this group: Twin, Solo" }), ["c"])
  storeCatalogRows(null)
})

const report = groups => ({ status: "SUCCESS", command: { name: "usage", data: { groups } } })
const group = (buckets, name = "Gemini Models", description = "For paid Pro plans, Argon quota is separate.") => ({ name, description, buckets })
const bucket = (overrides = {}) => ({ id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.75, ...overrides })

test("maps all groups/cadences to display-only Magpie windows, without invented identity", () => {
  const result = parseUsageReport(report([
    group([bucket(), bucket({ id: "gemini-weekly", window: "weekly", remaining_fraction: 0.5 })]),
    group([bucket({ id: "3p-5h", remaining_fraction: 0 }), bucket({ id: "3p-weekly", window: "weekly", remaining_fraction: 1 })], "Claude and GPT models"),
    group([bucket({ id: "gemini-argon-weekly", window: "weekly", remaining_fraction: 0.53 })], "Gemini 4 Argon"),
  ]))
  assert.equal(result.windows.length, 5)
  assert.deepEqual(result.windows.map(w => w.name), ["Gemini · 5 hours", "Gemini · 7 days", "Claude & GPT · 5 hours", "Claude & GPT · 7 days", "Gemini 4 Argon · 7 days"])
  assert.deepEqual(result.windows.map(w => w.used), [25, 50, 100, 0, 47])
  assert.deepEqual(result.windows.map(w => w.span), [18000, 604800, 18000, 604800, 604800])
  assert.ok(result.windows.every(w => w.aside === true))
  assert.equal(result.plan, undefined)
  assert.equal(result.user, undefined)
})

test("accepts camel case and nested/oneof fractions plus ISO and epoch-second resets", () => {
  const result = parseUsageReport(JSON.stringify(report([{
    displayName: "Gemini Models",
    buckets: [
      { bucketId: "gemini-5h", displayName: "Session", window: "5h", remaining: { remainingFraction: 0.4 }, resetTime: "2026-10-27T02:00:00+02:00" },
      { bucketId: "gemini-weekly", remaining: { case: "remainingFraction", value: 0.8 }, resetTime: "1793059200" },
    ],
  }])))
  assert.equal(result.windows[0].used, 60)
  assert.equal(result.windows[0].resetsAt, "2026-10-27T00:00:00.000Z")
  assert.equal(result.windows[1].used, 20)
  assert.equal(result.windows[1].resetsAt, "2026-10-27T00:00:00.000Z")
  assert.equal(result.windows[1].span, 604800)
})

test("unknown, invalid and disabled quotas are never reported as zero/full usage", () => {
  const result = parseUsageReport(report([group([
    bucket(),
    ...[null, undefined, "0.5", true, -0.1, 1.1, NaN, Infinity].map((remaining_fraction, i) => bucket({ id: `unknown-${i}`, remaining_fraction, reset_time: "2026-10-27T00:00:00Z" })),
    bucket({ id: "disabled", disabled: true }),
    bucket({ id: "other-oneof", remaining_fraction: undefined, remaining: { case: "unlimited", value: 1 } }),
  ])]))
  assert.equal(result.windows.length, 10)
  assert.ok(result.windows.slice(1).every(w => w.used === undefined && w.display === "Limits not available" && w.aside))
  assert.equal(result.windows[1].resetsAt, "2026-10-27T00:00:00.000Z")
})

test("weekly-only reports stay weekly; explicit unknown cadence never becomes five hours", () => {
  const result = parseUsageReport(report([group([
    bucket({ id: "gemini-weekly", window: undefined, name: "Weekly Limit Remaining" }),
    bucket({ id: "gemini-5h", window: "custom", name: "Special limit", reset_time: "bad" }),
    bucket({ id: "other", window: undefined, name: "Other", reset_time: "2026-10-27T00:00:00Z" }),
  ])]))
  assert.equal(result.windows[0].span, 604800)
  assert.equal(result.windows[1].span, undefined)
  assert.equal(result.windows[1].resetsAt, undefined)
  assert.equal(result.windows[2].span, undefined)
})

test("requires a successful usage command with at least one enabled measured bucket", () => {
  for (const value of [
    "invalid-json", {}, { status: "ERROR", error: "secret@example.com" },
    { ...report([group([bucket()])]), command: { name: "models", data: {} } },
    report([]), report([group([bucket({ disabled: true })])]),
    report([group([bucket({ remaining_fraction: undefined })])]),
    report([group([{ remaining_fraction: 0.5 }])]),
  ]) {
    assert.throws(() => parseUsageReport(value), error => !error.message.includes("secret@example.com"))
  }
})

// Polls until the pid is gone. The bound is generous: a SIGKILLed child is
// reaped only when the kernel and this event loop get to it, which takes
// longer on a loaded machine.
async function waitForPidExit(pid, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0)
    } catch (err) {
      if (err?.code === "ESRCH") return
    }
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" })
}

// Polls until a descendant that was killed no longer runs code. A dead orphan
// can stay a zombie on Linux until its new parent reaps it.
async function waitForNotRunning(pid, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  let state
  while (Date.now() < deadline) {
    state = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim()
    if (!state || state.startsWith("Z")) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.fail(`descendant ${pid} still runs (${state})`)
}

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

// Wait for an observable fixture event, not an assumed process startup time.
async function waitUntil(check, message, timeoutMs = 10_000) {
  const deadline = performance.now() + timeoutMs
  while (performance.now() < deadline) {
    if (await check()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail(message)
}

const liveSignIn = fp => ({ state: "present", fp, canRenew: true, expiresAt: Date.now() + 24 * 3600_000, expired: false })

// Observe only a test's own directory stage. Cleanup assertions run before the
// after-hook clears any leaked timers, so a regression fails without hanging.
function observeFolderPreparation(t) {
  const nativeClearTimeout = globalThis.clearTimeout
  const setTimer = t.mock.method(globalThis, "setTimeout")
  const clearTimer = t.mock.method(globalThis, "clearTimeout")
  const spawn = t.mock.method(childProcess, "spawn")
  const mkdtemp = t.mock.method(fs, "mkdtemp")
  syncBuiltinESMExports()
  t.after(() => {
    const timers = setTimer.mock.calls.map(call => call.result)
    t.mock.restoreAll()
    syncBuiltinESMExports()
    for (const timer of timers) nativeClearTimeout(timer)
  })
  return {
    assertNotStarted() {
      assert.equal(spawn.mock.callCount(), 0, "directory preparation must finish before any CLI or cleanup child starts")
      assert.equal(mkdtemp.mock.callCount(), 0, "an interrupted directory preparation must not create a usage workspace")
    },
    assertFolderTimerCleared() {
      const timer = setTimer.mock.calls[0]?.result
      assert.ok(timer, "directory preparation must have its own deadline timer")
      assert.ok(clearTimer.mock.calls.some(call => call.arguments[0] === timer), "the directory deadline timer must be cleared on every exit")
    },
  }
}

// Runs fetchUsage against a hanging fixture and returns the children it
// spawned. The timeout covers both children, and a loaded machine can spend
// all of it starting the version child, so the budget doubles until the
// timeout lands while the child under test runs (the report child, or with
// version: true the version child). With onTaskkill, taskkill calls are
// recorded and handed to it instead of being run.
async function timedOut(f, { version = false, onTaskkill } = {}) {
  const originalSpawn = childProcess.spawn
  for (let timeoutMs = 600; ; timeoutMs *= 2) {
    const children = []
    const kills = []
    try {
      childProcess.spawn = (file, args, options) => {
        if (file === "taskkill") {
          kills.push({ args, options })
          if (onTaskkill) {
            onTaskkill(args)
            return { unref() {} }
          }
          // Native Windows cleanup is not the report child under test.
          return originalSpawn(file, args, options)
        }
        const child = originalSpawn(file, args, options)
        children.push({ pid: child.pid, version: args.some(arg => String(arg).includes("--version")) })
        return child
      }
      syncBuiltinESMExports()
      await assert.rejects(fetchUsage(f.executable, { ...f.options, timeoutMs }), error => {
        assert.match(error.message, /timed out/)
        assert.equal(error.kind, "timeout", "both --version and /usage consume the same timeout budget")
        return true
      })
    } finally {
      childProcess.spawn = originalSpawn
      syncBuiltinESMExports()
    }
    // A successful version check is cached even if the report later times out.
    const target = children.find(child => child.version === version)
    if (target || timeoutMs >= 20_000) {
      assert.ok(target, `the ${version ? "version" : "report"} child never started within ${timeoutMs}ms`)
      return { children, kills, target }
    }
    for (const pid of await f.pids(children)) await waitForPidExit(pid)
  }
}

async function fixture(t, extraEnv = {}) {
  const isWin = process.platform === "win32"
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "agy-usage-test-"))
  t.after(async () => {
    for (let i = 0; i < 6; i++) {
      try { await fs.rm(directory, { recursive: true, force: true }); break }
      catch { await new Promise(r => setTimeout(r, 50)) }
    }
  })
  const script = path.join(directory, "fake.mjs")
  const executable = path.join(directory, isWin ? "agy.cmd" : "agy")
  const logPath = path.join(directory, "calls.jsonl")
  await fs.writeFile(script, String.raw`
import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
const args = process.argv.slice(2)
// A slow start on a loaded machine; set TEST_START_DELAY_MS to reproduce one.
const startDelay = Number(process.env.TEST_START_DELAY_MS) || 0
if (startDelay > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, startDelay)
const version = args[0] === "--version"
const guardRun = process.platform === "win32"
  ? spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", "\"" + process.env.BROWSER + "\""], { windowsHide: true })
  : spawnSync(process.env.BROWSER)
const folderIndex = args.indexOf("--gemini_dir")
const record = {
  args, version, cwd: process.cwd(), pid: process.pid,
  home: process.env.HOME, userprofile: process.env.USERPROFILE, ssh: process.env.SSH_CONNECTION,
  geminiDir: folderIndex < 0 ? null : args[folderIndex + 1],
  update: process.env.AGY_CLI_DISABLE_AUTO_UPDATE,
  path: process.env.PATH, browser: process.env.BROWSER,
  browserContent: (() => { try { return fs.readFileSync(process.env.BROWSER, "utf8") } catch { return null } })(),
  agent: fs.readFileSync(path.join(process.cwd(), ".agents/agents/magpie-usage/agent.md"), "utf8"),
  mode: fs.statSync(process.cwd()).mode & 0o777,
  guard: guardRun.status,
}
fs.appendFileSync(process.env.TEST_LOG, JSON.stringify(record) + "\n")
const mode = process.env.TEST_MODE || ""
if (!version && mode.startsWith("delay")) {
  await new Promise(resolve => setTimeout(resolve, Number(process.env.TEST_DELAY_MS) || 150))
}
if (mode === "version-fail" && version) {
  console.error(process.env.TEST_ERROR || "version failed secret@example.com")
  process.exitCode = 1
} else if (mode === "version-hang" && version || mode === "hang" && !version) {
  if (process.env.TEST_ERROR) console.error(process.env.TEST_ERROR)
  setInterval(() => {}, 1000)
}
else if (version) {
  console.log(process.env.TEST_VERSION || "1.3.5")
} else if (mode === "fail" || mode === "delay-fail") {
  console.error(process.env.TEST_ERROR || "oops secret@example.com https://secret.invalid/token")
  if (process.env.TEST_FAILURE_REPORT) console.log(process.env.TEST_FAILURE_REPORT)
  process.exitCode = 1
} else if (mode === "oversize") {
  process.stdout.write("x".repeat(1024 * 1024 + 1))
} else if (mode === "combined-output") {
  process.stdout.write("x".repeat(600))
  process.stderr.write("y".repeat(600))
} else if (mode === "malformed") {
  console.log("invalid secret@example.com")
} else if (mode === "descendant") {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit", windowsHide: true })
  fs.writeFileSync(process.env.TEST_DESCENDANT, String(child.pid))
  child.unref()
  console.log(process.env.TEST_REPORT)
} else {
  console.log(process.env.TEST_REPORT)
}
`)
  if (isWin) {
    await fs.writeFile(executable, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`)
  } else {
    await fs.writeFile(executable, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`, { mode: 0o700 })
  }
  const env = { ...process.env, AGY_BRIDGE_STORED_SIGNIN: "skip", TEST_LOG: logPath, TEST_REPORT: JSON.stringify(report([group([bucket()])])), TEST_DESCENDANT: path.join(directory, "descendant"), ...extraEnv }
  return {
    directory, executable, env,
    // agy's stored sign-in can't be read here (signin.mjs is tested on its own)
    options: { env, tempRoot: directory, signIn: async () => ({ state: "unknown" }) },
    async logs() { return (await fs.readFile(logPath, "utf8")).trim().split("\n").map(line => JSON.parse(line)) },
    async reportLogs() {
      try { return (await this.logs()).filter(log => !log.version) }
      catch (error) { if (error.code === "ENOENT") return []; throw error }
    },
    async waitForReports(count) {
      await waitUntil(async () => (await this.reportLogs()).length >= count, `expected ${count} report children`)
    },
    async changeBinary({ mtimeOnly = false, preserveMtime = false } = {}) {
      const before = await fs.stat(executable)
      if (!mtimeOnly) {
        await fs.appendFile(executable, isWin ? "\r\nrem fixture update\r\n" : "\n# fixture update\n", "utf8")
      }
      const modified = preserveMtime ? before.mtime : new Date(before.mtimeMs + 2000)
      await fs.utimes(executable, before.atime, modified)
    },
    // Every pid to see gone after a kill: the spawned children, and the agy
    // each one ran that got as far as logging (on Windows a grandchild under
    // cmd.exe).
    async pids(children) {
      let logs = []
      try { logs = await this.logs() } catch (error) { if (error?.code !== "ENOENT") throw error }
      return [...new Set([...children.map(child => child.pid), ...logs.map(log => log.pid)])]
    },
    async assertClean() { assert.deepEqual((await fs.readdir(directory)).filter(name => name.startsWith("magpie-agy-usage-")), []) },
  }
}

test("queries only the structured command in a private, restricted workspace and cleans up", async t => {
  const f = await fixture(t, { AGY_CLI_DISABLE_AUTO_UPDATE: "false" })
  const originalSpawn = childProcess.spawn
  const spawns = []
  let result
  try {
    childProcess.spawn = (file, args, options) => {
      spawns.push({ file, args, options })
      return originalSpawn(file, args, options)
    }
    syncBuiltinESMExports()
    result = await fetchUsage(f.executable, f.options)
  } finally {
    childProcess.spawn = originalSpawn
    syncBuiltinESMExports()
  }
  assert.equal(result.windows[0].used, 25)
  const logs = await f.logs()
  assert.equal(logs.length, 2)
  assert.equal(spawns.length, 2)
  for (const [index, actual] of spawns.entries()) {
    if (actual.file === "taskkill") continue
    if (process.platform !== "win32") {
      assert.equal(actual.file, f.executable)
      assert.deepEqual(actual.args, logs[index].args)
      assert.equal(actual.options.detached, true)
    } else {
      assert.equal(actual.options.detached, false)
    }
    assert.equal(actual.options.windowsHide, true, "usage must hide both version and report child windows")
    assert.deepEqual(actual.options.stdio, ["ignore", "pipe", "pipe"])
    assert.equal(path.basename(actual.options.cwd), path.basename(logs[index].cwd))
    assert.equal(actual.options.env.AGY_CLI_DISABLE_AUTO_UPDATE, "false", "a value the user set is passed on as written")
    assert.equal(actual.options.env.TEST_LOG, f.env.TEST_LOG)
    assert.notEqual(actual.options.env, f.env)
  }
  assert.deepEqual(logs[0].args, ["--version"])
  assert.deepEqual(logs[1].args.slice(0, 6), ["-p", "/usage", "--output-format", "json", "--agent", "magpie-usage"])
  assert.equal(logs[1].args[6], "--print-timeout")
  assert.match(logs[1].args[7], /^\d+s$/)
  for (const log of logs) {
    if (process.platform !== "win32") assert.equal(log.mode, 0o700)
    assert.equal(log.update, "false")
    assert.ok(log.agent.includes("tools: []\nmcpServers: []"))
    assert.equal(log.guard, 1)
    // macOS process.cwd() canonicalizes /var to /private/var.
    assert.equal(path.basename(log.path.split(path.delimiter)[0]), path.basename(log.cwd))
    assert.equal(path.dirname(log.browser), log.path.split(path.delimiter)[0])
    assert.equal(path.basename(log.browser), process.platform === "win32" ? "open.cmd" : "open")
    await assert.rejects(fs.stat(log.cwd), { code: "ENOENT" })
  }
  assert.equal(f.env.AGY_CLI_DISABLE_AUTO_UPDATE, "false")
  await f.assertClean()
})

test("with nothing set, usage children run with auto-update off", async t => {
  const f = await fixture(t)
  const env = { ...f.env }
  for (const key of Object.keys(env)) if (/^agy_cli_disable_auto_update$/i.test(key)) delete env[key]
  const result = await fetchUsage(f.executable, { ...f.options, env })
  assert.equal(result.windows[0].used, 25)
  const logs = await f.logs()
  assert.equal(logs.length, 2)
  for (const log of logs) assert.equal(log.update, "true")
  assert.equal("AGY_CLI_DISABLE_AUTO_UPDATE" in env, false)
})

test("simulated Windows fetches usage with hidden, attached children and a cmd browser guard", { skip: process.platform === "win32" ? "POSIX-only Windows emulation; native Windows branches run in the shared cleanup tests" : false }, async t => {
  const f = await fixture(t, { PATH: "/usr/bin:/bin", Path: "C:\\Windows\\System32" })
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")
  const originalSpawn = childProcess.spawn
  const spawns = []
  let taskkills = 0
  let result
  try {
    Object.defineProperty(process, "platform", { ...descriptor, value: "win32" })
    childProcess.spawn = (file, args, options) => {
      if (file === "taskkill") {
        taskkills++
        return { unref() {} }
      }
      spawns.push({ file, args, options })
      return originalSpawn(file, args, options)
    }
    syncBuiltinESMExports()
    result = await fetchUsage(f.executable, f.options)
  } finally {
    Object.defineProperty(process, "platform", descriptor)
    childProcess.spawn = originalSpawn
    syncBuiltinESMExports()
  }
  assert.equal(result.windows[0].used, 25)
  const logs = await f.logs()
  assert.equal(logs.length, 2)
  assert.equal(spawns.length, 2)
  assert.equal(taskkills, 0, "a clean Windows run must never launch taskkill")
  for (const [index, actual] of spawns.entries()) {
    assert.equal(actual.file, f.executable)
    assert.deepEqual(actual.args, logs[index].args)
    assert.equal(path.basename(actual.options.cwd), path.basename(logs[index].cwd))
    assert.equal(actual.options.detached, false, "Windows children stay attached to the runner")
    assert.equal(actual.options.windowsHide, true)
    assert.equal(actual.options.env.AGY_CLI_DISABLE_AUTO_UPDATE, "true")
    assert.ok(!("Path" in actual.options.env), "mixed-case Path must be folded into PATH")
    assert.equal(actual.options.env.PATH, actual.options.cwd + path.delimiter + "/usr/bin:/bin")
  }
  for (const log of logs) {
    assert.equal(log.update, "true")
    assert.equal(path.basename(path.dirname(log.browser)), path.basename(log.cwd))
    assert.equal(path.basename(log.browser), "open.cmd")
    assert.equal(log.browserContent, "@exit /b 1\r\n")
    await assert.rejects(fs.stat(log.cwd), { code: "ENOENT" })
  }
  await f.assertClean()
})

test("simulated Windows timeouts kill the whole tree via taskkill /T /F /PID", { skip: process.platform === "win32" ? "POSIX-only Windows emulation; native Windows branches run in the shared cleanup tests" : false }, async t => {
  const f = await fixture(t, { TEST_MODE: "hang" })
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")
  let run
  try {
    Object.defineProperty(process, "platform", { ...descriptor, value: "win32" })
    run = await timedOut(f, {
      // Emulate taskkill termination so the killed child releases its pipes on this POSIX host.
      onTaskkill(args) { try { process.kill(Number(args[3]), "SIGKILL") } catch {} },
    })
  } finally {
    Object.defineProperty(process, "platform", descriptor)
  }
  const treeKills = run.kills.filter(kill => kill.args[3] === String(run.target.pid))
  assert.equal(treeKills.length, 1)
  assert.deepEqual(treeKills[0].args, ["/T", "/F", "/PID", String(run.target.pid)])
  assert.equal(treeKills[0].options.windowsHide, true)
  // The runner must actually stop both children, not just stop waiting for them.
  for (const pid of await f.pids(run.children)) await waitForPidExit(pid)
  await f.assertClean()
})

test("simulated Windows tree-kills pipe-holding descendants after the CLI parent exits", { skip: process.platform === "win32" ? "POSIX-only Windows emulation; native Windows branches run in the shared cleanup tests" : false }, async t => {
  const f = await fixture(t, { TEST_MODE: "descendant" })
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")
  const originalSpawn = childProcess.spawn
  const kills = []
  let result
  try {
    Object.defineProperty(process, "platform", { ...descriptor, value: "win32" })
    childProcess.spawn = (file, args, options) => {
      if (file === "taskkill") {
        kills.push({ args, options })
        // Emulate /T tree termination so the inherited pipe closes on this POSIX host.
        try { process.kill(Number(readFileSync(f.env.TEST_DESCENDANT, "utf8")), "SIGKILL") } catch {}
        try { process.kill(Number(args[3]), "SIGKILL") } catch {}
        return { unref() {} }
      }
      return originalSpawn(file, args, options)
    }
    syncBuiltinESMExports()
    result = await fetchUsage(f.executable, f.options)
  } finally {
    Object.defineProperty(process, "platform", descriptor)
    childProcess.spawn = originalSpawn
    syncBuiltinESMExports()
  }
  assert.equal(result.windows[0].used, 25)
  const logs = await f.logs()
  const treeKills = kills.filter(kill => kill.args[3] === String(logs[1].pid))
  assert.equal(treeKills.length, 1)
  assert.deepEqual(treeKills[0].args, ["/T", "/F", "/PID", String(logs[1].pid)])
  await waitForNotRunning(Number(await fs.readFile(f.env.TEST_DESCENDANT, "utf8")))
  await f.assertClean()
})

test("retries locked-directory removal (EBUSY) until it succeeds", async t => {
  const f = await fixture(t)
  const originalRm = fs.rm
  const attempts = []
  let result
  try {
    fs.rm = async (target, options) => {
      attempts.push(target)
      if (attempts.length <= 2) {
        const error = new Error("EBUSY: directory is locked")
        error.code = "EBUSY"
        throw error
      }
      return originalRm(target, options)
    }
    syncBuiltinESMExports()
    result = await fetchUsage(f.executable, f.options)
  } finally {
    fs.rm = originalRm
    syncBuiltinESMExports()
  }
  assert.equal(result.windows[0].used, 25)
  assert.equal(attempts.length, 3)
  for (const target of attempts) assert.ok(path.basename(target).startsWith("magpie-agy-usage-"))
  await f.assertClean()
})

test("stops retrying locked-directory removal after four attempts without failing the query", async t => {
  const f = await fixture(t)
  const originalRm = fs.rm
  let attempts = 0
  try {
    fs.rm = async () => {
      attempts++
      const error = new Error("EBUSY: directory is locked")
      error.code = "EBUSY"
      throw error
    }
    syncBuiltinESMExports()
    assert.equal((await fetchUsage(f.executable, f.options)).windows[0].used, 25)
  } finally {
    fs.rm = originalRm
    syncBuiltinESMExports()
  }
  assert.equal(attempts, 4)
  const root = path.dirname(f.env.TEST_LOG)
  for (const name of (await fs.readdir(root)).filter(name => name.startsWith("magpie-agy-usage-"))) {
    await fs.rm(path.join(root, name), { recursive: true, force: true })
  }
  await f.assertClean()
})

test("rejects old/unverified versions before any possible model prompt", async t => {
  for (const version of ["1.1.10", "0.9.0", "garbage", "1.3", "1.3.5-beta"]) {
    const f = await fixture(t, { TEST_VERSION: version })
    await assert.rejects(fetchUsage(f.executable, f.options), /1\.1\.11 or later/)
    assert.equal((await f.logs()).length, 1)
    await f.assertClean()
  }
  for (const version of ["1.1.11", "1.2.0", "2.0.0"]) {
    const f = await fixture(t, { TEST_VERSION: version })
    assert.equal((await fetchUsage(f.executable, f.options)).windows.length, 1)
    await f.assertClean()
  }
})

test("only concurrent refreshes share work, and callers cannot mutate each other's data", async t => {
  const f = await fixture(t, { TEST_MODE: "delay" })
  const read = createUsageReader(() => f.executable, f.options)
  const results = await Promise.all([read(), read(), read()])
  assert.equal((await f.logs()).length, 2)
  assert.equal(results[0].signIn, "kept")
  results[0].windows[0].used = 99
  assert.equal(results[1].windows[0].used, 25)
  assert.equal((await read()).windows[0].used, 25)
  assert.equal((await f.logs()).length, 3, "a new report runs, but its successful version check is cached")
  await f.assertClean()
})

test("reports sanitized failures and preserves the bridge sign-in; failures back off, then are retried", async t => {
  for (const [message, expected, signIn] of [
    ["Not logged in secret@example.com https://secret.invalid/token", /sign in again/, "expired"],
    ["Eligibility check failed: EOF secret@example.com", /eligibility check failed on a network/, "kept"],
    ["not eligible secret@example.com", /not eligible/, "kept"],
    // Google's 403 #3501 (agy 1.5.9's words, three people on X on 11-16):
    // the account, with what to do about it, not "not eligible"
    ["Eligibility check failed: PERMISSION_DENIED (code 403): You do not have a valid license of this product. Please contact your administrator to request a license. If you are not an enterprise user and believe you are receiving this message as an error, please try using the latest version and logging in again. (#3501). Please log out (/logout) and log back in (/login). secret@example.com", /#3501[\s\S]*\/logout[\s\S]*AGY_ADC_AUTH/, "kept"],
    ["connection refused: secret@example.com https://secret.invalid", /network or proxy/, "kept"],
    ["unrecognized secret@example.com", /could not read usage/, "kept"],
  ]) {
    const f = await fixture(t, { TEST_MODE: "fail", TEST_ERROR: message })
    let clock = 1_000_000
    const read = createUsageReader(() => f.executable, { ...f.options, now: () => clock })
    const result = await read()
    assert.deepEqual(result.windows, [])
    assert.equal(result.signIn, signIn)
    assert.match(result.error, expected)
    assert.doesNotMatch(result.error, /secret|https:/)
    const runs = (await f.logs()).length
    f.env.TEST_MODE = ""
    // held: agy isn't run again until the backoff ends
    const again = await read()
    assert.deepEqual(again.windows, [])
    assert.equal(again.error, result.error)
    assert.equal((await f.logs()).length, runs)
    clock += 10 * 60 * 1000
    const ok = await read()
    assert.equal(ok.windows.length, 1)
    assert.equal(ok.signIn, signIn === "expired" ? "renewed" : "kept")
    await f.assertClean()
  }
})

const startupAuthLogs = [
  "W1115 15:13:30.249469      10 cache.go:157] error getting token source: You are not logged into Antigravity.",
  "I1115 15:13:30.317328       1 server_oauth.go:226] OAuth: authenticated successfully",
  "I1115 15:13:32.684688       1 printmode.go:411] Print mode: silent auth succeeded",
].join("\n")

test("startup auth diagnostics cannot invalidate a usable sign-in on command failure", async t => {
  for (const [stderr, finalError] of [
    [startupAuthLogs + "\nconnection reset by peer", undefined],
    [startupAuthLogs, "quota request timed out"],
    [startupAuthLogs, undefined],
  ]) {
    forgetStoredSignIn({ dead: true })
    t.after(() => forgetStoredSignIn({ dead: true }))
    const f = await fixture(t, {
      TEST_MODE: "fail", TEST_ERROR: stderr,
      ...(finalError ? { TEST_FAILURE_REPORT: JSON.stringify({ status: "ERROR", error: finalError }) } : {}),
    })
    const stored = { state: "present", fp: "healthy", canRenew: true, expired: false }
    let clock = 0
    const read = createUsageReader(() => f.executable, { ...f.options, signIn: async () => stored, now: () => clock })
    const result = await read()
    assert.equal(result.signIn, "kept")
    f.env.TEST_MODE = ""
    clock += 10 * 60 * 1000
    assert.equal((await read()).windows.length, 1, "same credential must recover without logging in")
  }
})

test("a final structured error takes precedence over contradictory diagnostics", async t => {
  for (const [stderr, error, signIn] of [
    ["Authentication required", "connection reset", "kept"],
    [startupAuthLogs + "\nconnection reset", "Authentication required", "expired"],
    [startupAuthLogs, "invalid_grant: Token has been expired or revoked", "expired"],
  ]) {
    const f = await fixture(t, {
      TEST_MODE: "fail", TEST_ERROR: stderr,
      TEST_FAILURE_REPORT: JSON.stringify({ status: "ERROR", error }),
    })
    assert.equal((await createUsageReader(() => f.executable, f.options)()).signIn, signIn)
  }
  assert.throws(() => parseUsageReport({ status: "ERROR", error: "connection reset", response: "Authentication required" }), e => e.kind !== "auth")
})

test("a timeout with only OAuth diagnostics backs off and recovers with the same sign-in", async t => {
  forgetStoredSignIn({ dead: true })
  t.after(() => forgetStoredSignIn({ dead: true }))
  const f = await fixture(t, { TEST_MODE: "hang", TEST_ERROR: startupAuthLogs })
  const stored = liveSignIn("refreshing")
  let clock = Date.now()
  const read = createUsageReader(() => f.executable, { ...f.options, timeoutMs: 3000, now: () => clock, signIn: async () => stored })
  const result = await read()
  assert.equal(result.signIn, "kept")
  assert.match(result.error, /timed out/)
  assert.equal(isDead(stored), false, "startup auth diagnostics on timeout must not poison the credential")
  const runs = (await f.logs()).length
  assert.equal(runs, 2, "the report child must have started")
  f.env.TEST_MODE = ""
  clock += 59_999
  assert.equal((await read()).signIn, "kept")
  assert.equal((await f.logs()).length, runs)
  clock++
  assert.equal((await read()).windows.length, 1, "timeout retries after one minute, not ten")
  assert.equal((await f.logs()).length, 3)
  await f.assertClean()
})

test("ordinary and timeout backoff double to six hours, and success resets the failure count", async t => {
  const minute = 60 * 1000
  for (const [error, waits] of [
    ["unrecognized", [10, 20, 40, 80, 160, 320, 360, 360]],
    ["quota request timed out", [1, 2, 4, 8, 16, 32, 64, 128, 256, 360, 360]],
  ]) {
    const f = await fixture(t, {
      TEST_MODE: "fail", TEST_ERROR: startupAuthLogs,
      TEST_FAILURE_REPORT: JSON.stringify({ status: "ERROR", error }),
    })
    let clock = 0
    const read = createUsageReader(() => f.executable, { ...f.options, now: () => clock })
    const runs = async () => (await f.reportLogs()).length
    assert.equal((await read()).signIn, "kept")
    for (const wait of waits) {
      const before = await runs()
      clock += wait * minute - 1
      await read()
      assert.equal(await runs(), before, `run again before ${wait} minutes (${error})`)
      clock++
      await read()
      assert.equal(await runs(), before + 1, `not run again after ${wait} minutes (${error})`)
    }
    clock += 360 * minute
    f.env.TEST_MODE = ""
    assert.equal((await read()).windows[0].used, 25)
    f.env.TEST_MODE = "fail"
    assert.equal((await read()).signIn, "kept")
    const before = await runs()
    clock += waits[0] * minute - 1
    await read()
    assert.equal(await runs(), before)
    clock++
    await read()
    assert.equal(await runs(), before + 1, "success must reset the backoff to its first interval")
    await f.assertClean()
  }
})

test("never runs agy while it has no stored sign-in, or one that ended with nothing to renew it", async t => {
  const f = await fixture(t)
  const ended = { state: "present", fp: "a", canRenew: false, expiresAt: 1, expired: true }
  for (const stored of [{ state: "missing" }, ended]) {
    let reads = 0
    const read = createUsageReader(() => f.executable, { ...f.options, signIn: async () => { reads++; return stored } })
    for (let i = 0; i < 3; i++) {
      const result = await read()
      assert.deepEqual(result.windows, [])
      assert.equal(result.signIn, "expired")
      assert.match(result.error, /sign in again|Sign in again/i)
    }
    assert.equal(reads, 3)
  }
  await assert.rejects(f.logs(), { code: "ENOENT" })
  // signing in again: agy runs, and the sign-in reads as renewed
  let stored = { state: "missing" }
  const read = createUsageReader(() => f.executable, { ...f.options, signIn: async () => stored })
  assert.equal((await read()).signIn, "expired")
  stored = liveSignIn("signed-in-again")
  const back = await read()
  assert.equal(back.windows.length, 1)
  assert.equal(back.signIn, "renewed")
  assert.equal((await read()).signIn, "kept")
  await f.assertClean()
})

test("SSH missing default-home credentials never start a background usage CLI", async t => {
  const f = await fixture(t)
  const home = path.join(f.directory, "default-home")
  const spawns = []
  const originalSpawn = childProcess.spawn
  try {
    childProcess.spawn = (file, args) => {
      spawns.push({ file, args })
      throw new Error("no child process is allowed for missing SSH credentials")
    }
    syncBuiltinESMExports()
    for (const platform of ["linux", "freebsd", "darwin", "win32"]) {
      const env = { HOME: home, USERPROFILE: home, SSH_CONNECTION: "fixture" }
      if (platform === "win32") env.HOME = path.join(f.directory, "different-home")
      let reads = 0
      const read = createUsageReader(() => f.executable, {
        ...f.options,
        signIn: async () => {
          reads++
          return readStoredSignIn({
            platform, env, home: null,
            exec: async () => { assert.fail("SSH file sign-in must not query a system keyring") },
          })
        },
      })
      for (let i = 0; i < 3; i++) {
        const result = await read()
        assert.deepEqual(result.windows, [])
        assert.equal(result.signIn, "expired", platform)
        assert.match(result.error, /isn't signed in[\s\S]*sign in again/i)
      }
      assert.equal(reads, 3, "every refresh must recheck the real file preflight")
    }
    assert.deepEqual(spawns, [], "neither --version nor /usage may start")
  } finally {
    childProcess.spawn = originalSpawn
    syncBuiltinESMExports()
  }
  await assert.rejects(f.logs(), { code: "ENOENT" })
  await f.assertClean()
})

test("a sign-in agy failed on isn't run again in the background until another is stored", async t => {
  forgetStoredSignIn({ dead: true })
  t.after(() => forgetStoredSignIn({ dead: true }))
  const f = await fixture(t, { TEST_MODE: "fail", TEST_ERROR: "You are not logged in. Please sign in." })
  let clock = 0
  let stored = liveSignIn("explicit-auth-old")
  const read = createUsageReader(() => f.executable, { ...f.options, now: () => clock, signIn: async () => stored })
  assert.equal((await read()).signIn, "expired")
  assert.equal(isDead(stored), true, "only an explicit final auth rejection marks this live credential dead")
  const runs = (await f.logs()).length
  f.env.TEST_MODE = ""
  clock += 7 * 60 * 60 * 1000
  const held = await read()
  assert.equal(held.signIn, "expired")
  assert.equal((await f.logs()).length, runs)
  stored = liveSignIn("explicit-auth-new")
  const back = await read()
  assert.equal(back.windows.length, 1)
  assert.equal(back.signIn, "renewed")
  await f.assertClean()
})

test("renewable expired and near-expiry tokens wait for a chat to renew them, without starting agy", async t => {
  const f = await fixture(t, { TEST_MODE: "hang", TEST_ERROR: startupAuthLogs })
  let clock = Date.now()
  let stored
  const read = createUsageReader(() => f.executable, { ...f.options, now: () => clock, signIn: async () => stored })
  for (const remaining of [-1, 0, 30_000, 119_999]) {
    stored = { ...liveSignIn(`due-${remaining}`), expiresAt: clock + remaining, expired: remaining <= 0 }
    assert.deepEqual(await read(), { windows: [], error: DUE_FOR_RENEWAL, signIn: "kept" })
    assert.equal(isDead(stored), false)
  }
  clock += 24 * 3600_000
  assert.equal((await read()).error, DUE_FOR_RENEWAL, "polling never launches the expired credential")
  await assert.rejects(f.logs(), { code: "ENOENT" })
  f.env.TEST_MODE = ""
  stored = { ...liveSignIn("due-renewed-by-chat"), expiresAt: clock + 120_000 }
  const renewed = await read()
  assert.equal(renewed.windows[0].used, 25, "exactly two minutes is not below the renewal threshold")
  assert.equal(renewed.signIn, "kept", "waiting for renewal never falsely reported expired")
  assert.equal((await f.logs()).length, 2)
  await f.assertClean()
})

test("a nonrenewable token with one second left requires sign-in without starting the CLI", async t => {
  const f = await fixture(t)
  const clock = Date.now()
  let stored = { ...liveSignIn("nonrenewable-one-second"), canRenew: false, expiresAt: clock + 1000, expired: false }
  const read = createUsageReader(() => f.executable, { ...f.options, now: () => clock, signIn: async () => stored })
  for (let i = 0; i < 3; i++) {
    const result = await read()
    assert.deepEqual(result.windows, [])
    assert.equal(result.signIn, "expired", "a still-live but nonrenewable token cannot cover a usage query")
    assert.match(result.error, /about to expire[\s\S]*cannot be renewed[\s\S]*sign in again/i)
    assert.notEqual(result.error, DUE_FOR_RENEWAL, "waiting for a chat cannot renew a token without a refresh token")
  }
  assert.equal(stored.expired, false)
  assert.equal(isDead(stored), false, "preflight renewal limits are not an explicit CLI auth rejection")
  await assert.rejects(f.logs(), { code: "ENOENT" })
  stored = liveSignIn("nonrenewable-signed-in-again")
  const result = await read()
  assert.equal(result.windows[0].used, 25)
  assert.equal(result.signIn, "renewed")
  assert.equal((await f.logs()).length, 2)
  await f.assertClean()
})

test("a timeout with a live access token preserves the sign-in", async t => {
  const f = await fixture(t, { TEST_MODE: "hang", TEST_ERROR: "Waiting for browser authentication" })
  const live = { state: "present", fp: "live", canRenew: true, expiresAt: Date.now() + 3600_000, expired: false }
  const result = await createUsageReader(() => f.executable, { ...f.options, timeoutMs: 3000, signIn: async () => live })()
  assert.equal(result.signIn, "kept")
  await f.assertClean()
})

test("invalid and oversized stdout/stderr reports fail within the output budget", async t => {
  for (const [mode, expected, maxOutputBytes] of [
    ["malformed", /invalid usage report/, undefined],
    ["oversize", /size limit/, undefined],
    ["combined-output", /size limit/, 1000],
  ]) {
    const f = await fixture(t, { TEST_MODE: mode })
    await assert.rejects(fetchUsage(f.executable, { ...f.options, ...(maxOutputBytes ? { maxOutputBytes } : {}) }), expected)
    await f.assertClean()
  }
})

test("version/report hangs time out, terminate the process, and leave no workspace", async t => {
  for (const mode of ["version-hang", "hang"]) {
    const f = await fixture(t, { TEST_MODE: mode })
    const run = await timedOut(f, { version: mode === "version-hang" })
    // The runner must actually stop the child, not just stop waiting for it.
    for (const pid of await f.pids(run.children)) await waitForPidExit(pid)
    await f.assertClean()
  }
})

test("cancellation stops a running report and cleans its private workspace", async t => {
  const f = await fixture(t, { TEST_MODE: "hang" })
  const controller = new AbortController()
  const query = fetchUsage(f.executable, { ...f.options, signal: controller.signal })
  const cancelled = assert.rejects(query, error => {
    assert.match(error.message, /cancelled/)
    assert.equal(error.kind, "cancel")
    return true
  })
  try {
    await f.waitForReports(1)
  } finally {
    controller.abort()
  }
  await cancelled
  for (const pid of await f.pids([])) await waitForPidExit(pid)
  await f.assertClean()
  const alreadyAborted = new AbortController()
  alreadyAborted.abort()
  await assert.rejects(fetchUsage(f.executable, { ...f.options, signal: alreadyAborted.signal }), /cancelled/)
  await f.assertClean()
})

test("terminates owned pipe-inheriting descendants even when the CLI parent already exited", async t => {
  const f = await fixture(t, { TEST_MODE: "descendant" })
  await fetchUsage(f.executable, f.options)
  const pid = Number(await fs.readFile(f.env.TEST_DESCENDANT, "utf8"))
  if (process.platform === "win32") {
    await waitForPidExit(pid)
  } else {
    await waitForNotRunning(pid)
  }
  await f.assertClean()
})

test("missing executables and filesystem failures do not leak local paths", async t => {
  const f = await fixture(t)
  for (const executable of [null, path.join(f.env.TEST_LOG, "missing")]) {
    const result = await createUsageReader(() => executable, f.options)()
    assert.equal(result.windows.length, 0)
    assert.ok(result.error)
    assert.doesNotMatch(result.error, /agy-usage-test-/)
    await f.assertClean()
  }
  const result = await createUsageReader(() => f.executable, { ...f.options, tempRoot: f.executable })()
  assert.ok(result.error)
  assert.doesNotMatch(result.error, /agy-usage-test-/)
})

// Any attempted direct quota/OAuth request fails locally before reaching a socket.
// Check both fetch and Node's HTTP APIs so a swallowed fallback is still detected.
async function withoutNetwork(run) {
  const originalFetch = globalThis.fetch
  const originals = { httpRequest: http.request, httpGet: http.get, httpsRequest: https.request, httpsGet: https.get }
  const calls = []
  const blocked = input => {
    calls.push(String(input))
    throw new Error("the usage test forbids direct network access")
  }
  try {
    globalThis.fetch = blocked
    http.request = blocked
    http.get = blocked
    https.request = blocked
    https.get = blocked
    syncBuiltinESMExports()
    await run()
  } finally {
    globalThis.fetch = originalFetch
    http.request = originals.httpRequest
    http.get = originals.httpGet
    https.request = originals.httpsRequest
    https.get = originals.httpsGet
    syncBuiltinESMExports()
  }
  assert.deepEqual(calls, [], "neither Google quota nor OAuth may be called directly")
}

test("normal, region-refused and renewal-due usage paths make zero direct network requests", async t => {
  for (const mode of ["normal", "region", "due"]) {
    await t.test(mode, async t => {
      const refused = "Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location. secret@example.com https://secret.invalid/token"
      const f = await fixture(t, {
        TEST_MODE: mode === "region" ? "fail" : "",
        TEST_FAILURE_REPORT: JSON.stringify({ status: "ERROR", error: refused }),
        CLOUD_CODE_URL: "http://127.0.0.1:1/never-connect",
      })
      const stored = liveSignIn(`no-network-${mode}`)
      if (mode === "due") stored.expiresAt = Date.now() + 30_000
      const before = structuredClone(stored)
      await withoutNetwork(async () => {
        const read = createUsageReader(() => f.executable, { ...f.options, signIn: async () => stored })
        const result = await read()
        assert.equal(result.signIn, "kept")
        if (mode === "normal") {
          assert.equal(result.windows[0].used, 25)
          assert.equal(result.error, undefined)
        } else if (mode === "region") {
          assert.deepEqual(result.windows, [], "unavailable quota must not become 0% or 100%")
          assert.match(result.error, /not eligible[\s\S]*no direct API or TUI fallback/)
          assert.doesNotMatch(result.error, /secret|https:/)
        } else {
          assert.deepEqual(result, { windows: [], error: DUE_FOR_RENEWAL, signIn: "kept" })
        }
      })
      assert.deepEqual(stored, before, "usage must not renew or overwrite credentials")
      if (mode === "due") {
        await assert.rejects(f.logs(), { code: "ENOENT" })
      } else {
        assert.equal((await f.logs()).length, 2)
        assert.equal((await f.reportLogs()).length, 1)
      }
      await f.assertClean()
    })
  }
})

// Small caller waits exercise the same background path without waiting 17 seconds.
test("short-wait callers share the running query; its late result is cloned and consumed once", async t => {
  const f = await fixture(t, { TEST_MODE: "delay" })
  const completed = deferred()
  let completions = 0
  const read = createUsageReader(() => f.executable, {
    ...f.options, waitMs: 5,
    now: () => { completions++; completed.resolve(); return 1_000_000 },
  })
  const pending = await Promise.all([read(), read(), read()])
  for (const result of pending) assert.deepEqual(result, { windows: [], error: STILL_READING, signIn: "kept" })
  await f.waitForReports(1)
  assert.equal((await read()).error, STILL_READING, "refresh attaches to the running report rather than starting another")
  await completed.promise // now() is first used when the unobserved success is retained.
  const late = await read()
  assert.equal(late.windows[0].used, 25)
  late.windows[0].used = 99
  assert.equal((await f.logs()).length, 2)
  const before = completions // Consuming a late reply also reads now(); count only events after this point.
  assert.equal((await read()).error, STILL_READING, "consuming a late reply must not turn it into a normal cache")
  await f.waitForReports(2)
  await waitUntil(() => completions > before, "second background success was not retained")
  assert.equal((await f.logs()).length, 3)
  assert.equal((await read()).windows[0].used, 25, "a caller cannot mutate a future report")
  await f.assertClean()
})

test("a late success expires at three minutes; just-before-boundary results are still available", async t => {
  for (const age of [179_999, 180_000]) {
    const f = await fixture(t, { TEST_MODE: "delay" })
    let clock = 1_000_000
    const completed = deferred()
    let completions = 0
    const read = createUsageReader(() => f.executable, {
      ...f.options, waitMs: 5,
      now: () => { completions++; completed.resolve(); return clock },
    })
    assert.equal((await read()).error, STILL_READING)
    await completed.promise
    clock += age
    const reply = await read()
    if (age < 180_000) {
      assert.equal(reply.windows[0].used, 25)
      assert.equal((await f.reportLogs()).length, 1)
    } else {
      assert.equal(reply.error, STILL_READING)
      const before = completions
      await f.waitForReports(2)
      await waitUntil(() => completions > before, "replacement success never settled after the old result expired")
      assert.equal((await f.logs()).length, 3, "expired success causes another report, not another version check")
      assert.equal((await read()).windows[0].used, 25)
    }
    await f.assertClean()
  }
})

test("the default caller wait is 17 seconds, independent of the longer query deadline", async t => {
  const f = await fixture(t, { TEST_MODE: "delay" })
  const folder = deferred()
  const completed = deferred()
  const originalTimeout = globalThis.setTimeout
  const originalNow = Date.now
  const fixedNow = originalNow()
  const waits = []
  const read = createUsageReader(() => f.executable, {
    ...f.options, geminiDir: () => folder.promise,
    now: () => { completed.resolve(); return 1_000_000 },
  })
  try {
    Date.now = () => fixedNow
    globalThis.setTimeout = (callback, ms, ...args) => {
      if (ms === 17_000) {
        waits.push(ms)
        return originalTimeout(callback, 1, ...args)
      }
      return originalTimeout(callback, ms, ...args)
    }
    assert.equal((await read()).error, STILL_READING)
  } finally {
    Date.now = originalNow
    globalThis.setTimeout = originalTimeout
    folder.resolve({ gateway: false, dir: null })
  }
  assert.deepEqual(waits, [17_000])
  await completed.promise
  assert.equal((await read()).windows[0].used, 25, "caller timeout must leave the background query alive")
  await f.assertClean()
})

test("unobserved background failures retain timeout backoff, not a late success or expired sign-in", async t => {
  const f = await fixture(t, {
    TEST_MODE: "delay-fail", TEST_ERROR: startupAuthLogs,
    TEST_FAILURE_REPORT: JSON.stringify({ status: "ERROR", error: "quota request timed out" }),
  })
  const stored = { ...liveSignIn("unobserved-timeout"), expiresAt: 0 }
  let clock = 1_000_000
  let settlements = 0
  const read = createUsageReader(() => f.executable, {
    ...f.options, waitMs: 5, signIn: async () => stored,
    now: () => { settlements++; return clock },
  })
  assert.equal((await read()).error, STILL_READING)
  await waitUntil(() => settlements === 1, "background failure never settled")
  const failed = await read()
  assert.deepEqual(failed.windows, [])
  assert.equal(failed.signIn, "kept")
  assert.match(failed.error, /timed out/)
  assert.equal(isDead(stored), false)
  assert.equal((await f.reportLogs()).length, 1)
  f.env.TEST_MODE = "delay"
  clock += 60_000
  assert.equal((await read()).error, STILL_READING)
  const before = settlements
  await f.waitForReports(2)
  await waitUntil(() => settlements > before, "background retry never settled")
  assert.equal((await read()).windows[0].used, 25)
  assert.equal((await f.logs()).length, 3)
  await f.assertClean()
})

test("credential changes during a query discard both old success and old auth failure before settlement", async t => {
  for (const mode of ["delay", "delay-fail"]) {
    forgetStoredSignIn({ dead: true })
    t.after(() => forgetStoredSignIn({ dead: true }))
    const f = await fixture(t, { TEST_MODE: mode, TEST_ERROR: "Authentication required secret@example.com" })
    const old = liveSignIn(`settlement-old-${mode}`)
    let stored = old
    const observations = []
    const read = createUsageReader(() => f.executable, {
      ...f.options,
      signIn: async options => { observations.push(options); return stored },
    })
    const query = read()
    await f.waitForReports(1)
    stored = liveSignIn(`settlement-new-${mode}`)
    // No second refresh: settlement itself must notice the new credentials.
    const stale = await query
    assert.deepEqual(stale.windows, [])
    assert.equal(stale.signIn, "kept")
    assert.match(stale.error, /changed while quota was being read/)
    assert.ok(observations.length >= 2)
    assert.ok(observations.every(options => options.fresh === true), "preflight and settlement must bypass the sign-in cache")
    assert.equal(isDead(old), false, "an obsolete explicit auth failure must not mark any credential dead")
    assert.equal(isDead(stored), false)
    f.env.TEST_MODE = ""
    f.env.TEST_REPORT = JSON.stringify(report([group([bucket({ remaining_fraction: 0.5 })])]))
    assert.equal((await read()).windows[0].used, 50, "new credentials must neither receive old success nor inherit backoff")
    assert.equal((await f.logs()).length, 3)
    await f.assertClean()
  }
})

test("a new credential observed mid-flight aborts the old generation without sharing its result", async t => {
  const f = await fixture(t, { TEST_MODE: "hang", TEST_ERROR: "Authentication required" })
  const old = liveSignIn("abort-old-generation")
  let stored = old
  const read = createUsageReader(() => f.executable, { ...f.options, signIn: async () => stored })
  const oldQuery = read()
  await f.waitForReports(1)
  const oldPid = (await f.reportLogs())[0].pid
  stored = liveSignIn("abort-new-generation")
  f.env.TEST_MODE = ""
  f.env.TEST_REPORT = JSON.stringify(report([group([bucket({ remaining_fraction: 0.5 })])]))
  const current = await read()
  assert.equal(current.windows[0].used, 50)
  assert.equal(current.signIn, "kept")
  const stale = await oldQuery
  assert.deepEqual(stale.windows, [])
  assert.match(stale.error, /changed while quota was being read/)
  assert.equal(isDead(old), false)
  assert.equal(isDead(stored), false)
  await waitForPidExit(oldPid)
  assert.equal((await f.logs()).length, 3)
  await f.assertClean()
})

test("an older deferred sign-in observation cannot abort or replace a newer credential query", async t => {
  const f = await fixture(t, { TEST_MODE: "delay", TEST_DELAY_MS: "500" })
  const firstRead = deferred()
  const old = liveSignIn("observation-old")
  const current = liveSignIn("observation-new")
  let reads = 0
  const read = createUsageReader(() => f.executable, {
    ...f.options,
    signIn: async options => {
      assert.equal(options.fresh, true)
      if (++reads === 1) return firstRead.promise
      return current
    },
  })
  const staleQuery = read()
  const newQuery = read()
  await f.waitForReports(1)
  firstRead.resolve(old)
  const stale = await staleQuery
  assert.deepEqual(stale.windows, [])
  assert.match(stale.error, /changed while quota was being read/)
  assert.equal((await newQuery).windows[0].used, 25, "the old asynchronous observation must not cancel the newer report")
  assert.equal((await f.logs()).length, 2, "only the newer credential starts a CLI query")
  await f.assertClean()
})

test("late successes are not reused after credential state, fingerprint, CLI path or binary changes", async t => {
  for (const change of ["state", "fingerprint", "path", "binary"]) {
    const f = await fixture(t, { TEST_MODE: "delay" })
    let executable = f.executable
    let stored = liveSignIn(`late-${change}`)
    const originalClock = Date.now()
    const completed = deferred()
    let completions = 0
    // Unknown expiry skips renewal checks, so now() observes only late settlement.
    stored.expiresAt = 0
    const read = createUsageReader(() => executable, {
      ...f.options, waitMs: 5, signIn: async () => stored,
      now: () => { completions++; completed.resolve(); return originalClock },
    })
    assert.equal((await read()).error, STILL_READING)
    await completed.promise
    if (change === "state") {
      stored = { state: "unknown" }
    } else if (change === "fingerprint") {
      stored = { ...stored, fp: "new-late-fingerprint" }
    } else if (change === "path") {
      executable = path.join(f.directory, process.platform === "win32" ? "another agy.cmd" : "another agy")
      await fs.copyFile(f.executable, executable)
    } else {
      await f.changeBinary()
    }
    f.env.TEST_REPORT = JSON.stringify(report([group([bucket({ remaining_fraction: 0.5 })])]))
    const before = completions
    assert.equal((await read()).error, STILL_READING, `${change} must invalidate the held success`)
    await f.waitForReports(2)
    await waitUntil(() => completions > before, "the new identity's background success was not retained")
    assert.equal((await read()).windows[0].used, 50)
    const versions = (await f.logs()).filter(log => log.version).length
    assert.equal(versions, change === "path" || change === "binary" ? 2 : 1)
    await f.assertClean()
  }
})

test("default-home file sign-in changes invalidate old late successes and held failures", async t => {
  const platforms = [
    { platform: "linux", ssh: false },
    { platform: "freebsd", ssh: false },
    { platform: "darwin", ssh: true },
    { platform: "win32", ssh: true },
  ]
  for (const { platform, ssh } of platforms) {
    for (const previous of ["late", "held"]) {
      await t.test(`${platform}${ssh ? " SSH" : ""}: ${previous}`, async t => {
        const f = await fixture(t, {
          TEST_MODE: previous === "late" ? "delay" : "fail",
          TEST_ERROR: "connection reset secret@example.com https://secret.invalid/token",
        })
        const home = path.join(f.directory, "default-home")
        const file = tokenFile(home)
        // No inherited process.env or explicit account home: this exercises
        // default-home detection without reading the user's home or keyring.
        const env = { HOME: home }
        if (ssh) env.SSH_CONNECTION = "127.0.0.1 1234 127.0.0.1 22"
        if (platform === "win32") {
          env.USERPROFILE = home
          env.HOME = path.join(f.directory, "different-home")
        }
        let keyringReads = 0
        const readFileSignIn = () => readStoredSignIn({
          env, platform, home: null,
          exec: async () => { keyringReads++; throw new Error("real keyring access is forbidden") },
        })
        assert.deepEqual(await readFileSignIn(), { state: ssh ? "missing" : "unknown" }, "SSH requires a token file; non-SSH platforms may have other credential storage")
        await fs.mkdir(path.dirname(file), { recursive: true })
        const tokenText = account => JSON.stringify({
          token: { access_token: `synthetic-access-${account}`, refresh_token: `synthetic-refresh-${account}`, expiry: "0001-01-01T00:00:00Z" },
          auth_method: "consumer",
        })
        const originalToken = tokenText("first")
        await fs.writeFile(file, originalToken, "utf8")
        const original = await readFileSignIn()
        assert.equal(original.state, "present")
        assert.match(original.fp, /^[a-f0-9]{32}$/)
        assert.equal(original.expiresAt, 0)
        let clockReads = 0
        const read = createUsageReader(() => f.executable, {
          ...f.options, waitMs: 5,
          signIn: async options => { assert.equal(options.fresh, true); return readFileSignIn() },
          now: () => { clockReads++; return 1_000_000 },
        })
        assert.equal((await read()).error, STILL_READING)
        await waitUntil(() => clockReads === 1, "the first file-backed query did not settle")
        if (previous === "held") {
          const failure = await read()
          assert.deepEqual(failure.windows, [])
          assert.equal(failure.signIn, "kept")
          assert.match(failure.error, /network or proxy/)
          assert.doesNotMatch(failure.error, /secret|https:/)
        }
        assert.equal((await f.reportLogs()).length, 1)

        const replacementToken = tokenText("second")
        await fs.writeFile(file, replacementToken, "utf8")
        const replacement = await readFileSignIn()
        assert.equal(replacement.state, "present")
        assert.notEqual(replacement.fp, original.fp, "the actual default token file must determine usage identity")
        f.env.TEST_MODE = "delay"
        f.env.TEST_REPORT = JSON.stringify(report([group([bucket({ remaining_fraction: 0.5 })])]))
        const before = clockReads
        assert.equal((await read()).error, STILL_READING, `new file credentials must discard old ${previous} state immediately`)
        await f.waitForReports(2)
        await waitUntil(() => clockReads > before, "the replacement file-backed query did not settle")
        assert.equal((await read()).windows[0].used, 50)
        assert.equal((await f.logs()).length, 3, "only version metadata, never old account results, is reusable")
        assert.equal(keyringReads, 0, "Linux/other platforms and SSH file login must not consult the system keyring")
        assert.equal(await fs.readFile(file, "utf8"), replacementToken, "usage must not rewrite the stored token")
        await f.assertClean()
      })
    }
  }
})

test("non-SSH macOS and Windows prefer the mocked keyring over a default-home token file", async t => {
  for (const platform of ["darwin", "win32"]) {
    const f = await fixture(t)
    const home = path.join(f.directory, "default-home")
    const file = tokenFile(home)
    await fs.mkdir(path.dirname(file), { recursive: true })
    const fileToken = JSON.stringify({ token: { access_token: "synthetic-file-only", expiry: "0001-01-01T00:00:00Z" } })
    const keyringToken = JSON.stringify({ token: { access_token: "synthetic-keyring-only", refresh_token: "synthetic-refresh", expiry: "0001-01-01T00:00:00Z" } })
    await fs.writeFile(file, fileToken, "utf8")
    const calls = []
    const read = () => readStoredSignIn({
      platform, home: null, env: { HOME: home, USERPROFILE: home },
      exec: async (executable, args) => {
        calls.push({ executable, args })
        if (platform === "darwin") return { code: 0, stdout: keyringToken }
        return { code: 0, stdout: `OK ${Buffer.from(keyringToken).toString("base64")}` }
      },
    })
    const original = await read()
    assert.equal(original.state, "present")
    assert.equal(original.canRenew, true, "the default file lacks a refresh token; only the mocked keyring has one")
    await fs.writeFile(file, JSON.stringify({ token: { access_token: "synthetic-other-file" } }), "utf8")
    assert.deepEqual(await read(), original, "a default file change must not replace a non-SSH keyring identity")
    assert.equal(calls.length, 2)
    assert.equal(calls[0].executable, platform === "darwin" ? "/usr/bin/security" : "powershell.exe")
    await assert.rejects(f.logs(), { code: "ENOENT" })
    await f.assertClean()
  }
})

test("account homes isolate late work even when credential fingerprints match", async t => {
  const f = await fixture(t, { TEST_MODE: "delay" })
  const homeA = path.join(f.directory, "account-a")
  const homeB = path.join(f.directory, "account-b")
  await fs.mkdir(homeA)
  await fs.mkdir(homeB)
  const completions = []
  const homesRead = []
  const read = createUsageReader(() => f.executable, {
    ...f.options, waitMs: 5,
    signIn: async () => { homesRead.push(currentHome()); return { state: "present", fp: "same-fingerprint", canRenew: true, expiresAt: 0 } },
    now: () => { completions.push(currentHome()); return 1_000_000 },
  })
  assert.equal((await inAccount(homeA, read)).error, STILL_READING)
  await waitUntil(() => completions.includes(homeA), "account A never completed in its own context")
  f.env.TEST_REPORT = JSON.stringify(report([group([bucket({ remaining_fraction: 0.5 })])]))
  assert.equal((await inAccount(homeB, read)).error, STILL_READING, "B must not consume A's late success")
  await waitUntil(() => completions.includes(homeB), "account B never completed in its own context")
  assert.equal((await inAccount(homeB, read)).windows[0].used, 50)
  const logs = await f.reportLogs()
  assert.deepEqual(logs.map(log => log.home), [homeA, homeB])
  for (const log of logs) {
    assert.equal(log.ssh, "127.0.0.1 0 127.0.0.1 0")
    if (process.platform === "win32") assert.equal(log.userprofile, log.home)
  }
  assert.ok(homesRead.includes(homeA) && homesRead.includes(homeB))
  await f.assertClean()
})

test("switching account home aborts a shared reader's pending work even with the same fingerprint", async t => {
  const f = await fixture(t, { TEST_MODE: "hang" })
  const homeA = path.join(f.directory, "pending-account-a")
  const homeB = path.join(f.directory, "pending-account-b")
  await fs.mkdir(homeA)
  await fs.mkdir(homeB)
  const stored = liveSignIn("pending-same-account-fp")
  const read = createUsageReader(() => f.executable, { ...f.options, signIn: async () => stored })
  const oldQuery = inAccount(homeA, read)
  await f.waitForReports(1)
  const pid = (await f.reportLogs())[0].pid
  f.env.TEST_MODE = ""
  f.env.TEST_REPORT = JSON.stringify(report([group([bucket({ remaining_fraction: 0.5 })])]))
  assert.equal((await inAccount(homeB, read)).windows[0].used, 50)
  const stale = await oldQuery
  assert.deepEqual(stale.windows, [])
  assert.equal(stale.signIn, "kept")
  assert.match(stale.error, /changed while quota was being read/)
  await waitForPidExit(pid)
  assert.deepEqual((await f.reportLogs()).map(log => log.home), [homeA, homeB])
  await f.assertClean()
})

test("distinct per-account readers run concurrently without cancelling each other", async t => {
  const f = await fixture(t, { TEST_MODE: "delay" })
  const homes = [path.join(f.directory, "parallel-a"), path.join(f.directory, "parallel-b")]
  for (const home of homes) await fs.mkdir(home)
  const readers = homes.map(() => createUsageReader(() => f.executable, { ...f.options, signIn: async () => liveSignIn("parallel-same-fp") }))
  const replies = await Promise.all(homes.map((home, index) => inAccount(home, readers[index])))
  for (const reply of replies) assert.equal(reply.windows[0].used, 25)
  replies[0].windows[0].used = 99
  assert.equal(replies[1].windows[0].used, 25)
  assert.deepEqual((await f.reportLogs()).map(log => log.home).sort(), [...homes].sort())
  await f.assertClean()
})

test("successful versions are cached; changing mtime or size at the same path invalidates the cache", async t => {
  const f = await fixture(t)
  assert.equal((await fetchUsage(f.executable, f.options)).windows[0].used, 25)
  f.env.TEST_MODE = "version-fail"
  assert.equal((await fetchUsage(f.executable, f.options)).windows[0].used, 25, "cached version avoids an unnecessary second version child")
  assert.equal((await f.logs()).filter(log => log.version).length, 1)

  f.env.TEST_MODE = ""
  await f.changeBinary({ mtimeOnly: true })
  assert.equal((await fetchUsage(f.executable, f.options)).windows[0].used, 25)
  assert.equal((await f.logs()).filter(log => log.version).length, 2, "mtime-only changes invalidate a version")

  // Preserve a filesystem-representable timestamp, then alter only file size.
  const fixedTime = new Date("2026-01-01T00:00:00Z")
  await fs.utimes(f.executable, fixedTime, fixedTime)
  await fetchUsage(f.executable, f.options)
  const before = await fs.stat(f.executable)
  await f.changeBinary({ preserveMtime: true })
  const after = await fs.stat(f.executable)
  assert.equal(after.mtimeMs, before.mtimeMs)
  assert.notEqual(after.size, before.size)
  await fetchUsage(f.executable, f.options)
  assert.equal((await f.logs()).filter(log => log.version).length, 4, "size-only changes invalidate a version")
  await f.assertClean()
})

test("version cache keys follow the real binary path through a directory alias", async t => {
  const f = await fixture(t)
  const realDir = path.join(f.directory, "real bin")
  const aliasDir = path.join(f.directory, "alias bin")
  await fs.mkdir(realDir)
  const executable = path.join(realDir, path.basename(f.executable))
  await fs.rename(f.executable, executable)
  try {
    await fs.symlink(realDir, aliasDir, process.platform === "win32" ? "junction" : "dir")
  } catch (error) {
    if (!["EPERM", "EACCES", "ENOTSUP"].includes(error.code)) throw error
    t.skip(`filesystem cannot create the directory alias required by this test (${error.code})`)
    return
  }
  await fetchUsage(executable, f.options)
  await fetchUsage(path.join(aliasDir, path.basename(executable)), f.options)
  assert.equal((await f.logs()).filter(log => log.version).length, 1)
  assert.equal((await f.reportLogs()).length, 2)
  await f.assertClean()
})

test("failed, unverified and timed-out versions are never cached", async t => {
  for (const mode of ["version-fail", "unverified", "version-hang"]) {
    const f = await fixture(t, {
      TEST_MODE: mode === "unverified" ? "" : mode,
      TEST_VERSION: mode === "unverified" ? "garbage" : "1.3.5",
      TEST_ERROR: "unrecognized secret@example.com https://secret.invalid/token",
    })
    if (mode === "version-hang") {
      const run = await timedOut(f, { version: true })
      for (const pid of await f.pids(run.children)) await waitForPidExit(pid)
    } else {
      await assert.rejects(fetchUsage(f.executable, f.options), error => {
        assert.doesNotMatch(error.message, /secret|https:|agy-usage-test-/)
        return true
      })
    }
    assert.equal((await f.reportLogs()).length, 0)
    const before = (await f.logs()).filter(log => log.version).length
    f.env.TEST_MODE = ""
    f.env.TEST_VERSION = "1.3.5"
    assert.equal((await fetchUsage(f.executable, f.options)).windows[0].used, 25)
    assert.equal((await f.logs()).filter(log => log.version).length, before + 1)
    await f.assertClean()
  }
})

test("usage defaults to a 45-second total budget and clamps environment/option values at 120 seconds", async t => {
  const f = await fixture(t)
  const cases = [
    { name: "default", envMs: undefined, expected: 45 },
    { name: "invalid environment", envMs: "invalid", expected: 45 },
    { name: "nonpositive", envMs: "-1", expected: 45 },
    { name: "environment override", envMs: "65000", expected: 65 },
    { name: "environment ceiling", envMs: "999999", expected: 120 },
    { name: "option ceiling", envMs: "65000", optionMs: 999999, expected: 120 },
    { name: "explicit option", envMs: "65000", optionMs: 10_000, expected: 10 },
  ]
  const originalNow = Date.now
  const fixedNow = originalNow()
  try {
    // Freeze only the parent's deadline clock; children still run and exit normally.
    Date.now = () => fixedNow
    for (const entry of cases) {
      const options = { ...f.options, env: { ...f.env, AGY_BRIDGE_USAGE_TIMEOUT_MS: entry.envMs } }
      if (entry.optionMs !== undefined) options.timeoutMs = entry.optionMs
      assert.equal((await fetchUsage(f.executable, options)).windows[0].used, 25)
      const logs = await f.reportLogs()
      const args = logs.at(-1).args
      assert.equal(args[args.indexOf("--print-timeout") + 1], `${entry.expected}s`, entry.name)
    }
  } finally {
    Date.now = originalNow
  }
  assert.equal((await f.logs()).filter(log => log.version).length, 1)
  await f.assertClean()
})

test("a never-settling geminiDir times out without spawning, and clears its abort listener and timer", { timeout: 5000 }, async t => {
  const f = await fixture(t)
  const observed = observeFolderPreparation(t)
  const controller = new AbortController()
  const signal = controller.signal
  const initialListeners = getEventListeners(signal, "abort").length
  const entered = deferred()
  const never = new Promise(() => {})
  const query = fetchUsage(f.executable, {
    ...f.options, timeoutMs: 40, signal,
    geminiDir: executable => {
      assert.equal(executable, f.executable)
      entered.resolve()
      return never
    },
  })
  const rejected = assert.rejects(query, error => {
    assert.equal(error.kind, "timeout")
    assert.match(error.message, /timed out/)
    return true
  })
  await entered.promise
  assert.equal(getEventListeners(signal, "abort").length, initialListeners + 1)
  await rejected
  assert.equal(getEventListeners(signal, "abort").length, initialListeners)
  observed.assertFolderTimerCleared()
  observed.assertNotStarted()
  controller.abort() // An abort after timeout must have no leftover folder listener.
  await new Promise(resolve => setImmediate(resolve))
  await assert.rejects(f.logs(), { code: "ENOENT" })
  await f.assertClean()
})

test("late directory resolution after timeout or cancellation never resumes the CLI query", { timeout: 5000 }, async t => {
  for (const interruption of ["timeout", "cancel"]) {
    await t.test(interruption, async t => {
      const f = await fixture(t)
      const observed = observeFolderPreparation(t)
      const folder = deferred()
      const entered = deferred()
      const controller = new AbortController()
      const signal = controller.signal
      const initialListeners = getEventListeners(signal, "abort").length
      const query = fetchUsage(f.executable, {
        ...f.options, signal, timeoutMs: interruption === "timeout" ? 40 : 5000,
        geminiDir: () => { entered.resolve(); return folder.promise },
      })
      const rejected = assert.rejects(query, error => {
        assert.equal(error.kind, interruption)
        assert.match(error.message, interruption === "timeout" ? /timed out/ : /cancelled/)
        return true
      })
      await entered.promise
      assert.equal(getEventListeners(signal, "abort").length, initialListeners + 1)
      if (interruption === "cancel") controller.abort()
      await rejected
      assert.equal(getEventListeners(signal, "abort").length, initialListeners)
      observed.assertFolderTimerCleared()
      observed.assertNotStarted()

      folder.resolve({ gateway: true, dir: path.join(f.directory, "late-safe-folder") })
      await new Promise(resolve => setImmediate(resolve))
      await new Promise(resolve => setImmediate(resolve))
      observed.assertNotStarted()
      assert.equal(getEventListeners(signal, "abort").length, initialListeners)
      await assert.rejects(f.logs(), { code: "ENOENT" })
      await f.assertClean()
    })
  }
})

test("directory preparation abort is cancel and already-aborted signals keep the existing folder-read behavior", { timeout: 5000 }, async t => {
  const f = await fixture(t)
  const observed = observeFolderPreparation(t)
  const entered = deferred()
  const controller = new AbortController()
  const signal = controller.signal
  const initialListeners = getEventListeners(signal, "abort").length
  let folderReads = 0
  const geminiDir = () => {
    folderReads++
    entered.resolve()
    return new Promise(() => {})
  }
  const query = fetchUsage(f.executable, { ...f.options, signal, geminiDir, timeoutMs: 5000 })
  const rejected = assert.rejects(query, error => {
    assert.equal(error.kind, "cancel")
    assert.match(error.message, /cancelled/)
    return true
  })
  await entered.promise
  assert.equal(getEventListeners(signal, "abort").length, initialListeners + 1)
  controller.abort()
  await rejected
  assert.equal(getEventListeners(signal, "abort").length, initialListeners)
  observed.assertFolderTimerCleared()
  await assert.rejects(fetchUsage(f.executable, { ...f.options, signal, geminiDir, timeoutMs: 5000 }), error => {
    assert.equal(error.kind, "cancel")
    return true
  })
  assert.equal(folderReads, 2, "the existing Promise.race still observes geminiDir once per fetch, even when already aborted")
  assert.equal(getEventListeners(signal, "abort").length, initialListeners)
  observed.assertNotStarted()
  await assert.rejects(f.logs(), { code: "ENOENT" })
  await f.assertClean()
})

test("directory-stage reader cancellation keeps the credential alive and never enters failure backoff", { timeout: 5000 }, async t => {
  const f = await fixture(t)
  const observed = observeFolderPreparation(t)
  const entered = deferred()
  const folder = deferred()
  const controller = new AbortController()
  const stored = liveSignIn("folder-stage-cancel")
  let folderReads = 0
  const read = createUsageReader(() => f.executable, {
    ...f.options, signal: controller.signal, timeoutMs: 5000, signIn: async () => stored,
    geminiDir: () => { folderReads++; entered.resolve(); return folder.promise },
  })
  // Observe the actual composed signal that fetchUsage attaches to, without
  // replacing AbortController or its listener implementation.
  const addListener = t.mock.method(AbortSignal.prototype, "addEventListener")
  const query = read()
  await entered.promise
  const listeners = addListener.mock.calls.filter(call => call.arguments[0] === "abort")
  assert.equal(listeners.length, 1)
  const folderSignal = listeners[0].this
  assert.equal(getEventListeners(folderSignal, "abort").length, 1)
  controller.abort()
  const cancelled = await query
  assert.deepEqual(cancelled.windows, [])
  assert.equal(cancelled.signIn, "kept")
  assert.match(cancelled.error, /cancelled/)
  assert.equal(isDead(stored), false)
  assert.equal(getEventListeners(folderSignal, "abort").length, 0)
  observed.assertFolderTimerCleared()
  observed.assertNotStarted()
  assert.match((await read()).error, /cancelled/)
  assert.equal(folderReads, 2, "a fresh fetch starts immediately rather than reusing a held cancellation")
  assert.equal(isDead(stored), false)

  folder.resolve({ gateway: false, dir: null })
  await new Promise(resolve => setImmediate(resolve))
  observed.assertNotStarted()
  await assert.rejects(f.logs(), { code: "ENOENT" })
  await f.assertClean()
})

test("successful and failed directory preparation remove their deadline timer and abort listener", async t => {
  for (const result of ["success", "failure"]) {
    await t.test(result, async t => {
      const f = await fixture(t)
      const observed = observeFolderPreparation(t)
      const controller = new AbortController()
      const signal = controller.signal
      const initialListeners = getEventListeners(signal, "abort").length
      if (result === "success") {
        const reply = await fetchUsage(f.executable, { ...f.options, signal, geminiDir: async () => ({ gateway: false, dir: null }) })
        assert.equal(reply.windows[0].used, 25)
        assert.equal((await f.logs()).length, 2)
      } else {
        await assert.rejects(fetchUsage(f.executable, {
          ...f.options, signal,
          geminiDir: async () => { throw new Error("synthetic directory preparation failure") },
        }), /synthetic directory preparation failure/)
        observed.assertNotStarted()
      }
      observed.assertFolderTimerCleared()
      assert.equal(getEventListeners(signal, "abort").length, initialListeners)
      controller.abort()
      await f.assertClean()
    })
  }
})

test("folder resolution and --version spend the report's deadline rather than getting independent budgets", async t => {
  const f = await fixture(t)
  const originalNow = Date.now
  const originalSpawn = childProcess.spawn
  const fakeNow = originalNow()
  let elapsed = 0
  let folderCalls = 0
  try {
    Date.now = () => fakeNow + elapsed
    childProcess.spawn = (file, args, options) => {
      const child = originalSpawn(file, args, options)
      if (args.some(arg => String(arg).includes("--version"))) {
        child.once("close", () => { elapsed += 5000 })
      }
      return child
    }
    syncBuiltinESMExports()
    assert.equal((await fetchUsage(f.executable, {
      ...f.options,
      geminiDir: async () => { folderCalls++; elapsed += 7000; return { gateway: false, dir: null } },
    })).windows[0].used, 25)
  } finally {
    Date.now = originalNow
    childProcess.spawn = originalSpawn
    syncBuiltinESMExports()
  }
  assert.equal(folderCalls, 1)
  const args = (await f.reportLogs())[0].args
  assert.equal(args[args.indexOf("--print-timeout") + 1], "33s", "45s minus folder 7s minus version 5s")
  await f.assertClean()
})

test("a version timeout preserves a live credential and retries after one minute with a fresh version check", async t => {
  const f = await fixture(t, {
    TEST_MODE: "version-hang", TEST_ERROR: "Authentication required\n" + startupAuthLogs,
    AGY_BRIDGE_USAGE_TIMEOUT_MS: "600",
  })
  const stored = { ...liveSignIn("version-timeout-live"), expiresAt: 0 }
  let clock = 1_000_000
  const read = createUsageReader(() => f.executable, {
    ...f.options, now: () => clock, signIn: async () => stored,
  })
  const timedOut = await read()
  assert.deepEqual(timedOut.windows, [])
  assert.equal(timedOut.signIn, "kept")
  assert.match(timedOut.error, /timed out/)
  assert.equal(isDead(stored), false)
  assert.equal((await f.reportLogs()).length, 0)
  f.env.TEST_MODE = ""
  f.env.AGY_BRIDGE_USAGE_TIMEOUT_MS = "5000"
  clock += 59_999
  assert.equal((await read()).error, timedOut.error)
  clock++
  assert.equal((await read()).windows[0].used, 25)
  assert.equal((await f.reportLogs()).length, 1)
  await f.assertClean()
})

test("a version check exhausting the deadline is timeout, never auth, and cannot start /usage", async t => {
  const f = await fixture(t)
  const originalNow = Date.now
  const originalSpawn = childProcess.spawn
  const fakeNow = originalNow()
  let elapsed = 0
  try {
    Date.now = () => fakeNow + elapsed
    childProcess.spawn = (file, args, options) => {
      const child = originalSpawn(file, args, options)
      if (args.some(arg => String(arg).includes("--version"))) {
        child.once("close", () => { elapsed = 45_000 })
      }
      return child
    }
    syncBuiltinESMExports()
    await assert.rejects(fetchUsage(f.executable, f.options), error => {
      assert.equal(error.kind, "timeout")
      assert.match(error.message, /timed out/)
      return true
    })
  } finally {
    Date.now = originalNow
    childProcess.spawn = originalSpawn
    syncBuiltinESMExports()
  }
  assert.deepEqual((await f.logs()).map(log => log.args), [["--version"]])
  await f.assertClean()
})

test("gateway usage passes only top-level --gemini_dir and keeps the dedicated usage agent", async t => {
  const f = await fixture(t)
  const directory = path.join(f.directory, "Google account 目录")
  await fs.mkdir(directory)
  const observed = []
  await fetchUsage(f.executable, {
    ...f.options, geminiDir: async executable => { observed.push(executable); return { gateway: true, dir: directory } },
  })
  assert.deepEqual(observed, [f.executable])
  const logs = await f.logs()
  assert.deepEqual(logs[0].args, ["--version"], "gateway compatibility must not launch ACP help")
  assert.deepEqual(logs[1].args.slice(0, 8), ["--gemini_dir", directory, "-p", "/usage", "--output-format", "json", "--agent", "magpie-usage"])
  assert.equal(logs[1].geminiDir, directory)
  await fetchUsage(f.executable, { ...f.options, geminiDir: async () => ({ gateway: false, dir: directory }) })
  const plain = (await f.reportLogs())[1]
  assert.equal(plain.geminiDir, null, "gateway disabled must not apply the gateway-only directory")
  assert.equal(plain.args[0], "-p")
  await f.assertClean()
})

test("gateway without a safe directory fails before any CLI launch; unknown flags never retry unsafely", async t => {
  const f = await fixture(t)
  const options = { ...f.options, geminiDir: async () => ({ gateway: true, dir: null }) }
  const result = await createUsageReader(() => f.executable, options)()
  assert.equal(result.signIn, "kept")
  assert.deepEqual(result.windows, [])
  assert.match(result.error, /gateway[\s\S]*--gemini_dir/)
  await assert.rejects(f.logs(), { code: "ENOENT" })

  for (const message of ["unknown flag: --gemini_dir", "flag provided but not defined: -gemini_dir", "unrecognized option --gemini-dir"]) {
    const g = await fixture(t, { TEST_MODE: "fail", TEST_ERROR: `${message} secret@example.com` })
    const error = await createUsageReader(() => g.executable, {
      ...g.options, geminiDir: async () => ({ gateway: true, dir: path.join(g.directory, "safe") }),
    })()
    assert.deepEqual(error.windows, [])
    assert.equal(error.signIn, "kept")
    assert.match(error.error, /gateway[\s\S]*--gemini_dir/)
    assert.doesNotMatch(error.error, /secret|agy-usage-test-/)
    assert.equal((await g.logs()).length, 2, "must never fall back to the gateway's original directory or a TUI")
    await g.assertClean()
  }
  await f.assertClean()
})

test("gateway-free directories preserve file sign-in and leave original user configuration untouched", async t => {
  const f = await fixture(t)
  const home = path.join(f.directory, "fake-home")
  const source = path.join(home, ".gemini")
  const configDir = path.join(source, "config")
  const tokenDir = path.join(source, "antigravity-cli")
  await fs.mkdir(configDir, { recursive: true })
  await fs.mkdir(tokenDir)
  await fs.mkdir(path.join(source, "antigravity", "conversations"), { recursive: true })
  const config = { gateway: { enabled: true, endpoint: "http://127.0.0.1:1" }, models: ["gateway-model"], telemetry: false }
  const originalConfig = JSON.stringify(config, null, 2)
  const token = JSON.stringify({ token: { access_token: "synthetic-test-token", refresh_token: "synthetic-test-refresh" } })
  await fs.writeFile(path.join(configDir, "config.json"), originalConfig, "utf8")
  await fs.writeFile(path.join(tokenDir, "antigravity-oauth-token"), token, "utf8")
  await fs.writeFile(path.join(configDir, "other.json"), "{}", "utf8")
  const directory = gatewayFreeDir(home, { XDG_STATE_HOME: path.join(f.directory, "state") })
  assert.ok(directory, "safe gateway directory must be available on this platform")
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(directory, "config", "config.json"), "utf8")), { telemetry: false })
  assert.equal(await fs.readFile(path.join(directory, "antigravity-cli", "antigravity-oauth-token"), "utf8"), token)
  assert.equal(await fs.readFile(path.join(directory, "config", "other.json"), "utf8"), "{}")
  await fetchUsage(f.executable, { ...f.options, geminiDir: async () => ({ gateway: true, dir: directory }) })
  assert.equal((await f.reportLogs())[0].geminiDir, directory)
  assert.equal(await fs.readFile(path.join(configDir, "config.json"), "utf8"), originalConfig)
  assert.equal(await fs.readFile(path.join(tokenDir, "antigravity-oauth-token"), "utf8"), token)
  await f.assertClean()
})

test("CLI path and same-path binary changes abort in-flight work instead of reusing it", async t => {
  for (const change of ["path", "binary"]) {
    const f = await fixture(t, { TEST_MODE: "hang" })
    let executable = f.executable
    const read = createUsageReader(() => executable, f.options)
    const staleQuery = read()
    await f.waitForReports(1)
    const pid = (await f.reportLogs())[0].pid
    if (change === "path") {
      executable = path.join(f.directory, process.platform === "win32" ? "updated agy.cmd" : "updated agy")
      await fs.copyFile(f.executable, executable)
    } else {
      await f.changeBinary()
    }
    f.env.TEST_MODE = ""
    f.env.TEST_REPORT = JSON.stringify(report([group([bucket({ remaining_fraction: 0.5 })])]))
    assert.equal((await read()).windows[0].used, 50)
    const stale = await staleQuery
    assert.deepEqual(stale.windows, [])
    assert.equal(stale.signIn, "kept")
    assert.match(stale.error, /changed while quota was being read/)
    await waitForPidExit(pid)
    assert.equal((await f.logs()).filter(log => log.version).length, 2)
    await f.assertClean()
  }
})

test("reader cancellation is not auth, creates no backoff and releases all owned processes", async t => {
  const f = await fixture(t, { TEST_MODE: "hang", TEST_ERROR: startupAuthLogs })
  const controller = new AbortController()
  let folderReads = 0
  const options = {
    ...f.options, signal: controller.signal,
    geminiDir: async () => { folderReads++; return { gateway: false, dir: null } },
  }
  const stored = liveSignIn("cancel-live")
  const read = createUsageReader(() => f.executable, { ...options, signIn: async () => stored })
  const query = read()
  await f.waitForReports(1)
  const pid = (await f.reportLogs())[0].pid
  controller.abort()
  const cancelled = await query
  assert.deepEqual(cancelled.windows, [])
  assert.equal(cancelled.signIn, "kept")
  assert.match(cancelled.error, /cancelled/)
  assert.equal(isDead(stored), false)
  await waitForPidExit(pid)
  await f.assertClean()

  // An external signal stays aborted: immediate second read must still return
  // cancellation, not an auth/backoff message and not a background-running hint.
  const again = await read()
  assert.match(again.error, /cancelled/)
  assert.equal(again.signIn, "kept")
  assert.equal(folderReads, 2, "a second fetch must begin immediately; a held cancel error would skip folder resolution")
  assert.equal((await f.logs()).length, 2)
  await f.assertClean()
})

test("CLI disappearance is retried immediately rather than entering ordinary failure backoff", async t => {
  const f = await fixture(t)
  const hidden = `${f.executable}.hidden`
  let folderReads = 0
  const read = createUsageReader(() => f.executable, {
    ...f.options,
    geminiDir: async () => { folderReads++; return { gateway: false, dir: null } },
  })
  await fs.rename(f.executable, hidden)
  for (let i = 0; i < 2; i++) {
    const missing = await read()
    assert.deepEqual(missing.windows, [])
    assert.equal(missing.signIn, "kept")
    assert.doesNotMatch(missing.error, /agy-usage-test-/)
    assert.equal(folderReads, i + 1, "another fetch must start even while the binary remains missing")
  }
  await fs.rename(hidden, f.executable)
  assert.equal((await read()).windows[0].used, 25)
  assert.equal(folderReads, 3)
  await f.assertClean()
})

test("an internally cancelled generation has no backoff when its identity becomes current again", async t => {
  const f = await fixture(t, { TEST_MODE: "hang" })
  let stored = liveSignIn("cancel-identity-a")
  const first = stored
  const read = createUsageReader(() => f.executable, { ...f.options, signIn: async () => stored })
  const cancelled = read()
  await f.waitForReports(1)
  stored = { state: "missing" }
  assert.equal((await read()).signIn, "expired")
  assert.match((await cancelled).error, /changed while quota was being read/)
  f.env.TEST_MODE = ""
  stored = first
  const result = await read()
  assert.equal(result.windows[0].used, 25, "the same previously cancelled credential can retry immediately")
  assert.equal(result.signIn, "renewed")
  assert.equal(isDead(first), false)
  assert.equal((await f.logs()).length, 3)
  await f.assertClean()
})

test("agyRefusal: Google turning the account away, never a network failure or agy's own log lines", () => {
  const license = "Error: Eligibility check failed: PERMISSION_DENIED (code 403): You do not have a valid license of this product. ... (#3501). Please log out (/logout) and log back in (/login)."
  assert.match(agyRefusal(license), /#3501/)
  assert.match(agyRefusal("error: something (#3501)"), /#3501/)
  assert.match(agyRefusal("Error: Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location."), /not currently available in your location[\s\S]*VPN/)
  for (const other of [
    "",
    "Error: Eligibility check failed: EOF",
    "Error: Eligibility check failed: dial tcp: lookup cloudcode-pa.googleapis.com: no such host",
    "Error: You are not logged into Antigravity.",
    // a background poll agy logged failing, while the command itself failed otherwise
    "E1116 10:34:12.084405     248 errorreport.go:307] Failed to poll ListExperiments: PERMISSION_DENIED (code 403): You do not have a valid license of this product. (#3501)\nError: something else",
  ]) assert.equal(agyRefusal(other), "", other)
})
