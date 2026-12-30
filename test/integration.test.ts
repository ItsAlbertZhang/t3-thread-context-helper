import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer } from "ws";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Upstream } from "../src/upstream.ts";
import { ContextService } from "../src/service.ts";
import { createApp } from "../src/server.ts";
import { thread, projection, shell } from "./fixtures.ts";

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw Error();
  return "http://127.0.0.1:" + addr.port;
}
async function until(ok: () => boolean) {
  for (let i = 0; i < 300; i++) {
    if (ok()) return;
    await delay(10);
  }
  assert.fail("Timed out");
}

test("HTTP bootstrap, WS replay and family expansion, real SDK and browser share one upstream", async (t) => {
  let now = Date.now(),
    windows = 0,
    loads = 0,
    slices = 0,
    connections = 0,
    hits = 0;
  let windowState: "initial" | "changed" | "failed" = "initial";
  const fake = createServer((req, res) => {
    assert.equal(req.headers.authorization, "Bearer private");
    const url = new URL(req.url!, "http://localhost");
    if (url.pathname === "/.well-known/t3/environment")
      return void res.end(
        JSON.stringify({
          environmentId: "one",
          orchestrationProtocolVersion: 2,
          capabilities: { shellThreadFamilies: true, shellOlderSettled: true },
        }),
      );
    if (url.pathname === "/api/orchestration/shell") {
      assert.equal(url.searchParams.get("omitIdleSubagents"), "1");
      loads++;
      return void res.end(JSON.stringify(shell()));
    }
    const id = url.pathname.split("/").at(-2)!;
    if (id === "gone") {
      res.writeHead(404);
      res.end();
      return;
    }
    windows++;
    if (windowState === "failed") {
      res.writeHead(503);
      res.end();
      return;
    }
    const etag = 'W/"' + windowState + '"';
    if (req.headers["if-none-match"] === etag) {
      hits++;
      res.writeHead(304);
      res.end();
      return;
    }
    res.setHeader("etag", etag);
    const p = projection(id);
    if (windowState === "changed") {
      p.providerTurns[0].tokenUsage = {
        usedTokens: 280000,
        maxTokens: 828400,
        updatedAt: p.thread.updatedAt,
      };
    }
    res.end(JSON.stringify({ projection: p, hasMoreHistory: false }));
  });
  const ws = new WebSocketServer({ server: fake });
  let emitShell!: (...items: object[]) => void;
  const families: string[] = [];
  ws.on("connection", (client, req) => {
    assert.equal(req.headers.authorization, "Bearer private");
    connections++;
    client.on("message", (raw) => {
      const { id, tag, payload, _tag } = JSON.parse(raw.toString());
      if (_tag === "Ack") return;
      const chunk = (...values: object[]) =>
        client.send(JSON.stringify({ _tag: "Chunk", requestId: id, values }));
      const exit = (value: object) =>
        client.send(
          JSON.stringify({
            _tag: "Exit",
            requestId: id,
            exit: { _tag: "Success", value },
          }),
        );
      if (tag === "orchestration.subscribeShell") {
        emitShell = chunk;
        if (connections === 2) {
          assert.equal(payload.afterSequence, 5);
          chunk({ kind: "snapshot-required" });
          return;
        }
        chunk(
          {
            kind: "snapshot",
            resolvedRepositoryIdentityRoots: [],
            snapshot: shell([]),
          },
          connections === 1
            ? { kind: "synchronized", throughSequence: 5 }
            : { kind: "synchronized" },
        );
      } else if (tag === "orchestration.getThreadFamily") {
        const root = payload.threadId;
        families.push(root);
        exit({
          snapshotSequence: root === "main" ? 5 : 10,
          threads: [
            thread(root, null, root),
            {
              ...thread(
                root === "main" ? "child" : root + "-child",
                root,
                root,
              ),
              title: "child " + "long title ".repeat(30),
            },
          ],
        });
      } else {
        assert.equal(tag, "orchestration.getThreadProjection");
        assert.ok(!payload.fields.includes("turnItems"));
        slices++;
        exit(projection(payload.threadId, 700));
      }
    });
  });
  const u = new Upstream(await listen(fake), "private");
  const service = new ContextService(u, () => now);
  const origins: URL[] = [];
  const server = createApp(service, {
    origins,
    webKey: "web",
    mcpKey: "agent",
  });
  const base = await listen(server);
  origins.push(new URL(base));
  const client = new Client({ name: "test", version: "1" });
  const run = u.run();
  t.after(async () => {
    await client.close();
    u.stop();
    await run;
    for (const s of ws.clients) s.terminate();
    ws.close();
    for (const s of [fake, server]) {
      s.close();
      s.closeAllConnections();
    }
  });
  await until(() => u.state === "ready" && !u.partial);
  assert.equal(windows, 0);
  assert.equal((await fetch(base + "/api/threads")).status, 401);
  assert.equal(
    (await fetch(base + "/mcp", { headers: { authorization: "Bearer web" } }))
      .status,
    401,
  );
  assert.equal(
    (
      await fetch(base + "/api/threads", {
        headers: { Origin: "http://evil.invalid" },
      })
    ).status,
    403,
  );
  const login = await fetch(base + "/api/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key: "web" }),
  });
  const headers = {
    cookie: login.headers.get("set-cookie")!.split(";")[0],
    "Content-Type": "application/json",
  };
  const tree = await (await fetch(base + "/api/threads", { headers })).json();
  assert.equal(tree.threads.length, 2);
  const secondLogin = await fetch(base + "/api/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key: "web" }),
  });
  const other = {
    cookie: secondLogin.headers.get("set-cookie")!.split(";")[0],
  };
  await fetch(base + "/api/logout", { method: "POST", headers: other });
  assert.equal(
    (await fetch(base + "/api/threads", { headers: other })).status,
    401,
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL(base + "/mcp"), {
      requestInit: { headers: { authorization: "Bearer agent" } },
    }),
  );
  const tools = await client.listTools();
  assert.deepEqual(
    tools.tools.map((t) => t.name),
    ["get_thread_context"],
  );
  assert.deepEqual(Object.keys(tools.tools[0].inputSchema.properties!), [
    "threadId",
  ]);
  const read = async () => {
    const agent = await client.callTool({
      name: "get_thread_context",
      arguments: { threadId: "main" },
    });
    return {
      error: agent.isError,
      value: JSON.parse((agent.content as { text: string }[])[0].text),
    };
  };
  const web = await fetch(base + "/api/contexts", {
    method: "POST",
    headers,
    body: JSON.stringify({ ids: ["main", "gone"] }),
  });
  const data = await web.json();
  assert.equal(data[0].context.usedTokens, 600);
  assert.equal(data[1].error, "not_found");
  assert.doesNotMatch(JSON.stringify(data), /PRIVATE BODY|private/);
  assert.equal(windows, 1);
  // With the clock frozen, even a warm Web cache must be revalidated for MCP.
  windowState = "changed";
  const fresh = await read();
  assert.deepEqual(fresh, {
    error: false,
    value: { used: 280000, max: 828400, remaining: 548400, percent: 33.8 },
  });
  assert.deepEqual(await read(), fresh);
  assert.equal(hits, 1);
  assert.equal((await service.get("main")).context?.usedTokens, 280000);
  assert.equal(windows, 3);
  windowState = "failed";
  assert.deepEqual(await read(), {
    error: true,
    value: { error: "unavailable" },
  });
  const stale = await service.get("main");
  assert.equal(stale.stale, true);
  assert.equal(stale.context?.usedTokens, 280000);
  assert.equal(windows, 4);
  windowState = "changed";
  assert.equal((await service.get("main", true)).stale, false);
  assert.equal(hits, 2);
  windowState = "initial";
  now += 11000;
  const refreshed = await Promise.all(
    Array.from({ length: 8 }, () => service.get("main")),
  );
  assert.equal(refreshed[0].context?.usedTokens, 700);
  assert.equal(slices, 1);
  assert.equal(connections, 1);
  for (const s of ws.clients) s.terminate();
  await until(() => connections === 3 && u.state === "ready" && !u.partial);
  assert.equal(loads, 2);
  if (process.env.TEST_CHROME) {
    const { chromium } = await import("playwright-core");
    const browser = await chromium.launch({
      executablePath: process.env.TEST_CHROME,
      headless: true,
    });
    try {
      const page = await browser.newPage({
        viewport: { width: 360, height: 780 },
      });
      page.setDefaultTimeout(5000);
      await page.goto(base);
      await page.fill("#key", "web");
      await page.click("#login button");
      await page.waitForSelector("progress");
      const root = page.locator(".row").first();
      const title = root.locator(".name");
      await title.hover();
      await page.waitForTimeout(250);
      assert.equal(await page.isVisible("#detail"), false);
      await root.locator("progress").hover();
      await page.waitForSelector("#detail");
      assert.match(await page.innerText("#detail"), /600 \/ 1,000/);
      await root.locator(".value").hover();
      assert.ok(await page.isVisible("#detail"));
      await title.hover();
      assert.equal(await page.isVisible("#detail"), false);
      assert.equal(await root.locator(".value").textContent(), "600 / 1k");
      assert.equal(
        await root.locator(".project").innerText(),
        "Sample project",
      );
      const track = (selector: string) =>
        page.locator(selector).evaluate((bar) => {
          const { x, width } = bar.getBoundingClientRect();
          return { x, width };
        });
      const before = await track(".row progress");
      await title.click();
      await page.waitForSelector(".child progress");
      assert.deepEqual(await track(".child progress"), before);
      assert.deepEqual(await track(".row:first-child progress"), before);
      assert.ok(
        await page.evaluate(() => {
          const root = document.documentElement;
          return root.scrollWidth <= root.clientWidth;
        }),
      );
      await title.click();
      assert.equal(await page.locator(".row").count(), 1);
      await page.click("#more");
      await page.click("#find");
      await page.fill("#search", "child");
      assert.equal(await page.locator(".row").count(), 2);
      await page.waitForSelector(".child progress");

      await t.test(
        "a visibility refresh survives a slow usage request",
        async () => {
          const held = Promise.withResolvers<void>();
          await page.route(
            "**/api/contexts",
            async (route) => {
              await held.promise;
              await route.continue();
            },
            { times: 1 },
          );
          const started = page.waitForRequest("**/api/contexts");
          await page.click("#more");
          await page.click("#refresh");
          await started;
          const nextList = page.waitForRequest("**/api/threads");
          await page.evaluate(() =>
            document.dispatchEvent(new Event("visibilitychange")),
          );
          held.resolve();
          await nextList;
          await page.waitForSelector("#refresh:enabled", { state: "attached" });
        },
      );

      await t.test(
        "logout discards the pending list and its ETag before relogin",
        async () => {
          const held = Promise.withResolvers<void>();
          await page.route(
            "**/api/threads",
            async (route) => {
              await held.promise;
              await route.fulfill({ json: tree, headers: { ETag: '"late"' } });
            },
            { times: 1 },
          );
          const started = page.waitForRequest("**/api/threads");
          await page.evaluate(() =>
            document.dispatchEvent(new Event("visibilitychange")),
          );
          const pending = await started;
          await page.click("#more");
          await page.click("#logout");
          await page.waitForSelector("#login");
          held.resolve();
          await pending.response();
          const nextList = page.waitForRequest("**/api/threads");
          await page.fill("#key", "web");
          await page.click("#login button");
          assert.equal((await nextList).headers()["if-none-match"], undefined);
          await page.waitForSelector(".row");
        },
      );
    } finally {
      await browser.close();
    }
  }
  await t.test(
    "family loading drains beyond the concurrency limit and resumes after reopening",
    async () => {
      families.length = 0;
      const roots = ["a", "b", "c", "d", "e"];
      emitShell(
        ...roots.map((id, i) => ({
          kind: "thread.updated",
          location: "active",
          sequence: 6 + i,
          thread: thread(id, null, id),
        })),
      );
      await until(() => !u.partial && u.tree.rows().length === 12);
      assert.deepEqual(families.slice().sort(), roots);
      const patch = {
        kind: "thread.patched",
        location: "active",
        threadId: "a",
      };
      emitShell({
        ...patch,
        sequence: 11,
        patch: { settledOverride: "settled" },
      });
      await until(() => u.tree.rows().length === 10);
      emitShell({ ...patch, sequence: 12, patch: { settledOverride: null } });
      await until(() => families.length > 5 && !u.partial);
      assert.deepEqual(families.slice(5), ["a"]);
      assert.equal(u.tree.rows().length, 12);
    },
  );
});
