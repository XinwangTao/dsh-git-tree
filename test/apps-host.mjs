/**
 * Host 半边单测：直接调 index.js 注册的 handler，证明「项目级调用」真的按 id 解析，
 * 并覆盖 apps.json 缺失时回退 apps.example.json、/health、缓存按路径失效与坏 JSON 边界。
 *
 * 为什么不用浏览器测：Host 插件是 DSH 启动时加载的 Node 模块，改完必须重启 DSH 才生效；
 * 重启会打断正在用的会话。这里用一个假 ctx 把路由的 handler 抓出来，直接喂 HTTP 请求对象，
 * 判据只看 index.js 自己的行为（读配置、按 projectId 解析、拒绝越权路径）。
 *
 * 为什么自带固定装置：apps.json 是本机个人配置（.gitignore 排除），干净 clone / CI 上不存在。
 * 若直接依赖它，本地绿、CI 红。所以这里自己写一份确定性的 fixture（先备份真配置），
 * 跑完（含异常退出）一定还原——测试要能在任何机器上重复跑。
 *
 * 用法： node dsh-git-tree/test/apps-host.mjs
 * 退出码：0 = 全过；1 = 有断言失败。
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Writable } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const CONFIG = join(ROOT, 'apps.json')
const EXAMPLE = join(ROOT, 'apps.example.json')
const FIXTURE_DIR = join(HERE, '.tmp-host-fixture')
const CONFIG_BAK = CONFIG + '.bak-hosttest'

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

// ── 固定装置：不管本机有没有 apps.json，都用这份确定性的配置 ────────────────────
if (existsSync(CONFIG_BAK)) {
  throw new Error('发现上次残留的 ' + CONFIG_BAK + '，请先人工确认再跑测试')
}
const hadUserConfig = existsSync(CONFIG)
const userConfigBytes = hadUserConfig ? readFileSync(CONFIG) : null
const userConfigHash = hadUserConfig ? sha256(userConfigBytes) : null

mkdirSync(FIXTURE_DIR, { recursive: true })

const fixtureApp = (id, label, kind, target, extra = {}) => ({
  id, label, kind, target, color: '#3B82F6', glyph: id.slice(0, 2).toUpperCase(), ...extra,
})

const FIXTURE = {
  $comment: '测试固定装置：由 test/apps-host.mjs 写入并在结束时删除，不要手改。',
  apps: [
    // url 类：没有 projects，用来验证「未知 projectId → 400」
    fixtureApp('github', 'GitHub', 'url', 'https://example.com/repo'),
    // exe 类 + 3 个项目：只验证 projectCount 与「只发展示字段」，从不真的启动
    fixtureApp('solidworks', 'SOLIDWORKS', 'exe', 'node', {
      projects: [1, 2, 3].map((n) => ({
        id: 'p' + n, label: 'part ' + n, path: join(FIXTURE_DIR, 'part' + n + '.sldprt'),
      })),
    }),
    // dir 类 + 存在的目录：验证成功路径真的回报项目名与路径
    fixtureApp('forma', 'forma', 'dir', FIXTURE_DIR, {
      projects: [{ id: 'work', label: 'forma 工作目录', path: FIXTURE_DIR }],
    }),
    // dir 类 + 不存在的路径：验证 missing-project 被拒（不能静默开个空壳）
    fixtureApp('lancer', 'Lancer', 'dir', join(FIXTURE_DIR, 'lancer-src'), {
      projects: [{ id: 'lancer', label: 'Lancer 源码', path: join(FIXTURE_DIR, 'lancer-src') }],
    }),
    // {cwd} 占位符：Host 用调用方给的 cwd 替换
    fixtureApp('workspace', 'Workspace', 'dir', '{cwd}'),
    // exe 无项目：验证「exe + 无 args 时把 cwd 当第一个参数」这条分支存在
    fixtureApp('terminal', 'Terminal', 'exe', 'node'),
    fixtureApp('lceda', 'LCEDA Pro', 'dir', FIXTURE_DIR),
    fixtureApp('jlc', 'JLC', 'url', 'https://example.com/jlc'),
  ],
}

writeFileSync(CONFIG, JSON.stringify(FIXTURE, null, 2) + '\n', 'utf8')

/** 无论断言怎么失败、进程怎么退出，都要把真配置放回去。 */
let restored = false
function restoreConfig() {
  if (restored) return
  restored = true
  try {
    if (existsSync(CONFIG_BAK)) {
      rmSync(CONFIG, { force: true })
      renameSync(CONFIG_BAK, CONFIG)
    } else if (hadUserConfig) {
      writeFileSync(CONFIG, userConfigBytes)
    } else {
      rmSync(CONFIG, { force: true }) // 本来就没有：删掉 fixture
    }
    rmSync(FIXTURE_DIR, { recursive: true, force: true })
  } catch (err) {
    console.error('[apps-host] 还原 apps.json 失败：' + err)
  }
}
process.on('exit', restoreConfig)

const mod = await import(pathToFileURL(join(ROOT, 'index.js')).href)

let failures = 0
const ok = (name, cond, detail = '') => {
  if (cond) {
    console.log('ok   ' + name + (detail ? '  ' + detail : ''))
  } else {
    failures += 1
    console.log('FAIL ' + name + (detail ? '  ' + detail : ''))
  }
}

/** 收集 ctx.webServer.register 注册的路由。 */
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
ok('注册了 4 条路由', routes.length === 4, routes.map(r => r.kind + ' ' + r.path).join(' | '))

const byPath = Object.fromEntries(routes.map(r => [r.path, r]))

/** 按 URL 找路由：先精确匹配，再按 prefix 路由做「路径等于前缀或以 前缀/ 开头」匹配，
 *  与 index.js 注册时用的 kind 语义一致（图标路由就是 prefix）。 */
function findRoute(url) {
  if (byPath[url]) return byPath[url]
  return routes.find(r => r.kind === 'prefix'
    && (url === r.path || url.startsWith(r.path + '/')))
}

/** 造一个最小 req/res，跑一个 handler，返回 {status, headers, body}。
 *  req 必须是**异步可迭代**的：index.js 的 readBody 用 `for await (const chunk of req)`。 */
async function call(path, { method = 'GET', body = null, json = true } = {}) {
  const handler = findRoute(path)
  if (!handler) throw new Error('没有这条路由：' + path)
  const payload = body === null ? [] : [Buffer.from(JSON.stringify(body))]
  const req = {
    method,
    url: path,
    headers: { 'content-type': json ? 'application/json' : 'text/plain' },
    async *[Symbol.asyncIterator]() {
      for (const chunk of payload) yield chunk
    },
    resume() {},
  }
  const chunks = []
  // 必须是真正的 Writable：图标路由是 createReadStream(file).pipe(res)，
  // 一个只有 end() 的普通对象会让 pipe 抛 "dest.on is not a function"。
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
  await handler.handler(req, res)
  // JSON 路由自己调 end()；文件路由靠 pipe 结束流。两种都要等写完。
  if (!res.writableEnded) res.end()
  await finished
  const text = Buffer.concat(chunks).toString('utf8')
  let parsed = null
  try { parsed = JSON.parse(text) } catch { parsed = text }
  return { status: res.statusCode, headers: res.headers, body: parsed }
}

// ── GET /git-tree/apps：项目只发 id/label，path 不出 Host ──
const appsRes = await call('/git-tree/apps')
ok('GET apps 200', appsRes.status === 200, 'status=' + appsRes.status)
const apps = (appsRes.body && appsRes.body.apps) || []
ok('apps 有 8 条', apps.length === 8, '实际 ' + apps.length)
const sw = apps.find(a => a.id === 'solidworks') || {}
ok('solidworks projectCount=3', sw.projectCount === 3, 'projectCount=' + sw.projectCount)
ok('项目只发 id/label/hasPath', (sw.projects || []).every(p => Object.keys(p).sort().join(',') === 'hasPath,id,label'),
  JSON.stringify((sw.projects || [])[0]))
ok('响应体里没有绝对路径（path 不泄漏）', !JSON.stringify(appsRes.body).includes('sldprt'),
  'contains .sldprt: ' + JSON.stringify(appsRes.body).includes('sldprt'))
ok('响应体里没有 exe 目标路径', !JSON.stringify(appsRes.body).includes('node.exe')
  && !JSON.stringify(appsRes.body).includes(FIXTURE_DIR), '')
ok('响应体里没有 target/args/cwd 字段（只有展示信息）',
  apps.every(a => !('target' in a) && !('args' in a) && !('cwd' in a)),
  Object.keys(apps[0] || {}).join(','))

// ── POST launch：未知项目必须被拒（不能靠猜路径） ──
const bad = await call('/git-tree/launch', { method: 'POST', body: { id: 'solidworks', projectId: 'nope' } })
ok('未知 projectId → 400 unknown-project', bad.status === 400 && bad.body.code === 'unknown-project',
  JSON.stringify(bad.body))

const badApp = await call('/git-tree/launch', { method: 'POST', body: { id: 'nope' } })
ok('未知 appId → 404', badApp.status === 404 && badApp.body.code === 'unknown-app', JSON.stringify(badApp.body))

// ── POST launch：真实目录类项目（指向临时目录，不启 GUI 主程序） ──
const dirLaunch = await call('/git-tree/launch',
  { method: 'POST', body: { id: 'forma', projectId: 'work' } })
ok('目录项目 → 200 且回报 launched', dirLaunch.status === 200 && dirLaunch.body.ok === true,
  JSON.stringify(dirLaunch.body))
ok('回报里带项目名（上屏用）', (dirLaunch.body.launched || {}).project === 'forma 工作目录',
  JSON.stringify(dirLaunch.body.launched))
ok('回报里带真实路径', (dirLaunch.body.launched || {}).path === FIXTURE_DIR,
  (dirLaunch.body.launched || {}).path)

// ── 项目文件不存在时必须拒绝（不能静默开个空壳） ──
const ghost = await call('/git-tree/launch', { method: 'POST', body: { id: 'lancer', projectId: 'lancer' } })
ok('不存在的项目路径 → 400 missing-project',
  ghost.status === 400 && ghost.body.code === 'missing-project',
  'status=' + ghost.status + ' ' + JSON.stringify(ghost.body).slice(0, 100))

// ── 没有 projects 的软件：任何 projectId 都是 unknown-project ──
const badUrl = await call('/git-tree/launch', { method: 'POST', body: { id: 'github', projectId: 'x' } })
ok('github 没有项目 → unknown-project', badUrl.status === 400 && badUrl.body.code === 'unknown-project',
  JSON.stringify(badUrl.body))

// ── 新增：apps.example.json 存在 + /health + 回退 + 缓存按路径失效 ──

// 1) 有 apps.json 时仍走用户配置
const userResolved = mod.resolveAppsFile()
ok('resolveAppsFile: apps.json 存在时 source=user 且指向 apps.json',
  userResolved.source === 'user' && userResolved.path === CONFIG,
  userResolved.source + ' ' + userResolved.path)

// 5/6) /health：200 + ok + source/count
const health = await call('/git-tree/health')
ok('GET health 200 且 ok=true', health.status === 200 && health.body.ok === true, JSON.stringify(health.body))
ok('health 带 source/count 且 count 等于 apps 条数',
  health.body.source === 'user' && health.body.count === apps.length,
  'source=' + health.body.source + ' count=' + health.body.count + ' apps=' + apps.length)
ok('health 带 version（读自 package.json）',
  typeof health.body.version === 'string' && health.body.version.length > 0, 'version=' + health.body.version)

// ── 图标路由：路径穿越必须真的被挡住（含「同级同前缀目录」这个坑） ──
// 只在 icons/ 外造一个 icons-evil/，验证字符串前缀比较不会把它放进来。
const ICONS_DIR = join(ROOT, 'icons')
const EVIL_DIR = join(ROOT, 'icons-evil')
const GOOD_ICON = join(ICONS_DIR, '.gitkeep')
mkdirSync(ICONS_DIR, { recursive: true })
mkdirSync(EVIL_DIR, { recursive: true })
writeFileSync(join(EVIL_DIR, 'leak.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
try {
  // 把 fixture 扩出一条指向 icons-evil 的条目（模拟被篡改/抄来的 apps.json）
  const tampered = JSON.parse(readFileSync(CONFIG, 'utf8'))
  tampered.apps.push({
    id: 'evil-icon', label: 'Evil', kind: 'url', target: 'https://example.com/',
    color: '#000000', glyph: 'EV', icon: '../icons-evil/leak.svg',
  })
  writeFileSync(CONFIG, JSON.stringify(tampered, null, 2) + '\n', 'utf8')

  const evil = await call('/git-tree/icon/evil-icon')
  ok('图标 icon: ../icons-evil/leak.svg → 404（同级同前缀目录也不许读）',
    evil.status === 404, 'status=' + evil.status)

  // 正常图标仍然 200（.gitkeep 存在且是文件）
  const okIcon = JSON.parse(readFileSync(CONFIG, 'utf8'))
  okIcon.apps.push({
    id: 'good-icon', label: 'Good', kind: 'url', target: 'https://example.com/',
    color: '#000000', glyph: 'GD', icon: '.gitkeep',
  })
  writeFileSync(CONFIG, JSON.stringify(okIcon, null, 2) + '\n', 'utf8')
  /* 这里的两次连写可能落在同一毫秒（CI 快盘上会撞，历史上有一次 windows/node24 就因此红了）：
   * 缓存现在是 path+mtime+size，size 不同已能失效；但为了让这条断言与缓存实现无关地稳定，
   * 再确认文件确实存在于磁盘上（404 的两种原因要能区分开）。 */
  ok('图标 fixture 已落盘（icons/.gitkeep 存在）', existsSync(GOOD_ICON), GOOD_ICON)
  const good = await call('/git-tree/icon/good-icon')
  ok('图标 icon: .gitkeep（icons/ 内真实文件）→ 200', good.status === 200, 'status=' + good.status)

  const nope = await call('/git-tree/icon/no-such-app')
  ok('图标：未知条目 → 404', nope.status === 404, 'status=' + nope.status)
} finally {
  // 还原被改写的 fixture（后续断言依赖它还是 8 条）
  writeFileSync(CONFIG, JSON.stringify(FIXTURE, null, 2) + '\n', 'utf8')
  rmSync(EVIL_DIR, { recursive: true, force: true })
}

// 4) 示例文件自身做 PII 扫描：这是要进公开仓库的文件
const exampleText = readFileSync(EXAMPLE, 'utf8')
ok('apps.example.json 不含盘符路径', !/[A-Za-z]:\\/.test(exampleText))
ok('apps.example.json 不含用户目录', !/Users[\/]/i.test(exampleText))
ok('apps.example.json 不含 .exe', !/.\exe/i.test(exampleText))
ok('apps.example.json 顶层是 { $comment, apps[] }', (() => {
  try {
    const ex = JSON.parse(exampleText)
    return typeof ex.$comment === 'string' && ex.$comment.length > 0 && Array.isArray(ex.apps)
  } catch { return false }
})(), '')

// 2/3/8) 把 apps.json 临时藏起来 → 必须回退 example；顺带验证缓存按路径失效
const configHash = sha256(readFileSync(CONFIG))
renameSync(CONFIG, CONFIG_BAK)
try {
  const fallback = mod.resolveAppsFile()
  ok('apps.json 不存在时 resolveAppsFile 回退 example',
    fallback.source === 'example' && fallback.path === EXAMPLE, fallback.source + ' ' + fallback.path)

  const fbRes = await call('/git-tree/apps')
  const fbApps = (fbRes.body && fbRes.body.apps) || []
  ok('回退时 GET apps 200 且 source=example',
    fbRes.status === 200 && fbRes.body.source === 'example',
    JSON.stringify({ status: fbRes.status, source: fbRes.body.source, error: fbRes.body.error }))
  ok('回退时示例条目 ≥2 条且没有 error', fbApps.length >= 2 && fbRes.body.error === null,
    'count=' + fbApps.length + ' error=' + fbRes.body.error)
  ok('回退时响应体不含 target/args/cwd 字段',
    fbApps.every(a => !('target' in a) && !('args' in a) && !('cwd' in a)), Object.keys(fbApps[0] || {}).join(','))
  ok('回退时响应体不含绝对路径', !/[A-Za-z]:\\/.test(JSON.stringify(fbRes.body)), '')

  // 缓存：先读到 example，再新建 apps.json（1 条），必须立刻按路径重读
  writeFileSync(CONFIG, JSON.stringify({ apps: [{ id: 'cache-probe', label: 'Cache Probe', kind: 'url', target: 'https://example.com/', color: '#3B82F6', glyph: 'CP' }] }))
  const probe = await call('/git-tree/apps')
  ok('新建 apps.json 后缓存按路径失效（example → user 立即生效）',
    probe.body.source === 'user' && (probe.body.apps || []).length === 1,
    JSON.stringify({ source: probe.body.source, count: (probe.body.apps || []).length, exampleCount: fbApps.length }))
  rmSync(CONFIG)
} finally {
  if (existsSync(CONFIG)) rmSync(CONFIG) // 清掉探针文件，别把原 apps.json 挤掉
  renameSync(CONFIG_BAK, CONFIG)
  ok('apps.json 恢复后字节未变（sha256）', sha256(readFileSync(CONFIG)) === configHash)
}

// 7) 示例文件被写坏时：/apps 仍是 200 + 空数组 + error 字符串（不是 500、不抛）
const exampleBytes = readFileSync(EXAMPLE)
const exampleHash = sha256(exampleBytes)
renameSync(CONFIG, CONFIG_BAK)
try {
  writeFileSync(EXAMPLE, '{')
  const broken = await call('/git-tree/apps')
  ok('示例 JSON 非法 → GET apps 仍 200', broken.status === 200, 'status=' + broken.status)
  ok('示例 JSON 非法 → apps 为空数组',
    Array.isArray(broken.body.apps) && broken.body.apps.length === 0, JSON.stringify(broken.body.apps))
  ok('示例 JSON 非法 → error 是非空字符串',
    typeof broken.body.error === 'string' && broken.body.error.length > 0, String(broken.body.error))
  const brokenHealth = await call('/git-tree/health')
  ok('示例 JSON 非法 → health 仍 200/ok/count=0',
    brokenHealth.status === 200 && brokenHealth.body.ok === true && brokenHealth.body.count === 0,
    JSON.stringify(brokenHealth.body))
} finally {
  writeFileSync(EXAMPLE, exampleBytes)
  renameSync(CONFIG_BAK, CONFIG)
  ok('apps.example.json 恢复后字节未变（sha256）', sha256(readFileSync(EXAMPLE)) === exampleHash)
}

const restoredRes = await call('/git-tree/apps')
ok('恢复后 GET apps 回到 user 且 8 条',
  restoredRes.body.source === 'user' && (restoredRes.body.apps || []).length === 8,
  JSON.stringify({ source: restoredRes.body.source, count: (restoredRes.body.apps || []).length }))

// 9) 未知 method 仍然 405，并给出 allow
const postApps = await call('/git-tree/apps', { method: 'POST', body: {} })
ok('POST /git-tree/apps → 405 且 allow=GET',
  postApps.status === 405 && postApps.headers.allow === 'GET',
  'status=' + postApps.status + ' allow=' + postApps.headers.allow)
const postHealth = await call('/git-tree/health', { method: 'POST', body: {} })
ok('POST /git-tree/health → 405 且 allow=GET',
  postHealth.status === 405 && postHealth.headers.allow === 'GET',
  'status=' + postHealth.status + ' allow=' + postHealth.headers.allow)

// 收尾：还原真配置（幂等）
restoreConfig()
ok('跑完后本机 apps.json 与开跑前一致', hadUserConfig
  ? sha256(readFileSync(CONFIG)) === userConfigHash
  : !existsSync(CONFIG),
  hadUserConfig ? 'had user config' : 'no user config')

console.log('')
if (failures) {
  console.log(failures + ' 条断言失败')
  process.exit(1)
}
console.log('全部通过')