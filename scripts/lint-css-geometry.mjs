#!/usr/bin/env node
// CSS 几何静态检查：flex 项缺 min-width:0 / overflow 时，内容一变宽就会把容器撑破（右侧被裁）。
// 判据（CSS 规范）：flex 项默认 min-width:auto，不允许收缩到内容宽度以下；
// 但滚动容器（overflow 为 auto/hidden/scroll）的自动最小尺寸是 0，所以不需要 min-width:0。
// 只报警告、不阻断 CI；--strict 时警告算失败；脚本自身出错 exit 2。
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
    warnings.push({
      selector: rule.selector,
      flex: props.get("flex") !== undefined ? "flex:" + props.get("flex") : "flex-grow:" + props.get("flex-grow"),
    });
  }
  return { rules, flexRules, warnings, skipped };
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
    name: ".gt-body 那类（min-height:0 + display:flex，但没有 min-width）也报",
    css: [".gt-body { position:relative; flex:1 1 auto; min-height:0; display:flex; }"],
    warned: [".gt-body"],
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
    console.log(`  ⚠️  ${w.selector}  ${w.flex} 且无 min-width:0、也没有 overflow 兜底（静态判断：父级是 flex 且内容变宽时会撑破容器；是否真的溢出不归本脚本管）`);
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
