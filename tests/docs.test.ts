import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("README 里引用的仓库文件都存在", () => {
  const readme = readFileSync(resolve(root, "README.md"), "utf8");
  const refs = new Set<string>();
  // 反引号里只取仓库内相对路径形式（带 / 或以 .md 结尾），跳过环境变量、命令与占位
  for (const m of readme.matchAll(/`([A-Za-z0-9_./-]+(?:\/[A-Za-z0-9_./-]+|\.[a-z]+))`/g)) {
    const p = m[1];
    if (p.includes("<") || p.startsWith("~") || p.startsWith("/") || p.includes("*")) continue;
    if (p.startsWith("http") || p.startsWith("node ") || p.startsWith("npm ")) continue;
    if (/(\.ts|\.md|\.json|\.sh|\.service|\.example)$/.test(p) || p.includes("/")) refs.add(p);
  }
  const missing = [...refs].filter((p) => !existsSync(resolve(root, p)));
  assert.deepEqual(missing, [], `README 引用了不存在的路径：${missing.join(", ")}`);
});

test("必要交付文件存在：LICENSE、安装文档、特性文档、示例", () => {
  for (const f of ["LICENSE", "docs/06-install.md", "docs/07-features.md", "examples/tool-demo.ts"]) {
    assert.equal(existsSync(resolve(root, f)), true, `缺少 ${f}`);
  }
});

test("公开文档不泄露内网地址与个人目录", () => {
  const files = [
    "README.md",
    "PLAN.md",
    "CHANGELOG.md",
    "docs/01-opencode-core.md",
    "docs/02-hermes-core.md",
    "docs/03-architecture.md",
    "docs/04-protocol.md",
    "docs/05-configuration.md",
    "docs/06-install.md",
    "docs/07-features.md",
    "deploy/matrixcore.env.example",
    "deploy/matrixcore.service",
    "scripts/run.sh",
  ];
  const patterns = [/100\.67\.112\.65/, /192\.168\.\d+\.\d+/, /\/home\/acct-a/];
  for (const f of files) {
    const text = readFileSync(resolve(root, f), "utf8");
    for (const p of patterns) {
      assert.equal(p.test(text), false, `${f} 命中敏感模式 ${p}`);
    }
  }
});
