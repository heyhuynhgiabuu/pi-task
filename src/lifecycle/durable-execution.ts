/**
 * The durable execution backend: subagent work runs as pi-durable
 * conversations over SQLite (see src/subagent/durable.ts), so a parent crash
 * no longer loses in-flight children the way the SDK backend does.
 *
 * Receipts, history rows, widget rows, and delivery deliberately reuse the
 * SDK machinery (startSdkBackgroundTask, buildTaskEnvelope, completion
 * delivery) — only the child runtime differs.
 */

import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  type DurableModelsFactory,
  type DurableRuntimeModelRegistry,
  type DurableUsage,
  durableRequestId,
  durableSessionStore,
  resolveDurableStorePath,
  inspectDurableDatabasePath,
  abortDurableTask,
  DurableTaskCancelledError,
  DurableTaskTimeoutError,
  inspectDurableTaskAdmission,
  isDurableStorageFailure,
  parseDurableThinkingLevel,
  releaseUnadmittedDurableRun,
  resumeDurableTasks,
  runDurableTask,
} from "../subagent/durable.js";
import { fallbackSuccessNotice } from "../model-failover.js";
import { recordChildSpend } from "./child-spend.js";
import {
  acquireDurableStoreLock,
  durableOwnerLivenessOf,
  isDurableStoreLockedError,
  probeDurableStoreHolder,
  type DurableLockHolder,
  type DurableOwnerLiveness,
} from "../subagent/durable-store-lock.js";
import { gptConfigFastEnabled } from "../fast-mode.js";
import {
  failUnadmittedTaskSessionHistory,
  findTaskSessionHistory,
  readTaskSessionHistory,
  upsertTaskSessionHistory,
} from "../conversation.js";
import { decodeTaskRecord } from "../domain/lifecycle.js";
import { assertNever } from "../domain/result.js";
import type {
  TaskSessionHistoryEntry,
  BackgroundTask,
  CompletionDeliveryOutcome,
} from "../types.js";
import { armableTimeoutMs } from "../subagent/runSdk.js";
import { resolveTaskTimeoutMs } from "../helpers.js";
import {
  assessTaskResult,
  buildTaskEnvelope,
  envHardTimeoutMs,
  formatMs,
  formatTaskIdPointer,
  taskStateLine,
  parseResultXml,
  structuredResultPayload,
  taskResultContentText,
  type AgentConfig,
} from "../helpers.js";
import { sessionViewOf, type DeliveryGuard } from "../panel/delivery.js";
import { truncateResultText } from "../result-passing.js";
import { durableParentOf } from "./ownership.js";
import { planTaskRetry, type TaskRetryPlan } from "./retry.js";
import type { TaskWidgetController } from "./widget.js";
import { DurableTranscript, type DurableChildAgent } from "../panel/durable-transcript.js";
import { isProcessAliveOrUnknown } from "../process.js";
import type { TranscriptItem } from "../panel/transcript.js";
import type { ChildUsageMetadata } from "../panel/child-metadata.js";
import { startSdkBackgroundTask, reportDurableRecordFailure } from "../subagent/sdkBackground.js";
import { ignoreStaleExtensionCtx } from "../stale-ctx.js";
import { completionDeliveryId, sendCompletionNotice } from "./completion.js";

export interface DurableTaskExecutionOptions {
  id: string;
  agent: AgentConfig;
  description: string;
  sessionName: string;
  prompt: string;
  cwd: string;
  ctx: ExtensionContext;
  pi: ExtensionAPI;
  piDir: string;
  artifactsDir: string;
  conversationId?: string;
  toolCallId?: string;
  signal?: AbortSignal;
  /** Mirror the parent's fast mode onto the child's Codex requests. */
  fast?: boolean;
  /** Parent extension module entry paths by tool name, for bridgeable research tools. */
  parentExtensionToolSources?: Record<string, string>;
  isBackground: boolean;
  /** Per-task wall-clock ceiling in minutes (per-call param, else agent frontmatter). */
  timeoutMinutes?: number;
  /** Retry allowance for provider/transient failures (agent frontmatter `max_retries:`). */
  maxRetries?: number;
  /** Warn the user without a model turn (a dropped warning must never fail a task). */
  notifyUser?: (text: string) => void;
  backgroundTasks: Map<string, BackgroundTask>;
  foregroundTasks: Map<string, BackgroundTask>;
  deliveryGuard: DeliveryGuard;
  taskWidget: TaskWidgetController;
  clearTaskWidgetIfIdle: () => void;
  ensureTaskWidget: () => void;
  enqueueDelivery: (
    delivery: () => CompletionDeliveryOutcome | void,
    deliveryId: string,
  ) => void;
  /** Runner injection for lifecycle tests; production uses runDurableTask. */
  runTask?: typeof runDurableTask;
}

/**
 * A durable retry is a NEW submission on the same child, so its idempotency key
 * must be one the harness has never seen: a reused id is deduped against the
 * failed attempt and never runs. It carries no resume meaning. The `:call:`
 * shape keeps `taskIdFromRequestId` able to name the task on a legacy recovery.
 */
function durableRetryRequestId(
  taskId: string,
  toolCallId: string | undefined,
  retry: number,
): string {
  return durableRequestId(taskId, `${toolCallId ?? "retry"}-retry-${retry}`);
}

/** Wait out a retry backoff, ending early when the task is cancelled meanwhile. */
function retryBackoffWait(delayMs: number, signal: AbortSignal): Promise<void> {
  // Adding a listener to an already-aborted signal never fires, so short-circuit
  // rather than sleeping the whole backoff before the cancel is noticed.
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, delayMs);
    timer.unref?.();
    signal.addEventListener("abort", done, { once: true });
  });
}

/** Appended to a failure notice when the durable store, not the task, failed. */
const STORAGE_FAILURE_NOTE =
  "The durable store failed mid-run, so this says nothing about the task itself. " +
  "The run is kept: it resumes when Pi next opens the store, and its result is delivered after a Pi restart.";

/**
 * The hard-timeout ceiling as a limit in ms, or undefined when it is disabled
 * (`PI_TASK_HARD_TIMEOUT_MINUTES=0`). Durable children are not killed by the
 * terminal polling loop, so the durable lifecycle arms its own timer.
 */
function hardTimeoutLimitMs(): number | undefined {
  return armableTimeoutMs(envHardTimeoutMs());
}

function timeoutMessage(limitMs: number): string {
  return `Durable subagent exceeded the hard timeout of ${formatMs(Math.round(limitMs))} (PI_TASK_HARD_TIMEOUT_MINUTES or the task's own timeout_minutes).`;
}

function failurePhase(error: unknown): "cancelled" | "timeout" | "failed" {
  if (error instanceof DurableTaskTimeoutError) return "timeout";
  return error instanceof DurableTaskCancelledError ? "cancelled" : "failed";
}

function failureMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return isDurableStorageFailure(error) ? `${message}\n\n${STORAGE_FAILURE_NOTE}` : message;
}

/** States that end a run with nothing owed: there is no answer to continue. */
const NOTHING_OWED_RE = /\b(?:nothing_to_answer|turn_limit)\b/i;

/**
 * Whether the failed attempt died OWING an answer, so its retry continues the
 * child's context instead of handing it the original prompt again. Every
 * durable failure pi-task retries (a provider/transient failure or the
 * wall-clock ceiling) ends the run mid-generation; a settle that says the run
 * ended `nothing_to_answer`/`turn_limit` owes nothing, so the prompt is the
 * right draft for it. The bridge also falls back to the prompt once when a
 * continue turns out to settle `nothing_to_answer` anyway.
 */
export function retryContinuesContext(error: unknown): boolean {
  if (failurePhase(error) === "timeout") return true;
  return !NOTHING_OWED_RE.test(failureMessage(error));
}

export function formatDurableBackgroundReceipt(id: string): string {
  return [
    taskStateLine(id, "running"),
    `Task ${id} is running on the durable backend.`,
    "Its work is committed to durable storage: if this Pi process dies, the next one resumes and delivers the result.",
    "Results are delivered automatically; do not poll.",
  ].join("\n");
}

/**
 * Retry bookkeeping carried onto a recovery notice, read from the history row.
 * A task that never retried carries nothing, so its notice is unchanged.
 */
function recoveredRetryDetails(
  history: TaskSessionHistoryEntry | undefined,
): Record<string, unknown> {
  if (history === undefined || history.retryCount === undefined) return {};
  return {
    retry_count: history.retryCount,
    ...(history.lastRetryReason !== undefined
      ? { last_retry_reason: history.lastRetryReason }
      : {}),
  };
}

/**
 * The one line a recovery failure notice adds when the row shows a retry was
 * scheduled or in flight: the crash window between a retry decision and its
 * child settling. Empty when no retry was pending, so an ordinary crash reads
 * exactly as before.
 */
function interruptedRetryLine(history: TaskSessionHistoryEntry | undefined): string {
  if (history === undefined) return "";
  if (history.retryCount === undefined || history.retryCount <= 0) return "";
  if (history.lastRetryReason === undefined) return "";
  return `\n\nA retry (retry ${history.retryCount} of ${history.maxRetries ?? "?"}) was scheduled or in flight when Pi exited; it did not survive the restart.`;
}

/**
 * A history row whose child may live in a durable store: a durable row, or a
 * legacy row from before `backend` was recorded that has no pane or handle.
 */
function mayHaveDurableChild(history: TaskSessionHistoryEntry): boolean {
  const decoded = decodeTaskRecord(history);
  if (!decoded.ok) return false;
  const { child } = decoded.value;
  switch (child.kind) {
    case "durable":
      return true;
    case "sdk":
      return child.backend === undefined;
    case "terminal-pi":
    case "terminal-claude":
      return false;
    default:
      return assertNever(child);
  }
}

/**
 * Finish submissions a previous process left running on this repo's durable
 * storage and deliver their results: recovered answers become task-complete
 * messages (guarded by session ownership), failures become failure messages.
 * Best-effort end to end — a history write failure never blocks delivery.
 */
export async function resumeDurableAfterRestart(deps: {
  pi: ExtensionAPI;
  piDir: string;
  /** Current session id; another session's tasks are left to that session. */
  sessionId?: string;
  /** Test seams, mirroring the controller's open options. */
  databasePath?: string;
  /**
   * Report a store that could not be resumed (unreadable, owned by another
   * live process) while the others still resume. Without it, the first such
   * failure is rethrown after every store was tried.
   */
  onStoreFailure?: (databasePath: string, error: unknown) => void;
  models?: DurableModelsFactory;
  modelRegistry?: DurableRuntimeModelRegistry;
  /** Test seam for the abort the recovery ceiling issues. */
  abortTask?: typeof abortDurableTask;
  /** Restore the non-focusing task row before attaching its live transcript. */
  onTaskResumed?: (
    taskId: string,
    history: TaskSessionHistoryEntry | undefined,
    conversationId: string,
  ) => void;
  onTaskProgress?: (
    taskId: string,
    items: readonly TranscriptItem[],
    toolUses: number,
    /** The child conversation's own `pi.agent` state, when it has one. */
    agent?: DurableChildAgent,
    metadata?: ChildUsageMetadata,
  ) => void;
  onTaskWatchError?: (
    taskId: string,
    items: readonly TranscriptItem[],
    toolUses: number,
    error: unknown,
  ) => void;
  /** The parent session's entries, to net recovered spend against what it already holds. */
  sessionEntries?: () => readonly unknown[];
  onTaskSettled?: (
    taskId: string,
    history: TaskSessionHistoryEntry | undefined,
    status: "done" | "failed" | "cancelled" | "timeout",
  ) => void;
  enqueueDelivery?: (
    deliveryId: string,
    delivery: () => CompletionDeliveryOutcome | void,
  ) => void;
}): Promise<ReadonlySet<string>> {
  const { pi, piDir, sessionId } = deps;
  const durableTaskIds = new Set<string>();
  const bookRecoveredSpend = (taskId: string, usage: DurableUsage | undefined) => {
    if (!deps.sessionEntries) return;
    try {
      recordChildSpend(pi, deps.sessionEntries(), taskId, usage);
    } catch {
      // Spend accounting must not change a recovered task's outcome.
    }
  };
  // Opening a store claims it for this process (one owner per store), so only
  // the stores holding this session's own running work are opened; any other
  // session's store is left to that session. Unattributed work in an opened
  // store is still resumed by its open.
  const ownRunning = readTaskSessionHistory(piDir).filter((history) =>
    history.status === "running" &&
    mayHaveDurableChild(history) &&
    (history.ownerSessionId === undefined || history.ownerSessionId === sessionId)
  );
  if (ownRunning.length === 0) return durableTaskIds;
  // Recorded stores are resolved inside the loop, so one bad path fails only its store.
  const recordedStores = deps.databasePath !== undefined
    ? [undefined]
    : [...new Set(ownRunning.map((history) => history.durableStore))];
  const notify = (
    deliveryId: string,
    content: string,
    details: Record<string, unknown>,
  ) => {
    const deliver = (): CompletionDeliveryOutcome | void =>
      sendCompletionNotice(pi, {
        customType: "task-complete",
        content,
        display: true,
        details: { ...details, completion_delivery_id: deliveryId },
      });
    if (deps.enqueueDelivery) deps.enqueueDelivery(deliveryId, deliver);
    else deliver();
  };
  const owned = (taskId: string): TaskSessionHistoryEntry | "other-session" | undefined => {
    const history = findTaskSessionHistory(piDir, taskId);
    // Another session's task belongs to that session's resume pass.
    if (history?.ownerSessionId !== undefined && history.ownerSessionId !== sessionId) {
      return "other-session";
    }
    return history;
  };

  const resumedTranscripts = new Map<string, DurableTranscript>();
  const resumedHistory = new Map<string, TaskSessionHistoryEntry | undefined>();
  const authorizedTasks = new Set<string>();
  // A recovered run keeps no in-process timer from before the restart. Its
  // ceiling restarts here: Pi's downtime must not time out work that could not
  // run while Pi was down.
  const recoveryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const timedOutRecovered = new Map<string, number>();
  const armRecoveryTimeout = (taskId: string, limitMs: number) => {
    const timer = setTimeout(() => {
      timedOutRecovered.set(taskId, limitMs);
      // abortDurableTask reports a missing child by returning a message: nothing
      // was aborted, so it was no timeout. A throw is handled below.
      void (deps.abortTask ?? abortDurableTask)(piDir, taskId, {
        databasePath: deps.databasePath,
        modelRegistry: deps.modelRegistry,
      }).then(
        (problem) => { if (problem !== null) timedOutRecovered.delete(taskId); },
        () => {
          // A throw cannot tell an abort that never reached the child from one
          // that took effect and then failed. Keep the flag so a cancellation
          // that does land is reported as this timeout, and arm the ceiling
          // again in case the run is still going.
          if (authorizedTasks.has(taskId)) armRecoveryTimeout(taskId, limitMs);
        },
      );
    }, limitMs);
    timer.unref();
    clearTimeout(recoveryTimers.get(taskId));
    recoveryTimers.set(taskId, timer);
  };
  const hooks: Parameters<typeof resumeDurableTasks>[1] = {
    shouldRecover: (taskId, requestId) => {
      const history = owned(taskId);
      if (history === "other-session") return false;
      if (!history) return true;
      return history.status === "running" &&
        (history.durableRequestId === undefined || history.durableRequestId === requestId);
    },
    requestIdForTask: (taskId) => {
      const history = owned(taskId);
      return history && history !== "other-session"
        ? history.durableRequestId
        : undefined;
    },
    onActive: (taskId, conversationId) => {
      durableTaskIds.add(taskId);
      const history = owned(taskId);
      if (history === "other-session") return false;
      const durableHistory = history && history.backend !== "durable"
        ? { ...history, backend: "durable" as const }
        : history;
      if (durableHistory && durableHistory !== history) {
        try {
          upsertTaskSessionHistory(piDir, durableHistory);
        } catch {
          // In-memory discovery still protects this task from stale-SDK reconciliation.
        }
      }
      resumedHistory.set(taskId, durableHistory);
      authorizedTasks.add(taskId);
      // A recovered task re-arms its own persisted ceiling when it has one;
      // only a legacy entry falls back to the global PI_TASK_HARD_TIMEOUT_MINUTES.
      // The persisted number is the raw minutes→ms product, so clamp it the
      // way the launch path does (armableTimeoutMs) — a corrupt or >2^31-1
      // value would otherwise coerce setTimeout to 1 ms and insta-kill the
      // recovered run.
      const persistedCeiling = durableHistory?.timeoutMs;
      const limitMs =
        persistedCeiling !== undefined &&
        Number.isFinite(persistedCeiling) &&
        persistedCeiling > 0
          ? (armableTimeoutMs(persistedCeiling) ?? hardTimeoutLimitMs())
          : hardTimeoutLimitMs();
      if (limitMs !== undefined) armRecoveryTimeout(taskId, limitMs);
      try {
        deps.onTaskResumed?.(taskId, durableHistory, conversationId);
      } catch {
        // A UI restore failure must not prevent the durable submission resuming.
      }
      return true;
    },
    onView: (taskId, view) => {
      const existing = resumedTranscripts.get(taskId);
      const transcript = existing ?? new DurableTranscript(view);
      if (existing) transcript.apply(view);
      resumedTranscripts.set(taskId, transcript);
      deps.onTaskProgress?.(
        taskId,
        transcript.items(),
        transcript.toolCallCount(),
        transcript.agentState(),
        transcript.usageMetadata(),
      );
    },
    onWatchError: (taskId, error) => {
      if (!authorizedTasks.has(taskId)) return;
      const transcript = resumedTranscripts.get(taskId);
      deps.onTaskWatchError?.(
        taskId,
        transcript?.items() ?? [],
        transcript?.toolCallCount() ?? 0,
        error,
      );
    },
    onSettled: (taskId, status) => {
      clearTimeout(recoveryTimers.get(taskId));
      recoveryTimers.delete(taskId);
      // onCancelled has already reported it; settling is the last hook.
      const timedOut = timedOutRecovered.delete(taskId);
      if (!authorizedTasks.delete(taskId)) return;
      const history = resumedHistory.get(taskId);
      resumedHistory.delete(taskId);
      resumedTranscripts.delete(taskId);
      try {
        deps.onTaskSettled?.(taskId, history, timedOut && status === "cancelled" ? "timeout" : status);
      } catch {
        // A UI cleanup failure must not alter the recovered result.
      }
    },
    onRecovered: (taskId, output, usage) => {
      bookRecoveredSpend(taskId, usage);
      const history = owned(taskId);
      if (history === "other-session" || (history && history.status !== "running")) return;
      const modelUsed =
        history?.model ?? Object.keys(usage?.models ?? {}).at(-1) ?? history?.primaryModel;
      const fallbackNotice =
        history?.failoverTrail && history.failoverTrail.length > 0 && output.trim()
          ? fallbackSuccessNotice(modelUsed ?? "fallback", history.failoverTrail)
          : undefined;
      const deliveredOutput = fallbackNotice ? `${output}\n\n${fallbackNotice}` : output;
      const parsed = parseResultXml(deliveredOutput);
      const assessment = assessTaskResult(parsed);
      if (history) {
        try {
          upsertTaskSessionHistory(piDir, {
            ...history,
            ...(modelUsed !== undefined ? { model: modelUsed } : {}),
            status: "done",
            reportedStatus: assessment.reportedStatus,
            rawStatus: assessment.rawStatus,
            resultValid: assessment.valid,
            completedAt: Date.now(),
            // A recovered run's answer comes from SQLite; record it here so a
            // later `results_from` does not need the store.
            ...(deliveredOutput.trim()
              ? { resultText: truncateResultText(deliveredOutput.trim()) }
              : {}),
          });
        } catch {
          // History is best-effort; delivery below still runs.
        }
      }
      const baseSummary = taskResultContentText(parsed, assessment) || deliveredOutput.trim();
      const summary =
        fallbackNotice && baseSummary && !baseSummary.includes(fallbackNotice)
          ? `${baseSummary}\n\n${fallbackNotice}`
          : baseSummary;
      notify(
        completionDeliveryId(taskId, history?.startedAt ?? Date.now()),
        `${taskStateLine(taskId, "done")}\nBackground task ${taskId} (durable) resumed after restart and finished.\n\n${summary}`,
        {
          usage,
          agent_type: history?.agentType ?? "task",
          description: history?.description ?? "",
          phase: "done",
          execution_phase: "done",
          status: assessment.reportedStatus,
          reported_status: assessment.reportedStatus,
          raw_status: assessment.rawStatus,
          result_valid: assessment.valid,
          result: deliveredOutput,
          summary: parsed.summary,
          findings: parsed.findings,
          evidence: parsed.evidence,
          files: parsed.files,
          caveats: parsed.caveats,
          next_steps: parsed.next_steps,
          background: true,
          backend: "durable",
          task_id: taskId,
          resumed: true,
          structured_result: structuredResultPayload(assessment),
          full_output: parsed.raw.trim() || deliveredOutput.trim(),
          ...recoveredRetryDetails(history),
        },
      );
    },
    onCancelled: (taskId, reason, usage) => {
      bookRecoveredSpend(taskId, usage);
      const timeoutLimitMs = timedOutRecovered.get(taskId);
      const timedOut = timeoutLimitMs !== undefined;
      const phase = timedOut ? "timeout" as const : "cancelled" as const;
      const history = owned(taskId);
      if (history === "other-session" || (history && history.status !== "running")) return;
      if (history) {
        try {
          upsertTaskSessionHistory(piDir, {
            ...history,
            status: phase,
            completedAt: Date.now(),
          });
        } catch {
          // History is best-effort.
        }
      }
      notify(
        completionDeliveryId(taskId, history?.startedAt ?? Date.now()),
        `${taskStateLine(taskId, phase)}\nBackground task ${taskId} (durable) ${timedOut ? "timed out" : "was cancelled"}.\n\n${timedOut ? timeoutMessage(timeoutLimitMs) : reason}`,
        {
          agent_type: history?.agentType ?? "task",
          description: history?.description ?? "",
          phase,
          execution_phase: phase,
          status: "unknown",
          reported_status: "unknown",
          result_valid: false,
          background: true,
          backend: "durable",
          task_id: taskId,
          resumed: true,
          error: reason,
          ...(usage ? { usage } : {}),
        },
      );
    },
    onFailed: (taskId, reason, usage) => {
      bookRecoveredSpend(taskId, usage);
      const history = owned(taskId);
      if (history === "other-session" || (history && history.status !== "running")) return;
      if (history) {
        try {
          upsertTaskSessionHistory(piDir, {
            ...history,
            status: "failed",
            completedAt: Date.now(),
          });
        } catch {
          // History is best-effort.
        }
      }
      notify(
        completionDeliveryId(taskId, history?.startedAt ?? Date.now()),
        `${taskStateLine(taskId, "failed")}\nBackground task ${taskId} (durable) did not survive the restart.${interruptedRetryLine(history)}\n\n${reason}`,
        {
          agent_type: history?.agentType ?? "task",
          description: history?.description ?? "",
          phase: "failed",
          status: "unknown",
          result_valid: false,
          background: true,
          backend: "durable",
          task_id: taskId,
          resumed: true,
          error: reason,
          ...(usage ? { usage } : {}),
          ...recoveredRetryDetails(history),
        },
      );
    },
  };
  const fast = (typeof deps.pi.getFlag === "function" && deps.pi.getFlag("fast") === true) ||
    gptConfigFastEnabled(
      typeof deps.pi.getSettings === "function"
        ? (deps.pi.getSettings() as Record<string, unknown> | undefined)
        : undefined,
    );
  // One store's failure (unreadable, owned by a live process) must not keep
  // the others from resuming; the first failure is reported afterwards.
  let firstFailure: { error: unknown } | undefined;
  for (const durableStore of recordedStores) {
    let databasePath = "";
    try {
      databasePath = deps.databasePath ?? resolveDurableStorePath(piDir, durableStore);
      const storage = inspectDurableDatabasePath(databasePath);
      if (storage.kind === "missing") continue;
      if (storage.kind === "unreadable") throw storage.error;
      await resumeDurableTasks(piDir, hooks, {
        databasePath,
        models: deps.models,
        modelRegistry: deps.modelRegistry,
        fast,
      });
    } catch (error) {
      if (deps.onStoreFailure) deps.onStoreFailure(databasePath, error);
      else firstFailure ??= { error };
    }
  }
  if (firstFailure) throw firstFailure.error;
  return durableTaskIds;
}

/**
 * Clear running history only when the exact durable request is known not to
 * have been admitted. A missing store proves no child submission survived;
 * unreadable storage and legacy records without an exact request stay intact.
 */
export async function reconcileUnadmittedDurableTasks(deps: {
  piDir: string;
  sessionId?: string;
  recoveredTaskIds: ReadonlySet<string>;
  activeTaskIds?: ReadonlySet<string>;
  isProcessAlive?: (pid: number) => boolean;
  databasePath?: string;
  models?: DurableModelsFactory;
  modelRegistry?: DurableRuntimeModelRegistry;
}): Promise<string[]> {
  const reconciled: string[] = [];
  const isProcessAlive = deps.isProcessAlive ?? isProcessAliveOrUnknown;
  // A store's lock is probed once, not once per row: every row of a store gets
  // the same verdict from it.
  const storeProbes = new Map<string, Promise<DurableLockHolder | undefined>>();
  const probeStore = (databasePath: string): Promise<DurableLockHolder | undefined> => {
    const cached = storeProbes.get(databasePath);
    if (cached) return cached;
    const probe = probeDurableStoreHolder(databasePath);
    storeProbes.set(databasePath, probe);
    return probe;
  };
  const storePathOf = (durableStore: string | undefined): string | undefined => {
    try {
      return deps.databasePath ?? resolveDurableStorePath(deps.piDir, durableStore);
    } catch {
      // A recorded store outside `durable/` cannot be probed; the pid decides.
      return undefined;
    }
  };
  /**
   * Owner liveness for a durable row. The store lock outranks the pid, so a
   * recycled pid cannot keep a dead owner's row alive. `unknown` is an absent
   * pid: the row-dependent rules below treat it exactly as they always have.
   */
  const ownerAliveFor = async (history: TaskSessionHistoryEntry): Promise<DurableOwnerLiveness> => {
    const databasePath = storePathOf(history.durableStore);
    return durableOwnerLivenessOf({
      holder: databasePath === undefined ? undefined : await probeStore(databasePath),
      ownerPid: history.ownerPid,
      isProcessAlive,
    });
  };
  for (const history of readTaskSessionHistory(deps.piDir)) {
    // Terminal/SDK rows keep pid-only semantics: this is durable-only.
    if (history.backend !== "durable") continue;
    const ownerLiveness = await ownerAliveFor(history);
    if (
      history.status !== "running" ||
      deps.recoveredTaskIds.has(history.id) ||
      deps.activeTaskIds?.has(history.id) ||
      (history.ownerSessionId !== undefined &&
        (deps.sessionId === undefined ||
          deps.sessionId === "" ||
          history.ownerSessionId !== deps.sessionId)) ||
      ownerLiveness === "alive"
    ) {
      continue;
    }

    const admission = await inspectDurableTaskAdmission(
      deps.piDir,
      history.id,
      history.durableRequestId,
      {
        databasePath: deps.databasePath,
        models: deps.models,
        modelRegistry: deps.modelRegistry,
      },
    );
    if (admission.kind !== "unadmitted") continue;
    if (admission.reason === "submission-missing") {
      // A reservation can still be between reserve and submit in a live owner.
      // Only a positively dead process makes this admission-only record stale.
      if (
        !history.durableRequestId ||
        history.ownerPid === undefined ||
        ownerLiveness !== "dead"
      ) continue;
      const released = await releaseUnadmittedDurableRun(
        deps.piDir,
        history.id,
        history.durableRequestId,
        history.ownerPid,
        {
          databasePath: deps.databasePath,
          models: deps.models,
          modelRegistry: deps.modelRegistry,
        },
      );
      if (!released) continue;
    }

    if (failUnadmittedTaskSessionHistory(
      deps.piDir,
      {
        id: history.id,
        status: history.status,
        durableRequestId: history.durableRequestId,
        ownerPid: history.ownerPid,
      },
      Date.now(),
    )) {
      reconciled.push(history.id);
    }
  }
  return reconciled;
}

export async function executeDurableTask({
  id,
  agent,
  description,
  sessionName,
  prompt,
  cwd,
  ctx,
  pi,
  piDir,
  artifactsDir,
  conversationId,
  toolCallId,
  signal,
  fast,
  parentExtensionToolSources,
  isBackground,
  timeoutMinutes,
  maxRetries,
  notifyUser,
  backgroundTasks,
  foregroundTasks,
  deliveryGuard,
  taskWidget,
  clearTaskWidgetIfIdle,
  ensureTaskWidget,
  enqueueDelivery,
  runTask: runTaskOverride,
}: DurableTaskExecutionOptions) {
  const owner = durableParentOf(sessionViewOf(ctx));
  // A resumed task stays in the store that holds its child (absent: legacy);
  // a new task goes to this session's own store.
  const existingHistory = findTaskSessionHistory(piDir, id);
  const durableStore = existingHistory?.durableStore ??
    (existingHistory && mayHaveDurableChild(existingHistory)
      ? undefined
      : durableSessionStore(owner.ownerSessionId));
  const databasePath = resolveDurableStorePath(piDir, durableStore);
  // Refuse before any receipt or history row: another live process owns the
  // store, so this run could neither start nor be resumed from here.
  try {
    (await acquireDurableStoreLock(databasePath))();
  } catch (error) {
    if (!isDurableStoreLockedError(error)) throw error;
    return {
      content: [{ type: "text" as const, text: `Durable task not started: ${error.message}` }],
      details: {
        task_id: id,
        background: isBackground,
        phase: "failed" as const,
        execution_phase: "failed" as const,
        status: "unknown",
        reported_status: "unknown",
        result_valid: false,
        backend: "durable" as const,
        error: error.message,
      },
      isError: true,
    };
  }
  const startedAt = Date.now();
  // Every attempt gets its own controller: a timeout aborts the one it fired
  // under, so rerunning with it would cancel the retry instantly.
  let runnerAbortController = new AbortController();
  // Per-task wall-clock ceiling (per-call param, else agent frontmatter),
  // falling back to the global PI_TASK_HARD_TIMEOUT_MINUTES ceiling.
  const taskCeiling = resolveTaskTimeoutMs(timeoutMinutes, envHardTimeoutMs());
  const taskTimeoutLimitMs = () => armableTimeoutMs(taskCeiling.timeoutMs);
  // Reads the current controller, so it stays bound across a retry.
  const forwardForegroundAbort = () => runnerAbortController.abort();
  const warn = (text: string): void => {
    // A warning must never change the outcome of the run that raised it.
    try {
      notifyUser?.(`[pi-task] ${text}`);
    } catch {
      // A warning that could not be shown is not a task failure.
    }
  };
  const model = agent.model;
  const sessionModel = ctx.model
    ? { provider: ctx.model.provider, modelId: ctx.model.id }
    : undefined;
  const requestedPrimaryModel =
    agent.modelSpecs?.[0]?.model ??
    model ??
    (sessionModel ? `${sessionModel.provider}/${sessionModel.modelId}` : undefined);
  const requestId = durableRequestId(id, toolCallId);
  /** Submission identity of the attempt in flight; a retry replaces it. */
  let attemptRequestId = requestId;
  const notify = (
    content: string,
    details: Record<string, unknown>,
  ): CompletionDeliveryOutcome | void =>
    sendCompletionNotice(pi, {
      customType: "task-complete",
      content,
      display: true,
      details: { ...details, completion_delivery_id: completionDeliveryId(id, startedAt) },
    });

  let progressTranscript: DurableTranscript | undefined;
  let terminalUsage: DurableUsage | undefined;
  let progressFailureShown = false;
  const updateTranscript = (items: readonly TranscriptItem[], toolUses: number) => {
    const task = backgroundTasks.get(id) ?? foregroundTasks.get(id);
    if (task) task.toolUses = toolUses;
    taskWidget.setLiveTranscript(
      id,
      items,
      toolUses,
      progressTranscript?.agentState(),
      progressTranscript?.usageMetadata(),
    );
  };
  const showProgressFailure = () => {
    if (progressFailureShown) return;
    progressFailureShown = true;
    updateTranscript(
      [
        ...(progressTranscript?.items() ?? []),
        {
          type: "system",
          text: "Live durable updates are unavailable; the task continues running.",
          timestamp: "",
        },
      ],
      progressTranscript?.toolCallCount() ?? 0,
    );
  };
  const historyBase = {
    id,
    agentType: agent.name,
    description,
    sessionName,
    startedAt,
    piDir,
    dir: artifactsDir,
    cwd,
    // upsert spread-merges: an explicit `undefined` would erase the child id a
    // previous attempt recorded, so a retry of a never-submitted run would
    // look like it had no child.
    ...(conversationId !== undefined ? { conversationId } : {}),
    background: isBackground,
    backend: "durable" as const,
    durableRequestId: requestId,
    ...(durableStore !== undefined ? { durableStore } : {}),
    ...(taskCeiling.timeoutMinutes !== undefined
      ? { timeoutMinutes: taskCeiling.timeoutMinutes, timeoutMs: taskCeiling.timeoutMs }
      : {}),
    ...(maxRetries !== undefined && maxRetries > 0 ? { maxRetries } : {}),
    ...owner,
    ownerPid: process.pid,
  };
  /**
   * Keep the history's exact submission identity on the attempt currently in
   * flight: a crash during a fallback attempt must recover that attempt, not
   * the settled primary it replaced.
   */
  let historyRequestId = requestId;
  const noteAttemptRequestId = (attemptRequestIdFromRunner: string) => {
    historyRequestId = attemptRequestIdFromRunner;
    try {
      upsertTaskSessionHistory(piDir, {
        ...historyBase,
        status: "running",
        durableRequestId: attemptRequestIdFromRunner,
      });
    } catch {
      // Best-effort; the in-flight attempt still settles normally.
    }
  };
  /**
   * Retry bookkeeping. `retryCount` is the number of retries already
   * scheduled, so it also indexes the next attempt. Only a background durable
   * run retries: a foreground run has a live caller waiting on its answer (and
   * `executeDurableTask` is never reached for a comparison sibling — the tool
   * layer rejects `compare` on the durable backend).
   */
  let retryCount = 0;
  let lastRetryReason: string | undefined;
  const retryAllowed = isBackground;
  /**
   * Everything an attempt owns is rebuilt here: a fresh controller (the failed
   * attempt's is aborted), the tracker's user-cancel handle re-bound to it, and
   * the per-attempt progress-failure latch.
   */
  const beginAttempt = (rebind: boolean) => {
    // A retry needs a controller of its own: the failed attempt's is aborted.
    if (rebind) {
      runnerAbortController = new AbortController();
      // A task-level retry starts from the primary model again, so clear any
      // failover trail recorded during the previous attempt.
      try {
        upsertTaskSessionHistory(
          piDir,
          {
            ...historyBase,
            status: "running",
            durableRequestId: historyRequestId,
            ...(requestedPrimaryModel !== undefined ? { model: requestedPrimaryModel } : {}),
          },
          {
            clear: [
              "failoverTrail",
              ...(requestedPrimaryModel === undefined ? (["model"] as const) : []),
            ],
          },
        );
      } catch (error) {
        reportDurableRecordFailure(error, "retry-reset", "Durable");
      }
    }
    progressFailureShown = false;
    // Re-bound in one place so a live `/task` cancel always reaches the
    // attempt that is actually running.
    const tracker = backgroundTasks.get(id);
    if (tracker) tracker.durableAbortController = runnerAbortController;
  };
  /** Classify a settled failure into a retry, or undefined when it is terminal. */
  const planRetry = (error: unknown): TaskRetryPlan | undefined => {
    if (!retryAllowed) return undefined;
    const phase = failurePhase(error);
    // A cancel is the user's decision and a storage failure leaves the run
    // resumable on disk; neither is re-run here.
    if (phase === "cancelled" || isDurableStorageFailure(error)) return undefined;
    return planTaskRetry({
      phase,
      // The timeout error carries the ceiling wording, a provider failure its
      // own message; the policy classifies either textually.
      content: failureMessage(error),
      maxRetries,
      retryCount,
      canRelaunch: true,
    });
  };
  /** Persist the retry onto the history entry (durable tasks have no registry row). */
  const recordRetry = (plan: TaskRetryPlan) => {
    retryCount = plan.attempt + 1;
    lastRetryReason = plan.reason;
    const tracker = backgroundTasks.get(id);
    if (tracker) tracker.retryCount = retryCount;
    try {
      upsertTaskSessionHistory(piDir, {
        ...historyBase,
        status: "running",
        durableRequestId: historyRequestId,
        retryCount,
        nextRetryAt: Date.now() + plan.delayMs,
        lastRetryReason: plan.reason,
      });
    } catch {
      // Best-effort: the in-memory count still drives the retry.
    }
  };
  /**
   * The retry state on the ONE completion notice a retried task delivers. A task
   * that never retried carries nothing, so an absent `max_retries` is unchanged.
   */
  const retryDetails = () => retryCount === 0
    ? {}
    : {
        retry_count: retryCount,
        ...(lastRetryReason !== undefined ? { last_retry_reason: lastRetryReason } : {}),
      };
  const bookSpend = (usage: DurableUsage | undefined) => {
    try {
      recordChildSpend(pi, ctx.sessionManager.getEntries(), id, usage);
    } catch {
      // Spend accounting must not change a task's outcome (the ctx may be stale).
    }
  };
  const runUntimed = (continueOnly: boolean) =>
    (runTaskOverride ?? runDurableTask)({
      piDir,
      taskId: id,
      task: prompt,
      requestId: attemptRequestId,
      databasePath,
      cwd,
      model,
      sessionModel,
      fast,
      thinkingLevel: parseDurableThinkingLevel(agent.thinking),
      modelSpecs: agent.modelSpecs,
      tools: agent.tools,
      parentExtensionToolSources,
      disallowedTools: agent.disallowedTools,
      // A retry of a run that died owing an answer continues the child's context
      // (`{ type: "continue" }`) instead of resending the prompt; the bridge
      // falls back to the prompt once if the context turns out to owe nothing.
      ...(continueOnly ? { continueOnly } : {}),
      // An empty body adds no section, matching the terminal backends.
      instructions: agent.body.trim() ? agent.body : undefined,
      readonly: agent.readonly,
      onTerminalUsage: (usage) => {
        terminalUsage = usage;
        bookSpend(usage);
      },
      onRequestId: noteAttemptRequestId,
      onFailover: (event) => {
        try {
          upsertTaskSessionHistory(piDir, {
            ...historyBase,
            status: "running",
            durableRequestId: historyRequestId,
            primaryModel: requestedPrimaryModel ?? event.primaryModel,
            model: event.model,
            failoverTrail: event.trail,
          });
        } catch (error) {
          reportDurableRecordFailure(error, "failover", "Durable");
        }
      },
      modelRegistry: ctx.modelRegistry,
      signal: runnerAbortController.signal,
      onView: (view) => {
        if (progressTranscript) progressTranscript.apply(view);
        else progressTranscript = new DurableTranscript(view);
        updateTranscript(progressTranscript.items(), progressTranscript.toolCallCount());
      },
      onWatchError: showProgressFailure,
      onSubmitted: (childConversationId) => {
        const task = backgroundTasks.get(id) ?? foregroundTasks.get(id);
        if (task) task.conversationId = childConversationId;
        historyBase.conversationId = childConversationId;
        try {
          upsertTaskSessionHistory(piDir, {
            ...historyBase,
            status: "running",
            durableRequestId: historyRequestId,
          });
        } catch {
          // Best-effort attribution; a settled completion writes it again.
        }
      },
    }).then((result) => {
      // The watcher saw run_end before cleanup; keep the measurement for read-only history.
      const tokensPerSecond = progressTranscript?.usageMetadata().latestTokensPerSecond;
      if (tokensPerSecond !== undefined) {
        try {
          upsertTaskSessionHistory(piDir, {
            ...historyBase,
            status: "running",
            durableRequestId: historyRequestId,
            tokensPerSecond,
          });
        } catch {
          // Best-effort presentation data; the final status write follows.
        }
      }
      // An empty answer stays empty so the caller reports the missing output.
      const output = result.fallback && result.answer.trim()
        ? `${result.answer}\n\n${fallbackSuccessNotice(result.fallback.model, result.fallback.trail)}`
        : result.answer;
      bookSpend(result.usage);
      return {
        output,
        usage: result.usage,
        model: result.model ?? result.fallback?.model ?? requestedPrimaryModel,
        failoverTrail: result.failoverTrail,
      };
    });
  // The ceiling covers the whole run, including model failover attempts. It
  // aborts through the runner's signal, which settles as a cancellation; the
  // flag tells that apart from a user cancel.
  const run = async () => {
    let pending: TaskRetryPlan | undefined;
    /** Whether the scheduled retry continues the child's context (answer owed). */
    let pendingContinueOnly = false;
    for (let retry = 0; ; retry++) {
      // The retry's controller is installed BEFORE its backoff, so a cancel
      // that arrives while waiting lands on it and ends the task instead of
      // resurrecting an aborted run.
      beginAttempt(retry > 0);
      if (pending) {
        await retryBackoffWait(pending.delayMs, runnerAbortController.signal);
        if (runnerAbortController.signal.aborted) {
          throw new DurableTaskCancelledError(
            "Durable subagent was cancelled during its retry backoff.",
          );
        }
        // A fresh idempotency key: the failed attempt's id is already in the
        // submission ledger, so a reused one would be deduped and never run.
        attemptRequestId = durableRetryRequestId(id, toolCallId, pending.attempt + 1);
        pending = undefined;
      }
      const limitMs = taskTimeoutLimitMs();
      let timeout: DurableTaskTimeoutError | undefined;
      const timer = limitMs === undefined
        ? undefined
        : setTimeout(() => {
            // A cancel already in flight keeps its own outcome.
            if (runnerAbortController.signal.aborted) return;
            timeout = new DurableTaskTimeoutError(timeoutMessage(limitMs));
            runnerAbortController.abort();
          }, limitMs);
      timer?.unref();
      try {
        return await runUntimed(pendingContinueOnly);
      } catch (error) {
        // The ceiling aborts through the runner's signal, which settles as a
        // cancellation; the flag tells that apart from a user cancel.
        const settledError = timeout && error instanceof DurableTaskCancelledError
          ? timeout
          : error;
        const plan = planRetry(settledError);
        if (!plan) throw settledError;
        recordRetry(plan);
        pendingContinueOnly = retryContinuesContext(settledError);
        warn(
          `background task ${id} ${failurePhase(settledError)} (${plan.reason}); retry ${plan.attempt + 1}/${maxRetries} in ${Math.round(plan.delayMs / 1_000)}s.`,
        );
        pending = plan;
      } finally {
        clearTimeout(timer);
      }
    }
  };

  if (isBackground) {
    const backgroundTask: BackgroundTask = {
      dir: artifactsDir,
      cwd,
      agentType: agent.name,
      sessionName,
      backend: "durable",
      durableAbortController: runnerAbortController,
      originalPane: null,
      description,
      startedAt,
      toolUses: 0,
      turns: 0,
      conversationId,
      ...(taskCeiling.timeoutMinutes !== undefined
        ? { timeoutMinutes: taskCeiling.timeoutMinutes, timeoutMs: taskCeiling.timeoutMs }
        : {}),
      ...(maxRetries !== undefined && maxRetries > 0 ? { maxRetries } : {}),
      ...owner,
      recentCalls: [],
    };
    backgroundTasks.set(id, backgroundTask);
    deliveryGuard.track(id, sessionViewOf(ctx));
    ensureTaskWidget();
    taskWidget.registerAutoMirror(id, "background");

    startSdkBackgroundTask({
      id,
      agentType: agent.name,
      description,
      sessionName,
      startedAt,
      piDir,
      artifactsDir,
      backend: "durable",
      durableRequestId: requestId,
      ...(durableStore !== undefined ? { durableStore } : {}),
      ...(requestedPrimaryModel !== undefined
        ? { primaryModel: requestedPrimaryModel, model: requestedPrimaryModel }
        : {}),
      cwd,
      conversationId,
      ...owner,
      run,
      deliver: (delivery) =>
        enqueueDelivery(delivery, completionDeliveryId(id, startedAt)),
      onComplete: (result) => {
        if (!deliveryGuard.allows(sessionViewOf(ctx), id)) return "suppressed";
        const parsed = parseResultXml(result.output);
        const assessment = assessTaskResult(parsed);
        const summary =
          taskResultContentText(parsed, assessment) ||
          "Durable subagent completed without assistant text.";
        return notify(
          `${taskStateLine(id, "done")}\nBackground task ${id} (${agent.name}) done.\n\n${summary}`,
          {
            agent_type: agent.name,
            description,
            phase: "done",
            execution_phase: "done",
            status: assessment.reportedStatus,
            reported_status: assessment.reportedStatus,
            raw_status: assessment.rawStatus,
            result_valid: assessment.valid,
            result: result.output,
            summary: parsed.summary,
            findings: parsed.findings,
            evidence: parsed.evidence,
            files: parsed.files,
            caveats: parsed.caveats,
            next_steps: parsed.next_steps,
            confidence: parsed.confidence,
            duration_ms: Date.now() - startedAt,
            background: true,
            backend: "durable",
            task_id: id,
            usage: result.usage,
            structured_result: structuredResultPayload(assessment),
            full_output: parsed.raw.trim() || result.output.trim(),
            ...retryDetails(),
          },
        );
      },
      keepRunningOnFailure: isDurableStorageFailure,
      onFailed: (error) => {
        if (!deliveryGuard.allows(sessionViewOf(ctx), id)) return "suppressed";
        const phase = failurePhase(error);
        const message = failureMessage(error);
        return notify(
          `${taskStateLine(id, phase)}\nBackground task ${id} (${agent.name}) ${phase}.\n\n${message}`,
          {
            agent_type: agent.name,
            description,
            phase,
            execution_phase: phase,
            status: "unknown",
            reported_status: "unknown",
            result_valid: false,
            summary: message,
            duration_ms: Date.now() - startedAt,
            background: true,
            backend: "durable",
            task_id: id,
            ...(terminalUsage ? { usage: terminalUsage } : {}),
            ...retryDetails(),
          },
        );
      },
      onSettled: (status) => {
        // The panel and Rex snapshot need an outcome even if delivery is suppressed.
        backgroundTask.status = status;
        backgroundTask.completedAt = Date.now();
        backgroundTask.durableAbortController = undefined;
        taskWidget.noteTaskFinished(id, backgroundTasks.get(id) ?? backgroundTask);
        backgroundTasks.delete(id);
        ignoreStaleExtensionCtx(() => clearTaskWidgetIfIdle());
      },
    });

    return {
      content: [{ type: "text" as const, text: formatDurableBackgroundReceipt(id) }],
      details: {
        phase: "running" as const,
        backend: "durable" as const,
        background: true,
        task_id: id,
        agent_type: agent.name,
        description,
        conversation_id: conversationId,
      },
    };
  }

  // Foreground: the tool call waits for the child's answer, like the SDK
  // backend, but the run is durable — a parent crash resumes it instead of
  // losing it, and a later run of the same task id returns the same child.
  // A new run must not inherit the previous run's TPS if it is never measured.
  upsertTaskSessionHistory(
    piDir,
    {
      ...historyBase,
      status: "running",
      ...(requestedPrimaryModel !== undefined
        ? { primaryModel: requestedPrimaryModel, model: requestedPrimaryModel }
        : {}),
    },
    {
      clear: [
        "tokensPerSecond",
        "failoverTrail",
        ...(requestedPrimaryModel === undefined
          ? (["primaryModel", "model"] as const)
          : []),
      ],
    },
  );
  const foregroundTask: BackgroundTask = {
    dir: artifactsDir,
    cwd,
    agentType: agent.name,
    sessionName,
    backend: "durable",
    durableAbortController: runnerAbortController,
    originalPane: null,
    description,
    startedAt,
    toolUses: 0,
    turns: 0,
    conversationId,
    ...owner,
    recentCalls: [],
    status: "running",
  };
  foregroundTasks.set(id, foregroundTask);
  ensureTaskWidget();
  // Rex first: inside an interactive Rex the mirror is the display and the Pi
  // view is held back as its fallback; anywhere else the view opens at once.
  if (!taskWidget.registerAutoMirror(id, "foreground")) taskWidget.openTaskView(id);

  try {
    if (signal) {
      if (signal.aborted) forwardForegroundAbort();
      else signal.addEventListener("abort", forwardForegroundAbort, { once: true });
    }
    const { output, usage, model: actualModel, failoverTrail } = await run();
    const finalOutput = output || "Durable subagent completed without assistant text.";
    const parsed = parseResultXml(finalOutput);
    const assessment = assessTaskResult(parsed);
    const envelope = buildTaskEnvelope(parsed, {
      agent_type: agent.name,
      description,
      tool_uses: foregroundTask.toolUses,
      duration_ms: Date.now() - startedAt,
      background: false,
      task: { id, resumable: true },
    });
    const hasTrail = failoverTrail !== undefined && failoverTrail.length > 0;
    upsertTaskSessionHistory(
      piDir,
      {
        ...historyBase,
        ...(actualModel !== undefined ? { model: actualModel } : {}),
        ...(hasTrail ? { failoverTrail } : {}),
        status: "done",
        reportedStatus: assessment.reportedStatus,
        rawStatus: assessment.rawStatus,
        resultValid: assessment.valid,
        completedAt: Date.now(),
        // This child lives in SQLite, not a pi session JSONL, so its answer is
        // recorded here for a later `results_from`. The placeholder must not
        // become a recorded result — only real assistant output is injectable.
        ...(output.trim() ? { resultText: truncateResultText(output.trim()) } : {}),
      },
      hasTrail ? undefined : { clear: ["failoverTrail"] },
    );
    foregroundTask.status = "done";
    foregroundTask.result = finalOutput;
    taskWidget.noteTaskFinished(id, foregroundTask, Date.now());
    return {
      content: envelope.content,
      details: {
        ...envelope.details,
        phase: "done" as const,
        execution_phase: "done" as const,
        reported_status: assessment.reportedStatus,
        raw_status: assessment.rawStatus,
        result_valid: assessment.valid,
        backend: "durable" as const,
        conversation_id: conversationId,
        usage: usage,
        full_output: parsed.raw.trim() || finalOutput,
      },
    };
  } catch (error) {
    const phase = failurePhase(error);
    const message = failureMessage(error);
    // A storage failure leaves the run resumable on disk: keep history `running`
    // so restart recovery claims it instead of orphaning a live run.
    if (!isDurableStorageFailure(error)) {
      upsertTaskSessionHistory(piDir, {
        ...historyBase,
        status: phase,
        completedAt: Date.now(),
      });
    }
    foregroundTask.status = phase;
    foregroundTask.result = message;
    taskWidget.noteTaskFinished(id, foregroundTask, Date.now());
    return {
      content: [{
        type: "text" as const,
        text: `Durable task ${phase}: ${message}\n\n${formatTaskIdPointer({ id, resumable: true })}`,
      }],
      details: {
        task_id: id,
        background: false,
        phase,
        execution_phase: phase,
        status: "unknown",
        reported_status: "unknown",
        result_valid: false,
        backend: "durable" as const,
        error: message,
        ...(terminalUsage ? { usage: terminalUsage } : {}),
      },
      ...(phase === "failed" ? { isError: true } : {}),
    };
  } finally {
    signal?.removeEventListener("abort", forwardForegroundAbort);
    foregroundTask.durableAbortController = undefined;
    taskWidget.closeTaskView(id);
    foregroundTasks.delete(id);
    clearTaskWidgetIfIdle();
  }
}

