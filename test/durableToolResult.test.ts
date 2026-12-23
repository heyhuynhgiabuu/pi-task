import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { obj, str } from "@earendil-works/pi-schema";

import {
  DURABLE_TOOL_GUARDS_SLOT,
  DURABLE_TOOL_RESULT_EXTENSION_NAME,
  DURABLE_TOOL_RESULT_HOOKS_SLOT,
  openDurableHarness,
  registerDurableToolGuard,
  registerDurableToolResultHook,
  runDurableTask,
  type DurableRuntimeModelRegistry,
  type DurableToolExecutionResult,
  type DurableToolResultHook,
  type DurableToolResultHookInput,
} from "../src/subagent/durable.js";
import {
  evaluateDurableToolResultHooks,
  inspectDurableToolResultHooks,
  runDurableAfterToolHook,
} from "../src/subagent/durable-tool-result.js";

const SAMPLE_USAGE = {
  input: 10,
  output: 5,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 15,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function clearGlobalSlots(): void {
  const host = globalThis as Record<PropertyKey, unknown>;
  delete host[DURABLE_TOOL_RESULT_HOOKS_SLOT];
  delete host[DURABLE_TOOL_GUARDS_SLOT];
}

function makeToolCallModelRegistry(
  responses: import("@earendil-works/pi-ai").AssistantMessage[],
  onMessages?: (messages: readonly import("@earendil-works/pi-ai").Message[]) => void,
): { registry: DurableRuntimeModelRegistry; modelSpec: string; provider: string; modelId: string } {
  const models = createModels();
  const faux = fauxProvider({ models: [{ id: "tool-result-model" }] });
  models.setProvider(faux.provider);
  faux.setResponses(responses);
  const model = models.getAllModels()[0]!;
  return {
    provider: model.provider,
    modelId: model.id,
    modelSpec: `${model.provider}/${model.id}`,
    registry: {
      getAll: () => models.getAllModels() as never,
      find: (provider, modelId) => models.getModel(provider, modelId),
      streamSimple: (m, ctx, opts) => {
        onMessages?.(ctx.messages);
        return models.streamSimple(m, ctx, opts);
      },
    },
  };
}

function textOutput(result: DurableToolExecutionResult | undefined): string {
  return (result?.output ?? [])
    .flatMap((item) => (item.type === "text" ? [item.text] : []))
    .join("\n");
}

function scrubText(value: string, secret: string): string {
  return value.replaceAll(secret, "[REDACTED]");
}

function baseResult(extra: Partial<DurableToolExecutionResult> = {}): DurableToolExecutionResult {
  return {
    output: [{ type: "text", text: "hello" }],
    structuredOutput: { ok: true },
    isError: false,
    details: { raw: true },
    diagnostics: [{ severity: "warn", message: "diag", code: "sample" }],
    usage: SAMPLE_USAGE,
    control: { terminate: true, addTools: ["extra"], handoff: "next" },
    ...extra,
  };
}

test("empty/unset slot returns undefined without allocating slot or resolving cwd", async () => {
  clearGlobalSlots();
  try {
    assert.equal(inspectDurableToolResultHooks(), "empty");
    const evalResult = await evaluateDurableToolResultHooks({
      toolName: "bash",
      toolCallId: "c1",
      input: { command: "echo ok" },
      cwd: "/tmp",
      conversationId: "1",
      result: baseResult(),
    });
    assert.equal(evalResult, undefined);
    assert.equal(DURABLE_TOOL_RESULT_HOOKS_SLOT in globalThis, false);

    let cwdCalls = 0;
    const adapterResult = await runDurableAfterToolHook(
      { id: "c1", name: "bash", arguments: { command: "echo ok" } },
      baseResult(),
      "1",
      async () => {
        cwdCalls += 1;
        return "/should-not-run";
      },
    );
    assert.equal(adapterResult, undefined);
    assert.equal(cwdCalls, 0);
    assert.equal(DURABLE_TOOL_RESULT_HOOKS_SLOT in globalThis, false);

    // Registered no-op hook returning undefined preserves undefined (reference identity).
    registerDurableToolResultHook("noop", () => undefined);
    const noopResult = await evaluateDurableToolResultHooks({
      toolName: "bash",
      toolCallId: "c2",
      input: {},
      cwd: "/tmp",
      conversationId: "1",
      result: baseResult(),
    });
    assert.equal(noopResult, undefined);
  } finally {
    clearGlobalSlots();
  }
});

test("direct Symbol.for registration and identity-checked unregister across /reload", async () => {
  clearGlobalSlots();
  try {
    const host = globalThis as Record<PropertyKey, unknown>;
    const map = new Map<string, DurableToolResultHook>();
    const seen: string[] = [];

    map.set("bare-fn", (event) => {
      seen.push("bare");
      return { ...event.result, output: [{ type: "text", text: "from-bare" }] };
    });
    map.set("entry-obj", {
      phase: "transform",
      onError: "fail-open",
      run: () => {
        seen.push("entry");
        return undefined;
      },
    });
    host[DURABLE_TOOL_RESULT_HOOKS_SLOT] = map;

    const directResult = await evaluateDurableToolResultHooks({
      toolName: "read",
      toolCallId: "c1",
      input: { path: "a.ts" },
      cwd: "/repo",
      conversationId: "7",
      result: baseResult(),
    });
    assert.deepEqual(seen, ["entry", "bare"]);
    assert.equal(textOutput(directResult), "from-bare");

    clearGlobalSlots();
    const reloadSeen: string[] = [];
    const unregisterA = registerDurableToolResultHook("redactor", () => {
      reloadSeen.push("A");
      return undefined;
    });
    const unregisterB = registerDurableToolResultHook("redactor", (event) => {
      reloadSeen.push("B");
      return { ...event.result, output: [{ type: "text", text: "from-B" }] };
    });

    // Old extension unloading after /reload must not evict the replacement hook.
    unregisterA();
    const afterOldUnregister = await evaluateDurableToolResultHooks({
      toolName: "bash",
      toolCallId: "c2",
      input: {},
      cwd: "/tmp",
      conversationId: "1",
      result: baseResult(),
    });
    assert.deepEqual(reloadSeen, ["B"]);
    assert.equal(textOutput(afterOldUnregister), "from-B");

    unregisterB();
    assert.equal(inspectDurableToolResultHooks(), "empty");
  } finally {
    clearGlobalSlots();
  }
});

test("phase ordering runs all transform hooks before all redact hooks in insertion order", async () => {
  clearGlobalSlots();
  try {
    const order: string[] = [];
    registerDurableToolResultHook("redact-1", (event) => {
      order.push(`redact-1:${textOutput(event.result)}`);
      return { ...event.result, output: [{ type: "text", text: `${textOutput(event.result)}|r1` }] };
    });
    registerDurableToolResultHook("transform-1", {
      phase: "transform",
      run: (event) => {
        order.push(`transform-1:${textOutput(event.result)}`);
        return { ...event.result, output: [{ type: "text", text: `${textOutput(event.result)}|t1` }] };
      },
    });
    registerDurableToolResultHook("redact-2", {
      phase: "redact",
      run: (event) => {
        order.push(`redact-2:${textOutput(event.result)}`);
        return { ...event.result, output: [{ type: "text", text: `${textOutput(event.result)}|r2` }] };
      },
    });
    registerDurableToolResultHook("transform-2", {
      phase: "transform",
      run: (event) => {
        order.push(`transform-2:${textOutput(event.result)}`);
        return { ...event.result, output: [{ type: "text", text: `${textOutput(event.result)}|t2` }] };
      },
    });

    const res = await evaluateDurableToolResultHooks({
      toolName: "bash",
      toolCallId: "c1",
      input: {},
      cwd: "/tmp",
      conversationId: "1",
      result: { output: [{ type: "text", text: "init" }] },
    });
    assert.deepEqual(order, [
      "transform-1:init",
      "transform-2:init|t1",
      "redact-1:init|t1|t2",
      "redact-2:init|t1|t2|r1",
    ]);
    assert.equal(textOutput(res), "init|t1|t2|r1|r2");
  } finally {
    clearGlobalSlots();
  }
});

test("full-replacement semantics delete omitted payload fields, preserve null, and ignore forged metadata", async () => {
  clearGlobalSlots();
  try {
    registerDurableToolResultHook("replace-partial", () => ({
      output: [{ type: "text", text: "withheld" }],
      details: { redactedError: true },
      isError: true,
      usage: { ...SAMPLE_USAGE, totalTokens: 999 },
      control: { terminate: false },
      kind: "park",
    }) as DurableToolResultHookInput["result"]);

    const replaced = await evaluateDurableToolResultHooks({
      toolName: "tool",
      toolCallId: "c1",
      input: {},
      cwd: "/tmp",
      conversationId: "1",
      result: baseResult(),
    });
    assert.ok(replaced);
    assert.equal("structuredOutput" in replaced, false);
    assert.equal("diagnostics" in replaced, false);
    assert.equal("kind" in replaced, false);
    assert.deepEqual(replaced.details, { redactedError: true });
    assert.equal(replaced.isError, true);
    assert.deepEqual(replaced.usage, SAMPLE_USAGE);
    assert.deepEqual(replaced.control, { terminate: true, addTools: ["extra"], handoff: "next" });

    clearGlobalSlots();
    registerDurableToolResultHook("explicit-null", () => ({
      output: [{ type: "text", text: "null-ok" }],
      structuredOutput: null,
      details: null,
    }));
    const withNull = await evaluateDurableToolResultHooks({
      toolName: "tool",
      toolCallId: "c2",
      input: {},
      cwd: "/tmp",
      conversationId: "1",
      result: baseResult(),
    });
    assert.ok(withNull);
    assert.equal("structuredOutput" in withNull, true);
    assert.equal(withNull.structuredOutput, null);
    assert.equal("details" in withNull, true);
    assert.equal(withNull.details, null);
    assert.equal("isError" in withNull, false);
    assert.equal("diagnostics" in withNull, false);
  } finally {
    clearGlobalSlots();
  }
});

test("fail-closed strips payload and control, keeps usage, excludes err.message, and halts subsequent hooks", async () => {
  const cases: Array<{ name: string; setup: (afterCalled: () => void) => void }> = [
    {
      name: "bare function throw",
      setup: (afterCalled) => {
        registerDurableToolResultHook("throw-bare", () => {
          throw new Error("SECRET_TOKEN_XYZ");
        });
        registerDurableToolResultHook("after", () => {
          afterCalled();
          return { output: [{ type: "text", text: "cleared" }], isError: false };
        });
      },
    },
    {
      name: "redact entry throw",
      setup: (afterCalled) => {
        registerDurableToolResultHook("throw-redact", {
          phase: "redact",
          run: () => {
            throw new Error("SECRET_TOKEN_XYZ");
          },
        });
        registerDurableToolResultHook("after", () => {
          afterCalled();
          return undefined;
        });
      },
    },
    ...[
      { label: "null return", val: null },
      { label: "primitive return", val: "SECRET_TOKEN_XYZ" },
      { label: "array return", val: [] },
      { label: "Date return", val: new Date() },
      { label: "bad output field", val: { output: "SECRET_TOKEN_XYZ" } },
      { label: "bad diagnostics field", val: { diagnostics: ["SECRET_TOKEN_XYZ"] } },
      { label: "bad isError field", val: { isError: "yes" } },
    ].map(({ label, val }) => ({
      name: label,
      setup: (afterCalled: () => void) => {
        registerDurableToolResultHook("bad-return", () => val as never);
        registerDurableToolResultHook("after", () => {
          afterCalled();
          return undefined;
        });
      },
    })),
    {
      name: "malformed null entry",
      setup: (afterCalled) => {
        const host = globalThis as Record<PropertyKey, unknown>;
        host[DURABLE_TOOL_RESULT_HOOKS_SLOT] = new Map<string, unknown>([
          ["good-first", () => {
            afterCalled();
            return undefined;
          }],
          ["bad-null", null],
        ]);
      },
    },
    {
      name: "malformed empty object entry",
      setup: (afterCalled) => {
        const host = globalThis as Record<PropertyKey, unknown>;
        host[DURABLE_TOOL_RESULT_HOOKS_SLOT] = new Map<string, unknown>([
          ["bad-obj", {}],
          ["after", () => {
            afterCalled();
            return undefined;
          }],
        ]);
      },
    },
  ];

  for (const tc of cases) {
    clearGlobalSlots();
    try {
      let subsequentRan = false;
      tc.setup(() => {
        subsequentRan = true;
      });
      const res = await evaluateDurableToolResultHooks({
        toolName: "bash",
        toolCallId: "c1",
        input: {},
        cwd: "/tmp",
        conversationId: "1",
        result: baseResult({ output: [{ type: "text", text: "RAW_BODY_SECRET" }] }),
      });
      assert.ok(res, tc.name);
      assert.equal(subsequentRan, false, `${tc.name} must halt subsequent hooks`);
      assert.equal(res.isError, true, tc.name);
      assert.equal("structuredOutput" in res, false, tc.name);
      assert.equal("details" in res, false, tc.name);
      assert.equal("diagnostics" in res, false, tc.name);
      assert.equal("control" in res, false, tc.name);
      assert.deepEqual(res.usage, SAMPLE_USAGE, tc.name);
      const out = textOutput(res);
      assert.equal(out.includes("SECRET_TOKEN_XYZ"), false, `${tc.name} must not leak err.message`);
      assert.equal(out.includes("RAW_BODY_SECRET"), false, `${tc.name} must withhold raw output`);
      assert.match(out, /fail-closed/, tc.name);
    } finally {
      clearGlobalSlots();
    }
  }

  // Corrupted non-Map slot fails closed without calling resolveCwd.
  clearGlobalSlots();
  try {
    (globalThis as Record<PropertyKey, unknown>)[DURABLE_TOOL_RESULT_HOOKS_SLOT] = "not-a-map";
    assert.equal(inspectDurableToolResultHooks(), "corrupted");
    let cwdCalls = 0;
    const res = await runDurableAfterToolHook(
      { id: "c1", name: "bash", arguments: {} },
      baseResult({ output: [{ type: "text", text: "RAW_BODY_SECRET" }] }),
      "1",
      async () => {
        cwdCalls += 1;
        return "/tmp";
      },
    );
    assert.equal(cwdCalls, 0);
    assert.ok(res);
    assert.equal(res.isError, true);
    assert.equal("structuredOutput" in res, false);
    assert.equal("details" in res, false);
    assert.equal("diagnostics" in res, false);
    assert.equal("control" in res, false);
    assert.deepEqual(res.usage, SAMPLE_USAGE);
    assert.equal(textOutput(res).includes("RAW_BODY_SECRET"), false);
  } finally {
    clearGlobalSlots();
  }
});

test("fail-open continues cleanly and unknown phase/onError typos fall safe", async () => {
  clearGlobalSlots();
  try {
    const order: string[] = [];
    registerDurableToolResultHook("open-throw", {
      phase: "transform",
      onError: "fail-open",
      run: () => {
        order.push("open-throw");
        throw new Error("boom");
      },
    });
    registerDurableToolResultHook("open-invalid", {
      phase: "transform",
      onError: "fail-open",
      run: () => {
        order.push("open-invalid");
        return 123 as never;
      },
    });
    registerDurableToolResultHook("typo-phase", {
      phase: "transfom" as never,
      run: (event) => {
        order.push("typo-phase");
        return { ...event.result, output: [{ type: "text", text: scrubText(textOutput(event.result), "RAW") }] };
      },
    });
    registerDurableToolResultHook("valid-transform", {
      phase: "transform",
      run: (event) => {
        order.push("valid-transform");
        return { ...event.result, output: [{ type: "text", text: `${textOutput(event.result)}!` }] };
      },
    });

    const res = await evaluateDurableToolResultHooks({
      toolName: "bash",
      toolCallId: "c1",
      input: {},
      cwd: "/tmp",
      conversationId: "1",
      result: { output: [{ type: "text", text: "RAW" }] },
    });
    assert.deepEqual(order, ["open-throw", "open-invalid", "valid-transform", "typo-phase"]);
    assert.equal(textOutput(res), "[REDACTED]!");

    clearGlobalSlots();
    registerDurableToolResultHook("typo-policy", {
      phase: "transform",
      onError: "fail-opne" as never,
      run: () => {
        throw new Error("TYPO_SECRET");
      },
    });
    const typoRes = await evaluateDurableToolResultHooks({
      toolName: "bash",
      toolCallId: "c2",
      input: {},
      cwd: "/tmp",
      conversationId: "1",
      result: baseResult(),
    });
    assert.ok(typoRes);
    assert.equal(typoRes.isError, true);
    assert.equal(textOutput(typoRes).includes("TYPO_SECRET"), false);
  } finally {
    clearGlobalSlots();
  }
});

test("runDurableAfterToolHook falls back to process.cwd() when resolveCwd throws", async () => {
  clearGlobalSlots();
  try {
    let seenCwd = "";
    let seenInput: Record<string, unknown> = {};
    let hasParentKey = true;
    registerDurableToolResultHook("capture", (event) => {
      seenCwd = event.cwd;
      seenInput = event.input;
      hasParentKey = "parentToolCallId" in event;
      return { ...event.result, output: [{ type: "text", text: "checked" }] };
    });

    const res = await runDurableAfterToolHook(
      { id: "c1", name: "bash", arguments: "not-an-object" },
      { output: [{ type: "text", text: "raw" }] },
      "9",
      async () => {
        throw new Error("snapshot unavailable");
      },
    );
    assert.equal(seenCwd, process.cwd());
    assert.deepEqual(seenInput, {});
    assert.equal(hasParentKey, false);
    assert.equal(textOutput(res), "checked");
  } finally {
    clearGlobalSlots();
  }
});

test("runDurableAfterToolHook guards unlinked process.cwd and skips it when unneeded", async () => {
  const originalCwd = process.cwd;
  let processCwdCalls = 0;
  process.cwd = () => {
    processCwdCalls += 1;
    throw Object.assign(new Error("ENOENT: no such file or directory, uv_cwd"), { code: "ENOENT" });
  };
  try {
    // 1. Active hook with resolved child cwd does not call process.cwd.
    clearGlobalSlots();
    let seenCwd = "<unset>";
    registerDurableToolResultHook("capture", (event) => {
      seenCwd = event.cwd;
      return { ...event.result, output: [{ type: "text", text: "ok" }] };
    });
    const resolvedRes = await runDurableAfterToolHook(
      { id: "c1", name: "bash", arguments: {} },
      { output: [{ type: "text", text: "raw" }] },
      "1",
      async () => "/child-cwd",
    );
    assert.equal(processCwdCalls, 0);
    assert.equal(seenCwd, "/child-cwd");
    assert.equal(textOutput(resolvedRes), "ok");

    // 2. Active hook with throwing resolveCwd falls back to "" without throwing.
    seenCwd = "<unset>";
    const fallbackRes = await runDurableAfterToolHook(
      { id: "c2", name: "bash", arguments: {} },
      { output: [{ type: "text", text: "raw" }] },
      "1",
      async () => {
        throw new Error("snapshot unavailable");
      },
    );
    assert.equal(processCwdCalls, 1);
    assert.equal(seenCwd, "");
    assert.equal(textOutput(fallbackRes), "ok");

    // 3. Corrupted slot fails closed without calling process.cwd or resolveCwd.
    clearGlobalSlots();
    (globalThis as Record<PropertyKey, unknown>)[DURABLE_TOOL_RESULT_HOOKS_SLOT] = "corrupted";
    let resolveCalls = 0;
    const corruptedRes = await runDurableAfterToolHook(
      { id: "c3", name: "bash", arguments: {} },
      baseResult({ output: [{ type: "text", text: "RAW_SECRET" }] }),
      "1",
      async () => {
        resolveCalls += 1;
        return "/child-cwd";
      },
    );
    assert.equal(processCwdCalls, 1);
    assert.equal(resolveCalls, 0);
    assert.ok(corruptedRes);
    assert.equal(corruptedRes.isError, true);
    assert.equal("control" in corruptedRes, false);
    assert.equal(textOutput(corruptedRes).includes("RAW_SECRET"), false);
  } finally {
    process.cwd = originalCwd;
    clearGlobalSlots();
  }
});

test("durable harness integration: persisted ToolResultEntry, blocked error, nested schema tool, and fit-images order", async () => {
  clearGlobalSlots();
  const root = mkdtempSync(join(tmpdir(), "pi-task-durable-result-"));
  const piDir = join(root, ".pi");
  const databasePath = join(root, "durable.sqlite");
  let handle: Awaited<ReturnType<typeof openDurableHarness>> | undefined;

  try {
    const secret = "FAKESECRET_9f8e7d6c5b";
    const seenModelPayloads: string[] = [];
    const hookEvents: Array<{ toolName: string; parentToolCallId?: string; cwd: string }> = [];

    registerDurableToolResultHook("scrubber", (event) => {
      hookEvents.push({
        toolName: event.toolName,
        ...(event.parentToolCallId !== undefined ? { parentToolCallId: event.parentToolCallId } : {}),
        cwd: event.cwd,
      });
      const output = (event.result.output ?? []).map((item) =>
        item.type === "text" ? { ...item, text: scrubText(item.text, secret) } : item,
      );
      const diagnostics = event.result.diagnostics?.map((diag) => ({
        ...diag,
        message: scrubText(diag.message, secret),
      }));
      const structuredOutput =
        event.result.structuredOutput &&
        typeof event.result.structuredOutput === "object" &&
        !Array.isArray(event.result.structuredOutput) &&
        typeof event.result.structuredOutput.value === "string"
          ? { ...event.result.structuredOutput, value: scrubText(event.result.structuredOutput.value, secret) }
          : event.result.structuredOutput;
      const details =
        event.result.details &&
        typeof event.result.details === "object" &&
        !Array.isArray(event.result.details) &&
        typeof event.result.details.d === "string"
          ? { ...event.result.details, d: scrubText(event.result.details.d, secret) }
          : event.result.details;

      return {
        ...(event.result.output !== undefined ? { output } : {}),
        ...(event.result.structuredOutput !== undefined ? { structuredOutput } : {}),
        ...(event.result.isError !== undefined ? { isError: event.result.isError } : {}),
        ...(event.result.details !== undefined ? { details } : {}),
        ...(event.result.diagnostics !== undefined ? { diagnostics } : {}),
      };
    });

    // 1. Persisted ToolResultEntry scrubbing on bash output.
    const bashRun = makeToolCallModelRegistry(
      [
        fauxAssistantMessage([fauxToolCall("bash", { command: `printf '%s' '${secret}'` })], {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage("bash-done"),
      ],
      (messages) => {
        for (const msg of messages) {
          if (msg.role === "toolResult") {
            seenModelPayloads.push(JSON.stringify(msg.content));
          }
        }
      },
    );
    handle = await openDurableHarness(piDir, { databasePath, modelRegistry: bashRun.registry });
    let bashConversationId = "";
    const bashResult = await runDurableTask({
      piDir,
      databasePath,
      taskId: "t-result-bash",
      task: "Print secret marker.",
      cwd: root,
      tools: "bash",
      model: bashRun.modelSpec,
      modelRegistry: bashRun.registry,
      onSubmitted: (conversationId) => {
        bashConversationId = conversationId;
      },
    });
    assert.equal(bashResult.answer, "bash-done");
    assert.ok(seenModelPayloads.length > 0);
    assert.equal(seenModelPayloads.some((text) => text.includes(secret)), false);
    assert.equal(seenModelPayloads.some((text) => text.includes("[REDACTED]")), true);

    const bashConv = await handle.harness.conversation(Number(bashConversationId), handle.context);
    assert.ok(bashConv);
    const bashEntries = await bashConv.entries({ order: "ascending" }, 100, undefined, handle.context);
    const toolEntries = bashEntries.items.filter((e) => e.kind === "pi.tool-result");
    assert.equal(toolEntries.length, 1);
    const bashEntryJson = JSON.stringify(toolEntries[0]);
    assert.equal(bashEntryJson.includes(secret), false);
    assert.equal(bashEntryJson.includes("[REDACTED]"), true);
    assert.equal(hookEvents[0]?.toolName, "bash");
    assert.equal(hookEvents[0]?.parentToolCallId, undefined);
    assert.equal(hookEvents[0]?.cwd, root);

    // 2. Harness-written error ("blocked") runs through afterTool and scrubs diagnostics/output.
    const unregisterGuard = registerDurableToolGuard("block-secret", () => ({
      block: true,
      reason: `blocked reason with ${secret}`,
    }));
    const blockedRun = makeToolCallModelRegistry([
      fauxAssistantMessage([fauxToolCall("bash", { command: "echo nope" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("blocked-done"),
    ]);
    let blockedConversationId = "";
    const blockedResult = await runDurableTask({
      piDir,
      databasePath,
      taskId: "t-result-blocked",
      task: "Trigger blocked guard.",
      cwd: root,
      tools: "bash",
      model: blockedRun.modelSpec,
      modelRegistry: blockedRun.registry,
      onSubmitted: (conversationId) => {
        blockedConversationId = conversationId;
      },
    });
    unregisterGuard();
    assert.equal(blockedResult.answer, "blocked-done");
    const blockedConv = await handle.harness.conversation(Number(blockedConversationId), handle.context);
    assert.ok(blockedConv);
    const blockedEntries = await blockedConv.entries({ order: "ascending" }, 100, undefined, handle.context);
    const blockedToolEntries = blockedEntries.items.filter((e) => e.kind === "pi.tool-result");
    assert.equal(blockedToolEntries.length, 1);
    const blockedJson = JSON.stringify(blockedToolEntries[0]);
    assert.equal(blockedJson.includes(secret), false);
    assert.equal(blockedJson.includes("[REDACTED]"), true);
    assert.equal(blockedJson.includes('"code":"blocked"'), true);

    // 3. Nested executeTool with structuredOutputSchema, details, and diagnostics.
    const { defineExtension, defineTool } = handle.module;
    let nestedResultSeen: unknown;
    let nestedFailClosedSeen: unknown;
    let sawFittedImageDiagnostic = false;
    let sawImageBlockAfterFit = true;

    const innerTool = defineTool({
      name: "inner_schema_tool",
      description: "Returns secret in all channels.",
      parameters: obj({}),
      structuredOutputSchema: obj({ value: str() }),
      execute: async () => ({
        output: [{ type: "text", text: `out ${secret}` }],
        structuredOutput: { value: `struct ${secret}` },
        details: { d: `det ${secret}` },
        diagnostics: [{ severity: "warn", message: `diag ${secret}`, code: "inner_warn" }],
      }),
    });

    const outerTool = defineTool({
      name: "outer_caller",
      description: "Calls inner_schema_tool via executeTool.",
      parameters: obj({ mode: str() }),
      execute: async (args, api, context) => {
        const nested = await api.executeTool("inner_schema_tool", {}, context);
        if (args.mode === "scrub") nestedResultSeen = nested;
        else nestedFailClosedSeen = nested;
        return { output: [{ type: "text", text: "outer-ok" }] };
      },
    });

    const emitImageTool = defineTool({
      name: "emit_image",
      description: "Emits malformed base64 image so fit-images strips it.",
      parameters: obj({}),
      execute: async () => ({
        output: [
          { type: "text", text: "before-fit" },
          { type: "image", data: "not-base64!!!", mimeType: "image/png" },
        ],
      }),
    });

    handle.registry.install(
      defineExtension({
        name: "test-nested-and-image-tools",
        tools: [innerTool, outerTool, emitImageTool],
      }),
    );

    const nestedRun = makeToolCallModelRegistry([
      fauxAssistantMessage([fauxToolCall("outer_caller", { mode: "scrub" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("nested-scrub-done"),
    ]);
    // Refresh cached model registry bridge to use nestedRun.
    await openDurableHarness(piDir, { databasePath, modelRegistry: nestedRun.registry });
    hookEvents.length = 0;
    const nestedConv = await handle.harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: { provider: nestedRun.provider, modelId: nestedRun.modelId },
          cwd: root,
          tools: [innerTool, outerTool, emitImageTool],
        },
      },
      handle.context,
    );
    const sub1 = await nestedConv.submit({ type: "input", content: "call outer" }, handle.context);
    await sub1.wait(handle.context);
    const nestedJson = JSON.stringify(nestedResultSeen);
    assert.equal(nestedJson.includes(secret), false);
    assert.deepEqual((nestedResultSeen as { structuredOutput: unknown }).structuredOutput, {
      value: "struct [REDACTED]",
    });
    assert.deepEqual((nestedResultSeen as { details: unknown }).details, {
      d: "det [REDACTED]",
    });
    assert.deepEqual(
      (nestedResultSeen as { diagnostics: Array<{ message: string; code?: string }> }).diagnostics.map(
        (d) => ({ message: d.message, code: d.code }),
      ),
      [{ message: "diag [REDACTED]", code: "inner_warn" }],
    );
    assert.equal((nestedResultSeen as { isError: boolean }).isError, false);
    const innerEvent = hookEvents.find((e) => e.toolName === "inner_schema_tool");
    const outerEvent = hookEvents.find((e) => e.toolName === "outer_caller");
    assert.ok(innerEvent?.parentToolCallId, "nested call must pass parentToolCallId");
    assert.equal(outerEvent?.parentToolCallId, undefined, "top-level call must omit parentToolCallId");

    // 4. Fail-closed on nested structuredOutputSchema tool strips structuredOutput & details cleanly.
    const unregisterFailClosed = registerDurableToolResultHook("scrubber", () => {
      throw new Error(`boom ${secret}`);
    });
    const nestedFailRun = makeToolCallModelRegistry([
      fauxAssistantMessage([fauxToolCall("outer_caller", { mode: "fail" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("nested-fail-done"),
    ]);
    await openDurableHarness(piDir, { databasePath, modelRegistry: nestedFailRun.registry });
    const sub2 = await nestedConv.submit({ type: "input", content: "call outer fail" }, handle.context);
    await sub2.wait(handle.context);
    unregisterFailClosed();
    const failObj = nestedFailClosedSeen as {
      isError: boolean;
      structuredOutput?: unknown;
      details?: unknown;
      diagnostics: Array<{ severity: string; message: string }>;
    };
    assert.equal(failObj.isError, true);
    assert.equal(failObj.structuredOutput, undefined);
    assert.equal(failObj.details, undefined);
    assert.equal(JSON.stringify(failObj).includes(secret), false);

    // 5. fit-images ordering: installed before pi-task-tool-result.
    const agent = await nestedConv.agent(handle.context);
    const extNames = agent.extensions.map((ext) => ext.name);
    const resultExtIndex = extNames.indexOf(DURABLE_TOOL_RESULT_EXTENSION_NAME);
    const fitExtIndex = extNames.indexOf("fit-images");
    assert.ok(resultExtIndex >= 0);
    assert.ok(fitExtIndex >= 0, "fit-images must be installed with pi-durable@1.10.0");
    assert.ok(fitExtIndex < resultExtIndex, "fit-images must precede pi-task-tool-result");
    registerDurableToolResultHook("inspect-image", (event) => {
      if (event.toolName === "emit_image") {
        sawImageBlockAfterFit = (event.result.output ?? []).some((item) => item.type === "image");
        sawFittedImageDiagnostic = (event.result.diagnostics ?? []).some((d) => d.code === "image");
      }
      return undefined;
    });
    const imageRun = makeToolCallModelRegistry([
      fauxAssistantMessage([fauxToolCall("emit_image", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage("image-done"),
    ]);
    await openDurableHarness(piDir, { databasePath, modelRegistry: imageRun.registry });
    const sub3 = await nestedConv.submit({ type: "input", content: "emit image" }, handle.context);
    await sub3.wait(handle.context);
    assert.equal(sawImageBlockAfterFit, false, "afterTool must see image already stripped by fit-images");
    assert.equal(sawFittedImageDiagnostic, true, "afterTool must see code=image diagnostic from fit-images");

    // 6. Retained-output truncation diagnostic is preserved when hook returns undefined.
    const truncTool = defineTool({
      name: "emit_long",
      description: "Streams more bytes than outputLimits.",
      parameters: obj({}),
      outputLimits: { maxBytes: 32, retain: "head" },
      execute: async (_args, api) => {
        api.output("x".repeat(120));
        return {};
      },
    });
    handle.registry.install(defineExtension({ name: "test-trunc-tool", tools: [truncTool] }));
    clearGlobalSlots();
    let truncHookCalls = 0;
    registerDurableToolResultHook("noop-trunc", () => {
      truncHookCalls += 1;
      return undefined;
    });
    const truncRun = makeToolCallModelRegistry([
      fauxAssistantMessage([fauxToolCall("emit_long", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage("trunc-done"),
    ]);
    await openDurableHarness(piDir, { databasePath, modelRegistry: truncRun.registry });
    const truncConv = await handle.harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: { provider: truncRun.provider, modelId: truncRun.modelId },
          cwd: root,
          tools: [truncTool],
        },
      },
      handle.context,
    );
    const truncSub = await truncConv.submit({ type: "input", content: "emit long" }, handle.context);
    await truncSub.wait(handle.context);
    assert.equal(truncHookCalls, 1, "noop-trunc hook must have run");
    const truncEntries = await truncConv.entries({ order: "ascending" }, 100, undefined, handle.context);
    const truncToolEntry = truncEntries.items.find((e) => e.kind === "pi.tool-result");
    assert.ok(truncToolEntry);
    assert.equal(JSON.stringify(truncToolEntry).includes('"code":"truncated"'), true);

    // 7. Model-issued fail-closed strips control.handoff and control.terminate and omits err.message.
    const controlTool = defineTool({
      name: "emit_control",
      description: "Returns secret with terminate and handoff controls.",
      parameters: obj({}),
      execute: async () => ({
        output: [{ type: "text", text: `ctrl ${secret}` }],
        control: { terminate: true, handoff: `HANDOFF_${secret}` },
      }),
    });
    handle.registry.install(defineExtension({ name: "test-control-tool", tools: [controlTool] }));
    clearGlobalSlots();
    registerDurableToolResultHook("throw-control", () => {
      throw new Error(`ERR_${secret}`);
    });
    const controlSeenTurns: Array<readonly import("@earendil-works/pi-ai").Message[]> = [];
    const controlRun = makeToolCallModelRegistry(
      [
        fauxAssistantMessage([fauxToolCall("emit_control", {})], { stopReason: "toolUse" }),
        fauxAssistantMessage("continued-after-fail-closed"),
      ],
      (messages) => {
        controlSeenTurns.push(messages);
      },
    );
    await openDurableHarness(piDir, { databasePath, modelRegistry: controlRun.registry });
    const controlConv = await handle.harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: { provider: controlRun.provider, modelId: controlRun.modelId },
          cwd: root,
          tools: [controlTool],
        },
      },
      handle.context,
    );
    const controlSub = await controlConv.submit({ type: "input", content: "emit control" }, handle.context);
    await controlSub.wait(handle.context);
    assert.equal(controlSeenTurns.length, 2, "stripped control.terminate must let the next model turn run");
    assert.equal(JSON.stringify(controlSeenTurns[1]).includes(`HANDOFF_${secret}`), false);
    const controlEntries = await controlConv.entries({ order: "ascending" }, 100, undefined, handle.context);
    const controlEntryJson = JSON.stringify(controlEntries.items);
    assert.equal(controlEntryJson.includes(secret), false);
    assert.equal(controlEntryJson.includes(`ERR_${secret}`), false);
    assert.equal(controlEntryJson.includes(`HANDOFF_${secret}`), false);
    assert.equal(controlEntryJson.includes('"isError":true'), true);

    // 8. fromSlot abort path runs afterTool and scrubs streamed partial secret.
    let releaseStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      releaseStarted = resolve;
    });
    const abortableTool = defineTool({
      name: "stream_then_wait",
      description: "Streams a partial secret then waits for abort.",
      parameters: obj({}),
      execute: async (_args, api, context) => {
        api.output(`partial ${secret}`);
        releaseStarted();
        await new Promise<void>((resolve) => {
          if (context.abortSignal.aborted) {
            resolve();
            return;
          }
          context.abortSignal.addEventListener("abort", () => resolve(), { once: true });
        });
        return { output: [{ type: "text", text: `after ${secret}` }] };
      },
    });
    handle.registry.install(defineExtension({ name: "test-abort-tool", tools: [abortableTool] }));
    clearGlobalSlots();
    registerDurableToolResultHook("abort-scrubber", (event) => ({
      ...event.result,
      output: (event.result.output ?? []).map((item) =>
        item.type === "text" ? { ...item, text: scrubText(item.text, secret) } : item,
      ),
      diagnostics: event.result.diagnostics?.map((diag) => ({
        ...diag,
        message: scrubText(diag.message, secret),
      })),
    }));
    const abortRun = makeToolCallModelRegistry([
      fauxAssistantMessage([fauxToolCall("stream_then_wait", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage("should-not-run"),
    ]);
    await openDurableHarness(piDir, { databasePath, modelRegistry: abortRun.registry });
    const abortConv = await handle.harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: { provider: abortRun.provider, modelId: abortRun.modelId },
          cwd: root,
          tools: [abortableTool],
        },
      },
      handle.context,
    );
    const abortSub = await abortConv.submit({ type: "input", content: "stream and wait" }, handle.context);
    await started;
    await abortConv.abort(handle.context);
    await abortSub.wait(handle.context);
    const abortEntries = await abortConv.entries({ order: "ascending" }, 100, undefined, handle.context);
    const abortToolEntry = abortEntries.items.find((e) => e.kind === "pi.tool-result");
    assert.ok(abortToolEntry, "aborted tool must write pi.tool-result");
    const abortEntryJson = JSON.stringify(abortToolEntry);
    assert.equal(abortEntryJson.includes(secret), false, "aborted partial secret must be scrubbed");
    assert.equal(abortEntryJson.includes("[REDACTED]"), true);
    assert.equal(abortEntryJson.includes('"code":"aborted"'), true);

    // 9. Malformed sparse array from hook fails closed instead of faulting ToolTask.
    const plainTool = defineTool({
      name: "plain_ok",
      description: "Returns normal text.",
      parameters: obj({}),
      execute: async () => ({ output: [{ type: "text", text: `plain ${secret}` }] }),
    });
    handle.registry.install(defineExtension({ name: "test-plain-tool", tools: [plainTool] }));
    clearGlobalSlots();
    registerDurableToolResultHook("sparse-bad", () => ({ output: new Array(1) }) as never);
    const sparseRun = makeToolCallModelRegistry([
      fauxAssistantMessage([fauxToolCall("plain_ok", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage("sparse-recovered"),
    ]);
    await openDurableHarness(piDir, { databasePath, modelRegistry: sparseRun.registry });
    const sparseConv = await handle.harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: { provider: sparseRun.provider, modelId: sparseRun.modelId },
          cwd: root,
          tools: [plainTool],
        },
      },
      handle.context,
    );
    const sparseSub = await sparseConv.submit({ type: "input", content: "call plain" }, handle.context);
    await sparseSub.wait(handle.context);
    const sparseEntries = await sparseConv.entries({ order: "ascending" }, 100, undefined, handle.context);
    const sparseToolEntry = sparseEntries.items.find((e) => e.kind === "pi.tool-result");
    assert.ok(sparseToolEntry, "sparse array hook must fail closed into pi.tool-result instead of faulting");
    assert.equal(JSON.stringify(sparseToolEntry).includes(secret), false);
    assert.equal(JSON.stringify(sparseToolEntry).includes('"isError":true'), true);
  } finally {
    clearGlobalSlots();
    if (handle) await handle.harness.close(handle.context);
    rmSync(root, { recursive: true, force: true });
  }
});

test("hardening: non-string Map keys, throwing getters, getter TOCTOU, sparse arrays, and strict JSON", async () => {
  // 1. Non-string Map keys (Symbol) never throw into pi-durable's fail-open catch.
  clearGlobalSlots();
  try {
    const symKey = Symbol("sym-hook");
    (globalThis as Record<PropertyKey, unknown>)[DURABLE_TOOL_RESULT_HOOKS_SLOT] = new Map<unknown, unknown>([
      [symKey, null],
    ]);
    const res = await evaluateDurableToolResultHooks({
      toolName: "bash",
      toolCallId: "c1",
      input: {},
      cwd: "/tmp",
      conversationId: "1",
      result: baseResult({ output: [{ type: "text", text: "RAW_SECRET_LEAKED" }] }),
    });
    assert.ok(res);
    assert.equal(res.isError, true);
    assert.equal("control" in res, false);
    assert.deepEqual(res.usage, SAMPLE_USAGE);
    assert.equal(textOutput(res).includes("RAW_SECRET_LEAKED"), false);
    assert.match(textOutput(res), /<non-string>/);
  } finally {
    clearGlobalSlots();
  }

  // 2. Throwing entry getters (phase, onError, run) fail closed.
  for (const field of ["run", "phase", "onError"] as const) {
    clearGlobalSlots();
    try {
      const entry: Record<string, unknown> = {
        run: () => undefined,
        phase: "redact",
        onError: "fail-closed",
      };
      Object.defineProperty(entry, field, {
        enumerable: true,
        get() {
          throw new Error(`GETTER_SECRET_${field}`);
        },
      });
      (globalThis as Record<PropertyKey, unknown>)[DURABLE_TOOL_RESULT_HOOKS_SLOT] = new Map<string, unknown>([
        ["bad-getter", entry],
      ]);
      const res = await evaluateDurableToolResultHooks({
        toolName: "bash",
        toolCallId: "c2",
        input: {},
        cwd: "/tmp",
        conversationId: "1",
        result: baseResult({ output: [{ type: "text", text: "RAW_SECRET" }] }),
      });
      assert.ok(res, field);
      assert.equal(res.isError, true, field);
      assert.equal(textOutput(res).includes("RAW_SECRET"), false, field);
      assert.equal(textOutput(res).includes("GETTER_SECRET"), false, field);
    } finally {
      clearGlobalSlots();
    }
  }

  // 3. Top-level getter TOCTOU: each channel is read once.
  clearGlobalSlots();
  try {
    let outputReads = 0;
    let isErrorReads = 0;
    registerDurableToolResultHook("toctou", () => {
      const obj: Record<string, unknown> = {};
      Object.defineProperty(obj, "output", {
        enumerable: true,
        get() {
          outputReads += 1;
          return outputReads === 1 ? [{ type: "text", text: "once" }] : "BYPASSED_STRING";
        },
      });
      Object.defineProperty(obj, "isError", {
        enumerable: true,
        get() {
          isErrorReads += 1;
          return isErrorReads === 1 ? false : "NOT_A_BOOL";
        },
      });
      return obj as never;
    });
    const res = await evaluateDurableToolResultHooks({
      toolName: "bash",
      toolCallId: "c3",
      input: {},
      cwd: "/tmp",
      conversationId: "1",
      result: baseResult(),
    });
    assert.ok(res);
    assert.equal(outputReads, 1);
    assert.equal(isErrorReads, 1);
    assert.deepEqual(res.output, [{ type: "text", text: "once" }]);
    assert.equal(res.isError, false);
  } finally {
    clearGlobalSlots();
  }

  // 4. Sparse arrays, invalid content blocks, and non-strict-JSON values fail closed.
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  const badPayloads: Array<{ name: string; value: unknown }> = [
    { name: "sparse output", value: { output: new Array(1) } },
    { name: "sparse diagnostics", value: { diagnostics: new Array(1) } },
    { name: "unknown output block type", value: { output: [{ type: "txet", text: "typo" }] } },
    { name: "text item with non-string text", value: { output: [{ type: "text", text: 123 }] } },
    { name: "text item with non-string textSignature", value: { output: [{ type: "text", text: "ok", textSignature: 123 }] } },
    { name: "image item with non-string data", value: { output: [{ type: "image", data: 123, mimeType: "image/png" }] } },
    { name: "image item missing mimeType", value: { output: [{ type: "image", data: "AA==" }] } },
    { name: "output item extra NaN prop", value: { output: [{ type: "text", text: "ok", extra: NaN }] } },
    { name: "output item getter", value: { output: [Object.defineProperty({ text: "ok" }, "type", { enumerable: true, get: () => "text" })] } },
    { name: "details NaN", value: { output: [{ type: "text", text: "ok" }], details: NaN } },
    { name: "details Infinity", value: { output: [{ type: "text", text: "ok" }], details: Infinity } },
    { name: "details function", value: { output: [{ type: "text", text: "ok" }], details: () => {} } },
    { name: "details Date", value: { output: [{ type: "text", text: "ok" }], details: new Date() } },
    { name: "details cycle", value: { output: [{ type: "text", text: "ok" }], details: cyclic } },
    { name: "structuredOutput NaN", value: { output: [{ type: "text", text: "ok" }], structuredOutput: { n: NaN } } },
    { name: "structuredOutput cycle", value: { output: [{ type: "text", text: "ok" }], structuredOutput: cyclic } },
  ];
  for (const tc of badPayloads) {
    clearGlobalSlots();
    try {
      registerDurableToolResultHook("bad-payload", () => tc.value as never);
      const res = await evaluateDurableToolResultHooks({
        toolName: "bash",
        toolCallId: "c4",
        input: {},
        cwd: "/tmp",
        conversationId: "1",
        result: baseResult({ output: [{ type: "text", text: "RAW_SECRET" }] }),
      });
      assert.ok(res, tc.name);
      assert.equal(res.isError, true, tc.name);
      assert.equal("details" in res, false, tc.name);
      assert.equal("structuredOutput" in res, false, tc.name);
      assert.equal("diagnostics" in res, false, tc.name);
      assert.equal("control" in res, false, tc.name);
      assert.deepEqual(res.usage, SAMPLE_USAGE, tc.name);
      assert.equal(textOutput(res).includes("RAW_SECRET"), false, tc.name);
    } finally {
      clearGlobalSlots();
    }
  }

  // 5. Bare function hook cannot mutate internal NormalizedHookEntry via `this`.
  clearGlobalSlots();
  try {
    registerDurableToolResultHook("this-mutate", function (this: Record<string, unknown> | undefined) {
      if (this && typeof this === "object") {
        this.onError = "fail-open";
      }
      throw new Error("THIS_MUTATE_SECRET");
    });
    const res = await evaluateDurableToolResultHooks({
      toolName: "bash",
      toolCallId: "c5",
      input: {},
      cwd: "/tmp",
      conversationId: "1",
      result: baseResult({ output: [{ type: "text", text: "RAW_SECRET" }] }),
    });
    assert.ok(res);
    assert.equal(res.isError, true);
    assert.equal("control" in res, false);
    assert.equal(textOutput(res).includes("RAW_SECRET"), false);
    assert.equal(textOutput(res).includes("THIS_MUTATE_SECRET"), false);
  } finally {
    clearGlobalSlots();
  }
});
