import { HttpAdapter } from "../../http/src/adapter.ts";

/**
 * MatrixBot 协议适配器：走独立 HTTP 桥接协议，不依赖 MatrixBot 源码和数据库。
 * 路径前缀 /matrixbot，避免与通用 http 适配器同机部署时冲突。
 *
 *   POST /matrixbot/v1/messages        {channelId,text,messageId?,systemPrompt?,meta?,replyUrl?}
 *   GET  /matrixbot/v1/events?channelId=  SSE（含 outbound.delta、outbound.message、工具进度与 turn.finished）
 *   GET  /matrixbot/v1/capabilities    鉴权探测与能力清单
 *   POST /matrixbot/v1/cancel          {channelId}
 *   GET  /health
 */
export class MatrixBotAdapter extends HttpAdapter {
  constructor(opts: { host?: string; port?: number; token?: string; rateLimitPerMinute?: number } = {}) {
    super({
      host: opts.host,
      port: opts.port,
      token: opts.token,
      rateLimitPerMinute: opts.rateLimitPerMinute,
      protocolName: "matrixbot",
      basePath: "/matrixbot/v1",
    });
  }
}

export function createAdapter(env: NodeJS.ProcessEnv = process.env): MatrixBotAdapter {
  return new MatrixBotAdapter({
    host: env.MATRIXCORE_MATRIXBOT_HOST ?? "127.0.0.1",
    port: env.MATRIXCORE_MATRIXBOT_PORT ? Number(env.MATRIXCORE_MATRIXBOT_PORT) : 8800,
    token: env.MATRIXCORE_MATRIXBOT_TOKEN,
    rateLimitPerMinute: env.MATRIXCORE_MATRIXBOT_RATE_LIMIT ? Number(env.MATRIXCORE_MATRIXBOT_RATE_LIMIT) : undefined,
  });
}
