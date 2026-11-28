# agy-cli

把本机的 Antigravity CLI（`agy`）接成 Magpie 里的一个模型 provider。装好以后，
OpenCode、Claude Code 等客户端经由 Magpie 调用 agy 向本插件开放的模型，请求实际由
`agy` 进程完成。

**[English → README.en.md](README.en.md)** ｜ 来源、版权与迁移说明见 [NOTICE.md](NOTICE.md)

本轮与 `magpie-community/plugins` 的选择性同步、未移植项及验收状态见
[UPSTREAM-SYNC.md](UPSTREAM-SYNC.md)（调研 2026-11-20，维护 2026-11-21）。这不是整包升级；
现有 cloak、同义词与提示词改写/投递、429 判定及 agent/MCP 防御均保留。

## 这是什么

插件以 Magpie provider 的形式运行。客户端发来 Anthropic Messages 格式的请求，插件把它
翻译成 ACP（Agent Client Protocol）消息，交给本机的 `agy acp` 进程处理，再把输出翻译回
流式响应。

- 底层是真正的 agy CLI，走它自带的 ACP 通道。ACP 握手里的 `clientInfo` 是本插件自己的
  包名和版本（`opencode-agy-cli-auth`），不冒充 Zed 或其它编辑器。插件直接请求 Google
  接口仅用于额度查询：地区拒绝回退，或可续期令牌临近过期时避免启动可能弹登录的 CLI（见「额度」）。
- 客户端自己的工具（读写文件、执行命令等）通过 MCP 暴露给模型。插件将工具调用返回给
  客户端执行；客户端在后续请求中发送结果，插件在新 ACP 会话中以文本重放历史和结果。
- 账号风险不由插件决定。Google 的使用政策变化时，插件无法替你保证账号不受限制。

## 与 Antigravity ACP 的区别

社区里的 Antigravity ACP（`antigravity-acp`）走的是同一个渠道：Antigravity 的模型经由 ACP。
两者的区别：

- **运行的程序**：Antigravity ACP 自己下载 Google 的 ACP 服务端（`agy_acp_server.par`，
  约 400 MB），依赖 Antigravity IDE 的登录。本插件运行 `agy` CLI（`agy acp`）：用你自己装好的；
  机器上没有时，在 Magpie 里登录会按 Google 官方安装脚本的方式装一份（见「环境要求」）。
- **会话**：两者都为每个请求新建 ACP 会话并携带历史。本插件在字节预算内以文本重放历史，
  响应结束后终止该请求的 agy 进程。
- **工具调用**：本插件将工具调用作为响应返回客户端；客户端执行后，在后续请求中提交结果，
  插件在新会话中重放（见下文「工具桥接」）。
- **额度**：本插件读 agy 自己的 `/usage` 报告；Antigravity ACP 读每次回复带的配额。

## 纯生成请求（不传 `--agent`）

请求没有客户端工具（未提供 `tools`、`tools: []` 或 `tool_choice: none`）时，默认使用
agy 自带的 agent：不传 `--agent`、不挂 MCP 工具桥。每个请求仍独立启动进程、新建 ACP 会话，
响应结束后清理；历史由请求自身携带，不跨请求复用会话。

临时工作目录中的 `AGENTS.md` 提醒模型直接返回文本、HTML 或 JSON，不访问文件、运行命令或
调用工具；它只是行为提示。真正的执行拦截由 `.agents/hooks.json` 中匹配 `*` 的 `PreToolUse`
钩子完成，统一返回 `decision: "deny"`，包括不经过 ACP 权限确认的只读工具。
**内置工具仍可能对模型可见，模型也可能尝试调用；这里禁止的是执行，不是隐藏工具声明。**
这依赖 agy 正确加载并执行钩子，不是操作系统沙箱。

此路径要求 agy **1.5.19 或更新版本**（已实测 ACP 钩子生效的版本，并非声称钩子首次引入的版本）。
旧版或未报告可识别版本时，在 `session/new` 之前明确报错，不降级成没有拦截的默认 agent。
现有系统提示词改写、同义转换和历史投递方式不变，调用方无需修改请求或增加参数。
显式设置 `AGY_BRIDGE_MINIMAL_AGENT=1` 时，仍使用下文的专用 agent 路径，即使没有客户端工具。

## 工具桥接

请求提供可用客户端工具时，保留临时 `magpie-bridge` agent（`tools: []`、`inheritMcp: false`、
`inheritCustomizations: false`），通过 `--agent magpie-bridge` 启动。

agy 连接 `--ide-mcp-port` 时会运行 `nc 127.0.0.1 <端口>`。插件在 agy 的 PATH 最前面放一个
私有的 `nc`，它把这条连接接到插件自己的 MCP 服务上；控制端口只监听本机回环地址，每个进程
有自己的令牌。

- 这依赖 agy 拨号的方式，不是 agy 公开承诺的接口，已在 1.4.12 和 1.5.0 上验证。agy 低于
  1.4.12 时，插件会直接报错并提示升级。
- 这个 `nc` 只对插件启动的 agy 进程生效，但对这些进程来说，它替换了 agy 运行的所有 `nc`。
- 客户端的每个工具都带 `_meta: {"antigravity/alwaysLoad": true}` 列出。不带的话，agy 会把较大的工具改为按需加载，不放进模型的函数列表，模型就用不到它们（#989）。
- agy 可能对桥接工具调用执行自己的安全检查（`sir_flash_lite`），这会增加延迟。插件不会把工具改成 agy 内置工具的名字来绕过检查（#1193）。同一批到达的工具调用可以在同一响应中返回；结果由客户端在后续请求中提供。

## 功能

- **agy 开放的模型**：模型列表以 ACP 会话里 agy 给出的模型选项为准。`agy models` 列出的
  模型如果没有在会话里向本客户端开放（agy 可能只向它认可的客户端开放 Claude、GPT-OSS），
  就不会出现在列表里。列模型时插件会先用 `agy acp` 开一个会话（不发 prompt）问 agy 开放了哪些，
  问到之前只列 Gemini。上次 agy 列出并开放的模型存在会话状态文件旁边的 `models.json`，
  重启后先列它，同时再问一次 agy。后续请求可以切换模型和思考等级，并在字节预算内重放历史。
- **流式输出与思考摘要**：思考摘要以 `thinking` 块返回，设置 `AGY_BRIDGE_THINKING=0` 可关闭。
- **图片输入**：支持内联 base64 的 PNG、JPEG、GIF、WebP。需要 agy 1.5.0 或更新版本，
  因为图片能力要由 ACP 服务端声明。工具返回的图片（如 `read` 读到的截图）也作为提示里的
  图片交给 agy：走 MCP 的话，agy 会把它存成文件，模型看不到。
- **工具调用**：支持批量和连续调用。工具由客户端执行，结果通过后续请求携带的历史重放；
  插件不会在原 agy 进程中等待工具结果。
- **隔离运行**：无工具的纯生成请求使用默认 agent，由临时 `PreToolUse` 钩子拒绝所有工具
  执行（见上文）。工具桥接路径使用临时专用 agent，不继承全局 MCP 与自定义项；agy 为它自己的
  工具发起的权限请求一律拒绝，客户端声明的 `ide-tools` 工具请求放行一次，实际操作由客户端
  在自己的权限控制下执行。两条路径都保留现有自定义项隔离参数。
- **助手预填**：以 assistant 结尾的预填请求（SillyTavern 预设、继续写、bot 框架）不再
  400 拒绝：预填留在本轮并渲染为续写载体，见下文「助手预填」。
- **额度查看**：在 Magpie 里查看 agy 订阅的用量窗口，仅作展示，额度耗尽时不会自动拦截请求。

## 助手预填（assistant prefill）

客户端的请求以一条**纯文本 assistant 消息**结尾时（SillyTavern 预设的预填、
「继续写 / Impersonate」、bot 框架的拼装），旧版会直接 400 拒绝。现在这段
预填被当作本轮的一部分：

- 预填留在本轮尾部；后续请求仍在新会话中以文本重放历史；
- 预填文本渲染为一条续写载体（提示行 + 原文），发给 agy 让模型从停下的地方
  接着写；
- `AGY_BRIDGE_PREFILL=0` 恢复原来的 400 拒绝；`AGY_BRIDGE_PREFILL_CARRIER_NOTE`
  自定义载体提示行。

已知限制：与 live tool_result 共存的预填、以及未应答 tool_use 后紧跟的预填仍被 400 拒绝；前面没有 user 消息的
连续 assistant 尾整段视为预填；向客户端开放
哪些模型仍由 agy 决定。

## 环境要求

- Antigravity CLI（`agy`），带 `acp` 子命令。机器上没有 agy 时（比如 Magpie 的 Docker 容器里），
  Magpie 0.1.4246 起在 Magpie 里点 Sign in 会先装好它：从 Google 官方安装脚本用的同一个地址下载、
  校验 sha512，放在数据目录里（`$XDG_DATA_HOME/magpie-agy-cli/agy`，没设时是
  `~/.local/share/magpie-agy-cli/agy`；Windows 是 `%LOCALAPPDATA%\magpie-agy-cli\agy.exe`）。
  容器的数据目录在 /config 卷里，重启后还在。你自己装的 agy 优先。在 Magpie 里登录需要 1.5.0 起的 agy（`agy acp --login`）；更早的版本请先在终端运行一次 `agy` 登录。
  专用 agent 的文本与工具调用已在 1.4.12 和 1.5.0 上验证；默认 agent 的纯生成路径需要
  1.5.19 或更新版本。图片输入还要求 CLI 声明图片能力（1.5.0 起）。
- 支持 OpenCode 风格 provider 插件的 Magpie。额度查询已在 Magpie 0.1.1599 上验证。
- agy 版本低于 1.4.12 时，会话会被拒绝（见「工具桥接」）；低于 1.1.11 时，额度查询也会被
  拒绝，以免旧版本把 `/usage` 当成模型提示词。
- **自动更新**：插件启动的 agy 进程默认带 `AGY_CLI_DISABLE_AUTO_UPDATE=true`，免得并发请求的
  多个进程同时更新同一个可执行文件。你自己在终端里运行的 agy 不受影响，照常更新。你自己设置了
  `AGY_CLI_DISABLE_AUTO_UPDATE`（包括设为 `false`）时，插件原样使用你的值。只通过本插件使用
  agy 的话，请定期在终端里运行一次 `agy` 让它更新：版本过旧本身也更显眼。插件自己装的那份由插件
  保持最新：启动一分钟后查一次，之后每 6 小时查一次，有新版就下载、校验、试运行后替换。
  可在 Magpie 的 Providers 页打开 `agy-cli` 的设置，关闭「自动更新 agy CLI」（默认开启）；
  修改后从下一次定时检查生效，无需重启，不取消已经开始的更新，也不影响首次缺失时安装。
  此开关只控制插件自行安装的副本，不接管系统 agy，也不控制你显式允许的 agy 自更新。
  你设置了 `AGY_CLI_DISABLE_AUTO_UPDATE` 时，插件后台更新仍禁用，开关开启也不会覆盖它。

## 安装

从 Magpie 社区插件市场安装（推荐）：在 Magpie 的 Plugins 页找到「Antigravity (local agy CLI)」点安装，或在终端运行：

```sh
magpie plugin add @magpie-community/opencode-agy-cli-auth
```

装好后 provider id 是 `agy-cli`，模型写成 `agy-cli/<模型>`。默认并发 16，可在 Magpie 的 Providers 页 Concurrency 里改（0 表示不限）。

安装完成后在 Magpie 里登录即可，不需要先开终端。

## 使用

1. 在 Magpie 的 Providers 页找到 `agy-cli` 并点击 Sign in。agy 已经登录时直接完成；
   没登录时插件运行 agy 自己的 Google 登录（`agy acp --login`），Magpie 打开登录页，
   登录后把页面显示的授权码（或整个页面地址）粘贴回 Magpie。Magpie 在服务器或 Docker
   里也一样。登录的有效期是 15 分钟。Google 凭据始终由 agy 自己保管（系统钥匙串），
   插件不保存；agy 列出账号的模型（`agy models`）后才算登录成功。账号在 Magpie 里以 agy
   存的 Google 邮箱命名（只从钥匙串里读这一项）。
   要再加一个 Google 账号，点 agy-cli 的 Add another account（或 Sign in），选「添加另一个
   Google 账号」。新账号有自己的 agy 主目录（`~/.local/state/magpie-agy-bridge/accounts/`
   下），它的登录保存在那个目录里的文件中，不动系统钥匙串里原来那个账号。每个账号单独一行，
   用量分开显示，可以像其他 provider 的账号一样切换和轮换。
   用过已退役的 Antigravity 插件（`antigravity`）的话，Magpie 的 Providers 页顶上会提示把那里的
   账号移过来，点 Move 即可；也可以在 agy-cli 的 Import accounts from a file… 里选那份登录记录
   或 agy 的令牌文件。它们本就是 Antigravity 自己的 Google 登录，每个账号放进自己的 agy 主目录，
   由 agy 检查通过后才加入，凭据不会发到别处。
2. 模型名写成 `agy-cli/<模型>`。agy 对同一模型不同思考等级给出的多个模型 ID，
   在这里会合并成一个模型的多个变体，请求时再映射回对应的 agy ID。
3. 在客户端里选用这个模型即可。

## 并发

- 插件同时运行的 agy 进程上限由 `AGY_BRIDGE_MAX_PROCS` 决定，默认 16。
  每个请求使用独立进程与 ACP 会话，响应结束后终止，不跨请求复用进程或续接 session。
- Magpie 的 Providers 页有单独的 Concurrency 设置，可填 0–1000，0 表示不限制。
  你在页面里改的值会覆盖 `package.json` 里 `magpie.maxConcurrency` 的默认声明（16）。
- 并发进程槽位已满时，插件返回 HTTP 503。建议两处数值保持一致：
  Providers 页的并发数超过插件进程上限，多出来的请求就会得到 503。

## 平台

- **macOS、Linux**：支持。
- **原生 Windows**：支持 `.exe`、`.cmd`、`.bat` 的查找与启动，后台更新检查不弹控制台窗口，
  并支持 `magpie quota`。目前只有命令构造的单元测试，尚未在 Windows 实机完成端到端验证。

## 额度

```sh
magpie quota agy-cli --json
magpie quota refresh agy-cli --json
```

额度数据来自 agy 自己的 `/usage` 报告，显示的是当前 agy 登录账号的订阅窗口，按模型组
分别列出。插件不写 Google 令牌，也只把它发往 Google，查询的始终是 agy 当前登录的账号。没有可测量数据的窗口会显示
"Limits not available"，而不是 0% 或 100%。

在 Antigravity 未开放的地区，agy 会在资格检查时拒绝 `/usage`（"not currently available in
your location"），尽管它自己查的额度已经拿到了。这时插件按 agy 的方式自己查：用 agy 存的登录，
以 agy 的 User-Agent 依次请求 Google Code Assist 的 `loadCodeAssist` 和
`retrieveUserQuotaSummary`。快到期的访问令牌只在内存里续期，不写回。这次查询也失败时，账号显示
agy 的拒绝原因，不显示数字。

可续期令牌临近过期时，额度查询也会直接走上述接口，避免启动可能打开登录页的 agy print。
`invalid_grant` 作为认证失败处理；续期不写凭据，不改变生成请求的认证路径。
失败退避绑定凭据和 agy 路径；未找到 CLI 时不长期退避，安装后下次查询即可重试。
这些用量增量改动的集成后验证状态见 [UPSTREAM-SYNC.md](UPSTREAM-SYNC.md)。

未登录的 agy 一运行就会在浏览器里打开 Google 登录页，所以插件在为额度或模型列表运行 agy 之前，
先看系统钥匙串（macOS）或凭据管理器（Windows）里 agy 存的登录，只读有没有、何时到期。没有登录、
登录已过期且无法续期、或 agy 已在这份登录上失败过时，不运行 agy，账号显示登录已过期，直到重新登录。
其他失败的额度查询等 10 分钟再试，每次翻倍，最长 6 小时。

## 环境变量

| 变量 | 默认值 | 作用 |
|---|---|---|
| `AGY_PATH` | 按 PATH 查找 | 指定 agy 可执行文件 |
| `AGY_BRIDGE_MAX_PROCS` | 16 | 同时运行的请求独立 agy 进程上限 |
| `AGY_BRIDGE_THINKING` | 开启 | 设为 `0` 关闭思考摘要 |
| `AGY_BRIDGE_EFFORT` | 未设置 | 强制思考等级：`minimal` / `low` / `medium` / `high` / `xhigh` / `max` |
| `AGY_BRIDGE_MINIMAL_AGENT` | 关闭 | 设为 `1` 去掉 agy 自带的提示组件，见下文「精简 agent」 |
| `AGY_BRIDGE_SYSTEM_APPEND` | 关闭 | 设为 `1` 把客户端的系统提示词附加到 agy 自己的系统提示词后面，而不是放进第一条提示词，见下文 |
| `AGY_BRIDGE_IDLE_MS` | 600000 | 进程空闲多久后回收 |
| `AGY_BRIDGE_STATE_FILE` | `$XDG_STATE_HOME/magpie-agy-bridge/sessions.json` | 状态文件路径 |
| `AGY_BRIDGE_START_TIMEOUT_MS` / `_TURN_TIMEOUT_MS` | 60 秒 / 5 分钟 | 进程启动、agy 无输出的超时 |
| `AGY_BRIDGE_REQUEST_TIMEOUT_MS` | 0（关闭） | 可选生成请求总截止时间（毫秒），覆盖目录等待、启动、生成至响应结束；启用后超时按 504 表达 |
| `AGY_BRIDGE_MAX_PENDING_BYTES` | 8388608（8 MiB） | 内部未消费事件的字节上限，不是累计输出长度上限；溢出明确报错 |
| `AGY_BRIDGE_TELEMETRY` | 默认关闭遥测（help 支持时） | CLI 支持时添加 `--disable-telemetry`；设为 `1` 恢复上游诊断遥测 |
| `AGY_BRIDGE_EVENTS` | 开启 | 设为 `0` 关闭桥接事件日志（含请求结束汇总） |
| `AGY_BRIDGE_MAX_PROMPT_BYTES` | 114688（112 KiB） | 重放历史提示词的字节预算 |
| `AGY_BRIDGE_USAGE_TIMEOUT_MS` | 15000 | 额度查询的总时间预算，最高 18000 |
| `AGY_BRIDGE_STORED_SIGNIN` | 未设置 | 设为 `skip` 时插件不读 agy 存的登录 |
| `AGY_BRIDGE_MCP_TRACE` | 未设置 | 把 MCP 通道流量写入指定文件，仅用于排查 |
| `AGY_CLI_DISABLE_AUTO_UPDATE` | 插件启动的 agy 设为 `true` | agy 自己的变量。你设置了就原样传给 agy，见「环境要求」 |
| `AGY_BRIDGE_PREFILL` | 开启 | 设为 `0` 恢复对 assistant 预填尾巴的原生 400 拒绝，见「助手预填」 |
| `AGY_BRIDGE_PREFILL_CARRIER_NOTE` | 英文系统提示行 | 预填片段渲染时的提示行文本（发给模型） |

## 输出、取消与限制

- 默认推理档位为 **medium**；显式选择变体或 `AGY_BRIDGE_EFFORT` 可覆盖。
- 支持 `Request` 自带的 body/signal，也支持 fetch 的 init body/signal；显式 init 值优先。
  取消与超时需要实际代理传递断连信号，真实部署仍需人工联调。
- SSE 按需消费，内部未消费事件受 `AGY_BRIDGE_MAX_PENDING_BYTES` 限制；持续被消费的长文本
  不会因累计超过 8 MiB 而截断。该参数不是总内存上限，溢出时终止请求并报错，不伪装正常结束。
- 总截止时间默认关闭，不新增固定时长截断长输出；启用后不随持续输出续期。
  若 SSE 响应头已经发送，超时通过流内错误表达，不能改写已发送的 HTTP 状态。
- 客户端 `max_tokens` **当前不透传，也不保证生效**；模型目录中的 `limit` 是能力声明，
  不是已执行的输出限制。插件不按该声明本地硬截断正文，也不通过通知过滤提高上游输出上限。
- 异常空回复仅检测报错，不自动补问；有效工具调用不是空回复，完全空白的正常 `end_turn` 仍允许返回。

API 协议不变。同步取舍、验证结果与待验收项见 [UPSTREAM-SYNC.md](UPSTREAM-SYNC.md)。

## 精简 agent（`AGY_BRIDGE_MINIMAL_AGENT=1`）

默认情况下，agy 用它自己的系统提示词跑每个请求，客户端的系统提示词作为
`<external_system_instructions>` 放在第一条提示词开头。Antigravity 对附加在 agy 系统提示词
后面的越来越多 agent 的提示词直接回 429（11-15 起包括 Claude Code 的 "You are an interactive
agent that helps users with software engineering tasks."，改成 "You're …" 也一样），只用 agy
自己的提示词时同一个账号能正常回答，所以默认不再用 agy 的 `systemPrompt.append`。设
`AGY_BRIDGE_SYSTEM_APPEND=1` 恢复以前的做法（agy 声明支持时附加到会话）。代价：客户端的系统
提示词和重放的历史共用第一条提示词的字节预算（`AGY_BRIDGE_MAX_PROMPT_BYTES`），agy 压缩上下文时
它也可能被概括掉。

Antigravity 对几行系统提示词（Claude Code 的计费行、Claude Agent SDK、Codex、Hermes Agent、OpenCode
和 pi 的身份句、oh-my-pi 的 RFC 2119 行）不论余量多少都回 429 "Resource has been exhausted"。插件在
agy 发出之前去掉计费那一行，其余几行换成同义的说法（"built on the Claude Agent SDK by Anthropic"、"built on GPT-5"、"RFC 2119 key words: …"、"You're Hermes Agent / OpenCode / a coding agent running in the Codex CLI"、"running within pi"），和 Antigravity 提供商的做法一样（`cloak.mjs`）。Codex 的两句 GPT-5 行（"You are Codex, a coding agent based on GPT-5"、"You are Codex, an agent based on GPT-5"）出现在用户的轮次里（AGENTS.md、`<system-reminder>`）也会被拒，所以用户轮次里也换成 "built on GPT-5"。零宽空格已经没用：11-14 起 Google 的检查会忽略它们。如果仍然
回了这样的 429，会报成针对提示词的 400，而不是额度用完。

DeepSeek Harness 的 `@` 路径说明段（"Tokens prefixed with @ are paths…"）也和 Antigravity 提供商一样
换成同义的说法再发：原文照发时 `gemini-4-argon` 大多很快答完、不思考、只走一步（#1028）。

设为 `1` 后，临时 agent 带上 `excludeDefaultComponents: true`：发往上游的请求里不再有
agy 自己的系统提示词，只剩插件的一行工具说明和客户端的系统提示词（同样以上面两种方式之一
发送）。原作者实测每次模型调用的输入从约 8,400 token 降到约 500 token。代价是上游看到的
不再是 agy 自己的请求形态，所以默认关闭，由你自行决定是否开启。
开启后，即使请求没有工具，也保留 `--agent magpie-bridge` 与原有的 `tools: []` 隔离方式，
不改走默认 agent 的钩子路径。

## 常见排查

- **找不到 agy**：在 Magpie 里点 Sign in 让它装一份（需要 Magpie 0.1.4246 起），或设置 `AGY_PATH`
  指向可执行文件，或确认 `agy` 在 PATH 里。
- **Sign in 失败或 agy 报登录相关错误**：再点一次 Sign in 重新登录，或在终端运行一次 `agy` 登录。
- **"You do not have a valid license of this product" (#3501)**：这是 Google 拒绝了这个账号，
  终端里的 agy 本身也会这样答。插件会在 Providers 页的模型列表和请求的 HTTP 403 里写明这个原因，
  不再拿静态目录冒充账号的型号。可以试：升级 agy 后重新登录（Magpie 里点 Sign in，或终端运行
  `agy` 后 /logout 再 /login）；用个人 Google 账号（@gmail.com）而不是 Workspace 账号；如设置了
  `AGY_ADC_AUTH` 就去掉；关掉把你放到 Antigravity 未开放地区的 VPN 或代理。
- **HTTP 503**：并发进程槽位满。提高 `AGY_BRIDGE_MAX_PROCS` 和 Providers 页的 Concurrency，
  或者减少同时进行的请求。
- **额度显示 "Limits not available" 或报版本错误**：该窗口没有可测量的数据；版本错误则
  把 agy 升级到 1.1.11 以上。
- **图片请求返回 HTTP 400**：当前 agy 没有声明图片能力（需要 1.5.0 以上）。另外只接受
  内联 base64，URL 图片和 PDF 等二进制文档都会被拒绝。
- **回复里出现 "Agent execution terminated due to error."**：这是 agy 的错误标记。插件会
  从 agy 的日志中取出真实原因，并以错误结束本轮，不会当作正常回复输出。agy 1.5.8 的
  "There was a network issue connecting to the server" 和 "Your AI credits balance is
  too low to continue." 也一样（后者按额度不足报错）；`⚠ API error (attempt N)` 这类
  重试中的提示行会被去掉。
- **HTTP 409，提示工具结果与历史对不上**：通常是客户端在对话中途改写了历史或工具 ID。
  工具历史不完整时插件会拒绝请求，不做猜测；请从最后一段完整一致的历史继续。
  Hermes Agent 会把一次批量的 `tool_call({"calls": [...]})` 在自己的历史里拆成每项一次调用，
  插件会把它合回 agy 发出的那一次调用、那一份结果（#1150）。
- **想关掉思考摘要**：设置 `AGY_BRIDGE_THINKING=0`，或者在请求里带上
  `thinking: { "type": "disabled" }`。

## 开发

```sh
bun test packages/agy-cli        # 在仓库根目录
bun test ./packages/agy-cli/cloak.test.mjs # 导入 bun:test，不能使用 node
bun scripts/check.mjs agy-cli
```

测试用假的 agy 进程（`test/` 下的 ACP stdio 服务）跑完整的 ACP 与 MCP 链路，不调用真实
agy，不消耗额度。

2026-11-21 模拟回归：output-reliability 17 项、lifecycle 19 项、catalog 41 项、cloak 8 项通过；
usage 为 37 通过、3 个模拟 Windows 专用用例跳过。完整命令与验收边界见
[UPSTREAM-SYNC.md](UPSTREAM-SYNC.md)。旧 usage-settlement 中仍有 3 个工具续接脚本
依赖已删除的同 session 架构，不能据此宣称整个历史套件通过。真实代理断连和账号链路仍需人工联调。

## License

MIT。版权声明见 [LICENSE](LICENSE)，上游来源与逐项变更见 [NOTICE.md](NOTICE.md)。
