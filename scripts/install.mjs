#!/usr/bin/env node
// GitTree 安装器：把当前仓库以 link 依赖 + 目录链接（Windows junction / 其它平台 symlink）挂进某个 DSH profile。
//
// 为什么不做 pnpm install：DSH 插件服务在加载 profile 时会自行解析 dependencies；
// 这里只负责把 link: 条目和 node_modules 链接准备好，之后改 client.js / apps.json 刷新页面即生效。
//
// 安全策略：改写 profile/package.json 前先备份；写完回读校验；任一步失败就用备份还原。

import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";

const PLUGIN_NAME = "@local/dsh-git-tree";
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const IS_WIN = process.platform === "win32";
const DEP_VALUE = `link:${toPosix(REPO_ROOT)}`;
// 链接是否有效，只看「GitTree 仓库本身的不变量」：client.js（插件浏览器半边）与 index.js（Host 半边），
// 外加 package.json 证明这是个 npm 包。
// 特意**不含 apps.json**：它是每个人本机的软件路径配置，.gitignore 明确排除，全新 clone 永远没有，
// 而 Host 在它缺失时会回退 apps.example.json。把它当安装成功的必要条件 = 「新用户一律装不上」。
const REQUIRED_LINK_FILES = ["client.js", "index.js", "package.json"];

function toPosix(p) {
  return p.replace(/\\/g, "/");
}

function tag(prefix, msg) {
  console.log(`${prefix} ${msg}`);
}
const ok = (m) => tag("[ok]", m);
const skip = (m) => tag("[skip]", m);
const warn = (m) => tag("[warn]", m);
const fail = (m) => tag("[fail]", m);
const plan = (m) => tag("[plan]", m);

function failExit(msg) {
  fail(msg);
  console.log("RESULT=failed");
  process.exit(1);
}

function printHelp() {
  console.log(`GitTree DSH 插件安装器

用法：
  node scripts/install.mjs [选项]

选项：
  --profile <name>     目标 DSH profile 名（默认 desktop）
  --dsh-home <path>    DSH 主目录（默认 \$DSH_HOME，否则 ~/.dsh）
  --dry-run            只打印计划，一个字节都不写
  --force              profile 已有同名依赖/链接但指向别处时覆盖
  --uninstall          从 profile 摘掉依赖与 bundles 条目，并移除目录链接
  --help               打印本帮助

安装形态说明（三条路径，侵入性从低到高）：
  1. 本脚本（推荐给开发者）：profile/package.json 里加 link: 依赖 + node_modules 目录链接；
     不跑 pnpm install，改客户端代码刷新页面即生效，改 index.js 才需要重启 DSH。
  2. 手工编辑 profile/package.json：自己写 dependencies 的 link: 条目和 dsh.profile.bundles 数组，
     等价于本脚本的第 4、5 步；依赖解析交给 DSH 插件服务。
  3. npm pack 后安装：把 link: 换成 file: 指向打包产物，适合非开发者；每次改代码都要重新打包安装。

示例：
  node scripts/install.mjs --dry-run
  node scripts/install.mjs --profile desktop
  node scripts/install.mjs --uninstall`);
}

function parseArgs(argv) {
  const opts = {
    profile: "desktop",
    dshHome: resolve(process.env.DSH_HOME || join(homedir(), ".dsh")),
    dryRun: false,
    force: false,
    uninstall: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--force") opts.force = true;
    else if (arg === "--uninstall") opts.uninstall = true;
    else if (arg === "--profile") {
      const value = argv[++i];
      if (!value) failExit("--profile 需要一个值，例如 --profile desktop");
      opts.profile = value;
    } else if (arg === "--dsh-home") {
      const value = argv[++i];
      if (!value) failExit("--dsh-home 需要一个值，例如 --dsh-home D:/tmp/dsh-home");
      opts.dshHome = resolve(value);
    } else {
      failExit(`未知参数：${arg}（用 --help 查看用法）`);
    }
  }
  return opts;
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

function writeJson(filePath, value) {
  // profile 原文就是 2 空格缩进 + 末尾换行，保持一致，避免 diff 噪音
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function samePath(a, b) {
  const norm = (p) => {
    const abs = resolve(p);
    return IS_WIN ? abs.toLowerCase() : abs;
  };
  return norm(a) === norm(b);
}

function lexists(p) {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function backupFile(pkgPath) {
  const stamp = new Date().toISOString().replaceAll(":", "-");
  const backup = `${pkgPath}.bak-${stamp}`;
  copyFileSync(pkgPath, backup);
  return backup;
}

// 成功收尾时删掉**本次运行自己创建的那个**备份：它只在失败回滚时有意义，留着会无限累积
// （实测 desktop profile 积了 3 个 .bak-*）。只认传进来的这条路径，绝不通配符扫目录，
// 免得把别的工具留下的 .bak-* 当垃圾删掉。
// 失败路径不调用它：那时备份是回滚证据，必须保留并在输出里报出路径。
function dropBackup(backupPath) {
  if (!backupPath) return;
  try {
    unlinkSync(backupPath);
    ok(`已清理本次备份：${backupPath}`);
  } catch (err) {
    warn(`备份清理失败，可手动删除 ${backupPath}：${err.message}`);
  }
}

function removeLink(linkPath) {
  // Windows junction 在部分 Node 版本上 unlink 会报 EPERM，按空目录删可以兜底
  try {
    unlinkSync(linkPath);
  } catch (err) {
    if (!IS_WIN) throw err;
    rmdirSync(linkPath);
  }
}

function depTarget(depValue, baseDir) {
  if (typeof depValue !== "string" || !depValue.startsWith("link:")) return null;
  const raw = depValue.slice("link:".length);
  return isAbsolute(raw) ? raw : resolve(baseDir, raw);
}

function ensureBundles(pkg) {
  if (pkg.dsh !== undefined && (pkg.dsh === null || typeof pkg.dsh !== "object" || Array.isArray(pkg.dsh))) {
    throw new Error("package.json 的 dsh 字段不是对象，拒绝改写");
  }
  pkg.dsh ??= {};
  if (pkg.dsh.profile !== undefined && (pkg.dsh.profile === null || typeof pkg.dsh.profile !== "object" || Array.isArray(pkg.dsh.profile))) {
    throw new Error("package.json 的 dsh.profile 字段不是对象，拒绝改写");
  }
  pkg.dsh.profile ??= {};
  if (pkg.dsh.profile.bundles === undefined) pkg.dsh.profile.bundles = [];
  if (!Array.isArray(pkg.dsh.profile.bundles)) {
    throw new Error("package.json 的 dsh.profile.bundles 不是数组，拒绝改写");
  }
  return pkg.dsh.profile.bundles;
}

// 卸载只读不建：不要因为字段缺失就往 profile 里补空结构，否则可能改动与本插件无关的字段
function readBundles(pkg) {
  if (pkg.dsh === undefined) return [];
  if (pkg.dsh === null || typeof pkg.dsh !== "object" || Array.isArray(pkg.dsh)) {
    throw new Error("package.json 的 dsh 字段不是对象，拒绝改写");
  }
  if (pkg.dsh.profile === undefined) return [];
  if (pkg.dsh.profile === null || typeof pkg.dsh.profile !== "object" || Array.isArray(pkg.dsh.profile)) {
    throw new Error("package.json 的 dsh.profile 字段不是对象，拒绝改写");
  }
  if (pkg.dsh.profile.bundles === undefined) return [];
  if (!Array.isArray(pkg.dsh.profile.bundles)) {
    throw new Error("package.json 的 dsh.profile.bundles 不是数组，拒绝改写");
  }
  return pkg.dsh.profile.bundles;
}

function inspectPaths(opts) {
  const profileDir = resolve(opts.dshHome, "profiles", opts.profile);
  const pkgPath = join(profileDir, "package.json");
  const linkPath = join(profileDir, "node_modules", "@local", "dsh-git-tree");
  if (!existsSync(profileDir)) {
    failExit(`profile 目录不存在：${profileDir}\n  先启动一次 DSH 桌面版让 profile 生成，或用 --dsh-home / --profile 指向正确路径。`);
  }
  if (!existsSync(pkgPath)) {
    failExit(`profile 里没有 package.json：${pkgPath}\n  缺依赖清单时由 DSH 插件服务生成，本脚本不会凭空造 profile。`);
  }
  return { profileDir, pkgPath, linkPath };
}

function printNextSteps() {
  console.log("");
  console.log("下一步：");
  console.log("  - 改 client.js 或 apps.json：刷新 DSH 页面即生效（Host 按 mtime 重读）");
  console.log("  - 改 index.js：必须重启 DSH 桌面版");
  console.log("  - 验证：重启后打开 GitTree 面板；或访问 GET /git-tree/health 看 version（地址随当前 DSH 实例，不写死端口）");
  console.log("  - 回滚安装：node scripts/install.mjs --uninstall");
  console.log("  - 本脚本不执行 pnpm install；DSH 插件服务会自行解析 link 依赖");
}

// 装完再验一次「装出来的 Host 半边真能加载」：existsSync 只能证明文件在，证明不了能加载
// （v1.14.0 就是拿「存在」当「可用」栽过一次，这里是同一个错误换了个位置）。
// 用 `node --check` 而不是 import()，两个理由：
//   1. --check 只做语法解析、不执行任何代码。安装器去跑插件模块的顶层逻辑是越界的
//      （那些代码可能读写文件、往 Host 注册东西，副作用不可预期）；
//   2. import() 会因为缺 DSH 运行时依赖（cordis 等）失败，产生假阴性，把正常安装拦掉。
// --check 刚好只抓「改坏了 / 复制不完整 / 编码坏了」这一类真实故障，且零副作用。
// 只查 index.js（Host 半边）：DSH 重启时 Host 会加载它；client.js 是浏览器半边，
// 由页面加载时才报错，不在「装完用不了」这个失败面上（故意不查，边界由 test/install.mjs 钉住）。
const CHECK_TIMEOUT_MS = 15000;

function assertHostHalfParses(linkPath) {
  const entry = join(linkPath, "index.js");
  const res = spawnSync(process.execPath, ["--check", entry], {
    encoding: "utf8",
    timeout: CHECK_TIMEOUT_MS,
    windowsHide: true,
  });
  if (res.error) {
    throw new Error(
      `无法完成 index.js 语法校验（node --check 未正常结束）：${res.error.message}\n  ${entry}`,
    );
  }
  if (res.status !== 0) {
    // stderr 前几行足够定位：文件名:行号 + 出错代码行 + SyntaxError 那一行；堆栈（at ...）一律丢掉
    const detail = (res.stderr || res.stdout || "")
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter((line) => line.trim().length > 0 && !/^\s+at\s/.test(line))
      .slice(0, 4)
      .map((line) => `  ${line}`)
      .join("\n");
    throw new Error(
      [
        `Host 半边有语法错误，DSH 重启后会加载失败，请先修好 index.js：${entry}`,
        detail || "  （node --check 没给出任何输出）",
      ].join("\n"),
    );
  }
  ok("Host 半边可加载：index.js 通过 node --check（只做语法解析，不执行插件代码）");
}

function install(opts, paths) {
  const { pkgPath, linkPath } = paths;
  const pkg = readJson(pkgPath);
  if (pkg.dependencies !== undefined && (pkg.dependencies === null || typeof pkg.dependencies !== "object" || Array.isArray(pkg.dependencies))) {
    failExit(`${pkgPath} 的 dependencies 不是对象，拒绝改写（可能被手工写坏）`);
  }
  const deps = pkg.dependencies ?? {};
  const existingDep = deps[PLUGIN_NAME];
  const existingTarget = depTarget(existingDep, dirname(pkgPath));
  let depAction;
  if (existingDep === undefined) depAction = "add";
  else if (existingTarget && samePath(existingTarget, REPO_ROOT)) depAction = "keep";
  else if (!opts.force) {
    failExit(
      [
        `profile 已有同名依赖但指向别处：${PLUGIN_NAME} = ${JSON.stringify(existingDep)}`,
        `  本仓库：${toPosix(REPO_ROOT)}`,
        "  确认要覆盖请加 --force（会先备份 package.json）。",
      ].join("\n"),
    );
  } else {
    depAction = "replace";
  }

  let bundles;
  try {
    bundles = ensureBundles(pkg);
  } catch (err) {
    failExit(err.message);
  }
  const bundleAction = bundles.includes(PLUGIN_NAME) ? "keep" : "add";

  let linkAction;
  if (!lexists(linkPath)) {
    linkAction = "create";
  } else if (!lstatSync(linkPath).isSymbolicLink()) {
    failExit(`${linkPath} 已存在且不是目录链接（可能是真实目录或文件）。\n  为避免误删内容，本脚本不覆盖它；确认后手动移除再重跑。`);
  } else if (samePath(realpathSync(linkPath), REPO_ROOT)) {
    linkAction = "keep";
  } else if (!opts.force) {
    failExit(`node_modules 里的 ${PLUGIN_NAME} 链接指向别处：\n  ${linkPath} → ${realpathSync(linkPath)}\n  确认要覆盖请加 --force。`);
  } else {
    linkAction = "replace";
  }

  const describe = (action, keepText, actionText) => (action === "keep" ? keepText : actionText);

  if (opts.dryRun) {
    plan(`profile：${paths.profileDir}`);
    plan(
      `依赖 ${PLUGIN_NAME}${describe(depAction, " 已指向本仓库，无需改动", depAction === "add" ? ` 将写入 ${DEP_VALUE}` : ` 将改为 ${DEP_VALUE}`)}`,
    );
    plan(`dsh.profile.bundles${describe(bundleAction, " 已包含插件条目，无需改动", " 将追加插件条目（保留原有顺序）")}`);
    plan(
      `目录链接 ${linkPath}${describe(linkAction, " 已指向本仓库，无需改动", linkAction === "create" ? ` 将创建 → ${toPosix(REPO_ROOT)}` : ` 将重指向 → ${toPosix(REPO_ROOT)}`)}`,
    );
    plan("dry-run：未写入任何文件");
    console.log("RESULT=ok");
    return;
  }

  let backup = null;
  let linkCreated = false;
  try {
    backup = backupFile(pkgPath);
    ok(`已备份 package.json → ${backup}`);

    const next = JSON.parse(JSON.stringify(pkg));
    next.dependencies ??= {};
    if (depAction === "keep") {
      skip(`依赖 ${PLUGIN_NAME} 已指向本仓库`);
    } else {
      next.dependencies[PLUGIN_NAME] = DEP_VALUE;
      if (depAction === "add") ok(`已写入依赖 ${PLUGIN_NAME} = ${DEP_VALUE}`);
      else ok(`已改写依赖 ${PLUGIN_NAME}：${JSON.stringify(existingDep)} → ${DEP_VALUE}`);
    }
    if (bundleAction === "keep") {
      skip("dsh.profile.bundles 已包含插件条目");
    } else {
      next.dsh.profile.bundles.push(PLUGIN_NAME);
      ok("已追加 dsh.profile.bundles 条目（原有顺序不变）");
    }
    writeJson(pkgPath, next);

    if (linkAction === "keep") {
      skip(`目录链接已指向本仓库：${linkPath}`);
    } else {
      mkdirSync(dirname(linkPath), { recursive: true });
      if (linkAction === "replace") removeLink(linkPath);
      symlinkSync(REPO_ROOT, linkPath, IS_WIN ? "junction" : "dir");
      linkCreated = true;
      ok(`已创建${IS_WIN ? " junction" : " 符号链接"}：${linkPath} → ${toPosix(REPO_ROOT)}`);
    }

    const reread = readJson(pkgPath);
    if (reread.dependencies?.[PLUGIN_NAME] !== DEP_VALUE) {
      throw new Error(`回读校验失败：dependencies.${PLUGIN_NAME} 与预期不一致`);
    }
    if (!Array.isArray(reread.dsh?.profile?.bundles) || !reread.dsh.profile.bundles.includes(PLUGIN_NAME)) {
      throw new Error("回读校验失败：dsh.profile.bundles 里没有插件条目");
    }
    // 逐个点名缺了哪个文件，排查时才能直接定位（别说笼统的「解析不到」）
    const missing = REQUIRED_LINK_FILES.filter((name) => !existsSync(join(linkPath, name)));
    if (missing.length > 0) {
      throw new Error(`回读校验失败：${linkPath} 里缺少 ${missing.join("、")}，链接没有指向 GitTree 仓库`);
    }
    ok("回读校验通过：依赖、bundles、目录链接均可解析");
    // 「文件在」之后还要验「能加载」：装一个重启后必然 SyntaxError 的插件没有意义，
    // 早点失败（RESULT=failed + 回滚）比让用户重启后对着空白面板强。回滚复用下面的 catch。
    assertHostHalfParses(linkPath);
  } catch (err) {
    fail(`安装失败：${err.message}`);
    if (backup) {
      copyFileSync(backup, pkgPath);
      warn(`已用备份还原 package.json，备份保留作证据：${backup}`);
    }
    if (linkCreated) {
      try {
        removeLink(linkPath);
        ok("已移除本次创建的目录链接");
      } catch (cleanupErr) {
        warn(`目录链接清理失败，请手动删除 ${linkPath}：${cleanupErr.message}`);
      }
    }
    console.log("RESULT=failed");
    process.exit(1);
  }

  // 走到这里说明安装成功，本次备份已完成使命：删掉，别让它像以前那样一直堆
  dropBackup(backup);
  ok(`安装完成：${PLUGIN_NAME} → ${toPosix(REPO_ROOT)}`);
  printNextSteps();
  console.log("RESULT=ok");
}

function uninstall(opts, paths) {
  const { pkgPath, linkPath } = paths;
  const pkg = readJson(pkgPath);
  const deps = pkg.dependencies ?? {};
  const hasDep = Object.prototype.hasOwnProperty.call(deps, PLUGIN_NAME);
  let bundles;
  try {
    bundles = readBundles(pkg);
  } catch (err) {
    failExit(err.message);
  }
  const hasBundle = bundles.includes(PLUGIN_NAME);
  const linkExists = lexists(linkPath);
  const linkIsSymlink = linkExists && lstatSync(linkPath).isSymbolicLink();

  if (!hasDep && !hasBundle && !linkExists) {
    skip("profile 里没有 GitTree 的安装痕迹，无需卸载");
    console.log("RESULT=ok");
    return;
  }

  if (opts.dryRun) {
    plan(`profile：${paths.profileDir}`);
    plan(`依赖 ${PLUGIN_NAME}：${hasDep ? "将删除" : "本来就没有"}`);
    plan(`dsh.profile.bundles：${hasBundle ? "将移除插件条目" : "本来就没有"}`);
    plan(`目录链接 ${linkPath}：${linkExists ? (linkIsSymlink ? "将移除" : "不是链接，保留不动") : "本来就没有"}`);
    plan("dry-run：未写入任何文件");
    console.log("RESULT=ok");
    return;
  }

  let backup = null;
  try {
    backup = backupFile(pkgPath);
    ok(`已备份 package.json → ${backup}`);

    const next = JSON.parse(JSON.stringify(pkg));
    if (next.dependencies) delete next.dependencies[PLUGIN_NAME];
    if (Array.isArray(next.dsh?.profile?.bundles)) {
      next.dsh.profile.bundles = next.dsh.profile.bundles.filter((name) => name !== PLUGIN_NAME);
    }
    writeJson(pkgPath, next);

    const reread = readJson(pkgPath);
    if (reread.dependencies && Object.prototype.hasOwnProperty.call(reread.dependencies, PLUGIN_NAME)) {
      throw new Error(`回读校验失败：dependencies.${PLUGIN_NAME} 仍在`);
    }
    if (Array.isArray(reread.dsh?.profile?.bundles) && reread.dsh.profile.bundles.includes(PLUGIN_NAME)) {
      throw new Error("回读校验失败：dsh.profile.bundles 里仍有插件条目");
    }
    ok("回读校验通过：依赖与 bundles 条目已摘除");

    if (!linkExists) {
      skip(`目录链接本来就不存在：${linkPath}`);
    } else if (!linkIsSymlink) {
      warn(`${linkPath} 不是目录链接，保留不动（请自行确认是否手动清理）`);
    } else {
      removeLink(linkPath);
      ok(`已移除目录链接：${linkPath}`);
    }
  } catch (err) {
    fail(`卸载失败：${err.message}`);
    if (backup) {
      copyFileSync(backup, pkgPath);
      warn(`已用备份还原 package.json，备份保留作证据：${backup}`);
    }
    console.log("RESULT=failed");
    process.exit(1);
  }

  // 同安装：成功即删本次备份，往返不留新 .bak-*
  dropBackup(backup);
  ok("卸载完成，重启 DSH 后插件不再加载");
  console.log("RESULT=ok");
}

const opts = parseArgs(process.argv.slice(2));
if (opts.help) {
  printHelp();
  process.exit(0);
}
const paths = inspectPaths(opts);
console.log(`GitTree 安装器 · profile=${opts.profile} · dsh-home=${opts.dshHome}${opts.dryRun ? " · dry-run（不写盘）" : ""}`);
if (opts.uninstall) uninstall(opts, paths);
else install(opts, paths);
