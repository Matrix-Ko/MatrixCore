import test from "node:test";
import assert from "node:assert/strict";
import { HttpAdapter } from "../packages/protocol-adapters/http/src/adapter.ts";
import { MatrixBotAdapter } from "../packages/protocol-adapters/matrixbot/src/adapter.ts";
import { Kernel } from "../packages/kernel/src/kernel.ts";
import { Logger } from "../packages/kernel/src/lifecycle/logger.ts";
import type { ModelPort } from "../packages/kernel/src/ports/model.ts";

const silent = () => new Logger("error", () => {});

function charModel(): ModelPort {
  return {
    async *chat(req) {
      const last = [...req.messages].reverse().find((m) => m.role === "user")!;
      for (const ch of `答：${last.content}`) yield { type: "text_delta", delta: ch };
      yield { type: "done" };
    },
  };
}

async function openSse(url: string, headers: Record<string, string> = {}) {
  const controller = new AbortController();
  const res = await fetch(url, { signal: controller.signal, headers });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const events: any[] = [];
  let buffer = "";
  let resolveReady!: () => void;
  const ready = new Promise<void>((r) => { resolveReady = r; });
  const pump = (async () => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const lines = block.split("\n");
          const eventName = lines.find((l) => l.startsWith("event: "))?.slice(7);
          const dataLine = lines.find((l) => l.startsWith("data: "));
          if (eventName === "ready") resolveReady();
          if (dataLine) {
            const parsed = JSON.parse(dataLine.slice(6));
            if (parsed.type) events.push(parsed);
          }
        }
      }
    } catch (err) {
      if (!controller.signal.aborted) throw err;
    }
  })();
  return {
    events,
    ready,
    async waitFor(predicate: (events: any[]) => boolean, timeoutMs = 5000): Promise<any[]> {
      const deadline = Date.now() + timeoutMs;
      while (!predicate(events)) {
        if (Date.now() > deadline) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      return events;
    },
    async close() {
      controller.abort();
      await pump.catch(() => {});
    },
  };
}

test("HTTP 适配器：POST 入站、SSE 收增量与最终消息、健康检查", async () => {
  const kernel = new Kernel({ logger: silent(), model: charModel() });
  const adapter = new HttpAdapter({ port: 0, protocolName: "http" });
  await kernel.use(adapter);
  await kernel.start();
  const base = `http://127.0.0.1:${adapter.port}`;
  try {
    const health = await (await fetch(`${base}/health`)).json();
    assert.equal(health.status, "ok");
    assert.deepEqual(health.adapters, ["http"]);

    const sse = await openSse(`${base}/v1/events?channelId=room-1`);
    try {
      await sse.ready;
      const post = await fetch(`${base}/v1/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ channelId: "room-1", text: "你好", messageId: "m1" }),
      });
      assert.equal(post.status, 202);
      const events = await sse.waitFor((list) => list.some((e) => e.type === "outbound.message"));
      const deltas = events.filter((e) => e.type === "outbound.delta").map((e) => e.payload.delta).join("");
      assert.equal(deltas, "答：你好");
      const final = events.find((e) => e.type === "outbound.message");
      assert.equal(final.payload.text, "答：你好");
      assert.equal(final.channel.protocol, "http");
    } finally {
      await sse.close();
    }
  } finally {
    await kernel.stop();
  }
});

test("HTTP 适配器：参数校验、限流、鉴权", async () => {
  const kernel = new Kernel({ logger: silent() });
  const adapter = new HttpAdapter({ port: 0, protocolName: "http", token: "secret", rateLimitPerMinute: 2 });
  await kernel.use(adapter);
  await kernel.start();
  const base = `http://127.0.0.1:${adapter.port}`;
  try {
    const noAuth = await fetch(`${base}/v1/messages`, { method: "POST", body: "{}" });
    assert.equal(noAuth.status, 401);
    const authHeaders = { "Content-Type": "application/json", Authorization: "Bearer secret" };
    const bad = await fetch(`${base}/v1/messages`, { method: "POST", headers: authHeaders, body: JSON.stringify({ channelId: "c" }) });
    assert.equal(bad.status, 400);
    for (let i = 0; i < 2; i++) {
      const ok = await fetch(`${base}/v1/messages`, { method: "POST", headers: authHeaders, body: JSON.stringify({ channelId: "c", text: `m${i}` }) });
      assert.equal(ok.status, 202);
    }
    const limited = await fetch(`${base}/v1/messages`, { method: "POST", headers: authHeaders, body: JSON.stringify({ channelId: "c", text: "m3" }) });
    assert.equal(limited.status, 429);
  } finally {
    await kernel.stop();
  }
});

test("MatrixBot 适配器：systemPrompt 只进本轮上下文，capabilities 需鉴权，turn.finished 透传", async () => {
  const systemSnapshots: string[] = [];
  const model: ModelPort = {
    async *chat(req) {
      const system = req.messages.filter((m) => m.role === "system").map((m) => m.content).join("\n");
      systemSnapshots.push(system);
      const last = [...req.messages].reverse().find((m) => m.role === "user")!;
      yield { type: "text_delta", delta: `回复：${last.content}` };
      yield { type: "done" };
    },
  };
  const kernel = new Kernel({ logger: silent(), model });
  const mb = new MatrixBotAdapter({ port: 0, token: "tk" });
  await kernel.use(mb);
  await kernel.start();
  const base = `http://127.0.0.1:${mb.port}`;
  const auth = { "Content-Type": "application/json", Authorization: "Bearer tk" };
  try {
    const noAuthCaps = await fetch(`${base}/matrixbot/v1/capabilities`);
    assert.equal(noAuthCaps.status, 401);
    const capsRes = await fetch(`${base}/matrixbot/v1/capabilities`, { headers: { Authorization: "Bearer tk" } });
    assert.equal(capsRes.status, 200);
    const caps = await capsRes.json();
    assert.equal(caps.protocol, "matrixbot");
    assert.equal(caps.features.systemPrompt, true);

    const sse = await openSse(`${base}/matrixbot/v1/events?channelId=room-sys`, { Authorization: "Bearer tk" });
    try {
      await sse.ready;
      const post1 = await fetch(`${base}/matrixbot/v1/messages`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ channelId: "room-sys", text: "第一轮", systemPrompt: "人设A：只用暗号回答" }),
      });
      assert.equal(post1.status, 202);
      let events = await sse.waitFor((list) => list.filter((e) => e.type === "turn.finished").length >= 1);
      const firstTurn = events.find((e) => e.type === "turn.finished");
      assert.equal(firstTurn.payload.status, "done");
      assert.equal(firstTurn.payload.usage.totalTokens, 0);

      const post2 = await fetch(`${base}/matrixbot/v1/messages`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ channelId: "room-sys", text: "第二轮" }),
      });
      assert.equal(post2.status, 202);
      events = await sse.waitFor((list) => list.filter((e) => e.type === "turn.finished").length >= 2);
      assert.match(systemSnapshots[0]!, /人设A：只用暗号回答/);
      assert.doesNotMatch(systemSnapshots[1]!, /人设A：只用暗号回答/);
    } finally {
      await sse.close();
    }
  } finally {
    await kernel.stop();
  }
});

test("MatrixBot 适配器走 /matrixbot 路径前缀，可与 http 同时挂载", async () => {
  const kernel = new Kernel({ logger: silent(), model: charModel() });
  const http = new HttpAdapter({ port: 0 });
  const mb = new MatrixBotAdapter({ port: 0 });
  await kernel.use(http);
  await kernel.use(mb);
  await kernel.start();
  try {
    const sse = await openSse(`http://127.0.0.1:${mb.port}/matrixbot/v1/events?channelId=u1`);
    try {
      await sse.ready;
      const res = await fetch(`http://127.0.0.1:${mb.port}/matrixbot/v1/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ channelId: "u1", text: "在吗" }),
      });
      assert.equal(res.status, 202);
      const events = await sse.waitFor((list) => list.some((e) => e.type === "outbound.message"));
      const final = events.find((e) => e.type === "outbound.message");
      assert.equal(final.channel.protocol, "matrixbot");
      assert.equal(final.payload.text, "答：在吗");
    } finally {
      await sse.close();
    }

    const httpRes = await fetch(`http://127.0.0.1:${http.port}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ channelId: "u1", text: "在吗" }),
    });
    assert.equal(httpRes.status, 202);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(kernel.sessions.count(), 2);
    assert.deepEqual(kernel.sessions.list().map((s) => s.channel?.protocol).sort(), ["http", "matrixbot"]);
  } finally {
    await kernel.stop();
  }
});

test("HTTP 适配器：超大请求体返回 413 而不是断开连接", async () => {
  const kernel = new Kernel({ logger: silent() });
  const adapter = new HttpAdapter({ port: 0, protocolName: "http" });
  await kernel.use(adapter);
  await kernel.start();
  const base = `http://127.0.0.1:${adapter.port}`;
  try {
    const big = JSON.stringify({ channelId: "c-big", text: "a".repeat(1_100_000) });
    const res = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: big,
    });
    assert.equal(res.status, 413);
    assert.deepEqual(await res.json(), { error: "body_too_large" });

    const cancel = await fetch(`${base}/v1/cancel`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: big,
    });
    assert.equal(cancel.status, 413);
  } finally {
    await kernel.stop();
  }
});
