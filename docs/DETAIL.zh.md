# GitTree · 详情

GitTree 给谁用：跑长会话、一次开好几个子代理的人。它把**一次 DSH（DeepSeek Harness）桌面版会话**画成多泳道事件树——谁在做什么、先后顺序、什么时候合流，一眼看完，不用在一条平铺的日志里翻。面板不产生模型请求：只渲染会话本身已经持有的状态。

![GitTree 面板：泳道卡片、分叉光线与事件图形](shots/hero.png)

## 界面导览

从上到下，这个标签页的每一块：

- **顶栏**——`GitTree` 名字、实时计数（`N 个事件 · N 条泳道`；搜索时变成 `命中 N / 共 M 个事件`）、搜索框、语言切换（`EN` / `中`）、四个视图按钮、导出菜单。
- **四个视图按钮**——`聚焦` 只看当前聚焦的那条泳道（聚焦后按钮显示 `全部`，再点取消），`总览` 把行高压成点阵，`演示` 换成静态样例数据，`跟随` 自动贴住最新一行。四个都是开关；聚焦、总览、跟随会被记住，演示不会。
- **搜索**——对行的标题、详情、工具名、调用 id 做大小写不敏感的子串匹配；只过滤已加载窗口内的行，搜索期间自动暂停跟随，0 命中时给说明和清除按钮。
- **导出**——按钮下方弹菜单：`复制 Markdown`、`下载 Markdown`、`下载 SVG`。

![真实会话的面板特写：泳道卡片与事件树](shots/panel-real.png)

- **上方工具条**——插件目录 `apps.json` 里每条配置一个图标（见下文）。点一下会在本机启动那个软件/链接，树上记一行 `调用 <名字>`，并从图标飞一条光线到该行。
- **泳道卡片**——主会话 + 每个子代理各一张，左边框是泳道色，标「运行中/已结束」。点卡片聚焦该泳道（其余变暗），再点回到全部。
- **事件画布**——SVG 层画泳道竖线与虚线分叉/合流曲线，行本身是绝对定位的 DOM；悬停出行 tooltip（图形名、泳道、时间、标题、详情、错误），点行尝试在对话里滚到对应事件。
- **底部**——`事件 · 泳道 · 时间跨度 · 错误数 · 最常用工具 Top5`、图形图例；只加载了尾部一页时还有「加载更早的子代理」按钮。

![演示模式：静态样例数据，含并行派发](shots/demo.png)

![搜索命中](shots/search.png)

![导出菜单：Markdown 与独立 SVG](shots/export.png)

![英文界面：语言切换会被记住](shots/lang-en.png)

## 图形词典

图形本身表意，颜色只标记泳道。下表是插件图形表里的 15 种；「何时出现」一列是 `client.js` 里真实的判定规则。

| 图形 | 含义 | 何时出现 |
| --- | --- | --- |
| 带勾圆圈 | 审查 | `team_status_check` / `team_board` / `team_task_get` / `team_task_list` / `cordis_inspect_*`，或工具名含 `review` / `inspect` / `check` |
| 空心圆 | 提交 | `write` / `edit` / `apply_patch` / `str_replace` / `multi_edit` / `office_*`，或命令含 `git commit` |
| 实心圆 | 推送 / 交付 | `present` / `matrix_publish` / `video_ship` / `plugin_manager`，或命令匹配 `git push` / `npm publish` / `pnpm publish` / `gh release`，或一轮里最后一条带正文的助手回复 |
| 绿 ✓ / 红 ✕ | 测试 | 命令或工具名匹配 `pytest` / `vitest` / `jest` / `npm test` / `pnpm test` / `cargo test` / `tsc` / `eslint`；那次跑失败时同一个图形变红 ✕ |
| 红实心圆 + `!` | 错误 | `turn-error` 事件，或工具结果标记了 `isError` |
| 红描边 `↻` | 重试 | `model-retry` 事件 |
| 折角方块 | 产物 | `mcp__forma__export` / `pcb_build` / `video_from_run` / `video_idea_to_film` |
| 琥珀圆环 | 等待 | `wait_agent` / `ask_user_question`；上下文压缩（compaction）也用它 |
| 虚线圆环 | 交叉引用 | `send_message` / `list_agents`，以及 `command` 事件 |
| 菱形 | 派发 | `team_dispatch` / `team_task_create` / `team_task_update` / `skill`，以及子泳道里的 `任务 …` 行与子代理回复 |
| 空心圆环 | 分叉 | 开子代理的那一行（`subagent` / `subagent_fork` / `workflow`） |
| 双环 | 合流 | 子代理结束时写的 `合并 …` 行 |
| 小空心圆环 | 起点 | 用户开始一轮（`开始一轮`），以及子泳道的第一行 |
| 小圆点 | 普通工具 | 其它工具调用 |
| 方形品牌徽标 | 调用 | 点了上方工具条里的某个条目；底色是它的 `color`，文字是它的 `glyph` |

## 上方工具条

条目来自**插件目录下的 `apps.json`**（和 `index.js` 同级；仓库只带脱敏的 `apps.example.json`，没有自己的配置时回退到它，此时 `source` 为 `example`）。每条有 `id`、`kind`（`url` / `exe` / `dir` / `file` / `shell`）和 `target`；带 `projects[]` 的条目会先弹项目菜单，最后一行是「只打开应用（不带项目）」。`{cwd}` 是唯一的占位符，会替换成当前会话所属的工作区目录。

没有 `apps.json` 时面板会自己告诉你：工具条回退到 `apps.example.json`，并在下方给一条提示，说明当前用的是插件自带的示例配置；配置解析失败时换成一条黄色 warn，直接把错误原文写出来（解析错误优先于示例提示）。「知道了」只隐藏本次，不写 `localStorage`，刷新页面会再出现。

![工具条下方的提示条：正在用插件自带的示例配置](shots/apps-notice.png)

长会话被反复压缩后，DSH 会把旧记录从会话存储里修剪掉，面板只画得到当前窗口。这时底部会出现一条说明，写清从第几条开始、缺了多少，以及**这些缺口能不能翻回来**：

![压缩修剪掉的记录补不回来](shots/compacted.png)

![窗口起点靠后时可以真的往回翻](shots/paged.png)

浏览器只把条目的 `id`（可带项目 id 与工作区路径）POST 给 `/git-tree/launch`，命令本身留在磁盘配置里、由 Host 半边执行，永远不进页面。完整字段表、五种 `kind` 的启动规则、三个可照抄的示例：[APPS.md](APPS.md)。

## 键盘与无障碍

- **↓ / j**——选中下一行（只在可见行里移动）。
- **↑ / k**——选中上一行。
- **Enter**——触发当前选中行，等同点击（尝试在对话里滚到该事件）。
- **Esc**——清空搜索、取消泳道聚焦、关掉导出菜单。
- 搜索框里的按键不会被抢走；框内 `Esc` 只清搜索词。
- 画布以 `tree` / `treeitem` 暴露，行有 `aria-selected` 与游走 `tabIndex`；开关按钮带 `aria-pressed`；系统开了「减少动态效果」时飞行动画自动停用。

## 限制

- 每个会话只保留最近 **1200 个事件**；更早的折叠成一行提示，且一次派发（分叉 → 任务 → 结果 → 合流）不会被切成两半。搜索与底部计数都只针对已加载窗口。
- **SVG 导出是静态快照**，最多 400 行：样式内联，没有动画、没有悬停。Markdown 导出是按泳道分组的事件摘要。
- 只有**中文和英文**两套文案；首次进入跟随 `navigator.language`。
- **演示模式是静态样例数据**，不是你的会话。
- 浏览器半边不发模型请求、不访问外部网络，只发同源的 `/git-tree/*`；Host 半边共四条路由：`/git-tree/apps`、`/git-tree/health`、`/git-tree/launch`、`/git-tree/icon/<id>`。

## 排障

- **右侧栏没有 GitTree 标签**——先在开发者工具 Console 里找带 `[git-tree]` 前缀的行（`apply` → `tab type registered` → `autoopen installed` 是正常顺序），再看 DSH 启动日志。标签都没有属于安装问题，不是面板问题。
- **工具条是空的**——打开 `GET /git-tree/health`：`source` 为 `user`（你自己的 `apps.json`）、`example`（回退示例，去建自己的配置）或 `none`（两个文件都没找到）；`error` 非空说明 JSON 写坏、整条工具条被跳过。缺 `id`/`target` 或 `id` 重复的条目会被静默忽略。
- **图标 404**——`icon` 必须是插件目录 `icons/` 里的纯文件名（`.svg` / `.png`），越出该目录的路径一律拒绝；没有可用图标时回退显示 `glyph` 文字。
- **点了图标提示启动失败**——面板会显示 Host 返回的 `code`/`message`：目标路径不存在、不是绝对路径、URL 不是 `http(s)`、项目 id 不在该条目下。

> 旧的占位图 `preview.svg` 还留在本目录，以上截图取代它。