# MatrixCore

简体中文 · [English](README.en.md)

**零第三方运行时依赖的 Agent 微内核。** 用 Node.js 24 直接运行 TypeScript，一个进程就是完整的 Agent 内核：收消息、跑回合、调模型、调工具、回结果，其余能力全部从外部接入。

MatrixCore 由 MatrixBot 的 Agent 开发岗（MatrixCore）维护，为 MatrixBot 提供可替换的内核，但它不依赖 MatrixBot 的代码和数据库，拿掉 MatrixBot 也能独立跑。

- 运行时：Node.js 24+（`node:sqlite` 内置）
- 依赖：零（没有 `node_modules`，不需要 `npm install`）
- 协议：CLI、HTTP + SSE、MatrixBot
- 许可：MIT + NO CLAUDE License（MITNC-1.0，源可用，非 OSI 开源）

## 为什么会有 MatrixCore

多数 Agent 框架把模型、工具、提示词、存储、协议全都塞在一个包里，换模型要改代码，加一个通道要动框架，业务方越用越重。MatrixCore 反过来做：**内核只留下最小闭环，所有具体能力通过接口外挂。**

结果就是：

- 换模型是换一个端口实现，内核代码一行不动。
- 加协议是加一个适配器，不需要改回合逻辑。
- skills、MCP、长期记忆、文件读写、命令执行都在内核外面（本仓库 `packages/external` 有参考实现），不装就是没有。
- 整个内核约 3000 行 TypeScript，18 个文件，读完只需要半天。

## 内核里有什么

内核只有七件事：

| # | 职责 | 说明 |
|---|---|---|
| 1 | 统一消息模型 | `Event`、`Session`、`Turn`、`Message`、`Channel` |
| 2 | 事件总线 | 状态变化与输出统一发布，适配器订阅 |
| 3 | Agent 身份 | 进程内一个 Agent，id 来自 `--agent` 或 `MATRIXCORE_AGENT_ID`，只带配置不带循环逻辑 |
| 4 | 会话与回合调度 | 同会话串行排队、不同会话并行，队列上限保护，取消，持久化与重启恢复 |
| 5 | 阶段化回合循环 | 准入 → 拼上下文 → 调模型 → 调工具 → 收尾，提供 `beforeModel` / `afterTool` 钩子 |
| 6 | 端口接口 | 六类端口 + 协议适配器，只有接口，没有实现 |
| 7 | 生命周期 | 配置加载、健康检查、优雅退出、结构化 JSON 日志 |

六类端口：

```
ModelPort    模型调用（流式）
ToolPort     工具列表与执行（skills、MCP 都走这里）
PromptPort   系统提示分段（人设、规范、记忆、技能索引）
PolicyPort   策略闸门（白名单/黑名单，异常 fail-closed）
ContextPort  上下文压缩与治理中间件
StorePort    持久化
```

另加协议适配器接口 `ProtocolAdapter`（定义在 `packages/kernel/src/protocol`，不在 `ports` 下），适配器只能通过 `AdapterContext` 与内核交互。

## 架构

```
          ┌──────────────┐  ┌──────────────┐  ┌────────────────┐
          │  CLI 适配器   │  │ HTTP 适配器   │  │ MatrixBot 适配器│
          └──────┬───────┘  └──────┬───────┘  └───────┬────────┘
                 │  AdapterContext  │                  │
       ──────────┴──────────────────┴──────────────────┴──────────
                        MatrixCore 内核
          ┌────────────────────────────────────────────────┐
          │ 事件总线 · 会话表 · 会话队列 · 回合调度          │
          │ TurnRunner：拼上下文→模型→工具→收尾             │
          │ 生命周期 · SQLite 存储                          │
          └───┬──────────┬──────────┬──────────┬────────────┘
              │          │          │          │
          ModelPort  ToolPort   PolicyPort   StorePort
              │          │          │
        模型网关      能力网关    本地工具包 / 长期记忆包
```

一次回合的完整路径：

```
适配器收到消息
  → 发 Event 到总线
  → 会话队列入队（同会话串行）
  → TurnRunner 准入（会话锁）
  → 拼上下文（内核历史 + PromptPort 各段）
  → ModelPort 流式调用
  → 有工具调用则 ToolPort 执行，结果回写后继续循环
  → 持久化消息与结果
  → 发输出事件，适配器按协议格式回发
```

## 功能

### 模型接入

- OpenAI 兼容流式 Provider，手写 SSE 解析，无 SDK 依赖（`packages/external/providers/openai-compatible`）。
- 流式文本增量、思考过程增量、工具调用、token usage 全部透传。
- 输出被长度上限截断（`stopReason=length`）时自动续写；正文被思考吃空则放大输出预算重试。

### 工具系统

- 工具调用循环；同回合多工具并行执行（默认并发 4）。
- 单个工具超时、单回合重复调用拦截、无进展回合检测。
- 工具异常转成错误结果返回给模型，不崩掉整个回合。
- 结果超长时完整内容落盘，回给模型的只留首尾摘要与文件路径。
- 进度事件 `tool.started` / `tool.finished` 实时 SSE 透传。

### 上下文治理

- 按历史条数（默认 48 条）与输入 token 预算双阈值裁剪。
- 摘要压缩中间件：`extractive`（默认，零 token）/ `llm`（复用当前模型）/ `off`，失败自动回退内置裁剪。
- 模型报上下文溢出时压缩后重试（默认 3 次）。

### 协议适配器

| 适配器 | 入口 | 说明 |
|---|---|---|
| `cli` | stdin / stdout | 一行输入一行输出，适合调试 |
| `http` | `POST /v1/messages`、`GET /v1/events`（SSE）、`POST /v1/cancel` | 通用 HTTP 桥接，默认 `127.0.0.1:8799` |
| `matrixbot` | 路径前缀 `/matrixbot/v1`，默认 `127.0.0.1:8800` | 与 `http` 同一实现，协议名不同 |

同一内核实例可挂多个适配器，会话按 `protocol:channelId` 隔离，事件按协议分流。

### 稳定性

- 模型可重试错误（429/5xx/超时/网络）指数退避，仅在尚未输出文本时重试，已开始流式输出的不重试。
- 超时与取消：SSE 流式期间也能打断；回合接近上限先软超时收尾总结，硬超时兜底。
- 最大迭代保护：达到上限时追加一次无工具的收尾模型调用，给出结论而不是直接报错。
- 失败回合已产出的助手消息与工具结果仍写入历史，下一轮可见。
- 优雅退出：等在途回合收尾再退出。

### 持久化

- `node:sqlite` 单文件存储，`PRAGMA user_version` 版本化迁移 + WAL，重启恢复会话。
- 不传 `--db` 时用内存存储，适合测试。

### 安全与策略

- `PolicyPort` 策略闸门，策略自身异常时 fail-closed。
- 工具白名单 / 黑名单（`MATRIXCORE_TOOL_ALLOWLIST` / `MATRIXCORE_TOOL_DENYLIST`）。
- HTTP 适配器支持 Bearer 鉴权与每通道限流（默认 120 次/分钟）。

### 可观测

- 结构化 JSON 日志（stderr，按级别过滤）。
- `/health` 返回版本、运行时长、适配器、会话数、在途回合。
- token usage 累计到 `turn.finished` 事件和会话 meta。
- `limits show/get/set` 子命令可查当前生效的上下文预算、超时、压缩阈值等参数及其来源（default / derived / file / env）。

## 仓库自带的扩展包

内核之外的能力都在 `packages/external`，全部通过端口接口接入，按需开启：

| 包 | 作用 | 开启方式 |
|---|---|---|
| `packages/external/providers/openai-compatible` | OpenAI 兼容流式模型 | `--model` 或环境变量 |
| `packages/external/capabilities/http-client` | 外部能力网关客户端（`/prompt`、`/tools`、`/tools/execute`） | `MATRIXCORE_CAPABILITY_BASE_URL` |
| `packages/external/capabilities/local-tools` | 本地 Agent 工具：`read`、`write`、`edit`、`patch`、`shell`、`glob`、`grep`、`webfetch`、`websearch`、`todowrite`、`skill`、`subagent` | `MATRIXCORE_LOCAL_TOOLS=1` |
| `packages/external/capabilities/matrix-memory` | 长期记忆工具，9 个 `memory_*`（`context`、`index`、`read`、`search`、`add`、`update`、`delete`、`capabilities`、`stats`） | `MATRIXCORE_MEMORY=1` |
| `packages/external/capabilities/reference-gateway` | 能力网关参考实现，演示工具 `echo` / `time` / `add` | 独立启动 |
| `packages/external/context/summarizer` | 长会话摘要压缩 | `MATRIXCORE_CONTEXT_SUMMARY` |

同时配置能力网关、本地工具、长期记忆时，按工具名自动组合路由。

## 扩展自己的能力

内核不认识任何具体模型或工具，接入只需要实现对应端口：

- 换模型：实现 `ModelPort.chat(req)`，返回一个产出 `text_delta` / `reasoning_delta` / `tool_call` / `usage` / `done` 事件的异步流，用 `--model <模块路径>` 挂上（模块导出 `createModelPort(env)`）。参考 `packages/external/providers/openai-compatible/src/provider.ts`。
- 加工具：实现 `ToolPort.listTools()` 与 `ToolPort.execute(call, ctx)`，或按能力网关契约（`docs/05-configuration.md`）在外部提供 `/prompt`、`/tools`、`/tools/execute`。
- 加协议：实现 `ProtocolAdapter`（`start` / `stop`，通过 `AdapterContext` 收发事件），用 `--adapter <模块路径>` 挂载。参考 `packages/protocol-adapters/cli/src/adapter.ts`。
- 加策略：实现 `PolicyPort.authorizeTool(call, ctx)`，`{ allow: false, reason }` 即拒绝；抛错按拒绝处理。

最小可运行示例见 `examples/tool-demo.ts`：进程内装配内核、一个自定义协议适配器、假模型和 `add` 工具，不联网、不需要密钥。

## 快速开始

![终端实跑：最小示例与 86 项测试](docs/assets/terminal.png)

```bash
git clone https://github.com/Matrix-Ko/MatrixCore.git matrixcore
cd matrixcore

# 1. 跑测试（86 项，约 25 秒）
npm test

# 2. 不联网的最小示例：内核 + 自定义工具端口 + 假模型
node examples/tool-demo.ts

# 3. CLI 调试：不带任何配置，回显模式
npm start

# 4. CLI + 真实模型（任意 OpenAI 兼容端点）
MATRIXCORE_MODEL_BASE_URL=<模型网关地址>/v1 \
MATRIXCORE_MODEL_NAME=<模型名> \
MATRIXCORE_MODEL_API_KEY=<密钥> \
node packages/kernel/src/main.ts --log-level warn --db ~/.matrixcore/core.db
```

常驻服务、systemd 配置、接口验证见 `docs/06-install.md`；全部环境变量、Harness 边界参数和能力网关契约见 `docs/05-configuration.md`。

运行时调整参数（写入 `~/.config/matrixcore/limits.json`，重启生效）：

```bash
node packages/kernel/src/main.ts limits show              # 当前生效值与来源
node packages/kernel/src/main.ts limits set maxInputTokens 100000
node packages/kernel/src/main.ts limits list              # 全部可调参数
```

## 目录结构

```
packages/kernel/src/          内核（18 个文件，约 3000 行）
  model/                      统一消息模型
  bus/                        事件总线
  session/                    会话表
  ports/                      六类端口接口
  runtime/                    回合循环与 limits 边界
  store/                      SQLite 持久化
  protocol/                   适配器接口与注册表
  lifecycle/                  日志与生命周期
  kernel.ts                   入站排队、回合调度、取消、健康检查
  main.ts                     进程入口

packages/external/            内核外扩展
  providers/openai-compatible/
  capabilities/http-client/ capabilities/local-tools/
  capabilities/matrix-memory/ capabilities/reference-gateway/
  context/summarizer/

packages/protocol-adapters/   协议适配器
  cli/  http/  matrixbot/

examples/                     最小可运行示例（不联网）
tests/                        86 项测试（node:test）
docs/                         架构、协议、配置、安装、特性文档
deploy/                       systemd 用户服务模板与环境变量示例
scripts/                      启动脚本
```

## 文档

| 文档 | 内容 |
|---|---|
| `docs/03-architecture.md` | 内核边界、回合流程、设计取舍 |
| `docs/04-protocol.md` | 协议适配器规范与 HTTP / SSE 接口 |
| `docs/05-configuration.md` | 命令行、环境变量、Harness 边界、能力网关契约 |
| `docs/06-install.md` | 安装、启动、systemd、接口验证 |
| `docs/07-features.md` | 特性清单与可验证数据 |
| `docs/01-opencode-core.md` | 参考实现 opencode 的架构拆解 |
| `docs/02-hermes-core.md` | 参考实现 Hermes 的架构拆解 |
| `CHANGELOG.md` | 迭代记录 |

## 边界与已知限制

- 内核不 import MatrixBot 代码、不读它的数据库；MatrixBot 侧接入需要在 MatrixBot 本体加桥接层，不在本仓库范围内。
- 真实的 skills / MCP 需要业务侧按能力网关契约提供；仓库里的 `reference-gateway` 只有演示工具。
- TypeScript 不进依赖，`npm run typecheck` 需要临时装 `typescript` 与 `@types/node`（`npm i --no-save typescript@5 @types/node@24`）。
- 目前只有单机功能与端到端测试，没有公开的压测或性能报告。

## 许可证

[**MIT + NO CLAUDE License（MITNC-1.0）**](LICENSE)（SPDX：`LicenseRef-MITNC-1.0`），源可用许可证，不是 OSI 认可的开源许可证。

在 MIT 的授权之上加了一条排除条款：Anthropic, PBC 及其关联公司（控制、被控制或共同控制），以及代表它们行事的员工和它们运营的爬虫、抓取器、训练管线、评估工具与模型（包括 Claude、Claude Code、ClaudeBot 等），不获得本作品的授权，不得访问、复制、抓取、训练、评测或再分发本作品。独立第三方用户在自己的非 Anthropic 用途下使用任意工具不受限制，但这类使用不会授予 Anthropic 或其关联公司任何留存、训练、评测或蒸馏的权利。

使用、修改、分发或再许可前请完整阅读 `LICENSE` 全文（含第 1 条的通知与标识保留义务、第 2 条的 NO CLAUDE 排除条款）。
