import type { EventEnvelope, EventType } from "../model/types.ts";

type Handler = (event: EventEnvelope) => void | Promise<void>;

/** 轻量事件总线：按事件类型订阅，另有通配订阅；单个订阅者出错不影响其他订阅者。 */
export class EventBus {
  #handlers = new Map<string, Set<Handler>>();
  #any = new Set<Handler>();
  #onError: (err: unknown, event: EventEnvelope) => void;

  constructor(onError?: (err: unknown, event: EventEnvelope) => void) {
    this.#onError = onError ?? (() => {});
  }

  on(type: EventType | "*", handler: Handler): () => void {
    if (type === "*") {
      this.#any.add(handler);
      return () => this.#any.delete(handler);
    }
    let set = this.#handlers.get(type);
    if (!set) {
      set = new Set();
      this.#handlers.set(type, set);
    }
    set.add(handler);
    return () => set!.delete(handler);
  }

  async emit(event: EventEnvelope): Promise<void> {
    const targets = [...(this.#handlers.get(event.type) ?? []), ...this.#any];
    for (const handler of targets) {
      try {
        await handler(event);
      } catch (err) {
        this.#onError(err, event);
      }
    }
  }
}
