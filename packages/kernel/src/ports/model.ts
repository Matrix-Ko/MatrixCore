/** 模型端口：内核只定义流式对话接口，具体供应商实现在外部包。 */

export interface ToolCall {
  id: string;
  name: string;
  arguments: unknown;
}

export interface ModelMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  /** assistant 消息携带的工具调用 */
  toolCalls?: ToolCall[];
  /** role=tool 时对应的调用 id 与名称 */
  toolCallId?: string;
  name?: string;
}

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedTokens?: number;
  reasoningTokens?: number;
  costUsd?: number;
}

export interface ModelRequest {
  model?: string;
  messages: ModelMessage[];
  tools?: ToolSpec[];
  maxOutputTokens?: number;
  signal?: AbortSignal;
}

export type ModelEvent =
  | { type: "text_delta"; delta: string }
  | { type: "reasoning_delta"; delta: string }
  | { type: "tool_call"; call: ToolCall }
  | { type: "usage"; usage: TokenUsage }
  | { type: "done"; stopReason?: string }
  | { type: "error"; error: Error };

export interface ModelPort {
  chat(request: ModelRequest): AsyncIterable<ModelEvent>;
}

export function emptyUsage(): TokenUsage {
  return { promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0, reasoningTokens: 0 };
}

export function addUsage(total: TokenUsage, usage: TokenUsage): TokenUsage {
  total.promptTokens += usage.promptTokens ?? 0;
  total.completionTokens += usage.completionTokens ?? 0;
  total.totalTokens += usage.totalTokens ?? 0;
  total.cachedTokens = (total.cachedTokens ?? 0) + (usage.cachedTokens ?? 0);
  total.reasoningTokens = (total.reasoningTokens ?? 0) + (usage.reasoningTokens ?? 0);
  if (usage.costUsd !== undefined) total.costUsd = (total.costUsd ?? 0) + usage.costUsd;
  return total;
}

/** 粗略 token 估算：CJK 字符按 1 token，其余按 4 字符 1 token，只用于边界防护。 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x2e80) cjk++;
  }
  const rest = text.length - cjk;
  return cjk + Math.ceil(rest / 4);
}

export function estimateMessagesTokens(messages: ModelMessage[]): number {
  let total = 0;
  for (const message of messages) {
    total += 4 + estimateTokens(message.content);
    if (message.toolCalls?.length) total += estimateTokens(JSON.stringify(message.toolCalls));
  }
  return total;
}
