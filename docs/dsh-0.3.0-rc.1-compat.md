# DSH 0.3.0 兼容记录

> 文件名沿用原计划的 `dsh-0.3.0-rc.1-compat.md`；**实测版本是 `0.3.0-rc.2`**（`resources/runtime/primary-runtime/runtime.json` 的 `desktopVersion`，asar 内 `@deepseek-ai/dsh-*` 包亦为 rc.2）。原计划写作 rc.1 属标注偏差。

## 已确认的 API 变化与对策

| # | 变化 | 版本 | 对策（v1.110.0 / v1.110.1） |
|---|---|---|---|
| 1 | `connection.requestRejection` 整个移除 | 0.3.0 | 删 `fence()` 与 7 处调用；7 条路由显式 `auth:'required'`；`inject` 收敛为 `['webServer']` |
| 2 | `session.projections.get(key)` 移除，只剩 `faceOf(key)` → `ObservableSnapshot` | 0.3.0 | `readOneProjection()` 先 `faceOf(key).getSnapshot()`，再退回旧 `get(key)` |
| 3 | `sessions.list` 变成 `ObservableSnapshot`（不再是函数） | 0.3.0 | 两条分支都走：函数取数组，快照取 `getSnapshot().ids` 再映射 `byId` |
| 4 | `binding.session.cwd` / `workingDirectory` 不存在 | 0.3.0 | 回退到 `list.getSnapshot().byId[id].cwd`，做字符串类型检查 |
| 5 | `sessions.retain()` 的 `facets` 缺省为空集；Chat 组装只在持有 `conversation` 时进行 | 0.3.0 | **v1.110.1**：`childRetainOptions()` 显式 `facets:{conversation:true}` |

## 验证口径

- **能证**：路由已注册且要求认证（`/git-tree/health` → 401，`/git-tree/nope` → 404）；6 条 exact + 1 条 prefix；facet 契约、`ChatSnapshot.legacy.nodes` 的节点形状（`ToolResultNode{k:tool-result,time,callId,name,isError}`、`AssistantMessageNode{k:assistant,time,blocks}`）来自 rc.2 源码逐条核对。
- **不能证**：认证后的 200、面板在真实浏览器中的渲染结果——需要浏览器签名 cookie；本机浏览器自动化后端不可用，截图接口被环境拒绝。
- **不要用 401 推断 UI 故障**：`/api` 前缀同样 401，鉴权门在没有凭据时一律 401，它不区分「插件坏了」。

## 升级到新 DSH 时的检查清单

1. `resources/runtime/primary-runtime/runtime.json` → 记下真实 `desktopVersion`（别沿用上次的值）。
2. `ctx.sessions.retain` 调用是否带 `facets`；`ctx.sessions.retainInfo(id).getSnapshot().retainedFacets.conversation > 0`。
3. `legacy.nodes` 非空才说明 Chat 真的折叠了；空数组不等于「加载中」。
4. `connection` 上是否还有 `requestRejection` / `admit`；`WebRoute.auth` 缺省值是否仍为 `required`。