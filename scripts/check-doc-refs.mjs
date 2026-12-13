#!/usr/bin/env node
// 文档引用完整性检查器：把「引用了不存在的东西」变成可执行的检查。
//
// ## 为什么需要（两次真实的编造）
// 1) v1.40.0：给 worker 的口径清单里写了 5 个指标名（stepsPerTurn 等），
//    其中几个在代码里根本不存在，靠 worker 逐项 grep 才发现。
// 2) v1.41.0：brief 里写「这是 v1.29.0『解析了字段 != 渲染了字段』的第二次发作」，
//    全仓库 grep 该短语 0 命中 —— 那句话是凭记忆编的。
// 两次都是「引用了一个不存在的先例」，两次都只能靠别人核对源码兜住。
// 人工核对靠不住，所以把它写成三条可执行判据。
//
// ## 三类判据
//   C1 「第 N 节」引用必须真的存在。节号定义取自 docs/ARCHITECTURE.md 行首的 "## <N>."；
//      引用取自全部文档里的「第 N 节」。比较用**数字精确相等**，不做前缀/子串匹配：
//      「第 33 节」存在不能证明「第 3 节」存在。
//   C2 CHANGELOG.md 里的「见 vX.Y.Z」必须在该文件里有 "## [X.Y.Z]" 定义。
//      只查 CHANGELOG 内部：跨文件版本引用依赖 git tag，离线不可判。
//   C3 文档里提到的 scripts/*.mjs、test/*.mjs、docs/*.md 必须真的存在。
//      一律相对仓库根判断，不做路径穿越。
//
// 与 scripts/docs-check.mjs 的分工：docs-check 只扫 README.md + docs/*.md，且允许
// 「相对引用它的文档所在目录」解析；本脚本扫**全部** *.md（含 CHANGELOG / CONTRIBUTING /
// examples / icons），路径一律按仓库根判断；节号引用与版本引用是 docs-check 完全不查的两类。
//
// 零依赖：只用 node:fs / node:path / node:url。
//
// ## 退出码
//   0 = 全部通过
//   1 = 发现悬空引用，或自测有用例未通过（结论为否，不是程序出错）
//   2 = 关键文件缺失 / 参数错误
//
// ## 用法
//   node scripts/check-doc-refs.mjs                 跑三类检查
//   node scripts/check-doc-refs.mjs --self-test     用内置夹具验证检查器真的会红
//   node scripts/check-doc-refs.mjs --skip c1       临时跳过某类检查（排障 / 反向验证用）
//   node scripts/check-doc-refs.mjs --json          机器可读输出
//   node scripts/check-doc-refs.mjs --help

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ARCH_DOC = "docs/ARCHITECTURE.md";
const CHANGELOG_DOC = "CHANGELOG.md";
const SKIP_DIRS = new Set([".git", "node_modules"]);

const SECTION_DEF_RE = /^##[ \t]+(\d+)\./gm;          // 节号定义：行首 "## 12."
const SECTION_REF_RE = /第[ \t]*(\d+)[ \t]*节/g;      // 节号引用：第 12 节 / 第12节
const VERSION_DEF_RE = /^##[ \t]+\[(\d+\.\d+\.\d+)\]/gm; // 版本定义：行首 "## [1.2.3]"
const VERSION_REF_RE = /见[ \t]*v?(\d+\.\d+\.\d+)/g;    // 版本引用：见 v1.2.3 / 见 1.2.3
// 只认这三类仓库内相对路径；前后都不许粘在别的路径片段上（排除 ../scripts/x.mjs）。
const FILE_REF_RE = /(?<![\w./\\-])((?:scripts|test)\/[a-z0-9-]+\.mjs|docs\/[\w.-]+\.md)(?![\w.\\-])/g;
// 带 ../ 前缀的文档相对引用：按「只相对仓库根判断、不跟随路径穿越」的约定跳过，但要数出来，
// 否则「跳过了几处」本身就成了不透明的缺口。
const TRAVERSAL_REF_RE = /(?:\.\.\/)+(?:(?:scripts|test)\/[a-z0-9-]+\.mjs|docs\/[\w.-]+\.md)/g;

const CHECKS = ["c1", "c2", "c3"];
const CHECK_LABEL = {
  c1: "C1 第 N 节引用",
  c2: "C2 CHANGELOG 版本引用",
  c3: "C3 仓库内文件引用",
};

// 中文按 2 列宽估算，否则三行标签对不齐。
function displayWidth(text) {
  let width = 0;
  for (const ch of text) width += ch.codePointAt(0) > 0x2e7f ? 2 : 1;
  return width;
}

function padLabel(text, width) {
  return text + " ".repeat(Math.max(0, width - displayWidth(text)));
}

const LABEL_WIDTH = Math.max(...CHECKS.map((c) => displayWidth(CHECK_LABEL[c]))) + 4;

/* ---------- 通用工具 ---------- */

function lineNumberOf(text, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) if (text.charCodeAt(i) === 10) line += 1;
  return line;
}

// 在给定文本里找全部引用；返回 { doc, line, value }。
function scanRefs(text, source, docPath) {
  const re = new RegExp(source.source, source.flags.includes("g") ? source.flags : source.flags + "g");
  const refs = [];
  for (const m of text.matchAll(re)) {
    refs.push({ doc: docPath, line: lineNumberOf(text, m.index), value: m[1] });
  }
  return refs;
}

function isInsideRoot(abs) {
  const rel = relative(REPO_ROOT, abs);
  return rel !== "" && !rel.startsWith("..") && !rel.startsWith("/") && !/^[A-Za-z]:/.test(rel);
}

/* ---------- C1 / C2 / C3 判据 ---------- */

function checkSectionRefs(docs, skip) {
  if (skip.has("c1")) return { stats: null, findings: [] };
  const arch = docs.find((d) => d.path === ARCH_DOC);
  const sections = new Set();
  if (arch) {
    for (const m of arch.text.matchAll(SECTION_DEF_RE)) sections.add(Number(m[1]));
  }
  const max = sections.size ? Math.max(...sections) : 0;
  const refs = docs.flatMap((d) => scanRefs(d.text, SECTION_REF_RE, d.path));
  const findings = [];
  for (const ref of refs) {
    const n = Number(ref.value);
    if (sections.has(n)) continue;
    findings.push({
      check: "c1",
      doc: ref.doc,
      line: ref.line,
      message: "第 " + n + " 节（最大只到 " + max + "，共定义 " + sections.size + " 节）",
    });
  }
  return { stats: { refs: refs.length, sections: sections.size, max, dangling: findings.length }, findings };
}

function checkVersionRefs(docs, skip) {
  if (skip.has("c2")) return { stats: null, findings: [] };
  const cl = docs.find((d) => d.path === CHANGELOG_DOC);
  const versions = new Set();
  if (cl) {
    for (const m of cl.text.matchAll(VERSION_DEF_RE)) versions.add(m[1]);
  }
  const refs = cl ? scanRefs(cl.text, VERSION_REF_RE, cl.path) : [];
  const findings = [];
  for (const ref of refs) {
    if (versions.has(ref.value)) continue;
    findings.push({
      check: "c2",
      doc: ref.doc,
      line: ref.line,
      message: "见 " + ref.value + "（CHANGELOG 里没有该版本的定义，已定义 " + versions.size + " 个）",
    });
  }
  return { stats: { refs: refs.length, versions: versions.size, dangling: findings.length }, findings };
}

function checkFileRefs(docs, skip) {
  if (skip.has("c3")) return { stats: null, findings: [] };
  const refs = docs.flatMap((d) => scanRefs(d.text, FILE_REF_RE, d.path));
  const unique = new Set(refs.map((r) => r.value));
  let skipped = 0;
  for (const d of docs) skipped += [...d.text.matchAll(new RegExp(TRAVERSAL_REF_RE.source, "g"))].length;
  const findings = [];
  for (const ref of refs) {
    const abs = resolve(REPO_ROOT, ref.value);
    // 越界路径不猜、不跟随，直接不判。
    if (!isInsideRoot(abs)) continue;
    if (existsSync(abs)) continue;
    findings.push({
      check: "c3",
      doc: ref.doc,
      line: ref.line,
      message: "提到 " + ref.value + "，仓库里没有这个文件",
    });
  }
  return { stats: { refs: refs.length, unique: unique.size, skipped, dangling: findings.length }, findings };
}

function runChecks(docs, options = {}) {
  const skip = options.skip ?? new Set();
  const parts = [checkSectionRefs(docs, skip), checkVersionRefs(docs, skip), checkFileRefs(docs, skip)];
  return {
    docs: docs.length,
    stats: { c1: parts[0].stats, c2: parts[1].stats, c3: parts[2].stats },
    findings: parts.flatMap((p) => p.findings),
  };
}

/* ---------- 真实仓库：收集文档 ---------- */

function collectDocs() {
  const out = [];
  const walk = (relDir) => {
    const abs = relDir ? join(REPO_ROOT, relDir) : REPO_ROOT;
    for (const ent of readdirSync(abs, { withFileTypes: true })) {
      if (ent.name.startsWith(".")) continue;
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue;
        walk(relDir ? relDir + "/" + ent.name : ent.name);
      } else if (ent.isFile() && ent.name.endsWith(".md")) {
        out.push(relDir ? relDir + "/" + ent.name : ent.name);
      }
    }
  };
  walk("");
  return out.sort();
}

function readDocs(paths) {
  return paths.map((path) => ({ path, text: readFileSync(join(REPO_ROOT, path), "utf8") }));
}

/* ---------- 自测夹具（--self-test） ---------- */

function range(from, to) {
  const out = [];
  for (let n = from; n <= to; n += 1) out.push(n);
  return out;
}

// sections = 该夹具里 ARCHITECTURE.md 实际定义的节号；changelog = CHANGELOG.md 正文；
// docs = 额外的普通文档正文。夹具节标题故意不含「第 N 节」字样，避免自己给自己造引用。
function fixture(spec) {
  const docs = [];
  if (spec.sections) {
    docs.push({
      path: ARCH_DOC,
      text: spec.sections.map((n) => "## " + n + ". 夹具小节\n").join("\n"),
    });
  }
  if (spec.changelog) docs.push({ path: CHANGELOG_DOC, text: spec.changelog });
  (spec.docs ?? []).forEach((text, i) => docs.push({ path: "docs/FIXTURE-" + i + ".md", text }));
  return docs;
}

const SELF_TEST_CASES = [
  {
    id: "c1-section-missing",
    why: "引用第 63 节，夹具只定义 1-49 节",
    expect: { c1: "fail", c2: "pass", c3: "pass" },
    build: () => fixture({ sections: range(1, 49), docs: ["历史见第 63 节。"] }),
  },
  {
    id: "c1-boundary-max",
    why: "引用第 49 节 = 最大节号，必须绿（边界）",
    expect: { c1: "pass", c2: "pass", c3: "pass" },
    build: () => fixture({ sections: range(1, 49), docs: ["细节见第 49 节。"] }),
  },
  {
    id: "c1-over-max",
    why: "引用第 50 节，比最大节号多 1",
    expect: { c1: "fail", c2: "pass", c3: "pass" },
    build: () => fixture({ sections: range(1, 49), docs: ["细节见第 50 节。"] }),
  },
  {
    id: "c1-exact-digits-both-exist",
    why: "第 3 节与第 33 节都存在，两个引用都要绿",
    expect: { c1: "pass", c2: "pass", c3: "pass" },
    build: () => fixture({ sections: [3, 33], docs: ["见第 3 节；也见第 33 节。"] }),
  },
  {
    id: "c1-exact-digits-prefix",
    why: "只有 33 节、没有 3 节时，第 3 节必须红（不许被 33 顶替）",
    expect: { c1: "fail", c2: "pass", c3: "pass" },
    build: () => fixture({ sections: [33], docs: ["见第 3 节。"] }),
  },
  {
    id: "c2-version-undefined",
    why: "CHANGELOG 只定义 1.0.0，却写「见 v9.9.9」",
    expect: { c1: "pass", c2: "fail", c3: "pass" },
    build: () =>
      fixture({
        sections: range(1, 49),
        changelog: `## [1.0.0] - 2026-01-01

旧写法见 v9.9.9。
`,
      }),
  },
  {
    id: "c3-file-missing",
    why: "提到一个确实不存在的脚本文件",
    expect: { c1: "pass", c2: "pass", c3: "fail" },
    build: () => fixture({ sections: range(1, 49), docs: ["跑 `scripts/definitely-missing-xyz.mjs`。"] }),
  },
  {
    id: "all-valid",
    why: "反例：第 1 节 / 已定义版本 / 真实存在的脚本，看起来都该绿且确实绿",
    expect: { c1: "pass", c2: "pass", c3: "pass" },
    build: () =>
      fixture({
        sections: range(1, 49),
        changelog: `## [1.0.0] - 2026-01-01

背景见 1.0.0。
`,
        docs: ["总览见第 1 节；PII 扫描在 `scripts/pii-scan.mjs` 里。"],
      }),
  },
];

function renderCheckResult(check, findings) {
  const hit = findings.filter((f) => f.check === check);
  return { verdict: hit.length > 0 ? "fail" : "pass", count: hit.length };
}

function runSelfTest(skip) {
  console.log("文档引用完整性检查器 · 自测（期望值全部来自已知答案夹具）");
  if (skip.size) console.log("已跳过：" + [...skip].join(", "));
  console.log("");
  let failed = 0;
  for (const c of SELF_TEST_CASES) {
    const { findings } = runChecks(c.build(), { skip });
    const parts = [];
    let ok = true;
    for (const check of CHECKS) {
      const want = c.expect[check];
      if (!want) continue;
      const got = renderCheckResult(check, findings);
      if (got.verdict !== want) ok = false;
      const shape = want === "fail" ? "期望红" : "期望绿";
      const real = got.verdict === "fail" ? "实际红" : "实际绿";
      parts.push(check + " " + shape + "/" + real + (got.count ? "（" + got.count + " 条）" : ""));
    }
    if (!ok) failed += 1;
    const mark = ok ? "PASS" : "FAIL";
    console.log("  " + mark + "  " + c.id.padEnd(26) + " " + parts.join("  ") + "   [" + c.why + "]");
    if (!ok) {
      const detail = findings.map((f) => f.check + " " + f.doc + ":" + f.line + " " + f.message).join(" | ");
      console.log("        期望与实际不一致；实际捕获：" + (detail || "（无）"));
    }
  }
  console.log("");
  const total = SELF_TEST_CASES.length;
  console.log("自测：" + total + " 条用例，" + (total - failed) + " 条通过，" + failed + " 条未通过");
  return failed === 0 ? 0 : 1;
}

/* ---------- 真实运行 ---------- */

function describeStats(stats) {
  if (!stats) return "[已跳过]";
  if (stats.max !== undefined) {
    return "引用 " + stats.refs + " 处 / 定义 " + stats.sections + " 节（最大 " + stats.max + "）→ 悬空 " + stats.dangling;
  }
  if (stats.versions !== undefined) {
    return "引用 " + stats.refs + " 处 / 定义 " + stats.versions + " 个版本 → 悬空 " + stats.dangling;
  }
  if (stats.skipped !== undefined) {
    const head = stats.skipped
      ? "引用 " + stats.refs + " 处（另跳过 " + stats.skipped + " 处 ../ 相对引用）"
      : "引用 " + stats.refs + " 处";
    return head + " / 唯一文件 " + stats.unique + " 个 → 不存在 " + stats.dangling;
  }
  return "引用 " + stats.refs + " 处 / 唯一文件 " + stats.unique + " 个 → 不存在 " + stats.dangling;
}

function printHelp() {
  console.log(`文档引用完整性检查器（零依赖）

扫描全部 *.md，检查三类悬空引用：
  C1 「第 N 节」→ docs/ARCHITECTURE.md 里必须有 "## <N>." 定义（数字精确相等）
  C2 「见 vX.Y.Z」→ CHANGELOG.md 里必须有 "## [X.Y.Z]" 定义（只查文件内部）
  C3 scripts/*.mjs / test/*.mjs / docs/*.md → 相对仓库根必须真实存在

用法：
  node scripts/check-doc-refs.mjs                跑三类检查
  node scripts/check-doc-refs.mjs --self-test    内置已知答案夹具，验证检查器真的会红
  node scripts/check-doc-refs.mjs --skip c1,c2   临时跳过某些检查（排障 / 反向验证）
  node scripts/check-doc-refs.mjs --json         机器可读输出
  node scripts/check-doc-refs.mjs --help

退出码：0 = 全绿；1 = 有悬空引用或自测未通过（结论为否）；2 = 文件缺失 / 参数错误。`);
}

function parseArgs(argv) {
  const opts = { selfTest: false, json: false, skip: new Set(), help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--self-test") opts.selfTest = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--skip") {
      const value = argv[i + 1];
      i += 1;
      if (!value) throw new Error("--skip 需要取值（c1,c2,c3）");
      for (const part of String(value).split(",")) {
        const key = part.trim().toLowerCase();
        if (!CHECKS.includes(key)) throw new Error("--skip 不认识检查项：" + part);
        opts.skip.add(key);
      }
    } else if (arg.startsWith("--skip=")) {
      for (const part of arg.slice("--skip=".length).split(",")) {
        const key = part.trim().toLowerCase();
        if (!CHECKS.includes(key)) throw new Error("--skip 不认识检查项：" + part);
        opts.skip.add(key);
      }
    } else {
      throw new Error("不认识的参数：" + arg);
    }
  }
  return opts;
}

function main(argv) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    console.error("参数错误：" + error.message);
    console.error("用 --help 看用法。");
    return 2;
  }
  if (opts.help) {
    printHelp();
    return 0;
  }

  const paths = collectDocs();
  const missingKeyDocs = [ARCH_DOC, CHANGELOG_DOC].filter((rel) => !paths.includes(rel));
  if (missingKeyDocs.length) {
    console.error("关键文件缺失：" + missingKeyDocs.join(", "));
    return 2;
  }

  if (opts.selfTest) return runSelfTest(opts.skip);

  const result = runChecks(readDocs(paths), { skip: opts.skip });
  const ok = result.findings.length === 0;

  if (opts.json) {
    console.log(JSON.stringify({ ok, docs: result.docs, stats: result.stats, findings: result.findings }, null, 2));
    return ok ? 0 : 1;
  }

  console.log("文档引用完整性检查");
  console.log("  扫描文档：" + result.docs + " 个（全部 *.md，含 CHANGELOG / CONTRIBUTING / examples / icons）");
  console.log("");
  for (const check of CHECKS) {
    const stats = result.stats[check];
    console.log("  " + padLabel(CHECK_LABEL[check], LABEL_WIDTH) + describeStats(stats));
  }
  console.log("");
  if (!ok) {
    for (const f of result.findings) {
      console.log("FAIL  " + f.check + "  " + f.doc + ":" + f.line + "  " + f.message);
    }
    console.log("");
    console.log("结论：失败（" + result.findings.length + " 条悬空引用）");
    return 1;
  }
  const scope = opts.skip.size
    ? "（已跳过 " + [...opts.skip].join(",") + "，其余检查通过）"
    : "（三类检查全绿，悬空引用 0 条）";
  console.log("结论：通过" + scope);
  return 0;
}

process.exitCode = main(process.argv.slice(2));
