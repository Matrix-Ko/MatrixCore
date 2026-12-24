export type LogLevel = "debug" | "info" | "warn" | "error";

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/** 结构化日志：一行一条 JSON，字段统一 ts/level/msg。 */
export class Logger {
  #level: number;
  #out: (line: string) => void;

  constructor(level: LogLevel = "info", out: (line: string) => void = (line) => process.stderr.write(line + "\n")) {
    this.#level = ORDER[level];
    this.#out = out;
  }

  child(fields: Record<string, unknown>): Logger {
    const parent = this;
    const make = (level: LogLevel, msg: string, extra?: Record<string, unknown>) => {
      if (ORDER[level] < parent.#level) return;
      const record = { ts: new Date().toISOString(), level, msg, ...fields, ...extra };
      parent.#out(JSON.stringify(record));
    };
    return {
      debug: (msg, extra) => make("debug", msg, extra),
      info: (msg, extra) => make("info", msg, extra),
      warn: (msg, extra) => make("warn", msg, extra),
      error: (msg, extra) => make("error", msg, extra),
    } as Logger;
  }

  debug(msg: string, extra?: Record<string, unknown>) { this.#log("debug", msg, extra); }
  info(msg: string, extra?: Record<string, unknown>) { this.#log("info", msg, extra); }
  warn(msg: string, extra?: Record<string, unknown>) { this.#log("warn", msg, extra); }
  error(msg: string, extra?: Record<string, unknown>) { this.#log("error", msg, extra); }

  #log(level: LogLevel, msg: string, extra?: Record<string, unknown>) {
    if (ORDER[level] < this.#level) return;
    this.#out(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...extra }));
  }
}
