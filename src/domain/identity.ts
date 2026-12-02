// Type-only brand token: safe under `declaration: true`, unforgeable outside this module.
export declare const brandSymbol: unique symbol;
type Brand<T, B extends string> = T & { readonly [brandSymbol]: B };

export type TaskId = Brand<string, "TaskId">;
/** User-supplied `conversation_id` slug (terminal backends + task-sessions.json only). */
export type ConversationSlug = Brand<string, "ConversationSlug">;
/** pi-durable internal SQLite conversation handle (never a user `conversation_id`). */
export type DurableConversationId = Brand<string, "DurableConversationId">;
/** Resolved `--session` JSONL path for terminal child resume. */
export type SessionFilePath = Brand<string, "SessionFilePath">;

export function parseTaskId(raw: unknown): TaskId | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 && !/[\\/\0]/.test(trimmed)
    ? (trimmed as TaskId)
    : undefined;
}

export function createTaskId(suffix: string): TaskId {
  const raw = `${Date.now().toString(36)}-${suffix}`;
  const parsed = parseTaskId(raw);
  if (!parsed) {
    throw new Error(`Invalid generated task id: ${raw}`);
  }
  return parsed;
}

export function parseConversationSlug(raw: unknown): ConversationSlug | undefined {
  if (typeof raw !== "string") return undefined;
  const normalized = raw.trim().replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 80);
  return normalized.length > 0 ? (normalized as ConversationSlug) : undefined;
}

export function parseDurableConversationId(
  raw: unknown,
): DurableConversationId | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 && !/[\u0000-\u001f\u007f]/.test(trimmed)
    ? (trimmed as DurableConversationId)
    : undefined;
}

export function parseSessionFilePath(raw: unknown): SessionFilePath | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 && !/[\u0000-\u001f\u007f]/.test(trimmed)
    ? (trimmed as SessionFilePath)
    : undefined;
}
