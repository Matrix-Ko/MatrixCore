import type { ToolCall, ToolSpec } from "../../../../kernel/src/ports/model.ts";
import type { ToolExecutionContext, ToolPort, ToolResult } from "../../../../kernel/src/ports/tool.ts";

/**
 * MatrixCore 长期记忆工具包（内核外能力包）。
 * 直接调用 MatrixBot 全平台共用的 matrix-memory HTTP 服务（默认 127.0.0.1:8791），
 * 与 MatrixBot 的长期记忆目录、MEMORY / MEMORY_READ / RULE 协议读写同一份账号记忆。
 * 账号不写死：按 MATRIXCORE_MEMORY_ACCOUNT 配置传入，不配就不带 account，由服务端决定默认账号。
 * 通过 ToolPort 接入内核，内核本身不包含任何记忆实现。
 */

export interface MatrixMemoryOptions {
  baseUrl?: string;
  account?: string;
  scopeRef?: string;
  source?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

interface HandlerResult {
  output: unknown;
  isError?: boolean;
}

type ToolHandler = (call: ToolCall, args: Record<string, any>, ctx: ToolExecutionContext) => Promise<HandlerResult> | HandlerResult;

const DEFAULT_BASE_URL = "http://127.0.0.1:8791";
const DEFAULT_TIMEOUT_MS = 8_000;
const KINDS = ["fact", "preference", "rule", "project", "person"];
const SCOPES = ["global", "project", "agent"];

export class MatrixMemoryToolPort implements ToolPort {
  readonly baseUrl: string;
  /** 账号；不配置时不传 account，由 matrix-memory 服务用自己的默认账号 */
  readonly account?: string;
  readonly scopeRef?: string;
  readonly source: string;
  readonly timeoutMs: number;
  readonly fetchImpl: typeof fetch;
  readonly tools = new Map<string, { spec: ToolSpec; handler: ToolHandler }>();

  constructor(opts: MatrixMemoryOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.account = opts.account?.trim() || undefined;
    this.scopeRef = opts.scopeRef?.trim() || undefined;
    this.source = opts.source?.trim() || "matrixcore:agent";
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.#registerAll();
  }

  listTools(_ctx: ToolExecutionContext): ToolSpec[] {
    return [...this.tools.values()].map((t) => t.spec);
  }

  async execute(call: ToolCall, ctx: ToolExecutionContext): Promise<ToolResult> {
    const tool = this.tools.get(call.name);
    if (!tool) {
      return { callId: call.id, name: call.name, output: `未知工具：${call.name}`, isError: true };
    }
    const args = call.arguments && typeof call.arguments === "object" && !Array.isArray(call.arguments)
      ? (call.arguments as Record<string, any>)
      : {};
    try {
      const result = await tool.handler(call, args, ctx);
      return { callId: call.id, name: call.name, output: result.output, ...(result.isError ? { isError: true } : {}) };
    } catch (err) {
      return { callId: call.id, name: call.name, output: errorText(err), isError: true };
    }
  }

  #register(name: string, description: string, parameters: Record<string, unknown>, handler: ToolHandler): void {
    this.tools.set(name, { spec: { name, description, parameters }, handler });
  }

  #defaultScopeRef(ctx: ToolExecutionContext): string | undefined {
    return this.scopeRef || ctx.agentId || undefined;
  }

  #scopeRefOf(args: Record<string, any>, ctx: ToolExecutionContext): string | undefined {
    const raw = typeof args.scope_ref === "string" ? args.scope_ref.trim() : "";
    return raw || this.#defaultScopeRef(ctx);
  }

  async #request(
    method: string,
    path: string,
    params: Record<string, unknown>,
    body: Record<string, unknown> | undefined,
    ctx: ToolExecutionContext,
  ): Promise<any> {
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null) continue;
      url.searchParams.set(key, String(value));
    }
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
    let res: Response;
    try {
      res = await this.fetchImpl(url.toString(), {
        method,
        headers: { "Content-Type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal,
      });
    } catch (err) {
      throw new Error(`记忆服务不可达（${this.baseUrl}）：${errorText(err)}`);
    }
    const raw = await res.text();
    let json: any = {};
    try {
      json = raw ? JSON.parse(raw) : {};
    } catch {
      throw new Error(`记忆服务返回非 JSON（HTTP ${res.status}）：${raw.slice(0, 200)}`);
    }
    if (!res.ok || json?.ok === false) {
      throw new Error(`记忆服务错误（HTTP ${res.status}）：${json?.error ?? raw.slice(0, 200)}`);
    }
    return json;
  }

  #registerAll(): void {
    this.#register(
      "memory_context",
      "取这个账号的长期记忆（目录 + 最相关几条的正文，可直接用）。开始任务前、或需要了解用户偏好/规则/项目背景时先调用。",
      {
        type: "object",
        properties: {
          query: { type: "string", description: "当前任务关键词；留空则按重要度和新近度取" },
          budget: { type: "number", description: "返回文本的字符上限，默认 1200" },
          expand: { type: "number", description: "自动展开几条正文，默认 2" },
          scope_ref: { type: "string", description: "项目路径或 Agent 标识；留空时自动带上当前 Agent 自己的记忆" },
        },
      },
      async (_call, args, ctx) => {
        const data = await this.#request(
          "GET",
          "/v1/brief",
          {
            account: this.account,
            q: typeof args.query === "string" ? args.query : "",
            budget: clampInt(args.budget, 1200, 100, 8000),
            expand: clampInt(args.expand, 2, 0, 8),
            scope_ref: this.#scopeRefOf(args, ctx),
          },
          undefined,
          ctx,
        );
        return { output: typeof data.text === "string" && data.text.trim() ? data.text : "（暂无相关长期记忆）" };
      },
    );

    this.#register(
      "memory_index",
      "只看记忆目录：标题、摘要、id、类型，不含正文。条目多时先看目录，再挑需要的用 memory_read 读全文。",
      {
        type: "object",
        properties: {
          query: { type: "string", description: "关键词；留空按重要度/新近度" },
          limit: { type: "number", description: "默认 20" },
          scope_ref: { type: "string" },
        },
      },
      async (_call, args, ctx) => {
        const data = await this.#request(
          "GET",
          "/v1/index",
          {
            account: this.account,
            q: typeof args.query === "string" ? args.query : "",
            limit: clampInt(args.limit, 20, 1, 100),
            scope_ref: this.#scopeRefOf(args, ctx),
          },
          undefined,
          ctx,
        );
        const rows = Array.isArray(data.entries) ? data.entries : [];
        const slim = rows.map((r: any) => pick(r, ["id", "title", "summary", "kind", "importance", "pinned", "scope", "score"]));
        return { output: slim.length ? JSON.stringify(slim, null, 1) : "（没有匹配的记忆）" };
      },
    );

    this.#register(
      "memory_read",
      "按 id 读取一条记忆的正文（只读一跳，读完就执行，不要再顺着正文继续链式读取）。",
      {
        type: "object",
        properties: {
          id: { type: "string", description: "memory_index / memory_search 返回的 id" },
          scope_ref: { type: "string" },
        },
        required: ["id"],
      },
      async (_call, args, ctx) => {
        const id = typeof args.id === "string" ? args.id.trim() : "";
        if (!id) return { output: "id 必填", isError: true };
        const data = await this.#request(
          "GET",
          "/v1/read",
          { account: this.account, id, scope_ref: this.#scopeRefOf(args, ctx) },
          undefined,
          ctx,
        );
        const entry = data.entry ?? {};
        return { output: JSON.stringify(pick(entry, ["id", "title", "content", "kind", "tags", "importance", "scope", "scope_ref"]), null, 1) };
      },
    );

    this.#register(
      "memory_capabilities",
      "看本账号下每个 Agent 名下有哪几条记忆（标题+摘要）。想知道「这件事该找谁」时先看它。",
      {
        type: "object",
        properties: {
          per_agent: { type: "number", description: "每个 Agent 给几条，默认 3" },
        },
      },
      async (_call, args, ctx) => {
        const data = await this.#request(
          "GET",
          "/v1/capabilities",
          { account: this.account, per_agent: clampInt(args.per_agent, 3, 0, 20) },
          undefined,
          ctx,
        );
        return { output: JSON.stringify(data.agents ?? data, null, 1) };
      },
    );

    this.#register(
      "memory_search",
      "按关键词检索长期记忆条目，返回结构化结果（含 id、标题、类型、重要度、来源）。",
      {
        type: "object",
        properties: {
          query: { type: "string" },
          limit: { type: "number", description: "默认 12" },
          kinds: { type: "array", items: { type: "string", enum: KINDS }, description: "可选，按类型过滤" },
          scope_ref: { type: "string" },
        },
        required: ["query"],
      },
      async (_call, args, ctx) => {
        const kinds = Array.isArray(args.kinds) ? args.kinds.filter((k: unknown) => typeof k === "string").join(",") : "";
        const data = await this.#request(
          "GET",
          "/v1/search",
          {
            account: this.account,
            q: typeof args.query === "string" ? args.query : "",
            limit: clampInt(args.limit, 12, 1, 50),
            ...(kinds ? { kinds } : {}),
            scope_ref: this.#scopeRefOf(args, ctx),
          },
          undefined,
          ctx,
        );
        const rows = Array.isArray(data.entries) ? data.entries : [];
        const slim = rows.map((r: any) =>
          pick(r, ["id", "title", "kind", "importance", "content", "tags", "source", "score"]),
        );
        return { output: slim.length ? JSON.stringify(slim, null, 1) : "（没有匹配的记忆）" };
      },
    );

    this.#register(
      "memory_add",
      "写入一条长期记忆。用户说“记一下/以后都这样/我的偏好是”时调用。默认记到当前 Agent 自己名下（scope=agent），要所有 Agent 共享传 scope=global。",
      {
        type: "object",
        properties: {
          content: { type: "string", description: "一条独立、可单独理解的事实或偏好" },
          title: { type: "string", description: "可选，20 字以内的标题；不填自动从正文提取" },
          kind: { type: "string", enum: KINDS, description: "默认 fact" },
          importance: { type: "number", minimum: 1, maximum: 5, description: "默认 3" },
          pinned: { type: "boolean", description: "true = 每轮都进目录（红线/关键流程用）" },
          tags: { type: "array", items: { type: "string" } },
          scope: { type: "string", enum: SCOPES, description: "默认 agent（记到当前 Agent 名下）；global=所有 Agent 共享；project=按项目共享" },
          scope_ref: { type: "string", description: "scope=project 时的项目路径；scope=agent 时留空即当前 Agent" },
        },
        required: ["content"],
      },
      async (_call, args, ctx) => {
        const content = typeof args.content === "string" ? args.content.trim() : "";
        if (!content) return { output: "content 必填", isError: true };
        const scope = SCOPES.includes(args.scope) ? args.scope : "agent";
        const body: Record<string, unknown> = {
          account: this.account,
          content,
          kind: KINDS.includes(args.kind) ? args.kind : "fact",
          importance: clampInt(args.importance, 3, 1, 5),
          pinned: !!args.pinned,
          scope,
          source: typeof args.source === "string" && args.source.trim() ? args.source.trim() : this.source,
          actor: "matrixcore",
        };
        if (typeof args.title === "string" && args.title.trim()) body.title = args.title.trim();
        if (Array.isArray(args.tags)) body.tags = args.tags.filter((t: unknown) => typeof t === "string" && t.trim());
        const ref = typeof args.scope_ref === "string" && args.scope_ref.trim()
          ? args.scope_ref.trim()
          : scope === "agent"
            ? this.#defaultScopeRef(ctx)
            : undefined;
        if (scope !== "global" && ref) body.scope_ref = ref;
        const data = await this.#request("POST", "/v1/entries", {}, body, ctx);
        const row = data.entry ?? {};
        return {
          output: JSON.stringify(
            {
              ok: true,
              duplicate: !!data.duplicate,
              id: row.id,
              scope: row.scope,
              scope_ref: row.scope_ref ?? null,
              title: row.title,
              content: row.content,
            },
            null,
            1,
          ),
        };
      },
    );

    this.#register(
      "memory_update",
      "修改一条记忆（内容/类型/重要度/标签/标题/置顶）。",
      {
        type: "object",
        properties: {
          id: { type: "string" },
          content: { type: "string" },
          title: { type: "string" },
          kind: { type: "string", enum: KINDS },
          importance: { type: "number", minimum: 1, maximum: 5 },
          pinned: { type: "boolean" },
          tags: { type: "array", items: { type: "string" } },
        },
        required: ["id"],
      },
      async (_call, args, ctx) => {
        const id = typeof args.id === "string" ? args.id.trim() : "";
        if (!id) return { output: "id 必填", isError: true };
        const body: Record<string, unknown> = { account: this.account, actor: "matrixcore" };
        if (typeof args.content === "string" && args.content.trim()) body.content = args.content.trim();
        if (typeof args.title === "string" && args.title.trim()) body.title = args.title.trim();
        if (KINDS.includes(args.kind)) body.kind = args.kind;
        if (args.importance !== undefined) body.importance = clampInt(args.importance, 3, 1, 5);
        if (typeof args.pinned === "boolean") body.pinned = args.pinned;
        if (Array.isArray(args.tags)) body.tags = args.tags.filter((t: unknown) => typeof t === "string" && t.trim());
        const data = await this.#request("PATCH", `/v1/entries/${encodeURIComponent(id)}`, {}, body, ctx);
        const row = data.entry ?? {};
        return { output: JSON.stringify({ ok: true, id: row.id, title: row.title, content: row.content, kind: row.kind, importance: row.importance }, null, 1) };
      },
    );

    this.#register(
      "memory_delete",
      "归档一条记忆（不物理删除，可回溯）。仅在用户明确要求忘掉某事时使用。",
      {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
      },
      async (_call, args, ctx) => {
        const id = typeof args.id === "string" ? args.id.trim() : "";
        if (!id) return { output: "id 必填", isError: true };
        const data = await this.#request("DELETE", `/v1/entries/${encodeURIComponent(id)}`, { account: this.account }, undefined, ctx);
        return { output: JSON.stringify({ ok: !!data.archived, archived: data.archived ?? id }, null, 1) };
      },
    );

    this.#register(
      "memory_stats",
      "查看这个账号的记忆规模与类型分布。",
      { type: "object", properties: {} },
      async (_call, _args, ctx) => {
        const data = await this.#request("GET", "/v1/stats", { account: this.account }, undefined, ctx);
        const { ok: _ok, ...stats } = data;
        return { output: JSON.stringify(stats, null, 1) };
      },
    );
  }
}

export function createMatrixMemoryToolPort(
  env: NodeJS.ProcessEnv = process.env,
  opts: MatrixMemoryOptions & { agentId?: string } = {},
): MatrixMemoryToolPort {
  const intEnv = (key: string): number | undefined => {
    const raw = env[key];
    if (!raw) return undefined;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  };
  const scopeRef =
    opts.scopeRef?.trim() ||
    env.MATRIXCORE_MEMORY_SCOPE_REF?.trim() ||
    opts.agentId?.trim() ||
    env.MATRIXCORE_AGENT_ID?.trim() ||
    "matrixcore";
  return new MatrixMemoryToolPort({
    ...opts,
    baseUrl: opts.baseUrl ?? env.MATRIXCORE_MEMORY_BASE_URL ?? env.MATRIX_MEMORY_URL ?? DEFAULT_BASE_URL,
    account: opts.account ?? env.MATRIXCORE_MEMORY_ACCOUNT ?? env.MATRIX_MEMORY_ACCOUNT,
    scopeRef,
    source: opts.source ?? env.MATRIXCORE_MEMORY_SOURCE,
    timeoutMs: opts.timeoutMs ?? intEnv("MATRIXCORE_MEMORY_TIMEOUT_MS"),
  });
}

export function memoryToolsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = (env.MATRIXCORE_MEMORY ?? "").toLowerCase();
  return ["1", "true", "on", "yes"].includes(flag);
}

function pick(row: any, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!row || typeof row !== "object") return out;
  for (const key of keys) if (row[key] !== undefined) out[key] = row[key];
  return out;
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
