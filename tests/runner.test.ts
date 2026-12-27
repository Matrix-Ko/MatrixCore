import test from "node:test";
import assert from "node:assert/strict";
import { Kernel } from "../packages/kernel/src/kernel.ts";
import { Logger } from "../packages/kernel/src/lifecycle/logger.ts";
import type { ModelEvent, ModelMessage, ModelPort, ModelRequest } from "../packages/kernel/src/ports/model.ts";
import { estimateMessagesTokens } from "../packages/kernel/src/ports/model.ts";
import { fitMessagesToBudget } from "../packages/kernel/src/runtime/runner.ts";
import type { ToolPort } from "../packages/kernel/src/ports/tool.ts";
import type { PromptPort } from "../packages/kernel/src/ports/prompt.ts";
import type { ProtocolAdapter, AdapterContext } from "../packages/kernel/src/protocol/adapter.ts";
import type { EventEnvelope, OutboundDeltaPayload, OutboundMessagePayload } from "../packages/kernel/src/model/types.ts";

const silent = () => new Logger("error", () => {});
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

class CollectAdapter implements ProtocolAdapter {
  readonly name: string;
  ctx!: AdapterContext;
  events: EventEnvelope[] = [];
  constructor(name = "fake") { this.name = name; }
  start(ctx: AdapterContext) { this.ctx = ctx; ctx.subscribe((e) => { if (e.channel?.protocol === this.name) this.events.push(e); }); }
  stop() {}
  send(text: string, channelId = "c1") {
    this.ctx.emit("inbound.message", { text }, { channel: { protocol: this.name, channelId } });
  }
  messages(): string[] {
    return this.events.filter((e) => e.type === "outbound.message")
      .map((e) => (e.payload as OutboundMessagePayload).text);
  }
  deltas(): string {
    return this.events.filter((e) => e.type === "outbound.delta")
      .map((e) => (e.payload as OutboundDeltaPayload).delta).join("");
  }
}

function scriptedModel(script: ModelEvent[][]): ModelPort & { requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  return {
    requests,
    async *chat(req) {
      requests.push(structuredClone(req));
      const steps = script.shift() ?? [{ type: "text_delta", delta: "default" }, { type: "done" }];
      for (const event of steps) yield event;
    },
  };
}

test("模型模式：流式增量 + 多轮历史记忆", async () => {
  const model = scriptedModel([
    [{ type: "text_delta", delta: "你" }, { type: "text_delta", delta: "好" }, { type: "done" }],
    [{ type: "text_delta", delta: "记得" }, { type: "done" }],
  ]);
  const kernel = new Kernel({ logger: silent(), model });
  const adapter = new CollectAdapter();
  await kernel.use(adapter);
  await kernel.start();
  adapter.send("第一句");
  await tick();
  adapter.send("第二句");
  await tick();
  assert.deepEqual(adapter.messages(), ["你好", "记得"]);
  assert.equal(adapter.deltas(), "你好记得");
  // 第二轮请求里应带上第一轮用户与助手消息
  const second = model.requests[1].messages.map((m) => `${m.role}:${m.content}`);
  assert.deepEqual(second, ["user:第一句", "assistant:你好", "user:第二句"]);
  await kernel.stop();
});

test("工具调用：ToolPort 执行结果回写后继续调模型", async () => {
  const model = scriptedModel([
    [
      { type: "text_delta", delta: "我查一下" },
      { type: "tool_call", call: { id: "call_1", name: "lookup", arguments: { q: "x" } } },
      { type: "done" },
    ],
    [{ type: "text_delta", delta: "查到了" }, { type: "done" }],
  ]);
  const tool: ToolPort = {
    listTools: () => [{ name: "lookup", description: "查询", parameters: { type: "object", properties: {} } }],
    execute: (call) => ({ callId: call.id, name: call.name, output: { result: 42 } }),
  };
  const prompt: PromptPort = {
    build: () => [
      { id: "late", text: "动态段", priority: 200 },
      { id: "early", text: "静态段", priority: 10 },
    ],
  };
  const kernel = new Kernel({ logger: silent(), model, tool, prompt });
  const adapter = new CollectAdapter();
  await kernel.use(adapter);
  await kernel.start();
  adapter.send("帮我查");
  await tick();
  assert.equal(adapter.messages().at(-1), "查到了");
  assert.equal(adapter.deltas(), "我查一下查到了");
  const second = model.requests[1];
  assert.equal(second.messages[0].role, "system");
  assert.ok(second.messages[0].content.indexOf("静态段") < second.messages[0].content.indexOf("动态段"));
  assert.equal(second.tools?.[0].name, "lookup");
  const toolMsg = second.messages.find((m) => m.role === "tool")!;
  assert.equal(toolMsg.toolCallId, "call_1");
  assert.equal(toolMsg.content, '{"result":42}');
  // 会话里落了工具调用与结果消息
  const session = kernel.sessions.list()[0];
  assert.equal(session.messages.some((m) => m.role === "tool"), true);
  await kernel.stop();
});

test("工具执行异常转成错误结果，不崩回合", async () => {
  const model = scriptedModel([
    [{ type: "tool_call", call: { id: "c1", name: "bad", arguments: {} } }, { type: "done" }],
    [{ type: "text_delta", delta: "工具挂了，但回合完成" }, { type: "done" }],
  ]);
  const tool: ToolPort = {
    listTools: () => [],
    execute: () => { throw new Error("boom"); },
  };
  const kernel = new Kernel({ logger: silent(), model, tool });
  const adapter = new CollectAdapter();
  await kernel.use(adapter);
  await kernel.start();
  adapter.send("试试");
  await tick();
  assert.equal(adapter.messages().at(-1), "工具挂了，但回合完成");
  const toolMsg = model.requests[1].messages.find((m) => m.role === "tool")!;
  assert.match(toolMsg.content, /boom/);
  await kernel.stop();
});

test("达到最大迭代次数时追加无工具收尾总结，不再直接报错", async () => {
  const requests: ModelRequest[] = [];
  const model: ModelPort = {
    async *chat(req) {
      requests.push(structuredClone(req));
      if (req.tools?.length) {
        yield { type: "tool_call", call: { id: `c${requests.length}`, name: "step", arguments: { n: requests.length } } };
        yield { type: "done" };
      } else {
        yield { type: "text_delta", delta: "做到第 2 步，先给结论" };
        yield { type: "done" };
      }
    },
  };
  const tool: ToolPort = {
    listTools: () => [{ name: "step", description: "一步", parameters: { type: "object", properties: {} } }],
    execute: (c) => ({ callId: c.id, name: c.name, output: "ok" }),
  };
  const kernel = new Kernel({ logger: silent(), model, tool, maxIterations: 2 });
  const adapter = new CollectAdapter();
  await kernel.use(adapter);
  await kernel.start();
  adapter.send("多步");
  await tick(60);
  assert.equal(requests.length, 3);
  assert.equal(requests[2].tools, undefined);
  assert.equal(adapter.messages().at(-1), "做到第 2 步，先给结论");
  const session = kernel.sessions.list()[0];
  assert.equal(session.messages.filter((m) => m.role === "tool").length, 2);
  assert.equal(session.messages.at(-1)?.role, "assistant");
  await kernel.stop();
});

test("收尾总结也没正文时给出兜底说明并保留已执行步骤", async () => {
  const loop: ModelEvent[] = [
    { type: "tool_call", call: { id: "c1", name: "again", arguments: {} } },
    { type: "done" },
  ];
  const model: ModelPort = {
    async *chat() { yield* loop; },
  };
  const tool: ToolPort = { listTools: () => [], execute: (c) => ({ callId: c.id, name: c.name, output: "ok" }) };
  const kernel = new Kernel({ logger: silent(), model, tool, maxIterations: 2 });
  const adapter = new CollectAdapter();
  await kernel.use(adapter);
  await kernel.start();
  adapter.send("循环");
  await tick(60);
  assert.match(adapter.messages().at(-1)!, /最大模型调用次数/);
  assert.equal(kernel.sessions.list()[0].messages.filter((m) => m.role === "tool").length, 2);
  await kernel.stop();
});

test("回合失败时保留已经产生的助手与工具消息", async () => {
  const requests: ModelRequest[] = [];
  const model: ModelPort = {
    async *chat(req) {
      requests.push(structuredClone(req));
      if (requests.length === 1) {
        yield { type: "text_delta", delta: "我查一下" };
        yield { type: "tool_call", call: { id: "c1", name: "lookup", arguments: {} } };
        yield { type: "done" };
      } else {
        const err = Object.assign(new Error("上游失败"), { retryable: false });
        yield { type: "error", error: err };
      }
    },
  };
  const tool: ToolPort = {
    listTools: () => [{ name: "lookup", description: "查询", parameters: { type: "object", properties: {} } }],
    execute: (c) => ({ callId: c.id, name: c.name, output: "ok" }),
  };
  const kernel = new Kernel({ logger: silent(), model, tool });
  const adapter = new CollectAdapter();
  await kernel.use(adapter);
  await kernel.start();
  adapter.send("查");
  await tick(60);
  assert.match(adapter.messages().at(-1)!, /运行出错/);
  const roles = kernel.sessions.list()[0].messages.map((m) => m.role);
  assert.deepEqual(roles, ["user", "assistant", "tool"]);
  await kernel.stop();
});

test("单回合工具结果过多时按预算截断最老的输出而不是直接失败", () => {
  const messages: ModelMessage[] = [
    { role: "system", content: "系统提示".repeat(20) },
    { role: "user", content: "跑个长任务" },
  ];
  for (let i = 0; i < 30; i++) {
    messages.push({ role: "assistant", content: "", toolCalls: [{ id: `c${i}`, name: "shell", arguments: {} }] });
    messages.push({ role: "tool", content: `第${i}次输出` + "x".repeat(3000), toolCallId: `c${i}`, name: "shell" });
  }
  const maxInputTokens = 6000;
  const toolsTokens = 500;
  const fitted = fitMessagesToBudget(messages, toolsTokens, maxInputTokens);
  assert.ok(estimateMessagesTokens(fitted) + toolsTokens <= maxInputTokens);
  assert.equal(fitted.length, messages.length);
  assert.equal(fitted[2].role, "assistant");
  assert.equal(fitted[3].role, "tool");
  assert.ok(fitted[3].content.length < 4000);
  assert.match(fitted[3].content, /已按上下文预算截断/);
});

test("思考内容与结束原因：透传 reasoning 事件，最终消息带 reasoning，turn.finished 带 stopReason", async () => {
  const model = scriptedModel([
    [
      { type: "reasoning_delta", delta: "先" },
      { type: "reasoning_delta", delta: "想" },
      { type: "text_delta", delta: "答案" },
      { type: "done", stopReason: "stop" },
    ],
  ]);
  const kernel = new Kernel({ logger: silent(), model });
  const adapter = new CollectAdapter();
  await kernel.use(adapter);
  await kernel.start();
  adapter.send("问");
  await tick();
  const reasoningDeltas = adapter.events
    .filter((e) => e.type === "outbound.reasoning")
    .map((e) => (e.payload as { delta: string }).delta)
    .join("");
  assert.equal(reasoningDeltas, "先想");
  const final = adapter.events.find((e) => e.type === "outbound.message")!.payload as OutboundMessagePayload;
  assert.equal(final.text, "答案");
  assert.equal(final.reasoning, "先想");
  const finished = adapter.events.find((e) => e.type === "turn.finished")!.payload as { stopReason?: string };
  assert.equal(finished.stopReason, "stop");
  await kernel.stop();
});

test("空最终响应自动重试，不写入空助手消息", async () => {
  const model = scriptedModel([
    [{ type: "done", stopReason: "stop" }],
    [{ type: "text_delta", delta: "补上了" }, { type: "done", stopReason: "stop" }],
  ]);
  const kernel = new Kernel({ logger: silent(), model, limits: { maxModelRetries: 2, modelRetryDelayMs: 1 } });
  const adapter = new CollectAdapter();
  await kernel.use(adapter);
  await kernel.start();
  adapter.send("问");
  await tick();
  assert.equal(model.requests.length, 2);
  assert.match(model.requests[1].messages.at(-1)!.content, /上一条回复是空的/);
  assert.equal(adapter.messages().at(-1), "补上了");
  const assistant = kernel.sessions.list()[0].messages.filter((m) => m.role === "assistant");
  assert.equal(assistant.length, 1);
  assert.ok(assistant[0].content.some((p) => p.type === "text" && p.text.trim()));
  await kernel.stop();
});

test("连续空响应明确失败，不写入空助手消息", async () => {
  const model: ModelPort = {
    async *chat() {
      yield { type: "done", stopReason: "stop" };
    },
  };
  const kernel = new Kernel({ logger: silent(), model, limits: { maxModelRetries: 1, modelRetryDelayMs: 1 } });
  const adapter = new CollectAdapter();
  await kernel.use(adapter);
  await kernel.start();
  adapter.send("问");
  await tick(60);
  assert.match(adapter.messages().at(-1)!, /empty response/);
  const failedMsg = adapter.events.find((e) => e.type === "outbound.message")!.payload as OutboundMessagePayload;
  assert.equal(failedMsg.meta?.error, true);
  const finished = adapter.events.find((e) => e.type === "turn.finished")!.payload as { status?: string };
  assert.equal(finished.status, "failed");
  assert.deepEqual(kernel.sessions.list()[0].messages.map((m) => m.role), ["user"]);
  await kernel.stop();
});

test("同一内核同时挂两个适配器，消息不串线", async () => {
  const kernel = new Kernel({ logger: silent() });
  const a = new CollectAdapter("alpha");
  const b = new CollectAdapter("beta");
  await kernel.use(a);
  await kernel.use(b);
  await kernel.start();
  a.send("来自 A", "x");
  b.send("来自 B", "x");
  await tick();
  assert.deepEqual(a.messages(), ["来自 A"]);
  assert.deepEqual(b.messages(), ["来自 B"]);
  assert.equal(kernel.sessions.count(), 2);
  await kernel.stop();
});

test("输出被长度上限截断（stopReason=length）时自动续写并拼接正文", async () => {
  const model = scriptedModel([
    [{ type: "text_delta", delta: "前半段" }, { type: "done", stopReason: "length" }],
    [{ type: "text_delta", delta: "后半段" }, { type: "done", stopReason: "stop" }],
  ]);
  const kernel = new Kernel({ logger: silent(), model, limits: { maxOutputContinuations: 2 } });
  const adapter = new CollectAdapter();
  await kernel.use(adapter);
  await kernel.start();
  adapter.send("写长点");
  await tick(60);
  assert.equal(model.requests.length, 2);
  assert.match(model.requests[1].messages.at(-1)!.content, /接着写/);
  assert.equal(model.requests[1].messages.at(-2)!.role, "assistant");
  assert.equal(adapter.messages().at(-1), "前半段后半段");
  const assistant = kernel.sessions.list()[0].messages.filter((m) => m.role === "assistant");
  assert.equal(assistant.length, 1);
  await kernel.stop();
});

test("截断且正文为空时放大输出预算重试", async () => {
  const model = scriptedModel([
    [{ type: "reasoning_delta", delta: "想很久" }, { type: "done", stopReason: "length" }],
    [{ type: "text_delta", delta: "说完了" }, { type: "done", stopReason: "stop" }],
  ]);
  const kernel = new Kernel({ logger: silent(), model, limits: { maxOutputTokens: 1000, maxOutputContinuations: 2 } });
  const adapter = new CollectAdapter();
  await kernel.use(adapter);
  await kernel.start();
  adapter.send("问");
  await tick(60);
  assert.equal(model.requests.length, 2);
  assert.equal(model.requests[0].maxOutputTokens, 1000);
  assert.equal(model.requests[1].maxOutputTokens, 2000);
  assert.equal(adapter.messages().at(-1), "说完了");
  await kernel.stop();
});

test("续写次数用尽后保留已拿到的部分回复，并记录 stopReason=length", async () => {
  const model: ModelPort = {
    async *chat() {
      yield { type: "text_delta", delta: "断在" };
      yield { type: "done", stopReason: "length" };
    },
  };
  const kernel = new Kernel({ logger: silent(), model, limits: { maxOutputContinuations: 2 } });
  const adapter = new CollectAdapter();
  await kernel.use(adapter);
  await kernel.start();
  adapter.send("问");
  await tick(80);
  assert.equal(adapter.messages().at(-1), "断在断在断在");
  const finished = adapter.events.find((e) => e.type === "turn.finished")!.payload as { stopReason?: string };
  assert.equal(finished.stopReason, "length");
  await kernel.stop();
});

test("续写与空回复重试的 usage 全部累计，不只记最后一次", async () => {
  const model = scriptedModel([
    [
      { type: "text_delta", delta: "甲" },
      { type: "usage", usage: { promptTokens: 10, completionTokens: 4, totalTokens: 14 } },
      { type: "done", stopReason: "length" },
    ],
    [
      { type: "text_delta", delta: "乙" },
      { type: "usage", usage: { promptTokens: 12, completionTokens: 6, totalTokens: 18 } },
      { type: "done", stopReason: "stop" },
    ],
  ]);
  const kernel = new Kernel({ logger: silent(), model, limits: { maxOutputContinuations: 2 } });
  const adapter = new CollectAdapter();
  await kernel.use(adapter);
  await kernel.start();
  adapter.send("问");
  await tick(60);
  const finished = adapter.events.find((e) => e.type === "turn.finished")!.payload as {
    usage?: { promptTokens: number; completionTokens: number; totalTokens: number };
  };
  assert.equal(finished.usage?.totalTokens, 32);
  assert.equal(finished.usage?.promptTokens, 22);
  assert.equal(finished.usage?.completionTokens, 10);
  await kernel.stop();
});
