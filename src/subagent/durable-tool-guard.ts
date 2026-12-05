/**
 * Process-global tool-call guard registry for durable subagents.
 *
 * Durable children run in-process on pi-durable without loading parent Pi
 * extensions. Parent extensions (such as `safety`) register a guard in this
 * well-known Symbol slot so `ToolTask.beforeTool` evaluates it before every
 * durable child tool call, regardless of extension load order.
 */

export const DURABLE_TOOL_GUARDS_SLOT = Symbol.for("pi-task.durable-tool-guards");
export const DURABLE_TOOL_GUARD_EXTENSION_NAME = "pi-task-tool-guard";

export interface DurableToolGuardInput {
  readonly toolName: string;
  readonly toolCallId: string;
  readonly input: Record<string, unknown>;
  readonly cwd: string;
  readonly conversationId: string;
}

export type DurableToolGuardResult =
  | { readonly block: true; readonly reason: string }
  | undefined
  | void;

export type DurableToolGuard = (
  event: DurableToolGuardInput,
) => DurableToolGuardResult | Promise<DurableToolGuardResult>;

export function getDurableToolGuards(): Map<string, DurableToolGuard> {
  const host = globalThis as Record<PropertyKey, unknown>;
  const existing = host[DURABLE_TOOL_GUARDS_SLOT];
  if (existing === undefined) {
    const map = new Map<string, DurableToolGuard>();
    host[DURABLE_TOOL_GUARDS_SLOT] = map;
    return map;
  }
  if (!(existing instanceof Map)) {
    throw new Error("Durable tool guard registry slot is corrupted (expected Map).");
  }
  return existing as Map<string, DurableToolGuard>;
}

/** Register a guard by id; returns an identity-checked unregister callback safe across /reload. */
export function registerDurableToolGuard(id: string, guard: DurableToolGuard): () => void {
  const guards = getDurableToolGuards();
  guards.set(id, guard);
  return () => {
    const host = globalThis as Record<PropertyKey, unknown>;
    const current = host[DURABLE_TOOL_GUARDS_SLOT];
    if (current instanceof Map && current.get(id) === guard) {
      current.delete(id);
    }
  };
}

/**
 * Evaluate all registered durable tool guards in insertion order.
 * Any throw or corrupted registry slot fails closed by blocking the call.
 */
export async function evaluateDurableToolGuards(
  event: DurableToolGuardInput,
): Promise<{ readonly block: string } | undefined> {
  let entries: Array<[string, DurableToolGuard]>;
  try {
    entries = [...getDurableToolGuards().entries()];
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { block: `Durable tool guard registry error (fail-closed): ${detail}` };
  }

  for (const [id, guard] of entries) {
    try {
      const result = await guard(event);
      if (result && typeof result === "object" && result.block === true) {
        const reason =
          typeof result.reason === "string" && result.reason.trim().length > 0
            ? result.reason
            : `Blocked by durable tool guard "${id}".`;
        return { block: reason };
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return { block: `Durable tool guard "${id}" failed (fail-closed): ${detail}` };
    }
  }

  return undefined;
}
