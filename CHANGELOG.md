# CHANGELOG

## 2026-12-24 · 本地 Agent 工具接入

- 新增内核外包 `packages/external/capabilities/local-tools`：实现 OpenCode 同类本地工具 `read`、`write`、`edit`、`patch`、`shell`/`bash`、`glob`、`grep`、`webfetch`、`websearch`、`todowrite`、`skill`、`subagent`，通过 `ToolPort` 接入内核，内核代码不含具体工具实现。
- 新增 `CompositeToolPort`：同时配置本地工具与外部能力网关时按工具名组合路由。
- `main.ts` 增加 `MATRIXCORE_LOCAL_TOOLS` 开关与 `MATRIXCORE_TOOLS_*` 配置；启动日志输出 `localTools` / `gatewayTools` 状态。
- 新增 10 项 `local-tools` 单测（测试总数 49）；用真实模型验证 `glob`/`read`/`shell`/`write` 工具调用与结果回写。

## 2026-12-24 · DSML 泄漏修复

- 修复模型把原生 DSML 工具调用标记（`<｜DSML｜ ...>`）直接写进 content 时被原样透传成乱码的问题：OpenAI 兼容 Provider 增加流式拦截器，跨 chunk 剥离 DSML 块并保留正常正文；若整条回复只有被拦截的工具调用，则给出一句中文提示（含被拦截的工具名）。同时覆盖非流式 JSON 响应路径，补充 4 项单元测试。
