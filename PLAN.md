# MatrixCore 开发计划

版本 v0.2 · 2026-12-24

## 1. 目标与边界

MatrixCore 是 MatrixBot 的专用 Agent，以独立进程运行的微内核形态存在，负责内核本身的设计与实现。

### 内核里放什么

- 统一消息模型（Event / Session / Channel / Turn）
- 事件路由与调度总线
- Agent 运行循环：收消息 → 拼上下文 → 调模型 → 调工具 → 回消息
- 协议适配器接口与插件加载
- 外部能力接口（抽象层，只定协议不实现）
- 配置、凭据引用、持久化存储
- 进程生命周期、健康检查、日志

### 内核里不放什么

- 技能（skills）实现
- MCP 客户端与具体工具
- 具体模型供应商 SDK
- 微信、邮件、待办、看板等业务服务集成
- 界面渲染与通道格式化细节

这些全部以外部能力形式存在，由 MatrixBot 提供，内核只通过接口调用。

### 独立性

内核不 import MatrixBot 代码、不依赖其数据库，通过协议适配器与 MatrixBot 通信（HTTP/SSE 桥接）。拿掉 MatrixBot 后内核仍能单独启动、接其他适配器运行。

## 2. 语言与选型

- TypeScript + Node.js 24，零第三方运行时依赖，Node 直接运行 `.ts`。
- 存储：`node:sqlite` 单文件持久化，独立于 MatrixBot 的库。
- 模型供应商：`packages/external/providers/openai-compatible`，不依赖供应商 SDK。

## 3. 目录结构

```
matrixcore/
  packages/
    kernel/src/        微内核本体（无第三方业务依赖）
      model/           统一消息模型：Event Session Channel Message
      bus/             事件总线
      session/         会话表与通道索引
      ports/           ModelPort / ToolPort / PromptPort / StorePort
      runtime/         阶段化回合循环
      store/           SQLite 持久化
      protocol/        协议适配器接口与注册表
      lifecycle/       日志
      kernel.ts        编排、调度、健康检查、取消、优雅退出
      main.ts          进程入口
    external/
      providers/openai-compatible/  OpenAI 兼容流式模型接入
      capabilities/http-client/     外部能力网关 HTTP 客户端
    protocol-adapters/
      cli/             本地交互/调试适配器
      http/            通用 HTTP 桥接协议（POST + SSE）
      matrixbot/       MatrixBot 协议适配器
  tests/
  docs/
  deploy/
  scripts/
```

## 4. 里程碑

### M0 · 内核骨架 · 已完成

- 统一消息模型与事件总线
- CLI 适配器、健康检查、结构化日志
- 验收：CLI 一行输入一行输出，进程可优雅退出；测试覆盖。

### M1 · Agent 运行循环 · 已完成

- `ModelPort` 流式接口与 OpenAI 兼容 Provider（Matrix Token API 实测通过）
- 会话上下文拼装、`PromptPort` 分段注入、流式增量事件
- `ToolPort` 工具调用协议与循环上限保护
- 验收：不带内置工具完成多轮对话并保持会话；工具调用与结果回写测试通过。

### M2 · 外部能力接入层 · 已完成

- `PromptPort` / `ToolPort` 接口落地
- HTTP 能力网关客户端（提示词、工具列表、工具执行），内核不出现具体 skill/MCP 实现
- 验收：客户端与网关契约测试通过；真实技能/MCP 网关服务需外部提供后接 `MATRIXCORE_CAPABILITY_BASE_URL`。

### M3 · 多协议适配器 · 已完成

- 协议适配器规范与模块加载
- CLI 适配器、HTTP 桥接适配器、MatrixBot 适配器（`/matrixbot/v1`）
- 同一内核实例多适配器挂载、按通道隔离
- 验收：HTTP/SSE 端到端测试与多适配器隔离测试通过。
- 说明：真正把 matrixcore 接入 MatrixBot 对话列表需 MatrixBot 侧新增后端桥接（属 MatrixBot 源码改动，交运维）。

### M4 · 稳定与交付 · 已完成

- SQLite 持久化与重启恢复
- 工具异常兜底、最大迭代保护、模型超时、回合取消
- HTTP 限流、鉴权、健康检查
- 端到端测试（18 项）与 systemd/启动脚本模板
- 验收：重启后会话续上，测试全部通过。

### M5 · 效率、稳定与 Harness 边界 · 已完成

- token usage 解析（`stream_options.include_usage`）与回合/会话累计计量
- 上下文按历史条数与输入 token 预算裁剪，工具结果头尾保留截断
- 工具并行执行（并发上限）、单工具超时、重复调用拦截
- `PolicyPort` 策略闸门（内置工具名单策略，策略异常 fail-closed）
- 模型可重试错误指数退避重试（仅未输出文本前）
- 输入字符、输出字符、输出 token、单轮/单回合工具配额、会话队列深度、退出超时边界
- SQLite 版本化迁移（`PRAGMA user_version` + WAL）
- HTTP 取消接口 `POST /v1/cancel`
- 测试增至 29 项，真实 Matrix Token API 冒烟验证 usage 计量正常

### M6 · 扩展能力 · 已完成

- 工具进度事件 `tool.started` / `tool.finished`（含耗时、错误摘要），HTTP/MatrixBot SSE 透传
- 上下文摘要压缩中间件：`ExtractiveContextSummarizer` 与 `LlmContextSummarizer`，支持按环境变量切换、失败回退内置裁剪
- 外部能力网关参考实现：`/health`、`/prompt`、`/tools`、`/tools/execute`、Bearer 鉴权与演示工具
- 真实模型 + 参考网关端到端验证：模型调用 `add` 工具得到 5，policy 白名单生效，usage 正常计量
- 测试增至 35 项

## 5. 剩余阻塞项

- MatrixBot 后端桥接：需 MatrixBot 侧新增 `matrixcore` 后端类型/桥接层（属 MatrixBot 源码改动，当前无改动权限）。
- 真实业务 skills/MCP：由 MatrixBot 业务侧按 `docs/05-configuration.md` 契约提供网关实现后接入。
