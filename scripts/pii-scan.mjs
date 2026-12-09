#!/usr/bin/env node
// GitTree 发布前 PII 扫描器：把不该进公开仓库的本机痕迹挡在 commit / CI 之前。
// 默认扫描「git 视角下会被提交的文件」（已跟踪 + 未忽略的新文件），新文件在 git add 之前就能被拦住。
// 命中即 exit 1，CI 直接红；行尾写 // pii-allow 或 # pii-allow 可豁免整行（记一条 info 日志）。

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TEXT_EXTENSIONS = new Set([
  ".js", ".mjs", ".cjs", ".json", ".yml", ".yaml", ".md",
  ".txt", ".ps1", ".sh", ".svg", ".html", ".css",
]);
const IGNORE_DIRS = new Set([".git", "node_modules"]);
const ALLOW_RE = /(?:\/\/|#)\s*pii-allow\s*$/;

const RULES = [
  { id: "windows-abs-path", re: /[A-Za-z]:[\\/]{1,2}(?:Users|Program Files|Windows|APP|projects|tools)\\/i, hint: "本机绝对路径" },
  { id: "user-home", re: /[\\/]Users[\\/](?!UserX$)[A-Za-z0-9._-]+/, hint: "用户目录" }, // pii-allow
  { id: "cjk-user-dir", re: /陶鑫旺|UserX/, hint: "个人用户名" }, // pii-allow
  { id: "github-token", re: /gh[pousr]_[A-Za-z0-9]{20,}/, hint: "GitHub token" },
  { id: "openai-key", re: /sk-[A-Za-z0-9]{20,}/, hint: "API key" },
  { id: "private-key", re: /-----BEGIN (?:RSA |OPENSSH |EC )?PRIVATE KEY-----/, hint: "私钥" },
  { id: "password-assign", re: /(?:password|passwd|secret|token)\s*[:=]\s*["'][^"'\s]{8,}["']/i, hint: "疑似硬编码凭据" },
];

const GLOBAL_RULES = RULES.map((rule) => ({
  ...rule,
  scan: new RegExp(rule.re.source, rule.re.flags.includes("g") ? rule.re.flags : `${rule.re.flags}g`),
}));

function printHelp() {
  console.log(`GitTree PII 扫描

用法：
  node scripts/pii-scan.mjs [--json] [--staged]

  --json    输出机器可读 JSON（CI 用）
  --staged  只扫 git diff --cached 里已暂存的文件
  --help    打印本帮助

退出码：命中 0 条 → 0；有命中 → 1；参数错误 → 2。
行尾写 // pii-allow 或 # pii-allow 的行会被豁免。
apps.json 是本机个人配置，必须被 .gitignore 忽略；若被 git 跟踪直接报错。`);
}

function runGit(args) {
  const result = spawnSync("git", args, { cwd: REPO_ROOT, encoding: "utf8", windowsHide: true });
  if (result.error || result.status !== 0) return null;
  return result.stdout.split("\0").filter((entry) => entry.length > 0);
}

function normalizeRel(p) {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

function walkRepo(dir, acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name)) continue;
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) walkRepo(abs, acc);
    else if (entry.isFile()) acc.push(normalizeRel(relative(REPO_ROOT, abs).split(sep).join("/")));
  }
  return acc;
}

function listFiles(stagedOnly) {
  const gitArgs = stagedOnly
    ? ["diff", "--cached", "--name-only", "-z", "--diff-filter=ACMR"]
    : ["ls-files", "-z", "--cached", "--others", "--exclude-standard"];
  const listed = runGit(gitArgs);
  if (listed === null) {
    if (stagedOnly) console.error("[warn] git 不可用，--staged 退化为全仓遍历");
    return { mode: "walk", files: walkRepo(REPO_ROOT) };
  }
  return { mode: stagedOnly ? "staged" : "git", files: listed.map(normalizeRel) };
}

function isScanTarget(relPath) {
  const ext = extname(relPath).toLowerCase();
  if (!TEXT_EXTENSIONS.has(ext)) return false;
  if (relPath === "apps.json" || relPath.endsWith("/apps.json")) return false;
  return existsSync(join(REPO_ROOT, relPath));
}

function scanFile(relPath, result) {
  let text;
  try {
    text = readFileSync(join(REPO_ROOT, relPath), "utf8");
  } catch {
    return;
  }
  if (text.includes("\0")) return;
  result.filesScanned += 1;
  result.files.push(relPath);
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (ALLOW_RE.test(line)) {
      result.allowedLines.push(`${relPath}:${index + 1}`);
      continue;
    }
    for (const rule of GLOBAL_RULES) {
      rule.scan.lastIndex = 0;
      let match = rule.scan.exec(line);
      while (match !== null) {
        const trimmed = line.trim();
        result.hits.push({
          path: relPath,
          line: index + 1,
          col: match.index + 1,
          rule: rule.id,
          hint: rule.hint,
          excerpt: trimmed.length > 120 ? `${trimmed.slice(0, 120)}…` : trimmed,
        });
        if (match[0].length === 0) rule.scan.lastIndex += 1;
        match = rule.scan.exec(line);
      }
    }
  }
}

const argv = process.argv.slice(2);
let jsonOut = false;
let stagedOnly = false;
for (const arg of argv) {
  if (arg === "--json") jsonOut = true;
  else if (arg === "--staged") stagedOnly = true;
  else if (arg === "--help" || arg === "-h") {
    printHelp();
    process.exit(0);
  } else {
    console.error(`[fail] 未知参数：${arg}（用 --help 查看用法）`);
    process.exit(2);
  }
}

const { mode, files } = listFiles(stagedOnly);
if (files.includes("apps.json")) {
  console.error("[fail] apps.json 被 git 跟踪：它是本机个人配置，必须在 .gitignore 里并移出版本库");
  if (jsonOut) console.log(JSON.stringify({ clean: false, mode, error: "apps.json is tracked", filesScanned: 0, hits: [] }));
  process.exit(1);
}

const result = { clean: true, mode, filesScanned: 0, files: [], hits: [], allowedLines: [] };
for (const relPath of files.filter(isScanTarget)) scanFile(relPath, result);
result.clean = result.hits.length === 0;

if (jsonOut) {
  console.log(JSON.stringify(result));
  process.exit(result.clean ? 0 : 1);
}

for (const hit of result.hits) {
  console.log(`${hit.path}:${hit.line}:${hit.col}  [${hit.rule}]  ${hit.hint}  →  ${hit.excerpt}`);
}
for (const allowed of result.allowedLines) {
  console.log(`[info] ${allowed} 该行命中已按 pii-allow 豁免`);
}
console.log(`扫描 ${result.filesScanned} 个文件，${result.hits.length} 条命中`);
if (result.clean) {
  console.log("PII clean");
  process.exit(0);
}
process.exit(1);
