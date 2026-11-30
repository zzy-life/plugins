import fs from "node:fs"
import path from "node:path"

// Keep file sign-in and conversation storage shared with agy's real folder,
// but give it a private config without the desktop app's gateway/model list.
export function gatewayFreeDir(home, env = process.env, platform = process.platform) {
  const source = path.join(home, ".gemini")
  const base = env.XDG_STATE_HOME || path.join(home, ".local", "state")
  const directory = path.join(base, "magpie-agy-bridge", "agy-own")
  try {
    fs.mkdirSync(path.join(directory, "config"), { recursive: true, mode: 0o700 })
    linkAll(source, directory, new Set(["config"]), platform)
    linkAll(path.join(source, "config"), path.join(directory, "config"), new Set(["config.json"]), platform)
    let config = {}
    try {
      const value = JSON.parse(fs.readFileSync(path.join(source, "config", "config.json"), "utf8"))
      if (value && typeof value === "object" && !Array.isArray(value)) config = value
    } catch {}
    delete config.gateway
    delete config.models
    const file = path.join(directory, "config", "config.json")
    const content = JSON.stringify(config, null, 2)
    let previous
    try { previous = fs.readFileSync(file, "utf8") } catch {}
    if (previous !== content) {
      const temporary = `${file}.${process.pid}.tmp`
      fs.writeFileSync(temporary, content, { mode: 0o600 })
      fs.renameSync(temporary, file)
    }
    return directory
  } catch {
    return null
  }
}

function entries(directory) {
  try { return fs.readdirSync(directory, { withFileTypes: true }) } catch { return [] }
}

function linked(file) {
  try { return fs.lstatSync(file).isSymbolicLink() } catch { return false }
}

function linkAll(source, directory, skip, platform) {
  const wanted = new Set()
  for (const entry of entries(source)) {
    if (skip.has(entry.name)) continue
    wanted.add(entry.name)
    const target = path.join(source, entry.name)
    const file = path.join(directory, entry.name)
    let isDirectory = entry.isDirectory()
    if (entry.isSymbolicLink()) {
      try { isDirectory = fs.statSync(target).isDirectory() } catch { continue }
    }
    if (linked(file)) {
      const current = path.resolve(path.dirname(file), fs.readlinkSync(file))
      if (current === path.resolve(target)) continue
      fs.unlinkSync(file)
    } else if (fs.existsSync(file)) {
      // Preserve files agy created in its own directory.
      continue
    }
    if (platform === "win32") {
      if (isDirectory) {
        fs.symlinkSync(target, file, "junction")
      } else {
        try { fs.symlinkSync(target, file, "file") } catch { fs.copyFileSync(target, file) }
      }
    } else {
      fs.symlinkSync(target, file)
    }
  }
  for (const entry of entries(directory)) {
    if (skip.has(entry.name) || wanted.has(entry.name)) continue
    const file = path.join(directory, entry.name)
    if (linked(file)) fs.unlinkSync(file)
  }
}
