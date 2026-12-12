#!/usr/bin/env node
// CSS 几何静态检查：flex 项缺 min-width:0 / overflow 时，内容一变宽就会把容器撑破（右侧被裁）。
// 判据（CSS 规范）：flex 项默认 min-width:auto，不允许收缩到内容宽度以下；
// 但滚动容器（overflow 为 auto/hidden/scroll）的自动最小尺寸是 0，所以不需要 min-width:0。
// 只报警告、不阻断 CI；--strict 时警告算失败；脚本自身出错 exit 2。
//
// 例外：有一类规则**不可能**靠 min-width:0 兜住 —— 它们的父级是 column 方向的 flex 容器，
// 而 min-width:auto 只在主轴生效，横轴由 stretch 决定，加 min-width:0 是 no-op（实测逐像素相同）。
// 这类规则逐条实测后写进下面的 MEASURED_EXEMPT，按**整条选择器精确匹配**豁免；
// 每条都写着「凭什么 / 何时失效 / 怎么重测」，并有结构守卫盯着前提变化。
//
// 用法：
//   node scripts/lint-css-geometry.mjs               检查 client.js，警告但 exit 0
//   node scripts/lint-css-geometry.mjs --strict      警告也算失败（exit 1）
//   node scripts/lint-css-geometry.mjs --self-test   用内置样例验证检查器本身（exit 0 通过）
//   node scripts/lint-css-geometry.mjs --file <path> 检查别的文件（默认仓库内 client.js）
//   node scripts/lint-css-geometry.mjs --help
//
// 退出码：无警告 / 有警告（非 strict）→ 0；--strict 下有警告或自测失败 → 1；读不到或解析失败 → 2。

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_TARGET = resolve(REPO_ROOT, "client.js");

// overflow 取值里的「滚动容器」关键字：只有这几类会把 flex 项的自动最小尺寸变成 0。
const SCROLL_OVERFLOW = new Set(["auto", "hidden", "scroll"]);
// 这些 min-width 值不构成有效下限（auto 就是默认的「不许收缩」）。
const NON_MIN_WIDTH = new Set(["auto", "initial", "unset", "revert", "revert-layer", "inherit", "none"]);

/* ---------- 1. 从 client.js 里只提取 CSS 字符串数组 ---------- */

function unescapeString(raw) {
  return raw.replace(/\\(.)/g, (_, ch) => {
    if (ch === "n") return "\n";
    if (ch === "t") return "\t";
    if (ch === "r") return "\r";
    return ch;
  });
}

// 从「数组字面量起点」开始扫，跳过注释、按引号收集字符串，遇到顶层 ']' 结束。
function scanArrayBody(body) {
  const strings = [];
  let i = 0;
  while (i < body.length) {
    const ch = body[i];
    if (ch === "/" && body[i + 1] === "*") {
      const end = body.indexOf("*/", i + 2);
      i = end < 0 ? body.length : end + 2;
      continue;
    }
    if (ch === "/" && body[i + 1] === "/") {
      const end = body.indexOf("\n", i + 2);
      i = end < 0 ? body.length : end + 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      let j = i + 1;
      let raw = "";
      while (j < body.length) {
        if (body[j] === "\\") {
          raw += body[j] + (body[j + 1] ?? "");
          j += 2;
          continue;
        }
        if (body[j] === quote) break;
        raw += body[j];
        j += 1;
      }
      if (j >= body.length) throw new Error("CSS 数组里有未闭合的字符串");
      strings.push(unescapeString(raw));
      i = j + 1;
      continue;
    }
    if (ch === "]") return strings;
    i += 1;
  }
  return strings;
}

function extractCssStrings(source) {
  const declared = /(?:const|let|var)\s+CSS\s*=\s*\[/.exec(source);
  if (declared) {
    const open = source.indexOf("[", declared.index);
    const body = source.slice(open + 1);
    const strings = scanArrayBody(body);
    if (strings.length > 0) return { mode: "array", strings };
  }
  // 回退：数组被改名 / 挪走时，按行认「'选择器 { 声明 }',」形态的单行 CSS 字符串。
  // 必须按行扫，不能全文件配引号：JS 里模板字符串的撇号会把引号配对整段错位，规则会被整体漏掉。
  const fallback = [];
  for (const raw of source.split(/\r?\n/)) {
    const line = raw.trim();
    const quote = line[0];
    if (quote !== "'" && quote !== '"') continue;
    const body = line.endsWith(",") ? line.slice(0, -1).trimEnd() : line;
    if (body.length < 3 || body[0] !== quote || body[body.length - 1] !== quote) continue;
    const text = unescapeString(body.slice(1, -1));
    const rule = parseRule(text);
    if (rule && /\.gt-/.test(rule.selector)) fallback.push(text);
  }
  return { mode: "fallback", strings: fallback };
}

/* ---------- 2. 解析规则与声明 ---------- */

function splitDeclarations(text) {
  const declarations = [];
  let buf = "";
  let depth = 0;
  let quote = null;
  const flush = () => {
    const chunk = buf;
    buf = "";
    const idx = chunk.indexOf(":");
    if (idx < 0) return;
    const prop = chunk.slice(0, idx).trim().toLowerCase();
    const value = chunk.slice(idx + 1).trim();
    if (prop) declarations.push({ prop, value });
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      buf += ch;
      if (ch === "\\") {
        buf += text[i + 1] ?? "";
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    if (ch === ";" && depth === 0) {
      flush();
      continue;
    }
    buf += ch;
  }
  flush();
  return declarations;
}

function parseRule(text) {
  const s = String(text).trim();
  const open = s.indexOf("{");
  const close = s.lastIndexOf("}");
  if (open <= 0 || close !== s.length - 1 || close < open) return null;
  const selector = s.slice(0, open).trim();
  if (!selector || /[{};]/.test(selector)) return null;
  const declarations = splitDeclarations(s.slice(open + 1, close));
  if (declarations.length === 0) return null;
  return { selector, declarations };
}

/* ---------- 2.5 实测豁免表（人工测量 + 显式白名单，不是「按前缀免掉一类」） ----------
 * 为什么需要：第 3 节的判据把每条规则都当成**行方向**的 flex 项。但 CSS Flexbox 的
 * automatic minimum size（min-width:auto）**只在主轴生效**（CSS Flexbox §4.5）。一条规则的
 * 父级若是 flex-direction:column，它就在横轴上，宽度由 align-items:stretch 决定 ——
 * min-width 根本不构成约束，给它加 min-width:0 是 no-op（实测逐像素相同）。这类规则不会
 * 因为「缺 min-width:0」而溢出，所以不该报；但也**不能**靠「顺手加一句 min-width:0」消音：
 * 无效改动把「尚未验证的风险」变成「虚假安心」，那是比红更贵的错（本仓库原则：宁可少查
 * 一类，也不要假红，同样不要假绿）。
 *
 * 为什么不做 B2（让脚本自己解析 flex-direction + 父子关系）：本脚本是**扁平规则模型** ——
 * 只认「选择器文本 + 声明」，没有 DOM 树、不解析组合器，也不跟踪 @media / @container 的
 * 覆盖顺序。要判「父级是不是 column」只能猜 DOM 结构；猜错父级 = 该报的不报，那是比现在
 * 更坏的假绿。所以改成「逐条实测 + 显式白名单」：名单小到一个人能审完，每一条都写着
 * 凭什么、什么时候失效、怎么重测。匹配是**整条选择器的精确匹配**（Map 查表）：不认前缀、
 * 不认后代组合器、不认选项列表 —— 证据见 test/logic.mjs 417–421。
 *
 * 每条必须回答三件事，缺一条就是新的假绿：
 *   1. why        凭什么说它不会溢出（实测数据 + 测量条件，不许写「应该没问题」）
 *   2. breaksWhen 什么改动会让这条豁免立刻变错（改了就回来删掉这一条）
 *   3. recheck    怎么重新验证（手法 / 视口 / 指标）
 * 另有两条**结构性守卫**由 exemptionRejection() 统一执行，失效方向永远是「多报一条」：
 *   - 规则里出现显式宽度（width / inline-size / max-width / max-inline-size）：
 *     「宽度由 stretch 决定」这个前提没了 → 豁免失效，照常警告；
 *   - 条目声明了 requireDecl（例如「靠 word-break 保证 min-content 不撑宽」）而那条声明
 *     被删 → 豁免失效，照常警告。
 * 表里的选择器在目标文件里一条都没命中时，报告会打出 deadExempt（「豁免表里有 N 条没命中」）：
 * 改名 / 删规则会让豁免静默变成死的，那一行就是它的哨兵。 */
const MEASURED_EXEMPT = new Map([
  [
    ".gt-body",
    {
      measuredOn: "2026-12-13",
      measuredWith: "headless Edge + 本仓库 client.js 的真实 CSS（189 条规则）+ 宿主宽 755 / 400 / 300 / 200",
      /* 1. why */
      why:
        ".gt-body 是 .gt-root 的 flex 项，而 .gt-root 是 display:flex + flex-direction:column（见 client.js 的 .gt-root 规则），" +
        ".gt-body 因此在横轴上，宽度由 align-items:stretch 决定，min-width 不在主轴上。实测（headless Edge / 真实 CSS / " +
        "宿主 755·400·300·200 四档）：加与不加 min-width:0 的盒子宽度逐像素相同、可见溢出 0；三个对照里最狠的一组复现了 " +
        "v1.27.0 那个历史 bug（.gt-sessions 被撑到 4272px、横向溢出 +3517px），.gt-body 的盒仍是 755px，加不加 min-width:0 依然全等。",
      /* 2. breaksWhen */
      breaksWhen: [
        ".gt-root 的 flex-direction 从 column 改成 row（或 .gt-body 被挪进行方向的 flex 容器）：那时 min-width 进主轴，这条豁免立刻失效。",
        ".gt-body 自己出现 width / inline-size / max-width / max-inline-size：宽度不再由 stretch 决定（结构守卫会拦下，照常警告）。",
        "父级从 .gt-root 换成别的容器、且新容器不是 column 方向的 flex：必须重新测量，不能沿用本条目。",
      ],
      /* 3. recheck */
      recheck:
        "headless 浏览器把本文件 CSS 装进 column 方向的 .gt-root 宿主，宿主宽取 755 / 400 / 300 / 200 四档；" +
        "分别记录 .gt-body 的 getBoundingClientRect().width 与 scrollWidth-clientWidth（可见溢出），加 min-width:0 与不加各跑一遍：" +
        "四档数字必须全等且溢出 0。对照组：把 .gt-sessions 撑到 4272px，.gt-body 的盒宽应仍是 755px。",
    },
  ],
  [
    ".gt-sessions-state",
    {
      measuredOn: "2026-12-13",
      measuredWith: "headless Edge + 真实 CSS + 宿主宽 755 / 400 / 300 / 200 + 200 字符无空格串",
      /* 这条豁免多依赖一条声明：靠它保证 min-content 不撑宽，删了就必须重新警告。 */
      requireDecl: [["word-break", "break-word"]],
      /* 1. why */
      why:
        "它同样是 column 方向 flex 容器的项：父级 .gt-sessions 是 display:flex + flex-direction:column（见 client.js 的 .gt-sessions 规则），" +
        "本规则在横轴上、宽度由 stretch 决定；且它自带 word-break:break-word，长串的 min-content 不会撑宽。实测：200 字符无空格串、" +
        "真实 CSS、四档宿主 → 可见溢出 0，文字占宽 −18px（在框内），分别折 4 / 6 / 8 / 13 行；对照组删掉 word-break:break-word 后 " +
        "scrollWidth = 1285 / 1108 / 1058 / 1008、文字溢出 +530 / +708 / +758 / +808。",
      /* 2. breaksWhen */
      breaksWhen: [
        ".gt-sessions 的 flex-direction 从 column 改成 row：本规则进主轴，min-width 重新构成约束。",
        "本规则删掉 word-break:break-word（或换成 white-space:nowrap 之类不折行的写法）：min-content 会重新撑宽，对照组就是那一档（结构守卫会拦下，照常警告）。",
        "本规则出现 width / inline-size / max-width / max-inline-size。",
      ],
      /* 3. recheck */
      recheck:
        "headless 浏览器把 200 字符无空格串塞进 .gt-sessions-state（父级 .gt-sessions 保持 column），四档宿主宽各量一次 " +
        "scrollWidth-clientWidth 与文字盒宽：有 word-break 时溢出必须是 0、文字占宽应为负（在框内）；删掉 word-break 后必须复现 " +
        "+530 / +708 / +758 / +808 量级 —— 复现不出来说明测量前提已经变了，本条豁免该重审。",
    },
  ],
]);

/* 所有豁免的共同前提是「宽度由 align-items:stretch 决定」。显式宽度一出现，这条前提就没了。
 * width:auto / inherit 这类不构成约束（等于没写），不算「显式宽度」—— 否则守卫会为了安全误报一条假的。 */
const EXPLICIT_WIDTH_PROPS = ["width", "inline-size", "max-width", "max-inline-size"];
const NON_WIDTH = new Set(["auto", "initial", "unset", "revert", "revert-layer", "inherit"]);

/** null = 豁免成立；字符串 = 拒绝理由（警告文案里会带上，不让人猜「为什么没免」）。 */
function exemptionRejection(entry, props) {
  for (const prop of EXPLICIT_WIDTH_PROPS) {
    const value = props.get(prop);
    if (value === undefined || NON_WIDTH.has(value.toLowerCase())) continue;
    return "规则里出现了 " + prop + ":" + value + "，宽度不再由 stretch 决定";
  }
  for (const pair of entry.requireDecl || []) {
    const got = props.get(pair[0]);
    if (!got || got.toLowerCase() !== pair[1]) {
      return "规则里少了 " + pair[0] + ":" + pair[1] + "，而豁免依赖这条声明";
    }
  }
  return null;
}

/* ---------- 3. 判据 ---------- */

function normalizeValue(value) {
  return String(value).replace(/!\s*important/gi, "").trim();
}

// flex 简写的 grow 部分；认不出（如 flex: content）时返回 null。
function parseFlexGrow(value) {
  const v = normalizeValue(value).toLowerCase();
  if (!v) return null;
  if (v === "none" || v === "initial") return 0;
  if (v === "auto") return 1;
  const first = v.split(/\s+/)[0];
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(first)) return Number(first);
  return null;
}

function lintStrings(strings) {
  const rules = [];
  const flexRules = [];
  const warnings = [];
  const skipped = [];
  const exempted = [];
  for (const text of strings) {
    const rule = parseRule(text);
    if (!rule) continue;
    rules.push(rule);
    const props = new Map();
    for (const decl of rule.declarations) props.set(decl.prop, normalizeValue(decl.value));
    let grow = null;
    if (props.has("flex")) grow = parseFlexGrow(props.get("flex"));
    if (props.has("flex-grow")) {
      const g = Number(props.get("flex-grow"));
      if (Number.isFinite(g)) grow = g;
    }
    if (grow === null || !(grow > 0)) continue;
    flexRules.push(rule.selector);

    const scroll = ["overflow", "overflow-x", "overflow-y"].some((prop) => {
      const v = props.get(prop);
      if (!v) return false;
      return v
        .toLowerCase()
        .split(/\s+/)
        .some((token) => SCROLL_OVERFLOW.has(token));
    });
    if (scroll) {
      skipped.push({ selector: rule.selector, why: "有 overflow（滚动容器，自动最小尺寸为 0）" });
      continue;
    }
    const minWidth = props.get("min-width") ?? props.get("min-inline-size");
    if (minWidth !== undefined && !NON_MIN_WIDTH.has(minWidth.toLowerCase())) {
      skipped.push({ selector: rule.selector, why: "已有 min-width:" + minWidth });
      continue;
    }
    const flexText = props.get("flex") !== undefined ? "flex:" + props.get("flex") : "flex-grow:" + props.get("flex-grow");
    /* 豁免只按**整条选择器**查表（精确字符串），所以 .gt-body-x / ".gt-body .gt-child" /
     * ".gt-body,.other" 都不会命中 —— 这是「豁免不过度」的机制保证，不是靠文案约定。 */
    const entry = MEASURED_EXEMPT.get(rule.selector);
    if (entry) {
      const rejection = exemptionRejection(entry, props);
      if (rejection === null) {
        exempted.push({ selector: rule.selector, measuredOn: entry.measuredOn });
        continue;
      }
      /* 表里本来有它，但实测前提已经变了（宽度被钉死 / 依赖的声明被删）→ 照常警告，并说明原因。
       * 这一支必须走「警告」而不是「静默跳过」：守卫失效的方向只能是多报一条。 */
      warnings.push({ selector: rule.selector, flex: flexText, exemptRejected: rejection });
      continue;
    }
    warnings.push({ selector: rule.selector, flex: flexText });
  }
  /* 豁免表里一条都没命中的条目 = 死豁免（选择器改名/删除了）。它不是几何风险，
   * 但静默变死就等于把「曾经验证过的结论」挂在一个不存在的规则上，必须被看见。 */
  const seen = new Set(rules.map((rule) => rule.selector));
  const deadExempt = [...MEASURED_EXEMPT.keys()].filter((selector) => !seen.has(selector));
  return { rules, flexRules, warnings, skipped, exempted, deadExempt };
}

/* ---------- 4. 自测（喂已知会溢出的样例，验证判据本身） ---------- */

const FAKE_SOURCE = [
  "const CSS = [",
  "  '.a { flex:1 1 auto; min-width:0; }',",
  "  /* ' .b { flex:1 1 auto; } ' 在注释里，不是规则 */",
  '  ".c { flex:1 1 auto; }",',
  "  '.d { flex:1 1 auto; overflow:auto; }',",
  "];",
  "const OTHER = 'x { flex:1 1 auto; }';",
].join("\n");

// 数组被改名时走回退扫描；这里故意放一个含撇号的模板字符串，验证引号配对不会整段错位。
const FAKE_RENAMED_SOURCE = [
  "const STYLES = [",
  "  '.gt-sessions { flex:1 1 auto; min-width:0; }',",
  "  '.gt-plain { flex:1 1 auto; }',",
  "];",
  "const note = \`it's fine\`;",
  "const OTHER = 'x { flex:1 1 auto; }';",
].join("\n");

const SELF_TEST_CASES = [
  {
    name: "v1.27.0 修复前的 .gt-sessions（无 min-width:0）必须被报出来",
    css: [".gt-sessions { flex:1 1 auto; min-height:0; display:flex; flex-direction:column; }"],
    warned: [".gt-sessions"],
    clean: [],
  },
  {
    name: "修复后的 .gt-sessions（有 min-width:0）不报",
    css: [".gt-sessions { flex:1 1 auto; min-width:0; min-height:0; display:flex; flex-direction:column; }"],
    warned: [],
    clean: [".gt-sessions"],
  },
  {
    name: "滚动容器（overflow:auto）不报：自动最小尺寸本来就是 0",
    css: [".gt-scroll { flex:1 1 auto; min-height:0; overflow:auto; }"],
    warned: [],
    clean: [".gt-scroll"],
  },
  {
    name: "min-width 为具体值时不报",
    css: [".gt-search { flex:1 1 96px; min-width:48px; }"],
    warned: [],
    clean: [".gt-search"],
  },
  {
    name: "flex-grow 为 0 的项（0 0 auto）不报",
    css: [".gt-head { display:flex; flex:0 0 auto; }"],
    warned: [],
    clean: [".gt-head"],
  },
  {
    name: "只有 flex-grow 属性、没有 min-width 也报",
    css: [".grow { flex-grow:2; }"],
    warned: [".grow"],
    clean: [],
  },
  {
    name: ".gt-body 那条已实测豁免（父级 .gt-root 是 column，min-width 不在主轴）→ 不报",
    css: [".gt-body { position:relative; flex:1 1 auto; min-height:0; display:flex; }"],
    warned: [],
    clean: [".gt-body"],
  },
  {
    name: ".gt-sessions-state 那条已实测豁免（column 父级 + word-break:break-word）→ 不报",
    css: [".gt-sessions-state { flex:1 1 auto; display:flex; word-break:break-word; }"],
    warned: [],
    clean: [".gt-sessions-state"],
  },
  {
    name: "豁免只认整条选择器：形状相同但选择器不同（前缀 / 后代组合器 / 属性）仍报",
    css: [
      ".gt-body-x { flex:1 1 auto; display:flex; }",
      ".gt-body .gt-child { flex:1 1 auto; }",
      '.gt-sessions-state[data-level="warn"] { flex:1 1 auto; }',
    ],
    warned: [".gt-body-x", ".gt-body .gt-child", '.gt-sessions-state[data-level="warn"]'],
    clean: [".gt-body"],
  },
  {
    name: "结构守卫：.gt-body 一旦钉死 width，豁免失效（照常警告）",
    css: [".gt-body { position:relative; flex:1 1 auto; width:1100px; }"],
    warned: [".gt-body"],
    clean: [],
  },
  {
    name: "结构守卫：.gt-sessions-state 丢掉 word-break:break-word 后豁免失效（照常警告）",
    css: [".gt-sessions-state { flex:1 1 auto; display:flex; }"],
    warned: [".gt-sessions-state"],
    clean: [],
  },
];

function runSelfTest() {
  const results = [];
  const push = (name, ok, detail) => results.push({ name, ok, detail });

  const extracted = extractCssStrings(FAKE_SOURCE);
  const got = extracted.strings;
  const extractionOk =
    extracted.mode === "array" &&
    got.length === 3 &&
    got.filter((s) => s.includes(".a ")).length === 1 &&
    got.filter((s) => s.includes(".c ")).length === 1 &&
    got.filter((s) => s.includes(".d ")).length === 1 &&
    !got.some((s) => s.includes(".b ")) &&
    !got.some((s) => s.includes("x {"));
  push(
    "只提取 CSS 数组（注释里的规则、数组外的字符串都不算）",
    extractionOk,
    extractionOk ? `提取到 ${got.length} 条` : `提取结果不对：${JSON.stringify(got)}`,
  );

  const renamed = extractCssStrings(FAKE_RENAMED_SOURCE);
  const renamedWarned = lintStrings(renamed.strings).warnings.map((w) => w.selector);
  const renamedOk =
    renamed.mode === "fallback" &&
    renamed.strings.length === 2 &&
    renamedWarned.length === 1 &&
    renamedWarned[0] === ".gt-plain";
  push(
    "数组改名时按行走回退扫描（含模板字符串撇号也不漏规则）",
    renamedOk,
    renamedOk ? `回退提取 ${renamed.strings.length} 条，警告 ${renamedWarned.length} 条` : `回退结果不对：mode=${renamed.mode} 提取=${renamed.strings.length} 警告=${JSON.stringify(renamedWarned)}`,
  );

  for (const testCase of SELF_TEST_CASES) {
    const res = lintStrings(testCase.css);
    const warned = res.warnings.map((w) => w.selector);
    const missing = testCase.warned.filter((s) => !warned.includes(s));
    const falsePositive = testCase.clean.filter((s) => warned.includes(s));
    const ok = missing.length === 0 && falsePositive.length === 0;
    const detail = ok
      ? `警告 ${warned.length} 条`
      : [
          missing.length ? `该报没报：${missing.join(", ")}` : "",
          falsePositive.length ? `误报：${falsePositive.join(", ")}` : "",
        ]
          .filter(Boolean)
          .join("；");
    push(testCase.name, ok, detail);
  }

  /* 豁免表的死条目：目标文件里一条都没命中时必须被点名，不能静默跳过。
   * 这一步同时证明豁免表是**按实际规则**结算的，而不是无条件跳过。 */
  const deadProbe = lintStrings([".gt-plain { flex:1 1 auto; }"]);
  const deadOk =
    deadProbe.deadExempt.length === MEASURED_EXEMPT.size &&
    MEASURED_EXEMPT.size > 0 &&
    deadProbe.warnings.length === 1 &&
    deadProbe.exempted.length === 0;
  push(
    "豁免表命中不到任何规则时会被点成死条目（deadExempt），不会静默变死",
    deadOk,
    deadOk ? `表 ${MEASURED_EXEMPT.size} 条全部被点名为死条目` : `死条目结算不对：dead=${JSON.stringify(deadProbe.deadExempt)} 表=${MEASURED_EXEMPT.size} 警告=${deadProbe.warnings.length}`,
  );

  const failed = results.filter((r) => !r.ok);
  console.log(`[css-geometry] self-test: ${results.length - failed.length}/${results.length} 通过`);
  for (const r of results) console.log(`  ${r.ok ? "✅" : "❌"} ${r.name}（${r.detail}）`);
  if (failed.length > 0) {
    console.log(`CSS-GEOMETRY=SELFTEST FAIL  (${failed.length} 条失败)`);
    return 1;
  }
  console.log("CSS-GEOMETRY=SELFTEST PASS");
  return 0;
}

/* ---------- 5. 入口 ---------- */

function printHelp() {
  console.log(`[css-geometry] flex 项几何检查

用法：
  node scripts/lint-css-geometry.mjs                检查 client.js（有警告 exit 0）
  node scripts/lint-css-geometry.mjs --strict       有警告即 exit 1
  node scripts/lint-css-geometry.mjs --self-test    验证检查器本身
  node scripts/lint-css-geometry.mjs --file <path>  检查指定文件
  node scripts/lint-css-geometry.mjs --help

判据：flex-grow>0 且无 overflow（auto/hidden/scroll）且无有效 min-width → 警告。
豁免：MEASURED_EXEMPT 里的整条选择器不报（column 方向 flex 项，min-width 不在主轴 —— 逐条实测，
      每条写着凭什么 / 何时失效 / 怎么重测；规则出现显式宽度或丢掉被依赖的声明时豁免自动失效）。
      豁免不算警告：--strict 也放过它，因为它不是「没查」，是「查过且测过」。
退出码：0 通过（非 strict 时警告不阻断）；1 strict 下警告 / 自测失败；2 读不到或解析失败。`);
}

function report(targetPath, extracted, res, strict) {
  const label = targetPath.replace(/\\/g, "/").split("/").pop();
  console.log(
    `[css-geometry] ${label} → ${res.rules.length} 条 CSS 规则，其中 ${res.flexRules.length} 条 flex-grow>0` +
      (extracted.mode === "fallback" ? "（未找到 CSS 数组，已回退为全文件扫描）" : ""),
  );
  for (const w of res.warnings) {
    /* 这里**不能**写「实测未溢出」：本脚本是纯静态分析，从不渲染、也从不测量任何矩形。
     * v1.27.0 那个真 bug 就是 .gt-sessions 缺 min-width:0，实测溢出 345px ——
     * 若文案声称「实测未溢出」，就是在替代码打下它没做过的保证。
     * 只说静态事实：有什么、缺什么、什么条件下会坏。 */
    const rejected = w.exemptRejected
      ? `；豁免表里本来有这条，但结构守卫拒绝了豁免：${w.exemptRejected} —— 实测前提变了，请重新测量（见 MEASURED_EXEMPT.recheck）`
      : "";
    console.log(`  ⚠️  ${w.selector}  ${w.flex} 且无 min-width:0、也没有 overflow 兜底（静态判断：父级是 flex 且内容变宽时会撑破容器；是否真的溢出不归本脚本管）` + rejected);
  }
  if (res.exempted.length > 0) {
    const names = res.exempted.map((entry) => entry.selector).join("、");
    console.log(
      `  实测豁免 ${res.exempted.length} 条（${names}）：column 方向 flex 项，min-width 不在主轴上 —— ` +
        "加 min-width:0 是 no-op（实测逐像素相同），依据与失效条件见脚本内 MEASURED_EXEMPT；豁免不算警告（--strict 也放过它，因为它不是「没查」而是「查过且测过」）",
    );
  }
  if (res.deadExempt.length > 0) {
    console.log(
      `  ❗  豁免表里有 ${res.deadExempt.length} 条没命中任何规则（${res.deadExempt.join("、")}）：` +
        "选择器可能改名/删除了，豁免已经变成死的 —— 回来更新或删掉 MEASURED_EXEMPT，别让它继续假装被验证过",
    );
  }
  if (res.warnings.length === 0) {
    console.log(`  ✅  全部合规（${res.skipped.length} 条有 min-width 或 overflow）`);
  } else if (res.skipped.length > 0) {
    console.log(`  另 ${res.skipped.length} 条因已有 min-width 或 overflow 而跳过`);
  }
  if (strict && res.warnings.length > 0) {
    console.log(`CSS-GEOMETRY=warn  (${res.warnings.length} 条警告，--strict 下视为失败)`);
    return 1;
  }
  console.log(`CSS-GEOMETRY=ok  (${res.warnings.length} 条警告)`);
  return 0;
}

function main(argv) {
  const strict = argv.includes("--strict");
  if (argv.includes("--help") || argv.includes("-h")) {
    printHelp();
    return 0;
  }
  if (argv.includes("--self-test")) return runSelfTest();

  let target = DEFAULT_TARGET;
  const fileIdx = argv.indexOf("--file");
  if (fileIdx >= 0) {
    const value = argv[fileIdx + 1];
    if (!value) {
      console.error("[css-geometry] --file 缺少路径参数");
      return 2;
    }
    target = resolve(process.cwd(), value);
  }

  const unknown = argv.filter((a) => a !== "--strict" && a !== "--self-test" && a !== "--help" && a !== "-h" && a !== "--file" && !(fileIdx >= 0 && argv.indexOf(a) === fileIdx + 1));
  if (unknown.length > 0) {
    console.error(`[css-geometry] 未知参数：${unknown.join(" ")}`);
    return 2;
  }

  try {
    const source = readFileSync(target, "utf8");
    const extracted = extractCssStrings(source);
    if (extracted.strings.length === 0) {
      console.error("[css-geometry] 解析失败：没从目标文件里提取到任何 CSS 规则字符串");
      return 2;
    }
    const res = lintStrings(extracted.strings);
    if (res.flexRules.length === 0) {
      console.error("[css-geometry] 解析失败：提取到了 CSS，但一条 flex 规则都没认出来（检查器可能过期）");
      return 2;
    }
    return report(target, extracted, res, strict);
  } catch (err) {
    console.error(`[css-geometry] 出错：${err && err.message ? err.message : String(err)}`);
    return 2;
  }
}

process.exit(main(process.argv.slice(2)));
