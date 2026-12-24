import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { pathToFileURL } from "node:url";
import type { ToolSpec } from "../../../../kernel/src/ports/model.ts";
import type { PromptContext, PromptSegment } from "../../../../kernel/src/ports/prompt.ts";

/**
 * 外部能力网关参考实现：演示 MatrixCore HTTP 能力契约
 *   GET  /health
 *   GET  /prompt?agentId=&sessionId=&protocol=
 *   GET  /tools
 *   POST /tools/execute
 * 真实 skills / MCP 由业务侧在同样契约下实现，内核不依赖本包。
 */

export interface GatewayTool {
  spec: ToolSpec;
  execute(args: any, context: any): Promise<unknown> | unknown;
}

export interface ReferenceGatewayOptions {
  host?: string;
  port?: number;
  token?: string;
  /** 固定提示词分段，或按请求上下文动态构建 */
  prompt?: PromptSegment[] | ((ctx: PromptContext) => PromptSegment[] | Promise<PromptSegment[]>);
  tools?: GatewayTool[];
}

export class ReferenceCapabilityGateway {
  #opts: ReferenceGatewayOptions;
  #host: string;
  #requestedPort: number;
  #token?: string;
  #tools: Map<string, GatewayTool>;
  #server?: Server;
  #port = 0;

  constructor(opts: ReferenceGatewayOptions = {}) {
    this.#opts = opts;
    this.#host = opts.host ?? "127.0.0.1";
    this.#requestedPort = opts.port ?? 8797;
    this.#token = opts.token;
    this.#tools = new Map((opts.tools ?? []).map((tool) => [tool.spec.name, tool]));
  }

  get port(): number {
    return this.#port;
  }

  async start(): Promise<number> {
    const server = createServer((req, res) => {
      void this.#route(req, res).catch((err) => {
        if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "internal_error", message: String(err) }));
      });
    });
    this.#server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.#requestedPort, this.#host, () => {
        server.off("error", reject);
        this.#port = (server.address() as AddressInfo).port;
        resolve();
      });
    });
    return this.#port;
  }

  async stop(): Promise<void> {
    const server = this.#server;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
    this.#server = undefined;
  }

  async #route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    if (req.method === "GET" && url.pathname === "/health") {
      return sendJson(res, 200, { status: "ok", tools: [...this.#tools.keys()] });
    }
    if (this.#token && req.headers.authorization !== `Bearer ${this.#token}`) {
      return sendJson(res, 401, { error: "unauthorized" });
    }
    if (req.method === "GET" && url.pathname === "/prompt") {
      const ctx: PromptContext = {
        agentId: url.searchParams.get("agentId") ?? "default",
        sessionId: url.searchParams.get("sessionId") ?? "",
        ...(url.searchParams.get("protocol")
          ? { channel: { protocol: url.searchParams.get("protocol")!, channelId: "" } }
          : {}),
      };
      const prompt = this.#opts.prompt ?? defaultPrompt;
      const segments = typeof prompt === "function" ? await prompt(ctx) : prompt;
      return sendJson(res, 200, { segments });
    }
    if (req.method === "GET" && url.pathname === "/tools") {
      return sendJson(res, 200, { tools: [...this.#tools.values()].map((tool) => tool.spec) });
    }
    if (req.method === "POST" && url.pathname === "/tools/execute") {
      return this.#handleExecute(req, res);
    }
    return sendJson(res, 404, { error: "not_found" });
  }

  async #handleExecute(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body: any;
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return sendJson(res, 400, { error: "invalid_json" });
    }
    const callId = typeof body?.callId === "string" ? body.callId : "call_unknown";
    const name = typeof body?.name === "string" ? body.name : "";
    const tool = this.#tools.get(name);
    if (!tool) {
      return sendJson(res, 200, { callId, name, output: `unknown tool: ${name}`, isError: true });
    }
    try {
      const output = await tool.execute(body?.arguments ?? {}, body?.context ?? {});
      return sendJson(res, 200, { callId, name, output, isError: false });
    } catch (err) {
      return sendJson(res, 200, { callId, name, output: err instanceof Error ? err.message : String(err), isError: true });
    }
  }
}

export const defaultPrompt: PromptSegment[] = [
  { id: "gateway.base", text: "你是 MatrixCore 参考能力网关接入的助手，回答简洁准确。", priority: 10 },
];

export function demoTools(): GatewayTool[] {
  return [
    {
      spec: {
        name: "echo",
        description: "原样返回输入文本",
        parameters: {
          type: "object",
          properties: { text: { type: "string", description: "要返回的文本" } },
          required: ["text"],
        },
      },
      execute: (args) => ({ text: String(args?.text ?? "") }),
    },
    {
      spec: {
        name: "time",
        description: "返回当前时间（ISO 字符串）",
        parameters: { type: "object", properties: {} },
      },
      execute: () => ({ now: new Date().toISOString() }),
    },
    {
      spec: {
        name: "add",
        description: "计算两个数字之和",
        parameters: {
          type: "object",
          properties: { a: { type: "number" }, b: { type: "number" } },
          required: ["a", "b"],
        },
      },
      execute: (args) => ({ sum: Number(args?.a ?? 0) + Number(args?.b ?? 0) }),
    },
  ];
}

export function createReferenceGateway(env: NodeJS.ProcessEnv = process.env): ReferenceCapabilityGateway {
  return new ReferenceCapabilityGateway({
    host: env.MATRIXCORE_GATEWAY_HOST ?? "127.0.0.1",
    port: env.MATRIXCORE_GATEWAY_PORT ? Number(env.MATRIXCORE_GATEWAY_PORT) : 8797,
    token: env.MATRIXCORE_GATEWAY_TOKEN,
    tools: demoTools(),
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage, maxBytes = 1_000_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function main(): Promise<void> {
  const gateway = createReferenceGateway(process.env);
  const port = await gateway.start();
  process.stderr.write(JSON.stringify({ ts: new Date().toISOString(), level: "info", msg: "reference capability gateway listening", host: process.env.MATRIXCORE_GATEWAY_HOST ?? "127.0.0.1", port }) + "\n");
  const stop = async () => {
    await gateway.stop();
    process.exit(0);
  };
  process.on("SIGINT", () => void stop());
  process.on("SIGTERM", () => void stop());
}

const isMain = process.argv[1] ? import.meta.url === pathToFileURL(process.argv[1]).href : false;
if (isMain) {
  main().catch((err) => {
    process.stderr.write(JSON.stringify({ ts: new Date().toISOString(), level: "error", msg: "fatal", error: String(err) }) + "\n");
    process.exit(1);
  });
}
