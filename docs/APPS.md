# 工具条配置参考（apps.json）/ Launcher configuration

> 这份文档是 GitTree 顶部工具条的**完整字段参考**，内容按 `index.js` 的真实解析逻辑逐条核对得出（路由、字段、错误码都不是凭印象）。想跑通一条条目，照抄下方「三个完整示例」里的占位符，把路径换成你自己的即可。

## 文件在哪、什么时候生效

| | |
| --- | --- |
| 位置 | **插件目录**，和 `index.js` 同级：`<插件目录>/apps.json` |
| 缺省回退 | 没有 `apps.json` 时读同目录的 `apps.example.json`（脱敏示例），`/git-tree/apps` 与 `/git-tree/health` 的 `source` 为 `"example"` |
| 都没有 | `source: "none"`：Host 返回空 `apps` 数组、不报错；**面板不会变空**，会退回内置兜底清单（GitHub / SOLIDWORKS / 立创EDA Pro / forma 四条只有展示信息的图标） |
| 什么时候重读 | Host 每次取配置都比对**文件路径 + mtime**，变了就重读。**改完保存，刷新页面即生效** |
| 什么时候要重启 DSH | 只改 `apps.json` / `client.js` → 刷新页面；改 `index.js`（Host 后半边）→ 重启 DSH（`/git-tree/health` 的 `stale` / `clientStale` 就是把这条规则做成机读字段） |

> 面板只在**页面加载时取一次** `/git-tree/apps`，之后不再请求：改完 `apps.json` 要**刷新页面**才看到新条目（Host 每次取配置都按 mtime 重读，但面板没有第二次请求）。
>
> 面板**会**在工具条下方显示一条配置来源提示条（`data-gt="apps-notice"`、`role="status"`），内容由 `/git-tree/apps` 的 `source` / `error` 决定：
>
> - `error` 非空 → **warn**（黄）：`工具条配置解析失败：<error>`（`error` 压成一行、最多 160 字符）；此时即使 `source` 是 `example` 也只显示这一条（**warn 优先**）；
> - `source` 为 `example` → **info**（灰）：说明当前用的是插件自带示例配置，把 `apps.example.json` 复制成 `apps.json` 后再改成自己的；
> - `source` 为 `user` / `none` 且没有 `error` → 不提示（`none` 时工具条退回内置兜底图标，见上表）。
>
> 提示条右侧的「知道了」按钮只隐藏**本次渲染**：状态存在组件内存里、不写 `localStorage`，**刷新页面后会重新出现**。真机效果（工具条下方的 info 提示 + 三条示例条目）：
>
> ![没配 apps.json 时，工具条下方出现示例配置提示条](shots/apps-notice.png)

> `apps.json` 被 `.gitignore` 排除：里面是每个人自己的本机路径，**不进公开仓库**，也**不随插件分发**。仓库只带脱敏的 `apps.example.json`。发布前 PII 扫描（`npm run pii`）会检查它没有被 git 跟踪。

## 顶层结构

两种都接受（等价）：

```json
{ "$comment": "可选，随便写说明", "apps": [ ] }
```

```json
[ ]
```

- `$comment` 只是一个普通字段，解析时忽略。
- `apps` 里任何一条写坏（缺 `id` / 缺 `target` / `id` 重复 / 不是对象）会被**跳过**，不影响其它条目；整个文件 JSON 坏掉（或顶层既不是数组也不是 `{ "apps": [...] }`）时 Host 返回空 `apps`，并在 `/git-tree/apps` 与 `/git-tree/health` 的 `error` 里给出解析错误（HTTP 仍是 200，不会 500）；面板此时退回内置兜底清单。

## 条目字段（`apps[]`）

| 字段 | 必填 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- | --- |
| `id` | ✅ | string | — | 唯一标识（`trim` 后不能为空）。浏览器只送这个 id，**命令永远不经过浏览器**；`id` 重复时只保留第一条 |
| `target` | ✅ | string | — | 启动目标（`trim` 后不能为空），含义由 `kind` 决定（见下表）；支持 `{cwd}` 占位符 |
| `label` | | string | `id` | 图标下方与 tooltip 显示的名字 |
| `kind` | | string | `"exe"` | `url` / `exe` / `dir` / `file` / `shell`；写错或未知值一律按 `"exe"` 处理 |
| `args` | | string[] | `[]` | **只有 `exe` 分支会用到**：逐个参数的字符串数组（**不拼 shell**）；非字符串项被丢弃；支持 `{cwd}` |
| `cwd` | | string | `""` | 子进程工作目录，**只有 `exe` / `shell` 会用到**（`dir` / `file` 走系统打开器，没有 cwd 概念）；这个字段本身**不**展开 `{cwd}`；空则用调用方给的工作区，再空则继承父进程 |
| `color` | | string | `"#3B82F6"` | 图标底色（`#RRGGBB`） |
| `glyph` | | string | `""` | 图标里的文字/符号（`GH` / `SW` / `>_` / emoji 都行）；没有 `icon` 时显示 |
| `icon` | | string | `""` | `icons/` 目录内的**文件名**（不要写路径）；`.svg` 按 `image/svg+xml` 发，其余扩展名一律按 `image/png` 发；配了就只显示图标、不回退 `glyph` |
| `note` | | string | `""` | 说明，悬停 tooltip 显示；也是 `/git-tree/apps` 会发给浏览器的字段之一 |
| `projects` | | object[] | `[]` | 项目级条目：一条软件挂多个工程/模型，见下节 |

## 五种 `kind` 的启动规则

下面是**不带项目**的普通点击（带 `projectId` 的调用另有一套规则，见下节）：

| kind | `target` 是 | 怎么启动 | 校验/失败 |
| --- | --- | --- | --- |
| `url` | `http(s)://…` 链接 | 交给系统默认浏览器（Windows `cmd /c start`，macOS `open`，Linux `xdg-open`） | 非 `http(s)` 一律 `bad-target` 400（`file:` / `javascript:` 被挡）；浏览器有没有真的打开不校验 |
| `exe` | 可执行文件绝对路径，或 PATH 里的名字 | 直接 `spawn(target, args)`，**不经过 shell** | 绝对路径但文件不存在 → `missing-exe` 400；PATH 名（非绝对路径）**不预检**，名字写错时 spawn 的错误被吞掉、接口仍回 `ok: true`；`args` 为空且调用方给了有效 `cwd` 时，会把 `cwd` 作为第一个参数传进去 |
| `dir` | 目录绝对路径 | 交给系统打开器（Windows 上走 `explorer.exe`） | 非绝对路径 → `bad-target` 400；`target` 不存在时退化为打开 `cwd`；连 `cwd` 也没有 → `bad-target` 400（`没有可打开的路径`） |
| `file` | 文件绝对路径 | 交给系统打开器（Windows 上走 `explorer.exe`） | 非绝对路径 → `bad-target` 400；**不检查文件是否存在**，不存在就交给系统，由系统打开器报错 |
| `shell` | **一整条命令行** | Windows `cmd /c <target>`，其它平台 `/bin/sh -c <target>` | 不做转义、不校验路径；见下方「shell 的风险」 |

> `dir` / `file` / `exe` 的路径里不要写用户输入；`{cwd}` 是唯一的占位符。另外 `dir` / `file` / `exe` 的 `target` 里若出现无法解码的字符（配置文件编码坏了），会直接回 `bad-config` 400。

### `{cwd}` 占位符

- `{cwd}` 的值由**面板**在点击时提供：优先取当前会话绑定的工作目录，取不到再退到包含本会话的工作区目录；都没有就是空串。
- Host 只接受**绝对且存在**的目录，否则按空串处理（不报错）。
- 替换发生在 `target`、`args`（以及项目级 `args`）上；替换后必须仍是**绝对路径**才能通过 `dir` / `file` / `exe` 的校验（`exe` 绝对路径还要求文件存在）。
- 典型用法：`"kind": "dir", "target": "{cwd}"` → 「在当前工作区打开资源管理器」。
- `cwd` 字段本身**不**做 `{cwd}` 替换。

## 项目级条目（`projects[]`）

一条软件下挂多个工程/模型/文件时用它：点图标先弹项目菜单，选中才启动；菜单最后一行是「只打开应用（不带项目）」，等价于不带 `projectId` 的老行为。

| 字段 | 必填 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- | --- |
| `id` | ✅ | string | — | 同一软件内唯一；浏览器只送这个 id，路径不进网络；重复 id 只保留第一条 |
| `path` | ✅ | string | — | 非 `url` 项目必须是**绝对路径**（否则整条被静默丢弃、菜单里看不到）；`kind` 为 `url` 时是 `http(s)` 链接 |
| `label` | | string | `id` | 菜单里显示的名字 |
| `kind` | | string | `""` | 只能是 `url` / `exe` / `dir` / `file` / `shell` 之一；**只有 `"url"` 会真正改变打开方式** |
| `args` | | string[] | `[]` | 仅外层 `kind` 为 `exe` 时：追加给程序的参数（项目路径**总是**第一个参数），支持 `{cwd}` |
| `note` | | string | `""` | 说明（当前版本不下发到浏览器，只是配置里的注释性字段） |

启动规则（按代码真实分支；生效类型 `pkind = projects[].kind || 外层 kind`）：

| 生效 `pkind` | 外层 `kind` | 选中项目后 |
| --- | --- | --- |
| `url` | 任意 | 浏览器打开 `projects[].path`；不是 `http(s)` → `bad-target` 400。这条**不检查**文件是否存在 |
| 非 `url` | `exe` | 先查 `projects[].path` 是否存在（否则 `missing-project` 400），再 `spawn(target, [项目路径, ...projects[].args, ...外层 args])` —— 直接打开那个模型/工程 |
| 非 `url` | `dir` / `file` / `shell` | 先查 `projects[].path` 是否存在（否则 `missing-project` 400），再交给系统打开器打开项目路径（`shell` 外层带项目时**不会**执行命令行，按打开文件处理） |

> ⚠️ 常见误解：外层是 `exe` 时，子项写 `kind: "dir"` **不会**变成「打开资源管理器」——外层 `exe` 的分支只认「把项目路径作为参数传给 exe」。想让某个项目点开就是目录，请单独配一条外层 `kind: "dir"` 的条目。

## 三个完整示例

### 1. 最小示例：一条链接

```json
{
  "$comment": "最小可用：只需要 id + kind + target",
  "apps": [
    {
      "id": "repo",
      "label": "仓库",
      "kind": "url",
      "target": "https://github.com/<your-name>/<your-repo>"
    }
  ]
}
```

点一下：默认浏览器打开这个链接，树上多一个「调用 仓库」节点，并从图标飞一条光线过去。

### 2. exe + 多个项目（SOLIDWORKS 风格）

路径全部是占位符，填你自己的安装位置与工程位置：

```json
{
  "apps": [
    {
      "id": "cad",
      "label": "CAD",
      "kind": "exe",
      "target": "<INSTALL_DIR>\\<VENDOR>\\<APP>.exe",
      "color": "#C8102E",
      "glyph": "CAD",
      "note": "点图标先选项目，再用这个程序打开对应文件",
      "projects": [
        {
          "id": "bracket-a",
          "label": "支架 A",
          "path": "<PROJECT_DIR>\\cad\\bracket-a.SLDPRT"
        },
        {
          "id": "bracket-b",
          "label": "支架 B",
          "path": "<PROJECT_DIR>\\cad\\bracket-b.SLDPRT"
        }
      ]
    }
  ]
}
```

选中「支架 A」后实际执行：`<APP>.exe "<PROJECT_DIR>\\cad\\bracket-a.SLDPRT"`（路径作为第一个参数，不拼 shell 字符串）。

同一份配置里也可以配目录与工作区：

```json
{
  "apps": [
    { "id": "workspace", "label": "工作区", "kind": "dir", "target": "{cwd}", "glyph": "⌂" },
    { "id": "docs", "label": "文档", "kind": "file", "target": "<DOCS_DIR>/notes.md", "glyph": "MD" }
  ]
}
```

> `<DOCS_DIR>` 换成你自己文档目录的**绝对路径**（`dir` / `file` 只接受绝对路径，占位符原样传给 Host 会 400）。仓库里不出现任何真实盘符路径——这是 `npm run pii` 的硬要求。

### 3. shell（有风险，谨慎使用）

> **风险提示**：`shell` 会把 `target` 当一整条命令行执行（Windows `cmd /c`、macOS/Linux `/bin/sh -c`）。它存在的意义只是兼容「参数写不成数组」的老软件；能用 `exe` + `args` 表达的，不要用它。命令只来自磁盘配置，浏览器送不进来，但**能改 `apps.json` 的人就能让 DSH 执行任意命令**。

```json
{
  "apps": [
    {
      "id": "terminal-here",
      "label": "终端",
      "kind": "shell",
      "target": "start pwsh -NoExit -Command Set-Location -LiteralPath '{cwd}'",
      "color": "#0EA5E9",
      "glyph": ">_",
      "note": "在本机开一个终端（示例，按你的 shell 改写）"
    }
  ]
}
```

这条命令里的 `{cwd}` 会被替换成当前工作区目录；当前实现**只保证它非空时是存在的绝对路径，不做 shell 转义**，所以 `shell` 条目不要拼接 `{cwd}` 以外的外部输入。更安全的等价写法是 `kind: "exe"` + `"target": "<你的终端程序绝对路径>"`，让插件把工作目录作为参数交给它。

## 图标

1. 把 `.svg` / `.png` 放进插件目录的 `icons/`（仓库自带这个目录，格式说明见 `icons/README.md`；`package.json` 的 `files` 白名单含 `icons`，会随包分发）；
2. 条目里只写**文件名**：`"icon": "foo.svg"`；
3. `GET /git-tree/icon/<id>` 只从 `icons/` 读文件：`file = resolve(ICON_DIR, app.icon)` 解析之后，必须落在 `ICON_ROOT = resolve(ICON_DIR) + 目录分隔符` 之下，且文件存在，否则与「文件不存在」一样回 `404 { "code": "not-found" }`。
   - 关键是**按目录分隔符比较**，不是裸字符串前缀：`"icon": "../icons-evil/leak.svg"` 这种「同级 + 同前缀」目录也读不到（早期版本用裸前缀会放行，已修复；`test/apps-host.mjs` 里有这条穿越用例）。
   - `../x.svg`、`../../x`、盘符绝对路径都读不到。
4. 响应头：`.svg` → `image/svg+xml`，其余扩展名一律 `image/png`（`.jpg` / `.webp` 的头是错的，别用）；`cache-control: public, max-age=300`（5 分钟，换同名文件后可能仍显示旧图，硬刷新或等 5 分钟）。
5. 面板渲染：`hasIcon` 为真时显示 `<img src="/git-tree/icon/<id>">`，否则显示 `glyph`，`glyph` 为空就取 `label` 前两个字符；底色用 `color`（缺省 `#3B82F6`）。图标 404 时**不会**回退到 `glyph`，显示的是破图。

## 诊断路由与错误码

七条路由（Host 半边全部在这里）：

| 路由 | 注册方式 | 方法 | 请求 | 成功响应 |
| --- | --- | --- | --- | --- |
| `/git-tree/apps` | exact | GET | — | 200 `{ apps, source, error }` |
| `/git-tree/health` | exact | GET | — | 200 `{ ok: true, source, count, error, version, repoVersion, stale, clientStale, sessions }` |
| `/git-tree/launch` | exact | POST | `content-type: application/json`；体 `{ id, projectId?, cwd? }`；上限 16 KiB | 200 `{ ok: true, launched: {...} }` |
| `/git-tree/icon/<id>` | prefix | GET | 路径里只有条目 `id` | 200 图标字节；失败 404 `{ code: "not-found" }` |
| `/git-tree/sessions` | exact | GET | `?sort=<key>&order=<desc\|asc>&limit=<n>&offset=<n>&q=<substring>`（全省略 = `burn` / `desc` / 从第 0 条起 200 个会话；结果缓存 30 秒） | 200 `{ ok, root, truncated, partial, total, missing, rootAbsent, scanned, hasMore, sessions[] }` |
| `/git-tree/stats` | exact | GET | `?sessionId=<id>`（白名单 `[A-Za-z0-9._-]+`） | 200 `{ ok, session, rhythm, effectiveness, dispatch, turns, calls, callsPerTurn, retries }` |
| `/git-tree/history` | exact | GET | `?sessionId=<id>&before=<seq>&limit=<n>`（`before` 省略 = 最新一页；`limit` 默认 500、最大 2000） | 200 `{ ok, sessionId, nodes[], nextBefore, hasMore, totalRecords, truncated }` |

字段细节：

- `/git-tree/apps` 的 `apps[]` **只有展示字段**：`id` / `label` / `color` / `glyph` / `hasIcon` / `kind` / `note` / `projects[]`（每项只有 `id` / `label` / `hasPath`，`hasPath` 恒为 `true`）/ `projectCount`。**不含** `target` / `args` / `cwd` / `icon` 文件名 / 项目 `path`。
- `source` 是 `user` / `example` / `none`；`error` 是最近一次解析错误（正常为 `null`）。
- `/git-tree/health` 的 `count` 是本次快照的条目数。
- `/git-tree/health` 的 `version` 是**加载时快照**：模块加载那一刻读一次 `package.json`，之后不再重读；读不到为 `null`。这个语义没变。
- `/git-tree/health` 的 `repoVersion` 是**磁盘现值**：每次请求都现读插件目录的 `package.json`，读不到为 `null`。必须现读 —— 缓存成常量就等于没修，那正是 `version` 停在旧值上的原因（见 `docs/ARCHITECTURE.md` 第 21 节）。
- `/git-tree/health` 的 `stale` 是**Host 代码**的诊断：比的是插件目录里 `index.js` 内容的 sha256（模块 import 时算一次，每次请求现读磁盘再算一次），**不是版本号**。为 `true` 表示磁盘上的 Host 代码与进程里正在跑的那份不是同一串字节 —— **只有重启 DSH 才用得上**。版本号不同但 Host 代码逐字相同时它是 `false`（v1.30.0 → v1.31.0 就是这样）；反过来改一行注释也会让它变 `true`，这是刻意的保守：宁可多提示一次重启，也不漏提示。
- `/git-tree/health` 的 `clientStale` 是**浏览器代码**的诊断（同一套 sha256 比较，对象是 `client.js`）：为 `true` 表示浏览器半边变了，**刷新页面就能用上**，不需要重启。两个字段回答两个不同的问题，别混：**`stale` = 重启才生效；`clientStale` = 刷新就生效**。它们互相独立，可以同时为 `false`（那一版只改了文档），也可以 `stale: false` + `clientStale: true`（只改了浏览器半边）。
- 为什么必须比代码而不是版本号：一个版本号同时覆盖两个半边（`client.js` 刷新即生效、`index.js` 只有重启才重新 `import`），只比版本号就会替另一半下结论 —— v1.30.0 / v1.31.0 两次升号只改了浏览器半边与文档，`stale` 却喊「需要重启」，用户重启完什么都没变。推理与代价见 `docs/ARCHITECTURE.md` 第 41 节。
- 指纹**算不出来时回退到旧口径**：任一侧 hash 为 `null`（文件被删 / 读不到 / 不是普通文件）→ 退回「`repoVersion` 与 `version` 都非 `null` 且不相等」。**不报 `false`** —— `false` 是一个断言（「不用重启」），没有证据时下这个断言，与旧实现误报属于同一类错误：都在替用户下结论。
- 为什么要有这两个字段：插件是软链安装的，改了仓库里的文件**不重启 DSH，Host 侧改动就不生效**；只报 `version` 时面板一个字都不会提「需要重启」，用户读了文档、打开面板找不到新功能，只会以为插件坏了。
- `/git-tree/health` 的 `sessions` 是**上一次扫描的缓存摘要**，形状 `{ scanned, total, partial, cached }`。
- **`cached: false` 表示还没扫过盘**：此时 `scanned` / `total` / `partial` 三个**都是 `null`**（= 未知），不是 `0`。`null` 与 `0` 必须分开读 —— `0` 的含义是「**扫过，而且真的是 0**」，`null` 才是「不知道」。把「缓存还没预热」写成 `0`，等于把「没数据」这个结论替用户下了。
- **`cached: true` 时三个值是真值**：`scanned` 是那次扫盘真正统计过的会话数，`total` 是扫到的会话总数，`partial` 表示有会话因预算或解压失败统计不全。
- **`/health` 绝不为这个字段扫盘**（扫一次要解压几百个会话，诊断端点必须轻量）：它只读上一次 `/git-tree/sessions` 留下的缓存。缓存有 30 秒 TTL，所以 `cached: true` 只说明「扫过」，**不说明「此刻是新的」**。
- 读取方遇到没有 `cached` 的响应（老 Host）→ 按「不知道」处理，别当成「没有会话」；`cached` 不是布尔 `true` 时同样不当真。
- `/git-tree/sessions` 的 `sessions[]` 是 `publicSession` 投影：`id` / `project` / `title` / `mtime` / `bytes` / `records` / `compactions` / `toolCalls` / `burn` / `pressure` / `pressureHeavy`；**`bytes` 是磁盘上会话文件的总大小，扫盘时就有、永不 `null`** —— `records` / `compactions` / `toolCalls` 超出解压预算时是 `null`，`bytes` 仍是这一行唯一有值的统计；**它现在会显示在会话行上**，格式化后如 `32.2MB` / `566KB`（1024 进制、最多 1 位小数不补零，进位只进不退：`1024` 显示 `1KB`、`1048575` 显示 `1MB`）；`bytes` 为 `null` 或坏形状时**不显示**，真为 `0` 时显示 `0B` —— 两者不是一回事。`root` 是扫描根，`total` 是扫描到的会话总数，`missing` 是列目录读不到的项数，`scanned` 是本次真正统计过的会话数，`truncated` 表示结果被截断（默认最多 200 个），`partial` 表示有会话因预算或解压失败统计字段为 `null`（**不伪造 0**）；`burn` 为 `null` 表示三项统计都没算出来（未统计），**不是 0 分**。`pressure` 是**每千条记录的压缩次数**（1 位小数，来历见「为什么不用压缩次数直接排」；**本轮复审：与 `compactions` 的 ρ = 0.9998 —— 它只是压缩次数的归一化视图，不是独立维度**）；`records` 为 `null` 或 `0` 时它是 **`null`**，不是 0 —— 分母不存在，压力无从谈起。`pressureHeavy` 是布尔，取值规则就是 `pressure !== null && pressure >= 20` —— **它是 `pressure` 的阈值视图，不是独立指标**（`pressure` 自身已被复审判为重复轴）。`toolEvenness` 是**工具调用分布的均匀度**（0–1 的 4 位小数），口径、`null` 条件与它跟 `toolDiversity` / `uniqueToolNames` 的区别见下节「`toolEvenness`：工具用得平不平」。`callDensityTrend` 是**工具调用密度的走向**（2 位小数，**方向量**：`> 1` 在加速、`< 1` 在减速），口径、三类 `null` 与它跟所有「水平量」的本质区别见下节「`callDensityTrend`：会话在加速还是减速」。`eventsPerCall` 是**每次工具调用之间发生了多少件事**（事件总数 ÷ 工具调用数，2 位小数），口径、`null` 条件与实测分布见下节「`eventsPerCall`：每次调用之间有多热闹」；**按这个指标排序时，会话行上会显示它的值，其它时候不显示**（条件值格 `.gt-session-sortval`：出现时让趋势格让位 —— 是换格，不是叠加；`420px` 以下整格隐藏）。`tokenInputPerEvent` 是**每个事件平均花掉多少输入 token**（输入 token 总数 ÷ 事件数，2 位小数），口径、两类 `null` 与实测分布见下节「`tokenInputPerEvent`：同一件事花了多少上下文」；**它同样按排序时显示、其它时候不显示**（同 `eventsPerCall`：条件值格，出现时让趋势格让位 —— 换格而非叠加；`420px` 以下整格隐藏）。`outputInputRatio` 是**输出 token 总数 ÷ 输入 token 总数**（**3 位小数**，回答的是「这个会话写得多，还是读得多」），口径、两类 `null`（输入 0 / 输出 0）与实测分布见下节「`outputInputRatio`：这个会话是在读还是在写」；**它同样按排序时显示、其它时候不显示**（同 `eventsPerCall`：条件值格，出现时让趋势格让位 —— 换格而非叠加；`420px` 以下整格隐藏）。`userMessageShare` 是**用户消息条数 ÷ 事件总数**（**4 位小数**，回答的是「这个会话是人在推，还是 agent 在自己跑」），口径、`null` 条件与零值语义见下节「`userMessageShare`：这个会话是人在推还是 agent 在跑」—— **唯独它的 `0` 是真实观测**（会话里确实一条用户消息都没有 = 全自动运行），不是「没量到」，与上面三条相反；**它同样按排序时显示、其它时候不显示**（条件值格，出现时让趋势格让位 —— 换格而非叠加；`420px` 以下整格隐藏）。`callsPerTurn` 是**每轮调用几次工具**（工具调用总数 ÷ 可配对回合数，**1 位小数**），口径、`null` 条件与实测分布见下节「`callsPerTurn`：一轮里调了几次工具」；**它同样按排序时显示、其它时候不显示**（条件值格，出现时让趋势格让位 —— 换格而非叠加；`420px` 以下整格隐藏）。`callGapCv` 是**相邻工具调用间隔的变异系数**（**3 位小数**，**离散量**：接近 `0` = 每隔固定条数就调一次，越大 = 阵发式），口径、三类 `null` 与「间隔全等 → `0` 是真实零」见下节「`callGapCv`：调用节奏规律不规律」；**它同样按排序时显示、其它时候不显示**（条件值格，出现时让趋势格让位 —— 换格而非叠加；`420px` 以下整格隐藏）。`offset` 是本次的翻页起点（只决定从第几条开始发，**不参与** `total` / `truncated` 的计算）；`hasMore` 是布尔，口径为 `offset + 本页实发条数 < 过滤排序后的总数` —— 用**实发条数**表达「已经发出去几条」，不依赖 `slice` 的截断行为（将来 `page` 的来源换成先过滤再截、或按预算截断，这个表达式仍然成立）；**这是防御性写法，不是修复某个已知 bug**：当前 `page` 就是 `slice` 出来的，`page.length = min(limit, total-offset)`，`offset + page.length` 与 `offset + limit` 在现有实现里恒等，不存在「最后一页不足 `limit` 会被谎报成还有下一页」这回事。扫盘失败的空清单回 `hasMore: false`，不假装还能翻。`rootAbsent` 是布尔，为 `true` 表示**会话根还不存在**（刚装插件、或这个项目还没跑过会话，列目录报 `ENOENT`），此时 `missing` 恒为 0 —— 它和 `missing` 讲的是两件事，见下节「`rootAbsent` 与 `missing` 不是一件事」。
- `/git-tree/stats` 的 `session` 与上表同一个投影；`sessionId` 先过白名单正则，再用 `resolve()` 后的路径比到会话根前缀，`../etc` 这类穿越一律 400 `bad-request`，找不到会话是 404 `not-found`。响应另带 `rhythm`：从**整份磁盘历史**算出的压缩节奏，算不出来时为 `null`；形状与取值见下节「`/git-tree/stats` 的 `rhythm`」。同一份历史还带 `effectiveness`：压缩到底有没有用，形状与取舍见「`/git-tree/stats` 的 `effectiveness`」—— 两个对象要一起看，单看 `rhythm` 分不出「上下文在涨」与「压缩在空转」。响应还带 `dispatch`：这个会话**怎么派发子 Agent**（派发数、批次、并行度、最大并发、`wait_agent` 次数），形状、取值与取舍见下节「`/git-tree/stats` 的 `dispatch`」。响应还带 `turns`：这个会话**每一轮花了多久**（可配对的回合数、中位 / 最长 / 最短单轮、会话跨度），形状与 `null` 条件见下节「`/git-tree/stats` 的 `turns`」。响应还带 `calls` 与 `callsPerTurn`：这个会话**一轮要调用几次工具**（`calls` 是工具调用总数，`callsPerTurn` 是它与可配对回合数之比），类型、口径与 `null` 条件见下节「`/git-tree/stats` 的 `calls` 与 `callsPerTurn`」。响应还带 `retries`：这个会话**重试了几次、每次因为什么**（`total` 重试条数、`kinds` 出现过几种不同的 `failure.code`、`byCode` 按 code 计数），形状、口径与 `null` 条件见下节「`/git-tree/stats` 的 `retries`」。
- `/git-tree/history` 的 `nodes[]` 与浏览器侧 `legacy.nodes` **同构**（`kind` / `seq` / `time` / `name` / `argsRaw` / `callId` / `isError` / `blocks`），可以直接喂给 `buildRelayTree`（压缩相关节点的额外字段见下节）；`nextBefore` 是下一页游标（下一页把它当 `before`；没有更早的页时为 `null`），`hasMore` 表示还有更早的页，`totalRecords` 是本次解压映射出的**事件节点**总数（不是文件里的 JSON 行数），`truncated` 表示这次结果不是全量（撞到 6 秒预算提前收尾，或最新一页之外还有更早的记录）。
- `/git-tree/history` 在**没有 zstd 的 Node（< 22.15）** 上仍回 200：`nodes: []` + `degraded: true` —— 不假装成功，也不 500。
- `/git-tree/launch` 成功时 `launched` 形状：`{ app, path }` 或 `{ app, project, path }`（带项目时）。请求里的 `cwd` 必须是绝对且存在的目录，否则被忽略（不报错）。
- 七条路由都先过 DSH 的 `connection.requestRejection` 信任栅栏：未认证/跨源请求在业务逻辑之前就被拒。

### `/git-tree/history` 的翻页：预览怎么往回翻

`/history` 是**无状态**的：它不按 `sessionId` 记游标，每次请求都得自己把 `before` 带上。两条语义：

- `before` 省略 = 最新一页；带 `before=N` = 「要 `seq` 严格早于 N 的那一页」，返回值里的 `nextBefore` 就是下一页的 `before`（实测：`before=13828` 的下一页回 `nextBefore=13331`，游标确实往前走了）。
- 游标由 Host 算，客户端不自己加减。`nextBefore` 为 `null` 时，`hasMore` 即使是 `true` 也不该再翻 —— 没有游标就接不上，硬猜一个数只会拿到重叠或跳空的页。

预览模式（看别人的树）下，翻页入口在**预览横幅**里，叫「加载更早的事件」：

- 点一次 = 再请求一次 `GET /git-tree/history?sessionId=<被预览的会话>&before=<游标>&limit=500`，结果并进**同一棵** `buildRelayTree`，不新开第二棵树；一次点击只翻一页。
- 游标优先用 Host 的 `nextBefore`；老 Host 不返回它时退回「已加载节点里最小的 `seq`」；两样都拿不到就不给按钮（不猜数字）。
- **隔离是客户端职责**：翻页状态自带 `sid`，并树、横幅计数、按钮可见性三处读取都先校验它与当前预览的会话一致，对不上就当没有。换预览 / 退出预览之后，即使某次渲染漏清，上一个会话的节点也进不了下一个会话的树。Host 不做这件事 —— 它本来就不存状态，别指望服务端替你隔离。
- 横幅如实报数：没翻过 →「只加载了最近的 N 条记录（更早的没取）」；翻过但没到底 →「已加载 N 条记录（从早到晚）· 还有更早的没取」；到底 →「已加载全部 N 条记录 · 更早的没有了」；请求失败 →「加载更早的记录失败：HTTP 404」，同时按钮收起（不挂一个点了没反应的按钮）。

### `/git-tree/history` 里与上下文压缩有关的节点

`nodes[]` 除常规事件（`user` / `assistant` / `tool-call` / `tool-result` / `command` / `model-retry` …）外，还有两类描述「上下文被切掉多少」的节点：

| `kind` | 来自磁盘上的哪条记录 | 字段 |
| --- | --- | --- |
| `compaction` | `compaction/start` 建节点；同一 `compactionId` 的 `compaction/summary` **不建新节点**，只把 `tokens` / `rangeStart` / `rangeEnd` 补进来；`compaction/prune` 独立产出一条带 `tokens` 的节点 | `kind` / `seq` / `time`，可选 `tokens` / `rangeStart` / `rangeEnd` / `turn` |
| `turn-end` | `turn/end` | `kind` / `seq` / `time` / `turn` / `reason`，可选的 `durationMs` |

- `tokens`：这次压缩切掉的 token 数，取自 `shadowedTokenCount` 原值（整数，不做单位换算）。
- `rangeStart` / `rangeEnd`：被切掉的记录区间，取自 `shadowedRange.start` / `.end`（即第几条到第几条）。
- `turn`：这次压缩发生在第几轮（`compaction/start` 的 `data.turn`）；`turn-end` 的 `turn` 来自 `turn/end`。
- `reason`：`turn-end` 上原样取 `data.reason.kind`，实测取值 `completed` / `interrupted` / `aborted` / `error`（**四种都真实出现过**；`error` 尤其容易被漏掉 —— 早期只判前三种，那 3 条错误收尾被静默丢弃）；`compaction` 节点只在记录自带了字符串 `reason` 时才带（多数压缩节点没有这个键）。
- `durationMs`：`turn/end` 的 `time` 减去同 `turn` 的 `turn/start` 的 `time`（正数整数毫秒）；**配对不到 `turn/start`、或时间差不是正数时不写这个键**（不是 0、不是 null）—— 面板据此不显示耗时，而不是显示「0 秒」。
- **配对不是可选优化**：`compaction/start` 与 `compaction/summary` 描述的是同一次压缩，各建一个节点会让行数近乎翻倍。实测本机最大会话 **134 个 start + 124 个 summary**，配对后约 134 个 `compaction` 节点；不配对就是约 258 行。找不到配对 start 的 summary 仍单独成节点（不丢数据）。
- `compaction/summary` 的正文（`summary` 字段）**不进入响应**：单条约 9685 字，124 条合计约 1.2 MB，而面板只需要 token 数与区间。

> **这些键可能缺省，缺省不等于 0。** Host 只写它真有的键，**不写 `null`**：老版本 Host 的 `compaction` 节点这四个键一个都没有；`prune` 节点没有 `turn`；配对失败的 summary 兜底节点只有记录自带 `turn` 时才有。消费方必须逐键判空（例如 `typeof node.tokens === 'number'`），不能假定键存在，也不能把缺省当成「切掉了 0 个 token」——那会把「不知道」显示成一个具体的数。

### `/git-tree/stats` 的 `rhythm`

`rhythm` 回答的是**这个会话的压缩在加速还是变慢**，从**整份磁盘历史**算（不是面板窗口），所以它和面板底部那行「压缩节奏」可能给出不同结论 —— 会话越大差得越多。

| 键 | 类型 | 含义 |
| --- | --- | --- |
| `count` | number | 参与计算的压缩次数（`compaction/start` 的条数） |
| `trend` | string | `accelerating` / `steady` / `slowing` / `unknown` |
| `ratio` | number \| null | 前半程平均间隔 ÷ 后半程平均间隔，保留 1 位小数 |
| `firstAvg` | number \| null | 前半程平均间隔（条） |
| `secondAvg` | number \| null | 后半程平均间隔（条） |

- `ratio > 1` 表示后半程压缩得更频繁 = **在加速**：`>= 1.5` 判 `accelerating`，`<= 0.67` 判 `slowing`，中间一律 `steady`。两个阈值是对称的（`1 / 1.5 ≈ 0.67`），1.5 倍以内的变化算「没变」，不在噪声上跳档。
- **`count < 6` 时 `trend` 是 `unknown`，`ratio` / `firstAvg` / `secondAvg` 都是 `null`（不是 0）**：样本不足就不下判断，不拿 3 次压缩编一个趋势。
- 整个节奏算不出来（会话读不到、解压失败）时 `rhythm` 本身为 `null`，同样不伪造零值。
- 实测一例：某会话前半程平均 215 条、后半程 299 条，`ratio` 为 0.7 —— 间隔涨了约 39%，但**没到** `slowing` 的阈值，返回的是 `steady`。这也说明它不是「永远报警」的指标。

> **覆盖率：96.5% 的会话不会给出结论。** 实测本机 200 个会话逐个调 `/git-tree/stats`：**193 个（96.5%）`count < 6`** —— `trend` 一律 `unknown`、`ratio` / `firstAvg` / `secondAvg` 全是 `null`；有真实趋势的只有 **7 个**（`steady` 3 / `accelerating` 3 / `slowing` 1，这 7 个的 `ratio` 落在 0.5~9.6）。全盘复核（本机 1042 个会话，只读扫盘）方向一致：**1020 个（97.9%）压缩次数不足 6 次**。
>
> **这不是「指标坏了」，是「这个会话的压缩次数不够判趋势」。** 但**绝大多数会话根本不会看到这个结论** —— 这对读文档的人是必要信息，否则会以为功能没生效。
>
> 界面在这一点上是**整条不渲染**，不显示「未知」占位：`client.js` 的 `compactionRhythmText` 里 `if (!rhythm || !(num(rhythm.count, 0) >= 6)) return ''`，返回空串即整条不出现。服务端同一条阈值也写死一次：`index.js` 的 `compactionRhythm` 在 `count < 6` 时直接返回 `unknown` + 三个 `null` —— 两边同一口径，改一边等于两边打架。

### `/git-tree/stats` 的 `effectiveness`

`rhythm` 只回答「压缩得多频繁」，`effectiveness` 回答「压缩有没有用」。两者必须一起看：节奏加速既可能是**上下文真的在涨**（未必是坏事），也可能只是**压缩在空转**（明确是坏事），节奏本身分不出这两种诊断。与 `rhythm` 同一次扫描产出，同样从整份磁盘历史算；会话读不到、解压失败时为 `null`（不伪造零值）。

| 键 | 类型 | 含义 |
| --- | --- | --- |
| `successRate` | number | `compaction/summary` 条数 ÷ `compaction/start` 条数，保留 2 位小数 |
| `tokenRatio` | number \| null | 后半程平均切掉 tokens ÷ 前半程平均切掉 tokens，保留 1 位小数 |
| `firstTokens` | number \| null | 前半程平均切掉 tokens（整数） |
| `secondTokens` | number \| null | 后半程平均切掉 tokens（整数） |
| `verdict` | string | `unknown` / `failing` / `churning` / `healthy` / `steady` |
| `comparable` | boolean | `startCount >= 6` 且 `tokenRatio !== null`；为 `false` 时界面不显示这一行 |

`verdict` 按下面的顺序判，**命中即止**：

```text
startCount < 6                                    → unknown（样本不足）
successRate < 0.7                                 → failing（压缩反复失败）
tokenRatio === null                               → unknown
rhythm.trend === accelerating && tokenRatio < 0.7 → churning（空转）
tokenRatio >= 1.0                                 → healthy（收益在升）
否则                                               → steady
```

- **`tokenRatio` 与 `rhythm.ratio` 方向相反，这是故意的**：`tokenRatio = 第二次 / 第一次`（`> 1` = 后半程每次切得更多 = 越有效），`rhythm.ratio = 第一次 / 第二次`（`> 1` = 后半程间隔更短 = 更频繁）。两个数各自读起来都是「越大越好」，但一个说的是**有效**、一个说的是**频繁**，别混用。
- 一次压缩都没开始的会话，`successRate` 按 `1` 算（「没发生」不是「失败」），判据由 `startCount < 6` 兜成 `unknown`。
- `tokenRatio` 需要可用 token 数 `>= 6` 才计算；前半程平均为 0 时也是 `null`（除不出比，不写 0）。
- `failing` 与 `churning` 的处置不同：前者是压缩开始了却没产出摘要，要看**压缩本身为什么失败**；后者是压缩都成功了、但每次切得越来越少，要看**上下文增长是不是快过了压缩能力**。
- `comparable: false` 时界面**整行不显示**（不显示「未知」占位）—— 与 `rhythm` 的「样本不足就不猜」同一条原则。
- 实测一例：约 22 MB 的会话 `successRate` 为 `1`、`rhythm.trend` 为 `accelerating`，单看都正常，但 `tokenRatio` 只有 `0.2`，判 `churning`。同一个指标在约 23.4 MB 的会话上给的是 `healthy`（`tokenRatio` `1.3`，压缩变少、每次切得更多），所以它不是「永远报警」。

> **覆盖率与 `rhythm` 同一条断口：96.5% 的会话判不出结论。** 同一批 200 个会话里 **193 个 `verdict` 为 `unknown`、`comparable` 为 `false`**；有真实结论的只有 7 个，但四个枚举全部出现过（`healthy` 3 / `failing` 2 / `steady` 1 / `churning` 1）。`tokenRatio` / `firstTokens` / `secondTokens` 也只有这 7 个有值（`tokenRatio` 0.3~1.5）。全盘复核（本机 1042 个会话）一致：1020 个（97.9%）`startCount < 6`。
>
> **但 `successRate` 不受影响：n=200，每个会话都有值**（6 个不同取值，范围 0.5~1，p10 / p50 / p90 都是 `1`）。它不需要 6 次样本 —— 一次压缩都没开始时按 `1` 算（「没发生」不是「失败」），拦成 `unknown` 的是 `startCount < 6` 这条判据，不是它。所以**「有 `successRate`」不等于「有结论」**：前者只问「压缩成功没」，后者问「压缩有没有用」，后者要更多样本，别把两者混着读。
>
> 同样地，`comparable: false` 时界面**整行不渲染**（`client.js` 的 `compactionEffectText` 里 `if (!effect || effect.comparable !== true) return ''`），不显示「未知」占位。这不是缺陷，是与 `rhythm` 同一条「样本不足就不下判断」的原则。

### `/git-tree/stats` 的 `dispatch`

`rhythm` / `effectiveness` 看的是**上下文压缩**，`dispatch` 看的是**这个会话怎么派活**：派发了几次、落在多少个助手步里、其中多少个批次是一次发多个、最多同时几个，以及 `wait_agent` 被调了几次。会话读不到、解不出记录时整个对象为 `null`（不伪造零值）。

| 键 | 类型 | 含义 |
| --- | --- | --- |
| `count` | number | 派发次数 |
| `batches` | number | 派发落入的批次数（按 `turn:step` 分组，一个助手步算一批） |
| `parallelBatches` | number | 一次发出 ≥2 个派发的批次数（并行批次） |
| `parallelism` | number \| null | 并行批次 ÷ 批次数 × 100，0..100 整数；`batches === 0` 时为 `null` |
| `maxConcurrency` | number \| null | 最大单批派发数；`count === 0` 时为 `null` |
| `waitCalls` | number | `wait_agent` 调用次数 |
| `waitPerDispatch` | number \| null | `waitCalls ÷ count`，保留 1 位小数；`count === 0` 时为 `null` |
| `comparable` | boolean | `count >= 3`；样本不够时不该拿它下结论 |

- **分组键是 `turn:step`**：同一个助手步里发出多个派发就是**并行**，一个步只发一个就是**串行**。这是从记录里数出来的结构事实，不掺模型判断。
- 一次都没派发的会话：`count` / `batches` / `parallelBatches` / `waitCalls` 为 `0`，`parallelism` / `maxConcurrency` / `waitPerDispatch` 为 `null`（**不是 0**），`comparable` 为 `false`。空目录、解不动时整个 `dispatch` 为 `null`。
- **不做「好 / 坏」评分**：并行还是串行取决于任务 —— 要共享上下文、要按上一个结果决定下一步的，一个接一个做才对。这个对象只把结构说清楚，不给结论。
- 实测一例：约 23.9 MB 的会话派发 **89** 次、落在 79 个批次里、只有 8 个并行批次（`parallelism` 10）、`maxConcurrency` 4、`wait_agent` 74 次（`waitPerDispatch` 0.8）；同一批数据里约 29 MB 的会话只派 6 次、3 个批次全是并行（`parallelism` 100）。跨度 0%–100%，说明它不是恒定值。

### `/git-tree/stats` 的 `turns`

`rhythm` / `effectiveness` / `dispatch` 讲的是结构与代价，`turns` 给整棵树装上**时间刻度**：**每一轮花了多久**。回看一次久远的会话，最想知道的就是「哪一轮卡住了」—— 没有耗时就指不出来。

| 键 | 类型 | 含义 |
| --- | --- | --- |
| `count` | number | 配到耗时的回合数（有同 `turn` 的 `turn/start` 可对的 `turn/end`） |
| `medianMs` | number \| null | 中位耗时（整数毫秒）；`count === 0` 时为 `null` |
| `maxMs` | number \| null | 最长单轮；`count === 0` 时为 `null` |
| `maxTurn` | number \| null | 最长的那一轮是第几轮；`count === 0` 时为 `null` |
| `minMs` | number \| null | 最短单轮；`count === 0` 时为 `null` |
| `spanMs` | number \| null | 会话跨度 = 最后一个 `turn/end` 的 `time` − 第一个 `turn/start` 的 `time`；算不出时为 `null` |
| `comparable` | boolean | `count >= 3`；样本不够时不该拿它下结论 |

- **中位数口径固定为「排序后取 `arr[floor(n/2)]`」，不插值**：偶数个样本落在偏大的那个（100 / 200 / 300 / 400 给出 300）。要的是可复现，不是统计学常数 —— 插值公式写出来没人复核，一行取整反而好解释。
- **`count === 0` 时 `medianMs` / `maxMs` / `maxTurn` / `minMs` / `spanMs` 全是 `null`，不是 0**：没有可配对的回合就是不知道，写 0 会被读成「瞬间完成」。会话读不到、解不出来时整个 `turns` 为 `null`（与 `rhythm` / `effectiveness` / `dispatch` 同一条原则，不伪造零值）。
- **`spanMs` 与单轮耗时是两个尺度**：前者是会话从第一次开始到最后一轮结束的总跨度（小时到上百小时），后者是单轮。实测同一批会话里单轮中位从 10 分钟到 2.3 小时、总跨度 11.7 小时到 140.1 小时，两个数各自回答不同的问题。
- **`comparable: false`（`count < 3`）时 `medianMs` 仍是数字**：它仍是真的中位数，只是样本太少、不该拿来比较会话。
- 实测一例：约 23.9 MB 的会话 44 轮，中位 33 分钟、**最长一轮 8.3 小时** —— 「一轮吃掉一整段工作」这种事实，只有时间刻度说得出来。

### `/git-tree/stats` 的 `calls` 与 `callsPerTurn`

`turns` 说的是**一轮花多久**，它答不了「一轮里干了多少活」。v1.22.0 起响应顶层多两个数，回答**这个会话一轮要调用几次工具**：

| 键 | 类型 | 含义 |
| --- | --- | --- |
| `calls` | number \| null | 工具调用总数（`tool/call` 记录条数，整数）；解不出来时为 `null` |
| `callsPerTurn` | number \| null | `calls ÷ turns.count`，保留 1 位小数；`calls` 为 `null`、整个 `turns` 为 `null`、或 `turns.count === 0` 时为 `null` |

- **分母是 `turns.count`，不是「真实轮数」**：它只数配到同 `turn` 的 `turn/start` 的那些 `turn/end`（口径见上节 `turns`），配不上的轮不进分母 —— 所以 `callsPerTurn` 与「用真实轮数去除」可能略有出入。
- **`turns.count === 0`（或整个 `turns` 为 `null`）时 `callsPerTurn` 是 `null`，不是 0、也不是把 `calls` 原样返回**：分母不存在就不给比值，与 `parallelism` / `waitPerDispatch` 同一条原则（不伪造零值）。
- `calls` 数的是 `tool/call` 条数，不是 `tool/result`：一次调用不论有没有回结果都算一次。**量到 0 次就是 `0`，量不到（空目录 / 解不动 zstd / 超预算）才是 `null`** —— 这两种情况不混。
- 实测一例：`calls` 1661、`callsPerTurn` 48.8。本机 40 个会话的取值分布是 8.1 ~ 281.9（34.8 倍），所以它不是恒定值 —— 为什么在 5 个候选里只有它通过，见 `docs/ARCHITECTURE.md` 第 32 节。

### `/git-tree/stats` 的 `retries`

`calls` 数的是「干了多少活」，`retries` 数的是「返工了几次、为什么返工」：

| 键 | 类型 | 含义 |
| --- | --- | --- |
| `total` | number | `llm/retry` 记录条数（重试总次数，整数） |
| `kinds` | number | 这个会话出现过**几种不同的** `failure.code`（去重后的种类数） |
| `byCode` | object | `code` → 次数；只收实际出现过的 code，不写死枚举 |

- **`byCode` 的口径是「出现过就记」，不是「白名单里的才记」**：本机真实枚举只有 4 种 —— `TRANSPORT`（972 次）/ `TIMEOUT`（159）/ `SERVER`（110）/ `RATE_LIMIT`（2）—— 但代码**不写死这 4 个**。以后新增的 code 照样进 `byCode`，未知值既不会被丢掉、也不会被归到 `OTHER`（前向兼容）。
- **没有 `failure.code` 的重试只进 `total`，不发明一个 code**：所以 `total >= sum(byCode)` 且 `kinds` 与 `byCode` 的键数一致，两者可能对不上 `total`。缺原因就是缺原因，编一个 `UNKNOWN` 等于伪造。
- **量到 0 次重试是 `{ total: 0, kinds: 0, byCode: {} }`，不是 `null`**：一次没重试是**知道的事实**，写 `null` 会被读成「没量到」。
- **只有整个字段解不出来才是 `null`**：空目录、本机解不动 zstd（Node < 22.15）、撞到扫描预算提前收尾 —— 这时 `retries` 为 `null`，不伪造成「0 次重试 / 0 种原因」，与 `rhythm` / `effectiveness` / `dispatch` / `turns` 同一条原则。
- **`kinds` 回答的是「几种性质的事故」**：1 种 = 单一网络问题；3–4 种 = 网络 / 服务端 / 限流同时出问题。为什么最后选它、而不是「主导失败原因」，见 `docs/ARCHITECTURE.md` 第 33 节。
- 实测一例：`total` 35、`kinds` 2、`byCode` 为 `{ "TRANSPORT": 30, "SERVER": 5 }`。

### 为什么没有失败率 / 空转率

这一版原本的题目是「子 Agent 协作质量」——想做派发失败率、`wait_agent` 空转率这类「好不好」的分数。**动代码之前先用本机真实会话做了普查，四个候选全部不达标**：

| 候选 | 实测 | 否决理由 |
| --- | --- | --- |
| 派发失败率 | 0–7%，10 个会话里 7 个是 0% | 区分度太差：做出来永远显示「良好」 |
| `wait_agent` 空转率 | 74 次调用，**0 条 tool/result** | 它是 harness 侧的阻塞工具，调用本身不产生 tool/result 记录，**根本不可测** |
| catalog 的 `mode` | 345 条全是 `continuable` | **恒定值**，没有信息 |
| catalog / 派发比 | 319 : 345（108%） | 两者**不是一一对应**，比值语义不成立 |

这条结论比新增字段更值得记：**一个指标只要永远给出同一个答案，它就不是指标，是装饰。** 普查成本很低（一个脚本扫真实数据），但能避免把一个假的度量做进产品。

所以最后交付的是**结构量**，不是评分：`count` / `batches` / `parallelBatches` / `parallelism` / `maxConcurrency` 五个数都是从记录里数出来的事实，`waitCalls` / `waitPerDispatch` 补上等待这一面。**并行还是串行取决于任务**，所以这里只把结构说清楚，不判好坏。

### `/git-tree/sessions` 的查询参数与 `burn`

| 参数 | 默认 | 作用 |
| --- | --- | --- |
| `sort` | `burn` | 排序键共 **26 个**：`burn` / `mtime` / `records` / `compactions` / `toolCalls` / `bytes` / `pressure` / `toolEvenness` / `callDensityTrend` / `argsCharsPerCall` / `eventsPerCall` / `resultCharsPerCall` / `readLinesMed` / `tokenInputPerEvent` / `outputInputRatio` / `userMessageShare` / `streamElsPerMsg` / `reasoningShare` / `callsPerTurn` / `llmRetries` / `toolFailRatio` / `jobDurationMs` / `stepMedianMs` / `toolLatencyMedianMs` / `streamP90Ms` / `callGapCv`（Host 的 `SESSION_SORT_KEYS` 与客户端下拉框逐字一致，顺序也一致）。**这 26 个键里有 6 个没有独立信息**（5 共线 / 1 覆盖低；第 18 个 `llmRetries` 判 `sparse`、第 19 个 `toolFailRatio` 判 `sparse`、第 20 个 `jobDurationMs` 判 `ok`，都不计入），逐键实测见下文「哪些排序键真的有信息」 |
| `order` | `desc` | `desc` 大的在前、`asc` 小的在前 |
| `limit` | 200 | 本次最多返回多少个会话（夹在 1–200 之间，超出上限按 200）；上限与扫盘统计上限 `SESSIONS_LIMIT = 200` 一致 —— 超出这个范围的行没有统计，返回它们只会堆出一片 `burn: null`；被截断时 `truncated` 为 `true` |
| `offset` | 0 | 翻页起点：从**过滤排序后**的第几条开始发。夹在 0–100000 之间；缺省 / 空串 / 负数 / 非数字一律当 **0**（不报 400，与 `limit` 同一套宽容策略）。超出总数时 `slice` 自然给出空数组，仍 200 —— 100000 只是防荒谬值的护栏，不是「最多能翻到这里」 |
| `q` | 空 | 对 `title` 与 `id` 做**不区分大小写**的子串匹配 |

参数非法**不报错、不返回 400**：未知的 `sort` / `order`、不是正整数的 `limit`、负数或非数字的 `offset`、空字符串 `q` 一律回落默认值，HTTP 仍是 200。这条路由是只读清单，没有自己的错误码（`bad-request` / `not-found` 只属于 `/stats` 与 `/history` 的 `sessionId` 校验）。

每个会话多一个 `burn`（**0 ~ 100.0，1 位小数**；三项统计全为 `null` 时为 `null`，不是 0 分），原始分与取整规则分两步写：

```text
raw  = 100 * (0.5*records/maxRecords + 0.3*compactions/maxCompactions + 0.2*toolCalls/maxToolCalls)
burn = Math.min(1000, Math.round(raw*10)) / 10        # 1 位小数；上限收口在 100.0
```

- 权重对应三种「烧」：`records`（0.5）上下文消耗、`compactions`（0.3）压缩压力、`toolCalls`（0.2）工作量。
- 三项统计（`records` / `compactions` / `toolCalls`）**全为 `null`** 时，`burn` 直接返回 `null`（未统计），**不按 0 计** —— 拿不到就报 `null`，这是本仓库从 1.3.0 起的原则，`records` 的 `null` 与它同源。只有部分为 `null` 时，该项按 **0** 计入，其余照常算分；三个分母按**本次扫描到的全部会话**取最大值，不是按 `limit` 之后的那一页 —— 否则同一个会话的 `burn` 会随 `limit` 变化。**`0` 与 `null` 不是一回事**：`0` 是「有统计、但原始分极低」的**真实观测**（三项都量到了，只是会话里几乎什么都没发生），`null` 才是「没统计」（超预算 / 解压失败 / 读不到）。`burnScore(raw)` 对 `raw <= 0` 直接返回 `0`，所以 `0` 不会被四舍五入抬成 `0.1` —— 把一个真实的 0 抬高一档就是伪造。
- 排序时被比较字段为 `null` 的行**一律排在末尾**（不论 `desc` 还是 `asc`）：`null` 的含义是「没算出来」，不是「很轻」，排进比较里等于把「未知」当成「0」。按 `burn` 排时，`burn` 为 `null` 的行同样排末尾（`desc` / `asc` 都是）—— 三项统计全空的会话就是这一类，它的 `burn` 自己为 `null`，不再靠 `records` 特判；`mtime` / `bytes` 扫盘时必有值，不会 `null`。按 `pressure` 排同理：`records` 为 `null` 或 `0` 的行没有 `pressure`，也排末尾。

**为什么从整数改成 1 位小数（当时的真缺陷修复）**：`burn` 是会话列表的**默认排序键**，却有 **60.3% 的会话取同一个值 `1`** —— 这个分数几乎不区分会话。根因是**整数刻度配 66 倍长尾**：本机 `maxRecords = 25335`、`records` 中位 **382**（**66.3 倍**），`0.5 × records/maxRecords` 在中位处只有 **0.0075**，多数会话的原始分落在 **0.6 ~ 2.6** —— 整数只剩 `0` / `1` / `2` / `3` 四档可用，取整把 66 倍的长尾压成一格。**不是权重设计的问题，是刻度分辨率的问题。**

四个刻度方案在同一批 **200 个真实会话（184 个有统计）** 上同分母实测（「最低格」是取值最小的那一格：整数 `round` 的最低格是 `0`，众数格 `1` 不在其中）：

| 刻度 | 最低格占比 | 最低两格占比 | 不同取值数 |
| --- | --- | --- | --- |
| `Math.round(raw)`（原始整数方案） | 3.5% | **65.0%** | 12 |
| `Math.ceil(raw)`（试过，**否决**） | 40.5% | **81.5%** | 12 |
| **`Math.round(raw*10)/10`（采用）** | **0.5%** | **1.0%** | **37** |
| `Math.ceil(raw*10)/10` | 1.0% | 1.5% | 37 |

**`ceil` 更差，而且不是「更保守」**：它把小数部分大的会话都推进同一格，`burn = 1` 的占比 **40.5%**、最低两格 **81.5%**（整数 `round` 是 65.0%）。**`round` 与 `ceil` 的取值数一样（37）**，但 `ceil` 会把 `0.11` 显示成 `0.2` —— **一个「燃烧分」往上取整，等于告诉用户「你比实际更烧」**，这个偏差没有任何理由。所以选 `Math.round(raw*10)/10`：最低格 0.5% < 1.0%，且**读数不往高报**。落地后同一批会话：取值数 12 → **37**，最低两格 81.5% → **1.0%**，`burn = 1` 的占比 40.5% → **9.5%**，非整数会话 **174 / 200**。

界面同步改成 `burn.toFixed(1)`（`53.44 → 53.4`、`0 → 0.0`、`100 → 100.0`）：不补零的话 `100` 与 `100.0` 长得不一样，一列右对齐的数字会跳位。分数格（`.gt-session-score`）从 `2.4em` 放到 **`3.1em`** 并加 `white-space:nowrap` —— `100.0` 是 5 个字符，`2.4em` 装不下，会溢出压到色条上。`burn = null` 仍是「未统计」两个字，不写 0 分。

### 哪些排序键真的有信息 / Which sort keys actually carry information

**18 个键**到底有几个真的在区分会话？（清单从 v1.52.0 的 12 键、v1.66.0 的 15 键一路长到这里；下面那张逐键表仍是 v1.66.0 的 15 行快照）**从来没人系统回答过。** 当时加了 `node scripts/audit-sort-keys.mjs`（零依赖 ESM，只读本机会话目录，不联网），对 `/sessions?limit=200` 的 200 个真实会话逐键算出 **覆盖 / 取值数 / 众数占比 / 与其它 17 个键的最高 Spearman |ρ|**，再按固定判据给判定 —— 结论可复跑，不是采样印象。

| 键 | 覆盖 | 取值 | 众数占比 | max\|ρ\| | 与之最相关 | 判定 |
| --- | --- | --- | --- | --- | --- | --- |
| `compactions` | 100% | 10 | **95.5%** | 0.9998 | `pressure` | **degenerate** |
| `pressure` | 100% | 9 | **95.5%** | 0.9998 | `compactions` | **degenerate** |
| `burn` | 100% | 14 | **59.0%** | 0.8769 | `records` | **degenerate**（整数刻度，见注） |
| `records` | 100% | 172 | 1.0% | 0.9274 | `toolCalls` | collinear |
| `toolCalls` | 100% | 94 | 5.0% | 0.9274 | `records` | collinear |
| `bytes` | 100% | 200 | 0.5% | 0.9261 | `records` | collinear |
| `callsPerTurn` | 99% | 93 | 4.0% | 0.8380 | `toolCalls` | collinear |
| `toolEvenness` | **34.5%** | 7 | 33.3% | -0.3339 | `records` | **low-coverage** |
| `userMessageShare` | 100% | 128 | 2.5% | -0.7304 | `callsPerTurn` | ok |
| `eventsPerCall` | 100% | 167 | 1.5% | -0.4682 | `toolCalls` | ok |
| `outputInputRatio` | 100% | 166 | 2.0% | -0.4370 | `userMessageShare` | ok |
| `callDensityTrend` | 100% | 57 | 7.5% | -0.3656 | `callGapCv` | ok |
| `callGapCv` | 100% | 156 | 2.0% | -0.3656 | `callDensityTrend` | ok |
| `tokenInputPerEvent` | 100% | 199 | 1.0% | -0.3635 | `outputInputRatio` | ok |
| `mtime` | 100% | 200 | 0.5% | -0.1457 | `eventsPerCall` | ok |

**这张表是 v1.66.0 在整数刻度上量的快照，其中三行的判定已被后来的重跑推翻 —— 表里保留当时的原判，不要当成现状**：`burn` 改成 1 位小数后取值数 14 → **37**、`burn = 1` 的会话占比 **59.0% → 9.5%**、众数降到 **9.0%**，不再退化（「与 `records` 共线」不变，ρ = 0.8769），现在判 **`collinear`**；`compactions` / `pressure` 现在判 **`sparse`**（真实低频，不报警）。所以 **「8 个键没有独立信息」的总数变成 6 个**，其余 12 行不受影响。另外两处「`burn = 1` 占比」的差（59.0% / 60.3%）来自两次测量时刻：本机会话目录在两次之间还在长（`maxRecords` 25335 / 25367）。

**`compactions` / `pressure` 的众数不是「下一个 `burn`」。** 它俩在 v1.66.0 的普查里也被判成 `degenerate`，众数同样是一个数字压着绝大多数行 —— **看上去就是同一个病，实测不是**。本轮复测（200 个会话、与上表同口径）：`compactions = 0` 的会话 **192 个（96.0%）**，它们的 `records` p10 / p50 / p90 = **209 / 368 / 735**、最大值只有 **1029**；而 **`compactions = 1` 的会话是 0 个**，`compactions = 2` 起才出现 1 个。**如果是取整塌缩，`1` 这一格应该挤满** —— 实际是「从未压缩」与「压缩过 2 次以上」之间**断开**的，说明这些会话真的没压缩过，**`0` 是真实观测，不是没统计**。所以**不给它加精度**：`0` 就是真实的 0，改刻度没有意义；也**不删它** —— `compactions` 是真实事件计数，删了就丢掉「这个会话压过多少次」这个事实。众数占比在 v1.66.0 普查里是 **95.5%**、本轮复测落在 **96%** 一线，两次测量时刻与样本不同（会话目录还在长），**结论不受影响**。**现在脚本也这样判了**：`count(M+1)/count(M)` = **0/192 = 0.0000** < 0.05，它俩现在报 **`sparse`**（真实低频，不报警、不算「没有独立信息」）—— 那句「脚本仍会判 `degenerate`，这是它的已知局限」**已经作废**。完整的判据与推理见 `docs/ARCHITECTURE.md` 第 72 节与第 73 节。

**第 16 个键 `llmRetries`（v1.80.0 新增：每会话 `llm/retry` 事件条数）的实测**（200 个会话、与上表同口径；上面那张表是 v1.66.0 的 15 行快照，不含它）：覆盖 **99.5%**、取值 **8** 个、众数 **`0`（95.0%）**、与其它 15 个键的最高 |ρ| **0.7825**（`pressure`）→ 判 **`sparse`**（`count(M+1)/count(M)` = **4 / 189 = 0.0212** < 0.05：`0` 之后就断开了，是真实低频，不报警、也不算「没有独立信息」）。**分布极度集中，这里如实写、不美化**：199 个有值会话里 **189 个是 0 次重试**（另 1 个是 `null` —— 一个文件都没读到，不是「重试 0 次」），前 10 名 `32 / 14 / 13 / 11 / 10 / 4 / 1 / 1 / 1 / 1`，八种取值是 `0`×189、`1`×4、`4 / 10 / 11 / 13 / 14 / 32` 各 1。**它只在长尾那一端提供区分度** —— 但这 5% 正是「这一轮为什么这么慢」的那批会话，所以保留；`0` 与 `null` 的区别见 `CHANGELOG.md` 的 v1.80.0 段。

**第 17 个键 `jobDurationMs`（本版新增：每会话所有 `job/settled` 的 `finishedAt - startedAt` 之和，整数毫秒）的实测**（`partial=false` 的一次完整扫描：200/200 都有值；默认 8 秒预算常常跑不满，见下）：**200 个取值互不相同**，p10 / p50 / p90 = **≈ 9.7 s / 103 s / 470 s**，最大 **37 210 s（约 10.3 小时）**，前 10 名 **37210 / 20757 / 20422 / 18141 / 12401 / 6807 / 2135 / 1013 / 935 / 917** 秒；与其它 16 个键的最高 |ρ| = **0.7405**（`toolCalls`，同一次完整扫描；`CHANGELOG.md` 最新一段记 **0.7440**，是同一批会话的另一次测量），**在 0.8 的共线线以内** → 判 **`ok`**。**它不是「`toolCalls` 换了张脸」**：ρ = 0.74 只说明两者相关、不同序 —— 调用次数多不等于后台任务久，一个会话可以只派两个后台 job 就占掉半天，也可以调用上千次工具而每次几秒就回来。**这是这一版唯一一个同时「不稀疏、不共线、覆盖不低」的新键。**

**`0` 与 `null` 在这个键上是四种不同的现实**（`jobDurationMsOf` 的契约，`test/apps-host.mjs` 钉住）：

- **`0` = 量到了、只是没跑过后台任务**：读到了文件、扫到了事件，**一条 `job/settled` 都没有**。本机 200 个会话里有 **1 个**是这种（21 条记录 / 0 次工具调用）—— 那是量出来的 0，不是没量到。
- **`null` ① 一个文件都没读到**（空目录 / 解压失败 / 扫盘预算超时轮不到它，`readFiles === 0`）—— 没量到。
- **`null` ② 有 `job/settled`，但所有时间戳都非法**（缺字段、非有限数、`finishedAt < startedAt` 的时钟回拨）。坏时间戳**逐条跳过、只丢那一条**，同会话里合法的照常求和；跳到一条不剩才是 `null` —— 给 `0` 等于谎报「没跑过后台任务」。
- **`null` ③ 扫描被 `partial` 截断**的会话根本没量完，字段保持 `null`。

**判定在 `partial` 下会抖、结论不抖**：8 秒预算下三次重跑，覆盖率落在 **85.5% ~ 98.0%**、|ρ| 在 **0.7165 ~ 0.7422** 之间（被截断的会话是 `null`，不当 0），**三次都判 `ok`**。上面写的是完整扫描那一次；`CHANGELOG.md` 记的同口径分布是 **10.4 / 109 / 513 s** —— 会话目录还在长、每次 `partial` 换一批样本，**这不是矛盾，是两次测量**。

**第 18 个键 `toolFailRatio`（本版新增：`isError` 的 `tool/result` 条数 ÷ `tool/result` 总条数，0–1、4 位小数）的实测**（200 个会话的一次重跑）：非 `null` **152** 个，其中 **86 个 = 0**（真的没失败）、`null` **48** 个（没扫到 `tool/result` / 没扫完）、不同取值 **58** 种；前 10 名 **0.0735 / 0.0682 / 0.0632 / 0.0625 / 0.0571 / 0.0566 / 0.0556 / 0.0526 / 0.0508 / 0.0500** —— **最大只有 7.35%**，这个量的分辨力全在第 3–4 位（1 位小数会把前 10 名压成同一个「0.1」）。众数是 `0`（86 / 152 = **56.6%**），`count(M+1) / count(M)` = **0 / 86 = 0.0000** < 0.05 —— `0` 之后就断开了，判 **`sparse`**（真实低频：多数会话本来就不失败，**不报警、不进「没有独立信息」的并集**）。相关性：与其它 17 个键的最高 |ρ| = **0.5405**（`compactions`），与 `toolCalls` 只有 **0.1685** —— 调用多不等于失败多，**在 0.8 的共线线以内**。

**`0` 与 `null` 在这个键上是四种不同的现实**（`toolFailRatioOf` 的契约，`test/apps-host.mjs` 与 `index.js` 的导出函数各钉住一半）：

| 情形 | 值 |
| --- | --- |
| 文件读不到 / 解压失败 / 扫盘预算超时（`readFiles === 0`） | `null` |
| 读到了，但**一条 `tool/result` 都没有**（分母为 0） | **`null`** —— 不是 `0`；给 `0` 等于伪造「一条都没失败」 |
| 有 N 条 `tool/result`，0 条 `isError` | `0`（真的没失败） |
| 有 N 条 `tool/result`，M 条 `isError` | `M / N`（4 位小数） |

⚠️ **第二行是最容易写错的一支**：分母为 0 时给 `0` 会伪造「完美」，与「算不出来给 `null`」这条铁律直接冲突。**分母是 `tool/result` 条数，不是 `tool/call` 条数** —— 一次调用若根本没产生结果（进程被杀 / 客户端断开），它不进分母：那是「没观测到底」，不是「成功」。`partial` 截断的会话同样是 `null`（没量完）。

**字段位置（真实落盘，之前没人记过）**：

```text
tool/result 的 data.message.isError      ← 失败标记（也认 data.isError / data.error / data.result.isError）
tool/result 的 data.message.toolCallId   ← result 侧的 callId（data.toolCallId / data.message.source.callId 是后备）
tool/call 的   data.callId               ← call 侧的 callId（在顶层，与 result 侧不对称）
```

⚠️ **`data.meta` 可能不存在**，`data.message` 也可能不是对象：取值前逐层判空，直接点 `.meta.xxx` / `.message.isError` 会在坏形状上抛 `TypeError`，把整个会话的统计打断。**只认 `data.isError` 曾经把 1408 条真失败全判成 `false`**（实测真实落盘的主路径是 `data.message.isError`），所以判据统一收在 `resultIsError()` 一处，不要在解析里另写一套。

**在会话行上按它排序时会出现一格值**（`.gt-session-sortval`，`工具失败率 0.0735` / en `tool fail rate 0.0735`，4 位补零）：**真实的 `0` 显示 `0.0000`**，`null` 时整格不渲染；`420px` 以下整格隐藏，机制同其它条件值格（见 `docs/ARCHITECTURE.md` 第 49 节与第 59 节）。

**判定在 `partial` 下会抖、结论不抖**：8 秒预算下四次重跑，非 `null` 落在 **148 ~ 158**、其中 `=0` 的 **84 ~ 87** 个、`null` **42 ~ 52** 个、不同取值 **57 ~ 62** 种，max|ρ| 落在 **0.36 ~ 0.39**（`bytes`）、ρ(`toolCalls`) **0.17 ~ 0.19**，**四次都判 `sparse`**。最大失败率随新会话升到 **10.0% ~ 11.5%** —— 会话目录还在长，每次 `partial` 换一批样本，**这不是矛盾，是两次测量**。

**汇总（脚本键表 18 键；2026-12-12 重跑，`toolFailRatio` 已并入脚本键表、位于 `llmRetries` 与 `jobDurationMs` 之间）：`ok 8 / collinear 5 / sparse 4 / scale-collapse 0 / degenerate 0 / low-coverage 1`（18 键实跑结果，脚本键表与插件的 18 键一致，不需要先对齐）。** **另有一列独立汇总**：**`前 10 名判据：ok 16 / 重复 dense 2 / n/a 0`** —— 判 `dense` 的两个是 `callsPerTurn`（`8 / 10 = 80.0%`）与 `llmRetries`（`7 / 8 = 87.5%`），口径见下面「前 10 名判据」一段，**它不在下表的优先级链里**。**历史对照**：v1.72.0 那次 15 键重跑是 `ok 15 / dense 0`（2 位口径下是 `ok 14 / dense 1`，唯一命中项 `toolEvenness` 的 `7 / 10 = 70%`）；本次 18 键又出现 2 个 —— **`dense` 随样本与键数变，它只是观察，不是缺陷标签**。判定判据（写死在脚本里，按此顺序取第一个命中的）：

| 判定 | 判据 |
| --- | --- |
| `degenerate` | 取值数 **< 3** |
| `scale-collapse` | 众数占比 **> 50%** 且 **`count(M+1) / count(M) >= 0.05`** —— 众数 `M` 紧邻的那一档还有一大批，说明有别的值被挤进了 `M`（刻度塌缩，**要修**） |
| `sparse` | 众数占比 **> 50%** 且 **`count(M+1) / count(M) < 0.05`** —— `M` 之后就断开了（真实低频，**不报警、什么都不用改**） |
| `low-coverage` | 覆盖率 **< 50%** |
| `collinear` | 与其它 17 个键的最高 **\|ρ\| > 0.8** |
| `ok` | 以上都不满足 |

**另有一条「前 10 名判据」，它是独立维度，不在这条优先级链里。** v1.70.0 的 `count(M+1) / count(M)` **依赖「步长 = 1」**：众数不是整数就直接标 `n/a`、完全不检查 —— **`toolEvenness`（众数 `0.7`）正是因此被漏掉的**。这条新判据不做任何步长假设，只问一件事：**按这个键降序排，前 10 行有几个不同的取值？**

| 量 | 口径 |
| --- | --- |
| `cap` | `min(10, 该键的全部不同取值数)` —— 理论上限，**不是常数 10** |
| `d10` | 按该键降序排的前 10 行里，不同取值的个数 |
| `ratio` | `d10 / cap` |
| 判定 | `ratio < 0.9` → **`dense`**（前 10 名有重复取值；中性观察，不是缺陷）；否则 `ok`；**有值样本不足 10 个 → `n/a`**（不猜） |

**必须用 ratio，不能用 `d10` 的绝对值。** `pressure` 全部只有 **9** 个不同取值，前 10 行当然最多 9 个 —— **9/9 = 100% 是满分，不是缺陷**（v1.72.0 量到的是 8/8；会话在长、样本变了，结论不变）；写成 `d10 >= 10` 这种绝对阈值，就会把一个干净的键误判成不合格。**这是 v1.72.0 加这条判据时最容易写错的地方，自测 ⑩ 钉的就是它。**

**历史实测（v1.72.0 时 15 个键，4 位口径）**：**当时没有一个键判 `dense`** —— `toolEvenness` 的前 10 行当时是 `0.875, 0.8692, 0.8552, 0.8423, 0.8203, 0.8158, 0.793, 0.7927, 0.7837, 0.7382`，`d10` 10 / `cap` 10 = **100%**；它的不同取值从 **39** 个变成 **68** 个（68 个有值会话，一个不重复），前 20 名 13 → **20** 个、前 50 名 25 → **50** 个。对照组 `burn` / `callsPerTurn` 是 `9 / 10 = 90%`、**`pressure` 是 `9 / 9 = 100%`**，上限生效、判 `ok` —— **`pressure` 这一对正是「为什么要除以 cap」的答案。** **2026-12-12 的 16 键重跑里判 `dense` 的是 2 个**：`callsPerTurn`（`8 / 10 = 80.0%`）与 `llmRetries`（`7 / 8 = 87.5%`，`cap` 是 8 而不是 10 —— 它只有 8 种取值）；`toolEvenness` 这次仍是 `10 / 10 = 100%`，`pressure` 是 `7 / 7 = 100%` —— **同一把尺子、不同的样本，结论会动；`dense` 仍然不报警，也不进「没有独立信息」的并集。**

**历史（2 位口径，v1.71.0 ~ v1.73.0）**：那时唯一判 `dense` 的是 **`toolEvenness`**，`d10` 7 / `cap` 10 = **70%**，前 10 行是 `0.88, 0.87, 0.86, 0.84, 0.82, 0.82, 0.79, 0.79, 0.79, 0.78`（**3 个 `0.79`、2 个 `0.82`**），而它自己有 **39** 个不同取值。**那两个 `0.82` 与三个 `0.79` 不是「原始值相同」** —— 实测原始值两两不同（`0.8157656084` / `0.8202665795` / `0.7929921734` / `0.7927156490` / `0.7940890276`，最小差 **0.00028**），是 2 位把它们压平了。**这段历史要留着：它曾被当成「不是塌缩」的证据。**

**`dense` 不替换 `verdict`，也不进「没有独立信息」的并集。** 它跟 `sparse` / `scale-collapse` / `low-coverage` / `collinear` / `ok` 并排显示，一个键可以同时是 `sparse` 和 `dense`。理由：`sparse` 说的是「**这个维度没信号**」，处方是别用它；`dense` 只是「**前 10 名有重复取值**」这个观察，**不指向任何一种处方** —— v1.72.0 把它当成缺陷、并说处方是「提高精度」；v1.73.0 改判「不用提，原始值本来就相同」；**这两次都是从旁证推的**，本版量了原始值才定案：**确实是刻度塌缩，最早那个处方（提精度）是对的**（见 `docs/ARCHITECTURE.md` 第 76 节的订正与第 77 节）。**混进同一个名单，会让人删掉一个本来没问题的键。**

**为什么 `dense` 不报警**：
- `dense` 只能说明「**前 10 名有重复取值**」；
- 但「重复」可能来自两种原因：一是取整把不同原始值压平了（**真缺陷**），二是那些会话的原始值本来就相同（**不是缺陷**）；
- 本脚本只读 `/sessions`（**已取整**），拿不到原始值，**无法区分这两者** —— 这是这个判据的结构性局限，不是它的诊断；
- v1.73.0 曾据此推断 `toolEvenness` 属于第二种（「前 10 名只调用了 8~50 次工具，小样本下原始值本来就几乎相同」）。**本版实测推翻了它**：10 个原始值全部互不相同、最小差 **0.00028**，是第一种；
- 所以 `dense` 只作参考、不报警 —— **理由必须说对：不是「已经证实不是塌缩」，而是「这个判据看不见原始值，不能凭它下处方」**；要下结论就得去量原始值（`docs/ARCHITECTURE.md` 第 77 节）。

**众数不在整数刻度上时（例如 `callGapCv` 的众数 `0.161`），`M+1` 不是分档边界，这条判据标 `n/a`** —— 既不判 `sparse` 也不判 `scale-collapse`，这类指标（`mtime` / `bytes` / 各比值指标）的判定只来自覆盖率与相关系数 —— **「前 10 名判据」不问众数，所以它对这类指标照常生效**。**不猜是有意的**：猜 `sparse` 会放过塌缩，猜 `scale-collapse` 会让人去改一个本来没问题的刻度。

**优先级：`degenerate` > `scale-collapse` / `sparse` > `low-coverage` > `collinear` > `ok`** —— 取值太少必须第一个拦：`distinct === 1` 时众数占比必然 100%、`M+1` 必然 0，不先拦住就会被判成 `sparse`；众数分支只可能命中一种，报了 `scale-collapse` 就不必再报它的良性孪生；一个键既退化又共线时只报更根本的那个 —— 「自己不分档」比「和别人一样」更根本。

**真实低频（`sparse`，不是刻度问题，什么都不用改）：`compactions`、`pressure`、`llmRetries`、`toolFailRatio`。**

**没有独立信息的键是 6 个**（`scale-collapse` + `degenerate` + `collinear` + `low-coverage` 的并集）：`burn` / `records` / `toolCalls` / `bytes` / `callsPerTurn`（共线）、`toolEvenness`（覆盖低）。**`compactions` / `pressure` 已经不在其中了** —— 它们现在是 `sparse`，真实低频是健康的分布，把它列进「没有独立信息」会让人去改一个本来没问题的键。**第 18 个键 `llmRetries` 同样不在其中**：它判 `sparse`（真实低频，`0` 占 95.0%），分布极集中这件事已经如实写在上面的实测里 —— **不因为「看起来几乎全是 0」就把它从选项里删掉，也不把它算进「没有独立信息」**。**第 20 个键 `jobDurationMs` 也不在其中**：判 `ok`（|ρ| = 0.74，没到 0.8 的线），覆盖率与取值数都健康 —— **它不进「没有独立信息」，也不该因为「看着像工具调用的近亲」被顺手删掉**。**第 19 个键 `toolFailRatio` 同样不在其中**：判 `sparse`（真实低频，`0` 占 56.6%），分布偏斜这件事已经如实写在上面那段实测里 —— **不因为「大多数会话几乎不失败」就把它删掉，也不把它算进「没有独立信息」**（失败的会话正是「这一轮为什么卡住」的那批）。**本版新接的两个键同样不在其中**：第 10 个 `argsCharsPerCall`（双口径 max|ρ| 0.5701，最高相关是 `stepMedianMs`）与第 16 个 `streamElsPerMsg`（0.4688，最高相关是 `callGapCv`）都判 `ok` —— 覆盖、取值数、前 10 名都健康。**`dense` 同样不在这个并集里**（它只是「前 10 名有重复取值」这个观察，不是缺陷标签，也不是删键的理由）。

**脚本与插件的键表已经一致（都是 26 键）。** `scripts/audit-sort-keys.mjs` 的 `SORT_KEYS` 与 `index.js` 的 `SESSION_SORT_KEYS` 是**两份手抄表**：26 键的顺序是 `… / argsCharsPerCall / eventsPerCall / resultCharsPerCall / … / userMessageShare / streamElsPerMsg / reasoningShare / callsPerTurn / llmRetries / toolFailRatio / jobDurationMs / stepMedianMs / toolLatencyMedianMs / callGapCv`，脚本侧四个新键都已补齐 —— 本版实测重跑打出 **26 行**，与插件现有的 26 键对得上，**不需要再「先对齐键表」**。`--self-test` 用的是内联 fixture（18 条），它**不会替你比对这两份手抄表**；但 `test/logic.mjs` 的 436 号断言已经替你做这件事 —— 它把脚本的 `SORT_KEYS` 与 `index.js` 的 `SESSION_SORT_KEYS` 逐项 deepEqual（含顺序），改一处漏另一处会直接红。`docs-check` 第 8 类另有一条集合比对，钉住本节上面那串枚举与代码的键名一致（改名 / 删加 / 拼错都会报，换顺序不报）。

**本版 20 → 22 是「双口径」机制第一次真用。** v1.84.0 已经把 4 个维度算出来、也发进了 `/sessions` 响应，但**没有**进排序键 —— 接线前先把它们临时放进脚本的 `SORT_KEYS`，跑 `node scripts/audit-sort-keys.mjs --lens both --skip-overlap`（window = 生产窗口 200 个会话、full = 全量 1364 个会话；**任一 |ρ| > 0.8 即驳回**）：

| 候选维度 | window max\|ρ\| | full max\|ρ\| | 结论 |
| --- | --- | --- | --- |
| `argsCharsPerCall` | 0.7384 | 0.6637 | 接线（第 10 个，紧跟 `callDensityTrend`） |
| `streamElsPerMsg` | 0.3952 | 0.4686 | 接线（第 16 个，紧跟 `userMessageShare`） |
| `asstCharsPerMsg` | **0.9173** | **0.8950** | **驳回**（与 `outputTokensPerMsg` 共线） |
| `outputTokensPerMsg` | **0.9173** | **0.8950** | **驳回**（同一对里的另一个） |

**被驳回的两个不是「没价值」，而是「和彼此说的是同一件事」**：一条助手消息的正文长度与其 output token 数在真实会话上同序到 |ρ| ≈ 0.92 —— 收两个候选等于在下拉框里多一行、多一种看起来能排其实是同一份列表的选项。它们**仍照常在 `/sessions` 响应里发出**（`test/logic.mjs` 459 钉住），只是不进排序键（452 钉住「三份表里都没有」）。

**撤回这两个候选之后重跑 22 键**（接线前的最后一次确认）：`argsCharsPerCall` 0.5701 / 0.4360（最高相关变成 `stepMedianMs` —— 参数越长的一步往往也越久，仍在 0.8 以内）、`streamElsPerMsg` 0.3838 / 0.4688（仍是 `callGapCv`）。**22 键汇总：`ok 12 / collinear 5 / sparse 4 / scale-collapse 0 / degenerate 0 / low-coverage 1`**，没有独立信息的仍是 6 个（见上），前 10 名判据 `ok 20 / dense 2`（`burn` 与 `callDensityTrend` 各 80.0%）。**两个新键都走 `sortValue` 的通用数字分支**（0 是有效观测、只有 `null` 交给末尾规则），不需要新的显式分支 —— 与 `resultCharsPerCall` / `stepMedianMs` 同一套口径。

**双口径这次还暴露了「机制只做了一半」，本版一并补上。** 以前 `--lens both` 只并了 `collinear`（任一 > 0.8 即共线），`redundant` 与 `summary` 仍**只按 window 口径**算 —— 于是「只是口径不同」的结论被当成两个口径的共识。现在 `redundant` 按**逐条判据**合并，三条方向不同：

- **共线**：任一成立即算（与 `collinear` 同一条，关系类判据：任一口径上「这两份列表分不开」都是真的用户可见后果）；
- **覆盖 / 刻度**（`degenerate` / `scale-collapse`）：**两个口径都成立**才算 —— 窗口覆盖率会被 8 秒解压预算压低（`partial` 的会话字段全是 `null`，那是「没量完」不是「键不可测」：`toolEvenness` 窗口 20.5% / 全量 61.7%），而 `count(M+1)/count(M)` 会在整数计数键上误报（`llmRetries` 全量 count(1) = **77**、比值 **0.0724** → 判 `scale-collapse`，它在窗口口径判 `sparse`、是真实低频）；
- 只在一个口径上成立的结论**不进** `redundant`，进 `redundantOneSided`（带是哪个口径、哪条判据、两边覆盖率），文本表格里单独打印一行「只在一个口径上成立」。

**实测（本版 22 键重跑）**：合并后 `redundant` = **5 个**（`burn` / `records` / `toolCalls` / `callsPerTurn` / `bytes`，且**全部只因为共线**）；单看窗口口径是 6 个（多一个 `toolEvenness`）、单看全量口径也是 6 个（多一个 `llmRetries`）—— 两个口径「多出来的那一个」互相抵消，这正是以前看不见的那件事。逐口径的判定分布原样并排给出（window：`ok 12 / collinear 5 / sparse 4 / low-coverage 1`；full：`ok 13 / collinear 5 / sparse 3 / scale-collapse 1`），`--json` 里另有 `summary.lensLines` / `redundantCriteria` / `redundantOneSided` 与每行的 `lensVerdicts` / `lensCoverage`。**不加 `--lens` 时一个字节都不变**（新字段只在 `--lens both` 分支里出现；`--self-test` 输出与上一版逐字节相同）。

**共线结论在两个口径上稳不稳？稳的是判定，不总是解释变量。** 判定翻转 **0 个**：5 个共线键（`burn` / `records` / `toolCalls` / `callsPerTurn` / `bytes`）在两个口径下都判 `collinear`；但「与谁共线」会换人 —— 本版 22 键重跑里 `toolCalls` 在窗口口径最相关是 `callsPerTurn`（0.9398）、在全量口径是 `burn`（0.9585），其余 4 个键两口径的最相关对象相同。**引用「和谁共线」时请带上口径**，否则两个都对、合起来就成了矛盾。

**⚠️ `count(M+1)/count(M) >= 0.05` 这一档判据对整数计数键会误报 `scale-collapse`。** 判据问的是「众数 M 之后紧邻的那一档还有没有人」，它的前提是「更细的刻度被取整压平了」。`llmRetries` 是事件计数、本来就只有整数刻度：全量口径 count(M+1) = **77**、比值 **0.0724** ≥ 0.05，被判 `scale-collapse`，但它是**真实低频**（窗口口径判 `sparse`，`0` 占 96.5% / 全量占 77.9%）。**别据此去改刻度**（无刻度可改），也别据此把它列进「没有独立信息的键」—— 上面那套逐条合并就是为这件事加的。

**下拉框文案已经把这 6 个标出来了（v1.77.0）。** 之前 15 个选项长得一样重要，用户切来切去常常是在看同一份列表；现在文案里直接写「和谁排出同一份列表 / 谁排得完全不一样」。**只改文案，不动选项、不动顺序、不动渲染** —— `test/logic.mjs` 的 279 号断言要求下拉选项列表与 `SESSION_SORT_KEYS` 逐项相等且 `children` 严格等于 `STRINGS`，所以能改的位置只有那 12 条中英文案：

| 键 | zh 文案 | en 文案 | 依据（前 20 名 id 重叠 / 覆盖率） |
| --- | --- | --- | --- |
| `burn` | 燃烧分（同序记录数） | `Burn score ≈ Records` | 17/20 与 `records` |
| `records` | 记录数（同序体积） | `Records ≈ Size` | 17/20 与 `burn`（与 `bytes` 的 ρ = 0.92） |
| `toolCalls` | 工具调用（同序记录数） | `Tool calls ≈ Records` | 16/20 与 `burn` |
| `bytes` | 体积（排行独立） | `Size (own order)` | **最高只有 4/20** —— 排行确实不同 |
| `callsPerTurn` | 每轮调用（部分同序） | `Calls/turn (partly same)` | 12/20 与 `burn`（过半数，但不是同一份列表） |
| `toolEvenness` | 工具均匀度（六成空） | `Tool evenness (60% null)` | 覆盖率 37.5%，**62.5% 是 null** |

**`bytes` 是最容易写错的那一行。** 它与 `records` 的 Spearman ρ 高达 **0.92**（上表判 `collinear` 正是因此），但按 `bytes` 降序排出来的前 20 名与任何键最多只重叠 **4/20** —— **值相关不等于列表相同**：几个键的数值高度共线，排行却可能完全不同（体积大的会话记录数未必大）。所以文案写「排行独立 / own order」，**不是**「同序体积」；反过来，谁把 `bytes` 的标签改成「同序 X」，393 号断言直接变红。

**`toolEvenness` 的「六成空」说的是可得性，不是「没用」。** `null` 的意思是「工具种类不足 2 种、均匀度无定义」（见下文第二条发现），不是这个维度没有意义；写成「没用」会让人以为该删这个选项，而删选项是破坏性变更（见下段）。覆盖率这里用本轮实测的 **37.5%**（约「六成空」），上表的 **34.5%** 是 v1.66.0 的快照 —— 会话目录还在长，两次测量差几个百分点，**结论（六成多的会话量不到）不变**。

**长度上限是按内容自适应，不是写死的像素**：`.gt-sessions-sort` 从 **v1.55.1** 起是 `max-width:100%` + **按内容取自然宽**（旧的 `max-width:144px` 是照中文文案量的，英文最长选项 `Pressure ≈ Compactions` 自然宽 158px，恒截 14px，已删）。过长的选项**撑不破工具栏** —— `.gt-sessions-bar` 有 `flex-wrap`，它只会把工具栏挤成**第二行**。换行是可接受的降级，不是错误，但没人会主动想让工具栏变两行，所以仍守一条**经验尺子**：`zh <= 12` 字、`en <= 32` 字符（228 / 283 / 291 号断言各盯一个键；v1.77.0 把这条尺子套到**全部 15 个键**，见 394 号断言）。

**另有一条真正数过字符的断言（395）**：上面 12 / 32 从来没有实测依据，395 直接钉**当前最长**——`en` **25 字符**（`Density trend (direction)`，`callDensityTrend`）、`zh` **11 字**（`每事件输入 token`，`tokenInputPerEvent`），只许变短不许变长。它**不折算 px**（没人量过「一个字符多少像素」），要写更长的文案就得先真量一次，再改这两个数字。所以文案最多写到「同序 / 部分 / 独立 / 空」这一层，**不能再展开成一句话** —— 想知道细节就看本节。

**文案不改任何排序行为。** 点 `bytes` 仍然按体积排、点 `burn` 仍然按燃烧分排；标出来的是「你可能会看到同一份列表」，不是「这个选项不能点」。

**这 6 个不会删。** 排序键是可被用户存进 `localStorage` 的偏好（`dsh-git-tree:sort.v1`），**删一个键，存了它的用户下次打开就会失配**。删选项是破坏性变更，所以当时只把事实写清楚、不动选项 —— 「知道它没用」和「替用户决定它不该存在」是两件事。取舍的完整推理见 `docs/ARCHITECTURE.md` 第 70 节。

**两条具体发现**（比「6 个」这个数更值得记）：

1. **`burn` 的众数曾经是 `burn = 1`**：v1.66.0 普查的分布是 `1`(59%) / `2`(26%) / `3`(8%) / `0`(2.5%) —— 这四档合计 95.5%（59.0 + 26.0 + 8.0 + 2.5），只有 2 个值跑到 83 / 95。一个几乎不能区分会话的分数，**却正好是默认排序键**（缺省 `sort` = `burn`）—— 这正是 v1.68.0 把它的刻度从整数改成 1 位小数的原因，改法与前后对比见上文「为什么从整数改成 1 位小数」。
2. **`toolEvenness` 覆盖只有 34.5%，但 null 组不是「没调用」**：null 组 `toolCalls` 中位是 **38**（不是 0），非 null 组是 **79**。**null 的意思是「工具种类不足 2 种，均匀度无定义」**，不是「这个会话什么都没干」—— 把 null 读成「没调用」会得到完全相反的结论。

**这个脚本已接进 `npm test`，但只接了自检那一半。** 测试链里跑的是 `node scripts/audit-sort-keys.mjs --self-test` —— **18 条**内联 fixture 断言（括号里只列到 ⑫，⑬–⑱ 见脚本 `--self-test` 的实际输出；`scale-collapse` / `sparse` 不进 redundant / 小数众数 `n/a` 三条是拆档那一版加的；⑨ 前 10 名有重复取值 → `dense` 检出 / ⑩ **`cap` 生效**——总共只有 4 种取值时 `4 / min(10, 4) = 1.0` 判 `ok`，若把分母写死成 10 会算出 0.4 并误报 / ⑪ 有值样本不足 10 个 → `n/a` 两条是 v1.72.0 加的 / ⑫ v1.73.0 新加：`dense` 进 `summary.dense`、**不进** `redundant` 并集、也不改写 `verdict`），`main()` 第一件事就 `process.exit`，**不读磁盘、不连 Host**，所以在没有会话数据的干净 clone 与 CI 上同样成立。**本版没有动这批断言**（精度改动不改判据逻辑；`--self-test` 当时 12 条，现为 18 条）；本版的回归断言加在测试文件里 —— `test/apps-host.mjs` 改写 85 / 91b / 91d，新增 91e（4 位精度真的生效）/ 91f（4 位下端点不变）/ 91g（相邻分布不再塌缩）三条，`test/logic.mjs` 新增 272b（4 位渲染）/ 272c（该格无定宽）两条，即 **+3 / +2 条**；**总数以两条命令各自的运行输出为准**（本任务按并发纪律没有跑测试）。

**完整普查仍需单独跑**：`npm run audit:sort`（等价于 `node scripts/audit-sort-keys.mjs`）。它要真实会话数据，判不了就必须说出来 —— 没有样本时它 **`exit 2`** 并打印「这是「测不了」，不是通过」，**不假装通过**。两个入口分开摆正是为此：**「能自证」的进 CI，「要现场」的留给人跑**。

脚本零依赖、直接读本机会话目录；**它的输出里带本机绝对路径，抄进文档前必须删掉**。

### `truncated` 与 `hasMore` 不是一件事

这几个字段都跟「不全」有关，回答的却是不同的问题，最容易混成一句（后两行是本版补的，行级与响应级各一个，见 `docs/ARCHITECTURE.md` 第 80 节）：

| 字段 | 回答什么 | 翻页会改变它吗 |
| --- | --- | --- |
| `truncated` | **不是所有会话都有统计**：只有最近 `SESSIONS_LIMIT`（200）个会话会被解压统计，更早的行 `records` / `compactions` / `toolCalls` / `burn` 仍是 `null` | **不会**。翻到第 201 个会话后，它的统计字段依旧是 `null` —— 量不到就是 `null`，不为翻页扩大扫描预算 |
| `hasMore` | **当前这页之后还有没有行**：还有没发出去的会话（哪怕它没有统计） | 会。最后一页到达时它自己变成 `false` |
| `statsMissing` | **本次窗口里有几行没算出来**：`statsReady === false` 的行数，口径 = 首页扫描窗口（`SESSIONS_LIMIT`，≤200 行） | **不会**。翻页翻出来的更早会话不进这个计数 |
| `statsReady`（**每行一个**，不是响应级字段） | **这一行的统计到底算出来没有**：`false` = 超预算 / 本机解不动 `.zstd` / 解压失败，该行的 `records` / `compactions` / `toolCalls` / `burn` **一律 `null`，不是 `0`**；`true` = 字段是量出来的结论，`toolCalls: 0` 就是**真的 0 次调用** | 不会。这一行算没算，跟着这一行走 |

所以两个方向都不能反推：`hasMore: false` 不等于「数据齐了」—— 清单里可能还有几百个会话的统计是 `null`；`truncated: true` 也不代表翻不动 —— 那些会话照样能翻出来，只是没有数字。**翻页解决的是「看得见」，不是「有数字」。**

**后两个字段是本版补的。** 原来只有 `partial` / `truncated` 这类**全局**信号，说的是「有不完整的」，说不到「哪几行」，用户只能对着一片空白猜。`statsReady` 把「算没算」钉在行上，`statsMissing` 把「有几行」升到响应级 —— 分工与上面这对同一套：行上的事行上说，窗口里的事响应上说。

**`statsReady = false` 时统计字段一律 `null`，不是 `0`。** `0` 是「量到了、真的没发生」的有效观测（本版实测 `statsReady=true` 且 `toolCalls=0` 有 1 行），`null` 是「没算到」，契约上必须可区分：客户端的值格对 `statsReady === false` 一律给占位 `—`（哪怕字段里混进了数字也不当真），`statsReady === true` 的 `0` 照样显示 `0`；响应级说明条只在 `statsMissing > 0` 时出现「本次 N 行未统计（超出解压预算）」，数字只认 Host 给的整数，缺键 / `0` / 负数 / 坏形状一律不出这条。老 Host 响应里没有这两个键（`undefined` 或坏形状）→ 退回逐字段判据（数字照显示、`null` 给 `—`），行的 DOM 与升级前逐字一致。**为什么不能在客户端用「某个字段是不是 `null`」反推**：`records = null` 既可能是超预算、也可能是空目录，猜不准 —— 那正是这两个字段要分开的两件事。

客户端按这个契约在列表底部加了一条页脚「加载更早的会话」：**只有 `hasMore === true` 时才存在**（老 Host 没有这个键 → 按钮根本不出现，行为与改动前完全一致），点一次带 `offset` = 已加载条数再请求一页并按 `id` 去重后追加；Host 说还有、这一页却没涨行时按钮收起并写明原因 —— 不做点了也不涨行的死按钮。这一条对应 v1.19.0 的老规矩：**UI 不承诺做不到的动作**。

### `rootAbsent` 与 `missing` 不是一件事

两个字段都来自「列会话根目录」这一次调用，回答的却是不同的问题：

| 字段 | 回答什么 | 什么会点亮它 |
| --- | --- | --- |
| `rootAbsent: true` | 会话根**还不存在** —— 刚装插件、或这个项目还没跑过会话，是**正常初始状态** | 列目录报 `ENOENT` |
| `missing > 0` | 会话根**存在但读不到** —— **真错误** | `ENOTDIR`（父路径是文件，配置坏了）、`EACCES` / `EPERM`（无权限） |

分界就是 errno：`ENOENT` → `{ missing: 0, rootAbsent: true }`，其余错误照旧记进 `missing`（读不到根记 1 项）。目录存在但为空两条都不点亮：`missing: 0` + `rootAbsent: false`。

为什么非要分开：`missing` 是**计数**，它说不出「这个目录根本还没建」。旧实现把 `ENOENT` 也算进 `missing`，全新用户打开面板看到的是「1 个会话目录读不到（不是 0 个会话）」—— 暗示「你有会话但读不到」，把人引去查一个不存在的权限问题。推理见 `docs/ARCHITECTURE.md` 第 42 节。

客户端按 **`rootAbsent` > `missing` > 空** 的优先级出话（唯一判据是纯函数 `sessionsEmptyNotice`）：`rootAbsent` 为真说「还没有会话记录」，`missing > 0` 说「n 个会话目录读不到」，其余说「没有会话」。两者同时为真时以 `rootAbsent` 为准 —— 目录都不存在，再显示「读不到」就是同一个假报错。

老 Host 的响应里**没有这个键** → 客户端按 `false` 处理，只走 `missing` / 空两条分支，文案与升级前逐字一致；坏形状（字符串 `"true"`、数字 `1`）也不当真，只认布尔 `true`。

### 为什么不用压缩次数直接排

`compactions` 是**绝对次数**，会被会话长度污染：同一个习惯下，说得越久压缩越多，这本身不说明「更吃力」。实测本机四个会话，两个量给出的名次完全不是一回事：

| 会话 | 记录 | 压缩 | 每千条压缩 | `burn` | `burn` 名次 |
| --- | --- | --- | --- | --- | --- |
| PCB挂件 | 6679 | 562 | **84.1** | 53 | **第 5** |
| 19ddb793 | 12604 | 439 | 34.8 | 70 | 第 4 |
| 视频账号矩阵 | 16879 | 361 | 21.4 | **81** | **第 1** |
| 贴片机 CLI | 18552 | 37 | 2.0 | 72 | 第 3 |

- **按次数排会读错量级**：562 vs 37 看着差 15 倍，除以各自的记录数之后是 **84.1 vs 2.0**，差 **42 倍** —— 量级完全反过来。
- **`burn` 回答的是另一个问题**：它是「谁最大最忙」。`0.5*records` 占半壁，最长的会话天然拿高分；PCB挂件的上下文压力是视频账号矩阵的 **4 倍**，`burn` 却把它排第 5。
- 所以 `sort=pressure` 排的是**每千条记录的压缩次数**，不是原始次数：`pressure = round(compactions / records * 1000 * 10) / 10`。

**本轮复审：上一节解释的「来历」没错，但「独立维度」这个结论不成立。** 用 v1.39.0 建的审查器按今天的门槛回头审这条已发布的指标，**G2 冗余先驳回**：`pressure` 与 `compactions` 的 ρ = **0.9998** —— 它本质上就是压缩次数的**归一化视图**，不是新维度。本轮独立复算同向：1014 个真实会话里 `pressure = 0` 占 **96.5%**，ρ(`pressure`, `records`) = **0.3155**（G3 阈值 0.3，也擦线），且记录 **< 50 条的小样本 100% 都是 0**。

- 上一节的论证本身是对的：除以记录数确实让名次翻了过来（84.1 vs 2.0）。错的是**结论的强度** —— 换个刻度不等于换个维度。
- 字段**没有删**：删字段是破坏性变更，与本次「只改文档描述」不是一回事（见 CHANGELOG 的已知限制）。

**`pressure` 连「加精度」这个选项都没有。** 它已经是 **1 位小数**（本机 `p90 = 0`、`max = 76.1`），本轮实测取值 **9 个** —— 它就是 `compactions / records * 1000 * 10` 的单调变换（与 `compactions` 的 ρ = `0.9998`，两者同序），**没有更多精度可给**。所以在这件事上它和 `compactions` 是同一个结论：96% 一线上的 `0` 是**真实观测**（这些会话真的没压缩过），不是刻度塌缩；**「一个值占了绝大多数」不是缺陷，是分布** —— 判断它是不是缺陷要问「有没有东西被这一个值吞掉了」，而不是「百分比高不高」。见 `docs/ARCHITECTURE.md` 第 72 节。

### `toolEvenness`：工具用得平不平

`toolEvenness` 把「每个工具名被调用了多少次」当成一个概率分布，算它的香农熵，再除以「这个分布最多能有多乱」：

```text
toolEvenness = H / log2(uniqueToolNames)
H = -Σ(p_i · log2(p_i))            p_i = 该工具名的调用次数 / 工具调用总数
```

- **为什么除掉 `log2(唯一工具名数)`**：原始熵会随「有几种工具」一起长，直接拿它排序等于在排「工具种类多不多」。除掉之后只剩「平不平」——`1.0` 完全均摊，越小越偏科。
- **取值 0–1，4 位小数**（`callDensityTrend` 仍是 2 位、`pressure` / `callsPerTurn` 是 1 位 —— **位数按每个量真实的分辨力定，不按惯例**，推理见 `docs/ARCHITECTURE.md` 第 58 节）。0.0000–1.0000 共 **10001 个格子**；本机 68 个有值会话在 4 位下 **68 个不同取值**、一个不重复，样本再小时并列仍可能出现 —— 不要把并列当成「分布真的这样」。**为什么是 4 位而不是 1 位 / 2 位，见下面「为什么从 1 位改成 2 位（v1.71.0）」与「为什么是 4 位而不是 2 位（本版）」。**
- **`null` 的三类情形**：工具调用 0 次（没有分布）；唯一工具名 **< 2**（只有一种工具时均匀度恒为 1，那是常量不是指标）；算不出来（解码失败 / 预算超时）。**一律回 `null`，绝不填 0** —— `0` 的意思是「算出来极度偏科」，`null` 是「没算出来」，两者不能混成一个数。
- 排序：`sort=toolEvenness`；`null` 与其他被比较字段一样**排末尾**（`desc` / `asc` 都是）。
- 面板：会话行里显示「工具均匀 0.44」；`null` 时整格不渲染（不画 `0` 占位）；老 Host 的响应里没有这个键 → 行为与升级前逐字一致。

**它和相邻的几个数不是一回事：**

| 指标 | 回答什么 | 随什么变 |
| --- | --- | --- |
| `toolCalls` | 一共调用了多少次工具 | 会话长度 |
| `uniqueToolNames`（普查里的对照组，**不是**本路由的字段） | 用了**几种**工具 | 工具种类数 |
| `toolDiversity`（普查里的对照组，**不是**本路由的字段；唯一工具名数 / 调用总数） | 种类相对调用占多少 | 分母是调用总数 |
| `toolEvenness` | 这些调用**平不平** | 分布的**形状** |

全量普查 976 个真实会话（不是采样）：可算 **724 / 976 = 74%**，取值 **660 种**，范围 **0.187 ~ 1.000**，p10 / p50 / p90 = **0.44 / 0.66 / 0.83**。与已发布指标的相关性（tie-aware Spearman）：`toolDiversity` **0.5305**、`records` −0.4628、`toolCalls` −0.4033、`uniqueToolNames` **−0.0175** —— 最大 |ρ| = 0.53 < 0.8，**不是已发布维度的重复**。

最值得看的是最后一行：**「用了多少种工具」和「用得平不平」几乎无关（ρ ≈ −0.02）** —— 两条不同的轴。一个会话可以只用 3 种工具但用得很平，也可以用 20 种工具、其中一种吃掉九成调用；`toolEvenness` 量的只是后者的形状。

**它是描述性指标，不判好坏**：偏科不一定是坏事（用 3 个工具深挖，和用 20 个工具各试一次，均匀度差得远，但前者可能更专注）。**覆盖率只有 74%** —— 剩下的 26% 不是「均匀度低」，而是「这个问题不适用」（0 次调用 / 只有 1 种工具）。

**为什么从 1 位改成 2 位（v1.71.0 的真缺陷修复 —— 2 位后来也被证明不够，见下一段）**：默认按 `toolEvenness` 排序时，**前 10 行只有 2 个不同值**（`0.9` × 3、`0.8` × 7）—— 其余 14 个排序键的前 10 名**至少有 8 个**不同值，这是唯一一个让「排序」几乎失去意义的键。根因是 **1 位小数把 40 个不同的原始值压进了 7 个格子**：改前只有 7 个取值、众数占比 32.9%；改成 2 位后取值 **40 个**，前 10 行 **7 个**不同值、前 20 行 12 个、前 50 行 25 个，众数占比降到 **6.7%**。**客户端 `toolEvennessText` 一直是 `Math.round(v * 100) / 100`（2 位）—— 它一直在等更细的数据，是 Host 的精度没跟上**（所以 `client.js` 一个字都没改）。`null` 语义一个字没动：唯一工具名 **< 2** 或 0 次调用仍是 `null`，**没有为了凑精度伪造任何值**。

**为什么是 4 位而不是 2 位（本版，上一版结论被实测推翻）**：
- v1.73.0 曾判断「原始值本来就相同，提高精度没用」—— **那个判断是错的**；
- 实测原始值：`0.8157656084` / `0.8202665795` / `0.7929921734` / `0.7927156490` / `0.7940890276` —— 十个值互不相同，最小差 **0.00028**；
- 2 位分辨 0.01、3 位 0.001，**0.00028 需要 4 位**；
- 4 位后 **68 个有值会话 68 个不同取值**，众数只出现 1 次（**1.5%**）；前 10 / 20 / 50 名各有 **10 / 20 / 50** 个不同值（2 位时是 7 / 13 / 25），全部不同取值 **39 → 68**。

**这不是「多加一位更精确」的偏好，是「不加就分不开」的证据**：一个 2 位的 `0.79` 背后是 `0.7927156490` 与 `0.7929921734` 两个不同会话。为什么直到第四位、以及两次「凭旁证判断」错在哪，见 `docs/ARCHITECTURE.md` 第 76 节（订正）与第 77 节。

### `callDensityTrend`：会话在加速还是减速

`toolEvenness` 看分布的形状，`callDensityTrend` 看**走向**：把同一个会话的事件序列对半切，比后半程与前半程「每条事件里有多少次工具调用」。

```text
half             = floor(事件总数 / 2)
callDensityTrend = (后半 tool/call 条数 / 后半事件数) / (前半 tool/call 条数 / 前半事件数)
```

- **取值与方向**：`> 1` 后半更密（在加速）、`= 1` 前后一样、`< 1` 后半更疏（在减速）。**2 位小数**。
- **为什么 2 位而不是 1 位**：这个量实测集中在 0.85 ~ 1.2，1 位小数会把绝大多数会话挤成 0.9 / 1.0 / 1.2 —— 等于把方向量又拍回水平量（`toolEvenness` 走的是同一条路：1 位 → 2 位 → **4 位**，每一档都用「真实取值数」验过，见第 77 节；这里更窄 —— 取值集中在 0.85 ~ 1.2，非加精度不可）。
- **对半切的口径**：按**落盘行顺序**数（多文件拼接时就是拼接后的顺序），不按时间戳、不按 `seq`；`half = floor(事件总数 / 2)`，后半是 `事件总数 - half` 条 —— 奇数条时后半多一条。**「事件总数」就是 `records` 的同一个计数**（每条非空记录行算一条），两半的分母与它同源。
- **`null` 的三类情形**（一律 `null`，绝不填 0 或 Infinity）：
  1. **事件总数 < 20**（`TREND_MIN_EVENTS`）：两半各不到 10 条，「一半」没有统计意义；
  2. **前半程工具调用 0 次**：分母为 0，比值无定义 —— **绝不能填一个「很大」的数冒充加速**；
  3. 算不出来（解码失败 / 预算超时 / 参数不是有限数）。
- **后半程 0 次调用是「可算的 0」**：它是 `0`，不是 `null` —— 后半程确实一次都没调用，这是知道的事实。
- 排序：`sort=callDensityTrend`；`null` 与其他被比较字段一致**排末尾**（`desc` / `asc` 都是）。

**它和上面所有指标的本质区别：方向量 vs 水平量。** `toolCalls` / `records` / `bytes` / `burn` / `pressure` / `toolEvenness` 全是**会话级水平量**：说的是「总共多少、多长、多偏科」。两个会话可以有**完全相同**的 `toolCalls` 与 `records`，却一个在加速、一个在减速 —— 水平量对这件事一个字都说不出来。`callDensityTrend` 是**第一个方向量**：描述会话**内部**的走向，不是总量。推理见 `docs/ARCHITECTURE.md` 第 45 节。

**面板怎么显示**（实测 p50 就是 1.000，所以这一格不是「数字 + 单位」）：

| 值 | 会话行里显示 |
| --- | --- |
| `= 1` | **`前后均匀`**（不给数字） |
| `> 1` | `加速 +100%`（方向词 + 有符号百分比） |
| `< 1` | `减速 -67%`（同上） |

- **正好等于 1 不给数字**：一半左右的会话前后完全一样，写「加速 1.00」既给没变化的东西贴了方向，又让所有行看起来都是同一个数。
- **不发明「快 / 慢」阈值**：真实分布是 p10 / p90 = 0.857 / 1.200，硬切「≥ 1.2 算快」等于把两成会话说成「快」，那是编数据。
- 百分比是**相对前半程的偏离**（`|值 - 1| × 100` 取整），不是「总分」；取整后为 0 的也归到「前后均匀」，绝不输出 `+0%`。
- `null` 时整格不渲染（不画 `0` 占位）；老 Host 没有这个键 → 行为与升级前逐字一致。排序下拉框里的名字是「工具密度趋势（方向）」，与「工具均匀度（分布）」用同一套括号写法区分维度。

**实测（本机 981 个会话全量普查，不是采样）**：可算 **940 / 981 = 95.8%**，范围 **0.391 ~ 6.000**，p10 / p50 / p90 = **0.857 / 1.000 / 1.200**，与所有已发布指标的 max |ρ| **< 0.4**（低于第 33 节定的 0.8 冗余线，不是重复维度）。**覆盖率 95.8% 也说明它比 `toolEvenness` 的 74% 更普适**：它只要求事件够多、前半程调用过至少一次，不要求工具种类 ≥ 2。

错误码（`/launch` 失败体统一为 `{ ok: false, code, message }`；图标路由的 404 只有 `{ code: "not-found" }`）：

| HTTP | `code` | 触发条件 |
| --- | --- | --- |
| 400 | `unknown-project` | `projectId` 不在该条目的 `projects[]` 里 |
| 400 | `missing-project` | 选中项目的 `path` 不存在（`url` 类项目不查存在性） |
| 400 | `missing-exe` | `exe` 的 `target` 是绝对路径但文件不存在（普通分支与项目分支都会查） |
| 400 | `bad-target` | `url` 不是 `http(s)`；`dir` / `file` 的 `target` 不是绝对路径；`dir` 既没有存在的 `target` 也没有 `cwd` |
| 400 | `bad-config` | `target` 里出现无法解码的字符（配置文件编码损坏；`url` / `shell` 不查） |
| 400 | `bad-json` | 请求体不是合法 JSON |
| 400 | `bad-request` | `/launch` 读请求体时出错；`/stats`、`/history` 的 `sessionId` 缺失、不在白名单 `[A-Za-z0-9._-]+`、或解析后越界（穿越） |
| 404 | `unknown-app` | `/launch` 的 `id` 不在配置里 |
| 404 | `not-found` | 图标：`id` 无条目 / 条目没配 `icon` / 解析后不在 `icons/` 内 / 文件不存在；`/stats`、`/history`：会话不在扫描结果里，或会话文件读不到 |
| 405 | —（无 JSON 体，响应带 `allow` 头） | 方法不对：`/apps`、`/health`、`/icon`、`/sessions`、`/stats`、`/history` 只收 GET，`/launch` 只收 POST |
| 413 | `payload-too-large` | 请求体超过 16 KiB（16384 字节） |
| 415 | `unsupported-media-type` | `content-type` 不是 `application/json`（忽略 `; charset=` 参数） |
| 500 | `unreadable` | `/history` 读盘或解压会话文件失败（文件损坏、权限不足）；不回半成品，`nodes` 为空 |

> 顺序上 `/launch` 先查方法、再查 `content-type`、再读体并限长、再解析 JSON，最后才查 `id`：所以请求头写错时先看到 415，而不是 404。

### `eventsPerCall`：每次调用之间有多热闹

`toolEvenness` 看分布的形状，`callDensityTrend` 看走向，`eventsPerCall` 看**空隙**：平均每次工具调用之间发生了多少件事。

```text
eventsPerCall = 事件总数 ÷ 工具调用数
```

- **语义**：同样是 100 次工具调用，有的会话中间发生了 300 件事（大量思考 / 消息 / 派发），有的只发生了 110 件（几乎全是工具调用）。**这是此前完全没有被测量过的侧面**：已发布的量要么是总量（`records` / `toolCalls` / `bytes`），要么是别的口径的比值（`pressure` 每千条记录压缩几次、`toolEvenness` 工具摊得平不平、`callDensityTrend` 会话在加速还是减速）。
- **2 位小数**（与 `callDensityTrend` 同一个精度口径）：这个量实测从个位数到两位数，1 位会把 `33.33` 与 `33.6` 压成同一档。**数值不补零**：算出 `3` 就发 `3`，不会写成 `3.00`。
- **分子分母同源，零额外读盘**：分子就是 `records` 的同一个计数（每条非空记录行算一条），分母是 `toolCalls`，两者都来自 `makeCounter` 的**同一趟**流式扫描，这里只多做一次除法。
- **`null` 的三类情形**（一律 `null`，**绝不填 0，也绝不放 Infinity 出去**）：
  1. **事件总数 `<= 0`**：分子为 0，没有「平均空隙」可言；
  2. **工具调用 `<= 0`**：分母为 0，比值无定义 —— **绝不能填 0**，因为 `0` 读起来是「零空隙」，那是另一个意思（调用之间真的什么都没有），`null` 才是「算不出来」；
  3. 参数不是有限数 / 算出来不是有限数：算不出来。
- **Infinity 的双保险**：除法之后还有一行 `Number.isFinite(value)` 兜底 —— 将来若有人放宽上面两条判据，这一行仍然不会把 Infinity 放出去。**这一条不是重复防御**：`JSON.stringify(Infinity)` 是 `null`，漏出去的症状是「静默变成一个 `null`」，而 `null` 在本仓库本来就是合法值（未统计），**极难查**。
- **排序**：`sort=eventsPerCall`；`null` 与其他被比较字段一致**排末尾**（`desc` / `asc` 都是）。
- **这个值在会话行上的可见性**：**按 `sort=eventsPerCall` 排序时，会话行上会出现一格 `.gt-session-sortval` 显示它**（下拉框「事件/调用」）；不按它排序时不显示 —— 值格出现时趋势格被撤掉（换格而非叠加，CSS 靠行上的 `data-sortval`）。`420px` 以下整格隐藏，窄侧栏只能靠排序本身。值为 `null` 时不渲染，所以「没显示」既可能是 `null`、也可能是「没按它排序」，界面上分不出（「有值」与「可见」仍是两件事，见 `docs/ARCHITECTURE.md` 第 49 节）。

**它和相邻的几个数不是一回事：**

| 指标 | 回答什么 | 量的是什么 |
| --- | --- | --- |
| `toolCalls` | 一共调用了多少次工具 | 总量 |
| `records` | 一共多少条记录 | 总量 |
| `toolEvenness`（4 位小数） | 调用在**工具之间**摊得平不平 | 分布的形状 |
| `callDensityTrend`（2 位小数） | 会话内部越跑越密还是越疏 | **走向**（方向量） |
| `eventsPerCall`（2 位小数） | **每次调用之间夹了多少件事** | **空隙** |

**实测（本机 1022 个会话独立复核，不是采样）**：覆盖 **99.3%**（分母是「可算的会话数」，未统计的不到 1%），取值 **432 种**，`= 0` 占比 **0%**，**众数只占 1.0%**。作为对照：`toolEvenness` 覆盖 74%（见它的那一节），`callDensityTrend` 覆盖 95.8%（见上一节）—— **这条的覆盖率与分布形状是三个里最好的**：几乎每个会话都有值，且没有任何一个取值吃掉可见的份额。

**相关性（tie-aware Spearman，与已发布指标取 max |ρ|）：0.4550**（对 `toolCalls`）。**如实说：它不是最独立的那个。**

| 指标 | 历史 max \|ρ\| | 对比本条（0.455） |
| --- | --- | --- |
| `toolEvenness` | 0.53（相对 `toolDiversity`） | 比它**低**，更独立 |
| `callDensityTrend` | < 0.4 | 比它**高**，没那么独立 |
| **`eventsPerCall`** | **0.4550**（相对 `toolCalls`） | — |

- 0.455 **介于 0.53 与 0.40 之间**，仍远低于第 33 节定的 **0.8** 冗余线，所以**不是已发布维度的重复**；但它**也不是最干净的那条** —— 选它是因为**覆盖率（99.3%）与分布形状（432 个取值、众数 1.0%）最好**，不是因为最独立。
- **它是描述性指标，不判好坏**：比值高可能是一次调用前后夹了一堆**重试**，也可能是大量**思考 / 派发**，方向完全相反，数值可能一样。所以标签只写「事件/调用」（en `Events per call`），**刻意不用**「信息密度」「丰富度」「活跃度」这类带评价色彩的词。本仓库既有先例：`sessionsSortPressure: '压力（≈压缩次数）'`。
- **「事件」的口径依赖记录类型集合**：它就是本仓库当前的 `records`（每条非空记录行算一条）。**将来新增或减少某些 type，同一个会话的 `eventsPerCall` 会变** —— 跨版本比较前先看这件事，别把它当成绝对刻度。

### `tokenInputPerEvent`：同一件事花了多少上下文

`eventsPerCall` 数的是「每次调用之间夹了多少件事」，`tokenInputPerEvent` 数的是「每件事花掉多少上下文」：

```text
tokenInputPerEvent = 输入 token 总数 ÷ 事件总数
```

- **语义**：同样是 1000 个事件，有的会话每个事件只花 300 输入 token（消息都很短），有的花 3000（每次都在读一大坨上下文）。已发布的量里没有一条回答这件事：`records` / `toolCalls` / `bytes` 是总量，`pressure` 看压缩频率，`toolEvenness` 看工具摊得平不平，`callDensityTrend` 看走向，`eventsPerCall` 看空隙 —— 全是「发生了多少件」或「怎么分布」。**这是「同一件事花了多少上下文」的直接度量。**
- **2 位小数**（与 `callDensityTrend` / `eventsPerCall` 同一个口径）：这个量实测跨三个数量级，1 位会把 `242.55` 与 `243` 压成同一档。**数值不补零**：算出 `300` 就发 `300`，不会写成 `300.00`。
- **分子分母同源，零额外读盘**：分子是带 `data.usage.inputTokens` 的记录累加（实测这些 usage 全部落在 `assistant/message` 上），分母是 `records`，两者都来自 `makeCounter` 的**同一趟**流式扫描，这里只多做一次除法。
- **`null` 的两类情形**（一律 `null`，**绝不填 0，也绝不放 Infinity 出去**）：
  1. **事件总数 `<= 0`**：分母为 0，比值无定义；
  2. **输入 token 总数 `<= 0`**（含**整份会话没有任何 usage**）：分子为 0 —— **给 `0` 等于谎报「每个事件零 token」**，那是「没量到」而不是「不花上下文」。
- **两条兜底**：累加前有 `Number.isFinite(u.inputTokens)` —— 字段是字符串 / 缺失 / `null` 时**跳过这一条，不当 0 记账**（否则分子被悄悄调小）；除法之后还有一行 `Number.isFinite(value)` 挡 Infinity。后者不是重复防御：`JSON.stringify(Infinity)` 是 `null`，漏出去的症状是「静默变成一个 `null`」，与「真的算不出来」长得一模一样（见 `docs/ARCHITECTURE.md` 第 57 节）。
- **排序**：`sort=tokenInputPerEvent`；`null` 与其他被比较字段一致**排末尾**（`desc` / `asc` 都是）。
- **这个值在会话行上的可见性**：按 `sort=tokenInputPerEvent` 排序时，会话行上把它的值显示在同一格 `.gt-session-sortval` 里（下拉框「每事件输入 token」）；不按它排序时不显示，`420px` 以下整格隐藏，值为 `null` 时不渲染。机制同 `eventsPerCall`：换格而非叠加。

**它和相邻的几个数不是一回事：**

| 指标 | 回答什么 | 量的是什么 |
| --- | --- | --- |
| `records` | 一共多少条记录 | 总量 |
| `eventsPerCall`（2 位小数） | 每次调用之间夹了多少件事 | 空隙 |
| `tokenInputPerEvent`（2 位小数） | **每件事平均吃掉多少输入 token** | **单位事件的上下文消耗** |

**实测（本机 1025 个会话独立复核，不是采样）**：覆盖 **99.7%**，取值 **1014 种**，**众数只占 0.2%**，中位数 **242.55**、最大 **7415.88**。作为对照：`eventsPerCall` 覆盖 99.3%、取值 432 种、众数 1.0%；`toolEvenness` 覆盖 74% —— **这条的覆盖率与分布形状都比 `eventsPerCall` 更好**。

**相关性（tie-aware Spearman，与已发布指标取 max |ρ|）：0.0193**（对 `eventsPerCall`）—— **它和「事件多少」几乎完全正交**，是本仓库迄今发现的最独立的一个量（对照：`eventsPerCall` 是 0.455，`toolEvenness` 是 0.53）。

- **它是描述性指标，不判好坏**：标签只写「每事件输入 token」（en `input tokens per event`），**刻意不用**「上下文密度」「成本」「开销大」这类词 —— **token 多不代表坏**（可能正是在读长文档）。既有先例：`sessionsSortPressure: '压力（≈压缩次数）'`。
- **口径依赖两件事**：分母是当前的 `records`（每条非空记录行算一条），分子只来自带 usage 的记录。**将来新增或减少记录类型、或换一份不含 usage 的会话，同一个会话的值都会变** —— 跨版本比较前先看这件事，别把它当成绝对刻度。

### `outputInputRatio`：这个会话是在读还是在写

`eventsPerCall` 数空隙、`tokenInputPerEvent` 数每件事吃多少上下文，`outputInputRatio` 只问一句：**这个会话到底是在读，还是在写？**

```text
outputInputRatio = 输出 token 总数 ÷ 输入 token 总数
```

- **语义**：同样是 5 万输入 token，有的会话只回 373 个输出（几乎只在读），有的回 5.6 万（写得比读的还多）。已发布的比值都在描述「怎么分布」（`pressure` 压缩频率 / `toolEvenness` 摊得平不平 / `callDensityTrend` 走向 / `eventsPerCall` 空隙 / `tokenInputPerEvent` 单位事件的上下文），**没有一条回答「输入和输出谁多」**。
- **3 位小数**（本仓库其它比值都是 2 位）：实测最小值 `0.006`（in=52022 / out=373），2 位会把它压成 `0.01`，近 200 倍跨度的低端那一段就没了。**位数不是「越精确越好」，是精度要匹配这个量真实的分辨力** —— 推理见 `docs/ARCHITECTURE.md` 第 58 节。**数值不补零**：算出 `1.14` 就发 `1.14`，`0.5` 发 `0.5`。
- **比值可以 > 1**：实测最大值 `1.14`（in=49151 / out=56029），**不会被夹到 1** —— 输出比输入多是真的会发生。
- **分子分母同源，零额外读盘**：`data.usage.outputTokens` 与 `data.usage.inputTokens` 都在 `makeCounter` 的**同一趟**流式扫描里累加，这里只多做一次除法。**`outputTokens` 的累加是后来才补的**（此前只累加 `inputTokens`），所以这个指标只在当前版本起有效。
- **两类 `null`**（一律 `null`，**绝不填 0，也绝不放 Infinity 出去**）：
  1. **输入 token 总数 `<= 0`**：分母为 0，比值无定义；
  2. **输出 token 总数 `<= 0`**（含整份会话没有任何 usage）：**没有输出就没有这个比值** —— 给 `0` 是在说「读了很多却一个字没写」，而真相是「没量到」，那是另一件事。
- **Infinity 的双保险**：除法之后还有一行 `Number.isFinite(value)` 兜底 —— 将来若有人放宽上面两条判据，这一行仍然不会把 Infinity 放出去。`JSON.stringify(Infinity)` 是 `null`，漏出去的症状是「静默变成一个 `null`」，而 `null` 在本仓库本来就是合法值（未统计），**极难查**（同 `eventsPerCall` / `tokenInputPerEvent`）。
- **排序**：`sort=outputInputRatio`；`null` 与其他被比较字段一致**排末尾**（`desc` / `asc` 都是）。
- **这个值在会话行上的可见性**：按 `sort=outputInputRatio` 排序时，会话行上把它的值显示在同一格 `.gt-session-sortval` 里（下拉框「输出/输入 token」，en `output / input tokens`）；不按它排序时不显示，`420px` 以下整格隐藏，值为 `null` 时不渲染。机制同 `eventsPerCall` / `tokenInputPerEvent`（见 `docs/ARCHITECTURE.md` 第 49 节）。

**它和相邻的几个数不是一回事：**

| 指标 | 回答什么 | 量的是什么 |
| --- | --- | --- |
| `records` / `bytes` | 一共多少条 / 多大 | 总量 |
| `eventsPerCall`（2 位小数） | 每次调用之间夹了多少件事 | 空隙 |
| `tokenInputPerEvent`（2 位小数） | 每件事平均吃掉多少输入 token | 单位事件的上下文消耗 |
| `outputInputRatio`（3 位小数） | **输出相对输入有多少** | **读与写的比例** |

**实测（本机 1027 个会话独立复核，不是采样）**：覆盖 **99.7%**（1024/1027），取值 **484 种**，**众数只占 0.8%**（取值高度分散、没有堆积），`= 0` 占比 **0.0%**，范围 **0.006 ~ 1.14**（近 200 倍跨度），p10 / p50 / p90 = **0.146 / 0.346 / 0.536**。

**相关性（tie-aware Spearman，与已发布指标）：ρ = −0.073（对 `eventsPerCall`）、ρ = −0.513（对 `tokenInputPerEvent`）** —— 与 `eventsPerCall` 几乎正交；与 `tokenInputPerEvent` 同为 token 口径，方向相关但并不重合：一个会话可以「每件事都吃很多上下文」同时又「几乎只读不写」。**它和这两个都不是同一条轴。**

- **它是描述性指标，不判好坏**：标签只写「输出/输入 token」（en `output / input tokens`），**刻意不用**「话多」「啰嗦」「高效」「产出比」这类评价词 —— **比值低不代表坏**：读完一长份文档后写一句结论，比值必然低，那可能正是对的。既有先例：`sessionsSortPressure: '压力（≈压缩次数）'`。
- **口径依赖 usage 字段**：只在记录带 `data.usage.outputTokens` / `data.usage.inputTokens` 且是真数字时累加，缺字段 / 字符串一律**跳过**（**不当 0 记账**）。将来记录形状变化，同一个会话的值也会变。

### `userMessageShare`：这个会话是人在推还是 agent 在跑

`eventsPerCall` 数空隙、`tokenInputPerEvent` 数每件事吃掉多少上下文、`outputInputRatio` 分读写，`userMessageShare` 只问一句：**这个会话主要是人在推动，还是 agent 在自己跑？**

```text
userMessageShare = 用户消息条数 ÷ 事件总数
```

- **语义**：同样是 2000 条事件，有的会话里用户说了 800 句（频繁对话、短来回），有的只说了 2 句（agent 长时间自主执行）。**比例高 = 来回频繁，比例低 = 自主执行时间长** —— 只描述占比，不判好坏。
- **4 位小数**（其它比值是 2 位或 3 位）：实测 p50 约 `0.0231`、p10 约 `0.0141`、最小 `0.0109` —— 2 位会把这整段压成 `0.01` / `0.02` / `0.03` 两三个粗糙档位，359 个不同取值的分辨力全丢；4 位时 `0.0515` 与 `0.0511` 能分开。**小数位取决于分布，不取决于惯例** —— 推理同 `outputInputRatio`（`docs/ARCHITECTURE.md` 第 58 节）。**数值补零到 4 位**（`0.2` 显示 `0.2000`）。
- ⚠️ **零值语义与其它所有指标相反**：`userMessageCount === 0` 返回 **`0`**，不是 `null`。因为那是**真实的零** —— 这个会话确实一条用户消息都没有（全自动运行）。若照 `tokenInputPerEvent` 那样返回 `null`，就把「测到了：人一次都没说话」与「没测到」混成同一格。整条论证见 `docs/ARCHITECTURE.md` 第 60 节。
- **`null` 条件（三种，都不填 0、都不放 Infinity 出去）**：
  1. **`events <= 0`**：分母为 0，比值无定义；
  2. **`userMessageCount` 是负数**：**负条数是坏数据**，不是「少于零条消息」，算不出来 → `null`；
  3. 参数不是有限数（字符串 / `NaN` / `undefined`），或算出来的值不是有限数：`null`。
- **Infinity 的双保险**：除法之后还有一行 `Number.isFinite(value)` —— 将来若有人放宽上面几条判据，这一行仍然不会把 Infinity 放出去（`JSON.stringify(Infinity)` 是 `null`，漏出去的症状是「静默变成 `null`」，而 `null` 在本仓库本来就是合法值，**极难查**）。
- **分子分母同一趟扫描，零额外读盘**：`user/message` 记录在 `makeCounter` 里被解析一次，同时喂两个用途 —— 会话标题（只要第一条）与条数（这个指标的分子）；分母就是同一趟数出来的 `records`。
- **不依赖 usage**：与 `tokenInputPerEvent` 不同，分子是从记录里**数**出来的，**没有 usage 的老会话照样能算** —— 覆盖率因此是 100%。
- **排序**：`sort=userMessageShare`；`null` 与其他被比较字段一致**排末尾**（`desc` / `asc` 都是）。`SESSION_SORT_KEYS` 从 12 个变 **13 个**，Host 与客户端两份表逐字一致，由 278 号断言强制。
- **这个值在会话行上的可见性**：按 `sort=userMessageShare` 排序时显示在同一格 `.gt-session-sortval` 里（`用户消息占比 0.0515`，en `user msg share 0.0515`）；**真实的 `0` 显示 `0.0000`，不是空串**；不按它排序时不显示，`420px` 以下整格隐藏，值为 `null` 时不渲染。机制同其它三个条件值格（见 `docs/ARCHITECTURE.md` 第 49 节）。
- **文案只描述占比，不评价**：标签 zh `用户消息占比` / en `user message share`，**绝不用「自主性」「依赖度」「人机协作度」** —— **比例低不代表坏**（长时间自主执行可能正是效率高的表现），比例高也可能只是一直在重启对话。

**实测（1034 个会话独立复核，不是采样）**：覆盖 **100.0%**（1034/1034，这条不依赖 usage，没有「算不出来」的会话），取值 **359 种**，**众数只占 1.2%**（没有堆积），与已发布三个指标（`eventsPerCall` / `tokenInputPerEvent` / `outputInputRatio`）的 max |ρ| = **0.2523** —— 它和这三条都不是同一条轴。

**它和相邻的几个数不是一回事：**

| 指标 | 回答什么 | 量的是什么 |
| --- | --- | --- |
| `records` / `bytes` | 一共多少条 / 多大 | 总量 |
| `eventsPerCall`（2 位小数） | 每次调用之间夹了多少件事 | 空隙 |
| `tokenInputPerEvent`（2 位小数） | 每件事平均吃掉多少输入 token | 单位事件的上下文消耗 |
| `outputInputRatio`（3 位小数） | 输出相对输入有多少 | 读与写的比例 |
| `userMessageShare`（4 位小数） | **人在推还是 agent 在跑** | **用户消息占全部事件的比例** |

### `callGapCv`：调用节奏规律不规律

`callDensityTrend` 看走向，`callGapCv` 只问一句：**这个会话调工具的节奏，是机械的还是阵发的？**

```text
g[i]      = 相邻两次 tool/call 的事件序号差（seq[i+1] - seq[i]）
callGapCv = 总体标准差(g) ÷ 平均值(g)      ← 除 n，不是除 n-1
```

- **语义**：接近 `0` = 每隔固定条数就调一次（机械、稳定）；越大 = 有时连着调很多次、有时隔很久（阵发式）。**只描述波动大小，不判好坏** —— 先想很久再连着做，本来就会得到高值。
- **为什么是总体标准差（除 n）**：这 n 个间隔就是「这个会话的全部间隔」，不是从更大的总体里抽出来的样本 —— 会话背后没有第二个隐藏的间隔总体，除 n-1 只会凭空放大离散度。**换算法会得到不同的值，与已发布的数值不可比**（差异只有一个 `n/(n-1)` 因子）。
- **3 位小数**：这个量最小值贴近 0（大量会话 < 0.05），2 位会把它们压成 `0.00` / `0.01`，分辨力全丢 —— 口径同 `outputInputRatio`（`docs/ARCHITECTURE.md` 第 58 节）。**数值不补零**：算出 `0.4` 就发 `0.4`，不会写成 `0.400`（**行上的显示**才补零到 3 位）。
- **`null` 条件（三种，都不填 0、都不放 Infinity 出去）**：
  1. **间隔数 < 2（即 `toolCalls < 3`）**：只有一个间隔，没有离散度可言；
  2. **平均间隔 === 0**：分母为 0，变异系数无定义 —— **绝不填 0 或 Infinity**（多个 `tool/call` 落在同一事件序号上时会这样）；
  3. 参数不是数组、元素不是有限数，或算出来的值不是有限数：`null`。
- **间隔全部相等是可算的 `0`（真实零，不是 `null`）**：那正是「机械地每 N 条调一次」，与「没量到」是两件事 —— 行上显示 `0.000`，**不是空串**（零值语义同 `userMessageShare`，见 `docs/ARCHITECTURE.md` 第 60 节）。
- **零新增状态**：`callPositions`（每次 `tool/call` 的事件下标）本来就在 —— `callDensityTrend` 早就在用它。所以这条指标**不新增内存、不多读一次盘**，是纯增量收益（论证见 `docs/ARCHITECTURE.md` 第 61 节）。
- **排序**：`sort=callGapCv`；`null` 与其他被比较字段一致**排末尾**（`desc` / `asc` 都是）。`SESSION_SORT_KEYS` 从 13 个变 **14 个**，Host 与客户端两份表逐字一致，由 278 号断言强制。
- **这个值在会话行上的可见性**：按 `sort=callGapCv` 排序时显示在同一格 `.gt-session-sortval` 里（`调用间隔波动 0.408`，en `call gap variability 0.408`）；**补零到 3 位**（`0.4` 显示 `0.400`），**真实的 `0` 显示 `0.000`**；不按它排序时不显示，`420px` 以下整格隐藏，值为 `null` 时不渲染。机制同其它条件值格（见 `docs/ARCHITECTURE.md` 第 59 节）。
- **文案只描述，不评价**：标签 zh `调用间隔波动` / en `call gap variability`，**绝不用「规律性」「节奏感」「稳定性」** —— **波动大不代表坏**（先想很久再连着做，是正常的阵发式工作方式）。

**实测（1038 个会话独立复核，不是采样）**：覆盖 **99.0%**，取值 **416 种**，**众数只占 1.5%**（没有堆积），与已发布的四个指标（`eventsPerCall` / `tokenInputPerEvent` / `outputInputRatio` / `userMessageShare`）的 max |ρ| = **0.3153**。

**它和 `callDensityTrend` 不是一回事：**

| 指标 | 回答什么 | 量的是什么 |
| --- | --- | --- |
| `callDensityTrend`（2 位小数） | 后半程比前半程**更密还是更疏** | **方向量** |
| `callGapCv`（3 位小数） | 整体**波动有多大** | **离散量** |

两者实测 ρ 只有 **0.3153**，确认独立：两个会话可以同为「后半程更密」，一个机械地每 N 条调一次（CV 接近 0），一个忽而连发、忽而长歇（CV 大）。**「更密」说的是方向，「波动大」说的是离散。**

**手算对照**：事件下标 `[0, 2, 6, 12]` → 间隔 `[2, 4, 6]` → 均值 `4`、总体标准差 `sqrt(8/3) ≈ 1.633` → **CV ≈ 0.408**。

### `callsPerTurn`：一轮里调了几次工具

`eventsPerCall` 数的是**每次调用之间**夹了多少件事，`callsPerTurn` 只问一句：**这个会话每一轮里调了几次工具？**

```text
callsPerTurn = 工具调用条数 ÷ 可配对回合数      ← 1 位小数
```

- **语义**：同样是 50 轮，有的会话一轮打一次工具就交差（短来回），有的连着调上百次（长链自主执行）。**只描述每轮调了几次，不判好坏** —— 调用多可能是反复试错。
- **分母是回合数，不是工具调用数**（与 `eventsPerCall` 正好相反，见下表）。可配对回合的口径见上节 `turns`：只数配到同 `turn` 的 `turn/start` 的那些 `turn/end`，配不上的轮不进分母。
- **1 位小数**：实测 p50 = 52，1 位够（同 `pressure` 的口径，不把浮点尾巴甩给界面）。Host 侧是 `Math.round(calls / turns.count * 10) / 10`；行上的 `callsPerTurnCellText` 再补零到 1 位，让一列数字小数点对齐。
- **`null` 条件（分母不存在就不给比值）**：`calls` 不是有限数（空目录 / 解不动 zstd / 超预算）、整个 `turns` 为 `null`、或 `turns.count <= 0` 时为 `null` —— **不是 0，也不是把 `calls` 原样返回**（同 `parallelism` / `waitPerDispatch` 的原则：不伪造零值）。
- **Infinity 双保险**：除法之后还有一行 `Number.isFinite(value)` —— 将来若有人放宽上面的判据，这一行仍然不会把 Infinity 放出去（`JSON.stringify(Infinity)` 是 `null`，漏出去的症状是「静默变成 `null`」，而 `null` 在本仓库本来就是合法值，极难查）。
- **它原先只在 `/stats` 的 handler 里现算，v1.59.0 起挪进了 `measureSession` 那一趟扫描**：`/sessions` 清单要用它排序，就得复用同一趟解压 —— 否则每排一次序就多解压一轮。**两个端点现在读的是同一个值**（20 个真实会话跨端点逐字比对：`compared=20 mismatches=0`），不再各算各的。
- **排序**：`sort=callsPerTurn`；`null` 与其他被比较字段一致**排末尾**（`desc` / `asc` 都是）。`SESSION_SORT_KEYS` 从 14 个变 **15 个**，**插在 `callGapCv` 之前**（不是追加到末尾 —— 末尾那一格是 373 号用例的历史锚点）；Host 与客户端两份表逐字一致，由 278 号断言强制。
- **这个值在会话行上的可见性**：按 `sort=callsPerTurn` 排序时显示在同一格 `.gt-session-sortval` 里（zh `每轮 52.0 次调用`，en `52.0 calls/turn`）；**真实的 `0` 显示 `0.0`**（有回合、但这几轮里一次工具都没调 = 量出来的零）；不按它排序时不显示，`420px` 以下整格隐藏，值为 `null` 时不渲染。机制同其它条件值格（见 `docs/ARCHITECTURE.md` 第 59 节）。
- **文案只描述，不评价**：标签 zh `每轮调用次数` / en `calls per turn`，**绝不用「效率」「积极度」「勤奋」** —— **调用多不代表好**（可能是反复试错）。

**它和 `eventsPerCall` 不是一回事（分母不同）：**

| 指标 | 问的问题 | 分母 |
| --- | --- | --- |
| `eventsPerCall`（2 位小数） | 每次**工具调用**之间夹了多少件事 | 工具调用数 |
| `callsPerTurn`（1 位小数） | 每**一轮**里调了几次工具 | **回合数** |

**实测（120 个真实会话独立复核，不是采样）**：覆盖 **100.0%**，取值 **67 种**，**众数只占 6.7%**（没有堆积）；p10 / p50 / p90 = **37 / 52 / 95**。**但「与已发布的九个排序键（v1.59.0 原文口径；现为 17 个，见 `docs/ARCHITECTURE.md` 第 79 节）的 max |ρ| = 0.5271」只在那 120 个会话上成立 —— 全量 200 个会话复测是 0.8281，超过 G2 的 0.8 冗余阈值。** 为什么九个候选里只有它活下来、以及这个数为什么随样本变，见 `docs/ARCHITECTURE.md` 第 65 节与第 67 节。

**已知局限（本轮补，v1.59.0 发布时漏了）**：

- **70% 的会话只有 1 个回合**（实测 60 个会话里 42 个 = 70.0%）。`callsPerTurn = toolCalls ÷ turns.count`，`turns.count === 1` 时它**数学上就等于 `toolCalls`** —— 不是「高度相关」，是**同一个数**。实测 200 个会话里 170 个（85.0%）两者取值完全相同；在「只有 1 个回合」的那 42 个会话里是 42/42 = 100%。
- **全量 200 个会话的 Spearman ρ（vs `toolCalls`）= 0.8281**，**超过本仓库 G2 的 0.8 冗余阈值**。取样换一下结论就翻：前 60 个 0.0818、前 120 个（发布时用的样本）0.5910、前 184 个 0.8223、全量 0.8281。
- **但它的排序结果只有 7% 与 `toolCalls` 相同（14/200）** —— 两者选的是不同的会话：`callsPerTurn` 降序选出「回合少但每轮极密集」的小会话（实测前 5：`callsPerTurn=135`、`toolCalls=135`、**1 个回合**），`toolCalls` 降序选出「总量大」的会话（实测前 5：`toolCalls=2265`、`callsPerTurn=45.3`、50 个回合）。
- **小会话上冗余、大会话上独立**：按 `toolCalls` 升序取前 40 个，ρ = **1.0000**（完全冗余）；降序取前 40 个，ρ = **−0.1850**（完全独立）。**同一对指标，两个符号。**
- **所以怎么用它**：想看「**哪一轮最费劲**」用它；想看「**谁用得最多**」用 `toolCalls`。**它不是 `toolCalls` 的替代品，也不该被当成独立维度宣传** —— 在大概率只跑一两个回合的会话上，它只是 `toolCalls` 换了张脸。

## 常见问题

**工具条里没有我的软件（只剩示例条目或内置兜底图标）。**
- 先看 `/git-tree/health`（浏览器开发者工具 Network 里直接打开即可）：`source` 是 `none` 说明 `apps.json` 与 `apps.example.json` 都不在插件目录；`error` 非空说明 JSON 写坏了（整个文件解析失败 → Host 回空 `apps`，面板退回内置清单）。
- 是 `example` 说明你还没建自己的 `apps.json`，当前用的是脱敏示例（示例只有 3 条链接/工作区条目，不指向任何本机软件）。
- `count` 为 0 但 `source` 是 `user`：检查每条是否有 `id` 与 `target`、`id` 是否重复（这些条目会被静默跳过）。
- 面板会把原因直接写在工具条下方那条提示上（`source: "example"` → info，`error` 非空 → warn，`user` / `none` 且无错误时按正常处理不提示）；点「知道了」只隐藏本次，刷新会再出现。`apps` 为空或请求失败时仍用内置的 4 条兜底图标。

**面板说「插件已更新」——要不要重启？**
- 看提示说的是哪个动作，它们对应两件成本不同的事：说「**需要重启 DSH**」时 `/health` 的 `stale` 为 `true`（Host 代码变了，刷新没用）；说「**刷新页面即可**」时 `stale` 为 `false` 而 `clientStale` 为 `true`（只有浏览器半边变了，重启不会有任何变化）。
- 两个都是 `false` 时面板**不显示**这条提示；老 Host 的响应里没有 `clientStale` 键，此时只认 `stale`（与升级前一致）。
- 点「知道了」只静音**当前动作 + 当前版本**：同一版本下从「刷新即可」变成「需要重启」会重新提示（这两种提示说的不是同一件事）。

**点了图标没反应 / 提示启动失败。**
- 工具条下方会出现一行错误说明（取 Host 返回的 `message`，没有就显示 `code`）；
- 常见原因：`target` 路径不存在（`missing-exe` / `missing-project`）、路径不是绝对路径（`bad-target`）、`url` 不是 `http(s)`、`projectId` 不在该条目的 `projects[]` 里（`unknown-project`）；
- 改完 `apps.json` 忘了刷新页面（Host 按 mtime 重读，但面板只在页面加载时取一次清单）；
- 自己写脚本直接调 `/launch` 时：`content-type` 必须是 `application/json`（否则 415），请求体上限 16 KiB（超了 413）。

**图标显示成破图。**
- 面板按 `/git-tree/icon/<id>` 取图，404 时**不会**回退到 `glyph`：检查 `icon` 文件是否真在 `icons/` 目录内、文件名是否拼对（区分大小写的部署上尤其注意）。
- 扩展名不是 `.svg` 的文件一律按 `image/png` 发，别放 `.jpg` / `.webp`；换掉同名文件后浏览器可能缓存 5 分钟（`max-age=300`）。

**为什么 `apps.json` 要 gitignore？**
因为它装的是每个人自己的本机路径与软件清单，提交上去就是泄露个人目录结构；而且「能启动什么」应当是本机决定的事，不该随仓库分发。仓库只带 `apps.example.json` 作为脱敏样例。

**能不能只关掉某一条？**
JSON 不支持注释/禁用标记。删掉那一条，或把 `id` 改掉（浏览器就找不到它）即可；也可以整个删掉 `apps.json` 回退到示例配置。

**改了 `apps.json` 但线上（打包/分发）看不到？**
`package.json` 的 `files` 白名单**故意不含 `apps.json`**，只含 `apps.example.json`。分发时每个人自己建 `apps.json`。
