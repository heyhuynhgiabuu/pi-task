import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  findJsonlSessionByName,
  findTaskHistoryRecord,
  readRegistry,
  repairTaskSessionRef,
} from "../conversation.js";
import {
  createTaskId,
  parseConversationSlug,
  parseSessionFilePath,
  parseTaskId,
} from "../domain/identity.js";
import { encodeTaskRecord } from "../domain/lifecycle.js";
import type { ResumeIntent } from "../domain/launch-plan.js";
import { assertNever } from "../domain/result.js";
import { taskRejectionToToolResult } from "../tool/rejection.js";
import type { TaskStartRequest } from "../task-control.js";
import type {
  BackgroundTask,
  ExecutionBackend,
  RegistryEntry,
} from "../types.js";
import type { DeliveryGuard } from "../panel/delivery.js";
import { reattachAndSteerLiveTask } from "./live-reattach.js";

export interface TaskResumeResult {
  content: [{ type: "text"; text: string }];
  details: Record<string, unknown>;
  isError?: boolean;
}

export type TaskResumeResolution =
  | {
      kind: "continue";
      taskParams: TaskStartRequest;
      intent: ResumeIntent;
      id: string;
      sessionName: string;
      resume: boolean;
      backend?: ExecutionBackend;
      resumeSessionRef?: string;
      persistedTaskCwd?: string;
    }
  | { kind: "handled"; result: TaskResumeResult };

export interface TaskResumeOptions {
  requestedTaskId: string;
  taskParams: TaskStartRequest;
  agentName: string;
  piDir: string;
  artifactsDir: string;
  conversationId?: string;
  extensionPiDir: string;
  ctx: ExtensionContext;
  backgroundTasks: Map<string, BackgroundTask>;
  deliveryGuard: DeliveryGuard;
  registryEntryStatus: (entry: RegistryEntry) => "alive" | "missing" | "unavailable";
  /**
   * Resolved `results_from` section. A live resume steers it into the running
   * child; a completed resume puts it in the follow-up prompt.
   */
  resultInjection?: string;
}

export function resolveTaskResume({
  requestedTaskId,
  taskParams,
  agentName,
  piDir,
  artifactsDir,
  conversationId,
  extensionPiDir,
  ctx,
  backgroundTasks,
  deliveryGuard,
  registryEntryStatus,
  resultInjection,
}: TaskResumeOptions): TaskResumeResolution {
  const entries = readRegistry(piDir);
  const registryEntry = entries.find(
    (entry) => entry.id === requestedTaskId || entry.sessionName === requestedTaskId,
  );
  const historyRecord = registryEntry
    ? undefined
    : findTaskHistoryRecord(piDir, requestedTaskId);

  if (historyRecord && historyRecord.child.kind === "durable") {
    const entryAgentType = historyRecord.agentType ?? "";
    const sessionName = historyRecord.sessionName ?? `task-${historyRecord.id}`;
    // A resume runs the stored child, whose instructions came from the agent that created it.
    // Resuming under a different agent would present one agent's body under another's name, so
    // the mismatch is refused instead of silently re-labelled.
    if (entryAgentType !== agentName) {
      return {
        kind: "handled",
        result: taskRejectionToToolResult({
          code: "durable_agent_mismatch",
          requestedTaskId,
          taskId: historyRecord.id,
          entryAgentType,
          requestedAgentType: agentName,
        }),
      };
    }
    if (historyRecord.cleanupPending) {
      return {
        kind: "handled",
        result: taskRejectionToToolResult({
          code: "cleanup_pending",
          subject: "durable_task",
          target: requestedTaskId,
          taskId: historyRecord.id,
        }),
      };
    }
    if (historyRecord.state.status === "running") {
      return {
        kind: "handled",
        result: taskRejectionToToolResult({
          code: "durable_task_still_running",
          requestedTaskId,
          taskId: historyRecord.id,
        }),
      };
    }
    const id = historyRecord.id;
    const conversationSlug = parseConversationSlug(conversationId);
    let intent: ResumeIntent;
    let resume: boolean;
    switch (historyRecord.child.binding.kind) {
      case "created":
        intent = {
          kind: "reopen-durable",
          id,
          sessionName,
          durableConversationId: historyRecord.child.binding.durableConversationId,
          ...(conversationSlug !== undefined ? { conversationId: conversationSlug } : {}),
          ...(historyRecord.cwd !== undefined ? { persistedCwd: historyRecord.cwd } : {}),
        };
        resume = true;
        break;
      case "unsubmitted":
      case "invalid":
        intent = {
          kind: "retry-unsubmitted-durable",
          id,
          sessionName,
          ...(conversationSlug !== undefined ? { conversationId: conversationSlug } : {}),
          ...(historyRecord.cwd !== undefined ? { persistedCwd: historyRecord.cwd } : {}),
        };
        resume = false;
        break;
      default:
        return assertNever(historyRecord.child.binding);
    }
    return {
      kind: "continue",
      taskParams,
      intent,
      id,
      sessionName,
      // A run that failed before submission never created a child conversation.
      resume,
      backend: "durable",
      ...(historyRecord.cwd !== undefined ? { persistedTaskCwd: historyRecord.cwd } : {}),
    };
  }

  let entry =
    registryEntry ??
    (historyRecord ? encodeTaskRecord(historyRecord) : undefined) ??
    findJsonlSessionByName(piDir, requestedTaskId, agentName);

  // Older history entries can lack the JSONL path needed by `pi --session`, or
  // hold a stale one. Repair it (and the durable record) before the spawn
  // reuses it.
  if (entry) entry = repairTaskSessionRef(piDir, entry);
  if (entry?.comparisonGroupId) {
    return {
      kind: "handled",
      result: taskRejectionToToolResult({
        code: "resume_unsupported_for_compare",
        taskId: entry.id,
      }),
    };
  }
  // An unknown task_id used to start a fresh task silently, dropping the
  // child's memory the caller asked to keep. A first-use `conversation_id`
  // still creates its named conversation here.
  if (!entry && !conversationId) {
    return {
      kind: "handled",
      result: taskRejectionToToolResult({
        code: "unknown_task_id",
        requestedTaskId,
      }),
    };
  }
  if (!entry) {
    const id = createTaskId(randomUUID().slice(0, 4));
    const conversationSlug = parseConversationSlug(conversationId);
    const sessionName = conversationSlug ?? `task-${id}`;
    return {
      kind: "continue",
      taskParams: { ...taskParams, task_id: undefined },
      intent: {
        kind: "fresh",
        id,
        sessionName,
        ...(conversationSlug !== undefined ? { conversationId: conversationSlug } : {}),
      },
      id,
      sessionName,
      resume: false,
    };
  }

  const persistedTaskCwd = entry.cwd;
  if (entry.cleanupPending) {
    return {
      kind: "handled",
      result: taskRejectionToToolResult({
        code: "cleanup_pending",
        subject: "terminal_task",
        target: requestedTaskId,
        taskId: entry.id,
      }),
    };
  }
  // repairTaskSessionRef ran above: a present sessionRef implies the file exists
  // (valid refs are kept, stale ones re-discovered). A stale recorded dir must
  // not block resume when the transcript is discoverable — the spawn writes
  // runtime files under the current artifacts root and heals the record.
  if (!existsSync(entry.dir) && !entry.sessionRef) {
    return {
      kind: "handled",
      result: taskRejectionToToolResult({
        code: "task_artifact_dir_missing",
        requestedTaskId,
        dir: entry.dir,
      }),
    };
  }

  const id = entry.id;
  const sessionName = entry.sessionName;
  const resumeSessionRef = entry.sessionRef;
  const entryStatus = registryEntryStatus(entry);
  if (entryStatus === "unavailable") {
    return {
      kind: "handled",
      result: taskRejectionToToolResult({
        code: "herdr_temporarily_unavailable",
        subject: "task",
      }),
    };
  }
  if (entryStatus === "alive") {
    const reattached = reattachAndSteerLiveTask({
      subject: "task",
      reference: requestedTaskId,
      id,
      sessionName,
      entry,
      registryEntry,
      trackerConversationId: entry.conversationId,
      resultAgentType: entry.agentType,
      resultDescription: taskParams.description || entry.description,
      resultConversationId: entry.conversationId ?? conversationId,
      successText: `Resumed task "${requestedTaskId}" and delivered the follow-up prompt. The subagent is still running in background; avoid relaunching overlapping work. The result is durable and will be delivered when it finishes; ask the user to run /task status <id> if you need a snapshot.`,
      taskParams,
      artifactsDir,
      extensionPiDir,
      ctx,
      backgroundTasks,
      deliveryGuard,
      resultInjection,
    });
    return {
      kind: "handled",
      result: reattached.ok
        ? reattached.value
        : taskRejectionToToolResult(reattached.error),
    };
  }

  const parsedTaskId = parseTaskId(id);
  const sessionFile = parseSessionFilePath(resumeSessionRef);
  if (!parsedTaskId || !sessionFile) {
    return {
      kind: "handled",
      result: taskRejectionToToolResult({
        code: "task_session_file_missing",
        requestedTaskId,
      }),
    };
  }

  const conversationSlug = parseConversationSlug(conversationId);
  return {
    kind: "continue",
    taskParams,
    intent: {
      kind: "reopen-terminal",
      id: parsedTaskId,
      sessionName,
      sessionFile,
      ...(conversationSlug !== undefined ? { conversationId: conversationSlug } : {}),
      ...(persistedTaskCwd !== undefined ? { persistedCwd: persistedTaskCwd } : {}),
    },
    id: parsedTaskId,
    sessionName,
    resume: true,
    resumeSessionRef: sessionFile,
    persistedTaskCwd,
  };
}