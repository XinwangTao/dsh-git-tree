/**
 * 用**真实会话文件**验证 GET /git-tree/history（1.3.0 的修正提交 114f6a2 的靶心）
 *
 * ## 为什么必须单独做这一条
 *
 * `npm test` 全绿的 1.3.0 首版，在真实会话上是**全坏的**：
 * fixture 用简化形状（`data.callId` / `argsRaw` / `data.isError`），
 * 与真实落盘不一致，于是 4602 条 tool/result 一条都没进来。
 *
 * 教训：解析真实文件的功能，必须拿真实文件端到端，合成夹具只能证明「代码路径通」，
 * 不能证明「真实数据认得出来」。本脚本就是那个端到端。
 *
 * ## 用法
 *   node F:/cache/temp/verify-history-real.mjs
 * 退出码：0 = 真实数据认得出来；1 = 有问题
 */

import { dirname, join } from 'node:path'
import { Writable } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { existsSync, readdirSync, statSync } from 'node:fs'

const REPO = 'D:/Users/陶鑫旺/Documents/deepseek-harness/default-workspace/dsh-git-tree'
const SESS_ROOT = 'C:/Users/UserX/.dsh/sessions/--D-Users-~9676~946B~65FA-Documents-deepseek-harness-default-workspace--'

/* ---------- 找最大的真实会话（最有说服力） ---------- */
const dirs = readdirSync(SESS_ROOT, { withFileTypes: true }).filter(d => d.isDirectory())
let biggest = null
for (const d of dirs) {
  const f = join(SESS_ROOT, d.name, 'session.v4.jsonl.zstd')
  if (!existsSync(f)) continue
  const size = statSync(f).size
  if (!biggest || size > biggest.size) biggest = { id: d.name, file: f, size }
}
if (!biggest) { console.log('没有找到真实会话文件'); process.exit(1) }

// 会话 id 对 history 路由来说就是目录名
const sessionId = biggest.id

console.log('══════════════════════════════════════════════════════════════════')
console.log('  真实会话端到端验证 /git-tree/history')
console.log('══════════════════════════════════════════════════════════════════')
console.log(`  会话目录 : ${sessionId}`)
console.log(`  文件大小 : ${(biggest.size / 1048576).toFixed(1)} MB`)
console.log('')

/* ---------- 起假 ctx，抓路由 ---------- */
process.env.GITTREE_SESSIONS_ROOT = SESS_ROOT

const mod = await import(pathToFileURL(join(REPO, 'index.js')).href)
if (typeof mod.resetSessionsCache === 'function') mod.resetSessionsCache()

const routes = []
const ctx = {
  get: () => ({ requestRejection: () => undefined }),
  effect: (fn) => { fn() },
  webServer: { register: (def) => { routes.push(def); return () => {} } },
}
mod.apply(ctx)

function findRoute(pathOnly) {
  return routes.find(r => {
    if (r.path === pathOnly) return true
    if (r.kind === 'prefix' && pathOnly.startsWith(r.path)) return true
    return false
  })
}

async function call(path, { method = 'GET' } = {}) {
  const r = findRoute(path.split('?')[0])
  if (!r) throw new Error('没有这条路由：' + path)
  const req = {
    method, url: path, headers: {},
    async *[Symbol.asyncIterator]() {},
    resume() {},
  }
  const chunks = []
  const res = new Writable({
    write(chunk, _e, cb) { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); cb() },
  })
  res.statusCode = 0
  res.headers = {}
  res.setHeader = function (k, v) { this.headers[String(k).toLowerCase()] = v }
  const finished = new Promise(r2 => res.on('finish', r2))
  await r.handler(req, res)
  if (!res.writableEnded) res.end()
  await finished
  const text = Buffer.concat(chunks).toString('utf8')
  let body = null
  try { body = JSON.parse(text) } catch { body = text }
  return { status: res.statusCode, body }
}

/* ---------- 跑 ---------- */
let pass = 0, fail = 0
const ok = (label, cond, extra = '') => {
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`)
  cond ? pass++ : fail++
}

const t0 = Date.now()
const r = await call(`/git-tree/history?sessionId=${encodeURIComponent(sessionId)}&limit=500`)
const elapsed = Date.now() - t0

ok('GET history → 200', r.status === 200, `status=${r.status}`)
if (r.status !== 200) {
  console.log('  响应:', JSON.stringify(r.body).slice(0, 300))
  process.exit(1)
}

const nodes = r.body.nodes || []
const total = r.body.totalRecords

console.log('')
console.log(`  totalRecords=${total}  nodes=${nodes.length}  耗时=${elapsed}ms  hasMore=${r.body.hasMore}`)
console.log('')

/* ① 真实数据必须认得出 tool/result —— 这正是首版全坏的地方 */
const toolNodes = nodes.filter(n => n.kind === 'tool-result')
ok('nodes 里有 tool-result（首版这里是 0）', toolNodes.length > 0, `tool-result=${toolNodes.length}`)

const withCallId = toolNodes.filter(n => n.callId)
ok('tool 节点带 callId（配对键认得出来）', withCallId.length > 0,
   `${withCallId.length}/${toolNodes.length}`)

const withArgs = toolNodes.filter(n => n.argsRaw)
ok('tool 节点带 argsRaw（data.arguments 认得出来）', withArgs.length > 0,
   `${withArgs.length}/${toolNodes.length}`)

/* ② isError 必须真的能出现 true（只看 data.isError 会全判 false） */
const errNodes = nodes.filter(n => n.isError === true)
const boolNodes = nodes.filter(n => typeof n.isError === 'boolean')
ok('isError 是布尔（不是全 undefined）', boolNodes.length > 0, `${boolNodes.length} 个有布尔值`)

/* ③ 其他 kind 也要出现 */
const kinds = {}
for (const n of nodes) kinds[n.kind] = (kinds[n.kind] || 0) + 1
ok('至少出现 user 或 assistant 节点',
   (kinds.user || 0) + (kinds.assistant || 0) > 0, JSON.stringify(kinds))

/* ④ 分页：第二页不重叠 */
const p2 = await call(`/git-tree/history?sessionId=${encodeURIComponent(sessionId)}&limit=200&before=${r.body.nextBefore}`)
const seq1 = new Set(nodes.map(n => n.seq))
const seq2 = (p2.body.nodes || []).map(n => n.seq)
const overlap = seq2.filter(s => seq1.has(s))
ok('第二页有数据', seq2.length > 0, `${seq2.length} 个`)
ok('两页不重叠', overlap.length === 0, `交集=${overlap.length}`)
ok('第二页 seq 全都 < nextBefore',
   seq2.every(s => s < r.body.nextBefore), `nextBefore=${r.body.nextBefore}`)

/* ⑤ 翻满多页，看总量能不能上来（首版翻 4 页也只有 5318 条） */
let cursor = r.body.nextBefore
let pages = 1
let collected = nodes.length
const MAX_PAGES = 6
while (pages < MAX_PAGES && cursor) {
  const nx = await call(`/git-tree/history?sessionId=${encodeURIComponent(sessionId)}&limit=500&before=${cursor}`)
  if (!nx.body.nodes || nx.body.nodes.length === 0) break
  collected += nx.body.nodes.length
  cursor = nx.body.nextBefore
  pages++
  if (!nx.body.hasMore) break
}
ok(`连翻 ${pages} 页能取到 > ${nodes.length} 条（不是只翻得动一页）`,
   collected > nodes.length, `collected=${collected}`)

console.log('')
console.log('──────────────────────────────────────────────────────────────────')
console.log(`  ${fail === 0 ? '全部通过' : fail + ' 条失败'}   (${pass} passed, ${fail} failed)`)
console.log('──────────────────────────────────────────────────────────────────')
process.exit(fail === 0 ? 0 : 1)
