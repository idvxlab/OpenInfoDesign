/**
 * run_init — Allocates a runId, scaffolds the working directories and writes brief.json.
 *
 * Used exactly once at the start of a /design invocation by design-primary.
 * Returns { runId, runDir, outputDir } so Primary can pass paths to subagents.
 */

import { tool } from "@opencode-ai/plugin"
import fs from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

function resolveHarnessRoot(): string {
  if (process.env.DESIGN_HARNESS_ROOT) return process.env.DESIGN_HARNESS_ROOT
  try {
    const toolDir = path.dirname(fileURLToPath(import.meta.url))
    return path.resolve(toolDir, "../../.design-harness")
  } catch {
    return ".design-harness"
  }
}

function resolveOutputsRoot(): string {
  if (process.env.DESIGN_OUTPUTS_ROOT) return process.env.DESIGN_OUTPUTS_ROOT
  try {
    const toolDir = path.dirname(fileURLToPath(import.meta.url))
    return path.resolve(toolDir, "../../outputs")
  } catch {
    return "outputs"
  }
}

function timeStampId(): string {
  // ISO without colons/dots, stable & sortable: 2026-05-18T22-45-12-345Z
  return new Date().toISOString().replace(/[:.]/g, "-")
}

export default tool({
  description:
    "Initialize a new AI Design Harness run. Allocates a unique runId, creates the working directories and writes brief.json with the user brief and resolved scope.",
  args: {
    brief: tool.schema.string().describe("The verbatim user brief (raw natural-language design request)"),
    resolvedScope: tool.schema
      .string()
      .optional()
      .describe(
        "JSON-stringified object capturing the user's resolved answers to clarifying questions, e.g. {\"mode\":\"extension\",\"focus\":\"posters\",\"tone\":\"academic\",\"language\":\"zh+en\"}",
      ),
    runIdOverride: tool.schema
      .string()
      .optional()
      .describe("Optional explicit runId. If absent, a timestamp-based runId is generated."),
  },
  async execute(args) {
    const HARNESS_ROOT = resolveHarnessRoot()
    const OUTPUTS_ROOT = resolveOutputsRoot()
    const runId = (args.runIdOverride || timeStampId()).replace(/[^A-Za-z0-9._-]/g, "-")
    const runDir = path.join(HARNESS_ROOT, "runs", runId)
    // The final delivery folder lives under a dedicated `runs/` subdirectory
    // so production runs are clearly separated from test artifacts and other
    // top-level entries under outputs/. Test scripts pin DESIGN_OUTPUTS_ROOT
    // to `outputs/_tests/<category>` so their runs/<runId> dirs don't pollute
    // `outputs/runs/`. See README §"Output structure" for the full layout.
    const outputDir = path.join(OUTPUTS_ROOT, "runs", runId)

    // Pre-create every directory the subagents are contractually obliged to
    // write into. Designer expects artifacts/edits/ and artifacts/generated-images/
    // to exist so image_edit and image_generate can drop files without an extra
    // mkdir, and Research expects research/assets/ for the reference library.
    const subDirs = [
      "",
      "research",
      "research/assets",
      "plan",
      "artifacts",
      "artifacts/generated-images",
      "artifacts/edits",
      "review",
    ]
    for (const d of subDirs) {
      await fs.mkdir(path.join(runDir, d), { recursive: true })
    }
    // The final delivery directory lives under outputs/runs/<runId>/final
    // (or, for tests, outputs/_tests/<category>/runs/<runId>/final via the
    // OUTPUTS_ROOT env var). It is intentionally NOT under the .design-harness
    // scratch run dir; export_package writes the content on demand.
    await fs.mkdir(path.join(outputDir, "final"), { recursive: true })

    let resolvedScope: unknown = null
    if (args.resolvedScope && args.resolvedScope.trim().length > 0) {
      try {
        resolvedScope = JSON.parse(args.resolvedScope)
      } catch (e) {
        throw new Error(
          `run_init: resolvedScope is not valid JSON: ${(e as Error).message}`,
        )
      }
    }

    const briefPayload = {
      runId,
      createdAt: new Date().toISOString(),
      brief: args.brief,
      resolvedScope,
      paths: {
        runDir,
        outputDir,
        researchDir: path.join(runDir, "research"),
        researchAssetsDir: path.join(runDir, "research", "assets"),
        planDir: path.join(runDir, "plan"),
        artifactsDir: path.join(runDir, "artifacts"),
        generatedImagesDir: path.join(runDir, "artifacts", "generated-images"),
        editsDir: path.join(runDir, "artifacts", "edits"),
        reviewDir: path.join(runDir, "review"),
        finalDir: path.join(outputDir, "final"),
        bus: path.join(runDir, "bus.jsonl"),
      },
    }
    await fs.writeFile(
      path.join(runDir, "brief.json"),
      JSON.stringify(briefPayload, null, 2),
      "utf8",
    )

    // Touch the bus so subsequent reads never 404
    await fs.appendFile(path.join(runDir, "bus.jsonl"), "", "utf8")

    return JSON.stringify(
      {
        ok: true,
        runId,
        runDir,
        outputDir,
        paths: briefPayload.paths,
      },
      null,
      2,
    )
  },
})
