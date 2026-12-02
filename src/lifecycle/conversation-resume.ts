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
import { taskRejectionToToolResult } from "../tool/rejection.js";
import type { TaskStartRequest } from "../task-control.js";
import type { BackgroundTask, RegistryEntry } from "../types.js";
import type { DeliveryGuard } from "../panel/delivery.js";
import { reattachAndSteerLiveTask } from "./live-reattach.js";

export interface ConversationResumeResult {
  content: [{ type: "text"; text: string }];
  details: Record<string, unknown>;
  isError?: boolean;
}

export type ConversationResumeResolution =
  | {
      kind: "continue";
      intent: Extract<ResumeIntent, { kind: "reopen-terminal" }>;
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
    const reattached = reattachAndSteerLiveTask({
      subject: "conversation",
      reference: conversationId,
      id,
      sessionName,
      entry,
      registryEntry: entry,
      trackerConversationId: conversationId,
      resultAgentType: agentName,
      resultDescription: taskParams.description,
      resultConversationId: conversationId,
      successText: `Resumed conversation "${conversationId}" via ${sessionName} and delivered the follow-up prompt. The subagent is running in background and will notify on completion.`,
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
  };
}
