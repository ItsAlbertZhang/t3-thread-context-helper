import { z } from "zod";

const project = z.object({ id: z.string(), title: z.string() });
const shell = z.object({
  id: z.string(),
  projectId: z.string(),
  title: z.string(),
  status: z.string(),
  updatedAt: z.string(),
  providerInstanceId: z.string(),
  modelSelection: z.object({ model: z.string() }),
  activeProviderThreadId: z.string().nullish(),
  latestRunId: z.string().nullish(),
  activityRunStatus: z.string().nullish(),
  settledOverride: z.string().nullish(),
  archivedAt: z.string().nullish(),
  deletedAt: z.string().nullish(),
  lineage: z.object({
    rootThreadId: z.string(),
    parentThreadId: z.string().nullable(),
    relationshipToParent: z.string().nullable(),
    workflowStep: z.boolean().optional(),
    sideChat: z.boolean().optional(),
  }),
});
const family = z.object({
  snapshotSequence: z.number(),
  threads: shell.array(),
});
const snapshot = family.extend({
  eventLogId: z.string().optional(),
  projects: project.array(),
  projectIdentities: z.string().optional(),
});
const frame = z.object({
  kind: z.string(),
  sequence: z.number().optional(),
  location: z.string().optional(),
  thread: z.unknown().optional(),
  patch: z.unknown().optional(),
  threadId: z.string().optional(),
  snapshot: z.unknown().optional(),
  project: z.unknown().optional(),
  projectId: z.string().optional(),
  resolvedRepositoryIdentityRoots: z.unknown().optional(),
  throughSequence: z.number().optional(),
  eventLogId: z.string().optional(),
});
export type Shell = z.infer<typeof shell>;
export const statusOf = (r?: Shell) => r?.activityRunStatus ?? r?.status;
export function entry(r: Shell) {
  const l = r.lineage;
  return (
    r.settledOverride !== "settled" &&
    l.relationshipToParent !== "subagent" &&
    !l.sideChat &&
    !l.workflowStep
  );
}
export const running = (status: string) =>
  ["preparing", "starting", "running", "queued"].includes(status);
export type Row = {
  threadId: string;
  projectId: string;
  project: string;
  parentThreadId: string | null;
  depth: number;
  title: string;
  provider: string;
  model: string;
  status: string;
  settled: boolean;
  updatedAt: string;
};
export class Tree {
  threads = new Map<string, Shell>();
  projects = new Map<string, string>();
  versions = new Map<string, number>();
  revision = 0;
  generation = 0;
  cursor = 0;
  log?: string;
  identities?: string;
  private cached?: Row[];
  private changed() {
    this.revision++;
    this.cached = undefined;
  }
  reset(data: unknown) {
    const s = snapshot.parse(data);
    this.generation++;
    this.cursor = s.snapshotSequence;
    this.log = s.eventLogId;
    this.identities = s.projectIdentities;
    this.threads.clear();
    this.versions.clear();
    this.projects = new Map(s.projects.map((p) => [p.id, p.title]));
    this.merge(s);
    this.changed();
  }
  private put(row: Shell, seq: number) {
    if ((this.versions.get(row.id) ?? -1) > seq) return;
    const previous = this.threads.get(row.id);
    this.versions.set(row.id, seq);
    if (previous && JSON.stringify(previous) === JSON.stringify(row)) return;
    if (row.deletedAt || row.archivedAt) this.threads.delete(row.id);
    else this.threads.set(row.id, row);
    this.changed();
  }
  merge(data: unknown) {
    const s = family.parse(data);
    for (const r of s.threads) this.put(r, s.snapshotSequence);
  }
  apply(raw: unknown) {
    const f = frame.parse(raw);
    if (
      f.kind === "snapshot-required" ||
      (f.kind === "synchronized" &&
        f.eventLogId !== undefined &&
        this.log !== undefined &&
        f.eventLogId !== this.log)
    )
      throw new Error("resync");
    // A matching log ID is omitted. Older initial snapshots may also lack it.
    if (f.kind === "synchronized") this.log ??= f.eventLogId;
    if (f.kind === "snapshot") {
      if (f.resolvedRepositoryIdentityRoots === undefined)
        this.reset(f.snapshot);
      return;
    }
    const seq = f.sequence ?? f.throughSequence;
    if (seq === undefined || seq < this.cursor) return;
    if (f.kind === "project.updated") {
      const p = project.parse(f.project);
      this.projects.set(p.id, p.title);
      this.identities = undefined;
      this.changed();
    } else if (f.kind === "project.removed") {
      this.projects.delete(f.projectId!);
      this.identities = undefined;
      this.changed();
    } else if (f.kind.startsWith("thread.")) {
      const row =
        f.kind === "thread.updated" ? shell.parse(f.thread) : undefined;
      const id = row?.id ?? f.threadId;
      if (!id) throw new Error("resync");
      if ((this.versions.get(id) ?? -1) <= seq) {
        if (f.location === "archive" || f.kind === "thread.removed") {
          this.threads.delete(id);
          this.versions.set(id, seq);
          this.changed();
        } else if (row) this.put(row, seq);
        else if (f.kind === "thread.patched") {
          const prev = this.threads.get(id);
          if (!prev) throw new Error("resync");
          this.put(
            shell.parse({ ...prev, ...shell.partial().parse(f.patch), id }),
            seq,
          );
        }
      }
    }
    this.cursor = seq;
  }
  roots() {
    const representatives = new Map<string, string>();
    for (const t of this.threads.values())
      if (entry(t)) representatives.set(t.lineage.rootThreadId, t.id);
    return representatives;
  }
  rows(): Row[] {
    if (this.cached) return this.cached;
    const children = new Map<string, Shell[]>();
    const roots: Shell[] = [];
    for (const row of this.threads.values()) {
      const parent = row.lineage.parentThreadId;
      if (parent) {
        const list = children.get(parent) ?? [];
        list.push(row);
        children.set(parent, list);
      }
      if (!entry(row)) continue;
      let p = parent;
      const path = new Set([row.id]);
      while (p) {
        const ancestor = this.threads.get(p);
        if (!ancestor) {
          p = null;
          break;
        }
        if (entry(ancestor) || path.has(p)) break;
        path.add(p);
        p = ancestor.lineage.parentThreadId;
      }
      if (!p) roots.push(row);
    }
    const output: Row[] = [];
    const seen = new Set<string>();
    const visit = (t: Shell, depth: number) => {
      if (seen.has(t.id)) return;
      seen.add(t.id);
      output.push({
        threadId: t.id,
        projectId: t.projectId,
        project: this.projects.get(t.projectId) ?? t.projectId,
        parentThreadId: t.lineage.parentThreadId,
        depth,
        title: t.title,
        provider: t.providerInstanceId,
        model: t.modelSelection.model,
        status: statusOf(t)!,
        settled: t.settledOverride === "settled",
        updatedAt: t.updatedAt,
      });
      for (const child of children.get(t.id) ?? []) visit(child, depth + 1);
    };
    roots
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .forEach((t) => visit(t, 0));
    this.cached = output;
    return output;
  }
}
