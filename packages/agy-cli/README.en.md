# agy-cli

Turn the local Antigravity CLI (`agy`) into a model provider inside Magpie. Once
it is set up, clients such as OpenCode and Claude Code can reach the models agy
offers this plugin through Magpie, and every request is actually carried out by
an `agy` process.

**[中文 → README.md](README.md)** · Provenance, licensing and migration notes:
[NOTICE.md](NOTICE.md)

See [UPSTREAM-SYNC.md](UPSTREAM-SYNC.md) for the selective sync with
`magpie-community/plugins`, excluded changes and acceptance status (researched
2026-11-29; maintained 2026-11-30). This is not a whole-package upgrade. Existing
cloak, synonym and prompt rewriting/delivery, prompt-related 429 classification,
and MCP permission boundaries are preserved. Generation uses the default agent with a tool gate.

## What it is

The plugin runs as a Magpie provider. A client sends an Anthropic Messages
request; the plugin turns it into Agent Client Protocol (ACP) messages, hands
them to a local `agy acp` process, and converts the output back into a streamed
response.

- The work is done by the real agy CLI over the ACP channel it ships with. The
  ACP handshake's `clientInfo` follows the third-party `pi-agy-provider`, fixed at
  `pi-agy` / `Pi Antigravity Provider` / `1.5.0`. This is self-reported metadata;
  it neither turns the actual host into Pi nor guarantees compliance. Quota is
  read only through agy's own `/usage`; the plugin does not call Google's internal
  quota endpoints or renew OAuth tokens itself (see "Usage quota").
- Tools that belong to the client, such as file reads, writes and shell commands,
  are exposed to the model over MCP. The plugin returns tool calls to the client
  for execution. The client sends results in a later request, and the plugin
  replays the history and results as text in a new ACP session.
- Account standing is outside the plugin's control. If Google changes its usage
  policies, the plugin cannot promise your account will not be restricted.

## How it differs from Antigravity ACP

The community Antigravity ACP plugin (`antigravity-acp`) serves the same
channel: Antigravity's models over ACP. The differences:

- **What runs**: Antigravity ACP downloads Google's ACP server
  (`agy_acp_server.par`, about 400 MB) and rides the Antigravity IDE's sign-in.
  This plugin runs the `agy` CLI (`agy acp`): your own when you have one, and
  when the machine has none, signing in from Magpie installs one the way
  Google's own installer does (see "Requirements").
- **Sessions**: both open a new ACP session per request and carry history as
  context. This plugin replays history as text within a byte budget and
  terminates the request's agy process when the response ends.
- **Tool calls**: this plugin returns calls to the client in the response. The
  client executes them and submits results in a later request, which the plugin
  replays in a new session (see "Tool bridge" below).
- **Usage**: this plugin reads agy's own `/usage` report; Antigravity ACP reads
  the quota each reply carries.

## Default agent and text-only generation (without `--agent`)

Requests without client tools (omitted `tools`, `tools: []`, or `tool_choice: none`)
use agy's default agent, without `--agent` or the MCP bridge. Each request still
starts its own process and ACP session, cleans up when the response ends, and
carries its own history instead of reusing a session across requests.

A temporary `AGENTS.md` asks the model to return text, HTML or JSON directly,
without files, commands or tools. This is guidance only. Execution is blocked by
a wildcard `PreToolUse` hook in `.agents/hooks.json` that returns
`decision: "deny"`, including for read-only tools that skip ACP permission prompts.
**Built-in tools may remain visible and the model may try to call them; this
blocks execution rather than hiding function declarations.** It relies on agy
loading and honoring its hooks, not on an OS sandbox.

**All generation, including requests with client tools, requires agy 1.5.19 or later.**
This is the version on which the referenced upstream verified hook behavior; this
sync uses simulations only, not real-CLI acceptance. Old, unknown or missing versions
are rejected before `session/new`, with process cleanup. Existing prompt rewriting,
synonyms and history delivery stay unchanged; callers need no new request fields.
`AGY_BRIDGE_MINIMAL_AGENT=1` is deprecated: it warns once per process, without changing
agents or removing default system components.

Each generation workspace receives `AGENTS.md`, hooks and bundled-skill exclusions.
The caller's directory is no longer added through `--add-dir`; the existing note
still tells the model where client tools operate. Existing customization flags stay.
Generation follows upstream's compatible directory selection: it normally tries the
bridge's independent folder. Default-home file sign-in without a named folder, or
explicit `AGY_BRIDGE_GEMINI_DIR=default`, keeps the original `.gemini`. If the desktop
gateway is on in that path and the CLI supports the directory flag, a gateway-free
linked mirror preserves file credentials and renewal, removing only `gateway/models`
from the config copy. Without `--gemini-dir` support or when preparation fails, no
directory flag is passed and the CLI uses its default folder; this alone no longer
returns 503. Plugin-managed account homes keep their own file sign-in. Explicitly
named folders do not automatically import the original account's credentials.
These fallbacks retain workspace rules, skill exclusions and the tool gate, but may
load global customizations from the original folder; complete isolation is not claimed.
Directory selection and hooks are not an OS sandbox. Real-CLI rule loading and hook
behavior still need manual verification.

## Tool bridge

Requests with usable client tools also use the default agent: no `--agent` and
no `magpie-bridge/agent.md`. The private MCP bridge remains; `PreToolUse` allows
only the fixed source prefix `mcp_ide-tools_*` and denies native tools and other
MCP servers. The prefix is not per-tool authorization: ACP still checks the source
and declared tool, and MCP checks the private token, active request, declaration
and arguments. Calls still return to the client for execution; results are replayed
in a new request, without waiting in or resuming the original session.

agy reaches `--ide-mcp-port` by running `nc 127.0.0.1 <port>`. The plugin puts
a private `nc` first on agy's PATH, which connects that line to the plugin's own
MCP server. The control port listens on loopback only, with a token per process.

- This rests on how agy dials, not on an interface agy promises. Historical checks
  used 1.4.12 and 1.5.0; current generation still requires **1.5.19**, so those
  historical versions cannot bypass the new hook requirement.
- The private `nc` applies only to the agy processes the plugin starts, but for
  those it stands in for every `nc` agy runs.
- Every client tool is listed with `_meta: {"antigravity/alwaysLoad": true}`.
  Without it agy loads larger tools on demand, out of the model's function
  list, and the model cannot reach them (#989).

## Features

- **The models agy offers**: the list follows the model option agy advertises
  in the ACP session. A model `agy models` lists but the session does not offer
  this client (agy may keep Claude and GPT-OSS for clients it recognises) is
  left out. To list models, the plugin opens one session with `agy acp` (no
  prompt is sent) and reads what it offers; until it has, only Gemini is listed.
  The last list agy gave and offered is kept in `models.json` beside the session
  state file, so after a restart that list is served while agy is asked again.
  Later requests can switch models and thinking levels while replaying history
  within the byte budget.
- **Streaming with thought summaries**: summaries come back as `thinking` blocks.
  Set `AGY_BRIDGE_THINKING=0` to turn them off.
- **Image input**: inline base64 PNG, JPEG, GIF and WebP. All generation requires
  agy 1.5.19 or newer, and the ACP server must advertise image support. An image a tool
  returns (a screenshot from `read`) goes to agy as a prompt image too: over MCP,
  agy would save it to a file the model can't open.
- **Tool calls**: batched and consecutive calls are supported. The client runs
  the tools, and results are replayed in the history of a later request; the
  plugin does not wait for tool results in the original agy process.
- **Isolation**: all generation uses the default agent. Tool-free requests deny
  all calls; tool requests allow only the private bridge prefix and retain ACP/MCP
  per-tool checks. Independent folders when available, workspace rules, skill exclusions and the
  existing isolation flags reduce outside customization influence. There is no
  new switch to allow native tools or skip permissions. Actual tools still run in
  the client under its own permissions. Skill lists may change with the CLI; the
  exclusion list is not a permanent guarantee for every future bundled skill.
- **Assistant prefill**: requests that end with a text-only assistant message
  (SillyTavern presets, "continue"/"impersonate", bot frameworks) are served
  instead of rejected. See "Assistant prefill" below.
- **Usage visibility**: Magpie shows the agy subscription usage windows. They are
  informational only; running out of quota does not block requests automatically.

## Assistant prefill

A client request that ends with a **text-only assistant message** (a
SillyTavern preset prefill, a "continue" / "impersonate" turn, a bot
framework's assembled context) used to be rejected with a 400. The prefill now
becomes part of the current turn:

- The prefill stays in the tail; later requests still replay history as text
  in a new session;
- The prefill text renders as a continuation carrier (a note line plus the
  fragment itself), telling the model to continue from where the fragment
  stops;
- `AGY_BRIDGE_PREFILL=0` restores the stock 400 reject;
  `AGY_BRIDGE_PREFILL_CARRIER_NOTE` overrides the carrier's note line.

Known limits: a prefill alongside a live tool_result, or directly after an
unanswered tool_use, is still rejected; a
contiguous assistant tail with no user message before it is treated as one
prefill run; the models a client gets remain agy's decision.

## Requirements

- The Antigravity CLI (`agy`) with the `acp` subcommand. On a machine without
  agy (Magpie's Docker container, say), Sign in in Magpie 0.1.4246 or later
  installs it first: downloaded from where Google's install script gets it,
  checked against its sha512, and kept in the data folder
  (`$XDG_DATA_HOME/magpie-agy-cli/agy`, else `~/.local/share/magpie-agy-cli/agy`;
  `%LOCALAPPDATA%\magpie-agy-cli\agy.exe` on Windows). In the container that
  folder is on the /config volume, so it survives a restart. An agy you
  installed yourself comes first. Signing in from Magpie
  needs agy 1.5.0 or later (`agy acp --login`); with an older one, run `agy` in
  a terminal once to sign in. All current generation (text, images or client tools)
  requires an identifiable **1.5.19 or later**. Image input also needs advertised
  image capability; historical custom-agent checks on 1.4.12/1.5.0 do not make
  those versions supported for current generation.
- A Magpie build with OpenCode-style provider plugin support. Usage reporting was
  verified on Magpie 0.1.1599.
- Generation requires 1.5.19. Model discovery keeps its separate historical
  1.4.12 minimum; sign-in requirements are unchanged. Quota still requires a
  verified 1.1.11 or later so `/usage` cannot become a model prompt.
- **Auto-update**: the agy processes the plugin starts get
  `AGY_CLI_DISABLE_AUTO_UPDATE=true` by default, so concurrent request processes
  don't update one binary under each other. agy runs you start yourself are not
  affected and update as usual. If you set `AGY_CLI_DISABLE_AUTO_UPDATE`
  yourself (`false` included), the plugin passes your value on as written. If
  you use agy only through this plugin, run `agy` in a terminal now and then so
  it updates: an old version stands out too. The copy the plugin installed is
  kept current by the plugin: checked a minute after it starts and every 6
  hours after, and a new version is downloaded, checked and tried before it
  replaces the old one. In Magpie's Providers page, open the `agy-cli` settings
  and turn off **Auto-update agy CLI** (on by default) to skip these updates.
  Changes apply at the next scheduled check without a restart; they do not cancel
  an update already in progress or prevent installation when agy is missing.
  The switch only controls the plugin-installed copy, not a system agy or its
  self-updates if you explicitly allow them. Setting `AGY_CLI_DISABLE_AUTO_UPDATE`
  still disables the plugin's background updates even when the switch is on.

## Install

From the Magpie community plugins: find "Antigravity (local agy CLI)" on
Magpie's Plugins page and install it, or run:

```sh
magpie plugin add @magpie-community/opencode-agy-cli-auth
```

The provider id is `agy-cli`, so models are named `agy-cli/<model>`. The
default concurrency is 16; change it under Concurrency on Magpie's Providers
page (0 means no limit).

After installing, sign in from Magpie; no terminal needed.

## Usage

1. Open Magpie's Providers page, find `agy-cli`, and click Sign in. If agy is
   signed in already, that's all. If not, the plugin runs agy's own Google
   sign-in (`agy acp --login`): Magpie opens the sign-in page, and you paste the
   code the page shows (or the page's whole address) back into Magpie. This
   works with Magpie on a server or in Docker too. The sign-in waits 15
   minutes. Google credentials stay with agy (in the system keyring); the
   plugin never stores them, and counts the sign-in as done only once
   `agy models` lists the account's models. Magpie names the account by the
   Google email agy stored (the one thing read from the keyring for it).
   To add another Google account, click agy-cli's Add another account (or
   Sign in) and pick "Add another Google account". The new account gets an
   agy home of its own (under `~/.local/state/magpie-agy-bridge/accounts/`),
   and agy keeps its sign-in in a file there, leaving the account in the
   system keyring as it is. Each account has its own row and its own usage,
   and is switched and rotated like any provider's accounts.
   Accounts signed in on the retired Antigravity plugin (`antigravity`) move
   over from the line Magpie shows over its Providers list (Move), or from
   agy-cli's Import accounts from a file…, which takes that plugin's sign-in or
   agy's own token file. They are Antigravity's own Google sign-ins: each gets
   an agy home of its own and is added once agy signs in with it, and the
   credential goes nowhere else.
2. Refer to models as `agy-cli/<model>`. When agy lists separate model IDs
   for different thinking levels, they are grouped here as variants of one model,
   and each request is mapped back to the matching agy ID.
3. Pick the model in your client as usual.

## Concurrency

- `AGY_BRIDGE_MAX_PROCS` caps concurrent agy processes at 16 by default. Each
  request uses an independent process and ACP session, terminated when the
  response ends; processes and sessions are not reused across requests.
- Magpie's Providers page has its own Concurrency field that accepts 0 to 1000,
  where 0 means no limit. A value set there overrides the default of 16 that the
  plugin declares in `magpie.maxConcurrency`.
- When all process slots are occupied, the plugin answers with HTTP 503. Keep
  the two numbers aligned: requests beyond the plugin's process cap get 503.

## Platforms

- **macOS and Linux**: supported.
- **Native Windows**: supported for `.exe`, `.cmd` and `.bat` lookup and launch,
  silent background update checks, and `magpie quota`. Command construction, native
  `cmd` gate execution and temporary-directory/metering simulations are covered;
  end-to-end testing with real agy and an account is still pending.

## Usage quota

```sh
magpie quota agy-cli --json
magpie quota refresh agy-cli --json
```

Quota comes only from `agy -p /usage --output-format json --agent pi-usage`,
for the current account. Windows are display-only and do not change model routing.
The plugin does not call Google's internal quota APIs, renew OAuth tokens, or add
email lookups. Unknown quota is never presented as a fake 0% or 100%. Generation
token accounting is unchanged.

The whole query, including version checking, has **45 seconds** by default
(`AGY_BRIDGE_USAGE_TIMEOUT_MS`, capped at 120 seconds). A caller waits about
**17 seconds**, then sees that agy is still reading while the same background
query continues to its deadline. A successful result completed without a waiter
is kept for **3 minutes** and consumed once, not used as a regular success cache.
Account, credential or CLI changes invalidate old work/results. Successful version
checks are reused by binary real path, size and modification time until it changes.

No background agy is started when no sign-in is stored, an unrenewable sign-in has
expired, or agy explicitly rejected that credential. A token with a known expiry
less than two minutes away also prevents a new quota query: renewable credentials
(including expired ones) wait for agy to renew them in the next normal chat; those
without a refresh token require sign-in again. Waiting for renewal is not a sign-out;
the plugin returns empty windows and an explanation, not a guarantee that the host
preserves the previous numbers. Browser-launch guards remain, but cannot guarantee
blocking every system sign-in mechanism, which is why near-expiry queries are avoided.

Timeouts retry after **1 minute**, other ordinary failures after **10 minutes**;
consecutive failures double up to 6 hours and success clears the backoff. Timeouts,
slow startup and OAuth startup diagnostics are not authentication rejection. A missing
CLI has no long backoff and can be retried after installation.

With the app gateway enabled, quota uses a gateway-free config folder instead of
accepting empty `groups`. File sign-in folders stay linked; Windows directories use
junctions, while ordinary-file copy fallback is not live sharing. Only the private
config omits `gateway/models`; the user's original `.gemini/config/config.json`
is not changed. File sign-in and step-record sharing still need manual integration.

When print mode refuses quota for eligibility or region, the reason is shown without
a direct-API fallback. This sync does not add the temporary TUI fallback, which is
also unsupported on Windows: some accounts may generate successfully but show no
quota. Using the CLI is not an account-safety guarantee. See
[UPSTREAM-SYNC.md](UPSTREAM-SYNC.md) for validation scope and pending checks.

## Environment variables

| Name | Default value | What it does |
|---|---|---|
| `AGY_PATH` | PATH lookup | Path to the agy executable |
| `AGY_BRIDGE_GEMINI_DIR` | tries the bridge's independent folder | Names a folder; `default` keeps default-folder sign-in, using a gateway-free mirror when the gateway is on and the directory flag is supported. Generation falls back when unavailable, as upstream does. Managed account homes are not overridden |
| `AGY_BRIDGE_MAX_PROCS` | 16 | Maximum concurrent per-request agy processes |
| `AGY_BRIDGE_THINKING` | on | Set to `0` to stop forwarding thought summaries |
| `AGY_BRIDGE_EFFORT` | unset | Force a thinking level: `minimal`, `low`, `medium`, `high`, `xhigh` or `max` |
| `AGY_BRIDGE_MINIMAL_AGENT` | deprecated | `1` warns once; no agent change or removal of system components. Unset it |
| `AGY_BRIDGE_SYSTEM_APPEND` | off | Set to `1` to append the client's system prompt to agy's own instead of putting it in the first prompt; see below |
| `AGY_BRIDGE_IDLE_MS` | 600000 | How long a process may sit idle before it is reclaimed |
| `AGY_BRIDGE_STATE_FILE` | `$XDG_STATE_HOME/magpie-agy-bridge/sessions.json` | State file path |
| `AGY_BRIDGE_START_TIMEOUT_MS` / `_TURN_TIMEOUT_MS` | 60 s / 5 min | Limits for process startup and agy silence |
| `AGY_BRIDGE_REQUEST_TIMEOUT_MS` | 0 (off) | Optional total generation request deadline in milliseconds, covering catalog wait, startup and generation until response completion; expiry is reported as 504 |
| `AGY_BRIDGE_MAX_PENDING_BYTES` | 8388608 (8 MiB) | Byte cap on internal unread events, not cumulative output length; overflow is an explicit error |
| `AGY_BRIDGE_TELEMETRY` | telemetry disabled when help supports it | Adds `--disable-telemetry` when supported; set to `1` to restore upstream diagnostic telemetry |
| `AGY_BRIDGE_EVENTS` | on | Set to `0` to disable bridge event logs, including request-end summaries |
| `AGY_BRIDGE_MAX_PROMPT_BYTES` | 114688 (112 KiB) | Byte budget for the replayed history prompt |
| `AGY_BRIDGE_USAGE_TIMEOUT_MS` | 45000 | Total quota budget in ms including version checking, capped at 120000; callers wait about 17 seconds before the query continues in the background |
| `AGY_BRIDGE_STORED_SIGNIN` | unset | `skip` stops the plugin from reading agy's stored sign-in |
| `AGY_BRIDGE_MCP_TRACE` | unset | Writes MCP channel traffic to the given file; for debugging only |
| `AGY_CLI_DISABLE_AUTO_UPDATE` | `true` for the plugin's agy processes | agy's own variable. When you set it, agy gets your value; see "Requirements" |
| `AGY_BRIDGE_PREFILL` | on | Set to `0` to restore the stock 400 reject for assistant prefill tails; see "Assistant prefill" |
| `AGY_BRIDGE_PREFILL_CARRIER_NOTE` | English system note | The note line rendered before a prefill fragment (sent to the model) |

## Output, cancellation and limits

- The default thinking level is **medium**; an explicit variant or
  `AGY_BRIDGE_EFFORT` can override it.
- Both a `Request` object's body/signal and fetch init body/signal are supported;
  explicit init values take precedence. Real proxy disconnect propagation still
  requires manual integration testing.
- SSE is consumed on demand. `AGY_BRIDGE_MAX_PENDING_BYTES` bounds internal unread
  events, not total output: long text that is being consumed is not cut off when
  its cumulative size exceeds 8 MiB. This is not a total memory cap. Overflow
  terminates the request with an error, never a fabricated normal completion.
- The total deadline is off by default, avoiding a new fixed time limit on long
  output. When enabled, continued output does not extend it. After SSE headers
  have been sent, expiry is represented by an in-stream error rather than a
  change to the already-sent HTTP status.
- Client `max_tokens` is **not currently forwarded and is not guaranteed to take
  effect**. Catalog `limit` values are declarations, not enforced output caps.
  The plugin does not hard-truncate text to those values; filtering runtime
  notices does not raise upstream output limits.
- Abnormal empty replies are detected without an automatic follow-up prompt.
  Valid tool calls are not empty replies; a completely blank normal `end_turn`
  is still allowed.

The API protocol is unchanged. See [UPSTREAM-SYNC.md](UPSTREAM-SYNC.md) for sync
choices, reported test results and pending acceptance checks.

## System prompts and the deprecated minimal agent

By default agy runs every request with its own system prompt, and the
client's system prompt goes as `<external_system_instructions>` at the start
of the first prompt. Antigravity answers a bare 429 to a growing set of
agents' prompts appended to agy's own (since 11-15 Claude Code's "You are an
interactive agent that helps users with software engineering tasks.", even
as "You're …"), while the same account answers with agy's prompt alone, so
agy's `systemPrompt.append` is no longer used by default.
`AGY_BRIDGE_SYSTEM_APPEND=1` goes back to it (in the session, when agy
advertises it). The cost: the client's system prompt shares the first
prompt's byte budget with replayed history (`AGY_BRIDGE_MAX_PROMPT_BYTES`),
and agy's context compaction may summarise it.

Antigravity answers a 429 "Resource has been exhausted" to a few system
prompt lines whatever quota is left (Claude Code's billing line, the Claude
Agent SDK, Codex, Hermes Agent, OpenCode and pi identities, oh-my-pi's RFC
2119 line). The
plugin leaves the billing line out and rewords the others with the same
meaning before agy sends them ("built on the Claude Agent SDK by Anthropic",
"built on GPT-5", "RFC 2119 key words: …", "You're Hermes Agent / OpenCode /
a coding agent running in the Codex CLI", "running within pi"), as the
Antigravity provider does (`cloak.mjs`). Codex's two GPT-5 lines
("You are Codex, a coding agent based on GPT-5", "You are Codex, an agent based on GPT-5")
are turned away in a user's turn too (AGENTS.md, a `<system-reminder>`),
so they go as "built on GPT-5" there as well. Zero-width spaces no longer help:
since 11-14 Google's check reads past them. Should such a 429 still come
back, it is reported as a 400 about the prompt, not as a quota.

DeepSeek Harness's paragraph on `@` paths ("Tokens prefixed with @ are
paths…") goes reworded with the same meaning, as the Antigravity provider
sends it: word for word, it got most `gemini-4-argon` answers fast, without
thinking and shallow (#1028).

`AGY_BRIDGE_MINIMAL_AGENT=1` formerly put `excludeDefaultComponents: true` on a
custom agent. All generation now uses the default agent, so the variable has no
effect beyond one warning per process (even with `AGY_BRIDGE_EVENTS=0`). Default
system components remain; users of the former switch may see different input cost
or behavior. Unset it. There is no hidden custom-agent fallback, and this migration
does not promise a fixed quota discount.

## Troubleshooting

- **agy cannot be found**: click Sign in in Magpie to have it installed (Magpie
  0.1.4246 or later), set `AGY_PATH` to the executable, or make sure `agy` is
  on PATH.
- **Sign in fails, or agy reports a login problem**: click Sign in again, or run
  `agy` in a terminal to sign in there.
- **"You do not have a valid license of this product" (#3501)**: Google refuses
  this account, and agy in a terminal gets the same answer. The plugin says so
  in the model list on the Providers page and in the request's HTTP 403, instead
  of offering the static catalog as if the account had those models. Try:
  update agy and sign in again (Sign in in Magpie, or run `agy` in a terminal,
  then /logout and /login); use a personal Google account (@gmail.com) rather
  than a Workspace one; unset `AGY_ADC_AUTH` if it is set; turn off a VPN or
  proxy that puts you in a region Antigravity isn't offered in.
- **HTTP 503**: read the error first. For occupied process slots, raise
  `AGY_BRIDGE_MAX_PROCS` and the Providers page Concurrency, or reduce concurrency.
  Unavailable generation directories now use upstream's compatible fallback and do
  not alone return 503. Tool-gate installation failures still block generation;
  do not remove the gate to make a request start.
- **Usage shows "Limits not available" or a version error**: that window has no
  measurable data. For a version error, upgrade agy to 1.1.11 or later.
- **Image requests return HTTP 400**: the running agy does not advertise image
  support (generation also requires 1.5.19 or later). Only inline base64 is accepted; image URLs
  and binary documents such as PDFs are rejected.
- **A reply contains "Agent execution terminated due to error."**: that is agy's
  in-band error marker. The plugin reads the real cause from agy's log and ends
  the turn with an error instead of passing the marker through as text. agy
  1.5.8's "There was a network issue connecting to the server" and "Your AI
  credits balance is too low to continue." end the turn the same way (the
  latter as a rate limit), and its `⚠ API error (attempt N)` retry lines are
  dropped.
- **HTTP 409 saying tool results do not match the history**: usually the client
  rewrote the history or tool IDs mid-conversation. The plugin refuses incomplete
  tool history rather than guessing; continue from the last self-consistent
  history. Hermes Agent writes one batching `tool_call({"calls": [...]})`
  into its history as one call per entry; the plugin folds those back into the
  one call agy made, with one result (#1150).
- **Turning thought summaries off**: set `AGY_BRIDGE_THINKING=0`, or send
  `thinking: { "type": "disabled" }` with the request.

## Development

```sh
bun test packages/agy-cli        # from the repo root
bun test ./packages/agy-cli/cloak.test.mjs # imports bun:test; do not use node
bun scripts/check.mjs agy-cli
```

The tests run the full ACP and MCP path against a fake agy (an ACP stdio server
under `test/`), so they never start the real agy and use no quota.

This round's simulated regressions (2026-11-30, including the directory compatibility fix):
default-agent/bridge passed 52, tool-gate passed 33, catalog passed 50, and usage passed 78 with three
POSIX-hosted Windows simulation cases skipped. The gate was actually executed
under native cmd and Git Bash on this machine; that does not prove real agy loads
or obeys the hook. See [UPSTREAM-SYNC.md](UPSTREAM-SYNC.md) for other targeted
regressions, commands and boundaries. The package-wide aggregator was not run;
older smoke and some tool-continuation scripts still assume the former agent or
same-session behavior. The entire historical suite is not claimed to pass.
Real CLI, proxy disconnects and account flows still need manual testing.

## License

MIT. Copyright notices live in [LICENSE](LICENSE); upstream provenance and the
list of changes are in [NOTICE.md](NOTICE.md).
