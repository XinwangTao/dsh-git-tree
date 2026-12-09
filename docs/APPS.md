# 工具条配置参考（apps.json）/ Launcher configuration

> 这份文档是 GitTree 顶部工具条的**完整字段参考**，内容按 `index.js` 的真实解析逻辑反向核对得出（不是凭印象）。想跑通一条条目，照抄下方「三个完整示例」里的占位符，把路径换成你自己的即可。

## 文件在哪、什么时候生效

| | |
| --- | --- |
| 位置 | **插件目录**，和 `index.js` 同级：`<插件目录>/apps.json` |
| 缺省回退 | 没有 `apps.json` 时读同目录的 `apps.example.json`（脱敏示例），`/git-tree/apps` 响应带 `source: "example"`，面板提示「正在使用示例配置」 |
| 都没有 | `source: "none"`，工具条为空，面板不报错 |
| 什么时候重读 | Host 每次取配置都比对**文件路径 + mtime**，变了就重读。**改完保存，刷新页面即生效** |
| 什么时候要重启 DSH | 只改 `apps.json` / `client.js` → 刷新页面；改 `index.js`（Host 后半边）→ 重启 DSH |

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
- `apps` 里任何一条写坏（缺 `id` / 缺 `target` / `id` 重复 / 不是对象）会被**跳过**，不影响其它条目；但整个文件 JSON 坏掉时工具条会整体为空，并在 `/git-tree/apps` 的 `error` 与 `/git-tree/health` 里给出解析错误。

## 条目字段（`apps[]`）

| 字段 | 必填 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- | --- |
| `id` | ✅ | string | — | 唯一标识。浏览器只送这个 id，**命令永远不经过浏览器** |
| `target` | ✅ | string | — | 启动目标，含义由 `kind` 决定（见下表）；支持 `{cwd}` 占位符 |
| `label` | | string | `id` | 图标下方与 tooltip 显示的名字 |
| `kind` | | string | `"exe"` | `url` / `exe` / `dir` / `file` / `shell`；写错或未知值一律按 `"exe"` 处理 |
| `args` | | string[] | `[]` | 仅 `exe` 生效：逐个参数的字符串数组（**不拼 shell**）；非字符串项被丢弃；支持 `{cwd}` |
| `cwd` | | string | `""` | 启动时的子进程工作目录；空则用调用方给的当前工作区，再空则用继承目录。**用它来固定「在哪个目录打开」** |
| `color` | | string | `"#3B82F6"` | 图标底色（`#RRGGBB`） |
| `glyph` | | string | `""` | 图标里的文字/符号（`GH` / `SW` / `>_` / emoji 都行）；没有 `icon` 时显示 |
| `icon` | | string | `""` | `icons/` 目录下的文件名（`.svg` / `.png`）；优先于 `glyph` |
| `note` | | string | `""` | 说明，悬停 tooltip 显示 |
| `projects` | | object[] | `[]` | 项目级条目：一条软件挂多个工程/模型，见下节 |

## 五种 `kind` 的启动规则

| kind | `target` 是 | 怎么启动 | 校验/失败 |
| --- | --- | --- | --- |
| `url` | `http(s)://…` 链接 | 交给系统默认浏览器（Windows `cmd /c start`，macOS `open`，Linux `xdg-open`） | 非 `http(s)` 一律 `bad-target` 400（`file:` / `javascript:` 被挡） |
| `exe` | 可执行文件绝对路径，或 PATH 里的名字 | 直接 `spawn(target, args)`，**不经过 shell** | 绝对路径但文件不存在 → `missing-exe` 400；没有 `args` 时会把当前工作区作为第一个参数传给它（很多编辑器/终端吃这个） |
| `dir` | 目录绝对路径 | 用资源管理器 / 访达 / 文件管理器打开 | 非绝对路径 → `bad-target` 400；路径不存在时退化为打开当前工作区 |
| `file` | 文件绝对路径 | 用系统默认程序打开 | 非绝对路径 → `bad-target` 400；文件不存在则由系统默认程序报错 |
| `shell` | **一整条命令行** | Windows `cmd /c <target>`，其它平台 `/bin/sh -c <target>` | 见下方「shell 的风险」 |

> `dir` / `file` / `exe` 的路径里不要写用户输入；`{cwd}` 是唯一的占位符。

### `{cwd}` 占位符

- Host 用**当前会话所属工作区目录**替换 `{cwd}`；拿不到工作区时替换成空串。
- 替换后必须仍是**绝对路径**才能通过 `dir` / `file` / `exe` 的校验（`exe` 绝对路径还要求文件存在）。
- 典型用法：`"kind": "dir", "target": "{cwd}"` → 「在当前工作区打开资源管理器」。

## 项目级条目（`projects[]`）

一条软件下挂多个工程/模型/文件时用它：点图标先弹项目菜单，选中才启动；菜单最后一行是「只打开应用（不带项目）」，等价于不带 `projectId` 的老行为。

| 字段 | 必填 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- | --- |
| `id` | ✅ | string | — | 同一软件内唯一；浏览器只送这个 id，路径不进网络 |
| `path` | ✅ | string | — | 文件的绝对路径；`kind` 为 `url` 时是 `http(s)` 链接 |
| `label` | | string | `id` | 菜单里显示的名字 |
| `kind` | | string | `""` | 只能是 `url` / `exe` / `dir` / `file` / `shell` 之一；**只有 `"url"` 会真正改变打开方式** |
| `args` | | string[] | `[]` | 仅外层 `kind` 为 `exe` 时：追加给程序的参数（项目路径**总是**第一个参数），支持 `{cwd}` |
| `note` | | string | `""` | 说明 |

启动规则（按代码真实分支）：

| 外层 `kind` | 选中项目后 |
| --- | --- |
| `exe` | `spawn(target, [项目路径, ...projects[].args, ...外层 args])` —— 直接打开那个模型/工程 |
| `url` | 打开 `projects[].path`（必须 `http(s)`） |
| `dir` / `file` / `shell` | 用系统默认程序打开 `projects[].path`（`shell` 外层带项目时**不会**执行命令行，按打开文件处理） |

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
    { "id": "docs", "label": "文档", "kind": "file", "target": "C:/path/to/notes.md", "glyph": "MD" }
  ]
}
```

> `C:/path/to/notes.md` 只是**写法示例**（正斜杠在 Windows 上也能用），换成你自己的文件。仓库文档里不出现任何真实盘符路径——这是 `npm run pii` 的硬要求。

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

这条命令里的 `{cwd}` 会被替换成当前工作区目录；当前实现**只保证它是存在的绝对路径，不做 shell 转义**，所以 `shell` 条目不要拼接 `{cwd}` 以外的外部输入。更安全的等价写法是 `kind: "exe"` + `"target": "<你的终端程序绝对路径>"`，让插件把工作目录作为参数交给它。

## 图标

1. 把 `.svg` / `.png` 放进插件目录的 `icons/`（没有就自己建）；
2. 条目里写文件名：`"icon": "foo.svg"`；
3. `GET /git-tree/icon/<id>` 只从 `icons/` 读文件：`resolve(ICON_DIR, app.icon)` 之后必须仍以 `ICON_DIR` 开头，否则与「文件不存在」一样回 `404`。目录穿越（`"../../x"`）读不到任何东西。
4. 有 `icon` 时优先显示图标，否则显示 `glyph` 文字（没有 `glyph` 就取 `label` 前两个字符）。

## 诊断路由

| 路由 | 方法 | 返回 |
| --- | --- | --- |
| `/git-tree/apps` | GET | `{ apps: [...], source, error }`：`apps` 是给浏览器看的展示字段（`id/label/color/glyph/hasIcon/kind/note/projects[].{id,label,hasPath}/projectCount`），**不含 `target`/`args`/`cwd`/项目路径** |
| `/git-tree/health` | GET | `{ ok, source, count, error, version }`：`source` 是 `user` / `example` / `none`，`error` 是最近一次解析错误，`version` 是 `package.json` 的版本 |
| `/git-tree/launch` | POST | 请求体 `{ id, projectId?, cwd? }` → 200 `{ ok: true, launched: {...} }`；400 `{ ok: false, code, message }`（配置/参数问题）；404 `{ code: "unknown-app" }`（id 不在配置里） |
| `/git-tree/icon/<id>` | GET | 图标文件；不存在/越界 404 |

四条都走 DSH 的 `connection.requestRejection` 信任栅栏，未认证/跨源请求在业务逻辑前被拒。

## 常见问题

**工具条空白，一个图标都没有。**
- 先看 `/git-tree/health`（浏览器开发者工具 Network 里直接打开即可）：`source` 是 `none` 说明 `apps.json` 与 `apps.example.json` 都不在插件目录；`error` 非空说明 JSON 写坏了（整个文件解析失败 → 空工具条）。
- 是 `example` 说明你还没建自己的 `apps.json`，面板会提示「正在使用示例配置」。
- `count` 为 0 但 `source` 是 `user`：检查每条是否有 `id` 与 `target`、`id` 是否重复（这些条目会被静默跳过）。

**点了图标没反应 / 提示启动失败。**
- 面板顶部会出现一行错误说明（Host 返回的 `code` / `message`）；
- 常见原因：`target` 路径不存在（`missing-exe` / `missing-project`）、路径不是绝对路径（`bad-target`）、`url` 不是 `http(s)`、`projectId` 不在该条目的 `projects[]` 里（`unknown-project`）；
- 改完 `apps.json` 忘了刷新页面（Host 按 mtime 重读，但面板只在页面加载时取一次清单）。

**为什么 `apps.json` 要 gitignore？**
因为它装的是每个人自己的本机路径与软件清单，提交上去就是泄露个人目录结构；而且「能启动什么」应当是本机决定的事，不该随仓库分发。仓库只带 `apps.example.json` 作为脱敏样例。

**能不能只关掉某一条？**
JSON 不支持注释/禁用标记。删掉那一条，或把 `id` 改掉（浏览器就找不到它）即可；也可以整个删掉 `apps.json` 回退到示例配置。

**改了 `apps.json` 但线上（打包/分发）看不到？**
`package.json` 的 `files` 白名单**故意不含 `apps.json`**，只含 `apps.example.json`。分发时每个人自己建 `apps.json`。
