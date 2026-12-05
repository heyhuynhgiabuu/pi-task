import type { Usage } from "@earendil-works/pi-ai";
import type { DurableUsage, DurableUsageTotals } from "../subagent/durable.js";

/** `pi.appendUsage()` exists from pi 1.8.0; the declared peer range still admits older hosts. */
export interface UsageRecorder {
  appendUsage?: (record: {
    kind: string;
    provider: string;
    model: string;
    usage: Usage;
    note?: string;
  }) => void;
}

interface RecordedEntry {
  type?: string;
  kind?: string;
  note?: string;
  provider?: string;
  model?: string;
  usage?: Usage;
}

export const CHILD_SPEND_KIND = "subagent";

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

function toUsage(totals: DurableUsageTotals): Usage {
  return {
    input: totals.inputTokens,
    output: totals.outputTokens,
    cacheRead: totals.cacheReadTokens ?? 0,
    cacheWrite: totals.cacheWriteTokens ?? 0,
    totalTokens: totals.totalTokens,
    // Only `total` survives the durable ledger summary; pi's footer reads only that.
    cost: { ...ZERO_COST, total: totals.costTotal },
  };
}

function notYetRecorded(current: DurableUsageTotals, recorded: Usage | undefined): DurableUsageTotals | undefined {
  const delta: DurableUsageTotals = {
    inputTokens: current.inputTokens - (recorded?.input ?? 0),
    outputTokens: current.outputTokens - (recorded?.output ?? 0),
    totalTokens: current.totalTokens - (recorded?.totalTokens ?? 0),
    costTotal: current.costTotal - (recorded?.cost.total ?? 0),
    cacheReadTokens: (current.cacheReadTokens ?? 0) - (recorded?.cacheRead ?? 0),
    cacheWriteTokens: (current.cacheWriteTokens ?? 0) - (recorded?.cacheWrite ?? 0),
  };
  return delta.totalTokens > 0 || delta.costTotal > 0 ? delta : undefined;
}

/**
 * Book a durable child's spend on the parent session. The child ledger is
 * cumulative per conversation, so retries, reopens and restart recovery would
 * count the same tokens again; what the parent session already holds under this
 * task id is subtracted, which also survives a restart.
 */
export function recordChildSpend(
  host: object,
  sessionEntries: readonly unknown[],
  taskId: string,
  usage: DurableUsage | undefined,
): void {
  const pi: UsageRecorder = host;
  if (!usage || typeof pi.appendUsage !== "function") return;
  const recorded = new Map<string, Usage>();
  for (const raw of sessionEntries) {
    const entry = raw as RecordedEntry;
    if (entry.type !== "usage" || entry.kind !== CHILD_SPEND_KIND || entry.note !== taskId) continue;
    if (!entry.usage || !entry.provider || !entry.model) continue;
    const key = `${entry.provider}/${entry.model}`;
    const prior = recorded.get(key);
    recorded.set(key, prior ? addUsage(prior, entry.usage) : entry.usage);
  }
  for (const [key, totals] of Object.entries(usage.models)) {
    const delta = notYetRecorded(totals, recorded.get(key));
    const split = key.indexOf("/");
    if (!delta || split <= 0) continue;
    pi.appendUsage?.({
      kind: CHILD_SPEND_KIND,
      provider: key.slice(0, split),
      model: key.slice(split + 1),
      usage: toUsage(delta),
      note: taskId,
    });
  }
}

function addUsage(a: Usage, b: Usage): Usage {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    totalTokens: a.totalTokens + b.totalTokens,
    cost: { ...ZERO_COST, total: a.cost.total + b.cost.total },
  };
}
