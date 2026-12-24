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
