import type { TaskReportedStatus } from "../helpers.js";
import {
  isTerminalHandle,
  type ExecutionBackendKind,
  type TerminalHandle,
} from "../subagent/terminalBackend.js";
import type {
  FailoverTrailEntry,
  TaskSessionHistoryEntry,
} from "../types.js";
import {
  parseConversationSlug,
  parseDurableConversationId,
  parseSessionFilePath,
  parseTaskId,
  type ConversationSlug,
  type DurableConversationId,
  type SessionFilePath,
  type TaskId,
} from "./identity.js";
import { err, ok, type Result } from "./result.js";
import { capFailoverReason } from "../model-failover.js";

export type TaskLifecycleStatus = TaskSessionHistoryEntry["status"];
export type TerminalTaskStatus = Exclude<TaskLifecycleStatus, "running">;
export type HistoryCleanupPhase = NonNullable<TaskSessionHistoryEntry["cleanupPhase"]>;

export interface TerminalOutcomeMetadata {
  completedAt?: number;
  reportedStatus?: TaskReportedStatus;
  rawStatus?: string;
  resultValid?: boolean;
}

/**
 * Discriminated lifecycle state for persisted task history rows.
 * `resultText` only exists on `done`, and terminal outcome fields never exist on `running`.
 */
export type TaskLifecycleState =
  | { status: "running" }
  | ({ status: "done"; resultText?: string } & TerminalOutcomeMetadata)
  | ({ status: "failed" } & TerminalOutcomeMetadata)
  | ({ status: "cancelled" } & TerminalOutcomeMetadata)
  | ({ status: "timeout" } & TerminalOutcomeMetadata)
  | ({ status: "aborted" } & TerminalOutcomeMetadata);

export type DurableChildBinding =
  | { kind: "unsubmitted" }
  | { kind: "created"; durableConversationId: DurableConversationId }
  | { kind: "invalid"; rawConversationId: string };

export type PersistedBackend = ExecutionBackendKind | "terminal";

export type ChildRef =
  | {
      kind: "durable";
      binding: DurableChildBinding;
      durableRequestId?: string;
      durableStore?: string;
      sessionRef?: SessionFilePath;
      rawSessionRef?: string;
      runtime?: "pi";
    }
  | {
      kind: "terminal-pi";
      backend?: PersistedBackend;
      handle?: TerminalHandle;
      paneId?: string;
      conversationId?: ConversationSlug;
      rawConversationId?: string;
      sessionRef?: SessionFilePath;
      rawSessionRef?: string;
      durableRequestId?: string;
      durableStore?: string;
      runtime?: "pi";
    }
  | {
      kind: "terminal-claude";
      backend?: PersistedBackend;
      handle?: TerminalHandle;
      paneId?: string;
      claudeSessionId?: string;
      conversationId?: ConversationSlug;
      rawConversationId?: string;
      sessionRef?: SessionFilePath;
      rawSessionRef?: string;
      durableRequestId?: string;
      durableStore?: string;
    }
  | {
      kind: "sdk";
      backend?: "sdk";
      conversationId?: ConversationSlug;
      rawConversationId?: string;
      sessionRef?: SessionFilePath;
      rawSessionRef?: string;
      durableRequestId?: string;
      durableStore?: string;
      runtime?: "pi";
    };

export type StructuralHistoryKey =
  | "id"
  | "status"
  | "reportedStatus"
  | "rawStatus"
  | "resultValid"
  | "completedAt"
  | "resultText"
  | "backend"
  | "runtime"
  | "handle"
  | "paneId"
  | "claudeSessionId"
  | "conversationId"
  | "sessionRef"
  | "durableRequestId"
  | "durableStore";

export type FlatHistoryFieldKey = Exclude<
  keyof TaskSessionHistoryEntry,
  StructuralHistoryKey
>;

interface FieldCodec<T> {
  decode: (value: unknown) => T | undefined;
  /** Sentinel distinguishable from `undefined` (absent key) so decode can reject invalid values. */
  isValid: (value: unknown) => value is T;
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const isCleanupPhase = (value: unknown): value is HistoryCleanupPhase =>
  value === "done" ||
  value === "cancelled" ||
  value === "timeout" ||
  value === "failed";

function makeCodec<T>(guard: (value: unknown) => value is T): FieldCodec<T> {
  return {
    isValid: guard,
    decode: (value) => (guard(value) ? value : undefined),
  };
}

const stringCodec = makeCodec((v): v is string => typeof v === "string");
const nullableStringCodec = makeCodec(
  (v): v is string | null => v === null || typeof v === "string",
);
const finiteNumberCodec = makeCodec(isFiniteNumber);
const booleanCodec = makeCodec((v): v is boolean => typeof v === "boolean");
const cleanupPhaseCodec = makeCodec(isCleanupPhase);
const comparisonIndexCodec = makeCodec((v): v is 0 | 1 => v === 0 || v === 1);
const wrapUpCodec: FieldCodec<{ turnsAtStart: number }> = {
  isValid: (v): v is { turnsAtStart: number } =>
    isPlainRecord(v) && isFiniteNumber(v.turnsAtStart),
  decode: (v) =>
    isPlainRecord(v) && isFiniteNumber(v.turnsAtStart)
      ? { turnsAtStart: v.turnsAtStart }
      : undefined,
};
const isFailoverTrailEntry = (value: unknown): value is FailoverTrailEntry =>
  isPlainRecord(value) &&
  typeof value.model === "string" &&
  typeof value.reason === "string";
/**
 * Decode caps each reason at `MAX_FAILOVER_REASON_CHARS` so a foreign or
 * hand-edited row cannot flow unbounded text into a replayed notice. Rows the
 * writer produced are already within the cap, so encode(decode(row)) is stable
 * for them; an over-cap foreign row is the one deliberate exception.
 */
const failoverTrailCodec: FieldCodec<FailoverTrailEntry[]> = {
  isValid: (v): v is FailoverTrailEntry[] =>
    Array.isArray(v) && v.every(isFailoverTrailEntry),
  decode: (v) =>
    Array.isArray(v) && v.every(isFailoverTrailEntry)
      ? v.map((entry) => ({ ...entry, reason: capFailoverReason(entry.reason) }))
      : undefined,
};

/**
 * Single source of truth for all flat optional scalar fields on `TaskSessionHistoryEntry`.
 * Adding a non-structural field to `TaskSessionHistoryEntry` without registering its codec
 * here is a compile-time error.
 */
export const FLAT_HISTORY_FIELD_CODECS = {
  agentType: stringCodec,
  description: stringCodec,
  sessionName: stringCodec,
  startedAt: finiteNumberCodec,
  piDir: stringCodec,
  dir: stringCodec,
  cwd: stringCodec,
  background: booleanCodec,
  maxTurns: finiteNumberCodec,
  timeoutMinutes: finiteNumberCodec,
  timeoutMs: finiteNumberCodec,
  maxRetries: finiteNumberCodec,
  retryCount: finiteNumberCodec,
  nextRetryAt: finiteNumberCodec,
  lastRetryReason: stringCodec,
  turnBaseline: finiteNumberCodec,
  wrapUp: wrapUpCodec,
  ownerSessionId: stringCodec,
  ownerLeafId: nullableStringCodec,
  ownerPid: finiteNumberCodec,
  intentHash: stringCodec,
  cleanupPending: booleanCodec,
  cleanupPhase: cleanupPhaseCodec,
  comparisonGroupId: stringCodec,
  comparisonModel: stringCodec,
  comparisonDescription: stringCodec,
  comparisonIndex: comparisonIndexCodec,
  comparisonDelivered: booleanCodec,
  comparisonPartialDelivered: booleanCodec,
  tokensPerSecond: finiteNumberCodec,
  primaryModel: stringCodec,
  model: stringCodec,
  failoverTrail: failoverTrailCodec,
} satisfies {
  [K in FlatHistoryFieldKey]: FieldCodec<
    Exclude<TaskSessionHistoryEntry[K], undefined>
  >;
};

const STRUCTURAL_HISTORY_KEY_MAP = {
  id: true,
  status: true,
  reportedStatus: true,
  rawStatus: true,
  resultValid: true,
  completedAt: true,
  resultText: true,
  backend: true,
  runtime: true,
  handle: true,
  paneId: true,
  claudeSessionId: true,
  conversationId: true,
  sessionRef: true,
  durableRequestId: true,
  durableStore: true,
} as const satisfies Record<StructuralHistoryKey, true>;

export const KNOWN_HISTORY_KEYS = new Set<string>([
  ...Object.keys(STRUCTURAL_HISTORY_KEY_MAP),
  ...Object.keys(FLAT_HISTORY_FIELD_CODECS),
]);

export type FlatHistoryFields = {
  [K in FlatHistoryFieldKey]?: TaskSessionHistoryEntry[K];
};

export interface TaskRecord extends FlatHistoryFields {
  id: TaskId;
  state: TaskLifecycleState;
  child: ChildRef;
  /** Additive unknown keys preserved across decode/encode round-trips. */
  unknownFields?: Record<string, unknown>;
}

export type TaskRecordDecodeError =
  | { reason: "not_an_object" }
  | { reason: "invalid_id" }
  | { reason: "invalid_status" }
  | { reason: "invalid_field"; field: string };

export type HistoryClearableField =
  | "resultText"
  | "tokensPerSecond"
  | "primaryModel"
  | "model"
  | "failoverTrail";

/**
 * Failover bookkeeping of one run. Only the SDK and durable backends record it,
 * so a launch or settle write for any other backend clears it: a reopened task
 * id must not carry the previous run's trail into a run that never failed over.
 */
export const FAILOVER_HISTORY_FIELDS = [
  "primaryModel",
  "model",
  "failoverTrail",
] as const satisfies readonly HistoryClearableField[];

function isTaskLifecycleStatus(value: unknown): value is TaskLifecycleStatus {
  return (
    value === "running" ||
    value === "done" ||
    value === "cancelled" ||
    value === "aborted" ||
    value === "failed" ||
    value === "timeout"
  );
}

function isTaskReportedStatus(value: unknown): value is TaskReportedStatus {
  return (
    value === "success" ||
    value === "failure" ||
    value === "blocked" ||
    value === "partial" ||
    value === "unknown"
  );
}

function isPersistedBackend(value: unknown): value is PersistedBackend {
  return (
    value === "sdk" ||
    value === "durable" ||
    value === "tmux" ||
    value === "herdr" ||
    value === "terminal"
  );
}

function decodeSlugFields(raw: string | undefined): {
  conversationId?: ConversationSlug;
  rawConversationId?: string;
} {
  if (raw === undefined) return {};
  const parsed = parseConversationSlug(raw);
  return parsed !== undefined && parsed === raw
    ? { conversationId: parsed }
    : { rawConversationId: raw };
}

function decodeSessionRefFields(raw: string | undefined): {
  sessionRef?: SessionFilePath;
  rawSessionRef?: string;
} {
  if (raw === undefined) return {};
  const parsed = parseSessionFilePath(raw);
  return parsed !== undefined && parsed === raw
    ? { sessionRef: parsed }
    : { rawSessionRef: raw };
}

function optionalStructuralString(
  raw: Record<string, unknown>,
  field: StructuralHistoryKey,
): Result<string | undefined, TaskRecordDecodeError> {
  const value = raw[field];
  if (value === undefined) return ok(undefined);
  return typeof value === "string"
    ? ok(value)
    : err({ reason: "invalid_field", field });
}

function setFlatField<K extends FlatHistoryFieldKey>(
  target: FlatHistoryFields,
  key: K,
  value: FlatHistoryFields[K],
): void {
  target[key] = value;
}

export function decodeTaskRecord(
  raw: unknown,
): Result<TaskRecord, TaskRecordDecodeError> {
  if (!isPlainRecord(raw)) return err({ reason: "not_an_object" });

  const id = parseTaskId(raw.id);
  if (!id || id !== raw.id) return err({ reason: "invalid_id" });

  const status = raw.status;
  if (!isTaskLifecycleStatus(status)) return err({ reason: "invalid_status" });

  const backend = raw.backend;
  if (backend !== undefined && !isPersistedBackend(backend)) {
    return err({ reason: "invalid_field", field: "backend" });
  }

  const runtime = raw.runtime;
  if (runtime !== undefined && runtime !== "pi" && runtime !== "claude") {
    return err({ reason: "invalid_field", field: "runtime" });
  }

  const handle = raw.handle;
  if (handle !== undefined && !isTerminalHandle(handle)) {
    return err({ reason: "invalid_field", field: "handle" });
  }

  const reportedStatus = raw.reportedStatus;
  if (reportedStatus !== undefined && !isTaskReportedStatus(reportedStatus)) {
    return err({ reason: "invalid_field", field: "reportedStatus" });
  }

  const completedAt = raw.completedAt;
  if (completedAt !== undefined && !isFiniteNumber(completedAt)) {
    return err({ reason: "invalid_field", field: "completedAt" });
  }

  const resultValid = raw.resultValid;
  if (resultValid !== undefined && typeof resultValid !== "boolean") {
    return err({ reason: "invalid_field", field: "resultValid" });
  }

  const rawStatus = optionalStructuralString(raw, "rawStatus");
  if (!rawStatus.ok) return rawStatus;
  const resultText = optionalStructuralString(raw, "resultText");
  if (!resultText.ok) return resultText;
  const claudeSessionId = optionalStructuralString(raw, "claudeSessionId");
  if (!claudeSessionId.ok) return claudeSessionId;
  const paneId = optionalStructuralString(raw, "paneId");
  if (!paneId.ok) return paneId;
  const conversationIdRaw = optionalStructuralString(raw, "conversationId");
  if (!conversationIdRaw.ok) return conversationIdRaw;
  const sessionRefRaw = optionalStructuralString(raw, "sessionRef");
  if (!sessionRefRaw.ok) return sessionRefRaw;
  const durableRequestId = optionalStructuralString(raw, "durableRequestId");
  if (!durableRequestId.ok) return durableRequestId;
  const durableStore = optionalStructuralString(raw, "durableStore");
  if (!durableStore.ok) return durableStore;

  const flatFields: FlatHistoryFields = {};
  for (const key of Object.keys(FLAT_HISTORY_FIELD_CODECS) as FlatHistoryFieldKey[]) {
    const value = raw[key];
    if (value === undefined) continue;
    const codec = FLAT_HISTORY_FIELD_CODECS[key] as FieldCodec<
      Exclude<TaskSessionHistoryEntry[typeof key], undefined>
    >;
    if (!codec.isValid(value)) {
      return err({ reason: "invalid_field", field: key });
    }
    setFlatField(
      flatFields,
      key,
      codec.decode(value) as TaskSessionHistoryEntry[typeof key],
    );
  }

  const sessionRefFields = decodeSessionRefFields(sessionRefRaw.value);

  let child: ChildRef;
  if (runtime === "claude") {
    child = {
      kind: "terminal-claude",
      ...(backend !== undefined ? { backend } : {}),
      ...(handle !== undefined ? { handle } : {}),
      ...(paneId.value !== undefined ? { paneId: paneId.value } : {}),
      ...(claudeSessionId.value !== undefined
        ? { claudeSessionId: claudeSessionId.value }
        : {}),
      ...decodeSlugFields(conversationIdRaw.value),
      ...sessionRefFields,
      ...(durableRequestId.value !== undefined
        ? { durableRequestId: durableRequestId.value }
        : {}),
      ...(durableStore.value !== undefined
        ? { durableStore: durableStore.value }
        : {}),
    };
  } else if (backend === "durable") {
    let binding: DurableChildBinding;
    if (conversationIdRaw.value === undefined) {
      binding = { kind: "unsubmitted" };
    } else {
      const durableConvId = parseDurableConversationId(conversationIdRaw.value);
      binding =
        durableConvId !== undefined && durableConvId === conversationIdRaw.value
          ? { kind: "created", durableConversationId: durableConvId }
          : { kind: "invalid", rawConversationId: conversationIdRaw.value };
    }
    child = {
      kind: "durable",
      binding,
      ...(durableRequestId.value !== undefined
        ? { durableRequestId: durableRequestId.value }
        : {}),
      ...(durableStore.value !== undefined
        ? { durableStore: durableStore.value }
        : {}),
      ...sessionRefFields,
      ...(runtime === "pi" ? { runtime } : {}),
    };
  } else if (
    backend === "tmux" ||
    backend === "herdr" ||
    backend === "terminal" ||
    handle !== undefined ||
    paneId.value !== undefined
  ) {
    child = {
      kind: "terminal-pi",
      ...(backend !== undefined ? { backend } : {}),
      ...(handle !== undefined ? { handle } : {}),
      ...(paneId.value !== undefined ? { paneId: paneId.value } : {}),
      ...decodeSlugFields(conversationIdRaw.value),
      ...sessionRefFields,
      ...(durableRequestId.value !== undefined
        ? { durableRequestId: durableRequestId.value }
        : {}),
      ...(durableStore.value !== undefined
        ? { durableStore: durableStore.value }
        : {}),
      ...(runtime === "pi" ? { runtime } : {}),
    };
  } else {
    child = {
      kind: "sdk",
      ...(backend === "sdk" ? { backend } : {}),
      ...decodeSlugFields(conversationIdRaw.value),
      ...sessionRefFields,
      ...(durableRequestId.value !== undefined
        ? { durableRequestId: durableRequestId.value }
        : {}),
      ...(durableStore.value !== undefined
        ? { durableStore: durableStore.value }
        : {}),
      ...(runtime === "pi" ? { runtime } : {}),
    };
  }

  const terminalMeta: TerminalOutcomeMetadata = {
    ...(completedAt !== undefined ? { completedAt } : {}),
    ...(reportedStatus !== undefined ? { reportedStatus } : {}),
    ...(rawStatus.value !== undefined ? { rawStatus: rawStatus.value } : {}),
    ...(resultValid !== undefined ? { resultValid } : {}),
  };

  let state: TaskLifecycleState;
  switch (status) {
    case "running":
      state = { status: "running" };
      break;
    case "done":
      state = {
        status: "done",
        ...terminalMeta,
        ...(resultText.value !== undefined ? { resultText: resultText.value } : {}),
      };
      break;
    case "failed":
    case "cancelled":
    case "timeout":
    case "aborted":
      state = { status, ...terminalMeta };
      break;
  }

  let unknownFields: Record<string, unknown> | undefined;
  for (const [key, value] of Object.entries(raw)) {
    if (!KNOWN_HISTORY_KEYS.has(key) && value !== undefined) {
      unknownFields ??= {};
      unknownFields[key] = value;
    }
  }

  return ok({
    id,
    state,
    child,
    ...flatFields,
    ...(unknownFields !== undefined ? { unknownFields } : {}),
  });
}

export function encodeTaskRecord(record: TaskRecord): TaskSessionHistoryEntry {
  const out: Partial<TaskSessionHistoryEntry> = {
    ...(record.unknownFields ?? {}),
    id: record.id,
    status: record.state.status,
  };
  const outRaw: Record<string, unknown> = out;

  for (const key of Object.keys(FLAT_HISTORY_FIELD_CODECS) as FlatHistoryFieldKey[]) {
    const value = record[key];
    if (value !== undefined) {
      outRaw[key] = value;
    }
  }

  const encodeSessionRef = (child: {
    sessionRef?: SessionFilePath;
    rawSessionRef?: string;
  }) => {
    const ref = child.sessionRef ?? child.rawSessionRef;
    if (ref !== undefined) out.sessionRef = ref;
  };
  const encodeConversationId = (child: {
    conversationId?: ConversationSlug;
    rawConversationId?: string;
  }) => {
    const conv = child.conversationId ?? child.rawConversationId;
    if (conv !== undefined) out.conversationId = conv;
  };

  switch (record.child.kind) {
    case "durable":
      out.backend = "durable";
      if (record.child.runtime !== undefined) out.runtime = record.child.runtime;
      if (record.child.binding.kind === "created") {
        out.conversationId = record.child.binding.durableConversationId;
      } else if (record.child.binding.kind === "invalid") {
        out.conversationId = record.child.binding.rawConversationId;
      }
      if (record.child.durableRequestId !== undefined) {
        out.durableRequestId = record.child.durableRequestId;
      }
      if (record.child.durableStore !== undefined) {
        out.durableStore = record.child.durableStore;
      }
      encodeSessionRef(record.child);
      break;
    case "terminal-pi":
      if (record.child.backend !== undefined) outRaw.backend = record.child.backend;
      if (record.child.runtime !== undefined) out.runtime = record.child.runtime;
      if (record.child.handle !== undefined) out.handle = record.child.handle;
      if (record.child.paneId !== undefined) out.paneId = record.child.paneId;
      encodeConversationId(record.child);
      encodeSessionRef(record.child);
      if (record.child.durableRequestId !== undefined) {
        out.durableRequestId = record.child.durableRequestId;
      }
      if (record.child.durableStore !== undefined) {
        out.durableStore = record.child.durableStore;
      }
      break;
    case "terminal-claude":
      out.runtime = "claude";
      if (record.child.backend !== undefined) outRaw.backend = record.child.backend;
      if (record.child.handle !== undefined) out.handle = record.child.handle;
      if (record.child.paneId !== undefined) out.paneId = record.child.paneId;
      if (record.child.claudeSessionId !== undefined) {
        out.claudeSessionId = record.child.claudeSessionId;
      }
      encodeConversationId(record.child);
      encodeSessionRef(record.child);
      if (record.child.durableRequestId !== undefined) {
        out.durableRequestId = record.child.durableRequestId;
      }
      if (record.child.durableStore !== undefined) {
        out.durableStore = record.child.durableStore;
      }
      break;
    case "sdk":
      if (record.child.backend !== undefined) out.backend = record.child.backend;
      if (record.child.runtime !== undefined) out.runtime = record.child.runtime;
      encodeConversationId(record.child);
      encodeSessionRef(record.child);
      if (record.child.durableRequestId !== undefined) {
        out.durableRequestId = record.child.durableRequestId;
      }
      if (record.child.durableStore !== undefined) {
        out.durableStore = record.child.durableStore;
      }
      break;
  }

  switch (record.state.status) {
    case "running":
      break;
    case "done":
      if (record.state.completedAt !== undefined) out.completedAt = record.state.completedAt;
      if (record.state.reportedStatus !== undefined) {
        out.reportedStatus = record.state.reportedStatus;
      }
      if (record.state.rawStatus !== undefined) out.rawStatus = record.state.rawStatus;
      if (record.state.resultValid !== undefined) out.resultValid = record.state.resultValid;
      if (record.state.resultText !== undefined) out.resultText = record.state.resultText;
      break;
    case "failed":
    case "cancelled":
    case "timeout":
    case "aborted":
      if (record.state.completedAt !== undefined) out.completedAt = record.state.completedAt;
      if (record.state.reportedStatus !== undefined) {
        out.reportedStatus = record.state.reportedStatus;
      }
      if (record.state.rawStatus !== undefined) out.rawStatus = record.state.rawStatus;
      if (record.state.resultValid !== undefined) out.resultValid = record.state.resultValid;
      break;
  }

  return out as TaskSessionHistoryEntry;
}

/**
 * Merge an incoming history write onto a stored row without allowing
 * accidental `undefined` values to erase persisted fields. Only fields
 * explicitly listed in `clear` are deleted.
 */
export function mergeTaskHistoryFields(
  existing: Record<string, unknown>,
  incoming: Record<string, unknown>,
  clear: ReadonlySet<HistoryClearableField>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...existing };
  for (const [key, value] of Object.entries(incoming)) {
    if (value !== undefined) {
      merged[key] = value;
    }
  }
  for (const field of clear) {
    delete merged[field];
  }
  return merged;
}
