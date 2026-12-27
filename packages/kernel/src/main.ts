import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { Kernel } from "./kernel.ts";
import { Logger, type LogLevel } from "./lifecycle/logger.ts";
import { SqliteStore } from "./store/sqlite.ts";
import {
  DEFAULT_LIMITS,
  LIMIT_ENV_KEYS,
  defaultLimitsFile,
  limitsEnv,
  loadEffectiveLimits,
  parseLimitValue,
  readLimitsFile,
  resolveLimitKey,
  writeLimitsFile,
  type HarnessLimits,
} from "./runtime/limits.ts";
import { policyFromEnv } from "./ports/policy.ts";
import type { ContextPort } from "./ports/context.ts";
import type { ProtocolAdapter } from "./protocol/adapter.ts";
import type { ModelPort } from "./ports/model.ts";
import type { ToolPort } from "./ports/tool.ts";
import type { PromptPort } from "./ports/prompt.ts";

interface CliArgs {
  adapters: string[];
  logLevel: LogLevel;
  agentId: string;
  modelModule?: string;
  dbPath?: string;
}

const DEFAULT_ADAPTER = new URL("../../protocol-adapters/cli/src/adapter.ts", import.meta.url).href;
const DEFAULT_MODEL_MODULE = new URL("../../external/providers/openai-compatible/src/provider.ts", import.meta.url).href;
const DEFAULT_CAPABILITY_MODULE = new URL("../../external/capabilities/http-client/src/client.ts", import.meta.url).href;
const DEFAULT_LOCAL_TOOLS_MODULE = new URL("../../external/capabilities/local-tools/src/port.ts", import.meta.url).href;
const DEFAULT_MEMORY_TOOLS_MODULE = new URL("../../external/capabilities/matrix-memory/src/port.ts", import.meta.url).href;
const DEFAULT_SUMMARIZER_MODULE = new URL("../../external/context/summarizer/src/summarizer.ts", import.meta.url).href;

function parseArgs(argv: string[]): CliArgs {
  const adapters: string[] = [];
  let logLevel: LogLevel = "info";
  let agentId = process.env.MATRIXCORE_AGENT_ID ?? "default";
  let modelModule: string | undefined;
  let dbPath = process.env.MATRIXCORE_DB_PATH;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--adapter" && argv[i + 1]) adapters.push(toModuleHref(argv[++i]));
    else if (arg === "--log-level" && argv[i + 1]) logLevel = argv[++i] as LogLevel;
    else if (arg === "--agent" && argv[i + 1]) agentId = argv[++i];
    else if (arg === "--model" && argv[i + 1]) modelModule = toModuleHref(argv[++i]);
    else if (arg === "--db" && argv[i + 1]) dbPath = argv[++i];
  }
  if (adapters.length === 0) adapters.push(DEFAULT_ADAPTER);
  return { adapters, logLevel, agentId, modelModule, dbPath };
}

function toModuleHref(spec: string): string {
  if (spec.startsWith("file:") || spec.startsWith("http")) return spec;
  return pathToFileURL(resolve(spec)).href;
}

async function loadAdapter(spec: string): Promise<ProtocolAdapter> {
  const mod = await import(spec);
  if (typeof mod.createAdapter === "function") return mod.createAdapter(process.env);
  for (const value of Object.values(mod)) {
    if (typeof value === "function" && value.prototype && typeof value.prototype.start === "function") {
      return new (value as new () => ProtocolAdapter)();
    }
  }
  throw new Error(`adapter module has no createAdapter() or adapter class: ${spec}`);
}

async function loadModelPort(explicit?: string): Promise<{ model?: ModelPort; modelName?: string }> {
  const hasEnvModel = !!process.env.MATRIXCORE_MODEL_BASE_URL && !!process.env.MATRIXCORE_MODEL_NAME;
  if (!explicit && !hasEnvModel) return {};
  const spec = explicit ?? DEFAULT_MODEL_MODULE;
  const mod = await import(spec);
  if (typeof mod.createModelPort !== "function") throw new Error(`model module has no createModelPort(): ${spec}`);
  return { model: mod.createModelPort(process.env), modelName: process.env.MATRIXCORE_MODEL_NAME };
}

async function loadCapabilities(): Promise<{ prompt?: PromptPort; tool?: ToolPort }> {
  if (!process.env.MATRIXCORE_CAPABILITY_BASE_URL) return {};
  const mod = await import(DEFAULT_CAPABILITY_MODULE);
  return mod.createPromptAndToolPort(process.env);
}

async function loadLocalTools(model?: ModelPort, modelName?: string): Promise<ToolPort | undefined> {
  const flag = (process.env.MATRIXCORE_LOCAL_TOOLS ?? "").toLowerCase();
  if (!["1", "true", "on", "yes"].includes(flag)) return undefined;
  const mod = await import(DEFAULT_LOCAL_TOOLS_MODULE);
  return mod.createLocalToolPort(process.env, { model, modelName });
}

async function loadMemoryTools(agentId: string): Promise<ToolPort | undefined> {
  const mod = await import(DEFAULT_MEMORY_TOOLS_MODULE);
  if (!mod.memoryToolsEnabled(process.env)) return undefined;
  return mod.createMatrixMemoryToolPort(process.env, { agentId });
}

async function composeTools(...ports: Array<ToolPort | undefined>): Promise<ToolPort | undefined> {
  const valid = ports.filter((p): p is ToolPort => !!p);
  if (valid.length === 0) return undefined;
  if (valid.length === 1) return valid[0];
  const mod = await import(DEFAULT_LOCAL_TOOLS_MODULE);
  return mod.composeToolPorts(...valid);
}

async function loadContextPort(model?: ModelPort): Promise<ContextPort | undefined> {
  const mode = (process.env.MATRIXCORE_CONTEXT_SUMMARY ?? "extractive").toLowerCase();
  if (mode === "off" || mode === "none" || mode === "0" || mode === "false") return undefined;
  const mod = await import(DEFAULT_SUMMARIZER_MODULE);
  return mod.createContextPort(process.env, model);
}

function limitsUsage(): string {
  return [
    "用法：node packages/kernel/src/main.ts limits <命令> [参数] [选项]",
    "",
    "命令：",
    "  show                    显示当前生效参数及来源（默认）",
    "  list                    列出全部可调参数名、默认值和对应环境变量",
    "  get <key>               显示单个参数生效值",
    "  set <key> <value>       写入持久化参数文件（重启服务后生效）",
    "  unset <key>             删除持久化覆盖项",
    "  reset --yes             清空持久化参数文件",
    "  path                    显示参数文件路径",
    "",
    "选项：",
    "  --limits-file <路径>    指定参数文件（默认 ~/.config/matrixcore/limits.json 或 MATRIXCORE_LIMITS_FILE）",
    "  --json                  以 JSON 输出，便于上层工具解析",
    "",
    "key 可写 camelCase（如 maxInputTokens）、环境变量名（如 MATRIXCORE_MAX_INPUT_TOKENS）或别名。",
    "优先级：默认值 < 参数文件 < MATRIXCORE_LIMITS JSON < 单项 MATRIXCORE_* 环境变量。",
  ].join("\n");
}

function formatLimitsTable(rows: Array<{ key: string; value: number; source: string; env: string }>): string {
  const width = Math.max(...rows.map((r) => r.key.length), 4);
  const valueWidth = Math.max(...rows.map((r) => String(r.value).length), 5);
  return rows
    .map((r) => `${r.key.padEnd(width)} = ${String(r.value).padStart(valueWidth)}  [${r.source}]  ${r.env}`)
    .join("\n");
}

async function runLimitsCli(argv: string[]): Promise<number | undefined> {
  if (argv[0] !== "limits" && argv[0] !== "config") return undefined;
  const positional: string[] = [];
  let limitsFile: string | undefined;
  let json = false;
  let yes = false;
  let help = false;
  const rest = argv.slice(1);
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--limits-file" && rest[i + 1]) limitsFile = resolve(rest[++i]);
    else if (arg === "--json") json = true;
    else if (arg === "--yes" || arg === "-y") yes = true;
    else if (arg === "--help" || arg === "-h") help = true;
    else if (arg.startsWith("--")) {
      process.stderr.write(`未知选项：${arg}\n${limitsUsage()}\n`);
      return 2;
    } else positional.push(arg);
  }
  const sub = help ? "help" : (positional.shift() ?? "show");
  const env: NodeJS.ProcessEnv = limitsEnv(process.env);
  if (limitsFile) env.MATRIXCORE_LIMITS_FILE = limitsFile;
  const filePath = defaultLimitsFile(env);

  if (sub === "help") {
    process.stdout.write(limitsUsage() + "\n");
    return 0;
  }
  if (sub === "path") {
    process.stdout.write(filePath + "\n");
    return 0;
  }

  if (sub === "list") {
    const rows = (Object.keys(DEFAULT_LIMITS) as Array<keyof HarnessLimits>).map((key) => ({
      key,
      default: DEFAULT_LIMITS[key],
      env: LIMIT_ENV_KEYS.find(([k]) => k === key)?.[1] ?? "",
    }));
    if (json) {
      process.stdout.write(JSON.stringify(rows, null, 2) + "\n");
    } else {
      const width = Math.max(...rows.map((r) => r.key.length), 4);
      process.stdout.write(rows.map((r) => `${r.key.padEnd(width)} 默认 ${String(r.default).padStart(7)}  ${r.env}`).join("\n") + "\n");
    }
    return 0;
  }

  const state = loadEffectiveLimits(env);
  if (state.fileError) {
    process.stderr.write(`${state.fileError}\n`);
    if (sub !== "reset") return 1;
  }

  const sourceOf = (key: keyof HarnessLimits): string => {
    if (state.envValues[key] !== undefined) return "env";
    if (state.fileValues[key] !== undefined) return "file";
    if (key === "maxInputTokens" && state.fileValues.maxInputTokens === undefined && state.envValues.maxInputTokens === undefined) return "derived";
    return "default";
  };

  if (sub === "show") {
    const keys = Object.keys(DEFAULT_LIMITS) as Array<keyof HarnessLimits>;
    const rows = keys.map((key) => ({
      key,
      value: state.effective[key],
      source: sourceOf(key),
      env: LIMIT_ENV_KEYS.find(([k]) => k === key)?.[1] ?? "",
    }));
    if (json) {
      process.stdout.write(JSON.stringify({
        file: state.filePath,
        values: state.effective,
        sources: Object.fromEntries(keys.map((k) => [k, sourceOf(k)])),
      }, null, 2) + "\n");
    } else {
      process.stdout.write(`参数文件：${state.filePath}${state.fileValues && Object.keys(state.fileValues).length ? "" : "（无持久化覆盖）"}\n`);
      process.stdout.write(`来源优先级：默认值 < 参数文件 < MATRIXCORE_LIMITS JSON < 单项 MATRIXCORE_* 环境变量\n`);
      process.stdout.write(formatLimitsTable(rows) + "\n");
    }
    return 0;
  }

  if (sub === "get") {
    const rawKey = positional[0];
    if (!rawKey) {
      process.stderr.write(`缺少 key\n${limitsUsage()}\n`);
      return 2;
    }
    const key = resolveLimitKey(rawKey);
    if (!key) {
      process.stderr.write(`未知参数：${rawKey}（可用 limits list 查看全部参数）\n`);
      return 2;
    }
    const value = state.effective[key];
    if (json) {
      process.stdout.write(JSON.stringify({ key, value, source: sourceOf(key), default: DEFAULT_LIMITS[key] }, null, 2) + "\n");
    } else {
      process.stdout.write(`${value}\n`);
    }
    return 0;
  }

  if (sub === "set") {
    const rawKey = positional[0];
    const rawValue = positional[1];
    if (!rawKey || rawValue === undefined) {
      process.stderr.write(`缺少 key 或 value\n${limitsUsage()}\n`);
      return 2;
    }
    const key = resolveLimitKey(rawKey);
    if (!key) {
      process.stderr.write(`未知参数：${rawKey}（可用 limits list 查看全部参数）\n`);
      return 2;
    }
    let value: number;
    try {
      value = parseLimitValue(key, rawValue);
    } catch (err) {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      return 2;
    }
    const current = state.fileValues;
    current[key] = value;
    writeLimitsFile(filePath, current);
    const after = loadEffectiveLimits(env);
    const effective = after.effective[key];
    if (json) {
      process.stdout.write(JSON.stringify({
        file: filePath,
        key,
        written: value,
        effective,
        source: sourceOf(key),
        envOverride: after.envValues[key] !== undefined,
      }, null, 2) + "\n");
    } else {
      process.stdout.write(`已写入 ${filePath}：${key} = ${value}\n`);
      process.stdout.write(`当前生效值：${effective}（来源：${after.envValues[key] !== undefined ? "环境变量" : "参数文件"}）\n`);
      if (after.envValues[key] !== undefined) {
        process.stdout.write(`注意：环境变量也设置了 ${key}，运行时环境变量优先；如需文件值生效请移除对应环境变量。\n`);
      }
      if (effective !== value) {
        process.stdout.write(`注意：受其他参数约束，实际生效值被调整为 ${effective}。\n`);
      }
      process.stdout.write("重启 matrixcore.service 后生效。\n");
    }
    return 0;
  }

  if (sub === "unset") {
    const rawKey = positional[0];
    if (!rawKey) {
      process.stderr.write(`缺少 key\n${limitsUsage()}\n`);
      return 2;
    }
    const key = resolveLimitKey(rawKey);
    if (!key) {
      process.stderr.write(`未知参数：${rawKey}\n`);
      return 2;
    }
    if (!(key in state.fileValues)) {
      process.stdout.write(`参数文件未设置 ${key}，无需删除。\n`);
      return 0;
    }
    delete state.fileValues[key];
    writeLimitsFile(filePath, state.fileValues);
    const after = loadEffectiveLimits(env);
    process.stdout.write(`已从 ${filePath} 删除 ${key}，当前生效值：${after.effective[key]}（重启后恢复默认或环境变量值）。\n`);
    return 0;
  }

  if (sub === "reset") {
    if (!yes) {
      process.stderr.write(`reset 会清空 ${filePath} 中的全部参数覆盖，请加 --yes 确认。\n`);
      return 2;
    }
    writeLimitsFile(filePath, {});
    process.stdout.write(`已清空参数文件：${filePath}\n`);
    return 0;
  }

  process.stderr.write(`未知命令：${sub}\n${limitsUsage()}\n`);
  return 2;
}

async function main(): Promise<void> {
  const cliExit = await runLimitsCli(process.argv.slice(2));
  if (cliExit !== undefined) {
    process.exitCode = cliExit;
    return;
  }
  const args = parseArgs(process.argv.slice(2));
  const logger = new Logger(args.logLevel);
  const store = args.dbPath ? new SqliteStore(args.dbPath) : undefined;
  const { model, modelName } = await loadModelPort(args.modelModule);
  const { prompt, tool: gatewayTool } = await loadCapabilities();
  const localTool = await loadLocalTools(model, modelName);
  const memoryTool = await loadMemoryTools(args.agentId);
  const tool = await composeTools(localTool, memoryTool, gatewayTool);
  const context = await loadContextPort(model);
  const limitsState = loadEffectiveLimits(process.env);
  const limits = limitsState.effective;
  if (limitsState.fileError) {
    logger.warn("limits file ignored", { file: limitsState.filePath, error: limitsState.fileError });
  }
  const policy = policyFromEnv(process.env);

  let stopping = false;
  let kernelRef: Kernel | undefined;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info("shutting down", { signal });
    const hard = setTimeout(() => {
      logger.error("shutdown hard timeout, forcing exit");
      process.exit(1);
    }, limits.shutdownTimeoutMs + 5000);
    hard.unref();
    await kernelRef?.stop();
    clearTimeout(hard);
    store?.close();
    process.exit(0);
  };

  const kernel = new Kernel({
    logger,
    agentId: args.agentId,
    store,
    model,
    modelName,
    prompt,
    tool,
    policy,
    context,
    toolOutputDir: process.env.MATRIXCORE_TOOL_OUTPUT_DIR || undefined,
    limits,
    onStopRequest: (reason) => void shutdown(reason ?? "adapter stop"),
  });
  kernelRef = kernel;

  for (const spec of args.adapters) {
    const adapter = await loadAdapter(spec);
    await kernel.use(adapter);
  }
  await kernel.start();
  logger.info("matrixcore started", {
    agentId: args.agentId,
    adapters: kernel.health().adapters,
    modelMode: !!model,
    localTools: !!localTool,
    memoryTools: !!memoryTool,
    gatewayTools: !!gatewayTool,
    policy: policy ? "enabled" : "disabled",
    contextSummary: context ? (process.env.MATRIXCORE_CONTEXT_SUMMARY ?? "extractive") : "off",
    store: args.dbPath ?? "memory",
    limitsFile: limitsState.filePath,
    limits: {
      maxInputTokens: limits.maxInputTokens,
      contextWindowTokens: limits.contextWindowTokens,
      compactThresholdPercent: limits.compactThresholdPercent,
      compactKeepTokens: limits.compactKeepTokens,
      maxOutputTokens: limits.maxOutputTokens,
      maxOutputContinuations: limits.maxOutputContinuations,
      turnTimeoutMs: limits.turnTimeoutMs,
      wrapUpReserveMs: limits.wrapUpReserveMs,
    },
  });

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  process.stderr.write(JSON.stringify({ ts: new Date().toISOString(), level: "error", msg: "fatal", error: String(err) }) + "\n");
  process.exit(1);
});
