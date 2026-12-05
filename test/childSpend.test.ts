import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { recordChildSpend } from "../src/lifecycle/child-spend.js";
import type { DurableUsage } from "../src/subagent/durable.js";

function usage(cost: number, tokens: number): DurableUsage {
  const totals = {
    inputTokens: tokens, outputTokens: 0, totalTokens: tokens, costTotal: cost,
    cacheReadTokens: 0, cacheWriteTokens: 0,
  };
  return { models: { "anthropic/claude-x": totals }, tools: {}, totals };
}

function host() {
  const entries: unknown[] = [];
  return {
    entries,
    appendUsage(record: { kind: string; provider: string; model: string; usage: unknown; note?: string }) {
      entries.push({ type: "usage", ...record });
    },
  };
}

describe("recordChildSpend", () => {
  it("books each model once, attributed to the task", () => {
    const pi = host();
    recordChildSpend(pi, pi.entries, "t1", usage(0.5, 100));
    assert.equal(pi.entries.length, 1);
    assert.deepEqual(pi.entries[0], {
      type: "usage", kind: "subagent", provider: "anthropic", model: "claude-x", note: "t1",
      usage: {
        input: 100, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 100,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.5 },
      },
    });
  });

  it("books only the growth of a cumulative ledger, and nothing when unchanged", () => {
    const pi = host();
    recordChildSpend(pi, pi.entries, "t1", usage(0.5, 100));
    recordChildSpend(pi, pi.entries, "t1", usage(0.5, 100));
    recordChildSpend(pi, pi.entries, "t1", usage(0.8, 160));
    const booked = pi.entries.map((e) => (e as { usage: { totalTokens: number } }).usage.totalTokens);
    assert.deepEqual(booked, [100, 60]);
  });

  it("keeps tasks apart and tolerates a host without appendUsage", () => {
    const pi = host();
    recordChildSpend(pi, pi.entries, "t1", usage(0.5, 100));
    recordChildSpend(pi, pi.entries, "t2", usage(0.5, 100));
    assert.equal(pi.entries.length, 2);
    assert.doesNotThrow(() => recordChildSpend({}, [], "t1", usage(1, 1)));
  });
});
