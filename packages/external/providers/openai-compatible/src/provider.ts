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
    const leakStripper = new DsmlStripper();
    let streamedText = "";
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
        const reasoning = typeof delta.reasoning_content === "string"
          ? delta.reasoning_content
          : typeof delta.reasoning === "string"
            ? delta.reasoning
            : "";
        if (reasoning) yield { type: "reasoning_delta", delta: reasoning };
        if (typeof delta.content === "string" && delta.content.length > 0) {
          const filtered = leakStripper.push(delta.content);
          if (filtered) {
            streamedText += filtered;
            yield { type: "text_delta", delta: filtered };
          }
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

    const leakTail = leakStripper.flush();
    if (leakTail) {
      streamedText += leakTail;
      yield { type: "text_delta", delta: leakTail };
    }
    if (leakStripper.stripped && !streamedText.trim()) {
      yield { type: "text_delta", delta: leakNotice(leakStripper.names) };
    }

    for (const entry of [...pending.values()].sort((a, b) => a.index - b.index)) {
      yield { type: "tool_call", call: toToolCall(entry) };
    }
    if (usage) yield { type: "usage", usage };
    if (!sawDone && !stopReason) stopReason = "stop";
    yield { type: "done", stopReason };
  }
}

/**
 * 模型（DeepSeek 等）在未声明工具时会把自己的原生工具调用标记（<｜DSML｜ ...>）
 * 直接写进 content。这里做流式拦截：把这类块从正文里剥掉，避免原样透传给用户。
 * 同时记下被拦截的工具名，正文为空时给一句提示，而不是空白回复。
 */
const DSML_MARKERS = ["<｜DSML｜", "<|DSML|", "</｜DSML｜", "</|DSML|"];
const DSML_TAG_RE = /^<\/?[｜|]DSML[｜|]/;

class DsmlStripper {
  #buf = "";
  #mode: "text" | "open_tag" | "drop_to_gt" | "block" = "text";
  #blockTag = "";
  #blockText = "";
  stripped = false;
  names: string[] = [];

  push(delta: string): string {
    this.#buf += delta;
    return this.#drain(false);
  }

  flush(): string {
    const out = this.#drain(true);
    if (this.#mode === "block") {
      this.stripped = true;
      this.#recordBlock(this.#blockText + this.#buf);
      this.#buf = "";
      this.#blockText = "";
    } else if (this.#mode !== "text") {
      this.stripped = true;
      this.#buf = "";
    }
    this.#mode = "text";
    if (this.#buf) {
      const rest = this.#buf;
      this.#buf = "";
      return out + rest;
    }
    return out;
  }

  #recordBlock(text: string): void {
    for (const m of text.matchAll(/invoke\s+name="([^"]+)"/g)) this.names.push(m[1]);
  }

  #drain(final: boolean): string {
    let out = "";
    while (this.#buf.length > 0) {
      if (this.#mode === "text") {
        const i = this.#buf.indexOf("<");
        if (i < 0) {
          out += this.#buf;
          this.#buf = "";
          break;
        }
        if (i > 0) {
          out += this.#buf.slice(0, i);
          this.#buf = this.#buf.slice(i);
        }
        if (DSML_TAG_RE.test(this.#buf)) {
          const token = this.#buf.match(/^<\/?[｜|]DSML[｜|]/)![0];
          this.#buf = this.#buf.slice(token.length);
          this.stripped = true;
          if (token.startsWith("</")) {
            this.#mode = "drop_to_gt";
          } else {
            this.#mode = "open_tag";
            this.#blockText = "";
          }
          continue;
        }
        if (!final && DSML_MARKERS.some((m) => m.startsWith(this.#buf))) break;
        out += "<";
        this.#buf = this.#buf.slice(1);
        continue;
      }

      if (this.#mode === "open_tag") {
        const gt = this.#buf.indexOf(">");
        if (gt < 0) {
          if (final) {
            this.stripped = true;
            this.#blockText += this.#buf;
            this.#buf = "";
          }
          break;
        }
        const tag = this.#buf.slice(0, gt).trim();
        this.#buf = this.#buf.slice(gt + 1);
        this.#blockText += `<${tag}>`;
        const word = tag.match(/^[A-Za-z_]+/)?.[0] ?? "";
        if (word === "calls" || word === "invoke") {
          this.#mode = "block";
          this.#blockTag = word;
        } else {
          this.#mode = "text";
        }
        continue;
      }

      if (this.#mode === "block") {
        const close = new RegExp(`</[｜|]DSML[｜|]\\s*${this.#blockTag}\\s*>`);
        const m = this.#buf.match(close);
        if (m && m.index !== undefined) {
          this.#blockText += this.#buf.slice(0, m.index);
          this.#buf = this.#buf.slice(m.index + m[0].length);
          this.#recordBlock(this.#blockText);
          this.#blockText = "";
          this.#mode = "text";
          continue;
        }
        if (final) {
          this.#recordBlock(this.#blockText + this.#buf);
          this.#blockText = "";
          this.#buf = "";
          break;
        }
        // 保留可能跨块的闭合标记尾巴，其余丢弃
        if (this.#buf.length > 64) {
          const cut = this.#buf.length - 64;
          this.#blockText += this.#buf.slice(0, cut);
          if (this.#blockText.length > 4000) this.#blockText = this.#blockText.slice(-4000);
          this.#buf = this.#buf.slice(cut);
        }
        break;
      }

      // drop_to_gt：丢弃孤立闭合标记到下一个 '>'
      const gt = this.#buf.indexOf(">");
      if (gt < 0) {
        if (final) {
          this.#buf = "";
        } else if (this.#buf.length > 64) {
          this.#buf = this.#buf.slice(-64);
        }
        break;
      }
      this.#buf = this.#buf.slice(gt + 1);
      this.#mode = "text";
    }
    return out;
  }
}

function leakNotice(names: string[]): string {
  const uniq = [...new Set(names.filter(Boolean))];
  if (uniq.length > 0) return `（模型试图调用未接入的工具 ${uniq.join("、")}，已拦截）`;
  return "（模型输出了未声明的工具调用，已拦截）";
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
  const reasoning = typeof message.reasoning_content === "string"
    ? message.reasoning_content
    : typeof message.reasoning === "string"
      ? message.reasoning
      : "";
  if (reasoning) yield { type: "reasoning_delta", delta: reasoning };
  if (typeof message.content === "string" && message.content) {
    const stripper = new DsmlStripper();
    const text = stripper.push(message.content) + stripper.flush();
    if (text) yield { type: "text_delta", delta: text };
    if (stripper.stripped && !text.trim()) yield { type: "text_delta", delta: leakNotice(stripper.names) };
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
  const cause = describeFetchCause(out);
  if (cause && !out.message.includes(cause)) out.message = `${out.message}: ${cause}`;
  if (out.retryable === undefined) out.retryable = true;
  return out;
}

/** fetch 的 TypeError 只带一句 "fetch failed"，把底层原因（ECONNREFUSED/超时/域名解析等）拼进错误消息。 */
function describeFetchCause(err: Error): string | undefined {
  const seen = new Set<unknown>();
  const parts: string[] = [];
  const visit = (value: unknown, depth: number) => {
    if (!value || depth > 4 || seen.has(value) || parts.length >= 4) return;
    seen.add(value);
    if (typeof value === "object" && Array.isArray((value as any).errors)) {
      for (const item of (value as any).errors) visit(item, depth + 1);
      return;
    }
    const raw = value instanceof Error
      ? value.message
      : typeof (value as any)?.message === "string"
        ? (value as any).message
        : String(value);
    const code = typeof (value as any)?.code === "string" ? (value as any).code : "";
    const text = raw && raw !== code
      ? (code && !raw.includes(code) ? `${code} ${raw}` : raw)
      : code;
    if (text && !parts.includes(text)) parts.push(text);
    if ((value as any)?.cause) visit((value as any).cause, depth + 1);
  };
  visit((err as any).cause, 0);
  return parts.length ? parts.join("; ") : undefined;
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
