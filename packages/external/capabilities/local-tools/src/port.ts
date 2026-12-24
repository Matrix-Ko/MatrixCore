import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { ModelMessage, ModelPort, ToolCall, ToolSpec } from "../../../../kernel/src/ports/model.ts";
import type { ToolExecutionContext, ToolPort, ToolResult } from "../../../../kernel/src/ports/tool.ts";

/**
 * MatrixCore 本地工具包（内核外能力包）。
 * 复刻 OpenCode 的本地 Agent 工具：read / write / edit / patch / shell / bash /
 * glob / grep / webfetch / websearch / todowrite / skill / subagent。
 * 通过 ToolPort 接入内核，内核本身不包含任何具体工具实现。
 */

export interface LocalToolsOptions {
  workdir?: string;
  model?: ModelPort;
  modelName?: string;
  fetchImpl?: typeof fetch;
  shellTimeoutMs?: number;
  webTimeoutMs?: number;
  maxOutputChars?: number;
  skillDirs?: string[];
  websearchEndpoint?: string;
}

interface HandlerResult {
  output: unknown;
  isError?: boolean;
}

type ToolHandler = (call: ToolCall, args: Record<string, any>, ctx: ToolExecutionContext) => Promise<HandlerResult> | HandlerResult;

interface RegisteredTool {
  spec: ToolSpec;
  handler: ToolHandler;
}

const DEFAULT_MAX_OUTPUT = 16_000;
const MAX_READ_BYTES = 50_000;
const MAX_FETCH_BYTES = 2_000_000;
const MAX_SHELL_CAPTURE = 200_000;

export class LocalToolPort implements ToolPort {
  readonly workdir: string;
  readonly maxOutputChars: number;
  readonly shellTimeoutMs: number;
  readonly webTimeoutMs: number;
  readonly websearchEndpoint: string;
  readonly model?: ModelPort;
  readonly modelName?: string;
  readonly skillDirs: string[];
  readonly fetchImpl: typeof fetch;
  readonly tools = new Map<string, RegisteredTool>();
  readonly todos = new Map<string, Array<Record<string, unknown>>>();

  constructor(opts: LocalToolsOptions = {}) {
    this.workdir = path.resolve(opts.workdir ?? process.cwd());
    this.maxOutputChars = opts.maxOutputChars ?? DEFAULT_MAX_OUTPUT;
    this.shellTimeoutMs = opts.shellTimeoutMs ?? 120_000;
    this.webTimeoutMs = opts.webTimeoutMs ?? 30_000;
    this.websearchEndpoint = opts.websearchEndpoint ?? "https://www.bing.com/search?format=rss&count=8&q={query}";
    this.model = opts.model;
    this.modelName = opts.modelName;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.skillDirs = opts.skillDirs ?? defaultSkillDirs();
    this.#registerAll();
  }

  async listTools(_ctx: ToolExecutionContext): Promise<ToolSpec[]> {
    // skill 的可用清单在每次列工具时动态刷新
    const skillTool = this.tools.get("skill");
    if (skillTool) skillTool.spec.description = await this.#skillToolDescription();
    return [...this.tools.values()].map((t) => t.spec);
  }

  async execute(call: ToolCall, ctx: ToolExecutionContext): Promise<ToolResult> {
    const tool = this.tools.get(call.name);
    if (!tool) {
      return { callId: call.id, name: call.name, output: `未知工具：${call.name}`, isError: true };
    }
    if (call.name === "subagent" && (ctx as any).__matrixcoreNoSubagent) {
      return { callId: call.id, name: call.name, output: "子 Agent 不能再派生下一层子 Agent", isError: true };
    }
    const args = call.arguments && typeof call.arguments === "object" && !Array.isArray(call.arguments)
      ? (call.arguments as Record<string, any>)
      : {};
    try {
      const result = await tool.handler(call, args, ctx);
      return { callId: call.id, name: call.name, output: result.output, ...(result.isError ? { isError: true } : {}) };
    } catch (err) {
      return { callId: call.id, name: call.name, output: errorText(err), isError: true };
    }
  }

  #register(name: string, description: string, parameters: Record<string, unknown>, handler: ToolHandler): void {
    this.tools.set(name, { spec: { name, description, parameters }, handler });
  }

  #registerAll(): void {
    this.#register(
      "read",
      "读取文件内容并按行号返回（offset 为起始行，从 1 开始；limit 为最多行数，默认 2000）。传入目录时返回非递归目录清单。",
      {
        type: "object",
        properties: {
          path: { type: "string", description: "文件或目录路径，绝对路径或相对工作目录" },
          offset: { type: "number", description: "起始行号（1 开始），默认 1" },
          limit: { type: "number", description: "最多返回行数，默认 2000" },
        },
        required: ["path"],
      },
      (call, args) => this.#read(args),
    );

    this.#register(
      "write",
      "创建或整体覆盖一个文本文件，自动创建父目录。只改局部请用 edit。",
      {
        type: "object",
        properties: {
          path: { type: "string", description: "目标文件路径" },
          content: { type: "string", description: "完整文件内容" },
        },
        required: ["path", "content"],
      },
      (call, args) => this.#write(args),
    );

    this.#register(
      "edit",
      "在已有文件中把 oldString 精确替换成 newString。默认要求 oldString 只出现一次；replaceAll 为 true 时替换全部。",
      {
        type: "object",
        properties: {
          path: { type: "string", description: "目标文件路径" },
          oldString: { type: "string", description: "要被替换的原文，必须精确匹配" },
          newString: { type: "string", description: "替换后的文本，不能与 oldString 相同" },
          replaceAll: { type: "boolean", description: "是否替换所有匹配，默认 false" },
        },
        required: ["path", "oldString", "newString"],
      },
      (call, args) => this.#edit(args),
    );

    this.#register(
      "patch",
      "按补丁文本批量增删改文件。支持 *** Add File / *** Update File / *** Delete File / *** Move to 段。",
      {
        type: "object",
        properties: {
          patchText: { type: "string", description: "补丁正文，以 *** Begin Patch 开头、*** End Patch 结尾" },
        },
        required: ["patchText"],
      },
      (call, args) => this.#patchTool(args),
    );

    const shellParams = {
      type: "object",
      properties: {
        command: { type: "string", description: "要执行的 shell 命令" },
        workdir: { type: "string", description: "工作目录，默认工具工作目录" },
        timeout: { type: "number", description: "超时毫秒数，默认 120000" },
        description: { type: "string", description: "命令用途的简短说明" },
      },
      required: ["command"],
    };
    const shellDesc = "在宿主 shell（bash -lc）中执行命令并返回退出码、标准输出和标准错误；长任务请配 timeout。";
    this.#register("shell", shellDesc, shellParams, (call, args, ctx) => this.#shell(args, ctx));
    this.#register("bash", `${shellDesc}（shell 的别名）`, shellParams, (call, args, ctx) => this.#shell(args, ctx));

    this.#register(
      "glob",
      "按通配模式查找文件路径（如 **/*.ts），默认最多返回 100 条。",
      {
        type: "object",
        properties: {
          pattern: { type: "string", description: "glob 模式，如 **/*.ts" },
          path: { type: "string", description: "搜索起始目录，默认工作目录" },
          hidden: { type: "boolean", description: "是否包含隐藏文件，默认 false" },
          limit: { type: "number", description: "最多返回条数，默认 100" },
        },
        required: ["pattern"],
      },
      (call, args) => this.#glob(args),
    );

    this.#register(
      "grep",
      "按正则（或字面量）搜索文件内容，返回路径、行号和预览；默认区分大小写，最多 100 条匹配行。",
      {
        type: "object",
        properties: {
          pattern: { type: "string", description: "搜索模式" },
          path: { type: "string", description: "搜索目录或文件，默认工作目录" },
          include: { type: "string", description: "只搜索匹配该 glob 的文件，如 *.ts" },
          literal: { type: "boolean", description: "按纯文本匹配而非正则，默认 false" },
          caseSensitive: { type: "boolean", description: "是否区分大小写，默认 true" },
          limit: { type: "number", description: "最多返回匹配行数，默认 100" },
        },
        required: ["pattern"],
      },
      (call, args) => this.#grep(args),
    );

    this.#register(
      "webfetch",
      "抓取一个 HTTP/HTTPS 地址，按 markdown（默认）、text 或 html 返回文本内容；不下载图片和二进制。",
      {
        type: "object",
        properties: {
          url: { type: "string", description: "要抓取的 http/https 地址" },
          format: { type: "string", enum: ["markdown", "text", "html"], description: "输出格式，默认 markdown" },
          timeout: { type: "number", description: "超时秒数，最大 120，默认 30" },
        },
        required: ["url"],
      },
      (call, args) => this.#webfetch(args),
    );

    this.#register(
      "websearch",
      "联网搜索当前信息，输入查询词，返回标题、链接和摘要。",
      {
        type: "object",
        properties: {
          query: { type: "string", description: "搜索查询" },
        },
        required: ["query"],
      },
      (call, args) => this.#websearch(args),
    );

    this.#register(
      "todowrite",
      "记录或更新当前会话的任务清单，传入完整 todos 列表会整体替换。",
      {
        type: "object",
        properties: {
          todos: {
            type: "array",
            description: "任务列表",
            items: {
              type: "object",
              properties: {
                content: { type: "string" },
                status: { type: "string", enum: ["pending", "in_progress", "completed", "cancelled"] },
                priority: { type: "string" },
              },
              required: ["content", "status"],
            },
          },
        },
        required: ["todos"],
      },
      (call, args, ctx) => this.#todowrite(args, ctx),
    );

    this.#register(
      "skill",
      "加载一个可用技能的完整说明（SKILL.md），以便按技能步骤执行任务。",
      {
        type: "object",
        properties: {
          name: { type: "string", description: "技能名称" },
        },
        required: ["name"],
      },
      (call, args) => this.#skill(args),
    );

    this.#register(
      "subagent",
      "派生一个子 Agent 执行独立的只读调研或子任务，返回其最终结论。会同步等待结果，且子 Agent 不能再派生子 Agent。",
      {
        type: "object",
        properties: {
          description: { type: "string", description: "子任务的简短标题" },
          prompt: { type: "string", description: "交给子 Agent 的完整任务说明" },
        },
        required: ["prompt"],
      },
      (call, args, ctx) => this.#subagent(args, ctx),
    );
  }

  #resolve(input: string): string {
    let p = String(input ?? "").trim();
    if (p === "~") p = os.homedir();
    else if (p.startsWith("~/")) p = path.join(os.homedir(), p.slice(2));
    return path.resolve(this.workdir, p);
  }

  #display(abs: string): string {
    const rel = path.relative(this.workdir, abs);
    return rel && !rel.startsWith("..") ? rel : abs;
  }

  #limit(text: string): string {
    if (text.length <= this.maxOutputChars) return text;
    return `${text.slice(0, this.maxOutputChars)}\n…（输出已截断，共 ${text.length} 字符，上限 ${this.maxOutputChars}）`;
  }

  async #read(args: Record<string, any>): Promise<HandlerResult> {
    const raw = args.path ?? args.filePath;
    if (typeof raw !== "string" || !raw.trim()) return { output: "缺少参数 path", isError: true };
    const abs = this.#resolve(raw);
    const st = await fs.stat(abs);
    if (st.isDirectory()) {
      const entries = await fs.readdir(abs, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      const limit = clampInt(args.limit, 200, 1, 2000);
      const shown = entries.slice(0, limit);
      const lines = shown.map((e) => `${e.isDirectory() ? "d" : "-"} ${e.name}`);
      const tail = entries.length > shown.length ? `\n…（共 ${entries.length} 项，显示前 ${shown.length} 项）` : "";
      return { output: this.#limit(`目录 ${this.#display(abs)}（${entries.length} 项）：\n${lines.join("\n")}${tail}`) };
    }
    if (!st.isFile()) return { output: `不是普通文件：${raw}`, isError: true };
    const buf = await fs.readFile(abs);
    if (buf.includes(0)) return { output: `二进制文件无法按文本读取：${raw}`, isError: true };
    if (buf.length === 0) return { output: `文件 ${this.#display(abs)} 为空` };
    const text = buf.toString("utf8");
    const lines = text.split(/\r?\n/);
    if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
    const requestedOffset = Number(args.offset);
    const offset = Number.isFinite(requestedOffset) && requestedOffset >= 1 ? Math.trunc(requestedOffset) : 1;
    if (offset > lines.length) {
      return { output: `文件 ${this.#display(abs)} 共 ${lines.length} 行，offset=${offset} 超出末尾` };
    }
    const limit = clampInt(args.limit, 2000, 1, 2000);
    const end = Math.min(lines.length, offset - 1 + limit);
    const out: string[] = [];
    let bytes = 0;
    let cutByBytes = false;
    for (let i = offset - 1; i < end; i++) {
      const line = lines[i].length > 2000 ? `${lines[i].slice(0, 2000)}…` : lines[i];
      const rendered = `${String(i + 1).padStart(6, " ")}: ${line}`;
      if (bytes + rendered.length > MAX_READ_BYTES) {
        cutByBytes = true;
        break;
      }
      out.push(rendered);
      bytes += rendered.length;
    }
    const last = offset - 1 + out.length;
    const suffix = last < lines.length || cutByBytes
      ? `\n…（共 ${lines.length} 行，已显示 ${offset}-${last} 行${cutByBytes ? "，单页字节上限" : ""}）`
      : "";
    return { output: `${out.join("\n")}${suffix}` };
  }

  async #write(args: Record<string, any>): Promise<HandlerResult> {
    const raw = args.path ?? args.filePath;
    if (typeof raw !== "string" || !raw.trim()) return { output: "缺少参数 path", isError: true };
    if (typeof args.content !== "string") return { output: "缺少参数 content（字符串）", isError: true };
    const content = args.content;
    const abs = this.#resolve(raw);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, "utf8");
    return { output: `已写入 ${this.#display(abs)}（${Buffer.byteLength(content, "utf8")} 字节）` };
  }

  async #edit(args: Record<string, any>): Promise<HandlerResult> {
    const raw = args.path ?? args.filePath;
    if (typeof raw !== "string" || !raw.trim()) return { output: "缺少参数 path", isError: true };
    const oldString = args.oldString;
    const newString = args.newString;
    if (typeof oldString !== "string" || oldString.length === 0) return { output: "oldString 不能为空", isError: true };
    if (typeof newString !== "string") return { output: "缺少参数 newString", isError: true };
    if (oldString === newString) return { output: "oldString 与 newString 相同，无需修改", isError: true };
    const abs = this.#resolve(raw);
    const content = await fs.readFile(abs, "utf8");
    const parts = content.split(oldString);
    const count = parts.length - 1;
    if (count === 0) return { output: `未在 ${this.#display(abs)} 中找到 oldString`, isError: true };
    if (count > 1 && args.replaceAll !== true) {
      return { output: `oldString 在 ${this.#display(abs)} 中匹配到 ${count} 处；请补充上下文，或设置 replaceAll=true`, isError: true };
    }
    const next = parts.join(newString);
    await fs.writeFile(abs, next, "utf8");
    return { output: `已编辑 ${this.#display(abs)}：替换 ${args.replaceAll === true ? count : 1} 处` };
  }

  async #patchTool(args: Record<string, any>): Promise<HandlerResult> {
    const patchText = typeof args.patchText === "string" ? args.patchText : "";
    if (!patchText.trim()) return { output: "patchText 不能为空", isError: true };
    const summary = await applyPatchText(patchText, (p) => this.#resolve(p), (abs) => this.#display(abs));
    return { output: summary.join("\n") || "补丁未产生任何改动" };
  }

  async #shell(args: Record<string, any>, ctx: ToolExecutionContext): Promise<HandlerResult> {
    const command = String(args.command ?? args.cmd ?? "");
    if (!command.trim()) return { output: "command 不能为空", isError: true };
    const cwd = args.workdir ? this.#resolve(String(args.workdir)) : this.workdir;
    const timeoutMs = clampInt(args.timeout, this.shellTimeoutMs, 1000, 600_000);
    if (ctx.signal?.aborted) return { output: "工具执行已取消", isError: true };
    return await new Promise<HandlerResult>((resolve) => {
      const child = spawn("bash", ["-lc", command], {
        cwd,
        env: process.env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      const outDecoder = new StringDecoder("utf8");
      const errDecoder = new StringDecoder("utf8");
      let timedOut = false;
      let settled = false;
      const killGroup = (signal: NodeJS.Signals) => {
        try {
          if (child.pid) process.kill(-child.pid, signal);
        } catch {
          try { child.kill(signal); } catch { /* ignore */ }
        }
      };
      const timer = setTimeout(() => {
        timedOut = true;
        killGroup("SIGKILL");
      }, timeoutMs);
      timer.unref?.();
      const onAbort = () => killGroup("SIGKILL");
      ctx.signal?.addEventListener("abort", onAbort, { once: true });
      const finish = (code: number | null, signal: NodeJS.Signals | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        ctx.signal?.removeEventListener("abort", onAbort);
        stdout += outDecoder.end();
        stderr += errDecoder.end();
        const clipped = (s: string) => (s.length > MAX_SHELL_CAPTURE ? `${s.slice(0, MAX_SHELL_CAPTURE)}\n…（输出过长已截断）` : s);
        const header = `exit_code: ${code ?? "null"}${signal ? ` signal: ${signal}` : ""}${timedOut ? " (超时已终止)" : ""}`;
        const out = `${header}\nstdout:\n${clipped(stdout)}${stderr ? `\nstderr:\n${clipped(stderr)}` : ""}`;
        resolve({ output: this.#limit(out), isError: timedOut || code !== 0 });
      };
      child.stdout.on("data", (d: Buffer) => { if (stdout.length < MAX_SHELL_CAPTURE * 2) stdout += outDecoder.write(d); });
      child.stderr.on("data", (d: Buffer) => { if (stderr.length < MAX_SHELL_CAPTURE * 2) stderr += errDecoder.write(d); });
      child.on("error", (err) => {
        stderr += errorText(err);
        finish(null, null);
      });
      child.on("close", (code, signal) => finish(code, signal));
    });
  }

  async #glob(args: Record<string, any>): Promise<HandlerResult> {
    const pattern = typeof args.pattern === "string" ? args.pattern : "";
    if (!pattern) return { output: "缺少参数 pattern", isError: true };
    const target = args.path ? this.#resolve(String(args.path)) : this.workdir;
    const limit = clampInt(args.limit, 100, 1, 5000);
    const rgArgs = ["--files", "--no-messages"];
    if (args.hidden === true) rgArgs.push("--hidden");
    rgArgs.push("-g", pattern, target);
    const res = await runCapture("rg", rgArgs, this.workdir, 30_000);
    if (res.code !== 0 && res.code !== 1 && res.stderr.trim()) {
      return { output: `glob 失败：${res.stderr.trim().slice(0, 500)}`, isError: true };
    }
    let files = res.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
    files = files.map((f) => this.#display(f));
    files.sort();
    if (files.length === 0) return { output: `没有匹配 ${pattern} 的文件` };
    const shown = files.slice(0, limit);
    const tail = files.length > shown.length ? `\n…（共 ${files.length} 个，显示前 ${shown.length} 个）` : "";
    return { output: this.#limit(`${shown.join("\n")}${tail}`) };
  }

  async #grep(args: Record<string, any>): Promise<HandlerResult> {
    const pattern = typeof args.pattern === "string" ? args.pattern : "";
    if (!pattern) return { output: "缺少参数 pattern", isError: true };
    const target = args.path ? this.#resolve(String(args.path)) : this.workdir;
    const limit = clampInt(args.limit, 100, 1, 5000);
    const rgArgs = ["--line-number", "--no-heading", "--color", "never", "--with-filename", "--no-messages"];
    if (args.caseSensitive === false) rgArgs.push("-i");
    if (args.literal === true) rgArgs.push("-F");
    if (typeof args.include === "string" && args.include.trim()) rgArgs.push("--glob", args.include.trim());
    rgArgs.push("--", pattern, target);
    const res = await runCapture("rg", rgArgs, this.workdir, 30_000);
    if (res.code === 2 && res.stderr.trim()) {
      return { output: `grep 失败：${res.stderr.trim().slice(0, 500)}`, isError: true };
    }
    const lines = res.stdout.split("\n").filter(Boolean);
    if (lines.length === 0) return { output: `未找到匹配 ${pattern} 的内容` };
    const shown = lines.slice(0, limit).map((line) => {
      const m = line.match(/^(.*?):(\d+):(.*)$/);
      if (!m) return line;
      const abs = m[1];
      return `${this.#display(abs)}:${m[2]}:${m[3].slice(0, 300)}`;
    });
    const tail = lines.length > shown.length ? `\n…（共 ${lines.length} 行匹配，显示前 ${shown.length} 行）` : "";
    return { output: this.#limit(`${shown.join("\n")}${tail}`) };
  }

  async #webfetch(args: Record<string, any>): Promise<HandlerResult> {
    const raw = typeof args.url === "string" ? args.url.trim() : "";
    if (!raw) return { output: "缺少参数 url", isError: true };
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return { output: `无效的 URL：${raw}`, isError: true };
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return { output: "只支持 http/https 地址", isError: true };
    }
    const format = ["markdown", "text", "html"].includes(String(args.format)) ? String(args.format) : "markdown";
    const timeoutSec = clampInt(args.timeout, Math.max(1, Math.round(this.webTimeoutMs / 1000)), 1, 120);
    let res: Response;
    try {
      res = await this.fetchImpl(url.toString(), {
        headers: {
          "user-agent": "Mozilla/5.0 (compatible; MatrixCore/0.1)",
          "accept": "text/html,application/xhtml+xml,text/plain,application/json,application/xml;q=0.9,*/*;q=0.8",
        },
        redirect: "follow",
        signal: AbortSignal.timeout(timeoutSec * 1000),
      });
    } catch (err) {
      return { output: `抓取失败：${errorText(err)}`, isError: true };
    }
    if (!res.ok) return { output: `抓取失败：HTTP ${res.status} ${res.statusText}`, isError: true };
    const ctype = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (/^(image|audio|video)\//.test(ctype) || ctype === "application/octet-stream" || ctype === "application/pdf") {
      return { output: `不支持的内容类型：${ctype || "未知"}（只抓取文本类响应）`, isError: true };
    }
    let body = await res.text();
    if (body.length > MAX_FETCH_BYTES) body = body.slice(0, MAX_FETCH_BYTES);
    let output = body;
    if (format === "markdown" && (ctype.includes("html") || /<html[\s>]/i.test(body))) output = htmlToMarkdown(body);
    else if (format === "text" && (ctype.includes("html") || /<html[\s>]/i.test(body))) output = stripHtml(body);
    return { output: this.#limit(output) };
  }

  async #websearch(args: Record<string, any>): Promise<HandlerResult> {
    const query = typeof args.query === "string" ? args.query.trim() : "";
    if (!query) return { output: "缺少参数 query", isError: true };
    const endpoint = this.websearchEndpoint.replaceAll("{query}", encodeURIComponent(query));
    let res: Response;
    try {
      res = await this.fetchImpl(endpoint, {
        headers: { "user-agent": "Mozilla/5.0 (compatible; MatrixCore/0.1)", "accept": "application/rss+xml,application/xml,text/xml,*/*" },
        redirect: "follow",
        signal: AbortSignal.timeout(Math.min(this.webTimeoutMs, 20_000)),
      });
    } catch (err) {
      return { output: `搜索失败：${errorText(err)}`, isError: true };
    }
    if (!res.ok) return { output: `搜索失败：HTTP ${res.status} ${res.statusText}`, isError: true };
    const xml = await res.text();
    const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => {
      const block = m[1];
      const title = xmlTag(block, "title");
      const link = xmlTag(block, "link");
      const desc = xmlTag(block, "description");
      return { title, link, desc };
    }).filter((x) => x.title || x.link);
    if (items.length === 0) return { output: `没有搜索到与「${query}」相关的结果` };
    const rendered = items.slice(0, 8).map((item, i) => `${i + 1}. ${item.title}\n   ${item.link}${item.desc ? `\n   ${item.desc}` : ""}`);
    return { output: this.#limit(rendered.join("\n")) };
  }

  #todowrite(args: Record<string, any>, ctx: ToolExecutionContext): HandlerResult {
    const raw = Array.isArray(args.todos) ? args.todos : null;
    if (!raw) return { output: "todos 必须是数组", isError: true };
    const allowed = new Set(["pending", "in_progress", "completed", "cancelled"]);
    const todos = raw.map((item: any, i: number) => {
      const content = typeof item?.content === "string" ? item.content : `任务 ${i + 1}`;
      const status = allowed.has(item?.status) ? item.status : "pending";
      const entry: Record<string, unknown> = { content, status };
      if (item?.priority !== undefined) entry.priority = item.priority;
      return entry;
    });
    this.todos.set(ctx.sessionId, todos);
    if (todos.length === 0) return { output: "任务清单已清空" };
    const lines = todos.map((t, i) => `${i + 1}. [${t.status}] ${t.content}${t.priority ? ` (优先级 ${t.priority})` : ""}`);
    return { output: this.#limit(`任务清单（${todos.length} 项）：\n${lines.join("\n")}`) };
  }

  async #skillToolDescription(): Promise<string> {
    const skills = await scanSkills(this.skillDirs);
    const names = [...skills.keys()];
    return names.length
      ? `加载一个可用技能的完整说明（SKILL.md），以便按技能步骤执行任务。可用技能：${names.slice(0, 80).join("、")}`
      : "加载一个可用技能的完整说明（SKILL.md），以便按技能步骤执行任务。（当前未发现可用技能）";
  }

  async #skill(args: Record<string, any>): Promise<HandlerResult> {
    const name = typeof args.name === "string" ? args.name.trim() : "";
    const skills = await scanSkills(this.skillDirs);
    if (!name) {
      const names = [...skills.keys()];
      return { output: names.length ? `请提供 name。可用技能：${names.join("、")}` : "当前未发现可用技能", isError: names.length === 0 };
    }
    const entry = skills.get(name) ?? skills.get(name.toLowerCase());
    if (!entry) {
      const names = [...skills.keys()];
      return { output: `未找到技能 ${name}${names.length ? `；可用技能：${names.join("、")}` : ""}`, isError: true };
    }
    const body = await fs.readFile(entry.file, "utf8");
    const withoutFrontMatter = body.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
    return { output: this.#limit(`技能：${name}\n位置：${entry.file}\n\n${withoutFrontMatter}`) };
  }

  async #subagent(args: Record<string, any>, ctx: ToolExecutionContext): Promise<HandlerResult> {
    if (!this.model) return { output: "子 Agent 不可用：当前未接入模型", isError: true };
    const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
    if (!prompt) return { output: "缺少参数 prompt", isError: true };
    const description = typeof args.description === "string" ? args.description : "";
    const specs = (await this.listTools(ctx)).filter((t) => t.name !== "subagent");
    const messages: ModelMessage[] = [
      {
        role: "system",
        content: "你是 MatrixCore 派生的子 Agent。独立完成分配的子任务并在最后直接返回结论；可以调用提供的工具，但不能继续派生子 Agent。",
      },
      { role: "user", content: description ? `任务：${description}\n\n${prompt}` : prompt },
    ];
    let finalText = "";
    const maxRounds = 6;
    for (let round = 0; round < maxRounds; round++) {
      const turn = await this.#modelTurn(messages, specs, ctx);
      if (turn.toolCalls.length === 0) {
        finalText = turn.text;
        break;
      }
      messages.push({ role: "assistant", content: turn.text, toolCalls: turn.toolCalls });
      for (const call of turn.toolCalls) {
        const childCtx = { ...ctx, __matrixcoreNoSubagent: true } as unknown as ToolExecutionContext;
        const result = await this.execute(call, childCtx);
        const text = typeof result.output === "string" ? result.output : safeStringify(result.output);
        messages.push({ role: "tool", toolCallId: call.id, name: call.name, content: result.isError ? `error: ${text}` : text });
      }
      finalText = turn.text;
    }
    if (!finalText.trim()) finalText = "子 Agent 已完成，但未返回文本结论。";
    return { output: this.#limit(finalText) };
  }

  async #modelTurn(
    messages: ModelMessage[],
    tools: ToolSpec[],
    ctx: ToolExecutionContext,
  ): Promise<{ text: string; toolCalls: ToolCall[] }> {
    let text = "";
    const toolCalls: ToolCall[] = [];
    const stream = this.model!.chat({
      model: this.modelName,
      messages,
      tools: tools.length ? tools : undefined,
      signal: ctx.signal,
    });
    for await (const event of stream) {
      if (event.type === "text_delta") text += event.delta;
      else if (event.type === "tool_call") toolCalls.push(event.call);
      else if (event.type === "error") throw event.error;
    }
    return { text, toolCalls };
  }
}

export function createLocalToolPort(env: NodeJS.ProcessEnv = process.env, opts: LocalToolsOptions = {}): LocalToolPort {
  const intEnv = (key: string): number | undefined => {
    const raw = env[key];
    if (!raw) return undefined;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  };
  const workdir = opts.workdir ?? env.MATRIXCORE_TOOLS_WORKDIR ?? process.cwd();
  const skillDirs = opts.skillDirs ?? (env.MATRIXCORE_SKILL_DIRS
    ? env.MATRIXCORE_SKILL_DIRS.split(":").map((s) => s.trim()).filter(Boolean)
    : undefined);
  return new LocalToolPort({
    ...opts,
    workdir,
    modelName: opts.modelName ?? env.MATRIXCORE_MODEL_NAME,
    shellTimeoutMs: opts.shellTimeoutMs ?? intEnv("MATRIXCORE_TOOLS_SHELL_TIMEOUT_MS"),
    webTimeoutMs: opts.webTimeoutMs ?? intEnv("MATRIXCORE_TOOLS_WEB_TIMEOUT_MS"),
    maxOutputChars: opts.maxOutputChars ?? intEnv("MATRIXCORE_TOOLS_MAX_OUTPUT_CHARS"),
    skillDirs,
    websearchEndpoint: opts.websearchEndpoint ?? env.MATRIXCORE_WEBSEARCH_ENDPOINT,
  });
}

/** 组合多个 ToolPort：本地工具 + 外部能力网关；按 name 路由执行。 */
export class CompositeToolPort implements ToolPort {
  readonly ports: ToolPort[];
  readonly #owners = new Map<string, ToolPort>();

  constructor(...ports: Array<ToolPort | undefined>) {
    this.ports = ports.filter((p): p is ToolPort => !!p);
  }

  async listTools(ctx: ToolExecutionContext): Promise<ToolSpec[]> {
    const all: ToolSpec[] = [];
    for (const port of this.ports) {
      let specs: ToolSpec[] = [];
      try {
        specs = await port.listTools(ctx);
      } catch {
        continue;
      }
      for (const spec of specs) {
        this.#owners.set(spec.name, port);
        all.push(spec);
      }
    }
    return all;
  }

  async execute(call: ToolCall, ctx: ToolExecutionContext): Promise<ToolResult> {
    let owner = this.#owners.get(call.name);
    if (!owner) {
      // 没经过 listTools 时按顺序探测
      for (const port of this.ports) {
        try {
          const specs = await port.listTools(ctx);
          for (const spec of specs) this.#owners.set(spec.name, port);
        } catch { /* ignore */ }
      }
      owner = this.#owners.get(call.name);
    }
    if (!owner) return { callId: call.id, name: call.name, output: `未知工具：${call.name}`, isError: true };
    return owner.execute(call, ctx);
  }
}

export function composeToolPorts(...ports: Array<ToolPort | undefined>): ToolPort | undefined {
  const valid = ports.filter((p): p is ToolPort => !!p);
  if (valid.length === 0) return undefined;
  if (valid.length === 1) return valid[0];
  return new CompositeToolPort(...valid);
}

// ---------------------------------------------------------------------------
// 辅助函数
// ---------------------------------------------------------------------------

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function safeStringify(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function xmlTag(block: string, tag: string): string {
  const m = block.match(new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, "i"));
  if (!m) return "";
  return decodeEntities(
    m[1].replace(/^<!\[CDATA\[/, "").replace(/\]\]>$/, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(),
  );
}

function decodeEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_m, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => String.fromCodePoint(parseInt(h, 16)));
}

function stripHtml(html: string): string {
  return decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
      .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|li|tr|h[1-6]|section|article)>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n\s*\n+/g, "\n\n")
    .trim();
}

function htmlToMarkdown(html: string): string {
  let text = html
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, "");
  text = text.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, level, inner) => `\n${"#".repeat(Number(level))} ${stripHtml(inner).trim()}\n`);
  text = text.replace(/<a\s+[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href, inner) => `[${stripHtml(inner).trim()}](${href})`);
  text = text.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_m, inner) => `\n- ${stripHtml(inner).trim()}`);
  text = text.replace(/<br\s*\/?>/gi, "\n");
  text = text.replace(/<\/(p|div|tr|table|section|article|pre)>/gi, "\n");
  text = text.replace(/<[^>]+>/g, " ");
  return decodeEntities(text)
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n\s*\n+/g, "\n\n")
    .trim();
}

function defaultSkillDirs(): string[] {
  const home = os.homedir();
  return [
    path.join(home, ".matrixbot", "data", "skills"),
    path.join(home, ".config", "opencode", "skills"),
    path.join(home, ".claude", "skills"),
    path.join(home, "skills"),
  ];
}

async function scanSkills(dirs: string[]): Promise<Map<string, { file: string; description?: string }>> {
  const found = new Map<string, { file: string; description?: string }>();
  for (const dir of dirs) {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        for (const candidate of ["SKILL.md", "skill.md", "README.md"]) {
          const file = path.join(full, candidate);
          try {
            await fs.access(file);
            found.set(entry.name, { file });
            found.set(entry.name.toLowerCase(), { file });
            break;
          } catch { /* try next */ }
        }
      } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
        const name = entry.name.replace(/\.md$/i, "");
        if (!found.has(name)) found.set(name, { file: full });
      }
    }
  }
  return found;
}

function runCapture(
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const outDecoder = new StringDecoder("utf8");
    const errDecoder = new StringDecoder("utf8");
    let settled = false;
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
    }, timeoutMs);
    timer.unref?.();
    const done = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stdout += outDecoder.end();
      stderr += errDecoder.end();
      resolve({ code, stdout, stderr });
    };
    child.stdout.on("data", (d: Buffer) => { if (stdout.length < 2_000_000) stdout += outDecoder.write(d); });
    child.stderr.on("data", (d: Buffer) => { if (stderr.length < 100_000) stderr += errDecoder.write(d); });
    child.on("error", (err) => {
      stderr += errorText(err);
      done(null);
    });
    child.on("close", (code) => done(code));
  });
}

async function applyPatchText(
  patchText: string,
  resolvePath: (p: string) => string,
  displayPath: (abs: string) => string,
): Promise<string[]> {
  const lines = patchText.replace(/\r\n/g, "\n").split("\n");
  const summary: string[] = [];
  let i = 0;
  let sawBegin = false;
  const isBoundary = (line: string) =>
    /^\*\*\* (Add File|Update File|Delete File|End Patch|End of File|Begin Patch)/.test(line);

  while (i < lines.length) {
    const line = lines[i];
    if (line === "*** Begin Patch") {
      sawBegin = true;
      i++;
      continue;
    }
    if (line === "*** End Patch") break;
    if (line === "*** End of File") {
      i++;
      continue;
    }
    const add = line.match(/^\*\*\* Add File:\s*(.+)$/);
    const del = line.match(/^\*\*\* Delete File:\s*(.+)$/);
    const upd = line.match(/^\*\*\* Update File:\s*(.+)$/);
    if (!add && !del && !upd) {
      if (line.trim() && !line.startsWith("@@")) {
        throw new Error(`无法识别的补丁行（第 ${i + 1} 行）：${line.slice(0, 80)}`);
      }
      i++;
      continue;
    }
    if (add) {
      const abs = resolvePath(add[1].trim());
      i++;
      const body: string[] = [];
      while (i < lines.length && !isBoundary(lines[i])) {
        const l = lines[i];
        if (l.startsWith("+")) body.push(l.slice(1));
        else if (l === "") body.push("");
        else body.push(l);
        i++;
      }
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, body.length ? `${body.join("\n")}\n` : "", "utf8");
      summary.push(`新增 ${displayPath(abs)}`);
      continue;
    }
    if (del) {
      const abs = resolvePath(del[1].trim());
      i++;
      while (i < lines.length && !isBoundary(lines[i])) i++;
      await fs.unlink(abs);
      summary.push(`删除 ${displayPath(abs)}`);
      continue;
    }
    if (upd) {
      const abs = resolvePath(upd[1].trim());
      i++;
      let moveTo: string | undefined;
      if (i < lines.length && lines[i].startsWith("*** Move to:")) {
        moveTo = lines[i].slice("*** Move to:".length).trim();
        i++;
      }
      const hunkLines: string[] = [];
      while (i < lines.length && !isBoundary(lines[i])) {
        hunkLines.push(lines[i]);
        i++;
      }
      let contentLines = (await fs.readFile(abs, "utf8")).replace(/\r\n/g, "\n").split("\n");
      if (contentLines[contentLines.length - 1] === "") contentLines.pop();
      let idx = 0;
      let hunks = 0;
      while (idx < hunkLines.length) {
        if (!hunkLines[idx].startsWith("@@")) {
          if (hunkLines[idx].trim() === "") {
            idx++;
            continue;
          }
          throw new Error(`补丁更新段缺少 @@ 头：${hunkLines[idx].slice(0, 80)}`);
        }
        idx++;
        const oldLines: string[] = [];
        const newLines: string[] = [];
        while (idx < hunkLines.length && !hunkLines[idx].startsWith("@@")) {
          const l = hunkLines[idx];
          if (l.startsWith(" ")) {
            oldLines.push(l.slice(1));
            newLines.push(l.slice(1));
          } else if (l.startsWith("-")) {
            oldLines.push(l.slice(1));
          } else if (l.startsWith("+")) {
            newLines.push(l.slice(1));
          } else if (l === "") {
            oldLines.push("");
            newLines.push("");
          } else {
            throw new Error(`无法识别的补丁更新行：${l.slice(0, 80)}`);
          }
          idx++;
        }
        if (oldLines.length === 0) throw new Error("补丁更新段没有可定位的上下文");
        let found = -1;
        for (let start = 0; start + oldLines.length <= contentLines.length; start++) {
          let match = true;
          for (let k = 0; k < oldLines.length; k++) {
            if (contentLines[start + k] !== oldLines[k]) {
              match = false;
              break;
            }
          }
          if (match) {
            found = start;
            break;
          }
        }
        if (found < 0) throw new Error(`补丁上下文未在 ${displayPath(abs)} 中找到：${oldLines[0]?.slice(0, 60)}`);
        contentLines = [...contentLines.slice(0, found), ...newLines, ...contentLines.slice(found + oldLines.length)];
        hunks++;
      }
      if (hunks === 0 && !moveTo) throw new Error(`更新段没有任何改动：${displayPath(abs)}`);
      const nextPath = moveTo ? resolvePath(moveTo) : abs;
      await fs.mkdir(path.dirname(nextPath), { recursive: true });
      await fs.writeFile(nextPath, `${contentLines.join("\n")}\n`, "utf8");
      if (moveTo && nextPath !== abs) {
        await fs.unlink(abs);
        summary.push(`移动 ${displayPath(abs)} → ${displayPath(nextPath)}（${hunks} 处修改）`);
      } else {
        summary.push(`修改 ${displayPath(abs)}（${hunks} 处）`);
      }
      continue;
    }
  }
  if (!sawBegin && summary.length === 0) {
    throw new Error("补丁为空或缺少 *** Add File / Update File / Delete File 段");
  }
  return summary;
}
