# 上方工具条配置（apps.json）

GitTree 面板顶部那一排图标来自插件目录下的 **`apps.json`**。改完保存，**刷新页面**即生效（Host 按文件 mtime 自动重读）。注意：只有 index.js 本身改过才需要重启 DSH；只改 pps.json 或浏览器半边，刷新即可。

## 最小示例

```json
{
  "apps": [
    { "id": "vscode", "label": "VS Code", "kind": "exe",
      "target": "C:\\Program Files\\Microsoft VS Code\\Code.exe",
      "color": "#007ACC", "glyph": "VS" }
  ]
}
```

`id` 唯一即可；点一下：Host 按 `kind` 启动 → 树上记一条 `调用 <label>` 事件 → 一条光线从图标飞到那个节点。

## 字段

| 字段 | 必填 | 说明 |
|---|---|---|
| `id` | ✅ | 唯一标识，只允许出现在请求里；**命令永远不经过浏览器** |
| `label` | | 图标下方/悬停显示的名字，默认用 `id` |
| `kind` | | `url` / `exe` / `dir` / `file` / `shell`，默认 `exe` |
| `target` | ✅ | 见下表；支持 `{cwd}` 占位符（当前工作区目录） |
| `args` | | 仅 `exe`：逐个参数的字符串数组（**不拼 shell**），也支持 `{cwd}` |
| `cwd` | | 启动时的工作目录（绝对路径） |
| `color` | | 图标底色，`#RRGGBB`，默认 `#3B82F6` |
| `glyph` | | 图标里的文字（`GH`/`SW`/`EDA`/`>_`/emoji 都行） |
| `icon` | | `icons/` 目录下的文件名（`.svg`/`.png`），优先于 `glyph` |
| `note` | | 说明，悬停时显示 |

### kind 的含义

| kind | target 是 | 怎么启动 |
|---|---|---|
| `url` | `http(s)://…` | 默认浏览器打开 |
| `exe` | 可执行文件绝对路径或 PATH 名 | 直接 spawn（不经 shell），带 `args`；无 `args` 时把 `{cwd}` 作为第一个参数传给它（很多编辑器/终端吃这个） |
| `dir` | 目录绝对路径 | 资源管理器打开（`{cwd}` 常用） |
| `file` | 文件绝对路径 | 用系统默认程序打开 |
| `shell` | 一整条命令行 | 交给 `cmd /c`（Windows）或 `sh -c`；给不好写参数的老软件兜底 |

## 项目级条目（一条软件挂多个工程/模型）

`projects[]` 让「一次调用到底开了哪个工程」看得见：点图标先弹菜单选项目，选中才启动。

```json
{
  "id": "solidworks", "label": "SOLIDWORKS", "kind": "exe",
  "target": "E:\\Program Files\\SOLIDWORKS Corp\\SOLIDWORKS\\SLDWORKS.exe",
  "projects": [
    { "id": "cam-bracket", "label": "相机内嵌支架 p4",
      "path": "D:\\...\\aiglass-hw\\cad\\p4-inward-cam-bracket\\p4-inward-cam-bracket.SLDPRT" },
    { "id": "waveguide", "label": "波导支架 p5",
      "path": "D:\\...\\aiglass-hw\\cad\\p5-waveguide-holder\\p5-waveguide-holder.SLDPRT" }
  ]
}
```

| 字段 | 必填 | 说明 |
|---|---|---|
| `projects[].id` | ✅ | 唯一（同一软件内）；**浏览器只送这个 id**，路径不进网络 |
| `projects[].label` | | 菜单里显示的名字 |
| `projects[].path` | ✅ | 文件的绝对路径，或 `kind:"url"` 时的 http(s) 链接 |
| `projects[].kind` | | `url` / `dir` / `file`；覆盖外层 `kind` 的打开方式 |
| `projects[].args` | | 仅 exe：追加给程序的参数（项目路径**总是**第一个参数） |
| `projects[].note` | | 说明 |

启动规则：

- 外层 `kind=exe`（SOLIDWORKS / 立创EDA / 下单助手）：`exe "<项目路径>" <args…>` —— 直接打开那个模型/工程
- 外层 `kind=dir/file`（forma / 项目目录）：用资源管理器打开项目路径
- `projects[].kind=url`：默认浏览器打开链接（只有 http(s) 通过）
- 菜单最后一行「只打开应用（不带项目）」= 老行为，随时可用

安全：`path` 只存在于 Host 的 apps.json；`/git-tree/apps` 只回 `{id,label,hasPath}`；
`/git-tree/launch` 只接受 `{id, projectId, cwd}`，Host 用 id 反查路径，未知 id → 400/404。

## 官方适配（照抄即可）

| 软件 | kind | target | 备注 |
|---|---|---|---|
| GitHub | `url` | `https://github.com/<你>/<仓库>` | 换成你的仓库即可 |
| SOLIDWORKS | `exe` | `E:\Program Files\SOLIDWORKS Corp\SOLIDWORKS\SLDWORKS.exe` | 版本不同只改路径；`args` 可直接给零件路径 |
| 立创EDA Pro（桌面版） | `exe` | `E:\APP\lceda-pro\lceda-pro.exe` | 网页版改成 `kind:"url"` + `https://pro.lceda.cn/editor` |
| forma | `dir` | `<forma-dist>\work` | forma 是 CLI，打开工作目录最顺手 |
| 嘉立创下单助手 | `exe` | `E:\APP\jlc-assistant\jlc-assistant.exe` | PCB 打完样直接下单 |
| 终端 | `exe` | `pwsh.exe` 绝对路径 | 无 `args` 时会 `cd` 到当前工作区 |
| 当前工作区 | `dir` | `{cwd}` | 需要 DSH 页面知道工作区目录，不知道时这条会提示失败 |

## 换图标

把 SVG/PNG 放进插件目录的 `icons/`，然后 `"icon": "github.svg"`。图标只允许来自 `icons/` 目录（Host 会拒绝 `../` 逃逸）。

## 安全边界

- 浏览器只能提交 `id`，**不能提交命令**；能启动什么完全由磁盘上的 `apps.json` 决定。
- 路由走 DSH 的浏览器信任栅栏（Host/Origin 校验 + 登录 cookie），并且 `url` 只接受 `http(s)`。
- 想临时关掉某个图标：把它那一条删掉或注释（JSON 不支持注释，直接删）。

## 别人怎么配自己的

1. 打开 `dsh-git-tree/apps.json`；
2. 把 `apps` 里换成自己电脑上的软件（`id` 随便起，`target` 写绝对路径）；
3. 保存 → 刷新 DSH 页面。

