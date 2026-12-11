/**
 * 用**真实会话文件**验证 GitTree 当前契约（history / stats / sessions / health）
 *
 * ## 为什么必须单独做这一条
 *
 * npm test 全绿的 1.3.0 首版，在真实会话上是**全坏的**：
 * fixture 用简化形状（data.callId / argsRaw / data.isError），
 * 与真实落盘不一致，于是 4602 条 tool/result 一条都没进来。
 *
 * 教训：解析真实文件的功能，必须拿真实文件端到端，合成夹具只能证明「代码路径通」，
 * 不能证明「真实数据认得出来」。本脚本就是那个端到端。
 *
 * ## 1.9.0 – 1.13.0 发布的字段，必须在这个脚本里真的被验证
 *
 * 这个脚本随源码发布（package.json 里挂着 verify:history），外部贡献者跑它看到
 * 「全部通过」就会以为插件没问题。所以**新字段不加断言等于没验证**：
 *   · v1.9.0  /stats 的 dispatch（派发结构）
 *   · v1.10.0 /history 的 durationMs、turn/start 不产节点；/stats 的 turns（回合耗时）
 *   · v1.11.0 /sessions 的 pressure / pressureHeavy、?sort=pressure 的 null 末尾
 *   · v1.13.0 /health 的 repoVersion / stale（磁盘版本 vs 进程快照）
 *
 * 断言的**口径**：只断关系，不断某次运行的具体数值。
 * 例如 stale 断「它等于两个版本比较的结果」，而不是「stale === false」——
 * 后者在有别的进程升级时是假红。
 *
 * ## 用法
 *   node scripts/verify-history-real.mjs
 *   node scripts/verify-history-real.mjs --root <会话根目录>
 *   node scripts/verify-history-real.mjs --session <sessionId>
 *
 * 会话根默认取 ~/.dsh/sessions（可用 --root 覆盖），仓库位置按脚本自身路径推导。
 * 全程**只读**，不写会话目录。
 * 退出码：0 = 没有 FAIL（SKIP 不算失败）；1 = 有 FAIL；2 = 找不到真实会话（测不了）
 */

import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { Writable } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'

/* 路径全部推导，不写死：这个脚本是要进公开仓库的，任何本机路径都是泄漏。
 * 仓库 = 本文件所在目录的上一级；会话根 = ~/.dsh/sessions（可用 --root 覆盖）。 */
const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = dirname(HERE)
const SESS_ROOT = (() => {
  const at = process.argv.indexOf('--root')
  if (at >= 0 && process.argv[at + 1]) return resolve(process.argv[at + 1])
  return join(homedir(), '.dsh', 'sessions')
})()

/* ---------- 找最大的真实会话（最有说服力） ----------
 * 真实布局是 <root>/<项目 hash>/<sessionId>/session*.jsonl[.zstd]，
 * 会话目录在第二层，别只扫一层（扫一层永远找不到）。
 * 所以这里按「任意一层是项目、下一层是会话」去遍历，同时支持直接传 --session。 */
const SESSION_FILE_RE = /^session.*\.jsonl(?:\.zstd)?$/i
function scanDir(root, depth) {
  const out = []
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const dir = join(root, entry.name)
    let files
    try {
      files = readdirSync(dir)
    } catch {
      continue
    }
    const sessionFiles = files.filter((f) => SESSION_FILE_RE.test(f))
    if (sessionFiles.length) {
      for (const f of sessionFiles) {
        const file = join(dir, f)
        try {
          const size = statSync(file).size
          out.push({ id: entry.name, dir, file, size })
        } catch { /* 读不到就跳过 */ }
      }
    } else if (depth > 0) {
      out.push(...scanDir(dir, depth - 1))
    }
  }
  return out
}

const wanted = (() => {
  const at = process.argv.indexOf('--session')
  return at >= 0 && process.argv[at + 1] ? process.argv[at + 1] : null
})()

const all = scanDir(SESS_ROOT, 2).filter((s) => !wanted || s.id === wanted)
let biggest = null
for (const s of all) {
  if (!biggest || s.size > biggest.size) biggest = s
}
if (!biggest) {
  console.log('在 ' + SESS_ROOT + ' 下没有找到真实会话文件（布局应是 <root>/<project>/<sessionId>/session*.jsonl[.zstd]）')
  console.log('可用 --root <会话根> 或 --session <sessionId> 指定。这是「测不了」，不是验证失败。')
  process.exit(2)
}

// 会话 id 对 history 路由来说就是目录名
const sessionId = biggest.id

console.log('══════════════════════════════════════════════════════════════════')
console.log('  真实会话端到端验证 /git-tree/history + /stats + /sessions + /health')
console.log('══════════════════════════════════════════════════════════════════')
console.log('  会话目录 : ' + sessionId)
console.log('  文件大小 : ' + (biggest.size / 1048576).toFixed(1) + ' MB')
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
let pass = 0, fail = 0, skip = 0
const ok = (label, cond, extra = '') => {
  console.log('  ' + (cond ? 'PASS' : 'FAIL') + '  ' + label + (extra ? '  ' + extra : ''))
  cond ? pass++ : fail++
}
/* 只有在真实数据里确实**没有样本**时才 SKIP，而且必须打印「检查了几条样本」。
 * 不许拿它把严格断言改成「有就查没有就跳过」：样本数写着，读者自己能判断。 */
const skipIt = (label, samples, why) => {
  console.log('  SKIP  ' + label + '  (样本 ' + samples + ') ' + why)
  skip += 1
}

/* ---------- 翻页 / 取统计的通用工具 ---------- */
/** 把某个会话的整份节点翻完（以 hasMore=false 为终止条件，不靠猜总条数）。
 *  返回 { nodes, complete, pages, duplicates, totalRecords }：
 *  complete=false 表示翻到页数上限还没翻完，后续的自洽校验必须据此跳过。 */
async function readAllHistory(id, cap) {
  const maxPages = typeof cap === 'number' && cap > 0 ? cap : 80
  const first = await call('/git-tree/history?sessionId=' + encodeURIComponent(id) + '&limit=2000')
  if (first.status !== 200 || !first.body || !Array.isArray(first.body.nodes)) {
    return { status: first.status, nodes: [], complete: false, pages: 1, duplicates: 0, totalRecords: null }
  }
  const bySeq = new Map()
  let duplicates = 0
  const add = (list) => {
    for (const node of list) {
      if (bySeq.has(node.seq)) duplicates += 1
      bySeq.set(node.seq, node)
    }
  }
  add(first.body.nodes)
  let cursor = first.body.nextBefore
  let pages = 1
  let complete = first.body.hasMore === false
  while (!complete && cursor !== null && cursor !== undefined && pages < maxPages) {
    const nx = await call('/git-tree/history?sessionId=' + encodeURIComponent(id) + '&limit=2000&before=' + cursor)
    if (nx.status !== 200 || !nx.body || !Array.isArray(nx.body.nodes)) break
    const list = nx.body.nodes
    add(list)
    cursor = nx.body.nextBefore
    pages += 1
    if (nx.body.hasMore === false) complete = true
    else if (!list.length) break
  }
  const nodes = Array.from(bySeq.values()).sort((left, right) => left.seq - right.seq)
  return {
    status: 200,
    nodes,
    complete,
    pages,
    duplicates,
    totalRecords: typeof first.body.totalRecords === 'number' ? first.body.totalRecords : null,
  }
}

async function readStats(id) {
  const res = await call('/git-tree/stats?sessionId=' + encodeURIComponent(id))
  return { status: res.status, body: res.body && typeof res.body === 'object' ? res.body : null }
}

const t0 = Date.now()
const r = await call('/git-tree/history?sessionId=' + encodeURIComponent(sessionId) + '&limit=500')
const elapsed = Date.now() - t0

ok('GET history → 200', r.status === 200, 'status=' + r.status)
if (r.status !== 200) {
  console.log('  响应:', JSON.stringify(r.body).slice(0, 300))
  process.exit(1)
}

const nodes = r.body.nodes || []
const total = r.body.totalRecords

console.log('')
console.log('  totalRecords=' + total + '  nodes=' + nodes.length + '  耗时=' + elapsed + 'ms  hasMore=' + r.body.hasMore)
console.log('')

/* ① 真实数据必须认得出 tool/result —— 这正是首版全坏的地方 */
const toolNodes = nodes.filter(n => n.kind === 'tool-result')
ok('nodes 里有 tool-result（首版这里是 0）', toolNodes.length > 0, 'tool-result=' + toolNodes.length)

const withCallId = toolNodes.filter(n => n.callId)
ok('tool 节点带 callId（配对键认得出来）', withCallId.length > 0,
   withCallId.length + '/' + toolNodes.length)

const withArgs = toolNodes.filter(n => n.argsRaw)
ok('tool 节点带 argsRaw（data.arguments 认得出来）', withArgs.length > 0,
   withArgs.length + '/' + toolNodes.length)

/* ② isError 必须真的能出现 true（只看 data.isError 会全判 false） */
const errNodes = nodes.filter(n => n.isError === true)
const boolNodes = nodes.filter(n => typeof n.isError === 'boolean')
ok('isError 是布尔（不是全 undefined）', boolNodes.length > 0, boolNodes.length + ' 个有布尔值')

/* ③ 其他 kind 也要出现 */
const kinds = {}
for (const n of nodes) kinds[n.kind] = (kinds[n.kind] || 0) + 1
ok('至少出现 user 或 assistant 节点',
   (kinds.user || 0) + (kinds.assistant || 0) > 0, JSON.stringify(kinds))

/* ④ 分页：第二页不重叠 */
const p2 = await call('/git-tree/history?sessionId=' + encodeURIComponent(sessionId) + '&limit=200&before=' + r.body.nextBefore)
const seq1 = new Set(nodes.map(n => n.seq))
const seq2 = (p2.body.nodes || []).map(n => n.seq)
const overlap = seq2.filter(s => seq1.has(s))
ok('第二页有数据', seq2.length > 0, seq2.length + ' 个')
ok('两页不重叠', overlap.length === 0, '交集=' + overlap.length)
ok('第二页 seq 全都 < nextBefore',
   seq2.every(s => s < r.body.nextBefore), 'nextBefore=' + r.body.nextBefore)

/* ⑤ 翻满多页，看总量能不能上来（首版翻 4 页也只有 5318 条） */
let cursor = r.body.nextBefore
let pages = 1
let collected = nodes.length
const MAX_PAGES = 6
while (pages < MAX_PAGES && cursor) {
  const nx = await call('/git-tree/history?sessionId=' + encodeURIComponent(sessionId) + '&limit=500&before=' + cursor)
  if (!nx.body.nodes || nx.body.nodes.length === 0) break
  collected += nx.body.nodes.length
  cursor = nx.body.nextBefore
  pages++
  if (!nx.body.hasMore) break
}
ok('连翻 ' + pages + ' 页能取到 > ' + nodes.length + ' 条（不是只翻得动一页）',
   collected > nodes.length, 'collected=' + collected)

/* ════════════════════════════════════════════════════════════════════
 * ② v1.10 / v1.9 / v1.11 / v1.13：已发布、但在这两个验证脚本里一条都没验过的字段
 *    口径：只断**关系**，不断某次运行的具体数值（数值随数据变，关系不随）。
 * ════════════════════════════════════════════════════════════════════ */
console.log('')
console.log('  ── v1.10 · history 的 durationMs、turn/start 不产节点 ──')

/* 自洽校验要一个**完整**的节点集合，所以先把这份会话翻完 */
const full = await readAllHistory(sessionId)
ok('[v1.10] 整份 history 能翻到 hasMore=false（不丢尾页）', full.complete === true,
   'pages=' + full.pages + ' nodes=' + full.nodes.length + ' totalRecords=' + full.totalRecords)
ok('[v1.10] 跨页 seq 不重复', full.duplicates === 0, '重复=' + full.duplicates + ' pages=' + full.pages)
ok('[v1.10] 节点数不少于 totalRecords（配对兜底只多不少）',
   typeof full.totalRecords === 'number' && full.nodes.length >= full.totalRecords,
   'nodes=' + full.nodes.length + ' totalRecords=' + full.totalRecords)

const turnEndNodes = full.nodes.filter(n => n.kind === 'turn-end')
const durNodes = turnEndNodes.filter(n => typeof n.durationMs === 'number')
/* 键**要么不存在，要么是正整数**：写成 0 或 null 等于把「不知道」伪造成「瞬时完成」 */
const durBad = turnEndNodes.filter(n => Object.prototype.hasOwnProperty.call(n, 'durationMs')
  && !(Number.isInteger(n.durationMs) && n.durationMs > 0))
if (durNodes.length > 0) {
  ok('[v1.10] turn-end 的 durationMs 是正整数（配不到就不写这个键）', durBad.length === 0,
     '带 durationMs ' + durNodes.length + '/' + turnEndNodes.length + '，不合规 ' + durBad.length)
} else {
  skipIt('[v1.10] turn-end 的 durationMs 是正整数', turnEndNodes.length,
         '这份会话没有 turn-end 配到 turn/start（按契约不写这个键）')
}
const startNodes = full.nodes.filter(n => n.kind === 'turn/start' || n.kind === 'turn-start' || n.kind === 'turn_start')
ok('[v1.10] turn/start 不产生节点', startNodes.length === 0,
   'turn/start 节点=' + startNodes.length + (durNodes.length > 0
     ? '；同时有 ' + durNodes.length + ' 条 turn-end 配到了耗时，证明 start 记录确实存在'
     : ''))

/* ── v1.11 · /sessions 的 pressure / pressureHeavy / 排序 ── */
console.log('')
console.log('  ── v1.11 · /sessions 的 pressure、pressureHeavy、?sort=pressure ──')

const sessionsRes = await call('/git-tree/sessions?limit=200')
ok('[v1.11] GET sessions → 200', sessionsRes.status === 200, 'status=' + sessionsRes.status)
const rows = sessionsRes.body && Array.isArray(sessionsRes.body.sessions) ? sessionsRes.body.sessions : []
ok('[v1.11] /sessions 返回了会话行', rows.length > 0,
   'rows=' + rows.length + ' total=' + (sessionsRes.body ? sessionsRes.body.total : '?'))

const missingPressure = rows.filter(s => !Object.prototype.hasOwnProperty.call(s, 'pressure')
  || !Object.prototype.hasOwnProperty.call(s, 'pressureHeavy'))
ok('[v1.11] 每行都有 pressure 与 pressureHeavy 两个键', missingPressure.length === 0,
   'rows=' + rows.length + ' 缺=' + missingPressure.length)

const heavyBad = rows.filter(s => s.pressureHeavy !== (s.pressure !== null && s.pressure >= 20))
ok('[v1.11] pressureHeavy === (pressure !== null && pressure >= 20)', heavyBad.length === 0,
   'checked=' + rows.length + ' 不合=' + heavyBad.length)

/* 口径：round(compactions / records * 1000 * 10) / 10；用返回行自己的 records/compactions 重算 */
const ratioRows = rows.filter(s => typeof s.pressure === 'number'
  && typeof s.records === 'number' && s.records > 0 && typeof s.compactions === 'number')
const ratioBad = ratioRows.filter(s => s.pressure !== Math.round(s.compactions / s.records * 1000 * 10) / 10)
if (ratioRows.length > 0) {
  ok('[v1.11] pressure = round(compactions/records*1000*10)/10', ratioBad.length === 0,
     '样本 ' + ratioRows.length + ' 条，不合口径 ' + ratioBad.length)
} else {
  skipIt('[v1.11] pressure = round(compactions/records*1000*10)/10', 0,
         '这一页没有同时带 records/compactions 的会话行')
}

/* records 为 null 或 0 时必须是 null 而不是 0（0 会冒充「这个会话最轻」）。
 * 页大小上限 200，而扫盘只统计「最新 200 个」，默认页恰好全是已统计的会话；
 * 所以另取最旧的 200 个 —— 那一批 records 必为 null，是现成的真实样本。 */
const oldestRes = await call('/git-tree/sessions?sort=mtime&order=asc&limit=200')
const oldestRows = oldestRes.body && Array.isArray(oldestRes.body.sessions) ? oldestRes.body.sessions : []
const noRecordRows = oldestRows.filter(s => !(typeof s.records === 'number' && s.records > 0))
const noRecordBad = noRecordRows.filter(s => s.pressure !== null)
if (noRecordRows.length > 0) {
  ok('[v1.11] records 为 null/0 时 pressure 是 null（不是 0）', noRecordBad.length === 0,
     '最旧 200 个会话里 records 非正 ' + noRecordRows.length + ' 条，pressure 不是 null 的 ' + noRecordBad.length)
  ok('[v1.11] 没统计出来的会话 pressureHeavy 是 false（null 不当重）',
     noRecordRows.every(s => s.pressureHeavy === false),
     '样本 ' + noRecordRows.length + ' 条，pressureHeavy 为 true 的 '
     + noRecordRows.filter(s => s.pressureHeavy === true).length)
} else {
  skipIt('[v1.11] records 为 null/0 时 pressure 是 null（不是 0）', oldestRows.length,
         '最旧的一页里每个会话也有 records 数字，没有样本')
  skipIt('[v1.11] 没统计出来的会话 pressureHeavy 是 false（null 不当重）', oldestRows.length,
         '同上：没有 records 非正的样本')
}

const descRes = await call('/git-tree/sessions?sort=pressure&order=desc&limit=200')
const ascRes = await call('/git-tree/sessions?sort=pressure&order=asc&limit=200')
/* 混合页：本机已统计的会话数正好等于页大小，默认页看不到 null。
 * q 过滤会把「已统计」和「未统计」的会话放进同一页，这才看得见 null 被排到末尾。
 * q 只用来缩小视图，不改排序口径：挨个试几个字符，取第一个同时含非 null 与 null 的页；
 * 一个都试不出来就退回默认页（下面按页面的真实内容判断，不硬凑）。 */
const mixedDescRows = []
const mixedAscRows = []
const mixedTried = []
for (const needle of ['4', '0', 'a', 'f', '7', '2']) {
  const probeRes = await call('/git-tree/sessions?q=' + needle + '&sort=pressure&order=desc&limit=200')
  const probeRows = probeRes.body && Array.isArray(probeRes.body.sessions) ? probeRes.body.sessions : []
  const probeFirstNull = probeRows.findIndex(item => typeof item.pressure !== 'number')
  mixedTried.push('q=' + needle + ':' + probeRows.length + '行/首个null=' + probeFirstNull)
  if (probeFirstNull > 0) {
    mixedDescRows.push(...probeRows)
    const ascProbe = await call('/git-tree/sessions?q=' + needle + '&sort=pressure&order=asc&limit=200')
    if (ascProbe.body && Array.isArray(ascProbe.body.sessions)) mixedAscRows.push(...ascProbe.body.sessions)
    break
  }
}
const mixedNote = '试过 ' + mixedTried.join(' ')
const descRows = descRes.body && Array.isArray(descRes.body.sessions) ? descRes.body.sessions : []
const ascRows = ascRes.body && Array.isArray(ascRes.body.sessions) ? ascRes.body.sessions : []
const descPressed = descRows.filter(s => typeof s.pressure === 'number')
const ascPressed = ascRows.filter(s => typeof s.pressure === 'number')

/* 非 null 段必须真的有序；null 段必须整段在末尾（两种顺序都一样） */
const monotone = (list, direction) => list.every((item, index) => {
  if (index === 0) return true
  const prev = list[index - 1].pressure
  return direction === 'asc' ? prev <= item.pressure : prev >= item.pressure
})
/* 在一个「同时有非 null 和 null」的页面上看 null 的位置：
 * 偏好混合页，退回默认页；firstNull === 0（整页全 null）说明没有位置可看，不算样本。 */
const tailVerdict = (mixed, plain) => {
  const list = mixed.length ? mixed : plain
  const firstNull = list.findIndex(item => typeof item.pressure !== 'number')
  return {
    list,
    fromMixed: list === mixed,
    firstNull,
    tailNull: firstNull < 0 ? 0 : list.length - firstNull,
    tailOk: firstNull < 0 ? true : list.slice(firstNull).every(item => typeof item.pressure !== 'number'),
  }
}
const descOrderOk = monotone(descPressed, 'desc')
const ascOrderOk = monotone(ascPressed, 'asc')
ok('[v1.11] ?sort=pressure&order=desc 非 null 段降序', descOrderOk,
   'rows=' + descRows.length + ' 非 null=' + descPressed.length
   + ' 首=' + (descPressed.length ? descPressed[0].pressure : 'null')
   + ' 尾=' + (descPressed.length ? descPressed[descPressed.length - 1].pressure : 'null'))
ok('[v1.11] ?sort=pressure&order=asc 非 null 段升序', ascOrderOk,
   'rows=' + ascRows.length + ' 非 null=' + ascPressed.length
   + ' 首=' + (ascPressed.length ? ascPressed[0].pressure : 'null')
   + ' 尾=' + (ascPressed.length ? ascPressed[ascPressed.length - 1].pressure : 'null'))

const descTail = tailVerdict(mixedDescRows, descRows)
if (descTail.firstNull > 0) {
  ok('[v1.11] desc 下 null 整段排在末尾', descTail.tailOk,
     (descTail.fromMixed ? '混合页' : '默认页') + ' 行数=' + descTail.list.length
     + ' null 行=' + descTail.tailNull + ' 首个 null 下标=' + descTail.firstNull)
} else {
  skipIt('[v1.11] desc 下 null 整段排在末尾', descTail.list.length,
         '看不到位置（首个 null 下标=' + descTail.firstNull + '，' + mixedNote + '）')
}
const ascTail = tailVerdict(mixedAscRows, ascRows)
if (ascTail.firstNull > 0) {
  ok('[v1.11] asc 下 null 整段排在末尾', ascTail.tailOk,
     (ascTail.fromMixed ? '混合页' : '默认页') + ' 行数=' + ascTail.list.length
     + ' null 行=' + ascTail.tailNull + ' 首个 null 下标=' + ascTail.firstNull)
} else {
  skipIt('[v1.11] asc 下 null 整段排在末尾', ascTail.list.length,
         '看不到位置（首个 null 下标=' + ascTail.firstNull + '，' + mixedNote + '）')
}

/* ── v1.10 · /stats 的 turns ── */
console.log('')
console.log('  ── v1.10 · /stats 的 turns（回合耗时）──')

const bigStats = await readStats(sessionId)
const turnsBig = bigStats.body ? bigStats.body.turns : undefined
const TURN_KEYS = ['count', 'medianMs', 'maxMs', 'maxTurn', 'minMs', 'spanMs', 'comparable']
const hasAllKeys = (value, keys) => !!value && typeof value === 'object'
  && keys.every(key => Object.prototype.hasOwnProperty.call(value, key))

/* 选中一个「中量级」会话做自洽校验：records 不大 → 解压/映射远在预算内，
 * 不会因为超预算截断，把「脚本算错」和「预算不够」混成一条假红。 */
const moderate = rows
  .filter(row => typeof row.records === 'number' && row.records >= 3 && row.records <= 5000)
  .sort((left, right) => right.records - left.records)

let pick = null
let triedSessions = 0
for (const row of moderate.slice(0, 4)) {
  if (pick) break
  if (row.id === sessionId) {
    if (turnsBig && typeof turnsBig.count === 'number' && turnsBig.count >= 3) {
      pick = { id: sessionId, stats: bigStats.body, turns: turnsBig, full }
      triedSessions += 1
    }
    continue
  }
  const st = await readStats(row.id)
  triedSessions += 1
  const turns = st.body ? st.body.turns : undefined
  if (turns && typeof turns === 'object' && typeof turns.count === 'number' && turns.count >= 3) {
    pick = { id: row.id, stats: st.body, turns, full: await readAllHistory(row.id) }
  }
}
if (!pick && turnsBig && typeof turnsBig === 'object' && turnsBig !== null) {
  /* 兜底：中等会话里挑不到就用最大的那个，不因为挑不到就跳过严格断言 */
  pick = { id: sessionId, stats: bigStats.body, turns: turnsBig, full }
  triedSessions += 1
}

if (!pick) {
  skipIt('[v1.10] turns 七键齐全 + 类型 + 自洽', triedSessions,
         '试过的会话都量不出 turns（超预算 / zstd 解不动），按契约它只能是 null')
} else {
  const turns = pick.turns
  ok('[v1.10] turns 七个键齐全', hasAllKeys(turns, TURN_KEYS), TURN_KEYS.join(','))
  const typeOk = Number.isInteger(turns.count) && turns.count >= 0
    && (turns.medianMs === null || typeof turns.medianMs === 'number')
    && (turns.maxMs === null || typeof turns.maxMs === 'number')
    && (turns.maxTurn === null || typeof turns.maxTurn === 'number')
    && (turns.minMs === null || typeof turns.minMs === 'number')
    && (turns.spanMs === null || typeof turns.spanMs === 'number')
    && typeof turns.comparable === 'boolean'
  ok('[v1.10] turns 各键类型正确（时间字段 number|null）', typeOk,
     'count=' + turns.count + ' medianMs=' + turns.medianMs + ' maxMs=' + turns.maxMs
     + ' minMs=' + turns.minMs + ' spanMs=' + turns.spanMs + ' maxTurn=' + turns.maxTurn)
  ok('[v1.10] turns.comparable === (count >= 3)', turns.comparable === (turns.count >= 3),
     'count=' + turns.count + ' comparable=' + turns.comparable)

  const pickFull = pick.full || { nodes: [], complete: false, pages: 0 }
  const durations = pickFull.nodes
    .filter(n => n.kind === 'turn-end' && typeof n.durationMs === 'number')
    .map(n => n.durationMs)
    .sort((left, right) => left - right)

  if (turns.count === 0) {
    ok('[v1.10] turns.count===0 时四个时间字段是 null（不是 0）',
       turns.medianMs === null && turns.maxMs === null && turns.maxTurn === null
       && turns.minMs === null && turns.spanMs === null,
       'medianMs/maxMs/maxTurn/minMs/spanMs 全 null')
    ok('[v1.10] turns.count===0 时 comparable === false', turns.comparable === false,
       'comparable=' + turns.comparable)
  } else if (!pickFull.complete) {
    skipIt('[v1.10] turns 与 history 的自洽校验', durations.length,
           '这份会话的 history 没翻完（pages=' + pickFull.pages + '），不能拿不全的节点比')
  } else {
    ok('[v1.10] turns.count 与 history 里带 durationMs 的 turn-end 条数一致',
       turns.count === durations.length,
       'count=' + turns.count + ' history=' + durations.length + ' session=' + pick.id)
    const mid = durations.length ? durations[Math.floor(durations.length / 2)] : null
    ok('[v1.10] turns.medianMs = 排序后 arr[floor(n/2)]（不插值）', turns.medianMs === mid,
       'medianMs=' + turns.medianMs + ' history=' + mid + ' n=' + durations.length)
    ok('[v1.10] maxMs >= medianMs 且 minMs <= medianMs',
       typeof turns.maxMs === 'number' && typeof turns.minMs === 'number'
       && turns.maxMs >= turns.medianMs && turns.minMs <= turns.medianMs,
       'min=' + turns.minMs + ' median=' + turns.medianMs + ' max=' + turns.maxMs)
    ok('[v1.10] spanMs 是正整数或 null（不是 0）',
       turns.spanMs === null || (Number.isInteger(turns.spanMs) && turns.spanMs > 0),
       'spanMs=' + turns.spanMs)
  }
}

/* count === 0 的真实样本：挑最短的几个会话去撞「有记录但一个回合都没配上」 */
if (pick && pick.turns.count > 0) {
  let zeroSample = null
  let zeroTried = 0
  const tiny = rows
    .filter(row => typeof row.records === 'number' && row.records > 0 && row.records <= 400)
    .sort((left, right) => left.records - right.records)
    .slice(0, 12)
  for (const row of tiny) {
    if (zeroSample) break
    const st = await readStats(row.id)
    zeroTried += 1
    const turns = st.body ? st.body.turns : undefined
    if (turns && typeof turns === 'object' && turns.count === 0) zeroSample = turns
  }
  if (zeroSample) {
    ok('[v1.10] turns.count===0 时四个时间字段是 null（不是 0）',
       zeroSample.medianMs === null && zeroSample.maxMs === null && zeroSample.maxTurn === null
       && zeroSample.minMs === null && zeroSample.spanMs === null,
       '真实样本：一个回合都没配上耗时的会话')
    ok('[v1.10] turns.count===0 时 comparable === false', zeroSample.comparable === false,
       'comparable=' + zeroSample.comparable)
  } else {
    skipIt('[v1.10] turns.count===0 的 null 语义', zeroTried,
           '试过 ' + zeroTried + ' 个短会话，都配到了回合耗时，没有 count===0 的样本')
  }
}

/* ── v1.9 · /stats 的 dispatch ── */
console.log('')
console.log('  ── v1.9 · /stats 的 dispatch（派发结构）──')

const DSP_KEYS = ['count', 'batches', 'parallelBatches', 'parallelism', 'maxConcurrency', 'waitCalls', 'waitPerDispatch', 'comparable']
const dispatch = pick && pick.stats ? pick.stats.dispatch : undefined
if (dispatch === undefined || dispatch === null) {
  skipIt('[v1.9] dispatch 八个键齐全', 1,
         '这个会话量不出来（dispatch 与 turns 同源，量不出来就只能是 null）')
  skipIt('[v1.9] dispatch 各字段关系', 1, '同上：没有 dispatch 对象可查')
} else {
  ok('[v1.9] dispatch 八个键齐全', hasAllKeys(dispatch, DSP_KEYS), DSP_KEYS.join(','))
  const emptyOk = dispatch.count === 0
    ? (dispatch.batches === 0 && dispatch.parallelBatches === 0
      && dispatch.parallelism === null && dispatch.maxConcurrency === null
      && dispatch.waitPerDispatch === null && dispatch.comparable === false)
    : (Number.isInteger(dispatch.parallelism) && dispatch.parallelism >= 0 && dispatch.parallelism <= 100
      && dispatch.parallelism === Math.round(dispatch.parallelBatches / dispatch.batches * 100)
      && Number.isInteger(dispatch.maxConcurrency) && dispatch.maxConcurrency >= 1
      && dispatch.maxConcurrency <= dispatch.count
      && typeof dispatch.waitPerDispatch === 'number'
      && dispatch.waitPerDispatch === Math.round(dispatch.waitCalls / dispatch.count * 10) / 10)
  const relationOk = Number.isInteger(dispatch.count) && dispatch.count >= 0
    && Number.isInteger(dispatch.batches) && dispatch.batches >= 0
    && dispatch.batches <= dispatch.count
    && Number.isInteger(dispatch.parallelBatches) && dispatch.parallelBatches >= 0
    && dispatch.parallelBatches <= dispatch.batches
    && Number.isInteger(dispatch.waitCalls) && dispatch.waitCalls >= 0
    && typeof dispatch.comparable === 'boolean' && dispatch.comparable === (dispatch.count >= 3)
    && emptyOk
  ok('[v1.9] dispatch 各字段关系成立（比率口径 / 并发上限 / comparable）', relationOk,
     'count=' + dispatch.count + ' batches=' + dispatch.batches
     + ' parallelBatches=' + dispatch.parallelBatches + ' parallelism=' + dispatch.parallelism
     + ' maxConcurrency=' + dispatch.maxConcurrency + ' waitCalls=' + dispatch.waitCalls
     + ' waitPerDispatch=' + dispatch.waitPerDispatch + ' comparable=' + dispatch.comparable)
}

/* ── v1.13 · /health 的 repoVersion / stale ── */
console.log('')
console.log('  ── v1.13 · /health 的 repoVersion / stale ──')

const health = await call('/git-tree/health')
ok('[v1.13] GET health → 200', health.status === 200, 'status=' + health.status)
const h = health.body && typeof health.body === 'object' ? health.body : {}
ok('[v1.13] /health 带 repoVersion（string 或 null）',
   Object.prototype.hasOwnProperty.call(h, 'repoVersion')
   && (h.repoVersion === null || typeof h.repoVersion === 'string'),
   'repoVersion=' + h.repoVersion + ' version=' + h.version)
ok('[v1.13] /health 带 stale（布尔）',
   Object.prototype.hasOwnProperty.call(h, 'stale') && typeof h.stale === 'boolean',
   'stale=' + h.stale)
/* v1.32.0 起 stale 比较 Host **代码**的 sha256，不是版本号：
 * 「版本号不同但 index.js 没改」是正常的（只改了浏览器半边），旧断言会假红。
 * 新口径下只断两条不会假的关系：① 同版本号时不许报 stale=true；② 有 clientStale 时它是布尔。 */
const hasClientStale = Object.prototype.hasOwnProperty.call(h, 'clientStale')
ok('[v1.13] 版本号相同时 stale 不得为 true（代码 hash 口径）',
   !(h.repoVersion !== null && h.version !== null && h.repoVersion === h.version && h.stale === true),
   'version=' + h.version + ' repoVersion=' + h.repoVersion + ' stale=' + h.stale)
ok('[v1.13] 新 Host 的 clientStale 是布尔（缺键时按旧 Host 处理）',
   !hasClientStale || typeof h.clientStale === 'boolean',
   'clientStale=' + (hasClientStale ? h.clientStale : '（老 Host 无此键）'))
/* 「每次请求现读」：repoVersion 必须等于此刻磁盘上 package.json 的 version。
 * 这里不写死版本号 —— 断的是「它跟着磁盘走」这条关系。 */
const diskVersion = (() => {
  try {
    const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'))
    return typeof pkg.version === 'string' ? pkg.version : null
  } catch {
    return null
  }
})()
ok('[v1.13] repoVersion === 磁盘 package.json 的 version（每次现读）',
   diskVersion !== null && h.repoVersion === diskVersion,
   'repoVersion=' + h.repoVersion + ' 磁盘=' + diskVersion)

console.log('')
console.log('──────────────────────────────────────────────────────────────────')
console.log('  ' + (fail === 0 ? '全部通过' : fail + ' 条失败')
  + '   (' + pass + ' passed, ' + fail + ' failed' + (skip ? ', ' + skip + ' skipped' : '') + ')')
console.log('──────────────────────────────────────────────────────────────────')
process.exit(fail === 0 ? 0 : 1)
