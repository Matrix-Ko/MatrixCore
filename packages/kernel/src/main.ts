import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { Kernel } from "./kernel.ts";
import { Logger, type LogLevel } from "./lifecycle/logger.ts";
import { SqliteStore } from "./store/sqlite.ts";
import { limitsFromEnv, resolveLimits } from "./runtime/limits.ts";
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

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const logger = new Logger(args.logLevel);
  const store = args.dbPath ? new SqliteStore(args.dbPath) : undefined;
  const { model, modelName } = await loadModelPort(args.modelModule);
  const { prompt, tool: gatewayTool } = await loadCapabilities();
  const localTool = await loadLocalTools(model, modelName);
  const memoryTool = await loadMemoryTools(args.agentId);
  const tool = await composeTools(localTool, memoryTool, gatewayTool);
  const context = await loadContextPort(model);
  const limits = resolveLimits(limitsFromEnv(process.env));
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
  });

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  process.stderr.write(JSON.stringify({ ts: new Date().toISOString(), level: "error", msg: "fatal", error: String(err) }) + "\n");
  process.exit(1);
});
