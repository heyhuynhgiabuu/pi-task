import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { err, ok, type Result, type TaskRejection } from "../domain/result.js";
import { sessionViewOf, type DeliveryGuard } from "../panel/delivery.js";
import { steerRunningBackgroundTask } from "../subagent/steer.js";
import type { TaskStartRequest } from "../task-control.js";
import { buildTaskFollowUpPrompt } from "../tool/index.js";
import type { BackgroundTask, RegistryEntry } from "../types.js";
import { durableParentOf, transferTaskOwnership } from "./ownership.js";
import { restoredRetryState } from "./retry.js";
import {
  carriedTrackerState,
  grantFollowUpBudget,
  snapshotPiTurns,
} from "./turn-budget.js";

export interface LiveReattachOptions {
  subject: "task" | "conversation";
  reference: string;
  id: string;
  sessionName: string;
  entry: RegistryEntry;
  registryEntry: RegistryEntry | undefined;
  trackerConversationId: string | undefined;
  resultAgentType: string;
  resultDescription: string;
  resultConversationId: string | undefined;
  successText: string;
  taskParams: TaskStartRequest;
  artifactsDir: string;
  extensionPiDir: string;
  ctx: ExtensionContext;
  backgroundTasks: Map<string, BackgroundTask>;
  deliveryGuard: DeliveryGuard;
  resultInjection?: string;
}

export interface LiveReattachToolResult {
  content: [{ type: "text"; text: string }];
  details: Record<string, unknown>;
}

/**
 * Reattach an in-memory tracker to an already-running terminal background
 * task, steer the follow-up prompt into the live child, and renew the soft
 * turn budget only if steering succeeds.
 */
export function reattachAndSteerLiveTask(
  options: LiveReattachOptions,
): Result<LiveReattachToolResult, TaskRejection> {
  if (options.taskParams.background === false) {
    return err({
      code: "active_task_cannot_run_foreground",
      subject: options.subject,
      reference: options.reference,
      taskId: options.id,
    });
  }

  // The reattached tracker replaces any in-memory one: carry its lifetime
  // counters and request budget through, so a failed follow-up changes
  // nothing. The lifetime turn count is snapshotted BEFORE the synchronous
  // steer so the child's reaction to the follow-up is never baselined.
  const prior = options.backgroundTasks.get(options.id);
  const turnSnapshot = snapshotPiTurns(
    options.artifactsDir,
    options.id,
    options.sessionName,
  );
  const bgtask: BackgroundTask = {
    dir: options.artifactsDir,
    cwd: options.entry.cwd,
    agentType: options.entry.agentType,
    sessionName: options.sessionName,
    paneId: options.entry.handle?.resourceId ?? options.entry.paneId,
    handle: options.entry.handle,
    backend: options.entry.handle?.backend ?? "tmux",
    originalPane: null,
    description: options.taskParams.description || options.entry.description,
    startedAt: options.entry.startedAt,
    maxTurns: options.entry.maxTurns,
    conversationId: options.trackerConversationId,
    ...durableParentOf(sessionViewOf(options.ctx)),
    ...carriedTrackerState(prior, options.registryEntry),
    // Keep the task's own ceiling and retry allowance across a reattach:
    // they are properties of the task, not of the interaction. The rebuilt
    // tracker has no relaunch closure, so it still never retries this
    // process (documented restored-task scope).
    ...(options.registryEntry ? restoredRetryState(options.registryEntry) : {}),
  };
  options.backgroundTasks.set(options.id, bgtask);
  options.deliveryGuard.track(options.id, sessionViewOf(options.ctx));
  transferTaskOwnership(
    options.extensionPiDir,
    options.registryEntry,
    sessionViewOf(options.ctx),
  );
  const steerResult = steerRunningBackgroundTask(
    bgtask.paneId,
    buildTaskFollowUpPrompt({
      prompt: options.taskParams.prompt,
      parentContext: options.taskParams.parent_context,
      proposedChanges: options.taskParams.proposed_changes,
      ...(options.resultInjection ? { results: options.resultInjection } : {}),
    }),
    bgtask.handle,
  );
  if (!steerResult.ok) {
    return err({
      code: "resume_steering_failed",
      subject: options.subject,
      reference: options.reference,
      reason: steerResult.reason,
    });
  }

  // The follow-up is delivered: it is a new explicit request, so renew the
  // soft turn budget (never on a failed steer). Persistence is best-effort.
  grantFollowUpBudget(options.extensionPiDir, options.id, bgtask, turnSnapshot);

  return ok({
    content: [{ type: "text", text: options.successText }],
    details: {
      task_id: options.id,
      agent_type: options.resultAgentType,
      description: options.resultDescription,
      conversation_id: options.resultConversationId,
      tmux_session: options.sessionName,
      background: true,
    },
  });
}
