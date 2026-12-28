import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import type { ModelEvent, ModelPort } from "../packages/kernel/src/ports/model.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// 宿主机可能带着 MatrixCore 的运行时环境变量（模型网关、工具、数据库路径等），
// 端到端测试要跑在「无配置」的内核上，这里统一剥掉，避免被外部环境影响结果。
function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith("MATRIXCORE_")) continue;
    env[key] = value;
  }
  return env;
}

test("CLI 适配器：stdin 输入一行、stdout 回一行，EOF 后优雅退出", async () => {
  const child = spawn(process.execPath, ["packages/kernel/src/main.ts", "--log-level", "error"], {
    cwd: root,
    env: cleanEnv(),
    stdio: ["pipe", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));
  child.stdin.write("你好\n");
  child.stdin.write("第二行\n");
  child.stdin.end();
  const code = await new Promise<number | null>((res) => child.on("close", res));
  assert.equal(err, "");
  assert.equal(code, 0);
  assert.deepEqual(out.trim().split("\n"), ["你好", "第二行"]);
});

test("CLI 适配器：流式输出中途失败时仍显示错误消息", async () => {
  const { PassThrough } = await import("node:stream");
  const { CliAdapter } = await import("../packages/protocol-adapters/cli/src/adapter.ts");
  const { Kernel } = await import("../packages/kernel/src/kernel.ts");
  const { Logger } = await import("../packages/kernel/src/lifecycle/logger.ts");
  const input = new PassThrough();
  const output = new PassThrough();
  let out = "";
  output.on("data", (d) => (out += d.toString()));
  const model: ModelPort = {
    async *chat(): AsyncGenerator<ModelEvent> {
      yield { type: "text_delta", delta: "部分输出" };
      yield { type: "error", error: new Error("boom mid-stream") };
    },
  };
  const kernel = new Kernel({ logger: new Logger("error", () => {}), model });
  await kernel.use(new CliAdapter({ input, output }));
  await kernel.start();
  input.write("你好\n");
  await new Promise((r) => setTimeout(r, 200));
  await kernel.stop();
  input.end();
  assert.match(out, /部分输出/);
  assert.match(out, /运行出错.*boom mid-stream/);
});
