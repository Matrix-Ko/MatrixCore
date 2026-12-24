import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LocalToolPort, composeToolPorts } from "../packages/external/capabilities/local-tools/src/port.ts";
import type { ModelPort, ModelRequest } from "../packages/kernel/src/ports/model.ts";
import type { ToolCall, ToolSpec } from "../packages/kernel/src/ports/model.ts";
import type { ToolPort } from "../packages/kernel/src/ports/tool.ts";

const ctx = { sessionId: "s1", agentId: "a1" };

function call(name: string, args: unknown, id = "c1"): ToolCall {
  return { id, name, arguments: args };
}

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "matrixcore-local-tools-"));
  try {
    await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test("本地工具：列表包含全部注册工具", async () => {
  const port = new LocalToolPort({ workdir: os.tmpdir() });
  const specs = await port.listTools(ctx);
  const names = specs.map((s) => s.name);
  for (const expected of ["read", "write", "edit", "patch", "shell", "bash", "glob", "grep", "webfetch", "websearch", "todowrite", "skill", "subagent"]) {
    assert.ok(names.includes(expected), `缺少工具 ${expected}`);
  }
  for (const spec of specs) {
    assert.equal((spec.parameters as any).type, "object");
  }
});

test("本地工具：write / read / edit 闭环", async () => {
  await withTempDir(async (dir) => {
    const port = new LocalToolPort({ workdir: dir });
    const w = await port.execute(call("write", { path: "sub/hello.txt", content: "第一行\n第二行\n第三行\n" }), ctx);
    assert.equal(w.isError, undefined);
    assert.match(String(w.output), /已写入 sub\/hello\.txt/);

    const r = await port.execute(call("read", { path: "sub/hello.txt", offset: 2, limit: 2 }), ctx);
    assert.match(String(r.output), /2: 第二行/);
    assert.match(String(r.output), /3: 第三行/);

    const e = await port.execute(call("edit", { path: "sub/hello.txt", oldString: "第二行", newString: "第二行-改" }), ctx);
    assert.match(String(e.output), /替换 1 处/);
    const content = await fs.readFile(path.join(dir, "sub/hello.txt"), "utf8");
    assert.match(content, /第二行-改/);

    const miss = await port.execute(call("edit", { path: "sub/hello.txt", oldString: "不存在", newString: "x" }), ctx);
    assert.equal(miss.isError, true);

    const dup = await port.execute(call("write", { path: "dup.txt", content: "a\na\n" }), ctx);
    assert.ok(dup);
    const multi = await port.execute(call("edit", { path: "dup.txt", oldString: "a", newString: "b" }), ctx);
    assert.equal(multi.isError, true);
    const all = await port.execute(call("edit", { path: "dup.txt", oldString: "a", newString: "b", replaceAll: true }), ctx);
    assert.match(String(all.output), /替换 2 处/);

    const dirRead = await port.execute(call("read", { path: "sub" }), ctx);
    assert.match(String(dirRead.output), /hello\.txt/);
  });
});

test("本地工具：patch 支持新增、更新、移动、删除", async () => {
  await withTempDir(async (dir) => {
    await fs.writeFile(path.join(dir, "old.txt"), "one\ntwo\nthree\n", "utf8");
    const port = new LocalToolPort({ workdir: dir });
    const patch = [
      "*** Begin Patch",
      "*** Add File: added.txt",
      "+hello",
      "+world",
      "*** Update File: old.txt",
      "*** Move to: renamed.txt",
      "@@",
      " one",
      "-two",
      "+TWO",
      " three",
      "*** Delete File: added.txt",
      "*** End Patch",
    ].join("\n");
    const res = await port.execute(call("patch", { patchText: patch }), ctx);
    assert.equal(res.isError, undefined);
    assert.match(String(res.output), /新增 added\.txt/);
    assert.match(String(res.output), /移动 old\.txt → renamed\.txt/);
    const renamed = await fs.readFile(path.join(dir, "renamed.txt"), "utf8");
    assert.equal(renamed, "one\nTWO\nthree\n");
    await assert.rejects(fs.stat(path.join(dir, "old.txt")));
    await assert.rejects(fs.stat(path.join(dir, "added.txt")));

    const bad = await port.execute(call("patch", { patchText: "*** Begin Patch\n*** Update File: renamed.txt\n@@\n-nope\n+yes\n*** End Patch" }), ctx);
    assert.equal(bad.isError, true);
  });
});

test("本地工具：shell 返回退出码、输出与超时", async () => {
  await withTempDir(async (dir) => {
    const port = new LocalToolPort({ workdir: dir });
    const ok = await port.execute(call("shell", { command: "echo out; echo err >&2; pwd" }), ctx);
    assert.equal(ok.isError, undefined);
    assert.match(String(ok.output), /exit_code: 0/);
    assert.match(String(ok.output), /out/);
    assert.match(String(ok.output), /err/);
    assert.match(String(ok.output), new RegExp(dir.split("/").pop()!));

    const fail = await port.execute(call("shell", { command: "exit 3" }), ctx);
    assert.equal(fail.isError, true);
    assert.match(String(fail.output), /exit_code: 3/);

    const slow = await port.execute(call("shell", { command: "sleep 5", timeout: 1000 }), ctx);
    assert.equal(slow.isError, true);
    assert.match(String(slow.output), /超时/);
  });
});

test("本地工具：glob / grep 查文件", async () => {
  await withTempDir(async (dir) => {
    await fs.mkdir(path.join(dir, "src"), { recursive: true });
    await fs.writeFile(path.join(dir, "src/a.ts"), "const foo = 1;\n", "utf8");
    await fs.writeFile(path.join(dir, "src/b.js"), "foo();\n", "utf8");
    const port = new LocalToolPort({ workdir: dir });
    const g = await port.execute(call("glob", { pattern: "**/*.ts" }), ctx);
    assert.match(String(g.output), /src\/a\.ts/);
    assert.doesNotMatch(String(g.output), /b\.js/);

    const gr = await port.execute(call("grep", { pattern: "foo", include: "*.ts" }), ctx);
    assert.match(String(gr.output), /src\/a\.ts:1/);

    const lit = await port.execute(call("grep", { pattern: "FOO(", literal: true, caseSensitive: true }), ctx);
    assert.match(String(lit.output), /未找到匹配/);
  });
});

test("本地工具：webfetch 与 websearch（注入 fetch）", async () => {
  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("bing.com")) {
      return new Response(`<?xml version="1.0"?><rss><channel><item><title>结果一</title><link>https://example.com/1</link><description>摘要 &amp; 说明</description></item></channel></rss>`, {
        headers: { "content-type": "application/rss+xml" },
      });
    }
    return new Response("<html><body><h1>标题</h1><p>正文 <a href='https://x'>链接</a></p><script>x()</script></body></html>", {
      headers: { "content-type": "text/html; charset=utf-8" },
    });
  };
  const port = new LocalToolPort({ workdir: os.tmpdir(), fetchImpl });
  const page = await port.execute(call("webfetch", { url: "https://example.com/doc" }), ctx);
  assert.match(String(page.output), /# 标题/);
  assert.match(String(page.output), /\[链接\]\(https:\/\/x\)/);
  assert.doesNotMatch(String(page.output), /x\(\)/);

  const badUrl = await port.execute(call("webfetch", { url: "file:///etc/passwd" }), ctx);
  assert.equal(badUrl.isError, true);

  const search = await port.execute(call("websearch", { query: "测试 查询" }), ctx);
  assert.match(String(search.output), /结果一/);
  assert.match(String(search.output), /摘要 & 说明/);
});

test("本地工具：todowrite 按会话保存", async () => {
  const port = new LocalToolPort({ workdir: os.tmpdir() });
  const res = await port.execute(call("todowrite", {
    todos: [
      { content: "写测试", status: "in_progress", priority: "high" },
      { content: "发版", status: "pending" },
    ],
  }), ctx);
  assert.match(String(res.output), /\[in_progress\] 写测试/);
  assert.match(String(res.output), /\[pending\] 发版/);
  assert.equal(port.todos.get("s1")?.length, 2);
  const other = await port.execute(call("todowrite", { todos: [] }), { sessionId: "s2", agentId: "a1" });
  assert.match(String(other.output), /已清空/);
  assert.equal(port.todos.get("s1")?.length, 2);
});

test("本地工具：skill 扫描并加载 SKILL.md", async () => {
  await withTempDir(async (dir) => {
    const skillDir = path.join(dir, "skill1");
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(path.join(skillDir, "SKILL.md"), "---\nname: 演示技能\n---\n# 步骤\n先做 A\n", "utf8");
    const port = new LocalToolPort({ workdir: dir, skillDirs: [dir] });
    const specs = await port.listTools(ctx);
    const skill = specs.find((s) => s.name === "skill")!;
    assert.match(skill.description, /skill1/);
    const res = await port.execute(call("skill", { name: "skill1" }), ctx);
    assert.match(String(res.output), /先做 A/);
    const missing = await port.execute(call("skill", { name: "没有这个" }), ctx);
    assert.equal(missing.isError, true);
  });
});

test("本地工具：subagent 调模型并执行子工具，禁止递归", async () => {
  await withTempDir(async (dir) => {
    await fs.writeFile(path.join(dir, "note.txt"), "hello\n", "utf8");
    const requests: ModelRequest[] = [];
    const fakeModel: ModelPort = {
      async *chat(request: ModelRequest) {
        requests.push(request);
        if (requests.length === 1) {
          const names = (request.tools ?? []).map((t) => t.name);
          assert.ok(names.includes("read"));
          assert.ok(!names.includes("subagent"));
          yield { type: "tool_call", call: { id: "t1", name: "read", arguments: { path: "note.txt" } } };
          yield { type: "done" };
          return;
        }
        const toolMsg = request.messages.find((m) => m.role === "tool");
        assert.match(toolMsg?.content ?? "", /hello/);
        yield { type: "text_delta", delta: "子任务结论：文件内容是 hello" };
        yield { type: "done" };
      },
    };
    const port = new LocalToolPort({ workdir: dir, model: fakeModel, modelName: "fake" });
    const res = await port.execute(call("subagent", { description: "读文件", prompt: "读 note.txt 并汇报" }), ctx);
    assert.equal(res.isError, undefined);
    assert.match(String(res.output), /子任务结论/);
    assert.equal(requests[0].model, "fake");

    const noModel = new LocalToolPort({ workdir: dir });
    const unavailable = await noModel.execute(call("subagent", { prompt: "读文件" }), ctx);
    assert.equal(unavailable.isError, true);

    const direct = await port.execute(call("subagent", { prompt: "x" }), { ...ctx, __matrixcoreNoSubagent: true } as any);
    assert.equal(direct.isError, true);
  });
});

test("CompositeToolPort：本地工具与外部工具按名称路由", async () => {
  const local = new LocalToolPort({ workdir: os.tmpdir() });
  const remote: ToolPort = {
    listTools: (): ToolSpec[] => [{ name: "todo.add", description: "加待办", parameters: { type: "object", properties: {} } }],
    execute: (c) => ({ callId: c.id, name: c.name, output: "remote-ok" }),
  };
  const composed = composeToolPorts(local, remote)!;
  const names = (await composed.listTools(ctx)).map((s) => s.name);
  assert.ok(names.includes("read"));
  assert.ok(names.includes("todo.add"));
  const remoteRes = await composed.execute(call("todo.add", {}), ctx);
  assert.equal(remoteRes.output, "remote-ok");
  const localRes = await composed.execute(call("write", { path: path.join(os.tmpdir(), "matrixcore-composite-test.txt"), content: "x" }), ctx);
  assert.equal(localRes.isError, undefined);
  await fs.rm(path.join(os.tmpdir(), "matrixcore-composite-test.txt"), { force: true });
  const unknown = await composed.execute(call("nope", {}), ctx);
  assert.equal(unknown.isError, true);
});

test("本地工具回归：read 越界 / write 缺 content / grep 默认区分大小写 / patch 原地移动", async () => {
  await withTempDir(async (dir) => {
    const port = new LocalToolPort({ workdir: dir });
    await fs.writeFile(path.join(dir, "f.txt"), "a\nFOO\n", "utf8");

    const past = await port.execute(call("read", { path: "f.txt", offset: 99 }), ctx);
    assert.equal(past.isError, undefined);
    assert.match(String(past.output), /共 2 行/);
    assert.doesNotMatch(String(past.output), /99:/);

    const empty = await fs.writeFile(path.join(dir, "empty.txt"), "", "utf8");
    assert.ok(empty === undefined);
    const emptyRead = await port.execute(call("read", { path: "empty.txt" }), ctx);
    assert.match(String(emptyRead.output), /为空/);

    const noContent = await port.execute(call("write", { path: "f.txt" }), ctx);
    assert.equal(noContent.isError, true);
    assert.equal(await fs.readFile(path.join(dir, "f.txt"), "utf8"), "a\nFOO\n");

    const sensitive = await port.execute(call("grep", { pattern: "foo" }), ctx);
    assert.match(String(sensitive.output), /未找到匹配/);
    const insensitive = await port.execute(call("grep", { pattern: "foo", caseSensitive: false }), ctx);
    assert.match(String(insensitive.output), /f\.txt:2:FOO/);

    const moved = await port.execute(call("patch", {
      patchText: "*** Begin Patch\n*** Update File: f.txt\n*** Move to: f.txt\n@@\n-FOO\n+BAR\n*** End Patch",
    }), ctx);
    assert.equal(moved.isError, undefined);
    assert.equal(await fs.readFile(path.join(dir, "f.txt"), "utf8"), "a\nBAR\n");
  });
});
