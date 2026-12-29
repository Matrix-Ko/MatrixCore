import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// 宿主机可能带着 MatrixCore 的运行时环境变量（模型网关、数据库路径等），
// 子进程要跑在「无配置」的内核上，这里统一剥掉，避免被外部环境影响结果、把测试消息写进生产库。
function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith("MATRIXCORE_")) continue;
    env[key] = value;
  }
  return env;
}

test("CLI + 模型端口端到端：流式输出并优雅退出", async () => {
  const child = spawn(process.execPath, [
    "packages/kernel/src/main.ts",
    "--log-level", "error",
    "--model", "tests/fixtures/fake-model.ts",
  ], { cwd: root, env: cleanEnv(), stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));
  child.stdin.write("你好\n");
  child.stdin.end();
  const code = await new Promise<number | null>((res) => child.on("close", res));
  assert.equal(err, "");
  assert.equal(code, 0);
  assert.equal(out.trim(), "收到：你好");
});
