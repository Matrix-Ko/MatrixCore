import type { Channel, EventEnvelope, EventType } from "../model/types.ts";
import type { Logger } from "../lifecycle/logger.ts";
import type { KernelHealth } from "../kernel.ts";

/** 适配器只能通过这个上下文与内核交互，不允许直接碰总线或会话存储。 */
export interface AdapterContext {
  emit(type: EventType, payload: unknown, opts?: { sessionId?: string; channel?: EventEnvelope["channel"] }): void;
  subscribe(handler: (event: EventEnvelope) => void): () => void;
  log: Logger;
  health(): KernelHealth;
  /** 取消该通道当前在途回合；返回是否确实取消了一个回合 */
  cancelChannel(channel: Channel): boolean;
  /** 适配器可请求内核优雅退出（如输入流结束） */
  requestStop(reason?: string): void;
}

export interface ProtocolAdapter {
  /** 协议唯一名，用于路由与健康检查 */
  readonly name: string;
  start(ctx: AdapterContext): void | Promise<void>;
  stop(): void | Promise<void>;
}

export type AdapterFactory = () => ProtocolAdapter;

/** 适配器注册表：支持静态注册，也供运行时按名称查找。 */
export class AdapterRegistry {
  #adapters = new Map<string, ProtocolAdapter>();

  register(adapter: ProtocolAdapter): void {
    if (this.#adapters.has(adapter.name)) {
      throw new Error(`adapter already registered: ${adapter.name}`);
    }
    this.#adapters.set(adapter.name, adapter);
  }

  get(name: string): ProtocolAdapter | undefined {
    return this.#adapters.get(name);
  }

  list(): ProtocolAdapter[] {
    return [...this.#adapters.values()];
  }
}
