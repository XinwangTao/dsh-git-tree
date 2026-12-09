#!/usr/bin/env node
// GitTree 活体验证：对一个**正在运行**的 DSH 打一遍 GitTree Host 路由。
//
// 为什么需要它：Host 半边（index.js）改完必须重启 DSH 才生效，单测只能证明「代码对」，
// 「装上之后真的能用」只有对运行中的实例打一遍才知道。这条命令要能被任何人复现。
//
// 认证：DSH 的 Web 载体要求签名 cookie，裸打会 401。本脚本**不**自己实现签名
// （那是 DSH 内部实现，随版本变化），401 时用你从浏览器 DevTools 复制的那条
// dsh-auth-* cookie 重试；拿不到就退出码 2（「测不了」，不是「测试失败」）。
//
// 零依赖：只用 Node 内置 http / https / URL / process。
// 刻意不用全局 fetch：Node 在 Windows 上 process.exit() 撞上 undici 的未关闭 handle
// 会触发 libuv 断言（0xC0000409）并吞掉退出码，CI 里就是假失败。http.request 的
// 连接由我们管，退出码稳定。

import http from "node:http";
import https from "node:https";
import process from "node:process";

const DEFAULT_URL = "http://127.0.0.1:55683";
const ROUTE = "/git-tree";
const TIMEOUT_MS = 15000;
const SOURCES = new Set(["user", "example", "none"]);
const FORBIDDEN_KEYS = ["target", "args", "cwd"];
// 路径泄漏：盘符（盘符字母 + 冒号 + 斜杠）与用户主目录片段
const DRIVE_RE = /[A-Za-z]:[\\/]/g;
const HOME_RE = /[\\/]Users[\\/]/g;

function printHelp() {
  console.log(`GitTree 活体验证：对一个正在运行的 DSH 打一遍 Host 路由

用法：
  node scripts/verify-live.mjs [--url http://127.0.0.1:PORT] [--cookie name=value] [--json] [--help]

  --url       DSH 地址（默认 ${DEFAULT_URL}；也读环境变量 DSH_URL）
  --cookie    DSH 认证 cookie 整条 name=value（也读 GITTREE_COOKIE）；只有返回 401 才需要
  --json      只输出一个 JSON 对象，供 CI / 脚本消费
  --help      打印本帮助

怎么拿到 cookie：
  1. 浏览器打开 DSH 页面（本机已登录的那个标签页即可）。
  2. DevTools → Application → Cookies → 选中 DSH 的 origin。
  3. 复制那条 dsh-auth-* 的 name=value（连等号一起），粘给 --cookie 或 GITTREE_COOKIE。

退出码：全部通过 0；有检查失败 1；参数错误 / 认不上（缺或过期 cookie）2。
检查项：health 状态与形状、apps 状态、条数一致、响应不含命令与路径、两条 405 方法栅栏。`);
}

function show(value) {
  return value === undefined ? "undefined" : JSON.stringify(value);
}

function describeError(error) {
  if (!error) return "未知错误";
  if (error.message === "timeout" || error.code === "ETIMEDOUT") return `超时（>${TIMEOUT_MS}ms）`;
  const cause = error.cause;
  const code = error.code || (cause && (cause.code || cause.syscall));
  if (code) return `${code}（${String(error.message || (cause && cause.message))}）`;
  return String(error.message || error);
}

function parseArgs(argv) {
  const options = {
    url: process.env.DSH_URL || DEFAULT_URL,
    cookie: process.env.GITTREE_COOKIE || "",
    json: false,
    help: false,
  };
  const assign = (flag, value) => {
    if (flag === "--url") options.url = value;
    else options.cookie = value;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--json") options.json = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--url" || arg === "--cookie") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) return { options, error: `${arg} 需要一个值（用 --help 查看用法）` };
      index += 1;
      assign(arg, value);
    } else if (arg.startsWith("--url=") || arg.startsWith("--cookie=")) {
      assign(arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1));
    } else {
      return { options, error: `未知参数：${arg}（用 --help 查看用法）` };
    }
  }
  return { options, error: "" };
}

/** 把 --url 归一成「协议 + 主机 + 可选前缀」，并拒掉非 http(s)。 */
function normalizeBase(raw) {
  const parsed = new URL(String(raw));
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("只支持 http / https 地址");
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

/**
 * 发一次请求。agent:false 表示每条请求一次性连接（不 keep-alive），
 * 这样进程能自然退出，不必 process.exit() 硬切。
 */
function request(base, pathname, method, cookie) {
  return new Promise((resolve, reject) => {
    const target = new URL(base + pathname);
    const transport = target.protocol === "https:" ? https : http;
    const headers = { "user-agent": "gittree-verify-live" };
    if (cookie) headers.cookie = cookie;
    const req = transport.request(target, { method, headers, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        resolve({ status: res.statusCode, allow: res.headers.allow, text: Buffer.concat(chunks).toString("utf8") });
      });
    });
    req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end();
  });
}

/**
 * 解析认证：先裸打一次；401 才需要 cookie。
 * 返回 { cookie } | { fatal } | { needsCookie } | { rejectedCookie }。
 */
async function resolveCookie(base, candidate) {
  let probe;
  try {
    probe = await request(base, `${ROUTE}/health`, "GET", "");
  } catch (error) {
    return { fatal: `连不上 ${base}：${describeError(error)}` };
  }
  // 非 401 一律交给检查项自己报（404/500 是路由问题，不是认证问题）
  if (probe.status !== 401) return { cookie: "" };
  if (!candidate) return { needsCookie: true };
  let retry;
  try {
    retry = await request(base, `${ROUTE}/health`, "GET", candidate);
  } catch (error) {
    return { fatal: `连不上 ${base}：${describeError(error)}` };
  }
  if (retry.status === 401) return { rejectedCookie: true };
  return { cookie: candidate };
}

function parseJson(text) {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, value: null };
  }
}

function allowsGet(allow) {
  return String(allow || "")
    .split(",")
    .map((part) => part.trim().toUpperCase())
    .includes("GET");
}

async function runChecks(base, cookie) {
  const checks = [];
  const record = (name, pass, detail) => checks.push({ name, pass: Boolean(pass), detail: String(detail) });

  // ── health：状态 + 形状 ──
  const healthResponse = await request(base, `${ROUTE}/health`, "GET", cookie);
  const healthParsed = healthResponse.status === 200 ? parseJson(healthResponse.text) : { ok: false, value: null };
  const health = healthParsed.ok && healthParsed.value && typeof healthParsed.value === "object" ? healthParsed.value : null;
  record("health-status", healthResponse.status === 200, `status=${healthResponse.status}`);

  const shapeProblems = [];
  if (!health) {
    shapeProblems.push(healthResponse.status === 200 ? "正文不是 JSON 对象" : `拿不到 200（status=${healthResponse.status}），无法校验形状`);
  } else {
    if (health.ok !== true) shapeProblems.push(`ok=${show(health.ok)}（应为 true）`);
    if (!SOURCES.has(health.source)) shapeProblems.push(`source=${show(health.source)}（应为 user|example|none）`);
    if (!Number.isInteger(health.count) || health.count < 0) shapeProblems.push(`count=${show(health.count)}（应为非负整数）`);
    if (typeof health.version !== "string" || health.version.trim() === "") shapeProblems.push(`version=${show(health.version)}（应为非空字符串）`);
    if (!(health.error === null || typeof health.error === "string")) shapeProblems.push(`error=${show(health.error)}（应为 null 或字符串）`);
  }
  record(
    "health-shape",
    shapeProblems.length === 0,
    shapeProblems.length === 0
      ? `ok=true source=${health.source} count=${health.count} version=${health.version}`
      : shapeProblems.join("；"),
  );

  // ── apps：状态、条数、不泄漏 ──
  const appsResponse = await request(base, `${ROUTE}/apps`, "GET", cookie);
  const appsParsed = appsResponse.status === 200 ? parseJson(appsResponse.text) : { ok: false, value: null };
  const appsBody = appsParsed.ok && appsParsed.value && typeof appsParsed.value === "object" ? appsParsed.value : null;
  const apps = appsBody && Array.isArray(appsBody.apps) ? appsBody.apps : null;
  record("apps-status", appsResponse.status === 200, `status=${appsResponse.status}`);

  const countMatches = Boolean(apps) && Boolean(health) && Number.isInteger(health.count) && apps.length === health.count;
  record(
    "apps-count-matches-health",
    countMatches,
    `apps.length=${apps ? apps.length : "n/a"} health.count=${health ? show(health.count) : "n/a"}`,
  );

  const leakReasons = [];
  if (!apps) {
    leakReasons.push(`apps 响应不是含数组的 JSON（status=${appsResponse.status}），无法检查`);
  } else {
    const keyHits = apps
      .filter((app) => app && typeof app === "object" && FORBIDDEN_KEYS.some((key) => Object.prototype.hasOwnProperty.call(app, key)))
      .map((app) => app.id ?? "(无 id)");
    if (keyHits.length > 0) leakReasons.push(`含 target/args/cwd 的条目：${keyHits.join(", ")}`);
    const driveHits = appsResponse.text.match(DRIVE_RE) || [];
    if (driveHits.length > 0) leakReasons.push(`正文含盘符路径 ${driveHits.length} 处`);
    const homeHits = appsResponse.text.match(HOME_RE) || [];
    if (homeHits.length > 0) leakReasons.push(`正文含用户目录 ${homeHits.length} 处`);
  }
  record(
    "apps-no-secrets",
    apps ? leakReasons.length === 0 : false,
    apps && leakReasons.length === 0 ? `检查 ${apps.length} 条：无 target/args/cwd、无盘符与用户目录` : leakReasons.join("；"),
  );

  // ── 方法栅栏：只允许 GET ──
  const healthPost = await request(base, `${ROUTE}/health`, "POST", cookie);
  record(
    "health-method-guard",
    healthPost.status === 405 && allowsGet(healthPost.allow),
    `status=${healthPost.status} allow=${healthPost.allow ?? "(无)"}`,
  );
  const appsPost = await request(base, `${ROUTE}/apps`, "POST", cookie);
  record(
    "apps-method-guard",
    appsPost.status === 405 && allowsGet(appsPost.allow),
    `status=${appsPost.status} allow=${appsPost.allow ?? "(无)"}`,
  );

  return checks;
}

/** 参数/认证/网络这类「测不了」的结论统一从这里出，返回退出码。 */
function emitFatal(options, base, code, kind, message) {
  if (options.json) {
    console.log(JSON.stringify({ ok: false, url: base || String(options.url), checks: [], failures: [kind], error: message }));
  } else {
    console.error(`[fail] ${message}`);
    if (kind === "auth") console.error("       这是「测不了」，不是路由测试失败（退出码 2）。");
  }
  return code;
}

async function main() {
  const { options, error } = parseArgs(process.argv.slice(2));
  if (error) return emitFatal(options, "", 2, "args", error);
  if (options.help) {
    printHelp();
    return 0;
  }

  let base;
  try {
    base = normalizeBase(options.url);
  } catch (cause) {
    return emitFatal(options, "", 2, "args", `无效的 --url：${String(options.url)}（${describeError(cause)}；需要 http:// 或 https:// 开头的地址）`);
  }

  // 从 DevTools 复制常带 "Cookie: " 前缀与首尾空白，顺手清掉
  const cookie = String(options.cookie || "").trim().replace(/^cookie:\s*/i, "");
  if (cookie && !cookie.includes("=")) {
    return emitFatal(options, base, 2, "args", "--cookie 需要整条 name=value（当前值里没有等号）");
  }

  const resolution = await resolveCookie(base, cookie);
  if (resolution.fatal) return emitFatal(options, base, 1, "network", resolution.fatal);
  if (resolution.needsCookie) {
    return emitFatal(
      options,
      base,
      2,
      "auth",
      `GET ${ROUTE}/health 返回 401：DSH 的 Web 载体要求签名 cookie。` +
        `\n       从浏览器 DevTools → Application → Cookies 复制那条 dsh-auth-* 的 name=value（连等号），` +
        `\n       再跑：node scripts/verify-live.mjs --url ${base} --cookie "dsh-auth-...=..."` +
        `\n       或设环境变量 GITTREE_COOKIE（本脚本不自己实现签名：那是 DSH 内部实现，随版本变化）。`,
    );
  }
  if (resolution.rejectedCookie) {
    return emitFatal(
      options,
      base,
      2,
      "auth",
      `带 cookie 重试 GET ${ROUTE}/health 仍是 401：cookie 多半已过期，重新从 DevTools 复制一条 dsh-auth-*。`,
    );
  }

  let checks;
  try {
    checks = await runChecks(base, resolution.cookie);
  } catch (cause) {
    return emitFatal(options, base, 1, "network", `请求中途失败：${describeError(cause)}`);
  }

  const passed = checks.filter((check) => check.pass).length;
  if (options.json) {
    console.log(JSON.stringify({ ok: passed === checks.length, url: base, checks, failures: checks.filter((check) => !check.pass).map((check) => check.name) }));
  } else {
    for (const check of checks) console.log(`${check.pass ? "ok  " : "FAIL"} ${check.name}  ${check.detail}`);
    console.log(`\n通过 ${passed}/${checks.length}`);
    console.log(`RESULT=${passed === checks.length ? "ok" : "failed"}`);
  }
  return passed === checks.length ? 0 : 1;
}

// 用 exitCode 而不是 process.exit()：把所有请求都收干净再退，退出码才不会被 libuv 的退出竞态污染。
main().then(
  (code) => {
    process.exitCode = code;
  },
  (cause) => {
    console.error(`[fail] 未预期的错误：${describeError(cause)}`);
    process.exitCode = 1;
  },
);
