import test from "node:test";
import assert from "node:assert/strict";
import { OpenAICompatibleModelPort } from "../packages/external/providers/openai-compatible/src/provider.ts";
import type { ModelEvent } from "../packages/kernel/src/ports/model.ts";

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

test("OpenAI 兼容 Provider 解析跨块 SSE 文本与工具调用", async () => {
  let capturedUrl = "";
  let capturedBody: any;
  const fetchImpl: typeof fetch = async (url, init) => {
    capturedUrl = String(url);
    capturedBody = JSON.parse(String(init?.body));
    return sseResponse([
      'data: {"choices":[{"delta":{"content":"你"}}]}\n\ndata: {"choices":[{"delta":{"content":"好"}}]}\n\ndata: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_9","function":{"name":"look","arguments":"{\\"a\\":"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"1}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n',
    ]);
  };
  const port = new OpenAICompatibleModelPort({
    baseUrl: "http://gateway.local/v1/",
    apiKey: "k-test",
    model: "test-model",
    fetchImpl,
  });
  const events: ModelEvent[] = [];
  for await (const event of port.chat({
    messages: [
      { role: "system", content: "sys" },
      { role: "user", content: "hi" },
      { role: "assistant", content: "", toolCalls: [{ id: "call_1", name: "f", arguments: { x: 1 } }] },
      { role: "tool", content: "result", toolCallId: "call_1", name: "f" },
    ],
    tools: [{ name: "look", description: "d", parameters: { type: "object", properties: {} } }],
  })) {
    events.push(event);
  }
  assert.equal(capturedUrl, "http://gateway.local/v1/chat/completions");
  assert.equal(capturedBody.model, "test-model");
  assert.equal(capturedBody.stream, true);
  assert.equal(capturedBody.tools[0].function.name, "look");
  assert.equal(capturedBody.messages[2].tool_calls[0].function.name, "f");
  assert.equal(capturedBody.messages[3].tool_call_id, "call_1");

  const texts = events.filter((e) => e.type === "text_delta").map((e: any) => e.delta).join("");
  assert.equal(texts, "你好");
  const call = events.find((e) => e.type === "tool_call") as any;
  assert.equal(call.call.id, "call_9");
  assert.equal(call.call.name, "look");
  assert.deepEqual(call.call.arguments, { a: 1 });
  assert.equal((events.at(-1) as any).stopReason, "tool_calls");
});

test("OpenAI 兼容 Provider 透传 reasoning 字段（流式与非流式）", async () => {
  const streamPort = new OpenAICompatibleModelPort({
    baseUrl: "http://gateway.local/v1",
    model: "m",
    fetchImpl: async () =>
      sseResponse([
        'data: {"choices":[{"delta":{"reasoning_content":"先"}}]}\n\n',
        'data: {"choices":[{"delta":{"reasoning":"想"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"答"},"finish_reason":"stop"}]}\n\n',
        "data: [DONE]\n\n",
      ]),
  });
  const streamEvents: ModelEvent[] = [];
  for await (const e of streamPort.chat({ messages: [{ role: "user", content: "hi" }] })) streamEvents.push(e);
  assert.equal(streamEvents.filter((e) => e.type === "reasoning_delta").map((e: any) => e.delta).join(""), "先想");
  assert.equal(streamEvents.filter((e) => e.type === "text_delta").map((e: any) => e.delta).join(""), "答");
  assert.equal((streamEvents.at(-1) as any).stopReason, "stop");

  const fullPort = new OpenAICompatibleModelPort({
    baseUrl: "http://gateway.local/v1",
    model: "m",
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: "完整答复", reasoning_content: "完整思考" }, finish_reason: "stop" }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
  });
  const fullEvents: ModelEvent[] = [];
  for await (const e of fullPort.chat({ messages: [{ role: "user", content: "hi" }] })) fullEvents.push(e);
  assert.equal(fullEvents.filter((e) => e.type === "reasoning_delta").map((e: any) => e.delta).join(""), "完整思考");
  assert.equal(fullEvents.filter((e) => e.type === "text_delta").map((e: any) => e.delta).join(""), "完整答复");
  assert.equal((fullEvents.at(-1) as any).stopReason, "stop");
});

test("OpenAI 兼容 Provider 把 HTTP 错误转成 error 事件", async () => {
  const port = new OpenAICompatibleModelPort({
    baseUrl: "http://gateway.local/v1",
    model: "m",
    fetchImpl: async () => new Response("bad key", { status: 401 }),
  });
  const events: ModelEvent[] = [];
  for await (const e of port.chat({ messages: [{ role: "user", content: "hi" }] })) events.push(e);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "error");
  assert.match((events[0] as any).error.message, /401/);
});

test("OpenAI 兼容 Provider 在 fetch 失败时保留底层原因", async () => {
  const cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:8788"), { code: "ECONNREFUSED" });
  const fetchErr = new TypeError("fetch failed");
  (fetchErr as any).cause = cause;
  const port = new OpenAICompatibleModelPort({
    baseUrl: "http://127.0.0.1:8788/v1",
    model: "m",
    fetchImpl: async () => {
      throw fetchErr;
    },
  });
  const events: ModelEvent[] = [];
  for await (const e of port.chat({ messages: [{ role: "user", content: "hi" }] })) events.push(e);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "error");
  assert.match((events[0] as any).error.message, /fetch failed: connect ECONNREFUSED 127\.0\.0\.1:8788/);
  assert.equal((events[0] as any).error.retryable, true);
});

test("模型把 DSML 工具调用写进 content 时被拦截，不原样透传", async () => {
  const b = "\uFF5C";
  const o = "<" + b + "DSML" + b;
  const c = "</" + b + "DSML" + b;
  const leak = [
    "",
    "",
    o + " calls>",
    o + ' invoke name="shell">',
    o + ' parameter name="command" string="true">ls -la',
    c + " parameter>",
    c + " invoke>",
    c + " calls>",
  ].join("\n");
  // 故意拆成多块，跨 chunk 的标签也要拦住
  const pieces = [leak.slice(0, 9), leak.slice(9, 30), leak.slice(30, 48), leak.slice(48)];
  const port = new OpenAICompatibleModelPort({
    baseUrl: "http://gateway.local/v1",
    model: "m",
    fetchImpl: async () =>
      sseResponse([
        ...pieces.map((p) => `data: ${JSON.stringify({ choices: [{ delta: { content: p } }] })}\n\n`),
        "data: [DONE]\n\n",
      ]),
  });
  const events: ModelEvent[] = [];
  for await (const e of port.chat({ messages: [{ role: "user", content: "hi" }] })) events.push(e);
  const text = events.filter((e) => e.type === "text_delta").map((e: any) => e.delta).join("");
  assert.doesNotMatch(text, /DSML/);
  assert.match(text, /shell/);
  assert.equal(events.at(-1)?.type, "done");
});

test("正文与 DSML 块混排时只剥掉 DSML，保留正文", async () => {
  const o = "<|DSML|";
  const c = "</|DSML|";
  const content = [
    "先看一眼",
    "",
    o + " calls>",
    o + ' invoke name="shell">',
    o + ' parameter name="command">pwd<' + c + " parameter>",
    c + " invoke>",
    c + " calls>",
    "",
    "说完",
  ].join("\n");
  const port = new OpenAICompatibleModelPort({
    baseUrl: "http://gateway.local/v1",
    model: "m",
    fetchImpl: async () => sseResponse([`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`]),
  });
  const events: ModelEvent[] = [];
  for await (const e of port.chat({ messages: [{ role: "user", content: "hi" }] })) events.push(e);
  const text = events.filter((e) => e.type === "text_delta").map((e: any) => e.delta).join("");
  assert.equal(text, "先看一眼\n\n\n\n说完");
});

test("非流式响应里的 DSML 同样被拦截", async () => {
  const o = "<|DSML|";
  const c = "</|DSML|";
  const content = o + ' invoke name="shell">' + o + ' parameter name="command">pwd<' + c + " parameter>" + c + " invoke>";
  const port = new OpenAICompatibleModelPort({
    baseUrl: "http://gateway.local/v1",
    model: "m",
    fetchImpl: async () =>
      new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  });
  const events: ModelEvent[] = [];
  for await (const e of port.chat({ messages: [{ role: "user", content: "hi" }] })) events.push(e);
  const text = events.filter((e) => e.type === "text_delta").map((e: any) => e.delta).join("");
  assert.doesNotMatch(text, /DSML/);
  assert.match(text, /shell/);
});
