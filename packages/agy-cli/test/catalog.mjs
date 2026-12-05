// magpie-agy 模型目录回归（源自 configs 仓 test_agy_bridge_catalog.mjs）：目录刷新不得拖过 Magpie 的 2 秒 provider.models 超时，
// 失败不得冲掉已有动态目录，limit 元数据按家族给出，型号别名与 [1m] 剥除保持可用。
//
// 运行：bun test ./catalog.mjs（或在包目录 bun test）
// 模型目录经真实 index.mjs 的 plugin.provider.models() / fetch 入口，边界替身见 testkit.mjs。
// gateway-free 的文件系统回归也直接调用真实 helper，但 home/env 始终只用临时夹具。

import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { gatewayFreeDir } from "../gateway-free.mjs"
import {
  BASE_MODEL_ROWS, CATALOG_TTL_MS, baseBody, createBridgeKit, modelsOutput, readSse, sleep, tick,
} from "./testkit.mjs"

const FAST_BUDGET_MS = 750 // 计划给的调度容差；补丁内部等待预算是 500ms，远低于 Magpie 的 2s。
// 会话报出 agy 向本客户端开放的型号之前，只列 Gemini。
const FALLBACK_IDS = ["gemini-4-argon", "gemini-3.8-flash"]
const OFFERED_ALL = [
  ["gemini-4-argon-high", "Gemini 4 Argon (High)"], ["gemini-4-argon-low", "Gemini 4 Argon (Low)"],
  ["claude-sonnet-5-5-high", "Claude Sonnet 5.5 (High)"], ["claude-sonnet-5-5-low", "Claude Sonnet 5.5 (Low)"],
  ["gpt-oss-120b-medium", "GPT-OSS 120B (Medium)"],
]
const NOT_YET_OFFERED = ["claude-opus-5-5", "claude-sonnet-5-5", "gpt-oss-120b", "gpt-oss-120b-medium", "mystery-model"]
const DYNAMIC_ROWS = [...BASE_MODEL_ROWS, ["gemini-9-test-high", "Gemini 9 Test (High)"], ["gemini-9-test-low", "Gemini 9 Test (Low)"], ["mystery-model", "Mystery Model"]]
const DYNAMIC_OK = { stdout: modelsOutput(DYNAMIC_ROWS) }

async function withKit(options, fn) {
  const kit = await createBridgeKit(options)
  try {
    return await fn(kit)
  } finally {
    await kit.dispose()
  }
}

// 只追加内存中的观察导出，不改生产文件；所有路径仍由 testkit 的临时 home/env 提供。
function withGatewayKit(options, fn) {
  return withKit({
    ...options,
    indexTransform: source => source + "\nexport { usageGeminiDir as __catalogUsageDir, inAccount as __catalogInAccount };\n",
  }, fn)
}

const GATEWAY_CONFIG = {
  gateway: { enabled: true, endpoint: "https://gateway.example.invalid" },
  models: [{ id: "gateway-only", name: "Gateway Only" }],
  modelProvider: "desktop-default",
  telemetry: false,
  ui: { language: "zh-CN", theme: "暗色" },
  custom: [1, { keep: true }],
}
const FILE_TOKEN = JSON.stringify({
  token: { access_token: "fixture-access", refresh_token: "fixture-refresh", expiry: "2099-01-01T00:00:00Z" },
  id_token_email: "fixture@example.invalid",
})

function gatewayFixture(home, { config = GATEWAY_CONFIG, fileSignIn = true } = {}) {
  const source = path.join(home, ".gemini")
  const configFile = path.join(source, "config", "config.json")
  const tokenFile = path.join(source, "antigravity-cli", "antigravity-oauth-token")
  const conversations = path.join(source, "antigravity-cli", "conversations")
  const configText = typeof config === "string" ? config : JSON.stringify(config, null, 2) + "\n"
  fs.mkdirSync(path.dirname(configFile), { recursive: true })
  fs.mkdirSync(conversations, { recursive: true })
  fs.writeFileSync(configFile, configText, "utf8")
  if (fileSignIn) fs.writeFileSync(tokenFile, FILE_TOKEN, "utf8")
  return { source, configFile, configText, tokenFile, conversations }
}

function assertGatewayUnavailable(result) {
  assert.deepEqual([...result.windows], [], "不可查询时不得伪造 0%/100% 额度")
  assert.equal(result.signIn, "kept", "目录或 flag 不支持不等于登录失效")
  assert.match(result.error, /cannot read this Google account.*gateway.*gateway-free directory/i)
  assert.match(result.error, /--gemini_dir/)
}

// /usage 仍走真实 fetchUsage/createUsageReader，仅为 kit 的进程内 FakeStream 补齐 destroy。
// 先排队输出再由 testkit 排队 close，不执行夹具文件、更不会启动真实 agy。
function replyUsageChild(kit, args, { code = 0, stdout = "", stderr = "" }) {
  const child = [...kit.children].find(child => child.args === args)
  assert.ok(child, "没有找到本次模拟额度子进程")
  child.stdout.destroy = () => {}
  child.stderr.destroy = () => {}
  setImmediate(() => {
    if (stdout) child.stdout.emit("data", Buffer.from(stdout))
    if (stderr) child.stderr.emit("data", Buffer.from(stderr))
  })
  return code
}

async function timed(fn) {
  const started = performance.now()
  const value = await fn()
  return { value, ms: performance.now() - started }
}

function ids(models) {
  return Object.keys(models).sort()
}

function assertFallbackPresent(models) {
  for (const id of FALLBACK_IDS) assert.ok(models[id], `目录缺少 ${id}`)
  for (const id of NOT_YET_OFFERED) assert.equal(models[id], undefined, `没有会话开放就列出了 ${id}`)
}

// 后台刷新结束（假子进程已关）且模块自己的定时器都已清掉。
async function settle(kit) {
  for (let i = 0; i < 20 && kit.children.size; i++) await sleep(10)
  await tick()
  await tick()
}

test("没有 agy 时直接给静态目录，不起子进程", async () => {
  await withKit({ agyPath: null }, async (kit) => {
    const { value, ms } = await timed(() => kit.models())
    assertFallbackPresent(value)
    assert.equal(kit.modelsSpawns.length, 0)
    assert.ok(ms < FAST_BUDGET_MS, `耗时 ${ms}ms`)
  })
})

// JZGiVvkSOA75376 on X: a signed-out agy opens Google's sign-in in the browser
// whenever it runs (on Windows through ShellExecuteW, past any BROWSER shim).
test("agy 没存登录时不在后台跑 agy models、不起探测会话，请求答需要重新登录", async () => {
  await withKit({ platform: "darwin", storedSignIn: "missing", modelsBehavior: DYNAMIC_OK }, async (kit) => {
    assertFallbackPresent(await kit.models())
    const warming = kit.plugin.provider.warming?.()
    if (warming) await warming
    await settle(kit)
    assert.equal(kit.modelsSpawns.length, 0, "没登录也跑了 agy models")
    assert.equal(kit.acpSpawns.length, 0, "没登录也起了探测会话")
    assert.ok(kit.execFiles.some(c => c.file === "/usr/bin/security" && c.args.includes("antigravity")))
    const response = await kit.request(baseBody())
    assert.equal(response.status, 401)
    assert.equal(response.headers.get("X-Magpie-Sign-In"), "expired")
    assert.match(await response.text(), /isn't signed in/)
    assert.equal(kit.acpSpawns.length, 0, "没登录也为请求起了 agy")
  })
  // 存着能续期的登录（access token 过期也一样）：照常列目录
  const value = "go-keyring-base64:" + Buffer.from(JSON.stringify({ token: { access_token: "a", refresh_token: "r", expiry: "2020-01-01T00:00:00Z" } })).toString("base64")
  await withKit({ platform: "darwin", storedSignIn: value + "\n", modelsBehavior: DYNAMIC_OK }, async (kit) => {
    await kit.models()
    const warming = kit.plugin.provider.warming?.()
    if (warming) await warming
    await settle(kit)
    assert.ok(kit.modelsSpawns.length >= 1, "有登录却没跑 agy models")
  })
})

// gateway/文件登录兼容同时覆盖目录 helper、生成实际启动及 step 计量。
test("gateway 文件登录：private config 只去 gateway/models，token 与 conversations 实时共享", async t => {
  await withGatewayKit({ acpHelp: "  --gemini-dir string\n" }, async kit => {
    const fixture = gatewayFixture(kit.home)
    const extension = path.join(fixture.source, "config", "extensions")
    fs.mkdirSync(extension)
    fs.writeFileSync(path.join(extension, "settings.json"), '{"keep":true}', "utf8")
    const expected = path.join(kit.env.XDG_STATE_HOME, "magpie-agy-bridge", "agy-own")
    const usageDir = await kit.module.__catalogUsageDir()
    assert.equal(usageDir.gateway, true)
    assert.equal(usageDir.dir, expected)
    assert.equal(kit.helpSpawns.length, 0, "额度目录选择不得启动游离于 usage deadline 的 ACP help")

    const own = await kit.module.geminiDirArgs(kit.agyPath)
    assert.deepEqual([...own.args], ["--gemini-dir", expected])
    assert.equal(own.dir, expected)
    const retained = structuredClone(GATEWAY_CONFIG)
    delete retained.gateway
    delete retained.models
    const privateConfig = path.join(expected, "config", "config.json")
    assert.deepEqual(JSON.parse(fs.readFileSync(privateConfig, "utf8")), retained)
    assert.equal(fs.lstatSync(privateConfig).isSymbolicLink(), false, "config.json 必须私有，不能改写原文件")
    assert.equal(fs.readFileSync(fixture.configFile, "utf8"), fixture.configText)
    assert.equal(fs.realpathSync(path.join(expected, "config", "extensions")), fs.realpathSync(extension))

    const sharedCli = path.join(expected, "antigravity-cli")
    assert.equal(fs.lstatSync(sharedCli).isSymbolicLink(), true)
    assert.equal(fs.realpathSync(sharedCli), fs.realpathSync(path.dirname(fixture.tokenFile)))
    assert.equal(fs.readFileSync(path.join(sharedCli, "antigravity-oauth-token"), "utf8"), FILE_TOKEN)
    // 模拟 agy 原子替换 token，而不是只覆写原 inode；目录 junction/symlink 仍应立即读到新文件。
    fs.writeFileSync(fixture.tokenFile + ".new", FILE_TOKEN.replace("fixture-access", "renewed-fixture"), "utf8")
    fs.renameSync(fixture.tokenFile + ".new", fixture.tokenFile)
    assert.match(fs.readFileSync(path.join(sharedCli, "antigravity-oauth-token"), "utf8"), /renewed-fixture/)
    fs.writeFileSync(path.join(sharedCli, "conversations", "new-session.db"), "fixture step record", "utf8")
    assert.equal(fs.readFileSync(path.join(fixture.conversations, "new-session.db"), "utf8"), "fixture step record")

    const unchangedAt = fs.statSync(privateConfig).mtimeMs
    assert.equal(gatewayFreeDir(kit.home, kit.env), expected)
    assert.equal(fs.statSync(privateConfig).mtimeMs, unchangedAt, "重复准备不得无故改写 private config")
    const changedConfig = { ...GATEWAY_CONFIG, custom: { updated: true }, gateway: { enabled: true, endpoint: "https://other.example.invalid" } }
    const changedText = JSON.stringify(changedConfig, null, 2) + "\n"
    fs.writeFileSync(fixture.configFile, changedText, "utf8")
    assert.equal(gatewayFreeDir(kit.home, kit.env), expected)
    const nextRetained = structuredClone(changedConfig)
    delete nextRetained.gateway
    delete nextRetained.models
    assert.deepEqual(JSON.parse(fs.readFileSync(privateConfig, "utf8")), nextRetained)
    assert.equal(fs.readFileSync(fixture.configFile, "utf8"), changedText)
    kit.defaultPrompt = async agent => {
      const launch = kit.acpSpawns.at(-1)
      assert.equal(launch.args[launch.args.indexOf("--gemini-dir") + 1], expected)
      assert.equal(launch.args.includes("--agent"), false)
      assert.equal(launch.args.includes("--add-dir"), false)
      const hooks = JSON.parse(fs.readFileSync(path.join(launch.cwd, ".agents", "hooks.json"), "utf8"))
      const command = hooks["pi-tool-gate"].PreToolUse[0].hooks[0].command
      let gate = command
      if (fs.existsSync(path.join(launch.cwd, ".agents", "tool-gate.cmd"))) {
        gate += fs.readFileSync(path.join(launch.cwd, ".agents", "tool-gate.cmd"), "utf8")
      }
      assert.ok(gate.includes("mcp_ide-tools_*"))
      await agent.tool("Read", { path: "/fixture.txt" })
    }
    const parsed = await readSse(await kit.request(baseBody()))
    assert.equal(parsed.error, null)
    assert.equal(parsed.stopReason, "tool_use")
    assert.ok(parsed.content.some(block => block.type === "tool_use" && block.name === "Read"))
    assert.equal(fs.readFileSync(fixture.configFile, "utf8"), changedText)
    t.diagnostic(`${process.platform}: antigravity-cli 真实目录链接，token 原子替换及 conversations 双向可见`)
  })
})

test("gateway 显式 default：无文件登录也使用 gateway-free，兼容 --gemini_dir help", async () => {
  await withGatewayKit({ env: { AGY_BRIDGE_GEMINI_DIR: "default" }, acpHelp: "  --gemini_dir string\n" }, async kit => {
    const fixture = gatewayFixture(kit.home, { fileSignIn: false })
    const expected = path.join(kit.env.XDG_STATE_HOME, "magpie-agy-bridge", "agy-own")
    assert.equal(kit.module.fileSignIn(), false)
    const own = await kit.module.geminiDirArgs(kit.agyPath)
    assert.deepEqual([...own.args], ["--gemini-dir", expected])
    assert.equal((await kit.module.__catalogUsageDir()).dir, expected)
    kit.defaultPrompt = async agent => { await agent.text("ok") }
    const parsed = await readSse(await kit.request(baseBody({ tools: [] })))
    assert.equal(parsed.error, null)
    assert.equal(parsed.stopReason, "end_turn")
    const launch = kit.acpSpawns[0]
    assert.equal(launch.args[launch.args.indexOf("--gemini-dir") + 1], expected)
    assert.equal(fs.readFileSync(fixture.configFile, "utf8"), fixture.configText)
    assert.equal(fs.existsSync(fixture.tokenFile), false, "准备目录不能凭空创造登录凭据")
  })
})

test("gateway 正常桥独立 dir 不变，显式自定义 dir 不被文件登录覆盖", async t => {
  for (const explicit of [false, true]) {
    await t.test(explicit ? "显式自定义 dir + 文件登录" : "默认桥 dir + 非文件登录", async () => {
      await withGatewayKit({ acpHelp: "  --gemini-dir string\n" }, async kit => {
        const fixture = gatewayFixture(kit.home, { fileSignIn: explicit })
        let expected = path.join(kit.env.XDG_STATE_HOME, "magpie-agy-bridge", "agy-home")
        if (explicit) {
          expected = path.join(kit.tmp, "自定义 bridge dir")
          kit.env.AGY_BRIDGE_GEMINI_DIR = expected
        }
        const usageDir = await kit.module.__catalogUsageDir()
        assert.equal(usageDir.dir, expected)
        assert.equal(usageDir.gateway, true)
        assert.equal(kit.helpSpawns.length, 0)
        const own = await kit.module.geminiDirArgs(kit.agyPath)
        assert.deepEqual([...own.args], ["--gemini-dir", expected])
        assert.equal(fs.existsSync(path.join(expected, "antigravity-cli")), false, "正常独立 dir 不应迁入默认账号的文件")
        assert.equal(fs.existsSync(path.join(kit.env.XDG_STATE_HOME, "magpie-agy-bridge", "agy-own")), false)
        assert.equal(fs.readFileSync(fixture.configFile, "utf8"), fixture.configText)
      })
    })
  }
})

test("gateway 关闭：文件登录/default 仍用原目录，正常桥 dir 仍独立", async t => {
  for (const mode of ["file", "default", "bridge"]) {
    await t.test(mode, async () => {
      const env = mode === "default" ? { AGY_BRIDGE_GEMINI_DIR: "default" } : {}
      await withGatewayKit({ env, acpHelp: "  --gemini-dir string\n" }, async kit => {
        const fixture = gatewayFixture(kit.home, { config: { ...GATEWAY_CONFIG, gateway: { enabled: false } }, fileSignIn: mode === "file" })
        assert.equal(kit.module.appGatewayOn(), false)
        const usageDir = await kit.module.__catalogUsageDir()
        assert.equal(usageDir.gateway, false)
        assert.equal(usageDir.dir, null)
        assert.equal(kit.helpSpawns.length, 0)
        const own = await kit.module.geminiDirArgs(kit.agyPath)
        if (mode === "bridge") {
          assert.deepEqual([...own.args], ["--gemini-dir", path.join(kit.env.XDG_STATE_HOME, "magpie-agy-bridge", "agy-home")])
        } else {
          assert.deepEqual([...own.args], [])
          assert.equal(own.dir, null)
          assert.equal(kit.helpSpawns.length, 0)
        }
        assert.equal(fs.existsSync(path.join(kit.env.XDG_STATE_HOME, "magpie-agy-bridge", "agy-own")), false)
        assert.equal(fs.readFileSync(fixture.configFile, "utf8"), fixture.configText)
      })
    })
  }
})

test("gateway config 坏 JSON/非对象：private config 不复制坏形状，原文件不变", async () => {
  await withGatewayKit({}, async kit => {
    for (const config of ["{", "null", "[]", '[{"gateway":{"enabled":true}}]', "true", "17", '"bad shape"']) {
      const fixture = gatewayFixture(kit.home, { config })
      assert.equal(kit.module.appGatewayOn(), config === "{", `gateway 检测：${config}`)
      const own = gatewayFreeDir(kit.home, kit.env)
      assert.ok(own, `不能准备目录：${config}`)
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(own, "config", "config.json"), "utf8")), {})
      assert.equal(fs.readFileSync(fixture.configFile, "utf8"), config)
    }
    assert.equal(kit.helpSpawns.length, 0)
    assert.equal(kit.otherSpawns.length, 0)
  })
})

test("gateway 目录无法创建：额度明确不可查询，不启动 /usage、不标凭据失效", async () => {
  await withGatewayKit({ acpHelp: "  --gemini-dir string\n" }, async kit => {
    const fixture = gatewayFixture(kit.home)
    kit.env.XDG_STATE_HOME = path.join(kit.tmp, "state-is-a-file")
    fs.writeFileSync(kit.env.XDG_STATE_HOME, "block mkdir", "utf8")
    assert.equal(gatewayFreeDir(kit.home, kit.env), null)
    const result = await kit.plugin.auth.usage()
    assertGatewayUnavailable(result)
    assert.equal(kit.helpSpawns.length, 0)
    assert.equal(kit.otherSpawns.length, 0)
    const own = await kit.module.geminiDirArgs(kit.agyPath)
    assert.deepEqual([...own.args], [])
    assert.equal(own.dir, null)
    kit.defaultPrompt = async agent => { await agent.text("ok") }
    const parsed = await readSse(await kit.request(baseBody({ tools: [] })))
    assert.equal(parsed.error, null)
    assert.equal(parsed.stopReason, "end_turn")
    assert.equal(kit.acpSpawns.length, 1)
    assert.equal(kit.acpSpawns[0].args.includes("--gemini-dir"), false)
    assert.equal(fs.readFileSync(fixture.configFile, "utf8"), fixture.configText)
    assert.equal(fs.readFileSync(fixture.tokenFile, "utf8"), FILE_TOKEN)
  })
})

test("gateway ACP 不支持 dir flag：探测与生成均按上游回退原目录", async () => {
  await withGatewayKit({ acpHelp: "  --log-file string\n" }, async kit => {
    const fixture = gatewayFixture(kit.home)
    const own = await kit.module.geminiDirArgs(kit.agyPath)
    assert.deepEqual([...own.args], [])
    assert.equal(own.dir, null)
    assert.equal(kit.helpSpawns.length, 1)
    assert.equal(fs.existsSync(path.join(kit.env.XDG_STATE_HOME, "magpie-agy-bridge", "agy-own")), false)
    kit.defaultPrompt = async agent => { await agent.text("ok") }
    const parsed = await readSse(await kit.request(baseBody({ tools: [] })))
    assert.equal(parsed.error, null)
    assert.equal(parsed.stopReason, "end_turn")
    assert.equal(kit.acpSpawns.length, 1)
    assert.equal(kit.acpSpawns[0].args.includes("--gemini-dir"), false)
    assert.equal(fs.readFileSync(fixture.configFile, "utf8"), fixture.configText)
  })
})

test("gateway /usage 自行检验隐藏 flag：不探测 ACP，拒绝时明确不可查询、空 groups 不假造额度", async t => {
  const report = groups => JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups } } })
  const cases = [
    { label: "print flag 不支持", code: 1, stderr: "unknown flag: --gemini_dir", stdout: "" },
    { label: "网关式空 groups", code: 0, stdout: report([]) },
    { label: "print 支持但 ACP help 不支持", code: 0, stdout: report([{ name: "Fixture quota", buckets: [{ id: "fixture-5h", window: "5h", remaining_fraction: 0.75 }] }]) },
  ]
  for (const scenario of cases) {
    await t.test(scenario.label, async () => {
      let kit
      await withGatewayKit({
        acpHelp: "  --log-file string\n",
        onSpawn: (_file, args) => {
          if (args[0] === "--help") return 0
          if (args[0] === "--version") return replyUsageChild(kit, args, { stdout: "1.5.19\n" })
          assert.ok(args.includes("/usage"), `意外的模拟进程：${args}`)
          return replyUsageChild(kit, args, scenario)
        },
      }, async instance => {
        kit = instance
        const fixture = gatewayFixture(kit.home)
        const result = await kit.plugin.auth.usage()
        const calls = kit.otherSpawns.filter(call => call.args.includes("/usage"))
        assert.equal(calls.length, 1)
        const expected = path.join(kit.env.XDG_STATE_HOME, "magpie-agy-bridge", "agy-own")
        assert.deepEqual([...calls[0].args.slice(0, 2)], ["--gemini_dir", expected])
        assert.equal(calls[0].args[calls[0].args.indexOf("--agent") + 1], "pi-usage")
        assert.equal(kit.helpSpawns.length, 0, "usage 不能复用生成路径的 ACP help 探测")
        assert.equal(kit.acpSpawns.length, 0)
        assert.equal(fs.existsSync(calls[0].opts.cwd), false, "usage 临时工作区应清理")
        if (scenario.code === 1) {
          assertGatewayUnavailable(result)
        } else if (scenario.label === "网关式空 groups") {
          assert.deepEqual([...result.windows], [])
          assert.equal(result.signIn, "kept")
          assert.match(result.error, /Limits not available.*no enabled, measured quota buckets/)
        } else {
          assert.equal(result.error, undefined)
          assert.equal(result.windows.length, 1)
          assert.equal(result.windows[0].used, 25)
          assert.equal(result.windows[0].aside, true)
          assert.equal(result.signIn, "kept")
        }
        assert.equal(fs.readFileSync(fixture.configFile, "utf8"), fixture.configText)
      })
    })
  }
})

test("gateway currentHome 独立账号仍 args[]，额度拒绝复用默认账号的私有目录", async () => {
  await withGatewayKit({ acpHelp: "  --gemini-dir string\n" }, async kit => {
    gatewayFixture(kit.home)
    const accountHome = path.join(kit.env.XDG_STATE_HOME, "magpie-agy-bridge", "accounts", "abcde12345")
    const fixture = gatewayFixture(accountHome)
    await kit.module.__catalogInAccount(accountHome, async () => {
      const own = await kit.module.geminiDirArgs(kit.agyPath)
      assert.deepEqual([...own.args], [])
      assert.equal(own.dir, null)
      const usageDir = await kit.module.__catalogUsageDir()
      assert.equal(usageDir.gateway, true)
      assert.equal(usageDir.dir, null)
    })
    const result = await kit.plugin.auth.usage(async () => ({ metadata: { agyHome: "abcde12345" } }))
    assertGatewayUnavailable(result)
    assert.equal(kit.helpSpawns.length, 0)
    assert.equal(kit.otherSpawns.length, 0)
    assert.equal(fs.existsSync(path.join(kit.env.XDG_STATE_HOME, "magpie-agy-bridge", "agy-own")), false)
    assert.equal(fs.readFileSync(fixture.configFile, "utf8"), fixture.configText)
  })
})

test("gateway 生成沿用无网关镜像：保留文件登录并读取共享 conversations 的 SQLite 增量计量", async t => {
  let DatabaseSync
  try {
    const sqlite = await import("node:sqlite")
    DatabaseSync = sqlite.DatabaseSync
  } catch {
    t.skip("当前 Node 没有 node:sqlite，未验证真实 step 存储")
    return
  }
  await withGatewayKit({ acpHelp: "  --gemini-dir string\n" }, async kit => {
    const fixture = gatewayFixture(kit.home)
    // Do not preselect a directory: generation must choose the gateway-free
    // mirror itself and retain the token/conversation directory links.
    const ownDir = path.join(kit.env.XDG_STATE_HOME, "magpie-agy-bridge", "agy-own")
    const skill = "fixture-gateway-skill"
    fs.mkdirSync(path.join(fixture.source, "antigravity-cli", "builtin", "skills", skill), { recursive: true })
    let sourceDb
    kit.defaultPrompt = async agent => {
      const launch = kit.acpSpawns.at(-1)
      assert.equal(launch.args[launch.args.indexOf("--gemini-dir") + 1], ownDir)
      assert.equal(launch.args.includes("--agent"), false)
      assert.equal(fs.readFileSync(path.join(ownDir, "antigravity-cli", "antigravity-oauth-token"), "utf8"), FILE_TOKEN)
      const config = JSON.parse(fs.readFileSync(path.join(ownDir, "config", "config.json"), "utf8"))
      assert.equal(config.gateway, undefined)
      assert.equal(config.models, undefined)
      const skills = JSON.parse(fs.readFileSync(path.join(launch.cwd, ".agents", "skills.json"), "utf8"))
      assert.ok(skills.exclude.includes(skill))
      const hooks = JSON.parse(fs.readFileSync(path.join(launch.cwd, ".agents", "hooks.json"), "utf8"))
      assert.equal(hooks["pi-tool-gate"].PreToolUse[0].matcher, "*")
      const [turn] = kit.turns
      assert.equal(turn.stepsFile, path.join(ownDir, "antigravity-cli", "conversations", `${agent.sessionId}.db`))
      assert.equal(fs.realpathSync(path.dirname(turn.stepsFile)), fs.realpathSync(fixture.conversations))
      // 在原 conversations 写入两次模型调用；若误用 ACP 累计，input 会是 210 而不是末次 110。
      sourceDb = path.join(fixture.conversations, `${agent.sessionId}.db`)
      const db = new DatabaseSync(sourceDb)
      try {
        db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB)")
        const insert = db.prepare("INSERT INTO steps VALUES (?, 15, 3, ?)")
        // Protobuf field 9：input / output / cache read / thinking，均用单字节 varint。
        insert.run(1, Buffer.from([0x4a, 8, 0x10, 100, 0x18, 3, 0x28, 20, 0x48, 1]))
        insert.run(2, Buffer.from([0x4a, 8, 0x10, 110, 0x18, 4, 0x28, 25, 0x48, 2]))
      } finally {
        db.close()
      }
      await agent.text("ok")
      return { stopReason: "end_turn", usage: { inputTokens: 210, cachedReadTokens: 45, outputTokens: 7, thoughtTokens: 3, totalTokens: 262 } }
    }
    const parsed = await readSse(await kit.request(baseBody({ tools: [], model: "agy-cli/gemini-4-argon" })))
    assert.equal(parsed.error, null, JSON.stringify(parsed.error))
    assert.deepEqual(parsed.usage, {
      input_tokens: 110,
      cache_read_input_tokens: 25,
      cache_creation_input_tokens: 0,
      output_tokens: 7,
      output_tokens_details: { thinking_tokens: 3 },
    })
    const [turn] = kit.turns
    assert.equal(turn.stepUsageReconciled, true)
    assert.equal(fs.realpathSync(turn.stepsFile), fs.realpathSync(sourceDb))
    assert.equal(fs.readFileSync(fixture.configFile, "utf8"), fixture.configText)
    t.diagnostic(`${process.platform}: 原目录 SQLite → 私有目录 step 路径 → fetch/SSE 计量，两个调用合计输出且仅取末次输入`)
  })
})

test("gateway Windows 文件 symlink EPERM 回退 copy：非实时共享，不把快照当成 token 链接", { concurrency: false }, async t => {
  await withKit({}, async kit => {
    const fixture = gatewayFixture(kit.home)
    const looseFile = path.join(fixture.source, "config", "preferences.json")
    fs.writeFileSync(looseFile, "original preference", "utf8")
    const originalSymlink = fs.symlinkSync
    const attempted = []
    let own
    // 只在本次同步 helper 调用、且目标是临时 home 时注入无文件链接权限；目录 junction 仍真建。
    fs.symlinkSync = (target, file, type) => {
      const relative = path.relative(fixture.source, target)
      assert.equal(path.isAbsolute(relative), false, "只允许拦截临时 home 下的源路径")
      assert.ok(relative !== ".." && !relative.startsWith(`..${path.sep}`), "不能触及临时 home 以外的路径")
      attempted.push(type)
      if (type === "file") throw Object.assign(new Error("fixture file symlink denied"), { code: "EPERM" })
      return originalSymlink(target, file, type)
    }
    try {
      own = gatewayFreeDir(kit.home, kit.env, "win32")
    } finally {
      fs.symlinkSync = originalSymlink
    }
    assert.ok(own)
    assert.ok(attempted.includes("file"), "未实际触发文件 symlink 无权限分支")
    assert.ok(attempted.includes("junction"), "目录没有使用真实 junction 分支")
    const copy = path.join(own, "config", "preferences.json")
    assert.equal(fs.lstatSync(copy).isSymbolicLink(), false)
    assert.equal(fs.readFileSync(copy, "utf8"), "original preference")
    fs.writeFileSync(looseFile, "source changed", "utf8")
    assert.equal(fs.readFileSync(copy, "utf8"), "original preference", "copy 不会随源文件实时更新")
    assert.equal(gatewayFreeDir(kit.home, kit.env, "win32"), own)
    assert.equal(fs.readFileSync(copy, "utf8"), "original preference", "当前 helper 保留已复制文件，再调用也不会刷新它")
    fs.writeFileSync(copy, "private changed", "utf8")
    assert.equal(fs.readFileSync(looseFile, "utf8"), "source changed", "copy 的写入也不会回传")
    const linkedToken = path.join(own, "antigravity-cli", "antigravity-oauth-token")
    fs.writeFileSync(fixture.tokenFile, FILE_TOKEN.replace("fixture-access", "token-through-junction"), "utf8")
    assert.equal(fs.realpathSync(linkedToken), fs.realpathSync(fixture.tokenFile))
    assert.match(fs.readFileSync(linkedToken, "utf8"), /token-through-junction/)
    assert.equal(fs.readFileSync(fixture.configFile, "utf8"), fixture.configText)
    t.diagnostic(`${process.platform}: 文件 EPERM 为受控注入；目录 junction 真实创建；copy 双向不共享且重复准备不刷新，token 不受影响`)
  })
})

test("首次 agy models 卡死时 750ms 内返回非空静态目录", async () => {
  await withKit({ modelsBehavior: { hang: true } }, async (kit) => {
    const { value, ms } = await timed(() => kit.models())
    assert.ok(ms < FAST_BUDGET_MS, `首次目录耗时 ${Math.round(ms)}ms，超过 ${FAST_BUDGET_MS}ms`)
    assertFallbackPresent(value)
    assert.equal(kit.modelsSpawns.length, 1)
    assert.equal(kit.timers.refed().length, 0, "agy models 卡死期间不应有挂住 Node 退出的模块定时器")
    await kit.finishChildren()
    assert.equal(kit.timers.refed().length, 0, "子进程结束后不应残留挂住退出的定时器")
    // 探测一起就在 warming() 里：等它跑完再数，不靠固定时长。
    const warming = kit.plugin.provider.warming?.()
    if (warming) await warming
    await settle(kit)
    assert.equal(kit.acpSpawns.length, 0, "agy models 没答出来时不应起探测会话")
  })
})

test("首次快速成功时直接拿到动态目录", async () => {
  await withKit({ modelsBehavior: DYNAMIC_OK }, async (kit) => {
    const models = await kit.models()
    assert.ok(models["gemini-9-test"], "动态独有家族未出现在目录")
    assert.deepEqual(models["gemini-9-test"].variants && Object.keys(models["gemini-9-test"].variants).sort(), ["high", "low"])
    assert.equal(models["mystery-model"], undefined, "没有会话开放的非 Gemini 型号不应列出")
  })
})

test("会话开放的型号才列出：不等请求，探测会话就列出 Claude、GPT-OSS 和 agy models 没列的型号", async () => {
  await withKit({ modelsBehavior: DYNAMIC_OK, offeredModels: [
    ["gemini-4-argon-high", "Gemini 4 Argon (High)"], ["gemini-4-argon-low", "Gemini 4 Argon (Low)"],
    ["claude-opus-5-5-high", "Claude Opus 5.5 (High)"], ["claude-opus-5-5-low", "Claude Opus 5.5 (Low)"],
    ["gpt-oss-120b-medium", "GPT-OSS 120B (Medium)"], ["offered-only", "Offered Only"],
  ] }, async (kit) => {
    await kit.models()
    await settle(kit)
    const after = await kit.models()
    assert.deepEqual(Object.keys(after["claude-opus-5-5"]?.variants ?? {}).sort(), ["high", "low"])
    assert.deepEqual(JSON.parse(JSON.stringify(after["claude-opus-5-5"].limit)), { context: 1000000, output: 64000 })
    assert.deepEqual(JSON.parse(JSON.stringify(after["gpt-oss-120b"]?.limit ?? null)), { context: 131072, output: 32768 })
    assert.ok(after["offered-only"], "会话开放而 agy models 没列的型号应列出")
    assert.equal(after["claude-sonnet-5-5"], undefined, "agy models 列出但会话没开放的型号不应列出")
    assert.equal(after["gemini-3.8-flash"], undefined, "会话没开放的 Gemini 也不应列出")
    assert.equal(after["mystery-model"], undefined)
    assert.ok(after["gemini-4-argon"])
    // 探测只开会话、不发 prompt，与生成统一使用 pi-agy 的自报身份，进程跑完就关。
    assert.equal(kit.acpLog.filter(entry => entry.method === "session/prompt").length, 0, "探测不应发 prompt")
    assert.equal(kit.acpLog.filter(entry => entry.method === "session/new").length, 1)
    assert.deepEqual(kit.acpLog.find(entry => entry.method === "initialize")?.params?.clientInfo, {
      name: "pi-agy",
      title: "Pi Antigravity Provider",
      version: "1.5.0",
    })
    assert.deepEqual(kit.acpSpawns.map(spawn => spawn.args), [[
      "acp", "--gemini-dir", path.join(kit.env.XDG_STATE_HOME, "magpie-agy-bridge", "agy-home"),
      "--include-default-customizations=false",
    ]])
    assert.equal(kit.children.size, 0, "探测的 agy acp 应已退出")
    // 已知开放什么之后不再探测。
    kit.clock.advance(CATALOG_TTL_MS)
    await kit.models()
    await settle(kit)
    assert.equal(kit.acpSpawns.length, 1)
  })
})

test("探测会话失败（agy 要求登录）时只列 Gemini，限流后再试，成功即列出", async () => {
  await withKit({ modelsBehavior: DYNAMIC_OK, sessionNewError: { code: -32000, message: "Authentication required" }, offeredModels: [
    ["gemini-4-argon-high", "Gemini 4 Argon (High)"], ["claude-opus-5-5-high", "Claude Opus 5.5 (High)"], ["claude-opus-5-5-low", "Claude Opus 5.5 (Low)"],
  ] }, async (kit) => {
    await kit.models()
    await settle(kit)
    const failed = await kit.models()
    assert.equal(failed["claude-opus-5-5"], undefined)
    assert.ok(failed["gemini-4-argon"])
    assert.equal(kit.children.size, 0, "失败的探测也应关掉 agy acp")
    assert.equal(kit.acpSpawns.length, 1, "一分钟内不再探测")
    kit.sessionNewError = null
    kit.clock.advance(60_000)
    await kit.models()
    // 新鲜目录不等探测：等它起来并跑完。
    for (let i = 0; i < 200 && kit.acpSpawns.length < 2; i++) await sleep(5)
    await settle(kit)
    assert.equal(kit.acpSpawns.length, 2)
    const listed = await kit.models()
    assert.deepEqual(Object.keys(listed["claude-opus-5-5"]?.variants ?? {}).sort(), ["high", "low"])
  })
})

test("会话后来开放的型号变了，目录随之更新", async () => {
  await withKit({ modelsBehavior: DYNAMIC_OK, offeredModels: [["gemini-4-argon-high", "Gemini 4 Argon (High)"], ["gemini-4-argon-low", "Gemini 4 Argon (Low)"]] }, async (kit) => {
    await kit.models()
    await settle(kit)
    assert.equal((await kit.models())["claude-opus-5-5"], undefined)
    kit.offeredModels = [["gemini-4-argon-high", "Gemini 4 Argon (High)"], ["claude-opus-5-5-high", "Claude Opus 5.5 (High)"], ["claude-opus-5-5-low", "Claude Opus 5.5 (Low)"]]
    kit.defaultPrompt = async (agent) => {
      await agent.text("ok")
      return { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 1 } }
    }
    const parsed = await readSse(await kit.request(baseBody({ model: "agy-cli/gemini-4-argon", tools: [], messages: [{ role: "user", content: "hi" }] })))
    assert.equal(parsed.error, null, JSON.stringify(parsed.error))
    assert.ok((await kit.models())["claude-opus-5-5"])
  })
})

// #1064（hiee3）：真实登录的 agy 上 `agy models` 约 4.4s、agy acp 开会话约 3s，都远过 500ms 的快速等待。
// 这里各模拟 1.5s：第一次 models() 只能给静态目录，但列表一到就该起探测，
// 后台跑完后的第一次 models() 就要有 Claude 和 GPT-OSS，不该要第三次。
const SLOW_MS = 1_500
const OFFERED_CLAUDE = [
  ["gemini-4-argon-high", "Gemini 4 Argon (High)"], ["gemini-4-argon-low", "Gemini 4 Argon (Low)"],
  ["claude-opus-5-5-high", "Claude Opus 5.5 (High)"], ["claude-opus-5-5-low", "Claude Opus 5.5 (Low)"],
  ["claude-sonnet-5-5-high", "Claude Sonnet 5.5 (High)"], ["claude-sonnet-5-5-low", "Claude Sonnet 5.5 (Low)"],
  ["gpt-oss-120b-medium", "GPT-OSS 120B (Medium)"],
]
const SLOW_AGY = { modelsBehavior: { stdout: modelsOutput(BASE_MODEL_ROWS), delayMs: SLOW_MS }, sessionNewDelayMs: SLOW_MS, offeredModels: OFFERED_CLAUDE }

// 等后台的列表与探测都结束：等状态（没有在跑的假子进程，且插件说没有在热身），不等固定时长。
async function warmed(kit) {
  const warming = kit.plugin.provider.warming?.()
  if (warming) await warming
  for (let i = 0; i < 1000 && kit.children.size; i++) await sleep(10)
  await settle(kit)
}

function assertClaudeListed(models, label) {
  for (const id of ["claude-opus-5-5", "claude-sonnet-5-5", "gpt-oss-120b"]) assert.ok(models[id], `${label}：没有 ${id}，只有 ${ids(models).join(", ")}`)
}

test("#1064 慢 agy：第一次 models() 给静态目录，后台热身后的第一次就列出 Claude 和 GPT-OSS", async () => {
  await withKit(SLOW_AGY, async (kit) => {
    const { value: first, ms } = await timed(() => kit.models())
    assert.ok(ms < FAST_BUDGET_MS, `首次目录耗时 ${Math.round(ms)}ms`)
    assertFallbackPresent(first)
    await warmed(kit)
    assert.equal(kit.acpSpawns.length, 1, "列表一到就该起一次探测会话")
    const { value: after, ms: warmMs } = await timed(() => kit.models())
    assert.ok(warmMs < 100, `热身后的目录耗时 ${Math.round(warmMs)}ms`)
    assertClaudeListed(after, "热身后的第一次 models()")
    assert.equal(kit.modelsSpawns.length, 1)
    assert.equal(kit.acpSpawns.length, 1)
    assert.equal(kit.plugin.provider.warming(), null, "热身完了不该还说在热身")
  })
})

// #1086（yinbing-666）：重启后在 agy 再次回答前，也该列出上次的完整目录，而不是只有 Gemini。
test("#1086 重启后第一次 models() 就给上次 agy 列出并开放的目录，坏文件和别的 agy 仍给静态目录", async () => {
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), "agy-catalog-saved-"))
  try {
    const agy = path.join(shared, process.platform === "win32" ? "agy.exe" : "agy")
    fs.writeFileSync(agy, "#!/bin/sh\nexit 99\n", { mode: 0o755 })
    const env = { XDG_STATE_HOME: path.join(shared, "state") }
    await withKit({ ...SLOW_AGY, agyPath: agy, env }, async (kit) => {
      assertFallbackPresent(await kit.models())
      await warmed(kit)
      assertClaudeListed(await kit.models(), "第一次运行")
    })
    const file = path.join(shared, "state", "magpie-agy-bridge", "models.json")
    const saved = fs.readFileSync(file, "utf8")
    assert.match(saved, /claude-sonnet-5-5-high/)

    // 重启：agy 还是慢，第一次 models() 就该有 Claude；探测等 agy models 回答后才起。
    await withKit({ ...SLOW_AGY, agyPath: agy, env }, async (kit) => {
      const { value: first, ms } = await timed(() => kit.models())
      assert.ok(ms < FAST_BUDGET_MS, `重启后首次目录耗时 ${Math.round(ms)}ms`)
      assertClaudeListed(first, "重启后第一次")
      assert.equal(kit.acpSpawns.length, 0, "agy models 回答前不该起探测会话")
      assert.equal(kit.modelsSpawns.length, 1, "保存的目录也要再问一次 agy")
      await warmed(kit)
    })

    // 另一个 agy 可执行文件不用这份目录。
    await withKit({ ...SLOW_AGY, env }, async (kit) => {
      assertFallbackPresent(await kit.models())
      await warmed(kit)
    })

    // 半截文件：当作不知道，给静态目录。
    fs.writeFileSync(file, saved.slice(0, Math.floor(saved.length / 2)))
    await withKit({ ...SLOW_AGY, agyPath: agy, env }, async (kit) => {
      assertFallbackPresent(await kit.models())
      await warmed(kit)
    })
  } finally {
    fs.rmSync(shared, { recursive: true, force: true })
  }
})

test("#1064 慢 agy：已登录时 authorize 读到的列表和探测就是目录，紧接着的 models() 不再是静态目录", async () => {
  await withKit(SLOW_AGY, async (kit) => {
    const { value: started, ms } = await timed(() => kit.plugin.auth.methods[0].authorize())
    assert.equal(started.method, "auto")
    assert.ok(ms < SLOW_MS * 2 + 3_000, `登录检查耗时 ${Math.round(ms)}ms`)
    assert.equal((await started.callback()).type, "success")
    const { value: listed, ms: listMs } = await timed(() => kit.models())
    assert.ok(listMs < 100, `登录后的目录耗时 ${Math.round(listMs)}ms`)
    assertClaudeListed(listed, "登录后的第一次 models()")
    assert.equal(kit.modelsSpawns.length, 1, "登录检查读过的列表不该再读一遍")
    assert.equal(kit.acpSpawns.length, 1)
  })
})

test("#1064 登录检查不为探测等太久：会话一直不答时最多多等几秒", async () => {
  // 会话 60s 才答：authorize 只等探测约 3s，不该等到会话答（#1089：上界不留 1s 那么窄的余量）。
  // 下界是计时器，只会晚到不会早到，负载下也不会误报。
  const SESSION_MS = 60_000
  await withKit({ ...SLOW_AGY, sessionNewDelayMs: SESSION_MS }, async (kit) => {
    const { value: started, ms } = await timed(() => kit.plugin.auth.methods[0].authorize())
    assert.equal(started.method, "auto")
    assert.equal(kit.acpSpawns.length, 1, "登录检查该起探测会话")
    assert.ok(ms < SESSION_MS / 2, `登录检查等了会话（${Math.round(ms)}ms）`)
    assert.ok(ms >= SLOW_MS + 2_500, `登录检查没等探测（${Math.round(ms)}ms）`)
    const models = await kit.models()
    assert.ok(models["gemini-4-argon"])
    assert.equal(models["claude-opus-5-5"], undefined, "探测没答前不该列出 Claude")
  })
})

test("#1064 agyPath 变了，旧 agy 开放的型号不再列出，新 agy 重新探测", async () => {
  await withKit({ modelsBehavior: DYNAMIC_OK, offeredModels: OFFERED_CLAUDE }, async (kit) => {
    await kit.models()
    await warmed(kit)
    assertClaudeListed(await kit.models(), "agy-a")
    kit.env.AGY_PATH = kit.makeFakeAgy("agy-b")
    kit.offeredModels = [["gemini-4-argon-high", "Gemini 4 Argon (High)"], ["gemini-4-argon-low", "Gemini 4 Argon (Low)"]]
    const switched = await kit.models()
    assert.deepEqual(ids(switched).filter(id => /^(?:claude|gpt)-/.test(id)), [], "换了 agy 还在列旧 agy 开放的型号")
    await warmed(kit)
    assert.equal(kit.acpSpawns.length, 2, "新 agy 应重新探测")
    assert.equal(kit.acpSpawns.at(-1).file, kit.env.AGY_PATH)
    const after = await kit.models()
    assert.equal(after["claude-opus-5-5"], undefined)
    assert.ok(after["gemini-4-argon"])
  })
})

test("生成握手低于 1.5.19 时拒绝会话，不提高目录探测的独立门槛", async () => {
  await withKit({ agentVersion: "1.4.11" }, async (kit) => {
    kit.defaultPrompt = async (agent) => {
      await agent.text("ok")
      return { stopReason: "end_turn" }
    }
    const response = await kit.request(baseBody({ model: "agy-cli/gemini-4-argon", tools: [], messages: [{ role: "user", content: "hi" }] }))
    const text = response.status === 200 ? JSON.stringify((await readSse(response)).error) : await response.text()
    assert.match(text, /generation requires agy 1\.5\.19 or later.*reported version: 1\.4\.11/)
    assert.equal(kit.module.MIN_AGY_VERSION, "1.4.12")
    assert.equal(kit.acpLog.filter(entry => entry.method === "session/new").length, 0, "旧版本不应开会话")
  })
})

test("新鲜缓存不再等待也不再 spawn", async () => {
  await withKit({ modelsBehavior: DYNAMIC_OK }, async (kit) => {
    await kit.models()
    await settle(kit)
    kit.modelsBehavior = { hang: true }
    const { value, ms } = await timed(() => kit.models())
    assert.ok(ms < 100, `热缓存耗时 ${Math.round(ms)}ms`)
    assert.ok(value["gemini-9-test"])
    assert.equal(kit.modelsSpawns.length, 1)
  })
})

test("TTL 边界：差 1ms 不刷新，到点后台刷新且过期期间仍 750ms 内返回旧动态目录", async () => {
  await withKit({ modelsBehavior: DYNAMIC_OK }, async (kit) => {
    await kit.models()
    await settle(kit)
    assert.equal(kit.modelsSpawns.length, 1)
    kit.modelsBehavior = { hang: true }
    kit.clock.advance(CATALOG_TTL_MS - 1)
    await kit.models()
    assert.equal(kit.modelsSpawns.length, 1, "TTL 未到就重新 spawn 了")
    kit.clock.advance(1)
    const { value, ms } = await timed(() => kit.models())
    assert.equal(kit.modelsSpawns.length, 2, "TTL 到点没有刷新")
    assert.ok(ms < FAST_BUDGET_MS, `过期目录耗时 ${Math.round(ms)}ms`)
    assert.ok(value["gemini-9-test"], "过期刷新卡住时丢了上次的动态目录")
  })
})

test("50 个并发 models() 只 spawn 一次且结果一致", async () => {
  await withKit({ modelsBehavior: { ...DYNAMIC_OK, delayMs: 120 } }, async (kit) => {
    const { value: results, ms } = await timed(() => Promise.all(Array.from({ length: 50 }, () => kit.models())))
    assert.equal(kit.modelsSpawns.length, 1)
    assert.ok(ms < FAST_BUDGET_MS, `并发耗时 ${Math.round(ms)}ms`)
    const first = JSON.stringify(results[0])
    for (const item of results) assert.equal(JSON.stringify(item), first)
    assert.ok(results[0]["gemini-9-test"])
  })
})

test("失败、超时、空输出、不可解析输出都保留动态独有型号，成功后恢复更新", async () => {
  await withKit({ modelsBehavior: DYNAMIC_OK }, async (kit) => {
    assert.ok((await kit.models())["gemini-9-test"])
    await settle(kit)
    const failures = [
      ["退出码非零", { code: 1, stdout: "" }],
      ["被超时杀掉", { killed: true }],
      ["卡死", { hang: true }],
      ["spawn error 事件", { error: true }],
      ["spawn 同步抛错", { throwSync: true }],
      ["空输出", { code: 0, stdout: "" }],
      ["不可解析输出", { code: 0, stdout: "garbage\n\n   \n" }],
    ]
    for (const [label, behavior] of failures) {
      kit.modelsBehavior = behavior
      kit.clock.advance(CATALOG_TTL_MS)
      const before = kit.modelsSpawns.length
      const { value, ms } = await timed(() => kit.models())
      assert.equal(kit.modelsSpawns.length, before + 1, `${label}：没有发起刷新`)
      assert.ok(ms < FAST_BUDGET_MS, `${label}：耗时 ${Math.round(ms)}ms`)
      assert.ok(value["gemini-9-test"], `${label}：动态独有型号被静态表冲掉`)
      await kit.finishChildren()
      await settle(kit)
    }
    kit.modelsBehavior = { stdout: modelsOutput([...BASE_MODEL_ROWS, ["gemini-10-new-high", "G10 (High)"], ["gemini-10-new-low", "G10 (Low)"]]) }
    kit.clock.advance(CATALOG_TTL_MS)
    const recovered = await kit.models()
    assert.ok(recovered["gemini-10-new"], "恢复成功后没有换成新目录")
    assert.equal(recovered["gemini-9-test"], undefined, "成功刷新应整体替换为新目录")
  })
})

test("失败后的立即重试被限流，不形成请求风暴；隔一段时间后仍会再试", async () => {
  await withKit({ modelsBehavior: { code: 1, stdout: "" } }, async (kit) => {
    await kit.models()
    await settle(kit)
    for (let i = 0; i < 20; i++) await kit.models()
    await settle(kit)
    assert.ok(kit.modelsSpawns.length <= 2, `20 次立即重试起了 ${kit.modelsSpawns.length} 个 agy models`)
    const before = kit.modelsSpawns.length
    kit.clock.advance(CATALOG_TTL_MS)
    kit.modelsBehavior = DYNAMIC_OK
    const models = await kit.models()
    assert.equal(kit.modelsSpawns.length, before + 1, "间隔足够后没有再次尝试")
    assert.ok(models["gemini-9-test"])
  })
})

test("agyPath 变化后不复用旧可执行文件的动态目录", async () => {
  await withKit({ modelsBehavior: { stdout: modelsOutput([...BASE_MODEL_ROWS, ["gemini-only-on-a", "Gemini Only On A"]]) } }, async (kit) => {
    assert.ok((await kit.models())["gemini-only-on-a"])
    await settle(kit)
    kit.env.AGY_PATH = kit.makeFakeAgy("agy-b")
    kit.modelsBehavior = { hang: true }
    const { value, ms } = await timed(() => kit.models())
    assert.ok(ms < FAST_BUDGET_MS)
    assert.equal(value["gemini-only-on-a"], undefined, "换了 agy 仍在用旧 agy 的动态型号")
    assertFallbackPresent(value)
    assert.equal(kit.modelsSpawns.at(-1).file, kit.env.AGY_PATH)
  })
})

test("Gemini 4 Carbon（Ultra）：会话开放就列出，limit 是 Antigravity 型号表给的 1M/262144", async () => {
  const rows = [...BASE_MODEL_ROWS, ["gemini-4-carbon-high", "Gemini 4 Carbon (High)"], ["gemini-4-carbon-low", "Gemini 4 Carbon (Low)"]]
  await withKit({ modelsBehavior: { stdout: modelsOutput(rows) }, offeredModels: [
    ["gemini-4-carbon-high", "Gemini 4 Carbon (High)"], ["gemini-4-carbon-low", "Gemini 4 Carbon (Low)"],
    ["gemini-4-argon-high", "Gemini 4 Argon (High)"], ["gemini-4-argon-low", "Gemini 4 Argon (Low)"],
  ] }, async (kit) => {
    await kit.models()
    await settle(kit)
    const after = await kit.models()
    assert.ok(after["gemini-4-carbon"], "Carbon 应列出")
    assert.deepEqual(JSON.parse(JSON.stringify(after["gemini-4-carbon"].limit)), { context: 1048576, output: 262144 })
  })
})

// @jiangnan_ (X, agy 1.5.9): Orchestrator through the bridge is its planner
// alone, since the Hydrogen handoff needs agy's own tools (tools: []).
const ORCH_ROWS = [
  ["gemini-4-carbon-high", "Gemini 4 Carbon (High)"], ["gemini-4-carbon-medium", "Gemini 4 Carbon (Medium)"], ["gemini-4-carbon-low", "Gemini 4 Carbon (Low)"],
  ["gemini-4-argon-high", "Gemini 4 Argon (High)"], ["gemini-4-argon-low", "Gemini 4 Argon (Low)"],
  ["gemini-4-hydrogen-high", "Gemini 4 Hydrogen (High)"], ["gemini-4-hydrogen-xhigh", "Gemini 4 Hydrogen (XHigh)"],
  ["gemini-4-hydrogen-medium", "Gemini 4 Hydrogen (Medium)"], ["gemini-4-hydrogen-low", "Gemini 4 Hydrogen (Low)"],
  ["gemini-pro-orchestrator", "Orchestrator (Carbon)"], ["gemini-pro-orchestrator-g1-pro", "Orchestrator (Argon)"],
  ["claude-sonnet-4-6", "Claude Sonnet 4.6 (Thinking)"], ["claude-opus-4-6-thinking", "Claude Opus 4.6 (Thinking)"],
]

test("Orchestrator 不列出，点名它的请求得 400 并指向它实际会跑的型号；Hydrogen 等有 limit", async () => {
  await withKit({ modelsBehavior: { stdout: modelsOutput(ORCH_ROWS) }, offeredModels: ORCH_ROWS }, async (kit) => {
    await kit.models()
    await settle(kit)
    const models = await kit.models()
    for (const id of ["gemini-pro-orchestrator", "gemini-pro-orchestrator-g1-pro"]) assert.equal(models[id], undefined, `列出了 ${id}`)
    for (const model of Object.values(models)) assert.doesNotMatch(String(model.name), /Orchestrator/i)
    const plain = (value) => JSON.parse(JSON.stringify(value))
    assert.deepEqual(plain(models["gemini-4-hydrogen"].limit), { context: 1048576, output: 65536 })
    assert.deepEqual(Object.keys(models["gemini-4-hydrogen"].variants ?? {}).sort(), ["high", "low", "medium", "xhigh"])
    assert.deepEqual(plain(models["gemini-4-carbon"].limit), { context: 1048576, output: 262144 })
    assert.deepEqual(plain(models["claude-sonnet-4-6"].limit), { context: 250000, output: 64000 })
    assert.deepEqual(plain(models["claude-opus-4-6-thinking"].limit), { context: 250000, output: 64000 })
    const spawned = kit.children.size
    for (const [requested, planner] of [["agy-cli/gemini-pro-orchestrator", "gemini-4-carbon"], ["gemini-pro-orchestrator-g1-pro", "gemini-4-argon"]]) {
      const response = await kit.request(baseBody({ model: requested, tools: [], messages: [{ role: "user", content: "hi" }] }))
      assert.equal(response.status, 400)
      const body = await response.json()
      assert.match(body.error.message, new RegExp(`Choose ${planner}`))
    }
    assert.equal(kit.children.size, spawned, "被拒的 Orchestrator 请求起了 agy")
  })
})

test("各家族 limit 正确，未知动态型号不猜成 1M", async () => {
  const expected = {
    "gemini-4-argon": { context: 1048576, output: 65536 },
    "gemini-3.8-flash": { context: 1048576, output: 65536 },
  }
  for (const [label, options] of [["静态目录", { agyPath: null }], ["动态目录", { modelsBehavior: DYNAMIC_OK }]]) {
    await withKit(options, async (kit) => {
      const models = await kit.models()
      for (const [id, limit] of Object.entries(expected)) {
        assert.deepEqual(JSON.parse(JSON.stringify(models[id]?.limit ?? null)), limit, `${label} ${id} 的 limit 不对`)
      }
      if (models["mystery-model"]) {
        const context = models["mystery-model"].limit?.context
        assert.ok(!(context >= 1_000_000), `未知型号被猜成 ${context}`)
      }
      if (models["gemini-9-test"]) {
        const context = models["gemini-9-test"].limit?.context
        assert.ok(!(context >= 1_000_000), `未证实家族被猜成 ${context}`)
      }
    })
  }
})

test("gpt-oss-120b 裸名映射到 medium，请求型号尾部 [1m] 被剥除", async () => {
  const cases = [
    ["agy-cli/gpt-oss-120b", "gpt-oss-120b-medium", "gpt-oss-120b"],
    ["agy-cli/gpt-oss-120b[1m]", "gpt-oss-120b-medium", "gpt-oss-120b"],
    ["agy-cli/gpt-oss-120b-medium", "gpt-oss-120b-medium", "gpt-oss-120b-medium"],
    ["agy-cli/gemini-4-argon[1m]", "gemini-4-argon-medium", "gemini-4-argon"],
    ["agy-cli/claude-sonnet-5-5[1M]", "claude-sonnet-5-5-high", "claude-sonnet-5-5"],
  ]
  for (const [requested, agyModel, echoed] of cases) {
    await withKit({ agyPath: undefined, offeredModels: OFFERED_ALL }, async (kit) => {
      kit.defaultPrompt = async (agent) => {
        await agent.text("ok")
        return { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 1 } }
      }
      const parsed = await readSse(await kit.request(baseBody({ model: requested, tools: [], messages: [{ role: "user", content: `hi ${requested}` }] })))
      assert.equal(parsed.error, null, JSON.stringify(parsed.error))
      assert.deepEqual([...kit.setModels], [agyModel], `${requested} 实际选到 ${kit.setModels}`)
      assert.equal(parsed.model, echoed)
      assert.ok(!kit.setModels.some((item) => /\[1m\]/i.test(item)))
    })
  }
})

test("后台刷新抛异常不产生 unhandledRejection，模块定时器随结果一起清掉", async () => {
  const rejections = []
  const onRejection = (reason) => rejections.push(reason)
  process.on("unhandledRejection", onRejection)
  try {
    for (const behavior of [{ brokenChild: true }, { throwSync: true }, { error: true }, { code: 2 }]) {
      await withKit({ modelsBehavior: behavior }, async (kit) => {
        const models = await kit.models()
        assertFallbackPresent(models)
        await settle(kit)
        await sleep(20)
        assert.equal(kit.timers.refed().length, 0, `${JSON.stringify(behavior)} 残留定时器`)
      })
    }
    await sleep(50)
    assert.deepEqual(rejections.map(String), [])
  } finally {
    process.off("unhandledRejection", onRejection)
  }
})

test("慢刷新与失败刷新都不会挂住 Node 退出（独立子进程实测）", () => {
  // 探针不调用 dispose：只靠事件循环自然排空退出；临时目录在 exit 钩子里同步清掉。
  const probe = `
    import fs from "node:fs"
    const tk = await import(${JSON.stringify(new URL("./testkit.mjs", import.meta.url).href)})
    process.on("unhandledRejection", (reason) => { console.error("UNHANDLED", reason); process.exitCode = 3 })
    const slow = await tk.createBridgeKit({ modelsBehavior: { stdout: tk.modelsOutput(tk.BASE_MODEL_ROWS), delayMs: 900 } })
    const failing = await tk.createBridgeKit({ modelsBehavior: { error: true } })
    process.on("exit", () => { for (const kit of [slow, failing]) fs.rmSync(kit.tmp, { recursive: true, force: true }) })
    const started = performance.now()
    const a = await slow.models()
    const b = await failing.models()
    const elapsed = performance.now() - started
    console.log(JSON.stringify({ elapsed, a: Object.keys(a).length, b: Object.keys(b).length }))
  `
  const started = Date.now()
  const result = spawnSync(process.execPath, ["--experimental-vm-modules", "--no-warnings", "--input-type=module", "-e", probe], {
    encoding: "utf8",
    timeout: 20_000,
  })
  const wall = Date.now() - started
  assert.equal(result.error, undefined, String(result.error))
  assert.equal(result.status, 0, `探针退出码 ${result.status}\nstdout:${result.stdout}\nstderr:${result.stderr}`)
  const report = JSON.parse(result.stdout.trim().split("\n").at(-1))
  assert.ok(report.elapsed < 2 * FAST_BUDGET_MS, `两次 models() 共耗时 ${Math.round(report.elapsed)}ms`)
  assert.ok(report.a > 0 && report.b > 0)
  assert.ok(wall < 8_000, `子进程 ${wall}ms 才退出，疑似被定时器挂住`)
})

// Archivemylife on X: picks saved in magpie were gone on the next open. A
// cold host served the static list (or Gemini alone, before agy acp said
// what it offers) as if it were the account's, and magpie set aside every
// pick it didn't name. Such a list says it fell back, so magpie keeps the
// one it had; the account's own list doesn't.
const FELL_BACK = Symbol.for("magpie.fellBack")

test("静态目录与探测前只有 Gemini 的目录都标为 fell back，账号自己的目录不标", async () => {
  await withKit({ agyPath: null }, async (kit) => {
    assert.equal((await kit.models())[FELL_BACK], true, "没有 agy 的静态目录没标 fell back")
  })
  await withKit({ platform: "darwin", storedSignIn: "missing", modelsBehavior: DYNAMIC_OK }, async (kit) => {
    assert.equal((await kit.models())[FELL_BACK], true, "没登录的静态目录没标 fell back")
    await warmed(kit)
  })
  await withKit(SLOW_AGY, async (kit) => {
    const first = await kit.models()
    assertFallbackPresent(first)
    assert.equal(first[FELL_BACK], true, "冷启动的静态目录没标 fell back")
    await warmed(kit)
    const listed = await kit.models()
    assertClaudeListed(listed, "热身后的 models()")
    assert.equal(listed[FELL_BACK], undefined, "账号自己的目录标成了 fell back")
  })
})

test("agy models 答了、探测还没答时只有 Gemini 的目录标 fell back", async () => {
  await withKit({ modelsBehavior: DYNAMIC_OK, sessionNewDelayMs: SLOW_MS, offeredModels: OFFERED_CLAUDE }, async (kit) => {
    const first = await kit.models()
    assert.ok(!Object.keys(first).some(id => id.startsWith("claude-")), Object.keys(first).join(","))
    assert.equal(first[FELL_BACK], true, "探测前只有 Gemini 的目录没标 fell back")
    await warmed(kit)
    const listed = await kit.models()
    assertClaudeListed(listed, "探测后的 models()")
    assert.equal(listed[FELL_BACK], undefined)
  })
})

test("已登录时登录结果用 agy 存的 Google 账号命名，而不是一个 API key", async () => {
  const value = "go-keyring-base64:" + Buffer.from(JSON.stringify({ token: { access_token: "a", refresh_token: "r", expiry: "2020-01-01T00:00:00Z" }, id_token_email: "second@example.com" })).toString("base64")
  await withKit({ platform: "darwin", storedSignIn: value + "\n", modelsBehavior: DYNAMIC_OK }, async (kit) => {
    const started = await kit.plugin.auth.methods[0].authorize()
    assert.equal(started.method, "auto")
    const done = await started.callback()
    assert.equal(done.type, "success")
    assert.equal(done.key, "agy")
    assert.deepEqual(done.metadata, { email: "second@example.com" })
    await warmed(kit)
  })
})

// agy 1.5.9 when Google answers 403 #3501 at its eligibility check (run
// against a fake Code Assist, 11-16): every command, `agy models` included,
// ends with this and exit 1. Three people on X got a fallback list, "model …
// is unavailable to this agy account" and "not eligible" from the plugin.
const REFUSED_3501 = "Error: Eligibility check failed: PERMISSION_DENIED (code 403): You do not have a valid license of this product. Please contact your administrator to request a license. If you are not an enterprise user and believe you are receiving this message as an error, please try using the latest version and logging in again. (#3501). Please log out (/logout) and log back in (/login).\n"
const REFUSED_LISTING = { code: 1, stderr: "I1116 10:34:03.760516     315 http_helpers.go:876] Failed to make code assist backend request\n" + REFUSED_3501 }

test("#3501 Google 拒了账号：models() 说出原因，不给静态目录冒充账号的型号", async () => {
  await withKit({ modelsBehavior: REFUSED_LISTING }, async (kit) => {
    await kit.models().catch(() => {})
    await warmed(kit)
    const error = await kit.models().then(() => null, e => e)
    assert.ok(error, "Google 拒了账号，models() 仍给了一份列表")
    assert.match(error.message, /#3501/)
    assert.match(error.message, /valid license/)
    assert.match(error.message, /\/logout.*\/login/)
    assert.match(error.message, /AGY_ADC_AUTH/)
    // agy 又能列出了（重新登录、换了地区）：恢复正常目录
    kit.modelsBehavior = DYNAMIC_OK
    kit.clock.advance(CATALOG_TTL_MS)
    await kit.models().catch(() => {})
    await warmed(kit)
    assert.ok((await kit.models())["gemini-9-test"], "agy 能列出后仍报拒绝")
  })
})

test("#3501 别的失败（网络、超时、未知输出）仍给静态目录，不说成拒绝", async () => {
  await withKit({ modelsBehavior: { code: 1, stderr: "Error: Eligibility check failed: EOF\n" } }, async (kit) => {
    await kit.models()
    await warmed(kit)
    assert.ok((await kit.models())["gemini-4-argon"])
  })
})

test("#3501 请求：会话一个型号都不开放时答 403 和 Google 的原因，不说型号不可用", async () => {
  for (const stream of [true, false]) {
    await withKit({ modelsBehavior: REFUSED_LISTING, setModelError: { code: -32603, message: "Unknown model ID: gemini-4-argon-high" } }, async (kit) => {
      const response = await kit.request(baseBody({ stream, model: "agy-cli/gemini-4-argon", tools: [], messages: [{ role: "user", content: "hi" }] }))
      assert.equal(response.status, 403, `stream=${stream}`)
      const body = await response.json()
      assert.equal(body.error.type, "permission_error")
      assert.match(body.error.message, /#3501/)
      assert.doesNotMatch(body.error.message, /unavailable to this agy account/)
      await settle(kit)
    })
  }
  // 账号没被拒，型号真的不可用：仍是 400
  await withKit({ modelsBehavior: DYNAMIC_OK, setModelError: { code: -32603, message: "Unknown model ID: gemini-4-argon-high" } }, async (kit) => {
    const response = await kit.request(baseBody({ model: "agy-cli/gemini-4-argon", tools: [], messages: [{ role: "user", content: "hi" }] }))
    assert.equal(response.status, 400)
    assert.match((await response.json()).error.message, /unavailable to this agy account/)
    await settle(kit)
  })
})
