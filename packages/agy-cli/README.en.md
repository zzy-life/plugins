# agy-cli

Turn the local Antigravity CLI (`agy`) into a model provider inside Magpie. Once
it is set up, clients such as OpenCode and Claude Code can reach the models agy
offers this plugin through Magpie, and every request is actually carried out by
an `agy` process.

**[中文 → README.md](README.md)** · Provenance, licensing and migration notes:
[NOTICE.md](NOTICE.md)

See [UPSTREAM-SYNC.md](UPSTREAM-SYNC.md) for the selective sync with
`magpie-community/plugins`, excluded changes and acceptance status (researched
2026-11-20; maintained 2026-11-21). This is not a whole-package upgrade. Existing
cloak, synonym and prompt rewriting/delivery, prompt-related 429 classification,
and agent/MCP defenses are preserved.

## What it is

The plugin runs as a Magpie provider. A client sends an Anthropic Messages
request; the plugin turns it into Agent Client Protocol (ACP) messages, hands
them to a local `agy acp` process, and converts the output back into a streamed
response.

- The work is done by the real agy CLI over the ACP channel it ships with. The
  ACP handshake's `clientInfo` is the plugin's own package name and version
  (`opencode-agy-cli-auth`), not Zed or any other editor. Direct calls to Google's
  endpoints are only for quota reads: a region-refusal fallback, or a renewable
  token nearing expiry to avoid a CLI run that might open sign-in (see "Usage quota").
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

## Text-only generation (without `--agent`)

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

This path requires **agy 1.5.19 or later**, the version on which ACP hook behavior
was verified, not a claim about when hooks were introduced. Older or unrecognized
versions are rejected before `session/new`, never silently run without the guard.
Existing prompt rewriting, synonyms and history delivery stay unchanged; callers
need no new request fields or options. Explicit `AGY_BRIDGE_MINIMAL_AGENT=1` keeps
the dedicated agent path described below, even without client tools.

## Tool bridge

Requests with usable client tools retain the temporary `magpie-bridge` agent
(`tools: []`, `inheritMcp: false`, `inheritCustomizations: false`), started with
`--agent magpie-bridge`.

agy reaches `--ide-mcp-port` by running `nc 127.0.0.1 <port>`. The plugin puts
a private `nc` first on agy's PATH, which connects that line to the plugin's own
MCP server. The control port listens on loopback only, with a token per process.

- This rests on how agy dials, not on an interface agy promises. It was checked
  on 1.4.12 and 1.5.0. On an agy older than 1.4.12 the plugin refuses the session
  and says to update.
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
- **Image input**: inline base64 PNG, JPEG, GIF and WebP. This needs agy 1.5.0 or
  newer, because the ACP server has to advertise image support. An image a tool
  returns (a screenshot from `read`) goes to agy as a prompt image too: over MCP,
  agy would save it to a file the model can't open.
- **Tool calls**: batched and consecutive calls are supported. The client runs
  the tools, and results are replayed in the history of a later request; the
  plugin does not wait for tool results in the original agy process.
- **Isolation**: text-only generation uses the default agent with a temporary
  `PreToolUse` hook denying all tool execution (see above). The tool bridge uses
  a temporary dedicated agent without inherited MCP or customizations. Permission
  requests for agy's own tools are refused; declared client tools on `ide-tools`
  are allowed once and run in the client under its permissions. Both paths keep
  the existing customization-isolation flags.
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
  a terminal once to sign in. Dedicated-agent text and tool calls were verified
  on 1.4.12 and 1.5.0; default-agent text generation requires 1.5.19 or later.
  Image input also needs the CLI to advertise image capability (available since 1.5.0).
- A Magpie build with OpenCode-style provider plugin support. Usage reporting was
  verified on Magpie 0.1.1599.
- agy older than 1.4.12 is refused for sessions (see "Tool bridge"), and older
  than 1.1.11 for usage queries too, because those builds can treat `/usage` as
  an ordinary model prompt.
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
  silent background update checks, and `magpie quota`. So far only the command
  construction has unit tests; end-to-end runs on real Windows hardware are still
  pending.

## Usage quota

```sh
magpie quota agy-cli --json
magpie quota refresh agy-cli --json
```

The numbers come from agy's own `/usage` report for whichever account is signed
in to the CLI, broken down by model group. The plugin never writes Google tokens
or sends them anywhere but Google; it always reports the account agy is signed in to. A window with no
measurable data shows "Limits not available" rather than a fake 0% or 100%.

Where Antigravity isn't offered, agy refuses `/usage` on its eligibility check
("not currently available in your location") even though the quota read it
made had its answer. The plugin then makes that read itself, the way agy makes
it: with agy's stored sign-in it asks Google's Code Assist server
(`loadCodeAssist`, then `retrieveUserQuotaSummary`) with agy's own User-Agent.
An access token about to end is renewed in memory and never stored. If that
read fails too, the account shows agy's refusal and no numbers.

A renewable token nearing expiry also selects this direct quota path instead of
agy print, avoiding a possible browser sign-in. `invalid_grant` is an authentication
failure; renewal does not write credentials or change generation authentication.
Failure backoff is tied to credentials and the agy path. A missing CLI is not held
in long backoff, so the next query can retry after installation. Post-integration
verification of these usage changes is tracked in [UPSTREAM-SYNC.md](UPSTREAM-SYNC.md).

A signed-out agy opens Google's sign-in page in the browser when it runs, so
before running agy for usage or the model list, the plugin looks at agy's stored
sign-in in the system keychain (macOS) or Credential Manager (Windows) and only
reads whether one is there and when it ends. With none, with one that has ended
and can't be renewed, or with one agy already failed on, agy is not run: the
account shows its sign-in has expired until you sign in again. Other failed
usage reads wait 10 minutes before the next try, doubling up to 6 hours.

## Environment variables

| Name | Default value | What it does |
|---|---|---|
| `AGY_PATH` | PATH lookup | Path to the agy executable |
| `AGY_BRIDGE_MAX_PROCS` | 16 | Maximum concurrent per-request agy processes |
| `AGY_BRIDGE_THINKING` | on | Set to `0` to stop forwarding thought summaries |
| `AGY_BRIDGE_EFFORT` | unset | Force a thinking level: `minimal`, `low`, `medium`, `high`, `xhigh` or `max` |
| `AGY_BRIDGE_MINIMAL_AGENT` | off | Set to `1` to drop agy's own prompt components; see "Minimal agent" below |
| `AGY_BRIDGE_SYSTEM_APPEND` | off | Set to `1` to append the client's system prompt to agy's own instead of putting it in the first prompt; see below |
| `AGY_BRIDGE_IDLE_MS` | 600000 | How long a process may sit idle before it is reclaimed |
| `AGY_BRIDGE_STATE_FILE` | `$XDG_STATE_HOME/magpie-agy-bridge/sessions.json` | State file path |
| `AGY_BRIDGE_START_TIMEOUT_MS` / `_TURN_TIMEOUT_MS` | 60 s / 5 min | Limits for process startup and agy silence |
| `AGY_BRIDGE_REQUEST_TIMEOUT_MS` | 0 (off) | Optional total generation request deadline in milliseconds, covering catalog wait, startup and generation until response completion; expiry is reported as 504 |
| `AGY_BRIDGE_MAX_PENDING_BYTES` | 8388608 (8 MiB) | Byte cap on internal unread events, not cumulative output length; overflow is an explicit error |
| `AGY_BRIDGE_TELEMETRY` | telemetry disabled when help supports it | Adds `--disable-telemetry` when supported; set to `1` to restore upstream diagnostic telemetry |
| `AGY_BRIDGE_EVENTS` | on | Set to `0` to disable bridge event logs, including request-end summaries |
| `AGY_BRIDGE_MAX_PROMPT_BYTES` | 114688 (112 KiB) | Byte budget for the replayed history prompt |
| `AGY_BRIDGE_USAGE_TIMEOUT_MS` | 15000 | Total time budget for a usage query, capped at 18000 |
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

## Minimal agent (`AGY_BRIDGE_MINIMAL_AGENT=1`)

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

Set to `1`, the temporary agent carries `excludeDefaultComponents: true`. The
request that goes upstream then has none of agy's own system prompt, only
the plugin's one-line tool note and the client's system prompt (sent in one
of the two ways above). The original author measured about 8,400 input
tokens per model call with agy's prompt and about 500 without. The cost is
that upstream no longer sees agy's own request shape, which is why it is
off unless you turn it on. When enabled, even requests without tools retain
`--agent magpie-bridge` and the original `tools: []` isolation rather than using
the default-agent hook path.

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
- **HTTP 503**: all concurrent process slots are occupied. Raise
  `AGY_BRIDGE_MAX_PROCS` and the Providers page Concurrency, or reduce simultaneous requests.
- **Usage shows "Limits not available" or a version error**: that window has no
  measurable data. For a version error, upgrade agy to 1.1.11 or later.
- **Image requests return HTTP 400**: the running agy does not advertise image
  support (1.5.0 or later is needed). Only inline base64 is accepted; image URLs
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

Simulated regression results on 2026-11-21: output-reliability passed 17,
lifecycle passed 19, catalog passed 41, and cloak passed 8. Usage passed 37 with
three simulated Windows-only cases skipped. See [UPSTREAM-SYNC.md](UPSTREAM-SYNC.md)
for commands and acceptance boundaries. Three older usage-settlement tool scripts
still assume removed same-session continuation; the entire historical suite is
not claimed to pass. Real proxy disconnects and account flows need manual testing.

## License

MIT. Copyright notices live in [LICENSE](LICENSE); upstream provenance and the
list of changes are in [NOTICE.md](NOTICE.md).
