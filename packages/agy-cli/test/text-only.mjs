import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { baseBody, createBridgeKit, readJson, readSse, tick } from "./testkit.mjs"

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
      const { args, env } = files.launch
      assert.equal(args.includes("--agent"), false)
      assert.equal(args.includes("--ide-mcp-port"), false)
      assert.ok(args.includes("--include-default-customizations=false"))
      assert.equal(env.AGY_BRIDGE_TOKEN, "")
      assert.equal(env.AGY_BRIDGE_CONTROL_PORT, "")
      assert.equal(env.PATH, kit.env.PATH)
      assert.equal(kit.controlHandler, null)
      assert.equal(kit.otherSpawns.some(launch => launch.args[0] === "build"), false, "text-only requests must not build an MCP shim")
      assert.equal(fs.readdirSync(kit.tmp).some(name => /^magpie-agy-bridge-(?:bin|nc)/.test(name)), false)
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
      let result
      if (platform === "win32") {
        assert.match(hook.command, /^echo /)
        if (process.platform === "win32") {
          // agy's cmd /c runs the command as-is, without Node's argv escaping.
          result = spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", hook.command], { encoding: "utf8", windowsHide: true, windowsVerbatimArguments: true })
        }
      } else {
        assert.match(hook.command, /^printf /)
        if (process.platform !== "win32") {
          result = spawnSync("sh", ["-c", hook.command], { encoding: "utf8" })
        }
      }
      if (result) {
        assert.equal(result.status, 0, result.error?.message || result.stderr)
        const decision = JSON.parse(result.stdout.trim())
        assert.equal(decision.decision, "deny")
        assert.match(decision.reason, /Tool execution is disabled/)
      }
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

for (const version of ["1.4.12", "1.5.18", "unknown", ""]) {
  test(`text-only: unsupported version ${version || "missing"} is rejected before session/new`, async () => {
    await withKit({ agentVersion: version }, async kit => {
      const response = await kit.request(baseBody({ tools: [], stream: false }))
      assert.notEqual(response.status, 200)
      assert.match(await response.text(), /text-only generation requires agy 1\.5\.19 or later/)
      assert.equal(kit.acpLog.some(entry => entry.method === "session/new"), false)
      assert.equal(kit.acpLog.some(entry => entry.method === "session/prompt"), false)
      await assertStopped(kit)
    })
  })
}

for (const [label, options, overrides] of [
  ["client tools", { agentVersion: "1.4.12" }, {}],
  ["explicit minimal agent", { agentVersion: "1.4.12", env: { AGY_BRIDGE_MINIMAL_AGENT: "1" } }, { tools: [] }],
]) {
  test(`text-only: ${label} retains the original isolated bridge agent`, async () => {
    await withKit(options, async kit => {
      let config
      let listed
      kit.defaultPrompt = async agent => {
        const launch = kit.acpSpawns.at(-1)
        config = fs.readFileSync(path.join(launch.cwd, ".agents/agents/magpie-bridge/agent.md"), "utf8")
        assert.equal(fs.existsSync(path.join(launch.cwd, "AGENTS.md")), false)
        assert.equal(fs.existsSync(path.join(launch.cwd, ".agents/hooks.json")), false)
        listed = await agent.listTools()
        if (label === "client tools") {
          await agent.tool("Read", { path: "/harmless-fixture.txt" })
        } else {
          await agent.text("ok")
        }
      }
      const response = await readSse(await kit.request(baseBody(overrides)))
      assert.equal(response.error, null)
      const launch = kit.acpSpawns[0]
      assert.equal(launch.args[launch.args.indexOf("--agent") + 1], "magpie-bridge")
      assert.ok(launch.args.includes("--ide-mcp-port"))
      assert.ok(launch.env.AGY_BRIDGE_TOKEN)
      for (const line of ["tools: []", "inheritMcp: false", "inheritCustomizations: false"]) assert.ok(config.includes(line))
      if (label === "client tools") {
        assert.deepEqual(listed.result.tools.map(tool => tool.name), ["Read"])
        assert.ok(response.content.some(block => block.type === "tool_use" && block.name === "Read"))
      } else {
        assert.match(config, /excludeDefaultComponents: true/)
        assert.deepEqual(listed.result.tools, [])
      }
      await assertStopped(kit)
    })
  })
}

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
