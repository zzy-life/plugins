import fs from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

export const TOOL_GATE_PATH = fileURLToPath(new URL("./tool-gate.mjs", import.meta.url))
// Known bundled skills plus directories discovered in this CLI's own store.
// This is not a promise to exclude every skill a future CLI may introduce.
const BUNDLED_SKILLS = [
  "agy-customizations", "antigravity-guide", "antigravity_guide", "automation", "conversations",
  "generative_ui", "mcp-app-development", "migrate-agent-settings", "migrate-workflows",
  "native_swarm", "permissioned-github", "plugin", "run-workflow", "swarm", "swarm_monitor",
  "swarm_narrator", "swarm_pane", "ui-plugin-navigation",
]

export function toolGateCommand(allowed, { execPath = process.execPath, gate = TOOL_GATE_PATH, platform = process.platform, wrapper } = {}) {
  if (platform === "win32") {
    // cmd /c can expand these before the batch wrapper starts. Refuse the
    // path rather than starting a session without its execution gate.
    if (!wrapper || /["\x00-\x1f\x7f%!&<>()@^|\uD800-\uDFFF]/u.test(wrapper)) {
      throw new Error("agy bridge: invalid Windows hook wrapper path")
    }
    return `"${wrapper}"`
  }
  const quote = value => `'${String(value).replace(/'/g, `'\\''`)}'`
  return [execPath, gate, ...allowed].map(quote).join(" ")
}

function windowsToolGate(allowed, { execPath = process.execPath, gate = TOOL_GATE_PATH }) {
  const env = {}
  const quote = (value, variable) => {
    if (/["\x00-\x1f\x7f\uD800-\uDFFF]/u.test(value)) throw new Error("agy bridge: invalid Windows hook argument")
    const argument = value.replace(/\\+$/, "$&$&")
    if (/[^\x20-\x7e]/.test(value)) {
      // Keep the batch file ASCII; cmd receives these Unicode values through
      // its environment, with no second expansion of embedded percent signs.
      if (!variable) throw new Error("agy bridge: invalid Windows hook argument")
      env[variable] = argument
      return `"%${variable}%"`
    }
    return `"${argument.replace(/%/g, "%%")}"`
  }
  const args = [quote(execPath, "MAGPIE_AGY_HOOK_RUNTIME"), quote(gate, "MAGPIE_AGY_HOOK_GATE"), ...allowed.map(value => quote(value))]
  return { content: `@echo off\r\nsetlocal DisableDelayedExpansion\r\n${args.join(" ")}\r\n`, env }
}

async function bundledSkills(geminiDir) {
  const entries = await fs.readdir(path.join(geminiDir, "antigravity-cli", "builtin", "skills"), { withFileTypes: true }).catch(error => {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error
    return []
  })
  const names = entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
  return [...new Set([...BUNDLED_SKILLS, ...names])]
}

// Called only for a newly-created request workspace. There is deliberately
// no null/disabled whitelist mode: even an empty list installs the deny gate.
export async function writeDefaultAgentFiles(dir, { instructions, allowed, geminiDir }, options = {}) {
  const agents = path.join(dir, ".agents")
  const wrapper = path.join(agents, "tool-gate.cmd")
  const platform = options.platform ?? process.platform
  const command = toolGateCommand(allowed, { ...options, platform, wrapper })
  let batch
  if (platform === "win32") batch = windowsToolGate(allowed, options)
  // A packaging mistake must prevent generation, not silently omit the hook.
  await fs.access(options.gate ?? TOOL_GATE_PATH)
  await fs.mkdir(agents, { recursive: true, mode: 0o700 })
  const write = (file, content) => fs.writeFile(file, content, { encoding: "utf8", mode: 0o600 })
  await write(path.join(dir, "AGENTS.md"), instructions.endsWith("\n") ? instructions : instructions + "\n")
  await write(path.join(agents, "skills.json"), JSON.stringify({ exclude: await bundledSkills(geminiDir) }) + "\n")
  if (batch) await write(wrapper, batch.content)
  await write(path.join(agents, "hooks.json"), JSON.stringify({
    "magpie-tool-gate": {
      PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command, timeout: 10 }] }],
    },
  }, null, 2) + "\n")
  return batch?.env ?? {}
}
