import { EventBus } from "./bus/bus.ts";
import { Logger } from "./lifecycle/logger.ts";
import type { AdapterContext, ProtocolAdapter } from "./protocol/adapter.ts";
import { newId, SessionStore } from "./session/sessions.ts";
import { TurnRunner, type TurnRunnerOptions } from "./runtime/runner.ts";
import { resolveLimits, type HarnessLimits } from "./runtime/limits.ts";
import { addUsage, emptyUsage, type ModelPort, type TokenUsage } from "./ports/model.ts";
import type { ToolPort } from "./ports/tool.ts";
import type { PromptPort } from "./ports/prompt.ts";
import type { PolicyPort } from "./ports/policy.ts";
import type { ContextPort } from "./ports/context.ts";
import type { StorePort } from "./ports/store.ts";
import type {
  Session,
  EventEnvelope,
  InboundMessagePayload,
  Message,
  OutboundDeltaPayload,
  OutboundMessagePayload,
  OutboundReasoningPayload,
  ToolProgressPayload,
  Channel,
} from "./model/types.ts";

/** 回合处理器：不接模型时可用回显或自定义函数。 */
export type Responder = (input: {
  sessionId: string;
  agentId: string;
  text: string;
  meta?: Record<string, unknown>;
}) => Promise<string> | string;

export interface KernelOptions {
  logger?: Logger;
  agentId?: string;
  /** 回显/自定义处理器；传了 model 时忽略 */
  responder?: Responder;
  model?: ModelPort;
  modelName?: string;
  tool?: ToolPort;
  /** 工具完整输出落盘目录，默认 ~/.matrixcore/tool-outputs */
  toolOutputDir?: string;
  prompt?: PromptPort;
  policy?: PolicyPort;
  context?: ContextPort;
  store?: StorePort;
  /** Harness 边界限制；可只传需要覆盖的项 */
  limits?: Partial<HarnessLimits>;
  maxIterations?: number;
  maxToolResultChars?: number;
  /** 不传时使用默认回显处理器 */
  echoResponder?: boolean;
  /** 模型流式文本回调（在 outbound.delta 事件之外额外观察） */
  onDelta?: (sessionId: string, delta: string) => void;
  /** 模型思考过程回调（在 outbound.reasoning 事件之外额外观察） */
  onReasoning?: (sessionId: string, delta: string) => void;
  /** 适配器请求停止时回调，由宿主进程决定如何退出 */
  onStopRequest?: (reason?: string) => void;
}

export interface KernelHealth {
  status: "ok" | "degraded";
  version: string;
  uptimeMs: number;
  adapters: string[];
  sessions: number;
  pendingTurns: number;
}

const echoResponder: Responder = ({ text }) => text;

export class Kernel {
  readonly bus: EventBus;
  readonly sessions: SessionStore;
  readonly log: Logger;
  readonly agentId: string;
  readonly limits: HarnessLimits;
  readonly runner?: TurnRunner;
  #adapters: ProtocolAdapter[] = [];
  #responder: Responder;
  #modelMode: boolean;
  #startedAt = 0;
  #running = false;
  #queues = new Map<string, Promise<void>>();
  #queueDepth = new Map<string, number>();
  #controllers = new Map<string, AbortController>();
  #onDelta?: (sessionId: string, delta: string) => void;
  #onReasoning?: (sessionId: string, delta: string) => void;
  #onStopRequest?: (reason?: string) => void;

  constructor(opts: KernelOptions = {}) {
    this.log = opts.logger ?? new Logger("info");
    this.agentId = opts.agentId ?? "default";
    this.#onDelta = opts.onDelta;
    this.#onReasoning = opts.onReasoning;
    this.#onStopRequest = opts.onStopRequest;
    this.sessions = new SessionStore(opts.store);
    this.#modelMode = !!opts.model;
    this.limits = resolveLimits(opts.limits, {
      ...(opts.maxIterations !== undefined ? { maxIterations: opts.maxIterations } : {}),
      ...(opts.maxToolResultChars !== undefined ? { maxToolResultChars: opts.maxToolResultChars } : {}),
    });

    if (opts.model) {
      const runnerOpts: TurnRunnerOptions = {
        model: opts.model,
        modelName: opts.modelName,
        tool: opts.tool,
        prompt: opts.prompt,
        policy: opts.policy,
        context: opts.context,
        logger: this.log,
        toolOutputDir: opts.toolOutputDir,
        limits: this.limits,
      };
      this.runner = new TurnRunner(runnerOpts);
    }
    this.#responder = opts.responder
      ?? (opts.model ? async () => { throw new Error("model mode should use runner"); } : echoResponder);

    this.bus = new EventBus((err, event) => {
      this.log.error("bus handler failed", { eventType: event.type, error: String(err) });
    });
    this.#unsubscribers.push(
      this.bus.on("inbound.message", (event) => this.#enqueue(event)),
    );
  }

  #unsubscribers: Array<() => void> = [];

  async #enqueue(event: EventEnvelope): Promise<void> {
    if (!this.#running) {
      this.log.warn("kernel not running, inbound dropped", { eventId: event.id });
      return;
    }
    if (!event.channel) {
      this.log.warn("inbound message without channel, dropped", { eventId: event.id });
      return;
    }
    const { session, created } = this.sessions.getOrCreate(event.channel, this.agentId);
    const depth = this.#queueDepth.get(session.id) ?? 0;
    if (depth >= this.limits.maxQueueDepth) {
      this.log.warn("session queue full, inbound dropped", { sessionId: session.id, eventId: event.id, depth });
      await this.bus.emit({
        id: newId("evt"),
        type: "outbound.message",
        ts: Date.now(),
        sessionId: session.id,
        channel: event.channel,
        payload: {
          text: `消息排队过多（上限 ${this.limits.maxQueueDepth} 条），请稍后再试`,
          meta: { error: true, dropped: true },
        } satisfies OutboundMessagePayload,
      });
      await this.bus.emit({
        id: newId("evt"),
        type: "turn.finished",
        ts: Date.now(),
        sessionId: session.id,
        channel: event.channel,
        payload: { turnId: newId("turn"), status: "failed", error: "queue full", durationMs: 0 },
      });
      return;
    }
    this.#queueDepth.set(session.id, depth + 1);

    const prev = this.#queues.get(session.id) ?? Promise.resolve();
    const next = prev
      .then(() => this.#processInbound(event, session, created))
      .catch((err) => this.log.error("session queue failed", { sessionId: session.id, error: String(err) }));
    // 队尾清理，避免空闲会话长期占位
    const tail = next.finally(() => {
      const current = (this.#queueDepth.get(session.id) ?? 1) - 1;
      if (current <= 0) this.#queueDepth.delete(session.id);
      else this.#queueDepth.set(session.id, current);
      if (this.#queues.get(session.id) === tail) this.#queues.delete(session.id);
    });
    this.#queues.set(session.id, tail);
    await next;
  }

  async #processInbound(event: EventEnvelope, session: Session, isNewSession: boolean): Promise<void> {
    const channel = event.channel!;
    const payload = event.payload as InboundMessagePayload;
    if (isNewSession) {
      await this.bus.emit({
        id: newId("evt"),
        type: "session.created",
        ts: Date.now(),
        sessionId: session.id,
        channel,
        payload: { sessionId: session.id, agentId: this.agentId },
      });
    }

    const turnId = newId("turn");
    const startedAt = Date.now();
    const inputText = typeof payload.text === "string" ? payload.text : "";
    if (inputText.length > this.limits.maxInputChars) {
      this.log.warn("input too long, rejected", { sessionId: session.id, turnId, chars: inputText.length, max: this.limits.maxInputChars });
      await this.bus.emit({
        id: newId("evt"),
        type: "outbound.message",
        ts: Date.now(),
        sessionId: session.id,
        channel,
        payload: {
          text: `输入过长（${inputText.length} 字符，上限 ${this.limits.maxInputChars}），已拒绝`,
          meta: { error: true },
        } satisfies OutboundMessagePayload,
      });
      await this.bus.emit({
        id: newId("evt"),
        type: "turn.finished",
        ts: Date.now(),
        sessionId: session.id,
        channel,
        payload: { turnId, status: "failed", error: "input too long", durationMs: Date.now() - startedAt },
      });
      return;
    }

    const userMessage: Message = {
      id: payload.messageId ?? newId("msg"),
      sessionId: session.id,
      role: "user",
      content: [{ type: "text", text: inputText }],
      createdAt: Date.now(),
      meta: payload.meta,
    };
    this.sessions.appendMessage(session, userMessage);

    await this.bus.emit({
      id: newId("evt"),
      type: "turn.started",
      ts: startedAt,
      sessionId: session.id,
      channel,
      payload: { turnId, sessionId: session.id },
    });

    const controller = new AbortController();
    this.#controllers.set(session.id, controller);

    try {
      let text: string;
      let usage: TokenUsage | undefined;
      let iterations: number | undefined;
      let reasoning: string | undefined;
      let modelStopReason: string | undefined;
      if (this.#modelMode && this.runner) {
        const result = await this.runner.run({
          session,
          agentId: this.agentId,
          channel,
          ...(typeof payload.systemPrompt === "string" && payload.systemPrompt.trim() ? { systemPrompt: payload.systemPrompt } : {}),
          signal: controller.signal,
          onDelta: (delta) => {
            this.#onDelta?.(session.id, delta);
            void this.bus.emit({
              id: newId("evt"),
              type: "outbound.delta",
              ts: Date.now(),
              sessionId: session.id,
              channel,
              payload: { delta, replyTo: userMessage.id } satisfies OutboundDeltaPayload,
            });
          },
          onReasoning: (delta) => {
            this.#onReasoning?.(session.id, delta);
            void this.bus.emit({
              id: newId("evt"),
              type: "outbound.reasoning",
              ts: Date.now(),
              sessionId: session.id,
              channel,
              payload: { delta, replyTo: userMessage.id } satisfies OutboundReasoningPayload,
            });
          },
          onToolStart: (call) => {
            void this.bus.emit({
              id: newId("evt"),
              type: "tool.started",
              ts: Date.now(),
              sessionId: session.id,
              channel,
              payload: { callId: call.id, name: call.name, args: call.arguments } satisfies ToolProgressPayload,
            });
          },
          onToolFinish: (call, toolResult, durationMs) => {
            void this.bus.emit({
              id: newId("evt"),
              type: "tool.finished",
              ts: Date.now(),
              sessionId: session.id,
              channel,
              payload: {
                callId: call.id,
                name: call.name,
                status: toolResult.isError ? "error" : "ok",
                durationMs,
                preview: truncatePreview(outputToText(toolResult.output)),
                ...(toolResult.isError ? { error: truncateError(outputToText(toolResult.output)) } : {}),
              } satisfies ToolProgressPayload,
            });
          },
        });
        for (const message of result.messages) this.sessions.appendMessage(session, message);
        text = result.text;
        usage = result.usage;
        iterations = result.iterations;
        reasoning = result.reasoning || undefined;
        modelStopReason = result.stopReason;
        this.#recordUsage(session, usage);
      } else {
        text = await this.#runResponder({ sessionId: session.id, agentId: this.agentId, text: inputText, meta: payload.meta }, controller.signal);
        const assistantMessage: Message = {
          id: newId("msg"),
          sessionId: session.id,
          role: "assistant",
          content: [{ type: "text", text }],
          createdAt: Date.now(),
        };
        this.sessions.appendMessage(session, assistantMessage);
      }

      await this.bus.emit({
        id: newId("evt"),
        type: "outbound.message",
        ts: Date.now(),
        sessionId: session.id,
        channel,
        payload: {
          text,
          replyTo: userMessage.id,
          ...(reasoning ? { reasoning } : {}),
        } satisfies OutboundMessagePayload,
      });
      const durationMs = Date.now() - startedAt;
      await this.bus.emit({
        id: newId("evt"),
        type: "turn.finished",
        ts: Date.now(),
        sessionId: session.id,
        channel,
        payload: {
          turnId,
          status: "done",
          durationMs,
          ...(iterations !== undefined ? { iterations } : {}),
          ...(usage ? { usage } : {}),
          ...(modelStopReason ? { stopReason: modelStopReason } : {}),
        },
      });
      if (usage) {
        this.log.info("turn finished", {
          sessionId: session.id,
          turnId,
          durationMs,
          iterations,
          ...(modelStopReason ? { stopReason: modelStopReason } : {}),
          promptTokens: usage.promptTokens,
          completionTokens: usage.completionTokens,
          cachedTokens: usage.cachedTokens ?? 0,
          reasoningTokens: usage.reasoningTokens ?? 0,
        });
      }
    } catch (err) {
      const aborted = (err as Error)?.name === "AbortError" || controller.signal.aborted;
      const status = aborted ? "cancelled" : "failed";
      // 失败/取消时保留本轮已经产生的助手消息与工具结果，下一轮仍能看到做过什么
      const partial = (err as Error & { partialMessages?: Message[] })?.partialMessages;
      if (Array.isArray(partial) && partial.length > 0) {
        for (const message of partial) this.sessions.appendMessage(session, message);
      }
      this.log.error("turn failed", { sessionId: session.id, turnId, status, error: String(err) });
      if (!aborted) {
        await this.bus.emit({
          id: newId("evt"),
          type: "outbound.message",
          ts: Date.now(),
          sessionId: session.id,
          channel,
          payload: { text: `运行出错：${truncateError(errorMessage(err))}`, replyTo: userMessage.id, meta: { error: true } },
        });
      }
      await this.bus.emit({
        id: newId("evt"),
        type: "turn.finished",
        ts: Date.now(),
        sessionId: session.id,
        channel,
        payload: { turnId, status, error: String(err), durationMs: Date.now() - startedAt },
      });
    } finally {
      if (this.#controllers.get(session.id) === controller) this.#controllers.delete(session.id);
    }
  }

  #recordUsage(session: Session, usage: TokenUsage): void {
    const previous = session.meta?.usage as Partial<TokenUsage> | undefined;
    const cumulative = previous ? addUsage({ ...emptyUsage(), ...previous }, usage) : addUsage(emptyUsage(), usage);
    session.meta = {
      ...session.meta,
      usage: cumulative,
      turns: (Number(session.meta?.turns) || 0) + 1,
    };
    this.sessions.save(session);
  }

  async #runResponder(input: Parameters<Responder>[0], signal: AbortSignal): Promise<string> {
    const timeoutMs = this.limits.turnTimeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`turn timeout after ${timeoutMs}ms`)), timeoutMs);
    });
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => {
        const err = new Error("turn aborted");
        err.name = "AbortError";
        reject(err);
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([Promise.resolve(this.#responder(input)), timeout, aborted]);
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  /** 取消某个会话当前回合 */
  cancel(sessionId: string): boolean {
    const controller = this.#controllers.get(sessionId);
    if (!controller) return false;
    controller.abort();
    return true;
  }

  /** 按通道取消当前回合（供协议适配器调用） */
  cancelChannel(channel: Channel): boolean {
    const session = this.sessions.findByChannel(channel);
    if (!session) return false;
    return this.cancel(session.id);
  }

  #contextFor(adapter: ProtocolAdapter): AdapterContext {
    return {
      emit: (type, payload, opts = {}) => {
        const event: EventEnvelope = {
          id: newId("evt"),
          type,
          ts: Date.now(),
          sessionId: opts.sessionId,
          channel: opts.channel,
          payload,
        };
        // 适配器 emit 不阻塞调用方；错误走总线日志
        void this.bus.emit(event);
      },
      subscribe: (handler) => this.bus.on("*", handler),
      log: this.log.child({ adapter: adapter.name }),
      health: () => this.health(),
      cancelChannel: (channel) => this.cancelChannel(channel),
      requestStop: (reason) => this.#onStopRequest?.(reason),
    };
  }

  async use(adapter: ProtocolAdapter): Promise<this> {
    this.#adapters.push(adapter);
    this.log.info("adapter registered", { adapter: adapter.name });
    return this;
  }

  async start(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    this.#startedAt = Date.now();
    for (const adapter of this.#adapters) {
      try {
        await adapter.start(this.#contextFor(adapter));
        this.log.info("adapter started", { adapter: adapter.name });
      } catch (err) {
        this.log.error("adapter start failed", { adapter: adapter.name, error: String(err) });
      }
    }
  }

  async stop(): Promise<void> {
    if (!this.#running) return;
    this.#running = false;
    // 先等在途回合自然收尾（适配器仍保持出站订阅，回复能送达），超时强制取消
    const pending = Promise.allSettled([...this.#queues.values()]);
    const timedOut = await raceTimeout(pending.then(() => true), this.limits.shutdownTimeoutMs);
    if (!timedOut) {
      this.log.warn("shutdown timeout, aborting in-flight turns", {
        active: this.#controllers.size,
        timeoutMs: this.limits.shutdownTimeoutMs,
      });
      for (const controller of this.#controllers.values()) controller.abort();
      await raceTimeout(pending.then(() => true), 2000);
    }
    for (const adapter of [...this.#adapters].reverse()) {
      try {
        await adapter.stop();
      } catch (err) {
        this.log.warn("adapter stop failed", { adapter: adapter.name, error: String(err) });
      }
    }
  }

  health(): KernelHealth {
    const expected = this.#adapters.length;
    const running = this.#running && expected > 0;
    return {
      status: running ? "ok" : "degraded",
      version: "0.1.0",
      uptimeMs: this.#startedAt ? Date.now() - this.#startedAt : 0,
      adapters: this.#adapters.map((a) => a.name),
      sessions: this.sessions.count(),
      pendingTurns: this.#queues.size,
    };
  }
}

async function raceTimeout(promise: Promise<boolean>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function outputToText(output: unknown): string {
  if (typeof output === "string") return output;
  try {
    return JSON.stringify(output ?? "");
  } catch {
    return String(output);
  }
}

function truncateError(message: string): string {
  return message.length > 300 ? message.slice(0, 300) + "…" : message;
}

function truncatePreview(message: string, max = 2000): string {
  return message.length > max ? message.slice(0, max) + "…" : message;
}

export type { Channel };
