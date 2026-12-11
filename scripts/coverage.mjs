#!/usr/bin/env node
/**
 * GitTree 测试覆盖率体检（零依赖，只用 Node 内置的 V8 coverage）
 *
 * 为什么不用 c8 / nyc / istanbul：本仓库零依赖、零 devDeps，装覆盖率工具会破坏这条约定。
 * Node 自带 V8 覆盖率：给子进程设 NODE_V8_COVERAGE=<目录>，进程正常退出时会写 *.json，
 * 里面是每个脚本的 functions[].ranges[]（startOffset / endOffset / count）。
 * 由此可算出「哪些函数一次都没跑过」，零依赖。
 *
 * 两条判断（写在最前面，免得以后有人误用）：
 *
 * 1) client.js 的「从未执行」比例高是正常的。它是 React 组件，大量事件处理器
 *    （点击 / 拖拽 / 键盘 / 各种交互分支）在 test/logic.mjs 的 vm 冒烟测试里根本跑不到。
 *    这个比例是体检指标，不是 KPI；不要为了把它刷下去写一堆假测试。
 *
 * 2) 这个脚本不是 CI 闸门。不设阈值、不因覆盖率低返回非零，报告完就是 exit 0。
 *    覆盖率是体检，不是门禁；只有脚本自己崩了才会非零退出。
 *
 * 用法：node scripts/coverage.mjs（无参数）
 * 输出：index.js / client.js 各自的函数总数、从未执行数，以及死函数的行号 / 字节数 / 名字。
 * 临时目录：os.tmpdir() 下的随机目录，跑完（含异常）在 finally 里删；不写进仓库。
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import os from "node:os";
import process from "node:process";

// 仓库根：从本文件位置推出来，不写死任何绝对路径（PII 扫描要求）。
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// 要跑的三个测试。某个失败不提前退出，剩下的照跑。
const TESTS = ["test/logic.mjs", "test/apps-host.mjs", "test/examples.mjs"];

// 只分析这两个产物文件；顺序即报告顺序。
const TARGETS = ["index.js", "client.js"];

// 每个文件最多列多少条死函数（避免一次刷屏）。
const MAX_LIST = 40;

// 单个测试的超时（毫秒）。测试本身都是秒级，留宽一点防止卡死。
const TEST_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * 建临时目录。清空放在这里做一次：整个流程共用一个目录，三个测试的 *.json 累积合并，
 * 所以不能在每个测试之间清（那会丢掉前一个测试的数据、把覆盖率算低）。
 */
function makeCoverageDir() {
  const dir = join(os.tmpdir(), "gittree-v8cov-" + process.pid + "-" + Date.now().toString(36));
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** 用 NODE_V8_COVERAGE 跑测试；cwd 指到仓库根，env 里塞绝对路径的目录。 */
function runTest(testFile, covDir) {
  const startedAt = Date.now();
  const result = spawnSync(process.execPath, [testFile], {
    cwd: REPO_ROOT,
    env: { ...process.env, NODE_V8_COVERAGE: covDir },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: TEST_TIMEOUT_MS,
    windowsHide: true,
  });
  const ms = Date.now() - startedAt;
  let code = null;
  let note = "";
  if (result.error) note = "spawn 失败：" + result.error.message;
  else if (result.signal) note = "被信号 " + result.signal + " 终止";
  else code = result.status;
  return { testFile, code, note, ms, stdout: result.stdout || "", stderr: result.stderr || "" };
}

/** 给人看的状态：正常退出显示 exit N，没能正常结束则说清原因（超时 / 信号 / 起不来）。 */
function statusOf(run) {
  return run.code === null ? "exit ?（" + run.note + "）" : "exit " + run.code;
}

/** 报告里统一口径的一句失败描述。 */
function failureOf(run) {
  return run.code === null ? "该测试未正常结束（" + run.note + "）" : "该测试退出码 " + run.code;
}

/** 读回所有 coverage JSON 的 result 数组；坏文件跳过，不让一个坏 JSON 崩掉整个报告。 */
function readCoverageRecords(covDir) {
  let names;
  try {
    names = readdirSync(covDir);
  } catch {
    return [];
  }
  const records = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(covDir, name), "utf8"));
      if (Array.isArray(parsed.result)) records.push(...parsed.result);
    } catch {
      // 忽略：进程写到一半被杀会留下半个 JSON。
    }
  }
  return records;
}

/**
 * 合并同一文件的多次 coverage：同一函数会在多个进程里各出现一次，取最大 count
 * （某进程里跑过就算跑过）。函数的身份用「名字 + 起始偏移 + 结束偏移」，比只认名字稳。
 */
function mergeFunctions(records, fileName) {
  const suffix = "/" + fileName;
  const merged = new Map();
  for (const script of records) {
    if (typeof script.url !== "string" || !script.url.endsWith(suffix)) continue;
    if (script.url.includes("/node_modules/")) continue;
    if (!Array.isArray(script.functions)) continue;
    for (const fn of script.functions) {
      const range = Array.isArray(fn.ranges) ? fn.ranges[0] : null;
      if (!range || typeof range.startOffset !== "number") continue;
      const name = typeof fn.functionName === "string" ? fn.functionName : "";
      const key = name + "\u0000" + range.startOffset + "\u0000" + range.endOffset;
      const prev = merged.get(key);
      if (!prev || range.count > prev.count) {
        merged.set(key, {
          name,
          count: typeof range.count === "number" ? range.count : 0,
          start: range.startOffset,
          end: range.endOffset,
        });
      }
    }
  }
  return [...merged.values()];
}

/** 偏移 → 1 基行号。源码只在需要时才读，读不到就返回 null（输出里显示 ?）。 */
function makeLineResolver(fileName) {
  let text = null;
  try {
    text = readFileSync(join(REPO_ROOT, fileName), "utf8");
  } catch {
    text = null;
  }
  if (text === null) return () => null;
  // 预扫换行位置，二分查偏移所在行，避免每个函数都切一次大字符串。
  const breaks = [];
  for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) breaks.push(i);
  return (offset) => {
    let lo = 0;
    let hi = breaks.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (breaks[mid] < offset) lo = mid + 1;
      else hi = mid;
    }
    return lo + 1;
  };
}

function labelOf(fn) {
  if (fn.name) return fn.name;
  return fn.start === 0 ? "(root)" : "(anonymous)";
}

function printFileReport(fileName, functions) {
  if (functions.length === 0) {
    console.log("=== " + fileName + " ===");
    console.log("  （没有 " + fileName + " 的 coverage 条目，已跳过）");
    console.log("");
    return { total: 0, dead: 0 };
  }
  const dead = functions.filter((fn) => fn.count === 0).sort((a, b) => a.start - b.start);
  const total = functions.length;
  const percent = total === 0 ? 0 : Math.round((dead.length * 100) / total);
  const lineOf = makeLineResolver(fileName);

  console.log("=== " + fileName + " ===");
  console.log("  函数总数: " + total + "   从未执行: " + dead.length + " (" + percent + "%)");
  for (const fn of dead.slice(0, MAX_LIST)) {
    const line = lineOf(fn.start);
    const lineText = (line === null ? "?" : String(line)).padStart(4);
    const sizeText = (fn.end - fn.start) + "B";
    console.log("  L " + lineText + " " + sizeText.padStart(7) + "  " + labelOf(fn));
  }
  if (dead.length > MAX_LIST) {
    console.log("  … 另有 " + (dead.length - MAX_LIST) + " 个死函数未列出（按行号排序取前 " + MAX_LIST + " 条）");
  }
  console.log("");
  return { total, dead: dead.length };
}

function main() {
  let covDir = null;
  try {
    covDir = makeCoverageDir();
    console.log("V8 覆盖率体检（零依赖）  仓库：" + basename(REPO_ROOT));
    console.log("临时目录：os.tmpdir() 下（跑完即删，不进仓库）");
    console.log("");
    console.log("=== 运行测试 ===");

    const runs = [];
    for (const testFile of TESTS) {
      const run = runTest(testFile, covDir);
      runs.push(run);
      const tail = run.code === 0 ? "" : "  ← " + (run.code === null ? "其余照跑" : failureOf(run) + "，其余照跑");
      console.log("  " + testFile.padEnd(22) + statusOf(run) + "  (" + run.ms + "ms)" + tail);
    }
    console.log("");

    const failed = runs.filter((run) => run.code !== 0);
    for (const run of failed) {
      const snippet = (run.stderr.trim() || run.stdout.trim()).split(/\r?\n/).slice(-6).join("\n");
      if (snippet) {
        console.log("--- " + run.testFile + " 输出末尾（" + failureOf(run) + "）---");
        console.log(snippet);
        console.log("");
      }
    }

    const records = readCoverageRecords(covDir);
    if (records.length === 0) {
      console.log("没拿到 coverage 数据（临时目录里没有可解析的 *.json）");
      console.log("常见原因：某个测试在写文件前就崩了，或 NODE_V8_COVERAGE 目录不可写。");
      return 0;
    }

    console.log("=== 覆盖率 ===");
    console.log("");
    const summary = {};
    for (const target of TARGETS) {
      summary[target] = printFileReport(target, mergeFunctions(records, target));
    }

    console.log("=== 解读 ===");
    console.log("1) client.js 的「从未执行」比例高是正常的：它是 React 组件，大量事件处理器");
    console.log("   （点击 / 拖拽 / 键盘）在 vm 冒烟测试里跑不到。这是体检指标，不是 KPI，别拿它刷分。");
    console.log("2) 本脚本不是 CI 闸门：不设阈值、不因覆盖率低退出非零。覆盖率是体检，不是门禁。");
    console.log("3) 行号由 V8 的字节偏移换算，与源码一致；匿名函数显示为 (anonymous)，整文件包裹显示 (root)。");
    if (failed.length > 0) {
      console.log("4) 有测试没跑通（" + failed.map((run) => run.testFile + " " + failureOf(run)).join("；") + "），");
      console.log("   上面的覆盖率只反映真正跑到的部分，别当完整口径。");
    }
    console.log("");
    return 0;
  } catch (error) {
    console.error("[coverage] 脚本自身出错：" + (error && error.stack ? error.stack : String(error)));
    return 1;
  } finally {
    if (covDir) {
      // 删不掉也不许抛错：临时文件残留比让报告失败更无害。
      try {
        rmSync(covDir, { recursive: true, force: true });
      } catch {
        // 忽略。
      }
    }
  }
}

process.exit(main());
