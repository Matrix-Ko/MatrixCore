/** Harness 边界限制：控制回合的资源、时间、并发与输出规模。 */
export interface HarnessLimits {
  /** 单回合最多模型调用轮数 */
  maxIterations: number;
  /** 单回合累计工具调用上限 */
  maxToolCalls: number;
  /** 单轮模型返回里的工具调用上限 */
  maxToolCallsPerRound: number;
  /** 工具并行执行上限 */
  maxToolParallel: number;
  /** 单个工具执行超时（毫秒） */
  toolTimeoutMs: number;
  /** 单个工具结果回写模型的最大字符数 */
  maxToolResultChars: number;
  /** 同一工具调用（名称+参数）单回合最多执行次数，超出拦截 */
  maxRepeatedToolCalls: number;
  /** 单条入站消息最大字符数，超出直接拒绝 */
  maxInputChars: number;
  /** 单次模型请求的输入 token 估算上限，超限中止 */
  maxInputTokens: number;
  /** 每次模型调用的最大输出 token（传给 Provider） */
  maxOutputTokens: number;
  /** 单轮模型输出文本最大字符数，超限中止 */
  maxOutputChars: number;
  /** 单回合总超时（毫秒） */
  turnTimeoutMs: number;
  /** 拼上下文时保留的最大历史消息条数（按用户回合分组裁剪） */
  maxHistoryMessages: number;
  /** 每个会话排队等待处理的最大消息数 */
  maxQueueDepth: number;
  /** 优雅退出时等待在途回合的最长时间（毫秒），超时强制取消 */
  shutdownTimeoutMs: number;
  /** 模型调用失败时的最大重试次数（仅在尚未输出内容时重试） */
  maxModelRetries: number;
  /** 模型重试的基础退避毫秒数（指数退避） */
  modelRetryDelayMs: number;
}

export const DEFAULT_LIMITS: HarnessLimits = {
  maxIterations: 256,
  maxToolCalls: 512,
  maxToolCallsPerRound: 8,
  maxToolParallel: 4,
  toolTimeoutMs: 60_000,
  maxToolResultChars: 16_000,
  maxRepeatedToolCalls: 3,
  maxInputChars: 32_000,
  maxInputTokens: 60_000,
  maxOutputTokens: 4096,
  maxOutputChars: 64_000,
  turnTimeoutMs: 1_800_000,
  maxHistoryMessages: 48,
  maxQueueDepth: 16,
  shutdownTimeoutMs: 15_000,
  maxModelRetries: 2,
  modelRetryDelayMs: 250,
};

/** 合并并校验边界配置；非法值回退到默认值，避免配置错误把边界关掉。 */
export function resolveLimits(...overrides: Array<Partial<HarnessLimits> | undefined>): HarnessLimits {
  const out: HarnessLimits = { ...DEFAULT_LIMITS };
  for (const override of overrides) {
    if (!override) continue;
    for (const key of Object.keys(DEFAULT_LIMITS) as Array<keyof HarnessLimits>) {
      const value = override[key];
      if (typeof value !== "number" || !Number.isFinite(value)) continue;
      const min = key === "maxModelRetries" || key === "modelRetryDelayMs" ? 0 : 1;
      out[key] = Math.max(min, Math.floor(value));
    }
  }
  return out;
}

const ENV_KEYS: Array<[keyof HarnessLimits, string]> = [
  ["maxIterations", "MATRIXCORE_MAX_ITERATIONS"],
  ["maxToolCalls", "MATRIXCORE_MAX_TOOL_CALLS"],
  ["maxToolCallsPerRound", "MATRIXCORE_MAX_TOOL_CALLS_PER_ROUND"],
  ["maxToolParallel", "MATRIXCORE_MAX_TOOL_PARALLEL"],
  ["toolTimeoutMs", "MATRIXCORE_TOOL_TIMEOUT_MS"],
  ["maxToolResultChars", "MATRIXCORE_MAX_TOOL_RESULT_CHARS"],
  ["maxRepeatedToolCalls", "MATRIXCORE_MAX_REPEATED_TOOL_CALLS"],
  ["maxInputChars", "MATRIXCORE_MAX_INPUT_CHARS"],
  ["maxInputTokens", "MATRIXCORE_MAX_INPUT_TOKENS"],
  ["maxOutputTokens", "MATRIXCORE_MAX_OUTPUT_TOKENS"],
  ["maxOutputChars", "MATRIXCORE_MAX_OUTPUT_CHARS"],
  ["turnTimeoutMs", "MATRIXCORE_TURN_TIMEOUT_MS"],
  ["maxHistoryMessages", "MATRIXCORE_MAX_HISTORY_MESSAGES"],
  ["maxQueueDepth", "MATRIXCORE_MAX_QUEUE_DEPTH"],
  ["shutdownTimeoutMs", "MATRIXCORE_SHUTDOWN_TIMEOUT_MS"],
  ["maxModelRetries", "MATRIXCORE_MAX_MODEL_RETRIES"],
  ["modelRetryDelayMs", "MATRIXCORE_MODEL_RETRY_DELAY_MS"],
];

/** 从环境变量读取边界覆盖项（MATRIXCORE_LIMITS JSON 优先，单项环境变量覆盖 JSON）。 */
export function limitsFromEnv(env: NodeJS.ProcessEnv = process.env): Partial<HarnessLimits> {
  const out: Partial<HarnessLimits> = {};
  if (env.MATRIXCORE_LIMITS) {
    try {
      const json = JSON.parse(env.MATRIXCORE_LIMITS);
      if (json && typeof json === "object") Object.assign(out, json);
    } catch {
      // 非法 JSON 忽略，继续读单项变量；resolveLimits 会兜底
    }
  }
  for (const [key, name] of ENV_KEYS) {
    const raw = env[name];
    if (raw === undefined || raw === "") continue;
    const value = Number(raw);
    if (Number.isFinite(value)) (out as Record<string, number>)[key] = value;
  }
  return out;
}
