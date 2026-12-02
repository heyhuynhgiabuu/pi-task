import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { upsertTaskSessionHistory } from "../conversation.js";
import {
  assessTaskResult,
  buildAcpTaskSessionData,
  buildTaskEnvelope,
  envHardTimeoutMs,
  formatTaskIdPointer,
  taskStateLine,
  parseResultXml,
  structuredResultPayload,
  subscribeToolEvents,
  taskResultContentText,
  type AgentConfig,
} from "../helpers.js";
import type {
  BackgroundTask,
  ChildBuiltinCommandResult,
  CompletionDeliveryOutcome,
  FailoverTrailEntry,
} from "../types.js";
import { sessionViewOf } from "../panel/delivery.js";
import type { DeliveryGuard } from "../panel/delivery.js";
import { durableParentOf } from "./ownership.js";
import type { TaskWidgetController } from "./widget.js";
import {
  executeSdkChildBuiltinCommand,
  SdkSubagentInterruptedError,
  runSdkSubagent,
} from "../subagent/runSdk.js";
import { subscribeSdkChildMetadata } from "../subagent/sdk-metadata.js";
import {
  formatSdkBackgroundReceipt,
  reportDurableRecordFailure,
  startSdkBackgroundTask,
} from "../subagent/sdkBackground.js";
import { ignoreStaleExtensionCtx } from "../stale-ctx.js";
import { completionDeliveryId, sendCompletionNotice } from "./completion.js";
import {
  sendAcpTaskSessionLink,
  watchChildSessionReady,
} from "../subagent/acpBridge.js";

export interface SdkTaskExecutionOptions {
  id: string;
  /** The parent Pi tool-call id for this `task` call, used to link the child session early. */
  piToolCallId?: string;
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
  toolSelection: {
    tools: string[];
    excludeTools: string[];
  };
  skillPaths: string[];
  promptTemplatePaths?: string[];
  fast: boolean;
  signal?: AbortSignal;
  isBackground: boolean;
  foregroundTask?: BackgroundTask;
  backgroundTasks: Map<string, BackgroundTask>;
  foregroundTasks: Map<string, BackgroundTask>;
  deliveryGuard: DeliveryGuard;
  taskWidget: Pick<TaskWidgetController, "requestRender" | "noteTaskFinished"> &
    Partial<Pick<TaskWidgetController, "setLiveMetadata">>;
  ensureTaskWidget: () => void;
  clearTaskWidgetIfIdle: () => void;
  enqueueDelivery: (
    delivery: () => CompletionDeliveryOutcome | void,
    deliveryId: string,
  ) => void;
  /** Runner injection for lifecycle tests; production uses runSdkSubagent. */
  runSubagent?: typeof runSdkSubagent;
}

/**
 * A child session is only linkable once its transcript exists on disk, because the
 * client loads it by file. A run that failed before writing one reports no session.
 */
function linkableSessionId(
  sessionId?: string,
  sessionPath?: string | null,
): string | undefined {
  return sessionId && sessionPath && existsSync(sessionPath)
    ? sessionId
    : undefined;
}

/** The phase an SDK failure reports: a cancel stays a cancel, never a failure. */
function sdkFailurePhase(error: unknown): "cancelled" | "timeout" | "failed" {
  if (!(error instanceof SdkSubagentInterruptedError)) return "failed";
  return error.kind;
}

export async function executeSdkTask({
  id,
  piToolCallId,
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
  toolSelection,
  skillPaths,
  promptTemplatePaths,
  fast,
  signal,
  isBackground,
  foregroundTask,
  backgroundTasks,
  foregroundTasks,
  deliveryGuard,
  taskWidget,
  ensureTaskWidget,
  clearTaskWidgetIfIdle,
  enqueueDelivery,
  runSubagent,
}: SdkTaskExecutionOptions) {
  let sdkSessionId: string | undefined;
  let sdkSessionPath: string | undefined;
  let sdkCommandsOpen = true;
  const pendingSdkCommands = new Set<Promise<ChildBuiltinCommandResult>>();
  const owner = durableParentOf(sessionViewOf(ctx));
  const requestedPrimaryModel =
    agent.modelSpecs?.[0]?.model ??
    agent.model ??
    (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined);
  const runSdkFallback = async (
    task: BackgroundTask | undefined,
    onFailover: (info: {
      primaryModel: string;
      model: string;
      trail: FailoverTrailEntry[];
    }) => void,
  ) => {
    try {
      return await (runSubagent ?? runSdkSubagent)({
        onFailover,
        onSession: (session) => {
          const sessionId =
            typeof session?.sessionId === "string"
              ? session.sessionId
              : undefined;
          const sessionPath =
            typeof session?.sessionFile === "string"
              ? session.sessionFile
              : undefined;
          sdkSessionId = sessionId;
          sdkSessionPath = sessionPath;
          if (task) {
            if (sessionPath) task.sessionPath = sessionPath;
            // Live steering: queue the text into the running child session
            // (delivered after its current tool calls finish). Process-local:
            // the callback dies with the task.
            task.sdkSteer = (text: string): Promise<string | null> =>
              session.steer(text).then(
                () => null,
                (error: unknown) =>
                  error instanceof Error ? error.message : String(error),
              );
            task.sdkCommand = (command) => {
              if (!sdkCommandsOpen || (task.status !== undefined && task.status !== "running")) {
                return {
                  level: "error",
                  message: "This SDK child session has settled; its transcript is read-only.",
                };
              }
              const pending = executeSdkChildBuiltinCommand(session, command);
              pendingSdkCommands.add(pending);
              return pending.finally(() => pendingSdkCommands.delete(pending));
            };
          }

          let unsubscribeSessionReady: (() => void) | undefined;
          if (process.env.PI_ACP === "1" && sessionId && sessionPath) {
            unsubscribeSessionReady = watchChildSessionReady(
              session,
              sessionPath,
              () =>
                sendAcpTaskSessionLink(pi, {
                  taskId: id,
                  sessionId,
                  piToolCallId,
                }),
            );
          }

          const unsubscribeTaskMetadata = task
            ? subscribeSdkChildMetadata(session, (metadata) =>
                taskWidget.setLiveMetadata?.(id, metadata),
              )
            : undefined;
          const unsubscribeTaskTools = task
            ? subscribeToolEvents(session, task, 10, taskWidget.requestRender)
            : undefined;
          return () => {
            unsubscribeSessionReady?.();
            unsubscribeTaskMetadata?.();
            unsubscribeTaskTools?.();
          };
        },
        sessionName: task?.sessionName ?? sessionName,
        prompt,
        agent,
        cwd,
        ctx,
        model: agent.model,
        modelChain: agent.modelSpecs,
        thinkingLevel: agent.thinking,
        tools: toolSelection.tools,
        excludeTools: toolSelection.excludeTools,
        systemPrompt: agent.body,
        skillPaths,
        promptTemplatePaths,
        fast,
        // Background tasks outlive the parent run's turn: they must NOT be
        // aborted by the parent's signal just because they are tracked.
        signal: isBackground ? undefined : signal,
        timeoutMs: envHardTimeoutMs(),
      });
    } finally {
      // The child session is disposed once the run settles; drop the steering
      // callback so the disposed session is not retained by the task row.
      sdkCommandsOpen = false;
      if (task) {
        task.sdkSteer = undefined;
        task.sdkCommand = undefined;
      }
      while (pendingSdkCommands.size > 0) {
        await Promise.allSettled([...pendingSdkCommands]);
      }
    }
  };

  if (isBackground) {
    const backgroundTask: BackgroundTask = {
      dir: artifactsDir,
      cwd,
      agentType: agent.name,
      sessionName,
      backend: "sdk",
      originalPane: null,
      description,
      startedAt: Date.now(),
      toolUses: 0,
      turns: 0,
      conversationId,
      ...owner,
      recentCalls: [],
    };
    backgroundTasks.set(id, backgroundTask);
    deliveryGuard.track(id, sessionViewOf(ctx));
    ensureTaskWidget();

    startSdkBackgroundTask({
      id,
      agentType: agent.name,
      description,
      sessionName,
      startedAt: backgroundTask.startedAt,
      piDir,
      artifactsDir,
      cwd,
      conversationId,
      backend: "sdk",
      ...(requestedPrimaryModel !== undefined
        ? { primaryModel: requestedPrimaryModel, model: requestedPrimaryModel }
        : {}),
      ...owner,
      // Pass the task so onSession captures sessionPath + sdkSteer on it;
      // with `undefined` the background task never gets a steering callback
      // and steering fails with "SDK steering is unavailable".
      run: async () =>
        runSdkFallback(backgroundTask, (event) => {
          try {
            upsertTaskSessionHistory(piDir, {
              id,
              agentType: agent.name,
              description,
              sessionName,
              startedAt: backgroundTask.startedAt,
              piDir,
              dir: artifactsDir,
              cwd,
              ...(conversationId !== undefined ? { conversationId } : {}),
              backend: "sdk",
              ...owner,
              ownerPid: process.pid,
              status: "running",
              background: true,
              primaryModel: requestedPrimaryModel ?? event.primaryModel,
              model: event.model,
              failoverTrail: event.trail,
            });
          } catch (error) {
            reportDurableRecordFailure(error, "failover", "SDK background");
          }
        }),
      deliver: (delivery) =>
        enqueueDelivery(delivery, completionDeliveryId(id, backgroundTask.startedAt)),
      onComplete: (result) => {
        if (!deliveryGuard.allows(sessionViewOf(ctx), id)) return "suppressed";
        const parsed = parseResultXml(result.output);
        const assessment = assessTaskResult(parsed);
        const summary =
          taskResultContentText(parsed, assessment) ||
          "SDK subagent completed without assistant text.";
        return sendCompletionNotice(pi, {
          customType: "task-complete",
          content: `${taskStateLine(id, "done")}\nBackground task ${id} (${agent.name}) done.\n\n${summary}`,
          display: true,
          details: {
            ...buildAcpTaskSessionData(
              id,
              linkableSessionId(result.sessionId, result.sessionPath),
              piToolCallId,
            ),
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
            duration_ms: Date.now() - backgroundTask.startedAt,
            tool_uses: backgroundTask.toolUses,
            turn_count: backgroundTask.turns,
            background: true,
            structured_result: structuredResultPayload(assessment),
            full_output: parsed.raw.trim() || result.output.trim(),
            completion_delivery_id: completionDeliveryId(id, backgroundTask.startedAt),
          },
        });
      },
      onFailed: (error) => {
        if (!deliveryGuard.allows(sessionViewOf(ctx), id)) return "suppressed";
        const phase = sdkFailurePhase(error);
        const message = error instanceof Error ? error.message : String(error);
        return sendCompletionNotice(pi, {
          customType: "task-complete",
          content: `${taskStateLine(id, phase)}\nBackground task ${id} (${agent.name}) ${phase}.\n\n${message}`,
          display: true,
          details: {
            ...buildAcpTaskSessionData(
              id,
              linkableSessionId(sdkSessionId, sdkSessionPath),
              piToolCallId,
            ),
            agent_type: agent.name,
            description,
            phase,
            execution_phase: phase,
            status: "unknown",
            reported_status: "unknown",
            result_valid: false,
            summary: message,
            duration_ms: Date.now() - backgroundTask.startedAt,
            tool_uses: backgroundTask.toolUses,
            turn_count: backgroundTask.turns,
            background: true,
            completion_delivery_id: completionDeliveryId(id, backgroundTask.startedAt),
          },
        });
      },
      // onSettled owns the recorded outcome: a notice can be suppressed by the
      // delivery guard or still sit in the retry queue, and an unrecorded outcome
      // reads as a finished success.
      onSettled: (status) => {
        backgroundTask.status = status;
        backgroundTask.completedAt = Date.now();
        taskWidget.noteTaskFinished(
          id,
          backgroundTasks.get(id) ?? backgroundTask,
        );
        backgroundTasks.delete(id);
        ignoreStaleExtensionCtx(() => clearTaskWidgetIfIdle());
      },
    });

    return {
      content: [
        { type: "text" as const, text: formatSdkBackgroundReceipt(id) },
      ],
      details: {
        phase: "running" as const,
        backend: "sdk" as const,
        background: true,
        task_id: id,
        agent_type: agent.name,
        description,
        conversation_id: conversationId,
      },
    };
  }

  // SDK foreground work has no terminal resource, but it still owns a durable
  // record: the task id and child session file are the recovery path for
  // `/task status` and transcript review.
  const historyBase = {
    id,
    agentType: agent.name,
    description,
    sessionName,
    startedAt: foregroundTask!.startedAt,
    piDir,
    dir: artifactsDir,
    cwd,
    conversationId,
    background: false,
    backend: "sdk" as const,
    ...owner,
    ownerPid: process.pid,
  };
  const clearForegroundRow = () => {
    foregroundTasks.delete(id);
    clearTaskWidgetIfIdle();
  };
  try {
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
          "failoverTrail",
          ...(requestedPrimaryModel === undefined
            ? (["primaryModel", "model"] as const)
            : []),
        ],
      },
    );
  } catch (error) {
    // The run's cleanup lives in the finally below, which this throw would
    // skip: a stranded foreground row keeps the widget alive indefinitely.
    clearForegroundRow();
    throw error;
  }

  let output: string;
  let sessionId: string | undefined;
  let sessionPath: string | undefined;
  let actualModel: string | undefined;
  let failoverTrail: FailoverTrailEntry[] | undefined;
  try {
    ({
      output,
      sessionId,
      sessionPath,
      model: actualModel,
      failoverTrail,
    } = await runSdkFallback(foregroundTask, (event) => {
      try {
        upsertTaskSessionHistory(piDir, {
          ...historyBase,
          status: "running",
          primaryModel: requestedPrimaryModel ?? event.primaryModel,
          model: event.model,
          failoverTrail: event.trail,
        });
      } catch (error) {
        reportDurableRecordFailure(error, "failover", "SDK foreground");
      }
    }));
  } catch (error) {
    const phase = sdkFailurePhase(error);
    const message = error instanceof Error ? error.message : String(error);
    const failedSessionId = linkableSessionId(sdkSessionId, sdkSessionPath);
    upsertTaskSessionHistory(piDir, {
      ...historyBase,
      status: phase,
      completedAt: Date.now(),
    });
    return {
      content: [
        {
          type: "text" as const,
          text: `SDK task ${phase}: ${message}\n\n${formatTaskIdPointer({ id, resumable: false })}`,
        },
      ],
      details: {
        task_id: id,
        background: false,
        phase,
        execution_phase: phase,
        status: "unknown",
        reported_status: "unknown",
        result_valid: false,
        backend: "sdk" as const,
        ...(failedSessionId ? { session_id: failedSessionId } : {}),
        error: message,
      },
      isError: phase === "failed",
    };
  } finally {
    clearForegroundRow();
  }

  const finalOutput =
    output || "SDK subagent completed without assistant text.";
  const completedSessionId = linkableSessionId(sessionId, sessionPath);
  const parsed = parseResultXml(finalOutput);
  const assessment = assessTaskResult(parsed);
  const envelope = buildTaskEnvelope(parsed, {
    agent_type: agent.name,
    description,
    tool_uses: foregroundTask!.toolUses,
    duration_ms: Date.now() - foregroundTask!.startedAt,
    background: false,
    task: { id, resumable: false },
  });
  const hasTrail = failoverTrail !== undefined && failoverTrail.length > 0;
  upsertTaskSessionHistory(
    piDir,
    {
      ...historyBase,
      ...(sessionPath !== undefined ? { sessionRef: sessionPath } : {}),
      ...(actualModel !== undefined ? { model: actualModel } : {}),
      ...(hasTrail ? { failoverTrail } : {}),
      status: "done",
      reportedStatus: assessment.reportedStatus,
      rawStatus: assessment.rawStatus,
      resultValid: assessment.valid,
      completedAt: Date.now(),
    },
    hasTrail ? undefined : { clear: ["failoverTrail"] },
  );
  return {
    content: envelope.content,
    details: {
      ...envelope.details,
      phase: "done" as const,
      execution_phase: "done" as const,
      reported_status: assessment.reportedStatus,
      raw_status: assessment.rawStatus,
      result_valid: assessment.valid,
      backend: "sdk" as const,
      ...(completedSessionId ? { session_id: completedSessionId } : {}),
      session_path: sessionPath,
      conversation_id: conversationId,
      full_output: parsed.raw.trim() || finalOutput,
    },
  };
}
