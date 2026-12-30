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
const port = Number(process.env.PORT ?? 12800);
const upstream = new Upstream(origin.origin, token);
const server = createApp(new ContextService(upstream));
server.listen(port, "127.0.0.1", () => {
  console.log("T3 Context · http://127.0.0.1:" + port);
  void upstream.run();
});
function stop() {
  upstream.stop();
  server.close();
  server.closeAllConnections();
}
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
