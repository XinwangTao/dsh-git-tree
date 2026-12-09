# 贡献指南 / Contributing

> 先读这一页再动代码。这个插件零构建、体量小，但有三条规则一旦破坏就会**静默**出问题（页面不报错、只是面板消失或渲染错位）。CI 在 Windows + Ubuntu × Node 20/22/24 上跑，本地能过不代表平台无关，注意别写平台特定假设。

## 开发环境 / Setup

- **DSH 桌面版**（插件必须装进一个 profile 才能看到效果）+ **Node ≥ 20**（`package.json` 的 `engines`）。
- 仓库本身**零构建**：没有打包器、没有 TypeScript、没有 `node_modules` 依赖（只有 `devDependencies` 之外的东西都不需要）。`client.js` 被原样拼进页面，`index.js` 被 Node 直接 import。
- 推荐用 link 方式安装（见 [README 的「快速开始」](README.md)），这样改代码即生效：
  - 改 `client.js` → **刷新页面**（`Ctrl+R` / `Cmd+R`）即可看到；
  - 改 `index.js` → 必须**重启 DSH**（Host 模块只在启动时加载）。

## 三条铁律 / Three hard rules

### 1. `client.js` 必须保持经典脚本

它被 DSH 原样注入浏览器执行，不是 ES module，也没有构建步骤：

- 整文件只能有一个 IIFE：`(function () { 'use strict'; … })();`
- **禁止** `import` / `export` / JSX / 顶层 `await`；
- `require` 全文只能出现一次，且只能是 `require('react')`（在 `factory` 里，模块加载时才取）；
- 不能直接用 Node API（`fs` / `path` / `process` 等）——需要文件或进程能力的，属于 Host 半边 `index.js`。

### 2. 改 public API 要同步测试

`client.js` 末尾把纯函数挂到 `window.__DSH_GITTREE_DEBUG__` 上（`buildRelayTree`、`classify`、`GLYPHS`、`getDemoData` 等）。这就是测试出口：`test/logic.mjs` 用 `node:vm` 把 `client.js` 当经典脚本跑起来，从 DEBUG 上取函数做断言。

- 改这些函数的名字或签名 → 同步改 `test/logic.mjs`；
- 加新的可测纯函数 → 一起挂到 DEBUG 上，并在 `test/logic.mjs` 里加用例（当前 7 条：线性会话分类 / 子代理分叉 / 在飞子代理 / catalog 对齐 / 错误分类 / 截断 / 注册存在）。

### 3. 新 UI 文案必须同时进 zh 与 en

所有界面文案集中在 `client.js` 顶部的 `STRINGS` 表（`STRINGS.zh` / `STRINGS.en`），通过 `t(lang, key, vars)` 取用，`{name}` 是插值占位。

- 加一个键 → **两张表都要加**，值语义相同；
- 两张表的键集必须完全相等，测试会递归断言；
- 不要在图里硬编码中文/英文字符串（除 `GLYPHS` 里的图形提示短词这类由 STRINGS 承载的内容）。

## 本地怎么验 / Verify locally

```bash
npm test          # node --check client.js && node --check index.js && node test/logic.mjs && node test/apps-host.mjs
npm run test:logic  # 只跑纯函数测试（最快的反馈回路，~1s）
npm run test:host   # 只跑 Host 路由测试（用假 ctx，不需要重启 DSH）
npm run pii         # 发布前 PII 扫描：git 视角下的文件里不许有本机绝对路径/token/私钥
```

- `test/logic.mjs` 只读 `client.js`，不碰 DSH，改完立刻能跑。
- `test/apps-host.mjs` 用假 `ctx` 把 `index.js` 的四条路由 handler 抓出来直接喂请求，所以**改 Host 也能不重启 DSH 就验证**（真实安装态仍要重启才能跑）。
- 手动验一遍：刷新页面 → 右侧栏有 GitTree 标签 → 有事件时树在长 → 开关 `聚焦`/`总览`/`演示`/`跟随` → 工具条点一个 `url` 条目。改了搜索/导出/语言就顺手把这些也点一遍。

## 提 PR 前自查 / PR checklist

- [ ] `npm test` 全绿（`node --check` + 两套测试）
- [ ] `npm run pii` exit 0（新增文档/示例里不要出现真实盘符路径，参考 [`docs/APPS.md`](docs/APPS.md) 的占位符写法）
- [ ] 手动刷新页面看过一遍：标签在、树在长、没有新的 Console 报错；改了 Host 就重启 DSH 再看一次
- [ ] 行为变化写进 [`CHANGELOG.md`](CHANGELOG.md) 的下一个版本段（`Added / Changed / Fixed`）
- [ ] 新增/更新的界面截图放 `docs/shots/`，文件名与 README 里引用的那 5 个对齐（`hero.png` / `panel-real.png` / `demo.png` / `search.png` / `export.png`）
- [ ] 没有提交 `apps.json`（本机个人配置，被 `.gitignore` 排除）
- [ ] 没有提交 `_verify/`、`out/`、日志或备份文件

## 提交信息 / Commits

用 [Conventional Commits](https://www.conventionalcommits.org/)：`feat / fix / docs / chore / test / ci / perf / refactor`。

```text
feat(client): 并行派发收口成一个扇出节点
fix(client): 空心圆被泳道竖线穿过
docs(apps): 补 projects[] 的 kind 规则
test(host): 覆盖 apps.json 缺失时回退示例
ci: 加 Windows + Ubuntu × Node 20/22/24 矩阵
```

## 代码风格 / Style

**没有 ESLint / Prettier 配置**（仓库刻意保持零依赖），只有 `.editorconfig` 的硬约束：UTF-8、LF、文件末尾一个换行、行尾不留空格、缩进 2 空格。**默认跟随你正在改的那个文件的既有风格**，不要顺手全文件格式化（会淹没真正的 diff）：

| 文件 | 引号 | 分号 |
| --- | --- | --- |
| `client.js` / `test/logic.mjs` | 单引号 | 有 |
| `index.js` / `test/apps-host.mjs` | 单引号 | 无 |
| `scripts/*.mjs` | 双引号 | 有 |

其它约定：

- 一律 `const` / `let`，别用 `var`；能用纯函数就别写类。
- 任何可能失败的边界都兜住：`JSON.parse` 包 `try/catch`、本地存储访问包 `try/catch`、外部数据字段先判类型再读。浏览器端**日志本身也不许抛**。
- 不要在 `client.js` 里加 `console.log` 之外的新日志通道；诊断日志统一用 `[git-tree]` 或 `[git-tree][gt-diag]` 前缀，方便用户按前缀抓。
- 新增需要平台分支的启动逻辑，放 Host 半边并复用 `openPath` / `openUrl` 的既有分支（Windows / macOS / Linux）。

## 目录与职责

见 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)：两个半边为什么这样切、数据怎么流、折叠/分类/并行收口算法、关键不变量。改渲染或折叠算法前请先读第 4、8 节。

## 许可

贡献即同意以 [MIT](LICENSE) 许可发布。
