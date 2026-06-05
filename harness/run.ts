/**
 * harness/run.ts — Optional headless runner for the AI Design Agent Harness.
 *
 * This is a thin wrapper around the OpenCode SDK. It lets you drive a complete /design
 * run from CI or a shell script without opening the TUI, while still using the same
 * project-level opencode.json and the same five agents.
 *
 * Usage:
 *   pnpm design:demo                                          # uses the built-in demo brief
 *   pnpm design:run "请为创智学院做一套品牌形象设计"
 *   pnpm design:run "Design a brand identity extension for ..."
 *
 * It is intentionally minimal — the orchestration logic still lives in the Primary
 * agent's prompt. This file only handles process lifecycle and a single top-level
 * prompt invocation.
 */

import { createOpencodeServer, createOpencodeClient } from "@opencode-ai/sdk"
import { execFileSync } from "node:child_process"
import fs from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

// Load .env into process.env BEFORE we (or the spawned OpenCode server) read
// any DESIGN_LLM_* / DESIGN_IMAGE_* / DESIGN_*_ROOT variable. OpenCode's
// `{env:...}` substitution in opencode.json reads process.env at config-parse
// time, so .env values MUST be in the parent process env before
// createOpencodeServer() spawns the server.
//
// process.loadEnvFile() is available on Node ≥ 20.6 and is a no-op if the
// file doesn't exist.
try {
  ;(process as unknown as { loadEnvFile?: (p?: string) => void }).loadEnvFile?.(".env")
} catch {
  // missing .env is OK — most variables have sensible fallbacks in code,
  // and the user may have exported them via the shell.
}

// Pre-resolve opencode.json `{env:VAR}` / `{file:...}` placeholders before
// the embedded OpenCode server reads its config. We feed the resolved JSON
// via OPENCODE_CONFIG_CONTENT (OpenCode's highest non-managed config-source
// priority), bypassing any version-specific gaps in OpenCode's own
// `{env:...}` substitution for nested fields like `agent.<name>.model`.
function preResolveOpencodeConfig(): void {
  const __dirname = path.dirname(fileURLToPath(import.meta.url))
  const repoRoot = path.resolve(__dirname, "..")
  const resolver = path.join(repoRoot, "bin", "resolve-config.mjs")
  try {
    const resolved = execFileSync(process.execPath, [resolver], {
      cwd: repoRoot,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    }).trim()
    if (!resolved) {
      console.error("[harness] WARN: resolve-config.mjs produced empty output — using opencode.json on disk as-is.")
      return
    }
    process.env.OPENCODE_CONFIG_CONTENT = resolved
    console.log(`[harness] Pre-resolved opencode.json → OPENCODE_CONFIG_CONTENT (${resolved.length} bytes)`)
  } catch (err) {
    console.error(`[harness] WARN: resolve-config.mjs failed: ${(err as Error).message}`)
    console.error("          Falling back to opencode.json on disk; substitution may be incomplete.")
  }
}
preResolveOpencodeConfig()

// Mirror the validation in bin/start.sh so headless users get the same clear
// errors instead of "/chat/completions cannot be parsed as a URL" deep in the
// AI SDK stack.
function validateEnv(): void {
  const missing: string[] = []
  for (const key of ["DESIGN_LLM_BUILDER_MODEL", "DESIGN_LLM_VERIFIER_MODEL"]) {
    if (!process.env[key]) missing.push(key)
  }
  if (missing.length > 0) {
    console.error(
      `[harness] ERROR: required env var(s) empty: ${missing.join(", ")}.\n` +
        `See .env.example for setup instructions.`,
    )
    process.exit(2)
  }
  const builder = process.env.DESIGN_LLM_BUILDER_MODEL || ""
  const verifier = process.env.DESIGN_LLM_VERIFIER_MODEL || ""
  if (builder.startsWith("design_harness/") || verifier.startsWith("design_harness/")) {
    if (!process.env.DESIGN_LLM_BASE_URL) {
      console.error(
        "[harness] ERROR: a model is set to design_harness/* but DESIGN_LLM_BASE_URL is empty.\n" +
          "          Set it in .env or switch to a built-in provider (.env.example Setup A/C).",
      )
      process.exit(2)
    }
  }
}
validateEnv()

const CONCURRENCY = Number(process.env.DESIGN_AGENT_CONCURRENCY || 2)
const MAX_ROUNDS = Number(process.env.DESIGN_MAX_REVISION_ROUNDS || 2)
const HARNESS_ROOT = process.env.DESIGN_HARNESS_ROOT || ".design-harness"

type SdkResponse<T> = {
  data?: T
  error?: { message?: string; [k: string]: unknown }
}

function unwrap<T>(res: unknown, label: string): T {
  const r = res as SdkResponse<T>
  if (r && typeof r === "object" && "error" in r && r.error) {
    const msg =
      (r.error && (r.error.message as string)) ||
      JSON.stringify(r.error).slice(0, 500)
    throw new Error(`[${label}] SDK error: ${msg}`)
  }
  if (r && typeof r === "object" && "data" in r && r.data !== undefined) {
    return r.data as T
  }
  // Older SDK shapes may return the value directly.
  return res as T
}

async function main(): Promise<void> {
  const brief = process.argv.slice(2).join(" ").trim()
  if (!brief) {
    console.error(
      'Usage: tsx harness/run.ts "<natural-language design brief>"\n' +
        'Example: tsx harness/run.ts "请为创智学院做一套品牌形象设计"',
    )
    process.exit(2)
  }

  await fs.mkdir(HARNESS_ROOT, { recursive: true })

  console.log("[harness] starting OpenCode server (project-local config)…")
  const server = await createOpencodeServer({
    hostname: "127.0.0.1",
    port: 0,
  })
  const client = createOpencodeClient({ baseUrl: server.url })

  try {
    console.log(`[harness] server up at ${server.url}`)
    console.log(`[harness] concurrency=${CONCURRENCY} max_rounds=${MAX_ROUNDS}`)

    const sessionRes = await client.session.create({
      body: { title: `AI Design Harness · ${new Date().toISOString()}` } as never,
    })
    const session = unwrap<{ id: string }>(sessionRes, "session.create")
    console.log(`[harness] session ${session.id} created`)

    const prompt = [
      "Run the AI Design Agent Harness for this brief:",
      brief,
      "",
      "Follow the workflow in your system prompt strictly.",
      "Deliver a curated multi-asset set under outputs/runs/<runId>/final/.",
    ].join("\n")

    console.log("[harness] dispatching to design-primary…")
    const result = await client.session.prompt({
      path: { id: session.id },
      body: {
        agent: "design-primary",
        parts: [{ type: "text", text: prompt }],
      } as never,
    })

    console.log("[harness] primary returned")
    const promptData = unwrap<unknown>(result, "session.prompt")
    if (promptData && typeof promptData === "object") {
      const info = (promptData as { info?: unknown }).info
      if (info !== undefined) {
        console.log("[harness] info:", JSON.stringify(info, null, 2))
      }
    }
  } finally {
    console.log("[harness] shutting down server…")
    try {
      server.close()
    } catch (e) {
      console.warn("[harness] server close error:", (e as Error).message)
    }
  }

  console.log("[harness] done. Check outputs/runs/<runId>/final/00-index.html")
}

main().catch((err: unknown) => {
  console.error("[harness] fatal:", err instanceof Error ? err.stack ?? err.message : err)
  process.exit(1)
})
