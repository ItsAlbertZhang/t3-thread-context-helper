import { z } from "zod";

const usage = z.object({
  usedTokens: z.number().nonnegative(),
  maxTokens: z.number().nullish(),
  autoCompactThreshold: z.number().nullish(),
});
const report = usage.extend({ updatedAt: z.string() });
const item = z.object({
  type: z.string(),
  status: z.string().optional(),
  providerThreadId: z.string().nullish(),
  updatedAt: z.string().optional(),
  startedAt: z.string().nullish(),
  completedAt: z.string().nullish(),
  afterTokenCount: z.number().nullish(),
});
const projection = z.object({
  thread: z.object({
    id: z.string(),
    title: z.string(),
    projectId: z.string(),
    activeProviderThreadId: z.string().nullable(),
    modelSelection: z.object({ instanceId: z.string(), model: z.string() }),
    forkedFrom: z
      .object({
        type: z.string(),
        threadId: z.string().optional(),
        runId: z.string().optional(),
      })
      .nullish(),
  }),
  runs: z.array(z.object({ id: z.string(), status: z.string() })),
  attempts: z.array(z.object({ id: z.string(), runId: z.string() })),
  providerThreads: z.array(
    z.object({
      id: z.string(),
      updatedAt: z.string(),
      contextUsage: usage.nullish(),
    }),
  ),
  providerTurns: z.array(
    z.object({
      providerThreadId: z.string(),
      runAttemptId: z.string().nullable(),
      tokenUsage: report.nullish(),
    }),
  ),
  contextTransfers: z.array(
    z.object({
      type: z.string(),
      targetThreadId: z.string(),
      sourceThreadId: z.string(),
      sourcePoint: z.object({ runId: z.string().nullish() }).nullish(),
      sourceProviderInstanceId: z.string().nullish(),
      status: z.string(),
      resolution: z.object({ strategy: z.string() }).nullish(),
      sourceTokenUsage: report.nullish(),
    }),
  ),
});
type Compact = z.infer<typeof item>;
export type WindowInfo = {
  active: string | null;
  completed?: Compact;
  last?: Compact;
  cut?: string;
};
export function readWindow(
  raw: unknown,
  more: boolean,
  active: string | null,
): WindowInfo {
  const rows = z.array(z.object({ item })).parse(raw);
  const info: WindowInfo = {
    active,
    cut: more
      ? (rows[0]?.item.startedAt ?? rows[0]?.item.updatedAt ?? "unknown")
      : undefined,
  };
  for (const { item: c } of rows) {
    if (
      c.type !== "compaction" ||
      (active && c.providerThreadId && c.providerThreadId !== active)
    )
      continue;
    if (c.status === "completed") info.completed = c;
    if (c.afterTokenCount != null && c.afterTokenCount >= 0) info.last = c;
  }
  return info;
}
export function resolve(raw: unknown, previous?: WindowInfo, more = false) {
  const p = projection.parse(raw);
  const t = p.thread;
  const active = p.providerThreads.find(
    (x) => x.id === t.activeProviderThreadId,
  );
  const window =
    previous ??
    readWindow(
      (raw as { visibleTurnItems: unknown }).visibleTurnItems,
      more,
      active?.id ?? null,
    );
  if (window.active !== (active?.id ?? null))
    throw new Error("provider_changed");
  const rolled = new Set(
    p.runs.filter((r) => r.status === "rolled_back").map((r) => r.id),
  );
  const excluded = new Set(
    p.attempts.filter((a) => rolled.has(a.runId)).map((a) => a.id),
  );
  let best: z.infer<typeof report> | null | undefined;
  let source = "unknown";
  for (const turn of p.providerTurns) {
    if (
      (active && turn.providerThreadId !== active.id) ||
      (turn.runAttemptId && excluded.has(turn.runAttemptId))
    )
      continue;
    const u = turn.tokenUsage;
    if (u && (!best || Date.parse(u.updatedAt) >= Date.parse(best.updatedAt)))
      best = u;
  }
  if (best) source = "provider_turn";
  else if (active?.contextUsage) {
    best = { ...active.contextUsage, updatedAt: active.updatedAt };
    source = "provider_thread";
  } else if (t.forkedFrom?.type === "run") {
    const fork = t.forkedFrom;
    best = p.contextTransfers.find(
      (x) =>
        x.type === "fork" &&
        x.targetThreadId === t.id &&
        x.sourceThreadId === fork.threadId &&
        x.sourcePoint?.runId === fork.runId &&
        x.sourceProviderInstanceId === t.modelSelection.instanceId &&
        (x.status === "pending" || x.resolution?.strategy === "native_fork"),
    )?.sourceTokenUsage;
    if (best) source = "fork";
  }
  const c = window.completed;
  const compactedAt = c?.completedAt ?? c?.updatedAt;
  const incomplete =
    !!window.cut &&
    !c &&
    (!best ||
      window.cut === "unknown" ||
      Date.parse(best.updatedAt) < Date.parse(window.cut));
  if (
    c &&
    compactedAt &&
    (!best || Date.parse(compactedAt) > Date.parse(best.updatedAt))
  ) {
    const maxTokens = best?.maxTokens ?? active?.contextUsage?.maxTokens;
    best =
      c.afterTokenCount != null && c.afterTokenCount >= 0
        ? { usedTokens: c.afterTokenCount, maxTokens, updatedAt: compactedAt }
        : null;
    source = best ? "compaction" : "unknown";
  } else if (!best && window.last) {
    const last = window.last;
    best = {
      usedTokens: last.afterTokenCount!,
      updatedAt: last.startedAt ?? last.updatedAt!,
    };
    source = "compaction";
  }
  const maxTokens =
    best?.maxTokens && best.maxTokens > 0 ? best.maxTokens : null;
  const context = best
    ? {
        usedTokens: best.usedTokens,
        maxTokens,
        usedPercentage: maxTokens
          ? Math.min(100, (best.usedTokens / maxTokens) * 100)
          : null,
        remainingTokens: maxTokens
          ? Math.max(0, maxTokens - best.usedTokens)
          : null,
        autoCompactThreshold: best.autoCompactThreshold ?? null,
      }
    : null;
  return {
    window,
    summary: {
      threadId: t.id,
      projectId: t.projectId,
      title: t.title,
      provider: t.modelSelection.instanceId,
      model: t.modelSelection.model,
      context,
      source,
      usageUpdatedAt: best?.updatedAt ?? null,
      incomplete,
    },
  };
}
