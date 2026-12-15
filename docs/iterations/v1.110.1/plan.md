# dsh-git-tree v1.110.1 执行计划（按仓库现场校正）

> 依据：已批准的 v1.110.1 计划。首次校验发现其 host/src、client/src、test/mutations、pii:check 等路径/API 不属于本仓库；在任何产品代码修改前先将路径索引更正为现场结构。

## 现场路径索引

| 区域 | 当前真实路径 |
|---|---|
| Host 路由注册与会话数据 | `index.js` |
| 客户端 UI、Chat 适配、子 Agent 泳道 | `client.js` |
| 纯逻辑回归测试 | `test/logic.mjs` |
| Host 路由测试 | `test/apps-host.mjs` |
| 真实 Host 验证器 | `scripts/verify-live.mjs` |
| 完整测试入口 | `package.json` 中的 `npm test` |
| 质量检查 | `scripts/docs-check.mjs`、`scripts/pii-scan.mjs`、`scripts/lint-css-geometry.mjs` 等 |
| 版本记录 | `CHANGELOG.md`、`package.json` |

本仓库是根目录 `index.js` + `client.js` 的经典插件结构；没有 `host/src/routes/git-tree.ts`、`client/src/state/gitTreeStore.ts`、`test/mutations/` 或 `scripts/mutation-check.sh`。变异验证使用一次性临时副本/脚本，不建立长期的虚构目录。

## 当前运行与已知证据

- 当前已安装 DSH：`0.3.0-rc.2`（`E:/APP/dsh/resources/runtime/primary-runtime/runtime.json`），不是最初计划写的 rc.1；对应 asar 中 sidebar/session/chat 包也为 rc.2。
- 当前 GitTree 插件：v1.110.0，HEAD `5eb44c5`；运行 host 在 2026-12-15 08:58 启动，插件磁盘代码在启动前，加载版本与 HEAD 一致。
- 端口 `65058` 是 DSH WebServer；匿名 `/git-tree/health`→401、未知 `/git-tree/nope`→404，只证明路由已注册并要求认证，不证明认证后的 200。端口 `9230` 是 PTC，不是 GitTree Host。
- Browser backend 目前为 none；不重启 DSH、不读取/请求签名 cookie，不将 401 描述为实际 UI 认证失败。

## 本轮用户症状与根因

用户选择的体验问题：**子 Agent 轨迹太少**。

DSH rc.2 `SessionRetainOptions.facets` 注释明确：未声明的 facet 不会计算。`dsh-client-ui-conversation` 只有 reference 持有 `facets.conversation` 才组装 Chat；GitTree `client.js` 在子会话 `svc.retain()` 中漏传该 facet，导致 `ChatSnapshot.legacy.nodes` 永远为空，读取路径只能退化成 turnOutline 的每轮任务/结果摘要。

本轮单一修复范围：让 GitTree 的 retained child session 明确保留 `conversation` facet，并为这条契约补回归测试。catalog 按下标配对、重会话只读活跃子项、60 行上限等是其他候选，本轮先记录为后续项，不与根因修复混改。

## 完成判据

- `retain` 实参包含 `facets: { conversation: true }`，并保留默认 connection 行为及 signal。
- 新增回归断言能杀死“移除 conversation facet”与“调用点绕开正确选项”两类变异。
- `node test/logic.mjs`、`node test/apps-host.mjs`、`npm test`、docs/PII/CSS 检查通过；新版本日志明确标注实测 DSH 为 rc.2。
- 不重启 DSH；按已批准计划发版 v1.110.1、验证 CI 与归档。