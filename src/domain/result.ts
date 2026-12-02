export type Result<T, E> =
  | { ok: true; value: T }
  | { ok: false; error: E };

export function ok<T>(value: T): Result<T, never> {
  return { ok: true, value };
}

export function err<E>(error: E): Result<never, E> {
  return { ok: false, error };
}

export function assertNever(value: never, message?: string): never {
  throw new Error(message ?? `Unexpected value: ${JSON.stringify(value)}`);
}

export type TaskRejection =
  | { code: "invalid_task_request"; reason: string }
  | { code: "agent_preflight"; error: string; text: string }
  | { code: "invalid_cwd"; message: string }
  | { code: "agent_skills_unavailable"; message: string }
  | { code: "compare_disallowed_for_agent"; reason: string }
  | { code: "insufficient_models_for_compare"; reason: string }
  | { code: "resume_unsupported_for_compare"; taskId?: string }
  | { code: "resume_unsupported_for_claude_runtime"; agentName: string }
  | { code: "compare_unsupported_for_claude_runtime"; agentName: string }
  | {
      code: "sdk_unsupported_for_claude_runtime";
      agentName: string;
      explicitSdkEnv?: boolean;
    }
  | { code: "claude_unsupported_on_durable"; agentName: string }
  | { code: "compare_unsupported_on_durable" }
  | { code: "durable_conversation_unsupported"; conversationId: string }
  | {
      code: "conversation_task_id_mismatch";
      conversationId: string;
      registeredTaskId: string;
      requestedTaskId: string;
    }
  | { code: "backend_invalid"; message: string }
  | { code: "backend_unavailable"; message: string }
  | {
      code: "durable_agent_mismatch";
      requestedTaskId: string;
      taskId: string;
      entryAgentType: string;
      requestedAgentType: string;
    }
  | {
      code: "cleanup_pending";
      subject: "durable_task" | "terminal_task" | "conversation";
      target: string;
      taskId: string;
    }
  | {
      code: "durable_task_still_running";
      requestedTaskId: string;
      taskId: string;
    }
  | { code: "unknown_task_id"; requestedTaskId: string }
  | {
      code: "task_artifact_dir_missing";
      requestedTaskId: string;
      dir: string;
    }
  | {
      code: "herdr_temporarily_unavailable";
      subject: "task" | "conversation";
    }
  | {
      code: "active_task_cannot_run_foreground";
      subject: "task" | "conversation";
      reference: string;
      taskId: string;
    }
  | {
      code: "resume_steering_failed";
      subject: "task" | "conversation";
      reference: string;
      reason: string;
    }
  | { code: "task_session_file_missing"; requestedTaskId: string }
  | { code: "conversation_session_file_missing"; conversationId: string }
  | {
      code: "conversation_agent_mismatch";
      conversationId: string;
      expectedAgentType: string;
      requestedAgentType: string;
    }
  | {
      code: "durable_state_unreadable";
      message: string;
      file: string;
      reason: string;
    };
