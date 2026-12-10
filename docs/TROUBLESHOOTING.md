# 排障手册 / Troubleshooting

> 症状 → 原因 → 怎么办，一节一个症状，末尾的 `> 出处：` 指到仓库里真实的符号或文档；定位用 `grep -n "<符号>" <文件>`，不写死行号（行号会随版本漂移）。**先按这个顺序自查**：Console 里 `[git-tree]` 前缀的行 → `GET /git-tree/health` 的 `source` / `error` / `version` → 下面匹配的那一节。

> English: symptom → cause → fix, one section per symptom, each ending with a code reference. Triage order: `[git-tree]`-prefixed console lines, then `GET /git-tree/health`, then the matching section below.

## 1. 右侧栏没有 GitTree 标签

**症状**：装好、重启过 DSH，会话右侧栏顶部还是没有 **GitTree** 标签。

**原因**：三种，看 Console 就能分辨——① 插件没被加载（profile 的 `dsh.profile.bundles` 里没有 `@local/dsh-git-tree`）；② 有条目但 `node_modules/@local/dsh-git-tree` 这个目录链接没建，于是「装了但解析不到」；③ 插件已经装在跑，只是这个会话的右侧栏布局里标签被关掉过（布局**按会话存**）。

**怎么办**：Console 里找 `[git-tree]` 前缀的行，正常顺序是 `apply` → `tab type registered` → `autoopen installed`。缺 `apply` 就是没加载 → 查 `bundles` 与目录链接（README「B. 手动 link」第 3、4 步）；有 `apply` 没 `tab type registered` 就看紧跟的 warn；三条都在却仍没标签 → 用右侧栏的添加按钮把 GitTree 重新打开（那是 DSH 的会话布局，插件替你开不了）。

> 出处：`client.js` 的 `apply(ctx)`（第一条 `[git-tree] apply` 日志就在它开头）、同文件 `[git-tree] tab type registered` 与 `[git-tree] autoopen installed` 两条日志、`client.js` 的 `installAutoOpen()`（其注释写明「右侧栏布局是按会话存的」）、`package.json` 的 `dsh.bundle` / `dsh.client`。

## 2. 工具条是空的 / 提示「正在使用示例配置」

**症状**：顶部工具条一排空白，或下面出现一条提示条：「当前用的是插件自带的示例配置（没有 apps.json）」/「工具条配置解析失败：…」。

**原因**：插件目录里没有 `apps.json` 时，Host 回退到 `apps.example.json`（`source: "example"`），所以工具条有内容但那不是你的配置；`apps.json` 写坏时 `source` 仍是 `user` 但 `error` 非空，整条工具条被跳过。另外：缺 `id` / `target` 或 `id` 重复的条目会被**静默忽略**，不报错。

**怎么办**：打开 `GET /git-tree/health` 看 `{ ok, source, count, error, version }`——`user` = 你自己的配置、`example` = 回退示例、`none` = 两个文件都没找到；`error` 非空就按它改那段 JSON。修好一条：把 `apps.example.json` 复制成同级的 `apps.json`，或从 [`examples/`](../examples/README.md) 抄一份（`desktop-apps.json` / `web-links.json` / `mixed.json`）。改完**刷新页面**即生效。

> English: an empty toolbar means no `apps.json` (Host falls back to `apps.example.json`, `source: "example"`) or a config that fails to parse (`error` non-null, whole bar skipped). Check `/git-tree/health`, then copy `apps.example.json` — or one of the `examples/` presets — to `apps.json` and refresh.

> 出处：`index.js` 的 `resolveAppsFile()`（`source` 只可能是 `user` / `example` / `none`）、`appsSnapshot()`（`source` / `error` 与 `apps` 来自同一次解析）、`GET /git-tree/health` 与 `GET /git-tree/apps` 两个 handler、`readApps()` 上的配置缓存（按路径 + mtime + size 失效，所以改完刷新页面就生效）、`client.js` 的 `appsNotice(payload, lang)` 纯函数。

## 3. 点图标没反应 / 报 `missing-exe`、`bad-target`

**症状**：点工具条图标后行尾出现失败提示，`code` 是 `missing-exe` / `bad-target` / `missing-project` / `unknown-project` / `bad-config`。

**原因**：`/git-tree/launch` 的失败体统一是 `{ ok: false, code, message }`，每个码只对应一种配置错误：`url` 只接受 `http(s)`（`file:` / `javascript:` 一律挡）；`dir` / `file` 的 `target` 必须是绝对路径；`exe` 只有「绝对路径且文件不存在」才报 `missing-exe`——**PATH 里的名字不预检**，名字拼错时 spawn 的错误被吞掉、接口照样回 `ok: true`。

**怎么办**：按 [`docs/APPS.md`](APPS.md) 的「诊断路由与错误码」一节逐条对照改字段；失败提示里的 `message` 带实际路径，先照它核对盘符、正反斜杠与文件是否真存在。`kind` 该选哪个（`url` / `exe` / `dir` / `file` / `shell`）见同文档的字段表。

> English: the launch failure body is `{ ok: false, code, message }`; map the code to the field in `docs/APPS.md` (error-code table). Note an `exe` given as a bare PATH name is never pre-checked, so a typo still returns `ok: true`.

> 出处：`index.js` 的 `/git-tree/launch` handler 里各处 `return { ok: false, code: … }`（`unknown-project` / `missing-project` / `missing-exe` / `bad-target` / `bad-config`）、[`docs/APPS.md`](APPS.md) 的「诊断路由与错误码」错误码表与五种 `kind` 的启动规则表（`exe` 那行写明 PATH 名不预检）。

## 4. 图标是破图 / 换图后还是旧图

**症状**：图标位置空白、Console 里 `GET /git-tree/icon/<id>` 返回 404 `{ code: "not-found" }`，或换了同名文件仍显示旧图标。

**原因**：`icon` 字段写成了路径而不是文件名；`icons/` 里没有那个文件；或文件在、但解析结果跑出了 `icons/` 目录（越界一律 404，连同级的 `icons-xxx/` 也读不到）。样式层面响应带 `cache-control: public, max-age=300`，同名换图后浏览器最多再用 5 分钟旧的。

**怎么办**：`icon` 只写文件名（如 `"myapp.svg"`），文件放进插件目录的 `icons/`；格式只支持 `.svg` 与 `.png`（其余按 `image/png` 发，`.jpg` / `.webp` 的 content-type 是错的）。换图后硬刷新。尺寸与命名约定见 [`icons/README.md`](../icons/README.md)。没配 `icon` 时回退文字 `glyph`（再空则取 `label` 前两字），这是正常降级不是错误。

> English: the icon route takes only an entry id, resolves the file name from `apps.json` and refuses anything outside `icons/`; a 404 means missing file, wrong field format, or a path instead of a file name. Responses are cached for 5 minutes.

> 出处：`index.js` 的 `/git-tree/icon/<id>` handler（按 `id` 查表 → `resolve(ICON_DIR, app.icon)` → 要求以 `ICON_ROOT` 开头，缺失与越界都回 404）、同文件 `ICON_ROOT` 常量、[`icons/README.md`](../icons/README.md) 的「安全与缓存」与「没配 icon 时」。

## 5. 事件树只有几十行 / 底部说「缺的 N 条补不回来」

**症状**：真实会话里树只画了几十行，底部一条说明条写「本会话已被压缩过，从第 N 条开始画…」「缺的 N 条是压缩时修剪掉的，翻页补不回来」，或「加载更早的事件」按钮点了没反应。

**原因**：会话被上下文压缩过，DSH 会把旧记录从会话存储里修剪掉，插件只读得到当前窗口——**数据不在磁盘上，不是插件 bug**。说明条由 `missingKind(history)` 分四种：`none`（不缺）/ `paged`（窗口起点靠后，还能往回翻）/ `pruned`（窗口中间被剪掉，翻不回来）/ `both`。

**怎么办**：`paged` 点说明条右侧的「加载更早的事件」——一次点击只翻一页，**绝不自动翻**；`pruned` / `both` 翻不动时按钮会进终态「没有更早的可加载页」并写明补不回来，不用反复点。还想看更早的过程，见下一节第 9 条「从磁盘加载完整历史」；也可以导出留档（Markdown 摘要 / SVG 蓝图，见 README「界面」）。

实拍对照：[压缩后只画几十行 + 说明条](shots/compacted.png)；[能翻回去的那次：339 行 → 443 行](shots/paged.png)。

> English: a session that was compacted has had its old records pruned by DSH, so the panel can only draw the current window — that is the data, not a plugin bug. `paged` can still page backwards once per click; `pruned` / `both` settle the button into a terminal state instead of leaving a dead button.

> 出处：`client.js` 的 `MAX_ROWS`、`STRINGS` 里 `historyCompact` / `historyTrimmed` / `historyLost` / `historyNoMore` 四条文案原文、`buildRelayTree()` 返回的 `history`（`{ firstSeq, lastSeq, missing }`）、纯函数 `missingKind(history)` 与 `historyHint()`、`loadEarlierOnce()`（一次翻页 + 3 秒探测 → 终态）与它复用的 `loadOlder()`。

## 6. 改完 `index.js` 没生效

**症状**：改了 Host 半边（`index.js`），刷新页面后行为没变。

**原因**：`index.js` 是 Host 模块，在 DSH 主进程启动时被 import，一个进程只加载一次；刷新页面重载的只是浏览器半边 `client.js`。

**怎么办**：改 `index.js` → **重启 DSH** 再验；改 `client.js` → 刷新页面即可。用 `GET /git-tree/health` 的 `version`（读自 `package.json`）确认现在跑的是哪一版：数字没变说明还是旧进程。

> English: `index.js` is imported once by the DSH main process, so Host edits need a DSH restart; `client.js` edits only need a page refresh. `/git-tree/health` returns the loaded `version`.

> 出处：`index.js` 的 `VERSION` 常量（读 `package.json`，读不到给 `null`）与 `GET /git-tree/health` 响应里的 `version`、`test/apps-host.mjs` 文件头注释（为什么 Host 改动只能靠重启 DSH 验）、README「已知限制」里的「改 Host 半边必须重启 DSH」。

## 7. 按包名单独取 `client.js` 得到 404

**症状**：直接请求 `GET /plugins/??@local/dsh-git-tree/client.js`（或任何单文件路径）返回 404，看起来像没装成。

**原因**：本版 DSH 把所有客户端插件拼进**一条** `/plugins/??...` 聚合请求发给页面，不存在「按包名单取一个文件」的 URL——这个 404 是正常现象，和装没装成无关。

**怎么办**：别用单取 URL 判断安装结果。两个可靠判据：右侧栏有没有 GitTree 标签；或在 DevTools 的 Network 里过滤 `plugins/`，看聚合响应里有没有 `@local/dsh-git-tree`。

> English: this DSH version serves every client plugin through one aggregated `/plugins/??...` request, so a per-package URL 404s by design. Judge the install by the sidebar tab or by the aggregated response.

> 出处：README「已知限制」的「插件文件没有「按包名单独取」的 URL」、`package.json` 的 `dsh.client` 声明（`platform` / `immediately` / `inject`）。

## 8. `npm test` 在干净 clone 上失败

**症状**：刚 clone 下来跑 `npm test` 就红，报读不到 `apps.json`，或断言数与文档不符。

**原因**：历史坑——`test/apps-host.mjs` 曾经直接依赖开发机上的 `apps.json`（本机个人配置，被 `.gitignore` 排除），于是本地绿、干净 clone 与 CI 红。现在测试自带确定性固定装置：跑前把真配置备份，跑完（含异常退出）一定还原。

**怎么办**：先确认 Node ≥ 20（`package.json` 的 `engines`），再单跑 `node test/apps-host.mjs` 看是哪条断言红。若报「发现上次残留的 `apps.json.bak-hosttest`」，说明上次测试被强杀过——人工确认那个备份没用后删掉再跑。仍然红就带上这些提 issue：`node -v`、`GET /git-tree/health` 的 JSON、`node test/apps-host.mjs` 的完整输出。

> English: the Host test used to depend on the developer machine own `apps.json`, so a clean clone went red; it now ships a deterministic fixture and restores your real config afterwards (even on abnormal exit). Node >= 20, then run `node test/apps-host.mjs` alone.

> 出处：`test/apps-host.mjs` 文件头注释（为什么自带固定装置、跑完含异常退出都还原）、同文件的 `CONFIG_BAK` 残留检查（发现 `apps.json.bak-hosttest` 直接抛错）、`package.json` 的 `engines.node` 与 `scripts.test`。

## 9. 提示条说缺的 N 条补不回来，但我想要完整历史

**症状**：底部说明条写着「缺的 N 条是压缩时修剪掉的，翻页补不回来」（`missingKind` 为 `pruned` 或 `both`），但你想看压缩之前到底发生过什么——文件明明还在磁盘上。

**原因**：说明条说的是「**浏览器的当前窗口**里没有」：DSH 在上下文压缩后会把旧记录从会话存储里修剪掉，而浏览器半边 `client.js` 只读得到当前窗口。磁盘上的会话文件没有被删，Host 半边 `index.js` 能把它解压出来；缺的只是「把磁盘上的记录送回面板」这条通道，v1.3.0 补上了。

**怎么办**：
- 说明条右侧有「从磁盘加载完整历史」按钮时，点它：一次点击只翻一页（默认 500 条），**不会自动连续翻**；按钮旁显示「已加载 N 条」，没有更多时进终态「磁盘历史已全部加载」。加载成功后说明条文案会从「缺的 N 条补不回来」变成「已从磁盘补回 N 条」。
- 按钮本身就是判据：它只在「有会话 id + 缺的确实是被压缩修剪的（`missingKind` 为 `pruned` / `both`）+ 缺了东西 + 还没失败过」时出现。按钮出现但点了就消失，说明条会补一句原因——「从磁盘读历史失败（Host 没有这个路由），按钮已隐藏」= 这个 Host 还没有 `/git-tree/history` 这条路由（v1.3.0 之前的老代码），重启 DSH 让新路由加载；「本机 Node 版本解不动 zstd，读不了磁盘历史」= Node < 22.15，路由如实回 200 + `nodes: []` + `degraded: true`，面板不会假装补上了。
- 按钮点了没反应、或只多了一点：一页页继续点；行数上限由 `historyBudget` 决定（≤2000 条 1200 行、≤5000 条 2400 行、再多 3000 行封顶），不是没加载，是到顶了。

> English: the notice means the *browser window* is missing records DSH pruned on compaction — the session file on disk still has them. Click "load full history from disk": one page (500 records) per click, no auto-paging, with "N loaded" shown next to it and a terminal "disk history fully loaded" state; the notice then rewords itself to "recovered N from disk". The button only shows for pruned/both gaps; if it disappears after a click, the notice says why — an older Host without the `/git-tree/history` route (pre-1.3.0; restart DSH) or Node < 22.15 (no zstd → `degraded: true`). Row caps come from `historyBudget`.

> 出处：`client.js` 的 `missingKind(history)`（`pruned` / `both` 才给按钮）、`historyHint()`（说明条从「补不回来」改成「已从磁盘补回 N 条」）、`historyBudget(loadedCount)`（1200 / 2400 / 3000 行三档）、`index.js` 的 `GET /git-tree/history` handler（分页、`nextBefore`、`hasMore`、`totalRecords`、`truncated`、`degraded`、500 `unreadable`）。

## 10. 「会话」视图是空的 / 一直加载中

**症状**：点了顶栏的「会话」开关，列表空着一直转圈，或者有行但每一行的燃烧分都是满格/空条。

**原因**：三种，按代价从低到高查——① **Host 还是老代码**：`/git-tree/health` 里有 `sessions` 字段只说明 v1.2.0 起就有那条路由，**不代表**有 `burn`，会话视图要 v1.4.0 的 Host；② **这次没算完**：`/git-tree/sessions` 的 `partial: true` 表示有会话超了解压预算或解不动，它们的统计字段是 `null`，下一次扫描会补上；③ **本机没有 zstd**：Node < 22.15 时含 `.zstd` 的会话 `records` 全为 `null`、`burn` 全按 0 计——这是「算不出来」，不是「很轻」。

**怎么办**：直接打开 `GET /git-tree/sessions`，看 `sessions[]` 每一项里**有没有 `burn` 键**。没有 → Host 是老代码，重启 DSH（顺带核 `/git-tree/health` 的 `version`）；有 `burn` 但 `records` 全 `null` → `node -v` 确认 ≥ 22.15；有 `burn`、列表非空、`partial: true` → 正常，没算完的会话排在末尾，过一会儿再刷新（结果缓存 30 秒）。列表为空且 `total` 为 0 → 会话根没扫到，看响应里的 `root` 指到哪、`missing` 是否为 0。

> English: an empty or forever-loading Sessions view has three causes, cheapest first: an old Host (the `sessions` key in `/git-tree/health` predates `burn`; only a 1.4.0 Host has it), an unfinished scan (`partial: true` — some sessions timed out, their stats are `null` and fill in on the next scan), or Node < 22.15 without zstd (`records` all `null`, so `burn` reads 0 — that is "not measured", not "light"). Open `GET /git-tree/sessions` and check whether each entry has a `burn` key.

> 出处：`index.js` 的 `GET /git-tree/sessions` handler（下发 `burn` / `total` / `missing` / `scanned`）、`scanSessions()`（算出 `total` / `missing`）、`enrichSessions()`（超预算的会话字段置 `null` 并置 `partial`）、`measureSession()`（本机无 zstd 时降级）、`sessionsSnapshot()`（30 秒缓存）；公式与权重见 [`docs/ARCHITECTURE.md`](ARCHITECTURE.md) 第 12 节。

## 出处怎么查

上文的 `> 出处：` 只写符号名（函数、常量、`STRINGS` 键、路由 handler），因为行号随版本与提交漂移：`grep -n "function missingKind" client.js` 比记住行号可靠。文档本身也要跟着代码走——改了行为就把对应那节一起改。

> English: references cite symbol names, not line numbers; locate them with `grep -n "<symbol>" <file>`.

## 还是一样？

提 issue 时请带上：`package.json` 的 `version`、`GET /git-tree/health` 的完整 JSON（含 `source` / `error` / `version`）、Console 里所有 `[git-tree]` 前缀的行、以及 `npm test` 的输出。这四样能定位九成问题。

> English: when filing an issue, include the plugin `version`, the full `/git-tree/health` JSON, every `[git-tree]` console line, and the `npm test` output.

> 相关：README 的「快速开始」与「已知限制」、[`docs/APPS.md`](APPS.md)（工具条字段与错误码）、[`docs/DETAIL.zh.md`](DETAIL.zh.md)（面板导览里的简版排障）、[`docs/SECURITY.md`](SECURITY.md)（威胁模型与残余风险）。
