import type { Channel, Message, Session } from "../model/types.ts";
import type { StorePort } from "../ports/store.ts";

let counter = 0;
export function newId(prefix: string): string {
  counter = (counter + 1) % 1_000_000;
  return `${prefix}_${Date.now().toString(36)}_${counter.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/** 会话表：内存索引 + 可选 StorePort 持久化，重启后从 Store 恢复。 */
export class SessionStore {
  #sessions = new Map<string, Session>();
  #byChannel = new Map<string, string>();
  #store?: StorePort;

  constructor(store?: StorePort) {
    this.#store = store;
    if (store) {
      for (const session of store.loadSessions()) {
        this.#sessions.set(session.id, session);
        if (session.channel) this.#byChannel.set(SessionStore.channelKey(session.channel), session.id);
      }
    }
  }

  static channelKey(channel: Channel): string {
    return `${channel.protocol}:${channel.channelId}`;
  }

  getOrCreate(channel: Channel, agentId: string): { session: Session; created: boolean } {
    const key = SessionStore.channelKey(channel);
    const existingId = this.#byChannel.get(key);
    if (existingId) {
      const existing = this.#sessions.get(existingId)!;
      return { session: existing, created: false };
    }
    const now = Date.now();
    const session: Session = {
      id: newId("ses"),
      agentId,
      channel,
      createdAt: now,
      updatedAt: now,
      messages: [],
    };
    this.#sessions.set(session.id, session);
    this.#byChannel.set(key, session.id);
    this.#store?.saveSession(session);
    return { session, created: true };
  }

  get(id: string): Session | undefined {
    return this.#sessions.get(id);
  }

  findByChannel(channel: Channel): Session | undefined {
    const id = this.#byChannel.get(SessionStore.channelKey(channel));
    return id ? this.#sessions.get(id) : undefined;
  }

  appendMessage(session: Session, message: Message): void {
    session.messages.push(message);
    session.updatedAt = Date.now();
    this.#store?.saveMessage(session.id, message);
  }

  save(session: Session): void {
    session.updatedAt = Date.now();
    this.#store?.saveSession(session);
  }

  count(): number {
    return this.#sessions.size;
  }

  list(): Session[] {
    return [...this.#sessions.values()];
  }
}
