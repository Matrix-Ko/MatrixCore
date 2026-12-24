import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Message, Session } from "../model/types.ts";
import type { StorePort } from "../ports/store.ts";

/** SQLite 持久化：单文件、无第三方依赖（Node 24 内置 node:sqlite）。 */
export class SqliteStore implements StorePort {
  #db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path);
    this.#db.exec("PRAGMA busy_timeout = 5000;");
    if (path !== ":memory:") {
      this.#db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    }
    this.#migrate();
  }

  /** 基于 PRAGMA user_version 的顺序迁移，新增版本只追加不修改旧迁移。 */
  #migrate(): void {
    const migrations: Array<(db: DatabaseSync) => void> = [
      (db) => {
        db.exec(`
          CREATE TABLE IF NOT EXISTS sessions (
            id TEXT PRIMARY KEY,
            agent_id TEXT NOT NULL,
            channel_json TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            meta_json TEXT
          );
          CREATE TABLE IF NOT EXISTS messages (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            role TEXT NOT NULL,
            content_json TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            meta_json TEXT,
            seq INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_messages_session_seq ON messages(session_id, seq);
        `);
      },
    ];
    const row = this.#db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
    const current = Number(row?.user_version ?? 0);
    for (let version = current; version < migrations.length; version++) {
      this.#db.exec("BEGIN IMMEDIATE");
      try {
        migrations[version](this.#db);
        this.#db.exec(`PRAGMA user_version = ${version + 1}`);
        this.#db.exec("COMMIT");
      } catch (err) {
        this.#db.exec("ROLLBACK");
        throw err;
      }
    }
  }

  loadSessions(): Session[] {
    const rows = this.#db.prepare("SELECT * FROM sessions ORDER BY created_at ASC").all() as Array<Record<string, unknown>>;
    const messageStmt = this.#db.prepare("SELECT * FROM messages WHERE session_id = ? ORDER BY seq ASC");
    return rows.map((row) => {
      const id = String(row.id);
      const messages = (messageStmt.all(id) as Array<Record<string, unknown>>).map(rowToMessage);
      return {
        id,
        agentId: String(row.agent_id),
        channel: row.channel_json ? JSON.parse(String(row.channel_json)) : undefined,
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
        messages,
        meta: row.meta_json ? JSON.parse(String(row.meta_json)) : undefined,
      } satisfies Session;
    });
  }

  saveSession(session: Session): void {
    this.#db.prepare(`
      INSERT INTO sessions (id, agent_id, channel_json, created_at, updated_at, meta_json)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at, meta_json = excluded.meta_json
    `).run(
      session.id,
      session.agentId,
      session.channel ? JSON.stringify(session.channel) : null,
      session.createdAt,
      session.updatedAt,
      session.meta ? JSON.stringify(session.meta) : null,
    );
  }

  saveMessage(sessionId: string, message: Message): void {
    const row = this.#db.prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM messages WHERE session_id = ?")
      .get(sessionId) as { max_seq: number };
    const seq = Number(row?.max_seq ?? 0) + 1;
    this.#db.prepare(`
      INSERT OR REPLACE INTO messages (id, session_id, role, content_json, created_at, meta_json, seq)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      message.id,
      sessionId,
      message.role,
      JSON.stringify(message.content),
      message.createdAt,
      message.meta ? JSON.stringify(message.meta) : null,
      seq,
    );
    this.#db.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(Date.now(), sessionId);
  }

  close(): void {
    this.#db.close();
  }
}

function rowToMessage(row: Record<string, unknown>): Message {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    role: String(row.role) as Message["role"],
    content: JSON.parse(String(row.content_json)),
    createdAt: Number(row.created_at),
    meta: row.meta_json ? JSON.parse(String(row.meta_json)) : undefined,
  };
}
