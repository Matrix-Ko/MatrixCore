import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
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
  /** 工具完整输出落盘目录，默认 ~/.matrixcore/tool-outputs */
  toolOutputDir?: string;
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
  onReasoning?: (delta: string) => void;
  onToolStart?: (call: ToolCall) => void;
  onToolFinish?: (call: ToolCall, result: ToolResult, durationMs: number) => void;
}

export interface TurnRunResult {
  text: string;
  messages: Message[];
  usage: TokenUsage;
  iterations: number;
  omittedHistoryMessages: number;
  /** 本轮累计的思考内容（所有模型调用的 reasoning） */
  reasoning: string;
  /** 最后一次模型调用返回的 stopReason（如 stop / length / tool_calls） */
  stopReason?: string;
}

type StopReason = "maxIterations" | "noProgress" | "timeout";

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
    const { session, agentId, channel, signal, onDelta, onReasoning, onToolStart, onToolFinish } = input;
    const limits = this.limits;
    const produced: Message[] = [];
    const usage = emptyUsage();
    let turnReasoning = "";
    const reasoningCb = (delta: string) => {
      turnReasoning += delta;
      onReasoning?.(delta);
    };
    const hardTimeoutSignal = AbortSignal.timeout(limits.turnTimeoutMs);
    const reserveMs = limits.wrapUpReserveMs;
    const softTimeoutSignal = reserveMs > 0
      ? AbortSignal.timeout(Math.max(1, limits.turnTimeoutMs - reserveMs))
      : undefined;
    const hardTurnSignal = signal ? AbortSignal.any([signal, hardTimeoutSignal]) : hardTimeoutSignal;
    const loopSignal = softTimeoutSignal ? AbortSignal.any([hardTurnSignal, softTimeoutSignal]) : hardTurnSignal;
    const toolOutputDir = this.#opts.toolOutputDir ?? join(homedir(), ".matrixcore", "tool-outputs");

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
      if (hardTimeoutSignal.aborted) {
        attachPartial(new Error(`turn timeout after ${limits.turnTimeoutMs}ms`));
      }
    };

    const softExpired = () => !!softTimeoutSignal?.aborted && !hardTimeoutSignal.aborted && !signal?.aborted;

    let promptSegments: PromptSegment[];
    try {
      promptSegments = await this.#buildPrompt({ sessionId: session.id, agentId, channel });
    } catch (err) {
      throw new Error(`prompt build failed: ${errorText(err)}`);
    }
    if (input.systemPrompt?.trim()) {
      promptSegments = [...promptSegments, { id: "request.systemPrompt", text: input.systemPrompt.trim() }];
    }

    const context = this.#opts.context;
    const logger = this.#opts.logger;
    const thresholdTokens = Math.max(1, Math.floor((limits.maxInputTokens * limits.compactThresholdPercent) / 100));
    const summaryMaxChars = Math.max(200, Math.min(4000, Math.floor(limits.compactKeepTokens / 2)));

    // 模型可见历史（含本轮已产生的步骤）与落库的 produced 分开维护：压缩只影响模型上下文。
    let historyMessages: Message[] = session.messages.slice();
    let compactionSummary: string | undefined;
    let trimNotice: string | undefined;
    let trimmedCount = 0;

    const rebuildMessages = (): ModelMessage[] => {
      const built = buildModelMessages(promptSegments, historyMessages, { maxHistoryMessages: limits.maxHistoryMessages });
      const out = built.messages;
      const notes: ModelMessage[] = [];
      if (trimNotice) notes.push({ role: "system", content: trimNotice });
      if (compactionSummary) notes.push({ role: "system", content: `较早对话摘要：\n${compactionSummary}` });
      if (notes.length) {
        let systemEnd = 0;
        while (systemEnd < out.length && out[systemEnd].role === "system") systemEnd++;
        out.splice(systemEnd, 0, ...notes);
      }
      return out;
    };

    const runCompaction = async (
      reason: "messages" | "tokens" | "overflow",
      keepTokensOverride?: number,
    ): Promise<boolean> => {
      if (!context) return false;
      try {
        const compaction = await context.compact({
          sessionId: session.id,
          agentId,
          channel,
          messages: historyMessages,
          maxMessages: limits.maxHistoryMessages,
          maxTokens: limits.maxInputTokens,
          reason,
          ...(reason === "messages"
            ? {}
            : { keepTokens: keepTokensOverride ?? limits.compactKeepTokens, allowSplitTurn: true }),
        });
        if (!compaction) return false;
        const keep = new Set(compaction.keepMessageIds);
        const kept = historyMessages.filter((m) => keep.has(m.id));
        if (kept.length === 0) return false;
        const summaryText = compaction.summary.trim();
        const changed = kept.length < historyMessages.length || (!!summaryText && summaryText !== compactionSummary);
        if (!changed) return false;
        historyMessages = kept;
        if (summaryText) compactionSummary = mergeSummaries(compactionSummary, summaryText, summaryMaxChars);
        return true;
      } catch (err) {
        logger?.warn("context compaction failed, falling back to trim", {
          sessionId: session.id,
          error: errorText(err),
        });
        return false;
      }
    };

    const dropOldestHistoryGroups = (targetTokens: number): number => {
      let removed = 0;
      while (estimateMessagesTokens(rebuildMessages()) + toolsTokens > targetTokens) {
        const groups = groupByUserTurn(historyMessages);
        if (groups.length > 1) {
          const first = groups[0];
          const firstIds = new Set(first.map((m) => m.id));
          historyMessages = historyMessages.filter((m) => !firstIds.has(m.id));
          removed += first.length;
          continue;
        }
        // 只剩最后一个用户回合（单回合工具步骤很多）：按「助手 + 其后工具结果」整块丢弃最老步骤，
        // 保留用户消息和最近步骤，避免退回到逐级截断工具输出导致模型反复重读。
        let start = 0;
        while (start < historyMessages.length && historyMessages[start].role !== "assistant") start++;
        const chunks: Array<{ start: number; end: number }> = [];
        for (let i = start; i < historyMessages.length; i++) {
          if (historyMessages[i].role === "assistant") chunks.push({ start: i, end: i + 1 });
          else if (chunks.length > 0) chunks[chunks.length - 1].end = i + 1;
        }
        if (chunks.length <= 1) break;
        const firstChunk = chunks[0];
        historyMessages = [
          ...historyMessages.slice(0, firstChunk.start),
          ...historyMessages.slice(firstChunk.end),
        ];
        removed += firstChunk.end - firstChunk.start;
      }
      return removed;
    };

    const applyFallbackTrim = (targetTokens: number): boolean => {
      const dropped = dropOldestHistoryGroups(targetTokens);
      if (dropped <= 0) return false;
      trimmedCount += dropped;
      trimNotice = `注：较早的 ${trimmedCount} 条历史消息已因上下文压缩省略。`;
      return true;
    };

    const prepareMessages = async (mode?: "overflow"): Promise<ModelMessage[]> => {
      if (context && historyMessages.length > limits.maxHistoryMessages) {
        await runCompaction("messages");
      }
      let messages = rebuildMessages();
      let tokens = estimateMessagesTokens(messages) + toolsTokens;
      let attempts = 0;
      if (mode === "overflow") {
        const currentTokens = estimateMessagesTokens(rebuildMessages()) + toolsTokens;
        const keep = Math.max(
          200,
          Math.min(Math.floor(currentTokens * 0.5), Math.floor(limits.compactKeepTokens * 0.5)),
        );
        let compacted = await runCompaction("overflow", keep);
        if (!compacted) compacted = applyFallbackTrim(keep);
        if (compacted) {
          messages = rebuildMessages();
          tokens = estimateMessagesTokens(messages) + toolsTokens;
        }
        attempts = 1;
      }
      while (tokens > thresholdTokens && attempts < 4) {
        attempts++;
        let compacted = await runCompaction("tokens", limits.compactKeepTokens);
        if (!compacted) compacted = applyFallbackTrim(thresholdTokens);
        if (!compacted) break;
        messages = rebuildMessages();
        tokens = estimateMessagesTokens(messages) + toolsTokens;
      }
      return messages;
    };

    const omittedHistoryMessages = () => {
      const present = new Set(historyMessages.map((m) => m.id));
      const compactedOut = session.messages.filter((m) => !present.has(m.id)).length;
      const built = buildModelMessages(promptSegments, historyMessages, { maxHistoryMessages: limits.maxHistoryMessages });
      return compactedOut + built.omittedCount;
    };

    const toolCtx: ToolExecutionContext = { sessionId: session.id, agentId, channel, signal: loopSignal };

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
    let overflowRetries = 0;
    let noProgressStreak = 0;
    let stopReason: StopReason | undefined;
    let lastModelStopReason: string | undefined;
    const repeatCounts = new Map<string, number>();
    const seenProgressKeys = new Set<string>();

    while (iteration < limits.maxIterations) {
      checkTurn();
      if (softExpired()) {
        stopReason = "timeout";
        break;
      }
      iteration++;

      let messages = await prepareMessages();
      messages = fitMessagesToBudget(messages, toolsTokens, limits.maxInputTokens);
      let inputTokens = estimateMessagesTokens(messages) + toolsTokens;
      if (inputTokens > limits.maxInputTokens) {
        attachPartial(new Error(`input token budget exceeded (estimated ${inputTokens} > ${limits.maxInputTokens})`));
      }
      this.#hooks.beforeModel?.(messages);

      let result: { text: string; toolCalls: ToolCall[]; usage?: TokenUsage; reasoning: string; stopReason?: string } | undefined;
      let emptyFinalRetries = 0;
      let continuations = 0;
      let outputTokens = limits.maxOutputTokens;
      let carriedText = "";
      let carriedReasoning = "";
      while (true) {
        try {
          result = await this.#callModel({
            messages,
            tools,
            limits,
            maxOutputTokens: outputTokens,
            turnSignal: loopSignal,
            timeoutSignal: hardTimeoutSignal,
            signal,
            checkTurn,
            onDelta,
            onReasoning: reasoningCb,
          });
          if (result.stopReason) lastModelStopReason = result.stopReason;
          // 续写、放大预算、空回复重试都会重复调模型，usage 每次调用后立即累计，不能只记最后一次。
          if (result.usage) addUsage(usage, result.usage);
          // 输出被长度上限截断（stopReason=length）时不能当成完整回复：
          // 正文有内容就接着让模型续写并拼接，正文为空说明思考吃光了输出预算，放大预算重试。
          if (result.stopReason === "length" && continuations < limits.maxOutputContinuations) {
            continuations++;
            if (result.text.trim()) {
              carriedText += result.text;
              carriedReasoning += result.reasoning;
              logger?.warn("model output truncated by length, continuing", {
                sessionId: session.id,
                iteration,
                continuation: continuations,
                chars: result.text.length,
                toolCalls: result.toolCalls.length,
              });
              const parts: ModelMessage[] = [{ role: "assistant", content: result.text }];
              if (result.toolCalls.length > 0) {
                parts.push({
                  role: "system",
                  content: "上一条回复里的工具调用参数被输出长度上限截断了。请重新完整输出这次工具调用（参数必须是完整 JSON），不要重复已写的正文。",
                });
              } else {
                parts.push({
                  role: "system",
                  content: "上一条回复因达到输出长度上限被截断。请从断点处接着写，不要重复已输出的内容，也不要重新开头。",
                });
              }
              messages = [...messages, ...parts];
              continue;
            }
            outputTokens = Math.min(outputTokens * 2, limits.maxOutputTokens * 8);
            logger?.warn("empty model response hit length limit, retrying with larger output budget", {
              sessionId: session.id,
              iteration,
              continuation: continuations,
              maxOutputTokens: outputTokens,
            });
            continue;
          }
          if (result.stopReason === "length") {
            logger?.warn("model output still truncated after continuations, keeping partial reply", {
              sessionId: session.id,
              iteration,
              continuations,
            });
          }
          // 空最终响应不能当成正常结束写进会话：带工具调用时为空文本是正常的，
          // 既没有正文也没有工具调用时重试几次，仍然为空就明确失败。
          if (result.toolCalls.length === 0 && !result.text.trim()) {
            if (result.stopReason === "content_filter") {
              attachPartial(new Error(`model returned empty response (stopReason=content_filter)`));
            }
            if (emptyFinalRetries < limits.maxModelRetries) {
              emptyFinalRetries++;
              logger?.warn("empty model response, retrying", {
                sessionId: session.id,
                iteration,
                retry: emptyFinalRetries,
                stopReason: result.stopReason,
              });
              messages = [
                ...messages,
                { role: "system", content: "上一条回复是空的。请直接给出最终答复；如果还需要调用工具，请继续调用工具。" },
              ];
              continue;
            }
            attachPartial(new Error(`model returned empty response (stopReason=${result.stopReason ?? "unknown"})`));
          }
          break;
        } catch (err) {
          const error = err instanceof Error ? err : new Error(String(err));
          if (isContextOverflowError(error) && overflowRetries < limits.maxContextOverflowRetries) {
            overflowRetries++;
            logger?.warn("context overflow, compacting and retrying", {
              sessionId: session.id,
              retry: overflowRetries,
              error: error.message,
            });
            messages = await prepareMessages("overflow");
            messages = fitMessagesToBudget(messages, toolsTokens, limits.maxInputTokens);
            inputTokens = estimateMessagesTokens(messages) + toolsTokens;
            if (inputTokens > limits.maxInputTokens) {
              attachPartial(new Error(`input token budget exceeded (estimated ${inputTokens} > ${limits.maxInputTokens})`));
            }
            this.#hooks.beforeModel?.(messages);
            continue;
          }
          if (softExpired()) {
            stopReason = "timeout";
            break;
          }
          attachPartial(err);
        }
      }
      if (!result) {
        if (stopReason === "timeout") break;
        throw new Error("model call failed");
      }
      if (carriedText) {
        const merged = carriedText + result.text;
        if (merged.length > limits.maxOutputChars) {
          attachPartial(new OutputLimitError(`model output exceeded ${limits.maxOutputChars} chars`));
        }
        result = {
          ...result,
          text: merged,
          reasoning: carriedReasoning + result.reasoning,
        };
      }
      const text = result.text;
      const toolCalls = result.toolCalls;

      if (toolCalls.length === 0) {
        const assistant: Message = {
          id: newId("msg"),
          sessionId: session.id,
          role: "assistant",
          content: [{ type: "text", text }],
          createdAt: Date.now(),
          ...(result.reasoning ? { meta: { reasoning: result.reasoning } } : {}),
        };
        produced.push(assistant);
        return {
          text,
          messages: produced,
          usage,
          iterations: iteration,
          omittedHistoryMessages: omittedHistoryMessages(),
          reasoning: turnReasoning,
          ...(lastModelStopReason ? { stopReason: lastModelStopReason } : {}),
        };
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
        ...(result.reasoning ? { meta: { reasoning: result.reasoning } } : {}),
      };

      // 重复调用与配额预判，保证顺序确定
      const signatures = toolCalls.map((call) => toolSignature(call));
      const progressKeys = toolCalls.map((call) => progressSignature(call));
      const hasNewProgressKey = progressKeys.some((key) => !seenProgressKeys.has(key));
      for (const key of progressKeys) seenProgressKeys.add(key);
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
            result = await executeToolWithTimeout(this.#opts.tool, call, toolCtx, limits.toolTimeoutMs, loopSignal);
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
      historyMessages.push(assistant);

      for (let i = 0; i < toolCalls.length; i++) {
        const call = toolCalls[i];
        const result = results[i];
        this.#hooks.afterTool?.(call, result.output);
        const rawOutput = stringifyOutput(result.output);
        let outputText = rawOutput;
        if (rawOutput.length > limits.maxToolResultChars) {
          const savedPath = await saveToolOutput(toolOutputDir, session.id, call.id, rawOutput);
          outputText = truncateToolOutput(rawOutput, limits.maxToolResultChars, savedPath);
        }
        const toolMessage: Message = {
          id: newId("msg"),
          sessionId: session.id,
          role: "tool",
          content: [{
            type: "tool_result",
            callId: call.id,
            name: call.name,
            output: outputText,
            isError: result.isError,
          }],
          createdAt: Date.now(),
        };
        produced.push(toolMessage);
        historyMessages.push(toolMessage);
      }

      const anySuccess = results.some((r) => !r.isError);
      if (hasNewProgressKey && anySuccess) noProgressStreak = 0;
      else noProgressStreak++;

      if (softExpired()) {
        stopReason = "timeout";
        break;
      }
      if (noProgressStreak >= limits.maxNoProgressIterations) {
        stopReason = "noProgress";
        break;
      }
    }
    if (!stopReason) stopReason = "maxIterations";

    // 到达迭代上限、无进展或软超时：不再提供工具，追加一次收尾请求让模型基于已有进展给出结论，
    // 避免直接抛错把整轮已执行的步骤和上下文全部丢掉。
    const reasonText = stopReason === "maxIterations"
      ? `已达到单回合最大模型调用次数（${limits.maxIterations}）`
      : stopReason === "noProgress"
        ? `检测到连续 ${limits.maxNoProgressIterations} 轮没有新进展（重复或失败的工具调用）`
        : `已接近单回合超时（${limits.turnTimeoutMs}ms），剩余时间用于收尾`;
    const fallbackText = `${reasonText}，本轮已停止继续调用工具；已执行的步骤已保留。`;
    let wrapText = "";
    let iterations = iteration;
    try {
      let wrapMessages = rebuildMessages();
      wrapMessages = fitMessagesToBudget(wrapMessages, 0, limits.maxInputTokens);
      wrapMessages.push({
        role: "system",
        content: `${reasonText}。不要再调用工具，请基于已完成的步骤直接给出结论；如果任务未完成，说明已经完成什么、还差什么。`,
      });
      const wrap = await this.#callModel({
        messages: wrapMessages,
        tools: [],
        limits,
        turnSignal: hardTurnSignal,
        timeoutSignal: hardTurnSignal,
        signal,
        checkTurn,
        onDelta,
        onReasoning: reasoningCb,
      });
      if (wrap.usage) addUsage(usage, wrap.usage);
      if (wrap.stopReason) lastModelStopReason = wrap.stopReason;
      wrapText = wrap.text.trim() || fallbackText;
      iterations = iteration + 1;
    } catch (err) {
      if (signal?.aborted) attachPartial(err);
      const reason = errorText(err);
      this.#opts.logger?.warn("wrap-up failed", { sessionId: session.id, stopReason, error: reason });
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
    return {
      text: wrapText,
      messages: produced,
      usage,
      iterations,
      omittedHistoryMessages: omittedHistoryMessages(),
      reasoning: turnReasoning,
      ...(lastModelStopReason ? { stopReason: lastModelStopReason } : {}),
    };
  }

  async #callModel(input: {
    messages: ModelMessage[];
    tools: ToolSpec[];
    limits: HarnessLimits;
    maxOutputTokens?: number;
    turnSignal: AbortSignal;
    timeoutSignal: AbortSignal;
    signal?: AbortSignal;
    checkTurn: () => void;
    onDelta?: (delta: string) => void;
    onReasoning?: (delta: string) => void;
  }): Promise<{ text: string; toolCalls: ToolCall[]; usage?: TokenUsage; reasoning: string; stopReason?: string }> {
    const { messages, tools, limits, turnSignal, timeoutSignal, signal, checkTurn, onDelta, onReasoning } = input;
    const maxAttempts = 1 + limits.maxModelRetries;
    let lastError: Error | undefined;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt > 0) {
        await sleep(Math.min(limits.modelRetryDelayMs * 2 ** (attempt - 1), 10_000), turnSignal);
        checkTurn();
      }
      let text = "";
      let reasoning = "";
      let toolCalls: ToolCall[] = [];
      let usage: TokenUsage | undefined;
      let stopReason: string | undefined;
      let failed: Error | undefined;
      const request: ModelRequest = {
        model: this.#opts.modelName,
        messages,
        tools: tools.length ? tools : undefined,
        maxOutputTokens: input.maxOutputTokens ?? limits.maxOutputTokens,
        signal: turnSignal,
      };
      try {
        for await (const event of this.#opts.model.chat(request)) {
          if (signal?.aborted || timeoutSignal.aborted || turnSignal.aborted) break;
          if (event.type === "text_delta") {
            text += event.delta;
            if (text.length > limits.maxOutputChars) {
              throw new OutputLimitError(`model output exceeded ${limits.maxOutputChars} chars`);
            }
            onDelta?.(event.delta);
          } else if (event.type === "reasoning_delta") {
            reasoning += event.delta;
            onReasoning?.(event.delta);
          } else if (event.type === "tool_call") {
            toolCalls.push(event.call);
          } else if (event.type === "usage") {
            usage = addUsage(usage ?? emptyUsage(), event.usage);
          } else if (event.type === "done") {
            stopReason = event.stopReason;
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
        if (turnSignal.aborted) throw new SoftTimeoutError();
        failed = err instanceof Error ? err : new Error(String(err));
      }
      if (signal?.aborted) {
        const abortErr = new Error("turn aborted");
        abortErr.name = "AbortError";
        throw abortErr;
      }
      if (timeoutSignal.aborted) throw new Error(`turn timeout after ${limits.turnTimeoutMs}ms`);
      if (turnSignal.aborted) throw new SoftTimeoutError();
      checkTurn();

      if (failed) {
        lastError = failed;
        const canRetry = text.length === 0 && attempt < maxAttempts - 1 && isRetryableModelError(failed);
        if (!canRetry) throw failed;
        continue;
      }
      return { text, toolCalls, usage, reasoning, ...(stopReason ? { stopReason } : {}) };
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

function mergeSummaries(oldSummary: string | undefined, newSummary: string, maxChars: number): string {
  const merged = oldSummary ? `${oldSummary}\n${newSummary}` : newSummary;
  if (merged.length <= maxChars) return merged;
  const marker = "\n…（摘要过长已截断）…\n";
  if (marker.length >= maxChars) return merged.slice(0, maxChars);
  const keep = maxChars - marker.length;
  const head = Math.ceil(keep * 0.7);
  const tail = keep - head;
  return merged.slice(0, head) + marker + (tail > 0 ? merged.slice(merged.length - tail) : "");
}

async function saveToolOutput(dir: string, sessionId: string, callId: string, text: string): Promise<string | undefined> {
  try {
    await mkdir(dir, { recursive: true });
    const safe = (value: string) => value.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80) || "x";
    const file = join(dir, `${safe(sessionId)}-${safe(callId)}-${Date.now()}.txt`);
    await writeFile(file, text, "utf8");
    return file;
  } catch {
    return undefined;
  }
}

function truncateToolOutput(text: string, max: number, savedPath?: string): string {
  if (text.length <= max) return text;
  if (savedPath) {
    const notice = `\n…（已截断，共 ${text.length} 字符，完整输出：${savedPath}）\n`;
    const keep = max - notice.length;
    if (keep >= 40) {
      const head = Math.ceil(keep * 0.6);
      const tail = keep - head;
      return text.slice(0, head) + notice + (tail > 0 ? text.slice(text.length - tail) : "");
    }
    // 输出上限很小时仍保留完整落盘路径，方便模型按需再读
    return notice.trim();
  }
  return truncateText(text, max);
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

/** 用于无进展检测的归一化签名：read 只看路径（忽略 offset/limit 等变体重读），其余按精确参数。 */
function progressSignature(call: ToolCall): string {
  const name = call.name.toLowerCase();
  const args = call.arguments && typeof call.arguments === "object"
    ? (call.arguments as Record<string, unknown>)
    : {};
  if (name === "read" || name === "read_file") {
    const path = args.path ?? args.filePath ?? args.file ?? args.filename ?? "";
    return `${name}:${String(path)}`;
  }
  return toolSignature(call);
}

function isContextOverflowError(err: Error): boolean {
  const message = err.message || "";
  const status = (err as Error & { status?: number }).status;
  if (status === 413) return true;
  return /context[_\s-]*(length|window)|maximum context|too many tokens|prompt is too long|reduce the length|context_length_exceeded|token limit|input token budget|max(?:imum)? tokens/i.test(message);
}

function isRetryableModelError(err: Error): boolean {
  if (err.name === "AbortError" || err.name === "OutputLimitError" || err.name === "SoftTimeoutError") return false;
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

class SoftTimeoutError extends Error {
  constructor() {
    super("soft timeout");
    this.name = "SoftTimeoutError";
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
