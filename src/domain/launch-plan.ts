import type {
  AgentRuntimeKind,
  ExecutionBackendKind,
  TerminalBackendKind,
} from "../subagent/terminalBackend.js";
import type {
  ConversationSlug,
  DurableConversationId,
  SessionFilePath,
  TaskId,
} from "./identity.js";
import { assertNever, err, ok, type Result, type TaskRejection } from "./result.js";

export type ResumeIntent =
  | {
      kind: "fresh";
      id: TaskId;
      sessionName: string;
      conversationId?: ConversationSlug;
    }
  | {
      kind: "reopen-terminal";
      id: TaskId;
      sessionName: string;
      sessionFile: SessionFilePath;
      conversationId?: ConversationSlug;
      persistedCwd?: string;
    }
  | {
      kind: "reopen-durable";
      id: TaskId;
      sessionName: string;
      durableConversationId: DurableConversationId;
      conversationId?: ConversationSlug;
      persistedCwd?: string;
    }
  | {
      kind: "retry-unsubmitted-durable";
      id: TaskId;
      sessionName: string;
      conversationId?: ConversationSlug;
      persistedCwd?: string;
    };

export type LaunchPlan =
  | {
      kind: "sdk";
      mode: "fresh";
      id: TaskId;
      sessionName: string;
      runtime: "pi";
      prompt: string;
    }
  | {
      kind: "durable";
      mode: "fresh";
      id: TaskId;
      sessionName: string;
      runtime: "pi";
      prompt: string;
    }
  | {
      kind: "durable";
      mode: "reopen";
      id: TaskId;
      sessionName: string;
      runtime: "pi";
      durableConversationId: DurableConversationId;
      followUpPrompt: string;
    }
  | {
      kind: "terminal";
      backend: TerminalBackendKind;
      mode: "fresh";
      id: TaskId;
      sessionName: string;
      runtime: AgentRuntimeKind;
      conversationId?: ConversationSlug;
      prompt: string;
    }
  | {
      kind: "terminal";
      backend: TerminalBackendKind;
      mode: "reopen";
      id: TaskId;
      sessionName: string;
      runtime: "pi";
      sessionFile: SessionFilePath;
      conversationId?: ConversationSlug;
      followUpPrompt: string;
    }
  | {
      kind: "compare";
      backend: "sdk" | TerminalBackendKind;
      mode: "fresh";
      id: TaskId;
      sessionName: string;
      runtime: "pi";
      prompt: string;
    };

export interface PlanTaskLaunchInput {
  intent: ResumeIntent;
  backend: ExecutionBackendKind;
  runtime: AgentRuntimeKind;
  compare: boolean;
  agentName: string;
  firstLaunchPrompt: string;
  followUpPrompt: string;
}

export function selectLaunchBackend(
  intent: ResumeIntent,
  resolvedBackend: ExecutionBackendKind,
): ExecutionBackendKind {
  switch (intent.kind) {
    case "reopen-durable":
    case "retry-unsubmitted-durable":
      return "durable";
    case "fresh":
    case "reopen-terminal":
      return resolvedBackend;
    default:
      return assertNever(intent);
  }
}

export function persistedCwdOfIntent(intent: ResumeIntent): string | undefined {
  switch (intent.kind) {
    case "fresh":
      return undefined;
    case "reopen-terminal":
    case "reopen-durable":
    case "retry-unsubmitted-durable":
      return intent.persistedCwd;
    default:
      return assertNever(intent);
  }
}

function isFreshIntent(intent: ResumeIntent): boolean {
  switch (intent.kind) {
    case "fresh":
      return true;
    case "reopen-terminal":
    case "reopen-durable":
    case "retry-unsubmitted-durable":
      return false;
    default:
      return assertNever(intent);
  }
}

export function planTaskLaunch(
  input: PlanTaskLaunchInput,
): Result<LaunchPlan, TaskRejection> {
  const { intent, backend, runtime, compare, agentName } = input;
  const freshIntent = isFreshIntent(intent);

  if (compare && (!freshIntent || intent.conversationId !== undefined)) {
    return err({ code: "resume_unsupported_for_compare" });
  }

  if (runtime === "claude") {
    if (!freshIntent || intent.conversationId !== undefined) {
      return err({ code: "resume_unsupported_for_claude_runtime", agentName });
    }
    if (compare) {
      return err({ code: "compare_unsupported_for_claude_runtime", agentName });
    }
    if (backend === "sdk") {
      return err({ code: "sdk_unsupported_for_claude_runtime", agentName });
    }
    if (backend === "durable") {
      return err({ code: "claude_unsupported_on_durable", agentName });
    }
    return ok({
      kind: "terminal",
      backend,
      mode: "fresh",
      id: intent.id,
      sessionName: intent.sessionName,
      runtime: "claude",
      prompt: input.firstLaunchPrompt,
    });
  }

  if (
    intent.conversationId !== undefined &&
    (backend === "sdk" || backend === "durable")
  ) {
    return err({
      code: "durable_conversation_unsupported",
      conversationId: intent.conversationId,
    });
  }

  if (compare) {
    if (backend === "durable") {
      return err({ code: "compare_unsupported_on_durable" });
    }
    return ok({
      kind: "compare",
      backend,
      mode: "fresh",
      id: intent.id,
      sessionName: intent.sessionName,
      runtime: "pi",
      prompt: input.firstLaunchPrompt,
    });
  }

  switch (backend) {
    case "sdk":
      switch (intent.kind) {
        case "fresh":
        case "reopen-terminal":
        case "reopen-durable":
        case "retry-unsubmitted-durable":
          return ok({
            kind: "sdk",
            mode: "fresh",
            id: intent.id,
            sessionName: intent.sessionName,
            runtime: "pi",
            prompt: input.firstLaunchPrompt,
          });
        default:
          return assertNever(intent);
      }

    case "durable":
      switch (intent.kind) {
        case "reopen-durable":
          return ok({
            kind: "durable",
            mode: "reopen",
            id: intent.id,
            sessionName: intent.sessionName,
            runtime: "pi",
            durableConversationId: intent.durableConversationId,
            followUpPrompt: input.followUpPrompt,
          });
        case "fresh":
        case "reopen-terminal":
        case "retry-unsubmitted-durable":
          return ok({
            kind: "durable",
            mode: "fresh",
            id: intent.id,
            sessionName: intent.sessionName,
            runtime: "pi",
            prompt: input.firstLaunchPrompt,
          });
        default:
          return assertNever(intent);
      }

    case "tmux":
    case "herdr":
      switch (intent.kind) {
        case "reopen-terminal":
          return ok({
            kind: "terminal",
            backend,
            mode: "reopen",
            id: intent.id,
            sessionName: intent.sessionName,
            runtime: "pi",
            sessionFile: intent.sessionFile,
            ...(intent.conversationId !== undefined
              ? { conversationId: intent.conversationId }
              : {}),
            followUpPrompt: input.followUpPrompt,
          });
        case "fresh":
        case "reopen-durable":
        case "retry-unsubmitted-durable":
          return ok({
            kind: "terminal",
            backend,
            mode: "fresh",
            id: intent.id,
            sessionName: intent.sessionName,
            runtime: "pi",
            ...(intent.conversationId !== undefined
              ? { conversationId: intent.conversationId }
              : {}),
            prompt: input.firstLaunchPrompt,
          });
        default:
          return assertNever(intent);
      }

    default:
      return assertNever(backend);
  }
}
