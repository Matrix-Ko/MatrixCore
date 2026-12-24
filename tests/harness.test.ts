import test from "node:test";
import assert from "node:assert/strict";
import { Kernel } from "../packages/kernel/src/kernel.ts";
import { Logger } from "../packages/kernel/src/lifecycle/logger.ts";
import { ToolNamePolicy } from "../packages/kernel/src/ports/policy.ts";
import type { ModelEvent, ModelPort, ModelRequest } from "../packages/kernel/src/ports/model.ts";
import type { ToolPort } from "../packages/kernel/src/ports/tool.ts";
import type { PromptPort } from "../packages/kernel/src/ports/prompt.ts";
import type { AdapterContext, ProtocolAdapter } from "../packages/kernel/src/protocol/adapter.ts";
import type { EventEnvelope, OutboundMessagePayload } from "../packages/kernel/src/model/types.ts";
import { OpenAICompatibleModelPort } from "../packages/external/providers/openai-compatible/src/provider.ts";
import { HttpAdapter } from "../packages/protocol-adapters/http/src/adapter.ts";

const silent = () => new Logger("error", () => {});
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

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

test("token 计量：turn.finished 携带 usage，会话 meta 累计", async () => {
  const model = scriptedModel([
    [
      { type: "text_delta", delta: "hi" },
      { type: "usage", usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15, cachedTokens: 2, reasoningTokens: 1 } },
      { type: "done" },
    ],
    [
      { type: "text_delta", delta: "again" },
      { type: "usage", usage: { promptTokens: 12, completionTokens: 8, totalTokens: 20, cachedTokens: 3 } },
      { type: "done" },
    ],
  ]);
  const kernel = new Kernel({ logger: silent(), model });
  const adapter = new CollectAdapter();
  await kernel.use(adapter);
  await kernel.start();
  adapter.send("一");
  await tick();
  adapter.send("二");
  await tick();
  const finished = adapter.events.filter((e) => e.type === "turn.finished")
    .map((e) => e.payload as any);
  assert.equal(finished[0].usage.totalTokens, 15);
  assert.equal(finished[0].usage.cachedTokens, 2);
  assert.equal(finished[1].iterations, 1);
  const session = kernel.sessions.list()[0];
  assert.equal((session.meta?.usage as any).totalTokens, 35);
  assert.equal((session.meta?.usage as any).cachedTokens, 5);
  assert.equal(session.meta?.turns, 2);
  await kernel.stop();
});

test("工具并行执行：并发受限且结果顺序不变", async () => {
  const model = scriptedModel([
    [
      { type: "tool_call", call: { id: "c1", name: "slow", arguments: { n: 1 } } },
      { type: "tool_call", call: { id: "c2", name: "slow", arguments: { n: 2 } } },
      { type: "tool_call", call: { id: "c3", name: "slow", arguments: { n: 3 } } },
      { type: "done" },
    ],
    [{ type: "text_delta", delta: "完成" }, { type: "done" }],
  ]);
  let active = 0;
  let peak = 0;
  const tool: ToolPort = {
    listTools: () => [],
    execute: async (call) => {
      active++;
      peak = Math.max(peak, active);
      await tick(30);
      active--;
      return { callId: call.id, name: call.name, output: { n: (call.arguments as any).n } };
    },
  };
  const kernel = new Kernel({ logger: silent(), model, tool, limits: { maxToolParallel: 2 } });
  const adapter = new CollectAdapter();
  await kernel.use(adapter);
  await kernel.start();
  const started = Date.now();
  adapter.send("并行");
  await tick(150);
  assert.equal(adapter.messages().at(-1), "完成");
  assert.equal(peak, 2);
  assert.ok(Date.now() - started < 250);
  const toolMsgs = model.requests[1].messages.filter((m) => m.role === "tool");
  assert.deepEqual(toolMsgs.map((m) => m.content), ['{"n":1}', '{"n":2}', '{"n":3}']);
  await kernel.stop();
});

test("策略端口：禁止名单拦截，策略异常 fail-closed", async () => {
  const model = scriptedModel([
    [{ type: "tool_call", call: { id: "c1", name: "danger", arguments: {} } }, { type: "done" }],
    [{ type: "text_delta", delta: "被拦了" }, { type: "done" }],
    [{ type: "tool_call", call: { id: "c2", name: "ok", arguments: {} } }, { type: "done" }],
    [{ type: "text_delta", delta: "策略坏了" }, { type: "done" }],
  ]);
  let executed = 0;
  const tool: ToolPort = {
    listTools: () => [],
    execute: (call) => {
      executed++;
      return { callId: call.id, name: call.name, output: "ok" };
    },
  };
  const kernel = new Kernel({
    logger: silent(),
    model,
    tool,
    policy: new ToolNamePolicy({ deny: ["danger"] }),
  });
  const adapter = new CollectAdapter();
  await kernel.use(adapter);
  await kernel.start();
  adapter.send("一");
  await tick();
  assert.equal(executed, 0);
  assert.match(model.requests[1].messages.find((m) => m.role === "tool")!.content, /策略拒绝/);

  const failing = new Kernel({
    logger: silent(),
    model,
    tool,
    policy: { authorizeTool: () => { throw new Error("policy down"); } },
  });
  const adapter2 = new CollectAdapter();
  await failing.use(adapter2);
  await failing.start();
  adapter2.send("二");
  await tick();
  assert.equal(executed, 0);
  const lastTool = model.requests[3].messages.find((m) => m.role === "tool")!;
  assert.match(lastTool.content, /策略检查失败/);
  await kernel.stop();
  await failing.stop();
});

test("工具超时：超时转成错误结果，回合继续", async () => {
  const model = scriptedModel([
    [{ type: "tool_call", call: { id: "c1", name: "hang", arguments: {} } }, { type: "done" }],
    [{ type: "text_delta", delta: "超时后继续" }, { type: "done" }],
  ]);
  const tool: ToolPort = {
    listTools: () => [],
    execute: () => new Promise(() => {}),
  };
  const kernel = new Kernel({ logger: silent(), model, tool, limits: { toolTimeoutMs: 30 } });
  const adapter = new CollectAdapter();
  await kernel.use(adapter);
  await kernel.start();
  adapter.send("调用");
  await tick(80);
  assert.equal(adapter.messages().at(-1), "超时后继续");
  assert.match(model.requests[1].messages.find((m) => m.role === "tool")!.content, /工具执行超时/);
  await kernel.stop();
});

test("模型重试：可重试错误在无输出时重试，不可重试错误直接失败", async () => {
  let calls = 0;
  const retrying: ModelPort = {
    async *chat() {
      calls++;
      if (calls === 1) {
        const err = new Error("temporary") as Error & { retryable?: boolean };
        err.retryable = true;
        yield { type: "error", error: err };
        return;
      }
      yield { type: "text_delta", delta: "重试成功" };
      yield { type: "done" };
    },
  };
  const kernel = new Kernel({ logger: silent(), model: retrying, limits: { modelRetryDelayMs: 1 } });
  const adapter = new CollectAdapter();
  await kernel.use(adapter);
  await kernel.start();
  adapter.send("试");
  await tick(40);
  assert.equal(calls, 2);
  assert.equal(adapter.messages().at(-1), "重试成功");
  await kernel.stop();

  let fatalCalls = 0;
  const fatal: ModelPort = {
    async *chat() {
      fatalCalls++;
      const err = new Error("bad request") as Error & { retryable?: boolean };
      err.retryable = false;
      yield { type: "error", error: err };
    },
  };
  const kernel2 = new Kernel({ logger: silent(), model: fatal, limits: { modelRetryDelayMs: 1 } });
  const adapter2 = new CollectAdapter();
  await kernel2.use(adapter2);
  await kernel2.start();
  adapter2.send("试");
  await tick(30);
  assert.equal(fatalCalls, 1);
  assert.match(adapter2.messages().at(-1)!, /运行出错：bad request/);
  await kernel2.stop();
});

test("上下文裁剪：超过历史条数上限时丢弃最早回合并加省略说明", async () => {
  const model = scriptedModel([
    [{ type: "text_delta", delta: "答1" }, { type: "done" }],
    [{ type: "text_delta", delta: "答2" }, { type: "done" }],
    [{ type: "text_delta", delta: "答3" }, { type: "done" }],
  ]);
  const kernel = new Kernel({ logger: silent(), model, limits: { maxHistoryMessages: 2 } });
  const adapter = new CollectAdapter();
  await kernel.use(adapter);
  await kernel.start();
  adapter.send("第一句");
  await tick();
  adapter.send("第二句");
  await tick();
  adapter.send("第三句");
  await tick();
  const third = model.requests[2].messages;
  assert.equal(third.some((m) => m.content.includes("第一句")), false);
  assert.equal(third.some((m) => m.content.includes("第二句")), false);
  assert.equal(third.some((m) => m.role === "user" && m.content === "第三句"), true);
  assert.equal(third.some((m) => m.role === "system" && m.content.includes("省略")), true);
  await kernel.stop();
});

test("harness 边界：输出上限、输入上限、输入 token 预算", async () => {
  const longModel = scriptedModel([[{ type: "text_delta", delta: "x".repeat(50) }, { type: "done" }]]);
  const kernel = new Kernel({ logger: silent(), model: longModel, limits: { maxOutputChars: 10 } });
  const adapter = new CollectAdapter();
  await kernel.use(adapter);
  await kernel.start();
  adapter.send("短");
  await tick();
  assert.match(adapter.messages().at(-1)!, /output exceeded/);
  await kernel.stop();

  const untouched = scriptedModel([]);
  const kernel2 = new Kernel({ logger: silent(), model: untouched, limits: { maxInputChars: 5 } });
  const adapter2 = new CollectAdapter();
  await kernel2.use(adapter2);
  await kernel2.start();
  adapter2.send("123456");
  await tick();
  assert.match(adapter2.messages().at(-1)!, /输入过长/);
  assert.equal(untouched.requests.length, 0);
  await kernel2.stop();

  const prompt: PromptPort = { build: () => [{ id: "p", text: "很长的系统提示".repeat(20) }] };
  const budgetModel = scriptedModel([]);
  const kernel3 = new Kernel({ logger: silent(), model: budgetModel, prompt, limits: { maxInputTokens: 10 } });
  const adapter3 = new CollectAdapter();
  await kernel3.use(adapter3);
  await kernel3.start();
  adapter3.send("hi");
  await tick();
  assert.match(adapter3.messages().at(-1)!, /input token budget exceeded/);
  assert.equal(budgetModel.requests.length, 0);
  await kernel3.stop();
});

test("队列边界与重复工具调用拦截", async () => {
  let release!: (value: string) => void;
  let entered!: () => void;
  const enteredPromise = new Promise<void>((r) => { entered = r; });
  const kernel = new Kernel({
    logger: silent(),
    limits: { maxQueueDepth: 1 },
    responder: () => {
      entered();
      return new Promise<string>((resolve) => { release = resolve; });
    },
  });
  const adapter = new CollectAdapter();
  await kernel.use(adapter);
  await kernel.start();
  adapter.send("一");
  await enteredPromise;
  adapter.send("二");
  await tick(20);
  assert.match(adapter.messages().at(-1)!, /消息排队过多/);
  release("完成");
  await tick(20);
  assert.equal(adapter.messages().at(-1), "完成");
  await kernel.stop();

  const loop: ModelEvent[] = [{ type: "tool_call", call: { id: "c1", name: "same", arguments: { a: 1 } } }, { type: "done" }];
  const model: ModelPort & { requests: ModelRequest[] } = {
    requests: [],
    async *chat(req) {
      this.requests.push(structuredClone({ ...req, messages: req.messages }));
      yield* loop;
    },
  };
  let executed = 0;
  const tool: ToolPort = {
    listTools: () => [],
    execute: (c) => {
      executed++;
      return { callId: c.id, name: c.name, output: "ok" };
    },
  };
  const kernel2 = new Kernel({ logger: silent(), model, tool, limits: { maxIterations: 4, maxRepeatedToolCalls: 2 } });
  const adapter2 = new CollectAdapter();
  await kernel2.use(adapter2);
  await kernel2.start();
  adapter2.send("循环");
  await tick(60);
  assert.equal(executed, 2);
  const lastTool = model.requests.at(-1)!.messages.filter((m) => m.role === "tool").at(-1)!;
  assert.match(lastTool.content, /重复工具调用已拦截/);
  assert.match(adapter2.messages().at(-1)!, /max iterations/);
  await kernel2.stop();
});

test("优雅退出超时：强制取消卡住的回合并继续停止适配器", async () => {
  const kernel = new Kernel({
    logger: silent(),
    limits: { shutdownTimeoutMs: 50 },
    responder: () => new Promise(() => {}),
  });
  const adapter = new CollectAdapter();
  await kernel.use(adapter);
  await kernel.start();
  adapter.send("卡住");
  await tick(20);
  const started = Date.now();
  await kernel.stop();
  assert.ok(Date.now() - started < 1000);
  assert.equal(kernel.health().status, "degraded");
});

test("OpenAI 兼容 Provider：请求 usage，解析 usage 事件", async () => {
  let body: any;
  const encoder = new TextEncoder();
  const fetchImpl: typeof fetch = async (_url, init) => {
    body = JSON.parse(String(init?.body));
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(
          'data: {"choices":[{"delta":{"content":"x"},"finish_reason":"stop"}]}\n\n' +
          'data: {"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":3,"total_tokens":10,"prompt_tokens_details":{"cached_tokens":4},"completion_tokens_details":{"reasoning_tokens":2},"cost":0.001}}\n\n' +
          'data: [DONE]\n\n',
        ));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
  };
  const port = new OpenAICompatibleModelPort({ baseUrl: "http://gw.local/v1", model: "m", fetchImpl });
  const events: any[] = [];
  for await (const event of port.chat({ messages: [{ role: "user", content: "hi" }], maxOutputTokens: 123 })) {
    events.push(event);
  }
  assert.deepEqual(body.stream_options, { include_usage: true });
  assert.equal(body.max_tokens, 123);
  const usage = events.find((e) => e.type === "usage")?.usage;
  assert.equal(usage.promptTokens, 7);
  assert.equal(usage.completionTokens, 3);
  assert.equal(usage.totalTokens, 10);
  assert.equal(usage.cachedTokens, 4);
  assert.equal(usage.reasoningTokens, 2);
  assert.equal(usage.costUsd, 0.001);
});

test("HTTP 适配器取消接口：取消在途回合", async () => {
  let release!: (value: string) => void;
  let entered!: () => void;
  const enteredPromise = new Promise<void>((r) => { entered = r; });
  const kernel = new Kernel({
    logger: silent(),
    responder: () => {
      entered();
      return new Promise<string>((resolve) => { release = resolve; });
    },
  });
  const adapter = new HttpAdapter({ port: 0 });
  await kernel.use(adapter);
  await kernel.start();
  const base = `http://127.0.0.1:${adapter.port}/v1`;
  const send = await fetch(`${base}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ channelId: "c1", text: "hi" }),
  });
  assert.equal(send.status, 202);
  await enteredPromise;
  const cancelled = await fetch(`${base}/cancel`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ channelId: "c1" }),
  });
  assert.equal(cancelled.status, 200);
  assert.deepEqual(await cancelled.json(), { cancelled: true });
  release("late");
  await tick(20);
  await kernel.stop();
});
