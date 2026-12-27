import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Kernel } from "../packages/kernel/src/kernel.ts";
import { Logger } from "../packages/kernel/src/lifecycle/logger.ts";
import type { ModelEvent, ModelPort, ModelRequest } from "../packages/kernel/src/ports/model.ts";
import type { ToolPort } from "../packages/kernel/src/ports/tool.ts";
import type { AdapterContext, ProtocolAdapter } from "../packages/kernel/src/protocol/adapter.ts";
import type { EventEnvelope, OutboundMessagePayload } from "../packages/kernel/src/model/types.ts";
import { ExtractiveContextSummarizer } from "../packages/external/context/summarizer/src/summarizer.ts";
import { limitsFromEnv, resolveLimits } from "../packages/kernel/src/runtime/limits.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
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

test("按 token 阈值自动压缩：长单回合切分并注入摘要，不再静默截断工具结果", async () => {
  const script: ModelEvent[][] = [];
  for (let i = 0; i < 5; i++) {
    script.push([
      { type: "tool_call", call: { id: `c${i}`, name: "work", arguments: { n: i } } },
      { type: "done" },
    ]);
  }
  script.push([{ type: "text_delta", delta: "完成" }, { type: "done" }]);
  const model = scriptedModel(script);
  const tool: ToolPort = {
    listTools: () => [{ name: "work", description: "干活", parameters: { type: "object", properties: {} } }],
    execute: (call) => ({
      callId: call.id,
      name: call.name,
      output: `第${(call.arguments as any).n}步输出：` + "x".repeat(1500),
    }),
  };
  const kernel = new Kernel({
    logger: silent(),
    model,
    tool,
    context: new ExtractiveContextSummarizer(),
    limits: {
      maxInputTokens: 2500,
      compactThresholdPercent: 50,
      compactKeepTokens: 500,
      maxNoProgressIterations: 20,
    },
  });
  const adapter = new CollectAdapter();
  await kernel.use(adapter);
  await kernel.start();
  adapter.send("连续做五步");
  await waitUntil(() => adapter.events.some((e) => e.type === "outbound.message"));
  assert.equal(adapter.messages().at(-1), "完成");
  const summaryRequest = model.requests.find((r) =>
    r.messages.some((m) => m.role === "system" && m.content.includes("较早对话摘要")),
  );
  assert.ok(summaryRequest, "应在 token 超过阈值后触发压缩并注入摘要");
  const summaryText = summaryRequest!.messages.find((m) => m.role === "system" && m.content.includes("较早对话摘要"))!.content;
  assert.match(summaryText, /工具调用统计：work×\d+/);
  const last = model.requests.at(-1)!;
  assert.ok(last.messages.filter((m) => m.role === "tool").length < 5, "较早的工具结果应被压缩掉");
  assert.equal(
    model.requests.some((r) => r.messages.some((m) => m.content.includes("已按上下文预算截断"))),
    false,
    "触发自动压缩后不应退回到截断工具结果",
  );
  // 落库消息仍保留全部步骤，便于事后审计
  const session = kernel.sessions.list()[0];
  assert.equal(session.messages.filter((m) => m.role === "tool").length, 5);
  await kernel.stop();
});

test("工具输出超过上限时完整落盘，上下文只保留首尾摘要和文件路径", async () => {
  const dir = mkdtempSync(join(tmpdir(), "matrixcore-tool-out-"));
  const full = "HEAD-" + "y".repeat(600) + "-TAIL";
  const model = scriptedModel([
    [{ type: "tool_call", call: { id: "c1", name: "big", arguments: {} } }, { type: "done" }],
    [{ type: "text_delta", delta: "收到" }, { type: "done" }],
  ]);
  const tool: ToolPort = {
    listTools: () => [{ name: "big", description: "大输出", parameters: { type: "object", properties: {} } }],
    execute: (call) => ({ callId: call.id, name: call.name, output: full }),
  };
  const kernel = new Kernel({
    logger: silent(),
    model,
    tool,
    toolOutputDir: dir,
    limits: { maxToolResultChars: 240 },
  });
  const adapter = new CollectAdapter();
  await kernel.use(adapter);
  await kernel.start();
  adapter.send("跑大输出");
  await waitUntil(() => adapter.events.some((e) => e.type === "outbound.message"));
  assert.equal(adapter.messages().at(-1), "收到");
  const toolMsg = model.requests[1].messages.find((m) => m.role === "tool")!;
  assert.ok(toolMsg.content.length <= 240);
  assert.match(toolMsg.content, /完整输出：/);
  const path = toolMsg.content.match(/完整输出：([^）]+)/)![1];
  assert.ok(existsSync(path));
  assert.equal(readFileSync(path, "utf8"), full);
  assert.match(toolMsg.content, /HEAD-/);
  assert.match(toolMsg.content, /-TAIL/);
  rmSync(dir, { recursive: true, force: true });
  await kernel.stop();
});

test("无进展检测：同一文件换 offset 反复重读会停止并收尾", async () => {
  const requests: ModelRequest[] = [];
  let executed = 0;
  const model: ModelPort = {
    async *chat(req) {
      requests.push(structuredClone(req));
      if (req.tools?.length) {
        yield {
          type: "tool_call",
          call: { id: `c${requests.length}`, name: "read", arguments: { path: "/tmp/demo.ts", offset: requests.length } },
        };
        yield { type: "done" };
      } else {
        yield { type: "text_delta", delta: "读够了，先收尾" };
        yield { type: "done" };
      }
    },
  };
  const tool: ToolPort = {
    listTools: () => [{ name: "read", description: "读文件", parameters: { type: "object", properties: {} } }],
    execute: (call) => {
      executed++;
      return { callId: call.id, name: call.name, output: "内容" };
    },
  };
  const kernel = new Kernel({
    logger: silent(),
    model,
    tool,
    limits: { maxNoProgressIterations: 2, maxIterations: 20 },
  });
  const adapter = new CollectAdapter();
  await kernel.use(adapter);
  await kernel.start();
  adapter.send("读文件");
  await waitUntil(() => adapter.events.some((e) => e.type === "outbound.message"));
  assert.equal(adapter.messages().at(-1), "读够了，先收尾");
  assert.equal(executed, 3);
  assert.equal(requests.length, 4);
  assert.equal(requests.at(-1)!.tools, undefined);
  await kernel.stop();
});

test("上下文溢出时压缩后重试并成功返回", async () => {
  const model = scriptedModel([
    [{ type: "text_delta", delta: "答".repeat(2500) }, { type: "done" }],
    [
      { type: "error", error: Object.assign(new Error("maximum context length exceeded"), { retryable: false }) },
      { type: "done" },
    ],
    [{ type: "text_delta", delta: "压缩后恢复" }, { type: "done" }],
  ]);
  const kernel = new Kernel({
    logger: silent(),
    model,
    context: new ExtractiveContextSummarizer(),
  });
  const adapter = new CollectAdapter();
  await kernel.use(adapter);
  await kernel.start();
  adapter.send("第一问");
  await waitUntil(() => adapter.events.some((e) => e.type === "outbound.message"));
  adapter.send("第二问");
  await waitUntil(() => adapter.messages().length >= 2);
  assert.equal(adapter.messages().at(-1), "压缩后恢复");
  const retryReq = model.requests[2];
  assert.ok(retryReq.messages.some((m) => m.role === "system" && m.content.includes("较早对话摘要")));
  assert.equal(retryReq.messages.some((m) => m.role === "assistant" && m.content.length > 1000), false);
  await kernel.stop();
});

test("接近回合超时时触发无工具收尾，不再直接报 turn timeout", async () => {
  const model = scriptedModel([
    [{ type: "tool_call", call: { id: "c1", name: "slow", arguments: {} } }, { type: "done" }],
    [{ type: "text_delta", delta: "时间快到了，先收尾" }, { type: "done" }],
  ]);
  const tool: ToolPort = {
    listTools: () => [{ name: "slow", description: "慢工具", parameters: { type: "object", properties: {} } }],
    execute: (call) => new Promise((resolve) => {
      setTimeout(() => resolve({ callId: call.id, name: call.name, output: "ok" }), 600);
    }),
  };
  const kernel = new Kernel({
    logger: silent(),
    model,
    tool,
    limits: { turnTimeoutMs: 500, wrapUpReserveMs: 250 },
  });
  const adapter = new CollectAdapter();
  await kernel.use(adapter);
  await kernel.start();
  adapter.send("慢任务");
  await waitUntil(() => adapter.events.some((e) => e.type === "outbound.message"));
  assert.equal(adapter.messages().at(-1), "时间快到了，先收尾");
  assert.equal(model.requests.length, 2);
  assert.equal(model.requests[1].tools, undefined);
  const finished = adapter.events.find((e) => e.type === "turn.finished")!.payload as any;
  assert.equal(finished.status, "done");
  await kernel.stop();
});

test("limits 解析：按模型窗口推算输入预算并约束压缩与收尾参数", () => {
  const derived = resolveLimits({ contextWindowTokens: 200_000, maxOutputTokens: 8_000 });
  assert.equal(derived.maxInputTokens, 150_000);
  const explicit = resolveLimits({ contextWindowTokens: 200_000, maxInputTokens: 60_000 });
  assert.equal(explicit.maxInputTokens, 60_000);
  const clamped = resolveLimits({ maxInputTokens: 10_000, compactKeepTokens: 9_000, turnTimeoutMs: 1_000, wrapUpReserveMs: 900 });
  assert.equal(clamped.compactKeepTokens, 5_000);
  assert.equal(clamped.wrapUpReserveMs, 500);
  const env = limitsFromEnv({
    MATRIXCORE_LIMITS: JSON.stringify({ maxIterations: 10, maxToolResultChars: 999 }),
    MATRIXCORE_MAX_ITERATIONS: "12",
    MATRIXCORE_MODEL_CONTEXT_TOKENS: "128000",
  });
  assert.equal(env.maxIterations, 12);
  assert.equal(env.maxToolResultChars, 999);
  assert.equal(env.contextWindowTokens, 128_000);
});

test("CLI limits 命令：set/get/show/unset/reset 与来源优先级", () => {
  const dir = mkdtempSync(join(tmpdir(), "matrixcore-limits-"));
  const file = join(dir, "limits.json");
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    MATRIXCORE_LIMITS_FILE: file,
    MATRIXCORE_ENV_FILE: join(dir, "no-such-env"),
  };
  const run = (...args: string[]) => spawnSync(process.execPath, ["packages/kernel/src/main.ts", "limits", ...args], {
    cwd: root,
    encoding: "utf8",
    env,
  });

  const set = run("set", "maxInputTokens", "100000", "--json");
  assert.equal(set.status, 0, set.stderr);
  const setJson = JSON.parse(set.stdout);
  assert.equal(setJson.written, 100_000);
  assert.equal(setJson.effective, 100_000);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).maxInputTokens, 100_000);

  const setAlias = run("set", "MATRIXCORE_COMPACT_THRESHOLD_PERCENT", "60", "--json");
  assert.equal(setAlias.status, 0, setAlias.stderr);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).compactThresholdPercent, 60);

  const get = run("get", "maxInputTokens");
  assert.equal(get.status, 0);
  assert.equal(get.stdout.trim(), "100000");

  const show = run("show", "--json");
  assert.equal(show.status, 0);
  const shown = JSON.parse(show.stdout);
  assert.equal(shown.values.maxInputTokens, 100_000);
  assert.equal(shown.sources.maxInputTokens, "file");
  assert.equal(shown.values.compactThresholdPercent, 60);

  const envOverride = spawnSync(process.execPath, ["packages/kernel/src/main.ts", "limits", "show", "--json"], {
    cwd: root,
    encoding: "utf8",
    env: { ...env, MATRIXCORE_MAX_INPUT_TOKENS: "90000" },
  });
  assert.equal(envOverride.status, 0);
  const overridden = JSON.parse(envOverride.stdout);
  assert.equal(overridden.values.maxInputTokens, 90_000);
  assert.equal(overridden.sources.maxInputTokens, "env");

  const bad = run("set", "maxInputTokens", "0");
  assert.equal(bad.status, 2);
  const unknown = run("set", "nope", "1");
  assert.equal(unknown.status, 2);

  const unset = run("unset", "maxInputTokens");
  assert.equal(unset.status, 0);
  assert.equal("maxInputTokens" in JSON.parse(readFileSync(file, "utf8")), false);

  const resetNo = run("reset");
  assert.equal(resetNo.status, 2);
  const reset = run("reset", "--yes");
  assert.equal(reset.status, 0);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {});

  // 与 systemd EnvironmentFile 一致：CLI 能读到 env 文件里的 MATRIXCORE_* 限制项，进程环境优先
  const envFile = join(dir, "service.env");
  spawnSync(process.execPath, ["-e", `require("node:fs").writeFileSync(${JSON.stringify(envFile)}, "MATRIXCORE_MAX_INPUT_TOKENS=95000\\nMATRIXCORE_MODEL_API_KEY=do-not-print\\n")`]);
  const fromEnvFile = spawnSync(process.execPath, ["packages/kernel/src/main.ts", "limits", "show", "--json"], {
    cwd: root,
    encoding: "utf8",
    env: { ...env, MATRIXCORE_ENV_FILE: envFile },
  });
  assert.equal(fromEnvFile.status, 0, fromEnvFile.stderr);
  const parsedEnvFile = JSON.parse(fromEnvFile.stdout);
  assert.equal(parsedEnvFile.values.maxInputTokens, 95_000);
  assert.equal(parsedEnvFile.sources.maxInputTokens, "env");
  assert.equal(fromEnvFile.stdout.includes("do-not-print"), false);

  rmSync(dir, { recursive: true, force: true });
});
