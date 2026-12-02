import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  decodeTaskRecord,
  encodeTaskRecord,
  KNOWN_HISTORY_KEYS,
  mergeTaskHistoryFields,
  type HistoryClearableField,
  type TaskRecord,
  type TaskRecordDecodeError,
} from "./domain/lifecycle.js";
import { deriveTaskResultText, truncateResultText } from "./result-passing.js";
import { isTerminalHandle, type TerminalHandle } from "./subagent/terminalBackend.js";
import type { RegistryEntry, TaskSessionHistoryEntry } from "./types.js";

const ARTIFACTS_DIR = "artifacts";
const TASK_SESSIONS_REGISTRY = "task-sessions.json";
const TASK_REGISTRY = "task-registry.json";
const TASK_SESSION_HISTORY = "task-session-history.json";

export interface TaskSessionRegistryEntry {
  task_id: string;
  updated_at: string;
}

export type DurableStateFailure = "read" | "parse" | "shape";

/** A durable state file exists but cannot safely participate in a read. */
export class DurableStateError extends Error {
  readonly file: string;
  readonly reason: DurableStateFailure;

  constructor(file: string, reason: DurableStateFailure) {
    super(`Unreadable durable state: ${basename(file)} (${reason}).`);
    this.name = "DurableStateError";
    this.file = file;
    this.reason = reason;
  }
}

function ensureDir(path: string): void {
  mkdirSync(path, { recursive: true });
}

type DurableJsonRead =
  | { kind: "missing" }
  | { kind: "valid"; value: unknown }
  | { kind: "unreadable"; reason: DurableStateFailure };

function readJsonFile(file: string): DurableJsonRead {
  if (!existsSync(file)) return { kind: "missing" };

  let raw: string;
  try {
    raw = readFileSync(file, "utf-8");
  } catch {
    return { kind: "unreadable", reason: "read" };
  }
  try {
    return { kind: "valid", value: JSON.parse(raw) as unknown };
  } catch {
    return { kind: "unreadable", reason: "parse" };
  }
}

function readDurableJson(file: string): unknown | undefined {
  const result = readJsonFile(file);
  if (result.kind === "missing") return undefined;
  if (result.kind === "unreadable") {
    throw new DurableStateError(file, result.reason);
  }
  return result.value;
}

function unreadableShape(file: string): never {
  throw new DurableStateError(file, "shape");
}

const LOCK_STALE_MS = 5 * 60 * 1000;
const LOCK_WAIT_MS = 25;
const LOCK_TIMEOUT_MS = 30 * 1000;

function writeJsonFile(file: string, value: unknown): void {
  ensureDir(dirname(file));
  const temporary = join(
    dirname(file),
    `.${basename(file)}.${process.pid}.${randomUUID()}.tmp`,
  );
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf-8");
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function withFileLock<T>(file: string, action: () => T): T {
  const lock = `${file}.lock`;
  const token = randomUUID();
  const owner = `${process.pid}:${token}`;
  const started = Date.now();
  let acquired = false;
  ensureDir(dirname(file));

  while (!acquired) {
    try {
      mkdirSync(lock);
      try {
        writeFileSync(join(lock, "owner"), owner, "utf-8");
      } catch (error) {
        rmSync(lock, { recursive: true, force: true });
        throw error;
      }
      acquired = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
          let ownerAlive = false;
          try {
            const ownerPid = Number.parseInt(
              readFileSync(join(lock, "owner"), "utf-8").split(":", 1)[0] ?? "",
              10,
            );
            if (Number.isInteger(ownerPid) && ownerPid > 0) {
              try {
                process.kill(ownerPid, 0);
                ownerAlive = true;
              } catch (probeError) {
                ownerAlive = (probeError as NodeJS.ErrnoException).code !== "ESRCH";
              }
            }
          } catch {
            // A lock without an owner marker can be reclaimed after a crash.
          }
          if (!ownerAlive) {
            // Rename before removing so a releasing stale owner cannot remove
            // a replacement lock created by another waiter.
            const staleLock = `${lock}.stale.${process.pid}.${randomUUID()}`;
            try {
              renameSync(lock, staleLock);
              rmSync(staleLock, { recursive: true, force: true });
              continue;
            } catch {
              // Another waiter won the race; retry the normal acquisition path.
            }
          }
        }
      } catch {
        // The owner may have released the lock between stat and cleanup.
      }
      if (Date.now() - started >= LOCK_TIMEOUT_MS) {
        throw new Error(`Timed out acquiring persistence lock: ${lock}`);
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, LOCK_WAIT_MS);
    }
  }

  try {
    return action();
  } finally {
    try {
      if (readFileSync(join(lock, "owner"), "utf-8") === owner) {
        rmSync(lock, { recursive: true, force: true });
      }
    } catch {
      // A stale-lock reaper may have already moved this lock aside.
    }
  }
}

export function normalizeConversationId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 80);
  return normalized.length > 0 ? normalized : undefined;
}

function getArtifactDir(piDir: string): string {
  return join(piDir, ARTIFACTS_DIR);
}

function getTaskSessionsRegistryPath(piDir: string): string {
  return join(getArtifactDir(piDir), TASK_SESSIONS_REGISTRY);
}

function parseTaskSessionsRegistry(
  file: string,
  parsed: unknown,
): Record<string, TaskSessionRegistryEntry> {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    unreadableShape(file);
  }
  const out: Record<string, TaskSessionRegistryEntry> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const record = value as Record<string, unknown>;
    if (typeof record.task_id !== "string") continue;
    out[key] = {
      task_id: record.task_id,
      updated_at:
        typeof record.updated_at === "string"
          ? record.updated_at
          : new Date(0).toISOString(),
    };
  }
  return out;
}

export function readTaskSessionsRegistry(
  piDir: string,
): Record<string, TaskSessionRegistryEntry> {
  const file = getTaskSessionsRegistryPath(piDir);
  const parsed = readDurableJson(file);
  return parsed === undefined ? {} : parseTaskSessionsRegistry(file, parsed);
}

export function writeTaskSessionsRegistry(
  piDir: string,
  registry: Record<string, TaskSessionRegistryEntry>,
): void {
  const file = getTaskSessionsRegistryPath(piDir);
  withFileLock(file, () => writeJsonFile(file, registry));
}

/** Apply a conversation-map update while holding its cross-process lock. */
export function updateTaskSessionsRegistry(
  piDir: string,
  update: (
    registry: Record<string, TaskSessionRegistryEntry>,
  ) => Record<string, TaskSessionRegistryEntry>,
): Record<string, TaskSessionRegistryEntry> {
  const file = getTaskSessionsRegistryPath(piDir);
  return withFileLock(file, () => {
    const parsed = readDurableJson(file);
    const current = parsed === undefined ? {} : parseTaskSessionsRegistry(file, parsed);
    const next = update(current);
    writeJsonFile(file, next);
    return next;
  });
}

function getRegistryPath(piDir: string): string {
  return join(piDir, TASK_REGISTRY);
}

export function migrateRegistryEntry(entry: Record<string, unknown> | RegistryEntry): RegistryEntry {
  const migrated: Record<string, unknown> = { ...(entry as unknown as Record<string, unknown>) };
  const legacyPaneId = migrated.paneId;
  const existingHandle = migrated.handle;

  if (!isTerminalHandle(existingHandle)) {
    if (typeof legacyPaneId === "string" && legacyPaneId.length > 0) {
      migrated.handle = { backend: "tmux", resourceId: legacyPaneId } satisfies TerminalHandle;
    } else {
      delete migrated.handle;
    }
  }

  if (isTerminalHandle(migrated.handle)) {
    migrated.backend = migrated.handle.backend;
  }
  delete migrated.paneId;
  return migrated as unknown as RegistryEntry;
}

export function readRegistry(piDir: string): RegistryEntry[] {
  const file = getRegistryPath(piDir);
  const parsed = readDurableJson(file);
  if (parsed === undefined) return [];
  if (!Array.isArray(parsed)) unreadableShape(file);
  return parsed
    .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
    .map((entry) => migrateRegistryEntry(entry));
}

export function writeRegistry(piDir: string, entries: RegistryEntry[]): void {
  const file = getRegistryPath(piDir);
  withFileLock(file, () =>
    writeJsonFile(file, entries.map((entry) => migrateRegistryEntry(entry))),
  );
}

/** Apply a registry update while holding the cross-process persistence lock. */
export function updateRegistry(
  piDir: string,
  update: (entries: RegistryEntry[]) => RegistryEntry[],
): RegistryEntry[] {
  const file = getRegistryPath(piDir);
  return withFileLock(file, () => {
    const parsed = readDurableJson(file);
    if (parsed !== undefined && !Array.isArray(parsed)) unreadableShape(file);
    const current = parsed === undefined
      ? []
      : parsed
          .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
          .map((entry) => migrateRegistryEntry(entry));
    const next = update(current);
    writeJsonFile(file, next.map((entry) => migrateRegistryEntry(entry)));
    return next;
  });
}

function getTaskSessionHistoryPath(piDir: string): string {
  return join(piDir, TASK_SESSION_HISTORY);
}

function parseTaskSessionHistory(parsed: unknown): TaskSessionHistoryEntry[] {
  return decodeTaskHistoryRecords(parsed).map(encodeTaskRecord);
}

const MAX_REPORTED_UNDECODABLE_ROWS = 256;
const reportedUndecodableHistoryRows = new Set<string>();

function reportUndecodableHistoryRow(
  raw: unknown,
  error: TaskRecordDecodeError,
): void {
  const rowId =
    isHistoryObject(raw) && typeof raw.id === "string" && raw.id.length > 0
      ? raw.id
      : "<unknown>";
  if (reportedUndecodableHistoryRows.has(rowId)) return;
  if (reportedUndecodableHistoryRows.size >= MAX_REPORTED_UNDECODABLE_ROWS) return;
  reportedUndecodableHistoryRows.add(rowId);
  const reason =
    error.reason === "invalid_field" ? `${error.reason}:${error.field}` : error.reason;
  console.error(`[pi-task] Skipped undecodable task history row (${rowId}): ${reason}.`);
}

function decodeTaskHistoryRecords(parsed: unknown): TaskRecord[] {
  if (!Array.isArray(parsed)) return [];
  // The history file is persisted state: drop undecodable elements (null,
  // non-objects, invalid records) at this single ingest point without
  // crashing startup or modifying the file on disk.
  const records: TaskRecord[] = [];
  for (const item of parsed) {
    const decoded = decodeTaskRecord(item);
    if (decoded.ok) records.push(decoded.value);
    else reportUndecodableHistoryRow(item, decoded.error);
  }
  return records;
}

export function readTaskHistoryRecords(piDir: string): TaskRecord[] {
  const file = getTaskSessionHistoryPath(piDir);
  const parsed = readDurableJson(file);
  if (parsed === undefined) return [];
  if (!Array.isArray(parsed)) unreadableShape(file);
  return decodeTaskHistoryRecords(parsed);
}

export function findTaskHistoryRecord(
  piDir: string,
  taskId: string,
): TaskRecord | undefined {
  return readTaskHistoryRecords(piDir).find((record) => record.id === taskId);
}

export function readTaskSessionHistory(piDir: string): TaskSessionHistoryEntry[] {
  const file = getTaskSessionHistoryPath(piDir);
  const parsed = readDurableJson(file);
  if (parsed === undefined) return [];
  if (!Array.isArray(parsed)) unreadableShape(file);
  return parseTaskSessionHistory(parsed);
}

export interface UpsertTaskSessionHistoryOptions {
  clear?: readonly HistoryClearableField[];
}

/**
 * A settled task records its own final text, so `results_from` can inject it
 * without re-parsing a session file — including after a parent restart. Only a
 * `done` record keeps one: a cancelled or timed-out run's last complete
 * assistant turn belongs to earlier work, not to its result, and a fresh run
 * of a reused id must not inherit the previous run's answer. Derivation runs
 * before the lock so no session file is read while history is locked.
 *
 * Clearing is expressed as an explicit list of field names rather than setting
 * `{ resultText: undefined }`, because the merge ignores `undefined` fields.
 */
function withSettledResultText(
  entry: TaskSessionHistoryEntry,
  requestedClear: readonly HistoryClearableField[] = [],
): { record: TaskSessionHistoryEntry; clear: readonly HistoryClearableField[] } {
  const clear = new Set<HistoryClearableField>(requestedClear);
  if (entry.status !== "done") {
    clear.add("resultText");
    const { resultText: _drop, ...rest } = entry;
    return { record: rest as TaskSessionHistoryEntry, clear: [...clear] };
  }
  // An explicitly supplied value wins: a durable or Claude child has no pi
  // session file to derive from, so its caller records the answer itself.
  if (entry.resultText !== undefined) {
    clear.delete("resultText");
    return { record: entry, clear: [...clear] };
  }
  const derived = deriveTaskResultText(entry);
  if (derived) {
    clear.delete("resultText");
    return {
      record: { ...entry, resultText: truncateResultText(derived) },
      clear: [...clear],
    };
  }
  clear.add("resultText");
  const { resultText: _drop, ...rest } = entry;
  return { record: rest as TaskSessionHistoryEntry, clear: [...clear] };
}

function isHistoryObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeIncomingHistoryFields(
  record: TaskSessionHistoryEntry,
): Record<string, unknown> {
  const raw: Record<string, unknown> = {
    ...(record as unknown as Record<string, unknown>),
  };
  // JSON.stringify turned Infinity/NaN timeoutMs into null in v0.19.x; drop
  // non-finite timeoutMs on write so an unbounded timeout does not fail decode.
  if (typeof raw.timeoutMs === "number" && !Number.isFinite(raw.timeoutMs)) {
    delete raw.timeoutMs;
  }
  return raw;
}

export function upsertTaskSessionHistory(
  piDir: string,
  entry: TaskSessionHistoryEntry,
  options?: UpsertTaskSessionHistoryOptions,
): void {
  const file = getTaskSessionHistoryPath(piDir);
  const { record, clear } = withSettledResultText(entry, options?.clear);
  const clearSet = new Set<HistoryClearableField>(clear);
  const incomingRaw = sanitizeIncomingHistoryFields(record);
  withFileLock(file, () => {
    const parsed = readDurableJson(file);
    if (parsed !== undefined && !Array.isArray(parsed)) unreadableShape(file);
    const rawEntries: unknown[] = parsed === undefined ? [] : [...parsed];
    const idx = rawEntries.findIndex(
      (existing) => isHistoryObject(existing) && existing.id === record.id,
    );
    let baseRaw: Record<string, unknown> = {};
    if (idx >= 0 && isHistoryObject(rawEntries[idx])) {
      const existingEntry = rawEntries[idx];
      if (decodeTaskRecord(existingEntry).ok) {
        baseRaw = existingEntry;
      } else {
        // Corrupt/undecodable prior row for this id: keep only safe unknown
        // keys so stale undecodable known fields (e.g. timeoutMs: null or a
        // future backend) cannot poison the new write.
        for (const [key, value] of Object.entries(existingEntry)) {
          if (!KNOWN_HISTORY_KEYS.has(key) && value !== undefined) {
            baseRaw[key] = value;
          }
        }
      }
    }
    const merged = mergeTaskHistoryFields(baseRaw, incomingRaw, clearSet);
    const decoded = decodeTaskRecord(merged);
    if (!decoded.ok) {
      throw new DurableStateError(file, "shape");
    }
    const encoded = encodeTaskRecord(decoded.value);
    if (idx >= 0) {
      rawEntries[idx] = encoded;
    } else {
      rawEntries.push(encoded);
    }
    writeJsonFile(file, rawEntries);
  });
}

/** Fail an unadmitted request only if its inspected history identity is current. */
export function failUnadmittedTaskSessionHistory(
  piDir: string,
  expected: Pick<
    TaskSessionHistoryEntry,
    "id" | "status" | "durableRequestId" | "ownerPid"
  >,
  completedAt: number,
): boolean {
  if (expected.status !== "running") return false;
  const file = getTaskSessionHistoryPath(piDir);
  return withFileLock(file, () => {
    const parsed = readDurableJson(file);
    if (parsed !== undefined && !Array.isArray(parsed)) unreadableShape(file);
    const rawEntries: unknown[] = parsed === undefined ? [] : [...parsed];
    const index = rawEntries.findIndex(
      (entry) => isHistoryObject(entry) && entry.id === expected.id,
    );
    if (index < 0) return false;
    const decodedCurrent = decodeTaskRecord(rawEntries[index]);
    if (!decodedCurrent.ok) return false;
    const current = encodeTaskRecord(decodedCurrent.value);
    if (
      current.status !== expected.status ||
      current.durableRequestId !== expected.durableRequestId ||
      current.ownerPid !== expected.ownerPid
    ) return false;
    const merged = mergeTaskHistoryFields(
      rawEntries[index] as Record<string, unknown>,
      {
        status: "failed",
        reportedStatus: "failure",
        rawStatus: "host-restarted-before-admission",
        resultValid: false,
        completedAt,
      },
      new Set<HistoryClearableField>(["resultText"]),
    );
    const decodedNext = decodeTaskRecord(merged);
    if (!decodedNext.ok) return false;
    rawEntries[index] = encodeTaskRecord(decodedNext.value);
    writeJsonFile(file, rawEntries);
    return true;
  });
}

/** Mark both durable sibling records after a comparison report is delivered. */
export function markComparisonGroupDelivered(
  piDir: string,
  taskIds: readonly string[],
): void {
  const ids = new Set(taskIds);
  const file = getTaskSessionHistoryPath(piDir);
  withFileLock(file, () => {
    const parsed = readDurableJson(file);
    if (parsed !== undefined && !Array.isArray(parsed)) unreadableShape(file);
    const rawEntries: unknown[] = parsed === undefined ? [] : parsed;
    let changed = false;
    const updated = rawEntries.map((entry) => {
      if (
        !isHistoryObject(entry) ||
        typeof entry.id !== "string" ||
        !ids.has(entry.id) ||
        entry.comparisonDelivered === true
      ) {
        return entry;
      }
      changed = true;
      return { ...entry, comparisonDelivered: true };
    });
    if (changed) writeJsonFile(file, updated);
  });
}

/** Mark both durable sibling records after a partial comparison is delivered. */
export function markComparisonGroupPartiallyDelivered(
  piDir: string,
  taskIds: readonly string[],
): void {
  const ids = new Set(taskIds);
  const historyFile = getTaskSessionHistoryPath(piDir);
  withFileLock(historyFile, () => {
    const parsed = readDurableJson(historyFile);
    if (parsed !== undefined && !Array.isArray(parsed)) unreadableShape(historyFile);
    const rawEntries: unknown[] = parsed === undefined ? [] : parsed;
    let changed = false;
    const updated = rawEntries.map((entry) => {
      if (
        !isHistoryObject(entry) ||
        typeof entry.id !== "string" ||
        !ids.has(entry.id) ||
        entry.comparisonPartialDelivered === true
      ) {
        return entry;
      }
      changed = true;
      return { ...entry, comparisonPartialDelivered: true };
    });
    if (changed) writeJsonFile(historyFile, updated);
  });
  updateRegistry(piDir, (entries) => {
    let changed = false;
    const updated = entries.map((entry) => {
      if (!ids.has(entry.id) || entry.comparisonPartialDelivered === true) return entry;
      changed = true;
      return { ...entry, comparisonPartialDelivered: true };
    });
    return changed ? updated : entries;
  });
}

export function findTaskSessionHistory(
  piDir: string,
  taskId: string,
): TaskSessionHistoryEntry | undefined {
  return readTaskSessionHistory(piDir).find((entry) => entry.id === taskId);
}

export interface TaskSessionRefSubject {
  id: string;
  sessionName: string;
  agentType: string;
  sessionRef?: string;
}

/**
 * Resolve a usable transcript path for a task record before handing it to
 * `pi --session`. A stale or missing ref is re-discovered by session name and
 * repaired in durable history — only the ref is written; status and other
 * recorded metadata keep their values.
 */
export function repairTaskSessionRef<T extends TaskSessionRefSubject>(
  piDir: string,
  entry: T,
): T {
  if (entry.sessionRef && existsSync(entry.sessionRef)) return entry;
  // Discover by task id, never by session name: probe roots are id-scoped
  // directories, and a session-name collision (one conversation re-spawned
  // under a new task id) must not adopt the other task's transcript.
  const discovered = findJsonlSessionByName(piDir, entry.id, entry.agentType);
  if (!discovered?.sessionRef) {
    // Nothing discoverable: a stale ref must not survive (existence guards
    // downstream key on sessionRef truthiness and would wave a dead path
    // through to a silent fresh-session resume).
    return { ...entry, sessionRef: undefined } as T;
  }
  const current = findTaskSessionHistory(piDir, entry.id);
  if (current) {
    upsertTaskSessionHistory(piDir, { ...current, sessionRef: discovered.sessionRef });
  }
  return { ...entry, sessionRef: discovered.sessionRef } as T;
}


function sessionFileMatches(file: string, sessionName: string): boolean {
  try {
    const content = readFileSync(file, "utf-8");
    return (
      content.includes(`\"name\":\"${sessionName}\"`) ||
      content.includes(`\"name\": \"${sessionName}\"`)
    );
  } catch {
    return false;
  }
}

export function findJsonlSessionByName(
  piDir: string,
  idOrSessionName: string,
  agentType?: string,
): TaskSessionHistoryEntry | null {
  // Records from older versions can miss fields the type promises
  // (validated here, not in readTaskSessionHistory, because absence is
  // field-specific): require id/sessionName, treat a missing dir as "no
  // recorded root" so the fallback probes take over instead of
  // join(undefined) throwing and killing the whole lookup.
  const history = readTaskSessionHistory(piDir).filter(
    (entry): entry is TaskSessionHistoryEntry =>
      typeof entry.id === "string" &&
      typeof entry.sessionName === "string" &&
      (entry.id === idOrSessionName || entry.sessionName === idOrSessionName) &&
      (!agentType || entry.agentType === agentType),
  );

  for (const historyEntry of history) {
    // Probe the artifact root recorded on the entry first, then the current
    // task layout (issue #21: writers use <piDir>/artifacts/tasks/sessions),
    // then the pre-task-ui legacy root.
    const taskDirs = [
      typeof historyEntry.dir === "string"
        ? join(historyEntry.dir, "sessions", historyEntry.id)
        : undefined,
      join(getArtifactDir(piDir), "tasks", "sessions", historyEntry.id),
      join(getArtifactDir(piDir), "sessions", historyEntry.id),
    ].filter((dir): dir is string => dir !== undefined);
    const uniqueDirs = taskDirs.filter((dir, index) => taskDirs.indexOf(dir) === index);

    for (const taskDir of uniqueDirs) {
      if (!existsSync(taskDir)) continue;
      let files: string[];
      try {
        files = readdirSync(taskDir).filter((name) => name.endsWith(".jsonl"));
      } catch {
        // An unreadable directory must not abort the lookup.
        continue;
      }
      const sessionRef = files
        .map((name) => join(taskDir, name))
        .find((file) => sessionFileMatches(file, historyEntry.sessionName));
      if (!sessionRef) continue;

      return {
        ...historyEntry,
        sessionRef,
      };
    }
  }
  return null;
}
