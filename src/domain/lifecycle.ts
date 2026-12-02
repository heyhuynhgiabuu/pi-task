import type { TaskReportedStatus } from "../helpers.js";
import {
  isTerminalHandle,
  type ExecutionBackendKind,
  type TerminalBackendKind,
  type TerminalHandle,
} from "../subagent/terminalBackend.js";
import type { TaskSessionHistoryEntry } from "../types.js";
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
  | {
      status: "running";
    }
  | ({
      status: "done";
      resultText?: string;
    } & TerminalOutcomeMetadata)
  | ({
      status: "failed";
    } & TerminalOutcomeMetadata)
  | ({
      status: "cancelled";
    } & TerminalOutcomeMetadata)
  | ({
      status: "timeout";
    } & TerminalOutcomeMetadata)
  | ({
      status: "aborted";
    } & TerminalOutcomeMetadata);

export type DurableChildBinding =
  | { kind: "unsubmitted" }
  | { kind: "created"; durableConversationId: DurableConversationId };

export type PersistedTerminalBackend = TerminalBackendKind | "terminal";

export type ChildRef =
  | {
      kind: "durable";
      binding: DurableChildBinding;
      durableRequestId?: string;
      durableStore?: string;
      sessionRef?: SessionFilePath;
      runtime?: "pi";
    }
  | {
      kind: "terminal-pi";
      backend?: PersistedTerminalBackend;
      handle?: TerminalHandle;
      paneId?: string;
      conversationId?: ConversationSlug;
      sessionRef?: SessionFilePath;
      runtime?: "pi";
    }
  | {
      kind: "terminal-claude";
      backend?: ExecutionBackendKind | "terminal";
      handle?: TerminalHandle;
      paneId?: string;
      claudeSessionId?: string;
      conversationId?: ConversationSlug;
      sessionRef?: SessionFilePath;
    }
  | {
      kind: "sdk";
      backend?: "sdk";
      conversationId?: ConversationSlug;
      sessionRef?: SessionFilePath;
      durableRequestId?: string;
      durableStore?: string;
      runtime?: "pi";
    };

export interface TaskRecord {
  id: TaskId;
  state: TaskLifecycleState;
  child: ChildRef;
  agentType?: string;
  description?: string;
  sessionName?: string;
  startedAt?: number;
  piDir?: string;
  dir?: string;
  cwd?: string;
  background?: boolean;
  maxTurns?: number;
  timeoutMinutes?: number;
  timeoutMs?: number;
  maxRetries?: number;
  retryCount?: number;
  nextRetryAt?: number;
  lastRetryReason?: string;
  turnBaseline?: number;
  wrapUp?: { turnsAtStart: number };
  ownerSessionId?: string;
  ownerLeafId?: string | null;
  ownerPid?: number;
  intentHash?: string;
  cleanupPending?: boolean;
  cleanupPhase?: HistoryCleanupPhase;
  comparisonGroupId?: string;
  comparisonModel?: string;
  comparisonDescription?: string;
  comparisonIndex?: 0 | 1;
  comparisonDelivered?: boolean;
  comparisonPartialDelivered?: boolean;
  tokensPerSecond?: number;
  /** Additive unknown keys preserved across decode/encode round-trips. */
  unknownFields?: Record<string, unknown>;
}

export type TaskRecordDecodeError =
  | { reason: "not_an_object" }
  | { reason: "invalid_id" }
  | { reason: "invalid_status" }
  | { reason: "invalid_field"; field: string };

export type HistoryClearableField = "resultText" | "tokensPerSecond";

const KNOWN_HISTORY_KEYS = new Set<string>([
  "id",
  "agentType",
  "description",
  "sessionName",
  "runtime",
  "claudeSessionId",
  "startedAt",
  "handle",
  "paneId",
  "backend",
  "piDir",
  "dir",
  "cwd",
  "conversationId",
  "sessionRef",
  "maxTurns",
  "timeoutMinutes",
  "timeoutMs",
  "maxRetries",
  "retryCount",
  "nextRetryAt",
  "lastRetryReason",
  "turnBaseline",
  "wrapUp",
  "ownerSessionId",
  "ownerLeafId",
  "ownerPid",
  "intentHash",
  "cleanupPending",
  "cleanupPhase",
  "comparisonGroupId",
  "comparisonModel",
  "comparisonDescription",
  "comparisonIndex",
  "comparisonDelivered",
  "comparisonPartialDelivered",
  "status",
  "reportedStatus",
  "rawStatus",
  "resultValid",
  "durableRequestId",
  "durableStore",
  "completedAt",
  "tokensPerSecond",
  "resultText",
  "background",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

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

function isPersistedBackend(
  value: unknown,
): value is ExecutionBackendKind | "terminal" {
  return (
    value === "sdk" ||
    value === "durable" ||
    value === "tmux" ||
    value === "herdr" ||
    value === "terminal"
  );
}

function isCleanupPhase(value: unknown): value is HistoryCleanupPhase {
  return (
    value === "done" ||
    value === "cancelled" ||
    value === "timeout" ||
    value === "failed"
  );
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function optionalString(
  raw: Record<string, unknown>,
  field: string,
): Result<string | undefined, TaskRecordDecodeError> {
  const value = raw[field];
  if (value === undefined) return ok(undefined);
  return typeof value === "string" ? ok(value) : err({ reason: "invalid_field", field });
}

function optionalFiniteNumber(
  raw: Record<string, unknown>,
  field: string,
): Result<number | undefined, TaskRecordDecodeError> {
  const value = raw[field];
  if (value === undefined) return ok(undefined);
  return isFiniteNumber(value) ? ok(value) : err({ reason: "invalid_field", field });
}

function optionalBoolean(
  raw: Record<string, unknown>,
  field: string,
): Result<boolean | undefined, TaskRecordDecodeError> {
  const value = raw[field];
  if (value === undefined) return ok(undefined);
  return typeof value === "boolean" ? ok(value) : err({ reason: "invalid_field", field });
}

function decodeWrapUp(
  raw: Record<string, unknown>,
): Result<{ turnsAtStart: number } | undefined, TaskRecordDecodeError> {
  const value = raw.wrapUp;
  if (value === undefined) return ok(undefined);
  if (!isPlainRecord(value) || !isFiniteNumber(value.turnsAtStart)) {
    return err({ reason: "invalid_field", field: "wrapUp" });
  }
  return ok({ turnsAtStart: value.turnsAtStart });
}

function buildTerminalMetadata(
  completedAt: number | undefined,
  reportedStatus: TaskReportedStatus | undefined,
  rawStatus: string | undefined,
  resultValid: boolean | undefined,
): TerminalOutcomeMetadata {
  return {
    ...(completedAt !== undefined ? { completedAt } : {}),
    ...(reportedStatus !== undefined ? { reportedStatus } : {}),
    ...(rawStatus !== undefined ? { rawStatus } : {}),
    ...(resultValid !== undefined ? { resultValid } : {}),
  };
}

export function decodeTaskRecord(
  raw: unknown,
): Result<TaskRecord, TaskRecordDecodeError> {
  if (!isPlainRecord(raw)) return err({ reason: "not_an_object" });

  const id = parseTaskId(raw.id);
  if (!id) return err({ reason: "invalid_id" });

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

  const cleanupPhase = raw.cleanupPhase;
  if (cleanupPhase !== undefined && !isCleanupPhase(cleanupPhase)) {
    return err({ reason: "invalid_field", field: "cleanupPhase" });
  }

  const comparisonIndex = raw.comparisonIndex;
  if (
    comparisonIndex !== undefined &&
    comparisonIndex !== 0 &&
    comparisonIndex !== 1
  ) {
    return err({ reason: "invalid_field", field: "comparisonIndex" });
  }

  const ownerLeafId = raw.ownerLeafId;
  if (
    ownerLeafId !== undefined &&
    ownerLeafId !== null &&
    typeof ownerLeafId !== "string"
  ) {
    return err({ reason: "invalid_field", field: "ownerLeafId" });
  }

  const agentType = optionalString(raw, "agentType");
  if (!agentType.ok) return agentType;
  const description = optionalString(raw, "description");
  if (!description.ok) return description;
  const sessionName = optionalString(raw, "sessionName");
  if (!sessionName.ok) return sessionName;
  const claudeSessionId = optionalString(raw, "claudeSessionId");
  if (!claudeSessionId.ok) return claudeSessionId;
  const startedAt = optionalFiniteNumber(raw, "startedAt");
  if (!startedAt.ok) return startedAt;
  const paneId = optionalString(raw, "paneId");
  if (!paneId.ok) return paneId;
  const piDir = optionalString(raw, "piDir");
  if (!piDir.ok) return piDir;
  const dir = optionalString(raw, "dir");
  if (!dir.ok) return dir;
  const cwd = optionalString(raw, "cwd");
  if (!cwd.ok) return cwd;
  const conversationIdRaw = optionalString(raw, "conversationId");
  if (!conversationIdRaw.ok) return conversationIdRaw;
  const sessionRefRaw = optionalString(raw, "sessionRef");
  if (!sessionRefRaw.ok) return sessionRefRaw;
  const maxTurns = optionalFiniteNumber(raw, "maxTurns");
  if (!maxTurns.ok) return maxTurns;
  const timeoutMinutes = optionalFiniteNumber(raw, "timeoutMinutes");
  if (!timeoutMinutes.ok) return timeoutMinutes;
  const timeoutMs = optionalFiniteNumber(raw, "timeoutMs");
  if (!timeoutMs.ok) return timeoutMs;
  const maxRetries = optionalFiniteNumber(raw, "maxRetries");
  if (!maxRetries.ok) return maxRetries;
  const retryCount = optionalFiniteNumber(raw, "retryCount");
  if (!retryCount.ok) return retryCount;
  const nextRetryAt = optionalFiniteNumber(raw, "nextRetryAt");
  if (!nextRetryAt.ok) return nextRetryAt;
  const lastRetryReason = optionalString(raw, "lastRetryReason");
  if (!lastRetryReason.ok) return lastRetryReason;
  const turnBaseline = optionalFiniteNumber(raw, "turnBaseline");
  if (!turnBaseline.ok) return turnBaseline;
  const wrapUp = decodeWrapUp(raw);
  if (!wrapUp.ok) return wrapUp;
  const ownerSessionId = optionalString(raw, "ownerSessionId");
  if (!ownerSessionId.ok) return ownerSessionId;
  const ownerPid = optionalFiniteNumber(raw, "ownerPid");
  if (!ownerPid.ok) return ownerPid;
  const intentHash = optionalString(raw, "intentHash");
  if (!intentHash.ok) return intentHash;
  const cleanupPending = optionalBoolean(raw, "cleanupPending");
  if (!cleanupPending.ok) return cleanupPending;
  const comparisonGroupId = optionalString(raw, "comparisonGroupId");
  if (!comparisonGroupId.ok) return comparisonGroupId;
  const comparisonModel = optionalString(raw, "comparisonModel");
  if (!comparisonModel.ok) return comparisonModel;
  const comparisonDescription = optionalString(raw, "comparisonDescription");
  if (!comparisonDescription.ok) return comparisonDescription;
  const comparisonDelivered = optionalBoolean(raw, "comparisonDelivered");
  if (!comparisonDelivered.ok) return comparisonDelivered;
  const comparisonPartialDelivered = optionalBoolean(raw, "comparisonPartialDelivered");
  if (!comparisonPartialDelivered.ok) return comparisonPartialDelivered;
  const rawStatus = optionalString(raw, "rawStatus");
  if (!rawStatus.ok) return rawStatus;
  const resultValid = optionalBoolean(raw, "resultValid");
  if (!resultValid.ok) return resultValid;
  const durableRequestId = optionalString(raw, "durableRequestId");
  if (!durableRequestId.ok) return durableRequestId;
  const durableStore = optionalString(raw, "durableStore");
  if (!durableStore.ok) return durableStore;
  const completedAt = optionalFiniteNumber(raw, "completedAt");
  if (!completedAt.ok) return completedAt;
  const tokensPerSecond = optionalFiniteNumber(raw, "tokensPerSecond");
  if (!tokensPerSecond.ok) return tokensPerSecond;
  const resultText = optionalString(raw, "resultText");
  if (!resultText.ok) return resultText;
  const background = optionalBoolean(raw, "background");
  if (!background.ok) return background;

  const sessionRef =
    sessionRefRaw.value !== undefined
      ? parseSessionFilePath(sessionRefRaw.value)
      : undefined;

  let child: ChildRef;
  if (runtime === "claude") {
    const conversationSlug =
      conversationIdRaw.value !== undefined
        ? parseConversationSlug(conversationIdRaw.value)
        : undefined;
    child = {
      kind: "terminal-claude",
      ...(backend !== undefined ? { backend } : {}),
      ...(handle !== undefined ? { handle } : {}),
      ...(paneId.value !== undefined ? { paneId: paneId.value } : {}),
      ...(claudeSessionId.value !== undefined
        ? { claudeSessionId: claudeSessionId.value }
        : {}),
      ...(conversationSlug !== undefined ? { conversationId: conversationSlug } : {}),
      ...(sessionRef !== undefined ? { sessionRef } : {}),
    };
  } else if (backend === "durable") {
    const durableConvId =
      conversationIdRaw.value !== undefined
        ? parseDurableConversationId(conversationIdRaw.value)
        : undefined;
    child = {
      kind: "durable",
      binding:
        durableConvId !== undefined
          ? { kind: "created", durableConversationId: durableConvId }
          : { kind: "unsubmitted" },
      ...(durableRequestId.value !== undefined
        ? { durableRequestId: durableRequestId.value }
        : {}),
      ...(durableStore.value !== undefined
        ? { durableStore: durableStore.value }
        : {}),
      ...(sessionRef !== undefined ? { sessionRef } : {}),
      ...(runtime === "pi" ? { runtime } : {}),
    };
  } else if (
    backend === "tmux" ||
    backend === "herdr" ||
    backend === "terminal" ||
    handle !== undefined ||
    paneId.value !== undefined
  ) {
    const conversationSlug =
      conversationIdRaw.value !== undefined
        ? parseConversationSlug(conversationIdRaw.value)
        : undefined;
    child = {
      kind: "terminal-pi",
      ...(backend !== undefined && backend !== "sdk" ? { backend } : {}),
      ...(handle !== undefined ? { handle } : {}),
      ...(paneId.value !== undefined ? { paneId: paneId.value } : {}),
      ...(conversationSlug !== undefined ? { conversationId: conversationSlug } : {}),
      ...(sessionRef !== undefined ? { sessionRef } : {}),
      ...(runtime === "pi" ? { runtime } : {}),
    };
  } else {
    const conversationSlug =
      conversationIdRaw.value !== undefined
        ? parseConversationSlug(conversationIdRaw.value)
        : undefined;
    child = {
      kind: "sdk",
      ...(backend === "sdk" ? { backend } : {}),
      ...(conversationSlug !== undefined ? { conversationId: conversationSlug } : {}),
      ...(sessionRef !== undefined ? { sessionRef } : {}),
      ...(durableRequestId.value !== undefined
        ? { durableRequestId: durableRequestId.value }
        : {}),
      ...(durableStore.value !== undefined
        ? { durableStore: durableStore.value }
        : {}),
      ...(runtime === "pi" ? { runtime } : {}),
    };
  }

  const terminalMeta = buildTerminalMetadata(
    completedAt.value,
    reportedStatus,
    rawStatus.value,
    resultValid.value,
  );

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
      state = {
        status,
        ...terminalMeta,
      };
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
    ...(agentType.value !== undefined ? { agentType: agentType.value } : {}),
    ...(description.value !== undefined ? { description: description.value } : {}),
    ...(sessionName.value !== undefined ? { sessionName: sessionName.value } : {}),
    ...(startedAt.value !== undefined ? { startedAt: startedAt.value } : {}),
    ...(piDir.value !== undefined ? { piDir: piDir.value } : {}),
    ...(dir.value !== undefined ? { dir: dir.value } : {}),
    ...(cwd.value !== undefined ? { cwd: cwd.value } : {}),
    ...(background.value !== undefined ? { background: background.value } : {}),
    ...(maxTurns.value !== undefined ? { maxTurns: maxTurns.value } : {}),
    ...(timeoutMinutes.value !== undefined ? { timeoutMinutes: timeoutMinutes.value } : {}),
    ...(timeoutMs.value !== undefined ? { timeoutMs: timeoutMs.value } : {}),
    ...(maxRetries.value !== undefined ? { maxRetries: maxRetries.value } : {}),
    ...(retryCount.value !== undefined ? { retryCount: retryCount.value } : {}),
    ...(nextRetryAt.value !== undefined ? { nextRetryAt: nextRetryAt.value } : {}),
    ...(lastRetryReason.value !== undefined ? { lastRetryReason: lastRetryReason.value } : {}),
    ...(turnBaseline.value !== undefined ? { turnBaseline: turnBaseline.value } : {}),
    ...(wrapUp.value !== undefined ? { wrapUp: wrapUp.value } : {}),
    ...(ownerSessionId.value !== undefined ? { ownerSessionId: ownerSessionId.value } : {}),
    ...(ownerLeafId !== undefined ? { ownerLeafId } : {}),
    ...(ownerPid.value !== undefined ? { ownerPid: ownerPid.value } : {}),
    ...(intentHash.value !== undefined ? { intentHash: intentHash.value } : {}),
    ...(cleanupPending.value !== undefined ? { cleanupPending: cleanupPending.value } : {}),
    ...(cleanupPhase !== undefined ? { cleanupPhase } : {}),
    ...(comparisonGroupId.value !== undefined ? { comparisonGroupId: comparisonGroupId.value } : {}),
    ...(comparisonModel.value !== undefined ? { comparisonModel: comparisonModel.value } : {}),
    ...(comparisonDescription.value !== undefined
      ? { comparisonDescription: comparisonDescription.value }
      : {}),
    ...(comparisonIndex !== undefined ? { comparisonIndex } : {}),
    ...(comparisonDelivered.value !== undefined
      ? { comparisonDelivered: comparisonDelivered.value }
      : {}),
    ...(comparisonPartialDelivered.value !== undefined
      ? { comparisonPartialDelivered: comparisonPartialDelivered.value }
      : {}),
    ...(tokensPerSecond.value !== undefined ? { tokensPerSecond: tokensPerSecond.value } : {}),
    ...(unknownFields !== undefined ? { unknownFields } : {}),
  });
}

export function encodeTaskRecord(record: TaskRecord): TaskSessionHistoryEntry {
  const out: Record<string, unknown> = {
    ...(record.unknownFields ?? {}),
    id: record.id,
    status: record.state.status,
  };

  if (record.agentType !== undefined) out.agentType = record.agentType;
  if (record.description !== undefined) out.description = record.description;
  if (record.sessionName !== undefined) out.sessionName = record.sessionName;
  if (record.startedAt !== undefined) out.startedAt = record.startedAt;
  if (record.piDir !== undefined) out.piDir = record.piDir;
  if (record.dir !== undefined) out.dir = record.dir;
  if (record.cwd !== undefined) out.cwd = record.cwd;
  if (record.background !== undefined) out.background = record.background;

  switch (record.child.kind) {
    case "durable":
      out.backend = "durable";
      if (record.child.runtime !== undefined) out.runtime = record.child.runtime;
      if (record.child.binding.kind === "created") {
        out.conversationId = record.child.binding.durableConversationId;
      }
      if (record.child.durableRequestId !== undefined) {
        out.durableRequestId = record.child.durableRequestId;
      }
      if (record.child.durableStore !== undefined) {
        out.durableStore = record.child.durableStore;
      }
      if (record.child.sessionRef !== undefined) {
        out.sessionRef = record.child.sessionRef;
      }
      break;
    case "terminal-pi":
      if (record.child.backend !== undefined) out.backend = record.child.backend;
      if (record.child.runtime !== undefined) out.runtime = record.child.runtime;
      if (record.child.handle !== undefined) out.handle = record.child.handle;
      if (record.child.paneId !== undefined) out.paneId = record.child.paneId;
      if (record.child.conversationId !== undefined) {
        out.conversationId = record.child.conversationId;
      }
      if (record.child.sessionRef !== undefined) out.sessionRef = record.child.sessionRef;
      break;
    case "terminal-claude":
      out.runtime = "claude";
      if (record.child.backend !== undefined) out.backend = record.child.backend;
      if (record.child.handle !== undefined) out.handle = record.child.handle;
      if (record.child.paneId !== undefined) out.paneId = record.child.paneId;
      if (record.child.claudeSessionId !== undefined) {
        out.claudeSessionId = record.child.claudeSessionId;
      }
      if (record.child.conversationId !== undefined) {
        out.conversationId = record.child.conversationId;
      }
      if (record.child.sessionRef !== undefined) out.sessionRef = record.child.sessionRef;
      break;
    case "sdk":
      if (record.child.backend !== undefined) out.backend = record.child.backend;
      if (record.child.runtime !== undefined) out.runtime = record.child.runtime;
      if (record.child.conversationId !== undefined) {
        out.conversationId = record.child.conversationId;
      }
      if (record.child.sessionRef !== undefined) out.sessionRef = record.child.sessionRef;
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

  if (record.maxTurns !== undefined) out.maxTurns = record.maxTurns;
  if (record.timeoutMinutes !== undefined) out.timeoutMinutes = record.timeoutMinutes;
  if (record.timeoutMs !== undefined) out.timeoutMs = record.timeoutMs;
  if (record.maxRetries !== undefined) out.maxRetries = record.maxRetries;
  if (record.retryCount !== undefined) out.retryCount = record.retryCount;
  if (record.nextRetryAt !== undefined) out.nextRetryAt = record.nextRetryAt;
  if (record.lastRetryReason !== undefined) out.lastRetryReason = record.lastRetryReason;
  if (record.turnBaseline !== undefined) out.turnBaseline = record.turnBaseline;
  if (record.wrapUp !== undefined) out.wrapUp = record.wrapUp;
  if (record.ownerSessionId !== undefined) out.ownerSessionId = record.ownerSessionId;
  if (record.ownerLeafId !== undefined) out.ownerLeafId = record.ownerLeafId;
  if (record.ownerPid !== undefined) out.ownerPid = record.ownerPid;
  if (record.intentHash !== undefined) out.intentHash = record.intentHash;
  if (record.cleanupPending !== undefined) out.cleanupPending = record.cleanupPending;
  if (record.cleanupPhase !== undefined) out.cleanupPhase = record.cleanupPhase;
  if (record.comparisonGroupId !== undefined) out.comparisonGroupId = record.comparisonGroupId;
  if (record.comparisonModel !== undefined) out.comparisonModel = record.comparisonModel;
  if (record.comparisonDescription !== undefined) {
    out.comparisonDescription = record.comparisonDescription;
  }
  if (record.comparisonIndex !== undefined) out.comparisonIndex = record.comparisonIndex;
  if (record.comparisonDelivered !== undefined) {
    out.comparisonDelivered = record.comparisonDelivered;
  }
  if (record.comparisonPartialDelivered !== undefined) {
    out.comparisonPartialDelivered = record.comparisonPartialDelivered;
  }
  if (record.tokensPerSecond !== undefined) out.tokensPerSecond = record.tokensPerSecond;

  return out as unknown as TaskSessionHistoryEntry;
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
