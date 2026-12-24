import type { ToolCall } from "./model.ts";
import type { ToolExecutionContext } from "./tool.ts";

export interface PolicyDecision {
  allow: boolean;
  reason?: string;
}

/**
 * 策略端口：工具执行前的判定点。内核只负责调用它并执行「拒绝」结果，
 * 具体规则（白名单、审批、路径与命令边界）由外部策略实现提供。
 * 未接入时默认放行；策略本身抛错按 fail-closed 处理。
 */
export interface PolicyPort {
  authorizeTool?(call: ToolCall, ctx: ToolExecutionContext): Promise<PolicyDecision> | PolicyDecision;
}

/** 简单的工具名单策略：可同时给白名单与黑名单，黑名单优先；空白名单表示不限制。 */
export class ToolNamePolicy implements PolicyPort {
  #allow?: Set<string>;
  #deny: Set<string>;

  constructor(opts: { allow?: string[]; deny?: string[] }) {
    if (opts.allow?.length) this.#allow = new Set(opts.allow);
    this.#deny = new Set(opts.deny ?? []);
  }

  authorizeTool(call: ToolCall): PolicyDecision {
    if (this.#deny.has(call.name) || this.#deny.has("*")) {
      return { allow: false, reason: `工具 ${call.name} 在禁止名单中` };
    }
    if (this.#allow && !this.#allow.has(call.name) && !this.#allow.has("*")) {
      return { allow: false, reason: `工具 ${call.name} 不在允许名单中` };
    }
    return { allow: true };
  }
}

export function policyFromEnv(env: NodeJS.ProcessEnv = process.env): PolicyPort | undefined {
  const allow = splitList(env.MATRIXCORE_TOOL_ALLOWLIST);
  const deny = splitList(env.MATRIXCORE_TOOL_DENYLIST);
  if (!allow?.length && !deny?.length) return undefined;
  return new ToolNamePolicy({ allow: allow ?? undefined, deny: deny ?? undefined });
}

function splitList(raw?: string): string[] | undefined {
  if (!raw) return undefined;
  const list = raw.split(",").map((s) => s.trim()).filter(Boolean);
  return list.length ? list : undefined;
}
