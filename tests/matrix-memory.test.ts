import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  MatrixMemoryToolPort,
  createMatrixMemoryToolPort,
  memoryToolsEnabled,
} from "../packages/external/capabilities/matrix-memory/src/port.ts";
import { LocalToolPort, composeToolPorts } from "../packages/external/capabilities/local-tools/src/port.ts";
import type { ToolCall } from "../packages/kernel/src/ports/model.ts";

const ctx = { sessionId: "s1", agentId: "agent-kernel", channel: { protocol: "http", channelId: "c1" } };

function call(name: string, args: unknown, id = "c1"): ToolCall {
  return { id, name, arguments: args };
}

type Recorded = { method: string; url: URL; body: any };
type Responder = (req: Recorded) => { status?: number; json: unknown };

async function withFakeMemory(responder: Responder, fn: (baseUrl: string, calls: Recorded[]) => Promise<void>): Promise<void> {
  const calls: Recorded[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const rec: Recorded = {
        method: req.method ?? "GET",
        url: new URL(req.url ?? "/", "http://127.0.0.1"),
        body: raw ? JSON.parse(raw) : undefined,
      };
      calls.push(rec);
      const out = responder(rec);
      res.writeHead(out.status ?? 200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(out.json));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    await fn(`http://127.0.0.1:${port}`, calls);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("记忆工具：列表包含全部工具且参数为对象", async () => {
  const port = new MatrixMemoryToolPort({ baseUrl: "http://127.0.0.1:1" });
  const specs = await port.listTools(ctx);
  const names = specs.map((s) => s.name);
  for (const expected of [
    "memory_context", "memory_index", "memory_read", "memory_capabilities",
    "memory_search", "memory_add", "memory_update", "memory_delete", "memory_stats",
  ]) {
    assert.ok(names.includes(expected), `缺少工具 ${expected}`);
  }
  for (const spec of specs) assert.equal((spec.parameters as any).type, "object");
});

test("记忆工具：查询类接口携带 account 与默认 scope_ref", async () => {
  await withFakeMemory((req) => {
    const p = req.url.pathname;
    if (p === "/v1/brief") return { json: { ok: true, text: "【长期记忆】示例", entries: [] } };
    if (p === "/v1/index") return { json: { ok: true, entries: [{ id: "e1", title: "标题", extra: 1 }] } };
    if (p === "/v1/read") return { json: { ok: true, entry: { id: "e1", title: "标题", content: "正文" } } };
    if (p === "/v1/search") return { json: { ok: true, entries: [{ id: "e1", title: "标题", content: "正文", score: 1 }] } };
    if (p === "/v1/capabilities") return { json: { ok: true, agents: { a1: [] } } };
    if (p === "/v1/stats") return { json: { ok: true, total: 3 } };
    return { status: 404, json: { ok: false, error: "not found" } };
  }, async (baseUrl, calls) => {
    const port = new MatrixMemoryToolPort({ baseUrl, account: "acct-a", scopeRef: "scope-agent" });
    const brief = await port.execute(call("memory_context", { query: "选股", budget: 800 }), ctx);
    assert.equal(brief.output, "【长期记忆】示例");
    assert.equal(calls[0].url.searchParams.get("account"), "acct-a");
    assert.equal(calls[0].url.searchParams.get("scope_ref"), "scope-agent");
    assert.equal(calls[0].url.searchParams.get("budget"), "800");

    const index = await port.execute(call("memory_index", { query: "x", limit: 5 }), ctx);
    assert.match(String(index.output), /"id": "e1"/);
    assert.doesNotMatch(String(index.output), /"extra"/);

    const read = await port.execute(call("memory_read", { id: "e1", scope_ref: "other" }), ctx);
    assert.match(String(read.output), /正文/);
    assert.equal(calls[2].url.searchParams.get("scope_ref"), "other");

    const search = await port.execute(call("memory_search", { query: "习惯", kinds: ["preference"] }), ctx);
    assert.match(String(search.output), /"score": 1/);
    assert.equal(calls[3].url.searchParams.get("kinds"), "preference");

    const caps = await port.execute(call("memory_capabilities", { per_agent: 2 }), ctx);
    assert.match(String(caps.output), /a1/);

    const stats = await port.execute(call("memory_stats", {}), ctx);
    assert.match(String(stats.output), /"total": 3/);
    assert.doesNotMatch(String(stats.output), /"ok": true/);
  });
});

test("记忆工具：memory_add 默认写入当前 Agent 桶", async () => {
  await withFakeMemory((req) => {
    if (req.url.pathname === "/v1/entries" && req.method === "POST") {
      const b = req.body;
      return { json: { ok: true, duplicate: false, entry: { id: "new1", scope: b.scope, scope_ref: b.scope_ref ?? null, title: b.title ?? "自动标题", content: b.content } } };
    }
    return { status: 404, json: { ok: false, error: "not found" } };
  }, async (baseUrl, calls) => {
    const port = new MatrixMemoryToolPort({ baseUrl, account: "acct-a", scopeRef: "agent-x" });
    const res = await port.execute(call("memory_add", { content: "用户偏好简洁回复", kind: "preference", importance: 4, tags: ["风格"] }), ctx);
    assert.match(String(res.output), /"id": "new1"/);
    assert.equal(calls[0].body.account, "acct-a");
    assert.equal(calls[0].body.scope, "agent");
    assert.equal(calls[0].body.scope_ref, "agent-x");
    assert.equal(calls[0].body.kind, "preference");
    assert.equal(calls[0].body.importance, 4);
    assert.equal(calls[0].body.source, "matrixcore:agent");
    assert.equal(calls[0].body.actor, "matrixcore");

    const global = await port.execute(call("memory_add", { content: "公共事实", scope: "global" }), ctx);
    assert.ok(global);
    assert.equal(calls[1].body.scope, "global");
    assert.equal(calls[1].body.scope_ref, undefined);
  });
});

test("记忆工具：memory_update / memory_delete 走 PATCH 与 DELETE", async () => {
  await withFakeMemory((req) => {
    if (req.url.pathname === "/v1/entries/e9" && req.method === "PATCH") {
      return { json: { ok: true, entry: { id: "e9", title: "新标题", content: req.body.content, kind: req.body.kind, importance: req.body.importance } } };
    }
    if (req.url.pathname === "/v1/entries/e9" && req.method === "DELETE") {
      return { json: { ok: true, archived: "e9" } };
    }
    return { status: 404, json: { ok: false, error: "not found" } };
  }, async (baseUrl, calls) => {
    const port = new MatrixMemoryToolPort({ baseUrl, account: "acct-a" });
    const upd = await port.execute(call("memory_update", { id: "e9", content: "改后内容", kind: "fact", importance: 5 }), ctx);
    assert.match(String(upd.output), /"importance": 5/);
    assert.equal(calls[0].method, "PATCH");
    assert.equal(calls[0].body.account, "acct-a");
    assert.equal(calls[0].body.content, "改后内容");

    const del = await port.execute(call("memory_delete", { id: "e9" }), ctx);
    assert.match(String(del.output), /"archived": "e9"/);
    assert.equal(calls[1].method, "DELETE");
    assert.equal(calls[1].url.searchParams.get("account"), "acct-a");
  });
});

test("记忆工具：缺参、服务报错与不可达都返回 isError", async () => {
  await withFakeMemory((req) => {
    if (req.url.pathname === "/v1/search") return { status: 500, json: { ok: false, error: "db boom" } };
    return { status: 404, json: { ok: false, error: "not found" } };
  }, async (baseUrl) => {
    const port = new MatrixMemoryToolPort({ baseUrl, timeoutMs: 2000 });
    const noId = await port.execute(call("memory_read", {}), ctx);
    assert.equal(noId.isError, true);
    assert.match(String(noId.output), /id 必填/);

    const err = await port.execute(call("memory_search", { query: "x" }), ctx);
    assert.equal(err.isError, true);
    assert.match(String(err.output), /db boom/);
  });

  const offline = new MatrixMemoryToolPort({ baseUrl: "http://127.0.0.1:1", timeoutMs: 1000 });
  const down = await offline.execute(call("memory_stats", {}), ctx);
  assert.equal(down.isError, true);
  assert.match(String(down.output), /记忆服务不可达/);
});

test("记忆工具：环境变量解析与工具开关", () => {
  assert.equal(memoryToolsEnabled({}), false);
  assert.equal(memoryToolsEnabled({ MATRIXCORE_MEMORY: "1" }), true);
  assert.equal(memoryToolsEnabled({ MATRIXCORE_MEMORY: "true" }), true);
  assert.equal(memoryToolsEnabled({ MATRIXCORE_MEMORY: "0" }), false);

  const fromEnv = createMatrixMemoryToolPort(
    {
      MATRIXCORE_MEMORY_BASE_URL: "http://127.0.0.1:9999/",
      MATRIXCORE_MEMORY_ACCOUNT: "someone",
      MATRIXCORE_MEMORY_SCOPE_REF: "bot-agent-id",
      MATRIXCORE_AGENT_ID: "matrixcore",
    },
    { agentId: "kernel-agent" },
  );
  assert.equal(fromEnv.baseUrl, "http://127.0.0.1:9999");
  assert.equal(fromEnv.account, "someone");
  assert.equal(fromEnv.scopeRef, "bot-agent-id");

  const fallback = createMatrixMemoryToolPort({ MATRIX_MEMORY_URL: "http://127.0.0.1:8791" }, { agentId: "matrixcore" });
  assert.equal(fallback.baseUrl, "http://127.0.0.1:8791");
  assert.equal(fallback.account, undefined);
  assert.equal(fallback.scopeRef, "matrixcore");
});

test("记忆工具：未配置账号时不传 account，由服务端默认账号决定", async () => {
  await withFakeMemory((req) => {
    if (req.url.pathname === "/v1/stats") return { json: { ok: true, total: 1 } };
    return { status: 404, json: { ok: false, error: "not found" } };
  }, async (baseUrl, calls) => {
    const port = new MatrixMemoryToolPort({ baseUrl });
    assert.equal(port.account, undefined);
    const stats = await port.execute(call("memory_stats", {}), ctx);
    assert.match(String(stats.output), /"total": 1/);
    assert.equal(calls[0].url.searchParams.get("account"), null);
  });
});

test("记忆工具：与本地工具组合后按工具名路由", async () => {
  const memory = new MatrixMemoryToolPort({ baseUrl: "http://127.0.0.1:1" });
  const combined = composeToolPorts(new LocalToolPort({ workdir: process.cwd() }), memory);
  assert.ok(combined);
  const names = (await combined!.listTools(ctx)).map((s) => s.name);
  assert.ok(names.includes("read"));
  assert.ok(names.includes("memory_context"));
  const unknown = await combined!.execute(call("nope", {}), ctx);
  assert.equal(unknown.isError, true);
});
