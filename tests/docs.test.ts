import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// 敏感模式用片段拼装，避免这个守卫文件自身变成泄露源（仓库对外公开时不用再改它）
const PERSONAL_ACCOUNT = ["matrix", "ko"].join("");
const INTERNAL_HOST = ["100", "67", "112", "65"].join(".");
const SENSITIVE = [
  new RegExp(INTERNAL_HOST.replace(/\./g, "\\.")),
  /192\.168\.\d+\.\d+/,
  new RegExp("/home/" + PERSONAL_ACCOUNT),
  new RegExp(`["']${PERSONAL_ACCOUNT}["']`),
];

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

test("README 与安装文档的克隆命令不是占位符", () => {
  for (const f of ["README.md", "README.en.md", "docs/06-install.md"]) {
    const text = readFileSync(resolve(root, f), "utf8");
    const line = text.split("\n").find((l) => l.trim().startsWith("git clone"));
    assert.ok(line, `${f} 缺少 git clone 命令`);
    assert.equal(/<[^>]*>/.test(line), false, `${f} 的 git clone 仍是占位符：${line}`);
    assert.match(line, /https:\/\/github\.com\/Matrix-Ko\/MatrixCore\.git/);
  }
});

test("README 引用的图片资源存在", () => {
  for (const f of ["README.md", "README.en.md"]) {
    const text = readFileSync(resolve(root, f), "utf8");
    for (const m of text.matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)) {
      const p = m[1];
      assert.equal(existsSync(resolve(root, p)), true, `${f} 引用的图片不存在：${p}`);
    }
    assert.ok(/docs\/assets\/terminal\.png/.test(text), `${f} 未引用终端截图`);
  }
});

test("公开文档不泄露内网地址与个人目录", () => {
  const files = [
    "README.md",
    "README.en.md",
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
  const patterns = SENSITIVE.slice(0, 3);
  for (const f of files) {
    const text = readFileSync(resolve(root, f), "utf8");
    for (const p of patterns) {
      assert.equal(p.test(text), false, `${f} 命中敏感模式 ${p}`);
    }
  }
});

test("源码不写死个人账号、内网地址与个人目录", () => {
  // 账号要从配置/环境变量来：源码里不写死具体账号，避免对外交付带出个人信息
  const patterns = SENSITIVE;
  const walk = (dir: string): string[] => {
    const out: string[] = [];
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const full = resolve(dir, e.name);
      if (e.isDirectory()) out.push(...walk(full));
      else if (/\.(ts|json)$/.test(e.name)) out.push(full);
    }
    return out;
  };
  const files = walk(resolve(root, "packages"));
  assert.ok(files.length > 0);
  for (const f of files) {
    const text = readFileSync(f, "utf8");
    for (const p of patterns) {
      assert.equal(p.test(text), false, `${f.replace(root + "/", "")} 命中敏感模式 ${p}`);
    }
  }
});
