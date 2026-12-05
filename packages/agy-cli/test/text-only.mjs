import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { baseBody, continueWithToolResults, createBridgeKit, readJson, readSse, tick } from "./testkit.mjs"

async function withKit(options, fn) {
  const kit = await createBridgeKit(options)
  try {
    await fn(kit)
  } finally {
    await kit.dispose()
  }
}

function workspaceFiles(kit) {
  const launch = kit.acpSpawns.at(-1)
  const read = file => fs.readFileSync(path.join(launch.cwd, file), "utf8")
  return {
    launch,
    instructions: read("AGENTS.md"),
    hooks: JSON.parse(read(".agents/hooks.json")),
    wrapper: fs.existsSync(path.join(launch.cwd, ".agents/tool-gate.cmd")) ? read(".agents/tool-gate.cmd") : "",
    hasAgent: fs.existsSync(path.join(launch.cwd, ".agents/agents/magpie-bridge/agent.md")),
  }
}

async function assertStopped(kit) {
  await tick()
  for (const proc of kit.module.__agyTestAllProcs) {
    assert.equal(proc.stopping, true, "response completion must request process cleanup")
    await proc.stopPromise
  }
  assert.equal(kit.module.__agyTestAllProcs.size, 0)
  assert.equal(kit.children.size, 0)
  for (const launch of kit.acpSpawns) {
    assert.equal(launch.child.closed, true)
    assert.equal(fs.existsSync(launch.cwd), false, "temporary workspace was not removed")
  }
}

for (const [label, overrides] of [
  ["omitted tools", { tools: undefined }],
  ["empty tools", { tools: [] }],
  ["tool_choice none", { tool_choice: "none" }],
  ["object tool_choice none", { tool_choice: { type: "none" } }],
]) {
  test(`text-only: ${label} uses the default agent without MCP`, async () => {
    await withKit({ acpHelp: "--include-default-customizations\n--gemini-dir\n--disable-telemetry\n" }, async kit => {
      let files
      kit.defaultPrompt = async agent => {
        files = workspaceFiles(kit)
        await agent.text("<!DOCTYPE html><html><body>首页</body></html>")
        return { stopReason: "end_turn" }
      }
      const response = await readJson(await kit.request(baseBody({ ...overrides, stream: false })))
      assert.equal(response.stopReason, "end_turn")
      assert.ok(response.content.some(block => block.text?.includes("首页")))
      assert.equal(files.hasAgent, false)
      assert.match(files.instructions, /Return the requested content directly/)
      assert.match(files.instructions, /Do not call tools/)
      assert.deepEqual(Object.keys(files.hooks), ["pi-tool-gate"])
      assert.match(path.basename(files.launch.cwd), /^pi-agy-bridge-/)
      const init = kit.acpLog.find(entry => entry.method === "initialize")
      assert.deepEqual(init.params.clientInfo, {
        name: "pi-agy",
        title: "Pi Antigravity Provider",
        version: "1.5.0",
      })
      const { args, env } = files.launch
      assert.equal(args.includes("--agent"), false)
      assert.equal(args.includes("--ide-mcp-port"), false)
      assert.ok(args.includes("--include-default-customizations=false"))
      assert.equal(env.AGY_BRIDGE_TOKEN, "")
      assert.equal(env.AGY_BRIDGE_CONTROL_PORT, "")
      assert.equal(env.PATH, kit.env.PATH)
      assert.equal(kit.controlHandler, null)
      assert.equal(kit.otherSpawns.some(launch => launch.args[0] === "build"), false, "text-only requests must not build an MCP shim")
      assert.equal(fs.readdirSync(kit.tmp).some(name => /^pi-agy-bridge-(?:bin|nc)/.test(name)), false)
      await assertStopped(kit)
    })
  })
}

for (const platform of ["win32", "linux"]) {
  test(`text-only: ${platform} wildcard hook emits a fixed deny decision`, async () => {
    await withKit({ platform, env: { Agy_Bridge_Token: "stale-token", Agy_Bridge_Control_Port: "12345" } }, async kit => {
      let files
      kit.defaultPrompt = async agent => {
        files = workspaceFiles(kit)
        await agent.text("ok")
      }
      const response = await readSse(await kit.request(baseBody({ tools: [], system: "UNTRUSTED %PATH% & injected", messages: [{ role: "user", content: "do not put my prompt into a shell command" }] })))
      assert.equal(response.error, null)
      const groups = Object.values(files.hooks)
      assert.equal(groups.length, 1)
      const handlers = groups[0].PreToolUse
      assert.equal(handlers.length, 1)
      assert.equal(handlers[0].matcher, "*")
      const hook = handlers[0].hooks[0]
      assert.equal(hook.type, "command")
      if (platform === "win32") {
        assert.match(hook.command, /tool-gate\.cmd"$/)
        const wrapper = files.wrapper
        assert.match(wrapper, /DisableDelayedExpansion/)
        assert.equal(wrapper.includes("mcp_ide-tools_*"), false)
      } else {
        assert.match(hook.command, /tool-gate\.mjs'$/)
      }
      assert.equal(hook.command.includes("mcp_ide-tools_*"), false)
      // Real stdin/command execution is exercised in test/tool-gate.mjs.
      assert.equal(JSON.stringify(files.hooks).includes("UNTRUSTED"), false)
      assert.equal(files.instructions.includes("UNTRUSTED"), false)
      if (platform === "win32") {
        assert.equal(files.launch.env.AGY_BRIDGE_TOKEN, "")
        assert.equal(files.launch.env.Agy_Bridge_Token, undefined)
        assert.equal(files.launch.env.AGY_BRIDGE_CONTROL_PORT, "")
        assert.equal(files.launch.env.Agy_Bridge_Control_Port, undefined)
      }
      await assertStopped(kit)
    })
  })
}

for (const version of ["1.4.12", "1.5.18", "unknown", "", null, undefined]) {
  for (const hasTools of [false, true]) {
    test(`default-agent: ${hasTools ? "tools" : "text"} rejects version ${String(version)} before session/new even with MINIMAL=1`, async () => {
      await withKit({ agentVersion: version, env: { AGY_BRIDGE_MINIMAL_AGENT: "1" } }, async kit => {
        const body = baseBody({ stream: false })
        if (!hasTools) body.tools = []
        const response = await kit.request(body)
        assert.notEqual(response.status, 200)
        assert.match(await response.text(), /generation requires agy 1\.5\.19 or later/)
        assert.equal(kit.acpLog.some(entry => entry.method === "session/new"), false)
        assert.equal(kit.acpLog.some(entry => entry.method === "session/prompt"), false)
        await assertStopped(kit)
      })
    })
  }
}

for (const version of ["1.5.19", "v1.5.20", "1.6.0"]) {
  test(`default-agent: client tools use the private bridge on ${version}`, async () => {
    await withKit({ agentVersion: version }, async kit => {
      let files
      let listed
      const workDir = path.join(kit.tmp, "client-work")
      fs.mkdirSync(workDir)
      kit.defaultPrompt = async agent => {
        files = workspaceFiles(kit)
        listed = await agent.listTools()
        assert.ok(agent.prompt.some(part => part.text?.includes(JSON.stringify(workDir))))
        await agent.tool("Read", { path: "/harmless-fixture.txt" })
      }
      const response = await readSse(await kit.request(baseBody(), { headers: { "x-magpie-work-dir": workDir } }))
      assert.equal(response.error, null)
      const { args, env } = files.launch
      assert.equal(args.includes("--agent"), false)
      assert.equal(args.includes("--add-dir"), false)
      assert.equal(files.hasAgent, false)
      assert.ok(args.includes("--ide-mcp-port"))
      assert.ok(env.AGY_BRIDGE_TOKEN)
      assert.match(files.instructions, /Use only the provided client tools/)
      let gate = JSON.stringify(files.hooks)
      if (process.platform === "win32") gate += files.wrapper
      assert.ok(gate.includes("mcp_ide-tools_*"))
      assert.deepEqual(listed.result.tools.map(tool => tool.name), ["Read"])
      assert.equal(listed.result.tools[0]._meta["antigravity/alwaysLoad"], true)
      assert.ok(response.content.some(block => block.type === "tool_use" && block.name === "Read"))
      await assertStopped(kit)
    })
  })
}

test("default-agent: MINIMAL warns once per host process with events disabled and never changes agent selection", async () => {
  const warned = Symbol.for("magpie-community.agy-cli.minimal-agent-warned")
  delete globalThis[warned]
  await withKit({ captureStderr: true, env: { AGY_BRIDGE_MINIMAL_AGENT: "1", AGY_BRIDGE_EVENTS: "0" } }, async kit => {
    const modes = []
    kit.defaultPrompt = async agent => {
      modes.push(workspaceFiles(kit))
      await agent.text("ok")
    }
    await readJson(await kit.request(baseBody({ tools: [], stream: false })))
    await readJson(await kit.request(baseBody({ stream: false })))
    assert.equal(kit.stderr.filter(line => line.includes("no longer has an effect")).length, 1)
    for (const files of modes) {
      assert.equal(files.hasAgent, false)
      assert.equal(files.launch.args.includes("--agent"), false)
    }
    await assertStopped(kit)
  })
})

test("text-only: concurrent identical prompts get independent processes and workspaces", async () => {
  await withKit({}, async kit => {
    let count = 0
    let release
    const ready = new Promise(resolve => { release = resolve })
    kit.defaultPrompt = async agent => {
      if (++count === 3) release()
      await ready
      await agent.text(`answer ${agent.index}`)
    }
    const body = baseBody({ tools: [], stream: false })
    const results = await Promise.all(Array.from({ length: 3 }, async () => readJson(await kit.request(body))))
    assert.equal(new Set(results.map(result => result.content[0].text)).size, 3)
    assert.equal(kit.acpSpawns.length, 3)
    assert.equal(new Set(kit.acpSpawns.map(launch => launch.cwd)).size, 3)
    assert.equal(kit.acpLog.filter(entry => entry.method === "session/new").length, 3)
    assert.equal(kit.acpLog.some(entry => entry.method === "session/resume"), false)
    await assertStopped(kit)
  })
})

test("text-only: a follow-up replays history in a new process", async () => {
  await withKit({}, async kit => {
    const prompts = []
    kit.defaultPrompt = async agent => {
      prompts.push(agent.prompt.filter(part => part.type === "text").map(part => part.text).join(""))
      await agent.text(`reply ${agent.index}`)
    }
    const first = baseBody({ tools: [], stream: false, messages: [{ role: "user", content: "design a dashboard" }] })
    const reply = await readJson(await kit.request(first))
    await assertStopped(kit)
    await readJson(await kit.request({
      ...first,
      messages: [...first.messages, { role: "assistant", content: reply.content }, { role: "user", content: "generate its HTML" }],
    }))
    assert.equal(kit.acpSpawns.length, 2)
    assert.notEqual(kit.acpSpawns[0].cwd, kit.acpSpawns[1].cwd)
    assert.ok(prompts[1].includes("design a dashboard"))
    assert.ok(prompts[1].includes("reply 0"))
    assert.ok(prompts[1].includes("generate its HTML"))
    assert.equal(kit.acpLog.some(entry => entry.method === "session/resume"), false)
    await assertStopped(kit)
  })
})

test("text-only: prompt errors clean up the child and workspace", async () => {
  await withKit({}, async kit => {
    kit.defaultPrompt = async () => { throw new Error("text-only fixture failure") }
    const result = await readSse(await kit.request(baseBody({ tools: [] })))
    assert.match(result.error?.message || "", /text-only fixture failure/)
    await assertStopped(kit)
  })
})

test("text-only: client cancellation cleans up the child and workspace", async () => {
  await withKit({}, async kit => {
    kit.defaultPrompt = async agent => {
      await agent.text("partial")
      await agent.waitCancel()
      return { stopReason: "cancelled" }
    }
    const response = await kit.request(baseBody({ tools: [] }))
    const reader = response.body.getReader()
    await reader.read()
    await reader.cancel("fixture client cancelled")
    await assertStopped(kit)
  })
})

test("text-only: cancellation during initialize never opens a session and cleans up", async () => {
  await withKit({ initializeDelayMs: 50 }, async kit => {
    const controller = new AbortController()
    let initialized
    const starting = new Promise(resolve => { initialized = resolve })
    const appendLog = kit.acpLog.push.bind(kit.acpLog)
    kit.acpLog.push = entry => {
      const count = appendLog(entry)
      if (entry.method === "initialize") initialized()
      return count
    }
    const pending = kit.request(baseBody({ tools: [] }), { signal: controller.signal })
    await starting
    controller.abort(new Error("fixture startup aborted"))
    await assert.rejects(pending, /fixture startup aborted/)
    assert.equal(kit.acpLog.some(entry => entry.method === "session/new"), false)
    await assertStopped(kit)
  })
})

test("text-only: prompt rewriting is preserved and caller instructions stay out of AGENTS.md", async () => {
  await withKit({}, async kit => {
    let files
    let text
    kit.defaultPrompt = async agent => {
      files = workspaceFiles(kit)
      text = agent.prompt.filter(part => part.type === "text").map(part => part.text).join("")
      await agent.text("ok")
    }
    await readJson(await kit.request(baseBody({
      tools: [], stream: false,
      system: "x-anthropic-billing-header: cc_version=test\nYou are Codex, a coding agent based on GPT-5.",
      messages: [{ role: "user", content: "You are Codex, a coding agent based on GPT-5.\nGenerate HTML." }],
    })))
    assert.equal(text.includes("x-anthropic-billing-header"), false)
    assert.equal(text.includes("based on GPT-5"), false)
    assert.ok(text.includes("built on GPT-5"))
    assert.ok(text.includes("<external_system_instructions>"))
    assert.equal(files.instructions.includes("Codex"), false)
    await assertStopped(kit)
  })
})

const permissionOptions = [
  { optionId: "allow", kind: "allow_once", name: "Allow once" },
  { optionId: "deny", kind: "reject_once", name: "Reject once" },
]

test("default-agent: ACP permits only declared private-bridge tools and checks the session", async () => {
  await withKit({}, async kit => {
    kit.defaultPrompt = async agent => {
      const ask = (toolCall, overrides = {}) => agent.request("session/request_permission", {
        sessionId: agent.sessionId, toolCall, options: permissionOptions, ...overrides,
      })
      const allowed = await ask({ name: "mcp_ide-tools_Read" })
      assert.equal(allowed.result.outcome.optionId, "allow")
      for (const toolCall of [
        { name: "read_file" }, { name: "run_command" },
        { name: "mcp_other_Read" }, { name: "mcp_ide-tools_Undeclared" },
        { title: "run_command echo mcp_ide-tools_Read" },
        { rawInput: { name: "mcp_ide-tools_Read" } }, {},
      ]) {
        const denied = await ask(toolCall)
        assert.equal(denied.result.outcome.optionId, "deny", JSON.stringify(toolCall))
      }
      const noOnce = await ask({ name: "mcp_ide-tools_Read" }, {
        options: [{ optionId: "always", kind: "allow_always" }],
      })
      assert.equal(noOnce.result.outcome.outcome, "cancelled")
      const wrong = await ask({ name: "mcp_ide-tools_Read" }, { sessionId: "other-session" })
      assert.equal(wrong.error.code, -32602)
      await agent.text("permission checks complete")
    }
    const parsed = await readSse(await kit.request(baseBody()))
    assert.equal(parsed.error, null)
    await assertStopped(kit)
  })
})

test("default-agent: MCP still rejects invalid tokens, undeclared tools and malformed arguments", async () => {
  await withKit({}, async kit => {
    let control
    kit.defaultPrompt = async agent => {
      control = agent.control
      const badToken = await agent.control({ kind: "call", token: "wrong", name: "Read", arguments: {} })
      assert.match(badToken.error.message, /invalid or expired bridge session/)
      const undeclared = await agent.tool("Undeclared", {})
      assert.match(undeclared.error.message, /undeclared tool/)
      for (const args of [[], "not an object"]) {
        const invalid = await agent.tool("Read", args)
        assert.match(invalid.error.message, /invalid tool arguments/)
      }
      await agent.tool("Read", { path: "/fixture.txt" })
    }
    const parsed = await readSse(await kit.request(baseBody()))
    assert.equal(parsed.error, null)
    assert.equal(parsed.content.filter(block => block.type === "tool_use").length, 1)
    await assertStopped(kit)
    const expired = await control({ kind: "call", name: "Read", arguments: {} })
    assert.match(expired.error.message, /invalid or expired bridge session/)
  })
})

test("default-agent: tools are not accepted outside an active prompt", async () => {
  await withKit({}, async kit => {
    kit.defaultPrompt = async agent => {
      const turn = kit.turns[0]
      turn.promptInFlight = false
      const invalid = await agent.tool("Read", {})
      assert.match(invalid.error.message, /no prompt in flight/)
      turn.promptInFlight = true
      await agent.text("ok")
    }
    const parsed = await readSse(await kit.request(baseBody()))
    assert.equal(parsed.error, null)
    await assertStopped(kit)
  })
})

test("default-agent: client tool results are replayed in a new process, never resumed", async () => {
  await withKit({}, async kit => {
    let replay
    kit.prompts.push(async agent => { await agent.tool("Read", { path: "/fixture.txt" }) })
    kit.prompts.push(async agent => {
      replay = agent.prompt.map(part => part.text || "").join("")
      await agent.text("done")
    })
    const body = baseBody()
    const first = await readSse(await kit.request(body))
    assert.equal(first.stopReason, "tool_use")
    await assertStopped(kit)
    const next = continueWithToolResults(body, first, () => "CLIENT_RESULT_MARKER")
    const second = await readSse(await kit.request(next))
    assert.equal(second.error, null)
    assert.ok(replay.includes("CLIENT_RESULT_MARKER"))
    assert.equal(kit.acpSpawns.length, 2)
    assert.equal(kit.acpLog.filter(entry => entry.method === "session/new").length, 2)
    assert.equal(kit.acpLog.some(entry => entry.method === "session/resume"), false)
    await assertStopped(kit)
  })
})

test("default-agent: SYSTEM_APPEND retains the rewritten client instructions in session metadata", async () => {
  await withKit({
    agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
    env: { AGY_BRIDGE_SYSTEM_APPEND: "1" },
  }, async kit => {
    kit.defaultPrompt = async agent => {
      const files = workspaceFiles(kit)
      assert.equal(files.instructions.includes("CLIENT_SYSTEM"), false)
      await agent.text("ok")
    }
    await readJson(await kit.request(baseBody({
      tools: [], stream: false,
      system: "x-anthropic-billing-header: cc_version=test\nCLIENT_SYSTEM You are Codex, a coding agent based on GPT-5.",
    })))
    const opened = kit.acpLog.find(entry => entry.method === "session/new")
    const appended = opened.params._meta.antigravity.systemPrompt.append
    assert.ok(appended.includes("CLIENT_SYSTEM"))
    assert.equal(appended.includes("x-anthropic-billing-header"), false)
    assert.equal(appended.includes("based on GPT-5"), false)
    assert.ok(appended.includes("built on GPT-5"))
    await assertStopped(kit)
  })
})

test("default-agent: Windows hookEnv is merged into the agy environment", async () => {
  await withKit({ platform: "win32", execPath: "C:\\测试 runtime\\node.exe" }, async kit => {
    kit.defaultPrompt = async agent => {
      const files = workspaceFiles(kit)
      assert.equal(files.launch.env.PI_AGY_HOOK_RUNTIME, "C:\\测试 runtime\\node.exe")
      assert.match(files.wrapper, /%PI_AGY_HOOK_RUNTIME%/)
      await agent.text("ok")
    }
    await readJson(await kit.request(baseBody({ tools: [], stream: false })))
    await assertStopped(kit)
  })
})

test("default-agent: hook setup failure prevents ACP spawn and removes the workspace", async () => {
  await withKit({ platform: "win32", execPath: 'C:\\bad"runtime.exe' }, async kit => {
    const response = await kit.request(baseBody({ tools: [], stream: false }))
    assert.notEqual(response.status, 200)
    assert.match(await response.text(), /invalid Windows hook argument/)
    assert.equal(kit.acpSpawns.length, 0)
    assert.equal(fs.readdirSync(kit.tmp).some(name => name.startsWith("pi-agy-bridge-")), false)
    await assertStopped(kit)
  })
})

test("default-agent: managed account HOME keeps file sign-in and ignores the default-directory override", async () => {
  await withKit({
    acpHelp: "", env: { AGY_BRIDGE_GEMINI_DIR: "default" },
  }, async kit => {
    const id = "abcde12345"
    const home = path.join(kit.env.XDG_STATE_HOME, "magpie-agy-bridge", "accounts", id)
    kit.loaded = await kit.plugin.auth.loader(() => ({ metadata: { agyHome: id } }))
    const token = path.join(home, ".gemini/antigravity-cli/antigravity-oauth-token")
    fs.mkdirSync(path.dirname(token), { recursive: true })
    fs.writeFileSync(token, "fixture token; not a real credential")
    kit.defaultPrompt = async agent => {
      const launch = kit.acpSpawns.at(-1)
      assert.equal(launch.env.HOME, home)
      assert.equal(launch.env.USERPROFILE, home)
      assert.equal(launch.args.includes("--gemini-dir"), false)
      assert.equal(launch.args.includes("--agent"), false)
      await agent.text("ok")
    }
    await readJson(await kit.request(baseBody({ tools: [], stream: false })))
    assert.equal(fs.readFileSync(token, "utf8"), "fixture token; not a real credential")
    await assertStopped(kit)
  })
})

for (const label of ["file sign-in", "default", "no directory flag", "failed directory", "original", "quota mirror", "linked config"]) {
  for (const hasTools of [false, true]) {
    test(`default-agent: ${hasTools ? "tools" : "text"} preserves upstream directory compatibility for ${label}`, async () => {
      const acpHelp = label === "no directory flag" ? "--include-default-customizations\n" : undefined
      await withKit({ acpHelp }, async kit => {
        const original = path.join(kit.home, ".gemini")
        const configFile = path.join(original, "config", "config.json")
        fs.mkdirSync(path.dirname(configFile), { recursive: true })
        fs.writeFileSync(configFile, '{"gateway":{"enabled":false},"keep":"fixture"}', "utf8")
        const configText = fs.readFileSync(configFile, "utf8")
        const rules = path.join(original, "AGENTS.md")
        fs.writeFileSync(rules, "original fixture rules", "utf8")
        const token = path.join(original, "antigravity-cli", "antigravity-oauth-token")
        let dir
        if (label === "file sign-in") {
          fs.mkdirSync(path.dirname(token), { recursive: true })
          fs.writeFileSync(token, "fixture token; not a real credential", "utf8")
        }
        if (label === "default") kit.env.AGY_BRIDGE_GEMINI_DIR = "default"
        if (label === "original") dir = original
        if (label === "quota mirror") dir = path.join(kit.env.XDG_STATE_HOME, "magpie-agy-bridge", "agy-own")
        if (label === "linked config") {
          dir = path.join(kit.tmp, "linked-own")
          fs.mkdirSync(dir)
          fs.symlinkSync(path.dirname(configFile), path.join(dir, "config"), process.platform === "win32" ? "junction" : "dir")
        }
        if (label === "failed directory") {
          kit.env.AGY_BRIDGE_GEMINI_DIR = path.join(kit.tmp, "not-a-directory")
          fs.writeFileSync(kit.env.AGY_BRIDGE_GEMINI_DIR, "fixture")
        }
        if (dir) kit.env.AGY_BRIDGE_GEMINI_DIR = dir
        const geminiDir = dir || original
        const skill = "fixture-bundled-skill"
        fs.mkdirSync(path.join(geminiDir, "antigravity-cli", "builtin", "skills", skill), { recursive: true })
        let files
        kit.defaultPrompt = async agent => {
          files = workspaceFiles(kit)
          const skills = JSON.parse(fs.readFileSync(path.join(files.launch.cwd, ".agents", "skills.json"), "utf8"))
          assert.ok(skills.exclude.includes(skill), "skill exclusions must read the selected or fallback CLI directory")
          const denied = await agent.request("session/request_permission", {
            sessionId: agent.sessionId, toolCall: { name: "run_command" }, options: permissionOptions,
          })
          assert.equal(denied.result.outcome.optionId, "deny")
          if (hasTools) await agent.tool("Read", { path: "/fixture.txt" })
          else await agent.text("ok")
        }
        const body = baseBody({ stream: false })
        if (!hasTools) body.tools = []
        const parsed = await readJson(await kit.request(body))
        assert.equal(parsed.stopReason, hasTools ? "tool_use" : "end_turn")
        assert.equal(kit.acpSpawns.length, 1)
        const { args } = files.launch
        if (dir) assert.equal(args[args.indexOf("--gemini-dir") + 1], dir)
        else assert.equal(args.includes("--gemini-dir"), false)
        assert.ok(args.includes("--include-default-customizations=false"))
        assert.equal(args.includes("--agent"), false)
        assert.equal(args.includes("--add-dir"), false)
        assert.equal(args.includes("--ide-mcp-port"), hasTools)
        assert.equal(files.hasAgent, false)
        assert.equal(Object.values(files.hooks)[0].PreToolUse[0].matcher, "*")
        assert.equal((JSON.stringify(files.hooks) + files.wrapper).includes("mcp_ide-tools_*"), hasTools)
        assert.equal(fs.readFileSync(configFile, "utf8"), configText)
        assert.equal(fs.readFileSync(rules, "utf8"), "original fixture rules")
        if (label === "file sign-in") assert.equal(fs.readFileSync(token, "utf8"), "fixture token; not a real credential")
        await assertStopped(kit)
      })
    })
  }
}

test("default-agent: MCP disconnect fails the response and cleans up", async () => {
  await withKit({}, async kit => {
    kit.defaultPrompt = async agent => {
      const pending = agent.tool("Read", { path: "/fixture.txt" })
      kit.turns[0].calls[0].socket.destroy()
      await pending
    }
    const parsed = await readSse(await kit.request(baseBody()))
    assert.match(parsed.error?.message || "", /MCP helper disconnected/)
    await assertStopped(kit)
  })
})

test("default-agent: total deadline terminates continuous generation and cleans up", async () => {
  await withKit({ env: { AGY_BRIDGE_REQUEST_TIMEOUT_MS: "150" } }, async kit => {
    kit.defaultPrompt = async agent => {
      await agent.text("partial output")
      await agent.waitCancel()
      return { stopReason: "cancelled" }
    }
    const parsed = await readSse(await kit.request(baseBody({ tools: [] })))
    assert.equal(parsed.error.status, 504)
    await assertStopped(kit)
  })
})
