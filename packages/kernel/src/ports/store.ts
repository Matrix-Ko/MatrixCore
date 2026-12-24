import type { Message, Session } from "../model/types.ts";

/** 持久化端口：会话与消息的读写，内核不关心底层存储。 */
export interface StorePort {
  loadSessions(): Session[];
  saveSession(session: Session): void;
  saveMessage(sessionId: string, message: Message): void;
  close?(): void;
}
