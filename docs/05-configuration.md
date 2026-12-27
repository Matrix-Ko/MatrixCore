# 配置与运行

零第三方运行时依赖，Node.js 24+ 直接运行 TypeScript。

## 命令行参数

| 参数 | 说明 |
|---|---|
| `--adapter <模块路径>` | 可重复；默认 CLI 适配器 |
| `--model <模块路径>` | 模型端口模块，需导出 `createModelPort(env)` |
| `--agent <id>` | Agent 标识，默认 `default` 或 `MATRIXCORE_AGENT_ID` |
| `--db <路径>` | SQLite 文件路径，不传为内存存储 |
| `--log-level <级别>` | `debug` / `info` / `warn` / `error`，默认 `info`，日志写 stderr |

## 环境变量

模型（OpenAI 兼容网关，如 Matrix Token API）：

```
MATRIXCORE_MODEL_BASE_URL=http://127.0.0.1:8788/v1
MATRIXCORE_MODEL_NAME=MatrixFlash
MATRIXCORE_MODEL_API_KEY=<密钥，不写进代码>
MATRIXCORE_MODEL_TIMEOUT_MS=120000
MATRIXCORE_MODEL_HEADERS={"X-Extra":"..."}   # 可选
```

外部能力网关（提示词、skills、MCP 工具统一走它，内核不含具体能力）：

```
MATRIXCORE_CAPABILITY_BASE_URL=http://<gateway>/...
MATRIXCORE_CAPABILITY_TOKEN=<可选 Bearer>
MATRIXCORE_CAPABILITY_TIMEOUT_MS=30000
```

本地 Agent 工具（内核外的 `packages/external/capabilities/local-tools`，复刻 OpenCode 本地工具，按需开启；与外部能力网关同时配置时按工具名自动组合路由）：

```
MATRIXCORE_LOCAL_TOOLS=1                 # 1/on/true 开启，默认关闭
MATRIXCORE_TOOLS_WORKDIR=/home/user  # 工具默认工作目录，默认进程 cwd
MATRIXCORE_TOOLS_MAX_OUTPUT_CHARS=16000
MATRIXCORE_TOOLS_SHELL_TIMEOUT_MS=120000
MATRIXCORE_TOOLS_WEB_TIMEOUT_MS=30000
MATRIXCORE_SKILL_DIRS=/path/a:/path/b    # skill 工具扫描目录，默认 ~/.matrixbot/data/skills 等
MATRIXCORE_WEBSEARCH_ENDPOINT=https://www.bing.com/search?format=rss&count=8&q={query}
```

内置本地工具：`read`、`write`、`edit`、`patch`、`shell`/`bash`、`glob`、`grep`、`webfetch`、`websearch`（Bing RSS）、`todowrite`（按会话保存在内存）、`skill`（读取本地 SKILL.md）、`subagent`（同步子 Agent，不能再派生）。需要审批或白名单时用 `MATRIXCORE_TOOL_ALLOWLIST` / `MATRIXCORE_TOOL_DENYLIST` 约束。

长期记忆工具（内核外的 `packages/external/capabilities/matrix-memory`，对接 MatrixBot 全平台共用的 matrix-memory 服务 `~/matrix-memory`，默认 `127.0.0.1:8791`，和 MatrixBot 的长期记忆目录 / `MEMORY` / `MEMORY_READ` / `RULE` 协议读写同一份账号记忆）：

```
MATRIXCORE_MEMORY=1                      # 1/on/true 开启，默认关闭
MATRIXCORE_MEMORY_BASE_URL=http://127.0.0.1:8791
MATRIXCORE_MEMORY_ACCOUNT=acct-a       # 账号，默认同 matrix-memory（acct-a）
MATRIXCORE_MEMORY_SCOPE_REF=<agent-id>   # 可选：默认用内核 agentId；填 MatrixBot 侧对应 Agent 的 id 时两边共享 Agent 桶
MATRIXCORE_MEMORY_SOURCE=matrixcore:agent
MATRIXCORE_MEMORY_TIMEOUT_MS=8000
```

内置记忆工具：`memory_context`、`memory_index`、`memory_read`、`memory_capabilities`、`memory_search`、`memory_add`、`memory_update`、`memory_delete`、`memory_stats`。默认 `scope=agent`（写进当前 `scope_ref` 的 Agent 桶），`scope=global` 全平台共享；本机回环访问无需 token，非回环需 Bearer token。同时配置本地工具 / 记忆工具 / 外部能力网关时按工具名自动组合路由。

能力网关约定：

- `GET /prompt?agentId=&sessionId=&protocol=` → `{"segments":[{"id","text","dynamic?","priority?"}]}`
- `GET /tools` → `{"tools":[{"name","description","parameters"}]}`
- `POST /tools/execute` `{"callId","name","arguments","context"}` → `{"callId","name","output","isError?}`

参考网关（仓库内自带演示工具 `echo` / `time` / `add`，真实 skills/MCP 按同一契约由业务侧替换）：

```
MATRIXCORE_GATEWAY_HOST=127.0.0.1
MATRIXCORE_GATEWAY_PORT=8797
MATRIXCORE_GATEWAY_TOKEN=<可选 Bearer>
node packages/external/capabilities/reference-gateway/src/server.ts
# 然后设置 MATRIXCORE_CAPABILITY_BASE_URL=http://127.0.0.1:8797
```

上下文摘要压缩（内核外中间件，长会话超过 `maxHistoryMessages` 时触发；失败自动回退内置裁剪）：

```
MATRIXCORE_CONTEXT_SUMMARY=extractive   # extractive（默认，零 token）/ llm（复用当前模型）/ off
```

适配器：

```
MATRIXCORE_HTTP_HOST=127.0.0.1
MATRIXCORE_HTTP_PORT=8799
MATRIXCORE_HTTP_TOKEN=<可选>
MATRIXCORE_HTTP_RATE_LIMIT=120
MATRIXCORE_MATRIXBOT_HOST=127.0.0.1
MATRIXCORE_MATRIXBOT_PORT=8800
MATRIXCORE_MATRIXBOT_TOKEN=<可选>
```

持久化：`MATRIXCORE_DB_PATH=/path/to/matrixcore.db` 或 `--db`（SQLite 按 `PRAGMA user_version` 顺序迁移）。

Harness 边界（全部有默认值，可按需覆盖；`MATRIXCORE_LIMITS` 可传 JSON 批量覆盖）：

```
MATRIXCORE_MAX_ITERATIONS=256
MATRIXCORE_MAX_TOOL_CALLS=512
MATRIXCORE_MAX_TOOL_CALLS_PER_ROUND=8
MATRIXCORE_MAX_TOOL_PARALLEL=4
MATRIXCORE_TOOL_TIMEOUT_MS=60000
MATRIXCORE_MAX_TOOL_RESULT_CHARS=16000
MATRIXCORE_MAX_REPEATED_TOOL_CALLS=3
MATRIXCORE_MAX_INPUT_CHARS=32000
MATRIXCORE_MAX_INPUT_TOKENS=60000
MATRIXCORE_MAX_OUTPUT_TOKENS=4096
MATRIXCORE_MAX_OUTPUT_CHARS=64000
MATRIXCORE_TURN_TIMEOUT_MS=1800000
MATRIXCORE_MAX_HISTORY_MESSAGES=48
MATRIXCORE_MAX_QUEUE_DEPTH=16
MATRIXCORE_SHUTDOWN_TIMEOUT_MS=15000
MATRIXCORE_MAX_MODEL_RETRIES=2
MATRIXCORE_MODEL_RETRY_DELAY_MS=250
```

工具策略（不配置时默认放行全部工具；策略异常按 fail-closed 拒绝）：

```
MATRIXCORE_TOOL_ALLOWLIST=tool.a,tool.b
MATRIXCORE_TOOL_DENYLIST=danger.tool
```

行为说明：

- 模型请求自动带 `stream_options.include_usage`，解析 `usage` 后写入 `turn.finished` 事件的 `usage`、会话 `meta.usage`（累计 prompt/completion/total/cached/reasoning token 与轮数），并输出到 `turn finished` 结构化日志。
- 历史超过 `MATRIXCORE_MAX_HISTORY_MESSAGES` 时按用户回合整组丢弃最早历史，并追加省略说明；单次请求估算输入 token 超过 `MATRIXCORE_MAX_INPUT_TOKENS` 时先裁历史，仍超限则中止回合。
- 达到 `MATRIXCORE_MAX_ITERATIONS` 时不再直接报错：追加一次不提供工具的收尾模型调用，让模型基于已完成步骤给出结论（或说明还差什么）；收尾调用失败时返回兜底说明。
- 回合因超时、取消或模型报错而失败时，本轮已产生的助手消息与工具结果仍写入会话历史，下一轮可见。
- 模型错误仅在「尚未输出任何文本」且错误可重试（429/5xx/超时/网络）时指数退避重试，已流式输出的响应不会重试以免重复内容。
- 单回合内同一工具调用（名称+参数）超过 `MATRIXCORE_MAX_REPEATED_TOOL_CALLS` 次会被直接拦截为错误结果。

## 示例

```bash
# CLI + 真实模型
MATRIXCORE_MODEL_BASE_URL=http://127.0.0.1:8788/v1 \
MATRIXCORE_MODEL_NAME=MatrixFlash \
MATRIXCORE_MODEL_API_KEY="$KEY" \
node packages/kernel/src/main.ts --log-level warn --db ~/.matrixcore/core.db

# CLI + HTTP + MatrixBot 三适配器
node packages/kernel/src/main.ts \
  --adapter packages/protocol-adapters/cli/src/adapter.ts \
  --adapter packages/protocol-adapters/http/src/adapter.ts \
  --adapter packages/protocol-adapters/matrixbot/src/adapter.ts \
  --db ~/.matrixcore/core.db
```

systemd 用户服务模板见 `deploy/matrixcore.service`，启动脚本见 `scripts/run.sh`。
