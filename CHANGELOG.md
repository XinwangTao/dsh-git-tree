# 更新日志 / Changelog

本文件格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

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
- **顶部工具条**：条目来自插件目录 `apps.json`（Host 端读，按 mtime 自动重读，改完刷新页面即生效）；点一下真正启动该本机软件/打开链接，树上立刻多一个「调用 <名字>」节点，并从图标飞一条曲线光线到该节点。有 `projects[]` 的条目先弹项目菜单，菜单最后一行是「只打开应用（不带项目）」。
- **图形词典（15 种）**：审查 / 提交 / 推送 / 测试（失败变红 ✕）/ 错误 / 重试 / 产物 / 等待 / 交叉引用 / 派发 / 分叉 / 合流 / 起点 / 普通工具 / 工具条调用。
- 指南页元数据 `locale/zh.json`、`locale/en.json` 与 `docs/DETAIL*.md` 预览图。

### Security

- 浏览器半边只读：不发模型请求、不写业务文件、不联网；唯一写操作是 localStorage 的「本会话已自动打开」与工具条调用记录。
- Host 三条路由（`/git-tree/apps`、`/git-tree/launch`、`/git-tree/icon/<id>`，`/git-tree/health` 在 1.1.0 加入）：浏览器只能送条目 id；`url` 只接受 http(s)；图标只从 `icons/` 读（拒绝目录穿越）；请求体 16KB 上限；全部经 `connection.requestRejection` 信任栅栏。
- `apps.json` 从第一版起就 gitignore，不进仓库、不随插件分发。
