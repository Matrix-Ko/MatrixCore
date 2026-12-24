import { createInterface } from "node:readline";
import type { ProtocolAdapter, AdapterContext } from "../../../kernel/src/protocol/adapter.ts";
import type {
  EventEnvelope,
  OutboundDeltaPayload,
  OutboundMessagePayload,
} from "../../../kernel/src/model/types.ts";

export interface CliAdapterOptions {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
}

/** CLI 调试适配器：一行输入 = 一条入站消息；流式时逐字输出，结束后换行。 */
export class CliAdapter implements ProtocolAdapter {
  readonly name = "cli";
  #input: NodeJS.ReadableStream;
  #output: NodeJS.WritableStream;
  #rl?: ReturnType<typeof createInterface>;
  #unsub?: () => void;
  #streamed = false;

  constructor(opts: CliAdapterOptions = {}) {
    this.#input = opts.input ?? process.stdin;
    this.#output = opts.output ?? process.stdout;
  }

  start(ctx: AdapterContext): void {
    const rl = createInterface({ input: this.#input, crlfDelay: Infinity });
    this.#rl = rl;
    const channel = { protocol: "cli", channelId: "stdin" };

    rl.on("line", (line) => {
      const text = line.trim();
      if (!text) return;
      this.#streamed = false;
      ctx.emit("inbound.message", { text }, { channel });
    });

    this.#unsub = ctx.subscribe((event: EventEnvelope) => {
      if (event.channel?.protocol !== "cli") return;
      if (event.type === "outbound.delta") {
        const payload = event.payload as OutboundDeltaPayload;
        this.#output.write(payload.delta);
        this.#streamed = true;
        return;
      }
      if (event.type !== "outbound.message") return;
      const payload = event.payload as OutboundMessagePayload;
      if (this.#streamed) {
        this.#output.write("\n");
        // 流式输出到一半失败时，内核会再发一条带 meta.error 的 outbound.message；不能吞掉
        if (payload.meta?.error) this.#output.write(payload.text + "\n");
        this.#streamed = false;
      } else {
        this.#output.write(payload.text + "\n");
      }
    });

    rl.on("close", () => {
      ctx.requestStop("stdin closed");
    });
  }

  stop(): void {
    this.#unsub?.();
    this.#rl?.close();
  }
}

export function createAdapter(): ProtocolAdapter {
  return new CliAdapter();
}
