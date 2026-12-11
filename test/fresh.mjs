/**
 * 全新安装（fresh install）回归测试：把「新用户第一次打开插件」这件事钉成永久用例。
 *
 * 为什么值得单独测：全新用户没有 ~/.dsh/sessions 目录、也没有 apps.json（.gitignore 排除的个人配置）。
 * 这两个「缺失」以前都会让面板说错话——「1 个会话目录读不到」「工具条是空的」——
 * 而当时的全部测试都跑在有会话、有配置的机器上，**没有一条会红**。
 * 一旦有人把 listSessionDirs 的 ENOENT 分支并回 missing，全新用户又会看到无中生有的错误，
 * 而 CI 仍然全绿。这就是本文件存在的理由。
 *
 * 为什么不直接 import 仓库里的 index.js 再改环境变量：
 *   apps.json 的路径是**模块所在目录**（index.js 旁边的 apps.json），写死在加载期。
 *   直接 import 就变成「这台机器现在的 apps.json 在不在」——本机绿、CI 红，正是要消灭的那种测试。
 *   所以先把 Host 半边复制进 mkdtemp 沙箱（只拷 index.js / client.js / package.json / apps.example.json，
 *   **故意不拷 apps.json**），再 import 沙箱里那份：HERE 就是沙箱，全新安装的目录状态由用例自己决定。
 *   沙箱在 finally 里整棵删掉，本仓库与本机 ~/.dsh 一个字节都不碰。
 *
 * 安全约束：
 *  - 会话根一律用 GITTREE_SESSIONS_ROOT 指到沙箱内的临时路径，绝不读本机真实会话目录；
 *  - GITTREE_NO_OPEN=1 关掉真实拉起（本文件不调 /launch，但保持与 apps-host.mjs 一致的运行姿态）；
 *  - 不联网、不装依赖、不写仓库（本文件只读仓库，写在 mkdtemp 里）。
 *
 * 用法： node test/fresh.mjs
 * 退出码：0 = 全过；1 = 有断言失败（或测试运行中断）。
 */

import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Writable } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = dirname(HERE)

/** 沙箱里必须有的文件：Host 半边 + 浏览器半边（/health 要比指纹）+ 版本号 + 脱敏示例配置。
 *  **没有 apps.json** —— 这正是「全新安装」的定义，不是漏拷。 */
const SANDBOX_FILES = ['index.js', 'client.js', 'package.json', 'apps.example.json']

/** 会话根在沙箱内的子路径：整个沙箱最后会被删，指向它的临时根自然跟着消失。 */
const SESSIONS_MISSING = 'sessions-root-never-created'
const SESSIONS_NOTDIR = 'sessions-root-is-a-file'
const SESSIONS_EMPTY = 'sessions-root-exists-but-empty'

/** 造一份「全新 clone」的目录布局。 */
function makeSandbox() {
  const root = mkdtempSync(join(tmpdir(), 'gittree-fresh-'))
  for (const rel of SANDBOX_FILES) copyFileSync(join(REPO, rel), join(root, rel))
  return root
}

let failures = 0
const ok = (name, cond, detail = '') => {
  if (cond) {
    console.log('ok   ' + name + (detail ? '  ' + detail : ''))
  } else {
    failures += 1
    console.log('FAIL ' + name + (detail ? '  ' + detail : ''))
  }
}

/** 一条断言的细节串，失败时贴出来最短但够定位。 */
const brief = (value) => {
  try {
    const text = typeof value === 'string' ? value : JSON.stringify(value)
    return text === undefined ? String(value) : (text.length > 160 ? text.slice(0, 160) + '…' : text)
  } catch {
    return String(value)
  }
}

const sandbox = makeSandbox()

try {
  /* 环境必须在 import 之前摆好：sessionsRoot() 每次调用现读环境变量，
   * 但先用沙箱根起跑能保证第一条用例读到的就是「不存在」。 */
  process.env.GITTREE_SESSIONS_ROOT = join(sandbox, SESSIONS_MISSING)
  process.env.GITTREE_NO_OPEN = '1'

  const mod = await import(pathToFileURL(join(sandbox, 'index.js')).href)

  /* ── 假 ctx：把 webServer.register 注册的路由抓出来，直接喂最小 req/res ────────
   * 抄的是 test/apps-host.mjs 的手法：DSH 启动时才加载 Host 插件，改完必须重启才能验；
   * 这里用一个假 ctx 直接拿到 handler，判据只看 index.js 自己的行为。 */
  const routes = []
  const ctx = {
    get: () => ({ requestRejection: () => undefined }),
    effect: (fn) => { fn() },
    webServer: {
      register: (def) => {
        routes.push(def)
        return () => {}
      },
    },
  }
  mod.apply(ctx)

  const byPath = Object.fromEntries(routes.map((r) => [r.path, r]))

  /** 按 URL 找路由：先精确匹配，再按 prefix 路由做「路径等于前缀或以 前缀/ 开头」匹配，
   *  与 index.js 注册时用的 kind 语义一致（图标路由就是 prefix）。 */
  function findRoute(url) {
    const pathname = url.split('?')[0]
    if (byPath[pathname]) return byPath[pathname]
    return routes.find((r) => r.kind === 'prefix'
      && (pathname === r.path || pathname.startsWith(r.path + '/')))
  }

  /** 造一个最小 req/res，跑一个 handler，返回 {status, body}。
   *  req 必须是**异步可迭代**的（index.js 的 readBody 用 for await）；res 必须是真 Writable。 */
  async function call(url, { method = 'GET' } = {}) {
    const route = findRoute(url)
    if (!route) throw new Error('没有这条路由：' + url)
    const req = {
      method,
      url,
      headers: { 'content-type': 'application/json' },
      async *[Symbol.asyncIterator]() { /* GET 没有请求体 */ },
      resume() {},
    }
    const chunks = []
    const res = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
        cb()
      },
    })
    res.statusCode = 0
    res.headers = {}
    res.setHeader = function (k, v) { this.headers[String(k).toLowerCase()] = v }
    const finished = new Promise((resolve) => res.on('finish', resolve))
    await route.handler(req, res)
    if (!res.writableEnded) res.end()
    await finished
    const text = Buffer.concat(chunks).toString('utf8')
    let body = null
    try { body = JSON.parse(text) } catch { body = text }
    return { status: res.statusCode, body }
  }

  /** 同 call，但把「抛异常」当成一种可断言的结果，而不是让整轮测试中断。
   *  handler 抛错就是 500 的上游形态（Cordis 会兜成 500），必须能被断言到。 */
  async function probe(url) {
    try {
      const result = await call(url)
      return { ...result, threw: null }
    } catch (error) {
      return { status: 0, body: null, threw: error }
    }
  }

  const json = (body) => brief(body).replace(/\s+/g, ' ')

  /* ── 前置：沙箱真的是全新安装 ───────────────────────────────────────────── */
  ok('沙箱里没有 apps.json（全新 clone 的真实状态）', !existsSync(join(sandbox, 'apps.json')), sandbox)
  ok('五条路由都已注册（apps / health / sessions / stats / history）',
    ['apps', 'health', 'sessions', 'stats', 'history'].every((name) => Boolean(byPath['/git-tree/' + name])),
    routes.map((r) => r.kind + ' ' + r.path).join(' | '))

  /* ── 1. 会话根不存在：全新用户第一次打开面板 ────────────────────────────────
   * 这是本文件的核心回归：ENOENT 是「还没建目录」，不是「有会话但读不到」。
   * missing 必须如实为 0，用 rootAbsent 单独说明「目录还没建」——
   * 否则客户端会说「1 个会话目录读不到」，对着一个从没跑过会话的新用户无中生有。 */
  const sessionsRes = await call('/git-tree/sessions')
  ok('GET /sessions 在全新安装下 200', sessionsRes.status === 200, 'status=' + sessionsRes.status)
  ok('全新安装：total === 0（没有任何会话目录）', sessionsRes.body.total === 0,
    'total=' + brief(sessionsRes.body.total))
  ok('全新安装：missing === 0（不许无中生有成 1 项读不到）', sessionsRes.body.missing === 0,
    'missing=' + brief(sessionsRes.body.missing))
  ok('全新安装：rootAbsent === true（说明「目录还没建」）', sessionsRes.body.rootAbsent === true,
    'rootAbsent=' + brief(sessionsRes.body.rootAbsent))
  ok('全新安装：ok === true 且 sessions 为空数组（诚实但可用）',
    sessionsRes.body.ok === true && Array.isArray(sessionsRes.body.sessions)
      && sessionsRes.body.sessions.length === 0,
    'ok=' + brief(sessionsRes.body.ok) + ' sessions=' + brief(sessionsRes.body.sessions))

  /* ── 2. apps.json 不存在：回退到脱敏示例 ────────────────────────────────────
   * 新装的人还没有 apps.json，工具条至少要有点得动的东西，且**不能**把本机路径带出去。 */
  const appsRes = await call('/git-tree/apps')
  ok('GET /apps 在全新安装下 200', appsRes.status === 200, 'status=' + appsRes.status)
  ok('apps.json 不存在时 source === "example"', appsRes.body.source === 'example',
    'source=' + brief(appsRes.body.source))
  ok('回退到示例配置后 apps.length > 0（工具条不是空的）',
    Array.isArray(appsRes.body.apps) && appsRes.body.apps.length > 0,
    'count=' + (Array.isArray(appsRes.body.apps) ? appsRes.body.apps.length : brief(appsRes.body.apps)))
  /* 「没有本机绝对路径」要卡的是路径，不是 https 里的 "s:"：
   * 盘符前面必须不是字母，否则 https:// 会被误判成 C:\。 */
  const appsRaw = JSON.stringify(appsRes.body)
  ok('示例配置的响应里没有本机绝对路径（盘符 / homedir / /Users / /home）',
    !/(^|[^A-Za-z])[A-Za-z]:[\\/]/.test(appsRaw)
      && !appsRaw.includes(homedir())
      && !/\/(Users|home)\//.test(appsRaw),
    brief(appsRaw))
  ok('示例配置不把 target / cwd / args 发给浏览器（命令与项目路径不出 Host）',
    appsRes.body.apps.every((app) => !('target' in app) && !('cwd' in app) && !('args' in app)),
    brief(Object.keys(appsRes.body.apps[0] || {})))

  /* ── 3. /health 在全新环境可用 ────────────────────────────────────────────
   * 诊断接口不该在「什么都没有」的机器上 500：它正是新用户用来判断插件有没有加载的那一个。 */
  const healthRes = await call('/git-tree/health')
  ok('GET /health 在全新安装下 200 且 ok === true',
    healthRes.status === 200 && healthRes.body.ok === true,
    'status=' + healthRes.status + ' ok=' + brief(healthRes.body.ok))
  ok('/health 的 source 是字符串（可解释配置从哪来）', typeof healthRes.body.source === 'string',
    'source=' + brief(healthRes.body.source))
  ok('/health 的 stale 是布尔（不是 null / undefined）', typeof healthRes.body.stale === 'boolean',
    'stale=' + brief(healthRes.body.stale))
  ok('/health 的 clientStale 是布尔（不是 null / undefined）',
    typeof healthRes.body.clientStale === 'boolean', 'clientStale=' + brief(healthRes.body.clientStale))
  ok('/health 与 /apps 对配置来源的判断一致（同一次解析）',
    healthRes.body.source === appsRes.body.source,
    'health=' + brief(healthRes.body.source) + ' apps=' + brief(appsRes.body.source))

  /* ── 4. 五条路由在全新环境都不抛异常 ──────────────────────────────────────
   * 新用户点开面板会打到的就是这几条。判据只有两个：不抛、状态码是 200 或 404。
   * 500 与「未捕获异常」都在这里红 —— 那是「新用户一打开就报错」的上游形态。 */
  const routesToProbe = [
    '/git-tree/apps',
    '/git-tree/health',
    '/git-tree/sessions',
    '/git-tree/stats?sessionId=' + encodeURIComponent('fresh-missing-session'),
    '/git-tree/history?sessionId=' + encodeURIComponent('fresh-missing-session'),
  ]
  for (const url of routesToProbe) {
    const res = await probe(url)
    ok('路由不抛异常且状态码是 200/404：' + url,
      res.threw === null && (res.status === 200 || res.status === 404),
      res.threw ? 'threw=' + res.threw.message : 'status=' + res.status)
    ok('路由不返回 500：' + url, res.status !== 500, 'status=' + res.status)
  }

  /* ── 5. stats / history 对不存在的 sessionId → 404 ────────────────────────
   * 不是 500（读不到会话不是服务端错误），也不是「空 200」（会假装这个会话存在、只是没数据）。 */
  const statsRes = await call('/git-tree/stats?sessionId=' + encodeURIComponent('fresh-missing-session'))
  ok('stats 对不存在的 sessionId → 404（不是 500，也不是空 200）',
    statsRes.status === 404 && statsRes.body.code === 'not-found',
    'status=' + statsRes.status + ' code=' + brief(statsRes.body.code))
  const historyRes = await call('/git-tree/history?sessionId=' + encodeURIComponent('fresh-missing-session'))
  ok('history 对不存在的 sessionId → 404（不是 500，也不是空 200）',
    historyRes.status === 404 && historyRes.body.code === 'not-found',
    'status=' + historyRes.status + ' code=' + brief(historyRes.body.code))

  /* ── 6. 同一处 catch 的另外两种状态（把三分支钉完整）─────────────────────
   * 上面只覆盖了 ENOENT。若有人把「其余错误」也当成 ENOENT，或把 ENOENT 并回 missing，
   * 这两条会红 —— 它们分别代表「真的读不到」与「目录刚建好还没会话」。 */
  const notDirRoot = join(sandbox, SESSIONS_NOTDIR)
  writeFileSync(notDirRoot, 'not a directory\n', 'utf8')
  process.env.GITTREE_SESSIONS_ROOT = notDirRoot
  mod.resetSessionsCache()
  const notDirRes = await call('/git-tree/sessions')
  ok('会话根是普通文件（ENOTDIR）→ missing === 1 且 rootAbsent === false（真的读不到）',
    notDirRes.body.missing === 1 && notDirRes.body.rootAbsent === false,
    'missing=' + brief(notDirRes.body.missing) + ' rootAbsent=' + brief(notDirRes.body.rootAbsent))

  const emptyRoot = join(sandbox, SESSIONS_EMPTY)
  mkdirSync(emptyRoot)
  process.env.GITTREE_SESSIONS_ROOT = emptyRoot
  mod.resetSessionsCache()
  const emptyRes = await call('/git-tree/sessions')
  ok('会话根存在但为空（刚建目录）→ total === 0 / missing === 0 / rootAbsent === false',
    emptyRes.body.total === 0 && emptyRes.body.missing === 0 && emptyRes.body.rootAbsent === false,
    'total=' + brief(emptyRes.body.total) + ' missing=' + brief(emptyRes.body.missing)
      + ' rootAbsent=' + brief(emptyRes.body.rootAbsent))
} catch (error) {
  /* 加载失败 / 路由注册失败都算红，不要让异常把汇总行吞掉。 */
  failures += 1
  console.log('FAIL 测试运行中断：' + (error && error.stack ? error.stack : String(error)))
} finally {
  /* 失败也要清：沙箱是 mkdtemp 出来的，留着只会越积越多。 */
  try {
    rmSync(sandbox, { recursive: true, force: true })
  } catch (error) {
    console.log('[warn] 临时目录清理失败（不影响断言）：' + sandbox + '：'
      + (error && error.message ? error.message : String(error)))
  }
}

console.log('')
if (failures) {
  console.log(failures + ' 条断言失败')
  process.exit(1)
}
console.log('全部通过')
