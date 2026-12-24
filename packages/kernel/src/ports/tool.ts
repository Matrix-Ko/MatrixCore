import type { ToolCall, ToolSpec } from "./model.ts";
import type { Channel } from "../model/types.ts";

export interface ToolExecutionContext {
  sessionId: string;
  agentId: string;
  channel?: Channel;
  signal?: AbortSignal;
}

export interface ToolResult {
  callId: string;
  name: string;
  output: unknown;
  isError?: boolean;
}

/** 工具端口：skills、MCP、业务服务都通过外部实现方接入，内核不实现具体工具。 */
export interface ToolPort {
  listTools(ctx: ToolExecutionContext): Promise<ToolSpec[]> | ToolSpec[];
  execute(call: ToolCall, ctx: ToolExecutionContext): Promise<ToolResult> | ToolResult;
}
