# GitTree · DSH 右侧栏的多泳道事件树

[![CI](https://github.com/XinwangTao/dsh-git-tree/actions/workflows/ci.yml/badge.svg)](https://github.com/XinwangTao/dsh-git-tree/actions/workflows/ci.yml)
![version](https://img.shields.io/badge/version-1.5.0-3B82F6)
![license](https://img.shields.io/badge/license-MIT-10B981)
![node](https://img.shields.io/badge/node-%E2%89%A520-339933)
![platform](https://img.shields.io/badge/platform-DSH%20desktop-8B5CF6)

**把一次 AI 会话画成多泳道事件树——谁在做什么、何时合流，一眼看完。**

![GitTree 面板：泳道卡片、分叉光束与事件树](docs/shots/hero.png)

> English: in one line — GitTree renders one DSH desktop session as a multi-lane event tree: the main session on the blue lane, each subagent forking into its own colored lane, so dispatch, tool calls, reviews, delivery and merge-back each leave their own trace. The hero shot above is a real panel (lane cards, fork beams, event tree); every screenshot in this README lives in `docs/shots/`.

**English (what it is, in short).** GitTree is a plugin for the DSH (DeepSeek Harness) desktop app. It adds a *GitTree* tab to the session right sidebar and turns the session log into a swim-lane event graph: the main conversation is lane 0, every subagent gets its own colored lane, dispatch draws a dashed Bezier fork from the parent lane, delivery draws a merge back to the main lane, and every event is marked with a glyph (review, commit, push, test, error, artifact, waiting, cross-reference, handoff, merge…). The panel also has a configurable launcher bar that can start local programs from `apps.json`. The plugin never generates model traffic of its own: the browser half only reads state the session already holds, and all process launches happen in the Host half behind `/git-tree/*` routes.

## 它解决什么 / Why you want it

> English: In a long session with several concurrent subagents you only see "running" — not who is doing what, how far along it is, or when it merges back. GitTree lays that out as a map: one lane per executor, time flowing downward, explicit fork/merge curves, and errors that are red at a glance. Across the whole machine it also answers "which of my sessions burned the most": a 0–100.0 burn score (one decimal) ranks every session by records, compactions and tool calls.

- **多子代理并行时看不清顺序**：同一轮里开 5 个子 Agent，界面上只有「正在运行」——谁先派、谁还在跑、什么时候合流，全靠盯滚动日志。
- **长会话翻不到关键节点**：几千条工具结果之后，那次派发、那次审查、那次报错早就滚出视野。
- **想把执行过程导出去复盘**：逐条截图截不全，日志是流水账；GitTree 能导 Markdown 摘要、独立 SVG 蓝图，或**结构化 JSON**（给脚本消费）。
- **本机几百个会话，不知道哪个最烧**：顶栏的「会话」视图把每个会话的记录数、压缩次数、工具调用量加权成一个 **0 ~ 100.0 的燃烧分**（一位小数），按它排序——先看最烧的那个，再决定从哪复盘。

回头复盘一次「6 个子 Agent 并行审代码」时，这张图就是这次任务的执行档案。

## 快速开始 / Quick start

> English: pick one row in the table below, then run the 30-second self-check. If the tab never appears or the panel is empty, the troubleshooting handbook lists each symptom with a code reference.

先按「你的情况」挑一行，再看「装完 30 秒自检」。

| 你的情况 | 怎么做 |
| --- | --- |
| 只想看看 | 先看 [`docs/shots/demo.png`](docs/shots/demo.png)（演示模式的实拍样例，无需安装）；装好后点顶栏「演示」看同一个样例 |
| 已装 DSH 桌面版 | `node scripts/install.mjs --profile desktop`（先加 `--dry-run` 看它打算改什么，一个字节都不写） |
| 手动 / 其他 profile | 三步：改 `<profile>/package.json` 的 `link:` 依赖与 `bundles` → 在 `node_modules/@local/` 建目录链接 → 重启 DSH，见下方 **B** |

**装完 30 秒自检**（重启 DSH 之后）：

1. 打开任意会话，右侧栏顶部应有 **GitTree** 标签，且第一次会自动打开；
2. 命令行核一遍 Host 路由：`npm run verify:live -- --url http://127.0.0.1:<port>`（返回 401 时按提示补 `--cookie`；exit 0 = 全过，1 = 有检查失败，2 = 测不了 / 认证不上）。
3. 没有标签、或标签在但面板是空的：先看 `~/.dsh/logs/` 里最近的启动日志，再在 Console 里找 `[git-tree]` 前缀的行（`apply` / `tab type registered` / `autoopen installed` 是正常顺序）；工具条空白时，下方提示条会明说是不是「回退示例配置」或「配置解析失败」，都不是就直接打开 `GET /git-tree/health` 看 `source` / `error`；树空时画布给「还没有事件」的空态说明。逐条症状见 [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md)。

**English (quick start, short).** Install with the GUI plugin manager if your DSH version has one, otherwise edit `~/.dsh/profiles/<profile>/package.json` to add `"@local/dsh-git-tree": "link:/abs/path/to/dsh-git-tree"` to `dependencies` and `"@local/dsh-git-tree"` to `dsh.profile.bundles`, then create a junction (Windows) or symlink (macOS/Linux) at `<profile>/node_modules/@local/dsh-git-tree` pointing at the repo, and restart DSH. `node scripts/install.mjs --profile desktop` does all of that for you, with `--dry-run` and `--uninstall` included. After restart, a GitTree tab appears in the right sidebar and opens once per session; `[git-tree]`-prefixed lines in the DevTools console are the fastest way to diagnose a missing tab.

三条安装路径的细节在下面：**A** 图形界面、**B** 手动 link（最稳）、**C** 脚本安装；装完效果一样——profile 里多一条 `link:` 依赖 + 一个目录链接，重启 DSH 生效。

### A. DSH 插件管理器（图形界面）

1. 打开 DSH → **设置 → 插件**；
2. 选「从本地目录安装」，指到本仓库目录；或按你那个版本的入口填 git 地址 `https://github.com/XinwangTao/dsh-git-tree.git`；
3. 重启 DSH。

> 不同 DSH 版本的插件设置入口文案可能不一样（「插件」「扩展」「插件管理」都见过）。找不到入口、或装完右侧栏没有 GitTree 标签，直接走 B，B 不依赖任何 GUI。

### B. 手动 link（最稳，任何版本都能用）

**第 1 步：把仓库放到任意目录**（路径里别带空格最省事）：

```powershell
git clone https://github.com/XinwangTao/dsh-git-tree.git C:\path\to\dsh-git-tree
```

```bash
git clone https://github.com/XinwangTao/dsh-git-tree.git ~/dsh-git-tree
```

**第 2 步：找到你的 profile**。默认是 `desktop`；不确定就列一下：

```powershell
Get-ChildItem "$env:USERPROFILE\.dsh\profiles"
```

**第 3 步：编辑 `<profile>/package.json`**，做两件事（保留文件里已有的其它字段）：

```json
{
  "dependencies": {
    "@local/dsh-git-tree": "link:C:/path/to/dsh-git-tree"
  },
  "dsh": {
    "profile": {
      "bundles": ["...原有条目...", "@local/dsh-git-tree"]
    }
  }
}
```

- `link:` 后面写**仓库的绝对路径**。Windows 上 JSON 里可以用正斜杠 `C:/path/to/dsh-git-tree`，也可以用转义反斜杠 `C:\\path\\to\\dsh-git-tree`。
- `dsh.profile.bundles` 是数组：把 `"@local/dsh-git-tree"` 加到**末尾**，别覆盖已有条目。

**第 4 步：在 `node_modules/@local/` 下建指向仓库的链接**（这步最容易漏，漏了就是「装了但加载不到」）：

```powershell
# Windows：junction 不需要管理员权限
New-Item -ItemType Directory -Force -Path "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\@local" | Out-Null
New-Item -ItemType Junction `
  -Path   "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\@local\dsh-git-tree" `
  -Target "C:\path\to\dsh-git-tree"
```

```bash
# macOS / Linux
mkdir -p ~/.dsh/profiles/desktop/node_modules/@local
ln -s ~/dsh-git-tree ~/.dsh/profiles/desktop/node_modules/@local/dsh-git-tree
```

**第 5 步：重启 DSH**（Host 半边是 Node 模块，只在启动时加载）。

### C. 脚本安装 / 卸载

```powershell
node scripts/install.mjs --profile desktop --dry-run   # 先看它打算改什么，一个字节都不写
node scripts/install.mjs --profile desktop             # 真装：备份 profile/package.json → 写 link 依赖 + bundles → 建目录链接 → 回读校验
node scripts/install.mjs --profile desktop --uninstall # 摘掉依赖、bundles 条目与目录链接
```

脚本会自动备份 `package.json`，任何一步失败都用备份还原；`--force` 用于覆盖指向别处的同名链接，`--dsh-home` 用于非默认的 DSH 主目录。

## 这是什么 / What it is

> English: One lane per subagent; dispatch, review and delivery each keep their own trace.

GitTree 是 DSH 桌面版的一个插件（不是独立应用），装好后会话右侧栏顶部出现 **GitTree** 标签页，每个会话第一次进来时会自动打开一次。

- **一个泳道 = 一条时间线。** 泳道 0 恒为主会话（蓝 `#3B82F6`），每个子 Agent 一条新泳道（紫 `#8B5CF6` / 绿 `#10B981` / 粉 `#DB2777` 循环）。
- **派的什么活、回来交付了什么，都在这条泳道上。** 子泳道里画「任务 …」（派发时给它的 brief）、它自己的工具调用、「结果 …」（它最终交付的文本），最后「合并 …」回到主泳道。
- **并行派发收口成一个节点。** 同一个助手步里一口气开 N 个子 Agent 时，主泳道上只有一个「并行派发 N 个子代理」节点，从它扇形分出 N 条曲线。
- **图形即语义。** 审查/提交/推送/测试/失败/错误/重试/产物/等待/交叉引用/派发/合流/起点/普通工具各有自己的形状（见下方「图形词典」一节）。
- **顶部工具条能真的启动本机软件。** GitHub、SOLIDWORKS、立创EDA、终端、常用项目目录……条目在插件目录的 `apps.json` 里配；点一下会启动，并在树上记一个「调用 <名字>」节点、从图标飞一条光线过去。

**English.** A lane is a timeline: lane 0 is always the main session (blue), each subagent gets a new colored lane (purple / green / pink, cycling). A child lane shows the task brief it was given, its own tool calls, the text it delivered, and finally a merge row back onto the main lane. When several subagents are dispatched in one assistant step, they collapse into a single "parallel dispatch N subagents" node that fans out into N curves. Every glyph carries meaning (review, commit, push, test, failure, error, retry, artifact, waiting, cross-reference, handoff, merge, start, plain tool). The launcher bar on top can actually start local programs configured on disk, and each click adds a "call" node plus a flying beam from the icon to that node.

## 界面 / What you see

> English: Top bar (language, counter, search, four view buttons plus Sessions and Recent 6 toggles, export) → launcher bar → lane cards → the event canvas with the bottom statistics/legend; long sessions keep a tail window and can page history backwards.

下面几张实拍截图各讲一件事，按从上到下的面板顺序排：整体面板、示例配置提示条、演示模式、搜索、导出、英文界面；`docs/shots/` 里另有两张长会话的实拍（压缩后只剩几十行、以及能翻回去的那次），放在「已知限制」一节。

![真实会话的面板](docs/shots/panel-real.png)

从上到下的结构：

1. **顶栏**：`GitTree` 名字、事件/泳道计数（有搜索时显示「命中 N / 共 M 个事件」）、语言切换（中/EN）、四个视图按钮 `聚焦`（对某条泳道，再点变 `全部`）、`总览`（行高压成点阵概览）、`演示`（静态样例）、`跟随`（自动滚到最新；向上翻会暂停并出现「↓ 最新事件」胶囊），外加两个开关：`会话`（把事件树换成全会话清单，见下）和 `最近 6 个`（只留主会话 + 最近在工作的 6 个子 Agent，见下），以及导出入口。
2. **搜索**：搜索框对行标题、详情、工具名、调用 id 做大小写不敏感的子串匹配；`Esc` 清空；0 命中时给说明和「清除搜索」按钮；搜索期间自动暂停跟随。
3. **工具条**：来自 `apps.json`，点图标启动本机软件/打开链接（见下方「配置工具条」一节）。条目下有 `projects[]` 时先弹项目菜单，最后一行是「只打开应用（不带项目）」。
4. **泳道卡片**：主会话 + 每条子 Agent 一张，左边框是泳道色，标注「运行中/已结束」。点卡片聚焦该泳道（其它变暗），再点回到全部。
5. **事件画布**：SVG 画泳道竖线与分叉/合流曲线，行是绝对定位的 DOM。悬停看 tooltip（图形名 / 泳道名+色条 / 时间 / 标题 / 详情 / 错误摘要），点行尝试在对话里滚到对应位置。
6. **底部**：事件数 · 泳道数 · 时间跨度 · 错误数 · 最常用工具 Top5，加图形图例；只加载了尾部一页时，还有「加载更早的子代理」按钮往回翻。

**「会话」视图**：顶栏打开 `会话` 后不再画事件树（省 DOM），改为列出本机所有会话——标题、`records`、`compactions`、`toolCalls`、相对时间，以及一条 0 ~ 100.0 的燃烧分色条（分数按一位小数显示，如 `53.4`）；可按任一维度排序、可搜索，点一行**选中并查看该会话的派发结构**（并行度 / 批次数 / 最大并发）。**派发少于 3 次的会话不显示这一条**——样本太少时不猜、也不占位（实测本机约九成会话从未派发过）。进入视图才发请求、关掉就停，不给会话额外加压；它只回答「哪个会话最烧」，不改任何会话数据。**`压力` 排序与 `压缩次数` 排序结果相同**（`pressure = 压缩数 ÷ 记录数 × 1000`，即压缩次数的单调变换，数学上必然同序，标签里已直接写明「与『压缩次数』同序」）；`burn` 的区分度也有限——**改成一位小数之前**实测本机 200 个会话，只有 17 个不同取值、最大一组 81 条并列（改成一位小数后同批取值为 37 个），`compactions` / `pressure` 更是 191/200 条同值。

**按哪个指标排序，就显示哪个值**：七个比值指标（`事件/调用`、`每事件输入 token`、`输出/输入 token`、`用户消息占比`、`调用间隔波动`、`每轮调用次数`、`工具失败率`）在行上**没有常驻格子**；按其中任一项排序时，行上才出现一格显示这个数（`事件/调用 3.46`、`输入/事件 242.55`、`输出/输入 0.346`、`用户消息占比 0.0515`、`调用间隔波动 0.408`、`每轮 46.0 次调用`、`工具失败率 0.0735`，英文 `events/call` / `in tok/event` / `out/in` / `user msg share` / `call gap variability` / `calls/turn` / `tool fail rate`），并且它**顶掉趋势格的位置**而不是再往右挤一格（756px 最坏档实测净增 34.3px）。按其它排序键时这一格整格不渲染，行的 DOM 与 v1.51.0 逐字节相同。所以看到的是：**7 个格子常驻**（体积 / 均匀度 / 趋势 / 压力 / 时间 / 燃烧条 / 记录·压缩·调用那条 meta），**7 个新指标在你按它排序时出现**——420px 以下这一格也隐藏。**值格对 `0` 分两派，四对三**：`用户消息占比` 的 `0`（全自动会话确实一条用户消息都没有）显示成 `0.0000`、`调用间隔波动` 的 `0`（每个间隔都相等）显示成 `0.000`、`每轮调用次数` 的 `0`（有回合，但这几轮里一次工具都没调）显示成 `0.0`、`工具失败率` 的 `0`（有结果、一条都没失败）显示成 `0.0000`——这四个 `0` 都是**真实观测**，不是空串；另外三个（`事件/调用`、`每事件输入 token`、`输出/输入 token`）判空是 `<= 0`，`0` 照样不显示（见「已知限制」）。

> English: **Sort by it, see it.** The seven ratio metrics (`Events per call`, `input tokens per event`, `output / input tokens`, `user message share`, `call gap variability`, `calls per turn`, `tool fail rate`) have no permanent cell; when you sort by one of them the row grows a cell showing that number (`events/call 3.46`, `in tok/event 242.55`, `out/in 0.346`, `user msg share 0.0515`, `call gap variability 0.408`, `46.0 calls/turn`, `0.0735 tool fail rate`), and it takes the trend cell's place instead of pushing the row wider (worst case at 756px: +34.3px). Under any other sort key the cell is not rendered at all, so the row DOM stays byte-identical to v1.51.0. What you get is seven standing cells (size, evenness, trend, pressure, time, burn bar, the records/compactions/tool-calls meta) plus seven new metrics that appear **only while you sort by them** — and below 420px even that cell is hidden. The value cell splits four-to-three on `0`: `user message share` `0` is a real observation (a fully autonomous session with no user messages at all) and renders as `0.0000`; `call gap variability` `0` (every gap identical) renders as `0.000`; `calls per turn` `0` (turns exist, but no tool was called in them) renders as `0.0`; `tool fail rate` `0` (results exist, none failed) renders as `0.0000` — all four are observations, not missing values. The other three (`events/call`, `in tok/event`, `out/in`) test `<= 0` and stay blank at `0`. See "Known limits".

**「看树」：只读预览另一个会话的事件树（不是切换会话）**：在「会话」视图里选中一行后，列表下方出现「看树」按钮（放在列表外，点行仍然是「选中 + 派发统计」，行为没变；当前会话不显示这个按钮——它本来就在看实时树）。**键盘同样能进**：选中一行后按 `Enter` 走同一条路径（v1.43.0 起）；对**当前会话**按 `Enter` 不预览，而是给一条一次性提示条说明「你已经在看实时树」，下一次按键 / 点行 / 换视图即消失。点一次只发一次 `GET /git-tree/history?sessionId=<那个会话>&limit=500`，把结果喂给**同一个** `buildRelayTree` 渲染，没有第二棵树：面板顶部出现横幅「正在预览 `<短码>` 的事件树」（英文界面写 `Previewing the event tree of … · read-only (not the current session)`）和「返回当前会话」按钮，点它只清预览、行数回到当前会话的基线。读不到时按真实原因说清是哪一种——Host 里没有这个会话、本机 Node 解不动 zstd、环境没有 `fetch`、历史被压缩修剪光——**不会落回「开始一次对话后…」那句假话**；预览期间「加载更早」「从磁盘加载」两个按钮被隐藏（它们只作用于当前会话，挂在别人的树上是点错会话的陷阱）。三处如实说明：**只预览、不切换**（DSH 仍没有切会话的接口）；预览窗口是**最近 500 条**，更早的不在树里；泳道标签会退回 `callId`（预览没有当前会话的 `catalog`），泳道本身照常建立。

> **不能切到别的会话，但可以「看」别的会话。** DSH 没有切换会话的接口——这是平台限制，不是没做；「看树」只做只读预览，看完要回到原会话得自己切回去。以前这段文字写成「点一行就能切过去」，属错误的承诺，已在 v1.20.0 更正；另一头「既然不能切，就也不能看」同样是错的，已在这一版补上（见 `docs/ARCHITECTURE.md` 第 39 节）。

### 键盘与无障碍 / Keyboard & accessibility

> English: the arrow keys (or `j` / `k`) move a row, `Enter` opens the preview, focus is drawn only for keyboard users, and both lists have their ARIA channel wired. Not claimed: screen-reader testing.

- **换行与预览**：列表里 `↑` / `↓` 或 `j` / `k` 换行，`Enter` 预览（选中一行后；对当前会话按 `Enter` 只给提示条，见上）。
- **焦点可见**：键盘操作时元素有焦点环（`:focus-visible` + `outline:2px solid`，`outline-offset:-1px` 画在盒内、不改布局）——**鼠标点击不出环**。实测对比度 18.90:1（亮）/ 17.45:1（暗），WCAG 对焦点指示的要求是 3:1。
- **ARIA 通道**：会话列表用 `aria-activedescendant` 指到被选中行（焦点留在 `listbox` 容器上）；树视图用 roving tabindex（只有选中行 `tabindex=0`，键盘换行后焦点真的跟着走）；**无选中时 `aria-activedescendant` 整个属性不渲染** —— 空串是合法的 id 引用，会指错。
- **已知限制**：树视图要**先建立一次选中**才能 Tab 进去（无选中时所有 `treeitem` 都是 `tabindex=-1`，这是 roving tabindex 的固有行为）；`.gt-sessions` 容器（`role="group"`、`tabindex=0`）本身仍是一个独立 Tab 停点，焦点先进它再进 `listbox` —— 这是两跳，不是典型 listbox 模型。
- **没有做到的**：**没跑真实读屏器（NVDA / VoiceOver）** —— 上面写的都是 DOM / ARIA 属性与真实按键下的焦点位置，不是读屏器的播报结果。所以这里不说「完全无障碍」，也不说「WCAG 合规」。

**「最近 6 个」开关**：默认关闭；打开后只显示主会话 + 最近在工作的 6 个子 Agent，其余泳道折叠隐藏，底部注明「只显示最近 6 个子代理（还有 N 个未显示）」。判据三条：还在跑的优先 → 按结束时间倒序 → 仍相同按原顺序（稳定，不来回跳）；主会话泳道永远保留、不占这 6 个名额。它只是**显示层裁剪**——树先完整建好（分叉/合流照常算）再挑泳道，留下的泳道重新编号（主会话仍是 0，其余 1..6），行上的泳道下标一起重映射，横向位置连续、不留空档；导出（Markdown / SVG / JSON）跟随过滤后的数据。为什么：一次会话可能开几十个子 Agent，泳道横向挤成一条线，而复盘真正要看的是「最近那段谁在干什么」。关闭时行为与之前完全一样。

**工具条配置提示条**：没有 `apps.json`（回退示例配置）或配置解析失败时，工具条下方会出现一条提示条（`role="status"`，右侧「知道了」关闭）：info 说明当前用的是插件自带的示例配置、怎么改成自己的；解析失败时变成 warn 并带上错误原文。它只解释「工具条为什么是这样」，不会替你创建或修改配置文件。

![回退到示例配置时，工具条下方出现提示条](docs/shots/apps-notice.png)

![演示模式（静态样例，含并行派发）](docs/shots/demo.png)

![搜索事件](docs/shots/search.png)

![导出 Markdown / SVG](docs/shots/export.png)

**导出**：把当前树导成 **Markdown 摘要**（标题 + 时间跨度 + 按泳道分组的事件列表，可复制到剪贴板或下载 `git-tree-<yyyyMMdd-HHmm>.md`）；或导成**独立 SVG 蓝图**（内联样式，能单独用浏览器/设计工具打开，但不含动画与 hover）。

![英文界面（默认跟随浏览器语言，顶栏可切换）](docs/shots/lang-en.png)

**中英双语**：界面默认跟随浏览器语言（`navigator.language` 以 `zh` 开头用中文，否则英文），顶栏 `EN` / `中` 按钮可即时切换并记住；所有文案集中在 `client.js` 顶部的 `STRINGS` 表，测试保证两套键集完全相等——**连树行标题也是双语的**（`Subagent reviewer` / `Task …` / `Merge …` / `reviewed 4 items`）。

**English.** The panel stacks a top bar (counter, search, language switch, Focus/Overview/Demo/Follow, export), the launcher bar, lane cards, and the event canvas. Click a lane card to focus that lane; click again to clear. Hover a row for a tooltip, click it to try to scroll the conversation to that event. The footer shows event/lane counts, time span, error count and the top-5 tools. Long sessions keep only a tail window, and a "load earlier subagents" button pages history backwards. Export produces either a Markdown digest (copy or download) or a standalone SVG blueprint. When the launcher bar falls back to the bundled example config, or the config fails to parse, an inline notice bar under the launcher says so (info for the example config, warn carrying the parse error) and can be dismissed. A `Sessions` toggle replaces the tree with a ranked list of every session on this machine — title, records, compactions, tool calls, relative time and a 0–100.0 burn bar (one decimal) — sortable and searchable; clicking a row selects it and shows that session's dispatch stats (it does **not** switch to that session — DSH has no such API), and it is only fetched while that view is open. A `View tree` button under the list opens a **read-only preview** of the selected session's tree (the keyboard path is the same one: press `Enter` on the selected row; on the *current* session `Enter` shows a one-off notice instead of previewing, because you are already on its live tree): it fetches `GET /git-tree/history?sessionId=<target>&limit=500` once, feeds the same `buildRelayTree`, shows a banner (`Previewing the event tree of <id> · read-only (not the current session)`) plus a `Back to current session` button that only clears the preview, and hides the two current-session-only buttons (`load earlier`, `load from disk`). It does not switch sessions; the window is the latest 500 records, and lane labels fall back to `callId` because a preview has no `catalog` — the lanes themselves are still built. A separate `Recent 6` toggle (off by default) keeps the main session plus only the 6 subagents that worked most recently: still-running ones first, then by end time newest first, then original order, and the main session never takes one of the six slots. It trims the display after the tree is built, so forks and merges are computed on the full set; the remaining lanes are renumbered (main session 0, the rest 1..6) along with each row's lane index, exports follow the filtered data, and turning it off restores the old behaviour exactly.

## 图形词典 / Glyph dictionary

> English: 15 glyphs, one per event family; the shape (not the color) carries the meaning, and the test glyph turns red on failure.

| 图形 | 含义 | 何时出现 |
| --- | --- | --- |
| 带勾圆圈 | 审查 | `team_status_check` / `team_board` / `team_task_*` / `cordis_inspect_*`，或工具名含 `review` / `inspect` / `check`；连续 ≥3 个只读工具也会折叠成「审查 N 处」 |
| 空心圆 | 提交 | `write` / `edit` / `apply_patch` / `office_*`，或命令含 `git commit` |
| 实心圆 | 推送 | `present` / `matrix_publish` / `video_ship` / `plugin_manager`，或命令含 `git push` / `npm publish` / `gh release`；一轮里最后一条带正文的助手回复也算「交付点」 |
| 绿 ✓ / 红 ✕ | 测试 / 失败 | 命令或工具名匹配测试类（`pytest` / `vitest` / `jest` / `npm test` / `cargo test` / `tsc` / `eslint`）；失败时同一个图形变红 ✕ |
| 红实心圆 + `!` | 错误 | `turn-error` 事件，或工具结果 `isError` |
| 红描边 ↻ | 重试 | `model-retry` 事件 |
| 折角方块 | 产物 | `mcp__forma__export` / `pcb_build` / `video_from_run` / `video_idea_to_film` |
| 琥珀圆环 | 等待 | `wait_agent` / `ask_user_question`；上下文压缩（compaction）也用它 |
| 虚线圆环 | 交叉引用 | `send_message` / `list_agents`（能对上是哪条子泳道时会落到那条泳道上） |
| 菱形 | 派发 | `team_dispatch` / `team_task_create` / `team_task_update` / `skill`，以及子泳道里的「任务 …」行 |
| 空心圆环 | 分叉 | 开子代理的节点（`subagent` 等） |
| 双环 | 合流 | 子 Agent 结束后的「合并 …」行 |
| 小空心圆环 | 起点 | 用户开始一轮；子泳道的第一行 |
| 小圆点 | 普通工具 | 其它工具调用 |
| 方形品牌徽标 | 调用 | 点了顶部工具条里的某个软件（图标底色是它配的 `color`，文字是 `glyph`） |

> 图形与泳道线的交点会被挖一个洞（SVG mask），所以空心圆是干净的「空」，不会被泳道竖线穿过去。

## 配置工具条 / The launcher bar

> English: Entries live in `apps.json` next to `index.js`; edit it and refresh the page (the Host re-reads by mtime). Only editing `index.js` needs a DSH restart. Full reference: `docs/APPS.md`.

工具条的条目来自**插件目录下的 `apps.json`**（和 `index.js` 同级）。最小可用配置：

```json
{
  "apps": [
    {
      "id": "workspace",
      "label": "工作区",
      "kind": "dir",
      "target": "{cwd}",
      "color": "#F59E0B",
      "glyph": "⌂"
    },
    {
      "id": "repo",
      "label": "仓库",
      "kind": "url",
      "target": "https://github.com/<your-name>/<your-repo>"
    }
  ]
}
```

- 仓库自带脱敏的 `apps.example.json`：**没有 `apps.json` 时 Host 自动回退到它**，工具条下方会出现一条 info 提示条说明「正在使用示例配置」（见「界面」一节的截图）；`apps.json` 写坏时同一位置换成 warn 并带解析错误。复制一份改名成 `apps.json` 再改就行，想直接抄配置看 `examples/` 的三份预设。
- `apps.json` 被 `.gitignore` 排除：里面是每个人自己的本机路径，不进公开仓库。
- **改完刷新页面即生效**（Host 按文件 mtime 自动重读）；只有改 `index.js` 才需要重启 DSH。
- **条目可以自带图标**：把 `.svg` / `.png` 放进插件目录的 `icons/`，条目里写 `"icon": "foo.svg"`；没配就退回 `glyph` 文字。尺寸、格式与目录穿越限制见 [`icons/README.md`](icons/README.md)。
- 字段、五种 `kind` 的启动规则、`projects[]` 项目菜单、`{cwd}` 占位符、图标与常见问题，全在 [`docs/APPS.md`](docs/APPS.md)。

## 隐私与安全 / Privacy & security

> English: GitTree reads state the session already holds, sends no model requests and no external network traffic, and only writes a handful of localStorage keys (auto-open flag, launcher call log — which keeps the launched target's path — UI prefs, session-list cache).

- **读什么**：当前会话已有的聊天事件（`nodes` / `runningCalls`）、子 Agent 目录投影（`subagentCatalog`）、以及子会话自己的聊天轨迹或 `turnOutline`（能读到时，用来补子泳道里的工具行）。
- **不做什么**：不发模型请求、不写业务文件、不向外部网络发请求。浏览器端**只**打本机 DSH Host 的**同源**路由，共 7 条：`GET /git-tree/apps`、`GET /git-tree/health`、`GET /git-tree/icon/<id>`、`GET /git-tree/sessions`、`GET /git-tree/stats`、`GET /git-tree/history`、`POST /git-tree/launch`。**没有第 8 条，也没有任何指向外部域名的请求。**（这一行以前只列了 3 条，漏了 health / sessions / stats / history，已在 v1.20.0 补齐。）
- **写什么**：localStorage 八个键——`dsh.gittree.autoOpened.v1.<会话id>`（本会话已自动打开过一次）、`dsh.gittree.calls.v1.<会话id>`（本会话的工具条调用记录，最多 120 条）、`dsh-git-tree:lang`（显式语言：`zh` / `en` / `auto`）、`dsh-git-tree:prefs`（语言/总览/跟随/聚焦偏好）、`dsh-git-tree:view.v1`（当前视图）、`dsh-git-tree:sessions.v1`（会话列表缓存，最多 200 条）、`dsh-git-tree:sort.v1`（用哪个键排序会话）、`dsh-git-tree:staleDismissed:<版本>`（版本不一致提示被点掉过）。**这些都不出浏览器、不写插件文件、不发网络请求，但不全是「纯 UI 状态」**：`dsh.gittree.calls.v1` 的记录里 `detail` 存的是启动目标的路径（`shell` 条目是整条命令行），`dsh-git-tree:sessions.v1` 里是会话标题与项目名这类会话元数据——两处都**没有**对话正文、工具入参出参与工具输出（逐字段清单与代码位置见 [`docs/SECURITY.md`](docs/SECURITY.md) 第 4.1 节）。（这一行以前写「三个键」，v1.20.0 补到六个；本次补上 `lang` 与 `sort.v1`，共八个。）
- **工具条为什么有风险**：它**能启动本机程序**（含可选 `shell` 条目）。所以「能启动什么」只存在于磁盘上的 `apps.json`，浏览器只能送条目 id 和项目 id，路径与命令永远不出 Host。
- **数据出网面**：插件自身零外部网络请求；`/git-tree/icon/<id>` 只从插件目录的 `icons/` 读文件（拒绝目录穿越）。
- 完整威胁模型、每条缓解措施对应的代码位置、以及**明确的残余风险**，见 [`docs/SECURITY.md`](docs/SECURITY.md)。

**English (privacy).** GitTree only reads state the session already holds: existing chat events, the `subagentCatalog` projection, and — when reachable — a child session's own chat nodes or `turnOutline`. It sends no model requests and no traffic to external networks; the only network calls the browser half makes are same-origin requests to the local DSH Host — exactly seven routes: `/git-tree/apps`, `/git-tree/health`, `/git-tree/icon/<id>`, `/git-tree/sessions`, `/git-tree/stats`, `/git-tree/history`, `/git-tree/launch`; there is no eighth and nothing points at an external domain. It writes exactly eight localStorage keys: `dsh.gittree.autoOpened.v1.<sessionId>` (this session was already auto-opened once), `dsh.gittree.calls.v1.<sessionId>` (this session's launcher call log, at most 120 entries), `dsh-git-tree:lang` (explicit language: `zh` / `en` / `auto`), `dsh-git-tree:prefs` (language/overview/follow/focus preferences), `dsh-git-tree:view.v1` (current view), `dsh-git-tree:sessions.v1` (session-list cache, at most 200 entries), `dsh-git-tree:sort.v1` (which key the session list is sorted by), and `dsh-git-tree:staleDismissed:<version>` (a stale-version notice was dismissed). They never leave the browser, write no plugin file and make no network request, but **they are not all pure UI state**: each `dsh.gittree.calls.v1` record keeps the launched target's path in `detail` (for `shell` entries, the entire command line), and `dsh-git-tree:sessions.v1` holds session titles and project labels — neither stores conversation bodies, tool arguments/outputs or tool results (field-by-field list and code locations: `docs/SECURITY.md` section 4.1). The launcher bar is the sharp edge — it can start local programs — which is why executable targets and arguments exist only in `apps.json` on disk and the browser can submit nothing but entry ids. The plugin itself never opens an outbound network connection, and the icon route reads only from the plugin's `icons/` directory. See `docs/SECURITY.md` for the full threat model and residual risks.

## 已知限制 / Known limits

> English: Honest list — tail window of 1200 rows, static SVG export, two languages, the `apps.json` fallback covered only in a temp sandbox (`test/fresh.mjs`), never against a real install, restart-required Host edits, no per-package URL for plugin files, and an `inject`-gated registration risk on future DSH versions.

- **七个新指标的值只在「按它排序时」出现**：`事件/调用` / `每事件输入 token` / `输出/输入 token` / `用户消息占比` / `调用间隔波动` / `每轮调用次数` / `工具失败率` 在行上没有常驻格子（7 个常驻格已经占住 756px 档的余量），不排序就看不到这七个数；420px 以下这一格整体隐藏，窄侧栏只能靠排序本身。**「没显示」既可能是「值为 `null`」也可能是「没按它排序」**——两者在界面上无法区分（值格与其它格子一样，`null` 时整格不渲染，不画 `—` 也不画 0）。**七个值格里有四个是例外，它们的 `0` 都是量出来的**：`用户消息占比` → `0.0000`（全自动会话一条用户消息都没有）、`调用间隔波动` → `0.000`（每个间隔都相等 = 机械式节奏）、`每轮调用次数` → `0.0`（有回合，但这几轮里一次工具都没调）、`工具失败率` → `0.0000`（有 `tool/result`、一条都没失败 —— 分母为 0 时是 `null`，那一格根本不渲染）；另外三个（`事件/调用`、`每事件输入 token`、`输出/输入 token`）判空是 `<= 0`，`0` 确实不渲染。所以这几格不能按上面那句读成「没量到」。
- **单会话最多 1200 行**：超出只保留尾部窗口，页首提示「已折叠更早的 N 个事件」；窗口边界不会把一次派发（fork → 任务 → 结果 → merge）切成两半。
- **早先的子 Agent 需要手动往回翻**：长会话只加载尾部一页时，更早的子 Agent 不在窗口里，页脚的「加载更早的子代理」按钮才把它们带回来。
- **SVG 导出是静态快照**：不含流动光线、悬停 tooltip 与滚动跟随，只是这张树的定格图。
- **界面语言只有中英**：`STRINGS` 表目前 zh/en 两套，键集由测试保证相等；加第三种语言要同时改实现与测试。
- **Host 回退分支只在沙箱里覆盖**：七条路由在真实安装态已有探测（见「验证」一节的 `npm run verify:live`），但「`apps.json` 缺失 → 回退 `apps.example.json`」这条分支由 `test/apps-host.mjs`（假 ctx）与 `test/fresh.mjs`（临时目录，故意不拷 `apps.json`）覆盖——两者都不用真机缺配置，也就都**不是**「真装一份、真删配置」的端到端回归。
- **改 Host 半边必须重启 DSH**：`index.js` 在 DSH 主进程启动时被 import，改完刷新页面不会生效；浏览器半边 `client.js` 刷新页面即可。
- **插件文件没有「按包名单独取」的 URL**：客户端插件被拼进一条聚合请求（`/plugins/??...`）发给页面，所以 `GET /plugins/??@local/dsh-git-tree/client.js` 这种单取写法会 404，属正常现象；要确认装没装成，看聚合响应里有没有该包，或直接看右侧栏有没有 GitTree 标签。
- **`inject` 是服务门控，降级兜不到「服务不存在」**：`client.js` 的 `inject` 里有 `sidebarRightTabs` 等五个服务。若某个 DSH 版本缺 `sidebarRightTabs`，Cordis 根本不会执行 `apply`，于是 `shell.overlay` 降级抽屉也永远跑不到——它只覆盖「register 抛错」，不覆盖「服务缺失」。当前版本五个服务都在，属未来升级风险。
- **演示模式是静态样例数据**：`演示` 按钮展示的是内置样例（含一次并行派发），不读真实会话。
- **子会话轨迹可能读不到**：子 Agent 已删除、或轨迹还没落盘时，子泳道只显示「任务 / 结果 / 合并」，不会补它自己的工具行。
- **工具条项目要手配**：`projects[]` 不会从磁盘扫描生成，模型/工程路径得自己写。
- **没有构建与发布链**：插件零构建、以 `link:` 方式加载；`package.json` 里 `private: true`，暂不作为 npm 包分发。

![长会话被压缩后：只画几十行，底部如实说明缺的是被修剪掉的记录](docs/shots/compacted.png)

![能翻回去的会话：点一次「加载更早的事件」，339 行 → 443 行](docs/shots/paged.png)

> 遇到问题先看 [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md)——按「症状 → 原因 → 怎么办」写，每节末尾的 `> 出处：` 指到仓库里的真实代码或文档。

## 开发 / Development

> English: Zero build — edit `client.js` and refresh the page; edit `index.js` and restart DSH. `npm test` runs `node --check` over seven entry files (the last one, `scripts/lint-css-geometry.mjs`, is a static CSS check — see below) plus five test files, two gates (CHANGELOG completeness, docs consistency) and one script self-test (`audit-sort-keys.mjs --self-test`), `npm run pii` runs the PII scan, `npm run verify:live` probes the Host routes on a running DSH, and `npm run metrics:check` audits candidate metrics against four publishing gates (deliberately kept out of the test chain). The `examples/` directory ships three ready-to-copy `apps.json` presets (desktop apps, web links, mixed).

- **零构建**：`client.js` 是被 DSH 原样拼接进浏览器的经典脚本，改完**刷新页面**即可；`index.js` 是 Host 模块，改完要**重启 DSH**。
- **跑测试**（Node ≥ 20）：`npm test` = 语法检查（`node --check`，覆盖 7 个入口：`client.js`、`index.js`、两个验证脚本、changelog 脚本、`test/examples.mjs`、`scripts/lint-css-geometry.mjs`）+ 一个**静态 CSS 几何检查**（`scripts/lint-css-geometry.mjs`：找出「`flex-grow>0` 却没有 `min-width:0` 也没有 `overflow`」的规则，只报警告不阻断）+ 五套测试（`test/logic.mjs` 纯逻辑、`test/apps-host.mjs` Host 路由、`test/examples.mjs` 预设、`test/install.mjs` 安装器、`test/fresh.mjs` 全新安装）+ 两个闸门（`scripts/check-changelog-completeness.mjs` 校验 CHANGELOG、`scripts/docs-check.mjs` 校验文档与实现是否一致）+ 一条脚本自检（`scripts/audit-sort-keys.mjs --self-test`：26 个排序键的质量普查脚本（`SORT_KEYS` 必须与 `SESSION_SORT_KEYS` 同序；本版两边都是 26 个键、`argsCharsPerCall` / `streamElsPerMsg` / `reasoningShare` / `toolLatencyMedianMs` / `streamP90Ms` / `readLinesMed` 已通过双口径复核接进来，见 `docs/ARCHITECTURE.md` 第 79 节），18 条内联 fixture 断言）；也可以分开跑 `npm run test:logic` / `npm run test:host` / `npm run test:examples` / `npm run test:fresh`。
- **PII 扫描**：`npm run pii`（= `node scripts/pii-scan.mjs`）扫 git 视角下会被提交的文件，命中本机绝对路径 / 用户目录 / token / 私钥 / 硬编码凭据即 exit 1；行尾写 `// pii-allow` 或 `# pii-allow` 可豁免单行。
- **活体验证**：`npm run verify:live`（= `node scripts/verify-live.mjs`）对运行中的 DSH 打一遍 Host 路由，需要 `--url` 指到端口、401 时再补 Cookie；完整用法见下方「验证」一节。
- **指标审查器**：`npm run metrics:check`（= `node scripts/check-metric-candidates.mjs`）在发布指标前审一份候选 JSON，四道门槛任一驳回即 exit 1 —— G1 取值数（非 null 不同取值 ≥ 3）、G2 与已发布指标的冗余（tie-aware Spearman，`max|ρ| > 0.8`）、**G3 分母污染**（`|ρ(指标, 分母)| > 0.3`）、G4 假零密度（`=0` 占比 > 30% 时比「分母 ≤ 2 / ≥ 3」两批，差 > 15 个百分点）。**它不接进测试链**（要喂真实普查数据）；先跑 `--self-test` 验审查器本身，`--help` 有输入形状与退出码。
- **文档引用检查**：`npm run docs:refs`（= `node scripts/check-doc-refs.mjs`）扫**全部** `.md`（11 个，含 `CHANGELOG` / `CONTRIBUTING` / `examples` / `icons`），三类机械判据：文档里的「第 N 节」必须在 `docs/ARCHITECTURE.md` 有对应定义（数字精确相等，「第 33 节」存在不算「第 3 节」存在）、`CHANGELOG.md` 里的「见 vX.Y.Z」必须在该文件里定义过、文档提到的 `scripts/*.mjs` / `test/*.mjs` / `docs/*.md` 必须真的存在。exit 0 = 全通过 / 1 = 抓到悬空引用（结论为否，不是程序出错）/ 2 = 关键文件缺失或参数错；`--self-test` 用 8 条已知答案夹具验它自己真会红，`--skip c1` 可临时跳一类，`--json` 给机器读。**它没接进 `npm test`，也没接进 CI**（CI 的 test 作业只跑 `npm test` 与 `npm run pii`），要跑得手动跑；与 `scripts/docs-check.mjs` 的分工是「它扫得更宽、多查节号与版本两类，但只管引用是否存在，不管引用是否贴切」。

- **安装器**：`node scripts/install.mjs --profile desktop --dry-run` 先看计划，去掉 `--dry-run` 真装。
- **工具条配置预设**：`examples/` 有三份可直接抄的 `apps.json`——`desktop-apps.json`（4 条桌面软件）、`web-links.json`（3 条纯链接）、`mixed.json`（1 条程序 + 带 2 个项目的 `projects[]` 菜单）；字段速查、`{cwd}` 与 `shell` 的安全提醒见 `examples/README.md`。复制成插件目录的 `apps.json` 后刷新页面即生效。
- **目录结构**：

```text
dsh-git-tree/
├─ index.js              Host 半边：/git-tree/apps|health|sessions|stats|history|icon|launch 七条路由
├─ client.js             浏览器半边：经典脚本，泳道树 + 工具条 + 交互
├─ cordis.patch.yml      Cordis bundle 补丁（把插件插进 profile）
├─ package.json          dsh.bundle / dsh.client 声明 + npm scripts
├─ apps.example.json     脱敏的工具条示例（缺 apps.json 时回退到它）
├─ apps.json             本机个人配置（.gitignore 排除，不随仓库分发）
├─ icon.svg              插件图标
├─ icons/                条目自定义图标（.gitkeep + README：尺寸/格式/穿越限制）
├─ examples/             工具条配置示例：三份可照抄的 apps.json + 说明
├─ locale/{zh,en}.json   插件指南页元数据文案
├─ docs/
│  ├─ ARCHITECTURE.md    两个半边、加载链路、折叠算法、关键不变量
│  ├─ SECURITY.md        威胁模型与残余风险
│  ├─ APPS.md            工具条配置完整参考
│  ├─ TROUBLESHOOTING.md 排障手册：症状 → 原因 → 怎么办（每条带代码出处）
│  ├─ DETAIL.md / DETAIL.zh.md   插件指南详情页（界面导览/图形词典/排障）
│  ├─ preview.svg        指南页旧占位图（已被 shots/ 截图取代）
│  └─ shots/             截图 9 张：hero / panel-real / demo / search / export / lang-en / apps-notice / compacted / paged
├─ scripts/
│  ├─ install.mjs        link 安装 / 卸载（--dry-run / --force / --uninstall）
│  ├─ pii-scan.mjs       发布前 PII 扫描
│  └─ verify-live.mjs    对运行中的 DSH 验 Host 路由（--url / --cookie / --json）
└─ test/
   ├─ logic.mjs          纯函数测试（node:vm 里跑 client.js）
   ├─ apps-host.mjs      Host 路由测试（假 ctx，不用重启 DSH）
   ├─ examples.mjs       工具条预设门禁（三份 examples 真喂给 Host）
   ├─ install.mjs        安装器单测（临时 dshHome，坏 index.js 必须装不上）
   └─ fresh.mjs          全新安装：沙箱里没有 apps.json、没有会话根
```

架构细节（两个半边怎么切、数据怎么流、折叠/分类/并行收口算法、为什么单 SVG + 绝对定位）见 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)。

## 验证 / Verification

> English: Four layers, fastest first — `npm test` (syntax over seven entry files, plus a static CSS geometry check, five test files, two gates and one script self-test), `npm run pii` (pre-publish scan), `npm run verify:live` (probes the Host routes on a running DSH), and `npm run verify:history` (replays a real on-disk session file; deliberately not part of `npm test`).

由快到慢四层，前两层进 CI，后两层都要真环境（一台开着 DSH 的机器 / 一份真实会话文件）：

1. **语法 + 单测**：`npm test` = 语法检查（`node --check`，7 个入口）+ 静态 CSS 几何检查（`scripts/lint-css-geometry.mjs`）+ 五套测试（`test/logic.mjs` / `test/apps-host.mjs` / `test/examples.mjs` / `test/install.mjs` / `test/fresh.mjs` 全新安装）+ 两个闸门（`scripts/check-changelog-completeness.mjs` 校验 CHANGELOG，`scripts/docs-check.mjs` 校验文档与实现一致，细节见第 2 条）+ 一条脚本自检（`scripts/audit-sort-keys.mjs --self-test`）。`test/logic.mjs` 用 `node:vm` 跑 `client.js` 的纯函数；`test/apps-host.mjs` 用假 `ctx` 把七条路由的 handler 抓出来直接喂请求——所以**改 Host 也不用重启 DSH 就能验**。CI 在 Windows + Ubuntu × Node 20/22/24 上跑这一套。
2. **发布前 PII 扫描**：`npm run pii`（= `node scripts/pii-scan.mjs`）扫 git 视角下会被提交的文件，命中本机绝对路径 / 用户目录 / token / 私钥 / 硬编码凭据即 exit 1；行尾写 `// pii-allow` 或 `# pii-allow` 可豁免单行。
   **CHANGELOG 完整性**（`npm run changelog`，也已接进 `npm test`）：核对每个 release 区间的提交在 CHANGELOG 里有没有交代。判据分两层——**FAIL 层只放机器能确定判断的事**（每个 tag 有 `## [x.y.z]` 条目 / 条目有必需小节且非空壳 / 顶部版本 == `package.json` == 最新 tag / 版本降序），**WARN 层**才做逐提交关键词匹配。第一版把逐提交匹配写成硬判据，在本仓库产生 17 条假红（提交信息是中文、CHANGELOG 是散文，抽不出英文标识符）——假红会教人忽略闸门，所以降到 WARN，并明说「不等于漏记，也不等于已记载」。`--strict` 才把 WARN 当失败。
3. **对运行中的 DSH 验真实路由**：`npm run verify:live`（= `node scripts/verify-live.mjs`），用 `--url http://127.0.0.1:<端口>` 指向正在运行的实例，验三组判据——`/git-tree/health` 返回 200 且 `{ok, source, count, error, version}` 形状对；`/git-tree/apps` 返回 200、条数与 health 的 `count` 一致、响应里没有 `target` / `args` / `cwd` 与盘符路径、用户目录；对 `health` / `apps` 发 POST 要 405 且 `allow` 含 GET。DSH 的 Web 载体要签名 cookie，裸打是 401，脚本会按提示让你从 DevTools 复制一条 `dsh-auth-*`，用 `--cookie` 或环境变量 `GITTREE_COOKIE` 传进去（脚本不自造签名）；拿不到 cookie 时 exit 2 = 「测不了」，与「检查失败」的 exit 1 分开。`node scripts/verify-live.mjs --help` 有完整用法。
4. **用真实会话文件验 `/git-tree/history`**：`npm run verify:history`（= `node scripts/verify-history-real.mjs`）。

   为什么单独一层、且**不放进 `npm test`**：它要读一台机器上**真实的**
   `~/.dsh/sessions/*/session.v4.jsonl.zstd`，CI 上没有这种文件，放进去只能 skip 或伪造。
   而伪造恰恰是这条检查存在的理由 —— 1.3.0 首版就是「合成夹具全绿、真机上 4602 条 tool/result
   一条都没进来」。所以它**故意**用真文件，只在你本机跑。

   判据全部落在**数据**上，不看代码：`totalRecords`、`tool-result` 节点数、带 `callId` / `argsRaw`
   的比例、`isError` 是否为布尔、kind 分布是否合理、翻页是否零重叠。参考实测（29 MB / 30688 条记录
   的真实会话）：`totalRecords=9898`、`tool-result=203`、`callId 203/203`、`argsRaw 203/203`、
   连翻 6 页 3000 条零重叠。

   `npm test` 对它只做 `node --check`（语法），**不执行** —— 这一点的诚实表述是：
   `npm test` 的绿灯**不覆盖**这条检查，得单独跑。

   参数：`--root <会话根目录>`（默认 `~/.dsh/sessions`）、`--session <sessionId>`（只看某一个）。
   退出码三态，与 `verify-live` 同一套契约：**0** = 检查通过、**1** = 检查发现不一致、
   **2** = 测不了（找不到真实会话 / 缺 `zstd` 解压能力）—— 「测不了」与「检查失败」必须分开，
   否则一个没有会话文件的机器上会得到一条看起来像「插件坏了」的红。

## 贡献 / Contributing

> English: Read `CONTRIBUTING.md` first — three hard rules (classic script, keep the DEBUG seam and tests in sync, always add both zh and en strings), then `npm test` + `npm run pii` before a PR.

开发环境、三条铁律、提 PR 前的自查清单、提交信息格式与代码风格，见 [`CONTRIBUTING.md`](CONTRIBUTING.md)。改动涉及新 UI 文案时，记得同时改 `STRINGS.zh` 与 `STRINGS.en`（键集相等由测试保证）。

## 许可 / License

> English: MIT — see `LICENSE`.

[MIT](LICENSE) © 2026 thewang
