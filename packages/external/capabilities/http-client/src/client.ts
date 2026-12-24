import type { ToolCall, ToolSpec } from "../../../../kernel/src/ports/model.ts";
import type { PromptContext, PromptPort, PromptSegment } from "../../../../kernel/src/ports/prompt.ts";
import type { ToolExecutionContext, ToolPort, ToolResult } from "../../../../kernel/src/ports/tool.ts";

export interface HttpCapabilityConfig {
  baseUrl: string;
  token?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * 外部能力网关的 HTTP 客户端。skills、MCP、提示词、记忆都由网关实现，
 * 内核只把 HTTP 协议当传输层，不包含任何具体能力。
 *
 * 约定：
 *   GET  {baseUrl}/prompt?agentId=&sessionId=  → {segments:[{id,text,dynamic?,priority?}]}
 *   GET  {baseUrl}/tools                       → {tools: ToolSpec[]}
 *   POST {baseUrl}/tools/execute               → {callId,name,output,isError?}
 */
export class HttpCapabilityClient implements PromptPort, ToolPort {
  #cfg: HttpCapabilityConfig;

  constructor(cfg: HttpCapabilityConfig) {
    this.#cfg = cfg;
  }

  async build(ctx: PromptContext): Promise<PromptSegment[]> {
    const url = new URL(`${this.#cfg.baseUrl.replace(/\/+$/, "")}/prompt`);
    url.searchParams.set("agentId", ctx.agentId);
    url.searchParams.set("sessionId", ctx.sessionId);
    if (ctx.channel) url.searchParams.set("protocol", ctx.channel.protocol);
    const json = await this.#request(url.toString(), { method: "GET" });
    const segments = Array.isArray(json?.segments) ? json.segments : [];
    return segments
      .filter((s: any) => s && typeof s.text === "string" && typeof s.id === "string")
      .map((s: any) => ({ id: s.id, text: s.text, dynamic: !!s.dynamic, priority: s.priority }));
  }

  async listTools(_ctx: ToolExecutionContext): Promise<ToolSpec[]> {
    const json = await this.#request(`${this.#cfg.baseUrl.replace(/\/+$/, "")}/tools`, { method: "GET" });
    const tools = Array.isArray(json?.tools) ? json.tools : [];
    return tools
      .filter((t: any) => t && typeof t.name === "string")
      .map((t: any) => ({
        name: t.name,
        description: String(t.description ?? ""),
        parameters: (t.parameters && typeof t.parameters === "object") ? t.parameters : { type: "object", properties: {} },
      }));
  }

  async execute(call: ToolCall, ctx: ToolExecutionContext): Promise<ToolResult> {
    const json = await this.#request(`${this.#cfg.baseUrl.replace(/\/+$/, "")}/tools/execute`, {
      method: "POST",
      body: JSON.stringify({
        callId: call.id,
        name: call.name,
        arguments: call.arguments,
        context: { sessionId: ctx.sessionId, agentId: ctx.agentId, channel: ctx.channel },
      }),
    });
    return {
      callId: call.id,
      name: call.name,
      output: json?.output ?? json ?? null,
      isError: !!json?.isError,
    };
  }

  async #request(url: string, init: RequestInit): Promise<any> {
    const fetchImpl = this.#cfg.fetchImpl ?? fetch;
    const signal = AbortSignal.timeout(this.#cfg.timeoutMs ?? 30_000);
    const res = await fetchImpl(url, {
      ...init,
      headers: {
        "Content-Type": "application/json",
        ...(this.#cfg.token ? { Authorization: `Bearer ${this.#cfg.token}` } : {}),
        ...(init.headers ?? {}),
      },
      signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`capability gateway HTTP ${res.status}: ${text.slice(0, 200)}`);
    }
    const text = await res.text();
    return text ? JSON.parse(text) : {};
  }
}

export function createPromptAndToolPort(env: NodeJS.ProcessEnv = process.env): { prompt?: PromptPort; tool?: ToolPort } {
  const baseUrl = env.MATRIXCORE_CAPABILITY_BASE_URL;
  if (!baseUrl) return {};
  const client = new HttpCapabilityClient({
    baseUrl,
    token: env.MATRIXCORE_CAPABILITY_TOKEN,
    timeoutMs: env.MATRIXCORE_CAPABILITY_TIMEOUT_MS ? Number(env.MATRIXCORE_CAPABILITY_TIMEOUT_MS) : undefined,
  });
  return { prompt: client, tool: client };
}
