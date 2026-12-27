import type { Channel, ContentPart, Message } from "../../../../kernel/src/model/types.ts";
import type { ContextCompaction, ContextCompactionInput, ContextPort } from "../../../../kernel/src/ports/context.ts";
import { estimateTokens, type ModelMessage, type ModelPort } from "../../../../kernel/src/ports/model.ts";

/**
 * 摘要压缩中间件：只负责在长会话里决定保留哪些消息、如何概括更早历史；
 * 内核只负责调用并保留硬裁剪边界。未提供模型时只做零成本抽取式摘要。
 */

export class ExtractiveContextSummarizer implements ContextPort {
  compact(input: ContextCompactionInput): ContextCompaction | undefined {
    const selected = selectKeepMessages(input.messages, input.maxMessages, {
      keepTokens: input.keepTokens,
      allowSplitTurn: input.allowSplitTurn,
    });
    if (!selected.keep.length) return undefined;
    const keepIds = new Set(selected.keep.map((m) => m.id));
    const older = input.messages.filter((m) => !keepIds.has(m.id));
    if (!older.length) return undefined;
    return {
      summary: summarizeExtractively(older, summaryTokenBudget(input.maxTokens)),
      keepMessageIds: selected.keep.map((m) => m.id),
    };
  }
}

export class LlmContextSummarizer implements ContextPort {
  #model: ModelPort;
  #maxOutputTokens: number;
  #fallback: ExtractiveContextSummarizer;

  constructor(opts: { model: ModelPort; maxOutputTokens?: number }) {
    this.#model = opts.model;
    this.#maxOutputTokens = opts.maxOutputTokens ?? 512;
    this.#fallback = new ExtractiveContextSummarizer();
  }

  async compact(input: ContextCompactionInput): Promise<ContextCompaction | undefined> {
    const selected = selectKeepMessages(input.messages, input.maxMessages, {
      keepTokens: input.keepTokens,
      allowSplitTurn: input.allowSplitTurn,
    });
    if (!selected.keep.length) return undefined;
    const keepIds = new Set(selected.keep.map((m) => m.id));
    const older = input.messages.filter((m) => !keepIds.has(m.id));
    if (!older.length) return undefined;

    const transcript = renderTranscript(older, Math.min(8000, Math.max(1000, input.maxTokens * 2)));
    const messages: ModelMessage[] = [
      {
        role: "system",
        content:
          "你是对话历史压缩器。把较早的对话压缩成简洁中文要点，保留用户目标、关键事实与数据、已完成操作、未解决问题。只输出摘要，不要编造。",
      },
      { role: "user", content: transcript },
    ];
    let text = "";
    try {
      for await (const event of this.#model.chat({
        messages,
        maxOutputTokens: this.#maxOutputTokens,
        signal: AbortSignal.timeout(20_000),
      })) {
        if (event.type === "text_delta") text += event.delta;
        else if (event.type === "error") throw event.error;
      }
    } catch {
      text = "";
    }
    const summary = text.trim() || summarizeExtractively(older, summaryTokenBudget(input.maxTokens));
    return { summary, keepMessageIds: input.messages.filter((m) => keepIds.has(m.id)).map((m) => m.id) };
  }
}

export interface SelectKeepOptions {
  /** 目标保留最近消息的 token 预算；未设置时沿用仅按条数保留的旧行为 */
  keepTokens?: number;
  /** 最后一个回合超出预算时，允许丢弃该回合较早步骤但保留用户消息与最近步骤 */
  allowSplitTurn?: boolean;
}

/** 从尾部按用户回合整组选择保留消息，至少保留最后一组；设置 keepTokens 时按 token 预算选择并支持回合内切分。 */
export function selectKeepMessages(messages: Message[], maxMessages: number, opts: SelectKeepOptions = {}): { keep: Message[]; older: Message[] } {
  if (opts.keepTokens === undefined) {
    if (messages.length <= maxMessages) return { keep: messages, older: [] };
    const groups = groupByUserTurn(messages);
    const keepGroups: Message[][] = [];
    let count = 0;
    for (let i = groups.length - 1; i >= 0; i--) {
      const group = groups[i];
      if (keepGroups.length > 0 && count + group.length > maxMessages) break;
      keepGroups.unshift(group);
      count += group.length;
    }
    const keep = keepGroups.flat();
    const keepIds = new Set(keep.map((m) => m.id));
    return { keep, older: messages.filter((m) => !keepIds.has(m.id)) };
  }

  const keepTokens = Math.max(1, Math.floor(opts.keepTokens));
  const groups = groupByUserTurn(messages);
  const keepGroups: Message[][] = [];
  let tokens = 0;
  let count = 0;
  for (let i = groups.length - 1; i >= 0; i--) {
    const group = groups[i];
    const groupTokens = messagesTokens(group);
    const isFirstKept = keepGroups.length === 0;
    if (!isFirstKept && (count + group.length > maxMessages || tokens + groupTokens > keepTokens)) break;
    keepGroups.unshift(group);
    tokens += groupTokens;
    count += group.length;
  }
  let keep = keepGroups.flat();
  const lastGroup = groups[groups.length - 1];
  if (
    opts.allowSplitTurn
    && lastGroup
    && keepGroups.length === 1
    && (messagesTokens(lastGroup) > keepTokens || lastGroup.length > maxMessages)
  ) {
    keep = splitTurnGroup(lastGroup, keepTokens, maxMessages);
  }
  const keepIds = new Set(keep.map((m) => m.id));
  return { keep, older: messages.filter((m) => !keepIds.has(m.id)) };
}

function groupByUserTurn(messages: Message[]): Message[][] {
  const groups: Message[][] = [];
  for (const message of messages) {
    if (groups.length === 0 || message.role === "user" || message.role === "system") groups.push([message]);
    else groups[groups.length - 1].push(message);
  }
  return groups;
}

/** 在最后一个用户回合内按「用户消息 + 完整助手/工具步骤」切分，保留最近步骤，避免留下孤立 tool 消息。 */
function splitTurnGroup(group: Message[], keepTokens: number, maxMessages: number): Message[] {
  const prefix: Message[] = [];
  let i = 0;
  while (i < group.length && (group[i].role === "user" || group[i].role === "system")) {
    prefix.push(group[i]);
    i++;
  }
  const chunks: Message[][] = [];
  let current: Message[] = [];
  for (; i < group.length; i++) {
    const message = group[i];
    if (message.role === "assistant") {
      if (current.length) chunks.push(current);
      current = [message];
    } else {
      current.push(message);
    }
  }
  if (current.length) chunks.push(current);
  if (chunks.length === 0) return prefix;

  const keptChunks: Message[][] = [];
  let tokens = messagesTokens(prefix);
  let count = prefix.length;
  for (let c = chunks.length - 1; c >= 0; c--) {
    const chunk = chunks[c];
    const chunkTokens = messagesTokens(chunk);
    const mustKeepLast = keptChunks.length === 0 && c === chunks.length - 1;
    if (!mustKeepLast && (tokens + chunkTokens > keepTokens || count + chunk.length > maxMessages)) break;
    keptChunks.unshift(chunk);
    tokens += chunkTokens;
    count += chunk.length;
  }
  return [...prefix, ...keptChunks.flat()];
}

function messagesTokens(messages: Message[]): number {
  let total = 0;
  for (const message of messages) total += messageTokens(message);
  return total;
}

function messageTokens(message: Message): number {
  let total = 4;
  for (const part of message.content) {
    if (part.type === "text") {
      total += estimateTokens(part.text);
    } else if (part.type === "tool_call") {
      total += estimateTokens(JSON.stringify({ name: part.name, args: part.args }));
    } else if (part.type === "tool_result") {
      const output = typeof part.output === "string" ? part.output : JSON.stringify(part.output ?? "");
      total += estimateTokens(part.name + output);
    }
  }
  return total;
}

function summaryTokenBudget(maxTokens: number): number {
  return Math.min(2000, Math.max(256, Math.floor(maxTokens * 0.1)));
}

function summarizeExtractively(older: Message[], maxTokens: number): string {
  const maxChars = Math.max(400, Math.floor(maxTokens * 2));
  const lines: string[] = [];
  const toolCounts = new Map<string, number>();
  for (const message of older) {
    if (message.role === "user") {
      const text = textOf(message).replace(/\s+/g, " ").trim();
      if (text) lines.push(`用户：${clip(text, 160)}`);
    } else if (message.role === "assistant") {
      const calls = message.content.filter((p): p is Extract<ContentPart, { type: "tool_call" }> => p.type === "tool_call");
      for (const call of calls) {
        toolCounts.set(call.name, (toolCounts.get(call.name) ?? 0) + 1);
        let args = "";
        try {
          args = JSON.stringify(call.args ?? {});
        } catch {
          args = String(call.args);
        }
        lines.push(`工具调用 ${call.name}(${clip(args.replace(/\s+/g, " "), 120)})`);
      }
      const text = textOf(message).replace(/\s+/g, " ").trim();
      if (text) lines.push(`助手：${clip(text, 160)}`);
    } else if (message.role === "tool") {
      for (const part of message.content) {
        if (part.type !== "tool_result") continue;
        const output = typeof part.output === "string" ? part.output : JSON.stringify(part.output ?? "");
        if (part.isError) {
          lines.push(`工具 ${part.name} 失败：${clip(output.replace(/\s+/g, " "), 120)}`);
        } else {
          lines.push(`工具 ${part.name} 结果：${clip(output.replace(/\s+/g, " "), 120)}`);
        }
      }
    }
  }
  // 较早内容太多时优先保留首尾，避免摘要本身撑爆预算
  const header = `较早对话共 ${older.length} 条消息`;
  const toolSummary = toolCounts.size
    ? `；工具调用统计：${[...toolCounts.entries()].map(([name, n]) => `${name}×${n}`).join("、")}`
    : "";
  const body = lines.join("\n");
  const budget = Math.max(120, maxChars - header.length - toolSummary.length - 8);
  const clipped = clipMiddle(body, budget);
  return `${header}${toolSummary}。\n${clipped}`.trim();
}

function renderTranscript(older: Message[], maxChars: number): string {
  const parts: string[] = [];
  for (const message of older) {
    if (message.role === "user") parts.push(`【用户】${textOf(message)}`);
    else if (message.role === "assistant") {
      const calls = message.content.filter((p): p is Extract<ContentPart, { type: "tool_call" }> => p.type === "tool_call");
      const callText = calls.length ? `\n[调用工具：${calls.map((c) => c.name).join("、")}]` : "";
      parts.push(`【助手】${textOf(message)}${callText}`);
    } else if (message.role === "tool") {
      for (const part of message.content) {
        if (part.type !== "tool_result") continue;
        const output = typeof part.output === "string" ? part.output : JSON.stringify(part.output ?? "");
        parts.push(`【工具 ${part.name}】${part.isError ? "错误：" : ""}${clip(output.replace(/\s+/g, " "), 300)}`);
      }
    } else if (message.role === "system") {
      parts.push(`【系统】${textOf(message)}`);
    }
  }
  return clipMiddle(parts.join("\n"), maxChars);
}

function textOf(message: Message): string {
  return message.content
    .filter((p): p is Extract<ContentPart, { type: "text" }> => p.type === "text")
    .map((p) => p.text)
    .join("\n");
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max) + "…";
}

function clipMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const marker = "\n…（中间省略）…\n";
  if (marker.length >= max) return text.slice(0, max);
  const keep = max - marker.length;
  const head = Math.ceil(keep * 0.6);
  const tail = keep - head;
  return text.slice(0, head) + marker + (tail > 0 ? text.slice(text.length - tail) : "");
}

export type ContextSummaryMode = "off" | "extractive" | "llm";

export function createContextPort(
  env: NodeJS.ProcessEnv = process.env,
  model?: ModelPort,
): ContextPort | undefined {
  const mode = (env.MATRIXCORE_CONTEXT_SUMMARY ?? "extractive").toLowerCase();
  if (mode === "off" || mode === "none" || mode === "0" || mode === "false") return undefined;
  if (mode === "llm" && model) return new LlmContextSummarizer({ model });
  return new ExtractiveContextSummarizer();
}

export type { Channel };
