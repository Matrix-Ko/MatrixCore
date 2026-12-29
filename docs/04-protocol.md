# 协议适配器规范

内核只通过 `ProtocolAdapter` 接口与外部协议通信，适配器只能使用 `AdapterContext`：

- `emit(type, payload, { channel, sessionId })`：发入站事件；适配器不直接碰总线/会话表。
- `subscribe(handler)`：订阅内核事件（`outbound.delta`、`outbound.message`、`turn.*` 等），按 `event.channel.protocol === adapter.name` 过滤。
- `health()`：取内核健康状态。
- `cancelChannel(channel)`：取消该通道当前在途回合，返回是否命中。
- `requestStop(reason)`：请求宿主优雅退出。
- `log`：带适配器名的结构化日志。

## 内置适配器

### CLI（`cli`）

- 通道：`{ protocol: "cli", channelId: "stdin" }`
- stdin 一行一条入站消息；stdout 只输出回复正文，流式时逐字输出、结束后换行。
- EOF 触发优雅退出：等在途回合收尾后退出。

### HTTP 桥接（`http`，默认 `127.0.0.1:8799`）

- `POST /v1/messages`
  ```json
  {"channelId":"room-1","text":"你好","messageId":"可选","systemPrompt":"可选本轮系统提示","meta":{},"replyUrl":"可选 webhook"}
  ```
  返回 `202 {"accepted":true}`；缺 `channelId`/`text` 返回 400；超限返回 429。`systemPrompt` 只注入本轮的模型上下文，不写入会话历史。
- `GET /v1/events?channelId=room-1`：SSE 流，事件 `outbound.delta` / `outbound.reasoning` / `outbound.message` / `tool.started` / `tool.finished` / `turn.finished`，数据为 `{type,sessionId,channel,payload}`；15 秒心跳。`outbound.reasoning` 为模型思考增量 `{delta}`；`outbound.message` 为 `{text,reasoning?}`（`reasoning` 是本轮累计思考）；工具进度事件 payload：`tool.started` 为 `{callId,name,args}`，`tool.finished` 为 `{callId,name,status:"ok"|"error",durationMs,preview?,error?}`；`turn.finished` 为 `{turnId,status:"done"|"failed"|"cancelled",durationMs,error?,usage?,stopReason?}`。
- `POST /v1/cancel` `{"channelId":"room-1"}`：取消该通道当前在途回合，返回 `200 {"cancelled":true|false}`。
- `GET /v1/capabilities`（需鉴权）：`{protocol,basePath,features:{messages,events,cancel,systemPrompt}}`，用于验证 Bearer token。
- `GET /health`：`{status,version,uptimeMs,adapters,sessions,pendingTurns}`；`pendingTurns` 是当前仍有排队或进行中回合的会话数，回合收尾（成功、失败或取消）后归零。
- 可选 `Authorization: Bearer <MATRIXCORE_HTTP_TOKEN>`。
- 限流：`MATRIXCORE_HTTP_RATE_LIMIT`（每通道每分钟，默认 120，0 关闭）。

### MatrixBot（`matrixbot`，默认 `127.0.0.1:8800`）

与 HTTP 适配器同一实现，协议名 `matrixbot`，路径前缀 `/matrixbot/v1`，可和 `http` 同时挂载。MatrixBot 侧通过 `matrixcore` 连接类型（`server/src/backends/matrixcoreCompat.ts`）桥接：会话存档在 MatrixBot 的 `local_sessions` / `local_messages`，每轮请求携带 MatrixBot 组好的 `systemPrompt`，SSE 增量/工具进度/回合结束事件翻译为 Hermes 兼容事件。内核不依赖 MatrixBot 源码和数据库。

## 多适配器

`--adapter` 可重复传入，同一内核实例挂多个适配器；会话按 `protocol:channelId` 隔离，事件按 `channel.protocol` 分流。
