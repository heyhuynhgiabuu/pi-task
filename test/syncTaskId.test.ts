/**
 * Issue #27: synchronous (background:false) task results must expose the
 * durable task id in model-visible content, not only in UI-only details.
 */
import { strict as assert } from "node:assert";
import test from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executeTerminalForegroundTask } from "../src/lifecycle/terminal-foreground.js";
import { executeSdkTask } from "../src/lifecycle/sdk-execution.js";
import {
  DurableStateError,
  readTaskSessionHistory,
  upsertTaskSessionHistory,
} from "../src/conversation.js";
import { completeTask, lostCompletionNotice } from "../src/lifecycle/completion.js";
import { registerBackgroundTask } from "../src/lifecycle/background-registration.js";
import type { BackgroundTask, TaskSessionHistoryEntry } from "../src/types.js";
import type { TerminalBackend } from "../src/subagent/terminalBackend.js";

const FAKE_HERDR_BACKEND = {
  kind: "herdr",
  isAlive: async () => true,
  close: async () => {},
} as unknown as TerminalBackend;

/** Terminal foreground fixture: creates the task session dir the caller
 * writes its transcript into. */
function terminalForegroundFixture(
  root: string,
  piDir: string,
  artifactsDir: string,
  id: string,
  runtime?: { runtime: "claude"; claudeSessionId: string; claudeSessionFile: string },
) {
  const sessionName = `task-${id}`;
  const sessionDir = join(artifactsDir, "sessions", id);
  mkdirSync(sessionDir, { recursive: true });
  return {
    sessionName,
    sessionDir,
    options: {
      id,
      agentType: "explore",
      description: "Sync probe",
      sessionName,
      sessionDir,
      artifactsDir,
      taskCwd: root,
      piDir,
      ...(runtime ?? {}),
      handle: {
        backend: "herdr" as const,
        resourceId: "pane-1",
        socketPath: join(root, "fake.sock"),
        terminalId: "term-1",
      },
      paneId: "pane-1",
      originalPane: null,
      startedAt: Date.now() - 500,
      selectedBackend: "herdr" as const,
      terminalBackend: FAKE_HERDR_BACKEND,
      foregroundTasks: new Map(),
      clearTaskWidgetIfIdle: () => {},
    },
  };
}

function resultContent(result: unknown): string {
  return (result as { content: Array<{ text: string }> }).content
    .map((block) => block.text)
    .join("\n");
}

test("terminal foreground result carries the task id in model-visible content", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-task-sync-terminal-"));
  try {
    const piDir = join(root, ".pi");
    const artifactsDir = join(piDir, "artifacts", "tasks");
    const id = "sync-terminal-1";
    const { sessionName, sessionDir, options } = terminalForegroundFixture(
      root,
      piDir,
      artifactsDir,
      id,
    );

    writeFileSync(
      join(sessionDir, `${sessionName}.jsonl`),
      [
        JSON.stringify({ type: "session_info", name: sessionName }),
        JSON.stringify({
          type: "message",
          timestamp: new Date().toISOString(),
          message: {
            role: "assistant",
            stopReason: "stop",
            content: [{ type: "text", text: "Status: success\n\nChild report." }],
          },
        }),
      ].join("\n") + "\n",
    );

    const result = await executeTerminalForegroundTask(options);
    const content = resultContent(result);
    const details = (result as { details: Record<string, unknown> }).details;

    assert.match(content, new RegExp(`Task ID: ${id}`), "content names the task id");
    assert.match(content, /pass as task_id to resume/, "content states how to resume");
    assert.equal(details.task_id, id, "details carries the task id");
    assert.equal(details.background, false, "details keeps the sync mode");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("terminal foreground timeout is reported as timeout", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-task-sync-timeout-"));
  const previousTimeout = process.env.PI_TASK_HARD_TIMEOUT_MINUTES;
  try {
    process.env.PI_TASK_HARD_TIMEOUT_MINUTES = "0.00001";
    const piDir = join(root, ".pi");
    const artifactsDir = join(piDir, "artifacts", "tasks");
    const id = "sync-terminal-timeout";
    const { options } = terminalForegroundFixture(root, piDir, artifactsDir, id);
    options.paneId = "";
    options.startedAt = Date.now() - 1_000;

    const result = await executeTerminalForegroundTask(options);
    const details = (result as { details: Record<string, unknown> }).details;
    assert.equal(details.phase, "timeout");
    assert.equal(readTaskSessionHistory(piDir).find((entry) => entry.id === id)?.status, "timeout");
  } finally {
    if (previousTimeout === undefined) delete process.env.PI_TASK_HARD_TIMEOUT_MINUTES;
    else process.env.PI_TASK_HARD_TIMEOUT_MINUTES = previousTimeout;
    rmSync(root, { recursive: true, force: true });
  }
});

test("Claude Code foreground result carries the id without promising resume", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-task-sync-claude-"));
  try {
    const piDir = join(root, ".pi");
    const artifactsDir = join(piDir, "artifacts", "tasks");
    const id = "sync-claude-1";
    const claudeSessionId = "11111111-2222-4333-8444-555555555555";
    const claudeSessionFile = join(root, "claude-session.jsonl");
    const { options } = terminalForegroundFixture(root, piDir, artifactsDir, id, {
      runtime: "claude",
      claudeSessionId,
      claudeSessionFile,
    });

    writeFileSync(
      claudeSessionFile,
      JSON.stringify({
        type: "assistant",
        timestamp: new Date().toISOString(),
        message: {
          role: "assistant",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "Status: success\n\nClaude report." }],
        },
      }) + "\n",
    );

    const result = await executeTerminalForegroundTask(options);
    const content = resultContent(result);

    assert.match(content, new RegExp(`Task ID: ${id}`), "content names the task id");
    assert.match(
      content,
      /session resume is unavailable/,
      "Claude pointer does not promise resume",
    );
    assert.ok(
      !/pass as task_id to resume/.test(content),
      "Claude pointer does not promise resume",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** SDK foreground options with no resolvable model, so the run throws before
 * any provider call and the failure path is exercised end to end. */
function sdkTaskOptions(root: string, piDir: string, artifactsDir: string, id: string) {
  return {
    id,
    agent: {
      name: "explore",
      description: "d",
      body: "b",
      source: "bundled" as const,
      path: join(root, "explore.md"),
    },
    description: "SDK sync probe",
    sessionName: `task-${id}`,
    prompt: "p",
    cwd: root,
    ctx: {
      model: undefined,
      modelRegistry: { getAll: () => [], getAvailable: async () => [] },
      isProjectTrusted: () => true,
    },
    pi: { sendMessage: () => {}, getFlag: () => undefined },
    piDir,
    artifactsDir,
    toolSelection: { tools: ["read"], excludeTools: [] },
    skillPaths: [],
    fast: false,
    isBackground: false,
    foregroundTask: {
      dir: artifactsDir,
      cwd: root,
      agentType: "explore",
      sessionName: `task-${id}`,
      backend: "sdk" as const,
      originalPane: null,
      description: "SDK sync probe",
      startedAt: Date.now() - 100,
      toolUses: 0,
      turns: 0,
      recentCalls: [],
    },
    backgroundTasks: new Map(),
    foregroundTasks: new Map<string, unknown>(),
    deliveryGuard: {
      track: () => {},
      allows: () => true,
      forget: () => {},
      restore: () => {},
    },
    taskWidget: { requestRender: () => {}, noteTaskFinished: () => {} },
    ensureTaskWidget: () => {},
    clearTaskWidgetIfIdle: () => {},
    enqueueDelivery: () => {},
  };
}

test("SDK foreground failure carries the task id without promising resume", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-task-sync-sdk-"));
  try {
    const piDir = join(root, ".pi");
    const artifactsDir = join(piDir, "artifacts", "tasks");
    mkdirSync(artifactsDir, { recursive: true });
    const id = "sync-sdk-1";

    const result = await executeSdkTask(
      sdkTaskOptions(root, piDir, artifactsDir, id) as never,
    );

    const typed = result as {
      content: Array<{ text: string }>;
      details: Record<string, unknown>;
      isError?: boolean;
    };
    const content = resultContent(result);

    assert.match(content, new RegExp(`Task ID: ${id}`), "content names the task id");
    assert.match(
      content,
      /session resume is unavailable/,
      "SDK pointer does not promise resume",
    );
    assert.equal(typed.details.task_id, id, "details carries the task id");
    assert.equal(typed.details.background, false, "details keeps the sync mode");
    assert.equal(typed.details.phase, "failed");

    const record = readTaskSessionHistory(piDir).find((entry) => entry.id === id);
    assert.ok(record, "SDK foreground run persists a durable history row");
    assert.equal(record.status, "failed");
    assert.equal(record.background, false);
    assert.equal(record.backend, "sdk", "SDK history is explicitly classified for restart reconciliation");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("SDK background launch persists backend identity for stale-task reconciliation", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-task-sync-sdk-background-"));
  try {
    const piDir = join(root, ".pi");
    const artifactsDir = join(piDir, "artifacts", "tasks");
    mkdirSync(artifactsDir, { recursive: true });
    const id = "sync-sdk-background-1";

    await executeSdkTask({
      ...sdkTaskOptions(root, piDir, artifactsDir, id),
      isBackground: true,
      foregroundTask: undefined,
    } as never);

    const record = readTaskSessionHistory(piDir).find((entry) => entry.id === id);
    assert.ok(record, "SDK background launch persists a durable history row");
    assert.equal(record.background, true);
    assert.equal(record.backend, "sdk");
    assert.equal(record.ownerPid, process.pid, "SDK history records the process that owns the runner");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("SDK background completion queue id matches its persisted message", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-task-sync-sdk-delivery-id-"));
  try {
    const piDir = join(root, ".pi");
    const artifactsDir = join(piDir, "artifacts", "tasks");
    mkdirSync(artifactsDir, { recursive: true });
    const id = "sync-sdk-delivery-id";
    const sent: { customType?: string; details?: Record<string, unknown> }[] = [];
    let queuedDeliveryId: string | undefined;

    await executeSdkTask({
      ...sdkTaskOptions(root, piDir, artifactsDir, id),
      isBackground: true,
      foregroundTask: undefined,
      pi: {
        sendMessage: (message: { customType?: string; details?: Record<string, unknown> }) => {
          sent.push(message);
        },
        getFlag: () => undefined,
      } as never,
      enqueueDelivery: (delivery, deliveryId) => {
        queuedDeliveryId = deliveryId;
        delivery();
      },
    } as never);

    for (let waited = 0; waited < 2_000 && sent.length === 0; waited += 10) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(sent.length, 1, "the failed background run still reports its completion");
    assert.equal(sent[0]?.customType, "task-complete");
    assert.equal(sent[0]?.details?.task_id, id);
    assert.equal(sent[0]?.details?.completion_delivery_id, queuedDeliveryId);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a deferred SDK cancellation notice preserves the finished outcome", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-task-sdk-cancel-notice-"));
  try {
    const piDir = join(root, ".pi");
    const artifactsDir = join(piDir, "artifacts", "tasks");
    mkdirSync(artifactsDir, { recursive: true });
    const id = "sdk-cancel-notice";
    const options = sdkTaskOptions(root, piDir, artifactsDir, id);
    const { SdkSubagentInterruptedError } = await import("../src/subagent/runSdk.js");
    let deliver: (() => void) | undefined;
    let noticePhase: unknown;
    const finished = Promise.withResolvers<Pick<import("../src/types.js").BackgroundTask, "status">>();

    await executeSdkTask({
      ...options,
      isBackground: true,
      foregroundTask: undefined,
      ctx: {
        ...options.ctx,
        modelRegistry: { getAll: () => { throw new SdkSubagentInterruptedError("cancelled"); } },
      },
      pi: {
        ...options.pi,
        sendMessage: (message: { details?: { phase?: string } }) => {
          noticePhase = message.details?.phase;
        },
      },
      taskWidget: { ...options.taskWidget, noteTaskFinished: (_id: string, task: import("../src/types.js").BackgroundTask) => finished.resolve(task) },
      enqueueDelivery: (delivery: () => void) => { deliver = delivery; },
    } as never);

    const task = await finished.promise;
    assert.equal(task.status, "cancelled");
    assert.equal(readTaskSessionHistory(piDir).find((entry) => entry.id === id)?.status, "cancelled");
    assert.equal(noticePhase, undefined);
    assert.ok(deliver);
    deliver();
    assert.equal(noticePhase, "cancelled");
    assert.equal(task.status, "cancelled");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("SDK foreground clears its row when the durable write fails before the run", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-task-sync-sdk-durable-"));
  try {
    const piDir = join(root, ".pi");
    const artifactsDir = join(piDir, "artifacts", "tasks");
    mkdirSync(artifactsDir, { recursive: true });
    // A corrupt history file makes the pre-run durable write throw before the
    // run's try/finally is entered; the foreground row must still be cleared.
    writeFileSync(join(piDir, "task-session-history.json"), "{ not json", "utf8");
    const id = "sync-sdk-durable-1";
    const foregroundTasks = new Map<string, unknown>([[id, {}]]);
    let cleared = 0;

    await assert.rejects(
      executeSdkTask({
        ...sdkTaskOptions(root, piDir, artifactsDir, id),
        foregroundTasks,
        clearTaskWidgetIfIdle: () => {
          cleared += 1;
        },
      } as never),
      (error: unknown) => error instanceof DurableStateError,
    );

    assert.equal(foregroundTasks.has(id), false, "foreground row cleared");
    assert.equal(cleared, 1, "widget clear requested once");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("SDK background and foreground persist primaryModel, model, and failoverTrail via onFailover and clear stale trail on resume", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-task-sdk-failover-persist-"));
  try {
    const piDir = join(root, ".pi");
    const artifactsDir = join(piDir, "artifacts", "tasks");
    mkdirSync(artifactsDir, { recursive: true });
    const bgId = "sdk-failover-bg";
    const bgOptions = sdkTaskOptions(root, piDir, artifactsDir, bgId);
    const bgSent: Array<{ content?: string; details?: Record<string, unknown> }> = [];
    let midRunHistory: ReturnType<typeof readTaskSessionHistory>[number] | undefined;

    await executeSdkTask({
      ...bgOptions,
      agent: {
        ...bgOptions.agent,
        model: "p/primary",
        modelSpecs: [{ model: "p/primary" }, { model: "p/fallback" }],
      },
      isBackground: true,
      foregroundTask: undefined,
      pi: {
        sendMessage: (msg: { content?: string; details?: Record<string, unknown> }) => {
          bgSent.push(msg);
        },
        getFlag: () => undefined,
      } as never,
      enqueueDelivery: (delivery: () => void) => delivery(),
      runSubagent: async (opts) => {
        const atLaunch = readTaskSessionHistory(piDir).find((entry) => entry.id === bgId);
        assert.equal(atLaunch?.primaryModel, "p/primary");
        assert.equal(atLaunch?.model, "p/primary");
        assert.equal(atLaunch?.failoverTrail, undefined);

        opts.onFailover?.({
          primaryModel: "p/primary",
          model: "p/fallback",
          trail: [{ model: "p/primary", reason: "HTTP 429" }],
        });
        midRunHistory = readTaskSessionHistory(piDir).find((entry) => entry.id === bgId);
        return {
          output:
            "Status: success\nSDK fallback result.\n\n[pi-task] Finished on fallback model p/fallback after:\n1. p/primary: HTTP 429",
          primaryModel: "p/primary",
          model: "p/fallback",
          failoverTrail: [{ model: "p/primary", reason: "HTTP 429" }],
        };
      },
    } as never);

    for (let waited = 0; waited < 2_000 && bgSent.length === 0; waited += 10) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(midRunHistory?.status, "running");
    assert.equal(midRunHistory?.primaryModel, "p/primary");
    assert.equal(midRunHistory?.model, "p/fallback");
    assert.deepEqual(midRunHistory?.failoverTrail, [{ model: "p/primary", reason: "HTTP 429" }]);

    const bgDone = readTaskSessionHistory(piDir).find((entry) => entry.id === bgId);
    assert.equal(bgDone?.status, "done");
    assert.equal(bgDone?.primaryModel, "p/primary");
    assert.equal(bgDone?.model, "p/fallback");
    assert.deepEqual(bgDone?.failoverTrail, [{ model: "p/primary", reason: "HTTP 429" }]);

    // Resuming the same task id when primary succeeds clears the stale failoverTrail.
    const fgOptions = sdkTaskOptions(root, piDir, artifactsDir, bgId);
    await executeSdkTask({
      ...fgOptions,
      agent: {
        ...fgOptions.agent,
        model: "p/primary",
        modelSpecs: [{ model: "p/primary" }, { model: "p/fallback" }],
      },
      isBackground: false,
      runSubagent: async () => ({
        output: "Status: success\nPrimary succeeded on resume.",
        primaryModel: "p/primary",
        model: "p/primary",
      }),
    } as never);
    const resumedDone = readTaskSessionHistory(piDir).find((entry) => entry.id === bgId);
    assert.equal(resumedDone?.status, "done");
    assert.equal(resumedDone?.primaryModel, "p/primary");
    assert.equal(resumedDone?.model, "p/primary");
    assert.equal(resumedDone?.failoverTrail, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("SDK failover history write failure is best-effort and does not fail the task", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-task-sdk-failover-best-effort-"));
  const originalError = console.error;
  console.error = () => {};
  try {
    const piDir = join(root, ".pi");
    const artifactsDir = join(piDir, "artifacts", "tasks");
    mkdirSync(artifactsDir, { recursive: true });
    const id = "sdk-failover-corrupt";
    const options = sdkTaskOptions(root, piDir, artifactsDir, id);

    const result = await executeSdkTask({
      ...options,
      agent: {
        ...options.agent,
        model: "p/primary",
        modelSpecs: [{ model: "p/primary" }, { model: "p/fallback" }],
      },
      isBackground: false,
      runSubagent: async (opts) => {
        // Make the history file corrupt mid-run so the failover write throws DurableStateError.
        writeFileSync(join(piDir, "task-session-history.json"), "{corrupt", "utf8");
        opts.onFailover?.({
          primaryModel: "p/primary",
          model: "p/fallback",
          trail: [{ model: "p/primary", reason: "HTTP 429" }],
        });
        // Restore valid history before completion write.
        writeFileSync(join(piDir, "task-session-history.json"), "[]", "utf8");
        return {
          output:
            "Status: success\nSurvived history error.\n\n[pi-task] Finished on fallback model p/fallback after:\n1. p/primary: HTTP 429",
          primaryModel: "p/primary",
          model: "p/fallback",
          failoverTrail: [{ model: "p/primary", reason: "HTTP 429" }],
        };
      },
    } as never);
    assert.match(resultContent(result), /Survived history error/);
  } finally {
    console.error = originalError;
    rmSync(root, { recursive: true, force: true });
  }
});

function seedDoneSdkRowWithTrail(piDir: string, artifactsDir: string, id: string) {
  upsertTaskSessionHistory(piDir, {
    id,
    agentType: "explore",
    description: "Sync probe",
    sessionName: `task-${id}`,
    startedAt: 1_000,
    piDir,
    dir: artifactsDir,
    backend: "sdk",
    status: "done",
    background: true,
    completedAt: 2_000,
    primaryModel: "p/primary",
    model: "p/fallback",
    failoverTrail: [{ model: "p/primary", reason: "HTTP 429" }],
  });
}

function assertNoFailoverFields(row: TaskSessionHistoryEntry | undefined, label: string) {
  assert.ok(row, `${label}: row exists`);
  assert.equal(row.failoverTrail, undefined, `${label}: failoverTrail`);
  assert.equal(row.model, undefined, `${label}: model`);
  assert.equal(row.primaryModel, undefined, `${label}: primaryModel`);
}

test("reopening a done SDK row with a failover trail on a terminal foreground backend carries no trail", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-task-terminal-reopen-fg-"));
  try {
    const piDir = join(root, ".pi");
    const artifactsDir = join(piDir, "artifacts", "tasks");
    const id = "terminal-reopen-fg";
    seedDoneSdkRowWithTrail(piDir, artifactsDir, id);
    const { sessionName, sessionDir, options } = terminalForegroundFixture(
      root,
      piDir,
      artifactsDir,
      id,
    );
    const pending = executeTerminalForegroundTask(options);
    const rowOf = () => readTaskSessionHistory(piDir).find((entry) => entry.id === id);
    for (let waited = 0; waited < 2_000 && rowOf()?.status !== "running"; waited += 10) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const midRun = rowOf();
    // A late writer re-adding failover fields mid-run must not survive settle.
    seedDoneSdkRowWithTrail(piDir, artifactsDir, id);
    upsertTaskSessionHistory(piDir, { ...rowOf()!, status: "running" });
    // Let the run settle even if an assertion below fails, so a regression
    // reports a failure instead of hanging on the completion wait.
    writeFileSync(
      join(sessionDir, `${sessionName}.jsonl`),
      [
        JSON.stringify({ type: "session_info", name: sessionName }),
        JSON.stringify({
          type: "message",
          timestamp: new Date().toISOString(),
          message: {
            role: "assistant",
            stopReason: "stop",
            content: [{ type: "text", text: "Status: success\n\nReopened." }],
          },
        }),
      ].join("\n") + "\n",
    );
    await pending;
    assert.equal(midRun?.status, "running");
    assertNoFailoverFields(midRun, "mid-run");
    const settled = rowOf();
    assert.equal(settled?.status, "done");
    assertNoFailoverFields(settled, "settled");
    const notice = lostCompletionNotice({ ...settled!, background: true } as never);
    assert.ok(!notice.content.includes("fallback model"), "no fallback notice for a run that never failed over");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reopening a done SDK row with a failover trail on a terminal background backend carries no trail", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-task-terminal-reopen-bg-"));
  try {
    const piDir = join(root, ".pi");
    const artifactsDir = join(piDir, "artifacts", "tasks");
    mkdirSync(artifactsDir, { recursive: true });
    const id = "terminal-reopen-bg";
    seedDoneSdkRowWithTrail(piDir, artifactsDir, id);
    const task: BackgroundTask = {
      dir: artifactsDir,
      cwd: root,
      agentType: "explore",
      sessionName: `task-${id}`,
      originalPane: null,
      description: "Sync probe",
      startedAt: 3_000,
      toolUses: 0,
      turns: 0,
      backend: "tmux",
    } as BackgroundTask;
    const rowOf = () => readTaskSessionHistory(piDir).find((entry) => entry.id === id);
    registerBackgroundTask({
      id,
      task,
      piDir,
      pi: { appendEntry: () => {} } as never,
      backgroundTasks: new Map(),
      trackDelivery: () => {},
      ensureTaskWidget: () => {},
    });
    assert.equal(rowOf()?.status, "running");
    assertNoFailoverFields(rowOf(), "after registration");

    completeTask({
      pi: { sendMessage: () => {} } as never,
      id,
      task,
      content: "<status>success</status>\n<summary>Reopened.</summary>",
      phase: "done",
      piDir,
    });
    const settled = rowOf();
    assert.equal(settled?.status, "done");
    assertNoFailoverFields(settled, "settled");
    const notice = lostCompletionNotice({ ...settled!, background: true } as never);
    assert.ok(!notice.content.includes("fallback model"));

    // Settle must also clear failover fields on its own (done and failed).
    for (const phase of ["done", "failed"] as const) {
      const settleId = `terminal-settle-${phase}`;
      seedDoneSdkRowWithTrail(piDir, artifactsDir, settleId);
      completeTask({
        pi: { sendMessage: () => {} } as never,
        id: settleId,
        task: { ...task, sessionName: `task-${settleId}`, startedAt: 4_000 },
        content: `<status>${phase === "done" ? "success" : "failure"}</status>`,
        phase,
        piDir,
      });
      const row = readTaskSessionHistory(piDir).find((entry) => entry.id === settleId);
      assert.equal(row?.status, phase);
      assertNoFailoverFields(row, `direct completeTask ${phase}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("SDK background and foreground launches clear a stale trail before the run starts (mid-run row)", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-task-sdk-launch-clear-"));
  try {
    const piDir = join(root, ".pi");
    const artifactsDir = join(piDir, "artifacts", "tasks");
    mkdirSync(artifactsDir, { recursive: true });
    const rowOf = (id: string) => readTaskSessionHistory(piDir).find((entry) => entry.id === id);

    // Foreground (sdk-execution.ts launch write).
    const fgId = "sdk-launch-clear-fg";
    seedDoneSdkRowWithTrail(piDir, artifactsDir, fgId);
    let fgMid: TaskSessionHistoryEntry | undefined;
    const fgOptions = sdkTaskOptions(root, piDir, artifactsDir, fgId);
    await executeSdkTask({
      ...fgOptions,
      runSubagent: async () => {
        fgMid = rowOf(fgId);
        return { output: "Status: success\nok" };
      },
    } as never);
    assert.equal(fgMid?.status, "running");
    assert.equal(fgMid?.failoverTrail, undefined, "foreground launch clears the stale trail");

    // Background (sdkBackground.ts launch write).
    const bgId = "sdk-launch-clear-bg";
    seedDoneSdkRowWithTrail(piDir, artifactsDir, bgId);
    let bgMid: TaskSessionHistoryEntry | undefined;
    const bgSent: unknown[] = [];
    const bgOptions = sdkTaskOptions(root, piDir, artifactsDir, bgId);
    await executeSdkTask({
      ...bgOptions,
      isBackground: true,
      foregroundTask: undefined,
      pi: { sendMessage: (m: unknown) => bgSent.push(m), getFlag: () => undefined } as never,
      enqueueDelivery: (delivery: () => void) => delivery(),
      runSubagent: async () => {
        bgMid = rowOf(bgId);
        return { output: "Status: success\nok" };
      },
    } as never);
    for (let waited = 0; waited < 2_000 && bgSent.length === 0; waited += 10) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(bgMid?.status, "running");
    assert.equal(bgMid?.failoverTrail, undefined, "background launch clears the stale trail");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
