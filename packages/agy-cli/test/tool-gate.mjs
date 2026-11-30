import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { TOOL_GATE_PATH, toolGateCommand, writeDefaultAgentFiles } from "../default-agent.mjs"

const bridge = ["mcp_ide-tools_*"]
const input = name => JSON.stringify({ toolCall: { name } })

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-gate-test-"))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function decision(result) {
  // An unavailable runtime or empty stdout is a failed hook, not a deny decision.
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  assert.ok(result.stdout.trim(), "gate returned no decision")
  return JSON.parse(result.stdout)
}

function runGate(allowed, stdin) {
  return decision(spawnSync(process.execPath, [TOOL_GATE_PATH, ...allowed], {
    input: stdin, encoding: "utf8", timeout: 10_000, windowsHide: true,
  }))
}

for (const [label, allowed, stdin, expected] of [
  ["empty whitelist rejects native read", [], input("read_file"), "deny"],
  ["empty whitelist rejects the bridge too", [], input("mcp_ide-tools_Read"), "deny"],
  ["declared bridge prefix", bridge, input("mcp_ide-tools_Read"), "allow"],
  ["native shell", bridge, input("run_command"), "deny"],
  ["another MCP server", bridge, input("mcp_other_Read"), "deny"],
  ["embedded prefix is not a source", bridge, input("shell mcp_ide-tools_Read"), "deny"],
  ["near prefix", bridge, input("mcp_ide-toolsX_Read"), "deny"],
  ["missing name", bridge, JSON.stringify({ toolCall: {} }), "deny"],
  ["wrong name type", bridge, JSON.stringify({ toolCall: { name: 42 } }), "deny"],
  ["untrusted title is not a name", bridge, JSON.stringify({ toolCall: { title: "mcp_ide-tools_Read" } }), "deny"],
  ["malformed JSON", bridge, "{broken", "deny"],
  ["empty stdin", bridge, "", "deny"],
  ["exact name", ["Read"], input("Read"), "allow"],
  ["exact name is not a prefix", ["Read"], input("ReadMore"), "deny"],
]) {
  test(`tool-gate stdin: ${label}`, () => {
    assert.equal(runGate(allowed, stdin).decision, expected)
  })
}

test("default-agent files install wildcard hooks, rules and discovered skill exclusions", async t => {
  const dir = temporary(t)
  const geminiDir = path.join(dir, "own")
  fs.mkdirSync(path.join(geminiDir, "antigravity-cli/builtin/skills/new-bundled-skill"), { recursive: true })
  const env = await writeDefaultAgentFiles(dir, { instructions: "Only client tools", allowed: bridge, geminiDir })
  assert.equal(fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8"), "Only client tools\n")
  const skills = JSON.parse(fs.readFileSync(path.join(dir, ".agents/skills.json"), "utf8"))
  assert.ok(skills.exclude.includes("new-bundled-skill"))
  assert.ok(skills.exclude.includes("swarm"))
  assert.equal(new Set(skills.exclude).size, skills.exclude.length)
  const hooks = JSON.parse(fs.readFileSync(path.join(dir, ".agents/hooks.json"), "utf8"))
  assert.equal(hooks["magpie-tool-gate"].PreToolUse[0].matcher, "*")
  assert.equal(hooks["magpie-tool-gate"].PreToolUse[0].hooks[0].type, "command")
  assert.equal(fs.existsSync(path.join(dir, ".agents/agents/magpie-bridge/agent.md")), false)
  assert.equal(typeof env, "object")
})

test("missing gate and failed hook installation do not return success", async t => {
  const dir = temporary(t)
  const config = { instructions: "fixture", allowed: [], geminiDir: dir }
  await assert.rejects(writeDefaultAgentFiles(path.join(dir, "missing"), config, {
    gate: path.join(dir, "missing-gate.mjs"),
  }), /ENOENT/)
  const blocked = path.join(dir, "blocked")
  fs.mkdirSync(blocked)
  fs.writeFileSync(path.join(blocked, ".agents"), "not a directory")
  await assert.rejects(writeDefaultAgentFiles(blocked, config), /EEXIST|ENOTDIR/)
  assert.equal(fs.existsSync(path.join(blocked, "AGENTS.md")), false)
})

for (const bad of ["%", "!", "&", "^", "|", "<", ">", "(", ")", "@", '"', "\n"]) {
  test(`Windows rejects unsupported wrapper path ${JSON.stringify(bad)}`, () => {
    assert.throws(() => toolGateCommand(bridge, {
      platform: "win32", wrapper: `C:\\tmp\\bad${bad}path\\gate.cmd`,
    }), /invalid Windows hook wrapper path/)
  })
}

test("Windows rejects quoted runtime/gate arguments before writing a hook", async t => {
  const dir = temporary(t)
  const config = { instructions: "fixture", allowed: bridge, geminiDir: dir }
  await assert.rejects(writeDefaultAgentFiles(dir, config, {
    platform: "win32", execPath: 'C:\\bad"runtime.exe',
  }), /invalid Windows hook argument/)
  await assert.rejects(writeDefaultAgentFiles(dir, config, {
    platform: "win32", gate: 'C:\\bad"gate.mjs',
  }), /invalid Windows hook argument/)
  assert.equal(fs.existsSync(path.join(dir, ".agents/hooks.json")), false)
})

function copyRuntime(dir) {
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, path.basename(process.execPath))
  try { fs.linkSync(process.execPath, file) } catch { fs.copyFileSync(process.execPath, file) }
  return file
}

function installedCommand(dir) {
  const hooks = JSON.parse(fs.readFileSync(path.join(dir, ".agents/hooks.json"), "utf8"))
  return hooks["magpie-tool-gate"].PreToolUse[0].hooks[0].command
}

for (const unicode of [false, true]) {
  test(`Windows executes stdin gate with ${unicode ? "Unicode hookEnv" : "ASCII metacharacters"}`, {
    skip: process.platform !== "win32" && "requires native cmd.exe",
  }, async t => {
    const dir = temporary(t)
    const workspace = path.join(dir, "workspace 测试 with spaces")
    const name = `${unicode ? "路径 测试 " : ""}runtime %PATH% ! & ^ (safe)`
    const runtime = copyRuntime(path.join(dir, name))
    const gate = path.join(dir, name, "gate %PATH% ! & ^ (safe).mjs")
    fs.copyFileSync(TOOL_GATE_PATH, gate)
    const env = await writeDefaultAgentFiles(workspace, {
      instructions: "fixture", allowed: bridge, geminiDir: dir,
    }, { execPath: runtime, gate })
    const wrapper = fs.readFileSync(path.join(workspace, ".agents/tool-gate.cmd"), "utf8")
    assert.match(wrapper, /DisableDelayedExpansion/)
    assert.match(wrapper, /^[\x00-\x7f]*$/)
    if (unicode) {
      assert.equal(env.MAGPIE_AGY_HOOK_RUNTIME, runtime)
      assert.equal(env.MAGPIE_AGY_HOOK_GATE, gate)
    }
    for (const [name, expected] of [["mcp_ide-tools_Read", "allow"], ["read_file", "deny"]]) {
      const result = spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${installedCommand(workspace)}"`], {
        input: input(name), env: { ...process.env, ...env }, encoding: "utf8",
        windowsHide: true, windowsVerbatimArguments: true, timeout: 10_000,
      })
      assert.equal(decision(result).decision, expected)
    }
  })
}

test("Windows empty whitelist denies even a bridge-prefixed tool through cmd", {
  skip: process.platform !== "win32" && "requires native cmd.exe",
}, async t => {
  const dir = temporary(t)
  const env = await writeDefaultAgentFiles(dir, { instructions: "fixture", allowed: [], geminiDir: dir })
  const result = spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${installedCommand(dir)}"`], {
    input: input("mcp_ide-tools_Read"), env: { ...process.env, ...env }, encoding: "utf8",
    windowsHide: true, windowsVerbatimArguments: true, timeout: 10_000,
  })
  assert.equal(decision(result).decision, "deny")
})

test("POSIX quoting executes the installed gate with spaces, Unicode, quotes and shell metacharacters", async t => {
  const shells = ["sh", "bash"]
  if (process.platform === "win32") {
    const git = spawnSync("git", ["--exec-path"], { encoding: "utf8", windowsHide: true })
    if (git.status === 0) shells.push(path.resolve(git.stdout.trim(), "../../..", "usr/bin/sh.exe"))
  }
  const shell = shells.find(file => spawnSync(file, ["-c", "exit 0"], { windowsHide: true }).status === 0)
  if (!shell) return t.skip("no POSIX shell available; command execution was not validated")
  const dir = temporary(t)
  const folder = path.join(dir, "测试 space ' $ ( ) & !")
  fs.mkdirSync(folder)
  const gate = path.join(folder, "gate ' $ &.mjs")
  fs.copyFileSync(TOOL_GATE_PATH, gate)
  await writeDefaultAgentFiles(dir, { instructions: "fixture", allowed: bridge, geminiDir: dir }, {
    platform: "linux", gate,
  })
  const command = installedCommand(dir)
  assert.ok(command.includes("'\\''"))
  for (const [name, expected] of [["mcp_ide-tools_Read", "allow"], ["read_file", "deny"]]) {
    const result = spawnSync(shell, ["-c", command], {
      input: input(name), encoding: "utf8", windowsHide: true, timeout: 10_000,
    })
    assert.equal(decision(result).decision, expected)
  }
})
