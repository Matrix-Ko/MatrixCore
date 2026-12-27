import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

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
  /** 单个工具结果回写模型的最大字符数，超出时完整输出落盘并只保留首尾摘要 */
  maxToolResultChars: number;
  /** 同一工具调用（名称+参数）单回合最多执行次数，超出拦截 */
  maxRepeatedToolCalls: number;
  /** 单条入站消息最大字符数，超出直接拒绝 */
  maxInputChars: number;
  /** 单次模型请求的输入 token 估算上限，超限中止 */
  maxInputTokens: number;
  /** 模型上下文窗口（token），未显式设置 maxInputTokens 时据此推算输入预算 */
  contextWindowTokens: number;
  /** 每次模型调用的最大输出 token（传给 Provider） */
  maxOutputTokens: number;
  /** 模型输出因长度上限被截断（stopReason=length）时自动续写/放大预算的次数 */
  maxOutputContinuations: number;
  /** 单轮模型输出文本最大字符数，超限中止 */
  maxOutputChars: number;
  /** 单回合总超时（毫秒） */
  turnTimeoutMs: number;
  /** 回合结束前预留的收尾时间（毫秒），软超时后用于无工具收尾总结 */
  wrapUpReserveMs: number;
  /** 拼上下文时保留的最大历史消息条数（按用户回合分组裁剪） */
  maxHistoryMessages: number;
  /** 自动压缩触发阈值：输入估算 token 占 maxInputTokens 的百分比（1-100） */
  compactThresholdPercent: number;
  /** 自动压缩后保留最近消息的 token 预算 */
  compactKeepTokens: number;
  /** 连续多少轮只有重复操作、没有新进展时停止并收尾 */
  maxNoProgressIterations: number;
  /** 上下文溢出时压缩后重试的最大次数 */
  maxContextOverflowRetries: number;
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
  maxInputTokens: 120_000,
  contextWindowTokens: 160_000,
  maxOutputTokens: 4096,
  maxOutputContinuations: 2,
  maxOutputChars: 64_000,
  turnTimeoutMs: 1_800_000,
  wrapUpReserveMs: 60_000,
  maxHistoryMessages: 48,
  compactThresholdPercent: 75,
  compactKeepTokens: 15_000,
  maxNoProgressIterations: 8,
  maxContextOverflowRetries: 3,
  maxQueueDepth: 16,
  shutdownTimeoutMs: 15_000,
  maxModelRetries: 4,
  modelRetryDelayMs: 1000,
};

const ZERO_ALLOWED = new Set<keyof HarnessLimits>([
  "maxModelRetries",
  "modelRetryDelayMs",
  "wrapUpReserveMs",
  "maxContextOverflowRetries",
  "maxOutputContinuations",
]);

/** 合并并校验边界配置；非法值回退到默认值，避免配置错误把边界关掉。 */
export function resolveLimits(...overrides: Array<Partial<HarnessLimits> | undefined>): HarnessLimits {
  const out: HarnessLimits = { ...DEFAULT_LIMITS };
  const explicit = new Set<keyof HarnessLimits>();
  for (const override of overrides) {
    if (!override) continue;
    for (const key of Object.keys(DEFAULT_LIMITS) as Array<keyof HarnessLimits>) {
      const value = override[key];
      if (typeof value !== "number" || !Number.isFinite(value)) continue;
      explicit.add(key);
      const min = ZERO_ALLOWED.has(key) ? 0 : 1;
      let normalized = Math.max(min, Math.floor(value));
      if (key === "compactThresholdPercent") normalized = Math.min(100, normalized);
      out[key] = normalized;
    }
  }
  // 未显式指定输入预算时，按模型上下文窗口与输出上限推算，避免小预算导致工具结果被反复截断。
  if (!explicit.has("maxInputTokens")) {
    const ratioBudget = Math.floor(out.contextWindowTokens * 0.75);
    const roomBudget = out.contextWindowTokens - out.maxOutputTokens - 4096;
    out.maxInputTokens = Math.max(1, Math.min(ratioBudget, roomBudget));
  }
  // 收尾预留不能超过回合超时的一半；压缩后保留预算不能超过输入预算的一半，避免压缩后仍超预算。
  out.wrapUpReserveMs = Math.min(out.wrapUpReserveMs, Math.floor(out.turnTimeoutMs / 2));
  out.compactKeepTokens = Math.max(1, Math.min(out.compactKeepTokens, Math.floor(out.maxInputTokens / 2)));
  return out;
}

export const LIMIT_ENV_KEYS: ReadonlyArray<[keyof HarnessLimits, string]> = [
  ["maxIterations", "MATRIXCORE_MAX_ITERATIONS"],
  ["maxToolCalls", "MATRIXCORE_MAX_TOOL_CALLS"],
  ["maxToolCallsPerRound", "MATRIXCORE_MAX_TOOL_CALLS_PER_ROUND"],
  ["maxToolParallel", "MATRIXCORE_MAX_TOOL_PARALLEL"],
  ["toolTimeoutMs", "MATRIXCORE_TOOL_TIMEOUT_MS"],
  ["maxToolResultChars", "MATRIXCORE_MAX_TOOL_RESULT_CHARS"],
  ["maxRepeatedToolCalls", "MATRIXCORE_MAX_REPEATED_TOOL_CALLS"],
  ["maxInputChars", "MATRIXCORE_MAX_INPUT_CHARS"],
  ["maxInputTokens", "MATRIXCORE_MAX_INPUT_TOKENS"],
  ["contextWindowTokens", "MATRIXCORE_CONTEXT_WINDOW_TOKENS"],
  ["maxOutputTokens", "MATRIXCORE_MAX_OUTPUT_TOKENS"],
  ["maxOutputContinuations", "MATRIXCORE_MAX_OUTPUT_CONTINUATIONS"],
  ["maxOutputChars", "MATRIXCORE_MAX_OUTPUT_CHARS"],
  ["turnTimeoutMs", "MATRIXCORE_TURN_TIMEOUT_MS"],
  ["wrapUpReserveMs", "MATRIXCORE_WRAPUP_RESERVE_MS"],
  ["maxHistoryMessages", "MATRIXCORE_MAX_HISTORY_MESSAGES"],
  ["compactThresholdPercent", "MATRIXCORE_COMPACT_THRESHOLD_PERCENT"],
  ["compactKeepTokens", "MATRIXCORE_COMPACT_KEEP_TOKENS"],
  ["maxNoProgressIterations", "MATRIXCORE_MAX_NO_PROGRESS_ITERATIONS"],
  ["maxContextOverflowRetries", "MATRIXCORE_MAX_CONTEXT_OVERFLOW_RETRIES"],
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
  for (const [key, name] of LIMIT_ENV_KEYS) {
    const raw = env[name];
    if (raw === undefined || raw === "") continue;
    const value = Number(raw);
    if (Number.isFinite(value)) (out as Record<string, number>)[key] = value;
  }
  // 兼容别名：MATRIXCORE_MODEL_CONTEXT_TOKENS 等价于 MATRIXCORE_CONTEXT_WINDOW_TOKENS
  if (env.MATRIXCORE_CONTEXT_WINDOW_TOKENS === undefined && env.MATRIXCORE_MODEL_CONTEXT_TOKENS) {
    const value = Number(env.MATRIXCORE_MODEL_CONTEXT_TOKENS);
    if (Number.isFinite(value)) out.contextWindowTokens = value;
  }
  return out;
}

/** 持久化参数文件路径：MATRIXCORE_LIMITS_FILE 或 ~/.config/matrixcore/limits.json */
export function defaultLimitsFile(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.MATRIXCORE_LIMITS_FILE;
  return explicit && explicit.trim() ? resolve(explicit.trim()) : join(homedir(), ".config", "matrixcore", "limits.json");
}

/** 读取 systemd 风格 env 文件中的 MATRIXCORE_* 键（不读取、不输出密钥等其他变量）。 */
export function readLimitsEnvFile(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(path)) return out;
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return out;
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^(?:export\s+)?(MATRIXCORE_[A-Z0-9_]+)\s*=\s*(.*)$/);
    if (!match) continue;
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[match[1]] = value;
  }
  return out;
}

/** 合并 ~/.config/matrixcore/env 中的 MATRIXCORE_* 与当前进程环境（进程环境优先），供 CLI 显示服务实际生效参数。 */
export function limitsEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const explicit = env.MATRIXCORE_ENV_FILE?.trim();
  const envFile = explicit || join(homedir(), ".config", "matrixcore", "env");
  return { ...readLimitsEnvFile(envFile), ...env };
}

/** 读取持久化参数文件；文件不存在返回空对象，内容非法时抛错。 */
export function readLimitsFile(path: string): Partial<HarnessLimits> {
  if (!existsSync(path)) return {};
  const text = readFileSync(path, "utf8").trim();
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`参数文件不是合法 JSON：${path}（${err instanceof Error ? err.message : String(err)}）`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`参数文件顶层必须是 JSON 对象：${path}`);
  }
  const out: Partial<HarnessLimits> = {};
  for (const [rawKey, rawValue] of Object.entries(parsed as Record<string, unknown>)) {
    const key = resolveLimitKey(rawKey);
    if (!key) continue;
    if (typeof rawValue === "number" && Number.isFinite(rawValue)) out[key] = rawValue;
  }
  return out;
}

/** 写入持久化参数文件（保持原有其他键，合并写入）。 */
export function writeLimitsFile(path: string, values: Partial<HarnessLimits>): void {
  mkdirSync(dirname(path), { recursive: true });
  const cleaned: Record<string, number> = {};
  for (const [key, value] of Object.entries(values)) {
    if (typeof value === "number" && Number.isFinite(value)) cleaned[key] = Math.floor(value);
  }
  writeFileSync(path, JSON.stringify(cleaned, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
}

/** 把 camelCase 键名、环境变量名或常见别名统一成 HarnessLimits 键名。 */
export function resolveLimitKey(input: string): keyof HarnessLimits | undefined {
  const raw = input.trim();
  if (!raw) return undefined;
  if (raw in DEFAULT_LIMITS) return raw as keyof HarnessLimits;
  const upper = raw.toUpperCase().replace(/^MATRIXCORE_/, "");
  for (const [key, envName] of LIMIT_ENV_KEYS) {
    if (envName === raw || envName === `MATRIXCORE_${upper}`) return key;
  }
  const aliases: Record<string, keyof HarnessLimits> = {
    MODEL_CONTEXT_TOKENS: "contextWindowTokens",
    CONTEXT_WINDOW: "contextWindowTokens",
    COMPACT_THRESHOLD: "compactThresholdPercent",
    COMPACT_KEEP: "compactKeepTokens",
    WRAPUP_RESERVE: "wrapUpReserveMs",
  };
  return aliases[upper];
}

/** 解析并校验单个参数值，非法值抛出中文错误。 */
export function parseLimitValue(key: keyof HarnessLimits, raw: string | number): number {
  const value = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (!Number.isFinite(value)) throw new Error(`参数 ${key} 的值必须是数字：${String(raw)}`);
  const min = ZERO_ALLOWED.has(key) ? 0 : 1;
  const normalized = Math.floor(value);
  if (normalized < min) throw new Error(`参数 ${key} 不能小于 ${min}：${String(raw)}`);
  if (key === "compactThresholdPercent" && normalized > 100) {
    throw new Error(`参数 ${key} 必须在 1-100 之间：${String(raw)}`);
  }
  return normalized;
}

/** 合并持久化文件与环境变量（环境变量优先）并返回生效配置。 */
export function loadEffectiveLimits(env: NodeJS.ProcessEnv = process.env): {
  filePath: string;
  fileValues: Partial<HarnessLimits>;
  envValues: Partial<HarnessLimits>;
  effective: HarnessLimits;
  fileError?: string;
} {
  const filePath = defaultLimitsFile(env);
  let fileValues: Partial<HarnessLimits> = {};
  let fileError: string | undefined;
  try {
    fileValues = readLimitsFile(filePath);
  } catch (err) {
    fileError = err instanceof Error ? err.message : String(err);
  }
  const envValues = limitsFromEnv(env);
  return { filePath, fileValues, envValues, effective: resolveLimits(fileValues, envValues), fileError };
}
