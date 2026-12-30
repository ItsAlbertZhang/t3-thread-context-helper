import { test } from "node:test";
import assert from "node:assert/strict";
import { Tree } from "../src/tree.ts";
import { Upstream } from "../src/upstream.ts";
import { ContextService } from "../src/service.ts";
import { resolve } from "../src/usage.ts";
import { thread, projection, shell, at } from "./fixtures.ts";

test("a different event log invalidates the current replay cursor", () => {
  const tree = new Tree();
  tree.reset(shell());
  assert.throws(
    () => tree.apply({ kind: "synchronized", eventLogId: "replacement" }),
    /resync/,
  );
});

test("a running settled child sees new compaction even without a Shell update", async () => {
  const u = new Upstream("http://localhost", "unused");
  u.tree.reset(
    shell([
      thread("main"),
      { ...thread("child", "main"), activityRunStatus: "running" },
    ]),
  );
  u.state = "ready";
  let now = 0;
  const service = new ContextService(u, () => now);
  u.slice = async (id) => projection(id);
  u.window = async (id) => ({
    projection: {
      ...projection(id),
      visibleTurnItems: now
        ? [
            {
              item: {
                type: "compaction",
                status: "completed",
                afterTokenCount: 40,
                updatedAt: "2026-12-20T00:00:25Z",
              },
            },
          ]
        : [],
    },
    hasMoreHistory: false,
    etag: undefined,
  });
  assert.equal((await service.get("child")).context?.usedTokens, 600);
  now = 60000;
  assert.equal((await service.get("child")).context?.usedTokens, 40);
});

test("sidebar order follows pins and drags, with creation order inside each branch", () => {
  const tree = new Tree();
  const older = "2026-12-10T00:00:00Z";
  tree.reset(
    shell([
      { ...thread("a"), createdAt: older, updatedAt: "2026-12-24T00:00:00Z" },
      { ...thread("first", "a", "a"), createdAt: older },
      thread("second", "a", "a"),
      { ...thread("b"), projectId: "other" },
      { ...thread("manual"), activeOrderKey: "0an" },
      { ...thread("p"), pinnedAt: at, pinOrderKey: "x" },
      { ...thread("q"), pinnedAt: at, pinOrderKey: "d" },
    ]),
  );
  const ids = () => tree.rows().map((r) => r.threadId);
  assert.deepEqual(ids(), ["q", "p", "manual", "b", "a", "second", "first"]);
  tree.apply({
    kind: "thread.patched",
    sequence: 2,
    threadId: "manual",
    patch: { activeOrderKey: "n" },
  });
  assert.deepEqual(ids(), ["q", "p", "b", "a", "second", "first", "manual"]);
});

test("all 98 descendants stay visible under eight roots, including 94 settled rows", () => {
  const tree = new Tree();
  const roots = Array.from({ length: 8 }, (_, i) =>
    thread("r" + i, null, "r" + i),
  );
  tree.reset(shell(roots));
  const children = Array.from({ length: 68 }, (_, i) => ({
    ...thread("c" + i, "r0", "r0"),
    settledOverride: i < 4 ? null : "settled",
  }));
  tree.merge({
    snapshotSequence: 1,
    threads: [
      ...children,
      ...Array.from({ length: 30 }, (_, i) => thread("g" + i, "c" + i, "r0")),
    ],
  });
  const rows = tree.rows();
  assert.equal(rows.length, 106);
  assert.equal(rows.filter((r) => r.depth === 2).length, 30);
  assert.equal(rows.filter((r) => r.settled).length, 94);
});
test("settling parent promotes only the ordinary fork, and deletion beats a late family", () => {
  const tree = new Tree();
  const fork = {
    ...thread("f", "main"),
    settledOverride: null,
    lineage: { ...thread("f", "main").lineage, relationshipToParent: "fork" },
  };
  const side = {
    ...fork,
    id: "s",
    lineage: { ...fork.lineage, sideChat: true },
  };
  tree.reset(
    shell([
      thread("main"),
      fork,
      side,
      {
        ...thread("step"),
        lineage: { ...thread("step").lineage, workflowStep: true },
      },
    ]),
  );
  const depths = () => tree.rows().map((x) => [x.threadId, x.depth]);
  assert.deepEqual(depths(), [
    ["main", 0],
    ["f", 1],
    ["s", 1],
  ]);
  const patch = {
    kind: "thread.patched",
    threadId: "main",
    patch: { settledOverride: "settled" },
  };
  tree.apply({ ...patch, sequence: 2 });
  assert.deepEqual(depths(), [["f", 0]]);
  tree.apply({ ...patch, sequence: 3, patch: { settledOverride: null } });
  tree.apply({ kind: "thread.removed", threadId: "f", sequence: 4 });
  tree.merge({ snapshotSequence: 2, threads: [fork] });
  assert.deepEqual(depths(), [
    ["main", 0],
    ["s", 1],
  ]);
});
test("rollback and switch precede compaction, with ties going to the report", () => {
  const p = projection();
  const later = "2026-12-21T00:00:00Z";
  const compact = {
    type: "compaction",
    status: "completed",
    afterTokenCount: 38,
    updatedAt: later,
  };
  const base = {
    ...p,
    runs: [{ id: "r", status: "rolled_back" }],
    attempts: [{ id: "a", runId: "r" }],
    providerTurns: [
      ...p.providerTurns,
      ...[
        { providerThreadId: "retired", runAttemptId: null },
        { providerThreadId: "active", runAttemptId: "a" },
      ].map((t) => ({
        ...t,
        tokenUsage: { usedTokens: 900, updatedAt: later },
      })),
    ],
  };
  const result = (item: unknown) =>
    resolve({ ...base, visibleTurnItems: [{ item }] }).summary.context;
  assert.equal(result(compact)?.remainingTokens, 962);
  assert.equal(result({ ...compact, updatedAt: at })?.usedPercentage, 60);
  assert.equal(result({ ...compact, afterTokenCount: null }), null);
});
test("missing usage, inherited fork report and zero with unknown ceiling remain distinct", () => {
  const p = { ...projection(), providerTurns: [] };
  assert.equal(resolve(p).summary.context, null);
  const fork = {
    ...p,
    thread: {
      ...p.thread,
      forkedFrom: { type: "run", threadId: "src", runId: "r" },
    },
    contextTransfers: [
      {
        type: "fork",
        sourceThreadId: "src",
        targetThreadId: "main",
        sourcePoint: { runId: "r" },
        sourceProviderInstanceId: "test",
        status: "pending",
        sourceTokenUsage: { usedTokens: 90, updatedAt: at },
      },
    ],
  };
  assert.equal(resolve(fork).summary.context?.usedTokens, 90);
  const result = resolve({
    ...fork,
    providerThreads: [
      { id: "active", updatedAt: at, contextUsage: { usedTokens: 0 } },
    ],
  }).summary.context;
  assert.equal(result?.usedTokens, 0);
  assert.equal(result?.usedPercentage, null);
});
