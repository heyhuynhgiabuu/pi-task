import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  findTaskSessionHistory,
  readRegistry,
  repairTaskSessionRef,
} from "../conversation.js";
import {
  parseConversationSlug,
  parseSessionFilePath,
  parseTaskId,
} from "../domain/identity.js";
import type { ResumeIntent } from "../domain/launch-plan.js";
import { buildTaskFollowUpPrompt } from "../tool/index.js";
import { taskRejectionToToolResult } from "../tool/rejection.js";
import type { TaskStartRequest } from "../task-control.js";
import type { BackgroundTask, RegistryEntry } from "../types.js";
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

export interface ConversationResumeResult {
  content: [{ type: "text"; text: string }];
  details: Record<string, unknown>;
  isError?: boolean;
}

export type ConversationResumeResolution =
  | {
      kind: "continue";
      intent: Extract<ResumeIntent, { kind: "reopen-terminal" }>;
      persistedTaskCwd?: string;
    }
  | { kind: "handled"; result: ConversationResumeResult };

export interface ConversationResumeOptions {
  conversationId: string;
  registeredTaskId: string;
  taskParams: TaskStartRequest;
  agentName: string;
  piDir: string;
  artifactsDir: string;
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

export function resolveConversationResume({
  conversationId,
  registeredTaskId,
  taskParams,
  agentName,
  piDir,
  artifactsDir,
  extensionPiDir,
  ctx,
  backgroundTasks,
  deliveryGuard,
  registryEntryStatus,
  resultInjection,
}: ConversationResumeOptions): ConversationResumeResolution {
  const id = registeredTaskId;
  const sessionName = conversationId;
  const previous = findTaskSessionHistory(piDir, id);
  const repairedPrevious = previous
    ? repairTaskSessionRef(piDir, previous)
    : undefined;
  let persistedTaskCwd = repairedPrevious?.cwd ?? previous?.cwd;
  const resumeSessionRef = repairedPrevious?.sessionRef;
  const metadataAgent = previous?.agentType;
  if (metadataAgent && metadataAgent !== agentName) {
    return {
      kind: "handled",
      result: taskRejectionToToolResult({
        code: "conversation_agent_mismatch",
        conversationId,
        expectedAgentType: metadataAgent,
        requestedAgentType: agentName,
      }),
    };
  }

  const entry = readRegistry(piDir).find((candidate) => candidate.id === id);
  if (entry?.comparisonGroupId || repairedPrevious?.comparisonGroupId) {
    return {
      kind: "handled",
      result: taskRejectionToToolResult({
        code: "resume_unsupported_for_compare",
        taskId: id,
      }),
    };
  }
  persistedTaskCwd = entry?.cwd ?? persistedTaskCwd;
  if (entry?.cleanupPending) {
    return {
      kind: "handled",
      result: taskRejectionToToolResult({
        code: "cleanup_pending",
        subject: "conversation",
        target: conversationId,
        taskId: id,
      }),
    };
  }
  const entryStatus = entry ? registryEntryStatus(entry) : "missing";
  if (entryStatus === "unavailable") {
    return {
      kind: "handled",
      result: taskRejectionToToolResult({
        code: "herdr_temporarily_unavailable",
        subject: "conversation",
      }),
    };
  }
  if (entry && entryStatus === "alive") {
    if (taskParams.background === false) {
      return {
        kind: "handled",
        result: taskRejectionToToolResult({
          code: "active_task_cannot_run_foreground",
          subject: "conversation",
          reference: conversationId,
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
      conversationId,
      ...durableParentOf(sessionViewOf(ctx)),
      ...carriedTrackerState(prior, entry),
      // Keep the task's own ceiling and retry allowance across a reattach;
      // the rebuilt tracker has no relaunch closure, so it never retries
      // this process (documented restored-task scope).
      ...restoredRetryState(entry),
    };
    backgroundTasks.set(id, bgtask);
    deliveryGuard.track(id, sessionViewOf(ctx));
    transferTaskOwnership(extensionPiDir, entry, sessionViewOf(ctx));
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
          subject: "conversation",
          reference: conversationId,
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
            text: `Resumed conversation "${conversationId}" via ${sessionName} and delivered the follow-up prompt. The subagent is running in background and will notify on completion.`,
          },
        ],
        details: {
          task_id: id,
          agent_type: agentName,
          description: taskParams.description,
          conversation_id: conversationId,
          tmux_session: sessionName,
          background: true,
        },
      },
    };
  }

  const parsedTaskId = parseTaskId(id);
  const conversationSlug = parseConversationSlug(conversationId);
  const sessionFile = parseSessionFilePath(resumeSessionRef);
  if (!parsedTaskId || !sessionFile) {
    return {
      kind: "handled",
      result: taskRejectionToToolResult({
        code: "conversation_session_file_missing",
        conversationId,
      }),
    };
  }

  return {
    kind: "continue",
    intent: {
      kind: "reopen-terminal",
      id: parsedTaskId,
      sessionName,
      sessionFile,
      ...(conversationSlug !== undefined ? { conversationId: conversationSlug } : {}),
      ...(persistedTaskCwd !== undefined ? { persistedCwd: persistedTaskCwd } : {}),
    },
    persistedTaskCwd,
  };
}
