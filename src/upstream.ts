import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { Rpc } from "./rpc.ts";
import { Tree } from "./tree.ts";

const environment = z.object({
  environmentId: z.string(),
  orchestrationProtocolVersion: z.literal(2),
  capabilities: z.object({
    shellThreadFamilies: z.boolean().optional(),
    shellOlderSettled: z.boolean().optional(),
  }),
});
const bounded = z.object({
  projection: z.unknown(),
  hasMoreHistory: z.boolean(),
});
const options =
  "deferWork=1&deferTurns=1&compactItemBodies=1&pruneOffWindowMessages=1&compactTurnItems=1";
export class Upstream {
  tree = new Tree();
  state = "connecting";
  environmentId = "";
  partial = true;
  onChange = () => {};
  private origin: string;
  private authorization: string;
  private rpc?: Rpc;
  private shutdown = new AbortController();
  private loaded = new Set<string>();
  private loading = new Set<string>();
  private plan?: {
    roots: ReadonlyMap<string, string>;
    jobs: MapIterator<[string, string]>;
  };
  private retry?: NodeJS.Timeout;
  private trimmed = false;
  private omissions = {};
  constructor(origin: string, token: string) {
    this.origin = origin;
    this.authorization = "Bearer " + token;
  }
  private async http(path: string, etag?: string) {
    const response = await fetch(new URL(path, this.origin), {
      headers: {
        authorization: this.authorization,
        "x-t3-orchestration-protocol": "2",
        ...(etag ? { "if-none-match": etag } : {}),
      },
      redirect: "error",
      signal: AbortSignal.any([
        this.shutdown.signal,
        AbortSignal.timeout(15000),
      ]),
    });
    if (!response.ok && response.status !== 304) {
      await response.body?.cancel();
      throw new Error(
        [401, 403].includes(response.status)
          ? "auth"
          : response.status === 404
            ? "not_found"
            : "upstream",
      );
    }
    return response;
  }
  async window(id: string, etag?: string) {
    const res = await this.http(
      "/api/orchestration/threads/" +
        encodeURIComponent(id) +
        "/bounded?" +
        options,
      etag,
    );
    if (res.status === 304) return null;
    return {
      ...bounded.parse(await res.json()),
      etag: res.headers.get("etag") ?? undefined,
    };
  }
  async slice(threadId: string) {
    if (!this.rpc) throw new Error("offline");
    return this.rpc.call("getThreadProjection", {
      threadId,
      fields: [
        "providerThreads",
        "providerTurns",
        "runs",
        "attempts",
        "contextTransfers",
      ],
    });
  }
  private async bootstrap() {
    const env = environment.parse(
      await (await this.http("/.well-known/t3/environment")).json(),
    );
    this.environmentId = env.environmentId;
    this.trimmed = !!env.capabilities.shellThreadFamilies;
    this.omissions = this.trimmed
      ? {
          omitIdleSubagents: true,
          ...(env.capabilities.shellOlderSettled
            ? { omitOlderSettled: true }
            : {}),
        }
      : {};
    const query = new URLSearchParams(
      Object.keys(this.omissions).map((key) => [key, "1"]),
    );
    this.tree.reset(
      await (await this.http("/api/orchestration/shell?" + query)).json(),
    );
    this.resetFamilies();
  }
  private resetFamilies() {
    this.loaded.clear();
    this.loading.clear();
    this.plan = undefined;
    this.partial = this.trimmed;
  }
  private fill() {
    const rpc = this.rpc;
    if (!rpc || !this.trimmed || this.state !== "ready") return;
    const gen = this.tree.generation;
    const roots = this.tree.roots();
    // Keep the iterator across completions so loading the next family is O(1).
    if (this.plan?.roots !== roots) {
      for (const key of this.loaded)
        if (!roots.has(key)) this.loaded.delete(key);
      this.plan = { roots, jobs: roots.entries() };
    }
    this.partial = this.loaded.size !== roots.size;
    while (this.partial && this.loading.size < 3) {
      const job = this.plan.jobs.next().value;
      if (!job) break;
      const [root, threadId] = job;
      if (this.loaded.has(root) || this.loading.has(root)) continue;
      this.loading.add(root);
      const valid = () => rpc === this.rpc && gen === this.tree.generation;
      void rpc
        .call("getThreadFamily", { threadId })
        .then((result) => {
          if (!valid() || !this.tree.roots().has(root)) return;
          this.tree.merge(result);
          this.loaded.add(root);
        })
        .catch(() => {
          if (!valid()) return;
          this.retry ??= setTimeout(() => {
            this.retry = undefined;
            this.plan = undefined;
            this.fill();
          }, 15000);
        })
        .finally(() => {
          if (valid()) {
            this.loading.delete(root);
            this.fill();
            this.onChange();
          }
        });
    }
  }
  async run() {
    const signal = this.shutdown.signal;
    let attempts = 0;
    let reload = true;
    while (!signal.aborted) {
      let watchdog: NodeJS.Timeout | undefined;
      try {
        if (reload) {
          await this.bootstrap();
          reload = false;
        }
        if (signal.aborted) break;
        const t = this.tree;
        const rpc = (this.rpc = new Rpc(this.origin, this.authorization));
        watchdog = setTimeout(() => rpc.stop(new Error("timeout")), 25000);
        await rpc.call(
          "subscribeShell",
          {
            ...this.omissions,
            afterSequence: t.cursor,
            eventLogId: t.log,
            knownProjectIdentities: t.identities,
            httpSnapshotFallback: true,
            requestCompletionMarker: true,
            acceptShellDeltas: true,
          },
          (item) => {
            const generation = t.generation;
            const revision = t.revision;
            t.apply(item);
            if (generation !== t.generation) this.resetFamilies();
            if ((item as { kind: string }).kind === "synchronized") {
              clearTimeout(watchdog);
              attempts = 0;
              this.state = "ready";
            }
            if (
              this.state === "ready" &&
              (revision !== t.revision ||
                (item as { kind: string }).kind === "synchronized")
            ) {
              this.fill();
              this.onChange();
            }
          },
        );
        throw new Error("offline");
      } catch (error) {
        if (signal.aborted) break;
        const message =
          error instanceof z.ZodError
            ? "protocol"
            : error instanceof Error
              ? error.message
              : "offline";
        reload ||= ["protocol", "resync", "auth", "rpc_error"].includes(
          message,
        );
        this.state = ["auth", "protocol", "rpc_error"].includes(message)
          ? message
          : "offline";
        this.onChange();
      } finally {
        clearTimeout(watchdog);
        this.rpc?.stop();
        this.rpc = undefined;
        this.loading.clear();
        this.plan = undefined;
      }
      if (!signal.aborted) {
        const ms =
          this.state === "auth"
            ? 60000
            : Math.min(30000, 500 * 2 ** attempts++);
        await delay(ms * (1 + Math.random() * 0.2), undefined, {
          signal,
        }).catch(() => {});
      }
    }
  }
  stop() {
    this.shutdown.abort();
    clearTimeout(this.retry);
    this.rpc?.stop();
  }
}
