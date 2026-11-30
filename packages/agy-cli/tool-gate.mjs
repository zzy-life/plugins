// agy passes PreToolUse input as JSON on stdin. Only fixed bridge patterns
// are supplied by the plugin; the caller's prompt never becomes a command.
import fs from "node:fs"

const allowed = process.argv.slice(2)
let name = ""
try {
  const input = JSON.parse(fs.readFileSync(0, "utf8"))
  if (typeof input?.toolCall?.name === "string") name = input.toolCall.name
} catch {}

const ok = name !== "" && allowed.some(pattern => {
  if (pattern.endsWith("*")) return name.startsWith(pattern.slice(0, -1))
  return name === pattern
})
let decision
if (ok) {
  decision = { decision: "allow" }
} else {
  decision = { decision: "deny", reason: `${name || "This tool"} is turned off in this session. Use only the tools you were given.` }
}
process.stdout.write(JSON.stringify(decision))
