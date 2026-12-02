import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { updateTaskSessionsRegistry } from "../conversation.js";
import {
  TASK_BACKGROUND_DEFAULT,
  type AgentConfig,
} from "../helpers.js";
import { resolveAgentSkillPaths } from "../subagent/skills.js";
import { isValidBackendPreference, resolveRequestedBackendKind } from "../subagent/selectBackend.js";
import { hasTmux } from "../subagent/tmux.js";
import type { TaskStartRequest } from "../task-control.js";
import { resolveTaskCwd } from "../task-cwd.js";
import type { TaskHandoffOptions } from "../tool/prompt.js";
import { taskRejectionToToolResult } from "../tool/rejection.js";

export interface TaskPreparationResult {
  content: [{ type: "text"; text: string }];
  details: Record<string, unknown>;
  isError?: boolean;
}

export type TaskPreparationResolution =
  | {
      kind: "continue";
      taskCwd: string;
      skillPaths: string[];
      descText: string;
      isBackground: boolean;
      handoff: TaskHandoffOptions;
      sessionDir: string;
    }
  | { kind: "handled"; result: TaskPreparationResult };

export interface TaskPreparationOptions {
  taskParams: TaskStartRequest;
  agent: AgentConfig;
  ctx: ExtensionContext;
  artifactsDir: string;
  id: string;
  conversationId?: string;
  persistedTaskCwd?: string;
  /** `taskBackend` from pi settings, resolved by the caller before launch. */
  settingsBackend?: string;
  /**
   * Injected `results_from` section, already resolved by the caller. The
   * resolution runs at admission so a missing or foreign task id fails before
   * any backend resource exists; an empty string injects nothing.
   */
  resultInjection?: string;
}

export interface TaskMaterializationOptions {
  piDir: string;
  artifactsDir: string;
  id: string;
  sessionDir: string;
  conversationId?: string;
}

export async function prepareTaskExecution({
  taskParams,
  agent,
  ctx,
  artifactsDir,
  id,
  conversationId,
  persistedTaskCwd,
  settingsBackend,
  resultInjection,
}: TaskPreparationOptions): Promise<TaskPreparationResolution> {
  const taskCwdResolution = resolveTaskCwd(ctx.cwd, taskParams.cwd, persistedTaskCwd);
  if (taskCwdResolution.kind === "invalid") {
    return {
      kind: "handled",
      result: taskRejectionToToolResult({
        code: "invalid_cwd",
        message: taskCwdResolution.message,
      }),
    };
  }
  const taskCwd = taskCwdResolution.cwd;
  let skillPaths: string[];
  try {
    skillPaths = await resolveAgentSkillPaths(
      agent.skills,
      taskCwd,
      ctx.isProjectTrusted(),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      kind: "handled",
      result: taskRejectionToToolResult({
        code: "agent_skills_unavailable",
        message,
      }),
    };
  }

  // Keep the legacy durable-conversation error precedence while leaving the
  // actual backend capability check to the side-effect-free caller preflight.
  const gate = evaluateDurableConversationGate({
    conversationId,
    settingsBackend,
    tmuxAvailable: hasTmux(),
    herdrContextAvailable: process.env.HERDR_ENV === "1"
      && Boolean(process.env.HERDR_PANE_ID)
      && Boolean(process.env.HERDR_SOCKET_PATH),
  });
  if (gate.kind === "rejected") {
    return { kind: "handled", result: gate.result };
  }

  const descText = taskParams.description || "";
  const isBackground = taskParams.background ?? TASK_BACKGROUND_DEFAULT;
  const handoff: TaskHandoffOptions = {
    prompt: taskParams.prompt,
    parentContext: taskParams.parent_context,
    proposedChanges: taskParams.proposed_changes,
    ...(resultInjection ? { results: resultInjection } : {}),
  };

  const sessionDir = join(artifactsDir, "sessions", id);

  return {
    kind: "continue",
    taskCwd,
    skillPaths,
    descText,
    isBackground,
    handoff,
    sessionDir,
  };
}

export type DurableConversationGateResolution =
  | { kind: "allowed" }
  | { kind: "rejected"; result: TaskPreparationResult };

/**
 * Whether `conversation_id` can resume on the backend the launch would select.
 * Only terminal conversations can: they need an active HerdR context or tmux
 * server. SDK runs are one-shot, and the durable backend continues a child
 * through `task_id` instead. The preference resolution
 * mirrors `resolveTaskBackend` via `resolveRequestedBackendKind`, and an
 * invalid preference is allowed through so the resolver's precise error wins.
 */
export function evaluateDurableConversationGate(input: {
  conversationId?: string;
  settingsBackend?: string;
  tmuxAvailable: boolean;
  herdrContextAvailable: boolean;
}): DurableConversationGateResolution {
  if (!input.conversationId) return { kind: "allowed" };
  const preference = resolveRequestedBackendKind({ settingsBackend: input.settingsBackend });
  if (!isValidBackendPreference(preference)) return { kind: "allowed" };
  const terminalAvailable = input.tmuxAvailable || input.herdrContextAvailable;
  const conversationsSupported =
    preference !== "durable" && preference !== "sdk" && terminalAvailable;
  if (conversationsSupported) return { kind: "allowed" };
  return {
    kind: "rejected",
    result: taskRejectionToToolResult({
      code: "durable_conversation_unsupported",
      conversationId: input.conversationId,
    }),
  };
}

/** Materialize durable task artifacts only after side-effect-free preflight passes. */
export async function materializeTaskExecution({
  piDir,
  artifactsDir,
  id,
  sessionDir,
  conversationId,
}: TaskMaterializationOptions): Promise<void> {
  if (conversationId) {
    await mkdir(artifactsDir, { recursive: true });
    updateTaskSessionsRegistry(piDir, (registry) => ({
      ...registry,
      [conversationId]: {
        task_id: id,
        updated_at: new Date().toISOString(),
      },
    }));
  }
  await mkdir(sessionDir, { recursive: true });
}
