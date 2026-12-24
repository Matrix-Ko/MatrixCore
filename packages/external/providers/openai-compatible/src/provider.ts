import type { ModelEvent, ModelMessage, ModelPort, ModelRequest, TokenUsage, ToolCall } from "../../../../kernel/src/ports/model.ts";

export interface OpenAICompatibleConfig {
  baseUrl: string;
  apiKey?: string;
  model: string;
  timeoutMs?: number;
  /** 额外请求头，如自定义网关需要的字段 */
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
}

interface PendingToolCall {
  index: number;
  id: string;
  name: string;
  arguments: string;
}

type RetryableError = Error & { retryable?: boolean; status?: number };

/** OpenAI 兼容 Chat Completions 的流式实现；不依赖供应商 SDK。 */
export class OpenAICompatibleModelPort implements ModelPort {
  #cfg: OpenAICompatibleConfig;

  constructor(cfg: OpenAICompatibleConfig) {
    this.#cfg = cfg;
  }

  async *chat(request: ModelRequest): AsyncIterable<ModelEvent> {
    const fetchImpl = this.#cfg.fetchImpl ?? fetch;
    const url = `${this.#cfg.baseUrl.replace(/\/+$/, "")}/chat/completions`;
    const body: Record<string, unknown> = {
      model: request.model ?? this.#cfg.model,
      messages: request.messages.map(toOpenAIMessage),
      stream: true,
      stream_options: { include_usage: true },
    };
    if (request.maxOutputTokens) body.max_tokens = request.maxOutputTokens;
    if (request.tools?.length) {
      body.tools = request.tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
      body.tool_choice = "auto";
    }

    const timeout = AbortSignal.timeout(this.#cfg.timeoutMs ?? 120_000);
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(this.#cfg.apiKey ? { Authorization: `Bearer ${this.#cfg.apiKey}` } : {}),
          ...this.#cfg.headers,
        },
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      yield { type: "error", error: normalizeError(err, request.signal) };
      return;
    }

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      yield { type: "error", error: httpError(response.status, text) };
      return;
    }

    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.includes("text/event-stream") || !response.body) {
      // 某些网关忽略 stream:true 直接返回完整 JSON
      try {
        const json = await response.json() as Record<string, any>;
        yield* parseFullResponse(json);
      } catch (err) {
        yield { type: "error", error: normalizeError(err, request.signal) };
      }
      return;
    }

    const pending = new Map<number, PendingToolCall>();
    let stopReason: string | undefined;
    let sawDone = false;
    let usage: TokenUsage | undefined;

    try {
      for await (const dataLine of iterateSseData(response.body)) {
        if (dataLine === "[DONE]") {
          sawDone = true;
          break;
        }
        let chunk: Record<string, any>;
        try {
          chunk = JSON.parse(dataLine);
        } catch {
          continue;
        }
        if (chunk.error) {
          yield { type: "error", error: new Error(String(chunk.error.message ?? JSON.stringify(chunk.error))) };
          return;
        }
        if (chunk.usage && typeof chunk.usage === "object") {
          usage = toUsage(chunk.usage);
        }
        const choice = chunk.choices?.[0];
        if (!choice) continue;
        if (choice.finish_reason) stopReason = String(choice.finish_reason);
        const delta = choice.delta ?? {};
        if (typeof delta.content === "string" && delta.content.length > 0) {
          yield { type: "text_delta", delta: delta.content };
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const index = Number(tc.index ?? 0);
            let entry = pending.get(index);
            if (!entry) {
              entry = { index, id: String(tc.id ?? `call_${index}`), name: "", arguments: "" };
              pending.set(index, entry);
            }
            if (tc.id) entry.id = String(tc.id);
            if (tc.function?.name) entry.name += String(tc.function.name);
            if (tc.function?.arguments) entry.arguments += String(tc.function.arguments);
          }
        }
      }
    } catch (err) {
      yield { type: "error", error: normalizeError(err, request.signal) };
      return;
    }

    for (const entry of [...pending.values()].sort((a, b) => a.index - b.index)) {
      yield { type: "tool_call", call: toToolCall(entry) };
    }
    if (usage) yield { type: "usage", usage };
    if (!sawDone && !stopReason) stopReason = "stop";
    yield { type: "done", stopReason };
  }
}

function toOpenAIMessage(message: ModelMessage): Record<string, unknown> {
  if (message.role === "tool") {
    return { role: "tool", tool_call_id: message.toolCallId ?? "", content: message.content };
  }
  if (message.role === "assistant" && message.toolCalls?.length) {
    return {
      role: "assistant",
      content: message.content || null,
      tool_calls: message.toolCalls.map((call) => ({
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
      })),
    };
  }
  return { role: message.role, content: message.content };
}

function toUsage(raw: Record<string, any>): TokenUsage {
  const promptTokens = Number(raw.prompt_tokens ?? raw.input_tokens ?? 0);
  const completionTokens = Number(raw.completion_tokens ?? raw.output_tokens ?? 0);
  const totalTokens = Number(raw.total_tokens ?? promptTokens + completionTokens);
  const cached = raw.prompt_tokens_details?.cached_tokens ?? raw.cache_read_input_tokens ?? raw.cached_tokens;
  const reasoning = raw.completion_tokens_details?.reasoning_tokens ?? raw.reasoning_tokens;
  const cost = typeof raw.cost === "number" ? raw.cost : undefined;
  return {
    promptTokens,
    completionTokens,
    totalTokens,
    ...(typeof cached === "number" ? { cachedTokens: cached } : {}),
    ...(typeof reasoning === "number" ? { reasoningTokens: reasoning } : {}),
    ...(cost !== undefined ? { costUsd: cost } : {}),
  };
}

function toToolCall(entry: PendingToolCall): ToolCall {
  let args: unknown = {};
  if (entry.arguments.trim()) {
    try {
      args = JSON.parse(entry.arguments);
    } catch {
      args = { _raw: entry.arguments };
    }
  }
  return { id: entry.id, name: entry.name, arguments: args };
}

async function* parseFullResponse(json: Record<string, any>): AsyncIterable<ModelEvent> {
  const message = json.choices?.[0]?.message ?? {};
  if (typeof message.content === "string" && message.content) {
    yield { type: "text_delta", delta: message.content };
  }
  if (Array.isArray(message.tool_calls)) {
    for (let i = 0; i < message.tool_calls.length; i++) {
      const tc = message.tool_calls[i];
      yield {
        type: "tool_call",
        call: toToolCall({
          index: i,
          id: String(tc.id ?? `call_${i}`),
          name: String(tc.function?.name ?? ""),
          arguments: String(tc.function?.arguments ?? "{}"),
        }),
      };
    }
  }
  if (json.usage && typeof json.usage === "object") {
    yield { type: "usage", usage: toUsage(json.usage) };
  }
  yield { type: "done", stopReason: json.choices?.[0]?.finish_reason };
}

async function* iterateSseData(body: ReadableStream<Uint8Array>): AsyncIterable<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  const reader = body.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIndex: number;
      while ((newlineIndex = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newlineIndex).replace(/\r$/, "");
        buffer = buffer.slice(newlineIndex + 1);
        if (line.startsWith("data:")) {
          const data = line.slice(5).trim();
          if (data) yield data;
        }
      }
    }
    const rest = buffer.trim();
    if (rest.startsWith("data:")) yield rest.slice(5).trim();
  } finally {
    reader.releaseLock();
  }
}

function httpError(status: number, text: string): RetryableError {
  const err = new Error(`model request failed: HTTP ${status} ${text.slice(0, 300)}`) as RetryableError;
  err.status = status;
  err.retryable = status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
  return err;
}

function normalizeError(err: unknown, requestSignal?: AbortSignal): Error {
  const out = (err instanceof Error ? err : new Error(String(err))) as RetryableError;
  if (out.name === "AbortError") {
    // 调用方主动取消不重试；本地请求超时可重试
    out.retryable = requestSignal?.aborted ? false : true;
    return out;
  }
  if (out.name === "TimeoutError") {
    const timeout = new Error("model request timeout") as RetryableError;
    timeout.retryable = true;
    return timeout;
  }
  if (out.retryable === undefined) out.retryable = true;
  return out;
}

export function createModelPort(env: NodeJS.ProcessEnv = process.env): OpenAICompatibleModelPort {
  const baseUrl = env.MATRIXCORE_MODEL_BASE_URL;
  const model = env.MATRIXCORE_MODEL_NAME;
  if (!baseUrl) throw new Error("missing MATRIXCORE_MODEL_BASE_URL");
  if (!model) throw new Error("missing MATRIXCORE_MODEL_NAME");
  const timeoutMs = env.MATRIXCORE_MODEL_TIMEOUT_MS ? Number(env.MATRIXCORE_MODEL_TIMEOUT_MS) : undefined;
  return new OpenAICompatibleModelPort({
    baseUrl,
    model,
    apiKey: env.MATRIXCORE_MODEL_API_KEY,
    timeoutMs,
    headers: env.MATRIXCORE_MODEL_HEADERS ? JSON.parse(env.MATRIXCORE_MODEL_HEADERS) : undefined,
  });
}
