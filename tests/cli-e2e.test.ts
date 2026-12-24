import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("CLI 适配器：stdin 输入一行、stdout 回一行，EOF 后优雅退出", async () => {
  const child = spawn(process.execPath, ["packages/kernel/src/main.ts", "--log-level", "error"], {
    cwd: root,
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
