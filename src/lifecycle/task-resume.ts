import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  findJsonlSessionByName,
  findTaskSessionHistory,
  readRegistry,
  repairTaskSessionRef,
} from "../conversation.js";
import {
  createTaskId,
  parseConversationSlug,
  parseDurableConversationId,
  parseSessionFilePath,
  parseTaskId,
} from "../domain/identity.js";
import type { ResumeIntent } from "../domain/launch-plan.js";
import { buildTaskFollowUpPrompt } from "../tool/index.js";
import { taskRejectionToToolResult } from "../tool/rejection.js";
import type { TaskStartRequest } from "../task-control.js";
import type {
  BackgroundTask,
  ExecutionBackend,
  RegistryEntry,
  TaskSessionHistoryEntry,
} from "../types.js";
import { sessionViewOf } from "../panel/delivery.js";
import type { DeliveryGuard } from "../panel/delivery.js";
import { durableParentOf, transferTaskOwnership } from "./ownership.js";
import { steerRunningBackgroundTask } from "../subagent/steer.js";
import {
  carriedTrackerState,
  grantFollowUpBudget,
  snapshotPiTurns,
} from "./turn-budget.js";
import { restoredRetryState } from "./retry.js";

export interface TaskResumeResult {
  content: [{ type: "text"; text: string }];
  details: Record<string, unknown>;
  isError?: boolean;
}

function isDurableTaskHistoryEntry(
  entry: RegistryEntry | TaskSessionHistoryEntry | null | undefined,
): entry is TaskSessionHistoryEntry {
  return entry?.backend === "durable" && "status" in entry;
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
  let entry =
    registryEntry ??
    findTaskSessionHistory(piDir, requestedTaskId) ??
    findJsonlSessionByName(piDir, requestedTaskId, agentName);

  if (isDurableTaskHistoryEntry(entry)) {
    // A resume runs the stored child, whose instructions came from the agent that created it.
    // Resuming under a different agent would present one agent's body under another's name, so
    // the mismatch is refused instead of silently re-labelled.
    if (entry.agentType !== agentName) {
      return {
        kind: "handled",
        result: taskRejectionToToolResult({
          code: "durable_agent_mismatch",
          requestedTaskId,
          taskId: entry.id,
          entryAgentType: entry.agentType,
          requestedAgentType: agentName,
        }),
      };
    }
    if (entry.cleanupPending) {
      return {
        kind: "handled",
        result: taskRejectionToToolResult({
          code: "cleanup_pending",
          subject: "durable_task",
          target: requestedTaskId,
          taskId: entry.id,
        }),
      };
    }
    if (entry.status === "running") {
      return {
        kind: "handled",
        result: taskRejectionToToolResult({
          code: "durable_task_still_running",
          requestedTaskId,
          taskId: entry.id,
        }),
      };
    }
    const id = parseTaskId(entry.id);
    if (!id) {
      return {
        kind: "handled",
        result: taskRejectionToToolResult({
          code: "unknown_task_id",
          requestedTaskId,
        }),
      };
    }
    const conversationSlug = parseConversationSlug(conversationId);
    const durableConversationId = parseDurableConversationId(entry.conversationId);
    const intent: ResumeIntent =
      durableConversationId !== undefined
        ? {
            kind: "reopen-durable",
            id,
            sessionName: entry.sessionName,
            durableConversationId,
            ...(conversationSlug !== undefined ? { conversationId: conversationSlug } : {}),
            ...(entry.cwd !== undefined ? { persistedCwd: entry.cwd } : {}),
          }
        : {
            kind: "retry-unsubmitted-durable",
            id,
            sessionName: entry.sessionName,
            ...(conversationSlug !== undefined ? { conversationId: conversationSlug } : {}),
            ...(entry.cwd !== undefined ? { persistedCwd: entry.cwd } : {}),
          };
    return {
      kind: "continue",
      taskParams,
      intent,
      id,
      sessionName: entry.sessionName,
      // A run that failed before submission never created a child conversation.
      resume: durableConversationId !== undefined,
      backend: "durable",
      ...(entry.cwd !== undefined ? { persistedTaskCwd: entry.cwd } : {}),
    };
  }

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
    if (taskParams.background === false) {
      return {
        kind: "handled",
        result: taskRejectionToToolResult({
          code: "active_task_cannot_run_foreground",
          subject: "task",
          reference: requestedTaskId,
          taskId: id,
        }),
      };
    }
    // The reattached tracker replaces any in-memory one: carry its lifetime
    // counters and request budget through, so a failed follow-up changes
    // nothing. The lifetime turn count is snapshotted BEFORE the synchronous
    // steer so the child's reaction to the follow-up is never baselined.
    const prior = backgroundTasks.get(id);
    const turnSnapshot = snapshotPiTurns(artifactsDir, id, sessionName);
    const bgtask: BackgroundTask = {
      dir: artifactsDir,
      cwd: entry.cwd,
      agentType: entry.agentType,
      sessionName,
      paneId: entry.handle?.resourceId ?? entry.paneId,
      handle: entry.handle,
      backend: entry.handle?.backend ?? "tmux",
      originalPane: null,
      description: taskParams.description || entry.description,
      startedAt: entry.startedAt,
      maxTurns: entry.maxTurns,
      conversationId: entry.conversationId,
      ...durableParentOf(sessionViewOf(ctx)),
      ...carriedTrackerState(prior, registryEntry),
      // Keep the task's own ceiling and retry allowance across a reattach:
      // they are properties of the task, not of the interaction. The rebuilt
      // tracker has no relaunch closure, so it still never retries this
      // process (documented restored-task scope).
      ...(registryEntry ? restoredRetryState(registryEntry) : {}),
    };
    backgroundTasks.set(id, bgtask);
    deliveryGuard.track(id, sessionViewOf(ctx));
    transferTaskOwnership(extensionPiDir, registryEntry, sessionViewOf(ctx));
    const steerResult = steerRunningBackgroundTask(
      bgtask.paneId,
      buildTaskFollowUpPrompt({
        prompt: taskParams.prompt,
        parentContext: taskParams.parent_context,
        proposedChanges: taskParams.proposed_changes,
        ...(resultInjection ? { results: resultInjection } : {}),
      }),
      bgtask.handle,
    );
    if (!steerResult.ok) {
      return {
        kind: "handled",
        result: taskRejectionToToolResult({
          code: "resume_steering_failed",
          subject: "task",
          reference: requestedTaskId,
          reason: steerResult.reason,
        }),
      };
    }

    // The follow-up is delivered: it is a new explicit request, so renew the
    // soft turn budget (never on a failed steer). Persistence is best-effort.
    grantFollowUpBudget(extensionPiDir, id, bgtask, turnSnapshot);

    return {
      kind: "handled",
      result: {
        content: [
          {
            type: "text",
            text: `Resumed task "${requestedTaskId}" and delivered the follow-up prompt. The subagent is still running in background; avoid relaunching overlapping work. The result is durable and will be delivered when it finishes; ask the user to run /task status <id> if you need a snapshot.`,
          },
        ],
        details: {
          task_id: id,
          agent_type: entry.agentType,
          description: taskParams.description || entry.description,
          conversation_id: entry.conversationId ?? conversationId,
          tmux_session: sessionName,
          background: true,
        },
      },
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