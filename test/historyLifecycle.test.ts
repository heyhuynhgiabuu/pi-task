import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  DurableStateError,
  failUnadmittedTaskSessionHistory,
  findTaskHistoryRecord,
  findTaskSessionHistory,
  readTaskHistoryRecords,
  readTaskSessionHistory,
  upsertTaskSessionHistory,
} from "../src/conversation.js";
import {
  decodeTaskRecord,
  encodeTaskRecord,
  mergeTaskHistoryFields,
  type TaskLifecycleState,
  type TaskRecord,
} from "../src/domain/lifecycle.js";
import { resolveTaskResume } from "../src/lifecycle/task-resume.js";
import { DeliveryGuard } from "../src/panel/delivery.js";
import type { TaskSessionHistoryEntry } from "../src/types.js";

function withTempPiDir(fn: (piDir: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "pi-task-history-lifecycle-"));
  const piDir = join(root, ".pi");
  mkdirSync(piDir, { recursive: true });
  try {
    fn(piDir);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("round-trip corpus of v0.19.x real-shaped rows preserves exact JSON equality", () => {
  const corpus: Record<string, unknown>[] = [
    // done (terminal tmux with handle, sessionRef, conversationId, rawStatus, resultValid, resultText)
    // Built from test/taskControl.test.ts:766 & test/conversation.test.ts:33
    {
      id: "task-history",
      agentType: "scout",
      description: "History task",
      sessionName: "history-task",
      conversationId: "architecture",
      piDir: "/tmp/pi",
      dir: "/tmp/pi/artifacts",
      sessionRef: "/tmp/pi/artifacts/sessions/task-history/history-task.jsonl",
      backend: "tmux",
      handle: { backend: "tmux", resourceId: "%1" },
      paneId: "%1",
      startedAt: 100,
      completedAt: 350,
      status: "done",
      reportedStatus: "success",
      rawStatus: "success",
      resultValid: true,
      resultText: "All checks passed.",
      background: true,
      ownerSessionId: "sess-a",
      ownerLeafId: "leaf-a",
      ownerPid: 4242,
    },
    // failed durable with conversationId (from test/durableBackend.test.ts:2013)
    {
      id: "t-keep-child",
      agentType: "general",
      description: "earlier run",
      sessionName: "task-t-keep-child",
      startedAt: 100,
      completedAt: 200,
      piDir: "/tmp/pi",
      dir: "/tmp/pi/artifacts",
      cwd: "/tmp/worktree",
      backend: "durable",
      status: "failed",
      reportedStatus: "failure",
      rawStatus: "host-restarted-before-admission",
      resultValid: false,
      background: false,
      conversationId: "7",
      durableRequestId: "pi-task:t-keep-child:call-1",
      durableStore: "durable/sessions/sess-a.sqlite",
      tokensPerSecond: 41.5,
    },
    // durable without conversationId (unsubmitted, from test/taskControl.test.ts:568)
    {
      id: "task-unsubmitted",
      agentType: "explore",
      description: "Failed before admission",
      sessionName: "task-task-unsubmitted",
      piDir: "/tmp/pi",
      dir: "/tmp/pi/missing-artifacts",
      backend: "durable",
      durableRequestId: "pi-task:task-unsubmitted:call-unsubmitted",
      startedAt: 100,
      completedAt: 200,
      status: "failed",
      background: false,
    },
    // cancelled durable with retry + timeout fields (from test/durableBackend.test.ts & retry fixtures)
    {
      id: "task-durable-retry-cancelled",
      agentType: "general",
      description: "Retry recovery",
      sessionName: "task-durable-retry-cancelled",
      piDir: "/tmp/pi",
      dir: "/tmp/pi/artifacts",
      cwd: "/tmp/repo",
      backend: "durable",
      status: "cancelled",
      background: true,
      startedAt: 1000,
      completedAt: 5000,
      timeoutMinutes: 15,
      timeoutMs: 900_000,
      maxRetries: 3,
      retryCount: 2,
      nextRetryAt: 4500,
      lastRetryReason: "rate limit",
      ownerSessionId: "sess-a",
      ownerLeafId: null,
      ownerPid: 9999,
    },
    // timeout terminal herdr with handle + turn budget + comparison fields (from test/restore.test.ts & comparison)
    {
      id: "task-herdr-timeout",
      agentType: "reviewer",
      description: "Review [model-a]",
      sessionName: "task-herdr-timeout",
      piDir: "/tmp/pi",
      dir: "/tmp/pi/artifacts",
      cwd: "/tmp/repo",
      backend: "herdr",
      handle: {
        backend: "herdr",
        resourceId: "w1:p9",
        socketPath: "/tmp/h.sock",
        terminalId: "t9",
        agentName: "reviewer",
        foregroundProcessGroupId: 555,
        workspaceId: "ws-1",
        workspaceGroup: "grp-ws",
        agentKind: "pi",
      },
      paneId: "w1:p9",
      startedAt: 1000,
      completedAt: 2000,
      status: "timeout",
      background: true,
      maxTurns: 20,
      turnBaseline: 5,
      wrapUp: { turnsAtStart: 18 },
      intentHash: "abc123intent",
      comparisonGroupId: "cmp-1",
      comparisonModel: "model-a",
      comparisonDescription: "Review",
      comparisonIndex: 0,
      comparisonDelivered: true,
      comparisonPartialDelivered: false,
    },
    // terminal claude (from test/restore.test.ts:946)
    {
      id: "task-claude-done",
      agentType: "general",
      description: "Claude task",
      sessionName: "task-claude-done",
      runtime: "claude",
      claudeSessionId: "11111111-2222-4333-8444-555555555555",
      backend: "tmux",
      handle: { backend: "tmux", resourceId: "%7" },
      paneId: "%7",
      piDir: "/tmp/pi",
      dir: "/tmp/pi/artifacts",
      cwd: "/tmp/repo",
      startedAt: 100,
      completedAt: 400,
      status: "done",
      background: false,
    },
    // legacy row with no backend and only paneId (from test/restore.test.ts:62 & test/taskControl.test.ts:716)
    {
      id: "task-legacy-pane",
      agentType: "explore",
      description: "Inspect repository",
      sessionName: "repo-explorer",
      paneId: "%1",
      piDir: "/tmp/pi",
      dir: "/tmp/pi/artifacts",
      startedAt: 100,
      status: "running",
      background: true,
    },
    // legacy row with no backend, no paneId, no handle (from test/durableBackend.test.ts:2944)
    {
      id: "t-legacy-ambiguous",
      status: "running",
      background: true,
      agentType: "general",
      description: "Ambiguous legacy task",
      sessionName: "task-t-legacy-ambiguous",
      startedAt: 100,
      piDir: "/tmp/pi",
      dir: "/tmp/pi/artifacts",
      ownerSessionId: "sess-start",
    },
    // minimal legacy fixture row from test/restore.test.ts:69 (no dir/agentType/description/background)
    {
      id: "task-1",
      status: "running",
      startedAt: 123456,
    },
    // minimal receipt-delivered fixture from test/restore.test.ts:584
    {
      id: "task-delivered",
      status: "done",
      background: true,
      comparisonGroupId: "grp-2",
      comparisonDelivered: true,
    },
    // cleanupPending + aborted row
    {
      id: "task-cleanup-aborted",
      agentType: "scout",
      description: "aborted",
      sessionName: "task-cleanup-aborted",
      backend: "sdk",
      startedAt: 10,
      completedAt: 20,
      status: "aborted",
      background: true,
      cleanupPending: true,
      cleanupPhase: "failed",
    },
  ];

  for (const row of corpus) {
    const decoded = decodeTaskRecord(row);
    assert.equal(decoded.ok, true, `expected row ${String(row.id)} to decode`);
    if (!decoded.ok) continue;
    const encoded = encodeTaskRecord(decoded.value);
    assert.deepEqual(
      encoded,
      row,
      `round-trip mismatch for row ${String(row.id)}`,
    );
  }
});

test("TaskLifecycleState forbids resultText on non-done and completedAt on running at compile time", () => {
  const running: TaskLifecycleState = { status: "running" };
  const failed: TaskLifecycleState = { status: "failed", completedAt: 200 };
  const done: TaskLifecycleState = {
    status: "done",
    completedAt: 200,
    resultText: "final answer",
  };
  assert.equal(running.status, "running");
  assert.equal(failed.status, "failed");
  assert.equal(done.resultText, "final answer");

  // @ts-expect-error resultText does not exist on running
  void running.resultText;
  // @ts-expect-error completedAt does not exist on running
  void running.completedAt;
  // @ts-expect-error resultText does not exist on failed
  void failed.resultText;
});

test("decodeTaskRecord maps ChildRef tags and durable binding state accurately", () => {
  const created = decodeTaskRecord({
    id: "d-created",
    status: "done",
    backend: "durable",
    conversationId: "7",
    startedAt: 100,
    completedAt: 200,
    background: false,
  });
  assert.equal(created.ok, true);
  if (created.ok) {
    assert.equal(created.value.child.kind, "durable");
    if (created.value.child.kind === "durable") {
      assert.deepEqual(created.value.child.binding, {
        kind: "created",
        durableConversationId: "7",
      });
    }
  }

  const unsubmitted = decodeTaskRecord({
    id: "d-unsubmitted",
    status: "failed",
    backend: "durable",
    startedAt: 100,
    completedAt: 200,
    background: false,
  });
  assert.equal(unsubmitted.ok, true);
  if (unsubmitted.ok) {
    assert.equal(unsubmitted.value.child.kind, "durable");
    if (unsubmitted.value.child.kind === "durable") {
      assert.deepEqual(unsubmitted.value.child.binding, { kind: "unsubmitted" });
    }
  }

  const claude = decodeTaskRecord({
    id: "c-1",
    status: "done",
    runtime: "claude",
    claudeSessionId: "uuid-1",
    backend: "tmux",
    startedAt: 100,
  });
  assert.equal(claude.ok, true);
  if (claude.ok) {
    assert.equal(claude.value.child.kind, "terminal-claude");
  }

  const terminalPi = decodeTaskRecord({
    id: "t-1",
    status: "running",
    paneId: "%1",
    startedAt: 100,
  });
  assert.equal(terminalPi.ok, true);
  if (terminalPi.ok) {
    assert.equal(terminalPi.value.child.kind, "terminal-pi");
  }

  const sdk = decodeTaskRecord({
    id: "s-1",
    status: "running",
    backend: "sdk",
    startedAt: 100,
  });
  assert.equal(sdk.ok, true);
  if (sdk.ok) {
    assert.equal(sdk.value.child.kind, "sdk");
  }
});

test("per-row decode failures never crash startup or delete unknown/corrupt rows on write", () => {
  withTempPiDir((piDir) => {
    const historyFile = join(piDir, "task-session-history.json");
    const validRow = {
      id: "task-good",
      agentType: "general",
      description: "valid row",
      sessionName: "task-task-good",
      startedAt: 100,
      piDir,
      dir: join(piDir, "artifacts"),
      backend: "durable",
      conversationId: "12",
      status: "done",
      background: false,
    };
    const futureStatusRow = {
      id: "task-future",
      status: "paused-in-v2",
      startedAt: 50,
    };
    const missingIdRow = {
      status: "done",
      startedAt: 10,
    };
    const unknownBackendRow = {
      id: "task-future-backend",
      status: "done",
      backend: "quantum-backend",
      startedAt: 20,
    };
    writeFileSync(
      historyFile,
      JSON.stringify(
        [null, missingIdRow, futureStatusRow, unknownBackendRow, validRow],
        null,
        2,
      ),
      "utf-8",
    );

    // Startup/read skips undecodable rows without throwing.
    const entries = readTaskSessionHistory(piDir);
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.id, "task-good");

    const records: TaskRecord[] = readTaskHistoryRecords(piDir);
    assert.equal(records.length, 1);
    assert.equal(records[0]?.id, "task-good");

    // Writing another row must preserve all undecodable rows in place (no data deletion).
    upsertTaskSessionHistory(piDir, {
      id: "task-new",
      agentType: "general",
      description: "new row",
      sessionName: "task-task-new",
      startedAt: 200,
      piDir,
      dir: join(piDir, "artifacts"),
      backend: "sdk",
      status: "running",
      background: true,
    });

    const rawOnDisk = JSON.parse(readFileSync(historyFile, "utf-8")) as unknown[];
    assert.equal(rawOnDisk.length, 6);
    assert.equal(rawOnDisk[0], null);
    assert.deepEqual(rawOnDisk[1], missingIdRow);
    assert.deepEqual(rawOnDisk[2], futureStatusRow);
    assert.deepEqual(rawOnDisk[3], unknownBackendRow);

    // Top-level unreadable shape still throws DurableStateError.
    writeFileSync(historyFile, JSON.stringify({ notAnArray: true }), "utf-8");
    assert.throws(() => readTaskSessionHistory(piDir), DurableStateError);
    assert.throws(() => readTaskHistoryRecords(piDir), DurableStateError);
  });
});

test("upsert merge ignores undefined fields and clears only via explicit named clearing", () => {
  withTempPiDir((piDir) => {
    const base: TaskSessionHistoryEntry = {
      id: "t-merge",
      agentType: "general",
      description: "merge test",
      sessionName: "task-t-merge",
      startedAt: 100,
      piDir,
      dir: join(piDir, "artifacts"),
      cwd: "/tmp/repo",
      backend: "durable",
      conversationId: "7",
      durableStore: "durable/sessions/s1.sqlite",
      tokensPerSecond: 44.2,
      status: "done",
      completedAt: 200,
      resultText: "first answer",
      background: false,
      comparisonDelivered: true,
    };
    upsertTaskSessionHistory(piDir, base);

    // Passing explicit undefined for conversationId, durableStore, tokensPerSecond,
    // or comparisonDelivered without `clear` MUST NOT erase those stored fields.
    upsertTaskSessionHistory(piDir, {
      ...base,
      conversationId: undefined,
      durableStore: undefined,
      tokensPerSecond: undefined,
      comparisonDelivered: undefined,
      status: "done",
      resultText: "second answer",
    });
    const afterUndefined = findTaskSessionHistory(piDir, "t-merge");
    assert.equal(afterUndefined?.conversationId, "7");
    assert.equal(afterUndefined?.durableStore, "durable/sessions/s1.sqlite");
    assert.equal(afterUndefined?.tokensPerSecond, 44.2);
    assert.equal(afterUndefined?.comparisonDelivered, true);
    assert.equal(afterUndefined?.resultText, "second answer");

    // A `done` write with no resultText and no derivable session file clears stale resultText.
    const { resultText: _omit, ...withoutResult } = base;
    upsertTaskSessionHistory(piDir, {
      ...withoutResult,
      conversationId: undefined,
      status: "done",
      completedAt: 300,
    });
    const afterEmptyDone = findTaskSessionHistory(piDir, "t-merge");
    assert.equal(afterEmptyDone?.resultText, undefined);
    assert.equal(afterEmptyDone?.conversationId, "7");

    // Explicit named clearing clears tokensPerSecond while keeping conversationId.
    upsertTaskSessionHistory(
      piDir,
      {
        ...withoutResult,
        conversationId: undefined,
        status: "running",
      },
      { clear: ["tokensPerSecond"] },
    );
    const afterNamedClear = findTaskSessionHistory(piDir, "t-merge");
    assert.equal(afterNamedClear?.tokensPerSecond, undefined);
    assert.equal(afterNamedClear?.conversationId, "7");
    assert.equal(afterNamedClear?.completedAt, undefined);
  });
});

test("mergeTaskHistoryFields never deletes keys for undefined inputs except those in clear", () => {
  const merged = mergeTaskHistoryFields(
    { id: "t1", conversationId: "7", resultText: "old", tokensPerSecond: 50 },
    { id: "t1", conversationId: undefined, tokensPerSecond: undefined, status: "done" },
    new Set(["resultText"]),
  );
  assert.deepEqual(merged, {
    id: "t1",
    conversationId: "7",
    tokensPerSecond: 50,
    status: "done",
  });
});

test("failUnadmittedTaskSessionHistory clears resultText and preserves undecodable siblings", () => {
  withTempPiDir((piDir) => {
    const historyFile = join(piDir, "task-session-history.json");
    writeFileSync(
      historyFile,
      JSON.stringify([
        null,
        {
          id: "t-unadmitted",
          agentType: "general",
          description: "running",
          sessionName: "task-t-unadmitted",
          startedAt: 100,
          piDir,
          dir: join(piDir, "artifacts"),
          backend: "durable",
          durableRequestId: "req-1",
          ownerPid: 1234,
          status: "running",
          background: true,
        },
      ]),
      "utf-8",
    );

    const updated = failUnadmittedTaskSessionHistory(
      piDir,
      {
        id: "t-unadmitted",
        status: "running",
        durableRequestId: "req-1",
        ownerPid: 1234,
      },
      500,
    );
    assert.equal(updated, true);

    const raw = JSON.parse(readFileSync(historyFile, "utf-8")) as unknown[];
    assert.equal(raw[0], null);
    const record = findTaskHistoryRecord(piDir, "t-unadmitted");
    assert.equal(record?.state.status, "failed");
    assert.equal(record?.state.status === "failed" ? record.state.completedAt : undefined, 500);
  });
});

test("resolveTaskResume routes durable resume from ChildRef binding tag", () => {
  withTempPiDir((piDir) => {
    const cwd = join(piDir, "worktree");
    upsertTaskSessionHistory(piDir, {
      id: "t-durable-created",
      agentType: "explore",
      description: "Created durable child",
      sessionName: "task-t-durable-created",
      startedAt: 100,
      completedAt: 200,
      piDir,
      dir: join(piDir, "artifacts"),
      cwd,
      backend: "durable",
      conversationId: "99",
      status: "done",
      background: false,
    });
    upsertTaskSessionHistory(piDir, {
      id: "t-durable-unsubmitted",
      agentType: "explore",
      description: "Unsubmitted durable child",
      sessionName: "task-t-durable-unsubmitted",
      startedAt: 100,
      completedAt: 200,
      piDir,
      dir: join(piDir, "artifacts"),
      cwd,
      backend: "durable",
      status: "failed",
      background: false,
    });

    const createdRes = resolveTaskResume({
      requestedTaskId: "t-durable-created",
      taskParams: {
        agent_type: "explore",
        description: "Resume",
        prompt: "Continue.",
        task_id: "t-durable-created",
      },
      agentName: "explore",
      piDir,
      artifactsDir: join(piDir, "artifacts"),
      extensionPiDir: piDir,
      ctx: {} as never,
      backgroundTasks: new Map(),
      deliveryGuard: new DeliveryGuard(),
      registryEntryStatus: () => "missing",
    });
    assert.equal(createdRes.kind, "continue");
    if (createdRes.kind === "continue") {
      assert.equal(createdRes.resume, true);
      assert.equal(createdRes.intent.kind, "reopen-durable");
      if (createdRes.intent.kind === "reopen-durable") {
        assert.equal(createdRes.intent.durableConversationId, "99");
      }
    }

    const unsubmittedRes = resolveTaskResume({
      requestedTaskId: "t-durable-unsubmitted",
      taskParams: {
        agent_type: "explore",
        description: "Retry",
        prompt: "Retry.",
        task_id: "t-durable-unsubmitted",
      },
      agentName: "explore",
      piDir,
      artifactsDir: join(piDir, "artifacts"),
      extensionPiDir: piDir,
      ctx: {} as never,
      backgroundTasks: new Map(),
      deliveryGuard: new DeliveryGuard(),
      registryEntryStatus: () => "missing",
    });
    assert.equal(unsubmittedRes.kind, "continue");
    if (unsubmittedRes.kind === "continue") {
      assert.equal(unsubmittedRes.resume, false);
      assert.equal(unsubmittedRes.intent.kind, "retry-unsubmitted-durable");
    }
  });
});
