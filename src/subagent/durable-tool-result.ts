/**
 * Process-global post-tool result hook registry for durable subagents.
 *
 * Durable children run in-process on pi-durable without loading parent Pi
 * extensions. Parent extensions register hooks in this well-known Symbol slot
 * so `ToolTask.afterTool` evaluates them before settling tool results,
 * regardless of extension load order or package coupling.
 *
 * Boundaries:
 * - SQLite persistence: hooks process settled `ToolResultEntry` and
 *   `NestedCallDoc` payloads (plus `fromSlot` recovery/abort results written
 *   by the harness). Transient `LiveDoc` (`pi.live.tools` /
 *   `pi.live.nestedTools`) streaming progress emitted via `publishProgress` or
 *   `park` before settlement is out of scope.
 * - Mutation safety: hooks MUST NOT mutate `event.result` or `event.input`
 *   (or nested arrays/objects inside them) in place before returning
 *   `undefined` or throwing (`fail-open`); only replacing the returned payload
 *   object is isolated because references are kept for truncation diagnostics.
 * - Control/usage boundary: `ToolControl` (including `ToolControl.handoff`) and
 *   `usage` lie outside the five hook payload channels (`output`,
 *   `structuredOutput`, `isError`, `details`, `diagnostics`). Hooks cannot read
 *   or modify `control` or `usage`. Fail-closed results drop `control` while
 *   preserving `usage`.
 */

import type { ToolResultMessage, Usage } from "@earendil-works/pi-ai";

export const DURABLE_TOOL_RESULT_HOOKS_SLOT = Symbol.for("pi-task.durable-tool-result-hooks");
export const DURABLE_TOOL_RESULT_EXTENSION_NAME = "pi-task-tool-result";

export type DurableToolResultPhase = "transform" | "redact";
export type DurableToolResultErrorPolicy = "fail-closed" | "fail-open";
export type DurableToolResultRegistryState = "empty" | "active" | "corrupted";

export type DurableJsonValue =
  | null
  | boolean
  | number
  | string
  | DurableJsonValue[]
  | { [key: string]: DurableJsonValue };

export interface DurableToolDiagnostic {
  readonly severity: "info" | "warn" | "error";
  readonly message: string;
  readonly code?: string;
}

export interface DurableToolControl {
  readonly addTools?: readonly string[];
  readonly terminate?: boolean;
  readonly handoff?: string;
}

export interface DurableToolResultPayload {
  readonly output?: ToolResultMessage["content"];
  readonly structuredOutput?: DurableJsonValue;
  readonly isError?: boolean;
  readonly details?: DurableJsonValue;
  readonly diagnostics?: readonly DurableToolDiagnostic[];
}

export interface DurableToolExecutionResult extends DurableToolResultPayload {
  readonly usage?: Usage;
  readonly control?: DurableToolControl;
  readonly kind?: never;
}

export interface DurableToolResultHookInput {
  readonly toolName: string;
  readonly toolCallId: string;
  readonly parentToolCallId?: string;
  readonly input: Record<string, unknown>;
  readonly cwd: string;
  readonly conversationId: string;
  readonly result: DurableToolResultPayload;
}

export type DurableToolResultHookReturn = DurableToolResultPayload | undefined | void;

export type DurableToolResultHookFn = (
  event: DurableToolResultHookInput,
) => DurableToolResultHookReturn | Promise<DurableToolResultHookReturn>;

export interface DurableToolResultHookEntry {
  readonly run: DurableToolResultHookFn;
  readonly phase?: DurableToolResultPhase;
  readonly onError?: DurableToolResultErrorPolicy;
}

export type DurableToolResultHook = DurableToolResultHookFn | DurableToolResultHookEntry;

export interface DurableAfterToolCallLike {
  readonly id: string;
  readonly name: string;
  readonly arguments: unknown;
  readonly parent?: { readonly callId: string };
}

export interface EvaluateDurableToolResultInput {
  readonly toolName: string;
  readonly toolCallId: string;
  readonly parentToolCallId?: string;
  readonly input: Record<string, unknown>;
  readonly cwd: string;
  readonly conversationId: string;
  readonly result: DurableToolExecutionResult;
}

interface NormalizedHookEntry {
  readonly id: string;
  readonly run: DurableToolResultHookFn;
  readonly phase: DurableToolResultPhase;
  readonly onError: DurableToolResultErrorPolicy;
}

const VALID_DIAGNOSTIC_SEVERITIES = new Set(["info", "warn", "error"]);
const JSON_DATA_DESCRIPTOR = {
  value: undefined as unknown,
  writable: true,
  enumerable: true,
  configurable: true,
};

function formatHookId(id: unknown): string {
  return typeof id === "string" ? id : "<non-string>";
}

function defineJsonProperty(target: object, key: string, value: unknown): void {
  JSON_DATA_DESCRIPTOR.value = value;
  Object.defineProperty(target, key, JSON_DATA_DESCRIPTOR);
  JSON_DATA_DESCRIPTOR.value = undefined;
}

/** Clone and validate strict JSON (matching chord's `copyJson` with `omitUndefinedProperties`). */
function cloneStrictJson(
  value: unknown,
  ancestors: Set<object>,
): { ok: true; value: DurableJsonValue } | { ok: false } {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return { ok: true, value };
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? { ok: true, value } : { ok: false };
  }
  if (typeof value !== "object" || ancestors.has(value)) {
    return { ok: false };
  }

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      if (
        Object.getPrototypeOf(value) !== Array.prototype ||
        Reflect.ownKeys(value).length !== value.length + 1
      ) {
        return { ok: false };
      }
      const copy = new Array<DurableJsonValue>(value.length);
      for (let i = 0; i < value.length; i++) {
        const descriptor = Object.getOwnPropertyDescriptor(value, i);
        if (descriptor === undefined || !descriptor.enumerable || !("value" in descriptor)) {
          return { ok: false };
        }
        const item = cloneStrictJson(descriptor.value, ancestors);
        if (!item.ok) return { ok: false };
        defineJsonProperty(copy, String(i), item.value);
      }
      return { ok: true, value: copy };
    }

    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      return { ok: false };
    }
    const copy = Object.create(proto) as { [key: string]: DurableJsonValue };
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key === "symbol") return { ok: false };
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor === undefined || !descriptor.enumerable || !("value" in descriptor)) {
        return { ok: false };
      }
      if (descriptor.value === undefined) continue;
      const prop = cloneStrictJson(descriptor.value, ancestors);
      if (!prop.ok) return { ok: false };
      defineJsonProperty(copy, key, prop.value);
    }
    return { ok: true, value: copy };
  } finally {
    ancestors.delete(value);
  }
}

/** Inspect the process-global slot without allocating it. */
export function inspectDurableToolResultHooks(): DurableToolResultRegistryState {
  try {
    const host = globalThis as Record<PropertyKey, unknown>;
    const existing = host[DURABLE_TOOL_RESULT_HOOKS_SLOT];
    if (existing === undefined) return "empty";
    if (!(existing instanceof Map)) return "corrupted";
    return existing.size === 0 ? "empty" : "active";
  } catch {
    return "corrupted";
  }
}

export function getDurableToolResultHooks(): Map<string, DurableToolResultHook> {
  const host = globalThis as Record<PropertyKey, unknown>;
  const existing = host[DURABLE_TOOL_RESULT_HOOKS_SLOT];
  if (existing === undefined) {
    const map = new Map<string, DurableToolResultHook>();
    host[DURABLE_TOOL_RESULT_HOOKS_SLOT] = map;
    return map;
  }
  if (!(existing instanceof Map)) {
    throw new Error("Durable tool result hook registry slot is corrupted (expected Map).");
  }
  return existing as Map<string, DurableToolResultHook>;
}

/** Register a hook by id; returns an identity-checked unregister callback safe across /reload. */
export function registerDurableToolResultHook(
  id: string,
  hook: DurableToolResultHook,
): () => void {
  const hooks = getDurableToolResultHooks();
  hooks.set(id, hook);
  return () => {
    const host = globalThis as Record<PropertyKey, unknown>;
    const current = host[DURABLE_TOOL_RESULT_HOOKS_SLOT];
    if (current instanceof Map && current.get(id) === hook) {
      current.delete(id);
    }
  };
}

function failClosedResult(message: string, usage?: Usage): DurableToolExecutionResult {
  return {
    output: [{ type: "text", text: message }],
    isError: true,
    ...(usage !== undefined ? { usage } : {}),
  };
}

function extractPayload(result: DurableToolExecutionResult): DurableToolResultPayload {
  const payload: {
    output?: ToolResultMessage["content"];
    structuredOutput?: DurableJsonValue;
    isError?: boolean;
    details?: DurableJsonValue;
    diagnostics?: readonly DurableToolDiagnostic[];
  } = {};
  if (result.output !== undefined) payload.output = result.output;
  if (result.structuredOutput !== undefined) payload.structuredOutput = result.structuredOutput;
  if (result.isError !== undefined) payload.isError = result.isError;
  if (result.details !== undefined) payload.details = result.details;
  if (result.diagnostics !== undefined) payload.diagnostics = result.diagnostics;
  return payload;
}

function normalizePayloadReturn(
  value: unknown,
): { ok: true; payload: DurableToolResultPayload } | { ok: false } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false };
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return { ok: false };
  }

  // Read each of the five channels once to prevent getter TOCTOU, validate
  // strict JSON and envelope shapes, and omit undefined keys so omitted fields
  // delete prior values (full-replacement semantics) while stray keys (e.g.
  // forged usage/control/kind) are ignored.
  const record = value as Record<string, unknown>;
  const rawOutput = record.output;
  const rawStructuredOutput = record.structuredOutput;
  const rawIsError = record.isError;
  const rawDetails = record.details;
  const rawDiagnostics = record.diagnostics;

  const payload: {
    output?: ToolResultMessage["content"];
    structuredOutput?: DurableJsonValue;
    isError?: boolean;
    details?: DurableJsonValue;
    diagnostics?: readonly DurableToolDiagnostic[];
  } = {};

  if (rawOutput !== undefined) {
    const cloned = cloneStrictJson(rawOutput, new Set());
    if (!cloned.ok || !Array.isArray(cloned.value)) return { ok: false };
    for (let i = 0; i < cloned.value.length; i++) {
      const item = cloned.value[i];
      if (typeof item !== "object" || item === null || Array.isArray(item)) {
        return { ok: false };
      }
      const itemType = item.type;
      if (itemType !== "text" && itemType !== "image") return { ok: false };
      if (
        itemType === "text" &&
        (typeof item.text !== "string" ||
          (item.textSignature !== undefined && typeof item.textSignature !== "string"))
      ) {
        return { ok: false };
      }
      if (itemType === "image" && (typeof item.data !== "string" || typeof item.mimeType !== "string")) {
        return { ok: false };
      }
    }
    payload.output = cloned.value as unknown as ToolResultMessage["content"];
  }
  if (rawStructuredOutput !== undefined) {
    const cloned = cloneStrictJson(rawStructuredOutput, new Set());
    if (!cloned.ok) return { ok: false };
    payload.structuredOutput = cloned.value;
  }
  if (rawIsError !== undefined) {
    if (typeof rawIsError !== "boolean") return { ok: false };
    payload.isError = rawIsError;
  }
  if (rawDetails !== undefined) {
    const cloned = cloneStrictJson(rawDetails, new Set());
    if (!cloned.ok) return { ok: false };
    payload.details = cloned.value;
  }
  if (rawDiagnostics !== undefined) {
    const cloned = cloneStrictJson(rawDiagnostics, new Set());
    if (!cloned.ok || !Array.isArray(cloned.value)) return { ok: false };
    for (let i = 0; i < cloned.value.length; i++) {
      const diag = cloned.value[i];
      if (typeof diag !== "object" || diag === null || Array.isArray(diag)) {
        return { ok: false };
      }
      if (
        typeof diag.severity !== "string" ||
        !VALID_DIAGNOSTIC_SEVERITIES.has(diag.severity) ||
        typeof diag.message !== "string" ||
        (diag.code !== undefined && typeof diag.code !== "string")
      ) {
        return { ok: false };
      }
    }
    payload.diagnostics = cloned.value as unknown as readonly DurableToolDiagnostic[];
  }
  return { ok: true, payload };
}

/**
 * Evaluate registered durable tool-result hooks: all `transform` entries in
 * insertion order, then all `redact` entries in insertion order.
 *
 * Returns `undefined` when no hook modifies the result (preserving reference
 * identity so pi-durable retains truncation diagnostics). On fail-closed error,
 * returns a fixed secret-free error result without `structuredOutput`,
 * `details`, `diagnostics`, or `control` (keeping `usage`), and halts
 * subsequent hooks immediately.
 */
export async function evaluateDurableToolResultHooks(
  event: EvaluateDurableToolResultInput,
): Promise<DurableToolExecutionResult | undefined> {
  const usage = event.result.usage;
  let transformEntries: NormalizedHookEntry[];
  let redactEntries: NormalizedHookEntry[];
  try {
    const host = globalThis as Record<PropertyKey, unknown>;
    const existing = host[DURABLE_TOOL_RESULT_HOOKS_SLOT];
    if (existing === undefined) return undefined;
    if (!(existing instanceof Map)) {
      return failClosedResult(
        "Durable tool result hook registry corrupted (fail-closed); content withheld.",
        usage,
      );
    }
    if (existing.size === 0) return undefined;

    transformEntries = [];
    redactEntries = [];
    for (const [rawId, entry] of [...existing.entries()]) {
      const id = formatHookId(rawId);
      if (typeof entry === "function") {
        redactEntries.push({
          id,
          run: (input) => (entry as DurableToolResultHookFn).call(undefined, input),
          phase: "redact",
          onError: "fail-closed",
        });
        continue;
      }
      if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
        const entryObj = entry as Record<string, unknown>;
        const run = entryObj.run;
        if (typeof run === "function") {
          const rawPhase = entryObj.phase;
          const rawOnError = entryObj.onError;
          // Unknown typos fall safe to "redact" and "fail-closed".
          const phase: DurableToolResultPhase = rawPhase === "transform" ? "transform" : "redact";
          const onError: DurableToolResultErrorPolicy =
            rawOnError === "fail-open" ? "fail-open" : "fail-closed";
          const normalized: NormalizedHookEntry = {
            id,
            run: (input) => (run as DurableToolResultHookFn).call(entry, input),
            phase,
            onError,
          };
          if (phase === "transform") transformEntries.push(normalized);
          else redactEntries.push(normalized);
          continue;
        }
      }
      return failClosedResult(
        `Durable tool result hook "${id}" is malformed (fail-closed); content withheld.`,
        usage,
      );
    }
  } catch {
    return failClosedResult(
      "Durable tool result hook registry error (fail-closed); content withheld.",
      usage,
    );
  }

  let currentPayload = extractPayload(event.result);
  let modified = false;
  for (const entry of [...transformEntries, ...redactEntries]) {
    const hookInput: DurableToolResultHookInput = {
      toolName: event.toolName,
      toolCallId: event.toolCallId,
      ...(event.parentToolCallId !== undefined ? { parentToolCallId: event.parentToolCallId } : {}),
      input: event.input,
      cwd: event.cwd,
      conversationId: event.conversationId,
      result: currentPayload,
    };
    try {
      const returned = await entry.run(hookInput);
      if (returned === undefined) continue;
      const normalized = normalizePayloadReturn(returned);
      if (!normalized.ok) {
        if (entry.onError === "fail-open") continue;
        return failClosedResult(
          `Durable tool result hook "${entry.id}" failed (fail-closed); content withheld.`,
          usage,
        );
      }
      currentPayload = normalized.payload;
      modified = true;
    } catch {
      if (entry.onError === "fail-open") continue;
      return failClosedResult(
        `Durable tool result hook "${entry.id}" failed (fail-closed); content withheld.`,
        usage,
      );
    }
  }

  if (!modified) return undefined;
  return {
    ...currentPayload,
    ...(usage !== undefined ? { usage } : {}),
    ...(event.result.control !== undefined ? { control: event.result.control } : {}),
  };
}

function safeProcessCwd(): string {
  try {
    return process.cwd();
  } catch {
    return "";
  }
}

/**
 * `ToolTask.afterTool` adapter: skips `resolveCwd` when the hook slot is empty
 * or corrupted, falls back to `process.cwd()` (or `""` if unlinked) when cwd
 * lookup fails, and never throws into pi-durable's fail-open hook runner.
 */
export async function runDurableAfterToolHook(
  call: DurableAfterToolCallLike,
  result: DurableToolExecutionResult,
  conversationId: string,
  resolveCwd: () => Promise<string | undefined>,
): Promise<DurableToolExecutionResult | undefined> {
  const state = inspectDurableToolResultHooks();
  if (state === "empty") return undefined;

  let cwd = "";
  if (state === "active") {
    let resolved: string | undefined;
    try {
      resolved = await resolveCwd();
    } catch {
      resolved = undefined;
    }
    cwd = typeof resolved === "string" && resolved.length > 0 ? resolved : safeProcessCwd();
  }

  const input =
    call.arguments && typeof call.arguments === "object" && !Array.isArray(call.arguments)
      ? (call.arguments as Record<string, unknown>)
      : {};

  return evaluateDurableToolResultHooks({
    toolName: call.name,
    toolCallId: call.id,
    ...(call.parent?.callId !== undefined ? { parentToolCallId: call.parent.callId } : {}),
    input,
    cwd,
    conversationId,
    result,
  });
}
