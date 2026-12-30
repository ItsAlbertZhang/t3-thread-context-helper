import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { ContextService } from "./service.ts";

const id = z
  .string()
  .min(1)
  .max(1024)
  .refine((value) => value !== "." && value !== ".." && !/[\\/\s]/.test(value));
const batch = z.object({
  ids: z.array(id).min(1).max(32),
  refresh: z.boolean().optional(),
});
function match(a: string | undefined, b: string) {
  const input = Buffer.from(a ?? "");
  const expected = Buffer.from(b);
  return input.length === expected.length && timingSafeEqual(input, expected);
}
async function body(req: IncomingMessage) {
  if (req.headers["content-type"]?.split(";")[0] !== "application/json")
    throw new Error("json");
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 65536) throw new Error("size");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
async function mcp(
  service: ContextService,
  req: IncomingMessage,
  res: ServerResponse,
  data: unknown,
) {
  const server = new McpServer({ name: "t3-context", version: "0.1.0" });
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  const result = (data: object, error = false) => ({
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
    isError: error,
  });
  server.registerTool(
    "get_thread_context",
    {
      description:
        "Read the latest T3 context window for a thread. To query yourself, pass currentThreadId from t3_thread_list. A null count means unknown. refresh rechecks the visible window.",
      annotations: { readOnlyHint: true },
      inputSchema: { threadId: id, refresh: z.boolean().optional() },
    },
    async ({ threadId, refresh }) => {
      const r = await service.get(threadId, refresh, true);
      return result(r, !!r.error && !r.checkedAt);
    },
  );
  server.registerTool(
    "list_thread_contexts",
    {
      description:
        "List unsettled main threads and their descendants, including settled children. Pass nextCursor to continue. Partial results may be missing families during sync.",
      annotations: { readOnlyHint: true },
      inputSchema: {
        projectId: z.string().optional(),
        cursor: z.number().int().nonnegative().optional(),
        limit: z.number().int().min(1).max(32).optional(),
      },
    },
    async ({ projectId, cursor, limit }) =>
      result(await service.list(projectId, cursor, limit)),
  );
  res.once("close", () => {
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, data);
}
export type Access = { origins: URL[]; webKey: string; mcpKey: string };
export function createApp(service: ContextService, config: Access) {
  const instance = randomBytes(8).toString("hex");
  // Bounded and checked on access only. No periodic session cleanup.
  const sessions = new Map<string, number>();
  const assets = new Map(
    ["index.html", "app.js", "app.css"].map((name) => [
      "/" + name,
      readFileSync(new URL("../public/" + name, import.meta.url)),
    ]),
  );
  return createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'",
    );
    res.setHeader("X-Content-Type-Options", "nosniff");
    const send = (status: number, value?: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(value));
    };
    try {
      const origin = config.origins.find((o) => o.host === req.headers.host);
      if (
        !origin ||
        (req.headers.origin && req.headers.origin !== origin.origin)
      )
        return send(403);
      const path = req.url === "/" ? "/index.html" : (req.url ?? "");
      const post = req.method === "POST";
      if (path === "/mcp") {
        if (!match(req.headers.authorization, "Bearer " + config.mcpKey))
          return send(401);
        if (!post) {
          res.setHeader("Allow", "POST");
          return send(405);
        }
        return await mcp(service, req, res, await body(req));
      }
      if (req.method === "GET" && assets.has(path)) {
        res.setHeader(
          "Content-Type",
          (path.endsWith("js")
            ? "text/javascript"
            : path.endsWith("css")
              ? "text/css"
              : "text/html") + "; charset=utf-8",
        );
        return void res.end(assets.get(path));
      }
      const cookie = req.headers.cookie
        ?.split(/;\s*/)
        .find((x) => x.startsWith("t3context="));
      const cookieFlags =
        "; HttpOnly; SameSite=Strict; Path=/api" +
        (origin.protocol === "https:" ? "; Secure" : "");
      if (post && path === "/api/login") {
        const { key } = z.object({ key: z.string() }).parse(await body(req));
        if (!match(key, config.webKey)) return send(401);
        if (cookie) sessions.delete(cookie);
        const session = "t3context=" + randomBytes(32).toString("hex");
        if (sessions.size >= 32) sessions.delete(sessions.keys().next().value!);
        sessions.set(session, Date.now() + 7 * 86400000);
        res.setHeader("Set-Cookie", session + cookieFlags);
        return send(204);
      }
      if (!cookie || (sessions.get(cookie) ?? 0) <= Date.now())
        return send(401);
      if (post && path === "/api/logout") {
        sessions.delete(cookie);
        res.setHeader("Set-Cookie", "t3context=; Max-Age=0" + cookieFlags);
        return send(204);
      }
      const { tree, state, partial, environmentId } = service.upstream;
      if (req.method === "GET" && path === "/api/health")
        return send(200, { state, partial });
      if (req.method === "GET" && path === "/api/threads") {
        const tag =
          '"' +
          instance +
          "-" +
          tree.revision +
          "-" +
          state +
          "-" +
          partial +
          '"';
        res.setHeader("ETag", tag);
        if (req.headers["if-none-match"] === tag) return send(304);
        return send(200, {
          environmentId,
          state,
          partial,
          threads: tree.rows(),
        });
      }
      if (post && path === "/api/contexts") {
        const { ids, refresh } = batch.parse(await body(req));
        return send(
          200,
          await Promise.all(
            [...new Set(ids)].map((id) =>
              service.get(id, refresh, ids.length === 1),
            ),
          ),
        );
      }
      send(404);
    } catch {
      if (!res.headersSent) send(400, { error: "invalid_request" });
      else res.end();
    }
  });
}
