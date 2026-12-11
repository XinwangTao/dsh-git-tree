/**
 * scripts/install.mjs 单测：真的 spawn 安装器子进程，全程只碰临时目录。
 *
 * 为什么值得单独测：安装器是唯一一个会**改写用户 profile/package.json** 的脚本，
 * 而 v1.13.0 的回读校验要求链接里同时有 apps.json 与 client.js —— apps.json 是被
 * .gitignore 排除的个人配置，全新 clone 永远没有它，于是「新用户一律装不上」。
 * 结构断言挡不住这种 bug，只有真的跑一遍安装才知道。
 *
 * 为什么不直接用本仓库当被安装的仓库：这样测出来的是「这台机器现在的仓库状态」。
 * 本机恰好没有 apps.json 时绿、有 apps.json 时也绿，两次绿证明不了校验不再依赖它。
 * 所以每个用例先复制一份只含必要文件的仓库副本，apps.json 在不在由用例自己决定。
 *
 * 安全约束：
 *  - dshHome 一律是 mkdtemp 出来的临时目录，--dsh-home 显式传入，绝不碰 ~/.dsh；
 *  - 每个用例结束在 finally 里删掉自己的临时目录（目录链接跟着一起删）；
 *  - 真 profile 的 package.json 字节在开跑前后比对一次，证明整轮测试没碰过它。
 *
 * 用法： node test/install.mjs
 * 退出码：0 = 全过；1 = 有断言失败。
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = dirname(HERE)
const PLUGIN_NAME = '@local/dsh-git-tree'

let failures = 0
const ok = (name, cond, detail = '') => {
  if (cond) {
    console.log('ok   ' + name + (detail ? '  ' + detail : ''))
  } else {
    failures += 1
    console.log('FAIL ' + name + (detail ? '  ' + detail : ''))
  }
}

/** stdout 末几行，失败时贴出来最短但够定位。 */
const tail = (text, lines = 3) => text.trim().split(/\r?\n/).slice(-lines).join(' | ')

/** 仓库副本里必须存在的文件（安装器只要求这些；不拷 .git 与历史产物）。 */
const REPO_NEEDED = ['package.json', 'client.js', 'index.js', join('scripts', 'install.mjs')]

/** 一份贴近真实 profile 的 package.json：已有 dependencies 与 bundles 条目，
 *  这样 install → uninstall 才有机会字节级回到原样（空对象/空数组会被留下空壳）。 */
const FIXTURE_PKG = {
  name: 'dsh-profile-fixture',
  version: '0.0.0',
  type: 'module',
  dependencies: {
    '@deepseek-ai/dsh-client-ui-sidebar-right': '1.2.3',
    '@local/other-plugin': 'link:../../other-plugin',
  },
  dsh: {
    profile: {
      bundles: ['@deepseek-ai/dsh-client-ui-sidebar-right', '@local/other-plugin'],
    },
  },
}
const fixtureText = () => JSON.stringify(FIXTURE_PKG, null, 2) + '\n'

/** 造一份沙箱：repo = 仓库副本，home = 假 dsh home。root 用来一次性删干净。 */
function makeSandbox() {
  const root = mkdtempSync(join(tmpdir(), 'gittree-install-'))
  const repo = join(root, 'repo')
  const home = join(root, 'dsh-home')
  for (const rel of REPO_NEEDED) {
    const target = join(repo, rel)
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(join(REPO, rel), target)
  }
  return { root, repo, home }
}

/** 把仓库副本里的某个文件写坏：追加一段永远过不了语法解析的代码。
 *  只动副本，本仓库的文件不受影响。 */
function corrupt(repo, name) {
  const file = join(repo, name)
  writeFileSync(file, readFileSync(file, 'utf8') + '\n// 故意写坏：未闭合的块 + 非法 token\nif ({\n', 'utf8')
  return file
}

/** 在假 home 里造一个 profile（安装器要求 profile 目录与 package.json 已存在）。 */
function makeProfile(home, name, pkgText) {
  const profileDir = join(home, 'profiles', name)
  mkdirSync(profileDir, { recursive: true })
  writeFileSync(join(profileDir, 'package.json'), pkgText, 'utf8')
  return {
    profileDir,
    pkgPath: join(profileDir, 'package.json'),
    linkPath: join(profileDir, 'node_modules', '@local', 'dsh-git-tree'),
  }
}

/** 跑真实的安装器（副本里的那份，改仓库里的脚本就直接生效）。 */
function runInstaller(sandbox, args) {
  const res = spawnSync(
    process.execPath,
    [join(sandbox.repo, 'scripts', 'install.mjs'), ...args],
    { cwd: sandbox.repo, encoding: 'utf8', windowsHide: true },
  )
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' }
}

/** 目录快照：路径 + 内容哈希 + 链接标记，用来断言「一个字节都没写」。 */
function snapshotTree(dir) {
  const out = []
  if (!existsSync(dir)) return out
  const walk = (abs, rel) => {
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const childRel = rel ? rel + '/' + entry.name : entry.name
      const childAbs = join(abs, entry.name)
      if (entry.isSymbolicLink()) {
        out.push(childRel + ' @link')
      } else if (entry.isDirectory()) {
        out.push(childRel + '/')
        walk(childAbs, childRel)
      } else {
        out.push(childRel + ':' + createHash('sha256').update(readFileSync(childAbs)).digest('hex'))
      }
    }
  }
  walk(dir, '')
  return out.sort()
}

/** profile 目录里本次运行留下的备份（.bak-* 全样式）。 */
const bakFiles = (profileDir) =>
  readdirSync(profileDir).filter((name) => name.includes('.bak-')).sort()

/** 每个用例一个沙箱，finally 里一定删掉（含里面创建过的目录链接）。 */
function sandboxCase(fn) {
  const sandbox = makeSandbox()
  try {
    fn(sandbox)
  } finally {
    try {
      rmSync(sandbox.root, { recursive: true, force: true })
    } catch (err) {
      console.log('[warn] 临时目录清理失败（不影响断言）：' + sandbox.root + '：' + err.message)
    }
  }
}

/* 整轮测试不动真 profile 的哨兵：开跑前后比一次字节。机器上没有 desktop profile 时跳过比较。 */
const REAL_PKG = join(homedir(), '.dsh', 'profiles', 'desktop', 'package.json')
const realExistsBefore = existsSync(REAL_PKG)
const realBytesBefore = realExistsBefore ? readFileSync(REAL_PKG) : null

// ── 1. 全新 clone（仓库里没有 apps.json）必须能装上 ────────────────────────────
/* 这是本次修复的核心回归：apps.json 是 .gitignore 排除的个人配置，全新 clone 没有它，
 * 而它曾经被当成「链接有效」的必要条件。副本里没写 apps.json = 全新 clone 的真实状态。 */
sandboxCase(({ repo, home }) => {
  const p = makeProfile(home, 'p-fresh', fixtureText())
  const noAppsJson = !existsSync(join(repo, 'apps.json'))
  const r = runInstaller({ repo }, ['--dsh-home', home, '--profile', 'p-fresh'])
  ok('全新 clone（仓库没有 apps.json）时安装成功',
    noAppsJson && r.status === 0 && r.stdout.includes('RESULT=ok'),
    'exit=' + r.status + ' apps.json=' + (noAppsJson ? '缺失' : '意外存在') + ' out=' + tail(r.stdout))
  ok('回读校验通过（不再因为缺 apps.json 报链接无效）',
    r.stdout.includes('回读校验通过') && !r.stdout.includes('RESULT=failed'),
    tail(r.stdout))
  ok('安装后 profile/package.json 的依赖写成了 link: 条目',
    String(JSON.parse(readFileSync(p.pkgPath, 'utf8')).dependencies[PLUGIN_NAME]).startsWith('link:'),
    String(JSON.parse(readFileSync(p.pkgPath, 'utf8')).dependencies[PLUGIN_NAME]))
})

// ── 2. 有 apps.json 一样要能装上（两种仓库状态都不该失败）────────────────────
sandboxCase(({ repo, home }) => {
  writeFileSync(join(repo, 'apps.json'), JSON.stringify({ apps: [] }, null, 2) + '\n', 'utf8')
  makeProfile(home, 'p-has-apps', fixtureText())
  const r = runInstaller({ repo }, ['--dsh-home', home, '--profile', 'p-has-apps'])
  ok('仓库有 apps.json 时安装同样成功（校验与 apps.json 无关）',
    r.status === 0 && r.stdout.includes('RESULT=ok'),
    'exit=' + r.status + ' out=' + tail(r.stdout))
})

// ── 3-5. 装完的状态：依赖、bundles 顺序、链接可解析 ──────────────────────────
sandboxCase(({ repo, home }) => {
  const p = makeProfile(home, 'p-state', fixtureText())
  const r = runInstaller({ repo }, ['--dsh-home', home, '--profile', 'p-state'])
  ok('安装退出码 0 且 RESULT=ok', r.status === 0 && r.stdout.includes('RESULT=ok'), 'exit=' + r.status)

  const pkg = JSON.parse(readFileSync(p.pkgPath, 'utf8'))
  const bundles = pkg.dsh?.profile?.bundles ?? []
  const original = FIXTURE_PKG.dsh.profile.bundles
  ok('dsh.profile.bundles 含插件条目且原有条目顺序不变、无重复',
    bundles.length === original.length + 1
      && bundles.slice(0, original.length).join('|') === original.join('|')
      && bundles[original.length] === PLUGIN_NAME,
    JSON.stringify(bundles))
  ok('依赖条目以 link: 开头并指向被安装的仓库副本',
    String(pkg.dependencies[PLUGIN_NAME]).startsWith('link:')
      && String(pkg.dependencies[PLUGIN_NAME]).includes('repo'),
    String(pkg.dependencies[PLUGIN_NAME]))
  ok('node_modules/@local/dsh-git-tree 可解析到 client.js（内容与被安装仓库一致）',
    existsSync(join(p.linkPath, 'client.js'))
      && readFileSync(join(p.linkPath, 'client.js')).equals(readFileSync(join(repo, 'client.js'))),
    p.linkPath)
  ok('链接同时可解析到 index.js（Host 半边）与 package.json',
    existsSync(join(p.linkPath, 'index.js')) && existsSync(join(p.linkPath, 'package.json')),
    p.linkPath)
})

// ── 6-7. 往返干净：字节一致 + 不留新 .bak-*（也不删别人的）──────────────────
sandboxCase(({ repo, home }) => {
  const p = makeProfile(home, 'p-roundtrip', fixtureText())
  const before = readFileSync(p.pkgPath)
  // 假装是别的工具留下的备份：它不是本次运行创建的，必须原样留着
  const foreign = join(p.profileDir, 'package.json.bak-another-tool')
  writeFileSync(foreign, 'not ours\n', 'utf8')
  const bakBefore = bakFiles(p.profileDir)

  const installed = runInstaller({ repo }, ['--dsh-home', home, '--profile', 'p-roundtrip'])
  ok('安装成功后才谈得上往返干净', installed.status === 0, 'exit=' + installed.status)

  const bakAfterInstall = bakFiles(p.profileDir)
  ok('安装成功后不留下本次创建的 .bak-*（别人的备份一条不少）',
    bakAfterInstall.length === bakBefore.length
      && bakAfterInstall.join('|') === bakBefore.join('|'),
    'before=' + JSON.stringify(bakBefore) + ' after=' + JSON.stringify(bakAfterInstall))
  ok('别人的 .bak-* 内容没被改（只删自己那一个，不用通配符扫）',
    readFileSync(foreign, 'utf8') === 'not ours\n', foreign)

  const removed = runInstaller({ repo }, ['--dsh-home', home, '--profile', 'p-roundtrip', '--uninstall'])
  ok('卸载退出码 0 且 RESULT=ok', removed.status === 0 && removed.stdout.includes('RESULT=ok'),
    'exit=' + removed.status + ' out=' + tail(removed.stdout))
  /* 往返的判据是**语义**一致，不是字节一致。
   *
   * 安装器写文件走的是 JSON.stringify(next, null, 2)，所以它会把紧凑格式的 package.json
   * 重排成 2 空格缩进 —— 键与顺序都不变，只有空白变。fixtureText() 恰好本身就是 2 空格格式，
   * 所以过去断字节也能过，把这件事遮住了：拿一份单行 JSON 的 profile 一跑就会差几个字节。
   *
   * 那样断言是**不准确的**（它描述了一个只对特定输入成立的结论），所以改成两层：
   *   a) 语义必须完全一致（这才是「干净卸载」的真正含义）
   *   b) 键顺序也必须一致（重排缩进可以，但不能把键的先后搞乱）
   * 并在后面单独补一条用例，把这个「会归一化格式」的行为显式写出来，不再靠 fixture 蒙混。 */
  const beforeObj = JSON.parse(before.toString('utf8'))
  const afterRaw = readFileSync(p.pkgPath, 'utf8')
  const afterObj = JSON.parse(afterRaw)
  ok('install → uninstall 往返后 package.json 语义完全一致',
    JSON.stringify(beforeObj) === JSON.stringify(afterObj),
    'before=' + JSON.stringify(beforeObj) + ' after=' + JSON.stringify(afterObj))
  ok('往返后键顺序未被打乱（缩进可归一化，键序不行）',
    Object.keys(beforeObj).join(',') === Object.keys(afterObj).join(','),
    Object.keys(beforeObj).join(',') + ' vs ' + Object.keys(afterObj).join(','))
  /* 真正该断的是「只摘掉自己，别人原样留着」——fixture 里本来就有别的插件，
   * 所以「dependencies 空了」是错的判据（第一版写成了这个，跑出来才发现）。 */
  const otherDeps = Object.keys(afterObj.dependencies || {}).filter((k) => k !== '@local/dsh-git-tree')
  const otherBundles = ((afterObj.dsh || {}).profile || {}).bundles || []
  ok('往返后只摘掉自己，别的依赖一个不少',
    !('@local/dsh-git-tree' in (afterObj.dependencies || {})) && otherDeps.length > 0,
    JSON.stringify(otherDeps))
  ok('往返后别的 bundles 条目顺序不变',
    JSON.stringify(otherBundles) === JSON.stringify(
      ((beforeObj.dsh || {}).profile || {}).bundles || []
    ),
    JSON.stringify(otherBundles))
  ok('卸载成功同样不留新 .bak-*（往返后与开跑前同一份备份集合）',
    bakFiles(p.profileDir).join('|') === bakBefore.join('|'),
    JSON.stringify(bakFiles(p.profileDir)))
  ok('卸载后目录链接已移除',
    !existsSync(p.linkPath), p.linkPath)
})

// ── 7b. 紧凑格式的 profile：会被重排成 2 空格（显式钉住这个已知行为）───────────
/* 这条用例存在的意义：安装器改写 package.json 时走 JSON.stringify(..., null, 2)，
 * 所以**任何非 2 空格缩进的 profile 都会被重排**。fixtureText() 恰好本来就是 2 空格，
 * 过去只测它，等于让「字节一致」这个结论只对一种输入成立却当成通用结论。
 *
 * 这里用一份单行 JSON 把行为钉住：语义必须保住、缩进会被归一化。
 * 哪天有人想改成「保留原格式」，这条会红 —— 那是好事，说明行为变了得有意识地改。 */
sandboxCase(({ repo, home }) => {
  const compact = '{"name":"p-compact","dependencies":{"keep":"1.0.0"},"dsh":{"profile":{"bundles":["keep"]}}}'
  const p = makeProfile(home, 'p-compact', compact)
  const installed = runInstaller({ repo }, ['--dsh-home', home, '--profile', 'p-compact'])
  ok('紧凑格式的 profile 也能装上', installed.status === 0, 'exit=' + installed.status)
  const afterInstall = readFileSync(p.pkgPath, 'utf8')
  ok('安装后语义完整（原有依赖与 bundles 都在）',
    (() => {
      const o = JSON.parse(afterInstall)
      return o.dependencies.keep === '1.0.0'
        && JSON.stringify((o.dsh || {}).profile.bundles) === JSON.stringify(['keep', '@local/dsh-git-tree'])
    })(),
    afterInstall.replace(/\n/g, ' ').slice(0, 160))
  ok('非 2 空格格式会被归一化（已知行为，不是 bug，但必须被记录）',
    afterInstall.includes('\n  "name"'),
    afterInstall.slice(0, 40).replace(/\n/g, '\\n'))
})

// ── 8. 没装过就卸载：跳过，不报错 ───────────────────────────────────────────
sandboxCase(({ repo, home }) => {
  const p = makeProfile(home, 'p-clean', fixtureText())
  const before = readFileSync(p.pkgPath)
  const r = runInstaller({ repo }, ['--dsh-home', home, '--profile', 'p-clean', '--uninstall'])
  ok('没有安装痕迹时卸载 RESULT=ok 并打印跳过',
    r.status === 0 && r.stdout.includes('RESULT=ok') && r.stdout.includes('[skip]'),
    'exit=' + r.status + ' out=' + tail(r.stdout))
  ok('没痕迹的卸载一个字节都不写',
    readFileSync(p.pkgPath).equals(before) && bakFiles(p.profileDir).length === 0,
    JSON.stringify(bakFiles(p.profileDir)))
})

// ── 9. --dry-run 一个字节都不写 ─────────────────────────────────────────────
sandboxCase(({ repo, home }) => {
  const p = makeProfile(home, 'p-dry', fixtureText())
  const before = snapshotTree(p.profileDir)
  const r = runInstaller({ repo }, ['--dsh-home', home, '--profile', 'p-dry', '--dry-run'])
  const after = snapshotTree(p.profileDir)
  ok('--dry-run 打印计划并 RESULT=ok',
    r.status === 0 && r.stdout.includes('[plan]') && r.stdout.includes('RESULT=ok'),
    'exit=' + r.status + ' out=' + tail(r.stdout))
  ok('--dry-run 前后 profile 目录树完全一致（没写文件、没建链接、没留备份）',
    before.join('|') === after.join('|'),
    'before=' + JSON.stringify(before) + ' after=' + JSON.stringify(after))
})

// ── 10. 安装失败：还原 package.json，并且**保留**本次备份作证据 ──────────────
/* 制造一个「备份已经写下、之后才失败」的场景：@local 被占成一个普通文件，
 * mkdirSync 必然 ENOTDIR。这条路径以前没人测过，失败回滚却正是备份存在的理由。 */
sandboxCase(({ repo, home }) => {
  const p = makeProfile(home, 'p-fail', fixtureText())
  const before = readFileSync(p.pkgPath)
  mkdirSync(join(p.profileDir, 'node_modules'), { recursive: true })
  writeFileSync(join(p.profileDir, 'node_modules', '@local'), '', 'utf8')

  const r = runInstaller({ repo }, ['--dsh-home', home, '--profile', 'p-fail'])
  ok('安装失败时打印 RESULT=failed 且退出码非 0',
    r.status !== 0 && r.stdout.includes('RESULT=failed'),
    'exit=' + r.status + ' out=' + tail(r.stdout))
  ok('失败回滚后 package.json 与安装前字节完全一致',
    readFileSync(p.pkgPath).equals(before), p.pkgPath)

  const kept = bakFiles(p.profileDir)
  ok('失败时保留本次备份（1 个，不是 0 个）', kept.length === 1, JSON.stringify(kept))
  const shown = /备份保留作证据：(\S+)/.exec(r.stdout)
  ok('输出里报出了保留的备份路径，且该文件真的存在',
    shown !== null && existsSync(shown[1].trim()),
    shown ? shown[1].trim() : '输出里没有备份路径')
})

// ── 11. 链接位置是非链接的真实目录：拒绝覆盖，且不产生备份 ──────────────────
sandboxCase(({ repo, home }) => {
  const p = makeProfile(home, 'p-real', fixtureText())
  mkdirSync(p.linkPath, { recursive: true })
  writeFileSync(join(p.linkPath, 'keep.txt'), 'do not delete\n', 'utf8')
  const r = runInstaller({ repo }, ['--dsh-home', home, '--profile', 'p-real'])
  ok('已有同名真实目录时拒绝覆盖并说明原因',
    r.status !== 0 && r.stdout.includes('不是目录链接'),
    'exit=' + r.status + ' out=' + tail(r.stdout))
  ok('拒绝发生在备份之前：一个 .bak-* 都没产生，真实目录内容也没被动',
    bakFiles(p.profileDir).length === 0
      && readFileSync(join(p.linkPath, 'keep.txt'), 'utf8') === 'do not delete\n',
    JSON.stringify(bakFiles(p.profileDir)))
})

// ── 12-14. index.js 写坏：装完能加载校验必须拦下来，并回滚干净 ────────────────
/* v1.14.0 修好了「装不上」，没修「装上了却用不了」：REQUIRED_LINK_FILES 只做 existsSync，
 * 存在 ≠ 能加载。把副本的 index.js 末尾写坏，安装器必须在回读校验之后用 node --check
 * 发现它，RESULT=failed 并复用既有回滚（备份还原 + 移除本次链接）。
 * 否则用户看到的是 RESULT=ok，重启 DSH 后插件整个不加载，面板一片空白。 */
sandboxCase(({ repo, home }) => {
  const p = makeProfile(home, 'p-broken-host', fixtureText())
  const beforeRaw = readFileSync(p.pkgPath, 'utf8')
  const broken = corrupt(repo, 'index.js')
  // 先证明副本真的坏了（否则这条用例可能因为「没真写坏」而假绿）
  const chk = spawnSync(process.execPath, ['--check', broken], { encoding: 'utf8', windowsHide: true })
  ok('前置：副本里的 index.js 确实有语法错误（node --check 失败）',
    chk.status !== 0, 'check exit=' + chk.status)

  const r = runInstaller({ repo }, ['--dsh-home', home, '--profile', 'p-broken-host'])
  const failLine = r.stdout.split(/\r?\n/).filter((l) => l.includes('安装失败')).join(' | ')
  ok('index.js 语法错误时安装 RESULT=failed（不再报假成功）',
    r.status !== 0 && r.stdout.includes('RESULT=failed') && !r.stdout.includes('RESULT=ok'),
    'exit=' + r.status + ' out=' + tail(r.stdout))
  ok('失败信息提到 index.js 与语法错误（可直接定位到 Host 半边）',
    /index\.js/.test(r.stdout) && /语法错误|SyntaxError/.test(r.stdout),
    failLine.slice(0, 200))
  const afterRaw = readFileSync(p.pkgPath, 'utf8')
  ok('回滚干净：package.json 与安装前语义一致、目录链接已被移除',
    JSON.stringify(JSON.parse(beforeRaw)) === JSON.stringify(JSON.parse(afterRaw))
      && !existsSync(p.linkPath),
    'pkg同=' + (JSON.stringify(JSON.parse(beforeRaw)) === JSON.stringify(JSON.parse(afterRaw)))
      + ' link存在=' + existsSync(p.linkPath))
})

// ── 15-16. index.js 正常：不能被新校验误拦，且成功输出要能自查 ────────────────
sandboxCase(({ repo, home }) => {
  const p = makeProfile(home, 'p-check-ok', fixtureText())
  const r = runInstaller({ repo }, ['--dsh-home', home, '--profile', 'p-check-ok'])
  ok('index.js 正常时安装仍然 RESULT=ok（新校验不误拦）',
    r.status === 0 && r.stdout.includes('RESULT=ok') && !r.stdout.includes('RESULT=failed'),
    'exit=' + r.status + ' out=' + tail(r.stdout))
  ok('成功输出带可自查的验证提示（/git-tree/health，且不写死端口）',
    r.stdout.includes('/git-tree/health') && /验证/.test(r.stdout)
      && !/localhost|127\.0\.0\.1/i.test(r.stdout),
    r.stdout.split(/\r?\n/).filter((l) => l.includes('/git-tree/health')).join(' | '))
})

// ── 17. client.js 写坏：故意不拦（边界：只检查 Host 半边）────────────────────
/* client.js 是浏览器半边，DSH 重启时不会被 Host 加载，坏了由页面加载时才报错；
 * 它没有「--check 之外」的意义（浏览器边界的语法它自己也未必守得住），
 * 所以这条断言钉住「只查 index.js」这个契约边界 —— 哪天有人顺手把 client.js 也加进校验，
 * 这里会红，需要先改契约再改测试。 */
sandboxCase(({ repo, home }) => {
  const p = makeProfile(home, 'p-broken-client', fixtureText())
  corrupt(repo, 'client.js')
  const r = runInstaller({ repo }, ['--dsh-home', home, '--profile', 'p-broken-client'])
  ok('client.js 写坏时安装仍 RESULT=ok（只检查 Host 半边，故意不拦浏览器半边）',
    r.status === 0 && r.stdout.includes('RESULT=ok'),
    'exit=' + r.status + ' out=' + tail(r.stdout))
  ok('client.js 写坏也不影响安装结果（链接与依赖照常写好）',
    existsSync(join(p.linkPath, 'client.js'))
      && String(JSON.parse(readFileSync(p.pkgPath, 'utf8')).dependencies[PLUGIN_NAME]).startsWith('link:'),
    p.linkPath)
})

// ── 收尾哨兵：整轮没碰真 profile ─────────────────────────────────────────────
if (realExistsBefore) {
  ok('整轮测试没改真实 ~/.dsh desktop profile 的 package.json',
    existsSync(REAL_PKG) && readFileSync(REAL_PKG).equals(realBytesBefore), REAL_PKG)
}

console.log('')
if (failures) {
  console.log(failures + ' 条断言失败')
  process.exit(1)
}
console.log('全部通过')
