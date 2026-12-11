# GitTree 架构 / Architecture

> 本文写给要改这个插件的人。源码里符号名比行号可靠，所以下文一律用**符号名**定位（在文件里搜即可），不给会随版本漂移的行号。

## 1. 两个半边 / Two halves

插件被刻意切成两个进程边界上的半边：

| | 浏览器半边 `client.js` | Host 半边 `index.js` |
| --- | --- | --- |
| 运行在 | DSH 渲染进程（页面里，经典脚本） | DSH 主进程（Cordis 插件，Node ESM） |
| 能做什么 | 读会话状态、画图、写 localStorage、发同源请求 | 读写插件目录文件、`spawn` 本机进程、注册 HTTP 路由 |
| 不能做什么 | **不能启动本机程序**、不碰文件系统 | 不能读浏览器的会话 store |
| 关键入口 | `loadModule()` → `window.__ModuleLoader__.load({ id, factory })` → `inject` + `apply(ctx)` | `export const inject = ['webServer','connection']` + `export function apply(ctx)` |

**为什么这样切**：浏览器沙箱里没有也不该有「拉起一个 exe」的能力；反过来，Host 进程看不到页面上那份会话 store（`state.legacy.nodes` 之类）。于是画图留在浏览器、执行留在 Host，中间只留一组窄路由。这条边界同时是安全边界：浏览器能送的只有条目 id，路径与命令行永远不出 Host（见 `docs/SECURITY.md`）。

## 2. 加载链路 / Load path

```text
profile/package.json
  ├─ dependencies["@local/dsh-git-tree"] = "link:<仓库绝对路径>"
  └─ dsh.profile.bundles = [ ... , "@local/dsh-git-tree" ]
         │
         ▼  Cordis 读插件 package.json
    "dsh": {
      "bundle": { "patch": "./cordis.patch.yml" },      ← Host：把插件 insert 进 profile 的插件表
      "client": { "platform": "web", "immediately": true,
                  "inject": ["@deepseek-ai/dsh-client-ui-sidebar-right"] }  ← 浏览器：把 client.js 注入页面
    }
         │
         ├─ cordis.patch.yml:  - insert: [{ id: dsh-git-tree, name: "@local/dsh-git-tree" }]
         │        └─ Host 进程 import index.js → apply(ctx) → 注册 /git-tree/* 路由（现为七条）
         │
         └─ dsh.client → 页面加载 client.js（经典脚本）→
              __ModuleLoader__.load → factory(require) → require('react') →
              返回 { inject: [...], apply(ctx) } → 注册 tab 类型 / tab 正文 / tab 标题 / 自动打开
```

要点：

- `client.js` 是**经典脚本**（IIFE，无 import/export/JSX，只能 `require('react')`），因为它被原样拼进页面执行，没有构建步骤。
- `package.json` 的 `exports` 同时给出 `.`（Host 入口 `index.js`）与 `./client`（浏览器入口），`files` 白名单保证发布时不漏文件。
- `locale/{zh,en}.json` 只服务插件指南页的元数据文案，和面板 UI 的 `STRINGS` 是两套东西（后者在 `client.js` 里）。

## 3. 数据流 / Data flow

```text
              会话 store（DSH 已持有，插件只读）
   state.legacy.nodes ──────────────┐
   state.legacy.runningCalls ───────┤
   projection('subagentCatalog') ───┤
                                    │   props.__ctx.sessions.retain(child)  ─┐
                                    │   uiConversation.binding(...).target('chat').getSnapshot()
                                    │        → 子会话真实节点（首选）          ├─ outlines
                                    │   读不到时退回 turnOutline / subagentTiming ┘
   localStorage `dsh.gittree.calls.v1.<sid>`（工具条调用记录）──────────────┐
                                    ▼                                      │
                    buildRelayTree(nodes, runningCalls, catalog, outlines, localCalls)
                          │ classify(node) 选择 glyph
                          ▼
                    { rows: Row[], lanes: Lane[], truncated: number }
                          │
              ┌───────────┴─────────────┐
              ▼                         ▼
   useMemo(view)                 useMemo(rowEls)
   单张 SVG：泳道竖线 /         绝对定位的 DOM 行：
   fork & merge 贝塞尔 /        top = index × rowH，
   运行中泳道的流动光带 /       glyph + 标题 + 悬停 tooltip
   节点处 mask 挖洞
              └───────────┬─────────────┘
                          ▼
   交互：聚焦泳道 / 搜索过滤 / 导出 Markdown·SVG / 点击行滚到对话位置
```

> `state.legacy.nodes` 只是**当前窗口**：会话被压缩后旧记录会被 DSH 从会话存储里修剪掉，面板因此少画很多行。这个缺口的成因、实测数字与 `/git-tree/history` 这条桥见第 11 节「两个半边的数据能力差」。

几个容易踩的点，代码里已经处理：

- **`node.args` 是惰性视图**：真实 Chat 节点的 `args` 只有 `field()/text()`，直接读 `.command` 全是 `undefined`。所有取参都走 `rawArgsText` → `safeParse`（`parsedArgs`），否则 `git push` / `git commit` / 派发 brief 在真实会话里一个都识别不到。
- **子会话数据是异步到达的**：`retain` 之后要轮询读；薄数据（只有 `turnOutline`）先渲染但不记为「已取」，拿到更丰富的 Chat 快照再替换；连续 45s 没变长才算收工，收工后仍每 8s 回看一眼（子 Agent 跑到一半安静一会儿很常见）。
- **`useChat` / `useProjection` 是条件调用的**：这几个 hook 要么一直存在（装了对应服务），要么一直不存在（演示兜底），不会中途变化，所以 `useChat ? useChat(SEL) : EMPTY` 是安全的。

## 4. 折叠算法 / Folding algorithm

`buildRelayTree` 是纯函数（不碰 DOM、不读时间），输入五份数据、输出 `{ rows, lanes, truncated }`。顺序如下：

1. **收 launch**：`tool-result` 里工具名是派发类（`subagent` / `subagent_fork` / `workflow` / `team_dispatch`，以及任意 `subagent*`）的，和在飞 `runningCalls` 里的派发调用（按 `callId` 去重，已经出过结果行的不再算在飞），一起进 `launches`，按 `callTime`（没有就用 `time`）稳定排序。
2. **分配泳道**：失败的派发（`isError`）**不开泳道**（子会话根本没起来，开了会让后面所有泳道标签错位一位），只作为主泳道上的错误行。其余每个 launch 依次拿一条新泳道，颜色按 `LANE_COLORS` 循环（主会话恒定第 0 号蓝）。泳道 id 优先用 `subagentCatalog` 投影里的 `childSessionId`，否则用 `callId`。
3. **生成三类行**：
   - **fork 行**（主泳道，glyph `fork`；`team_dispatch` 用 `handoff`）：记录派发参数；
   - **start 行 + 任务行 + 结果行**（子泳道）：任务来自派发参数里的 `brief/prompt/description/task`，结果来自工具结果的正文——**这两条永远拿得到**，不依赖子会话是否还活着；
   - **merge 行**（主泳道，glyph `merge`）：子 Agent 结束合流，拿到真实 `callTime` 时才显示耗时（窗口裁掉调用头时两者相等，不显示 `0s`）。
4. **其它事件成行**：普通工具结果、用户发言、插话/上下文、助手正文（一轮最后一条算「交付点」= `push`）、重试、错误、压缩、命令、在飞工具调用，各按 `classify` 落 glyph。
5. **排序**：`sortTime → seq → order → 原始下标` 四段稳定排序。子泳道内部行的 `seq` 用负数占位，只为和同 `sortTime` 的行排先后。
6. **并行扇出收口**：见下一节。
7. **补子代理明细**：优先子会话真实聊天节点（每个子会话最多 60 行，孙代理不展开）；只有 `turnOutline` 时按泳道时间区间均分铺「任务/产出」；有更细的 `turnOutline` 时删掉父日志那份笼统的「任务」行，避免同一件事写两遍。
8. **交叉引用落泳道**：`send_message` / `wait_agent` / `list_agents` 的参数里提到了某条子泳道的名字或 id，且时间落在该泳道区间内，就把这一行挪到那条泳道上（glyph `xref`）。
9. **只读折叠**：同一泳道上连续 ≥3 个只读工具（`read` / `grep` / `glob`、glyph 仍是 `tool`、且不在跑）折叠成一行「审查 N 处」。
10. **截断**：超过 `MAX_ROWS`（1200）只留尾部；窗口起点如果落在一次派发内部（按 `callId` 分组，扇出节点同时属于它分出的所有子代理的组），把起点前移到组首——**宁可多留，也不把一次派发切成两半**。
11. **定稿端点**：给每行发稳定 id（`r0…`），把泳道的 `forkRowId` / `startRowId` / `endRowId` / `lastRowId` 接上，`active` = 还没有结果。

## 5. 分类器 / Classifier

`classify(node, ctx)` 是一条优先级链，先按事件 `kind`，再按工具名/命令：

```text
kind = 'turn-error'  → error        kind = 'user'         → start
kind = 'model-retry' → retry        kind = 'compaction'   → wait
kind = 'command'     → xref         kind = 'assistant'    → 有正文且是本轮最后一条 ? push : tool
                                              （只有 tool-call 的助手步不出行，结果行承载）
然后（工具类）：
isTest ? → test   ── 注意：测试优先于 isError
isError ? → error
REVIEW_NAMES / 名字含 review|inspect|check → review
COMMIT_NAMES / office_* / git commit       → commit
PUSH_NAMES / git push|npm publish|gh release → push
ARTIFACT_NAMES → artifact   WAIT_NAMES → wait
XREF_NAMES → xref           HANDOFF_NAMES → handoff
其余 → tool
```

**为什么 test 排在 error 前面**：测试失败和测试通过是同一类事件的两面，渲染成「红 ✕」比渲染成通用「错误」信息量大得多（一眼知道是测试红了，不是整个流程崩了）。所以 `isTest` 先判，失败只把 test 图形染红，不改变分类。

## 6. 并行扇出收口 / Fan-out collapse

同一个助手步里的多个 tool-call 是并行派发。算法用 `turn:step` 作为锚点（`stepOfCall`）：同一个锚点下所有 launch 共用一个 fork 行——第一个建行，后面几个把子 Agent 名字与 brief 追加进 `__children` 并标记 `__fanout`，最终标题改成「并行派发 N 个子代理」，从这一个节点扇形分出 N 条曲线。

在飞的派发也并进同一个节点（`seq` 用 `nodeList.length + i` 排在真实事件之后），所以「2 个已完工 + 1 个在跑」不会先显示成 2、跑完再跳成 3。

## 7. 渲染与性能 / Rendering and performance

- **单张 SVG 画所有线，行用绝对定位的 div**。若每行一个 SVG，1200 行就是 1200 个 SVG 根节点，每次更新都要各自解析/布局；现在只有一张 SVG（每泳道一条竖线 + 每条 fork/merge 一条 `path` + 少量流动光带 + 每个节点一个 mask 圆），行是普通 DOM，文字省略号、悬停、点击都走浏览器原生能力。
- **泳道列距自适应**：理想 `LANE_W`=112px（顶部要放得下泳道卡片），面板窄了就等比压缩到最小 34px，并且始终给右侧文字列留 `TEXT_MIN`=148px，保证标题不被挤没。
- **三级 `useMemo`**：`tree`（输入变了才重算折叠）、`view`（几何变了才重算 SVG 路径）、`rowEls`（行数组/选中/聚焦/行高变了才重建行）。会话每来一条事件只重算一次 `tree`，不会连锁重排 1200 行。
- **1200 行窗口**：既是内存与 DOM 上限，也是滚动性能上限；按派发组保留保证「最近一次任务」在视觉上永远完整。
- **流动光带**：运行中的泳道才有，SVG `stroke-dasharray` + CSS keyframes 驱动（`prefers-reduced-motion` 下关闭）；`MAX_BEAMS`=128 是**同时存在的流动光带**上限，超出的运行中泳道只保留普通虚线分叉。
- **飞行光线层**：单独一层 `<svg class="gt-beam-layer">` 铺满面板，`createBeamLayer` 用 rAF 只改 SVG 属性（不进 React state），同时最多 8 条，结束自动移除；面板宽度用 `ResizeObserver` 读，窄到一定宽度自动隐藏右侧 meta。

## 8. 关键不变量 / Invariants

改代码时下面任何一条被破坏，测试或运行时会立刻出问题：

1. **`client.js` 必须是经典脚本**：整文件一个 IIFE，禁止 `import` / `export` / JSX，`require` 只能出现 `require('react')` 一处。
2. **`window.__DSH_GITTREE_DEBUG__` 是测试出口**：纯函数（`buildRelayTree`、`classify`、`GLYPHS`、`getDemoData` 等）挂在它上面，`test/logic.mjs` 靠它做断言。改导出名/签名必须同步测试。
3. **泳道 0 恒为主会话**，颜色恒为蓝；子泳道从颜色表第 1 项开始循环。
4. **截断不切派发组**：`callId` 相同、或扇出节点 `__groupCallIds` 里的任一 id，都属于同一组。
5. **`STRINGS.zh` 与 `STRINGS.en` 键集必须完全相等**（测试递归断言）；新文案两套一起加。
6. **浏览器半边不向外部网络发请求**：只有同源 `/git-tree/*`；新增任何外部域名请求都算破坏隐私承诺。
7. **Host 不把 `target` / `args` / `cwd` / 项目路径发给浏览器**：`publicApp` 只回展示字段。
8. **`apps.json` 永不进仓库**：本机路径只在磁盘上，仓库只留 `apps.example.json`。
9. **`apply` 里每一步都用 `runEffect` 包住**：某一步注册失败只降级（`shell.overlay` 抽屉），不能把异常抛到 slot 外导致整个入口白屏。

## 9. 代码地图 / Code map

| 位置 | 内容 |
| --- | --- |
| `client.js` 头部注释 | 为什么是经典脚本、为什么纯函数挂 DEBUG |
| `client.js` `STRINGS` / `t()` / `resolveLang()` / `normalizePrefs()` / `readPrefs()` / `writePrefs()` | i18n 与偏好持久化 |
| `GLYPHS` / `FALLBACK_APPS` / `createBeamLayer` / `readCalls` / `saveCalls` | 图形词典、兜底工具条、飞行光线、本机调用记录 |
| `classify` / `summarize` / `fmtDuration` / `laneX` / `rowY` | 分类与展示小工具 |
| `buildRelayTree` | 折叠算法全部（launch → 泳道 → 行 → 排序 → 合并 → 截断） |
| `CSS` | 全部样式（几何/配色照 Lancer，主题 token 都带 fallback） |
| `getDemoData` | 演示模式静态样例（覆盖全部 glyph、含一次并行派发） |
| `loadModule` → `factory` | 面板组件（`GitTreeInner`）、ErrorBoundary、工具条与项目菜单、导出、注册三件套 |
| `installAutoOpen` | 每个会话首次自动打开（三来源 + 轮询 + `mounted.subscribe`） |
| `window.__DSH_GITTREE_DEBUG__` | 纯函数测试出口 |
| `index.js` `resolveAppsFile` / `readAppsFrom` / `readApps` / `appsSnapshot` / `publicApp` | 工具条配置读取、缓存与对外投影 |
| `index.js` `readProjects` / `runApp` / `openUrl` / `openPath` / `launchDetached` | 启动规则与参数校验 |
| `index.js` `apply` | 各条 `/git-tree/*` 路由 + 信任栅栏 + 请求体上限 |

Host 侧的字段与安全细节见 [`SECURITY.md`](SECURITY.md)；配置字段逐项说明见 [`APPS.md`](APPS.md)。

## 10. 验证策略 / Verification strategy

两个半边的验证成本不对等，这决定了各用哪层手段：

| 半边 | 代码怎么进运行态 | 能怎么验 |
| --- | --- | --- |
| 浏览器 `client.js` | 被 DSH 原样拼进页面（经典脚本，无构建） | **刷新页面即新代码**；纯函数另有 `test/logic.mjs` 在 `node:vm` 里直接跑，不依赖 DSH |
| Host `index.js` | 主进程启动时 `import`（Cordis 插件） | 改完只能**重启 DSH** 才加载；单测用假 `ctx` 抓 handler 直接喂请求，真实安装态则要探测运行中的实例 |

- **为什么 Host 只能靠单测 + 实例探测**：重启代价高（要等 DSH 主进程重跑），所以把「代码对不对」压在 `test/apps-host.mjs`——假 `ctx` 覆盖各条路由、`apps.json` 回退分支与安全边界，不需要 DSH。而「装进真 DSH 之后真的能用」只有对运行实例打真实 HTTP 才能证明。
- **实例探测的判据**（`scripts/verify-live.mjs`，即 `npm run verify:live`）分三组：
  1. **health**：`GET /git-tree/health` → 200，且 `{ ok: true, source: user|example|none, count: 非负整数, version: 非空字符串, error: null|string }`；
  2. **apps**：`GET /git-tree/apps` → 200，条数与 health 的 `count` 一致，且响应里没有 `target` / `args` / `cwd`、没有盘符路径与用户目录——这是第 8 节第 7 条不变量的运行期版本；
  3. **405**：对 `health` / `apps` 发 POST → 405 且 `allow` 含 GET（只读路由的方法栅栏）。
- **认证不要自己造**：DSH 的 Web 载体要签名 cookie，裸打是 401。脚本不实现签名（那是 DSH 内部实现，随版本变化），401 时用 `--cookie` 或 `GITTREE_COOKIE` 传一条浏览器 DevTools 里复制的 `dsh-auth-*`；拿不到就 exit 2（「测不了」），与检查失败的 exit 1 分开。
- **为什么浏览器半边不进这套探测**：它刷新即新代码，肉眼点一遍四个视图按钮 / 搜索 / 导出 / 语言切换就够；纯函数层由 `test/logic.mjs` 锁住。

## 11. 两个半边的数据能力差 / The capability gap between the two halves

这一节回答一个最常被问的问题：**「为什么面板里只有 276 行，而磁盘上有 3 万条？」**

### 浏览器能读什么

`client.js` 只读 DSH 已经放进页面 store 的东西：`state.legacy.nodes`（当前窗口）、`runningCalls`、`subagentCatalog` 投影、子会话 Chat 快照。**它拿不到磁盘**，而 DSH 在上下文压缩后会把旧记录从会话存储里修剪掉。所以 `buildRelayTree` 返回的 `history = { firstSeq, lastSeq, missing }` 与 `missingKind(history)` 描述的始终是**当前窗口缺了多少**，不是磁盘上还有多少。

实测（真实会话，107 次上下文压缩）：

| 判据 | 数值 |
| --- | --- |
| 面板能画出的行 | 276 |
| `firstSeq` | 9 |
| `missing` | 717 |
| 磁盘上的原始记录 | 30688 |
| 会话文件 | 29 MB（压缩）/ 96.9 MB（解压） |
| 解压耗时 | 0.39 秒 |

结论：**数据一直都在，差的只是「浏览器拿不到磁盘」这一层。** 这不是性能问题——解压（0.39 秒）比渲染几千行 DOM 快得多。

### Host 能读什么

`index.js` 跑在 DSH 主进程，能读会话根下的 `session*.jsonl` / `session*.jsonl.zstd`，用 Node 内置的 zstd（`node:zlib`，Node ≥ 22.15）解压。上面那个会话，Host 一次能读到全部 30688 条记录。

### 桥：`GET /git-tree/history`

`index.js` 新增 `/git-tree/history?sessionId=<id>&before=<seq>&limit=<n>`：从磁盘解压、按页返回**与 `legacy.nodes` 同构的节点**（`kind` / `seq` / `time` / `name` / `argsRaw` / `callId` / `isError` / `blocks`）。浏览器侧不用改折叠算法，把节点拼进节点数组再喂 `buildRelayTree` 即可。

面板侧只在 `missingKind` 为 `pruned` / `both`（说明条已经说「补不回来」）时多挂一个「从磁盘加载完整历史」按钮：**一次点击只翻一页（500 条）、不自动连续翻**，按钮旁显示「已加载 N 条」，没有更多就进终态「磁盘历史已全部加载」，说明条文案同时从「缺的 N 条补不回来」变成「已从磁盘补回 N 条」。

### 性能护栏

- **Host**：解压边读边筛，不把整个解压结果攒在内存里；6 秒 deadline，超预算就返回**已经收集到的部分**并如实标 `truncated` / `hasMore`，不假装读完了。
- **浏览器**：`historyBudget(loadedCount)` 决定行数上限 —— ≤2000 条用 1200 行，≤5000 条用 2400 行，再多也是 3000 行封顶（**不再涨**，防 DOM 爆掉）。
- **原则**：一次点击只加载一页，翻几次由用户决定 —— 和 v1.1.1 的「加载更早的事件」同一条原则：**插件绝不自动加压**。

## 12. 会话间的燃烧度 / Burn across sessions

第 11 节解决的是「**这一个**会话看不全」；这一节解决另一个问题：**本机几百个会话里，哪个最烧。**

本机实测：**312 个会话**，最烧的那个 `records=30688`、`compactions=107`。

### 为什么这两件事是一起的

`/git-tree/sessions` 从 v1.2.0 起就在返回 `records` / `compactions` / `toolCalls`，但面板从来没消费过它们 —— 面板只画当前会话。v1.4.0 把这条线接通：Host 在响应里加 `burn`（0–100），面板加一个「会话」视图消费它。

### burn 公式与权重

```text
burn = Math.round(100 * (0.5*records/maxRecords + 0.3*compactions/maxCompactions + 0.2*toolCalls/maxToolCalls))
```

三个权重对应三种不同的「烧」：`records`（0.5）是**上下文消耗**，直接就是被塞进模型的东西；`compactions`（0.3）是**压力**，压缩是上下文撑爆之后打的补丁；`toolCalls`（0.2）是**工作量**，同样多轮对话里调用越多越实。记录数给最高权重，因为它是「烧掉多少上下文」最接近的代理量。

### 三条必须守住的规则

1. **分母按全部扫描到的会话算，不按分页子集**。若用 `limit` 之后那一页算最大值，同一个会话的 `burn` 会随 `limit` 变化 —— 分数就不再是可比较的量，界面一换页次就自相矛盾。
2. **`null` 排在末尾，永远**。`null` 是「没算出来」（超预算 / 本机没有 zstd / 读不到），不是「很轻」；把它混进升序里会排到最前面，正好把人引向最错的方向。
3. **面板只在进入「会话」视图时请求，关闭后不轮询**。会话视图要列全部会话，比画当前会话的事件树贵得多 —— 和 v1.1.1「一次点击只翻一页」、v1.3.0「不自动连续翻」是同一条原则：**插件绝不自动给会话加压**。

### 一个典型的信息丢失点

`scanSessions()` 内部一直算着 `total` / `missing`，但路由只下发了 `sessions` / `truncated` / `partial`，于是界面永远显示不出「200 / 312」这种「这一页之外还有多少」的事实。v1.4.0 把它们一并下发。这类「内部算好了、响应里没带」的字段是最典型的丢失点：加字段时要拿 Host 的内部返回值与响应体逐个核，不能只看面板有没有报错。

## 13. 压缩的代价 / The price of compaction

这个插件最初的动机就是「会话被压缩太多次、压力太大」。但到 1.5.1 为止，面板上的 compaction 行**只有一个灰色圆点**：没有切掉多少、没有切的是哪一段。而 `shadowedTokenCount` 一直躺在磁盘上每一条 `compaction/summary` 里 —— 五版下来没人读。

本机最大会话（29 MB / 30688 条记录）这次按 `compaction/summary` 重数：**124 次压缩，合计切掉 3,883,428 tokens**，单次 6,134 – 72,674；另有 22 条 `compaction/prune`（另一种收缩事件）；`turn/end` 的 `reason.kind` 为 `completed` 64 / `interrupted` 1 / `aborted` 1。第 11 节表格里的 107 次是同一次统计对象、更早一次的旧口径，与这次不是同一次计数。

### 三条必须守住的取舍

1. **`compaction/start` 与 `compaction/summary` 必须配对，不能各建一个节点**。两者描述同一次压缩：前者是开始（带 `compactionId` 与 `turn`），后者是结果（带 `shadowedTokenCount` 与 `shadowedRange`）。实测这个会话是 **134 个 start + 124 个 summary** —— 各建一个就是约 **258 行**噪声，配对后约 **134 行**。用户要看的是「切了几次、每次切多少」，不是同一次压缩被拆成上下两行。找不到配对 start 的 summary 仍然单独成节点：多一行比丢数据好。
2. **摘要正文不传给面板**。`compaction/summary` 的 `summary` 单条约 9685 字，124 条合计约 **1.2 MB**。这条路由是「从磁盘读历史」的桥，响应体大小直接决定翻页手感；面板只需要 token 数与 seq 区间，所以进响应的是 `tokens` / `rangeStart` / `rangeEnd`，正文留在磁盘上。
3. **`completed` 不上屏，只上 `interrupted` / `aborted`**。`turn/end` 每个 turn 一条，`completed` 占绝大多数（64 / 66）；它就是「这一轮正常结束」，画出来等于每轮插一行，几轮之后满屏都是它。中断与中止是异常收尾，用户需要看见，也只有它们值得进错误导航，所以按 `error` 分类。

### 一条判断：数据在磁盘上不等于用户看得见

`shadowedTokenCount` 从第一个版本起就在每一条 `compaction/summary` 里，字段名、语义、量级都明明白白。它没被显示，原因不是「没数据」，也不是「性能」—— 是这个能力从来没有人把它接到屏幕上。上一节末尾的 `total` / `missing` 是同一类：Host 内部算好了，响应里没带。**加字段与读字段之间隔着一次「有人真的去接线」**，而这一层最容易被记成「已经做了」。所以「数据都在、界面却空着」这种排查，结论只能是「链路断了」，不能是「数据不够」。

## 14. 压缩节奏：从快照到趋势 / From snapshot to trend

v1.6.0 让 compaction 行说出「切掉多少 tokens」，那是**单次快照**：它回答「这一次多大」，不回答「是不是一次比一次密」。真正预示上下文失控的是节奏 —— 同样的对话量要切得越来越勤。

把压缩事件的 seq 排成 `seq[]`，`gaps[i] = seq[i+1] - seq[i]` 就是两次压缩之间隔了多少条事件；以 `half = floor(gaps.length / 2)` 切前后两半，各取平均：

```text
ratio = firstAvg / secondAvg        // 保留 1 位小数
ratio >= 1.5 → accelerating        ratio <= 0.67 → slowing        否则 → steady
```

`ratio > 1` = 后半程平均间隔更小 = 压缩更频繁 = **在加速**。分子是「早期隔多久切一次」，分母是「近期隔多久切一次」。

**两个阈值是对称的**：`1 / 1.5 ≈ 0.67`。写成对称不是凑数 —— 1.5 倍以内的变化两边都不判，避免在噪声上反复跳档。实测一例前半 215 / 后半 299，`ratio` 为 0.7，间隔涨了约 39% 仍判 `steady`；要判 `slowing` 得真慢一倍半以上。

### 为什么不用线性回归

样本少（几次到一两百次），斜率对首尾几个点极度敏感，同一个会话换个窗口就能由正变负；要回答的只是「最近比早期更密吗」，两次均值之比就够了。而 1.5 / 0.67 是能被人复核的倍数（「密了五成」「慢了一倍半」），回归斜率没有量纲，说哪个值算加速只能拍脑袋。

### 为什么 `count < 6` 不判断

5 次压缩只有 4 个间隔，切成两半各 2 个点，任一次异常就能让比值从 0.5 跳到 3。这种样本上给出的 `accelerating` 不是信号，是噪声戴上了趋势的帽子。所以少于 6 次返回 `unknown`、`ratio: null`，面板**不显示**这一行 —— 宁可不说，也不放「未知」占位。

### 为什么两个半边各算一份

浏览器只拿得到当前窗口（那个 124 次压缩的会话，面板只有 276 行、几次压缩），算的是「最近这一段」；Host 能解压整个文件看到全部 124 次，算的是「整个会话」。两者回答不同问题：窗口版本随视野变，全量版本描述会话史。同一份 `compactionRhythm(seqList)` 两边各实现一次，是为了口径一致 —— 同样输入必须给同样 `trend`，否则「面板说稳定、`/stats` 说加速」无从解释。

## 15. 压缩有效性：区分「上下文在涨」与「压缩在空转」 / Context growth vs. churn

第 14 节的节奏回答了「多频繁」，但**频繁本身没有方向**：压缩越来越密，可能是上下文真的涨得快（会话本来就长，未必是坏事），也可能只是压缩在空转（明确是坏事）。同一个 `accelerating` 底下是两种完全不同的诊断，节奏分不出来 —— 它只有间隔，没有收益。

本机有个约 22 MB 的会话就是反例：压缩 **100% 成功**、节奏 `accelerating(2.8)`。只看成功率是全成功，只看节奏是「加速了，也许上下文涨得快」。但它的 **token 收益比只有 0.2** —— 每次切掉的东西不到早期的一半。机器在转，没有产出。

### 为什么必须组合三个量

单看任一维度都会漏：

- **单看成功率**：上面那个会话 100% 成功，完全正常。
- **单看节奏**：它加速了，和「上下文在涨」长得一模一样。
- **组合起来**：成功率 1.0 + 加速 + 收益比 0.2 → `churning`。这是唯有组合才判得出的档。

所以判据是 `compactionEffectiveness(startList, tokenList, rhythm)`，把 `compaction/start` 的 seq、`compaction/summary` 的 tokens、以及第 14 节的 `rhythm` 三者一起喂进去：

```text
startCount < 6 → unknown    successRate < 0.7 → failing    tokenRatio === null → unknown
accelerating && tokenRatio < 0.7 → churning    tokenRatio >= 1.0 → healthy    否则 → steady
```

### 为什么 `successRate < 0.7` 排在 `churning` 前面

硬故障要先报。成功率低是「压缩开始了却没产出摘要」—— 这台机器上已经有 37% 的 start 没有 summary 的会话；这种会话的「加速」真实含义可能是反复失败重试，而不是收益下降。若让更细的 `churning` 判据先命中，一个真坏掉的会话会被归到「空转」这个听起来还能救的档里，处置方向直接跑偏。命中即止，所以顺序本身就是语义。

### 为什么阈值是 0.7 与 1.0

和第 14 节的 1.5 / 0.67 是同一种做法：用能被人复核的朴素倍数，不追求统计显著性。`1.0` 是「后半程每次切得不比前半程少」的中性线，`>= 1.0` 才叫收益在涨；`0.7` 是「收益掉了三成」—— 到这个程度已经不是抖动，值得报警。两端之间（0.7–1.0）判 `steady`，和「1.5 倍以内算没变」是同一条：**不在噪声上跳档**。

### 两个比值方向相反，故意如此

`tokenRatio = 第二次 / 第一次`（`> 1` = 收益在涨），`rhythm.ratio = 第一次 / 第二次`（`> 1` = 更频繁）。两者各自读起来都是「越大越好」，但一个量有效、一个量频繁。这不是笔误，改任何一边的方向都会让另一个指标读反，所以代码与文档都把这条写成注释级的约定。`comparable: false`（样本不足或收益比算不出）时**界面不显示**这一行，与第 14 节「样本不足就不猜」一致。

## 16. 派发结构：为什么最后只做了并行度 / Dispatch structure

这一版原本要做「子 Agent 协作质量」：派发失败率、`wait_agent` 空转率这类分数。**动代码之前先用本机真实会话普查了四个候选，全部不达标**：

| 候选 | 实测 | 否决理由 |
| --- | --- | --- |
| 派发失败率 | 0–7%，10 个会话里 7 个是 0% | 区分度太差，做出来永远显示「良好」 |
| `wait_agent` 空转率 | 74 次调用，**0 条 tool/result** | harness 阻塞工具，调用不产生结果记录，**根本不可测** |
| catalog 的 `mode` | 345 条全是 `continuable` | **恒定值**，无信息 |
| catalog / 派发比 | 319 : 345（108%） | **不是一一对应**，语义不成立 |

一条判断：**一个指标只要永远给出同一个答案，它就不是指标，是装饰。** 普查只花一个脚本扫真实数据的成本，却挡掉了把假度量做进产品的风险 —— 这比多一个字段重要。

### 并行度怎么算

分组键是 `turn:step`：同一个助手步里发出多个派发就是**并行**，一个步只发一个就是**串行**。`batches` 是派发落入的助手步数，`parallelBatches` 是其中一次发 ≥2 个的批次数，`parallelism = 并行批次 ÷ 批次数 × 100`（0..100 整数），`maxConcurrency` 是最大单批派发数。全是数出来的结构事实：`batches === 0` 时 `parallelism` 为 `null`，`count === 0` 时 `maxConcurrency` 与 `waitPerDispatch` 为 `null`，`comparable = count >= 3`。

### 为什么不做价值判断

并行还是串行**取决于任务**：要共享上下文、要按上一个结果决定下一步的，一个接一个做才对。并行度高不等于调度好，低也不等于差 —— 所以面板与 `/stats` 只报结构，不打分。这也是这一版没做「协作质量分」的原因：那种分只能靠价值判断，而这里没有客观依据。

### 一个真实会话

约 23.9 MB 的会话派发 89 次、分布在 79 个批次里，只有 8 个并行批次（`parallelism` 10、`maxConcurrency` 4），同时 `wait_agent` 被调用 74 次 —— 墙钟时间花在一次次等待上，这个结构在数据里看得见。同一批数据里约 29 MB 的会话只派 6 次、3 个批次全是并行（`parallelism` 100）。实测从 0% 到 100% 都有档位，说明它是会变的结构量，不是恒定装饰 —— 这正是失败率那类候选做不到的。

## 17. 回合耗时：给树装上时间刻度 / Turn duration

v1.6.0–v1.8.0 把「压缩」这条线讲完了，v1.9.0 讲了派发结构，但**整棵树一直没有时间刻度**：行数、tokens、批次都数得出来，唯独看不出「哪一轮慢」。

缺口的根因很小：`mapRecords()` 原先**只处理 `turn/end`，完全没处理 `turn/start`**。只有终点没有起点就算不出时长 —— 数据一直都在，只是没人配对。

```text
turn/start { turn, time } ──► Map<turn, time>（不建节点）
turn/end   { turn, time } ──► 查到同 turn 的 start 且 end − start > 0
                              → node.durationMs = end − start
stats.turns = { count, medianMs, maxMs, maxTurn, minMs, spanMs, comparable }
```

四条取舍：

- **`turn/start` 不建节点**。`turn/end` 已经每轮一行，再按 start 建一行就是**回合行翻倍**，而它不含用户要看的信息 —— 它只是配对的起点。存进 Map 就够了。
- **中位数取 `arr[floor(n/2)]`，不插值**。偶数样本落在偏大的那个。要的是「一轮典型多长」这个可复现的量，不是统计学常数；插值公式写出来没人复核，一行取整反而好解释。
- **配不到就不写 `durationMs`，不写 0**。0 会被读成「瞬间完成」，那是错误信息；「不知道」和「零」在这里必须分开。旧 Host 的 `turn-end` 本来就没有这个键，面板见不到键就逐字退回旧文案 —— 向后兼容是免费的。
- **只报事实，不打分**。和第 16 节同一条原则：耗时说明「这一轮花了 8 小时」，不说明「这一轮该不该花」。做得好不好取决于任务，插件没有依据判断。

一条必须写进限制的数据缺口：会话被压缩修剪过之后，早期的 `turn/start` 可能已经不在窗口里，那几轮就**没有耗时**。这不是 bug，是数据缺失 —— 面板不显示，而不是显示 0。

## 18. 归一化压力：burn 看不见的那一半 / Normalized pressure

第 12 节的 `burn` 回答「谁最大最忙」，但用户真正想问的是「**谁最吃力**」。这两个问题在数据上不是同一个。

### 权重结构为什么偏向长会话

```text
burn = 100 * (0.5*records/maxRecords + 0.3*compactions/maxCompactions + 0.2*toolCalls/maxToolCalls)
```

`0.5*records` 一项就占半壁，而 `records` 是「活得多」的副产品，于是「最长」压过「最难受」：实测一个 6679 条记录、562 次压缩的会话，每千条压缩是另一个 16879 条、361 次压缩会话的 **4 倍**，`burn` 却把它排第 5。

### 归一化的必要性

压缩次数也是绝对量：562 vs 37 看着差 15 倍，除以各自记录数后是 **84.1 vs 2.0，差 42 倍** —— 不归一化就是在拿会话长度当压力。`pressure = round(compactions / records * 1000 * 10) / 10`，`records` 为 `null` 或 `0` 时 `pressure` 是 `null` 而不是 0：分母不存在，压力无从谈起。

### 为什么阈值只设一档

本机 191 个会话实测出现 **12 个不同取值**，范围 **0 – 84.1**，且分布有断层：`[0 … 2.6]` 之后直接跳到 `[21.4, 34.8, 84.1]`。20 落在断层中间，所以只设 `pressureHeavy = pressure >= 20` 一档。**2.6–21.4 之间是空的**，在那里造一个「中等」档等于编数据。

### 一个被数据否掉的点子

这一版最初要做「横向整合视图」：把压缩、派发、耗时交叉，回答「这个会话为什么慢」。先测相关性 —— 并行度 vs 中位回合耗时 `r = 0.029`（n=12），派发次数 vs 中位回合耗时 `r = −0.199`（n=14）。两个系数都接近零，任何「因为并行度低所以慢」的结论都是编的，所以这个视图没写。**先证明再实现，测不出信号就不做** —— 这比功能本身更能说明取舍标准。
## 19. 覆盖率体检：用 Node 内置 V8 coverage / Coverage health check

第 12–18 节都在回答「加什么」，这一版反过来先问「哪行代码从来没被执行过」。方法是 Node 内置的 `NODE_V8_COVERAGE`，**不装 c8**。这个仓库的约定是零依赖（`package.json` 里没有 `dependencies`），为看一次覆盖率引一棵依赖树不划算 —— V8 那层本来就在 Node 里。

```text
NODE_V8_COVERAGE=<绝对路径> node test/logic.mjs
→ 该目录下写出若干 coverage-*.json（V8 原始格式，不是 lcov）
```

**那个坑：必须是绝对路径，而且得是 Node 能识别的本机形式。** 本机 shell 是 MSYS，`pwd -W` 不存在，要用 `cygpath -w` 把 `/d/...` 换成盘符路径再传进去；塞进 POSIX 路径，Node 会在当前目录下建一个名字带斜杠的怪文件，或者干脆什么都不写。这一步已经封在 `scripts/coverage.mjs` 里，手工跑时记得。

实测（跑 `test/logic.mjs` / `test/apps-host.mjs` / `test/examples.mjs`）：

```text
index.js    函数 115，从未执行 12（10%）
client.js   函数 385，从未执行 119（31%）
```

**关键判断：`client.js` 那 31% 是正常的，别当 KPI 刷。** 它大半是 React 事件处理器，要在真浏览器里点击才触发；现有冒烟测试是把清单渲染进 vm 再看 HTML 字符串，那一层永远够不到。把比例压下去只能写一堆为覆盖率服务的断言。真正有信息量的是 `index.js` 的 10%，其中两条是真盲区（安全侧的 `openUrl` scheme 白名单、`toolArgsRaw` 的 `data.args` 对象兜底），已各补一条测试。

最后一条边界：**这个脚本不是闸门。** 不设阈值、不因覆盖率下降返回非零。覆盖率是随重构大幅波动的量，一旦设成门禁，第一次重构就会有人去删测试；体检报告是给写代码的人看的，不是给 CI 判红用的。

## 20. 测试的并发保护：为什么用一个锁文件 / Concurrency guard for tests: why a lock file

`test/apps-host.mjs` 会临时改写本机的 `apps.json`（真实应用配置），跑完再还原。它天生不是并发安全的，v1.12.0 之前没有任何跨进程保护。

**事故现象**：一个进程正在跑这个测试时，另一个进程也跑了 `npm test`（里面含同一个测试）。事后 `/health` 报回来的是测试夹具：

```text
apps 数: 9   ids: github,solidworks,forma,lancer,workspace,terminal,lceda,jlc,badurl
```

`badurl` 是 v1.12.0 新加的测试夹具，真实配置只有 8 条 —— 用户的配置被夹具覆盖了。

**根因**：原来的互斥靠「备份文件是否存在」—— 把 `apps.json` 重命名成 `apps.json.bak-hosttest`。两个进程交错时，B 在 A 已写入夹具之后才读配置，于是 B 的「备份」其实是 A 的夹具；A 先退出还原了真实配置，B 后退出又用夹具覆盖回去。启动时那句 `existsSync(bak)` 检查只跑一次，挡不住运行期竞争。

**为什么用 `writeFileSync(..., { flag: 'wx' })`**：`wx` 的语义是「不存在才创建」，由内核保证原子，两个进程只有一个能拿到。不需要装依赖，也不需要额外的锁服务 —— 这个仓库零依赖。

**为什么拿不到锁是 exit 0 而不是 exit 1**：并发跑测试不是错误，只是「这一次跳过」。判成失败会让并行 CI 分片互相判红。

**残留锁的 pid 检测**：锁里写持有者 pid，用 `process.kill(pid, 0)` 探测（不真的发信号）—— 返回 `true` 或抛 `EPERM`（进程在但没权限发信号）按「活着」处理，打印说明后 exit 0；抛 `ESRCH`（没这个进程）按死锁残留处理，警告后删锁重试一次。锁在进程退出时释放：复用 `process.on('exit')` 里的 `restoreConfig()`，另挂 `SIGINT` / `SIGTERM`。

**教训：同一个可变文件只能有一个写者。** 事故的直接责任不在测试代码 —— `test/apps-host.mjs` 的文件头一开始就写明「不管本机有没有 `apps.json`，都用这份确定性的配置」，它天生会覆盖本机状态。真正的错误是在另一个进程还在写这个文件时，又启动了一个会写它的进程。锁是防御，不是许可。

## 21. 版本不一致：为什么 /health 要报两个版本 / Version skew: why /health reports two versions

**现象**：磁盘上的 `package.json` 是 `1.12.1`，运行中的 `/git-tree/health` 报 `{"version":"1.9.0","source":"example","count":3}`。差的三个版本里装着 v1.10.0 的回合耗时、v1.11.0 的归一化压力、v1.12.x 的全部改动 —— 一条都不在运行实例里。而面板一个字都不提需要重启：用户读了文档说有新功能，打开面板找不到，只会以为坏了。

**根因**：`VERSION` 是模块加载时算出来的常量（`index.js` 顶部那段立即执行的 `readFileSync(PACKAGE_PATH)`），之后再也不重读；而且没有任何代码把它和磁盘现值比一下。改了仓库文件不重启 DSH，跑的还是旧模块，`/health` 也就如实报告旧版本 —— 它没说谎，只是没说全。

**为什么 `repoVersion` 必须每次现读**：把它也缓存成常量，两边就一起停在旧值上，`stale` 永远 `false`，等于没修。代价是每个 `/health` 请求多一次小文件同步读；`/health` 本来就是低频诊断路由，不值得为它再加一层缓存和失效逻辑。

**为什么任一为 `null` 时 `stale` 是 `false` 而不是 `true`**：`null` 的意思是「不知道」（读不到文件，或 `version` 不是字符串），不知道就别喊。误报会让用户去重启一个其实不需要重启的实例，比漏报一次更伤信任。宁可漏一次，也不编一次。

**为什么它是布尔诊断，不是指标**：`stale` 只有 `true` / `false`，不适用本项目一直在用的「至少 3 个不同取值才算有区分度」那套标准 —— 不要拿它去跟 `pressure` / `parallelism` / `tokenRatio` 类比。它回答的是一个非此即彼的问题：「你现在看到的是不是最新版」，没有分布可看，也没有阈值可调。

**关闭记忆为什么按 `repoVersion` 记键**：面板那条提示可以关掉，记的是用户关掉的**那个目标版本**。下次真升级到新版本，`repoVersion` 变了，键也变了，提示会重新出现。按「关过一次就永久闭嘴」记，等于让这个诊断只生效一次 —— 而它恰恰是为「重复出现的版本滞后」准备的。

## 22. 安装器的校验不该依赖用户配置 / Installer verification must not depend on user config

**现象**：全新 clone 之后直接安装，一律失败：

```text
[fail] 安装失败：回读校验失败：…node_modules/@local/dsh-git-tree 解析不到 apps.json / client.js，链接无效
RESULT=failed
```

临时新建一个 `apps.json` 再跑同一条命令，立刻 `RESULT=ok` —— 有没有这个文件直接决定安装成败。

**根因**：回读校验要求链接路径下**同时**存在 `apps.json` 与 `client.js`。但 `apps.json` 是每个人自己的软件配置，`.gitignore` 明确排除，仓库只保留脱敏的 `apps.example.json`，Host 缺少它时会回退到示例。也就是说，它在设计上**本来就允许不存在**。

**为什么很久没被发现**：desktop profile 之前能装上，是因为仓库里恰好残留了一份 `apps.json` —— 那正是 v1.12.1 修掉的「测试泄漏夹具」。残留一删，安装立刻坏。**这个 bug 被另一个 bug 遮住了**：修复泄漏的那个动作，反而把安装器的问题暴露出来。

**正确的不变量**：`client.js` + `index.js` 两个半边都存在，就足以证明链接真的指向 GitTree 仓库（缺任何一个插件都跑不起来），实现里再把 `package.json` 一并列入，证明它是个 npm 包。`apps.json` 是配置，不是标志物。报错时要逐个列出缺哪个文件 —— 「apps.json / client.js」这种合写，排查时等于没说。

**备份生命周期**：原来每次安装都写一个 `package.json.bak-<时间戳>` 且永不清理。现在成功即删掉**本次运行自己创建的**那个备份（它只在失败回滚时有意义），失败时保留并把路径打印出来 —— 但绝不删别人的 `.bak-*`。

**教训：校验要选「仓库必然有」的东西，不能选「用户可能没有」的东西。**

## 23. 存在不等于能加载 / Present is not loadable

**现象**：把仓库副本的 `index.js` 末尾写坏（`node --check index.js` 报 `SyntaxError`）再跑安装器，仍然 `RESULT=ok`。profile 里的依赖与链接都写好了，**DSH 一重启，Host `import` 这个 `index.js` 直接抛 `SyntaxError`，整个插件不加载，面板里什么都没有**。用户能看到的只有「插件没出现」，而安装器刚刚告诉他成功了。

**这是第 22 节同一个错误的第二次出现**：那次是拿 `apps.json` 的**存在**当「链接有效」，这次是拿 `index.js` 的**存在**当「能加载」。两次都是把「在」当成了「能用」。

**修法**：回读校验通过之后，再跑 `spawnSync(node, ['--check', join(linkPath, 'index.js')])`；退出码非 0 就 `RESULT=failed` 并复用既有回滚（备份还原 + 移除本次创建的链接），错误里带上 `stderr` 前四行（丢掉 `at ...` 堆栈）。

**为什么用 `--check` 而不是真的 `import()`**：

- `--check` 只做语法解析、**不执行任何代码**。安装器去跑插件的模块顶层逻辑是越界的（那段代码可能读写文件、往 Host 注册东西）。
- `import()` 会因为缺 DSH 运行时依赖（`cordis` 等）失败，产生**假阴性**，把正常安装拦掉。
- `--check` 刚好只抓「改坏了 / 复制不完整 / 编码坏了」这一类真实故障，且零副作用。

**为什么只查 Host 半边（`index.js`）、不查 `client.js`**：两者的失败形态不同。`client.js` 是浏览器半边，由页面加载时才报错，坏了**不会让插件整个消失，只会让面板白屏**。所以「装完用不了」这个失败面上只有 Host 半边，这是**刻意的边界**，`test/install.mjs` 用一条「`client.js` 写坏也必须装成功」的断言把它钉住 —— 哪天有人顺手把 `client.js` 也加进校验，测试会先红。

**教训：校验要证明「能用」，不是证明「在」。** 每加一条 `existsSync` 都该问一句：它证明的是文件存在，还是它真的能跑？

## 24. 验证脚本也会过时 / Verification scripts go stale

**现象**：`scripts/verify-live.mjs`（12-09 写的）与 `scripts/verify-history-real.mjs`（12-10 写的）**随仓库一起发布**，`package.json` 还挂着 `npm run verify:live` / `verify:history`。但 v1.10.0–v1.15.0 加的字段 —— `turns` / `pressure` / `dispatch` / `durationMs` / `repoVersion` / `stale` —— 两个脚本里**一条都没有**。外部贡献者跑 `verify:history` 看到「全部通过 10 passed」，会以为插件没问题，其实新功能一条都没查过。

**这是第 22、23 节同一个错误的第三次出现**：

| 版本 | 把什么当成什么 |
| --- | --- |
| v1.14.0 | 把 `apps.json` 的**存在**当成「这是 GitTree」 |
| v1.15.0 | 把文件的**存在**当成「这能加载」 |
| v1.16.0 | 把**脚本的存在**当成「脚本验证了当前功能」 |

教训：**拿「存在」当「有效」。** 一份脚本躺在仓库里，只能证明它曾经验证过某个版本；断言不跟着契约长，它就只是历史文档。

**两个脚本的定位不同，谁也不能代替谁**：

- `verify-history-real.mjs` 是**进程内**的：`import()` 当前 `index.js` 并直接调路由，不需要跑着的 DSH，所以**永远验证当前代码**。新契约断言都该加在这里。
- `verify-live.mjs` 是**连运行实例**的：打的是部署后的行为，能查出「装进去的和磁盘上的不一样」，但运行中的 Host 可能落后（本机实测 1.9.0），新字段压根不存在。

**为什么 `verify-live` 用三态（PASS / FAIL / SKIP）而不是二态**：字段整体不存在是**版本落后**，不是回归 —— 在旧 Host 上判红等于「必须先升级才能跑验证」，结果只会被人整个跳过。可二态里的「跳过」又容易静默成绿，正好是这个 bug 的老路。所以让它显式 SKIP，并报出运行版本号与「需要重启到 >= 1.13」；**SKIP 不影响退出码，只有 FAIL 才 exit 1**。

**端口**：默认值写死 `127.0.0.1:55683`，而 DSH 端口**每次重启都会变**（写这段时本机是 55592），默认值几乎必然连不上。所以取值顺序是 `--url` → `DSH_URL` → fallback，连不上时明确提示「端口每次重启都会变，请用 `--url` 传当前的」，而不是让人去怀疑插件坏了。

## 25. 文档也会骗人 / Documentation can lie too

**现象**：`README.md` 把 `npm test` 写成 4 步 —— `node --check client.js` / `node --check index.js` / `node test/logic.mjs` / `node test/apps-host.mjs`。实际是 **11 步**：漏了 3 条 `--check`（`scripts/verify-live.mjs`、`scripts/verify-history-real.mjs`、`scripts/check-changelog-completeness.mjs`）、`test/examples.mjs`、CHANGELOG 闸门与 `test/install.mjs`。同一段过时描述在 README 出现 **3 次**（270 / 273 / 317 行）。外部贡献者据此以为 `npm test` 只测两个文件，不知道它还会跑安装测试与 CHANGELOG 闸门。

**这是第 22–24 节同一个错误的第四次出现**：

| 版本 | 把什么当成什么 |
| --- | --- |
| v1.14.0 | 把 `apps.json` 的**存在**当成「这是 GitTree」 |
| v1.15.0 | 把文件的**存在**当成「这能加载」 |
| v1.16.0 | 把**脚本的存在**当成「脚本验证了当前功能」 |
| v1.17.0 | 把**文档的存在**当成「文档准确」 |

**人工全量审计的发现**：把 `README.md` 与 `docs/*.md` 里提到的 npm script、`scripts/*.mjs`、`test/*.mjs`、`docs/*.md` 逐个对回仓库，**引用全部存在，0 问题**。错的不是「引用了不存在的东西」，而是「引用存在、但描述的内容与实现不符」。所以检查必须分两层：

- **引用存在性**：机械的、可自动化（文件在不在、script 名在不在 `package.json` 里）。
- **内容准确性**：要拿文档里的说法去比对实现，先得有人定义「怎么算对」；只有能写成规则的部分才可机判。

`scripts/docs-check.mjs` 做的就是这两层里可机判的部分，四类检查：文档里的 `npm run <x>` 必须在 `scripts` 里存在；文档里的 `scripts/*.mjs` / `test/*.mjs` / `docs/*.md` 路径必须存在；**文档里对 `npm test` 组成的描述必须与实际逐项一致**（漏了哪几条、多了哪几条都打印出来）；文档里的版本号不得高于 `package.json`（**WARN，不是 FAIL** —— 历史叙述里提到旧版本号是正常现象，判红只会逼人去改历史）。

**为什么接进 `npm test`**：文档漂移是**渐进的** —— 每加一步测试就多一条过时描述，没有哪一次单独值得人工复核；只在发布前扫一眼，必然漏。放进 `npm test`，漂移发生的那次提交自己就会红。
## 26. 颜色的四层折扣 / The four-layer color discount

**现象**：子 agent 的泳道颜色看起来发灰。第一反应是去改 `LANE_COLORS`，但那四个色值本来就是饱和的（`#3B82F6` 蓝 / `#8B5CF6` 紫 / `#10B981` 绿 / `#DB2777` 粉）；换更艳的值，等于给「渲染层打了折扣」这件事加料。

**四处折扣，且从 v1.0.0 基线导入时就存在**（不是回归，是一直如此）：

| 位置 | 改前 | 改后 | 说明 |
| --- | --- | --- | --- |
| 泳道竖线 | `dimmed ? 0.18 : 0.8` | `dimmed ? 0.3 : 1` | 竖线是泳道最直接的标识 |
| 分叉虚线 | `dimmed ? 0.18 : 0.9` | `dimmed ? 0.3 : 1` | 同上 |
| `.gt-lane-bar` | `opacity:.85` | 去掉 opacity | 泳道卡片进度条 |
| `.gt-g.tool` | `opacity:.75` | 去掉 opacity | 工具节点圆点 |

清单之外还有一处，效果相同但机制不同：光束 glow 的 `feGaussianBlur` 从 `stdDeviation: 2.2` 收到 `1.2` —— 高斯模糊会把 2.2px 描边的饱和色摊薄，看起来就是灰的。它仍属**稀释**（每个像素都有一点颜色，只是很淡）；光束还有第二类成因**稀疏**（大部分路径根本没有颜色），见 §27。

**为什么难发现**：每处单看都只是「稍微淡一点」，没有哪一处单独值得开一条 issue；四层叠起来才是用户看到的「颜色都淡了」。单点检查（看某一行 CSS、看某个三元表达式）看不出来 —— 要问的是「这些折扣合起来是什么效果」。

**聚焦态为什么保留压暗**：`focusLane` 的语义是「其余泳道是背景」，压暗属于**信息层级**，不是装饰，取消它等于取消聚焦。所以只把 0.18 抬到 0.3 —— 0.3 是「看得见、但明确是背景」的分界：既不是原来几乎看不见，也不与聚焦项同权。

**可复用的判断**：当多个地方各自打「一点点」折扣（透明度、模糊、灰度、混合模式），最终效果是**乘积**而不是和。若四处折扣落在同一个像素上，乘积是 0.8 × 0.9 × 0.85 × 0.75 ≈ 0.46，一半的饱和度就没了；实际它们落在不同元素上，但在同一屏里叠起来看，结论一样。算的时候按乘积算，别按「每处只降了一点」估。

## 27. 稀疏：光束的第二种成因 / Sparse: the beam's second cause

v1.17.0 把光束 glow 的 `stdDeviation` 从 2.2 收到 1.2，那一处归在 §26 的清单里 —— 它仍是**稀释**：颜色被模糊摊薄到更多像素上。同一道光束上还有第二类成因，它不是折扣、也不是透明度：`stroke-dasharray: 12 110` —— 周期 122，只有 12 有颜色，**占空比 9.8%**。450px 的路径上只有约 44px 有颜色，再叠一层 glow 模糊，呈现为几个淡糊块，不像「一道光在跑」，更像「颜色发灰」。

**两类成因的区别**：稀释是**同一种颜色被摊薄**（每个像素都有一点颜色，只是很淡）；稀疏是**大部分路径根本没有颜色**（有颜色的那几段其实很饱和，问题是它们太短、太少）。所以在这里「调 alpha」方向就是错的 —— 12px 的段即使不透明也还是 12px。

**修法**：`12 110` → `22 96`。周期 122 → 118（几乎不变，仍是同一种流动节奏），占空比 9.8% → 18.6%（约 2 倍）。450px 上的段落数 3.7 → 3.8，节奏没变，但每段能看清。

**断言守什么**：守 `可见段 / 周期 >= 15%` 这个**性质**，不守 `22`、`96` 这两个**魔数**。以后微调成 `24 94` 仍绿，改回 `12 110` 才红 —— 守数值的断言会把每一次正常微调都判成回归，最后没人敢动它。

**可复用的判断**：「看起来淡」至少有**两种**成因 —— **稀释**（alpha / 模糊 / 灰度）与**稀疏**（占空比 / 虚线间隔 / 点阵密度）。排查时两个都要看：先问「每个像素的饱和度够不够」，再问「有颜色的像素占多少」。

## 28. 不可能的动作不要写进文案 / Never promise an action you cannot perform

**现象**：会话面板底部写着「点一行选中 · j/k 移动 · Enter 打开」，但 `openSessionRow` 的实现只有一句 `setSessSel(id || null)` —— 它只**选中**，不打开。按 Enter 什么都不会发生，也没有任何提示。

**根因不是 bug，是平台没有这个能力**：DSH 没有切换会话的接口。`ctx.sidebarRight` 只有 `openTab`（打开本插件自己的标签，不切会话）；`ctx.sessions` 在本项目里只用到 `list` / `binding` / `retain` / `subagentAddress`，没有切换方法；`openSession` / `open_idle_session` 只出现在 Host 侧脚本里，浏览器 `ctx` 上拿不到。

**原作者的取舍是对的**：「找不到已验证的入口就只高亮并写注释，绝不新造一条没验证的路径去蒙」。错的是**没把文案一起改掉** —— 实现停在能力边界上，文案却越过了它。

**实测**：选中一行后唯一新增的内容是一行派发摘要（「派发 N 次 · N 批 · 并行 N% · 最大并发 N」），会话本身不会打开。

**判断**：**「做不到」本身可接受，「让人以为能做到」不可接受。** 前者是能力边界，说清楚就够了；后者占用的是用户的注意力 —— 按了没反应，人会怀疑插件坏了，而不是「这件事本来就不支持」。静默的失败比明确的「不支持」更贵。

**可复用的判断**：**当实现因为平台限制而降级时，降级必须同时降级文案**，否则等于把一次降级改造成一次静默失败。这类缺口测试抓不到（代码完全按设计工作、断言全绿），只能靠人工核对一条规则：文案里的每个动词，都能在实现里找到对应的动作。

## 29. 改了一处不等于改完 / Fixing one instance is not fixing them all

**现象**：v1.19.0 把会话面板底部那句做不到的承诺改对了（「Enter 打开」→「看派发结构」），但**同一句承诺在 `README.md` 里还留着** —— 读者被告知点一行就能切到那个会话。这属错误的承诺：实现从头到尾只有 `setSessSel(id)`，只选中、不切换。

**为什么容易漏**：**UI 文案和文档是同一件事的两份副本**。改一份不会触发任何机制去提醒另一份 —— 没有 import、没有类型、没有断言把它们连起来。看得见的那处修了，看不见的那处原样留着。

**这是同一个教训的第二次**：

| 版本 | 只修了哪一处 | 漏掉的同一件事 |
| --- | --- | --- |
| v1.14.0 | 安装校验认 `apps.json` 的**存在** | 别的用户根本没有这个文件 |
| v1.19.0 | 界面里的错误承诺 | README 里的同一句承诺 |

共同点：**只修看得见的那一处，没有去找「同一件事还在哪说过」。**

**修法：加机器闸门，不加「下次记得」**。`scripts/docs-check.mjs` 第 5 类判据「能力承诺」—— 文档里出现「点一行 + 切到某会话」这类明确的动作承诺就判 FAIL，并提示 DSH 没有切换会话的接口；含「不能切 / 更正 / 错误的承诺」的说明性句子放行，否则更正文本身会被判红。

**可复用的判断**：一个错误的说法如果出现在两处，修一处之后必须立刻**全局搜另一处**；能用机器查的就不要靠记性。反过来也要认边界：闸门只钉住已经踩过的那个具体说法（目前只有「切换会话」这一条），它证明的是「这一类不再复发」，不是「文档全对」。

## 30. 隐私清单必须可校验 / A privacy inventory must be machine-checkable

**现象**：`README.md` 的隐私段说浏览器端「只有 3 条同源路由」、localStorage「三个键」；实际 `client.js` 打了 **7 条**路由（漏 `health` / `sessions` / `stats` / `history`），存了 **6 个**键（漏 `dsh-git-tree:view.v1` / `dsh-git-tree:sessions.v1` / `dsh-git-tree:staleDismissed:<版本>`）。结论「不向外部网络发请求」是**对的** —— 7 条全是同源本机路由；错的是**枚举不完整**。

**为什么比功能说明的错误严重**：功能说明写错，用户用一次就发现；隐私清单写错，用户是**拿它当安全性判断的依据**。漏一条，判断就从「我核过了」变成「我核过了一份错的清单」—— 这是**判断依据**出错，不是**使用说明**出错。而它又恰好是**可机械核对**的（代码里有哪几条路由是确定的），没理由靠人读。

**为什么容易错**：枚举型描述是**快照**，功能却一直在长。每加一条路由，没有任何机制提醒「回去把清单数一遍」；写清单那天它是全的，之后就只会越来越旧。**「写的时候记得全」不是机制。**

**修法**：把枚举变成**可机械比对**的断言 —— `scripts/docs-check.mjs` 第 6 类判据抓 `client.js` 里实际的 `/git-tree/<name>`，与隐私段那一行做集合比对，漏的、多的都判 FAIL 并指名缺哪条。回退验证：删掉 `health` → `[6/6] 隐私清单 FAIL` + 「文档漏了：health」、exit 1；还原 → exit 0。

**边界**：这条闸门只比**那一行**的路由清单，不比 localStorage（键名有模板拼接，机械比对容易误报），也不比其它段落的叙述。它证明的是「这一处枚举不再过时」，不是「隐私声明全对」。

**可复用的判断**：凡是「唯一 / 只有 / 共 N 条 / 全部」这类**封闭断言**，都必须有机器校验 —— 因为它是**可证伪的**：人能一眼反驳，却没有动力每次加功能都回去数一遍。开放式的描述（「会读会话状态」）不会这样过时，封闭式的会。

## 31. 空白需要被解释 / A blank needs an explanation

**现象**：在会话面板选中一行后，底部的派发摘要（「派发 N 次 · N 批 · 并行 N% · 最大并发 N」）在**多数会话里整条不渲染**，只剩一片空白 —— 用户分不清「这个会话没派发过」和「插件坏了」。

**上一轮审计把它报成了缺陷**（「`comparable !== true` 时整条不显示」像 bug），这是**误判**：那段代码的注释写的是「样本不足不猜，也不占位」，是刻意的保守设计。

**判断一个「不显示」是对是错，要回到它的语义，不是看它「有没有数据」。** 这里的语义是「样本不足不猜」：`count < 3` 时并行度与最大并发不可比，显示出来等于编造。就这一点而言，不显示是对的。

**真实数据普查支持这个语义，也暴露了别的问题**（本机 80 个会话的 `dispatch.count` 分布）：

```text
count 0   : 71 个（89%）  → 整条不渲染，用户看不到任何解释
count 1-2 : 0 个          → 关键：「有派发却被隐藏」的区间是空的
count 3-9 : 2 个          → 正常显示
count 10+ : 7 个          → 正常显示
```

**阈值 3 没有隐藏任何真实数据**：派发要么是 0（没派过），要么就 ≥3，1–2 这个区间在本机一个都没有。所以语义是对的，要修的不是「不显示」本身。

**修法是「解释」而不是「改行为」**：底部文案从「点一行看派发结构 · j/k 移动」改成「点一行看派发结构 · 派发少于 3 次的会话不显示（样本太少，不猜）」，中英同步。**空白 + 说明 > 空白 + 猜测。**

**可复用的判断**：一个刻意的「不显示」如果落在**多数**情况下，就必须在 UI 上说明原因；否则用户会把它当成 bug，然后来「修」它 —— 上一轮的我正是这么做的。

## 32. 取值个数不等于区分度 / Counting distinct values is not discrimination

**现象**：v1.22.0 选「每轮调用数」时，5 个候选里 3 个被否 —— 其中 2 个**取值数很多却毫无区分度**。本机 40 个真实会话普查：

| 候选 | 取值数 | 实际范围 | 与长度相关 r | 结论 |
| --- | --- | --- | --- | --- |
| 工具失败率 | 37 | 0.3% ~ 1.3% | −0.29 | ❌ 全挤在近 0 处，等同常量 |
| 重复调用率 | 31 | 0.2% ~ 4.8% | −0.35 | ❌ 同上 |
| 唯一工具名数 | 19 | 1 ~ 42 | 0.36 | ⚠️ 与长度相关偏强 |
| 工具多样性（唯一/调用） | 36 | 0.07 ~ 9.26 | **−0.73** | ❌ 强混淆，短会话天然偏高 |
| **每轮调用数** | **36** | **8.1 ~ 281.9（34.8×）** | **0.21** | ✅ 通过 |

**教训一：数取值个数会骗人，要看分布。** 失败率有 37 个取值、满足「≥3 个取值」的门槛，但取值全落在 0.3%~1.3% —— 对任何一个会话都说「很健康」。门槛必须再加一条：看取值范围与 p10 / p50 / p90；要么在**量级上**分得开（8 到 282），要么没有意义。

**教训二：归一化能让混淆现形。** 「唯一工具名数」是 1~42，看着还行，但 r=0.36 偏强；归一化成「唯一 / 调用数」后 r 变成 **−0.73**，彻底暴露它只是「会话越短，比值越高」。归一化不是消除混淆，是把混淆摆到明面上。

**教训三：控制变量后再验一次。** 只取 turns ≥ 10 的 23 个会话重算：范围 8.1~179.6、22 个取值、r=−0.174 —— 仍然分散，才敢留下它。

**可复用的判断**：**一个指标如果所有样本都落在同一个「健康」区间，它就不是指标，是常数。**

## 33. 指标之间也会冗余 / Metrics can be redundant too

**现象**：本版普查 43 个真实会话，按旧门槛（取值数 + 跨度 + 与长度相关）筛，**7 个候选全部「通过」**。但把它们两两算相关性后 —— 7 个并不是 7 个维度，而是 **3 个独立信号**：

| 关系 | r | 结论 |
| --- | --- | --- |
| `stepsPerTurn` vs `assistantPerTurn` | **1.000** | 根本是同一个数 |
| `callsPerTurn`（v1.22.0 已发）vs `stepsPerTurn` | **0.992** | 同一个信号 |
| `attemptPerTurn` vs `retryPerTurn` | **0.958** | 同一个信号 |

**这是 v1.22.0 留下的方法论漏洞：旧门槛只检查「指标 vs 会话长度」，没有检查「指标 vs 已发布指标」。** 于是「每轮调用数」与「步骤密度」作为两条独立发现发布，实际是同一根轴上的两次描点。闸门对「与长度无关」是有效的，对「与别的指标无关」则完全是空的 —— 而后者才是「这条新发现到底新不新」的直接判据。

**最后留下的是 `retries.kinds`（一次会话出现过几种不同的 `failure.code`）**：分布 1 种:14 / 2 种:11 / 3 种:8 / 4 种:2，四个取值且分散；控制重试次数后仍分散（`retries >= 10` 的 23 个会话是 6 / 7 / 8 / 2）；与已发布指标的相关性最低。解释力也不同：**1 种 = 单一网络问题；3–4 种 = 网络 / 服务端 / 限流同时出问题，是不同性质的事故。** 同期被否掉的「主导失败原因」恰好相反 —— 43 个会话里 32 个都是 `TRANSPORT`，只有 2 种取值，做出来永远显示同一个答案。

**修法：新指标上屏前必须与已发布的每一个指标算相关性，`|r| > 0.8` 视为重复，不再加。** 这一步很便宜（一份会话列表两两算一遍），但它拦下的不是噪声，是**把同一个信号发布两次**。

**可复用的判断**：**「多取几个维度」不等于「信息更多」；不查冗余，就只是在同一根轴上重复描点。**

## 34. 选项数不等于维度数 / Option count is not dimension count

**现象**：`/sessions` 有 7 个排序键。上一版刚立下「新指标必须与已发布指标查冗余（`|r| > 0.8` 视为重复）」，这一版把同一条规矩回头套在**已有**指标上。本机 200 个会话：

| 维度 | 唯一值数 | 最大平局（同值条数） |
| --- | --- | --- |
| `bytes` | 200 | 1 |
| `records` | 173 | 3 |
| `toolCalls` | 95 | 9 |
| `burn` | 17 | 81 |
| `compactions` | **9** | **191** |
| `pressure` | **8** | **191** |

**结论一：`compactions` 与 `pressure` 的 Spearman ρ = 1.000**（200 条里只有 7 条排名不同）。真正的原因在定义式：`pressure = compactions / records * 1000`，它本身就是压缩次数的单调变换，**数学上必然同序**，这与「设计得好不好」无关。`pressure` 的设计意图（补 `burn` 的 `0.5·records` 权重偏向长会话的盲区，回答「单位工作量里谁最吃力」）是对的，但实现方式决定了它拿不出新序 —— **设计意图和实际区分度是两件事。**

**结论二：两个维度各有 191/200 条是同值**，排序几乎等于没排；`burn` 也只有 17 个取值、最大一组 81 条并列。

**修法：不删功能，只如实标注。** 删排序键是改接口（用户可能正在用），所以一个都没删；只把 `pressure` 的标签改成 `压力 = 压缩数/记录数（与「压缩次数」同序）`，让用户一眼知道两者结果一样，而不是排两次才发现。

**可复用的判断**：**凡是「A 由 B 单调变换得到」的指标，A 与 B 必然同序，任何一个都不该当独立维度。**
