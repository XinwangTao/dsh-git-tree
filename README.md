# GitTree · DSH 右侧栏事件树

纯客户端皮肤插件：安装后桌面版会话右侧栏顶部出现 **GitTree** 标签页，把一次会话的 AI 执行过程画成多泳道事件树；开子代理时父泳道分叉出一条虚线/光线接入新泳道，子代理结束再合流回主泳道。每个会话首次自动打开一次，关掉后可从右侧栏添加按钮或插件指南页重开。
A pure-client skin plugin: after install a **GitTree** tab appears at the top of the desktop session right sidebar and renders the run as a multi-lane event tree; dispatching a subagent forks a dashed beam into a new lane, and finishing it merges back. It opens by itself once per session; reopen it from the sidebar add button or the plugin guide page.

## 面板 / The panel

- 最上面是**工具条**：GitHub / SOLIDWORKS / 立创EDA Pro / forma / 常用项目 / 终端 … 点一下**真的启动那个程序**，树上立刻多一个 `调用 <名字>` 节点，并且一条光线从那个图标飞到这个节点（曲线 + 头部亮点 + 落点脉冲，约 1 秒）。
  图标清单来自插件目录的 `apps.json`，改完刷新页面即生效；字段与官方适配写法见 [`docs/APPS.md`](docs/APPS.md)。
- 顶部一排**泳道卡片**：主会话 + 每条子代理一列，左边框是泳道色，下面写「运行中 / 已结束」。点卡片 = 聚焦该泳道（其它变暗），再点回到全部。
- **同一节点并发派发多个子代理**：同一个助手步里一次派出 N 个（parallel tool calls）时，主泳道上只有**一个** `并行派发 N 个子代理` 节点，从它扇形分出 N 条曲线；每条子泳道各自独立（起点 / 任务 / 结果 / 合并），不会串台。子代理还在跑时也会先并进这个节点，不会先显示成两个、跑完再跳成三个。
- **子代理泳道里画的是它做了什么**：`任务 …`（派发时给它的 brief）与 `结果 …`（它最终交付的文本）**直接来自父会话自己的日志，所以一定拿得到**；`产出 …` 与它自己跑的工具行需要能读到该子会话（运行中的子代理会去取，读不到就只少这几行）。最后 `合并 X`（拿到真实 dispatch 时间时带 `· 时长`）回到主泳道。
- 长会话只加载了尾部一页时，泳道可能只剩主会话，页脚会给 `加载更早的子代理` 按钮往回翻一页。
- `聚焦` `总览` `演示` `跟随` 四个按钮：总览把行高压成点阵概览；演示用静态样例展示全部图形（**含 4 条子代理泳道，其中一次是并行派发两个**）；跟随自动滚到最新事件，向上翻会暂停并出现「↓ 最新事件」。
- 每行左侧是事件图形，右侧是动作摘要；悬停看完整参数与时间，点行会尝试在对话里滚到对应位置。

Lane cards on top (main session + one column per subagent, with running/finished status); click a card to focus that lane. `总览` compresses rows into a dot matrix, `演示` shows static sample data, `跟随` follows the newest event.

## 图形词典 / Glyph dictionary

| Glyph | Event |
| --- | --- |
| 带勾圆圈 circled check | 审查 review |
| 空心圆 hollow circle | 提交 commit |
| 实心圆 solid circle | 推送 push |
| 绿勾 / 红叉 green ✓ / red ✕ | 测试 / 失败 test / failure |
| 折角方块 folded square | 产物 artifact |
| 琥珀圈 / 小圆点 amber ring / small dot | 等待 / 普通工具 waiting / tool |
| 双环 double ring | 子代理合流 subagent merge |

## 数据 / Data
浏览器端读取当前会话已有的聊天事件与子代理目录投影，不发模型请求、不写文件、不联网。上方工具条的「启动本机软件」由 Host 半边执行（三条 `/git-tree/*` 路由），浏览器只提交条目 id。
Browser-side reads of the session's existing chat events and subagent catalog; no model requests, no file writes, no network. Launching local apps is done by the Host half (three `/git-tree/*` routes); the browser only submits an entry id.

## 限制 / Limits
- 单会话行数上限 1200（更早的折叠成一行提示，但**永远不会把一次派发切成两半**）。 Only the latest 1200 rows per session; older ones collapse into one hint line, and a dispatch group is never cut in half.
- 演示模式展示静态示例数据。 Demo mode shows static sample data.
- 工具条的配置在 `apps.json`（Host 端读），**浏览器只能提交条目 id**，命令永不出 Host；`url` 只接受 http(s)。
- 光线层在上方图标和树上节点之间飞行约 1 秒；`prefers-reduced-motion` 时直接显示落点、不做动画。

文件 / Files: `package.json` · `cordis.patch.yml` · `index.js`（Host：`/git-tree/apps|launch|icon`）· `client.js`（浏览器半边）· `apps.json`（工具条配置）· `docs/APPS.md`（配置说明）· `icon.svg` · `locale/{zh,en}.json` · `docs/DETAIL*.md` · `docs/preview.svg`
