export const at = "2026-12-20T00:00:00Z";
export function thread(
  id: string,
  parentThreadId: string | null = null,
  rootThreadId = "main",
) {
  return {
    id,
    title: "Thread " + id,
    projectId: "p",
    status: parentThreadId ? "completed" : "running",
    updatedAt: at,
    createdAt: at,
    modelSelection: { instanceId: "test", model: "Demo" },
    providerInstanceId: "test",
    settledOverride: parentThreadId ? "settled" : null,
    activeProviderThreadId: "active",
    lineage: {
      rootThreadId,
      parentThreadId,
      relationshipToParent: parentThreadId ? "subagent" : null,
    },
  };
}
export function projection(id = "main", usedTokens = 600) {
  return {
    thread: thread(id),
    providerThreads: [{ id: "active", updatedAt: at }],
    runs: [],
    attempts: [],
    contextTransfers: [],
    providerTurns: [
      {
        providerThreadId: "active",
        runAttemptId: null,
        tokenUsage: { usedTokens, maxTokens: 1000, updatedAt: at },
      },
    ],
    visibleTurnItems: [
      {
        item: {
          type: "assistant_message",
          text: "PRIVATE BODY",
          updatedAt: at,
        },
      },
    ],
  };
}
export function shell(threads: unknown[] = [thread("main")]) {
  return {
    snapshotSequence: 1,
    eventLogId: "events",
    threads,
    projects: [{ id: "p", title: "Sample project" }],
  };
}
