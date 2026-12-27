import type { Channel, ContentPart, Message, Session } from "../model/types.ts";
import {
  addUsage,
  emptyUsage,
  estimateMessagesTokens,
  estimateTokens,
  type ModelMessage,
  type ModelPort,
  type ModelRequest,
  type TokenUsage,
  type ToolCall,
  type ToolSpec,
} from "../ports/model.ts";
import type { ToolExecutionContext, ToolPort, ToolResult } from "../ports/tool.ts";
import type { PromptPort, PromptSegment } from "../ports/prompt.ts";
import type { PolicyPort } from "../ports/policy.ts";
import type { ContextPort } from "../ports/context.ts";
import type { Logger } from "../lifecycle/logger.ts";
import { newId } from "../session/sessions.ts";
import { resolveLimits, type HarnessLimits } from "./limits.ts";

export interface TurnRunnerOptions {
  model: ModelPort;
  tool?: ToolPort;
  prompt?: PromptPort;
  policy?: PolicyPort;
  context?: ContextPort;
  logger?: Pick<Logger, "warn">;
  modelName?: string;
  /** Harness 边界限制；可只传需要覆盖的项 */
  limits?: Partial<HarnessLimits>;
  /** 兼容旧字段：等价于 limits.maxIterations */
  maxIterations?: number;
  /** 兼容旧字段：等价于 limits.maxToolResultChars */
  maxToolResultChars?: number;
}

export interface TurnRunInput {
  session: Session;
  agentId: string;
  channel?: Channel;
  /** 本轮入站请求自带的系统提示，拼在 PromptPort 段落之后，不写入会话历史 */
  systemPrompt?: string;
  signal?: AbortSignal;
  onDelta?: (delta: string) => void;
  onToolStart?: (call: ToolCall) => void;
  onToolFinish?: (call: ToolCall, result: ToolResult, durationMs: number) => void;
}

export interface TurnRunResult {
  text: string;
  messages: Message[];
  usage: TokenUsage;
  iterations: number;
  omittedHistoryMessages: number;
}

/** 阶段化回合循环：准入由内核队列负责，这里做拼上下文 → 调模型 → 调工具 → 收尾。 */
export class TurnRunner {
  readonly limits: HarnessLimits;
  readonly #opts: TurnRunnerOptions;
  #hooks: { beforeModel?: (req: ModelMessage[]) => void; afterTool?: (call: ToolCall, output: unknown) => void } = {};

  constructor(opts: TurnRunnerOptions) {
    this.#opts = opts;
    this.limits = resolveLimits(opts.limits, {
      ...(opts.maxIterations !== undefined ? { maxIterations: opts.maxIterations } : {}),
      ...(opts.maxToolResultChars !== undefined ? { maxToolResultChars: opts.maxToolResultChars } : {}),
    });
  }

  setHooks(hooks: { beforeModel?: (req: ModelMessage[]) => void; afterTool?: (call: ToolCall, output: unknown) => void }): void {
    this.#hooks = hooks;
  }

  async run(input: TurnRunInput): Promise<TurnRunResult> {
    const { session, agentId, channel, signal, onDelta, onToolStart, onToolFinish } = input;
    const limits = this.limits;
    const produced: Message[] = [];
    const usage = emptyUsage();
    const timeoutSignal = AbortSignal.timeout(limits.turnTimeoutMs);
    const turnSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

    // 失败/取消时把已经产生的消息附在错误上，交给内核落库，避免本轮做过的步骤全部丢失。
    const attachPartial = (err: unknown): never => {
      if (err && typeof err === "object") {
        (err as Error & { partialMessages?: Message[] }).partialMessages = produced;
      }
      throw err;
    };

    const checkTurn = () => {
      if (signal?.aborted) {
        const err = new Error("turn aborted");
        err.name = "AbortError";
        attachPartial(err);
      }
      if (timeoutSignal.aborted) {
        attachPartial(new Error(`turn timeout after ${limits.turnTimeoutMs}ms`));
      }
    };

    let promptSegments: PromptSegment[];
    try {
      promptSegments = await this.#buildPrompt({ sessionId: session.id, agentId, channel });
    } catch (err) {
      throw new Error(`prompt build failed: ${errorText(err)}`);
    }
    if (input.systemPrompt?.trim()) {
      promptSegments = [...promptSegments, { id: "request.systemPrompt", text: input.systemPrompt.trim() }];
    }

    let history = session.messages;
    let compactionSummary: string | undefined;
    let compactedOmitted = 0;
    if (this.#opts.context && session.messages.length > limits.maxHistoryMessages) {
      try {
        const compaction = await this.#opts.context.compact({
          sessionId: session.id,
          agentId,
          channel,
          messages: session.messages,
          maxMessages: limits.maxHistoryMessages,
          maxTokens: limits.maxInputTokens,
        });
        if (compaction) {
          const keep = new Set(compaction.keepMessageIds);
          const kept = session.messages.filter((m) => keep.has(m.id));
          if (kept.length > 0) {
            history = kept;
            compactionSummary = compaction.summary.trim() || undefined;
            compactedOmitted = session.messages.length - history.length;
          }
        }
      } catch (err) {
        this.#opts.logger?.warn("context compaction failed, falling back to trim", {
          sessionId: session.id,
          error: errorText(err),
        });
      }
    }

    let built = buildModelMessages(promptSegments, history, { maxHistoryMessages: limits.maxHistoryMessages });
    let messages = built.messages;
    const omittedHistoryMessages = compactedOmitted || built.omittedCount;
    if (compactionSummary) {
      let systemEnd = 0;
      while (systemEnd < messages.length && messages[systemEnd].role === "system") systemEnd++;
      messages.splice(systemEnd, 0, { role: "system", content: `较早对话摘要：\n${compactionSummary}` });
    }
    const toolCtx: ToolExecutionContext = { sessionId: session.id, agentId, channel, signal: turnSignal };

    let tools: ToolSpec[] = [];
    if (this.#opts.tool) {
      try {
        tools = await this.#opts.tool.listTools(toolCtx);
      } catch (err) {
        throw new Error(`tool list failed: ${errorText(err)}`);
      }
    }
    const toolsTokens = tools.length ? estimateTokens(JSON.stringify(tools)) : 0;

    let totalToolCalls = 0;
    let iteration = 0;
    const repeatCounts = new Map<string, number>();

    for (; iteration < limits.maxIterations; iteration++) {
      checkTurn();
      // 边界：输入 token 预算不够时先丢最老的历史组；仍超限直接中止
      messages = fitMessagesToBudget(messages, toolsTokens, limits.maxInputTokens);
      const inputTokens = estimateMessagesTokens(messages) + toolsTokens;
      if (inputTokens > limits.maxInputTokens) {
        attachPartial(new Error(`input token budget exceeded (estimated ${inputTokens} > ${limits.maxInputTokens})`));
      }
      this.#hooks.beforeModel?.(messages);

      let result: { text: string; toolCalls: ToolCall[]; usage?: TokenUsage };
      try {
        result = await this.#callModel({
          messages,
          tools,
          limits,
          turnSignal,
          timeoutSignal,
          signal,
          checkTurn,
          onDelta,
        });
      } catch (err) {
        attachPartial(err);
      }
      if (result.usage) addUsage(usage, result.usage);

      const text = result.text;
      const toolCalls = result.toolCalls;

      if (toolCalls.length === 0) {
        const assistant: Message = {
          id: newId("msg"),
          sessionId: session.id,
          role: "assistant",
          content: [{ type: "text", text }],
          createdAt: Date.now(),
        };
        produced.push(assistant);
        return { text, messages: produced, usage, iterations: iteration + 1, omittedHistoryMessages };
      }

      const assistantParts: ContentPart[] = [];
      if (text) assistantParts.push({ type: "text", text });
      for (const call of toolCalls) {
        assistantParts.push({ type: "tool_call", callId: call.id, name: call.name, args: call.arguments });
      }
      const assistant: Message = {
        id: newId("msg"),
        sessionId: session.id,
        role: "assistant",
        content: assistantParts,
        createdAt: Date.now(),
      };
      messages.push({ role: "assistant", content: text, toolCalls });

      // 重复调用与配额预判，保证顺序确定
      const signatures = toolCalls.map((call) => toolSignature(call));
      const results = await mapLimit(toolCalls, limits.maxToolParallel, async (call, index) => {
        const startedAt = Date.now();
        safeCall(() => onToolStart?.(call));
        const signature = signatures[index];
        const occurrence = (repeatCounts.get(signature) ?? 0) + 1;
        repeatCounts.set(signature, occurrence);

        let result: ToolResult;
        if (index >= limits.maxToolCallsPerRound) {
          result = errorToolResult(call, `超过单轮工具调用上限（${limits.maxToolCallsPerRound}）`);
        } else if (totalToolCalls + index >= limits.maxToolCalls) {
          result = errorToolResult(call, `超过单回合工具调用上限（${limits.maxToolCalls}）`);
        } else if (occurrence > limits.maxRepeatedToolCalls) {
          result = errorToolResult(call, `重复工具调用已拦截（${limits.maxRepeatedToolCalls} 次上限）：${call.name}`);
        } else {
          let policyDenied: ToolResult | undefined;
          if (this.#opts.policy?.authorizeTool) {
            try {
              const decision = await this.#opts.policy.authorizeTool(call, toolCtx);
              if (!decision.allow) {
                policyDenied = errorToolResult(call, `策略拒绝：${decision.reason ?? "未授权"}`);
              }
            } catch (err) {
              policyDenied = errorToolResult(call, `策略检查失败：${errorText(err)}`);
            }
          }
          if (policyDenied) {
            result = policyDenied;
          } else if (!this.#opts.tool) {
            result = errorToolResult(call, `工具服务未接入：${call.name}`);
          } else {
            result = await executeToolWithTimeout(this.#opts.tool, call, toolCtx, limits.toolTimeoutMs, turnSignal);
          }
        }
        const durationMs = Date.now() - startedAt;
        safeCall(() => onToolFinish?.(call, result, durationMs));
        return result;
      });
      totalToolCalls += toolCalls.length;
      checkTurn();
      // 工具全部执行完再写入 produced，避免失败时留下没有对应 tool_result 的 assistant tool_call
      produced.push(assistant);

      for (let i = 0; i < toolCalls.length; i++) {
        const call = toolCalls[i];
        const result = results[i];
        this.#hooks.afterTool?.(call, result.output);
        const outputText = truncateText(stringifyOutput(result.output), limits.maxToolResultChars);
        const toolMessage: Message = {
          id: newId("msg"),
          sessionId: session.id,
          role: "tool",
          content: [{
            type: "tool_result",
            callId: call.id,
            name: call.name,
            output: result.isError ? outputText : truncateText(stringifyOutput(result.output), limits.maxToolResultChars),
            isError: result.isError,
          }],
          createdAt: Date.now(),
        };
        produced.push(toolMessage);
        messages.push({
          role: "tool",
          content: result.isError ? `error: ${outputText}` : outputText,
          toolCallId: call.id,
          name: call.name,
        });
      }
    }

    // 达到模型调用轮数上限：不再提供工具，追加一次收尾请求让模型基于已有进展给出结论，
    // 避免直接抛错把整轮已执行的步骤和上下文全部丢掉。
    const fallbackText = `已达到单回合最大模型调用次数（${limits.maxIterations}），本轮已停止继续调用工具；已执行的步骤已保留。`;
    let wrapText = "";
    let iterations = limits.maxIterations;
    try {
      messages.push({
        role: "system",
        content: `已达到单回合最大模型调用次数（${limits.maxIterations}）。不要再调用工具，请基于已完成的步骤直接给出结论；如果任务未完成，说明已经完成什么、还差什么。`,
      });
      const wrap = await this.#callModel({
        messages,
        tools: [],
        limits,
        turnSignal,
        timeoutSignal,
        signal,
        checkTurn,
        onDelta,
      });
      if (wrap.usage) addUsage(usage, wrap.usage);
      wrapText = wrap.text.trim() || fallbackText;
      iterations = limits.maxIterations + 1;
    } catch (err) {
      if (signal?.aborted || timeoutSignal.aborted) attachPartial(err);
      const reason = errorText(err);
      this.#opts.logger?.warn("wrap-up after max iterations failed", { sessionId: session.id, error: reason });
      wrapText = `${fallbackText}（收尾总结失败：${reason}）`;
    }
    const finalAssistant: Message = {
      id: newId("msg"),
      sessionId: session.id,
      role: "assistant",
      content: [{ type: "text", text: wrapText }],
      createdAt: Date.now(),
    };
    produced.push(finalAssistant);
    return { text: wrapText, messages: produced, usage, iterations, omittedHistoryMessages };
  }

  async #callModel(input: {
    messages: ModelMessage[];
    tools: ToolSpec[];
    limits: HarnessLimits;
    turnSignal: AbortSignal;
    timeoutSignal: AbortSignal;
    signal?: AbortSignal;
    checkTurn: () => void;
    onDelta?: (delta: string) => void;
  }): Promise<{ text: string; toolCalls: ToolCall[]; usage?: TokenUsage }> {
    const { messages, tools, limits, turnSignal, timeoutSignal, signal, checkTurn, onDelta } = input;
    const maxAttempts = 1 + limits.maxModelRetries;
    let lastError: Error | undefined;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt > 0) {
        await sleep(Math.min(limits.modelRetryDelayMs * 2 ** (attempt - 1), 10_000), turnSignal);
        checkTurn();
      }
      let text = "";
      let toolCalls: ToolCall[] = [];
      let usage: TokenUsage | undefined;
      let failed: Error | undefined;
      const request: ModelRequest = {
        model: this.#opts.modelName,
        messages,
        tools: tools.length ? tools : undefined,
        maxOutputTokens: limits.maxOutputTokens,
        signal: turnSignal,
      };
      try {
        for await (const event of this.#opts.model.chat(request)) {
          if (signal?.aborted || timeoutSignal.aborted) break;
          if (event.type === "text_delta") {
            text += event.delta;
            if (text.length > limits.maxOutputChars) {
              throw new OutputLimitError(`model output exceeded ${limits.maxOutputChars} chars`);
            }
            onDelta?.(event.delta);
          } else if (event.type === "tool_call") {
            toolCalls.push(event.call);
          } else if (event.type === "usage") {
            usage = addUsage(usage ?? emptyUsage(), event.usage);
          } else if (event.type === "error") {
            failed = event.error;
            break;
          }
        }
      } catch (err) {
        if (err instanceof OutputLimitError) throw err;
        if (signal?.aborted) {
          const abortErr = new Error("turn aborted");
          abortErr.name = "AbortError";
          throw abortErr;
        }
        if (timeoutSignal.aborted) throw new Error(`turn timeout after ${limits.turnTimeoutMs}ms`);
        failed = err instanceof Error ? err : new Error(String(err));
      }
      checkTurn();

      if (failed) {
        lastError = failed;
        const canRetry = text.length === 0 && attempt < maxAttempts - 1 && isRetryableModelError(failed);
        if (!canRetry) throw failed;
        continue;
      }
      return { text, toolCalls, usage };
    }
    throw lastError ?? new Error("model call failed");
  }

  async #buildPrompt(ctx: { sessionId: string; agentId: string; channel?: Channel }): Promise<PromptSegment[]> {
    if (!this.#opts.prompt) return [];
    const segments = await this.#opts.prompt.build(ctx);
    return [...segments].sort((a, b) => {
      const pa = a.priority ?? 100;
      const pb = b.priority ?? 100;
      if (pa !== pb) return pa - pb;
      // 同优先级时静态段在前、动态段在后，便于网关复用前缀缓存
      return Number(a.dynamic ?? false) - Number(b.dynamic ?? false);
    });
  }
}

export interface BuildMessagesOptions {
  maxHistoryMessages?: number;
}

export function buildModelMessages(
  segments: PromptSegment[],
  history: Message[],
  options?: BuildMessagesOptions,
): { messages: ModelMessage[]; omittedCount: number } {
  const out: ModelMessage[] = [];
  const systemText = segments.map((s) => s.text.trim()).filter(Boolean).join("\n\n");
  if (systemText) out.push({ role: "system", content: systemText });

  const maxMessages = options?.maxHistoryMessages ?? 0;
  let selected = history;
  let omittedCount = 0;
  if (maxMessages > 0 && history.length > maxMessages) {
    const groups = groupByUserTurn(history);
    const kept: Message[][] = [];
    let count = 0;
    for (let i = groups.length - 1; i >= 0; i--) {
      const group = groups[i];
      if (kept.length > 0 && count + group.length > maxMessages) break;
      kept.unshift(group);
      count += group.length;
    }
    const keptSet = new Set(kept.flat());
    selected = history.filter((m) => keptSet.has(m));
    omittedCount = history.length - selected.length;
    if (omittedCount > 0) {
      out.push({ role: "system", content: `注：较早的 ${omittedCount} 条历史消息已省略。` });
    }
  }

  for (const message of selected) {
    if (message.role === "user") {
      out.push({ role: "user", content: textOf(message) });
    } else if (message.role === "assistant") {
      const toolCalls: ToolCall[] = message.content
        .filter((p): p is Extract<ContentPart, { type: "tool_call" }> => p.type === "tool_call")
        .map((p) => ({ id: p.callId, name: p.name, arguments: p.args }));
      out.push({ role: "assistant", content: textOf(message), ...(toolCalls.length ? { toolCalls } : {}) });
    } else if (message.role === "tool") {
      for (const part of message.content) {
        if (part.type !== "tool_result") continue;
        out.push({
          role: "tool",
          content: typeof part.output === "string" ? part.output : JSON.stringify(part.output ?? ""),
          toolCallId: part.callId,
          name: part.name,
        });
      }
    } else if (message.role === "system") {
      out.push({ role: "system", content: textOf(message) });
    }
  }
  return { messages: out, omittedCount };
}

/** 在 token 预算内保留系统段、最近用户消息及当前回合，丢弃最老的历史组。 */
export function fitMessagesToBudget(messages: ModelMessage[], toolsTokens: number, maxInputTokens: number): ModelMessage[] {
  const out = messages.slice();
  const total = () => estimateMessagesTokens(out) + toolsTokens;
  if (total() <= maxInputTokens) return out;

  let prefixEnd = 0;
  while (prefixEnd < out.length && out[prefixEnd].role === "system") prefixEnd++;

  while (total() > maxInputTokens) {
    let lastUser = -1;
    for (let i = out.length - 1; i >= 0; i--) {
      if (out[i].role === "user") {
        lastUser = i;
        break;
      }
    }
    if (lastUser < prefixEnd || prefixEnd >= lastUser) break;
    // 删除最老的一个历史组（到下一个 user 之前）
    let end = prefixEnd + 1;
    while (end < lastUser && out[end].role !== "user") end++;
    out.splice(prefixEnd, end - prefixEnd);
  }

  if (total() <= maxInputTokens) return out;

  // 单回合里工具调用很多时，历史已经删无可删：从最老的开始逐级截断工具输出，
  // 只改 tool 消息正文、保留 tool_call 配对，避免 Provider 因孤立 tool 消息拒绝请求。
  const toolIndexes = out
    .map((message, index) => (index >= prefixEnd && message.role === "tool" ? index : -1))
    .filter((index) => index >= 0);
  for (const cap of [4000, 2000, 1000, 500, 200]) {
    for (const index of toolIndexes) {
      const message = out[index];
      if (message.content.length <= cap) continue;
      out[index] = { ...message, content: clipForBudget(message.content, cap) };
      if (total() <= maxInputTokens) return out;
    }
  }

  // 最后兜底：截断当前回合里的普通文本消息；不碰带 toolCalls 的助手消息，免得参数 JSON 被截断。
  let lastUser = -1;
  for (let i = out.length - 1; i >= 0; i--) {
    if (out[i].role === "user") {
      lastUser = i;
      break;
    }
  }
  for (const cap of [4000, 1000, 200]) {
    for (let i = prefixEnd; i < out.length; i++) {
      const message = out[i];
      if (i === lastUser || message.role === "system" || message.role === "tool" || message.toolCalls?.length) continue;
      if (message.content.length <= cap) continue;
      out[i] = { ...message, content: clipForBudget(message.content, cap) };
      if (total() <= maxInputTokens) return out;
    }
  }
  return out;
}

/** 按预算截断正文：保留开头和结尾，中间标注已截断。 */
function clipForBudget(text: string, maxChars: number): string {
  const marker = "\n…（已按上下文预算截断）…\n";
  if (text.length <= maxChars) return text;
  const keep = Math.max(40, maxChars - marker.length);
  const head = Math.ceil(keep * 0.7);
  const tail = keep - head;
  return text.slice(0, head) + marker + (tail > 0 ? text.slice(text.length - tail) : "");
}

function groupByUserTurn(history: Message[]): Message[][] {
  const groups: Message[][] = [];
  for (const message of history) {
    if (groups.length === 0 || message.role === "user" || message.role === "system") {
      groups.push([message]);
    } else {
      groups[groups.length - 1].push(message);
    }
  }
  return groups;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const concurrency = Math.max(1, Math.min(limit, items.length));
  const workers = Array.from({ length: concurrency }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

async function executeToolWithTimeout(
  tool: ToolPort,
  call: ToolCall,
  ctx: ToolExecutionContext,
  timeoutMs: number,
  turnSignal: AbortSignal,
): Promise<ToolResult> {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const callSignal = AbortSignal.any([turnSignal, timeoutSignal]);
  const toolCtx: ToolExecutionContext = { ...ctx, signal: callSignal };

  const toolPromise = Promise.resolve()
    .then(() => tool.execute(call, toolCtx))
    .then(
      (result) => ({ kind: "result" as const, result }),
      (err) => ({ kind: "result" as const, result: errorToolResult(call, errorText(err)) }),
    );

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const timeoutPromise = new Promise<{ kind: "error"; result: ToolResult }>((resolve) => {
    timer = setTimeout(() => resolve({ kind: "error", result: errorToolResult(call, `工具执行超时（${timeoutMs}ms）`) }), timeoutMs);
  });
  const abortPromise = new Promise<{ kind: "error"; result: ToolResult }>((resolve) => {
    onAbort = () => resolve({ kind: "error", result: errorToolResult(call, `工具执行已取消：${call.name}`) });
    if (turnSignal.aborted) onAbort();
    else turnSignal.addEventListener("abort", onAbort, { once: true });
  });

  try {
    const raced = await Promise.race([toolPromise, timeoutPromise, abortPromise]);
    return raced.result;
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) turnSignal.removeEventListener("abort", onAbort);
  }
}

function safeCall(fn: () => void): void {
  try {
    fn();
  } catch {
    // 进度回调失败不影响回合
  }
}

function errorToolResult(call: ToolCall, message: string): ToolResult {
  return { callId: call.id, name: call.name, output: message, isError: true };
}

function toolSignature(call: ToolCall): string {
  let args = "";
  try {
    args = JSON.stringify(call.arguments ?? {});
  } catch {
    args = String(call.arguments);
  }
  return `${call.name}:${args}`;
}

function isRetryableModelError(err: Error): boolean {
  if (err.name === "AbortError" || err.name === "OutputLimitError") return false;
  const flagged = (err as Error & { retryable?: boolean }).retryable;
  if (typeof flagged === "boolean") return flagged;
  return /timeout|timed out|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|fetch failed|socket hang up|HTTP 5\d\d|HTTP 429/i.test(err.message);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      const err = new Error("turn aborted");
      err.name = "AbortError";
      reject(err);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error("turn aborted");
      err.name = "AbortError";
      reject(err);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

class OutputLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OutputLimitError";
  }
}

function textOf(message: Message): string {
  return message.content
    .filter((p): p is Extract<ContentPart, { type: "text" }> => p.type === "text")
    .map((p) => p.text)
    .join("\n");
}

function stringifyOutput(output: unknown): string {
  if (typeof output === "string") return output;
  try {
    return JSON.stringify(output ?? "");
  } catch {
    return String(output);
  }
}

function truncateText(text: string, max: number): string {
  if (text.length <= max) return text;
  const marker = `\n…（中间已截断，共 ${text.length} 字符）\n`;
  if (marker.length >= max) return text.slice(0, max);
  const keep = max - marker.length;
  const head = Math.ceil(keep * 0.6);
  const tail = keep - head;
  return text.slice(0, head) + marker + (tail > 0 ? text.slice(text.length - tail) : "");
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
