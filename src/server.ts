import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { randomBytes } from "node:crypto";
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
        "Read T3 context tokens. For this thread use currentThreadId from t3_thread_list. Null means unknown. Incomplete indicates partial history.",
      annotations: { readOnlyHint: true },
      inputSchema: z.strictObject({ threadId: id }),
    },
    async ({ threadId }) => {
      const { context, incomplete, error, stale } = await service.get(
        threadId,
        true,
        true,
      );
      if (error || stale) return result({ error: error ?? "offline" }, true);
      const percent = context?.usedPercentage;
      return result({
        used: context?.usedTokens ?? null,
        max: context?.maxTokens ?? null,
        remaining: context?.remainingTokens ?? null,
        percent: percent == null ? null : Math.round(percent * 10) / 10,
        ...(incomplete ? { incomplete: true } : {}),
      });
    },
  );
  res.once("close", () => {
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, data);
}
function allowed(req: IncomingMessage, proxyOrigin?: string) {
  const { headers, socket } = req;
  const { host, origin } = headers;
  if (socket.remoteAddress !== "127.0.0.1" || !host || "forwarded" in headers)
    return false;

  const forwardedHost = headers["x-forwarded-host"];
  const proto = headers["x-forwarded-proto"];
  const client = headers["x-forwarded-for"];
  if (
    forwardedHost !== undefined ||
    proto !== undefined ||
    client !== undefined
  ) {
    // The local proxy enforces authentication. Check the configured origin independently.
    return (
      proxyOrigin === "https://" + host &&
      forwardedHost === host &&
      proto === "https" &&
      !!client &&
      (origin === undefined || origin === proxyOrigin)
    );
  }
  return (
    (host === "127.0.0.1:" + socket.localPort ||
      host === "localhost:" + socket.localPort) &&
    (origin === undefined || origin === "http://" + host)
  );
}

export function createApp(service: ContextService, proxyOrigin?: string) {
  const instance = randomBytes(8).toString("hex");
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
      if (!allowed(req, proxyOrigin)) return send(403);
      const path = req.url === "/" ? "/index.html" : (req.url ?? "");
      const post = req.method === "POST";
      if (path === "/mcp") {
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
