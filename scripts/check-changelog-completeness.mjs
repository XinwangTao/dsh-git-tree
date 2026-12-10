#!/usr/bin/env node
/**
 * CHANGELOG 完整性闸门
 *
 * ## 为什么需要
 *
 * 2026-12-10 实测发现：`5581218 test: 用真实会话文件端到端验证 /git-tree/history`
 * 落在 `v1.3.0..v1.4.0` 区间里，但 CHANGELOG 的 1.3.0 与 1.4.0 两节都没提到它。
 * 它不只是一个测试脚本 —— 背后是「合成夹具全绿、真机全坏」那条教训，
 * 而那正是这个版本最有价值的经验。
 *
 * ## 设计取舍：为什么不是「逐提交必须匹配」
 *
 * 第一版我写的是「每笔提交的短 hash 或英文标识符必须在 CHANGELOG 里出现」。
 * 实测 **17 条假红** —— 因为这个仓库的提交信息是中文，CHANGELOG 是散文：
 *   `feat(host+client): 被压缩修剪掉的历史可以从磁盘按页拿回来`
 * 抽不出任何能匹配的英文标识符，而 CHANGELOG 1.3.0 明明把它写清楚了。
 *
 * 假红会教人忽略闸门（AGENTS.md 里写过这条教训），所以判据分两层：
 *
 *   **FAIL 层（可靠、不假红）**——这些是机器能确定判断的：
 *     F1 每个 git tag 在 CHANGELOG 里都有对应的 `## [x.y.z]` 条目
 *     F2 每个版本条目都有必需的二级小节（Added / Changed / Verified）
 *     F3 CHANGELOG 顶部版本 == package.json 版本 == 最新 tag（三者一致）
 *     F4 版本条目按版本号降序排列（新的在上）
 *
 *   **WARN 层（尽力、不阻断）**——逐提交关键词匹配：
 *     短 hash、反引号标识符、中文短语、英文标识符。
 *     未命中的列出来**供人工确认**，但不判失败 —— 因为它们完全可能是
 *     被 CHANGELOG 用同义表述覆盖了。
 *
 * 输出里明确写「WARN 不等于已记载，也不等于漏记」。诚实比自动化重要。
 *
 * ## 退出码（与本仓库其他闸门一致）
 *   0 = FAIL 层全过
 *   1 = FAIL 层有失败
 *   2 = 环境问题（缺 git / 不在仓库里 / 没有 tag）
 *
 * 用法：node scripts/check-changelog-completeness.mjs [--json] [--strict]
 *       --strict 会把 WARN 也升级为失败（只在你想逐条核对时用）
 */

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'

function git(args) {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (e) {
    console.error(`[ENV] git ${args.join(' ')} 失败：${(e.stderr || e.message || '').toString().trim()}`)
    process.exit(2)
  }
}
const gitLines = (args) => git(args).split(/\r?\n/).filter(Boolean)

const args = process.argv.slice(2)
const asJson = args.includes('--json')
const strict = args.includes('--strict')

/* ---------- 输入 ---------- */
const tags = gitLines(['tag', '-l', '--sort=creatordate'])
if (tags.length === 0) {
  console.error('[ENV] 仓库里没有任何 tag，无法按版本切分')
  process.exit(2)
}

const CL = 'CHANGELOG.md'
if (!fs.existsSync(CL)) {
  console.error(`[ENV] 找不到 ${CL}`)
  process.exit(2)
}
const changelog = fs.readFileSync(CL, 'utf8')

let pkg = null
try { pkg = JSON.parse(fs.readFileSync('package.json', 'utf8')) } catch { /* 下面会判 */ }

/** 把 CHANGELOG 按 `## [x.y.z]` 切成 { version: {body, order} } */
function splitVersions(text) {
  const out = new Map()
  const re = /^## \[([0-9]+\.[0-9]+\.[0-9]+)\][^\n]*$/gm
  const hits = [...text.matchAll(re)]
  for (let i = 0; i < hits.length; i++) {
    const v = hits[i][1]
    const start = hits[i].index + hits[i][0].length
    const end = i + 1 < hits.length ? hits[i + 1].index : text.length
    out.set(v, { body: text.slice(start, end), order: i })
  }
  return out
}

const versions = splitVersions(changelog)
const fails = []
const warns = []

/* ---------- F1：每个 tag 都要有条目 ---------- */
const tagVersions = tags.map((t) => t.replace(/^v/, ''))
for (const v of tagVersions) {
  if (!versions.has(v)) fails.push({ id: 'F1', detail: `tag v${v} 在 CHANGELOG 里没有 ` + '`## [' + v + ']` 条目' })
}

/* ---------- F2：条目要有必需小节 ---------- */
/**
 * `### Verified` 是 **v1.2.0 才引入的约定**：在此之前用 `### Fixed` / `### Security`
 * 表达「改了什么、怎么验的」。所以对 v1.1.x 及更早只要求 Added/Changed。
 *
 * 为什么不为凑格式给 v1.1.0 补一个 Verified 小节：
 * 那等于凭空编造一次没发生过的验证记录。校验器该反映历史，不该逼人改历史。
 * 这个边界写在代码里、可追溯，比默默放宽容忍度更诚实。
 */
const VERIFIED_SINCE = '1.2.0'
const REQUIRED_SECTIONS = ['### Added', '### Changed']

function cmpVersion(a, b) {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i]
  }
  return 0
}

for (const v of tagVersions) {
  const e = versions.get(v)
  if (!e) continue
  const need = [...REQUIRED_SECTIONS]
  if (cmpVersion(v, VERIFIED_SINCE) >= 0) need.push('### Verified')
  const lacking = need.filter((s) => !e.body.includes(s))
  if (lacking.length) fails.push({ id: 'F2', detail: `v${v} 缺小节：${lacking.join(' / ')}` })
  // 空壳条目也算缺失（有标题但正文太短）
  const bodyLen = e.body.replace(/\s/g, '').length
  if (bodyLen < 200) fails.push({ id: 'F2', detail: `v${v} 正文只有 ${bodyLen} 字，疑似空壳条目` })
}

/* ---------- F3：顶部版本 == package.json == 最新 tag ---------- */
const topVersion = [...changelog.matchAll(/^## \[([0-9]+\.[0-9]+\.[0-9]+)\]/gm)].map((m) => m[1])[0]
const latestTag = tags[tags.length - 1].replace(/^v/, '')
const pkgVersion = pkg?.version

if (topVersion !== latestTag) {
  fails.push({ id: 'F3', detail: `CHANGELOG 顶部是 ${topVersion}，最新 tag 是 v${latestTag}` })
}
if (pkgVersion && pkgVersion !== latestTag) {
  fails.push({ id: 'F3', detail: `package.json 是 ${pkgVersion}，最新 tag 是 v${latestTag}` })
}

/* ---------- F4：版本降序 ---------- */
{
  const nums = [...versions.keys()].map((v) => v.split('.').map(Number))
  let bad = null
  for (let i = 1; i < nums.length; i++) {
    const [a1, b1, c1] = nums[i - 1]
    const [a2, b2, c2] = nums[i]
    const desc = a1 > a2 || (a1 === a2 && b1 > b2) || (a1 === a2 && b1 === b2 && c1 > c2)
    if (!desc) { bad = `${nums[i - 1].join('.')} 排在 ${nums[i].join('.')} 之前（应为降序）`; break }
  }
  if (bad) fails.push({ id: 'F4', detail: bad })
}

/* ---------- WARN 层：逐提交关键词（尽力而为，不判失败） ----------
 * 另读 docs/CHANGELOG-AUDIT-BASELINE.json：人工已核对过的条目不再重复报警。
 * 理由见那份文件的 $comment —— 同一个 12 条报警重复出现几次，人就会习惯性忽略。
 * 基线只压「重复噪音」，不压「新增」：不在基线里的未匹配项照样列出来。
 */
const BASELINE_PATH = 'docs/CHANGELOG-AUDIT-BASELINE.json'
let baselined = new Map()
try {
  const j = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'))
  for (const e of j.entries || []) baselined.set(e.hash, e)
} catch { /* 没有基线文件就全量报警，不静默跳过 */ }

const EXEMPT_PREFIXES = ['chore:', 'style:', 'ci:', 'build:', 'release:']

function candidates(subject) {
  const s = subject.replace(/^[a-z]+(\([^)]*\))?:\s*/i, '')
  const out = new Set()
  // 反引号标识符
  for (const m of s.matchAll(/`([^`]+)`/g)) if (m[1].length >= 5) out.add(m[1])
  // 英文标识符（含路径/驼峰/冒号名）
  for (const m of s.matchAll(/[A-Za-z][A-Za-z0-9_.\-/:-]{4,}/g)) out.add(m[0])
  // 中文长片段：取 4–10 字的连续中文串，避免碎片太短造成偶然命中
  for (const m of s.matchAll(/[\u4e00-\u9fa5]{4,10}/g)) out.add(m[0])
  return [...out]
}

function howMentioned(commit, body) {
  if (body.includes(commit.hash.slice(0, 7))) return `短 hash ${commit.hash.slice(0, 7)}`
  const cs = candidates(commit.subject)
  const hit = cs.filter((c) => body.includes(c))
  // 中文片段要求命中 ≥2 个不同片段，英文标识符要求 ≥1 个（标识符本身精度高）
  const cjk = hit.filter((h) => /[\u4e00-\u9fa5]/.test(h))
  const latin = hit.filter((h) => !/[\u4e00-\u9fa5]/.test(h))
  if (latin.length >= 1) return `标识符 ${latin.slice(0, 3).join(', ')}`
  if (cjk.length >= 2) return `中文片段 ${cjk.slice(0, 3).join(' / ')}`
  return null
}

const perVersion = []
const staleBaseline = []
for (let i = 1; i < tags.length; i++) {
  const prev = tags[i - 1]
  const cur = tags[i]
  const ver = cur.replace(/^v/, '')
  const commits = gitLines(['log', '--format=%h%x00%s', `${prev}..${cur}`]).map((l) => {
    const [hash, subject] = l.split('\x00')
    return { hash, subject }
  })
  const body = versions.get(ver)?.body ?? ''
  const rows = commits.map((c) => {
    if (EXEMPT_PREFIXES.some((p) => c.subject.toLowerCase().startsWith(p))) {
      return { ...c, status: 'exempt' }
    }
    const how = howMentioned(c, body)
    if (how) {
      // 曾被人工核过、现在能被匹配器命中了 ⇒ 基线该缩小
      const b = baselined.get(c.hash)
      return { ...c, status: 'matched', how, staleBaseline: b ? b.verdict : null }
    }
    const b = baselined.get(c.hash)
    if (b) return { ...c, status: 'audited', verdict: b.verdict, note: b.note }
    return { ...c, status: 'unmatched' }
  })
  for (const r of rows) {
    if (r.status === 'unmatched') warns.push({ version: ver, hash: r.hash, subject: r.subject })
    if (r.staleBaseline) staleBaseline.push({ version: ver, hash: r.hash, verdict: r.staleBaseline })
  }
  perVersion.push({ version: ver, prev, cur, rows })
}

/* ---------- 输出 ---------- */
const failed = fails.length > 0 || (strict && warns.length > 0)

if (asJson) {
  console.log(JSON.stringify({ topVersion, latestTag, pkgVersion, fails, warns, perVersion, strict, failed }, null, 2))
} else {
  console.log('══════════════════════════════════════════════════════════════════')
  console.log('  CHANGELOG 完整性')
  console.log('══════════════════════════════════════════════════════════════════')
  console.log(`  package.json : ${pkgVersion ?? '(读不到)'}`)
  console.log(`  最新 tag     : v${latestTag}`)
  console.log(`  CHANGELOG 顶 : ${topVersion}`)
  console.log(`  tag 总数     : ${tags.length}`)
  console.log('')

  console.log('  ── FAIL 层（可靠判据）───────────────────────────────────')
  if (fails.length === 0) {
    console.log('  ✅ F1 每个 tag 都有版本条目')
    console.log('  ✅ F2 每个条目都有 Added / Changed / Verified 且非空壳')
    console.log('  ✅ F3 顶部版本 == package.json == 最新 tag')
    console.log('  ✅ F4 版本降序排列')
  } else {
    for (const f of fails) console.log(`  ❌ [${f.id}] ${f.detail}`)
  }
  console.log('')

  console.log('  ── WARN 层（逐提交关键词，仅提示）──────────────────────')
  for (const p of perVersion) {
    const m = p.rows.filter((r) => r.status === 'matched').length
    const e = p.rows.filter((r) => r.status === 'exempt').length
    const a = p.rows.filter((r) => r.status === 'audited').length
    const u = p.rows.filter((r) => r.status === 'unmatched').length
    console.log(`  v${p.version}  ${p.rows.length} 笔：${m} 匹配 / ${e} 豁免 / ${a} 已人工核过 / ${u} **新增未匹配**`)
    for (const r of p.rows.filter((x) => x.status === 'unmatched')) {
      console.log(`       NEW  ${r.hash}  ${r.subject.slice(0, 64)}`)
    }
  }
  console.log('')
  if (warns.length) {
    console.log(`  ⚠️ ${warns.length} 笔**新增**未匹配提交（不在人工审计基线里）。`)
    console.log('     **这不等于漏记，也不等于已记载** —— 中文提交 + 散文 CHANGELOG 下')
    console.log('     关键词匹配本就不可靠。请人工扫一眼，然后二选一：')
    console.log(`       ① 真漏记 → 补进对应版本的 CHANGELOG`);
    console.log(`       ② 误报   → 记进 ${BASELINE_PATH}（必须写依据）`)
    console.log('     加 --strict 可把新增未匹配当失败处理。')
  } else {
    console.log(`  ✅ 没有新增未匹配提交（${baselined.size} 笔历史未匹配已人工核对并记入基线）`)
  }
  if (staleBaseline.length) {
    console.log('')
    console.log(`  ℹ️  ${staleBaseline.length} 笔基线条目现在能被匹配器命中了，可以从基线移除（让基线保持最小）：`)
    for (const s of staleBaseline) console.log(`       ${s.hash}  v${s.version}  (${s.verdict})`)
  }
  console.log('')
  console.log(failed
    ? '  CHANGELOG-COMPLETENESS=FAIL'
    : '  CHANGELOG-COMPLETENESS=PASS')
  console.log('══════════════════════════════════════════════════════════════════')
}

process.exit(failed ? 1 : 0)
