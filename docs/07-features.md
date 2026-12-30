# 特性清单（对外介绍用的事实表）

以下每条都在仓库代码和测试里有对应实现，可直接引用。

## 一句话定位

MatrixCore 是一个零第三方运行时依赖、用 TypeScript + Node.js 24 直接运行的 Agent 微内核：内核只保留消息模型、事件总线、会话与回合调度、阶段化回合循环、六类端口接口和生命周期，模型、工具、提示词、存储、协议全部通过接口外置。

## 微内核边界

内核里只放七件事（`docs/03-architecture.md`）：

1. 统一消息模型：`Event` / `Session` / `Turn` / `Message` / `Channel`
2. 事件总线
3. Agent 身份（进程内一个 Agent，id 来自 `--agent` / `MATRIXCORE_AGENT_ID`，只带配置，不含循环逻辑）
4. 会话与回合调度（每会话串行队列、队列上限保护、取消、持久化、重启恢复）
5. 回合循环：准入 → 拼上下文 → 调模型 → 调工具 → 收尾，阶段化，提供 `beforeModel` / `afterTool` 钩子
6. 端口接口（只有接口，无实现，共六类）：`ModelPort`、`ToolPort`、`PromptPort`、`PolicyPort`（策略）、`ContextPort`、`StorePort`；另有协议适配器接口 `ProtocolAdapter`（定义在 `protocol/`，不在 `ports/`）
7. 生命周期：配置加载、健康检查、优雅退出、结构化 JSON 日志

内核规模：`packages/kernel/src` 18 个文件、约 3000 行；全仓库 TypeScript 约 8800 行（含测试）。

不放内核的：skills 实现、MCP 客户端、模型供应商 SDK、业务服务（微信/邮件/待办/看板等）、界面渲染、通道格式化。

## 核心特性

| 类别 | 特性 |
|---|---|
| 模型接入 | OpenAI 兼容流式 Provider（手写 SSE 解析，无 SDK 依赖）；流式文本增量、思考过程增量、工具调用、usage、`stopReason=length` 续写循环（可放大输出预算重试，最多 8 倍，最多 `maxOutputContinuations` 次） |
| 工具系统 | 工具调用循环；工具并行（并发上限 4）；单工具超时；结果超长落盘 + 头尾摘要；同回合重复调用拦截；无进展回合检测；异常转错误结果不崩回合 |
| 上下文 | 按历史条数与 token 预算裁剪；摘要压缩中间件（extractive 零 token / llm 复用当前模型 / off，失败自动回退内置裁剪）；上下文溢出压缩后重试 |
| 协议适配 | CLI、HTTP 桥接（POST 入站 + SSE 出站 + 取消）、MatrixBot 适配器（`/matrixbot/v1`）；同一内核多适配器同进程挂载，按 `protocol:channelId` 隔离 |
| 稳定性 | 模型可重试错误指数退避（仅未输出文本前，默认 4 次）；超时；取消（SSE 流式期间也能打断）；硬超时 + 软超时收尾；最大迭代保护 + 兜底收尾回合；优雅退出 |
| 持久化 | `node:sqlite` 单文件，`PRAGMA user_version` 版本化迁移 + WAL，重启恢复会话；工具输出落盘 |
| 安全与策略 | `PolicyPort` 策略闸门（fail-closed）；工具白名单/黑名单；HTTP Bearer 鉴权；每通道限流（默认 120/分钟）；配置里不写密钥 |
| 可观测 | 结构化 JSON 日志；健康检查含版本、运行时长、适配器、会话数、在途回合；`tool.started` / `tool.finished` 进度事件；token usage 累计到 `turn.finished` 和会话 meta；`limits show/get/set` 子命令可查当前生效参数与来源 |
| 外部能力 | 能力网关 HTTP 客户端（`/prompt`、`/tools`、`/tools/execute`）；本地 Agent 工具包（read/write/edit/patch/shell/bash/glob/grep/webfetch/websearch/todowrite/skill/subagent，`MATRIXCORE_LOCAL_TOOLS=1`）；长期记忆工具包（9 个 `memory_*`，`MATRIXCORE_MEMORY=1`） |

## 与两个参考实现的关系

- 参考 opencode（`docs/01-opencode-core.md`）：学 Agent 配置化、Session 为中心、工具按请求生成快照、事件总线、inbox 支持插话取消；不学其 Effect 依赖。
- 参考 Hermes（`docs/02-hermes-core.md`）：学回合准入独立一层、主循环按阶段拆分、提示词静态/动态分段；不学模块膨胀。

## 可验证的数据（本机实测）

- 测试：`npm test` → 86 项全通过，约 20 秒（`node:test`，无外部依赖）。
- 类型检查：临时装 `typescript@5.9.3` + `@types/node@24` 后 `tsc --noEmit` 零错误（strict 模式，覆盖 `packages/**` 与 `tests/**`）；TypeScript 不进依赖，需要时再装（见 `docs/06-install.md`）。
- 真实模型冒烟：曾用 OpenAI 兼容网关做过流式冒烟与工具调用端到端验证，过程记录见 `CHANGELOG.md`。
- 运行实例：本机 systemd 用户服务 `matrixcore.service`，`/health` 返回 `{"status":"ok","version":"0.1.0",...}`。

## 当前版本与状态

- 版本号：`0.1.0`（根目录与全部 8 个子包的 `package.json` 共 9 处均为 0.1.0；`PLAN.md` 顶部的 v0.3 是计划文档版本，不是包版本）
- 里程碑：M0-M8 全部标记完成（见 `CHANGELOG.md` 与 `PLAN.md`）
- planned 未做：见根目录 `PLAN.md`「5. 剩余阻塞项」

## 已知缺口（不夸大）

1. MatrixBot 侧把 `matrixcore` 当新后端接入需要 MatrixBot 本体加桥接层（不在本仓库、本 Agent 无 MatrixBot 源码修改权限）。
2. 真实业务 skills/MCP 需要业务侧按契约提供网关；仓库里的 `reference-gateway` 只有演示工具 `echo`/`time`/`add`。
3. 类型检查跑通了，但 TypeScript 不进依赖：要在干净机器上单独装 `typescript` + `@types/node` 才能跑 `npm run typecheck`（`npm test` 本身不依赖类型检查）。
4. 没有公开的压测/性能报告，现有只是单机功能与端到端测试。
5. 测试数已更新为 86 项（文档一致性/脱敏回归 3 项 + 记忆账号不写死与源码脱敏回归 2 项）。
