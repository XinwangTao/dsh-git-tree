#!/usr/bin/env node
/**
 * 15 个排序键的实测质量普查：哪些键真的有信息量，哪些只是同一根轴的不同说法。
 *
 * ## 为什么要有这个脚本
 *
 * 插件有 15 个排序键（见 index.js 的 SESSION_SORT_KEYS），但**从来没人系统回答过「哪些真的有用」**。
 * 一次 200 个真实会话的普查结论是相当严峻的：有 3 个键严重退化（众数占比 58.5% / 95.5%），
 * 4 个键与别的键 |rho| > 0.8（同一条轴换个说法），1 个键只有 34% 的会话有值。
 * 那些数字以前只存在于一次对话里 —— 没有脚本、没有断言，下次谁也不知道怎么复现。
 *
 * 这个脚本把那次普查变成可复跑的：起一个假 ctx 拿到 Host 的 /sessions 路由（与
 * scripts/verify-history-real.mjs 同一套 fixture 手法），对于 15 个键逐个算
 * 覆盖 / 取值数 / 众数占比 / 与其它 14 键的最高 |rho|，并按固定判据给出 verdict。
 *
 * ## 判据（照抄普查口径，不在这里重新发明）
 *
 *   degenerate    众数占比 > 50%（> 一半样本是同一个值）**或**不同取值 < 3 种
 *   low-coverage  非 null 覆盖率 < 50%（一半以上的会话量不出这个键）
 *   collinear     与其它 14 键的最高 |rho| > 0.8（且不是 degenerate）
 *   ok            以上都不满足
 *
 * 优先级：degenerate > low-coverage > collinear > ok。
 * 一个又退化又共线的键，最该说的是「退化」—— 把它报成 collinear 会让读者以为
 * 「反正还有别的键能替代它」，而真相是这个键的取值本身就塌了。
 *
 * 相关一律用 tie-aware Spearman（并列取平均秩再算 Pearson），null **成对剔除**，绝不当 0：
 * 没量到的样本不是「0 次调用 / 0 条记录」，把它当 0 会把覆盖率缺口伪装成真实的极值。
 *
 * ## 用法
 *   node scripts/audit-sort-keys.mjs              终端表格（默认 200 个样本）
 *   node scripts/audit-sort-keys.mjs --limit 50   只看前 50 个
 *   node scripts/audit-sort-keys.mjs --json       机器可读（合法 JSON，不含表格）
 *   node scripts/audit-sort-keys.mjs --self-test  用内联 fixture 跑 5 条断言（不读磁盘、不连 Host）
 *   node scripts/audit-sort-keys.mjs --help
 *
 * 退出码：0 = 正常（self-test 全过 / 普查跑完）；1 = self-test 有断言失败；
 *         2 = 参数错误，或者没有可分析的样本（测不了，不是「全部通过」）。
 *
 * 全程只读：只对本机 Host 发一条 GET，不写会话目录、不联网。
 */

import { dirname, join } from 'node:path'
import { Writable } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'
import process from 'node:process'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = dirname(HERE)

/* ---------- 判据阈值（改这里就等于改判据） ---------- */

const DEGENERATE_MODE_SHARE = 50   // 众数占比 > 50% 即退化
const DEGENERATE_MIN_DISTINCT = 3  // 不同取值 < 3 种也是退化
const LOW_COVERAGE = 50            // 非 null 覆盖率 < 50% 即覆盖不足
const COLLINEAR_MAX_RHO = 0.8      // 与任一其它键 |rho| > 0.8 即共线
const MIN_PAIRED = 3               // 算相关系数至少要 3 对（与 check-metric-candidates.mjs 一致）

/** 与 index.js 的 SESSION_SORT_KEYS 逐字一致，顺序也一样：这就是被测的 15 个键。 */
const SORT_KEYS = [
  'burn',
  'mtime',
  'records',
  'compactions',
  'toolCalls',
  'bytes',
  'pressure',
  'toolEvenness',
  'callDensityTrend',
  'eventsPerCall',
  'tokenInputPerEvent',
  'outputInputRatio',
  'userMessageShare',
  'callsPerTurn',
  'callGapCv',
]

/** 优先级：越小越先判。degenerate 必须压过 collinear —— 见文件头。 */
const VERDICT_RANK = { degenerate: 0, collinear: 1, 'low-coverage': 2, ok: 3 }
const VERDICT_ORDER = ['degenerate', 'collinear', 'low-coverage', 'ok']

const DEFAULT_LIMIT = 200 // 与 index.js 的 SESSIONS_LIMIT / SESSIONS_MAX_LIMIT 一致
/* 样本少于这个数就加一句警告：n 小的时候秩相关几乎必然接近 ±1，
 * 15 个键会成片判成 collinear（--limit 5 实测 12 个），那是小样本假象不是结论。 */
const SMALL_SAMPLE = 30

/* ---------- 统计工具（口径与 check-metric-candidates.mjs 相同） ---------- */

/** 并列取平均秩：并列块 [i..j] 全部赋 (i+j)/2 + 1（秩从 1 起）。 */
function averageRanks(xs) {
  const order = xs.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0])
  const ranks = new Array(xs.length)
  let i = 0
  while (i < order.length) {
    let j = i
    while (j + 1 < order.length && order[j + 1][0] === order[i][0]) j += 1
    const avg = (i + j) / 2 + 1
    for (let k = i; k <= j; k += 1) ranks[order[k][1]] = avg
    i = j + 1
  }
  return ranks
}

function pearson(xs, ys) {
  const n = xs.length
  if (n < MIN_PAIRED) return null
  let mx = 0
  let my = 0
  for (let i = 0; i < n; i += 1) { mx += xs[i]; my += ys[i] }
  mx /= n
  my /= n
  let num = 0
  let dx = 0
  let dy = 0
  for (let i = 0; i < n; i += 1) {
    const a = xs[i] - mx
    const b = ys[i] - my
    num += a * b
    dx += a * a
    dy += b * b
  }
  if (dx === 0 || dy === 0) return null // 某一列没有方差，相关系数无定义
  return num / Math.sqrt(dx * dy)
}

/** tie-aware Spearman = 平均秩上的 Pearson。 */
function spearman(xs, ys) {
  if (xs.length !== ys.length) throw new Error('spearman 两列长度不一致')
  if (xs.length < MIN_PAIRED) return null
  return pearson(averageRanks(xs), averageRanks(ys))
}

/** 成对剔除：任一列为 null 的样本整对丢掉（绝不当 0 用）。 */
function pairUp(left, right) {
  const xs = []
  const ys = []
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]
    const b = right[i]
    if (a === null || b === null) continue
    xs.push(a)
    ys.push(b)
  }
  return { xs, ys }
}

/** 把会话行上的一个键收成「有限数字或 null」：null / undefined / NaN / Infinity / 字符串一律算没量到。
 *  不把字符串 "12" 猜成 12 —— 这个普查的每个结论都依赖「null 就是不知道」。 */
function numeric(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/* ---------- 单个键的质量 ---------- */

/** 覆盖率 / 取值数 / 众数占比：只看非 null 观测，分母分别是样本数与观测数。 */
function describeSeries(values, sampleSize) {
  const present = values.filter((v) => v !== null)
  const counts = new Map()
  for (const v of present) counts.set(v, (counts.get(v) || 0) + 1)
  let mode = null
  let modeCount = 0
  for (const [value, count] of counts) {
    if (count > modeCount) { mode = value; modeCount = count }
  }
  return {
    present: present.length,
    coverage: sampleSize > 0 ? (present.length / sampleSize) * 100 : 0,
    distinct: counts.size,
    // 一条非 null 都没有时众数占比是 0，不是 NaN：后面 distinct < 3 会把它判成 degenerate。
    modeShare: present.length > 0 ? (modeCount / present.length) * 100 : 0,
    mode,
  }
}

/**
 * 对一个键下判定。顺序就是优先级：degenerate > low-coverage > collinear > ok。
 * 返回 { verdict, why }，why 是一句话说明命中了哪条判据（表格和 JSON 都带它，
 * 免得读者只看 verdict 却不知道是因为众数还是取值数）。
 */
function classify(row) {
  if (row.modeShare > DEGENERATE_MODE_SHARE) {
    return { verdict: 'degenerate', why: '众数占比 ' + row.modeShare.toFixed(1) + '% > ' + DEGENERATE_MODE_SHARE + '%' }
  }
  if (row.distinct < DEGENERATE_MIN_DISTINCT) {
    return { verdict: 'degenerate', why: '不同取值 ' + row.distinct + ' 种 < ' + DEGENERATE_MIN_DISTINCT }
  }
  if (row.coverage < LOW_COVERAGE) {
    return { verdict: 'low-coverage', why: '覆盖率 ' + row.coverage.toFixed(1) + '% < ' + LOW_COVERAGE + '%' }
  }
  if (row.maxAbsRho !== null && row.maxAbsRho > COLLINEAR_MAX_RHO) {
    return {
      verdict: 'collinear',
      why: '|rho| ' + Math.abs(row.maxRho).toFixed(4) + ' > ' + COLLINEAR_MAX_RHO + '（与 ' + row.maxRhoWith + '）',
    }
  }
  return { verdict: 'ok', why: '' }
}

/**
 * 普查主体：给定样本行与键名列表，返回每个键的指标 + 判定。
 * **纯函数、不碰磁盘**：self-test 直接喂内联 fixture，真实模式喂 /sessions 的行。
 */
function analyze(samples, keys) {
  const sampleSize = samples.length
  const series = new Map(keys.map((key) => [key, samples.map((s) => numeric(s[key]))]))
  const rows = keys.map((key) => {
    const values = series.get(key)
    const d = describeSeries(values, sampleSize)
    /* 与其它 14 个键逐一算 |rho|，取最大的那个。null 成对剔除：
     * 「这条会话这个键没量到」不参与，也不当 0。 */
    let maxRho = null
    let maxRhoWith = null
    for (const other of keys) {
      if (other === key) continue
      const { xs, ys } = pairUp(values, series.get(other))
      const rho = spearman(xs, ys)
      if (rho === null) continue
      if (maxRho === null || Math.abs(rho) > Math.abs(maxRho)) {
        maxRho = rho
        maxRhoWith = other
      }
    }
    const row = {
      key,
      coverage: d.coverage,
      distinct: d.distinct,
      modeShare: d.modeShare,
      maxRho,
      maxAbsRho: maxRho === null ? null : Math.abs(maxRho),
      maxRhoWith,
      present: d.present,
      verdict: 'ok',
      why: '',
    }
    const c = classify(row)
    row.verdict = c.verdict
    row.why = c.why
    return row
  })
  return { sampleSize, rows }
}

/** 汇总：各 verdict 计数 + 「没有独立信息」的键（degenerate / collinear / low-coverage 的并集）。 */
function summarize(rows) {
  const counts = { ok: 0, collinear: 0, 'low-coverage': 0, degenerate: 0 }
  for (const row of rows) counts[row.verdict] += 1
  const redundant = rows.filter((row) => row.verdict !== 'ok').map((row) => row.key)
  return {
    counts,
    redundant,
    line: rows.length + ' 个键：ok ' + counts.ok + ' / collinear ' + counts.collinear +
      ' / low-coverage ' + counts['low-coverage'] + ' / degenerate ' + counts.degenerate,
  }
}

/** 表格排序：按 verdict 优先级分组，组内按 |rho| 降序（最像别人的排前面），再按键名。
 *  这样读者先看到最该处理的键，而不用自己在 15 行里找。 */
function orderRows(rows) {
  return rows.slice().sort((a, b) => (
    VERDICT_RANK[a.verdict] - VERDICT_RANK[b.verdict]
    || (b.maxAbsRho === null ? -1 : b.maxAbsRho) - (a.maxAbsRho === null ? -1 : a.maxAbsRho)
    || a.key.localeCompare(b.key)
  ))
}

/* ---------- 终端输出 ---------- */

function fmtPct(v) { return v.toFixed(1) + '%' }
function fmtRho(v) { return v === null ? 'n/a' : v.toFixed(4) }

function printTable(rows, meta) {
  const head = ['键', '覆盖', '取值', '众数', 'max|ρ|', '与之最相关', '判定']
  const body = rows.map((row) => [
    row.key,
    fmtPct(row.coverage),
    String(row.distinct),
    fmtPct(row.modeShare),
    fmtRho(row.maxRho),
    row.maxRhoWith === null ? 'n/a' : row.maxRhoWith,
    row.verdict,
  ])
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((r) => r[i].length)))
  const line = (cells) => '  ' + cells.map((c, i) => (i === 0 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join('  ')
  const rule = '  ' + widths.map((w) => '─'.repeat(w)).join('  ')
  console.log('')
  console.log(line(head))
  console.log(rule)
  for (const cells of body) console.log(line(cells))

  console.log('')
  console.log('  样本：' + meta.sampleSize + ' 个会话（root=' + meta.root + '，total=' + meta.total +
    '，scanned=' + meta.scanned + (meta.truncated ? '，truncated' : '') +
    (meta.partial ? '，partial=有会话没量完' : '') + '）')
  console.log('  判据：degenerate = 众数>' + DEGENERATE_MODE_SHARE + '% 或 取值<' + DEGENERATE_MIN_DISTINCT +
    '；low-coverage = 覆盖<' + LOW_COVERAGE + '%；collinear = |ρ|>' + COLLINEAR_MAX_RHO +
    '；优先级 degenerate > low-coverage > collinear > ok')
  console.log('')
  console.log('  ' + meta.summary.line)
  if (meta.summary.redundant.length > 0) {
    console.log('  没有独立信息的键（' + meta.summary.redundant.length + ' 个，' +
      'degenerate + collinear + low-coverage 的并集）：' + meta.summary.redundant.join('、'))
  } else {
    console.log('  没有独立信息的键：无（15 个键都通过）')
  }
  if (meta.sampleSize < SMALL_SAMPLE) {
    console.log('')
    console.log('  ⚠ 样本只有 ' + meta.sampleSize + ' 个（< ' + SMALL_SAMPLE + '）：秩相关在小样本上几乎必然接近 ±1，')
    console.log('    collinear 会成片误报（--limit 5 实测 12 个）。这些判定只当探针，不当结论；请用默认 ' + DEFAULT_LIMIT + ' 个样本。')
  }
  console.log('')
}

/* ---------- 真实数据：起假 ctx，拿 Host 的 /sessions ---------- */

/** 与 scripts/verify-history-real.mjs 同一套手法：假 ctx 只实现注册路由必需的三个口子。 */
async function fetchSessions(limit) {
  const mod = await import(pathToFileURL(join(REPO, 'index.js')).href)
  if (typeof mod.resetSessionsCache === 'function') mod.resetSessionsCache()

  const routes = []
  const ctx = {
    get: () => ({ requestRejection: () => undefined }),
    effect: (fn) => { fn() },
    webServer: { register: (def) => { routes.push(def); return () => {} } },
  }
  mod.apply(ctx)

  const path = '/git-tree/sessions?limit=' + limit
  const route = routes.find((r) => {
    if (r.path === '/git-tree/sessions') return true
    if (r.kind === 'prefix' && path.startsWith(r.path)) return true
    return false
  })
  if (!route) throw new Error('Host 没有注册 /git-tree/sessions 路由')

  const req = {
    method: 'GET', url: path, headers: {},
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
  const finished = new Promise((resolve) => res.on('finish', resolve))
  await route.handler(req, res)
  if (!res.writableEnded) res.end()
  await finished

  const text = Buffer.concat(chunks).toString('utf8')
  let body
  try {
    body = JSON.parse(text)
  } catch {
    throw new Error('GET ' + path + ' 返回的不是 JSON：' + text.slice(0, 200))
  }
  if (res.statusCode !== 200 || !body || !Array.isArray(body.sessions)) {
    throw new Error('GET ' + path + ' 失败：status=' + res.statusCode + ' body=' + JSON.stringify(body).slice(0, 200))
  }
  return {
    samples: body.sessions,
    root: body.root,
    total: body.total,
    scanned: body.scanned,
    partial: body.partial === true,
    truncated: body.truncated === true,
  }
}

/* ---------- self-test：内联 fixture，5 条断言 ---------- */

/** 用「键 -> 10 个值」的列式 fixture 造 10 条样本行。 */
function fixture(columns) {
  const size = Math.max(...Object.values(columns).map((col) => col.length))
  const rows = []
  for (let i = 0; i < size; i += 1) {
    const row = {}
    for (const [key, col] of Object.entries(columns)) row[key] = col[i] === undefined ? null : col[i]
    rows.push(row)
  }
  return rows
}

function rowOf(result, key) {
  return result.rows.find((row) => row.key === key)
}

/** 5 条断言，全部只看 analyze() 的输出 —— 不读磁盘、不连 Host。 */
function runSelfTest() {
  let pass = 0
  let fail = 0
  const check = (label, cond, detail) => {
    if (cond) pass += 1
    else fail += 1
    console.log('  ' + (cond ? 'PASS' : 'FAIL') + '  ' + label + (detail ? '  ' + detail : ''))
  }
  console.log('')
  console.log('  self-test：5 条断言（内联 fixture，不读磁盘、不连 Host）')

  /* ① 退化检出：10 个会话，某个键 6 个相同值（60%）→ degenerate。
   * 陪跑键取一个与它无关的排列，避免「陪跑键自己也共线」把用例搞糊。 */
  {
    const r = analyze(fixture({
      modeHeavy: [7, 7, 7, 7, 7, 7, 1, 2, 3, 4],
      filler: [1, 3, 5, 7, 9, 2, 4, 6, 8, 10],
    }), ['modeHeavy', 'filler'])
    const row = rowOf(r, 'modeHeavy')
    check('① 众数 60% → degenerate',
      row.verdict === 'degenerate' && row.modeShare === 60,
      'verdict=' + row.verdict + ' modeShare=' + row.modeShare.toFixed(1) + '% distinct=' + row.distinct)
  }

  /* ② 低覆盖检出：10 个会话，某个键只有 3 个非 null（30%）→ low-coverage。
   * 3 个值各不相同、众数 33.3%，所以它不会先命中 degenerate。 */
  {
    const r = analyze(fixture({
      sparse: [1, null, 2, null, 3, null, null, null, null, null],
      filler: [1, 3, 5, 7, 9, 2, 4, 6, 8, 10],
    }), ['sparse', 'filler'])
    const row = rowOf(r, 'sparse')
    check('② 覆盖率 30% → low-coverage',
      row.verdict === 'low-coverage' && Math.abs(row.coverage - 30) < 1e-9,
      'verdict=' + row.verdict + ' coverage=' + row.coverage.toFixed(1) + '% distinct=' + row.distinct +
      ' modeShare=' + row.modeShare.toFixed(1) + '%')
  }

  /* ③ 共线检出：两个键完全同序 → 都判 collinear（|rho|=1），但不是 degenerate
   *    （10 个值各不同、众数 10%）。 */
  {
    const seq = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100]
    const r = analyze(fixture({ twinA: seq, twinB: seq.slice() }), ['twinA', 'twinB'])
    const a = rowOf(r, 'twinA')
    const b = rowOf(r, 'twinB')
    /* 一条断言里同时扣「|rho|=1 ⇒ collinear」与「不是 degenerate」：
     * 只断前者的话，把 collinear 的实现改成「凡共线都先报 collinear」也能过 —— 那正好违反优先级。 */
    check('③ 两键完全同序 → 都 collinear（|rho|=1）且不是 degenerate',
      a.verdict === 'collinear' && b.verdict === 'collinear' &&
      Math.abs(Math.abs(a.maxRho) - 1) < 1e-9 && Math.abs(Math.abs(b.maxRho) - 1) < 1e-9 &&
      a.distinct === 10 && a.modeShare === 10,
      'A: verdict=' + a.verdict + ' rho=' + fmtRho(a.maxRho) + ' vs ' + a.maxRhoWith +
      ' distinct=' + a.distinct + ' modeShare=' + a.modeShare.toFixed(1) + '%' +
      '；B: verdict=' + b.verdict + ' rho=' + fmtRho(b.maxRho))
  }

  /* ④ 健康：一个键 10 个不同值、与陪跑键无相关 → ok。 */
  {
    const r = analyze(fixture({
      solo: [5, 9, 1, 7, 3, 10, 2, 8, 4, 6],
      ramp: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    }), ['solo', 'ramp'])
    const row = rowOf(r, 'solo')
    check('④ 10 个不同值、无相关 → ok',
      row.verdict === 'ok' && row.distinct === 10 && row.coverage === 100 && row.maxAbsRho <= COLLINEAR_MAX_RHO,
      'verdict=' + row.verdict + ' distinct=' + row.distinct + ' max|rho|=' + fmtRho(row.maxAbsRho))
  }

  /* ⑤ 优先级：既退化又共线的键必须报 degenerate，不是 collinear。 */
  {
    const both = [1, 1, 1, 1, 1, 1, 2, 2, 3, 4] // 众数 60%，4 种取值
    const r = analyze(fixture({ both: both, bothTwin: both.slice() }), ['both', 'bothTwin'])
    const row = rowOf(r, 'both')
    check('⑤ 既退化又共线 → degenerate（优先级高于 collinear）',
      row.verdict === 'degenerate' && Math.abs(Math.abs(row.maxRho) - 1) < 1e-9,
      'verdict=' + row.verdict + ' modeShare=' + row.modeShare.toFixed(1) + '% |rho|=' + fmtRho(row.maxAbsRho))
  }

  console.log('')
  console.log('  self-test：' + pass + '/' + (pass + fail) + ' 通过' + (fail === 0 ? '' : '（' + fail + ' 条失败）'))
  return fail === 0
}

/* ---------- CLI ---------- */

function usage() {
  console.log(`
15 个排序键的实测质量普查（覆盖 / 取值数 / 众数 / 最高相关 / 判定）

用法：
  node scripts/audit-sort-keys.mjs [选项]

选项：
  --limit <n>    样本数上限（默认 ${DEFAULT_LIMIT}，与 Host 的 SESSIONS_LIMIT 一致；上限 ${DEFAULT_LIMIT}）
  --json         输出 JSON（合法 JSON，不含表格）
  --self-test    用内联 fixture 跑 5 条断言（不读磁盘、不连 Host）
  --help         显示本说明

判据（改动等于改判据）：
  degenerate    众数占比 > ${DEGENERATE_MODE_SHARE}% 或 不同取值 < ${DEGENERATE_MIN_DISTINCT}
  low-coverage  非 null 覆盖率 < ${LOW_COVERAGE}%
  collinear     与其它键的最高 |rho| > ${COLLINEAR_MAX_RHO}
  ok            以上都不满足
  优先级：degenerate > low-coverage > collinear > ok

被普查的 ${SORT_KEYS.length} 个键：
  ${SORT_KEYS.join(' ')}

退出码：0 = 通过；1 = self-test 有断言失败；2 = 参数错误 / 没有可分析的样本（测不了）
`)
}

function parseArgs(argv) {
  const options = { limit: DEFAULT_LIMIT, json: false, selfTest: false, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json') { options.json = true; continue }
    if (arg === '--self-test') { options.selfTest = true; continue }
    if (arg === '--help' || arg === '-h') { options.help = true; continue }
    if (arg === '--limit') {
      const raw = argv[i + 1]
      const value = Number(raw)
      /* 严格校验：--limit 缺值 / 0 / 负数 / 小数 / 非数字一律 exit 2。
       * limit 直接决定样本数，静默回落到默认值会让「我明明传了 50」变成 200 个样本。 */
      if (raw === undefined || !Number.isInteger(value) || value <= 0) {
        return { error: '--limit 需要一个正整数（拿到 ' + JSON.stringify(raw) + '）' }
      }
      options.limit = Math.min(value, DEFAULT_LIMIT)
      i += 1
      continue
    }
    return { error: '未知参数：' + arg }
  }
  return { options }
}

/* ---------- 主流程 ---------- */

async function main() {
  const parsed = parseArgs(process.argv.slice(2))
  if (parsed.error) {
    console.error(parsed.error)
    console.error('用 --help 看用法。')
    process.exit(2)
  }
  const options = parsed.options
  if (options.help) {
    usage()
    process.exit(0)
  }
  if (options.selfTest) {
    process.exit(runSelfTest() ? 0 : 1)
  }

  const fetched = await fetchSessions(options.limit)
  if (fetched.samples.length === 0) {
    console.error('没有可分析的样本：/git-tree/sessions 返回 0 条（root=' + fetched.root + '）。这是「测不了」，不是通过。')
    process.exit(2)
  }
  const { sampleSize, rows } = analyze(fetched.samples, SORT_KEYS)
  const ordered = orderRows(rows)
  const summary = summarize(ordered)
  const meta = {
    sampleSize,
    root: fetched.root,
    total: fetched.total,
    scanned: fetched.scanned,
    partial: fetched.partial,
    truncated: fetched.truncated,
    summary,
  }

  if (options.json) {
    console.log(JSON.stringify({
      ok: true,
      generatedAt: new Date().toISOString(),
      sample: {
        sessions: sampleSize,
        root: fetched.root,
        total: fetched.total,
        scanned: fetched.scanned,
        partial: fetched.partial,
        truncated: fetched.truncated,
      },
      criteria: {
        degenerateModeShare: DEGENERATE_MODE_SHARE,
        degenerateMinDistinct: DEGENERATE_MIN_DISTINCT,
        lowCoverage: LOW_COVERAGE,
        collinearMaxRho: COLLINEAR_MAX_RHO,
        priority: VERDICT_ORDER,
      },
      keys: ordered,
      summary,
      warning: sampleSize < SMALL_SAMPLE
        ? '样本只有 ' + sampleSize + ' 个（< ' + SMALL_SAMPLE + '）：秩相关在小样本上几乎必然接近 ±1，collinear 会成片误报，只当探针'
        : null,
    }, null, 2))
    process.exit(0)
  }

  printTable(ordered, meta)
  process.exit(0)
}

try {
  await main()
} catch (error) {
  console.error('普查失败：' + (error instanceof Error ? error.message : String(error)))
  process.exit(2)
}
