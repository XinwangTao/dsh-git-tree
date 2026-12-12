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
 * ## 为什么还要一个 `--pre-tag` 模式（同一个错误犯了两次）
 *
 * F3 的判据是「顶部版本 == package.json == **最新 tag**」，所以它只在
 * **tag 已经打完之后**才可能通过。而实际发布顺序是：
 *   改代码 → 升 package.json → 打 tag → 跑 F3 → 发现 CHANGELOG 没写 → 删 tag 重打。
 *
 * v1.55.1 与 v1.64.0 两次都栽在这里，每次都成了「删本地 tag + 删远端 tag
 * + 重打 + force push」。根因不是忘了，是**判据放错了位置**：F3 描述的是
 * 「已发布状态」，而需要拦住的时刻是「即将打 tag」。
 *
 * 所以 `--pre-tag` 只看两样东西（都不需要 tag 存在）：
 *   package.json 的版本号 —— 即将发布的版本
 *   CHANGELOG 里有没有它的 `## [x.y.z]` 段、小节齐不齐、正文够不够长、是不是最新一段
 * tag 相关的 F1 / F3 在这一模式下**跳过**（并逐条说明原因）。
 * 逐提交 WARN 层**不再整段跳过** —— 原因见下一节。
 *
 * ## 自指豁免：自己就改过 CHANGELOG.md 的提交
 *
 * 2026-12-13 实测：83 笔「新增未匹配」里有 **49 笔自己就改了 CHANGELOG.md**。
 * 那些提交**自己就是 proof** —— 它写的就是记载，不可能漏记。而匹配器只看
 * 「标题里的关键词在不在正文」，对它看不见这件事，于是把它们逐笔列成噪音。
 *
 * 判据用**实际改动的文件**（`git log --numstat -- CHANGELOG.md`），不用标题：
 * `docs:` 开头的提交不一定动 CHANGELOG，动 CHANGELOG 的提交也不一定以 `docs:` 开头
 * （那 49 笔里就有 feat: / fix:/test:）。而且要求**新增行数 > 0** ——
 * 纯删除不算「写了记载」，照旧报警。为什么只兜这一种，见 `selfChangelog` 那段注释。
 *
 * ## --pre-tag 也要看见自己新增了几笔（否则每版都在累积）
 *
 * 原来 `--pre-tag` 整段跳过 WARN 层：结果既看不见当版新增了几笔，历史累积又大到
 * （83 笔）没人看。现在它只算 `prevTag..HEAD` 这一版区间的提交 —— 小、当版、可行动。
 *
 * ## 退出码（与本仓库其他闸门一致）
 *   0 = FAIL 层全过
 *   1 = FAIL 层有失败
 *   2 = 环境问题（缺 git / 不在仓库里 / 没有 tag / 读不到 package.json）
 *
 * 用法：node scripts/check-changelog-completeness.mjs [--json] [--strict] [--pre-tag] [--help]
 *       --strict 会把 WARN 也升级为失败（只在你想逐条核对时用）
 *       --pre-tag 打 tag 之前用，见上面那节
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

const USAGE = `CHANGELOG 完整性闸门

用法：
  node scripts/check-changelog-completeness.mjs                全面检查（发布后语义：tag 都已存在）
  node scripts/check-changelog-completeness.mjs --pre-tag      打 tag 之前检查（不依赖 tag）
  node scripts/check-changelog-completeness.mjs --json         机器可读输出
  node scripts/check-changelog-completeness.mjs --strict       把 WARN 也当失败
  node scripts/check-changelog-completeness.mjs --help         打印本说明

  --pre-tag  打 tag 之前用：检查 package.json 的版本号有没有对应的 CHANGELOG 段。
             少了这一步，F3 要等到 tag 打完之后才会红 —— 那时只能删 tag 重打。

  --json --pre-tag  组合时 JSON 里带 \"mode\": \"pre-tag\" 与 preTag 明细。

无参数模式（tag 已是发布态）检查：
  F1 每个 git tag 在 CHANGELOG 里有 \`## [x.y.z]\` 条目
  F2 每个条目有 Added / Changed / Verified 且正文 >= 200 字
  F3 CHANGELOG 顶部版本 == package.json 版本 == 最新 tag
  F4 版本条目降序排列
  WARN 层 逐提交关键词匹配（只提示，不判失败；--strict 才拦）
          自身即 CHANGELOG 提交（这一笔真往 CHANGELOG.md 里新增了行）自动视为已记载

--pre-tag 模式检查（都不需要 tag 存在）：
  P1 CHANGELOG 里有 \`## [<package.json 版本>]\` 段
  P2 该段小节齐全（复用 F2 的规则）
  P3 该段正文 >= 200 字（复用 F2 的规则）
  P4 该段是 CHANGELOG 里最新的一段（不是则只 WARN，不拦）
  F4 版本降序（与 tag 无关，仍然检查）
  WARN 层 只报当版新增：prevTag..HEAD 区间有几笔未匹配（不报历史累积）
  跳过 F1 / F3 —— 它们按 git tag 切分，tag 还没打时必然假红。

退出码：0 = 通过，1 = 有失败，2 = 环境问题（缺 git / 无 tag / 读不到文件）
`

const args = process.argv.slice(2)
const asJson = args.includes('--json')
const strict = args.includes('--strict')
const preTag = args.includes('--pre-tag')
const wantHelp = args.includes('--help') || args.includes('-h')

if (wantHelp) {
  console.log(USAGE)
  process.exit(0)
}

/* ---------- 输入 ---------- */
const CL = 'CHANGELOG.md'
if (!fs.existsSync(CL)) {
  console.error(`[ENV] 找不到 ${CL}`)
  process.exit(2)
}
const changelog = fs.readFileSync(CL, 'utf8')

let pkg = null
try { pkg = JSON.parse(fs.readFileSync('package.json', 'utf8')) } catch { /* 下面会判 */ }
const pkgVersion = pkg?.version

// --pre-tag 不读 tag：新版本还没打 tag，按 tag 切分的判据此时必然假红。
// 其余模式保持原行为（包括「没有 tag 就 exit 2」）。
const tags = preTag ? [] : gitLines(['tag', '-l', '--sort=creatordate'])
if (!preTag && tags.length === 0) {
  console.error('[ENV] 仓库里没有任何 tag，无法按版本切分')
  process.exit(2)
}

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
const skipped = []

/* ---------- F1：每个 tag 都要有条目 ---------- */
const tagVersions = tags.map((t) => t.replace(/^v/, ''))
if (preTag) {
  skipped.push('F1 每个 tag 都有版本条目：按 git tag 列表检查，tag 还没打时新版本不在列表里是正常的')
} else {
  for (const v of tagVersions) {
    if (!versions.has(v)) fails.push({ id: 'F1', detail: `tag v${v} 在 CHANGELOG 里没有 ` + '`## [' + v + ']` 条目' })
  }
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

/** 这个版本需要哪些二级小节（复用同一套规则：--pre-tag 也走这里） */
function requiredSections(v) {
  const need = [...REQUIRED_SECTIONS]
  if (cmpVersion(v, VERIFIED_SINCE) >= 0) need.push('### Verified')
  return need
}

/** 小节 + 空壳两条判据（--pre-tag 与 F2 共用，避免两处规则漂移） */
function sectionFails(v, e) {
  const out = []
  const lacking = requiredSections(v).filter((s) => !e.body.includes(s))
  if (lacking.length) out.push({ id: 'F2', detail: `v${v} 缺小节：${lacking.join(' / ')}` })
  const bodyLen = e.body.replace(/\s/g, '').length
  if (bodyLen < 200) out.push({ id: 'F2', detail: `v${v} 正文只有 ${bodyLen} 字，疑似空壳条目` })
  return out
}

if (!preTag) {
  for (const v of tagVersions) {
    const e = versions.get(v)
    if (!e) continue
    fails.push(...sectionFails(v, e))
  }
}

/* ---------- F3：顶部版本 == package.json == 最新 tag ---------- */
const topVersion = [...changelog.matchAll(/^## \[([0-9]+\.[0-9]+\.[0-9]+)\]/gm)].map((m) => m[1])[0]
const latestTag = preTag ? null : tags[tags.length - 1].replace(/^v/, '')

if (preTag) {
  skipped.push('F3 顶部版本 == package.json == 最新 tag：tag 还没打，latestTag 必然落后于 package.json，检查它只会得到假红')
} else {
  if (topVersion !== latestTag) {
    fails.push({ id: 'F3', detail: `CHANGELOG 顶部是 ${topVersion}，最新 tag 是 v${latestTag}` })
  }
  if (pkgVersion && pkgVersion !== latestTag) {
    fails.push({ id: 'F3', detail: `package.json 是 ${pkgVersion}，最新 tag 是 v${latestTag}` })
  }
}

/* ---------- pre-tag：即将发布的版本有没有合格的 CHANGELOG 段 ---------- */
/**
 * 这一段就是「把检查放回事情发生之前」。它只看 package.json 的版本号与
 * CHANGELOG 的文本，不碰 git tag —— 所以在 `git tag` 之前跑也不会假红。
 */
const preTagReport = { version: pkgVersion ?? null, hasSection: false, missingSections: [], bodyLen: 0, isTop: false, sectionLine: [] }

if (preTag) {
  if (!pkgVersion) {
    console.error('[ENV] 读不到 package.json 的 version，无法判断即将发布的是哪个版本')
    process.exit(2)
  }
  const v = pkgVersion
  const e = versions.get(v)
  preTagReport.version = v
  preTagReport.hasSection = Boolean(e)

  if (!e) {
    preTagReport.sectionLine.push(`❌ [pre-tag] CHANGELOG 里没有 \`## [${v}]\` 段 —— 打 tag 之前必须先写`)
    fails.push({ id: 'P1', detail: `CHANGELOG 里没有 \`## [${v}]\` 段 —— 打 tag 之前必须先写` })
  } else {
    preTagReport.sectionLine.push(`✅ pre-tag ${v} 有 \`## [${v}]\` 段`)
    const need = requiredSections(v)
    const lacking = need.filter((s) => !e.body.includes(s))
    preTagReport.missingSections = lacking
    if (lacking.length) {
      preTagReport.sectionLine.push(`❌ pre-tag 该段缺小节：${lacking.join(' / ')}`)
      fails.push({ id: 'P2', detail: `v${v} 缺小节：${lacking.join(' / ')}` })
    } else {
      preTagReport.sectionLine.push(`✅ pre-tag 该段有 ${need.map((s) => s.replace(/^### /, '')).join(' / ')}`)
    }
    const bodyLen = e.body.replace(/\s/g, '').length
    preTagReport.bodyLen = bodyLen
    if (bodyLen < 200) {
      preTagReport.sectionLine.push(`❌ pre-tag 该段正文只有 ${bodyLen} 字（< 200）—— 空壳段落也会挡住打 tag`)
      fails.push({ id: 'P3', detail: `v${v} 正文只有 ${bodyLen} 字，疑似空壳条目` })
    } else {
      preTagReport.sectionLine.push(`✅ pre-tag 该段正文 ${bodyLen} 字（>= 200）`)
    }
    preTagReport.isTop = e.order === 0
    if (e.order !== 0) {
      preTagReport.sectionLine.push(`⚠️  pre-tag 该段不是 CHANGELOG 里最新的一段（它在第 ${e.order + 1} 段，顶部是 ${topVersion}）—— 只提示，不挡；但发布时顶部版本通常会被人误认为当前版本`)
      warns.push({ id: 'P4', detail: `v${v} 不是 CHANGELOG 顶部段落（顶部是 ${topVersion}）` })
    } else {
      preTagReport.sectionLine.push(`✅ pre-tag 该段是 CHANGELOG 里最新的一段`)
    }
  }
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
  for (const m of s.matchAll(/[A-Za-z][A-Za-z0-9_.\-/:\-]{4,}/g)) out.add(m[0])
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

/* ---------- 自指豁免：自己就改过 CHANGELOG.md 的提交，天然不可能漏记 ----------
 * 一笔提交若自己就往 CHANGELOG.md 里**新增**了内容，那它「没被 CHANGELOG 提到」在
 * 逻辑上不成立 —— 它就是在写记载。2026-12-13 实测：83 笔「新增未匹配」里 49 笔如此。
 *
 * 判据是**实际改动的文件**，不是提交标题（docs: 不一定动 CHANGELOG；动 CHANGELOG 的
 * 也不一定以 docs: 开头，那 49 笔里就有 feat: / fix: / test:）。
 *
 * ## 「改了 CHANGELOG」与「只是删了/格式化」要不要区分 —— 区分了，但只兜能机械判定的那种
 * 用 --numstat 的**新增行数**：added === 0（纯删除）不算写了记载，照旧报警。
 * 为什么不把「+N -M 但只是换行重排」也识别出来：那需要逐行比对 diff，成本高、误判多；
 * 而且它**不会造成假绿** —— 自指豁免只替「这一笔自己」说话，不会替别的提交免掉检查
 * （别的提交各自独立走 howMentioned，一个字都不会被放过）。所以这里做一个廉价的
 * 严格化闸门（added > 0），把残余风险写在注释里，而不是假装它不存在。
 *
 * 性能：一次 git log --numstat 扫全历史，不逐笔 git show —— 后者是几百次进程启动
 * （实测 800 笔 ≈ 15 秒），闸门不该为一条提示付这个钱。
 */
const selfChangelog = new Map()
try {
  const raw = execFileSync('git', ['log', '--format=%x00%h', '--numstat', '--', CL], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  })
  for (const chunk of raw.split('\x00')) {
    const lines = chunk.split(/\r?\n/).filter(Boolean)
    if (!lines.length) continue
    const hash = lines[0].trim()
    if (!/^[0-9a-f]{4,40}$/.test(hash)) continue
    let added = 0
    let deleted = 0
    for (const line of lines.slice(1)) {
      const cols = line.split('\t')
      if (cols.length < 3) continue
      // 重命名时 cols[2..] 是 old/new 两个路径；只有真正指向 CHANGELOG.md 的才算
      if (!cols.slice(2).includes(CL)) continue
      added += Number(cols[0]) || 0
      deleted += Number(cols[1]) || 0
    }
    selfChangelog.set(hash, { added, deleted })
  }
} catch { /* 拿不到就按旧行为全量报警，不静默放过任何一笔 */ }

/** 逐笔分类（正常模式与 --pre-tag 共用，避免两处规则漂移） */
function classifyCommits(prevRef, curRef, body) {
  const commits = gitLines(['log', '--format=%h%x00%s', `${prevRef}..${curRef}`]).map((l) => {
    const [hash, subject] = l.split('\x00')
    return { hash, subject }
  })
  return commits.map((c) => {
    if (EXEMPT_PREFIXES.some((p) => c.subject.toLowerCase().startsWith(p))) {
      return { ...c, status: 'exempt' }
    }
    const how = howMentioned(c, body)
    if (how) {
      // 曾被人工核过、现在能被匹配器命中了 ⇒ 基线该缩小
      const b = baselined.get(c.hash)
      return { ...c, status: 'matched', how, staleBaseline: b ? b.verdict : null }
    }
    // 基线先于自指豁免：基线条目仍走「已人工核过」，它的「可以移除」提示才不会被吞掉
    const b = baselined.get(c.hash)
    if (b) return { ...c, status: 'audited', verdict: b.verdict, note: b.note }
    const s = selfChangelog.get(c.hash)
    if (s && s.added > 0) return { ...c, status: 'selfref', changelogAdded: s.added }
    return { ...c, status: 'unmatched' }
  })
}

/** 五种状态的计数，正常模式与 pre-tag 共用 */
function countRows(rows) {
  const c = { matched: 0, exempt: 0, audited: 0, selfref: 0, unmatched: 0 }
  for (const r of rows) c[r.status] = (c[r.status] || 0) + 1
  return c
}

const perVersion = []
const staleBaseline = []
const selfRecorded = []
let preTagWarn = null

if (preTag) {
  /* 只算 prevTag..HEAD：当版新增几笔，不报历史累积（见文件头那节） */
  if (!pkgVersion || !versions.has(pkgVersion)) {
    preTagWarn = { available: false, reason: '没有可判定的当版 CHANGELOG 段（P1 未过），先补段再看新增' }
  } else {
    const allTags = gitLines(['tag', '-l', '--sort=creatordate'])
    if (!allTags.length) {
      preTagWarn = { available: false, reason: '仓库里没有任何 tag，算不出「本版区间」' }
    } else {
      const prevTag = allTags[allTags.length - 1]
      const rows = classifyCommits(prevTag, 'HEAD', versions.get(pkgVersion).body)
      for (const r of rows) {
        if (r.status === 'selfref') selfRecorded.push({ version: pkgVersion, hash: r.hash })
        if (r.status === 'unmatched') {
          warns.push({ id: 'WARN', detail: `本版新增未匹配：${r.hash}  ${r.subject}`, hash: r.hash, subject: r.subject, version: pkgVersion })
        }
      }
      preTagWarn = { available: true, prevTag, cur: 'HEAD', total: rows.length, counts: countRows(rows), rows }
    }
  }
} else {
  for (let i = 1; i < tags.length; i++) {
    const prev = tags[i - 1]
    const cur = tags[i]
    const ver = cur.replace(/^v/, '')
    const rows = classifyCommits(prev, cur, versions.get(ver)?.body ?? '')
    for (const r of rows) {
      if (r.status === 'unmatched') warns.push({ version: ver, hash: r.hash, subject: r.subject })
      if (r.status === 'selfref') selfRecorded.push({ version: ver, hash: r.hash })
      if (r.staleBaseline) staleBaseline.push({ version: ver, hash: r.hash, verdict: r.staleBaseline })
    }
    perVersion.push({ version: ver, prev, cur, rows })
  }
}

/* ---------- 输出 ---------- */
const failed = fails.length > 0 || (strict && warns.length > 0)

if (asJson) {
  const payload = preTag
    ? { mode: 'pre-tag', topVersion, latestTag, pkgVersion, fails, warns, perVersion, strict, failed, preTag: preTagReport, preTagWarn, selfRecorded, skipped }
    : { topVersion, latestTag, pkgVersion, fails, warns, perVersion, selfRecorded, staleBaseline, strict, failed }
  console.log(JSON.stringify(payload, null, 2))
} else {
  console.log('══════════════════════════════════════════════════════════════════')
  console.log('  CHANGELOG 完整性')
  console.log('══════════════════════════════════════════════════════════════════')
  console.log(`  package.json : ${pkgVersion ?? '(读不到)'}`)
  console.log(`  最新 tag     : ${preTag ? '(pre-tag 模式不读 tag)' : 'v' + latestTag}`)
  console.log(`  CHANGELOG 顶 : ${topVersion ?? '(读不到)'}`)
  console.log(`  tag 总数     : ${preTag ? '(pre-tag 模式不读 tag)' : tags.length}`)
  console.log('')

  if (preTag) {
    console.log('  ── pre-tag：即将发布的版本有没有 CHANGELOG 段 ─────────────')
    console.log(`  [pre-tag] 检查 package.json 的 ${preTagReport.version} 是否有 CHANGELOG 段…`)
    for (const line of preTagReport.sectionLine) console.log(`  ${line}`)
    console.log('')
    console.log('  ── 本版新增（prevTag..HEAD，只报当版，不报历史累积）──────')
    if (!preTagWarn || !preTagWarn.available) {
      console.log(`  ⏭️  跳过本版新增统计：${(preTagWarn && preTagWarn.reason) || '不可用'}`)
    } else {
      const c = preTagWarn.counts
      console.log(`  [pre-tag] 本版新增：${preTagWarn.prevTag}..HEAD 区间 ${preTagWarn.total} 笔提交 —— ${c.matched} 匹配 / ${c.exempt} 豁免 / ${c.audited} 已人工核过 / ${c.selfref} 自身即 CHANGELOG / ${c.unmatched} 未匹配`)
      if (c.unmatched) {
        console.log(`  ⚠️  本版新增 ${c.unmatched} 笔未匹配提交（只算当版区间，不含历史累积；加 --strict 即失败）：`)
        for (const r of preTagWarn.rows.filter((x) => x.status === 'unmatched')) {
          console.log(`       NEW  ${r.hash}  ${r.subject.slice(0, 64)}`)
        }
      } else {
        console.log('  ✅ 本版新增里没有未匹配提交')
      }
    }
    console.log('')
    console.log('  ── 跳过与保留（说明为什么）────────────────────────────────')
    for (const s of skipped) console.log(`  ⏭️  跳过 ${s}`)
    console.log('  ↩️  保留 F4 版本降序（与 tag 无关，pre-tag 阶段同样成立）')
    console.log(fails.some((f) => f.id === 'F4') ? '  ❌ F4 版本降序排列有失败，见下' : '  ✅ F4 版本降序排列')
    console.log('')
    if (fails.length) {
      console.log('  ── FAIL 层 ───────────────────────────────────────────────')
      for (const f of fails) console.log(`  ❌ [${f.id}] ${f.detail}`)
      console.log('')
    }
    // 本版新增的未匹配已在上面「本版新增」段逐笔列出，这里不再重复；但它们在 warns 里，
    // 所以 --strict 仍然会把它们算成失败（语义不变）
    const shownWarns = warns.filter((w) => w.id !== 'WARN')
    if (shownWarns.length) {
      console.log('  ── WARN 层（仅提示）──────────────────────────────────────')
      for (const w of shownWarns) console.log(`  ⚠️  [${w.id}] ${w.detail}`)
      console.log('')
    }
    console.log(failed ? '  PRE-TAG=FAIL' : '  PRE-TAG=PASS')
    console.log('══════════════════════════════════════════════════════════════════')
    if (failed) {
      console.log('  ↳ 打 tag 之前先补齐上面这些；补完再跑一次 --pre-tag，绿了才打 tag。')
    }
    process.exit(failed ? 1 : 0)
  }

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
    const c = countRows(p.rows)
    console.log(`  v${p.version}  ${p.rows.length} 笔：${c.matched} 匹配 / ${c.exempt} 豁免 / ${c.audited} 已人工核过 / ${c.selfref} 自身即 CHANGELOG / ${c.unmatched} **新增未匹配**`)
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
  if (selfRecorded.length) {
    console.log('')
    console.log(`  ℹ️  ${selfRecorded.length} 笔自身即 CHANGELOG 提交，自动视为已记载 —— 它们写的就是记载，`)
    console.log('     不可能漏记（判据：这一笔真往 CHANGELOG.md 里新增了行；纯删除不算，见脚本「自指豁免」段）。')
    console.log(`     这 ${selfRecorded.length} 笔不计入上面的未匹配笔数。`)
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
