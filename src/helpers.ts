/**
 * Task Extension — Pure helper functions.
 *
 * No side effects, no ExtensionAPI dependency. All functions here are
 * unit-testable with node:assert/strict.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, dirname, basename, resolve } from "node:path";
import {
  parseToolList,
  resolveAgentToolAllowlist,
} from "./agent-tools.js";
import { parseMergedDisallowedTools } from "./policy.js";
import { requiresReviewHandoff } from "./task-control.js";
import {
  TASK_BACKGROUND_RECEIPT_GUIDANCE,
  TASK_TIMEOUT_MS,
} from "./constants.js";
import type { PiThinkingLevel } from "./thinking.js";
import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  buildPiArgv,
  type ChildRuntime,
  type PiPromptLaunchOptions,
} from "./subagent/buildArgv.js";


function parseMarkdownFrontmatter(content: string): {
  frontmatter: Record<string, string>;
  body: string;
} {
  // Git checkouts on Windows may provide CRLF agent files; parse the same
  // frontmatter contract regardless of checkout line endings.
  const normalizedContent = content.replace(/\r\n/g, "\n");
  if (!normalizedContent.startsWith("---\n")) {
    return { frontmatter: {}, body: content };
  }

  const end = normalizedContent.indexOf("\n---", 4);
  if (end === -1) return { frontmatter: {}, body: content };

  const raw = normalizedContent.slice(4, end).trim();
  const body = normalizedContent.slice(end + "\n---".length).replace(/^\n/, "");
  const frontmatter: Record<string, string> = {};
  let currentKey: string | undefined;

  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("- ") && currentKey) {
      const item = trimmed.slice(2).trim();
      if (item) {
        frontmatter[currentKey] = frontmatter[currentKey]
          ? `${frontmatter[currentKey]}, ${item}`
          : item;
      }
      continue;
    }

    const idx = line.indexOf(":");
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim();
    if (key) {
      frontmatter[key] = value;
      currentKey = key;
    }
  }

  return { frontmatter, body };
}

// ─── Types ────────────────────────────────────────────────────────────────────

export interface AgentModelSpec {
  model: string;
  thinking?: string;
}

export interface AgentConfig {
  name: string;
  description: string;
  model?: string;
  /** Configured models from frontmatter `models:`; primary is `model ?? models[0]`. */
  models?: string[];
  thinking?: string;
  /** Resolved model specifications including per-model thinking levels. */
  modelSpecs?: AgentModelSpec[];
  /** Optional Fast Mode default from frontmatter `fast:`. */
  fast?: boolean;
  /** Soft turn limit from frontmatter `max_turns:`; undefined = unlimited. */
  maxTurns?: number;
  /**
   * Per-task wall-clock ceiling from frontmatter `timeout_minutes:`; undefined
   * = the global `PI_TASK_HARD_TIMEOUT_MINUTES` ceiling. A per-call
   * `timeout_minutes` task parameter overrides it.
   */
  timeoutMinutes?: number;
  /**
   * Provider/transient failure retries from frontmatter `max_retries:`;
   * undefined/0 = never retry. Each retry is a fresh run of the same task.
   */
  maxRetries?: number;
  /** Skill names from frontmatter `skills:`; resolved to paths before launch. */
  skills?: string[];
  /** Explicit allowlist from frontmatter `tools:` */
  tools?: string | string[];
  disallowedTools?: string[];
  hidden?: boolean;
  proactive?: boolean;
  readonly?: boolean;
  /** Child runtime from frontmatter `runtime:`; undefined = pi CLI. */
  runtime?: ChildRuntime;
  /** Claude Code permission mode from frontmatter `permission_mode:`. */
  permissionMode?: string;
  body: string;
  source: "project" | "user" | "bundled";
  path: string;
}

export interface ParsedResult {
  status: string;
  summary: string;
  findings: string;
  evidence: string;
  files: string;
  caveats: string;
  next_steps: string;
  confidence: string;
  raw: string;
}

export type TaskReportedStatus =
  | "success"
  | "failure"
  | "blocked"
  | "partial"
  | "unknown";

export interface TaskResultAssessment {
  reportedStatus: TaskReportedStatus;
  /** The child's literal status word ("stalled", "done", ...) before normalization. */
  rawStatus: string;
  valid: boolean;
}

export function assessTaskResult(result: ParsedResult): TaskResultAssessment {
  const reportedStatus = isTaskReportedStatus(result.status)
    ? result.status
    : "unknown";
  return {
    reportedStatus,
    rawStatus: result.status || "unknown",
    valid: reportedStatus !== "unknown" && result.summary.length > 0,
  };
}

/** Warning line shown to the parent when the child used a status word outside
 * the canonical vocabulary; empty when nothing was misreported. */
export function unrecognizedStatusWarning(assessment: TaskResultAssessment): string {
  if (assessment.reportedStatus !== "unknown" || assessment.rawStatus === "unknown") {
    return "";
  }
  return `Child reported status "${assessment.rawStatus}" (expected success | failure | blocked | partial); result treated as unstructured.`;
}

/** Model-visible result text: the parsed summary, prefixed with the
 * unrecognized-status warning so the child's own words reach the parent. */
export function taskResultContentText(
  parsed: ParsedResult,
  assessment: TaskResultAssessment,
): string {
  const warning = unrecognizedStatusWarning(assessment);
  return warning ? `${warning}\n\n${parsed.summary}` : parsed.summary;
}

/** Structured envelope summary for tool-result details. */
export function structuredResultPayload(assessment: TaskResultAssessment): {
  status: TaskReportedStatus;
  raw_status: string;
  valid: boolean;
} {
  return {
    status: assessment.reportedStatus,
    raw_status: assessment.rawStatus,
    valid: assessment.valid,
  };
}

function isTaskReportedStatus(status: string): status is TaskReportedStatus {
  return (
    status === "success" ||
    status === "failure" ||
    status === "blocked" ||
    status === "partial" ||
    status === "unknown"
  );
}

/** A single tool call extracted from a subagent session JSONL. */
export interface ToolCallRecord {
  /** Tool name (e.g. "websearch", "read", "bash") */
  name: string;
  /** Short, human-readable summary of the call's primary argument */
  detail: string;
  /** "done" if a matching toolResult was seen, "error" if isError, "in_progress" otherwise */
  status: "done" | "error" | "in_progress";
  /** Entry id of the toolCall block (used for stable sorting/debug) */
  id: string;
}

// ─── Constants ───────────────────────────────────────────────────────────────

export const TASK_BACKGROUND_DEFAULT = true;

export const TASK_PROMPT_INSTRUCTIONS = `Your final assistant message IS the result the parent agent will read.

End with a concise, self-contained plain-text or Markdown report. Start with one of these lines: "Status: success", "Status: failure", "Status: blocked", or "Status: partial". Then put the outcome first and include the reasoning, evidence, files, checks, caveats, and next steps that matter. Never end without a report; if the task cannot be completed, return Status: blocked with exactly what is missing. Do not emit an XML or JSON wrapper. Do not write a RESULT.md file — the parent reads your final assistant message from the session JSONL, not from any file.`;

/**
 * The model-facing tool description.
 *
 * Capability only: what the tool does, what it is not for, and the roster.
 * The handoff contract lives in the schema, where Pi validates it, and routing
 * policy belongs to the host's own system prompt — this description used to
 * restate both, and paid for them on every turn.
 */
export const TASK_TOOL_DESCRIPTION = `Delegate multistep work to a specialist with fresh context. The prompt is the complete handoff; referenced files are evidence, not a handoff.

Not for: no matching agent.

Summarize the child result for the user; verify writer changes. Parallelize independent tasks; don't duplicate work. Background by default; background false waits inline. Results arrive automatically: do not poll tasks or session files. Read the task skill for detailed handoffs and examples when available.`;

/** @deprecated Import from ./agent-tools.js */
export { ALL_TOOL_NAMES } from "./agent-tools.js";

// Cached regex patterns for backwards-compatible XML result parsing.
// New tasks use plain-text/Markdown final reports instead.
const STATUS_RE = /<status>([\s\S]*?)<\/status>/i;
const DEFAULT_DISALLOWED_TOOLS = ["xai_web_search", "xai_generate_text"];
const SUMMARY_RE = /<summary>([\s\S]*?)<\/summary>/i;
const FINDINGS_RE = /<findings>([\s\S]*?)<\/findings>/i;
const EVIDENCE_RE = /<evidence>([\s\S]*?)<\/evidence>/i;
const FILES_RE = /<files>([\s\S]*?)<\/files>/i;
const CAVEATS_RE = /<caveats>([\s\S]*?)<\/caveats>/i;
const NEXT_STEPS_RE = /<next_steps>([\s\S]*?)<\/next_steps>/i;
const CONFIDENCE_RE = /<confidence>([\s\S]*?)<\/confidence>/i;
const SOURCES_RE = /<sources>([\s\S]*?)<\/sources>/i;
const BLOCKERS_RE = /<blockers>([\s\S]*?)<\/blockers>/i;
const CHECKS_RE = /<checks>([\s\S]*?)<\/checks>/i;
const DECISIONS_RE = /<decisions>([\s\S]*?)<\/decisions>/i;
const PLAIN_STATUS_RE = /^\s*(?:[#>*-]\s*)*\**\s*(?:status|outcome)\s*(?:\**\s*:\s*|\s*:\s*\**\s*)(success|failure|blocked|partial)\b/im;

// ─── Result Parsing ──────────────────────────────────────────────────────────

export function extractTag(raw: string, re: RegExp): string {
  const m = raw.match(re);
  return m ? m[1].trim() : "";
}

function joinParsedSections(...parts: string[]): string {
  return parts.map((p) => p.trim()).filter(Boolean).join("\n\n");
}

function hasStructuredResultTags(raw: string): boolean {
  const tags = [
    STATUS_RE,
    SUMMARY_RE,
    FINDINGS_RE,
    EVIDENCE_RE,
    FILES_RE,
    CAVEATS_RE,
    NEXT_STEPS_RE,
    SOURCES_RE,
    BLOCKERS_RE,
    CHECKS_RE,
    DECISIONS_RE,
  ];
  return tags.some((re) => extractTag(raw, re).length > 0);
}

function extractPlainStatus(raw: string): string {
  return raw.match(PLAIN_STATUS_RE)?.[1]?.toLowerCase() ?? "unknown";
}

/**
 * Parse legacy XML result envelopes and current plain-text/Markdown reports.
 * The function name is retained because older child sessions still emit XML.
 * Plain reports stay intact so the parent can read the child's full reasoning
 * instead of receiving an arbitrary summary prefix.
 */
export function parseResultXml(raw: string): ParsedResult {
  const status = extractTag(raw, STATUS_RE);
  const trimmed = raw.trim();

  // A plain report may quote an XML tag while discussing legacy output. Only
  // treat tags as a result envelope when the report itself starts with XML.
  if (!hasStructuredResultTags(raw) || !trimmed.startsWith("<")) {
    return {
      status: extractPlainStatus(raw),
      summary: raw.trim(),
      findings: "",
      evidence: "",
      files: "",
      caveats: "",
      next_steps: "",
      confidence: "",
      raw,
    };
  }

  const confidence = extractTag(raw, CONFIDENCE_RE);
  const findings = joinParsedSections(
    extractTag(raw, FINDINGS_RE),
    extractTag(raw, DECISIONS_RE),
  );
  const evidence = joinParsedSections(
    extractTag(raw, EVIDENCE_RE),
    extractTag(raw, SOURCES_RE),
  );
  const caveats = joinParsedSections(
    extractTag(raw, CAVEATS_RE),
    extractTag(raw, BLOCKERS_RE),
  );
  const next_steps = joinParsedSections(
    extractTag(raw, NEXT_STEPS_RE),
    extractTag(raw, CHECKS_RE),
  );

  return {
    status: status || "unknown",
    summary: extractTag(raw, SUMMARY_RE) || "",
    findings,
    evidence,
    files: extractTag(raw, FILES_RE) || "",
    caveats,
    next_steps,
    confidence: confidence || "",
    raw,
  };
}

export interface ComparisonRunResult {
  model: string;
  taskId: string;
  status: TaskReportedStatus;
  rawStatus: string;
  summary: string;
  findings: string;
  evidence: string;
  files: string;
  caveats: string;
  nextSteps: string;
  toolUses: number;
  durationMs: number;
  sessionPath?: string;
  error?: string;
}

export interface ComparisonReportOptions {
  agentType: string;
  description: string;
  runs: [ComparisonRunResult, ComparisonRunResult];
}

export function formatComparisonReport(options: ComparisonReportOptions): string {
  const [a, b] = options.runs;
  const MAX_SECTION_CHARS = 3_500;
  const MAX_MODEL_CARD_CHARS = 11_000;
  const MAX_METADATA_CHARS = 512;
  const MAX_DESCRIPTION_CHARS = 2_000;
  const MAX_TOTAL_REPORT_CHARS = 24_000;
  const REPORT_TRUNCATION_MARKER = "\n\n... (comparison report truncated to size budget)";
  const MODEL_TRUNCATION_MARKER = "\n... (model output truncated)";

  function truncateText(text: string, maxChars: number, marker: string): string {
    if (text.length <= maxChars) return text;
    if (maxChars <= marker.length) return marker.slice(0, maxChars);
    return text.slice(0, maxChars - marker.length) + marker;
  }

  function formatSection(label: string, content: string): string {
    const trimmed = content.trim();
    if (!trimmed) return "";
    return `\n**${label}:**\n${truncateText(trimmed, MAX_SECTION_CHARS, "\n... (truncated)")}\n`;
  }

  function formatModelCard(
    label: string,
    run: ComparisonRunResult,
    maxChars: number,
  ): string {
    const model = truncateText(run.model, MAX_METADATA_CHARS, "…");
    const taskId = truncateText(run.taskId, MAX_METADATA_CHARS, "…");
    const errorBlock = run.error ? `\n**Error:** ${run.error}\n` : "";
    const summaryBlock = run.summary ? `\n**Summary:** ${run.summary}\n` : "";
    const card = `### ${label} (\`${model}\`)
*Status:* \`${run.status}\` | *Duration:* ${formatMs(run.durationMs)} | *Tool uses:* ${run.toolUses} | *Task:* \`${taskId}\`
${errorBlock}${summaryBlock}${formatSection("Findings", run.findings)}${formatSection("Evidence", run.evidence)}${formatSection("Files", run.files)}${formatSection("Caveats", run.caveats)}${formatSection("Next steps", run.nextSteps)}`.trim();
    return truncateText(card, maxChars, MODEL_TRUNCATION_MARKER);
  }

  const agentType = truncateText(options.agentType.trim(), MAX_METADATA_CHARS, "…");
  const description = truncateText(
    options.description.trim(),
    MAX_DESCRIPTION_CHARS,
    "\n... (description truncated)",
  );
  const descLine = description ? `\n**Task:** ${description}\n` : "\n";
  const modelA = truncateText(a.model, MAX_METADATA_CHARS, "…");
  const modelB = truncateText(b.model, MAX_METADATA_CHARS, "…");
  const taskA = truncateText(a.taskId, MAX_METADATA_CHARS, "…");
  const taskB = truncateText(b.taskId, MAX_METADATA_CHARS, "…");
  const prefix = `# Subagent Model Comparison: ${agentType}${descLine}
| Metric | Model A: \`${modelA}\` | Model B: \`${modelB}\` |
| --- | --- | --- |
| **Status** | \`${a.status}\` | \`${b.status}\` |
| **Duration** | ${formatMs(a.durationMs)} | ${formatMs(b.durationMs)} |
| **Tool uses** | ${a.toolUses} | ${b.toolUses} |
| **Task ID** | \`${taskA}\` | \`${taskB}\` |

---

`;
  const separator = "\n\n---\n\n";
  const suffix = "\n";
  const reserved = prefix.length + separator.length + suffix.length + REPORT_TRUNCATION_MARKER.length;
  const cardBudget = Math.max(
    0,
    Math.min(MAX_MODEL_CARD_CHARS, Math.floor((MAX_TOTAL_REPORT_CHARS - reserved) / 2)),
  );
  const report = `${prefix}${formatModelCard("Model A", a, cardBudget)}${separator}${formatModelCard("Model B", b, cardBudget)}${suffix}`;

  if (report.length > MAX_TOTAL_REPORT_CHARS) {
    return truncateText(report, MAX_TOTAL_REPORT_CHARS, REPORT_TRUNCATION_MARKER);
  }
  return report;
}

export type TaskStateName = "running" | "done" | "failed" | "cancelled" | "timeout";

/**
 * One line the model reads before a task's text, so a receipt, a result, and a
 * completion notice all state the task's outcome the same way, whatever the
 * backend wording that follows. `details` carries the same state for tools.
 */
export function taskStateLine(id: string, state: TaskStateName): string {
  return `<task id="${id}" state="${state}"/>`;
}

/**
 * Model-visible recovery pointer appended to a task result. `resumable` is
 * false for tasks that cannot reopen a prior session (SDK, Claude Code), so
 * the pointer never promises a resume that will not happen.
 */
export function formatTaskIdPointer(
  { id, resumable }: { id: string; resumable: boolean },
): string {
  return resumable
    ? `Task ID: ${id} — pass as task_id to resume this session.`
    : `Task ID: ${id} — session resume is unavailable for this task; the id identifies the durable record.`;
}

export function buildTaskEnvelope(
  parsed: ParsedResult,
  meta: {
    agent_type: string;
    description: string;
    tool_uses: number;
    duration_ms: number;
    background: boolean;
    /** Durable task id and whether this task can reopen its session. */
    task?: { id: string; resumable: boolean };
  },
): { content: Array<{ type: "text"; text: string }>; details: Record<string, unknown> } {
  const assessment = assessTaskResult(parsed);
  const resultText = taskResultContentText(parsed, assessment);
  const text = meta.task
    ? `${resultText}\n\n${formatTaskIdPointer(meta.task)}`
    : resultText;
  return {
    content: [{ type: "text", text }],
    details: {
      ...(meta.task ? { task_id: meta.task.id } : {}),
      agent_type: meta.agent_type,
      description: meta.description,
      tool_uses: meta.tool_uses,
      duration_ms: meta.duration_ms,
      background: meta.background,
      status: assessment.reportedStatus,
      raw_status: assessment.rawStatus,
      result_valid: assessment.valid,
      summary: parsed.summary,
      findings: parsed.findings,
      evidence: parsed.evidence,
      files: parsed.files,
      caveats: parsed.caveats,
      next_steps: parsed.next_steps,
      structured_result: structuredResultPayload(assessment),
    },
  };
}

// ─── Formatting ──────────────────────────────────────────────────────────────

export function formatMs(ms: number): string {
  if (ms >= 60_000)
    return `${Math.floor(ms / 60_000)}m ${Math.floor((ms % 60_000) / 1_000)}s`;
  if (ms >= 1_000) return `${(ms / 1_000).toFixed(1)}s`;
  return `${ms}ms`;
}

export function parseIdTimestamp(id: string): number {
  try {
    const ts36 = id.split("-")[0];
    if (ts36) return parseInt(ts36, 36);
  } catch {
    /* fall through */
  }
  return Date.now();
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

export type TmuxSplitDirection = "-h" | "-v";

export function chooseTmuxSplitDirection(
  paneWidth: number,
  paneHeight: number,
  configuredMode?: string,
): TmuxSplitDirection {
  const mode = configuredMode?.trim().toLowerCase();
  if (mode === "horizontal") return "-h";
  if (mode === "vertical") return "-v";

  const hasGeometry =
    Number.isFinite(paneWidth) &&
    Number.isFinite(paneHeight) &&
    paneWidth > 0 &&
    paneHeight > 0;
  if (!hasGeometry) return "-v";
  return paneWidth >= 2 * paneHeight ? "-h" : "-v";
}

export type CompletionDelivery = "steer" | "followUp" | "nextTurn";

/**
 * Resolve how background task-completion results reach the parent (issue #15):
 * - `followUp` (default): always forces a new model turn per completed task,
 *   so autonomous completion cannot interrupt the parent's current reasoning.
 * - `steer`: explicit opt-in; while the parent is streaming, the result is
 *   injected into the current turn mid-work — no extra turn. While idle, the
 *   trigger fires so autonomous runs react. The completion reaches the model
 *   as a user-role message mid-turn, not at a natural stopping point.
 * - `nextTurn`: queues the result and delivers it with the next user prompt.
 *   A queued result is held in memory only and is lost if the session ends
 *   before the next prompt; the durable task-session history retains its
 *   recovery pointer.
 * Unset, empty, or unrecognized values fall back to `followUp`.
 */
export function resolveCompletionDelivery(
  configured?: string,
): CompletionDelivery {
  const mode = configured?.trim().toLowerCase();
  if (mode === "nextturn") return "nextTurn";
  if (mode === "followup") return "followUp";
  if (mode === "steer") return "steer";
  return "followUp";
}

/**
 * Payload of a task-session link.
 *
 * The parent's own tool-call id lets the ACP adapter attach the child session to
 * the right `task` call as soon as the child exists; parallel `task` calls stay
 * unambiguous. A child session is omitted when its transcript never appeared, so a
 * run that failed before writing one still reports its task identity.
 */
export function buildAcpTaskSessionData(
  taskId: string,
  sessionId?: string,
  piToolCallId?: string,
) {
  return {
    task_id: taskId,
    ...(sessionId ? { session_id: sessionId } : {}),
    ...(piToolCallId ? { pi_tool_call_id: piToolCallId } : {}),
  } as const;
}

/**
 * Send options for background task-completion notifications. `triggerTurn`
 * stays true so an idle parent still gets a turn; while streaming, Pi routes
 * by `deliverAs` — `steer` folds into the current turn, `followUp` queues a
 * follow-up turn. Pi ignores `triggerTurn` for queued `nextTurn` delivery.
 */
export function completionDeliveryOptions(configured?: string): {
  triggerTurn: boolean;
  deliverAs: CompletionDelivery;
} {
  return { triggerTurn: true, deliverAs: resolveCompletionDelivery(configured) };
}

export function buildTmuxSplitWindowArgs(
  cwd: string,
  command: string,
  direction: TmuxSplitDirection = "-h",
  targetPane?: string | null,
): string[] {
  const args = [
    "split-window",
    direction,
    "-d",
    "-P",
    "-F",
    "#{pane_id}",
  ];
  if (targetPane) args.push("-t", targetPane);
  args.push("-c", cwd, command);
  return args;
}

export interface BackgroundReceiptInput {
  taskId: string;
  agentType: string;
  sessionPath: string;
  backend?: "sdk" | "tmux" | "herdr";
  backendReason?: string;
}

export function formatBackgroundReceipt(input: BackgroundReceiptInput): string {
  return [
    taskStateLine(input.taskId, "running"),
    `⎿ Started task ${input.taskId} with ${input.agentType}.`,
    ...(input.backend ? [`  Backend: ${input.backend}${input.backendReason ? ` (${input.backendReason})` : ""}`] : []),
    `  Subagent sessions: ${input.sessionPath}`,
    `  ${TASK_BACKGROUND_RECEIPT_GUIDANCE}`,
  ].join("\n");
}

// ─── Agent Discovery ─────────────────────────────────────────────────────────

export function findPiDir(cwd: string): string | null {
  let current = resolve(cwd);
  while (true) {
    if (basename(current) === ".pi") {
      const parent = dirname(current);
      if (parent === current) return current;
      current = parent;
      continue;
    }
    if (existsSync(join(current, ".pi"))) return join(current, ".pi");
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function getGlobalAgentDir(): string {
  const home = process.env.HOME || process.env.USERPROFILE || "";
  return join(home, ".pi", "agent", "agents");
}

export function loadAgentsFromDir(
  dir: string,
  source: "project" | "user" | "bundled",
): AgentConfig[] {
  const agents: AgentConfig[] = [];
  if (!existsSync(dir)) return agents;

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.name.endsWith(".md")) continue;
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;

    const filePath = join(dir, entry.name);
    let content: string;
    try {
      content = readFileSync(filePath, "utf-8");
    } catch {
      continue;
    }

    const { frontmatter, body } = parseMarkdownFrontmatter(content);
    if (!frontmatter.description) continue;

    const name = basename(entry.name, ".md");
    const disallowedRaw = frontmatter.disallowed_tools as
      | string
      | string[]
      | undefined;
    const hidden = parseBool(frontmatter.hidden);
    const proactive = parseBool(frontmatter.proactive);
    const readonly = parseBool(frontmatter.readonly);
    const fast = parseBool(frontmatter.fast);
    const runtimeRaw = frontmatter.runtime?.trim().toLowerCase();
    // `model: claude-code/<model>` implies the claude runtime — one line
    // instead of separate runtime/model frontmatter fields.
    const rawModel = frontmatter.model?.trim();
    const runtime: ChildRuntime | undefined =
      runtimeRaw === "claude"
        ? "claude"
        : runtimeRaw
          ? undefined
          : rawModel?.toLowerCase().startsWith("claude-code/")
            ? "claude"
            : undefined;
    // bypassPermissions is the unattended-completion default for claude
    // children; permission_mode: overrides it for stricter setups.
    const permissionMode =
      frontmatter.permission_mode?.trim() ||
      (runtime === "claude" ? "bypassPermissions" : undefined);
    // Always-on xAI disallow list — these tools are never useful for
    // task subagents and risk leaking provider-specific behavior. Claude
    // runtime agents skip the provider-specific defaults: those names cannot
    // map to Claude Code built-ins and would make resolveClaudeToolPolicy
    // reject agents the user never restricted. User-declared disallowed_tools
    // and readonly denies still apply on both runtimes.
    const userDisallowed = parseToolList(disallowedRaw);
    const readonlyDeny = readonly ? READONLY_TOOL_DENY : [];
    const maxTurns = parsePositiveInt(frontmatter.max_turns);
    // Per-task wall-clock ceiling and retry allowance. Both are opt-in
    // frontmatter settings: `parsePositiveInt` keeps a malformed value from
    // silently disabling the global ceiling or enabling retries.
    const timeoutMinutes = parsePositiveInt(frontmatter.timeout_minutes);
    const maxRetries = parsePositiveInt(frontmatter.max_retries);
    const merged =
      runtime === "claude"
        ? [...new Set([...userDisallowed, ...readonlyDeny])]
        : parseMergedDisallowedTools(
            [
              ...userDisallowed,
              ...DEFAULT_DISALLOWED_TOOLS,
              ...readonlyDeny,
            ].join(","),
          );
    const disallowedTools = merged.length > 0 ? merged : undefined;
    const tools = parseToolList(
      frontmatter.tools as string | string[] | undefined,
    );
    const skills = parseToolList(frontmatter.skills);
    const modelSpecs = parseModelSpecs(
      frontmatter.models as string | string[] | undefined,
      rawModel,
      frontmatter.thinking,
    );
    const models = modelSpecs.length > 0 ? modelSpecs.map((s) => s.model) : undefined;
    const model = modelSpecs[0]?.model;
    const thinking = modelSpecs[0]?.thinking ?? (frontmatter.thinking ? frontmatter.thinking.trim() : undefined);

    agents.push({
      name,
      description: frontmatter.description,
      model,
      models,
      modelSpecs: modelSpecs.length > 0 ? modelSpecs : undefined,
      thinking,
      fast,
      skills: skills.length > 0 ? skills : undefined,
      tools: tools.length > 0 ? tools : undefined,
      disallowedTools,
      hidden,
      proactive,
      readonly,
      runtime,
      permissionMode,
      maxTurns,
      ...(timeoutMinutes !== undefined ? { timeoutMinutes } : {}),
      ...(maxRetries !== undefined ? { maxRetries } : {}),
      body,
      source,
      path: filePath,
    });
  }
  return agents;
}

export function discoverAgents(
  cwd: string,
  bundledAgentDir?: string,
): {
  agents: AgentConfig[];
  piDir: string;
} {
  const piDir = findPiDir(cwd) || join(cwd, ".pi");
  const projectDir = join(piDir, "agents");
  const userDir = getGlobalAgentDir();

  const bundledAgents = bundledAgentDir
    ? loadAgentsFromDir(bundledAgentDir, "bundled")
    : [];
  const userAgents = loadAgentsFromDir(userDir, "user");
  const projectAgents = loadAgentsFromDir(projectDir, "project");

  // Override order: bundled < user < project.
  const agentMap = new Map<string, AgentConfig>();
  for (const a of bundledAgents) agentMap.set(a.name, a);
  for (const a of userAgents) agentMap.set(a.name, a);
  for (const a of projectAgents) agentMap.set(a.name, a);

  return {
    agents: Array.from(agentMap.values()).sort((a, b) =>
      a.name.localeCompare(b.name),
    ),
    piDir,
  };
}

/** Mutating tools denied when `readonly: true`. */
const READONLY_TOOL_DENY = [
  "write",
  "edit",
  "apply_patch",
] as const;

/**
 * Comparison is concurrent and shares the task cwd, so unknown extension tools
 * are denied by default rather than treated as read-only by their names alone.
 */
const COMPARISON_READONLY_TOOLS = new Set([
  "read",
  "grep",
  "find",
  "ls",
  "websearch",
  "codesearch",
  "web_fetch",
  "context7",
  "deepwiki",
  "webclaw_scrape",
  "webclaw_batch",
  "memory-search",
  "vcc_recall",
  "diagnostics",
  "observation",
]);

export function isTaskCompareAllowed(
  agent: AgentConfig,
  effectiveTools?: readonly string[],
): { allowed: true } | { allowed: false; reason: string } {
  const tools = effectiveTools ??
    resolveAgentToolAllowlist({
      tools: agent.tools,
      disallowedTools: agent.disallowedTools,
    });
  const unsafeTools = tools.filter((tool) => !COMPARISON_READONLY_TOOLS.has(tool));
  if (unsafeTools.length === 0) return { allowed: true };

  return {
    allowed: false,
    reason: `Comparison mode (compare: true) requires an effective read-only tool allowlist. Agent "${agent.name}" includes: ${unsafeTools.join(", ")}.`,
  };
}

export function resolveCompareModels(
  agent: AgentConfig,
): { ok: true; models: [string, string] } | { ok: false; reason: string } {
  const models = agent.models ?? (agent.model ? [agent.model] : []);
  if (models.length < 2) {
    return {
      ok: false,
      reason: `Comparison mode requires at least 2 configured models in agent frontmatter "models: [...]". Agent "${agent.name}" has ${models.length === 0 ? "none" : `only 1 ("${models[0]}")`}.`,
    };
  }
  return { ok: true, models: [models[0]!, models[1]!] };
}

export function parseModelSpecs(
  modelsRaw: string | string[] | undefined,
  fallbackModel?: string,
  thinkingRaw?: string | string[] | undefined,
): AgentModelSpec[] {
  const resolved =
    modelsRaw ??
    (fallbackModel?.toLowerCase().startsWith("claude-code/")
      ? fallbackModel.slice("claude-code/".length)
      : fallbackModel);
  const modelEntries = parseModelList(resolved);
  const thinkings = parseToolList(thinkingRaw);

  return modelEntries.map((entry, i) => {
    const parts = entry.split(/\s+/);
    if (parts.length >= 2) {
      return { model: parts[0]!, thinking: parts[1]! };
    }
    return {
      model: entry,
      thinking: thinkings[i] || (thinkings.length === 1 ? thinkings[0] : undefined),
    };
  });
}

export function parseModelList(raw: string | string[] | undefined): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw
      .map((m) => String(m).trim().replace(/^['"]|['"]$/g, ""))
      .filter(Boolean);
  }
  let str = String(raw).trim();
  if (str.startsWith("[") && str.endsWith("]")) {
    str = str.slice(1, -1);
  }
  return str
    .split(",")
    .map((m) => m.trim().replace(/^['"]|['"]$/g, ""))
    .filter(Boolean);
}

export function parseBool(value: unknown): boolean | undefined {
  if (value === true || value === "true" || value === "yes" || value === "1")
    return true;
  if (value === false || value === "false" || value === "no" || value === "0")
    return false;
  return undefined;
}

/**
 * Whether a child runs with the priority service tier.
 *
 * An agent's own frontmatter is the explicit setting, so it wins; the parent's
 * `--fast` flag is the default for every child. `--fast` on the parent reaches
 * children through here, which is why the task tool needs no parameter for it.
 */
export function resolveTaskFastMode(
  agentFast: boolean | undefined,
  sessionFast: boolean,
): boolean {
  return agentFast ?? sessionFast;
}

/** Apply a call-level thinking default without overriding agent frontmatter. */
export function resolveTaskThinking(
  agent: AgentConfig,
  requestedThinking?: PiThinkingLevel,
): AgentConfig {
  if (agent.thinking?.trim() || requestedThinking === undefined) return agent;
  return { ...agent, thinking: requestedThinking };
}

/** Turn limits (issue #19) must be positive integers; anything else is unlimited. */
function parsePositiveInt(value: unknown): number | undefined {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Resolve a per-task wall-clock ceiling to milliseconds. A `timeout_minutes`
 * value (per-call parameter or agent frontmatter) must be a positive finite
 * number; anything else falls back to the global `PI_TASK_HARD_TIMEOUT_MINUTES`
 * ceiling so a typo cannot disable the safety net.
 */
export function resolveTaskTimeoutMs(
  timeoutMinutes: number | undefined,
  globalTimeoutMs: number,
): { timeoutMs: number; timeoutMinutes?: number } {
  if (
    timeoutMinutes === undefined ||
    !Number.isFinite(timeoutMinutes) ||
    timeoutMinutes <= 0
  ) {
    return { timeoutMs: globalTimeoutMs };
  }
  const timeoutMs = timeoutMinutes * 60_000;
  if (!Number.isFinite(timeoutMs)) {
    return { timeoutMs: globalTimeoutMs };
  }
  return { timeoutMs, timeoutMinutes };
}

/**
 * Global default turn limit from `PI_TASK_MAX_TURNS` (issue #19). Used when
 * the agent frontmatter has no `max_turns:`; invalid or absent values mean
 * unlimited (the wall-clock timeout remains the safety net).
 */
export function envTurnLimit(env: NodeJS.ProcessEnv = process.env): number | undefined {
  return parsePositiveInt(env.PI_TASK_MAX_TURNS);
}

/**
 * Wall-clock safety ceiling (issue #28) from
 * `PI_TASK_HARD_TIMEOUT_MINUTES`. Absent, empty, or invalid values keep the
 * 30-minute default; `0` disables the ceiling entirely. Returned in
 * milliseconds, where `Infinity` means "never time out".
 */
export function envHardTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.PI_TASK_HARD_TIMEOUT_MINUTES ?? "").trim();
  if (!raw) return TASK_TIMEOUT_MS;
  const minutes = Number(raw);
  if (!Number.isFinite(minutes) || minutes < 0) return TASK_TIMEOUT_MS;
  return minutes === 0 ? Number.POSITIVE_INFINITY : minutes * 60_000;
}

function isAgentHidden(agent: AgentConfig): boolean {
  return agent.hidden === true;
}

function isAgentProactive(agent: AgentConfig): boolean {
  return agent.proactive === true;
}

function getTaskAgents(agents: AgentConfig[]): AgentConfig[] {
  return agents.filter((a) => !isAgentHidden(a));
}

export type TaskAgentPreflightError = {
  text: string;
  error: string;
};

export function resolveTaskAgentPreflight(
  agents: AgentConfig[],
  agentType: string,
): { ok: true; agent: AgentConfig } | { ok: false; result: TaskAgentPreflightError } {
  const agent = agents.find((a) => a.name === agentType);
  if (agent && isAgentHidden(agent)) {
    return {
      ok: false,
      result: {
        text: `Agent "${agentType}" is hidden and cannot be invoked via the task tool.`,
        error: `Hidden agent: ${agentType}`,
      },
    };
  }
  if (!agent) {
    const list = formatAgentList(getTaskAgents(agents));
    return {
      ok: false,
      result: {
        text: `Unknown agent: "${agentType}".\nAvailable agents:\n${list}`,
        error: `Unknown agent: ${agentType}`,
      },
    };
  }
  return { ok: true, agent };
}

export function buildTaskToolDescription(agents: AgentConfig[]): string {
  const visible = getTaskAgents(agents);
  const proactive = visible.filter(isAgentProactive);
  const proactiveBlock =
    proactive.length > 0
      ? [
          "",
          "PROACTIVE — delegate via task without user @mention when an agent's description matches:",
          ...proactive.map((a) => `- ${a.name}`),
        ].join("\n")
      : "";

  return [
    TASK_TOOL_DESCRIPTION,
    "",
    "Available agents:",
    formatAgentList(visible),
    proactiveBlock,
  ].join("\n");
}

export function formatAgentList(agents: AgentConfig[]): string {
  if (agents.length === 0) return "none available";
  return agents
    .map((a) => {
      const marker = requiresReviewHandoff(a.name)
        ? " [requires parent_context + proposed_changes]"
        : "";
      return `${a.name}: ${stripProactivePrefix(a.description)}${marker}`;
    })
    .join("\n");
}

/** The PROACTIVE block header already marks proactive agents; drop the
 * per-description "PROACTIVE — " / "PROACTIVE - " prefix when rendering the agents list. */
function stripProactivePrefix(description: string): string {
  return description.replace(/^PROACTIVE\s*[-—]\s*/, "");
}

// ─── Sub-agent CLI args ─────────────────────────────────────────────────────

/**
 * Build pi CLI arguments for spawning or resuming a sub-agent session.
 *
 * - Fresh spawn: omit `resume` or pass falsy — `--session` is not included.
     * - Resume: pass `resume=true` with a resolved `resumeSessionRef` —
     *   `--session <ref>` is included so pi continues an existing session.
     */
    export function buildPiArgs(
      agent: AgentConfig,
      sessionName: string,
      sessionDir: string,
      promptContent: string,
      resume?: boolean,
      parentToolNames?: string[],
      taskToolName?: string,
      resumeSessionRef?: string,
      promptLaunch?: PiPromptLaunchOptions,
      skillPaths?: string[],
      fast?: boolean,
      fastExtensionPath?: string,
      requiredExtensions?: string[],
    ): string[] {
      return buildPiArgv({
        agent,
        sessionName,
        sessionDir,
        promptContent,
        resume,
        resumeSessionRef,
        parentToolNames,
        taskToolName,
        promptLaunch,
        skillPaths,
        fast,
        fastExtensionPath,
        requiredExtensions,
      });
    }

    export { buildChildArgs } from "./subagent/buildArgv.js";

    // ─── JSONL Session Helpers ───────────────────────────────────────────────────

    function matchesJsonlSessionName(content: string, sessionName?: string): boolean {
      if (!sessionName) return true;

      for (const rawLine of content.split("\n")) {
        const line = rawLine.trim();
        if (!line) continue;

        try {
          const entry = JSON.parse(line) as {
            type?: string;
            name?: string;
            session_info?: { name?: string };
          };
          if (entry.type === "session_info") {
            return (entry.name ?? entry.session_info?.name) === sessionName;
          }
        } catch {
          // Skip malformed lines
        }
      }

      return false;
    }
    
type JsonlScanCacheEntry<T> = {
  signature: string;
  value: T;
};

const JSONL_SCAN_CACHE_LIMIT = 128;
const countToolUsesCache = new Map<
  string,
  JsonlScanCacheEntry<{ toolUses: number; turns: number }>
>();
const recentToolCallsCache = new Map<
  string,
  JsonlScanCacheEntry<{
    toolUses: number;
    turns: number;
    recent: ToolCallRecord[];
  }>
>();

/**
 * Return a cheap directory fingerprint so repeated polling can reuse a scan
 * while a session's JSONL files are unchanged. A failed stat is not cached:
 * transient filesystem errors must not freeze stale progress in the widget.
 */
function jsonlDirectorySignature(sessionDir: string): string | undefined {
  try {
    if (!existsSync(sessionDir)) return "missing";

    const files = readdirSync(sessionDir)
      .filter((file) => file.endsWith(".jsonl"))
      .sort();
    return files
      .map((file) => {
        const stat = statSync(join(sessionDir, file));
        return `${file}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
      })
      .join("|");
  } catch {
    return undefined;
  }
}

function cachedJsonlScan<T>(
  cache: Map<string, JsonlScanCacheEntry<T>>,
  key: string,
  signature: string | undefined,
  scan: () => T,
): T {
  if (signature !== undefined) {
    const hit = cache.get(key);
    if (hit?.signature === signature) return hit.value;
  }

  const value = scan();
  if (signature !== undefined) {
    if (cache.size >= JSONL_SCAN_CACHE_LIMIT && !cache.has(key)) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, { signature, value });
  }
  return value;
}

/** Count tool uses and turns from pi JSONL session files. */
    export function countToolUses(
      sessionDir: string,
      sessionName?: string,
    ): {
      toolUses: number;
      turns: number;
    } {
      const signature = jsonlDirectorySignature(sessionDir);
      const key = `${sessionDir}\0${sessionName ?? ""}`;
      let scanFailed = false;
      const result = cachedJsonlScan(countToolUsesCache, key, signature, () => {
        let toolUses = 0;
        let turns = 0;

        try {
          if (!existsSync(sessionDir)) return { toolUses, turns };

          const files = readdirSync(sessionDir).filter((f) => f.endsWith(".jsonl"));
          for (const file of files) {
            const content = readFileSync(join(sessionDir, file), "utf-8");
            if (!matchesJsonlSessionName(content, sessionName)) continue;

            for (const rawLine of content.split("\n")) {
              const line = rawLine.trim();
              if (!line) continue;

              try {
                const entry = JSON.parse(line);
                if (
                  entry.type === "message" &&
                  entry.message?.role === "assistant" &&
                  Array.isArray(entry.message.content)
                ) {
                  turns++;
                  for (const block of entry.message.content) {
                    if (block.type === "toolCall") toolUses++;
                  }
                }
              } catch {
                // Skip malformed lines
              }
            }
          }
        } catch {
          // Session dir might not exist or be inaccessible
          scanFailed = true;
        }

        return { toolUses, turns };
      });
      if (scanFailed) countToolUsesCache.delete(key);
      return { ...result };
    }

// ─── JSONL Session Helpers — streaming ───────────────────────────────────────

/**
 * Extract a short, human-readable summary of a tool call's primary argument.
 * Falls back to the first string-valued property for unknown tools.
 */
export function summarizeArgs(toolName: string, args: unknown): string {
  if (!args || typeof args !== "object") return "";
  const a = args as Record<string, unknown>;
  const pick = (...keys: string[]): string => {
    for (const k of keys) {
      const v = a[k];
      if (typeof v === "string" && v.length > 0) return v;
    }
    return "";
  };
  switch (toolName) {
    case "read":
    case "write":
    case "edit":
    case "ls":
      return pick("path", "file_path");
    case "bash":
      return pick("command", "cmd");
    case "grep":
    case "codesearch":
    case "websearch":
      return pick("query", "pattern", "search_term", "glob");
    case "web_fetch":
    case "webclaw_scrape":
    case "lightpanda_markdown":
    case "lightpanda_links":
    case "lightpanda_structuredData":
      return pick("url");
    case "webclaw_batch":
      return Array.isArray(a.urls) ? `${a.urls.length} urls` : pick("urls");
    case "context7":
      return pick("libraryId", "topic", "libraryName");
    case "deepwiki":
      return pick("question", "repo");
    case "find":
      return pick("pattern", "glob");
    default: {
      // Fallback: first non-empty string property
      for (const v of Object.values(a)) {
        if (typeof v === "string" && v.length > 0) return v;
      }
      return "";
    }
  }
}

/**
 * Read the most recent tool calls from a pi JSONL session directory,
 * with each call's status (done / error / in_progress) determined by
 * whether a matching toolResult has been written.
 *
 * Returns total counts plus the last `limit` records in chronological order.
 * Safe against malformed lines and missing fields.
 */
    export function readRecentToolCalls(
      sessionDir: string,
      limit = 12,
      sessionName?: string,
    ): {
      toolUses: number;
      turns: number;
      recent: ToolCallRecord[];
    } {
  const signature = jsonlDirectorySignature(sessionDir);
  const key = `${sessionDir}\0${sessionName ?? ""}\0${limit}`;
  let scanFailed = false;
  const result = cachedJsonlScan(recentToolCallsCache, key, signature, () => {
    let toolUses = 0;
    let turns = 0;
    const calls: Array<{
    name: string;
    detail: string;
    id: string;
    ts: number;
  }> = [];
  const resultsById = new Map<string, { isError: boolean; ts: number }>();

  try {
    if (!existsSync(sessionDir)) return { toolUses, turns, recent: [] };

        const files = readdirSync(sessionDir).filter((f) => f.endsWith(".jsonl"));
        for (const file of files) {
          const content = readFileSync(join(sessionDir, file), "utf-8");
          if (!matchesJsonlSessionName(content, sessionName)) continue;

          for (const rawLine of content.split("\n")) {
        const line = rawLine.trim();
        if (!line) continue;

        let entry: any;
        try {
          entry = JSON.parse(line);
        } catch {
          continue;
        }

        const msg = entry?.message;
        if (!msg || typeof msg !== "object") continue;

        // Collect tool results first so we can match them to tool calls
        if (msg.role === "toolResult") {
          const ts =
            typeof msg.timestamp === "number"
              ? msg.timestamp
              : Date.parse(entry?.timestamp ?? "") || 0;
          if (typeof msg.toolCallId === "string") {
            resultsById.set(msg.toolCallId, {
              isError: Boolean(msg.isError),
              ts,
            });
          }
          continue;
        }

        if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue;

        turns++;
        for (const block of msg.content) {
          if (!block || block.type !== "toolCall") continue;
          toolUses++;
          const id = typeof block.id === "string" ? block.id : "";
          if (!id) continue; // can't match results without an id
          calls.push({
            name: typeof block.name === "string" ? block.name : "tool",
            detail: summarizeArgs(
              typeof block.name === "string" ? block.name : "",
              block.arguments,
            ),
            id,
            ts:
              typeof msg.timestamp === "number"
                ? msg.timestamp
                : Date.parse(entry?.timestamp ?? "") || 0,
          });
        }
      }
    }
  } catch {
    scanFailed = true;
    return { toolUses, turns, recent: [] };
  }

  // Determine status for each call, then take the last `limit` in order
  const ordered = calls.slice().sort((a, b) => a.ts - b.ts);
  const all: ToolCallRecord[] = ordered.map((c) => {
    const r = resultsById.get(c.id);
    if (!r)
      return {
        name: c.name,
        detail: c.detail,
        id: c.id,
        status: "in_progress",
      };
    return {
      name: c.name,
      detail: c.detail,
      id: c.id,
      status: r.isError ? "error" : "done",
    };
  });

    const recent = all.slice(Math.max(0, all.length - limit));
    return { toolUses, turns, recent };
  });
  if (scanFailed) recentToolCallsCache.delete(key);
  return { ...result, recent: result.recent.map((call) => ({ ...call })) };
}

export function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const r = s % 60;
  return r > 0 ? `${m}m ${r}s` : `${m}m`;
}

export function formatForegroundProgressText(
  progress: {
    taskId: string;
    sessionPath: string;
    agentType: string;
    toolUses: number;
    durationMs: number;
  },
  _theme: Theme,
): string {
  return [
    `⎿ Started task ${progress.taskId} with ${progress.agentType}.`,
    `  Subagent sessions: ${progress.sessionPath}`,
  ].join("\n");
}

export function formatToolCallsSummaryBlock(
  recent: ToolCallRecord[],
  maxLines = 5,
): string {
  if (recent.length === 0) return "";
  const visible = recent.slice(-maxLines);
  const hidden = recent.length - visible.length;
  const lines = visible.map((c) => `  ${c.name}`);
  if (hidden > 0) {
    lines.unshift(`  … +${hidden} earlier`);
  }
  return lines.join("\n");
}

/**
 * Subscribe to tool execution events from an AgentSession and update
 * a BackgroundTask's toolUses and recentCalls in real time.
 *
 * Returns an unsubscribe function. Call it to clean up the subscription
 * (e.g., when the session prompt completes or the task is cancelled).
 */
export function subscribeToolEvents(
  session: { subscribe(cb: (event: Record<string, unknown>) => void): () => void },
  task: { toolUses: number; recentCalls: ToolCallRecord[] },
  maxCalls = 10,
  onUpdate?: () => void,
): () => void {
  const pending = new Map<string, ToolCallRecord>();

  return session.subscribe((event) => {
    if (event.type === "tool_execution_start") {
      const record: ToolCallRecord = {
        id: event.toolCallId as string,
        name: event.toolName as string,
        status: "in_progress",
        detail: JSON.stringify(event.args),
      };
      pending.set(record.id, record);
      task.toolUses++;
      task.recentCalls.push(record);
      if (task.recentCalls.length > maxCalls) task.recentCalls.splice(0, task.recentCalls.length - maxCalls);
      onUpdate?.();
    } else if (event.type === "tool_execution_end") {
      const existing = pending.get(event.toolCallId as string);
      if (existing) {
        existing.status = event.isError === true ? "error" : "done";
        pending.delete(existing.id);
        onUpdate?.();
      }
    }
  });
}
