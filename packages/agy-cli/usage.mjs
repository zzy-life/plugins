import { spawn } from "node:child_process"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { agySpawnSpec, childEnv as agyChildEnv } from "./platform.mjs"
import { modelsInGroup } from "./model-ids.mjs"
import { cannotSignIn, isDead, noteDead, storedSignIn } from "./signin.mjs"
import { currentHome } from "./account.mjs"

const DEFAULT_TIMEOUT_MS = 45_000
const MAX_TIMEOUT_MS = 120_000
const MAX_OUTPUT_BYTES = 1024 * 1024

// kind: "auth" (agy says it needs a sign-in), "timeout" (output: what agy
// had printed by then, never shown), "cancel", or none.
class UsageError extends Error {
  constructor(message, { kind = "", output = "" } = {}) {
    super(message)
    this.kind = kind
    this.output = output
  }
}

const text = value => typeof value === "string" ? value.trim() : ""
const field = (value, camel, snake) => value?.[camel] ?? value?.[snake]

// agy logs unauthenticated cache lookups before loading its keyring.
function withoutDiagnostics(output) {
  return output.split(/\r?\n/)
    .filter(line => !/^\s*[IWEF]\d{4}\s+\d{2}:\d{2}:\d{2}\.\d+\s+\d+\s+[^\]]+\]/.test(line))
    .join("\n")
}

const ELIGIBILITY = /eligibility check failed|not eligible|unsupported (?:country|region)|does not support google tos/i
const NETWORK = /\b(?:eof|timeout|timed out|deadline exceeded|no such host|connection (?:refused|reset)|network|proxy|tls|ssl|certificate)\b/i

// Google's 403 #3501 at agy's eligibility check: Google turns the account
// itself away, and agy refuses every command with it, `agy models`, print
// mode and a turn alike (agy 1.5.9 against a Code Assist answering it):
//   Eligibility check failed: PERMISSION_DENIED (code 403): You do not have
//   a valid license of this product. ... (#3501). Please log out (/logout)
//   and log back in (/login).
// Three people on X (11-16) got only a list of fallback models, "model …
// is unavailable to this agy account" or "not eligible" from the plugin.
const LICENSE_REFUSAL = /valid license of this product|\(#3501\)/i

export const LICENSE_REFUSED = "Google refuses this Google account for Antigravity " +
  "(403 #3501: \"You do not have a valid license of this product\"). agy itself gets the same " +
  "answer, so this account can't be used until Google accepts it. Update agy, then sign in to " +
  "the account again (in magpie, or run `agy` in a terminal and /logout, then /login); sign in " +
  "with a personal Google account (@gmail.com) rather than a Workspace one; unset AGY_ADC_AUTH " +
  "if it is set; and turn off a VPN or proxy that puts you in a region Antigravity isn't offered in."

const ACCOUNT_DISABLED_REFUSAL = /(?:PERMISSION_DENIED \(code 403\):\s*)?This service has been disabled in this account for violation of Terms of Service\. Please submit an appeal to continue using this product\./
export const ACCOUNT_DISABLED_REFUSED = "Google has disabled this account's access to Antigravity for violating the Terms of Service (HTTP 403). Submit an appeal with Google before using this account again."

export function verifyLinkIn(output) {
  const said = String(output ?? "").replace(/\\u0026/g, "&").replace(/&amp;/g, "&")
  const named = /"?validation_?(?:link|url)"?\s*[:=]\s*"?(https:\/\/[^\s"'\\<>]+)/i.exec(said)
  const printed = /in your browser to continue:\s*(https:\/\/[^\s"'\\<>]+)/i.exec(said)
  const link = (named?.[1] || printed?.[1] || "").replace(/[).,;\]}]+$/, "")
  try {
    const url = new URL(link)
    if (url.protocol === "https:" && url.host) return link
  } catch {}
  return ""
}

export function verifyRefused(link) {
  const message = "this Google account needs to be verified"
  if (link) return `${message}: open ${link} in a browser signed in to it, verify it, then try again`
  return `${message}: open the Antigravity app, or run agy in a terminal, signed in to it and complete verification, then try again`
}

// agyRefusal is what to tell the user when agy's output says Google turned
// the account away at its eligibility check, or "" when it doesn't: the
// license refusal (#3501), or any other refusal of the check that isn't a
// network failure ("Eligibility check failed: EOF"), in agy's own words.
// agy's diagnostic log lines are not read: a background poll it logs can
// fail on its own.
export function agyRefusal(output) {
  const said = withoutDiagnostics(String(output ?? ""))
  if (LICENSE_REFUSAL.test(said)) return LICENSE_REFUSED
  if (ACCOUNT_DISABLED_REFUSAL.test(said)) return ACCOUNT_DISABLED_REFUSED
  if (/please verify your account in your browser to continue|verification required\. please complete verification|verify your account to continue/i.test(said)) {
    return verifyRefused(verifyLinkIn(said))
  }
  if (!ELIGIBILITY.test(said) || NETWORK.test(said)) return ""
  const line = said.split(/\r?\n/).map(l => l.trim().replace(/^error:\s*/i, "")).find(l => ELIGIBILITY.test(l)) || ""
  return `Google refuses this account for Antigravity: ${line.slice(0, 400)}. agy itself gets the same answer. ` +
    "Antigravity isn't offered in every region: turn off a VPN or proxy that puts you in another one, or use an account Google serves there."
}

function commandFailure(output) {
  if (/not (?:logged|signed) in(?:to)?\b|unauthenticated|authentication required|login required|please (?:log|sign) in|sign in again|\binvalid_grant\b/i.test(withoutDiagnostics(output))) {
    return new UsageError("agy usage needs authentication. Run `agy` in a terminal to sign in again.", { kind: "auth" })
  }
  if (LICENSE_REFUSAL.test(withoutDiagnostics(output))) return new UsageError(LICENSE_REFUSED)
  const eligibility = ELIGIBILITY.test(output)
  const network = NETWORK.test(output)
  if (network && /timeout|timed out|deadline exceeded/i.test(output)) {
    return new UsageError("agy usage query timed out. Check network or proxy settings.", { kind: "timeout" })
  }
  if (network) return new UsageError(`agy usage ${eligibility ? "eligibility check " : ""}failed on a network request. Check network or proxy settings.`)
  if (eligibility) return new UsageError("agy reports that this account is not eligible for Antigravity. Its print-mode /usage cannot provide quota here; no direct API or TUI fallback is used.")
  return new UsageError("agy could not read usage. Run `agy` in a terminal to check its status.")
}

function resetTime(value) {
  if (value == null || value === "" || typeof value === "boolean") return undefined
  const raw = String(value)
  let ms
  if (/^\d+(?:\.\d+)?$/.test(raw)) ms = Number(raw) * (Number(raw) < 1e11 ? 1000 : 1)
  else if (/^\d{4}-\d{2}-\d{2}T/.test(raw)) ms = Date.parse(raw)
  if (!Number.isFinite(ms) || ms <= 0 || ms > 253402300799999) return undefined
  return new Date(ms).toISOString()
}

function cadence(bucket, id, name) {
  // An explicit, unfamiliar window must not be overridden by an older ID/label.
  const value = text(bucket.window) || `${id} ${name}`
  if (/^(?:5h|five[_ -]?hours?|five_hour|session)$/i.test(value) || !text(bucket.window) && /(?:5h|five[ _-]hour|session)/i.test(value)) {
    return { name: "5 hours", span: 5 * 60 * 60 }
  }
  if (/^(?:weekly|week|7d|seven[_ -]?days?)$/i.test(value) || !text(bucket.window) && /(?:weekly|week|7d)/i.test(value)) {
    return { name: "7 days", span: 7 * 24 * 60 * 60 }
  }
  return { name: name || id }
}

// agy's command report is not its token-usage object or a model-availability list.
// Unknown quota is not evidence of exhaustion or a full allowance.
export function parseUsageReport(value) {
  let report
  try { report = typeof value === "string" ? JSON.parse(value) : value } catch {
    throw new UsageError("agy returned an invalid usage report.")
  }
  if (report?.status !== "SUCCESS" || report?.command?.name !== "usage") {
    throw commandFailure(text(report?.error) || text(report?.response))
  }
  const groups = report.command.data?.groups
  const windows = []
  for (const group of Array.isArray(groups) ? groups : []) {
    const pool = (text(field(group, "displayName", "display_name")) || text(group?.name) || "Quota")
      .replace(/\s+models$/i, "").replace(/\s+and\s+/gi, " & ")
    for (const bucket of Array.isArray(group?.buckets) ? group.buckets : []) {
      const id = text(field(bucket, "bucketId", "bucket_id")) || text(bucket?.id)
      if (!id || bucket?.disabled === true) continue
      const label = text(field(bucket, "displayName", "display_name")) || text(bucket?.name)
      const period = cadence(bucket, id, label)
      const remaining = bucket.remaining
      const fraction = field(bucket, "remainingFraction", "remaining_fraction")
        ?? field(remaining, "remainingFraction", "remaining_fraction")
        ?? (remaining?.case === "remainingFraction" ? remaining.value : undefined)
      const known = typeof fraction === "number" && Number.isFinite(fraction) && fraction >= 0 && fraction <= 1
      const resetsAt = resetTime(field(bucket, "resetTime", "reset_time"))
      const ids = modelsInGroup(group)
      windows.push({
        name: `${pool} · ${period.name}`,
        // This feature displays quota only; it must not change model routing.
        aside: true,
        ...(ids.length ? { models: ids } : {}),
        ...(known ? { used: Math.round((1 - fraction) * 1e8) / 1e6 } : { display: "Limits not available" }),
        ...(period.span ? { span: period.span } : {}),
        ...(resetsAt ? { resetsAt } : {}),
      })
    }
  }
  if (!windows.some(w => w.used !== undefined)) {
    throw new UsageError("Limits not available: agy returned no enabled, measured quota buckets.")
  }
  // /usage has no verified account or plan identity. Do not borrow one elsewhere.
  return { windows }
}

function timeout(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.min(n, MAX_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS
}

function run(file, args, { cwd, env, deadline, signal, maxOutputBytes, onTreeKill }) {
  return new Promise((resolve, reject) => {
    let child
    let settled = false
    let stopped = false
    let bytes = 0
    const stdout = []
    const stderr = []
    let timer
    let treeKillTimer
    let fallbackKillTimer
    const killWindowsTree = () => {
      let spawned = false
      try {
        const killer = spawn("taskkill", ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore", windowsHide: true })
        killer?.unref?.()
        spawned = Boolean(killer)
        if (typeof killer?.once === "function") {
          const done = new Promise(r => {
            killer.once("error", () => { try { child.kill("SIGKILL") } catch {}; r() })
            killer.once("close", code => { if (code !== 0) try { child.kill("SIGKILL") } catch {}; r() })
          })
          onTreeKill?.(done)
        }
      } catch {}
      if (!spawned) {
        try { child.kill("SIGKILL") } catch {}
      } else {
        fallbackKillTimer = setTimeout(() => { try { child.kill("SIGKILL") } catch {} }, 500)
        fallbackKillTimer.unref?.()
      }
    }
    const stop = (fromExit = false) => {
      if (!child?.pid || stopped) return
      if (process.platform === "win32") {
        if (fromExit && child.exitCode !== null) {
          treeKillTimer = setTimeout(() => {
            if (!settled && !stopped) {
              stopped = true
              killWindowsTree()
            }
          }, 30)
          treeKillTimer.unref?.()
          return
        }
        stopped = true
        clearTimeout(treeKillTimer)
        killWindowsTree()
        return
      }
      stopped = true
      // Only this detached child/group is ours, never an existing user agy.
      try { process.kill(-child.pid, "SIGKILL") } catch {
        try { child.kill("SIGKILL") } catch {}
      }
    }
    const finish = (error, result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(treeKillTimer)
      clearTimeout(fallbackKillTimer)
      signal?.removeEventListener("abort", abort)
      if (process.platform !== "win32" || error || child?.exitCode === null) {
        stop() // Also stop MCP descendants if the parent exited first.
      }
      child?.stdout?.destroy()
      child?.stderr?.destroy()
      if (error) reject(error)
      else resolve(result)
    }
    const abort = () => finish(new UsageError("agy usage query was cancelled.", { kind: "cancel" }))
    const late = () => finish(new UsageError("agy usage query timed out.", {
      kind: "timeout", output: Buffer.concat(stdout).toString("utf8") + "\n" + Buffer.concat(stderr).toString("utf8"),
    }))
    if (signal?.aborted) return abort()
    if (Date.now() >= deadline) return late()
    try {
      const command = agySpawnSpec(file, args)
      child = spawn(command.file, command.args, {
        cwd,
        env,
        detached: process.platform !== "win32",
        ...command.options,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      })
    } catch (error) {
      finish(new UsageError("agy usage could not start the CLI.", { kind: error?.code === "ENOENT" ? "missing" : "" }))
      return
    }
    signal?.addEventListener("abort", abort, { once: true })
    timer = setTimeout(late, Math.max(1, deadline - Date.now()))
    const collect = chunks => chunk => {
      if (settled) return
      bytes += chunk.length
      if (bytes > maxOutputBytes) return finish(new UsageError("agy usage output exceeded the size limit."))
      chunks.push(chunk)
    }
    child.stdout.on("data", collect(stdout))
    child.stderr.on("data", collect(stderr))
    child.on("error", error => finish(new UsageError("agy usage could not start the CLI.", {
      kind: error?.code === "ENOENT" ? "missing" : "",
    })))
    // exit, not close: a descendant may inherit the pipe and keep it open.
    // Drain the already-written output through close for a normal parent exit.
    child.on("exit", () => stop(true))
    child.on("close", code => finish(null, {
      code, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8"),
    }))
  })
}

function supportedVersion(output) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(output.trim())
  if (!match) return false
  const [major, minor, patch] = match.slice(1).map(Number)
  return major > 1 || major === 1 && (minor > 1 || minor === 1 && patch >= 11)
}

const versionCache = new Map()

// An update at the same path must invalidate both version and late-result reuse.
async function binaryKey(file) {
  try {
    const real = await fs.realpath(file)
    const stat = await fs.stat(real)
    return `${real}\0${stat.mtimeMs}\0${stat.size}`
  } catch {
    return ""
  }
}

const GATEWAY_NO_FOLDER = "agy usage cannot read this Google account while the app gateway is enabled without a gateway-free directory. Update agy to a version supporting --gemini_dir."

export async function fetchUsage(agy, {
  env = process.env,
  timeoutMs = env.AGY_BRIDGE_USAGE_TIMEOUT_MS,
  maxOutputBytes = MAX_OUTPUT_BYTES,
  signal,
  tempRoot = os.tmpdir(),
  geminiDir = async () => ({ gateway: false, dir: null }),
} = {}) {
  if (!agy) throw new UsageError("agy CLI not found. Install it and run `agy` once to sign in.")
  const deadline = Date.now() + timeout(timeoutMs)
  let folderTimer
  let abortFolder
  let folder
  try {
    const interrupted = new Promise((_resolve, reject) => {
      abortFolder = () => reject(new UsageError("agy usage query was cancelled.", { kind: "cancel" }))
      if (signal?.aborted) return abortFolder()
      signal?.addEventListener("abort", abortFolder, { once: true })
      folderTimer = setTimeout(() => reject(new UsageError("agy usage query timed out.", { kind: "timeout" })), Math.max(1, deadline - Date.now()))
    })
    folder = await Promise.race([Promise.resolve().then(() => geminiDir(agy)), interrupted])
  } finally {
    clearTimeout(folderTimer)
    signal?.removeEventListener("abort", abortFolder)
  }
  if (folder?.gateway && !folder.dir) throw new UsageError(GATEWAY_NO_FOLDER)
  const folderArgs = folder?.gateway ? ["--gemini_dir", folder.dir] : []
  const directory = await fs.mkdtemp(path.join(tempRoot, "magpie-agy-usage-"))
  let pendingTreeKill = null
  try {
    await fs.chmod(directory, 0o700)
    const agentDir = path.join(directory, ".agents", "agents", "magpie-usage")
    await fs.mkdir(agentDir, { recursive: true })
    await fs.writeFile(path.join(agentDir, "agent.md"), [
      "---", "name: magpie-usage", "description: Read CLI usage only", "mainAgent: true", "subagent: false",
      "tools: []", "mcpServers: []", "---", "Do not run model prompts or tools.", "",
    ].join("\n"), { mode: 0o600 })
    if (process.platform === "win32") {
      await fs.writeFile(path.join(directory, "open.cmd"), "@exit /b 1\r\n")
    } else {
      for (const name of ["open", "xdg-open"]) {
        await fs.writeFile(path.join(directory, name), "#!/bin/sh\nexit 1\n", { mode: 0o700 })
      }
    }
    const baseEnv = { ...env }
    const inheritedPath = env.PATH || baseEnv.Path || (process.platform === "win32" ? "" : "/usr/bin:/bin")
    for (const key of Object.keys(baseEnv)) {
      if (/^path$/i.test(key) && key !== "PATH") delete baseEnv[key]
    }
    const childEnv = agyChildEnv(baseEnv, {
      PATH: directory + path.delimiter + inheritedPath,
      BROWSER: path.join(directory, process.platform === "win32" ? "open.cmd" : "open"),
    })
    const options = { cwd: directory, env: childEnv, deadline, signal, maxOutputBytes, onTreeKill: p => { pendingTreeKill = p } }
    const binary = await binaryKey(agy)
    if (!binary) {
      // cmd.exe can start successfully even when its target .cmd is missing.
      // Detect that target separately so a missing CLI never gets long backoff.
      try { await fs.access(agy) } catch (error) {
        if (error?.code === "ENOENT") throw new UsageError("agy CLI not found. Install it and run `agy` once to sign in.", { kind: "missing" })
      }
    }
    let version = binary && versionCache.get(binary)
    if (!version) {
      // --version needs no sign-in. Its deadline is still a timeout, never auth.
      version = await run(agy, ["--version"], options)
      if (version.code !== 0) throw commandFailure(version.stderr)
      if (!supportedVersion(version.stdout)) throw new UsageError("agy usage reports require a verified agy version 1.1.11 or later. Update the CLI.")
      if (binary) versionCache.set(binary, { code: 0, stdout: version.stdout, stderr: "" })
    }
    const result = await run(agy, [...folderArgs, "-p", "/usage", "--output-format", "json", "--agent", "magpie-usage", "--print-timeout", `${Math.max(1, Math.ceil((deadline - Date.now()) / 1000))}s`], options)
    if (folderArgs.length && result.code !== 0 && /(?:unknown|unrecognized|undefined|provided but not defined)[^\r\n]*gemini[-_]dir/i.test(result.stderr + "\n" + result.stdout)) {
      throw new UsageError(GATEWAY_NO_FOLDER)
    }
    let report
    try { report = JSON.parse(result.stdout) } catch {}
    if (result.code === 0 && report?.status === "SUCCESS") return parseUsageReport(report)
    if (result.code === 0 && !report?.status) return parseUsageReport(result.stdout)
    const said = report?.status && report.status !== "SUCCESS"
      ? text(report.error) || text(report.response)
      : result.stderr + "\n" + result.stdout
    throw commandFailure(said)
  } finally {
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await fs.rm(directory, { recursive: true, force: true })
        break
      } catch (error) {
        if (attempt === 3 || !["EBUSY", "EPERM", "ENOTEMPTY"].includes(error?.code)) break
        if (pendingTreeKill) {
          const waitKill = pendingTreeKill
          pendingTreeKill = null
          await Promise.race([waitKill, new Promise(resolve => setTimeout(resolve, 800))])
        }
        await new Promise(resolve => setTimeout(resolve, 50 * (attempt + 1)))
      }
    }
  }
}

const BACKOFF_FIRST_MS = 10 * 60 * 1000
const BACKOFF_SLOW_MS = 60 * 1000
const BACKOFF_MOST_MS = 6 * 60 * 60 * 1000
const CALL_WAIT_MS = 17_000
const LATE_KEPT_MS = 3 * 60 * 1000

function backoff(n, slow) {
  const first = slow ? BACKOFF_SLOW_MS : BACKOFF_FIRST_MS
  return Math.min(first * 2 ** Math.max(0, Math.min(n, 20) - 1), BACKOFF_MOST_MS)
}

const NEEDS_SIGN_IN = "Sign in again from this account's Sign in in magpie, or run `agy` in a terminal; magpie doesn't run agy for usage until then."
export const DUE_FOR_RENEWAL = "agy's sign-in is due to be renewed. The quota will be read after agy renews it on this account's next chat; usage does not renew it or open a sign-in page."
export const STILL_READING = "agy is still reading this account's quota. The background query continues to its deadline; refresh again for its result."
const CHANGED = "The account credentials or agy CLI changed while quota was being read. Refresh again."

// Only overlapping reads share a query. A successful result nobody waited for
// is kept for three minutes and consumed once, not a normal success cache.
export function createUsageReader(resolveAgy, options = {}) {
  const { signIn = storedSignIn, now = Date.now, waitMs = CALL_WAIT_MS, ...fetchOptions } = options
  let active = null
  let observationSerial = 0
  let selectedSerial = 0
  let saidExpired = false
  const unavailable = error => ({ windows: [], error, signIn: "kept" })
  const expired = why => {
    saidExpired = true
    return { windows: [], error: `${why}. ${NEEDS_SIGN_IN}`, signIn: "expired" }
  }
  const identity = async () => {
    const serial = ++observationSerial
    let stored
    try { stored = await signIn({ fresh: true }) } catch { stored = { state: "unknown" } }
    const agy = resolveAgy()
    const binary = agy ? await binaryKey(agy) : ""
    const id = JSON.stringify([currentHome(), stored?.state, stored?.fp, agy, binary])
    return { id, stored, agy, serial }
  }
  const select = observed => {
    // A slow keyring read begun earlier cannot replace a newer observation.
    if (observed.serial < selectedSerial) {
      if (active?.id === observed.id) return active
      return null
    }
    selectedSerial = observed.serial
    if (!active || active.id !== observed.id) {
      // Invalidate the whole generation, not just a cache key: a late failure
      // from the old credential must not mark the new credential dead.
      active?.pending?.controller.abort()
      active = { ...observed, pending: null, held: null, late: null }
    }
    return active
  }
  const settle = (state, outcome) => {
    if (!outcome.error) {
      const reply = { ...outcome.result, signIn: saidExpired ? "renewed" : "kept" }
      state.held = null
      saidExpired = false
      return reply
    }
    const error = outcome.error
    const message = error instanceof UsageError ? error.message : "agy usage query failed. Check the CLI and temporary-directory permissions."
    if (error?.kind === "cancel" || error?.kind === "missing") return unavailable(message)
    // Deadlines and startup OAuth diagnostics are not authentication rejection.
    const auth = error?.kind === "auth"
    if (auth && state.stored?.state === "present") {
      noteDead(state.stored)
      return expired("agy's sign-in no longer works")
    }
    const n = (state.held?.n ?? 0) + 1
    state.held = { n, until: now() + backoff(n, error?.kind === "timeout"), error: message, auth }
    if (auth) saidExpired = true
    return { windows: [], error: message, signIn: auth ? "expired" : "kept" }
  }
  return async () => {
    const asked = Date.now()
    let observed
    try { observed = await identity() } catch { return unavailable("agy usage could not locate the CLI.") }
    const state = select(observed)
    if (!state) return unavailable(CHANGED)
    const { stored, agy } = observed
    const why = cannotSignIn(stored)
    if (why) return expired(why)
    if (isDead(stored)) return expired("agy's sign-in no longer works")
    if (!agy) return unavailable("agy CLI not found. Install it and run `agy` once to sign in.")
    if (state.late) {
      const late = state.late
      state.late = null
      if (now() - late.at < LATE_KEPT_MS) return structuredClone(late.reply)
    }
    if (state.held && now() < state.held.until) {
      return { windows: [], error: state.held.error, signIn: state.held.auth ? "expired" : "kept" }
    }
    if (!state.pending) {
      if (stored?.state === "present" && stored.expiresAt > 0 && stored.expiresAt - now() < 2 * 60 * 1000) {
        if (stored.canRenew) return unavailable(DUE_FOR_RENEWAL)
        return expired("agy's sign-in is about to expire and cannot be renewed")
      }
      const controller = new AbortController()
      let signal = controller.signal
      if (fetchOptions.signal) signal = AbortSignal.any([signal, fetchOptions.signal])
      const entry = { waiting: 0, controller, done: null }
      entry.done = fetchUsage(agy, { ...fetchOptions, signal })
        .then(result => ({ result }), error => ({ error }))
        .then(async outcome => {
          if (active !== state) return unavailable(CHANGED)
          // Check again even if no refresh occurred during the query.
          const latest = await identity()
          if (active !== state) return unavailable(CHANGED)
          if (latest.id !== state.id) {
            select(latest)
            return unavailable(CHANGED)
          }
          if (!select(latest)) return unavailable(CHANGED)
          const reply = settle(state, outcome)
          if (entry.waiting === 0 && !outcome.error) state.late = { reply, at: now() }
          return reply
        })
        .catch(() => unavailable("agy usage query failed. Check the CLI and temporary-directory permissions."))
        .finally(() => { if (state.pending === entry) state.pending = null })
      state.pending = entry
    }
    const entry = state.pending
    entry.waiting++
    let timer
    try {
      const gaveUp = new Promise(resolve => {
        timer = setTimeout(resolve, Math.max(0, waitMs - (Date.now() - asked)), null)
      })
      const reply = await Promise.race([entry.done, gaveUp])
      if (active !== state) return unavailable(CHANGED)
      if (reply) return structuredClone(reply)
      return unavailable(STILL_READING)
    } finally {
      clearTimeout(timer)
      entry.waiting--
    }
  }
}
