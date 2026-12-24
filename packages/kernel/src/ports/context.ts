import type { Channel, Message } from "../model/types.ts";

export interface ContextCompactionInput {
  sessionId: string;
  agentId: string;
  channel?: Channel;
  /** 会话全部历史消息（含当前用户消息） */
  messages: Message[];
  /** 目标保留的最大消息条数 */
  maxMessages: number;
  /** 可用输入 token 预算（估算） */
  maxTokens: number;
}

export interface ContextCompaction {
  /** 对较早历史生成的摘要文本，会注入为 system 消息 */
  summary: string;
  /** 保留原文的历史消息 id（按原顺序使用） */
  keepMessageIds: string[];
}

/**
 * 上下文压缩端口：长会话时由外部中间件对较早历史做摘要压缩。
 * 未接入、返回 undefined 或抛错时，内核退回到内置裁剪并保留硬边界。
 */
export interface ContextPort {
  compact(input: ContextCompactionInput): Promise<ContextCompaction | undefined> | ContextCompaction | undefined;
}
