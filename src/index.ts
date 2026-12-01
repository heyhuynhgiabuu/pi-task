/**
 * Task Tool — Delegate complex work to specialist agents.
 *
 * Spawns pi CLI in a tmux split pane (foreground) or background.
 * Completion is detected from the subagent's final assistant message
 * in the persistent session JSONL (stopReason gating). The final message
 * is the authoritative result; no RESULT.md is used.
 *
 * Three agent sources:
 *   - .pi/agents/*.md        project-local agents
 *   - ~/.pi/agent/agents/*.md user-global agents (fallback)
 *
 * P0: Persistent task registry (appendEntry + JSON), --session resume,
 *     sendMessage completion notification, Ctrl+O expand/collapse.
 * P1: Foreground mode (background:false), pane death detection, timeout.
 */

import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

import { buildAgentToolSelection } from "./agent-tools.js";
import {
  BACKGROUND_CHECK_MS,
  COUNT_POLL_MS,
  MAX_POLL_ERRORS,
} from "./constants.js";
import { registerParentFastMode } from "./fast.js";
import { gptConfigFastEnabled } from "./fast-mode.js";
export { createTaskFastModeStream, registerTaskFastModeBridge } from "./fast-mode.js";
export type { TaskToolParameters } from "./tool/schema.js";
import {
  DurableStateError,
  normalizeConversationId,
  markComparisonGroupDelivered,
  markComparisonGroupPartiallyDelivered,
  readRegistry,
  readTaskSessionHistory,
  readTaskSessionsRegistry,
} from "./conversation.js";
import {
  buildPiArgs,
  buildTaskToolDescription,
  discoverAgents,
  envHardTimeoutMs,
  resolveTaskAgentPreflight,
  resolveTaskFastMode,
  resolveTaskThinking,
  isTaskCompareAllowed,
  resolveCompareModels,
} from "./helpers.js";
import { ComparisonCoordinator } from "./comparison.js";
import { restoreComparisonGroups } from "./comparison-restore.js";
export { restoreComparisonGroups } from "./comparison-restore.js";
export type {
  ComparisonRestoreDeferReason,
  ComparisonRestoreDiagnostic,
  ComparisonRestoreObserver,
} from "./comparison-restore.js";
import {
  completeTask,
  createCompletionDeliveryQueue,
  createPersistedCompletionDeliveryScanner,
  replayLostCompletionNotices,
  resolveLostNoticeDurableLiveness,
  createTaskWidgetController,
  executeTerminalTask,
  restoreActiveBackgroundTasks,
  startBackgroundPolling,
  startToolStatsPolling,
  durableParentOf,
  restoreBackgroundTaskDeliveryGuards,
  createRegistryEntryStatus,
  executeSdkTask,
  executeComparisonTask,
  materializeTaskExecution,
  prepareTaskExecution,
  reopensChildSession,
  durableConversationRejection,
  resolveConversationResume,
  resolveTaskResume,
  createComparisonSettledHandler,
} from "./lifecycle/index.js";
import { DeliveryGuard, sessionViewOf } from "./panel/delivery.js";
import { resolveResultsFrom } from "./lifecycle/result-resolution.js";
import { activeParentPromptPaths } from "./panel/child-prompts.js";
import { reconcileStaleSdkBackgroundTasks } from "./subagent/sdkBackground.js";
import {
  createDefaultHerdrTerminalBackend,
  createSyncHerdrControl,
  resolveHerdrPiIntegrationExtension,
} from "./subagent/herdr.js";
import { resolveTaskBackend } from "./subagent/selectBackend.js";
import { buildClaudeArgs } from "./subagent/buildArgv.js";
import { registerChildRolePrompt } from "./subagent/child-role-prompt.js";
import { registerChildTps } from "./subagent/child-tps.js";
import { claudeSessionFilePath } from "./subagent/claudeSession.js";
import {
  steerRunningBackgroundTask,
  steerRunningBackgroundTaskAsync,
} from "./subagent/steer.js";
import {
  checkTaskCompletion,
} from "./subagent/waitCompletion.js";
import {
  killAgentPaneStrictAsync,
  probePaneAsync,
} from "./subagent/tmux.js";
import {
  createTaskCompleteRenderer,
  renderCall,
  renderResult,
  taskParametersSchema,
} from "./tool/index.js";
import {
  taskResultOutputSchema,
  withTaskStructuredContent,
} from "./tool/structured.js";
import { rosterLoadoutChange } from "./tool/task-roster.js";
import type {
  BackgroundTask,
  ChildBuiltinCommand,
  ChildBuiltinCommandResult,
  ExecutionBackend,
} from "./types.js";
import { startIntentHash } from "./task-intent.js";
import {
  executeDurableTask,
  reconcileUnadmittedDurableTasks,
  resumeDurableAfterRestart,
} from "./lifecycle/durable-execution.js";
import {
  abortDurableTask,
  executeDurableChildBuiltinCommand,
  readDurableTaskHistoryTranscript,
  createDurableMessagingAccess,
  retrySettingsSourceFrom,
  setDurableRetrySettingsSource,
  steerDurableTask,
  type DurableRuntimeModelRegistry,
} from "./subagent/durable.js";
import { ignoreStaleExtensionCtx, isStaleExtensionCtxError } from "./stale-ctx.js";
import { errorMessageOf } from "./model-failover.js";
import {
  SESSION_MESSAGE_CUSTOM_TYPE,
  createSessionMeshAccess,
  isAddressableSessionId,
  meshRoot,
  sessionMessagingEnabled,
  startParticipant,
  type Participant,
} from "./session-mesh.js";
import {
  AGENT_MESSAGE_CUSTOM_TYPE,
  AGENTS_TOOL_NAME,
  agentMessagingEnabled,
  agentsParametersSchema,
  agentsToolDescription,
  createAgentMessagingService,
  getAgentMessagingService,
  lastAssistantOnBranch,
  sessionsToolDescription,
  setAgentMessagingService,
  type AgentsParams,
} from "./agent-messaging.js";
import { resolveTaskCwd } from "./task-cwd.js";
import { serializeTaskAdmission } from "./task-admission.js";
import { handleTaskControl } from "./task-control-api.js";
import { registerTaskSessionReplacementGuard } from "./lifecycle/session-switch-guard.js";
import { readPersistedAgentHistoryTranscript } from "./lifecycle/agent-history.js";
import {
  parseTaskControlRequest,
  parseTaskStartRequest,
  taskStartRequestError,
} from "./task-control.js";

// ─── Constants ───────────────────────────────────────────────────────────────

const TASK_EXTENSION_PATH = fileURLToPath(import.meta.url);
const BUNDLED_AGENT_DIR = join(
  dirname(TASK_EXTENSION_PATH),
  "..",
  "agents",
);
// ─── Extension Entry Point ──────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
  // Durable children retry transient provider errors under the parent's live
  // `retry` settings; retrySettingsSourceFrom covers a replaced extension API.
  setDurableRetrySettingsSource(
    retrySettingsSourceFrom(() =>
      typeof pi.getSettings === "function"
        ? (pi.getSettings() as Record<string, unknown> | undefined)
        : undefined,
    ),
  );
  // The parent reads this to decide whether its children run fast, and a
  // terminal child launched with `--fast` reads it to install its isolated
  // provider bridge. Keep one owner for the flag: Pi's getFlag() is scoped to
  // the extension that registered it.
  pi.registerFlag("fast", {
    description: "Use the priority service tier for this session and its delegated children",
    type: "boolean",
    default: false,
  });
  registerParentFastMode(pi);

  // CLI children need role and TPS hooks even when recursive delegation is disabled.
  registerChildRolePrompt(pi);
  registerChildTps(pi);
  if (process.env.PI_TASK_TOOL_DISABLED === "1") return;

  // Pi's resources_discover paths bypass --no-skills, so honor the CLI opt-out here.
  const skillsDisabled = process.argv.some((arg) => arg === "--no-skills" || arg === "-ns");
  pi.on("resources_discover", () => skillsDisabled ? undefined : {
    skillPaths: [join(dirname(TASK_EXTENSION_PATH), "..", "resources", "task", "SKILL.md")],
  });

  const taskToolName = process.env.PI_TASK_TOOL_NAME?.trim() || "task";
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(taskToolName)) {
    throw new Error(`Invalid PI_TASK_TOOL_NAME: ${taskToolName}`);
  }
  // ── Background task tracker ────────────────────────────────────────────
  const { piDir } = discoverAgents(process.cwd(), BUNDLED_AGENT_DIR);
  const extensionPiDir = piDir;
  const backgroundTasks = new Map<string, BackgroundTask>();
  const foregroundTasks = new Map<string, BackgroundTask>();
  const completionDeliveryQueue = createCompletionDeliveryQueue();
  const persistedCompletionDeliveryIds = createPersistedCompletionDeliveryScanner();
  const asyncHerdr = createDefaultHerdrTerminalBackend();
  let runtimeModelRegistry: DurableRuntimeModelRegistry | undefined;
  const taskWidget = createTaskWidgetController(foregroundTasks, backgroundTasks, {
    // Pi's public effective settings API; absent values use the same defaults as
    // SettingsManager.getEditorPaddingX()/getOutputPad().
    getDisplaySettings: () => pi.getSettings(),
    // Public descriptors identify the parent's enabled, file-backed prompt
    // templates without exposing bodies or loading any extra extensions.
    getCommands: () => pi.getCommands(),
    steerTask: (task, taskId, text) => {
      if (task.backend === "durable") {
        return steerDurableTask(extensionPiDir, taskId, text, {
          modelRegistry: runtimeModelRegistry,
        });
      }
      if (task.backend === "sdk") {
        return task.sdkSteer
          ? task.sdkSteer(text)
          : "SDK steering is unavailable for this task.";
      }
      const result = steerRunningBackgroundTask(task.paneId, text, task.handle);
      return result.ok ? null : result.reason;
    },
    runChildBuiltinCommand: async (
      task: BackgroundTask,
      taskId: string,
      command: ChildBuiltinCommand,
    ): Promise<ChildBuiltinCommandResult> => {
      if (task.backend === "durable") {
        return executeDurableChildBuiltinCommand(extensionPiDir, taskId, command, {
          modelRegistry: runtimeModelRegistry,
        });
      }
      if (task.backend === "sdk") {
        return task.sdkCommand
          ? task.sdkCommand(command)
          : { level: "error", message: "This SDK task does not expose a live child-session control handle." };
      }
      if (command.name === "name" && !command.argument) {
        return {
          level: "error",
          message: "Use /name <name>; Pi displays the current name only inside the hidden child TUI.",
        };
      }
      let childCommandText = command.rawText;
      if (command.name === "thinking") {
        const levels = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
        const level = command.argument.toLowerCase();
        if (!level) {
          return { level: "error", message: "Specify a child thinking level: /thinking <level>." };
        }
        if (!levels.has(level)) {
          return { level: "error", message: `Unknown thinking level "${command.argument}".` };
        }
        childCommandText = `/thinking ${level}`;
      }
      const result = steerRunningBackgroundTask(task.paneId, childCommandText, task.handle);
      return result.ok
        ? { level: "info", message: `Sent ${childCommandText} to the child Pi session.` }
        : { level: "error", message: result.reason };
    },
    readAgentHistory: () => readTaskSessionHistory(extensionPiDir),
    readAgentHistoryTranscript: (entry, ownerSessionId) =>
      readPersistedAgentHistoryTranscript(extensionPiDir, ownerSessionId, entry, {
        modelRegistry: runtimeModelRegistry,
      }),
    readDurableChildHistory: async (_task, currentTaskId, selectedTaskId) =>
      readDurableTaskHistoryTranscript(
        extensionPiDir,
        currentTaskId,
        selectedTaskId,
        { modelRegistry: runtimeModelRegistry },
      ),
    stopTask: async (taskId, task) => {
      if (task.backend === "durable") {
        return abortDurableTask(extensionPiDir, taskId, {
          modelRegistry: runtimeModelRegistry,
        });
      }
      if (task.backend === "sdk") {
        return "SDK tasks cannot be stopped from the panel yet.";
      }
      try {
        if (task.handle?.backend === "herdr") {
          if (task.handle.foregroundProcessGroupId === undefined) {
            return "HerdR cleanup requires persisted agent identity";
          }
          await asyncHerdr.close(task.handle);
        } else if (task.paneId) {
          await killAgentPaneStrictAsync(task.paneId, task.originalPane);
        }
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    },
  });
  const { ensureTaskWidget, clearTaskWidgetIfIdle } = taskWidget;
  // Records which conversation spawned each background task so a result is
  // never delivered into a different conversation or branch.
  const deliveryGuard = new DeliveryGuard();
  registerTaskSessionReplacementGuard(
    pi,
    foregroundTasks,
    backgroundTasks,
    () => completionDeliveryQueue.hasPending(),
  );
  const completeTaskWithDelivery: typeof completeTask = (options) =>
    completeTask({
      ...options,
      deliveryQueue: completionDeliveryQueue,
    });

  // ── Restore active tasks from registry on load ──────────────────────────

  const syncHerdr = createSyncHerdrControl();
  const {
    registryEntryStatus,
    registryEntryAliveAsync,
    registryEntryCancellationStatus,
  } = createRegistryEntryStatus(syncHerdr, asyncHerdr);

  // ── Widget / timer setup ───────────────────────────────────────────────

  const countInterval = startToolStatsPolling(
    foregroundTasks,
    backgroundTasks,
    COUNT_POLL_MS,
        taskWidget.requestRender,
  );

  // ── Polling loop (background task completion, pane death, timeout) ──────

  const comparisonCoordinator = new ComparisonCoordinator({
    enqueueDelivery: (deliveryId, delivery, onPersisted) =>
      completionDeliveryQueue.enqueue(deliveryId, delivery, onPersisted),
  });

  const comparisonSettledHandler = createComparisonSettledHandler({
    piDir,
    pi,
    comparisonCoordinator,
    taskWidget,
    deliveryGuard,
  });

  // ── Agent messaging (opt-in: in-session and cross-session) ─────────────
  // Pi's settings are readable only once the session is bound, so the opt-in
  // is decided on session_start (before durable restore, so resumed children
  // find the service) and the `agents` tool is registered then. Pi can emit
  // session_start again for the same session (a rebind); that reuses the setup.
  let messaging: ReturnType<typeof createAgentMessagingService> | undefined;
  // The latest main-session ctx; a stale one (after a session replacement)
  // reads as "no session" instead of failing the calling agent.
  let messagingCtx: ExtensionContext | undefined;
  const withMessagingCtx = <T>(read: (ctx: ExtensionContext) => T): T | undefined => {
    if (!messagingCtx) return undefined;
    try {
      return read(messagingCtx);
    } catch (error) {
      if (isStaleExtensionCtxError(error)) return undefined;
      throw error;
    }
  };
  // Cross-session messaging (separate opt-in): this instance's endpoint in
  // the per-user session mesh, only for interactive and RPC sessions — a
  // `pi -p` run would receive messages and exit with them.
  let participant: Participant | undefined;
  let messagingInSession = false;
  // Pi's TUI draws over raw stderr, so warnings that can happen while it runs
  // go through the UI; stderr is for print and JSON runs only.
  const warnUser = (ctx: ExtensionContext, text: string) => {
    if (ctx.hasUI) ctx.ui.notify(text, "warning");
    else console.error(text);
  };
  // Mesh warnings can be triggered from outside (any process of this user can
  // write an inbox file) or repeat every heartbeat; each distinct one shows once.
  const meshWarnings = new Set<string>();
  const setupAgentMessaging = (ctx: ExtensionContext) => {
    messagingCtx = ctx;
    if (messaging) {
      if (messagingInSession) setAgentMessagingService(messaging);
      return;
    }
    let settings: Record<string, unknown> | undefined;
    try {
      settings = typeof pi.getSettings === "function"
        ? (pi.getSettings() as Record<string, unknown> | undefined)
        : undefined;
    } catch {
      settings = undefined;
    }
    const inSession = agentMessagingEnabled(settings);
    const crossSession = sessionMessagingEnabled(settings) && (ctx.mode === "tui" || ctx.mode === "rpc");
    if (!inSession) setAgentMessagingService(undefined);
    if (!inSession && !crossSession) return;
    const currentSessionId = () =>
      withMessagingCtx((current) => current.sessionManager.getSessionId()) || undefined;
    const root = meshRoot(getAgentDir());
    const meshSessionId = currentSessionId();
    if (crossSession && isAddressableSessionId(meshSessionId)) {
      try {
        participant = startParticipant({
          root,
          sessionId: meshSessionId,
          cwd: ctx.cwd,
          sessionName: ctx.sessionManager.getSessionName(),
          isActive: () => currentSessionId() === meshSessionId,
          deliver: (content, messages, triggerTurn) =>
            pi.sendMessage(
              {
                customType: SESSION_MESSAGE_CUSTOM_TYPE,
                content,
                display: true,
                details: { from: messages.map((message) => message.from) },
              },
              { deliverAs: "followUp", triggerTurn },
            ),
          onError: (error) => {
            const text = `[pi-task] session mesh: ${errorMessageOf(error)}`;
            if (meshWarnings.has(text)) return;
            meshWarnings.add(text);
            withMessagingCtx((current) => warnUser(current, text));
          },
        });
        const last = lastAssistantOnBranch(ctx.sessionManager.getBranch());
        participant.setLastAssistant(last?.text, last?.at);
      } catch (error) {
        participant = undefined;
        warnUser(ctx, `[pi-task] session mesh unavailable: ${errorMessageOf(error)}`);
      }
    }
    const service = createAgentMessagingService({
      piDir: extensionPiDir,
      currentSessionId,
      inSession,
      ...(crossSession
        ? {
            sessions: createSessionMeshAccess({
              root,
              self: () => participant,
              cwd: () => ctx.cwd,
              sessionName: () => withMessagingCtx((current) => current.sessionManager.getSessionName()),
            }),
          }
        : {}),
      ...createDurableMessagingAccess({
        piDir: extensionPiDir,
        sessionId: currentSessionId,
        modelRegistry: () => runtimeModelRegistry,
      }),
      readMainLast: () =>
        withMessagingCtx((current) => lastAssistantOnBranch(current.sessionManager.getBranch())?.text),
      sendToMain: (content, details, fromTaskId) => {
        const allowed = withMessagingCtx((current) => deliveryGuard.allows(sessionViewOf(current), fromTaskId));
        if (!allowed) return "suppressed";
        try {
          pi.sendMessage(
            { customType: AGENT_MESSAGE_CUSTOM_TYPE, content, display: true, details },
            { deliverAs: "followUp", triggerTurn: true },
          );
          return "sent";
        } catch (error) {
          if (isStaleExtensionCtxError(error)) return "suppressed";
          throw error;
        }
      },
    });
    pi.registerTool({
      name: AGENTS_TOOL_NAME,
      label: AGENTS_TOOL_NAME,
      description: inSession
        ? `${agentsToolDescription}${crossSession ? ` ${sessionsToolDescription}` : ""}`
        : `List other Pi sessions of this user, send their main agent a message, or read its last answer. ${sessionsToolDescription}`,
      promptSnippet: inSession
        ? `List, message, and read the other agents of this session${crossSession ? " and other Pi sessions" : ""}`
        : "List, message, and read other Pi sessions",
      parameters: agentsParametersSchema(),
      async execute(_toolCallId, params, _signal, _onUpdate, toolCtx) {
        messagingCtx = toolCtx;
        const outcome = await service.handle({ kind: "main" }, params as AgentsParams);
        return {
          content: [{ type: "text" as const, text: outcome.text }],
          details: {},
          ...(outcome.isError ? { isError: true } : {}),
        };
      },
    });
    messaging = service;
    messagingInSession = inSession;
    if (inSession) setAgentMessagingService(service);
  };
  pi.on("session_shutdown", (event, ctx) => {
    // A reloaded or replaced extension instance must not keep serving children.
    if (messaging && getAgentMessagingService() === messaging) setAgentMessagingService(undefined);
    if (!participant) return;
    // /reload, or resuming the very same session, brings this endpoint back,
    // so its queued messages stay.
    let sameSession = false;
    ignoreStaleExtensionCtx(() => {
      const file = ctx.sessionManager.getSessionFile();
      sameSession = file !== undefined && event.targetSessionFile === file;
    });
    participant.stop({ keepInbox: event.reason === "reload" || sameSession });
    participant = undefined;
  });
  pi.on("input", (event) => {
    // Agent and session messages arrive as extension messages; only a person resets the budgets.
    if (event.source === "extension") return;
    messaging?.resetBudget();
    participant?.resetIncoming();
  });
  const publishLastAssistant = (ctx: ExtensionContext) => {
    if (!participant) return;
    ignoreStaleExtensionCtx(() => {
      const last = lastAssistantOnBranch(ctx.sessionManager.getBranch());
      participant?.setLastAssistant(last?.text, last?.at);
    });
  };
  pi.on("agent_end", (_event, ctx) => publishLastAssistant(ctx));
  pi.on("session_tree", (_event, ctx) => publishLastAssistant(ctx));
  pi.on("session_info_changed", (event) => participant?.setSessionName(event.name));

  // Durable-task restore and comparison replay wait for the first
  // session_start (issue #20): the owning session id only exists once a
  // session context does, and restore decisions depend on it. Until then the
  // maps stay empty; polling picks restored tasks up on its next tick.
  let restoredLifecycleOnce = false;
  pi.on("session_start", async (_event, ctx) => {
    try {
      ignoreStaleExtensionCtx(() => setupAgentMessaging(ctx));
    } catch (error) {
      // Messaging is optional; its failure must not skip durable restore.
      ignoreStaleExtensionCtx(() =>
        warnUser(ctx, `[pi-task] agent messaging setup failed: ${errorMessageOf(error)}`));
    }
    completionDeliveryQueue.setPersistedDeliveryIdsReader((pendingDeliveryIds) =>
      persistedCompletionDeliveryIds(
        ctx.sessionManager.getSessionFile?.(),
        pendingDeliveryIds,
      ),
    );
    runtimeModelRegistry = ctx.modelRegistry;
    if (restoredLifecycleOnce) return;
    restoredLifecycleOnce = true;
    const sessionId = sessionViewOf(ctx).getSessionId();
    try {
      await restoreActiveBackgroundTasks(
        piDir,
        backgroundTasks,
        registryEntryAliveAsync,
        async (entry) => {
          if (entry.handle?.backend === "herdr") {
            if (
              entry.handle.foregroundProcessGroupId === undefined
            ) {
              throw new Error("HerdR restore cleanup requires persisted agent identity");
            }
            await asyncHerdr.close(entry.handle);
          } else {
            const paneId = entry.handle?.backend === "tmux"
              ? entry.handle.resourceId
              : entry.paneId;
            if (paneId) await killAgentPaneStrictAsync(paneId, null);
          }
        },
        sessionId ? { sessionId } : undefined,
      );
    } catch (error) {
      // Restore must never abort the session; durable records stay on disk
      // and the next session_start retries them.
      console.error(
        `[pi-task] background task restore failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const currentSession = sessionViewOf(ctx);
    if (currentSession.getSessionId()) {
      restoreBackgroundTaskDeliveryGuards(
        backgroundTasks,
        sessionId,
        deliveryGuard,
      );
    }

    let durableHistory: ReturnType<typeof readTaskSessionHistory>;
    try {
      durableHistory = readTaskSessionHistory(piDir);
    } catch (error) {
      // Corrupt history is not an empty history: keep the file intact and
      // defer delivery/replay until a later startup can read it safely.
      console.error(
        `[pi-task] durable history restore skipped: ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }

    if (currentSession.getSessionId()) {
      for (const history of durableHistory) {
        // Registry-adopted tasks are authoritative when a transfer left the
        // two durable records temporarily out of sync.
        if (history.ownerSessionId === undefined || backgroundTasks.has(history.id)) continue;
        deliveryGuard.restore(history.id, {
          sessionId: history.ownerSessionId,
          leafId: history.ownerLeafId ?? null,
        });
      }
    }

    // Durable recovery identifies live submissions before stale-SDK
    // reconciliation and restores their progress stream.
    const recoveredWatchErrors = new Set<string>();
    let recoveredDurableTaskIds: ReadonlySet<string> = new Set();
    try {
      recoveredDurableTaskIds = await resumeDurableAfterRestart({
        pi,
        piDir,
        sessionId,
        onStoreFailure: (databasePath, error) => {
          // Common with several sessions open: another one holds that store.
          ignoreStaleExtensionCtx(() =>
            warnUser(
              ctx,
              `[pi-task] durable resume skipped for ${databasePath || "a recorded store"}: ${errorMessageOf(error)}`,
            ));
        },
        modelRegistry: ctx.modelRegistry,
        enqueueDelivery: (deliveryId, delivery) =>
          completionDeliveryQueue.enqueue(deliveryId, delivery),
        onTaskResumed: (taskId, history, childConversationId) => {
          if (!history || history.status !== "running" || backgroundTasks.has(taskId)) return;
          backgroundTasks.set(taskId, {
            dir: history.dir,
            ...(history.cwd !== undefined ? { cwd: history.cwd } : {}),
            agentType: history.agentType,
            sessionName: history.sessionName,
            backend: "durable",
            originalPane: null,
            description: history.description,
            startedAt: history.startedAt,
            toolUses: 0,
            turns: 0,
            conversationId: childConversationId,
            ...(history.ownerSessionId !== undefined
              ? { ownerSessionId: history.ownerSessionId }
              : {}),
            ...(history.ownerLeafId !== undefined
              ? { ownerLeafId: history.ownerLeafId }
              : {}),
            recentCalls: [],
            status: "running",
          });
          taskWidget.ensureTaskWidget(ctx);
        },
        onTaskProgress: (taskId, items, toolUses, agent, metadata) => {
          taskWidget.setLiveTranscript(taskId, items, toolUses, agent, metadata);
        },
        onTaskWatchError: (taskId, items, toolUses) => {
          if (recoveredWatchErrors.has(taskId)) return;
          recoveredWatchErrors.add(taskId);
          taskWidget.setLiveTranscript(
            taskId,
            [
              ...items,
              {
                type: "system",
                text: "Live durable updates are unavailable; the task continues running.",
                timestamp: "",
              },
            ],
            toolUses,
          );
        },
        onTaskSettled: (taskId, _history, status) => {
          const task = backgroundTasks.get(taskId);
          if (!task || task.backend !== "durable") return;
          task.status = status;
          task.completedAt = Date.now();
          backgroundTasks.delete(taskId);
          taskWidget.noteTaskFinished(taskId, task, task.completedAt);
          clearTaskWidgetIfIdle();
        },
      });
    } catch (error) {
      console.error(
        `[pi-task] durable resume skipped: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    try {
      reconcileStaleSdkBackgroundTasks(piDir, recoveredDurableTaskIds, { sessionId });
    } catch (error) {
      console.error(
        `[pi-task] stale-SDK reconciliation skipped: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const activeDurableTaskIds = new Set(
      [...backgroundTasks.entries(), ...foregroundTasks.entries()]
        .filter(([, task]) => task.backend === "durable")
        .map(([taskId]) => taskId),
    );
    try {
      await reconcileUnadmittedDurableTasks({
        piDir,
        sessionId,
        recoveredTaskIds: recoveredDurableTaskIds,
        activeTaskIds: activeDurableTaskIds,
        modelRegistry: ctx.modelRegistry,
      });
    } catch (error) {
      console.error(
        `[pi-task] durable admission reconciliation skipped: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    try {
      // Without a session file there is nothing to check a notice against, so
      // every start would replay every finished task.
      const sessionFile = ctx.sessionManager.getSessionFile?.();
      if (sessionFile) {
        const history = readTaskSessionHistory(piDir);
        // Best-effort: a store that cannot be probed leaves its rows on the pid
        // rule, exactly as before this liveness check existed.
        const liveness = await resolveLostNoticeDurableLiveness({
          history,
          sessionId: sessionId ?? "",
          piDir,
        }).catch(() => new Map());
        replayLostCompletionNotices({
          history,
          sessionId: sessionId ?? "",
          persisted: (ids) => persistedCompletionDeliveryIds(sessionFile, ids),
          ownerLiveness: (entry) => liveness.get(entry.id),
          pi,
          queue: completionDeliveryQueue,
          allows: (taskId) => deliveryGuard.allows(currentSession, taskId),
        });
      }
    } catch (error) {
      console.error(
        `[pi-task] lost completion notice replay skipped: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    // With durable recovery and stale-SDK reconciliation complete, comparison
    // replay can include siblings interrupted by the previous process.
    let restoredComparisonRuns: ReturnType<typeof restoreComparisonGroups>;
    try {
      restoredComparisonRuns = restoreComparisonGroups(
        piDir,
        backgroundTasks,
        comparisonCoordinator,
        sessionId,
        ({ groupId, taskIds, reason }) => {
          console.warn(
            `[pi-task] deferred comparison group ${groupId} (${reason}); ` +
              `ownership is not atomic for ${taskIds.join(", ")}`,
          );
        },
      );
    } catch (error) {
      console.error(
        `[pi-task] comparison replay skipped: ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }
    for (const run of restoredComparisonRuns) {
      const allowed = deliveryGuard.allows(currentSession, run.taskId);
      // Replay is best-effort: a non-stale send failure must not abort the
      // session. The delivered marker stays unset, so the group is recovered
      // and retried on the next extension load.
      try {
        comparisonCoordinator.recordTaskSettled(
          run.taskId,
          run,
          pi,
          allowed,
          (taskIds) => markComparisonGroupDelivered(piDir, taskIds),
          (taskId) => deliveryGuard.allows(currentSession, taskId),
          (taskIds) => markComparisonGroupPartiallyDelivered(piDir, taskIds),
        );
      } catch {
        // Retry on next restart via durable history.
      }
    }
  });

  const stopBackgroundPolling = startBackgroundPolling(
    {
      backgroundTasks,
      checkTaskCompletion,
      resourceExists: (task) => task.handle?.backend === "herdr"
        ? createDefaultHerdrTerminalBackend().isAlive(task.handle)
        : task.paneId
          ? probePaneAsync(task.paneId).then((probe) => probe.state)
          : false,
      clearTaskWidgetIfIdle,
      completeTask: completeTaskWithDelivery,
      onComparisonSettled: comparisonSettledHandler,
      onTaskFinished: (id, task) => taskWidget.noteTaskFinished(id, task),
      deliveryGuard: (id) => {
        const ctx = taskWidget.getContext();
        return ctx ? deliveryGuard.allows(sessionViewOf(ctx), id) : true;
      },
      hardTimeoutMs: envHardTimeoutMs(),
      MAX_POLL_ERRORS,
      piDir,
      pi,
      notifyUser: (text) =>
        ignoreStaleExtensionCtx(() => {
          if (backgroundWarnCtx) warnUser(backgroundWarnCtx, text);
          else console.error(text);
        }),
      steerTask: (task, prompt) =>
        steerRunningBackgroundTaskAsync(task.paneId, prompt, task.handle)
          .then((result) => result.ok),
    },
    BACKGROUND_CHECK_MS,
  );

  const controlTask = (
    request: Parameters<typeof handleTaskControl>[0],
    modelRegistry?: DurableRuntimeModelRegistry,
  ) =>
    handleTaskControl(request, {
      pi,
      piDir,
      backgroundTasks,
      foregroundTasks,
      registryEntryStatus: registryEntryCancellationStatus,
      clearTaskWidgetIfIdle,
      completeTask: completeTaskWithDelivery,
      onComparisonSettled: comparisonSettledHandler,
      noteTaskFinished: (id, task) => taskWidget.noteTaskFinished(id, task),
      abortDurable: (taskId) => abortDurableTask(piDir, taskId, { modelRegistry }),
    });

  // prepareLoadout gets no session context, so the roster reads the last cwd
  // this session actually ran in. Updated at session start and on each call.
  let lastCwd = process.cwd();

  // Background work runs outside any handler, so it cannot receive a ctx as an argument. This
  // holds the session's own ctx for warnings raised from a poll loop, and is cleared on shutdown.
  // Reads go through `ignoreStaleExtensionCtx`: the host throws from a getter such as `hasUI`
  // once the context is stale, so wrapping only the `notify` call would not be enough.
  let backgroundWarnCtx: ExtensionContext | undefined;

  // ── Panel ready at session start ───────────────────────────────────────

  pi.on("session_start", (_event, ctx) => {
    lastCwd = ctx.cwd;
    backgroundWarnCtx = ctx;
    ignoreStaleExtensionCtx(() => taskWidget.ensurePanelEditor(ctx));
  });

  // ── Cleanup on shutdown ────────────────────────────────────────────────

  pi.on("session_shutdown", () => {
    stopBackgroundPolling();
    backgroundWarnCtx = undefined;
    clearInterval(countInterval);
    taskWidget.dispose();
    completionDeliveryQueue.dispose();
  });

      // ── Custom notification renderer ───────────────────────────────────────
      pi.registerMessageRenderer?.("task-complete", createTaskCompleteRenderer());

  // ── Tool Registration ──────────────────────────────────────────────────

  pi.registerTool({
    name: taskToolName,
    label: taskToolName,
    description: buildTaskToolDescription(discoverAgents(process.cwd(), BUNDLED_AGENT_DIR).agents),
    // The declared roster above is only the registration-time value. pi calls
    // prepareLoadout on every turn, so the roster follows the session's cwd and
    // picks up an added or edited role file without a restart.
    prepareLoadout: (loadout) => rosterLoadoutChange(loadout, lastCwd, BUNDLED_AGENT_DIR, taskToolName),
    promptSnippet: "Delegate work to a specialist agent",
    // Permission extensions read these hints (docs/extensions.md, "Tool
    // exposure"): a task spawns external agent processes (open world) and
    // writes through its child (not read-only). destructiveHint and
    // idempotentHint stay at their MCP defaults — a child may delete data, and
    // re-calling starts another task — which is the conservative truth.
    annotations: { readOnlyHint: false, openWorldHint: true },
    // Codemode scripts resolve a call to structuredContent instead of the
    // text; the schema names the fields execute already builds onto details.
    outputSchema: taskResultOutputSchema(),
        parameters: taskParametersSchema(),

        execute: withTaskStructuredContent(
          async function execute(toolCallId, params, signal, onUpdate, ctx) {
      try {
      // Control requests (status/cancel) are a user action and live on the
      // `/task` command, so every tool call here starts or resumes work.
      const parsedTaskParams = parseTaskStartRequest(params);
      if (!parsedTaskParams) {
        const reason = taskStartRequestError(params) ?? "expected a start/resume request";
        return {
          content: [{ type: "text" as const, text: `Invalid task request: ${reason}.` }],
          details: { phase: "failed" as const, error: "invalid_task_request", reason },
          isError: true,
        };
      }

      let taskParams = parsedTaskParams;

      lastCwd = ctx.cwd;
      const { agents, piDir } = discoverAgents(ctx.cwd, BUNDLED_AGENT_DIR);
      const parentToolNames: string[] = [];
      // Entry module path per configured extension tool, so the durable bridge
      // can re-host requested research tools (websearch, web_fetch, …) whose
      // execute does not need Pi's extension runtime.
      const parentExtensionToolSources: Record<string, string> = {};
      for (const tool of pi
        // Source-lint guard (test/prompt.test.ts) forbids the single-line form:
        // enumeration belongs to task execution, never extension load.
        .getAllTools()) {
        if (!tool.name || tool.name === taskToolName) continue;
        // With messaging on, `agents` is pi-task's own: durable children get a
        // native copy (never a re-hosted one acting as the main agent), and
        // other children cannot host it.
        if (messaging && tool.name === AGENTS_TOOL_NAME) continue;
        parentToolNames.push(tool.name);
        if (
          (tool.exposure === "direct" || tool.exposure === "model-only") &&
          tool.sourceInfo?.origin === "package" &&
          tool.sourceInfo.path
        ) {
          parentExtensionToolSources[tool.name] = tool.sourceInfo.path;
        }
      }
      const preflight = resolveTaskAgentPreflight(agents, taskParams.agent_type);
      if (!preflight.ok) {
        return {
          content: [
            {
              type: "text" as const,
              text: preflight.result.text,
            },
          ],
          details: {
            phase: "failed" as const,
            error: preflight.result.error,
          },
          isError: true,
        };
      }
      const agent = resolveTaskThinking(preflight.agent, taskParams.thinking);
      if (taskParams.cwd !== undefined) {
        const requestedTaskCwd = resolveTaskCwd(ctx.cwd, taskParams.cwd);
        if (requestedTaskCwd.kind === "invalid") {
          return {
            content: [{ type: "text" as const, text: requestedTaskCwd.message }],
            details: { phase: "failed" as const, error: "invalid cwd" },
            isError: true,
          };
        }
      }
      let persistedTaskCwd: string | undefined;

      // ── Resolve task identity: new, task resume, or conversation resume ──
      const conversationId = normalizeConversationId(taskParams.conversation_id);
      const taskId = normalizeConversationId(taskParams.task_id);

      if (taskParams.compare) {
        if (taskId || conversationId) {
          return {
            content: [
              {
                type: "text" as const,
                text: "Comparison mode (compare: true) does not support task_id or conversation_id resume in V1.",
              },
            ],
            details: {
              phase: "failed" as const,
              error: "resume_unsupported_for_compare",
            },
            isError: true,
          };
        }
        const compareEffectiveTools = buildAgentToolSelection({
          tools: agent.tools,
          disallowedTools: agent.disallowedTools,
          parentToolNames,
          taskToolName,
        }).tools;
        const compareAllowed = isTaskCompareAllowed(agent, compareEffectiveTools);
        if (!compareAllowed.allowed) {
          return {
            content: [{ type: "text" as const, text: compareAllowed.reason }],
            details: {
              phase: "failed" as const,
              error: "compare_disallowed_for_agent",
              reason: compareAllowed.reason,
            },
            isError: true,
          };
        }
        const modelResolution = resolveCompareModels(agent);
        if (!modelResolution.ok) {
          return {
            content: [{ type: "text" as const, text: modelResolution.reason }],
            details: {
              phase: "failed" as const,
              error: "insufficient_models_for_compare",
              reason: modelResolution.reason,
            },
            isError: true,
          };
        }
      }

      const claudeRuntime = agent.runtime === "claude";
      if (claudeRuntime) {
        if (conversationId || taskId) {
          return {
            content: [
              {
                type: "text" as const,
                text: `Agent "${agent.name}" uses the Claude Code runtime, which does not support conversation_id or task_id resume. Omit both for a one-shot claude task.`,
              },
            ],
            details: {
              phase: "failed" as const,
              error: "resume_unsupported_for_claude_runtime",
            },
            isError: true,
          };
        }
        if (taskParams.compare) {
          return {
            content: [
              {
                type: "text" as const,
                text: `Comparison mode is not supported for the Claude Code runtime (agent "${agent.name}"). Pi-runtime agents are required for compare.`,
              },
            ],
            details: {
              phase: "failed" as const,
              error: "compare_unsupported_for_claude_runtime",
            },
            isError: true,
          };
        }
        const requestedBackendRaw = (process.env.PI_TASK_BACKEND ?? "auto").trim().toLowerCase();
        if (requestedBackendRaw === "sdk") {
          return {
            content: [
              {
                type: "text" as const,
                text: `Agent "${agent.name}" uses the Claude Code runtime, which requires the herdr or tmux backend. PI_TASK_BACKEND=sdk is not supported for claude tasks.`,
              },
            ],
            details: {
              phase: "failed" as const,
              error: "sdk_unsupported_for_claude_runtime",
            },
            isError: true,
          };
        }
      }

      // Replay safety (pi-durable's find-before-create): a fresh start is
      // identified by its intent, so a re-invocation of the same delegation
      // is answered with the live task instead of spawning a twin.
      const startIntent = startIntentHash({
        agentName: agent.name,
        params: taskParams,
        ctxCwd: ctx.cwd,
        claudeRuntime,
      });
      const durableOwner = durableParentOf(sessionViewOf(ctx));

      const admissionKey = conversationId
        ? `${piDir}\u0000conversation:${conversationId}`
        : taskId
          ? `${piDir}\u0000task:${taskId}`
          : startIntent
            ? `${piDir}\u0000intent:${startIntent}`
            : undefined;
      return await serializeTaskAdmission(admissionKey, async () => {
        const taskSessionsRegistry = conversationId
          ? readTaskSessionsRegistry(piDir)
          : {};
        // Validate every durable source before resolving/resuming or launching
        // a child. Missing files remain valid empty state; unreadable files
        // fail before any backend resource can be created.
        const registryEntries = readRegistry(piDir);
        readTaskSessionHistory(piDir);

        if (startIntent !== undefined) {
          // Find-before-create: a live registry entry with this intent owned
          // by this session is the same delegation — answer with it.
          const twin = registryEntries.find(
            (entry) =>
              entry.intentHash === startIntent &&
              entry.ownerSessionId !== undefined &&
              entry.ownerSessionId === durableOwner.ownerSessionId,
          );
          if (twin) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: `An identical task is already running as task_id "${twin.id}" (${twin.agentType}). Inspect or resume it with that task_id instead of starting a duplicate; /task cancel ${twin.id} stops it, or vary the prompt to run a second copy.`,
                },
              ],
              details: {
                phase: "running" as const,
                task_id: twin.id,
                agent_type: twin.agentType,
                description: twin.description,
                background: true,
                duplicate_start: true,
              },
            };
          }
        }
        const registeredTaskId = conversationId
          ? taskSessionsRegistry[conversationId]?.task_id
          : undefined;

      if (
        taskParams.task_id &&
        registeredTaskId &&
        taskParams.task_id !== registeredTaskId
      ) {
        return {
          content: [
            {
              type: "text" as const,
              text: `conversation_id "${conversationId}" maps to ${registeredTaskId}, not ${taskParams.task_id}. Omit task_id or use the mapped task id.`,
            },
          ],
          details: {
            phase: "failed" as const,
            error: "conversation_id/task_id mismatch",
          },
          isError: true,
        };
      }

      // Resolve `results_from` at admission: every referenced id must name a
      // settled, same-owner task, or this call is refused before any backend
      // resource exists. Resolution happens here — not when a child is drained
      // — because pi-task has no queue of admitted-but-unstarted children, and
      // a child that started without its named inputs would be the wrong
      // child. The resolved text becomes part of the prompt, so a durable
      // resume of this child keeps it in context.
      const resultsResolution = resolveResultsFrom({
        piDir,
        ids: taskParams.results_from,
        session: sessionViewOf(ctx),
        selfTaskId: taskParams.task_id ?? registeredTaskId,
      });
      if (resultsResolution.kind === "rejected") return resultsResolution.result;
      const resultInjection = resultsResolution.injection;

          let id: string;
          let sessionName: string;
          let resume = false;
          let resumeBackend: ExecutionBackend | undefined;
          let resumeSessionRef: string | undefined;
    
          const artifactsDir = join(piDir, "artifacts", "tasks");
    
          if (registeredTaskId) {
        const resumeResolution = resolveConversationResume({
          conversationId: conversationId!,
          registeredTaskId,
          taskParams,
          agentName: agent.name,
          piDir,
          artifactsDir,
          extensionPiDir,
          ctx,
          backgroundTasks,
          deliveryGuard,
          registryEntryStatus,
          ...(resultInjection ? { resultInjection } : {}),
        });
        if (resumeResolution.kind === "handled") return resumeResolution.result;
        id = resumeResolution.id;
        sessionName = resumeResolution.sessionName;
        resume = true;
        resumeSessionRef = resumeResolution.resumeSessionRef;
        persistedTaskCwd = resumeResolution.persistedTaskCwd;
      } else if (taskParams.task_id) {
        const taskResumeResolution = resolveTaskResume({
          requestedTaskId: taskParams.task_id!,
          taskParams,
          agentName: agent.name,
          piDir,
          artifactsDir,
          conversationId,
          extensionPiDir,
          ctx,
          backgroundTasks,
          deliveryGuard,
          registryEntryStatus,
          ...(resultInjection ? { resultInjection } : {}),
        });
        if (taskResumeResolution.kind === "handled") return taskResumeResolution.result;
        taskParams = taskResumeResolution.taskParams;
        id = taskResumeResolution.id;
        sessionName = taskResumeResolution.sessionName;
        resume = taskResumeResolution.resume;
        resumeBackend = taskResumeResolution.backend;
        resumeSessionRef = taskResumeResolution.resumeSessionRef;
        persistedTaskCwd = taskResumeResolution.persistedTaskCwd;

       } else {
         id = `${Date.now().toString(36)}-${randomUUID().slice(0, 4)}`;
         sessionName = conversationId ?? `task-${id}`;
       }

      // Backend selection: PI_TASK_BACKEND env > `taskBackend` setting > auto.
      // Settings live on the extension API (pi.getSettings), not the tool ctx;
      // headless harnesses may omit it, in which case the setting is absent.
      const settings = typeof pi.getSettings === "function"
        ? (pi.getSettings() as Record<string, unknown> | undefined)
        : undefined;
      const settingsBackend = typeof settings?.taskBackend === "string" ? settings.taskBackend : undefined;

      // Resolve `results_from` at admission: every referenced id must name a
      // settled, same-owner task, or this call is refused before any backend
      // resource exists. The resolved text becomes part of the prompt, so a
      // durable resume of this child keeps it in context.
      const taskPreparation = await prepareTaskExecution({
        taskParams,
        agent,
        ctx,
        artifactsDir,
        id,
        conversationId,
        persistedTaskCwd,
        settingsBackend,
        ...(resultInjection ? { resultInjection } : {}),
      });
      if (taskPreparation.kind === "handled") return taskPreparation.result;
      const {
        taskCwd,
        skillPaths,
        descText,
        isBackground,
        promptContent: firstLaunchPrompt,
        followUpPrompt,
        sessionDir,
      } = taskPreparation;

      // ── Claude Code runtime setup: pinned session id + transcript path ──
      // The UUID is the durable identity: it is persisted on every task/
      // registry/history record so post-restart polling can rebuild the
      // transcript path from cwd + claudeSessionId (sessionName stays the
      // ordinary task-<id> name).
      const claudeSessionId = claudeRuntime ? randomUUID() : undefined;
      const claudeSessionFile = claudeRuntime && claudeSessionId
        ? claudeSessionFilePath(taskCwd, claudeSessionId)
        : undefined;
      const claudeTaskRuntime = claudeRuntime ? ("claude" as const) : undefined;
      // Claude Code has no --append-system-prompt: the agent body is
      // prepended to the task prompt itself.
      const claudePrompt = claudeRuntime
        ? agent.body
          ? `${agent.body}\n\n---\n\n${firstLaunchPrompt}`
          : firstLaunchPrompt
        : undefined;

      // ─── Build and run the sub-agent pi process ──────────────────────────
      const backendResolution = await resolveTaskBackend({
        allowAcpSession: !claudeRuntime && !conversationId,
        settingsBackend,
      });
      if (!backendResolution.ok) {
        return {
          content: [{ type: "text", text: backendResolution.error }],
          details: {
            phase: "failed" as const,
            error: backendResolution.kind === "invalid"
              ? "invalid backend"
              : backendResolution.error,
          },
        };
      }
      const {
        requestedBackend,
        herdrBackend,
      } = backendResolution;
      const selectedBackend = resumeBackend ?? backendResolution.selectedBackend;
      const promptContent = reopensChildSession({ resume, selectedBackend, resumeBackend })
        ? followUpPrompt
        : firstLaunchPrompt;
      // Fast mode: agent frontmatter is the explicit setting and wins over the
      // session's `--fast` flag. Terminal children launched with `--no-extensions`
      // load pi-task's own provider bridge instead of the user's extensions, so the
      // launch decision stays on the explicit signal only. Extension-less children
      // (durable, SDK) never run the user's fast-mode extension, so they also mirror
      // its persisted switch (gpt-config's `fastMode`).
      const effectiveFast = resolveTaskFastMode(agent.fast, pi.getFlag("fast") === true);
      const isolatedFast = effectiveFast || gptConfigFastEnabled(settings);
      if (claudeRuntime && selectedBackend === "sdk") {
        return {
          content: [
            {
              type: "text" as const,
              text: `Agent "${agent.name}" uses the Claude Code runtime, which requires an active HerdR or tmux terminal backend. Start Pi inside HerdR or tmux, or set PI_TASK_BACKEND=herdr|tmux.`,
            },
          ],
          details: {
            phase: "failed" as const,
            error: "sdk_unsupported_for_claude_runtime",
          },
          isError: true,
        };
      }
      if (conversationId && selectedBackend === "sdk") {
        return durableConversationRejection(conversationId);
      }
      if (selectedBackend === "durable") {
        if (claudeRuntime) {
          return {
            content: [
              {
                type: "text" as const,
                text: `Agent "${agent.name}" uses the Claude Code runtime, which the durable backend does not host. Use the herdr or tmux backend for claude tasks.`,
              },
            ],
            details: {
              phase: "failed" as const,
              error: "claude unsupported on durable backend",
            },
            isError: true,
          };
        }
        if (conversationId) return durableConversationRejection(conversationId);
        if (taskParams.compare) {
          return {
            content: [
              {
                type: "text" as const,
                text: "The durable backend does not support comparison mode. Omit compare, or use a terminal backend.",
              },
            ],
            details: {
              phase: "failed" as const,
              error: "unsupported on durable backend",
            },
            isError: true,
          };
        }
        return executeDurableTask({
          id,
          agent,
          description: descText,
          sessionName,
          prompt: promptContent,
          cwd: taskCwd,
          ctx,
          pi,
          piDir,
          artifactsDir,
          toolCallId,
          signal,
          fast: isolatedFast,
          parentExtensionToolSources,
          isBackground,
          timeoutMinutes:
            taskParams.timeout_minutes ?? agent.timeoutMinutes,
          maxRetries: agent.maxRetries,
          notifyUser: (text) =>
            ignoreStaleExtensionCtx(() => {
              if (backgroundWarnCtx) warnUser(backgroundWarnCtx, text);
              else console.error(text);
            }),
          backgroundTasks,
          foregroundTasks,
          deliveryGuard,
          taskWidget,
          clearTaskWidgetIfIdle,
          ensureTaskWidget: () =>
            ignoreStaleExtensionCtx(() => ensureTaskWidget(ctx)),
          enqueueDelivery: (delivery, deliveryId) =>
            completionDeliveryQueue.enqueue(deliveryId, delivery),
        });
      }
      await materializeTaskExecution({
        piDir,
        artifactsDir,
        id,
        sessionDir,
        conversationId,
      });

      if (taskParams.compare) {
        return executeComparisonTask({
          agent,
          description: descText,
          prompt: promptContent,
          cwd: taskCwd,
          artifactsDir,
          piDir,
          ctx,
          pi,
          parentToolNames,
          taskToolName,
          skillPaths,
          fast: effectiveFast,
          selectedBackend,
          terminalBackend: herdrBackend,
          taskExtensionPath: TASK_EXTENSION_PATH,
          workspaceGroup: taskParams.workspace_group,
          signal,
          onUpdate,
          isBackground,
          foregroundTasks,
          backgroundTasks,
          deliveryGuard,
          comparisonCoordinator,
          taskWidget,
          clearTaskWidgetIfIdle,
          ensureTaskWidget: () =>
            ignoreStaleExtensionCtx(() => ensureTaskWidget(ctx)),
          markComparisonGroupDelivered: (taskIds) =>
            markComparisonGroupDelivered(piDir, taskIds),
          markComparisonGroupPartiallyDelivered: (taskIds) =>
            markComparisonGroupPartiallyDelivered(piDir, taskIds),
        });
      }
      let promptLaunch:
        | { systemPromptPath: string; deferTaskPrompt: boolean }
        | undefined;
      if (selectedBackend === "herdr" && !claudeRuntime) {
        promptLaunch = {
          systemPromptPath: join(sessionDir, "agent-system-prompt.md"),
          deferTaskPrompt: true,
        };
        await writeFile(promptLaunch.systemPromptPath, agent.body, "utf8");
      }
      const herdrRequiredExtension =
        selectedBackend === "herdr" && !claudeRuntime
          ? resolveHerdrPiIntegrationExtension()
          : undefined;
      const piArgs = claudeRuntime && claudeSessionId
        ? buildClaudeArgs({
            agent,
            sessionId: claudeSessionId,
            promptContent: claudePrompt ?? promptContent,
            // The initial prompt is submitted via `herdr agent prompt` / the
            // tmux command line, never as a positional argv element.
            deferTaskPrompt: true,
          })
        : buildPiArgs(
        agent,
        sessionName,
        sessionDir,
        promptContent,
        resume,
        parentToolNames,
        taskToolName,
        resumeSessionRef,
        promptLaunch,
        skillPaths,
        effectiveFast,
        TASK_EXTENSION_PATH,
        herdrRequiredExtension ? [herdrRequiredExtension] : undefined,
      );
      const useSdkBackend = selectedBackend === "sdk";

          const toolSelection = buildAgentToolSelection({
            tools: agent.tools,
            disallowedTools: agent.disallowedTools,
            parentToolNames,
            taskToolName,
          });
      const foregroundTask: BackgroundTask | undefined = isBackground
        ? undefined
        : {
            dir: artifactsDir,
            cwd: taskCwd,
            agentType: agent.name,
            sessionName,
            backend: selectedBackend,
            runtime: claudeTaskRuntime,
            ...(claudeRuntime ? { claudeSessionId, claudeSessionFile } : {}),
            originalPane: null,
            description: descText,
            startedAt: Date.now(),
            toolUses: 0,
            turns: 0,
            conversationId,
            ...durableParentOf(sessionViewOf(ctx)),
            recentCalls: [],
          };

      if (foregroundTask) {
        foregroundTasks.set(id, foregroundTask);
        ignoreStaleExtensionCtx(() => ensureTaskWidget(ctx));
      }

          // Prefer tmux when the parent Pi is running inside tmux so users can watch
          // the subagent's interactive Pi TUI. Fall back to the SDK only when tmux is
          // unavailable, or when explicitly forced with PI_TASK_BACKEND=sdk.
          if (useSdkBackend) {
            return executeSdkTask({
              id,
              piToolCallId: toolCallId,
              agent,
              description: descText,
              sessionName,
              prompt: promptContent,
              cwd: taskCwd,
              ctx,
              pi,
              piDir,
              artifactsDir,
              conversationId,
              toolSelection,
              skillPaths,
              promptTemplatePaths: activeParentPromptPaths(
                pi.getCommands(),
                ctx.cwd,
                taskCwd,
              ),
              fast: isolatedFast,
              signal,
              isBackground,
              foregroundTask,
              backgroundTasks,
              foregroundTasks,
              deliveryGuard,
              taskWidget,
              ensureTaskWidget: () =>
                ignoreStaleExtensionCtx(() => ensureTaskWidget(ctx)),
              clearTaskWidgetIfIdle,
              enqueueDelivery: (delivery, deliveryId) =>
                completionDeliveryQueue.enqueue(deliveryId, delivery),
            });
          }

      return executeTerminalTask({
        id,
        agentName: agent.name,
        description: descText,
        sessionName,
        sessionDir,
        artifactsDir,
        cwd: taskCwd,
        conversationId,
        ...(startIntent !== undefined ? { intentHash: startIntent } : {}),
        piDir,
        prompt: claudePrompt ?? promptContent,
        runtime: claudeTaskRuntime,
        ...(claudeRuntime ? { claudeSessionId, claudeSessionFile } : {}),
        piArgs,
        selectedBackend,
        requestedBackend,
        terminalBackend: herdrBackend,
        workspaceGroup: taskParams.workspace_group,
        foregroundTask,
        agentMaxTurns: () => agent.maxTurns,
        timeoutMinutes:
          taskParams.timeout_minutes ?? agent.timeoutMinutes,
        maxRetries: agent.maxRetries,
        signal,
        onUpdate,
        ctx,
        pi,
        backgroundTasks,
        foregroundTasks,
        deliveryGuard,
        clearTaskWidgetIfIdle,
        ensureTaskWidget: () =>
          ignoreStaleExtensionCtx(() => ensureTaskWidget(ctx)),
      });
      });
      } catch (error) {
        if (!(error instanceof DurableStateError)) throw error;
        return {
          content: [{
            type: "text" as const,
            text: `${error.message} Repair the durable file before retrying the task operation.`,
          }],
          details: {
            phase: "failed" as const,
            error: "durable_state_unreadable",
            file: basename(error.file),
            reason: error.reason,
          },
          isError: true,
        };
      }
      },
        ),

        renderCall,
        renderResult,
  });

  /** Durable conversation rows for a pi dir, or a reason they could not be read. */
  const taskSessionListing = (cwd: string): { text: string; level: "info" | "error" } => {
    try {
      const { piDir } = discoverAgents(cwd);
      const registry = readTaskSessionsRegistry(piDir);
      const rows = Object.entries(registry)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([conversationId, entry]) => `- ${conversationId} -> ${entry.task_id}`);
      return {
        text: rows.length > 0
          ? `Durable pi-task conversations:\n${rows.join("\n")}`
          : "No durable pi-task conversations found.",
        level: "info",
      };
    } catch (error) {
      return {
        text: error instanceof Error
          ? `${error.message} Repair the file before retrying.`
          : `Could not read durable pi-task conversations: ${String(error)}`,
        level: "error",
      };
    }
  };

  /**
   * Task control for the user.
   *
   * Status and cancel used to be tool operations, which cost the model a turn
   * to reach and every turn a schema entry to describe. They are a user action,
   * so they belong on a command.
   */
  pi.registerCommand("task", {
    description:
      "Toggle the task progress monitor; /task [list | status <id> | cancel <id> | delivery list | delivery cancel <id> [startedAt]]",
    handler: async (args, ctx) => {
      const [subcommand, ...subcommandArgs] = args.trim().split(/\s+/).filter(Boolean);
      const id = subcommandArgs[0];
      if (!subcommand) {
        const visible = taskWidget.toggleTaskMonitor(ctx);
        if (visible === undefined) {
          ctx.ui.notify("/task monitor toggling requires Pi's interactive TUI; use /task list to inspect tasks.", "warning");
        } else {
          ctx.ui.notify(`Task progress monitor ${visible ? "shown" : "hidden"}.`, "info");
        }
        return;
      }
      if (subcommand === "delivery") {
        const [deliveryAction, taskId, startedAt] = subcommandArgs;
        const pendingDeliveries = completionDeliveryQueue.pendingDeliveryIds();
        if (deliveryAction === "list") {
          const listing = pendingDeliveries.length === 0
            ? "No completion notices are awaiting persistence."
            : pendingDeliveries.map((deliveryId, index) => {
                const separator = deliveryId.lastIndexOf("\u0000");
                const detail = separator >= 0
                  ? `${deliveryId.slice(0, separator).replaceAll("\u0000", " / ")} (startedAt ${deliveryId.slice(separator + 1)})`
                  : deliveryId;
                return `#${index + 1} ${detail}`;
              }).join("\n");
          ctx.ui.notify(listing, "info");
          return;
        }
        if (deliveryAction !== "cancel" || !taskId) {
          ctx.ui.notify("Usage: /task delivery list | /task delivery cancel <task-id> [startedAt] | /task delivery cancel #<number>", "error");
          return;
        }
        const indexMatch = /^#([1-9]\d*)$/.exec(taskId);
        const matchingDeliveries = indexMatch
          ? (pendingDeliveries[Number(indexMatch[1]) - 1]
            ? [pendingDeliveries[Number(indexMatch[1]) - 1]!]
            : [])
          : pendingDeliveries.filter((deliveryId) => {
              const separator = deliveryId.lastIndexOf("\u0000");
              return deliveryId.slice(0, separator) === taskId &&
                (startedAt === undefined || deliveryId.slice(separator + 1) === startedAt);
            });
        if (matchingDeliveries.length !== 1) {
          ctx.ui.notify(
            matchingDeliveries.length === 0
              ? `No pending completion notice found for task ${taskId}.`
              : `More than one completion notice is pending for ${taskId}; run /task delivery list and specify startedAt or use #<number>.`,
            "error",
          );
          return;
        }
        const cancelled = completionDeliveryQueue.cancelPending(matchingDeliveries[0]!);
        ctx.ui.notify(
          cancelled
            ? `Abandoned the pending completion notice for ${taskId}; its task status/history is unchanged.`
            : `The completion notice for ${taskId} was already resolved.`,
          cancelled ? "info" : "warning",
        );
        return;
      }
      if (subcommand !== "status" && subcommand !== "cancel") {
        // Explicit /task list opens the task browser in TUI and keeps the
        // durable-conversation text listing in headless contexts.
        if (subcommand === "list" && (await taskWidget.openOverlay(ctx))) return;
        const listing = taskSessionListing(ctx.sessionManager?.getCwd?.() ?? process.cwd());
        ctx.ui.notify(listing.text, listing.level);
        return;
      }
      const request = parseTaskControlRequest({ operation: subcommand, task_id: id });
      if (!request) {
        ctx.ui.notify(`/task ${subcommand} needs a task id. Run /task list to inspect tasks.`, "error");
        return;
      }
      const result = await controlTask(request, ctx.modelRegistry);
      ctx.ui.notify(result.content[0].text.trim(), result.isError ? "error" : "info");
    },
  });

  pi.registerCommand("agents", {
    description: "Browse this session's subagent transcripts read-only",
    handler: async (_args, ctx) => {
      if (await taskWidget.openAgentSwitcher(ctx)) return;
      ctx.ui.notify("/agents requires Pi's interactive TUI.", "warning");
    },
  });
}
