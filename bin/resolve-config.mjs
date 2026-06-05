#!/usr/bin/env node
/**
 * bin/resolve-config.mjs — Pre-resolve `{env:VAR}` and `{file:path}`
 * placeholders in opencode.json BEFORE OpenCode reads it.
 *
 * Why this exists
 * ---------------
 * OpenCode's docs state that `{env:VAR}` is replaced at config-parse time
 * against the OS process environment. In practice, this substitution does
 * NOT always run on the `agent.<name>.model` field (observed on OpenCode
 * 1.15.5): the literal placeholder leaks through to the model resolver and
 * you get an error like:
 *
 *     Model not found: {env:DESIGN_LLM_BUILDER_MODEL}/.
 *
 * Rather than depend on OpenCode's substitution implementation behaving
 * uniformly across versions and fields, this script loads `.env`, walks
 * the parsed config tree, replaces every `{env:VAR}` and every
 * `{file:path}` literal we recognise, and prints the fully-resolved JSON
 * to stdout. The launcher (bin/start.sh / bin/start.ps1) captures that
 * stdout into `OPENCODE_CONFIG_CONTENT`, which OpenCode treats as the
 * highest-priority config source.
 *
 * Usage:
 *   node bin/resolve-config.mjs                # prints resolved JSON
 *   node bin/resolve-config.mjs --in path.json # explicit input path
 *
 * Exits non-zero if a referenced env var is missing AND the placeholder
 * looks like it would break a downstream field (e.g. agent.<name>.model).
 */
import fs from "node:fs"
import path from "node:path"
import url from "node:url"

const __filename = url.fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const PROJECT_ROOT = path.resolve(__dirname, "..")

// 1. Load .env into process.env (only fill blanks; don't overwrite shell-exported).
function loadDotEnv(envPath) {
  if (!fs.existsSync(envPath)) return
  const raw = fs.readFileSync(envPath, "utf8")
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith("#")) continue
    const eq = trimmed.indexOf("=")
    if (eq < 1) continue
    const key = trimmed.slice(0, eq).trim()
    let value = trimmed.slice(eq + 1)
    // Strip surrounding quotes if matched.
    value = value.trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    if (process.env[key] === undefined) process.env[key] = value
  }
}
loadDotEnv(path.join(PROJECT_ROOT, ".env"))

// 2. Parse CLI args.
const args = process.argv.slice(2)
let inputPath = path.join(PROJECT_ROOT, "opencode.json")
for (let i = 0; i < args.length; i++) {
  if ((args[i] === "--in" || args[i] === "-i") && args[i + 1]) {
    inputPath = path.resolve(args[i + 1])
    i++
  }
}

if (!fs.existsSync(inputPath)) {
  console.error(`[resolve-config] input not found: ${inputPath}`)
  process.exit(2)
}

const rawText = fs.readFileSync(inputPath, "utf8")

// 3. Substitute the patterns at the TEXT level (matches OpenCode's
//    documented behavior: substitution happens before JSON parsing,
//    so values with quotes / commas in them are handled correctly).
const ENV_PATTERN = /\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g
const FILE_PATTERN = /\{file:([^}]+)\}/g

const missingEnv = new Set()
let resolved = rawText.replace(ENV_PATTERN, (_match, name) => {
  const v = process.env[name]
  if (v === undefined || v === "") {
    missingEnv.add(name)
    return ""
  }
  // JSON-escape the value (handles quotes, backslashes, etc.) — but since the
  // placeholder is already inside a JSON string literal in opencode.json,
  // we only need to escape the inner-string characters, not wrap in quotes.
  return jsonEscapeInsideString(v)
})

resolved = resolved.replace(FILE_PATTERN, (match, rawPath) => {
  let abs = rawPath.trim()
  if (abs.startsWith("~")) abs = path.join(process.env.HOME || "", abs.slice(1))
  if (!path.isAbsolute(abs)) abs = path.resolve(path.dirname(inputPath), abs)
  try {
    const content = fs.readFileSync(abs, "utf8")
    return jsonEscapeInsideString(content)
  } catch (err) {
    console.error(`[resolve-config] WARN: could not read ${match}: ${err.message}`)
    return ""
  }
})

// 4. Sanity-check that the result is valid JSON. If it isn't, dump a clear
//    diff-ready error rather than letting OpenCode choke on the content.
let parsed
try {
  parsed = JSON.parse(resolved)
} catch (err) {
  console.error(`[resolve-config] resolved JSON failed to parse: ${err.message}`)
  console.error("    Tip: ensure your .env values don't contain unescaped control characters.")
  process.exit(2)
}

// 5. Validate critical fields specifically so misconfigurations surface early.
const errors = []
if (parsed.agent && typeof parsed.agent === "object") {
  for (const [name, agentCfg] of Object.entries(parsed.agent)) {
    if (!agentCfg || typeof agentCfg !== "object") continue
    if (typeof agentCfg.model === "string" && agentCfg.model.trim() === "") {
      errors.push(
        `agent.${name}.model resolved to empty string — check .env for the env var referenced in opencode.json (likely DESIGN_LLM_BUILDER_MODEL / DESIGN_LLM_VERIFIER_MODEL).`,
      )
    }
  }
}

if (errors.length > 0) {
  console.error("[resolve-config] ERROR:")
  for (const e of errors) console.error(`  - ${e}`)
  if (missingEnv.size > 0) {
    console.error(`  missing env vars: ${[...missingEnv].join(", ")}`)
  }
  process.exit(2)
}

// 6. Print resolved JSON to stdout.
process.stdout.write(JSON.stringify(parsed))

/**
 * Escape a string so it can be safely inserted INSIDE an existing JSON
 * string literal (i.e. between the surrounding double quotes). We escape
 * backslash, double-quote, and control characters per RFC 8259.
 */
function jsonEscapeInsideString(s) {
  let out = ""
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    const ch = s[i]
    if (ch === "\\") out += "\\\\"
    else if (ch === '"') out += '\\"'
    else if (ch === "\n") out += "\\n"
    else if (ch === "\r") out += "\\r"
    else if (ch === "\t") out += "\\t"
    else if (ch === "\b") out += "\\b"
    else if (ch === "\f") out += "\\f"
    else if (c < 0x20) out += "\\u" + c.toString(16).padStart(4, "0")
    else out += ch
  }
  return out
}
