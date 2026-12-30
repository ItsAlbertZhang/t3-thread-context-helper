import { z } from "zod";

const project = z.object({ id: z.string(), title: z.string() });
const shell = z.object({
  id: z.string(),
  projectId: z.string(),
  title: z.string(),
  status: z.string(),
  createdAt: z.string(),
  pinnedAt: z.string().nullish(),
  pinOrderKey: z.string().nullish(),
  activeOrderKey: z.string().nullish(),
  unsettledAt: z.string().nullish(),
  snoozedUntil: z.string().nullish(),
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

// T3 interleaves dragged rows and untouched rows using the same lexical keys.
// Untouched keys encode an inverted timestamp in ten base-26 letters.
function activeKey(thread: Shell) {
  if (thread.activeOrderKey != null) return thread.activeOrderKey;
  const stamp = Math.max(
    Date.parse(thread.createdAt),
    Date.parse(thread.unsettledAt ?? "") || 0,
  );
  let value = 26 ** 10 - 1 - stamp;
  let suffix = "n";
  for (let i = 0; i < 10; i++) {
    suffix = String.fromCharCode(97 + (value % 26)) + suffix;
    value = Math.floor(value / 26);
  }
  return "0" + suffix;
}
function newest(a: Shell, b: Shell) {
  return Date.parse(b.createdAt) - Date.parse(a.createdAt);
}
function sidebarOrder(roots: Shell[], now: number) {
  const rank = roots.map((row) => {
    const wake = Date.parse(row.snoozedUntil ?? "");
    if (wake > now) return { row, section: 3, key: "", time: wake };
    if (row.pinnedAt)
      return row.pinOrderKey != null
        ? { row, section: 0, key: row.pinOrderKey, time: 0 }
        : { row, section: 1, key: "", time: -Date.parse(row.createdAt) };
    return { row, section: 2, key: activeKey(row), time: 0 };
  });
  return rank.sort(
    (a, b) =>
      a.section - b.section ||
      (a.key < b.key ? -1 : a.key > b.key ? 1 : 0) ||
      a.time - b.time ||
      a.row.id.localeCompare(b.row.id),
  );
}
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
  generation = 0;
  cursor = 0;
  log?: string;
  identities?: string;
  private cached?: Row[];
  private representatives?: ReadonlyMap<string, string>;
  private nextWake = Infinity;
  private version = 0;
  get revision() {
    if (Date.now() >= this.nextWake) this.changed();
    return this.version;
  }
  private changed() {
    this.nextWake = Infinity;
    this.version++;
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
    this.representatives = undefined;
    this.projects = new Map(s.projects.map((p) => [p.id, p.title]));
    this.merge(s);
    this.changed();
  }
  private put(id: string, seq: number, row?: Shell) {
    if ((this.versions.get(id) ?? -1) > seq) return;
    const previous = this.threads.get(id);
    this.versions.set(id, seq);
    if (row?.deletedAt || row?.archivedAt) row = undefined;
    if (previous && JSON.stringify(previous) === JSON.stringify(row)) return;
    // Descendant and status updates usually leave the set of family entries intact.
    const before =
      previous && entry(previous) ? previous.lineage.rootThreadId : undefined;
    const after = row && entry(row) ? row.lineage.rootThreadId : undefined;
    if (before !== after) this.representatives = undefined;
    if (row) this.threads.set(id, row);
    else this.threads.delete(id);
    this.changed();
  }
  merge(data: unknown) {
    const s = family.parse(data);
    for (const r of s.threads) this.put(r.id, s.snapshotSequence, r);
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
          this.put(id, seq);
        } else if (row) this.put(id, seq, row);
        else if (f.kind === "thread.patched") {
          const prev = this.threads.get(id);
          if (!prev) throw new Error("resync");
          this.put(
            id,
            seq,
            shell.parse({ ...prev, ...shell.partial().parse(f.patch), id }),
          );
        }
      }
    }
    this.cursor = seq;
  }
  roots(): ReadonlyMap<string, string> {
    if (this.representatives) return this.representatives;
    const representatives = new Map<string, string>();
    for (const t of this.threads.values())
      if (entry(t)) representatives.set(t.lineage.rootThreadId, t.id);
    this.representatives = representatives;
    return representatives;
  }
  rows(): Row[] {
    const now = Date.now();
    if (now >= this.nextWake) this.changed();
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
      for (const child of children.get(t.id)?.sort(newest) ?? [])
        visit(child, depth + 1);
    };
    for (const { row, section, time } of sidebarOrder(roots, now)) {
      if (section === 3) this.nextWake = Math.min(this.nextWake, time);
      visit(row, 0);
    }
    this.cached = output;
    return output;
  }
}
