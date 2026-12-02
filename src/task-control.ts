import { getExitSentinelPath } from "./subagent/exitSentinel.js";
import { claudeSessionFilePath } from "./subagent/claudeSession.js";
import { decodeTaskRecord, type ChildRef } from "./domain/lifecycle.js";
import { assertNever } from "./domain/result.js";
import {
  normalizePiThinkingLevel,
  PI_THINKING_LEVELS,
  type PiThinkingLevel,
} from "./thinking.js";
import type {
  BackgroundTask,
  ExecutionBackend,
  RegistryEntry,
  TaskSessionHistoryEntry,
} from "./types.js";

export type TaskLifecycleStatus =
  | "running"
  | "done"
  | "cancelled"
  | "aborted"
  | "failed"
  | "timeout";

export type TaskControlSource = "active" | "registry" | "history";

/**
 * Single source for the reviewer handoff gate: runtime validation below and
 * the task-tool roster marker in helpers.ts must agree on which agent types
 * require parent_context/proposed_changes, or the marker would advertise a
 * rule the parser does not enforce (or miss one it does).
 */
export function requiresReviewHandoff(agentType: string): boolean {
  return agentType === "reviewer";
}

export interface TaskControlRequest {
  operation: "status" | "cancel";
  taskId: string;
}

export interface TaskStartRequest {
  agent_type: string;
  prompt: string;
  description: string;
  thinking?: PiThinkingLevel;
  parent_context?: string;
  proposed_changes?: string[];
  workspace_group?: string;
  cwd?: string;
  task_id?: string;
  conversation_id?: string;
  background?: boolean;
  compare?: boolean;
  /** Ids of settled tasks whose results are injected into the child prompt. */
  results_from?: string[];
  /** Per-task wall-clock ceiling in minutes; overrides agent frontmatter and the global ceiling. */
  timeout_minutes?: number;
}

export interface TaskControlRecord {
  id: string;
  agentType: string;
  description: string;
  sessionName: string;
  conversationId?: string;
  backend: ExecutionBackend;
  cwd?: string;
  dir: string;
  sessionRef?: string;
  runtime?: "pi" | "claude";
  claudeSessionFile?: string;
  toolUses?: number;
  turns?: number;
  rawStatus?: string;
  resultValid?: boolean;
  exitSentinelPath?: string;
  startedAt: number;
  completedAt?: number;
  status: TaskLifecycleStatus;
  cleanupPending?: boolean;
  source: TaskControlSource;
}

export type CancellationDecision =
  | { kind: "allowed"; backend: "tmux" | "herdr" | "durable" }
  | { kind: "unsupported"; reason: "sdk_backend" }
  | { kind: "terminal"; status: Exclude<TaskLifecycleStatus, "running"> };

const INVALID_TASK_CONTROL_REQUEST =
  "Invalid task control request: status/cancel require only operation and task_id; omit operation for start/resume.";

function inferBackend(
  backend: ExecutionBackend | undefined,
  handle: RegistryEntry["handle"] | BackgroundTask["handle"],
  paneId: string | undefined,
): ExecutionBackend {
  return backend ?? handle?.backend ?? (paneId ? "tmux" : "sdk");
}

function isSafeTaskId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !/[\\/\0]/.test(value);
}

function exitSentinelPath(
  entry: Pick<RegistryEntry, "id" | "piDir">,
  backend: ExecutionBackend,
): string | undefined {
  if (backend === "sdk" || !isSafeTaskId(entry.id) || typeof entry.piDir !== "string") {
    return undefined;
  }
  return getExitSentinelPath(entry.piDir, entry.id);
}

function claudeTranscriptPath(
  entry: Pick<RegistryEntry, "runtime" | "claudeSessionId" | "cwd">,
): string | undefined {
  if (entry.runtime !== "claude" || !entry.claudeSessionId || !entry.cwd) return undefined;
  return claudeSessionFilePath(entry.cwd, entry.claudeSessionId);
}

export function fromBackgroundTask(id: string, task: BackgroundTask): TaskControlRecord {
  const backend = inferBackend(task.backend, task.handle, task.paneId);
  return {
    id,
    agentType: task.agentType,
    description: task.description,
    sessionName: task.sessionName,
    conversationId: task.conversationId,
    backend,
    cwd: task.cwd,
    dir: task.dir,
    runtime: task.runtime ?? "pi",
    claudeSessionFile: task.claudeSessionFile,
    toolUses: task.toolUses,
    turns: task.turns,
    exitSentinelPath: task.exitSentinelPath,
    startedAt: task.startedAt,
    completedAt: task.completedAt,
    status: task.status ?? "running",
    source: "active",
  };
}

export function fromRegistryEntry(entry: RegistryEntry): TaskControlRecord {
  const backend = inferBackend(entry.backend, entry.handle, entry.paneId);
  return {
    id: entry.id,
    agentType: entry.agentType,
    description: entry.description,
    sessionName: entry.sessionName,
    conversationId: entry.conversationId,
    backend,
    cwd: entry.cwd,
    dir: entry.dir,
    sessionRef: entry.sessionRef,
    runtime: entry.runtime ?? "pi",
    claudeSessionFile: claudeTranscriptPath(entry),
    exitSentinelPath: exitSentinelPath(entry, backend),
    startedAt: entry.startedAt,
    source: "registry",
    status: entry.cleanupPending ? entry.cleanupPhase ?? "failed" : "running",
    cleanupPending: entry.cleanupPending,
  };
}

function backendFromChildRef(
  child: ChildRef,
  fallbackHandle: RegistryEntry["handle"],
  fallbackPaneId: string | undefined,
): ExecutionBackend {
  switch (child.kind) {
    case "durable":
      return "durable";
    case "sdk":
      return "sdk";
    case "terminal-pi":
    case "terminal-claude":
      if (child.handle) return child.handle.backend;
      if (child.backend && child.backend !== "terminal") return child.backend;
      return fallbackHandle?.backend ?? (fallbackPaneId ? "tmux" : "sdk");
    default:
      return assertNever(child);
  }
}

export function fromHistoryEntry(entry: TaskSessionHistoryEntry): TaskControlRecord {
  const decoded = decodeTaskRecord(entry);
  if (!decoded.ok) {
    const backend = inferBackend(entry.backend, entry.handle, entry.paneId);
    return {
      id: entry.id,
      agentType: entry.agentType,
      description: entry.description,
      sessionName: entry.sessionName,
      conversationId: entry.conversationId,
      backend,
      cwd: entry.cwd,
      dir: entry.dir,
      sessionRef: entry.sessionRef,
      runtime: entry.runtime ?? "pi",
      claudeSessionFile: claudeTranscriptPath(entry),
      exitSentinelPath: exitSentinelPath(entry, backend),
      rawStatus: entry.rawStatus,
      resultValid: entry.resultValid,
      startedAt: entry.startedAt,
      completedAt: entry.completedAt,
      source: "history",
      status: entry.status,
    };
  }
  const record = decoded.value;
  const backend = backendFromChildRef(record.child, entry.handle, entry.paneId);
  const completedAt = record.state.status === "running" ? undefined : record.state.completedAt;
  const rawStatus = record.state.status === "running" ? undefined : record.state.rawStatus;
  const resultValid = record.state.status === "running" ? undefined : record.state.resultValid;
  return {
    id: record.id,
    agentType: record.agentType ?? entry.agentType,
    description: record.description ?? entry.description,
    sessionName: record.sessionName ?? entry.sessionName,
    conversationId: entry.conversationId,
    backend,
    cwd: record.cwd,
    dir: record.dir ?? entry.dir,
    sessionRef: entry.sessionRef,
    runtime: record.child.kind === "terminal-claude" ? "claude" : "pi",
    claudeSessionFile: claudeTranscriptPath(entry),
    exitSentinelPath: exitSentinelPath(entry, backend),
    rawStatus,
    resultValid,
    startedAt: record.startedAt ?? entry.startedAt,
    completedAt,
    source: "history",
    status: record.state.status,
  };
}

function parsePromptHandoff(prompt: string): {
  parentContext?: string;
  proposedChanges?: string[];
} {
  const sections = new Map<string, string>();
  const sectionPattern = /(?:^|\n)(Parent context|Proposed changes):\s*([\s\S]*?)(?=\n(?:Parent context|Proposed changes|Scope|Non-goals|Write\/read policy|Acceptance criteria|Stop condition|Verification recipe|References):|$)/gi;
  for (const match of prompt.matchAll(sectionPattern)) {
    sections.set(match[1]!.toLowerCase(), match[2]!.trim());
  }

  const parentContext = sections.get("parent context") || undefined;
  const proposedSection = sections.get("proposed changes");
  const proposedChanges = proposedSection
    ? proposedSection
      .split(/\r?\n/)
      .map((line) => line.replace(/^[-*]\s+/, "").trim())
      .filter(Boolean)
    : undefined;
  return { parentContext, proposedChanges };
}

interface TaskStartValidation {
  request?: TaskStartRequest;
  problems: string[];
}

function validateTaskStartRequest(value: unknown): TaskStartValidation {
  if (!value || typeof value !== "object") {
    return { problems: ["request payload must be a JSON object"] };
  }
  const candidate = value as Record<string, unknown>;
  const problems: string[] = [];

  // `operation` and `fast` left the tool. They are rejected rather than
  // ignored: a control payload must not launch work, and silently dropping a
  // service-tier preference would downgrade the child without saying so.
  for (const [field, replacement] of [
    ["operation", "start and resume are told apart by task_id, and status and cancel live on the /task command"],
    ["fast", "pass --fast to the parent, or set fast in the agent's frontmatter"],
  ] as const) {
    if (candidate[field] !== undefined) {
      problems.push(`${field} is no longer a task parameter; ${replacement}`);
    }
  }
  for (const field of ["agent_type", "prompt", "description"] as const) {
    if (typeof candidate[field] !== "string") problems.push(`${field} must be a string`);
  }
  for (
    const field of ["workspace_group", "cwd", "task_id", "conversation_id"] as const
  ) {
    if (candidate[field] !== undefined && typeof candidate[field] !== "string") {
      problems.push(`${field} must be a string`);
    }
  }
  if (candidate.background !== undefined && typeof candidate.background !== "boolean") {
    problems.push("background must be a boolean");
  }
  if (candidate.compare !== undefined && typeof candidate.compare !== "boolean") {
    problems.push("compare must be a boolean");
  }
  let thinking: PiThinkingLevel | undefined;
  if (candidate.thinking !== undefined) {
    if (typeof candidate.thinking !== "string") {
      problems.push("thinking must be a string");
    } else {
      thinking = normalizePiThinkingLevel(candidate.thinking);
      if (thinking === undefined) {
        problems.push(`thinking must be one of: ${PI_THINKING_LEVELS.join(", ")}`);
      }
    }
  }
  if (problems.length > 0) return { problems };

  const parsedPromptHandoff = parsePromptHandoff(candidate.prompt as string);
  const suppliedParentContext = typeof candidate.parent_context === "string"
    ? candidate.parent_context.trim()
    : undefined;
  if (candidate.parent_context !== undefined) {
    if (typeof candidate.parent_context !== "string") {
      problems.push("parent_context must be a string");
    } else if (suppliedParentContext === "") {
      problems.push("parent_context was provided but is empty after trimming");
    }
  }
  let suppliedProposedChanges: string[] | undefined;
  if (candidate.proposed_changes !== undefined) {
    if (!Array.isArray(candidate.proposed_changes)) {
      problems.push("proposed_changes must be an array of strings");
    } else {
      const items = candidate.proposed_changes
        .filter((change): change is string => typeof change === "string")
        .map((change) => change.trim())
        .filter(Boolean);
      if (items.length !== candidate.proposed_changes.length) {
        const hasNonString = candidate.proposed_changes.some((change) => typeof change !== "string");
        problems.push(
          hasNonString
            ? "proposed_changes must contain only strings"
            : "proposed_changes contains blank items; each entry must be a non-empty string",
        );
      }
      suppliedProposedChanges = items;
    }
  }
  let suppliedResultsFrom: string[] | undefined;
  if (candidate.results_from !== undefined) {
    if (!Array.isArray(candidate.results_from)) {
      problems.push("results_from must be an array of task ids");
    } else {
      const items = candidate.results_from
        .filter((id): id is string => typeof id === "string")
        .map((id) => id.trim())
        .filter(Boolean);
      if (items.length !== candidate.results_from.length) {
        const hasNonString = candidate.results_from.some((id) => typeof id !== "string");
        problems.push(
          hasNonString
            ? "results_from must contain only strings"
            : "results_from contains blank items; each entry must be a non-empty task id",
        );
      }
      if (items.some((id) => id === (candidate.task_id as string | undefined)?.trim())) {
        problems.push(
          "results_from cannot reference this task's own task_id; a task cannot depend on its own result",
        );
      }
      suppliedResultsFrom = items.length > 0 ? items : undefined;
    }
  }
  let suppliedTimeoutMinutes: number | undefined;
  if (candidate.timeout_minutes !== undefined) {
    const value = candidate.timeout_minutes;
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
      problems.push("timeout_minutes must be a positive number of minutes");
    } else {
      suppliedTimeoutMinutes = value;
    }
  }
  if (problems.length > 0) return { problems };

  const parentContext = suppliedParentContext ?? parsedPromptHandoff.parentContext;
  const proposedChanges = suppliedProposedChanges ?? parsedPromptHandoff.proposedChanges;
  if (typeof candidate.agent_type === "string" && requiresReviewHandoff(candidate.agent_type)) {
    const missing: string[] = [];
    if (!parentContext) missing.push("parent_context");
    if (!proposedChanges?.length) missing.push("proposed_changes");
    if (missing.length === 2) {
      problems.push(
        'reviewer tasks require parent_context and proposed_changes; pass them explicitly or include "Parent context:" and "Proposed changes:" sections in prompt',
      );
    } else if (missing.length === 1) {
      const field = missing[0]!;
      const header = field === "parent_context" ? "Parent context:" : "Proposed changes:";
      problems.push(
        `reviewer tasks require ${field}; pass it explicitly or include "${header}" section in prompt`,
      );
    }
  }
  if (problems.length > 0) return { problems };

  return {
    problems,
    request: {
      agent_type: candidate.agent_type as string,
      prompt: candidate.prompt as string,
      description: candidate.description as string,
      ...(thinking !== undefined ? { thinking } : {}),
      ...(parentContext !== undefined ? { parent_context: parentContext } : {}),
      ...(proposedChanges !== undefined ? { proposed_changes: proposedChanges } : {}),
      ...(typeof candidate.workspace_group === "string" ? { workspace_group: candidate.workspace_group } : {}),
      ...(typeof candidate.cwd === "string" ? { cwd: candidate.cwd } : {}),
      // A stray space or newline must not turn a real id into an unknown one,
      // and a blank id means no id.
      ...(typeof candidate.task_id === "string" && candidate.task_id.trim()
        ? { task_id: candidate.task_id.trim() }
        : {}),
      ...(typeof candidate.conversation_id === "string" ? { conversation_id: candidate.conversation_id } : {}),
      ...(typeof candidate.background === "boolean" ? { background: candidate.background } : {}),
      ...(typeof candidate.compare === "boolean" ? { compare: candidate.compare } : {}),
      ...(suppliedResultsFrom !== undefined ? { results_from: suppliedResultsFrom } : {}),
      ...(suppliedTimeoutMinutes !== undefined ? { timeout_minutes: suppliedTimeoutMinutes } : {}),
    },
  };
}

export function parseTaskStartRequest(value: unknown): TaskStartRequest | undefined {
  return validateTaskStartRequest(value).request;
}

/** Returns a targeted, model-actionable reason when a start/resume request would be rejected. */
export function taskStartRequestError(value: unknown): string | undefined {
  const { problems } = validateTaskStartRequest(value);
  return problems.length > 0 ? problems.join("; ") : undefined;
}

export function taskControlRequestError(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as Record<string, unknown>;
  const operation = candidate.operation;
  if (operation !== "status" && operation !== "cancel") return undefined;

  const taskId = candidate.task_id;
  const hasNonControlFields = Object.keys(candidate).some(
    (field) => field !== "operation" && field !== "task_id",
  );
  if (typeof taskId !== "string" || taskId.trim().length === 0 || hasNonControlFields) {
    return INVALID_TASK_CONTROL_REQUEST;
  }
  return undefined;
}

export function parseTaskControlRequest(value: unknown): TaskControlRequest | undefined {
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as Record<string, unknown>;
  const operation = candidate.operation;
  if (operation !== "status" && operation !== "cancel") return undefined;
  // taskControlRequestError guarantees a non-empty string task id when it returns undefined.
  if (taskControlRequestError(value) !== undefined) return undefined;
  return { operation, taskId: (candidate.task_id as string).trim() };
}

function matches(record: TaskControlRecord, reference: string): boolean {
  return (
    record.id === reference ||
    record.sessionName === reference ||
    record.conversationId === reference
  );
}

export function findTaskRecord(
  reference: string,
  records: readonly TaskControlRecord[],
): TaskControlRecord | undefined {
  const normalized = reference.trim();
  if (!normalized) return undefined;

  return (
    records.find((record) => record.id === normalized) ??
    records.find((record) => matches(record, normalized))
  );
}

export function decideCancellation(record: TaskControlRecord): CancellationDecision {
  if (record.status !== "running") {
    return { kind: "terminal", status: record.status };
  }
  if (record.backend === "sdk") {
    return { kind: "unsupported", reason: "sdk_backend" };
  }
  return { kind: "allowed", backend: record.backend };
}
