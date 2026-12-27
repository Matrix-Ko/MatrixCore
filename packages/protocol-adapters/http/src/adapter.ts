import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { ProtocolAdapter, AdapterContext } from "../../../kernel/src/protocol/adapter.ts";
import type {
  EventEnvelope,
  OutboundMessagePayload,
} from "../../../kernel/src/model/types.ts";

export interface HttpAdapterOptions {
  host?: string;
  port?: number;
  protocolName?: string;
  /** 路径前缀，默认 /v1 */
  basePath?: string;
  /** 可选 Bearer 校验 */
  token?: string;
  /** 每个通道每分钟允许的入站消息数，默认 120，0 表示不限 */
  rateLimitPerMinute?: number;
}

interface SseClient {
  channelId: string;
  res: ServerResponse;
  heartbeat: NodeJS.Timeout;
}

/**
 * 通用 HTTP 协议适配器（MatrixBot 桥接协议）：
 *   POST {basePath}/messages        入站消息，返回 202
 *   GET  {basePath}/events?channelId=  SSE 订阅出站增量/最终消息
 *   GET  {basePath}/capabilities    鉴权探测与协议能力清单
 *   POST {basePath}/cancel          取消通道当前在途回合
 *   GET  /health                    健康检查
 */
export class HttpAdapter implements ProtocolAdapter {
  readonly name: string;
  #host: string;
  #requestedPort: number;
  #basePath: string;
  #token?: string;
  #rateLimit: number;
  #server?: Server;
  #ctx?: AdapterContext;
  #unsub?: () => void;
  #sse = new Set<SseClient>();
  #replyUrls = new Map<string, string>();
  #rateBuckets = new Map<string, { windowStart: number; count: number }>();
  #actualPort = 0;

  constructor(opts: HttpAdapterOptions = {}) {
    this.name = opts.protocolName ?? "http";
    this.#host = opts.host ?? "127.0.0.1";
    this.#requestedPort = opts.port ?? 8799;
    this.#basePath = (opts.basePath ?? "/v1").replace(/\/+$/, "");
    this.#token = opts.token;
    this.#rateLimit = opts.rateLimitPerMinute ?? 120;
  }

  get port(): number {
    return this.#actualPort;
  }

  async start(ctx: AdapterContext): Promise<void> {
    this.#ctx = ctx;
    const server = createServer((req, res) => {
      void this.#route(req, res).catch((err) => {
        ctx.log.error("http handler failed", { error: String(err) });
        if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "internal_error" }));
      });
    });
    this.#server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.#requestedPort, this.#host, () => {
        server.off("error", reject);
        this.#actualPort = (server.address() as AddressInfo).port;
        resolve();
      });
    });
    this.#unsub = ctx.subscribe((event) => this.#onEvent(event));
    ctx.log.info("http adapter listening", { host: this.#host, port: this.#actualPort, basePath: this.#basePath });
  }

  async stop(): Promise<void> {
    this.#unsub?.();
    for (const client of [...this.#sse]) {
      clearInterval(client.heartbeat);
      client.res.end();
      this.#sse.delete(client);
    }
    const server = this.#server;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      // 结束 keep-alive / SSE 长连接，避免关闭时卡住
      server.closeAllConnections?.();
    });
    this.#server = undefined;
  }

  async #route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const path = url.pathname;
    if (req.method === "GET" && path === "/health") {
      return sendJson(res, 200, this.#ctx?.health() ?? { status: "degraded" });
    }
    if (!this.#authorized(req)) {
      return sendJson(res, 401, { error: "unauthorized" });
    }
    if (req.method === "POST" && path === `${this.#basePath}/messages`) {
      return this.#handleInbound(req, res);
    }
    if (req.method === "GET" && path === `${this.#basePath}/events`) {
      return this.#handleSse(url, req, res);
    }
    if (req.method === "POST" && path === `${this.#basePath}/cancel`) {
      return this.#handleCancel(req, res);
    }
    if (req.method === "GET" && path === `${this.#basePath}/capabilities`) {
      return sendJson(res, 200, {
        protocol: this.name,
        basePath: this.#basePath,
        features: { messages: true, events: true, cancel: true, systemPrompt: true },
      });
    }
    return sendJson(res, 404, { error: "not_found" });
  }

  async #handleCancel(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body: any;
    try {
      body = JSON.parse(await readBody(req));
    } catch (err) {
      if (err instanceof BodyTooLargeError) return sendJson(res, 413, { error: "body_too_large" });
      return sendJson(res, 400, { error: "invalid_json" });
    }
    const channelId = typeof body?.channelId === "string" ? body.channelId.trim() : "";
    if (!channelId) return sendJson(res, 400, { error: "channelId_required" });
    const cancelled = this.#ctx?.cancelChannel({ protocol: this.name, channelId }) ?? false;
    return sendJson(res, 200, { cancelled });
  }

  #authorized(req: IncomingMessage): boolean {
    if (!this.#token) return true;
    const header = req.headers.authorization ?? "";
    return header === `Bearer ${this.#token}`;
  }

  async #handleInbound(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body: any;
    try {
      body = JSON.parse(await readBody(req));
    } catch (err) {
      if (err instanceof BodyTooLargeError) return sendJson(res, 413, { error: "body_too_large" });
      return sendJson(res, 400, { error: "invalid_json" });
    }
    const channelId = typeof body?.channelId === "string" ? body.channelId.trim() : "";
    const text = typeof body?.text === "string" ? body.text : "";
    if (!channelId) return sendJson(res, 400, { error: "channelId_required" });
    if (!text.trim()) return sendJson(res, 400, { error: "text_required" });
    if (!this.#allow(channelId)) return sendJson(res, 429, { error: "rate_limited" });

    if (typeof body.replyUrl === "string" && /^https?:\/\//.test(body.replyUrl)) {
      this.#replyUrls.set(channelId, body.replyUrl);
    }
    const payload: Record<string, unknown> = { text };
    if (typeof body.messageId === "string") payload.messageId = body.messageId;
    if (typeof body.systemPrompt === "string" && body.systemPrompt.trim()) payload.systemPrompt = body.systemPrompt;
    if (body.meta && typeof body.meta === "object") payload.meta = body.meta;
    this.#ctx?.emit("inbound.message", payload, {
      channel: { protocol: this.name, channelId },
    });
    return sendJson(res, 202, { accepted: true });
  }

  #handleSse(url: URL, req: IncomingMessage, res: ServerResponse): void {
    const channelId = url.searchParams.get("channelId") ?? "";
    if (!channelId) return void sendJson(res, 400, { error: "channelId_required" });
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.write(`event: ready\ndata: ${JSON.stringify({ channelId })}\n\n`);
    const heartbeat = setInterval(() => {
      res.write(`: ping ${Date.now()}\n\n`);
    }, 15_000);
    const client: SseClient = { channelId, res, heartbeat };
    this.#sse.add(client);
    req.on("close", () => {
      clearInterval(heartbeat);
      this.#sse.delete(client);
    });
  }

  #onEvent(event: EventEnvelope): void {
    if (
      event.type !== "outbound.delta" &&
      event.type !== "outbound.reasoning" &&
      event.type !== "outbound.message" &&
      event.type !== "tool.started" &&
      event.type !== "tool.finished" &&
      event.type !== "turn.finished"
    ) return;
    if (event.channel?.protocol !== this.name) return;
    const channelId = event.channel.channelId;
    const data = JSON.stringify({
      type: event.type,
      sessionId: event.sessionId,
      channel: event.channel,
      payload: event.payload,
    });
    for (const client of this.#sse) {
      if (client.channelId !== channelId) continue;
      client.res.write(`event: ${event.type}\ndata: ${data}\n\n`);
    }
    if (event.type === "outbound.message") {
      const replyUrl = this.#replyUrls.get(channelId);
      if (replyUrl) {
        const payload = event.payload as OutboundMessagePayload;
        void fetch(replyUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(this.#token ? { Authorization: `Bearer ${this.#token}` } : {}),
          },
          body: JSON.stringify({
            protocol: this.name,
            channelId,
            sessionId: event.sessionId,
            text: payload.text,
            replyTo: payload.replyTo,
            meta: payload.meta,
          }),
        }).catch((err) => this.#ctx?.log.warn("reply webhook failed", { channelId, error: String(err) }));
      }
    }
  }

  #allow(channelId: string): boolean {
    if (this.#rateLimit <= 0) return true;
    const now = Date.now();
    let bucket = this.#rateBuckets.get(channelId);
    if (!bucket || now - bucket.windowStart >= 60_000) {
      bucket = { windowStart: now, count: 0 };
      this.#rateBuckets.set(channelId, bucket);
    }
    if (bucket.count >= this.#rateLimit) return false;
    bucket.count++;
    return true;
  }

  protected get context(): AdapterContext | undefined {
    return this.#ctx;
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

class BodyTooLargeError extends Error {
  constructor() {
    super("body too large");
    this.name = "BodyTooLargeError";
  }
}

function readBody(req: IncomingMessage, maxBytes = 1_000_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    let settled = false;
    const chunks: Buffer[] = [];
    const onData = (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        settled = true;
        req.off("data", onData);
        req.resume(); // 丢弃剩余请求体，保证 413 响应能正常写回
        reject(new BodyTooLargeError());
        return;
      }
      chunks.push(chunk);
    };
    req.on("data", onData);
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}


export function createAdapter(env: NodeJS.ProcessEnv = process.env): HttpAdapter {
  return new HttpAdapter({
    host: env.MATRIXCORE_HTTP_HOST ?? "127.0.0.1",
    port: env.MATRIXCORE_HTTP_PORT ? Number(env.MATRIXCORE_HTTP_PORT) : 8799,
    token: env.MATRIXCORE_HTTP_TOKEN,
    rateLimitPerMinute: env.MATRIXCORE_HTTP_RATE_LIMIT ? Number(env.MATRIXCORE_HTTP_RATE_LIMIT) : undefined,
  });
}
