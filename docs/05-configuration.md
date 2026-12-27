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

## 调整 Agent 参数（limits 子命令）

不启动服务即可查看或修改 Agent 的上下文预算、压缩阈值、超时、工具限制等参数；修改写入持久化文件，重启 `matrixcore.service` 后生效。上层工具可加 `--json` 解析结果。

```bash
# 查看当前生效参数、默认值与来源（default / derived / file / env）
node packages/kernel/src/main.ts limits show
node packages/kernel/src/main.ts limits show --json

# 列出全部可调参数名、默认值和对应环境变量
node packages/kernel/src/main.ts limits list

# 读取单个参数（key 支持 camelCase、MATRIXCORE_* 环境变量名或别名）
node packages/kernel/src/main.ts limits get maxInputTokens
node packages/kernel/src/main.ts limits get compactThresholdPercent --json

# 持久化修改：maxInputTokens / compactThresholdPercent / compactKeepTokens / turnTimeoutMs 等
node packages/kernel/src/main.ts limits set maxInputTokens 100000
node packages/kernel/src/main.ts limits set compactThresholdPercent 70
node packages/kernel/src/main.ts limits set maxToolResultChars 16000

# 删除持久化覆盖 / 清空全部覆盖（reset 需要 --yes）/ 查看文件路径
node packages/kernel/src/main.ts limits unset maxInputTokens
node packages/kernel/src/main.ts limits reset --yes
node packages/kernel/src/main.ts limits path
```

- 参数文件默认 `~/.config/matrixcore/limits.json`（权限 600），可用 `--limits-file <路径>` 或 `MATRIXCORE_LIMITS_FILE` 指定。
- 优先级：内置默认值 < 参数文件 < `MATRIXCORE_LIMITS` JSON < 单项 `MATRIXCORE_*` 环境变量；环境变量覆盖时 `limits show` 会标注 `[env]`，`set` 也会提示。
- 持久化文件只写参数，不包含密钥；`--limits-file` 也方便上层工具为不同实例生成独立配置。
- `limits show/get/set` 会同时读取 `~/.config/matrixcore/env` 中的 `MATRIXCORE_*` 限制项（可用 `MATRIXCORE_ENV_FILE` 指定其他文件），显示与 `matrixcore.service` 实际生效值一致；不会读取或输出密钥等其他变量。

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

上下文摘要压缩（内核外中间件；历史条数超过 `maxHistoryMessages` 或估算输入 token 超过 `maxInputTokens × compactThresholdPercent%` 时触发，上下文溢出时压缩后重试；失败自动回退内置裁剪）：

```
MATRIXCORE_CONTEXT_SUMMARY=extractive   # extractive（默认，零 token）/ llm（复用当前模型）/ off
MATRIXCORE_TOOL_OUTPUT_DIR=~/.matrixcore/tool-outputs  # 超大工具结果完整落盘目录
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
MATRIXCORE_MAX_INPUT_TOKENS=120000        # 未显式设置时按 min(窗口×0.75, 窗口-最大输出-4096) 推算
MATRIXCORE_CONTEXT_WINDOW_TOKENS=160000   # 模型上下文窗口，别名 MATRIXCORE_MODEL_CONTEXT_TOKENS
MATRIXCORE_MAX_OUTPUT_TOKENS=4096
MATRIXCORE_MAX_OUTPUT_CONTINUATIONS=2        # 输出被长度上限截断（stopReason=length）时自动续写/放大预算的次数，0 关闭
MATRIXCORE_MAX_OUTPUT_CHARS=64000
MATRIXCORE_TURN_TIMEOUT_MS=1800000
MATRIXCORE_WRAPUP_RESERVE_MS=60000        # 回合结束前预留的收尾时间，0 关闭软超时收尾
MATRIXCORE_MAX_HISTORY_MESSAGES=48
MATRIXCORE_COMPACT_THRESHOLD_PERCENT=75   # 输入估算 token 达到 maxInputTokens 的百分比时自动压缩
MATRIXCORE_COMPACT_KEEP_TOKENS=15000      # 自动压缩后保留最近消息的 token 预算
MATRIXCORE_MAX_NO_PROGRESS_ITERATIONS=8   # 连续多少轮只有重复/失败工具调用时停止并收尾
MATRIXCORE_MAX_CONTEXT_OVERFLOW_RETRIES=3 # 上下文溢出时压缩后重试次数
MATRIXCORE_MAX_QUEUE_DEPTH=16
MATRIXCORE_SHUTDOWN_TIMEOUT_MS=15000
MATRIXCORE_MAX_MODEL_RETRIES=4
MATRIXCORE_MODEL_RETRY_DELAY_MS=1000
```

`MATRIXCORE_CONTEXT_WINDOW_TOKENS` / `MATRIXCORE_MAX_INPUT_TOKENS` 也可用 `limits set` 写入持久化文件；`maxInputTokens` 未显式设置时随窗口自动推算。

工具策略（不配置时默认放行全部工具；策略异常按 fail-closed 拒绝）：

```
MATRIXCORE_TOOL_ALLOWLIST=tool.a,tool.b
MATRIXCORE_TOOL_DENYLIST=danger.tool
```

行为说明：

- 模型请求自动带 `stream_options.include_usage`，解析 `usage` 后写入 `turn.finished` 事件的 `usage`、会话 `meta.usage`（累计 prompt/completion/total/cached/reasoning token 与轮数），并输出到 `turn finished` 结构化日志。
- 模型因输出长度上限被截断（`stopReason=length`）时不当作完整回复：正文有内容就以 assistant 消息加续写提示接着写并拼接，正文为空说明思考吃光了预算就放大 `maxOutputTokens`（最多 8 倍）重试，最多 `maxOutputContinuations` 次；次数用尽后保留已拿到的部分回复并在 `turn.finished` 里保留 `stopReason=length`，拼接结果超过 `maxOutputChars` 才报错。续写与重试的每次模型调用 usage 都累计。
- 历史超过 `MATRIXCORE_MAX_HISTORY_MESSAGES` 时按用户回合整组丢弃最早历史，并追加省略说明；单次请求估算输入 token 超过 `MATRIXCORE_MAX_INPUT_TOKENS` 时先裁历史，仍超限则中止回合。
- 估算输入 token 超过 `maxInputTokens × compactThresholdPercent%` 时自动压缩：把较早历史（含同一用户回合里较早的工具步骤）摘要成 system 消息，只保留最近约 `compactKeepTokens` 的完整步骤；压缩失败时回退为按整块丢弃最早步骤，不再优先静默截断工具结果。模型返回上下文溢出错误时按 `maxContextOverflowRetries` 压缩后重试。
- 单个工具结果超过 `maxToolResultChars` 时完整输出落盘到 `MATRIXCORE_TOOL_OUTPUT_DIR`，回写模型的内容只保留首尾摘要与文件路径。
- 连续 `maxNoProgressIterations` 轮只有重复工具调用（`read` 按路径归一化，忽略 offset/limit 变体重读）或全部失败时停止并进入收尾，避免反复重读耗尽时间。
- 回合接近 `turnTimeoutMs` 时提前 `wrapUpReserveMs` 触发软超时，停止调用工具并用剩余时间让模型收尾总结；硬超时仍作为最后兜底。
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
