# opencode 核心 Agent 实现要点

来源：github.com/anomalyco/opencode（原 sst/opencode），`dev` 分支 `packages/core/src`。参考文件存放在 `refs/opencode-src/`。

## 结构

opencode 的核心由一组 Effect Service 组成，按职责拆分，不追求单文件大循环：

| 服务 | 文件 | 职责 |
|---|---|---|
| Agent | `agent.ts` | Agent 定义注册表：id、mode、prompt、model、tools、permission。区分主 Agent 和 subagent，维护默认 Agent（`build`），对外提供 list/get/resolve/select。 |
| Session | `session.ts` | 会话聚合根：创建/分叉/删除、消息读写、inbox（排队、插话、取消）、切换 Agent/模型、prompt/generate/command/shell/skill/compact、interrupt/resume、revert/stage、权限、cwd。 |
| Tool | `tool.ts` | 工具注册表 + 策略快照：每个请求按权限策略生成 `Snapshot`，只暴露允许的工具定义；`execute` 统一走 before/after hook、结果归一化、取消信号和 Code Mode。 |
| Permission | `permission.ts` | 权限策略独立成服务，工具可见性和执行都受它约束。 |
| Provider | `provider.ts` | 模型供应商与模型解析、鉴权、请求封装。 |
| Bus | `bus.ts` | 事件总线，各服务状态变化通过事件广播，UI/客户端只订阅事件。 |
| State | `state.ts` | 带 editor 的状态容器，变更通知统一走 Bus。 |

## 值得借鉴的点

1. **Agent 是配置，不是循环**：Agent 只描述「用什么提示、模型、工具、权限」，执行逻辑在 Session/Tool 服务里。
2. **Session 是中心抽象**：消息、inbox、流式输出、打断恢复、分叉、回退、切换 Agent/模型全部挂在 Session 上，协议适配器只需要调 Session。
3. **工具快照按请求生成**：不是全局工具表直接给模型，而是按 Agent + 权限 + 上下文生成快照，同时带执行器和取消信号。
4. **事件驱动**：服务之间通过 Bus 发布事件，流式输出和客户端同步不靠回调穿透。
5. **inbox 模型**：用户消息可排队、可插话、可取消，长任务运行中也接收新输入。
6. **依赖注入**：Effect Layer 组装服务，测试可替换。

## 不直接照搬的点

- 依赖 Effect 生态，类型和运行时复杂度高；MatrixCore 首版用轻量抽象即可。
- 能力面很宽（LSP、shell、worktree、code mode、插件），这些属于形态完整的产品；微内核只保留接口。

## 对应到 MatrixCore

- `Agent` → 内核的 Agent 配置注册表（最小：id、指令、模型引用、能力声明）。
- `Session` → 内核会话与 Turn 调度器。
- `Tool` → 内核只定义 `ToolPort` 接口，具体工具由外部能力提供方实现。
- `Permission` → 内核保留策略判定点，策略内容可配置。
- `Bus` → 内核事件总线，适配器订阅后推给各自协议。
- `Provider` → 内核定义 `ModelPort`，供应商实现放到外部。
