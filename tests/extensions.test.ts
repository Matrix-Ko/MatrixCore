import test from "node:test";
import assert from "node:assert/strict";
import { Kernel } from "../packages/kernel/src/kernel.ts";
import { Logger } from "../packages/kernel/src/lifecycle/logger.ts";
import type { ModelEvent, ModelPort, ModelRequest } from "../packages/kernel/src/ports/model.ts";
import type { ToolPort } from "../packages/kernel/src/ports/tool.ts";
import type { ContextPort } from "../packages/kernel/src/ports/context.ts";
import type { AdapterContext, ProtocolAdapter } from "../packages/kernel/src/protocol/adapter.ts";
import type { EventEnvelope, OutboundMessagePayload } from "../packages/kernel/src/model/types.ts";
import { ExtractiveContextSummarizer, LlmContextSummarizer } from "../packages/external/context/summarizer/src/summarizer.ts";
import { ReferenceCapabilityGateway, demoTools } from "../packages/external/capabilities/reference-gateway/src/server.ts";
import { HttpCapabilityClient } from "../packages/external/capabilities/http-client/src/client.ts";

const silent = () => new Logger("error", () => {});
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

async function waitUntil(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) return;
    await tick(10);
  }
}

class CollectAdapter implements ProtocolAdapter {
  readonly name = "fake";
  ctx!: AdapterContext;
  events: EventEnvelope[] = [];
  start(ctx: AdapterContext) {
    this.ctx = ctx;
    ctx.subscribe((e) => { if (e.channel?.protocol === "fake") this.events.push(e); });
  }
  stop() {}
  send(text: string, channelId = "c1") {
    this.ctx.emit("inbound.message", { text }, { channel: { protocol: "fake", channelId } });
  }
  messages(): string[] {
    return this.events.filter((e) => e.type === "outbound.message")
      .map((e) => (e.payload as OutboundMessagePayload).text);
  }
}

function scriptedModel(script: ModelEvent[][]): ModelPort & { requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  return {
    requests,
    async *chat(req) {
      requests.push(structuredClone({ ...req, messages: req.messages }));
      const steps = script.shift() ?? [{ type: "text_delta", delta: "default" }, { type: "done" }];
      for (const event of steps) yield event;
    },
  };
}

test("工具进度事件：tool.started / tool.finished 带耗时与状态", async () => {
  const model = scriptedModel([
    [{ type: "tool_call", call: { id: "c1", name: "look", arguments: {} } }, { type: "done" }],
    [{ type: "text_delta", delta: "好了" }, { type: "done" }],
  ]);
  const tool: ToolPort = {
    listTools: () => [],
    execute: async (call) => {
      await tick(15);
      return { callId: call.id, name: call.name, output: "ok" };
    },
  };
  const kernel = new Kernel({ logger: silent(), model, tool });
  const adapter = new CollectAdapter();
  await kernel.use(adapter);
  await kernel.start();
  adapter.send("调用");
  await waitUntil(() => adapter.events.some((e) => e.type === "outbound.message"));
  const types = adapter.events.map((e) => e.type);
  const startIdx = types.indexOf("tool.started");
  const finishIdx = types.indexOf("tool.finished");
  assert.ok(startIdx >= 0 && finishIdx > startIdx);
  const started = adapter.events[startIdx].payload as any;
  assert.deepEqual({ callId: started.callId, name: started.name }, { callId: "c1", name: "look" });
  const finished = adapter.events[finishIdx].payload as any;
  assert.equal(finished.status, "ok");
  assert.equal(finished.callId, "c1");
  assert.ok(finished.durationMs >= 10);
  await kernel.stop();
});

test("工具进度事件：失败结果标记 error 并带错误摘要", async () => {
  const model = scriptedModel([
    [{ type: "tool_call", call: { id: "c1", name: "bad", arguments: {} } }, { type: "done" }],
    [{ type: "text_delta", delta: "收尾" }, { type: "done" }],
  ]);
  const tool: ToolPort = {
    listTools: () => [],
    execute: () => { throw new Error("boom"); },
  };
  const kernel = new Kernel({ logger: silent(), model, tool });
  const adapter = new CollectAdapter();
  await kernel.use(adapter);
  await kernel.start();
  adapter.send("调用");
  await waitUntil(() => adapter.events.some((e) => e.type === "outbound.message"));
  const finished = adapter.events.find((e) => e.type === "tool.finished")!.payload as any;
  assert.equal(finished.status, "error");
  assert.match(finished.error, /boom/);
  await kernel.stop();
});

test("摘要压缩中间件：extractive 保留最近回合并把更早历史压成摘要", async () => {
  const model = scriptedModel([
    [{ type: "text_delta", delta: "答1" }, { type: "done" }],
    [{ type: "text_delta", delta: "答2" }, { type: "done" }],
    [{ type: "text_delta", delta: "答3" }, { type: "done" }],
  ]);
  const kernel = new Kernel({
    logger: silent(),
    model,
    context: new ExtractiveContextSummarizer(),
    limits: { maxHistoryMessages: 2 },
  });
  const adapter = new CollectAdapter();
  await kernel.use(adapter);
  await kernel.start();
  adapter.send("第一句");
  await tick();
  adapter.send("第二句");
  await tick();
  adapter.send("第三句");
  await tick();
  assert.equal(adapter.messages().at(-1), "答3");
  const third = model.requests[2].messages;
  assert.equal(third.filter((m) => m.role === "user").map((m) => m.content).join("|"), "第三句");
  const summaryMsg = third.find((m) => m.role === "system" && m.content.includes("较早对话摘要"));
  assert.ok(summaryMsg, "应有摘要 system 消息");
  assert.match(summaryMsg!.content, /第一句|第二句/);
  assert.equal(third.some((m) => m.role === "system" && m.content.includes("历史消息已省略")), false);
  await kernel.stop();
});

test("摘要压缩中间件：LLM 摘要成功与失败回退", async () => {
  const messages = [
    { id: "m1", sessionId: "s", role: "user" as const, content: [{ type: "text" as const, text: "帮我查 A" }], createdAt: 1 },
    { id: "m2", sessionId: "s", role: "assistant" as const, content: [{ type: "text" as const, text: "A 是 1" }], createdAt: 2 },
    { id: "m3", sessionId: "s", role: "user" as const, content: [{ type: "text" as const, text: "再查 B" }], createdAt: 3 },
    { id: "m4", sessionId: "s", role: "assistant" as const, content: [{ type: "text" as const, text: "B 是 2" }], createdAt: 4 },
    { id: "m5", sessionId: "s", role: "user" as const, content: [{ type: "text" as const, text: "新问题" }], createdAt: 5 },
  ];
  let modelCalls = 0;
  const model: ModelPort = {
    async *chat() {
      modelCalls++;
      yield { type: "text_delta", delta: "摘要：用户先查了 A=1、B=2" };
      yield { type: "done" };
    },
  };
  const summarizer = new LlmContextSummarizer({ model });
  const result = await summarizer.compact({
    sessionId: "s",
    agentId: "a",
    messages,
    maxMessages: 2,
    maxTokens: 1000,
  });
  assert.equal(modelCalls, 1);
  assert.equal(result?.summary, "摘要：用户先查了 A=1、B=2");
  assert.deepEqual(result?.keepMessageIds, ["m5"]);

  const broken: ModelPort = {
    async *chat() {
      const err = new Error("down") as Error & { retryable?: boolean };
      err.retryable = false;
      yield { type: "error", error: err };
    },
  };
  const fallback = await new LlmContextSummarizer({ model: broken }).compact({
    sessionId: "s",
    agentId: "a",
    messages,
    maxMessages: 2,
    maxTokens: 1000,
  });
  assert.ok(fallback?.summary.includes("较早对话"));
  assert.match(fallback!.summary, /帮我查 A/);
});

test("摘要压缩中间件：抛错时回退内置裁剪不中断回合", async () => {
  const logs: string[] = [];
  const logger = new Logger("warn", (line) => logs.push(line));
  const model = scriptedModel([
    [{ type: "text_delta", delta: "答1" }, { type: "done" }],
    [{ type: "text_delta", delta: "答2" }, { type: "done" }],
  ]);
  const broken: ContextPort = {
    compact: () => { throw new Error("compactor down"); },
  };
  const kernel = new Kernel({
    logger,
    model,
    context: broken,
    limits: { maxHistoryMessages: 2 },
  });
  const adapter = new CollectAdapter();
  await kernel.use(adapter);
  await kernel.start();
  adapter.send("第一句");
  await tick();
  adapter.send("第二句");
  await tick();
  assert.equal(adapter.messages().at(-1), "答2");
  assert.equal(logs.some((l) => l.includes("context compaction failed")), true);
  const second = model.requests[1].messages;
  assert.equal(second.some((m) => m.role === "system" && m.content.includes("历史消息已省略")), true);
  await kernel.stop();
});

test("参考能力网关：与 HTTP 能力客户端契约互通", async () => {
  const gateway = new ReferenceCapabilityGateway({
    port: 0,
    token: "gw-token",
    tools: demoTools(),
  });
  const port = await gateway.start();
  try {
    const health = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(health.status, 200);
    const healthBody = await health.json() as any;
    assert.equal(healthBody.status, "ok");
    assert.ok(healthBody.tools.includes("add"));

    const client = new HttpCapabilityClient({
      baseUrl: `http://127.0.0.1:${port}`,
      token: "gw-token",
      timeoutMs: 2000,
    });
    const segments = await client.build({ sessionId: "s1", agentId: "a1", channel: { protocol: "cli", channelId: "stdin" } });
    assert.equal(segments.length, 1);
    assert.match(segments[0].text, /参考能力网关/);

    const tools = await client.listTools({ sessionId: "s1", agentId: "a1" });
    assert.deepEqual(tools.map((t) => t.name).sort(), ["add", "echo", "time"]);

    const sum = await client.execute({ id: "c1", name: "add", arguments: { a: 2, b: 3 } }, { sessionId: "s1", agentId: "a1" });
    assert.equal(sum.isError, false);
    assert.deepEqual(sum.output, { sum: 5 });

    const echo = await client.execute({ id: "c2", name: "echo", arguments: { text: "你好" } }, { sessionId: "s1", agentId: "a1" });
    assert.deepEqual(echo.output, { text: "你好" });

    const unknown = await client.execute({ id: "c3", name: "nope", arguments: {} }, { sessionId: "s1", agentId: "a1" });
    assert.equal(unknown.isError, true);
    assert.match(String(unknown.output), /unknown tool/);

    const unauthorized = fetch(`http://127.0.0.1:${port}/tools`);
    const res = await unauthorized;
    assert.equal(res.status, 401);
  } finally {
    await gateway.stop();
  }
});
