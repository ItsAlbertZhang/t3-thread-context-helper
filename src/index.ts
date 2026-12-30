import { createApp } from "./server.ts";
import { Upstream } from "./upstream.ts";
import { ContextService } from "./service.ts";

function required(name: string) {
  const v = process.env[name]?.trim();
  if (!v) throw new Error("Missing " + name + " (see .env.example)");
  return v;
}
function parseOrigin(value: string) {
  const url = new URL(value);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.href !== url.origin + "/"
  )
    throw new Error("Expected a bare HTTP(S) origin");
  return url;
}
const origin = parseOrigin(required("T3_ORIGIN"));
const token = required("T3_TOKEN");
const webKey = required("WEB_KEY");
const mcpKey = required("MCP_KEY");
if (
  new Set([webKey, mcpKey, token]).size !== 3 ||
  Math.min(webKey.length, mcpKey.length) < 24
)
  throw new Error(
    "Use distinct secrets, at least 24 characters per helper key",
  );
const port = Number(process.env.PORT ?? 4317);
const origins = [
  parseOrigin("http://127.0.0.1:" + port),
  parseOrigin("http://localhost:" + port),
];
if (process.env.PUBLIC_ORIGIN)
  origins.push(parseOrigin(process.env.PUBLIC_ORIGIN));
const upstream = new Upstream(origin.origin, token);
const server = createApp(new ContextService(upstream), {
  origins,
  webKey,
  mcpKey,
});
server.listen(port, "127.0.0.1", () => {
  console.log("T3 Context · " + origins[0].origin);
  void upstream.run();
});
function stop() {
  upstream.stop();
  server.close();
  server.closeAllConnections();
}
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
