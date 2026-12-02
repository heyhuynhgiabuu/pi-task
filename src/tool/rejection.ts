import { assertNever, type TaskRejection } from "../domain/result.js";

export interface RejectionToolResult {
  content: [{ type: "text"; text: string }];
  details: Record<string, unknown>;
  isError: true;
}

export function taskRejectionToToolResult(
  rejection: TaskRejection,
): RejectionToolResult {
  switch (rejection.code) {
    case "invalid_task_request":
      return {
        content: [{ type: "text", text: `Invalid task request: ${rejection.reason}.` }],
        details: {
          phase: "failed",
          error: "invalid_task_request",
          reason: rejection.reason,
        },
        isError: true,
      };

    case "agent_preflight":
      return {
        content: [{ type: "text", text: rejection.text }],
        details: { phase: "failed", error: rejection.error },
        isError: true,
      };

    case "invalid_cwd":
      return {
        content: [{ type: "text", text: rejection.message }],
        details: { phase: "failed", error: "invalid cwd" },
        isError: true,
      };

    case "agent_skills_unavailable":
      return {
        content: [{ type: "text", text: rejection.message }],
        details: { phase: "failed", error: "agent skills unavailable" },
        isError: true,
      };

    case "compare_disallowed_for_agent":
      return {
        content: [{ type: "text", text: rejection.reason }],
        details: {
          phase: "failed",
          error: "compare_disallowed_for_agent",
          reason: rejection.reason,
        },
        isError: true,
      };

    case "insufficient_models_for_compare":
      return {
        content: [{ type: "text", text: rejection.reason }],
        details: {
          phase: "failed",
          error: "insufficient_models_for_compare",
          reason: rejection.reason,
        },
        isError: true,
      };

    case "resume_unsupported_for_compare":
      if (rejection.taskId !== undefined) {
        return {
          content: [
            { type: "text", text: "Comparison tasks cannot be resumed individually." },
          ],
          details: {
            phase: "failed",
            error: "resume_unsupported_for_compare",
            task_id: rejection.taskId,
          },
          isError: true,
        };
      }
      return {
        content: [
          {
            type: "text",
            text: "Comparison mode (compare: true) does not support task_id or conversation_id resume in V1.",
          },
        ],
        details: { phase: "failed", error: "resume_unsupported_for_compare" },
        isError: true,
      };

    case "resume_unsupported_for_claude_runtime":
      return {
        content: [
          {
            type: "text",
            text: `Agent "${rejection.agentName}" uses the Claude Code runtime, which does not support conversation_id or task_id resume. Omit both for a one-shot claude task.`,
          },
        ],
        details: { phase: "failed", error: "resume_unsupported_for_claude_runtime" },
        isError: true,
      };

    case "compare_unsupported_for_claude_runtime":
      return {
        content: [
          {
            type: "text",
            text: `Comparison mode is not supported for the Claude Code runtime (agent "${rejection.agentName}"). Pi-runtime agents are required for compare.`,
          },
        ],
        details: { phase: "failed", error: "compare_unsupported_for_claude_runtime" },
        isError: true,
      };

    case "sdk_unsupported_for_claude_runtime":
      return {
        content: [
          {
            type: "text",
            text: rejection.explicitSdkEnv
              ? `Agent "${rejection.agentName}" uses the Claude Code runtime, which requires the herdr or tmux backend. PI_TASK_BACKEND=sdk is not supported for claude tasks.`
              : `Agent "${rejection.agentName}" uses the Claude Code runtime, which requires an active HerdR or tmux terminal backend. Start Pi inside HerdR or tmux, or set PI_TASK_BACKEND=herdr|tmux.`,
          },
        ],
        details: { phase: "failed", error: "sdk_unsupported_for_claude_runtime" },
        isError: true,
      };

    case "claude_unsupported_on_durable":
      return {
        content: [
          {
            type: "text",
            text: `Agent "${rejection.agentName}" uses the Claude Code runtime, which the durable backend does not host. Use the herdr or tmux backend for claude tasks.`,
          },
        ],
        details: { phase: "failed", error: "claude unsupported on durable backend" },
        isError: true,
      };

    case "compare_unsupported_on_durable":
      return {
        content: [
          {
            type: "text",
            text: "The durable backend does not support comparison mode. Omit compare, or use a terminal backend.",
          },
        ],
        details: { phase: "failed", error: "unsupported on durable backend" },
        isError: true,
      };

    case "durable_conversation_unsupported":
      return {
        content: [
          {
            type: "text",
            text:
              "Named conversations (conversation_id) need the HerdR or tmux terminal backend to reopen the child session; the durable and SDK backends cannot. Run Pi inside HerdR or tmux with that backend selected, or omit conversation_id. On the durable backend, pass task_id to continue the same child.",
          },
        ],
        details: {
          phase: "failed",
          error: "tmux required for durable conversation",
          conversation_id: rejection.conversationId,
        },
        isError: true,
      };

    case "conversation_task_id_mismatch":
      return {
        content: [
          {
            type: "text",
            text: `conversation_id "${rejection.conversationId}" maps to ${rejection.registeredTaskId}, not ${rejection.requestedTaskId}. Omit task_id or use the mapped task id.`,
          },
        ],
        details: { phase: "failed", error: "conversation_id/task_id mismatch" },
        isError: true,
      };

    case "backend_invalid":
      return {
        content: [{ type: "text", text: rejection.message }],
        details: { phase: "failed", error: "invalid backend" },
        isError: true,
      };

    case "backend_unavailable":
      return {
        content: [{ type: "text", text: rejection.message }],
        details: { phase: "failed", error: rejection.message },
        isError: true,
      };

    case "durable_agent_mismatch":
      return {
        content: [
          {
            type: "text",
            text: `Task "${rejection.requestedTaskId}" was created by agent "${rejection.entryAgentType}" and cannot be resumed as "${rejection.requestedAgentType}". Resume it with agent_type "${rejection.entryAgentType}", or start a new task.`,
          },
        ],
        details: {
          phase: "failed",
          error: "durable_agent_mismatch",
          task_id: rejection.taskId,
          backend: "durable",
          agent_type: rejection.entryAgentType,
          requested_agent_type: rejection.requestedAgentType,
        },
        isError: true,
      };

    case "cleanup_pending":
      return {
        content: [
          {
            type: "text",
            text:
              rejection.subject === "durable_task"
                ? `Task "${rejection.target}" is cancelled but backend cleanup is still pending; retry after cleanup completes.`
                : rejection.subject === "terminal_task"
                  ? `Task "${rejection.target}" is cancelled but backend cleanup is still pending; retry after the resource is cleaned up.`
                  : `Conversation "${rejection.target}" is cancelled but backend cleanup is still pending; retry after the resource is cleaned up.`,
          },
        ],
        details: {
          phase: "failed",
          error: "cleanup_pending",
          task_id: rejection.taskId,
        },
        isError: true,
      };

    case "durable_task_still_running":
      return {
        content: [
          {
            type: "text",
            text: `Task "${rejection.requestedTaskId}" is already running on the durable backend; do not start an overlapping resume. Use /task status or /task cancel.`,
          },
        ],
        details: {
          phase: "failed",
          error: "durable_task_still_running",
          task_id: rejection.taskId,
          backend: "durable",
        },
        isError: true,
      };

    case "unknown_task_id":
      return {
        content: [
          {
            type: "text",
            text: `Unknown task_id "${rejection.requestedTaskId}": no task with that id or session name was found in this project. Omit task_id to start a new task, or use the id from an earlier "Task ID:" line.`,
          },
        ],
        details: {
          phase: "failed",
          error: "unknown_task_id",
          task_id: rejection.requestedTaskId,
        },
        isError: true,
      };

    case "task_artifact_dir_missing":
      return {
        content: [
          {
            type: "text",
            text: `Task "${rejection.requestedTaskId}" artifact directory no longer exists: ${rejection.dir}`,
          },
        ],
        details: { phase: "failed", error: "Task artifact dir missing" },
        isError: true,
      };

    case "herdr_temporarily_unavailable":
      return {
        content: [
          {
            type: "text",
            text:
              rejection.subject === "task"
                ? "The HerdR session for this task is temporarily unavailable. The durable task record was preserved; retry when HerdR reconnects."
                : "The HerdR session for this conversation is temporarily unavailable. The durable task record was preserved; retry when HerdR reconnects.",
          },
        ],
        details: { phase: "failed", error: "HerdR temporarily unavailable" },
        isError: true,
      };

    case "active_task_cannot_run_foreground":
      return {
        content: [
          {
            type: "text",
            text:
              rejection.subject === "task"
                ? `Task "${rejection.reference}" is already running in the background and cannot be relaunched as foreground.`
                : `Conversation "${rejection.reference}" is already running in the background and cannot be relaunched as foreground.`,
          },
        ],
        details: {
          phase: "failed",
          error: "active task cannot run foreground",
          task_id: rejection.taskId,
        },
        isError: true,
      };

    case "resume_steering_failed":
      return {
        content: [
          {
            type: "text",
            text:
              rejection.subject === "task"
                ? `Task "${rejection.reference}" was restored, but the follow-up prompt could not be delivered (${rejection.reason}).`
                : `Conversation "${rejection.reference}" was restored, but the follow-up prompt could not be delivered (${rejection.reason}).`,
          },
        ],
        details: {
          phase: "failed",
          error: `resume steering failed: ${rejection.reason}`,
        },
        isError: true,
      };

    case "task_session_file_missing":
      return {
        content: [
          {
            type: "text",
            text: `Task "${rejection.requestedTaskId}" was found, but its session JSONL file could not be resolved. Cannot resume without a --session file path.`,
          },
        ],
        details: { phase: "failed", error: "Task session file missing" },
        isError: true,
      };

    case "conversation_session_file_missing":
      return {
        content: [
          {
            type: "text",
            text: `Conversation "${rejection.conversationId}" was found, but its session JSONL file could not be resolved. Cannot resume without a --session file path.`,
          },
        ],
        details: {
          phase: "failed",
          error: "Conversation session file missing",
          conversation_id: rejection.conversationId,
        },
        isError: true,
      };

    case "conversation_agent_mismatch":
      return {
        content: [
          {
            type: "text",
            text: `conversation_id "${rejection.conversationId}" belongs to agent "${rejection.expectedAgentType}", not "${rejection.requestedAgentType}". Use the original agent_type or start a different conversation_id.`,
          },
        ],
        details: {
          phase: "failed",
          error: "conversation_id agent_type mismatch",
          conversation_id: rejection.conversationId,
        },
        isError: true,
      };

    case "durable_state_unreadable":
      return {
        content: [
          {
            type: "text",
            text: `${rejection.message} Repair the durable file before retrying the task operation.`,
          },
        ],
        details: {
          phase: "failed",
          error: "durable_state_unreadable",
          file: rejection.file,
          reason: rejection.reason,
        },
        isError: true,
      };

    default:
      return assertNever(rejection);
  }
}
