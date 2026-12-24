import type { ModelPort } from "../../packages/kernel/src/ports/model.ts";

export function createModelPort(): ModelPort {
  return {
    async *chat(req) {
      const last = [...req.messages].reverse().find((m) => m.role === "user");
      const text = `收到：${last?.content ?? ""}`;
      for (const ch of text) yield { type: "text_delta", delta: ch };
      yield { type: "done" };
    },
  };
}
