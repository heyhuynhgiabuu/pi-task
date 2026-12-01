import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  findJsonlSessionByName,
  findTaskSessionHistory,
  readRegistry,
  repairTaskSessionRef,
} from "../conversation.js";
import { buildTaskFollowUpPrompt } from "../tool/index.js";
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
        result: {
          content: [{
            type: "text",
            text: `Task "${requestedTaskId}" was created by agent "${entry.agentType}" and cannot be resumed as "${agentName}". Resume it with agent_type "${entry.agentType}", or start a new task.`,
          }],
          details: {
            phase: "failed",
            error: "durable_agent_mismatch",
            task_id: entry.id,
            backend: "durable",
            agent_type: entry.agentType,
            requested_agent_type: agentName,
          },
          isError: true,
        },
      };
    }
    if (entry.cleanupPending) {
      return {
        kind: "handled",
        result: {
          content: [{ type: "text", text: `Task "${requestedTaskId}" is cancelled but backend cleanup is still pending; retry after cleanup completes.` }],
          details: { phase: "failed", error: "cleanup_pending", task_id: entry.id },
          isError: true,
        },
      };
    }
    if (entry.status === "running") {
      return {
        kind: "handled",
        result: {
          content: [{ type: "text", text: `Task "${requestedTaskId}" is already running on the durable backend; do not start an overlapping resume. Use /task status or /task cancel.` }],
          details: { phase: "failed", error: "durable_task_still_running", task_id: entry.id, backend: "durable" },
          isError: true,
        },
      };
    }
    return {
      kind: "continue",
      taskParams,
      id: entry.id,
      sessionName: entry.sessionName,
      // A run that failed before submission never created a child conversation.
      resume: entry.conversationId !== undefined,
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
      result: {
        content: [{ type: "text", text: "Comparison tasks cannot be resumed individually." }],
        details: {
          phase: "failed",
          error: "resume_unsupported_for_compare",
          task_id: entry.id,
        },
        isError: true,
      },
    };
  }
  // An unknown task_id used to start a fresh task silently, dropping the
  // child's memory the caller asked to keep. A first-use `conversation_id`
  // still creates its named conversation here.
  if (!entry && !conversationId) {
    return {
      kind: "handled",
      result: {
        content: [{
          type: "text",
          text: `Unknown task_id "${requestedTaskId}": no task with that id or session name was found in this project. Omit task_id to start a new task, or use the id from an earlier "Task ID:" line.`,
        }],
        details: { phase: "failed", error: "unknown_task_id", task_id: requestedTaskId },
        isError: true,
      },
    };
  }
  if (!entry) {
    const id = `${Date.now().toString(36)}-${randomUUID().slice(0, 4)}`;
    return {
      kind: "continue",
      taskParams: { ...taskParams, task_id: undefined },
      id,
      sessionName: conversationId ?? `task-${id}`,
      resume: false,
    };
  }

  const persistedTaskCwd = entry.cwd;
  if (entry.cleanupPending) {
    return {
      kind: "handled",
      result: {
        content: [{ type: "text", text: `Task "${requestedTaskId}" is cancelled but backend cleanup is still pending; retry after the resource is cleaned up.` }],
        details: { phase: "failed", error: "cleanup_pending", task_id: entry.id },
        isError: true,
      },
    };
  }
  // repairTaskSessionRef ran above: a present sessionRef implies the file exists
  // (valid refs are kept, stale ones re-discovered). A stale recorded dir must
  // not block resume when the transcript is discoverable — the spawn writes
  // runtime files under the current artifacts root and heals the record.
  if (!existsSync(entry.dir) && !entry.sessionRef) {
    return {
      kind: "handled",
      result: {
        content: [
          {
            type: "text",
            text: `Task "${requestedTaskId}" artifact directory no longer exists: ${entry.dir}`,
          },
        ],
        details: {
          phase: "failed",
          error: "Task artifact dir missing",
        },
        isError: true,
      },
    };
  }

  const id = entry.id;
  const sessionName = entry.sessionName;
  const resumeSessionRef = entry.sessionRef;
  const entryStatus = registryEntryStatus(entry);
  if (entryStatus === "unavailable") {
    return {
      kind: "handled",
      result: {
        content: [{ type: "text", text: "The HerdR session for this task is temporarily unavailable. The durable task record was preserved; retry when HerdR reconnects." }],
        details: { phase: "failed", error: "HerdR temporarily unavailable" },
        isError: true,
      },
    };
  }
  if (entryStatus === "alive") {
    if (taskParams.background === false) {
      return {
        kind: "handled",
        result: {
          content: [{ type: "text", text: `Task "${requestedTaskId}" is already running in the background and cannot be relaunched as foreground.` }],
          details: { phase: "failed", error: "active task cannot run foreground", task_id: id },
          isError: true,
        },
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
        result: {
          content: [{ type: "text", text: `Task "${requestedTaskId}" was restored, but the follow-up prompt could not be delivered (${steerResult.reason}).` }],
          details: { phase: "failed", error: `resume steering failed: ${steerResult.reason}` },
          isError: true,
        },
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

  if (!resumeSessionRef) {
    return {
      kind: "handled",
      result: {
        content: [
          {
            type: "text",
            text: `Task "${requestedTaskId}" was found, but its session JSONL file could not be resolved. Cannot resume without a --session file path.`,
          },
        ],
        details: {
          phase: "failed",
          error: "Task session file missing",
        },
        isError: true,
      },
    };
  }

  return {
    kind: "continue",
    taskParams,
    id,
    sessionName,
    resume: true,
    resumeSessionRef,
    persistedTaskCwd,
  };
}