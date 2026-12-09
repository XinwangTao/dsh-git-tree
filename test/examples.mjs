/**
 * 示例配置门禁：examples/ 下的三份预设必须真的能被 Host 接受。
 *
 * 为什么需要这个测试：examples/*.json 是「复制成 apps.json 就能用」的公开承诺。之前只靠人工
 * `node -e` 跑一遍，npm test / CI 都不覆盖 —— 改坏一个 id、写个相对 project path、把 kind
 * 写成 urlx，用户复制过去只会看到「少一条」「没有项目菜单」，而门禁仍然是绿的。
 *
 * 两层检查：
 *  1) 静态：JSON 合法、必填字段、id 唯一、kind 合法、url 前缀、projects[] 的接受规则；
 *  2) 端到端：把每份示例真的写到 apps.json 的位置，走 index.js 的 apply() + GET /git-tree/apps，
 *     断言返回条数等于该文件 apps.length —— 证明没有条目被 readApps 静默丢弃。
 *
 * 为什么自带固定装置：apps.json 是本机个人配置（.gitignore 排除），干净 clone / CI 上不存在。
 * 先把真文件重命名成 .bak-examplestest，跑完（含异常退出）一定还原，并用 sha256 校验。
 *
 * 用法： node dsh-git-tree/test/examples.mjs
 * 退出码：0 = 全过；1 = 有断言失败。
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { Writable } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const CONFIG = join(ROOT, 'apps.json')
const CONFIG_BAK = CONFIG + '.bak-examplestest'
const EXAMPLES_DIR = join(ROOT, 'examples')
const README = join(EXAMPLES_DIR, 'README.md')

/** 与 index.js 的 KINDS 保持一致：不在这个集合里的 kind 会被当成 exe。 */
const KINDS = new Set(['url', 'exe', 'dir', 'file', 'shell'])

/**
 * examples/README.md 承诺「<your-path> 这类占位符换成真实绝对路径前，工程会被静默跳过」。
 * 所以 projects[].path 允许两种形态：绝对路径，或显式 `<占位符>/` 前缀。
 * 其它相对路径（例如 `repo-a`）是隐患：用户以为配上了，实际条目被丢掉且没有提示。
 */
const PLACEHOLDER_RE = /^<[A-Za-z][^>]*>[\\/]/

const FILES = ['desktop-apps.json', 'web-links.json', 'mixed.json'].map((name) => ({
  name,
  path: join(EXAMPLES_DIR, name),
}))

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')
const isText = (v) => typeof v === 'string' && v.trim().length > 0

// ── 固定装置：真 apps.json 绝不能丢（重命名备份，退出时还原 + sha256 校验） ──────────
if (existsSync(CONFIG_BAK)) {
  throw new Error('发现上次残留的 ' + CONFIG_BAK + '，请先人工确认再跑测试')
}
const hadUserConfig = existsSync(CONFIG)
const userConfigBytes = hadUserConfig ? readFileSync(CONFIG) : null
const userConfigHash = hadUserConfig ? sha256(userConfigBytes) : null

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
      writeFileSync(CONFIG, userConfigBytes) // 兜底：备份文件意外不在时用内存里的字节写回
    } else {
      rmSync(CONFIG, { force: true }) // 本来就没有：删掉 fixture
    }
  } catch (err) {
    console.error('[examples] 还原 apps.json 失败：' + err)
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

/** 复述 index.js readProjects() 的接受规则：id/path 非空、组内 id 唯一、非 url 必须绝对路径。 */
function inspectProjects(app) {
  const issues = []
  if (!app || typeof app !== 'object' || app.projects === undefined) return { count: 0, issues }
  if (!Array.isArray(app.projects)) {
    issues.push('projects 不是数组')
    return { count: 0, issues }
  }
  const seen = new Set()
  let count = 0
  for (const p of app.projects) {
    if (!p || typeof p !== 'object') {
      issues.push('project 条目不是对象')
      continue
    }
    const pid = isText(p.id) ? p.id.trim() : ''
    const path = isText(p.path) ? p.path.trim() : ''
    if (!pid || !path) {
      issues.push('project 缺非空 id/path')
      continue
    }
    if (seen.has(pid)) {
      issues.push('project id 组内重复: ' + pid)
      continue
    }
    seen.add(pid)
    const kind = typeof p.kind === 'string' && KINDS.has(p.kind) ? p.kind : ''
    if (kind === 'url' || isAbsolute(path)) {
      count += 1
      continue
    }
    if (!PLACEHOLDER_RE.test(path)) {
      issues.push('非 url 项目的 path 既不是绝对路径也不是显式占位符（会被静默丢弃）: ' + path)
      continue
    }
    // 显式占位符：README 已写明换真路径前会被 Host 丢弃，属预期，不计入条数。
  }
  return { count, issues }
}

// ── 1. 静态检查：三份示例逐份过一遍 ──────────────────────────────────────────
const parsed = new Map()
for (const file of FILES) {
  let doc = null
  let parseError = null
  try {
    doc = JSON.parse(readFileSync(file.path, 'utf8'))
  } catch (err) {
    parseError = err && err.message ? err.message : String(err)
  }
  ok(file.name + ' 是合法 JSON', parseError === null, parseError || '')

  if (parseError !== null) continue

  const apps = doc && Array.isArray(doc.apps) ? doc.apps : []
  ok(file.name + ' 顶层有非空 apps 数组', Array.isArray(doc && doc.apps) && apps.length > 0,
    'apps=' + apps.length)

  const badEntries = apps.filter((a) => !a || typeof a !== 'object' || !isText(a.id) || !isText(a.target))
  ok(file.name + ' 每条都有非空字符串 id 与 target', badEntries.length === 0,
    badEntries.length ? '异常 ' + badEntries.length + ' 条' : apps.length + ' 条')

  const ids = apps.filter((a) => a && typeof a === 'object' && isText(a.id)).map((a) => a.id.trim())
  const dupIds = [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))]
  ok(file.name + ' id 在文件内唯一（不会被 readApps 静默跳过）', dupIds.length === 0,
    dupIds.length ? '重复 id: ' + dupIds.join(',') : ids.length + ' 个 id')

  const badKinds = apps.filter((a) => a && typeof a === 'object'
    && a.kind !== undefined && !(typeof a.kind === 'string' && KINDS.has(a.kind)))
  ok(file.name + ' kind 存在时必须属于 url|exe|dir|file|shell', badKinds.length === 0,
    badKinds.map((a) => a.id + ':' + JSON.stringify(a.kind)).join(','))

  const badUrls = apps.filter((a) => a && typeof a === 'object' && a.kind === 'url'
    && !(isText(a.target) && /^https?:\/\//i.test(a.target.trim())))
  ok(file.name + ' url 类 target 以 http(s):// 开头（否则运行时必然 bad-target）', badUrls.length === 0,
    badUrls.map((a) => a.id + ':' + JSON.stringify(a.target)).join(','))

  const projectIssues = []
  let expectedProjects = 0
  for (const app of apps) {
    if (!app || typeof app !== 'object') continue
    const inspected = inspectProjects(app)
    expectedProjects += inspected.count
    inspected.issues.forEach((issue) => projectIssues.push((app.id || '?') + ': ' + issue))
  }
  ok(file.name + ' projects[] 结构/唯一性/路径合法', projectIssues.length === 0,
    projectIssues.slice(0, 2).join(' | ') || ('projects=' + expectedProjects))

  parsed.set(file.name, { doc, apps, expectedProjects, expectedByApp: apps.map((a) => inspectProjects(a).count) })
}

// ── 2. examples/README.md 提到的文件名必须真实存在 ───────────────────────────
const readmeText = existsSync(README) ? readFileSync(README, 'utf8') : ''
const notMentioned = FILES.filter((f) => readmeText.indexOf(f.name) < 0).map((f) => f.name)
ok('examples/README.md 提到三份示例文件名', existsSync(README) && notMentioned.length === 0,
  existsSync(README) ? (notMentioned.length ? '未提到: ' + notMentioned.join(',') : '3/3') : 'README.md 不存在')
const notOnDisk = FILES.filter((f) => !existsSync(f.path)).map((f) => f.name)
ok('examples/README.md 提到的文件都真实存在', notOnDisk.length === 0,
  notOnDisk.length ? '缺失: ' + notOnDisk.join(',') : '3/3')

// ── 3. 端到端：真的走 index.js 的 apply() + GET /git-tree/apps ────────────────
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

const appsRoute = routes.find((r) => r.path === '/git-tree/apps')
ok('注册了 GET /git-tree/apps 路由', Boolean(appsRoute) && appsRoute.kind === 'exact',
  routes.map((r) => r.kind + ' ' + r.path).join(' | '))

/** 造一个最小 req/res 调 /git-tree/apps，返回 {status, body}。 */
async function callApps() {
  const handler = appsRoute
  const req = {
    method: 'GET',
    url: '/git-tree/apps',
    headers: { 'content-type': 'application/json' },
    async *[Symbol.asyncIterator]() {},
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
  await handler.handler(req, res)
  if (!res.writableEnded) res.end()
  await finished
  const text = Buffer.concat(chunks).toString('utf8')
  let body = null
  try { body = JSON.parse(text) } catch { body = text }
  return { status: res.statusCode, body }
}

if (hadUserConfig) {
  // 真配置先挪成备份：即使进程被强杀，原文件也还在（apps.json 由 process.on('exit') 还原）
  renameSync(CONFIG, CONFIG_BAK)
}

try {
  for (const [index, file] of FILES.entries()) {
    const state = parsed.get(file.name)
    if (!state) continue // 静态检查已经报 FAIL，这里不再叠一条误导性的端到端结论

    const raw = readFileSync(file.path, 'utf8')
    writeFileSync(CONFIG, raw, 'utf8')
    // index.js 的缓存键是「路径 + mtime」：三份 fixture 连写可能落在同一毫秒，
    // 这里强制把 mtime 往后推，确保第二次读一定按新内容重解析。
    const stamp = new Date(Date.now() + (index + 1) * 1000)
    utimesSync(CONFIG, stamp, stamp)

    const res = await callApps()
    const body = res.body && typeof res.body === 'object' ? res.body : {}
    const gotIds = Array.isArray(body.apps) ? body.apps.map((a) => a.id) : []
    const expectedIds = state.apps.map((a) => a.id.trim())
    const head = 'status=' + res.status + ' source=' + body.source + ' error=' + JSON.stringify(body.error)

    ok(file.name + ' 端到端：条数等于 apps.length（没有条目被静默丢弃）',
      res.status === 200 && body.source === 'user' && body.error === null && gotIds.length === state.apps.length,
      head + ' got=' + gotIds.length + ' expected=' + state.apps.length)

    ok(file.name + ' 端到端：返回的 id 顺序与文件一致',
      gotIds.join(',') === expectedIds.join(','),
      gotIds.join(',') === expectedIds.join(',') ? expectedIds.length + ' 个' : 'got=' + gotIds.join(','))

    const gotProjects = Array.isArray(body.apps) ? body.apps.map((a) => a.projectCount) : []
    ok(file.name + ' 端到端：projects 条数符合 readProjects 规则（占位路径按文档被跳过）',
      JSON.stringify(gotProjects) === JSON.stringify(state.expectedByApp),
      'got=' + JSON.stringify(gotProjects) + ' expected=' + JSON.stringify(state.expectedByApp))
  }
} finally {
  restoreConfig()
}

ok('还原 apps.json：sha256 与开跑前一致', hadUserConfig
  ? sha256(readFileSync(CONFIG)) === userConfigHash
  : !existsSync(CONFIG),
  hadUserConfig ? 'had user config' : 'no user config')

console.log('')
if (failures) {
  console.log(failures + ' 条断言失败')
  process.exit(1)
}
console.log('全部通过')
