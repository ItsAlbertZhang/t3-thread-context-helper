import { running, statusOf, type Shell } from "./tree.ts";
import type { Upstream } from "./upstream.ts";
import { resolve } from "./usage.ts";

type Cached = ReturnType<typeof resolve> & {
  etag?: string;
  at: number;
  verified: number;
  key: string;
  generation: number;
  keyStatus?: string;
  updated?: string;
};
type Result = Partial<Cached["summary"]> & {
  threadId: string;
  status: string | null;
  stale: boolean;
  error?: string;
  checkedAt: string | null;
  windowCheckedAt: string | null;
};
function identity(t?: Shell) {
  return JSON.stringify([
    t?.latestRunId,
    t?.activeProviderThreadId,
    t?.providerInstanceId,
    t?.modelSelection.model,
    statusOf(t),
    t?.settledOverride,
  ]);
}
class Pool {
  private active = 0;
  private queue: Array<() => void> = [];
  async execute<T>(job: () => Promise<T>, priority: boolean) {
    if (this.active >= 3) {
      if (this.queue.length >= 128) throw new Error("busy");
      await new Promise<void>((start) =>
        priority ? this.queue.unshift(start) : this.queue.push(start),
      );
    } else this.active++;
    try {
      return await job();
    } finally {
      const next = this.queue.shift();
      if (next) next();
      else this.active--;
    }
  }
}

export class ContextService {
  upstream: Upstream;
  private clock: () => number;
  private cache = new Map<string, Cached>();
  private pending = new Map<
    string,
    { full: boolean; promise: Promise<Result> }
  >();
  private pool = new Pool();
  constructor(upstream: Upstream, clock = Date.now) {
    this.upstream = upstream;
    this.clock = clock;
    upstream.onChange = () => {
      for (const [id, c] of this.cache) {
        const t = upstream.tree.threads.get(id);
        if (!t || c.generation !== upstream.tree.generation)
          this.cache.delete(id);
        else if (
          upstream.state === "ready" &&
          running(c.keyStatus ?? "") &&
          !running(statusOf(t)!) &&
          !this.pending.has(id)
        ) {
          c.keyStatus = undefined;
          void this.get(id, true);
        }
      }
    };
  }
  private format(id: string, c?: Cached, error?: string): Result {
    const status = statusOf(this.upstream.tree.threads.get(id)) ?? null;
    return {
      ...c?.summary,
      threadId: id,
      status,
      stale: !!error || this.upstream.state !== "ready",
      error,
      checkedAt: c ? new Date(c.at).toISOString() : null,
      windowCheckedAt: c ? new Date(c.verified).toISOString() : null,
    };
  }
  async get(id: string, refresh = false, priority = false): Promise<Result> {
    const u = this.upstream;
    const gen = u.tree.generation;
    const t = u.tree.threads.get(id);
    const cached = this.cache.get(id);
    const old = cached?.generation === gen ? cached : undefined;
    if (u.state !== "ready") return this.format(id, old, u.state);
    const key = identity(t);
    const now = this.clock();
    const active = running(statusOf(t) ?? "");
    const full =
      refresh ||
      !old ||
      key !== old.key ||
      now - old.verified >=
        (!active && t?.settledOverride === "settled" ? 1800000 : 60000) ||
      (!active && t?.updatedAt !== old.updated);
    const pending = this.pending.get(id);
    if (pending) {
      if (!full || pending.full) return pending.promise;
      await pending.promise;
      return this.get(id, true, priority);
    }
    if (!full && (!active || now - old.at < 10000)) return this.format(id, old);
    const promise = this.pool
      .execute(async () => {
        let next: Cached | undefined;
        if (!full) {
          try {
            const slice = await u.slice(id);
            next = {
              ...old,
              ...resolve(slice, old.window),
              at: this.clock(),
              etag: undefined,
            };
          } catch {
            /* Recheck the visible window after a provider change or a failed slice. */
          }
        }
        if (!next) {
          const response = await u.window(id, old?.etag);
          const time = this.clock();
          if (response) {
            next = {
              ...resolve(
                response.projection,
                undefined,
                response.hasMoreHistory,
              ),
              key,
              at: time,
              verified: time,
              generation: gen,
              etag: response.etag,
            };
          } else if (old) next = { ...old, key, at: time, verified: time };
          else throw new Error("protocol");
        }
        if (next.summary.threadId !== id) throw new Error("protocol");
        if (
          gen !== u.tree.generation ||
          key !== identity(u.tree.threads.get(id))
        )
          return this.format(id, old, "changed");
        next.updated = t?.updatedAt;
        next.keyStatus = statusOf(t);
        this.cache.delete(id);
        this.cache.set(id, next);
        if (this.cache.size > 512)
          this.cache.delete(this.cache.keys().next().value!);
        return this.format(id, next);
      }, priority)
      .catch((error) => {
        const code = [
          "not_found",
          "auth",
          "busy",
          "timeout",
          "protocol",
        ].includes(error.message)
          ? error.message
          : "unavailable";
        if (code === "not_found") this.cache.delete(id);
        return this.format(id, code === "not_found" ? undefined : old, code);
      })
      .finally(() => {
        this.pending.delete(id);
        const latest = u.tree.threads.get(id);
        if (
          active &&
          latest &&
          !running(statusOf(latest)!) &&
          u.state === "ready"
        ) {
          void this.get(id, true);
        }
      });
    this.pending.set(id, { full, promise });
    return promise;
  }
  list(projectId?: string, cursor = 0, limit = 12) {
    const u = this.upstream;
    const partialAtRead = u.partial;
    const rows = u.tree
      .rows()
      .filter((t) => !projectId || t.projectId === projectId);
    return Promise.all(
      rows
        .slice(cursor, cursor + limit)
        .map(async (r) => ({ ...r, ...(await this.get(r.threadId)) })),
    ).then((threads) => ({
      state: u.state,
      partial: partialAtRead || u.partial,
      environmentId: u.environmentId,
      total: rows.length,
      nextCursor: cursor + limit < rows.length ? cursor + limit : null,
      threads,
    }));
  }
}
