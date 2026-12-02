import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { upsertTaskSessionHistory, writeRegistry } from "../src/conversation.js";
import { reattachAndSteerLiveTask } from "../src/lifecycle/live-reattach.js";
import { resolveConversationResume } from "../src/lifecycle/conversation-resume.js";
import { resolveTaskResume } from "../src/lifecycle/task-resume.js";
import { DeliveryGuard } from "../src/panel/delivery.js";
import type { BackgroundTask, RegistryEntry } from "../src/types.js";

interface Harness {
  piDir: string;
  artifactsDir: string;
  sessionDir: string;
  modeFile: string;
  backgroundTasks: Map<string, BackgroundTask>;
  deliveryGuard: DeliveryGuard;
  ctx: {
    sessionManager: {
      getSessionId: () => string;
      getLeafId: () => string;
      getBranch: () => Array<{ id: string }>;
    };
  };
}

let harness: Harness;
let originalPath: string | undefined;
const originalModeEnv = process.env.PI_TASK_TEST_TMUX_MODE;

const TASK_ID = "task-live-1";
const SESSION_NAME = "conv-live-1";

function writeSessionJsonl(sessionDir: string, sessionName: string, turns: number): void {
  mkdirSync(sessionDir, { recursive: true });
  const lines = [JSON.stringify({ type: "session_info", name: sessionName })];
  for (let i = 0; i < turns; i++) {
    lines.push(
      JSON.stringify({
        type: "message",
        timestamp: new Date().toISOString(),
        message: { role: "assistant", content: [{ type: "text", text: `turn ${i}` }] },
      }),
    );
  }
  writeFileSync(join(sessionDir, `${sessionName}.jsonl`), lines.join("\n") + "\n");
}

function makeRegistryEntry(overrides: Partial<RegistryEntry> = {}): RegistryEntry {
  return {
    id: TASK_ID,
    agentType: "reviewer",
    description: "stored description",
    sessionName: SESSION_NAME,
    startedAt: 1_700_000_000_000,
    handle: { backend: "tmux", resourceId: "%pane-1" },
    piDir: harness.piDir,
    dir: harness.artifactsDir,
    maxTurns: 5,
    maxRetries: 2,
    retryCount: 1,
    turnBaseline: 1,
    ownerSessionId: "old-owner",
    ownerLeafId: null,
    ...overrides,
  };
}

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "pi-task-live-reattach-"));
  const artifactsDir = join(root, "artifacts");
  const binDir = join(root, "bin");
  mkdirSync(binDir, { recursive: true });
  const modeFile = join(root, "tmux-mode");
  writeFileSync(modeFile, "ok");
  writeFileSync(
    join(binDir, "tmux"),
    [
      "#!/bin/sh",
      'MODE=$(cat "$PI_TASK_TEST_TMUX_MODE" 2>/dev/null)',
      'case "$1" in',
      "  display-message)",
      '    if [ "$MODE" = dead ]; then printf \'%s\\n\' \'%gone\'; else printf \'%s\\n\' \'%pane-1\'; fi ;;',
      "  *) exit 0 ;;",
      "esac",
      "",
    ].join("\n"),
  );
  chmodSync(join(binDir, "tmux"), 0o755);
  originalPath = process.env.PATH;
  process.env.PATH = `${binDir}:${originalPath ?? ""}`;
  process.env.PI_TASK_TEST_TMUX_MODE = modeFile;
  mkdirSync(artifactsDir, { recursive: true });
  harness = {
    piDir: root,
    artifactsDir,
    sessionDir: join(artifactsDir, "sessions", TASK_ID),
    modeFile,
    backgroundTasks: new Map(),
    deliveryGuard: new DeliveryGuard(),
    ctx: {
      sessionManager: {
        getSessionId: () => "new-owner",
        getLeafId: () => "leaf-1",
        getBranch: () => [{ id: "leaf-1" }],
      },
    },
  };
});

afterEach(() => {
  if (originalPath === undefined) delete process.env.PATH;
  else process.env.PATH = originalPath;
  if (originalModeEnv === undefined) delete process.env.PI_TASK_TEST_TMUX_MODE;
  else process.env.PI_TASK_TEST_TMUX_MODE = originalModeEnv;
  rmSync(harness.piDir, { recursive: true, force: true });
});

describe("reattachAndSteerLiveTask", () => {
  it("pins parameterized details, tracker fields, and rejection paths", () => {
    writeSessionJsonl(harness.sessionDir, SESSION_NAME, 2);
    const entry = makeRegistryEntry({ conversationId: "entry-conv" });
    writeRegistry(harness.piDir, [entry]);

    const fgRejected = reattachAndSteerLiveTask({
      subject: "task",
      reference: TASK_ID,
      id: TASK_ID,
      sessionName: SESSION_NAME,
      entry,
      registryEntry: entry,
      trackerConversationId: entry.conversationId,
      resultAgentType: entry.agentType,
      resultDescription: entry.description,
      resultConversationId: entry.conversationId,
      successText: "ok",
      taskParams: {
        agent_type: "general",
        prompt: "follow up",
        description: "",
        background: false,
      },
      artifactsDir: harness.artifactsDir,
      extensionPiDir: harness.piDir,
      ctx: harness.ctx as never,
      backgroundTasks: harness.backgroundTasks,
      deliveryGuard: harness.deliveryGuard,
    });
    assert.equal(fgRejected.ok, false);
    if (!fgRejected.ok) {
      assert.equal(fgRejected.error.code, "active_task_cannot_run_foreground");
      assert.equal(fgRejected.error.subject, "task");
    }
    assert.equal(harness.backgroundTasks.size, 0);

    const okResult = reattachAndSteerLiveTask({
      subject: "conversation",
      reference: "caller-conv",
      id: TASK_ID,
      sessionName: SESSION_NAME,
      entry,
      registryEntry: entry,
      trackerConversationId: "tracker-conv",
      resultAgentType: "caller-agent",
      resultDescription: "caller-desc",
      resultConversationId: "result-conv",
      successText: "custom success text",
      taskParams: {
        agent_type: "caller-agent",
        prompt: "follow up",
        description: "caller-desc",
      },
      artifactsDir: harness.artifactsDir,
      extensionPiDir: harness.piDir,
      ctx: harness.ctx as never,
      backgroundTasks: harness.backgroundTasks,
      deliveryGuard: harness.deliveryGuard,
    });
    assert.equal(okResult.ok, true);
    if (okResult.ok) {
      assert.equal(okResult.value.content[0].text, "custom success text");
      assert.deepEqual(okResult.value.details, {
        task_id: TASK_ID,
        agent_type: "caller-agent",
        description: "caller-desc",
        conversation_id: "result-conv",
        tmux_session: SESSION_NAME,
        background: true,
      });
    }
    const tracked = harness.backgroundTasks.get(TASK_ID);
    assert.ok(tracked);
    assert.equal(tracked.conversationId, "tracker-conv");
    assert.equal(tracked.turnBaseline, 2);
    assert.equal(tracked.maxRetries, 2);
    assert.equal(tracked.retryCount, 1);

    writeFileSync(harness.modeFile, "dead");
    const steerFailed = reattachAndSteerLiveTask({
      subject: "conversation",
      reference: "caller-conv",
      id: TASK_ID,
      sessionName: SESSION_NAME,
      entry,
      registryEntry: entry,
      trackerConversationId: "tracker-conv",
      resultAgentType: "caller-agent",
      resultDescription: "caller-desc",
      resultConversationId: "result-conv",
      successText: "custom success text",
      taskParams: {
        agent_type: "caller-agent",
        prompt: "follow up",
        description: "caller-desc",
      },
      artifactsDir: harness.artifactsDir,
      extensionPiDir: harness.piDir,
      ctx: harness.ctx as never,
      backgroundTasks: harness.backgroundTasks,
      deliveryGuard: harness.deliveryGuard,
    });
    assert.equal(steerFailed.ok, false);
    if (!steerFailed.ok) {
      assert.equal(steerFailed.error.code, "resume_steering_failed");
      assert.equal(steerFailed.error.subject, "conversation");
      assert.equal(steerFailed.error.reference, "caller-conv");
    }
  });

  it("preserves exact caller differences between resolveTaskResume and resolveConversationResume", () => {
    writeSessionJsonl(harness.sessionDir, SESSION_NAME, 1);
    const entry = makeRegistryEntry({
      agentType: "reviewer",
      description: "stored description",
      conversationId: "stored-conv",
    });
    writeRegistry(harness.piDir, [entry]);

    const taskRes = resolveTaskResume({
      requestedTaskId: TASK_ID,
      taskParams: {
        agent_type: "general",
        prompt: "next",
        description: "",
      },
      agentName: "general",
      piDir: harness.piDir,
      artifactsDir: harness.artifactsDir,
      conversationId: "caller-conv",
      extensionPiDir: harness.piDir,
      ctx: harness.ctx as never,
      backgroundTasks: harness.backgroundTasks,
      deliveryGuard: harness.deliveryGuard,
      registryEntryStatus: () => "alive",
    });
    assert.equal(taskRes.kind, "handled");
    if (taskRes.kind === "handled") {
      assert.equal(taskRes.result.isError, undefined);
      assert.match(taskRes.result.content[0].text, /^Resumed task "task-live-1"/);
      assert.equal(taskRes.result.details.agent_type, "reviewer");
      assert.equal(taskRes.result.details.description, "stored description");
      assert.equal(taskRes.result.details.conversation_id, "stored-conv");
      assert.equal(harness.backgroundTasks.get(TASK_ID)?.conversationId, "stored-conv");
      assert.equal(harness.backgroundTasks.get(TASK_ID)?.maxRetries, 2);
    }

    harness.backgroundTasks.clear();
    // No history row (so metadataAgent check does not trip), only registry entry:
    // conversation-resume reports caller agentName, caller description (even ""), and caller conversationId.
    const convRes = resolveConversationResume({
      conversationId: "caller-conv",
      registeredTaskId: TASK_ID,
      taskParams: {
        agent_type: "general",
        prompt: "next",
        description: "",
      },
      agentName: "general",
      piDir: harness.piDir,
      artifactsDir: harness.artifactsDir,
      extensionPiDir: harness.piDir,
      ctx: harness.ctx as never,
      backgroundTasks: harness.backgroundTasks,
      deliveryGuard: harness.deliveryGuard,
      registryEntryStatus: () => "alive",
    });
    assert.equal(convRes.kind, "handled");
    if (convRes.kind === "handled") {
      assert.equal(convRes.result.isError, undefined);
      assert.match(
        convRes.result.content[0].text,
        /^Resumed conversation "caller-conv" via caller-conv/,
      );
      assert.equal(convRes.result.details.agent_type, "general");
      assert.equal(convRes.result.details.description, "");
      assert.equal(convRes.result.details.conversation_id, "caller-conv");
      assert.equal(harness.backgroundTasks.get(TASK_ID)?.conversationId, "caller-conv");
    }
  });

  it("keeps registryEntry undefined when task-resume matches history without an active registry row", () => {
    const historyDir = join(harness.artifactsDir, "sessions", "task-hist-only");
    writeSessionJsonl(historyDir, "hist-only", 1);
    upsertTaskSessionHistory(harness.piDir, {
      id: "task-hist-only",
      agentType: "general",
      description: "history only",
      sessionName: "hist-only",
      handle: { backend: "tmux", resourceId: "%pane-1" },
      piDir: harness.piDir,
      dir: harness.artifactsDir,
      startedAt: 1_700_000_000_000,
      maxRetries: 4,
      retryCount: 2,
      status: "running",
      background: true,
    });
    writeRegistry(harness.piDir, []);

    const taskRes = resolveTaskResume({
      requestedTaskId: "task-hist-only",
      taskParams: {
        agent_type: "general",
        prompt: "next",
        description: "follow up",
      },
      agentName: "general",
      piDir: harness.piDir,
      artifactsDir: harness.artifactsDir,
      conversationId: "caller-conv",
      extensionPiDir: harness.piDir,
      ctx: harness.ctx as never,
      backgroundTasks: harness.backgroundTasks,
      deliveryGuard: harness.deliveryGuard,
      registryEntryStatus: () => "alive",
    });
    assert.equal(taskRes.kind, "handled");
    if (taskRes.kind === "handled") {
      assert.equal(taskRes.result.isError, undefined);
      assert.equal(taskRes.result.details.conversation_id, "caller-conv");
      const tracked = harness.backgroundTasks.get("task-hist-only");
      assert.ok(tracked);
      assert.equal(tracked.conversationId, undefined);
      assert.equal(tracked.maxRetries, undefined);
      assert.equal(tracked.retryCount, undefined);
    }
  });
});
