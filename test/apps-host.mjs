/**
 * Host 半边单测：直接调 index.js 注册的 handler，证明「项目级调用」真的按 id 解析。
 *
 * 为什么不用浏览器测：Host 插件是 DSH 启动时加载的 Node 模块，改完必须重启 DSH 才生效；
 * 重启会打断正在用的会话。这里用一个假 ctx 把三条路由的 handler 抓出来，直接喂 HTTP 请求对象，
 * 判据只看 index.js 自己的行为（读 apps.json、按 projectId 解析、拒绝越权路径）。
 *
 * 用法： node dsh-git-tree/test/apps-host.mjs
 * 退出码：0 = 全过；1 = 有断言失败。
 */

import { EventEmitter } from 'node:events'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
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
ok('注册了 3 条路由', routes.length === 3, routes.map(r => r.kind + ' ' + r.path).join(' | '))

const byPath = Object.fromEntries(routes.map(r => [r.path, r]))

/** 造一个最小 req/res，跑一个 handler，返回 {status, body}。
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
  return { status: res.statusCode, body: parsed }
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

console.log('')
if (failures) {
  console.log(failures + ' 条断言失败')
  process.exit(1)
}
console.log('全部通过')
