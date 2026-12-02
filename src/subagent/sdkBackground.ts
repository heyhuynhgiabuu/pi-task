import {
  DurableStateError,
  readTaskSessionHistory,
  upsertTaskSessionHistory,
  type UpsertTaskSessionHistoryOptions,
} from "../conversation.js";
import { decodeTaskRecord, type HistoryClearableField } from "../domain/lifecycle.js";
import { assessTaskResult, parseResultXml, taskStateLine } from "../helpers.js";
import { truncateResultText } from "../result-passing.js";
import { TASK_BACKGROUND_RECEIPT_GUIDANCE } from "../constants.js";
import { isProcessAliveOrUnknown } from "../process.js";
import type {
  CompletionDeliveryOutcome,
  FailoverTrailEntry,
  TaskSessionHistoryEntry,
} from "../types.js";

export interface SdkBackgroundResult {
  output: string;
  sessionId?: string;
  sessionPath?: string | null;
  model?: string;
  failoverTrail?: FailoverTrailEntry[];
}

export interface SdkBackgroundTaskInput<
  TResult extends SdkBackgroundResult = SdkBackgroundResult,
> {
  id: string;
  agentType: string;
  description: string;
  sessionName: string;
  startedAt: number;
  piDir: string;
  artifactsDir: string;
  cwd?: string;
  conversationId?: string;
  ownerSessionId?: string;
  ownerLeafId?: string | null;
  backend?: TaskSessionHistoryEntry["backend"];
  durableRequestId?: string;
  /** Durable store holding the child, recorded from the first history write. */
  durableStore?: string;
  primaryModel?: string;
  model?: string;
  comparisonGroupId?: string;
  comparisonModel?: string;
  comparisonDescription?: string;
  comparisonIndex?: 0 | 1;
  run: () => Promise<TResult>;
  /** Optional debounce hook for parent notifications. */
  deliver?: (delivery: () => CompletionDeliveryOutcome | void) => void;
  onComplete?: (result: TResult) => CompletionDeliveryOutcome | void;
  onFailed?: (error: unknown) => CompletionDeliveryOutcome | void;
  /**
   * Return true when a failure leaves the work resumable on disk. History then
   * stays `running` (not rewritten as terminal) so restart recovery claims it;
   * `onFailed` still notifies. Default: every failure is terminal.
   */
  keepRunningOnFailure?: (error: unknown) => boolean;
  /** Reports the local outcome even if history stays running for recovery or notification is deferred. */
  onSettled?: (status: SettledTaskStatus) => void;
  now?: () => number;
}

export type SettledTaskStatus = Exclude<TaskSessionHistoryEntry["status"], "running">;

/** Fields that vary between the launch/success/failure history writes. */
type HistoryExtras = Partial<
  Pick<
    TaskSessionHistoryEntry,
    | "sessionRef"
    | "reportedStatus"
    | "rawStatus"
    | "resultValid"
    | "completedAt"
    | "tokensPerSecond"
    | "primaryModel"
    | "model"
    | "failoverTrail"
    | "resultText"
  >
>;

export function reportDurableRecordFailure(
  error: unknown,
  phase: string,
  label = "SDK background",
): void {
  if (error instanceof DurableStateError) {
    console.error(`[pi-task] ${label} ${phase} durable record failed: ${error.message}`);
  }
}

export function startSdkBackgroundTask<TResult extends SdkBackgroundResult>(
  input: SdkBackgroundTaskInput<TResult>,
): void {
  const now = input.now ?? Date.now;
  const dispatchNotification = (
    notify: () => CompletionDeliveryOutcome | void,
  ) => {
    try {
      if (input.deliver) input.deliver(notify);
      else notify();
    } catch {
      // Dispatch failures must not rewrite an already-settled task status.
    }
  };

  // Shared durable-record shape; `extra` keys are spread so absent keys keep
  // upsert's merge semantics (no accidental field clobbering).
  const record = (
    status: TaskSessionHistoryEntry["status"],
    extra?: HistoryExtras,
    options?: UpsertTaskSessionHistoryOptions,
  ) => {
    upsertTaskSessionHistory(input.piDir, {
      id: input.id,
      agentType: input.agentType,
      description: input.description,
      sessionName: input.sessionName,
      startedAt: input.startedAt,
      piDir: input.piDir,
      dir: input.artifactsDir,
      cwd: input.cwd,
      ...(input.conversationId !== undefined
        ? { conversationId: input.conversationId }
        : {}),
      backend: input.backend ?? "sdk",
      ...(input.durableRequestId !== undefined
        ? { durableRequestId: input.durableRequestId }
        : {}),
      ...(input.durableStore !== undefined
        ? { durableStore: input.durableStore }
        : {}),
      ownerSessionId: input.ownerSessionId,
      ownerLeafId: input.ownerLeafId,
      ownerPid: process.pid,
      status,
      background: true,
      comparisonGroupId: input.comparisonGroupId,
      comparisonModel: input.comparisonModel,
      comparisonDescription: input.comparisonDescription,
      comparisonIndex: input.comparisonIndex,
      ...extra,
    }, options);
  };

  try {
    // A new run must not inherit a previous run's recorded TPS or failover trail.
    const launchClear: HistoryClearableField[] = ["tokensPerSecond", "failoverTrail"];
    if (input.primaryModel === undefined) launchClear.push("primaryModel");
    if (input.model === undefined) launchClear.push("model");
    record(
      "running",
      {
        ...(input.primaryModel !== undefined ? { primaryModel: input.primaryModel } : {}),
        ...(input.model !== undefined ? { model: input.model } : {}),
      },
      { clear: launchClear },
    );
  } catch (error) {
    reportDurableRecordFailure(error, "launch");
    // A durable-write failure at launch must not prevent the task from
    // starting; the lifecycle handlers below keep their own guards.
  }

  let settledStatus: SettledTaskStatus = "failed";

  // Promise.resolve().then defers input.run() so a synchronous throw is
  // routed through the failure path instead of escaping this function.
  // Each step is guarded separately: a failed durable write must not skip
  // the callbacks, and a completed task must never be rewritten as failed
  // because its own notification threw.
  void Promise.resolve()
    .then(() => input.run())
    .then((result) => {
      settledStatus = "done";
      const assessment = assessTaskResult(parseResultXml(result.output));
      try {
        const hasTrail = result.failoverTrail !== undefined && result.failoverTrail.length > 0;
        record(
          settledStatus,
          {
            sessionRef: result.sessionPath ?? undefined,
            ...(result.model !== undefined ? { model: result.model } : {}),
            ...(hasTrail ? { failoverTrail: result.failoverTrail } : {}),
            reportedStatus: assessment.reportedStatus,
            rawStatus: assessment.rawStatus,
            resultValid: assessment.valid,
            completedAt: now(),
            // A durable run lives in SQLite and an SDK run in its own session
            // file, so the answer is recorded now: it cannot be re-derived from
            // a pi session JSONL later.
            ...(result.output.trim()
              ? { resultText: truncateResultText(result.output.trim()) }
              : {}),
          },
          hasTrail ? undefined : { clear: ["failoverTrail"] },
        );
      } catch (error) {
        reportDurableRecordFailure(error, "completion");
        // See the step-guard note above.
      }
      const notify = () => input.onComplete?.(result);
      dispatchNotification(notify);
    })
    .catch((error: unknown) => {
      const kind =
        error !== null && typeof error === "object"
          ? (error as { kind?: unknown }).kind
          : undefined;
      settledStatus =
        kind === "timeout" ? "timeout" : kind === "cancelled" ? "cancelled" : "failed";
      try {
        if (!input.keepRunningOnFailure?.(error)) record(settledStatus, { completedAt: now() });
      } catch (error) {
        reportDurableRecordFailure(error, "failure");
        // Best-effort durable record of the failure.
      }
      const notify = () => input.onFailed?.(error);
      dispatchNotification(notify);
    })
    .finally(() => {
      try {
        input.onSettled?.(settledStatus);
      } catch {
        // Settled callbacks must never reject the lifecycle chain.
      }
    })
    .catch(() => {
      // Terminal guard: no unhandled rejections from the task lifecycle.
    });
}

/**
 * SDK work lives in the host process and cannot be resumed after a restart.
 * Reconcile its running history rows before normal restore/replay so a dead
 * host never leaves an indefinitely-running task behind.
 */
export function reconcileStaleSdkBackgroundTasks(
  piDir: string,
  durableTaskIds: ReadonlySet<string> = new Set(),
  options: {
    sessionId?: string;
    isProcessAlive?: (pid: number) => boolean;
  } = {},
): string[] {
  const staleIds: string[] = [];
  const isProcessAlive = options.isProcessAlive ?? isProcessAliveOrUnknown;
  for (const entry of readTaskSessionHistory(piDir)) {
    const decoded = decodeTaskRecord(entry);
    if (!decoded.ok) continue;
    const { state, child } = decoded.value;
    const isUnattributedLegacy = child.kind === "sdk" && child.backend === undefined;
    if (
      state.status !== "running" ||
      !entry.background ||
      durableTaskIds.has(entry.id) ||
      child.kind !== "sdk" ||
      (isUnattributedLegacy && entry.comparisonGroupId === undefined)
    ) {
      continue;
    }
    const foreignOwner =
      entry.ownerSessionId !== undefined &&
      (options.sessionId === undefined ||
        options.sessionId === "" ||
        entry.ownerSessionId !== options.sessionId);
    if (entry.ownerPid !== undefined && isProcessAlive(entry.ownerPid)) continue;
    if (foreignOwner && entry.ownerPid === undefined) continue;
    staleIds.push(entry.id);
    upsertTaskSessionHistory(piDir, {
      ...entry,
      status: "failed",
      reportedStatus: "failure",
      rawStatus: "host-restarted",
      resultValid: false,
      completedAt: Date.now(),
    });
  }
  return staleIds;
}

export function formatSdkBackgroundReceipt(id: string): string {
  return [
    taskStateLine(id, "running"),
    `Task ${id} is running in the background.`,
    "The host process will keep the task alive while the parent Pi process is running and will surface its sub-session when it finishes.",
    TASK_BACKGROUND_RECEIPT_GUIDANCE,
  ].join("\n");
}
