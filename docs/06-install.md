# 安装与启动

## 环境要求

- Node.js 24+（直接用 Node 运行 `.ts`，不需要构建步骤）
- 无第三方运行时依赖，`npm install` 不需要跑，也没有依赖要装
- 可选：SQLite 用 `node:sqlite`，随 Node 内置
- 可选：类型检查需要 `tsc` 与 Node 类型定义，仅在需要时临时装（不进 `package.json` 依赖，保持零依赖）：`npm i --no-save typescript@5 @types/node@24`

## 拿到代码

```bash
git clone <仓库地址> matrixcore
cd matrixcore
node -v          # 应为 v24 以上
```

## 三种跑法

### 1. 不带任何配置（回显模式，验证内核活着）

```bash
npm start
# 输入一行文字，输出同一行；Ctrl-D 或 Ctrl-C 退出
```

### 2. 跑测试

```bash
npm test          # node:test，当前 81 项全部通过，约 25 秒
npm run typecheck # 先 npm i --no-save typescript@5 @types/node@24（不进依赖）
```

### 3. 接真实模型（OpenAI 兼容端点）

```bash
MATRIXCORE_MODEL_BASE_URL=<网关地址>/v1 \
MATRIXCORE_MODEL_NAME=<模型名> \
MATRIXCORE_MODEL_API_KEY=<密钥> \
node packages/kernel/src/main.ts --log-level warn --db ~/.matrixcore/core.db
```

## 常驻服务

1. 复制环境变量模板：`deploy/matrixcore.env.example` → `~/.config/matrixcore/env`，填入模型网关、端口、密钥，权限设 600。
2. 复制服务模板：`deploy/matrixcore.service` → `~/.config/systemd/user/matrixcore.service`，按需改工作目录和 `ExecStart` 里的适配器参数。
3. 启动：

```bash
systemctl --user daemon-reload
systemctl --user enable --now matrixcore.service
systemctl --user status matrixcore.service --no-pager
curl -s http://127.0.0.1:8799/health
```

也可以用启动脚本：`scripts/run.sh`（自动加载 `~/.config/matrixcore/env`，多余参数原样传给入口）。

## 验证接口

```bash
# 健康检查
curl -s http://127.0.0.1:8799/health

# HTTP 适配器接一条消息
curl -s -X POST http://127.0.0.1:8799/v1/messages \
  -H 'Content-Type: application/json' \
  -d '{"channelId":"demo","text":"你好"}'

# SSE 订阅回包
curl -N http://127.0.0.1:8799/v1/events?channelId=demo

# 不带密钥的适配器验证
curl -s http://127.0.0.1:8799/v1/capabilities
```

配了 `MATRIXCORE_HTTP_TOKEN` 时，接口要带 `Authorization: Bearer <token>`。

## 不联网跑通的最小示例

`examples/tool-demo.ts` 进程内装配内核、自定义协议适配器、假模型和一个 `add` 工具，演示工具调用循环：

```bash
node examples/tool-demo.ts
# 回复：结果是 {"sum":5}
```

不带模型也能走流式的端到端示例在 `tests/cli-model-e2e.test.ts`（用 `tests/fixtures/fake-model.ts` 当模型端口）。
