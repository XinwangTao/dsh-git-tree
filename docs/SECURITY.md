# GitTree 安全说明 / Security

> 这份文档描述 GitTree 的**威胁模型**：它能启动本机程序，所以安全边界必须在写代码时就说清楚，而不是等出事再解释。下面每条缓解都给出代码位置（用符号名/路由定位，源码里搜得到）。

## 1. 资产 / Assets

GitTree 能给攻击者的最大能力是**在本机执行东西**。按危险程度从高到低：

| 资产 | 说明 |
| --- | --- |
| 任意 shell 命令 | `kind: "shell"` 的条目会把一整条命令行交给 `cmd /c`（Windows）或 `/bin/sh -c`（其它平台） |
| 任意可执行文件 | `kind: "exe"` 直接 `spawn` 一个程序，参数逐项传入 |
| 任意文件/目录被「用默认程序打开」 | `kind: "file"` / `"dir"` 走 `explorer.exe` / `open` / `xdg-open` |
| 任意 http(s) 页面被打开 | `kind: "url"` |
| 工具条配置本身（`apps.json`） | 能改它的人等于能改「被启动什么」 |
| localStorage 里的调用记录（`dsh.gittree.calls.v1.<会话 id>`） | 含 app id / label / 时间 / 启动结果，**不含对话正文**；但 `detail` 会落下被拉起对象的路径，`kind: "shell"` 条目里则是整条命令行（详见 4.1） |

## 2. 信任边界 / Trust boundary

```text
   浏览器（不可信输入）
        │  POST /git-tree/launch   { id, projectId, cwd }
        │  只能送字符串 id —— 送不了路径、送不了命令
        ▼
   DSH Host（可信执行）  ← 唯一的信任提升点
        │  按 id 在磁盘上的 apps.json 里反查 target/args/cwd/projects[]
        ▼
   操作系统：spawn / 打开链接
```

- **浏览器侧是不可信的**：页面里任何脚本（包括第三方注入）都能发 `fetch('/git-tree/launch', …)`。所以 Host 不能信任请求体里的任何字段能决定「执行什么」。
- **Host 侧是唯一的执行点**：执行什么只由磁盘配置决定；请求体只能选「配置里已有的哪一条」。
- **磁盘配置是最终信任根**：`apps.json` 的写权限 = 任意程序执行权限。这一条无法靠插件代码解决，只能靠文件权限与「不进仓库」来控制（见第 5 节残余风险）。

## 3. 攻击面与缓解 / Attack surface and mitigations

### 3.1 浏览器只能送 id，不能送路径或命令

- 入口：`POST /git-tree/launch`（`index.js` `apply` 里的路由）。
- `runApp(app, context, payload)` 的 `app` **只来自** `readApps().find(entry => entry.id === id)`；`payload` 里只有 `id` / `projectId` / `cwd` 被读取。
- 项目级条目也是先在磁盘配置里按 id 反查：`project = app.projects.find(p => p.id === projectId)`，未知 id 直接 `unknown-project` 400。
- `/git-tree/apps` 的响应经过 `publicApp` 投影：只回 `id/label/color/glyph/hasIcon/kind/note/projects(id,label)`，**`target`、`args`、`cwd`、项目绝对路径永远不出 Host**。

### 3.2 `url` 只接受 http(s)

- `openUrl(url)` 第一行就是 `if (!/^https?:\/\//i.test(url)) return false`；失败返回 `bad-target` 400。
- 这挡住 `file:`（本地文件读出）、`javascript:`（在某些打开器里会被执行）以及自定义协议（`ms-*:` 之类可能触发系统组件）。
- `projects[].kind === "url"` 走同一个函数，规则一致。

### 3.3 图标路由的目录穿越防护

- 路由：`GET /git-tree/icon/<id>`（`prefix` 注册）。
- 取到条目后 `const file = resolve(ICON_DIR, app.icon)`，然后 `if (!file.startsWith(resolve(ICON_DIR)) || !existsSync(file)) return 404`。
- 也就是说 `"icon": "../../secret.txt"` 之类的值读不到 `icons/` 之外的文件；`icon` 为空或条目不存在同样 404。
- 图标响应固定 `image/svg+xml` 或 `image/png`，并带 300s 缓存头。

### 3.4 `note` 是自由文本，会原样发给浏览器

- `publicApp(app)` 里 `note: app.note` 被**原样**放进 `GET /git-tree/apps` 的响应，用于图标悬停提示。
- 它不参与「执行什么」的决策（只上屏），但如果作者在 `note` 里写了内网地址、口令、完整安装路径，这些内容会出现在页面 DOM 里（同源可读）。
- 约定：`note` 只写**说明性文字**（例如「官方适配：target 指向 SLDWORKS.exe」这种文件名级提示），不要写绝对路径、不要写凭据。
- 实测（2026-12-09，运行中的 DSH）：`/git-tree/apps` 响应里 `target`/`args`/`cwd` 全无，盘符路径与用户目录 0 命中；仅两条 `note` 文本里出现 `SLDWORKS.exe` / `forma.exe` 这样的**文件名**。

### 3.5 请求体 16KB 上限

- `const MAX_BODY = 16 * 1024`；`readBody(req)` 边读边计数，超过就 `req.resume()` 丢弃并返回 `413 payload-too-large`。
- 后台没有注册 multipart / 文件上传，也不解析任何二进制，只有 `application/json`（否则 `415`）。
- `launch` 路由先检查 `content-type` 的 essence 必须是 `application/json`，再 `JSON.parse`（坏 JSON → `400 bad-json`）。

### 3.6 `connection.requestRejection` 信任栅栏

- 七条路由的 handler 第一行都是 `if (fence(req, res)) return`（七条 = 第 4 节列的同源路由）。
- `fence` 调 `ctx.get('connection').requestRejection(req)`：返回非 `undefined` 就按它给的状态码直接结束请求。
- 这是 DSH 自己的浏览器信任校验（Host/Origin 与登录态），未认证/跨源请求在进入业务逻辑前就被拒；插件不自己发明认证。

### 3.7 `kind: "shell"` 是显式选择加入的能力

> **风险提示（标红）**：`shell` 条目把 `target` 当**一整条命令行**执行（`cmd /c <target>` 或 `/bin/sh -c <target>`）。它存在是为了兼容「写不出正确参数数组」的老软件，但它等价于把一条可执行命令放进配置文件。

- 它**不会**从浏览器接受命令：命令只在 `apps.json` 里。
- 但它会执行 `apps.json` 里写的任何东西，包括 `{cwd}` 替换后会拼出的整条字符串。
- 建议：能用 `exe` + `args` 表达的，不要用 `shell`；用 `shell` 时把命令写成不含用户输入的固定串。

### 3.8 路径参数校验

- `{cwd}` 替换：`target.replace(/\{cwd\}/g, cwd)`，而 `cwd` 只接受「绝对路径且磁盘上存在」的值（`isAbsolute(cwdInput) && existsSync(cwdInput)` → `resolve`），否则退化为空串。
- `dir` / `file` / `exe`：`isAbsolute(target)` 否则 `bad-target`；`exe` 是绝对路径时还要求文件存在（`missing-exe`）。
- `shell` 以外没有任何路径被拼进命令行字符串；`exe` 的参数是数组，`spawn(command, args)` 不经过 shell。

## 4. 数据出网面 / Network surface

- **插件自身零外部网络请求**：`client.js` 里没有 XHR，`fetch` 只用于同源的七个路由 —— `/git-tree/apps`、`/git-tree/health`、`/git-tree/icon/<id>`、`/git-tree/sessions`、`/git-tree/stats`、`/git-tree/history`、`/git-tree/launch`；没有第八个，也没有任何遥测、上报、CDN 资源。
- **Host 不发网络请求**：`index.js` 只读本地文件、只 `spawn` 本机进程；`openUrl` 是把 URL 交给系统默认浏览器，不是自己发请求。
- **读到的数据不出本机**：会话事件、子会话轨迹只进渲染；调用记录与会话列表缓存会**留在浏览器 localStorage**（见 4.1），但都不写插件文件、不发网络请求、不上传。
- `GET /git-tree/icon/<id>` 只从插件目录 `icons/` 读文件（见 3.3）。

### 4.1 浏览器端写什么（localStorage）/ What the browser writes

`client.js` 只往 `window.localStorage` 写 **8 个键**（每次写入都包在 try/catch 里：隐私模式或配额满时静默失败，界面照常工作）。逐个列清：

| 键 | 存什么 | 含会话内容？ | 什么时候写 |
| --- | --- | --- | --- |
| `dsh.gittree.autoOpened.v1.<会话 id>` | 值恒为 `'1'`：「这个会话已经自动开过一次右侧面板」 | 否（值里没有内容，但**键名带会话 id**） | 该会话首次成功打开面板之后 |
| `dsh.gittree.calls.v1.<会话 id>` | 本会话的工具条调用记录，JSON 数组、最多 120 条；每条 `{ id, time, appId, label, color, glyph, projectId, projectLabel, ok, detail }` | **见下方「这条不是纯 UI 状态」**：有路径、`shell` 条目有整条命令行；**没有**对话正文 | 每次点工具条条目（成功与失败都记） |
| `dsh-git-tree:lang` | 显式语言：`'zh'` / `'en'` / `'auto'` | 否 | 点「中 / EN」切换时（界面只写 `zh` / `en`；`'auto'` 是读取端认的「跟随浏览器语言」） |
| `dsh-git-tree:prefs` | JSON：`{ lang, dense, follow, focusLane, recentOnly }` | 否 | 这五个偏好任一变化时（`lang` 这里也存一份，显式 `lang` 键优先） |
| `dsh-git-tree:view.v1` | 当前视图：`'tree'`（事件树）/ `'sessions'`（会话总览） | 否 | 切换视图，或从总览点进某个会话 |
| `dsh-git-tree:sessions.v1` | JSON：`{ at, sessions: [...] }`，**会话列表缓存**（最多 200 条；字段来自 Host 的公开投影：`id` / `project` / `title` / 各项统计值） | **有会话元数据**：会话标题与项目名是会话内容派生出来的文本；**没有消息正文** | 每次会话列表请求成功 |
| `dsh-git-tree:sort.v1` | JSON：`{ key, at }`，`key` 是会话排序键之一 | 否 | 排序选择变化时（只写合法键，坏值不落盘） |
| `dsh-git-tree:staleDismissed:<动作类型>:<插件版本>` | 值恒为 `'1'`：这个版本的「插件已更新」提示被点掉过。动作类型是 `restart` 或 `refresh` | 否 | 点掉版本提示条 |

- **排序选择在 `sort.v1`，不在 `sessions.v1`**：`sessions.v1` 只是列表缓存（打开总览先画出上次那份、再去刷新，不白屏），和「按什么排」是两件事。
- **`<插件版本>` 是插件自己的版本号**：Host 每次请求现读磁盘上插件 `package.json` 的 `version`，不是 DSH 的版本号。键里还带动作类型 —— `restart`（Host 代码变了，只有重启 DSH 才生效）与 `refresh`（只是浏览器端脚本变了，刷新页面即可）成本不同，所以点掉「刷新即可」不会把「需要重启」一起静音。老版本写过的「前缀 + 版本号」（无动作类型）键，读取端仍然认。
- **`calls.v1` 不是「纯 UI 状态」**：它记「点了哪个条目、结果如何」，其中 `detail` 直接取 Host 返回的 `launched.path` —— `dir` / `file` / 项目级条目是被打开对象的绝对路径，`exe` 条目是工作区目录或那个可执行文件（PATH 上的名字则原样是名字），`url` 条目是那个 URL，`kind: "shell"` 条目是**整条命令行**；启动失败时 `detail` 是 Host 的错误文案，里面同样可能嵌着路径。它**不含** prompt、工具入参出参、对话正文，所以「不含会话内容」成立，「只是界面状态」不成立。
- **以上键都不出浏览器**：不写插件文件、不发网络请求、不上传；但它们与页面同源，同源脚本（含第三方注入）都读得到 —— 清掉站点数据即全部消失。

## 5. 残余风险 / Residual risks（明确写出来）

1. **能写 `apps.json` 的人 = 能让 DSH 启动任意程序的人。** 这是本地文件权限问题，不是插件的边界。插件能做的只有：不把 `apps.json` 打包进仓库（`.gitignore` 排除、`package.json` `files` 白名单不含它）、分发时只给脱敏的 `apps.example.json`、启动只认配置里的 id。
2. **`apps.example.json` 回退**：新装用户没有 `apps.json` 时，Host 会读仓库自带的示例配置（`resolveAppsFile()` 的 `example` 分支）。示例里只有 `url` 和 `{cwd}` 目录项，不含任何可执行文件，但它仍会被当作「可点」的条目执行（打开链接/目录）。想完全关掉工具条，删掉两个文件即可（`source: "none"`）。
3. **`{cwd}` 依赖页面给的当前工作区**：如果会话的工作区目录本身不可信，`dir` 条目会打开它。影响仅限于「用资源管理器打开一个目录」。
4. **同源请求 + 信任栅栏不等于 CSRF 免疫**：安全性依赖 DSH 的 `connection.requestRejection` 实现；如果某版本把它退化成「永远返回 undefined」，插件的七条路由就是裸露的。升级 DSH 后建议回归一次：未登录/跨源请求应被拒。
5. **`shell` 条目的命令注入面**：`{cwd}` 会被替换进命令行字符串。若把 `shell` 的 `target` 写成 `cd {cwd} && …` 这类形式，而工作区路径里含 shell 元字符，理论上可被利用。当前实现只保证 `{cwd}` 是「存在的绝对路径」，**不转义**。这是文档层面的约束：`shell` 条目不要拼接 `{cwd}` 之外的任何外部输入。
6. **图标文件本身是内容**：`icons/` 里的 SVG 会被浏览器当图片加载（`<img>` 上下文），脚本不会执行；但文件名与 `icon` 字段仍应只写你自己放进去的文件。

## 6. 报告漏洞 / Reporting a vulnerability

请不要开公开 issue。用 GitHub 的私有安全通告：

`https://github.com/XinwangTao/dsh-git-tree/security/advisories/new`

请附：复现步骤、DSH 版本、`apps.json` 相关片段（**删掉真实路径**）、以及你期望的安全边界。24–72 小时内会有人回。