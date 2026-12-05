import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

import {
  DURABLE_TOOL_GUARDS_SLOT,
  openDurableHarness,
  registerDurableToolGuard,
  runDurableTask,
  type DurableRuntimeModelRegistry,
  type DurableToolGuard,
  type DurableToolGuardInput,
} from "../src/subagent/durable.js";
import { evaluateDurableToolGuards } from "../src/subagent/durable-tool-guard.js";

function makeToolCallModelRegistry(
  responses: import("@earendil-works/pi-ai").AssistantMessage[],
): { registry: DurableRuntimeModelRegistry; modelSpec: string } {
  const models = createModels();
  const faux = fauxProvider({ models: [{ id: "guard-model" }] });
  models.setProvider(faux.provider);
  faux.setResponses(responses);
  const model = models.getAllModels()[0]!;
  return {
    modelSpec: `${model.provider}/${model.id}`,
    registry: {
      getAll: () => models.getAllModels() as never,
      find: (provider, modelId) => models.getModel(provider, modelId),
      streamSimple: (m, ctx, opts) => models.streamSimple(m, ctx, opts),
    },
  };
}

function clearGlobalGuardSlot(): void {
  delete (globalThis as Record<PropertyKey, unknown>)[DURABLE_TOOL_GUARDS_SLOT];
}

test("registerDurableToolGuard unregister is identity-checked across /reload", async () => {
  clearGlobalGuardSlot();
  try {
    const seen: string[] = [];
    const unregisterA = registerDurableToolGuard("safety", () => {
      seen.push("A");
      return undefined;
    });
    const unregisterB = registerDurableToolGuard("safety", () => {
      seen.push("B");
      return { block: true, reason: "blocked-by-B" };
    });

    // Old extension unloading after /reload must not evict the new guard.
    unregisterA();
    const res = await evaluateDurableToolGuards({
      toolName: "bash",
      toolCallId: "c1",
      input: { command: "echo hi" },
      cwd: "/tmp",
      conversationId: "1",
    });
    assert.deepEqual(seen, ["B"]);
    assert.deepEqual(res, { block: "blocked-by-B" });

    unregisterB();
    const afterUnregister = await evaluateDurableToolGuards({
      toolName: "bash",
      toolCallId: "c2",
      input: { command: "echo hi" },
      cwd: "/tmp",
      conversationId: "1",
    });
    assert.equal(afterUnregister, undefined);
  } finally {
    clearGlobalGuardSlot();
  }
});

test("durable child executes bash normally without a guard (control) and blocks via Symbol.for slot", async () => {
  clearGlobalGuardSlot();
  const root = mkdtempSync(join(tmpdir(), "pi-task-durable-guard-"));
  const piDir = join(root, ".pi");
  const databasePath = join(root, "durable.sqlite");
  let handle: Awaited<ReturnType<typeof openDurableHarness>> | undefined;

  try {
    // 1. Control: no guard -> bash runs and creates control-marker.
    const controlMarker = join(root, "control-marker");
    const controlRun = makeToolCallModelRegistry([
      fauxAssistantMessage([fauxToolCall("bash", { command: `touch ${JSON.stringify(controlMarker)}` })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("control-done"),
    ]);
    handle = await openDurableHarness(piDir, { databasePath, modelRegistry: controlRun.registry });
    const controlResult = await runDurableTask({
      piDir,
      databasePath,
      taskId: "t-guard-control",
      task: "Run control command.",
      cwd: root,
      tools: "bash",
      model: controlRun.modelSpec,
      modelRegistry: controlRun.registry,
    });
    assert.equal(controlResult.answer, "control-done");
    assert.equal(existsSync(controlMarker), true, "control bash command must have executed");

    // 2. Register guard directly on globalThis[Symbol.for("pi-task.durable-tool-guards")] (no pi-task import needed).
    const recorded: DurableToolGuardInput[] = [];
    const host = globalThis as Record<PropertyKey, unknown>;
    const guardMap = new Map<string, DurableToolGuard>();
    guardMap.set("external-safety", (event) => {
      recorded.push(event);
      const cmd = typeof event.input.command === "string" ? event.input.command : "";
      if (event.toolName === "bash" && cmd.includes("forbidden-marker")) {
        return { block: true, reason: "forbidden command blocked by safety" };
      }
      return undefined;
    });
    host[DURABLE_TOOL_GUARDS_SLOT] = guardMap;

    const forbiddenMarker = join(root, "forbidden-marker");
    const allowedMarker = join(root, "allowed-marker");
    const guardedRun = makeToolCallModelRegistry([
      fauxAssistantMessage([fauxToolCall("bash", { command: `touch ${JSON.stringify(forbiddenMarker)}` })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage([fauxToolCall("bash", { command: `touch ${JSON.stringify(allowedMarker)}` })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("guarded-done"),
    ]);

    const guardedResult = await runDurableTask({
      piDir,
      databasePath,
      taskId: "t-guard-enforced",
      task: "Try forbidden then allowed command.",
      cwd: root,
      tools: "bash",
      model: guardedRun.modelSpec,
      modelRegistry: guardedRun.registry,
    });
    assert.equal(guardedResult.answer, "guarded-done");
    assert.equal(existsSync(forbiddenMarker), false, "blocked bash command must never execute");
    assert.equal(existsSync(allowedMarker), true, "allowed bash command must execute");
    assert.equal(recorded.length, 2);
    assert.equal(recorded[0]!.toolName, "bash");
    assert.equal(recorded[0]!.cwd, root);
    assert.match(String(recorded[0]!.input.command), /forbidden-marker/);

    // 3. Fail-closed when a guard throws.
    guardMap.set("external-safety", () => {
      throw new Error("guard boom");
    });
    const throwMarker = join(root, "throw-marker");
    const throwRun = makeToolCallModelRegistry([
      fauxAssistantMessage([fauxToolCall("bash", { command: `touch ${JSON.stringify(throwMarker)}` })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("throw-handled"),
    ]);
    const throwResult = await runDurableTask({
      piDir,
      databasePath,
      taskId: "t-guard-throw",
      task: "Try command while guard throws.",
      cwd: root,
      tools: "bash",
      model: throwRun.modelSpec,
      modelRegistry: throwRun.registry,
    });
    assert.equal(throwResult.answer, "throw-handled");
    assert.equal(existsSync(throwMarker), false, "throwing guard must fail closed and prevent execution");
  } finally {
    clearGlobalGuardSlot();
    if (handle) await handle.harness.close(handle.context);
    rmSync(root, { recursive: true, force: true });
  }
});
