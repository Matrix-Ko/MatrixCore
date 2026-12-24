import type { Channel } from "../model/types.ts";

export interface PromptContext {
  sessionId: string;
  agentId: string;
  channel?: Channel;
}

export interface PromptSegment {
  id: string;
  text: string;
  /** 动态段每轮刷新，静态段可被外部做缓存 */
  dynamic?: boolean;
  priority?: number;
}

/** 提示词端口：人设、规范、记忆、技能索引等分段由外部提供，内核只负责排序拼装。 */
export interface PromptPort {
  build(ctx: PromptContext): Promise<PromptSegment[]> | PromptSegment[];
}
