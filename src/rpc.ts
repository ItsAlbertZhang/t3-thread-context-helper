import WebSocket from "ws";
import type {
  FromClientEncoded,
  FromServerEncoded,
} from "effect/rpc/RpcMessage";

type Pending = {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  chunk?: (item: unknown) => void;
};
// Effect RPC layerJson. Only Shell uses streaming, with explicit backpressure.
export class Rpc {
  socket: WebSocket;
  private calls = new Map<string, Pending>();
  private serial = 0;
  private closed = false;
  private heartbeat?: NodeJS.Timeout;
  private open: Promise<void>;
  constructor(origin: string, authorization: string) {
    const url = new URL("/ws?orchestrationProtocol=2", origin);
    url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
    const ws = (this.socket = new WebSocket(url, {
      headers: { authorization },
      handshakeTimeout: 10000,
    }));
    this.open = new Promise((resolve, reject) => {
      ws.once("open", () => {
        let alive = true;
        ws.on("pong", () => {
          alive = true;
        });
        this.heartbeat = setInterval(() => {
          if (!alive) return this.stop();
          alive = false;
          ws.ping();
        }, 20000);
        resolve();
      });
      ws.on("error", (err) => {
        const error = new Error(
          /401|403/.test(err.message) ? "auth" : "offline",
        );
        reject(error);
        this.stop(error);
      });
      ws.once("close", () => {
        reject(new Error("offline"));
        this.stop();
      });
    });
    ws.on("message", (data) => {
      try {
        const json = JSON.parse(data.toString());
        for (const msg of Array.isArray(json) ? json : [json]) this.handle(msg);
      } catch (error) {
        this.stop(error instanceof Error ? error : new Error("protocol"));
      }
    });
  }
  private send(message: FromClientEncoded) {
    this.socket.send(JSON.stringify(message));
  }
  private handle(msg: FromServerEncoded) {
    if (msg._tag === "Pong") return;
    if (msg._tag !== "Chunk" && msg._tag !== "Exit")
      throw new Error("protocol");
    const call = this.calls.get(String(msg.requestId));
    if (!call) return;
    if (msg._tag === "Chunk") {
      for (const item of msg.values) call.chunk?.(item);
      this.send({ _tag: "Ack", requestId: msg.requestId });
    } else if (msg.exit._tag === "Success") call.resolve(msg.exit.value);
    else call.reject(new Error("rpc_error"));
  }
  async call(method: string, payload: object, chunk?: (item: unknown) => void) {
    await this.open;
    if (this.closed) throw new Error("offline");
    const id = String(++this.serial);
    let timer: NodeJS.Timeout | undefined;
    return new Promise<unknown>((resolve, reject) => {
      this.calls.set(id, { resolve, reject, chunk });
      if (!chunk)
        timer = setTimeout(() => {
          reject(new Error("timeout"));
          if (!this.closed) this.send({ _tag: "Interrupt", requestId: id });
        }, 15000);
      this.send({
        _tag: "Request",
        id,
        tag: "orchestration." + method,
        payload,
        headers: [],
      });
    }).finally(() => {
      clearTimeout(timer);
      this.calls.delete(id);
    });
  }
  stop(error = new Error("offline")) {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.heartbeat);
    for (const p of this.calls.values()) p.reject(error);
    this.calls.clear();
    this.socket.terminate();
  }
}
