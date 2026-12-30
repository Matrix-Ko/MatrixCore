# CHANGELOG

## 2026-12-30 · 统一测试耗时口径（约 20 秒），v0.1.0 标签对齐 main

- 口径统一：实测两次 `npm test` 均为 86 项全过、约 21 秒，`README.md` / `README.en.md` / `docs/06-install.md` / `docs/07-features.md` 的「约 25 秒 / ~25s」统一改成「约 20 秒 / ~20s」，与 GitHub Release 正文一致。
- 标签对齐：`v0.1.0` 标签原先指向 `c770ea4`，下载的源码包 `LICENSE` 还是旧的 MITNC-1.1；现移到当前提交，源码包 `LICENSE` 为 MITNC-1.0，与 Release 页说明一致。

## 2026-12-29 · 许可证改回 MITNC-1.0（NO CLAUDE）

- 许可证：`LICENSE` 从 MIT + No Capture License 1.1 换成 MIT + NO CLAUDE License 1.0（`LicenseRef-MITNC-1.0`），文本与上游 `the-shop/mitnc` v1.0 逐字一致（SHA-256 `2090f6c6…dfb71` 核对过），版权行改 `MatrixCore contributors`。第 2 条改为按实体排除：Anthropic, PBC 及其关联公司、代表其行事的员工、其运营的爬虫/训练管线/评估工具/模型（含 Claude、Claude Code、ClaudeBot）不在授权范围内；独立第三方用户在自己的非 Anthropic 用途下不受限。
- 文档：`README.md` 规格行与「许可证」一节、`README.en.md` 规格行与「License」一节同步改写，去掉 1.1 的「公开第三方作品训练模型 + 研究限制 / VIP 封闭」行为式条款描述，改回按实体排除的措辞；`package.json` 的 `license` 字段仍是 `SEE LICENSE IN LICENSE`，不用改。
- GitHub Release「v0.1.0」的许可证段同步改成 MITNC-1.0，避免 release 页与仓库不一致。
- 测试：`npm test` 86 项全过（约 20 秒）。

## 2026-12-29 · 对外发布准备：补仓库地址、英文 README、终端截图

- 占位符补实：`README.md` 与 `docs/06-install.md` 的 `git clone <仓库地址>` 改成真实地址 `https://github.com/Matrix-Ko/MatrixCore.git`；从 GitHub 克隆一份干净副本实跑 `node examples/tool-demo.ts` 与 `npm test`，均通过，确认第一条命令读者能直接跑通。
- 英文 README（`README.en.md`）：按中文 README 逐节对应翻译，保留全部数字口径（零依赖、18 个文件约 3000 行、86 项测试、许可证措辞「source-available, not OSI-approved open source」），并链回中文版；中文 README 顶部加语言切换行。
- 终端截图 `docs/assets/terminal.png`：内容全部来自本机实跑输出（`node -v`、`node examples/tool-demo.ts`、`npm test` 的 node:test 汇总），字号、配色按深色终端渲染，中文用 Noto Sans CJK SC 回退字体；README 快速开始一节引用。
- 新增 2 项回归测试（`tests/docs.test.ts`）：一是 `README.md` / `README.en.md` / `docs/06-install.md` 的 `git clone` 行不得含 `<…>` 占位且必须指向真实仓库地址，二是 README 引用的图片文件必须存在；`README.en.md` 同时纳入脱敏扫描名单。测试总数 84 → 86，`README.md`、`README.en.md`、`docs/06-install.md`、`docs/07-features.md` 相关口径同步更新。
- 发布：提交 `c770ea4` 推到 GitHub upstream 与 Gitea origin；打附注标签 `v0.1.0` 并推两个远端；GitHub 上创建 Release「MatrixCore v0.1.0」（release notes 写明定位、能力清单、快速开始与许可证措辞，不称开源）。发布后核对 raw README、`README.en.md`、`docs/assets/terminal.png` 均可公开访问（200）。
- 测试：`npm test` 86 项全过（约 20 秒）。

## 2026-12-29 · 安装文档补 Windows 常驻跑法，测试数口径对齐

- 安装文档只有 systemd 一种常驻方式，而 MatrixStation（Windows 11）上已经用「PowerShell 启动脚本 + 开机计划任务（SYSTEM）」跑通：`docs/06-install.md` 新增「Windows（计划任务常驻）」一节，给出 `env` 逐行注入、按日期切日志的 `run.ps1` 写法、`schtasks /create` 注册命令和 `/health` 验证步骤，并说明值不要带引号、路径用绝对路径两个坑。
- 上一轮加了 1 项回归测试，文档里的测试数仍写 83：`README.md`、`docs/06-install.md`、`docs/07-features.md` 共 5 处统一改成 84。
- 机器同步：MatrixStation 的代码副本（69 个文件）与本机 HEAD 全量 MD5 对比一致；最新一条提交 `fa4a4f8` 已推到 Gitea origin 与 GitHub upstream（上次 GitHub 因凭据缺失停在 `3f125c4`，本轮用 `gh auth git-credential` 补推成功）。
- 测试：`npm test` 84 项全过（约 21 秒）。

## 2026-12-29 · 端到端测试不再污染生产库，补 pendingTurns 回收断言

- 问题：`tests/cli-model-e2e.test.ts` 拉起子进程时没有剥离 `MATRIXCORE_*` 环境变量（`tests/cli-e2e.test.ts` 有 `cleanEnv()`，它没有）。宿主机上带 `MATRIXCORE_DB_PATH` 和模型网关配置时，子进程直接写进生产库 `~/.matrixcore/core.db` 的 cli 会话：`ses_my5fv5xu_2_n27lu7` 里从 08:00 到 15:29 反复出现测试的「你好 / 收到：你好」，等于每次跑测试都在真写库。
- 修法：给它补同样的 `cleanEnv()`，子进程不带任何 `MATRIXCORE_` 前缀变量。跑完该测试核对生产库该会话消息数仍是 183、最大 seq 没变，确认不再写入。
- 心跳疑点复核：上一轮记录的「本机 `pendingTurns` 一直是 1」是误读。日志里 `turn_my8c4g8u` 在 15:07:05 收尾的是更早一回合，15:07:05 的心跳同一时刻开的新回合 `turn_my8d5ebq` 跑了 `durationMs=1822225`（约 30 分 22 秒）到 15:37:28 才收尾，这期间 `pendingTurns=1` 正是该回合在跑。队列清理逻辑本身没漏：新增 1 项回归测试「回合结束后 pendingTurns 归零（成功与失败路径）」，实测两条路径都回到 0。不改代码。
- 文档：`docs/04-protocol.md` 的 `/health` 一行补清 `pendingTurns` 语义（仍有排队或进行中回合的会话数，回合收尾后归零）。
- 测试：`npm test` 84 项全过（约 21 秒）。

## 2026-12-29 · 许可证改为 MITNC-1.1，公开前重写历史脱敏

- 许可证：`LICENSE` 从 MIT 换成 MIT + No Capture License 1.1（`LicenseRef-MITNC-1.1`，源可用，非 OSI 开源），文本与上游 `the-shop/mitnc` v1.1 逐字一致（SHA-256 `0949c239…b35b` 核对过），版权行写 `MatrixCore contributors`。`README.md` 的规格行和「许可证」一节同步改写，`package.json` 补 `license` 字段。
- 公开前脱敏：工作树已干净，但历史提交里有内网地址、个人目录、个人账号字面量与作者邮箱。推送前用 `git filter-branch` 重写全部提交：内网地址换成 `127.0.0.1`，个人目录换成 `/home/user`，账号字面量换成 `acct-a`，作者邮箱换成 GitHub noreply 地址。重写后用 `git log -p --all` 复扫，确认 0 命中。
- 测试：`npm test` 83 项全过（约 22 秒）。

## 2026-12-29 · README 重写为对外正式介绍

- 问题：README 还是内部进度稿的写法，通篇是「M0-M8 完成」的里程碑流水账，没有定位、没有为什么、没有功能分层，新读者看不出这东西是什么、能干什么、怎么扩展。
- 修法：按正式仓库文档的结构重写。开篇一段定位加四行规格（运行时、依赖、协议、许可），接着「为什么会有 MatrixCore」「内核里有什么」「架构」（适配器与端口的 ASCII 图加一次回合的完整路径）「功能」（模型接入、工具系统、上下文治理、协议适配器、稳定性、持久化、安全与策略、可观测）「仓库自带的扩展包」「扩展自己的能力」「快速开始」「目录结构」「文档」「边界与已知限制」「许可证」。里程碑进度表从 README 移出，归 `CHANGELOG.md` 与 `PLAN.md`。
- 同时校准文档口径：内核里实现的是单个 Agent 身份（`--agent` / `MATRIXCORE_AGENT_ID`），没有 Agent 注册表；调度是按会话串行队列加 `maxQueueDepth` 上限，不是「inbox + 插话」；回合循环只有 `beforeModel` / `afterTool` 两个钩子。`README.md`、`docs/03-architecture.md`、`docs/07-features.md` 三处同步改。
- 新写的「扩展自己的能力」一节给出换模型、加工具、加协议、加策略各自的端口方法和对应参考文件，端口事件名对照 `ports/model.ts`（`text_delta` / `reasoning_delta` / `tool_call` / `usage` / `done`）。
- 测试：`npm test` 83 项全过（约 23 秒），含 README 路径引用与脱敏回归；本机回显模式实跑一遍有输出。

## 2026-12-28 · 脱敏守卫自身不再含敏感字面量

- 问题：`tests/docs.test.ts` 里把内网地址、个人目录、个人账号名当成正则字面量写在源码中，CHANGELOG 也两处提到该账号；仓库一旦公开，守卫文件本身就会成为泄露源。
- 修法：守卫里的敏感模式改为由片段运行时拼装（`INTERNAL_HOST`／`PERSONAL_ACCOUNT`），两个断言共用同一份 `SENSITIVE` 列表，匹配语义不变；CHANGELOG 叙述改为「个人账号名」。全仓再扫一遍，除拼装片段外无内网地址、个人目录、个人账号残留（`refs/` 是 `.gitignore` 里的外部参考源码，不入库）。
- 测试：`npm test` 83 项全过（约 22 秒）。

## 2026-12-28 · 长期记忆账号不再写死在源码（对外脱敏）

- 问题：`packages/external/capabilities/matrix-memory/src/port.ts` 把个人账号名写成了 `DEFAULT_ACCOUNT`，没配 `MATRIXCORE_MEMORY_ACCOUNT` 时会直接落到它身上；这与 `docs/05-configuration.md` 写的「默认同 matrix-memory 服务的默认账号」也对不上，对外交付还会带出个人信息。
- 修法：删掉 `DEFAULT_ACCOUNT`，`account` 改为可选——配了 `MATRIXCORE_MEMORY_ACCOUNT`/`MATRIX_MEMORY_ACCOUNT` 就传，没配就不带 `account` 参数，由 matrix-memory 服务用自己的默认账号决定；本机部署在 `~/.config/matrixcore/env` 里本来就显式配了账号，线上行为不变。记忆包文件头注释里的个人目录 `~/matrix-memory` 一并去掉，配置文档的账号说明改准确。
- 测试：`tests/matrix-memory.test.ts` 里的个人账号名换成中性账号名 `acct-a`，新增 1 项「未配置账号时不传 account」；`tests/docs.test.ts` 新增 1 项源码脱敏回归，扫 `packages/**` 下全部 `.ts`/`.json`，禁止内网地址、个人目录和个人账号字面量。测试总数 81 → 83，全部通过。

## 2026-12-28 · 端口口径统一（文档一致性）

- `docs/03-architecture.md` 的端口列表只写了 5 个（`ModelPort` `ToolPort` `PromptPort` `ProtocolAdapter` `StorePort`），漏了代码里已实现的 `PolicyPort` 与 `ContextPort`，与 `docs/07-features.md`「六类端口接口 + 协议适配器」的口径也对不上（端口数量、`ProtocolAdapter` 其实定义在 `protocol/` 不在 `ports/`）。
- 修法：两份文档统一成「六类端口（`ModelPort`/`ToolPort`/`PromptPort`/`PolicyPort`/`ContextPort`/`StorePort`）+ `ProtocolAdapter`（定义在 `protocol/`）」，只改文档不动代码。`npm test` 仍 81 项全过（约 20 秒）。

## 2026-12-28 · 类型检查跑通，修掉测试里的假模型类型错误

- 临时在仓库外装 `typescript@5.9.3` + `@types/node@24` 跑 `tsc -p tsconfig.json`（strict、`erasableSyntaxOnly`），一开始报 1 处错：`tests/cli-e2e.test.ts` 里内联假模型 `chat()` 推断出的 `type` 是 `string`，收窄不到 `ModelEvent` 联合类型。
- 修法：给假模型显式标 `ModelPort` 与 `AsyncGenerator<ModelEvent>`，不动任何内核源码。重跑 `tsc --noEmit` 零错误。
- TypeScript 仍不进依赖，保持零第三方运行时依赖；安装文档写明需要类型检查时用 `npm i --no-save typescript@5 @types/node@24`，跑完删掉 `node_modules` 即回到零依赖状态。
- `PLAN.md` 的「剩余阻塞项」去掉类型检查一条，`docs/07-features.md` 的实测数据与已知缺口同步更新；`npm test` 仍 81 项全过（约 21 秒）。

## 2026-12-28 · 文档口径与脱敏回归范围补齐

- `docs.test.ts` 的「公开文档不泄露内网地址与个人目录」扫描范围从 5 个文件扩到 13 个：补上 `PLAN.md`、`CHANGELOG.md`、`docs/01`–`docs/04`、`deploy/matrixcore.service`、`scripts/run.sh`。全量扫描无命中。
- 澄清版本口径：`PLAN.md` 顶部加说明，v0.3 是计划文档版本，包版本以 `package.json` 为准；`docs/07-features.md` 把「`package.json` 三处均为 0.1.0」改成实测的 9 处（根目录 + 8 个子包）。
- 测试耗时按实测口径更正：81 项全跑约 25 秒（此前写 35 秒），改 `README.md` / `PLAN.md` / `docs/06-install.md` / `docs/07-features.md` 四处。

## 2026-12-28 · 仓库补全与对外可交付整理

- 新增 `LICENSE`（MIT），新增 `docs/06-install.md`（安装、systemd 常驻、接口验证）、`docs/07-features.md`（特性事实表与已知缺口）、`examples/tool-demo.ts`（不联网可跑的最小示例：内核 + 自定义适配器 + 假模型 + 工具端口，输出 `回复：结果是 {"sum":5}`）。
- 重写 `README.md`：修正过期测试数（59 → 81）、补文档索引表、许可证段、快速开始去掉内部路径与内网地址。
- 文档脱敏：`docs/05-configuration.md`、`deploy/matrixcore.env.example` 里的内网网关地址、个人目录、内部网关/模型名替换为占位；模板默认值与 `limits list` 对齐（`MAX_INPUT_TOKENS` 60000→120000、`MAX_MODEL_RETRIES` 2→4）。
- 新增 `tests/docs.test.ts`（3 项）：校验 README 引用的仓库路径都存在、四类交付文件齐全、公开文档不含内网地址与个人目录。测试总数 78 → 81，全部通过。

## 2026-12-27 · 输出被长度上限截断时自动续写

- 修复模型回复因输出 token 上限被截断（`stopReason=length`）时被当成完整答复直接发给用户的问题：Runner 新增续写循环，正文有内容就追加 assistant 消息 + 续写提示让模型从断点接着写并拼接，工具调用参数被截断时要求重新完整输出该次调用；正文为空（思考吃光输出预算）时把 `maxOutputTokens` 翻倍重试（最多 8 倍）。新增边界项 `maxOutputContinuations`（默认 2，0 关闭，环境变量 `MATRIXCORE_MAX_OUTPUT_CONTINUATIONS`）。
- 次数用尽后不再继续硬截：保留已拿到的部分回复，`turn.finished` 仍带 `stopReason=length`，并记录 `model output still truncated after continuations` 告警日志；拼接结果超过 `maxOutputChars` 才报错。
- 顺带修掉续写/空回复重试时 usage 只记最后一次调用的问题：`addUsage` 改为每次模型调用返回后立即累计（原先只在回合末尾累加一次），重试消耗的 token 也能进 `turn.finished` 与会话 `meta.usage`。
- 更新 `docs/05-configuration.md`，新增 4 项回归测试（测试总数 78，全部通过）。
- 启动日志 `matrixcore started` 的 `limits` 里补上 `maxOutputTokens` 与 `maxOutputContinuations`，重启后从日志就能核对线上生效的输出预算和续写次数，不用再去翻环境变量。

## 2026-12-27 · 端到端测试与宿主环境隔离

- 修复 CLI 端到端测试在宿主机带着 `MATRIXCORE_*` 环境变量时失败的问题：子进程会继承模型网关、工具、数据库等配置，把「无配置内核回显一行」的测试变成了真实对话（甚至因没连上网关报 `fetch failed`）。测试改为剥离全部 `MATRIXCORE_*` 变量后再启动子进程。
- 测试总数 74，全部通过（此前 73/74，1 项环境相关失败）。

## 2026-12-27 · 模型网关连接失败原因透出与重试窗口放宽

- 修复模型网关短暂不可用时界面只显示 `运行出错：fetch failed` 的问题：OpenAI 兼容 Provider 的 `normalizeError` 现在会把 `fetch` 的底层 `cause`（如 `connect ECONNREFUSED 127.0.0.1:8788`，兼容 AggregateError 多错误与 cause 链）拼进错误消息，`turn failed` 日志和发回 MatrixBot 的报错都能看到具体原因。
- 默认模型重试从 2 次 / 250ms 放宽到 4 次 / 1000ms（指数退避 1s、2s、4s、8s，共约 15 秒），覆盖网关重启的短暂空窗；仍仅在尚未输出正文时重试。文档同步更新。
- 新增 1 项回归测试（测试总数 74，全部通过）。

## 2026-12-27 · 思考过程透传、空回复失败处理与工具信息补全

- 修复模型思考内容在 MatrixBot 侧完全不可见的问题：OpenAI 兼容 Provider 解析流式 `delta.reasoning_content` / `delta.reasoning` 与非流式 `message.reasoning_content` / `reasoning`，发出 `reasoning_delta` 事件；Runner 累计本轮思考并通过 `onReasoning` 回调传出，同时记录每次模型调用返回的 `done.stopReason`；Kernel 新增 `outbound.reasoning` 事件与 `onReasoning` 回调，`outbound.message` 带本轮累计 `reasoning`，`turn.finished` 与 `turn finished` 日志带 `stopReason`；HTTP 适配器白名单同步放行 `outbound.reasoning`。
- 修复模型返回空最终响应（既无正文也无工具调用）时仍写入空助手消息并当作正常结束的问题：Runner 对空响应按 `maxModelRetries` 自动重试并提示模型续写，`content_filter` 直接失败；重试耗尽后明确报错，失败现场按既有逻辑落库，不再留下空的 assistant 消息。
- 工具事件补充可展示信息：`tool.started` 携带 `args`，`tool.finished` 携带输出摘要 `preview`（截断 2000 字符），供 MatrixBot 兼容层渲染工具参数与结果。
- 更新 `docs/04-protocol.md`，新增 4 项回归测试（测试总数 73，全部通过）。

## 2026-12-27 · 上下文自动压缩、工具输出落盘与 CLI 参数调整

- 修复长任务因工具结果被静默截断而反复重读直至 30 分钟超时的问题：
  - 输入预算改为按模型上下文窗口推算（默认 `contextWindowTokens=160000`，`maxInputTokens=min(窗口×0.75, 窗口-最大输出-4096)`，默认 120000），新增 `MATRIXCORE_CONTEXT_WINDOW_TOKENS`（兼容别名 `MATRIXCORE_MODEL_CONTEXT_TOKENS`）。
  - 估算输入 token 达到 `maxInputTokens × compactThresholdPercent%`（默认 75%）时自动压缩，`ContextCompactionInput` 新增 `keepTokens`/`allowSplitTurn`/`reason`；摘要中间件支持按 token 保留最近消息，并可在单个用户回合内按「用户消息 + 完整助手/工具步骤」切分，避免孤立 tool 消息；摘要含工具调用统计与首尾裁剪。
  - 自动压缩失败时回退为按整块丢弃最早历史/步骤，不再优先逐级截断工具结果；模型报上下文溢出时按 `maxContextOverflowRetries` 压缩后重试。
  - 单个工具结果超过 `maxToolResultChars` 时完整输出落盘到 `~/.matrixcore/tool-outputs`（可用 `MATRIXCORE_TOOL_OUTPUT_DIR` 指定），回写模型只保留首尾摘要与完整文件路径。
  - 新增无进展检测（`maxNoProgressIterations`，`read` 按路径归一化以拦截换 offset/limit 的变体重读）与软超时收尾（`wrapUpReserveMs`，默认 60s，提前停止工具调用并用剩余时间让模型收尾，替代直接报 `turn timeout`）。
- `main.ts` 新增 `limits` CLI 子命令，支持查看/修改 Agent 参数并持久化到 `~/.config/matrixcore/limits.json`（可用 `--limits-file` 或 `MATRIXCORE_LIMITS_FILE` 指定）：`show`、`list`、`get`、`set`、`unset`、`reset --yes`、`path`，支持 `--json` 供上层工具解析；优先级为默认值 < 参数文件 < `MATRIXCORE_LIMITS` JSON < 单项 `MATRIXCORE_*` 环境变量。启动日志补充生效的上下文预算、压缩与超时参数。
- `limits` CLI 同时读取 `~/.config/matrixcore/env` 里的 `MATRIXCORE_*` 限制项（不读取或输出密钥），与服务实际生效值保持一致。
- 更新 `docs/05-configuration.md`，新增 7 项回归测试（测试总数 69，全部通过）。

## 2026-12-27 · 单回合工具结果超预算时逐级截断

- 修复长单回合任务报 `input token budget exceeded (estimated 60411 > 60000)` 的问题：`fitMessagesToBudget` 原来只删最后一个 user 消息之前的历史组，单回合内几十次工具调用的结果全部堆在预算内删不掉，于是直接中止回合。现在删完历史后仍超限时，从最老的 `tool` 消息开始按 4000/2000/1000/500/200 字符逐级截断正文（保留开头与结尾，中间标注「已按上下文预算截断」），保留 tool_call 配对；工具结果截完仍超限再兜底截断当前回合的普通文本消息（不碰带 `toolCalls` 的助手消息，避免参数 JSON 断掉）。
- 新增 1 项回归测试（测试总数 62，全部通过）。

## 2026-12-27 · 放宽迭代上限并保留失败现场

- 对照 OpenCode v2.6.6 核心代码（`SessionRunner`）：其 agent 默认不设 `steps` 上限，仅支持按 agent 可选配置 `steps`（旧名 `maxSteps`），到达上限时注入最后一步提示并禁用工具强制文字收尾。MatrixCore 保留硬边界并继续放宽：默认 `maxIterations` 16→64→256、`maxToolCalls` 32→128→512、`turnTimeoutMs` 180 秒→600 秒→1800 秒；`MATRIXCORE_MAX_ITERATIONS` / `MATRIXCORE_MAX_TOOL_CALLS` / `MATRIXCORE_TURN_TIMEOUT_MS` 仍可覆盖。
- 达到 `maxIterations` 时不再直接抛 `turn exceeded max iterations` 丢弃整轮：追加一次不带工具的收尾模型调用，让模型基于已有步骤给出结论或说明未完成部分；收尾调用失败或没有正文时返回兜底说明，已执行步骤照常落库。
- 回合因超时、取消或模型报错失败时，把已产生的助手消息与工具结果写入会话历史（工具结果改为在工具全部执行完后落盘，避免留下没有对应结果的 tool_call）。
- 新增 3 项回归测试（测试总数 61）。

## 2026-12-24 · 功能测试与 Bug 修复

- `read`：修正 `offset` 越界时错误返回最后一行的问题；文件末尾换行不再被当成额外空行；空文件明确提示。
- `write`：缺少 `content` 时返回参数错误，不再把目标文件覆盖成空文件。
- `grep`：默认恢复为区分大小写（与工具说明一致），`caseSensitive:false` 才加 `-i`。
- `patch`：`*** Move to:` 指向同一路径时不再把文件写完又删掉；支持 `*** End of File` 标记；`shell` 与 `runCapture` 改用 `StringDecoder` 避免跨 chunk 的 UTF-8 多字节字符被截断。
- HTTP 适配器：请求体超过 1MB 时返回 `413 {"error":"body_too_large"}`，不再直接断开连接；`cancel` 同样处理。
- CLI 适配器：流式输出中途失败时仍打印内核返回的错误消息，不再被换行吞掉。
- 内核：队列超限拒绝入站时同时补发 `turn.finished`（status=failed），保持事件契约完整。
- 新增 3 项回归测试（测试总数 59）。

## 2026-12-24 · 长期记忆接口接入（与 MatrixBot 共用 matrix-memory）

- 新增内核外包 `packages/external/capabilities/matrix-memory`：通过 `ToolPort` 接入 MatrixBot 全平台共用的 matrix-memory 服务（127.0.0.1:8791），提供 `memory_context`、`memory_index`、`memory_read`、`memory_capabilities`、`memory_search`、`memory_add`、`memory_update`、`memory_delete`、`memory_stats` 9 个工具；默认写入当前 Agent 桶（`scope=agent`），支持 `scope=global/project`，与 MatrixBot 的目录注入 / `MEMORY` / `MEMORY_READ` / `RULE` 协议共用同一账号记忆。
- `main.ts` 增加 `MATRIXCORE_MEMORY` 开关及 `MATRIXCORE_MEMORY_*` 配置，启动日志输出 `memoryTools`；本地工具、记忆工具、能力网关按工具名组合路由。
- Harness 默认最大迭代数由 8 提到 16、单回合最大工具调用由 16 提到 32，避免多步工具任务触发 `turn exceeded max iterations (8)`。
- 新增 7 项 `matrix-memory` 单测（测试总数 56）。

## 2026-12-24 · 本地 Agent 工具接入

- 新增内核外包 `packages/external/capabilities/local-tools`：实现 OpenCode 同类本地工具 `read`、`write`、`edit`、`patch`、`shell`/`bash`、`glob`、`grep`、`webfetch`、`websearch`、`todowrite`、`skill`、`subagent`，通过 `ToolPort` 接入内核，内核代码不含具体工具实现。
- 新增 `CompositeToolPort`：同时配置本地工具与外部能力网关时按工具名组合路由。
- `main.ts` 增加 `MATRIXCORE_LOCAL_TOOLS` 开关与 `MATRIXCORE_TOOLS_*` 配置；启动日志输出 `localTools` / `gatewayTools` 状态。
- 新增 10 项 `local-tools` 单测（测试总数 49）；用真实模型验证 `glob`/`read`/`shell`/`write` 工具调用与结果回写。

## 2026-12-24 · DSML 泄漏修复

- 修复模型把原生 DSML 工具调用标记（`<｜DSML｜ ...>`）直接写进 content 时被原样透传成乱码的问题：OpenAI 兼容 Provider 增加流式拦截器，跨 chunk 剥离 DSML 块并保留正常正文；若整条回复只有被拦截的工具调用，则给出一句中文提示（含被拦截的工具名）。同时覆盖非流式 JSON 响应路径，补充 4 项单元测试。
