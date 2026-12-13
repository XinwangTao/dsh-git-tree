#!/usr/bin/env node
/**
 * 文档一致性闸门：把「文档写错了」变成 CI 能抓到的事。
 *
 * ## 为什么需要
 *
 * README 曾把 npm test 写成 4 步（两个 --check + 两个测试），而当时它已是 11 步：
 * 多了三条 --check、test/examples.mjs、CHANGELOG 闸门与 test/install.mjs（接进本脚本后是 12 步）。
 * 外部贡献者据此以为 npm test 只测两个文件，不知道它还会跑安装测试与 CHANGELOG 闸门。
 * 这正是「文档存在 != 文档准确」，和 v1.14/1.15/1.16 修的「存在 != 有效」是同一个模式。
 *
 * ## 判据
 *   1. 文档里的 npm run <x> 必须在 package.json 的 scripts 里存在。
 *   2. 文档里的 scripts/ 与 test/ 的 .mjs、docs/ 的 .md 路径必须真的存在。
 *   3. 文档对 npm test 组成的描述必须与实际一致，分三条子判据：
 *      3a 写成命令链（npm test = 以 && 连接的一串命令）的，逐项比对，打印漏了/多了哪几条；
 *      3b 用散文写数量的（如「覆盖 6 个入口」「四套测试」），拿数量对实际条数；
 *      3c npm test 会检查/运行的每个文件，README 应当至少提到过一次
 *         （贡献者正是从 README 才知道 npm test 到底跑什么）。
 *         这一条只 WARN：少列一个文件不等于写错，属人工判断，不该红。
 *   4. 文档里的版本号高于 package.json 版本 —— 只 WARN，可能是历史叙述。
 *   5. 文档不得声称「点一行能切到那个会话」—— DSH 没有切换会话的接口（判 FAIL）。
 *   6. README 隐私段列的**路由**与 **localStorage 键**都必须与 client.js 实际一致：
 *      路由判 FAIL；键暂判 WARN（升级条件写在第 6 类的注释里）。
 *   7. 文档里的「<script>.mjs --self-test」旁写的「N 条」必须与源码里的断言调用数一致。
 *      只 WARN：历史叙述「当时是 5 条」是合理的，但错数字必须出现在门禁输出里。
 *   8. 文档里的「N 个排序键」/「N 个键」/「N 键」（无「个」的写法也算）/「键数现为 N」/
 *      「键表 … N 键」必须等于 index.js 里 SESSION_SORT_KEYS 的真实条数。
 *      只 WARN：文档里有大量历史口径（「本节保留 v1.66.0 的说法」），写旧数字是对的。
 *      8b 同类的**集合比对**：紧跟「排序键共 N 个：」的那串反引号键链（链长 >= 10 才算全量枚举）
 *      必须与 SESSION_SORT_KEYS 是同一个键集合 —— 只比数字看不出「改名 / 删一个加一个 / 拼错」。
 *      只比集合、不比顺序（换位置是排版）；同样只 WARN。
 *
 * ## 设计取舍：宁可少查一类，也不要假红
 * 本仓库有过「假红教人忽略闸门」的先例（见 README 的 CHANGELOG 闸门一段），所以：
 *   - 只查三类明确的路径，不猜别的；通配符与外链一律跳过；
 *   - 相对路径先按仓库根解析，再按「引用它的文档所在目录」解析，两边都没有才报；
 *   - 版本号只 WARN；数量判据只在同一行提到 npm test 时才生效。
 *
 * 零依赖：只用 node:fs / node:path / node:url，可在 CI 的干净 clone 上直接跑，
 * 不读 apps.json、不联网、不依赖用户目录。
 *
 * 用法：node scripts/docs-check.mjs
 * 退出码：0 = 无硬失败（允许 WARN）；1 = 有硬失败。
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PKG = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
const SCRIPTS = PKG.scripts ?? {};
const PKG_VERSION = String(PKG.version ?? "");

const RUN_RE = /npm run ([a-z][a-z:-]+)/g;
const PATH_RE = /(?<![\w/.\-])(?:scripts|test|docs)\/[\w.-]+\.(?:mjs|md)/g;
const CHAIN_RE = /`npm test`\s*=\s*`([^`]+)`/;
const CLAIM_RE = /`npm test`\s*=/;
const PROSE_ENTRY_RE = /(?<![十百几])(\d+|[一二三四五六七八九十两])\s*个入口/g;
const PROSE_SUITE_RE = /(?<![十百几])(\d+|[一二三四五六七八九十两])\s*套测试/g;
const EN_ENTRY_RE = /\b(one|two|three|four|five|six|seven|eight|nine|ten)\s+entry\s+files?\b/gi;
const EN_SUITE_RE = /\b(one|two|three|four|five|six|seven|eight|nine|ten)\s+test\s+files?\b/gi;
const VERSION_RE = /(?<![\d.])v?(\d+\.\d+\.\d+)(?![\d.])/g;
const CN_DIGITS = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
const EN_DIGITS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };

function collectDocs() {
  const docsDir = join(REPO_ROOT, "docs");
  const nested = existsSync(docsDir)
    ? readdirSync(docsDir)
        .filter((name) => name.endsWith(".md"))
        .sort()
        .map((name) => "docs/" + name)
    : [];
  return ["README.md", ...nested];
}

const DOCS = collectDocs();
const SOURCES = DOCS.map((rel) => {
  const abs = join(REPO_ROOT, rel);
  return { rel, lines: existsSync(abs) ? readFileSync(abs, "utf8").split(/\r?\n/) : null };
});

function splitChain(text) {
  return text
    .split("&&")
    .map((step) => step.trim().replace(/\s+/g, " "))
    .filter((step) => step.length > 0);
}

const testChain = splitChain(String(SCRIPTS.test ?? ""));
const checkSteps = testChain
  .map((step) => /^node --check (\S+)$/.exec(step))
  .filter((match) => match !== null)
  .map((match) => match[1]);
const runTestFiles = testChain
  .map((step) => /^node (test\/[\w.-]+\.mjs)$/.exec(step))
  .filter((match) => match !== null)
  .map((match) => match[1]);
const chainPaths = [
  ...new Set(
    testChain
      .map((step) => /^(?:node --check |node )([\w./-]+\.(?:mjs|js))$/.exec(step))
      .filter((match) => match !== null)
      .map((match) => match[1]),
  ),
];

function isScopedPath(ref) {
  if (ref.includes("*")) return false;
  return ref.startsWith("docs/") ? ref.endsWith(".md") : ref.endsWith(".mjs");
}

function pathExists(ref, fromDoc) {
  const bases = [REPO_ROOT, join(REPO_ROOT, dirname(fromDoc))];
  return bases.some((base) => existsSync(join(base, ref)));
}

function toNumber(token) {
  if (/^\d+$/.test(token)) return Number(token);
  if (Object.prototype.hasOwnProperty.call(CN_DIGITS, token)) return CN_DIGITS[token];
  const lowered = String(token).toLowerCase();
  if (Object.prototype.hasOwnProperty.call(EN_DIGITS, lowered)) return EN_DIGITS[lowered];
  return null;
}

function greaterThan(text, other) {
  const a = text.split(".").map((part) => Number.parseInt(part, 10));
  const b = other.split(".").map((part) => Number.parseInt(part, 10));
  for (let i = 0; i < 3; i += 1) {
    const left = Number.isFinite(a[i]) ? a[i] : 0;
    const right = Number.isFinite(b[i]) ? b[i] : 0;
    if (left !== right) return left > right;
  }
  return false;
}

function eachLine(visitor) {
  for (const { rel, lines } of SOURCES) {
    if (!lines) continue;
    lines.forEach((line, index) => visitor(rel, index + 1, line));
  }
}

function collectClaims(line, regex) {
  regex.lastIndex = 0;
  const out = [];
  let match;
  while ((match = regex.exec(line)) !== null) {
    const value = toNumber(match[1]);
    if (value !== null) out.push({ text: match[0], value });
  }
  return out;
}

const fails = [];
const warns = [];

// [1] npm run 引用
eachLine((rel, lineNo, line) => {
  RUN_RE.lastIndex = 0;
  const seen = new Set();
  let hit;
  while ((hit = RUN_RE.exec(line)) !== null) {
    const name = hit[1];
    if (seen.has(name)) continue;
    seen.add(name);
    if (!Object.prototype.hasOwnProperty.call(SCRIPTS, name)) {
      fails.push({
        section: 1,
        file: rel,
        line: lineNo,
        msg: "npm run " + name + " 不在 package.json 的 scripts 里",
      });
    }
  }
});

// [2] 文件路径引用
eachLine((rel, lineNo, line) => {
  PATH_RE.lastIndex = 0;
  const seen = new Set();
  let hit;
  while ((hit = PATH_RE.exec(line)) !== null) {
    const ref = hit[0];
    if (seen.has(ref) || !isScopedPath(ref)) continue;
    seen.add(ref);
    if (!pathExists(ref, rel)) {
      fails.push({ section: 2, file: rel, line: lineNo, msg: "引用的路径不存在：" + ref });
    }
  }
});

// [3c] npm test 链上的文件，README 必须提到过
const readme = SOURCES.find((source) => source.rel === "README.md");
if (readme && readme.lines) {
  const readmeText = readme.lines.join("\n");
  const unmentioned = chainPaths.filter((ref) => !readmeText.includes(ref));
  if (unmentioned.length > 0) {
    warns.push({
      section: 3,
      file: "README.md",
      line: 1,
      msg: "npm test 链上有 " + unmentioned.length + " 个文件 README 从未提到（覆盖不全，供人工确认）",
      detail: ["未提到: " + unmentioned.join(" | ")],
    });
  }
}

// [3a] [3b] npm test 组成描述
eachLine((rel, lineNo, line) => {
  if (!line.includes("npm test")) return;
  const chain = CHAIN_RE.exec(line);
  const entryClaims = [...collectClaims(line, PROSE_ENTRY_RE), ...collectClaims(line, EN_ENTRY_RE)];
  const suiteClaims = [...collectClaims(line, PROSE_SUITE_RE), ...collectClaims(line, EN_SUITE_RE)];

  if (chain) {
    const documented = splitChain(chain[1]);
    const missing = testChain.filter((step) => !documented.includes(step));
    const extra = documented.filter((step) => !testChain.includes(step));
    if (missing.length === 0 && extra.length === 0) return;
    const detail = [];
    if (missing.length > 0) detail.push("漏了: " + missing.join(" | "));
    if (extra.length > 0) detail.push("多了: " + extra.join(" | "));
    fails.push({
      section: 3,
      file: rel,
      line: lineNo,
      msg: "文档 " + documented.length + " 步，实际 " + testChain.length + " 步",
      detail,
    });
    return;
  }

  for (const claim of entryClaims) {
    if (claim.value === checkSteps.length) continue;
    fails.push({
      section: 3,
      file: rel,
      line: lineNo,
      msg: "文档说「" + claim.text + "」，实际 node --check 有 " + checkSteps.length + " 条",
      detail: checkSteps.length > 0 ? ["实际: " + checkSteps.join(" | ")] : [],
    });
  }
  for (const claim of suiteClaims) {
    if (claim.value === runTestFiles.length) continue;
    fails.push({
      section: 3,
      file: rel,
      line: lineNo,
      msg: "文档说「" + claim.text + "」，实际执行 " + runTestFiles.length + " 个测试文件",
      detail: runTestFiles.length > 0 ? ["实际: " + runTestFiles.join(" | ")] : [],
    });
  }
  if (entryClaims.length === 0 && suiteClaims.length === 0 && CLAIM_RE.test(line)) {
    warns.push({
      section: 3,
      file: rel,
      line: lineNo,
      msg: "散文描述 npm test 的组成，无法机器比对（只有命令链或数量可机判）",
    });
  }
});

// [4] 版本号（只 WARN）
if (PKG_VERSION) {
  eachLine((rel, lineNo, line) => {
    VERSION_RE.lastIndex = 0;
    const seen = new Set();
    let hit;
    while ((hit = VERSION_RE.exec(line)) !== null) {
      const found = hit[1];
      if (seen.has(found)) continue;
      seen.add(found);
      if (greaterThan(found, PKG_VERSION)) {
        warns.push({
          section: 4,
          file: rel,
          line: lineNo,
          msg: "版本号 " + found + " 高于 package.json 的 " + PKG_VERSION + "（可能是历史叙述）",
        });
      }
    }
  });
}

// [5] 能力承诺：文档不能声称「点了就能切到那个会话」
/* 为什么单列一类：这是**平台能力边界**，不是文案风格问题。
 * DSH 没有切换会话的接口（ctx.sidebarRight 只有 openTab，ctx.sessions 只有
 * list/binding/retain/subagentAddress），openSessionRow 只做 setSessSel。
 * v1.19.0 改了界面里的底部提示，但 README 里同一句承诺还留着 —— 
 * 说明「改了一处不等于改完」。（v1.20.0 补上这条闸门。）
 *
 * 判定要窄：只抓「点一行 + 切」这种明确的动作承诺；
 * 含「不能切 / 更正 / 错误的承诺」的说明性句子直接放过，否则会把更正文本身判红。 */
const SWITCH_CLAIM_RE = /点一行[^。；\n]{0,14}(切到|切过去)|click a row to switch/i;
const CORRECTION_RE = /不能切|更正|错误的承诺|impossible|cannot switch/i;

eachLine((rel, lineNo, line) => {
  if (CORRECTION_RE.test(line)) return;
  if (SWITCH_CLAIM_RE.test(line)) {
    fails.push({
      section: 5,
      file: rel,
      line: lineNo,
      msg: "声称点一行能「切到那个会话」，但 DSH 没有切换会话的接口（openSessionRow 只做 setSessSel）",
    });
  }
});

// [6] 隐私清单必须与代码实际一致
/* 为什么这条值得机器查：README 的隐私段在**枚举**插件会往外发什么、存什么。
 * 枚举漏一条，读的人对「这个插件安全吗」的判断就是错的 —— 比漏一个功能说明严重得多。
 * v1.21.0 之前它写「3 条路由」，实际 7 条；写「三个 localStorage 键」，实际 6 个。
 *
 * 判据分两半，都只比**同一行**（别的段落提到路由或键名是正常叙述，全文比对会假红）：
 *   6a 路由：client.js 里实际出现的 /git-tree/<x> 与这一行列出的做集合比对，判 FAIL。
 *   6b storage 键：client.js 里实际出现的 localStorage 键与这一行列出的做集合比对（漏的、
 *      多的都算），现在判 **WARN**。
 *
 * 6b 为什么以前是瞎的：v1.21.0 加这条时注释写着「路由与 storage 键前缀一起比对」，实现里
 * 却只有 6a —— 没有任何 actualStorageKeys。于是 README 隐私段一直写「六个键」，实际八个
 * （漏 `dsh-git-tree:lang` / `dsh-git-tree:sort.v1`）：**隐私声明少报两个键，而声称会检查
 * 这一点的门禁从来没查过**。这是「声明 != 实现」，和本文件开头那串「存在 != 准确」同型。
 *
 * 键名怎么抓：见 KEY_LITERAL_RE（前缀必须带分隔符，否则误报）与 normalizeStorageKey
 * （归一化规则写在那里，别在这里重复）。
 *
 * ⚠️ 6b 只 WARN 的理由（不是因为它不严重 —— 隐私声明少报键是实错）：修法不在本文件，
 * README 的键清单要由文档那条线补齐；判 FAIL 会让 `npm test` 在补齐前一直红，逼人先关
 * 闸门 —— 本文件开头「宁可少查一类，也不要假红」说的正是这件事。
 * **等 README 把 dsh-git-tree:lang 与 dsh-git-tree:sort.v1 补上，6b 应升成 FAIL**
 * （届时把这段注释与 6b 里的 warns.push 一起改成 fails.push）。 */
const CLIENT_SRC = (() => {
  try {
    return readFileSync(join(REPO_ROOT, "client.js"), "utf8");
  } catch (err) {
    return "";
  }
})();

const actualRoutes = (() => {
  const found = new Set();
  const re = /\/git-tree\/([a-z]+)/g;
  let hit;
  while ((hit = re.exec(CLIENT_SRC)) !== null) found.add(hit[1]);
  return found;
})();

const PRIVACY_HINT_RE = /唯一的网络请求|只打本机|only network calls|不做什么|写什么/i;

eachLine((rel, lineNo, line) => {
  if (!PRIVACY_HINT_RE.test(line)) return;
  const listed = [];
  const routeRe = /\/git-tree\/([a-z]+)/g;
  let hit;
  while ((hit = routeRe.exec(line)) !== null) listed.push(hit[1]);
  if (listed.length === 0) return;
  const listedSet = new Set(listed);
  const missing = [...actualRoutes].filter((r) => !listedSet.has(r));
  const extra = [...listedSet].filter((r) => !actualRoutes.has(r));
  if (missing.length > 0 || extra.length > 0) {
    fails.push({
      section: 6,
      file: rel,
      line: lineNo,
      msg: "隐私段列的路由与 client.js 实际请求不一致",
      detail: [
        missing.length ? "文档漏了：" + missing.join(", ") : null,
        extra.length ? "文档多写了（代码里没有）：" + extra.join(", ") : null,
      ].filter(Boolean),
    });
  }
});
// [6b] 隐私段列的 storage 键必须与 client.js 实际用的键一致（只 WARN，升级条件见第 6 类注释）
/* 为什么单列：第 6 类的注释从一开始就写着「路由与 storage 键前缀一起比对」，实现里却只有路由 ——
 * README 隐私段因此一路写「六个键」而实际八个（漏 dsh-git-tree:lang / dsh-git-tree:sort.v1）。
 * 声称会查这一点的门禁从来没查过，这就是「声明 != 实现」。
 *
 * 键名怎么抓：只认**带分隔符**的两个前缀 dsh-git-tree: 与 dsh.gittree.。放宽成
 * /(?:dsh-git-tree|dsh\.gittree)[^'"]*\b/ 之类会抓到 dsh-git-tree/export（导出格式串）、
 * dsh-git-tree/**（demo 用的 glob）、dsh-git-tree-fallback（DOM id 前缀）—— 全是误报源。
 * 注释里出现的键名照抓：与代码是同一个键，不算多写。
 *
 * 归一化（normalizeStorageKey）：代码写 'dsh.gittree.calls.v1.' + sessionId（前缀常量 + 变量），
 * 文档写 dsh.gittree.calls.v1.<会话id>；两边都去掉 <...> 占位符与末尾分隔符 . : /，
 * 收成 dsh.gittree.calls.v1，集合里只算一个键。**只砍尾部、不动中间**：dsh-git-tree:view.v1
 * 的 .v1 是键名的一部分（与 :sessions.v1 / :sort.v1 并列的三个独立键），动它会把键混成一个。
 *
 * 只 WARN 不 FAIL：修法在 README（不在本文件），判红只会逼人先关闸门 —— 与文件开头
 * 「宁可少查一类，也不要假红」一致。README 补齐后应升 FAIL。
 */
const KEY_LITERAL_RE = /['"`]((?:dsh-git-tree:|dsh\.gittree\.)[^'"`\n]*)['"`]/g;

/** 归一化规则见上方注释：只砍「变量实例后缀」，键名内部的分隔符一律保留。 */
function normalizeStorageKey(raw) {
  return raw.replace(/<[^>]*>/g, "").replace(/[.:/]+$/, "");
}

/** 一段文本里出现的 localStorage 键（归一化后、去重）。 */
function storageKeysIn(text) {
  const found = new Set();
  KEY_LITERAL_RE.lastIndex = 0;
  let hit;
  while ((hit = KEY_LITERAL_RE.exec(text)) !== null) {
    const key = normalizeStorageKey(hit[1]);
    if (key.length > 0) found.add(key);
  }
  return found;
}

const actualKeys = storageKeysIn(CLIENT_SRC);

/** 「localStorage 六个键」「exactly six localStorage keys」里的数量；认不出返回 null。 */
const KEY_COUNT_RE = /([一二三四五六七八九十两]|\d+)\s*个\s*(?:localStorage\s*)?键/;
const KEY_COUNT_EN_RE = /\b(one|two|three|four|five|six|seven|eight|nine|ten|\d+)\s+(?:localStorage\s+)?keys\b/i;

function keyCountClaim(line) {
  for (const re of [KEY_COUNT_RE, KEY_COUNT_EN_RE]) {
    const hit = re.exec(line);
    if (!hit) continue;
    const value = toNumber(hit[1]);
    if (value !== null) return value;
  }
  return null;
}

eachLine((rel, lineNo, line) => {
  if (!PRIVACY_HINT_RE.test(line)) return;
  const listedKeys = storageKeysIn(line);
  if (listedKeys.size === 0) return; // 这一行没列键名，不归 6b 管
  const missingKeys = [...actualKeys].filter((key) => !listedKeys.has(key));
  const extraKeys = [...listedKeys].filter((key) => !actualKeys.has(key));
  if (missingKeys.length > 0 || extraKeys.length > 0) {
    warns.push({
      section: 6,
      file: rel,
      line: lineNo,
      msg: "隐私段列的 storage 键与 client.js 实际不一致（漏 " + missingKeys.length + " 个 / 多 " + extraKeys.length + " 个）",
      detail: [
        missingKeys.length ? "文档漏了：" + missingKeys.join("、") : null,
        extraKeys.length ? "文档多写了（代码里没有）：" + extraKeys.join("、") : null,
        "client.js 实际 " + actualKeys.size + " 个：" + [...actualKeys].join("、"),
      ].filter(Boolean),
    });
    return;
  }
  const claimed = keyCountClaim(line);
  if (claimed !== null && claimed !== actualKeys.size) {
    warns.push({
      section: 6,
      file: rel,
      line: lineNo,
      msg: "隐私段说「" + claimed + " 个键」，client.js 实际 " + actualKeys.size + " 个",
      detail: ["实际：" + [...actualKeys].join("、")],
    });
  }
});

// [7] 自测条数：文档写的「N 条」必须与脚本 --self-test 的实际条数一致（只 WARN）
/* 为什么单列一类：README 曾把 scripts/audit-sort-keys.mjs 的 --self-test 写成「5 条」，
 * 实际 18 条。这个数字从 5 → 8 → 11 → 12 → 15 → 18 一路涨，每次都是加断言、忘改文档 ——
 * 因为前六类判据没有一类在看「自测条数」。
 *
 * 数量从哪来：**不 spawn 子进程**。docs-check 在 npm test 里，再 spawn 一次会拖慢门禁，
 * 还要处理并发与超时；改为静态解析脚本源码里自测段的断言调用点：
 *   - `check(...)` 的调用数（audit-sort-keys.mjs 的写法）；
 *   - `cases.push({...})` 的调用数（check-metric-candidates.mjs 的写法）。
 * 两种写法都认不出就返回 null 并跳过 —— 宁可漏报，不拿猜出来的数去误报。
 *
 * 匹配要窄：只在**同一行**同时出现 scripts/xxx.mjs 与「N 条」时判，绝不跨行
 * （历史叙述「当时是 5 条」是合理的）；一行里能解析出多个自测脚本时也不猜。
 * 只 WARN 不 FAIL，理由同版本号一类：历史叙述与「本版没动这 12 条」都合法，
 * 判红只会逼人去改历史，而让错数字一直绿着才是更贵的那种错。 */
const SELF_TEST_FLAG = "--self-test";

/** 自测断言调用点：按顺序取第一个有命中的写法，都认不出就返回 null。 */
const SELF_TEST_COUNT_PATTERNS = [/\bcheck\s*\(/g, /\bcases\.push\s*\(/g];

const SELF_TEST_COUNT_CACHE = new Map();

function selfTestRegion(source) {
  const start = source.search(/function\s+(?:runSelfTest|selfTestCases)\s*\(/);
  return start < 0 ? null : source.slice(start);
}

function selfTestCount(rel) {
  if (SELF_TEST_COUNT_CACHE.has(rel)) return SELF_TEST_COUNT_CACHE.get(rel);
  let count = null;
  try {
    const source = readFileSync(join(REPO_ROOT, rel), "utf8");
    if (source.includes(SELF_TEST_FLAG)) {
      const region = selfTestRegion(source);
      if (region) {
        for (const pattern of SELF_TEST_COUNT_PATTERNS) {
          pattern.lastIndex = 0;
          const hits = region.match(pattern);
          if (hits && hits.length > 0) {
            count = hits.length;
            break;
          }
        }
      }
    }
  } catch (err) {
    count = null;
  }
  SELF_TEST_COUNT_CACHE.set(rel, count);
  return count;
}

const SCRIPT_REF_RE = /scripts\/([\w.-]+\.mjs)/g;
const COUNT_CLAIM_RE = /(\d+)\s*条/g;

/** 「第 2 条」是章节引用，不是数量 —— 不拿它当断言条数的宣称。 */
function isSectionReference(line, index) {
  return /第\s*$/.test(line.slice(Math.max(0, index - 2), index));
}

eachLine((rel, lineNo, line) => {
  if (!line.includes(SELF_TEST_FLAG)) return;
  SCRIPT_REF_RE.lastIndex = 0;
  const names = new Set();
  let hit;
  while ((hit = SCRIPT_REF_RE.exec(line)) !== null) names.add(hit[1]);
  const resolved = [...names]
    .map((name) => ({ rel: "scripts/" + name, count: selfTestCount("scripts/" + name) }))
    .filter((entry) => entry.count !== null);
  // 一行提到 0 个或 2 个以上可解析的自测脚本时，拿哪一对比较都是猜 —— 跳过。
  if (resolved.length !== 1) return;
  const actual = resolved[0];
  const claims = [];
  COUNT_CLAIM_RE.lastIndex = 0;
  while ((hit = COUNT_CLAIM_RE.exec(line)) !== null) {
    if (isSectionReference(line, hit.index)) continue;
    claims.push(Number(hit[1]));
  }
  if (claims.length === 0) return;
  if (claims.includes(actual.count)) return;
  warns.push({
    section: 7,
    file: rel,
    line: lineNo,
    msg: "文档说「" + claims[0] + " 条」，实际 " + actual.rel + " --self-test 有 " + actual.count + " 条",
    detail: ["该行出现的数量：" + claims.join(" | ")],
  });
});

// [8] 排序键数：「N 个排序键」必须等于 index.js 里 SESSION_SORT_KEYS 的真实条数（只 WARN）
/* 为什么单列一类：v1.80.0 把排序键从 15 个加到 16 个（新增 llmRetries），代码里两份键表都
 * 同步了，文档里却还有 8 处写「15 个键」—— 前七类判据没有一类在看「到底有几个排序键」。
 * 这是「加字段忘改文档」的第 N 次，与本文件开头那串「存在 != 准确」同型。
 *
 * 真实键数怎么拿：**不 spawn 子进程**，与第 7 类同一条路 —— 读 index.js 源码，越过
 * const SESSION_SORT_KEYS = [ 之后按括号配对走到收尾的 ]，只认带引号的字符串字面量，
 * 注释（行注释 / 块注释）与换行都跳过。数组里出现非字符串项（展开运算符、别的常量名、
 * 模板字符串）就整条放弃 → 返回 null 并跳过：拿一个猜出来的数去比，会把正确的文档判成错，
 * 那是本文件最忌讳的假红。
 *
 * 匹配规则（保守优先，宁漏勿误）：只在**同一行**同时出现
 *   a) 计数：形如「15 个排序键」「排序键共 15 个」「十五个键」；且
 *   b) 该行提及 排序 / sort / SESSION_SORT_KEYS
 * 时才判，绝不跨行（一行写数字、下一行写「排序」是正常排版）。以下情形直接跳过：
 *   - 行内含 dsh-git-tree: / dsh.gittree. 键字面量或 localStorage：那种「N 个键」是
 *     隐私段的 localStorage 键数（第 6b 类的地盘），且键名 sort.v1 自带 sort，极易串味；
 *   - 计数前紧挨「其余 / 其它 / 其他 / 另有 / 剩下 / 剩余」（以及与它们等价的写法）：
 *     说的是子集，不是总数（例：「与其它 15 个键的最高 Spearman」）。
 *
 * 历史叙述豁免：**同一行带版本号（如 v1.66.0）就跳过**。文档里「本节保留 v1.66.0 的口径」
 * 「15 个键里判 dense 的只有 toolEvenness」这类历史口径写 15 是对的。只认版本号这一条：
 * 「当时 / 本节」这类词在同时讲现状的句子里也常出现，拿它豁免会把真错误一起放过。
 *
 * 只 WARN 不 FAIL：修法在文档（不在本文件），判红会逼人先关闸门 —— 与文件开头
 * 「宁可少查一类，也不要假红」一致；而且历史口径永远存在，这类数字天生要人读上下文。 */
const HOST_SRC = (() => {
  try {
    return readFileSync(join(REPO_ROOT, "index.js"), "utf8");
  } catch (err) {
    return "";
  }
})();

/** index.js 里 SESSION_SORT_KEYS 的键名数组；解析不动（非字符串项 / 结构不认识）返回 null。 */
function sessionSortKeysOf(source) {
  const opening = /(?:const|let|var)\s+SESSION_SORT_KEYS\s*=\s*\[/.exec(source);
  if (!opening) return null;
  const keys = [];
  let index = opening.index + opening[0].length; // 越过左方括号
  while (index < source.length) {
    const char = source[index];
    if (char === "/" && source[index + 1] === "/") {
      const end = source.indexOf("\n", index);
      if (end < 0) return null;
      index = end + 1;
      continue;
    }
    if (char === "/" && source[index + 1] === "*") {
      const end = source.indexOf("*/", index + 2);
      if (end < 0) return null;
      index = end + 2;
      continue;
    }
    if (char === "'" || char === '"') {
      const quote = char;
      let end = index + 1;
      let text = "";
      while (end < source.length && source[end] !== quote) {
        if (source[end] === "\\") {
          text += source[end + 1] ?? "";
          end += 2;
          continue;
        }
        if (source[end] === "\n") return null; // 字面量里换行：不是简单字符串，放弃
        text += source[end];
        end += 1;
      }
      if (end >= source.length) return null;
      if (text.length === 0) return null;
      keys.push(text);
      index = end + 1;
      continue;
    }
    if (char === "]") return keys.length > 0 ? keys : null;
    if (char === "," || /\s/.test(char)) {
      index += 1;
      continue;
    }
    return null; // 展开运算符 / 标识符 / 数字 / 嵌套数组：不猜
  }
  return null;
}

const SESSION_SORT_KEYS_ACTUAL = sessionSortKeysOf(HOST_SRC);
const SORT_KEY_COUNT = SESSION_SORT_KEYS_ACTUAL ? SESSION_SORT_KEYS_ACTUAL.length : null;
/* 2026-12-13 放宽：在「排序 / SESSION_SORT_KEYS / \bsort\b」之外再认 SORT_KEYS / 键表 / 键数。
 * 原来只写「键表」「键数」的行（docs/APPS.md:525「脚本键表 18 键」、:400「的键数一致」）连
 * 第 8 类的门都不进 —— 它们讲的就是排序键表，却因为不含「排序」二字被整行放过。
 * 全量普查（7 个文档逐行过门）：放宽后新进第 8 类的只有 docs/APPS.md:400，该行没有数字宣称，
 * **新增告警 0 条**。注意 hint 只是第一道门：:525 进来后仍被下一道「整行带版本号 = 历史口径」
 * 豁免（同一行末尾写着「历史对照：v1.72.0」），见下面「已知局限」。 */
const SORT_HINT_RE = /排序|SESSION_SORT_KEYS|\bsort\b|SORT_KEYS|键表|键数/i;
const STORAGE_LITERAL_RE = /dsh-git-tree:|dsh\.gittree\.|localStorage/i;
const HISTORY_VERSION_RE = /(?<![\d.])v?\d+\.\d+\.\d+(?![\d.])/;
const SUBSET_QUALIFIER_RE = /(?:其余|其它|其他|另有|剩下|余下|剩余)\s*$/;
const SORT_KEY_CLAIMS = [
  // 「15 个排序键」「十五个排序键」
  /([一二三四五六七八九十两]{1,3}|\d+)\s*个\s*排序键/g,
  // 「排序键共 **15 个**」（「共」与数字之间夹 markdown 标记也认）
  /排序键\s*(?:共|一共|总共|总共有)\s*[*_~]{0,4}\s*(\d+)\s*个/g,
  // 「键数现为 18」「键数为 18」「键数是 18」—— 只写「键数」不写「排序键」的现状口径
  //（arch:1503 / :1648 / :1715 就是这种写法，上面三条一个都匹配不到）。这三行今天仍被
  // 整行版本号豁免，所以这条判据眼下**一条也没开火**；它的用处是不带版本号的「键数」行，
  // 以及将来把豁免收紧到 claim 级时的现成积木。
  /键数\s*(?:现为|现是|为|是)\s*[*_~]{0,4}\s*(\d+)/g,
  // 「脚本键表 18 键」「键表与插件的 18 键一致」—— 只写「键表」的写法（APPS:568 就是这种，
  // 它另靠 audit-sort-keys 的 sort 进门；APPS:525 同样命中这条，但整行带 v1.72.0 仍被豁免）。
  /键表[^\d\n]{0,20}?(\d+)\s*键/g,
  // 「15 个键」（只在行内另提排序时才用得上，见上面的门）
  /([一二三四五六七八九十两]{1,3}|\d+)\s*个\s*键/g,
  /* 「17 键」「18 键」—— 数字与「键」之间**没有**量词「个」的写法。
   *
   * 为什么加它：前面几条判据分别要求「个」或「排序键 / 键数 / 键表」这类前缀，
   * 只写「17 键」的裸写法一条都匹配不到。文档里真实存在「…当时仍停在 17 键」（第 79 节）、
   * 「都是 18 键、同序」、「16 键重跑」（arch:1721，属第 79 节）这类写法 —— 换个量词就整条绕过第 8 类，
   * 正是第 84 节「闸门看不见它自己」的复现：能被写出来的错数字，不该因为少一个「个」
   * 就从门里溜过去。2026-12-13 加这条之前，「17 键」在门禁输出里是完全静默的。
   *
   * 为什么不会造假红（加之前跑过一遍全量文档普查，命中 9 行 22 处，逐行过三道门）：
   *   - 闸门一 SORT_HINT_RE：docs/APPS.md:547、docs/ARCHITECTURE.md:1721 是「15 个键」/「16 键
   *     重跑」这类只谈实测、不谈键表的行，行内既没有「排序」「键表」「键数」也没有
   *     SESSION_SORT_KEYS / SORT_KEYS / \bsort\b，判据根本不进第 8 类。arch:1721 **不带版本号**，
   *     它是纯靠这道门挡住的 —— 将来想删这道门，先看这一行；
   *     （2026-12-13 把 SORT_KEYS / 键表 / 键数 也认作「在谈排序键」之后，docs/APPS.md:400
   *     是唯一新进第 8 类的行，它没有数字宣称，所以静默；:525 进了 hint 门却被下一道版本号
   *     门挡回去；:547 仍被这道门挡住，它只谈 dense 实测、不报键数。）
   *   - 闸门二版本号豁免：arch:1503 /:1648 /:1715 /:1726 /:1728 /:1730、docs/APPS.md:461 /:525
   *     都带 v1.66.0 / v1.72.0 / v1.80.0 / v1.81.0，本来就被判成历史口径（第 79 节整段是版本
   *     沿革，同一段里混着 15 / 16 / 17 / 18 四个数是对的，判红才是假红）。「17 键」的原始出处
   *     就在 arch:1730，那一行因此仍然豁免 —— 这是设计如此，不是漏网。APPS:525 里那三个 18
   *     是**现状**，但同一行末尾的「历史对照」段写了 v1.72.0，于是整行按历史口径豁免 ——
   *     这正是下面「已知局限」的一个实例（arch:1503 / :1508 / :1648 同理）；
   *   - 过全部门且不带版本号的是 docs/APPS.md:568「脚本与插件的键表已经一致（都是 18 键）」，
   *     那里的 18 与 SESSION_SORT_KEYS 的实际条数一致，不产生 WARN。
   *
   * 已知局限（不改，只记）：版本号豁免是**整行**粒度，所以一行里若同时写历史数字和现状数字，
   * 现状那个错数字也会被一起放过。要收紧就得按 claim 定位版本号，那是另一个改动。
   *
   * 另注：\bsort\b 匹配不到 SORT_KEYS（T 后是 _，不是词边界），但匹配得到 sort-keys
   * （连字符是词边界）—— 第 79 节那几行是靠 `audit-sort-keys.mjs` 过的门，所以加这条时
   * SORT_HINT_RE 不需要跟着放宽成 /sort[_-]?keys/i 之类（2026-12-13 的放宽没动 \bsort\b，
   * 而是另写一条字面 SORT_KEYS 进 hint，两者互补）。
   */
  /([一二三四五六七八九十两]{1,3}|\d+)\s*键/g,
];

/** 「十五」/「二十」这类两位中文数；认不出返回 null。 */
function cnNumber(token) {
  if (/^\d+$/.test(token)) return Number(token);
  const digits = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
  const chars = [...token];
  const value = (char) => (Object.prototype.hasOwnProperty.call(digits, char) ? digits[char] : null);
  if (chars.length === 1) return value(chars[0]);
  if (chars.length === 2 && chars[1] === "十") {
    const tens = value(chars[0]);
    return tens === null || tens === 10 ? null : tens * 10;
  }
  if (chars.length === 2 && chars[0] === "十") {
    const ones = value(chars[1]);
    return ones === null || ones === 10 ? null : 10 + ones;
  }
  if (chars.length === 3 && chars[1] === "十") {
    const tens = value(chars[0]);
    const ones = value(chars[2]);
    if (tens === null || tens === 10 || ones === null || ones === 10) return null;
    return tens * 10 + ones;
  }
  return null;
}

if (SORT_KEY_COUNT !== null) {
  eachLine((rel, lineNo, line) => {
    if (!SORT_HINT_RE.test(line)) return; // 这一行没提排序，不归第 8 类管
    if (STORAGE_LITERAL_RE.test(line)) return; // 隐私段的 localStorage 键数，见上方注释
    if (HISTORY_VERSION_RE.test(line)) return; // 同一行带版本号 = 历史口径
    const claims = [];
    for (const pattern of SORT_KEY_CLAIMS) {
      pattern.lastIndex = 0;
      let hit;
      while ((hit = pattern.exec(line)) !== null) {
        const claimed = cnNumber(hit[1]);
        if (claimed === null || claimed === 1) continue; // 「每加一个排序键」不是数量宣称，不判
        if (SUBSET_QUALIFIER_RE.test(line.slice(0, hit.index))) continue; // 「其余 9 个排序键」是子集
        claims.push({ text: hit[0].replace(/\s+/g, " ").trim(), value: claimed });
      }
    }
    const wrong = claims.filter((claim) => claim.value !== SORT_KEY_COUNT);
    if (wrong.length === 0) return;
    warns.push({
      section: 8,
      file: rel,
      line: lineNo,
      msg: "文档说「" + wrong[0].text + "」，index.js 里 SESSION_SORT_KEYS 实际 " + SORT_KEY_COUNT + " 个",
      detail: [
        "该行出现的数量：" + claims.map((claim) => claim.value).join(" | "),
        "若这是历史口径（旧版本的键数，不是现状），忽略即可；本类只 WARN",
      ],
    });
  });
}

/* ── 第 8 类的子判据：**键名集合比对**（只 WARN；并入第 8 类，不新开第 9 类）─────────────
 *
 * 为什么需要：上面那几条判据只**数数字**。把某个键改名（callGapCv -> callGapCV）、
 * 删一个再加一个（总数仍是 18）、把键名大小写拼错 —— 数字一个都不错，第 8 类安静放行。
 * 而 index.js 遇到未知 sort 会**静默回落 burn**（HTTP 200、无报错）：文档里多写一个
 * 不存在的键，用户点了只会看到「什么都没发生」，**而文档正是这张词表唯一的对外权威**。
 *
 * 锚定规则（普查过，故意只认这一种写法）：只认「排序键共 N 个：」后面**紧跟**的那串
 * 反引号键链（`burn` / `mtime` / …）。今天 README + docs/*.md 里命中 1 处
 * （docs/APPS.md:425），229 条反引号键链里误命中 0 处。别的写法（键名散落在散文里、
 * 多行表格）不猜 —— 猜就会假红，本文件的第一原则是「宁漏勿误」。
 *
 * 三个护栏：
 *   1. **链长 >= 10 才算全量枚举**：只列 6 个常用键的子集（「18 个里 6 个」）不该被判成
 *      漏了 12 个 —— 这个假红实测过；
 *   2. **集合优先，顺序不管**：两个键换位置只是排版，不是缺陷，**不报**；
 *   3. 真实键表复用上面的 sessionSortKeysOf(index.js)，不在这里再写一份解析器。
 *
 * 为什么只 WARN：与第 8 类同一条理由 —— 修法在文档，判 FAIL 会逼人先关闸门。
 * 为什么可以长期留着：**它的历史命中是 0**。194 个提交里这张键表只变过 12 次、全是尾部追加；
 * 92 个带锚定枚举的提交里文档不同步 6 次，那 6 次的**数字同时是错的**，第 8 类的数字判据
 * 100% 抓到了 —— 也就是说这条集合判据到今天为止一次都没抓到过东西。
 * 留着它是因为「猜错的键会让用户看见一个点不动的选项」，不是因为「它抓到过」；
 * 后人别把它当成从实战里长出来的判据（同 §84「闸门看不见它自己」的自我记录）。
 */
const SORT_KEY_CHAIN_ANCHOR_RE = /排序键共\s*[*_~]{0,4}\s*(\d+)\s*个[*_~]{0,4}\s*[:：]/;
const SORT_KEY_CHAIN_MIN = 10;

/** 取「：」后面那串 `键` / `键` / … 的键名；遇到不是反引号简单标识符或分隔符就停。 */
function sortKeyChainOf(text) {
  const keys = [];
  let index = 0;
  for (;;) {
    const item = /^[\s\u3000]*`([A-Za-z][A-Za-z0-9_]*)`\s*/.exec(text.slice(index));
    if (!item) break;
    keys.push(item[1]);
    index += item[0].length;
    const separator = /^[\/／、]\s*/.exec(text.slice(index));
    if (!separator) break;
    index += separator[0].length;
  }
  return keys;
}

if (SESSION_SORT_KEYS_ACTUAL) {
  eachLine((rel, lineNo, line) => {
    const anchor = SORT_KEY_CHAIN_ANCHOR_RE.exec(line);
    if (!anchor) return; // 不是「排序键共 N 个：」的全量枚举写法，不归这条判据管
    if (STORAGE_LITERAL_RE.test(line)) return; // 隐私段的 localStorage 键链，同上面那道门
    const chain = sortKeyChainOf(line.slice(anchor.index + anchor[0].length));
    if (chain.length < SORT_KEY_CHAIN_MIN) return; // 子集枚举，不是全量，见护栏 1
    const documented = new Set(chain);
    const actual = new Set(SESSION_SORT_KEYS_ACTUAL);
    const missing = SESSION_SORT_KEYS_ACTUAL.filter((key) => !documented.has(key));
    const extra = chain.filter((key) => !actual.has(key));
    if (missing.length === 0 && extra.length === 0) return; // 集合一致；顺序不同不算问题（护栏 2）
    warns.push({
      section: 8,
      file: rel,
      line: lineNo,
      msg: "文档枚举的键集合与 index.js 的 SESSION_SORT_KEYS 不一致"
        + (missing.length ? "（缺 " + missing.join(" / ") + "）" : "")
        + (extra.length ? "（多 " + extra.join(" / ") + "）" : ""),
      detail: [
        "文档枚举 " + chain.length + " 个：" + chain.join(" / "),
        "代码实际 " + SESSION_SORT_KEYS_ACTUAL.length + " 个：" + SESSION_SORT_KEYS_ACTUAL.join(" / "),
        "键名对不上时，用户点那个 sort 会静默回落 burn（HTTP 200、无报错）；本类只 WARN",
      ],
    });
  });
}

function displayWidth(text) {
  let width = 0;
  for (const char of text) width += /[\u3000-\u9fff\uff00-\uffef]/.test(char) ? 2 : 1;
  return width;
}

function header(index, title) {
  const head = "[" + index + "/8] " + title;
  return "  " + head + " " + ".".repeat(Math.max(2, 30 - displayWidth(head)));
}

const TITLES = ["", "npm script 引用", "文件路径引用", "npm test 组成描述", "版本号", "能力承诺", "隐私清单", "自测条数", "排序键数"];

function report(index, entries, failCount, warnCount) {
  let status = "PASS";
  if (failCount > 0) status = "FAIL";
  else if (warnCount > 0) status = "WARN " + warnCount + " 处";
  console.log(header(index, TITLES[index]) + " " + status);
  for (const entry of entries) {
    console.log("        " + entry.file + ":" + entry.line + "  " + entry.msg);
    for (const extra of entry.detail ?? []) console.log("        " + extra);
  }
}

const bySection = (list, section) => list.filter((entry) => entry.section === section);
const hardFails = fails.length;
const warnTotal = warns.length;

console.log("=== 文档一致性检查 ===");
console.log("  审计 " + DOCS.length + " 个文件");
console.log("");
for (const index of [1, 2, 3, 4, 5, 6, 7, 8]) {
  const sectionFails = bySection(fails, index);
  const sectionWarns = bySection(warns, index);
  report(index, [...sectionFails, ...sectionWarns], sectionFails.length, sectionWarns.length);
}
console.log("");
console.log("RESULT=" + (hardFails > 0 ? "failed" : "passed"));
console.log("  失败 " + hardFails + " 条 / 警告 " + warnTotal + " 条");

process.exit(hardFails > 0 ? 1 : 0);
