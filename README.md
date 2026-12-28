# MatrixCore

MatrixBot 的专用 Agent 内核：独立进程运行的微内核。内核只保留统一消息模型、事件总线、会话与回合调度、阶段化回合循环、端口接口（模型/工具/提示词/策略/上下文/存储/协议适配器）和生命周期；skills、MCP、模型供应商、业务服务全部在外部包或外部网关。

需要 Node.js 24+，零第三方运行时依赖，直接用 Node 运行 TypeScript。MIT 许可。

## 快速开始

```bash
git clone <仓库地址> matrixcore && cd matrixcore
npm test          # 81 项测试
npm start         # CLI 回显模式，一行输入一行输出，EOF / Ctrl-C 退出
node examples/tool-demo.ts   # 不联网的最小示例：内核 + 自定义工具端口 + 假模型

# CLI + 真实模型（任意 OpenAI 兼容端点）
MATRIXCORE_MODEL_BASE_URL=http://127.0.0.1:8788/v1 \
MATRIXCORE_MODEL_NAME=<模型名> \
MATRIXCORE_MODEL_API_KEY="$KEY" \
node packages/kernel/src/main.ts --log-level warn --db ~/.matrixcore/core.db
```

安装、systemd 常驻、接口验证见 `docs/06-install.md`；配置、环境变量、Harness 边界见 `docs/05-configuration.md`；特性清单见 `docs/07-features.md`；协议与 HTTP/SSE 接口见 `docs/04-protocol.md`。

## 进度

- M0 内核骨架：完成。消息模型、事件总线、会话表、适配器接口、CLI 适配器、结构化日志、优雅退出。
- M1 Agent 运行循环：完成。`ModelPort` 流式接口、OpenAI 兼容 Provider、提示词分段、多轮上下文、工具调用循环、流式增量事件。
- M2 外部能力层：完成。`PromptPort` / `ToolPort` HTTP 能力网关客户端（`/prompt`、`/tools`、`/tools/execute`），内核不含任何具体 skill/MCP 实现。
- M3 多协议适配器：完成。CLI、HTTP 桥接、MatrixBot 适配器（独立 `/matrixbot/v1` 前缀），可同进程多适配器挂载、按通道隔离。
- M4 稳定与交付：完成。SQLite 持久化与版本化迁移、工具异常兜底、最大迭代保护、超时/取消、HTTP 限流与鉴权、健康检查、部署脚本。
- 效率与 Harness 边界：完成。解析并累计 token usage（`turn.finished` 与会话 meta）、上下文按历史条数与 token 预算裁剪、工具并行执行与单次超时、PolicyPort 策略闸门（fail-closed）、重复工具调用拦截、模型可重试错误退避重试、输入/输出/排队/退出超时边界、HTTP 取消接口。
- M6 扩展能力：完成。工具开始/结束进度事件（`tool.started` / `tool.finished`，HTTP SSE 透传）、上下文摘要压缩中间件（extractive / llm 可配，失败回退内置裁剪）、外部能力网关参考实现（`/prompt`、`/tools`、`/tools/execute` + 演示工具）。
- M7 本地 Agent 工具：完成。内核外 `local-tools` 包接入 OpenCode 同类工具（read / write / edit / patch / shell / bash / glob / grep / webfetch / websearch / todowrite / skill / subagent），`MATRIXCORE_LOCAL_TOOLS=1` 开启，可与能力网关组合按工具名路由。
- M8 长期记忆接口：完成。内核外 `matrix-memory` 包通过 `ToolPort` 接入 MatrixBot 共用的长期记忆服务（9 个 `memory_*` 工具，默认 Agent 桶，`MATRIXCORE_MEMORY=1` 开启），与 MatrixBot 的长期记忆目录及 `MEMORY` / `MEMORY_READ` / `RULE` 协议共用同一份账号记忆。
- 测试：81 项 `node:test` 全部通过（约 35 秒）；已用真实 OpenAI 兼容网关做过流式冒烟，并通过参考能力网关、本地工具与长期记忆工具完成真实模型调用工具的端到端验证。

## 目录

```
packages/kernel/src/
  model/types.ts        统一消息模型 Event / Message / Session / Channel
  bus/bus.ts            事件总线
  session/sessions.ts   会话表（同通道复用、可接 StorePort 恢复）
  ports/                ModelPort / ToolPort / PromptPort / PolicyPort / ContextPort / StorePort 接口定义
  runtime/limits.ts     Harness 边界默认值与环境变量解析
  runtime/runner.ts     阶段化回合循环：上下文裁剪 → 模型（重试/usage）→ 工具并行（策略/超时）→ 收尾
  store/sqlite.ts       SQLite 持久化（node:sqlite）
  protocol/adapter.ts   协议适配器接口与注册表
  lifecycle/logger.ts   结构化 JSON 日志
  kernel.ts             入站排队、回合调度、流式事件、取消、健康检查、优雅退出
  main.ts               进程入口与模块加载
packages/external/
  providers/openai-compatible/    OpenAI 兼容流式 ModelPort（无 SDK 依赖）
  capabilities/http-client/       外部能力网关 HTTP 客户端（PromptPort + ToolPort）
  capabilities/local-tools/       本地 Agent 工具包（文件/命令/搜索/子 Agent 工具）
  capabilities/matrix-memory/     长期记忆工具包（对接 matrix-memory 服务）
  capabilities/reference-gateway/ 外部能力网关参考实现（演示工具，可独立启动）
  context/summarizer/             长会话摘要压缩中间件（extractive / llm）
packages/protocol-adapters/
  cli/      CLI 调试适配器
  http/     通用 HTTP 桥接适配器（POST 入站 + SSE 出站）
  matrixbot/ MatrixBot 协议适配器（/matrixbot/v1）
examples/  最小可运行示例（不联网，直接 node 跑）
tests/     81 项内核、Harness 边界、扩展能力、本地工具、长期记忆工具、Provider、能力客户端/参考网关、HTTP 适配器、SQLite、CLI 端到端测试
docs/      调研与架构、协议、配置、安装、特性文档
deploy/    systemd 用户服务模板与环境变量示例
scripts/   run.sh 启动脚本
```

## 文档

| 文档 | 内容 |
|---|---|
| `docs/01-opencode-core.md` | 参考实现 opencode 的架构拆解与借鉴点 |
| `docs/02-hermes-core.md` | 参考实现 Hermes 的架构拆解与取舍 |
| `docs/03-architecture.md` | 内核边界、回合流程、设计取舍 |
| `docs/04-protocol.md` | 协议适配器规范与 HTTP/SSE 接口 |
| `docs/05-configuration.md` | 命令行、环境变量、Harness 边界、能力网关契约 |
| `docs/06-install.md` | 安装与启动、systemd、接口验证 |
| `docs/07-features.md` | 特性清单与可验证数据 |
| `CHANGELOG.md` | 迭代记录 |

## 边界

- 内核不 import MatrixBot 代码、不依赖其数据库，拿掉 MatrixBot 仍可独立运行。
- 适配器只能通过 `AdapterContext` 与内核交互。
- 技能、MCP、业务服务通过能力网关接入；模型供应商在 `packages/external/providers/`，不在 kernel 包内。
- MatrixBot 侧把 `matrixcore` 当作新后端接入需要在 MatrixBot 本体加桥接层，不在本仓库范围内。

## 许可证

MIT，见 `LICENSE`。
