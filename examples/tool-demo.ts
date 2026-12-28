// 最小可运行示例：进程内装配内核 + 自定义协议适配器 + 假模型 + 自定义工具端口。
// 不联网、不需要密钥、零依赖：node examples/tool-demo.ts
import { Kernel } from "../packages/kernel/src/kernel.ts";
import { Logger } from "../packages/kernel/src/lifecycle/logger.ts";
import type { ModelPort, ModelEvent } from "../packages/kernel/src/ports/model.ts";
import type { ToolPort } from "../packages/kernel/src/ports/tool.ts";
import type { AdapterContext, ProtocolAdapter } from "../packages/kernel/src/protocol/adapter.ts";

// 1) 假模型：第一轮要求调用 add 工具，第二轮把工具结果说成一句话。
function scriptedModel(): ModelPort {
  let round = 0;
  return {
    async *chat(req): AsyncIterable<ModelEvent> {
      round++;
      if (round === 1) {
        yield { type: "tool_call", call: { id: "call_1", name: "add", arguments: { a: 2, b: 3 } } };
        yield { type: "done" };
        return;
      }
      const toolMsg = [...req.messages].reverse().find((m) => m.role === "tool");
      for (const ch of `结果是 ${toolMsg?.content ?? "?"}`) yield { type: "text_delta", delta: ch };
      yield { type: "usage", usage: { promptTokens: 12, completionTokens: 6, totalTokens: 18 } };
      yield { type: "done" };
    },
  };
}

// 2) 自定义工具端口：真实工具放在内核外，内核只认 ToolPort 接口。
const addTool: ToolPort = {
  listTools: () => [{
    name: "add",
    description: "两数相加",
    parameters: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] },
  }],
  execute: (call) => {
    const { a, b } = call.arguments as { a: number; b: number };
    return { callId: call.id, name: call.name, output: { sum: a + b } };
  },
};

// 3) 自定义协议适配器：走 AdapterContext，不直接碰总线。
class PrintAdapter implements ProtocolAdapter {
  readonly name = "print";
  #ctx?: AdapterContext;
  #onDone?: () => void;
  constructor(onDone: () => void) { this.#onDone = onDone; }
  start(ctx: AdapterContext): void {
    this.#ctx = ctx;
    ctx.subscribe((event) => {
      if (event.channel?.protocol !== this.name) return;
      if (event.type === "outbound.message") {
        const text = (event.payload as { text: string }).text;
        console.log(`回复：${text}`);
      }
      if (event.type === "turn.finished") this.#onDone?.();
    });
  }
  send(text: string): void {
    this.#ctx?.emit("inbound.message", { text }, { channel: { protocol: this.name, channelId: "demo" } });
  }
  stop(): void {}
}

const kernel = new Kernel({
  logger: new Logger("error", () => {}),
  model: scriptedModel(),
  modelName: "demo-model",
  tool: addTool,
});

let resolveDone: () => void;
const done = new Promise<void>((r) => { resolveDone = r; });
const adapter = new PrintAdapter(() => resolveDone());

await kernel.use(adapter);
await kernel.start();
adapter.send("2 加 3 等于几");
await done;
await kernel.stop();
