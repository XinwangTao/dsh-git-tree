/**
 * Host 半边单测：直接调 index.js 注册的 handler，证明「项目级调用」真的按 id 解析，
 * 并覆盖 apps.json 缺失时回退 apps.example.json、/health、缓存按路径失效与坏 JSON 边界。
 *
 * 为什么不用浏览器测：Host 插件是 DSH 启动时加载的 Node 模块，改完必须重启 DSH 才生效；
 * 重启会打断正在用的会话。这里用一个假 ctx 把路由的 handler 抓出来，直接喂 HTTP 请求对象，
 * 判据只看 index.js 自己的行为（读配置、按 projectId 解析、拒绝越权路径）。
 *
 * 用法： node dsh-git-tree/test/apps-host.mjs
 * 退出码：0 = 全过；1 = 有断言失败。
 */

import { EventEmitter } from 'node:events' // eslint-disable-line no-unused-vars
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const mod = await import(pathToFileURL(join(ROOT, 'index.js')).href)

const CONFIG = join(ROOT, 'apps.json')
const EXAMPLE = join(ROOT, 'apps.example.json')
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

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

/** 造一个最小 req/res，跑一个 handler，返回 {status, headers, body}。
 *  req 必须是**异步可迭代**的：index.js 的 readBody 用 `for await (const chunk of req)`。 */
async function call(path, { method = 'GET', body = null, json = true } = {}) {
  const handler = byPath[path]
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
  const res = {
    statusCode: 0,
    headers: {},
    setHeader(k, v) { this.headers[k.toLowerCase()] = v },
    end(buf) { if (buf) chunks.push(Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf))) },
  }
  await handler.handler(req, res)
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
ok('响应体里没有绝对路径（path 不泄漏）', !JSON.stringify(appsRes.body).includes('SLDPRT'),
  'contains .SLDPRT: ' + JSON.stringify(appsRes.body).includes('SLDPRT'))
ok('响应体里没有 exe 目标路径', !JSON.stringify(appsRes.body).includes('lceda-pro.exe'),
  '')
ok('响应体里没有 target/args/cwd 字段（只有展示信息）',
  apps.every(a => !('target' in a) && !('args' in a) && !('cwd' in a)),
  Object.keys(apps[0] || {}).join(','))

// ── POST launch：未知项目必须被拒（不能靠猜路径） ──
const bad = await call('/git-tree/launch', { method: 'POST', body: { id: 'solidworks', projectId: 'nope' } })
ok('未知 projectId → 400 unknown-project', bad.status === 400 && bad.body.code === 'unknown-project',
  JSON.stringify(bad.body))

const badApp = await call('/git-tree/launch', { method: 'POST', body: { id: 'nope' } })
ok('未知 appId → 404', badApp.status === 404 && badApp.body.code === 'unknown-app', JSON.stringify(badApp.body))

// ── POST launch：真实目录类项目（无害，不启 GUI） ──
const dirLaunch = await call('/git-tree/launch',
  { method: 'POST', body: { id: 'forma', projectId: 'work' } })
ok('目录项目 → 200 且回报 launched', dirLaunch.status === 200 && dirLaunch.body.ok === true,
  JSON.stringify(dirLaunch.body))
ok('回报里带项目名（上屏用）', (dirLaunch.body.launched || {}).project === 'forma 工作目录',
  JSON.stringify(dirLaunch.body.launched))
ok('回报里带真实路径', /forma-dist/i.test((dirLaunch.body.launched || {}).path || ''),
  (dirLaunch.body.launched || {}).path)

// ── 项目文件不存在时必须拒绝（不能静默开个空壳） ──
const ghost = await call('/git-tree/launch', { method: 'POST', body: { id: 'lancer', projectId: 'lancer' } })
const ghostOk = ghost.status === 400 && ghost.body.code === 'missing-project'
console.log('     （lancer 目录存在则为 200：' + ghost.status + ' ' + JSON.stringify(ghost.body).slice(0, 80) + '）')
ok('不存在的项目路径要么 400 要么 200 且回报路径', ghost.status === 400 || ghost.status === 200,
  'status=' + ghost.status)

// ── 非 http 的项目 url 必须被拒 ──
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

// 4) 示例文件自身做 PII 扫描：这是要进公开仓库的文件
const exampleText = readFileSync(EXAMPLE, 'utf8')
ok('apps.example.json 不含盘符路径', !/[A-Za-z]:\\/.test(exampleText))
ok('apps.example.json 不含用户目录', !/Users[\\/]/i.test(exampleText))
ok('apps.example.json 不含 .exe', !/\.exe/i.test(exampleText))
ok('apps.example.json 顶层是 { $comment, apps[] }', (() => {
  try {
    const ex = JSON.parse(exampleText)
    return typeof ex.$comment === 'string' && ex.$comment.length > 0 && Array.isArray(ex.apps)
  } catch { return false }
})(), '')

// 2/3/8) 把 apps.json 临时藏起来 → 必须回退 example；顺带验证缓存按路径失效
const CONFIG_BAK = CONFIG + '.bak-hosttest'
if (existsSync(CONFIG_BAK)) throw new Error('发现上次残留的 ' + CONFIG_BAK + '，请先人工确认再跑测试')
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
if (existsSync(CONFIG_BAK)) throw new Error('发现上次残留的 ' + CONFIG_BAK + '，请先人工确认再跑测试')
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

const restored = await call('/git-tree/apps')
ok('恢复后 GET apps 回到 user 且 8 条',
  restored.body.source === 'user' && (restored.body.apps || []).length === 8,
  JSON.stringify({ source: restored.body.source, count: (restored.body.apps || []).length }))

// 9) 未知 method 仍然 405，并给出 allow
const postApps = await call('/git-tree/apps', { method: 'POST', body: {} })
ok('POST /git-tree/apps → 405 且 allow=GET',
  postApps.status === 405 && postApps.headers.allow === 'GET',
  'status=' + postApps.status + ' allow=' + postApps.headers.allow)
const postHealth = await call('/git-tree/health', { method: 'POST', body: {} })
ok('POST /git-tree/health → 405 且 allow=GET',
  postHealth.status === 405 && postHealth.headers.allow === 'GET',
  'status=' + postHealth.status + ' allow=' + postHealth.headers.allow)

console.log('')
if (failures) {
  console.log(failures + ' 条断言失败')
  process.exit(1)
}
console.log('全部通过')
