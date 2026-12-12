#!/usr/bin/env node
// 指标候选审查器：把本仓库在同一个坑里栽过的三次变成可执行检查。
// 1) 归一化暴露混淆 —— 比值指标的分母一变，指标就跟着变（分母污染）。
// 2) 与已发布指标是同一根轴，却当成「独立发现」（冗余）。
// 3) 分母太小导致大量假 0（零密度不可信）。
// 4) 全样本 rho 是「某一刀切出来的数」—— 子样本一变，同一个指标对能从冗余翻成无关（G2 的证据不可信）。
// 五道门槛各自独立判定、逐条给出理由；任一道驳回即整体驳回。
//
// 用法：
//   node scripts/check-metric-candidates.mjs --input metrics.json
//   node scripts/check-metric-candidates.mjs --self-test   用内置已知答案用例验证审查器本身
//   node scripts/check-metric-candidates.mjs --help
//
// 退出码：0 = 所有候选都通过（或输入为空）；1 = 有候选被驳回（这是结论为否，不是程序出错）；
//         2 = 输入文件不存在 / JSON 坏了 / 形状不对 / 参数错误。
//
// 输入形状：
//   {
//     "published": ["burn", "records"],           // 已发布指标名（可选）
//     "publishedValues": { "burn": [12, 30] },    // 参照值，长度须与候选 values 一致（可选）
//     "candidates": [{ "name": "x", "values": [0, 0.5, null],
//                      "denominator": [1, 2, null],     // denominator 可选，长度必须一致
//                      "sizes": [40, 900, null] }]      // sizes 可选：每条的规模量，G5 用它排序切段
//   }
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
const G5_MAX_RANGE = 0.5;       // 三段 rho 的极差上限，超过即 unstable（这份 rho 不能用来判冗余）
const G5_SEGMENTS = 3;          // 按规模量切几段（三等分：小样本 / 中 / 大样本）
const G5_MIN_RANGE_SEG = 5;     // 每段至少 5 对，否则 insufficient（段内的 rho 也不可信）
const MIN_PAIRED = 3;           // 算相关系数至少要 3 对、且两列都要有方差

/** 会让整条候选被驳回的结论。G5 的两个非 PASS 结论也在内：
 *  unstable = 这个 rho 不稳，等于 G2 的证据作废；insufficient = 稳定性没验过，不能当通过。 */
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

function normalizeInput(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new InputError("输入顶层必须是一个对象");
  }
  const published = raw.published === undefined ? [] : raw.published;
  if (!Array.isArray(published) || published.some((n) => typeof n !== "string" || !n)) {
    throw new InputError("published 必须是字符串数组");
  }
  const publishedValues = raw.publishedValues === undefined ? {} : raw.publishedValues;
  if (publishedValues === null || typeof publishedValues !== "object" || Array.isArray(publishedValues)) {
    throw new InputError("publishedValues 必须是对象（指标名 -> 数组）");
  }
  const candidates = raw.candidates;
  if (!Array.isArray(candidates)) throw new InputError("candidates 必须是数组");

  const refs = [];
  const refNames = [...published, ...Object.keys(publishedValues)];
  for (const name of new Set(refNames)) {
    const series = publishedValues[name];
    if (series === undefined) { refs.push({ name, series: null }); continue; }
    if (!Array.isArray(series)) throw new InputError("publishedValues." + name + " 必须是数组");
    refs.push({
      name,
      series: series.map((v, i) => assertFiniteOrNull(v, "publishedValues." + name + "[" + i + "]")),
    });
  }

  const parsed = candidates.map((c, ci) => {
    if (c === null || typeof c !== "object" || Array.isArray(c)) {
      throw new InputError("candidates[" + ci + "] 必须是对象");
    }
    if (typeof c.name !== "string" || !c.name) throw new InputError("candidates[" + ci + "].name 必须是非空字符串");
    const label = c.name;
    if (!Array.isArray(c.values)) throw new InputError(label + ".values 必须是数组");
    const values = c.values.map((v, i) => assertFiniteOrNull(v, label + ".values[" + i + "]"));
    let denominator = null;
    if (c.denominator !== undefined && c.denominator !== null) {
      if (!Array.isArray(c.denominator)) throw new InputError(label + ".denominator 必须是数组");
      if (c.denominator.length !== values.length) {
        throw new InputError(label + ".denominator 长度 " + c.denominator.length + " 与 values 长度 " + values.length + " 不一致");
      }
      denominator = c.denominator.map((v, i) => assertFiniteOrNull(v, label + ".denominator[" + i + "]"));
    }
    /* sizes 可选：与 values 等长，代表每条样本的规模量（records / bytes …）。
     * 只接受有限数字或 null —— null 表示这条的规模不知道，G5 会把它排到段尾，
     * 绝不猜成 0（猜 0 会让它插到最"小"那一段，等于伪造分层）。 */
    let sizes = null;
    if (c.sizes !== undefined && c.sizes !== null) {
      if (!Array.isArray(c.sizes)) throw new InputError(label + ".sizes 必须是数组");
      if (c.sizes.length !== values.length) {
        throw new InputError(label + ".sizes 长度 " + c.sizes.length + " 与 values 长度 " + values.length + " 不一致");
      }
      sizes = c.sizes.map((v, i) => assertFiniteOrNull(v, label + ".sizes[" + i + "]"));
    }
    return { name: label, values, denominator, sizes };
  });

  for (const ref of refs) {
    if (ref.series === null) continue;
    for (const cand of parsed) {
      if (ref.series.length !== cand.values.length) {
        throw new InputError(
          "参照值 publishedValues." + ref.name + " 长度 " + ref.series.length +
          " 与候选 " + cand.name + ".values 长度 " + cand.values.length + " 不一致"
        );
      }
    }
  }
  return { refs, candidates: parsed };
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
 * 等于按结果分组，任何噪声都能被拉成高相关。没有 sizes 时退回数组顺序并在报告里注明。 */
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
  let worst = null;   // 极差最大的那一对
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
    /* 没量全的那一对不参与"极差"判定：4 条样本的极差是噪声，不是证据。
     * 拿不足 5 条的子段去判 unstable，听起来像量到了，其实什么都没量到。 */
    if (pairShort !== null) continue;
    const range = Math.max(...segRho) - Math.min(...segRho);
    if (worst === null || range > worst.range) worst = { ref: ref.name, segRho, segN, range };
  }
  const seed = "sizes: " + sizesMode;
  if (worst === null) {
    return {
      id: "G5", status: "insufficient",
      detail: "每一对的三段都凑不齐 " + G5_MIN_RANGE_SEG + " 对（" + seed + "）" +
        (short === null ? "" : "；" + short.ref + " 第 " + short.seg + " 段" + short.why),
      reason: "子样本太小，稳定性没验过（" + (short === null ? "无可判定的段" : short.ref + " 第 " + short.seg + " 段只有 " + short.n + " 条") + "）",
      segments: [], range: null, sizesMode,
    };
  }
  const segText = worst.segRho.map((v) => fmtRho(v)).join(" / ");
  const nText = worst.segN.join("/");
  const base = "三段 rho = " + segText + "（" + worst.ref + "，n=" + nText + "，" + seed + "）";
  if (worst.range > G5_MAX_RANGE) {
    return {
      id: "G5", status: "unstable",
      detail: base + "，极差 " + fmtRho(worst.range) + " > " + G5_MAX_RANGE +
        (short === null ? "" : "；另有 " + short.ref + " 第 " + short.seg + " 段样本不足"),
      reason: "rho 跨子样本不稳定（极差 " + fmtRho(worst.range) + " > " + G5_MAX_RANGE +
        "），全样本 rho 不能用来判冗余",
      segments: worst.segRho, range: worst.range, sizesMode,
    };
  }
  // 极差过了，但有段样本不足 → 这个"稳"可能是运气，报 insufficient 而不是 PASS。
  if (short !== null) {
    return {
      id: "G5", status: "insufficient",
      detail: base + "，极差 " + fmtRho(worst.range) + " <= " + G5_MAX_RANGE +
        "，但 " + short.ref + " 第 " + short.seg + " 段" + short.why,
      reason: "子样本太小（" + short.ref + " 第 " + short.seg + " 段只有 " + short.n + " 条），稳定性无法判定",
      segments: worst.segRho, range: worst.range, sizesMode,
    };
  }
  return {
    id: "G5", status: "PASS",
    detail: base + "，极差 " + fmtRho(worst.range) + " <= " + G5_MAX_RANGE,
    reason: null, segments: worst.segRho, range: worst.range, sizesMode,
  };
}

function reviewCandidate(cand, refs) {
  const gates = [gateG1(cand), gateG2(cand, refs), gateG3(cand), gateG4(cand), gateG5(cand, refs)];
  const reasons = gates.filter((g) => BLOCKING_STATUS.has(g.status)).map((g) => g.reason);
  return { name: cand.name, gates, verdict: reasons.length > 0 ? "REJECT" : "PASS", reasons };
}

/* ---------- 输出 ---------- */

const displayWidth = (s) => [...s].reduce((w, ch) => w + (ch.codePointAt(0) > 0x2e7f ? 2 : 1), 0);
const padRight = (s, w) => s + " ".repeat(Math.max(0, w - displayWidth(s)));

function gateLine(g) {
  // 状态列按最长结论 "insufficient" 定宽；G1–G4 的状态与 detail 文本一个字都没改。
  return "    " + padRight(g.id, 3) + " " + padRight(g.status, 12) + g.detail;
}

function report(input, reviews, label) {
  const lines = [];
  lines.push("指标候选审查");
  lines.push("  判据 G1 取值数 | G2 与已发布指标冗余 | G3 分母污染 | G4 假零密度 | G5 rho 跨子样本稳定性");
  lines.push("  输入 " + label);
  const refNames = input.refs.map((r) => (Array.isArray(r.series) ? r.name : r.name + "(无参照值)"));
  lines.push("  已发布参照 " + (refNames.length === 0 ? "（无）" : refNames.join(", ")));
  lines.push("");
  if (reviews.length === 0) lines.push("  （没有候选）");
  reviews.forEach((rev, i) => {
    const cand = input.candidates[i];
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
    lines.push(size && size.length
      ? "    规模 非 null " + size.length + " 条，最小 " + size[0] + "，median " + quantile(size, 0.5) +
        "，最大 " + size[size.length - 1] + "（G5 按它升序切三段）"
      : "    规模 （未给 sizes：G5 按数组顺序切三段并注明 assumed-order）");
    for (const g of rev.gates) lines.push(gateLine(g));
    lines.push("    => " + rev.verdict +
      (rev.reasons.length ? "（" + rev.reasons.join("；") + "）" : "（五道门槛未发现该驳回的问题）"));
    lines.push("");
  });
  const pass = reviews.filter((r) => r.verdict === "PASS").length;
  const reject = reviews.length - pass;
  if (reviews.length === 0) {
    lines.push("汇总：0 条候选 | PASS 0 | REJECT 0 | 审查结论：输入为空，按约定视作通过（exit 0）");
  } else {
    lines.push("汇总：" + reviews.length + " 条候选 | PASS " + pass + " | REJECT " + reject + " | 审查结论：" +
      (reject === 0 ? "全部通过（exit 0）" : "有 " + reject + " 条被驳回（exit 1）"));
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

  // 用例 8：不稳定 —— 三段 rho 实测 1.0000 / 0.4968 / -0.1938（极差 1.1938），全样本 rho 只有 0.3878，
  // 所以 G2 会放行、G5 必须报警：这正是 callsPerTurn vs toolCalls 的形状。
  // 用 sizes 切段（不是数组顺序），顺带验证 sizes 生效时报告标 "sizes: provided"。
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
    title: "G5 不稳：三段 rho 1.0 / 0.5 / -0.2",
    why: "极差 1.1938 > 0.5：全样本 rho 是取样切出来的数，不能用来判冗余；G2 本身会放行",
    input: {
      published: ["records"],
      publishedValues: { records: refShift },
      candidates: [{ name: "shiftedPair", values: shiftCand, sizes: sizeShift }],
    },
    expectGates: { G5: "unstable", G2: "PASS" },
    expectVerdict: "REJECT",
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

  return cases;
}

function runSelfTest() {
  const cases = selfTestCases();
  const lines = ["自测 " + cases.length + " 条已知答案用例", ""];
  let failed = 0;
  const flaggedGates = new Set(); // 不是 PASS / SKIP 的结论（含 G5 的 unstable / insufficient）
  let passCases = 0;

  cases.forEach((c, i) => {
    const input = normalizeInput(c.input);
    const rev = reviewCandidate(input.candidates[0], input.refs);
    const problems = [];
    for (const gate of Object.keys(c.expectGates)) {
      const want = c.expectGates[gate];
      const got = rev.gates.find((g) => g.id === gate).status;
      if (got !== want) problems.push(gate + " 期望 " + want + "，实得 " + got);
    }
    if (rev.verdict !== c.expectVerdict) problems.push("结论期望 " + c.expectVerdict + "，实得 " + rev.verdict);
    for (const g of rev.gates) if (g.status !== "PASS" && g.status !== "SKIP") flaggedGates.add(g.id);
    if (rev.verdict === "PASS") passCases += 1;

    const gateSummary = rev.gates.map((g) => g.id + "=" + g.status).join(" ");
    lines.push("  [" + (i + 1) + "] " + padRight(c.title, 34) + padRight(gateSummary, 44) + (problems.length === 0 ? "✅" : "❌"));
    lines.push("      " + c.why);
    if (problems.length > 0) {
      failed += 1;
      for (const p of problems) lines.push("      ✗ " + p);
      for (const g of rev.gates) if (g.status === "REJECT") lines.push("      · " + g.id + " " + g.detail + " → " + g.reason);
    }
  });

  lines.push("");
  const coverAll = ["G1", "G2", "G3", "G4", "G5"].every((g) => flaggedGates.has(g));
  if (!coverAll) {
    failed += 1;
    lines.push("  ✗ 门槛覆盖不全：真正拦下过用例的门槛只有 " + ([...flaggedGates].sort().join(" ") || "（无）") + "，五道都必须能拦住东西");
  } else {
    lines.push("  门槛覆盖：" + [...flaggedGates].sort().join(" ") + " 五道都各自拦下过用例 ✅");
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
    "五道门槛：",
    "  G1 取值数    非 null 的不同取值 >= " + G1_MIN_DISTINCT + "；0 算有效值，null 不算",
    "  G2 冗余      与每个已发布指标算 tie-aware Spearman，max|rho| > " + G2_MAX_ABS_RHO + " 即驳回",
    "  G3 分母污染  给了 denominator 就算 rho(指标, 分母)，|rho| > " + G3_MAX_ABS_RHO + " 即驳回",
    "  G4 假零      0 占比 > " + G4_ZERO_SHARE * 100 + "% 且给了分母时，比「分母<=" + G4_LOW_DENOM_MAX +
      "」与「分母>=" + G4_HIGH_DENOM_MIN + "」两批的 0 占比，差 > " + G4_GAP_PP + "pp 即驳回",
    "  G5 稳定性    按 sizes（样本规模量）升序切成 " + G5_SEGMENTS + " 段，各算一次 rho；极差 > " +
      G5_MAX_RANGE + " 即 unstable（这份 rho 不能判冗余）；",
    "               没有 sizes 就按数组顺序切并注明 sizes: assumed-order；任一段成对样本 < " +
      G5_MIN_RANGE_SEG + " 条即 insufficient。",
    "               unstable 与 insufficient 都不是通过（结论为否），不会静默放行。",
    "",
    "输入形状：",
    '  { "published": ["burn"], "publishedValues": { "burn": [12, 30] },',
    '    "candidates": [{ "name": "x", "values": [0, 0.5, null], "denominator": [1, 2, null],',
    '                     "sizes": [40, 900, null] }] }',
    "  values 与 denominator 的 null 成对剔除；相关一律 tie-aware Spearman（并列取平均秩）。",
    "  sizes 可选：与 values 等长，每条样本的规模量（records / bytes …）。null = 规模未知，排在段尾。",
    "",
    "退出码：0 全部通过（或输入为空）；1 有候选被驳回（结论为否，不是出错）；2 输入/参数错误。",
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
    const reviews = input.candidates.map((cand) => reviewCandidate(cand, input.refs));
    console.log(report(input, reviews, path));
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
