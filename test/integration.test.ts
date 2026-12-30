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
    if (req.headers["if-none-match"] === 'W/"v1"') {
      hits++;
      res.writeHead(304);
      res.end();
      return;
    }
    res.setHeader("etag", 'W/"v1"');
    res.end(
      JSON.stringify({ projection: projection(id), hasMoreHistory: false }),
    );
  });
  const ws = new WebSocketServer({ server: fake });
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
      } else if (tag === "orchestration.getThreadFamily")
        exit({
          snapshotSequence: 5,
          threads: [thread("main"), thread("child", "main")],
        });
      else {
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
  assert.equal(tools.tools.length, 2);
  const read = () =>
    client.callTool({
      name: "get_thread_context",
      arguments: { threadId: "main" },
    });
  const [web, agent] = await Promise.all([
    fetch(base + "/api/contexts", {
      method: "POST",
      headers,
      body: JSON.stringify({ ids: ["main", "gone"] }),
    }),
    read(),
  ]);
  const data = await web.json();
  assert.deepEqual(
    JSON.parse((agent.content as { text: string }[])[0].text),
    data[0],
  );
  assert.equal(data[1].error, "not_found");
  assert.doesNotMatch(JSON.stringify(data), /PRIVATE BODY|private/);
  assert.equal(windows, 1);
  await service.get("main", true);
  assert.equal(hits, 1);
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
      await page.click(".toggle");
      await page.waitForSelector(".child progress");
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth),
        360,
      );
      await page.fill("#search", "child");
      assert.equal(await page.locator("article").count(), 2);
      await page.click("#logout");
      await page.waitForSelector("#login");
    } finally {
      await browser.close();
    }
  }
});
