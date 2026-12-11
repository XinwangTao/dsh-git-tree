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
// 三态：本脚本测的是**运行中的进程**，它可能比磁盘上的源码旧 —— v1.10–v1.13 新加的字段
// 在旧进程里根本不存在。那不是失败，是「这次测不到」：整体缺失记 SKIP 并写出运行中的
// 版本号，只有「字段在、形状错」才记 FAIL。skip 不影响退出码。
//
// 端口：DSH 每次重启端口都会变，所以脚本里的默认地址几乎一定已经过期。
// 用 --url 或环境变量 DSH_URL 传当前端口；连不上时脚本会直接说这件事。
//
// 零依赖：只用 Node 内置 http / https / URL / process。
// 刻意不用全局 fetch：Node 在 Windows 上 process.exit() 撞上 undici 的未关闭 handle
// 会触发 libuv 断言（0xC0000409）并吞掉退出码，CI 里就是假失败。http.request 的
// 连接由我们管，退出码稳定。

import http from "node:http";
import https from "node:https";
import process from "node:process";

// 兜底地址，不是「当前地址」：DSH 每次重启都会换端口。
const DEFAULT_URL = "http://127.0.0.1:55683";
const ROUTE = "/git-tree";
const TIMEOUT_MS = 15000;
const SOURCES = new Set(["user", "example", "none"]);
const FORBIDDEN_KEYS = ["target", "args", "cwd"];
// 路径泄漏：盘符（盘符字母 + 冒号 + 斜杠）与用户主目录片段
const DRIVE_RE = /[A-Za-z]:[\\/]/g;
const HOME_RE = /[\\/]Users[\\/]/g;

// 每个新字段是哪个版本加进来的（以 CHANGELOG 为准）。运行中的 `version` 低于它，
// 字段缺失就是**预期行为**；版本号不认识也按「测不了」处理。
const FIELD_SINCE = {
  repoVersion: "1.13.0",
  stale: "1.13.0",
  pressure: "1.11.0",
  pressureHeavy: "1.11.0",
  sortPressure: "1.11.0",
  turns: "1.10.0",
  turnDuration: "1.10.0",
  dispatch: "1.9.0",
};
// 与 Host 侧同一个阈值（v1.11.0 冻结口径：pressure !== null && pressure >= 20）。
const PRESSURE_HEAVY = 20;
const TURNS_KEYS = ["count", "medianMs", "maxMs", "maxTurn", "minMs", "spanMs", "comparable"];
const DISPATCH_KEYS = [
  "count", "batches", "parallelBatches", "parallelism",
  "maxConcurrency", "waitCalls", "waitPerDispatch", "comparable",
];

function printHelp() {
  console.log(`GitTree 活体验证：对一个正在运行的 DSH 打一遍 Host 路由

用法：
  node scripts/verify-live.mjs [--url http://127.0.0.1:PORT] [--cookie name=value] [--json] [--help]

  --url       DSH 地址（优先 --url，其次环境变量 DSH_URL，最后才是兜底 ${DEFAULT_URL}）
  --cookie    DSH 认证 cookie 整条 name=value（也读 GITTREE_COOKIE）；只有返回 401 才需要
  --json      只输出一个 JSON 对象，供 CI / 脚本消费
  --help      打印本帮助

⚠️ DSH 每次重启端口都会变，脚本里的兜底地址通常已经不是当前端口。
   当前端口请从 DSH 窗口地址或启动日志里取，再用 --url（或 DSH_URL）传进来。

怎么拿到 cookie：
  1. 浏览器打开 DSH 页面（本机已登录的那个标签页即可）。
  2. DevTools → Application → Cookies → 选中 DSH 的 origin。
  3. 复制那条 dsh-auth-* 的 name=value（连等号一起），粘给 --cookie 或 GITTREE_COOKIE。

退出码：无 FAIL 即 0（SKIP 不影响退出码）；有检查失败 1；参数错误 / 认不上（缺或过期 cookie）2。
三态：PASS 形状对；FAIL 字段在但形状错；SKIP 字段整体不存在（运行中的 Host 太旧，重启 DSH 后才有）。
检查项：health 状态与形状、health 的 repoVersion / stale 及其自洽、apps 状态、条数一致、
        响应不含命令与路径、sessions 的 pressure / pressureHeavy 与 null 排末尾、
        stats 的 turns（7 键）与 dispatch（8 键）、history 的 turn-end.durationMs、两条 405 方法栅栏。`);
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

/** 连不上时的说明：必须点破「端口每次重启都会变」，否则用户只会以为插件坏了。 */
function explainConnectFailure(base, reason) {
  return `连不上 ${base}（${reason}）。
       注意：DSH 每次重启端口都会变，脚本里的兜底地址通常已经过期。
       当前端口请从 DSH 窗口地址或启动日志里取，然后用：
         node scripts/verify-live.mjs --url http://127.0.0.1:<端口>
       也可以设环境变量 DSH_URL=http://127.0.0.1:<端口>（--url 优先级最高）。`;
}

const hasKey = (object, key) => Boolean(object) && Object.prototype.hasOwnProperty.call(object, key);

/** semver 三段；不认识的写法返回 null（"1.15.0-dev" 也认，取 1.15.0 比）。 */
function parseVersion(text) {
  if (typeof text !== "string") return null;
  const match = /^\s*(\d+)\.(\d+)\.(\d+)(?:[-+].*)?\s*$/.exec(text);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

/** 运行中的版本是否 >= since。true / false / null（版本号不认识）。 */
function versionAtLeast(version, since) {
  const left = parseVersion(version);
  const right = parseVersion(since);
  if (!left || !right) return null;
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] > right[index];
  }
  return true;
}

/**
 * 字段整体缺失时的三态判定 —— 整套逻辑只写这一处。
 * 运行中的 Host 比 since 旧 → SKIP（并写出它的版本号，用户才知道为什么跳过、要做什么）；
 * 已经 >= since 却还是没有这个字段 → FAIL（重启没生效或发布漏了）；
 * 版本号不认识 → SKIP（不知道就别说它错）。
 */
function missingField(field, hostVersion) {
  const since = FIELD_SINCE[field];
  if (!since) return { state: "fail", detail: `脚本没给 ${field} 配版本门槛（内部错）` };
  const atLeast = versionAtLeast(hostVersion, since);
  if (atLeast === null) {
    return {
      state: "skip",
      detail: `运行中的 Host 版本未知（version=${show(hostVersion)}），无从判断是否支持该字段；重启 DSH 后再跑一次`,
    };
  }
  if (atLeast === false) {
    return {
      state: "skip",
      detail: `运行中的 Host 是 ${hostVersion}（< ${since}），重启 DSH 后才有这个字段`,
    };
  }
  return {
    state: "fail",
    detail: `运行中的 Host 是 ${hostVersion}（>= ${since}），但响应里没有这个字段：重启没生效，或发布漏了`,
  };
}

/** pressure 的合法形状：null，或 1 位小数的正数（Host 侧 Math.round(x*10)/10）。 */
function isPressure(value) {
  if (value === null) return true;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return false;
  return Math.abs(value * 10 - Math.round(value * 10)) < 1e-9;
}

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function nonNegativeInteger(value) {
  return Number.isInteger(value) && value >= 0;
}

/** 缺哪些键：用来把「字段缺失」与「值是 null」区分开。 */
function missingKeys(object, keys) {
  return keys.filter((key) => !hasKey(object, key));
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
 * 返回 { cookie } | { connectFailure } | { needsCookie } | { rejectedCookie }。
 */
async function resolveCookie(base, candidate) {
  let probe;
  try {
    probe = await request(base, `${ROUTE}/health`, "GET", "");
  } catch (error) {
    return { connectFailure: describeError(error) };
  }
  // 非 401 一律交给检查项自己报（404/500 是路由问题，不是认证问题）
  if (probe.status !== 401) return { cookie: "" };
  if (!candidate) return { needsCookie: true };
  let retry;
  try {
    retry = await request(base, `${ROUTE}/health`, "GET", candidate);
  } catch (error) {
    return { connectFailure: describeError(error) };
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
  // state: "pass" | "fail" | "skip"。传布尔是为兼容原有检查（true=PASS / false=FAIL）。
  const record = (name, state, detail) => {
    const status = state === true ? "pass" : state === false ? "fail" : state;
    checks.push({ name, status, pass: status === "pass", skip: status === "skip", detail: String(detail) });
  };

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

  // 运行中的版本号：后面每条新检查的 SKIP 说明都要用它（「你是 1.9.0，所以没有这个字段」）。
  const hostVersion = health && typeof health.version === "string" ? health.version : null;

  // ── health：v1.13.0 的 repoVersion / stale（整体缺失 → SKIP，不判 FAIL）──
  const hasRepoVersion = hasKey(health, "repoVersion");
  if (!health) {
    record("health.repoVersion", "skip", `拿不到 health 正文（status=${healthResponse.status}），无从检查`);
  } else if (!hasRepoVersion) {
    const gap = missingField("repoVersion", hostVersion);
    record("health.repoVersion", gap.state, gap.detail);
  } else {
    const value = health.repoVersion;
    const shaped = value === null || (typeof value === "string" && value.trim() !== "");
    record(
      "health.repoVersion",
      shaped,
      shaped ? `repoVersion=${show(value)}` : `repoVersion=${show(value)}（应为 null 或非空字符串）`,
    );
  }

  const hasStale = hasKey(health, "stale");
  if (!health) {
    record("health.stale", "skip", `拿不到 health 正文（status=${healthResponse.status}），无从检查`);
  } else if (!hasStale) {
    const gap = missingField("stale", hostVersion);
    record("health.stale", gap.state, gap.detail);
  } else {
    const shaped = typeof health.stale === "boolean";
    record("health.stale", shaped, shaped ? `stale=${show(health.stale)}` : `stale=${show(health.stale)}（应为布尔）`);
  }

  // 断关系而不是断具体值：别的进程升过版本时 stale=true 是**正确**的，写死 stale===false 会假红。
  if (!health) {
    record("health.stale-consistent", "skip", `拿不到 health 正文（status=${healthResponse.status}），无从检查`);
  } else if (!hasStale || !hasRepoVersion) {
    record(
      "health.stale-consistent",
      "skip",
      `repoVersion 或 stale 不存在（运行中的 Host 是 ${hostVersion ?? "版本未知"}），无从断两者的关系`,
    );
  } else if (typeof health.stale !== "boolean" || !(health.repoVersion === null || typeof health.repoVersion === "string")) {
    record("health.stale-consistent", "skip", "两者形状已经错了（见上两条），这里不再重复判");
  } else if (hostVersion === null) {
    record("health.stale-consistent", "skip", `health.version 不是非空字符串（${show(health.version)}），推不出期望的 stale`);
  } else if (typeof health.clientStale === "boolean") {
    /* v1.32.0 起 stale 比较的是 Host **代码**的 sha256，不再是版本号：
     * 「版本号不同但 index.js 一个字没改」是**完全正常**的（例如只改了浏览器半边）。
     * 所以这里**不能再**用 repoVersion !== version 推期望值 —— 那是旧口径，会假红。
     * 新口径下能断的关系只有这三条：
     *   ① 两标志都是布尔（已在上面断过形状）
     *   ② Host 代码没变时 stale 必须是 false（版本号不同也不影响）
     *   ③ 任一为 true 时，repoVersion 必须与 version 不同（升级了才会 stale）
     * 反过来「repoVersion 不同 ⇒ stale 为 true」不再成立，故不写死。 */
    const codeUnchanged = health.repoVersion !== null && health.repoVersion === hostVersion;
    const violated = codeUnchanged && health.stale === true;
    record(
      "health.stale-consistent",
      !violated,
      violated
        ? `版本号相同（${hostVersion}）却报 stale=true，自相矛盾`
        : `version=${hostVersion} repoVersion=${show(health.repoVersion)} stale=${show(health.stale)} clientStale=${show(health.clientStale)}（新口径：比对代码 hash）`,
    );
  } else {
    /* 老 Host（没有 clientStale 键）：仍按旧口径断，向后兼容。 */
    const expected = health.repoVersion !== null && health.repoVersion !== hostVersion;
    record(
      "health.stale-consistent",
      health.stale === expected,
      `旧 Host 口径：version=${health.version} repoVersion=${show(health.repoVersion)} → 期望 stale=${expected}，实际 ${show(health.stale)}`,
    );
  }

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

  // ── sessions：v1.11.0 的 pressure / pressureHeavy 与 ?sort=pressure 的 null 末尾 ──
  const sessionsResponse = await request(base, `${ROUTE}/sessions`, "GET", cookie);
  const sessionsParsed = sessionsResponse.status === 200 ? parseJson(sessionsResponse.text) : { ok: false, value: null };
  const sessionsBody = sessionsParsed.ok && sessionsParsed.value && typeof sessionsParsed.value === "object" ? sessionsParsed.value : null;
  const sessionRows = sessionsBody && Array.isArray(sessionsBody.sessions) ? sessionsBody.sessions : null;
  // rows 里 pressure 是否「整体存在」——本段两条检查的门槛。
  const anyPressure = Boolean(sessionRows) && sessionRows.some((row) => hasKey(row, "pressure"));
  const anyPressureHeavy = Boolean(sessionRows) && sessionRows.some((row) => hasKey(row, "pressureHeavy"));

  if (!sessionRows) {
    record("sessions.pressure-shape", "fail", `sessions 响应不是含数组的 JSON（status=${sessionsResponse.status}）`);
    record("sessions.pressureHeavy-threshold", "skip", "拿不到会话清单，无从检查");
  } else if (sessionRows.length === 0) {
    record("sessions.pressure-shape", "skip", "会话清单为空（这台机器还没有会话），没有可检查的行");
    record("sessions.pressureHeavy-threshold", "skip", "会话清单为空（这台机器还没有会话），没有可检查的行");
  } else if (!anyPressure || !anyPressureHeavy) {
    const gap = missingField(anyPressure ? "pressureHeavy" : "pressure", hostVersion);
    record("sessions.pressure-shape", gap.state, gap.detail);
    record("sessions.pressureHeavy-threshold", gap.state, gap.detail);
  } else {
    const shapeProblems = [];
    const thresholdProblems = [];
    let heavyRows = 0;
    sessionRows.forEach((row, index) => {
      const label = (row && row.id) || `#${index}`;
      if (!hasKey(row, "pressure")) shapeProblems.push(`${label} 缺 pressure`);
      else if (!isPressure(row.pressure)) shapeProblems.push(`${label} pressure=${show(row.pressure)}（应为 null 或 1 位小数正数）`);
      if (!hasKey(row, "pressureHeavy")) shapeProblems.push(`${label} 缺 pressureHeavy`);
      else if (typeof row.pressureHeavy !== "boolean") shapeProblems.push(`${label} pressureHeavy=${show(row.pressureHeavy)}（应为布尔）`);
      if (row && row.pressureHeavy === true) heavyRows += 1;
      // 阈值关系自洽：pressureHeavy === (pressure !== null && pressure >= 20)
      if (hasKey(row, "pressure") && hasKey(row, "pressureHeavy") && typeof row.pressureHeavy === "boolean") {
        const expected = row.pressure !== null && row.pressure >= PRESSURE_HEAVY;
        if (row.pressureHeavy !== expected) {
          thresholdProblems.push(`${label} pressure=${show(row.pressure)} pressureHeavy=${show(row.pressureHeavy)}（期望 ${expected}）`);
        }
      }
    });
    const more = (list) => (list.length > 5 ? `；…共 ${list.length} 处` : "");
    record(
      "sessions.pressure-shape",
      shapeProblems.length === 0,
      shapeProblems.length === 0
        ? `检查 ${sessionRows.length} 行：pressure 均为 null 或 1 位小数正数，pressureHeavy 均为布尔（heavy ${heavyRows} 行）`
        : shapeProblems.slice(0, 5).join("；") + more(shapeProblems),
    );
    record(
      "sessions.pressureHeavy-threshold",
      thresholdProblems.length === 0,
      thresholdProblems.length === 0
        ? `检查 ${sessionRows.length} 行：pressureHeavy 与阈值 ${PRESSURE_HEAVY} 自洽（heavy ${heavyRows} 行）`
        : thresholdProblems.slice(0, 5).join("；") + more(thresholdProblems),
    );
  }

  // null 排末尾：不论 asc / desc，null 是「没算出来」，不该混进真实数字里。
  const sortedResponse = await request(base, `${ROUTE}/sessions?sort=pressure&order=asc`, "GET", cookie);
  const sortedParsed = sortedResponse.status === 200 ? parseJson(sortedResponse.text) : { ok: false, value: null };
  const sortedBody = sortedParsed.ok && sortedParsed.value && typeof sortedParsed.value === "object" ? sortedParsed.value : null;
  const sortedRows = sortedBody && Array.isArray(sortedBody.sessions) ? sortedBody.sessions : null;
  if (!sortedRows) {
    record("sessions.sort-pressure-null-last", "fail", `?sort=pressure 响应不是含数组的 JSON（status=${sortedResponse.status}）`);
  } else if (!sortedRows.some((row) => hasKey(row, "pressure"))) {
    const gap = missingField("sortPressure", hostVersion);
    record("sessions.sort-pressure-null-last", gap.state, gap.detail);
  } else if (sortedRows.length < 2) {
    record("sessions.sort-pressure-null-last", "skip", `只有 ${sortedRows.length} 行，排不出可验证的顺序`);
  } else {
    const problems = [];
    let seenNull = false;
    let nullRows = 0;
    let lastNumber = null;
    sortedRows.forEach((row, index) => {
      const value = row ? row.pressure : undefined;
      if (value === null || value === undefined) {
        seenNull = true;
        nullRows += 1;
        return;
      }
      if (typeof value !== "number" || !Number.isFinite(value)) {
        problems.push(`第 ${index} 行 pressure=${show(value)} 不是数字或 null`);
        return;
      }
      if (seenNull) problems.push(`第 ${index} 行 pressure=${value} 排在了 null 之后`);
      if (lastNumber !== null && value < lastNumber) problems.push(`第 ${index} 行 ${value} < 前一个 ${lastNumber}`);
      lastNumber = value;
    });
    record(
      "sessions.sort-pressure-null-last",
      problems.length === 0,
      problems.length === 0
        ? `检查 ${sortedRows.length} 行：null ${nullRows} 个都在末尾${nullRows === 0 ? "（本次没有 null 行，只验证了升序）" : ""}；非 null 升序`
        : problems.slice(0, 5).join("；") + (problems.length > 5 ? `；…共 ${problems.length} 处` : ""),
    );
  }

  // ── stats：v1.10.0 的 turns（7 键）与 v1.9.0 的 dispatch（8 键）──
  // 优先挑「真统计出数字」的会话，否则取第一行：没数据的会话上 turns 本就是 null。
  const statsSession =
    (sessionRows || []).find((row) => row && Number.isInteger(row.records) && row.records > 0) ||
    (sessionRows || [])[0] ||
    null;
  if (!statsSession || typeof statsSession.id !== "string") {
    record("stats.turns-keys", "skip", "拿不到带 id 的会话，选不出 sessionId（/stats 需要它）");
    record("stats.dispatch-keys", "skip", "拿不到带 id 的会话，选不出 sessionId（/stats 需要它）");
  } else {
    const statsResponse = await request(base, `${ROUTE}/stats?sessionId=${encodeURIComponent(statsSession.id)}`, "GET", cookie);
    const statsParsed = statsResponse.status === 200 ? parseJson(statsResponse.text) : { ok: false, value: null };
    const stats =
      statsParsed.ok && statsParsed.value && typeof statsParsed.value === "object" && !Array.isArray(statsParsed.value)
        ? statsParsed.value
        : null;

    if (!stats) {
      record("stats.turns-keys", "fail", `/stats 不是 JSON 对象（status=${statsResponse.status}）`);
      record("stats.dispatch-keys", "fail", `/stats 不是 JSON 对象（status=${statsResponse.status}）`);
    } else {
      // turns：键缺失 → SKIP 带版本号；值是 null → PASS（「这个会话没量到」，字段本身在）。
      if (!hasKey(stats, "turns")) {
        const gap = missingField("turns", hostVersion);
        record("stats.turns-keys", gap.state, gap.detail);
      } else if (stats.turns === null) {
        record("stats.turns-keys", "pass", "turns=null（字段存在；该会话没有可配对的 turn/start + turn/end）");
      } else if (typeof stats.turns !== "object" || Array.isArray(stats.turns)) {
        record("stats.turns-keys", "fail", `turns=${show(stats.turns)}（应为对象或 null）`);
      } else {
        const turns = stats.turns;
        const problems = missingKeys(turns, TURNS_KEYS).map((key) => `缺 ${key}`);
        if (hasKey(turns, "count") && !nonNegativeInteger(turns.count)) problems.push(`count=${show(turns.count)}（应为非负整数）`);
        for (const key of ["medianMs", "maxMs", "minMs", "spanMs"]) {
          if (hasKey(turns, key) && !(turns[key] === null || isFiniteNumber(turns[key]))) {
            problems.push(`${key}=${show(turns[key])}（应为数字或 null）`);
          }
        }
        if (hasKey(turns, "maxTurn") && !(turns.maxTurn === null || isFiniteNumber(turns.maxTurn) || typeof turns.maxTurn === "string")) {
          problems.push(`maxTurn=${show(turns.maxTurn)}（应为数字、字符串或 null）`);
        }
        if (hasKey(turns, "comparable") && typeof turns.comparable !== "boolean") {
          problems.push(`comparable=${show(turns.comparable)}（应为布尔）`);
        }
        record(
          "stats.turns-keys",
          problems.length === 0,
          problems.length === 0
            ? `7 键齐全：count=${turns.count} medianMs=${show(turns.medianMs)} comparable=${show(turns.comparable)}`
            : problems.join("；"),
        );
      }

      // dispatch：与 turns 同一条三态规则。
      if (!hasKey(stats, "dispatch")) {
        const gap = missingField("dispatch", hostVersion);
        record("stats.dispatch-keys", gap.state, gap.detail);
      } else if (stats.dispatch === null) {
        record("stats.dispatch-keys", "pass", "dispatch=null（字段存在；该会话没有可量的记录）");
      } else if (typeof stats.dispatch !== "object" || Array.isArray(stats.dispatch)) {
        record("stats.dispatch-keys", "fail", `dispatch=${show(stats.dispatch)}（应为对象或 null）`);
      } else {
        const dispatch = stats.dispatch;
        const problems = missingKeys(dispatch, DISPATCH_KEYS).map((key) => `缺 ${key}`);
        for (const key of ["count", "batches", "parallelBatches", "waitCalls"]) {
          if (hasKey(dispatch, key) && !nonNegativeInteger(dispatch[key])) {
            problems.push(`${key}=${show(dispatch[key])}（应为非负整数）`);
          }
        }
        if (hasKey(dispatch, "parallelism") && !(dispatch.parallelism === null || (Number.isInteger(dispatch.parallelism) && dispatch.parallelism >= 0 && dispatch.parallelism <= 100))) {
          problems.push(`parallelism=${show(dispatch.parallelism)}（应为 0..100 整数或 null）`);
        }
        if (hasKey(dispatch, "maxConcurrency") && !(dispatch.maxConcurrency === null || (Number.isInteger(dispatch.maxConcurrency) && dispatch.maxConcurrency >= 1))) {
          problems.push(`maxConcurrency=${show(dispatch.maxConcurrency)}（应为 >=1 整数或 null）`);
        }
        if (hasKey(dispatch, "waitPerDispatch") && !(dispatch.waitPerDispatch === null || (isFiniteNumber(dispatch.waitPerDispatch) && dispatch.waitPerDispatch >= 0))) {
          problems.push(`waitPerDispatch=${show(dispatch.waitPerDispatch)}（应为非负数字或 null）`);
        }
        if (hasKey(dispatch, "comparable") && typeof dispatch.comparable !== "boolean") {
          problems.push(`comparable=${show(dispatch.comparable)}（应为布尔）`);
        }
        record(
          "stats.dispatch-keys",
          problems.length === 0,
          problems.length === 0
            ? `8 键齐全：count=${dispatch.count} batches=${dispatch.batches} parallelism=${show(dispatch.parallelism)} comparable=${show(dispatch.comparable)}`
            : problems.join("；"),
        );
      }
    }
  }

  // ── history：v1.10.0 的 turn-end.durationMs ──
  // 这一列只在**配对成功**时存在（配不到 turn/start 就没有这个键，不是 0），所以「本页没有」
  // 绝不能判 FAIL：旧 Host、被中断的回合、降级读取都会让这一页看不出这个字段。
  if (!statsSession || typeof statsSession.id !== "string") {
    record("history.turn-end-durationMs", "skip", "拿不到带 id 的会话，无从检查");
  } else {
    const historyResponse = await request(base, `${ROUTE}/history?sessionId=${encodeURIComponent(statsSession.id)}`, "GET", cookie);
    const historyParsed = historyResponse.status === 200 ? parseJson(historyResponse.text) : { ok: false, value: null };
    const history = historyParsed.ok && historyParsed.value && typeof historyParsed.value === "object" ? historyParsed.value : null;
    const historyNodes = history && Array.isArray(history.nodes) ? history.nodes : null;
    if (!historyNodes) {
      record("history.turn-end-durationMs", "fail", `/history 不是含 nodes 数组的 JSON（status=${historyResponse.status}）`);
    } else {
      const turnEnds = historyNodes.filter((node) => node && node.kind === "turn-end");
      const withDuration = turnEnds.filter((node) => hasKey(node, "durationMs"));
      if (turnEnds.length === 0) {
        record("history.turn-end-durationMs", "skip", `这一页（${historyNodes.length} 个节点）里没有 turn-end 节点，无从检查`);
      } else if (withDuration.length === 0) {
        const atLeast = versionAtLeast(hostVersion, FIELD_SINCE.turnDuration);
        record(
          "history.turn-end-durationMs",
          "skip",
          atLeast === false
            ? `运行中的 Host 是 ${hostVersion}（< ${FIELD_SINCE.turnDuration}），重启 DSH 后才有这个字段`
            : `本页 ${turnEnds.length} 个 turn-end 都配不到 turn/start（durationMs 只在配对成功时存在），这次没测到`,
        );
      } else {
        const problems = withDuration
          .filter((node) => !(Number.isInteger(node.durationMs) && node.durationMs > 0))
          .map((node) => `seq=${node.seq ?? "?"} durationMs=${show(node.durationMs)}（应为正整数）`);
        record(
          "history.turn-end-durationMs",
          problems.length === 0,
          problems.length === 0
            ? `检查 ${turnEnds.length} 个 turn-end：${withDuration.length} 个带 durationMs，均为正整数（最长 ${Math.max(...withDuration.map((node) => node.durationMs))}ms）`
            : problems.slice(0, 5).join("；") + (problems.length > 5 ? `；…共 ${problems.length} 处` : ""),
        );
      }
    }
  }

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
  if (resolution.connectFailure) {
    // 死端口是最常见的失败：直接说清「端口每次重启都会变，用 --url 传当前的」。
    return emitFatal(options, base, 1, "network", explainConnectFailure(base, resolution.connectFailure));
  }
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
    return emitFatal(
      options,
      base,
      1,
      "network",
      `请求中途失败：${describeError(cause)}` +
        `\n       若提示 ECONNREFUSED，多半是 DSH 重启换了端口：用 --url 传当前端口再跑。`,
    );
  }

  const passed = checks.filter((check) => check.status === "pass").length;
  const failed = checks.filter((check) => check.status === "fail").length;
  const skipped = checks.filter((check) => check.status === "skip").length;
  if (options.json) {
    console.log(JSON.stringify({
      ok: failed === 0,
      url: base,
      passed,
      failed,
      skipped,
      checks,
      failures: checks.filter((check) => check.status === "fail").map((check) => check.name),
      skippedChecks: checks.filter((check) => check.status === "skip").map((check) => check.name),
    }));
  } else {
    const labels = { pass: "PASS", fail: "FAIL", skip: "SKIP" };
    for (const check of checks) console.log(`${labels[check.status] || "FAIL"} ${check.name}  ${check.detail}`);
    console.log(`\n通过 ${passed}／失败 ${failed}／跳过 ${skipped}（共 ${checks.length}）`);
    if (skipped > 0) console.log("跳过的项是「运行中的 Host 还没有这个字段」，重启 DSH 后再跑即可；skip 不影响退出码。");
    console.log(`RESULT=${failed === 0 ? "ok" : "failed"}`);
  }
  return failed === 0 ? 0 : 1;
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
