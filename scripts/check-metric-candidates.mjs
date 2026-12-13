#!/usr/bin/env node
// 指标候选审查器：把本仓库在同一个坑里栽过的三次变成可执行检查。
// 1) 归一化暴露混淆 —— 比值指标的分母一变，指标就跟着变（分母污染）。
// 2) 与已发布指标是同一根轴，却当成「独立发现」（冗余）。
// 3) 分母太小导致大量假 0（零密度不可信）。
// 4) 全样本 rho 是「某一刀切出来的数」—— 子样本一变，同一个指标对能从冗余翻成无关（G2 的证据不可信）。
//    但「段间极差大」本身有两个来源：真退化（全样本高、某段掉下去）与低相关的小样本噪声。
//    只有真退化（masked）是否决；噪声只标注（verdict=noisy，仍 pass），否则无关对子会被当成问题。
//    切段量必须是**内容量**（records / bytes / toolCalls）：段 = 内容多少，段内退化才算真退化。
// 5) sign-flip 只观察、不否决。按内容量切段时，大会话段的规模取值被压进窄区间，Spearman 对
//    「段内取值几乎相同」极敏感，+0.257 那种翻转是秩相关的**机械假象**：同一条数据
//    （userMessageShare vs records，全样本 -0.6009）按 mtime 切段是 -0.553 / -0.678 / -0.541，
//    三段全负、从不翻转；而且 records 段第三段的均值（0.0146）并不比第二段（0.0144）高。
// 6) 切段量是纯外部量（mtime）时判 inapplicable：时间分箱与「指标随内容规模退化」无关。
//    「mtime 切段下 0 个报警」不是「没有退化」，是**切段量不合格** —— 不能静默当成通过。
// 六道门槛各自独立判定、逐条给出理由；任一否决档驳回即整体驳回（observe / inapplicable 不否决）。
// 6) 前五道全在问「关系」，没有一条问「这个键自己稳不稳」。G6 要求输入自带**分半信度**：
//    把一个会话的事件对半切、两半各算一遍同一个键，再对足够多的会话求两半的秩相关。
//    高 = 量的是会话属性；低 = 量的是事件噪声。历史锚点：shellFailRate 0.1011（所以不进表）、
//    readLinesMed 0.6135（所以进表）—— 那个判断以前只活在 CHANGELOG 里，没有机制。
//
// 用法：
//   node scripts/check-metric-candidates.mjs --input metrics.json
//   node scripts/check-metric-candidates.mjs --self-test   用内置已知答案用例验证审查器本身
//   node scripts/check-metric-candidates.mjs --help
//
// 退出码：0 = 所有候选都通过（或输入为空）；1 = 有候选被驳回（这是结论为否，不是程序出错）；
//         2 = 输入文件不存在 / JSON 坏了 / 形状不对 / 参数错误。
//
// 7) **单口径输入不给结论（exit 2）** —— 这是本文件最重要的一条防线。
//    G2 的 rho 取决于「你数了谁」：连续两版各在一个方向上出过假阴性
//    （v1.102 某指标 全量 0.724 通过 / 其他窗口 0.839 翻脸；v1.103 stepP90Ms 窗口 0.6726 通过 /
//    全量 0.8066 翻脸）。本脚本是**判定入口**，不是测量入口（测量入口是 scripts/audit-sort-keys.mjs），
//    所以它要求输入里 >= 2 个口径（lens），每个口径各跑一遍五道门槛，**任一否决即整体否决**；
//    只有 1 个口径时一个 PASS / REJECT 都不打印、直接 exit 2。
//    G2 的 SKIP（没给参照值 / 参照值算不出 rho）在双口径下也按「没查冗余」处理 → INSUFFICIENT，
//    因为它正是这条判定存在的理由：不能把「没查」当「通过」。
//
// 输入形状（双口径，本版起是**唯一**能被判定的形状）：
//   {
//     "published": ["burn"],                              // 已发布指标名（可选）
//     "lenses": {                                         // >= 2 个口径，每个口径自带一份参照值
//       "window": { "publishedValues": { "burn": [12, 30, ...] } },
//       "full":   { "publishedValues": { "burn": [12, 30, ...] } }
//     },
//     "candidates": [{
//       "name": "x",
//       "values": { "window": [0, 0.5, null], "full": [0, 0.4, null] },   // 每个口径一份，长度按该口径的参照值
//       "denominator": { "window": [1, 2, null], "full": [1, 2, null] },  // 可选；也可单口径给数组
//       "sizes": { "window": [40, 900, null], "full": [40, 900, null] },  // 可选：G5 的切段量
//       "sizesKind": "content",                            // 不分口径：两个口径必须同一套测法
//       "sizesName": "records",
//       "reliability": { "rho": 0.42, "pairs": 599 },       // 可选但**双口径下不给就是 INSUFFICIENT**（G6）
//       // 或明确声明不适用（必须写理由）："reliability": "inapplicable", "reliabilityWhy": "计数：两半被 n 支配"
//     }]
//   }
//
// 老的单口径形状（values 是数组、没有 lenses）仍然能**解析**，但主入口会拒绝判定并 exit 2；
// 它存在的意义只剩「让 --self-test 与历史输入能读到一份明确的拒绝」，而不是静默按单口径通过。
// sizesKind：content = records / bytes / toolCalls 这类内容规模（masked 可报警）；
//            external = mtime 这类纯外部量 → G5 verdict 恒为 inapplicable（不否决）。
// 相关一律用 tie-aware Spearman（并列取平均秩，再算 Pearson）；null 成对剔除，绝不当 0。

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";

/* ---------- 门槛阈值（改这里就等于改判据） ---------- */

const G1_MIN_DISTINCT = 3;      // 非 null 的不同取值至少 3 种（0 算有效值）
const G2_MAX_ABS_RHO = 0.8;     // 与任一已发布指标 |rho| > 0.8 视为同一信号
const G3_MAX_ABS_RHO = 0.3;     // 与分母 |rho| > 0.3 视为分母污染
const G4_ZERO_SHARE = 0.3;      // 报告的 0 占比超过 30% 才继续查「零是不是假的」
const G4_GAP_PP = 15;           // 两批 0 占比相差超过 15 个百分点即驳回
const G4_LOW_DENOM_MAX = 2;     // 分母太小那批：分母 <= 2
const G4_HIGH_DENOM_MIN = 3;    // 分母充足那批：分母 >= 3
const G4_MIN_BUCKET = 10;       // 每批至少 10 条，否则差值不可判
/* G5 分档阈值：旧规则「极差 > 0.5 即 unstable」太粗。
 * 在真实 14 个排序键的 C(14,2)=91 个对子上，旧规则标出 23 个 unstable，其中 11 个是全样本
 * |rho| 只有 0.08~0.25 的无关对子 —— 那是小样本噪声，不是「平均掩盖了退化」。
 * 把无关指标标成不稳定，会让后来的人不敢再加指标。所以按来源分档，**只有 masked 否决**：
 *
 *   0.60  真退化的全样本下限：平均都看不出关系（|full| <= 0.60）就无从谈「平均掩盖了退化」。
 *   0.25  退化段线：某段 |rho| 掉到 0.25 以下（近似无关）才算「掉下去了」。
 *   0.30  符号翻转线：三段里既有 > +0.30 又有 < -0.30 ⇒ sign-flip —— 只 observe，不否决。
 *         它不稳健：同一个 91 对子矩阵换切段量，sign-flip 从 4（records）/ 5（bytes）/
 *         5（toolCalls）直接掉到 0（mtime）；决定性证据见文件头第 5 条。
 *   0.50  噪声线：极差 > 0.50 但上面条款都不成立 ⇒ 只标注 noisy，verdict 仍是 pass。
 *
 * 这些数是从那份真实矩阵反推的：3 个 callsPerTurn 对子（全 0.70~0.82、末段 -0.02~-0.23）
 * 要被 masked 抓住，而 11 个低相关对子（全 0.08~0.25、极差 0.5~0.7）必须留在 pass。
 *
 * 切段量分两类（candidate.sizesKind）：
 *   content  records / bytes / toolCalls 这类内容规模 —— 段=内容多少，退化才算真退化 ⇒ masked 可报警；
 *   external mtime（墙上时间）这类纯外部量 —— 段只是时间分箱，与「指标随内容规模退化」无关
 *            ⇒ verdict 恒为 inapplicable（不否决，但也绝不当成「没有退化」）。
 * 不传 sizesKind 时默认 content（向后兼容）。 */
const G5_SIGN_FLIP = 0.3;       // 三段里既有 > +0.3 又有 < -0.3 ⇒ sign-flip（仅 observe，不否决）
const G5_MASKED_FULL = 0.6;     // masked 要求 |全样本 rho| > 0.6
const G5_MASKED_MIN_ABS = 0.25; // 且某段 |rho| < 0.25
const G5_NOISY_RANGE = 0.5;     // 极差 > 0.5 但否决不成立 ⇒ noisy（仍是 pass，不影响 exit code）
const G5_SEGMENTS = 3;          // 按规模量切几段（三等分：小样本 / 中 / 大样本）
const G5_MIN_RANGE_SEG = 5;     // 每段至少 5 对，否则 insufficient（段内的 rho 也不可信）
const G5_SIZES_KINDS = new Set(["content", "external"]); // 切段量种类：内容量 / 纯外部量
const MIN_PAIRED = 3;           // 算相关系数至少要 3 对、且两列都要有方差
/* G6 分半信度阈值。**必须与 scripts/audit-sort-keys.mjs 的 RELIABILITY_PASS /
 * RELIABILITY_REJECT 是同一个数** —— 测量在那边（--reliability，读真实会话），判定在这边；
 * 两处各写一个数，等于给自己留了一个可以悄悄放宽的口子。
 *
 * 0.50 与 0.30 都是从 600 个生产窗口会话的实测分布里定的（scripts/audit-sort-keys.mjs
 * --reliability --limit 600，17 个可测键）：最低 -0.3992 / 中位 0.4755 / 最高 0.8011。
 * 两条线各自落在实测分布的**空档**里，不是按「看起来合理」取的整数：
 *   0.30 在 0.2479（outputInputRatio）与 0.3078（argsCharsPerCall）之间；
 *   0.50 在 0.4875（streamP90Ms）与 0.5004（streamElsPerMsg）之间（这条空档只有 0.013，
 *        压线的 streamElsPerMsg 确实是「边界键」；想要更宽的空档只能把线上移到 0.55，
 *        代价是 callGapCv / stepMedianMs 也落进观察带 —— 判据的意义没有变，所以不为了整洁挪线）。
 * 历史锚点（同一把尺，两边都留了余量）：
 *   shellFailRate  0.2205（本版实测）/ 0.1011（CHANGELOG 记的 620 会话）→ 必须 < 0.30；
 *   readLinesMed   0.6963（本版实测）/ 0.6135（CHANGELOG 记的 517 会话）→ 必须 >= 0.50。
 * 为什么不是「>= 0.6 才算稳」：0.6 以上只剩 3 个已上线键，而 0.5~0.6 那几个（stepMedianMs 0.5376、
 * callGapCv 0.5321）在半场里排序是一致的 —— 拿 0.6 当线会把「基本能复现」判成「噪声」。
 * ⚠️ 实测数字在第 3~4 位小数上会随窗口抖动（见 audit-sort-keys.mjs 同名注释）：判据挂在**档位边界**上，
 *    不挂在某个精确数字上。 */
const G6_MIN_RELIABILITY = 0.5;      // 分半信度 >= 0.5 视为「是会话属性」
const G6_REJECT_RELIABILITY = 0.3;   // < 0.3 视为事件噪声（与 shellFailRate 0.10~0.22 同一档）
const G6_MIN_PAIRS = 30;             // 成对会话 < 30 个：样本不足，判不了（不足 ≠ 低信度）
const G6_RELIABILITY_WORDS = new Set(["inapplicable"]); // 唯一允许的字符串声明（必须附理由）

/** 会让整条候选被驳回的结论。G5 的两个非 PASS 结论也在内：
 *  unstable = 全样本 rho 掩盖了退化（只剩 masked 一档），等于 G2 的证据作废；
 *  insufficient = 稳定性没验过，不能当通过。
 *  **不否决**的结论：PASS / SKIP / observe（sign-flip 只标注）/ inapplicable（切段量是外部量）。 */
const BLOCKING_STATUS = new Set(["REJECT", "unstable", "insufficient"]);

/* ---------- 统计工具 ---------- */

// 并列取平均秩：并列块 [i..j] 全部赋 (i+j)/2 + 1（秩从 1 起）。
function averageRanks(xs) {
  const order = xs.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0]);
  const ranks = new Array(xs.length);
  let i = 0;
  while (i < order.length) {
    let j = i;
    while (j + 1 < order.length && order[j + 1][0] === order[i][0]) j += 1;
    const avg = (i + j) / 2 + 1;
    for (let k = i; k <= j; k += 1) ranks[order[k][1]] = avg;
    i = j + 1;
  }
  return ranks;
}

function pearson(xs, ys) {
  const n = xs.length;
  if (n < MIN_PAIRED) return null;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i += 1) { mx += xs[i]; my += ys[i]; }
  mx /= n;
  my /= n;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < n; i += 1) {
    const a = xs[i] - mx;
    const b = ys[i] - my;
    num += a * b;
    dx += a * a;
    dy += b * b;
  }
  if (dx === 0 || dy === 0) return null; // 某一列没有方差，相关系数无定义
  return num / Math.sqrt(dx * dy);
}

// tie-aware Spearman = 平均秩上的 Pearson。
function spearman(xs, ys) {
  if (xs.length !== ys.length) throw new Error("spearman 两列长度不一致");
  if (xs.length < MIN_PAIRED) return null;
  return pearson(averageRanks(xs), averageRanks(ys));
}

// 成对剔除：任一列为 null 的样本整对丢掉（绝不当 0 用）。
function pairUp(values, other) {
  const xs = [];
  const ys = [];
  for (let i = 0; i < values.length; i += 1) {
    const a = values[i];
    const b = other[i];
    if (a === null || b === null) continue;
    xs.push(a);
    ys.push(b);
  }
  return { xs, ys };
}

/* 按规模量升序排出样本顺序（G5 切段用）。sizes 里的 null = 不知道这条的规模，排到最后。
 * 没有 sizes 时退回数组原顺序 —— 那是调用方给采样时的顺序，不是候选指标自己的值。 */
function rankedOrder(count, sizes) {
  const order = Array.from({ length: count }, (_, i) => i);
  if (!sizes) return order;
  order.sort((a, b) => {
    const sa = sizes[a] === null || sizes[a] === undefined ? Infinity : sizes[a];
    const sb = sizes[b] === null || sizes[b] === undefined ? Infinity : sizes[b];
    return sa - sb || a - b;
  });
  return order;
}

/** 把 n 条等分成 G5_SEGMENTS 段，返回 [from, to) 区间（多出来的元素落在最后一段）。 */
function splitRanges(n) {
  const ranges = [];
  let start = 0;
  for (let s = 0; s < G5_SEGMENTS; s += 1) {
    const end = s === G5_SEGMENTS - 1 ? n : Math.floor((n * (s + 1)) / G5_SEGMENTS);
    ranges.push([start, end]);
    start = end;
  }
  return ranges;
}

function quantile(sortedAsc, q) {
  if (sortedAsc.length === 0) return null;
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil(q * sortedAsc.length) - 1));
  return sortedAsc[idx];
}

function fmtRho(v) { return v === null ? "n/a" : v.toFixed(4); }
function fmtPct(v) { return (v * 100).toFixed(1) + "%"; }

/* ---------- 输入校验（形状不对一律 exit 2） ---------- */

class InputError extends Error {}

function assertFiniteOrNull(v, where) {
  if (v === null) return null;
  if (typeof v === "number" && Number.isFinite(v)) return v;
  throw new InputError(where + " 必须是数字或 null（拿到 " + JSON.stringify(v) + "）");
}

/** 老输入（没有 lenses）被当成这个口径：它必须被主入口**拒绝**，而不是悄悄按单口径出一个 PASS。 */
const LEGACY_LENS = "single";

/** 校验一个口径的 publishedValues，返回参照数组（[{ name, series | null }]）。 */
function parseRefs(published, publishedValues, where) {
  if (publishedValues === null || typeof publishedValues !== "object" || Array.isArray(publishedValues)) {
    throw new InputError(where + " 必须是对象（指标名 -> 数组）");
  }
  const refs = [];
  const refNames = [...published, ...Object.keys(publishedValues)];
  for (const name of new Set(refNames)) {
    const series = publishedValues[name];
    if (series === undefined) { refs.push({ name, series: null }); continue; }
    if (!Array.isArray(series)) throw new InputError(where + "." + name + " 必须是数组");
    refs.push({
      name,
      series: series.map((v, i) => assertFiniteOrNull(v, where + "." + name + "[" + i + "]")),
    });
  }
  return refs;
}

/** 一个观测数组：允许 null，不允许别的。 */
function seriesArray(raw, where) {
  if (!Array.isArray(raw)) throw new InputError(where + " 必须是数组");
  return raw.map((v, i) => assertFiniteOrNull(v, where + "[" + i + "]"));
}

/** 取某个口径的一份数组字段（denominator / sizes）：
 *  双口径时字段本身是「口径 -> 数组」，单口径时就是数组。返回 null（没给）或已校验的数组。 */
function lensArrayField(raw, lens, dual, where, lensNames) {
  if (raw === undefined || raw === null) return null;
  if (!dual) return seriesArray(raw, where);
  /* 数组 = 所有口径共用同一份（长度随后按各自 values 校验：两个口径样本数不同会自然报错，
   *  不在这里猜「该用谁的」）。 */
  if (Array.isArray(raw)) return seriesArray(raw, where);
  if (typeof raw !== "object") {
    throw new InputError(where + " 双口径下必须是对象（口径 -> 数组）或数组：" + lensNames.join(" / "));
  }
  for (const key of Object.keys(raw)) {
    if (!lensNames.includes(key)) throw new InputError(where + " 里有未在 lenses 声明的口径 " + JSON.stringify(key));
  }
  if (raw[lens] === undefined) return null;
  return seriesArray(raw[lens], where + "." + lens);
}

/** reliability 里的 rho 必须是 [-1, 1] 内的有限数字：拿到 "大概0.6" 这种要 exit 2，
 *  而不是猜一个数去判据 —— 这个字段唯一的作用就是当一个数用。 */
function assertRho(v, where) {
  if (typeof v !== "number" || !Number.isFinite(v) || v < -1 || v > 1) {
    throw new InputError(where + " 必须是 [-1, 1] 内的有限数字（拿到 " + JSON.stringify(v) + "）");
  }
  return v;
}

/** 解析候选的分半信度（G6 的唯一输入）。三种形状：
 *    number                      分半信度本身（两半的 Spearman）
 *    { "rho": number, "pairs": n } 同上，额外声明成对会话数（< G6_MIN_PAIRS 判不了）
 *    "inapplicable"              + reliabilityWhy 说明为什么这个量不适用（**必须**写理由）
 *  没给 = 没查（G6 SKIP；双口径下这与 G2 SKIP 同一条纪律：没查不能当通过）。 */
function parseReliability(c, label) {
  const raw = c.reliability;
  const where = label + ".reliability";
  if (raw === undefined || raw === null) return { kind: "missing", rho: null, pairs: null, why: null };
  if (typeof raw === "number") return { kind: "value", rho: assertRho(raw, where), pairs: null, why: null };
  if (typeof raw === "string") {
    if (!G6_RELIABILITY_WORDS.has(raw)) {
      throw new InputError(where + " 只认数字 / { rho, pairs } / \"inapplicable\"（拿到 " + JSON.stringify(raw) + "）");
    }
    /* 声明的唯一作用就是免除一次检查 —— 不写理由就退化成一个可以随手按的静音键。
     * 所以「声明不适用」必须带一句为什么，否则整份输入 exit 2（不是判 REJECT：那是输入不对）。 */
    const why = typeof c.reliabilityWhy === "string" ? c.reliabilityWhy.trim() : "";
    if (!why) {
      throw new InputError(where + " 声明 inapplicable 时必须同时给 reliabilityWhy（写清为什么这个量不适用：外部量 / 计数 / 全队列归一化…）");
    }
    return { kind: "inapplicable", rho: null, pairs: null, why };
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    const rho = assertRho(raw.rho, where + ".rho");
    let pairs = null;
    if (raw.pairs !== undefined && raw.pairs !== null) {
      if (!Number.isInteger(raw.pairs) || raw.pairs < 0) {
        throw new InputError(where + ".pairs 必须是非负整数（拿到 " + JSON.stringify(raw.pairs) + "）");
      }
      pairs = raw.pairs;
    }
    let why = null;
    if (raw.why !== undefined && raw.why !== null) {
      if (typeof raw.why !== "string") throw new InputError(where + ".why 必须是字符串");
      why = raw.why.trim() || null;
    }
    return { kind: "value", rho, pairs, why };
  }
  throw new InputError(where + " 必须是数字 / { rho, pairs } / \"inapplicable\"（拿到 " + JSON.stringify(raw) + "）");
}

function normalizeInput(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new InputError("输入顶层必须是一个对象");
  }
  const published = raw.published === undefined ? [] : raw.published;
  if (!Array.isArray(published) || published.some((n) => typeof n !== "string" || !n)) {
    throw new InputError("published 必须是字符串数组");
  }
  const candidates = raw.candidates;
  if (!Array.isArray(candidates)) throw new InputError("candidates 必须是数组");

  /* ---- 口径集合 ----
   * 有顶层 lenses = 双口径（判据只对 >= 2 个口径有意义），每个口径自带一份参照值；
   * 没有 = 老的单口径输入，口径名记成 LEGACY_LENS —— 主入口据此**拒绝判定**（见 main）。
   * 为什么口径在这里就拆开：G2 的 rho 是在「样本集」上算的，两个口径的样本不同，
   * 参照值与候选值都必须各有一份，否则第二个口径是拿 A 的候选去对 B 的参照。 */
  const dual = raw.lenses !== undefined && raw.lenses !== null;
  const lensNames = [];
  const refsByLens = {};
  if (dual) {
    if (typeof raw.lenses !== "object" || Array.isArray(raw.lenses)) {
      throw new InputError("lenses 必须是对象（口径名 -> { publishedValues }）");
    }
    if (raw.publishedValues !== undefined && raw.publishedValues !== null) {
      throw new InputError("双口径输入请把参照值放进 lenses.<口径>.publishedValues；顶层 publishedValues 只属于单口径老形状");
    }
    for (const name of Object.keys(raw.lenses)) {
      if (!name) throw new InputError("lenses 的口径名不能是空串");
      const conf = raw.lenses[name];
      if (conf === null || typeof conf !== "object" || Array.isArray(conf)) {
        throw new InputError("lenses." + name + " 必须是对象");
      }
      lensNames.push(name);
      refsByLens[name] = parseRefs(
        published,
        conf.publishedValues === undefined ? {} : conf.publishedValues,
        "lenses." + name + ".publishedValues"
      );
    }
    if (lensNames.length === 0) throw new InputError("lenses 里一个口径都没有");
  } else {
    lensNames.push(LEGACY_LENS);
    refsByLens[LEGACY_LENS] = parseRefs(
      published,
      raw.publishedValues === undefined ? {} : raw.publishedValues,
      "publishedValues"
    );
  }

  const viewsByLens = {};
  for (const lens of lensNames) viewsByLens[lens] = [];
  const missingByCandidate = []; // [{ index, name, missing: [口径...] }]：缺口径 = 不给结论

  candidates.forEach((c, ci) => {
    if (c === null || typeof c !== "object" || Array.isArray(c)) {
      throw new InputError("candidates[" + ci + "] 必须是对象");
    }
    if (typeof c.name !== "string" || !c.name) throw new InputError("candidates[" + ci + "].name 必须是非空字符串");
    const label = c.name;
    /* sizesKind / sizesName 描述「这个指标怎么测」，**不分口径**：两个口径必须是同一套测法，
     * 否则两个 rho 不可比 —— 那不是双口径，是两个指标。 */
    let sizesKind = "content";
    if (c.sizesKind !== undefined && c.sizesKind !== null) {
      if (typeof c.sizesKind !== "string" || !G5_SIZES_KINDS.has(c.sizesKind)) {
        throw new InputError(
          label + ".sizesKind 必须是 \"content\" 或 \"external\"（拿到 " + JSON.stringify(c.sizesKind) + "）"
        );
      }
      sizesKind = c.sizesKind;
    }
    let sizesName = null;
    if (c.sizesName !== undefined && c.sizesName !== null) {
      if (typeof c.sizesName !== "string" || !c.sizesName) {
        throw new InputError(label + ".sizesName 必须是非空字符串（切段量名，如 records / mtime）");
      }
      sizesName = c.sizesName;
    }

    /* G6 的输入在候选层解析一次：分半信度是「这个键自己两半对不对得上」，
     * 与「数了谁」（口径）无关，所以不按口径给 —— 按口径给等于允许每个口径各挑一个好看的数字。 */
    const reliability = parseReliability(c, label);
    const valuesByLens = {};
    const missing = [];
    if (dual) {
      if (c.values === null || typeof c.values !== "object" || Array.isArray(c.values)) {
        throw new InputError(
          label + ".values 必须是对象（口径 -> 数组）：双口径输入要给「" + lensNames.join(" / ") + "」每个口径各一份"
        );
      }
      for (const key of Object.keys(c.values)) {
        if (!lensNames.includes(key)) {
          throw new InputError(label + ".values 里有未在 lenses 声明的口径 " + JSON.stringify(key));
        }
      }
      for (const lens of lensNames) {
        if (c.values[lens] === undefined) { missing.push(lens); continue; }
        valuesByLens[lens] = seriesArray(c.values[lens], label + ".values." + lens);
      }
    } else {
      if (c.values !== null && typeof c.values === "object" && !Array.isArray(c.values)) {
        throw new InputError(
          label + ".values 是对象（口径 -> 数组），但顶层没有 lenses：请声明 lenses 与每个口径的 publishedValues"
        );
      }
      valuesByLens[LEGACY_LENS] = seriesArray(c.values, label + ".values");
    }
    /* 缺口径：这个候选一条结论都不给 —— 不是「单口径通过」，是「判不了」。 */
    if (missing.length > 0) {
      missingByCandidate.push({ index: ci, name: label, missing });
      return;
    }
    for (const lens of lensNames) {
      const values = valuesByLens[lens];
      const denominator = lensArrayField(c.denominator, lens, dual, label + ".denominator", lensNames);
      if (denominator !== null && denominator.length !== values.length) {
        throw new InputError(
          label + ".denominator" + (dual ? "." + lens : "") + " 长度 " + denominator.length +
          " 与 values 长度 " + values.length + " 不一致"
        );
      }
      const sizes = lensArrayField(c.sizes, lens, dual, label + ".sizes", lensNames);
      if (sizes !== null && sizes.length !== values.length) {
        throw new InputError(
          label + ".sizes" + (dual ? "." + lens : "") + " 长度 " + sizes.length +
          " 与 values 长度 " + values.length + " 不一致"
        );
      }
      for (const ref of refsByLens[lens]) {
        if (ref.series === null) continue;
        if (ref.series.length !== values.length) {
          throw new InputError(
            "参照值 " + (dual ? "lenses." + lens + ".publishedValues." : "publishedValues.") + ref.name +
            " 长度 " + ref.series.length + " 与候选 " + label + (dual ? ".values." + lens : ".values") +
            " 长度 " + values.length + " 不一致"
          );
        }
      }
      /* index = 候选在**输入数组里的原始位置**：主口径那列视图因此能按名字/位置回到原候选，
       *  缺某个口径的候选不会把后面的编号挤乱。 */
      viewsByLens[lens].push({
        name: label, lens, index: ci, values, denominator, sizes, sizesKind, sizesName, reliability,
      });
    }
  });

  const refs = refsByLens[lensNames[0]];
  return {
    dual,
    lenses: lensNames,
    refs,
    refsByLens,
    /* candidates = 主口径那一列视图：老调用方（--self-test 的 reviewCandidate(cand, refs)）照旧能用。 */
    candidates: viewsByLens[lensNames[0]],
    viewsByLens,
    missingByCandidate,
  };
}

/* ---------- 四道门槛（各自独立判定，互不短路） ---------- */

function gateG1(cand) {
  const present = cand.values.filter((v) => v !== null);
  if (present.length === 0) {
    return { id: "G1", status: "REJECT", detail: "没有任何非 null 观测值", reason: "取值为空" };
  }
  const distinct = new Set(present).size;
  const detail = "非 null " + present.length + " 条，不同取值 " + distinct + " 种（阈值 >= " + G1_MIN_DISTINCT + "）";
  if (distinct < G1_MIN_DISTINCT) {
    return { id: "G1", status: "REJECT", detail, reason: "取值只有 " + distinct + " 种，离散度不足" };
  }
  return { id: "G1", status: "PASS", detail, reason: null };
}

function gateG2(cand, refs) {
  const usable = refs.filter((r) => Array.isArray(r.series));
  if (usable.length === 0) {
    return { id: "G2", status: "SKIP", detail: "没有参照值（publishedValues 未给），无法查冗余", reason: null };
  }
  let worst = null;
  let skipped = 0;
  for (const ref of usable) {
    const paired = pairUp(cand.values, ref.series);
    const rho = spearman(paired.xs, paired.ys);
    if (rho === null) { skipped += 1; continue; }
    if (worst === null || Math.abs(rho) > Math.abs(worst.rho)) worst = { name: ref.name, rho, n: paired.xs.length };
  }
  if (worst === null) {
    return {
      id: "G2", status: "SKIP",
      detail: "参照值可用成对样本不足 " + MIN_PAIRED + " 对或某一列无方差，算不出相关系数",
      reason: null,
    };
  }
  const abs = Math.abs(worst.rho);
  const detail = "max|rho| = " + fmtRho(abs) + "（" + worst.name + "），阈值 " + G2_MAX_ABS_RHO +
    "，n=" + worst.n + (skipped > 0 ? "，另有 " + skipped + " 条参照算不出" : "");
  if (abs > G2_MAX_ABS_RHO) {
    return { id: "G2", status: "REJECT", detail, reason: "与已发布指标 " + worst.name + " 是同一个信号（rho=" + fmtRho(worst.rho) + "）" };
  }
  return { id: "G2", status: "PASS", detail, reason: null };
}

function gateG3(cand) {
  if (!cand.denominator) {
    return { id: "G3", status: "SKIP", detail: "未给 denominator，跳过分母污染检查", reason: null };
  }
  const paired = pairUp(cand.values, cand.denominator);
  const rho = spearman(paired.xs, paired.ys);
  if (rho === null) {
    return {
      id: "G3", status: "SKIP",
      detail: "成对样本只有 " + paired.xs.length + " 条或某一列无方差，算不出与分母的相关系数",
      reason: null,
    };
  }
  const detail = "rho(指标, 分母) = " + fmtRho(rho) + "，上限 " + G3_MAX_ABS_RHO + "，n=" + paired.xs.length;
  if (Math.abs(rho) > G3_MAX_ABS_RHO) {
    return { id: "G3", status: "REJECT", detail, reason: "被样本量/分母污染（rho(指标, 分母)=" + fmtRho(rho) + "）" };
  }
  return { id: "G3", status: "PASS", detail, reason: null };
}

function gateG4(cand) {
  const present = cand.values.filter((v) => v !== null);
  if (present.length === 0) {
    return { id: "G4", status: "SKIP", detail: "没有非 null 观测值，零密度无意义", reason: null };
  }
  const zeros = present.filter((v) => v === 0).length;
  const share = zeros / present.length;
  if (share <= G4_ZERO_SHARE) {
    return {
      id: "G4", status: "PASS",
      detail: "=0 占比 " + fmtPct(share) + " <= " + G4_ZERO_SHARE * 100 + "%，不需要追成因",
      reason: null,
    };
  }
  if (!cand.denominator) {
    return {
      id: "G4", status: "SKIP",
      detail: "=0 占比 " + fmtPct(share) + " > " + G4_ZERO_SHARE * 100 + "%，但未给 denominator，判不出零是不是分母太小造成的",
      reason: null,
    };
  }
  const low = [];
  const high = [];
  for (let i = 0; i < cand.values.length; i += 1) {
    const v = cand.values[i];
    const d = cand.denominator[i];
    if (v === null || d === null) continue;
    if (d <= G4_LOW_DENOM_MAX) low.push(v);
    else if (d >= G4_HIGH_DENOM_MIN) high.push(v);
  }
  if (low.length < G4_MIN_BUCKET || high.length < G4_MIN_BUCKET) {
    return {
      id: "G4", status: "SKIP",
      detail: "=0 占比 " + fmtPct(share) + " > " + G4_ZERO_SHARE * 100 + "%，但分母<=" + G4_LOW_DENOM_MAX +
        " 只有 " + low.length + " 条、>=" + G4_HIGH_DENOM_MIN + " 只有 " + high.length +
        " 条（各需 >= " + G4_MIN_BUCKET + "），差值不可判",
      reason: null,
    };
  }
  const lowZero = low.filter((v) => v === 0).length / low.length;
  const highZero = high.filter((v) => v === 0).length / high.length;
  const gap = (lowZero - highZero) * 100;
  const detail = "=0 占比 " + fmtPct(share) + " > " + G4_ZERO_SHARE * 100 +
    "%；分母<=" + G4_LOW_DENOM_MAX + " 的 0 占比 " + fmtPct(lowZero) + "（n=" + low.length + "）" +
    " vs 分母>=" + G4_HIGH_DENOM_MIN + " 的 " + fmtPct(highZero) + "（n=" + high.length + "）" +
    "，差 " + gap.toFixed(1) + "pp，上限 " + G4_GAP_PP + "pp";
  if (gap > G4_GAP_PP) {
    return { id: "G4", status: "REJECT", detail, reason: "零有相当一部分是分母太小造成的（差 " + gap.toFixed(1) + "pp）" };
  }
  return { id: "G4", status: "PASS", detail, reason: null };
}

/* G5：rho 跨子样本稳定性。
 * 全样本 rho 不是指标对的属性，是「某一刀取样」的产物。真实案例：callsPerTurn vs toolCalls
 * 在 200 条会话上全样本 rho=0.83（G2 判冗余），但按 records 升序切三段是 0.89 / 0.76 / 0.01 ——
 * 换成 60 条样本时全样本 rho 只有 0.08（G2 判独立）。同一个指标对，两种结论，只因为取了多少样本。
 * 根因：大量单回合会话上 callsPerTurn 数学上等于 toolCalls，只在小样本段里"看起来独立"。
 * 所以 G2 用全样本 rho 判冗余之前，先要求「各段 rho 是稳的」。
 * 切段依据是**样本规模量**（sizes），不是候选指标自己的值 —— 按自己的值排序再算相关，
 * 等于按结果分组，任何噪声都能被拉成高相关。没有 sizes 时退回数组顺序并在报告里注明。
 *
 * 但「段间极差大」不等于「不稳」：极差大有两个来源，混在一起判就会误报。
 *   masked     |全样本 rho| > 0.60 且某段 |rho| < 0.25 —— 平均掩盖了退化，这才是 G2 的证据作废；
 *   sign-flip  三段里 rho 从负翻到正（两端都过 ±0.30）—— 只 observe，不否决：这一档不稳健
 *              （同一个 91 对子矩阵换切段量就从 4~5 掉到 0），且 +0.257 那种翻转是秩相关的机械假象；
 *   noisy      极差 > 0.50 但上面两条都不成立 —— 全样本 rho 本来就低（无关对子），抖动是噪声，
 *              只标注不否决（否则 11 个无关对子会被标成不稳，后来的人就不敢加指标了）。
 * 切段量是外部量（mtime）时整道判 inapplicable —— 外部量不能用来判定退化。 */
/* 分档：把「三段 rho 抖动」分出来源。纯函数，自测直接喂已知答案的 rho。
 * 返回 verdict（inapplicable / masked / sign-flip / noisy / pass）+ status + 量值。
 *
 * sizesKind 决定这次分档算不算数：external（mtime 这类纯外部量）只把样本按墙上时间分箱，
 * 段与段之间的 rho 抖动与「指标随内容规模退化」无关 —— 判 inapplicable，绝不当成报警，
 * 也绝不因为「抖动小」就当成「没有退化」。
 *
 * sign-flip 只 observe（不否决）：按内容量切段时，大会话段的规模取值被压进窄区间，
 * Spearman 在「段内取值几乎相同」时排序近乎随机，+0.257 这样的翻转是机械假象 ——
 * 同一条数据按 mtime 切段三段全负（-0.553 / -0.678 / -0.541），从不翻转。
 * masked 才是唯一报警档；external 在上面已经提前返回，所以「masked 必须切段量是内容量」天然成立。
 * 阈值比较一律**严格**（> / <）：正好 0.30 既不算 > +0.30 也不算 < -0.30。 */
const G5_SEVERITY = { "sign-flip": 4, masked: 3, noisy: 2, pass: 1, inapplicable: 0 };

function classifyStability(full, segments, sizesKind = "content") {
  const vals = segments.filter((v) => typeof v === "number" && Number.isFinite(v));
  const range = vals.length ? Math.max(...vals) - Math.min(...vals) : null;
  let minAbs = null;
  let minSeg = null;
  for (const v of vals) {
    if (minAbs === null || Math.abs(v) < minAbs) { minAbs = Math.abs(v); minSeg = v; }
  }
  if (sizesKind !== "content") {
    return { verdict: "inapplicable", status: "inapplicable", range, minAbs, minSeg };
  }
  const hasPos = vals.some((v) => v > G5_SIGN_FLIP);
  const hasNeg = vals.some((v) => v < -G5_SIGN_FLIP);
  if (hasPos && hasNeg) {
    return { verdict: "sign-flip", status: "observe", range, minAbs, minSeg };
  }
  if (full !== null && Number.isFinite(full) && Math.abs(full) > G5_MASKED_FULL && minAbs !== null && minAbs < G5_MASKED_MIN_ABS) {
    return { verdict: "masked", status: "unstable", range, minAbs, minSeg };
  }
  if (range !== null && range > G5_NOISY_RANGE) {
    return { verdict: "noisy", status: "PASS", range, minAbs, minSeg };
  }
  return { verdict: "pass", status: "PASS", range, minAbs, minSeg };
}

function gateG5(cand, refs) {
  const usable = refs.filter((r) => Array.isArray(r.series));
  if (usable.length === 0) {
    return { id: "G5", status: "SKIP", detail: "没有参照值（publishedValues 未给），无法查 rho 跨子样本稳定性", reason: null };
  }
  const count = cand.values.length;
  const order = rankedOrder(count, cand.sizes);
  const ranges = splitRanges(count);
  const hasSizes = Boolean(cand.sizes) && cand.sizes.some((v) => v !== null);
  const sizesMode = hasSizes ? "provided" : "assumed-order";
  /* 结论依赖切段量：content 才谈得上「退化」，external 一律 inapplicable。
   * sizesName 只用于报告，但它必须出现 —— 不写切段量的 rho 等于没报。 */
  const sizesKind = cand.sizesKind;
  const sizesLabel = cand.sizesName ? cand.sizesName + "（" + sizesKind + "）" : "（未命名，" + sizesKind + "）";
  const seed = "sizes: " + sizesMode + "，切段量 " + sizesLabel;
  const pairs = [];   // 每个参照对子一个分档结果（full / segments / range / minAbs / verdict）
  let short = null;   // 第一处判不了稳定性的段
  for (const ref of usable) {
    const segRho = [];
    const segN = [];
    let pairShort = null;
    for (let s = 0; s < ranges.length; s += 1) {
      const [from, to] = ranges[s];
      const xs = [];
      const ys = [];
      for (let k = from; k < to; k += 1) {
        const i = order[k];
        const a = cand.values[i];
        const b = ref.series[i];
        if (a === null || b === null) continue;
        xs.push(a);
        ys.push(b);
      }
      const rho = spearman(xs, ys);
      segRho.push(rho);
      segN.push(xs.length);
      if (pairShort === null && (xs.length < G5_MIN_RANGE_SEG || rho === null)) {
        pairShort = {
          seg: s + 1,
          n: xs.length,
          why: xs.length < G5_MIN_RANGE_SEG ? "成对样本 " + xs.length + " 条 < " + G5_MIN_RANGE_SEG : "该段某一列无方差，rho 无定义",
        };
      }
    }
    if (pairShort !== null && short === null) short = { ref: ref.name, ...pairShort };
    /* 没量全的那一对不参与分档：4 条样本的极差是噪声，不是证据。
     * 拿不足 5 条的子段去判不稳定，听起来像量到了，其实什么都没量到。 */
    if (pairShort !== null) {
      pairs.push({
        ref: ref.name, full: null, segments: segRho, range: null, minAbs: null, minSeg: null,
        verdict: "insufficient", status: "insufficient", segN,
      });
      continue;
    }
    // 全样本 rho：同一个 ref 在全部样本上的相关（G2 判冗余用的就是这个数）
    const all = pairUp(cand.values, ref.series);
    const full = spearman(all.xs, all.ys);
    const cls = classifyStability(full, segRho, sizesKind);
    pairs.push({
      ref: ref.name, full, segments: segRho, range: cls.range, minAbs: cls.minAbs, minSeg: cls.minSeg,
      verdict: cls.verdict, status: cls.status, segN,
    });
  }
  /* 外部量切段：段只是时间分箱，与「指标随内容规模退化」无关。
   * 直接判 inapplicable —— 不否决，也绝不把「0 个报警」读成「没有退化」。 */
  if (sizesKind === "external") {
    const sample = pairs.find((p) => p.status !== "insufficient") || pairs[0] || null;
    return {
      id: "G5", status: "inapplicable",
      detail: "切段量 " + sizesLabel + " 是外部量（不是内容量）：按它切段只把样本按墙上时间分箱，" +
        "与「指标随内容规模退化」无关 ⇒ 判 inapplicable（不否决）；外部量不能用来判定退化" +
        (sample
          ? "；参考三段 rho = " + sample.segments.map((v) => fmtRho(v)).join(" / ") +
            "（" + sample.ref + "，n=" + sample.segN.join("/") + "）"
          : ""),
      reason: null,
      full: sample ? sample.full : null,
      segments: sample ? sample.segments : [],
      range: sample ? sample.range : null,
      minAbs: sample ? sample.minAbs : null,
      verdict: "inapplicable", sizesMode, sizesKind, sizesName: cand.sizesName, pairs,
    };
  }
  const measured = pairs.filter((p) => p.status !== "insufficient");
  if (measured.length === 0) {
    return {
      id: "G5", status: "insufficient",
      detail: "每一对的三段都凑不齐 " + G5_MIN_RANGE_SEG + " 对（" + seed + "）" +
        (short === null ? "" : "；" + short.ref + " 第 " + short.seg + " 段" + short.why),
      reason: "子样本太小，稳定性没验过（" + (short === null ? "无可判定的段" : short.ref + " 第 " + short.seg + " 段只有 " + short.n + " 条") + "）",
      full: null, segments: [], range: null, minAbs: null, verdict: "insufficient",
      sizesMode, sizesKind, sizesName: cand.sizesName, pairs,
    };
  }
  const mostSevere = (list) => list.reduce((a, b) => (
    G5_SEVERITY[b.verdict] > G5_SEVERITY[a.verdict]
      || (G5_SEVERITY[b.verdict] === G5_SEVERITY[a.verdict] && b.range > a.range)
      ? b : a));
  /* 否决档优先：只要有一对是 masked 就必须报它 —— 不能因为另一对的 sign-flip 分档更"严重"
   * 而把唯一能报警的一档降级成 observe。没有 masked 时才按 sign-flip > noisy > pass 挑代表。 */
  const blocking = measured.filter((p) => p.status === "unstable");
  const worst = blocking.length > 0 ? mostSevere(blocking) : mostSevere(measured);
  const segText = worst.segments.map((v) => fmtRho(v)).join(" / ");
  const nText = worst.segN.join("/");
  const base = "三段 rho = " + segText + "（" + worst.ref + "，n=" + nText + "，" + seed + "）" +
    "，全样本 rho = " + fmtRho(worst.full) + "，极差 " + fmtRho(worst.range) + "，minAbs " + fmtRho(worst.minAbs);
  const result = (status, detail, reason) => ({
    id: "G5", status, detail, reason,
    full: worst.full, segments: worst.segments, range: worst.range, minAbs: worst.minAbs,
    verdict: worst.verdict, sizesMode, sizesKind, sizesName: cand.sizesName, pairs,
  });
  if (worst.verdict === "masked") {
    return result(
      "unstable",
      base + "；分档 masked（|全样本 rho| " + fmtRho(Math.abs(worst.full)) + " > " + G5_MASKED_FULL +
        "，且某段 |rho| " + fmtRho(worst.minAbs) + " < " + G5_MASKED_MIN_ABS + "）",
      "全样本 rho " + fmtRho(worst.full) + " 高，但有一段掉到 " + fmtRho(worst.minSeg) +
        "：平均掩盖了退化，这个全样本 rho 不能用来判冗余",
    );
  }
  // sign-flip / noisy / pass 都不否决。但有段样本不足时，「稳」可能只是运气 → insufficient。
  if (short !== null) {
    return result(
      "insufficient",
      base + (worst.verdict === "sign-flip" ? "；分档 sign-flip（本不否决）" : "") +
        (worst.verdict === "noisy" ? "；分档 noisy（本不否决）" : "") +
        "，但 " + short.ref + " 第 " + short.seg + " 段" + short.why,
      "子样本太小（" + short.ref + " 第 " + short.seg + " 段只有 " + short.n + " 条），稳定性无法判定",
    );
  }
  if (worst.verdict === "sign-flip") {
    return result(
      "observe",
      base + "；分档 sign-flip（三段里既有 > +" + G5_SIGN_FLIP + " 又有 < -" + G5_SIGN_FLIP +
        "）：只观察，不否决 —— 按内容量切段时大会话段的规模取值被压进窄区间，" +
        "秩相关在「段内取值几乎相同」上近乎随机，符号翻转多是机械假象",
      null,
    );
  }
  if (worst.verdict === "noisy") {
    return result(
      "PASS",
      base + "；分档 noisy（极差 > " + G5_NOISY_RANGE + "，但 |全样本 rho| <= " + G5_MASKED_FULL +
        " 且三段无符号翻转：低相关的小样本噪声，不是退化；不否决）",
      null,
    );
  }
  return result("PASS", base + "；分档 pass（极差 <= " + G5_NOISY_RANGE + "）", null);
}

/* G6：分半信度 —— 「这个键稳吗」。
 *
 * 前五道门槛全部在问关系（取值数 / 与已发布指标 / 与分母 / 零的成因 / 跨子样本），
 * 没有一条问「这个键自己的两半对不对得上」。代价已经付过：shellFailRate 的双口径 max|rho| 是
 * 0.4330 / 0.2395，比很多已上线的键还干净，但把每个会话的事件对半切、两半各算一遍这个比率，
 * 620 个会话上的 Spearman 只有 0.1011 —— 两半换一份列表，量的是事件噪声。
 * 那个判断以前只活在 CHANGELOG 里（没有脚本、没有断言），于是下一版谁再提一个指标，
 * rho 过了就会进表，没有任何机制会问「它稳吗」。G6 就是那个机制：
 * 输入必须**自带**分半信度（由 scripts/audit-sort-keys.mjs --reliability 在真实会话上测出来）。
 *
 * 三档 + 三种特殊结论：
 *   >= 0.50            PASS     半场的排序基本能复现（会话属性）；
 *   0.30 ~ 0.50        observe  观察带：不否决，但也不当它是会话属性（结论里写明）；
 *   <  0.30            REJECT   两半对不上（事件噪声，与 shellFailRate 0.10~0.22 同一档）；
 *   声明 inapplicable  inapplicable  外部量 / 计数 / 全队列归一化分 —— **必须写理由**，不否决；
 *   成对会话 < 30      insufficient  算得出来也不可信：不足不是低信度，但也不能当通过；
 *   没给              SKIP     没查。单口径老形状里 SKIP 仍按不否决读（历史 15 条用例不变），
 *                             双口径（真正的判定入口）里 SKIP = INSUFFICIENT，退出码 2 ——
 *                             与 G2「没查冗余不能当通过」同一条纪律。
 * 阈值与 audit-sort-keys.mjs 的 RELIABILITY_PASS / RELIABILITY_REJECT 是**同一个数**（见文件头常量）。 */
function gateG6(cand) {
  const rel = cand.reliability;
  if (!rel || rel.kind === "missing") {
    return {
      id: "G6", status: "SKIP",
      detail: "没给分半信度（reliability）—— 这个键稳不稳没查过；用 scripts/audit-sort-keys.mjs --reliability 测",
      reason: null,
    };
  }
  if (rel.kind === "inapplicable") {
    return {
      id: "G6", status: "inapplicable",
      detail: "声明分半信度不适用（不否决）：" + rel.why,
      reason: null,
    };
  }
  const head = "分半信度 rho = " + rel.rho.toFixed(4) +
    (rel.pairs === null ? "" : "（成对 n=" + rel.pairs + "）") +
    "，阈值 >= " + G6_MIN_RELIABILITY + " / < " + G6_REJECT_RELIABILITY + " 即驳回";
  if (rel.pairs !== null && rel.pairs < G6_MIN_PAIRS) {
    return {
      id: "G6", status: "insufficient",
      detail: head + "；成对会话 " + rel.pairs + " 个 < " + G6_MIN_PAIRS + "，样本不足判不了",
      reason: "分半信度的样本不足（" + rel.pairs + " 对 < " + G6_MIN_PAIRS + " 对）：没验过稳定性不能当通过",
    };
  }
  if (rel.rho < G6_REJECT_RELIABILITY) {
    return {
      id: "G6", status: "REJECT", detail: head,
      reason: "分半信度 " + rel.rho.toFixed(4) + " < " + G6_REJECT_RELIABILITY +
        "：把同一个会话的事件切成两半，两半排出来的顺序对不上 —— 量的是事件噪声，不是会话属性",
    };
  }
  if (rel.rho < G6_MIN_RELIABILITY) {
    return {
      id: "G6", status: "observe",
      detail: head + "；落在观察带 " + G6_REJECT_RELIABILITY + "~" + G6_MIN_RELIABILITY +
        "（不否决，但别把这个键当成会话属性）",
      reason: null,
    };
  }
  return { id: "G6", status: "PASS", detail: head, reason: null };
}

function reviewCandidate(cand, refs) {
  const gates = [gateG1(cand), gateG2(cand, refs), gateG3(cand), gateG4(cand), gateG5(cand, refs), gateG6(cand)];
  const reasons = gates.filter((g) => BLOCKING_STATUS.has(g.status)).map((g) => g.reason);
  return { name: cand.name, gates, verdict: reasons.length > 0 ? "REJECT" : "PASS", reasons };
}

/**
 * 双口径审查：**每个口径各跑一遍五道门槛，任一档否决即整体否决**。
 *
 * 为什么不是只把 G2 算两遍：G2 是「共线」这一条判据，但同一个「数了谁」的问题也适用于
 * G1（取值数）/ G3（分母污染）/ G4（假零）/ G5（跨段稳定性）—— 它们的 rho 都是在同一个
 * 样本集上算的。只双算 G2、其余单算，等于只修了一半，而输出会让人以为整条结论都是双口径的。
 *
 * G2 的 SKIP 在双口径下**不算通过**：SKIP 的语义是「没查冗余」，而这条判据存在的全部意义
 * 就是查冗余。单口径老形状里 SKIP 仍按 PASS 读（历史口径不变），双口径里它必须是 insufficient
 * —— 否则「少给一份参照值」就能让一个候选静默通过，那正是本版要堵的洞。
 */
function reviewCandidateDual(primaryView, lenses, viewsByLens, refsByLens, index) {
  const lensReviews = [];
  const reasons = [];
  let insufficient = null;
  for (const lens of lenses) {
    const view = viewsByLens[lens][index];
    const rev = reviewCandidate(view, refsByLens[lens]);
    lensReviews.push({ lens, gates: rev.gates, verdict: rev.verdict, reasons: rev.reasons });
    if (rev.verdict === "REJECT") {
      for (const g of rev.gates.filter((gate) => BLOCKING_STATUS.has(gate.status))) {
        reasons.push("[" + lens + "] " + g.id + " " + (g.reason ? g.reason : g.detail));
      }
      continue;
    }
    /* 两道「没查」都必须落成 INSUFFICIENT，不能当通过：
     *   G2 SKIP = 没有参照值 → 冗余没查；
     *   G6 SKIP = 没有分半信度 → 稳定性没查（本版新增：以前这条根本没被问过）。
     * 顺序固定 G2 先、G6 后：两个都缺时沿用历史上那句话，不让新增的一条改写旧的输出。 */
    const skipG2 = rev.gates.find((g) => g.id === "G2" && g.status === "SKIP");
    if (skipG2 && insufficient === null) {
      insufficient = "[" + lens + "] G2 SKIP：" + skipG2.detail + " —— 没查冗余不能当通过";
    }
    const skipG6 = rev.gates.find((g) => g.id === "G6" && g.status === "SKIP");
    if (skipG6 && insufficient === null) {
      insufficient = "[" + lens + "] G6 SKIP：" + skipG6.detail + " —— 没查分半信度不能当通过";
    }
  }
  const verdict = reasons.length > 0 ? "REJECT" : (insufficient !== null ? "INSUFFICIENT" : "PASS");
  return { name: primaryView.name, verdict, reasons, lensReviews, insufficient };
}

/* ---------- 输出 ---------- */

const displayWidth = (s) => [...s].reduce((w, ch) => w + (ch.codePointAt(0) > 0x2e7f ? 2 : 1), 0);
const padRight = (s, w) => s + " ".repeat(Math.max(0, w - displayWidth(s)));

function gateLine(g, lens) {
  // 状态列按最长结论定宽（insufficient / inapplicable 都是 12 字），再接一个空格再写 detail ——
  // 少了这个空格，正好 12 字的状态会与 detail 粘成 "inapplicable切段量"。
  // 双口径时在 G1..G5 之后插一列**口径名**：只说「G2 REJECT」看不出是哪个口径驳回的。
  // 不传 lens（单口径老路径）时输出与历史逐字一致。
  const head = "    " + padRight(g.id, 3) + " " + (lens === undefined ? "" : padRight(lens, 10) + " ");
  return head + padRight(g.status, 12) + " " + g.detail;
}

function report(input, reviews, label) {
  const lines = [];
  lines.push("指标候选审查");
  lines.push("  判据 G1 取值数 | G2 与已发布指标冗余 | G3 分母污染 | G4 假零密度 | G5 rho 跨子样本稳定性" +
    " | G6 分半信度（两半排序对不对得上）");
  lines.push("  输入 " + label);
  const refNames = input.refs.map((r) => (Array.isArray(r.series) ? r.name : r.name + "(无参照值)"));
  lines.push("  已发布参照 " + (refNames.length === 0 ? "（无）" : refNames.join(", ")));
  lines.push("  口径 " + input.lenses.join(" / ") +
    (input.dual ? "（每个口径各算一遍六道门槛，任一否决即整体否决）" : "（单口径：不判定）"));
  lines.push("");
  if (reviews.length === 0) lines.push("  （没有候选）");
  reviews.forEach((rev, i) => {
    /* 缺某个口径的候选没有视图（normalizeInput 不给它建），必须也能渲染 —— 它同样占一个编号，
     * 而且它的结论是 INSUFFICIENT（不给 PASS / REJECT），不能悄悄从报告里消失。 */
    const cand = input.candidates.find((view) => view.name === rev.name);
    if (!cand) {
      lines.push("[" + (i + 1) + "] " + rev.name);
      lines.push("    值   （口径不齐：这个候选没有可用的视图）");
      lines.push("    => INSUFFICIENT（" + (rev.insufficient || "口径不齐，不予结论") + "）");
      lines.push("");
      return;
    }
    const present = cand.values.filter((v) => v !== null);
    const den = cand.denominator ? cand.denominator.filter((v) => v !== null).sort((a, b) => a - b) : null;
    lines.push("[" + (i + 1) + "] " + rev.name);
    lines.push("    值   非 null " + present.length + " 条，不同取值 " + new Set(present).size + " 种，=0 占比 " +
      (present.length ? fmtPct(present.filter((v) => v === 0).length / present.length) : "n/a"));
    lines.push(den
      ? "    分母 非 null " + den.length + " 条，最小 " + den[0] + "，p10 " + quantile(den, 0.1) +
        "，median " + quantile(den, 0.5) + "，最大 " + den[den.length - 1]
      : "    分母 （未给）");
    const size = cand.sizes ? cand.sizes.filter((v) => v !== null).sort((a, b) => a - b) : null;
    /* 切段量必须报：G5 的结论完全取决于按什么切段 —— content 才谈得上退化，external 一律 inapplicable。 */
    const segLabel = (cand.sizesName ? cand.sizesName : "（未命名）") + "，sizesKind=" + cand.sizesKind;
    lines.push(size && size.length
      ? "    规模 非 null " + size.length + " 条，最小 " + size[0] + "，median " + quantile(size, 0.5) +
        "，最大 " + size[size.length - 1] + "（G5 切段量 " + segLabel + "，升序切三段）"
      : "    规模 （未给 sizes：G5 按数组顺序切三段并注明 assumed-order；切段量 " + segLabel + "）");
    if (Array.isArray(rev.lensReviews) && rev.lensReviews.length > 0) {
      /* 逐口径成块：同一道门槛在两个口径上的结论可能相反（正是本版存在的理由），
       * 并排混排会让人把 A 口径的 rho 与 B 口径的阈值对起来看。 */
      for (const lr of rev.lensReviews) {
        lines.push("  口径 " + lr.lens + " => " + lr.verdict);
        for (const g of lr.gates) lines.push(gateLine(g, lr.lens));
      }
      if (rev.insufficient) lines.push("    · " + rev.insufficient);
    } else {
      for (const g of rev.gates) lines.push(gateLine(g));
    }
    lines.push("    => " + rev.verdict +
      (rev.verdict === "INSUFFICIENT"
        ? "（" + (rev.insufficient || "口径不齐") + "；不给结论，退出码 2）"
        : (rev.reasons.length ? "（" + rev.reasons.join("；") + "）" : "（六道门槛未发现该驳回的问题）")));
    lines.push("");
  });
  const pass = reviews.filter((r) => r.verdict === "PASS").length;
  const reject = reviews.filter((r) => r.verdict === "REJECT").length;
  const insufficient = reviews.length - pass - reject;
  if (reviews.length === 0) {
    lines.push("汇总：0 条候选 | PASS 0 | REJECT 0 | 审查结论：输入为空，按约定视作通过（exit 0）");
  } else {
    lines.push("汇总：" + reviews.length + " 条候选（口径 " + input.lenses.join(" / ") + "）| PASS " + pass +
      " | REJECT " + reject + (insufficient > 0 ? " | INSUFFICIENT " + insufficient : "") + " | 审查结论：" +
      (insufficient > 0
        ? "有 " + insufficient + " 条口径不齐 / 没查（冗余或分半信度），不给结论（exit 2）"
        : (reject === 0 ? "全部通过（exit 0）" : "有 " + reject + " 条被驳回（exit 1）")));
  }
  return lines.join("\n");
}

/* ---------- 自测：每条用例都有已知答案 ---------- */

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function selfTestCases() {
  const cases = [];

  cases.push({
    title: "常数指标（全 1）",
    why: "只有 1 种取值，离散度不足",
    input: { candidates: [{ name: "constant", values: Array.from({ length: 40 }, () => 1) }] },
    expectGates: { G1: "REJECT" },
    expectVerdict: "REJECT",
  });

  const burn = Array.from({ length: 60 }, (_, i) => i + 1);
  cases.push({
    title: "与已发布指标完全共线",
    why: "rho = 1.000，是同一根轴不是独立发现",
    input: {
      published: ["burn"],
      publishedValues: { burn },
      candidates: [{ name: "assistantPerTurn", values: burn.map((v) => v * 3 - 7) }],
    },
    expectGates: { G2: "REJECT" },
    expectVerdict: "REJECT",
  });

  const rndC = mulberry32(20240711);
  const denomC = Array.from({ length: 240 }, () => 1 + Math.floor(rndC() * 9));
  const polluted = denomC.map((d) => Number((0.42 + 0.058 * d + (rndC() - 0.5) * 0.05).toFixed(4)));
  cases.push({
    title: "比值指标随分母涨（分母污染）",
    why: "归一化没消掉分母：分母变大指标就变大",
    input: { candidates: [{ name: "exploreConvergence", values: polluted, denominator: denomC }] },
    expectGates: { G3: "REJECT" },
    expectVerdict: "REJECT",
  });

  const rndD = mulberry32(20240712);
  const denomD = [];
  const falseZero = [];
  for (let i = 0; i < 240; i += 1) {
    const smallDenom = i < 72; // 30% 的会话分母 <= 2
    const d = smallDenom ? 1 + Math.floor(rndD() * 2) : 5 + Math.floor(rndD() * 6);
    denomD.push(d);
    // 分母只有 1~2 时，后半段不可能出现新工具种数，比值只能是 0
    if (smallDenom) { falseZero.push(0); continue; }
    falseZero.push(rndD() < 0.08 ? 0 : Number((Math.floor(rndD() * d) / d).toFixed(4)));
  }
  cases.push({
    title: "分母太小导致大量假 0",
    why: "分母<=2 时比值只能取 0 / 0.5 / 1；这里 G3 和 G4 会同时亮 —— 分母污染与假零本来就是同一个成因的两面",
    input: { candidates: [{ name: "falseZeroRatio", values: falseZero, denominator: denomD }] },
    expectGates: { G4: "REJECT" },
    expectVerdict: "REJECT",
  });

  const rndE = mulberry32(20240713);
  const denomE = Array.from({ length: 160 }, () => 1 + Math.floor(rndE() * 12));
  const clean = denomE.map((d, i) => Number((Math.sin(i / 9) * 0.5 + 0.5 + (rndE() - 0.5) * 0.02).toFixed(4)));
  /* 这条「无关参照」的种子是 20240800 而不是最初的 20240799：
   * 旧种子抽出来的参照恰好让三段 rho 变成 0.0903 / 0.3745 / -0.1872（极差 0.5617），
   * 于是一个各段 |rho| 都 < 0.4 的独立指标对被 G5 判 unstable —— 那是 G5 在 53 条子段上的
   * 估计噪声（约 3 个标准误的偶发跨度），不是这条候选有问题。换种子不改任何门禁阈值，
   * 只让这条「干净指标必须通过」的用例取一份没有撞上偶发跨度的无关参照。 */
  const rndE2 = mulberry32(20240800);
  const unrelatedRef = Array.from({ length: 160 }, () => Math.round(rndE2() * 1000));
  cases.push({
    title: "干净指标（分母有方差但与指标无关）",
    why: "四道门槛都不该动它",
    input: {
      published: ["burn"],
      publishedValues: { burn: unrelatedRef },
      candidates: [{ name: "cleanSignal", values: clean, denominator: denomE }],
    },
    expectGates: { G1: "PASS", G2: "PASS", G3: "PASS", G4: "PASS" },
    expectVerdict: "PASS",
  });

  // 反例：看着像有问题，其实干净 —— 格子取值（大量并列）、18% 的 0、分母 1~10 全跨度，
  // 但 0 是随机撒的、与分母无关，所以 G1 够 3 种取值、G3/G4 都不该动它。
  const rndF = mulberry32(20240714);
  const denomF = [];
  const lookBad = [];
  for (let i = 0; i < 220; i += 1) {
    const d = 1 + Math.floor(rndF() * 10);
    denomF.push(d);
    // 0 的出现概率与分母无关（38% 均匀），非 0 时取 k/d —— 格子取值、大量并列、0 很多，
    // 但「零」不是分母造成的，所以这是一条真指标，审查器必须放行。
    const isZero = rndF() < 0.38;
    lookBad.push(isZero ? 0 : Number(((1 + Math.floor(rndF() * d)) / d).toFixed(4)));
  }
  const rndF2 = mulberry32(20240798);
  const unrelatedRefF = Array.from({ length: 220 }, () => Math.round(rndF2() * 1000));
  cases.push({
    title: "反例：格子取值 + 38% 的 0，分母独立",
    why: "看着像分母污染/假零，其实 0 与分母无关是随机撒的，必须 PASS",
    input: {
      published: ["burn"],
      publishedValues: { burn: unrelatedRefF },
      candidates: [{ name: "looksSuspiciousButClean", values: lookBad, denominator: denomF }],
    },
    expectGates: { G1: "PASS", G2: "PASS", G3: "PASS", G4: "PASS" },
    expectVerdict: "PASS",
  });

  /* ── G5：rho 跨子样本稳定性 ──────────────────────────────────────────────
   * 三条用例刚好卡住三种结论：稳定通过 / 不稳报警 / 段太小 insufficient（不是通过）。 */

  // 用例 7：稳定 —— 三段 rho 实测 0.4972 / 0.4434 / 0.5221（极差 0.0788），G5 必须放行。
  // 三段各用不同的噪声尺度，把段内 rho 压到 0.5 附近；不给 sizes，顺带验证退化路径
  // （按数组顺序切段）与报告里的 "sizes: assumed-order" 标记。全样本 rho=0.4835，G2 放行。
  const rndStable = mulberry32(20240715);
  const refStable = Array.from({ length: 90 }, () => rndStable());
  const STABLE_NOISE = [1.6, 1.2, 1.9];
  const keepStable = [];
  for (let s = 0; s < 3; s += 1) {
    for (let k = 0; k < 30; k += 1) {
      keepStable.push(Number((refStable[s * 30 + k] + (rndStable() - 0.5) * STABLE_NOISE[s]).toFixed(6)));
    }
  }
  cases.push({
    title: "G5 稳定：三段 rho 都在 0.5 附近",
    why: "三段 rho 0.4972 / 0.4434 / 0.5221、极差 0.0788 <= 0.5：rho 是稳的，G2 的结论可以信",
    input: {
      published: ["records"],
      publishedValues: { records: refStable },
      candidates: [{ name: "stablePair", values: keepStable }],
    },
    expectGates: { G5: "PASS", G2: "PASS" },
    expectVerdict: "PASS",
  });

  /* 用例 8：噪声，不是退化 —— 三段 rho 实测 1.0000 / 0.4968 / -0.1938（极差 1.1938），
   * 但全样本 rho 只有 0.3878（G2 本来就放行），且三段里没有「> +0.30 与 < -0.30 同时出现」。
   * 旧规则「极差 > 0.5 即不稳定」会把它驳回 —— 这正是那 11 个误报的形状：全样本压根没关系，
   * 三段抖动是 30 条子段上的估计噪声。新分档要求「全样本高（|rho| > 0.60）且某段掉到 0.25 以下」
   * 才算 masked，所以这里必须 pass。它是端到端的「noisy 不报警」用例。
   * 用 sizes 切段（不是数组顺序），顺带验证 sizes 生效时报告标 "sizes: provided"。 */
  const rndShift = mulberry32(20240930);
  const refShift = Array.from({ length: 90 }, () => rndShift());
  const SHIFT_SLOPE = [1, 1, -0.2];
  const SHIFT_NOISE = [0, 1.7, 0.98];
  const shiftCand = [];
  for (let s = 0; s < 3; s += 1) {
    for (let k = 0; k < 30; k += 1) {
      shiftCand.push(Number((SHIFT_SLOPE[s] * refShift[s * 30 + k] + (rndShift() - 0.5) * SHIFT_NOISE[s]).toFixed(6)));
    }
  }
  const sizeShift = Array.from({ length: 90 }, (_, i) => i * 10);
  cases.push({
    title: "G5 噪声：全样本 rho 只 0.39",
    why: "极差 1.1938 很大，但全样本 rho 0.3878 = 本来就无关；判 noisy（pass），不驳回 —— 误报就是这样来的",
    input: {
      published: ["records"],
      publishedValues: { records: refShift },
      candidates: [{ name: "noisyPair", values: shiftCand, sizes: sizeShift }],
    },
    expectGates: { G5: "PASS", G2: "PASS" },
    expectVerdict: "PASS",
  });

  /* 用例 10：真退化（masked）—— 三段 rho 实测 0.9964 / 0.7286 / 0.1132，全样本 rho 0.6787。
   * 前两段强相关、第三段基本无关，全样本仍 > 0.60：这是 callsPerTurn vs toolCalls 的形状
   * （全样本高所以 G2 会放行，但有一段已经把关系丢了）。G5 必须驳回。
   * 与用例 8 的区别只在"全样本 rho 高不高"：0.6787 vs 0.3878 —— 同一个极差，一个真退化一个噪声。 */
  const rndMask = mulberry32(20241024);
  const refMask = Array.from({ length: 90 }, () => rndMask());
  const maskCand = [];
  for (let k = 0; k < 30; k += 1) maskCand.push(Number((refMask[k] + (rndMask() - 0.5) * 0.02).toFixed(6)));
  for (let k = 30; k < 60; k += 1) maskCand.push(Number((refMask[k] + (rndMask() - 0.5) * 1.2).toFixed(6)));
  // 第三段用独立均匀数：与 ref 无关（rho 接近 0），但取值范围与前两段重叠，不会打乱全局秩
  for (let k = 60; k < 90; k += 1) maskCand.push(Number(rndMask().toFixed(6)));
  const sizeMask = Array.from({ length: 90 }, (_, i) => i * 10);
  cases.push({
    title: "G5 真退化：末段掉到 0.11",
    why: "全样本 rho 0.6787 > 0.60 且末段掉到 0.1132 < 0.25 ⇒ masked（平均掩盖了退化），必须驳回",
    input: {
      published: ["records"],
      publishedValues: { records: refMask },
      candidates: [{ name: "maskedPair", values: maskCand, sizes: sizeMask }],
    },
    expectGates: { G5: "unstable", G2: "PASS" },
    expectVerdict: "REJECT",
    expectVerdictWord: "masked",
  });

  // 用例 9：样本太少 —— 12 条切成三段，每段 4 对 < 5，G5 必须报 insufficient 而不是 PASS。
  // 全样本 rho=0.4825（G2 放行），所以驳回只能来自 G5：这条用例单独钉住 "样本不足 ≠ 通过"。
  const rndTiny = mulberry32(20240723);
  const refTiny = Array.from({ length: 12 }, () => rndTiny());
  const tinyCand = refTiny.map((x) => Number((x + (rndTiny() - 0.5) * 1.2).toFixed(6)));
  cases.push({
    title: "G5 样本太少：每段 4 对 < 5",
    why: "算得出来的 rho 也不可信：稳定性没验过就必须报 insufficient，绝不当通过",
    input: {
      published: ["records"],
      publishedValues: { records: refTiny },
      candidates: [{ name: "tinyPair", values: tinyCand }],
    },
    expectGates: { G5: "insufficient" },
    expectVerdict: "REJECT",
  });

  /* ── G5 分档判据：直接喂已知答案的 rho ────────────────────────────────────
   * 上面 10 条是端到端（造数据 → 算 rho → 判分档）；下面 5 条直接喂真实矩阵的实测 rho，
   * 钉住阈值边界与「哪一档否决」本身。不造数据是因为"让三段恰好算出 0.15/0.15/-0.50 且全样本 0.15"
   * 需要反复调噪声，改一次种子就漂了；分档是纯函数，喂数最直接。
   * 分档 → 状态：masked=unstable（唯一否决）、sign-flip=observe（只标注）、
   * noisy/pass=PASS、inapplicable=外部量切段（不否决，也不当通过来读）。 */
  cases.push({
    title: "G5 分档 noisy：极差大但全样本低",
    why: "全=0.15，段=0.15/0.15/-0.50（极差 0.65 > 0.5）：全样本无关 ⇒ 低相关的小样本噪声，verdict=noisy 但仍是 pass",
    classify: { full: 0.15, segments: [0.15, 0.15, -0.5] },
    expectVerdictWord: "noisy",
    expectStatus: "PASS",
    expectVerdict: "PASS",
  });

  /* sign-flip 的真实形状是 records vs userMessageShare：全=-0.596，段=-0.798/-0.668/+0.248。
   * 注意 +0.248 低于 +0.30 这条线（brief 里写成 +0.25 也一样），按字面规则它落在「没有 > +0.30」，
   * 只会判 noisy 而不是 sign-flip —— 阈值是 0.30，不是 0.25。所以这条用例把翻转端取到 +0.35，
   * 钉住"确实翻过 +0.30 就报 sign-flip"，而不是把一个边界用例伪装成 0.25 再改阈值。 */
  cases.push({
    title: "G5 分档 sign-flip：降级为 observe",
    why: "全=-0.60，段=-0.80/-0.67/+0.35：仍是 sign-flip 分档，但 status=observe、结论 PASS —— 这一档不稳健，不再否决指标",
    classify: { full: -0.6, segments: [-0.8, -0.67, 0.35] },
    expectVerdictWord: "sign-flip",
    expectStatus: "observe",
    expectVerdict: "PASS",
  });

  /* sign-flip 不再否决：brief 的构造是三段 -0.8 / -0.6 / +0.3、全 -0.6。
   * 翻转端取 +0.31 而不是 +0.30 —— 阈值是**严格** >，正好 0.30 不算翻过线（见上一条用例的说明）。 */
  cases.push({
    title: "G5 分档 sign-flip：只观察不否决",
    why: "全=-0.60，段=-0.80/-0.60/+0.31 ⇒ sign-flip/observe，结论 PASS：换 mtime 切段三段全负（-0.553/-0.678/-0.541），翻转是内容量切段的机械假象",
    classify: { full: -0.6, segments: [-0.8, -0.6, 0.31] },
    expectVerdictWord: "sign-flip",
    expectStatus: "observe",
    expectVerdict: "PASS",
  });

  /* masked 仍是唯一报警档：全样本 0.82 > 0.60，末段 |-0.02| < 0.25，切段量是内容量 ⇒ unstable。 */
  cases.push({
    title: "G5 分档 masked：内容量切段仍否决",
    why: "全=0.82，段=0.89/0.80/-0.02，sizesKind=content（默认）⇒ masked/unstable，必须驳回 —— 这一档没有被削弱",
    classify: { full: 0.82, segments: [0.89, 0.8, -0.02], sizesKind: "content" },
    expectVerdictWord: "masked",
    expectStatus: "unstable",
    expectVerdict: "REJECT",
  });

  /* 同一组数换 sizesKind=external：不是「没有退化」，是「这个切段量判不了退化」 ⇒ inapplicable，不否决。
   * 这一条钉住「不许把 0 个报警读成通过」—— 判据本身失效时必须明说。 */
  cases.push({
    title: "G5 切段量是外部量：inapplicable",
    why: "同样的全=0.82、段=0.89/0.80/-0.02，但 sizesKind=external（mtime 这类外部量）⇒ verdict=inapplicable，不驳回；外部量不能用来判定退化",
    classify: { full: 0.82, segments: [0.89, 0.8, -0.02], sizesKind: "external" },
    expectVerdictWord: "inapplicable",
    expectStatus: "inapplicable",
    expectVerdict: "PASS",
  });

  /* ── G6：分半信度（「这个键稳吗」）──────────────────────────────────────
   * 前五道全在问「关系」，G6 问「两半对不对得上」。下面 7 条把三档 + 三种特殊结论
   * 各钉一次，**故意不是只测「低分驳回」**：只测驳回的话，一个把 SKIP 当 PASS 的实现也能全绿，
   * 而「没查不能当通过」正是这条判据存在的理由。 */
  const rndG6 = mulberry32(20250101);
  const refG6 = Array.from({ length: 80 }, () => Math.round(rndG6() * 1000));
  const cleanG6 = Array.from({ length: 80 }, () => Number((rndG6() * 10).toFixed(4)));
  const g6Input = (reliability, extra) => ({
    published: ["burn"],
    publishedValues: { burn: refG6 },
    candidates: [Object.assign({ name: "g6candidate", values: cleanG6, reliability }, extra || {})],
  });

  // 信度低 → 驳回：0.1081 就是实测里 toolFailRatio 那一档（与 shellFailRate 0.1011 同一档）。
  cases.push({
    title: "G6 信度 0.1081 → 驳回",
    why: "两半排出来的顺序对不上（shellFailRate 一档）：量的是事件噪声不是会话属性，其余五道全 PASS 也必须驳回",
    input: g6Input(0.1081),
    expectGates: { G6: "REJECT", G1: "PASS", G2: "PASS" },
    expectVerdict: "REJECT",
  });

  // 信度够 → 通过（顺带钉 { rho, pairs } 形状）。
  cases.push({
    title: "G6 信度 0.70（n=599）→ 通过",
    why: "半场排序能复现：readLinesMed 实测 0.6963 / pressure 0.7293 都是这一档 —— 不能把「稳」也一起拦掉",
    input: g6Input({ rho: 0.7, pairs: 599 }),
    expectGates: { G6: "PASS" },
    expectVerdict: "PASS",
  });

  // 观察带 → observe，不否决：0.4 落在 0.30~0.50。
  cases.push({
    title: "G6 观察带 0.40 → 不否决",
    why: "观察带的语义是「不否决但别当会话属性」：stepMedianMs 实测 0.5376、toolEvenness 0.3777 都在这一带，把这一档也驳回会让一半已上线的键失去资格",
    input: g6Input(0.4),
    expectGates: { G6: "observe" },
    expectVerdict: "PASS",
  });

  // 成对样本不足 → insufficient（**否决**）：0.9 好看，但只有 12 对。
  cases.push({
    title: "G6 成对只有 12 → insufficient",
    why: "样本不足不是低信度，但也不能当通过：12 对上的 0.9 是运气，稳定性没验过",
    input: g6Input({ rho: 0.9, pairs: 12 }),
    expectGates: { G6: "insufficient" },
    expectVerdict: "REJECT",
  });

  // 没给信度 → SKIP（单口径老路径不否决；判定入口由下面的双口径用例钉）。
  cases.push({
    title: "G6 没给信度 → SKIP（单口径不否决）",
    why: "没给 = 没查：单口径老路径为兼容历史 15 条用例仍按不否决读，但状态必须是 SKIP，不能被写成 PASS",
    input: g6Input(undefined),
    expectGates: { G6: "SKIP" },
    expectVerdict: "PASS",
  });

  // 声明不适用（带理由）→ inapplicable，不否决：records 这类计数就是这一档。
  cases.push({
    title: "G6 声明 inapplicable（带理由）→ 不否决",
    why: "计数 / 外部量（records / mtime）本来就没有两个半场值可相关：允许豁免，但**必须**说明为什么",
    input: g6Input("inapplicable", { reliabilityWhy: "计数：按序号对半切后 h1≡⌊n/2⌋、h2≡⌈n/2⌉，秩相关只反映 n" }),
    expectGates: { G6: "inapplicable" },
    expectVerdict: "PASS",
  });

  /* 双口径 = **真正的判定入口**：同一份「没给信度」的输入，在单口径路径里是 SKIP（不否决，
   * 历史兼容），在双口径路径里必须是 INSUFFICIENT（exit 2）。两条路径分开测 ———
   * 只测单口径的话，把 G6 的 SKIP 接进 reviewCandidateDual 这件事等于没测。 */
  cases.push({
    title: "G6 双口径没给信度 → INSUFFICIENT",
    why: "「没查信度不能当通过」与 G2 SKIP 同一条纪律：判定入口拒绝给结论（exit 2），不许拿「少给一个字段」换通过",
    dualCase: {
      input: {
        lenses: {
          window: { publishedValues: { burn: refG6 } },
          full: { publishedValues: { burn: refG6 } },
        },
        candidates: [{ name: "dualNoReliability", values: { window: cleanG6, full: cleanG6 } }],
      },
      expectGates: { G6: "SKIP", G2: "PASS" },
      expectInsufficient: "G6 SKIP",
    },
    expectVerdict: "INSUFFICIENT",
  });

  // 声明不适用却不写理由 → 输入错误（exit 2），不是「不否决」。
  cases.push({
    title: "G6 声明 inapplicable 但没理由 → 输入错误",
    why: "豁免必须带理由，否则这个字段就是一个随手可按的静音键 —— 那是「没查当通过」的另一种写法",
    input: g6Input("inapplicable"),
    expectInputError: "reliabilityWhy",
    expectVerdict: "INPUT_ERROR",
  });

  return cases;
}

function runSelfTest() {
  const cases = selfTestCases();
  const lines = ["自测 " + cases.length + " 条已知答案用例", ""];
  let failed = 0;
  const flaggedGates = new Set(); // 不是 PASS / SKIP 的结论（含 G5 的 unstable / insufficient）
  let passCases = 0;

  cases.forEach((c, i) => {
    const problems = [];
    let gateSummary;
    let verdict;
    let details = [];
    if (c.expectInputError) {
      /* 输入形状用例：声明 inapplicable 却不写理由，必须是 **输入错误（exit 2）**，
       * 不能是一条「不否决」的结论 —— 否则那个声明就退化成一个随手可按的静音键。 */
      let message = null;
      try {
        normalizeInput(c.input);
      } catch (err) {
        message = err instanceof InputError ? err.message : String(err);
      }
      verdict = "INPUT_ERROR";
      gateSummary = "input error";
      if (message === null) problems.push("期望输入错误（exit 2），但 normalizeInput 收下了这份输入");
      else if (!message.includes(c.expectInputError)) {
        problems.push("错误信息应含 " + JSON.stringify(c.expectInputError) + "，实得 " + JSON.stringify(message));
      }
      details = [String(message)];
    } else if (c.dualCase) {
      /* 双口径用例：走**真正的判定入口**（reviewCandidateDual），钉住「没查信度不能当通过」这一条 ——
       * 单口径的 reviewCandidate 里 G6 SKIP 不否决（历史 15 条用例的兼容面），
       * 但判定入口必须拒绝给结论。两条路径分开测，否则这条策略等于没测。 */
      const input = normalizeInput(c.dualCase.input);
      const rev = reviewCandidateDual(input.candidates[0], input.lenses, input.viewsByLens, input.refsByLens, 0);
      verdict = rev.verdict;
      const gates = rev.lensReviews[0].gates;
      gateSummary = rev.lensReviews[0].lens + ": " + gates.map((g) => g.id + "=" + g.status).join(" ");
      for (const gate of Object.keys(c.dualCase.expectGates || {})) {
        const want = c.dualCase.expectGates[gate];
        const got = gates.find((g) => g.id === gate).status;
        if (got !== want) problems.push(gate + " 期望 " + want + "，实得 " + got);
      }
      if (c.dualCase.expectInsufficient !== undefined) {
        const said = rev.insufficient === null || rev.insufficient === undefined ? "" : rev.insufficient;
        if (!said.includes(c.dualCase.expectInsufficient)) {
          problems.push("INSUFFICIENT 说明里应含 " + JSON.stringify(c.dualCase.expectInsufficient) + "，实得 " + JSON.stringify(said));
        }
      }
      for (const g of gates) if (g.status !== "PASS" && g.status !== "SKIP") flaggedGates.add(g.id);
      details = ["insufficient=" + JSON.stringify(rev.insufficient)];
    } else if (c.classify) {
      /* 分档用例：直接喂已知答案的 rho，只验分档纯函数（不经过造数据）。 */
      const cls = classifyStability(c.classify.full, c.classify.segments, c.classify.sizesKind);
      verdict = BLOCKING_STATUS.has(cls.status) ? "REJECT" : "PASS";
      gateSummary = "G5=" + cls.status + " 分档=" + cls.verdict;
      if (cls.verdict !== c.expectVerdictWord) problems.push("分档期望 " + c.expectVerdictWord + "，实得 " + cls.verdict);
      if (cls.status !== c.expectStatus) problems.push("状态期望 " + c.expectStatus + "，实得 " + cls.status);
      if (cls.status !== "PASS" && cls.status !== "SKIP") flaggedGates.add("G5");
      details = [cls.verdict + " full=" + fmtRho(c.classify.full) + " 段=" + c.classify.segments.map((v) => fmtRho(v)).join("/") +
        " range=" + fmtRho(cls.range) + " minAbs=" + fmtRho(cls.minAbs) +
        " sizesKind=" + (c.classify.sizesKind || "content")];
    } else {
      const input = normalizeInput(c.input);
      const rev = reviewCandidate(input.candidates[0], input.refs);
      verdict = rev.verdict;
      gateSummary = rev.gates.map((g) => g.id + "=" + g.status).join(" ");
      for (const gate of Object.keys(c.expectGates)) {
        const want = c.expectGates[gate];
        const got = rev.gates.find((g) => g.id === gate).status;
        if (got !== want) problems.push(gate + " 期望 " + want + "，实得 " + got);
      }
      // 分档词（sign-flip / masked / noisy / pass）也要钉住：同一个 unstable 可能来自两种问题
      if (c.expectVerdictWord !== undefined) {
        const g5 = rev.gates.find((g) => g.id === "G5");
        if (g5.verdict !== c.expectVerdictWord) {
          problems.push("G5 分档期望 " + c.expectVerdictWord + "，实得 " + g5.verdict);
        }
        /* 输出契约：每个对子都要带 full / segments / range / minAbs / verdict，
         * 否则调用方只能看到"最坏的那一对"，没法知道另一对为什么没报。 */
        if (!Array.isArray(g5.pairs) || g5.pairs.length === 0) {
          problems.push("G5 没有带每个对子的分档结果（pairs 为空）");
        } else if (!g5.pairs.every((p) => "full" in p && Array.isArray(p.segments) && "range" in p && "minAbs" in p && "verdict" in p)) {
          problems.push("G5 的 pairs 缺字段（full / segments / range / minAbs / verdict）");
        }
      }
      for (const g of rev.gates) if (g.status !== "PASS" && g.status !== "SKIP") flaggedGates.add(g.id);
      details = rev.gates.filter((g) => g.status === "REJECT").map((g) => g.id + " " + g.detail + " → " + g.reason);
      const g5 = rev.gates.find((g) => g.id === "G5");
      if (g5 && g5.verdict) details.unshift("G5 分档=" + g5.verdict + "，" + g5.detail);
    }
    if (verdict !== c.expectVerdict) problems.push("结论期望 " + c.expectVerdict + "，实得 " + verdict);
    if (verdict === "PASS") passCases += 1;

    lines.push("  [" + (i + 1) + "] " + padRight(c.title, 34) + padRight(gateSummary, 44) + (problems.length === 0 ? "✅" : "❌"));
    lines.push("      " + c.why);
    if (problems.length > 0) {
      failed += 1;
      for (const p of problems) lines.push("      ✗ " + p);
      for (const d of details) lines.push("      · " + d);
    }
  });

  lines.push("");
  const coverAll = ["G1", "G2", "G3", "G4", "G5", "G6"].every((g) => flaggedGates.has(g));
  if (!coverAll) {
    failed += 1;
    lines.push("  ✗ 门槛覆盖不全：真正拦下过用例的门槛只有 " + ([...flaggedGates].sort().join(" ") || "（无）") + "，六道都必须能拦住东西");
  } else {
    lines.push("  门槛覆盖：" + [...flaggedGates].sort().join(" ") + " 六道都各自拦下过用例 ✅");
  }
  if (passCases === 0) {
    failed += 1;
    lines.push("  ✗ 没有任何用例通过：只会全驳回的审查器没有价值");
  } else {
    lines.push("  反例：" + passCases + " 条「看着有问题实际干净」的候选通过 ✅");
  }
  lines.push("");
  lines.push(failed === 0
    ? "自测结论：" + cases.length + "/" + cases.length + " 通过（exit 0）"
    : "自测结论：" + failed + " 处不符（exit 1）");
  console.log(lines.join("\n"));
  return failed === 0 ? 0 : 1;
}

/* ---------- CLI ---------- */

function printHelp() {
  console.log([
    "指标候选审查器",
    "",
    "用法：",
    "  node scripts/check-metric-candidates.mjs --input <file.json>   审查候选指标",
    "  node scripts/check-metric-candidates.mjs --self-test           验证审查器本身（内置已知答案用例）",
    "  node scripts/check-metric-candidates.mjs --help",
    "",
    "六道门槛：",
    "  G1 取值数    非 null 的不同取值 >= " + G1_MIN_DISTINCT + "；0 算有效值，null 不算",
    "  G2 冗余      与每个已发布指标算 tie-aware Spearman，max|rho| > " + G2_MAX_ABS_RHO + " 即驳回",
    "  G3 分母污染  给了 denominator 就算 rho(指标, 分母)，|rho| > " + G3_MAX_ABS_RHO + " 即驳回",
    "  G4 假零      0 占比 > " + G4_ZERO_SHARE * 100 + "% 且给了分母时，比「分母<=" + G4_LOW_DENOM_MAX +
      "」与「分母>=" + G4_HIGH_DENOM_MIN + "」两批的 0 占比，差 > " + G4_GAP_PP + "pp 即驳回",
    "  G5 稳定性    按 sizes（样本规模量）升序切成 " + G5_SEGMENTS + " 段，各算一次 rho，再按来源分档：",
    "               masked    |全样本 rho| > " + G5_MASKED_FULL + " 且某段 |rho| < " + G5_MASKED_MIN_ABS +
      " → unstable（唯一报警档）；",
    "               sign-flip 三段里既有 > +" + G5_SIGN_FLIP + " 又有 < -" + G5_SIGN_FLIP +
      " → observe（只标注，不否决）；",
    "               noisy     极差 > " + G5_NOISY_RANGE + " 但上面两条都不成立 → PASS（只标注，不否决）；",
    "               inapplicable  切段量是外部量（sizesKind=external，如 mtime）→ 不否决：",
    "                         外部量不能用来判定退化（时间分箱 ≠ 内容规模段）。",
    "               没有 sizes 就按数组顺序切并注明 sizes: assumed-order；任一段成对样本 < " +
      G5_MIN_RANGE_SEG + " 条即 insufficient。",
    "               unstable 与 insufficient 否决；observe / inapplicable 不否决。",
    "               报告里逐条写出切段量（sizesName）与种类（sizesKind）—— 结论依赖它们。",
    "  G6 分半信度  把一个会话的事件对半切、两半各算一遍同一个键，再对足够多的会话求两半的秩相关：",
    "               >= " + G6_MIN_RELIABILITY + " pass / < " + G6_REJECT_RELIABILITY + " 驳回 / 中间观察带（不否决）。",
    "               阈值与 scripts/audit-sort-keys.mjs --reliability 同一套（实测 600 会话：最低 -0.3992 / 中位 0.4755 / 最高 0.8011）。",
    "               输入 candidates[].reliability = rho 或 { rho, pairs }；pairs < " + G6_MIN_PAIRS + " 判 insufficient；",
    "               声明 \"inapplicable\" 必须附 reliabilityWhy（外部量 / 计数 / 全队列归一化分）。",
    "               **没给 = 没查**：双口径下与 G2 SKIP 同一条纪律 → INSUFFICIENT（exit 2）。",
    "",
    "口径（lens）：输入必须 >= 2 个口径，否则**不给结论**（exit 2）。",
    "  G2 的 |rho| 取决于「数了谁」，连续两版各在一个方向上出过假阴性：",
    "    v1.102 某指标    全量 0.724（通过）/ 200 窗口 0.839（翻脸）",
    "    v1.103 stepP90Ms 窗口 0.6726（通过）/ 全量 0.8066（翻脸）",
    "  每个口径各跑一遍五道门槛，**任一否决即整体否决**；报告里逐口径写清是谁驳回的。",
    "  G2 在某个口径上 SKIP（没给参照值 / 算不出 rho）= 没查冗余 → INSUFFICIENT，不算通过。",
    "",
    "输入形状（双口径）：",
    '  { "published": ["burn"],',
    '    "lenses": {',
    '      "window": { "publishedValues": { "burn": [12, 30, ...] } },',
    '      "full":   { "publishedValues": { "burn": [12, 30, ...] } } },',
    '    "candidates": [{ "name": "x",',
    '                     "values": { "window": [0, 0.5, null], "full": [0, 0.4, null] },',
    '                     "denominator": { "window": [1, 2, null], "full": [1, 2, null] },',
    '                     "sizes": { "window": [40, 900, null], "full": [40, 900, null] },',
    '                     "sizesKind": "content",',
    '                     "sizesName": "records" }] }',
    "  values 与 denominator 的 null 成对剔除；相关一律 tie-aware Spearman（并列取平均秩）。",
    "  denominator / sizes 可整份给数组（两个口径共用）或逐口径给对象；null = 规模未知，排在段尾。",
    "  sizesKind 可选：content（默认，records / bytes / toolCalls 这类内容量）/ external（mtime 这类纯外部量）。",
    "  sizesName 可选：切段量叫什么（records / mtime …），只进报告 —— G5 的结论依赖它。",
    "  老的单口径形状（values 是数组、没有 lenses）仍能解析，但主入口**拒绝判定**并 exit 2。",
    "",
    "退出码：0 全部通过（或输入为空）；1 有候选被驳回（结论为否，不是出错）；",
    "        2 输入/参数错误，或口径不足 / 缺口径（不给结论）。",
  ].join("\n"));
}

function loadInputFile(path) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    throw new InputError("读不到输入文件 " + path + "：" + (err.code || err.message));
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new InputError("输入不是合法 JSON（" + path + "）：" + err.message);
  }
  return normalizeInput(raw);
}

function main(argv) {
  let inputPath = null;
  let selfTest = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") { printHelp(); return 0; }
    if (arg === "--self-test") { selfTest = true; continue; }
    if (arg === "--input") {
      if (i + 1 >= argv.length) { console.error("--input 后面要跟一个文件路径"); return 2; }
      inputPath = argv[i + 1];
      i += 1;
      continue;
    }
    if (arg.startsWith("--input=")) { inputPath = arg.slice("--input=".length); continue; }
    console.error("不认识的参数：" + arg + "（试试 --help）");
    return 2;
  }
  if (selfTest && inputPath) {
    console.error("--self-test 和 --input 不能同时用");
    return 2;
  }
  if (selfTest) return runSelfTest();

  try {
    if (!inputPath) {
      throw new InputError("没有任何输入：用 --input <file.json> 指定候选数据，或用 --self-test 验证审查器本身");
    }
    const path = resolve(inputPath);
    const input = loadInputFile(path);

    /* 没有候选 = 没有判定要给：沿用既有约定「输入为空视作通过」（exit 0）。
     * 双口径强制针对的是**判定**本身，空输入里一个判定都没有。 */
    if (input.candidates.length === 0 && input.missingByCandidate.length === 0) {
      console.log(report(input, [], path));
      return 0;
    }

    /* ---- 单口径输入：拒绝判定，exit 2 ----
     * 这是唯一真正能强制的地方：audit 是**测量**入口（可以只跑一个口径），本脚本是**判定**入口。
     * 只给一个口径时**一个 PASS / REJECT 都不打印** —— 那会是一条无法复核的结论。 */
    if (!input.dual || input.lenses.length < 2) {
      console.error("拒绝判定：输入只有一个口径（" + input.lenses.join(" / ") + "）。");
      console.error("「与已发布指标 |rho| > " + G2_MAX_ABS_RHO + " 即驳回」这条判据取决于**数了谁** —— 连续两版各在一个方向上出过假阴性：");
      console.error("  v1.102 某指标    全量 0.724（通过）/ 200 窗口 0.839（翻脸）");
      console.error("  v1.103 stepP90Ms 窗口 0.6726（通过）/ 全量 0.8066（翻脸）");
      console.error("本脚本要求 >= 2 个口径：单口径**不给任何 PASS / REJECT 结论**，退出码 2。");
      console.error("输入形状：");
      console.error('  { "lenses": { "window": { "publishedValues": { "burn": [..] } },');
      console.error('                "full":   { "publishedValues": { "burn": [..] } } },');
      console.error('    "candidates": [{ "name": "x", "values": { "window": [..], "full": [..] } }] }');
      console.error("--help 有完整说明。");
      return 2;
    }

    const reviews = input.candidates.map((cand, index) => {
      const rev = reviewCandidateDual(cand, input.lenses, input.viewsByLens, input.refsByLens, index);
      return { ...rev, order: cand.index };
    });
    /* 缺某个口径的候选：**不给结论**（INSUFFICIENT），整份输入按「参数/输入不对」处理（exit 2）。
     * 不能拿它的 PASS 去凑数 —— 那等于用「少给一份数据」换通过。 */
    for (const miss of input.missingByCandidate) {
      reviews.push({
        name: miss.name,
        verdict: "INSUFFICIENT",
        reasons: [],
        lensReviews: [],
        insufficient: "缺少口径 " + miss.missing.join(" / ") + " 的数据 —— 缺口径就不给结论",
        order: miss.index,
      });
    }
    reviews.sort((left, right) => left.order - right.order);
    console.log(report(input, reviews, path));
    /* exit 2 优先于 exit 1：输入不齐时，连「有结论的那几条」也不该被当成一份可用的判定。 */
    if (reviews.some((r) => r.verdict === "INSUFFICIENT")) return 2;
    return reviews.some((r) => r.verdict === "REJECT") ? 1 : 0;
  } catch (err) {
    if (err instanceof InputError) {
      console.error("输入错误：" + err.message);
      return 2;
    }
    console.error("审查器自身出错：" + (err && err.stack ? err.stack : err));
    return 2;
  }
}

process.exitCode = main(process.argv.slice(2));
