import test from "node:test";
import assert from "node:assert/strict";
import { HttpCapabilityClient } from "../packages/external/capabilities/http-client/src/client.ts";

test("HTTP 能力客户端：提示词分段、工具列表与执行", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    const path = new URL(String(url)).pathname;
    if (path === "/prompt") {
      return Response.json({ segments: [{ id: "p1", text: "人设", priority: 1 }, { id: "p2", text: "动态", dynamic: true }] });
    }
    if (path === "/tools") {
      return Response.json({ tools: [{ name: "todo.add", description: "加待办", parameters: { type: "object", properties: {} } }] });
    }
    if (path === "/tools/execute") {
      return Response.json({ callId: "c1", name: "todo.add", output: { ok: true } });
    }
    return new Response("not found", { status: 404 });
  };
  const client = new HttpCapabilityClient({ baseUrl: "http://cap.local/", token: "tk", fetchImpl });
  const segments = await client.build({ sessionId: "s1", agentId: "a1", channel: { protocol: "cli", channelId: "stdin" } });
  assert.equal(segments.length, 2);
  assert.equal(segments[0].text, "人设");
  assert.equal(calls[0].url.startsWith("http://cap.local/prompt?"), true);
  assert.equal((calls[0].init?.headers as any).Authorization, "Bearer tk");
  const tools = await client.listTools({ sessionId: "s1", agentId: "a1" });
  assert.equal(tools[0].name, "todo.add");
  const result = await client.execute({ id: "c1", name: "todo.add", arguments: { x: 1 } }, { sessionId: "s1", agentId: "a1" });
  assert.deepEqual(result, { callId: "c1", name: "todo.add", output: { ok: true }, isError: false });
  const execBody = JSON.parse(String(calls[2].init?.body));
  assert.equal(execBody.context.sessionId, "s1");
});
