import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStore } from "../packages/kernel/src/store/sqlite.ts";
import { Kernel } from "../packages/kernel/src/kernel.ts";
import { Logger } from "../packages/kernel/src/lifecycle/logger.ts";
import type { ModelPort, ModelRequest } from "../packages/kernel/src/ports/model.ts";
import type { ProtocolAdapter, AdapterContext } from "../packages/kernel/src/protocol/adapter.ts";
import type { EventEnvelope } from "../packages/kernel/src/model/types.ts";

const silent = () => new Logger("error", () => {});
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

class Collect implements ProtocolAdapter {
  readonly name = "fake";
  ctx!: AdapterContext;
  events: EventEnvelope[] = [];
  start(ctx: AdapterContext) { this.ctx = ctx; ctx.subscribe((e) => { if (e.channel?.protocol === "fake") this.events.push(e); }); }
  stop() {}
  send(text: string) { this.ctx.emit("inbound.message", { text }, { channel: { protocol: "fake", channelId: "c1" } }); }
}

test("SQLite：重启后会话与消息恢复，上下文连续", async () => {
  const dir = mkdtempSync(join(tmpdir(), "matrixcore-test-"));
  const dbPath = join(dir, "core.db");
  try {
    const requests1: ModelRequest[] = [];
    const model1: ModelPort = {
      async *chat(req) {
        requests1.push(structuredClone(req));
        yield { type: "text_delta", delta: "第一轮回复" };
        yield { type: "done" };
      },
    };
    const store1 = new SqliteStore(dbPath);
    const kernel1 = new Kernel({ logger: silent(), model: model1, store: store1 });
    const a1 = new Collect();
    await kernel1.use(a1);
    await kernel1.start();
    a1.send("第一句");
    await tick();
    await kernel1.stop();
    assert.equal(kernel1.sessions.count(), 1);
    store1.close();

    const requests2: ModelRequest[] = [];
    const model2: ModelPort = {
      async *chat(req) {
        requests2.push(structuredClone(req));
        yield { type: "text_delta", delta: "第二轮回复" };
        yield { type: "done" };
      },
    };
    const store2 = new SqliteStore(dbPath);
    const kernel2 = new Kernel({ logger: silent(), model: model2, store: store2 });
    const a2 = new Collect();
    await kernel2.use(a2);
    await kernel2.start();
    assert.equal(kernel2.sessions.count(), 1);
    const restored = kernel2.sessions.list()[0];
    assert.equal(restored.messages.length, 2);
    a2.send("第二句");
    await tick();
    const msgs = requests2[0].messages.map((m) => `${m.role}:${m.content}`);
    assert.deepEqual(msgs, ["user:第一句", "assistant:第一轮回复", "user:第二句"]);
    assert.equal(kernel2.sessions.list()[0].messages.length, 4);
    await kernel2.stop();
    store2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
