import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { upsertTaskSessionHistory } from "../src/conversation.js";
import {
  createTaskId,
  parseConversationSlug,
  parseDurableConversationId,
  parseSessionFilePath,
  parseTaskId,
} from "../src/domain/identity.js";
import {
  persistedCwdOfIntent,
  planTaskLaunch,
  selectLaunchBackend,
  type LaunchPlan,
  type ResumeIntent,
} from "../src/domain/launch-plan.js";
import type { TaskRejection } from "../src/domain/result.js";
import { resolveConversationResume } from "../src/lifecycle/conversation-resume.js";
import { resolveTaskResume } from "../src/lifecycle/task-resume.js";
import { DeliveryGuard } from "../src/panel/delivery.js";
import type {
  AgentRuntimeKind,
  ExecutionBackendKind,
} from "../src/subagent/terminalBackend.js";
import { taskRejectionToToolResult } from "../src/tool/rejection.js";

const FIRST_LAUNCH_PROMPT = "# Task: test\n## Handoff integrity\nDo the initial work.";
const FOLLOW_UP_PROMPT = "Continue from where you stopped.";

const TASK_ID = parseTaskId("t-matrix-1")!;
const SESSION_FILE = parseSessionFilePath("/tmp/pi-task-test/session.jsonl")!;
const DURABLE_CONV_ID = parseDurableConversationId("42")!;
const CONV_SLUG = parseConversationSlug("arch-review")!;

function makeIntent(
  kind: ResumeIntent["kind"],
  withConversation = false,
): ResumeIntent {
  const conv = withConversation ? { conversationId: CONV_SLUG } : {};
  switch (kind) {
    case "fresh":
      return { kind: "fresh", id: TASK_ID, sessionName: "task-t-matrix-1", ...conv };
    case "reopen-terminal":
      return {
        kind: "reopen-terminal",
        id: TASK_ID,
        sessionName: "task-t-matrix-1",
        sessionFile: SESSION_FILE,
        ...conv,
      };
    case "reopen-durable":
      return {
        kind: "reopen-durable",
        id: TASK_ID,
        sessionName: "task-t-matrix-1",
        durableConversationId: DURABLE_CONV_ID,
        ...conv,
      };
    case "retry-unsubmitted-durable":
      return {
        kind: "retry-unsubmitted-durable",
        id: TASK_ID,
        sessionName: "task-t-matrix-1",
        ...conv,
      };
  }
}

test("identity constructors validate and reject invalid inputs", () => {
  assert.equal(parseTaskId("  task-1  "), "task-1");
  assert.equal(parseTaskId(""), undefined);
  assert.equal(parseTaskId("   "), undefined);
  assert.equal(parseTaskId("bad/id"), undefined);
  assert.equal(parseTaskId("bad\\id"), undefined);
  assert.equal(parseTaskId("bad\0id"), undefined);
  assert.equal(parseTaskId(123), undefined);
  assert.ok(createTaskId("abcd").endsWith("-abcd"));

  assert.equal(parseConversationSlug(" my conv / 1 "), "my-conv-1");
  assert.equal(parseConversationSlug("   "), undefined);
  assert.equal(parseConversationSlug(null), undefined);

  assert.equal(parseDurableConversationId(" 7 "), "7");
  assert.equal(parseDurableConversationId(""), undefined);
  assert.equal(parseDurableConversationId("7\n"), "7");
  assert.equal(parseDurableConversationId("bad\x00id"), undefined);

  assert.equal(parseSessionFilePath("/tmp/a.jsonl"), "/tmp/a.jsonl");
  assert.equal(parseSessionFilePath("   "), undefined);
  assert.equal(parseSessionFilePath("bad\x00path"), undefined);
});

test("planTaskLaunch covers full matrix: intent x backend x runtime x compare", () => {
  const intents: ResumeIntent["kind"][] = [
    "fresh",
    "reopen-terminal",
    "reopen-durable",
    "retry-unsubmitted-durable",
  ];
  const backends: ExecutionBackendKind[] = ["sdk", "durable", "tmux", "herdr"];
  const runtimes: AgentRuntimeKind[] = ["pi", "claude"];
  const compares = [false, true] as const;

  let checked = 0;
  for (const intentKind of intents) {
    for (const backend of backends) {
      for (const runtime of runtimes) {
        for (const compare of compares) {
          checked++;
          const label = `${intentKind} x ${backend} x ${runtime} x compare=${compare}`;
          const intent = makeIntent(intentKind);
          const result = planTaskLaunch({
            intent,
            backend,
            runtime,
            compare,
            agentName: runtime === "claude" ? "claude-code" : "general",
            firstLaunchPrompt: FIRST_LAUNCH_PROMPT,
            followUpPrompt: FOLLOW_UP_PROMPT,
          });

          if (compare && intentKind !== "fresh") {
            assert.equal(result.ok, false, label);
            if (!result.ok) {
              assert.equal(result.error.code, "resume_unsupported_for_compare", label);
            }
            continue;
          }

          if (runtime === "claude") {
            assert.equal(result.ok, intentKind === "fresh" && !compare && (backend === "tmux" || backend === "herdr"), label);
            if (result.ok) {
              assert.equal(result.value.kind, "terminal", label);
              assert.equal(result.value.mode, "fresh", label);
              if (result.value.kind === "terminal" && result.value.mode === "fresh") {
                assert.equal(result.value.runtime, "claude", label);
                assert.equal(result.value.prompt, FIRST_LAUNCH_PROMPT, label);
                assert.equal("followUpPrompt" in result.value, false, label);
              }
            } else {
              const expectedCode =
                intentKind !== "fresh"
                  ? "resume_unsupported_for_claude_runtime"
                  : compare
                    ? "compare_unsupported_for_claude_runtime"
                    : backend === "sdk"
                      ? "sdk_unsupported_for_claude_runtime"
                      : "claude_unsupported_on_durable";
              assert.equal(result.error.code, expectedCode, label);
            }
            continue;
          }

          if (compare) {
            if (backend === "durable") {
              assert.equal(result.ok, false, label);
              if (!result.ok) {
                assert.equal(result.error.code, "compare_unsupported_on_durable", label);
              }
            } else {
              assert.equal(result.ok, true, label);
              if (result.ok) {
                assert.equal(result.value.kind, "compare", label);
                assert.equal(result.value.mode, "fresh", label);
                if (result.value.kind === "compare") {
                  assert.equal(result.value.backend, backend, label);
                  assert.equal(result.value.prompt, FIRST_LAUNCH_PROMPT, label);
                  assert.equal("followUpPrompt" in result.value, false, label);
                }
              }
            }
            continue;
          }

          // runtime === "pi", compare === false
          assert.equal(result.ok, true, label);
          if (!result.ok) continue;
          const plan = result.value;

          if (backend === "sdk") {
            assert.equal(plan.kind, "sdk", label);
            assert.equal(plan.mode, "fresh", label);
            if (plan.kind === "sdk") {
              assert.equal(plan.prompt, FIRST_LAUNCH_PROMPT, label);
              assert.notEqual(plan.prompt, FOLLOW_UP_PROMPT, label);
              assert.equal("followUpPrompt" in plan, false, label);
            }
          } else if (backend === "durable") {
            assert.equal(plan.kind, "durable", label);
            if (intentKind === "reopen-durable") {
              assert.equal(plan.mode, "reopen", label);
              if (plan.kind === "durable" && plan.mode === "reopen") {
                assert.equal(plan.durableConversationId, DURABLE_CONV_ID, label);
                assert.equal(plan.followUpPrompt, FOLLOW_UP_PROMPT, label);
              }
            } else {
              assert.equal(plan.mode, "fresh", label);
              if (plan.kind === "durable" && plan.mode === "fresh") {
                assert.equal(plan.prompt, FIRST_LAUNCH_PROMPT, label);
                assert.notEqual(plan.prompt, FOLLOW_UP_PROMPT, label);
                assert.equal("followUpPrompt" in plan, false, label);
              }
            }
          } else {
            assert.equal(plan.kind, "terminal", label);
            if (intentKind === "reopen-terminal") {
              assert.equal(plan.mode, "reopen", label);
              if (plan.kind === "terminal" && plan.mode === "reopen") {
                assert.equal(plan.backend, backend, label);
                assert.equal(plan.sessionFile, SESSION_FILE, label);
                assert.equal(plan.followUpPrompt, FOLLOW_UP_PROMPT, label);
              }
            } else {
              assert.equal(plan.mode, "fresh", label);
              if (plan.kind === "terminal" && plan.mode === "fresh") {
                assert.equal(plan.backend, backend, label);
                assert.equal(plan.prompt, FIRST_LAUNCH_PROMPT, label);
                assert.equal("followUpPrompt" in plan, false, label);
              }
            }
          }
        }
      }
    }
  }
  assert.equal(checked, 64);
});

test("planTaskLaunch rejects named conversations on sdk and durable and allows them on terminals", () => {
  for (const backend of ["sdk", "durable"] as const) {
    const res = planTaskLaunch({
      intent: makeIntent("fresh", true),
      backend,
      runtime: "pi",
      compare: false,
      agentName: "general",
      firstLaunchPrompt: FIRST_LAUNCH_PROMPT,
      followUpPrompt: FOLLOW_UP_PROMPT,
    });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.error.code, "durable_conversation_unsupported");
    }
  }

  for (const backend of ["tmux", "herdr"] as const) {
    const res = planTaskLaunch({
      intent: makeIntent("reopen-terminal", true),
      backend,
      runtime: "pi",
      compare: false,
      agentName: "general",
      firstLaunchPrompt: FIRST_LAUNCH_PROMPT,
      followUpPrompt: FOLLOW_UP_PROMPT,
    });
    assert.equal(res.ok, true);
    if (res.ok && res.value.kind === "terminal" && res.value.mode === "reopen") {
      assert.equal(res.value.conversationId, CONV_SLUG);
      assert.equal(res.value.followUpPrompt, FOLLOW_UP_PROMPT);
    }
  }
});

test("LaunchPlan type-level invariants prohibit sdk reopen and fresh followUpPrompt", () => {
  const validSdk: LaunchPlan = {
    kind: "sdk",
    mode: "fresh",
    id: TASK_ID,
    sessionName: "task-t-matrix-1",
    runtime: "pi",
    prompt: FIRST_LAUNCH_PROMPT,
  };
  assert.equal(validSdk.mode, "fresh");

  // @ts-expect-error sdk plan cannot hold a reopen mode
  const invalidSdkReopen: LaunchPlan = {
    kind: "sdk",
    mode: "reopen",
    id: TASK_ID,
    sessionName: "task-t-matrix-1",
    runtime: "pi",
    prompt: FIRST_LAUNCH_PROMPT,
  };
  assert.ok(invalidSdkReopen);

  const invalidSdkFollowUp: LaunchPlan = {
    kind: "sdk",
    mode: "fresh",
    id: TASK_ID,
    sessionName: "task-t-matrix-1",
    runtime: "pi",
    prompt: FIRST_LAUNCH_PROMPT,
    // @ts-expect-error sdk fresh plan cannot carry followUpPrompt
    followUpPrompt: FOLLOW_UP_PROMPT,
  };
  assert.ok(invalidSdkFollowUp);

  const invalidDurableFreshFollowUp: LaunchPlan = {
    kind: "durable",
    mode: "fresh",
    id: TASK_ID,
    sessionName: "task-t-matrix-1",
    runtime: "pi",
    prompt: FIRST_LAUNCH_PROMPT,
    // @ts-expect-error durable fresh plan cannot carry followUpPrompt
    followUpPrompt: FOLLOW_UP_PROMPT,
  };
  assert.ok(invalidDurableFreshFollowUp);

  // @ts-expect-error claude terminal plan cannot hold a reopen mode
  const invalidClaudeReopen: LaunchPlan = {
    kind: "terminal",
    backend: "tmux",
    mode: "reopen",
    id: TASK_ID,
    sessionName: "task-t-matrix-1",
    runtime: "claude",
    sessionFile: SESSION_FILE,
    followUpPrompt: FOLLOW_UP_PROMPT,
  };
  assert.ok(invalidClaudeReopen);
});

test("taskRejectionToToolResult preserves exact tool error payloads", () => {
  const cases: Array<{
    rejection: TaskRejection;
    error: string;
    textMatch: RegExp;
    extraDetails?: Record<string, unknown>;
  }> = [
    {
      rejection: { code: "invalid_task_request", reason: "prompt missing" },
      error: "invalid_task_request",
      textMatch: /^Invalid task request: prompt missing\.$/,
      extraDetails: { reason: "prompt missing" },
    },
    {
      rejection: { code: "agent_preflight", error: "Unknown agent: x", text: "Unknown agent" },
      error: "Unknown agent: x",
      textMatch: /^Unknown agent$/,
    },
    {
      rejection: { code: "invalid_cwd", message: "bad cwd" },
      error: "invalid cwd",
      textMatch: /^bad cwd$/,
    },
    {
      rejection: { code: "agent_skills_unavailable", message: "no skill" },
      error: "agent skills unavailable",
      textMatch: /^no skill$/,
    },
    {
      rejection: { code: "compare_disallowed_for_agent", reason: "no compare" },
      error: "compare_disallowed_for_agent",
      textMatch: /^no compare$/,
      extraDetails: { reason: "no compare" },
    },
    {
      rejection: { code: "insufficient_models_for_compare", reason: "need 2" },
      error: "insufficient_models_for_compare",
      textMatch: /^need 2$/,
      extraDetails: { reason: "need 2" },
    },
    {
      rejection: { code: "resume_unsupported_for_compare" },
      error: "resume_unsupported_for_compare",
      textMatch: /Comparison mode \(compare: true\) does not support/,
    },
    {
      rejection: { code: "resume_unsupported_for_compare", taskId: "t-1" },
      error: "resume_unsupported_for_compare",
      textMatch: /^Comparison tasks cannot be resumed individually\.$/,
      extraDetails: { task_id: "t-1" },
    },
    {
      rejection: { code: "resume_unsupported_for_claude_runtime", agentName: "claude-code" },
      error: "resume_unsupported_for_claude_runtime",
      textMatch: /Claude Code runtime, which does not support conversation_id/,
    },
    {
      rejection: { code: "compare_unsupported_for_claude_runtime", agentName: "claude-code" },
      error: "compare_unsupported_for_claude_runtime",
      textMatch: /Comparison mode is not supported for the Claude Code runtime/,
    },
    {
      rejection: { code: "sdk_unsupported_for_claude_runtime", agentName: "claude-code" },
      error: "sdk_unsupported_for_claude_runtime",
      textMatch: /Start Pi inside HerdR or tmux/,
    },
    {
      rejection: {
        code: "sdk_unsupported_for_claude_runtime",
        agentName: "claude-code",
        explicitSdkEnv: true,
      },
      error: "sdk_unsupported_for_claude_runtime",
      textMatch: /PI_TASK_BACKEND=sdk is not supported/,
    },
    {
      rejection: { code: "claude_unsupported_on_durable", agentName: "claude-code" },
      error: "claude unsupported on durable backend",
      textMatch: /the durable backend does not host/,
    },
    {
      rejection: { code: "compare_unsupported_on_durable" },
      error: "unsupported on durable backend",
      textMatch: /durable backend does not support comparison mode/,
    },
    {
      rejection: { code: "durable_conversation_unsupported", conversationId: "c-1" },
      error: "tmux required for durable conversation",
      textMatch: /Named conversations \(conversation_id\)/,
      extraDetails: { conversation_id: "c-1" },
    },
    {
      rejection: {
        code: "conversation_task_id_mismatch",
        conversationId: "c-1",
        registeredTaskId: "t-1",
        requestedTaskId: "t-2",
      },
      error: "conversation_id/task_id mismatch",
      textMatch: /maps to t-1, not t-2/,
    },
    {
      rejection: { code: "backend_invalid", message: "Invalid PI_TASK_BACKEND=wat" },
      error: "invalid backend",
      textMatch: /^Invalid PI_TASK_BACKEND=wat$/,
    },
    {
      rejection: { code: "backend_unavailable", message: "HerdR backend requires..." },
      error: "HerdR backend requires...",
      textMatch: /^HerdR backend requires\.\.\.$/,
    },
    {
      rejection: {
        code: "durable_agent_mismatch",
        requestedTaskId: "t-1",
        taskId: "t-1",
        entryAgentType: "reviewer",
        requestedAgentType: "general",
      },
      error: "durable_agent_mismatch",
      textMatch: /created by agent "reviewer" and cannot be resumed as "general"/,
      extraDetails: {
        task_id: "t-1",
        backend: "durable",
        agent_type: "reviewer",
        requested_agent_type: "general",
      },
    },
    {
      rejection: {
        code: "cleanup_pending",
        subject: "durable_task",
        target: "t-1",
        taskId: "t-1",
      },
      error: "cleanup_pending",
      textMatch: /retry after cleanup completes\.$/,
      extraDetails: { task_id: "t-1" },
    },
    {
      rejection: {
        code: "durable_task_still_running",
        requestedTaskId: "t-1",
        taskId: "t-1",
      },
      error: "durable_task_still_running",
      textMatch: /already running on the durable backend/,
      extraDetails: { task_id: "t-1", backend: "durable" },
    },
    {
      rejection: { code: "unknown_task_id", requestedTaskId: "t-missing" },
      error: "unknown_task_id",
      textMatch: /Unknown task_id "t-missing"/,
      extraDetails: { task_id: "t-missing" },
    },
    {
      rejection: { code: "task_artifact_dir_missing", requestedTaskId: "t-1", dir: "/gone" },
      error: "Task artifact dir missing",
      textMatch: /artifact directory no longer exists: \/gone$/,
    },
    {
      rejection: { code: "herdr_temporarily_unavailable", subject: "task" },
      error: "HerdR temporarily unavailable",
      textMatch: /HerdR session for this task is temporarily unavailable/,
    },
    {
      rejection: {
        code: "active_task_cannot_run_foreground",
        subject: "conversation",
        reference: "c-1",
        taskId: "t-1",
      },
      error: "active task cannot run foreground",
      textMatch: /Conversation "c-1" is already running in the background/,
      extraDetails: { task_id: "t-1" },
    },
    {
      rejection: {
        code: "resume_steering_failed",
        subject: "task",
        reference: "t-1",
        reason: "pane closed",
      },
      error: "resume steering failed: pane closed",
      textMatch: /could not be delivered \(pane closed\)/,
    },
    {
      rejection: { code: "task_session_file_missing", requestedTaskId: "t-1" },
      error: "Task session file missing",
      textMatch: /Task "t-1" was found, but its session JSONL file/,
    },
    {
      rejection: { code: "conversation_session_file_missing", conversationId: "c-1" },
      error: "Conversation session file missing",
      textMatch: /Conversation "c-1" was found, but its session JSONL file/,
      extraDetails: { conversation_id: "c-1" },
    },
    {
      rejection: {
        code: "conversation_agent_mismatch",
        conversationId: "c-1",
        expectedAgentType: "scout",
        requestedAgentType: "general",
      },
      error: "conversation_id agent_type mismatch",
      textMatch: /belongs to agent "scout", not "general"/,
      extraDetails: { conversation_id: "c-1" },
    },
    {
      rejection: {
        code: "durable_state_unreadable",
        message: "Unreadable durable state: task-registry.json (parse).",
        file: "task-registry.json",
        reason: "parse",
      },
      error: "durable_state_unreadable",
      textMatch: /Repair the durable file before retrying/,
      extraDetails: { file: "task-registry.json", reason: "parse" },
    },
  ];

  for (const item of cases) {
    const result = taskRejectionToToolResult(item.rejection);
    assert.equal(result.isError, true, item.rejection.code);
    assert.equal(result.details.phase, "failed", item.rejection.code);
    assert.equal(result.details.error, item.error, item.rejection.code);
    assert.match(result.content[0].text, item.textMatch, item.rejection.code);
    for (const [k, v] of Object.entries(item.extraDetails ?? {})) {
      assert.equal(result.details[k], v, `${item.rejection.code}.${k}`);
    }
  }
});

test("selectLaunchBackend and persistedCwdOfIntent handle every ResumeIntent variant", () => {
  assert.equal(selectLaunchBackend(makeIntent("fresh"), "tmux"), "tmux");
  assert.equal(selectLaunchBackend(makeIntent("reopen-terminal"), "herdr"), "herdr");
  assert.equal(selectLaunchBackend(makeIntent("reopen-durable"), "sdk"), "durable");
  assert.equal(selectLaunchBackend(makeIntent("retry-unsubmitted-durable"), "tmux"), "durable");

  assert.equal(persistedCwdOfIntent(makeIntent("fresh")), undefined);
  assert.equal(
    persistedCwdOfIntent({ ...makeIntent("reopen-terminal"), persistedCwd: "/work/a" } as ResumeIntent),
    "/work/a",
  );
  assert.equal(
    persistedCwdOfIntent({ ...makeIntent("reopen-durable"), persistedCwd: "/work/b" } as ResumeIntent),
    "/work/b",
  );
  assert.equal(
    persistedCwdOfIntent({ ...makeIntent("retry-unsubmitted-durable"), persistedCwd: "/work/c" } as ResumeIntent),
    "/work/c",
  );
});

test("resolveTaskResume and resolveConversationResume produce typed ResumeIntent variants", () => {
  const piDir = mkdtempSync(join(tmpdir(), "pi-task-resume-intent-"));
  try {
    upsertTaskSessionHistory(piDir, {
      id: "t-dur-ok",
      agentType: "general",
      description: "durable ok",
      sessionName: "task-t-dur-ok",
      piDir,
      dir: join(piDir, "artifacts"),
      backend: "durable",
      conversationId: "11",
      startedAt: 100,
      completedAt: 200,
      status: "done",
      background: false,
    });
    const durableReopen = resolveTaskResume({
      requestedTaskId: "t-dur-ok",
      taskParams: { agent_type: "general", description: "d", prompt: "p", task_id: "t-dur-ok" },
      agentName: "general",
      piDir,
      artifactsDir: join(piDir, "artifacts"),
      extensionPiDir: piDir,
      ctx: {} as never,
      backgroundTasks: new Map(),
      deliveryGuard: new DeliveryGuard(),
      registryEntryStatus: () => "missing",
    });
    assert.equal(durableReopen.kind, "continue");
    if (durableReopen.kind === "continue") {
      assert.equal(durableReopen.intent.kind, "reopen-durable");
      if (durableReopen.intent.kind === "reopen-durable") {
        assert.equal(durableReopen.intent.durableConversationId, "11");
      }
    }

    upsertTaskSessionHistory(piDir, {
      id: "t-dur-unsub",
      agentType: "general",
      description: "durable unsubmitted",
      sessionName: "task-t-dur-unsub",
      piDir,
      dir: join(piDir, "artifacts"),
      backend: "durable",
      startedAt: 100,
      completedAt: 200,
      status: "failed",
      background: false,
    });
    const durableRetry = resolveTaskResume({
      requestedTaskId: "t-dur-unsub",
      taskParams: { agent_type: "general", description: "d", prompt: "p", task_id: "t-dur-unsub" },
      agentName: "general",
      piDir,
      artifactsDir: join(piDir, "artifacts"),
      extensionPiDir: piDir,
      ctx: {} as never,
      backgroundTasks: new Map(),
      deliveryGuard: new DeliveryGuard(),
      registryEntryStatus: () => "missing",
    });
    assert.equal(durableRetry.kind, "continue");
    if (durableRetry.kind === "continue") {
      assert.equal(durableRetry.intent.kind, "retry-unsubmitted-durable");
    }

    const sessionDir = join(piDir, "artifacts", "sessions", "t-term");
    mkdirSync(sessionDir, { recursive: true });
    const sessionRef = join(sessionDir, "conv-term.jsonl");
    writeFileSync(sessionRef, JSON.stringify({ type: "session_info", name: "conv-term" }) + "\n");
    upsertTaskSessionHistory(piDir, {
      id: "t-term",
      agentType: "general",
      description: "terminal task",
      sessionName: "conv-term",
      conversationId: "conv-term",
      sessionRef,
      piDir,
      dir: join(piDir, "artifacts"),
      backend: "tmux",
      startedAt: 100,
      completedAt: 200,
      status: "done",
      background: false,
    });
    const convReopen = resolveConversationResume({
      conversationId: "conv-term",
      registeredTaskId: "t-term",
      taskParams: { agent_type: "general", description: "d", prompt: "p" },
      agentName: "general",
      piDir,
      artifactsDir: join(piDir, "artifacts"),
      extensionPiDir: piDir,
      ctx: {} as never,
      backgroundTasks: new Map(),
      deliveryGuard: new DeliveryGuard(),
      registryEntryStatus: () => "missing",
    });
    assert.equal(convReopen.kind, "continue");
    if (convReopen.kind === "continue") {
      assert.equal(convReopen.intent.kind, "reopen-terminal");
      assert.equal(convReopen.intent.sessionFile, sessionRef);
      assert.equal(convReopen.intent.conversationId, "conv-term");
    }
  } finally {
    rmSync(piDir, { recursive: true, force: true });
  }
});
