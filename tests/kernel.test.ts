import test from "node:test";
import assert from "node:assert/strict";
import { Kernel } from "../packages/kernel/src/kernel.ts";
import { Logger } from "../packages/kernel/src/lifecycle/logger.ts";
import { EventBus } from "../packages/kernel/src/bus/bus.ts";
import type { ProtocolAdapter, AdapterContext } from "../packages/kernel/src/protocol/adapter.ts";
import type { EventEnvelope, OutboundMessagePayload } from "../packages/kernel/src/model/types.ts";

const silent = () => new Logger("error", () => {});

class FakeAdapter implements ProtocolAdapter {
  readonly name = "fake";
  ctx!: AdapterContext;
  events: EventEnvelope[] = [];
  started = false;
  stopped = false;
  start(ctx: AdapterContext) {
    this.started = true;
    this.ctx = ctx;
    ctx.subscribe((e) => this.events.push(e));
  }
  stop() { this.stopped = true; }
  send(text: string, channelId = "c1") {
    this.ctx.emit("inbound.message", { text }, { channel: { protocol: "fake", channelId } });
  }
  outbound(): string[] {
    return this.events
      .filter((e) => e.type === "outbound.message")
      .map((e) => (e.payload as OutboundMessagePayload).text);
  }
}

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

test("回显处理器按消息顺序回复", async () => {
  const kernel = new Kernel({
    logger: silent(),
    responder: async ({ text }) => {
      await tick(text === "first" ? 30 : 1);
      return `re:${text}`;
    },
  });
  const adapter = new FakeAdapter();
  await kernel.use(adapter);
  await kernel.start();
  adapter.send("first");
  adapter.send("second");
  await tick(80);
  assert.deepEqual(adapter.outbound(), ["re:first", "re:second"]);
  await kernel.stop();
  assert.equal(adapter.stopped, true);
});

test("不同通道各自独立会话，同通道复用会话", async () => {
  const kernel = new Kernel({ logger: silent() });
  const adapter = new FakeAdapter();
  await kernel.use(adapter);
  await kernel.start();
  adapter.send("a", "c1");
  adapter.send("b", "c2");
  adapter.send("c", "c1");
  await tick(30);
  assert.equal(kernel.sessions.count(), 2);
  const outbound = adapter.events.filter((e) => e.type === "outbound.message");
  const sessionOf = (text: string) =>
    outbound.find((e) => (e.payload as OutboundMessagePayload).text === text)?.sessionId;
  assert.equal(sessionOf("a"), sessionOf("c"));
  assert.notEqual(sessionOf("a"), sessionOf("b"));
  assert.equal(kernel.health().status, "ok");
  await kernel.stop();
});

test("回合失败不会卡死后续消息", async () => {
  let calls = 0;
  const kernel = new Kernel({
    logger: silent(),
    responder: ({ text }) => {
      calls++;
      if (text === "boom") throw new Error("bad turn");
      return text;
    },
  });
  const adapter = new FakeAdapter();
  await kernel.use(adapter);
  await kernel.start();
  adapter.send("boom");
  adapter.send("ok");
  await tick(30);
  assert.deepEqual(adapter.outbound(), ["运行出错：bad turn", "ok"]);
  assert.equal(calls, 2);
  const finished = adapter.events.filter((e) => e.type === "turn.finished")
    .map((e) => (e.payload as { status: string }).status);
  assert.deepEqual(finished, ["failed", "done"]);
  await kernel.stop();
});

test("回合结束后 pendingTurns 归零（成功与失败路径）", async () => {
  const kernel = new Kernel({
    logger: silent(),
    responder: async ({ text }) => {
      await tick(20);
      if (text === "boom") throw new Error("bad turn");
      return text;
    },
  });
  const adapter = new FakeAdapter();
  await kernel.use(adapter);
  await kernel.start();
  adapter.send("one");
  assert.equal(kernel.health().pendingTurns, 1);
  await tick(80);
  assert.equal(kernel.health().pendingTurns, 0);
  adapter.send("boom");
  await tick(80);
  assert.equal(kernel.health().pendingTurns, 0);
  await kernel.stop();
});

test("事件总线单个订阅者出错不影响其他订阅者", async () => {
  const errors: unknown[] = [];
  const bus = new EventBus((err) => errors.push(err));
  const seen: string[] = [];
  bus.on("outbound.message", () => { throw new Error("boom"); });
  bus.on("outbound.message", (e) => { seen.push(e.id); });
  await bus.emit({ id: "e1", type: "outbound.message", ts: 1, payload: {} });
  assert.deepEqual(seen, ["e1"]);
  assert.equal(errors.length, 1);
});
