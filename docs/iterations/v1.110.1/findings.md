# v1.110.1 · 探针汇总与切片选择

| 探针 | 结果 | 产物 |
|---|---|---|
| P1 Host 鉴权/路由 | 7 路由已注册且要认证（401）；未注册 404；认证后 200 不可证 | `p1-host-auth.txt` |
| P2 客户端 API 适配 | rc.2 契约核对：faceOf / sessions.list / cwd 三处改法正确；**retain 漏 facets 是真根因** | `p2-client-adapter.txt` |
| P3 UI 状态 | 无法采集（backend=none；截图被环境拒绝） | `p3-ui.txt` |

## 选择规则（按计划 §3）

S1（auth transport）与 S2（store adapter）的触发条件都**不成立**：P1 未出现「有 cookie 200 / 无 cookie 401」的对照，
S2 的 ObservableSnapshot 订阅形状在 rc.2 源码下已被 v1.110.0 正确订阅。S3（路由漂移）也不成立（401/404 差分正确）。

探针另发现一条证据充分、可单点修复、且直接对应用户症状的缺陷，故按同一「单一范围」规则选择它：

SELECTED = DEF-1 · 子会话 retain 未声明 facets:{conversation:true}（轨迹只剩任务/结果）

## 排序缺陷清单

| 级别 | 缺陷 | 证据 | 状态 |
|---|---|---|---|
| P0 | DEF-1 retain 漏 conversation facet → Chat 恒空 | P2 §已确认 2/3/4 + 用户症状 | **本版已修** |
| P1 | DEF-2 catalogList[k] 按下标配对 lane.id | 代码 buildRelayTree:3736；失败派发不占位 | 后续 |
| P1 | DEF-3 重会话只读活跃且前 8 条 | client.js discover 降档分支 | 后续 |
| P2 | DEF-4 合并期只认 tool-result/含文本 assistant、60 行上限偏老 | client.js 4149-4174 | 后续 |
| P2 | DEF-5 无 cookie 无法验证认证后 200 | P1/P3 | 环境限制 |