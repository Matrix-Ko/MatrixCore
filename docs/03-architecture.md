# MatrixCore 内核设计要点（对照 opencode / Hermes 后修订）

## 内核边界

内核只放七件事，其余全部通过接口外置：

1. 统一消息模型：`Event`、`Session`、`Turn`、`Message`、`Channel`。
2. 事件总线：内核内部状态变化和输出事件统一发布，协议适配器订阅。
3. Agent 身份：进程内一个 Agent，id 来自 `--agent` / `MATRIXCORE_AGENT_ID`，只是配置，不包含循环逻辑。
4. 会话与回合调度：每会话串行队列（同会话排队、不同会话并行）、队列上限保护、取消、持久化、重启恢复。
5. 回合循环：准入 → 拼上下文 → 调模型 → 调工具 → 收尾，阶段化，提供 `beforeModel` / `afterTool` 钩子。
6. 端口接口（只有接口，没有实现，共六类；另加协议适配器）：
   - `ModelPort`：模型调用，流式输出
   - `ToolPort`：工具列表与执行（skills、MCP 全走这里）
   - `PromptPort`：系统提示分段（人设、规范、记忆、技能索引由外部给）
   - `PolicyPort`：策略闸门（工具白名单/黑名单，异常 fail-closed）
   - `ContextPort`：上下文压缩与治理中间件
   - `StorePort`：持久化
   - `ProtocolAdapter`：协议接入（MatrixBot、CLI、未来其他协议，定义在 `protocol/`，不在 `ports/`）
7. 生命周期：配置加载、健康检查、优雅退出、结构化日志。

## 回合流程

```
适配器收到消息
  → 发 Event 到总线
  → 会话 inbox 入队
  → TurnRunner 准入（会话锁/租约）
  → 拼上下文（内核历史 + PromptPort 各段）
  → ModelPort 流式调用
  → 有工具调用则 ToolPort 执行，结果回写后继续循环
  → 持久化消息与结果
  → 发输出事件，适配器按协议格式回发
```

## 从两个参考实现学到的取舍

- 学 opencode：Agent 配置化、Session 做中心抽象、工具按请求生成快照、总线解耦、inbox 支持插话和取消。
- 学 Hermes：回合准入单独处理、主循环按阶段拆分、提示词静态/动态分段。
- 不学 Hermes 的模块膨胀，不学 opencode 的重型 Effect 依赖。
- 压缩、重试、缓存、计费、审批、供应商适配不进内核，作为外部能力或中间件。

## 与原计划的关系

- 原计划 M0-M4 不变。
- M1 的范围收紧为只做阶段化回合循环，重试和压缩推迟到外部能力层。
- 新增约束：内核目录文件数保持精简，任何需求先判断能不能放外部。
