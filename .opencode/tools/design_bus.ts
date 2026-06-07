/**
 * design_bus — Typed JSONL blackboard for the AI Design Agent Harness.
 *
 * Exports two tools:
 *   design_bus_post  — append a structured message to .design-harness/runs/<runId>/bus.jsonl
 *   design_bus_read  — read messages, filtered by recipient / type / round / since
 *
 * Design notes
 * ------------
 * 1. JSONL is append-only and crash-safe; partial writes never corrupt prior messages.
 * 2. Every message gets a server-stamped `ts` and `messageId` so agents cannot forge ordering.
 * 3. Recipients use canonical agent names (design-research / design-planner / design-designer /
 *    design-critic / design-primary / all). The reader filters by recipient with fall-through
 *    for "all" so broadcast messages are seen by everyone.
 * 4. The reader is read-only — it never mutates the bus, which lets agents call it freely
 *    without race conditions.
 */

import { tool } from "@opencode-ai/plugin"
import fs from "node:fs/promises"
import path from "node:path"
import { randomUUID } from "node:crypto"

const SENDER_AGENTS = [
  "design-primary",
  "design-research",
  "design-planner",
  "design-designer",
  "design-critic",
] as const

const RECIPIENT_AGENTS = [...SENDER_AGENTS, "all"] as const

type SenderName = (typeof SENDER_AGENTS)[number]
type RecipientName = (typeof RECIPIENT_AGENTS)[number]

const CANONICAL_TYPES = new Set([
  "kickoff",
  "research_done",
  "research_followup",
  "plan_done",
  "plan_clarification",
  "plan_amendment",
  "design_done",
  "critique_pass",
  "critique_fail",
  "revision_request",
  "status",
])

const CANONICAL_PHASES = new Set([
  "INTAKE",
  "CLARIFY",
  "RESEARCH",
  "PLAN",
  "DESIGN",
  "CRITIQUE",
  "REVISE",
  "PACKAGE",
  "REPORT",
])

async function busPath(runDir: string): Promise<string> {
  await fs.mkdir(runDir, { recursive: true })
  return path.join(runDir, "bus.jsonl")
}

function assertSender(name: string): SenderName {
  if (!SENDER_AGENTS.includes(name as SenderName)) {
    throw new Error(
      `design_bus: invalid from="${name}". 'from' must be one of: ${SENDER_AGENTS.join(", ")}. 'all' is reserved for the recipient field.`,
    )
  }
  return name as SenderName
}

function assertRecipient(name: string): RecipientName {
  if (!RECIPIENT_AGENTS.includes(name as RecipientName)) {
    throw new Error(
      `design_bus: invalid to="${name}". Must be one of: ${RECIPIENT_AGENTS.join(", ")}`,
    )
  }
  return name as RecipientName
}

export const post = tool({
  description:
    "Post a structured message onto the design harness JSONL bus for the given runId. " +
    "Messages are append-only; ts and messageId are server-stamped. " +
    "Use the canonical message types: kickoff, research_done, research_followup, plan_done, plan_clarification, plan_amendment, design_done, critique_pass, critique_fail, revision_request, status.",
  args: {
    runId: tool.schema.string().describe("The harness run identifier"),
    runDir: tool.schema
      .string()
      .describe(
        "Absolute path to the run directory (paths.runDir from run_init response). " +
        "Messages are appended to <runDir>/bus.jsonl.",
      ),
    from: tool.schema
      .string()
      .describe(
        "Sender agent name. Must be one of: design-primary, design-research, design-planner, design-designer, design-critic. 'all' is NOT a valid sender.",
      ),
    to: tool.schema
      .string()
      .describe("Recipient agent name, or 'all' for broadcast"),
    type: tool.schema
      .string()
      .describe(
        "Message type. Canonical: kickoff | research_done | research_followup | plan_done | plan_clarification | plan_amendment | design_done | critique_pass | critique_fail | revision_request | status. Non-canonical types are accepted but flagged as warnings.",
      ),
    phase: tool.schema
      .string()
      .optional()
      .describe(
        "Workflow phase the sender is in. One of: INTAKE | CLARIFY | RESEARCH | PLAN | DESIGN | CRITIQUE | REVISE | PACKAGE | REPORT.",
      ),
    summary: tool.schema.string().describe("One-line human summary"),
    severity: tool.schema
      .string()
      .optional()
      .describe("low | medium | high | critical (default: low)"),
    round: tool.schema
      .number()
      .optional()
      .describe("Iteration round (1-indexed). Defaults to 1."),
    artifactRefs: tool.schema
      .array(tool.schema.string())
      .optional()
      .describe("Relative paths (under the run dir) of artifacts referenced by this message"),
    requestedAction: tool.schema
      .string()
      .optional()
      .describe("What the recipient is expected to do next"),
    patchList: tool.schema
      .string()
      .optional()
      .describe(
        "Optional JSON-stringified array of {id, artifact, severity, issue, fix}. Used by critique_fail / revision_request messages to embed the patch list directly in the bus.",
      ),
    payload: tool.schema
      .string()
      .optional()
      .describe("Optional JSON-stringified extra payload for structured data"),
    replyTo: tool.schema
      .string()
      .optional()
      .describe("messageId this message replies to, if any"),
  },
  async execute(args) {
    const from = assertSender(args.from)
    const to = assertRecipient(args.to)
    const sev = args.severity ?? "low"
    if (!["low", "medium", "high", "critical"].includes(sev)) {
      throw new Error(`design_bus: invalid severity "${sev}"`)
    }

    const warnings: string[] = []
    if (!CANONICAL_TYPES.has(args.type)) {
      warnings.push(
        `type "${args.type}" is not canonical. Canonical: ${[...CANONICAL_TYPES].join(", ")}`,
      )
    }
    if (args.phase && !CANONICAL_PHASES.has(args.phase)) {
      warnings.push(
        `phase "${args.phase}" is not canonical. Canonical: ${[...CANONICAL_PHASES].join(", ")}`,
      )
    }

    const parsePayload = (raw: string | undefined, field: string): unknown => {
      if (!raw || raw.trim().length === 0) return null
      try {
        return JSON.parse(raw)
      } catch (e) {
        throw new Error(
          `design_bus: ${field} is not valid JSON: ${(e as Error).message}`,
        )
      }
    }
    const parsedPayload = parsePayload(args.payload, "payload")
    const parsedPatchList = parsePayload(args.patchList, "patchList")
    if (parsedPatchList !== null && !Array.isArray(parsedPatchList)) {
      throw new Error(`design_bus: patchList must be a JSON array`)
    }

    const file = await busPath(args.runDir)
    const record = {
      messageId: randomUUID(),
      runId: args.runId,
      ts: new Date().toISOString(),
      from,
      to,
      type: args.type,
      phase: args.phase ?? null,
      severity: sev,
      round: args.round ?? 1,
      summary: args.summary,
      artifactRefs: args.artifactRefs ?? [],
      requestedAction: args.requestedAction ?? "",
      patchList: parsedPatchList,
      replyTo: args.replyTo ?? null,
      payload: parsedPayload,
    }

    await fs.appendFile(file, JSON.stringify(record) + "\n", "utf8")
    return JSON.stringify(
      {
        ok: true,
        messageId: record.messageId,
        file,
        ts: record.ts,
        warnings,
      },
      null,
      2,
    )
  },
})

export const read = tool({
  description:
    "Read messages from the design harness JSONL bus for the given runId. " +
    "Supports filtering by recipient (agent), type, minRound, and sinceMessageId.",
  args: {
    runId: tool.schema.string(),
    runDir: tool.schema
      .string()
      .describe(
        "Absolute path to the run directory (paths.runDir from run_init response). " +
        "Messages are read from <runDir>/bus.jsonl.",
      ),
    agent: tool.schema
      .string()
      .describe(
        "Agent reading the bus; messages addressed to this agent or to 'all' are returned",
      ),
    type: tool.schema
      .string()
      .optional()
      .describe("Optional message-type filter (exact match)"),
    minRound: tool.schema
      .number()
      .optional()
      .describe("Only return messages with round >= this value"),
    sinceMessageId: tool.schema
      .string()
      .optional()
      .describe("Return only messages strictly after this messageId"),
    includeAll: tool.schema
      .boolean()
      .optional()
      .describe(
        "If true, ignore the agent filter and return every message (use sparingly).",
      ),
    limit: tool.schema
      .number()
      .optional()
      .describe("Maximum messages to return (default 200, hard cap 1000)"),
  },
  async execute(args) {
    const file = path.join(args.runDir, "bus.jsonl")
    assertRecipient(args.agent)
    let raw: string
    try {
      raw = await fs.readFile(file, "utf8")
    } catch {
      return JSON.stringify({ ok: true, runId: args.runId, count: 0, messages: [] }, null, 2)
    }
    const lines = raw.split("\n").filter((l) => l.trim().length > 0)
    const all = lines
      .map((l) => {
        try {
          return JSON.parse(l)
        } catch {
          return null
        }
      })
      .filter((x): x is Record<string, unknown> => x !== null)

    let cutoffPassed = !args.sinceMessageId
    const filtered = all.filter((m) => {
      if (!cutoffPassed) {
        if (m.messageId === args.sinceMessageId) {
          cutoffPassed = true
        }
        return false
      }
      if (!args.includeAll) {
        if (m.to !== args.agent && m.to !== "all") return false
      }
      if (args.type && m.type !== args.type) return false
      if (typeof args.minRound === "number" && typeof m.round === "number" && m.round < args.minRound)
        return false
      return true
    })

    const cap = Math.min(args.limit ?? 200, 1000)
    const messages = filtered.slice(-cap)
    return JSON.stringify(
      { ok: true, runId: args.runId, count: messages.length, messages },
      null,
      2,
    )
  },
})
