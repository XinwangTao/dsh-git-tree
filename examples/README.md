# 工具条配置示例（apps.json）

三份配置按场景挑一份抄，不用全抄：

- `desktop-apps.json` — 桌面软件：VS Code / 终端 / 文件管理器（4 条，最常用）
- `web-links.json` — 纯链接：仓库 / 文档 / 内部系统（3 条，不启动任何本机程序，最稳）
- `mixed.json` — 混合：一条程序 + `projects[]` 项目菜单（点图标先选工程，1 条 2 个工程）

## 怎么用

1. 把要用的那份复制成**插件目录**（和 `index.js` 同一层）的 `apps.json`：
   `cp examples/desktop-apps.json <插件目录>/apps.json`
2. 把占位符换成你自己的值：`<INSTALL_DIR>` 软件安装目录、`<your-path>` 你的工程目录。
3. **刷新页面**即生效：Host 每次按「文件路径 + mtime」重读配置，面板在页面加载时取一次清单。
4. 只有改 `index.js`（Host 半边）才要重启 DSH；只改 `apps.json` 不用。
5. 没有 `apps.json` 时 Host 自动回退到同目录的 `apps.example.json`，工具条不会空。

## 字段速查

完整字段、五种 `kind` 的启动规则与错误码见 [`docs/APPS.md`](../docs/APPS.md)。

| 字段 | 说明 |
| --- | --- |
| `id` | 必填，唯一。浏览器只送 id，命令与路径不进网络 |
| `target` | 必填，启动目标；含义由 `kind` 决定；支持 `{cwd}` |
| `kind` | `url` / `exe` / `dir` / `file` / `shell`，默认 `exe` |
| `label` | 图标下与悬停显示的名字，默认同 `id` |
| `args` | 仅 `exe`：逐个参数（不拼 shell）；`args` 为空时把当前工作区当第一个参数 |
| `cwd` | 仅 `exe` / `shell`：子进程工作目录（本身不展开 `{cwd}`） |
| `color` | 图标底色，`#RRGGBB` |
| `glyph` | 图标里的文字/符号（`GH` / `>_` / emoji 都行） |
| `icon` | `icons/` 目录里的文件名；配了就替代 `glyph` |
| `note` | 悬停提示，原样显示 |
| `projects[]` | 项目菜单：`id` + `path`（绝对路径或 http(s)），可选 `label` / `kind` / `args` / `note` |

## 注意

- **`{cwd}`** 替换成当前会话的工作区目录；拿不到时是空串，`dir` / `file` / `exe` 会报 `bad-target`。
- **`projects[].path` 必须是绝对路径**（`http(s)` 链接除外）。`mixed.json` 里写的 `<your-path>` 只是占位，**换成真实路径前那两个工程会被 Host 静默跳过**（图标上就没有项目菜单）。
  Windows 盘符路径在 JSON 里要么全用正斜杠，要么把反斜杠写成 `\\`（单个反斜杠是转义符）。
- **安全**：`kind: "shell"` 等于把一整条命令行交给系统执行（Windows `cmd /c`、其它平台 `/bin/sh -c`）；能用 `exe` + `args` 表达的别用 `shell`。
- **`apps.json` 是个人配置**：里面是你的本机路径，别提交到任何仓库（本仓库 `.gitignore` 已排除它，仓库只带脱敏的 `apps.example.json`）。
- **`note` 会原样显示在悬停提示里**，别写口令、密钥。
- 三份 JSON 都是合法 JSON；改坏一个字符整份不生效（Host 返回空清单，面板退回内置兜底条目）。

## 自检

在仓库根目录：

```bash
node scripts/pii-scan.mjs        # 必须输出「PII clean」、exit 0
```

单条写坏只会被跳过（缺 `id` / 缺 `target` / `id` 重复），不影响其它条目。
