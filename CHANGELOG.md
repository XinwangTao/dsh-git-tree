# 更新日志 / Changelog

本文件格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

## [1.110.2] - 2026-12-15

**这一版把 1.110.1 记录下来的三条「子 Agent 轨迹」缺陷一并修掉。** 三条都属于同一类：**静默丢数据** —— 不报错、不崩溃，只是图上少了几行，而用户只能得出「这插件不好用」的结论。

### Fixed

- **重会话里已收工的子代理 100% 读不到。** `discover()` 在 `heavyRef.current` 时执行 `out.filter(laneIsActive)`，而 `laneIsActive = !hasResult`（父日志里这次派发已经有了结果）。于是「打开面板前就结束」和「排队期间结束」的子代理每一轮都被剔一次，而它们又没写过 `outlineFetched` —— 剔除后下一轮重新进候选、再被剔，**永远读不到**。降档的真实目的是「别持续轮询」，不是「别读」。现在已收工的子代理走**一次性档**：读 K 次（`ONCE_READ_K=3`，首读常只拿到薄的 turnOutline），拿到 Chat 或次数用尽即 `ref.release()` 并打 `child-once` 诊断。成本比原来更低——原来那 8 条还在的逻辑每个 retain 最长存活 30 分钟。
- **泳道 id 按下标配对 catalog，会串到别的子代理头上。** 旧写法一律 `catalogList[k]`：失败派发不占泳道却可能占掉 catalog 的一个位置，少一条/多一条也会整体错位，于是泳道 id 指向**另一个**子会话，它自己的轨迹被静默丢弃（长会话、多轮派发几乎必发）。现在先按**名字**认人（派发参数里的 `name` 与 catalog 条目同名，不会因条目增减漂移），认不出才退回位置兜底。
- **子代理节点超过 60 条时保留最老的，把交付切掉。** `childNodes` 按时间升序，`count >= 60` 从头部数 ⇒ 只留前 60 条。子代理跑到 100 步时，用户看到前 60 步，**最后 40 步和最终交付全部消失**。改成从尾部取窗口（与全树截断「只保留最后 N 行」同口径），并在循环内用 `break` 而不是靠 `return` 提前退出。
- **子代理再派子代理时，那一行整条消失。** `isLaunchName(name)` 命中后 `return` 是连**行**一起丢，不是「不展开成嵌套泳道」。现在照常显示该行（名字就是它调用的工具名），只是不建嵌套泳道。

### Changed

- `discover()` 不再按活跃性剔除候选：降档从「谁值得读」改成「怎么读」（活跃持续轮询 / 已收工一次性），上限与优先级统一由 `planChildReads` 编排。
- 子会话节点合并的循环从 `forEach` 改成带 `break` 的 `for`，起点为尾部窗口；`return` 全部改为 `continue`（原来 `return` 会顺带跳过剩余节点）。
- `retain` 的释放提前到一次性档结束时（`child-once`），不再等组件卸载才 release。

### Added

- `planChildReads(candidates, isActive, isFetched, cap)`：把「谁读、怎么读」抽成纯函数——活跃的进 `poll`（持续轮询），已收工的进 `once`（一次性），`isFetched` 跳过，上限 `HEAVY_CHILD_CAP=32` 且**超限打 `child-cap` 诊断**而不是静默丢。
- 六条回归断言（495–500）：已收工必须进一次性档 / 尊重已取标记并截断 / 60 条取尾部 / 孙代理行保留 / 按名字认 catalog / `discover` 不按活跃剔人。
- **六项变异逐一验证全红**：已收工被剔除、`once` 恒空、忽略 `isFetched`、从头部取 60、孙代理丢行、退回位置配对。

### Verified

- `test/logic.mjs` **500/500**（494 → 500）；`test/apps-host.mjs` **603 ok / 0 FAIL**；`npm test` **exit 0**。
- `docs-check` 失败 0 / 警告 0、`pii-scan` clean、`lint-css-geometry` 0 条警告、`check-doc-refs` 三类全绿、`audit-sort-keys --self-test` 18/18、`check-metric-candidates --self-test` 23/23。

### 已知限制

1. **重会话降档从未在真实浏览器里触发过** —— 一次性档的 retain 成本是推算（本机最大会话 31,291 记录 / 129 次 team_dispatch ≈ 2.6s Host CPU），不是实测。
2. **`entries` 支路仍无上限** —— 同一条泳道若只有 turnOutline（无 Chat），500 轮会铺 1002 行；`nodes` 支路才有 60 条上限。
3. **一条泳道同时有 nodes 与 entries 时**，父日志的「任务」行会被删掉，但 entries 又不会铺（因为 nodes 支路已 `return`）——该 brief 会凭空消失。未修。
4. **子泳道只认 `tool-result` 与含文本 `assistant` 两种 kind**（主泳道认 9 种）：子会话里的 `turn-error` / `model-retry` / `compaction` / `command` / `user` 不会单独成行。
## [1.110.1] - 2026-12-15

**这一版修的是「子 Agent 轨迹太少」——一个从 v1.0.0 起就存在的静默失效，被 DSH 0.3.0 的 facet 契约放大成常态。** 用户报告泳道里只剩任务与结果，中间的工具调用一条都没有。数据一直在磁盘上（实测某个子会话 `tool/result` 71 条、`assistant/message` 30 条），丢在读取端：DSH 0.3.0 起，`ctx.sessions.retain()` 的 `facets` 默认是**空集**，而 Chat 组装器只有在某个 reference 持有 `conversation` facet 时才折叠节点（`dsh-client-ui-conversation` assembly.ts：「while the facet is not retained, the target's view stays empty」）。插件调用 `retain(address, { source, signal })` 没声明它，于是 `ChatSnapshot.legacy.nodes` 恒为空数组，`readChat()` 返回 null，渲染只能退回 `turnOutline` 的每轮任务/结果摘要。

**为什么以前「看着还行」**：更早的 DSH 无条件组装 Chat，漏传 facet 没有后果；0.3.0 把它改成按声明计算后，同一行代码从「能用」变成「永远拿不到」，而且**不报错**——`readChat` 把空数组当「还没加载」，继续按 700ms 轮询一个永远不会变的空值。这正是本插件反复记录的同一类缺陷：兜底到看不见的地方，等于一个永远发现不了的失效。

### Fixed

- 子会话 `retain` 显式持有 `facets: { conversation: true }`（`childRetainOptions()`），`source` / `signal` / `connection` 缺省语义一律不动。
- 空 Chat 不再一律当「还没加载」：`childChatState()` 区分 `rows` / `empty`（facet 已持有，确实还没折叠）/ `no-facet`（计数 0，配置错，重试一万次也空）/ `absent`（拿不到 retainInfo，老 Host 行为不变）。`shouldLogChildChatFacet()` 决定是否打一次 `[git-tree][gt-diag] chat-no-facet` 诊断——每个子会话只报一次，不刷屏。

### Changed

- 子会话 `retain` 的选项从内联对象改为 `childRetainOptions(signal)`：单一入口，漏传 facet 这类缺陷下次再也写不出来。
- `readChat()` 的空数组处理从「一律当还没加载」改为按 `childChatState()` 分类，`no-facet` / `absent` 各打一次诊断（`chatFacetLogged` 每个子会话一次），正常加载中的 `empty` 保持安静。

### Added

- 四条回归断言（491–494）钉住「必须声明 facet」「调用点真的用它」「空数组的三种意思不能混」「结构性缺口只报一次」。**九项变异逐一验证全红**：删 facets / `conversation:false` / 调用点退回内联 / `no-facet` 当 `empty` / `empty` 当 `no-facet` / 删诊断分支 / 守卫永远报 / 忽略 `alreadyLogged` / 只认 `no-facet` 不认 `absent`。

### Verified

- `test/logic.mjs` **494/494**（490 → 494）；`test/apps-host.mjs` **603 ok / 0 FAIL**；`npm test` **全绿**。
- `docs-check` 失败 0 / 警告 0、`pii-scan` clean、`lint-css-geometry` 0 条警告、`check-doc-refs` 三类全绿、`audit-sort-keys --self-test` 18/18、`check-metric-candidates --self-test` 23/23。

### 版本口径更正

上一版（1.110.0）的记录把当前 DSH 写作 `0.3.0-rc.1`；实测 `resources/runtime/primary-runtime/runtime.json` 是 **`0.3.0-rc.2`**，asar 内 `@deepseek-ai/dsh-*` 亦是 rc.2。1.110.0 的三处 API 适配对 rc.2 依然成立（已按 rc.2 源码逐个复核），只是版本标注写错了。

### 已知限制

1. **没有在真实浏览器里复测 200** —— 新版要签名 cookie，本机浏览器自动化后端当前不可用（`backend=none`），窗口截图接口也被环境拒绝。能确证的是：路由已注册（401 而非 404）、facet 契约与节点形状按 rc.2 源码逐条核对。
2. **`turnOutline` / `subagentTiming` 两个投影是否在该 profile 启用未验证** —— 代码路径正确，未启用时取到 null，与「取不到」在界面上不可区分。
3. **`catalogList[k]` 按下标配对泳道 id 是另一条真缺陷** —— 失败派发不占位、catalog 多一条时泳道会错位到别的子代理轨迹。本轮不在范围内，已记录为后续项。
4. **重会话降档只读「活跃且前 8 条」子会话** —— 已收工的第 9 个之后永不读。同样是后续项。
## [1.110.0] - 2026-12-14

**这一版适配 DSH 桌面版 0.3.0-rc.1：三处 API 换了形状，一处换掉了名字。** 升级后发现插件的 7 条 Host 路由全部返回 `401` —— 不是路由没注册（不存在的那条返回 `404`），而是鉴权被挡下。根因是 `connection.requestRejection` 这个 API 在 0.3.0 里**整个消失**（全包 23168 个条目里 0 命中），而插件从 v1.0.0 起就靠它给每条路由单独做鉴权。`fence()` 里写的是 `typeof connection.requestRejection === 'function' ? ... : undefined`，于是它**静默失效**：既不报错，也不鉴权。新版 `WebRoute.auth` 的缺省值是 `'required'`，插件从没声明过，于是全被拒。

### Added

- 六条断言（486–490）钉住「新旧两种形状都认」，而不是「改成新的」——插件要能在两个版本上都跑，删掉旧分支等于替一部分用户开门。六项变异逐一验证全红（删新分支 / 删旧分支 / 调换分支顺序 / 退回旧写法 / 删快照分支 / 删回退）。

### Changed

- **Host：删掉 `fence()` 与 7 处调用**，改由 `webServer` 的 `auth: 'required'` 兜底，并在 7 个 `register()` 上**显式写出来**（不依赖缺省值：缺省值是实现细节，写出来才是契约）；`inject` 从 `['webServer','connection']` 收敛为 `['webServer']`。
- **客户端：投影取值** —— `session.projections.get(key)` 在 0.3.0 已移除，只剩 `faceOf(key)` 返回的快照。提取成模块级纯函数 `readOneProjection`，先试 `faceOf(key).getSnapshot()`，再退回 `get(key)`，两者都没有就 `null`（不返回空对象、不猜值）。
- **客户端：`sessions.list`** —— 在 0.3.0 里是 `ObservableSnapshot` 而不是函数，旧代码的 `typeof list === 'function'` 判断让它成了死分支。改成两个分支都走：函数取数组，快照取 `getSnapshot().ids` 再映射 `byId`。
- **客户端：`cwd`** —— `binding.session.cwd` / `workingDirectory` 在 0.3.0 不再存在。保留旧读取，取不到时回退到会话列表快照的 `byId[id].cwd`，并做字符串类型检查。

### Verified

- `test/logic.mjs` **490/490**（485 → 490，+5 条）；`test/apps-host.mjs` **603 ok / 0 FAIL**。
- `npm test` **全绿**；`audit-sort-keys --self-test` **18/18**、`check-metric-candidates --self-test` **23/23**。
- `docs-check` **失败 0 / 警告 0**、`lint-css-geometry` **0 条警告**、`check-doc-refs` 三类全绿、`PII clean`。
- 会话格式核对：升级后新写的 **19 个会话 / 107603 行 / 44 种事件类型**，与升级前的 45 种相比**没有新增类型**；`verify-history-real.mjs` 对 **1421 个真实会话**跑完 **43 项全部通过**，说明解析半边不受版本影响。

### 已知限制

1. **没有在真实浏览器里复测 200** —— 新版要签名 cookie，脚本拿不到（原有 `verify-live.mjs` 早就写明 401 时需手工贴 cookie，退出码 2 = 测不了）。能确证的是路由存在（401 而非 404）且 `auth` 已显式声明。
2. **`turnOutline` / `subagentTiming` 两个投影是否在当前 profile 启用未验证** —— 代码路径对了，但若 profile 没开，取到的仍是 `null`，这与「取不到」在界面上无法区分。
3. **同一套代码在两个版本上都跑，靠的是能力探测而非版本号** —— 好处是不会因版本字符串误判，代价是分支永远存在，每年的清理成本会累积。
4. **`openTab` 在没有屏上会话时仍会抛 `no session surface is mounted`** —— 这是 0.3.0 的既有行为，现有重试逻辑继续有效，本版未改。
5. **`working-directory/change` 事件类型从未被处理** —— 升级前就在，属既有缺口，不是本版引入；本版未扩大范围去修。
## [1.109.0] - 2026-12-13

**这一版把上一版的一次性判断变成机制：候选校验加第 6 道闸门 G6 —— 分半信度。** 上一版用「分半信度只有 0.1011」拒掉了 `shellFailRate`，那个判断是对的，但它只活在 CHANGELOG 里：下一版谁再提一个指标，双口径 rho 过了就会进表，**没有任何机制会问「它稳吗」**。G6 就是那个机制 —— 把一个会话的事件按到达顺序切成前后两半，两半各算一遍同一个键，再对足够多的会话求这两列的秩相关。相关高 = 测的是「会话的属性」（前后一致），相关低 = 测的是「事件噪声」（前后无关，排序等于抛硬币）。测量放在 `audit-sort-keys --reliability`（读真实会话），判定放在 `check-metric-candidates`（查候选输入），两处阈值写成同一对数并在两边注释里互相点名；同时给 8 个「分半信度不适用」的键逐条写上机制性理由，而不是一句「测不了」。

### Added

- **G6（分半信度）进 `check-metric-candidates.mjs`。** 前五道门槛全在问「关系」（取值数 / 与已发布指标 / 与分母 / 零的成因 / 跨子样本），没有一条问「这个键自己稳不稳」。候选的 `reliability` 认三种形状：数字（两半的 Spearman）、`{ rho, pairs }`（额外声明成对会话数）、`"inapplicable"`（必须同时给 `reliabilityWhy`）。三档 + 三种特殊结论：

  ```
  >= 0.50            PASS          半场排序基本能复现（会话属性）
  0.30 ~ 0.50        observe       观察带：不否决，也不当它是会话属性
  <  0.30            REJECT        两半对不上（事件噪声）
  声明 inapplicable  inapplicable  外部量 / 计数 / 全队列归一化分（必须带理由）
  pairs < 30         insufficient  样本不足不等于低信度，但也不能当通过
  没给               SKIP          没查（双口径下 = INSUFFICIENT）
  ```

- **`audit-sort-keys.mjs` 加 `--reliability`：测量端读真实会话。** 切法定死在文件头：按事件到达顺序（会话文件行序）对半切，前半 `floor(n/2)`、后半 `ceil(n/2)`，奇数多出来的那条固定落后半 —— 不按时间中位数切（会话中间常有等人、等后台任务的大段空闲，按时间切会切出「前半 1 条 / 后半 400 条」）。每半至少 4 条事件（会话至少 8 条），不够的整条跳过：只有 1~3 条事件的半场里比率只能取 0 / 0.5 / 1，量到的是「刀切在哪」。相关用 tie-aware Spearman（并列取平均秩）、null 成对剔除。两半的指标交给生产的同一段代码（`index.js` 的 `enrichSessions` → `measureSession`）去算，**不在脚本里重抄 26 个公式** —— 抄一遍就等于从那一刻起有了第二份实现。
- **8 个键声明 `inapplicable`，每个都写清机制，不是「没测」。** `mtime` / `bytes` 两半共享同一个 stat，没有两个值可相关；`records` / `compactions` / `toolCalls` / `llmRetries` / `jobDurationMs` 的半场值是 extent，两半同时被会话长度支配（`h1 + h2 = n`），高相关是算术恒等式；`burn` 的分母是这批会话三项各自的最大值，半场的分母是另一批最大值 —— 两半不是同一把尺，且 `burnMap` 不外露，这里不重算第二份实现。`records` 最假：按序号对半切后 `h1 ≡ ⌊n/2⌋`、`h2 ≡ ⌈n/2⌉`，秩相关只反映 n。
- **`records` 那个 0.9999 被明确标成「假高，别读成信度」，连同算法一起打印。** 8 个不适用键照样测、照样打出数字（80 会话小样本实跑：`records` 0.9999 / `toolCalls` 0.8978 / `compactions` 0.8715 / `jobDurationMs` 0.6024 / `llmRetries` 0.5693），让下一个人一眼看见「假高」长什么样，而不是以为它真过了 —— 给一个漂亮数字比标出「这个数字不算数」容易得多。
- **`shellFailRate` 成了锚点行**：它不在 `SORT_KEYS` 里，但每次 `--reliability` 都一起测。它就是这条判据的历史校准点（上一版记的 0.1011 只存在于那一次运行），算法一旦漂立刻看得见，而不是等下一个人再拿 CHANGELOG 的数字来对。这一行不参与「可测键分布」的统计。
- **自测 15 → 23（+8 条）**，把三档与三种特殊结论各钉一次，故意不是只测「低分驳回」：0.1081 必驳回、0.70 必通过、0.40 只观察、`pairs = 12` 判 insufficient（0.9 好看也只有 12 对）、单口径没给信度是 SKIP 且状态不许写成 PASS、`inapplicable` 带理由不否决、双口径没给信度 → INSUFFICIENT、`inapplicable` 不给理由 → 输入错误（`exit 2`）。只测驳回的话，一个把 SKIP 当 PASS 的实现也能全绿。

### Changed

- **① 默认行为不变：不加 `--reliability` 时 `audit-sort-keys` 的输出逐字节不变。** 唯一 diff 是 `scanned=195/196` —— 同一版本连跑两次同样差，是 8 秒预算抖动，不是本版引入的。
- **② SKIP 的两个语义被分开，与 G2 同一条纪律。** 单口径（历史 15 条用例的兼容面）→ SKIP、不否决；双口径（真正的判定入口）→ SKIP 视为 INSUFFICIENT、退出码 2；`pairs < 30` → insufficient。**「不足」与「低信度」分开处理** —— 这两件事混在一起是前面几版踩过的坑；`inapplicable` 不写理由直接 `exit 2`，因为豁免的唯一作用就是免除一次检查，不写理由它就是个随手可按的静音键。
- **③ 阈值 0.5 / 0.3 是从实测分布的空档里定的，不是拍的整数。** 本版 `--reliability --limit 600`（599 个成对会话、17 个可测键）：最低 -0.3992 / 中位 0.4755 / 最高 0.8011。`0.30` 落在 0.2479（`outputInputRatio`）与 0.3078（`argsCharsPerCall`）之间；`0.50` 落在 0.4875（`streamP90Ms`）与 0.5004（`streamElsPerMsg`）之间 —— 后一个空档只有 0.013，压线的 `streamElsPerMsg` 确实是边界键；想要更宽的空档只能把线提到 0.55（0.5376~0.6474 宽 0.11），代价是 `callGapCv` / `stepMedianMs` 也落进观察带，判据的意义没有变，所以不为了整洁挪线。两侧锚点各留 >= 0.08 余量：`shellFailRate` 0.2205（史载 0.1011）必拒、`readLinesMed` 0.6963（史载 0.6135）必过。
- **④ 没取 0.6 的原因写进常量注释。** 0.6 以上只剩 3 个已上线键；而 0.5~0.6 那几个在半场里排序是一致的（`stepMedianMs` 0.5376、`callGapCv` 0.5321），拿 0.6 当线会把「基本能复现」判成「噪声」。至于「不驳回 `shellFailRate` 那一档」的线（>= 0.23 都不行）与「把 `readLinesMed` 判成噪声」的线（> 0.61），任何一条都不合格 —— 0.50 / 0.30 是唯一同时满足两边且各自站在空档上的组合。
- **⑤ 回溯审查跑了两条独立路径（两套实现、不同切法门槛），六个键的档位结论同向。**

  ```
                      G6 实跑（两次运行）        独立重审
userMessageShare          -0.3992 / -0.3999       -0.218
callDensityTrend          -0.1986 / -0.1983       -0.189
toolFailRatio              0.1774 /  0.1831        0.210
resultCharsPerCall         0.2154 /  0.2116        0.222
outputInputRatio           0.2479 /  0.2512        0.286
readLinesMed               0.6963 /  0.6963        0.614
  ```

  **独立重审还诊断出了机制**（比只知道「信度低」有用）：`toolFailRatio` 在有失败的 504 个会话上 rho = -0.44（固定总量症状，换半就换榜）；`userMessageShare` 702 个会话前半有用户消息、后半为 0（反向仅 7 个），且与 `records` 的 rho = -0.60 —— 它其实是「倒排长度」；`resultCharsPerCall` 前半 3693 / 后半 1408，整份值 ≈ 前半（相位效应）；`llmRetries` 表面 0.574，在 301 个有重试的会话上只有 0.099。

### Verified

- **`node scripts/check-metric-candidates.mjs --self-test` → `23/23`**（15 → 23，+8 条；exit 0）。**`node scripts/audit-sort-keys.mjs --self-test` → `18/18`**（一条没改，exit 0）。
- **`node test/logic.mjs` → `PASS extras 478/478`、`node test/apps-host.mjs` → `603 ok`**（写本段之前的窗口；本版没动任何测试文件，两处都只是加法）。写入本段之后 logic 只剩 F3 一条红，见下。
- **`node scripts/docs-check.mjs` → 8 类全 PASS、失败 0 条 / 警告 0 条**；**`node scripts/lint-css-geometry.mjs` → `CSS-GEOMETRY=ok`（0 条警告）**；**`node scripts/pii-scan.mjs` → `PII clean`**；**`node scripts/check-doc-refs.mjs` → C1 / C2 / C3 全绿、悬空引用 0 条**。
- **`node scripts/audit-sort-keys.mjs --reliability --limit 80` 在本机跑通**（exit 0）：8 个 `inapplicable` 键全部带理由打印，`records` 打出 0.9999 并被标「假高」；锚点行 `shellFailRate` 一起测。**小样本下各键档位与 600 会话窗口不一致是预期**（`readLinesMed` 只有 12 对、`shellFailRate` 13 对 → n/a），所以判据只认 `pairs >= 30` 的档位结论。
- **变异验证（在隔离副本里做，工作区文件未动）**：

  ```
  去掉 G6 的 SKIP->INSUFFICIENT 接线  -> 第 22 条红
  把 G6 阈值放宽到 0.1                -> 第 16 条红
  声明 inapplicable 却不给理由        -> 第 23 条红
  ```

- **`npm run changelog:pre-tag` → `PRE-TAG=PASS`**：P1–P3 全过，F1 / F3 按 pre-tag 语义跳过，F4 版本降序成立；P4 只提示不挡 —— 它检查的是 `package.json` 的 1.108.0 段，而顶部已经是 1.109.0，那正是「升 `package.json` + 打 tag」这一步还没做的信号。
- **写入本段之后 `node test/logic.mjs` 的 F3 会红**（顶部 1.109.0 ≠ `package.json` 1.108.0 ≠ 最新 tag `v1.108.0`）：这是发布流程的预期中间态 —— 本版没有为了让 F3 变绿去改 `package.json`，也没有把这一段挪走。

### 已知限制

1. **G6 不回溯** —— 它只拦新指标；已上线的 5 个低信度键（`userMessageShare` / `callDensityTrend` / `toolFailRatio` / `resultCharsPerCall` / `outputInputRatio`）仍在表里，**本版没动它们**；
2. **没有任何一条能驳回 `shellFailRate`（0.10~0.22）的线不会同时判那 5 个不过** —— 这是下一步要决策的事，不是本版能顺手改的；
3. **不做 Spearman-Brown 校正** —— 保持与历史 CHANGELOG 的原始半场相关可比，代价是数字比校正后偏低；
4. **同一台机器两次跑第 3~4 位小数会漂**（窗口在动；实测 `toolFailRatio` 0.1774 / 0.1831、`argsCharsPerCall` 0.3078 / 0.3171），所以判据挂在档位边界上，不挂在某个具体数字上；
5. **`compactions` / `pressure` 97.3% 的会话为 0、`callsPerTurn` 只有 57 个可算会话（4%）** —— 这几个键的信度数字由极少数会话决定，覆盖面有限，读的时候别当成全体会话的性质。

## [1.108.0] - 2026-12-13

**这一版把最后一个候选接完（25 → 26），同时拒掉了一个「看起来够格」的指标 —— 判据不是 rho，是分半信度。** `readLinesMed` 与 `shellFailRate` 的双口径共线判定都远低于 0.8，但把每个会话的观测按到达顺序劈成两半、两半各算一个值再求 Spearman 之后，两者差 **6 倍**（0.6135 vs 0.1011）：排序键要的是「会话的稳定属性」，分半信度 0.10 意味着同一个会话前后两半的失败率几乎无关，按它排出来的顺序基本上是噪声。所以只有 `readLinesMed` 进三份表，`shellFailRate` 照发字段但不给下拉入口。同一版还做了三件「核实」的事：证实 `meta.totalLines` 量的是**文件总行数**而不是「本次读了多少行」；证实 `shellFailRate` 的两套失败信号（`exitCode` 与 `isError`）**完全不重叠**，所以它与 `toolFailRatio` 的 rho 只有 0.09 是结构性的，而不是采样偶然；把全仓 **30 处**「提取标识符」的正则逐处审完，结论是**上一版的三份表断言是真的、缺陷只在我那个临时核对脚本里**。而这次审计顺带揪出一处真缺口：`check-doc-refs` 抓文档引用的正则只认全大写文件名，`docs/DETAIL.zh.md` 这类引用**从来没被检查过存在性**。

### Added

- **`readLinesMed` —— 会话读过的文件的典型长度（所有 `read` 结果报的 `meta.totalLines` 的会话中位数），第 13 个键，插在 `resultCharsPerCall` 之后、`tokenInputPerEvent` 之前。** 位置按语义挑：`argsCharsPerCall`（一次调用带进去多少字）/ `resultCharsPerCall`（一次调用拿回多少字）/ `readLinesMed`（读的文件本身有多长）同属「内容体量」一族，相邻放便于对照；它换了分母（`read` 结果条数），所以不与那三个「每次调用」分母的键合并。zh 文案「读文件行数中位」、en 文案 `median file lines`。`0` 是有效观测（读到的都是空文件），只有 `null`（没读到 / 一条 `read` 结果都没有）交给末尾规则。
- **`shellFailRate` —— 命令级失败率（带非 0 退出码的结果 ÷ 带退出码的结果，4 位小数），只进 `/sessions` 响应、不进排序键。** 有观测就发、没观测就是 `null`；铁律与 `toolFailRatio` 同一套：分母为 0 → `null`、有观测但一条非 0 退出码都没有 → **真实的 `0`**、分子大于分母 → `null`（坏数据不猜也不夹取）。
- **25 → 26 三处同改**：Host 的 `SESSION_SORT_KEYS`、`client.js` 的键表与文案映射、`scripts/audit-sort-keys.mjs` 的 `SORT_KEYS`；`docs/APPS.md` 与 `README.md` 里的键数枚举一并从 25 改到 26，并按代码顺序重排 —— `docs-check` 的「排序键数」与紧跟其后的集合比对因此都还绿。
- **两级断言一起钉：`test/logic.mjs` 473 → 478（+5）、`test/apps-host.mjs` 595 → 603（+8）。** 逻辑层钉「形」：三份表 26 键、`readLinesMed` 紧跟 `resultCharsPerCall`、`shellFailRate` 不在键表 / 文案表 / 值格里、`callGapCv` 仍在末位、两个字段照发。Host 层钉「值」：`readLinesMed` 取中位数、`shellFailRate` 的边界（`1/3 = 0.3333`、`0/5 = 0`、分母 0 / 没读到文件 / 分子大于分母一律 `null`）。
- **`check-doc-refs` 的文档引用范围放宽**：文件引用正则从只认全大写改为认 `[\w.-]`，覆盖小写、带点、带数字的文档名。

### Changed

- **① 双口径都过，但只有一个进表 —— 新判据是稳定性。** 同一套命令（window = 生产窗口、full = 全量；**任一 |rho| > 0.8 即驳回**）：

  ```
  readLinesMed    0.4349 / 0.2754   -> 通过并接线
  shellFailRate   0.4330 / 0.2395   -> 共线没超标，但只进响应
  ```

  把每个会话的观测按到达顺序劈成两半、两半各算一个值再求 Spearman：

  ```
  readLinesMed    分半信度 0.6135  （517 个会话）
  shellFailRate   分半信度 0.1011  （620 个会话）   <- 6 倍差距
  ```

  **排序键需要的是「会话的稳定属性」。分半信度 0.10 意味着同一个会话前后两半的失败率几乎无关，按它排出来的顺序基本是噪声。** 这是本版新引入的判据维度：一个指标可以既有区分度、又不与别的键共线，**但仍然不适合做排序键** —— 因为它测的不是会话属性，是事件噪声。

- **② `meta.totalLines` 的语义核实：「文件总行数」，不是「本次读了多少行」。** 这个字段名有两种解释，必须对着数据确认：

  ```
  解释A「文件总行数」      <- 正确
  解释B「本次读了多少行」

  证据：7675 条全部来自 read 工具；
        5678 条 lines < totalLines、0 条 lines > totalLines
        典型例：offset 2860 / lines 120 / totalLines 3226
  ```

  **如果选错，这个指标量的就是「用户每次读多大块」而不是「文件有多大」。** 现在 `readLinesMed` 取的是 `totalLines` 的会话中位数，量的正是后者；`lines` 只在上面这组证据里出现，不参与计算。

- **③ `shellFailRate` 的不重叠性是结构性的，被数据验证了。**

  ```
  30474 条带 exitCode 的 shell 结果里，isError=true 为 0 条
  反过来：51 条 isError=true 的 ops_bash 结果，一条 exitCode 都没有
  ```

  **两套失败信号完全不重叠 —— 不是巧合**：`exitCode` 来自进程退出码，`isError` 来自工具层判定，是两条路。所以它与 `toolFailRatio` 的 rho 只有 0.09 是结构性的，不是采样偶然 —— 两个「失败率」同时存在并不矛盾，它们量的是不同层的失败。

- **④ 全仓 30 处「提取标识符」的正则逐处审完：上一版的假绿是临时脚本的问题，产品一直是对的。** 上一版发现自己的核对脚本用 `/([a-zA-Z]+)/g` 会漏掉带数字的键，于是这一版把全仓所有提取标识符的正则都查了一遍：

  ```
  共 30 处；其中核心 9 处直接抓排序键表
  结论：当前真实数据上 0 处漏数字，全仓 [a-zA-Z] 出现 0 次
  278 用 split(',') 不是标识符正则      -> 数字安全
  436 / 452 / 460 / 468 用 [A-Za-z0-9_] -> 数字安全
  apps-host 的 M4 / M6 另有 length === 26 硬钉
  ```

  **所以那一版的三份表断言是真的有效，不是假绿；缺陷只在我的临时脚本里。** 但这条结论只对「当前这 26 个键名」成立 —— 见「已知限制」第 4 条。

- **⑤ 审计揪出一处真实缺口（已修）：`docs/DETAIL.zh.md` 这类引用从来没被检查过。** `scripts/check-doc-refs.mjs` 里抓文档引用的正则只认全大写文件名：

  ```
  能匹配：docs/APPS.md、docs/ARCHITECTURE.md、docs/SECURITY.md
  匹配不到：docs/DETAIL.zh.md        <- 这个文件真实存在
            任何带数字的文档名
  ```

  **后果**：指向这类文件的引用**永远不会被检查存在性**。把字符类放宽到 `[\w.-]` 之后实测（本段写入之前）：

  ```
  C3 检查的引用数  967 -> 1132 处（多查了 165 处）
  悬空引用         仍是 0
  ```

  **多查 165 处、全部通过** —— 说明放宽是对的，而且这批引用一直是健康的（只是没人看）。

### Verified

- **写本段之前：`node test/logic.mjs` → `PASS extras 478/478`**（473 → 478，+5 条；exit 0）。
- **`node test/apps-host.mjs` → `603 ok`**（595 → 603，+8 条；exit 0）。
- **`node scripts/audit-sort-keys.mjs --self-test` → 18/18**、**`node scripts/check-metric-candidates.mjs --self-test` → 15/15**（exit 0）。
- **`node scripts/docs-check.mjs` → 8 类全 PASS、失败 0 条 / 警告 0 条**；**`node scripts/lint-css-geometry.mjs` → `CSS-GEOMETRY=ok`（0 条警告）**；**`node scripts/pii-scan.mjs` → `PII clean`**（41 个文件 0 条命中）。
- **`node test/fresh.mjs` 31、`node test/examples.mjs` 34 全过。**
- **三份表 26 键逐字同序**：`index.js` 26 / `client.js` 26 / `scripts/audit-sort-keys.mjs` 26，`deepEqual` 为 `true`，`readLinesMed` 在第 13 位、`callGapCv` 仍在末位（用 `/'([\w]+)'/g` 核对，不是 `[a-zA-Z]`）。
- **`node scripts/check-doc-refs.mjs` → C1 / C2 / C3 全绿、悬空引用 0 条**（C3 的 1132 处是本段写入之前的实测；本段自身新增的引用另计，悬空仍是 0）。
- **变异验证（在隔离副本里做，工作区文件未动）**：

  ```
  撤掉 audit 表的 readLinesMed   -> 5 红
  删 zh 文案                     -> 6 红
  shellFailRate 塞进表           -> 14 红（设计上就不该在）
  客户端表缺键                   -> 12 红
  伪造分母 0 -> 0                -> 2 红
  读错层（lines.length）         -> 3~7 红
  ```

- **`npm run changelog:pre-tag` → `PRE-TAG=PASS`**：P1–P3 全过，F1 / F3 按 pre-tag 语义跳过，F4 版本降序成立；P4 只提示不挡 —— 它检查的是 `package.json` 的 1.107.0 段，而顶部已经是 1.108.0，那正是「升 `package.json` + 打 tag」这一步还没做的信号。
- **写入本段之后 `node test/logic.mjs` → `FAIL extras 477/478`、exit 1，红的是 424 这一条**（它真跑 CHANGELOG 闸门的非 pre-tag 模式并要求 exit 0，而 F3 的判据是「顶部版本 == `package.json` 版本 == 最新 tag」）。实测三个值是 `topVersion 1.108.0` / `pkgVersion 1.107.0` / `latestTag v1.107.0` —— **这是发布流程的预期中间态：本版没有为了让 F3 变绿去改 `package.json`，也没有把这一段挪到别处。**

### 已知限制

1. **`shellFailRate` 只进响应、不进排序键** —— 若日后要进表，必须先推翻「分半信度 0.1011」这条证据；
2. **分半信度这个判据是本版新引入的**，它还没有像 rho 那样被机制化成闸门，目前只是一次性计算加写在注释里；
3. **`check-doc-refs` 的放宽只覆盖 `.md`** —— `docs/*.json`、`docs/*.svg` 仍不在检查范围；
4. **审计的「0 处漏数字」是时点事实** —— 若将来某个键名带数字且用了窄字符类正则，仍会漏。

## [1.107.0] - 2026-12-13

**这一版把「流式延迟族」接成第 25 个排序键（24 → 25）：同一条轴的三个切面只收一个，第二个只留响应字段，第三个连字段一起删。** `streamP90Ms` 双口径都过线且最低（0.2434 / 0.4535），进三份表、文案映射与断言；`streamMaxMs` 与它同源但更高（0.4345 / 0.6762），只保留在 `/sessions` 响应里、不进排序键；`dt[0]` 中位数不只不接线，**字段本身也删掉** —— 它不是 TTFT（首个 token 与 `time0` 同一时刻到达），众数 `0` 占 80%，**留一个名不副实的字段比不接线更糟**。同一轮把上一版列出的其余 12 族（约 28 条路径）全量扫完：**2 个候选、10 族排除**，两个候选都还没落地。而本版最值得记的一件事不在产品里：接线完成后我的核对脚本报「24 键、`streamP90Ms` 不在表里」，`grep` 却明明看到那一行 —— **产品一直是对的，错的是我的验证工具**（正则漏掉了名字里带数字的键）。这也意味着此前几轮的「N 键」核对都建立在那条错正则上，只是当时那些键名恰好没有数字，才一直没暴露。

### Added

- **`streamP90Ms` —— 一次流式响应里相邻块间隔（`dt`）的 90 分位（整数毫秒，最近秩：第 ⌈0.9n⌉ 个，不插值），第 24 位，插在 `toolLatencyMedianMs` 之后、`callGapCv` 之前。** 位置按语义挑：`jobDurationMs`（后台任务总时长）/ `stepMedianMs`（一个推理步骤）/ `toolLatencyMedianMs`（工具这一跳）/ `streamP90Ms`（流式增量的尾部）是四层不同粒度的**墙钟耗时**，相邻放便于对照「时间花在哪一层」；`callGapCv` 继续守着 373 号用例的「列表最后一个键」锚点。zh 文案「流式间隔 P90」、en 文案 `stream gap p90`。
- **`streamMaxMs` 保留为响应字段、不进排序键。** 它是同一份 `dt` 原料的最大值，与 `streamP90Ms` 是同一条轴的两端；两个都进表就是自己和自己共线。`/sessions` 里照发（与 `asstCharsPerMsg` 的处理一致：有观测就发，没观测就是 `null`）。
- **24 → 25 三处同改**：Host 的 `SESSION_SORT_KEYS`、`client.js` 的键表与文案映射、`scripts/audit-sort-keys.mjs` 的 `SORT_KEYS`；同一版把 `docs/APPS.md` 与 `README.md` 里的键数枚举对齐到 25（`docs-check` 的「排序键数」那一项跟着过）—— 这条子判据每次接线都要跟着改，漏一次就是文档与实际口径分叉。
- **两级断言一起钉：`test/logic.mjs` 468~473 共 6 条（467 → 473）、`test/apps-host.mjs` M6 系列共 10 条（585 → 595）。** 逻辑层钉「形」：三份表 25 键且 `streamP90Ms` 紧跟 `toolLatencyMedianMs` / 373 的末端锚点与 447 的 `resultCharsPerCall` 锚点都没动 / 双语文案走 395 那把尺子（只描述量、不判好坏）/ 真能排（`0` 参与、`19 < 100` 按数值比、`null` 排末尾）/ 新键不出值格 / 两个字段照发。Host 层钉「值」：`m6-max`（9 个 0 + 一个 250）→ `streamP90Ms === 0` 且 `streamMaxMs === 250`（P90 与最大值是两件事）/ 最近秩不插值 / `0` 是真实观测 / `null` 只留给「没量到、没有带 `dt` 的块、全是哨兵」三支。

### Changed

- **① 流式延迟族：三个同源切面，只取一个。** 仍是同一套命令（window = 生产窗口、full = 全量；**任一 |ρ| > 0.8 即驳回**）：

  ```
  streamP90Ms        0.2434 / 0.4535   -> 通过并接线（最低）
  streamMaxMs        0.4345 / 0.6762   -> 仅留响应字段，不进排序键
  dt[0] 中位数       0.3046 / 0.3791   -> 连字段一起删
  ```

  三个切面的 `rho` 都不高，**但它们互相之间是 −0.43 / 0.31 / −0.38** —— 因为它们是同一条轴的不同切面（间隔分布、最坏一次、块首之后的第一跳），不是三个独立指标。同轴里挑一个，挑的是双口径都最低的那个。

- **② 为什么 `dt[0]` 被彻底删掉，而不只是不接线。** 名字骗人是第一层：它是「块首段之后的第一个间隔」，而 `time0` 与第 0 段内容是**同一时刻**到达，真正的首 token 时刻是 `time0` —— 所以它从来不是 TTFT。第二层是分布：`dt[0]` 的众数 `0` 占 **80%**（窗口口径 46.2%），只有 25~66 种取值，接近恒定值。**留着一个名不副实的字段，比它不进排序键更糟** —— 后来的人会拿它当 TTFT 用。

- **③ `stream` 的真实形状是穷举出来的，不是猜的。**

  ```
  data.stream 元素三种：
    chunk{time}                          797297 个，无 dt
    text-chunks / reasoning-chunks{texts, time0, dt}
    tool-call-chunks{args, time0, dt}
  带 dt 的元素 234203 个 / dt 值 52116625 个
  dt[i] = t[i+1] - t[i]，time0 = t[0]，time0 + Σdt 落在块末（实测对得上）
  ```

  顺带把上一版记的「`dt` 含 -1 哨兵」核实为真：**52116625 个值里只有 7 个，且全量最小负值就是 -1**（没有别的负数），按 `>= 0` 剔除 —— 并且**从分母里剔**，不是只让负数别当最小值（夹具 `[-1, 0×9, 250]` 不过滤会得 250，过滤后是 0）。

- **④ 其余 12 族也扫完了：2 个候选，10 族排除。** 同时把上一版列出的其余 12 族（约 28 条路径）全量扫完（1371 个会话）：

  ```
  ① readLinesMed    读文件体量（meta.totalLines 的会话中位数）
                    79.0% 覆盖 / 734 档 / 众数 <1% / max|rho| 0.37 / 分半信度 0.59
                    关键证据：同 records 300-2000 带内，中位行数 32 <-> 122656（约 3800 倍）
                    而 resultCharsPerCall 只有 1.2k <-> 6.2k  -> 确实不是同一轴

  ② shellFailRate   命令级失败率
                    79.7% 覆盖 / 25 档 / 众数 0 占 45.3% / max|rho| 0.24
                    与 toolFailRatio 的 rho 只有 0.09 —— 结构性不重叠：
                    30474 条 shell 结果里 isError 从未为真
                    但分半信度只有 0.10（既有 toolFailRatio 0.23、userMessageShare -0.11）
  ```

  **10 族的排除理由**：分页 / 搜索面 2、策略常量或派生 3、稀疏（覆盖 < 8%）5、已被消费 1。

- **⑤ 一次「我的验证脚本在骗我」（本版最值得记的）。** 接线完成后，我用一条正则核对三份表，得到「**24 键且 `streamP90Ms` 不在表里**」；但 `grep` 明明显示那一行有它。**两个结果矛盾。** 排查了四轮才找到原因：

  ```
  我的正则：/'([a-zA-Z]+)'/g        <- 漏掉名字带数字的键
  streamP90Ms 里的 90 是数字，所以它整条被跳过      <- 数出 24 个，不是 25 个

  正确正则：/'([\w]+)'/g
  ```

  **这个缺陷影响了我之前几轮的所有「N 键」核对** —— 只是那些键名恰好没有数字，所以没暴露。换成正确正则后：**index 25 / client 25 / audit 25，逐字同序，`streamP90Ms` 在第 24 位**。产品本身一直是对的，错的是验证工具。

### Verified

- **写本段之前：`node test/logic.mjs` → `PASS extras 473/473`**（467 → 473，+6 条；exit 0）。
- **`node test/apps-host.mjs` → `595 ok`**（585 → 595，+10 条；exit 0）。
- **`node scripts/audit-sort-keys.mjs --self-test` → 18/18**、**`node scripts/check-metric-candidates.mjs --self-test` → 15/15**（exit 0）。
- **`node scripts/docs-check.mjs` → 8 类全 PASS、失败 0 条 / 警告 0 条**；**`node scripts/lint-css-geometry.mjs` → `CSS-GEOMETRY=ok`（0 条警告）**；**`node scripts/pii-scan.mjs` → `PII clean`**（41 个文件 0 条命中）。
- **`node test/fresh.mjs` 31、`node test/examples.mjs` 34 全过。**
- **三份表 25 键逐字同序**：`index.js` 25 / `client.js` 25 / `scripts/audit-sort-keys.mjs` 25，三份键序列 `deepEqual` 为 `true`，`streamP90Ms` 在第 24 位、`callGapCv` 仍在末位（用修正后的正则核对）。
- **变异验证（在隔离副本里做，工作区文件未动）**：

  ```
  client 键改名        -> 278/436 红
  client 挪序          -> 278/436/468/469 红
  删文案映射           -> 279/448/470 红
  哨兵 -1 不过滤       -> M6-5b 红（p90 变成 250）
  铁律伪造 0           -> M6-7 红
  host 挪序            -> logic 468 + apps-host M4-19/M5-9/M6-9 红
  ```

- **`npm run changelog:pre-tag` → `PRE-TAG=PASS`**：P1–P3 全过（`package.json` 的 1.106.0 段存在、小节齐、正文够长），F1 / F3 按 pre-tag 语义跳过，F4 版本降序成立；唯一提示是「pre-tag 该段不是 CHANGELOG 里最新的一段」—— 而 `topVersion` 已经是 1.107.0，**那正是「升 `package.json` + 打 tag」这一步还没做的信号**，不是缺段。
- **写入本段之后 `node test/logic.mjs` 会红一条**（F3 那条：它真跑 CHANGELOG 闸门的非 pre-tag 模式并要求 exit 0，而判据是「顶部版本 == `package.json` 版本 == 最新 tag」）。实测三个值是 `topVersion 1.107.0` / `pkgVersion 1.106.0` / `latestTag v1.106.0` —— **这是发布流程的预期中间态：本版没有为了让 F3 变绿去改 `package.json`，也没有把这一段挪到别处。**

### 已知限制

1. **`readLinesMed` 与 `shellFailRate` 都还没落地** —— 已证明有区分度（前者在同 records 带内跨度约 3800 倍，后者与 `toolFailRatio` 的 rho 只有 0.09），但双口径 rho 判定还没做。
2. **`shellFailRate` 的分半信度只有 0.10** —— 它是「事件率」而非「会话稳定属性」，是否适合做排序键需要单独判断，不能因为覆盖率高就接。
3. **`streamMaxMs` 只进了响应、不进排序键** —— 与 `streamP90Ms` 同源，两者只收一个；想知道「最坏一次停顿多长」的人只能读字段，不能排序。
4. **window 口径的 rho 会随 8 秒解压预算抖动**（同一张表两次跑，`streamP90Ms` 是 0.2434 / 0.2632）—— 记下来的数字是某一次跑的值，不是常量；判定用的是「远低于 0.8」，不是小数点后四位。

## [1.106.0] - 2026-12-13

**这一版把最后两个候选接完（22 → 24），并且第一次正面回答「收手判据」—— 结论是它不成立：字段空间没有被穷尽。** 两个候选在双口径下都过线，但真正值得记的不是「下拉框多了两行」，而是**两个口径判断**：`reasoningShare` 取「有 reasoning 块」还是「非空 reasoning 文本」，众数差约 **24 倍**（43.3% vs 1.8%）—— 选错就等于把一个恒定值当成指标；`toolLatencyMedianMs` 的 call / result 配对取 `callId`，而不是 `(turn, step)`、也不是 `seq` 相邻 —— 本语料上三种配法连中位数都一样，但只有身份配对在交错、乱序时仍然正确。收手判据那一边换了方法：不再是「先想一个候选 → 去测」，而是**从数据出发做穷尽性清点**（1368 个会话文件 / 3462MB / 45 种事件类型 / 2437 条字段路径 / 966173 条事件），于是发现了此前**从未被量化**的「流式延迟族」—— 与现有键的 |ρ| ≤ 0.07，是完全独立的轴。另有一笔旧账：`docs/APPS.md` 与 `README.md` 里的键数还停在 22，本版改齐 —— 这是「文档枚举 vs 代码」那条集合比对子判据第 3 次真的抓到东西。

### Added

- **`toolLatencyMedianMs` —— 一次工具调用的典型等待时间（毫秒中位数；偶数个配对取中间两值的平均，所以可能出现 `150.5` 这种值），第 23 个键，插在 `stepMedianMs` 之后、`callGapCv` 之前。** 位置按语义挑：`jobDurationMs`（后台任务总时长）/ `stepMedianMs`（一个推理步骤）/ `toolLatencyMedianMs`（工具这一跳）是三个不同粒度的**墙钟耗时**，相邻放便于对照「时间花在哪一层」；`callGapCv` 继续守着 373 号用例的「列表最后一个键」锚点。zh 文案「工具延迟中位数」、en 文案 `median tool latency`。
- **`reasoningShare` —— 带非空 reasoning 文本的助手消息 ÷ 助手消息条数（4 位小数，取值 `[0,1]`），第 17 个键，插在 `streamElsPerMsg` 之后、`callsPerTurn` 之前。** 它和 `streamElsPerMsg` **共用同一个分母**（assistant/message 条数）—— 一个问「一条消息被切成几块」、一个问「多少条消息真的带推理正文」，是同一个单位的两个面，所以紧挨着排；4 位小数与 `userMessageShare` 同一档。zh 文案「推理正文占比」、en 文案 `Reasoning text share`。
- **22 → 24 键三处同改**：Host 的 `SESSION_SORT_KEYS`、`client.js` 的键表与文案映射、`scripts/audit-sort-keys.mjs` 的 `SORT_KEYS`，再补齐两个键的双语文案 —— 缺一处就是「Host 能排、下拉框不给入口」或手抄表漂移。
- **两级断言一起钉：`test/logic.mjs` 460~467 共 8 条（459 → 467）、`test/apps-host.mjs` M5-1~M5-9 共 9 条（576 → 585）。** 逻辑层钉「形」：三份表 24 键且两个新键齐备（含顺序）/ 位置逐格相邻 / 双语文案走 395 那把尺子（只描述量、不判好坏）/ 两个键真能排（`0` 是有效观测、`null` 排末尾、`.5` 按数值比）/ 新键不出值格 / 两个字段仍照发进 `/sessions` 响应。Host 层新增 `sessions-metric5` 夹具钉「值」：偶数配对取平均（`[120, 90]` → `105`，不取整）/ callId 配对（交错调用 + 乱序结果 + 孤儿结果 → `1000`，按「下一条结果」配会得到 `1150`）/ 负延迟剔除而不夹成 0（`-1000` 与 `300` → `300`）/ 真实 `0` 不是 `null` / 分母为 0、没读到文件、分子大于分母这三支铁律。

### Changed

- **① 最后两个候选，双口径都过。** 仍是同一套命令（window = 生产窗口 200 个会话、full = 全量；**任一 |ρ| > 0.8 即驳回**）：

  ```
  toolLatencyMedianMs   0.7305 / 0.5984   通过 -> 接线
  reasoningShare        0.3527 / 0.3834   通过 -> 接线
  ```

  两个都远低于 0.8，但 `toolLatencyMedianMs` 的窗口口径那个 0.7305 只建立在 **44 对**样本上 —— 见「已知限制」第 1 条。

- **② `reasoningShare` 的口径选择（这一版最值得记的判断）：两个口径量的是两件事。**

  ```
  口径A「有 reasoning 块」      众数 1.0 占 43.3%，p25 0.9655 / p50 0.9863，269 种取值
                                量的其实是「有没有开这个开关」，接近恒定值

  口径B「非空 reasoning 文本」  众数 0.8 只占 1.8%，p25 0.7125 / p50 0.8052，606 种取值
                                量的才是「用了多少」

  证据：114911 个 reasoning 块里 41221 个的 text 是空串（35.9%）—— 流式占位块
  ```

  **两个口径的众数差约 24 倍（43.3% vs 1.8%）：选错就等于把一个恒定值当成指标。** 第三个候选「reasoning 字数 ÷ 正文字数」更差 —— 中位数 0.9652、p25 0.9415，比 A 还集中（reasoning 正文通常是 text 的几十倍，比值被压进一窄条），不采纳。铁律一并钉在纯函数上：分子只数**非空文本**；`messageCount === 0` → `null`（分母为 0）；有消息、但一条非空 reasoning 都没有 → **`0`**（真实观测）；分子大于分母 → `null`（坏数据，不猜也不夹取）。

- **③ 配对方式也做了论证：三种配法在这份语料上等价，但只有身份配对在数据变乱时成立。**

  ```
  callId 身份配对 / (turn, step) / seq 相邻
  本机全量（1366 个会话 / 129006 个 call / 129636 个 result）
  三种都配到 129003 对、逐会话中位数完全相同

  result 乱序回来时，(turn, step) 与 seq 相邻会把两次延迟互换
  -> 选 callId：不是因为它在这里数字更好看，是因为它在交错或乱序时仍然正确
  ```

  夹具 M5-5 就是拿这个咬住它的：交错调用 + 乱序结果 + 孤儿结果 → 按 callId 配得 `1000`，按「下一条结果」配会得 `1150`。另一个边界是负耗时：`result.time` 早于 `call.time`（时钟回拨 / 写坏）不参与中位数，也不夹成 `0`（`0` 是「真的很快」），全是负耗时 → `null`。

- **④ 收手判据：不成立，字段空间没穷尽。** 前面几轮的找法都是「先想一个候选 → 去测」；这一版**换了方法：从数据出发做穷尽性清点**。

  ```
  全量 1368 个会话文件 / 3462MB / 45 种事件类型 / 2437 条字段路径 / 966173 条事件
  其中 143 条是数字类型字段（89 条会变）
  清点后仍有 14 族约 28 条路径【从未被量化】
  ```

  **从中发现了一个全新的轴：流式延迟族。**

  ```
  streamP90Ms           97.6% 覆盖 / 26 桶 / 众数 39.8%
  streamMaxMs           97.8% / 729 取值 / 0.67%
  ttftMedianMs          97.3% / 24 / 46.6%
  omitRatio             11.4% / 56 / 42.3%
  retryDelayMedianMs    22.0% / 92 / 5.0%

  与现有键的 |ρ| ≤ 0.07 —— 完全独立的轴
  ```

  **前三个同源**（都来自 `stream[].dt` 与 `time0`），是同一个轴的不同切面，**只能取一个** —— 三个都接等于把同一份排序抄三遍。被排除的也都有理由，不是「看一眼觉得不行」：

  ```
  恒定 / 配置：  contextWindow 99.3%@1048576、maxRetries 77.1%@4、surfaceSpan 100%@1
  众数太集中：   streamGapMedian 94.3%@0、stallShare 98.4%@0、attCount 92.8%@0
  太稀疏：       shadow* 2.7%、goal 2.2%、statusCode 4.0%、attachment.bytes 7.2%
  重复：         blocksPerMsg |ρ|=0.90 vs streamElsPerMsg、usageInPerMsg 0.87 vs tokenInputPerEvent
  同轴更细：     exitCode / nonzeroExitShare 属 toolFailRatio 那条失败轴
  ```

- **⑤ 顺带修正一句写过时的文档。** `docs/APPS.md` 与 `README.md` 里的键数 22 → 24，并把枚举按代码顺序对齐（`reasoningShare` 在 `streamElsPerMsg` 之后、`toolLatencyMedianMs` 在 `stepMedianMs` 之后）。**这是「集合比对」子判据第 3 次真的抓到东西**：它精确指出文档枚举里缺 `reasoningShare` / `toolLatencyMedianMs` 两个键 —— 换顺序它不报，缺一个就报。

### Verified

- **写本段之前：`node test/logic.mjs` → `PASS extras 467/467`**（459 → 467，+8 条；exit 0）。
- **`node test/apps-host.mjs` → `585 ok`**（576 → 585，+9 条；exit 0）。
- **`node scripts/audit-sort-keys.mjs --self-test` → 18/18**、**`node scripts/check-metric-candidates.mjs --self-test` → 15/15**。
- **`node scripts/docs-check.mjs` → 8 类全 PASS、失败 0 条 / 警告 0 条**；**`node scripts/lint-css-geometry.mjs` → `CSS-GEOMETRY=ok`（0 条警告）**；**`node scripts/pii-scan.mjs` → `PII clean`**。
- **`node test/fresh.mjs` 31、`node test/examples.mjs` 34 全过。**
- **三份表 24 键逐字同序**：`index.js` 24 / `client.js` 24 / `scripts/audit-sort-keys.mjs` 24，`deepEqual` 为 `true`（436 / 460 钉住）。
- **变异验证（在隔离副本里做，工作区文件未动）**：

  ```
  客户端表漏键                -> 12 红
  删文案                      -> 14 红
  配对按到达顺序（而非 callId）-> 3 红
  铁律伪造 0                  -> 2 红
  reasoning 口径回退到 A       -> 3 红
  audit 表漏键                -> 9 红
  ```

- **`npm run changelog:pre-tag` → `PRE-TAG=PASS`**：P1–P3 全过，F1 / F3 按 pre-tag 语义跳过，F4 版本降序成立；`P4` 只提示不挡 —— `package.json` 还停在 1.105.0，所以它检查的是 1.105.0 而顶部已是 1.106.0，那正是「升 `package.json`」这一步还没做的信号。
- **写入本段之后 `node test/logic.mjs` 会红一条**（424：它真跑 CHANGELOG 闸门的非 pre-tag 模式并要求 exit 0，而 F3 的判据是「顶部版本 == `package.json` 版本 == 最新 tag」）。实测三个值是 `topVersion 1.106.0` / `pkgVersion 1.105.0` / `latestTag v1.105.0` —— **这是发布流程的预期中间态：本版没有为了让 F3 变绿去改 `package.json`，也没有把这一段挪到别处。**

### 已知限制

1. **`toolLatencyMedianMs` 的窗口口径 |ρ| = 0.7305，只有 44 对样本，距 0.8 只剩 6.95pp** —— 已在代码注释里记「随语料增长可能越线，届时按共线撤掉」，不是把阈值调高；全量口径 0.5984（1332 对）才是有统计意义的那一个。
2. **流式延迟族只做到「证明有区分度」，还没做双口径 |ρ| 判定** —— 它和现有 24 个键独立（≤ 0.07）是实测的，但「接哪个、与谁共线」要等工作区那套双口径复核，那是下一版的事。
3. **`omitRatio` 只有 11.4% 的会话有值**，其余 89% 是 `null`；口径（是否值得为它定 `null` 语义、还是直接当不可测丢掉）待定，所以本版没接。
4. **字段清点用的是 966173 条事件的快照** —— 语料在实时增长，文里那些覆盖比例与取值数会漂；「143 条数字字段 / 14 族 28 条未量化路径」是那个时点的结论，不是永久事实。

## [1.105.0] - 2026-12-13

**上一版把「双口径」从一条已知限制变成了一道机制（`--lens window|full|both`，任一 |rho| > 0.8 即判 `collinear`），这一版是它第一次真用 —— 结果当场淘汰了一半候选。** 4 个候选里只有 2 个过线，被驳回的两个在窗口与全量上都达 **0.9173 / 0.8950**，而它们彼此就是同一个轴的两种说法：**「一条助手消息有多长」与「它产出了多少 token」在真实语料上几乎同序**。只跑单口径的话，这 4 个大概率会被一起接进去，下拉框里多出来的两行看起来能排，实际是同一份列表。**同一轮还拿双口径回头重审了已发布的 20 个键：判定翻转 0 个** —— 5 个共线键在两个口径下都 > 0.8。但也正是这次重审查出机制只做了一半：`--lens both` 只合并了 `collinear`，`redundant` / `summary` 仍只按窗口口径算，于是「只是口径不同」被当成两个口径的共识。修法是 `redundant` 按逐条判据合并、语义取「更松」。另有一笔 brief 设计缺陷值得记：接线会让一条断言必红，而那一条钉的是**临时决定**，不是产品不变量。

### Added

- **`argsCharsPerCall` —— 每次工具调用的参数平均字符数（整数），第 10 个键，插在 `callDensityTrend` 之后。** 位置按语义挑，不是追加：它与 `eventsPerCall` / `resultCharsPerCall` **共用同一个分母**（工具调用条数），中间隔一个键就等于把同一族拆到两处。zh 文案「每次参数字数」、en 文案 `Arg chars per call`。
- **`streamElsPerMsg` —— 每条助手消息的流式元素个数（2 位小数），第 16 个键，插在 `userMessageShare` 之后、`callsPerTurn` 之前。** 分母是**助手消息条数**，与 `callsPerTurn` 的回合数不是一回事，所以紧挨着它排。zh 文案「每条流式元素」、en 文案 `Stream elements/msg`；`callGapCv` 仍是最后一个键（既有断言 373 的末端锚点，不动）。
- **20 → 22 键三处同改**：Host 的 `SESSION_SORT_KEYS`、`client.js` 的键表与文案映射、`scripts/audit-sort-keys.mjs` 的 `SORT_KEYS`，再加 12 条中英文案 —— 这是「加一个排序键」在这个仓库的全部成本，缺一处就是「Host 能排、下拉框不给入口」或手抄表漂移。
- **`test/logic.mjs` 新增 452~459 共 8 条断言（451 → 459）**：三份表 22 键齐备且被驳回的两个一份都没有 / 位置锚点 / 双语文案与 395 那把尺子 / `argsCharsPerCall` 真能排（`0` 参与、`null` 排末尾）/ `streamElsPerMsg` 按数值比较 / 文案只描述量不判好坏 / 新键在行上不出值格 / 被驳回的两个字段仍照发。

### Changed

- **① 4 个候选，双口径淘汰 2 个。** 接线前先把它们临时放进 `SORT_KEYS`，跑 `node scripts/audit-sort-keys.mjs --lens both --skip-overlap`（window = 生产窗口 200 个会话、full = 全量；**任一 |rho| > 0.8 即驳回**）：

  ```
  argsCharsPerCall     0.7384 / 0.6637   通过 -> 接线
  streamElsPerMsg      0.3952 / 0.4686   通过 -> 接线
  asstCharsPerMsg      0.9173 / 0.8950   驳回（与 outputTokensPerMsg 共线）
  outputTokensPerMsg   0.9173 / 0.8950   驳回（同上，两者互撞）
  ```

  **如果只有单口径，这 4 个大概率会全接进去** —— 而其中两个说的是同一件事。被驳回的两个**不是被删掉**：它们仍照常在 `/sessions` 响应里发出（459 钉住这一点），只是不进排序键（452 钉住三份表里都没有）。

- **② 拿双口径回头重审已发布的 20 个键：判定翻转 0 个。**

  ```
  5 个共线键（burn / records / toolCalls / callsPerTurn / bytes）在两个口径下都 > 0.8
  其中 4 个连「与谁共线」都相同
  toolCalls 会换人：窗口最相关是 callsPerTurn(0.9398)，全量是 burn(0.9585)
  -> 判定稳，解释变量不总稳：引用「和谁共线」时请带上口径
  ```

- **③ 重审顺带查出「机制只做了一半」，一并修掉。**

  ```
  --lens both 只并了 collinear；redundant / summary 仍只按 window 口径算

  full 单独跑会换掉 redundant 的第 6 位：
    toolEvenness  window low-coverage(覆盖 20.5%) ->  full ok(61.7%)
    llmRetries    window sparse                  ->  full scale-collapse(count(M+1)=77, 比值 0.0724)
  ```

  **修法：`redundant` 改成逐条判据合并，语义取「更松」** —— 共线类判据任一成立即算（与 `collinear` 同一条），覆盖 / 刻度类判据要两个口径都成立。理由有实测支撑：

  ```
  toolEvenness 的窗口覆盖率被 8 秒解压预算压低（partial 的会话字段全是 null）
               -> 20.5% vs 61.7% 是「没量完」，不是「键不可测」
  llmRetries 的 count(M+1)/count(M) >= 0.05 在整数计数键上会误报 scale-collapse
               -> 它本来就只有整数刻度，窗口口径判 sparse（真实低频）
  redundant 是「删键建议」-> 假阳性的代价高于假阴性
  ```

  **合并结果：`redundant` = 5（全部只因为共线）。** 只在一个口径上成立的结论不进 `redundant`，进 `redundantOneSided`（带口径、判据、两边覆盖率）并单独打印一行 —— 单看窗口是 6 个（多 `toolEvenness`）、单看全量也是 6 个（多 `llmRetries`）：**两个口径「多出来的那一个」互相抵消，这正是以前看不见的事。**

- **④ 一处 brief 设计缺陷（值得记）：一条断言钉的是临时决定，不是产品不变量。** 接线会让 `test/apps-host.mjs` 的 M4-19 必红，因为它钉的是上一版的决定：

  ```
  M4-19 钉的是「本版不加排序键：SESSION_SORT_KEYS 仍是 20 个，且 4 个候选都不在表里」
  ```

  **决定变了，断言就该跟着变**，不该为了让它绿而迁就旧决定。改成**更强**的版本：22 键 + `argsCharsPerCall` 紧跟 `callDensityTrend` + `streamElsPerMsg` 紧跟 `userMessageShare` + `callGapCv` 仍在末端 + 被驳回的两个不在表里。**断言总数仍是 576 —— 不是靠放宽变绿的。**

- **⑤ 文档同步三处**，都是那次重审的实测结论：`docs/APPS.md` 补了（a）共线判定在两口径都稳、翻转 0 个；（b）`--lens both` 的合并规则（共线任一成立；覆盖与刻度要两口径都成立）；（c）`count(M+1)/count(M) >= 0.05` 对整数计数键会误报 `scale-collapse`。同页的 20 → 22 与 `README.md` 的键数一并改齐。

- **⑥ 默认行为一个字节都不变。** 不加 `--lens` 时 `--self-test` 输出与上一版逐字节相同；默认 `--json` 的字段集与 `criteria` 全等 —— 新字段（`lensLines` / `redundantCriteria` / `redundantOneSided` / 每行 `lensVerdicts`）只在 `--lens both` 分支里出现。

### Verified

- **写本段之前的那一次：`node test/logic.mjs` → `PASS extras 459/459`**（451 → 459，+8 条；exit 0）。
- **`node test/apps-host.mjs` → 576 ok**（条数不变，M4-19 换成更强的版本；exit 0）。
- **`node scripts/audit-sort-keys.mjs --self-test` → 18/18**、**`node scripts/check-metric-candidates.mjs --self-test` → 15/15**（新增的 `--lens` 合并与 `redundantOneSided` 都带自测）。
- **`node scripts/docs-check.mjs` → 8 类全 PASS、失败 0 条 / 警告 0 条**；**`node scripts/lint-css-geometry.mjs` → `CSS-GEOMETRY=ok`（0 条警告）**；**`node scripts/pii-scan.mjs` → `PII clean`**。
- **`node test/fresh.mjs` 31、`node test/examples.mjs` 34 全过。**
- **三份表 22 键逐字同序**：`index.js` 22 / `client.js` 22 / `scripts/audit-sort-keys.mjs` 22，`deepEqual` 为 `true`（446 / 452 钉住）。
- **变异验证（在隔离副本里做，工作区文件未动）**：

  ```
  三份表不一致      -> 5 红（278 / 436 / 446 / 447 / 453）
  删 zh 文案        -> 7 红
  null 折 0         -> 14 红
  M4-19 回退 20     -> 1 红
  键位置换序        -> 1 红
  ```

- **`npm run changelog:pre-tag` → `PRE-TAG=PASS`**：P1–P3 全过，F1 / F3 按 pre-tag 语义跳过，F4 版本降序成立；`P4` 只提示不挡 —— `package.json` 还停在 1.104.0，所以它检查的是 1.104.0 而顶部已是 1.105.0，那正是「升 `package.json`」这一步还没做的信号。
- **写入本段之后，`node test/logic.mjs` → `FAIL extras 458/459`、exit 1，红的是 424 这一条**（它真跑 CHANGELOG 闸门并要求 exit 0，而闸门的 F3 判据是「顶部版本 == `package.json` 版本 == 最新 tag」）。实测三个值是 `topVersion 1.105.0` / `pkgVersion 1.104.0` / `latestTag v1.104.0` —— **这是发布流程的预期中间态：本版没有为了让 F3 变绿去改 `package.json`，也没有把这一段挪到别处。**

### 已知限制

1. **`null 折 0` 的变异只改一支不红** —— 另一支仍会把 `null` 推到末尾，属结构性兜底；想让单支改动也红，需要额外断言。
2. **`asstCharsPerMsg` / `outputTokensPerMsg` 被驳回，但代码里仍算着** —— 它们照常进 `/sessions` 响应（459 有断言覆盖），只是不在排序键里；「被驳回」不等于「数据没了」。
3. **`redundant` 合并取「更松」是有代价的** —— 可能漏掉「只在全量口径上退化」的键，所以额外打印了 `redundantOneSided` 供人看：结论仍然要看那一行，不能只看 `redundant` 的数字。
4. **双口径的全量口径仍需 60 秒左右**，不进每次 CI；它只在评估新维度时跑。

## [1.104.0] - 2026-12-13

**这一版做两件事：把上一版留下的「已知可落地」4 个候选落地，以及把「双口径」从一条已知限制变成一道机制。** 前者是常规活，后者才是重点 —— **「与已发布键的最高 |rho| > 0.8 即驳回」这条判据取决于「你数了谁」**，v1.102 与 v1.103 各在一个方向上出过假阴性（一次「全量通过、窗口翻脸」，一次「窗口通过、全量翻脸」），而这条此前**只写在已知限制里，没有任何机制保证下次会把两个口径都算一遍**。本版把强制点放在**判定入口**而不是测量入口：`scripts/check-metric-candidates.mjs` 拿到单口径输入直接 `exit 2`，一个 PASS / REJECT 都不打印。另外，核实字段假设时**第 4 次被字段名打脸**（`data.arguments` / `data.message.content[]` / `data.usage.outputTokens` / `data.stream`），四条都是「先穷举再写代码」才发现的，不是靠记性。

### Added

- **4 个新维度只算值、进 `/sessions` 响应，不进 `SESSION_SORT_KEYS`**（与上一版同样的两段式：加排序键要同时改 3 份手抄表 + 12 条中英文案，是独立的一步）：

  ```
  argsCharsPerCall     每次工具调用的参数平均字符数（整数）
  asstCharsPerMsg      每条助手消息的平均正文长度（整数，含 reasoning 块）
  outputTokensPerMsg   每条助手消息的平均输出 token 数（整数）
  streamElsPerMsg      每条助手消息的流式元素个数（2 位小数）
  ```

- **核实阶段纠正了 4 处字段假设** —— 这是这个仓库第 4 次被字段名打脸；每一条读错都会让指标静默变成 `0` 或 `null`（而表面看上去「算完了」）：

  ```
  ① tool/call 的参数在 data.arguments（3307/3307 全命中）
     data.argsRaw / data.args / data.input 各 0 次

  ② assistant/message 的正文在 data.message.content[]，块型三类：
     text 470 / reasoning 2964 / tool-call 3307
     -> reasoning 的 text 必须算进正文，tool-call 块不算（它的 arguments 已归 ①）
     -> 原先按「三种块都算」写，实测 reasoning 占绝大多数 —— 这一条是被数据推翻的

  ③ usage 在 data.usage.outputTokens（3070/3070），不在 data.message.usage 下
  ④ stream 是 data.stream **数组的元素个数**（5~20 个/条），不是字符串长度
  ```

- **铁律执行：算不出来给 `null`，不伪造 `0`。** 四处属于「不可知」：`readFiles=0`（一条文件都没读到）/ 分母为 0（一条 `tool/call` 或 `assistant/message` 都没有）/ `usageHits=0`（有消息但一条 `usage` 都没有）/ `streamHits=0`（有消息但一条 `stream` 都没有）。反过来，**有数据算出来的真 0 保持 `0`** —— 参数全是空串、正文全空、`outputTokens` 全 0、`stream` 是空数组，都是有效观测，不是「算不出来」。

- **8 个变异各红 1~6 条断言**（`test/apps-host.mjs` +19 条，557 → 576）：

  ```
  参数读错字段（data.input）          -> 4 红
  漏算 reasoning 块                  -> 2 红
  usage 读错层（data.message.usage） -> 6 红
  stream 读成字符串长度              -> 6 红
  铁律伪造 0（三处分别）              -> 2 / 3 / 3 红
  streamElsPerMsg 少 2 位小数         -> 1 红
  ```

### Changed

- **① 要修的是判据本身：同一个口径问题，两个方向都栽过。**

  ```
  v1.102  某指标      全量 0.724（通过）/ 200 窗口 0.839（翻脸）
          -> 只看全量，会放走已在生产窗口里共线的候选

  v1.103  stepP90Ms   200 窗口 0.6726（通过）/ 全量 0.8066（翻脸）
          -> 只看窗口，会放走全量上已共线的候选
  ```

- **② 先实测「取最保守会不会误杀」，再动刀。** 全量 1360 会话上把 20 个键按两个口径各算一遍：

  ```
  BOTH-PASS 12 / FAIL-BOTH 7 / WIN-ONLY 1（llmRetries）/ FULL-ONLY 0
  ```

  **20 个键里 12 个在两个口径上都 < 0.8，取「任一超标即驳回」不会误杀。** 翻脸只有 `llmRetries` 那一对（~`compactions` / ~`pressure`，0.289 → 0.821），而它本来就因 scale-collapse / sparse 不合格 —— 规则取最保守，代价为零。

- **③ 一个关键反证，否掉了「加第三口径」的方案。** 第三口径（「全量里按 burn 取前 200」）把 `callsPerTurn` 从 0.9389 / 0.8860 拉到 **0.4922**，于是判 ok：

  ```
  同一候选 callsPerTurn：window 0.9389 / full 0.8860 / 「全量前 200」0.4922
  ```

  等于**洗白一个已经共线的键**。**结论不是「样本量不够」，而是「选择规则比样本量更 dominant」** —— 第三口径能给出干净的 rho，但它数的是「最重的前 200 个会话」，既不是生产窗口也不是全量。多口径的价值在「多个视角互相兜底」，不在「挑一个能通过的」。

- **④ 三处改动，全部保持默认行为不变。** 强制点落在判定入口，测量入口保持可只跑一个口径：

  ```
  index.js                            加 GITTREE_SESSIONS_LIMIT / GITTREE_SESSIONS_BUDGET_MS
                                      缺省仍 200 / 8s；读数函数**每次调用读环境**（不是模块常量），
                                      同一进程内能切口径
                                      三个夹子（扫盘 limit / 返回 maxLimit / 8s 预算）都要抬，
                                      只抬一个会退化成同一个残缺窗口 —— 实测过，没用

  scripts/audit-sort-keys.mjs         加 --lens window|full|both
                                      双口径合并规则 = 任一 max|rho| > 0.8 即判 collinear
                                      逐口径打印 rho 与 n；JSON 只在双口径下带 lensRho
                                      【默认输出逐字节不变】

  scripts/check-metric-candidates.mjs 输入必须含 >= 2 个口径
                                      单口径 -> exit 2，【不给任何 PASS / REJECT 结论】
                                      任一口径驳回 -> REJECT 并标出是哪个口径（[window] / [full] 前缀）
  ```

  **第二条是「测量」，第三条才是唯一真正能强制的地方** —— 它是判定入口。缺一个口径的候选按 `INSUFFICIENT` 处理并整份 `exit 2`（`exit 2` 优先于 `exit 1`：输入不齐时，有结论的那几条也不该被当成一份可用的判定）；双口径下 G2 的 `SKIP` 也不再按通过读 —— 「没查冗余」正是这条判据的全部意义，少给一份参照值不能换通过。

- **⑤ 变异验证（前两个用 `sha256` 还原，工作区文件未动）**：

  ```
  删掉 env 设置           -> 全量口径塌回 200（0 样本差异）
  lenses.slice(0,1)       -> 全量驳回消失（exit 0 而非 1）
  SESSIONS_LIMIT=3        -> scanned=3
  SESSIONS_BUDGET_MS=1    -> scanned=0 + partial
  ```

- **⑥ 双口径实跑**：`--lens both --skip-overlap` → 60.8s：

  ```
  window 200（scanned 176，partial）/ full 1361（scanned 1361）
  20 键：ok 10 / collinear 5 / sparse 4 / low-coverage 1
  llmRetries    window 0.8211 / full 0.5462  -> 判 sparse（本来就不合格）
  callsPerTurn  window 0.9389 / full 0.8860  -> 两口径都 > 0.8，正确判共线
  ```

### Verified

- **`node test/apps-host.mjs` → 576 ok**（557 → 576，+19 条断言；exit 0）。
- **`node test/logic.mjs` → `PASS extras 451/451`**（本段写入之前；本版没动 `test/logic.mjs`）。
- **`node scripts/audit-sort-keys.mjs --self-test` 18/18、`node scripts/check-metric-candidates.mjs --self-test` 15/15**（新增的 `--lens` 与双口径判定都带自测）。
- **`node scripts/docs-check.mjs` → 8 类全 PASS、失败 0 条 / 警告 0 条**；**`node scripts/lint-css-geometry.mjs` → `CSS-GEOMETRY=ok`（0 条警告）**；**`node scripts/pii-scan.mjs` → `PII clean`**。
- **`node test/fresh.mjs` 31、`node test/examples.mjs` 34 全过。**
- **默认行为逐字节不变**：不加 `--lens` 时表格与 `--json` 输出与历史一致，默认 `--json` 里没有 `lensRho` 字段，分布与历次普查数字可比。
- **`npm run changelog:pre-tag` → `PRE-TAG=PASS`**：P1–P3 全过；F1 / F3 按 pre-tag 语义跳过（tag 还没打），F4 版本降序成立。`P4` 只提示不挡：`package.json` 还停在上一版，所以它检查的是 1.103.0，而顶部已是 1.104.0 —— 那正是「升 `package.json`」这一发布步骤还没做的信号。
- **写入本段之后，`node test/logic.mjs` → `FAIL extras 450/451`、exit 1，红的是 424 这一条**（它真跑 CHANGELOG 闸门并要求 exit 0，而闸门的 F3 判据是「顶部版本 == `package.json` 版本 == 最新 tag」）。实测三个值是 `topVersion 1.104.0` / `pkgVersion 1.103.0` / `latestTag v1.103.0` —— **这是发布流程的预期中间态：本版没有为了让 F3 变绿去改 `package.json`，也没有把这一段挪到别处。**

### 已知限制

1. **4 个新维度仍没进排序键** —— 与上一版同样的两段式，加排序键要同时改 3 份手抄表 + 12 条中英文案；它们现在只是「已落地算值」，不是「已可选排序」。
2. **`check-metric-candidates` 的输入形状变了**（现在必须带 `lenses` + 每口径 `values`，参照值放进 `lenses.<口径>.publishedValues`）—— 已有调用方的 fixture 必须迁移，否则会 `exit 2`；老的单口径形状仍能**解析**，但只用来打印一份明确的拒绝。
3. **窗口口径的 n 随机器负载浮动**（实测 176 / 182 / 185），`partial` 标记也随之出现；临界键（`userMessageShare` 0.775~0.788，距 0.8 仅 1.2~2.5pp）会跨天抖动，同一个键今天判 ok、明天可能判 collinear。
4. **全量口径慢**（单次 60.8s，不含 overlap 判据），不适合放进每次 CI；它只在评估新维度时跑。

## [1.103.0] - 2026-12-13

**上一版落地的两个维度只算了值、进了 `/sessions` 响应，故意没加进排序键 —— 这一版把它们接通，18 → 20 键。** 加键本身不难，难的是它要同时动 3 份手抄表、12 条中英文案、3 条把「18 个键」写死在断言里的注释；而这一版真正值得记的不是加了键，是**一次放行被数据推翻**：`stepP90Ms` 在 200 会话口径上 |ρ| = **0.6726**（通过），按全量算是 **0.8066**，已经越过 0.8 共线线。**「ρ 取决于你数了谁」第二次印证，而且方向与上一版相反** —— 上一版是「全量通过、窗口翻脸」，这次是「窗口通过、全量翻脸」，**所以两个口径都必须看，不能只信一个**。

### Added

- **`resultCharsPerCall` —— 每次工具调用平均返回多少字符，插在 `eventsPerCall` 之后。** 位置不是简单追加：两者**共用同一个分母**（工具调用条数），中间隔一个键就等于把同一族拆到两处。zh 文案「每次返回字数」、en 文案 `result chars per call` —— **中文必须短**，下拉框有宽度上限，v1.77.0 踩过 144px 的坑。
- **`stepMedianMs` —— 一个推理步骤的耗时中位数（毫秒），插在 `jobDurationMs` 之后。** 按「同属墙钟耗时这一族」归位；zh 文案「步骤耗时中位数」、en 文案 `median step time`。
- **`callGapCv` 仍在末端。** 既有断言 373 拿它当现场锚点：两个新键一个插在 `eventsPerCall` 之后、一个插在 `jobDurationMs` 之后，**都不许落到它后面** —— 把锚点挪走，373 就从「钉住末端」退化成「钉住某处」。
- **`test/logic.mjs` 新增 6 条断言（445 → 451，断言总数（`grep -c 'assert\.' test/logic.mjs`）2457 → 2494）**：446 三份表都是 20 键且逐字同序；447 位置（`resultCharsPerCall` 紧跟 `eventsPerCall`、`stepMedianMs` 紧跟 `jobDurationMs`、`callGapCv` 仍是最后一个）；448 每个键都有非空的 zh / en 文案；449 / 450 两个新键真能排（`0` 参与排序、`null` 与缺失一律排末尾，asc / desc 都是）；451 文案只描述量、中英都不含评价词。
- **3 条既有断言同步改数，一条都没删**：388 / 393 / 394 里硬编码的「18 个键」与「其余 11 个键」改成 **20** / **13**（20 − 7 个值格键 = 13）。不改必红 —— 这三条正是「加键时忘同步注释」的原生哨兵。

### Changed

- **① 两个新键的位置是按语义挑的，不是追加。** 排序键数组的槽位在这个仓库里带着信息：

  ```
  resultCharsPerCall   插在 eventsPerCall 之后   同分母 = 工具调用条数
  stepMedianMs         插在 jobDurationMs 之后   同属「墙钟耗时」这一族
  callGapCv            仍在末端                  既有断言 373 的锚点
  ```

- **② 三份手抄表必须逐字同序，漏一处立刻红。** 三份表分别是 `index.js:555` 的 `SESSION_SORT_KEYS`（权威源）、`client.js:1037` 的 `SESSION_SORT_KEYS` + `SESSION_SORT_LABELS`、`scripts/audit-sort-keys.mjs:184` 的 `SORT_KEYS`。**这是 v1.101.0 加的 278 / 436 两条断言在起作用** —— v1.99.0 那次三份表不一致、整套测试却全绿的事故，就是被这两条接管的。变异验证（在仓库外的隔离副本里做，工作区文件没动）：

  ```
  client 表少一键         -> 9 红（278 / 436 / 446 / 447 / 450 等）
  audit 表少一键          -> 2 红（436 / 446）
  删 stepMedianMs 中文案  -> 6 红（448 / 394 / 395 / 279 等）
  破坏 null 末尾规则      -> 7 红（449 / 450 等）
  ```

- **③ 文档里的键数是这一版的第二个收获：集合比对子判据第一次真的抓到东西。** 代码改完后 `docs-check` 第 8 类报了 **4 处 WARN**，其中一条是：

  ```
  docs/APPS.md:425 枚举的键集合与代码不一致（缺 resultCharsPerCall / stepMedianMs）
  文档枚举 18 个 / 代码实际 20 个
  ```

  键名对不上时，用户点那个 sort 会**静默回落 `burn`**（HTTP 200、无报错），而文档正是这张词表唯一的对外权威。**这条子判据是 v1.101.0 加的，当时记录的历史频率是 0 —— 这一版它第一次真的报出了东西。** 修了 4 处：

  ```
  README.md            「18 个排序键」-> 20，另一处「18 个键」-> 20
  docs/APPS.md:425     计数 + 枚举（按代码顺序插入两个新键）
  docs/APPS.md:568     整句重写（原来整段还停在 18 键口径）
  ```

- **④ 本版最重要的判断：一个被数据推翻的放行。** 同时复测了剩下 8 个候选，**`stepP90Ms` 差一点就被放行了**：

  ```
  只按 mtime 最新 200 个会话：|ρ| = 0.6726   -> 通过
  按全量：                    |ρ| = 0.8066   -> 已经越过 0.8 共线线
  ```

  **它与已落地的 `stepMedianMs` 是同一个轴**：全量 0.8066 / records 窗 0.7894 / mtime 窗 0.6648。**「ρ 取决于你数了谁」第二次印证，而且方向相反**：上一版是「全量通过、窗口翻脸」，这次是「窗口通过、全量翻脸」。

  **复测还纠正了一个定义**：之前把窗口说成「200 大会话」，实际是 **mtime 最新 200 个**（`SESSIONS_LIMIT = 200`，records 21–38166）。

  **剩下 8 个候选的最新实测**（全量 1355 会话 / 959261 条记录）：

  ```
  argsCharsPerCall                窗口 199 取值 / 众数 0.5%  / ρ 0.4776   可落地
  asstCharsPerMsg(含 reasoning)   200 / 0.5% / 0.5668                    可落地
  outputTokensPerMsg              200 / 0.5% / 0.5784                    可落地
  streamElsPerMsg                 160 / 6.5% / 0.3052                    可落地
  toolLatencyP90Ms                199 / 0.5% / 0.6864                    偏高
  toolLatencyMedianMs             186 / 1.0% / 0.7455                    临界
  stepP90Ms                       200 / 0.5% / 0.6726（窗口）            已否掉（全量 0.8066）
  reasoningShare                   76 / 41.5% / 0.3292                   口径待定
  ```

  **8/8 在窗口上仍通过，但把两个新键计进参照集之后 `stepP90Ms` 翻脸** —— 只信窗口，就会带着一个同轴项进生产。

### Verified

- **写本节之前那一次：`node test/logic.mjs` → `PASS extras 451/451`、exit 0**（445 → 451，+6 条；断言总数 2457 → **2494**）。
- **`node test/apps-host.mjs` → 557 ok**（不变）。
- **`node scripts/docs-check.mjs` → 8 类全 PASS、失败 0 条 / 警告 0 条**（修完 4 处后）；**`node scripts/lint-css-geometry.mjs` → `CSS-GEOMETRY=ok`（0 条警告）**；**`node scripts/pii-scan.mjs` → `PII clean`**。
- **`node scripts/audit-sort-keys.mjs --self-test` 18/18、`node test/fresh.mjs` 31、`node test/examples.mjs` 34 全过。**
- **三份表 20 键逐字同序**：`index.js` 20 / `client.js` 20 / `scripts/audit-sort-keys.mjs` 20，`deepEqual` 为 `true`。
- **变异验证**：见 Changed ②，每条变异只多红它该红的那些断言，没有牵连既有断言。
- **`npm run changelog:pre-tag` → `PRE-TAG=PASS`**：P1–P3 全过；F1 / F3 按 pre-tag 语义跳过（tag 还没打），F4 版本降序成立。
- **写入本段之后，`node test/logic.mjs` → `FAIL extras 450/451`、exit 1，红的是 424 这一条**（它真跑 CHANGELOG 闸门并要求 exit 0，而闸门的 F3 判据是「顶部版本 == `package.json` 版本 == 最新 tag」）。实测三个值是 `topVersion 1.103.0` / `pkgVersion 1.102.0` / `latestTag v1.102.0`，闸门原话是「CHANGELOG 顶部是 1.103.0，最新 tag 是 v1.102.0」—— **这是发布流程的预期中间态：本版没有为了让 F3 变绿去改 `package.json`，也没有把这一段挪到别处。**

### 已知限制

1. **`stepP90Ms` 被否掉，但另外 4 个可落地的仍没落** —— `argsCharsPerCall` / `asstCharsPerMsg` / `outputTokensPerMsg` / `streamElsPerMsg` 留着后续版本；它们现在只是「已知可落地」，不是「已落地」。
2. **`reasoningShare` 口径待定** —— 「有 reasoning 块」与「reasoning 文本非空」两种算法众数占比差很大（41.5% vs 2.5%），判定不变，但口径没定；落地前必须先说清数的是哪一个。
3. **`toolLatencyMedianMs` 在临界区（0.7455）** —— 落地后可能随语料增长越过 0.8，那时它就变成 `toolEvenness` 的同轴项；下一代评估它要窗口与全量两个口径都过。
4. **新键没有行内值格** —— 与 `llmRetries` 同类：只在排序下拉里可选，列表行上不显示数值（值格要另加渲染分支与定宽，本版没做）。

## [1.102.0] - 2026-12-13

**前面十几版都在打磨测试机制与文档，这一版回到项目目标本身，直接回答它的收手判据 —— 「再找新维度，真实数据里还有没有区分度的信号」 —— 结论是：判据不成立，信号还在，但它已经换了家族。** 评估 **52 个候选维度**：**全量**（1350 会话 / 955136 条记录）上通过 **20 个**，按项目惯例用 **200 大会话生产窗口**复测后只剩 **10 个**稳。本版落地其中最强的 2 个；被否掉的候选与判定依据也一并记档，省得后人重试。**这一版真正的成本不在写指标，而在先证明「数据到底长什么样」**：`.jsonl.zstd` 是**多帧** zstd，单次解压只给你 1 行 —— 这个前提此前从没人验证过，于是抽样只看到 21 种事件类型，逐帧解压后实际是 **45 种**。

### Added

- **`resultCharsPerCall` —— 每次工具调用平均返回多少字符。** 数据源是 `tool/result` 的正文；**正文的真实位置是 `data.message.content[].text`**（128762 条全命中）。候选位置 `data.result` / `data.content` / `data.text` 实测**出现 0 次** —— 与 `data.callId` / `toolCallId` 是同一类错误，这个仓库为它栽过两次，这次靠「先穷举再写代码」避开，不靠记性。null 语义按铁律执行、不伪造 0：没有任何 `tool/result` → `null`；分母为 0 → `null`；**有结果但正文为空 → 真实的 0**（这是算得出来的 0，不是「算不出来」）；图片块跳过不计数（实测 1595 个 image 块）。
- **`stepMedianMs` —— 一个推理步骤典型要多久（毫秒中位数）。** 难点全在配对：`step/start` 与 `step/end` 有两种配法 —— 按全局 `seq` 相邻，或按 `(turn, step)` 第 i 配第 i。**两种都配到 122299 对**，但全局 `seq` 会把 17 条缺 `end` 的 `start` 错配，**中位数从 100 变成 1100，差十倍**。所以必须用 `(turn, step)`。没有任何 step 配对、或全部耗时都是负数 → `null`。
- **压缩节点开始读真实的失败信号。** `index.js:1769` 读的 `compaction/start.data.reason` 实测 **0 / 6716（100% 缺席）** —— 压缩节点上的 reason 永远是空的。真正的信号在 `compaction/end.data.error`（**2667 / 6723 = 39.67%**，此前无人读），现在读了。实测还支持一个明确判断：**2667 条带 error 的 end 里没有一条配到 summary**（`bothErrAndSummary = 0`），所以 `error` 就是「这次压缩没成」，不是「又失败又成功」—— 不必为一个不存在的二义性写兜底分支。
- **`test/logic.mjs` +9 条断言（436 → 445）、`test/apps-host.mjs` +15 条（542 → 557）**，断言总数 2423 → **2457**。每条新断言都有能咬住它的变异（回退实现 → 红 1~4 条），见 Verified。

### Changed

- **① 先把分母查清：`.jsonl.zstd` 是多帧 zstd，单次解压只解第一帧。** `zlib.zstdDecompressSync(buf)` 只返回 1 行（`session` 头），必须扫魔数 `0x28 0xB5 0x2F 0xFD` 逐帧解压再拼接。实测样本 271381 字节 → **189 帧** → **345 行**（单次解压只给 1 行、296 字节）。**这个前提此前无人验证**，代价是抽样只看到 21 种事件类型，逐帧解压后是 **45 种** —— 换句话说，过去所有基于抽样的「还有没有新事件」判断，都建立在残缺的视图上。逐帧解压后才看见的高频类型：

```
tool/ptc-dispatch      41665 条 / 34.8% 的会话
assistant/attempt       3065 / 23.4%
llm/retry               2653 / 22.3%
team/task              5487 / 6.2%
subagent/catalog       1721 / 6.3%
workspace/changes       751
compaction/start       6716 / 2.7%
```

- **② 52 个候选：全量上 20 个通过，生产窗口上只剩 10 个。** 窗口是 200 大会话。为什么必须窗口复测：同一指标在全量上 |ρ| = 0.724、在窗口上 0.839 —— **ρ 取决于你数了谁**。只看全量，会放走那些在生产窗口里已经变共线的候选。窗口上通过的全部 10 个：

```
resultCharsPerCall   197 取值 / 众数 1.0% / ρ 0.499
argsCharsPerCall     197 / 1.0% / 0.465
asstCharsPerMsg      200 / 0.5% / 0.551
outputTokensPerMsg   200 / 0.5% / 0.548
stepMedianMs         199 / 1.0% / 0.404
stepP90Ms            200 / 0.5% / 0.627
reasoningShare       114 / 3.0% / 0.488
toolLatencyMedianMs  177 / 1.0% / 0.767
toolLatencyP90Ms     196 / 1.0% / 0.647
streamElsPerMsg       84 / 6.5% / 0.288
```

- **③ 被否掉的记在这里，别重复试。** 三类：**同轴**（|ρ| > 0.8，只是同一个轴的另一种说法）、**分母污染**（指标的分母本身被污染）、**假零**（分母 ≤ 2 时算出来的 0 不是真实的 0）。

```
同轴
retryBackoffMs      0.999  vs llmRetries
callShareOfRecords  0.997  vs eventsPerCall
stepPerTurn         0.962
recordsPerTurn      0.904
inputTokensPerMsg   0.870
shellCallShare      0.862  vs toolEvenness
humanMsgShare       0.851

分母污染
每条消息字数一族、systemMsgPerTurn（−0.83）

假零
nonZeroExitShare、todoWritePerTurn
```

- **④ 信号换了家族：从「事件有多少」转到载荷尺寸与延迟。** 通过的 10 个里，**4 个是载荷尺寸**（`resultCharsPerCall`、`argsCharsPerCall`、`asstCharsPerMsg`、`outputTokensPerMsg`）、**4 个是耗时**（`stepMedianMs`、`stepP90Ms`、`toolLatencyMedianMs`、`toolLatencyP90Ms`），另 2 个是 `reasoningShare` 与 `streamElsPerMsg`；而「数一数有多少」型的指标（每轮几件事、每步几拍）基本都躺在同轴那一栏里 —— 它们不是没有信号，是**同一个信号的第 N 种说法**。
- **⑤ 未配对的 `tool/call` 不再被伪造成「成功」。** `index.js:1888` 原来对没有 result 的 `tool/call` 固定写 `isError: false`；实测有 **3 条**这样的调用，于是它们被画成成功。`false` 在这里是一个**编造出来的判断**，违反铁律「算不出来给 null，绝不伪造 0」—— 改成**不写这个键**：下游读到缺席就知道「没有配对结果」，读到「不是失败」才是被误导。
- **⑥ 决定不修 `type === "command"`：能修 ≠ 值得修。** `index.js:1875` 的 `type === "command"` 实测 **0 条**、永远不触发，真实类型是 `command/run`（23 条）+ `command/done`（23 条）。**不修**，理由写进了代码注释：这 46 条摊在 1350 个会话里是每会话 0.03 条（**0.005% 覆盖**）；要接得先定三件事 —— run/done 合成一行还是两行、args 怎么拼、failed 怎么标 —— 还要在 client 加一条与现有 xref 不同的渲染分支，而这条分支**没有任何真实样本能验证**。**收益是 46 行，代价是一条没验证过的新路径 —— 把风险换成一行看起来更完整的代码，不划算。**

### Verified

- **写本节之前那一次：`node test/apps-host.mjs` 557 ok**（542 → 557，+15 条断言）；**`node test/logic.mjs` → `PASS extras 445/445`**（436 → 445，+9 条；断言总数 2423 → **2457**）。
- **`node scripts/docs-check.mjs` → 8 类全 PASS、失败 0 条 / 警告 0 条；`node scripts/lint-css-geometry.mjs` → `CSS-GEOMETRY=ok`（0 条警告）；`node scripts/pii-scan.mjs` → `PII clean`。**
- **`node test/fresh.mjs` 31、`node test/examples.mjs` 34、`node scripts/audit-sort-keys.mjs --self-test` 18/18 全过。**
- **变异验证：新指标的每条断言都有能咬住它的变异 —— 回退实现，红 1~4 条**，红都落在新增断言上，没有牵连既有断言。
- **`npm run changelog:pre-tag` → `PRE-TAG=PASS`**：P1–P3 全过；P4 只提示（`package.json` 仍是 1.101.0，本版只允许改 `CHANGELOG.md`），只提示、不挡。
- **写入本段之后，`node test/logic.mjs` → `FAIL extras 444/445`、exit 1，红的是 424 这一条**（它真跑 CHANGELOG 闸门并要求 exit 0，而闸门的 F3 判据是「顶部版本 == `package.json` 版本 == 最新 tag」）。实测三个值是 `topVersion 1.102.0` / `pkgVersion 1.101.0` / `latestTag 1.101.0` —— **这是发布流程的预期中间态：本版没有为了让 F3 变绿去改 `package.json`，也没有把这一段挪到别处。**

### 已知限制

1. **两个新指标只算值、进 `/sessions` 响应，还没加进排序键** —— 加排序键要同时改 3 份手抄表与 zh/en 文案，留给下一版；现在只能看到数，不能按它排。
2. **`command/run` + `command/done` 仍然不进时间线** —— 46 条、0.005% 覆盖，判定不值得；这条限制是有意的决定，不是漏做。
3. **10 个候选里只落地 2 个** —— 另外 8 个等后续版本，其中 `toolLatencyMedianMs`（ρ 0.767）已经接近共线线，下一代评估它时要先过窗口复测。
4. **`check-metric-candidates.mjs` 的 G5 判据被污染** —— 参照集里 `compactions` / `pressure` 97.3% 恒零，会让 48/52 候选一律判 `insufficient`；本版的普查是绕开它做的，**脚本本身没改**，谁要用它得先修判据。
5. **语料在实时增长**（两次扫描之间 1347 → 1352），所有数字都是某一时刻的快照，不是稳定常量。

## [1.101.0] - 2026-12-13

**排序键在这个仓库里有三份手抄表，测试只钉住了两份 —— 而 v1.99.0 那个「audit 停在 17 键」的 bug 正是从这个缺口漏出去的。** 三份表分别是 `index.js:545` 的 `SESSION_SORT_KEYS`（权威源）、`client.js:1020` 的下拉框键表、`scripts/audit-sort-keys.mjs:182` 的 `SORT_KEYS`：今天三份都是 18 键、集合与顺序全同，但 `test/logic.mjs` 的 278 只钉「客户端 ↔ index.js」、279 只钉「下拉框 ↔ 客户端」，**第三份没有任何自动化比对**。`docs/APPS.md` 自己都写着「`--self-test` 不会替你比对这两份手抄表」—— 那不是疏忽，是当时确实没人管。这一版把第三份接进测试（436），并给第 8 类补了一条「比集合、不数数字」的子判据（8b）；**后者只做成 WARN 子判据、不新开第 9 类**，因为它的历史命中是 0。

### Added

- **`test/logic.mjs` 新增 436 号断言：`scripts/audit-sort-keys.mjs` 的 `SORT_KEYS` 与 `SESSION_SORT_KEYS` 逐项 `deepEqual`（含顺序）。** 读法照 278 —— 三份表都是模块内 `const`、都没导出，**源码文本是唯一真源**；区别是 audit 的数组是**多行的带引号字面量**，所以按字符扫一遍：跳过行注释与块注释、收集引号里的键名、遇到收尾的 `]` 就停，不猜展开运算符，也不依赖缩进与换行格式。`EXTRA_TOTAL` 435 → **436**，断言总数 2419 → **2423**（+4：定义存在 / 左括号存在 / 解析出键 / 深比较）。
- **`scripts/docs-check.mjs` 第 8 类新增子判据 8b：文档枚举的键名集合比对。** 锚定「排序键共 N 个：」后面**紧跟**的那串反引号键链（`burn` / `mtime` / …），把它与 `SESSION_SORT_KEYS` 的**集合**比对 —— 第 8 类原来只数数字，改名、删一个加一个（总数仍是 18）、键名拼错这几种漂移它全都放行。只 WARN，并入第 8 类；全仓库命中 1 处（`docs/APPS.md:425`），229 条反引号键链里误命中 0 处。
- **`scripts/audit-sort-keys.mjs` 的 `SORT_KEYS` 上方补了一段注释**：写明这是**第三份手抄表**、v1.99.0 曾停在这里的 17 键而其余两份是 18 键、以及 436 已经接管这份比对；同时写清 `--self-test` 只用内联 fixture、读不到 `index.js`，**它不替人做这份比对**。读代码的人不必再靠文档里那句提醒。

### Changed

- **① 第三份表必须钉，因为它恰好是 v1.99.0 出事的那一份。** 那次 audit 的 `SORT_KEYS` 停在 17 键、`index.js` 与客户端都是 18 键，**整套测试全绿**，没有任何一条会红，最后是靠人读文档发现的。278 / 279 把「客户端 ↔ index.js」和「下拉框 ↔ 客户端」两两钉死，但第三份谁都不管：**只要两份一起漂、或者只改第三份，测试就永远是绿的** —— 它完全可以静默复发。
- **② 第 8 类只数数字，看不出「改名 / 删加 / 拼错」。** 审计者做了 8 个变异，同一份文档/代码上对比第 8 类与集合比对的抓取能力：

  ```
  代码改名 callGapCv->callGapCV     第8类绿  集合比对红
  代码删 mtime、加 idleMs（仍 18）   第8类绿  集合比对红
  文档键名拼错大小写                 第8类绿  集合比对红
  文档删一键、仍写「18 个」          第8类绿  集合比对红
  文档多写一个不存在的键             第8类绿  集合比对红
  文档删一键 + 改成「17 个」         第8类红  （这条第8类能抓）
  交换两个键的位置                   第8类绿  顺序比对才红（纯外观）
  子集枚举「18 个里 6 个」           第8类绿  集合比对【假红】
  ```

  **为什么它值得做**：`index.js:2682` 遇到未知 sort **静默回落 `burn`**、HTTP 200 无报错 —— 文档里多写一个不存在的键，用户点了只会看到「什么都没发生」，**而文档正是这张词表唯一的对外权威**。
- **③ 但它只做成第 8 类的一条 WARN 子判据，不新开第 9 类 —— 依据是历史频率。** 194 个提交里这张键表只变过 12 次、**全是尾部追加**（0 次改名 / 删除 / 换序）；92 个带锚定枚举的提交里文档不同步 6 次，**那 6 次的数字同时是错的，第 8 类 100% 抓到了**。也就是说：**为一个历史上发生 0 次的漂移模式新开一类，就是过度工程**；而「数字同时写错」的既有判据早就够用，8b 补的是它抓不到的那半。
- **④ 三个护栏，每个都有实测依据。** ①**链长 >= 10 才算全量枚举** —— 否则「18 个里 6 个常用键」这种子集会假红；②**只比集合，不比顺序** —— 换位置是纯外观，不算问题；③**复用已有的 `sessionSortKeysOf`** —— 不在这里再写一份解析器。护栏 1 与 2 都在下面的变异表里各自被验证过一次。
- **⑤ 顺带修掉一句已经没有意义的说明。** `docs/APPS.md` 那句「改动键表后仍要人工核对两边」现在不成立了 —— 436 已经替人做这件事，改成指向 436；同时保留「`--self-test` 不比对这两份手抄表」这半句（它仍然成立），并补一句 8b 钉的是上面那串键名枚举。
- **⑥ 产品代码一个字节没动。** `client.js` / `index.js` 都不在 `git status` 里：这一版只改了测试、审计闸门与文档。

### Verified

- **`node test/logic.mjs` → `PASS extras 436/436`、exit 0**（写本节之前跑的那一次）。
- **436 的变异验证（在仓库之外的隔离副本里做，工作区文件没动）**：三种变异各只多红 **1 条**，且新增的红都只有 436 ——

  ```
  删掉 mtime                       -> FAIL extras 433/436（新增：仅 436）
  停在 17 键（v1.99.0 那个形状）     -> FAIL extras 433/436（新增：仅 436）
  只交换 mtime 与 records 的顺序     -> FAIL extras 433/436（新增：仅 436，顺序也被钉住）
  ```

  副本的 CONTROL 是 434/436（副本里 424 / 425 本来就红：闸门在副本里 exit 2，与本次改动无关），所以「+1」是真的 +1，不是环境噪音。
- **8b 的变异矩阵（同样在隔离副本里，每一步都先把两份文件复位到基线）**：

  ```
  CONTROL（不改）                        -> 第 8 类 PASS，0 警告
  文档拼错 callGapCv → callGapCV          -> WARN 1（缺 callGapCv / 多 callGapCV）
  文档删 mtime、仍写「18 个」             -> WARN 1（缺 mtime）
  文档加 bogusKey（仍写 18 个）            -> WARN 1（多 bogusKey）
  代码侧改名 callGapCv → callGapCV        -> WARN 1
  交换 mtime 与 records 的位置            -> 0        <- 护栏 2 生效
  只列 6 个常用键、仍写「18 个」           -> 0        <- 护栏 1 生效
  ```
- **`node scripts/docs-check.mjs` → `RESULT=passed`，8 类全 PASS，失败 0 条 / 警告 0 条** —— 加了 8b 之后仍是 0 假红。
- **`node scripts/audit-sort-keys.mjs --self-test` → 18/18 通过；`node scripts/check-doc-refs.mjs` → C1 引用 255 处 / 悬空 0、C2 / C3 全绿；`node scripts/lint-css-geometry.mjs` → `CSS-GEOMETRY=ok`（0 条警告）；`node scripts/pii-scan.mjs` → 扫描 41 个文件 0 条命中、`PII clean`。**
- **`node test/apps-host.mjs` 538 ok；`node test/fresh.mjs`、`node test/examples.mjs` 全部通过。**
- **`npm run changelog:pre-tag` → `PRE-TAG=PASS`**：P1–P3 全过；P4 只提示「v1.100.0 不是 CHANGELOG 顶部段落」，只提示、不挡 —— `package.json` 仍是 1.100.0（本版只允许改 `CHANGELOG.md`）。
- **写入本段之后的预期中间态：`test/logic.mjs` 变成 `FAIL extras 435/436`、exit 1，红的是 424 这一条。** 424 真跑 CHANGELOG 闸门并要求 exit 0，而闸门的 F3 判据（「CHANGELOG 顶部版本 == `package.json` 版本 == 最新 tag」）现在不成立：顶部是 1.101.0，`package.json` 与最新 tag 都还是 1.100.0，于是闸门 exit 1（实测报的是「实际 1」）。**这是发布流程的预期中间态：本版没有为了让 F3 变绿去改 `package.json`，也没有把这一段挪到别处。**

### 已知限制

1. **集合比对只认一种锚定写法** —— 「排序键共 N 个：」后**紧跟**的反引号键链；全仓库命中 1 处（`docs/APPS.md:425`）。换一种写法枚举键名（多行表格、键名散落在散文里）就抓不到，也不去猜 —— 猜就会假红。
2. **未来新增的键名枚举不会自动覆盖** —— 只认这 7 个文件、这一种写法；新文档里另起一段枚举同样的键，8b 不会自动接管。
3. **历史频率为 0** —— 这个子判据至今没有抓到过任何真实漂移；它的价值是「让 v1.99.0 那类 bug 不再静默」，不是「从实战里长出来的判据」。后人别把它当成有过命中记录的东西。
4. **顺序不一致不报** —— 这是有意的（换位置是纯外观），但也意味着「下拉框顺序与 Host 不一致」这件事仍然只有 278 / 279 在管，集合比对不管。

## [1.100.0] - 2026-12-13

**上一版留下 6 条已知限制，其中两条标着「明确可修」；这一版把这两条查到底 —— 结果两条都比记录的更严重。** 一条从「注释仍写 16 个键」查成 `scripts/audit-sort-keys.mjs` 里 **16 处**过时数字，其中一处不是注释，是**会打印到屏幕上的运行时输出**；另一条从「只写 `SORT_KEYS` 的行被整行挡掉（实测 0 警告）」查成 **5 处漏网，其中 2 处现状已经写错**。扩门之前先做了一次全量普查：同一个目标有四种做法，只有一种不制造噪音 —— 另外三种分别会甩出 **17 / 19 / 12~13** 条告警。**不做这次普查，被选中的会是看起来最直接的「去掉版本号豁免」**，那等于给闸门一次性甩出 17 条假报。产品代码一个字节没动：`client.js` / `index.js` 都不在 `git status` 里。

### Added

- **`scripts/docs-check.mjs` 第 8 类的 `SORT_HINT_RE` 增加三个词：`SORT_KEYS` / `键表` / `键数`。** 原来只认「排序 / `SESSION_SORT_KEYS` / `\bsort\b`」—— 讲排序键表却一个「排序」都不写的行（`docs/APPS.md:525`「脚本键表 18 键」、`:400`「`kinds` 与 `byCode` 的键数一致」）连这一类的门都进不去，数字写得再错也是静默。
- **`SORT_KEY_CLAIMS` 增加两条判据：「键数（现为|现是|为|是）N」与「键表 … N 键」。** 前几条判据分别要求「N 个排序键 / 排序键共 N 个 / N 个键 / N 键」，这两种写法一条都匹配不到；`docs/ARCHITECTURE.md:1503` / `:1648` / `:1715` 与 `docs/APPS.md:525` 都是这种写法。
- **`scripts/audit-sort-keys.mjs` 的运行时输出改成 `SORT_KEYS.length`。** 原句写死「没有独立信息的键：无（15 个键都通过）」；这句话放在 18 键的树上照样打印 15。代码注释过时只是误导读代码的人，**打印错的键数会直接骗过看屏幕的人**。

### Changed

- **① 过时数字是 16 处，不是 1 处注释。** 全文清点 `scripts/audit-sort-keys.mjs`：**16 处**硬编码的数字写着 16 / 15 / 14，真实值是 18 —— 其中 **15 处是注释或帮助文本，1 处是运行时输出**（就是上面那条会打印的句子）。按内容分：12 处讲键数、1 处讲 `--self-test` 的断言条数、3 处讲 overlap 判据的 GET 次数。
- **② 改写时分清了「现状」与「历史快照」。** 描述**当前脚本行为**的 14 处（「对于 N 个键逐个算」「与其它 N 个键算 |rho|」「N 键会成片判成 collinear」「按 N 个键各排一次」…）改成 18；记录**某次历史测量结果**的那处（「15 个键会成片判成 collinear，`--limit 5` 实测 12 个」）保留原测量并补「历史快照」标注，**没有重新测量**（见已知限制 4）。
- **③ 5 处漏网里 2 处现状就是错的，改的是文档、不是闸门。** `README.md:292` 说「本版 `SORT_KEYS` 仍是 17 个、缺第 18 个键 `toolFailRatio`」—— 那个键早已补齐（`--self-test` 18/18、两份手抄表逐字同序），改成「本版两边都是 18 个键、`toolFailRatio` 已补齐」；`docs/ARCHITECTURE.md:1648`「键数现为 16」改成 18。**这两处在第 8 类扩门之前就错着：闸门对它们静默，是词形的锅，不是口径的锅。**
- **④ 扩门之前先算四种做法的误报数。** 同一份普查（7 个文档逐行过三道门：hint → 存储字面量 → 版本号）：

  ```
  仅放宽 hint（+ SORT_KEYS|键表|键数）         = 0 行新增告警 / 0 假报    <- 只有这个安全
  仅去版本号豁免                               = 17 行 / 17 假报          <- 灾难
  放宽 hint + 补 2 条 claim + 去版本号豁免      = 19 行 / 18 假 1 真       <- 不值得
  「带现在/本版/现为 就无视版本号豁免」         = 12~13 行 / 11~12 假 1 真 <- 不值得
  ```

  **一条闸门加上去的代价不是代码行数，是以后每次输出里多出来的假红。** 17 条假报的后果不是「多看 17 行」—— 是人开始习惯性忽略这个闸门，然后它连同真报警一起失效。所以只做第一种：**版本号豁免一个字没动**。
- **⑤ 扩门后的复查：69 行过门，只新进一行，0 新增告警。** 全量重扫，过 hint 门 + 存储字面量门 + 版本号门的共 **69 行**；相对旧 hint，只有 `docs/APPS.md:400` 新进第 8 类，那一行没有数字宣称；`docs/APPS.md:525` 进了 hint 门又被版本号门挡回；`docs/APPS.md:547` 仍被 hint 门挡在外面（它只谈 `dense` 实测、不报键数）。
- **⑥ 剩下那几处治不了，而且原因不在正则写得不宽。** `docs/ARCHITECTURE.md:1503` / `:1508` / `docs/APPS.md:525` 今天的数是对的（`:1648` 本版刚改对），病是「将来漂移不会报」—— 它们与历史口径混写在同一行，撤掉版本号豁免会立刻变成上面那 17 条假报。**正确的方向不是加宽正则，是换判据**：`docs/APPS.md:425` 已把 18 个键名全部枚举出来，可以拿那个集合与 `SESSION_SORT_KEYS` 逐项比对 —— 那是「比集合」不是「数数字」，混写在一行也逃不掉。**本版不做，记为下一步。**

### Verified

- **`node scripts/docs-check.mjs` → `RESULT=passed`，8 类全 PASS，失败 0 条 / 警告 0 条** —— 放宽 hint 与新增两条 claim 之后仍是 0 假红。
- **变异验证（在仓库之外的隔离副本里做，工作区文件没动；先跑 CONTROL 基线，证明探针不空转）**：

  ```
  CONTROL（不改）                             -> 第 8 类 PASS，0 警告
  README.md:292「18 个键」-> 20               -> 第 8 类 WARN 1 处
  docs/APPS.md:568「18 键」-> 20               -> 第 8 类 WARN 1 处
  index.js 的 SESSION_SORT_KEYS 18 -> 17      -> 第 8 类 WARN 3 处（README:292 / APPS:425 / APPS:568）
  ARCH:1648、:1503 与 APPS:525 的 18 -> 20     -> 第 8 类 WARN 0 处   <- 整行版本号豁免，已知局限 1
  ```

  **第三行才是这组验证里最有价值的一条**：闸门不是只会对我改过的那几行有反应 —— 它真能感知键表的真实漂移。
- **`node scripts/audit-sort-keys.mjs --self-test` → 18/18 通过。**
- **`node test/logic.mjs`：写本节之前 `PASS extras 435/435`、exit 0；写入之后 434/435，唯一红的是 `test 424`** —— 它真跑 `check-changelog-completeness`，闸门 F3 现在报「CHANGELOG 顶部是 1.100.0，最新 tag 是 v1.99.0」（`package.json` 也还是 1.99.0），于是那一条拿到 exit 1。这是发布流程的预期中间态：本版没有为了让 F3 变绿去改 `package.json`，也没有把这一段藏到别处。
- **`node test/apps-host.mjs` 538 ok、`node test/fresh.mjs` 31 ok、`node test/examples.mjs` 34 ok。**
- **`node scripts/check-doc-refs.mjs` → C1「引用 255 处 / 定义 87 节（最大 87）→ 悬空 0」，C2 / C3 全绿，结论通过；`node scripts/lint-css-geometry.mjs` → 0 条警告；`node scripts/pii-scan.mjs` → 扫描 41 个文件 0 条命中、`PII clean`。**
- **`npm run changelog:pre-tag` → `PRE-TAG=PASS`**：P1–P3 全过；P4 只提示「v1.99.0 不是 CHANGELOG 顶部段落（顶部是 1.100.0）」（`package.json` 仍是 1.99.0，本版只允许改 `CHANGELOG.md`），只提示、不挡。
- **普查数字当场复核**：hint 放宽后过三道门 69 行；相对旧 hint，新进第 8 类的只有 `docs/APPS.md:400`（无数字宣称），因此新增告警 0 条。
- **`git status --short` 里没有 `client.js` / `index.js`** —— 产品代码一个字节没动。

### 已知限制

1. **`docs/ARCHITECTURE.md:1648` / `:1503` / `:1508` 与 `docs/APPS.md:525` 这 4 处仍不受监督** —— 它们与历史口径混写在同一行，整行被版本号豁免；本版把其中一处（`:1648`）的数字改对了，但实测把其中 3 处改错仍然是 0 红（就是上面变异表的第四行；`:1508` 没测）。
2. **版本号豁免仍是「整行」粒度** —— 本版确认这是它最大的局限，可撤掉会制造 17 条假报；要收紧就得按 claim 定位版本号，那是另一个改动。
3. **正确的替代判据（键名枚举集合比对）没做** —— 方向已确定（比集合、不数数字），实现留给后续版本。
4. **`scripts/audit-sort-keys.mjs` 那 16 处改写里，「历史快照」那几处只补了标注**，没有重新测量；`--limit 5` 实测 12 个 collinear 是旧的样本结论，今天的数没有重跑。

## [1.99.0] - 2026-12-13

**这一版本来要补 `docs-check` 的第 9 类判据（「章节覆盖了哪些版本」），普查把三个候选全否掉了，第 9 类一条也没加。** 换方向才找到真缺陷：第 8 类的三条正则都要求数字与「键」之间有量词「个」，而文档里真实存在「当时仍停在 17 键」这种写法 —— **换个量词就整条绕过闸门，而闸门输出「干净」**。修法是一处文档标注时效（不删历史事实）+ 闸门加第四条词形。产品代码一个字节没动：`client.js` / `index.js` 都不在 `git status` 里。

### Added

- **`scripts/docs-check.mjs` 第 8 类新增第四条词形 `/([一二三四五六七八九十两]{1,3}|\d+)\s*键/g`。** 补的是数字与「键」之间**没有**「个」的写法（「17 键」「18 键」「16 键」）。前三条正则全都要求有「个」，所以这类写法此前在门禁输出里是**完全静默**的 —— 这正是 §84「闸门看不见它自己」的复现：能被写出来的错数字，不该因为少一个「个」就从门里溜过去。
- **扩展前先做了全量普查，不是先加再看。** README 与 `docs/` 下所有 `.md` 用这条新词形扫，命中 **9 行 22 处**；逐行过两道既有门（行内必须提排序 / 带版本号整行豁免）之后，只有 `docs/APPS.md:568` 是「过门且不带版本号」的判据，那里的 18 与 `index.js` 的 `SESSION_SORT_KEYS` 实际条数一致，不产生 WARN。**先量再改，是为了不把「加了一条判据」变成「多了一堆假红」。**
- **`docs/ARCHITECTURE.md` §79 补了一句闭合记录。** 原文说 `scripts/audit-sort-keys.mjs` 的 `SORT_KEYS`「本版仍停在 17 键（缺 `toolFailRatio`）」「本版实测复跑打出来只有 17 行」；现在那句改成「**当时**仍停在 17 键」，并补一句「该键随后已补齐（`1f0b006`），现在两份表都是 18 键、逐字同序，本条记录到此闭合」。**没有删历史事实，只标注了它的时效** —— 那一版说 17 键是真的。
- **第 9 类一条也没加。** 三个候选（章节号连续性 / 交叉引用悬空 / 每节有「可复用的判断」）的否决理由写在 Changed 里 —— 这是「普查先于动手」的正面结果，不是没做完。

### Changed

- **① 候选 A（章节号连续性）被区分度普查否掉：恒定。** 现在 §1~§87 连续无缺口，这个判据**取不到第二种结果** —— 它永远不会红，加进去只是让「8 类」变成「9 类」的数字好看。
- **② 候选 B（交叉引用悬空）同样恒定，而且已经有人在查。** `scripts/check-doc-refs.mjs` 的 C1 早就在核：引用 255 处 / 定义 87 节（最大 87）/ 悬空 0。再加一遍属于重复覆盖。
- **③ 候选 C（每节有「可复用的判断」）有区分度 —— 62/87 节带这个标签 —— 但它是假判据。** 这是本版最值得记下的一条判断：它**能被变异弄红**（送一条没有粗体标签的节过去就会红），所以「递个必然被抓的变异」那套检验会**放它过**：

  ```
  可红：是（少一个粗体标签就红）
  红的含义：少了一个格式标记
  处方：把字改一改
  ```

  **一条只能靠「改字」满足的检查，不是质量判据，是排版规范。** 它比一条恒绿断言更危险 —— 恒绿断言至少不会给人「已经守住了」的错觉。
- **④ 普查还纠正了当时的说法：§1–§25 缺的是形式，不是内容。** 这 25 节里 `可复用的判断` 这个标签 0 处，其中 7 节用的是别的标签（「一条判断」/「关键判断」/「教训」），其余直接写在段中；而 §80 写的是「可复用的判据」，按「可复用的判断」逐字扫会被判红，可那一节内容齐全。**首跑的第一批红里就有误报。**
- **⑤ 换个方向才找到真缺陷：不查结构，查「文档里的数字与代码是否一致」。** 普查了文档里的 38 个「代码常量级」数字，**1 处真不符**（2.6%）：§79 说 `SORT_KEYS` 停在 17 键、复跑只打 17 行，实际 **18 键且已含 `toolFailRatio`**（`1f0b006` 在 HEAD 祖先内），`--self-test` 18/18，两份表逐字同序。**方向是「文档落后于代码」，不是代码退化** —— 那个键后来被补上了，文档那句话没人回来改。
- **⑥ 闸门为什么抓不到它（这才是重点）。** 第 8 类的三条正则都要求数字与「键」之间有「个」：`…\s*个\s*排序键`、`排序键\s*(?:共|一共|总共)\s*[*_~]{0,4}(\d+)\s*个`、`…\s*个\s*键`。文档写的是「17 键」—— **三条全不匹配，静默放过**。
- **⑦ 加词形时没动 `SORT_HINT_RE`，这是查出来的、不是猜的。** `\bsort\b` **匹配不到** `SORT_KEYS`（`T` 后是 `_`，不是词边界），但**匹配得到** `sort-keys`（连字符是词边界）；§79 那几行里同时有 `scripts/audit-sort-keys.mjs`（走 `sort-keys`）与 `SESSION_SORT_KEYS`（本来就在 `SORT_HINT_RE` 里），所以那道门不需要为这次的词形放宽 —— 它的另一条缝记在已知限制 6。另一个细节：`docs/ARCHITECTURE.md:1721` 的「16 键重跑」**不带版本号**，它纯靠 `SORT_HINT_RE` 挡住 —— 将来想删这道门，先看这一行。

### Verified

- **`node scripts/docs-check.mjs` → `RESULT=passed`，8 类全 PASS，失败 0 条 / 警告 0 条** —— 扩了词形之后仍然 0 假红。
- **变异验证（闭环证明，在仓库外的隔离副本里做，工作区文件没动）**：

  ```
  变异：docs/APPS.md:568「都是 18 键」->「都是 20 键」
    新脚本        -> WARN 1 处「文档说『20 键』，index.js 里 SESSION_SORT_KEYS 实际 18 个」
    旧脚本(HEAD)  -> 失败 0 条 / 警告 0 条                  <- 缺陷复现
  改成「17 键」   -> 同样 WARN 1 处
  还原后全量      -> 失败 0 条 / 警告 0 条                  <- 没有引入假红
  ```

- **`node test/logic.mjs`：写本节之前 `PASS extras 435/435`、exit 0；写入之后 434/435，唯一红的是 `test 424`** —— 它真跑 `check-changelog-completeness`，而该闸门的 F3 现在报「CHANGELOG 顶部是 1.99.0，最新 tag 是 v1.98.0」（`package.json` 仍是 1.98.0），于是那一条拿到 exit 1。这是发布流程的预期中间态：本版没有为了让 F3 变绿去改 `package.json`，也没有把这一段藏到别处。
- **`node test/apps-host.mjs` → 538 ok / 0 FAIL；`node test/fresh.mjs` 31 ok；`node test/examples.mjs` 34 ok。**
- **`node scripts/check-doc-refs.mjs` → C1「引用 255 处 / 定义 87 节（最大 87）→ 悬空 0」、C2 / C3 全绿、结论通过、exit 0。**
- **`node scripts/lint-css-geometry.mjs` → `CSS-GEOMETRY=ok  (0 条警告)`；`node scripts/pii-scan.mjs` → 扫描 41 个文件 0 条命中、`PII clean`。**
- **`node scripts/audit-sort-keys.mjs --self-test` → 18/18**；`SORT_KEYS` 与 `SESSION_SORT_KEYS` 两份手抄表逐项比对：都是 18 键、同序，`toolFailRatio` 在 `llmRetries` 与 `jobDurationMs` 之间。
- **`npm run changelog:pre-tag` → `PRE-TAG=PASS`**。注意它检查的是 `package.json` 的 **1.98.0** 那一段（本版只允许改 `CHANGELOG.md`），P4 会提示「该段不是 CHANGELOG 里最新的一段」（只提示、不挡）；为了不让「新段自己没被闸门看过」含糊过去，在仓库之外的临时副本里只把 `package.json` 改成 1.99.0 再跑一次：P1–P4 全绿。
- **普查数字当场复核**：新词形全量命中 9 行 22 处；`可复用的判断 / 判据` 覆盖 62/87 节（缺的正是 §1–§25）；§79 那行的「17 键」因整行带版本号仍被豁免 —— 设计如此，不是漏网。
- **`git status --short` 只有 `docs/ARCHITECTURE.md`、`scripts/docs-check.mjs` 与 `CHANGELOG.md`** —— `client.js` / `index.js` 不在其中。

### 已知限制

1. **第 8 类仍然只 WARN 不 FAIL** —— 扩展了词形但没升级级别：历史口径永远存在（「v1.72.0 时 15 个键」写 15 是对的），升 FAIL 会假红。
2. **版本号豁免仍是「整行」粒度** —— 一行里若同时写历史数字与现状数字，现状那个错数字也会被一起放过；要收紧就得按 claim 定位版本号，那是另一个改动，本版没做。
3. **`scripts/docs-check.mjs` 没有 `--self-test`**（脚本完全不解析 argv），所以新词形没有自测用例，只有上面那组变异验证。
4. **38 个数字里只找到 1 处不符，这个判据极稀疏（2.6%）** —— 它不适合做成自动检查，本版只是修了那一处；普查本身没有留下可复跑的脚本，本段能复核的是那 1 处不符与它触发的闸门行为。
5. **`scripts/audit-sort-keys.mjs` 的 `SORT_KEYS` 上方注释仍写「这就是被测的 16 个键」**（v1.80.0 口径），与现在的 18 键不符 —— 与 §79 那处同型，只是发生在代码注释里；本版的写范围只有 `CHANGELOG.md`，闸门也看不见代码注释。
6. **`SORT_HINT_RE` 还有一条同类缝：只写 `SORT_KEYS` 的行会被整行挡在门外。** 在隔离副本里加一行「`SORT_KEYS` 共 17 键」→ 第 8 类 0 警告；把同一句改成「排序键共 17 个」立刻 WARN。原因是 `\bsort\b` 匹配不到 `SORT_KEYS`（`T` 后是 `_`），而这道门只认「排序 / `SESSION_SORT_KEYS` / `\bsort\b`」。本版没放宽它：那会让「`SORT_KEYS`」也进第 8 类，得先重跑一遍全量普查确认没有新假红 —— 另一个改动。

## [1.98.0] - 2026-12-13

**这一版补的两样东西都有一个共同点：它们看起来都已经被看着了 —— 一篇文档缺了 7 节，两条注释声称有测试守着、其实零断言。** `docs/ARCHITECTURE.md` 从 80 节补到 **87 节**（+157 行，§1–§80 一个字都没动）；从 v1.87.0 到 v1.97.0 的 11 个版本里，一批方法论级别的发现一条都没写进去。产品代码一个字节没动：本版改的是文档和测试（`client.js` / `index.js` 都不在 `git status` 里）。最讽刺的一处是这篇文档自己 —— **讲「闸门看不见它自己」的那一节，正是靠人眼才被发现的**：`docs-check` 的 8 类判据全在核「引用了什么 / 写了什么数」，没有一类核「章节覆盖了哪些版本」。测试 432 → 435 条（+3），断言 +16。

### Added

- **`docs/ARCHITECTURE.md` 新增 §81–§87（157 行纯新增）。** 七节标题都是一句可复用的中文断言 + 斜杠后英文，**不含版本号**：
  - `§81 一条永远不可能变红的断言 / An assertion that can never turn red`
  - `§82 临界值本身从没被测过 / The threshold itself was never tested`
  - `§83 豁免必须自带一个会重新打开的开关 / An exemption must ship with its own revocation`
  - `§84 闸门看不见它自己 / The gate cannot see itself`
  - `§85 一份磁盘数据，两个答案 / One disk, two answers`
  - `§86 守卫要读屏幕上那个值 / The guard must read the value on screen`
  - `§87 能筛候选的判据不是判据 / A filter is not a verdict`
- **先归纳写法、再动笔。** 动笔前读了 §78/§79/§80 三节：标题是一句可复用的断言（多为反直觉对照），正文骨架 =「现象（具体版本 + 实测数字）→ 2~3 个『第 N 个论点』引用块 → **可复用的判断**（加粗一句一般化结论）→ 落地（文件 / 行号 / 数字变化）」，每节 20~30 行；80 节**全部**含「可复用的判断」段，没有一节是事件报告。新增的 7 节照这个骨架写 —— 否则它会退化成「这一版又修了什么」，而那种东西 CHANGELOG 里已经有了。
- **6 条候选被明确判为「不够格」，一条都没收。** 阳性对照 → §37 已写「阳性对照是『全部 0』的前提」；200+0 字节空响应 → §51 + §31 已覆盖；历史快照不改 → §79 已写「历史结论只加标注、不覆盖」；环境事实写成产品行为 → §22 + §24 已覆盖；假 100% 覆盖率 → 与 §37 同病（工具输出比它做的事好听），建议作 §37 的追加句；过时前提 → 与 §24 + §25 重叠。**宁缺毋滥：重复的「新节」比缺节更坏 —— 它让目录看起来更全，实际更难读。**
- **每节都写了「分工段」**（§81 对 §55 / §37 / §78，§86 对 §29），说明「这一节和旁边那几节不是同一件事」。不写分工，读者会把新节当成旧结论的重述 —— 那等于白写。
- **`test/logic.mjs` 新增 `test 433` ~ `test 435`（+3 条用例）与断言助手 `assertNonLayoutFocusRing`（`:8909`）。** 钉住 `.gt-sessions-list:focus-visible`（`:8942`）与 `.gt-row:focus-visible`（`:8949`）两条规则的同一套契约：环必须真的可见（有宽度 > 0 的 outline，或非 none 的 box-shadow）、颜色必须走 `var(--dsw-…)`、只允许 `outline*` / `box-shadow`、`outline-offset` 必须存在且取负值。
- **`test/apps-host.mjs` 新增 4 条 kind 闸门断言（534 → 538 ok）。** 先立正对照（`kind: 'tool-result'` 出 1 行、`name` / `isError` 原样带到行上），再喂三种被整行丢掉的 kind（无 kind / `'tool'` / `'tool-call'` 各 0 行），最后钉 `'command'` 能出 1 行但走 xref 分支、丢掉 `argsRaw` 与 `isError`（与 tool-result 不是同一条路）。

### Changed

- **① 两条注释是假哨兵，修的是测试不是注释。** `client.js:4749-4752` 的注释称「`test 323` 是 `.gt-sessions-list:focus-visible` 的哨兵」，实际 `test 323` 只扫 `allUnsetClasses()` 里那 5 个类，而这条规则根本没有 `all:unset` —— 隔离副本里四种变异（删 `outline-offset` / 改成 `:2px` / 加 `padding:2px` / 整条规则删除）**全部 PASS 432/432**。`index.js:1752-1755` 的注释称「无 `kind` / `tool` / `tool-call` 会被整行丢掉，测试过」，实际**没有任何测试喂过这三种 kind**（`grep` 只命中注释本身），放宽该 gate 之后 logic 432/432 + apps-host 534 ok 全绿。
- **修法里有一个判断值得写下来：没有把这两个类塞进 `allUnsetClasses()`。** 它们本来就没有 `all:unset`，塞进去只会让 `test 319` 的扫描集合撒谎 —— 那不是补钉，是给旧断言找一个更省事的出口。改成独立的 `assertNonLayoutFocusRing(selector)`，只对这两条规则单独钉契约，`test 319`–`323` 的语义一个字没动。
- **② 先核实「注释描述的行为就是当前行为」，再决定改哪边。** `index.js:1752-1755` 说的 kind 闸门确实存在（真闸门在 `client.js:3828`：只有 `turn-max-tokens` / `unknown` 放行），所以注释是对的、缺的是测试 —— 于是补一条真喂这三种 kind 的用例，而不是把注释删掉了事。**注释与测试不一致时，先分清是协议过期还是保护缺失；补上保护比划掉声明难，但后者只是把问题藏进下一版。**
- **③ 顺带补了同类缺口 `.gt-row:focus-visible`（`test 434`）。** 它同样没有 `all:unset`、同样一条断言都没有，只是当初没人给它编一句「有测试守着」，所以从没被当成问题 —— **有哨兵注释的缺口会被抽查，没有注释的缺口连被怀疑的机会都没有。**
- **④ 历史段落一字未改。** v1.97.0 及更早段里的「432/432」「534 ok」是当时的事实 —— 改它才是伪造。

### Verified

- **`node scripts/check-doc-refs.mjs` → 「引用 255 处 / 定义 87 节（最大 87）→ 悬空 0」、C2 / C3 全绿、结论通过、exit 0** —— 87 节连续，没有 88，也没有断号。
- **`node test/logic.mjs`：写本段之前 `PASS extras 435/435`、exit 0；写入之后 434/435，唯一红的是 `test 424`** —— 顶部版本 1.98.0 先于 `package.json` 的 1.97.0 与最新 tag v1.97.0 前进，闸门 F3（顶部版本 == `package.json` == 最新 tag）因此红。这是发布流程的预期中间态：本版没有为了让 F3 变绿去改 `package.json`，也没有把这一段藏到别处。
- **`node test/apps-host.mjs` → 538 ok / 0 FAIL、exit 0**（534 → 538；新增的 4 条全绿，且正对照先立住 —— 若只看「0 行」的三个 kind，用例自己写坏了也是绿的）。
- **`node scripts/docs-check.mjs` → `RESULT=passed`、失败 0 条 / 警告 0 条；`node scripts/lint-css-geometry.mjs` → `CSS-GEOMETRY=ok  (0 条警告)`；`node scripts/pii-scan.mjs` → 扫描 41 个文件 0 条命中、`PII clean`** —— 都没有回退。
- **`node test/fresh.mjs` 31 ok、`node test/examples.mjs` 34 ok、`node scripts/audit-sort-keys.mjs --self-test` 18/18**，逐条 exit 0。
- **变异全部变红（隔离副本里做，每条单跑全量测试；CONTROL 基线先跑一遍证明探针不空转）**：

```
删 outline-offset        -> 1 红（433）    改 :2px               -> 1 红（433）
加 padding:2px           -> 1 红（433）    整条规则删除          -> 1 红（433）
.gt-row 加 padding       -> 1 红（434）
放宽 client.js:3828      -> logic 1 红（435）+ apps-host 1 FAIL
CONTROL 基线             -> 0 红 0 FAIL
```

- **断言 2401 → 2417（+16，按 `assert.*` 调用点静态计数）。** 与 §82 里记的「2361 → 2403」绝对值差 2 条，是口径差（是否把断言助手内部的 `ok(` 计进总数），**增量一致**；断言总数没有运行时计数器，这是本版能给的最诚实的数法，见已知限制 1。
- **如实记下 `--pre-tag` 的检查对象。** `package.json` 仍是 1.97.0（本版只允许改 `CHANGELOG.md`），所以 `npm run changelog:pre-tag` 检查的是 **1.97.0 那一段**、不是本段：P1–P3 全过、`PRE-TAG=PASS`，P4 只提示「该段不是 CHANGELOG 里最新的一段」（只提示、不挡）。为了不让「新段自己没被闸门看过」含糊过去，在仓库之外的一份临时副本里只把 `package.json` 版本改成 1.98.0 再跑一次 `--pre-tag`：P1–P4 全绿 → `PRE-TAG=PASS`。
- **`git status --short` 只有 `docs/ARCHITECTURE.md`、`test/logic.mjs`、`test/apps-host.mjs` 与 `CHANGELOG.md`** —— `client.js` 与 `index.js` 不在其中，产品代码一个字节没动。

### 已知限制

1. **7 节里的实测数字全部取自 CHANGELOG 原文**，没有在运行时重跑（行号逐条用 `grep` 核对过）；本段自己引的 87 节 / 435 / 538 / 2417 是当场跑出来的，但更早的版本数字（如 v1.95.0 的 519 → 534、v1.97.0 的 2361 → 2403）只是抄录，与它们的原始计数口径可能仍有小幅出入；断言数按 `assert.*` 调用点静态计数，仓库里没有运行时断言计数器。
2. **§81 开头加了一句「口径说明」**（行号是 v1.97.0 的快照，定位以符号名为准），因为文首原本声明不给行号 —— 这是**有意打破**原有约定；写在这里，是为了不让它悄悄发生。
3. **只抽查了哨兵注释，没有全量核对** —— 代码里还有数十处「test XXX」引用，本次只验证了 2 处真的失效（其余抽查的对得上）；没被抽到的那些仍然是「未知」，不是「已确认有效」。
4. **「章节覆盖了哪些版本」这个判据仍未加进 `docs-check`** —— 本版补的是内容，不是闸门；下次再漏 11 个版本，同样抓不到。

## [1.97.0] - 2026-12-13

**上一版量的是 226 个单点变异；这一版量的是它量不到的两件事：把两处耦合代码同时改坏（组合变异，两个切片共 37 组：27 + 10），以及从 20 个「单点改坏、测试照样全绿」的变异里捞出 7 个真边界，补上「临界值本身 + 临界值两侧」。** 产品代码一个字节没动，所有变异都在 `fs.cpSync` 出来的临时副本上做（副本含 `.git`，每条单跑全量测试），仓库里 `client.js` 不在 `git status` 里。两个结论都和直觉相反：自然耦合对里「两处 bug 互相掩盖」**0 组**；而本版最初写下的那条判据**本身是错的**，它只能用来找候选。测试 425 → 432 条（+7），断言 2361 → **2403**（+42）。

### Added

- **7 条边界用例（`test 426` ~ `test 432`），每条都钉「临界值本身 + 两侧」。** 42 个单点变异里有 20 个「改了代码却全绿」，其中 6 个是真边界没被钉住，逐个补；补法统一是「临界值本身 + 临界值两侧」，只测一侧等于只挡住一半改法：
  - **60 秒 / 60 分**：`client.js:2113` `formatSpan`、`:2116` `m < 60`、`:1990` `relativeTime` —— `test 426` 钉 59s / 1m 00s、59m 59s / 1h 00m、59 分钟前 / 1 小时前。
  - **`ratio` 0.67**：`client.js:2195-2196` `if (ratio <= 0.67) trend = "slowing"` —— `test 427`，与同组的 `1.5` 那条一起钉住两侧。
  - **`successRate` 0.7**：`client.js:2279` `else if (successRate < 0.7) verdict = "failing"` —— `test 428`。
  - **`kinds = 1`**：`client.js:2423` —— `test 429`（`retrySummaryText`）。
  - **`count = 3`**：`client.js:2366` —— `test 430`（`subagentDispatchStats` 的 `comparable`）。
  - **秒数 = 10（两位数补零）**：`client.js:2116` / `:2119` / `:2476` —— `test 431`，`formatSpan` 的秒/分与 `clockHms` 的秒/分/时各钉两侧。
- **顺带发现并补上第 7 个同类边界：`tokenRatio < 0.7`（空转判定）也没被钉住** —— `test 432`，两侧同时要求「样本不足必须仍 `unknown`」，不许因为跨过阈值就冒充有结论。
- **断言数 2361 → 2403（+42）。** 原有断言一条没删，全部是「在既有用例内加强」加上这 7 条新用例；`testExtra` 计数 425 → 432。

### Changed

- **那条判据从「结论」降级成「启发式」。** 原写法是「单 A 红 + 单 B 红 + 组合绿 = 缺陷」，它既有逻辑漏洞，又和同一份文档里「这类属于真正的等价变异」的定义自相矛盾。正确写法：`单 A 红 + 单 B 红 + 组合绿` 只用于**找候选**；要判成缺陷，必须额外证明「组合实现与原实现在整个定义域上**不**可观察等价」。
- **比较面的三条修正。** ①「相同」必须在**整个定义域**成立（形式化证明，或超出测试集的差分），只比测试用例那几组是循环论证；②比较必须覆盖**全部可观察副作用**（返回值 + 入参是否被改 + 外部状态写），且用**引用级 `===`** —— `JSON.stringify` 判不出 `{seq: undefined}` 与 `{}`，也判不出「同值不同引用」；③「输出全同 ⇒ 同一程序」**只对纯函数成立**，有副作用时返回同 ≠ 行为同。
- **关键案例 G2（seq 降序 × 输出反向遍历）：看着像「互相掩盖」，独立验证证明是等价变异。** 单改 A 红 6 条、单改 B 红 6 条、A+B 组合红 0 条。独立验证用引用级 `===` 比较、5011 组输入（含 5000 组随机 fuzz）：**0 差异**；阳性对照拿同一探针对单 A / 单 B 各报 **4518 处差异**，证明探针没有空转；再加结构性论证 —— Map 键唯一 ⇒ `seqs` 无并列 ⇒ 降序再反向遍历 ≡ 升序。**两个实现不同的 bug 如果产生完全相同的输出，那它们在可观察语义上就是同一个程序；测试全绿是对的 —— 测试该验证「行为」，不是「实现」。**
- **等价变异如实记为等价变异，不给它编断言。** `S19` 的 `<= → <`（`ratio` 0.67）：`ratio = Math.round(x * 10) / 10` 只有一位小数，`0.67` 永远不可能出现，两种写法结果完全相同 —— **任何断言都咬不住它**。改用**可达窗口** `(0.6, 0.7]` 钉住阈值挪动：`0.6 → slowing`、`0.7 → steady`，阈值挪到 0.6 或 0.7 立刻红。
- **一处单向掩盖值得记下：`P2/P3` 里 S4（`round → floor`，单点红 1 条）+ S5（`toFixed(0)`，单点红 3 条）→ 组合后红 3 条，只剩 S5 那三条。** 一处失败被另一处吃掉，但整组仍然是红的（不是全绿），所以不是缺陷；它提醒的是「组合变异红几条」≠「每个变异都被独立钉住」。
- **历史段落一字未改。** v1.96.0 及更早段里的「425/425」「534 ok」是当时的事实 —— 改它才是伪造。

### Verified

- **`node test/logic.mjs`：写本段之前 `PASS extras 432/432`、exit 0；写入之后 431/432，唯一红的是第 424 条** —— 它在真仓库上跑完整性检查并要求 exit 0，红的原因正是顶部版本闸门 F3（顶部 1.97.0 先于 `package.json` 的 1.96.0 与最新 tag v1.96.0 前进）。这是发布流程的预期中间态：本版没有为了让 F3 变绿去改 `package.json`，也没有把这一段藏到别处。
- **`node test/apps-host.mjs` → 534 ok / 0 FAIL、exit 0**（与上一版持平）。同时记下一件本版没有改变、但必须写明的事：24 个 `client.js` 数值变异在该套件上**全部 534 ok**，即它对这个数值块零覆盖，唯一的关卡是 `test/logic.mjs`。
- **`node scripts/lint-css-geometry.mjs` → `CSS-GEOMETRY=ok  (0 条警告)`；`node scripts/docs-check.mjs` → `RESULT=passed`、失败 0 条 / 警告 0 条；`node scripts/pii-scan.mjs` → `PII clean`** —— 都没有回退。
- **`node test/fresh.mjs` 31 ok、`node test/examples.mjs` 34 ok、`node scripts/audit-sort-keys.mjs --self-test` 18/18**，逐条 exit 0。
- **变异验证（隔离副本含 `.git`，每条单跑全量测试）**：M1a / M1b / M1c / M1d 各红 1 条（426）、M2c 红 2 条、M3 红 1 条（428）、M4 红 1 条（429）、M5 红 1 条（430）、M6a / M6b / M6c 各红 1 条（431）、M7 红 1 条（432）—— 7 条新用例每条都有能咬住它的变异，不是「加了但咬不住」。
- **组合变异 37 组的账**：自然耦合对里「两处 bug 互相掩盖」0 组；唯一像的那组 G2 按上一节的办法验成等价变异（5011 组输入 0 差异，阳性对照 4518 处）。
- **`git status --short` 只有 `test/logic.mjs` 与 `CHANGELOG.md` 两个修改** —— `client.js` 不在其中，变异全部发生在临时副本里。
- **如实记下 `--pre-tag` 的检查对象。** `package.json` 仍是 1.96.0（本版只允许改 CHANGELOG.md），所以 `npm run changelog:pre-tag` 检查的是 **1.96.0 那一段**，不是本段：P1–P3 全过、`PRE-TAG=PASS`，P4 只提示「该段不是 CHANGELOG 里最新的一段」（只提示、不挡）。为了不让「新段自己没被闸门看过」含糊过去，在仓库之外的一份临时副本里只把 `package.json` 版本改成 1.97.0 再跑一次 `--pre-tag`：P1–P4 全绿（三节齐 + `### 已知限制`、正文 3900+ 字、是顶部段）→ `PRE-TAG=PASS`。

### 已知限制

1. **组合变异只覆盖两段**（`client.js` L1200-2500 的数值逻辑 + L5000-7000 的树合并）—— 其余部分没做组合变异，那部分「两处同时改」目前一个数据点都没有。
2. **「等价」的证明是采样 + 结构性论证，不是形式化证明** —— 5011 组输入（含 5000 组随机 fuzz）覆盖不到全定义域；换一组输入，结论在原理上仍可能翻。
3. **`apps-host` 对数值块零覆盖这一事实没有改变** —— 本版只补了 `test/logic.mjs`，没给 `test/apps-host.mjs` 加数值用例；数值回归仍然只有一套测试兜住。
4. **`client.js` 里那段 `.replace(/\.0$/, "")` 仍是死代码** —— 穷举 20001 个值确认 `Math.round(x*10)/10` 的字符串永不带 `.0`；本版没删（删了会改变 diff 历史且无收益），测试只钉「可观察的输出形状」，钉不住这段代码的存在。

## [1.96.0] - 2026-12-13

**这一版把变异测试这把尺子从 `test/apps-host.mjs` 挪到 `test/logic.mjs` —— 上一版量的是 450 条运行断言，这一版量的是 2285 条。** 方法照旧：4 个并行切片各负责一段行区间（1199-2880 / 2881-4500 / 4501-6100 / 6101-8577），把仓库 `fs.cpSync` 到系统临时目录（排除 `.git`），在副本上**改坏 `client.js`**，看断言会不会变红；仓库里的 `client.js` 全程一个字节没动。共做 226 个变异，挖出 26 条「改了代码却不红」的断言：分布 12 / 9 / 4 / 1，其中 8 条同一个根因（`buildJsonExport` 值级零覆盖），还有一条是上一版自己刚写的 `test 425`。修的时候原有断言一条没删 —— 断言数 2285 → 2361（+76 条），`testExtra` 数不变（426），全部是在既有用例内加强。

### Added

- **`buildJsonExport` 的值级断言（8 条同一根因）。** 这个函数是「冻结契约」，但原断言只验了键名和 `typeof`：`topTools` 恒 `[]` 也不红（`forEach` 没有长度守卫 = 真空真）、`events.time` 恒 `null`、`isError` 取反、`lane.label` 恒 `null`、`history.noMore` 恒 `false` —— 五种变异全部 0 失败。现在按 fixture 真实值逐项钉死：`stats` 的 `events` / `lanes` / `errors` / `spanMs` 与 `topTools` 的 `name:count` 序列、`events` 的 `time` / `seq` / `isError` 逐行映射、`lanes` 的 `label` / `color` / `index` / `running` / `events` / `startMs` / `endMs` 七个数组、`history` 五值透传；所有 `forEach` 前都先加长度守卫（`Array.from(...).length === 5` 之类），空数组不再恒真。
- **调用方算好的 `stats` 必须被采用。** 原来「内部 recompute 覆盖了调用方全量统计」不会红；现在传一份明显不同的 `stats` 进去，`outForged.stats` 必须逐字等于它。
- **`generatedAt` 两条路径都有人管。** 原来只验「是字符串且可解析」，实现恒取 `new Date()` 也不红。现在调用方给了就必须逐字用它（`strictEqual`），没给时才回落到当前时间、且仍须是可解析的 ISO 时间。
- **`test 244` 补两个不同预算数**（`scanned: 50` 与 `1731.9`）。原来唯一正例只有 `scanned: 200`，把 `{ n: Math.floor(n) }` 写死成 `{ n: 200 }` 全绿；现在中文 / 英文各红一条，写死任何一个数字都会红，`1731.9` 还顺带钉住「按 floor 显示、不许带小数」。
- **`test 425` 改用 `--pre-tag --json`。** 原来只读 `counts.unmatched`、从不请求 `--json`，而 `PRE-TAG=PASS` 在非 strict 下恒真（`failed = fails>0 || (strict && warns>0)`）。现在直接咬 JSON：`mode`、`preTagWarn.counts`（matched / exempt / audited / selfref / unmatched）、`warns` 恰好两笔真未匹配、`selfRecorded` 单独只含那一笔自指提交，再加 `--strict` 下 exit 1 的语义。
- **补 fixture 让 8 个原本被遮蔽的变异能变红**：5 次 start + 6 份 tokens（`tokenRatio` 算得出来但样本不足必须仍 `unknown`）、非 `null` 的原始值（数字 / 字符串 / 布尔 / 带字段的函数 / 带 `total` 的数组）、`400ms` 亚秒级（必须说「1 秒」，绝不许「0 秒」）、并列 `durationMs`（必须留先遇到的那条）、`.gt-canvas` 规则块找不到时不许空转、未知 `kind` 必须退化成旧格式键。

### Changed

- **恒真断言换成真的判据。** `assert.ok(!/gt-effect\[data-verdict="healthy"\]/.test(el.props.className))` 的被测对象是 JSX 类名串 `"gt-legend-hint gt-effect"`，**永远不可能含 CSS 选择器语法** —— 给它加 `[data-verdict="healthy"]` 也不红；注释说「验证 CSS 警示色」，实际什么都没验证。判据搬回 CSS 源码：`.gt-effect[data-verdict="…"]` 的选择器集合必须恰为 `churning` / `failing`；另加「基色是中性 token」与「类名里不许塞选择器语法」两条。
- **`test 296` 的单调性同样恒真。** 先 `Set` 去重、再取每档首次出现的下标比较 —— `uniq` 本来就按首次出现构造，那个下标序列结构上必然递增，620 与 560 两条对调照样全绿。改成直接比原始序列（源码顺序必须从宽到窄），并要求两档撤的不是同一个选择器（否则其中一档是死规则）。
- **`test 272c` 只认 `min-width` 会漏。** 定宽写成 `width` / `max-width` / `flex-basis` / `inline-size` / `flex:0 0 60px` 的都能溜过去；改成「所有定宽写法 + `flex` 简写里的定长基值」一起认。
- **`HEAVY_MAX_ROWS` / `HEAVY_NODES` 那条期望值取自被测代码同一个常量 —— 只验了接线，没验值。** 本版只记录、没改成字面量：改成字面量会把「常量的未来调整」变成两处必须同步，那是另一种问题；这一条留作已知缺口，不在本版翻身。
- **等价变异如实说明：`client.js` 里那段 `.replace(/\.0$/, "")` 是死代码。** `Math.round(x*10)/10` 的字符串永不带 `.0`，删掉没有任何可观察差异 —— 这是唯一保持全绿的变异。测试里写了注释说明为什么不为它编断言，改为把「可观察的输出形状」逐档钉死（1 / 2 / 3 / 5 / 10 / 24 小时都不许出现 `.0`）。
- **历史段落一字未改。** v1.95.1 及更早段里的「425/425 / 534 ok」是当时的事实 —— 改它才是伪造。

### Verified

- **22/23 变异变红，且对照实验证明旧测试「全盲」**：

```
验证A：{n: Math.floor(n)} -> {n: 200}       红 1 条（244 的 zh50 断言）
      对照：同一变异 + HEAD 版 test         PASS 425/425  <- 旧断言完全看不见

验证B：unmatched -> unmatched || selfref     红 1 条（425 的 warns deepEqual）
      对照：同一变异 + HEAD 版 test         PASS 425/425  <- 旧断言完全看不见
```

- **`node test/logic.mjs`：写本段之前 `PASS extras 425/425`、exit 0；写入之后 424/425，唯一红的是第 424 条**（它在真仓库上跑完整性检查并要求 exit 0，红的原因正是 F3：顶部版本 1.96.0 先于 `package.json` 的 1.95.1 与最新 tag v1.95.1 前进，闸门 F3（顶部版本 == package.json == 最新 tag）因此红。这是发布流程的预期中间态：本版没有为了让 F3 变绿去改 `package.json`，也没有把这一段藏到别处。
- **`node test/apps-host.mjs` → 534 ok / 0 FAIL、exit 0**（与上一版持平）。
- **`node scripts/lint-css-geometry.mjs` → `CSS-GEOMETRY=ok  (0 条警告)`；`node scripts/docs-check.mjs` → `RESULT=passed`、失败 0 条 / 警告 0 条** —— 都没有回退。
- **`node test/fresh.mjs` 31 ok、`node test/examples.mjs` 34 ok、`node scripts/audit-sort-keys.mjs --self-test` 18/18、`node scripts/pii-scan.mjs` → `PII clean`**，逐条 exit 0。
- **如实记下 `--pre-tag` 的检查对象。** `package.json` 仍是 1.95.1（本版只允许改 CHANGELOG.md），所以 `npm run changelog:pre-tag` 检查的是 1.95.1 段：P1–P3 全过、`PRE-TAG=PASS`；P4 会提示「该段不是 CHANGELOG 里最新的一段」（只提示、不挡）。
- **隔离副本的证据留在仓库状态里**：`git status --short` 只有 `test/logic.mjs` 与 `CHANGELOG.md` 两个修改；`client.js` 不在其中 —— 变异全部发生在临时副本里。

### 已知限制

1. **226 个变异是取样，不是 2285 条逐条变异。** 每个被测对象取 1~2 条代表断言；没被筛中的断言可能仍然是弱断言 —— 筛法是启发式，漏筛就是没查到。
2. **没做组合变异**（同时改两处）。单点变异能红，不代表两处同时改也在监视下；能挡住一种改法，不保证挡住另一种。
3. **有一个等价变异未被消除。** `client.js` 里那段 `.replace(/\.0$/, "")` 是死代码，删掉行为不变；测试只能钉住**可观察的输出形状**，钉不住这段代码的存在。
4. **CSS 布局事实仍在 vm 沙箱里量不出。** 那些源码字面量契约只能验「规则还在」，验不了「渲染真的不溢出」。

## [1.95.1] - 2026-12-13

**补丁版：v1.95.0 的 tag CI 红了，而 `main` 分支的 CI 是绿的 —— 同一份代码、两个环境、两种结论，说明红的是「测试对环境的假设」，不是产品逻辑。** 两条断言把一条**环境事实**（「`node` 在 PATH 上」）写成了**产品行为**（「放行 PATH 名是对的」）。产品代码一个字节没动：`isOnPath` 探不到就返回 false、`resolveExeTarget` 于是返回 null、路由报 400 `missing-exe` —— 这是安全默认值（宁可说找不到，也不谎报启动成功）。错的是测试：它把「本机能跑通」当成了「哪都能跑通」，于是本地永远绿、tag CI 永远红。版本号进 PATCH 位而不是 MINOR，因为修的是测试对环境的假设，不是新能力。

### Added

- **`test/apps-host.mjs` 新增 `onPathProbe`：先探测环境，再决定测不测。** 两条断言（`launch：PATH 名（不含分隔符的 exe target）仍放行 → 200`、`launch：裸 PATH 名在 PATH 上（node）→ 200（探测不能误杀正常条目）`）都以「`node` 在 PATH 上」为前提；现在探得到就断言，探不到就走 `[SKIP]` 分支并显式记账 `ok('[SKIP] …', true, 'skip')`，不静默通过。
- **探测机制必须与 `index.js` 的 `isOnPath` 是同一套。** Windows 用 `spawnSync('where', [name], …)`、POSIX 用 `spawnSync('command', ['-v', name], { shell: true })` —— 换成「更聪明」的探测（自己扫 PATH 目录）会造出「测试探得到、产品解析不到」的自相矛盾，断言换个环境照样假红。刻意**不复用** `index.js` 的实现（它没有导出）：测试要能独立说出这个环境事实，而不是「产品怎么说就怎么信」；代价是两份实现重复，见已知限制 2。
- **`[SKIP]` 沿用仓库里 zstd 那两条「环境不支持就如实跳过」的记账思路**（那两条打 `[skip]` 行，这里用 `ok('[SKIP] …', true, 'skip')`），从输出里能区分「跳过」和「通过」。

### Changed

- **`LAUNCH_BRANCH_FIXTURE` 的 `exe-proj` 改用本进程自己的可执行文件（`process.execPath`），不再写裸名 `node`。** 那条断言测的是「项目级 `argv` / `launched` 字段」，本来就和 PATH 无关；用 PATH 名把两个不相干的关注点绑在一起，CI 上一触发就**连坐 4 条**断言（实测红的是 `launch①：exe + 项目级 → 200 且 ok=true` 与 `launched.app` / `launched.project` / `launched.path` 三条）。`process.execPath` 是本进程自己的可执行文件、绝对路径必存在，而 `launched.path` 报的是项目文件路径，与 exe 用哪种写法无关。
- **产品代码不改。** `index.js` 的 `isOnPath` / `resolveExeTarget` 一行没动：探测不到就不放行是正确的安全默认值，改它等于把「环境差异」掩盖成「产品行为」。
- **历史段落一字未改。** v1.95.0 及更早段里的「534 ok / 0 FAIL」是当时本机的事实 —— 改它才是伪造。

### Verified

- **`node test/apps-host.mjs` → 534 ok / 0 FAIL / 0 SKIP / exit 0**（本机 `where node` 找得到）。
- **模拟「探测不到」的环境 → 534 ok / 0 FAIL / 2 SKIP / exit 0。** 在仓库副本里把 `onPathProbe` 恒返回 `false`（等价于 `where` 找不到任何东西）：两条 `[SKIP]` 断言按设计记账，**`FAIL=0` 正是 CI 上不会再红的直接原因**。
- **同一模拟反过来钉住根因。** 副本里把 `isOnPath` 也恒返回 `false`、测试文件退回本次修改之前：**528 ok / 6 FAIL**，其中 2 条正是报告里的 PATH 断言（`status=400 {"ok":false,"code":"missing-exe","message":"找不到可执行文件：node"}`），另 4 条是 `exe-proj` 连坐 —— 与「环境差异只在 tag CI 上暴露」的现场对得上。
- **`node test/logic.mjs`：写本段之前 `PASS extras 425/425`、exit 0；写入之后 424/425，唯一红的是第 424 条** —— 它在真仓库上跑 `--json` 并要求 exit 0，而顶部版本 1.95.1 已先于最新 tag v1.95.0 前进，闸门 F3（顶部版本 == package.json == 最新 tag）因此红。这是发布流程的预期中间态：本版没有为了让 F3 变绿去改 `package.json`，也没有把这一段藏到别处。
- **`node scripts/lint-css-geometry.mjs` → `CSS-GEOMETRY=ok  (0 条警告)`；`node scripts/docs-check.mjs` → `RESULT=passed`、失败 0 条 / 警告 0 条** —— 都没有回退。
- **`node test/fresh.mjs` 31 ok、`node test/examples.mjs` 34 ok、`node scripts/audit-sort-keys.mjs --self-test` 18/18、`node scripts/pii-scan.mjs` 41 个文件 0 条命中 → `PII clean`**，逐条 exit 0。
- **如实记下 `--pre-tag` 的检查对象。** `package.json` 仍是 1.95.0（本版只允许改 CHANGELOG.md），所以 `npm run changelog:pre-tag` 检查的是 1.95.0 段，P4 会提示「该段不是 CHANGELOG 里最新的一段」（只提示、不挡，`PRE-TAG=PASS`）。为了不让「新段自己没被闸门看过」含糊过去：在仓库副本里只把 `package.json` 版本改成 1.95.1 再跑一次 `--pre-tag`，P1–P4 全绿（该段 4 个小节齐、正文 2800+ 字、是顶部段）→ `PRE-TAG=PASS`。

### 已知限制

1. **没有在真实 GitHub runner 上验证过这次修复。** 只做了「探测恒 false」的分支模拟；真实 runner 上 `where node` 的具体行为（含它对 PATH 的搜索范围）仍未实测 —— 修复的判据是「探不到时不再假红」，不是「runner 上一定探得到」。
2. **`onPathProbe` 与 `isOnPath` 是两份独立实现。** 机制相同但代码重复：将来只改一处、忘另一处，就会重新引入「测试与环境不一致」的假红或假绿；没共享代码是因为 `index.js` 不导出该函数。
3. **`[SKIP]` 会让通过数看起来一样（534）。** 本机 0 SKIP、模拟 CI 2 SKIP，两者都报 534 ok；不读 SKIP 计数的人分不出「两条真跑了」和「两条被跳过了」。

## [1.95.0] - 2026-12-13

**这一版查的不是代码里的缺陷，而是测试本身的缺陷 —— 一条永远不会红的断言，和有它的差别只是「看起来更有保障」。** 手法是变异测试：把整个仓库 `fs.cpSync` 到系统临时目录（排除 `.git`），在副本上把 `index.js` 改坏，看断言会不会变红；仓库里的 `index.js` 全程一个字节没动（`git hash-object` 前后同一个哈希，`git status` 里也确实没有它）。结果在 `test/apps-host.mjs` 找到三处「关键维度上永远红不了」的断言，最值得修的是 `/apps` 与 `projects[]` 的展示字段整体零值断言 —— 九个 app 的 `label` / `color` / `glyph` / `note` / `hasIcon` / `kind` 全部换成假值，仍然 0 失败。修的时候原有断言一条没删，运行断言 `519 → 534`（+15）。

动手前先排掉两个最像的方向，结论都是不用改：`ok(..., true, ...)` 恒真全仓只有 2 条，且都在 `[SKIP]` 分支里（Node < 22.15 没有 zstd API 时如实跳过解压热路径，不是伪造通过）；`assert.ok(true)` 全仓 0 条。

### Added

- **`projects[]` 三层断言：长度守卫 → 键名 → 逐值。** 原断言只有一条键名比较 `(sw.projects || []).every(p => Object.keys(p).sort().join(',') === 'hasPath,id,label')`，四种变异全部 0 失败：`projects: []`（空数组让 `.every()` 真空真）、`hasPath: false`、`id: "zzz-"`、`label: ""` —— 只有「删掉一个键」才会红，也就是说它实际只验证了键名对不对，一个值都没验证。补的三层是：`projects.length === 3` 守卫、键名断言原地保留但外面套上同一个守卫、以及按 fixture 真实值逐项断言 `p1` / `part 1`、`p2` / `part 2`、`p3` / `part 3` 与 `hasPath: true`。
- **`/apps` 九个 app 的逐值断言（一条循环断言，9 次执行）。** 之前这九条的 `label` / `kind` / `color` / `glyph` / `hasIcon` / `note` / `projectCount` 一个值都没比，改成 bogus 值也是 0 失败 —— 整体是「数形状不测值」。现在按 fixture 逐条钉死：`color` 恒为 `#3B82F6`、`glyph` 是 id 前两位大写、没写 `icon` 的必须 `hasIcon === false`、没写 `note` 的必须 `note === ""`，`projectCount` 也逐条对上（solidworks 3 / forma 1 / lancer 1 / badurl 3 / 其余 0）。
- **两条结构断言：`source === "user"` 与 id 顺序。** fixture 是把配置写进用户 `apps.json` 造出来的，`source` 判错会把「读到了用户配置」误判成「读了 example」；id 顺序断言让「删一条 / 调换顺序」也变红，不再只比条数。另补 `forma` 与 `badurl` 的 `projects[]` 逐值断言 —— `badurl` 那三条同时钉住「url 类项目不吃『必须是绝对路径』过滤」这条容易回退的语义。
- **`test/logic.mjs` 一条统计口径注释（不是断言）。** 记下这一轮真的踩到的陷阱：按块 grep 会把 312 / 313 / 316 / 317 这四条误判成「零断言」，实际它们的断言委托给 `planEq()` 助手（25 次调用 = 75 条真断言）。注释里写明「grep 会低估断言数，不要因为看起来没断言就把它们当摆设删掉」。

### Changed

- **两处 `filter(...).every(...)` 改成 `measured.length > 0 && measured.every(...)`。** 变异 `records → null` 时，`list.filter(s => s.records !== null).every(...)` 会把所有人过滤掉，空数组上的 `.every()` 恒真 —— 这两条当时仍绿（另有一些兄弟断言同时会红，所以不是零覆盖，但它们自己零保护力）。加非空守卫后，「全员被过滤掉」这件事本身就会变红；不会假红的依据写进了注释：`burn` 那组 fixture 5 个会话有 4 个能量到，precision 那组 7 行有 6 行。
- **11 个变异逐一落到新断言上，全部变红。** 先是最要命的四个：`projects: []` → FAIL 5、`hasPath: false` → FAIL 3、`app label="bogus"` → FAIL 9、`records: null`（全部）→ FAIL 27（其中 `measured: 0` 正是原来那个真空真点）。附加 7 个：`id` → 17、`color` → 9、`glyph` → 9、`hasIcon` → 9、`kind` → 9、`note` → 9、`project.label` → 3。连同其它可疑项，这一轮一共做了 18 个变异体，全是先按模式筛出可疑项再动手 —— 没有对全部断言逐一变异（见已知限制）。
- **`test/apps-host.mjs` 运行断言 519 → 534，首参写字面量的 `ok(...)` 调用点 507 → 514（同一口径统计）。** 差额对得上：新增 7 个调用点，其中 `app <id>` 那一条在 9 条 fixture 上循环执行，比原来多 8 次运行。原有断言一条没删；两处加强后改了名（新名字里带上「且必须至少量到一个」这类说明），`projects` 的键名比较逐字保留，只加了长度守卫。
- **`test/logic.mjs` 只加注释，断言数与行为不变。** 静态审计（2284 条断言 / 425 个测试）：`doesNotThrow` 29 处，逐处检查全部位于同时带值断言的块内、无一处孤立；纯 truthiness 断言 0 条 —— 结论是健康、0 处需要加强，所以一条断言都没动。这个结论也复查过：用 ±15 行窗口、把 `assert.equal` / `strictEqual` / `deepEqual` 都算作「带值断言」重新扫，29 处仍是 0 例外。
- **历史段落一字未改。** v1.94.0 及更早段里的「519 ok」是当时的事实 —— 改它才是伪造。

### Verified

- **`node test/apps-host.mjs` → 534 ok / 0 FAIL / exit 0**（519 → 534）。
- **`node test/logic.mjs`：写入本段之前 `PASS extras 425/425`、exit 0（本版只加注释，数字没变）；写入之后 424/425，唯一红的那条与下面 F3 是同一件事** —— 它在真仓库上调用完整性检查并期望 exit 0，而 F3 现在因为「顶部版本 1.95.0 先于 tag v1.94.0 前进」而红。不是断言被改坏，也不是本版削弱了它。
- **`node scripts/lint-css-geometry.mjs` → `CSS-GEOMETRY=ok  (0 条警告)`；`node scripts/docs-check.mjs` → `RESULT=passed`、失败 0 条 / 警告 0 条** —— 都没有回退。
- **`node test/fresh.mjs` 31 ok、`node test/examples.mjs` 34 ok、`node scripts/audit-sort-keys.mjs --self-test` 18/18、`node scripts/check-doc-refs.mjs` 三类全绿（悬空引用 0）、`node scripts/pii-scan.mjs` 41 个文件 0 条命中 → `PII clean`**，逐条 exit 0。
- **隔离副本的证据留在仓库状态里**：`git status --short` 只有 `test/apps-host.mjs` 与 `test/logic.mjs` 两个修改；`git hash-object index.js` 与 `git rev-parse HEAD:index.js` 是同一个哈希 —— 变异全部发生在临时副本里，仓库代码没被改过。
- **如实补一句**：`package.json` 仍是 1.94.0，本版没有改它，所以 `npm run changelog:pre-tag` 检查的对象还是 1.94.0 段（P1–P3 全过、`PRE-TAG=PASS`）。本版把 1.95.0 写在它上面，于是两件事：pre-tag 的 P4 会提示「该段不是 CHANGELOG 里最新的一段」（只提示、不挡）；非 `--pre-tag` 模式下 F3（顶部版本 == package.json == 最新 tag）会因为顶部是 1.95.0 而红。这是发布流程的预期中间态 —— 本版没有为了让 F3 变绿去改 `package.json`，也没有把这一段藏到别处。

### 已知限制

1. **只逐条审计了 `test/apps-host.mjs`（534 条运行断言），`test/logic.mjs` 的 2284 条断言没有逐条变异。** 后者只做了静态分布分析（断言形态、`doesNotThrow` 是否孤立、纯 truthiness 计数）—— 那只能发现「形态可疑」，发现不了「逻辑恒真」。
2. **没有对全部断言逐一变异。** 18 个变异体打的是先按模式筛出来的可疑项；没被筛中的断言可能仍然是弱断言 —— 筛法是启发式，漏筛就是没查到。
3. **fixture 里 `note` / `icon` 本就没有非空值，所以只能钉默认值**（`""` / `false`）。这两个字段的**非空取值路径仍然没有断言覆盖** —— 本版修的是「把值改坏也会红」，修不了「fixture 里压根没有这个值」。
4. **变异测试证明的是「断言对这类改动敏感」，不等于覆盖率完整。** 能挡住一种改法，不保证挡住另一种；「11 个变异全红」是一组具体改动的结论，不是「这些字段已经测透了」。

## [1.94.0] - 2026-12-13

**这一版处理的是仓库里剩下的最后三处警告 —— 但其中两处真正的结论是「警告本身是误报」，于是修的是判据，不是样式。** 上一版把 `docs-check` 修到 0 警告，剩下的三处是 `lint-css-geometry` 的 2 条与 `check-changelog-completeness` 的 83 笔。前两条我原本打算各加一个 `min-width:0` 把警告消掉：用 headless Edge 装进真实 CSS 实测四档宿主宽（755 / 400 / 300 / 200），加与不加盒宽**逐像素相同**、可见溢出 0 —— 那不是修复，是把「未验证的风险」换成「虚假的安心」。第三处的 83 笔逐笔核对完 **0 笔真漏记**，却在核对过程里露出两个结构性缺陷：49 笔「未匹配」自己就改过 CHANGELOG（它们本身就是 proof），以及 `--pre-tag` 整段跳过警告、导致每版发布时都不看、于是越积越多。

### Added

- **`MEASURED_EXEMPT`：一张实测豁免表，按整条选择器精确匹配。** 豁免只给「查过且测过」的规则开口子，不算警告，`--strict` 也放过它 —— 差别在于它不是「没查」，是「查过」。每一条必须写全三要素：凭什么说它不会溢出（实测数据 + 出处）、什么改动会让这条豁免失效（父级从 column 改成 row、规则出现显式宽度、删掉 `word-break` 之类）、怎么重新验证（测量手法、视口宽度、指标）。缺任何一项，下一个人就没法判断它是否还成立。
- **两道结构守卫，把「前提变了」变成警告。** `exemptionRejection` 在规则出现显式宽度或必需声明缺失时，自动让对应豁免失效并转回警告 —— 实测：`.gt-body` 一旦钉死 `width`、`.gt-sessions-state` 一旦丢掉 `word-break:break-word`，都照常报。另加 `deadExempt`：豁免表里指向不存在选择器的条目会被点名，防止改名之后豁免静默变成死的。
- **CHANGELOG 自指豁免（`selfref`）：49 笔「未匹配」不再被当成漏记。** 判据来自一次 `git log --format=%x00%h --numstat -- CHANGELOG.md` 扫全历史：按「这一笔真的改了 CHANGELOG.md，且**新增行数 > 0**」认。之所以要求新增行数 > 0，是因为只删不增的提交（清理、回退）不该被当成「写了记载」。换行重排这类无法用廉价规则识别，注释里写明了为什么这个边界可接受 —— 豁免只替这一笔自己说话，不会替别的提交免检。
- **`--pre-tag` 的当版区间报告。** 原来 `--pre-tag` 在 WARN 层整段 return，等于每版发布时都不看这份报告。现在它照样报，但只报 `prevTag..HEAD` 的当版区间，并单列一行：`[pre-tag] 本版新增：<prevTag>..HEAD 区间 N 笔提交 —— 0 匹配 / 0 豁免 / 0 已人工核过 / 0 自身即 CHANGELOG / 0 未匹配`。这样每版能看见自己新增了几笔，而不是被八十多笔历史累积淹掉。
- **`test/logic.mjs` 4 条（421 → 425）。** 422 自指豁免：自己改过 CHANGELOG 的提交不算「新增未匹配」，单独记为 `selfref`；423 豁免不过度：没改 CHANGELOG 的照报，只删一行的（新增行数 0）也不算已记载；424 基线条目 `e227957` 已移除且不再报「可以移除」（先证明 CHANGELOG 里还引用着它）；425 `--pre-tag` 报「本版新增」而不是整段跳过，计数只覆盖 `prevTag..HEAD`。

### Changed

- **`lint-css-geometry`：2 条警告 → 0 条，改的是判据而不是样式。** 两条都是误报，根因在布局方向而不是数值：`.gt-body` 是 `.gt-root`（`flex-direction:column`）的 flex 项，`min-width:auto` **只在主轴生效**，它在横轴上、宽度由 `align-items:stretch` 决定 —— 加 `min-width:0` 不构成任何约束。`.gt-sessions-state` 更明确：它带 `word-break:break-word`，200 字符**无空格**串实测 `scrollWidth - clientWidth = 0`、文字占宽 −18px（在框内），四档分别折 4/6/8/13 行；**对照组**去掉 `word-break` 后同一串溢出 +530 / +708 / +758 / +808。也就是说真正的守卫是那行 `word-break`，不是缺少的 `min-width`。
- **`check-changelog-completeness`：83 笔 → 34 笔。** 83 笔逐笔核对完 **0 笔真漏记**；组成是 34 笔 `docs: vX.Y.Z` + 2 笔「补 vX.Y.Z 段」+ 7 笔其它 docs + 3 test + 18 feat + 17 fix + 1 perf + 1 截图。其中 49 笔自身即 CHANGELOG 提交，现在单独报一行「自动视为已记载」，不进警告。
- **基线 12 → 10 条。** 删掉 `e227957 (MISSING)`：它现在能被匹配器命中了。删之前先 `grep e227957 CHANGELOG.md` 确认第 3274 行逐字引用了它 —— 能重新匹配上的条目留在基线里只会变成噪音，让「可以移除」的提示永远没人处理。
- **刻意没有改匹配器。** 逐笔核对时复现了第二个根因：提交 `134dcab` 的候选短语「假警报也是一种谎」**在正文里逐字出现**，却因 CJK 片段计数 < 2 而不命中；而候选里的 `v1.32.0` 永远不会命中 —— 切 body 时 `## [1.32.0]` 那一行被切掉了。放宽匹配器正是「为了让数字好看而放宽判据」，所以本版只把两个结构性缺陷修掉，剩下 34 笔按设计就该被人扫一眼（脚本自己的输出也这么写）。
- **历史段落一字未改。** v1.93.0 及更早段里写的「警告 2 条 / 83 笔」是当时的事实 —— 改它才是伪造。

### Verified

- **`node test/logic.mjs`：`PASS extras 425/425`、exit 0**（421 → 425，正好是新增的 4 条）。
- **`node test/apps-host.mjs` 519 ok / exit 0**；`test/fresh.mjs` 31、`test/examples.mjs` 34、`scripts/audit-sort-keys.mjs --self-test` 18/18 —— 逐条 exit 0。
- **`node scripts/lint-css-geometry.mjs` → `CSS-GEOMETRY=ok  (0 条警告)`**（改前 2 条），`--strict` 也 exit 0；`--self-test` **14/14 PASS**。脚本自己的统计：189 条 CSS 规则、其中 10 条 `flex-grow>0`、8 条有 `min-width` 或 overflow 兜底、**实测豁免 2 条**。
- **`node scripts/check-changelog-completeness.mjs` → 34 笔新增未匹配 + 49 笔自身即 CHANGELOG 提交（自动视为已记载）**，`CHANGELOG-COMPLETENESS=PASS`；基线现 10 条，`e227957` 已不在其中。
- **`node scripts/docs-check.mjs` → 8 类全 PASS、失败 0 条 / 警告 0 条**，`RESULT=passed` —— 维持上一版的 0，本版没有让它回退。
- **`check-doc-refs` 三类全绿 / 悬空引用 0、`pii-scan` → `PII clean`。**
- **豁免不过度：可重跑的反证都在自测里。** 把两条的形状照抄、只换选择器（`.gt-body-extra`、`.gt-sessions-state-note`、`.gt-body .gt-child`、`.gt-sessions-state[data-level="warn"]`）→ 全部仍警告（3 条）；用后代组合器与属性选择器也一样不被豁免 —— 说明豁免认的是整条选择器，不是前缀。
- **回退验证（实施时逐项临时改坏再复原）**：清空 CSS 豁免表 → 2 条警告回来、`test/logic.mjs` 的 417–421 全红；把豁免表改成前缀匹配 → 418 立刻红（4 条被误免）；关掉 CHANGELOG 自指豁免 → 未匹配警告回到 **83**、422 / 423 / 425 红。三处都只退一处、其余保持修复状态，红灯位置各不重叠。
- **如实补一句**：`package.json` 仍是 1.93.0，本版未改它，所以 `npm run changelog:pre-tag` 检查的对象是 1.93.0 段（P1–P3 全过、`PRE-TAG=PASS`）。本版把 1.94.0 写在它上面，于是 P4 会提示「该段不是 CHANGELOG 里最新的一段」—— 只提示、不挡；1.94.0 段按同一套规则人工核对过：段存在、`### Added / ### Changed / ### Verified` 齐、正文远超 200 字、位于顶部且版本降序。

### 已知限制

1. **CSS 豁免是人工实测白名单，不是自动判据。** 它的正确性依赖那一次测量的环境（headless Edge、真实 189 条 CSS、四档宿主宽）；换浏览器引擎没有复测，结构守卫只兜「显式宽度 / 必需声明缺失」，兜不住引擎差异。
2. **`--strict` 下 `check-changelog-completeness` 仍然是 FAIL。** 因为还剩 34 笔真的没匹配上；本版没有为了让 strict 变绿而放宽判据 —— 那等于把「未核对」伪装成「已核对」。
3. **换行重排型的「改了 CHANGELOG」无法用廉价规则识别。** 只兜住了「新增行数 > 0」，纯重排会漏判；方向是漏报而不是假绿，但确实没有覆盖。
4. **匹配器的中文分词缺陷未修。** 已复现并记录（`134dcab`、`v1.32.0` 两处），但修它等于放宽判据，本版刻意不做。

## [1.93.0] - 2026-12-13

**这一版只动了一行文档，把挂了十几版的唯一一条文档警告修到 0 —— 但真正被纠正的是我自己的判断：那条警告不是「可以忽略的历史口径」，它一直指向一处该修的地方。** `scripts/docs-check.mjs` 的第 8 类判据（`[8/8] 排序键数`）从 v1.66.0 起就一直在报：`docs/ARCHITECTURE.md` 第 1229 行说「12 个排序键」，而 `index.js` 里 `SESSION_SORT_KEYS` 实际 18 个。十几版里它每次都被当成「历史口径，有意保留」带过去。这一版读完闸门实现才看清：**文档内容没错，是版本标注的位置错了** —— 第 59 节讲的是 v1.52.0 的口径，数字 12 在那份叙述里完全正确；问题在于版本号写在标题**下一行**的引用块里，而豁免规则要求「**同一行**带版本号」。所以修的是标题，不是数字。

### Added

- **标题上的版本标注 `（v1.52.0 口径）`：把一个「人读得懂、机器不认」的位置挪成机器也认的位置。** 改前豁免信息在标题下一行的引用块（「本节是 v1.52.0 的口径（当时 12 个排序键）；现为 18 个，见第 79 节」）—— 人读一眼就知道是历史口径，闸门却是一行一行看的：标题那一行没有任何版本 token，于是被当成「现状宣称」。加上这处标注之后，同一行的版本号让整行进入历史豁免，数字 12 与引用块一个字都不用动。
- **一条与实现逐行对齐的机制说明，而不是「反正它过了」。** 闸门的豁免正则只校验版本号 token 两侧不是数字或点（`(?<![\d.])v?\d+\.\d+\.\d+(?![\d.])`），所以中文全角括号 `（` 夹在中间完全不影响匹配；另一个候选写法 —— 标题改成「排序键比格子多」、把「12 个」挪进 v1.52.0 的正文 —— 反而不被豁免：数量宣称还在标题行、又没有版本号，WARN 照旧。

### Changed

- **标题行 +1 / -1，正文与引用块一字未动。** `git diff` 恰好 `1 insertion(+), 1 deletion(-)`，只改第 59 节的标题行；数字 12 保留 —— 它在 v1.52.0 的叙述里是对的，为了消掉一条警告删掉一个当时正确的数字，等于用另一种失真换绿灯。
- **豁免规则没有放宽。** 本版修的是「这条警告指的那一行」，不是「让闸门别再报这类」：规则仍是「同一行带版本号才算历史口径」。之所以不放宽到「上一行」或「本节开头」，是因为那等于允许「数字在标题、版本在别处」这种结构继续存在 —— 而真错误的形状恰好一样（写了旧数字、没标版本），放宽会把真错误一起放过。
- **纠正过去十几版里一处反复说错的描述。** 这条警告一直被写成「第 59 节的历史标题」或「第 59 节历史标题，有意保留」—— 不准确。它是 `[8/8] 排序键数` 判据在报「文档说 12 个、代码里 18 个」；第 59 节的标题只是**恰好落在这条判据指向的那一行**上。更要紧的是「有意保留」这个判断本身错了：它确实该修，只是修处在标题不在数字。
- **历史段落一字未改。** v1.92.0 及更早段里写的「警告 1（…本版未引入）」是当时的事实 —— 那时确实还有一条警告。改它才是伪造。

### Verified

- **`node scripts/docs-check.mjs`：8 类全 PASS、失败 0 条 / 警告 0 条**（改前 0 失败 / 1 警告）。第一次八类全绿：`[1/8] npm script 引用` 到 `[8/8] 排序键数` 一路 PASS，`RESULT=passed`。
- **回退验证（因果，不是巧合）**：标题改回原样 → 警告重现（`WARN 1 处` … 第 1229 行 … `index.js` 里 `SESSION_SORT_KEYS` 实际 18 个）；再改回带版本号的写法 → 0 条。**规则级复核**：用闸门自己的两条正则分别跑改前 / 改后的标题行 —— 改前 `hint=true / exempted=false / claims=["12"]`（进入数量比对，于是告警），改后 `exempted=true`（整行跳过）。两处证据方向一致：警告消失是因为这一行被认成历史口径，不是因为判据没看它。
- **其余闸门与改前逐项相同**（本版只碰文档，这些数字不该动）：`test/apps-host.mjs` 519 ok、`test/logic.mjs` `PASS extras 416/416`、`test/fresh.mjs` 31、`test/examples.mjs` 34、`audit --self-test` 18/18、`check-doc-refs` 三类全绿 / 悬空 0、`pii-scan` → `PII clean`、`lint-css-geometry` → `CSS-GEOMETRY=ok`。
- **`changelog:pre-tag`**：P1 / P2 / P3 全过（`package.json` 仍是 1.92.0，本版未改它，检查对象是 1.92.0 段：段存在、`### Added / ### Changed / ### Verified` 齐、正文远超 200 字）；P4 只提示「1.92.0 不是 CHANGELOG 里最新的一段」—— 只提示、不挡。

### 已知限制

1. **这是文档改动，不是代码改动** —— 本版没有改变任何运行时行为；修好的是一条判据的输出，不是它判的那个东西。
2. **豁免规则仍然是「同一行带版本号」** —— 未来若有人把版本标注写成「上一行」或「本节开头」，同样的 WARN 会再次出现。本版没有放宽规则（放宽会把真错误一起放过），这类复发只能靠下一次同样去读被判的那一行。
3. **第 8 类仍然只 WARN 不 FAIL** —— 本版把当前这条修到 0，但没有把它升成 FAIL：只要还有别处的历史口径存在，升 FAIL 就会假红。

## [1.92.0] - 2026-12-13

**上一版把两件事写进了「已知限制」，这一版把它们从清单搬到代码里 —— 而第二件在写测试时又挖出同类的第三个缺陷。** 第一件是覆盖率指的路：`index.js` 未覆盖的 105 行里，**4 处不是防御代码，而是每天真会走到的正常启动分支**（exe + 项目级、url 项目级、url 条目无项目、shell 条目）—— 全是旗舰功能，此前一条断言都没有。第二件是上一版自己交代过的「切会话时在飞的 `/history` 回调仍会写回旧页」：上一版只复位了静止状态，这一版给回调加归属检查。而写第二条的测试时才看清，走定时器的那条路连上一版的描述里都没有 —— `loadEarlierOnce` 的 3 秒探测定时器会在换会话之后照常到点，替**新会话**判一个「翻不动」，新会话的「加载更早」按钮就此永久禁用。三者形状一致：**没有异常、没有日志、没有红灯，只有一个不属于当前会话的结论被写进了当前会话。**

### Added

- **`historyPageOwned(liveSid, requestSid)`：一次回调该不该被认领的单点判据。** 此前这个文件里没有任何地方能回答「回来的这个东西还属于当前会话吗」—— 归属全靠「写的人记得」维持，而三个写入点（`.then` 成功、`.catch` 失败、3 秒定时器）各写各的状态，没有一处回头看会话。现在它是一个函数：两个 id 相等才认领，不相等就整页丢弃 —— 数据、游标、终态、失败结论一个字都不写。判据抽象成一个函数而不是三处各写一遍 `if`，是因为「三处各写一遍」的下场已经出现过两次。
- **`liveSidRef`：当前会话 id 的 ref，赋值写在渲染期而不是 effect 里。** 放进 effect 会留下一个真实的窗口：「界面已经画成 B、effect 还没跑」，这期间回来的 A 的响应仍然会被误收 —— 归属检查本身没错，错在它比对的那个值还是旧的。渲染期赋值让「当前会话」与「屏幕上这一版界面」是同一个值，窗口不存在而不是窗口更窄。同会话内 `liveSidRef.current === sid` 恒成立，原有写入路径与升级前逐字相同（这条由专门一条断言钉住）。
- **launch 四条正常分支的 17 条断言（`test/apps-host.mjs` 502 → 519 ok）。** 全部在 `GITTREE_NO_OPEN=1` 下跑：那个开关在 `launchDetached` **真正拉起进程之前** return，返回值判定完全不受影响，所以既不启动程序也不打开浏览器。断言钉的是 `launched` 结构（app / project / path）而不只是 200：客户端那句「已启动」是拿它拼出来的，只断 200 的话，把 `launched` 字段删掉测试照样绿 —— 那恰好就是用户遇到的「弹了一句成功、什么也没发生」。shell 分支另用 `echo hi > <marker>` 做物证并断言 marker 未被创建：这条同时证明「没有真的启动」不是一句空话。
- **`test/logic.mjs` 5 条（`EXTRA_TOTAL` 411 → 416）**：412 切走后 A 的页到达时 B 的树里没有 A 的记录、游标 / 终态 / 加载灯一个不动；413 A 的失败不污染 B（B 的 `diskDead` 仍 false、按钮可用）；414 同会话内加载 / 翻页逐字不变（防回归）；415 3 秒定时器到点只收「加载中」，不把 `olderDead` 写给 B；416 复位 effect 真的收掉两个在飞灯并清掉定时器。

### Changed

- **`.then` / `.catch` 的归属检查都放在第一个 setter 之前。** 位置是有意的：如果先 `setDiskLoading(false)` 再判归属，A 的响应回来的那一刻会把 B 的「加载中」提前解掉，而 B 自己的请求可能正在飞 —— 按钮提前解禁、连点出两条并发请求。A 自己那个灯由换会话复位 effect 收（`DISK_RESET.loading`），所以直接 return 不会让 B 永远停在加载中。`.catch` 那条更隐蔽：A 的请求失败了，却把 B 的 `diskDead` 置成 true，B 的按钮就此永久隐藏并显示「读不了」—— 数据混还能看出来，这个看不出来。
- **3 秒探测定时器：灯无条件收，结论要认领。** 两者看起来都是「收尾」，但一个是**共享的瞬时状态**，另一个是**特定会话的事实**：「加载中…」是防连点的墙钟守卫，漏收的后果是按钮永远停在「加载中…」且点不动，比误判更糟，所以 `setOlderLoading(false)` 无条件执行；「翻不动」只属于发起它的会话，A 探测的是 A 的行数，写进 B 的 `olderDead` 就是纯污染，所以这一条要过归属检查。定时器正常路径上已被复位 effect 清掉，这里的认领是兜住复位被跳过的边角。
- **两条分支的顺序被钉死，而不是碰巧对。** 项目文件不存在 → **400 `missing-project`**，且必须**先于** exe 存在性检查：反过来的话，一个配错的 exe 会把「项目文件丢了」这件事盖住，用户按提示去修 exe，修完还是打不开。项目内的 `javascript:` url → **400 `bad-target`**：项目级与条目级走同一套 scheme 白名单，不能因为是「项目菜单里点出来的」就放行。

### Verified

- **`test/apps-host.mjs` 519 ok / 0 FAIL、exit 0**（502 → 519，正好是新增的 17 条）；**`test/logic.mjs` `PASS extras 416/416`、exit 0**（411 → 416，+5 条）。其余闸门：`fresh` 31、`examples` 34、`audit --self-test` 18/18、`docs-check` 8 类 / 失败 0 / 警告 1（`docs/ARCHITECTURE.md` 里一处「12 个排序键」的历史口径，本版未引入）、`lint-css-geometry` → `CSS-GEOMETRY=ok`、`check-doc-refs` 三类全绿 / 悬空引用 0、`pii-scan` → `PII clean`。
- **回退验证（每次只退一处，其余保持修复状态）**：逐个改坏四处 launch 分支 → 分别红 **1 / 4 / 1 / 2** 条（每一处都有断言在真的看着它，不是摆设）；去掉三处会话守卫 → 红 **3** 条（412 / 413 / 415），而 **414「同会话逐字不变」始终绿** —— 说明新断言钉的是「跨会话」，不是顺手把同会话也改了一遍；去掉复位里的两行收灯 → 红 **1** 条（416）。
- **新断言是真跑源码，不是复刻一份逻辑。** `test/logic.mjs` 这几条按源码切片取出 `loadDiskOnce` / `loadEarlierOnce` 的函数体，用假 setter 驱动，让 412–416 断的是「真的那段代码在这个场景下写了什么」。复刻一份等价实现来测，测的只会是「我理解的代码」，而这一版要防的恰恰是「我以为它会检查、其实它没检查」。
- **如实补一句**：写入本段时 `package.json` 仍是 1.91.0，所以 `changelog:pre-tag` 检查的对象是 1.91.0 段（P1–P3 全过），并会多出一条「1.91.0 不是 CHANGELOG 里最新的一段」的提示 —— 只提示、不挡。1.92.0 段按同一套规则人工核对过：段存在、`### Added / ### Changed / ### Verified` 齐、正文远超 200 字、位于顶部且版本降序。

### 已知限制

1. **没有在真浏览器里对活组件做切会话的实机复现** —— 断言做在回调级（真跑源码、假 setter），不是端到端。真实浏览器里「点一下、切一下、再点一下」这条路径没有被走过，被覆盖的是「回调在被调用时怎么判、判完写什么」。
2. **`project.args.concat(app.args)` 的 argv 组成在 HTTP 层不可观测** —— `/launch` 只回 `launched` 结构，不回最终 argv，所以「项目 args 在前、条目 args 在后」这个顺序只用「该分支不抛 TypeError」间接钉住，没有断言参数顺序。真要钉住得让返回值暴露 argv，那是改契约，本版没做。
3. **launch 测试只在 Windows 跑过** —— 断言刻意做成平台中立（只断 `launched.path === target`，不断 `cmd` / `/bin/sh` 的名字），但 ubuntu 上的实际执行未验：POSIX 上 shell 分支走 `/bin/sh -c`，这条路径绿不绿只是推论，不是观察。
4. **`demo` 模式下复位 effect 会跳过** —— 这正好是归属检查充当兜底的那条边角：正常路径上换会话由复位 effect 收定时器、收在飞灯，demo 下靠的是定时器自己的认领。这条组合没有单独测，属于「防御被跳过之后还有没有第二道」，本轮没有回答。

## [1.91.0] - 2026-12-13

**第一次不再靠「读代码 + 想边界」找缺陷，而是用真实覆盖率数据指路。** 前二十轮的输入始终是源码：读一遍、再想一遍「这里在边界上会怎样」。这一轮换了判据 —— 用 `NODE_V8_COVERAGE` 收集跑测试时的真实执行轨迹，再**按 V8 的最内层 range 重算**覆盖率，把「运行时从来没走到的代码」列成清单逐块审：`client.js` 代码行 6664、覆盖 5113 = **76.7%**（1551 行未覆盖，聚成 166 块）；`index.js` 代码行 1775、覆盖 1639 = **92.3%**（105 行未覆盖）。挖出的两个缺陷都不是「代码写错了」，而是**「返回了一个看起来成功的答案」**：一个在什么都没启动时说「已启动」，一个在新会话里继续用上一个会话的分页游标、最后把按钮永久禁用。两者都没有异常、没有日志、没有红灯 —— 只有一句与事实不符的回报。

### Added

- **`isOnPath(name)` 与 `PATH_NAME_RE`：裸 PATH 名的存在性探测。** Windows 走 `where <name>`，POSIX 走 `command -v <name>`（后者是 shell 内建，必须 `shell: true`，也因此名字一律先过 `PATH_NAME_RE`：带 shell 元字符的直接判「不在 PATH 上」，不交给 shell 拼接）。查询器本身缺失或抛错（极老的 Windows、精简镜像）在 try/catch 里一律按「不在」处理 —— 方向是有意的：**宁可 400 说找不到，也不谎报成功**。`resolveExeTarget` 的三分支因此变成「绝对路径查存在性 / 裸名查 PATH / 相对路径解析成绝对再查存在性」，三个分支第一次都有了兜底。
- **`DISK_RESET`：磁盘历史七个状态的单点复位值。** `diskNodes` / `diskNext` / `diskMore` / `diskDead` / `diskReason` / `diskIncomplete` / `olderDead` 的复位值集中定义在一处，与各自的 `useState` 初值对着同一份（自测钉住两边相等），避免「初值改了、复位没改」这种两处漂移。配合新增一个依赖 `[props.sessionId]` 的复位 effect。
- **断言 8 条（`test/apps-host.mjs` 498 → 502 ok；`test/logic.mjs` 407 → 411）**：裸名三态（不存在 → 400 `missing-exe`、存在 → 200、含元字符的裸名不交给 shell）、换会话后七项状态逐项回到 `DISK_RESET`、`diskMore` 的复位值必须是 `true`、以及「同会话内的加载 / 翻页 / 合并行为逐字未变」。

### Changed

- **不存在的裸 PATH 名：从「200 + `ok:true`」变成「400 `missing-exe`」。** 改前 `definitely-not-a-real-exe-xyz` 拿到的是 HTTP 200，客户端照实显示「已启动」，实际什么都没启动 —— 而 `spawn` 的 `error` 事件是刻意吞掉的（不在日志里刷屏），所以这条误报连痕迹都不留。绝对路径与含分隔符的相对路径本来就有 `existsSync` 兜底，**只有裸名漏了**。现在裸名先探测，不在 PATH 上就 400，与其它 `missing-exe` 同一个口径；`node` 这类真实存在的名字仍是 200。
- **换会话：七个磁盘历史状态一律复位，不再继承上一个会话的分页游标。** 实测路径是：A 会话点「从磁盘加载完整历史」，3 行变 5 行；切到 B 会话，界面仍是 5 行加一条「已加载 2 条」的提示（这 2 条是 A 的）；再点「加载更早」，真实请求是 `/history?sessionId=<B>&before=3`，而 `before=3` 是 **A 的游标** —— Host 回空页 + `hasMore=false`，按钮变成「磁盘历史已全部加载」并**永久禁用**。结果不是「少了几条」，是 **B 会话从此看不到自己的磁盘历史**。根因不是某一行写错，而是这七项 state 只在「加载」时被写入、换会话从不复位；同一文件里同类状态 `calls` 早就有一个 `[props.sessionId, demo]` 的复位 effect，旁边合并点的注释甚至自己写着「`diskNodes` 属于当前会话」，**代码没做到**。
- **复位的两处细节是刻意的，不是随手。** `diskMore` 的 `useState` 初值是 `true`，复位写成 `false` 会让翻页永远拿不到第二页（自测单独钉这一条）；依赖**故意不含 `demo`** —— 放进来后「演示」开关一关就会清掉本会话已加载的历史，而同一会话内的行为必须一个字节都不变。依赖也不含 `diskNodes` / `diskNext`：那会让「刚加载的这一页」自己把自己清掉，翻页当场就坏。

### Verified

- **覆盖率是量出来的，不是估的**：
  ```
  client.js  代码行 6664  覆盖 5113  = 76.7%   （1551 行未覆盖，166 个聚类块）
  index.js   代码行 1775  覆盖 1639  = 92.3%   （105 行未覆盖）
  ```
  **必须取最内层 range**（包含该行且长度最小的那个）：直接按 V8 的 range 累加会得到 **100%**，因为外层 range 的 `count > 0` 掩盖了内层从未执行的代码。**这个假的 100% 比 76.7% 危险得多** —— 它会让人以为已经全覆盖，于是不再去找。
- **两个缺陷都是真跑出来的**：`definitely-not-a-real-exe-xyz` 改前 200 `ok=true`、改后 400 `missing-exe`，`node` 仍 200；换会话那条用真实 `client.js` 驱动组件复现（A 加载 → 切 B → 点「加载更早」→ 发出的是 A 的 `before=3` → 空页 + 按钮永久禁用）。
- **`node test/apps-host.mjs` → 502 ok / 0 FAIL、exit 0；`node test/logic.mjs` → `PASS extras 411/411`、exit 0。** 其余闸门：`fresh` 31、`examples` 34、`audit --self-test` 18/18、`docs-check` 8 类 / 失败 0 / 警告 1（第 59 节的历史标题，有意保留）、`lint-css-geometry` → `CSS-GEOMETRY=ok`、`check-doc-refs` 三类全绿 / 悬空引用 0、`pii-scan` → `PII clean`。
- **回退验证（每次只退一处，其余保持修复状态）**：裸名分支改回 `return target` → 红 **2** 条（两项都报 200）；去掉复位 effect → 红 **3** 条（408 / 409 / 410，三条状态都没复位），而**第 411 条「同会话加载 / 翻页 / 合并逐字未变」始终绿**（`component` 区 0 删行）—— 这说明新断言钉的是「跨会话」，不是顺手把同会话也改了一遍。
- **如实补一句**：写入本段时 `package.json` 仍是 1.90.0，所以 `changelog:pre-tag` 实际检查的是 1.90.0 段，并多出一条「不是 CHANGELOG 里最新的一段」的提示（只提示、不挡）。1.91.0 段按同一套规则人工核对过：段存在、`### Added / ### Changed / ### Verified` 齐、正文远超 200 字、位于顶部且版本降序。

### 已知限制

1. **`where` / `command -v` 每次阻塞 160~190ms** —— Windows 上实测 `where node` 稳定在这个区间（约 150ms 是创建进程的固定开销，`where` 自己扫上百条 PATH 只占 20~25ms）。**刻意不缓存**：PATH 在运行期可变，缓存会让「启动成功」重新变成假象；但这是一次真实的启动延迟，不是零成本。
2. **带空格或非 ASCII 的裸名现在会被拒（400）** —— `PATH_NAME_RE` 是保守判定（只放行 `[A-Za-z0-9._+-]`）。正常 PATH 名不受影响，但这类名字不会再被「原样放行」；方向与上一条一致：拒绝比谎报好。
3. **切会话时「在飞」的 `/history` 回调仍会写回旧页** —— 本版只复位了静止状态，没堵这个竞态。要堵需要给回调加会话守卫（响应回来时比对当前会话），那是另一件事，本版没有假装做了。
4. **76.7% 里剩下的未覆盖块没有全部变成测试** —— 47 行是环境损坏 / 竞态降级路径，24 行是数据形态，4 行是当前平台跑不到的分支，判定为「没测可接受」；另有 4 处「真会走到」的 launch 正常分支（exe + 项目、url 无项目、shell 启动、fence 403）**仍未覆盖**，如实留在这里。

## [1.90.0] - 2026-12-13

**把四条从没系统验证过的路由补上验证：`/apps` `/health` `/icon` `/launch`，三个缺陷。** 前几轮盯的是 `/sessions` `/stats` `/history` —— 它们有预算、有实测数字、有过怀疑；这四条从头到尾没进过验证清单，因为它们短、看着无聊，而且 `/launch` 在大多数时间里并没有被前端调用。偏偏缺陷就落在这里：一个畸形百分号编码能让 handler 抛出 `URIError`，**一个字节都不回，连 500 都没有**；一个指向目录的 `icon` 会回 **200 + 0 字节的「空图片」**，比 404 难查十倍；`cwd` 里的 `&` 能把一条命令拼进去真的执行。`/apps` 与 `/health` 这轮没查出问题。三个缺陷的形状一模一样：**没有语法错误、没有坏味道、正常用法下也不出错**，坏的全在边界上 —— 而边界不需要被相信，只需要被跑到。

### Added

- **`SHELL_META_RE`：`cwd` 的元字符黑名单。** 取 cmd 与 sh 的并集：`&`、`|`、`<`、`>`、`^`、`%`、`"`、`;`、`$`、反引号，外加 C0 控制字符（换行在 cmd 里能直接开下一条命令）。字符集的依据是「真实路径里本来就没有」：Windows 目录名禁止 `< > : " / \ | ? *`，所以 `| > < "` 不会误伤任何人；`& ^ %` 合法但极罕见，作为注入与变量展开向量一律拒。**刻意不拦 `( ) ! '`、空格与中文** —— `Program Files (x86)`、`John's stuff` 是真实目录名；`!` 只在 `cmd /v:on` 下展开，而这里是普通 `cmd /c`。
- **`resolveExeTarget(target, base)`：exe 型 target 的三分支解析。** 绝对路径查存在性；**不含分隔符**的（`node` / `code` / `notepad`）当 PATH 名原样交给 spawn，一个字的行为都没变；**含分隔符的相对路径**按「真正会用的 cwd」（`app.cwd` → 请求 cwd → 进程 cwd）解析成绝对路径再查存在性。
- **`test/apps-host.mjs` 的 `call()` 多返回一份 `raw`（原始字节）**：utf8 往返会把 PNG 里的高位字节换成 U+FFFD，所以「逐字节相同」不能拿字符串比。同一处修掉一个**测试假绿**：原先 pipe 之后立刻 `res.end()`，正常图标恒为 0 字节，于是「字节一致」那条断言**永远不可能红** —— 它一直在通过，因为它一直在比两个空响应。
- **断言 21 条（`test/apps-host.mjs` 477 → 498 ok）**：6 个元字符逐个 400、**真实存在但名字带 `&` 的目录仍然 400**（这条钉的是检查顺序）、3 个正常中文/撇号/括号目录仍 200、相对 exe 的「不存在」与「存在」两态、PATH 名回归、3 种畸形编码、目录图标 404、正常 PNG 逐字节相同、SVG 的 `content-type`。

### Changed

- **畸形百分号编码：从「抛异常、0 字节」变成 400 `bad-request`。** `decodeURIComponent(...)` 以前不在任何 try 里，`/icon/%`、`/icon/%zz`、`/icon/%E0%A4%A` 三者的共同结果是 handler 抛出未捕获的 `URIError: URI malformed`、`statusCode=0`、**响应 0 字节**（客户端看到的是连接被掐断，连 500 都没有）。现在包 try，抛了回 **400 + 22 字节结构化 JSON**。**为什么是 400 不是 404**：请求本身格式错，不是「资源不存在」，与本文件既有的 400 / 415 / 413 是同一个口径。
- **`icon` 指向目录：从「200 + 0 字节空图」变成 404。** `existsSync` 对目录也返回 true，于是走到 `createReadStream` 读到 EISDIR，`.on("error")` 里 `res.end()` —— **但头已经发出去了**，客户端拿到一张 200 的「空图片」。修法是在前缀检查之后再加 `statSync(file).isFile()`，`statSync` 用 try/catch 包住：**权限不足 / 竞态 / 刚被删都不会变成静默的 200**，一律 404 + 20 字节。**为什么不只改 `existsSync` 那一处**：字符串前缀检查与「它是不是文件」是两件事，混在一起写就必然有一天只改对一半。
- **`cwd` 的元字符拒绝放在 `existsSync` 之前。** 顺序是有意的，不是随手：放到存在性判断之后就有一条现成的绕过 —— 攻击者只要先把那个目录建出来就能进执行链。测试里有一条专门钉这个：在 fixture 下真建一个叫 `evil & echo INJECTED` 的目录，仍然必须 400。
- **exe 型 target 的两个调用点（项目级、应用级）都改走 `resolveExeTarget`。** 此前只有 `isAbsolute(target)` 才查存在性，相对路径一律放行 —— 实测 `../../../..` 这种指向系统目录的写法不只拿 200，还真的由**进程 CWD** 解析。**为什么不用方案 B（改成 argv 数组 spawn）**：shell 型条目的 target 本身就是一条命令行串，argv 表达不了；而给 `cwd` 补引号会改变现有 `foo {cwd}` 这种裸拼接的语义。**先把边界说清楚**：`path` / `target` / `url` / `args` 只来自 `apps.json`（用户自己的配置），路由只读 body 的 `id` / `projectId` / `cwd` —— 请求体里唯一进执行链的字段是 `cwd`，所以这不是「任意人可远程执行任意程序」，但「一个字段能让别人的命令跟着跑」本身就必须堵。

### Verified

- **缺陷三（本机真跑，不是推测）**：
  ```
  改前：cwd 含 &  -> 200，且注入的 mkdir pwned 真的被执行（目录出现）
  改后：cwd 含 &  -> 400 bad-cwd，目录未出现
  ```
  正常路径仍 200：`…中文 目录 (x86)`、`John's stuff [v2]`、含 `+` `_` 的中文名 —— 三个都是真建在磁盘上的目录，不是字面量。
- **缺陷一 / 缺陷二**：三种畸形编码 `statusCode=0`、0 字节 → 400 + 22 字节；目录图标 `status=200 bytes=0` → 404 + 20 字节。
- **`node test/apps-host.mjs` → 498 ok / 0 FAIL、`全部通过`，exit 0；`node test/logic.mjs` → `PASS extras 407/407`，exit 0。**
- **回退验证（每次只退一处，其余保持修复状态）**：去 `decodeURIComponent` 的 try → 红 3 条（三种畸形编码）；去 `isFile()` 判断 → 红 1 条（`status=200 bytes=0`）；去 cwd 元字符检查 → 红 7 条（其中「真实存在但含 `&` 的目录」由 400 变 200）。
- **其余闸门**：`fresh` 31、`examples` 34、`audit --self-test` 18/18、`docs-check` 8 类 / 失败 0 / 警告 1（`docs/ARCHITECTURE.md` 的「12 个排序键」与 `SESSION_SORT_KEYS` 实际 18 个不符；该警告在本版改动之前就已存在，且这一类只 WARN）、`lint-css-geometry` → `CSS-GEOMETRY=ok`、`check-doc-refs` 三类全绿 / 悬空引用 0、`pii-scan` → `PII clean`、`changelog:pre-tag` → `PRE-TAG=PASS`。**如实补一句**：写入本段时 `package.json` 仍是 1.89.0，所以 `--pre-tag` 检查的是 1.89.0 段，并多出一条「不是 CHANGELOG 里最新的一段」的提示（只提示、不挡）；1.90.0 段按同一套规则人工核对过（段存在、`### Added / ### Changed / ### Verified` 齐、正文远超 200 字、位于顶部且版本降序）。

### 已知限制

1. **`cwd` 的元字符黑名单是保守策略** —— 一个**合法存在且名字里含 `&` 或 `%`** 的目录现在会被拒（400）。这确实是对正常用户的误伤，只是判定为可接受的误伤；真要两全，得按目标 shell 做转义并逐 shell 维护，而那是另一个量级的复杂度。
2. **只覆盖了 `cwd` 这一条注入路径** —— 别的字段今天进不了执行链，但这依赖于「除 `id` / `projectId` / `cwd` 之外不读 body」这个现状；将来开放任何新的请求字段，必须重新审一遍它会不会被代进 target。
3. **没有做 realpath 解析** —— 前缀检查是字符串比较，`icons/` 内的符号链接理论上可以指到目录外。本版未处理；能做的只有「解析后再比一次」，但那会引入「真实路径不存在」等一批新的失败态，值得单独一版。
4. **`/launch` 没有去重/节流** —— 同一个 id 连发 3 次会真的启动 3 次。本版未改：那是行为设计问题（连点两下算不算用户的意图），不是安全边界问题。

## [1.89.0] - 2026-12-13

**四个缺陷，全在「我一直在用、从没验证过」的地方。** 这一版没有新功能、没有排障、没有性能实验 —— 它来自一次对「预算」的追问：`/history` 有 6 秒读盘预算、`/sessions` 有 6 秒扫盘预算，两段都写了注释、都有实测数字，看起来是这个仓库里最不需要怀疑的代码。但**预算管的是「读多久」，没有人管「读完之后又干了什么」，也没有人管「超时之后对用户说了什么」**。于是四个缺陷各自成立：一个为了拿两个字段把 200 个会话全算了一遍；一个让 GET 请求改写了另一个 GET 请求的答案；一个把 38% 的工作量放在预算之外；一个丢了 78% 的数据却告诉用户「没有更早的了」。四个的共同点是：**没有语法错误、没有坏味道、跑起来也不报错**，错的是「它做的事」和「它说的事」不是一回事。

### Added

- **`findSessionById(root, id)`：按 id 直接定位，不再为两个字段扫全盘。** `/history` 只要 `dir` 与 `files`（拼缓存 `fingerprint`），一个统计值都不看，却调了 `sessionsSnapshot()` —— 全盘遍历 + 给窗口里 200 个会话解压算全套统计（6 秒预算）。新函数只枚举目录、只 stat 命中的那一个会话；`files` 复用与 `scanSessions` 同一个 `sessionFiles()`，**四个字段（`path` / `size` / `mtime` / `zstd`）逐项相同、顺序也相同**，所以 `fingerprint` 仍是同一把键，缓存照样命中。目录布局的两处细节按 `listSessionDirs` 复制：根下的空目录继续当项目目录往下看一层、顶层目录一旦有会话文件就不再当项目目录。同一个 id 出现在多个目录下时取 `mtime` 最大的一行（与 `scanSessions` 的 mtime 降序稳定排序挑到的一致）。
- **`/history` 新增 `incomplete`（布尔）**：专指「预算超时，磁盘上的数据没读完」。`truncated` 是混合语义（超时 **或** 正常分页还有更早的），判断「这次是不是数据不全」读它。
- **`HISTORY_MAP_GRACE_MS = 1000`**：读盘已经把预算吃满时，映射阶段改用这个封顶值而不是 0 —— 否则「超时」会退化成「一条节点都不给」。
- **客户端四个文案键**：`previewIncomplete`（说明条）、`previewIncompleteEmpty`（空树正文）、`previewIncompletePage`（整页失败）、`previewIncompleteTitle`（空树标题）。**复用现有机制**（`.gt-preview-note` / `.gt-history-hint`），没有造新的视觉语言。
- **断言 46 条（`test/apps-host.mjs` 431 → 477 ok；`test/logic.mjs` 402 → 407）**：按缺陷分组 —— 直接定位与 `scanSessions` 逐项相等、`/sessions` 不被 `/stats` 改写（含 5 并发）、`mapRecords` 的 deadline、`incomplete` 三态与 `hasMore` 覆盖、客户端三处接线。

### Changed

- **`/history` 不再是 `sessionsSnapshot()` 的调用方**：定位改走 `findSessionById`，安全底线（解析后必须真的在会话根内、比到「根 + 分隔符」）与 `SESSION_ID_RE` 白名单两道都原样保留。
- **`/stats` 的补算结果只进副本 `view`，绝不回写 `found`**：`found` 是 30 秒缓存快照里那一行**本身**，`Object.assign(found, measured)` 会把整份快照改脏 —— 下一个 `/sessions` 的 `scanned` 凭空 +1，`burn` 的分母（`records` / `compactions` / `toolCalls` 各自的最大值）跟着变，于是「只是看了一眼某个会话的详情」就改写了另一个请求的答案，而磁盘一个字都没动。**同一份磁盘数据必须永远给出同一个答案。**
- **`view` 的拷贝深度是浅拷贝 + 三个嵌套统计对象各复一层**：出口今天只读标量（`publicSession` / `burnMap` 全读标量，`sendJson` 只做序列化），浅拷贝够用；但「响应对象与缓存行共享引用」本身就是下一次污染的入口（将来谁写一下 `view.retries.byCode` 就把缓存改了），复一层只花一次小对象拷贝，不值得留坑。
- **`burn` 的分母不能被这次补算看见**：`burnMap(value.all.map(row => row === found ? view : row))` —— 窗口外的会话在 `/stats` 里拿到的是「如果扫描窗口包含它」的那个分，而 `/sessions` 下一次仍然看到它 `records=null` / `burn=null`，两边都没有改口。
- **现场补算加了信号量**（复用 `SESSIONS_CONCURRENCY`，排队不吃预算）：此前并发查 10 个未统计会话 = 10 份 8 秒解压并行。
- **`mapRecords(lines, deadline)` 每 64 行查一次钟，超时停手并返回 `timedOut`**：`readSessionLines` 的 6 秒预算只覆盖读盘，读完之后的映射原本没有任何 deadline 检查 —— 实测真实会话 read 1194ms + map 734ms，**map 占 38% 的工作量且完全不受约束**。`ticks` 只在设了 `budget` 时自增，没设就是零开销。
- **`truncated` 的表达式逐字保留，`hasMore` 改成 `dataHasOlder || (incomplete && oldest !== null)`**：老客户端与老断言都依赖 `truncated` 的旧语义，改它就是破坏它们；而「超时导致数据不全」和「正常分页还有更早的」是**两个完全不同的事实**，以前被一个布尔混在一起，超时时 `hasMore` 会回 `false` —— 那是在撒谎。**为什么不会死循环**：客户端要求 `hasMore === true` **且** `nextBefore` 是数字才留「加载更早」按钮，翻到空页时 `oldest` 为 `null`，这里就会回 `false`，最多多走一页；`oldest` 为 `null` 时给 `hasMore=true` 配 `nextBefore=null` 是空承诺，客户端本来也会忽略。
- **客户端接上 `incomplete` 三态**：`true` 只读到一部分、`false` 完整、`null`（老 Host 没有这个键）不知道。`nodes: 0` + `incomplete: true` 说「这次没能读出记录（读取预算用完），记录可能还有更多」，**绝不落到「这个会话没有记录」**；`incomplete` 缺失时**一句新文案都不出现**，行为与升级前逐字相同。

### Verified

- **缺陷一（同一会话、独立进程）**：先打过 `/sessions`（缓存热）→ `/history` 1203ms；直接打 `/history`（缓存冷，两次）→ 7523ms / 7522ms。**修后（小会话，独立进程）：6368ms → 16ms、6796ms → 14ms**（降幅约 99.7%，节点数完全相同）。大会话仍约 2 秒 —— 那是解压它自己 30MB 文件的真实成本，不是浪费。
- **缺陷二（同一份磁盘，中间只是看了一眼某个会话的详情）**：
  ```
  1. /sessions?limit=200   -> scanned=200  min burn=0.00
  2. /stats?sessionId=<窗口外的会话>
  3. /sessions?limit=200   -> scanned=201  min burn=0.40   <- 磁盘没有任何变化
  ```
  修后 `scanned 200→200`、`burn 50→50`（修前 `200→201`、`50→0.3`）。
- **缺陷三（真实会话 74.8MB / 28244 行）**：read 1194ms + map 734ms，map 占 38% 的工作量且不受约束；加 deadline 后超时能停手。
- **缺陷四（用加速时钟模拟慢机器/大文件）**：
  ```
  正常时钟: 5 页翻完, 9717/9717 条
  40 倍时钟: 1 页, hasMore=false, nextBefore=null,
             maxSeq 6168（真实 28246）→ 78% 的事件不可达
  400 倍时钟: nodes=0, hasMore=false  <- 用户看到「这个会话没有记录」
  ```
- **`node test/apps-host.mjs` → 477 ok / 0 FAIL、`全部通过`，exit 0；`node test/logic.mjs` → `PASS extras 407/407`，exit 0。**
- **回退验证（每次只退一处，其余保持修复状态）**：去 `mapRecords` deadline → 红 3 条；去 `hasMore` 覆盖 → 红 3 条；`Object.assign(found, …)` 改回去 → W3/W4/W6 红；客户端去掉读 `incomplete` → 403/404/406 红。上版已交付的 LRU 触碰与所有权检查两条回退（各红 2 条）不重复列。
- **其余闸门**：`fresh` 31、`examples` 34、`audit --self-test` 18/18、`docs-check` 8 类 / 失败 0 / 警告 1（第 59 节历史标题，有意保留）、`lint-css-geometry` → `CSS-GEOMETRY=ok`、`check-doc-refs` 三类全绿 / 悬空引用 0、`pii-scan` → `PII clean`、`changelog:pre-tag` → `PRE-TAG=PASS`。**如实补一句**：写入本段时 `package.json` 仍是 1.88.0，`--pre-tag` 因此检查的是 1.88.0 段；1.89.0 段按同一规则人工核对过（段存在、`### Added / ### Changed / ### Verified` 齐、正文远超 200 字、位于顶部并按版本降序）。

### 已知限制

1. **`totalRecords` 超时时仍是部分值** —— 精确总数要再读一遍刚超时的那份文件，而读完正是刚刚超时的那件事；想便宜地数行也不行（`files` 可能是多帧 zstd，要先逐帧解压才能数行，代价同量级）。所以只写注释，不加一个「看起来是总数」的假字段。
2. **丢的是最新尾部** —— 超时保留的是**最早的一段**，而用户最想看最近发生了什么。真修要倒序读，是大改，本版不做。
3. **`truncated` 的语义仍是旧的混合语义** —— 为兼容老客户端逐字保留；判断「是否超时」请读 `incomplete`。
4. **`HISTORY_MAP_GRACE_MS = 1000` 让硬上限变成「6 秒读 + 1 秒映射」** —— 比严格单 deadline 宽松，换来「超时也有部分节点」而不是 `nodes: []`。这个取舍是刻意的：宁可多花 1 秒，也不要让用户看到一句新的谎。
5. **`/stats` 对窗口外会话每次都重新测量** —— 没有二级缓存，因为那会是又一个会漂移的数据源。

## [1.88.0] - 2026-12-13

**两个缓存缺陷，都属于「代码长得对」的那一类。** 这一版没有新功能、没有排障、没有性能实验 —— 它来自一次顺手抽查：`historyCache` 只用 `Map` 的 `get / set / delete`，`sessionsInflight` 只是一个 promise 变量，两段代码**单看都成立**，跑起来才发现语义错了。前者自称 LRU，实际是 **FIFO**：`Map.get()` 不改变插入顺序，所以 `HISTORY_CACHE_MAX = 2` 淘汰掉的是「**最早插入**」而不是「**最久未用**」—— 三个大会话来回点，刚看过的那个照样被后来的挤掉，再点回去重算 1~2 秒。后者自称「并发共用一次扫盘」，实际是「**任何 root 都共用一次**」：`fresh` 那一支比了 root，紧接着的单飞分支没比，扫 A 的时候把 root 切成 B，B 的请求直接拿到 A 的清单（`root` 字段也是 A），**且 B 一次都没扫过**。两者的共同点是：错的是语义，不是形状 —— 只差一个数字或一个字段，读代码看不出来，必须实测。

### Added

- **`historyCacheInfo()`：缓存里现在留了谁**。返回 `{ max, size, keys }`，`keys` 是数组**副本**（改返回值影响不到真缓存）。**为什么要有它**：LRU 的正确性体现在「谁被留下、谁被淘汰」，这是**时序**性质，用耗时断言会随机器抖；暴露键列表才能写确定性断言。最后落进 `index.js` 的是 5 行导出函数 —— 缓存结构、淘汰策略一行都没改，**探针不是第二套逻辑**。
- **`sessionsScanInfo()`：扫盘真跑了几次、这一次谁认领了**。返回 `{ scans, inflightRoot }`：`scans` 只增不减，缓存命中与单飞复用**都不计**；`inflightRoot` 是当前被认领的 root，没有在飞就是 `null`。「跨 root 不串数据」「旧 promise 不清新 inflight」都是时序性质，用耗时断言会抖，用计数与归属才是确定性的。
- **`test/apps-host.mjs` 新增 12 条断言（431 → 443 ok）**，按缺陷分组：LRU 4 条（保护 / 淘汰顺序 / 容量仍 ≤ 2 / 探针返回副本）、单飞 2 条（同 root 5 并发只扫一次、5 个请求拿到同一份清单）、跨 root 3 条（B 的请求必须真扫 B 且 `root / total / ids` 全对、A 与 B 各扫一次、A 自己的请求仍拿 A 的清单）、所有权 3 条（旧 promise 落地后不清新 inflight、第三个请求复用 B 的 inflight、三份清单都对）。**断言钉的是行为，不是代码形状** —— 见下文回退验证。

### Changed

- **`/git-tree/history` 命中时做 LRU 触碰**：`historyCache.delete(fingerprint)` 之后再 `set`，把这一条挪到队尾 —— 标准 LRU touch，队头于是才是真正的「最久未用」。`HISTORY_CACHE_MAX` 没动（仍是 2），只是让「最近两个」**真的**被保护。修前第 5 步重算 1082ms，修后 1ms。
- **淘汰逻辑从两段合成一段 `while`，并且只放在 `set` 之后**：原来 `set` 前一段「满了就删一条」、`set` 后一段「超了就删一条」，两段各自假设「一次只写一条」，读起来也自洽；现在只有一处收口 —— `set` 后最多超 1 条，用 `while` 不是必需，是为了将来 `HISTORY_CACHE_MAX` 变小、或一次写多条时不留「只删一条不够」的缺口（`MAX` 是正常数且 `delete` 必让 `size` 减一，循环必然终止）。
- **`sessionsInflight` 从裸 promise 改成 `{ root, promise }`，单飞按 root 认领**：只有 `sessionsInflight.root === root` 才复用，否则自己起一次扫盘。**为什么不是 `Map<root, promise>`**：生产上 `sessionsRoot()` 恒定（固定路径），Map 只会多一份永远不回收的状态；按 root 认领是正确性防线，不是第二层缓存。
- **`finally` 里加所有权检查**：只有 `sessionsInflight === own` 时才置 `null`。被 `resetSessionsCache()` 取代、或被另一个 root 认领之后，旧 promise 落地时**不许**清掉新的 —— 否则之后每个请求都重新扫一遍盘（数据不错，白烧一次 8 秒预算）；`resetSessionsCache()` 里清 inflight 也仍然正确，因为它在飞的旧 promise 落地时所有权已经不属于自己。
- **登记顺序写成「先建 `own` → 再建 promise 链 → 最后登记」**：promise 回调最早在下一个微任务执行，所以登记一定先于 `finally`，所有权判断读到的必是写完之后的状态。反过来写当前也能跑，但那等于把不变式押在「`scanSessions` 一定异步」上，将来谁把它改成同步返回或提前 resolve 就会静默失守 —— 注释里把这条时序写死了。

### Verified

- **缺陷一复现（三个大会话，records = 33232 / 28011 / 24558）**：
  ```
  1. 首次 A           1140ms
  2. 首次 B           1860ms
  3. 再访 A（命中）       2ms   <- A 刚被用过，命中正常
  4. 首次 C            578ms
  5. 再访 A           1082ms   <- A 被 C 挤掉了，重算！
  ```
- **同一手法复跑（修复后）**：`1075 / 1818 / 2 / 562 / 1ms`，第 5 步 **1082ms → 1ms**，缓存 `size = 2/2`（没多留、也没少留）。**这不是「快了」，是「命中了」** —— 差别在于淘汰的是不是最久未用的那一个。
- **缺陷二复现与修复效果**：5 个并发冷缓存请求，扫盘 **1 次**、墙钟 6202ms（若串行约 31 秒）；`inflightRoot` 落地后正确清空，`scans` 计数与预期一致（跨 root 场景各扫一次、错发旧 promise 只会少扫一次）。
- **`node test/apps-host.mjs` → 443 ok / 0 FAIL、`全部通过`，exit 0**：本版收尾时跑了三次，`grep -c '^ok '` 两次都是 443，无抖动；`node test/logic.mjs` → `PASS extras 402/402`，一条没改。
- **回退验证（每次只退一处，其余保持修复状态）**：去掉 LRU 触碰 → 红 2 条（LRU 保护、淘汰顺序）；去掉所有权检查 → 红 2 条；`inflight` 退回不认 root → 红 2 条。**这三红是这一版的真正交付物**：它们证明断言钉的是行为。
- **其余闸门**：`fresh` 31、`examples` 34、`audit --self-test` 18/18、`docs-check` 8 类 / 失败 0 / 警告 1（第 59 节历史标题，有意保留）、`lint-css-geometry` → `CSS-GEOMETRY=ok`、`check-doc-refs` 三类全绿 / 悬空引用 0、`pii-scan` → `PII clean`、`changelog:pre-tag` → `PRE-TAG=PASS`。**如实补一句**：写入本段时 `package.json` 仍是 1.87.0，`--pre-tag` 因此检查的是 1.87.0 段；1.88.0 段按同一规则人工核对过（段存在、`### Added / ### Changed / ### Verified` 齐、正文远超 200 字、位于顶部并按版本降序）。

### 已知限制

1. **缺陷二在生产默认不可达** —— 要触发得在运行时改 `GITTREE_SESSIONS_ROOT`，默认值是 `homedir()/.dsh/sessions` 那样的固定路径。**但「生产不可达」不等于「不是缺陷」**：它会在测试、同进程改写、将来支持多 workspace 时变成真问题。本版按代码缺陷修，没有为此新增「多 root 并发」的生产路径支持。
2. **LRU 依赖 fingerprint（`path:mtime:size`）** —— 会话正在被追加时 fingerprint 变化会正常失效，**这是设计不是 bug**（读到写了一半的文件才是 bug），代价是「刚看过的会话」偶尔还会重算一次。
3. **`HISTORY_CACHE_MAX` 仍是 2** —— 三个以上大会话来回点，仍会有重算；本版只是让「最近两个」真的被保护，没有把上限调大（调大是内存与命中率的取舍，要另一次测量，不在本版）。
4. **两个缺陷都是「代码长得对」的类型** —— `get` 查、满了淘汰第一个，看起来就是 LRU；`if (inflight) return`，看起来就是单飞。**它们都没有语法错误、没有明显坏味道，测起来也不报错**，只有实测才暴露。所以本版新增的是探针与计数断言，不是又一条判断逻辑。

## [1.87.0] - 2026-12-13

**闸门全绿，文档却是错的。** 这一版没有排障、没有性能、没有新功能 —— 它来自一次例行健康检查之后的随手核对：`docs-check` 8 类 0 失败 1 警告、`apps-host` 431 ok、`logic` 402/402、`PII clean`，没有一条在报错；把 `docs/APPS.md` 里「排序键审计」那一节的数字拿去和**实跑**对照，却发现文档在描述一个**已经不存在的状态**，还附带了「怎么绕过它」的操作指引。文档当时写着「汇总（**脚本当前的 17 个键**）… `sparse 3` …（把第 18 个键 `toolFailRatio` **并入后**是 `sparse 4` —— **它在脚本里还差一行**，见下文「**复跑前先对齐脚本的键表**」）」，而 `scripts/audit-sort-keys.mjs` 早已是 **18 键**，实跑打出 18 行。**一个过时的前提比一个写错的数字更危险：数字写错会被发现，前提写错会推着人去修一个已经不存在的问题。** 本版只改文档（`docs/APPS.md` 共 **4 处**），代码、脚本、测试一行没动。

### Added

- **`docs/APPS.md:525` 汇总段补上「18 键实跑值」，让它可以直接当断言读**：`18 个键：ok 8 / collinear 5 / sparse 4 / scale-collapse 0 / degenerate 0 / low-coverage 1`，外加独立维度的 `前 10 名判据：ok 16 / 重复 dense 2 / n/a 0` —— 两句都能与 `node scripts/audit-sort-keys.mjs --skip-overlap` 的输出**逐字对照**，读者不必再自己脑补「把第 18 个键并进去之后会变成什么」。
- **`:568` 补上仍然成立的那半句边界**：键表「已经一致」不等于「以后不会不一致」—— 两份表都是手抄的（脚本的 `SORT_KEYS` 与 `index.js` 的 `SESSION_SORT_KEYS`），`--self-test` 用的是内联 fixture，**不替人比对这两份表**；改键表之后仍要人工核对。删掉的是「不需要再做的事」，留下的是「还会再发生的事」。

### Changed

- **`:461` 把「与其它 16 个键」改成「与其它 17 个键」**：当前 18 键，除自己以外就是 17；正文里 `max|ρ|` 的池子大小跟着改 —— 这个数不是装饰，它决定了「共线」判定的候选面。
- **`:525` 整段重写，删掉三类过时措辞**：「脚本当前的 17 个键」「第 18 个键还差一行」「复跑前先对齐脚本的键表」全部删除；`sparse 3 → 4`（第 18 个键本来就是 `sparse`），`前 10 名判据 ok 15 → 16`。新句子只陈述现状：脚本键表 18 键、`toolFailRatio` 已在 `llmRetries` 与 `jobDurationMs` 之间，**与插件的 18 键一致，不需要再「先对齐」**。
- **`:533` 判据表的 `collinear` 一行同样从 16 改到 17**：与 `:461` 是同一处事实，**必须一起改** —— 只改一处就变成「表里与表外自相矛盾」，而那种矛盾恰好不会被任何闸门抓到。
- **`:568` 从「复跑前先对齐键表」改成「已经一致」**：不再指向一个已经做完的动作。
- **刻意没动三处历史快照，并把理由写下来**：`:485` 的「与其它 **15** 个键」（v1.80.0 口径，那时 16 键）、`:487` 的「**16** 个键」（v1.81.0 口径，那时 17 键）、`:498` 的「**17** 个键」（v1.82.0 口径，那时 18 键）。**这三个数字在各自版本里都是对的；把历史改成当前值，等于伪造当时的事实。** 本版把「哪些该改、哪些不该改」也当成交付内容之一。

### Verified

- **`grep` 自查**：「脚本当前」「还差一行」「并入后」「复跑前先对齐」在 `docs/APPS.md` 里 **0 条**（`grep -c` 输出 `0`）。
- **历史快照完整保留**：`与其它 15 个键` **1 处**、`与其它 16 个键` **1 处**、`与其它 17 个键` **3 处**（两处在本次改写的正文里，一处是 v1.82.0 的历史口径）。
- **`node scripts/audit-sort-keys.mjs --skip-overlap` → 与文档逐字一致，exit 0**：`18 个键：ok 8 / collinear 5 / sparse 4 / scale-collapse 0 / degenerate 0 / low-coverage 1`、`前 10 名判据：ok 16 / 重复 dense 2 / n/a 0`，**两次复跑结果相同**。如实补一句：改完当天有一次实跑是 `ok 15 / 重复 dense 3`（`callDensityTrend` 落到 80.0%、被记成 `dense`）—— 样本是「`mtime` 最新的 200 个会话」，正在写入的会话也会被算进去，所以这一行是**快照**、不是恒等式；变的是观察项，18 键分布那行三次都一样。
- **`node scripts/docs-check.mjs` → 8 类 / 失败 0 / 警告 1，exit 0**：唯一的 WARN 来自第 8 类「排序键数」—— `docs/ARCHITECTURE.md:1229` 仍写着旧口径「12 个排序键」（实际 18 个）；该类只 WARN、历史叙述有意保留，**不是本版引入的**。
- **`node scripts/check-doc-refs.mjs` → 三类全绿、悬空引用 0 条，exit 0**（C1 第 N 节、C2 CHANGELOG 版本引用、C3 仓库内文件引用）。
- **`node scripts/pii-scan.mjs` → `PII clean`，exit 0**。
- **`node test/apps-host.mjs` → 431 ok / 0 FAIL、`全部通过`，exit 0**；**`node test/logic.mjs` → `PASS extras 402/402`，exit 0**：本版没改代码，1.86.0 的 431 条 / 402 条一条没删没改。
- **`npm run changelog:pre-tag` → `PRE-TAG=PASS`，exit 0**：其中「1.86.0 不是 CHANGELOG 最新一段」是一条只提示不拦的 WARN（`package.json` 在本段写入时仍指向 1.86.0），不影响 PASS。

### 已知限制

1. **闸门仍然抓不到这一类** —— `docs-check` 第 8 类只钉「N 个排序键」这一个**具体说法**（必须等于 `SESSION_SORT_KEYS` 的真实条数），**不钉**「脚本当前 N 个键」「还差一行」「并入后」「复跑前先对齐」这类**描述状态、给出指引的措辞**。也就是说：本版是人工核出来的，同类漂移**还会再发生**。
2. **本版没有加新闸门** —— 想自动检测「过时前提」，得先定义什么算「过时」：历史段里写旧数字是**对的**（本版就刻意保留了 3 处），同一句话在历史段合法、在现状段就有害。误判的代价是「假红教人忽略闸门」，这个仓库已经吃过一次（见 `README` 里 CHANGELOG 闸门那一段）。**所以本版选择先如实修好并记录原因，而不是顺手加一条会误伤的检查。**
3. **历史快照与当前口径混在同一节里** —— 读者要看清段首有没有写「第 N 个键 …… 本版新增」，否则分不清哪个数字是当时的、哪个是现在的。本版没有改这个叙述结构，只保证「改了的都在现状段、没改的都是历史段」。
4. **「前 10 名判据」那一行是快照，会随当日活跃会话抖动** —— 本次三次实跑里有一次是 `ok 15 / dense 3`（`callDensityTrend` 那 8/10）。要让它真正可复跑，应该把「取样口径 + 取样日期」写在数字旁，而不是只留一个定值；本版没做（改的是 4 处事实，不是表达结构）。**这一条是本次核对时新发现的，不在原计划里。**

## [1.86.0] - 2026-12-13

**上一版用排除法把瓶颈指到「`zstd` + `JSON.parse` 占 94%」，这一版把那 94% 拆成每一项的绝对值，再拿数字去否掉候选优化 —— 三条路的上限分别是 0.6% / 0 / 6~8%，都远不到 10%。** 样本是真实盘 mtime 最新的 200 个会话：233MB 压缩 / 85521 帧（**428 帧/文件**）/ 767MB 文本 / 183029 行（其中 **90682** 行命中 64 字符前缀闸门）；同机同数据 5 次，`/sessions` 中位 **5732ms**。**`index.js` 是纯注释（+25 / −1，那 1 行是把 `*/` 挪到新注释块之后），零逻辑改动。** 这一版交付的不是速度，而是一句写在代码里的「别再往这儿挖」—— 以及它成立的理由。

### Added

- **`index.js`：会话统计段头之后 +22 行注释「这一段 CPU 为什么不再优化」**：先给绝对分解（解压 **2332~2506ms（44%）**、`toString('utf8')` **885ms（16%）**、`JSON.parse` **1395~1412ms（24%）**、`split('\n')` **285ms（5%）**、帧切分 `indexOf` **36ms（0.6%）**、`readFile` **114ms（2%）**），再逐条写死两个候选方案的收益上限与不做的理由，最后留一句给下一个来做性能的人：「要更快只剩两条路，它们都**不在**这里 —— 降低窗口里单个会话的测量成本（例如把解压结果落盘缓存），或者改变 `/sessions` 的统计契约。别在 parse / decompress 上再抠了。」
- **`index.js`：64 字符前缀闸门处 +3 / −1 行注释**：把「多分支同时命中的行只占 2.6%（2339 / 90682）」补在闸门旁边 —— 这是「一行只 parse 一次」这个想法**唯一**的收益来源，数字放在这里，下一个人不必再去重测一遍。

### Changed

- **这一版没有改任何逻辑，改的是「待办清单」**：diff 是 **+25 / −1**，除注释外一行代码没动 —— 没有改 `SESSIONS_LIMIT`、没有改 8 秒预算、没有改 `burn` 或任何统计口径、没有加缓存。上一版证明「缩窗口不能做」，这一版证明「在这条链路上抠不值得做」，两件都是「不做」的结论，但依据不同：前者是正确性，后者是收益。
- **方案 ①「一行只 parse 一次」被否**：闸门是 64 字符前缀上的 8 个 `includes`，实测**同时命中 2 个分支的行只有 2339 / 90682（2.6%）**，多出来的成本就是 2339 次 parse ≈ **35ms = 0.6%**。值得记住的是它**几乎不重复** —— 绝大多数行只命中一个分支。改成「解析一次按 type 分派」顶多拿回这 35ms，却要把 8 个分支重写成一张分派表：**可读性换 0.6%，不值。**
- **方案 ②「单帧文件跳过魔数扫描」前提不成立**：85521 帧分在 200 个文件上，**单帧文件 0 个**（每次 append 各成一帧）；而且帧切分的 `indexOf` 本身只有 **36ms**，跳过它也省不下什么。
- **`worker_threads` 真并行只值 30%，也不做**：同数据实测 **1 线程 5454ms / 2 线程 3840ms / 4 线程 4007ms / 8 线程 5827ms**（16 逻辑核）—— 最好也只有 30%，再加线程就被读盘与内存带宽吃掉，还要换来跨线程生命周期与错误语义全改。**注意这是真并行，与上一版否掉的「同一线程上的 async 并发」不是一回事**，两个结论别混成一个。
- **「按字节切行、只解命中行」上限不够**：它能省掉 31% 字节的 `toString` 与整份 `split`，上限约 **600ms（10%）**；扣掉新增的字节扫描与逐行解码只剩 **6~8%**，却要重写「非空行 / trim」的口径 —— **本文件最怕的就是口径悄悄变了**，所以不做。
- **`dispatch`（子 Agent 派发）保持现状，并确认不该做成排序键**：它**早已完整交付**（Host 侧 `subagentDispatchStats` + `/stats` 返回，客户端 `dispatchSummaryText` + 文案 + 渲染齐全）。普查 200 个真实会话，**只有 4 个用过派发**（`count` = 10 / 27 / 60 / 126，`parallelism` = 18 / 42 / 46 / 60），**98% 的会话是 0 次**；做成排序键会得到 196 个 `null`，**现在的「详情页展示 + `comparable` 门槛」是正确形态**。

### Verified

- **绝对分解（真实盘 200 个会话 / 同机同数据 5 次取中位）**：`/sessions` **5732ms**；解压 **2332~2506ms（44%）**、`toString('utf8')` **885ms（16%）**、`JSON.parse` **1395~1412ms（24%）**、`split('\n')` **285ms（5%）**、帧切分 **36ms（0.6%）**、`readFile` **114ms（2%）**。样本构成：85521 帧（**428 帧/文件**）/ 767MB 文本 / 183029 行 / 90682 行命中前缀闸门。
- **`node test/apps-host.mjs` → 431 ok / 0 FAIL，`全部通过`，exit 0**：纯注释改动，1.85.0 的 431 条一条没删没改。
- **`node test/logic.mjs` → `PASS extras 402/402`，exit 0**（不变）。
- **`node scripts/docs-check.mjs` → 8 类 / 失败 0 / 警告 1**（第 8 类「排序键数」：文档里的旧口径「12 个排序键」vs `index.js` 里实际 18 个，该类只 WARN，历史叙述有意保留）；**`node scripts/pii-scan.mjs` → `PII clean`**（扫描 41 个文件、0 条命中）；均 exit 0。
- **`npm run changelog:pre-tag` → `PRE-TAG=PASS`，exit 0**：其中「1.85.0 不是 CHANGELOG 最新一段」是一条只提示不拦的 WARN（package.json 在本段写入时仍指向 1.85.0），不影响 PASS。

### 已知限制

1. **`/sessions?limit=200` 仍需约 5.7~6.0 秒** —— 本版**没有让它变快**，只是论证了「在 parse / decompress 上抠没有出路」；真正的解法要么降低窗口里单个会话的测量成本（例如把解压结果落盘缓存），要么改变 `/sessions` 的统计契约，两者都不在「顺手改一下」的量级。
2. **绝对分解数字来自单机单次采样（5 次取中位）** —— 换机器、换 Node 版本会有偏移，**结论（收益 < 10%）比数字本身可靠**。
3. **`worker_threads` 的 30% 收益是在 16 逻辑核机器上测的** —— 核数更少的机器上收益更小，核数更多时反被带宽吃掉。
4. **`dispatch` 只有 4/200 会话有数据** —— 这是数据分布，不是缺陷；因此它不做排序键。

## [1.85.0] - 2026-12-13

**`/sessions` 的 `limit=1` 与 `limit=200` 一样慢：都是 6 秒。** 最直觉的修法 —— 让扫描量跟着 `limit` 走 —— 看起来既安全又必然更快，但它会同时改坏三件事（排序依据、`burn` 的窗口分母、`scanned` 的口径），产物是「同一份数据、不同的 `limit` 给出不同答案」。那不是优化，是数据不一致。**所以本版没有改逻辑**：`index.js` 的改动是 **+12 / −0，纯注释**，把「为什么不能这么优化」写在 `scanSessions` 里，并用 **5 条新断言**把「窗口不许缩」钉住。同时否决了另一个听起来更有希望的假设：**并发从 4 提到 8 没有用** —— 4 / 8 / 16 / 32 四档实测 **6102 / 6095 / 5960 / 6016ms**，±2%，噪声范围内。

### Added

- **`index.js`：`scanSessions` 内 +12 行注释，零逻辑改动**：`const top = list.slice(0, SESSIONS_LIMIT)` 上方写明三条理由 —— ① 排序键（`burn` / `pressure` 等）要全窗口测完才有值，只测前 N 条时 `limit=1` 会退化成「`mtime` 最新那条」而不是「烧得最凶那条」；② `burn` 的分母是**本窗口里三项各自的最大值**（见 `burnMap`），窗口一缩分母就缩，每个会话的 `burn` 都跟着变形（只剩一条时恒等于 100）；③ `scanned` / `statsMissing` / `partial` 描述的是**盘上有多少统计量可用**，也按这个窗口算，窗口一缩它们就跟着缩水，等于谎报「统计更全 / 更缺」。结论写成一句可执行的话：`limit` / `offset` 只在最后一刻切片（`/sessions` 的 `page`），要让它变快只能**降低窗口内单个会话的测量成本**，不能减少窗口的行数。
- **`test/apps-host.mjs` 新增 5 条回归护栏（426 → 431 ok）**：这一版新增的断言不验证「变快了」，只验证「窗口没被偷偷改小」：`limit=1` 只回 1 行、且这一行的统计是真算出来的（`statsReady=true`、`records=10` 而非 `null`）；`limit=1` 回的是 `burn` 最高那行而不是 `mtime` 最新那行（`id=burn-big`、`burn=100`）；`scanned` 在 `limit=1 / 2 / 50 / 200` 之间恒为 4（= 整份清单）；`total` / `truncated` / `partial` / `statsMissing` 四个数逐项不随 `limit` 变化；同一个会话在 `limit=1` 与 `limit=200` 两份响应里**逐字段相同**。

### Changed

- **「扫描窗口固定 `SESSIONS_LIMIT`（200）行」从隐含假设变成写明的契约**：改动前这只是一行 `slice`，没人知道它能不能跟着 `limit` 动；改动后它旁边就是三条不能动的理由，下一个来做性能的人不必再从头推一遍，也不会「顺手优化掉」一个正确性前提。
- **并发假设被实测否决，如实记下**：有人提出「并发从 4 提到 8，6.1s → 3s」。四档实测 **6102 / 6095 / 5960 / 6016ms**，差别在 ±2% 内 —— 因为 V8 的 `zstdDecompress` 是**同步**的，多开 worker 不会让解压并行，只多占内存。写进 CHANGELOG 是为了让下一次不必再从并发上重新试一遍。
- **耗时归因从「解压算法」改成「I/O 等待 + 主线程同步解压的争用」**：给各阶段插桩后（4 worker 并发累加，所以总和大于墙钟）总耗时 6220ms，其中 `readFile` 8532ms（折算约 2133ms，最大项，是 I/O 等待）、zstd 解压 3637ms（约 909ms）、`feed` 解析 2007ms（约 502ms）；目录遍历独立实测 589ms（1247 个会话目录）。**瓶颈不在解压算法本身**，所以换算法不是下一步。
- **没有做的事也写清楚**：没有改 `SESSIONS_LIMIT`、没有改 8 秒预算、没有改 `burn` 的定义、没有加缓存。本版只对「该不该这么改」给出了有依据的答案。

### Verified

- **`limit` 三档实测（冷缓存，同一台机器）**：`limit=1` **6208ms**（`statsReady=1/1`）、`limit=50` **6112ms**（50/50）、`limit=200` **6091ms**（200/200）；同一参数第二次（命中缓存）**2ms**。三档耗时几乎一致不是 bug，而是「`limit=1` 的答案同样需要测完 200 行」的必然结果。
- **变异验证（证明新断言真的能抓到）**：把扫描窗口从 200 改成 1 再跑 —— 5 条新断言里 **3 条红**（返回了 `burn-empty` 而不是 `burn-big`；`scanned` 从 4 变成 0），**另外 2 条仍是绿的**，它们钉的是 totals 与行一致性，这个变异不扰动那些。这里如实记录，不写成「5 条全红」。
- **并发四档实测**：4 → **6102ms**、8 → **6095ms**、16 → **5960ms**、32 → **6016ms**，±2%，噪声范围内。
- **分阶段耗时（4 worker 并发累加，所以总和大于墙钟）**：总耗时 **6220ms**；`readFile` **8532ms**（折算约 **2133ms**）、zstd 解压 **3637ms**（约 **909ms**）、`feed`（解析）**2007ms**（约 **502ms**）；目录遍历 **589ms**（1247 个会话目录，独立实测）。
- `node test/apps-host.mjs` → **431 ok / 0 FAIL**，`全部通过`，exit 0（1.84.0 的 426 条一条没删没改）。
- `node test/logic.mjs` → **PASS extras 402/402**，exit 0（不变）。
- `node scripts/docs-check.mjs` → 8 类 / 失败 **0** / 警告 **1**（第 59 节历史标题，有意保留）；`node scripts/pii-scan.mjs` → `PII clean`；均 exit 0。

### 已知限制

1. **`limit=1` 仍然要 6 秒** —— 本版只是**说明了为什么不能简单优化**，没有解决它。真正的解法要么改 `burn` 的定义（让分母不依赖窗口），要么给每个会话做细粒度缓存；两者都会动对外数字的口径，不是「顺手改一下」。
2. **5 条新断言里有 2 条抓不到「缩窗口」这个变异** —— 它们钉的是 totals 与行一致性，那个变异不扰动这些。它们不是无效断言，但**不能**单独当作「窗口不许缩」的证据。
3. **提高并发没有用** —— 实测 4 / 8 / 16 / 32 四档无差别，因为 `zstdDecompress` 是主线程同步的，多开 worker 不会并行。
4. **`statsMissing` 的口径仍是「扫描窗口 ≤200 行」** —— 与本版无关，但容易误读：它说的是**窗口内**没算出来的行数，不是全盘；窗口固定 200 之后这个口径没变。
## [1.84.0] - 2026-12-13

**v1.83.0 只把「没算出来」变成了一句能读懂的话，没有让它算出来 —— `/sessions?limit=200` 仍在 8 秒预算上被截断，约 1/4 的会话统计为空。** 本版把这条链路从头量了一遍：先按「`Date.now()` 调得太密 + 字符串拼接太多」改了一轮，实测只省 **4.2ms**（预算的 **0.05%**），**如实记下这次找错了地方**；真正的瓶颈是 `acc.line()` 对每个非空行做 **8 次全文 `String.includes`** —— 20 个大会话 350440 行 / 1230MB 文本，这 8 次全文扫描各扫一遍合计 **10073ms**，比 `JSON.parse` 贵得多。改成**只取前 64 字符做一次前缀判断、命中才解析**之后，同一台机器独立实测 5 次：耗时 **8248ms → 中位 6162ms（-26%）**，`statsMissing` 从 **20~40** 变成 **0**，`statsReady` 从 **167/200** 变成 **200/200**。等价性验证是本版最关键的一步：350440 行真实数据里 `type` 落在前 64 字符内 **0 例外**，能累加 usage 的 48482 行全部是两种 type、**0 遗漏**，20 个会话的全部 18 个统计键逐项比对**0 差异**。**8 秒预算本身没动** —— 这一版只是让它在当前体积下够用了。

### Added

- **`index.js`：`HEAD_CHARS = 64` 模块常量 + 一次前缀扫描**：每个非空行只切前 64 字符（`text.length > HEAD_CHARS ? text.slice(0, HEAD_CHARS) : text`），8 个闸门（`tool/call` / `compaction/` / `turn/` / `usage` / `llm/retry` / `job/settled` / `tool/result` / `user/message`）一律改判 `head`，命中才 `JSON.parse(text)`。为什么是 64：行首 `{"type":"` 只占 9 个字符，最长的真实 type 也远短于 55，留足余量。
- **`index.js`：大行不再无条件 `trim()`**：`line.charCodeAt(0) === 0x7b`（行首是 `{`）时直接用原行，其余（空行 / 纯 `\r` / 带前导空白的坏行）照旧 `trim()`。173037 字符的行上 `trim()` 会复制整个字符串；事件行以 `{` 开头是常态（350440 行里 0 例外），前缀闸门看不见行首之外的差别，`JSON.parse` 也容忍行尾空白，与 trim 后**逐字节等价**。`records` 的口径（非空行）**一字没变**。
- **`index.js`：`usage` 闸门从「全文含 usage」收窄为「`head` 含 `assistant/message` 或 `compaction/summary`」**：`usage` 只挂在行尾的 `data.usage` 上，前缀必然看不见，所以按**携带 `data.usage` 的记录类型**认。依据是实测：全文含 `usage` 且真能累加的行共 **48482** 条，其中 **44999** 条是 `assistant/message`、**3483** 条是 `compaction/summary`，其它 type **0 条**。
- **`index.js`：`feed()` 跳过空 `carry` 的拼接**：`acc.carry` 为空是常态（实测本机 46307 帧里 carry 非空 0 次），此时直接切 `text`，结果与 `(carry + text)` **逐字相同**。诚实记账：这条省下的时间在噪声内（500MB 文本上三个变体各约 190ms，差 < 3ms），留着只因为它零风险，**别把它当性能来源**。
- **`index.js`：`feedZstd` / `readSessionLines` 的内层 `Date.now()` 稀疏为每 32 次一次**（`((++tick) & 31) === 0`）：内层是帧边界重试，正常文件第一次就 `break`，那里每帧白取一次时间（`Date.now()` 实测 49ns/次，85387 帧合计约 4ms）。**帧开始前那次检查绝不稀疏** —— 超时最迟在一帧后发现，粒度与改动前一致。
- **`test/apps-host.mjs` 新增 5 条（421 → 426 ok）**：P1 用 200 帧文件 + 「每次取值前进 1 秒」的假时钟，证明预算在**帧循环中途**耗尽时整条会话返回 null、没有半算（实测 `ticks=10 < 200`，说明帧边界那次检查真的还在）；P2 把同一批记录按非换行 ASCII 字节切成 9 帧（carry 一定非空），统计与纯 `.jsonl` 逐字段一致；X1 type 在行首 vs 前面有空格的两种写法，全部对外字段一致；X2 `data.usage` 被长正文推到第 64 字符之后照样累加（9.73 token/事件、0.402 输出/输入）；X3 200KB 超长行仍计 `records`、空行 / 纯空白行不计数（`records=3`，且那一行真的被解析）。

### Changed

- **判据从「8 次全文 `includes`」换成「1 次 64 字符前缀扫描」**：这是本版唯一的性能改动，也是全部改动的理由。8 个 `includes` 要在 1230MB 上各扫一遍，实测 **10073ms** —— 光扫描就十秒，而 8 秒预算里能靠「少扫字节」拿回来的只有这一部分（真实耗时在解压约 62% 与 `JSON.parse` 约 34%）。
- **第一次尝试失败，且如实记在这里**：我先假设是 `Date.now()` 调用太频繁与字符串拼接太多，改完实测只省 **4.2ms**（85387 帧 × 49ns，预算的 **0.05%**）。这个数字是量级推算与实测共同得到的，不是「感觉没用」；写进 CHANGELOG 是为了让下一次不必再从这里开始找。
- **前缀闸门只会更窄，不会更宽**：它少解析「正文里恰好含关键字」的无关行；真正的判据一直是解析后的 `record.type`，所以统计口径不变 —— 这一条由 X1 与 350440 行的等价性比对共同钉住。
- **超时粒度与 8 秒预算都没变**：稀疏的只是「内层帧边界重试」里的取值，帧开始前那次照旧每帧必检，最迟一帧后发现超时。

### Verified

- **真实数据等价性（20 个大会话 / 350440 行 / 1230MB）**：`type` 落在前 64 字符内 **0 例外**；能累加 usage 的 **48482** 行全部是 `assistant/message`（44999）+ `compaction/summary`（3483），**0 遗漏**；20 个会话的全部 **18 个统计键**逐项比对 **0 差异**。
- **瓶颈实测**：行长度 `p50=614` / `p90=6992` / `p99=68226` / `max=173037`；`>10KB` 的行 **25944** 条（7.4%）；8 个 `includes` 全文扫描一遍 **10073ms**。
- **效果（独立实测 5 次）**：改前 **8248ms**、`statsMissing` **20~40**、`statsReady` **167/200**；改后 **6110 / 6117 / 6162 / 6181 / 6383ms**（中位 **6162ms**），5 次 `statsMissing` 全是 **0**、`statsReady` 全是 **200/200**。耗时降 **26%**，而且从「约 25% 算不出来」变成「全部算得出来」。
- `node test/logic.mjs` → `PASS extras 402/402`，exit 0（v1.83.0 的 402 条一条没删没改）。
- `node test/apps-host.mjs` → **426 ok / 0 FAIL**，`全部通过`，exit 0（本版新增 5 条，原 421 条一条没删没改）。
- `node test/fresh.mjs` → **31** 条全过；`node test/examples.mjs` → **34** 条全过；`node scripts/audit-sort-keys.mjs --self-test` → **18/18 通过**，均 exit 0。
- `node scripts/docs-check.mjs` → 8 类 / 失败 **0** / 警告 **1**（第 59 节历史标题，有意保留）；`node scripts/check-doc-refs.mjs` → 三类全绿、悬空 **0**；`node scripts/lint-css-geometry.mjs` → `CSS-GEOMETRY=ok`；`node scripts/pii-scan.mjs` → `PII clean`。
- **回退验证**：把前缀闸门改回全文 `includes` → `test/apps-host.mjs` 仍 **426 条全绿**、20 个会话统计仍 **0 差异**（说明等价性断言没有过拟合到实现细节）。

### 已知限制

1. **前缀闸门假设 `type` 出现在每行前 64 字符内** —— 实测 350440 行 0 例外，但这是**经验事实，不是协议保证**。将来若格式变成 type 后置，统计会**静默漏算**（不报错，只是数字偏小）。
2. **`usage` 闸门收窄为两种 type** —— 实测 0 遗漏，但将来若有新记录类型携带 `data.usage`，需要在这里补一行，否则 token 会静默少加。
3. **本版没有改 8 秒预算本身** —— 只是让它当前够用。会话继续变大时仍可能撞预算，届时 `statsReady=false` 那套解释仍会照旧工作。
4. **`statsReady` / `statsMissing` 的机制仍是 v1.83.0 的** —— 本版没有改它的语义，只让它更少出现。

## [1.83.0] - 2026-12-13

**`/sessions` 的 8 秒解压预算永远不够 —— 无论 `limit` 是 20 还是 200，都在 8.2 秒处被截断，约 1/4 的行统计为空，而界面只留下一片空白或一个「—」，用户无法判断那是「这个会话真的 0 次调用」还是「没扫到」。** 本版**不改预算、也不改解压策略**（那是另一个量级的工作），只先做一件更小、也更该先做的事：**把「没算」变成一句说得清的话**。Host 给每行加 `statsReady`（布尔：这一行的统计到底算出来了没有）、给响应加 `statsMissing`（整数：本次窗口里有几行没算出来）；客户端把 `statsReady === false` 的行显示成 `—` 并挂上「未统计」标记，把「本次 N 行未统计」写在说明条里。要守的还是那条老线：**真 0 与没算必须分开** —— `statsReady === true` 且 `toolCalls === 0` 就是真 0（本机确实存在这样的会话），它与「没算」在屏幕上必然长得不一样。

### Added

- **`index.js`：`statsReadyOf(measured)` 纯函数并导出**：`null` / `undefined`（超预算那一支）→ `false`；`{ degraded: true }`（含 `.zstd` 但本机解不动）→ `false`；其余 → `true`。判据只认 `measureSession` 的返回值，**不认字段是不是 null** —— `records=null` 既可能是超预算、也可能是空目录，而 `toolCalls=0` 是量出来的真 0；拿字段反推会把这两件事重新混成一件，那正是这个字段要分开的东西。
- **`index.js`：`enrichSessions` 返回值从布尔改成 `{ partial, statsMissing }`**，每行**先**写 `session.statsReady = statsReadyOf(measured)`、`statsMissing += 1`，**再**决定往里填什么值。顺序反了（先填 `NO_STATS` 再靠字段猜）就会丢掉「这一行算没算出来」这个独立事实。
- **`index.js`：`publicSession` 与 `/sessions` / `/stats` 响应带 `statsReady`（布尔）/ `statsMissing`（整数，缺省 0）**。`statsMissing` 的口径 = 本次扫描窗口里 `statsReady === false` 的行数，**不按 `offset` / `limit` 的页重算** —— 翻页是切片，不改变「总共有几行没算出来」。
- **`client.js`：`sessStatCell(session, value)` → `{ text, missing }`**：`statsReady === false` → 占位「—」且 `missing: true`（**哪怕字段里混进了数字也不当真** —— Host 已声明这一行没算，把数字当观测值显示出来就等于伪造）；`statsReady === true` 且值是有限数字 → 原样显示（0 就是 0）；其余 → 「—」。占位符收进模块常量 `SESS_STAT_PLACEHOLDER`，渲染处与自测打的是同一个函数。
- **`client.js`：行级标记**：`sessStatsNotMeasured(session)` 只认布尔 `false`，命中时行上带 `data-stats="missing"`、三个统计值格带同一属性的 `title` 说明 —— 悬停看到的话与辅助技术读到的话是同一句。
- **`client.js`：响应级说明条**：`sessionsStatsMissingNote(info, lang)` 只认 Host 的 `statsMissing`（整数且 > 0），缺失 / 0 / 负数 / 坏形状（字符串、`null`、`NaN`）一律返回空串、整条不渲染 —— 不知道几行没算就不解释，更不替 Host 编一个数字；`sessionsStatsMissingRow(h, text)` 是唯一构建入口，复用既有 `.gt-sessions-note` 灰字风格并带 `data-gt="sessions-stats-missing"`，不新增视觉语言。
- **双语串 `sessionsStatsMissing` / `sessionsStatsMissingRow`**（内联 `STRINGS`，zh + en，说明含 `{n}`），文案直接把话说透：「显示为 —，不是 0」—— 用户第一眼就该知道这两者的区别。
- **`test/logic.mjs` 新增 3 条**（399 → **402**）：`statsReady=false` 的行值格是「—」占位（不是 0、不是空白）且带未统计标记；`statsReady=true` 且值为 0 时渲染出真实的 0（不是占位）；响应级说明条只在 `statsMissing > 0` 时出现，中英文案都不判好坏，并复用既有说明条。
- **`test/apps-host.mjs` 新增 7 条**（414 → **421 ok**）：每行都有 `statsReady` 且是布尔（不是 `undefined` / `null`）；正常会话 `true`、**真 0 次调用的会话**（`toolCalls=0`、`records=2`）也是 `true`；**坏 zstd 帧**（解压失败）的会话 `statsReady=false` 且统计字段仍是 `null`（不是 0）；响应级 `statsMissing` 是整数且**等于清单里 `false` 的行数**；超预算（`budget=-1` 真走 `enrichSessions`）`statsReady=false` 且字段仍是 `null`；正常预算下 `statsMissing=0`、`partial=false`；`statsReadyOf` 边界（`null` / `undefined` / `degraded` → `false`，量到全 0 的会话 → `true`）。

### Changed

- **判据从「字段是不是 null」换成「这一行算没算出来」**：这是本版唯一的口径改动，也是全部改动的理由。旧写法只能在统计字段上做文章，而 `records=null` 同时承载「超预算」「空目录」「解压失败」三种原因，没有一种能从字段本身分辨。
- **`statsMissing` 只描述首页扫描窗口**：只在 `limit <= 200` 的那一批里数，且与发出去的行共用同一份扫描结果，**不做第二次扫盘**；翻页拉来的更早会话不计入这个数字，它们的行仍带 `statsReady=false`，行级占位照旧在。
- **说明条不重复说话**：与既有的 `sessionBudgetNote`（讲「统计只覆盖最近 n 个会话」）分工 —— 两者都可能出现时只说 Host 给的那个数，免得同一件事说两遍。
- **扫盘失败分支给 `statsMissing: 0` 是对的**：一条清单都没发出去时没有可解释的空白行，这个 0 不是「没量到」的伪装。
- **老 Host 向后兼容**：响应里没有 `statsReady` 键（`undefined` / 坏形状）时退回逐字段判据，行 DOM 与升级前**逐字一致**，不额外长出一条解释 —— 升级客户端不会让旧 Host 的列表变样。

### Verified

- `node test/logic.mjs` → `PASS 7/7` + **`PASS extras 402/402`**（本版新增 3 条，原 399 条一条没删没改），exit 0。
- `node test/apps-host.mjs` → **421 ok / 0 FAIL**（本版新增 7 条，原 414 条一条没删没改），`全部通过`，exit 0。
- `node test/fresh.mjs` → **31** 条全过；`node test/examples.mjs` → **34** 条全过；`node scripts/audit-sort-keys.mjs --self-test` → **18/18 通过**，均 exit 0。
- `node scripts/docs-check.mjs` → `RESULT=passed`，失败 **0** / 警告 **1**（`docs/ARCHITECTURE.md:1229` 的「12 个排序键」是历史口径，本类只 WARN；本版不改文档）。
- `node scripts/check-doc-refs.mjs` → 三类全绿（C1 引用 237 处 / 定义 79 节；C2 版本引用 1 处 / 定义 87 个版本；C3 文件引用 802 处），悬空 **0**。
- `node scripts/lint-css-geometry.mjs` → `CSS-GEOMETRY=ok`；`node scripts/pii-scan.mjs` → `PII clean`。
- **真实会话盘（缺陷证据）**：`/sessions` 在 `limit=20 / 50 / 100 / 200` 四档耗时 **8247 / 8269 / 8269 / 8248 ms**，四档一律 `partial=true` —— 预算在最少的 20 个会话上就已经耗尽。根因是会话体积：`p10=172KB` / `p50=372KB` / `p90=738KB` / `max=70.1MB`，前 200 大会话合计 **538.7 MB**，而 `measureSession` 是全量解压，`70MB / 38MB / 29MB` 这样的巨型会话**单个就能吃掉整个预算**。
- **200 行真实数据**：`partial=true`、`statsMissing=50`；`statsReady=true` **150** 行 / `false` **50** 行（`statsMissing` 与实际 `false` 行数**完全一致**）；`false` 行的 `records` 全是 `null`；`statsReady=true` 且 `toolCalls=0` 的 **1** 行（21 条记录 / 0 次工具调用，真 0）；`statsReady=false` 且 `toolCalls=null` 的 **50** 行 —— 两者在数据里不再混淆。
- **回退验证 ①**（Host 侧 `statsReadyOf` 恒 `true`）→ `test/apps-host.mjs` 变红 **3** 条，exit 1。**回退验证 ②**（客户端把占位改回显示 `0`）→ 变红 **1** 条 —— 把「没算」伪装成「真 0」必须被拦住。

### 已知限制

1. **本版没有改 8 秒预算，也没有改全量解压策略** ——「前 200 名里混着巨型会话时仍会有约 25% 的行未统计」是**已知且被显式标注**的行为，不是修复。要真正把它们算出来得动 `measureSession` 的策略（增量解压 / 抽样 / 缓存统计结果），留待后续版本。
2. **`statsMissing` 只统计首页扫描窗口（≤200 行）** —— 翻页拉来的更早会话不计入这个数字；它们的行仍带 `statsReady=false`，行级会显示占位，但「本次 N 行未统计」这条说明条不覆盖它们。
3. **`statsReady` 的判据是「解压有没有跑完」，不是「数据本身完不完整」** —— 预算内解压完但内容被截断的会话仍标 `true`，因为这一版没有第二条「截断」信号可用；把两者混成一个布尔会让它两边都不可信。
4. **空目录会话**（有目录但无 `.zstd` / `.jsonl` 文件）目前判 `statsReady=true` 且统计字段为 `null` —— 它确实是「量完了、里面什么都没有」，但它与「真 0」在下游该怎么分，本版没有定论；真盘 200 行里出现 **0** 次，只在 fixture 里可见。

## [1.82.0] - 2026-12-13

**会话列表有 17 个排序键，没有一个回答「这个会话里工具调用失败得多不多」—— 而失败正是「这一轮为什么看起来在动、其实白跑了」最直接的答案。** 本版加第 18 个键 `toolFailRatio`（工具调用失败率 = `isError` 的 `tool/result` 条数 ÷ `tool/result` 总条数）。准入先做数据、后写代码：本机 200 个真实会话里每会话失败**计数**有 7 档（0 次 112 / 1 次 52 / 2 次 18 / 3 次 7 / 4 次 2 / 5 次 1 / 6 次 2，非零 42.3%），而失败**率**有 **48 种取值** —— 比值比计数更有区分度（「4 次调用 2 次失败」与「400 次调用 2 次失败」都叫 2 次失败，但一个坏了、一个只是量大）；与已发布键的 `max|rho|` = **0.5405**（vs `compactions`），低于 0.8 冗余阈值，是独立维度。真正要守的还是那条老线：**0 与 null 必须分开** —— 有 N 条结果、一条 `isError` 都没有是 **0**（真的没失败）；一个文件都没读到（空目录 / 解压失败 / 超预算）是 **null**（没量到）；**读到了但一条 `tool/result` 都没有也是 null** —— 分母为 0 时给 0 会伪造「完美」，这是本键最容易写错、也最该被门禁钉住的一支。

### Added

- **`index.js`：`SESSION_SORT_KEYS` 17 → 18**，`toolFailRatio` 按语义相关性插在 `llmRetries` **之后**、`jobDurationMs` **之前**（它与 `llmRetries` 是同一个问题的两半：模型重试了几次 / 工具失败了几次，都属「这个会话顺不顺」，排在「后台任务跑了多久」这种纯体量量之前）。**不在末尾**：`callGapCv` 继续守着 373 号用例的「列表最后一个键」历史锚点。
- **统计复用同一趟扫描**：`makeCounter` 每行先过 `includes('tool/result')` 子串闸门，命中才 `JSON.parse`，就地累加 `totalResults`（分母）/ `failResults`（分子）两个标量 —— **不新增读盘、不新增按条内存**。大会话 3 万行 / 30MB，第二遍扫是纯白烧。
- **失败标记统一走既有的 `resultIsError`**：实测真实落盘把失败挂在 **`data.message.isError`** 上（`data` 顶层只有 `data.error`，当年只看 `data.isError` 曾把 1408 条真失败全判成 `false`）。本版不另写判据，`resultIsError` 认的几种写法（`data.isError` / `data.message.isError` / `data.error` / `data.result.isError`）全部沿用。
- **`toolFailRatioOf(failCount, totalCount, readFiles)` 纯函数并导出**：`readFiles === 0` → `null`；`totalCount === 0` → **`null`**（分母为 0，比率无定义）；`failCount > totalCount`（坏数据）→ `null`；否则 `Math.round(fail/total*10000)/10000`。真实盘上「一条 `tool/result` 都没有」能构造，但函数契约可以直接钉死 —— 谁把 `totalCount === 0` 那一支改成 `return 0`，`test/apps-host.mjs` 立刻红。
- **`publicSession` / `sortValue` 显式分支**：`typeof === 'number' ? 值 : null`；`NO_STATS` 与 `makeSession` 的初值都是 `null`。`null` 交给既有的「升/降序都在末尾」规则，真实的 `0` 照常参与排序。
- **`test/apps-host.mjs` 新增 8 条断言**（406 → **414 ok**）：字段契约（每行都有键、数字在 0..1 且最多 4 位小数）、**比率算对**（3 条里 2 条 `isError` → `0.6667`）、**0 与 null 分开**（3 条全成功 → `0`；**有 `tool/call` 但 0 条 `tool/result` → `null`**；空目录 / 坏 zstd 帧 → `null`）、降序 `0.6667 → 0 → null×3`、升序 `0 → 0.6667` 且 `null` 仍在末尾、`/stats` 与清单同投影、`toolFailRatioOf` 边界（`0/0` 与 `readFiles=0` 一律 `null`）、插键不倒退（`toolCalls` / `pressure` / `llmRetries` / `jobDurationMs` / `burn` 仍在同一行）。

### Changed

- **分母是 `tool/result` 条数，不是 `tool/call` 条数**：一次调用若根本没产生结果（进程被杀 / 客户端断开），它**不进入分母** —— 那是「没观测到底」，把它当成功会低估失败率，当失败同样没有证据。这条口径写进代码注释与已知限制，别在两处各理解一套。
- **不依赖 `tool/call` 与 `tool/result` 的 id 对称性**：`tool/call` 的 id 在 `data.callId`（顶层），`tool/result` 没有 `data.callId`（只有 `data.toolCallId` / `data.message.source.callId`）。本键**只数条数、不做配对**，因此不会被这个历史坑带歪（当年拿 `data.id` 当配对键，实测 4602 条全配丢）。
- **一屏里两种「没有失败」被拆开**：`0` 只表示「量到了、有结果、一条失败都没有」；`null` 表示「没量到」**或**「一条结果都没有（分母为 0）」。两者在出口与排序里都不是一回事，绝不互相顶替。

### Verified

- `node --check index.js` → exit 0。
- `node test/apps-host.mjs` → **414 ok / 0 FAIL**（本版新增 8 条，原 406 条一条没删没改），exit 0。
- `node test/logic.mjs` → `PASS 7/7` + **`FAIL extras 396/397`，唯一失败是 278「客户端 SESSION_SORT_KEYS 与 Host 逐字一致」** —— 预期内的红：`client.js` 不在本版改动范围，它仍是 17 键，Host 已是 18 键。这条必须由同步 `client.js` 的另一片转绿，不是本键的统计错。
- `node scripts/audit-sort-keys.mjs --self-test` → **18/18 通过**，exit 0（自测用内联 fixture 自带键表，与本键无关）。
- `node scripts/docs-check.mjs` → `RESULT=passed`，失败 **0** / 警告 **5**（原 4）：**`docs-check` 只扫 `README.md` + `docs/*.md`，不扫 CHANGELOG**，所以 `[4/8]` 版本号仍 PASS；5 处全在 `[8/8]` —— 键数旧口径：`README.md:292`、`docs/APPS.md:425`、`docs/APPS.md:461`、`docs/ARCHITECTURE.md:1229`、`docs/ARCHITECTURE.md:1730` 写 17 / 12（实际 18）。**本版不改文档**（不在写入范围），计数对齐留给文档片；这一类只 WARN 不 FAIL。
- `node scripts/pii-scan.mjs` → `PII clean`（扫描 41 个文件，0 条命中）。
- **真实会话盘实测**（`/git-tree/sessions?limit=200&sort=toolFailRatio&order=desc`，1234 个会话里取前 200）：**非 null 155 / 为 0 87 / 为 null 45**；前 10 名 **0.0735 / 0.0682 / 0.0632 / 0.0625 / 0.0571 / 0.0566 / 0.0556 / 0.0526 / 0.0508 / 0.0500**（降序单调，`null` 全在末尾），200 行里失败率有 **60 种取值**。与 `toolCalls` 的 **Spearman ρ = 0.1685**（< 0.8，确认独立）。
- **`null` 的两条来源在真机上都出现了**：45 个 `null` 里 **44 个**是这一遍因为 8 秒预算 `partial=true` 没扫完（`records=null`），**1 个**（`5593b1fa…`，21 条记录 / **0 次工具调用**）是**真的没有 `tool/result`** —— 分母为 0，按定义给 `null` 而不是 0。换个跑次 `null` 会在 45–47 之间抖动（预算边界，改前改后都这样），但「0 条结果 → null」的那 1 个稳定存在。
- **扫描耗时没变**：同一台机、同一批 200 个会话、各 3 跑取中位数，`/sessions` 改前 **8309 ms**（8262 / 8447 / 8309）、改后 **8265 ms**（8265 / 8264 / 8270）。差异在噪声内 —— 因为统计就长在同一趟扫描里，没有第二次读盘（两遍都贴着 `SESSIONS_BUDGET_MS = 8000` 的预算边界）。
- **回退验证 ①**（把比率改成恒 `0`）→ `test/apps-host.mjs` 变红 **5 条**（比率算对、0/null 分离、降序、升序、`/stats` 投影），**409 ok / 5 FAIL**，exit 1。
- **回退验证 ②**（把「分母为 0」改成 `return 0`）→ 变红 **4 条**（0/null 分离、降序、升序、纯函数边界），**410 ok / 4 FAIL**，exit 1。这条专门钉 `null` vs `0`：改值会红，改语义也会红。
- 还原后 `sha256sum` 与回退前的快照一致（`index.js` = `d1b2514e…ce1216`），未使用 `git checkout`。

### 已知限制

1. **分母是 `tool/result` 条数，不含「根本没产生结果」的 `tool/call`**：一次调用若因进程被杀 / 客户端断开而没有结果事件，它不进分母。所以本键回答的是「**有结果的那些调用里，失败占多少**」，不是「发起了多少次调用、其中多少最终失败」。后者需要一个可靠的配对键（`tool/call.data.callId` ↔ `tool/result.data.toolCallId`），且要处理「结果丢失」，本键不承担。
2. **`isError` 是宿主判定的，客户端无法复核**：本键只如实汇总落盘的那个布尔值 —— 宿主判成 `false` 的失败（例如命令成功退出但业务上失败）这里就是 `false`；反之宿主可能把「预期内的报错」（探测式调用、`grep` 没命中）判成 `true`。**失败率高不代表这个会话坏**，名字只描述比率，不含评价。
3. **客户端 / 文档 / 发布待同步**：`client.js` 仍是 17 键 → `node test/logic.mjs` 的 278 号断言红，排序键在界面上还没有入口；`docs` 里五处键数（17 / 12）落在 `docs-check` 的 `[8/8]` WARN 里；而 CHANGELOG 顶部已是 1.82.0、最新 tag 仍是 `v1.81.0`（`package.json` 不在本版写入范围，未动），所以 `node scripts/check-changelog-completeness.mjs` 的 **[F3]** 会红。三件事都属客户端 / 文档 / 发布片，不是本键的统计错。

## [1.81.0] - 2026-12-12

**会话列表有 16 个排序键，没有一个回答「这个会话的后台任务一共跑了多久」—— 而耗时正是「这个会话为什么看起来忙了十个小时」最直接的答案。** 本版加第 17 个键 `jobDurationMs`（每会话所有 `job/settled` 的 `finishedAt - startedAt` 之和）。准入先做数据、后写代码：本机 200 个真实会话里这个量 **200/200 取值互不相同**，p10 ≈ 10.4 s / p50 ≈ 109 s / p90 ≈ 513 s，与工具调用次数的 `max|rho|` 只有 **0.7440**（低于 0.8 冗余阈值）—— 它不是「toolCalls 的另一种写法」，是真的独立维度。口径刻意做到最简：**只数 `job/settled`（后台 bash / pwsh 这类异步任务），只把两条时间戳都合法的事件计入求和**。真正要守的是那条老线：**0 与 null 必须分开** —— 量到了、一条 `job/settled` 都没有是 **0**（真的没跑过后台任务）；一个文件都没读到（空目录 / 解压失败 / 超预算）是 **null**（没量到）；有事件但时间戳全坏也是 **null**（跑了多久不可知），绝不伪造 0。

### Added

- **`index.js`：`SESSION_SORT_KEYS` 16 → 17**，`jobDurationMs` 插在 `callGapCv` **之前**（与 `callsPerTurn` / `llmRetries` 同一处理由：`callGapCv` 是 373 号用例的「列表最后一个键」现场锚点，追加到末尾会把那个历史锚点挪走）。
- **统计复用同一趟扫描**：`measureSession` 里 `makeCounter` 每行已经过一遍 `includes` 子串闸门，本版在其后加一条 `job/settled` 闸门，命中才 `JSON.parse`，就地累加 `jobSettled` / `jobTimed` / `jobMs` 三个标量 —— **不新增读盘、不新增按条内存**。大会话 3 万行 / 30MB，第二遍扫是纯白烧。
- **`jobDurationMsOf(settled, timed, sumMs, readFiles)` 纯函数并导出**：`readFiles === 0` → `null`；`settled === 0` → `0`；`settled > 0 && timed === 0` → `null`；否则返回求和。真实盘上「所有文件都读不到」与「事件时间戳全坏」几乎构造不出来（空目录与坏帧都走 `NO_STATS`），所以把这两条契约做成可直接测的纯函数 —— 谁删掉那一支，`test/apps-host.mjs` 立刻红。
- **`publicSession` / `sortValue` 显式分支**：`typeof === 'number' ? 值 : null`；`NO_STATS` 与 `makeSession` 的初值都是 `null`。`null` 交给既有的「升/降序都在末尾」规则，真实的 `0` 照常参与排序。
- **`test/apps-host.mjs` 新增 7 条断言**（399 → **406 ok**）：字段契约（每行都有键、只可能是 >= 0 的整数或 `null`）、**真的是求和**（3 条 100/200/300 → `600`，不是条数 3 也不是最大值 300；混入坏时间戳的 fixture 只算合法那条 `500`）、**0 与 null 分开**（`jd-zero === 0`；空目录 / 坏 zstd 帧 / 时间戳全坏都是 `null`）、降序 `600→500→0→null×3`、升序 `0→500→600` 且 `null` 仍在末尾、`/stats` 与清单同投影、`jobDurationMsOf` 边界（`readFiles=0` 与 `timed=0` 一律 `null`，耗时恰好 0 仍是 `0`）。

### Changed

- **非法时间戳逐条跳过，不是整体降级**：`startedAt` / `finishedAt` 任一个不是有限数字（缺字段 / 字符串 / null）就跳过这一条；`finishedAt < startedAt`（时钟回拨）同样跳过 —— 否则求和会被一条负值悄悄拉小。同一会话里其它合法事件照旧计入。
- **一个会话内两种「0」被拆开**：`0` 只表示「量到了、一条后台任务都没跑过」，与 `null`（没量到 / 时间戳全坏）在出口与排序里都不是一回事。这条正是本项目铁律「算不出来给 null，绝不伪造 0」在本键上的落地。
- **不含同步工具调用耗时**：这是刻意的口径取舍 —— 同步调用没有 `job/settled`，把它折进来需要另一份配对逻辑（并且会和 `turns` 的口径打架），本键不承担。

### Verified

- `node --check index.js` → exit 0。
- `node test/apps-host.mjs` → **406 ok / 0 FAIL**（本版新增 7 条，原 399 条一条没删没改），exit 0。
- `node test/logic.mjs` → `PASS 7/7` + **`FAIL extras 395/396`，唯一失败是 278「客户端 SESSION_SORT_KEYS 与 Host 逐字一致」** —— 预期内的红：`client.js` 不在本版改动范围，它仍是 16 键，Host 已是 17 键。这条必须由同步 `client.js` 的另一片转绿，不是本键的统计错。
- `node scripts/audit-sort-keys.mjs --self-test` → **18/18 通过**，exit 0（自测用内联 fixture 自带键表，与本键无关）。
- `node scripts/docs-check.mjs` → `RESULT=passed`，失败 **0** / 警告 **4**（原 1）：`README.md:292`、`docs/APPS.md:425`、`docs/APPS.md:461` 写「16 个排序键」，`docs/ARCHITECTURE.md:1229` 写「12 个」—— 实际 17。本版**不改文档**（不在写入范围），计数对齐留给文档同步那一片；这类只 WARN 不 FAIL。
- `node scripts/pii-scan.mjs` → `PII clean`（扫描 41 个文件，0 条命中）。
- **真实会话盘实测**（`limit=200&sort=jobDurationMs&order=desc`，取 `partial=false` 的完整一遍）：非 null **200**、为 0 **1**、为 null **0**、**200 个取值互不相同**；前 10 名 **37041 / 20732 / 20422 / 18032 / 12397 / 6807 / 2135 / 1013 / 935 / 917 秒**（降序单调，`null` 全在末尾）。唯一的 0 是 `5593b1fa…`（21 条记录 / 0 次工具调用），确实没跑过后台任务 —— 那是量出来的 0，不是没量到。
- **独立复算**：对第一名的会话单独解压、逐条求和 `job/settled` → **1694 条事件 / 36,425,244 ms**，与插件同一时刻的输出**逐毫秒一致**（之后该会话仍在跑，复测值继续增长，属实时数据）。
- **扫描耗时没变**：同一台机、同一批 200 个会话，`/sessions` 改前 6 跑中位数 **8258 ms**（8091 / 8247 / 8252 / 8264 / 8291 / 8309），改后 6 跑中位数 **8245 ms**（8143 / 8154 / 8243 / 8246 / 8269 / 8278）。两者都贴着 `SESSIONS_BUDGET_MS = 8000` 的预算边界，`partial` 在改前改后都会随机为 `true`（改前 6 跑里 3 次、改后 6 跑里 3 次）—— 那是既有的预算边界抖动，不是本版引入的回归。
- **回退验证 ①**：把 `measureSession` 的 `jobDurationMs` 改成恒 `0` → `test/apps-host.mjs` 变红 **5 条**（求和、0/null 分离、降序、升序、`/stats` 投影），exit 1。
- **回退验证 ②**：删掉 `jobDurationMsOf` 里的 `readFiles > 0` 判据（「读不到也返回求和/0」）→ 变红 **1 条**（纯函数边界：`readFiles=0` 本应 `null`），exit 1。两条一起钉住「绝不伪造 0」：改值会红，改语义也会红。
- 还原后 `sha256sum` 与回退前的快照一致（`index.js` = `991fae0f…fcddd2`），未使用 `git checkout`。

### 已知限制

1. **`jobDurationMs` 只算 `job/settled`，不含同步工具调用的耗时**：同一个「跑了 10 分钟」的观感，可能一半来自同步 `bash` 调用而不是后台 job，本键只回答后者。要总耗时得看 `turns.spanMs` 或 `turnDuration`，两者口径不同、不能相加。
2. **耗时受机器负载影响，不能跨机器/跨时段比**：同一个 job 在空闲机与满载机上可能差几倍；本键适合**同一台机、同一时期**内横向排「谁的后台任务最重」，不适合当性能基准。
3. **客户端待同步**：`client.js` 仍是 16 键，`node test/logic.mjs` 的 278 号断言暂时红，排序键在界面上还没有入口；`docs` 里三处「16 个键」与一处「12 个」也因此落到 `docs-check` 的 WARN 里。两件事都由后续的客户端 / 文档同步片收口，不是本键的统计错。

## [1.80.0] - 2026-12-12

**会话列表有 15 个排序键，没有一个回答「这个会话被 LLM 重试了几次」—— 而重试正是「这一轮为什么这么慢」最常见的原因。** 本版加第 16 个键 `llmRetries`（每会话 `llm/retry` 事件条数）。准入条件先做数据、后写代码：60 个真实会话里每会话重试次数有 **7 种取值**（0/1/2/4/6/14/26），非零会话占 **38.3%**，不是「全 0 的伪指标」。口径刻意做到最简 —— **只数事件条数，不看失败严重性、不设阈值、不认 code 白名单**：`failure.code` 缺失的那条照样计入（它确实重试了），未来新增的 code 也不需要改代码。真正要守的是另一条线：**0 与 null 必须分开** —— 读到文件、里面一条重试都没有是 **0**（有效观测）；一个文件都没读到（空目录 / 解压失败 / 超预算）是 **null**（没量到），绝不伪造 0。

### Added

- **`index.js`：`SESSION_SORT_KEYS` 15 → 16**，`llmRetries` 插在 `callGapCv` **之前**（与 `callsPerTurn` 同一处理由：`callGapCv` 是 373 号用例的「列表最后一个键」现场锚点，追加到末尾会把那个历史锚点挪走）。
- **统计复用同一趟扫描**：`measureSession` 里早就有 `retryCodes`（`llm/retry` 的 `failure.code` 数组，`/stats` 的 `retries` 用它），本版直接用它的长度当条数 —— **不新增读盘、不新增解析、不新增内存**。大会话 3 万行 / 30MB，第二遍扫是纯白烧。
- **`llmRetriesOf(codes, readFiles)` 纯函数并导出**：`readFiles === 0` → `null`，否则 `codes.length`。真实盘上「所有文件都读不到」几乎构造不出来（空目录与坏帧都走 `NO_STATS`），所以把这条契约做成可直接测的纯函数 —— 谁删掉那一支，`test/apps-host.mjs` 立刻红。
- **`publicSession` / `sortValue` 显式分支**：`typeof === 'number' ? 值 : null`；`NO_STATS` 与 `makeSession` 的初值都是 `null`。`null` 交给既有的「升/降序都在末尾」规则，真实的 `0` 照常参与排序。
- **`test/apps-host.mjs` 新增 7 条断言**（392 → 399 ok）：字段契约（每行都有键、只可能是整数或 `null`）、条数真的被统计（`rc-three=3` / `rc-seven=7`，含一条没有 `failure.code` 的重试）、**0 与 null 分开**（`rc-zero===0`、空目录与坏 zstd 帧都是 `null`）、降序 `7→3→0→null→null`、升序 `0→3→7` 且 `null` 仍在末尾、`/stats` 与清单同投影、`llmRetriesOf` 边界（`readFiles=0` 一律 `null`）。
- **`scripts/audit-sort-keys.mjs` 的 `SORT_KEYS` 补第 16 个键**（插在 `callGapCv` 之前，与 `index.js` 逐字同序），脚本头两处「15 个」改成 16；`--self-test` 用的内联 fixture 自带键表，**18/18 不变**。

### Changed

- **刻意绕开 `turn/end.reason`**：本键只数 `llm/retry`，不碰 `turn/end.reason.kind` —— 后者是**对象**（`{kind:"completed"}`），本项目历史上被当字符串用坑过两次。要 `kind` 的人必须写 `reason.kind`，这里不需要它就不引入这个风险。
- **重试次数与「重试原因种类」是两件事**：`/stats` 的 `retries.kinds` / `byCode` 仍然回答「几种原因」，列表里的 `llmRetries` 只回答「几次」。同一个数可以来自完全不同的病（92 次 TRANSPORT / 12 次 SERVER / 6 次 TIMEOUT 是本机实测比例），所以**不把条数当严重性**。

### Verified

- `node --check index.js` → exit 0。
- `node test/apps-host.mjs` → **399 ok / 0 FAIL**（本版新增 7 条，原 392 条一条没删没改），exit 0。
- `node test/logic.mjs` → `PASS 7/7` + **`FAIL extras 394/395`，唯一失败是 278「客户端 SESSION_SORT_KEYS 与 Host 逐字一致」** —— 预期内的红：`client.js` 不在本版改动范围，它仍是 15 键，而 Host 已是 16 键。这条必须由同步 `client.js` 的另一片转绿，不是本键的统计错。
- `node scripts/audit-sort-keys.mjs --self-test` → **18/18 通过**，exit 0。
- `node scripts/pii-scan.mjs` → `PII clean`（扫描 41 个文件，0 条命中）。
- `node scripts/docs-check.mjs` → `RESULT=passed`，失败 0 条 / 警告 0 条。
- **真实会话盘实测（`limit=200`）**：非 null **200**、为 0 **188**、为 null **0**；前 10 名 `32 / 14 / 13 / 11 / 10 / 6 / 4 / 1 / 1 / 1`（降序单调，`null` 全在末尾）。60 个会话的普查里出现过 0/1/2/4/6/14/26 七档，200 个会话里最高 32。
- **扫描耗时没变**：同一台机、同一批 200 个会话，`/sessions` 改前中位数 **8046.31 ms**（8038.97 / 8046.31 / 8233.75）；改后两次各 3 跑，中位数 **8030.80 ms**（8007.44 / 8030.80 / 8120.30）与 **7984.99 ms**（7895.71 / 7984.99 / 7992.67）。差异在噪声内 —— 因为统计就长在同一趟扫描里，没有第二次读盘。
- **回退验证 ①**：把 `llmRetries` 恒置 `0` → `test/apps-host.mjs` 变红 **4 条**（L2 条数统计、L4 降序、L5 升序、L6 `/stats` 投影），exit 1。
- **回退验证 ②**：删掉 `llmRetriesOf` 里的 `readFiles > 0` 判据（「读不到也返回 0」）→ 变红 **1 条**（L7 `llmRetriesOf` 边界）。这两条一起钉住「绝不伪造 0」：改值会红，改语义也会红。
- 还原后 `sha256sum -c` 与回退前的快照一致（`index.js` = `f6ae4c09…5002df`），未使用 `git checkout`。

### 已知限制

1. **278 号断言现在是红的，要等另一片同步 `client.js`**：Host 已是 16 键，客户端下拉框仍是 15 键（少 `llmRetries`），所以 `node test/logic.mjs` 停在 `extras 394/395`。在客户端补上这个键并把文案（`sessionsSortLlmRetries` 等）一起加好之前，**排序键在界面上没有入口**，只有 API 能按它排。
2. **只数条数，不看严重性与形状**：26 次全是 `TRANSPORT` 与 26 次全是 `SERVER` 取值相同；「一次调用重试 26 次」与「26 次调用各重试 1 次」也取值相同。要区分这两种病得看 `/stats` 的 `retries.byCode` 或 `data.retry` / `step`，本键不承担这个判断。
3. **跨 provider 不能直接比**：重试次数受 provider 的 `maxRetries` / `policyKey` 决定（实测同一台机上有 `maxRetries:4` 也有 10），换个 provider 同一个会话可能是另一个数。这个键适合**同 provider 内横向比**，不适合当「谁的模型更稳」的证据。

### 文档同步（排序键 15 → 16 的计数对齐）

- **`docs/APPS.md`**：`/sessions` 参数表的排序键枚举补 `llmRetries`（位置在 `callsPerTurn` 之后）、计数 15 → 16；「哪些排序键真的有信息」按 **16 键重跑**写回 —— **`ok 7 / collinear 5 / sparse 3 / scale-collapse 0 / degenerate 0 / low-coverage 1`**、前 10 名判据 **`ok 14 / 重复 dense 2 / n/a 0`**（`callsPerTurn` 80.0%、`llmRetries` 87.5%）；「与其它 14 个键」改成 15 个；`sparse` 名单补上 `llmRetries`。
- **`docs/APPS.md` 新增第 16 键的实测段**：覆盖 **99.5%**、**8** 种取值、众数 `0` 占 **95.0%**、`count(M+1)/count(M)` = **4 / 189 = 0.0212** → 判 **`sparse`**（真实低频，不是缺陷）；前 10 名 `32 / 14 / 13 / 11 / 10 / 4 / 1 / 1 / 1 / 1`。**分布极度集中（`0` 占 95%），按实测写，没有美化成「区分度好」**；「没有独立信息」仍是 **6 个**，`llmRetries` 不计入。
- **`docs/ARCHITECTURE.md`**：新增第 79 节（十六个选项，还是六个没有独立信息）；第 70 节标题**不改**（它是 v1.66.0 的历史结论），节首加口径说明、正文两处 15 键叙述标明「当时口径」；第 75 节的 `dense` 计数同样只加历史标注、不覆盖。
- **`README.md`**：`--self-test` 那一行的「15 个排序键的质量普查脚本」改成 16 个。
- 本段只改文档：**没有动 `index.js` / `client.js` / `test/*` / `scripts/*`**，排序键语义、判定判据、阈值一个字没动。
- **注（关于上面「已知限制 1」）**：`client.js` 的同步已完成 —— `SESSION_SORT_KEYS` 现为 **16 键**、`llmRetries` 在 `callsPerTurn` 之后，与 Host 的 `index.js` 逐字同序；「客户端下拉框仍是 15 键 / 排序键在界面上没有入口」这一条**已被随后的客户端同步解除**（本段不改那一行，只在此标注）。

**文档同步的已知限制**：

1. `docs/APPS.md` 的逐键表仍是 v1.66.0 的 **15 行快照**（已标注「不要当成现状」），第 16 键的实测单独成段 —— 不塞进表里，是因为表里的众数占比 / `max|ρ|` 是那一次测量的结果，混进本次数据会把「历史快照」和「本次重跑」搅成一张表。
2. 审计数字绑在**本机会话盘与测量时刻**：`burn` 的众数占比在两次测量之间从 59.0% 掉到 10.6%，`pressure` 的取值数从 9 掉到 7 —— 文档写的是本次值，**换机器复跑会得到不同的数，判据不变**。
3. 排序键数量现在散在四处描述，**没有门禁检查「文档写的键数 = `SESSION_SORT_KEYS.length`」**；下次加键仍要靠人把这几处一起改。

## [1.79.0] - 2026-12-12

**`scripts/docs-check.mjs` 第 6 类（隐私清单）的注释写着「把路由**与 storage 键前缀**抓出来，和 README 隐私段做集合比对」，实现里却只有路由那一半。** 于是 README 隐私段一路写「localStorage 六个键」，而 `client.js` 实际用了 **8** 个 —— 漏掉 `dsh-git-tree:lang` 与 `dsh-git-tree:sort.v1`，挂了很久没人发现。**不是没人查，是「以为有人在查」**：门禁的输出一直是干净的，而干净和「查过了、通过了」长得一模一样。本版把注释里那句承诺**补成实现**（新增 `[6b]`），顺带修掉 `docs/APPS.md` 里一处已经漂移的计数。

### Added

- **`scripts/docs-check.mjs` 新增 `[6b]`：真的从 `client.js` 抓 storage 键并与隐私段比对**，补上第 6 类注释里承诺了、实现里从来没有的那一半。抓取只认**带分隔符**的两个前缀（`dsh-git-tree:` / `dsh.gittree.`），注释里写清了为什么放宽正则会误抓导出格式串、demo 用的 glob 与 DOM id 前缀；归一化只砍尾部的 `<...>` 占位符与末尾分隔符，不用「把中间的分隔符也砍掉」那种写法 —— `:view.v1` 的 `.v1` 是键名的一部分，砍了会把三个独立的键并成一个。集合比对漏的、多的一起报，两边都列出来。
- **一上线就抓到真问题**：`[6b]` 第一次跑就报 README 隐私段**漏 2 个键**（`dsh-git-tree:lang` / `dsh-git-tree:sort.v1`），并列出 `client.js` 实际在用的 8 个键 —— 这条声明偏差此前只能靠人工读，一直没人发现。
- **`docs/SECURITY.md` 补齐完整的 8 键清单**，并点明 `dsh.gittree.calls.v1` 不是「纯 UI 状态」：它的 `detail` 对 `shell` 条目是**整条命令行**、对项目条目是**绝对路径**，只是不含对话正文。

### Changed

- **`[6b]` 判 WARN，不判 FAIL**：修法在 README（不在脚本里），判红只会让人先关闸门。脚本注释与本段都写明升级条件 —— 文档补齐这两个键之后，应把 `warns.push` 改成 `fails.push` 并同步改注释。**这半步不能忘，否则又会退化成「注释说要升、代码没升」。**
- **`docs/APPS.md` 的 `audit-sort-keys` 自测条数 12 → 18**：脚本实际已长到 18 条，文档没跟。数字改对的同时保留「括号里只列到 ⑫」的说明 —— 它解释的是**为什么后 6 条不在正文里逐条复述**，不是数字本身。
- **README 隐私段补齐为「八个键」，并删掉「都是纯 UI 状态」这个概括**（该项由文档线完成，本版不改 README）：两件事缺一不可 —— 只补键，会把「`dsh.gittree.calls.v1` 只是 UI 状态」这个失实概括留在原地；只改描述，清单照样少两个键。
- **第 6 类的注释改成与实现一致**：「路由与 storage 键前缀一起比对」原来是**承诺**，现在才真的是描述；同时把「6b 为什么以前是瞎的」写进注释，下一个人改这块时不必再猜这段为什么分两半。

### Verified

- `node scripts/docs-check.mjs` → `RESULT=passed`，失败 0 条 / 警告 0 条。`[6b]` 第一次跑时曾报 README 隐私段漏 2 个键，那段补齐后归零 —— 这条闸门是**先红过、才转绿的**，不是一开始就绿的。
- `node scripts/check-doc-refs.mjs` → 三类全绿，悬空 0 条。C1 **定义 78 节**（本版新增的就是第 78 节，最大号 78）；C2 在本段落盘后**定义 84 个版本**；C3 **唯一文件 21 个**、不存在 0。三类里只有「悬空 0」是判据 —— 引用条数会与同批其他文档同步浮动（落盘时刻 C1 214 处 / C3 748 处），**不作为常量**写死。
- `node scripts/pii-scan.mjs` → `PII clean`（扫描 41 个文件，0 条命中）。
- `npm run changelog:pre-tag` → `PRE-TAG=PASS`，exit 0。它按 `package.json` 的 1.78.0 检查（本版不改 `package.json`），因此带一条**预期 WARN**「1.78.0 不是顶部段落（顶部是 1.79.0）」—— 把版本号升到 1.79.0 后该 WARN 自然消失。
- `node -e` 三条自检全为 true：新节标题存在于 `docs/ARCHITECTURE.md`、本段 Added / Changed / Verified 三节齐、ARCH 新节里同时出现 `[6b]` 与 storage 键字样。

### 已知限制

1. **`[6b]` 现在只 WARN 不 FAIL，而且要人工升级**：README 补齐键清单后，必须有人把 `warns.push` 改成 `fails.push`（连同注释一起改）。没有这一步，闸门就停在「报了但不算数」的状态 —— 这是有意的取舍，不是遗漏，但它需要被记住。
2. **只比「隐私段那一行」，不扫全文**：`[6]` 与 `[6b]` 都只看同一行里的路由与键名；一旦隐私清单改写成多行或表格，`[6b]` 会因为「这一行没列键」而**静默退出** —— 它不会报错，只会不查。改写那段文字的人需要知道这一点。
3. **只认两个带分隔符的前缀**：`dsh-git-tree:` 与 `dsh.gittree.` 之外的存储（`sessionStorage`、IndexedDB、别的前缀）它抓不到；反过来，注释里出现的键名也算「代码里有」，所以把键名写进注释不会误报，也不会证明这个键真的被用过。

## [1.78.0] - 2026-12-12

**同一个测试文件里，四条断言说「下拉框 144px 放不下」，第五条断言（355）说「宽度上限不再是 144px」。** `client.js` 的真实 CSS 从 v1.55.1 起就是 `max-width:100%` + 按内容取自然宽（`client.js:4527`），块注释里也写清了「别再写死像素」的原因；但 228 / 283 / 291 / 394 的注释、标题与失败信息仍把 144px 当**当前**事实。**断言本身没坏，坏的是理由**：`zh <= 12` / `en <= 32` 这把尺子还在用，解释它的那句话却在描述一个已经删掉的像素上限。更糟的是这把尺子从来没被验证过 —— `en <= 32` 从哪来，没人说得清。本版只改措辞、补一条**真正数过字符**的断言，**运行时行为一字未动**。

### Added

- **`test/logic.mjs` 新增 395 号断言**（`EXTRA_TOTAL` 394 → 395）：直接数 `SESSION_SORT_KEYS` 全部 15 个键的中英文案长度，钉住**实测最长** —— `en <= 25` 字符（`Density trend (direction)`，键 `callDensityTrend`）、`zh <= 11` 字（`每事件输入 token`，键 `tokenInputPerEvent`），**只许变短、不许变长**。阈值放在 `SORT_LABEL_MAX = { en: 25, zh: 11 }` 一处，标题与失败信息都从它取，改数字时不会只改一半。失败信息带上是哪个键、现在多长、上限多少。
- **两个数是量出来的，不是估的**：2026-12-12 用 `node:vm` 加载本仓库 `client.js`，按 `SESSION_SORT_KEYS` → `SESSION_SORT_LABELS` → `STRINGS.zh/en` 逐条数 `String#length`，输出 `MAX zh 11 tokenInputPerEvent` / `MAX en 25 callDensityTrend`。
- **不编造「每字符 = N px」的换算**：没人量过浏览器里一个字符值多少像素，所以 395 只钉字符数，不钉 px。每多一个字符，下拉框（`width:auto`、`max-width:100%`）就再宽一点，最终由 `.gt-sessions-bar` 的 `flex-wrap` 兜成第二行 —— 换行不是错误，只是没人会主动想要。

### Changed

- **4 条断言里的 16 行过时表述改对，一条断言都没删**（228 三行 / 283 五行 / 291 四行 / 394 四行）：注释、标题与失败信息里的「144px 放不下」统一改成「`.gt-sessions-sort` 是 `max-width:100%` + 按内容取自然宽，过长撑不破工具栏，只会被 `.gt-sessions-bar` 的 `flex-wrap` 挤到第二行」。
- **355 号断言块的注释改成过去时**：「CSS max-width:144px 是照中文量的」→「旧上限（max-width:144px）是照中文量的，v1.55.1 起已改成 max-width:100% + 按内容取自然宽」，同一个块里不再前后矛盾；355 本体**保留** `144px` 字面量，它断的就是「不该再有这个值」。
- **`zh <= 12` / `en <= 32` 两个阈值一个没动**：它们仍是有效的经验上限，395 只会更严，不放松任何一条。
- **`docs/APPS.md`「哪些排序键真的有信息」一节重写长度那段**：写明按内容自适应 + 100% 封顶、旧 144px 为什么删、换行只是降级，以及最长选项的实际字符数（en 25 / zh 11）与 395 的位置。

### Verified

- `node --check test/logic.mjs` → exit 0。
- `node test/logic.mjs` → **`PASS 7/7`** + **`PASS extras 395/395`**，0 FAIL，exit 0。
- `node test/apps-host.mjs` → 392 ok / 0 FAIL（本版没碰 `index.js`）。
- `node scripts/lint-css-geometry.mjs` → `CSS-GEOMETRY=ok`（2 条既有静态警告，本版没碰 `client.js` 的 CSS）。
- `node scripts/docs-check.mjs` → `RESULT=passed`（失败 0 条 / 警告 0 条）。
- `node scripts/pii-scan.mjs` → `PII clean`（扫描 41 个文件，0 条命中）。
- `npm run changelog:pre-tag` → `PRE-TAG=PASS`，exit 0。它按 `package.json` 的 1.77.0 检查（本版不改 `package.json`），因此带一条**预期 WARN**「1.77.0 不是顶部段落（顶部是 1.78.0）」—— 把版本号升到 1.78.0 后该 WARN 自然消失，现在留着是因为升版号不属于本版改动范围。
- **`grep -c 144px test/logic.mjs` → 5**，全部落在 355 号断言及其块注释里（355 必须包含 `144px` 字面量，它断的就是「不该再有这个值」）。
- **回退验证 ①**：把 `SORT_LABEL_MAX` 改成 `{ en: 99, zh: 99 }` → 仍然 **`PASS extras 395/395`**（证明 395 不是恒红）。
- **回退验证 ②**：把 `en` 上限改成 20（小于当前 25）→ **395 变红**：`FAIL extras 394/395`，报「en 最长排序文案变长了（callDensityTrend 25 字符 > 上限 20）」，`node test/logic.mjs` exit 1。
- **回退验证 ③**：改回 `{ en: 25, zh: 11 }` 后 `sha256sum` 与备份 `/tmp/lxB.mjs` 一致（`cb8e0f2…4703`），395/395 复绿。

### 已知限制

1. **阈值仍是经验值，没有真实浏览器实测宽度**：12 / 32 与新的 25 / 11 都是字符数，不是 px；换字体、换缩放、换语言排版，真实宽度都会变。本版只把「数过的那部分」钉住，**没有量像素**，所以别把它当成「一定放得下」的证明。
2. **换行是可接受的降级，不保证一定保持单行**：`.gt-sessions-bar` 有 `flex-wrap`，文案再长也只是把工具栏挤成两行 —— 撑不破、不溢出，但「工具栏永远一行」这个承诺不存在。
3. **这条改的是测试的理由与措辞，不改变任何运行时行为**：`client.js` / `index.js` / 选项列表 / 排序逻辑 / CSS / `STRINGS` 文案全部未动，测试断言数只增不减。

## [1.77.0] - 2026-12-12

**下拉框里 15 个排序选项长得一样重要，其中 6 个其实没有独立信息 —— 用户切来切去是在看同一份列表。** v1.75.0 的「前 20 名重叠」审计已经量出 `burn` / `records` / `toolCalls` / `bytes` / `callsPerTurn`（共线）与 `toolEvenness`（覆盖率 37.5%）这 6 个键给不出新的排序，但那条结论只落在文档与 `scripts/audit-sort-keys.mjs` 的输出里，**界面一个字都没说**。本版把实测结论写进下拉文案，照 `pressure`（「压力（≈压缩次数）」，v1.25.0）立下的先例：**只说「和谁排出同一份列表」，不删选项、不改顺序、不动渲染。**

### Added

- **下拉文案标注 6 个键**（`STRINGS.zh` / `STRINGS.en` 共 12 条）：`burn` → 燃烧分（同序记录数）/ `Burn score ≈ Records`（前 20 名与 `records` 重叠 **17/20**）；`records` → 记录数（同序体积）/ `Records ≈ Size`（**17/20** 与 `burn`）；`toolCalls` → 工具调用（同序记录数）/ `Tool calls ≈ Records`（**16/20**）；`bytes` → 体积（排行独立）/ `Size (own order)`（**最高只有 4/20**）；`callsPerTurn` → 每轮调用（部分同序）/ `Calls/turn (partly same)`（**12/20**，过半数但不是同一份列表）；`toolEvenness` → 工具均匀度（六成空）/ `Tool evenness (60% null)`（覆盖率 **37.5%**，即 62.5% 是 null）。
- **`test/logic.mjs` 新增 393 / 394 两条断言**（392 → 394）。393 断 6 个键的文案与审计结论一致 —— 既断语义记号（同序 / ≈ / 独立 / own / 部分 / 空 / null），也断逐字，所以「把文案改回裸指标名」必红；它还**反向**不许 `bytes` 出现「同序 / same」（ρ 0.92 只是值共线，排行最高只重叠 4/20），也不许 `toolEvenness` 出现「没用 / useless」。394 把 228 的尺子（`zh <= 12` 字、`en <= 32` 字符）套到**全部 15 个键** —— 此前只有 228 / 283 / 291 各盯一个键，剩下 9 个键谁超长也没人管。
- **`docs/APPS.md`「哪些排序键真的有信息」一节补一段**：6 个键的文案对照表 + 各自的重叠 / 覆盖率依据，并写明 `bytes` 为什么不能写「同序」、`toolEvenness` 的「六成空」为什么不是「没用」。

### Changed

- **只改文案（含随文案一起更新的注释）** —— `SESSION_SORT_KEYS` / `SESSION_SORT_LABELS` / 渲染代码 / 选项顺序一律未动：279 号断言要求每个选项的 `children` 严格等于 `STRINGS.zh.*` 且列表逐项等于 `SESSION_SORT_KEYS`，改渲染会被它拦住；排序偏好存在 `localStorage`（`dsh-git-tree:sort.v1`），删选项是破坏性变更。
- **382 号断言里 `callsPerTurn` 的逐字期望跟着更新**（`每轮调用次数` → `每轮调用（部分同序）`、`calls per turn` → `Calls/turn (partly same)`）：它守的是「文案就是这一句、没被悄悄改回裸指标名」，不是旧措辞；不同步会留下一处假红。
- **`client.js` 注释同步（中英各三处）**：`toolEvenness` 原来的「（分布）」、`callsPerTurn` 原来的裸指标名，以及新加的一段「6 个键的测量来源」—— 免得下次有人「顺手」把 `bytes` 写成同序。

### Verified

- `node --check client.js` → 通过，exit 0。
- `node test/logic.mjs` → **PASS extras 394/394**，0 FAIL，exit 0。
- `node test/apps-host.mjs` → 全部通过（本版没碰 `index.js`）。
- `node scripts/lint-css-geometry.mjs` → `CSS-GEOMETRY=ok`（2 条警告是既有的「已有 min-width 或 overflow」跳过项）。
- `node scripts/docs-check.mjs` → `RESULT=passed`（失败 0 / 警告 2）。
- `node scripts/pii-scan.mjs` → `PII clean`（扫描 41 个文件，0 条命中）。
- `npm run changelog:pre-tag` → `PRE-TAG=PASS`，exit 0。
- **回退验证 ①**：把 `burn` 的文案改回「燃烧分」→ 393 变红（`FAIL extras 393/394`，报「burn 的 zh 文案被改了（应为「燃烧分（同序记录数）」）」）；还原后 `sha256sum -c` 一致、394/394 复绿。
- **回退验证 ②**：把 `bytes` 改成「体积（同序记录数）」（即误导成同序）→ 393 也变红（报「bytes 的 zh 文案: 体积（同序记录数）」）；同样还原、哈希一致。**这两条证明 393 抓的是「文案与实测脱钩」，不是「只要改了就红」。**
- **`node scripts/audit-sort-keys.mjs`（本机 200 个会话上限、实际 scanned 189）→ 6 个键的名单与文案依据逐条对上**：`burn` 17/20 与 `records`、`records` 17/20 与 `burn`、`toolCalls` 16/20 与 `burn`、`bytes` 最高 **4/20**、`callsPerTurn` **12/20**（判 `ok` 而非 `dup`，正对应「部分同序」）、`toolEvenness` 覆盖 **37.5%**；汇总「没有独立信息的键（6 个）」一行与本版改的 6 个键完全一致。
- **宽度实测**：15 个键全量量了一遍，最长是 `toolCalls` 的 zh **11 字**、`toolEvenness` / `callsPerTurn` 的 en **24 字符**，离 12 / 32 的上限还有余量 —— 394 不是勉强压线。

### 已知限制

1. **文案只是提示，不改变任何排序行为**：点 `bytes` 仍按体积排、点 `burn` 仍按燃烧分排；标出来的是「你可能会看到同一份列表」，既不是「这个选项不能点」，也不是「这个键该删」。
2. **`bytes` 标「排行独立」但 ρ 高达 0.92 —— 两个结论都对**：ρ 量的是值的单调相关，前 20 名重叠量的是用户真正看到的列表，**值高度共线不等于排行相同**。哪天数据变了、它真的和某个键同序，393 会红；那时该改的是文案与依据，不是断言。
3. **标签受 144px 限制，写不了比现在更详细**：`zh <= 12` 字 / `en <= 32` 字符是硬上限（394），所以只能到「同序 / 部分 / 独立 / 空」这一层，具体数字与推理只能去 `docs/APPS.md`。另外「六成空」取的是本轮 37.5% 覆盖率，会话目录还在长、覆盖率会漂，**结论（六成多的会话量不到）不漂**。

## [1.76.0] - 2026-12-12

**`dup` 把两种病因相反的重复混成了一个标签。** v1.75.0 只回答「切换排序键后看到的是不是同一份列表」，没回答**为什么**。实测两种成因的处方正好相反：`compactions` 与 `pressure` 前 20 名 20/20 相同，但两边前 20 行里相邻两行都有 **11/19（0.5789）** 取同一个值 —— 96% 的会话是 0，列表其实是被**同一条次级排序（相等值下按 `mtime` 降序）**排出来的，它们量的是不同的事，**删任何一个都不对**；`burn` 与 `toolCalls` 重叠 18/20，但 `burn` 的相邻同值只有 **0.3684**、`toolCalls` 只有 **0.0526** —— 这两个键的**值本身同序**，该合并或删一个。同一个 `dup` 给出相反的下一步动作，所以本版按 `tieRate` 拆成 `dupTie`（靠同一条次级排序）与 `dupValue`（值本身同序）。

### Added

- **每个键新增两个字段**：`tieRate`（该键**自己**前 20 行里相邻两行取同一值的比例，分母 19）与 `dupKind`（`'dupTie'` / `'dupValue'` / `null`）。`dupKind` 描述的是「它与 `topOverlapWith` 那个键的关系」：两边 `tieRate` 都 `>= TIE_HIGH_SHARE`（0.5）→ `dupTie`，否则 `dupValue`；**不是 `dup` 时为 `null`**（「没有重复」与「重复的原因是值同序」是两件事）。
- **`overlapMatrix(tops, keys, n, seriesOf)` 新增可选第四参数** `seriesOf`（`Map<key, (number|null)[]>`，与 `tops` **同序**的前 20 个值）。不传时 `tieRate` / `dupKind` 一律 `null`，返回结构与 v1.75.0 逐字段兼容（自测 ⑬⑭⑮ 与旧调用方不受影响）。
- **`--self-test` 从 15 条扩到 18 条**：⑯ 两边相邻同值 13/19 = 0.684 + 重叠 20/20 → `dupTie`；⑰ **重叠 20/20 但值两两不同 → `dupValue`**（最关键的一条：它证明「重叠相同 ≠ 机制相同」，若把 `dupKind` 写成恒 `dupTie` 必红）；⑱ 不传 `seriesOf` → `verdict` 仍是 `dup`，`tieRate` / `dupKind` 为 `null`。
- **汇总新增一行机制明细**（表格与 `--json` 都有）：`前 20 名重叠（dup）：5 个 —— 值同序 3 个（burn、records、toolCalls）、靠次级排序 2 个（compactions、pressure）`；JSON 里对应 `summary.dupTie` / `summary.dupValue` / `summary.dupKindLine`（没有机制信息时 `dupKindLine` 为 `null`，不硬编一个「0 个」）。
- **表格新增两列** `相邻同值` / `重复机制`，紧跟在 `重叠判定` 之后；dup 汇总行下面再加一行说明两种机制的处方差异。
- **`--help` 补一节「机制细分」**：dupTie / dupValue 的判据、为什么处方相反、`tieRate` 只看前 20 行、`--skip-overlap` 时新字段为 `null`。

### Changed

- **新增阈值 `TIE_HIGH_SHARE = 0.5`**，注释写明来由：高的一侧 `compactions` / `pressure` 都是 0.5789，低的一侧 `burn` 0.3684、`records` / `toolCalls` 0.0526，0.5 落在 0.3684 ~ 0.5789 的空档里（两侧各留 0.13 / 0.08 余量）。**两边都要满足**：只看自己一侧会把 `burn ~ toolCalls`（自己 0.37、对方 0.05）错判成 `dupTie`。
- **`analyze()` 的行对象补 `tieRate: null` / `dupKind: null` 占位**：这两个字段只有真跑 overlap 才回填，占位让 `--skip-overlap` 与 `--json` 的**字段集合保持稳定**（解析方不用判字段在不在）。
- **`main()` 的 overlap 阶段除 `tops` 外还收集 `seriesOf`**：值序列与 id 序列都取该键降序的前 20 行，`tieRate` 量的才是「用户在这个排序键下看到的这 20 行」。
- **`--json` 的 `criteria` 补 `overlapRows` / `overlapDupRatio` / `tieHighShare` / `tieRule`**：v1.75.0 只把重叠判据写进了人读的表格输出，机器读的 JSON 里看不到阈值。
- **订正文件头「只对本机 Host 发一条 GET」的旧话**：跑 overlap 判据时另有 15 条，`--skip-overlap` 可省。

### Verified

- `node --check scripts/audit-sort-keys.mjs` → 通过，exit 0。
- `node scripts/audit-sort-keys.mjs --self-test` → **18/18 通过**，exit 0。
- `node scripts/audit-sort-keys.mjs`（20:03 的校准快照）→ 表格里 `compactions` / `pressure` 的 `相邻同值` 是 **0.5789** 且 `重复机制` = `dupTie`；`burn` **0.3684**、`records` **0.0526**、`toolCalls` **0.0526** 且都是 `dupValue`；汇总 `前 20 名重叠（dup）：5 个 —— 值同序 3 个（burn、records、toolCalls）、靠次级排序 2 个（compactions、pressure）`，exit 0。**二十分钟后同样的命令再跑，因 `mtime` 漂移变成 6 个（`mtime` 18/20 也进了 dup）、`compactions` 0.6842 —— 见已知限制 3，机制标签不变。**
- `node scripts/audit-sort-keys.mjs --skip-overlap` → exit 0，`相邻同值` / `重复机制` 全列为 `n/a`，且不出现机制明细行（`summary.dupKindLine` 为 `null`）。
- `node scripts/audit-sort-keys.mjs --json` → 合法 JSON（`JSON.parse` 通过），15 个键都带 `tieRate` / `dupKind`；`summary.dupTie = ["compactions","pressure"]`、`summary.dupValue` 含 `burn` / `records` / `toolCalls`；`criteria.tieHighShare = 0.5`，exit 0。
- `node scripts/audit-sort-keys.mjs --help` → exit 0，输出里同时出现 `dupTie` 与 `dupValue`，并写明两者「处方相反」。
- **回退验证 ①**：把 `dupKindOf` 改成恒返回 `'dupTie'` → 自测 **⑰ 变红**（17/18）。
- **回退验证 ②**：把 `TIE_HIGH_SHARE` 从 0.5 改成 **0.3** → 真实数据里 `burn` **仍是 `dupValue`**（它自己 0.4211 够 0.3，但伙伴 `records` 只有 0.0526，「两边都」不成立）；改成 **0.05** 时 `burn` / `records` / `toolCalls` 才一起翻成 `dupTie`，而 `mtime`（0.0000）仍是 `dupValue` —— 证明这条比较是承重的。两条都还原，`sha256` 与备份一致、18/18 复绿。
- `node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- `node scripts/check-changelog-completeness.mjs --pre-tag` → `PRE-TAG=PASS`，exit 0。
- **本版只改 `scripts/audit-sort-keys.mjs` 与本文件**，`index.js` / `client.js` / `test/*` / `package.json` 一个字未动 —— 所以 `verdict` 与 `topVerdict` 的既有结论不变。

### 已知限制

1. **阈值 0.5 是从当前数据定的**（0.3684 ~ 0.5789 的空档），不是理论推导；出现 0.45~0.55 的骑墙样本时说明这个键的同值程度正好在中间，那是需要重定阈值的信号。另外判据是**合取**：伙伴那一侧低时，自己再高也不会判 `dupTie`（`burn` 0.4211 对 `records` 0.0526 就是 `dupValue`）—— 这是有意的，机制描述的是**一对键**的关系。
2. **`tieRate` 只看前 20 行**：第 21 行之后是否同值不影响它；样本不足 20 个有值行、或值序列短于 20 个位置时 `tieRate` 为 `null`（不猜）。**整列都是 `null`（覆盖率 0）时也是 `null` 而不是 1.0** —— 那种情况下 `dupKind` 按「不满足两者都 >= 0.5」记 `dupValue`，等于「不知道机制」，不是「确认值同序」。
3. **名单和数字会漂移**：`dup` 是当时 `mtime` 序的快照。实测同一小时内 `compactions` 的 `tieRate` 从 0.5789 走到 0.6842，`mtime` 与 `compactions` 的重叠从 15/20 涨到 18/20（`ok` → `dup`），dup 名单从 5 个变 6 个。**稳定的只有机制标签**（`compactions` / `pressure` 始终 `dupTie`，`burn` / `records` / `toolCalls` 始终 `dupValue`），具体数字不要当基准。

## [1.75.0] - 2026-12-12

**加一条用 ρ 量不到的判据：切换排序键后，用户看到的是不是同一份列表。** 15 个键两两比前 20 名 id 集合，实测 **5 个键判 `dup`**：`compactions` 与 `pressure` **前 20 名完全相同（20/20）** —— 用户在这两个选项之间切换，看到的是**一字不差的同一份列表**；`burn` 与 `toolCalls`（18/20）、`records` 与 `burn`（17/20）同理。而 `collinear` 只按 |ρ| 标出前一对，**ρ 量的是值的单调相关，用户看的是列表 —— 这两件事不是一回事**：`mtime` 与 `compactions` 的 ρ 只有 0.15，前 20 名却重叠 **15/20**（因为 `compactions` 96% 是 0，相等值下按 `mtime` 降序做次级排序，前段其实由时间决定）。

### Added

- **`scripts/audit-sort-keys.mjs` 新增「前 20 名重叠」判据**：对每个键调用一次 `/git-tree/sessions?limit=<n>&sort=<key>&order=desc`，取前 `OVERLAP_ROWS = 20` 个 id；与其它 14 个键逐一算交集，取最大者。`topOverlap / 20 >= OVERLAP_DUP_RATIO (0.8)` → `dup`，否则 `ok`；有值会话凑不满 20 个 → `n/a`（**不拿 3 个样本硬比 20 个位置**）。
- **新增 `--skip-overlap` 开关**：该判据要按 15 个键各排一次（本机约 40 秒），慢环境可跳过；**跳过时 `summary.overlapLine` 为 `null`，其余输出一字不变**。
- **表格新增三列** `前20重叠` / `与谁重叠` / `重叠判定`，与既有 `前10判定`、`max|ρ|` 并排 —— **不替换** `verdict`，也**不替换** `topVerdict`。
- **`--self-test` 从 12 条扩到 15 条**：⑬ 两个键前 20 名 id 完全相同 → 都判 `dup`；⑭ 完全不同 → `ok`（防「只要重叠就算」，那会让 105 对全报）；⑮ 凑不满 20 个 → `n/a`。

### Changed

- **`fetchSessions(limit)` 增加第二个参数 `sortKey`**：传了就拼 `&sort=<key>&order=desc`，不传与原来逐字节一致（现有调用方无需改动）。
- **`summarize(rows)` 增加可选第二参数 `overlaps`**：不传（或传 `null`）时 `summary` 里**不出现** `overlapCounts` / `dup` / `overlapLine`，原有 12 条自测行为不变。
  ~~- **`dup` 进 `summary.redundant` 并集**~~ —— **这条当时写错了，代码里并没有这么做**：`REDUNDANT_VERDICTS` 只有 `scale-collapse / degenerate / collinear / low-coverage` 四项，`dup` 从未进入。实测汇总里 `compactions` / `pressure` 至今不在「没有独立信息的键」名单中（它们被判 `sparse`）。**本条由 v1.76.0 订正；行为未改，只订正这句谎报。**
- **修掉 4 处硬编码的「12 条断言」**（文件头、节标题、函数注释、运行输出），运行输出改成不写死条数。

### Verified

- `node scripts/audit-sort-keys.mjs --self-test` → **15/15 通过**，exit 0。
- `node scripts/audit-sort-keys.mjs` → 汇总 `前 20 名重叠判据：ok 10 / 重复 dup 5 / n/a 0`，exit 0。
- **回退验证（两条，各红 1 条）**：① `OVERLAP_DUP_RATIO = 0.8` → `0` 时 ⑭ 变红（0/20 被判 `dup`）；② 同时破坏两处「凑不满」判断 → ⑮ 变红（`3/20` 被判 `ok`）。还原后 sha256 一致、15/15 复绿。
- `node test/logic.mjs` → `PASS extras 392/392`；`node test/apps-host.mjs` → **392 ok / 0 FAIL**；`fresh` 31 ok；`examples` 34 ok。
- `node scripts/docs-check.mjs` → `RESULT=passed`；`node scripts/check-doc-refs.mjs` → 三类全绿；`node scripts/lint-css-geometry.mjs` → `CSS-GEOMETRY=ok`；`node scripts/pii-scan.mjs` → `PII clean`。
- **本版只改 `scripts/audit-sort-keys.mjs` 与 `package.json`**，`index.js` / `client.js` / `test/*` 一个字未动 —— 所以 `verdict` 与 `topVerdict` 的既有结论不变。

### 已知限制

1. **`dup` 的阈值 0.8（16/20）是从当前数据定的**，不是理论推导；`mtime`~`compactions` 的 15/20 = 0.75 **落在阈值之下、判 `ok`** —— 它确实是「前段被次级排序带偏」的缺陷，但重叠度不够报警，**这条判据漏报它**。
2. **判据要额外发 15 次请求**（本机约 40 秒），且**每次请求的样本可能因会话写入而略有不同**（`mtime` 会漂移）；`total` 从 1172 到 1173 这样的变动会让某几对重叠数在 ±1 之间抖动。**稳定的结论是「20/20 与 17~18/20 这两个量级」，不要拿某一个具体数字当基准。**
3. **`--json` 输出里 `dup` 字段只在跑过 overlap 时出现**；`--skip-overlap` 时相关字段为 `null`，解析方需判空。

## [1.74.0] - 2026-12-12

**上一版的结论被实测推翻，这一版按测量结果改回来。** v1.73.0 说 `toolEvenness` 的前 10 名「原始 entropy 本来就几乎相同」，所以「提高精度没用」。**真去量了原始值，结论相反**：前 10 名的原始值 `0.8157656084` / `0.8202665795` / `0.7929921734` / `0.7927156490` / `0.7940890276` —— **10 个值互不相同**，最小差 **0.00028**。2 位只能分辨 0.01、3 位 0.001，**0.00028 需要 4 位**。改成 4 位后，本机 200 个会话里 **68 个有值会话 68 个不同取值**，众数只出现 1 次（**1.5%**）。

### Added

- **`docs/ARCHITECTURE.md` 新增第 77 节「量一次，别推一次」**：三条论点（两次都没量 / 哪一步推理出了错 / 为什么「不用修」这种错误特别贵）与一条可复用判断，外加「跟着改的数」。
- **`docs/APPS.md` 的 `toolEvenness` 小节**补一段「为什么是 4 位而不是 2 位」：实测原始值、最小差 0.00028、4 位后 68 个不同取值、众数 1.5%；2 位时代的 `7 / 39` 作为历史保留（标明 v1.71.0 ~ v1.73.0 口径）。
- **回归断言（实现侧，本节不代为背书）**：`test/apps-host.mjs` 改写 85 / 91b / 91d，新增 91e（4 位精度真的生效）/ 91f（4 位下端点不变）/ 91g（相邻分布不再塌缩）；`test/logic.mjs` 新增 272b（4 位渲染）/ 272c（该格无定宽）—— 即 +3 / +2 条。

### Changed

- **`toolEvenness` 的对外精度从 2 位小数变成 4 位**：`index.js` 的 `toolEvennessOf` 由 `Math.round(entropy / norm * 100) / 100` 改成 `Math.round(entropy / norm * 10000) / 10000`；`client.js` 的 `toolEvennessText` 同步改成 `Math.round(v * 10000) / 10000`。
- **界面显示不补零**：Host 给 `0.8158` 就显示 `0.8158`，给 `0.793` 就显示 `0.793`（不补成 `0.7930`）—— 补零等于凭空多报一层精度。
- **前 10 名判据的结论随之改变**：4 位口径下 `toolEvenness` 的 `d10 / cap = 10 / 10 = 100%` 判 `ok`，汇总从 `ok 14 / 重复 dense 1 / n/a 0` 变成 `ok 15 / 重复 dense 0 / n/a 0`；2 位口径下的 `7 / 10 = 70%` 与 `39` 个取值作为历史保留。
- **不改任何阈值**：`.gt-session-evenness` 是 `flex: 0 0 auto`（**无定宽**），4 位最宽 `0.8158` 比 `0.82` 多的字符由标题格（`flex: 1 1 auto` + 省略号）让出；`@container` 的 680 / 620 / 560 / 500 四档**一个都没动**。
- **订正两处历史结论**：`docs/ARCHITECTURE.md` 第 76 节加「⚠️ 订正」（「这一次是本来就相同」被推翻），第 74 节「4 位没有必要 —— 用户读不出第 4 位」也一并订正；两处都指向第 77 节。

### Verified

- `node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- `node scripts/docs-check.mjs` → `RESULT=passed`，6 类全 PASS，exit 0。
- `node scripts/check-doc-refs.mjs` → C1 / C2 / C3 全绿、悬空引用 0，exit 0（新增的「第 77 节」有定义）。
- `node -e` 四条自检：本段 `### Added` / `### Changed` / `### Verified` 三节齐；`docs/ARCHITECTURE.md` 含「量一次，别推一次」且第 76 节含「订正」；`docs/APPS.md` 同时出现 `0.00028` 与 `68`；`docs/APPS.md` 不再把「2 位小数」写成 `toolEvenness` 的当前精度（历史引用已标 v1.71.0 ~ v1.73.0）。
- **没有跑 `npm test`、也没有跑测试文件**：本任务只改三份文档（并发纪律），新增断言是否全绿以实现侧那条命令的结果为准，本节不代为背书。
- **没有复跑 `audit-sort-keys` 的真实普查**：本文的 68 / 0.00028 / 1.5% 来自实现侧对原始值的实测；本任务只做文档自检。

### 已知限制

1. **`toolEvenness` 的对外精度从 2 位变 4 位** —— 任何下游按 2 位解析它的代码都要改。
2. **4 位是「实测最小差 0.00028」倒推的**，不是理论最优；若将来出现更细的分布，可能还需要再提。
3. **`.gt-session-evenness` 无定宽**（`flex: 0 0 auto`），所以加宽没有动任何阈值；但**桌面端未截图目视确认**。

## [1.73.0] - 2026-12-12

**上一版的诊断是错的，这一版把它改回来。** v1.72.0 加了一条「前 10 名判据」，把 `toolEvenness`（`7 / 10 = 70%`）判成 `crowded`，并写了「处方是提高精度」。**这个诊断站不住：** 实测 `toolEvennessOf` 返回的是未取整的 `double`（`[99, 1]` → `0.0807931359`；2 位 / 3 位 / 4 位分别是 `0.08` / `0.081` / `0.0808`），**原始精度完全够**。真实原因在别处 —— 前 10 名的 `toolCalls` 是 `8, 27, 50, 46, 34, 28, 36, 34, 43, 45`，**这些会话总共只调用了 8~50 次工具**，工具种类分布在小样本下高度相似，**它们的原始 entropy 值本来就几乎相同**。`0.82` 与 `0.82` 之间没有差别是真的：差别不存在，不是刻度太粗；提高精度只会把连续值显示成 `0.8153` / `0.8201`，那是噪声，不是信息。本版因此把 `crowded` 降级为 **`dense`**：中性词，只说「前 N 名有重复取值」，不报警，措辞里删掉「要提精度」。

### Added

- **`--self-test` 从 11 条变 12 条**：⑫ 钉住「`dense` 只是观察」—— 复用 ⑨ 的 fixture（陪跑键换成打散后的 `1..20`，否则两个键会先判 `collinear`，`redundant` 里出现该键就不再是 `dense` 造成的了），断言它出现在 `summary.dense` 里、**不**进 `summary.redundant`（没有独立信息）的并集、且 `verdict` 仍是 `ok`。

### Changed

- **`crowded` 改名为 `dense`，语义从「缺陷」降为「中性观察」**：`topVerdict` 仍是三档 —— `ok`（`ratio >= 0.9`）/ `dense`（`ratio < 0.9`）/ `n/a`（有值样本 < 10），但 `dense` 不再暗示任何一种处方。
- **汇总行改写**：独立汇总变成 `前 10 名判据：ok 14 / 重复 dense 1 / n/a 0`；明细行是 `前 10 名重复（dense，仅供参考，不是缺陷）：1 个 → toolEvenness（70.0%）` —— **「不是缺陷」四个字是这一段的核心，它必须出现在输出里**。
- **`--help` 与表格下方的判据说明**：删掉「前几名挤在一起，排序读不出差别，要提精度」，改成「`ratio < 0.9` 记为 `dense`：前 10 名有重复取值」，并补上**为什么不能只靠本脚本下结论** —— 要区分「取整压平」与「本来就相同」，需要未取整的原始值，而本脚本只读 `/sessions`（已取整），拿不到；小样本下不同会话的原始值可能本来就相同，任何精度都分不开。所以 `dense` 只作参考，不报警。
- **JSON 字段随语义改名**：`summary.crowded` → `summary.dense`，`criteria.topCrowdedRatio` → `criteria.topDenseRatio`，`criteria.topRule` 的措辞同步；`ok` / `n/a` 两档与 `topDistinct` / `topCap` / `topRatio` / `topWhy` 四个字段一个字没改。
- **阈值常量 `TOP_CROWDED_RATIO` 改名 `TOP_DENSE_RATIO`**（值仍是 `0.9`）：本次真实数据里 `pressure` 是 `9 / 9 = 100%`，文件头与 `--help` 里原来写的 `8 / 8` 一并订正成本次实测值。
- **不改任何指标精度**：`toolEvenness` 仍是 2 位小数；`index.js` / `client.js` / `test/*` / `docs/*` / `package.json` 一个字节都没动。

### Verified

- `node --check scripts/audit-sort-keys.mjs` → 无输出，exit 0。
- `node scripts/audit-sort-keys.mjs --self-test` → `12/12 通过`，exit 0（⑨ 的期望值由 `crowded` 改成 `dense`；⑩ `cap` 生效与 ⑪ 样本不足 `n/a` 两条未动）。
- `node scripts/audit-sort-keys.mjs` → exit 0；`toolEvenness` 的 `前10判定` 是 `dense`（`7 / 10 = 0.7000`）、`pressure` 是 `ok`（`9 / 9 = 1.0000`）；汇总明细为 `前 10 名重复（dense，仅供参考，不是缺陷）：1 个 → toolEvenness（70.0%）`。
- `node scripts/audit-sort-keys.mjs --help` → exit 0，输出里含 `dense` 与「不一定是缺陷」。
- `node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- `npm run changelog:pre-tag` → FAIL 层全过，exit 0。
- **回退验证**：把 `topSpread` 里的 `'dense'` 改回旧的报警词后，`--self-test` 变 `10/12`、exit 1（⑨ 与 ⑫ 两条红）；用备份还原（**没有用 `git checkout`**）并核对 `sha256` 与备份一致，再跑回 `12/12`。
- **没有跑 `npm test`、也没有跑 `test/*.mjs`**：本版只改 `scripts/audit-sort-keys.mjs` 与本文这一节。

### 已知限制

1. **`dense` 只是一个观察，脚本无法区分「取整压平」与「本来就相同」** —— 它只读已取整的 `/sessions`，要判断这一点必须看未取整的原始值（这正是 v1.72.0 判断出错的根因）。
2. **`toolEvenness` 目前仍是 2 位小数** —— 本版**不改任何指标精度**，只改诊断措辞；「提高精度」这个处方在本版被明确撤销。
3. **v1.72.0 的「提高精度」结论已在文档里更正**，但那版 Release 已发布，不会回改。

## [1.72.0] - 2026-12-12

**判据对数据有假设，就会对不符合假设的数据失效。** v1.70.0 那条「旁边那个值还有没有人」依赖「步长 = 1」：众数不是整数就直接标 `n/a`，**完全不检查** —— 而 `toolEvenness` 的众数恰好是 `0.7`，于是它被这条判据漏掉了整整一版。本版加的第二条判据不做任何步长假设，只问「**按这个键降序排，前 10 行有几个不同的值**」，并且**把分子除以理论上限**（`cap = min(10, distinct)`），避免把「本来就没那么多档」误判成「挤在一起」。

### Added

- **`audit-sort-keys` 新增「前 10 名判据」**：`cap = min(10, 该键的全部不同取值数)`、`d10 = 前 10 行的不同取值数`、`ratio = d10 / cap`，`ratio < 0.9` 判 **`crowded`**；有值样本不足 10 个时标 `n/a`（不猜）。
- **`--self-test` 从 8 条变 11 条**：⑨ 前 10 行只有 5 个不同取值 → `crowded`；⑩ **`cap` 生效** —— 总共只有 4 种取值，`4 / min(10, 4) = 1.0` → `ok`（若把分母写死成 10，会算出 0.4000 并误报）；⑪ 只有少量有值样本 → `n/a`。
- **`docs/ARCHITECTURE.md` 新增第 75 节**「前十个名字分不开，排序就白排了」：三条论点（换一个不做假设的问法 / 分子要除以上限 / 为什么 `crowded` 不该进「没用」的名单）与一条可复用判断。
- **`docs/APPS.md`** 补「前 10 名判据」的独立说明（口径表 + 为什么必须用 ratio 而不是 `d10`）、实测汇总行、`crowded` 与 `verdict` 的关系，以及 `toolEvenness` 与 `pressure` 的对比。

### Changed

- **`crowded` 是独立维度，不替换 `verdict`**：`sparse` / `scale-collapse` / `low-coverage` / `collinear` / `ok` 照旧，`crowded` 与它们并排；一个键可以同时是 `sparse` 和 `crowded`。
- **`crowded` 不进「没有独立信息」的并集**：它说的是「排序体验差」，处方是提高精度，不是删键。所以「没有独立信息的键」仍是 **6 个**，`toolEvenness` 照旧因覆盖低在里面，但它现在同时被标 `crowded`。
- **汇总多一列**：`前 10 名判据：ok 14 / 拥挤 crowded 1 / n/a 0` —— 唯一拥挤的是 `toolEvenness`（`7 / 10 = 70%`），`burn` / `callsPerTurn` 是 90% 刚好过线，`pressure` 是 `8 / 8 = 100%` 判 `ok`。

### Verified

- `node scripts/pii-scan.mjs` → `PII clean`，exit 0（新增文字里没有盘符路径、用户目录、token）。
- `node scripts/docs-check.mjs` → `RESULT=passed`，六类全 PASS、失败 0 条 / 警告 0 条，exit 0。
- `node scripts/check-doc-refs.mjs` → C1 / C2 / C3 全绿、悬空引用 0，exit 0（「第 75 节」有定义）。
- `node -e` 四条自检：本段 `### Added` / `### Changed` / `### Verified` 三节齐；`docs/ARCHITECTURE.md` 含「前十个名字分不开，排序就白排了」；`docs/APPS.md` 里自测条数是 **11 条**，且不再以 `8 条` 作为自测条数；`docs/APPS.md` 同时出现 `crowded` 与 `cap`，并写了 `pressure` 的 `8 / 8 = 100%` 对比。
- **没有跑 `npm test`、也没有跑 `test/*.mjs`**：本任务只改文档；`scripts/audit-sort-keys.mjs` 的改动由另一条任务负责，测试链结果不在这里断言。

### 已知限制

1. **`crowded` 的阈值 0.9（前 10 行至少 9 个不同）是从当前数据定的**，不是理论推导 —— 样本变了，这个数可能要重定。
2. **`crowded` 只影响报告，不影响任何指标的计算或排序行为** —— 它是个诊断字段。
3. **`crowded` 不进「没有独立信息」并集** —— 它说的是排序体验，处方是提精度，不是删键。

## [1.71.0] - 2026-12-12

**排序看起来在工作，其实没有信息 —— 因为少给了一位小数。** 默认按 `toolEvenness` 排序时，**前 10 行只有 2 个不同值**（`0.9` × 3、`0.8` × 7）；其余 14 个排序键的前 10 名**至少有 8 个**不同值。根因不是熵算错，而是 `Math.round(entropy / norm * 10) / 10` 把 **40 个不同的原始值压进了 7 个格子**。本版把 Host 的取整改成 2 位，**`client.js` 一个字节都没动** —— 它的 `toolEvennessText` 一直是 `Math.round(v * 100) / 100`。

### Added

- **`docs/ARCHITECTURE.md` 新增第 74 节**「多给一位小数，前十个名字才分得开」：三条论点（排序的意义在于「分得开」/ 精度是显示问题不是计算问题 / 怎么判断该给几位）与一条可复用判断。
- **`docs/APPS.md` 的 `toolEvenness` 小节**补一段「为什么从 1 位改成 2 位」：前 10 行 2 → **7** 个不同值、取值数 7 → **40**、众数占比 32.9% → **6.7%**，并注明**客户端一直按 2 位显示，是 Host 的精度没跟上**。
- **`docs/APPS.md` 的三处「1 位小数」全部改成「2 位小数」**（字段清单、`toolEvenness` 口径、`eventsPerCall` 的对照表），取值域仍是 **0 ~ 1**、界面样例如 `0.83` / `0.44`。

### Changed

- **`toolEvenness` 的对外精度从 1 位小数变成 2 位**：`index.js` 的 `toolEvennessOf` 由 `Math.round(entropy / norm * 10) / 10` 改成 `Math.round(entropy / norm * 100) / 100`，函数头注释同步改成「2 位小数」。
- **过时的交叉引用已订正**：`callDensityTrendOf` 里「同 `toolEvenness` 用 1 位」改成「`toolEvenness` 也已从 1 位提到 2 位，同一个理由」，不再指着一个已经变了的口径。
- **`null` 语义与计算过程一个字没改**：`values.length < 2` 仍回 `null`，没有为了凑精度伪造任何值。
- **`client.js` 没有改动**：`toolEvennessText` 本来就用 `Math.round(v * 100) / 100`，这次只是 Host 补上了它一直在等的精度。

### Verified

- `node scripts/pii-scan.mjs` → `PII clean`，exit 0（新增文字里没有盘符路径、用户目录、token）。
- `node scripts/docs-check.mjs` → `RESULT=passed`，六类全 PASS、失败 0 条 / 警告 0 条，exit 0。
- `node scripts/check-doc-refs.mjs` → C1 / C2 / C3 全绿、悬空引用 0，exit 0（「第 74 节」有定义）。
- `node -e` 四条自检：本段 `### Added` / `### Changed` / `### Verified` 三节齐；`docs/ARCHITECTURE.md` 含「多给一位小数，前十个名字才分得开」；`docs/APPS.md` 里描述 `toolEvenness` 精度的三处（字段清单 / `toolEvenness` 小节 / `eventsPerCall` 对照表）全部是「2 位小数」，旧的「1 位小数」写法 0 处；`docs/APPS.md` 出现「2 位」与 `0.83` 这类 2 位样例。
- **没有跑 `npm test`、也没有跑 `test/*.mjs`**：本任务只改文档；`index.js` 的取整改动由另一条任务负责，测试链结果不在这里断言。

### 已知限制

1. **`toolEvenness` 的对外精度变了**（1 位 → 2 位）—— 任何下游按 1 位小数解析它的代码都要改。
2. **`client.js` 没有改动** —— 它本来就用 `Math.round(v * 100) / 100`，这次只是 Host 补上了精度。
3. **`null` 语义与此无关** —— 唯一工具数 **< 2** 或 0 次调用仍是 `null`，**没有为了凑精度伪造任何值**。

## [1.70.0] - 2026-12-12

**诊断本身也会误诊。** `scripts/audit-sort-keys.mjs` 原来用 `degenerate = modeShare > 50 || distinct < 3` 一把抓，把两种完全不同的病判成同一个 —— v1.66.0 的 `burn`（众数约 59%，121 个不同的原始分被取整压进同一格，**真缺陷**）与 v1.69.0 的 `compactions`（众数 95.5% ~ 96%，192 个会话真的从没压缩过，**真实分布**）都被它叫成 `degenerate`，两轮各误导一次。本版把这一档拆成 **`scale-collapse`**（报警，要改刻度）与 **`sparse`**（不报警，什么都不用改），判据只有一条：**看众数紧邻的 `M+1` 还有没有人**。

### Added

- **新档位 `scale-collapse` 与 `sparse`**：众数占比 > 50% 时不再一律判 `degenerate`，而是看 `count(M+1)/count(M)` —— `>= 0.05` 判 `scale-collapse`（刻度塌缩），`< 0.05` 判 `sparse`（真实低频）。`degenerate` 保留原义（取值数 < 3）。
- **`--self-test` 从 5 条变 8 条**：原 5 条重编号，新增三条 —— ① 众数 60%、`M+1` 比值 0.5 → `scale-collapse`（且不报 `collinear`）；② 众数 80%、`M+1` 计数 0 → `sparse`，且**不进**「没有独立信息」的集合；③ 众数 1.5（小数）→ `M+1` 判据标 `n/a`，不误判成 `sparse` / `scale-collapse`。
- **`docs/ARCHITECTURE.md` 新增第 73 节**「旁边那个值还有没有人」：三个论点（为什么看 `M+1` / 为什么不能只看众数占比 / 这个判据自己也会漏报）与一条可复用判断。

### Changed

- **汇总从此是重跑出来的实测值**：15 个键 → `ok 7 / collinear 5 / sparse 2 / scale-collapse 0 / degenerate 0 / low-coverage 1`。`compactions` / `pressure` 从 `degenerate` 改判 **`sparse`**（众数 0、`count(M)` 192、`count(M+1)` 0、比值 0.0000）；`burn` 从 `degenerate` 改判 **`collinear`**（众数 9.0%，v1.68.0 修好刻度后不再退化）。
- **「没有独立信息的键」从 8 个变 6 个**：`burn` / `records` / `toolCalls` / `bytes` / `callsPerTurn`（共线）、`toolEvenness`（覆盖低）。`compactions` / `pressure` **出列** —— `sparse` 是健康分布，把它算进「没有独立信息」会让人去改一个本来没问题的键。
- **优先级重排**：`degenerate` > `scale-collapse` / `sparse` > `low-coverage` > `collinear` > `ok`。取值太少必须第一个拦：`distinct === 1` 时众数占比必然 100%、`M+1` 必然 0，不先拦住就会把它判成 `sparse`。
- **`docs/APPS.md` 的判据表 / 汇总行 / 优先级 / 自检条数 / 「没有独立信息」名单全部对齐**；`compactions` / `pressure` 那段实测证据（`compactions = 1` 的会话是 0 个）**保留**，口径从「脚本仍会判 `degenerate`，这是它的已知局限」改成「现在脚本也这么判了」。v1.69.0 已知限制第 3 条因此作废 —— 那句描述的是 1.69.0 的脚本状态，**没有回改历史条目**。

### Verified

- `node scripts/pii-scan.mjs` → `PII clean`，exit 0（新增文字里没有盘符路径、用户目录、token）。
- `node scripts/docs-check.mjs` → `RESULT=passed`，六类全 PASS、0 警告，exit 0（正文里未发布的版本一律写「本版」，不写高于 `package.json` 的版本号）。
- `node scripts/check-doc-refs.mjs` → C1 / C2 / C3 全绿、悬空引用 0，exit 0（「第 73 节」有定义）。
- `node -e` 四条自检：本段 `### Added` / `### Changed` / `### Verified` 三节齐；`docs/ARCHITECTURE.md` 含「旁边那个值还有没有人」；`docs/APPS.md` 的汇总行含 `sparse 2` 且旧的「三退化」汇总已消失；`docs/APPS.md` 的「没有独立信息的键」是 6 个，且 `compactions` / `pressure` 不在名单里。
- **没有跑 `npm test`、也没有跑 `test/*.mjs`**：本任务只改文档；`scripts/audit-sort-keys.mjs` 的改动由另一条任务负责，测试链结果不在这里断言。

### 已知限制

1. **`sparse` 不报警** —— 它是真实低频，不需要改；但**「真实低频」也可能掩盖「这个维度根本不重要」**，脚本不做这个判断。
2. **只连着看 `M+1`**，步长不是 1 的塌缩测不出来（按 0.1 取整、按 10 取整的情形）；这是**故意的取舍**：宁可漏报，不要误报。
3. **众数不是整数时判据标 `n/a`** —— 这类指标（`mtime` / `bytes` / 各比值指标）**完全不经过这条判据**，它们的判定只来自覆盖率与相关系数。

## [1.69.0] - 2026-12-12

**这一版没有一行代码改动，它是一次「否决」。** v1.68.0 修掉 `burn` 的刻度塌缩之后，同一个问题又被问了一遍：`compactions` 与 `pressure` 的众数同样在 **95.5% 以上**，是不是同一种病？**实测答案：不是。** 这两个指标一个字符都不改 —— 结论是「不需要改」。

### Added

- **`docs/ARCHITECTURE.md` 新增第 72 节**「同一个症状，两种病」：三条论点（怎么区分刻度塌缩与真实低频 / 为什么这个区分很贵 / 怎么用相邻值占比证明「不是刻度」）、`pressure`「连加精度都没有」的说明，以及一条可复用判断。
- **`docs/APPS.md` 的「哪些排序键真的有信息」小节**补一段「`compactions` / `pressure` 的众数不是下一个 `burn`」：本轮复测的会话数与 `records` 分位、关键证据（**`compactions = 1` 的会话是 0 个**），以及**为什么不加精度、也不删它**。
- **`docs/APPS.md` 的「为什么不用压缩次数直接排」小节**补一段：`pressure` 已经是 1 位小数、取值与 `compactions` 一一对应（单调变换），**没有可改的精度**。

### Changed

- **没有代码改动**：`index.js` / `client.js` / `test/*` / `scripts/*` / `package.json` 一个字节都没动；15 个排序键的计算、判定与界面行为与 v1.68.0 完全一致。
- **订正的是「判据的适用边界」，不是判据本身**：`scripts/audit-sort-keys.mjs` 的 `degenerate`（众数 > 50% 或取值 < 3）**没有改**，本版只是把「它判为退化」与「它真的有问题」之间的区别写进文档。**不改是有意的**：那条判据只看众数占比，分不出「真实低频」与「刻度塌缩」；放宽它就会漏报 `burn` 那类真缺陷，代价比多报两个键大。
- **`compactions` / `pressure` 保持原样**：它们是真实事件计数与其归一化视图，删掉就丢掉「这个会话压过多少次」这个事实 —— 「知道它不分档」和「删掉它」是两件事。

### Verified

- `node scripts/pii-scan.mjs` → `PII clean`，exit 0（新增文字里没有盘符路径、用户目录、token）。
- `node scripts/docs-check.mjs` → `RESULT=passed`，六类全 PASS、0 警告（本版文字没有抬高版本号、没有引用不存在的路径或 npm script）。
- `node scripts/check-doc-refs.mjs` → C1 / C2 / C3 全绿、悬空引用 0，exit 0（「第 72 节」有定义）。
- `node -e` 三条自检：本段 `### Added` / `### Changed` / `### Verified` 三节齐；`docs/ARCHITECTURE.md` 含新节标题「同一个症状，两种病」；`docs/APPS.md` 同时含 `compactions = 1` 与「0 个」这句证据。
- **没有跑 `npm test`**：本版不含代码改动，测试链结果不随本版变化。

### 已知限制

1. **本版是一次「否决」**：验证了 `compactions` / `pressure` **不需要**像 `burn` 那样改精度。代码没动的缺点是「改对了」与「本来就对」在 diff 上长得一样 —— 所以判据写进了第 72 节，而不是只留一句「检查过，没问题」。
2. **`compactions = 0` 占 96% 是本机数据的真实分布**：换一台机器占比会不同，**结论（不是刻度问题）仍然成立**，但具体百分比不通用；文档里的百分比都带本机样本口径，不要当成跨机器的常数引用。
3. **`audit-sort-keys` 仍会把 `compactions` / `pressure` 判为 `degenerate`** —— 那个判据只看众数占比，**不知道「真实低频」和「刻度塌缩」的区别**。这是判据的已知局限，本版没有改它（改了会让它漏报真缺陷）。

## [1.68.0] - 2026-12-12

**`burn` 是会话列表的默认排序键，却有 60.3% 的会话取同一个值 `1` —— 这个分数几乎不区分会话。** 根因不是权重（一个权重都没动），是**整数刻度配 66 倍长尾**：`maxRecords = 25335`、`records` 中位 382，`0.5 × records/maxRecords` 在中位处只有 **0.0075**，多数会话的原始分挤在 **0.6 ~ 2.6**，整数只剩 `0` / `1` / `2` / `3` 四档可用。本版把刻度改成 **1 位小数**（`Math.round(raw*10)/10`，上限仍收口在 100.0）。

### Added

- **`index.js` 新增 `burnScore(raw)`**：`Math.min(1000, Math.round(raw*10)) / 10`，对外值域 **0 ~ 100.0（1 位小数）**。先 `min` 收口再除 10，是因为三项都取最大值时浮点求和可能是 `100.00000000000001`，×10 后 `round` 会得到 `1001` —— 取整规则不能突破契约上界。
- **`docs/APPS.md` 的 `burn` 小节**：原始分与取整规则拆成两步写（`raw` / `burn`），补上「`0` 是真实观测、`null` 才是没统计」，并补一段「为什么从整数改成 1 位小数」，含四方案同分母对比表。
- **`docs/ARCHITECTURE.md` 新增第 71 节**「六十六倍的长尾，用整数是量不了的」：三条论点（相对分在长尾上必然塌缩 / 取整方向救不了分辨率 / 为什么选 `round` 不选 `ceil`）与一条可复用判断。

### Changed

- **`publicSession` 的有效性判据**：`Number.isInteger(burn)` → `typeof burn === 'number' && Number.isFinite(burn)`。旧判据会把 `53.4` 判成 `null`，等于「算出来了却说没算出来」；`null` 语义仍由 `hasStats` 决定，没统计出来的照旧 `null`。
- **`burnScore` 对 `raw <= 0` 返回 `0`**：三项都量到、但原始分极低是**真实的 0**，抬成 `0.1` 就是把「什么都没发生」伪造成「有一点点燃烧」。
- **会话行的分数文本改成 `burn.toFixed(1)`**：`53.44 → 53.4`、`0 → 0.0`、`100 → 100.0`；不补零的话 `100` 与 `100.0` 长得不一样，一列右对齐的数字会跳位。
- **`.gt-session-score` 的 `flex-basis` 从 `2.4em` 改到 `3.1em` 并加 `white-space:nowrap`**：`100.0` 是 5 个字符，`2.4em` 装不下，会溢出压到色条上。
- **`burn` 的同值堆叠被打散**：取值数 12 → 37、最低两格占比 81.5% → 1.0%、`burn = 1` 的占比 40.5% → 9.5%。第 70 节的排序键普查把 `burn` 算在「退化」里，那是整数刻度的判定；本版没有重跑普查，所以不宣布新档位 —— 但「8 个键没有独立信息」的总数不变（它仍与 `records` 共线）。

### Verified

- `node scripts/pii-scan.mjs` → `PII clean`，exit 0（新增文字里没有盘符路径、用户目录、token）。
- `node scripts/docs-check.mjs` → `RESULT=passed`，六类全 PASS、0 警告（版本号那一类只看 `README.md` 与 `docs/*.md`，本段在 CHANGELOG 里，不参与）。
- `node scripts/check-doc-refs.mjs` → C1 / C2 / C3 全绿、悬空引用 0，exit 0。
- `node -e` 四条自检：本段 `### Added` / `### Changed` / `### Verified` 三节齐；`docs/ARCHITECTURE.md` 含新节标题；`docs/APPS.md` 与 `docs/ARCHITECTURE.md` 里都不再把 `burn` 描述成整数刻度；两文件里都出现 `Math.round(raw*10)/10`。

### 已知限制

1. **`burn` 的对外类型变了**（整数 → 1 位小数）。任何按整数解析、比对或展示它的下游代码都要改 —— 这是破坏性变更，本版只保证 Host 与自带 `client.js` 一致。
2. **`Math.ceil` 方案被实测否决**：整数 `ceil` 把最低两格集中度从 65% 推到 **81.5%**（比 `round` 更差），因为它把小数部分大的会话推进同一格。本版用 `round`，不要把它当成「更保守」的替代再提一次。
3. **权重 0.5 / 0.3 / 0.2 一个字没动** —— 本版只改刻度分辨率，不改公式语义；分数量级、排序方向、`null` 语义都不变。

## [1.67.0] - 2026-12-12

**上一版加的 `scripts/audit-sort-keys.mjs` 当时没接进 `npm test`，所以它不在回归里 —— 一个没人跑的检查等于没有检查。** 本版把它接进去，但**只接自检那一半**：进 CI 的是 `--self-test` 的 5 条内联断言，需要真实会话数据的完整普查仍然只能单独跑。

### Added

- **`npm test` 新增一段**：`node scripts/audit-sort-keys.mjs --self-test`（位置：CHANGELOG 闸门之后、`test/install.mjs` 之前，是第 13 段）。整条 `test` 链从 15 段变 16 段。
- **两个独立入口**：`npm run audit:sort`（完整普查，读本机真实会话）与 `npm run audit:sort:test`（只跑 5 条内联自检，不读盘）。CI 走后者，人走前者。
- **`docs/APPS.md` 的「哪些排序键真的有信息」小节补了接线说明**：它现在已进 `npm test`（只跑自检），完整普查仍要单独跑，以及为什么必须这么分。

### Changed

- **为什么只接 `--self-test`、不接完整普查**：CI 是 3×2 矩阵（Node 20 / 22 / 24 × ubuntu / windows），**CI 环境里没有真实会话数据**。完整普查在没有样本时是 **`exit 2`** 并明确打印「这是「测不了」，不是通过」—— 这个行为是对的（判不了就说判不了），只是**不能进 CI**，否则流水线会把「没有样本」报成「检查失败」。
- **`--self-test` 走内联 fixture**：`main()` 里第一件事就 `process.exit`，根本不调 `fetchSessions`，所以不读磁盘、不连 Host，在任何干净 clone 上都能跑出确定结果。
- **为什么不额外加 `node --check`**：`test` 链里已有 6 个文件没有 `--check`（`test/logic.mjs`、`test/apps-host.mjs`、`test/install.mjs`、`test/fresh.mjs`、`scripts/docs-check.mjs`、`scripts/audit-sort-keys.mjs`）。`--self-test` 本身就要 node 解析并执行该文件，语法错误一样会红，加 `--check` 是**零增量**；而且它会破 `scripts/docs-check.mjs` 的「入口数量」断言（那条断言要求文档里的入口计数与实际 `--check` 条数一致）。

### Verified

- `node scripts/pii-scan.mjs` → `PII clean`，exit 0（新增文字里没有盘符路径、用户目录、token）。
- `node scripts/docs-check.mjs` → `RESULT=passed`，六类全 PASS（npm script 引用 / 文件路径引用 / npm test 组成描述 / 版本号 / 能力承诺 / 隐私清单）。
- `node scripts/check-doc-refs.mjs` → C1 / C2 / C3 全绿、悬空引用 0，exit 0。
- `node -e` 三条自检：本段含 `### Added` / `### Changed` / `### Verified` 三节；`docs/APPS.md` 同时含 `npm run audit:sort` 与 `--self-test`；两个文件里都没有盘符路径。

### 已知限制

1. **接进 `npm test` 的只有 `--self-test`**（内联 fixture）：5 条断言验的是判定逻辑与聚合函数，**不验真实会话数据上的分布结论**。完整普查仍需真实会话，**CI 里跑不了**，只能由人在本机跑 `npm run audit:sort`。
2. **`scripts/audit-sort-keys.mjs` 没有 `node --check`**：`test` 链里已有 6 个文件同样没有，这是仓库惯例；`--self-test` 会解析并执行该文件，语法错误一样会红。
3. **本版只改构建脚本与文档**：15 个排序键的计算、判定判据、界面行为、API 全部不变，排序结果与上一版一致。

## [1.66.0] - 2026-12-12

**这一版不新增任何指标，只回答一个从没被系统回答过的问题：15 个排序键里，哪些真的有信息。** 答案是 **8 个没有**（3 退化 / 4 共线 / 1 覆盖低）—— 而这 8 个**一个都没删**：删排序键是破坏性变更。

### Added

- **`scripts/audit-sort-keys.mjs`**（零依赖 ESM，`node scripts/audit-sort-keys.mjs`）：对 `/sessions?limit=200` 的 200 个真实会话，逐键算 **覆盖 / 取值数 / 众数占比 / 与其它 14 个键的最高 Spearman |ρ|**，并按固定判据给出 `degenerate` / `low-coverage` / `collinear` / `ok` 四档判定。
- **`docs/APPS.md` 新小节「哪些排序键真的有信息」**：15 键逐行实测表（覆盖 / 众数 / 最大 |ρ| / 与之最相关 / 判定）、判据与优先级、8 个没有独立信息的键名，以及两条具体发现。
- **`docs/ARCHITECTURE.md` 第 70 节「十五个选项，八个没有独立信息」**：三个论点 —— 选项多不等于选择多 / 退化与共线是两种病 / 为什么不删。

### Changed

- **`docs/APPS.md` 的 `sort` 参数行**加了一句指路：15 个键里有 8 个没有独立信息（3 退化 / 4 共线 / 1 覆盖低），详见新增小节。
- **退化与共线被拆成两种病**：退化（众数 > 50% 或取值 < 3）**要修指标**，共线（与其它键 |ρ| > 0.8）**要删选项** —— 尽管本版两种都没动。判定优先级写死为 `degenerate` > `low-coverage` > `collinear` > `ok`。

**汇总：`ok 7 / collinear 4 / low-coverage 1 / degenerate 3`。** 没有独立信息的 8 个键是 `compactions` / `pressure` / `burn` / `records` / `toolCalls` / `bytes` / `callsPerTurn` / `toolEvenness`。

### Verified

- `node scripts/docs-check.mjs` → `RESULT=passed`，六类全 PASS（npm script 引用 / 文件路径引用 / npm test 组成描述 / 版本号 / 能力承诺 / 隐私清单）。
- `node scripts/check-doc-refs.mjs` → C1 / C2 / C3 全绿、悬空引用 0，exit 0（新增的「第 70 节」引用有定义，`scripts/audit-sort-keys.mjs` 真实存在）。
- `node scripts/pii-scan.mjs` → `PII clean`，exit 0（新增文字里没有盘符路径、用户目录、token）。
- `node -e` 三条自检：新 CHANGELOG 段含 `### Added` / `### Changed` / `### Verified` 三节；`docs/APPS.md` 含 8 个键名与 `degenerate`；`docs/ARCHITECTURE.md` 含第 70 节标题且不含盘符路径。

### 已知限制

- **普查只覆盖 `/sessions?limit=200`**（`SESSIONS_LIMIT = 200`），本机实际有 1129 个会话目录 —— **样本是最大的 200 个，不是随机 200 个**，所以众数占比这类数偏向大会话。
- **`toolEvenness` 的 34.5% 覆盖率**有一部分来自旧 Host 不返回该字段，不全是「工具种类不足 2 种」。
- **本版只加脚本与文档，不改任何排序键的行为、不删任何选项** —— 15 个键的计算与排序结果与 v1.65.0 完全一致。

## [1.65.0] - 2026-12-12

**这轮修的是流程，不是文档。** 同一个错误（发布时漏写 CHANGELOG 段）犯了两次（v1.55.1、v1.64.0），每次都要删本地 tag + 删远端 tag + 重打 + force push。**根因不是「忘了」，是门禁放错了位置。**

### Added

- **`check-changelog-completeness.mjs --pre-tag`**：在打 tag **之前**检查 `package.json` 的版本号有没有对应的 CHANGELOG 段。四条判据：**P1** 段存在 / **P2** 有 `### Added` / `### Changed` / `### Verified` / **P3** 正文 ≥ 200 字 / **P4** 该段是 CHANGELOG 顶部（仅 WARN，不拦）。
- **`npm run changelog:pre-tag`** 快捷入口。

### Changed

- **`--pre-tag` 模式下逐条说明跳过了什么、为什么**：
  - ⏭️ **跳过 F1**（每个 tag 都有条目）—— 按 git tag 列表检查，tag 还没打时新版本不在列表里是正常的；
  - ⏭️ **跳过 F3**（顶部 == package.json == 最新 tag）—— tag 还没打，`latestTag` 必然落后于 `package.json`，**检查它只会得到假红**；
  - ⏭️ **跳过 WARN 层**（逐提交关键词）—— 按 tag 区间 `prev..cur` 切分，新版本还没有自己的区间；
  - ↩️ **保留 F4**（版本降序）—— 与 tag 无关，pre-tag 阶段同样成立。
- **F2 与 pre-tag 的 P2/P3 复用同一个 `sectionFails()`** —— 两处规则不会漂移。

**为什么这是「流程」而不是「记账」**：F3 描述的是**已发布状态**，它只能在事情做完之后才拦；而人在打 tag 时需要的是一条能在**动手之前**回答「这个版本有没有 CHANGELOG 段」的检查。**同一个错误犯两次，说明防线放错了位置，不是记性不好。**

### Verified

- `node --check scripts/check-changelog-completeness.mjs` → exit 0。
- `--pre-tag` → `PRE-TAG=PASS`，exit 0（当前 v1.64.0 段正文 1919 字）。
- **无参数模式完全不变**：`CHANGELOG-COMPLETENESS=PASS`，exit 0；**stdout 与改动前基线逐字节相同**（plain 与 `--json` 两种都是）。
- `--json --pre-tag` → 合法 JSON，`mode=pre-tag failed=false`；`--pre-tag --strict` → exit 0；`--help` → exit 0 且含 `--pre-tag` 说明。
- **三条手工验证**（该脚本没有 `--self-test` 框架，`grep` 确认只有另外三个脚本有）：
  - **V1** 当前 v1.64.0 → PASS；
  - **V2** `package.json` 临时改 `9.9.9` → **FAIL**（`❌ CHANGELOG 里没有 `## [9.9.9]` 段`），exit 1；还原后 sha256 `19e8ee28…` 校验一致；
  - **V3** 删掉 1.64.0 的 `### Verified` → **FAIL**（`❌ [P2] v1.64.0 缺小节：### Verified`），exit 1；还原后 sha256 `d0734e66…` 校验一致。
- **额外夹具**（仓库外临时目录）覆盖未走到的分支：非顶部段 → `⚠️ [P4]` 但 PASS（`--strict` 下才 exit 1）；正文 44 字 → `❌ [P3]` exit 1。
- `node test/logic.mjs` → **`PASS extras 388/388`**；`test/apps-host.mjs` → **375 ok / 0 FAIL**；`test/fresh.mjs` → **31 ok**；`docs-check` 6 类全 PASS；`check-doc-refs` 三类全绿；`CSS-GEOMETRY=ok`；`PII clean`。
- **回退验证**：把「缺段 ⇒ FAIL」注释掉后重跑 V2 → 打印 `❌` 却 `PRE-TAG=PASS` exit 0（**本该红没红**）；从备份还原，sha256 `70d71ab4…` 一致，未用 `git checkout`。

### 已知限制

- **`--pre-tag` 的 P1–P4 没有做成脚本内置 `--self-test`** —— 该脚本本就没有自测框架，本版只做了手工验证 + 仓库外夹具。将来若把框架补上，这四条应迁进去。
- **P4（是否顶部）只 WARN 不拦** —— 因为「补写历史版本的 CHANGELOG 段」是合法操作，此时新段不一定在顶部。
- **本版只影响发布流程，不改任何指标计算、界面行为或 API** —— 14 个排序键、7 条路由的行为与 v1.64.0 完全一致。
## [1.64.0] - 2026-12-12

**这一轮不再修验证工具，回到用户可见的文档。** 前三轮（v1.61 ~ v1.63）全在修自己的门禁，没产出用户可见的改进；转回来立刻找到三类过时的数量说法。

### Added

- `test/logic.mjs` 新增 **384–388** 共 5 条，`EXTRA_TOTAL` 383 → **388**。其中 **386 号**是注释↔代码同步门禁：用正则读 `client.js` 里 `sessionSortKeyValueText` 的 `if (key === '...')` 分支数，断言 `=== 6`，**同时**断言文档注释里含「六个」。将来谁加第七个键而忘了改注释，这条会红。

### Changed

- **README 第 155 / 157 行**：「五个比值指标」/「five ratio metrics」→ **六个**，列表补 `每轮调用次数` / `calls per turn`；值格样例补 `每轮 46.0 次调用` / `46.0 calls/turn`（1 位小数补零）。同段「5 个新指标」→「6 个」。
- **README 第 267 行**：「**唯一的例外是 `用户消息占比`**」→ **六个值格里三个是例外**，逐一列出：`用户消息占比 0.0000`（4 位）/ `调用间隔波动 0.000`（3 位）/ `每轮调用次数 0.0`（1 位）。并明确 `输出/输入 token` **不是**例外（它 `v <= 0` 就返回空串）。
- **README 第 155 行**：「它与另外三个『算不出就不显示』的指标方向相反」→ 改成如实的**三对三**（3 个 `v <= 0` 判空 / 3 个 `v < 0` 判空）。
- **README 第 153 行**：给「191/200 条同值」这类历史实测数字加时间限定（「当年实测本机 200 个会话」），避免被读成当前状态。
- **`client.js` 四处注释订正**（零代码改动）：`:1733` 「只有五个」→ 六个并补 `v1.59.0 起含 callsPerTurn`；`:1740` 「唯一的例外」→ 三个例外并列出 4/3/1 位；`:1706` 判空说明补 `callsPerTurnCellText`（三个一组）；`:1758` 「三个指标各一句」→ 六个。

**「唯一的例外」这一条的危害是具体的**：读者会以为只有 `用户消息占比` 的 0 有意义，把 `调用间隔波动 0.000`（每个间隔都相等 = 机械式节奏）和 `每轮调用次数 0.0`（有回合但一次工具都没调）误读成「没量到」——这是把人往错误结论上引的文档。

### Verified

- `node --check client.js` → exit 0；`node test/logic.mjs` → `PASS 7/7` + **`PASS extras 388/388`**，exit 0。
- `node test/apps-host.mjs` → **375 ok / 0 FAIL**；`node test/fresh.mjs` → **31 ok**。
- `node scripts/docs-check.mjs` → `RESULT=passed`（六类全 PASS）；`node scripts/check-doc-refs.mjs` → 悬空引用 0（69 节）；`node scripts/lint-css-geometry.mjs` → `CSS-GEOMETRY=ok`；`node scripts/pii-scan.mjs` → `PII clean`。各 exit 0。
- **diff 规模克制**：README `4 insertions(+) 4 deletions(-)`；`client.js` **只有注释行，零代码行**。
- **两次回退验证**：① `userMessageShareText` 的 `v < 0` 改回 `v <= 0` → **4 条红**（347/348/385/387）；② 注释「六个」改回「五个」→ **1 条红**（386，报「文档注释里没有『六个』」）。两次均 `cp` 还原，`sha256sum` 校验一致，未用 `git checkout`。
- **两处「差点改错」已核实后保留**：`:327`「按这三个指标排序」紧邻的正是那 3 个键，在自身范围内准确；`:340`「与其它三个值格相反」——那 3 个确实是 `<= 0` 判空，仍然准确。**「看起来像过时」不等于「确实过时」。**

### 已知限制

- **`SESSION_SORT_VALUE_NOTES` 的 6 条 i18n 说明键**只被 386 号断言间接守着分支数，**没有逐条核对中英双语是否都配齐**。
- **README 的「7 个常驻格 + 1 个条件值格」这个总格数**本版未重新核算，只改了「五个 → 六个」。
- **本版不含任何指标计算或界面行为变更** —— 14 个排序键的行为与 v1.63.0 完全一致，改的全是文档与注释。
## [1.63.0] - 2026-12-12

这一版把上一版**刚立起来的判据拆掉一半**：v1.62.0 写「`sign-flip` / `masked` / `noisy` 三档，只有前两档报警」，而 `sign-flip` 这一档随后被证伪 —— 拿同一个 91 对子矩阵、同一对指标换一种切段量重跑：按 `records` / `bytes` / `toolCalls` 切段分别报出 **4 / 5 / 5** 个 `sign-flip`，按 `mtime`（纯外部量）切段报出 **0** 个。**一个判据如果在「与内容无关的切法」下给出完全不同的结论，那它测的是切法，不是数据。**

### Added

- **`sizesKind`（`content` / `external`）**：切段量的性质成了显式参数 —— 只有内容量参与退化判定；外部量（如 `mtime`）的 verdict 直接是 **`inapplicable`**，既不算通过也不算不通过。
- **`docs/ARCHITECTURE.md` 新增第 69 节「切段量决定了你会看见什么」**：按 `records` 切段时第三段里 `records` 的取值被压缩在窄区间，Spearman 只看秩，段内取值近乎相同时秩近乎随机、rho 开始飘；`mtime` 对照组三段全负、一次翻转都没有；防法是让「用错切法」变成会报错的状态。
- **自测 12 → 15**：新增的 3 条覆盖 `sign-flip` 降级为 `observe`、`sizesKind=external` 判 `inapplicable`、`masked` 仍然报警三条路径。

### Changed

- **`sign-flip` 从报警降为 `observe`**：判定逻辑保留，但不再否决构建 —— 它属于「切法造出来的假翻转」，不是数据里的退化。
- **`masked` 成为唯一报警档**：`|full| > 0.60` 且 `minAbs < 0.25` **且切段量是内容量**，三条同时成立才报警。
- **`docs/ARCHITECTURE.md` 第 68 节订正**：删掉「只有前两档报警」，改成如实的 `masked` 报警 / `sign-flip` 为 `observe` / 外部量为 `inapplicable`；那一节末尾的「边界案例」标注为已被证伪，并指向第 69 节。
- **没有 API / 字段 / 排序行为变更**：14 个排序键的计算方式、字段名、`null` 条件与排序位置一行未动；`index.js`、`client.js`、`test/*`、`package.json` 本版未被修改。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node scripts/docs-check.mjs` → 六类判据全 PASS、`RESULT=passed`，exit 0。
- 文档自检：`node scripts/check-doc-refs.mjs` → 三类全绿、悬空 0，exit 0（新增第 69 节后重跑仍全绿）。
- 结构自检：`[1.63.0]` 段含 `### Added` / `### Changed` / `### Verified`；`docs/ARCHITECTURE.md` 含「切段量决定了你会看见什么」、且已不再含「只有前两档报警」；`docs/ARCHITECTURE.md` 同时出现 `sizesKind` 与 `inapplicable`（四条 `node -e`，各 exit 0）。
- **不在本节验证范围内**：91 对子矩阵的四种切段结果、三段 rho 与分段均值、15 条自测与真实校准分布（`content/records` → observe 4 / masked 5 / noisy 8 / pass 49 / insufficient 25；`external/mtime` → inapplicable 91/91）都是**实现方声明的数字**，本节不代为背书；**按并发纪律没有跑 `npm test`、也没有跑 `test/*.mjs`**。

### 已知限制

- **`sign-flip` 从报警降为 `observe`** —— 它被 `mtime` 对照组证伪，是切法造成的假象，不是数据里的退化。
- **`sizesKind=external` 时 verdict 是 `inapplicable`** —— 不是「通过」，也不是「不通过」；它只表示这个切段量不能用来判定退化。
- **本版只改检查器与文档，14 个排序键的行为完全不变**。

## [1.62.0] - 2026-12-12

这一版把 G5 的**误报率**摆到台面上：原来只有一条「三段 rho 极差 > 0.5 ⇒ unstable」，在 14 个排序键的**全部 91 个对子**上跑一遍，它标出 **23 个不稳定**，其中 **11 个是误报（47.8%）**。误报长这样 —— `burn` vs `outputInputRatio` 全样本 rho = 0.116（本来就无关），三段却是 0.148 / 0.083 / −0.549；真问题长这样 —— `toolCalls` vs `callsPerTurn` 全样本 0.816，某一段掉到 −0.024。**低相关的抖动被当成退化报了出来，而真正的退化、以及「从负变正」的符号翻转，全都混在同一档里。**

### Added

- **G5 从一档拆成三档**：`sign-flip`（三段里既有 > +0.3 又有 < −0.3 —— 关系方向相反）、`masked`（全样本 |rho| > 0.6 且某段 |rho| < 0.25 —— 平均掩盖退化）、`noisy`（极差 > 0.5 但前两条都不满足，**pass，只在报告里注明**），其余 pass。
- **`docs/ARCHITECTURE.md` 新增第 68 节「一个阈值，两种错误」**：单一阈值只能在误报与漏报之间选一个平衡点；把它拆成「高相关 + 有段掉下去」与「低相关 + 抖动」两类之后就不用再选边；符号翻转是第三种错误，看符号不看大小。

### Changed

- **`noisy` 不再拦构建**：极差 > 0.5 但全样本相关本就低的对子，从 `unstable` 降为 **pass + 报告注记** —— 23 个里那 11 个误报就落在这里。
- **没有 API / 字段 / 排序行为变更**：14 个排序键的计算方式、字段名、`null` 条件与排序位置一行未动；`index.js`、`client.js`、`test/*`、`package.json` 本版未被修改。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node scripts/docs-check.mjs` → 六类判据全 PASS、`RESULT=passed`，exit 0。
- 文档自检：`node scripts/check-doc-refs.mjs` → 悬空 0，exit 0（新增第 68 节后重跑仍全绿）。
- 结构自检：`[1.62.0]` 段含 `### Added` / `### Changed` / `### Verified`；`docs/ARCHITECTURE.md` 含「一个阈值，两种错误」；`docs/ARCHITECTURE.md` 里同时出现 `sign-flip` / `masked` / `noisy` 三个词（三条 `node -e`，各 exit 0）。
- **不在本节验证范围内**：91 个对子的矩阵、23 个 unstable 与其中 11 个误报、三档阈值 0.3 / 0.6 / 0.25 都是**实现方声明的数字**，本节不代为背书；**按并发纪律没有跑 `npm test`、也没有跑 `test/*.mjs`**。

### 已知限制

- **G5 的三档阈值（0.3 / 0.6 / 0.25）是从 91 个真实对子上定的**，不是理论值 —— 换一批指标或换一种切段方式，这些数就该重定。
- **`noisy` 不拦构建** —— 它只在报告里注明，因为低相关下的极差大确实是噪声；代价是「真的退化、但全样本相关也低」的对子仍会被放过。
- **本版只改检查器，不改任何指标的计算** —— 14 个排序键的行为与 v1.61.0 完全一致。

## [1.61.0] - 2026-12-12

这一版**不改一行代码，只订正文档**：`callsPerTurn` 的已知局限在 v1.59.0 发布时没写 —— 当时用 120 个会话测出 ρ = 0.5271 就判定「独立、可发」，而**那 120 个恰好是大会话**（records 中位 515，全量是 393）。全量 200 个会话复测 ρ = **0.8281**，超过本仓库自己的 G2 冗余阈值 0.8。字段保留（删已发布字段是破坏性变更），但退化区间必须写进文档。

### Added

- **`docs/APPS.md` 的 `callsPerTurn` 小节新增「已知局限」**：70% 的会话只有 1 个回合（在那些会话上它与 `toolCalls` **数学恒等**）、全量 ρ = **0.8281** 已超过 0.8 冗余阈值、但**排序结果只有 7% 相同**（14/200）、小会话段 ρ = **1.0000** 与大会话段 ρ = **−0.1850** 的对照，以及「想找哪一轮最费劲用它、想找谁用得最多用 `toolCalls`」。
- **`docs/ARCHITECTURE.md` 新增第 67 节「rho 是一个数，但它取决于你数了谁」**：同一对指标、同一份脚本，ρ 随取多少样本在 0.0818 与 0.8281 之间变化 —— 门禁接受任何一个数组，而数组是怎么来的，门禁不知道。防线是**按样本规模分段各算一次 ρ**，段间极差大就说明这个数不可信。

### Changed

- **`docs/APPS.md` 里 v1.59.0 的测量结论改成如实描述**：「与已发布的九个排序键的 max |ρ| = 0.5271」现在标明只在 120 个会话上成立，并指向全量 0.8281 与第 67 节 —— 原句读起来像永久结论，实际是取样结论。
- **没有 API / 字段 / 排序行为变更**：`index.js`、`client.js`、`test/*`、`scripts/*`、`README.md`、`package.json` 一行未动；返回的字段名、`null` 条件、排序位置与 v1.59.0 完全一致。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node scripts/docs-check.mjs` → 六类判据全 PASS、`RESULT=passed`，exit 0。
- 文档自检：`node scripts/check-doc-refs.mjs` → 悬空 0，exit 0（新增第 67 节后重跑仍全绿）。
- 结构自检：`[1.61.0]` 段含 `### Added` / `### Changed` / `### Verified`；`docs/APPS.md` 含 `0.8281`；`docs/ARCHITECTURE.md` 含「rho 是一个数，但它取决于你数了谁」（三条 `node -e`，各 exit 0）。
- **不在本节验证范围内**：全量 200 个会话的 ρ、分段 ρ、排序重合率都是**实现方声明的数字**，本节不代为背书；**按并发纪律没有跑 `npm test`、也没有跑 `test/*.mjs`**。

### 已知限制

- **字段本身没改，只补了文档**：v1.59.0 的 `callsPerTurn` 行为与现在完全一致 —— 值、`null` 条件、排序位置都没动。
- **订正的是 v1.59.0 的测量结论，不是代码**：当时报 ρ = 0.5271，全量复测是 **0.8281** —— 后者超过 0.8 阈值，所以它不该再被当作独立维度宣传。
- **70% 的会话只有 1 个回合**，在那些会话上它与 `toolCalls` **数学恒等** —— 这不是 bug，是定义决定的退化；用户唯一能做的是知道什么时候别用它。

## [1.60.0] - 2026-12-12

这一版修一个**只错在数字上**的 bug：`mapRecords` 的十个分支各产出一个节点，九个写 `totalRecords += 1` 加 `push(node)`，**只有「扫描结束时仍未配对的 `tool/call`」那个兜底循环只写了 `nodes.push(node)`**。于是每有一个残留的未配对调用，`totalRecords` 就比真实节点数少 1 —— 实测一个 22751 条记录的会话翻完全部页拿到 5524 个节点，接口却报 5523。数据一条没丢，错的是那个用来告诉客户端「总共有多少」的数字。

### Added

- **一条自洽性断言**：`limit=1` 翻完全部页，累计节点数必须等于 `totalRecords`。它把「翻页能拿到的」与「声称有的」绑在一起，任一侧漏计都会红 —— 不需要人肉算出正确答案。
- **回退验证**：去掉补的那一行，同一批断言里 4 条变红（`test exit=1`），说明这条不变量真的咬得住。
- **5 个大会话的抽查**：改前 1/5 的会话两侧不等，改后 0/5 不等；其余 4 个本来精确一致，因为它们的 `tool/call` 全部配对成功，没走到兜底分支。

### Changed

- **`mapRecords` 的兜底循环**：补一行 `totalRecords += 1`，并把 `nodes.push` 改成 `push()` —— 与另外九处**同一形状**，计数不再有第二种写法。
- **为什么用 `push()` 是安全的**：`push` 内部判 `typeof node.seq === 'number'`，而进入 `calls` 的唯一入口是上方 `typeof record.seq === 'number'` 的闸门（`seq` 为 `null` 就 `continue`），且 `JSON.parse` 产不出 `NaN` / `Infinity` —— 所以「计了数却没入数组」这条反向风险不成立。
- **本版只改文档**：`client.js` / `index.js` / `test/*` / `scripts/*` / `package.json` / `README.md` / `docs/APPS.md` 一行未动；API 形状与字段名不变，变的只是那个数字更准。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node scripts/docs-check.mjs` → 六类判据全 PASS、`RESULT=passed`，exit 0。
- 文档自检：`node scripts/check-doc-refs.mjs` → 悬空 0，exit 0（新增第 66 节后重跑仍全绿）。
- 结构自检：`[1.60.0]` 段含 `### Added` / `### Changed` / `### Verified`；`docs/ARCHITECTURE.md` 含「九处都对，第十处漏了」（三条 `node -e`，各 exit 0）。
- **不在本节验证范围内**：host 375 ok / 0 FAIL（368 → +7）、5 个大会话的跨端点比对、两次回退验证，都是**实现方声明的数字**，本节不代为背书；**按并发纪律没有跑 `npm test`、也没有跑 `test/*.mjs`**。

### 已知限制

- **修正的是计数，不是数据**：那个兜底节点一直存在（翻页能拿到），只是没被计入 `totalRecords` —— 升级不会补出任何新记录。
- **只有「扫描结束时仍有未配对 `tool/call`」的会话受影响**：实测 5 个大会话里只有 1 个；其余会话的 `totalRecords` 本来就准。
- **历史会话的 `totalRecords` 会因此变大**：这是修正，不是回归 —— 数字变了，返回的节点集合不变。

## [1.59.0] - 2026-12-12

这一版把**一条早就算得出来、却始终没接上界面的数**接进列表：`callsPerTurn`（每轮调用几次工具）从 v1.22.0 起只在 `/stats` 的 handler 里现算 —— `/sessions` 清单没有这个字段，排序键里也没有它，**能看、不能排**。本版把它挪进 `measureSession` 那一趟已经存在的流式扫描，两个端点从此读同一个值，并成为第 15 个排序键。

### Added

- **`/sessions` 清单新增 `callsPerTurn`**（1 位小数）：由 `measureSession` 那一趟扫描顺手算出（`callsPerTurnOf(calls, turns.count)`），不额外解压、不额外读盘。
- **`SESSION_SORT_KEYS` 14 → 15**：`callsPerTurn` **插在 `callGapCv` 之前**（不是追加到末尾 —— 末尾那一格是 373 号用例的历史锚点，追加会打红一条不相干的断言）。
- **条件值格接入第 6 个键**：`sessionSortKeyValueText` 的 `callsPerTurn` 分支 + `callsPerTurnCellText`（`0` 是有效观测，必须显示 `0.0`）；`SESSION_SORT_VALUE_NOTES` 同步补一条悬停说明。
- **文案**：排序项 zh `每轮调用次数` / en `calls per turn`；值格 zh `每轮 {value} 次调用` / en `{value} calls/turn`。

### Changed

- **`callsPerTurn` 的计算位置**：`/stats` handler 里现算 → `measureSession` 扫描内算好，`/stats` 改读同一份值（**不再现算** —— 两套口径会随 `turns` 的取法漂移）。
- **排序下拉里的位置**：因为插在 `callGapCv` 之前（而不是追加到末尾），下拉框里的顺序与「新键在最后」的直觉不同 —— 这是刻意的，理由见 Added 第二条。
- **本版只改文档**：`client.js` / `index.js` / `test/*` / `scripts/*` / `package.json` / `README.md` 一行未动，**API 形状以上游实现为准**。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node scripts/docs-check.mjs` → 六类判据全 PASS、`RESULT=passed`，exit 0。
- 文档自检：`node scripts/check-doc-refs.mjs` → C1 / C2 / C3 全绿、悬空 0，exit 0（新增第 65 节后重跑仍全绿）。
- 结构自检：`[1.59.0]` 段含 `### Added` / `### Changed` / `### Verified`；`docs/APPS.md` 含 `callsPerTurn` 且不再出现「共 14 个」；`docs/ARCHITECTURE.md` 含「九个候选，只活下来一个」（三条 `node -e`，各 exit 0）。
- **不在本节验证范围内**：host 368 ok / client 383 断言、20 个真实会话的跨端点逐字比对、两次回退验证，都是**实现方声明的数字**，本节不代为背书；**按并发纪律没有跑 `npm test`、也没有跑 `test/*.mjs`**。

### 已知限制

- **可配对回合数为 0 时是 `null`，不是 0**：分母不存在就不给比值；有回合、但这几轮里一次工具都没调，才是真实的 `0.0`。
- **它原来只在 `/stats` 有，现在两个端点都有**：老版本客户端读 `/sessions` 拿不到这个字段（缺失 → 整格不渲染，不显示「每轮 0 次」）。
- **`callsPerTurn` 插在 `callGapCv` 之前**（不是末尾），排序下拉里的顺序因此变化 —— 只影响位置，不影响排序语义。

## [1.58.0] - 2026-12-12

这一版修一个**唯一「选了就丢」的偏好**：会话列表的排序状态 `sessSortState` 初始值硬编码成 `'burn'`，不读 storage。真实浏览器实测选了第 10 个排序键 `callGapCv`，刷新后回到 `burn` —— 而**同一轮里的语言（`en`）刷新前后都还是 `en`**、切视图也保得住。**语言能持久化、排序不能，说明机制本身是好的，只是排序没接进去。** 14 个排序键，用户选了哪个都可能一刷新就丢。

### Added

- **新 localStorage 键 `dsh-git-tree:sort.v1`**（与 `view.v1` 同风格）：值是 JSON 信封 `{key, at}`，不是裸字符串 —— 裸字符串分不清「没存过」与「存了个坏值」，而读到未知键或老版本残留键名必须回落 `burn` 且不报错。
- **`readSortKey(storage)`**：坏 JSON / 非对象 / 数组 / `key` 不是字符串 / **不在 `SESSION_SORT_KEYS` 里** → 一律回落 `DEFAULT_SESS_SORT`（`'burn'`）；`getItem` 抛错也回落，**绝不抛**。
- **`writeSortKey(storage, key)`**：只落盘 `SESSION_SORT_KEYS` 里的键（坏值不许被写进去固化），写失败由函数自己吞掉，不影响界面。
- **写回走依赖 `[sessSort]` 的 effect 且首帧跳过**：只在排序值真的变化时写一次，不是每次渲染都写；首次挂载那一刻的值本来就是从 storage 读回来的，再写一遍是空转。
- **初始 state 改为读 storage**：`React.useState(function () { return readSortKey(prefsStorage()); })`。

### Changed

- **排序的初始值**：硬编码 `'burn'` → 读 `dsh-git-tree:sort.v1`（缺失 / 非法一律回落 `burn`）。
- **没有复用已有的 `prefs`**：`normalizePrefs` 是**字段白名单**（只认 `dense` / `focusLane` / `follow` / `lang` / `recentOnly`），且 `readPrefs` 的五个字段被断言 deepEqual 到字段级 —— 塞 `sort` 进去会同时撞上白名单与那条回归。理由写在 `docs/ARCHITECTURE.md` 第 64 节。
- **`prefs` 顶层字段仍是五个**：`readPrefs` / `readViewKey` 的行为一行未变，`sort` 不会污染偏好对象。
- **只改客户端**：`index.js` / `scripts/*` / `package.json` / `README.md` / `docs/APPS.md` 一行未动，**API 无变化**。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node scripts/docs-check.mjs` → `RESULT=passed`，六类判据全 PASS，exit 0。
- 文档自检：`node scripts/check-doc-refs.mjs` → C1 / C2 / C3 全绿、悬空 0，exit 0（新增第 64 节后重跑仍全绿）。
- 结构自检：`[1.58.0]` 段含 `### Added` / `### Changed` / `### Verified`；`docs/ARCHITECTURE.md` 含「最省事的方案」（两条 `node -e`，各 exit 0）。
- **只读核对实现，不改代码**：`SORT_STORAGE_KEY` / `DEFAULT_SESS_SORT` / `readSortKey` / `writeSortKey` / 初始 state 读 storage / effect 首帧跳过，都写在 `client.js`；本版只按它们改文档。
- **不在本节验证范围内**：client 379（+7，断言编号 373–379）、四场景真浏览器实测、以及「初始值改回硬编码 `'burn'` 后 378/379 变红」都是**实现方声明的数字**，本节不代为背书；**按并发纪律没有跑 `npm test`、也没有跑 `test/*.mjs`**。

### 已知限制

- **新增一个 localStorage 键** `dsh-git-tree:sort.v1`：老版本没有它，读到就回落 `burn`，不会报错；本版不清理任何旧键。
- **只持久化排序键，不持久化排序方向**：当前 UI 只有降序，没有方向切换入口。
- **写入是「排序值变化时」触发**，不是每次渲染；首次挂载会跳过一帧，避免把默认值写回去覆盖。

## [1.57.0] - 2026-12-12

这一版修一个**只在搜索时现形**的表述缺陷：会话列表的计数写成 `显示 {shown} / 共 {total} 个`，把**过滤后的行数**和**过滤前的目录总数**拼进了同一句话。真实浏览器实测搜「持续迭代」命中 1 行，屏幕写 `显示 1 / 共 1077 个` —— 读起来像「一共 1077 个匹配」。Host 的 `total` 口径本身是对的（协议写明是「扫到的会话目录总数」，搜索不缩小它是有意为之），**错的是客户端把两个不同口径的数字塞进一个没有名词的句式**。

### Added

- **`client.js` 新增文案 `sessionsShownSearch`**：zh `显示 {shown} 个匹配 / 共 {total} 个会话` / en `showing {shown} matches of {total} sessions`。**「匹配」与「会话」两个名词各管一个数字**，读者不会把 1077 读成匹配数。
- **新增函数 `sessionsCountText(shown, total, searching, lang)`**：计数文案的唯一入口。`searching === true` 走新键，否则逐字沿用 `sessionsShown`（不搜索时 `200 < 1077` 的含义是「只发了前 200 个」，原句是准的）。只认布尔 `true`，缺省不改变任何旧行为。
- **新增函数 `sessionsMoreLabel(searching, lang)` + 文案 `sessionsLoadMoreSearch`**：zh `加载更多匹配的会话` / en `Load more matching sessions`。搜索态请示的是「还有更多匹配行」，不是「更早的会话」。
- **空态新增第四种 `emptyMatch`**（文案 `sessionsEmptySearch`：zh `没有匹配的会话` / en `No sessions match`）：库里有 N 个会话、只是没有一个匹配，此时说「没有会话」既不对、又与上一行的「共 N 个会话」打架。

### Changed

- 计数行仍挂在同一个 `data-gt="sessions-count"` 的 `span` 上，**DOM 层级未变**；变的只是这个 `span` 里的文字来源。
- `sessionsEmptyNotice(info, lang, searching)` 多一个参数：`rootAbsent` → `missing` → `searching` → `empty` 的优先级顺序不变，**新状态排在最后一位**，旧两种状态一个都不受影响。
- 翻页按钮只在**搜索态**换文案：zh 由 `加载更早的会话` 变 `加载更多匹配的会话`。**按钮出不出现仍由 `hasMore` 一处决定，判据没动。**
- 搜索态判据取 `sessQuery`（Host 真的收到了 `q`），不是「输入框里有字」——防抖期间列表还没过滤，文案不能提前改口；清空搜索时也跟着回到「不搜索」的说法。
- **只改客户端**：`index.js` / `scripts/*` / `package.json` / `README.md` / `docs/APPS.md` 一行未动，**API 无变化**。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`（扫描 40 个文件，0 条命中），exit 0。
- 文档自检：`node scripts/docs-check.mjs` → 六类判据全 PASS，`RESULT=passed`（失败 0 条 / 警告 0 条），exit 0。
- 文档自检：`node scripts/check-doc-refs.mjs` → C1 / C2 / C3 全绿、悬空 0，exit 0（新增第 63 节后重跑仍全绿）。
- 结构自检：`[1.57.0]` 段含 `### Added` / `### Changed` / `### Verified`；`docs/ARCHITECTURE.md` 含「两个数字放在一句话里」（两条 `node -e`，各 exit 0）。
- **只读核对实现，不改代码**：`sessionsCountText` / `sessionsMoreLabel` / `sessionsEmptyNotice` 的 `searching === true` 判据、`sessSearching` 取自 `sessQuery`、`data-gt="sessions-count"` 都写在 `client.js`，本版只按它们改文档。
- **不在本节验证范围内**：client 372（+7，断言编号 366–372）、四场景真浏览器实测、以及两次回退验证（去掉计数换文案 → 367/368/369 三条红；去掉翻页文案分支 → 369/371 两条红）都是**实现方声明的数字**，本节不代为背书；**按并发纪律没有跑 `npm test`、也没有跑 `test/*.mjs`**。

### 已知限制

- **API 的 `total` 口径未变**：仍是「扫到的会话目录总数」，不随 `q` 缩小 —— 本版只改客户端的展示，不改协议。换别的客户端读同一份响应时，仍要自己给两个数字配名词。
- **翻页按钮的判据未变**：仍只看 `hasMore`，本版只改搜索态的文案。真 Host 在 >200 个匹配时确实能翻出下一批，**藏起按钮才是 bug**。
- **搜索没命中的空态是新增的第四种**（`emptyMatch`）：`rootAbsent` / `missing` 仍优先于它 —— 目录不存在或读不到时，说的还是那两件事。

## [1.56.0] - 2026-12-12

这一版修一个**只在 1/14 的排序键上发作**的缺陷：会话列表的计数后缀 `sessNullCount` 只数 `s.burn` 是不是有限数，却摆在「当前排序」那句话的后面。用户按 `toolEvenness` 排序时，该键为 `null` 的行沉到末尾，**后缀一个字都没有** —— 它们就在列表最后，界面却什么也没说。

### Added

- **`client.js` 新增三个纯函数**：`sessSortValueMissing(session, key)`（该会话在这个排序键下有没有值）、`sessSortMissingCount(list, key)`（当前键下排不出来的行数）、`sessUncountedSuffix(nullCount, sortKey, lang)`（拼后缀，返回空串 = 整句不出现）。三者都从 `sessionSortValue` 出发，与 `sortSessions` 的沉底判据**同一个来源**。
- **新文案 `sessionsUncountedSort`**：zh `{n} 个排不出来（这个指标对它们不适用）` / en `{n} not ranked (the metric does not apply to them)`。原来的 `sessionsUncountedNote`（zh `其中 {n} 个未统计` / en `{n} not measured`）逐字保留，继续只喂 `burn` 口径。
- **新计数 `sessBurnNullCount = sessSortMissingCount(sessVisible, 'burn')`**：只服务「统计只覆盖最近 n 个会话」那条预算说明，与排序键无关。

### Changed

- **计数改为跟着当前排序键走**：`sessNullCount` 从「`filter` 里判 `s.burn` 为有限数」改成 `sessSortMissingCount(sessVisible, sessSort)`；后缀由 `sessUncountedSuffix` 一处决定，计数元素仍是 `data-gt="sessions-count"`，**DOM 层级未变**。
- **两个计数并存，因为它们说的不是一件事**：「排不出来」= 这一维对这条会话不适用（行还在、`burn` 也有值）；「未统计」= Host 没算出统计。**把它们合成一个数，就是在重演原缺陷。**
- **文案只描述，不评价**：`排不出来` 说的是「这一维无值」，不是「这个会话差」；`未统计` 说的是 Host 的覆盖范围，不是排序结果。
- **只改客户端计数**：Host 侧 `publicSession` 的字段口径未变；`index.js` / `scripts/*` / `package.json` / `README.md` / `docs/APPS.md` 一行未动（无 API 变化）。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`（扫描 40 个文件，0 条命中），exit 0。
- 文档自检：`node scripts/docs-check.mjs` → 六类判据全 PASS，`RESULT=passed`（失败 0 条 / 警告 0 条），exit 0。
- 文档自检：`node scripts/check-doc-refs.mjs` → C1 / C2 / C3 全绿、悬空 0，exit 0（新增第 62 节后重跑仍全绿）。
- 结构自检：`[1.56.0]` 段含 `### Added` / `### Changed` / `### Verified`；`docs/ARCHITECTURE.md` 含「一个数字可以同时说两件事」（两条 `node -e`，各 exit 0）。
- **只读核对实现，不改代码**：`sessSortValueMissing` / `sessSortMissingCount` / `sessUncountedSuffix` 的判空顺序、`key === 'burn'` 的兜底分支、`data-gt="sessions-count"` 都写在 `client.js`，本版只按它们改文档。
- **不在本节验证范围内**：client 365（+7，断言编号 359–365）、四场景真浏览器实测、以及「回退后 361/362 变红」都是**实现方声明的数字**，本节不代为背书；**按并发纪律没有跑 `npm test`、也没有跑 `test/*.mjs`**。

### 已知限制

- **两个计数并存**：`toolEvenness` 这类键可能同时出现「排不出来」与「未统计」两条后缀 —— 它们说的是两件事，不是文案重复。
- **`mtime` / `bytes` 永不 null**，所以按它们排序时永远不显示后缀 —— 这是对的，不是遗漏。
- **本版只修客户端计数**：Host 侧 `publicSession` 的字段口径未变，换别的客户端读同一份响应时仍要靠自己判空。
## [1.55.1] - 2026-12-12

这一版修两个**只在真实浏览器里才看得见**的缺陷，都在排序控件（`<select>`）上：英文选项被 `max-width` 截掉 14px；按方向键换一次键，**焦点就丢了**，想按第二下必须重新点一次。

### Added

- **`test/logic.mjs` 新增 352–358 共 7 条静态契约断言**：select 上不再有原生 `disabled` / 有 `aria-disabled` / `onChange` 有 `sessLoading === true` 的提前 return 且取值逻辑逐字未改 / `max-width` 为 `100%` / **刷新按钮的 `disabled` 仍在（回归）** / v1.38.0 三条 `@container` 仍在（回归）/ 视觉态迁到 `[aria-disabled="true"]`。`EXTRA_TOTAL` 351 → **358**。

### Changed

- **英文选项不再被截断**：`.gt-sessions-sort` 的 `max-width:144px` → **`max-width:100%`**（按内容取自然宽 = 最长选项 + 内边距 + 边框 + 箭头，工具栏 `flex-wrap` 兜窄档）。实测英文 `Pressure ≈ Compactions` 自然宽 **158px**，改前 `rect=144 shortBy=14`，改后 `rect=158 shortBy=0`；680 / 560 / 470 / 400 / 300 五档侧栏宽下**全部 14 个选项都不截断**，工具栏与列表横向溢出均为 0。中文本来就不截断（最长 110px），**这是英文界面特有的缺陷**，且与侧栏宽度无关 —— 是上限设小了，不是窄屏问题。
- **方向键换键后不再丢焦点**：select 的 `disabled: sessLoading === true` → **`'aria-disabled': sessLoading === true ? 'true' : 'false'`**，事件在 `onChange` 里自己拦。实测改前「按一次 `ArrowDown` → 请求发出 → `disabled` 变 true → `document.activeElement` 不再是 select」；改后请求在飞时 `aria-disabled='true'`、`disabled=false`、`focused=True`，请求期间再按一次**不会发出第二个请求**（2 → 2），请求结束后第三下正常换键（2 → 3）。**`disabled` 的初衷（防连点）是对的，但它会把元素移出 tab 序列并强制失焦 —— 用错了工具。**
- **`aria-disabled` 不拦事件，所以要自己回拨**：`aria-disabled` 只是语义，原生 select 已经把这次按键的选项写进 DOM 了，直接 return 会让下拉框**显示一个「没生效」的键**（用户看到 `records`，实际还排着 `burn`）。因此提前 return 前把 `ev.target.value` 拨回真实选择（不触发 change）。
- **`[aria-disabled="true"]` 承接原 `.gt-sessions-sort:disabled` 的 `opacity:.55`** —— 视觉态跟着语义走，不然禁用期间看不出状态。

### Verified

- `node test/logic.mjs` → `PASS 7/7` + `PASS extras 358/358`；`node test/apps-host.mjs` → 360 ok / 0 FAIL；`node test/fresh.mjs` → 31 ok。
- `node scripts/lint-css-geometry.mjs` → `CSS-GEOMETRY=ok`（2 条原有警告，与改前相同）；`node scripts/pii-scan.mjs` → `PII clean`。
- 真实浏览器（受控 14 行 / 1680 视口 / 中英各 14 选项）：32 项断言全 PASS；库存探针 `probe_sort_ux.py` 原样重跑，改前 en 四档 `截断=True 差=14`、`焦点=False`，改后 `截断=False 差=0`、`焦点=True`。
- **两次回退验证**：把 `aria-disabled` 改回 `disabled` → 焦点断言红 2 条（浏览器）+ 逻辑 352/353/354 红；把 `100%` 改回 `144px` → 截断断言红 5 条（en × 5 档）+ 逻辑 355 红。两次均还原并核对 sha256 一致。

### 已知限制

- **刷新按钮的 `disabled` 刻意没改**：`<button disabled>` 是标准做法且不失焦，断言 356 专门守着它没被一起改。
- **`aria-disabled` 期间的回拨不触发 change**，所以如果外部代码在同一次请求里改了 `sessSort`，下拉框会显示外部那个值 —— 目前没有这种路径，但语义上是「拨回上一次已生效的值」。
- **`max-width:100%` 依赖工具栏 `flex-wrap`**：极窄档（< 300px）下选项文字仍会被原生控件截断，这是浏览器的行为，不是 CSS 能解的。
## [1.55.0] - 2026-12-12

这一版新增一个**排序维度** `callGapCv`（调用间隔波动，en `call gap variability`）：把所有 `tool/call` 按事件序号排好，取相邻间隔 `g[i] = seq[i+1] - seq[i]`，再算**总体标准差 ÷ 平均值**（3 位小数）。已发布的指标要么量总量、要么量水平、要么量走向 —— **没有一条回答「整体波动有多大」**：同样是「后半程更密」，一个会话机械地每 N 条调一次（CV 接近 0），一个忽而连发、忽而长歇（CV 大）。**它与 `callDensityTrend` 实测 ρ 只有 0.3153，是两条独立的轴。**

### Added

- **新字段 `callGapCv` = 相邻工具调用间隔的变异系数**（`index.js` 的 `callGapCvOf`）：**3 位小数**；`callPositions.length < 3`（间隔不足 2 个）、平均间隔为 `0`（分母无定义）、参数非数组 / 元素非有限数 / 算出来非有限数一律 `null`，除法之后还有一行 `Number.isFinite` 双保险（`JSON.stringify(Infinity)` 是 `null`，漏出去就是静默缺失，极难查）。**间隔全部相等 → `0`（真实零，不是 `null`）**。
- **为什么是总体标准差（除 n，不是除 n-1）**：这 n 个间隔就是这个会话的全部间隔，不是从更大的总体里抽出来的样本 —— 会话背后没有第二个隐藏的间隔总体，除 n-1 只会凭空放大离散度。
- **为什么是 3 位小数**：这个量最小值贴近 0（大量会话 < 0.05），2 位会把它们压成 `0.00` / `0.01`，分辨力全丢 —— 与 v1.51.0 给 `outputInputRatio` 定 3 位是同一个理由（`docs/ARCHITECTURE.md` 第 58 节）：**小数位取决于分布，不取决于惯例**。
- **零新增状态、零额外读盘**：复用 `callPositions`（`callDensityTrend` 早就在用的同一份原料），不新增内存、不多读一次盘；实现用 `gaps` / `sum` / `sumSq` 三个标量累加，**O(1) 内存**，不把间隔数组存进 session。
- **`SESSION_SORT_KEYS` 从 13 个变 14 个**：`sort=callGapCv` 可排，`null` 与其他被比较字段一致排末尾（`desc` / `asc` 都是）。Host 与客户端两份表必须逐字一致，由 278 号断言强制。
- **接进 v1.52.0 的条件值格**：按它排序时行上显示这个值（`调用间隔波动 0.408`，en `call gap variability 0.408`），**补零到 3 位**（`0.4` → `0.400`）、**真实的 0 显示 `0.000`**；不按它排序时不显示，`420px` 以下整格隐藏。
- **`docs/APPS.md` 新增「`callGapCv`：调用节奏规律不规律」一节**：公式、总体标准差的选择及理由、三类 `null` 与「间隔全等 → 0 是真实零」、与 `callDensityTrend` 的区别表（方向量 vs 离散量，ρ = 0.3153）、实测（覆盖率 99.0%、416 个不同取值、众数占比 1.5%）、值格可见性，以及手算对照（事件下标 `[0,2,6,12]` → 间隔 `[2,4,6]` → CV ≈ 0.408）。
- **`docs/ARCHITECTURE.md` 新增第 61 节「新指标不一定要新开销」**：为什么「要算一个新量」不等于「要多采一份数据」、为什么用增量累加而不是先存间隔数组（O(1) vs O(n)）、以及为什么标准差的口径必须写进注释。

### Changed

- **`docs/APPS.md` 的排序键表从「共 13 个」改成「共 14 个」**，并把 `callGapCv` 补进那张表；`sessions[]` 投影那一行补上这个字段与它的口径指针（**只加这一句，其余段落未动**）。
- **文案只描述，不评价**：标签 zh `调用间隔波动` / en `call gap variability` —— **绝不用「规律性」「节奏感」「稳定性」**，因为**波动大不代表坏**（先想很久再连着做，是正常的阵发式工作方式）。
- **只改文档**：本节动 `docs/APPS.md` / `docs/ARCHITECTURE.md` / `CHANGELOG.md` 三个文件。`client.js` / `index.js` / `test/logic.mjs` / `test/apps-host.mjs` 的改动是实现方的；`README.md` / `package.json` / `scripts/*` 一行未动。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node scripts/docs-check.mjs` → 六类判据全 PASS，`RESULT=passed`（失败 0 条 / 警告 0 条），exit 0。
- 文档自检：`node scripts/check-doc-refs.mjs` → C1 / C2 / C3 全绿、悬空 0，exit 0（新增第 61 节后重跑仍全绿）。
- 结构自检：`[1.55.0]` 段含 `### Added` / `### Changed` / `### Verified`；`docs/APPS.md` 含 `callGapCv` 且不再出现「共 13 个」；`docs/ARCHITECTURE.md` 含「新指标不一定要新开销」（三条 `node -e`，各 exit 0）。
- **只读核对实现，不改代码**：`callGapCvOf` 的判空顺序、`callGapCvText` 的补零与零值语义、`.gt-session-sortval` 与 `@container (max-width: 420px)` 都写在 `index.js` / `client.js`，本版只按它们改文档。
- **不在本节验证范围内**：host 360 ok / 0 FAIL（348 → +12）与 client extras 351/351（348 → +3）是实现方声明的数字，本节不代为背书；**按并发纪律没有跑 `npm test`、也没有跑 `test/*.mjs`**。

### 已知限制

- **用总体标准差（除 n），不是样本标准差**：换算法会得到不同的值（差一个 `n/(n-1)` 因子），与已发布的数值不可比。
- **间隔按「事件序号差」算，不是按时间差** —— 所以它度量的是事件粒度上的疏密，不是真实耗时。
- **波动大不代表坏** —— 阵发式调用（先想很久再连着做）本来就会得到高值，这个数只描述离散度，不作评价。

## [1.54.0] - 2026-12-12

这一版新增一个**排序维度** `userMessageShare`（用户消息占比，en `user message share`）：用户消息条数 ÷ 事件总数。已发布的指标都在量「多长 / 多密 / 多贵 / 在读写什么」，**没有一条回答「这个会话是人在推，还是 agent 在自己跑」**——同样是 2000 条事件，有的会话里用户说了 800 句（频繁对话、短来回），有的只说了 2 句（agent 长时间自主执行）。它的 `0` 与其它指标**方向相反**：那是真实的零（全自动会话），不是「没量到」。

### Added

- **新字段 `userMessageShare` = 用户消息条数 ÷ 事件总数**（`index.js` 的 `userMessageShareOf`）：**4 位小数**；`events <= 0`（分母无定义）、条数为负（坏数据，不是「少于零条消息」）、参数非有限数一律 `null`，除法之后还有一行 `Number.isFinite` 双保险。**唯一的例外是 `userMessageCount === 0` → 返回 `0`**：那是真实观测（会话里确实一条用户消息都没有），不是缺失。
- **为什么是 4 位小数**：这个量 p50 约 `0.0231`、p10 约 `0.0141`、最小 `0.0109` —— 2 位会压成 `0.01` / `0.02` / `0.03` 几个粗糙档位，359 个不同取值的分辨力全丢；4 位时 `0.0515` 与 `0.0511` 能分开。对照 v1.51.0（`docs/ARCHITECTURE.md` 第 58 节）的教训：**小数位取决于分布，不取决于惯例**。
- **同一趟扫描，零额外读盘、不依赖 usage**：`user/message` 记录在 `makeCounter` 里解析一次，同时喂会话标题与条数，分母就是同一趟数出来的 `records` —— 所以**没有 usage 的老会话照样能算**，覆盖率因此是 100%。
- **`SESSION_SORT_KEYS` 从 12 个变 13 个**：`sort=userMessageShare` 可排，`null` 与其他被比较字段一致排末尾（`desc` / `asc` 都是）。Host 与客户端两份表必须逐字一致，由 278 号断言强制。
- **已接进 v1.52.0 的条件值格**：按它排序时行上显示这个值（`用户消息占比 0.0515`，en `user msg share 0.0515`），**补零到 4 位**、**真实的 0 显示 `0.0000`**；不按它排序时不显示，`420px` 以下整格隐藏。
- **`docs/APPS.md` 新增「`userMessageShare`：这个会话是人在推还是 agent 在跑」一节**：公式、三类 `null`、零值语义、值格可见性、与相邻指标的区别表，以及实测（覆盖率 100.0%、359 个不同取值、众数占比 1.2%、max |ρ| = 0.2523）。
- **`docs/ARCHITECTURE.md` 新增第 60 节「同一个 `0`，在两条指标上不是一回事」**：为什么「算不出来就给 `null`」管不到零值的含义、为什么容易搞反、以及怎么把零值语义钉在回退验证里。

### Changed

- **`docs/APPS.md` 的排序键表从「共 12 个」改成「共 13 个」**，并把 `userMessageShare` 补进那张表；`sessions[]` 投影那一行补上这个字段、口径指针，以及「它的 `0` 是真实观测」这条与其它三条相反的语义。
- **文案只描述占比，不评价**：标签 zh `用户消息占比` / en `user message share` —— **绝不用「自主性」「依赖度」「人机协作度」**，因为**比例低不代表坏**（长时间自主执行可能正是效率高的表现，比例高也可能只是一直在重启对话）。
- **只改文档**：本节动 `docs/APPS.md` / `docs/ARCHITECTURE.md` / `README.md` / `CHANGELOG.md` 四个文件。`client.js` / `index.js` / `test/logic.mjs` / `test/apps-host.mjs` 的改动是实现方的；`package.json` / `scripts/*` 一行未动。
- **`README.md` 同步值格数字（三个 → 四个）**：中文「界面」一段、「已知限制」一条以及英文对应段（`Sort by it, see it.`）原来都还写「三个 / three」，已改成四个，并把 `用户消息占比`（en `user msg share`）补进列表与示例（`用户消息占比 0.0515`）；同时点明它的 `0` 是**真实观测**（全自动会话一条用户消息都没有）、显示成 `0.0000`，不适用「没显示 = 没量到」。⚠️ 上面那条「只改文档：…`README.md` 一行未动」说的是那一趟纯文档 pass 的范围，本版最终 HEAD 上 README 已随之更新，以本条为准。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node scripts/docs-check.mjs` → 六类判据全 PASS，`RESULT=passed`，exit 0。
- 文档自检：`node scripts/check-doc-refs.mjs` → C1 / C2 / C3 全绿、悬空 0，exit 0（新增第 60 节后重跑仍全绿）。
- 结构自检：`[1.54.0]` 段含 `### Added` / `### Changed` / `### Verified`；`docs/APPS.md` 含 `userMessageShare` 且不再出现「共 12 个」；`docs/ARCHITECTURE.md` 含「不是一回事」（三条 `node -e`，各 exit 0）。
- **只读核对实现，不改代码**：`userMessageShareOf` 的判空顺序、`userMessageShareText` 的反向可见性、`.gt-session-sortval` 与 `@container (max-width: 420px)` 都写在 `index.js` / `client.js`，本版只按它们改文档。
- **不在本节验证范围内**：host 348 ok / 0 FAIL（337 → +11）与 client extras 348/348（345 → +3）是实现方声明的数字，本节不代为背书；**按并发纪律没有跑 `npm test`、也没有跑 `test/*.mjs`**。

### 已知限制

- **`userMessageShare` 的 `0` 是真实零**（全自动会话：一条用户消息都没有），与其它 12 个排序键的 `0` 语义相反 —— 读这个数之前先确认这一点，否则会把它当成「没量到」。
- **它只数 `user/message` 这一个 type**：系统消息、工具结果、`turn/*` 事件都进分母（它们都是事件），但**都不进分子**。
- **比例低不代表坏** —— 长时间自主执行可能正是效率高的表现；比例高也可能只是一直在重启对话。
## [1.53.0] - 2026-12-12

这一版**只改文档**，不改一行代码：v1.52.0 已经给三个新指标（`eventsPerCall` / `tokenInputPerEvent` / `outputInputRatio`）加了条件值格，但 `docs/APPS.md` 的第 235 行仍写着「只出现在排序键里，会话行上不显示数值」，三个指标的详细小节也各自写着「会话行上不显示这个数」。文档滞后于实现，属「文档存在 != 文档准确」的同类问题。

### Added

- **无新增功能、无新增代码**。本版新增的只有说明文字：`docs/APPS.md` 里对三个指标「值在会话行上什么时候可见」的描述，以及本节。

### Changed

- `docs/APPS.md` 第 235 行三处「只出现在排序键里，会话行上不显示数值」改为「按这个指标排序时，会话行上会显示它的值，其它时候不显示」，并写明机制：条件值格 `.gt-session-sortval`，出现时让趋势格让位（是**换格**，不是叠加），`420px` 以下整格隐藏。
- `docs/APPS.md` 三个指标各自的详细小节把「会话行上不显示这个数」改为「这个值在会话行上的可见性」，口径同上：按它排序时显示、`420px` 以下整格隐藏、值为 `null` 时不渲染。
- **除上述四处外，`docs/APPS.md` 一行未改**：第 235 行很长且含大量已验证口径，只做最小替换，不重写、不重排。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`（扫描 40 个文件，0 条命中），exit 0。
- 文档自检：`node scripts/docs-check.mjs` → 六类判据全 PASS，`RESULT=passed`（失败 0 / 警告 0），exit 0。
- 文档自检：`node scripts/check-doc-refs.mjs` → C1 / C2 / C3 全绿、悬空 0，exit 0。
- `docs/APPS.md` 里「不显示数值」残留 0 处、含 `420px`；`CHANGELOG.md` 的 `[1.53.0]` 段含 `### Added` / `### Changed` / `### Verified`（两条 `node -e`，各 exit 0）。
- **只读核对实现，不改代码**：`.gt-session-sortval` 的渲染条件与 `@container (max-width: 420px)` 降级写在 `client.js`，本版只按它改文档。
- **本版不跑测试**：按并发纪律没有跑 `npm test`、也没有跑 `test/*.mjs`。

### 已知限制

- **这是修正 v1.52.0 的文档滞后，不是新功能**：代码在 v1.52.0 已生效，本版只把文档改对。
- **`null` 与「没按它排序」在界面上无法区分** —— 两者都不渲染值格。
- **`420px` 以下值格隐藏**，窄侧栏只能靠排序本身来读这三个量。

## [1.52.0] - 2026-12-12

这一版修**一个界面缺陷**：v1.49–v1.51 新增的三个排序指标（`eventsPerCall` / `tokenInputPerEvent` / `outputInputRatio`）此前**能排序、看不见值**——它们在 `client.js` 里 0 处渲染（加字段与读字段之间少了一次接线，同类错误的第三次，见第 49 节 / 第 13 节）。会话行已有 7 个格子、400px 档已超出 143px，直接加三格必然撑破，所以采用**方案 C「按什么排就看什么」**：加一个条件值格，只在按这三个指标排序时出现，并让趋势格让位——是**换格**，不是叠加。

### Added

- **会话行新增条件值格 `.gt-session-sortval`**（`client.js` 的 `sessionSortKeyValueText`）：只在排序键 ∈ {`eventsPerCall`、`tokenInputPerEvent`、`outputInputRatio`} 且值非 `null` 时渲染，文案沿用指标名（`事件/调用 3.46` / `输入/事件 242.55` / `输出/输入 0.346`；en `events/call` / `in tok/event` / `out/in`），悬停说明各一句口径且不判好坏。
- **值格纳入 `@container` 降级**：`@container (max-width: 420px)` 下整格隐藏 —— 400 / 300 两档的几何与加这一格之前完全相同。
- **`docs/ARCHITECTURE.md` 新增第 59 节「12 个排序键，7 个格子：按什么排就看什么」**：为什么不能直接加格子、方案 C 为什么对、换格与叠加的差别（净增 34.3px vs 90.9px）。

### Changed

- **换格而不是叠加**：值格出现时趋势格（`.gt-session-trend`）让位，靠行上的 `data-sortval` 属性加一条 CSS 规则实现，而不是往右再挤一格；756px 最坏档实测净增 34.3px。
- **其余 9 个排序键下，行 DOM 与 v1.51.0 逐字节一致**：三个新指标以外、以及值为 `null` 时，值格整格不渲染（不画 `—`、不画 0，不新增占位）。
- **`README.md` 的「会话」视图补一段说明**（中文与英文两段）：7 个格子常驻、3 个新指标在按它排序时显示；并把三条限制写进「已知限制」。
- **只改文档**：本节只动 `README.md`、`docs/ARCHITECTURE.md`、`CHANGELOG.md` 三个文件。`client.js` / `test/logic.mjs` 的改动是实现方的；`package.json` / `scripts/*` / `docs/APPS.md` 一行未动。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node scripts/docs-check.mjs` → 六类判据无失败，`RESULT=passed`，exit 0。
- 文档自检：`node scripts/check-doc-refs.mjs` → C1 / C2 / C3 全绿、悬空 0，exit 0（新增第 59 节后重跑仍全绿）。
- `[1.52.0]` 段含 `### Added` / `### Changed` / `### Verified`；`docs/ARCHITECTURE.md` 含「按什么排就看什么」；`README.md` 含「按哪个指标排序，就显示哪个值」（三条 `node -e`，各 exit 0）。
- **本节不跑测试**：按并发纪律没有跑 `npm test`、也没有跑 `test/*.mjs`；client 345 条断言的结论由实现方负责，本节不代为声明。

### 已知限制

- **三个新指标的值只在「按它排序时」显示**，不排序就看不到 —— 这是刻意的取舍，不是遗漏：7 个常驻格子已经占满 756px 档的余量。
- **420px 以下值格整体隐藏**，窄侧栏只能靠排序本身来读这三个量。
- **`null` 时值格不渲染**（与其它格子一致），所以「没显示」既可能是「值为 `null`」也可能是「没按它排序」—— 两者在界面上无法区分。
- **值格占用趋势格的位置**：按三个新指标排序时，工具密度趋势（`.gt-session-trend`）暂时不可见，要看趋势得换回别的排序键。

## [1.51.0] - 2026-12-12

这一版新增一个**排序维度** `outputInputRatio`（输出/输入 token，`output / input tokens`）：输出 token 总数 ÷ 输入 token 总数。同样是 5 万输入 token，有的会话只回 373 个输出（几乎只在读），有的回 5.6 万（写得比读的还多）—— 已发布的指标里没有一条回答「这个会话到底是在读还是在写」。它**刻意用 3 位小数**（本仓库其它比值都是 2 位）：最小值 `0.006` 在 2 位下会被改写成 `0.01`。

### Added

- **新字段 `outputInputRatio` = 输出 token 总数 ÷ 输入 token 总数**（`index.js` 的 `outputInputRatioOf`）：**3 位小数**；`totalInputTokens <= 0`（分母无定义）或 `totalOutputTokens <= 0`（没有输出就没有这个比值，**不当 0**）一律 `null` —— **绝不填 0 或 Infinity**；除法之后还有一行 `Number.isFinite` 双保险（`JSON.stringify(Infinity)` 是 `null`，漏出去的症状是「静默变成 `null`」，极难查）。分子分母复用 `makeCounter` 的**同一趟**流式扫描，**零额外读盘**。
- **补齐 `outputTokens` 的累加**：此前 `makeCounter` 只累加 `data.usage.inputTokens`，这一版在同一处补上 `data.usage.outputTokens`（缺字段 / 字符串一律跳过，不当 0 记账）—— **所以这个指标只在当前版本起有效**。
- **`SESSION_SORT_KEYS` 从 11 个变 12 个**：`sort=outputInputRatio` 可排，`null` 与其他被比较字段一致排末尾（`desc` / `asc` 都是）。Host 与客户端两份表必须逐字一致，由 278 号断言强制。
- **客户端下拉框新增一项「输出/输入 token」（en `output / input tokens`）**：标签只描述、不评价 —— 刻意没有用「话多」「啰嗦」「高效」「产出比」，因为**比值低不代表坏**（读长文档后写简短结论，可能正是对的）。
- **`docs/APPS.md` 新增「`outputInputRatio`：这个会话是在读还是在写」一节**：口径、两类 `null`、Infinity 双保险、与相邻指标的区别表，以及实测分布（覆盖率 99.7%、484 个不同取值、众数 0.8%、范围 0.006 ~ 1.14、p10 / p50 / p90 = 0.146 / 0.346 / 0.536）。
- **`docs/ARCHITECTURE.md` 新增第 58 节「精度要匹配被测量，不是越高越好」**：为什么这个量用 3 位小数，以及「同一个精度对小值是改写、对大值是无损」「位数取决于分布，不取决于惯例」这两条判断。

### Changed

- **`docs/APPS.md` 的排序键表从「共 11 个」改成「共 12 个」**，并把 `outputInputRatio` 补进那张表；`sessions[]` 投影那一行补上这个字段、它的口径指针，以及「会话行上不显示数值」这条现状。
- **只改文档**：本节只动 `docs/APPS.md`、`docs/ARCHITECTURE.md`、`CHANGELOG.md` 三个文件。`client.js` / `index.js` / `test/apps-host.mjs` 的改动是实现方的；`README.md` / `package.json` / `scripts/*` / `test/*` 一行未动。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node scripts/docs-check.mjs` → `[1/6]`–`[6/6]` 六类判据全 `PASS`，`RESULT=passed`，失败 0 条 / 警告 0 条，exit 0。
- 文档自检：`node scripts/check-doc-refs.mjs` → C1 / C2 / C3 三关全过、悬空 0，exit 0（新增第 58 节后重跑仍全绿）。
- `[1.51.0]` 段含 `### Added` / `### Changed` / `### Verified`；`docs/APPS.md` 含 `outputInputRatio` 且不再出现「共 11 个」；`docs/ARCHITECTURE.md` 含「精度要匹配被测量」（三条 `node -e`，各 exit 0）。
- **本节不跑测试**：按并发纪律没有跑 `npm test`、也没有跑 `test/*.mjs`；host 337 ok / client 337/337 这类断言结论由实现方负责，本节不代为声明。

### 已知限制

- **`outputTokens` 的累加是这一版才补的**（此前只累加 `inputTokens`），所以这个指标**只在当前版本起有效**，更早版本没有分子。
- **比值低不代表坏**：读长文档后写简短结论，本来就是低比值。标签只描述「输出 ÷ 输入」，不带任何评价词。
- **它不区分「输出短是因为答得精炼」还是「因为没干活」**：两者数值可能一样，需要配合 `eventsPerCall` 一起看。
- **会话行不显示这个数**：目前只有排序入口，行上没有格子（字段在投影里有值，界面没有渲染）。同第 49 节「字段有值 ≠ 字段可见」。

## [1.50.0] - 2026-12-12

这一版新增一个**排序维度** `tokenInputPerEvent`（每事件输入 token，`input tokens per event`）：输入 token 总数 ÷ 事件数。同样是 1000 个事件，有的会话每个只花 300 输入 token（消息都很短），有的花 3000（每次都在读一大坨上下文）—— **这是「同一件事花了多少上下文」的直接度量**。它是本仓库迄今最独立的量：与已发布指标的最大 |ρ| 只有 **0.0193**（对 `eventsPerCall`），几乎完全正交。

### Added

- **新字段 `tokenInputPerEvent` = 输入 token 总数 ÷ 事件总数**（`index.js` 的 `tokenInputPerEventOf`）：**2 位小数**；`events <= 0` 或 `totalInputTokens <= 0`（含整份会话没有任何 usage）一律 `null` —— **绝不填 0 或 Infinity**（给 `0` 等于谎报「每事件 0 token」）；累加前的 `Number.isFinite(u.inputTokens)` 判断必须有（字段可能是字符串 / 缺失，跳过该条，不当 0 记账）；除法之后还有一行 `Number.isFinite` 兜底。分子分母复用 `makeCounter` 的**同一趟**流式扫描，**零额外读盘**。
- **`SESSION_SORT_KEYS` 从 10 个变 11 个**：`sort=tokenInputPerEvent` 可排，`null` 与其他被比较字段一致排末尾（`desc` / `asc` 都是）。Host 与客户端两份表必须逐字一致，由 278 号断言强制。
- **客户端下拉框新增一项「每事件输入 token」（en `input tokens per event`）**：标签只描述、不评价 —— 刻意没有用「上下文密度」「成本」「开销大」，因为 **token 多不代表坏**（可能正是在读长文档）。
- **`docs/APPS.md` 新增「`tokenInputPerEvent`：同一件事花了多少上下文」一节**：口径、两类 `null`、Infinity 双保险、与相邻指标的区别表，以及实测分布（覆盖率 99.7%、1014 个不同取值、众数只占 0.2%、中位数 242.55、最大 7415.88）。
- **`docs/ARCHITECTURE.md` 新增第 57 节「`null` 不报错，所以猜错的字段名能活很久」**：token 字段不在 `data.*` 下而在 `data.usage.*` 下、猜错时 1025 个会话 0 命中却**没有任何报错**，以及「null 既是诚实的表达，也是错误的藏身处」这个副作用与「去数一下有多少个非 null」这条可复用判断。

### Changed

- **`docs/APPS.md` 的排序键表从「共 10 个」改成「共 11 个」**，并把 `tokenInputPerEvent` 补进那张表；`sessions[]` 投影的说明补上这个字段、它的口径指针，以及「会话行上不显示数值」这条现状。
- **只改文档**：本节只动 `docs/APPS.md`、`docs/ARCHITECTURE.md`、`CHANGELOG.md` 三个文件。`client.js` / `index.js` / `test/apps-host.mjs` 的改动是实现方的；`README.md` / `package.json` / `scripts/*` / `test/*` 一行未动。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node scripts/docs-check.mjs` → `RESULT=passed`，6 类判据均无失败，exit 0。
- 文档自检：`node scripts/check-doc-refs.mjs` → C1 / C2 / C3 全绿、悬空 0，exit 0（新增第 57 节后重跑仍全绿）。
- `[1.50.0]` 段含 `### Added` / `### Changed` / `### Verified`；`docs/APPS.md` 含 `tokenInputPerEvent` 且不再出现「共 10 个」；`docs/ARCHITECTURE.md` 含「猜错的字段名能活很久」（三条 `node -e`，各 exit 0）。
- **本节自己重跑了 `tokenInputPerEventOf` 的边界**（`node -e` 从 `index.js` 抽函数体执行，不导入模块、不联网、不写盘）：`1000/0`、`0/5`、`0/0`、`-1/3`、`Infinity/2`、`NaN/3`、`'abc'/3` 全为 `null`；`300/1` → `300`、`100/3` → `33.33`、`727.65/3` → `242.55` —— 2 位小数成立，且 `300` 不会被写成 `300.00`。
- **本节不跑测试**：按并发纪律没有跑 `npm test`、也没有跑 `test/*.mjs`；断言层面的结论由实现方负责，本节不代为声明。

### 已知限制

- **分子只累加带 `data.usage.inputTokens` 的记录，不按事件类型过滤**：本机实测这些 usage 全部落在 `assistant/message` 上，但代码没有类型白名单 —— 将来别的类型若带 usage 也会被计入。
- **没有 usage 的老会话会得到 `null`**（不是 0），所以这个指标对旧数据不可用；覆盖率 99.7% 指的是「能算出来的会话」占全量的比例。
- **它度量「每事件平均上下文」，不区分「读长文档」和「上下文失控」** —— 两者数值可能一样，需要配合 `callDensityTrend` 看方向。
- **会话行不显示这个数**：目前只有排序入口，行上没有格子（字段在投影里有值，界面没有渲染）。同第 49 节「字段有值 ≠ 字段可见」。

## [1.49.0] - 2026-12-12

这一版新增一个**排序维度** `eventsPerCall`（事件/调用，`Events per call`）：平均每次工具调用之间发生了多少件事。它不是凭印象想的 —— 此前 9 轮都判定「没有新维度了，该收手了」，而那 9 轮每次的人工候选池都只有 6 个左右；这一轮改成**全量穷举**（9 种构造方式覆盖 59 个基础量，展开成 3744 个候选，再由审查器自动筛到 47 条形态可用的轴）。

### Added

- **新字段 `eventsPerCall` = 事件总数 ÷ 工具调用数**（`index.js` 的 `eventsPerCallOf`）：**2 位小数**；`events <= 0` 或 `toolCalls <= 0` 一律 `null` —— 分母为 0 时比值无定义，**绝不填 0（读起来是「零空隙」）或 Infinity**；除法之后还有一行 `Number.isFinite` 兜底，防止将来放宽判据时把 Infinity 放出去（`JSON.stringify(Infinity)` 是 `null`，漏出去的症状是「静默变成 null」，极难查）。分子分母复用 `makeCounter` 的**同一趟**流式扫描，**零额外读盘**。
- **`SESSION_SORT_KEYS` 从 9 个变 10 个**：`sort=eventsPerCall` 可排，`null` 与其他被比较字段一致排末尾（`desc` / `asc` 都是）。Host 与客户端两份表必须逐字一致，由 278 号断言强制。
- **客户端下拉框新增一项「事件/调用」（en `Events per call`）**：只描述「每次调用背后有多少件事」，**不判好坏**。
- **`docs/APPS.md` 新增「`eventsPerCall`：每次调用之间有多热闹」一节**：口径、`null` 的三类情形、Infinity 双保险，与 `toolCalls` / `records` / `toolEvenness` / `callDensityTrend` 的区别表，以及实测分布（覆盖率 99.3%、432 个不同取值、`= 0` 占比 0%、众数只占 1.0%）。
- **`docs/ARCHITECTURE.md` 新增第 56 节「穷举比灵感可靠」**：9 轮凭印象挑候选 vs 这轮 3744 个候选的对比，三个论点（候选池的大小就是搜索的边界 / 门槛管不了「分布能不能用」/ 标签只描述不评价），以及「说找不到之前先写出候选池大小」这条可复用判断。

### Changed

- **`docs/APPS.md` 的排序键表从「共 9 个」改成「共 10 个」**，并把 `eventsPerCall` 补进那张表；`sessions[]` 投影的说明补上这个字段、它的口径指针，以及「会话行上不显示数值」这条现状。
- **只改文档**：本节只动 `docs/APPS.md`、`docs/ARCHITECTURE.md`、`CHANGELOG.md` 三个文件。`client.js` / `index.js` / `test/apps-host.mjs` 的改动是实现方的；`README.md` / `package.json` / `scripts/*` / `test/*` 一行未动。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node scripts/docs-check.mjs` → `RESULT=passed`，6 类判据均无失败，exit 0。
- 文档自检：`node scripts/check-doc-refs.mjs` → C1 / C2 / C3 全绿、悬空 0，exit 0（新增第 56 节后重跑仍全绿）。
- `[1.49.0]` 段含 `### Added` / `### Changed` / `### Verified`；`docs/APPS.md` 含 `eventsPerCall` 且不再出现「共 9 个」；`docs/ARCHITECTURE.md` 含「穷举比灵感可靠」（三条 `node -e`，各 exit 0）。
- **本节自己重跑了 `eventsPerCallOf` 的边界**（`node -e` 从 `index.js` 抽函数体执行，不导入模块、不联网、不写盘）：`100/0`、`0/5`、`0/0`、`-1/3`、`Infinity/2` 全为 `null`；`300/100` → `3`、`100/3` → `33.33`、`1015.5/3` → `338.5` —— 2 位小数成立，且 `3` 不会被写成 `3.00`。
- **本节不跑测试**：按并发纪律没有跑 `npm test`、也没有跑 `test/*.mjs`；断言层面的结论由实现方负责，本节不代为声明。

### 已知限制

- **`max|ρ|` = 0.4550 介于两个已发布指标之间**：比 `toolEvenness` 的 0.53 **低**（更独立），比 `callDensityTrend` 的 < 0.4 **高**（没那么独立）。**它不是最独立的那个** —— 选它的理由是覆盖率（99.3%）与分布形状（432 个不同取值、众数只占 1.0%）最好，不是独立性。
- **「事件」的口径依赖记录类型集合**：分子就是当前的 `records`（每条非空记录行算一条）。将来新增或减少某些 type，同一个会话的 `eventsPerCall` 会变 —— 跨版本比较前要先看这件事。
- **它只描述「每次调用之间有多热闹」，不说明热闹是好是坏**：夹着一堆重试与夹着大量思考，数值可能一样。
- **会话行不显示这个数**：目前只有排序入口，行上没有格子（字段在投影里有值，界面没有渲染）。同第 49 节「字段有值 ≠ 字段可见」的模式，本版没有补这一格的渲染。

## [1.48.0] - 2026-12-12

这一版**只改注释与文档，不改分页行为**：分页（`offset` / `hasMore`）此前一直标注为「只有单元测试」，**第一次在真实数据上端到端跑通**；同时改准 `index.js` 里一条**声称防了一个 bug、而那个 bug 数学上不可能发生**的注释。`page.length` 写法保留未改，只改说法。

### Added

- **分页的首次真实规模端到端验证**（本机 1090+ 个会话的一次性核对，不进 CI）：翻页前 200 条与单次 `limit=200` 逐条一致；**1043 条无重复**；**翻页总数 1043 == Host 报告的 `total`**；**`limit=37` 与 `limit=50` 翻出的集合完全一致**（换页大小不改变结果）；`offset=99999` → 0 条 + `hasMore=false`；8 个排序键下 `offset=0` 与不带 `offset` 一致。
- **`test/apps-host.mjs` 新增 13 条断言**（291 → **304 ok / 0 FAIL**）：单开一份 **7 会话**小 fixture（页大小 2/3/4 都除不尽 7，才能同时撞上「末页不足 `limit`」与「`offset` 正好等于总数」两个边界），钉集合级性质 —— 翻页拼起来与单次大 `limit` 逐条一致 / 无重复 / `hasMore` 只在最后一页为 false / `offset` 超出与等于总数都给空数组 + 200 / `offset=0` 与不带参数一致 / 换页大小不改结果 / `offset=-5`·`abc` 当 0 / `offset=1e15` 夹到上限 100000 / `limit=999` 夹到 200 / `limit=0`·`abc` 回落 200。
- **`docs/ARCHITECTURE.md` 新增第 55 节「防不住任何东西的注释，比没有注释更糟」**：现象（注释声称防的 bug 在现有实现下不可能发生）、三个论点（虚构的防御 / 等价突变体怎么判 / 断言写错与产品出错看起来一样）、修法与可复用判断。

### Changed

- **`index.js` 分页注释改准**：原文写「用实发条数而不是 limit —— 最后一页不足 limit 时 limit 会把 hasMore 算成 true，等于骗客户端还有下一页」。**这个风险在现有实现里不存在**：`page` 就是 `slice(offset, offset + limit)`，`offset + page.length` 与 `offset + limit` 恒等。改后明写「**这是防御性写法，不是修复某个已知 bug**」，并说明它防的是「将来 `page` 的来源变了」，不是当前实现。
- **`hasMore` 的写法一行未改**：仍用 `offset + page.length < picked.length`。它是防御性的、本身没错 —— 本版只改注释，不动行为。
- **`docs/APPS.md` 里同类错误说法同步改准**（该改动在另一处完成，本段只记事实）。
- **一个诚实的细节要写进来**：第一版断言写错了 —— 拿 200 条去和 1043 条比，报了一个**假的 ❌**。**是自己重跑才发现是断言写错、不是产品有问题**；若当时信了那个 ❌，就会去「修」一个不存在的东西。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node scripts/docs-check.mjs` → `RESULT=passed`，6 类全 PASS、失败 0 / 警告 0，exit 0。
- 文档自检：`node scripts/check-doc-refs.mjs` → C1 / C2 / C3 全绿、悬空 0，exit 0（新增第 55 节后重跑仍全绿）。
- `[1.48.0]` 段含 `### Added` / `### Changed` / `### Verified`；`docs/ARCHITECTURE.md` 含「防不住任何东西的注释」（两条 `node -e`，各 exit 0）。
- **本节自己重跑了等价性穷举**（`node -e`，不联网、不写盘）：`total` 0..30 × `offset` 0..35 × `limit` ∈ {1,3,7,10} = **4464 种组合，0 处不同**。
- **本节不跑测试**：按并发纪律没有跑 `npm test`、也没有跑 `test/*.mjs`。断言数 304（291 + 13）、真实数据上的六条核对，以及「把 `page.length` 换成 `limit` 后 304 条仍全过」的变异实验，由实现方实测，**本节只如实转述，没有重跑**；13 条新增断言由本节按 diff 里新增的 `ok(` 计数核对。

### 已知限制

- **分页的端到端验证只覆盖本机快照**（1090+ 个会话）：不同机器、不同会话规模、并发写入下的分页行为**未测**；1043 这个数与「== `total`」都是那一次快照的结果，不该当成产品常数。
- **13 条新断言用的是 7 会话小 fixture**，不是真实规模 —— 真实规模由本次一次性验证覆盖，**不进 CI**。小 fixture 钉的是集合级语义（拼起来 == 整份、无重复、边界值），不是「1043 条也对」。
- **`page.length` 写法保留未改**：它是防御性的、本身没错，本版只是把注释改准。所以「两种写法等价」这件事，测试**无法**区分 —— 它本来就是等价突变体。

## [1.47.0] - 2026-12-12

这一版**只改文档、不改一行代码**：把一条覆盖率事实补进 `docs/APPS.md` —— `rhythm` / `effectiveness` 对 **96.5% 的会话不产出结论**。此前文档只写了「`count < 6` 时 `trend` 是 `unknown`」，**没写这占多大比例**：读的人会把它当成边角情况，实际它几乎就是常态。

### Added

- **`docs/APPS.md` 的 `rhythm` 一节补「覆盖率」段**：实测本机 200 个会话逐个调 `/git-tree/stats`，**193 个（96.5%）`count < 6`** —— `trend` 一律 `unknown`，`ratio` / `firstAvg` / `secondAvg` 全是 `null`；有真实趋势的只有 7 个（`steady` 3 / `accelerating` 3 / `slowing` 1）。同时写明定性：**这不是「指标坏了」，是「这个会话的压缩次数不够判趋势」**，以及「绝大多数会话根本不会看到这个结论」——这句话是必要信息，否则读者会以为功能没生效。
- **`docs/APPS.md` 的 `effectiveness` 一节补同一条断口**：同一批会话里 193 个 `verdict` 为 `unknown`、`comparable` 为 `false`；有真实结论的 7 个把四个枚举都覆盖到了（`healthy` 3 / `failing` 2 / `steady` 1 / `churning` 1）。
- **点名 `successRate` 不受影响**（n=200，每个会话都有值，6 个不同取值 0.5~1，p10 / p50 / p90 都是 `1`）：它不需要 6 次样本，拦成 `unknown` 的是 `startCount < 6` 那条判据 —— 避免把「有成功率」误读成「有结论」。
- **两节都补上客户端行为**：样本不足时**整条不渲染**、不显示「未知」占位 —— `client.js` 的 `compactionRhythmText`（`count >= 6` 才出文案）与 `compactionEffectText`（`comparable !== true` 返回空串），以及服务端 `index.js` 的 `compactionRhythm` 用的同一阈值。

### Changed

- **只改两个文件**：`docs/APPS.md`、`CHANGELOG.md`；`client.js` / `index.js` / `test/` / `scripts/` / `README.md` / `docs/ARCHITECTURE.md` / `package.json` 一行未动。
- **不动既有的表格与口径说明**：`rhythm` / `effectiveness` 两张字段表、阈值判据、「`tokenRatio` 与 `rhythm.ratio` 方向相反」那条说明全部原样保留，只在两节末尾**追加**覆盖率段落。
- **不给建议、不改阈值**：没有写「建议下调到 3 次」或「指标不可用」。阈值 6 是经验值，本版不动代码。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node scripts/docs-check.mjs` → `RESULT=passed`，6 类全 PASS，exit 0。
- 文档自检：`node scripts/check-doc-refs.mjs` → C1 / C2 / C3 全绿、悬空 0，exit 0。
- `[1.47.0]` 段含 `### Added` / `### Changed` / `### Verified`；`docs/APPS.md` 含 `96.5%` 与 `193`（两条 `node -e`，各 exit 0）。
- **只读复核覆盖率**（`node -e` 扫本机会话记录并按 zstd 魔数逐帧解压，不联网、不写盘）：1042 个会话里 **1020 个（97.9%）`compaction/start` 少于 6 条**，与 200 个会话样本的 96.5% 同向；全盘只有 22 个达到 6 次以上。
- **本节只写文档，不跑测试**：按并发纪律没有跑 `npm test`、也没有跑 `test/*.mjs`。`/git-tree/stats` 的 193/200 与枚举、数值分布由实现方逐个调用实测，本节如实转述，**没有重新逐个调接口**。

### 已知限制

- **覆盖率 3.5%（7/200）是本机快照**：200 个会话来自一台机器的一段用法，换机器、换用法都会浮动；本机全盘 1042 个会话是 **2.1%（22/1042）**有真实值。两个数都不该被当成「产品常数」，只能读成「这个指标对多数会话没有输出」。
- **`count < 6` 是经验阈值，没有统计检验支撑**：为什么不是 4 或 10，仓库里没有依据可引 —— 它只是「3 次太少、10 次又几乎没有会话够得着」之间的一个取舍，本版没有动它。
- **`successRate`（有值）与 `verdict`（96.5% 无值）容易被混为一谈**：前者分母是 `compaction/start`、只问「压缩成功没」，每会话都有；后者还要 `tokenRatio`、问的是「压缩有没有用」，需要 ≥6 次可用 token 样本。一个几乎总有、一个几乎总没有，混读会把「没有结论」看成「结论健康」。

## [1.46.0] - 2026-12-12

这一版**不加功能、不改行为**：把 v1.43.0–v1.45.0 三轮无障碍工作**补进文档**。此前这三轮的用户可感知变化在 `README.md` 里**一个字都没有** —— `Enter` 全文 0 命中，读文档的人会以为只能用鼠标。

### Added

- **`README.md` 新增「键盘与无障碍 / Keyboard & accessibility」小节**：换行键（`↑` / `↓` / `j` / `k`）、`Enter` 预览、焦点可见（`:focus-visible` + 盒内 `outline`，鼠标点击不出环）、两条 ARIA 通道（会话列表 `aria-activedescendant`，树视图 roving tabindex），并如实写两条已知限制。
- **`README.md` 的「看树」两段补键盘路径**：中文段说明「选中一行后按 `Enter` 走同一条路径」，英文段同步；两段都写明**对当前会话按 `Enter` 不预览、只给一次性提示条**（它本来就在看实时树）。
- **`docs/ARCHITECTURE.md` 新增第 54 节「无障碍不是一个功能，是一串没人测的默认值」**：三个现象（`Enter` 调错函数 / 7 个元素焦点不可见 / 焦点与选中之间没通道）、三个论点（默认值不报错、只会被「换个人用」发现 / 44 个版本一次没测过 / 文档滞后本身是缺陷）、一条可复用判断。

### Changed

- **只改文档**：`README.md`、`docs/ARCHITECTURE.md`、`CHANGELOG.md` 三个文件；`client.js` / `index.js` / `test/` / `scripts/` / `package.json` 一行未动。
- **不写夸大的承诺**：README 与架构节都没有出现「完全无障碍」「WCAG AA 合规」这类说法，只写实际做到的四件事（焦点可见、方向键可用、`Enter` 可用、ARIA 通道已接）。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node scripts/docs-check.mjs` → `RESULT=passed`，6 类全 PASS、失败 0 条 / 警告 0 条，exit 0。
- 文档自检：`node scripts/check-doc-refs.mjs` → C1 / C2 / C3 全绿、悬空 0，exit 0（新增第 54 节后重跑仍全绿）。
- `[1.46.0]` 段含 `### Added` / `### Changed` / `### Verified`；`docs/ARCHITECTURE.md` 含第 54 节标题；`README.md` 含 `Enter`（三条 `node -e`，各 exit 0）。
- **本节只写文档，不跑测试**：按并发纪律没有跑 `npm test`、也没有跑 `test/*.mjs`；三轮的断言数与浏览器实测（21/21、焦点 7 → 0、焦点 1→2）由实现方实测，本节只如实转述，**没有重新跑**。

### 已知限制

- **没跑真实读屏器（NVDA / VoiceOver）** —— 只测了 DOM / ARIA 属性与真实按键下的焦点位置。
- **树视图的 roving tabindex 仍需要「先建立一次选中」才能 Tab 进去**（无选中时全部 `tabindex=-1`）。这是 roving 模型的固有行为，但对第一次进入的用户来说仍是「要先用方向键」。
- **`.gt-sessions` 容器（`role="group"`、`tabindex=0`）仍是一个独立 Tab 停点**，焦点先进它再进 `listbox` —— 这是两跳，不是典型 listbox 模型。

## [1.45.0] - 2026-12-12

这一版**不新增指标、不加字段**：修的是一个无障碍缺口 —— 会话列表（`role="listbox"`）与树视图（`role="tree"`）都是「焦点不动而选中动」，`aria-selected` 变了，**却没有任何东西告诉辅助技术「选中变成谁了」**。

### Added

- **会话列表的 `aria-activedescendant` 通道**：listbox 容器加 `tabIndex: 0`，用 `aria-activedescendant` 指向被选中行的稳定 id。**无选中时整个属性不渲染** —— `aria-activedescendant=""` 是合法的 id 引用，会把人指到错误的地方，不是「没有」。
- **树视图的 roving tabindex + 真搬焦点**：`treeitem` 加稳定 id、只有选中行 `tabindex=0`；键盘换行后 `focus({ preventScroll: true })` 把焦点真的移到新行。
- **13 条断言（client 337，+13）**：id 稳定性 / 字符安全化 / 无选中不渲染通道 / 选中指向正确项 / roving 唯一停点 / smoke props / ArrowUp-Down 与 Enter 回归 / `@container` 回归。
- **`docs/ARCHITECTURE.md` 新增第 53 节「焦点和选中之间要有条通道」**：现象、三个论点（谁指着它 / 两种焦点模型互斥 / 空串陷阱）、修法与可复用判断。

### Changed

- **两个列表改用两种焦点模型**：会话列表 `aria-activedescendant`（焦点留容器），树视图 roving tabindex（焦点跟着选中走）。**两者互斥**，混用会让读屏器同时收到两份互相矛盾的「现在在哪」。
- **`[role="listbox"]` 容器：`tabindex` 无 → `0`；`aria-activedescendant` 无 → 被选中行的 id**（实测 `gt-sess-opt-session-…` 形态）。
- **`tabindex="0"` 的 `treeitem`：0 个 → 1 个**；Tab 能否落到 treeitem：改前 220 次到不了 → 改后第 214 次落到。
- **选中换行时焦点跟着走**：选中 idx[1]→[2]，焦点 1→2（改前不动，且焦点会停在已被取消选中、`aria-selected=false` 的那一行上）。
- **滚动没乱跳**：`focus({ preventScroll: true })` 是硬要求 —— A 的 `scrollTop` 偏移 `[0,0,0]`；B 视口中部偏移 `0`、贴底时偏移 `26`（= 行高，只滚一行）。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node scripts/docs-check.mjs` → `RESULT=passed`，6 类全 PASS，exit 0。
- 文档自检：`node scripts/check-doc-refs.mjs` → C1 / C2 / C3 全绿、悬空 0，exit 0（新增第 53 节后重跑仍全绿）。
- `[1.45.0]` 段含 `### Added` / `### Changed` / `### Verified`；`docs/ARCHITECTURE.md` 含第 53 节标题（两条 `node -e`，各 exit 0）。
- **本节只写文档，不跑测试**：按并发纪律没有跑 `npm test`、也没有跑 `test/*.mjs`。断言数（client 337，+13）、回退验证（删掉渲染侧修复 → 331/332/333 变红）与真实浏览器实测（listbox `tabindex` 无 → `0`、`aria-activedescendant` 无 → 选中行 id、`tabindex=0` 的 treeitem 0 → 1 个、焦点 1→2 跟着走、滚动偏移）由实现方实测，本节只如实转述，**没有重新跑**。

### 已知限制

- **没跑真实读屏器（NVDA / VoiceOver）** —— 只测了 DOM / ARIA 属性与真实按键下的焦点位置。
- **树视图的 roving tabindex 仍需要「先建立一次选中」才能 Tab 进去**（无选中时全部 `tabindex=-1`）。这是 roving 模型的固有行为，但对第一次进入的用户来说仍是「要先用方向键」。
- **焦点模型探针的散文判定段落仍是改前的旧结论**（脚本里的文字结论硬编码了坏状态），**以它输出的原始 JSON 为准** —— 这条限制本身也说明「把结论写死在探针里」是错的。（该探针不在本仓库内，本节无法核对它本身。）

## [1.44.0] - 2026-12-12

这一版**不新增指标、不加字段**：修的是一个键盘缺口 —— 7 个可聚焦元素**焦点完全不可见**。键盘用户按 Tab 走一圈，屏幕上没有任何变化，也不知道自己在哪。

### Added

- **4 个 `all:unset` 类的 `:focus-visible` 规则**：`.gt-lane` / `.gt-app` / `.gt-apps-notice-close` / `.gt-app-menu-item`，统一 `outline:2px solid var(--dsw-alias-brand-primary,#3B82F6); outline-offset:-1px`。用 `:focus-visible` 而不是 `:focus` —— **鼠标点击不该出环，键盘才该**；`-1px` 让环画在盒内、**不改布局**。
- **`.gt-app-menu-item` 是修复过程中才发现的第 8 个**：原清单是 7 个元素，它同样 `all:unset`、同样没有焦点规则。
- **6 条静态 CSS 契约断言**（client **324**，+6）：每个 `all:unset` 的可聚焦类都有 `:focus-visible` / `outline` 不是 `none` / 没有 `:focus { outline:none }` 一刀切 / 用 `var(--dsw-` 变量 / 回归：v1.38.0 的三条 `@container` 仍在。
- **`docs/ARCHITECTURE.md` 新增第 52 节「`all:unset` 会连无障碍一起抹掉」**：现象、三个论点、修法与可复用判断。

### Changed

- **焦点不可见元素 7 → 0**。四类元素的焦点环由 `none 0px` 变成 `solid 2px`；亮/暗主题对比度 **18.90:1 / 17.45:1**（WCAG 要求 3:1）。
- **根因不是对比度**：这些类都写着 `all:unset` —— 它连带清除了浏览器默认的焦点轮廓，而这些类**没有配套的 `:focus` / `:focus-visible`**。修前源码里只有 1 条 `:focus`、2 条 `:focus-visible`；**修后 `client.js` 里 `outline:none` 为 0**。
- **鼠标点击不出环**：点 `.gt-lane` 时 `:focus-visible=False`、`outline none`，与改前一致。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node scripts/docs-check.mjs` → `RESULT=passed`，6 类全 PASS，exit 0。
- 文档自检：`node scripts/check-doc-refs.mjs` → C1 / C2 / C3 全绿、悬空 0，exit 0（新增第 52 节后重跑仍全绿）。
- `[1.44.0]` 段含 `### Added` / `### Changed` / `### Verified`；`docs/ARCHITECTURE.md` 含第 52 节标题（两条 `node -e`，各 exit 0）。
- 只读核对（本机 grep 实测）：`client.js` 里 `all:unset` 7 处、`:focus-visible` 规则 6 条、`outline:none` 0 处。
- **回退验证**（实现方实测）：删掉 4 条规则 → 319/320/322/323 变红。
- **本节只写文档，不跑测试**：按并发纪律没有跑 `npm test`、也没有跑 `test/*.mjs`。断言数（client 324，+6）与浏览器实测（焦点元素 7 → 0、四类焦点环 `solid 2px`、对比度、鼠标点击不出环、阳性对照未退化）由实现方实测，本节只如实转述，**没有重新跑**。

### 已知限制

- **`@media (forced-colors: active)`（Windows 高对比度）只做到「不显式关掉 outline」**，没在真机上实测像素。
- **没跑真实读屏器（NVDA / VoiceOver）** —— 只测了 DOM / ARIA 属性与焦点可见性。
- **`.gt-sessions-list` 有 `role="listbox"` 且行有 `aria-selected`，但没有 `aria-activedescendant`** —— 按方向键时焦点仍在容器上，部分读屏器可能不会播报选中变化（**这是已记录、未修的**）。

## [1.43.0] - 2026-12-12

这一版**不新增指标、不加字段**：修的是一个键盘缺口 —— 会话总览里按 Enter **进不了预览树**。

### Added

- **当前会话按 Enter 的一次性解释条**（`.gt-sessions-selfhint`，`role="status"`）：说明「当前会话本来就在看实时树」，文案中英齐备。只在这一种情况下出现，**下一次按键 / 点行 / 换视图即清**，不写 localStorage。
- **`docs/ARCHITECTURE.md` 新增第 51 节「静默成功与静默失败长得一样」**：命名超越行为的实例、静默与 bug 同形、可复用判断。

### Changed

- **会话总览的 Enter 改调 `startPreview(id)`**：此前它调 `openSessionRow`，而后者只做 `setSessSel(id)`（把这一行再选中一次）。**键盘用户能选中、能看统计，按 Enter 却进不了预览树 —— 只有鼠标点「看树」按钮能进。** 现在判定抽成纯函数 `sessionsKeyPlan` / `sessionsEnterPlan`：`preview` → `startPreview`、`current` → 给解释条、`none` → 不做事也不 `preventDefault`。
- **回归**：ArrowDown/ArrowUp/j/k 的语义逐字未变；点一行仍是 `openSessionRow`（只选中 + 清解释条）。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node scripts/docs-check.mjs` → `RESULT=passed`，6 类全 PASS，exit 0。
- 文档自检：`node scripts/check-doc-refs.mjs` → 三类检查全绿、悬空 0，exit 0（新增第 51 节后重跑仍全绿）。
- `[1.43.0]` 段含 `### Added` / `### Changed` / `### Verified`；`docs/ARCHITECTURE.md` 含第 51 节标题（两条 `node -e`，各 exit 0）。
- **本节只写文档，不跑测试**：按并发纪律没有跑 `npm test`、也没有跑 `test/*.mjs`。断言数（client 318，+7）与浏览器 21/21 由实现方实测，本节只如实转述，**没有重新跑**。

### 已知限制

- **解释条是一次性的**：下一次按键 / 点行 / 换视图即清，不写 localStorage，刷新后不会保留。
- **只改了会话总览的 Enter**：事件树的 Enter（`onTreeKeyDown`，等同该行点击、滚到对话）**没有改动**。
- **Enter 会切到树视图**：`startPreview` 内部 `setViewMode('tree')` 并写偏好，**这是既有行为** —— 键盘按 Enter 会改变你下次打开面板时的默认视图。

## [1.42.0] - 2026-12-12

这一版**没有新增用户可见功能，也不改任何代码行为** —— 它是一道开发期闸门：把「文档引用了不存在的东西」变成能跑的检查。起因是我在同一周里两次凭记忆编造引用（一份指标名清单、一个根本不存在的先例短语），两次都靠**别人逐项核对源码**才兜住。

### Added

- **`scripts/check-doc-refs.mjs`：文档引用完整性检查器**（`npm run docs:refs`，零依赖，只用 `node:fs` / `node:path` / `node:url`）。三类判据全部机械可判：
  - **C1「第 N 节」引用必须真的存在**：节号定义取自 `docs/ARCHITECTURE.md` 行首的 `## N.`，比较用**数字精确相等**、不做前缀或子串匹配（「第 33 节」存在不能证明「第 3 节」存在）。接入时 **85 处引用 / 49 节定义 → 悬空 0**（加上本节与 README 的新引用后为 101 处 / 50 节）。
  - **C2 `CHANGELOG.md` 里的「见 vX.Y.Z」必须在同文件有 `## [X.Y.Z]` 定义**：接入时 **1 处引用 / 45 个版本 → 悬空 0**（定义加上本节后为 46 个）。只查文件内部 —— 跨文件版本引用要靠 git tag，离线不可判，所以不猜。
  - **C3 文档提到的 `scripts/*.mjs` / `test/*.mjs` / `docs/*.md` 必须真实存在**：接入时 **381 处引用 / 19 个唯一文件 → 不存在 0**（加上本节与新脚本后为 397 处 / 20 个）；一律按仓库根判断、不做路径穿越，带 `../` 的 2 处**显式跳过并计数**，不静默漏掉。
- **扫描范围是全部 11 个 `.md`**（含 `CHANGELOG.md` / `CONTRIBUTING.md` / `examples/` 与 `icons/` 下的 README），比 `scripts/docs-check.mjs` 的 7 个更宽；**节号引用与版本引用是 `docs-check` 完全不查的两类**，分工写进了脚本头注释。
- **`--self-test` 8/8**，重点全在边界：夹具只定义 1–49 节 →「第 49 节」（最大节号）必须绿、「最大节号 + 1」必须红；「第 3 节」与「第 33 节」都在时必须都绿；夹具造「只有 33 没有 3」时「第 3 节」必须红（不许被前缀顶替）；两条反例（合法节号 + 已定义版本 + 真实脚本）必须绿。
- **`docs/ARCHITECTURE.md` 新增第 50 节「引用了不存在的东西，是撒谎的一种」**：两次编造引用的实例、为什么它比不给理由更糟、为什么这道检查建得起来，以及可复用判断。
- `package.json` 加一行 `"docs:refs": "node scripts/check-doc-refs.mjs"`。

### Changed

- **`README.md` 开发一节新增「文档引用检查」条目**：`npm run docs:refs` 的用法、三类判据、退出码，并**如实写明它没接进 `npm test`、也没接进 CI**（test 作业只跑 `npm test` 与 `npm run pii`）。
- **入口文件数没变**：这是 `scripts/` 下的检查器，`npm test` 里 `node --check` 的 7 个入口、五套测试与两个闸门都没动。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node scripts/docs-check.mjs` → `RESULT=passed`，6 类全 PASS，exit 0。
- 文档自检：`node scripts/check-doc-refs.mjs` → **改完这三份文档后重跑仍全绿**：C1 101 处 / 50 节、C2 1 处 / 46 版本、C3 397 处 / 20 文件，悬空 0，exit 0。
- 检查器自测：`node scripts/check-doc-refs.mjs --self-test` → 8 条用例 8 条通过，exit 0。
- **反向验证（本版唯一的「它真的会红」证据）**：在仓库副本里注入三个真错误 —— 一个远超最大节号的节号引用、一个没定义过的版本号、一个不存在的脚本路径 —— `exit=1`，三条**全部**被抓到并带行号；还原后 `exit=0`。
- 三条 `node -e` 自查（各 exit 0）：`[1.42.0]` 段含 `### Added` / `### Changed` / `### Verified`；`docs/ARCHITECTURE.md` 含第 50 节标题；`README.md` 含 `check-doc-refs`。
- **本版不跑测试**：按并发纪律没有跑 `npm test`、也没有跑 `test/*.mjs`，所以本节**不写「测试通过」**。

### 已知限制

- **只覆盖三类机械可判的引用**（节号 / 版本 / 文件路径）。引用了「某个结论」但没给节号的，它抓不到 —— 那类只能靠人读。
- **C3 按仓库根判路径**：文档里写相对别的目录的路径会误报，当前用「跳过 `../` 引用」规避，**代价是那 2 处漏检**。
- **它的价值是拦住「引用不存在」，不保证「引用正确」**：引用了第 33 节但它讲的是别的事，检查器看不出来。
- **它没接进 CI**：`ci.yml` 的 test 作业只跑 `npm test` 与 `npm run pii`，verify-package 作业只查包元数据 —— 两个作业都不跑本检查器；本版没有改 CI（改 CI 不在本版写范围）。
- **它抓不到自己**：反例原文不能写进任何 `.md`，否则它扫到自己就红 —— 这条自指弱点用「描述代替原文」写进了第 50 节。

## [1.41.0] - 2026-12-12

这一版**不新增指标、不加字段**：`bytes` 从第一个版本起就是 `/sessions` 的字段，也是 9 个排序键之一，**却从来没有渲染过**。切到「体积」排序时，最该看的那几行恰恰是空的 —— 超大会话的统计字段往往超出解压预算而为 `null`，而 `bytes` 是这些行唯一还有值的东西。

### Added

- **会话行新增体积格（`.gt-session-bytes`）**：新纯函数 `formatBytesText`，1024 进制、最多 1 位小数且不补零，**进位只进不退**（`1024` → `1KB`、`1048575` → `1MB`，绝不出现 `1024KB` 这种读数）。格子插在 meta 之后、均匀度之前 —— 体积 → 记录/压缩/工具 → 均匀度，从粗到细。
- **`docs/ARCHITECTURE.md` 新增第 49 节「字段有值 ≠ 字段可见」**：现象、为什么它特别讽刺、布局纪律，以及可复用判断。

### Changed

- **`bytes` 上屏**。真实数据按体积降序取前 8 行：`#0` 32.2MB（`records`=16860）、`#6` 16.1MB（17141）有统计，其余 6 行的 `records` 为 `null`、界面上只有一个标题 —— **8 行里 6 行只剩一个标题**。`bytes` 是这些行唯一还有值的字段，修好后它们至少显示体积。
- **绝不伪造**：`bytes: null` → **空串**（不显示，**不是 `0B`**）；`bytes: 0` → **`0B`**（文件真的是空的，与 `null` 不是一回事）；字符串 / `NaN` / 负数 → 空串且不抛。
- **窄宽度降级**：新增 `@container (max-width: 680px)` 隐藏该格，排在 620px 趋势档之前；原有三条 `@container` **逐字未动**（回归保护）。
- **`docs/APPS.md`**：`sessions[]` 的 `bytes` 描述补上「现在会显示」与「扫盘时就有、永不 `null`」。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node scripts/docs-check.mjs` → `RESULT=passed`，6 类全 PASS、0 条警告，exit 0。
- 文档自检：`[1.41.0]` 段含 `### Added` / `### Changed` / `### Verified`；`docs/ARCHITECTURE.md` 含第 49 节标题；`docs/APPS.md` 含 `32.2MB`（三条 `node -e` 各 exit 0）。
- **本节只写文档，不跑测试**：按并发纪律没有跑 `npm test`、也没有跑 `test/*.mjs`。断言数（client 311，+7）、六档几何（视口 / 行 / 列表横向溢出全为 0）与 756px 档位移（标题 `253 → 207`、右侧各列 `x` 一像素未动）由实现方在真实浏览器实测，本节只如实转述，**没有重新量**。

### 已知限制

- **体积格在 680px 以下隐藏**：窄侧栏看不到体积，只能靠排序找大文件。
- **最坏情况（`999.9MB` + 长 meta + 「当前」徽章）只做了算术推导**，浏览器实测用的是真实量级；这个极端组合没有在浏览器里验过。
- **`bytes` 是磁盘上会话文件的总大小，不是「上下文长度」**：压缩过的会话文件小，不代表它用得少。

## [1.40.0] - 2026-12-11

这一版**不新增指标**：上一版建了审查器，这一版拿它**回头审已经发布出去的指标**。同一版里还修掉 300px 最窄档的工具栏横向溢出（v1.38.0 如实记下的那条已知限制）。

### Added

- **已发布指标的回头审计**：用 `scripts/check-metric-candidates.mjs` 的四道门槛（G1 取值数 / G2 冗余 / G3 分母污染 / G4 假零密度）反审历史发布，样本为 1016 个会话目录（统计取生产窗口的最新 200 个）。**3 个按今天的标准不该发布**：`burn`（G2 \|ρ\| = 0.8854 vs `records`，G3 ρ = 0.8854）、`pressure`（G2 \|ρ\| = 0.9998 vs `compactions`）、`callsPerTurn`（G2 \|ρ\| = 0.8609 vs `toolCalls`）；**1 个不是指标**：`pressureHeavy` 只有 2 种取值，G1 按定义就过不了，本质是 `pressure` 的阈值视图；**2 个仍成立**：`toolEvenness`、`callDensityTrend`。
- **`docs/ARCHITECTURE.md` 新增第 48 节「标准变严了，旧账就得翻」**：门槛建立后先审旧账，以及「别转述自己的系统，让对方去核对源码」两条可复用判断。

### Changed

- **文档：`pressure` / `pressureHeavy` 的口径改准**。`pressure` 仍是每千条记录的压缩次数，但补上实测：与 `compactions` 的 ρ = **0.9998** —— 它是压缩次数的归一化视图，不是独立维度；`pressureHeavy` 明确写成 `pressure` 的阈值视图，不是独立指标。本次**只改文档、不改代码行为、不删字段**（见已知限制）。
- **代码：修 300px 最窄档的工具栏横向溢出**。溢出源不是会话行，而是工具栏 `.gt-sessions-bar`：侧栏 300px 时内容宽 279px，工具栏内容 450px，改前横向 **+116px**（400px 档 **+16px**）。改法是工具栏 `flex-wrap:wrap`（计数格整格换行，一个字符都不截），再给计数格加 `@container (max-width: 470px)` 三件套（`min-width:0` / `overflow:hidden` / `text-overflow:ellipsis`）兜更长的文案。改后 300 / 400 / 756 / 1000 四档横向溢出**全为 0**，756px 默认可视几何不变。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0（扫描 39 个文件、0 条命中）。
- 文档自检：`node scripts/docs-check.mjs` → `RESULT=passed`，6 类判据全 PASS、0 条警告，exit 0（它审计 `README.md` + `docs/*.md` 共 7 个文件；`CHANGELOG.md` 不在它的扫描集内，所以本段格式由下面那条 `node -e` 自查）。
- 文档自检：`[1.40.0]` 段含 `### Added` / `### Changed` / `### Verified`；`docs/ARCHITECTURE.md` 含第 48 节标题；`docs/APPS.md` 含 `0.9998`（三条 `node -e` 各 exit 0）。
- **本节只写文档，不跑测试**：按并发纪律没有跑 `npm test`、也没有跑 `test/*.mjs`。四档宽度来自本次代码改动与 `test/logic.mjs` 的注释记录，本文档没有重新量。

### 已知限制

- **只审了 200 个会话（生产统计窗口），不是全量 1016 个**：更早的会话没进统计，结论对更老的会话未验证。
- **`burn` / `pressure` / `callsPerTurn` 这次只改文档、没删代码**：删已发布字段是破坏性变更，需要单独一版决策。
- **`toolEvenness` / `callDensityTrend` 的 PASS 只意味着「没被证伪」**，不代表它们有用。

## [1.39.0] - 2026-12-11

这一版**不新增指标** —— 本轮普查推荐 **0 个**。做的是把「本仓库在同一个坑里栽了三次」变成可执行检查：`scripts/check-metric-candidates.mjs` 用四道门槛审候选指标，其中**分母污染**是第三次踩坑之后才补上的那一道。

### Added

- **新增 `scripts/check-metric-candidates.mjs`（`npm run metrics:check`）**：读一份候选指标 JSON，四道门槛任一驳回即整体驳回。G1 取值数（非 null 的不同取值 ≥ 3）、G2 冗余（与已发布指标算 tie-aware Spearman，`max|ρ| > 0.8` 即同一信号）、**G3 分母污染（本轮新增，`|ρ(指标, 分母)| > 0.3` 即比值被分母主导）**、G4 假零密度（`=0` 占比 > 30% 时，比「分母 ≤ 2」与「分母 ≥ 3」两批的 0 占比，差 > 15 个百分点即驳回）。
- **`--self-test`：6 条已知答案用例**。四道门槛各自都拦下过用例，另有 **2 条「看着有问题实际干净」的反例必须 PASS**（否则闸门会变成见 0 就杀的假警报）。
- **`docs/ARCHITECTURE.md` 新增第 47 节「分母也是变量」**：三次踩坑的演进、本次实测数据、以及「为什么人工发现不可靠」。
- **README 的脚本清单补上审查器**：`npm run metrics:check` 与 `node scripts/check-metric-candidates.mjs`。`node --check` 的入口数**没有变** —— 它是 `scripts/` 下的检查器，不是入口。

### Changed

- **退出码三态**：`0` 全通过 / `1` 有驳回 / `2` 输入坏了。**参数错不是结论** —— 无参数调用走 exit 2，避免在 CI 里拿到一个静默的绿。
- **null 绝不当 0 用**：相关性与分母检验都先把任一列为 null 的样本成对剔除再算；某一列没有方差时相关系数返回「无定义」，不填 0。
- **本次普查结果：1008 个会话、767380 条记录、107264 次调用，6 个候选全部否决** —— 不是没找到，是找到的都过不了关：

| 候选 | 否决理由 |
| --- | --- |
| 基尼系数（本轮首选） | vs `toolEvenness` ρ = **−0.881**（重复轴）+ vs 调用总数 ρ = **+0.667**（分母污染） |
| 重复调用率 | 与基线已有指标同名，且同一取值占 68.4%、p90 = 0.028（等同常量） |
| 其余 4 个 | 覆盖过低或与已发布指标共线 |

  基尼系数另做了一次独立复算：`vs toolEvenness ρ = −0.8659`、`vs toolCalls ρ = +0.6662`、`vs records ρ = +0.7104` —— 与普查结论一致，**它不是新维度**。报告里明写「本轮没有找到对样本量稳健的新维度」，这是结论，不是失败。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node scripts/docs-check.mjs` → `RESULT=passed`，6 类全 PASS。
- 文档自检：`[1.39.0]` 段含 `### Added` / `### Changed` / `### Verified`；`docs/ARCHITECTURE.md` 含「分母也是变量」；`README.md` 提到 `check-metric-candidates`。
- 审查器自测：`node scripts/check-metric-candidates.mjs --self-test` → `6/6 通过`，exit 0；输出里「门槛覆盖：G1 G2 G3 G4 四道都各自拦下过用例」与「反例：2 条通过」为真。
- **本节只写文档，不跑测试**：`node --check` 入口数未变、`npm test` 组成未变，按并发纪律本节**没有跑 `npm test` 与 `test/` 下任何脚本**。

### 已知限制

- **G3 的 0.3 与 G4 的 15 个百分点是经验阈值，不是统计检验**：边界上的候选仍然需要人工判断。闸门给的是「这条值得看一眼」，不是「这条统计显著」。
- **审查器只审「输入给它的数字」，不负责采集**：如果采集口径本身已经错了（比如把事件数当成轮数），它看不出来 —— 上游错了，下游全绿也没有意义。
- **它拦不住「语义上无意义」的指标**：一个分布漂亮但什么都不说明的量可以全过四关。四道门槛管的是「能不能发布」，不是「值不值得发布」。

## [1.38.0] - 2026-12-11

侧栏拖窄就溢出 —— 这是 v1.27.0 没修完的那一半。那一版修的是「元素被裁掉」，这一版修的是「**降级规则压根没生效**」：会话行本应在窄宽度下隐藏趋势、均匀度、meta 与时间，可规则写在 `@media` 里 —— 它量的是**窗口**，而侧栏宽度是用户**拖**出来的。窗口 1680px 时把侧栏拖到 300px，那几条规则一条都不触发。

### Added

- **`.gt-sessions-list` 新增 `container-type: inline-size`**：把这个列表变成容器查询的参照系，宽度一变 `@container` 立刻重算。
- **新增三条 `@container` 降级档**：`620px` 隐藏工具密度趋势、`560px` 隐藏工具均匀度、`500px` 隐藏 meta 与时间。阈值按「最坏情况文案」量出来，不是猜的。
- **`test/logic.mjs` 新增 6 条静态 CSS 契约断言（294 → 300）**：`container-type` 存在、`@container` 存在且至少两档、同时覆盖 trend 与 evenness、**保留原 `@media`**、`.gt-session-title` 仍有 `min-width:0`。
- **`docs/ARCHITECTURE.md` 新增第 46 节「@media 量的是窗口，不是容器」**：四档实测、与第 36 节的关系、以及为什么参照系选错时检查工具必然沉默。

### Changed

- **降级判据从「视口」换成「容器」**：`@media` 的参照系与真正的约束不是同一个东西 —— 宽度由用户拖动决定时，`@media` 永远测不到它。**原两条 `@media` 保留**：窗口真的变窄时它们仍然成立，删掉等于丢掉另一半场景。
- **默认宽度下的渲染必须逐像素不变**：新增容器查询不能改变 756px 下的表现 —— 实测 8 个格子的 `x` / `width` / `right` 与改前一致，子元素宽度和 679 → 679。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node scripts/docs-check.mjs` → `RESULT=passed`，失败 0 条。
- 文档自检：`[1.38.0]` 段含 `### Added` / `### Changed` / `### Verified`；`docs/ARCHITECTURE.md` 含「@media 量的是窗口」。
- **本节只写文档，不跑测试**：四档溢出数（改前 16 / 24，改后 0）、21 个宽度细扫、阳性对照、回退验证与断言条数由实现方与 Lead 实测，本节如实转述；按并发纪律，本节**没有跑 `npm test` 与 `test/` 下任何脚本**。

### 已知限制

- **`container-type: inline-size` 会让该元素建立 containment**：这是容器查询的前提，但 containment 会改变内部布局的参与方式，可能有浏览器兼容差异 —— **只在 Chromium 实测**，其他内核未验证。
- **300px 档 `.gt-sessions` 仍有 19px 横向滚动**：那是**行外工具栏**造成的，改前就存在，不在本次范围。
- **三个降级阈值（620 / 560 / 500）是按「最坏情况文案」定的**：如果以后文案变长（比如加新指标），需要重新量，阈值不是常量。

## [1.37.0] - 2026-12-11

`toolCalls` 说「这个会话一共调用了多少次工具」，它答不了「这个会话越跑越密还是越跑越疏」。这一版加 `callDensityTrend`：把事件序列对半切，用后半程「每事件的工具调用数」除以前半程 —— **本仓库第一个「方向量」，此前所有已发布指标都是「水平量」**。两个会话可以有完全相同的 `toolCalls` 与 `records`，却一个在加速、一个在减速。全量普查 981 个真实会话：可算 **940 / 981 = 95.8%**，范围 0.391 ~ 6.000，与已发布指标的 max |ρ| **< 0.4**。

### Added

- **`/git-tree/sessions` 的 `sessions[]` 新增 `callDensityTrend`（`number | null`，2 位小数）**：口径 `(后半 tool/call 数 / 后半事件数) / (前半 tool/call 数 / 前半事件数)`，`half = floor(事件总数 / 2)`；`> 1` 后半更密（在加速）、`= 1` 前后一样、`< 1` 后半更疏（在减速）。`/stats` 的 `session` 是同一个投影，字段同步出现。
- **新增排序键 `sort=callDensityTrend`**：`null` 与其他被比较字段一致排末尾（`desc` / `asc` 都是）。排序键从 8 个变 **9 个**，Host 的 `SESSION_SORT_KEYS` 与客户端下拉框现在逐字一致。
- **面板会话行新增一格「加速 +100% / 减速 -67% / 前后均匀」**：`null` 时整格不渲染（不画 `0` 占位）；老 Host 没有这个键时行为与升级前逐字一致。下拉框里的名字是「工具密度趋势（方向）」，与「工具均匀度（分布）」用同一套括号写法区分维度。
- **`docs/APPS.md` 新增「`callDensityTrend`：会话在加速还是减速」一节**：公式与对半切口径、三类 `null`、与「水平量」的本质区别、面板显示规则与全量普查数字。
- **`docs/ARCHITECTURE.md` 新增第 45 节「方向量不是水平量」**：核心论点、p50 = 1.000 如何反过来约束 UI、为什么不发明快慢阈值。

### Changed

- **正好等于 1 不再显示成「加速 1.00」**：实测 p50 就是 1.000（一半左右的会话前后没变化），给「没有变化」贴方向词等于说明一个不存在的变化，所有行都是 1.00 附近又会让人以为指标坏了。改为一律写「前后均匀」、**不给数字**；偏离 1 才写方向 + 有符号百分比（`加速 +100%` / `减速 -67%`）。
- **边界一律 `null`，绝不伪造**：事件总数 < 20 → `null`；**前半程工具调用 0 次 → `null`**（分母为 0，比值无定义，**绝不填 `Infinity`**）；后半程 0 次是**可算的 0**，不是 `null`。**实现细节**：`Infinity` 经 JSON 序列化会变成 `null`，所以单看 HTTP 响应抓不到「填了 Infinity」这个错 —— 真正拦住它的是纯函数直测与排序断言。
- **补齐 v1.36.0 漏掉的一个入口**：上一版加了 `toolEvenness` 的显示，但**客户端排序下拉漏了它**（Host 的 `SESSION_SORT_KEYS` 有 8 个、客户端只有 7 个），等于「Host 做到了、UI 不给入口」—— 与 v1.19.0「UI 不承诺做不到的动作」是同一件事的两面。已补齐，两边都是 9 个且完全一致。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node scripts/docs-check.mjs` → `RESULT=passed`，6 类全 PASS。
- 公式自检（`node -e` 直接调 `callDensityTrendOf`）：40 条事件、前后各 10 次调用 → `1`；前后 5 / 15 次 → `3`；前 10 后 0 次 → `0`（可算的 0）；前 0 后 10 次 → `null`；19 条事件 → `null`。与本节写的公式与边界逐项一致。
- 文档自检：`[1.37.0]` 段含 `### Added` / `### Changed` / `### Verified`；`docs/ARCHITECTURE.md` 含「方向量不是水平量」；`docs/APPS.md` 含 `callDensityTrend`。
- **本节只写文档，不跑测试**：断言条数（host 291 ok / client 294 / fresh 31）、回退验证（Host 把「前半 0 次 → `null`」改成 `Infinity` → 2 条红；客户端把「1 → 前后均匀」改回「加速 +0%」→ 2 条红）由实现方与 Lead 实测，本节如实转述；按并发纪律，本节**没有跑 `npm test` 与 `test/` 下任何脚本**。

### 已知限制

- **「对半切」是一种粗糙的聚合**：一个会话若在中段剧烈变化、首尾相同，这个指标会看不出来（两半密度一样就报 1.000）。它只分前后，不分阶段。
- **2 位小数、范围跨 0.39 ~ 6.0**：极端值（> 5）在界面上会被百分比放大成 `+500%`，读起来夸张但准确 —— 百分比说的是「相对前半程偏离多少」，不是「总分」。
- **它只描述「密度变密还是变疏」，不说明原因**：可能是任务变简单（开始收尾查漏），也可能是模型开始偷懒。指标只给方向，归因要靠人看树。

## [1.36.0] - 2026-12-11

工具调用有多频繁，`toolCalls` 已经回答了；**「这些调用摊得平不平」此前没人回答**。这一版加 `toolEvenness`：把每个工具名的调用次数当成一个分布算香农熵，再除以 `log2(唯一工具名数)`。**除法的意义**：原始熵会随「有几种工具」一起长，不除就只是在排「工具种类多不多」；除掉之后只剩形状 —— `1.0` 完全均摊、`0.44` 明显偏科。全量普查 976 个真实会话：可算 74%，取值 660 种，与 `uniqueToolNames` 的 ρ 只有 **−0.0175** —— 「用了几种工具」和「用得平不平」是两条不同的轴。

### Added

- **`/git-tree/sessions` 的 `sessions[]` 新增 `toolEvenness`（`number | null`，0–1 的 1 位小数）**：口径 `H / log2(唯一工具名数)`，`H = -Σ(p_i · log2 p_i)`；`null` 条件为「工具调用 0 次」「唯一工具名 < 2」「算不出来」，**绝不填 0**。`/stats` 的 `session` 是同一个投影，字段同步出现。
- **新增排序键 `sort=toolEvenness`**：`null` 与其他被比较字段一致排末尾（`desc` / `asc` 都是）。
- **面板会话行新增一格「工具均匀 0.44」**：`null` 时整格不渲染（不画 `0` 占位）；显示最多 2 位小数、**不补零**；老 Host 没有这个键时行为与升级前逐字一致。
- **`docs/APPS.md` 新增「`toolEvenness`：工具用得平不平」一节**：公式、1 位小数与三类 `null`、排序与面板规则，并用对照表说清它与 `toolCalls` / `uniqueToolNames` / `toolDiversity` 的区别（后两个只是普查对照组，不是本路由字段）。
- **`docs/ARCHITECTURE.md` 新增第 44 节「旧结论经得起更大样本，才值得信」**：第 33 节的 43 会话结论用全量 949 个可算会话复算（ρ 0.958 → 0.9763，一致）、中间 0.172 异常值的来历，以及为什么这比「被推翻」更有价值。

### Changed

- **新维度是「均匀度」而不是「熵」**：原始熵随唯一工具名数一起长，与「工具种类数」天然混淆；归一化之后统计量只描述分布形状。与已发布指标的最大 |ρ| 为 0.5305（`toolDiversity`），低于第 33 节定的 0.8 冗余线，不算重复维度。
- **它是描述性指标，不是评分**：偏科不判好坏，文案里不出现价值判断。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node scripts/docs-check.mjs` → `RESULT=passed`，6 类全 PASS。
- 文档自检：`[1.36.0]` 段含 `### Added` / `### Changed` / `### Verified` 三个小节；`docs/ARCHITECTURE.md` 含「旧结论经得起更大样本」；`docs/APPS.md` 含 `toolEvenness`。
- **本节只写不测**：断言条数、普查数字与端到端验证由实现方与 Lead 实测，本节如实转述；按并发纪律，本节**没有跑 `npm test` 与 `test/` 下任何脚本**。

### 已知限制

- **覆盖率只有 74%**：1 种工具或 0 次调用的会话是 `null`。那 26% 不是「均匀度低」，而是「这个问题不适用」。
- **只有 1 位小数**（0.1 ~ 0.9 只有 9 档）：真实值连续，1 位小数会制造大量并列，不要把并列误读成分布本身。
- **它是描述性指标，不判好坏**：偏科不一定是坏事（用 3 个工具深挖 vs 用 20 个工具乱试）。

## [1.35.0] - 2026-12-11

`/git-tree/health` 是诊断端点：用户面板空白时，第一件事就是查它。冷缓存（DSH 刚重启）时它回 `sessions: { scanned: 0, total: 0, partial: false }`，而同一时刻 `/git-tree/sessions` 如实报出 972 个会话 —— `total: 0` 的真实含义是「不知道」，读起来却是「一个会话都没有」。**它把「缓存还没预热」伪装成「没有数据」，把人引去查一个不存在的问题。** 这是本仓库第 4 次修同一类错误（`burn` v1.5.1 / `pressure` v1.11.0 / `callsPerTurn` v1.22.0 之后）：**算不出来就给 `null`，绝不伪造 `0`。**

### Added

- **`/git-tree/health` 的 `sessions` 新增 `cached`（布尔）**：`true` 表示这次响应读到的是上一次扫盘的缓存摘要；`false` 表示还没扫过盘，此时 `scanned` / `total` / `partial` **三个都是 `null`**。消费者不用再靠 `total === null` 去猜。
- **`test/apps-host.mjs` 新增断言覆盖这条区分**：冷缓存 → 三个统计量全为 `null` 且 `cached: false`；连着再调一次 `/health` 仍是 `cached: false`（health 确实不扫盘）；**空会话根先扫一次盘、再查 health → `total: 0` + `cached: true`** —— 「真的 0」与「未知」必须能分开，修法没有把「确实是 0」连坐成 `null`。

### Changed

- **冷缓存不再伪造 0**：`sessionsCacheSummary()` 无缓存时返回 `{ scanned: null, total: null, partial: null, cached: false }`；有缓存时返回 `{ scanned: value.sessions.length, total: value.total, partial: value.partial, cached: true }`。
- **`/health` 仍然绝不扫盘**：它只读 `/git-tree/sessions` 留下的缓存（30 秒 TTL），扫盘仍只由 `/sessions` 发起 —— 扫一次要解压几百个会话，诊断端点必须轻量。这条约束没有为了「让 `/health` 自证有数据」而让步。
- **`docs/APPS.md` 改准**：`sessions` 形状补 `cached`，并删掉「没扫过就是 `0 / 0 / false`」那一句 —— 原文把错误行为写成了契约。**文档记录了一个错误行为，不等于它是对的**；这一版连同文档一起改。
- **不新增路由、不改隐私清单**：仍是七条路由，`cached` 是既有诊断路由上的新字段。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node scripts/docs-check.mjs` → `RESULT=passed`，6 类全 PASS。
- 文档自检：`[1.35.0]` 段含 `### Added` / `### Changed` / `### Verified` 三个小节；`docs/APPS.md` 含 `cached`，且不再含 `0 / 0 / false`。
- **本节只写不测**：`test/apps-host.mjs` 的断言条数、`269 ok` 与「改回 `0` 会红」由实现方与 Lead 实测，本节如实转述；按并发纪律，本节**没有跑 `npm test` 与 `test/` 下任何脚本**。

### 已知限制

- **这是一次破坏性的字段变化**：冷缓存时 `sessions.total` 从 `0` 变成 `null`。若有外部脚本靠 `total === 0` 判断「没有会话」，需要改成 `total === 0 && cached === true`（或显式判 `null`）—— 旧判断在冷缓存下会把「未知」当成「空」。
- **活 Host 未重启**：当前运行的实例仍是旧代码，`cached` 字段要重启 DSH 之后才会出现在 `/health` 响应里；刷新页面解决不了。
- **`cached` 只表示「有没有扫过」，不表示「扫得新不新」**：缓存有 30 秒 TTL，`cached: true` 不代表数据是此刻的。

## [1.34.0] - 2026-12-11

上一轮把「全新安装」手工验了一遍：没有会话根、没有 `apps.json` 时五条路由都给出诚实答案；另一个干净 clone 上 `npm test` exit 0（271 条断言全过）、`PII clean`（37 文件 0 命中）、`test/install.mjs` 通过、没有 `apps.json` 被提交。**这一轮普查没有发现缺陷 —— 本版没有修 bug。** 问题不在代码，在证据的寿命：那次全绿只活在一次会话里，`ENOENT` 分支哪天被并回 `missing`，全新用户又会看到「1 个会话目录读不到」，而不会有任何东西变红。这一版把这份契约固化成 `test/fresh.mjs`（31 条断言，已接进 `npm test`），推理记进架构第 43 节。

### Added

- **`test/fresh.mjs`（31 条断言，零依赖）**：把 Host 半边（`index.js` / `client.js` / `package.json` / `apps.example.json`）复制进 `mkdtempSync` 沙箱、**故意不拷 `apps.json`**，假 `ctx` 抓出 handler 直接喂请求，`finally` 里整棵删掉。它不读本机真实会话目录，所以 CI 上也能跑。
- **覆盖四种目录状态**：会话根不存在 → `total=0` / `missing=0` / `rootAbsent=true`；会话根是普通文件（`ENOTDIR`）→ `missing=1` / `rootAbsent=false`（真的读不到）；会话根存在但为空 → 两条都不点亮；`apps.json` 缺失 → `source=example` 且 `apps.length>0`（工具条不是空的）。
- **覆盖「本机细节不出 Host」**：示例配置的响应里没有盘符 / 用户目录路径，也没有 `target` / `cwd` / `args`。
- **覆盖路由底线**：`/health` 的 `ok` / `source` / `stale` / `clientStale` 形状正确；五条路由逐个调用，状态只许 200 或 404，**不许 500、不许抛**；`stats` / `history` 对不存在的 id 是 404，不是空 200。
- **`package.json` 新增 `test:fresh` 脚本**，并把 `node test/fresh.mjs` 接进 `npm test` 链（排在 `test/install.mjs` 之后、`docs-check` 之前）。
- **`docs/ARCHITECTURE.md` 新增第 43 节「一次性的验证不是验证」**：那次手工全绿的证据、为什么它不算数、固化的成本与覆盖面边界，以及可复用判断「手工验证过一遍，等于没验证过」。

### Changed

- **`npm test` 的测试文件从四个变成五个**：多出 `test/fresh.mjs`。README 的测试清单、「四套测试」的数量描述、可单跑的 `npm run test:*` 与目录树同步更新（`docs-check` 第 3 类会逐条核对这类数量，v1.28.0 被抓过一次）。
- **README「已知限制」改口径**：`apps.json` 缺失的回退分支原来写「只在 `test/apps-host.mjs` 里用假 ctx 验证」，现在如实写「由假 ctx 与临时目录沙箱共同覆盖，仍**不是**真机端到端回归」。
- **不动运行代码**：本版 `index.js` 与 `client.js` 逐字未改，只加测试与文档；路由仍是七条，隐私清单无需改动。
- **本版没有修复任何缺陷**：没有找到 bug 就写「没有找到」，不编一个「修复」来填小节。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node scripts/docs-check.mjs` → `RESULT=passed`，6 类全 PASS、失败 0 条 / 警告 0 条。
- 文档自检：`[1.34.0]` 段含 `### Added` / `### Changed` / `### Verified` 三个小节；`docs/ARCHITECTURE.md` 含「一次性的验证不是验证」；`README.md` 含 `test/fresh.mjs`。
- **本节只写不测**：`test/fresh.mjs` 的 31 条断言与「改坏 `ENOENT` 分支会红」由实现方与 Lead 实测，本节如实转述；按并发纪律，本节**没有跑 `npm test` 与 `test/` 下任何脚本**。

### 已知限制

- **`EACCES` / `EPERM`（无权限）仍没有自动化覆盖**：Windows 上造无权限目录要改 ACL，风险大于收益；只覆盖 `ENOENT` / `ENOTDIR` / 空目录三档。
- **`test/fresh.mjs` 测的是磁盘上的代码**：它把 Host 文件复制进临时目录再 `import`，所以验的是「仓库里的这一份」，不是「当前 DSH 进程加载的那一份」—— 改了 `index.js` 不重启，这个测试照样会绿。
- **不覆盖浏览器端**：只测 Host 路由；面板渲染、空列表文案、刷新提示都没有自动化覆盖。

## [1.33.0] - 2026-12-11

全新用户（会话根目录**根本不存在**）第一次打开会话面板，看到的是「1 个会话目录读不到（不是 0 个会话）」。这句在暗示「你有会话但读不到」，实际是「目录还没建」—— 刚装插件、还没跑过对话的人被引去查一个不存在的权限问题。这是 v1.21.0「空白需要被解释」的反面：**错误的解释比不解释更糟**，推理记进架构第 42 节。

### Added

- **`/git-tree/sessions` 新增 `rootAbsent`（布尔）**：为 `true` 表示**会话根目录还不存在**（列目录报 `ENOENT`），是正常初始状态，不是故障。其余错误（`ENOTDIR` / `EACCES` / `EPERM`）照旧记进 `missing` 计数。
- **客户端新增纯函数 `sessionsEmptyNotice(info, lang)`**：空列表该说哪句话的唯一判据，按 **`rootAbsent` > `missing` > 空** 的优先级出话，中英各一套。`rootAbsent === true` → 「还没有会话记录。在这里跑一次对话就会出现。」；`missing > 0` → 「n 个会话目录读不到（不是 0 个会话）」；其余 → 「没有会话」。
- **`docs/ARCHITECTURE.md` 新增第 42 节「错误的解释比不解释更糟」**：四种目录状态与 `err.code` 的对照表、与第 31 节「空白需要被解释」的镜像关系、为什么「不存在」与「读不到」必须分开，以及可复用判断「错误处理的第一件事是分清正常的不存在与异常的读不到」。

### Changed

- **`ENOENT` 不再算进 `missing`**：`listSessionDirs` 把「会话根不存在」单独记成 `rootAbsent: true` + `missing: 0`；目录存在但为空两条都不点亮（`missing: 0` + `rootAbsent: false`）；`ENOTDIR` 与无权限仍报 `missing`。
- **`/sessions` 透传 `rootAbsent`**：强制成布尔（`value.rootAbsent === true`），不把 `undefined` 漏给客户端；扫盘本身抛错的兜底分支显式给 `rootAbsent: false` —— 不借这个键掩盖真错误。
- **客户端按优先级出话**：老 Host 的响应里没有 `rootAbsent` 键 → 只走 `missing` / 空两条分支，文案与升级前逐字一致；坏形状（字符串 `"true"`、数字 `1`）不当真，只认布尔 `true`；`rootAbsent` 与 `missing` 同时为真时以 `rootAbsent` 为准。
- **`docs/APPS.md` 更新 `/git-tree/sessions`**：响应形状补 `rootAbsent`，新增一节写清它和 `missing` 讲的是两件事、各自被哪种 errno 点亮，以及老 Host 缺键按 `false` 处理。
- **不新增路由、不动隐私清单**：仍是七条路由，`rootAbsent` 是既有诊断路由上的新字段。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node scripts/docs-check.mjs` → `RESULT=passed`，6 类全 PASS、失败 0 条 / 警告 0 条。
- 文档自检：`[1.33.0]` 段含 `### Added` / `### Changed` / `### Verified` 三个小节；`docs/ARCHITECTURE.md` 含「错误的解释比不解释更糟」；`docs/APPS.md` 含 `rootAbsent`。
- **本节只写不测**：代码语义、断言与端到端验证由实现方与 Lead 实测，本节只如实转述，**没有跑 `npm test` 与 `test/` 下任何脚本**（并发纪律），也**没有**在真的删掉会话目录的 DSH 实例上重验首屏文案。

### 已知限制

- **`EACCES` / `EPERM` 没有实测**：只按 errno 白名单逻辑处理（非 `ENOENT` 一律记 `missing`）。在 Windows 上造无权限目录要改 ACL，风险大于收益，没有做。
- **只在单测与 Node 端到端模拟里验过**：没有在「真的删掉会话目录的 DSH 实例」上验过首屏文案，实机表现以 Lead 的复验为准。
- **`rootAbsent` 只在进入面板时判断**：目录后来被创建也不会自动刷新，要手动点刷新才从「没有会话」变成有清单。

## [1.32.0] - 2026-12-11

`/git-tree/health` 的 `stale` 一直在喊一个用不上的动作：v1.30.0 → v1.31.0 两次升号只改了 `client.js`（浏览器半边）与文档，`index.js` 逐字未变（`git diff --numstat` 是 0 行），而 `stale` 当时只比 `package.json` 的版本号，于是面板请用户「重启 DSH」。用户照做，重启完什么都没变 —— 新功能其实刷新一下页面就在。这一版把「需不需要重启」改成比**代码指纹**，并新增 `clientStale` 把「刷新就够」这半边单独说出来。这条规矩与 v1.19.0「UI 不承诺做不到的动作」互为镜像（一个要求了不存在的动作，一个要求了没必要的动作），推理记进架构第 41 节。

### Added

- **`/git-tree/health` 新增 `clientStale`（布尔）**：`client.js` 内容的 sha256 与进程加载时那份不同时为 `true`，含义是「浏览器代码变了，**刷新页面**就能用上」，不需要重启。指纹算不出来时回退到旧版本号比较，不报 `false`。
- **导出纯函数 `staleFromHashes(loadedHash, diskHash, versionStale)`**：两侧指纹都是字符串时只比指纹；任一侧为 `null`（文件被删 / 读不到 / 不是普通文件）→ 回退 `versionStale`。宿主与自测走同一条判定路径。
- **面板把两种「已更新」分开说**：`stale: true` → 「需要重启 DSH 才能用上」；`stale: false` + `clientStale: true` → 「刷新页面即可用上」；两者都 `false` → 什么都不显示。老 Host 的响应里没有 `clientStale` 键 → 只看 `stale`，文案与行为与升级前一致。
- **`docs/ARCHITECTURE.md` 新增第 41 节「假警报也是一种谎」**：v1.28.0–v1.31.0 哪两版只改了浏览器半边的实测表、与第 28 节的镜像关系、版本号为什么不是代码的代理，以及可复用判断「任何『请做 X』的提示，都要能回答『做了 X 到底改变了什么』」。

### Changed

- **`stale` 的语义收窄到 Host 代码**：不再比版本号，改比 `index.js` 内容的 sha256（import 时算一次，请求时现读磁盘再算一次）。版本号不同但 Host 代码逐字相同时它是 `false`；只改注释也会让它变 `true`（刻意的保守，见已知限制）。
- **`docs/APPS.md` 更新 `/git-tree/health`**：响应形状补 `clientStale`，写清 `stale` = 重启才生效 / `clientStale` = 刷新就生效是两件事、为什么必须比代码而不是版本号，以及指纹算不出时回退到版本号而不是报 `false`。
- **提示的关闭键带上动作类型**：从「前缀 + 版本号」改成「前缀 + `restart` / `refresh` + 版本号」——在「刷新即可」上点过「知道了」，不会连带静音同一版本号下的「需要重启」；读取时仍认旧格式键，升级前点掉过的用户不会被重新打扰。
- **两个验证脚本的 `stale` 断言改成只断「不会假的关系」**：`scripts/verify-live.mjs` 与 `scripts/verify-history-real.mjs` 都不再用「`repoVersion !== version`」推期望值（新语义下版本号不同而代码相同是正常的，旧断言会假红），改为断「版本号相同时 `stale` 不得为 `true`」「有 `clientStale` 时它必须是布尔」；`verify-live.mjs` 遇到老 Host（响应里没有该键）仍按旧口径断，向后兼容。
- **不新增路由、不动隐私清单**：仍是七条路由，`clientStale` 是既有诊断路由上的新字段。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node scripts/docs-check.mjs` → `RESULT=passed`，6 类全 PASS、失败 0 条 / 警告 0 条（它审计 README 与 `docs/*.md` 共 7 个文件，**不含本文件**）。
- 文档自检：`[1.32.0]` 段含 `### Added` / `### Changed` / `### Verified` 三个小节；`docs/ARCHITECTURE.md` 含「假警报也是一种谎」；`docs/APPS.md` 含 `clientStale`。
- 实测 hash 开销（本机，本节自己跑的 `node -e`）：`index.js` 93043 字节 + `client.js` 402293 字节，两次 `readFileSync` + sha256 合计约 0.5 ms（冷读一次 1.25 ms）。
- **本节只写不测**：代码语义、三分支与向后兼容由实现方与 Lead 实测/断言，本节只如实转述，**没有重跑** `npm test` 与 `test/` 下任何脚本（并发纪律），也**没有重启 DSH**。

### 已知限制

- **活 Host 未重启**：当前运行的实例仍是旧代码，`/health` 响应里还没有 `clientStale`；这两个字段要重启 DSH 之后才出现（本次没重启）。
- **每次 `/health` 多读两份文件算 hash**：约 91 KB 的 `index.js` + 约 393 KB 的 `client.js`，实测合计 0.5 ms 量级。`/health` 是人工排查用的低频诊断路由，为它加缓存与失效逻辑不值当。
- **hash 只判断「文件变了」，不能判断「变化影响哪条路由」**：改一行注释也会让 `stale` 变 `true`。这是刻意的保守 —— **宁可多提示一次重启，也不漏提示**。

## [1.31.0] - 2026-12-11

v1.30.0 补上「只读预览任意会话的事件树」，但预览的树永远卡在**最近 500 条**：横幅写着「只加载了最近的 500 条记录（更早的没取）」，而两个能往回翻的按钮（「加载更早的事件」「从磁盘加载完整历史」）在预览时都被隐藏（它们作用于当前会话）。于是 3156 条记录的会话，预览能看到的就是最后 500 条，更早的永远看不到。这一版把翻页接上，并把「为什么实现方自己验过、还是漏了」记进架构第 40 节。

### Added

- **预览态「加载更早的事件」**：点一次就带 `before=<游标>&limit=500` 再请求一页 `GET /git-tree/history`，结果并进**同一棵** `buildRelayTree`，不新开第二棵树，一次点击只翻一页。入口在预览横幅里，用**被预览会话的** `sessionId`；只在「预览成功 + 有节点 + 被截断或还有更早的 + 既没失败也没到底」时出现。
- **预览翻页状态自带 `sid`**：形状 `{ sid, nodes, next, more, loading, dead, reason }`。并树、横幅计数、按钮可见性三处读取都先过 `previewPageOf(page, sid)`，`sid` 对不上就当没有 —— 换预览 / 退出预览后即使某次渲染漏清，上一个会话的节点也进不了下一个会话的树。
- **纯函数 `mergePreviewPage`**：不同 `sid` 的旧节点一律丢弃（不 append、不保留）；`more` 只在 `hasMore` 严格为 `true` **且**拿到 `nextBefore` 时才为 `true`；节点按 `seq` 升序合并、`seq` 冲突时先来的赢，没有 `seq` 的放最前。
- **横幅如实报数**：没翻过「只加载了最近的 N 条记录（更早的没取）」；翻过但没到底「已加载 N 条记录（从早到晚）· 还有更早的没取」；到底「已加载全部 N 条记录 · 更早的没有了」；请求失败「加载更早的记录失败：HTTP 404」。失败 / 降级同时把按钮收起，不挂一个点了没反应的按钮。
- **`docs/ARCHITECTURE.md` 新增第 40 节「第三方核实的是行为，本人核实的是意图」**：双份互斥证据（已发布版里 `preview-load-earlier` 命中 0 次 vs 工作树里 417 → 827 → 1200）、为什么自写自验会照着脑子里的路径走、只读 worker 为什么测的是行为，以及那条可复用判断 —— 至少要有一份证据，是在写代码的人不参与的情况下取得的。

### Changed

- **预览不再「只能看最近 500 条」**：v1.30.0 把两个当前会话专用按钮（「加载更早的事件」「从磁盘加载完整历史」）在预览时整条藏掉，理由成立（它们的对象是 `props.sessionId`），但顺带把「往回翻」这条路也藏没了。现在预览有自己的翻页入口，那两个旧按钮仍然隐藏。
- **翻页失败时保留已读到的部分**：只把终态记进 `dead` / `reason` 让按钮收起，已加载的页一条不丢 —— 不为最后一页失败把前面几页清空。
- **「Host 说还有、这一页却没涨行」判为翻不动**：置终态并说明「这一页没有更早的记录了（已经到底）」，不让人对着一个死按钮反复点。
- **`docs/APPS.md` 补 `/git-tree/history` 的翻页语义**：`before` 是「严格早于」、游标由 Host 算、拿不到 `nextBefore` 就不该再翻；以及「`/history` 无状态，隔离是客户端职责」。
- **不新增路由、不动 Host**：预览翻页复用已有的 `GET /git-tree/history`，路由总数仍是七条，隐私清单无需改动。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node scripts/docs-check.mjs` → `RESULT=passed`，6 类全 PASS、失败 0 条 / 警告 0 条。
- 文档自检：`CHANGELOG.md` 的 `[1.31.0]` 段含 `### Added` / `### Changed` / `### Verified` 三个小节；`docs/ARCHITECTURE.md` 含「第三方核实的是行为」；`docs/APPS.md` 含「预览怎么往回翻」。
- **本节只写不测**：下面的浏览器数字与回退实验由实现方与 Lead 实测，本节只如实转述，**没有重跑浏览器**；本节也没有跑 `npm test` 与 `test/` 下的任何脚本（并发纪律）。真浏览器：预览一个旧会话 `.gt-row` 418 → 826，横幅从「只加载了最近的 500 条记录（更早的没取）」变成「已加载 1000 条记录（从早到晚）· 还有更早的没取」，诊断里的 `previewPaged` 从 0 变 500；换预览第二个会话 → `previewPaged` 回到 0、横幅回到「只加载了最近…」（隔离成立）；把 `before=` 的请求拦成 404 → 横幅「加载更早的记录失败：HTTP 404」、按钮消失、行数不涨。
- **回退验证（去掉 `sid` 隔离就红）**：实现方 `FAIL extras 255/256`，Lead 独立重做 252 / 253 / 256 三条变红，分别是「B 的翻页状态里出现了 A 的节点」「别的会话的翻页状态污染了横幅」「别的会话的 nextBefore 不许拿来用」。
- **Host 侧本来就能翻，这一版没动 Host**：对他人会话实测 `?limit=100` 就返回 `nextBefore` 与 `hasMore: true`，带上 `before=<nextBefore>` 再请求仍返回 100 条、游标继续前移 —— 缺的只是客户端没接上。

### 已知限制

- **预览每页 500 条，翻到底要多次点击**：3156 条记录的会话要约 6 次。一次点击只翻一页，没做「一次翻到底」—— 那会把解压预算与 DOM 一起打满。
- **显示上限默认仍是 1200 行**：翻出来的更早事件超出上限时折叠成「已折叠更早的 N 个事件」，翻页不等于全量可见。已加载条数超过 2000 才按 `historyBudget` 抬到 2400 / 3000 行，**抬档这次没在浏览器里验**。
- **没有测过连续翻 30+ 页到真实开头的极端情况**：真实会话最深只翻了两页；「到底」与「翻不动」那两条文案由纯函数断言覆盖，**不是浏览器实测**。

## [1.30.0] - 2026-12-11

插件叫「事件树」，可树的预览一直只限当前会话：会话总览列着 941 个会话，点一行只是选中 + 显示派发统计，**看不到那个会话的树** —— 941 个里只有 1 个能看。这一版补上只读预览，同时把「一条正确的注释如何顺带否掉一个能做的功能」记进架构第 39 节。

### Added

- **「看树」：只读预览任意会话的事件树**。在会话总览里选中一行后，列表下方出现「看树」（放在列表外，所以点行仍然是「选中 + 派发统计」，行为与改动前完全一致；当前会话不显示这个按钮 —— 它本来就在看实时树）。点一次只发一次 `GET /git-tree/history?sessionId=<目标>&limit=500`，结果喂给**同一个** `buildRelayTree`，没有第二棵树；顶部横幅「正在预览 `<短码>` 的事件树」+「返回当前会话」按钮，退出只清预览、不写盘、不切会话。
- **预览的降级路径逐条如实说明**：Host 返回 404 / 老 Host 没有这条路由 → 「Host 里找不到这个会话（可能已被删除，或在别的工作区）」；本机 Node 解不动 zstd → 「本机 Node 解不动 zstd，读不了磁盘历史」；环境没有 `fetch` → 「这个环境不能请求本机历史（没有 fetch）」；历史被压缩修剪光 → 「这个会话的历史已被压缩修剪掉，读不到事件」。**没有一条落回「开始一次对话后…」那句假话**（空列表不是「还没开始用」，是「读不到」）。
- **预览期间隐藏两个只对当前会话有意义的按钮**（「加载更早的事件」「从磁盘加载完整历史」）：它们作用的对象是 `props.sessionId`，挂在别人的树上是点错会话的陷阱 —— 宁可不给，也不给一个会给出错误结果的按钮。
- **`docs/ARCHITECTURE.md` 新增第 39 节「做不到 A 不等于做不到 A 或 B」**：`openSessionRow` 注释原文、被混为一谈的两个动作、为什么每一条论据都为真却导出了错误结论，以及那条可复用判断 —— 写下「做不到」之前先把它拆成具体动作。

### Changed

- **README 更正一处过时说法**：原文写「事件树永远只画当前会话」，现在能只读预览别的会话，这句不再准确；改成分清两件事 —— **不能切换会话**（DSH 没有接口，平台限制）与**能只读看另一个会话的树**（这一版补的）。「点一行能切过去」那条 v1.20.0 的历史更正说明保留，不删证据。
- **泳道标签在预览时退回 `callId`**：`catalog` 属于当前会话的运行时状态，预览拿不到。**没有为了标签好看去伪造 catalog** —— 泳道本身是从 `nodes` 里的派发调用推出来的，`catalogList[k] || null` 只影响标签文字，泳道数量与分叉/合流关系不受影响。
- **不新增路由**：预览复用已有的 `GET /git-tree/history`（它本来就接受 `sessionId`），路由总数仍是七条，隐私清单无需改动。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node scripts/docs-check.mjs` → `RESULT=passed`，6 类全 PASS、失败 0 条 / 警告 0 条。
- 文档自检：`CHANGELOG.md` 的 `[1.30.0]` 段含 `### Added` / `### Changed` / `### Verified` 三个小节；`docs/ARCHITECTURE.md` 含「做不到 A 不等于做不到 A 或 B」；`README.md` 含「预览」与「看树」。
- **本节只写不测**：下面这组真浏览器数字由实现方实测（点本机 200 行会话列表里的一个真实旧会话），本节只如实转述，**没有重跑浏览器**；本节也没有跑 `npm test` 与 `test/` 下的任何脚本（并发纪律）。实测：横幅出现「正在预览 `15982d7c` 的事件树」；树 `.gt-row` 从 0 行到 **415** 行；只发 **1 次** `/history`，且请求里的 `sessionId` 是目标会话；点「返回当前会话」后横幅消失、行数回到基线。

### 已知限制

- **只是预览，不是切换会话**：DSH 仍然没有切会话的接口 —— 看完别人的树要回到自己的工作会话，只能自己手动切回去。预览不做任何会话状态变更，也不写盘。
- **预览时泳道标签用 `callId`**：没有 `catalog`，所以标签不是可读的子 Agent 名字；泳道数量、分叉与合流结构不受影响（都从 `nodes` 推出来，不依赖 catalog）。
- **预览只拉最近 500 条**（`PREVIEW_PAGE_LIMIT`，与「从磁盘加载完整历史」同一页大小）：被截断时横幅写明「只加载了最近的 N 条记录（更早的没取）」。更早的本来可以靠「从磁盘加载」，但那个按钮在预览时被隐藏（它作用于当前会话），所以预览看到的是**窗口内**的树，不是全量 —— 这一条没有更好的解法之前如实写出来。

## [1.29.0] - 2026-12-11

活实例上量到一个缺陷：`total=941`、界面写着「显示 200 / 共 941 个」，而一次请求只拿得到 200 条（`limit` 上限），另外 **741 个（79%）在界面上翻不到**。文案暗示「还有更多、你能翻到」，实际翻不到 —— 这是 v1.19.0 立过的规矩（**UI 不承诺做不到的动作**）的又一次违反。这一版补上翻页，并第一次把事件树的渲染耗时量出来。

### Added

- **`GET /git-tree/sessions` 支持 `offset` 翻页**：新查询参数 `offset`（夹在 0–100000；缺省 / 空串 / 负数 / 非数字一律当 0，不报 400），与 `sort` / `order` / `limit` / `q` 同一套宽容策略；超出清单长度返回空数组，仍 200。
- **新响应字段 `hasMore`**：口径是 `offset + 本页实发条数 < 过滤排序后的总数` —— 用**实发条数**而不是 `limit`，否则最后一页不足 `limit` 时会把「没有下一页」谎报成「还有」。扫盘失败的空清单回 `hasMore: false`。
- **会话列表底部「加载更早的会话」**：只在 `hasMore === true` 时出现；点一次带 `offset` = 已加载条数请求一页，按 `id` 去重后追加；Host 说还有但这一页没涨行时按钮收起并写明原因。`offset` 为 0 时不写进 URL，首页请求与改动前逐字相同 —— 老 Host（没有 `hasMore` 键）行为完全不变。
- **`docs/ARCHITECTURE.md` 新增第 38 节「快是因为画得少」**：事件树渲染首次实测的六个数字、行数硬上限（`MAX_ROWS`=1200，重会话 `HEAVY_MAX_ROWS`=600）、两次渲染不重新请求，以及那条可复用判断 —— 报性能要说清输入多少、画出多少、花多久。

### Changed

- **`sessionsMissing` 文案改准**：旧文案「{n} 个会话的统计没解出来（不是 0）」是错的 —— Host 的 `missing` 来自 `listSessionDirs`，指**列目录时读不到的项**（读不到根算 1 项）；「统计没解出来」是另一件事，走 `partial` + 统计字段 `null`。两个不同的东西被写成了一条文案，现在改为「{n} 个会话目录读不到（不是 0 个会话）」，英文同步改口。
- **补一条预算说明**：有未统计行时界面写明「统计只覆盖最近 N 个会话（解压预算有限）；更早的会话统计是 null，不是 0」—— 不解释的话，用户会把 `null` 读成 0，或以为功能坏了。
- **`docs/APPS.md` 补 `offset` / `hasMore` 与两者的区分**：`truncated` 讲「不是所有会话都有统计」，`hasMore` 讲「这页之后还有没有行」；**翻页不改变 `truncated` 的事实**，那 741 个会话翻出来之后统计字段仍是 `null`。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node scripts/docs-check.mjs` → `RESULT=passed`，6 类全 PASS、失败 0 条。
- 文档自检：`CHANGELOG.md` 的 `[1.29.0]` 段含 `### Added` / `### Changed` / `### Verified` 三个小节；`docs/ARCHITECTURE.md` 含「快是因为画得少」；`docs/APPS.md` 含 `offset` 与 `hasMore`。
- **本节只写不测**：941 / 741 / 2000 节点 / 128 ms / 248 ms / 1200 行这些数字由实现方在运行实例上实测，本节只如实转述；本节没有跑 `npm test` 与 `test/` 下的任何脚本（并发纪律）。

### 已知限制

- **活 Host 未重启**：`offset` / `hasMore` 在当前运行的实例里还没生效（插件是软链安装，Host 侧改动要重启 DSH），所以现在面板上还看不到「加载更早的会话」。
- **翻页出来的会话仍然没有统计**：第 201 个之后的会话 `records` / `compactions` / `burn` 都是 `null`，**这是刻意的** —— 不为它们扩大解压扫描预算。翻页解决的是「看得见」，不是「有数字」。
- **事件树「数事件」的口径没在真实载荷上验到**：两份载荷都**没有形成折叠 run**（折叠要求连续 ≥3 个 `read` / `grep` / `glob`，而这两个会话窗口里全是 `run_code` / `ops_bash`）。没有折叠时两种口径本来就同值，所以这次探测**无法区分**改过的计数口径是否真的生效。
- **降档档位没有触发**：`HEAVY_NODES`=2500 → 600 行的降档**没测到**（这次注入 2000 个节点没到阈值），它是否真的生效仍未实测。

## [1.28.0] - 2026-12-11

上一版 release notes 里留了一句自我批评：「真正的兜底是那条几何断言，还没写进 CI。」这一版就是把它做出来：一条能进 CI 的静态检查、一次人工几何体检，以及体检过程中发现并修掉的**检查工具自己的谎**。

### Added

- **`scripts/lint-css-geometry.mjs`：CSS 几何静态检查（不需要浏览器，可进 CI）**。判据：一条 CSS 规则若 `flex-grow > 0`、且没有 `overflow`（`auto` / `hidden` / `scroll`）、且没有 `min-width:0`，则报**警告**；带 `overflow` 不报，因为按规范滚动容器的自动最小尺寸是 0。输出策略：警告不阻断（exit 0），`--strict` 下警告算失败（exit 1），脚本自身出错 exit 2。`--self-test` 用 9 条断言（2 条提取 + 7 条规则样例，含模拟修复前的 `.gt-sessions`）验证检查器本身；`--file <path>` 可检查别的文件。
- **`docs/ARCHITECTURE.md` 新增第 37 节「检查工具的谎更危险」**：静态检查与人工体检各自覆盖什么、为什么工具文案不能替自己没做的事背书、阳性对照为什么是「全部 0」的前提，以及那条可复用判断 —— 任何「检查通过」的结论，先问它有没有能力报错。
- **`npm test` 增加两步**：`node --check scripts/lint-css-geometry.mjs` 与 `node scripts/lint-css-geometry.mjs`（非 strict，有警告也不红）。

### Changed

- **lint 脚本的警告文案改口，去掉一句假话**：第一版写的是「…且无 `min-width:0`（**当前实测未溢出**，属同类风险…）」，而它是纯静态分析，从不渲染、从不测量任何矩形；`.gt-sessions` 修复前实测就是溢出 345px。现在改成「…且无 `min-width:0`、也没有 overflow 兜底（静态判断：父级是 flex 且内容变宽时会撑破容器；**是否真的溢出不归本脚本管**）」。
- **不改任何布局**：这一版只加检查与文档，`client.js` 的 CSS 与渲染逻辑一行没动。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node scripts/docs-check.mjs` → `RESULT=passed`，6 类全 PASS、失败 0 条。
- 文档自检：`CHANGELOG.md` 的 `[1.28.0]` 段含 `### Added` / `### Changed` / `### Verified` 三个小节；`docs/ARCHITECTURE.md` 含「检查工具的谎」；`package.json` 的 `version` 为 `1.28.0`。
- **本节只写不测**：受控实验表、五个视图 3700+ 元素的体检、阳性对照、`--self-test` 的 9 条断言，均由实现方实测，本节只如实转述，没有重跑；本节也没有跑 `npm test` 与 `test/` 下的任何脚本（并发纪律）。

### 已知限制

- **静态检查只覆盖 CSS 里能看到的规则**：运行时动态设置的宽度（内联 style、JS 计算、内容驱动的自然宽度）不在它的能力范围内。
- **几何体检是人工脚本，没进 CI**：CI 里没有运行的 DSH 实例可量，所以「有没有元素真的跑到视口外」至今只能靠人工跑 —— 这条断言仍未成为常驻闸门。
- **当前 2 条警告（`.gt-body` / `.gt-sessions-state`）保留不修**：它们实测不溢出，加 `min-width:0` 属于无证据的预防性改动，不做；警告留着记录的是「同类风险」，不是「已知 bug」。

## [1.27.0] - 2026-12-11

这一版只修一处**存在了 22 个版本、任何测试都不会变红**的布局 bug：会话总览视图的每一行右侧被裁掉 345px。被裁掉的正是记录数、压缩数、工具调用数、燃烧条 —— 这个视图存在的理由。

### Added

- **`docs/ARCHITECTURE.md` 新增第 36 节「布局 bug 不会让测试变红」**：1680×1050 视口的实测数字表（`.gt-root` / `.gt-body` 的 right = 1680，`.gt-sessions` / `.gt-session` 的 right = 2025）、flexbox `min-width:auto` 的成因、为什么 22 个版本都没发现（单元测试测不到布局 / 探针采到了正确数字却没被追问 / 检查工具从不报「超出视口」），以及那条可复用判断 —— UI 探针必须有一条无条件几何断言：任何渲染块的 `getBoundingClientRect().right` 必须 `<= window.innerWidth`，除非它故意横向滚动。

### Changed

- **`.gt-sessions` 增加 `min-width:0`**：父级 `.gt-body` 是 `display:flex`，而 flex 项默认 `min-width:auto`，不允许收缩到内容宽度以下 —— 容器 755px、子项撑到 1100px。加上 `min-width:0` 后子项可收缩：修复前 `w=1100 right=2025`，修复后 `w=755 right=1680`。
- **不改布局结构本身**：不改列宽、不改排序、不改任何字段的渲染逻辑；只让容器允许收缩。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node scripts/docs-check.mjs` → `RESULT=passed`，6 类全 PASS、失败 0 条。
- 文档自检：`CHANGELOG.md` 的 `[1.27.0]` 段含 `### Added` / `### Changed` / `### Verified` 三个小节；`docs/ARCHITECTURE.md` 含「布局 bug 不会让测试变红」；`package.json` 的 `version` 为 `1.27.0`。
- **1680×1050 那组数字不是本切片测的**：修复前后的 `w` / `right` 来自实现方的浏览器实测，本切片只把它写进文档，没有重跑；本切片也没有跑 `npm test` 与 `test/*.mjs`（并发纪律）。

### 已知限制

- **只修了 `.gt-sessions` 这一处**：其它视图（`/sessions` 列表、事件表、派发摘要等）是否也有同类 `min-width:auto` 问题，**没有系统排查** —— 这次的修法是「按现象定点」，不是「把 flex 项扫一遍」。
- **严重程度依赖窗口宽度**：溢出量 = 内容宽度 − 容器宽度。侧栏窄、屏幕宽时可能整列都在视口内（不裁）；反之把侧栏拖窄或屏幕变宽，同一个 bug 会重新可见。所以「这次没裁」不等于「修过了」。
- **几何断言没有变成常驻闸门**：第 36 节写的 `right <= innerWidth` 是一条探针规范，尚未落进任何自动化脚本；不写这条断言的探针依然发现不了同类问题。

## [1.26.0] - 2026-12-11

这一版只改一处显示文案背后的数字：面板底部「已折叠更早的 N 个事件」里的 N，一直是**折叠后的行数**而不是事件数。受控实验证明，它能把 800 条说成 208 条。

### Added

- **`docs/ARCHITECTURE.md` 新增第 35 节「用频率否定 bug 是个错误」**：受控实验表（A/B 两组注入 → 真实被隐藏 → 屏幕显示）、我当时的错误推理（只读工具占 4.6% → 判定影响小 → 不修），以及那条可复用判断 —— 先问「它说的和它做的是不是一回事」，再用频率排优先级。

### Changed

- **底部「已折叠更早的 N 个事件」改为显示真实隐藏事件数**：折叠时给合并行记 `__foldedCount`（这一行代表几条事件）；截断时对 `folded[0..cut)` 求和得到真实隐藏事件数，与行数分开保存，UI 取事件数（标签承诺的就是「事件」）。
- **不改变截断行为本身**：仍只保留最后 `MAX_ROWS`（1200）/ 重会话 `HEAVY_MAX_ROWS`（600）行、仍丢前面的行、仍不把一次派发切开。改的是它报的数字。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node scripts/docs-check.mjs` → `RESULT=passed`，6 类全 PASS、失败 0 条、警告 0 条。
- 文档自检：`CHANGELOG.md` 的 `[1.26.0]` 段含 `### Added` / `### Changed` / `### Verified` 三个小节；`docs/ARCHITECTURE.md` 含「用频率否定」；`package.json` 的 `version` 为 `1.26.0`。
- **受控实验数字不是本切片测的**：A/B 两组来自 Playwright 拦 `/history` 注入已知数据的那条工作线，本切片只把它写进文档，没有重跑。

### 修复的真实浏览器复验（实现方做，本段如实转述）

- 改写 `_verify/gittree/probe_trunc2.py` 重跑同一组受控注入（端口指向重启后的实例）：
  **A 屏幕显示 `⋯ 已折叠更早的 896 个事件`，B 显示 `196`，A−B = 700**。
  修复前同组数据是 208 / 207，**只差 1**。
- **不信任屏幕数字**：worker 另外读了渲染出的第一行标题独立反推 `cut`，算得 A 真实隐藏 = 700 + 196 = 896，与屏幕一致。
- 确认浏览器加载的是新 bundle（`rev=9a3ab67511cc`，含 `__foldedCount` ×3 与 `hiddenEvents`），排除旧缓存。

### 重启后首次在活实例上验证了此前只能在单测里验的字段

这次会话中途 DSH 被重启，运行版本从 1.18.0 变成 1.26.0（`/git-tree/health` → `version: 1.26.0, repoVersion: 1.26.0, stale: false`）。
因此 **v1.22.0 的 `callsPerTurn` 与 v1.24.0 的 `retries` 第一次有了活实例证据**：

- `GET /git-tree/stats` 顶层键：`ok, session, rhythm, effectiveness, dispatch, turns, calls, callsPerTurn, retries`
- 实测值：`calls=1611`、`turns.count=34`、`callsPerTurn=47.4`，**按契约重算 1611/34 = 47.4，一致**
- `retries = {"total":8,"kinds":2,"byCode":{"TRANSPORT":7,"TIMEOUT":1}}`，**byCode 求和 = 8 = total，键数 = 2 = kinds，自洽**

### 已知限制

- **截断行为本身没变**：还是丢前面的行，只是报的数字对了；被藏起来的事件仍然看不全。
- **只修报数，不修折叠**：折叠仍把连续只读调用压成一行，其本身是可用的压缩；行数与事件数只有在折叠行被截断时才分叉，没有折叠的会话两组数字相同。
- **本机只读工具占比很低（实测 4.6%）**：真实生产会话里折叠很少触发，所以这个 bug 在日常使用中表现不明显 —— 但**它一旦触发就低估一个数量级**，且低估的方向永远是「让人以为没少多少」。
- **截断行为本身没变**：还是丢前面的行，只是报的数字对了；被藏起来的事件仍然看不全。
- **只修报数，不修折叠**：折叠仍把连续只读调用压成一行，其本身是可用的压缩；行数与事件数只有在折叠行被截断时才分叉，没有折叠的会话两组数字相同。

## [1.25.0] - 2026-12-11

这一版不加字段，而是**把上一版立下的规矩回头套在已有指标上**：查冗余查到自家排序清单里，发现 `/sessions` 的 7 个排序键里有两个其实是同一个维度。**有 7 个选项，不等于有 7 种看法。**

### Added

- **`docs/ARCHITECTURE.md` 新增第 34 节「选项数不等于维度数」**：本机 200 个会话的实测表（唯一值数 / 最大平局）、`compactions` 与 `pressure` 的 Spearman ρ = 1.000、两者各有 191/200 条同值，以及那条可复用判断（A 由 B 单调变换得到 ⇒ A 与 B 必然同序，不该当独立维度）。

### Changed

- **`/sessions` 的 `pressure` 排序标签改为 `压力 = 压缩数/记录数（与「压缩次数」同序）`**：把「它本来就是压缩次数的归一化版本」写在标签里，用户不必排两次才发现结果一样。只改文案，不改行为。
- **`README.md` 的「会话」视图一段补一句**：`压力` 与 `压缩次数` 两种排序结果相同；`burn` 的区分度也有限（17 个取值、最大一组 81 条并列）。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node scripts/docs-check.mjs` → `RESULT=passed`，6 类全 PASS、失败 0 条、警告 0 条。
- 文档自检：`CHANGELOG.md` 的 `[1.25.0]` 段含 `### Added` / `### Changed` / `### Verified` 三个小节；`docs/ARCHITECTURE.md` 含「选项数不等于维度数」；`package.json` 的 `version` 为 `1.25.0`。
- **本节不声明「测试通过」**：本版是文档切片，只验证文档自检；并发改动期间没有运行全套测试。

### 已知限制

- **没有删任何排序选项**：`compactions` 与 `pressure` 仍然都在，`/sessions` 仍是 7 个排序键。删掉是改接口（用户可能正在用），这一版只做到「如实标注」。
- **没有改 `pressure` 的算法**：改算法会让「谁压力重」的判定变化（也会连带影响历史对比），那是另一个决定；本版只承认它与压缩次数同序。
- **实测样本是本机 200 个会话**：ρ = 1.000 由定义式决定，换机器也成立；但「191/200 条平局」是这个使用习惯的结果，换一台机器数字会变。

## [1.24.0] - 2026-12-11

这一版加一个字段：**重试结构**（`retries`）。选它的过程比字段本身重要 —— 7 个「通过」的候选两两比对后只剩 3 个独立信号，所以这一版是**先查冗余、再上屏**。

### Added

- **`GET /git-tree/stats` 新增顶层字段 `retries`**：`{ total, kinds, byCode }` —— `total` 是 `llm/retry` 记录条数，`kinds` 是这个会话出现过几种不同的 `failure.code`，`byCode` 是按 code 的计数（形如 `{ "TRANSPORT": 30, "SERVER": 5 }`）。量到 0 次重试是 `{ total: 0, kinds: 0, byCode: {} }`（量到 0 是 0）；整个字段解不出来（空目录 / 解不动 zstd / 超预算）才是 `null`。
- **`docs/ARCHITECTURE.md` 新增第 33 节「指标之间也会冗余」**：7 个候选两两比对后只剩 3 个独立信号、三个高危关系（r = 1.000 / 0.992 / 0.958）、v1.22.0 的门槛漏查「vs 已发布指标」，以及修法（`|r| > 0.8` 视为重复）。

### Changed

- **`docs/APPS.md` 的 `/git-tree/stats` 一节补 `retries`**：响应形状、三个键的类型、`byCode` 的口径（不写死枚举、缺 code 只进 `total`）、以及「空对象」与 `null` 的分界。
- **这一版的维度从「主导失败原因」换成 `retries.kinds`**：前者在 43 个会话里 32 个都是 `TRANSPORT`、只有 2 种取值，做出来永远显示同一个答案，砍掉。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node scripts/docs-check.mjs` → `RESULT=passed`，6 类无硬失败。
- 文档自检：`CHANGELOG.md` 的 `[1.24.0]` 段含 `### Added` / `### Changed` / `### Verified` 三个小节；`docs/APPS.md` 含 `retries`；`docs/ARCHITECTURE.md` 含「指标之间也会冗余」。
- **本节不声明「测试通过」**：本版是文档切片，只验证文档自检；并发改动期间没有运行全套测试。

### 已知限制

- **`retries` 统计的是 `llm/retry` 事件**：不含其它类型的失败（如工具失败、传输层重连）。它回答的是「模型调用返工几次」，不是「这个会话总共出了多少错」。
- **活 Host 仍是 1.18.0，这些新字段在当前运行的实例里还看不到**：插件是软链安装、Host 侧改动不重启不加载，要重启 DSH 才生效（`/git-tree/health` 的 `stale` 会亮）。
- **普查样本是本机 43 个会话**：4 种 code 的分布换一台机器、换一种网络环境未必成立；它证明的是「本机有区分度」，不是「对所有人都有效」。

## [1.23.0] - 2026-12-11

### Added

- CI 里两处 `actions/checkout` 显式声明 `fetch-depth: 0` + `fetch-tags: true`，并写明理由（不是优化、是闸门依赖）。

### Changed

- 核对 CI 的方式：不再用 `gh run list --limit 1` 只看最新一条（那通常只是 tag 那趟），改为分别看 `main` 与 `vX.Y.Z` 两条 run。

### Fixed

- **main 分支的 CI 从 v1.17.0 起每次都红**，而 tag 触发的 CI 每次都绿。根因：`npm test` 里的 `check-changelog-completeness.mjs` 按 tag 切分版本区间，但 `actions/checkout@v4` 默认只取单个 commit、不带 tag。push 到 tag 时那个 tag 恰好在 checkout 里，push 到分支时没有 → 闸门报「仓库里没有任何 tag」并 `exit=2`。修法：两处 checkout 都加 `fetch-depth: 0` + `fetch-tags: true`。

### Verified

- 在临时仓库里用 `git fetch --depth=1 --no-tags origin main` 精确复现了 CI 行为：tag 数 0 → 闸门 `exit=2`；补 `fetch --tags` 后 tag 数 25 → `PASS`、`exit=0`。
- `npm test` / `docs-check` / `pii-scan` 本地全绿。

### 已知限制

- **`gh run list --limit 1` 只反映最新一条 run，不是一次推送的全部 run。** 一次 push 会产生多个 run（分支 + tag），只看列表第一条等于只看了一半的 CI —— 这个 bug 因此藏了 6 个版本。以后核对 CI 要按 commit 查全部 run，或至少分别看 main 与 tag。
- 本版只修了 CI 的 checkout 配置，`check-changelog-completeness.mjs` 在无 tag 环境下仍然 `exit=2`。这是刻意的：它**确实无法**在不知道版本边界时工作，静默跳过会让人以为核对过了。

## [1.22.0] - 2026-12-11

这一版加一个字段：**每轮调用数**。不是拍脑袋想的题 —— 是拿本机 40 个真实会话做了普查，从 5 个候选维度里选出来的。

| 候选 | 取值数 | 实际范围 | 与长度相关 r | 结论 |
| --- | --- | --- | --- | --- |
| 工具失败率 | 37 | 0.3% ~ 1.3% | −0.29 | ❌ 取值多，但全挤在近 0 处，等同常量 |
| 重复调用率 | 31 | 0.2% ~ 4.8% | −0.35 | ❌ 同上 |
| 唯一工具名数 | 19 | 1 ~ 42 | 0.36 | ⚠️ 与长度相关偏强 |
| 工具多样性（唯一 / 调用） | 36 | 0.07 ~ 9.26 | **−0.73** | ❌ 强混淆，短会话天然偏高 |
| **每轮调用数** | **36** | **8.1 ~ 281.9（34.8×）** | **0.21** | ✅ 通过 |

控制轮数后再验一次（只取 turns ≥ 10，23 个会话）：范围 8.1 ~ 179.6、22 个取值、r = −0.174 —— 仍然分散。

### Added

- **`GET /git-tree/stats` 新增顶层字段 `calls` 与 `callsPerTurn`**：`calls` 是 `tool/call` 条数（整数），`callsPerTurn` 是 `calls ÷ turns.count`（保留 1 位小数）。`calls` 解不出来为 `null`；`calls` 为 `null`、`turns` 整体为 `null`、或 `turns.count === 0` 时 `callsPerTurn` 为 `null` —— 分母不存在就不给比值，不伪造 0。
- **`docs/ARCHITECTURE.md` 新增第 32 节「取值个数不等于区分度」**：5 个候选的普查表、三条教训（数取值个数会骗人 / 归一化能让混淆现形 / 控制变量后再验一次），以及一条可复用判断（所有样本都落在同一个「健康」区间，它就不是指标，是常数）。

### Changed

- **`docs/APPS.md` 的 `/git-tree/stats` 一节补 `calls` 与 `callsPerTurn`**：响应形状、类型、口径、`null` 条件，并写明分母是 `turns.count` 而不是「真实轮数」。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node scripts/docs-check.mjs` → `RESULT=passed`，6 类全 PASS、失败 0 条；2 条 WARN 是「版本号 1.22.0 高于 `package.json` 的 1.21.0」，升版后自行消失。
- 文档自检：`CHANGELOG.md` 含 `[1.22.0]` 段且位于 `[1.21.0]` 之前；`docs/APPS.md` 含 `callsPerTurn`；`docs/ARCHITECTURE.md` 含「取值个数不等于区分度」。
- **本节不声明「测试通过」**：本节是文档切片，只验证文档自检；代码与测试由实现方单独改动，`npm test` 未在本机运行（并发改动期间别人在改 `test/logic.mjs`）。

### 已知限制

- **`callsPerTurn` 的分母是 `turns.count`（只数有 `turn/start` 配对的轮）**：配不上的轮不进分母，所以它和用「真实轮数」除出来的数可能略有出入；要看绝对量请同时看 `calls` 与 `turns.count`。
- **本版只做了字段与显示**：没有趋势（多轮下来在涨还是在降）、没有告警、没有与历史基线比对 —— 它只是把「一轮调用几次」这个事实摆出来。
- **普查样本是本机 40 个会话**：8.1 ~ 281.9 的范围换一台机器、换一种使用习惯未必成立；它证明的是「本机有量级区分度」，不是「对所有人都有效」。

---

## [1.21.0] - 2026-12-11

这一版处理的是一条**被报错的正确设计**，以及它暴露出来的真问题。

上一轮审计把「`comparable !== true` 时整条派发摘要不显示」报成了缺陷，并归到「部分一致」。核实后是**误判** —— 那段代码的注释写着「样本不足不猜，也不占位」：派发少于 3 次时并行度与最大并发不可比，显示出来等于编造。

**判断一个「不显示」是对是错，要回到它的语义**，不是看它「有没有数据」。但普查反过来暴露出另一件事：本机 80 个会话里 **89% 选中后整条不渲染，用户看不到任何解释** —— 分不清是「这个会话没派发」还是「功能坏了」。空白本身没错（样本不足就不猜），**空白需要被解释**。

真实数据（`dispatch.count` 分布）：

```text
count 0   : 71 个（89%）
count 1-2 : 0 个        ← 「有派发却被隐藏」的区间是空的
count 3-9 : 2 个
count 10+ : 7 个
```

阈值 3 在实践中没有隐藏任何真实数据：派发要么是 0，要么就 ≥3。

### Added

- **`test/logic.mjs` 新增 extra 200–205 六条断言，钉住 `dispatchSummaryText` 的「空串契约」**：`comparable=false` / 缺 `comparable` / `null`·`undefined` / 坏形状不抛 / **单字段 `null` 不当 0** / 四数齐全时中英双跑。此前这个函数**一条断言都没有** —— 它是「绝不伪造 0」原则的直接体现，却只靠注释守着。

### Changed

- **会话面板底部文案补上「为什么空白」**：中文改成 `点一行看派发结构 · 派发少于 3 次的会话不显示（样本太少，不猜）`，英文改成 `Click a row for its dispatch stats · sessions with fewer than 3 dispatches show none`。**不改变「不显示」的行为，只解释它** —— 空白 + 说明 > 空白 + 猜测。
- **`docs/ARCHITECTURE.md` 新增第 31 节「空白需要被解释」**：审计误判的教训（判断「不显示」要回到语义，不是看有没有数据）、80 个会话的普查数据、修法（解释而不是改行为），以及一条可复用判断（刻意的「不显示」落在多数情况时必须在 UI 上说明原因）。
- **`package.json` 版本为 `1.21.0`**（本轮升版，本次文档改动不涉及该文件）。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node scripts/docs-check.mjs` → `RESULT=passed`，6 类全 PASS。
- 文档自检：`CHANGELOG.md` 含 `[1.21.0]` 段且位于 `[1.20.0]` 之前；`docs/ARCHITECTURE.md` 含「空白需要被解释」一节。
- **本节不声明「测试通过」**：本版改的是文案、文档、断言与版本号，`npm test` 未在本机运行（并发改动期间别人在改 `test/logic.mjs`）。回退验证由实现方另行做过 —— 去掉 `comparable` guard、四处 `num(x, NaN)` 改成 `num(x, 0)` → 5 条断言变红，失败信息里写着「count=null 被当成了 0 显示出来（伪造数据）」；恢复后 205/205。本节不复述那次结果作为自己的证据。

### 已知限制

- **新增的 6 条断言只在纯函数层**：它们钉住 `dispatchSummaryText` 的返回值，**不覆盖真实 UI 的渲染** —— DOM 里那条摘要到底出没出、眼下有没有刷新到新文案，机器不管，只能靠人看。
- **阈值 3 是经验值**：本机 80 个会话的数据支持它（1–2 区间为空），但换一台机器、另一种派发习惯未必如此。它不保证在别处也不隐藏真实数据。
- **底部文案变长了**：会话面板宽度有限，窄面板下可能被省略号截断，本次没有逐档量过。
- **「解释空白」这类改动没有回归防线**：断言守得住函数，守不住文案 —— 屏幕上不显示时旁边有没有说明，仍需人工核对。

---

## [1.20.0] - 2026-12-11

这一版补 v1.19.0 的**另一半**。

v1.19.0 改对了会话面板底部那句做不到的文案（「Enter 打开」→「看派发结构」），但**同一句承诺在 `README.md` 里还留着**：读者被告知点一行就能切到那个会话。实现一直只有 `setSessSel(id)` —— 只选中，不切换；DSH 没有切换会话的接口，这一条 v1.19.0 已经写明。

「改了一处」不等于「改完」。v1.14.0 把 `apps.json` 的**存在**当成「这是 GitTree」，v1.19.0 修了**界面**里的错误承诺却忘了**文档**里的同一句 —— 两次都是只修看得见的那一处，没有去找「同一件事还在哪说过」。所以本版不只补文档，还加了一道**机器闸门**。

### 隐私审计：文档列了 3 条路由，实际 7 条

同一版做了一次只读能力审计：把 32 条「文档声称」逐条对代码。结论是 3 处文档写错，最严重的是**隐私段** —— 它不是在讲怎么用，而是在回答「这个插件安全吗」。

| 位置 | 文档说 | 实际 |
| --- | --- | --- |
| 网络请求清单 | 3 条同源路由 | **7 条**（漏了 health / sessions / stats / history） |
| localStorage | 三个键 | **6 个**（漏了 view / sessions / staleDismissed） |
| 英文段 | `click through to a session` | 中文段 v1.19.0 已改，**英文段还留着** |

「不向外部网络发请求」这句是**对的** —— 7 条全是同源本机路由，没有第 8 条。错的是**枚举不完整**。

**为什么这比 UX 文案的错误严重**：UX 文案写错，用户试一下就知道；隐私清单写错，用户是**拿它当安全性判断的依据**，漏一条，判断就是错的。而它又是**可机械校验**的（代码里有哪几条路由是确定的），没理由靠人读。

### Added

- **`scripts/docs-check.mjs` 新增第 5 类判据「能力承诺」**：文档里出现「点一行 + 切到某会话」这类明确的动作承诺就判 FAIL，并提示「DSH 没有切换会话的接口（`openSessionRow` 只做 `setSessSel`）」。含「不能切 / 更正 / 错误的承诺」的说明性句子放行 —— 否则更正说明本身会被判红。
- **`scripts/docs-check.mjs` 新增第 6 类判据「隐私清单」**：把 `client.js` 里实际出现的 `/git-tree/<name>` 抓成集合，与 README 隐私段那一行列出的做比对，**漏的、多的都判 FAIL** 并打印具体是哪条。回退验证（实现方做的）：删掉 README 里的 `health` → `[6/6] 隐私清单 FAIL` + 「文档漏了：health」、exit 1；还原后 exit 0。

### Changed

- **`README.md` 的「会话」视图一段改成实际行为**：点一行**选中并查看该会话的派发结构**，并补一句边界说明「**不能切到别的会话**，DSH 没有这个接口，事件树永远只画当前会话」。做不到就该明说，比让读者自己试出来好。
- **`docs/ARCHITECTURE.md` 新增第 29 节「改了一处不等于改完」**：现象、为什么容易漏（UI 文案与文档是两份副本）、两次同一教训的对照（存在≠有效 / 修一处≠改完）、修法是加闸门而不是「下次记得」。
- **`README.md` 隐私段的网络请求清单从 3 条补到实际 7 条**：加上 `health` / `sessions` / `stats` / `history`，保留「不向外部网络发请求」这个本来正确的结论，并注明以前只列了 3 条。
- **`README.md` 隐私段的 localStorage 从「三个键」补到实际 6 个**：加上 `dsh-git-tree:view.v1`、`dsh-git-tree:sessions.v1`、`dsh-git-tree:staleDismissed:<版本>`，并写明都是纯 UI 状态、不含会话内容。
- **`README.md` 英文隐私段与英文摘要里的 `click through to a session` 改掉**：中文段 v1.19.0 已改，英文段是同一句承诺的第二份副本；改成「看该会话的派发结构」，并保留「不能切会话」的边界说明。
- **`docs/ARCHITECTURE.md` 新增第 30 节「隐私清单必须可校验」**：现象（说 3 条 / 3 个，实际 7 条 / 6 个）、为什么比功能说明的错误严重（它是判断依据不是使用说明）、为什么枚举型描述必然过时、修法（机器比对而不是「写时记得全」），以及一条可复用判断（封闭断言必须可校验）。
- **`package.json` 从 `1.19.0` 升到 `1.20.0`**（只动 `version`，别的键一个没动）。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node scripts/docs-check.mjs` → `RESULT=passed`，**6 类全 PASS**、0 警告（版本号那条 WARN 随本次升版消失）。
- 文档自检：`node -e "console.log(require('./package.json').version)"` → `1.20.0`；`CHANGELOG.md` 含 `[1.20.0]` 段且位于 `[1.19.0]` 之前。
- 文档自检：`git diff -- package.json` 只有 `version` 一行改动，别的键一个没动。
- **本节不声明「测试通过」**：本版改的是文档、闸门与版本号。`npm test` 未在本机运行（并发改动期间有配置锁）；第 5 类判据的回退验证（注入「点一行切到那个会话」→ `[5/6] 能力承诺 FAIL`、exit 1；还原后 exit 0）由实现方另行做过，本版不重复声明。

### 已知限制

- **会话面板仍然不能切换会话**：平台限制，v1.19.0 已说明，本版没有改变这一点。本版只把**文档**里的同一句错误承诺也改掉，并加闸门防止再出现。
- **第 5 类判据只覆盖「切换会话」这一条**：它钉住的是一个具体说法，不足以覆盖所有「文档声称 vs 代码实际」的不一致。别把它当成「文档现在都对」的保证 —— 那些只能人读。
- **闸门靠正则，不靠语义**：换个说法（比如「点一行即可打开该会话」）就绕过去了。它的作用是让**已经踩过的那句话**不再复发，不是通用的事实校验。
- **第 6 类判据只校验 README 隐私段那一行的路由清单**：**不校验 localStorage 清单**（键名有 `.v1.<会话id>` / `:<版本>` 这类模板拼接，机械比对容易误报），也**不校验其它段落的叙述**。别把它当成「隐私声明全都对」的保证 —— 它钉住的只是「可机械枚举的那一处不再过时」。

---

## [1.19.0] - 2026-12-11

这一版只改**文案**：会话面板底部原本承诺「Enter 打开」一个会话，而这个动作**做不到** —— DSH 没有切换会话的接口。

原文案：

```text
点一行选中 · j/k 移动 · Enter 打开
Click a row to select · j/k to move · Enter to open
```

`openSessionRow` 的实现只有一句 `setSessSel(id || null)`：它只选中，不打开。按 Enter 之后唯一多出来的是一行派发摘要（「派发 N 次 · N 批 · 并行 N% · 最大并发 N」），会话本身不会打开，也没有任何提示 —— 用户按了没反应，很容易读成「插件坏了」，而真相是「这个功能从来不存在」。

实现一行没动 —— 这不是功能缺陷，是**承诺与能力不符**。

### Added

- 本版没有新增脚本、接口或字段：只改会话面板的底部文案（中英各一条），加上文档与版本号。

### Changed

- **会话面板底部文案改成它真正做的事**：`STRINGS.zh.sessionsFoot` → `点一行看派发结构 · j/k 移动`；`STRINGS.en.sessionsFoot` → `Click a row for its dispatch stats · j/k to move`。中英同步改，键集不变（第 8 节第 5 条不变量）。
- **`openSessionRow` 保持原样**：仍然只 `setSessSel`，没有新造「切会话」的路径。原作者的取舍是对的 —— 找不到已验证的接口就只高亮并写注释；错的是没同步改文案。
- **`docs/ARCHITECTURE.md` 新增第 28 节「不可能的动作不要写进文案」**：根因（DSH 无切换会话接口、`sidebarRight.openTab` 只开插件自己的标签）、原取舍为何正确、实测（选中后只多一行派发摘要）、一条判断（「做不到」可接受，「让人以为能做到」不可接受），以及可复用的规则（降级必须同时降级文案）。
- **`package.json` 从 `1.18.0` 升到 `1.19.0`**（只动 `version`，别的键一个没动）。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node -e "console.log(require('./package.json').version)"` → `1.19.0`。
- 文档自检：`CHANGELOG.md` 含 `[1.19.0]` 段且位于 `[1.18.0]` 之前；`docs/ARCHITECTURE.md` 含「不可能的动作」一节。
- 文档自检：`git diff -- package.json` 只有 `version` 一行改动，别的键一个没动。
- **本节不声明「测试通过」**：本版改的是文案、文档与版本号；`npm test` 未在本机运行（并发改动期间有锁），`STRINGS` 中英键集不变由实现方另行验证。

### 已知限制

- **会话面板仍然不能切换会话**：DSH 没有这个接口，本版只是把文案改对了。等 DSH 提供切换会话的入口后再实现真正的「打开」；在那之前按 Enter 的效果就是「选中这一行、显示它的派发结构」。
- **`Enter` 键位保留**：它现在做的事和点击一行完全相同，没有新增行为。去掉它会同时破坏「j/k + Enter 与树视图同一套键位」的一致性，所以先留着。
- **这类缺口测试抓不到**：代码完全按设计工作，断言全绿也不代表文案没说假话。只能靠人工核对「文案里的每个动词都能在实现里找到对应动作」。

---

## [1.18.0] - 2026-12-11

这一版是 v1.17.0 用户反馈「子 agent 的颜色都淡了」的**收尾**：同一句话里只剩最后一处没修 —— 子 agent 运行时那道**光束**。

v1.17.0 修的是四处透明度折扣与一处 glow 模糊，都属于**稀释**：颜色还在，只是被摊薄。光束的问题不是稀释，是**稀疏** —— 有颜色的那几段本来就是饱和的，问题是它们太短、太少。

实测（光束 `<path>` 的属性）：

```
beam stroke=#3B82F6  dash=12 110  sw=2.2  filter=url(#gt-glow)  len=450px
```

`stroke-dasharray: 12 110` → 周期 122，只有 12 有颜色，**占空比 9.8%**。450px 的路径上只有约 44px 有颜色，再叠一层 glow 模糊，呈现为几个淡糊块 —— 不像「有一道光在跑」，更像「颜色发灰」。

### Added

- 本版没有新增脚本或接口：只改光束的一处 `stroke-dasharray`，加上文档与版本号。

### Changed

- **光束的可见段从 `12 110` 改为 `22 96`**：周期 122 → 118（几乎不变，仍是流动脉冲），占空比 9.8% → 18.6%（约 2 倍）。450px 上的段落数 3.7 → 3.8，视觉节奏不变，但每段能看清。
- **这是 v1.17.0 同一反馈的收尾**：v1.17.0 修稀释（四处透明度 + 一处 glow 模糊），本版修稀疏（占空比）。两版合起来，「颜色淡」的两种成因都处理了 —— 但它们是两类问题，不是同一处的两轮返工。
- **`docs/ARCHITECTURE.md` 新增第 27 节「稀疏」**：稀释与稀疏的区别（同一种颜色被摊薄 vs 大部分路径没有颜色）、为什么断言守「占空比 >= 15%」这个性质而不守 `22`/`96` 这两个魔数、排查时两个都要看。
- **`package.json` 从 `1.17.0` 升到 `1.18.0`**（只动 `version`，别的键一个没动）。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node -e "console.log(require('./package.json').version)"` → `1.18.0`。
- 文档自检：`CHANGELOG.md` 含 `[1.18.0]` 段且位于 `[1.17.0]` 之前；`docs/ARCHITECTURE.md` 含「占空比」一节。
- 文档自检：`git diff -- package.json` 只有 `version` 一行改动，别的键一个没动。
- **本节不声明「测试通过」**：本版改的是文档与版本号；`npm test` 未在本机运行（并发改动期间有配置锁），占空比断言由实现方另行验证。

### 已知限制

- **这次改的是脉冲的可见段长度，不是把光束改成实线**：流动感是有意保留的 —— 演示的是「光在泳道上跑」，改成实线就没有方向感了。若仍觉得暗，可以继续调大占空比（例如 `24 94` 约 20%）；断言守的是「不低于 15%」的下限，正常微调不会判红。
- **光束的单段亮度没有动**：`stroke` 仍取 `LANE_COLORS` 原色、`stroke-width` 仍是 2.2、glow 仍是 `stdDeviation: 1.2`。本版只改「有颜色的路径占多少」，不改「有颜色的地方多亮」。
- **占空比高到一定程度会和 glow 互相拉扯**：段越长、越接近实线，`url(#gt-glow)` 的模糊越多地落在相邻段之间的间隙里，观感反而发闷。到那时该先收 glow，而不是继续加占空比。
- **`verify-history-real` 的断言总数会随本机数据变化**：44 条定义里有条件分支（如「有 durationMs 样本时才断言」），实测有时执行 42 条、有时 41 条。所以**不要用「N passed」单独判断有没有回归**，要看 `0 failed` 与 SKIP 明细。

---

## [1.17.0] - 2026-12-11

这一版修的是**文档说错了自己的测试**：`README.md` 把 `npm test` 写成 4 步，实际是 11 步。

实测（`package.json` 的 `test` 脚本）：6 条 `node --check` + 四套测试 + CHANGELOG 完整性闸门，共 11 条命令。README 只写了 `node --check client.js`、`node --check index.js`、`node test/logic.mjs`、`node test/apps-host.mjs` 这 4 步，漏了 3 条 `--check`（`scripts/verify-live.mjs`、`scripts/verify-history-real.mjs`、`scripts/check-changelog-completeness.mjs`）、`test/examples.mjs`、`test/install.mjs` 与 CHANGELOG 闸门。同一段过时描述在 README 出现 **3 处**（270 / 273 / 317 行）。外部贡献者据此以为 `npm test` 只测两个文件，不知道它还会跑安装测试与 CHANGELOG 闸门。

这是 v1.14.0、v1.15.0、v1.16.0 同一个错误的**第四次**：拿「存在」当「有效」。前三次是拿 `apps.json` 的、`index.js` 的、验证脚本的**存在**当有效性证明，这次是拿**文档的存在**当「文档准确」。

### 颜色修正：泳道恢复原始色彩 / Lane colors restored

用户反馈「子 agent 的颜色都淡了，改回来，要原始色彩」。查证结论：**色值本身没问题，是渲染时层层打折**。

`LANE_COLORS` 一直是饱和的（`#3B82F6` 蓝 / `#8B5CF6` 紫 / `#10B981` 绿 / `#DB2777` 粉），淡的是下面四处透明度折扣。这四处从 v1.0.0 基线导入时就存在 —— 不是回归，是一直如此。

| 位置 | 改前 | 改后 | 说明 |
| --- | --- | --- | --- |
| 泳道竖线 | `dimmed ? 0.18 : 0.8` | `dimmed ? 0.3 : 1` | 竖线是泳道最直接的标识 |
| 分叉虚线 | `dimmed ? 0.18 : 0.9` | `dimmed ? 0.3 : 1` | 同上 |
| `.gt-lane-bar`（泳道卡片进度条） | `opacity:.85` | 去掉 opacity | 全色 |
| `.gt-g.tool`（工具节点圆点） | `opacity:.75` | 去掉 opacity | 全色 |

另有一处不是透明度、效果相同：光束 glow 的 `feGaussianBlur` 从 `stdDeviation: 2.2` 收到 `1.2` —— 高斯模糊会把 2.2px 描边的饱和色摊薄，看起来发灰。

**聚焦态仍然压暗**：`focusLane` 下其余泳道从 0.18 抬到 0.3，但没有取消。那是「其余泳道是背景」的**信息层级**，不是装饰；0.3 是「看得见、但明确是背景」的分界。

**为什么之前没人发现**：每处单看都只是「稍微淡一点」，四层叠起来才是用户看到的「颜色都淡了」。单点检查看不出来 —— 要问的是「这些折扣加起来是什么效果」，而折扣是按**乘积**叠加的。

### Added

- **新增 `scripts/docs-check.mjs`（零依赖）**：让文档漂移能被 CI 抓住，而不是靠发布前人工扫一眼。四类检查 —— 文档里的 `npm run <x>` 必须在 `package.json` 的 `scripts` 里存在；文档里的 `scripts/*.mjs` / `test/*.mjs` / `docs/*.md` 路径必须存在；**文档里对 `npm test` 组成的描述必须与实际逐项一致**（漏了哪几条、多了哪几条都打印出来）；文档里的版本号不得高于 `package.json` 的版本（**WARN，不是 FAIL**）。
- **泳道配色恢复原始饱和度（只改渲染，不改色值）**：`LANE_COLORS` 的四个色值一个没动（`#3B82F6` / `#8B5CF6` / `#10B981` / `#DB2777`），动的是渲染层的折扣 —— 泳道竖线与分叉虚线的非聚焦态从 `0.8` / `0.9` 收到 `1`、聚焦态从 `0.18` 抬到 `0.3`；`.gt-lane-bar` 的 `opacity:.85` 与 `.gt-g.tool` 的 `opacity:.75` 直接去掉；光束 glow 的 `stdDeviation` 从 `2.2` 收到 `1.2`。
- **`docs/ARCHITECTURE.md` 新增第 25 节「文档也会骗人」**：现象、同一个错误模式的第四次、人工全量审计的发现（引用全对、错的只有描述）、为什么检查要分「引用存在性」与「内容准确性」两层、四类检查的取舍、为什么版本号那条只做 WARN。

### Changed

- **`package.json` 接进 `npm test`**：新增 `docs-check` 脚本（= `node scripts/docs-check.mjs`），并在 `test` 脚本末尾追加 `&& node scripts/docs-check.mjs`；同时把 `version` 从 `1.16.0` 升到 `1.17.0`。
- **`README.md` 的 3 处 `npm test` 描述按实现改写**：改成「6 个入口的 `--check` + 四套测试 + CHANGELOG 完整性闸门」，并补上 `test/install.mjs`。
- **`docs/APPS.md` 未改**：本版没有 HTTP 接口或 `apps.json` 字段变化，不为对齐版本号而凑改动。
- **泳道与光束去掉透明度折扣，恢复原始色彩**：把「色值饱和、渲染发灰」这件事按渲染层修掉，而不是去调 `LANE_COLORS` 的色值 —— 色值本来就是对的，改色值只会把「本来就正确的东西」当问题。聚焦态的压暗保留，只从 0.18 抬到 0.3。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node -e "console.log(require('./package.json').version)"` → `1.17.0`；`/docs-check/.test(package.json.scripts.test)` → `true`。
- 文档自检：`CHANGELOG.md` 含 `[1.17.0]` 段且位于 `[1.16.0]` 之前；`docs/ARCHITECTURE.md` 含「文档也会骗人」一节。
- 文档自检：`git diff -- package.json` 只动三处 —— `version`、`scripts` 新增 `docs-check`、`test` 末尾追加一条命令；别的键一个没动。
- 渲染改动自检：`git diff -- client.js` 里颜色相关的行只有五处（两处 `opacity: dimmed(...) ? ... : 1`、两条 CSS 去 `opacity`、一处 `stdDeviation: '1.2'`），`LANE_COLORS` 的四个色值未改；**未做像素级视觉回归**，观感靠人眼确认。
- **本节不声明「测试通过」**：本版改的是文档与版本号。`npm test` 未在本机运行（并发改动期间有配置锁），`scripts/docs-check.mjs` 的实跑结论也不由本节声明。

### 已知限制

- **`docs-check` 只能查机械可判的东西**：引用是否存在、`npm test` 组成是否逐项一致、版本号是否越界。它**查不出「描述性文字说错了事实」** —— 散文里写错的行为描述（例如「某条路由返回 X」而实际返回 Y）、或者语义正确但措辞不同的说法被判不一致，都在这条防线之外；文档准确性仍然要靠人读。
- **版本号那条只做 WARN 是故意的**：历史叙述里出现旧版本号（如「v1.9 的 `/health`」）是正常现象，判红只会逼人去改历史记录，最后演变成删内容换绿灯。
- **`test` 末尾多了 `docs-check` 一步，文档里的组成描述要跟着对**：本版的 README 描述是「6 个入口 + 四套测试 + CHANGELOG 闸门」，没有点出末尾这一步。若组成比对按字面逐条比，就会自红 —— 要么脚本排除自身，要么描述补一句，属于同一条防线的第一批使用反馈。
- **打 tag 之前 `scripts/check-changelog-completeness.mjs` 的 F3 必然是红的**：它要求「CHANGELOG 顶部版本 == `package.json` 版本 == 最新 tag」，而本仓库最新 tag 仍是 `v1.16.0`。这不是回归，打完 `v1.17.0` tag 后该判据才成立。
- **聚焦态下其余泳道仍会压暗到 0.3**：这是 `focusLane` 的层级语义（其余泳道是背景），不是漏改的折扣；调到 1 等于取消聚焦的信息层级。0.3 是「看得见、但明确是背景」的取值，不是随手挑的中间值。
- **颜色修正只修了四处透明度折扣与一处 glow 模糊**：树里别处的 `opacity`（历史提示、节奏与效果标签等）是文字次要度，不属泳道标识，未动。若后续再觉得某处发灰，先按「几层折扣乘起来是多少」去算，别直接调色值。

---

## [1.16.0] - 2026-12-11

这一版修的是**验证脚本跟不上功能**：两个随源码发布的验证脚本还躺在仓库里，断言却停在旧契约上。

实测：`npm run verify:history` 输出「全部通过（10 passed, 0 failed）」，可 v1.10.0–v1.15.0 加的字段 —— `turns` / `pressure` / `dispatch` / `durationMs` / `repoVersion` / `stale` —— 两个脚本里**一条都没有**。它们只证明「脚本还在跑」，没证明「当前功能还对不对」。

这是 v1.14.0、v1.15.0 同一个错误的**第三次**：拿「存在」当「有效」。前两次是拿 `apps.json` 与 `index.js` 的**存在**当有效性证明，这次是拿**脚本的存在**当「它验证了当前功能」。

### Added

- **`scripts/verify-history-real.mjs` 补上 v1.9–v1.13 的契约断言**：`durationMs` 是正整数、`turn/start` 不产生节点、`turns` 七键与中位数自洽、`dispatch` 八键、`pressure` / `pressureHeavy` 与阈值自洽、`sort=pressure` 时 `null` 排末尾、`repoVersion` 与 `stale` 关系自洽。它在进程内 `import()` 当前 `index.js` 并直接调路由，不需要跑着的 DSH，因此永远验证当前代码。
- **`scripts/verify-live.mjs` 改为三态**：字段存在且正确 → PASS；存在但形状错 → FAIL；字段整体不存在 → SKIP，并报出运行实例的版本号与「需要重启到 >= 1.13」。**SKIP 不影响退出码，只有 FAIL 才 exit 1。**
- **`docs/ARCHITECTURE.md` 新增第 24 节「验证脚本也会过时」**：现象、同上错误模式的第三次、两个脚本的定位差异（进程内 vs 连运行实例）、为什么用三态、端口为什么不能写死。

### Changed

- **`verify-live` 的端口取值不再只有硬编码默认值**：优先 `--url`、其次 `DSH_URL`、最后 fallback；连不上时明确提示「DSH 端口每次重启都会变，请用 `--url` 传当前的」，而不是让新用户以为插件坏了。
- **`docs/APPS.md` 未改**：本版没有 HTTP 接口或 `apps.json` 字段变化，无可写内容，不为对齐版本号而凑改动。
- **`package.json` 从 `1.15.0` 升到 `1.16.0`**（只动 `version`，别的键一个没动）。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node -e "console.log(require('./package.json').version)"` → `1.16.0`。
- 文档自检：`CHANGELOG.md` 含 `[1.16.0]` 段且位于 `[1.15.0]` 之前；`docs/ARCHITECTURE.md` 含「验证脚本也会过时」一节。
- 文档自检：`git diff -- package.json` 只有 `version` 一行改动，别的键一个没动。
- 本节只记录文档与版本号的改动。两个验证脚本的实现与新增断言属实现侧，不在本节声明，也没有为它们编造运行结果。

### 已知限制

- **`verify-live` 在旧 Host 上会 SKIP 新字段的检查，跳过不等于通过**：它证明的是「运行中的实例没被新契约弄坏」，不是「当前代码的新契约都对」；后者只能靠 `verify-history-real` 兜住。
- **`verify-history-real` 依赖本机有真实会话文件**：会话根默认取 `~/.dsh/sessions`（可用 `--root` 覆盖），空机器上样本不足只能报「测不了」（退出码 2），**不该被读成「功能没问题」**。
- **打 tag 之前 `scripts/check-changelog-completeness.mjs` 的 F3 必然是红的**：它要求「CHANGELOG 顶部版本 == `package.json` 版本 == 最新 tag」，而本仓库最新 tag 仍是 `v1.15.0`。这不是回归，打完 `v1.16.0` tag 后该判据才成立。

---

## [1.15.0] - 2026-12-11

这一版修的是**装上了却用不了**：v1.14.0 让全新 clone 能装上，但装出来的插件可能根本加载不了。

实测（把仓库副本的 `index.js` 末尾写坏，`node --check index.js` 报 `SyntaxError`，再跑安装器）：

```text
[ok]   回读校验通过：依赖、bundles、目录链接均可解析
RESULT=ok          ← 安装器认为成功
```

profile 里的依赖与链接都写好了，**但 DSH 一重启，Host 加载这个 `index.js` 直接抛 `SyntaxError`，整个插件不加载，面板里什么都没有**。用户能看到的只有「插件没出现」，而安装器刚刚告诉他 `RESULT=ok`。

根因是回读校验只做 `existsSync`：`REQUIRED_LINK_FILES` 能证明文件在，证明不了它 `import` 得起来。**这是 v1.14.0 同一个错误的第二次出现** —— 那次是拿 `apps.json` 的存在当标志物，这次是拿文件的存在当可用性证明。

### Added

- **安装器新增「Host 半边可加载」校验**：回读校验通过后跑 `spawnSync(node, ['--check', join(linkPath, 'index.js')])`，退出码 0 才继续；非 0 就判失败。校验超时 15 秒，`windowsHide` 不弹窗。
- **成功输出补一行可自查的验证提示**：「重启后打开 GitTree 面板；或访问 `GET /git-tree/health` 看 version」—— 地址随当前 DSH 实例，**不写死端口号**。
- **`test/install.mjs` 新增 8 条断言（含 1 条前置自证）**：坏 `index.js` 必须 `RESULT=failed` 且输出里提到 `index.js` 与「语法错误」、回滚干净（`package.json` 语义还原 + 本次创建的链接已移除）；正常 `index.js` 不能被新校验误拦；成功输出含可自查提示且不含 `localhost` / `127.0.0.1`；`client.js` 写坏**必须**装成功（钉住「只查 Host 半边」这条边界）。前置那条先证明副本里的 `index.js` 真的坏了，避免用例假绿。

### Changed

- **失败即回滚，复用既有回滚逻辑**：`package.json` 用备份还原（备份保留作证据），本次创建的目录链接移除；错误信息带上 `node --check` 的 `stderr` 前四行（丢掉 `at ...` 堆栈），并明说「Host 半边有语法错误，DSH 重启后会加载失败，请先修好 index.js」。早点失败比让用户重启后对着空白面板强。
- **`docs/ARCHITECTURE.md` 新增第 23 节「存在不等于能加载」**：现象、这是第 22 节同一个错误的第二次出现、为什么用 `--check` 而不是 `import()`、为什么只查 Host 半边（失败形态不同，刻意划的边界）、教训。
- **`docs/APPS.md` 未改**：本版没有 HTTP 接口或 `apps.json` 字段变化，无可写内容，不为对齐版本号而凑改动。
- **`package.json` 从 `1.14.0` 升到 `1.15.0`**（只动 `version`，别的键一个没动）。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node -e "console.log(require('./package.json').version)"` → `1.15.0`。
- 文档自检：`CHANGELOG.md` 含 `[1.15.0]` 段且位于 `[1.14.0]` 之前；`docs/ARCHITECTURE.md` 含「存在不等于能加载」一节。
- 文档自检：`git diff -- package.json` 只有 `version` 一行改动，别的键一个没动。
- 本节只记录文档与版本号的改动。安装器的实现与新增断言都属实现侧，不在本节声明，也没有为它们编造运行结果。

### 已知限制

- **`--check` 只查语法，查不出运行时错误**：`index.js` 语法正确但 `import` 了一个不存在的模块、或插件的 `apply()` 抛异常，`--check` 一样放行 —— 那些只有真的在 DSH 里加载时才暴露。这条校验只能证明「复制完整、语法没坏」，**不能保证插件一定能用**。
- **`node --check` 起不来时按失败处理**：`spawnSync` 返回 `res.error`（例如 `node` 不在 `PATH` 上）时报「无法校验 index.js 能否加载」并回滚，不当作通过 —— 装出一个没验过的宿主比装不上更糟。
- **`client.js` 不在校验范围内**：它是浏览器半边，坏了只让面板白屏、不会让插件消失。这是刻意的边界，由 `test/install.mjs` 的「`client.js` 写坏也必须装成功」断言钉住；要改这条边界得先改契约再改测试。
- **打 tag 之前 `scripts/check-changelog-completeness.mjs` 的 F3 必然是红的**：它要求「CHANGELOG 顶部版本 == `package.json` 版本 == 最新 tag」，而本仓库最新 tag 仍是 `v1.14.0`。这不是回归，打完 `v1.15.0` tag 后该判据才成立。

---

## [1.14.0] - 2026-12-11

这一版修的是**装不上**：任何全新 clone 都跑不通安装器。

实测（仓库里没有 `apps.json`，也就是全新 clone 的唯一状态）：

```text
[ok]   已创建 junction：…node_modules/@local/dsh-git-tree → 仓库
[fail] 安装失败：回读校验失败：… 解析不到 apps.json / client.js，链接无效
[ok]   已移除本次创建的目录链接
RESULT=failed
```

临时新建一个 `apps.json` 再跑 → `RESULT=ok`。**有没有这个文件，直接决定安装成败。**

根因在回读校验：它要求链接里**同时**有 `apps.json` 与 `client.js`。而 `apps.json` 是每个人自己的配置，`.gitignore` 排除，仓库只保留脱敏的 `apps.example.json`，Host 缺它时会回退。于是这条校验等价于「新用户一律装不上」。

之所以长期没被发现：desktop profile 之前能装上，是因为仓库里恰好残留了一份 `apps.json`（v1.12.1 修掉的「测试泄漏夹具」）。残留一删，安装立刻坏 —— **这个 bug 被另一个 bug 遮住了**。

### Added

- **`test/install.mjs`**：`scripts/install.mjs` 此前一份测试都没有。新测试全程用 `--dsh-home <mkdtemp 临时目录>`，绝不碰 `~/.dsh`；核心回归断言就是「**没有 `apps.json` 时安装必须成功**」。

### Changed

- **回读校验改为 `client.js` + `index.js`（另加 `package.json`）**：两个半边证明链接真的指向 GitTree 仓库；`package.json` 证明它是个 npm 包；**不再检查 `apps.json`** —— 它是配置，不是标志物。
- **报错逐个列出缺失的文件名**：原来只说「解析不到 apps.json / client.js」，排查时定位不到到底缺哪个。
- **备份生命周期**：安装成功时删掉本次运行自己创建的 `package.json.bak-<时间戳>`；失败回滚时保留并打印路径；**不删别人的 `.bak-*`**。
- **`docs/ARCHITECTURE.md` 新增第 22 节「安装器的校验不该依赖用户配置」**：现象、根因、被另一个 bug 遮住的原因、正确的不变量、备份生命周期、教训。
- **`docs/APPS.md` 未改**：本版没有 HTTP 接口或 `apps.json` 字段变化，无可写内容，不为对齐版本号而凑改动。
- **`package.json` 的 `test` 脚本末尾追加 `&& node test/install.mjs`**，新测试进入 `npm test`；原有命令一条没动。
- **`package.json` 从 `1.13.0` 升到 `1.14.0`**。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node -e "console.log(require('./package.json').version)"` → `1.14.0`；`package.json` 的 `scripts.test` 含 `test/install.mjs`。
- 文档自检：`CHANGELOG.md` 含 `[1.14.0]` 段且位于 `[1.13.0]` 之前；`docs/ARCHITECTURE.md` 含「安装器的校验」一节。
- 文档自检：`git diff -- package.json` 只有 `version` 一行和 `test` 脚本一行，别的键一个没动。
- 本节只记录文档与版本号的改动。安装器的实现与新增测试都属实现侧，不在本节声明，也没有为它们编造运行结果。

### 已知限制

- **`.bak-*` 只在本次运行范围内清理**：安装成功只删本次自己创建的那一个备份，历史遗留的 `package.json.bak-*` 仍需人工判断后手动删除 —— 脚本分不清哪些是别人的、哪些还有回滚价值，所以不自动删。
- **打 tag 之前 `scripts/check-changelog-completeness.mjs` 的 F3 必然是红的**：它要求「CHANGELOG 顶部版本 == `package.json` 版本 == 最新 tag」，而 `v1.14.0` tag 还没打（仍是 `v1.13.0`）。这不是回归，打完 tag 后该判据才成立。
- **`npm test` 现在会跑 `test/install.mjs`**：版本号与新测试在同一次改动里落地；若只取 `package.json` 不取新测试文件，`npm test` 会因找不到文件而失败。
- **安装器会重排 `package.json` 的缩进**：改写走 `JSON.stringify(next, null, 2)`，所以紧凑格式的 profile 会被归一化成 2 空格。键与顺序都不变，只有空白变 —— **属于已知行为，不是 bug**。
  这一点是验收时才发现的：原来的往返断言写的是「字节完全一致」，而它只在测试夹具恰好本身就是 2 空格格式时成立，把重排遮住了。现改为断言**语义一致 + 键序一致**，并单独加一条用例用单行 JSON 把重排行为钉住（33 条断言）。

## [1.13.0] - 2026-12-11

这一版修的是**看不见的滞后**：`/git-tree/health` 只报「自己加载时的版本」，从不跟磁盘比一下。

实测了一例：

```text
磁盘 package.json : 1.12.1
运行中 /health    : {"version":"1.9.0","source":"example","count":3}
```

差了 3 个版本 —— v1.10.0 的回合耗时、v1.11.0 的归一化压力、v1.12.x 全都不在运行实例里。面板一个字都不提需要重启：用户读了文档说有新功能，打开面板找不到，只会以为坏了。

根因是 `VERSION` 是模块加载时算出的常量，之后再不重读，也没有任何代码拿它和磁盘现值比较。

### Added

- **`/git-tree/health` 新增 `repoVersion`**：每次请求都现读磁盘 `package.json` 的版本号，读不到为 `null`。
- **`/git-tree/health` 新增 `stale`**：`repoVersion` 与 `version` **都非 `null` 且不相等**时为 `true`，否则为 `false`；任一为 `null` 时是 `false` —— 不知道就别喊，误报比不报更伤信任。
- **面板在 `stale === true` 时于工具栏下方显示一条可关闭提示**：「插件已更新到 X，重启 DSH 后生效（当前 Y）」。关闭状态按 `repoVersion` 记键，所以下次真的升到新版本时会重新提示。

### Changed

- **`version` 的语义一个字都没改**：仍然是「加载时的版本」。新字段只是把磁盘现值并排放上去，不改旧字段含义，老结构照读不误。
- **`docs/APPS.md`**：`/git-tree/health` 的响应说明补 `repoVersion` / `stale`，写清两者与 `version` 的关系、`null` 时的取值，以及动机（插件是软链安装的，不重启 DSH，Host 侧改动不生效）。
- **`docs/ARCHITECTURE.md` 新增第 21 节「版本不一致：为什么 /health 要报两个版本」**：现象、根因、为什么 `repoVersion` 必须现读、为什么 `null` 时 `stale` 是 `false`、为什么它是布尔诊断而不是指标、关闭记忆为什么按版本号记键。
- **`package.json` 从 `1.12.1` 升到 `1.13.0`**。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node -e "console.log(require('./package.json').version)"` → `1.13.0`；`CHANGELOG.md` 含 `[1.13.0]` 段且位于 `[1.12.1]` 之前；`docs/APPS.md` 含 `repoVersion` 与 `stale`。
- 文档自检：`git diff -- package.json` 只有 `version` 一行改动，别的键一个没动。
- 本节只记录文档与版本号的改动。Host 侧两个字段的实现、面板提示的渲染与关闭记忆都属实现侧，不在本节声明，也没有为它们编造截图。

### 已知限制

- **面板提示要浏览器侧刷新才看得到**：面板是一次加载下来的，没有推送通道。Host 侧改了响应结构，也要等页面刷新或重开面板才会拿到新字段。
- **Host 侧的 `repoVersion` / `stale` 本身要重启后才存在**：升级到 1.13.0 之前跑着的旧实例，`/health` 里根本没有 `stale`，面板也就无从提示。于是有个天然的先后顺序矛盾 —— **「第一次发现不一致」这件事反而要等重启过一次才准**。这个功能真正开始干活，是从下一次跨版本升级起（例如 1.13.0 → 1.14.0）。
- **`stale` 只比版本号字符串**：同一版本号下改的代码它看不出来（开发时很常见），本地把软链指回旧代码也同样是 `false`。它提醒「该重启了」，不保证「运行的就是磁盘那份」。

---

## [1.12.1] - 2026-12-11

这一版没有新功能，只有一个修：**测试会覆盖用户的真实配置**。

一个进程正在跑 `test/apps-host.mjs` 时，另一个进程也跑了 `npm test`（里面含同一个测试）。事后 `/health` 报回来的是测试夹具：

```text
apps 数: 9   ids: github,solidworks,forma,lancer,workspace,terminal,lceda,jlc,badurl
```

`badurl` 是 v1.12.0 新加的测试夹具，真实配置只有 8 条 —— 一眼就能看出 `apps.json` 被覆盖了。

### Added

- **跨进程锁 `apps.json.lock-hosttest`**：用 `writeFileSync(..., { flag: 'wx' })` 获取。`wx` 是「不存在才创建」，由内核保证原子，两个进程只有一个能成功。零依赖，不需要锁服务。
- **残留锁的 pid 检测**：锁里写持有者 pid，用 `process.kill(pid, 0)` 探测 —— 返回 `true` 或抛 `EPERM` 视为活着（exit 0）；抛 `ESRCH` 视为死锁残留，警告后删锁并重试一次。
- **中断路径也释放锁**：除了原有的 `process.on('exit')` 里的 `restoreConfig()`，另挂 `SIGINT` / `SIGTERM`。

### Changed

- **并发跑同一个测试时不再互相竞争，而是「这一次跳过」**：拿不到锁时打印说明并 **exit 0**。并发不是错误，判红只会让并行 CI 分片互相误伤。
- **`package.json` 从 `1.12.0` 升到 `1.12.1`**。
- **`docs/ARCHITECTURE.md` 新增第 20 节「测试的并发保护：为什么用一个锁文件」**：事故现象、根因、为什么用 `flag: 'wx'`、为什么 exit 0 不是 exit 1、pid 探测的三种返回，以及那条更重要的教训。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node -e "console.log(require('./package.json').version)"` → `1.12.1`；`CHANGELOG.md` 含 `[1.12.1]` 段且位于 `[1.12.0]` 之前；`docs/ARCHITECTURE.md` 含「并发保护」一节。
- 本节只记录文档与版本号的改动。锁的实现、并发跑两次的实测、以及回退验证都属实现侧，不在本节声明，也没有为它们编造截图。

### 已知限制

- **用户真实的 `apps.json` 可能早就被覆盖过**：全盘搜索只剩两份 `apps.json`，都是夹具内容（含 `tmp-host-fixture` 路径），日期是 12 月 10 日。本次修复防的是未来，**已丢失的配置恢复不回来**。
- **锁只保护 `test/apps-host.mjs` 这一个文件**：它不阻止别的脚本写 `apps.json`，也不阻止两个进程写同一份 `settings.json` 之类的文件。约定是「同一个可变文件只能有一个写者」，锁只是这条约定的兜底。
- **死锁重试只做一次**：拿锁的进程如果刚好在探测与重试之间退出，这次仍然会跳过；不做无限重试。
- **发布流程还差一步**：`npm run changelog` 的 F3 判据要求「CHANGELOG 顶部版本 == `package.json` == 最新 git tag」，本仓库最新 tag 还是 `v1.12.0`，在 `v1.12.1` tag 打上之前这条会红。这是 tag 缺口，不是文档缺口。

---

## [1.12.0] - 2026-12-11

这一版**没有新功能**。它的起点是一件不太好看的事：连续三个「下一步该做什么」的候选，全被真实数据否决了，一行界面都没写。

### 三个被数据否决的方向

| 候选 | 实测 | 否决理由 |
| --- | --- | --- |
| 按项目分组 | 8 个项目组里只有 2 个真承载工作（605 / 164 个会话），另两个各 ≤3 个 | 做出来就是一张两行的表 |
| 覆盖缺口提示 | 原假设「用户不知道 773 个会话只统计了 200 个」**是错的** | `sessionsShown` 已经在显示「显示 N / 共 773」，`sessions-partial` / `sessions-missing` 都已存在 |
| 工具密集度 | 73 个取值，与 `pressure` 相关 −0.125（不冗余） | **被子 Agent 会话污染**：子 Agent 平均 14.7、最高 26.4；主会话平均 12.9、最高 16.7 |

另外两个方向是用测量排除的，不是猜的：**性能** —— `buildRelayTree` 在 10000 个节点下只要 4.8ms，不是瓶颈；**安全** —— `sessionId` 已有 `SESSION_ID_RE = /^[A-Za-z0-9._-]+$/` 白名单 + `resolve().startsWith(root + sep)` 前缀比对，路径穿越已经防住。

### 换了方法：去看「哪些代码从没被执行过」

零依赖（Node 内置的 `NODE_V8_COVERAGE`，没有装 c8）实测：

```text
index.js    函数 115，从未执行 12（10%）
client.js   函数 385，从未执行 119（31%）
```

`client.js` 的 31% 是正常的 —— 大半是 React 事件处理器，vm 冒烟测试里跑不到，不值得当 KPI 去压。`index.js` 的 12 个里有两个是真盲区：

- **`openUrl` 的 scheme 白名单（安全）**：`docs/SECURITY.md` 把「任意 http(s) 页面被打开」列为资产，唯一防线就是 `if (!/^https?:\/\//i.test(url)) return false` 这一行 —— **它从未被测试执行过**。有人把这行重构掉，`file://` 或 `javascript:` 就会被当成「打开网页」执行，而没有任何测试会变红。根因是 fixture 里 url 类 app 没有 `projects`，永远走不到那里。
- **`toolArgsRaw` 的 `data.args` 对象兜底**：真实数据走 `data.arguments`（JSON 字符串），所以 `data.args` 是对象时那行 `safeStringify(data.args)` **一次没跑过**。

### Added

- **没有新增任何面向用户的指标或字段**：`/git-tree/*` 的路由、请求参数、响应结构、面板全部不变。这一版是工程改进，不是功能。
- **`scripts/coverage.mjs`**（新，零依赖）：跑三个测试，再用 V8 coverage 报出 `index.js` / `client.js` 的「从未执行函数」清单。**它明确不是 CI 闸门** —— 不设阈值，覆盖率不达标也不返回非零。是体检，不是门禁。
- **`npm run coverage`**：上面这个脚本的包命令。

### Changed

- **测试**：补了两条 —— `openUrl` 的 scheme 白名单（`file://` / `javascript:` 必须 400 `bad-target`，`https://` 正常 200）、`toolArgsRaw` 的 `data.args` 对象兜底。属实现侧，本节不声明它们是否全绿。
- **文档**：`docs/ARCHITECTURE.md` 新增第 19 节「覆盖率体检：用 Node 内置 V8 coverage」，写清为什么不用 c8、`NODE_V8_COVERAGE` 的路径坑、实测数字，以及「`client.js` 的高比例是正常的」这条判断。
- **版本号**：`package.json` 从 `1.11.0` 升到 `1.12.0`。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node -e "const p=require('./package.json'); console.log(p.version, p.scripts.coverage)"` → `1.12.0 node scripts/coverage.mjs`。
- 文档自检：`CHANGELOG.md` 含 `[1.12.0]` 段且位于 `[1.11.0]` 之前；`docs/ARCHITECTURE.md` 含「覆盖率体检」一节。
- 本节只记录文档与版本号的改动。`scripts/coverage.mjs` 的实现、补的两条测试、以及「注释掉正则守卫后新断言会变红」那次回退验证都属实现侧，不在本节声明，也没有为它们编造截图。

### 已知限制

- **`client.js` 的 31% 不适合降到接近 0**：React 事件处理器要在真浏览器里点击才触发。把它当指标刷，只会写出一堆为覆盖率而测的断言。
- **它只测「函数跑过没有」，不测「跑得对不对」**：一个函数被执行过，不代表它的边界都被验证过。
- **补的两条测试只锁住这两条防线**：`openUrl` 的白名单、`data.args` 的兜底不会被静默删掉；别处的盲区还没扫。
- **发布流程还差一步**：`npm run changelog` 的 F3 判据要求「CHANGELOG 顶部版本 == `package.json` == 最新 git tag」，本仓库最新 tag 还是 `v1.9.0`，在 `v1.12.0` tag 打上之前这条会红。这是 tag 缺口，不是文档缺口。

---

## [1.11.0] - 2026-12-11

这一版原本的题目是**横向整合视图**：把压缩、派发、耗时三个指标交叉起来，回答「这个会话为什么慢」。**在写任何界面之前，先测了相关性** —— 并行度 vs 中位回合耗时 `r = 0.029`（n=12），派发次数 vs 中位回合耗时 `r = −0.199`（n=14）。两个系数都接近零，任何「因为并行度低所以慢」的结论都是编出来的，所以这个点子被放弃，一行界面都没写。

真正要补的缺口在另一个地方：`burn` 看不见「谁最吃力」。`burn` 的权重是 `0.5*records + 0.3*compactions + 0.2*toolCalls`（各自除以最大值），`0.5*records` 占半壁，它偏向**最长**的会话；原始压缩次数同样误导。实测本机 191 个会话：

| 会话 | 记录 | 压缩 | 每千条压缩 | `burn` | `burn` 名次 |
| --- | --- | --- | --- | --- | --- |
| PCB挂件 | 6679 | 562 | **84.1** | 53 | **第 5** |
| 19ddb793 | 12604 | 439 | 34.8 | 70 | 第 4 |
| 视频账号矩阵 | 16879 | 361 | 21.4 | **81** | **第 1** |
| 贴片机 CLI | 18552 | 37 | 2.0 | 72 | 第 3 |

PCB挂件的上下文压力是视频账号矩阵的 **4 倍**，`burn` 把它排第 5；562 vs 37 看着差 15 倍，按记录归一化后其实差 **42 倍**。一句话：**`burn` 回答「谁最大最忙」，不回答「谁最吃力」。**

### Added

- **`/git-tree/sessions` 的 `sessions[]` 新增 `pressure`**（number | null，1 位小数）= 每千条记录的压缩次数：`round(compactions / records * 1000 * 10) / 10`。`records` 为 `null` 或 `0` 时是 `null`，**不是 0** —— 分母不存在，压力无从谈起。
- **新增 `pressureHeavy`**（布尔）：`pressure !== null && pressure >= 20`。阈值**只设一档**，因为本机 191 个会话的实测分布有断层 —— `[0 … 2.6]` 之后直接跳到 `[21.4, 34.8, 84.1]`，20 落在断层中间；2.6–21.4 之间是空的，硬造一个「中等」档等于编数据。
- **新增排序键 `?sort=pressure`**：`null` 照旧排末尾（不论 `desc` / `asc`）。
- **面板**：会话行显示 `84.1 /千条`，`heavy` 时用警示色；`pressure` 为 `null` 或 `0` 时不渲染那一格。

### Changed

- **文档**：`docs/APPS.md` 的 `sessions[]` 投影补 `pressure` / `pressureHeavy`（写明 `records` 为 `null` 或 `0` 时 `pressure` 为 `null`）、排序键补 `pressure`，并新增「为什么不用压缩次数直接排」用 562 vs 37 → 84.1 vs 2.0 说明次数被会话长度污染；`docs/ARCHITECTURE.md` 新增第 18 节「归一化压力：burn 看不见的那一半」（权重结构为什么偏向长会话、归一化的必要性、为什么阈值只设一档、以及被相关系数否掉的横向整合视图）。
- **版本号**：`package.json` 从 `1.10.0` 升到 `1.11.0`。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node -e "console.log(require('./package.json').version)"` → `1.11.0`；`CHANGELOG.md` 含 `[1.11.0]` 段且位于 `[1.10.0]` 之前。
- 文档自检：`docs/APPS.md` 同时出现 `pressure` / `pressureHeavy` / `sort=pressure`；`docs/ARCHITECTURE.md` 含「归一化压力」一节。
- 本节只记录文档与版本号的改动；`pressure` 的派生、`/sessions` 字段与面板展示属实现侧，不在此声明，也没有为它们编造截图。

### 已知限制

- **阈值 20 只在本机 191 个会话的样本下校准过**：它照着断层位置定，不是通用常数。别的机器压缩习惯不同，断层可能在别处；要换阈值，先重新量一遍分布。
- **没有「中等」档，是数据的结论而不是遗漏**：2.6–21.4 之间没有样本，造一档出来就是无据可依的中间态。
- **`pressure` 说不了原因**：每千条压缩高，可能是上下文真的大，也可能是压缩策略激进，插件只报这个比值。
- **发布流程还差一步**：`npm run changelog` 的 F3 判据要求「CHANGELOG 顶部版本 == `package.json` == 最新 git tag」，本仓库还没有 `v1.11.0` tag，在 tag 打上之前这条会红。

---

## [1.10.0] - 2026-12-11

v1.6.0–v1.8.0 把「压缩」这条线讲完了（切掉多少 → 加速还是收敛 → 有效还是空转），v1.9.0 讲了「派发结构」，但**整棵树一直没有时间刻度** —— 行数、tokens、批次都数得出来，唯独看不出哪一轮慢。回看一次久远的会话，最想知道的就是「**哪一轮卡住了**」。

实测本机几个大会话，中位耗时的档位跨度是 **10 分钟 → 2.3 小时**（8 个不同取值），最长单轮从 3 秒到 8.3 小时，区分度很大：

| 会话 | 回合数 | 中位耗时 | 最长单轮 | 会话跨度 |
| --- | --- | --- | --- | --- |
| 29.0 MB | 66 | 19 分钟 | 2.8 小时 | 70.1 小时 |
| 23.9 MB | 44 | 33 分钟 | **8.3 小时** | 58.9 小时 |
| 23.4 MB | 22 | 1.5 小时 | 5.8 小时 | 73.9 小时 |
| 22.0 MB | 65 | 11 分钟 | 3.9 小时 | **140.1 小时** |

第二行最能说明问题：中位 33 分钟不算离谱，但**有一轮花了 8.3 小时**。没有时间刻度时，这一轮和别的回合在树上长得一模一样；有了耗时，面板上能直接指着那一行说「这一轮花了 8 小时」，还能一键跳到最慢那一轮。

### Added

- **`/git-tree/history` 的 `turn-end` 节点新增 `durationMs`**（Host）：`turn/end` 的 `time` 减去同 `turn` 的 `turn/start` 的 `time`（正数整数毫秒）。`mapRecords()` 原先只处理 `turn/end`，这一版补了 `turn/start` 分支 —— **不建节点**，只存 `{ turn → time }` 的 Map 用来配对。配对不到 `turn/start`（或时间差不是正数）时**不写这个键**（不是 0、不是 null）。
- **`/git-tree/stats` 响应新增 `turns`**（Host）：7 个键 —— `count`（配到耗时的回合数）、`medianMs`（中位耗时，排序后取 `arr[floor(n/2)]`，不插值）、`maxMs` / `maxTurn`（最长单轮与其轮次）、`minMs`、`spanMs`（会话跨度 = 最后一个 `turn/end` − 第一个 `turn/start`）、`comparable`（`count >= 3`）。`count === 0` 时 `medianMs` / `maxMs` / `maxTurn` / `minMs` / `spanMs` 全为 `null`（不伪造 0）；会话读不到、解不动时整个 `turns` 为 `null`。
- **面板**：`formatDuration` 把毫秒变成 `14 秒` / `19 分钟` / `2.8 小时`（0 与非法值显示空串）；回合行带耗时，没有 `durationMs` 时**逐字退回旧文案**；`buildRelayTree` 新增 `slowestTurn` / `slowestSeq`，底部新增 `data-gt="slowest-turn"`「最慢一轮：第 17 轮，2.8 小时」，可点击跳到那一行。

### Changed

- **文档**：`docs/APPS.md` 的 `turn-end` 节点补 `durationMs`（写明配对不到 `turn/start` 时该键不存在），路由表补 `turns`，新增「`/git-tree/stats` 的 `turns`」写清 7 个键、`null` 条件与中位数口径；`docs/ARCHITECTURE.md` 新增第 17 节「回合耗时：给树装上时间刻度」（为什么之前只处理 `turn/end` 不够、为什么不给 `turn/start` 建节点、为什么中位数不插值、为什么配不到不写 0）。
- **版本号**：`package.json` 从 `1.9.0` 升到 `1.10.0`。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node -e "console.log(require('./package.json').version)"` → `1.10.0`；`CHANGELOG.md` 含 `[1.10.0]` 段且位于 `[1.9.0]` 之前。
- 文档自检：`docs/APPS.md` 同时出现 `durationMs` / `medianMs` / `turns`；`docs/ARCHITECTURE.md` 含「回合耗时」一节。
- 本节只记录文档与版本号的改动；`turn/start` 配对、`/stats` 的 `turns` 字段、面板展示属实现侧，不在此声明，也没有为它们编造截图。

### 已知限制

- **`durationMs` 只在能配对到 `turn/start` 时才有**：会话被压缩修剪过之后，早期的 `turn/start` 可能已经不在窗口里，那种回合就没有耗时。这不是 bug，是数据缺失 —— 面板**不显示**而不是显示 0。
- **中位数是取整口径，不是统计学常数**：排序后取 `arr[floor(n/2)]`，偶数样本落在偏大的那个（100 / 200 / 300 / 400 给出 300）。要的是可复现，不是插值。
- **`comparable: false`（`count < 3`）时不该拿它下结论**：3 轮以下的样本，一轮异常就能让中位耗时跳一档；此时 `medianMs` 仍是真数字，只是不该用来比较会话。
- **发布流程还差一步**：`npm run changelog` 的 F3 判据要求「CHANGELOG 顶部版本 == `package.json` == 最新 git tag」，本仓库还没有 `v1.10.0` tag，在 tag 打上之前这条会红。

---

## [1.9.0] - 2026-12-11

这一版原本的题目是「子 Agent 协作质量」：派发失败率、`wait_agent` 空转率，做一个能回答「协作好不好」的分。**但在写任何代码之前，先用本机真实会话做了普查，四个候选全部不达标。**

| 候选 | 实测 | 否决理由 |
| --- | --- | --- |
| 派发失败率 | 0–7%，10 个会话里 7 个是 0% | 区分度太差，做出来永远显示「良好」 |
| `wait_agent` 空转率 | 74 次调用，**0 条 tool/result** | 它是 harness 侧的阻塞工具，不产生结果记录，**根本不可测** |
| catalog 的 `mode` | 345 条全是 `continuable` | **恒定值**，没有信息 |
| catalog / 派发比 | 319 : 345（108%） | 两者**不是一一对应**，比值语义不成立 |

一个指标只要永远给出同一个答案，它就不是指标，是装饰。普查只花一个脚本扫真实数据的成本，却避免了一个假度量被做进产品 —— 这是这一版最实质的内容。

最终交付换成**结构量**：把派发按 `turn:step` 分组，同一个助手步里发出多个就是并行。实测并行度跨度 0%–100%，是客观事实且真的在变：

| 会话 | 派发 | 批次 | 并行批次 | 并行度 | 最大并发 |
| --- | --- | --- | --- | --- | --- |
| 29.0 MB | 6 | 3 | 3 | 100% | 2 |
| 17.9 MB | 67 | 40 | 18 | 45% | 4 |
| 23.9 MB | 89 | 79 | 8 | 10% | 4 |
| 11.8 MB | 5 | 5 | 0 | 0% | 1 |

约 23.9 MB 的会话派发 89 次、只有 10% 并行、`wait_agent` 被调 74 次 —— 墙钟时间花在一次次等待上，这个结构在数据里看得见；同一张表里约 29 MB 的会话只派 6 次但 100% 并行。**并行还是串行取决于任务**，插件只把结构说清楚，不给「好 / 坏」评分。

### Added

- **`/git-tree/stats` 响应新增 `dispatch`**（Host）：8 个键 —— `count`（派发数）、`batches`（派发落入的助手步数，按 `turn:step` 分组）、`parallelBatches`（一次发 ≥2 个的批次数）、`parallelism`（0..100 整数；`batches === 0` 时为 `null`）、`maxConcurrency`（最大单批派发数；`count === 0` 时为 `null`）、`waitCalls`（`wait_agent` 调用次数）、`waitPerDispatch`（1 位小数；`count === 0` 时为 `null`）、`comparable`（`count >= 3`）。会话读不到、解不动时整个 `dispatch` 为 `null`（不伪造零值）。
- **四个候选指标经普查否决，未进入代码**：派发失败率、`wait_agent` 空转率、catalog 的 `mode`、catalog / 派发比。否决理由见上表 —— 其中 `wait_agent` 是**不可测**（74 次调用 0 条 tool/result），不是「数据不够」。

### Changed

- **文档**：`docs/APPS.md` 路由表补 `/git-tree/stats` 的 `dispatch`，新增「`/git-tree/stats` 的 `dispatch`」写清 8 个键与各自 `null` 的条件，并单列「为什么没有失败率 / 空转率」把四个候选的实测否决理由记下来；`docs/ARCHITECTURE.md` 新增第 16 节「派发结构：为什么最后只做了并行度」（普查否决表、「恒定值的指标不是指标」、并行度的 `turn:step` 定义、为什么不做价值判断、一个真实会话）。
- **版本号**：`package.json` 从 `1.8.0` 升到 `1.9.0`。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node -e "console.log(require('./package.json').version)"` → `1.9.0`；`CHANGELOG.md` 含 `[1.9.0]` 段且位于 `[1.8.0]` 之前。
- 文档自检：`docs/APPS.md` 同时出现 `parallelism` / `comparable` / `wait_agent`；`docs/ARCHITECTURE.md` 含「派发结构」这一节。
- 本节只记录文档与版本号的改动；`dispatch` 的派生逻辑、`/stats` 的字段实现、面板展示属实现侧，不在此声明。

### 已知限制

- **并行度不是质量分**：它只数结构（几步发了几个、几批是多发），并行还是串行取决于任务。要拿它评比会话，必须自己带上任务类型，插件不替你做这个判断。
- **失败率 / 空转率是缺席，不是遗漏**：四个候选的实测结果写在上表，`wait_agent` 连 tool/result 都不产生 —— 缺的是可测性，不是工作量。
- **`comparable: false`（`count < 3`）时不该拿它下结论**：3 次派发以下的样本，一个批次就能让并行度从 0% 跳到 100%。
- **发布流程还差一步**：`npm run changelog` 的 F3 判据要求「CHANGELOG 顶部版本 == `package.json` == 最新 git tag」，本仓库还没有 `v1.9.0` tag，在 tag 打上之前这条会红。

---

## [1.8.0] - 2026-12-11

1.7.0 的「压缩节奏」能看出压缩在加速，但那可能是**上下文真的在涨**（未必是坏事），也可能只是**压缩在空转**（明确是坏事）。两个完全不同的诊断，节奏本身分不出来 —— 它只有间隔，没有收益。这一版补上收益这一维：把成功率、节奏、token 收益三者合起来，判出五个结论。

核心反例是本机一个约 22 MB 的会话：压缩 **100% 成功**、节奏 `accelerating(2.8)`。只看成功率全成功，只看节奏「也许上下文涨得快」。但它的**token 收益比只有 0.2** —— 每次切掉的东西不到早期的一半。**机器在转，没有产出。** 这才是这一版要能说出口的那句话。

实测本机五个大会话，五种结论都出现过，指标有区分度：

| 会话 | 成功率 | 节奏 | token 比 | 结论 |
| --- | --- | --- | --- | --- |
| 29.0 MB | 90% | accel 2.4 | 0.7 | steady |
| 23.9 MB | **60%** | accel 7.6 | 0.4 | **failing**（成功率先触发） |
| 23.4 MB | 90% | slowing 0.6 | 1.3 | **healthy** |
| 22.0 MB | **100%** | accel 2.8 | **0.2** | **churning** |
| 16.5 MB | 50% | steady 1.4 | 1.0 | **failing** |

第三行与第四行是重点：**23.4 MB 是健康的**（压缩变少、每次切得更多），**22.0 MB 是空转的**（压缩全成功、但收益只剩 20%）。这个指标不是「永远报警」。

### Added

- **`compactionEffectiveness(startList, tokenList, rhythm)`**（两个半边各一份，规则完全相同）：返回 `successRate`（summary 数 ÷ start 数，2 位小数）、`tokenRatio`（后半程平均切掉 tokens ÷ 前半程平均值，1 位小数）、`firstTokens` / `secondTokens`、`verdict`（`unknown` / `failing` / `churning` / `healthy` / `steady`）、`comparable`。判据按优先级**命中即止**：`startCount < 6` → `unknown`；`successRate < 0.7` → `failing`；`tokenRatio === null` → `unknown`；节奏 `accelerating` 且 `tokenRatio < 0.7` → `churning`；`tokenRatio >= 1.0` → `healthy`；否则 `steady`。
- **`/git-tree/stats` 响应新增 `effectiveness`**（Host）：与 `rhythm` 同一次扫描产出，从整份磁盘历史算；会话读不到、解压失败时为 `null`（不伪造零值）。`tokens` 先按 `seq` 升序再切前后两半 —— 多文件拼接时行顺序不保证等于 `seq` 顺序，乱着切会把两半算歪。
- **`failing` 与 `churning` 分开报**：前者是压缩开始了却没产出摘要，要看**压缩本身为什么失败**；后者是压缩都成功了、但每次切得越来越少，要看**上下文增长是不是快过了压缩能力**。两者的处置方向不同，合成一档就丢失了这条区别。

### Changed

- **文档**：`docs/APPS.md` 路由表补 `/git-tree/stats` 的 `effectiveness`，新增一小节写清六个键、`verdict` 五个取值与优先级、以及「`comparable: false` 时界面不显示（不猜）」；并**明确写出 `tokenRatio` 与 `rhythm.ratio` 方向相反** —— 一个「越大越有效」（第二次/第一次），一个「越大越频繁」（第一次/第二次），各自读起来都是「越大越好」，混用就会读反。`docs/ARCHITECTURE.md` 新增第 15 节「压缩有效性：区分『上下文在涨』与『压缩在空转』」（为什么节奏不够、为什么必须组合三个量、为什么成功率优先级最高、为什么阈值是 0.7 与 1.0）。
- **版本号**：`package.json` 从 `1.7.0` 升到 `1.8.0`。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0。
- 文档自检：`node -e "console.log(require('./package.json').version)"` → `1.8.0`；`CHANGELOG.md` 含 `[1.8.0]` 段且位于 `[1.7.0]` 之前。
- 文档自检：`docs/APPS.md` 同时出现 `effectiveness` / `churning` / `comparable` 与六个键名；`docs/ARCHITECTURE.md` 含「压缩有效性：区分」这一节。
- 本节只记录文档与版本号的改动；`compactionEffectiveness` 的判档、`/stats` 的 `effectiveness` 字段、面板文案这些**运行时行为**属实现侧，不在此声明，也没有为它们编造截图。

### 已知限制

- **阈值是冻结的朴素判断**：0.7 / 1.0 不追求统计显著性，也没有按会话规模分层。要改必须两个半边一起改，否则同一会话在两处会给出不同 `verdict`。
- **样本不足就不显示**：`startCount < 6` 或算不出 `tokenRatio` 时 `comparable` 为 `false`，界面整行不出现 —— 在 3 次压缩上编一个「有效性」比不显示更糟。
- **`tokenRatio` 需要可用的 token 数 `>= 6`**：旧 Host 产出的 summary 可能没带 `shadowedTokenCount`，那种会话会落到 `unknown`，不是「收益为 0」。
- **`successRate` 的 1.0 有两种来源**：一次压缩都没开始时按 1 算（「没发生」不是「失败」），此时由 `startCount < 6` 兜成 `unknown`；把它当「压缩全部成功」的下游要自己再看 `startCount`。
- **发布流程还差一步**：`npm run changelog` 的 F3 判据要求「CHANGELOG 顶部版本 == `package.json` == 最新 git tag」，本仓库还没有 `v1.8.0` tag，在 tag 打上之前这条会红。

---

## [1.7.0] - 2026-12-11

1.6.0 让 compaction 行说出了「切掉多少 tokens」—— 但那是**单次快照**。真正说明问题的是**节奏**：压缩一次比一次密，说明上下文正在失控；间隔不变说明还稳得住。这一版把「间隔」接上屏幕，并让 Host 从整份磁盘历史算同一件事。

实测本机三个 23–29 MB 的真实会话，用来看阈值是否有区分度：

| 会话 | 前半程平均间隔 | 后半程平均间隔 | ratio | 判断 |
| --- | --- | --- | --- | --- |
| 29 MB | 319 条 | 151 条 | 2.1 | accelerating |
| 23.9 MB | 117 条 | 19 条 | 6.2 | accelerating |
| 23.4 MB | 215 条 | 299 条 | 0.7 | **steady（稳定，未达 slowing 阈值）** |

第三行是关键论据：那个会话的间隔涨了约 39%，但**没有**被判成 `accelerating` —— 这个指标不是「永远报警」。要判 `slowing` 得 `ratio <= 0.67`，也就是真的慢一倍半以上；两个阈值是对称的（`1 / 1.5 ≈ 0.67`），1.5 倍以内的变化算「没变」。

### Added

- **`compactionRhythm(seqList)`**（两个半边各一份，规则完全相同）：返回 `count`（压缩次数）、`trend`（`accelerating` / `steady` / `slowing` / `unknown`）、`ratio` / `firstAvg` / `secondAvg`。**`count < 6` 时返回 `unknown` 且三个数值键均为 `null`** —— 样本不足就不下判断，不猜。
- **面板底部「压缩节奏」**（面板）：新增 `data-gt="compact-rhythm"`，加速时「压缩在加速（间隔 319 → 151 条）」、稳定时「压缩节奏稳定（平均每 234 条）」、变慢时沿用同一句式给前后间隔；加速用警示色，其余用次要文字色。`unknown` 或样本不足时**整行不显示**（不显示「未知」占位）。
- **迷你火花线**（面板）：节奏文案旁边一条约 120×16 的内联 SVG，每个 compaction 一个竖条 —— 横向位置按该次的 `seq` 铺开，高度按那次切掉的 tokens 归一化；没有 tokens 数据时只画等高低线，表示「这里发生过压缩」。纯装饰（`aria-hidden`）。
- **`lastDiag` 新增 `compactTrend` 键**（面板）：值即 `trend`，便于排查时直接看判档结果。
- **`/git-tree/stats` 响应新增 `rhythm`**（Host）：从**整份磁盘历史**算，形状与面板那份同构；算不出来时为 `null`（不伪造零值）。

### Changed

- **文档**：`docs/APPS.md` 路由表补 `/git-tree/stats` 的 `rhythm`，并新增一小节写清形状、`trend` 四个取值、对称阈值，以及「`count < 6` 时是 `unknown`、`ratio` 为 `null`（不是 0）」；`docs/ARCHITECTURE.md` 新增第 14 节「压缩节奏：从快照到趋势」（快照的局限、比值语义、为什么用前后半程对比而不是线性回归、为什么 `count < 6` 不判断、为什么两个半边各算一份）。
- **版本号**：`package.json` 从 `1.6.0` 升到 `1.7.0`。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `扫描 33 个文件，0 条命中` / `PII clean`，exit 0。
- 文档自检：`node -e "console.log(require('./package.json').version)"` → `1.7.0`；`CHANGELOG.md` 含 `[1.7.0]` 段且位于 `[1.6.0]` 之前。
- 文档自检：`docs/APPS.md` 同时出现 `rhythm` / `accelerating` / `unknown`；`docs/ARCHITECTURE.md` 含「压缩节奏：从快照到趋势」。
- 本节只记录文档与版本号的改动；`compactionRhythm` 的判档、面板文案、火花线、`/stats` 的 `rhythm` 字段这些**运行时行为**属实现侧，不在此声明，也没有为它们编造截图。

### 已知限制

- **样本不足就不显示**：压缩少于 6 次的会话拿不到 `trend`（`/stats` 里是 `unknown`），面板底部也不会出现这一行 —— 这是刻意的：在 3 次压缩上编一个趋势比不显示更糟。
- **两个半边算的不是同一段历史**：面板只用当前窗口里的压缩事件，`/stats` 用整份磁盘历史。会话越大，同一个会话的两处结论越可能不同；要「整个会话」的判断就看 `/stats`。
- **间隔的单位是事件条数，不是时间**：`gaps` 是相邻两次压缩相隔多少条事件，不是分钟、也不是 token；会话被修剪后 seq 有缺口，缺口也会被算进间隔。
- **阈值固定**：0.67 / 1.5 是冻结算法的常量，不能配置。要改必须两个半边一起改，否则同一会话在面板与 `/stats` 上会给出不同判档。
- **发布流程还差一步**：`npm run changelog` 的 F3 判据要求「CHANGELOG 顶部版本 == `package.json` == 最新 git tag」，本仓库还没有 `v1.7.0` tag，在 tag 打上之前这条会红。
- **节奏可能把「压缩失败」读成「上下文失控」**：本机实测有会话出现 `compaction/start` 远多于 `compaction/summary`（一个 23.9MB 会话 360 次 start / 227 次 summary，**133 次没有产出摘要，占 37%**）。节奏是按 start 的 seq 算的，所以那种会话的「加速」可能真实含义是「压缩反复失败重试」，而不是「上下文增长更快」。两者的处置完全不同，看到加速时值得再看一眼 `compaction` 行里有没有大量没带 tokens 的条目。

---

## [1.6.0] - 2026-12-11

1.5.1 修的是「拿不到就报 null」，这一版回答的是**这个插件最初的问题**：会话到底被压缩了多少、每次切掉了什么。到 1.5.1 为止，面板上的 compaction 行只有一个灰色圆点 —— 没有切掉多少、没有切的是哪一段。而这些数据一直躺在磁盘上每一条 `compaction/summary` 里，五个版本没人读。

本机最大会话（29 MB / 30688 条记录）实测：**124 次压缩，合计切掉 3,883,428 tokens**，单次 6,134 – 72,674；另有 22 条 `compaction/prune`；`turn/end` 的 `reason.kind` 为 `completed` 64 / `interrupted` 1 / `aborted` 1。

### Added

- **`compaction` 节点带上真实代价**（Host）：`mapRecords` 里 `compaction/start` 建节点，同 `compactionId` 的 `compaction/summary` **按 id 配对富化**，补进 `tokens`（`shadowedTokenCount` 原值）/ `rangeStart` / `rangeEnd`（`shadowedRange`）/ `turn`。两者**不各建一个节点** —— 实测 134 个 start + 124 个 summary，正确产出约 134 个 compaction 节点，各建一个就是约 258 行噪声。找不到配对 start 的 summary 仍单独成节点，不丢数据。
- **`compaction/prune` 也产出 compaction 节点**（Host）：带 `tokens` 与区间，独立一条（它没有 `compactionId`）。
- **`turn-end` 节点**（Host）：`turn/end` 映射成 `{ kind:'turn-end', seq, time, turn, reason }`，`reason` 原样取 `data.reason.kind`。此前代码里的 `turn-error` 分支一直没有真实数据来源，这次找到了。
- **面板显示压缩代价**（面板）：新增纯函数 `formatTokens`（`6.1 万` / `61.4k` / `8,747`；0 与缺省给空串，不显示「0 tokens」）；compaction 行标题变成「压缩上下文 · 切掉 6.1 万 tokens」，detail 补「第 9–284 条」；`turn-end` 里只有 `interrupted` / `aborted` 上屏（按错误行渲染，错误导航能找到），`completed` 不上屏；底部统计追加「压缩共切掉 N tokens」，没有数据时不显示。

### Changed

- **文档**：`docs/APPS.md` 新增「`/git-tree/history` 里与上下文压缩有关的节点」小节 —— 两类节点的字段表、配对规则、以及**这些键可能缺省（Host 只写有的键，不写 `null`）**，消费方必须逐键判空、不能把缺省当成「切掉了 0 个 token」。`docs/ARCHITECTURE.md` 新增第 13 节「压缩的代价」（配对、正文不传、`completed` 不上屏三条取舍，以及「数据在磁盘上不等于用户看得见」这条判断）。
- **不传摘要正文**：`compaction/summary` 的 `summary` 单条约 9685 字，124 条合计约 1.2 MB。`/git-tree/history` 只带 token 数与 seq 区间，正文留在磁盘上 —— 这条路由是从磁盘读历史的桥，响应体大小直接决定翻页手感。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`，exit 0（全仓扫描 0 条命中）。
- 文档自检：`node -e "console.log(require('./package.json').version)"` → `1.6.0`；`CHANGELOG.md` 含 `[1.6.0]` 段且位于 `[1.5.1]` 之前；`docs/APPS.md` 同时出现 `turn-end` 与 `shadowedTokenCount`。
- 本节只记录文档与版本号的改动；`tokens` 配对、面板行文案、`turn-end` 分类这些**运行时行为**属实现侧，不在此声明，也没有为它们编造截图。

### 已知限制

- **旧 Host 的节点没有这些键**：v1.5.1 及更早的 Host 产出的 compaction 节点没有 `tokens` / `rangeStart` / `rangeEnd` / `turn`。面板在这种数据上退回原文案 —— 升级 Host 之前看不到任何代价数字，也不会显示成「0 tokens」。
- **`tokens` 是被切掉的原文 token 数，不是钱**：它衡量「这段历史有多大」，不换算成费用或耗时；`summary` 与 `prune` 描述的是两种不同收缩事件，同时存在时各自计数，不要把它们相加后当成「净省下的上下文」。
- **摘要正文取不到**：面板只有 token 数与区间，压缩摘要本身仍在磁盘上，界面里没有任何入口展开它。
- **发布流程还差一步**：`npm run changelog` 的 F3 判据要求「CHANGELOG 顶部版本 == `package.json` == 最新 git tag」，本仓库还没有 `v1.6.0` tag，在 tag 打上之前这条会红。

---

## [1.5.1] - 2026-12-11

1.5.0 解决「图太宽」，这一版修的是**自相矛盾**。本仓库从 1.3.0 起就立了一条原则：拿不到就报 `null`，**绝不伪造 0** —— `records` / `compactions` / `toolCalls` 一直是这么做的，代码里还专门写了注释。`burn` 却违反了它自己：三项统计都没算出来时，它照样返回 0。

### Added

- 无新增功能。这一版只修 `burn` 的语义与 `limit` 上限。

### Changed

- **未统计时 `burn` 返回 `null`**（Host）：三项统计全为 `null` 时，`burn` 返回 `null` 而不是 0。实测 `limit=500` 时返回 500 行，其中 455 行统计全空、`burn=0`（`scanned` 只有 45）——「没算出来」被当成了「这个会话很轻」。只有部分统计为 `null` 时，该项仍按 0 计入，其余照常算分。
- **`limit` 上限 500 → 200**（Host）：与扫盘统计上限 `SESSIONS_LIMIT = 200` 对齐。超出统计范围的行没有分数，返回它们只会堆出一片 `burn: null`。
- **面板会话视图不再把「未统计」画成 0 分**（面板）：`burn === null` 的行显示「未统计」并画灰色占位条；新增分档 `none`，与 `low` 分开 —— 真的算出 0 分仍是 `low`。
- **文档**：`docs/APPS.md` 同步三处 —— 响应字段说明里 `burn` 可为 `null`（未统计，不是 0 分）、`limit` 上限 200（与扫盘统计上限一致）、按 `burn` 排序时 `null` 行一律排末尾（`asc` / `desc` 都是）。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → 扫描 33 个文件、0 条命中、`PII clean`，exit 0。
- 文档自检：`package.json` 的 `version` 为 `1.5.1`；`CHANGELOG.md` 含 `[1.5.1]` 段且位于 `[1.5.0]` 之前；`docs/APPS.md` 同时出现 `burn` 与「未统计」。
- 本节只记录文档与版本号的改动；`burn: null`、`limit` 上限、面板 `none` 分档的运行时行为验证属实现侧，不在此声明。

### 已知限制

- **`burn` 可以是 `null` 了**：把它当数字用的下游（自写脚本、导出）要判 `null`，不能直接比较或相加。
- **`limit=500` 的老调用方会拿到更少**：现在一律按 200 夹紧，`truncated` 照样为 `true`。

---

## [1.5.0] - 2026-12-10

1.4.0 让面板回答「本机哪个会话最烧」，可它还是一个会话画一整张图。这一次解决图本身太宽的问题：**只看最近那段谁在干什么**。

### Added

- **顶栏「最近 6 个」开关**（英文 `Recent 6`，默认关闭）：打开后只显示主会话 + 最近在工作的 6 个子 Agent，其余泳道折叠隐藏，底部注明「只显示最近 6 个子代理（还有 N 个未显示）」。
- **「最近在工作的」三条判据**：还在跑的（`active`）优先；其次按结束时间倒序；仍相同则按原顺序 —— 稳定，不会因为重绘来回跳。主会话泳道永远保留，不占这 6 个名额。
- **后置过滤 + 重新编号**：先完整建树（分叉/合流照常算结构），再在显示层裁剪 —— 挑泳道因此改不了树的语义。保留的泳道重新编号（主会话仍是 0，其余 1..6），行上的泳道下标同步重映射，横向位置连续、不留空档。
- **导出跟随过滤**：Markdown / SVG / JSON 三种导出都跟随过滤后的数据，Markdown 头部注明「只显示最近 N 个子代理」。

### Changed

- **文档**：README 的「界面」一节补这个开关与一句设计理由（几十条泳道横向挤成一条线），版本徽章升到 1.5.0；`docs/DETAIL.zh.md` 与 `docs/DETAIL.md` 在「界面导览 / Panel tour」之后各加一节「泳道多时只留最近的 / Trimming lanes: Recent 6」，中英两版内容对应、各自成文。
- **默认行为不变**：开关关闭时与 1.4.0 完全一致，不新增持久化、不新增路由、不新增模型请求。

### Verified

- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`（exit 0），未命中本机绝对路径 / 用户目录 / token。
- 文档自检：`README.md`、`docs/DETAIL.md`、`docs/DETAIL.zh.md` 里引用的本地图片逐条 `existsSync` 全部可达（0 缺失）；本次未新增任何图片引用，也没有为这个开关编造截图。
- 本节只记录文档侧的改动；开关本身的行为验证属实现侧，不在此声明。

### 已知限制

- **6 是固定值**，不可配置：要看同时发生的更多子 Agent，只能关掉开关看全量。
- **只改显示层**：折叠掉的泳道不再画、也不进导出，但它们对应的事件仍按尾部窗口加载，事件总数没变 —— 它是「看不清」的解法，不是「加载太多」的解法。

---

## [1.4.0] - 2026-12-10

1.3.0 让面板读得到磁盘上的完整历史，但它只解决「当前这个会话看不全」。1.4.0 回答另一个问题：**本机几百个会话里，哪个最烧**。

### Added

- **`GET /git-tree/sessions` 扩展成能排序、能搜索、带燃烧分**（Host）：新增查询参数 `sort`（`burn` 默认 / `mtime` / `records` / `compactions` / `toolCalls` / `bytes`）、`order`（`desc` 默认 / `asc`）、`limit`、`q`（对 `title` 与 `id` 做不区分大小写的子串匹配）。响应新增 `total`（扫描到的会话总数）、`missing`（列目录读不到的项数）、`scanned`（本次统计过的会话数）；每个会话新增 `burn`（0–100）。参数非法只回落默认值，不返回 400。
- **`burn` 燃烧分**：`burn = Math.round(100 * (0.5*records/maxRecords + 0.3*compactions/maxCompactions + 0.2*toolCalls/maxToolCalls))`。三个权重分别对应上下文消耗、压缩压力、工作量；`null` 参与计算时按 0 计；三个分母按**全部扫描到的会话**取最大值，不按分页子集（否则同一个会话的分数会随 `limit` 变）；排序时 `null` 一律排在末尾（`null` 是「没算出来」，不是「很轻」）。
- **面板「会话」视图**：顶栏多一个「会话」开关。打开后**不渲染事件树**（省 DOM），改为列出本机所有会话：标题 / `records` / `compactions` / `toolCalls` / 相对时间 / 燃烧分色条；可按上述任一维度排序、可搜索，点一行切到该会话。进入视图才发请求，关闭后不轮询。

### Changed

- **文档**：`docs/ARCHITECTURE.md` 新增第 12 节「会话间的燃烧度」；`docs/APPS.md` 补 `/git-tree/sessions` 的查询参数、`burn` 公式与新增响应字段；`docs/TROUBLESHOOTING.md` 新增第 10 条「会话视图是空的 / 一直加载中」；README 补会话视图说明并把版本徽章升到 1.4.0。
- **`npm run verify:history` 换成可公开运行、且真能跑通的版本**：上一版把会话根**写死成一台机器的绝对路径**，而且只在会话根下扫一层 —— 真实布局是 `<root>/<项目 hash>/<sessionId>/`，所以它**永远找不到会话**。而这条脚本恰恰是 1.3.0 / 1.4.0 当作「信任锚」的那条检查。现改为按脚本自身位置与 `homedir()` 推导，新增 `--root` / `--session` 覆盖；找不到真实会话时以 **exit 2**（「测不了」）退出并说明原因，与 exit 1（「检查失败」）分开 —— 与 `verify-live` 同一套契约。`pii-scan` 命中从 3 条回到 0。

### Verified

- 本机实测 **312 个会话**；最烧的那个 `records=30688`、`compactions=107`，与 1.3.0 一节里那份 30688 条记录 / 107 次压缩的真实会话数字一致。
- **新增第四层验证 `npm run verify:history`**（= `scripts/verify-history-real.mjs`）：拿本机最大的真实会话文件端到端跑 `/git-tree/history`，判据全落在数据上、不看代码。本机实测（29 MB / 30688 条记录）：`totalRecords=9898`、`tool-result=203`、`callId 203/203`、`argsRaw 203/203`、`isError` 为布尔、连翻 6 页 3000 条零重叠。它存在的理由见 1.3.0 的 Verified 一节（合成夹具全绿、真机全坏那次）。
- **新增 `scripts/check-changelog-completeness.mjs`**：核对每个 release 区间的提交在 CHANGELOG 里有没有交代。设计上分两层 —— FAIL 层只放机器能确定判断的事（每个 tag 有条目 / 条目有必需小节且非空壳 / 顶部版本==package.json==最新 tag / 版本降序），WARN 层才做逐提交关键词匹配。**第一版把逐提交匹配写成硬判据，在本仓库产生 17 条假红**（中文提交 + 散文 CHANGELOG 抽不出英文标识符），而假红会教人忽略闸门，所以降到 WARN 并明说「不等于漏记，也不等于已记载」。
- **`docs/CHANGELOG-AUDIT-BASELINE.json`：4 个独立审计员逐笔人工核对的结论入库**。12 笔未匹配里判出 **9 笔误报、3 笔真漏记**（`57d6efa` apps 缓存键、`9c3b5c6` 无 zstd 降级、`e227957` `verify:history` 可公开运行版），三笔都已补进对应版本的 CHANGELOG。基线的作用是**只压重复噪音、不压新增**：不在基线里的未匹配项照样报警（已自证：摘掉任一条立刻变 NEW），能重新被匹配命中的基线条目会提示移除，`--strict` 把新增未匹配当失败。
- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`（全仓 33 个文件，exit 0）；四份文档里引用的本地图片逐条 `existsSync` 全部可达（0 缺失）。

### 已知限制

- **新字段要重启 DSH 才生效**（Host 半边）：未重启的实例 `/git-tree/sessions` 响应里没有 `burn`，也没有 `total` / `missing` / `scanned`，面板的「会话」视图拿不到排序与色条。
- **`burn` 是相对分数**：三个分母来自本机当前扫描到的会话，换机器或会话集变化后同一会话的分数会变；它不是绝对 token 数，只适合在本机横向比较。
- 本机 Node < 22.15 时 `.zstd` 会话的 `records` / `compactions` / `toolCalls` 仍是 `null`、`burn` 按 0 计 —— 界面显示的是「算不出来」，不是「很轻」。

---

## [1.3.0] - 2026-12-10

1.2.0 让长会话「找得到、导得出」，1.3.0 让被压缩修剪掉的历史「拿得回来」：Host 新增一条按页读磁盘的分页路由，面板多一条「从磁盘加载完整历史」的通道。

### Added

- **`GET /git-tree/history?sessionId=<id>&before=<seq>&limit=<n>`**（Host）：从磁盘解压会话文件，按页返回**面板能直接消费的节点** —— 与浏览器侧 `legacy.nodes` 同构（`kind` / `seq` / `time` / `name` / `argsRaw` / `callId` / `isError` / `blocks`），可以直接喂给 `buildRelayTree`，折叠算法一行都不用改。`before` 省略 = 最新一页；`limit` 默认 500、最大 2000。响应 `{ ok, sessionId, nodes, nextBefore, hasMore, totalRecords, truncated }`：`nextBefore` 是下一页游标，`hasMore` 说明还有没有更早的页，`totalRecords` 是本次解压映射出的事件节点总数。错误码：400 `bad-request`（缺参 / `sessionId` 不匹配白名单 / 穿越）、404 `not-found`、405、500 `unreadable`。
- **面板「从磁盘加载完整历史」**：说明条在 `missingKind` 为 `pruned` / `both`（旧文案只会说「补不回来」）时，除「加载更早的事件」外再多一个「从磁盘加载完整历史」按钮。一次点击只翻一页（500 条）、不自动连续翻；按钮旁显示「已加载 N 条」，没有更多时进终态「磁盘历史已全部加载」；加载后说明条文案从「缺的 N 条补不回来」改成「已从磁盘补回 N 条」。

### Changed

- **`historyBudget(loadedCount)` 接管行数上限**：≤2000 条用 1200 行、≤5000 条用 2400 行，再多也是 3000 行封顶（**不再涨**），防 DOM 爆掉。和 v1.1.1 的「加载更早的事件」保持同一原则 —— **插件绝不自动加压**，翻几页由用户决定。
- **Host 解压护栏**：边读边筛，不把整个解压结果攒在内存里；6 秒 deadline，超预算就返回已收集的部分并如实标 `truncated` / `hasMore`。
- **`GET /git-tree/launch` 新增 `GITTREE_NO_OPEN=1` 开关**：置位后**不真的执行** `explorer.exe`。`test/apps-host.mjs` 走 `dir` 分支，不关的话测试删掉临时目录后，桌面上会残留「位置不可用 …\test\.tmp-host-fixture」的系统对话框（实测出现过 2 次）。生产环境不设该变量，行为不变。
- **文档**：`docs/ARCHITECTURE.md` 新增第 11 节「两个半边的数据能力差」；`docs/APPS.md` 路由表补 `/git-tree/sessions` / `/git-tree/stats` / `/git-tree/history` 三条、错误码补 `unreadable`；`docs/TROUBLESHOOTING.md` 加第 9 条。

### Verified

- 同一类真实会话的实测对比：浏览器半边只读得到当前窗口 —— 那块 107 次上下文压缩的会话，面板只画得出 **276 行**（`firstSeq=9`、`missing=717`）；磁盘上的会话文件是 **29 MB 压缩 / 96.9 MB 解压 / 30688 条记录**，解压只要 **0.39 秒**。差距是「浏览器拿不到磁盘」，不是性能问题。
- **新增第四层验证 `npm run verify:history`（= `scripts/verify-history-real.mjs`）**，用**真实会话文件**端到端跑 `/git-tree/history`。起因是本版首发时踩的坑：合成夹具用简化形状（`data.callId` / `argsRaw` / `data.isError`），与真实落盘不一致，于是 `npm test` 全绿而**真机上 4602 条 tool/result 一条都没进来**。修复后本机实测（29 MB / 30688 条记录）：`totalRecords 5318→9898`、`tool-result 0→3684`、`withArgsRaw 0→888`、`isError 0→15`，连翻 6 页零重叠。判据全部落在数据上、不看代码，所以它守的是行为而非实现。
  - **为什么故意不进 `npm test`**：它要读真实的 `~/.dsh/sessions/*/session.v4.jsonl.zstd`，CI 上没有这种文件，放进去只能 skip 或伪造 —— 而伪造恰恰是这条检查存在的理由。`npm test` 对脚本只做 `node --check`（语法），所以 **`npm test` 的绿灯不覆盖这条检查，得单独跑**。
- 文档自检：`node scripts/pii-scan.mjs` → `PII clean`（exit 0）；四份文档里引用的本地图片与相对链接逐条 `existsSync` 全部可达（0 缺失）。

### 已知限制

- **新路由要重启 DSH 才生效**（Host 半边）：未重启的实例还加载着旧 Host 代码，没有 `/git-tree/history` 这条路由，`/git-tree/health` 的 `version` 也还停在上一版。
- 磁盘历史按页加载，行数上限由 `historyBudget` 封顶（最多 3000 行）：一次点完 30688 条也只会渲染上限那么多行，要看更早的就得继续翻页或导出留档。
- 本机 Node < 22.15 时 `.zstd` 会话拿不到完整历史，路由如实回 `degraded: true` 而不是 500 —— 面板不会假装补上了。

---

## [1.2.0] - 2026-12-10

v1.1.1 让长会话「说得清」，v1.2.0 让它「找得到、导得出」。

### Added

- **错误导航**：底部新增 `‹错误 k/n›`，`n`/`N`（或 `Shift+Enter`）在错误之间跳转，跳到的行会滚入视野并闪一下高亮（`.gt-row-flash`，1.2s）。长会话里 7 个错误散在 276 行中间，现在一次点击就能逐个过。
- **搜索高亮**：命中的子串在行标题与详情里用 `<mark class="gt-hit">` 标出（琥珀底），不再只是「过滤出来了但看不出命中在哪」。
- **命中导航**：搜索框里 `Enter` 跳下一个命中、`Shift+Enter` 跳上一个，越过两端循环。
- **JSON 导出**：导出菜单新增「下载 JSON」，产出固定形状（`format/version/generatedAt/lang/session/stats/history/lanes/events`）的结构化快照 —— 每行都带 `index/lane/seq/time/glyph/kind/title/detail/tool/callId/isError`，没有的字段填 `null` 而不是省略，方便脚本无条件消费。
- **`GET /git-tree/sessions`**（Host）：本机会话清单，带轻量统计（`records` / `compactions` / `toolCalls` / `mtime` / `bytes` / `title`）。最多扫 200 个、并发 4、总预算 8 秒、结果缓存 30 秒；解压不出来时字段为 `null` 并带 `partial:true`，**不伪造 0**。
- **`GET /git-tree/stats?sessionId=<id>`**（Host）：单会话统计。`sessionId` 走白名单正则（`[A-Za-z0-9._-]+`）+ `resolve()` 前缀双保险，`../etc` 这类穿越一律 400。
- **`/git-tree/health` 追加 `sessions: { scanned, total, partial }`**（原有 5 个键语义未动）。

### Fixed

- **图标 404 时是破图**：`hasIcon` 的条目在图标文件缺失/损坏时会渲染成一个破损的 `<img>`。现在 `onError` 记进 Set 并回落到 `glyph` 文字。
- **`buildJsonExport` 顶层键断言的字典序**：`'lanes'` 排在 `'lang'` 前面（`lane` < `lang`），测试期望数组写反了。
- **没有 zstd 的 Node（< 22.15）上，连纯 `.jsonl` 会话也被判成「统计不出来」**：`measureSession` 见本机无 zstd 就整体返回 `null`，`scanSessions` 又整个跳过 `enrich` —— 于是一台不支持 zstd 的机器上看 `/git-tree/sessions`，所有会话的统计都是空的，而其中有些根本不是 `.zstd`。现在按**每个会话是否真的含 `.zstd`** 逐文件判断，`enrich` 永远跑；解不动的那个才降级，并如实标 `partial:true`（此前会误报成 `false`）。

### Changed

- **README 重排成 3 分钟入口**：一句话 + 主图 → 它解决什么（3 条）→ 快速开始（决策表 + 装完 30 秒自检）→ 其余章节。删掉一段与 bullet 重复的叙述。
- **新增 `docs/TROUBLESHOOTING.md`**：8 个症状按「症状 → 原因 → 怎么办」写，每条带 `> 出处：` 指到代码符号。
- **CI 补强**：两个 job 加 `timeout-minutes: 15`；`verify-package` 追加 semver 严格断言、`apps.json` 未被 git 跟踪（防 PII 最后一道闸）、`files` 必需清单断言。
- `package.json` 升到 `1.2.0`；keywords 补 `observability` / `session-replay`。

### Verified

- 真机（运行中的 DSH）：错误导航 `‹错误 1/1›` 存在、点击后选中并闪 `!grep .claude`；搜索产生 141 处 `<mark>`、计数 `命中 151 / 共 276 个事件`；导出菜单有 JSON 项、`buildJsonExport` 形状正确；**零 pageerror、零破图**。
- `npm test`：logic 7 + 64 条、host 61 条、examples 34 条，全绿。
- `node scripts/pii-scan.mjs`：`PII clean`。

### 已知限制

- **`/git-tree/sessions` 与 `/git-tree/stats` 要重启 DSH 才生效**（Host 半边）。运行中的实例仍报 1.1.1。
- 浏览器半边仍只读当前窗口（`legacy.nodes`）；能被 Host 解压出的完整历史（实测 25990 条记录 / 107 次压缩）**还没有**接进面板 —— 这是下一版的事。

---
## [1.1.1] - 2026-12-09

1.1.0 的收尾与兑现：把「面板会提示正在使用示例配置」真的做出来，补上 `package.json` 声明了却一直不存在的 `icons/`，并给「Host 半边在运行中的 DSH 里真的工作」这件事一个可复现的验证命令。

### Added

#### 压缩 / 修剪可见性（长会话的关键修复）

会话被多次上下文压缩后，DSH 会把旧记录从会话存储里修剪掉，插件只读得到当前窗口 —— 之前面板只画几十行、**不给任何解释**，看起来像「GitTree 坏了」。现在：

- `buildRelayTree` 额外返回 `history = { firstSeq, lastSeq, missing }`（由节点 `seq` 推出来）。为什么不全靠 compaction 行：有些会话的 chat store 里**根本没有** compaction 节点（107 次压缩的那个就没有），seq 才是普遍可观测的证据；两条判据都保留，谁有就用谁。
- 新增纯函数 `missingKind(history)` → `none | paged | pruned | both`：`paged`（窗口起点靠后，还能往回翻）与 `pruned`（记录在窗口中间被修剪，翻页补不回来）处置完全不同。
- 面板底部出现说明条（`data-gt="history-hint"`，`role="status"`），如实写清「从第 N 条开始画、缺了多少条、缺的是被压缩修剪掉的」，并给出「加载更早的事件」按钮（复用既有 `session.loadOlder()`，**一次点击只翻一页、绝不自动翻页**）。
- 点了确实翻不动的会话：**只探测一次 3 秒**，然后把按钮置为终态「没有更早的可加载页」（`disabled` + `aria-disabled` + `aria-label` 同步），并在说明条里补一句「缺的记录是被压缩修剪掉的，补不回来」—— 不留死按钮、不反复轮询。
- 实测（107 次压缩 / 3990 条 tool-result 的真实会话）：修复前 `77 行、无任何提示`；修复后 `276 行 + 说明条`，点击后如实进终态（截图 `docs/shots/compacted.png`）。
- 实测「能真翻回去」的路径（另一条 `firstSeq=7647` 的会话）：点一次按钮 **339 行 → 443 行，0.6 秒**（截图 `docs/shots/paged.png`）。
- 两条路径都验证过：`paged` 真能翻、`pruned/both` 翻不动时如实说「补不回来」，不留死按钮。

#### 降档减负

- 节点数 > 2500 的会话自动把行数上限降到 600、关闭流动光线、历史子代理不再回看（回看间隔 8s → 30s）。
- 整树重建改用「节点数 + 末尾 seq + running/catalog/outlines/calls 规模」的**签名**缓存，避免 store 每次换数组引用就整树重算。

#### 其余新增

- **工具条配置提示条**：`client.js` 新增纯函数 `appsNotice(payload, lang)`，读 `GET /git-tree/apps` 的 `source` / `error` 字段，在工具条下方渲染一条 `data-gt="apps-notice"` 的提示条（`role="status"`）：回退到示例配置时给 info（说明没有 `apps.json`、怎么复制成自己的），配置解析失败时给 warn（直接带 `error` 原文，warn 优先于 info），带「知道了」关闭按钮；中英双语，`STRINGS` 键集相等由测试保证。
- **`icons/` 目录**：`package.json` 的 `files` 一直列着 `icons`，但仓库里没有这个目录——任何人给条目配 `"icon": "foo.svg"` 都会 404。现在目录存在（`.gitkeep` + `icons/README.md` 说明格式：`.svg` → `image/svg+xml`、其余 → `image/png`；显示 22×22；只写文件名；越界 404）。
- **`examples/` 三份可直接抄的配置**：`desktop-apps.json`（4 条桌面软件）、`web-links.json`（3 条纯链接）、`mixed.json`（1 条程序 + 2 个项目的项目菜单），外加 `examples/README.md`（怎么用 / 字段速查 / `shell` 与 `note` 的安全提醒）。
- **`scripts/verify-live.mjs` + `npm run verify:live`**：对**正在运行**的 DSH 打 7 项检查（health 的状态与形状、apps 状态、条数与 health 的 `count` 一致、响应不含 `target`/`args`/`cwd` 与盘符/用户目录、两条 405 且 `allow: GET` 的方法栅栏），支持 `--url` / `--cookie` / `--json` / `--help`；退出码 0 全部通过、1 有检查失败、2 参数错误或认证不上（「测不了」）。脚本不自造签名 cookie：裸打返回 401 时提示从 DevTools 复制一条 `dsh-auth-*`，拿不到就按 exit 2「测不了」处理。
- **新增测试**：图标路由「同级同前缀目录」穿越用例 3 条；`appsNotice` 用例 6 组（示例配置给 info、en 文案、正常来源不提示、error 给 warn 且优先、坏输入容错、文案键齐备）。

### Changed

- **插件指南详情页**：`docs/DETAIL.zh.md` / `docs/DETAIL.md` 从一行占位图写成完整详情页（界面导览、图形词典、工具条、键盘、限制、排障），并引用 6 张实拍截图。
- **`docs/APPS.md` 与 `index.js` 逐条对齐**：`publicApp` 字段表补 `note`、错误码表 11 条、路由表四条（`apps` / `health` / `launch` / `icon/<id>`）。
- **`locale/*` 的描述**把「三条 `/git-tree/*` 路由」改成四条——`/git-tree/health` 在 1.1.0 就加了，描述没跟上。
- **文档同步**：`docs/SECURITY.md` 新增 `note` 字段章节（它会被原样发给浏览器，只应写说明性文字）；`README.md` 补提示条截图、`examples/` 入口与 `npm run verify:live`。
- **测试规模**：`test/logic.mjs` 35 条（7 条本体 + 28 条 extra）、`test/apps-host.mjs` 42 条，合计 77 条 ok。

### Fixed

- **长会话「GitTree 不显示」**：压缩 / 修剪后旧记录不在会话存储里，面板此前既不给解释也不给入口，用户只看到几十行便以为插件坏了。现在如实说明 + 提供「加载更早的事件」，点不动时明确告知「补不回来」。
- **「面板会提示正在使用示例配置」此前只有文档、没有实现**：1.1.0 的 Added 写了这句话，但 `client.js` 从未读过 `source` / `error`。现在提示条真的渲染出来，工具条为空或配置写坏时不再是「空一排、没有理由」。
- **`apps.json` 同毫秒连写后读到旧配置**：Host 的配置缓存键从 `path + mtime` 改成 `path + mtime + size`。—— `mtime` 只有毫秒精度，同一毫秒内两次改写会命中旧缓存，Windows + Node 24 的 CI 上实测红过一次。另补一条「fixture 已落盘」断言，用来区分 404 的两种原因（真不存在 / 还没写完）。

### Security

- **图标路由目录穿越**：原实现用裸字符串前缀比较（`file.startsWith(resolve(ICON_DIR))`），插件目录下同级同前缀的 `icons-evil/leak.svg` 能通过校验读到文件。现在比到目录分隔符（`ICON_ROOT = resolve(ICON_DIR) + sep`）；回退该修复后新用例会以 `status=200` 失败，修复后为 `404`（变异测试实跑过）。

### Verified

- **重启 DSH 后复验**（Host 半边只有重启才生效）：`/git-tree/health` 的 `version` 从 `1.1.0` 变成 **`1.1.1`**；`npm run verify:live` 7/7；图标越界实测 `../icons-evil/leak.svg → 404`、正常 `.gitkeep → 200`，且探针跑完后 `apps.json` sha256 未变。
- **对运行中的 DSH 实测**：`npm run verify:live` 在真实实例上 7/7 通过（`RESULT=ok`）——`/git-tree/health` 200 且形状正确、`/git-tree/apps` 条数与 health 一致、响应无 `target`/`args`/`cwd` 与盘符/用户目录、两条 POST 都是 405 且 `allow: GET`。
- **面板在实际会话里渲染**：真实会话里工具条、搜索框、导出、语言按钮、底部统计全部在位；把 `apps.json` 临时改名后，工具条下方出现示例配置提示条——即 `docs/shots/apps-notice.png`。
- **本仓库自检全绿**：`npm test` 77 条 ok；`node scripts/pii-scan.mjs` 输出 `PII clean`、exit 0。

---

## [1.1.0] - 2026-12-09

第一个面向「别人也能装」的版本：双语、可搜索、可导出、可脚本安装，并带一套发布前检查。

### Added

- **中英双语 UI**：默认跟随浏览器语言（`navigator.language` 以 `zh` 开头 → 中文，否则英文）；顶栏语言按钮即时切换并记住选择。全部界面文案集中在 `client.js` 顶部的 `STRINGS` 表（`zh` / `en` 键集相等，测试保证）。
- **偏好持久化**：localStorage 单键 `dsh-git-tree:prefs`，保存 `{ lang, dense, follow, focusLane }`；`lang` 为 `null/auto` 时走浏览器语言判定。解析失败一律回默认值，不抛错。
- **搜索 / 过滤**：顶栏搜索框对行标题、详情、工具名、调用 id 做大小写不敏感的子串匹配，显示「命中 N / 共 M 个事件」；`Esc` 清空；0 命中给说明与「清除搜索」按钮；搜索期间自动暂停跟随。
- **导出**：把当前树导成 **Markdown 摘要**（标题 + 时间跨度 + 按泳道分组的事件列表，可复制或下载 `git-tree-<yyyyMMdd-HHmm>.md`）；以及导成**独立 SVG 蓝图**（内联样式，可单独用浏览器/设计工具打开）。
- **底部统计**：事件数 · 泳道数 · 时间跨度 · 错误数 · 最常用工具 Top5。
- **基础可访问性**：树容器 `role="tree"`、行 `role="treeitem"` + `aria-selected` + roving tabindex；`↑/↓`（或 `j/k`）移动、`Enter` 跳对话、`Esc` 清搜索/退出聚焦；icon-only 按钮补 `aria-label` / `aria-pressed`。
- **Host 回退与健康检查**：仓库自带脱敏的 `apps.example.json`；插件目录**没有** `apps.json` 时 Host 自动回退示例配置，`/git-tree/apps` 响应带 `source: "example"`，面板据此提示「正在使用示例配置」。新增 `GET /git-tree/health`，返回 `{ ok, source, count, error, version }`。
- **安装器**：`node scripts/install.mjs --profile <name>` 跨平台把本仓库以 link 依赖 + 目录链接（Windows junction / 其它平台 symlink）装进 DSH profile；自动备份 profile `package.json`、回读校验、失败还原，支持 `--dry-run` / `--force` / `--uninstall` / `--dsh-home`。
- **发布前 PII 扫描**：`node scripts/pii-scan.mjs`（`npm run pii`）扫 git 视角下会被提交的文件，命中本机绝对路径 / 用户目录 / token / 私钥 / 硬编码凭据即 exit 1；行尾 `// pii-allow` 或 `# pii-allow` 豁免单行；`apps.json` 若被 git 跟踪直接报错。
- **CI**：GitHub Actions 在 Windows + Ubuntu × Node 20/22/24 上跑 `npm run test`（`node --check` + 两套测试）与 `npm run pii`，另有一个 job 校验 `package.json` 元数据。

### Changed

- `package.json` 升到 `1.1.0`：补 `license` / `repository` / `homepage` / `bugs` / `keywords` / `engines` / `scripts`；`description` 补上工具条；`files` 白名单改为携带 `apps.example.json`、`scripts` 与 `LICENSE`，**不再携带 `apps.json`**。
- 工具条配置从「必须自己写 `apps.json`，否则空白」改为「缺省回退到脱敏示例，并在面板上说明当前用的是示例配置」。
- `/git-tree/apps` 响应在保持 `apps` 字段不变的前提下增加 `source` / `error`，让「工具条为什么是空的」可解释。
- 文档集重写为可公开发布的版本：`README.md`（安装/界面/图形词典/限制）、`docs/ARCHITECTURE.md`（两个半边与折叠算法）、`docs/SECURITY.md`（威胁模型）、`CONTRIBUTING.md`、`docs/APPS.md`（配置完整参考）。

### Fixed

- **空心圆被泳道竖线穿过**：提交/审查/起点这类空心图形的中心在泳道线上，透明底会把竖线透出来，第一眼像「被切开的环」。现在单张 SVG 用 `mask` 在每个节点处挖一个洞（半径 `GLYPH_MASK_R`），空心圆在明暗两套主题下都是干净的空心。
- **单泳道会话第一眼像没生效**：没用过子代理的会话只有一条蓝线，用户容易以为插件坏了。现在页脚按情况给提示（「开子代理后会从这里分叉出彩色光线」/「更早的子代理不在这页历史里」），并在有子代理但不在窗口时提供「加载更早的子代理」按钮；空态也给明确说明。
- **子代理泳道只剩「派发/结果」几行**：以前只处理「运行中」的子代理，且拿到薄数据就停止读取，已结束的子泳道永远三行。现在所有子代理都读（有上限、有缓存），优先读子会话真实聊天轨迹，读不到才退回 `turnOutline`；薄数据先渲染但不标记完成，拿到更丰富的快照再替换，安静 45s 才判定收工并每 8s 回看一眼。
- **并行派发先少后多跳变**：同一助手步里「2 个已完工 + 1 个在跑」以前会先显示「并行派发 2 个」再跳成 3 个。现在在飞的派发也并进同一个扇出节点，一次成型。
- **工具条空白没有理由**：`apps.json` 缺失/写坏/条目被跳过时，面板与 `/git-tree/health` 现在能给出配置来源与解析错误，而不是静默空一排。

### Security

- 保持零外部网络请求：v1.1 新增的搜索、导出、统计、双语都在本地完成；浏览器端仍只发同源 `/git-tree/*` 请求。
- `apps.json` 继续被 `.gitignore` 排除，仓库只分发脱敏示例；`package.json` 的 `files` 白名单明确不含 `apps.json`。
- 新增的 `/git-tree/health` 同样走 `connection.requestRejection` 信任栅栏，且只回配置来源/条数/版本，不含任何路径或命令。

## [1.0.0] - 2026-12-06

首个版本：把一次会话画成多泳道事件树，并加一排能真正启动本机软件的工具条。

### Added

- 右侧栏 **GitTree 标签页**；每个会话首次自动打开一次（localStorage 按会话记账），关掉后可从右侧栏添加按钮或插件指南页重开。
- **多泳道事件树**：主会话 lane 0（蓝 `#3B82F6`）+ 每个子代理一条新泳道（紫 `#8B5CF6` / 绿 `#10B981` / 粉 `#DB2777` 循环）；泳道卡片标注「运行中/已结束」，点卡片聚焦该泳道（其它变暗），再点回到全部。
- **fork / merge 贝塞尔曲线**：派发时父泳道 → 子泳道起点画虚曲线；结束时子泳道末端 → 主泳道合流点；运行中的泳道再叠一条流动光带（`stroke-dashoffset` 动画，`prefers-reduced-motion` 时禁用）。
- **并行扇出**：同一助手步里并发派发 N 个子代理时，主泳道上只有一个「并行派发 N 个子代理」节点，从它扇形分出 N 条曲线。
- **子代理明细**：子泳道里画「任务 …」（派发 brief）与「结果 …」（最终交付文本）——直接来自父会话日志，永远拿得到；能读到子会话时再补它自己的工具行。
- 长会话只加载尾部一页时，页脚给「加载更早的子代理」往回翻；单会话保留最近 **1200 行**，一次派发不会被切成两半。
- 顶部四个按钮：`聚焦/全部`、`总览`（行高压成点阵概览）、`演示`（静态样例）、`跟随`（自动滚到最新；向上翻暂停并出现「↓ 最新事件」胶囊）。
- 悬停 tooltip（图形名 / 泳道名+色条 / 时间 / 标题 / 详情 / 错误摘要）、点击行尝试在对话里滚到对应位置。
- **顶部工具条**：条目来自插件目录 `apps.json`（Host 端读，按 **路径 + mtime + 大小** 自动重读，改完刷新页面即生效；1.1.1 起加了大小，见该版 Fixed）；点一下真正启动该本机软件/打开链接，树上立刻多一个「调用 <名字>」节点，并从图标飞一条曲线光线到该节点。有 `projects[]` 的条目先弹项目菜单，菜单最后一行是「只打开应用（不带项目）」。
- **图形词典（15 种）**：审查 / 提交 / 推送 / 测试（失败变红 ✕）/ 错误 / 重试 / 产物 / 等待 / 交叉引用 / 派发 / 分叉 / 合流 / 起点 / 普通工具 / 工具条调用。
- 指南页元数据 `locale/zh.json`、`locale/en.json` 与 `docs/DETAIL*.md` 预览图。

### Security

- 浏览器半边只读：不发模型请求、不写业务文件、不联网；唯一写操作是 localStorage 的「本会话已自动打开」与工具条调用记录。
- Host 三条路由（`/git-tree/apps`、`/git-tree/launch`、`/git-tree/icon/<id>`，`/git-tree/health` 在 1.1.0 加入）：浏览器只能送条目 id；`url` 只接受 http(s)；图标只从 `icons/` 读（拒绝目录穿越）；请求体 16KB 上限；全部经 `connection.requestRejection` 信任栅栏。
- `apps.json` 从第一版起就 gitignore，不进仓库、不随插件分发。
