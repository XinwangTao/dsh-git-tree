/**
 * GitTree「上方工具条」的 Host 半边：
 *  - GET  /git-tree/apps      → 当前允许的工具条条目（**不含可执行命令**，只含展示信息）
 *  - GET  /git-tree/health    → 当前配置来源/条数/错误/加载时版本 + 磁盘版本 + stale（Host 代码变了→要重启）
 *                               + clientStale（浏览器代码变了→刷新页面即可）
 *  - POST /git-tree/launch    → 按 id 启动一个已配置的软件/项目/链接
 *  - GET  /git-tree/icon/<id> → 该条目的自定义图标（apps.json 里 icon 指向的文件）
 *  - GET  /git-tree/sessions  → 本机会话清单（带轻量统计，只读）
 *  - GET  /git-tree/stats?sessionId=<id> → 单个会话的统计（只读）
 *
 * 为什么 Host 端要有一份：浏览器里点一下不能直接拉起本机程序，
 * 必须由 Host 执行；同时「能启动什么」只在磁盘配置里，请求体只送 id，
 * 所以前端无法把任意命令塞进来执行。
 */

import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'

/** Cordis 插件名。 */
export const name = 'git-tree-apps'

/** 需要路由与外层信任栅栏。 */
export const inject = ['webServer', 'connection']

/** 本模块在磁盘上的路径。ESM 的 import.meta.url 是 file URL，fileURLToPath 才是可读路径。
 *  /health 用它算「进程里正在跑的这份代码」与「磁盘上那份代码」是不是同一个字节序列 —— 见 LOADED_HOST_HASH。 */
const SELF_PATH = fileURLToPath(import.meta.url)
const HERE = dirname(SELF_PATH)
const CONFIG_PATH = join(HERE, 'apps.json')
/** 新装的人还没有 apps.json；回退到脱敏示例，至少工具条上有能点的东西和配置说明。 */
const EXAMPLE_PATH = join(HERE, 'apps.example.json')
const PACKAGE_PATH = join(HERE, 'package.json')
const ICON_DIR = join(HERE, 'icons')
// 带尾分隔符的根：字符串前缀比较会把同级的 icons-evil/ 也放进来，
// 必须比到分隔符才算「在目录内」（见 test/apps-host.mjs 的穿越用例）。
const ICON_ROOT = resolve(ICON_DIR) + sep
const ROUTE = '/git-tree'
const MAX_BODY = 16 * 1024

/** 配置缓存（按 路径 + mtime + size 失效：先读到示例、之后新建 apps.json 也必须马上生效）。
 *  为什么加 size：mtime 只有毫秒精度，同一毫秒内两次改写（测试里连写两次配置就是这种情况，
 *  CI 的快盘上真的会撞上）会命中旧缓存，表现为「刚写进去的条目 404」。size 变化能挡住绝大多数。 */
let cached = { path: null, mtime: 0, size: -1, apps: [] }

/** 最近一次解析失败；成功解析后清 null。/apps 与 /health 把它透出去，免得「工具条是空的」没有理由。 */
let lastError = null

/** 读磁盘上 package.json 的 version —— **每次调用都真读**，读不到 / 解析失败 / 不是字符串 → null。
 *  为什么不做模块级常量或 mtime 缓存：模块级常量正是这次要修的 bug（见下 VERSION）；
 *  mtime 只有毫秒精度，同一毫秒内两次改写会命中旧值，而 /health 是诊断接口、不是热路径，
 *  一次 readFileSync + JSON.parse 的开销远小于「用户看到旧版本号却以为已更新」的代价。
 *  所以：不缓存，每次现读。 */
function readRepoVersion() {
  try {
    const pkg = JSON.parse(readFileSync(PACKAGE_PATH, 'utf8'))
    return typeof pkg.version === 'string' ? pkg.version : null
  } catch {
    return null
  }
}

/** 插件**加载时**的版本（/health 的 version 字段就是它）。语义一个字都不改：它回答「这个进程跑的是哪一版」，
 *  只在模块 import 时算一次，之后磁盘怎么更新它都不会变 —— 这正是需要 repoVersion/stale 兜住的那一半。 */
const VERSION = readRepoVersion()

/* ── 代码指纹：判断「需不需要重启」只能看代码，不能看版本号 ────────────────────
 * 为什么不能比版本号：v1.30.0 → v1.31.0 两次升号只改了 client.js（浏览器半边）与文档，
 * index.js 一个字节都没变。旧实现只比 package.json 的 version，于是 /health 喊出
 * stale: true（「更新了，重启 DSH」），用户真去重启，重启完什么也不会变 ——
 * 而新功能刷新页面其实就已经有了。UI 让人做一件没有用的事，这是这版要修的假警报。
 *
 * 做法：import 时把本文件内容算成 sha256 存成常量（进程真正在跑的那份）；
 * /health 每次现读磁盘同一路径再算一次，两边不等 = 磁盘上的 Host 代码确实变了。
 * 代价（本机实测）：index.js 约 87KB，readFileSync + sha256 约 0.2ms；
 * client.js 约 388KB，约 0.4ms。合计每次 /health 约 0.5ms 量级 ——
 * /health 是人工排查用的低频诊断路由，不是热路径，为它加一层缓存与失效逻辑不值当。
 * （对比：/sessions 扫一次盘最坏 8 秒，那才是需要缓存的那个。） */
const CLIENT_PATH = join(HERE, 'client.js')

/** 文件内容的 sha256（十六进制）。读不到 / 不是普通文件 / 算不出来 → null。
 *  null 的语义是「不知道」，调用方必须保守回退，**绝不能**把 null 当成「没变」。 */
function fileHash(path) {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex')
  } catch {
    return null
  }
}

/** 进程加载时两半代码的指纹：Host 半边（本文件，改了要重启）与浏览器半边（client.js，刷新即可）。
 *  只在 import 时算一次；磁盘之后怎么改，这两个常量都不会变 —— 这正是被比较的基准。 */
const LOADED_HOST_HASH = fileHash(SELF_PATH)
const LOADED_CLIENT_HASH = fileHash(CLIENT_PATH)

/**
 * 「磁盘上的代码」与「正在跑的代码」是否不同。
 * @param {string|null} loadedHash import 时算的指纹
 * @param {string|null} diskHash   请求时现读现算的指纹
 * @param {boolean} versionStale   旧口径：两个版本号都拿得到且不相等
 * @returns {boolean}
 *
 * 两侧都有指纹 → 只比指纹（版本号不同不算数：改 README、改 client.js 也会升版本）。
 * 任一侧为 null（文件没了 / 读不到 / 算不出）→ **回退到旧版本号比较**，而不是报 false。
 * 为什么必须回退：false 等于断言「不用重启」，在没有证据时那是另一种撒谎 ——
 * 旧代码那句注释写的「不知道就别喊」在判断方向上是反的：宁可误报一次重启动，
 * 也不要让用户以为「已经是最新代码」而白白错过真正的修复。版本号比较至少还有证据。
 */
export function staleFromHashes(loadedHash, diskHash, versionStale) {
  if (typeof loadedHash !== 'string' || typeof diskHash !== 'string') return versionStale === true
  return loadedHash !== diskHash
}

const KINDS = new Set(['url', 'exe', 'dir', 'shell', 'file'])

/**
 * 规范化 `projects[]`（项目级条目）：一条软件可以挂多个具体工程/模型/文件。
 * 只接受「绝对路径或 http(s)」，且 id 必须唯一 —— 浏览器只能送 id，送不了路径。
 */
function readProjects(item) {
  const list = Array.isArray(item.projects) ? item.projects : []
  const seen = new Set()
  const out = []
  for (const p of list) {
    if (!p || typeof p !== 'object') continue
    const pid = typeof p.id === 'string' ? p.id.trim() : ''
    const path = typeof p.path === 'string' ? p.path.trim() : ''
    if (!pid || !path || seen.has(pid)) continue
    const kind = typeof p.kind === 'string' && KINDS.has(p.kind) ? p.kind : ''
    if (kind !== 'url' && !isAbsolute(path)) continue
    seen.add(pid)
    out.push({
      id: pid,
      label: typeof p.label === 'string' && p.label ? p.label : pid,
      path,
      kind,
      args: Array.isArray(p.args) ? p.args.filter(a => typeof a === 'string') : [],
      note: typeof p.note === 'string' ? p.note : '',
    })
  }
  return out
}

/** 决定这次读哪个文件：用户配置优先，其次脱敏示例，都没有就是空工具条。 */
export function resolveAppsFile() {
  if (existsSync(CONFIG_PATH)) return { path: CONFIG_PATH, source: 'user' }
  if (existsSync(EXAMPLE_PATH)) return { path: EXAMPLE_PATH, source: 'example' }
  return { path: null, source: 'none' }
}

/**
 * 读一个配置文件并规范化；坏条目直接跳过，不让一条写错拖垮整条工具条。
 * JSON 坏掉或顶层结构不对时记 lastError 并返回空数组：这里抛出去会让整个插件加载失败。
 */
function readAppsFrom(path) {
  let raw
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    lastError = { path, message: error instanceof Error ? error.message : String(error) }
    return []
  }
  const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.apps) ? raw.apps : null)
  if (!list) {
    lastError = { path, message: '顶层必须是数组或 { "apps": [...] }' }
    return []
  }
  lastError = null
  const seen = new Set()
  const apps = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    if (!id || seen.has(id)) continue
    const kind = typeof item.kind === 'string' && KINDS.has(item.kind) ? item.kind : 'exe'
    const target = typeof item.target === 'string' ? item.target.trim() : ''
    if (!target) continue
    seen.add(id)
    apps.push({
      id,
      label: typeof item.label === 'string' && item.label ? item.label : id,
      color: typeof item.color === 'string' ? item.color : '#3B82F6',
      glyph: typeof item.glyph === 'string' ? item.glyph : '',
      icon: typeof item.icon === 'string' && item.icon ? item.icon : '',
      kind,
      target,
      args: Array.isArray(item.args) ? item.args.filter(a => typeof a === 'string') : [],
      cwd: typeof item.cwd === 'string' ? item.cwd : '',
      projects: readProjects(item),
      // 给前端看的说明，方便别人照着配
      note: typeof item.note === 'string' ? item.note : '',
    })
  }
  return apps
}

/** 读取当前生效的工具条配置（用户配置缺失时自动回退到示例）。 */
function readApps() {
  const resolved = resolveAppsFile()
  if (!resolved.path) {
    cached = { path: null, mtime: 0, size: -1, apps: [] }
    lastError = null
    return cached.apps
  }
  let stat
  try {
    stat = statSync(resolved.path)
  } catch {
    cached = { path: resolved.path, mtime: 0, size: -1, apps: [] }
    lastError = { path: resolved.path, message: '配置文件读取失败' }
    return cached.apps
  }
  // path 必须一起比：否则先读到示例、之后才建 apps.json 时会一直拿到示例的缓存
  if (cached.path === resolved.path && stat.mtimeMs === cached.mtime && stat.size === cached.size) {
    return cached.apps
  }
  const apps = readAppsFrom(resolved.path)
  cached = { path: resolved.path, mtime: stat.mtimeMs, size: stat.size, apps }
  return apps
}

/** 一次拿齐路由要用的三样东西，保证 source/error 与 apps 来自同一次解析。 */
function appsSnapshot() {
  const apps = readApps()
  // cached.path 就是这次真正读到的文件，比再问一次磁盘更可靠
  const source = cached.path === CONFIG_PATH ? 'user' : (cached.path === EXAMPLE_PATH ? 'example' : 'none')
  return { apps, source, error: lastError ? lastError.message : null }
}

/** 只把展示字段发给浏览器（命令与项目绝对路径永远不出 Host）。 */
function publicApp(app) {
  return {
    id: app.id,
    label: app.label,
    color: app.color,
    glyph: app.glyph,
    hasIcon: app.icon !== '',
    kind: app.kind,
    note: app.note,
    // 项目菜单只用得到 id/label；path 留在 Host，启动时按 id 解析
    projects: (app.projects || []).map(p => ({ id: p.id, label: p.label, hasPath: true })),
    projectCount: (app.projects || []).length,
  }
}

function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

function methodNotAllowed(res, allow) {
  res.statusCode = 405
  res.setHeader('allow', allow)
  res.end()
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.byteLength
    if (size > MAX_BODY) {
      req.resume()
      return null
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size).toString('utf8')
}

/** Windows 上「用默认程序打开某个 URL/文件/目录」最省事的写法，且不经过 shell 拼接。 */
function launchDetached(command, args, options) {
  /* 测试/CI 用 GITTREE_NO_OPEN=1 关掉真实拉起。
   * 为什么必须有这个开关：单测会调 POST /git-tree/launch 覆盖 dir 类型，那里会真的执行
   * explorer.exe 打开临时目录；测试跑完把临时目录删掉，桌面上就留下一个
   * 「位置不可用 …\test\.tmp-host-fixture 不可用」的系统对话框（真的发生过）。
   * 生产环境不设这个变量，行为完全不变。 */
  if (process.env.GITTREE_NO_OPEN === '1') return
  const child = spawn(command, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
    ...options,
  })
  child.on('error', () => { /* 启动失败由结果轮询/下一次点击体现，不在日志里刷屏 */ })
  child.unref()
}

/** 打开一个路径/链接（默认程序）。dir 用资源管理器。 */
function openPath(path) {
  if (process.platform === 'win32') launchDetached('explorer.exe', [path], {})
  else if (process.platform === 'darwin') launchDetached('open', [path], {})
  else launchDetached('xdg-open', [path], {})
}

function openUrl(url) {
  if (!/^https?:\/\//i.test(url)) return false
  if (process.platform === 'win32') launchDetached('cmd', ['/c', 'start', '', url], {})
  else if (process.platform === 'darwin') launchDetached('open', [url], {})
  else launchDetached('xdg-open', [url], {})
  return true
}

/* ── 启动参数的安全边界（2026-12-13）──────────────────────────────────────────
 * 请求体里唯一进执行链的字段是 cwd：它被代进 target / args 的 `{cwd}` 占位符。
 * exe 型走 spawn 的 argv（不经 shell，安全），但 shell 型把整行交给 `cmd /c`
 * （POSIX 上是 `/bin/sh -c`），于是 cwd 里的 `&` 就成了命令分隔符。
 * 改前实测（在本机真跑）：
 *   cwd = "D:\tmp\lp275\victim & mkdir pwned" → 那条 mkdir 真的被执行了（目录真出现）。
 * 修法：**拒绝**含 shell 元字符的 cwd（400 bad-cwd），而不是事后转义 ——
 *   ① 转义得按目标 shell 的语法做，cmd 与 sh 规则不同，还会随 /v:on 之类开关变化；
 *   ② 给 cwd 补引号会改变现有 target 的语义（用户的配置就是 `foo {cwd}` 这种裸拼接）；
 *   ③ 拒绝只有一处判断，审计得动。
 * 字符集取「两个平台的并集」，宁严不宽：
 *   & | < > ^ %"  —— cmd 的命令分隔/重定向/转义/环境变量展开；
 *   ; $ `         —— sh 的命令分隔与命令替换；
 *   控制字符      —— 换行能在 cmd 里直接开下一条命令。
 * 刻意**不拦** ( ) ! ' 空格 与非 ASCII：`Program Files (x86)` 这种真实路径必须有括号；
 * `!` 只在 cmd /v:on 下展开（这里是普通 cmd /c）；单个引号拼不出新命令，而带撇号的
 * 目录名（John's stuff）并不罕见。apps.json 里的 cwd/target 不受此限 —— 那是用户
 * 自己的配置，本来就能写任意 shell 命令，信任边界不在这里。 */
const SHELL_META_RE = /[&|<>^%";$`\u0000-\u001f]/

/** exe 型 target 的解析：
 *  - 绝对路径：不存在 → null（调用方报 400 missing-exe）；
 *  - 不含分隔符（node / code / notepad）：先探测它在不在 PATH 上（isOnPath），
 *    在 → 原样交给 spawn（行为不变），不在 → null（调用方报 400 missing-exe）；
 *  - 相对但含分隔符（./x.exe、..\..\system32\calc.exe）：先按「真正会用的 cwd」解析成
 *    绝对路径再查存在性。改前这里完全放行：相对路径由**进程 CWD**决定，等于既能挑到
 *    意外目录里的 exe，失败时又只是一次静默的 spawn error（响应照样 200 ok）。 */
/* ── 裸 PATH 名的存在性探测（2026-12-13）──────────────────────────────────────
 * 缺陷：target 是不含分隔符的裸名（notepad / code / node）时 resolveExeTarget 原样放行，
 * 完全不管它在不在 PATH 上。于是 apps.json 里名字写错一个字，spawn 的 ENOENT 被
 * launchDetached 的 child.on('error') 吞掉，路由照样回 200 { ok: true } —— 客户端显示
 * 「已启动」，实际什么都没发生。这是最糟的一类失败：用户看到成功，然后疑惑为什么没反应。
 * 绝对路径与含分隔符的相对路径本来就有 existsSync 兜底（→ 400 missing-exe），只有裸名漏了。
 *
 * 探测方式：spawnSync + 系统自带的查询器 —— Windows 用 where.exe，POSIX 用 shell 内建的
 * command -v（内建不依赖外部文件，所以必须 shell: true；which 在精简镜像里可能没有）。
 * 代价是**同步阻塞**：每次都要新建一个进程把 PATH 扫一遍。本机（DSH 沙箱内、PATH 106 条）
 * 实测稳态 160~190ms/次 —— 其中约 150ms 是这台机器「建一个进程」的固定开销（同一时刻裸
 * cmd /c exit 146ms、node -e 0 89ms），where 自身扫 106 条 PATH 只占 20~25ms；
 * command -v 是 shell 内建，POSIX 上只有一次 fork/exec，比这更快。
 * 这只发生在用户点「启动」的那一下（不在渲染 / 轮询路径上），可以接受。
 * 刻意**不缓存**结果：PATH 在进程运行期可以被改（装完软件刷新环境变量），
 * 缓存一个 true 就会伪造出「启动成功」——
 * 那正是本次要消灭的那类谎。
 *
 * 下面两种情况一律按「不在 PATH 上」处理（保守方向：宁可 400 说找不到，也不谎报成功）：
 *   · 查询器本身不存在 / 抛错（极老的 Windows、精简镜像）—— try/catch 兜住；
 *   · 名字里带 shell 元字符 —— 那种名字不可能真的通过 PATH 命中，却会被 sh -c 当成
 *     命令拼接解释，所以不交给 shell。
 * 注意 GITTREE_NO_OPEN 只拦 launchDetached 里**真的拉起**，探测发生在它之前，
 * 所以单测环境（GITTREE_NO_OPEN=1）照样能测出 missing-exe。
 */
const PATH_NAME_RE = /^[A-Za-z0-9._+-]+$/

function isOnPath(name) {
  if (!PATH_NAME_RE.test(name)) return false
  try {
    const result = process.platform === 'win32'
      ? spawnSync('where', [name], { stdio: 'ignore', windowsHide: true, timeout: 3000 })
      : spawnSync('command', ['-v', name], { stdio: 'ignore', shell: true, timeout: 3000 })
    return result.status === 0
  } catch {
    return false
  }
}

function resolveExeTarget(target, base) {
  if (!target) return null
  if (isAbsolute(target)) return existsSync(target) ? target : null
  if (!/[\\/]/.test(target)) return isOnPath(target) ? target : null
  const abs = resolve(base || process.cwd(), target)
  return existsSync(abs) ? abs : null
}

/**
 * 执行一个条目。target 里的 `{cwd}` 用调用方给的当前工作目录替换，
 * 且替换后必须仍是绝对路径（避免被拼成任意命令）。
 *
 * 给了 project（项目级条目）时：exe 类把项目路径作为第一个参数传进去
 * （SolidWorks / 立创EDA 都是「exe <文件>」这种用法），其余类直接打开项目路径。
 * @returns {{ ok: true, launched: object } | { ok: false, code: string, message: string }}
 */
function runApp(app, context, payload) {
  const cwdInput = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : ''
  /* 先拒绝，再谈「存不存在」：含元字符的 cwd 就算真的落在磁盘上也不能进执行链。
   * 顺序是有意的 —— 若放到 existsSync 之后，攻击者只要先建出那个目录就能绕过。 */
  if (cwdInput && SHELL_META_RE.test(cwdInput)) {
    return { ok: false, code: 'bad-cwd', message: 'cwd 里不能有命令行元字符（& | < > ^ % " ; $ `）' }
  }
  const cwd = cwdInput && isAbsolute(cwdInput) && existsSync(cwdInput) ? resolve(cwdInput) : ''

  // ── 项目级：先在磁盘配置里按 id 解析（浏览器送不了路径） ──
  const projectId = typeof payload.projectId === 'string' ? payload.projectId.trim() : ''
  let project = null
  if (projectId) {
    project = (app.projects || []).find(p => p.id === projectId) || null
    if (!project) return { ok: false, code: 'unknown-project', message: `「${app.label}」下没有项目 ${projectId}` }
    const pkind = project.kind || app.kind
    if (pkind === 'url') {
      if (!openUrl(project.path)) return { ok: false, code: 'bad-target', message: 'url 必须是 http(s) 开头' }
      return { ok: true, launched: { app: app.label, project: project.label, path: project.path } }
    }
    if (!existsSync(project.path)) {
      return { ok: false, code: 'missing-project', message: `项目文件不存在：${project.path}` }
    }
    if (app.kind === 'exe') {
      const exe = resolveExeTarget(app.target.replace(/\{cwd\}/g, cwd), app.cwd || cwd)
      if (!exe) {
        return { ok: false, code: 'missing-exe', message: `找不到可执行文件：${app.target.replace(/\{cwd\}/g, cwd)}` }
      }
      const extra = project.args.concat(app.args).map(a => a.replace(/\{cwd\}/g, cwd))
      launchDetached(exe, [project.path, ...extra], { cwd: app.cwd || cwd || undefined })
      return { ok: true, launched: { app: app.label, project: project.label, path: project.path } }
    }
    // dir/file/shell：直接打开项目路径（shell 类不支持项目，按打开文件处理）
    openPath(project.path)
    return { ok: true, launched: { app: app.label, project: project.label, path: project.path } }
  }

  let target = app.target.replace(/\{cwd\}/g, cwd)
  if (app.kind !== 'url' && app.kind !== 'shell' && target.includes('\uFFFD')) {
    return { ok: false, code: 'bad-config', message: '无法解析的路径' }
  }

  if (app.kind === 'url') {
    // 只允许 http/https，避免把 file: / javascript: 送进系统打开器
    if (!openUrl(target)) return { ok: false, code: 'bad-target', message: 'url 必须是 http(s) 开头' }
    return { ok: true, launched: { app: app.label, path: target } }
  }

  if (app.kind === 'dir' || app.kind === 'file') {
    if (!isAbsolute(target)) return { ok: false, code: 'bad-target', message: '路径必须是绝对路径' }
    const path = app.kind === 'file' ? target : (existsSync(target) ? target : cwd)
    if (!path) return { ok: false, code: 'bad-target', message: '没有可打开的路径' }
    openPath(path)
    return { ok: true, launched: { app: app.label, path } }
  }

  if (app.kind === 'shell') {
    // 明确标记为 shell 的条目才走命令行（给 exe + 参数不好写的老软件用）
    if (process.platform === 'win32') {
      launchDetached('cmd', ['/c', target], { cwd: app.cwd || cwd || undefined })
    } else {
      launchDetached('/bin/sh', ['-c', target], { cwd: app.cwd || cwd || undefined })
    }
    return { ok: true, launched: { app: app.label, path: target } }
  }

  /* exe：target 是可执行文件绝对路径或 PATH 名，参数逐个传（永不拼 shell 串）。
   * 相对路径里带分隔符的那种不能放行 —— 它由**进程 CWD** 解析，见 resolveExeTarget。 */
  const exe = resolveExeTarget(target, app.cwd || cwd)
  if (!exe) {
    return { ok: false, code: 'missing-exe', message: `找不到可执行文件：${target}` }
  }
  const args = app.args.map(a => a.replace(/\{cwd\}/g, cwd))
  if (cwd && !app.args.length) args.push(cwd)
  launchDetached(exe, args, {
    cwd: app.cwd || cwd || undefined,
  })
  return { ok: true, launched: { app: app.label, path: cwd || target } }
}

// ── 会话清单 / 单会话统计（只读；这类信息只有 Host 半边拿得到） ─────────────────
// 落盘格式：<root>/<项目 hash>/<sessionId>/session*.jsonl.zstd，且每次 append 各成一帧。
// Node 的 createZstdDecompress 与 zstdDecompressSync 都只吃第一帧（30MB 的文件只出 248 字节），
// 所以这里按 zstd 魔数切帧、逐帧解压。实测 30MB / 17111 帧 / 30688 条记录约 0.85 秒。
/* ── 2026-12-13 实测：这一段 CPU **为什么不再优化**（结论先写，免得下次重做） ─────────
 * 起点是「zstd + JSON.parse 占 94%」的排除法结论，这里补上可复现的绝对分解。
 * 样本：真实盘 mtime 最新的 200 个会话 / 233MB 压缩 / 85521 帧（428 帧/文件）/ 767MB 文本 /
 *       183029 行（其中 90682 行命中 64 字符前缀闸门）。同机同数据 5 次，/sessions 中位数 5732ms：
 *   解压 2332~2506ms (44%)、toString('utf8') 885ms (16%)、JSON.parse 1395~1412ms (24%)、
 *   split('\n') 285ms (5%)、帧切分 indexOf 36ms (0.6%)、readFile 114ms (2%)。
 * 两个候选方案的**收益上限**都远低于 10%，所以刻意不做（先测再决定，不是懒）：
 *   ① 「一行只 parse 一次」：闸门是 64 字符前缀上的 8 个 includes，实测同时命中 2 个分支的行
 *      2339 条 / 90682 条（2.6%），多出来的就是 2339 次 parse ≈ 35ms = 总量的 **0.6%**。
 *      —— 值得记住的是它**几乎不重复**：绝大多数行只命中一个分支。改成「解析一次按 type
 *      分派」顶多拿回这 35ms，却要把 8 个分支重写成一张分派表（可读性换 0.6%）。
 *   ② 「单帧文件跳过魔数扫描」：前提**不成立** —— 85521 帧分在 200 个文件上，
 *      **单帧文件 0 个**（每次 append 各成一帧，所以几乎不可能出现单帧）。扫描本身也只有 36ms。
 * 顺着这两条把别的路也量过了，一并否掉，别再试：
 *   · worker_threads 真并行（此前测的「并发无效」是同一个线程上的 async 并发，两者不是一回事）：
 *     同数据 1 线程 5454ms / 2 线程 3840ms / 4 线程 4007ms / 8 线程 5827ms（16 逻辑核）
 *     —— 最好也只有 30%，再加线程就被读盘与内存带宽吃掉，还换来跨线程生命周期与错误语义全改。
 *   · 按字节切行、只解命中行（能省掉 31% 字节的 toString 与整份 split）：上限约 600ms (10%)，
 *     扣掉新增的字节扫描与逐行解码只剩 6~8%，却要重写「非空行 / trim」的口径 —— 本文件最怕
 *     的就是「口径悄悄变了」，不值。
 * 要更快只剩两条路，它们都**不在**这里：降低窗口里单个会话的测量成本（例如把解压结果落盘
 * 缓存），或者改变 /sessions 的统计契约。别在 parse / decompress 上再抠了。 */
const SESSIONS_CACHE_MS = 30 * 1000                 // 结果缓存 30 秒（键是 root）
/* 扫盘窗口 / 返回上限 / 解压预算的**默认值**。两个环境变量可以把它们抬高（不设时逐字不变，
 * 读数见下面的 sessionsLimit / sessionsMaxLimit / sessionsBudgetMs）：
 *   GITTREE_SESSIONS_LIMIT      扫盘窗口 + /sessions 返回行数上限（正整数；缺省 / 非法 → 200）
 *   GITTREE_SESSIONS_BUDGET_MS  解压总预算毫秒（正整数；缺省 / 非法 → 8000）
 * 为什么要能抬高：「与已发布键的 |rho| > 0.8 即共线」这条判据取决于**数了谁** —— 连续两版
 * 各在一个方向上出过假阴性（v1.102 某指标全量 0.724 通过 / 窗口 0.839 翻脸；v1.103 stepP90Ms
 * 窗口 0.6726 通过 / 全量 0.8066 翻脸）。双口径审计（scripts/audit-sort-keys.mjs --lens both）
 * 必须能真的扫一遍全量盘，而这里三个夹子里的 200 / 8s 会把它退化成同一个残缺窗口 ——
 * 只抬 limit 不抬预算，审计者实测过，没用。生产路径不设这两个变量，/sessions 一个字都不改。 */
const SESSIONS_LIMIT = 200                          // 扫盘最多给 200 个会话做统计（解压预算有限）
const SESSIONS_DEFAULT_LIMIT = 200                  // /sessions 默认返回条数（与扫盘上限同量级）
/* /sessions 返回上限的默认值：与 SESSIONS_LIMIT 一致 —— 只有前 SESSIONS_LIMIT 个会话会被统计
 * （解压预算有限），再往后返回的行统计字段全是 null，既渲染不动也没有信息量。limit 超过它按它处理，
 * 不报错。实际生效值是 sessionsMaxLimit()：抬了扫盘窗口就一起抬，缺省时仍是这里的 200。 */
const SESSIONS_MAX_LIMIT = 200
/* offset 上限：只是防 Math.floor(1e15) 这种荒谬值把 slice 参数撑爆，
 * 不是「最多能翻到这里」。真实边界是 picked.length，超出就返回空数组（不报错）。 */
const SESSIONS_MAX_OFFSET = 100000
/** /sessions 认的排序键。burn 是默认：它就是「哪个会话烧得最凶」的直接答案。
 *  pressure 补的是 burn 的盲区：burn 的 0.5·records 权重偏向「最长」，
 *  而 pressure 是「单位工作量里谁最吃力」（每千条记录的压缩次数）。
 *  toolEvenness 补的是另一侧：pressure 看压缩，它看**工具用得平不平**（越小越偏科）。
 *  callDensityTrend 与上面几个都不同：它们全是**水平量**（总共多少次、多长），它是**方向量**
 *  （会话内部在加速还是减速）。两个会话可以 toolCalls / records 完全相同，一个在加速一个在减速。
 *  eventsPerCall 补的是「工具调用之间的空隙有多大」：同样是 100 次调用，有的会话中间发生了
 *  300 件事（大量思考 / 消息 / 派发），有的只发生了 110 件（几乎全是工具调用）。
 *  tokenInputPerEvent 补的是**另一个轴**：同样是 1000 个事件，有的每个事件只花 300 输入 token
 *  （消息都很短），有的花 3000（每次都在读一大坨上下文）。它问的是「同一件事花了多少上下文」，
 *  实测与本仓库已发布指标的最大 |ρ| 只有 0.0193（与 eventsPerCall 几乎完全正交）。
 *  outputInputRatio 又问**另一个问题**：这个会话到底是在读还是在写 —— 输入与输出之比。
 *  它与 tokenInputPerEvent 实测 ρ = −0.513（同为 token 口径，方向相关但不重合）：
 *  一个会话可以「每件事都吃很多上下文」（tokenInputPerEvent 高）同时又「几乎只读不写」（比值低）。
 *  userMessageShare 问的是**谁在推这个会话**：用户消息数 ÷ 事件总数。
 *  比例高 = 频繁对话、短来回；比例低 = agent 长时间自主执行。**比例低不代表坏**
 *  （长时间自主执行可能正是效率高的表现），所以名字只描述占比，
 *  绝不用「自主性 / 依赖度 / 人机协作度」这类评价词。
 *  与已发布指标实测最大 |ρ| 只有 0.2523（vs outputInputRatio），是又一个新轴。
 *  callGapCv 补的是**离散量**这一轴（callDensityTrend 是方向量，它问「整体波动有多大」）：
 *  同样是「后半程更密」，一个会话机械地每 N 条调一次（CV 接近 0），一个忽而连发忽而长歇
 *  （CV 大）。实测与 callDensityTrend 的 ρ 只有 0.3153，两者不重合。
 *  **波动大不代表坏**（先想很久再连着做，是正常的阵发式工作方式），所以名字只描述离散度。 */
/* callsPerTurn 插在 callGapCv **之前**（不是追加到末尾）：末尾那一格是 373 号用例的
 * 现场锚点（缺陷里用户选的正是「列表最后一个键」= callGapCv），追加会把那个历史锚点挪走。
 * 键的顺序不影响排序语义，只影响下拉框里的位置。
 * llmRetries（v1.80.0）同样插在 callGapCv 之前，理由与 callsPerTurn 相同：
 * 373 号用例断言「列表最后一个键是 callGapCv」，追加到末尾会把那个历史锚点挪走。
 * jobDurationMs（v1.81.0，第 17 个键）照样插在 callGapCv 之前，理由不变。
 * toolFailRatio（v1.82.0，第 18 个键）按语义相关性插在 llmRetries 之后、jobDurationMs 之前：
 *  它和 llmRetries 回答的是同一个问题的两半（「模型重试了几次」与「工具失败了几次」），
 *  都属于「这个会话顺不顺」，所以排在「后台任务跑了多久」这种纯体量量之前。
 *  仍然不在末尾，callGapCv 继续守着 373 号用例的「列表最后一个键」锚点。
 * 为什么它不与 toolCalls 冗余：**失败率是比值，失败计数是总量** —— 一个 4 次调用 2 次失败的
 *  会话（0.5）与一个 400 次调用 2 次失败的会话（0.005）都叫「2 次失败」，但一个是坏了、
 *  一个只是量大。实测失败率有 48 种取值（失败计数只有 7 档），max|rho| = 0.5405（vs compactions）。
 * **失败率高不代表坏**（有的工具天生爱报错，例如探测式调用），所以名字只描述比率。 */
/* resultCharsPerCall（第 19 个键，本版接进排序）插在 eventsPerCall 之后、tokenInputPerEvent 之前：
 *  它与 eventsPerCall **共用同一个分母**（工具调用条数）—— 一个问「每次调用之间夹了几件事」，
 *  一个问「每次调用拿回多少字」，都是「一次调用」这个单位的载荷。tokenInputPerEvent 换成了
 *  「每个事件」的分母，所以排在它们之后，口径不会被打断。
 * stepMedianMs（第 20 个键）插在 jobDurationMs 之后、callGapCv 之前：两者都是**墙钟耗时**
 *  （后台任务总时长 / 一个推理步骤的典型时长），相邻放便于对照「时间花在哪」。
 *  仍然不在末尾：callGapCv 继续守着 373 号用例的「列表最后一个键」锚点。
 * **两个键都远低于 0.8 的共线线**（实测对原 18 键 max|rho| 0.4922 / 0.4420、193 / 199 个不同取值），
 *  是新的独立轴，不是既有键换个说法。排序值由 sortValue 的通用数字分支给出（0 是有效观测，
 *  只有 null 交给末尾规则），不需要新的显式分支。 */
/* 本版 20 → 22 键：v1.84.0 算出来的 4 个维度**先过双口径复核，再过接线这一关**。
 *  复核命令是 `node scripts/audit-sort-keys.mjs --lens both --skip-overlap`
 *  （window = 生产窗口 200 个会话、full = 全量 1364 个会话，任一 |rho| > 0.8 即否决），
 *  四个候选实测的 max|rho|（window / full，同一张 24 键候选表上跑的）是：
 *    argsCharsPerCall    0.7384 / 0.6637  → 通过（当时最高的是 outputTokensPerMsg，它没进表）
 *    streamElsPerMsg     0.3952 / 0.4686  → 通过（最高的是 callGapCv）
 *    asstCharsPerMsg     0.9173 / 0.8950  → **驳回**（与 outputTokensPerMsg 共线，两个口径都超线）
 *    outputTokensPerMsg  0.9173 / 0.8950  → **驳回**（就是上面那一对里的另一个）
 *  撤回那两个之后，22 键重跑一次（接线前再确认一次）：argsCharsPerCall 0.5701 / 0.4360
 *  （最高相关变成 stepMedianMs）、streamElsPerMsg 0.3838 / 0.4688（仍是 callGapCv），都判 ok。
 *  被驳回的那两个**不是「不重要」**，而是「和彼此说的是同一件事」：一条消息的字数与其 output
 *  token 数在 200 个真实会话上同序到 |rho| 0.92 —— 收两个键等于给下拉框多一行、多一种看起来
 *  能排其实是同一份列表的选项。留它们在 /sessions 响应里（字段照发），只是不进排序键。
 * argsCharsPerCall（第 17 个位置）插在 callDensityTrend 之后、eventsPerCall 之前：
 *  它、eventsPerCall、resultCharsPerCall **共用同一个分母**（工具调用条数）—— 「带进去多少字」
 *  「中间夹了几件事」「拿回多少字」是同一个单位的三个面，紧挨着排；tokenInputPerEvent 换成
 *  「每个事件」的分母，所以留在它们之后（447 号用例还钉着「resultCharsPerCall 紧邻
 *  tokenInputPerEvent」这条口径不被打断的锚点）。
 * streamElsPerMsg（第 16 个位置）插在 userMessageShare 之后、callsPerTurn 之前：它和 callsPerTurn
 *  都是**按单位计的条数**（每条助手消息几个流式元素 / 每回合几次工具调用），排在「比值类」
 *  （outputInputRatio / userMessageShare）之后，不与比值混在一起。
 *  仍然不在末尾：callGapCv 继续守着 373 号用例的「列表最后一个键」锚点。
 * **两个新键都远低于 0.8 的共线线**（22 键重跑：0.5701 / 0.4688，取两个口径里大的那个），是新的独立轴。
 *  排序值同样由 sortValue 的通用数字分支给出（0 是有效观测，只有 null 交给末尾规则），
 *  不需要新的显式分支。 */
/* 本版 22 → 24 键：**最后两个候选**（toolLatencyMedianMs / reasoningShare）在同一套双口径下判定。
 *  复核命令仍是 `node scripts/audit-sort-keys.mjs --lens both --skip-overlap`
 *  （window = 生产窗口 200 个会话 / full = 全量 1367 个会话，任一 |rho| > 0.8 即否决）。
 *  24 键实测的 max|rho|（window / full）：
 *    toolLatencyMedianMs  0.7305 / 0.5984  → 通过（窗口口径最高那对是 toolEvenness，只有 44 对）
 *    reasoningShare       0.3527 / 0.3834  → 通过（最高的是 toolLatencyMedianMs）
 *  ⚠️ **toolLatencyMedianMs 距 0.8 的共线线只有 6.95pp**（0.7305 → 0.8），而且窗口口径上
 *  那个 0.7305 是在 **44 对**样本上算的（toolEvenness 覆盖率只有 22%，大部分会话没有它的值）。
 *  小样本的秩相关本来就容易逼近 ±1，随语料增长它可能越线 —— 那时应当按「共线」撤掉它，
 *  而不是把阈值调高。全量口径 0.5984（1332 对）才是有统计意义的那一个。
 *  toolLatencyMedianMs（第 23 个位置）插在 stepMedianMs 之后、callGapCv 之前：三者都是**墙钟耗时**
 *  （后台任务总时长 / 一个推理步骤 / 一次工具调用这一跳），相邻放便于对照「时间花在哪一层」。
 *  仍然不在末尾：callGapCv 继续守着 373 号用例的「列表最后一个键」锚点。
 *  reasoningShare（第 17 个位置）插在 streamElsPerMsg 之后、callsPerTurn 之前：它和 streamElsPerMsg
 *  **共用同一个分母**（assistant/message 条数）—— 一个问「一条消息被切成几块」、
 *  一个问「多少条消息真的带推理正文」，是同一个单位的两个面，紧挨着排。
 *  两者的口径选择都写在各自的纯函数注释里（toolLatencyMedianMsOf / reasoningShareOf）：
 *  **reasoning 占比取「非空文本」而不是「有块」** —— 后者在 1366 个会话上有 43.3% 正好等于 1.0
 *  （114911 个 reasoning 块里 41221 个是空串占位），那是开关不是指标。
 *  排序值同样由 sortValue 的通用数字分支给出（0 是有效观测，只有 null 交给末尾规则）。 */
/* 本版 24 → 25 键：**流式延迟族**（同一份 dt 原料的三个切面，最多只取一个）。
 *  复核命令仍是 `node scripts/audit-sort-keys.mjs --lens both --skip-overlap`
 *  （window = 生产窗口 200 个会话 / full = 全量 1370 个会话，任一 |rho| > 0.8 即否决）。
 *  27 键候选表（既有 24 键 + 三个候选，三个一起进表才看得见它们互相的关系）实测的
 *  max|rho|（window / full，括号里是最高相关那对）：
 *    streamP90Ms     0.2434 / 0.4535  → **通过并接线**（jobDurationMs / llmRetries）
 *    streamMaxMs     0.4345 / 0.6762  → 不进排序键（stepMedianMs）—— 与 P90 同一条轴的另一端
 *    ttftMedianMs    0.3046 / 0.3791  → 不进排序键（streamMaxMs）—— 见下，它已从代码里移除
 *  ⚠️ window 口径的数字会随 8 秒解压预算抖动（同一张表两次跑，streamP90Ms 是 0.2434 / 0.2632，
 *  两次分别扫了 199 / 193 个会话）；全量口径稳定（0.4535 / 0.4534，1340 对）。
 *  所以判据看「两个口径里大的那个」，具体数字取**同一次跑**的那一列，不要把两次的数字混着引。
 *  ⚠️ **三个同源**（全部来自 data.stream[].dt 与 time0，见流式延迟族的注释），
 *  互相之间的 rho 是 -0.43（P90 ~ 最大值，负相关）、0.31 / -0.38 —— 都没到 0.8，
 *  但这不代表可以收两个：它们量的是同一件事（流式增量到得多快），多收一个等于给下拉框
 *  多一行「看起来能排、其实同一份列表」的选项。**只取 |rho| 最低且分布没退化的那个**：
 *  ttftMedianMs 的 rho 更低，但它的众数占比 80.0%（全量；窗口口径 46.2%）、只有 25~66 种取值，
 *  且 dt[0] 根本不是「请求发出 → 第一个 token」（time0 与第 0 段内容同一时刻到达）——
 *  一个名字骗人、分布又接近恒定值的键不能进下拉框。所以它连 /sessions 字段都不保留。
 *  streamMaxMs 保留在 /sessions 响应里（字段照发，与 asstCharsPerMsg 的处理一致）：
 *  它量的是「最坏一次停顿」这个 P90 看不见的事实，但不进排序键 —— 与 stepMedianMs 的
 *  0.6762 距 0.8 只剩 12.38pp，随语料增长越线的风险比 P90 大得多。
 *  streamP90Ms（第 24 个位置）插在 toolLatencyMedianMs 之后、callGapCv 之前：与
 *  jobDurationMs / stepMedianMs / toolLatencyMedianMs 同属**墙钟耗时**一族，相邻放便于对照
 *  「时间花在哪一层」（后台任务 / 一个推理步骤 / 一次工具调用 / 流式增量的典型尾部）。
 *  仍然不在末尾：callGapCv 继续守着 373 号用例的「列表最后一个键」锚点。
 *  排序值由 sortValue 的通用数字分支给出（0 是有效观测 —— 实测 72.9% 的 dt 值就是 0，
 *  只有 null 交给末尾规则），不需要新的显式分支。 */
/* 本版 25 → 26 键：**最后两个候选**（readLinesMed / shellFailRate）走同一套双口径判定。
 *  复核命令仍是 `node scripts/audit-sort-keys.mjs --lens both --skip-overlap`
 *  （window = 生产窗口 200 个会话 / full = 全量 1373 个会话，任一 |rho| > 0.8 即否决）。
 *  实测 27 键候选表（同一次跑）的 max|rho|（window / full，括号里是最高相关那对）：
 *    readLinesMed   0.4349 / 0.2754  → **通过并接线**（两个口径最高都是 userMessageShare）
 *    shellFailRate  0.4330 / 0.2395  → 共线没超标，但**只进响应、不进排序键**（理由见下）
 *  readLinesMed（第 13 个位置）插在 resultCharsPerCall 之后、tokenInputPerEvent 之前：
 *  三者都是「内容体量」（一次调用带进去多少字 / 拿回多少字 / 读的文件有多长），相邻放便于对照；
 *  它换了分母（read 结果条数），所以不与那三个「每次调用」分母的键合并。
 *  ⚠️ **readLinesMed 的窗口覆盖只有 19.5%**（full 49.4%，678 / 1373）：生产窗口里八成会话
 *  一次 read 都没有（新会话大多用 run_code，不落 read 结果），所以按它排序时大部分行是空值
 *  （null 一律沉底，与既有 null 规则一致）。逐键判定因此是 low-coverage —— 覆盖不足在这个仓库里
 *  **不是驳回理由**（toolEvenness 窗口覆盖 23.5% 照样是排序键），但它是这个键的真实可用度，
 *  别把它读成「八成会话都读文件」。
 *  shellFailRate 不进排序键的**唯一理由**是稳定性，不是共线：
 *  把每个会话的有退出码 shell 结果按到达顺序劈成两半、两半各算一个比率，
 *  620 个会话上的 Spearman 只有 **0.1011**（同一批命令换个切法就换一份列表，排序结果是噪声）；
 *  同一套分半检验下 readLinesMed 是 0.6135（517 个会话）—— 一个能复现，一个不能。
 *  所以 shellFailRate 照发字段（有观测就有值），但不给下拉入口；口径取舍写在 shellFailRateOf。
 *  两个键的排序值都由 sortValue 的通用数字分支给出（0 是有效观测 —— readLinesMed 的 0 =
 *  读到的都是空文件、shellFailRate 的 0 = 一条命令都没失败），只有 null 交给末尾规则。
 *  仍然不在末尾：callGapCv 继续守着 373 号用例的「列表最后一个键」锚点。 */
const SESSION_SORT_KEYS = ['burn', 'mtime', 'records', 'compactions', 'toolCalls', 'bytes', 'pressure', 'toolEvenness', 'callDensityTrend', 'argsCharsPerCall', 'eventsPerCall', 'resultCharsPerCall', 'readLinesMed', 'tokenInputPerEvent', 'outputInputRatio', 'userMessageShare', 'streamElsPerMsg', 'reasoningShare', 'callsPerTurn', 'llmRetries', 'toolFailRatio', 'jobDurationMs', 'stepMedianMs', 'toolLatencyMedianMs', 'streamP90Ms', 'callGapCv']
/** 压力只有一个阈值：实测 191 个会话的取值在 2.6 与 21.4 之间是空的，20 落在断层中间。
 *  硬造「中等」档等于编数据，所以只分「重」与「不重」两类。 */
const PRESSURE_HEAVY = 20
const SESSIONS_BUDGET_MS = 8 * 1000                 // 解压总预算；超时的会话字段一律 null
const SESSIONS_CONCURRENCY = 4                      // 同时处理的会话数上限
/** 读一个正整数环境变量：缺省 / 空串 / 非数字 / 0 / 负数 / 小数一律回落 fallback（不报错、不静默成 0）。 */
function envPositiveInt(name, fallback) {
  const raw = process.env[name]
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback
  const value = Number(raw)
  return Number.isInteger(value) && value > 0 ? value : fallback
}
/** 本次扫盘窗口上限（缺省 200）。**每次调用都读环境变量** —— 审计要在同一个进程里切换
 *  「窗口 200 / 全量」两个口径；写成模块级常量会在 import 时被冻住，第二个口径根本不生效。 */
function sessionsLimit() {
  return envPositiveInt('GITTREE_SESSIONS_LIMIT', SESSIONS_LIMIT)
}
/** /sessions 返回行数上限（缺省 200）：抬了窗口就必须一起抬，否则扫全量却只发得回 200 行，
 *  第二个口径拿到的是「全量算分、窗口发数」，等于假的。只涨不跌（Math.max）保证 clamp 语义不变。 */
function sessionsMaxLimit() {
  return Math.max(SESSIONS_MAX_LIMIT, sessionsLimit())
}
/** 解压总预算毫秒（缺省 8 秒）。只抬窗口不抬预算 = 同一个残缺窗口（实测过），两个必须一起抬。 */
function sessionsBudgetMs() {
  return envPositiveInt('GITTREE_SESSIONS_BUDGET_MS', SESSIONS_BUDGET_MS)
}
const SESSION_ID_RE = /^[A-Za-z0-9._-]+$/           // 防目录穿越：sessionId 只允许这几种字符
const SESSION_FILE_RE = /^session.*\.jsonl(?:\.zstd)?$/i
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const HISTORY_DEFAULT_LIMIT = 500                    // /history 默认一页多少条节点
const HISTORY_MAX_LIMIT = 2000                       // 上限：再多浏览器也渲染不动
const HISTORY_BUDGET_MS = 6 * 1000                   // 解压+映射的总预算；超时返回已收集的部分
/* 读盘阶段把总预算吃满之后，映射还能用的最多时长（**超出总预算的唯一例外，且封顶**）。
 * 为什么需要它：读超时时 lines 里已经有解压出来的前 N 行，若映射因「预算已过期」一条都不算，
 * 响应就变成 nodes: [] —— 客户端 client.js 对空 nodes 走的是「记录被压缩修剪光了」那支，
 * 等于用一个新的谎替代旧谎（真实原因恰恰是「没读完」）。给映射一个封顶 1s 的宽限，
 * 那些已经读进内存的行才不会白读；总耗时上界因此是「6s 读 + 1s 映射」，仍然有界。 */
const HISTORY_MAP_GRACE_MS = 1000
/* 节点缓存：解压 + 映射一个大会话要 4~6 秒（实测 15k 条记录 / 17k 个 zstd 帧），
 * 而翻页是用户会连续点的动作 —— 每次都重算等于每点一次卡 5 秒。
 * 键带文件 mtime+size，会话一追加就自动失效；只留最近 2 个**用过**的会话（LRU），防止内存无限涨。 */
const HISTORY_CACHE_MAX = 2
const historyCache = new Map() // key -> { nodes, totalRecords, timedOut, degraded, bytes, at }，队头 = 最久未用

/* 只读诊断（单测用）：缓存里现在留了谁。返回的是新数组副本，改它影响不到缓存本身。
 * 键 = 会话文件的 path:mtime:size 拼接串（见 /history 的 fingerprint），测试按路径前缀判断在不在。 */
export function historyCacheInfo() {
  return { max: HISTORY_CACHE_MAX, size: historyCache.size, keys: [...historyCache.keys()] }
}
/** Node < 22.15 没有 zstd 就只统计不解压（字段全体 null + partial），绝不伪造成 0。 */
const zstdDecompress = typeof zlib.zstdDecompressSync === 'function' ? zlib.zstdDecompressSync : null

/** 会话根：默认 ~/.dsh/sessions。测试用 GITTREE_SESSIONS_ROOT 指到临时目录，生产不受影响。 */
export function sessionsRoot() {
  const override = process.env.GITTREE_SESSIONS_ROOT
  if (typeof override === 'string' && override.trim()) return resolve(override.trim())
  return join(homedir(), '.dsh', 'sessions')
}

/** 单个会话目录里属于会话的文件（session*.jsonl / session*.jsonl.zstd）。 */
function sessionFiles(dir) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return [] // 空目录 / 读不了：当成「没有可读文件」，不是错误
  }
  const files = []
  for (const entry of entries) {
    if (!entry.isFile() || !SESSION_FILE_RE.test(entry.name)) continue
    const path = join(dir, entry.name)
    try {
      const stat = statSync(path)
      files.push({ path, size: stat.size, mtime: stat.mtimeMs, zstd: /\.zstd$/i.test(entry.name) })
    } catch {
      // 与写入方并发、文件刚被删：跳过这一份，不让整条清单失败
    }
  }
  files.sort((a, b) => a.path.localeCompare(b.path))
  return files
}

function makeSession(id, project, dir, files) {
  let fallback = 0
  if (!files.length) {
    try {
      fallback = statSync(dir).mtimeMs
    } catch {
      fallback = 0
    }
  }
  return {
    id,
    project,
    dir,
    files,
    bytes: files.reduce((sum, file) => sum + file.size, 0),
    mtime: files.length ? files.reduce((max, file) => Math.max(max, file.mtime), 0) : fallback,
    title: null,
    records: null,
    compactions: null,
    toolCalls: null,
    toolEvenness: null,
    callDensityTrend: null,
    eventsPerCall: null,
    tokenInputPerEvent: null,
    outputInputRatio: null,
    /* 调用间隔变异系数（3 位小数）：null = 没统计出来 / 间隔不足 2 个 / 平均间隔为 0；
     * **0 是有效观测**（每个间隔都相等 = 机械式调用节奏），与「没量到」不是一回事。 */
    callGapCv: null,
    /* 用户消息占比（4 位小数）：null = 没统计出来；**0 是有效观测**（这个会话真的一条用户消息
     * 都没有，全自动运行），与「没量到」不是一回事 —— 这里初始值是 null，量到之后才可能是 0。 */
    userMessageShare: null,
    /* 每轮工具调用数（1 位小数）：null = 没量到 / 可配对回合为 0（分母无定义）。
     * **0 是有效观测**（有回合、但这几轮里一次工具都没调），与「没量到」不是一回事 ——
     * 这里初始值只能是 null，量到之后才可能是 0。 */
    callsPerTurn: null,
    /* LLM 重试次数（整数）：null = 没量到（文件读不到 / 解压失败 / 超预算）；
     * **0 是有效观测**（文件读到了、里面一条 llm/retry 都没有），与「没量到」不是一回事 ——
     * 这里初始值只能是 null，量到之后才可能是 0。 */
    llmRetries: null,
    /* 后台任务总耗时（整数毫秒，v1.81.0）：该会话所有 job/settled 的 finishedAt - startedAt 之和。
     * null = 没量到（文件读不到 / 解压失败 / 超预算 / 有事件但一条合法时间戳都没有）；
     * **0 是有效观测**（量到了、这个会话一条 job/settled 都没有 = 真的没跑过后台任务），
     * 与「没量到」不是一回事 —— 这里初始值只能是 null，量到之后才可能是 0。 */
    jobDurationMs: null,
    /* 工具调用失败率（4 位小数，v1.82.0）：该会话 isError 的 tool/result 条数 ÷ tool/result 总条数。
     * null = 没量到 / **一条 tool/result 都没有（分母为 0，比率无意义）**；
     * **0 是有效观测**（有 N 条结果、一条 isError 都没有 = 真的没失败），与「没量到」不是一回事 ——
     * 这里初始值只能是 null，量到之后才可能是 0。分母为 0 时给 0 会伪造「完美」，
     * 那正是本项目铁律里点名禁止的一类谎。 */
    toolFailRatio: null,
    /* 每次工具调用平均返回字符数（整数，v1.83.0）：null = 没量到 / 一条 tool/result 都没有；
     * **0 是有效观测**（有结果、正文全是空串/纯图片），与「没量到」不是一回事 ——
     * 这里初始值只能是 null，量到之后才可能是 0。 */
    resultCharsPerCall: null,
    /* 步骤耗时中位数（毫秒，v1.83.0）：null = 没量到 / 一对都配不上；
     * **0 是有效观测**（这一步耗时 0 毫秒），与「没量到」不是一回事 —— 初始值只能是 null。 */
    stepMedianMs: null,
    /* 每次工具调用平均带多少字参数（整数，v1.84.0，本版起也是排序键，双口径 max|rho| 0.7384 < 0.8）：
     * 该会话所有 tool/call 的 data.arguments 字符数之和 ÷ tool/call 条数。
     * null = 没量到 / **一条 tool/call 都没有（分母为 0，均值无定义）**；
     * **0 是有效观测**（有调用、参数是空串），与「没量到」不是一回事 —— 初始值只能是 null。 */
    argsCharsPerCall: null,
    /* 每条 assistant 消息平均多少字正文（整数，**含 reasoning 块**，v1.84.0）：
     * 分子是 data.message.content[] 里 type:'text' 与 type:'reasoning' 的 text 字数之和，
     * tool-call 块不是正文（它的 arguments 已经算进 argsCharsPerCall），整块跳过；
     * 图片/二进制块一律跳过不计数（铁律）。
     * null = 没量到 / 一条 assistant/message 都没有；**0 是有效观测**（有消息、正文全空）。 */
    asstCharsPerMsg: null,
    /* 每条 assistant 消息平均多少 output token（整数，v1.84.0，**不进排序键**：与 asstCharsPerMsg
     * 双口径 |rho| 0.9173 / 0.8950 两个口径都超 0.8，收进来只是同一份列表的第二个入口）：
     * 分子是 **data.usage.outputTokens** 之和（在 data.usage 下，不在 data.message.usage 下 ——
     * 实测 3070/3070 条 assistant/message 都是 data.usage）。
     * null = 没量到 / 没有 assistant/message / **一条带 usage 的消息都没有（输出量不可知，
     * 不拿 0 冒充）**；usage 齐备而 outputTokens 全为 0 → 真实的 0。 */
    outputTokensPerMsg: null,
    /* 每条 assistant 消息平均几个 stream 元素（2 位小数，v1.84.0，本版起也是排序键，双口径 max|rho| 0.4686 < 0.8）：
     * 分子是 **data.stream 数组的元素个数**（数长度，不是数字符串字数；实测元素是
     * { type:'chunk'|'text-chunks', … } 对象，一条消息 5~20 个）。
     * null = 没量到 / 没有 assistant/message / **一条带 stream 数组的消息都没有**；
     * 有消息、stream 是空数组 → 真实的 0。 */
    streamElsPerMsg: null,
    /* 流式增量的 90 分位（整数毫秒，本版，**本版起也是排序键**）：data.stream 里带 dt 数组的元素
     * （text-chunks / reasoning-chunks / tool-call-chunks）的**全部间隔**取最近秩 P90。
     * null = 没量到 / 没有带 dt 的流式块 / dt 全是 -1 哨兵；**真实的 0 是有效观测**（同一毫秒到达）。
     * 口径见 streamP90MsOf 的注释（三个同源切面只收一个的取舍也在那里）。 */
    streamP90Ms: null,
    /* 流式增量的最大值（整数毫秒，本版，**不进排序键**：与 streamP90Ms 同源，见其注释）。
     * null = 没量到 / 没有带 dt 的流式块 / dt 全是哨兵；真实的 0 会原样发出去。 */
    streamMaxMs: null,
    /* 读文件体量（文件总行数的会话中位数，本版，**本版起也是排序键**）：
     * 该会话所有 read 结果报的 meta.totalLines 取中位数（偶数个观测取中间两值平均，可能带 .5）。
     * null = 没量到 / 一条带 totalLines 的结果都没有；**真实的 0 是有效观测**（读的是 0 行文件）。
     * ⚠️ 它量的是**文件有多大**，不是本次读了多少行 —— 见 readTotalLinesOf 的实测。 */
    readLinesMed: null,
    /* 命令级失败率（4 位小数，本版，**只进响应、不进排序键**：分半信度 0.10，见 SESSION_SORT_KEYS
     * 的注释）：该会话有退出码的 shell 结果里 exitCode !== 0 的占比。
     * null = 没量到 / 一条带退出码的 shell 结果都没有（分母为 0）；真实的 0 会原样发出去。 */
    shellFailRate: null,
    /* 这一行的统计算出来了没有（布尔）：这里初始值是 false（还没量），
     * 由 enrichSessions 在真的跑完 measureSession 之后改写。宁可先说「没算」，
     * 也不要让一个没量过的会话在出口冒充「算过了」。 */
    statsReady: false,
  }
}

/** 这个会话到底统计出数字了没有：records/compactions/toolCalls **三项全为 null** 就是没统计到
 *  （超预算 / 本机解不动 / 空目录）。burn 的**对外取值**与**排序**都只认这一条判据 ——
 *  以前两处各写一套（出口只校验 Number.isInteger），没统计的会话就从出口漏出 burn: 0，
 *  把「不知道」冒充成「最轻」。现在统一走这里，不要再分叉。 */
function hasStats(session) {
  return typeof session.records === 'number'
    || typeof session.compactions === 'number'
    || typeof session.toolCalls === 'number'
}

/**
 * 归一化上下文压力：每千条记录压缩了几次 = compactions / records * 1000，保留 1 位小数。
 *
 * 为什么需要它：burn 的权重里 0.5·records/最大值 占了半壁，所以 burn 回答的是「谁最大最忙」，
 * 不是「谁最吃力」。实测本机 191 个会话里，PCB 挂件（6679 条 / 562 次压缩）每千条压 84.1 次，
 * 是视频账号矩阵（16879 条 / 361 次 → 21.4）的 4 倍，但 burn 把它排在**第 5**（53 分）。
 * 原始压缩次数也误导：562 对 37 看着差 15 倍，按记录归一化后其实是 42 倍。
 *
 * 返回 null 的两种情形都必须真的返回 null：
 *  · records 为 null（没统计出来）或 0（除零无定义）—— 给 0 等于谎报「这个会话最轻」；
 *  · compactions 为 null —— 同上，不知道不是 0。
 * 出口（publicSession）与排序（sortValue）都走这一个函数：同一条规则只写一遍。
 */
export function pressureOf(session) {
  if (!session || typeof session.records !== 'number' || session.records <= 0) return null
  if (typeof session.compactions !== 'number') return null
  return Math.round(session.compactions / session.records * 1000 * 10) / 10
}

/**
 * 工具分布均匀度 = 香农熵 / log2(唯一工具名数)，保留 4 位小数。
 *   H = -Σ(p_i · log2 p_i)，p_i = 该工具调用次数 / 工具调用总数。
 *
 * 为什么除掉 log2(唯一工具名数)：原始熵会随「有几种工具」一起长，
 * 跟另一个维度天然混淆；除掉之后只剩「平不平」——1.0 完全均摊，越小越偏科。
 *
 * 为什么唯一工具名数 < 2 时是 null，不是 1：只有一种工具时「均匀度」恒等于 1，
 * 那是常量不是指标 —— 它对区分会话没有任何信息量，给 1 等于伪造一个满分样本。
 *
 * 参数是 Map<工具名, 调用次数>（也接受任意正整数序列，方便直接钉公式）。
 * 返回 null 的情形一律返回 null，绝不填 0：
 *  · 没有工具调用（总量 0）：分布不存在；
 *  · 唯一工具名数 < 2：见上；
 *  · 只有 0 次 / 负数 / 非数字的桶：没有可算的分布。
 * 「算不出来」由调用方给 null（解码失败 / 超预算走 NO_STATS）。
 */
export function toolEvennessOf(counts) {
  let raw = counts
  if (counts instanceof Map) raw = counts.values()
  if (!raw || typeof raw === 'string' || typeof raw[Symbol.iterator] !== 'function') return null
  const values = []
  for (const value of raw) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) values.push(value)
  }
  if (values.length < 2) return null
  let total = 0
  for (const value of values) total += value
  if (!(total > 0)) return null
  let entropy = 0
  for (const value of values) {
    const p = value / total
    entropy -= p * Math.log2(p)
  }
  const norm = Math.log2(values.length)
  if (!(norm > 0) || !Number.isFinite(entropy)) return null
  /* 4 位小数（分辨率 0.0001）。两轮提精度，每一轮都是用「真实取值数」验的，没有靠推断：
   *  · 1 位：实测 200 个会话只剩 7 个不同取值，前 10 名只有 0.9 / 0.8 两个值，排序等于没有；
   *  · 2 位：取值数约 40、前 10 名 7~8 个不同值 —— **但仍是塌缩的**：前 10 名的原始值两两
   *    不同，实测最小差只有 0.00028（0.7929921734 vs 0.7927156490），2 位把它们压成同一个
   *    0.79；「样本小所以值相同」是从样本量推出来的推断，量原始值才看得见这些差；
   *  · 4 位：本机 200 个会话取值数 39 → 72，前 10 / 20 / 50 名各有 10 / 20 / 50 个不同值，
   *    众数占比 6.9% → 1.4%，排序真的分得出先后（0.8158 / 0.793 / 0.7927 …）。
   *    ⚠️ 这些绝对数字随会话增长而漂移（重跑时取值数 72→68、众数 1.4%→1.5% 都正常）；
   *    **稳定的结论是前 10 / 20 / 50 名全部两两不同**，别拿某个具体数字当断言基准。
   * 界面侧 client.js 的 toolEvennessText 同步按 Math.round(x*10000)/10000 显示且**不补零**：
   * 0.793 显示成 0.793（不补成 0.7930），数字本身没有那一层精度就不虚报。 */
  return Math.round(entropy / norm * 10000) / 10000
}

/* ── 工具调用密度趋势 callDensityTrend = 会话内部「在加速还是减速」的方向量 ────────
 * 已发布的指标全是**水平量**（总共多少次、多长、多偏科）：两个会话可以有完全相同的
 * toolCalls 与 records，却一个在加速、一个在减速。这里是第一个**方向量**。
 *
 *   把事件序列（按落盘行顺序）对半切：
 *     half            = floor(n / 2)
 *     callsFirst      = 前 half 条事件里 type === 'tool/call' 的条数
 *     callsSecond     = 后 (n - half) 条里同类型的条数
 *     callDensityTrend = (callsSecond / (n - half)) / (callsFirst / half)
 *   >1 = 后半更密（加速）；<1 = 后半更疏（减速）；=1 = 前后一样。
 *
 * 为什么它不能像 toolCalls 那样流式累加：中点 half 依赖事件总数 n，扫到一半时 n 还不知道。
 * 做法（见 makeCounter）：只记每条 tool/call 的**事件下标**（一个整数，不是整条事件），
 * 扫描结束后拿 half 切一刀数一遍 —— 内存是 O(调用次数)，与 15000+ 条记录 / 30MB 文件无关，
 * 也**不需要第二遍读盘**。绝不把事件本身留在内存里。
 *
 * 边界一律 null，绝不伪造：
 *  · n < 20：两半各不到 10 条，「一半」没有统计意义；
 *  · callsFirst === 0：分母为 0，比值无定义 —— **绝不填一个「很大」的数冒充加速**；
 *  · 参数不是有限数 / 两半长度为 0：算不出来。
 * callsSecond === 0 是**可算的 0**（后半确实一次都没调用），不是 null。
 */
export const TREND_MIN_EVENTS = 20
export function callDensityTrendOf(events, callsFirst, callsSecond) {
  if (!Number.isFinite(events) || events < TREND_MIN_EVENTS) return null
  if (!Number.isFinite(callsFirst) || !Number.isFinite(callsSecond)) return null
  const half = Math.floor(events / 2)
  const second = events - half
  if (half <= 0 || second <= 0) return null
  if (callsFirst <= 0 || callsSecond < 0) return null
  const value = (callsSecond / second) / (callsFirst / half)
  if (!Number.isFinite(value)) return null
  /* 2 位小数：这个量实测集中在 0.85~1.2，1 位会把绝大多数会话挤成 0.9/1.0/1.2，
   * 等于把方向量又拍回水平量（toolEvenness 走的是同一条路：1 位 → 2 位 → 4 位，
   * 每一档都用「真实取值数」验过）。 */
  return Math.round(value * 100) / 100
}

/* ── 调用间隔变异系数 callGapCv = 相邻工具调用之间「隔了多少条事件」的离散度 ──────
 * 已发布的两类指标都不回答这个问题：callDensityTrend 问「后半程比前半程更密还是更疏」
 * 是**方向量**；这一条问「整体波动有多大」是**离散量** —— 两个会话可以同为加速，
 * 一个机械地每 N 条调一次，一个忽而连发、忽而长歇。实测两者 ρ 只有 0.3153，是两条独立的轴。
 *
 *   把每条 tool/call 的**事件下标**（makeCounter 的 callPositions，与 callDensityTrend
 *   同一份原料）排成 pos[0..k-1]，间隔 g[i] = pos[i+1] - pos[i]：
 *     mean      = Σg / n
 *     std       = sqrt(Σ(g - mean)² / n)      ← **总体**标准差（除 n），不是样本标准差（除 n-1）
 *     callGapCv = std / mean
 *   接近 0 = 每隔固定条数就调一次（机械、稳定）；越大 = 阵发式（有时连发、有时隔很久）。
 *
 * 为什么用**总体**标准差：这 n 个间隔就是「这个会话的全部间隔」，不是从更大的总体里
 * 抽出来的样本 —— 会话背后没有第二个隐藏的间隔总体，除 n-1 只会凭空放大离散度。
 *
 * ⚠️ 内存：**不新增任何状态**。callPositions 本来就在（callDensityTrend 要用），
 * 复用它 = 零额外内存、零重复记账。增量法（n / sum / sumSq）虽然也是 O(1)，但要在
 * makeCounter 里再维护一个 lastPosition 游标 —— 两套位置口径一旦分叉（例如将来趋势改用
 * record.seq），就会出现「趋势按一种位置算、间隔按另一种算」的静默错，那比省下的内存贵得多。
 * 这里只在扫描结束后过一遍整数数组，算完就丢：不把间隔数组存进 session，也不写回 counter。
 *
 * 边界一律 null，绝不伪造（也不让浮点除零的 Infinity 漏出去）：
 *  · 间隔数 < 2（即 toolCalls < 3）：只有一个间隔，没有离散度可言；
 *  · mean === 0：分母为 0，变异系数无定义 —— **绝不填 0 或 Infinity**（多个 tool/call 落在
 *    同一位置上时会这样；当前用事件下标时不可能，但函数契约必须自己挡住，将来若改用
 *    record.seq（多文件拼接时可能重复）这就是真实可达的一条路径）；
 *  · 非数组 / 元素不是有限数 / 算出来不是有限数：算不出来。
 * **全部间隔相等是可算的 0**（真实零，不是 null）：那正是「机械地每 N 条调一次」，
 * 与「没量到」是两件事。
 * ⚠️ **3 位小数**：这个量最小值贴近 0（大量会话 < 0.05），2 位会把它们压成 0.00 / 0.01，
 * 分辨力全丢（同 v1.51.0 给 outputInputRatio 用 3 位的教训）。
 */
export function callGapCvOf(callPositions) {
  if (!Array.isArray(callPositions)) return null
  if (callPositions.length < 3) return null
  let prev = callPositions[0]
  if (!Number.isFinite(prev)) return null
  let gaps = 0
  let sum = 0
  let sumSq = 0
  for (let i = 1; i < callPositions.length; i += 1) {
    const pos = callPositions[i]
    if (!Number.isFinite(pos)) return null
    const gap = pos - prev
    if (!Number.isFinite(gap)) return null
    prev = pos
    gaps += 1
    sum += gap
    sumSq += gap * gap
  }
  if (gaps < 2) return null
  const mean = sum / gaps
  // 含 NaN：!(mean > 0) 一次挡掉 0 与 NaN —— 0 是「全零间隔」，NaN 是坏输入
  if (!(mean > 0)) return null
  /* 浮点残差可能给出 -1e-17（全部间隔相等时）：夹到 0，否则 sqrt 出 NaN。
   * 全部相等必须是**真实 0**，不能是 null —— 那是本指标最有信息量的一个取值。 */
  const variance = sumSq / gaps - mean * mean
  const std = Math.sqrt(variance > 0 ? variance : 0)
  const value = std / mean
  /* 双保险：上面已经挡掉 0 分母，将来若有人放宽判据，这一行仍然不会把 Infinity 放出去
   * （JSON.stringify(Infinity) 是 null，漏出去的症状是「静默变成 null」，极难查）。 */
  if (!Number.isFinite(value)) return null
  return Math.round(value * 1000) / 1000
}

/* ── 每次工具调用的事件数 eventsPerCall = 事件总数 ÷ 工具调用数 ────────────────
 * 已发布的指标要么是**总量**（records / toolCalls / bytes），要么是别的口径的比值
 * （pressure = 每千条记录压缩几次、toolEvenness = 工具用得平不平、callDensityTrend = 会话内部
 * 在加速还是减速）。没有一条回答「平均每次工具调用之间发生了多少件事」。
 *
 * 语义：同样是 100 次工具调用，有的会话中间发生了 300 件事（大量思考 / 消息 / 派发），
 * 有的只发生了 110 件（几乎全是工具调用）。这是「调用之间的空隙有多大」的直接度量，
 * 与 toolCalls 的相关性只有 0.4550 —— 总量相同、空隙完全不同的会话能被它分开。
 *
 * 为什么不需要第二次读盘：分子（records）与分母（toolCalls）都来自 makeCounter 的**同一趟**
 * 流式扫描，这里只做一次除法。
 *
 * 边界一律 null，绝不伪造（也不让浮点除零的 Infinity 漏出去）：
 *  · toolCalls === 0：分母为 0，比值无定义 —— **绝不填 0（读起来是「零空隙」）或 Infinity**；
 *  · events === 0：分子为 0，同样没有「平均空隙」可言；
 *  · 参数不是有限数 / 算出来不是有限数：算不出来。
 * 2 位小数：与 callDensityTrend 同一个口径（这个量实测集中在个位数到两位数，
 * 1 位会把 33.33 与 33.6 压成同一档）。
 */
export function eventsPerCallOf(events, toolCalls) {
  if (!Number.isFinite(events) || !Number.isFinite(toolCalls)) return null
  if (events <= 0) return null
  if (toolCalls <= 0) return null
  const value = events / toolCalls
  /* 双保险：上面已经挡掉 0 分母，但将来若有人放宽判据，这一行仍然不会把 Infinity 放出去
   * （JSON.stringify(Infinity) 是 null，漏出去的症状是「静默变成 null」，极难查）。 */
  if (!Number.isFinite(value)) return null
  return Math.round(value * 100) / 100
}

/* ── 每个事件的输入 token tokenInputPerEvent = 输入 token 总数 ÷ 事件总数 ──────
 * 已发布的指标里没有一条回答「同一件事花了多少上下文」：records / toolCalls / bytes 是总量，
 * pressure 看压缩频率、toolEvenness 看工具摊得平不平、callDensityTrend 看内部在加速还是减速、
 * eventsPerCall 看调用之间的空隙有多大 —— 全是「发生了多少件」或「怎么分布」，
 * 没有一条是「每件事吃掉了多少 token」。
 *
 * 语义：同样是 1000 个事件，有的会话每个事件只花 300 输入 token（消息都很短），
 * 有的花 3000（每次都在读一大坨上下文）。**token 多不代表坏**（可能正是在读长文档），
 * 所以名字只描述比值，不带任何方向词。
 *
 * 分子来自 makeCounter 的同一趟流式扫描（usage.inputTokens 累加），分母是同一趟的 records，
 * 不需要第二次读盘。
 *
 * 边界一律 null，绝不伪造（也不让浮点除零的 Infinity 漏出去）：
 *  · events <= 0：分母为 0，比值无定义 —— **绝不填 0 或 Infinity**；
 *  · totalInputTokens <= 0：分子为 0（含「整份会话没有任何 usage」）—— 同上，给 0 等于谎报
 *    「每个事件零 token」，那是「没量到」不是「不花上下文」；
 *  · 参数不是有限数（字符串 / NaN / undefined）或算出来不是有限数：算不出来。
 * 2 位小数：与 callDensityTrend / eventsPerCall 同一个口径（这个量实测跨三个数量级）。
 */
export function tokenInputPerEventOf(totalInputTokens, events) {
  if (!Number.isFinite(totalInputTokens) || !Number.isFinite(events)) return null
  if (events <= 0) return null
  if (totalInputTokens <= 0) return null
  const value = totalInputTokens / events
  /* 双保险：上面已经挡掉 0 分母，但将来若有人放宽判据，这一行仍然不会把 Infinity 放出去
   * （JSON.stringify(Infinity) 是 null，漏出去的症状是「静默变成 null」，极难查）。 */
  if (!Number.isFinite(value)) return null
  return Math.round(value * 100) / 100
}

/* ── 输出/输入 token 比 outputInputRatio = 输出 token 总数 ÷ 输入 token 总数 ──────
 * 已发布的比值都在描述「怎么分布」：pressure 看压缩频率、toolEvenness 看工具摊得平不平、
 * callDensityTrend 看方向、eventsPerCall 看空隙、tokenInputPerEvent 看每件事吃了多少上下文 ——
 * 没有一条回答「这个会话是在读还是在写」。
 *
 * 语义：同样是 5 万输入 token，有的只回 373 个输出（几乎只在读），有的回 5.6 万（写得比读的还多）。
 * **比值低不代表坏**：读完一长份文档后写一句结论，比值必然低，那可能正是对的；
 * 所以名字只描述比值本身（输出 ÷ 输入），不带「话多 / 啰嗦 / 高效 / 产出比」这类评价词。
 *
 * 分子分母都来自 makeCounter 的**同一趟**流式扫描（data.usage.outputTokens / inputTokens），
 * 不需要第二次读盘。实测 1026 个真实会话覆盖 97.2%，取值 0.0056 ~ 1.14（近 200 倍跨度），
 * 与 eventsPerCall ρ = −0.073、与 tokenInputPerEvent ρ = −0.513（同口径但方向不同）。
 *
 * 边界一律 null，绝不伪造（也不让浮点除零的 Infinity 漏出去）：
 *  · totalInputTokens <= 0：分母为 0，比值无定义 —— **绝不填 0 或 Infinity**；
 *  · totalOutputTokens <= 0：没有输出就没有这个比值 —— 给 0 是在说「读了很多却一个字没写」，
 *    而真相是「没量到」，那是另一件事；
 *  · 参数不是有限数（字符串 / NaN / undefined）或算出来不是有限数：算不出来。
 * **3 位小数**（不是 2 位）：实测最小值 0.006（in=52022 / out=373），2 位会把它压成 0.01，
 * 近 200 倍的跨度被压掉一截；3 位才留得住低端那一段。
 */
export function outputInputRatioOf(totalOutputTokens, totalInputTokens) {
  if (!Number.isFinite(totalOutputTokens) || !Number.isFinite(totalInputTokens)) return null
  if (totalInputTokens <= 0) return null
  if (totalOutputTokens <= 0) return null
  const value = totalOutputTokens / totalInputTokens
  /* 双保险：上面已经挡掉 0 分母，但将来若有人放宽判据，这一行仍然不会把 Infinity 放出去
   * （JSON.stringify(Infinity) 是 null，漏出去的症状是「静默变成 null」，极难查）。 */
  if (!Number.isFinite(value)) return null
  return Math.round(value * 1000) / 1000
}

/* ── 用户消息占比 userMessageShare = 用户消息数 ÷ 事件总数 ──────────────────────
 * 已发布的指标都在量「多长 / 多密 / 多贵 / 在读写什么」，没有一条回答
 * 「这个会话是人在推，还是 agent 在自己跑」：同样是 2000 条事件，有的会话里用户说了 800 句
 * （频繁对话、短来回），有的只说了 2 句（agent 长时间自主执行）。
 *
 * 语义：**比例低不代表坏** —— 长时间自主执行可能正是效率高的表现；比例高也可能只是一直在
 * 重启对话。所以名字只描述占比本身，绝不用「自主性 / 依赖度 / 人机协作度」这类评价词。
 *
 * 分子来自 makeCounter 的同一趟流式扫描（数 user/message 的条数），分母是同一趟的 records，
 * 不需要第二次读盘。实测 1034 个真实会话覆盖 100%、359 个不同取值、众数占比 1.2%（无堆积），
 * 与已发布三个指标的最大 |ρ| 只有 0.2523。
 *
 * ⚠️ 这里的 0 与其它指标**相反**，是本文件唯一把 0 当有效观测的指标：
 *  · events <= 0：分母为 0，比值无定义 → null（**绝不填 0 或 Infinity**）；
 *  · userMessages === 0：**这是真实的零** —— 会话里确实一条用户消息都没有（全自动运行），
 *    它是有效观测，必须返回 0。若像 tokenInputPerEvent 那样返回 null，就把
 *    「测到了：人一次都没说话」和「没测到」混成同一格；
 *  · userMessages < 0 或参数不是有限数（字符串 / NaN / undefined）：算不出来 → null；
 *  · 算出来不是有限数：null（Infinity 双保险）。
 * **4 位小数**（不是 2 位）：实测 p50 约 0.0231、p10 约 0.0141、最小 0.0109 ——
 *  2 位会把这整段压成 0.01/0.02 这种两三个粗糙档位，359 个不同取值的分辨力全丢。
 */
export function userMessageShareOf(userMessages, events) {
  if (!Number.isFinite(userMessages) || !Number.isFinite(events)) return null
  if (events <= 0) return null
  if (userMessages < 0) return null // 负的条数是坏数据，不是「少于零条消息」
  const value = userMessages / events
  /* 双保险：上面已经挡掉 0 分母，但将来若有人放宽判据，这一行仍然不会把 Infinity 放出去
   * （JSON.stringify(Infinity) 是 null，漏出去的症状是「静默变成 null」，极难查）。 */
  if (!Number.isFinite(value)) return null
  return Math.round(value * 10000) / 10000
}

/** 只把协议里承诺的字段发出去：目录与文件路径留在 Host。
 *  字段形状：{ id, project, title, mtime, bytes, records|null, compactions|null, toolCalls|null,
 *  burn|null, pressure|null, pressureHeavy, toolEvenness|null, ... , userMessageShare: number|null }
 *  —— 凡是「没算出来」的统计字段都是 null，没有一个会退化成 0。
 *  ⚠️ 唯一例外是 userMessageShare：它的 **0 是有效观测**（这个会话一条用户消息都没有），
 *  null 才是「没量到」（0 条事件 / 没统计到）—— 两者在这个出口严格分开。
 *  burn 由调用方按「整份清单」算好再传进来：这样分母不随分页/筛选/limit 变形。
 *  不传（或传不进数字）就是 null —— 「这份清单没给它算过分」，不是「0 分」。
 *  pressure 只依赖会话自己的字段，所以在这里现算；与 sortValue 共用 pressureOf，避免两处算法分叉。
 *  pressureHeavy 没有 null 语义（布尔），pressure 为 null 时它就是 false。
 *  callDensityTrend 由 measureSession 按整份磁盘历史算好（2 位小数），这里只做类型收口。 */
function publicSession(session, burn) {
  const pressure = pressureOf(session)
  return {
    id: session.id,
    project: session.project,
    title: session.title,
    mtime: session.mtime,
    bytes: session.bytes,
    records: session.records,
    compactions: session.compactions,
    toolCalls: session.toolCalls,
    // 与 sortValue 用同一条判据（hasStats）：没统计出数字就是 null，不是 0。
    /* 一位小数（0–100.0）也是有效值：`Number.isInteger` 会把 53.4 判成 null，那等于
     * 「算出来了却说没算出来」。这里只认「有限数字」，null 语义仍然由 hasStats 决定 ——
     * 没统计出来的会话照旧是 null（排末尾），量到 0 的会话照旧是 0（不是 null）。 */
    burn: hasStats(session) && typeof burn === 'number' && Number.isFinite(burn) ? burn : null,
    // 每千条记录的压缩次数：没统计出来 / 0 条记录时是 null，不是 0。
    pressure,
    pressureHeavy: pressure !== null && pressure >= PRESSURE_HEAVY,
    // 工具分布均匀度（4 位小数）：measureSession 里按工具名分布算好，算不出就是 null，
    // 绝不退回 0 —— 0 读起来是「极度偏科」，而「没算出来」是另一件事。
    toolEvenness: typeof session.toolEvenness === 'number' ? session.toolEvenness : null,
    /* 工具密度趋势（2 位小数，方向量）：同一条 measureSession 算好。null = 事件太少（< 20）、
     * 前 half 一次调用都没有（比值无定义）、或根本没量到 —— 绝不退回 0 或 Infinity。 */
    callDensityTrend: typeof session.callDensityTrend === 'number' ? session.callDensityTrend : null,
    /* 每次工具调用的事件数（2 位小数）：同一条 measureSession 一次除法算好。null = 0 次调用
     * （分母无定义）/ 0 条事件 / 没量到 —— 绝不退回 0 或 Infinity。 */
    eventsPerCall: typeof session.eventsPerCall === 'number' ? session.eventsPerCall : null,
    /* 每个事件的输入 token（2 位小数）：同一条 measureSession 一次除法算好。null = 0 条事件 /
     * 整份会话没有任何 usage（分子为 0）/ 没量到 —— 绝不退回 0 或 Infinity。 */
    tokenInputPerEvent: typeof session.tokenInputPerEvent === 'number' ? session.tokenInputPerEvent : null,
    /* 输出/输入 token 比（3 位小数）：同一条 measureSession 一次除法算好。null = 输入为 0
     * （分母无定义）/ 输出为 0（没有输出就没有这个比值）/ 没量到 —— 绝不退回 0 或 Infinity。 */
    outputInputRatio: typeof session.outputInputRatio === 'number' ? session.outputInputRatio : null,
    /* 调用间隔变异系数（3 位小数，离散量）：同一条 measureSession 算好。null = 调用少于 3 次
     * （间隔不足 2 个）/ 平均间隔为 0（分母无定义）/ 没量到 —— 绝不退回 0 或 Infinity。
     * 真实的 0（每个间隔都相等）**会原样发出去**：那是「机械式调用节奏」，不是「没量到」。 */
    callGapCv: typeof session.callGapCv === 'number' ? session.callGapCv : null,
    /* 用户消息占比（4 位小数）：同一条 measureSession 一次除法算好。与上面几条相反，
     * **0 会原样发出去** —— 它是有效观测（人一次都没说话），不是「没量到」；
     * null 只表示 0 条事件 / 没统计到 / 算不出来。绝不把 null 折成 0、也不把 0 折成 null。 */
    userMessageShare: typeof session.userMessageShare === 'number' ? session.userMessageShare : null,
    /* 每轮工具调用数（1 位小数）：同一条 measureSession 一次除法算好（分子是同一趟数出来的
     * toolCalls，分母是同一趟配出来的 turns.count）。null = 可配对回合为 0（分母无定义）/
     * 没量到 —— 绝不退回 0 或 Infinity。**0 会原样发出去**（有回合但一次工具没调），
     * 那是量出来的 0，不是「没量到」。列表与 /stats 共用这一份投影，两边逐字相同。 */
    callsPerTurn: typeof session.callsPerTurn === 'number' ? session.callsPerTurn : null,
    /* LLM 重试次数（整数，v1.80.0）：同一个 measureSession 在同一趟扫描里数出来的 llm/retry 条数。
     * null = 没量到（空目录 / 本机解不动 zstd / 文件全读不到 / 超预算）；**0 会原样发出去** ——
     * 那是「文件读到了、一条重试都没有」这个有效观测，不是「没量到」。绝不把 null 折成 0。 */
    llmRetries: typeof session.llmRetries === 'number' ? session.llmRetries : null,
    /* 后台任务总耗时（整数毫秒，v1.81.0）：同一个 measureSession 在同一趟扫描里累加的
     * job/settled 耗时之和。null = 没量到（空目录 / 本机解不动 zstd / 文件全读不到 / 超预算 /
     * 有事件但时间戳全不可用）；**0 会原样发出去** —— 那是「量到了、一条 job/settled 都没有」
     * 这个有效观测（真的没跑过后台任务），不是「没量到」。绝不把 null 折成 0。 */
    jobDurationMs: typeof session.jobDurationMs === 'number' ? session.jobDurationMs : null,
    /* 工具调用失败率（4 位小数，v1.82.0）：同一个 measureSession 在同一趟扫描里数出来的
     * isError 条数 ÷ tool/result 总条数。null = 没量到（空目录 / 本机解不动 zstd / 文件全读不到 /
     * 超预算）**或一条 tool/result 都没有（分母为 0）**；**0 会原样发出去** ——
     * 那是「有结果、一条失败都没有」这个有效观测，不是「没量到」。绝不把 null 折成 0。 */
    toolFailRatio: typeof session.toolFailRatio === 'number' ? session.toolFailRatio : null,
    /* 每次工具调用平均返回字符数（整数，v1.83.0）：
     * 同一个 measureSession 在同一趟扫描里累加的正文块字数 ÷ tool/result 条数。
     * null = 没量到（空目录 / 本机解不动 zstd / 文件全读不到 / 超预算）**或一条 tool/result 都没有
     * （分母为 0）**；**0 会原样发出去** —— 那是「有结果、正文全是空串/纯图片」这个有效观测。
     * 本版起它也是**排序键**（插在 eventsPerCall 之后）：三份手抄表、中英文案、
     * 审计脚本的键数都已同步，由 test/logic.mjs 278 / 436 与 395 的文案尺子一起钉住。 */
    resultCharsPerCall: typeof session.resultCharsPerCall === 'number' ? session.resultCharsPerCall : null,
    /* 步骤耗时中位数（毫秒，v1.83.0；偶数个配对可能带 .5）：
     * 同一个 measureSession 里按 (turn, step) 配对 step/start → step/end 后的耗时中位数。
     * null = 没量到 / 一对都配不上（没有 step 事件，或只有 start 没有 end）/ 耗时全坏；
     * **0 会原样发出去** —— 那是「这一步真的在同一毫秒内结束」这个有效观测。 */
    stepMedianMs: typeof session.stepMedianMs === 'number' ? session.stepMedianMs : null,
    /* 每次工具调用平均带多少字参数（整数，v1.84.0，本版起也是排序键）：
     * 同一个 measureSession 在同一趟扫描里累加的 data.arguments 字数 ÷ tool/call 条数。
     * null = 没量到（空目录 / 本机解不动 zstd / 文件全读不到 / 超预算）**或一条 tool/call 都没有
     * （分母为 0）**；**0 会原样发出去** —— 那是「有调用、参数全是空串」这个有效观测。 */
    argsCharsPerCall: typeof session.argsCharsPerCall === 'number' ? session.argsCharsPerCall : null,
    /* 每条 assistant 消息平均多少字正文（整数，含 reasoning 块，v1.84.0，**不进排序键**：
     * 与 outputTokensPerMsg 双口径 |rho| 0.9173 / 0.8950，两个口径都超 0.8）：
     * 同一个 measureSession 里累加的 content[text|reasoning].text 字数 ÷ assistant/message 条数。
     * null = 没量到 / 一条 assistant/message 都没有；**0 会原样发出去**（有消息、正文全空）。 */
    asstCharsPerMsg: typeof session.asstCharsPerMsg === 'number' ? session.asstCharsPerMsg : null,
    /* 每条 assistant 消息平均多少 output token（整数，v1.84.0，**不进排序键**，理由见上）：
     * Σ data.usage.outputTokens ÷ assistant/message 条数。
     * null = 没量到 / 没有消息 / **一条带 usage 的消息都没有（输出量不可知）**；
     * usage 齐备而全 0 → **0 会原样发出去**。 */
    outputTokensPerMsg: typeof session.outputTokensPerMsg === 'number' ? session.outputTokensPerMsg : null,
    /* 每条 assistant 消息平均几个 stream 元素（2 位小数，v1.84.0，本版起也是排序键）：
     * Σ data.stream.length ÷ assistant/message 条数。
     * null = 没量到 / 没有消息 / **一条带 stream 数组的消息都没有**；
     * 有消息而 stream 全空 → **0 会原样发出去**。 */
    streamElsPerMsg: typeof session.streamElsPerMsg === 'number' ? session.streamElsPerMsg : null,
    /* 流式增量的 90 分位（整数毫秒，本版起也是排序键）：同一个 measureSession 在同一趟扫描里
     * 累出来的 dt 直方图上取最近秩 P90（dt = 流式块内相邻两段的间隔毫秒）。
     * null = 没量到（空目录 / 本机解不动 zstd / 文件全读不到 / 超预算）**或没有任何带 dt 的
     * 流式块，或 dt 全是 -1 哨兵**；**0 会原样发出去** —— 那是「相邻两段真的在同一毫秒到达」
     * 这个有效观测（实测 52116625 个 dt 值里 37988728 个就是 0）。 */
    streamP90Ms: typeof session.streamP90Ms === 'number' ? session.streamP90Ms : null,
    /* 流式增量的最大值（整数毫秒，本版，**不进排序键**：与 streamP90Ms 同源，两个口径的
     * 复核结论写在 SESSION_SORT_KEYS 的注释里）。null 与 0 的分工同上。 */
    streamMaxMs: typeof session.streamMaxMs === 'number' ? session.streamMaxMs : null,
    /* 读文件体量（文件总行数的会话中位数，本版起也是排序键）：同一个 measureSession 在同一趟
     * 扫描里收齐的 meta.totalLines 取中位数（报的是**文件总行数**，不是本次读了多少行）。
     * null = 没量到（空目录 / 本机解不动 zstd / 文件全读不到 / 超预算）**或一条带 totalLines 的
     * 结果都没有**；**0 会原样发出去** —— 那是「读到的文件都是 0 行」这个有效观测。 */
    readLinesMed: typeof session.readLinesMed === 'number' ? session.readLinesMed : null,
    /* 命令级失败率（4 位小数，本版，**只进响应**：分半信度 0.10，排序出来的是噪声）：
     * 有退出码的 shell 结果里 exitCode !== 0 的占比。null = 没量到 / **一条带退出码的
     * shell 结果都没有（分母为 0）**；**0 会原样发出去** —— 那是「量到了、一条命令都没失败」。 */
    shellFailRate: typeof session.shellFailRate === 'number' ? session.shellFailRate : null,
    /* 工具调用延迟中位数（毫秒，本版起也是排序键）：同一个 measureSession 里按 callId
     * 配对 tool/call → tool/result 后的耗时中位数（偶数个配对可能带 .5）。
     * null = 没量到 / 一对都配不上（没有工具调用，或结果都没带 callId）/ 耗时全坏；
     * **0 会原样发出去** —— 那是「这次调用在同一毫秒返回」这个有效观测。 */
    toolLatencyMedianMs: typeof session.toolLatencyMedianMs === 'number' ? session.toolLatencyMedianMs : null,
    /* reasoning 占比（4 位小数，本版起也是排序键）：带非空 reasoning 文本的
     * assistant/message 条数 ÷ assistant/message 条数。null = 没量到 / 一条消息都没有；
     * **0 会原样发出去** —— 那是「读到了消息、里面一条非空 reasoning 文本都没有」这个有效观测
     * （不是「没量到」）。口径为什么是「非空文本」而不是「有块」，见 reasoningShareOf。 */
    reasoningShare: typeof session.reasoningShare === 'number' ? session.reasoningShare : null,
    /* 这一行的统计到底算出来了没有（布尔，永远有值，不是 null）：
     *   true  = 字段是量出来的结论 —— toolCalls 的 0 就是真的 0 次调用；
     *   false = 超预算 / 本机解不动 .zstd / 解压失败，字段被 NO_STATS 顶成 null。
     * 用户按某个指标排序看到空白时靠它区分「真的是 0」与「没算」，
     * 而不是靠「某个字段是不是 null」去猜（records=null 有两种成因，猜不准）。 */
    statsReady: session.statsReady === true,
  }
}

/**
 * 枚举会话目录。根下每一层是「项目 hash」，再下一层才是会话目录；
 * 也容忍会话直接躺在根下（有会话文件才算，空目录不会被误判成会话）。
 */
function listSessionDirs(root) {
  let top
  try {
    top = readdirSync(root, { withFileTypes: true })
  } catch (error) {
    /* ENOENT = 会话根还不存在：刚装插件 / 这个项目还没跑过会话，是正常初始状态。
     * 它不是「有会话但读不到」—— 报 missing 会让客户端说「1 个会话目录读不到」，
     * 等于无中生有。但也不能假装一切正常：用 rootAbsent 单独说明「目录还没建」。
     * 其余错误（ENOTDIR 父路径是文件 / EACCES / EPERM …）才是真的读不到，照旧记 missing。 */
    if (error && error.code === 'ENOENT') return { list: [], missing: false, rootAbsent: true }
    return { list: [], missing: true, rootAbsent: false }
  }
  const list = []
  for (const entry of top) {
    if (!entry.isDirectory()) continue
    const dir = join(root, entry.name)
    const own = sessionFiles(dir)
    if (own.length) {
      list.push(makeSession(entry.name, '', dir, own))
      continue
    }
    let subs
    try {
      subs = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const sub of subs) {
      if (!sub.isDirectory()) continue
      const sessionDir = join(dir, sub.name)
      list.push(makeSession(sub.name, entry.name, sessionDir, sessionFiles(sessionDir)))
    }
  }
  return { list, missing: false, rootAbsent: false }
}

/** 第一条 user/message 的文本前 80 字；取不到就给 null（不编标题）。 */
function titleOf(record) {
  const data = record && record.data
  if (!data || typeof data !== 'object') return null
  const content = Array.isArray(data.content) ? data.content : []
  for (const part of content) {
    if (part && typeof part.text === 'string' && part.text.trim()) return part.text.trim().slice(0, 80)
  }
  if (typeof data.text === 'string' && data.text.trim()) return data.text.trim().slice(0, 80)
  return null
}

/**
 * 压缩节奏：看「整份磁盘历史」的 compaction/start seq，判断上下文是不是在失控。
 * 只认 compaction/start —— 每条压缩一定有一条 start，summary 可能缺；混进 summary/prune
 * 会把同一次压缩重复计数。阈值与客户端那一份冻结一致（改阈值等于两边打架）：
 *   ratio = 前一半平均间隔 / 后一半平均间隔；>=1.5 accelerating，<=0.67 slowing，否则 steady。
 * 语义：ratio > 1 = 后半程压缩更密 = 在加速（上下文失控的早期信号）。
 * 样本不足（count < 6）不下判断；乱序/重复输入先排序去重。
 */
function compactionRhythm(seqList) {
  const seqs = Array.isArray(seqList)
    ? Array.from(new Set(seqList.filter(n => typeof n === 'number' && Number.isFinite(n)))).sort((a, b) => a - b)
    : []
  const count = seqs.length
  if (count < 6) return { count, trend: 'unknown', ratio: null, firstAvg: null, secondAvg: null }
  const gaps = []
  for (let i = 0; i + 1 < seqs.length; i += 1) gaps.push(seqs[i + 1] - seqs[i])
  const half = Math.floor(gaps.length / 2)
  const mean = (arr) => arr.reduce((sum, v) => sum + v, 0) / arr.length
  const firstAvg = Math.round(mean(gaps.slice(0, half)))
  const secondAvg = Math.round(mean(gaps.slice(half)))
  // ratio 固定 1 位小数：两位不同长度的会话直接比才好读，也不给界面留长浮点尾巴
  const ratio = secondAvg > 0 ? Math.round(firstAvg / secondAvg * 10) / 10 : null
  let trend = 'unknown'
  if (ratio !== null) {
    if (ratio >= 1.5) trend = 'accelerating'
    else if (ratio <= 0.67) trend = 'slowing'
    else trend = 'steady'
  }
  return { count, trend, ratio, firstAvg, secondAvg }
}

/**
 * 压缩有效性：回答「压缩到底有没有用」，而不只是「压缩得多频繁」。
 *
 * 光看成功率会漏掉一个重要反例 —— 某会话压缩 100% 成功、节奏还在加速，看着「跟得上」，
 * 但每次切掉的 token 只有早期的一半不到（ratio 0.2）：机器在转，没有产出。
 * 这种「空转」（churning）只有把**成功率 + 节奏 + token 收益**三者合起来才判得出。
 *
 * 两个比值方向**相反，故意如此**，别顺手改：
 *   · tokenRatio = 第二次 / 第一次（本函数）→ 越大越健康（后切的比早切的多 = 收益在涨）
 *   · rhythm.ratio = 第一次 / 第二次（compactionRhythm）→ 越大越频繁（后半程间隔更短）
 * 两个数各自读起来都是「越大越好」，但注意它们不是同一个方向。
 *
 * 阈值与客户端那一份冻结一致（改阈值等于两边打架）：
 *   startCount < 6 → unknown；successRate < 0.7 → failing；tokenRatio === null → unknown；
 *   节奏 accelerating 且 tokenRatio < 0.7 → churning；tokenRatio >= 1.0 → healthy；否则 steady。
 * 优先级命中即止：成功率不达标（failing）不能被后面更细的判据抢走。
 */
function compactionEffectiveness(startList, tokenList, rhythm) {
  const starts = Array.isArray(startList)
    ? Array.from(new Set(startList.filter(n => typeof n === 'number' && Number.isFinite(n)))).sort((a, b) => a - b)
    : []
  const startCount = starts.length
  const tokens = Array.isArray(tokenList)
    ? tokenList.filter(n => typeof n === 'number' && Number.isFinite(n))
    : []
  const summaryCount = tokens.length
  // 「没发生」不是「失败」：一次压缩都没开始时成功率按 1 算，判据由 startCount < 6 去挡成 unknown
  const successRate = startCount > 0 ? Math.round(summaryCount / startCount * 100) / 100 : 1

  let firstTokens = null
  let secondTokens = null
  let tokenRatio = null
  // 少于 6 次就没有前后两半可比：null 是「样本不足」，不是「收益为 0」
  if (tokens.length >= 6) {
    const half = Math.floor(tokens.length / 2)
    const mean = (arr) => arr.reduce((sum, value) => sum + value, 0) / arr.length
    firstTokens = Math.round(mean(tokens.slice(0, half)))
    secondTokens = Math.round(mean(tokens.slice(half)))
    // 1 位小数：与 rhythm.ratio 一样，两位不同长度的会话直接比也好读
    tokenRatio = firstTokens > 0 ? Math.round(secondTokens / firstTokens * 10) / 10 : null
  }

  let verdict
  if (startCount < 6) verdict = 'unknown'
  else if (successRate < 0.7) verdict = 'failing'
  else if (tokenRatio === null) verdict = 'unknown'
  else if (rhythm && rhythm.trend === 'accelerating' && tokenRatio < 0.7) verdict = 'churning'
  else if (tokenRatio >= 1.0) verdict = 'healthy'
  else verdict = 'steady'

  return {
    successRate,
    tokenRatio,
    firstTokens,
    secondTokens,
    verdict,
    comparable: startCount >= 6 && tokenRatio !== null,
  }
}

/** 子 Agent 派发工具名：同一助手步里出现多个 = 并行派发，一个 = 串行。 */
const DISPATCH_TOOL_NAMES = new Set(['team_dispatch', 'subagent', 'subagent_fork'])
/** 阻塞等待工具：它不产生 tool/result，只能数调用次数（「空转率」不可测，这是替代口径）。 */
const WAIT_TOOL_NAME = 'wait_agent'

/**
 * 子 Agent 派发结构：回答「是并行派发还是串行派发」，只报客观事实，不做优劣判断。
 *
 * 关键洞察：同一助手步（turn:step）里的多个 dispatch = **并行派发**；一个 step 只派一个 = 串行。
 * 所以结构指标全部可测：派发总数、批次数、>1 的批次数（并行批次）、最大单批并发数、wait_agent 调用数。
 * 冻结口径（客户端读同一份，改公式等于两边打架）：
 *   parallelism = round(parallelBatches / batches × 100) 整数；count < 3 时仍照算，
 *   只是另给 comparable=false 说明样本不足（不自己把数字隐去）。
 *
 * 参数：dispatches 每项 { turn, step, name }（来自 tool/call 的 data）；
 *       waitCalls 是 wait_agent 的调用次数（由计数器传入，缺省 0）。
 * 缺 turn/step 的派发用 '?' 参与分组，**不丢弃**（count 仍要算上）。
 */
function subagentDispatchStats(dispatches, waitCalls = 0) {
  const list = Array.isArray(dispatches) ? dispatches : []
  const batches = new Map()
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue
    const turn = entry.turn === undefined || entry.turn === null || entry.turn === '' ? '?' : String(entry.turn)
    const step = entry.step === undefined || entry.step === null || entry.step === '' ? '?' : String(entry.step)
    const key = turn + ':' + step
    batches.set(key, (batches.get(key) || 0) + 1)
  }
  const count = Array.from(batches.values()).reduce((sum, size) => sum + size, 0)
  const waitCount = Number.isFinite(waitCalls) && waitCalls > 0 ? Math.floor(waitCalls) : 0
  // 0 次派发：比率是「不知道」，不是 0 —— 与 rhythm / effectiveness 同一条口径
  if (count === 0) {
    return {
      count: 0, batches: 0, parallelBatches: 0, parallelism: null, maxConcurrency: null,
      waitCalls: waitCount, waitPerDispatch: null, comparable: false,
    }
  }
  let parallelBatches = 0
  let maxConcurrency = 0
  for (const size of batches.values()) {
    if (size > 1) parallelBatches += 1
    if (size > maxConcurrency) maxConcurrency = size
  }
  return {
    count,
    batches: batches.size,
    parallelBatches,
    // 整数百分比：两位不同长度的会话直接比也好读
    parallelism: Math.round(parallelBatches / batches.size * 100),
    maxConcurrency,
    waitCalls: waitCount,
    // 1 位小数：不把 0.8333333 这种长浮点尾巴甩给界面
    waitPerDispatch: Math.round(waitCount / count * 10) / 10,
    comparable: count >= 3,
  }
}

/** 前缀扫描窗口（字符数）：事件行的 `"type":"X"` 必须落在这个窗口内才认。
 *  实测 20 个大会话 / 350440 行 / 1230MB：`"type":"X"` **100% 落在前 64 字符内**（0 例外，
 *  连 future 版本未知的 type 也一样 —— 判据是「type 键在不在窗口里」，不是白名单）。
 *  为什么是 64：行首 `{"type":"` 只占 9 个字符，最长的真实 type（tool/ptc-dispatch-start）
 *  也远短于 55，留足余量。窗口一旦漏掉真事件，统计会**静默变少** —— 所以
 *  test/apps-host.mjs 用「行首缩进 / 行首垫长内容 / 超长行」把边界钉住，改小这个值会红。 */
const HEAD_CHARS = 64

/** 逐行数记录：条数、tool/call、compaction/start，并抓第一条 user/message 当标题。 */
function makeCounter() {
  const acc = {
    records: 0,
    compactions: 0,
    toolCalls: 0,
    title: null,
    /* 用户消息条数（userMessageShare 的分子）：与标题同一次解析里数出来。
     * 标题只要第一条，条数要**全部** —— 所以这里不能再「抓到标题就停」（见下面的 line）。 */
    userMessages: 0,
    // 压缩节奏的原料：只收 compaction/start 的 seq（到 measureSession 末尾才折算成 rhythm，
    // 不塞回返回值 —— 200 个会话 × 700 个数字太大）
    compactionSeqs: [],
    // 压缩有效性的原料：每次压缩真正切掉的 tokens（compaction/summary 的 shadowedTokenCount）。
    // 连 seq 一起收：多文件拼接/乱序时行顺序不保证等于 seq 顺序，到 measureSession 末尾再排序。
    compactTokens: [],
    // 派发结构的原料：team_dispatch / subagent / subagent_fork 的 {turn, step, name}。
    // 到 measureSession 末尾才折算成 dispatch —— /sessions 的 200 条清单不需要这些原始数组。
    dispatchCalls: [],
    // wait_agent 只数次数：它不产生 tool/result，「空转率」不可测，别去配对。
    waitCalls: 0,
    /* 输入 token 累计（tokenInputPerEvent 的分子）：只认 data.usage.inputTokens 是真数字的记录。
     * 分子与分母（records）都来自这一趟扫描，不需要第二遍读盘。 */
    inputTokens: 0,
    /* 输出 token 累计（outputInputRatio 的分子）：与 inputTokens 同一趟、同一处累加，
     * 只认 data.usage.outputTokens 是真数字的记录（缺字段 / 字符串一律跳过，不当 0 记账）。 */
    outputTokens: 0,
    /* 工具名分布 Map<name, count>：toolEvenness 的原料，与 toolCalls 共用同一次解析。
     * 到 measureSession 末尾才折算成一个数，不把 Map 甩进 /sessions 的 200 条清单。 */
    toolNames: new Map(),
    /* 密度趋势的原料：每条 tool/call 的**事件下标**（从 0 数）。
     * 只存整数、每个调用一个，内存是 O(调用次数)；绝不把事件本身或整份 type 数组留在内存里
     * （最大会话 15000+ 条 / 30MB，留下任何按条计的东西都是白烧内存）。
     * 为什么不能边扫边数：中点 half = floor(n/2) 要等 n 定下来才知道，见 callDensityTrendOf。 */
    callPositions: [],
    /* 回合耗时的原料：turn/start 与 turn/end 的 {turn, time}。
     * 收成两个数组、到扫描末尾再配对 —— 多文件拼接时行顺序不保证等于 seq 顺序，
     * 边扫边算会把「先 end 后 start」的文件拼法算成配对失败。 */
    turnStarts: [],
    turnEnds: [],
    /* 重试原因的原料：每条 llm/retry 的 data.failure.code（字符串），没有 code 的记 null
     * （仍计入 total）。不写死枚举 —— 以后新增的 code 照样进 byCode。
     * llmRetries（v1.80.0）直接用这个数组的长度：**同一趟扫描**已经解析过每一条 llm/retry，
     * 不再为此读第二遍盘（大会话 30MB / 3 万行，第二遍是纯白烧）。 */
    retryCodes: [],
    /* 后台任务耗时的原料（jobDurationMs，v1.81.0）：同一趟扫描里把每条 job/settled 的
     * finishedAt - startedAt 就地累加，不存事件正文、也不为此再读一遍盘。
     * settled = 见过多少条 job/settled（用来区分「真的没跑过后台任务」与「跑了但时间戳不可用」）；
     * timed   = 其中时间戳合法、真的计入求和的有几条；ms = 合法耗时之和（整数毫秒）。 */
    jobSettled: 0,
    jobTimed: 0,
    jobMs: 0,
    /* 工具失败率的原料（toolFailRatio，v1.82.0）：totalResults = tool/result 条数（分母），
     * failResults = 其中 isError 的条数（分子）。与上面几条同一趟扫描、同一趟解析，
     * 不为此再读一遍盘（大会话 30MB / 3 万行，第二遍是纯白烧）。
     * ⚠️ 失败标记挂在 **data.message.isError** 上（实测真实落盘；data 顶层只有 data.error），
     * 由 resultIsError 认全几种写法 —— 别在这里另写一套判据。 */
    totalResults: 0,
    failResults: 0,
    /* 每次工具调用平均返回多少字（resultCharsPerCall，v1.83.0）的分子：该会话所有 tool/result
     * 的**返回正文块**字数之和。分母复用上面的 totalResults（tool/result 条数）—— 不另起一套
     * 「调用数」口径，否则同一个会话的两个比率会各算各的分母。
     * 只数 message.content 里 type:'text' 的块，不数 image 块（见 resultTextChars 的实测注释）。 */
    resultChars: 0,
    /* 一个推理步骤典型要多久（stepMedianMs，v1.83.0）的原料：step/start 与 step/end 的
     * { turn, step, time }。收成两个数组、到 measureSession 末尾再配对 —— 多文件拼接 / 乱序时
     * 扫码顺序不保证等于 seq 顺序，边扫边配会把「先 end 后 start」的拼法算成配对失败。 */
    stepStarts: [],
    stepEnds: [],
    /* 每次工具调用平均带多少字参数（argsCharsPerCall，v1.84.0）的分子：该会话所有 tool/call
     * 的 **data.arguments** 字符数之和。分母复用 toolCalls（同一条 tool/call 记录）——
     * 不另起「调用数」口径，否则同一个会话的两个比率会各算各的分母。
     * 实测（1352 个会话 / 128762 条 tool/call）参数 100% 挂在 data.arguments 的字符串上，
     * data.argsRaw / data.args 在 tool/call 上出现 0 次；由 toolArgsChars 认全几种写法，
     * 别在这里另写一套判据（本仓库被字段名坑过三次）。 */
    toolArgChars: 0,
    /* 工具调用延迟中位数（toolLatencyMedianMs）的原料：tool/call 与 tool/result 的
     * { id, time }。两边各收一个数组、到 measureSession 末尾再按 callId 配对 —— 与
     * stepMedianMs 同一条纪律：多文件拼接 / 乱序时扫码顺序不保证等于事件顺序，
     * 边扫边配会把「先 result 后 call」的拼法算成配对失败。
     * 只存两个小字段（callId 字符串 + 毫秒时间戳），不留任何正文；一条结果只配一次。 */
    toolCallTimes: [],
    toolResultTimes: [],
    /* reasoning 占比（reasoningShare）的分子：带**非空 reasoning 文本**的
     * assistant/message 条数。与 asstMessages 同一趟解析里数出来，不额外读盘。
     * ⚠️ 只数「有块」会量成「开关有没有开」：全量实测 114911 个 reasoning 块里
     * 41221 个的 text 是空串（占 35.9%），所以有块的会话占比中位数 0.986、
     * 43.3% 的会话正好是 1.0 —— 那接近恒定值，不是指标。见本文件 reasoningShareOf。 */
    asstReasonMsgs: 0,
    /* 三条 assistant/message 口径（asstCharsPerMsg / outputTokensPerMsg / streamElsPerMsg，
     * v1.84.0）的原料：与 usage.inputTokens 那一支**共用同一次解析**，不为这三个数再 parse
     * 一遍 3 万行的大会话。
     *   asstMessages  = assistant/message 条数（三条口径共用的分母）；
     *   asstChars     = type:'text' + type:'reasoning' 两种块的 text 字数之和
     *     （tool-call 块不是正文；图片/二进制块整块跳过）；
     *   asstOutTokens / asstUsageHits = data.usage.outputTokens 之和 / **带合法 usage 的消息条数**
     *     —— 分子分母分开记：有消息但一条 usage 都没有 = 不可知，不是 0；
     *   asstStreamEls / asstStreamHits = data.stream 数组长度之和 / **带 stream 数组的消息条数**。 */
    asstMessages: 0,
    asstChars: 0,
    asstOutTokens: 0,
    asstUsageHits: 0,
    asstStreamEls: 0,
    asstStreamHits: 0,
    /* 流式延迟族（本版）的原料：data.stream 里**带 dt 数组**的元素。
     * 实测（1370 个会话 / 967679 行 / 123232 条 assistant/message）：stream 元素有三种形状 ——
     *   {type:'chunk', time, chunk}                             797297 个（只有绝对时间，**没有 dt**）
     *   {type:'text-chunks'|'reasoning-chunks', texts, time0, dt} 105000 个
     *   {type:'tool-call-chunks', args, time0, dt}               129177 个
     *   dt[i] = 第 i 段到第 i+1 段的**间隔毫秒**，time0 = 第 0 段的时间戳（dt 长度 = 段数 - 1）。
     *   实测 time0 + Σdt 落在该块末尾（例：time0 1796970672224、Σdt 79、消息最后一个 chunk 1796970672303）。
     * ⚠️ **dt 里有 -1 哨兵**：全量 52116625 个 dt 值里只有 7 个，且最小负值就是 -1（没有别的负数）
     *   —— 上一版记的「dt 含 -1 哨兵」核实为真，按 >= 0 过滤（与 stepMedianMs / toolLatencyMedianMs
     *   的「负耗时是坏数据，不参与也不夹成 0」同一条纪律）。
     * 只留「值 → 次数」的直方图：把「大会话上百万个 dt 值」压成「不同取值个数」这一档
     * （与 toolNames 同一条纪律）—— 不留原始值、也不留每个元素的 dt[0]
     * （流式延迟族最终只收 P90 这一个切面；被否掉的两个切面见 SESSION_SORT_KEYS 的注释）。 */
    streamDtHist: new Map(),
    streamDtValues: 0,
    /* 读文件体量（readLinesMed）的原料：每条 tool/result 报的**文件总行数**（meta.totalLines）。
     * 只收有限非负数、每条只要一个数 —— 平均一个会话 5.6 条，比留正文便宜几个数量级；
     * 到 measureSession 末尾取中位数就丢，绝不进 /sessions 的 200 条清单（与 stepMedianMs /
     * toolLatencyMedianMs 同一支：原始观测只活在这一次测量里）。 */
    readTotalLines: [],
    /* 命令级失败率（shellFailRate）的原料：带 meta.opsShell.exitCode 的 tool/result 条数（分母）
     * 与其中 exitCode !== 0 的条数（分子）。同一趟扫描里就地累加两个整数，不留逐条记录 ——
     * 这个指标只问「比例」，没有「哪一条失败」的用途（后者在 /history 的事件流里）。
     * ⚠️ 分母只数**有退出码**的结果（见 shellExitCodeOf）：pwsh 的 28434 条结果一条都没有
     * exitCode，按工具名判会把它们当成功塞进分母。 */
    shellResults: 0,
    shellFailures: 0,
    carry: '',
    line(line) {
      /* records 的口径是「非空行」，**不能变**。大行上 line.trim() 会复制整个字符串
       * （实测最长 173037 字符），所以只在必要时 trim：事件行以 '{' 开头是常态
       * （350440 行里 0 例外），此时 trim 不改变行首，差别只剩行尾空白 —— 前缀闸门看不见
       * 它、JSON.parse 也容忍它，与 trim 后逐字节等价。其它行（空行 / 纯 \r / 带前导
       * 空白的坏行）照旧 trim，一行不差。 */
      const text = line.charCodeAt(0) === 0x7b ? line : line.trim()
      if (!text) return
      acc.records += 1
      /* 一次前缀扫描取代 8 次全文扫描（见 HEAD_CHARS）：8 个 includes() 要把 1230MB 各扫
       * 一遍，实测多花约 4.9 秒（20 个大会话全量统计 15.1s → 10.2s），是 8 秒预算里唯一
       * 靠「少扫字节」就能拿回来的部分。前缀闸门只会**更窄**（少解析正文里恰好含关键字的
       * 无关行），真正的判据一直是解析后的 record.type，统计口径因此不变。
       * 多分支同时命中的行实测只占 2.6%（2339 / 90682），所以不值得为「一行只解析一次」
       * 重写成分派表 —— 收益上限 0.6%，见上方「这一段 CPU 为什么不再优化」。 */
      const head = text.length > HEAD_CHARS ? text.slice(0, HEAD_CHARS) : text
      if (head.includes('tool/call')) {
        try {
          const record = JSON.parse(text)
          if (record.type === 'tool/call') {
            acc.toolCalls += 1
            // 事件下标（0 基）：acc.records 刚在上面 +1，所以减 1 就是这一条在序列里的位置。
            // 坏 JSON 行也占一个位置（它确实是一条事件），与 records 的口径一致。
            acc.callPositions.push(acc.records - 1)
            // 派发结构与 toolCalls 共用同一次解析：多解析一遍等于把 3 万行再走一次
            const data = record.data
            const toolName = data && typeof data.name === 'string' ? data.name : ''
            // 只收真名字：缺 name 的 tool/call 不进分布，也不发明一个 '' 桶冒充一种工具
            if (toolName) acc.toolNames.set(toolName, (acc.toolNames.get(toolName) || 0) + 1)
            /* 参数字数（argsCharsPerCall，v1.84.0）与派发结构共用这次解析：一条调用一条地加，
             * 不留参数正文（大会话 30MB，留下任何按条计的正文都是白烧内存）。 */
            acc.toolArgChars += toolArgsChars(record)
            /* 工具调用延迟的 start 端：只收 callId 与时间戳都合法的记录（缺一个就配不上，
             * 不许猜 —— 与 resultTextChars / stepMedianMs 同一条纪律）。 */
            if (typeof record.time === 'number' && Number.isFinite(record.time)) {
              const callId = callIdOf(data)
              if (callId) acc.toolCallTimes.push({ id: callId, time: record.time })
            }
            if (DISPATCH_TOOL_NAMES.has(toolName)) {
              acc.dispatchCalls.push({ turn: data.turn, step: data.step, name: toolName })
            } else if (toolName === WAIT_TOOL_NAME) {
              acc.waitCalls += 1
            }
          }
        } catch { /* 半行/坏 JSON：不计数，也不让整条清单失败 */ }
      }
      // 一次前缀判断同时覆盖 start 与 summary（都是 compaction/ 前缀），命中才解析
      if (head.includes('compaction/')) {
        try {
          const record = JSON.parse(text)
          if (record.type === 'compaction/start') {
            acc.compactions += 1
            if (typeof record.seq === 'number') acc.compactionSeqs.push(record.seq)
          } else if (record.type === 'compaction/summary') {
            // 只收真数字：缺 shadowedTokenCount 的 summary 跳过，不当 0 记账
            const data = record && record.data
            if (data && typeof data.shadowedTokenCount === 'number' && Number.isFinite(data.shadowedTokenCount)) {
              acc.compactTokens.push({
                seq: typeof record.seq === 'number' ? record.seq : null,
                tokens: data.shadowedTokenCount,
              })
            }
          }
        } catch { /* 同上 */ }
      }
      // turn/ 一次前缀判断同时覆盖 start 与 end（turn/error 也会进来，靠 type 判断挡掉）
      if (head.includes('turn/')) {
        try {
          const record = JSON.parse(text)
          const data = record && record.data
          if (record && typeof record.time === 'number' && data && typeof data.turn === 'number') {
            if (record.type === 'turn/start') acc.turnStarts.push({ turn: data.turn, time: record.time })
            else if (record.type === 'turn/end') acc.turnEnds.push({ turn: data.turn, time: record.time })
          }
        } catch { /* 半行/坏 JSON：不计数，也不让整条清单失败 */ }
      }
      /* 输入 token：token 字段不在 data.* 下，而在 **data.usage.***（inputTokens / outputTokens /
       * totalTokens / cacheReadTokens）。
       * 闸门不能再是全文 includes('usage')（这个词只在行尾的 data.usage 上，前缀看不见），
       * 所以按**携带 data.usage 的记录类型**认：assistant/message 与 compaction/summary。
       * 依据（20 个大会话 / 350440 行 / 1230MB 实测）：全文含 'usage' 且真能累加的行共 48482 条，
       * 44999 条是 assistant/message、3483 条是 compaction/summary，**其它 type 0 条** —— 没有漏。
       * 这是本文件唯一一处「闸门语义收窄」，换来的是不必再为这一个词扫全行；
       * 将来若 DSH 把 usage 挂到第三种记录类型上，这里必须补上（否则 token 会静默少算）。
       * 只收有限数：字符串 / 缺失 / null 一律跳过这一条，不当 0 记账（否则分子被悄悄调小）。 */
      if (head.includes('assistant/message') || head.includes('compaction/summary')) {
        try {
          const record = JSON.parse(text)
          const data = record && typeof record === 'object' ? record.data : null
          const usage = data && typeof data === 'object' ? data.usage : null
          if (usage && typeof usage === 'object') {
            if (Number.isFinite(usage.inputTokens)) acc.inputTokens += usage.inputTokens
            if (Number.isFinite(usage.outputTokens)) acc.outputTokens += usage.outputTokens
          }
          /* 三条 assistant/message 口径（asstCharsPerMsg / outputTokensPerMsg / streamElsPerMsg，
           * v1.84.0）与上面那个 usage 分支**共用同一次解析** —— 都是同一条记录的属性，
           * 再 parse 一遍等于把 3 万行白走一次。
           * 必须自己判 type：上面那个闸门也放 compaction/summary 进来（它们的 usage 同样要累加）。 */
          if (record && record.type === 'assistant/message') {
            acc.asstMessages += 1
            acc.asstChars += asstTextChars(record)
            const outTokens = asstOutputTokens(record)
            if (outTokens !== null) {
              acc.asstOutTokens += outTokens
              acc.asstUsageHits += 1
            }
            const streamArr = asstStreamArray(record)
            if (streamArr !== null) {
              acc.asstStreamEls += streamArr.length
              acc.asstStreamHits += 1
              /* 流式延迟族（本版）与 streamElsPerMsg **共用同一次取数组**：
               * 元素里带 dt 数组的，把每个 >= 0 的间隔记进直方图 ——
               * 不为它再 parse 一遍记录（大会话 3 万行，第二遍是纯白烧）。
               * -1 哨兵与其它负值在这里就剔掉（实测只有 -1，共 7 个）。 */
              for (const el of streamArr) {
                const dt = el && typeof el === 'object' && Array.isArray(el.dt) ? el.dt : null
                if (!dt) continue
                for (const gap of dt) {
                  if (typeof gap !== 'number' || !Number.isFinite(gap) || gap < 0) continue
                  acc.streamDtHist.set(gap, (acc.streamDtHist.get(gap) || 0) + 1)
                  acc.streamDtValues += 1
                }
              }
            }
            /* reasoning 占比（reasoningShare）的分子：这条消息里**非空 reasoning 文本**的
             * 字数 > 0 才算「有推理正文」；「有块但 text 是空串」不算（实测占 35.9% 的块）。 */
            if (reasoningTextChars(record) > 0) acc.asstReasonMsgs += 1
          }
        } catch { /* 半行/坏 JSON：不计数，也不让整条清单失败 */ }
      }
      // 重试原因：与 turns 同一次流式扫描、同一趟解析，不为此再读一遍会话文件（大会话 30MB）
      if (head.includes('llm/retry')) {
        try {
          const record = JSON.parse(text)
          if (record && record.type === 'llm/retry') {
            const failure = record.data && record.data.failure
            const code = failure && typeof failure.code === 'string' && failure.code ? failure.code : null
            acc.retryCodes.push(code)
          }
        } catch { /* 半行/坏 JSON：不计数，也不让整条清单失败 */ }
      }
      /* 后台任务耗时（jobDurationMs，v1.81.0）：每条 job/settled 的 finishedAt - startedAt
       * 就地累加 —— 与 llm/retry 同一次流式扫描、同一趟解析，不为这一个数再读一遍 30MB 的会话。
       * startedAt / finishedAt 是 **epoch 毫秒数字**：任一个不是有限数字就跳过这一条
       * （缺字段 / 字符串 / null 一律跳过，绝不当 0 记账）；finishedAt < startedAt 是时钟回拨，
       * 同样跳过 —— 否则求和会被一条负值悄悄拉小。 */
      if (head.includes('job/settled')) {
        try {
          const record = JSON.parse(text)
          if (record && record.type === 'job/settled') {
            const data = record.data && typeof record.data === 'object' ? record.data : null
            const startedAt = data ? data.startedAt : undefined
            const finishedAt = data ? data.finishedAt : undefined
            acc.jobSettled += 1
            if (typeof startedAt === 'number' && Number.isFinite(startedAt)
              && typeof finishedAt === 'number' && Number.isFinite(finishedAt)
              && finishedAt >= startedAt) {
              acc.jobMs += finishedAt - startedAt
              acc.jobTimed += 1
            }
          }
        } catch { /* 半行/坏 JSON：不计数，也不让整条清单失败 */ }
      }
      /* 工具结果（toolFailRatio，v1.82.0）：只数条数与 isError，不存结果正文。
       * 与上面几条同一趟流式扫描 —— 每行先过前缀闸门（head.includes('tool/result')），命中才 parse。
       * ⚠️ 分母是 **tool/result 条数**，不是 tool/call 条数：一次调用若根本没产生结果
       * （进程被杀 / 客户端断开），它不进入分母 —— 那是「没观测到底」，不是「成功」。
       * isError 的判据统一走 resultIsError（认 data.message.isError / data.isError / data.error 等），
       * 当年只看 data.isError 曾把 1408 条真失败全判成 false。 */
      if (head.includes('tool/result')) {
        try {
          const record = JSON.parse(text)
          if (record && record.type === 'tool/result') {
            acc.totalResults += 1
            if (resultIsError(record)) acc.failResults += 1
            /* 返回字数（resultCharsPerCall，v1.83.0）与失败计数共用这次解析：
             * 分子只数正文 text 块，一条结果一条地加，不存正文（大会话 30MB 不留正文副本）。 */
            acc.resultChars += resultTextChars(record)
            /* 读文件体量（readLinesMed，本版）与失败计数共用这次解析：只收 meta.totalLines
             * 是真数字的结果（实测 7675 条，全部来自 read）。它报的是**文件总行数**，
             * 不是本次读了多少行 —— 见 readTotalLinesOf 的实测注释。 */
            const totalLines = readTotalLinesOf(record)
            if (totalLines !== null) acc.readTotalLines.push(totalLines)
            /* 命令级失败率（shellFailRate，本版）同理：分母 = **有退出码**的 shell 结果条数，
             * 分子 = 其中 exitCode !== 0 的条数。判据是 meta.opsShell 这个字段，不是工具名
             *（pwsh 同期 28434 条结果 0 条带它）—— 见 shellExitCodeOf 的实测注释。 */
            const exitCode = shellExitCodeOf(record)
            if (exitCode !== null) {
              acc.shellResults += 1
              if (exitCode !== 0) acc.shellFailures += 1
            }
            /* 工具调用延迟的 end 端：与上面同一趟解析，只收 callId + 时间戳都合法的记录。
             * 结果没有自己的「调用时间」，配不上的结果**不进中位数分母** ——
             * 它是「没观测到这次调用」，不是「0 毫秒」。 */
            if (typeof record.time === 'number' && Number.isFinite(record.time)) {
              const callId = callIdOf(record.data)
              if (callId) acc.toolResultTimes.push({ id: callId, time: record.time })
            }
          }
        } catch { /* 半行/坏 JSON：不计数，也不让整条清单失败 */ }
      }
      /* 步骤耗时（stepMedianMs，v1.83.0）：step/start 与 step/end 的 (turn, step, time)。
       * 与上面几条同一趟流式扫描，命中前缀 'step/' 才解析（前缀判断只看行首 64 字符）。
       * 只收三个字段都合法的记录：缺 time / turn / step 的跳过（全量实测 1352 个会话
       * 244615 条 step 记录里缺字段的 0 条，但真到了也不许编造）。
       * 配对**不在扫描时做**：扫码顺序 ≠ seq 顺序（多文件 / 乱序），到 measureSession 末尾再配。 */
      if (head.includes('step/')) {
        try {
          const record = JSON.parse(text)
          const data = record && typeof record === 'object' ? record.data : null
          if (record && typeof record.time === 'number' && data && typeof data === 'object'
            && typeof data.turn === 'number' && typeof data.step === 'number') {
            const item = { turn: data.turn, step: data.step, time: record.time }
            if (record.type === 'step/start') acc.stepStarts.push(item)
            else if (record.type === 'step/end') acc.stepEnds.push(item)
          }
        } catch { /* 半行/坏 JSON：不计数，也不让整条清单失败 */ }
      }
      /* user/message 一次解析喂两个用途：标题（只要第一条）与条数（userMessageShare 的分子，
       * 需要全部）—— 所以**不能**再像以前那样「抓到标题就短路」，否则分子最多只能数到 1。
       * 先做前缀判断，只有可能命中才 parse（巨型会话 3 万行不能每行都解析）。 */
      if (head.includes('user/message')) {
        try {
          const record = JSON.parse(text)
          if (record && record.type === 'user/message') {
            acc.userMessages += 1
            if (acc.title === null) acc.title = titleOf(record)
          }
        } catch { /* 半行/坏 JSON：不计数；它仍占一个 records 位置，与 records 的口径一致 */ }
      }
    },
    feed(text) {
      /* carry 为空是**常态**：帧边界几乎总落在换行之后（实测本机 46307 帧里 carry 非空 0 次），
       * 所以 `(carry + text)` 绝大多数时候是在拼一个空串。直接切 text，结果与拼接后切分
       * **逐字相同**（前面没有任何残留字符）。
       * 诚实记账：实测这条省下的时间在噪声内（500MB 文本上 old/new/none 三个变体各约 190ms，
       * 差 < 3ms）—— 留着是因为它零风险，且原理上少一次整帧拷贝。别把它当性能来源。 */
      const joined = acc.carry ? acc.carry + text : text
      const parts = joined.split('\n')
      acc.carry = parts.pop() ?? ''
      // 防御：坏文件里整份没有换行时，不要把几十 MB 攒在 carry 里
      if (acc.carry.length > 4 * 1024 * 1024) {
        parts.push(acc.carry)
        acc.carry = ''
      }
      for (const line of parts) acc.line(line)
    },
  }
  return acc
}

/** 解压一个多帧 zstd 文件；碰到预算耗尽或无法恢复的帧返回 false。 */
async function feedZstd(filePath, deadline, counter) {
  let buffer
  try {
    buffer = await readFile(filePath)
  } catch {
    return false
  }
  const starts = []
  for (let at = buffer.indexOf(ZSTD_MAGIC, 0); at >= 0; at = buffer.indexOf(ZSTD_MAGIC, at + 4)) starts.push(at)
  if (!starts.length) return false
  let index = 0
  let frames = 0
  /* Date.now() 实测 49ns/次。内层是**帧边界重试**：正常文件第一次就 break，所以那里的取值
   * 每帧都白跑一次。本机真实盘前 200 个会话共 85387 帧（230MB 压缩）→ 省掉这一半是 8.5 万次
   * 取值、**约 4ms**（8 秒预算的 0.05%）。也就是说这项改动测不出来，别指望它救 8 秒预算 ——
   * 真正的耗时在解压（~62%）与 JSON.parse（~34%），见同目录的实测记录。
   * **帧开始前那次绝不稀疏**（见外层 while）：预算判断的主力留在帧边界，
   * 超时最迟在一帧后发现，与改动前的粒度完全一致。 */
  let tick = 0
  while (index < starts.length) {
    if (Date.now() > deadline) return false
    const start = starts[index]
    let end = index
    let text = null
    while (end < starts.length) {
      if (((++tick) & 31) === 0 && Date.now() > deadline) return false
      const stop = end + 1 < starts.length ? starts[end + 1] : buffer.length
      try {
        text = zstdDecompress(buffer.subarray(start, stop)).toString('utf8')
        break
      } catch {
        end += 1 // 魔数出现在压缩数据里 / 帧被截断：把下一段并进来重试
      }
    }
    if (text === null) return false
    counter.feed(text)
    index = end + 1
    // 解压是同步的：每 64 帧让出一次事件循环，8 秒预算不能把 Host 堵死
    if ((++frames & 63) === 0) await new Promise((done) => setImmediate(done))
  }
  return true
}


/* ===== 完整历史：把原始 JSONL 记录映射成面板能直接消费的 ConversationNode =====
 * 为什么需要：浏览器半边只读得到 legacy.nodes 的当前窗口（那个 107 次压缩的会话
 * 只有 276 行），而磁盘上其实有 3 万多条。数据一直都在，差的只是「浏览器拿不到磁盘」。
 * 这里只做映射，不做截断 —— 分页由 feedHistory 负责。 */

/** 从 message 记录里拼文本块（user/assistant 共用）。 */
function blocksOf(record) {
  const data = record && record.data ? record.data : {}
  const message = data.message && typeof data.message === 'object' ? data.message : data
  const content = Array.isArray(message.content) ? message.content : []
  const blocks = []
  for (const part of content) {
    if (!part || typeof part !== 'object') continue
    if (part.type === 'text' && typeof part.text === 'string' && part.text) {
      blocks.push({ kind: 'text', text: part.text })
    }
  }
  return blocks.length ? blocks : null
}

/** tool/result 的 isError：DSH 有几种写法，逐个认，别漏。
 *  实测真实落盘：失败结果挂在 data.message.isError 上（顶部同时有个 data.error）；只看 data.isError 会全判 false。 */
function resultIsError(record) {
  const data = record && record.data ? record.data : {}
  const message = data.message && typeof data.message === 'object' ? data.message : null
  if (data.isError === true) return true
  if (message && message.isError === true) return true
  if (data.error != null) return true
  if (data.result && data.result.isError === true) return true
  return false
}

/**
 * 一条 tool/result 报出的**文件总行数**（readLinesMed 的原料）。
 *
 * ⚠️ 在 **data.meta.totalLines** 上（实测全量：7675 条 tool/result 带它，**全部**来自 `read`
 * 工具的返回；其它任何工具的 `data.meta` 都没有这个键）。
 * **它是「文件总行数」，不是「本次读了多少行」** —— 这是本指标唯一的语义陷阱，
 * 已用 offset > 1 的记录核实（例：offset 2860 / lines 120 / totalLines 3226；
 * 全量 7675 条里 5678 条 lineCount < totalLines、1997 条等于（整文件一次读完）、
 * **0 条** lineCount > totalLines）。所以它量的是「这个会话读的文件有多大」，
 * 不是「这个会话读了多少」—— 后者会把单次窗口读的量当成文件规模，正是要避免的混淆。
 * 只收有限非负数（负数 / 字符串 / null 一律不算这一条观测，返回 null）；0 行是**有效观测**
 * （读了一个空文件），由调用方保留 —— 铁律：真的 0 就是 0，不是 null。
 */
function readTotalLinesOf(record) {
  const data = record && record.data && typeof record.data === 'object' ? record.data : null
  const meta = data && data.meta && typeof data.meta === 'object' ? data.meta : null
  if (!meta) return null
  const total = meta.totalLines
  if (typeof total !== 'number' || !Number.isFinite(total) || total < 0) return null
  return total
}

/**
 * 一条 shell 结果的**退出码**（shellFailRate 的原料）。
 *
 * ⚠️ 在 **data.meta.opsShell.exitCode** 上，形状是 { exitCode: <数字> }：
 * 全量实测 **30474 条**带它，**全部**来自 ops_bash 的返回；exitCode 取值只有两种 ——
 * 0（29635 条）与非 0（839 条），**零 null、零缺失**。
 * ⚠️ **判据是字段，不是工具名**：同期的 `pwsh` 工具 28434 条结果里带 opsShell 的是 **0 条**
 * （它的 data.meta 只有 { cwd }）。按「工具名是 ops_bash / pwsh 就算 shell」去判，
 * 会把 2.8 万条「没观测到退出码」的调用塞进分母、并默认它们成功 —— 那是伪造。
 * 同理 `bash` / `bash_fallback` 这两个旧名字的结果也不带 exitCode（它们全部 isError）。
 * 没有 opsShell / exitCode 不是有限数字 → 返回 null（这一条不进分母）。
 */
function shellExitCodeOf(record) {
  const data = record && record.data && typeof record.data === 'object' ? record.data : null
  const meta = data && data.meta && typeof data.meta === 'object' ? data.meta : null
  const shell = meta && meta.opsShell && typeof meta.opsShell === 'object' ? meta.opsShell : null
  if (!shell) return null
  const code = shell.exitCode
  if (typeof code !== 'number' || !Number.isFinite(code)) return null
  return code
}

/**
 * 一条 tool/result 的**返回正文**有多少字符（resultCharsPerCall 的分子，v1.83.0）。
 *
 * ⚠️ 正文在 **data.message.content[] 里 type:'text' 的块上**，不在 data.result /
 * data.content / data.text —— 这三个路径是「猜出来的」，本文件被字段名坑过两次，所以去盘上穷举过：
 * 全量实测（1352 个会话 / 128762 条 tool/result）**每一条**都带 data.message.content，
 * 且**每一条**至少有一个 type:'text' 块；data.result / data.content / data.text 三个路径
 * 在 tool/result 上出现 **0 次**（data.result 只在 resultIsError 里当对象看 isError）。
 *
 * 只数 text 块的字数，**不数 image 块**（实测 1595 个 image 块，形状是
 * { type:'image', attachment:{ attachmentId, mediaType, name } } —— 附件引用，不是正文）。
 * 铁律要求「清空二进制/图片内容」：即使将来把 base64 直接塞进 image 块，它也**不是**
 * 「返回了多少字」，按块类型整块跳过；text 块里最长一条实测 58044 字符，属于真文本，
 * 不封顶（封顶会把「长输出的会话」压成同一个数，正好削掉这个维度要量的那点差异）。
 * 没有 text 块（纯图片结果）→ 0 字，但**该条仍进分母**：它是一次调用，只是没返回文字。
 */
function resultTextChars(record) {
  const data = record && record.data ? record.data : null
  const message = data && data.message && typeof data.message === 'object' ? data.message : null
  const content = message && Array.isArray(message.content) ? message.content : null
  if (!content) return 0 // 无正文 = 0 字（不是 null：这一条结果确实存在）
  let chars = 0
  for (const part of content) {
    if (!part || typeof part !== 'object') continue
    if (part.type === 'text' && typeof part.text === 'string') chars += part.text.length
  }
  return chars
}

/**
 * 一条 tool/call 的**参数字符数**（argsCharsPerCall 的分子，v1.84.0）。
 *
 * ⚠️ 参数在 **data.arguments 的字符串上** —— 本文件被字段名坑过三次，所以去盘上穷举过：
 * 全量实测（1352 个会话 / 128762 条 tool/call）**每一条**都带 data.arguments 字符串，
 * data.argsRaw / data.args / data.input / data.parameters 在 tool/call 上出现 **0 次**。
 * 判据与 client 的 toolArgsRaw 同源（argsRaw / arguments / args / 对象兜底），
 * 只写一遍 —— 界面上显示的参数与这里量的字数必须是同一份。
 * 缺失 → 0 字，但**该条仍进分母**：它是一次调用，只是没带参数。
 * 直接把对象 stringify 成参数正文（toolArgsRaw 就是这么兜底的），算的是「线上那份 JSON 多长」。
 */
function toolArgsChars(record) {
  const data = record && record.data && typeof record.data === 'object' ? record.data : null
  if (!data) return 0
  if (typeof data.argsRaw === 'string') return data.argsRaw.length
  if (typeof data.arguments === 'string') return data.arguments.length
  if (typeof data.args === 'string') return data.args.length
  if (data.args != null) {
    const text = safeStringify(data.args)
    return typeof text === 'string' ? text.length : 0
  }
  return 0
}

/**
 * 一条 assistant/message 的**正文字符数**（asstCharsPerMsg 的分子，v1.84.0）。
 *
 * ⚠️ 正文在 **data.message.content[] 里 type:'text' 与 type:'reasoning' 两种块的 text 上**
 * （全量实测 3070 条 assistant/message：text 470 块 / reasoning 2964 块 / tool-call 3307 块，
 * 块上只有 { type, text } 两个键，没有别的写法；data.result / data.content / data.text
 * 在 assistant/message 上出现 0 次）。
 * **reasoning 块必须算进来**：只说出口的那几个字（纯 text 块）丢掉了模型真正的产出量，
 * 实测把 reasoning 排除后每会话均值从 ~1400 字掉到 ~54 字，区分度大幅退化。
 * tool-call 块**不是正文**（它的 arguments 已经算进 argsCharsPerCall）——整块跳过，
 * 否则同一份参数会被两个指标各数一遍。图片块同理整块跳过（铁律：清空二进制/图片内容）。
 * 没有 content（坏记录）→ 0 字，但**该条仍进分母**：它是一条消息，只是正文为空。
 */
function asstTextChars(record) {
  const data = record && record.data && typeof record.data === 'object' ? record.data : null
  const message = data && data.message && typeof data.message === 'object' ? data.message : null
  const content = message && Array.isArray(message.content) ? message.content : null
  if (!content) return 0
  let chars = 0
  for (const part of content) {
    if (!part || typeof part !== 'object') continue
    if ((part.type === 'text' || part.type === 'reasoning') && typeof part.text === 'string') {
      chars += part.text.length
    }
  }
  return chars
}

/**
 * 一条 assistant/message 里**非空 reasoning 文本**的字数（reasoningShare 的判据原料）。
 *
 * 为什么不是「有没有 reasoning 块」：全量实测（1366 个会话 / 123060 条 assistant/message /
 * 114911 个 reasoning 块）**41221 个块的 text 是空串**（35.9%），只有 1 个会话「有块但一条非空都没有」。
 * 于是「有块的消息占比」中位数 0.986、43.3% 的会话正好 1.0 —— 它量的是「reasoning 开关开没开」，
 * 不是「用了多少」，那接近恒定值（恒定值不是指标）。
 * 只数 reasoner 真正吐出正文的那部分：text 是字符串且 trim 后非空。
 * 空白串（实测 0 个）与空串同等看待 —— 它们都不算「有推理正文」。
 * 与 asstTextChars 一样整块跳过 tool-call / image 块：它们不是推理正文。
 */
function reasoningTextChars(record) {
  const data = record && record.data && typeof record.data === 'object' ? record.data : null
  const message = data && data.message && typeof data.message === 'object' ? data.message : null
  const content = message && Array.isArray(message.content) ? message.content : null
  if (!content) return 0
  let chars = 0
  for (const part of content) {
    if (!part || typeof part !== 'object') continue
    if (part.type === 'reasoning' && typeof part.text === 'string' && part.text.trim()) chars += part.text.length
  }
  return chars
}

/**
 * 一条 assistant/message 的 **output token 数**（outputTokensPerMsg 的分子，v1.84.0）。
 *
 * ⚠️ 在 **data.usage.outputTokens** 上（实测 3070/3070 条 assistant/message 都是 data.usage；
 * data.message.usage / record.usage 两个路径出现 0 次 —— 别按名字猜 0 次）。
 * 只收有限非负数：缺字段 / 字符串 / null / 负数一律返回 **null**（这一条没量到），
 * 由调用方把「带 usage 的消息条数」单独记 —— 有消息但一条 usage 都没有是**不可知**，
 * 不是「0 个 token」（给 0 会把输出量静默调小）。
 */
function asstOutputTokens(record) {
  const data = record && record.data && typeof record.data === 'object' ? record.data : null
  const usage = data && data.usage && typeof data.usage === 'object' ? data.usage : null
  if (!usage) return null
  const tokens = usage.outputTokens
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens < 0) return null
  return tokens
}

/**
 * 一条 assistant/message 的 **stream 元素个数**（streamElsPerMsg 的分子，v1.84.0）。
 *
 * ⚠️ 在 **data.stream 的数组长度**上（实测 3070/3070 条 assistant/message 都带数组，
 * 元素是 { type:'chunk', time, chunk } / { type:'text-chunks', time0, index, dt, texts }
 * 这类对象，一条消息 5~20 个；data.message.stream / record.stream 出现 0 次）。
 * 「元素个数」不是「字符串长度」：把数组当字符串量会把整个 JSON 的长度算进去。
 * 没有 stream 数组（坏记录）→ **null**（这一条没量到），空数组 → 真实的 0。
 */
function asstStreamArray(record) {
  const data = record && record.data && typeof record.data === 'object' ? record.data : null
  return data && Array.isArray(data.stream) ? data.stream : null
}

/* 取数组的那一步单独拆出来，是为了让**流式延迟族**（streamP90Ms / streamMaxMs）与
 * streamElsPerMsg 共用同一次取值 —— 后者要多一个「数组长度」，各写一遍等于同一份判断有两份实现。
 * 返回值契约不变：没有 stream 数组 → null（这一条没量到），空数组 → 0（真实的 0）。 */
function asstStreamEls(record) {
  const stream = asstStreamArray(record)
  return stream ? stream.length : null
}

/**
 * 一次工具调用的 callId。实测真实落盘：
 *  - tool/call 带 data.callId；
 *  - tool/result **没有** data.callId，只有 data.toolCallId 与 data.message.source.callId；
 *  - data.id 是消息 id、不是 callId —— 拿它当配对键会把每条结果都配丢（实测 4602 条全丢）。
 */
function callIdOf(data) {
  if (!data || typeof data !== 'object') return null
  if (typeof data.callId === 'string' && data.callId) return data.callId
  if (typeof data.toolCallId === 'string' && data.toolCallId) return data.toolCallId
  const message = data.message && typeof data.message === 'object' ? data.message : null
  if (message) {
    if (typeof message.toolCallId === 'string' && message.toolCallId) return message.toolCallId
    const source = message.source && typeof message.source === 'object' ? message.source : null
    if (source && typeof source.callId === 'string' && source.callId) return source.callId
  }
  return null
}

/** 工具参数原始 JSON 串（client 的 parsedArgs 会 safeParse）。实测真实落盘用的是 data.arguments。 */
function toolArgsRaw(data) {
  if (!data || typeof data !== 'object') return undefined
  if (typeof data.argsRaw === 'string') return data.argsRaw
  if (typeof data.arguments === 'string') return data.arguments
  if (typeof data.args === 'string') return data.args
  if (data.args != null) return safeStringify(data.args)
  return undefined
}

/** 压缩节点上的配对键：compaction/start 与 compaction/summary 靠它对齐（实测真实字段名 compactionId）。 */
function compactionIdOf(data) {
  if (!data || typeof data !== 'object') return null
  /* 只认 compactionId：实测 start 与 summary 两侧都带它（37/34、562/285 两批真数据都对得上）。
   * 不拿 data.id 兜底 —— 配错一次会把两条无关节点的代价串在一起，比少配更难查。 */
  if (typeof data.compactionId === 'string' && data.compactionId) return data.compactionId
  return null
}

/**
 * 一次压缩真正切掉的那段 seq 跨度（min–max）。
 *
 * **坑（本机 124 条 summary 实测）**：DSH 的 `shadowedRange` **不是区间**，
 * 它是「未排序 shadowedSeqs 的首位与末位」——`{start: seqs[0], end: seqs[末]}`，
 * 所以 start > end 是**常态**（124 条里 119 条倒置；例如 {start:1719, end:652}，
 * 而真实跨度是 287–1719）。直接抄它会在面板上显示一个倒过来的区间。
 * 所以：区间一律从 shadowedSeqs 求 min/max；没有 shadowedSeqs 就**不写**
 * rangeStart/rangeEnd（宁可不显示，也不显示错区间）。
 * 求 min/max 用手写循环，不用 Math.min(...seqs)——实测 seqs 有 93–118 个元素，
 * 大会话更长，展开传参有爆栈风险。
 * 绝不读 data.summary —— 单条正文实测 9685 字，124 条 = 1.2MB，会把响应撑爆。
 */
function shadowedSpan(data) {
  const seqs = Array.isArray(data.shadowedSeqs) ? data.shadowedSeqs : null
  if (!seqs || !seqs.length) return null
  let min = Infinity
  let max = -Infinity
  for (const value of seqs) {
    if (typeof value !== 'number' || !Number.isFinite(value)) continue
    if (value < min) min = value
    if (value > max) max = value
  }
  if (min === Infinity) return null
  return { start: min, end: max }
}

/** 把一次压缩的**代价**写进节点：切掉多少 token、切的是哪一段（min–max）。 */
function applyCompactionCost(node, data) {
  if (!node || !data || typeof data !== 'object') return node
  const tokens = typeof data.shadowedTokenCount === 'number' ? data.shadowedTokenCount
    : (typeof data.tokens === 'number' ? data.tokens : null)
  if (tokens !== null && Number.isFinite(tokens)) node.tokens = tokens
  const span = shadowedSpan(data)
  if (span) {
    node.rangeStart = span.start
    node.rangeEnd = span.end
    return node
  }
  // 兜底只认**已经规范化过**的直写字段（同样按 min/max 摆正），
  // 绝不回落到 shadowedRange —— 那是未排序首尾，不是区间
  const explicitStart = typeof data.rangeStart === 'number' && Number.isFinite(data.rangeStart) ? data.rangeStart : null
  const explicitEnd = typeof data.rangeEnd === 'number' && Number.isFinite(data.rangeEnd) ? data.rangeEnd : null
  if (explicitStart !== null && explicitEnd !== null) {
    node.rangeStart = Math.min(explicitStart, explicitEnd)
    node.rangeEnd = Math.max(explicitStart, explicitEnd)
  } else if (explicitStart !== null) {
    node.rangeStart = explicitStart
    node.rangeEnd = explicitStart
  } else if (explicitEnd !== null) {
    node.rangeStart = explicitEnd
    node.rangeEnd = explicitEnd
  }
  return node
}

/**
 * 把一个会话的记录数组映射成节点数组。
 * 返回 { nodes, totalRecords, timedOut }：totalRecords 是「能识别成事件的记录数」，不是原始行数；
 * timedOut=true 表示**预算在映射途中耗尽**，这时 nodes / totalRecords 都只是部分值（不是真实总数）。
 * 单条坏数据只跳过该条，绝不让整次映射失败（真实文件里确实有坏行）。
 *
 * deadline（绝对毫秒时刻，与 readSessionLines 同一口径）：省略 / 非有限数 = 不设限，
 * 这时行为与加参数前逐字相同（老的纯函数调用点不受影响）。
 * 为什么必须在这里也查表：读完盘不等于映射完 —— 同一个大会话实测 read 1235ms + map 683ms，
 * 那 683ms 以前完全在 6 秒预算之外，lines 越多越久。同步函数只能轮询时钟，每 64 行一次
 * （3 万行约 470 次 Date.now()，总开销 < 1ms），换来「预算覆盖到最后一毫秒」。
 * 提前停手**留下的是最早的一段**（按文件顺序收集），也就是最新的事件反而缺 —— 这是已知限制：
 * 真正的修法要倒序读（大改），本函数不改，只让调用方如实标记（见 /history 的 incomplete）。
 */
export function mapRecords(lines, deadline) {
  const budget = typeof deadline === 'number' && Number.isFinite(deadline) ? deadline : null
  let timedOut = false
  let ticks = 0
  const nodes = []
  const calls = new Map() // callId -> 待配对的 tool/call
  /* compactionId -> 由 compaction/start 建的那个节点。
   * 为什么必须配对：实测 134 个 start + 124 个 summary，各自建节点会翻倍成 258 行，
   * 面板上一半是空的重复圆点。summary 只负责把 tokens/区间补进 start 的节点。 */
  const compactions = new Map()
  /* 回合耗时的配对表：turn 号 -> turn/start 的 time。
   * 只用来给同 turn 的 turn/end 补 durationMs，**不 push 节点** ——
   * 每个回合多一行圆点纯粹是噪声；面板要的是「这一轮花了多久」。 */
  const turnStarts = new Map()
  let totalRecords = 0

  const push = (node) => {
    if (node && typeof node.seq === 'number') nodes.push(node)
  }

  // 一开始就过期（上一个阶段已经吃满预算）：一条都不算，直接如实报
  if (budget !== null && Date.now() > budget) return { nodes, totalRecords: 0, timedOut: true }

  for (const line of lines) {
    /* 预算检查：每 64 行一次。ticks 只在设了 budget 时才自增（没设 = 零开销）。 */
    if (budget !== null && ((++ticks) & 63) === 0 && Date.now() > budget) {
      timedOut = true
      break
    }
    const trimmed = line.trim()
    if (!trimmed) continue
    // 便宜的子串预筛：3 万行里每行都 JSON.parse 太亏
    if (!/"(user\/message|assistant\/message|tool\/call|tool\/result|compaction\/start|compaction\/end|compaction\/summary|compaction\/prune|llm\/retry|turn\/error|turn\/end|turn\/start|command)"/.test(trimmed)) {
      continue
    }
    let record
    try {
      record = JSON.parse(trimmed)
    } catch {
      continue // 坏行：跳过，继续
    }
    if (!record || typeof record !== 'object') continue
    const type = record.type
    const seq = typeof record.seq === 'number' ? record.seq : null
    const time = typeof record.time === 'number' ? record.time : null
    if (seq === null) continue

    if (type === 'user/message' || type === 'assistant/message') {
      const blocks = blocksOf(record)
      const node = { kind: type === 'user/message' ? 'user' : 'assistant', seq }
      if (time !== null) node.time = time
      if (blocks) node.blocks = blocks
      totalRecords += 1
      push(node)
      continue
    }

    if (type === 'tool/call') {
      const data = record.data || {}
      const callId = callIdOf(data)
      const name = typeof data.name === 'string' ? data.name : (typeof data.tool === 'string' ? data.tool : '')
      const argsRaw = toolArgsRaw(data)
      if (callId) calls.set(callId, { name, argsRaw, seq, time })
      // 不单独产出：等 result 配对（找不到配对时在最后兜底补出来）
      continue
    }

    if (type === 'tool/result') {
      const data = record.data || {}
      const callId = callIdOf(data)
      const call = callId ? calls.get(callId) : null
      if (call) calls.delete(callId)
      const name = (call && call.name) || (typeof data.name === 'string' ? data.name : '')
      const argsRaw = (call && call.argsRaw !== undefined) ? call.argsRaw : toolArgsRaw(data)
      if (!call && !name) {
        // 既没有配对 call 也没有自带名字：这条结果没有任何可展示的信息
        continue
      }
      /* kind 必须是 'tool-result'：test/logic.mjs 的 buildRelayTree 实测（同一条断言在
       * test/apps-host.mjs 里也跑）—— 无 kind / 'tool' / 'tool-call' 会被整行丢掉，
       * 'command' 虽能出行但渲染成 xref、丢掉 argsRaw 与 isError。 */
      const node = { kind: 'tool-result', seq, isError: resultIsError(record) }
      if (time !== null) node.time = time
      if (name) node.name = name
      if (argsRaw !== undefined) node.argsRaw = argsRaw
      if (callId) node.callId = callId
      totalRecords += 1
      push(node)
      continue
    }

    if (type === 'compaction/start') {
      const data = record.data || {}
      const node = { kind: 'compaction', seq }
      if (time !== null) node.time = time
      /* ⚠️ data.reason 在真实落盘里**100% 缺席**：全量实测（1350 个会话 / 955136 条记录）
       * 6725 条 compaction/start 的 data 只有 {compactionId, turn[, sourceCommandId]}，
       * data.reason 出现 **0 次** —— 这个键永远不会被写上，压缩节点上的 reason 一直是空的。
       * 真正的失败信号在 compaction/end.data.error（见下一个分支）。这里保留读取只是
       * 为了万一将来把 reason 加回来；不要以为它在工作。 */
      if (typeof data.reason === 'string' && data.reason) node.reason = data.reason
      if (typeof data.turn === 'number') node.turn = data.turn
      applyCompactionCost(node, data)
      // 记进 Map：同 compactionId 的 summary / end 随后只富化这个节点，不再建新的
      const compactionId = compactionIdOf(data)
      if (compactionId) compactions.set(compactionId, node)
      totalRecords += 1
      push(node)
      continue
    }

    if (type === 'compaction/end') {
      /* 压缩真正的**失败信号**：compaction/end.data.error。
       * 全量实测（1350 个会话 / 955136 条记录）：
       *   · 6723 条 compaction/end 里 2667 条带 data.error（39.67%），实测全是字符串
       *     （如 "Connection error."），不是对象；
       *   · 按 compactionId 配对后两者互斥：2667 条带 error 的 end **没有一条**配到 summary
       *     （bothErrAndSummary = 0）；不带 error 的 3740 个 compactionId 里 3738 个配到 summary
       *     （另 2 个只是还没写出 summary）—— 所以 error 就是「这次压缩没成」。
       * end 不产节点：它只给同 compactionId 的 start 补标记，不 push、不计 totalRecords
       * （与 compaction/summary 配对成功时同一口径）。
       * 找不到配对 start 就整条丢掉 —— end 不带任何代价，凭空建一行等于多报一次「压缩」；
       * 实测 endNoStart = 0，这条分支到不了（但真到了也不许编造）。 */
      const data = record.data || {}
      const compactionId = compactionIdOf(data)
      const target = compactionId ? compactions.get(compactionId) : null
      const error = data.error
      if (target && error) {
        target.failed = true
        /* 只留 200 字符：错误串是给人看的，不是拿来撑爆响应的
         * （compaction/summary 正文 9685 字把响应撑爆那次的教训）。非字符串也照收，转成串。 */
        const text = typeof error === 'string' ? error : safeStringify(error)
        if (typeof text === 'string' && text && text !== '{}') {
          target.error = text.length > 200 ? text.slice(0, 200) + '…' : text
        }
      }
      continue
    }

    if (type === 'compaction/summary') {
      /* 不建新节点：按 compactionId 找到 start 建的那个，把真实代价补上去。
       * 找不到配对 start 时才单独建一个（带 tokens），宁可多一行也不丢数据。 */
      const data = record.data || {}
      const compactionId = compactionIdOf(data)
      const target = compactionId ? compactions.get(compactionId) : null
      if (target) {
        applyCompactionCost(target, data)
        if (typeof data.turn === 'number' && typeof target.turn !== 'number') target.turn = data.turn
        // 配对成功不计 totalRecords：这不产生新节点，计数跟着节点走
      } else {
        const node = { kind: 'compaction', seq }
        if (time !== null) node.time = time
        if (typeof data.turn === 'number') node.turn = data.turn
        applyCompactionCost(node, data)
        // 后续同 id 的记录还能继续补到这个兜底节点上
        if (compactionId) compactions.set(compactionId, node)
        totalRecords += 1
        push(node)
      }
      continue
    }

    if (type === 'compaction/prune') {
      // prune 没有 compactionId：独立一条，自带切掉的 token 数与区间
      const data = record.data || {}
      const node = { kind: 'compaction', seq }
      if (time !== null) node.time = time
      if (typeof data.turn === 'number') node.turn = data.turn
      applyCompactionCost(node, data)
      totalRecords += 1
      push(node)
      continue
    }

    if (type === 'llm/retry') {
      const node = { kind: 'model-retry', seq }
      if (time !== null) node.time = time
      // 实测字段叫 retry（第几次重试）；也容忍 attempt
      const data = record.data || {}
      const attempt = typeof data.retry === 'number' ? data.retry
        : (typeof data.attempt === 'number' ? data.attempt : null)
      if (attempt !== null) node.attempt = attempt
      totalRecords += 1
      push(node)
      continue
    }

    if (type === 'turn/error') {
      const data = record.data || {}
      const node = { kind: 'turn-error', seq }
      if (time !== null) node.time = time
      if (typeof data.message === 'string') node.message = data.message
      if (typeof data.code === 'string') node.code = data.code
      totalRecords += 1
      push(node)
      continue
    }

    if (type === 'turn/start') {
      /* 只为配对：不 push、也不计 totalRecords（与 compaction/summary 同一口径 —— 不产节点的记录不计数）。
       * 同一 turn 出现多次 start（多文件拼接 / 重放）时留最早的那个，别把时长压小。 */
      const data = record.data || {}
      if (time !== null && typeof data.turn === 'number') {
        const known = turnStarts.get(data.turn)
        if (known === undefined || time < known) turnStarts.set(data.turn, time)
      }
      continue
    }

    if (type === 'turn/end') {
      /* 一轮对话怎么结束的：reason.kind 原样取（实测 completed 64 / interrupted 1 / aborted 1）。
       * 这才是 turn-error 的真正数据来源；turn/error 分支保留，但别指望它出数据。 */
      const data = record.data || {}
      const node = { kind: 'turn-end', seq }
      if (time !== null) node.time = time
      if (typeof data.turn === 'number') node.turn = data.turn
      const reason = data.reason && typeof data.reason === 'object' && typeof data.reason.kind === 'string'
        ? data.reason.kind
        : (typeof data.reason === 'string' ? data.reason : null)
      if (reason) node.reason = reason
      /* 回合耗时 = turn/end.time - turn/start.time。**只在配对成功且差值为正时写这个键**：
       * 配对不到就不写（不是 0、不是 null）—— 0 会把「不知道」伪造成「瞬时完成」。 */
      if (time !== null && typeof data.turn === 'number') {
        const startedAt = turnStarts.get(data.turn)
        if (typeof startedAt === 'number') {
          const durationMs = Math.round(time - startedAt)
          if (durationMs > 0) node.durationMs = durationMs
        }
      }
      totalRecords += 1
      push(node)
      continue
    }

    /* ⚠️ 0 覆盖 / **不触发**：真实落盘里 type === 'command' 一条都没有
     * （全量实测 955136 条记录：0 条）。真实类型是 command/run（23 条）与 command/done（23 条），
     * 合计 46 条 = 0.005%；它们**当前不被映射**（有意为之，见下），所以这个分支是死代码，
     * 别把它当成「斜杠命令已经能看到」。
     * 为什么不去接 command/run：46 条摊在 1350 个会话里（每会话 0.03 条），要接得先定
     * 「run 与 done 合成一行还是两行」「args 怎么拼」「failed 怎么标」三件事，还要在 client
     * 加一条与现有 xref 不同的渲染分支（现在 kind:'command' 走 xref，丢 argsRaw/isError）。
     * 收益是 46 行、代价是一条 0 真实样本验证过的新路径 —— 不划算。真要接，先改这句注释
     * 与 test/logic.mjs 里「command/run 不产节点」那条断言。 */
    if (type === 'command') {
      const data = record.data || {}
      const node = { kind: 'command', seq }
      if (time !== null) node.time = time
      if (typeof data.command === 'string') node.command = data.command
      totalRecords += 1
      push(node)
    }
  }

  // 扫描结束仍未配对的 call 也要产出（不能丢数据），按 seq 排进去。
  // kind 同样必须是 'tool-result'，否则面板会把这条整行丢掉。
  for (const [callId, call] of calls) {
    /* ⚠️ **不写 isError**：这是个没等到结果的调用（进程被杀 / 客户端断开 / 记录被截断），
     * 它成功与否**不可知**。以前这里固定写 isError: false，于是这 3 条真实记录
     * （全量实测：127938 个 tool/call 里 3 个没有 result，0 个孤儿 result）被画成了「成功」——
     * 正是本文件全篇在防的那件事：算不出来就**不设这个键**，绝不拿 false 顶替。
     * 前端判据是 node.isError === true（client.js classify / 行投影），键缺席 = 不点亮错误样式，
     * 但也不再声称成功；要显示「未知」得让 client 加第三条状态，不在本次改动范围。 */
    const node = { kind: 'tool-result', seq: call.seq, callId }
    if (call.time !== null) node.time = call.time
    if (call.name) node.name = call.name
    if (call.argsRaw !== undefined) node.argsRaw = call.argsRaw
    /* 计数必须跟着节点走（与上面九处同一形状）：少了这一行，totalRecords 会比真实节点数少，
     * 实测 22751 条记录的会话翻完全部页是 5508 个节点、totalRecords 却报 5507。
     * 用 push() 而不是 nodes.push()：push 内部判 `typeof node.seq === 'number'`。
     * 这里 seq 一定有限 —— 进 calls 的唯一入口是上面的 `typeof record.seq === 'number'`
     * 闸门（seq 为 null 就 continue 了），且 JSON.parse 产不出 NaN/Infinity，所以 push() 必定真的入数组，
     * 不会出现「计了数却没入数组」的反向偏差。 */
    totalRecords += 1
    push(node)
  }

  /* 超时提前收手时也排序：调用方仍然拿「按 seq 升序的最早一段」，与完整结果同形。 */
  nodes.sort((a, b) => a.seq - b.seq)
  return { nodes, totalRecords: totalRecords || nodes.length, timedOut }
}

/** JSON.stringify 的安全版：循环引用/不可序列化时退化成空串，不让整条路由挂掉。 */
function safeStringify(value) {
  try {
    return JSON.stringify(value)
  } catch {
    return undefined
  }
}

/** 读一个会话文件的所有行（zstd 多帧 / 纯 jsonl 都吃）。超预算返回 { lines, timedOut:true }。 */
async function readSessionLines(files, deadline) {
  const lines = []
  const collect = (text) => {
    const parts = text.split('\n')
    for (const part of parts) if (part.trim()) lines.push(part)
  }
  for (const file of files) {
    if (Date.now() > deadline) return { lines, timedOut: true }
    if (file.zstd) {
      if (!zstdDecompress) return { lines: [], timedOut: false, degraded: true }
      let buffer
      try {
        buffer = await readFile(file.path)
      } catch {
        continue
      }
      const starts = []
      for (let at = buffer.indexOf(ZSTD_MAGIC, 0); at >= 0; at = buffer.indexOf(ZSTD_MAGIC, at + 4)) starts.push(at)
      if (!starts.length) continue
      let index = 0
      let frames = 0
      /* 与 feedZstd 同一处优化：帧边界上每次必检（超时最迟一帧后发现），
       * 内层「帧边界重试」循环改成每 32 次取一次时 —— 正常文件内层只跑一次，
       * 那里的取值本来是每帧白跑一次。 */
      let tick = 0
      while (index < starts.length) {
        if (Date.now() > deadline) return { lines, timedOut: true }
        const start = starts[index]
        let end = index
        let text = null
        while (end < starts.length) {
          if (((++tick) & 31) === 0 && Date.now() > deadline) return { lines, timedOut: true }
          const stop = end + 1 < starts.length ? starts[end + 1] : buffer.length
          try {
            text = zstdDecompress(buffer.subarray(start, stop)).toString('utf8')
            break
          } catch {
            end += 1
          }
        }
        if (text === null) return { lines, timedOut: false, degraded: true }
        collect(text)
        index = end + 1
        if ((++frames & 63) === 0) await new Promise((done) => setImmediate(done))
      }
    } else {
      let text
      try {
        text = await readFile(file.path, 'utf8')
      } catch {
        continue
      }
      collect(text)
    }
  }
  return { lines, timedOut: false }
}

/**
 * 回合耗时：turn/start 与 turn/end 按 turn 号配对（顺序无关，多文件拼接/乱序都不怕）。
 * 口径一次写清，免得客户端再猜一遍：
 *   · count 只数**配到耗时**的回合；只有 end、只有 start、差值 <= 0 都不计入，也不伪造 0；
 *   · medianMs = 排序后 arr[floor(n/2)] —— 奇数取正中，偶数取偏右那个（4 个 → arr[2]），不插值；
 *   · maxTurn = 最长那一轮是第几轮；并列时取扫描时先遇到的那个；
 *   · spanMs = 最后一个 turn/end - 第一个 turn/start（从第一轮开始到最后一轮结束）；
 *   · 一个都没配上 → 四个数值键全 null + count 0 + comparable false（不伪造成 0 毫秒）。
 * 输入：starts / ends 每项 { turn, time }（来自扫描时收的原始记录）。
 */
function turnDurationStats(starts, ends) {
  const startList = Array.isArray(starts) ? starts : []
  const endList = Array.isArray(ends) ? ends : []
  const empty = {
    count: 0, medianMs: null, maxMs: null, maxTurn: null, minMs: null, spanMs: null, comparable: false,
  }
  if (!startList.length || !endList.length) return empty
  const startByTurn = new Map()
  let firstStart = null
  for (const entry of startList) {
    const known = startByTurn.get(entry.turn)
    if (known === undefined || entry.time < known) startByTurn.set(entry.turn, entry.time)
    if (firstStart === null || entry.time < firstStart) firstStart = entry.time
  }
  let lastEnd = null
  const durations = []
  for (const entry of endList) {
    if (lastEnd === null || entry.time > lastEnd) lastEnd = entry.time
    const startedAt = startByTurn.get(entry.turn)
    if (startedAt === undefined) continue
    const durationMs = Math.round(entry.time - startedAt)
    if (durationMs > 0) durations.push({ turn: entry.turn, durationMs })
  }
  if (!durations.length) return empty
  const sorted = durations.map((item) => item.durationMs).sort((left, right) => left - right)
  let maxMs = durations[0].durationMs
  let maxTurn = durations[0].turn
  for (const item of durations) {
    if (item.durationMs > maxMs) {
      maxMs = item.durationMs
      maxTurn = item.turn
    }
  }
  return {
    count: durations.length,
    medianMs: sorted[Math.floor(sorted.length / 2)],
    maxMs,
    maxTurn,
    minMs: sorted[0],
    spanMs: lastEnd !== null && firstStart !== null && lastEnd - firstStart > 0 ? lastEnd - firstStart : null,
    comparable: durations.length >= 3,
  }
}

/**
 * 每轮工具调用数：一轮里平均调几次工具。**分母是回合数，不是工具调用数**
 * （与 eventsPerCall 完全相反，别混：那个问「每次调用之间有多少件事」）。
 *
 * 计算位置在 **measureSession 那一趟流式扫描里**（v1.59.0 之前它是在 /stats 的 handler 里
 * 现算的 —— 那样 /sessions 清单就没有这个字段，列表便无法按它排序；为了排序再解压一遍
 * 用户会话是不可接受的，所以必须复用同一趟扫描）：
 *   · 分子 = 同一趟数出来的 toolCalls，分母 = 同一趟配出来的 turns.count，两边都不新算；
 *   · callsPerTurn = round(calls / turns.count * 10) / 10，**1 位小数**
 *     （实测 p50 = 52、p10 = 37、p90 = 95 —— 1 位足够，别照抄别的指标的位数）；
 *   · 可配对回合为 0 / turns 缺失（分母无定义）→ null，绝不给 0.0；
 *   · calls 解不出来（空目录 / 本机解不动 zstd / 超预算）→ null。
 * 「没量到」与「真的 0 次调用」是两件事：量到 0 就是 0，量不到才是 null。
 *
 * 导出给自测：Infinity 那条双保险只有在纯函数上才测得到（真实会话数的调用量到不了 1e308）。
 */
export function callsPerTurnOf(calls, turnCount) {
  const numerator = typeof calls === 'number' && Number.isFinite(calls) ? calls : null
  const denominator = typeof turnCount === 'number' && Number.isFinite(turnCount) ? turnCount : 0
  // 分母 <= 0 就是「没有可配对回合」：比值无定义 → null，绝不退回 0.0
  if (numerator === null || denominator <= 0) return null
  const value = Math.round(numerator / denominator * 10) / 10
  /* 双保险：上面已经挡掉 0 分母，但将来若有人放宽判据，这一行仍然不会把 Infinity 放出去
   * （JSON.stringify(Infinity) 是 null，漏出去的症状是「静默变成 null」，极难查）。 */
  return Number.isFinite(value) ? value : null
}

function callsStats(toolCalls, turns) {
  const calls = typeof toolCalls === 'number' && Number.isFinite(toolCalls) ? toolCalls : null
  const turnCount = turns && typeof turns.count === 'number' && Number.isFinite(turns.count) ? turns.count : 0
  return { calls, callsPerTurn: callsPerTurnOf(calls, turnCount) }
}

/**
 * 重试结构：total = llm/retry 条数；kinds = 出现过几种不同的 failure.code；
 * byCode = 按 code 计数。只按实际出现的 code 收 —— **不写死 TRANSPORT/TIMEOUT/SERVER/RATE_LIMIT**，
 * 未来新增的 code 照样进 byCode（缺 code 的只计入 total，不发明一个 code）。
 *   · 量到了、确实一次没重试 → { total: 0, kinds: 0, byCode: {} }（量到 0 就是 0）；
 *   · 整个字段解不出来（空目录 / 本机解不动 zstd / 超预算）由调用方给 null，绝不在这里伪造成 0。
 */
function retriesStats(codes) {
  const byCode = {}
  let total = 0
  for (const code of codes) {
    total += 1
    if (typeof code === 'string' && code) byCode[code] = (byCode[code] || 0) + 1
  }
  return { total, kinds: Object.keys(byCode).length, byCode }
}

/* rhythm 也必须是 null：空目录 / 本机解不动 zstd 时「不知道」，不是「steady」。
 * effectiveness 同理 —— 没读到记录就不猜成功率与收益。
 * dispatch 同理 —— 没量过就不伪造成 0 次派发 / 0% 并行。
 * turns 同理 —— 没读到记录就不伪造成 0 个回合 / 0 毫秒。
 * retries 同理 —— 没量到就不伪造成「0 次重试 / 0 种原因」。 */
const NO_STATS = {
  title: null, records: null, compactions: null, toolCalls: null, toolEvenness: null, rhythm: null, effectiveness: null,
  dispatch: null,
  turns: null,
  retries: null,
  callDensityTrend: null,
  eventsPerCall: null,
  tokenInputPerEvent: null,
  outputInputRatio: null,
  // 同上：NO_STATS 里只能是 null；真实的 0（全部间隔相等）由 measureSession 给
  callGapCv: null,
  // ⚠️ 注意：NO_STATS 里的 userMessageShare 只能是 null（没测到）；真实的 0 是**量出来的**
  // 0，由 measureSession 给，两者在 publicSession 出口靠 null/0 区分，绝不能互相顶替。
  userMessageShare: null,
  // 每轮调用次数同理：没量到只能是 null；有回合但 0 次调用才是真实的 0（由 measureSession 给）
  callsPerTurn: null,
  // 重试次数同理：没量到（空目录 / 解压失败 / 超预算）只能是 null；
  // 文件读到了、里面没有 llm/retry 才是真实的 0（由 measureSession 给）
  llmRetries: null,
  // 后台任务总耗时同理：没量到只能是 null；量到了、一条 job/settled 都没有才是真实的 0
  // （由 measureSession 给）。拿 0 顶替会在升序里排最前，冒充「零耗时」。
  jobDurationMs: null,
  /* 工具失败率同理，而且这里多一条：**分母为 0（一条 tool/result 都没有）也必须是 null**。
   * 比率在空分母上无定义，给 0 会读成「一次都没失败」= 伪造完美。真实的 0
   * （有 N 条结果、全是 isError:false）由 measureSession 给，两者在出口靠 null/0 区分。 */
  toolFailRatio: null,
  /* 每次工具调用平均返回字符数（v1.83.0）同理：没量到只能是 null。
   * 分母为 0（一条 tool/result 都没有）同样 null —— 空分母上的均值无定义。 */
  resultCharsPerCall: null,
  /* 步骤耗时中位数（毫秒，v1.83.0）同理：没量到只能是 null；
   * 一对 step/start+step/end 都配不上（或耗时全坏）也是 null，绝不拿 0 冒充「零耗时」。 */
  stepMedianMs: null,
  /* 每次工具调用平均带多少字参数（v1.84.0）同理：没量到只能是 null；
   * 分母为 0（一条 tool/call 都没有）同样 null —— 空分母上的均值无定义，给 0 是伪造。 */
  argsCharsPerCall: null,
  /* 每条 assistant 消息平均多少字正文（含 reasoning 块）同理：没量到 / 一条消息都没有 → null。
   * 有消息但正文全空是**量出来的 0**（由 measureSession 给），这里绝不顶替。 */
  asstCharsPerMsg: null,
  /* 每条 assistant 消息平均多少 output token 同理：没量到 / 没有消息 / 一条带 usage 的消息都没有
   * → null（输出量不可知，给 0 会读成「消息不产 token」）。 */
  outputTokensPerMsg: null,
  /* 每条 assistant 消息平均几个 stream 元素同理：没量到 / 没有消息 / 一条带 stream 数组的消息都没有
   * → null；有消息而 stream 为空数组才是真实的 0。 */
  streamElsPerMsg: null,
  /* 流式增量 P90（整数毫秒，本版起也是排序键）同理：没量到 / 一条带 dt 的流式块都没有 /
   * dt 全是 -1 哨兵 → null，绝不拿 0 冒充「零停顿」（0 是「同一毫秒到达」这个有效观测）。 */
  streamP90Ms: null,
  /* 流式增量最大值（整数毫秒，本版，不进排序键）同理：不可知只能是 null。 */
  streamMaxMs: null,
  /* 读文件体量（文件总行数的会话中位数，本版起也是排序键）同理：没量到 / 一条带
   * meta.totalLines 的结果都没有 → null，绝不拿 0 冒充「读的都是空文件」
   * （0 是真的读了一个 0 行文件，由 measureSession 给）。 */
  readLinesMed: null,
  /* 命令级失败率（4 位小数，本版，只进响应）同理：没量到 / **一条带退出码的 shell 结果都没有
   * （分母为 0）** → null，绝不拿 0 冒充「一条命令都没失败」（0 是量出来的，见 measureSession）。 */
  shellFailRate: null,
  /* 工具调用延迟中位数（毫秒）同理：没量到 / 一对 call+result 都配不上 → null，
   * 绝不拿 0 冒充「零延迟」（0 是「同一毫秒返回」这个有效观测，由 measureSession 给）。 */
  toolLatencyMedianMs: null,
  /* reasoning 占比（4 位小数）同理：没量到 / 一条 assistant/message 都没有 → null。
   * 有消息而一条带非空 reasoning 文本的都没有 → **真实的 0**（由 measureSession 给）。 */
  reasoningShare: null,
}

/* /stats 响应里**原样发出去**的嵌套统计对象（其余统计字段都是标量）。
 * 补算后的响应副本要把它们各复一层 —— 见 /stats handler 里「拷贝深度」那一段。 */
const NESTED_STAT_KEYS = ['dispatch', 'turns', 'retries']

/**
 * 这一行的统计到底算出来了没有 —— 「算不出来给 null」之后缺的那半句话。
 * 只认 measureSession 的返回值，**不认字段的 null**：
 *   · null（超预算，调用方会用 NO_STATS 顶替）→ false；
 *   · { degraded: true }（含 .zstd 但本机解不动）→ false；
 *   · 其余 → true：这一趟真的跑完了，字段里的 null / 0 都是量出来的结论。
 * 为什么不能从出口反推：records=null 既可能是超预算、也可能是空目录，
 * 而 toolCalls=0 是**量出来的真 0**（一次工具都没调）。拿「某个字段是不是 null」
 * 当判据，会把「真 0」和「没算」再次混成一件事 —— 那正是这个字段要分开的两件事。
 * 导出给自测：degraded 分支在装了 zstd 的 Node 上不可达，函数契约可以直接钉死。
 */
export function statsReadyOf(measured) {
  if (measured === null || measured === undefined) return false
  return !(typeof measured === 'object' && measured.degraded === true)
}

/** 算一个会话的统计。null = 超预算（调用方据此置 partial），不是「0 条」。 */
async function measureSession(session, deadline) {
  if (!session.files.length) return { ...NO_STATS } // 空目录：没有可读文件，不伪造成 0
  /* 注意这里**不能**因为「本机没有 zstd」就一刀切返回 NO_STATS：
   * 纯 .jsonl（未压缩）本来就不需要 zstd，放弃统计等于把一个能算的会话说成 null。
   * 只有真正含 .zstd 且本机解不动时，才整体降级为不猜。 */
  if (!zstdDecompress && session.files.some((f) => f.zstd)) {
    // degraded：数据本身还在，只是这版 Node 解不动。调用方会据此把整体标成 partial
    return { ...NO_STATS, degraded: true }
  }
  const counter = makeCounter()
  /* 真正读成功（解压成功 / 明文读成功）的文件数：llmRetries 用它区分「读到 0 条重试」与
   * 「一个文件都没读到」。混为一谈就是把失败伪装成 0 —— 那正是本文件最忌讳的一件事。 */
  let readFiles = 0
  for (const file of session.files) {
    if (Date.now() > deadline) return null
    if (file.zstd) {
      if (!(await feedZstd(file.path, deadline, counter))) return null
      readFiles += 1
    } else {
      let text
      try {
        text = await readFile(file.path, 'utf8')
      } catch {
        continue
      }
      readFiles += 1
      if (Date.now() > deadline) return null
      counter.feed(text)
    }
  }
  if (counter.carry.trim()) counter.line(counter.carry)
  const rhythm = compactionRhythm(counter.compactionSeqs)
  /* tokens 必须按 seq 升序 —— 多文件拼接时行顺序不保证等于 seq 顺序。
   * seq 缺失的排最后（保持到达顺序），不让它插到中间把前后两半算歪。 */
  const compactTokens = counter.compactTokens
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => {
      const left = typeof a.entry.seq === 'number' ? a.entry.seq : Number.POSITIVE_INFINITY
      const right = typeof b.entry.seq === 'number' ? b.entry.seq : Number.POSITIVE_INFINITY
      return (left - right) || (a.index - b.index)
    })
    .map(({ entry }) => entry.tokens)
  /* 密度趋势：同一趟扫描里只记了每条 tool/call 的事件下标，这里按 half = floor(n/2) 切一刀。
   * 两半各自的调用数一次循环就能数出来 —— 不重读文件、不留事件正文。 */
  const trendHalf = Math.floor(counter.records / 2)
  let trendCallsFirst = 0
  for (const index of counter.callPositions) if (index < trendHalf) trendCallsFirst += 1
  const callDensityTrend = callDensityTrendOf(counter.records, trendCallsFirst, counter.toolCalls - trendCallsFirst)
  /* 调用间隔变异系数：与 callDensityTrend 共用同一份 callPositions（不新增状态、不重读文件），
   * 算完就丢 —— 间隔数组不进 session，/sessions 的 200 条清单只带一个 3 位小数。 */
  const callGapCv = callGapCvOf(counter.callPositions)
  /* 回合耗时：同一趟扫描里收齐的 turn/start + turn/end 配对结果。提到外面是因为
   * callsPerTurn 的分母就是它的 count —— 分母必须是**同一个**回合口径，不许另算一套。 */
  const turns = turnDurationStats(counter.turnStarts, counter.turnEnds)
  /* 每轮工具调用数：分子是同一趟数出来的 toolCalls，分母是上面那份 turns.count。
   * 清单与 /stats 都从这一趟拿值，两端口径逐字相同（可配对回合为 0 → null）。 */
  const callsPerTurn = callsPerTurnOf(counter.toolCalls, turns.count)
  /* 每次工具调用平均返回多少字（resultCharsPerCall，v1.83.0）：分子是同一趟扫描累加的字数，
   * 分母复用 toolFailRatio 的同一个 totalResults（tool/result 条数）—— 两个比率的分母逐字同源。 */
  const resultCharsPerCall = resultCharsPerCallOf(counter.resultChars, counter.totalResults, readFiles)
  /* 一个推理步骤典型要多久（stepMedianMs，v1.83.0）：同一趟扫描收齐的 step/start + step/end，
   * 按 (turn, step) 配对后取耗时中位数。原始时间戳到这一行就折算掉，不进 /sessions 的清单。 */
  const stepMedianMs = stepMedianMsOf(counter.stepStarts, counter.stepEnds, readFiles)
  /* 每次工具调用平均带多少字参数（argsCharsPerCall，v1.84.0）：分子是同一趟扫描累加的参数字数，
   * 分母复用 toolCalls —— 与 eventsPerCall 共用「一次调用」这个单位，两个比率的分母逐字同源。 */
  const argsCharsPerCall = argsCharsPerCallOf(counter.toolArgChars, counter.toolCalls, readFiles)
  /* 每条 assistant 消息平均多少字正文（asstCharsPerMsg，v1.84.0）：分子是同一趟扫描累加的
   * 正文块（text + reasoning）字数，分母是同一趟数出来的 assistant/message 条数。 */
  const asstCharsPerMsg = asstCharsPerMsgOf(counter.asstChars, counter.asstMessages, readFiles)
  /* 每条 assistant 消息平均多少 output token（outputTokensPerMsg，v1.84.0）：分子来自 data.usage，
   * 所以除了条数分母还要带「带 usage 的条数」—— 有消息而 usage 全缺是**不可知**，不是 0。 */
  const outputTokensPerMsg = outputTokensPerMsgOf(counter.asstOutTokens, counter.asstUsageHits, counter.asstMessages, readFiles)
  /* 每条 assistant 消息平均几个 stream 元素（streamElsPerMsg，v1.84.0）：同理要带「带 stream 的
   * 条数」，一条 stream 数组都没有 = 没观测到，不是「0 个元素」。 */
  const streamElsPerMsg = streamElsPerMsgOf(counter.asstStreamEls, counter.asstStreamHits, counter.asstMessages, readFiles)
  /* 工具调用延迟中位数（toolLatencyMedianMs，本版）：同一趟扫描里收齐的 call/result 两个数组，
   * 按 callId 配对后取耗时中位数。原始 {id,time} 数组到这一行就折算掉，不进 /sessions 清单。 */
  const toolLatencyMedianMs = toolLatencyMedianMsOf(counter.toolCallTimes, counter.toolResultTimes, readFiles)
  /* reasoning 占比（reasoningShare，本版）：分子是「带非空 reasoning 文本的消息条数」
   * （与 asstMessages 同一次解析数出来），分母复用 asstMessages —— 不另起一套消息口径。 */
  const reasoningShare = reasoningShareOf(counter.asstReasonMsgs, counter.asstMessages, readFiles)
  /* 流式延迟族（本版）：同一趟扫描里累出来的 dt 直方图上取 P90 / 最大值，dt[0] 数组上取中位数。
   * 三个都是从**同一份原料**算的（同源），最终只把按双口径复核过的那一个接进排序键；
   * 直方图与 dt[0] 数组到这一行就折算掉，不进 /sessions 的 200 条清单。 */
  const streamP90Ms = streamP90MsOf(counter.streamDtHist, counter.streamDtValues, readFiles)
  const streamMaxMs = streamMaxMsOf(counter.streamDtHist, counter.streamDtValues, readFiles)
  /* 读文件体量（readLinesMed，本版）：同一趟扫描收齐的 meta.totalLines 观测取中位数。
   * 原始数组到这一行就折算掉，不进 /sessions 的 200 条清单。 */
  const readLinesMed = readLinesMedOf(counter.readTotalLines, readFiles)
  /* 命令级失败率（shellFailRate，本版）：同一趟扫描数出的「非 0 退出码 / 有退出码的结果」。
   * 只进响应、不进排序键（分半信度 0.10）—— 取舍写在 SESSION_SORT_KEYS 的注释里。 */
  const shellFailRate = shellFailRateOf(counter.shellFailures, counter.shellResults, readFiles)
  /* 节奏与有效性都只带结论对象，不带原始数组：调用方（/sessions 的 200 条清单）不需要。 */
  return {
    title: counter.title,
    records: counter.records,
    compactions: counter.compactions,
    toolCalls: counter.toolCalls,
    // 工具分布均匀度：同一趟扫描收齐的工具名分布折算成一个数（唯一 < 2 或 0 次调用 → null）
    toolEvenness: toolEvennessOf(counter.toolNames),
    // 密度趋势（方向量）：同一趟扫描收齐的事件下标按 half 切出来的前后调用密度之比
    callDensityTrend,
    // 调用间隔变异系数（离散量）：同一份事件下标算出来的 标准差/均值，算不出就是 null
    callGapCv,
    // 每次调用的事件数：分子 records / 分母 toolCalls 都是上面那一趟扫描数好的，不再读盘
    eventsPerCall: eventsPerCallOf(counter.records, counter.toolCalls),
    // 每个事件的输入 token：分子就来自同一趟扫描累加的 usage.inputTokens，分母是 records
    tokenInputPerEvent: tokenInputPerEventOf(counter.inputTokens, counter.records),
    // 输出/输入 token 比：分子分母都是同一趟扫描累加的 usage.outputTokens / inputTokens
    outputInputRatio: outputInputRatioOf(counter.outputTokens, counter.inputTokens),
    // 用户消息占比：分子是同一趟扫描数出来的 user/message 条数，分母是 records
    userMessageShare: userMessageShareOf(counter.userMessages, counter.records),
    rhythm,
    effectiveness: compactionEffectiveness(counter.compactionSeqs, compactTokens, rhythm),
    // 派发结构：与 toolCalls 同一次流式扫描里收齐，不额外读盘
    dispatch: subagentDispatchStats(counter.dispatchCalls, counter.waitCalls),
    // 每轮工具调用数（1 位小数）：分子分母都来自上面那一趟扫描，不额外读盘
    callsPerTurn,
    /* LLM 重试次数 = 同一趟扫描收到的 llm/retry 条数（retryCodes 的长度）。
     * 不设任何阈值 / 不看失败严重性，只回答「这个会话被重试了几次」。
     * ⚠️ readFiles === 0（所有文件都读不到）→ null：那是「没量到」，不是「0 次重试」。
     * 只要有一个文件真读到了、里面没有 llm/retry，就是量出来的 0。 */
    llmRetries: llmRetriesOf(counter.retryCodes, readFiles),
    /* 后台任务总耗时（v1.81.0）：同一条扫描里累加好的 job/settled 耗时之和。
     * ⚠️ readFiles === 0（一个文件都没读到）→ null：那是「没量到」，不是「0 毫秒」。
     * 量到了、一条 job/settled 都没有 → 0（真的没跑过后台任务）；
     * 有 job/settled 但时间戳全不可用 → null（跑了多久不可知，绝不留一个假的 0）。 */
    jobDurationMs: jobDurationMsOf(counter.jobSettled, counter.jobTimed, counter.jobMs, readFiles),
    /* 工具调用失败率（v1.82.0）：同一条扫描里数好的 isError 条数 ÷ tool/result 总条数。
     * ⚠️ readFiles === 0（一个文件都没读到）→ null：那是「没量到」，不是「零失败」。
     * ⚠️ totalResults === 0（读到了、但一条 tool/result 都没有）→ **null**：分母为 0，
     * 比率无定义 —— 给 0 会读成「一次都没失败」，等于伪造完美。
     * 有 N 条结果、一条 isError 都没有 → 真实的 0。 */
    toolFailRatio: toolFailRatioOf(counter.failResults, counter.totalResults, readFiles),
    /* 每次工具调用平均返回多少字（整数，v1.83.0）：同一条扫描里累加的正文块字数 ÷ tool/result 条数。
     * ⚠️ 没有任何 tool/result（分母为 0）→ **null**，不是 0 —— 0 读起来是「每次调用都返回空」，
     * 那是伪造。有结果、正文全是空串 / 纯图片 → 真实的 0。
     * 本版起也是排序键（插在 eventsPerCall 之后，与它共用「一次调用」这个分母）。 */
    resultCharsPerCall,
    /* 一个推理步骤典型要多久（毫秒，v1.83.0）：step/start → step/end 的耗时中位数（偶数对 → .5）。
     * ⚠️ 一组 (turn, step) 都配不上 → **null**，不是 0 —— 0 读起来是「每一步都是 0 毫秒」。
     * 本版起也是排序键（插在 jobDurationMs 之后、callGapCv 之前，与它同属墙钟耗时）。 */
    stepMedianMs,
    /* 每次工具调用平均带多少字参数（整数，v1.84.0）：同一条扫描里累加的 data.arguments 字数 ÷ tool/call 条数。
     * ⚠️ 一条 tool/call 都没有（分母为 0）→ **null**，不是 0 —— 0 读起来是「每次调用都不带参数」。
     * 有调用、参数全是空串 → 真实的 0。本版起也是排序键（双口径 max|rho| 0.7384 < 0.8）。 */
    argsCharsPerCall,
    /* 每条 assistant 消息平均多少字正文（整数，含 reasoning 块，v1.84.0）：
     * 同一条扫描里累加的 content[text|reasoning].text 字数 ÷ assistant/message 条数。
     * ⚠️ 一条 assistant/message 都没有（分母为 0）→ **null**；有消息、正文全空 → 真实的 0。 */
    asstCharsPerMsg,
    /* 每条 assistant 消息平均多少 output token（整数，v1.84.0）：Σ data.usage.outputTokens ÷ 条数。
     * ⚠️ 没有消息 / **一条带 usage 的消息都没有** → **null**（输出量不可知，绝不拿 0 冒充）。 */
    outputTokensPerMsg,
    /* 每条 assistant 消息平均几个 stream 元素（2 位小数，v1.84.0）：Σ data.stream.length ÷ 条数。
     * ⚠️ 没有消息 / **一条带 stream 数组的消息都没有** → **null**；有消息而 stream 全空 → 真实的 0。 */
    streamElsPerMsg,
    /* 工具调用延迟中位数（毫秒，本版）：tool/result.time - tool/call.time，按 callId 配对后取中位数。
     * ⚠️ 一对都配不上 → **null**，不是 0 —— 0 读起来是「每次调用都在同一毫秒返回」。
     * 有配对且耗时真的是 0 → **真实的 0**（同一毫秒返回）；负耗时已在中位数函数里剔除。 */
    toolLatencyMedianMs,
    /* reasoning 占比（4 位小数，本版）：带非空 reasoning 文本的消息 ÷ assistant 消息条数。
     * ⚠️ 一条 assistant/message 都没有 → **null**；有消息、一条非空 reasoning 都没有 → 真实的 0。
     * 口径选「非空文本」而不是「有块」的理由见 reasoningShareOf 的注释（后者接近恒定值）。 */
    reasoningShare,
    /* 流式增量的 90 分位（整数毫秒，本版起也是排序键）：dt 直方图上的最近秩 P90。
     * ⚠️ 没有任何带 dt 的流式块 / dt 全是 -1 哨兵 → **null**，不是 0 ——
     * 0 读起来是「相邻两段都在同一毫秒到达」，那是有效观测（实测 72.9% 的 dt 值就是 0）。 */
    streamP90Ms,
    /* 流式增量的最大值（整数毫秒，本版，不进排序键）：与 streamP90Ms 同源，见其注释的取舍。 */
    streamMaxMs,
    /* 读文件体量（文件总行数的会话中位数，本版起也是排序键）：meta.totalLines 的中位数。
     * ⚠️ 一条带 totalLines 的结果都没有 → **null**，不是 0 —— 0 读起来是「读到的文件都是空文件」。
     * 读了一个真的 0 行文件 → 真实的 0 会原样发出去（铁律）。 */
    readLinesMed,
    /* 命令级失败率（4 位小数，本版，只进响应）：exitCode !== 0 的有退出码 shell 结果 ÷ 有退出码
     * 的 shell 结果条数。⚠️ 分母为 0（一条带退出码的结果都没有）→ **null**，不是 0 ——
     * 0 读起来是「一条命令都没失败」，那是伪造（pwsh 的 28434 条结果就没有退出码）。 */
    shellFailRate,
    // 回合耗时：同样在这一趟扫描里收齐 turn/start + turn/end，不额外读盘
    turns,
    // 重试结构：同一趟扫描里收齐 llm/retry 的 failure.code，不额外读盘
    retries: retriesStats(counter.retryCodes),
  }
}

/* 现场补算的并发闸门（只有 /stats 用）：enrichSessions 有 SESSIONS_CONCURRENCY 个 worker，
 * 而 /stats 是另一条独立入口 —— 没有闸门时，并发打开 10 个「还没统计过」的会话就是
 * 10 份 8 秒预算的解压并排跑，等于把并发上限悄悄绕过（内存与磁盘带宽一起被吃）。
 * 这里复用同一个数值、不新增常量：两个入口「同时在解压几个会话」必须是同一个上限。
 * 名额**拿到之后**才开始算预算：排队时间不吃掉测量预算，否则高峰期 /stats 会集体超预算，
 * 把「排队」伪装成「这份数据算不出来」（statsReady:false 是数据结论，不该是拥堵信号）。 */
let measureSlots = SESSIONS_CONCURRENCY
const measureWaiters = []
function acquireMeasureSlot() {
  if (measureSlots > 0) {
    measureSlots -= 1
    return Promise.resolve()
  }
  return new Promise((resolve) => { measureWaiters.push(resolve) })
}
function releaseMeasureSlot() {
  const next = measureWaiters.shift()
  /* 名额直接交给排队者，而不是「先加回 1 再让下一个去抢」：后者中间会有一瞬
   * measureSlots > SESSIONS_CONCURRENCY（新请求插队就真的超了），也破坏了 FIFO。 */
  if (next) next()
  else measureSlots += 1
}
/** 带闸门的单会话补算：预算从**真正开始测量**的那一刻算起。 */
async function measureSessionExclusive(session) {
  await acquireMeasureSlot()
  try {
    return await measureSession(session, Date.now() + SESSIONS_BUDGET_MS)
  } finally {
    releaseMeasureSlot()
  }
}

/** 并发上限 4 + 总预算：超时的会话保留 null 并置 partial；同时逐行记下「算没算出来」。
 *  返回值从布尔改成 { partial, statsMissing }：光说「有不完整的」不够，
 *  还要说「有几行」—— 用户看到的空白行数量必须和这个数字对得上。 */
export async function enrichSessions(list, budgetMs) {
  const deadline = Date.now() + budgetMs
  let cursor = 0
  let partial = false
  let statsMissing = 0
  const worker = async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= list.length) return
      const session = list[index]
      const measured = await measureSession(session, deadline)
      /* 先记「这一行算没算出来」，再决定往里填什么值：两件事分开写。
       * 反过来做（先填 NO_STATS 再靠字段猜）就会把「真 0」和「没算」混回一件事。 */
      session.statsReady = statsReadyOf(measured)
      if (!session.statsReady) statsMissing += 1
      if (measured === null) {
        partial = true
        Object.assign(session, NO_STATS) // 超预算：绝不填 0；statsReady 已在上面置 false
      } else {
        if (measured.degraded) partial = true // 含 .zstd 但本机解不动：数据不完整，如实标 partial
        const { degraded, ...rest } = measured
        Object.assign(session, rest)
      }
    }
  }
  const workers = []
  for (let i = 0; i < Math.min(SESSIONS_CONCURRENCY, list.length); i += 1) workers.push(worker())
  await Promise.all(workers)
  return { partial, statsMissing }
}

/**
 * LLM 重试次数：该会话文件里 llm/retry 事件的条数（v1.80.0，第 16 个排序键）。
 *   · codes 是同一趟扫描收到的 failure.code 数组（长度就是条数；code 缺失也算一条）；
 *   · readFiles 是**真正读成功**的文件数 —— 0 就是「一个文件都没读到」→ null。
 * 这两件事必须分开：读到文件、里面一条重试都没有 → 0（有效观测）；
 * 一个文件都没读到（权限 / 解压失败 / 空目录）→ null（没量到，绝不伪造 0）。
 * 导出给自测：真实会话里「所有文件都读不到」很难构造，但函数契约可以直接钉死。
 */
export function llmRetriesOf(codes, readFiles) {
  if (!Array.isArray(codes)) return null
  if (!(typeof readFiles === 'number' && readFiles > 0)) return null
  return codes.length
}

/**
 * 后台任务总耗时：该会话所有 job/settled 的 finishedAt - startedAt 之和（整数毫秒，v1.81.0）。
 * 口径极简：只数 job/settled（后台 bash / pwsh 这类异步任务），**不含**同步工具调用的耗时。
 *   · readFiles === 0（一个文件都没读到 / 解压失败 / 空目录）→ null：没量到，绝不伪造 0；
 *   · settled === 0：量到了、这个会话一条 job/settled 都没有 → **0**（真的没跑过后台任务）；
 *   · settled > 0 但 timed === 0：有事件、却一条合法时间戳都没有 → null（跑了多久不可知，
 *     给 0 等于谎报「零耗时」）；时间戳合法性由 makeCounter 在扫描时就近过滤。
 * 导出给自测：真实盘上「所有文件都读不到」与「事件时间戳全坏」都难构造，函数契约可以直接钉死。
 */
export function jobDurationMsOf(settled, timed, sumMs, readFiles) {
  if (!(typeof readFiles === 'number' && readFiles > 0)) return null
  if (!(typeof settled === 'number' && Number.isFinite(settled) && settled >= 0)) return null
  if (settled === 0) return 0
  if (!(typeof timed === 'number' && Number.isFinite(timed) && timed > 0)) return null
  if (!(typeof sumMs === 'number' && Number.isFinite(sumMs) && sumMs >= 0)) return null
  return sumMs
}

/**
 * 工具调用失败率：isError 的 tool/result 条数 ÷ tool/result 总条数（4 位小数，v1.82.0，第 18 个排序键）。
 * 口径极简：**只数 tool/result**，不数 tool/call —— 一次调用若根本没产生结果（进程被杀 /
 * 客户端断开），它不进入分母；那是「没观测到底」，把它当成功会低估失败率，当失败同样没证据。
 *   · readFiles === 0（空目录 / 所有文件都读不到 / 解压失败 / 超预算）→ null（没量到，绝不伪造 0）；
 *   · totalCount === 0（读到了、但一条 tool/result 都没有）→ **null**（分母为 0，比率无定义）；
 *   · totalCount > 0 且 failCount === 0 → **0**（有结果、一条失败都没有 = 真的没失败）。
 * ⚠️ 第二行是本函数唯一的「易写错点」：分母为 0 时给 0 会伪造「完美」——
 *    那与「算不出来给 null」这条铁律直接冲突，也是这一版最该被钉死的一支。
 * 导出给自测：真实盘上「一条 tool/result 都没有」能构造（fixture），但函数契约可以直接钉死。
 */
export function toolFailRatioOf(failCount, totalCount, readFiles) {
  if (!(typeof readFiles === 'number' && readFiles > 0)) return null
  if (!(typeof totalCount === 'number' && Number.isFinite(totalCount) && totalCount > 0)) return null
  if (!(typeof failCount === 'number' && Number.isFinite(failCount) && failCount >= 0)) return null
  if (failCount > totalCount) return null // 分子大于分母是坏数据，不猜也不夹取
  return Math.round((failCount / totalCount) * 10000) / 10000
}

/**
 * 每次工具调用平均返回多少字符（整数，v1.83.0）：
 *   resultCharsPerCall = 该会话所有 tool/result 的正文块字数之和 ÷ tool/result 条数
 * 换句话说「一次工具调用平均回多少字」。区分度来自「读文件 / 跑命令的回读量」，
 * 与失败率、重试次数都不是同一条轴。
 *   · readFiles === 0（空目录 / 全读不到 / 解压失败 / 超预算）→ null（没量到，绝不伪造 0）；
 *   · resultCount === 0（读到了、但一条 tool/result 都没有）→ **null**：分母为 0，均值无定义，
 *     给 0 读起来是「每次调用都返回空」= 伪造（与 toolFailRatio 同一条铁律）；
 *   · resultCount > 0 且 totalChars === 0 → **0** 是有效观测（有结果、正文全是空串/纯图片）。
 * 四舍五入到整数：单位是「字」，半字符没有意义；也避免把 1234.5678 这种长尾巴塞进清单。
 * 导出给自测：「一条 tool/result 都没有」与「全读不到」两支都能直接钉死。
 */
export function resultCharsPerCallOf(totalChars, resultCount, readFiles) {
  if (!(typeof readFiles === 'number' && readFiles > 0)) return null
  if (!(typeof resultCount === 'number' && Number.isFinite(resultCount) && resultCount > 0)) return null
  if (!(typeof totalChars === 'number' && Number.isFinite(totalChars) && totalChars >= 0)) return null
  return Math.round(totalChars / resultCount)
}

/**
 * 一个推理步骤典型要多久（毫秒，v1.83.0）：step/end.time - step/start.time 的中位数。
 * 奇数个配对是整毫秒；偶数个配对是两个中间值的平均（可能是 150.5 这种 .5 值）。
 * 「中位数」而不是均值：单个卡住的步骤（等审批 / 等子 Agent）会把均值拉飞，
 * 中位数回答的是「典型的一步」，与 turns.medianMs（整轮）是两个粒度。
 *
 * 配对口径：按 **(turn, step)** 分组，同一组里第 i 个 start 配第 i 个 end。
 *   为什么不按 seq 相邻硬配：全量实测（1352 个会话 / 122316 start / 122299 end）有 **17 条 start
 *   没有 end**（进程被杀 / 客户端断开），按 seq 顺序配会让这 17 条各自偷走下一步的 end ——
 *   17 个耗时全错，而且错得很像真的。按 (turn, step) 配，这 17 条只是不参与中位数。
 *   step 编号在每一轮里重新从 1 数，所以键必须带 turn（实测跨轮 step 会重复）。
 *   同一个键出现多次（实测 1 个会话）时按到达顺序第 i 配第 i，与「同键内 seq 顺序」等价。
 *   · readFiles === 0 → null（没量到）；
 *   · 一对都配不上（没有 step 事件 / 只有 start 没有 end）→ **null**，不是 0
 *     —— 0 读起来是「每一步都是 0 毫秒」，那是伪造；
 *   · 负耗时（end 早于 start = 时钟回拨 / 写坏）不参与中位数，也不夹成 0（0 是「真的很快」）；
 *     全是负耗时 → null（没有一条可信的耗时）。
 * 导出给自测：配对歧义（17 条无 end / 同键重复 / 负耗时）都在这一支上钉。
 */
export function stepMedianMsOf(starts, ends, readFiles) {
  if (!(typeof readFiles === 'number' && readFiles > 0)) return null
  if (!Array.isArray(starts) || !Array.isArray(ends)) return null
  /* 同键内按到达顺序收集时间戳：数组顺序就是扫描顺序（多文件按 path 排序后依次拼接），
   * 不在这里再排序 —— 「先到的 start」配「先到的 end」就是 seq 顺序，而 seq 可能缺 / 重号。 */
  const byKey = (list) => {
    const map = new Map()
    for (const item of list) {
      if (!item || typeof item !== 'object') continue
      if (!Number.isFinite(item.turn) || !Number.isFinite(item.step) || !Number.isFinite(item.time)) continue
      const key = item.turn + ':' + item.step
      const bucket = map.get(key)
      if (bucket) bucket.push(item.time)
      else map.set(key, [item.time])
    }
    return map
  }
  const startTimes = byKey(starts)
  const endTimes = byKey(ends)
  const durations = []
  for (const [key, startList] of startTimes) {
    const endList = endTimes.get(key)
    if (!endList) continue
    const count = Math.min(startList.length, endList.length)
    for (let i = 0; i < count; i += 1) {
      const ms = endList[i] - startList[i]
      if (ms >= 0) durations.push(ms) // 负耗时是坏数据，不参与；0 是有效观测（极快的一步）
    }
  }
  if (!durations.length) return null
  durations.sort((a, b) => a - b)
  const mid = durations.length >> 1
  /* 偶数个配对时取两个中间值的平均 —— **不取整**：中位数在数学上就是 150.5 这种值，
   * 取整会把「差 1 毫秒」的两步强行压成同一格（200 会话窗口实测：不取整 199 个不同取值，
   * 取整掉到 196，正好削掉这个维度要量的分辨力）。时间戳本身是整毫秒，所以只有 .5 一种小数。 */
  return durations.length % 2 === 1 ? durations[mid] : (durations[mid - 1] + durations[mid]) / 2
}

/**
 * 每次工具调用平均带多少字参数（整数，v1.84.0）：
 *   argsCharsPerCall = 该会话所有 tool/call 的 data.arguments 字符数之和 ÷ tool/call 条数
 * 换句话说「一次调用塞进去多少字」。区分度来自「有没有把大段内容写进参数」（整文件写入 / 长补丁 /
 * 长命令），与 resultCharsPerCall（一次调用**拿回**多少字）是同一个单位的两个方向，不是同一条轴。
 *   · readFiles === 0（空目录 / 全读不到 / 解压失败 / 超预算）→ null（没量到，绝不伪造 0）；
 *   · callCount === 0（读到了、但一条 tool/call 都没有）→ **null**：分母为 0，均值无定义，
 *     给 0 读起来是「每次调用都不带参数」= 伪造（与 toolFailRatio / resultCharsPerCall 同一条铁律）；
 *   · callCount > 0 且 totalChars === 0 → **0** 是有效观测（有调用、参数全是空串）。
 * 四舍五入到整数：单位是「字」，半字符没有意义；也避免把 1234.5678 这种长尾巴塞进清单。
 * 导出给自测：「一条 tool/call 都没有」与「全读不到」两支都能直接钉死。
 */
export function argsCharsPerCallOf(totalChars, callCount, readFiles) {
  if (!(typeof readFiles === 'number' && readFiles > 0)) return null
  if (!(typeof callCount === 'number' && Number.isFinite(callCount) && callCount > 0)) return null
  if (!(typeof totalChars === 'number' && Number.isFinite(totalChars) && totalChars >= 0)) return null
  return Math.round(totalChars / callCount)
}

/**
 * 每条 assistant 消息平均多少字正文（整数，v1.84.0）：
 *   asstCharsPerMsg = 该会话所有 assistant/message 的正文块（type:'text' + type:'reasoning'）
 *                     字数之和 ÷ assistant/message 条数
 * 口径里**含 reasoning**：reasoning 是模型真实的产出量（实测 reasoning 块 2964 个 / 纯 text
 * 块只有 470 个，排除掉 reasoning 会让每会话均值从 ~1400 字掉到 ~54 字，正是这个维度要量的
 * 那部分差异）。tool-call 块不是正文，整块跳过（它的 arguments 算进 argsCharsPerCall）。
 *   · readFiles === 0（空目录 / 全读不到 / 解压失败 / 超预算）→ null（没量到，绝不伪造 0）；
 *   · messageCount === 0（读到了、但一条 assistant/message 都没有）→ **null**：分母为 0，
 *     给 0 读起来是「模型一个字都没说」= 伪造；
 *   · messageCount > 0 且 totalChars === 0 → **0** 是有效观测（有消息、正文全是空串）。
 * 四舍五入到整数（单位「字」，与 argsCharsPerCall 同一档）。
 * 导出给自测：分母为 0 与「真的没字」两支都钉在这里。
 */
export function asstCharsPerMsgOf(totalChars, messageCount, readFiles) {
  if (!(typeof readFiles === 'number' && readFiles > 0)) return null
  if (!(typeof messageCount === 'number' && Number.isFinite(messageCount) && messageCount > 0)) return null
  if (!(typeof totalChars === 'number' && Number.isFinite(totalChars) && totalChars >= 0)) return null
  return Math.round(totalChars / messageCount)
}

/**
 * 每条 assistant 消息平均多少 output token（整数，v1.84.0）：
 *   outputTokensPerMsg = Σ data.usage.outputTokens ÷ assistant/message 条数
 *   · readFiles === 0（没量到）/ messageCount === 0（分母为 0）→ null；
 *   · **usageHits === 0（有消息、但一条带合法 data.usage 的都没有）→ null**：
 *     这是本函数比 asstCharsPerMsg 多出的一支 —— 输出 token 走的是**另一条通道**
 *     （data.usage），它缺失说明这一趟没观测到输出量。给 0 会把「不知道」伪装成
 *     「模型不产 token」（与 jobDurationMs 的 settled / timed 分工同一条理由）；
 *   · usageHits > 0 且 totalTokens === 0 → **0** 是有效观测（真的一个 output token 都没产出）。
 * 四舍五入到整数：token 本身是整数，均值取整与清单里其它 token 口径一致。
 * 导出给自测：hits=0 → null 与 hits>0 且 0 → 真实 0 这两支相邻而行，变异必红。
 */
export function outputTokensPerMsgOf(totalTokens, usageHits, messageCount, readFiles) {
  if (!(typeof readFiles === 'number' && readFiles > 0)) return null
  if (!(typeof messageCount === 'number' && Number.isFinite(messageCount) && messageCount > 0)) return null
  if (!(typeof usageHits === 'number' && Number.isFinite(usageHits) && usageHits > 0)) return null
  if (!(typeof totalTokens === 'number' && Number.isFinite(totalTokens) && totalTokens >= 0)) return null
  return Math.round(totalTokens / messageCount)
}

/**
 * 每条 assistant 消息平均几个 stream 元素（2 位小数，v1.84.0）：
 *   streamElsPerMsg = Σ data.stream.length ÷ assistant/message 条数
 * 量的是「一条消息的流式增量被切成几段」：机械式的短回复（每段一大块）与逐字流式的会话
 * 元素数差很多，与消息字数不是同一条轴（实测对已发布 20 键 max|rho| 0.3052，最低的那个）。
 *   · readFiles === 0（没量到）/ messageCount === 0（分母为 0）→ null；
 *   · **streamHits === 0（有消息、但一条带 data.stream 数组的都没有）→ null**
 *     （这一趟没观测到 stream，不是「0 个元素」）；
 *   · streamHits > 0 且 totalEls === 0 → **0** 是有效观测（stream 全是空数组）。
 * 2 位小数：元素个数是整数、均值会带长尾巴；2 位实测 85 种不同取值 / 众数 6.5%
 * （200 会话窗口，最大众数在 8 个元素上）。**不多给位数**：再给一位只是把噪声当成分辨率。
 * 导出给自测：hits=0 → null 与 hits>0 且 0 → 真实 0 都在这里钉。
 */
export function streamElsPerMsgOf(totalEls, streamHits, messageCount, readFiles) {
  if (!(typeof readFiles === 'number' && readFiles > 0)) return null
  if (!(typeof messageCount === 'number' && Number.isFinite(messageCount) && messageCount > 0)) return null
  if (!(typeof streamHits === 'number' && Number.isFinite(streamHits) && streamHits > 0)) return null
  if (!(typeof totalEls === 'number' && Number.isFinite(totalEls) && totalEls >= 0)) return null
  return Math.round((totalEls / messageCount) * 100) / 100
}

/**
 * 一次工具调用典型要等多久（毫秒中位数）：
 *   toolLatencyMedianMs = median(tool/result.time - tool/call.time)，按 **callId** 配对
 * 「发出去 → 拿回来」的墙钟耗时。与 stepMedianMs（一个推理步骤）、jobDurationMs（后台任务）
 * 是三个不同粒度的耗时：它量的是**工具这一跳**本身（读写文件、跑命令、等一次检索）。
 *
 * 配对口径：按 **callId** 分组，同一个 id 下第 i 个 call 配第 i 个 result。
 *   为什么是 callId 而不是 (turn, step) 或 seq 相邻：callId 是这次调用的**身份**，
 *   它不依赖「两个数字单调」「行顺序等于 seq」这些外部性质 —— 两条调用交错发出、
 *   result **乱序**回来时，只有身份配对是对的，相邻/序号配对会把两次延迟互换
 *   （夹具 M5 就是拿这个咬住它的）。本机全量实测（1366 个会话 / 129006 call / 129636 result）
 *   三种配法都配到 129003 对、逐会话中位数完全相同 —— 说明这份数据里三者恰好等价，
 *   选 callId 是因为它在数据变乱时仍然成立，不是因为它在这里数字更好看。
 *   同一个 id 出现多次（实测 0 次，但契约上允许）时按到达顺序第 i 配第 i，与 stepMedianMs 一致。
 *   ⚠️ 配对必须等扫描结束：多文件拼接时行顺序不保证等于事件顺序，边扫边配会把
 *   「先 result 后 call」的拼法算成配对失败（与 stepMedianMs 同一支）。
 *   · readFiles === 0（空目录 / 全读不到 / 解压失败 / 超预算）→ null（没量到）；
 *   · 一对都配不上（没有 tool/call 或没有带 callId 的 result）→ **null**，不是 0
 *     —— 0 读起来是「每次调用都在同一毫秒返回」，那是伪造；
 *   · 负耗时（result 早于 call = 时钟回拨 / 写坏）不参与中位数，也不夹成 0（0 是「真的很快」）；
 *     全是负耗时 → null（没有一条可信的耗时）。
 * 中位数不取整：偶数个配对取两个中间值的平均（可能是 150.5 这种 .5 值），与 stepMedianMs 同口径。
 * 导出给自测：配对歧义（交错 + 乱序 result / 重复 id / 负耗时 / 一条都没配上）都在这一支上钉。
 */
export function toolLatencyMedianMsOf(calls, results, readFiles) {
  if (!(typeof readFiles === 'number' && readFiles > 0)) return null
  if (!Array.isArray(calls) || !Array.isArray(results)) return null
  /* 同 id 内按到达顺序收集时间戳：数组顺序就是扫描顺序，不在这里再排序 ——
   * 「先到的 call」配「先到的 result」就是它们各自的自然顺序（与 stepMedianMs 的 byKey 同构）。 */
  const byKey = (list) => {
    const map = new Map()
    for (const item of list) {
      if (!item || typeof item !== 'object') continue
      if (typeof item.id !== 'string' || !item.id) continue
      if (!Number.isFinite(item.time)) continue
      const bucket = map.get(item.id)
      if (bucket) bucket.push(item.time)
      else map.set(item.id, [item.time])
    }
    return map
  }
  const callTimes = byKey(calls)
  const resultTimes = byKey(results)
  const durations = []
  for (const [id, callList] of callTimes) {
    const resultList = resultTimes.get(id)
    if (!resultList) continue
    const count = Math.min(callList.length, resultList.length)
    for (let i = 0; i < count; i += 1) {
      const ms = resultList[i] - callList[i]
      if (ms >= 0) durations.push(ms) // 负耗时是坏数据，不参与；0 是有效观测（同一毫秒返回）
    }
  }
  if (!durations.length) return null
  durations.sort((a, b) => a - b)
  const mid = durations.length >> 1
  return durations.length % 2 === 1 ? durations[mid] : (durations[mid - 1] + durations[mid]) / 2
}

/* ── 流式延迟族（本版）：同一份 dt 原料上的三个切面，**最多只取一个进排序键** ──
 *
 * 原料（实测口径，1370 个会话 / 967679 行，**不是猜的**）：
 *   data.stream 里只有三种元素带 dt 数组（234203 个元素 / 52116625 个 dt 值）——
 *   text-chunks / reasoning-chunks / tool-call-chunks；第四种 `chunk` 元素只有绝对 time。
 *   dt[i] = 第 i 段到第 i+1 段的**间隔毫秒**，time0 = 第 0 段的时间戳（dt 长度 = 段数 - 1），
 *   且 time0 + Σdt 落在该块末尾（取样核对：time0 1796970672224、Σdt 79、消息末 chunk 1796970672303）。
 *   ⚠️ **dt 里有 -1 哨兵**：52116625 个值里 7 个，且全量最小负值就是 -1（没有别的负数）。
 *   扫描时就按 >= 0 过滤（与 stepMedianMs / toolLatencyMedianMs 同一支）。
 *
 * 三个切面（都是在**已过滤**的 dt 值上算，readFiles / 观测条数任一为 0 → null）：
 *   streamP90Ms    全会话 dt 的 90 分位（最近秩）：这个会话的「典型较差间隔」是多少毫秒
 *   streamMaxMs    全会话 dt 的最大值：最坏的一次停顿多长
 *   ttftMedianMs   每个 dt 块 dt[0] 的中位数 —— **评估过、没落地，代码已删**，理由见下
 *
 * 覆盖与分布（同一次全量实测，1370 个会话里 1340 个有 dt，= 97.7%）：
 *   streamP90Ms    127 种取值，众数 1ms 占 9.8%，p50 = 21ms   ← 真的在分布
 *   streamMaxMs    1220 种取值，众数 0.2%，p50 = 2371ms
 *   第三个切面     dt[0] 的中位数：66 种取值、**众数 0 占 80.0%**（窗口口径 46.2%）← 接近恒定值
 *
 * ⚠️ **三个同源**（同一份 dt / 同一批会话），最多只取一个进排序键：
 *   双口径实测（window 200 / full 1370，括号里是最高相关那对）：
 *     streamP90Ms   0.2434 / 0.4535（jobDurationMs / llmRetries）→ **通过并接线**
 *     streamMaxMs   0.4345 / 0.6762（stepMedianMs）               → 只进响应，不进排序键
 *     dt[0] 中位数  0.3046 / 0.3791（streamMaxMs）                → **否掉，已删**
 *   三者之间 rho = -0.43（P90 ~ 最大值，负相关）、0.31 / -0.38 —— 都没到 0.8，
 *   但这不代表可以收三个：它们量的是同一件事（流式增量到得多快），多收一个等于给下拉框
 *   多一行「看起来能排、其实同一份列表」的选项。
 *   **被删掉的那一个有两处硬伤，不是「rho 不好看」**：
 *     ① 名字骗人 —— dt[0] 是「块首段之后的第一个间隔」，time0 与第 0 段内容同一时刻到达，
 *        所以它不是「请求发出 → 第一个 token」。真正的 TTFT 要配 step/start.time（另一条记录），
 *        那已经不是这一个族的原料；把 dt[0] 叫 ttft 是字段名坑人的第六次。
 *     ② 分布接近恒定值 —— 全量 80.0% 的会话中位数正好是 0，按本仓库既有判据
 *        （众数占比 > 50%）它连「可排序的指标」都算不上。吊销比留着一个 80% 是 0 的下拉项好。
 *   streamP90Ms ~ streamMaxMs 是**负**相关，读法：P90 高（整体匀速偏慢）的会话往往没有
 *   极端的单次停顿，而 P90 低（平时很顺）的会话才偶尔有一次长停 —— 长尾与中位尾部是两个方向。
 *
 * 三条铁律（与其它指标同一套）：
 *   · readFiles === 0（空目录 / 全读不到 / 解压失败 / 超预算）→ null（没量到，绝不伪造 0）；
 *   · 一个有 dt 的元素都没有（stream 全是 `chunk` 元素 / 没有 assistant/message）→ null；
 *   · dt 全是哨兵（-1）→ null：这是「有流式块、但没有一条可信间隔」，不是「间隔 0」。
 *   · 而**真实的 0ms**（相邻两段在同一毫秒到达，实测 37988728 个值就是 0）→ **0 会原样发出去**。
 */

/** 直方图与分母都合法才算「有观测」：两支分工是「直方图有没有值」×「分母是不是 0」。 */
function streamGapObserved(hist, valueCount, readFiles) {
  if (!(typeof readFiles === 'number' && readFiles > 0)) return false
  if (!(hist instanceof Map) || hist.size === 0) return false
  return typeof valueCount === 'number' && Number.isFinite(valueCount) && valueCount > 0
}

/**
 * 流式增量的 90 分位（整数毫秒）：这个会话里「十个间隔里有九个不超过多少毫秒」。
 *
 * 为什么是 P90 而不是中位数：dt 的分布极度零膨胀（52116625 个值里 37988728 个是 0，占 72.9%），
 * 中位数在大多数会话上就是 0 —— 那是个开关，不是指标。P90 问的是「尾部有多长」，
 * 在零膨胀分布上仍然能分开「每 10 段卡 1 段」与「每 1000 段卡 1 段」。
 *
 * 算法是**最近秩**（nearest-rank）：把直方图按值升序铺开，取第 ceil(0.9 × N) 个值（N = 有效值个数）。
 * 不插值：插值会在 0 与 1 之间造出 0.5 这种时间戳上不存在的值，而这里量的是整数毫秒。
 *   · 观测不合法（没读到文件 / 没有 dt / dt 全是哨兵）→ null（见上面三条铁律）；
 *   · 全部间隔都是 0（相邻段同一毫秒到达）→ **0**，是有效观测。
 * 导出给自测：直方图 + 分母这两支与「真实 0」那一支相邻而行，变异必红。
 */
export function streamP90MsOf(hist, valueCount, readFiles) {
  if (!streamGapObserved(hist, valueCount, readFiles)) return null
  let total = 0
  for (const [, count] of hist) {
    if (typeof count === 'number' && Number.isFinite(count) && count > 0) total += count
  }
  if (!(total > 0)) return null
  const target = Math.ceil(0.9 * total)
  let seen = 0
  const values = [...hist.keys()]
    .filter((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0)
    .sort((a, b) => a - b)
  for (const value of values) {
    const count = hist.get(value)
    if (!(typeof count === 'number' && Number.isFinite(count) && count > 0)) continue
    seen += count
    if (seen >= target) return value // 最近秩：落在哪个取值上就报哪个（整数毫秒，不插值）
  }
  return values.length ? values[values.length - 1] : null
}

/**
 * 流式增量的最大值（整数毫秒）：这个会话里最长的一次「两段内容之间停了多久」。
 *
 * 与 streamP90Ms 是**同一条轴的两端**（一个问典型尾部、一个问最坏一次），互测 rho = -0.43 ——
 * 并不高，因为长尾与整体节奏本来就不同向：P90 高的会话常常是「匀速偏慢、没有极端停顿」，
 * P90 低的会话才可能偶尔卡一次几十秒（等审批 / 等子 Agent / 网络停摆）。
 *   · 观测不合法 → null（同上）；全部是 0 → **0** 是有效观测。
 * 上限才是它比 P90 多出来的信息：P90 会把一次 262 秒的停顿藏在尾部里看不见。
 * 导出给自测：直方图取最大值的这一支与 null 那一支相邻而行，变异必红。
 */
export function streamMaxMsOf(hist, valueCount, readFiles) {
  if (!streamGapObserved(hist, valueCount, readFiles)) return null
  let max = null
  for (const [value, count] of hist) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) continue
    if (!(typeof count === 'number' && Number.isFinite(count) && count > 0)) continue
    if (max === null || value > max) max = value
  }
  return max
}

/**
 * 读文件体量（readLinesMed）：这个会话读过的文件有多大 —— 所有 `read` 结果报的
 * **文件总行数**（meta.totalLines）的会话中位数。
 *
 * ## 语义核实（本仓库被字段名坑过 7 次，所以逐条核过）
 *
 * meta.totalLines 是**文件总行数**，不是「本次读了多少行」：
 *   · 全量盘扫描（1373 个会话 / 7675 条带 totalLines 的结果）：5678 条 lineCount < totalLines、
 *     1997 条相等（整文件读完）、**0 条** lineCount > totalLines —— 其它读法都解释不了这个方向；
 *   · 典型样本：offset 2860 / lines 120 / totalLines 3226；offset 1 / lines 1170 / totalLines 3226
 *     （同一个大文件两种读法报同一个总行数 —— 这就是「文件有多大」而不是「读了多少」）。
 *   这是本指标唯一的语义陷阱：把 totalLines 当成「读了多少」会变成「单次窗口大小」，
 *   与「文件体量」完全是两件事。
 *
 * ## 为什么是「会话中位数」而不是总和 / 最大值
 *
 * 总和随「读了几次」线性长（那是调用次数，已有 toolCalls / eventsPerCall 在量）；
 * 最大值被一次超大文件绑架（同一个文件读两次也算两次）。中位数回答「这个会话典型读的文件多长」。
 * 偶数个观测取中间两值的平均（可能带 .5），与 stepMedianMs / toolLatencyMedianMs 同一条口径。
 *
 * ## 铁律
 *   · readFiles === 0（空目录 / 全读不到 / 解压失败 / 超预算）→ null（没量到）；
 *   · 一条带 totalLines 的结果都没有（这个会话没读过文件 / 读的全是失败的调用）→ **null**；
 *   · 有观测 → 中位数；**真实的 0（读到的都是 0 行文件）会原样返回 0**，绝不折成 null ——
 *     「真的 0」与「没量到」是两件事，这个文件里已经为它写过 6 次注释了。
 * 导出给自测：空数组 / 没读到文件 / 真实 0 / 偶数取 .5 / 坏值过滤都在这一支上钉。
 */
export function readLinesMedOf(values, readFiles) {
  if (!(typeof readFiles === 'number' && readFiles > 0)) return null
  if (!Array.isArray(values)) return null
  const observed = []
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) observed.push(value)
  }
  if (!observed.length) return null
  observed.sort((a, b) => a - b)
  const mid = observed.length >> 1
  return observed.length % 2 === 1 ? observed[mid] : (observed[mid - 1] + observed[mid]) / 2
}

/**
 * 命令级失败率（shellFailRate，4 位小数）：**有退出码的 shell 结果**里 exitCode !== 0 的占比。
 *
 * ## 分母是什么、不是什么
 *
 * 分母 = 带 meta.opsShell.exitCode 的 tool/result 条数（全量实测 30474 条，**全部**来自 ops_bash）；
 * 分子 = 其中 exitCode !== 0 的条数（全量 839 条，占 2.75%）。
 * ⚠️ **不是**「所有 shell 工具的调用数」：同期的 pwsh 工具 28434 条结果里带 opsShell 的是 0 条
 * （它的 data.meta 只有 { cwd }）。按工具名把 pwsh 算成 shell，等于把 2.8 万条
 * 「没观测到退出码」的调用塞进分母并默认它们成功 —— 那是伪造。（bash / bash_fallback 两个旧
 * 名字同理：结果不带 exitCode，且它们全部 isError=true。）
 *
 * ## 与 toolFailRatio 是两套信号（实测，不是推理）
 *
 * 全量 30474 条带 exitCode 的 shell 结果里 **isError=true 的是 0 条**；
 * 反过来 51 条 isError=true 的 ops_bash 结果**一条都没有 exitCode**（那 743 条不带 opsShell 的
 * 结果里，51 条报错 = 起不来 / 参数被拒这类「命令没跑起来」，而不是「命令跑了并返回非 0」）。
 * 上一版记的「30474 条 shell 结果里 isError 从未为真」**核实为真，且正好就是这 30474 条**；
 * 但要说清它不等于「shell 永不报错」—— 报错的 51 条在另一个集合里，它们连退出码都没有。
 *
 * ## 为什么它只进 /sessions 响应、不进排序键
 *
 * 它是**事件率**而不是会话稳定属性：把同一批命令按到达顺序劈成两半分别算比率，
 * 两半的会话级 Spearman 只有 0.10（见 SESSION_SORT_KEYS 的注释）—— 排序出来的是噪声，
 * 换个时间窗就换一份列表。字段照发（有观测就有值），只是不提供下拉入口。
 *
 * ## 铁律
 *   · readFiles === 0（空目录 / 全读不到 / 解压失败 / 超预算）→ null（没量到）；
 *   · total === 0（一条带退出码的 shell 结果都没有）→ **null**：分母为 0，比率无定义，
 *     给 0 读起来是「一条命令都没失败」，那正是伪造；
 *   · 有观测、一条非 0 退出码都没有 → **真实的 0**（这个会话真的每条命令都退出 0）；
 *   · 分子大于分母（坏数据）→ null，不猜也不夹取（与 toolFailRatio / reasoningShare 同一纪律）。
 * 导出给自测：分母 0 / 真实 0 / 没读到文件 / 坏数据都在这一支上钉。
 */
export function shellFailRateOf(failures, total, readFiles) {
  if (!(typeof readFiles === 'number' && readFiles > 0)) return null
  if (!(typeof total === 'number' && Number.isFinite(total) && total > 0)) return null
  if (!(typeof failures === 'number' && Number.isFinite(failures) && failures >= 0)) return null
  if (failures > total) return null // 分子大于分母是坏数据，不猜也不夹取
  return Math.round((failures / total) * 10000) / 10000
}

/**
 * reasoning 占比（4 位小数）：带**非空 reasoning 文本**的 assistant 消息 ÷ assistant 消息条数。
 *
 * ## 口径为什么是「非空文本」而不是「有 reasoning 块」
 *
 * 两种算法在本机全量（1366 个会话）实测差得很远，而且差别不是精度问题：
 *
 *   算法A「有 reasoning 块」  有值的 1336 个会话 / 269 种取值 / **众数 1.0 占 43.3%**
 *                             p25 0.9655 / p50 0.9863 —— 接近恒定值
 *   算法B「reasoning 文本非空」1336 / 606 种 / 众数 0.8 只占 1.8%
 *                             p25 0.7125 / p50 0.8052 —— 真的在分布
 *
 * 根因在数据里：114911 个 reasoning 块有 **41221 个的 text 是空串**（35.9%）——
 * 流式占位块。于是「有块」几乎恒为真（只有 1 个会话「有块但无正文」），
 * A 量的是「这个会话开没开 reasoning」，一个开关；硬要求写着「恒定值不是指标」。
 * B 量的是「模型真的吐出推理正文的比例」，随会话从 0 到 1 连续变化，众数占比 1.8%。
 * 另一个候选「reasoning 字数 ÷ 正文字数」更差：中位数 0.9652、p25 0.9415，比 A 还集中
 * （reasoning 正文一般是 text 的几十倍，比值被压进一窄条）—— 不采纳。
 *
 * ## 铁律
 *   · readFiles === 0（空目录 / 全读不到 / 解压失败 / 超预算）→ null（没量到）；
 *   · messageCount === 0（读到了、但一条 assistant/message 都没有）→ **null**：分母为 0；
 *   · 有消息、但一条带非空 reasoning 文本的都没有 → **0** 是有效观测（这个会话真的没有推理正文）；
 *   · 分子大于分母（坏数据）→ null，不猜也不夹取（与 toolFailRatio 同一纪律）。
 * 4 位小数：与 userMessageShare 同一档；再给位数只是把噪声当分辨率。
 * 导出给自测：「有块但空」不算分子、0 与 null 相邻、坏数据这三支都钉在这里。
 */
export function reasoningShareOf(reasonMsgs, messageCount, readFiles) {
  if (!(typeof readFiles === 'number' && readFiles > 0)) return null
  if (!(typeof messageCount === 'number' && Number.isFinite(messageCount) && messageCount > 0)) return null
  if (!(typeof reasonMsgs === 'number' && Number.isFinite(reasonMsgs) && reasonMsgs >= 0)) return null
  if (reasonMsgs > messageCount) return null // 分子大于分母是坏数据，不猜也不夹取
  return Math.round((reasonMsgs / messageCount) * 10000) / 10000
}

/** 30 秒缓存（键是 root）：/health 与 /stats 都读它，只有 /sessions 会触发扫盘。 */
let sessionsCache = { root: null, at: 0, value: null }
/** 正在跑的扫盘：**{ root, promise }，必须带 root**。并发请求共用一次，不要把 8 秒预算乘成 N 份。
 *  为什么不能是一个裸 promise：那样「同 root 单飞」就退化成「任何 root 单飞」——
 *  扫 A 的时候把 GITTREE_SESSIONS_ROOT 切到 B，B 的请求会拿到 A 的结果（root 字段都是 A 的），
 *  B 一次都没扫过。生产上 sessionsRoot() 恒定（homedir 下的固定路径）所以走不到，
 *  但那是「恰好不会发生」，不是「不会发生」：单飞必须按 root 认领。
 *  为什么不是 Map<root, promise>：生产上 root 恒定，Map 只会多一份永远不被回收的状态。 */
let sessionsInflight = null
/** 扫盘真跑了几次（只增不减）。时序性质（单飞 / 跨 root / 所有权）靠计数断言，不靠耗时。 */
let sessionsScanCount = 0

/** 测试用：换 fixture 根之后必须清缓存，否则会读到上一个根的 30 秒旧结果。
 *  清 inflight 也是对的 —— 它只代表「当前这一次」。在飞的旧 promise 落地时走所有权检查
 *  （此时 sessionsInflight === own 已经为 false），**不会**误清之后新建的那一个。 */
export function resetSessionsCache() {
  sessionsCache = { root: null, at: 0, value: null }
  sessionsInflight = null
}

/** 测试用只读探针：扫盘次数 + 当前 inflight 认领的 root（生产代码不读它）。
 *  「跨 root 不串数据」「旧 promise 不清新 inflight」都是**时序**性质，
 *  用耗时断言会随机器抖；这里只暴露计数与归属，断言是确定性的。 */
export function sessionsScanInfo() {
  return {
    scans: sessionsScanCount,
    inflightRoot: sessionsInflight === null ? null : sessionsInflight.root,
  }
}

/* 导出给单测做「两条路径口径一致」的对照（生产代码只经 sessionsSnapshot 用它）。
 * 注意它有副作用：每调一次 sessionsScanCount += 1。 */
export async function scanSessions(root) {
  sessionsScanCount += 1 // 只给 sessionsScanInfo() 看：这趟真的扫了盘（缓存命中/单飞复用都不算）
  const { list, missing, rootAbsent } = listSessionDirs(root)
  list.sort((a, b) => (b.mtime - a.mtime) || a.id.localeCompare(b.id))
  const total = list.length
  /* 窗口上限每次扫盘读一次环境变量（缺省 200 = 历史口径，不设变量时行为逐字不变）。
   * 为什么是「读函数」而不是模块常量：审计要在**同一个进程**里先跑窗口口径、再跑全量口径，
   * 常量在 import 时就被冻住，第二个口径会静默复用第一个的窗口 —— 那正是本版要修的病。 */
  const limit = sessionsLimit()
  const truncated = total > limit
  /* 扫描窗口**固定**为窗口上限（缺省 SESSIONS_LIMIT = 200，可用 GITTREE_SESSIONS_LIMIT 抬高）行，
   * 不跟请求的 limit / offset 走 —— 这是契约，不是欠优化。
   * 最直觉的「优化」（按 limit 取前几条再 enrich）会同时改坏三件事：
   *   ① 排序键全都要测完才有值：只测 limit 条，就没有「谁最烧」的依据，
   *      limit=1 会退化成「mtime 最新那条」而不是 burn 最高那条；
   *   ② burn 的分母是**本窗口里三项各自的最大值**（见 burnMap）：窗口一缩分母就缩，
   *      每个会话的 burn 都跟着变形（只剩一条时恒等于 100）；
   *   ③ scanned / statsMissing / partial 描述「盘上有多少统计量可用」，也按这个窗口算，
   *      与「这次要发几行」无关 —— 窗口一缩它们就跟着缩水，等于谎报「统计更全 / 更缺」。
   * limit / offset 只在最后一刻切片（见 /sessions 的 page）。要让它变快，只能降低窗口里
   * **单个会话的测量成本**（或提高 SESSIONS_CONCURRENCY），不能减少窗口的行数。
   * 实测（本机 1247 个会话目录 / 窗口 200 / 冷缓存）：limit=1 与 limit=200 都是 ~6.1s ——
   * 同价不是 bug，是「limit=1 的答案同样需要测完 200 行」的必然结果。 */
  const top = list.slice(0, limit)
  /* 即使本机没有 zstd 也要跑 enrich：纯 .jsonl 会话本来就不需要解压，照样能统计。
   * 含 .zstd 的会话由 measureSession 自己降级为 null，partial 仍会如实为 true。 */
  /* 预算与窗口必须一起抬（环境变量各给一个）：只抬窗口会让更多会话撞上同一个 8 秒墙，
   * 全量口径拿到的仍是残缺统计。不设变量时这里是 8 秒，逐字不变。 */
  const { partial, statsMissing } = await enrichSessions(top, sessionsBudgetMs())
  // rootAbsent 就是「会话根还不存在」：ENOENT 才为 true，其余错误仍走 missing。
  // statsMissing 只数本次扫描窗口（top，最多 200 条）里统计没算出来的行数。
  return { root, missing, rootAbsent: rootAbsent === true, total, truncated, partial, statsMissing, all: list, sessions: top }
}

async function sessionsSnapshot() {
  const root = sessionsRoot()
  const fresh = sessionsCache.value
    && sessionsCache.root === root
    && Date.now() - sessionsCache.at < SESSIONS_CACHE_MS
  if (fresh) return sessionsCache.value
  /* 单飞**按 root 认领**：只复用「同一个 root」的那一次。
   * 不认 root 会把扫 A 的 promise 发给 B 的请求 —— B 拿到 A 的清单（连 root 字段都是 A），
   * 且 B 从头到尾没扫过盘。生产上 root 恒定，所以这一支恒为命中；它是正确性防线，不是优化。 */
  if (sessionsInflight && sessionsInflight.root === root) return sessionsInflight.promise
  /* 时序（改这段之前先读完）：
   *   ① 先建 own 对象并把 promise 占位成 null；
   *   ② 再把 promise 链建出来赋回 own.promise；
   *   ③ 最后才 sessionsInflight = own。
   * promise 回调（.then / .finally）**永远不会同步执行**（最早在下一个微任务），所以 ③ 一定
   * 先于 finally 跑到；这个顺序保证 finally 里读到的 sessionsInflight 已经是「写完之后」的状态，
   * 不会出现「对象还没登记，finally 就拿它去比所有权」的窗口。
   * 反过来写（先登记再去建链）在当前实现下也能跑，但它把不变式押在「scanSessions 一定异步」上，
   * 将来谁把 scanSessions 改成同步返回或提前 resolve 就会静默失守。 */
  const own = { root, promise: null }
  own.promise = scanSessions(root).then((value) => {
    sessionsCache = { root, at: Date.now(), value }
    return value
  }).finally(() => {
    /* 所有权检查：只有「当前 inflight 仍然是我」时才清。
     * 被 resetSessionsCache() 取代、或被另一个 root 认领之后，sessionsInflight !== own，
     * 这时绝不能置 null —— 否则会把别人正在跑的单飞抹掉，后面每个请求都重新扫一遍盘
     * （数据不错，但白烧一次 8 秒预算的扫盘）。 */
    if (sessionsInflight === own) sessionsInflight = null
  })
  sessionsInflight = own
  return own.promise
}

/**
 * 按 id 直接定位一个会话：只走目录 + 只 stat 命中那个会话的文件，**不 enrich、不解压**。
 * 返回 { id, project, dir, files } 或 null（找不到 / 根读不了 / id 不是合法会话名）。
 *
 * 为什么需要它：/history 只用 found 的两个字段 —— dir 与 files（拼缓存 fingerprint
 * `path:mtime:size`），一个统计字段都不看；而 sessionsSnapshot() 会跑完整
 * enrichSessions（窗口 200 个会话，解压 + 解析，实测冷缓存 ~6.3s）。
 * 也就是「为了拿到一份文件路径，给 200 个会话算了全套统计」——那是白烧。
 *
 * 为什么 files 不是另写一套：直接复用 sessionFiles()（listSessionDirs → makeSession 也是它），
 * 所以 path / size / mtime / zstd 四个字段的口径逐项相同（mtime = stat.mtimeMs 毫秒浮点、
 * size = 字节数、数组按 path 排序、zstd = 文件名后缀判断）。**少一个字段或换个单位，
 * fingerprint 就永远变，缓存永远命中不了** —— 那就从「慢一次」变成「每次都慢」。
 *
 * 目录布局与 listSessionDirs 完全一致：root/<project>/<session> 与 root/<session> 两种都认。
 * 两处细节必须跟它一样，否则会定位到老路径看不见（或看不见老路径能看见）的行：
 *   ① 根下的目录只有**有会话文件**才算会话（空目录会被当成项目目录继续往下看一层）；
 *   ② 顶层目录一旦有会话文件，就不再把它当项目目录往下看（老路径那里是 continue）。
 *
 * 同一个 id 出现在多个目录下时（布局允许，实际不会）：取 mtime 最大的那一行，同 mtime 保留
 * 先枚举到的 —— 与 `snapshot.all.find(...)` 在 scanSessions 的 mtime 降序稳定排序里挑到的一致。
 *
 * /stats 为什么不能复用它：/stats 要的是**统计值**（records / 各指标的 value.all 分母 / burn），
 * 定位到目录只是它的第一步，enrichSessions 一步都省不掉；复用它只会多遍历一遍目录。
 */
export function findSessionById(root, id) {
  // 防目录穿越的第一道，与 /history、/stats 里的顺序一致：先白名单正则，后拼路径。
  // `.` / `..` 本身符合白名单（点号是会话 id 的合法字符），但它们不是任何目录的名字，
  // 放过去就会在「根 / 项目目录」下拼出一个父目录（老路径靠枚举永远找不到这种 id）。
  if (typeof id !== 'string' || !id || id === '.' || id === '..' || !SESSION_ID_RE.test(id)) return null
  let top
  try {
    top = readdirSync(root, { withFileTypes: true })
  } catch {
    return null // 根不存在 / 读不了：与 scanSessions 一样，盘上就是没有这一行
  }
  let best = null
  /* mtime 口径与 makeSession 相同（有文件取文件 mtime 最大值，没文件退回目录 mtime）；
   * 只在「同一个 id 出现在多个目录」时用来决定取哪一行。 */
  const consider = (project, dir, files) => {
    let mtime = 0
    if (files.length) {
      for (const file of files) if (file.mtime > mtime) mtime = file.mtime
    } else {
      try {
        mtime = statSync(dir).mtimeMs
      } catch {
        mtime = 0
      }
    }
    if (best === null || mtime > best.mtime) best = { project, dir, files, mtime }
  }
  for (const entry of top) {
    if (!entry.isDirectory()) continue
    const dir = join(root, entry.name)
    const own = sessionFiles(dir)
    if (own.length) {
      // 会话直接躺在根下（老路径这种情况不再往下看一层，这里也一样）
      if (entry.name === id) consider('', dir, own)
      continue
    }
    /* 其余顶层目录当「项目目录」看一层：**读它的目录项，按名字精确匹配**。
     * 不拼路径再 stat：id 里点号合法，`.` / `..` / 末尾带点这类名字在 Windows 上能被
     * 「解析」到别的目录上去（拼出来一个盘上并不存在的会话）。readdir 的名字来自磁盘本身，
     * 与 listSessionDirs 枚举到的那些 sub.name 同源，匹配上了才是真存在的那一行。 */
    let subs
    try {
      subs = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const sub of subs) {
      if (!sub.isDirectory() || sub.name !== id) continue
      const sessionDir = join(dir, sub.name)
      consider(entry.name, sessionDir, sessionFiles(sessionDir))
    }
  }
  if (best === null) return null
  return { id, project: best.project, dir: best.dir, files: best.files }
}

/**
 * /health 的 sessions 摘要：**只读缓存，绝不为它去扫盘**（会话根可能有上千个目录，扫一次要解压几百个）。
 *
 * 冷缓存 = 还没扫过盘 = **不知道**，所以三个统计量一律 null，另配 cached:false。
 * 这里返回 0 是伪造：0 读起来是「一个会话都没有」，而实际可能有 972 个
 * （活实例实测：/health 报 total:0，同一时刻 /sessions 报 total:972）。
 * /health 恰恰是面板空白时第一个被查的诊断端点，伪造的 0 会让人查错方向。
 * 戒律：**算不出来就给 null，绝不伪造 0**（同 burn / pressure / callsPerTurn）。
 * 0 只留给「真扫过且确实是 0」，不用靠 total === null 去猜——cached 是显式标志。
 */
function sessionsCacheSummary() {
  const value = sessionsCache.root === sessionsRoot() ? sessionsCache.value : null
  if (!value) return { scanned: null, total: null, partial: null, cached: false }
  return { scanned: value.sessions.length, total: value.total, partial: value.partial, cached: true }
}

/**
 * 燃烧分的取整规则：**0–100.0 一位小数，四舍五入（round）**。
 *
 * 历史：最初是 Math.round（整数），整数刻度把 66 倍的长尾压成一格 —— 实测本机
 * 真实会话（records p50 382 / max 25367，66 倍）上，整数 round 的最低两格占 65.5%、
 * 只有 12 个不同取值；改成 ceil 反而更糟（最低两格 81.5%），因为它把小数部分大的
 * 会话全推进同一格。
 *
 * 真正的修法是把刻度改细十倍：`round(raw * 10) / 10`。同一批真实会话（n=200）
 * 四方案同分母对比：
 *   整数 round     → 12 个取值，最低格 3.5%，最低两格 65.5%
 *   整数 ceil      → 12 个取值，最低格 40.0%，最低两格 81.5%
 *   一位小数 round  → 37 个取值，最低格 **0.5%**，最低两格 **1.0%**
 *   一位小数 ceil  → 37 个取值，最低格 1.0%，最低两格 1.5%
 * 所以这里选 round：最低格与最低两格都更小，且取值数更多（37 > 36），
 * 同时它就是「读出来的数」——ceil 会把 83.5076 显示成 83.6（报高 0.09），
 * round 显示 83.5，与三项统计的字面读数一致。
 *
 * 为什么原生分 0 必须还是 0：三项都量到、但都是 0 是**真实的 0**（空会话），
 * 抬到 0.1 就是把「什么都没发生」伪造成「有一点点燃烧」。同理「没统计出来」在出口
 * 仍是 null（见 publicSession / hasStats），不靠这里兜底 —— 0 只留给真的量到 0。
 *
 * 上限 100.0 用 min 收口：三项都取最大值时数学上正好 100，但浮点求和可能给出
 * 100.00000000000001，×10 后 round 会得到 1001 —— 所以先收口到 1000 再除以 10，
 * 不让取整规则突破契约上界（1000 / 10 = 100）。
 */
export function burnScore(raw) {
  if (!Number.isFinite(raw) || raw <= 0) return 0
  return Math.min(1000, Math.round(raw * 10)) / 10
}

/**
 * 燃烧分 = 100 × (0.5·records/最大值 + 0.3·compactions/最大值 + 0.2·toolCalls/最大值)。
 * 取整规则不在这里：见上面的 burnScore（round，0–100.0 一位小数，上限收口）。
 * 分母取这份清单里三项各自的最大值（至少 1），**按整份清单算**，
 * 所以同一个会话的 burn 不会因为 limit / q / 排序而变形。
 * 三项为 null（没算出来：超预算、解不动、空目录）**在这个内部函数里**按 0 计入 ——
 * 它只负责给出可比较的排序分数。对外那份 burn 是不是 null 由 hasStats 判定（见 publicSession），
 * 否则「没统计」会被这个 0 冒充成「最轻」。返回 Map<会话对象, number>。
 */
function burnMap(list) {
  let maxRecords = 1
  let maxCompactions = 1
  let maxToolCalls = 1
  for (const session of list) {
    if (typeof session.records === 'number' && session.records > maxRecords) maxRecords = session.records
    if (typeof session.compactions === 'number' && session.compactions > maxCompactions) maxCompactions = session.compactions
    if (typeof session.toolCalls === 'number' && session.toolCalls > maxToolCalls) maxToolCalls = session.toolCalls
  }
  const scores = new Map()
  for (const session of list) {
    const records = typeof session.records === 'number' ? session.records : 0
    const compactions = typeof session.compactions === 'number' ? session.compactions : 0
    const toolCalls = typeof session.toolCalls === 'number' ? session.toolCalls : 0
    // 原生分只算到小数，取整规则只在 burnScore 里写一遍（×10 round + 上限收口）
    scores.set(session, burnScore(100 * (0.5 * records / maxRecords
      + 0.3 * compactions / maxCompactions
      + 0.2 * toolCalls / maxToolCalls)))
  }
  return scores
}

/** 排序取值：null = 「没算出来」，不论 asc/desc 一律排末尾（它不是 0，不该混进真实数字里）。 */
function sortValue(session, key, scores) {
  if (key === 'burn') {
    // 与 publicSession 共用 hasStats：没统计出来的会话 burn 是 null（排末尾），不是 0
    if (!hasStats(session)) return null
    const score = scores.get(session)
    return typeof score === 'number' ? score : null
  }
  // 压力：与 publicSession 同一个 pressureOf。null（没统计 / 0 条记录）交给上面的 null 末尾规则，
  // 绝不折成 0 —— 0 在升序里会混进真实数字里冒充「最轻」。
  if (key === 'pressure') return pressureOf(session)
  // 均匀度：与 publicSession 同一个字段。null（没算出来 / 唯一工具 < 2 / 0 次调用）
  // 同样交给上面的 null 末尾规则 —— 0 在降序里会排到「最偏科」那一头去冒充真实取值。
  if (key === 'toolEvenness') return typeof session.toolEvenness === 'number' ? session.toolEvenness : null
  /* 密度趋势：与 publicSession 同一个字段（已经 2 位小数）。null（事件 < 20 / 前 half 0 次调用 /
   * 没量到）同样交给末尾规则 —— 拿 0 顶替会在升序里排最前，冒充「急速减速」。 */
  if (key === 'callDensityTrend') return typeof session.callDensityTrend === 'number' ? session.callDensityTrend : null
  /* 每次调用的事件数：与 publicSession 同一个字段（已经 2 位小数）。null（0 次调用 /
   * 0 条事件 / 没量到）同样交给末尾规则 —— 拿 0 顶替会在升序里排最前，冒充「零空隙」。 */
  if (key === 'eventsPerCall') return typeof session.eventsPerCall === 'number' ? session.eventsPerCall : null
  /* 每个事件的输入 token：与 publicSession 同一个字段（已经 2 位小数）。null（0 条事件 /
   * 整份会话没有 usage / 没量到）同样交给末尾规则 —— 拿 0 顶替会在升序里排最前，
   * 冒充「零上下文」，而真相是「没量到」。 */
  if (key === 'tokenInputPerEvent') return typeof session.tokenInputPerEvent === 'number' ? session.tokenInputPerEvent : null
  /* 输出/输入 token 比：与 publicSession 同一个字段（已经 3 位小数）。null（输入 0 / 输出 0 /
   * 没量到）同样交给末尾规则 —— 拿 0 顶替会在升序里排最前，冒充「读了很多却一个字没写」。 */
  if (key === 'outputInputRatio') return typeof session.outputInputRatio === 'number' ? session.outputInputRatio : null
  /* 调用间隔变异系数：与 publicSession 同一个字段（已经 3 位小数）。null（调用 < 3 次 /
   * 平均间隔 0 / 没量到）同样交给末尾规则 —— 拿 0 顶替会在升序里排最前，冒充「机械式节奏」。
   * 真实的 0（间隔全相等）在这里是**普通数字 0**，照常参与排序。 */
  if (key === 'callGapCv') return typeof session.callGapCv === 'number' ? session.callGapCv : null
  /* 用户消息占比：与 publicSession 同一条判据。**这里是本文件唯一把 0 当真实取值排的键** ——
   * 0 表示「人一次都没说话」这个有效观测，必须参与排序（升序排最前、降序排最后），
   * 只有 null（0 条事件 / 没统计到）交给末尾规则。把 0 也当 null 会让全自动会话
   * 在所有排序下都沉到末尾，看起来像「没测过」。 */
  if (key === 'userMessageShare') return typeof session.userMessageShare === 'number' ? session.userMessageShare : null
  /* 每轮工具调用数：与 publicSession 同一个字段（已经 1 位小数）。null（可配对回合为 0 /
   * 没量到）交给末尾规则 —— 拿 0 顶替会在升序里排最前，冒充「每轮零次调用」。
   * 真实的 0（有回合、一次工具没调）在这里是普通数字 0，照常参与排序。 */
  if (key === 'callsPerTurn') return typeof session.callsPerTurn === 'number' ? session.callsPerTurn : null
  /* LLM 重试次数（整数）：与 publicSession 同一个字段。null（没量到）交给末尾规则 ——
   * 拿 0 顶替会在降序里排到「零重试」那一头，冒充「一次都没重试过」。
   * 真实的 0（读到文件、里面没有 llm/retry）在这里是普通数字 0，照常参与排序。 */
  if (key === 'llmRetries') return typeof session.llmRetries === 'number' ? session.llmRetries : null
  /* 后台任务总耗时（整数毫秒，v1.81.0）：与 publicSession 同一个字段。null（没量到）交给末尾
   * 规则 —— 拿 0 顶替会在升序里排最前，冒充「零耗时」。真实的 0（一条 job/settled 都没有）
   * 在这里是普通数字 0，照常参与排序。 */
  if (key === 'jobDurationMs') return typeof session.jobDurationMs === 'number' ? session.jobDurationMs : null
  /* 工具调用失败率（4 位小数，v1.82.0）：与 publicSession 同一个字段。null（没量到 /
   * 一条 tool/result 都没有 = 分母为 0）交给末尾规则 —— 拿 0 顶替会在降序里排到「零失败」那一头，
   * 冒充「一次都没失败」。真实的 0（有结果、全是 isError:false）在这里是普通数字 0，照常参与排序。 */
  if (key === 'toolFailRatio') return typeof session.toolFailRatio === 'number' ? session.toolFailRatio : null
  if (key === 'mtime' || key === 'bytes') return session[key] // 扫盘时就一定有，不会 null
  return typeof session[key] === 'number' ? session[key] : null
}

/** 比较器：null 永远在末尾；相等返回 0，交给 Array#sort 的稳定性（上游是 mtime 降序 + id 升序）。 */
function compareSessions(key, order, scores) {
  return (a, b) => {
    const left = sortValue(a, key, scores)
    const right = sortValue(b, key, scores)
    if (left === null && right === null) return 0
    if (left === null) return 1
    if (right === null) return -1
    if (left === right) return 0
    return order === 'asc' ? left - right : right - left
  }
}

/** 解析 /sessions 的查询参数：未知 sort 回落 burn（不报错），order 只认 asc，
 *  limit 夹在 1..sessionsMaxLimit()（缺省 200），offset 夹在 0..SESSIONS_MAX_OFFSET（非法值一律当 0，
 *  与 limit 的宽容策略一致）。 */
function sessionsQuery(url) {
  const sortRaw = url.searchParams.get('sort') || ''
  const sort = SESSION_SORT_KEYS.includes(sortRaw) ? sortRaw : 'burn'
  const order = url.searchParams.get('order') === 'asc' ? 'asc' : 'desc'
  const limitRaw = Number(url.searchParams.get('limit'))
  /* 上限跟着窗口走（sessionsMaxLimit）：GITTREE_SESSIONS_LIMIT 不设时两者都是 200，
   *  clamp 语义与历史逐字一致（limit=9999 → 200）。取 Math.max 所以永远不会比默认上限更小。 */
  const limit = Number.isFinite(limitRaw) && limitRaw > 0
    ? Math.min(Math.floor(limitRaw), sessionsMaxLimit())
    : SESSIONS_DEFAULT_LIMIT
  /* offset：翻页起点。缺省 / 空串 / 负数 / 非数字（NaN、abc）都当 0 —— 翻页参数不值得 400，
   * 和 limit 一样宽容处理。超出 picked.length 由 slice 自然给出空数组，不在这里报错。 */
  const offsetRaw = Number(url.searchParams.get('offset'))
  const offset = Number.isFinite(offsetRaw) && offsetRaw > 0
    ? Math.min(Math.floor(offsetRaw), SESSIONS_MAX_OFFSET)
    : 0
  // q：标题与 id 的不区分大小写子串匹配；空串/全空白 = 不过滤
  const q = (url.searchParams.get('q') || '').trim().toLowerCase()
  return { sort, order, limit, offset, q }
}

/** 标题或 id 命中 q 就算匹配（q 已经小写化；两者都没有就只剩 id）。 */
function matchesQuery(session, q) {
  if (!q) return true
  if (typeof session.title === 'string' && session.title.toLowerCase().includes(q)) return true
  return session.id.toLowerCase().includes(q)
}

/** 本次真正统计出数字的会话数：records 非 null 才算；null 是「没算出来」，不充数。 */
function countScanned(list) {
  let scanned = 0
  for (const session of list) if (typeof session.records === 'number') scanned += 1
  return scanned
}

/**
 * Host 插件体：注册六条路由。
 * @param ctx Cordis 上下文（webServer / connection 由 inject 保证）。
 */
export function apply(ctx) {
  const fence = (req, res) => {
    const connection = ctx.get('connection')
    const rejection = connection && typeof connection.requestRejection === 'function'
      ? connection.requestRejection(req)
      : undefined
    if (rejection === undefined) return false
    res.statusCode = rejection
    res.end()
    return true
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: `${ROUTE}/apps`,
    handler: async (req, res) => {
      if (fence(req, res)) return
      if (req.method !== 'GET') return methodNotAllowed(res, 'GET')
      const { apps, source, error } = appsSnapshot()
      // apps 字段保持不变（客户端与老测试依赖它）；source/error 让「为什么是空的」可解释
      sendJson(res, 200, { apps: apps.map(publicApp), source, error })
    },
  }), 'git-tree: GET /git-tree/apps')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: `${ROUTE}/health`,
    handler: async (req, res) => {
      if (fence(req, res)) return
      if (req.method !== 'GET') return methodNotAllowed(res, 'GET')
      const { apps, source, error } = appsSnapshot()
      /* 三个版本类字段各回答一个不同的问题，别混：
       * version     = 本模块**加载时**的 package.json 版本（这个进程真正在跑的那一版）。
       * repoVersion = 磁盘上 package.json 的现值（**每次请求现读**）。
       * stale       = **Host 代码**（本文件）变了 → 只有重启 DSH 才看得到。
       *               比的是内容 sha256，不是版本号：升号只改了 client.js / 文档时它是 false。
       *               指纹算不出来（文件没了 / 读不到）→ 退回旧的版本号比较，不报 false。见 staleFromHashes。
       * clientStale = **浏览器代码**（client.js）变了 → 刷新页面就能看到，不用重启。
       *               同样算不出来时退回版本号比较：刷新比重启便宜，这一侧宁可多说一句。
       * 两个都是布尔，且互相独立：只改 client.js 时 stale=false / clientStale=true，
       * 这正是旧实现分不出来的两种「更新」。 */
      const repoVersion = readRepoVersion()
      const versionStale = repoVersion !== null && VERSION !== null && repoVersion !== VERSION
      const stale = staleFromHashes(LOADED_HOST_HASH, fileHash(SELF_PATH), versionStale)
      const clientStale = staleFromHashes(LOADED_CLIENT_HASH, fileHash(CLIENT_PATH), versionStale)
      // sessions 只读缓存：health 绝不为它去扫盘（会话根可能有上千个目录）
      sendJson(res, 200, {
        ok: true, source, count: apps.length, error, version: VERSION, repoVersion, stale, clientStale,
        sessions: sessionsCacheSummary(),
      })
    },
  }), 'git-tree: GET /git-tree/health')

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: `${ROUTE}/icon`,
    handler: async (req, res) => {
      if (fence(req, res)) return
      if (req.method !== 'GET') return methodNotAllowed(res, 'GET')
      const pathname = new URL(String(req.url), 'http://localhost').pathname
      /* 畸形百分号编码（% / %zz / %E0%A4%A）会让 decodeURIComponent 抛 URIError。
       * 以前这一行不在任何 try 里：整个 handler 抛出，一个字节都没写，连 500 都没有
       * （客户端看到的是连接被掐断）。这属于「请求本身格式错」，不是「资源不存在」
       * → 400 bad-request，与本文件既有的 400 bad-request / 415 / 413 口径一致。 */
      let id
      try {
        id = decodeURIComponent(pathname.slice(`${ROUTE}/icon`.length).replace(/^\//, ''))
      } catch {
        return sendJson(res, 400, { code: 'bad-request' })
      }
      const app = readApps().find(entry => entry.id === id)
      if (!app || !app.icon) return sendJson(res, 404, { code: 'not-found' })
      const file = resolve(ICON_DIR, app.icon)
      // 图标只能来自 icons/ 目录。比到「目录 + 分隔符」而不是裸目录名：
      // 裸前缀会把同级的 icons-evil/ 判成合法路径，等于开了个绕过口子。
      if (!file.startsWith(ICON_ROOT) || !existsSync(file)) return sendJson(res, 404, { code: 'not-found' })
      /* existsSync 对**目录**也返回 true。icon 指到目录时会走到下面的 createReadStream，
       * 读到 EISDIR 时响应头已经发出去了，只能在 .on('error') 里 res.end() ——
       * 客户端拿到的是 200 + 0 字节的「空图片」，比 404 更难排查。
       * 所以必须是**真的文件**才发 200；statSync 可能抛（权限/竞态/刚好被删），
       * 抛了同样按「不存在」处理（404），而不是让它变成又一个静默的 200。 */
      let isFile = false
      try { isFile = statSync(file).isFile() } catch { isFile = false }
      if (!isFile) return sendJson(res, 404, { code: 'not-found' })
      res.statusCode = 200
      res.setHeader('content-type', file.endsWith('.svg') ? 'image/svg+xml' : 'image/png')
      res.setHeader('cache-control', 'public, max-age=300')
      createReadStream(file).on('error', () => { try { res.end() } catch { /* ignore */ } }).pipe(res)
    },
  }), 'git-tree: GET /git-tree/icon/<id>')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: `${ROUTE}/launch`,
    handler: async (req, res) => {
      if (fence(req, res)) return
      if (req.method !== 'POST') return methodNotAllowed(res, 'POST')
      const essence = String(req.headers['content-type']).split(';', 1)[0].trim().toLowerCase()
      if (essence !== 'application/json') return sendJson(res, 415, { code: 'unsupported-media-type' })
      let text
      try {
        text = await readBody(req)
      } catch {
        return sendJson(res, 400, { code: 'bad-request' })
      }
      if (text === null) return sendJson(res, 413, { code: 'payload-too-large' })
      let payload
      try {
        payload = JSON.parse(text)
      } catch {
        return sendJson(res, 400, { code: 'bad-json' })
      }
      const id = payload && typeof payload.id === 'string' ? payload.id : ''
      const app = readApps().find(entry => entry.id === id)
      if (!app) return sendJson(res, 404, { code: 'unknown-app', message: `apps.json 里没有 ${id}` })
      const result = runApp(app, ctx, payload)
      sendJson(res, result.ok ? 200 : 400, result)
    },
  }), 'git-tree: POST /git-tree/launch')

  // 会话清单：只读 Host 磁盘。扫盘最坏 ~8 秒，所以结果缓存 30 秒并有总预算，
  // 超预算的会话统计字段为 null（partial:true），外面要能区分「0 条」和「没算出来」。
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: `${ROUTE}/sessions`,
    handler: async (req, res) => {
      if (fence(req, res)) return
      if (req.method !== 'GET') return methodNotAllowed(res, 'GET')
      const root = sessionsRoot()
      // sort/order/limit/offset/q 都在**整份清单**（缓存里的 all）上做，最后才切片：
      // burn 的分母必须按全部扫描到的会话算，否则同一会话会随 limit 变化抖出不同的分。
      // offset 也是切片参数：它只决定「从第几条开始发」，绝不参与 total/truncated 的计算。
      const { sort, order, limit, offset, q } = sessionsQuery(new URL(String(req.url), 'http://localhost'))
      try {
        const value = await sessionsSnapshot()
        const scores = burnMap(value.all)
        const picked = value.all.filter(session => matchesQuery(session, q))
        picked.sort(compareSessions(sort, order, scores))
        /* 分页：offset 超出 picked.length 时 slice 给出空数组（200，不报错）。
         * hasMore 由「发出去之后还剩多少」算，用**实发条数**而不是 limit —— 语义上直接
         * 对应「已经发出去几条」，不依赖 slice 的截断行为：将来 page 的来源换成别的
         * （比如先过滤再截、或按预算截断），这个表达式仍然成立。
         * 这是**防御性写法，不是修复某个已知 bug** —— 当前 page 就是 slice 出来的，
         * page.length = min(limit, total-offset)，offset + page.length 与 offset + limit
         * 在现有实现里恒等，不存在「limit 会把 hasMore 算成 true」这回事。 */
        const page = picked.slice(offset, offset + limit)
        sendJson(res, 200, {
          ok: true,
          root: value.root,
          total: value.total,      // 扫到的会话目录总数（可能 > sessions.length）
          // 列目录时读不到的项数。listSessionDirs 现在只把「根整个读不了」记成 true，
          // 这里统一成整数（读不到根 = 1 项），协议里 missing 是计数不是布尔。
          missing: value.missing === true ? 1 : (Number.isInteger(value.missing) ? value.missing : 0),
          /* 会话根还不存在（全新用户 / 这个项目从没跑过会话）：missing=0 + rootAbsent=true 才说得对，
           * 客户端可以显示「还没有会话」而不是「读不到」。老 Host 没有这个键 → 客户端按 false 处理，
           * 与现有行为一致；这里也强制成布尔，不把 undefined 漏给客户端。 */
          rootAbsent: value.rootAbsent === true,
          scanned: countScanned(value.all), // 本次真统计出数字的会话数
          truncated: value.truncated,
          partial: value.partial,
          /* 有几行的统计没算出来（整数）：partial 只说「有不完整的」，这个说「有几行」。
           * 口径 = 本次扫描窗口（sessions 那 ≤200 条）里 statsReady === false 的行数，
           * 与发出去的行共用同一份扫描结果；**不按 offset/limit 的页重算** ——
           * 翻页是切片，不会改变「总共有几行没算出来」这件事。 */
          statsMissing: Number.isInteger(value.statsMissing) ? value.statsMissing : 0,
          sessions: page.map(session => publicSession(session, scores.get(session))),
          /* 还能不能翻：offset + 本页实发条数 < 过滤排序后的总数。客户端不用自己算。
           * 注意 truncated 与 hasMore 讲的是两件事：truncated=「不是所有会话都有统计」，
           * hasMore=「还有没发出去的会话行」。翻页不会让 truncated 变假：
           * 741 个翻到的会话 records/compactions/burn 仍然是 null（量不到就是 null）。 */
          hasMore: offset + page.length < picked.length,
        })
      } catch (error) {
        // 扫盘失败不该让侧栏 500：给一个诚实但可用的空清单
        sendJson(res, 200, {
          ok: true,
          root,
          total: 0,
          missing: 0,
          rootAbsent: false, // 扫盘本身抛错 ≠ 目录不存在；不借这个键掩盖真错误
          scanned: 0,
          truncated: false,
          partial: true,
          statsMissing: 0, // 一条清单都没发出去：没有可解释的空白行，0 是对的
          error: error instanceof Error ? error.message : String(error),
          sessions: [],
          hasMore: false, // 没有清单 = 翻不动，别让客户端以为还能再拉
        })
      }
    },
  }), 'git-tree: GET /git-tree/sessions')

  // 单会话统计：sessionId 先过白名单正则，再用 resolve 后的前缀比对兜一层。
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: `${ROUTE}/stats`,
    handler: async (req, res) => {
      if (fence(req, res)) return
      if (req.method !== 'GET') return methodNotAllowed(res, 'GET')
      const url = new URL(String(req.url), 'http://localhost')
      const id = url.searchParams.get('sessionId') || ''
      // 白名单正则就是穿越防护的第一道：../ 与绝对路径都进不来
      if (!id || !SESSION_ID_RE.test(id)) return sendJson(res, 400, { code: 'bad-request' })
      const root = sessionsRoot()
      let value
      try {
        value = await sessionsSnapshot()
      } catch {
        return sendJson(res, 404, { code: 'not-found' })
      }
      const found = value.all.find(session => session.id === id)
      if (!found) return sendJson(res, 404, { code: 'not-found' })
      // 第二道（安全底线）：解析后必须真的在会话根内，比到「根 + 分隔符」
      if (!resolve(found.dir).startsWith(root + sep)) return sendJson(res, 404, { code: 'not-found' })
      /* 现场补算：只针对「这一行还没统计过」的会话（扫描窗口外 / 上一轮超预算）。
       * measured 三态：undefined = 没算（本来就有统计，或空目录没有可读文件）；
       * null = 算了但超预算；对象 = 算出来了（可能带 degraded）。
       * 走 measureSessionExclusive —— 这条入口不在 enrichSessions 的 worker 池里，
       * 但同样要解压整份磁盘历史，不能成为绕过 SESSIONS_CONCURRENCY 的后门。 */
      let measured
      if (found.records === null && found.files.length) {
        measured = await measureSessionExclusive(found)
      }
      /* ⚠️ 补算结果只进**副本**，绝不回写 found。found 是 sessionsSnapshot() 缓存（30 秒）
       * 里那一行**本身**：就地 Object.assign 会把整份快照改脏 —— 下一个 /sessions 的
       * scanned 会凭空 +1，burn 的分母（records / compactions / toolCalls 各自的最大值）
       * 也跟着变，于是「只是看了一眼某个会话的详情」就改写了另一个请求的答案，
       * 而磁盘一个字都没动。同一份磁盘数据必须永远给出同一个答案：补算只影响这一个响应。
       *
       * 拷贝深度：浅拷贝 + 三个嵌套统计对象各复一层。出口今天只读标量
       * （publicSession / burnMap 全读标量，sendJson 只做序列化），所以浅拷贝够用；
       * 但「响应对象与缓存行共享引用」本身就是下一次污染的入口（将来谁写一下
       * view.retries.byCode 就把缓存改了），而复一层只花一次小对象拷贝，不值得留坑。 */
      const view = Object.assign({}, found, measured || {})
      // 只在这一趟真的算过时改 statsReady：没算就保留 found 上的原值，绝不清零
      if (measured !== undefined) view.statsReady = statsReadyOf(measured)
      for (const key of NESTED_STAT_KEYS) {
        if (view[key] && typeof view[key] === 'object') view[key] = Object.assign({}, view[key])
      }
      if (view.retries && view.retries.byCode && typeof view.retries.byCode === 'object') {
        view.retries.byCode = Object.assign({}, view.retries.byCode)
      }
      /* 从这里往下**一律读 view，不许读 found**：刚补算出来的 records / rhythm /
       * effectiveness / dispatch / turns / retries 只存在于副本上，读 found 等于把它们
       * 全丢掉 —— 这是这次改动最容易漏的一处。 */
      /* 压缩节奏走的是同一条 measureSession：它解压的是**整份磁盘历史**，
       * 所以这里看到的是全会话上百次压缩，而不是面板窗口里的那几次。（实测最大会话 134 次）
       * 没量过（空目录 / 本机解不动 zstd / 超预算）就是 null —— 不伪造成 steady 或 0。 */
      const rhythm = view.rhythm === undefined ? null : view.rhythm
      /* 压缩有效性：与 rhythm 同一条 measureSession 算出来（同一份磁盘历史）。
       * 没量过（空目录 / 本机解不动 zstd / 超预算）就是 null，不伪造成 unknown。 */
      const effectiveness = view.effectiveness === undefined ? null : view.effectiveness
      /* 派发结构：与 rhythm / effectiveness 同一条 measureSession 算出来（同一份磁盘历史）。
       * 没量过（空目录 / 本机解不动 zstd / 超预算）就是 null —— 不伪造成「0 次派发 / 0% 并行」。 */
      const dispatch = view.dispatch === undefined ? null : view.dispatch
      /* 回合耗时：同样出自那一条 measureSession（同一份磁盘历史）。
       * 没量过就是 null —— 不伪造成「0 个回合 / 0 毫秒」。 */
      const turns = view.turns === undefined ? null : view.turns
      /* 工具调用数 / 每轮工具调用数：两个字段都来自同一份 measureSession（不为了这两个字段
       * 再读一遍会话文件，30MB 大会话读一次 ~0.85s）。callsPerTurn **不再在这里现算** ——
       * 从 v1.59.0 起它由 measureSession 那一趟算好，/sessions 清单读同一个值，
       * 两个端点因此逐字相同（现算会随 turns 取法漂移，那是两套口径）。
       * 没量到就是 null —— 不伪造成「0 次调用 / 0.0 次每轮」。 */
      const { calls } = callsStats(view.toolCalls, turns)
      const callsPerTurn = typeof view.callsPerTurn === 'number' ? view.callsPerTurn : null
      /* 重试结构：同样出自那一条 measureSession（同一份磁盘历史）。
       * 没量到（空目录 / 本机解不动 zstd / 超预算）就是 null；量到了但一次没重试是
       * { total: 0, kinds: 0, byCode: {} } —— 量到 0 是 0，量不到才是 null。 */
      const retries = view.retries === undefined ? null : view.retries
      /* burn 与清单用同一份分母，但**分母不能被这次补算看见**：把这一行换成副本再算一遍
       * （数组只是指针复制，O(n) 与 /sessions 自己每次都跑的 burnMap 同价）。于是窗口外的
       * 会话在 /stats 里拿到的是「如果扫描窗口包含它」的那个分，而 /sessions 下一次仍然
       * 看到它 records=null / burn=null —— 两边都没有改口。 */
      const scores = burnMap(value.all.map(row => (row === found ? view : row)))
      sendJson(res, 200, {
        ok: true, session: publicSession(view, scores.get(view)), rhythm, effectiveness, dispatch, turns,
        calls, callsPerTurn, retries,
      })
    },
  }), 'git-tree: GET /git-tree/stats')

  // 完整历史：从磁盘解压会话文件，映射成面板能直接消费的节点，分页返回。
  // 浏览器半边只能读 legacy.nodes 的当前窗口（那个 107 次压缩的会话只有 276 行），
  // 磁盘上却有 3 万多条 —— 这条路由就是把「Host 能读盘」这个能力借给面板。
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: `${ROUTE}/history`,
    handler: async (req, res) => {
      if (fence(req, res)) return
      if (req.method !== 'GET') return methodNotAllowed(res, 'GET')
      const url = new URL(String(req.url), 'http://localhost')
      const id = url.searchParams.get('sessionId') || ''
      // 白名单正则就是穿越防护的第一道：../ 与绝对路径都进不来
      if (!id || !SESSION_ID_RE.test(id)) return sendJson(res, 400, { code: 'bad-request' })
      const limitRaw = Number(url.searchParams.get('limit'))
      const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.floor(limitRaw), HISTORY_MAX_LIMIT) : HISTORY_DEFAULT_LIMIT
      const beforeRaw = Number(url.searchParams.get('before'))
      const before = Number.isFinite(beforeRaw) && beforeRaw > 0 ? Math.floor(beforeRaw) : null

      const root = sessionsRoot()
      /* 直接定位，不走 sessionsSnapshot()：这个端点只要 dir 与 files（拼缓存 fingerprint），
       * 一个统计字段都不用，而整份快照会给窗口里 200 个会话解压 + 解析（冷缓存实测 ~6.3s）。
       * 目录遍历与文件 stat 的口径见 findSessionById（files 四个字段与 scanSessions 逐项相同）。 */
      let found
      try {
        found = findSessionById(root, id)
      } catch {
        return sendJson(res, 404, { code: 'not-found' })
      }
      if (!found) return sendJson(res, 404, { code: 'not-found' })
      // 第二道（安全底线）：解析后必须真的在会话根内，比到「根 + 分隔符」
      if (!resolve(found.dir).startsWith(root + sep)) return sendJson(res, 404, { code: 'not-found' })
      if (!found.files || !found.files.length) {
        return sendJson(res, 200, { ok: true, sessionId: id, nodes: [], nextBefore: null, hasMore: false, totalRecords: 0, truncated: false })
      }
      // 缓存键：会话 id + 所有文件的 mtime/size 指纹。会话一旦追加就变了，自动失效。
      const fingerprint = found.files.map(f => f.path + ':' + f.mtime + ':' + f.size).join('|')
      const cachedEntry = historyCache.get(fingerprint)
      let mapped
      let timedOut = false
      if (cachedEntry) {
        mapped = { nodes: cachedEntry.nodes, totalRecords: cachedEntry.totalRecords }
        timedOut = cachedEntry.timedOut === true
        /* LRU 触碰：Map.get 不改插入顺序，只看不挪就等于 FIFO —— A/B/C 三个大会话来回点时，
         * 刚用过的 A 也会被后插入的 C 挤掉，再点回 A 又要重算（实测 1784ms）。
         * delete + set 把这条挪到队尾，淘汰时队头才是真正的「最久未用」。 */
        historyCache.delete(fingerprint)
        historyCache.set(fingerprint, cachedEntry)
      } else {
        const deadline = Date.now() + HISTORY_BUDGET_MS
        let read
        try {
          read = await readSessionLines(found.files, deadline)
        } catch (error) {
          return sendJson(res, 500, { code: 'unreadable', message: error instanceof Error ? error.message : String(error) })
        }
        if (read.degraded) {
          // 本机 Node 解不动 zstd：不假装成功，也不 500
          return sendJson(res, 200, {
            ok: true, sessionId: id, nodes: [], nextBefore: null,
            hasMore: false, totalRecords: 0, truncated: false, degraded: true,
          })
        }
        /* 读盘与映射共用同一个 deadline：读完剩下的时间就是映射的预算。
         * 读盘已经把总预算吃满时（read.timedOut），映射改用封顶的 HISTORY_MAP_GRACE_MS —— 否则
         * 「超时」会退化成「一条节点都不给」，客户端就会把「没读完」说成「记录被修剪光了」。
         * 两个阶段任何一个超时都算「数据不全」，一起记进缓存（缓存命中时同一个 timedOut 继续生效）。 */
        const mapDeadline = read.timedOut === true ? Date.now() + HISTORY_MAP_GRACE_MS : deadline
        mapped = mapRecords(read.lines, mapDeadline)
        timedOut = read.timedOut === true || mapped.timedOut === true
        // 写缓存（只留最近 N 个会话）
        historyCache.set(fingerprint, {
          nodes: mapped.nodes, totalRecords: mapped.totalRecords, timedOut : timedOut, at: Date.now(),
        })
        /* 淘汰只有这一段，且放在 set 之后：set 后最多超出 1 条，用 while 是收口而不是必需 ——
         * 将来 MAX 变小或一次写多条都不会留下「只删一条不够」。死循环不可能：循环条件是
         * size > MAX（MAX 是正常数 2），size >= 1 时 keys() 必非空，delete 必让 size 减 1，
         * 所以 size 单调递减到 <= MAX，最多转 size - MAX 次。 */
        while (historyCache.size > HISTORY_CACHE_MAX) {
          historyCache.delete(historyCache.keys().next().value)
        }
      }
      const all = mapped.nodes
      // before 省略 = 最新一页；否则取 seq < before 的
      const pool = before === null ? all : all.filter(node => node.seq < before)
      const page = pool.slice(-limit)
      const oldest = page.length ? page[0].seq : null
      /* 这里有两个**完全不同**的事实，以前 truncated 一个布尔把它们混在一起：
       *   dataHasOlder = 「已有数据里还有比这一页更早的节点」→ 正常分页，还能往前翻；
       *   incomplete   = 「预算超时，磁盘上的数据根本没读完」→ 数据不全，**不是**「没有更早的了」。
       * 兼容性：truncated 保持原来那条表达式**逐字不变**（老客户端与老断言都依赖它，改语义就是破坏它们），
       * 需要区分「超时」时读新增的 incomplete。client.js 目前只读 truncated / hasMore / nextBefore，
       * **还不认 incomplete** —— 要让面板说出「数据不全」，需要另开切片改 client.js（本切片不改）。 */
      const dataHasOlder = oldest !== null ? all.some(node => node.seq < oldest) : false
      const incomplete = timedOut === true
      /* 超时时 hasMore 绝不说「没有了」：至少让客户端再试一次（数据不全时回 false 就是在撒谎）。
       * 为什么不会死循环：客户端 mergePreviewPage 要求 hasMore === true **且** nextBefore 是数字才留
       * 「加载更早」按钮；翻到空页时 oldest 为 null，这里就会回 false，所以最多多走一页。
       * 为什么 oldest 为 null 时只能回 false：那种情况下给 hasMore=true 却配 nextBefore=null 是空承诺
       * （客户端本来也会忽略），而谎称「还有」却不给位置，只会让按钮点了没反应。 */
      const hasMore = dataHasOlder || (incomplete && oldest !== null)
      sendJson(res, 200, {
        ok: true,
        sessionId: id,
        nodes: page,
        nextBefore: hasMore && oldest !== null ? oldest : null,
        hasMore,
        /* 超时时这是「已映射出的部分事件数」，不是磁盘上的真实总数 —— 真实总数要读完才拿得到，
         * 而读完正是刚刚超时的那件事。想便宜地拿到真实行数只能不解 JSON 数换行，但 files 里可能是
         * 多帧 zstd（要先逐帧解压才能数行），代价与超时的那次读盘同量级，所以不硬做，只在这里说明。 */
        totalRecords: mapped.totalRecords,
        // 语义照旧（超时 OR 首页还有更早的），只为兼容保留；判断「是否超时」请读 incomplete。
        truncated: timedOut || (pool.length > page.length && before === null),
        incomplete,
      })
    },
  }), 'git-tree: GET /git-tree/history')
}

