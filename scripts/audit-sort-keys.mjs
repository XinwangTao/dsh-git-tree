#!/usr/bin/env node
/**
 * 15 个排序键的实测质量普查：哪些键真的有信息量，哪些只是同一根轴的不同说法。
 *
 * ## 为什么要有这个脚本
 *
 * 插件有 15 个排序键（见 index.js 的 SESSION_SORT_KEYS），但**从来没人系统回答过「哪些真的有用」**。
 * 一次 200 个真实会话的普查结论是相当严峻的：5 个键与别的键 |rho| > 0.8（同一条轴换个说法），
 * 2 个键众数占比 96%，1 个键只有 38% 的会话有值。那 2 个 96% 的键后来查明是
 * **两种完全不同的病**（见下），旧判据把它们一起报成了 degenerate。
 * 那些数字以前只存在于一次对话里 —— 没有脚本、没有断言，下次谁也不知道怎么复现。
 *
 * 这个脚本把那次普查变成可复跑的：起一个假 ctx 拿到 Host 的 /sessions 路由（与
 * scripts/verify-history-real.mjs 同一套 fixture 手法），对于 15 个键逐个算
 * 覆盖 / 取值数 / 众数占比 / 与其它 14 键的最高 |rho|，并按固定判据给出 verdict。
 *
 * ## 判据（「一个值占了绝大多数行」有两种病，处方相反，必须分开判）
 *
 * 「众数占比 > 50%」本身不是诊断：它同时覆盖下面两种病，而处方正好相反。
 *
 *   scale-collapse  刻度塌缩（**真缺陷，要改刻度**）：本来散在 (M, M+1] 区间里的许多
 *                   不同值被取整压进了 M。既然 (M, M+1] 里有东西，紧邻的 M+1 这一档
 *                   必然也有一大批 —— 那些原本就属于下一档的样本。v1.66 的 burn 就是
 *                   这样：count(M)=125、count(M+1)=51，比值 0.4080。
 *
 *   sparse          真实低频（**不是缺陷，什么都不用改**）：分布本身在 M 之后就断开了，
 *                   M+1 是真空。v1.69 的 compactions / pressure 就是这样：200 个会话里
 *                   192 个从没压缩过 / 压力为 0，count(M+1)=0、比值 0.0000。
 *
 * 判据（众数分支只在众数占比 > 50% 时进入；阈值来由见 SCALE_COLLAPSE_NEXT_RATIO）：
 *
 *   scale-collapse  modeShare > 50% 且 count(M+1)/count(M) >= 0.05
 *   sparse          modeShare > 50% 且 count(M+1)/count(M) <  0.05
 *   degenerate      不同取值 < 3 种（另一个病：取值太少，与分布形状无关）
 *   low-coverage    非 null 覆盖率 < 50%（一半以上的会话量不出这个键）
 *   collinear       与其它 14 键的最高 |rho| > 0.8
 *   ok              以上都不满足
 *
 * 优先级：degenerate（取值太少）> scale-collapse / sparse > low-coverage > collinear > ok。
 * 一个又退化又共线的键，最该说的是「退化」—— 把它报成 collinear 会让读者以为
 * 「反正还有别的键能替代它」，而真相是这个键的取值本身就塌了。
 * 取值太少排最前还有一个算术原因：distinct === 1 时众数占比必然 100%、M+1 必然 0，
 * 不先拦住就会把它判成 sparse（真实低频），而它其实是「只有一个取值」。
 *
 * 相关一律用 tie-aware Spearman（并列取平均秩再算 Pearson），null **成对剔除**，绝不当 0：
 * 没量到的样本不是「0 次调用 / 0 条记录」，把它当 0 会把覆盖率缺口伪装成真实的极值。
 *
 * **众数不在整数刻度上时（例如 1.5），M+1 这条判据标 n/a**：M+1 只有在整数网格上才是
 * 一个分档边界；对连续量拿「众数加 1」去问「下一档有没有人」，问的并不是刻度问题，
 * 答的也不是。这时不猜 sparse 也不猜 scale-collapse，退回低覆盖 / 共线 / ok 判据，
 * 并在 why 里注明 n/a。代价是：以 0.1、10 这类非 1 步长取整的塌缩测不出来
 * （理由见 adjacency() 的注释）—— 宁可漏报也不误报，因为 sparse 是 pass 类，
 * 误报 scale-collapse 却会让人去改一个本来没问题的刻度。
 *
 * ## 用法
 *   node scripts/audit-sort-keys.mjs              终端表格（默认 200 个样本）
 *   node scripts/audit-sort-keys.mjs --limit 50   只看前 50 个
 *   node scripts/audit-sort-keys.mjs --json       机器可读（合法 JSON，不含表格）
 *   node scripts/audit-sort-keys.mjs --self-test  用内联 fixture 跑 8 条断言（不读磁盘、不连 Host）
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

const DEGENERATE_MODE_SHARE = 50   // 众数占比 > 50% 只是「要细看」的入口，不再直接等于退化
const DEGENERATE_MIN_DISTINCT = 3  // 不同取值 < 3 种才是真正的退化（与分布形状无关）

/* 刻度塌缩 vs 真实低频的分界：看众数 M 的紧邻档 M+1 还有没有人。
 *
 * 阈值 0.05 是从真实数据定出来的，不是拍脑袋 —— 两边各留 8 倍以上余量：
 *   刻度塌缩  burn（v1.66，取整到整数）  count(M+1)/count(M) = 51/125 = 0.4080
 *   真实低频  compactions（v1.69）        count(M+1)/count(M) =  0/192 = 0.0000
 *   真实低频  pressure（v1.69）           count(M+1)/count(M) =  0/192 = 0.0000
 * 0.4080 与 0.0000 之间空了两个数量级，0.05 落在中间：离低频繁例还有无穷倍余量，
 * 离塌缩范例也有 8 倍余量。真出现 0.01~0.05 这类骑墙样本，说明这个键的刻度值得
 * 单独看一眼，但那已经不是「取整压平」这个机制了。 */
const SCALE_COLLAPSE_NEXT_RATIO = 0.05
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

/** 表格展示顺序：越小越先显示。真缺陷排在前面，sparse 是 pass 类所以靠近 ok。 */
const VERDICT_RANK = {
  'scale-collapse': 0, degenerate: 1, collinear: 2, 'low-coverage': 3, sparse: 4, ok: 5,
}
/** 判定优先级（classify() 的实际检查顺序，也是 JSON 里 criteria.priority 的值）。 */
const VERDICT_ORDER = ['degenerate', 'scale-collapse', 'sparse', 'low-coverage', 'collinear', 'ok']
/** 算「这个键没有独立信息」的判定集合：sparse 不在里面 —— 真实低频是健康分布。 */
const REDUNDANT_VERDICTS = new Set(['scale-collapse', 'degenerate', 'collinear', 'low-coverage'])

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
    modeCount,
    counts,
  }
}

/**
 * 「众数旁边那一档还有没有人」—— 区分刻度塌缩与真实低频的唯一证据。
 *
 * 只看 M+1 的计数，不看「下一个被观测到的值」。这两者的区别是关键：
 * 把 M+1 换成「比 M 大的最小值」会错得离谱 —— 例如 {0×8, 5, 6} 这个真实低频样本，
 * 下一个被观测到的值是 5，比值 1/8 = 0.125 > 0.05，就会把一个干干净净的
 * 「大家真的都是 0」误报成刻度塌缩。要问的是「整数网格上 M 的紧邻档空不空」，
 * 不是「下一个非空档有多远」。
 *
 * 因此 M+1 只在 M 是整数时才有意义（M 落在整数网格上，M+1 就是它的下一档）；
 * M 是 1.5 这类小数时，网格本身可能是 0.1 或 0.01，M+1 根本不是分档边界，
 * 只好标 n/a、不下这个结论（见文件头「n/a」那段和它承认的漏报代价）。
 *
 * 防御：modeCount 不可能是 0（M 就是众数），真为 0 时返回 null 而不是 Infinity / NaN，
 * 让上层退回普通判据，别让一个不可能发生的事故变成一个伪造的判定。
 */
function adjacency(mode, modeCount, counts) {
  const blank = { modeValue: mode, nextValue: null, nextValueCount: null, nextRatio: null }
  if (mode === null || !Number.isFinite(mode) || !Number.isInteger(mode)) return blank
  if (modeCount <= 0) return blank
  const nextValue = mode + 1
  const nextValueCount = counts.get(nextValue) || 0
  return { modeValue: mode, nextValue, nextValueCount, nextRatio: nextValueCount / modeCount }
}

/**
 * 对一个键下判定。顺序就是优先级：
 *   degenerate（取值太少）> scale-collapse / sparse > low-coverage > collinear > ok。
 * 返回 { verdict, why }，why 是一句话说明命中了哪条判据（表格和 JSON 都带它，
 * 免得读者只看 verdict 却不知道怎么复现这个结论）。
 */
function classify(row) {
  /* 取值太少必须第一个判：distinct === 1 时众数占比必然 100%、count(M+1) 必然 0，
   * 先进众数分支就会把它误判成 sparse。它和分布形状无关，是另一类病。 */
  if (row.distinct < DEGENERATE_MIN_DISTINCT) {
    return { verdict: 'degenerate', why: '不同取值 ' + row.distinct + ' 种 < ' + DEGENERATE_MIN_DISTINCT }
  }
  /* 众数分支：同样的症状拆成两种病。M+1 那一档还有人 = 塌缩（真缺陷）；
   * 那一档是真空 = 真实低频（不用改）。阈值来由见 SCALE_COLLAPSE_NEXT_RATIO。 */
  if (row.modeShare > DEGENERATE_MODE_SHARE && row.nextRatio !== null) {
    const head = '众数占比 ' + row.modeShare.toFixed(1) + '% > ' + DEGENERATE_MODE_SHARE +
      '%，M+1（' + row.nextValue + '）计数 ' + row.nextValueCount + '，比值 ' + row.nextRatio.toFixed(4)
    if (row.nextRatio >= SCALE_COLLAPSE_NEXT_RATIO) {
      return {
        verdict: 'scale-collapse',
        why: head + ' >= ' + SCALE_COLLAPSE_NEXT_RATIO + '：相邻档还有一批样本，取值是被刻度取整压平的，要改刻度',
      }
    }
    return {
      verdict: 'sparse',
      why: head + ' < ' + SCALE_COLLAPSE_NEXT_RATIO + '：众数之后是真空，真实低频，不是刻度问题',
    }
  }
  /* 众数是小数：M+1 不是这个刻度上的分档边界，这条判据测不了。
   * 不猜（猜 sparse 会把塌缩放过、猜 collapse 会让人去改没问题的刻度），
   * 退回普通判据，并把「测不了」写进 why 免得读者以为它被判过。 */
  const noAdjacency = row.modeShare > DEGENERATE_MODE_SHARE && row.nextRatio === null
    ? '；众数占比 ' + row.modeShare.toFixed(1) + '% 但众数 ' + fmtVal(row.modeValue) +
      ' 不在整数刻度上，M+1 判据 n/a（不判 sparse / scale-collapse）'
    : ''
  if (row.coverage < LOW_COVERAGE) {
    return {
      verdict: 'low-coverage',
      why: '覆盖率 ' + row.coverage.toFixed(1) + '% < ' + LOW_COVERAGE + '%' + noAdjacency,
    }
  }
  if (row.maxAbsRho !== null && row.maxAbsRho > COLLINEAR_MAX_RHO) {
    return {
      verdict: 'collinear',
      why: '|rho| ' + Math.abs(row.maxRho).toFixed(4) + ' > ' + COLLINEAR_MAX_RHO + '（与 ' + row.maxRhoWith + '）' + noAdjacency,
    }
  }
  return { verdict: 'ok', why: noAdjacency.replace(/^；/, '') }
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
    const adj = adjacency(d.mode, d.modeCount, d.counts)
    const row = {
      key,
      coverage: d.coverage,
      distinct: d.distinct,
      modeShare: d.modeShare,
      modeValue: adj.modeValue,
      nextValue: adj.nextValue,
      nextValueCount: adj.nextValueCount,
      nextRatio: adj.nextRatio,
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

/** 汇总：各 verdict 计数 + 「没有独立信息」的键（scale-collapse / degenerate / collinear / low-coverage 的并集）。
 *  sparse **不算**没有独立信息：真实低频是健康的分布，把它列进去会让人去改一个没问题的键。 */
function summarize(rows) {
  const counts = {
    ok: 0, collinear: 0, sparse: 0, 'scale-collapse': 0, degenerate: 0, 'low-coverage': 0,
  }
  for (const row of rows) counts[row.verdict] += 1
  const redundant = rows.filter((row) => REDUNDANT_VERDICTS.has(row.verdict)).map((row) => row.key)
  const sparse = rows.filter((row) => row.verdict === 'sparse').map((row) => row.key)
  return {
    counts,
    redundant,
    sparse,
    line: rows.length + ' 个键：ok ' + counts.ok + ' / collinear ' + counts.collinear +
      ' / sparse ' + counts.sparse + ' / scale-collapse ' + counts['scale-collapse'] +
      ' / degenerate ' + counts.degenerate + ' / low-coverage ' + counts['low-coverage'],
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
/** 众数值：时间戳这类大数用科学计数，别把一列撑歪。 */
function fmtVal(v) {
  if (v === null || v === undefined) return 'n/a'
  if (Math.abs(v) >= 1e6) return v.toExponential(3)
  return String(v)
}
function fmtRatio(v) { return v === null ? 'n/a' : v.toFixed(4) }

function printTable(rows, meta) {
  const head = ['键', '覆盖', '取值', '众数', '众数值', 'M+1', 'M+1/M', 'max|ρ|', '与之最相关', '判定']
  const body = rows.map((row) => [
    row.key,
    fmtPct(row.coverage),
    String(row.distinct),
    fmtPct(row.modeShare),
    fmtVal(row.modeValue),
    row.nextValueCount === null ? 'n/a' : String(row.nextValueCount),
    fmtRatio(row.nextRatio),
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
  console.log('  判据：degenerate = 取值<' + DEGENERATE_MIN_DISTINCT +
    '；众数>' + DEGENERATE_MODE_SHARE + '% 时按 count(M+1)/count(M) 分档：>= ' + SCALE_COLLAPSE_NEXT_RATIO +
    ' = scale-collapse（刻度塌缩，要改刻度）、< ' + SCALE_COLLAPSE_NEXT_RATIO + ' = sparse（真实低频，不用改）' +
    '；low-coverage = 覆盖<' + LOW_COVERAGE + '%；collinear = |ρ|>' + COLLINEAR_MAX_RHO)
  console.log('  优先级：degenerate > scale-collapse/sparse > low-coverage > collinear > ok' +
    '；众数不在整数刻度上时 M+1 判据 n/a（不判 sparse / scale-collapse）')
  console.log('')
  console.log('  ' + meta.summary.line)
  if (meta.summary.sparse.length > 0) {
    console.log('  真实低频（sparse，不是刻度问题，什么都不用改）：' + meta.summary.sparse.join('、'))
  }
  if (meta.summary.redundant.length > 0) {
    console.log('  没有独立信息的键（' + meta.summary.redundant.length + ' 个，' +
      'scale-collapse + degenerate + collinear + low-coverage 的并集）：' + meta.summary.redundant.join('、'))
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

/* ---------- self-test：内联 fixture，8 条断言 ---------- */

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

/** 8 条断言，全部只看 analyze() / summarize() 的输出 —— 不读磁盘、不连 Host。 */
function runSelfTest() {
  let pass = 0
  let fail = 0
  const check = (label, cond, detail) => {
    if (cond) pass += 1
    else fail += 1
    console.log('  ' + (cond ? 'PASS' : 'FAIL') + '  ' + label + (detail ? '  ' + detail : ''))
  }
  console.log('')
  console.log('  self-test：8 条断言（内联 fixture，不读磁盘、不连 Host）')

  /* ① 刻度塌缩检出：10 个值里 6 个是 1、3 个是 2（比值 3/6 = 0.5 >= 0.05）→ scale-collapse。
   *    陪跑键取完全同序，顺带验证 scale-collapse 压过 collinear（|rho| 会是 1）。
   *    写 6 个 1 而不是 5 个：5/10 = 50%，判据是「> 50%」，50% 根本不进这个分支。 */
  {
    const collapsed = [1, 1, 1, 1, 1, 1, 2, 2, 2, 5]
    const r = analyze(fixture({ collapsed, twin: collapsed.slice() }), ['collapsed', 'twin'])
    const row = rowOf(r, 'collapsed')
    check('① 众数 60%、M+1 比值 0.5 → scale-collapse（不报 collinear）',
      row.verdict === 'scale-collapse' && row.nextValueCount === 3 &&
      Math.abs(row.nextRatio - 0.5) < 1e-12 && Math.abs(Math.abs(row.maxRho) - 1) < 1e-9,
      'verdict=' + row.verdict + ' modeValue=' + row.modeValue + ' M+1=' + row.nextValueCount +
      ' ratio=' + fmtRatio(row.nextRatio) + ' |rho|=' + fmtRho(row.maxAbsRho))
  }

  /* ② 真实低频检出：10 个值里 8 个是 0，其余是 5 / 6 → M+1（1）是真空 → sparse。
   *    这条同时钉死「sparse 不报警」：它不能出现在 summarize().redundant 里。 */
  {
    const r = analyze(fixture({
      rare: [0, 0, 0, 0, 0, 0, 0, 0, 5, 6],
      filler: [1, 3, 5, 7, 9, 2, 4, 6, 8, 10],
    }), ['rare', 'filler'])
    const row = rowOf(r, 'rare')
    const summary = summarize(r.rows)
    check('② 众数 80%、M+1 计数 0 → sparse，且不算「没有独立信息」',
      row.verdict === 'sparse' && row.nextValueCount === 0 && row.nextRatio === 0 &&
      !summary.redundant.includes('rare') && summary.counts.sparse === 1,
      'verdict=' + row.verdict + ' M+1=' + row.nextValueCount + ' ratio=' + fmtRatio(row.nextRatio) +
      ' redundant=' + JSON.stringify(summary.redundant))
  }

  /* ③ 小数众数：众数 1.5 → M+1 不是整数网格上的分档边界 → 判据标 n/a，
   *    既不猜 sparse 也不猜 scale-collapse（自测只断言「没被这条判据定过罪」）。 */
  {
    const r = analyze(fixture({
      decimal: [1.5, 1.5, 1.5, 1.5, 1.5, 1.5, 2.7, 3.9, 4.1, 5.3],
      filler: [1, 3, 5, 7, 9, 2, 4, 6, 8, 10],
    }), ['decimal', 'filler'])
    const row = rowOf(r, 'decimal')
    check('③ 众数 1.5（小数）→ M+1 判据 n/a，不误判成 sparse / scale-collapse',
      row.modeValue === 1.5 && row.nextValueCount === null && row.nextRatio === null &&
      row.verdict !== 'sparse' && row.verdict !== 'scale-collapse',
      'verdict=' + row.verdict + ' modeValue=' + row.modeValue + ' ratio=' + fmtRatio(row.nextRatio) +
      ' why=' + (row.why || '(空)'))
  }

  /* ④ 取值太少 = degenerate（保留原义），并且必须压过众数分支：
   *    这个 fixture 的 M+1 比值 4/6 = 0.667，光看众数分支会判成 scale-collapse。 */
  {
    const r = analyze(fixture({
      twoOnly: [1, 1, 1, 1, 1, 1, 2, 2, 2, 2],
      filler: [1, 3, 5, 7, 9, 2, 4, 6, 8, 10],
    }), ['twoOnly', 'filler'])
    const row = rowOf(r, 'twoOnly')
    check('④ 只有 2 种取值 → degenerate（优先于众数分支）',
      row.verdict === 'degenerate' && row.distinct === 2 &&
      Math.abs(row.modeShare - 60) < 1e-9 && row.nextRatio > SCALE_COLLAPSE_NEXT_RATIO,
      'verdict=' + row.verdict + ' distinct=' + row.distinct +
      ' modeShare=' + row.modeShare.toFixed(1) + '% ratio=' + fmtRatio(row.nextRatio))
  }

  /* ⑤ 低覆盖检出：10 个会话，某个键只有 3 个非 null（30%）→ low-coverage。
   * 3 个值各不相同、众数 33.3%，所以它不会先命中众数分支或 degenerate。 */
  {
    const r = analyze(fixture({
      thin: [1, null, 2, null, 3, null, null, null, null, null],
      filler: [1, 3, 5, 7, 9, 2, 4, 6, 8, 10],
    }), ['thin', 'filler'])
    const row = rowOf(r, 'thin')
    check('⑤ 覆盖率 30% → low-coverage',
      row.verdict === 'low-coverage' && Math.abs(row.coverage - 30) < 1e-9,
      'verdict=' + row.verdict + ' coverage=' + row.coverage.toFixed(1) + '% distinct=' + row.distinct +
      ' modeShare=' + row.modeShare.toFixed(1) + '%')
  }

  /* ⑥ 共线检出：两个键完全同序 → 都判 collinear（|rho|=1），但不是 degenerate
   *    （10 个值各不同、众数 10%）。 */
  {
    const seq = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100]
    const r = analyze(fixture({ twinA: seq, twinB: seq.slice() }), ['twinA', 'twinB'])
    const a = rowOf(r, 'twinA')
    const b = rowOf(r, 'twinB')
    /* 一条断言里同时扣「|rho|=1 ⇒ collinear」与「不是 degenerate」：
     * 只断前者的话，把 collinear 的实现改成「凡共线都先报 collinear」也能过 —— 那正好违反优先级。 */
    check('⑥ 两键完全同序 → 都 collinear（|rho|=1）且不是 degenerate',
      a.verdict === 'collinear' && b.verdict === 'collinear' &&
      Math.abs(Math.abs(a.maxRho) - 1) < 1e-9 && Math.abs(Math.abs(b.maxRho) - 1) < 1e-9 &&
      a.distinct === 10 && a.modeShare === 10,
      'A: verdict=' + a.verdict + ' rho=' + fmtRho(a.maxRho) + ' vs ' + a.maxRhoWith +
      ' distinct=' + a.distinct + ' modeShare=' + a.modeShare.toFixed(1) + '%' +
      '；B: verdict=' + b.verdict + ' rho=' + fmtRho(b.maxRho))
  }

  /* ⑦ 健康：一个键 10 个不同值、与陪跑键无相关 → ok。 */
  {
    const r = analyze(fixture({
      solo: [5, 9, 1, 7, 3, 10, 2, 8, 4, 6],
      ramp: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    }), ['solo', 'ramp'])
    const row = rowOf(r, 'solo')
    check('⑦ 10 个不同值、无相关 → ok',
      row.verdict === 'ok' && row.distinct === 10 && row.coverage === 100 && row.maxAbsRho <= COLLINEAR_MAX_RHO,
      'verdict=' + row.verdict + ' distinct=' + row.distinct + ' max|rho|=' + fmtRho(row.maxAbsRho))
  }

  /* ⑧ 优先级：既退化又共线的键必须报 degenerate，不是 collinear。
   *    用 2 种取值（5 / 5）钉住 distinct<3 这一条，而不是靠众数分支。 */
  {
    const both = [1, 1, 1, 1, 1, 2, 2, 2, 2, 2] // 2 种取值，众数恰好 50%
    const r = analyze(fixture({ both, bothTwin: both.slice() }), ['both', 'bothTwin'])
    const row = rowOf(r, 'both')
    check('⑧ 既退化又共线 → degenerate（优先级高于 collinear）',
      row.verdict === 'degenerate' && row.distinct === 2 && Math.abs(Math.abs(row.maxRho) - 1) < 1e-9,
      'verdict=' + row.verdict + ' distinct=' + row.distinct +
      ' modeShare=' + row.modeShare.toFixed(1) + '% |rho|=' + fmtRho(row.maxAbsRho))
  }

  console.log('')
  console.log('  self-test：' + pass + '/' + (pass + fail) + ' 通过' + (fail === 0 ? '' : '（' + fail + ' 条失败）'))
  return fail === 0
}

/* ---------- CLI ---------- */

function usage() {
  console.log(`
15 个排序键的实测质量普查（覆盖 / 取值数 / 众数 / M+1 比值 / 最高相关 / 判定）

用法：
  node scripts/audit-sort-keys.mjs [选项]

选项：
  --limit <n>    样本数上限（默认 ${DEFAULT_LIMIT}，与 Host 的 SESSIONS_LIMIT 一致；上限 ${DEFAULT_LIMIT}）
  --json         输出 JSON（合法 JSON，不含表格）
  --self-test    用内联 fixture 跑 8 条断言（不读磁盘、不连 Host）
  --help         显示本说明

判据（改动等于改判据）：
  degenerate      不同取值 < ${DEGENERATE_MIN_DISTINCT}
  scale-collapse  众数占比 > ${DEGENERATE_MODE_SHARE}% 且 count(M+1)/count(M) >= ${SCALE_COLLAPSE_NEXT_RATIO}
                  —— 刻度塌缩：相邻档还有一批样本，取值是被取整压平的，要改刻度
  sparse          众数占比 > ${DEGENERATE_MODE_SHARE}% 且 count(M+1)/count(M) <  ${SCALE_COLLAPSE_NEXT_RATIO}
                  —— 真实低频：众数之后是真空，分布本身如此，什么都不用改
  low-coverage    非 null 覆盖率 < ${LOW_COVERAGE}%
  collinear       与其它键的最高 |rho| > ${COLLINEAR_MAX_RHO}
  ok              以上都不满足
  优先级：degenerate > scale-collapse / sparse > low-coverage > collinear > ok
  众数不在整数刻度上（如 1.5）时 M+1 判据标 n/a，既不判 sparse 也不判 scale-collapse。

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
        scaleCollapseNextRatio: SCALE_COLLAPSE_NEXT_RATIO,
        adjacencyRule: 'count(M+1)/count(M)；M 必须是整数，否则 nextValueCount / nextRatio 为 null（n/a）',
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
