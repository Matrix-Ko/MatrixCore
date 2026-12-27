/** 统一消息模型：内核只认这些类型，具体协议在适配器里转换。 */

export type Role = "system" | "user" | "assistant" | "tool";

export type ContentPart =
  | { type: "text"; text: string }
  | { type: "tool_call"; callId: string; name: string; args: unknown }
  | { type: "tool_result"; callId: string; name: string; output: unknown; isError?: boolean };

export interface Message {
  id: string;
  sessionId: string;
  role: Role;
  content: ContentPart[];
  createdAt: number;
  meta?: Record<string, unknown>;
}

export interface Channel {
  /** 协议名，如 cli / matrixbot */
  protocol: string;
  /** 协议内的通道标识：对端会话 id、stdin、群 id 等 */
  channelId: string;
}

export interface Session {
  id: string;
  agentId: string;
  channel?: Channel;
  createdAt: number;
  updatedAt: number;
  messages: Message[];
  meta?: Record<string, unknown>;
}

export interface Turn {
  id: string;
  sessionId: string;
  status: "queued" | "running" | "done" | "cancelled" | "failed";
  inputEventId: string;
  startedAt?: number;
  finishedAt?: number;
  error?: string;
}

export type EventType =
  | "inbound.message"
  | "outbound.delta"
  | "outbound.reasoning"
  | "outbound.message"
  | "session.created"
  | "turn.started"
  | "turn.finished"
  | "tool.started"
  | "tool.finished"
  | "adapter.error";

export interface EventEnvelope<T = unknown> {
  id: string;
  type: EventType;
  ts: number;
  sessionId?: string;
  channel?: Channel;
  payload: T;
}

export interface InboundMessagePayload {
  text: string;
  messageId?: string;
  meta?: Record<string, unknown>;
  /** 本轮附带的系统提示（由协议适配器从入站请求带入，运行时单独拼进模型上下文） */
  systemPrompt?: string;
}

export interface OutboundMessagePayload {
  text: string;
  replyTo?: string;
  /** 本轮累计的思考内容（模型 reasoning 字段），供前端与落库使用 */
  reasoning?: string;
  meta?: Record<string, unknown>;
}

export interface OutboundDeltaPayload {
  delta: string;
  replyTo?: string;
}

export interface OutboundReasoningPayload {
  delta: string;
  replyTo?: string;
}

export interface ToolProgressPayload {
  callId: string;
  name: string;
  /** 仅 tool.started 携带：工具调用参数 */
  args?: unknown;
  /** 仅 tool.finished 携带 */
  status?: "ok" | "error";
  durationMs?: number;
  error?: string;
  /** 仅 tool.finished 携带：工具输出摘要 */
  preview?: string;
}

export function textOf(message: Pick<Message, "content">): string {
  return message.content
    .filter((p): p is Extract<ContentPart, { type: "text" }> => p.type === "text")
    .map((p) => p.text)
    .join("\n");
}
