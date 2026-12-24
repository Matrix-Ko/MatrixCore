import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("CLI + 模型端口端到端：流式输出并优雅退出", async () => {
  const child = spawn(process.execPath, [
    "packages/kernel/src/main.ts",
    "--log-level", "error",
    "--model", "tests/fixtures/fake-model.ts",
  ], { cwd: root, stdio: ["pipe", "pipe", "pipe"] });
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
