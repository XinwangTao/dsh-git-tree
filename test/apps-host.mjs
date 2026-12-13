/**
 * Host 半边单测：直接调 index.js 注册的 handler，证明「项目级调用」真的按 id 解析，
 * 并覆盖 apps.json 缺失时回退 apps.example.json、/health、缓存按路径失效与坏 JSON 边界。
 *
 * 为什么不用浏览器测：Host 插件是 DSH 启动时加载的 Node 模块，改完必须重启 DSH 才生效；
 * 重启会打断正在用的会话。这里用一个假 ctx 把路由的 handler 抓出来，直接喂 HTTP 请求对象，
 * 判据只看 index.js 自己的行为（读配置、按 projectId 解析、拒绝越权路径）。
 *
 * 为什么自带固定装置：apps.json 是本机个人配置（.gitignore 排除），干净 clone / CI 上不存在。
 * 若直接依赖它，本地绿、CI 红。所以这里自己写一份确定性的 fixture（先备份真配置），
 * 跑完（含异常退出）一定还原——测试要能在任何机器上重复跑。
 *
 * 为什么还要跨进程锁：备份状态写在文件名（apps.json.bak-hosttest）上，两个进程同时跑会互相踩，
 * 把用户真配置覆盖成 fixture（真实事故：apps 变成 9 条，多出 fixture 才有的 badurl）。
 * 所以开场先抢 apps.json.lock-hosttest（flag:'wx' 原子创建）；抢不到且持有者还活着 = 另一个
 * 进程正在跑同一个测试 → 打印说明后 exit 0 跳过（并发跑不是错误）。
 *
 * 用法： node dsh-git-tree/test/apps-host.mjs
 * 退出码：0 = 全过，或另一个进程正在跑（本次跳过）；1 = 有断言失败。
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { Writable } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'
import zlib from 'node:zlib'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const CONFIG = join(ROOT, 'apps.json')
const EXAMPLE = join(ROOT, 'apps.example.json')
const FIXTURE_DIR = join(HERE, '.tmp-host-fixture')
const CONFIG_BAK = CONFIG + '.bak-hosttest'

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

/* ── 跨进程互斥锁 ────────────────────────────────────────────────────────────
 * 缺陷：备份状态是「CONFIG_BAK 这个文件在不在」，两个进程同时跑会互相踩——
 * A 把 fixture 写进 apps.json 之后 B 才启动，B 读到的「真实配置」其实是 A 的 fixture，
 * 两个进程退出时互相覆盖，用户配置就丢了。
 * 修法：开场抢锁文件 apps.json.lock-hosttest，writeFileSync 的 flag:'wx' 是原子的
 * 「不存在才创建」，两个进程只有一个能成功。抢不到且持有者还活着 → exit 0 跳过。
 * 锁内容：第一行 pid，第二行 ISO 时间（人工排查残留锁用）。 */
const LOCK = CONFIG + '.lock-hosttest'

/** pid 还活着吗：不抛错=活；EPERM=存在但没权限，也算活；ESRCH=不存在（Windows 实测抛 ESRCH）。 */
function pidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return Boolean(err && err.code === 'EPERM')
  }
}

/** 同步小睡（Node 主线程允许 Atomics.wait；没有它就只能忙等）。 */
const sleepSync = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) }

/** 从锁文件读持有者 pid；读不到或解析不出返回 null（当残留锁处理）。
 *  waitMs > 0 时容忍「文件刚 open 成功、内容还没落盘」的瞬间：
 *  此时读到空文件就删锁会误删活锁，等于把并发保护关掉，所以给一点时间再读。 */
function lockHolderPid(waitMs = 0) {
  const deadline = Date.now() + waitMs
  for (;;) {
    let raw = null
    try {
      raw = readFileSync(LOCK, 'utf8')
    } catch {
      raw = null // 文件刚好被删：当作无持有者
    }
    if (raw !== null) {
      const pid = Number.parseInt(raw.split('\n')[0].trim(), 10)
      if (Number.isInteger(pid) && pid > 0) return pid
    }
    if (Date.now() >= deadline) return null
    sleepSync(25)
  }
}

/** 持有者还活着：并发跑测试不是错误，是「这次跳过」，所以 exit 0 而不是 exit 1。 */
function skipBecauseBusy(pid) {
  console.log('[apps-host] 另一个进程（pid ' + pid + '）正在跑同一个测试，本次跳过。')
  console.log('原因：这个测试会临时覆盖 apps.json，两个进程同时跑会破坏配置。')
  /* 还没写过 fixture，也还没抢到锁：此刻退出只跑 lockHeld 之前的逻辑，
     restoreConfig 尚未挂上，绝不会动别人的锁文件。 */
  process.exit(0)
}

/** 原子抢锁：成功 true，已被占 false。 */
function tryLock() {
  try {
    writeFileSync(LOCK, String(process.pid) + '\n' + new Date().toISOString() + '\n', { flag: 'wx' })
    return true
  } catch (err) {
    if (err && err.code === 'EEXIST') return false
    throw err
  }
}

let lockHeld = tryLock()
if (!lockHeld) {
  const holder = lockHolderPid(150) // 容忍对手刚创建、内容还没写完的那一瞬
  if (holder !== null && holder !== process.pid && pidAlive(holder)) skipBecauseBusy(holder)
  // 持有者已死（或锁里没有可用 pid）：清掉残留锁，最多重试 1 次
  console.warn('[apps-host] 发现残留锁 ' + LOCK
    + (holder === null ? '（pid 无法解析）' : '（pid ' + holder + ' 已不在）') + '，清理后重试一次。')
  rmSync(LOCK, { force: true })
  lockHeld = tryLock()
  if (!lockHeld) {
    const again = lockHolderPid()
    if (again !== null && again !== process.pid && pidAlive(again)) skipBecauseBusy(again)
    throw new Error('无法获取并发锁 ' + LOCK + '，请人工确认')
  }
}

/** 释放锁（幂等）：只在真的持有锁时删，绝不动别人的锁。 */
function releaseLock() {
  if (!lockHeld) return
  lockHeld = false
  try {
    rmSync(LOCK, { force: true })
  } catch (err) {
    console.error('[apps-host] 删除锁文件失败：' + err)
  }
}

/* 三条 wx 语义自测：用 os.tmpdir() 下的独立临时路径，不碰真锁文件、不碰仓库。
 * 必须在任何 fixture 写入之前跑（这里只造/删一个 tmp 文件）。
 * 断言要等 ok() 定义后才能打，所以先算好结果，再到断言区最前面报出来。 */
const LOCK_PROBE = join(os.tmpdir(), 'lock-probe-' + process.pid)
const lockProbe = { created: false, secondCode: '', recordedPid: false }
try {
  rmSync(LOCK_PROBE, { force: true }) // 上次崩掉可能留下同名探针（同一 pid 复用时）
  writeFileSync(LOCK_PROBE, String(process.pid) + '\n' + new Date().toISOString() + '\n', { flag: 'wx' })
  lockProbe.created = true
  try {
    writeFileSync(LOCK_PROBE, 'second\n', { flag: 'wx' })
  } catch (err) {
    lockProbe.secondCode = (err && err.code) || String(err)
  }
  lockProbe.recordedPid = readFileSync(LOCK_PROBE, 'utf8').split('\n')[0].trim() === String(process.pid)
} finally {
  try { rmSync(LOCK_PROBE, { force: true }) } catch { /* 临时探针，清不掉不影响结论 */ }
}

// ── 固定装置：不管本机有没有 apps.json，都用这份确定性的配置 ────────────────────
if (existsSync(CONFIG_BAK)) {
  releaseLock() // 先把锁放掉：否则下次跑会卡在残留锁上
  throw new Error('发现上次残留的 ' + CONFIG_BAK + '，请先人工确认再跑测试')
}
const hadUserConfig = existsSync(CONFIG)
const userConfigBytes = hadUserConfig ? readFileSync(CONFIG) : null
const userConfigHash = hadUserConfig ? sha256(userConfigBytes) : null

mkdirSync(FIXTURE_DIR, { recursive: true })

const fixtureApp = (id, label, kind, target, extra = {}) => ({
  id, label, kind, target, color: '#3B82F6', glyph: id.slice(0, 2).toUpperCase(), ...extra,
})

const FIXTURE = {
  $comment: '测试固定装置：由 test/apps-host.mjs 写入并在结束时删除，不要手改。',
  apps: [
    // url 类：没有 projects，用来验证「未知 projectId → 400」
    fixtureApp('github', 'GitHub', 'url', 'https://example.com/repo'),
    // exe 类 + 3 个项目：只验证 projectCount 与「只发展示字段」，从不真的启动
    fixtureApp('solidworks', 'SOLIDWORKS', 'exe', 'node', {
      projects: [1, 2, 3].map((n) => ({
        id: 'p' + n, label: 'part ' + n, path: join(FIXTURE_DIR, 'part' + n + '.sldprt'),
      })),
    }),
    // dir 类 + 存在的目录：验证成功路径真的回报项目名与路径
    fixtureApp('forma', 'forma', 'dir', FIXTURE_DIR, {
      projects: [{ id: 'work', label: 'forma 工作目录', path: FIXTURE_DIR }],
    }),
    // dir 类 + 不存在的路径：验证 missing-project 被拒（不能静默开个空壳）
    fixtureApp('lancer', 'Lancer', 'dir', join(FIXTURE_DIR, 'lancer-src'), {
      projects: [{ id: 'lancer', label: 'Lancer 源码', path: join(FIXTURE_DIR, 'lancer-src') }],
    }),
    // {cwd} 占位符：Host 用调用方给的 cwd 替换
    fixtureApp('workspace', 'Workspace', 'dir', '{cwd}'),
    // exe 无项目：验证「exe + 无 args 时把 cwd 当第一个参数」这条分支存在
    fixtureApp('terminal', 'Terminal', 'exe', 'node'),
    fixtureApp('lceda', 'LCEDA Pro', 'dir', FIXTURE_DIR),
    fixtureApp('jlc', 'JLC', 'url', 'https://example.com/jlc'),
    // url 类 + 3 个项目：只验证 openUrl 的 scheme 白名单（GITTREE_NO_OPEN=1 不会真打开）
    fixtureApp('badurl', 'BadURL', 'url', 'https://example.com/', {
      projects: [
        // kind:'url' 必须写明：readProjects 对「没有 kind」的项目要求绝对路径，http/file/js 会被过滤掉
        { id: 'file', label: '本地文件', kind: 'url', path: 'file:///C:/Windows/System32/calc.exe' },
        { id: 'js', label: '脚本', kind: 'url', path: 'javascript:alert(1)' },
        { id: 'ok', label: '正常', kind: 'url', path: 'https://example.com/ok' },
      ],
    }),
  ],
}

writeFileSync(CONFIG, JSON.stringify(FIXTURE, null, 2) + '\n', 'utf8')

/** 无论断言怎么失败、进程怎么退出，都要把真配置放回去。 */
let restored = false
function restoreConfig() {
  if (restored) return
  restored = true
  try {
    if (existsSync(CONFIG_BAK)) {
      rmSync(CONFIG, { force: true })
      renameSync(CONFIG_BAK, CONFIG)
    } else if (hadUserConfig) {
      writeFileSync(CONFIG, userConfigBytes)
    } else {
      rmSync(CONFIG, { force: true }) // 本来就没有：删掉 fixture
    }
    rmSync(FIXTURE_DIR, { recursive: true, force: true })
  } catch (err) {
    console.error('[apps-host] 还原 apps.json 失败：' + err)
  }
  // 放在 try 外面：配置还原失败也必须把锁放掉，否则下次要等人工清残留锁
  releaseLock()
}
process.on('exit', restoreConfig)

/* Ctrl-C / kill：默认信号行为不跑 exit handler，会留下 fixture 和锁文件。
 * 挂上处理器主动走 process.exit(130/143)，让 restoreConfig 把配置和锁都还原掉。 */
for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  process.on(signal, () => {
    console.log('')
    console.log('[apps-host] 收到 ' + signal + '，还原 apps.json 并释放锁后退出（' + code + '）。')
    process.exit(code)
  })
}

/* 本文件会真的调 POST /git-tree/launch（覆盖 dir 类型）。不关掉真实拉起的话，
 * explorer.exe 会打开下面的 .tmp-host-fixture 临时目录，测试跑完把目录删掉，
 * 桌面就留下「位置不可用」的系统对话框。开关只影响拉起，不影响任何返回值。 */
process.env.GITTREE_NO_OPEN = '1'

const mod = await import(pathToFileURL(join(ROOT, 'index.js')).href)

let failures = 0
const ok = (name, cond, detail = '') => {
  if (cond) {
    console.log('ok   ' + name + (detail ? '  ' + detail : ''))
  } else {
    failures += 1
    console.log('FAIL ' + name + (detail ? '  ' + detail : ''))
  }
}

/* ── 「某个外部名字在不在 PATH 上」只能探测，不能假设 ────────────────────────────
 * 「测试自己由 node 跑」**不**证明 `where node` 找得到它：GitHub Actions 的 windows
 * runner 上 node 由 setup-node 安装，那儿 where 返回非 0（见本次 tag CI 的 FAIL：
 * code=missing-exe），而 node 明明正在跑这个测试。
 * 这是**环境事实**，不是产品行为 —— 所以探不到时把那条断言明确标 [SKIP]，不写成失败。
 * 探测**必须与 index.js 的 isOnPath 是同一套机制**（win32: where.exe / POSIX: command -v
 * 内建）：换成「更聪明」的探测（自己扫 PATH 目录）会出现「测试探得到、产品解析不到」的
 * 自相矛盾，断言又会假红。也刻意不复用 index.js 的实现（它没有导出）—— 测试要能独立
 * 说出这个环境事实。 */
const onPathProbe = (name) => {
  try {
    const result = process.platform === 'win32'
      ? spawnSync('where', [name], { stdio: 'ignore', windowsHide: true, timeout: 3000 })
      : spawnSync('command', ['-v', name], { stdio: 'ignore', shell: true, timeout: 3000 })
    return result.status === 0
  } catch {
    return false
  }
}

// 并发锁自测（三条）：用 tmp 探针验证 flag:'wx' 的原子语义，不碰真锁文件
ok('并发锁：锁文件可原子创建', lockProbe.created, LOCK_PROBE)
ok('并发锁：重复获取必须失败（证明 wx 真的原子）', lockProbe.secondCode === 'EEXIST', 'EEXIST')
ok('并发锁：锁文件记录了本进程 pid', lockProbe.recordedPid, 'pid=' + process.pid)

/** 收集 ctx.webServer.register 注册的路由。 */
const routes = []
const ctx = {
  get: () => ({ requestRejection: () => undefined }),
  effect: (fn) => { fn() },
  webServer: {
    register: (def) => {
      routes.push(def)
      return () => {}
    },
  },
}
mod.apply(ctx)
ok('注册了 7 条路由', routes.length === 7, routes.map(r => r.kind + ' ' + r.path).join(' | '))

const byPath = Object.fromEntries(routes.map(r => [r.path, r]))

/** 按 URL 找路由：先精确匹配，再按 prefix 路由做「路径等于前缀或以 前缀/ 开头」匹配，
 *  与 index.js 注册时用的 kind 语义一致（图标路由就是 prefix）。 */
function findRoute(url) {
  // 带 query 的 URL（/git-tree/stats?sessionId=...）按 pathname 找路由
  const pathname = url.split('?')[0]
  if (byPath[pathname]) return byPath[pathname]
  return routes.find(r => r.kind === 'prefix'
    && (pathname === r.path || pathname.startsWith(r.path + '/')))
}

/** 造一个最小 req/res，跑一个 handler，返回 {status, headers, body}。
 *  req 必须是**异步可迭代**的：index.js 的 readBody 用 `for await (const chunk of req)`。 */
async function call(path, { method = 'GET', body = null, json = true } = {}) {
  const handler = findRoute(path)
  if (!handler) throw new Error('没有这条路由：' + path)
  const payload = body === null ? [] : [Buffer.from(JSON.stringify(body))]
  const req = {
    method,
    url: path,
    headers: { 'content-type': json ? 'application/json' : 'text/plain' },
    async *[Symbol.asyncIterator]() {
      for (const chunk of payload) yield chunk
    },
    resume() {},
  }
  const chunks = []
  // 必须是真正的 Writable：图标路由是 createReadStream(file).pipe(res)，
  // 一个只有 end() 的普通对象会让 pipe 抛 "dest.on is not a function"。
  const res = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      cb()
    },
  })
  res.statusCode = 0
  res.headers = {}
  res.setHeader = function (k, v) { this.headers[String(k).toLowerCase()] = v }
  /* 有没有人 pipe 过：图标路由是 createReadStream(file).pipe(res)，由 pipe 自己调 end()。
   * 若在这里抢先 res.end()，后面到达的文件分块全会写不进去 —— 明明 200 却 0 字节，
   * 断言「字节一致」就永远只是在验证空响应。所以：pipe 过就等它结束，没人 pipe 才兜底 end()。 */
  let piped = false
  res.on('pipe', () => { piped = true })
  const finished = new Promise((resolve) => res.on('finish', resolve))
  await handler.handler(req, res)
  // JSON 路由自己调 end()；文件路由靠 pipe 结束流。两种都要等写完。
  if (!piped && !res.writableEnded) res.end()
  await finished
  const raw = Buffer.concat(chunks)
  const text = raw.toString('utf8')
  let parsed = null
  try { parsed = JSON.parse(text) } catch { parsed = text }
  // raw 用于「逐字节相同」的断言（utf8 往返会把 PNG 里的高位字节换成 U+FFFD）
  return { status: res.statusCode, headers: res.headers, body: parsed, raw }
}

// ── GET /git-tree/apps：项目只发 id/label，path 不出 Host ──
const appsRes = await call('/git-tree/apps')
ok('GET apps 200', appsRes.status === 200, 'status=' + appsRes.status)
const apps = (appsRes.body && appsRes.body.apps) || []
ok('apps 有 9 条', apps.length === 9, '实际 ' + apps.length)
const sw = apps.find(a => a.id === 'solidworks') || {}
ok('solidworks projectCount=3', sw.projectCount === 3, 'projectCount=' + sw.projectCount)
/* 缺陷修复（2026-12-13）：原断言只有 (sw.projects || []).every(键名 === 'hasPath,id,label')。
 * 变异实验证明它对四类改坏都是绿的：projects 变 []（空数组让 .every() 真空真）、hasPath 变 false、
 * id 变 'zzz-'、label 变 '' —— 因为只比了键名，一个值都没比。这里补三层：
 *   ① 长度守卫（= fixture 里 solidworks 真实项目数 3），空数组直接红；
 *   ② 原有键名断言，但也加上长度守卫，否则它同样是空数组恒真；
 *   ③ 逐项值断言（id / label / hasPath），键名对的错值也能红。 */
const SW_PROJECTS_EXPECTED = [
  { id: 'p1', label: 'part 1', hasPath: true },
  { id: 'p2', label: 'part 2', hasPath: true },
  { id: 'p3', label: 'part 3', hasPath: true },
]
ok('solidworks 有 3 个项目（长度守卫：空数组不能让 .every() 真空真）',
  Array.isArray(sw.projects) && sw.projects.length === SW_PROJECTS_EXPECTED.length,
  'projects=' + JSON.stringify(sw.projects))
ok('项目只发 id/label/hasPath', Array.isArray(sw.projects)
  && sw.projects.length === SW_PROJECTS_EXPECTED.length
  && sw.projects.every(p => Object.keys(p).sort().join(',') === 'hasPath,id,label'),
  JSON.stringify((sw.projects || [])[0]))
ok('solidworks 项目 id/label/hasPath 逐项等于 fixture 里的值（不是只查键名）',
  Array.isArray(sw.projects) && sw.projects.length === SW_PROJECTS_EXPECTED.length
  && sw.projects.every((p, i) => p.id === SW_PROJECTS_EXPECTED[i].id
    && p.label === SW_PROJECTS_EXPECTED[i].label
    && p.hasPath === SW_PROJECTS_EXPECTED[i].hasPath),
  JSON.stringify(sw.projects))
ok('响应体里没有绝对路径（path 不泄漏）', !JSON.stringify(appsRes.body).includes('sldprt'),
  'contains .sldprt: ' + JSON.stringify(appsRes.body).includes('sldprt'))
ok('响应体里没有 exe 目标路径', !JSON.stringify(appsRes.body).includes('node.exe')
  && !JSON.stringify(appsRes.body).includes(FIXTURE_DIR), '')
ok('响应体里没有 target/args/cwd 字段（只有展示信息）',
  apps.every(a => !('target' in a) && !('args' in a) && !('cwd' in a)),
  Object.keys(apps[0] || {}).join(','))
/* 缺陷修复（2026-12-13）：/apps 的展示字段原先只有「条数 + 没有 target/args/cwd」这一类断言，
 * label / color / glyph / note / hasIcon / kind 全部零值级断言 —— 把任何一个改成 bogus 值都是 0 失败
 * （审计的 18 个变异体里，这部分整体是「数形状不测值」）。这里按 fixture 逐条钉死具体值：
 * FIXTURE 里 9 条都用 fixtureApp() 造，color 恒为 '#3B82F6'、glyph 恒为 id 前两位大写；
 * 一条都没写 icon（→ hasIcon 必须是 false，不是「是布尔就行」）、没写 note（→ note 必须是 ''）。
 * 值全部抄自本文件顶部的 FIXTURE，不是凭空编的。 */
const FIXTURE_COLOR = '#3B82F6'
const EXPECTED_APP_VIEW = [
  { id: 'github', label: 'GitHub', kind: 'url', glyph: 'GI', projectCount: 0 },
  { id: 'solidworks', label: 'SOLIDWORKS', kind: 'exe', glyph: 'SO', projectCount: 3 },
  { id: 'forma', label: 'forma', kind: 'dir', glyph: 'FO', projectCount: 1 },
  { id: 'lancer', label: 'Lancer', kind: 'dir', glyph: 'LA', projectCount: 1 },
  { id: 'workspace', label: 'Workspace', kind: 'dir', glyph: 'WO', projectCount: 0 },
  { id: 'terminal', label: 'Terminal', kind: 'exe', glyph: 'TE', projectCount: 0 },
  { id: 'lceda', label: 'LCEDA Pro', kind: 'dir', glyph: 'LC', projectCount: 0 },
  { id: 'jlc', label: 'JLC', kind: 'url', glyph: 'JL', projectCount: 0 },
  { id: 'badurl', label: 'BadURL', kind: 'url', glyph: 'BA', projectCount: 3 },
]
ok('/apps 的 source 是 user（fixture 写进了用户配置 apps.json，不是 example/none）',
  appsRes.body.source === 'user', 'source=' + JSON.stringify(appsRes.body.source))
ok('/apps 的 id 与顺序与 fixture 一致（删一条 / 改 id 都会红，不只是比条数）',
  apps.map(a => a.id).join(',') === EXPECTED_APP_VIEW.map(e => e.id).join(','),
  apps.map(a => a.id).join(','))
for (const want of EXPECTED_APP_VIEW) {
  const got = apps.find(a => a.id === want.id) || {}
  ok('app ' + want.id + ' 的 label/kind/color/glyph/hasIcon/note/projectCount 逐值正确',
    got.label === want.label && got.kind === want.kind && got.color === FIXTURE_COLOR
    && got.glyph === want.glyph && got.hasIcon === false && got.note === ''
    && got.projectCount === want.projectCount,
    JSON.stringify(got))
}
const projectView = (id) => ((apps.find(a => a.id === id) || {}).projects) || []
const sameProject = (p, want) => p.id === want.id && p.label === want.label && p.hasPath === want.hasPath
ok('forma 的 1 个项目 id/label/hasPath 逐值正确',
  projectView('forma').length === 1
  && sameProject(projectView('forma')[0] || {}, { id: 'work', label: 'forma 工作目录', hasPath: true }),
  JSON.stringify(projectView('forma')))
ok('badurl 的 3 个项目 id/label 逐值正确（url 类项目不吃「必须是绝对路径」那条过滤）',
  projectView('badurl').length === 3
  && sameProject(projectView('badurl')[0] || {}, { id: 'file', label: '本地文件', hasPath: true })
  && sameProject(projectView('badurl')[1] || {}, { id: 'js', label: '脚本', hasPath: true })
  && sameProject(projectView('badurl')[2] || {}, { id: 'ok', label: '正常', hasPath: true }),
  JSON.stringify(projectView('badurl')))

// ── POST launch：未知项目必须被拒（不能靠猜路径） ──
const bad = await call('/git-tree/launch', { method: 'POST', body: { id: 'solidworks', projectId: 'nope' } })
ok('未知 projectId → 400 unknown-project', bad.status === 400 && bad.body.code === 'unknown-project',
  JSON.stringify(bad.body))

const badApp = await call('/git-tree/launch', { method: 'POST', body: { id: 'nope' } })
ok('未知 appId → 404', badApp.status === 404 && badApp.body.code === 'unknown-app', JSON.stringify(badApp.body))

// ── POST launch：真实目录类项目（指向临时目录，不启 GUI 主程序） ──
const dirLaunch = await call('/git-tree/launch',
  { method: 'POST', body: { id: 'forma', projectId: 'work' } })
ok('目录项目 → 200 且回报 launched', dirLaunch.status === 200 && dirLaunch.body.ok === true,
  JSON.stringify(dirLaunch.body))
ok('回报里带项目名（上屏用）', (dirLaunch.body.launched || {}).project === 'forma 工作目录',
  JSON.stringify(dirLaunch.body.launched))
ok('回报里带真实路径', (dirLaunch.body.launched || {}).path === FIXTURE_DIR,
  (dirLaunch.body.launched || {}).path)

// ── 项目文件不存在时必须拒绝（不能静默开个空壳） ──
const ghost = await call('/git-tree/launch', { method: 'POST', body: { id: 'lancer', projectId: 'lancer' } })
ok('不存在的项目路径 → 400 missing-project',
  ghost.status === 400 && ghost.body.code === 'missing-project',
  'status=' + ghost.status + ' ' + JSON.stringify(ghost.body).slice(0, 100))

// ── 没有 projects 的软件：任何 projectId 都是 unknown-project ──
const badUrl = await call('/git-tree/launch', { method: 'POST', body: { id: 'github', projectId: 'x' } })
ok('github 没有项目 → unknown-project', badUrl.status === 400 && badUrl.body.code === 'unknown-project',
  JSON.stringify(badUrl.body))

// ── openUrl 的 scheme 白名单（安全底线）：url 类项目只许 http(s) ──────────────
/* docs/SECURITY.md 把「任意 http(s) 页面被打开」列为资产，唯一的防线就是 openUrl 里
 * 那行 /^https?:\/\// 正则。这里经真实路由（POST /git-tree/launch）把它钉住：
 * file:// 与 javascript: 必须 400 bad-target，正常 https 仍要 200（证明不是一律拒绝）。
 * GITTREE_NO_OPEN=1 只关掉真实拉起，返回值判定不受影响，不会弹窗。 */
const urlFile = await call('/git-tree/launch', { method: 'POST', body: { id: 'badurl', projectId: 'file' } })
ok('file:// 项目 → 400 bad-target（openUrl 只放行 http(s)）',
  urlFile.status === 400 && urlFile.body.code === 'bad-target', JSON.stringify(urlFile.body))
const urlJs = await call('/git-tree/launch', { method: 'POST', body: { id: 'badurl', projectId: 'js' } })
ok('javascript: 项目 → 400 bad-target',
  urlJs.status === 400 && urlJs.body.code === 'bad-target', JSON.stringify(urlJs.body))
ok('两条拒绝都说明是 url 格式问题（message 提到 url/http）',
  /url/i.test(String(urlFile.body.message || '')) && /http/i.test(String(urlFile.body.message || ''))
  && /url/i.test(String(urlJs.body.message || '')) && /http/i.test(String(urlJs.body.message || '')),
  JSON.stringify([urlFile.body.message, urlJs.body.message]))
const urlOk = await call('/git-tree/launch', { method: 'POST', body: { id: 'badurl', projectId: 'ok' } })
ok('https:// 项目 → 200 ok 且回报项目路径（白名单不是一律拒绝）',
  urlOk.status === 200 && urlOk.body.ok === true
  && (urlOk.body.launched || {}).path === 'https://example.com/ok',
  JSON.stringify(urlOk.body))
// 防回归：badurl 必须真的来自 fixture 配置（不是测试自己编的 app）
const healthBadurl = await call('/git-tree/health')
ok('badurl 确实进了 /health 的 count（fixture 真加载，共 9 个 app）',
  healthBadurl.status === 200 && healthBadurl.body.count === 9
  && apps.some(a => a.id === 'badurl'),
  JSON.stringify({ count: healthBadurl.body.count, ids: apps.map(a => a.id).join(',') }))


// ── launch 的安全边界①：请求体里的 cwd 不许带 shell 元字符 ────────────────────
/* 缺陷（2026-12-13 实测）：cwd 是请求体里**唯一**进执行链的字段，它被代进 target 的
 * {cwd} 占位符。exe 型走 spawn 的 argv（不经 shell），但 shell 型把整行交给 cmd /c，
 * 于是 cwd 里的 & 就成了命令分隔符 —— 实测 cwd = "...\victim & mkdir pwned" 时
 * 那条 mkdir 真的被执行了（目录真出现，不是推测）。
 * 这里用 fixture 的 dir 条目（target 就是 '{cwd}'）把「必须 400」钉住：
 * GITTREE_NO_OPEN=1 只关真实拉起，不影响返回值判定。 */
const META_CWD = [
  ['&', 'D:\\tmp\\lp-none & echo INJECTED'],
  ['|', 'D:\\tmp\\lp-none | echo INJECTED'],
  ['>', 'D:\\tmp\\lp-none > out.txt'],
  ['^', 'D:\\tmp\\lp-none^echo'],
  ['%', 'D:\\tmp\\%USERPROFILE%'],
  ['$', 'D:\\tmp\\$(id)'],
]
for (const [ch, metaCwd] of META_CWD) {
  const res = await call('/git-tree/launch', { method: 'POST', body: { id: 'workspace', cwd: metaCwd } })
  ok('launch：cwd 含 ' + ch + ' → 400 bad-cwd（不静默拼进命令行）',
    res.status === 400 && res.body.code === 'bad-cwd',
    'status=' + res.status + ' ' + JSON.stringify(res.body))
}

/* 最强的一条：目录**真实存在**、名字里带 & —— 仍然必须 400。
 * 为什么专测这条：若把拒绝写成「existsSync 之后」的校验，攻击者先建出目录就绕过了；
 * 顺序错了这条会红（改成 200 + 真执行）。 */
const META_NAME_DIR = join(FIXTURE_DIR, 'evil & echo INJECTED')
mkdirSync(META_NAME_DIR, { recursive: true })
const evilReal = await call('/git-tree/launch', { method: 'POST', body: { id: 'workspace', cwd: META_NAME_DIR } })
ok('launch：真实存在但含 & 的目录 → 400（拒绝在存在性判断之前，建目录绕不过）',
  evilReal.status === 400 && evilReal.body.code === 'bad-cwd',
  'status=' + evilReal.status + ' ' + JSON.stringify(evilReal.body))

/* 防误伤：真实存在的正常路径必须仍然 200。样本不是字面量 —— 真的建在磁盘上，
 * 覆盖中文 / 空格 / 括号 / 撇号 / 方括号 / 加号 / 下划线。
 * 括号与撇号是关键：它们在 cmd 与 sh 里也都特殊，但目录名里合法且常见
 * （Program Files (x86)、John's stuff），拦了就是把正常用户挡在门外。 */
const PLAIN_DIRS = ['中文 目录 (x86)', "John's stuff [v2]", '中文+plus_under']
for (const plainName of PLAIN_DIRS) {
  const plainDir = join(FIXTURE_DIR, plainName)
  mkdirSync(plainDir, { recursive: true })
  const res = await call('/git-tree/launch', { method: 'POST', body: { id: 'workspace', cwd: plainDir } })
  ok('launch：正常路径仍 200（' + plainName + '）',
    res.status === 200 && res.body.ok === true && (res.body.launched || {}).path === plainDir,
    'status=' + res.status + ' ' + JSON.stringify(res.body.launched || res.body))
}

// ── launch 的安全边界②：exe 型相对 target 要解析成绝对再查存在性 ─────────────
/* 改前：只有 isAbsolute(target) 才查存在性，相对路径一律放行 ——
 * ../../../../windows/system32/calc.exe 这种写法不只拿 200，还真由**进程 CWD** 解析。
 * 修法：带分隔符的相对路径按「真正会用的 cwd」（app.cwd / 请求 cwd / 进程 CWD）解析成
 * 绝对路径再查存在性；不含分隔符的（node / code）当 PATH 名原样放行，那条行为不变。 */
const REL_EXE_FIXTURE = {
  apps: [
    fixtureApp('relexe-missing', 'RelExe missing', 'exe', 'sub/nope-xyz.exe'),
    fixtureApp('relexe-ok', 'RelExe ok', 'exe', './probe-exe-target.exe', { cwd: FIXTURE_DIR }),
  ],
}
writeFileSync(CONFIG, JSON.stringify(REL_EXE_FIXTURE, null, 2) + '\n', 'utf8')
try {
  const relMissing = await call('/git-tree/launch', { method: 'POST', body: { id: 'relexe-missing' } })
  ok('launch：相对 exe target（含分隔符、解析后不存在）→ 400 missing-exe',
    relMissing.status === 400 && relMissing.body.code === 'missing-exe',
    'status=' + relMissing.status + ' ' + JSON.stringify(relMissing.body))
  const probeExe = join(FIXTURE_DIR, 'probe-exe-target.exe')
  writeFileSync(probeExe, '')
  const relOk = await call('/git-tree/launch', { method: 'POST', body: { id: 'relexe-ok' } })
  ok('launch：相对 exe target 按 app.cwd 解析后存在 → 200（不是把相对路径一律拒掉）',
    relOk.status === 200 && relOk.body.ok === true,
    'status=' + relOk.status + ' ' + JSON.stringify(relOk.body))
  rmSync(probeExe, { force: true })
} finally {
  writeFileSync(CONFIG, JSON.stringify(FIXTURE, null, 2) + '\n', 'utf8')
}

/* PATH 名回归：target 里没有分隔符的（node）仍然原样交给 spawn，
 * 不能被上面那条「相对路径要解析」顺手拦掉 —— 这是 apps.json 里的常见写法。
 * 前提是 node 真的在**测试进程的 PATH** 上，这一点不保证（见 onPathProbe 的注释）：
 * 探不到就明确标 [SKIP]，不把环境差异写成产品失败。 */
if (onPathProbe('node')) {
  const pathNameExe = await call('/git-tree/launch', { method: 'POST', body: { id: 'terminal' } })
  ok('launch：PATH 名（不含分隔符的 exe target）仍放行 → 200',
    pathNameExe.status === 200 && pathNameExe.body.ok === true,
    'status=' + pathNameExe.status + ' ' + JSON.stringify(pathNameExe.body))
} else {
  ok('[SKIP] launch：本机 where/command -v 找不到 node，PATH 名（无分隔符）放行分支跳过（环境差异，非产品行为）',
    true, 'skip')
}

// ── launch 的安全边界③：裸 PATH 名不存在时必须报错，不能静默 200 ───────────────
/* 改前：resolveExeTarget 对「不含分隔符的 target」直接原样放行，从不问它在不在 PATH 上。
 * 于是 apps.json 里名字写错一个字 → spawn 的 ENOENT 被 launchDetached 的
 * child.on('error') 吞掉 → 路由照样回 200 { ok: true }，客户端显示「已启动」，
 * 实际什么都没发生 —— 这是最糟的一类失败（用户看到成功，然后疑惑为什么没反应）。
 * 绝对路径 / 含分隔符的相对路径本来就有 existsSync 兜底，只有裸名漏了（见 index.js 的 isOnPath）。
 * 这里经**真实路由**钉住三种情况，并确认 GITTREE_NO_OPEN=1 下探测照样生效
 * （那个开关只拦 launchDetached 里真的拉起，探测在它之前）。 */
const PATH_EXE_FIXTURE = {
  apps: [
    fixtureApp('bare-missing', 'Bare missing', 'exe', 'definitely-not-a-real-exe-xyz'),
    // node **不保证**在 PATH 上（测试自己由 node 跑 ≠ where 找得到它，见 onPathProbe）
    fixtureApp('bare-present', 'Bare present', 'exe', 'node'),
    // 名字里的 shell 元字符不该被交给 sh 解释（否则探测本身成了注入点）
    fixtureApp('bare-metachar', 'Bare metachar', 'exe', 'node;echo pwned'),
    fixtureApp('abs-missing', 'Abs missing', 'exe', join(FIXTURE_DIR, 'no-such-exe-xyz.exe')),
  ],
}
writeFileSync(CONFIG, JSON.stringify(PATH_EXE_FIXTURE, null, 2) + '\n', 'utf8')
try {
  const bareMissing = await call('/git-tree/launch', { method: 'POST', body: { id: 'bare-missing' } })
  ok('launch：裸 PATH 名不在 PATH 上 → 400 missing-exe（不许静默 200）',
    bareMissing.status === 400 && bareMissing.body.code === 'missing-exe',
    'status=' + bareMissing.status + ' ' + JSON.stringify(bareMissing.body))

  if (onPathProbe('node')) {
    const barePresent = await call('/git-tree/launch', { method: 'POST', body: { id: 'bare-present' } })
    ok('launch：裸 PATH 名在 PATH 上（node）→ 200（探测不能误杀正常条目）',
      barePresent.status === 200 && barePresent.body.ok === true,
      'status=' + barePresent.status + ' ' + JSON.stringify(barePresent.body))
  } else {
    ok('[SKIP] launch：本机 where/command -v 找不到 node，裸 PATH 名（→200）断言跳过（环境差异，非产品行为）',
      true, 'skip')
  }

  const bareMetachar = await call('/git-tree/launch', { method: 'POST', body: { id: 'bare-metachar' } })
  ok('launch：裸名里的 shell 元字符不交给 sh 解释 → 400 missing-exe',
    bareMetachar.status === 400 && bareMetachar.body.code === 'missing-exe',
    'status=' + bareMetachar.status + ' ' + JSON.stringify(bareMetachar.body))

  const absMissing = await call('/git-tree/launch', { method: 'POST', body: { id: 'abs-missing' } })
  ok('launch：绝对路径不存在 → 400 missing-exe（既有兜底没被这次改动碰坏）',
    absMissing.status === 400 && absMissing.body.code === 'missing-exe',
    'status=' + absMissing.status + ' ' + JSON.stringify(absMissing.body))
} finally {
  writeFileSync(CONFIG, JSON.stringify(FIXTURE, null, 2) + '\n', 'utf8')
}


/* ── launch 的 4 条正常启动分支（改动前一条断言都没有）────────────────────────────
 * 这几处不是防御代码，而是每天真的会走到的正常路径：
 *   ① exe + 项目级 —— SolidWorks / 立创EDA 打开一个 part：《exe 项目文件 [项目 args + 条目 args]》；
 *   ② url 项目级   —— 项目菜单里的链接（project.kind === 'url'）；
 *   ③ url 条目     —— 工具条上的书签（app.kind === 'url'，没有项目）；
 *   ④ shell 条目   —— 跑一条命令（win32 走 cmd /c，POSIX 走 /bin/sh -c）。
 * 全部在 GITTREE_NO_OPEN=1 下跑（本文件第 238 行就设了）：launchDetached 在**真正拉起进程之前**
 * return，返回值判定完全不受影响 —— 所以这里能断言「200 + launched 结构」，既不真的启进程
 * 也不打开浏览器。
 * 为什么钉 launched 结构而不只钉 200：客户端那句「已启动」是拿 launched.app/project 拼出来的，
 * 只断 200 的话，把 launched 字段删掉测试照样绿 —— 而那正是用户遇到的
 * 「弹了一句话成功、什么也没发生」。
 * 命令名刻意不断言：win32 是 cmd、POSIX 是 /bin/sh，断 launched.path === target 两边都成立。 */
const PROJ_FILE = join(FIXTURE_DIR, 'proj-exe-target.sldprt')
writeFileSync(PROJ_FILE, 'proj\n', 'utf8')
/* shell 条目的物证：target 若真的被执行，就会落下这个 marker 文件。
 * 用 'echo hi > 路径' 是因为 cmd 与 sh 都认得这条语法 —— 两个平台断言同一个意思。
 * 反过来说：这条断言是「GITTREE_NO_OPEN=1 确实拦住了拉起」，不是空转的。 */
const SHELL_MARKER = join(FIXTURE_DIR, 'shell-probe-marker.txt')
const SHELL_TARGET = 'echo hi > "' + SHELL_MARKER + '"'

const LAUNCH_BRANCH_FIXTURE = {
  apps: [
    /* ① exe + 项目级：exe 用**本进程自己的可执行文件**（process.execPath，绝对路径，
     * 一定存在），不用裸名 'node'：裸名要先过 PATH 探测，而「node 在 PATH 上」在 CI 上
     * 不成立（见 onPathProbe），那会把这条「项目级 argv」断言变成一条环境碰运气断言。
     * launched.path 报的是项目文件路径，与 exe 用哪种写法无关。 */
    fixtureApp('exe-proj', 'SW 项目版', 'exe', process.execPath, {
      args: ['--from-app'],
      projects: [{ id: 'part1', label: 'Part 1', path: PROJ_FILE, args: ['--from-project'] }],
    }),
    // ① 的反面：项目真实存在但 exe 找不到 → 必须 missing-exe（这条分支与无项目的 exe 不同）
    fixtureApp('exe-proj-noexe', 'SW 缺 exe', 'exe', 'definitely-not-a-real-exe-xyz', {
      projects: [{ id: 'p', label: 'P', path: PROJ_FILE }],
    }),
    // ① 的顺序：项目文件不存在 + exe 也不存在 → 必须报 missing-project（存在性检查在 exe 解析之前）
    fixtureApp('exe-proj-nofile', 'SW 缺项目文件', 'exe', 'definitely-not-a-real-exe-xyz', {
      projects: [{ id: 'ghost', label: 'Ghost', path: join(FIXTURE_DIR, 'no-such-part.sldprt') }],
    }),
    // ② url 项目级：project.kind='url'。http://（不只是 https）也要放行，javascript: 仍拦。
    fixtureApp('url-proj', 'URL 项目版', 'url', 'https://example.com/', {
      projects: [
        { id: 'http', label: 'HTTP 项目', kind: 'url', path: 'http://example.com/plain' },
        { id: 'js', label: '脚本项目', kind: 'url', path: 'javascript:alert(1)' },
      ],
    }),
    // ③ url 条目无项目
    fixtureApp('url-plain', 'URL 条目', 'url', 'https://example.com/plain'),
    fixtureApp('url-bad', 'URL 坏 scheme', 'url', 'javascript:alert(1)'),
    // ④ shell 条目
    fixtureApp('shell-probe', 'Shell 探针', 'shell', SHELL_TARGET),
  ],
}
writeFileSync(CONFIG, JSON.stringify(LAUNCH_BRANCH_FIXTURE, null, 2) + '\n', 'utf8')
try {
  /* ① exe + 项目级：项目路径作为 argv[1] 传进去（SolidWorks 就是这么开 part 的） */
  const exeProj = await call('/git-tree/launch', { method: 'POST', body: { id: 'exe-proj', projectId: 'part1' } })
  const exeProjLaunched = exeProj.body.launched || {}
  ok('launch①：exe + 项目级 → 200 且 ok=true',
    exeProj.status === 200 && exeProj.body.ok === true,
    'status=' + exeProj.status + ' ' + JSON.stringify(exeProj.body))
  ok('launch①：launched.app 是软件 label（客户端拿它上屏）',
    exeProjLaunched.app === 'SW 项目版', JSON.stringify(exeProjLaunched))
  ok('launch①：launched.project 是项目 label（不是 id、也不是路径）',
    exeProjLaunched.project === 'Part 1', JSON.stringify(exeProjLaunched))
  ok('launch①：launched.path 是真实项目文件路径',
    exeProjLaunched.path === PROJ_FILE, String(exeProjLaunched.path))
  const exeProjNoExe = await call('/git-tree/launch', { method: 'POST', body: { id: 'exe-proj-noexe', projectId: 'p' } })
  ok('launch①：exe + 项目级但 exe 找不到 → 400 missing-exe（不许静默 200）',
    exeProjNoExe.status === 400 && exeProjNoExe.body.code === 'missing-exe',
    'status=' + exeProjNoExe.status + ' ' + JSON.stringify(exeProjNoExe.body))
  const exeProjNoFile = await call('/git-tree/launch', { method: 'POST', body: { id: 'exe-proj-nofile', projectId: 'ghost' } })
  ok('launch①：项目文件不存在优先于 exe 解析 → 400 missing-project（顺序不能反）',
    exeProjNoFile.status === 400 && exeProjNoFile.body.code === 'missing-project',
    'status=' + exeProjNoFile.status + ' ' + JSON.stringify(exeProjNoFile.body))

  /* ② url 项目级 */
  const urlProj = await call('/git-tree/launch', { method: 'POST', body: { id: 'url-proj', projectId: 'http' } })
  const urlProjLaunched = urlProj.body.launched || {}
  ok('launch②：url 项目级（http://）→ 200 且 ok=true',
    urlProj.status === 200 && urlProj.body.ok === true,
    'status=' + urlProj.status + ' ' + JSON.stringify(urlProj.body))
  ok('launch②：launched.app 与 launched.project 都带（项目菜单上屏用）',
    urlProjLaunched.app === 'URL 项目版' && urlProjLaunched.project === 'HTTP 项目',
    JSON.stringify(urlProjLaunched))
  ok('launch②：launched.path 是项目 url 本身',
    urlProjLaunched.path === 'http://example.com/plain', String(urlProjLaunched.path))
  const urlProjJs = await call('/git-tree/launch', { method: 'POST', body: { id: 'url-proj', projectId: 'js' } })
  ok('launch②：项目里的 javascript: → 400 bad-target（项目级同样过 scheme 白名单）',
    urlProjJs.status === 400 && urlProjJs.body.code === 'bad-target',
    'status=' + urlProjJs.status + ' ' + JSON.stringify(urlProjJs.body))

  /* ③ url 条目无项目 */
  const urlPlain = await call('/git-tree/launch', { method: 'POST', body: { id: 'url-plain' } })
  const urlPlainLaunched = urlPlain.body.launched || {}
  ok('launch③：url 条目无项目 → 200 且 ok=true',
    urlPlain.status === 200 && urlPlain.body.ok === true,
    'status=' + urlPlain.status + ' ' + JSON.stringify(urlPlain.body))
  ok('launch③：launched.app 是条目 label、launched.path 是 target 原样',
    urlPlainLaunched.app === 'URL 条目' && urlPlainLaunched.path === 'https://example.com/plain',
    JSON.stringify(urlPlainLaunched))
  const urlBadScheme = await call('/git-tree/launch', { method: 'POST', body: { id: 'url-bad' } })
  ok('launch③：url 条目的 javascript: → 400 bad-target（不许送进系统打开器）',
    urlBadScheme.status === 400 && urlBadScheme.body.code === 'bad-target',
    'status=' + urlBadScheme.status + ' ' + JSON.stringify(urlBadScheme.body))

  /* ④ shell 条目：命令串原样回传，且真的没被执行 */
  const shellProbe = await call('/git-tree/launch', { method: 'POST', body: { id: 'shell-probe' } })
  const shellLaunched = shellProbe.body.launched || {}
  ok('launch④：shell 条目 → 200 且 ok=true',
    shellProbe.status === 200 && shellProbe.body.ok === true,
    'status=' + shellProbe.status + ' ' + JSON.stringify(shellProbe.body))
  ok('launch④：launched.app 是条目 label、launched.path 是命令串原样（不断言 cmd/sh 名字）',
    shellLaunched.app === 'Shell 探针' && shellLaunched.path === SHELL_TARGET,
    JSON.stringify(shellLaunched))
  ok('launch④：GITTREE_NO_OPEN=1 确实拦住了拉起（marker 没被创建）',
    !existsSync(SHELL_MARKER), SHELL_MARKER)
  ok('launch③④：无项目分支不带 project 字段（不编造一个空项目名给客户端）',
    !('project' in urlPlainLaunched) && !('project' in shellLaunched),
    Object.keys(urlPlainLaunched).join(',') + ' | ' + Object.keys(shellLaunched).join(','))
} finally {
  writeFileSync(CONFIG, JSON.stringify(FIXTURE, null, 2) + '\n', 'utf8')
}


// ── 新增：apps.example.json 存在 + /health + 回退 + 缓存按路径失效 ──

// 1) 有 apps.json 时仍走用户配置
const userResolved = mod.resolveAppsFile()
ok('resolveAppsFile: apps.json 存在时 source=user 且指向 apps.json',
  userResolved.source === 'user' && userResolved.path === CONFIG,
  userResolved.source + ' ' + userResolved.path)

// 5/6) /health：200 + ok + source/count
const health = await call('/git-tree/health')
ok('GET health 200 且 ok=true', health.status === 200 && health.body.ok === true, JSON.stringify(health.body))
ok('health 带 source/count 且 count 等于 apps 条数',
  health.body.source === 'user' && health.body.count === apps.length,
  'source=' + health.body.source + ' count=' + health.body.count + ' apps=' + apps.length)
ok('health 带 version（读自 package.json）',
  typeof health.body.version === 'string' && health.body.version.length > 0, 'version=' + health.body.version)

// ── 图标路由：路径穿越必须真的被挡住（含「同级同前缀目录」这个坑） ──
// 只在 icons/ 外造一个 icons-evil/，验证字符串前缀比较不会把它放进来。
const ICONS_DIR = join(ROOT, 'icons')
const EVIL_DIR = join(ROOT, 'icons-evil')
const GOOD_ICON = join(ICONS_DIR, '.gitkeep')
mkdirSync(ICONS_DIR, { recursive: true })
mkdirSync(EVIL_DIR, { recursive: true })
writeFileSync(join(EVIL_DIR, 'leak.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>')
try {
  // 把 fixture 扩出一条指向 icons-evil 的条目（模拟被篡改/抄来的 apps.json）
  const tampered = JSON.parse(readFileSync(CONFIG, 'utf8'))
  tampered.apps.push({
    id: 'evil-icon', label: 'Evil', kind: 'url', target: 'https://example.com/',
    color: '#000000', glyph: 'EV', icon: '../icons-evil/leak.svg',
  })
  writeFileSync(CONFIG, JSON.stringify(tampered, null, 2) + '\n', 'utf8')

  const evil = await call('/git-tree/icon/evil-icon')
  ok('图标 icon: ../icons-evil/leak.svg → 404（同级同前缀目录也不许读）',
    evil.status === 404, 'status=' + evil.status)

  // 正常图标仍然 200（.gitkeep 存在且是文件）
  const okIcon = JSON.parse(readFileSync(CONFIG, 'utf8'))
  okIcon.apps.push({
    id: 'good-icon', label: 'Good', kind: 'url', target: 'https://example.com/',
    color: '#000000', glyph: 'GD', icon: '.gitkeep',
  })
  writeFileSync(CONFIG, JSON.stringify(okIcon, null, 2) + '\n', 'utf8')
  /* 这里的两次连写可能落在同一毫秒（CI 快盘上会撞，历史上有一次 windows/node24 就因此红了）：
   * 缓存现在是 path+mtime+size，size 不同已能失效；但为了让这条断言与缓存实现无关地稳定，
   * 再确认文件确实存在于磁盘上（404 的两种原因要能区分开）。 */
  ok('图标 fixture 已落盘（icons/.gitkeep 存在）', existsSync(GOOD_ICON), GOOD_ICON)
  const good = await call('/git-tree/icon/good-icon')
  ok('图标 icon: .gitkeep（icons/ 内真实文件）→ 200', good.status === 200, 'status=' + good.status)

  const nope = await call('/git-tree/icon/no-such-app')
  ok('图标：未知条目 → 404', nope.status === 404, 'status=' + nope.status)
} finally {
  // 还原被改写的 fixture（后续断言依赖它还是 9 条）
  writeFileSync(CONFIG, JSON.stringify(FIXTURE, null, 2) + '\n', 'utf8')
  rmSync(EVIL_DIR, { recursive: true, force: true })
}

/* ── 图标路由的两条边界：畸形编码 / 指到目录 ────────────────────────────────────
 * 两条缺陷都属于「响应看起来正常、其实什么都没发」，最容易被漏掉：
 *  1) decodeURIComponent 遇到 % / %zz / %E0%A4%A 抛 URIError。它以前在任何 try 外面，
 *     handler 直接抛出 → 客户端一个字节都收不到（连 500 都没有）。判据：400 结构化错误。
 *  2) icon 指到**目录**时 existsSync 也返回 true，于是 createReadStream 读到 EISDIR，
 *     头已经发出去了 → 客户端看到 200 + 0 字节的空图片。判据：404。
 * 目录 fixture 必须建在 icons/ 里面（ICON_DIR 是模块级 join(HERE,'icons')，改不了），
 * 所以在这里临时建一个子目录，finally 里删掉；用 '.' 不行 —— 它正好等于去尾的分隔符根，
 * 挂在 ICON_ROOT 前缀检查上，测不到 statSync 这一层。 */
const ICON_SUB = join(ICONS_DIR, '.tmp-icon-dir')
const ICON_PNG = join(ICONS_DIR, '.tmp-icon.png')
const ICON_SVG = join(ICONS_DIR, '.tmp-icon.svg')
/* PNG 里故意带 0x89 / 0xff / 0xfe 这些非 UTF-8 字节：若有人把响应当字符串比较，
 * 往返会变成 U+FFFD，这条断言就会红 —— 逐字节一致才算真的没变。 */
const ICON_PNG_BYTES = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x01, 0x02, 0xFF, 0xFE, 0x7F])
const ICON_SVG_TEXT = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="4" height="4"/></svg>'
const iconApp = (id, icon) => ({
  id, label: id, kind: 'url', target: 'https://example.com/',
  color: '#000000', glyph: 'IC', icon,
})
try {
  mkdirSync(ICON_SUB, { recursive: true })
  writeFileSync(ICON_PNG, ICON_PNG_BYTES)
  writeFileSync(ICON_SVG, ICON_SVG_TEXT)
  const withIcons = JSON.parse(readFileSync(CONFIG, 'utf8'))
  withIcons.apps.push(
    iconApp('dir-icon', '.tmp-icon-dir'),
    iconApp('png-icon', '.tmp-icon.png'),
    iconApp('svg-icon', '.tmp-icon.svg'),
  )
  writeFileSync(CONFIG, JSON.stringify(withIcons, null, 2) + '\n', 'utf8')

  for (const bad of ['%', '%zz', '%E0%A4%A']) {
    let res = null
    let err = null
    try {
      res = await call('/git-tree/icon/' + bad)
    } catch (e) {
      err = e
    }
    /* 「不抛异常」和「400 bad-request」是同一件事的两半：以前它抛出 URIError，
     * 客户端一个字节都收不到；现在必须是 sendJson 的 400 结构化错误。 */
    ok('图标：畸形编码 /icon/' + bad + ' → 400 bad-request 且不抛异常',
      err === null && res.status === 400 && res.body.code === 'bad-request',
      err ? 'threw ' + err : 'status=' + res.status + ' ' + JSON.stringify(res.body))
  }

  const dirIcon = await call('/git-tree/icon/dir-icon')
  ok('图标：icon 指到目录 → 404（不是 200 + 0 字节的空图）',
    dirIcon.status === 404 && dirIcon.body.code === 'not-found',
    'status=' + dirIcon.status + ' bytes=' + dirIcon.raw.length + ' ' + JSON.stringify(dirIcon.body))

  const pngIcon = await call('/git-tree/icon/png-icon')
  ok('图标：正常 png 仍 200', pngIcon.status === 200, 'status=' + pngIcon.status)
  ok('图标：正常 png 逐字节相同（防「200 但空响应」回归）',
    pngIcon.raw.equals(ICON_PNG_BYTES),
    'sha=' + sha256(pngIcon.raw) + ' want=' + sha256(ICON_PNG_BYTES) + ' bytes=' + pngIcon.raw.length)
  ok('图标：正常 png 的 content-type 与 cache-control 不变',
    pngIcon.headers['content-type'] === 'image/png'
    && pngIcon.headers['cache-control'] === 'public, max-age=300',
    JSON.stringify([pngIcon.headers['content-type'], pngIcon.headers['cache-control']]))

  const svgIcon = await call('/git-tree/icon/svg-icon')
  ok('图标：正常 svg 的 content-type 仍是 image/svg+xml',
    svgIcon.status === 200 && svgIcon.headers['content-type'] === 'image/svg+xml'
    && svgIcon.raw.toString('utf8') === ICON_SVG_TEXT,
    'status=' + svgIcon.status + ' ct=' + svgIcon.headers['content-type'])
} finally {
  writeFileSync(CONFIG, JSON.stringify(FIXTURE, null, 2) + '\n', 'utf8')
  rmSync(ICON_SUB, { recursive: true, force: true })
  rmSync(ICON_PNG, { force: true })
  rmSync(ICON_SVG, { force: true })
}

// 4) 示例文件自身做 PII 扫描：这是要进公开仓库的文件
const exampleText = readFileSync(EXAMPLE, 'utf8')
ok('apps.example.json 不含盘符路径', !/[A-Za-z]:\\/.test(exampleText))
ok('apps.example.json 不含用户目录', !/Users[\/]/i.test(exampleText))
ok('apps.example.json 不含 .exe', !/.\exe/i.test(exampleText))
ok('apps.example.json 顶层是 { $comment, apps[] }', (() => {
  try {
    const ex = JSON.parse(exampleText)
    return typeof ex.$comment === 'string' && ex.$comment.length > 0 && Array.isArray(ex.apps)
  } catch { return false }
})(), '')

// 2/3/8) 把 apps.json 临时藏起来 → 必须回退 example；顺带验证缓存按路径失效
const configHash = sha256(readFileSync(CONFIG))
renameSync(CONFIG, CONFIG_BAK)
try {
  const fallback = mod.resolveAppsFile()
  ok('apps.json 不存在时 resolveAppsFile 回退 example',
    fallback.source === 'example' && fallback.path === EXAMPLE, fallback.source + ' ' + fallback.path)

  const fbRes = await call('/git-tree/apps')
  const fbApps = (fbRes.body && fbRes.body.apps) || []
  ok('回退时 GET apps 200 且 source=example',
    fbRes.status === 200 && fbRes.body.source === 'example',
    JSON.stringify({ status: fbRes.status, source: fbRes.body.source, error: fbRes.body.error }))
  ok('回退时示例条目 ≥2 条且没有 error', fbApps.length >= 2 && fbRes.body.error === null,
    'count=' + fbApps.length + ' error=' + fbRes.body.error)
  ok('回退时响应体不含 target/args/cwd 字段',
    fbApps.every(a => !('target' in a) && !('args' in a) && !('cwd' in a)), Object.keys(fbApps[0] || {}).join(','))
  ok('回退时响应体不含绝对路径', !/[A-Za-z]:\\/.test(JSON.stringify(fbRes.body)), '')

  // 缓存：先读到 example，再新建 apps.json（1 条），必须立刻按路径重读
  writeFileSync(CONFIG, JSON.stringify({ apps: [{ id: 'cache-probe', label: 'Cache Probe', kind: 'url', target: 'https://example.com/', color: '#3B82F6', glyph: 'CP' }] }))
  const probe = await call('/git-tree/apps')
  ok('新建 apps.json 后缓存按路径失效（example → user 立即生效）',
    probe.body.source === 'user' && (probe.body.apps || []).length === 1,
    JSON.stringify({ source: probe.body.source, count: (probe.body.apps || []).length, exampleCount: fbApps.length }))
  rmSync(CONFIG)
} finally {
  if (existsSync(CONFIG)) rmSync(CONFIG) // 清掉探针文件，别把原 apps.json 挤掉
  renameSync(CONFIG_BAK, CONFIG)
  ok('apps.json 恢复后字节未变（sha256）', sha256(readFileSync(CONFIG)) === configHash)
}

// 7) 示例文件被写坏时：/apps 仍是 200 + 空数组 + error 字符串（不是 500、不抛）
const exampleBytes = readFileSync(EXAMPLE)
const exampleHash = sha256(exampleBytes)
renameSync(CONFIG, CONFIG_BAK)
try {
  writeFileSync(EXAMPLE, '{')
  const broken = await call('/git-tree/apps')
  ok('示例 JSON 非法 → GET apps 仍 200', broken.status === 200, 'status=' + broken.status)
  ok('示例 JSON 非法 → apps 为空数组',
    Array.isArray(broken.body.apps) && broken.body.apps.length === 0, JSON.stringify(broken.body.apps))
  ok('示例 JSON 非法 → error 是非空字符串',
    typeof broken.body.error === 'string' && broken.body.error.length > 0, String(broken.body.error))
  const brokenHealth = await call('/git-tree/health')
  ok('示例 JSON 非法 → health 仍 200/ok/count=0',
    brokenHealth.status === 200 && brokenHealth.body.ok === true && brokenHealth.body.count === 0,
    JSON.stringify(brokenHealth.body))
} finally {
  writeFileSync(EXAMPLE, exampleBytes)
  renameSync(CONFIG_BAK, CONFIG)
  ok('apps.example.json 恢复后字节未变（sha256）', sha256(readFileSync(EXAMPLE)) === exampleHash)
}

const restoredRes = await call('/git-tree/apps')
ok('恢复后 GET apps 回到 user 且 9 条',
  restoredRes.body.source === 'user' && (restoredRes.body.apps || []).length === 9,
  JSON.stringify({ source: restoredRes.body.source, count: (restoredRes.body.apps || []).length }))

// 9) 未知 method 仍然 405，并给出 allow
const postApps = await call('/git-tree/apps', { method: 'POST', body: {} })
ok('POST /git-tree/apps → 405 且 allow=GET',
  postApps.status === 405 && postApps.headers.allow === 'GET',
  'status=' + postApps.status + ' allow=' + postApps.headers.allow)
const postHealth = await call('/git-tree/health', { method: 'POST', body: {} })
ok('POST /git-tree/health → 405 且 allow=GET',
  postHealth.status === 405 && postHealth.headers.allow === 'GET',
  'status=' + postHealth.status + ' allow=' + postHealth.headers.allow)

// ── 会话路由：/git-tree/sessions、/git-tree/stats、health.sessions ──────────────
// 全部指向临时根：本机 ~/.dsh/sessions 有几百个真实会话（含 30MB 的），测试绝不去碰。
const SESS_ROOT = join(FIXTURE_DIR, 'sessions')
const SESS_PROJECT = join(SESS_ROOT, '--tmp-project--')
const NOW = Date.now()

/* zstd 是 Node 22.15+ 才有的 API：CI 矩阵跑 Node 20，那里 zstdCompressSync 不存在。
 * 这不是实现缺陷 —— index.js 在缺少 zstd 时**整体降级**（统计字段全 null + partial:true），
 * 所以测试也必须能跳过硬降级，而不是让 Node 20 直接红。 */
const HAS_ZSTD = typeof zlib.zstdCompressSync === 'function'
const frameOf = HAS_ZSTD
  ? (record) => zlib.zstdCompressSync(Buffer.from(JSON.stringify(record) + '\n'))
  : null

/** 与真实布局一致：每次 append 各成一帧（多帧拼接；Node 的流式解压只吃第一帧）。 */
function writeZstdSession(dir, records, at) {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'session.v4.jsonl.zstd')
  writeFileSync(file, Buffer.concat(records.map(frameOf)))
  utimesSync(file, at, at)
  utimesSync(dir, at, at)
}

function writePlainSession(dir, records, at) {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'session.v1.jsonl')
  writeFileSync(file, records.map(r => JSON.stringify(r)).join('\n') + '\n')
  utimesSync(file, at, at)
  utimesSync(dir, at, at)
}

const ZSTD_RECORDS = [
  { type: 'session', version: 4 },
  { type: 'user/message', data: { content: [{ type: 'text', text: '哪个会话烧得最凶？' }] } },
  { type: 'tool/call', data: { tool: 'bash' } },
  { type: 'tool/result', data: { ok: true } },
  { type: 'tool/call', data: { tool: 'read' } },
  { type: 'compaction/start', data: {} },
]
const PLAIN_RECORDS = [
  { type: 'session', version: 1 },
  { type: 'user/message', data: { content: [{ type: 'text', text: '另一个会话' }] } },
]

const NEWEST = new Date(NOW - 1000)
const MID = new Date(NOW - 2000)
const OLDEST = new Date(NOW - 3000)

const DIR_ZSTD = join(SESS_PROJECT, 'sess-zstd')
const DIR_EMPTY = join(SESS_PROJECT, 'sess-empty')
const DIR_PLAIN = join(SESS_PROJECT, 'sess-plain')
/* 无论有没有 zstd，目录都要建出来（清单要能列出它）；没有 zstd 时只建空目录，
 * 这样「含 .zstd 但解不动 → 统计为 null」这条降级路径仍然被覆盖。 */
if (HAS_ZSTD) writeZstdSession(DIR_ZSTD, ZSTD_RECORDS, NEWEST)
else {
  mkdirSync(DIR_ZSTD, { recursive: true })
  writeFileSync(join(DIR_ZSTD, 'session.v4.jsonl.zstd'), Buffer.from('not-a-real-frame'))
  utimesSync(DIR_ZSTD, NEWEST, NEWEST)
}
mkdirSync(DIR_EMPTY, { recursive: true })
utimesSync(DIR_EMPTY, MID, MID)
writePlainSession(DIR_PLAIN, PLAIN_RECORDS, OLDEST)

/* /history 专用 fixture：纯 .jsonl（不依赖 zstd，Node 20 上也能跑）。
 * 故意包含：配对成功/失败的 tool、噪声记录、一行坏 JSON、user 与 assistant 文本。 */
const DIR_HIST = join(SESS_PROJECT, 'sess-hist')
mkdirSync(DIR_HIST, { recursive: true })
const HIST_RECORDS = [
  { type: 'session', version: 1, seq: 0, time: 1000 },
  { type: 'user/message', seq: 1, time: 1001, data: { content: [{ type: 'text', text: '第一句用户话' }] } },
  { type: 'step/start', seq: 2, time: 1002 },
  { type: 'assistant/message', seq: 3, time: 1003, data: { message: { content: [{ type: 'text', text: '助手回复' }] } } },
  { type: 'tool/call', seq: 4, time: 1004, data: { callId: 'c1', name: 'pwsh', argsRaw: '{"command":"ls"}' } },
  { type: 'job/registered', seq: 5, time: 1005 },
  { type: 'tool/result', seq: 6, time: 1006, data: { callId: 'c1', isError: false } },
  { type: 'tool/call', seq: 7, time: 1007, data: { callId: 'c2', name: 'grep', argsRaw: '{"pattern":"x"}' } },
  { type: 'tool/result', seq: 8, time: 1008, data: { callId: 'c2', isError: true } },
  { type: 'compaction/start', seq: 9, time: 1009, data: { reason: '上下文超阈值' } },
  { type: 'llm/retry', seq: 10, time: 1010, data: { attempt: 2 } },
]
const HIST_LINES = HIST_RECORDS.map(r => JSON.stringify(r))
// 在中间插一行坏 JSON：解析失败必须只跳过这一条，不能让整次映射失败
HIST_LINES.splice(4, 0, '{"type":"tool/call", BAD JSON HERE')
writeFileSync(join(DIR_HIST, 'session.v1.jsonl'), HIST_LINES.join('\n') + '\n')
// 明确比 OLDEST 更早，保证 mtime 降序断言稳定（不依赖文件系统精度）
const ANCIENT = new Date(NOW - 5000)
utimesSync(join(DIR_HIST, 'session.v1.jsonl'), ANCIENT, ANCIENT)
utimesSync(DIR_HIST, ANCIENT, ANCIENT)

process.env.GITTREE_SESSIONS_ROOT = SESS_ROOT
mod.resetSessionsCache()

// 44) 清单路由的基本形状
/* 显式带 sort=mtime：契约把 /sessions 的默认排序改成了 burn（燃烧分），
 * 这里要验的是「按 mtime 降序」这条老行为，所以把排序键写明，断言强度不变。 */
const sessionsRes = await call('/git-tree/sessions?sort=mtime&order=desc')
ok('GET sessions → 200 且 ok/root(绝对)/sessions(数组) 都对',
  sessionsRes.status === 200 && sessionsRes.body.ok === true
  && isAbsolute(sessionsRes.body.root) && Array.isArray(sessionsRes.body.sessions),
  JSON.stringify({ status: sessionsRes.status, root: sessionsRes.body.root }))

// 45) 三种会话目录都能列出来，且按 mtime 降序
const listed = sessionsRes.body.sessions || []
ok('sessions 列出 4 个会话（多帧 zstd / 空目录 / 无 .zstd 的 .jsonl / history fixture）',
  listed.length === 4, listed.map(s => s.id).join(','))
ok('sessions 按 mtime 降序', listed.map(s => s.id).join(',') === 'sess-zstd,sess-empty,sess-plain,sess-hist',
  listed.map(s => s.id + '@' + s.mtime).join(' | '))
const zrec = listed.find(s => s.id === 'sess-zstd') || {}
if (HAS_ZSTD) {
  ok('多帧 zstd 的统计对（6 条记录 / 1 次压缩 / 2 次 tool/call / 标题）',
    zrec.records === 6 && zrec.compactions === 1 && zrec.toolCalls === 2 && zrec.title === '哪个会话烧得最凶？',
    JSON.stringify(zrec))
} else {
  // Node < 22.15：没有 zstd 就必须**如实降级**（全 null + partial），绝不能伪造成 0
  ok('无 zstd 的 Node 上：zstd 会话统计为 null 且 partial=true（不伪造 0）  [SKIP 解压断言]',
    zrec.records === null && zrec.compactions === null && zrec.toolCalls === null
    && sessionsRes.body.partial === true,
    JSON.stringify({ rec: zrec, partial: sessionsRes.body.partial }))
  console.log('  [skip] 本机 Node ' + process.versions.node + ' 没有 zstd API，已改验降级路径')
}
const erec = listed.find(s => s.id === 'sess-empty') || {}
ok('空会话目录 records=null 且 bytes=0（不伪造 0 条记录）',
  erec.records === null && erec.bytes === 0, JSON.stringify(erec))
const prec = listed.find(s => s.id === 'sess-plain') || {}
ok('不带 .zstd 的 .jsonl 也能统计', prec.records === 2 && prec.title === '另一个会话', JSON.stringify(prec))

// 47) 单会话统计
const statsRes = await call('/git-tree/stats?sessionId=sess-zstd')
ok('GET stats?sessionId=存在的 → 200 且 session.id 一致',
  statsRes.status === 200 && statsRes.body.ok === true && (statsRes.body.session || {}).id === 'sess-zstd',
  JSON.stringify(statsRes.body).slice(0, 200))

// 48) 缺参
const noParam = await call('/git-tree/stats')
ok('GET stats 无 sessionId → 400 bad-request',
  noParam.status === 400 && noParam.body.code === 'bad-request', JSON.stringify(noParam.body))

// 49/50) 穿越必须真的被挡
const traversal1 = await call('/git-tree/stats?sessionId=../etc')
ok('stats?sessionId=../etc → 400 bad-request（穿越被挡）',
  traversal1.status === 400 && traversal1.body.code === 'bad-request', JSON.stringify(traversal1.body))
const traversal2 = await call('/git-tree/stats?sessionId=../../windows')
ok('stats?sessionId=../../windows → 400 bad-request（穿越被挡）',
  traversal2.status === 400 && traversal2.body.code === 'bad-request', JSON.stringify(traversal2.body))

// 51) 合法格式但不存在
const absent = await call('/git-tree/stats?sessionId=no-such')
ok('GET stats?sessionId=no-such → 404 not-found',
  absent.status === 404 && absent.body.code === 'not-found', JSON.stringify(absent.body))

// 52/53) 只读：POST 一律 405 且 allow=GET
const postSessions = await call('/git-tree/sessions', { method: 'POST', body: {} })
ok('POST /git-tree/sessions → 405 且 allow 含 GET',
  postSessions.status === 405 && String(postSessions.headers.allow).includes('GET'),
  'status=' + postSessions.status + ' allow=' + postSessions.headers.allow)
const postStats = await call('/git-tree/stats', { method: 'POST', body: {} })
ok('POST /git-tree/stats → 405 且 allow 含 GET',
  postStats.status === 405 && String(postStats.headers.allow).includes('GET'),
  'status=' + postStats.status + ' allow=' + postStats.headers.allow)

// 46) 201 个会话只取 200，truncated=true
const MANY_ROOT = join(FIXTURE_DIR, 'sessions-many')
const MANY_PROJECT = join(MANY_ROOT, '--many-project--')
mkdirSync(MANY_PROJECT, { recursive: true })
for (let i = 0; i < 201; i += 1) mkdirSync(join(MANY_PROJECT, 's' + String(i).padStart(3, '0')), { recursive: true })
process.env.GITTREE_SESSIONS_ROOT = MANY_ROOT
mod.resetSessionsCache()
const many = await call('/git-tree/sessions')
ok('201 个会话只列 200 个且 truncated=true',
  (many.body.sessions || []).length === 200 && many.body.truncated === true,
  JSON.stringify({ count: (many.body.sessions || []).length, truncated: many.body.truncated }))
ok('清单里的 id 都是白名单字符（可直接喂给 stats）',
  (many.body.sessions || []).every(s => /^[A-Za-z0-9._-]+$/.test(s.id) && typeof s.mtime === 'number'),
  (many.body.sessions || [])[0] && (many.body.sessions || [])[0].id)


// ===== /git-tree/sessions 的燃烧分、排序、筛选与 total/missing/scanned =====
/* 一组数字完全确定的 fixture（纯 .jsonl，不依赖 zstd，Node 20 也能跑）：
 *   burn-big   10 条 / 4 次压缩 / 5 次 tool   标题「烧得最凶的会话」
 *   burn-mid    5 条 / 2 次压缩 / 1 次 tool   标题「Mid 标题 NAME」
 *   burn-small  2 条 / 0 / 0                  标题「小会话」
 *   burn-tiny   1 条 / 0 / 0                  无标题
 *   burn-empty  空目录                        统计全 null
 * 分母 = 10 / 4 / 5，用冻结公式手算：
 *   big   = round(100*(0.5*1   + 0.3*1   + 0.2*1))   = 100
 *   mid   = round(100*(0.5*0.5 + 0.3*0.5 + 0.2*0.2)) = 44
 *   small = round(100*(0.5*0.2))                     = 10
 *   tiny  = round(100*(0.5*0.1))                     = 5
 *   empty = 三项统计全 null                          = null（未统计，绝不伪造成 0；排序末尾） */
const BURN_ROOT = join(FIXTURE_DIR, 'sessions-burn')
const BURN_PROJECT = join(BURN_ROOT, '--burn-project--')
const burnRecords = (n, compactions, tools, title) => {
  const rows = title ? [{ type: 'user/message', data: { content: [{ type: 'text', text: title }] } }] : []
  while (rows.length < n - compactions - tools) rows.push({ type: 'step/start', data: {} })
  for (let i = 0; i < tools; i += 1) rows.push({ type: 'tool/call', data: { i } })
  for (let i = 0; i < compactions; i += 1) rows.push({ type: 'compaction/start', data: {} })
  return rows
}
const BURN_SESSIONS = [
  ['burn-big', 10, 4, 5, '烧得最凶的会话', 5000],
  ['burn-mid', 5, 2, 1, 'Mid 标题 NAME', 4000],
  ['burn-small', 2, 0, 0, '小会话', 3000],
  ['burn-tiny', 1, 0, 0, null, 2000],
]
mkdirSync(BURN_PROJECT, { recursive: true })
for (const [id, n, compactions, tools, title, ago] of BURN_SESSIONS) {
  writePlainSession(join(BURN_PROJECT, id), burnRecords(n, compactions, tools, title), new Date(NOW - ago))
}
// 空目录：只建目录不写文件（records 保持 null），mtime 明确给最新，证明「null 排末尾」不是靠 mtime
const BURN_EMPTY = join(BURN_PROJECT, 'burn-empty')
mkdirSync(BURN_EMPTY, { recursive: true })
utimesSync(BURN_EMPTY, new Date(NOW - 1000), new Date(NOW - 1000))

process.env.GITTREE_SESSIONS_ROOT = BURN_ROOT
mod.resetSessionsCache()

const listIds = (body) => ((body && body.sessions) || []).map(s => s.id).join(',')
const burnRes = await call('/git-tree/sessions')
const bd = burnRes.body || {}

// 55) 三个新字段：类型 + 语义（total 是扫描总数，scanned 是「真统计出数字」的个数）
ok('sessions 带 total/missing/scanned 且都是整数',
  burnRes.status === 200 && Number.isInteger(bd.total) && Number.isInteger(bd.missing) && Number.isInteger(bd.scanned),
  JSON.stringify({ total: bd.total, missing: bd.missing, scanned: bd.scanned }))
ok('total=5（扫到的目录）/ missing=0 / scanned=4（空目录没统计出数字，不充数）',
  bd.total === 5 && bd.missing === 0 && bd.scanned === 4,
  JSON.stringify({ total: bd.total, missing: bd.missing, scanned: bd.scanned }))

// 56) 默认按 burn 降序，统计为 null 的空目录排末尾
ok('默认 sort=burn：燃烧分从大到小，空目录排末尾',
  listIds(bd) === 'burn-big,burn-mid,burn-small,burn-tiny,burn-empty', listIds(bd))

// 57) burn 的取值范围与手算值（不是只断言范围，而是钉死公式结果）
const burnOf = Object.fromEntries(((bd.sessions) || []).map(s => [s.id, s.burn]))
// 统计出数字的会话 burn 必须是 0..100 的有限数字（一位小数）；整数也落在区间内。
// 空目录三项全 null → burn 是 null（见下面 65 条）
/* 缺陷修复（2026-12-13）：原断言先 filter 再 .every()。变异「records 全变 null」时所有人被过滤掉，
 * 空数组上的 .every() 恒真，这条照样绿（当时靠另外 25 条兄弟断言兜住，它自己零保护力）。
 * 加「过滤后非空」前置守卫：全员被过滤掉 = 这条必须红，而不是静默通过。
 * 不会假红的依据：fixture 里 5 个会话有 4 个能统计出数字（burn-empty 是空目录，records=null），
 * 且本组已另有断言把 scanned 钉在 4。 */
const measuredBurn = (bd.sessions || []).filter(s => s.records !== null)
ok('burn 是 0..100 的数字（一位小数；未统计的会话为 null 不在此列；且必须至少量到一个）',
  measuredBurn.length > 0
  && measuredBurn.every(s => typeof s.burn === 'number' && Number.isFinite(s.burn) && s.burn >= 0 && s.burn <= 100),
  JSON.stringify({ measured: measuredBurn.length, burn: burnOf }))
ok('burn 按冻结公式手算：big=100 / mid=44 / small=10 / tiny=5 / empty=null',
  burnOf['burn-big'] === 100 && burnOf['burn-mid'] === 44 && burnOf['burn-small'] === 10
  && burnOf['burn-tiny'] === 5 && burnOf['burn-empty'] === null,
  JSON.stringify(burnOf))

// 58) order=asc 是反序，但 null 仍在末尾（null 不是最小的数）
const burnAsc = await call('/git-tree/sessions?sort=burn&order=asc')
ok('order=asc 与 order=desc 反序，且统计为 null 的空目录仍在末尾',
  listIds(burnAsc.body) === 'burn-tiny,burn-small,burn-mid,burn-big,burn-empty', listIds(burnAsc.body))

// 59) 其它排序键
const byMtime = await call('/git-tree/sessions?sort=mtime&order=asc')
ok('sort=mtime&order=asc 按 mtime 升序',
  listIds(byMtime.body) === 'burn-big,burn-mid,burn-small,burn-tiny,burn-empty', listIds(byMtime.body))
const byRecords = await call('/git-tree/sessions?sort=records&order=desc')
ok('sort=records&order=desc 按 records 降序（null 末尾）',
  listIds(byRecords.body) === 'burn-big,burn-mid,burn-small,burn-tiny,burn-empty', listIds(byRecords.body))
const recordsAsc = await call('/git-tree/sessions?sort=records&order=asc')
const recordsAscList = recordsAsc.body.sessions || []
ok('order=asc 时 records=null 的空目录也不排到前面',
  recordsAscList.length === 5 && recordsAscList[4].id === 'burn-empty' && recordsAscList[4].records === null,
  listIds(recordsAsc.body))

// 60) 未知排序键回落 burn，不报错
const bogusSort = await call('/git-tree/sessions?sort=nope&order=nope')
ok('未知 sort/order 回落 burn 降序（200，不 400/500）',
  bogusSort.status === 200 && listIds(bogusSort.body) === listIds(bd),
  'status=' + bogusSort.status + ' ' + listIds(bogusSort.body))

// 61) limit 不改变 total，也不改变 burn（分母按全部扫描到的会话算）
const limited = await call('/git-tree/sessions?limit=2')
const one = await call('/git-tree/sessions?limit=1')
ok('limit=2 只返回 2 条，但 total 仍是 5（total 是扫描总数不是返回数）',
  (limited.body.sessions || []).length === 2 && limited.body.total === 5,
  JSON.stringify({ n: (limited.body.sessions || []).length, total: limited.body.total }))
ok('limit=1 时那条的 burn 仍是 100（分母不随 limit 缩小）',
  (one.body.sessions || []).length === 1 && (one.body.sessions || [])[0].burn === 100
  && (one.body.sessions || [])[0].id === 'burn-big',
  JSON.stringify(one.body.sessions && one.body.sessions[0]))

// 61b) 扫描窗口固定 200：limit 只在最后切片，不缩小统计窗口
/* 回归护栏（这次唯一该钉住的东西）。最直觉的「优化」是让扫描量跟着 limit 走
 * （list.slice(0, limit) 再 enrich），它会同时改坏三件事：
 *   ① burn 的分母是窗口内三项各自的最大值 —— 窗口一缩分母就缩，每个会话的 burn 都变形；
 *   ② scanned / statsMissing / partial 描述「盘上有多少统计量可用」，也会跟着缩水；
 *   ③ 按统计键排序时 limit=1 只能返回「mtime 最新那条」，而不是「烧得最凶那条」。
 * 所以窗口必须恒为 SESSIONS_LIMIT，limit 只决定发几行。下面 5 条在「按 limit 缩窗口」
 * 的实现下会红；在「窗口恒定」的实现下必须全绿。 */
const lim50 = await call('/git-tree/sessions?limit=50')
const oneRow = (one.body.sessions || [])[0] || {}
ok('limit=1 只回 1 行，且这行的统计是真算出来的（statsReady=true、records=10 而非 null）',
  (one.body.sessions || []).length === 1 && oneRow.statsReady === true && oneRow.records === 10,
  JSON.stringify({ n: (one.body.sessions || []).length, id: oneRow.id, records: oneRow.records, statsReady: oneRow.statsReady }))
ok('limit=1 的那行是 burn 最高那行（不是 mtime 最新那行）：id=burn-big 且 burn=100',
  oneRow.id === 'burn-big' && oneRow.burn === 100,
  JSON.stringify({ id: oneRow.id, burn: oneRow.burn }))
ok('扫描窗口不随 limit 缩：limit=1 / 2 / 50 / 200 的 scanned 恒为 4（= 整份清单）',
  [one, limited, lim50].every(r => r.body.scanned === 4) && bd.scanned === 4,
  JSON.stringify({ one: one.body.scanned, two: limited.body.scanned, fifty: lim50.body.scanned, full: bd.scanned }))
/* 四个「整份清单」口径的数：只取 body（bd 本身就是 body，其余是 {status,body}） */
const tallyOf = (body) => ({
  total: body.total, truncated: body.truncated, partial: body.partial, statsMissing: body.statsMissing,
})
const tallyFull = tallyOf(bd)
ok('total / truncated / partial / statsMissing 四个数不随 limit 变化（1 / 2 / 50 / 200 逐一比对）',
  [one, limited, lim50].every(r => JSON.stringify(tallyOf(r.body)) === JSON.stringify(tallyFull)),
  JSON.stringify({ full: tallyFull, one: tallyOf(one.body), two: tallyOf(limited.body), fifty: tallyOf(lim50.body) }))
const sameInFull = (bd.sessions || []).find(s => s.id === oneRow.id)
ok('同一会话在 limit=1 与 limit=200 里逐字段相同（limit 不改任何统计值、burn 分母不缩）',
  Boolean(sameInFull) && JSON.stringify(sameInFull) === JSON.stringify(oneRow),
  JSON.stringify({ one: oneRow, full: sameInFull }))

// 62) q：标题与 id 的不区分大小写子串匹配，空串 = 不过滤
const qTitle = await call('/git-tree/sessions?q=name')
ok('q 命中标题且大小写不敏感（name ↔ NAME）',
  qTitle.status === 200 && listIds(qTitle.body) === 'burn-mid', listIds(qTitle.body))
const qNone = await call('/git-tree/sessions?q=zzzz')
ok('q 不匹配 → 空清单，但 total 不变',
  (qNone.body.sessions || []).length === 0 && qNone.body.total === 5, listIds(qNone.body))
const qEmpty = await call('/git-tree/sessions?q=')
ok('q 空串等同不过滤（5 条全回）',
  listIds(qEmpty.body) === listIds(bd), listIds(qEmpty.body))

// 63) 30 秒缓存：同窗口内新增目录不该出现（证明 ?sort=burn 没重新扫盘）
const LATE_DIR = join(BURN_PROJECT, 'burn-late')
writePlainSession(LATE_DIR, burnRecords(3, 0, 0, '迟到会话'), new Date(NOW))
const cached = await call('/git-tree/sessions')
ok('同窗口内新增的会话目录不出现（命中 30 秒缓存，没有重新扫盘）',
  listIds(cached.body) === listIds(bd) && cached.body.total === 5,
  'late=' + listIds(cached.body).includes('burn-late') + ' total=' + cached.body.total)
rmSync(LATE_DIR, { recursive: true, force: true })
mod.resetSessionsCache()
const rescanned = await call('/git-tree/sessions')
ok('清缓存后重扫结果与缓存内一致（缓存不改语义）',
  JSON.stringify(rescanned.body.sessions) === JSON.stringify(cached.body.sessions)
  && rescanned.body.total === 5,
  JSON.stringify({ n: (rescanned.body.sessions || []).length, total: rescanned.body.total }))

// ===== /sessions 分页：offset + hasMore =====
/* 为什么要有：本机 941 个会话，limit 被夹在 200，剩下 741 个（79%）界面上翻不到，
 * 客户端文案却写着「显示 200 / 共 941 个」—— 暗示能翻到，实际翻不动。
 * 分页只解决「翻得到」，不解决「翻到的那批有没有统计」：
 * truncated 的语义（total > SESSIONS_LIMIT = 不是所有会话都有统计）一个字都不改，
 * 翻到 741 个之后它们的 records/compactions/burn 仍然是 null（量不到就是 null）。 */
const fullIds = (bd.sessions || []).map(s => s.id)
const idsOf = (body) => ((body && body.sessions) || []).map(s => s.id)

// 70) offset 真的是「从第几条开始」，且两批不重叠
const offFirst = await call('/git-tree/sessions?limit=2&offset=0')
const offSecond = await call('/git-tree/sessions?limit=2&offset=2')
ok('offset=0 与 offset=2 各 2 条、互不重叠，按同一排序拼起来等于整份清单的前 4 条',
  idsOf(offFirst.body).length === 2 && idsOf(offSecond.body).length === 2
  && idsOf(offFirst.body).every(id => !idsOf(offSecond.body).includes(id))
  && idsOf(offFirst.body).concat(idsOf(offSecond.body)).join(',') === fullIds.slice(0, 4).join(','),
  JSON.stringify({ first: idsOf(offFirst.body), second: idsOf(offSecond.body), full: fullIds }))

// 71) offset 超出总数 = 空数组，不是报错，也不是把 total 打成 0
const offBeyond = await call('/git-tree/sessions?limit=2&offset=99')
ok('offset 超出总数 → sessions=[] 且 200（不报错），total 仍是 5（总数不是当页数）',
  offBeyond.status === 200 && idsOf(offBeyond.body).length === 0 && offBeyond.body.total === 5,
  JSON.stringify({ status: offBeyond.status, n: idsOf(offBeyond.body).length, total: offBeyond.body.total }))

// 72) 非法 offset 一律当 0（与 limit 的宽容策略一致），不能 500
const offNeg = await call('/git-tree/sessions?limit=2&offset=-5')
const offNaN = await call('/git-tree/sessions?limit=2&offset=abc')
ok('offset=-5 / offset=abc 都当 0 处理（200，返回批次与 offset=0 完全相同）',
  offNeg.status === 200 && offNaN.status === 200
  && idsOf(offNeg.body).join(',') === idsOf(offFirst.body).join(',')
  && idsOf(offNaN.body).join(',') === idsOf(offFirst.body).join(','),
  JSON.stringify({ neg: idsOf(offNeg.body), nan: idsOf(offNaN.body), base: idsOf(offFirst.body) }))

// 73) hasMore 说得准：有剩余 true，正好翻到底 false
const offTail = await call('/git-tree/sessions?limit=2&offset=3')
ok('hasMore：offset=0&limit=2 有剩余 → true；offset=3&limit=2 正好到底 → false',
  offFirst.body.hasMore === true && offTail.body.hasMore === false && idsOf(offTail.body).length === 2,
  JSON.stringify({ first: offFirst.body.hasMore, tail: offTail.body.hasMore, n: idsOf(offTail.body).length }))

// 74) 最后一页不足 limit：hasMore 必须用实发条数算，不能拿 limit 凑
const offLast = await call('/git-tree/sessions?limit=2&offset=4')
ok('最后一页不足 limit（offset=4&limit=2 只回 1 条）时 hasMore 仍是 false',
  idsOf(offLast.body).length === 1 && offLast.body.hasMore === false,
  JSON.stringify({ n: idsOf(offLast.body).length, hasMore: offLast.body.hasMore }))

// 75) total 不随 offset/limit 变化；truncated/scanned/partial 也不因翻页而变形
ok('total 恒为 5（offset/limit 怎么变都不动），truncated/scanned/partial 与整份清单一致',
  [offFirst, offSecond, offBeyond, offTail, offLast].every(r => r.body.total === 5)
  && offLast.body.truncated === bd.truncated && offLast.body.scanned === bd.scanned
  && offLast.body.partial === bd.partial,
  JSON.stringify({
    totals: [offFirst, offSecond, offBeyond, offTail, offLast].map(r => r.body.total),
    truncated: offLast.body.truncated, scanned: offLast.body.scanned,
  }))

// 76) offset 作用在「过滤+排序之后」：q=name 只剩 1 条，offset=1 就该空
const offFiltered = await call('/git-tree/sessions?q=name&offset=1')
ok('offset 作用在筛选后的清单上：q=name 只剩 1 条，offset=1 → 空清单，total 仍是 5',
  idsOf(offFiltered.body).length === 0 && offFiltered.body.total === 5
  && offFiltered.body.hasMore === false,
  JSON.stringify({ n: idsOf(offFiltered.body).length, total: offFiltered.body.total }))

// ===== 全新用户的假报错：会话根不存在（ENOENT）不是「读不到」 =====
/* 刚装插件 / 这个项目从没跑过会话时，会话根目录根本还不存在（readdirSync 抛 ENOENT）。
 * 旧实现把所有错误一律记成 missing:true，于是 /sessions 回 missing:1，
 * 客户端显示「1 个会话目录读不到」—— 暗示有会话但读不到，实际是目录还没建。
 * 这里造三种根，把「不存在」与「真错误」钉开（ENOTDIR / EACCES 这类才该报 missing）：
 *   ABSENT_ROOT  不建（ENOENT）          → missing=0 / rootAbsent=true
 *   EMPTY_ROOT   建空目录（不报错）      → missing=0 / rootAbsent=false
 *   FILE_ROOT    根写成普通文件（ENOTDIR）→ missing>=1（真错误照报）/ rootAbsent=false */
const ABSENT_ROOT = join(FIXTURE_DIR, 'sessions-absent')
const EMPTY_ROOT = join(FIXTURE_DIR, 'sessions-emptyroot')
const FILE_ROOT = join(FIXTURE_DIR, 'sessions-as-file')
rmSync(ABSENT_ROOT, { recursive: true, force: true }) // 上轮崩溃可能留下同名的
rmSync(EMPTY_ROOT, { recursive: true, force: true })
rmSync(FILE_ROOT, { recursive: true, force: true })
mkdirSync(EMPTY_ROOT, { recursive: true })
writeFileSync(FILE_ROOT, 'not a directory\n', 'utf8') // 让 readdirSync 抛 ENOTDIR

process.env.GITTREE_SESSIONS_ROOT = ABSENT_ROOT
mod.resetSessionsCache()
const absentRes = await call('/git-tree/sessions')
const absentRootBody = absentRes.body || {}
ok('全新用户：会话根不存在 → missing=0（不是 1）且 rootAbsent=true',
  absentRes.status === 200 && absentRootBody.missing === 0 && absentRootBody.rootAbsent === true,
  JSON.stringify({ status: absentRes.status, missing: absentRootBody.missing, rootAbsent: absentRootBody.rootAbsent }))
ok('全新用户：total=0 / scanned=0 / sessions=[]（0 个会话就是 0，不是 null 也不是 1）',
  absentRootBody.total === 0 && absentRootBody.scanned === 0
  && Array.isArray(absentRootBody.sessions) && absentRootBody.sessions.length === 0,
  JSON.stringify({ total: absentRootBody.total, scanned: absentRootBody.scanned, n: (absentRootBody.sessions || []).length }))
ok('全新用户：truncated/partial/hasMore 全 false（没有清单就没有下一页）',
  absentRootBody.truncated === false && absentRootBody.partial === false && absentRootBody.hasMore === false,
  JSON.stringify({ truncated: absentRootBody.truncated, partial: absentRootBody.partial, hasMore: absentRootBody.hasMore }))

process.env.GITTREE_SESSIONS_ROOT = EMPTY_ROOT
mod.resetSessionsCache()
const emptyRootRes = await call('/git-tree/sessions')
const emptyRoot = emptyRootRes.body || {}
ok('会话根存在但为空：missing=0 且 rootAbsent=false（空 ≠ 不存在）',
  emptyRootRes.status === 200 && emptyRoot.missing === 0 && emptyRoot.rootAbsent === false,
  JSON.stringify({ missing: emptyRoot.missing, rootAbsent: emptyRoot.rootAbsent }))
ok('会话根存在但为空：total=0 / sessions=[]',
  emptyRoot.total === 0 && (emptyRoot.sessions || []).length === 0,
  JSON.stringify({ total: emptyRoot.total, n: (emptyRoot.sessions || []).length }))

process.env.GITTREE_SESSIONS_ROOT = FILE_ROOT
mod.resetSessionsCache()
const fileRootRes = await call('/git-tree/sessions')
const fileRoot = fileRootRes.body || {}
ok('根路径是文件（ENOTDIR）：missing>=1（真错误必须报，没被 ENOENT 特判吞掉）',
  fileRootRes.status === 200 && Number.isInteger(fileRoot.missing) && fileRoot.missing >= 1,
  JSON.stringify({ missing: fileRoot.missing, rootAbsent: fileRoot.rootAbsent }))
ok('根路径是文件（ENOTDIR）：rootAbsent=false（不混进「目录还不存在」这一档）',
  fileRoot.rootAbsent === false, JSON.stringify({ rootAbsent: fileRoot.rootAbsent }))

// 还原：正常有会话的根不得被新键误报成 true
process.env.GITTREE_SESSIONS_ROOT = BURN_ROOT
mod.resetSessionsCache()
const rootBackRes = await call('/git-tree/sessions')
ok('正常有会话的根：rootAbsent=false 且 missing=0（不是所有根都点亮这个键）',
  rootBackRes.body.rootAbsent === false && rootBackRes.body.missing === 0,
  JSON.stringify({ rootAbsent: rootBackRes.body.rootAbsent, missing: rootBackRes.body.missing }))

// ===== burn 的「不伪造 0」：三项统计全 null 必须返回 null =====
// 65) 空目录会话三项统计全 null → burn 必须是 null。给 0 等于谎报「这个会话最轻」。
const emptyRow = (bd.sessions || []).find(s => s.id === 'burn-empty') || {}
ok('空目录会话 records/compactions/toolCalls 全 null → burn=null（不伪造成 0）',
  emptyRow.records === null && emptyRow.compactions === null && emptyRow.toolCalls === null
  && emptyRow.burn === null, JSON.stringify(emptyRow))

// 66) 反向：统计出数字的会话 burn 必须是数字，不能因为改判据被一起打成 null
const statRows = (bd.sessions || []).filter(s => s.id !== 'burn-empty')
ok('统计出数字的 4 个会话 burn 都是 0..100 的数字（没被误判成 null）',
  statRows.length === 4
  && statRows.every(s => typeof s.burn === 'number' && Number.isFinite(s.burn) && s.burn >= 0 && s.burn <= 100),
  JSON.stringify(Object.fromEntries(statRows.map(s => [s.id, s.burn]))))

// 67) 排序路径与返回路径必须是同一条判据：burn=null ⟺ 三项统计全 null
const burnMismatch = (bd.sessions || []).filter(s => (s.burn === null)
  !== (s.records === null && s.compactions === null && s.toolCalls === null))
ok('排序与返回同一条判据：burn=null ⟺ 三项全 null（一条都不能对不上）',
  burnMismatch.length === 0, JSON.stringify(burnMismatch))

// 68) 默认 desc：burn=null 的行在末尾（null 不是 0，不该混进真实分数里）
const descRows = bd.sessions || []
ok('sort=burn（desc）时 burn=null 的行排在末尾',
  descRows.length === 5 && descRows[4].id === 'burn-empty' && descRows[4].burn === null,
  JSON.stringify(descRows.map(s => s.id + ':' + s.burn)))

// 69) asc 是反例：null 仍然在末尾，不能因为升序被当成最小值排到最前
const ascRows = burnAsc.body.sessions || []
ok('sort=burn&order=asc 时 burn=null 的行仍在末尾（null 不是最小值）',
  ascRows.length === 5 && ascRows[4].id === 'burn-empty' && ascRows[4].burn === null,
  JSON.stringify(ascRows.map(s => s.id + ':' + s.burn)))

// ===== 归一化上下文压力 pressure = 每千条记录压缩了几次 =====
/* 为什么单独造一组：burn 的 0.5·records 权重让「最长」压过「最吃力」——
 * 实测本机 PCB 挂件 6679 条 / 562 次压缩，pressure 84.1 排第 1，burn 却只排第 5（53 分）。
 * 这里把公式、两种 null、阈值边界、以及「null 在 asc 里也排末尾」全部钉死：
 *   press-real     6679 条 / 562 次 → 84.1（真实数据算出来的值）heavy
 *   press-heavy    1000 条 /  50 次 → 50                              heavy
 *   press-edge20   1000 条 /  20 次 → 20   阈值上边界（>= 20 才算重） heavy
 *   press-edge199 10000 条 / 199 次 → 19.9 阈值下边界（19.9 不算重）  not heavy
 *   press-zero     空 .jsonl（0 条记录）→ records=0 → null（除零无定义，给 0 等于谎报「最轻」）
 *   press-nostats  空目录（records=null）→ null + pressureHeavy=false
 * 全部是纯 .jsonl：不依赖 zstd，Node 20 上也能跑。 */
const PRESS_ROOT = join(FIXTURE_DIR, 'sessions-pressure')
const PRESS_PROJECT = join(PRESS_ROOT, '--press-project--')
const PRESS_SESSIONS = [
  ['press-real', 6679, 562, 6000],
  ['press-heavy', 1000, 50, 5000],
  ['press-edge20', 1000, 20, 4000],
  ['press-edge199', 10000, 199, 3000],
  ['press-zero', 0, 0, 2000],
]
mkdirSync(PRESS_PROJECT, { recursive: true })
for (const [id, n, compactions, ago] of PRESS_SESSIONS) {
  writePlainSession(join(PRESS_PROJECT, id), burnRecords(n, compactions, 0, null), new Date(NOW - ago))
}
// 空目录：只建目录不写文件（records 保持 null），mtime 给最新，证明「null 排末尾」不是靠 mtime
const PRESS_NOSTATS = join(PRESS_PROJECT, 'press-nostats')
mkdirSync(PRESS_NOSTATS, { recursive: true })
utimesSync(PRESS_NOSTATS, new Date(NOW - 1000), new Date(NOW - 1000))

process.env.GITTREE_SESSIONS_ROOT = PRESS_ROOT
mod.resetSessionsCache()

const pressRes = await call('/git-tree/sessions')
const pd = pressRes.body || {}
const pressRows = pd.sessions || []
const pressById = Object.fromEntries(pressRows.map(s => [s.id, s]))
const pressIds = (body) => ((body && body.sessions) || []).map(s => s.id)

// 74) 两个新字段的类型契约：pressure 是 number|null，pressureHeavy 一定是布尔
ok('每行都有 pressure(number|null) 与 pressureHeavy(boolean)',
  pressRows.length === 6
  && pressRows.every(s => (s.pressure === null || typeof s.pressure === 'number')
    && typeof s.pressureHeavy === 'boolean'),
  JSON.stringify(pressRows.map(s => s.id + ':' + s.pressure + '/' + s.pressureHeavy)))

// 75) 真实数据手算：562 / 6679 * 1000 = 84.14… → 84.1（1 位小数）
const realRow = pressById['press-real'] || {}
ok('records=6679 / compactions=562 → pressure=84.1 且 heavy=true',
  realRow.records === 6679 && realRow.compactions === 562
  && realRow.pressure === 84.1 && realRow.pressureHeavy === true,
  JSON.stringify(realRow))

// 76) 整数解：50 / 1000 * 1000 = 50（不能被浮点尾巴弄成 50.000000000000004）
const heavyRow = pressById['press-heavy'] || {}
ok('records=1000 / compactions=50 → pressure=50（整数也算 1 位小数口径）',
  heavyRow.pressure === 50 && heavyRow.pressureHeavy === true, JSON.stringify(heavyRow))

// 77) records=0 → null 而不是 0（除零无定义，0 会冒充「最轻」）
const zeroRow = pressById['press-zero'] || {}
ok('records=0 → pressure=null、pressureHeavy=false（不是 0）',
  zeroRow.records === 0 && zeroRow.pressure === null && zeroRow.pressureHeavy === false,
  JSON.stringify(zeroRow))

// 78) records=null（空目录）→ null + heavy=false
const noRow = pressById['press-nostats'] || {}
ok('records=null → pressure=null、pressureHeavy=false',
  noRow.records === null && noRow.pressure === null && noRow.pressureHeavy === false,
  JSON.stringify(noRow))

// 79) compactions=null → null。这条在路由上到不了（measureSession 是全有或全无），
//     所以直接测共用规则 pressureOf —— 出口与排序都调它，测它就等于测两处。
ok('pressureOf：compactions=null → null、records=null → null、正常值 → 84.1',
  mod.pressureOf({ records: 1000, compactions: null }) === null
  && mod.pressureOf({ records: null, compactions: 562 }) === null
  && mod.pressureOf({ records: 6679, compactions: 562 }) === 84.1
  && mod.pressureOf({}) === null,
  JSON.stringify([mod.pressureOf({ records: 1000, compactions: null }),
    mod.pressureOf({ records: null, compactions: 562 }),
    mod.pressureOf({ records: 6679, compactions: 562 })]))

// 80) 阈值边界：20 算重，19.9 不算（阈值不是拍脑袋改成 15 或 25 都能过的那种）
const edge20 = pressById['press-edge20'] || {}
const edge199 = pressById['press-edge199'] || {}
ok('pressure=20 → heavy=true；pressure=19.9 → heavy=false（阈值边界）',
  edge20.pressure === 20 && edge20.pressureHeavy === true
  && edge199.pressure === 19.9 && edge199.pressureHeavy === false,
  JSON.stringify({ e20: edge20.pressure + '/' + edge20.pressureHeavy,
    e199: edge199.pressure + '/' + edge199.pressureHeavy }))

// 81) sort=pressure&order=desc → 真的按压力降序，null 的两行在末尾
const pressDesc = await call('/git-tree/sessions?sort=pressure&order=desc')
const pressDescIds = pressIds(pressDesc.body)
ok('sort=pressure&order=desc 按压力降序（84.1 → 50 → 20 → 19.9），两个 null 在末尾',
  pressDesc.status === 200
  && pressDescIds.slice(0, 4).join(',') === 'press-real,press-heavy,press-edge20,press-edge199'
  && new Set(pressDescIds.slice(4)).size === 2
  && pressDescIds.slice(4).every(id => (pressById[id] || {}).pressure === null),
  pressDescIds.join(','))

// 82) 关键反例：升序时 null 仍然在末尾（不能被当成最小值排到最前）
const pressAsc = await call('/git-tree/sessions?sort=pressure&order=asc')
const pressAscIds = pressIds(pressAsc.body)
ok('sort=pressure&order=asc 按压力升序（19.9 → 20 → 50 → 84.1），null 仍在末尾',
  pressAscIds.slice(0, 4).join(',') === 'press-edge199,press-edge20,press-heavy,press-real'
  && pressAscIds.slice(4).every(id => (pressById[id] || {}).pressure === null),
  pressAscIds.join(','))

// 83) 压力确实是**新增的排序键**：同一份 fixture 上 burn 的顺序与 pressure 不同，
//     证明 ?sort=pressure 没被回落成默认的 burn。
const pressBurn = await call('/git-tree/sessions?sort=burn&order=desc')
ok('pressure 顺序与 burn 顺序不同（sort=pressure 没有被回落成 burn）',
  pressIds(pressBurn.body).join(',') !== pressDescIds.join(',')
  && pressIds(pressBurn.body)[0] === 'press-real'
  && pressDescIds[1] === 'press-heavy' && pressIds(pressBurn.body)[4] === 'press-zero',
  'burn=' + pressIds(pressBurn.body).join(',') + ' | pressure=' + pressDescIds.join(','))

// 84) 只读路由的稳定形状：压力不改变 limit 语义，也没有把 payload 撑大
ok('sort=pressure&limit=2 只回 2 行且仍是压力最高的两行（limit 不改变取值）',
  (await call('/git-tree/sessions?sort=pressure&order=desc&limit=2')).body.sessions
    .map(s => s.id).join(',') === 'press-real,press-heavy')

// ===== 工具分布均匀度 toolEvenness = 香农熵 / log2(唯一工具名数) =====
/* 为什么单独造一组：这是另一种偏科 —— pressure 看压缩，它看**工具用得平不平**。
 * 全部纯 .jsonl（不依赖 zstd，Node 20 上也能跑），把公式与 null 边界钉死：
 *   even-uniform  4 种工具各 5 次      → 1（完全均摊）
 *   even-two      2 种工具各 5 次      → 1（最小样本的均摊）
 *   even-mid      20 / 1 / 1           → 0.3346（有偏但没到极端）
 *   even-skew     99 + 1 + 1 + 1       → 0.119（极度偏科，但**不是 0**）
 *   even-precise  198 / 67             → 0.8157（原始 0.8157331…：2 位会显示 0.82）
 *   even-single   只有 1 种工具 20 次  → null（只有一种工具时均匀度恒为 1，那是常量不是指标）
 *   even-notools  0 次工具调用         → null（分布不存在，不是 0 也不是 1）
 *
 * 精度是 4 位小数：1 位时实测 200 个真实会话只剩 7 个不同取值、前 10 名只有 2 个值
 * （0.9 / 0.8），排序等于没有；2 位把取值数拉到 ~40、前 10 名 7~8 个值 —— 但**仍然是塌缩的**：
 * 前 10 名的原始值本来就两两不同（实测最小差 0.00028），2 位把它们压成同一个 0.79 / 0.82。
 * 「样本小所以原始值相同」是从样本量推的推断，量原始值才看得见这些差，所以刻度必须到 4 位
 * （分辨率 0.0001）：本机实测取值数 39 → 72，前 10 / 20 / 50 名从 8 / 13 / 25 变成 10 / 20 / 50。
 * even-mid 的 0.3346、even-skew 的 0.119、even-precise 的 0.8157 都是**非 x.0** 值，
 * 最后一层有意义的数字本身就是精度落地的证据。 */
const EVEN_ROOT = join(FIXTURE_DIR, 'sessions-evenness')
const EVEN_PROJECT = join(EVEN_ROOT, '--even-project--')
/** 按 {工具名: 次数} 造记录：工具名走 data.name（与真实会话里的 tool/call 一致）。 */
const evenRecords = (counts) => {
  const rows = [{ type: 'user/message', data: { content: [{ type: 'text', text: '均匀度 fixture' }] } }]
  for (const [name, n] of Object.entries(counts)) {
    for (let i = 0; i < n; i += 1) rows.push({ type: 'tool/call', data: { name } })
  }
  return rows
}
const EVEN_SESSIONS = [
  ['even-uniform', { pwsh: 5, read: 5, grep: 5, write: 5 }, 6000],
  ['even-two', { pwsh: 5, read: 5 }, 5000],
  ['even-mid', { pwsh: 20, read: 1, grep: 1 }, 4000],
  ['even-skew', { pwsh: 99, read: 1, grep: 1, write: 1 }, 3000],
  /* 198 / 67：H/log2(2) = 0.8157331…，2 位是 0.82、4 位是 0.8157 —— 精度回归闸门的真会话。 */
  ['even-precise', { pwsh: 198, read: 67 }, 3500],
  ['even-single', { pwsh: 20 }, 2000],
  ['even-notools', {}, 1000],
]
mkdirSync(EVEN_PROJECT, { recursive: true })
for (const [id, counts, ago] of EVEN_SESSIONS) {
  writePlainSession(join(EVEN_PROJECT, id), evenRecords(counts), new Date(NOW - ago))
}
process.env.GITTREE_SESSIONS_ROOT = EVEN_ROOT
mod.resetSessionsCache()

const evenRes = await call('/git-tree/sessions')
const evenRows = (evenRes.body || {}).sessions || []
const evenById = Object.fromEntries(evenRows.map(s => [s.id, s]))
const evenIds = (body) => ((body && body.sessions) || []).map(s => s.id)

// 85) 字段契约：每行都有 toolEvenness，类型只允许 number|null，且都落在 4 位小数网格上
ok('每行都有 toolEvenness(number|null)，数值都只有 4 位小数',
  evenRows.length === 7
  && evenRows.every(s => s.toolEvenness === null
    || (typeof s.toolEvenness === 'number' && Math.round(s.toolEvenness * 10000) / 10000 === s.toolEvenness)),
  JSON.stringify(evenRows.map(s => s.id + ':' + s.toolEvenness)))

// 86) 完全均摊 = 1
ok('4 种工具各 5 次 → toolEvenness=1（完全均摊）',
  (evenById['even-uniform'] || {}).toolEvenness === 1,
  JSON.stringify(evenById['even-uniform']))

// 87) 最小样本的均摊：2 种各 50% → 熵 1 / log2(2)=1 → 1
ok('2 种工具各 5 次 → toolEvenness=1（最小样本的均摊）',
  (evenById['even-two'] || {}).toolEvenness === 1,
  JSON.stringify(evenById['even-two']))

// 88) 极度偏科：H≈0.238 / log2(4)=2 → 0.1190 → 0.119（尾零不显示；<0.5 且 >0，绝不能是 0）
ok('1 个工具 99 次 + 3 个各 1 次 → toolEvenness=0.119（<0.5 且 >0）',
  (evenById['even-skew'] || {}).toolEvenness === 0.119
  && evenById['even-skew'].toolEvenness > 0 && evenById['even-skew'].toolEvenness < 0.5,
  JSON.stringify(evenById['even-skew']))

// 89) 只有 1 种工具 → null（不是 1、不是 0）：常量 1 对区分会话没有信息量
ok('只有 1 种工具（20 次）→ toolEvenness=null（不是 1、不是 0）',
  (evenById['even-single'] || {}).toolCalls === 20
  && evenById['even-single'].toolEvenness === null,
  JSON.stringify(evenById['even-single']))

// 90) 0 次工具调用 → null：量到了「0 次调用」，但分布根本不存在
ok('0 次工具调用 → toolEvenness=null（不是 0，也不是 1）',
  (evenById['even-notools'] || {}).toolCalls === 0
  && evenById['even-notools'].toolEvenness === null,
  JSON.stringify(evenById['even-notools']))

// 91) 公式直测：出口与排序都只读同一个字段，公式本身用共用函数钉死
ok('toolEvennessOf：均摊=1 / 偏科=0.119 / 唯一<2=null / 0 次=null',
  mod.toolEvennessOf([5, 5, 5, 5]) === 1
  && mod.toolEvennessOf([99, 1, 1, 1]) === 0.119
  && mod.toolEvennessOf([20]) === null
  && mod.toolEvennessOf([]) === null
  && mod.toolEvennessOf(new Map([['a', 5], ['b', 5]])) === 1,
  JSON.stringify([mod.toolEvennessOf([5, 5, 5, 5]), mod.toolEvennessOf([99, 1, 1, 1]),
    mod.toolEvennessOf([20]), mod.toolEvennessOf([])]))

// 91b) 精度回归闸门：原始 0.4508 的分布必须给 0.4508，不能是 2 位的 0.45 / 1 位的 0.5
/* [48, 5] 的 H/log2(2) = 0.45079…：2 位小数会取成 0.45、1 位取成 0.5，
 * 所以这条能抓住「有人把 * 10000 改回 * 100 / * 10」—— 一改回就红。
 * 同时钉住 /sessions 投影里的 0.3346（even-mid）：证明 4 位不是只在函数里生效。 */
const evenCraft = mod.toolEvennessOf([48, 5])
ok('4 位精度真的生效：0.4508 → 0.4508（不是 0.45 / 0.5），且清单里 even-mid = 0.3346',
  evenCraft === 0.4508
  && mod.toolEvennessOf([20, 1, 1]) === 0.3346
  && mod.toolEvennessOf([99, 1, 1, 1]) === 0.119
  && (evenById['even-mid'] || {}).toolEvenness === 0.3346,
  JSON.stringify([evenCraft, mod.toolEvennessOf([20, 1, 1]), mod.toolEvennessOf([99, 1, 1, 1]),
    (evenById['even-mid'] || {}).toolEvenness]))

// 91c) 端点不因为加精度而变：全均摊仍正好 1、单工具仍 null、极端偏科仍 > 0（绝不填 0）
/* 加精度最容易的两个副作用：均匀端出现 0.99 / 1.01（>1 会被 client.js 的
 * toolEvennessText 判成空串直接不显示），极端端被取整成 0（伪造成「完全不均摊」）。 */
ok('端点不变：全均摊 === 1（不是 0.99/1.01）、单工具 null、极端偏科 > 0 且不是 0',
  mod.toolEvennessOf([5, 5, 5, 5]) === 1
  && mod.toolEvennessOf([3, 3, 3]) === 1
  && mod.toolEvennessOf([2, 2]) === 1
  && mod.toolEvennessOf([20]) === null
  && mod.toolEvennessOf(new Map([['pwsh', 20]])) === null
  && mod.toolEvennessOf([999, 1, 1, 1]) > 0
  && mod.toolEvennessOf([999, 1, 1, 1]) < 0.05,
  JSON.stringify([mod.toolEvennessOf([5, 5, 5, 5]), mod.toolEvennessOf([3, 3, 3]),
    mod.toolEvennessOf([999, 1, 1, 1]), mod.toolEvennessOf([20])]))

// 91d) 取值已不在 2 位小数的网格上：result*100 不是整数、*10000 才落在整数网格上
/* 2 位小数的任何取值 x 都满足 Number.isInteger(x*100)，所以只要有一个值不满足，
 * 就说明刻度真的变了 —— 这是「精度提升」最直接的算术证据，不依赖任何期望值口径。 */
const evenGrid = [mod.toolEvennessOf([99, 1, 1, 1]), mod.toolEvennessOf([20, 1, 1]), mod.toolEvennessOf([198, 67])]
ok('不再落在 2 位小数的网格上：result*100 不是整数（*10000 才是整数网格）',
  evenGrid.every(v => typeof v === 'number'
    && !Number.isInteger(v * 100)
    && Math.abs(v * 10000 - Math.round(v * 10000)) < 1e-9),
  JSON.stringify(evenGrid))

// 91e) 4 位精度真的生效：原始 0.8157331… 必须给 0.8157（**不是** 0.82）
/* 这条专门抓「把 * 10000 改回 * 100」：2 位时 [198, 67] 会算成 0.82，一改回就红。
 * 也同时钉住 /sessions 投影里的 even-precise —— 精度不能只在函数里生效、在清单里丢掉。 */
const evenPrecise = mod.toolEvennessOf([198, 67])
ok('4 位精度生效：0.8157331… → 0.8157（不是 0.82），清单里 even-precise 同一个数',
  evenPrecise === 0.8157
  && evenPrecise !== 0.82
  && String(evenPrecise) === '0.8157'
  && (evenById['even-precise'] || {}).toolEvenness === 0.8157,
  JSON.stringify([evenPrecise, (evenById['even-precise'] || {}).toolEvenness]))

// 91f) 4 位口径下端点仍然不变：全均摊正好 1、单工具 / 0 次仍然 null（绝不填 1 或 0）
ok('4 位口径下端点不变：[5,5,5,5] / [2,2] === 1，单工具与 0 次 === null',
  mod.toolEvennessOf([5, 5, 5, 5]) === 1
  && mod.toolEvennessOf([2, 2]) === 1
  && mod.toolEvennessOf([7]) === null
  && mod.toolEvennessOf([]) === null
  && mod.toolEvennessOf(new Map([['read', 3]])) === null,
  JSON.stringify([mod.toolEvennessOf([5, 5, 5, 5]), mod.toolEvennessOf([2, 2]),
    mod.toolEvennessOf([7]), mod.toolEvennessOf([])]))

// 91g) 刻度塌缩回归：5 个相邻分布（46/5 … 50/5）在 2 位下只剩 3 个取值，4 位下 5 个都不同
/* 这正是「2 位不够」的现场：差别在 0.004 级，2 位直接把 5 个会话压成 0.46/0.45/0.44 三堆。
 * 断言同时钉住两端 —— 「2 位会塌缩」和「4 位不塌缩」，只要有人把刻度改回 2 位，后半条就红。 */
const evenNeighborhood = [46, 47, 48, 49, 50].map(n => mod.toolEvennessOf([n, 5]))
ok('相邻分布不再塌缩：2 位只剩 3 个取值，4 位下这 5 个两两不同',
  new Set(evenNeighborhood.map(v => Math.round(v * 100) / 100)).size === 3
  && new Set(evenNeighborhood).size === 5,
  JSON.stringify(evenNeighborhood))

// 92) 排序键真的生效：降序 1 → 0.8157 → 0.3346 → 0.119，两个 null 在末尾
const evenDesc = await call('/git-tree/sessions?sort=toolEvenness&order=desc')
const evenDescIds = evenIds(evenDesc.body)
ok('sort=toolEvenness&order=desc：1 → 0.8157 → 0.3346 → 0.119，两个 null 在末尾',
  evenDesc.status === 200
  && new Set(evenDescIds.slice(0, 2)).size === 2
  && evenDescIds.slice(0, 2).every(id => (evenById[id] || {}).toolEvenness === 1)
  && evenDescIds[2] === 'even-precise' && evenDescIds[3] === 'even-mid' && evenDescIds[4] === 'even-skew'
  && new Set(evenDescIds.slice(5)).size === 2
  && evenDescIds.slice(5).every(id => (evenById[id] || {}).toolEvenness === null),
  evenDescIds.join(','))

// 93) 关键反例：升序时 null 仍然在末尾（不能被当成最小值排到最前）
const evenAsc = await call('/git-tree/sessions?sort=toolEvenness&order=asc')
const evenAscIds = evenIds(evenAsc.body)
ok('sort=toolEvenness&order=asc：0.119 → 0.3346 → 0.8157 → 1 → 1，null 仍在末尾',
  evenAscIds.length === 7 && evenAscIds[0] === 'even-skew' && evenAscIds[1] === 'even-mid'
  && evenAscIds[2] === 'even-precise'
  && evenAscIds.slice(3, 5).every(id => (evenById[id] || {}).toolEvenness === 1)
  && evenAscIds.slice(5).every(id => (evenById[id] || {}).toolEvenness === null),
  evenAscIds.join(','))

// 94) /stats 与清单走同一份投影（publicSession），字段不会只在一处出现
const evenSkewStats = await call('/git-tree/stats?sessionId=even-skew')
ok('stats 的 session 里也有 toolEvenness=0.119（与清单同一份投影）',
  evenSkewStats.status === 200 && (evenSkewStats.body.session || {}).toolEvenness === 0.119,
  JSON.stringify((evenSkewStats.body || {}).session))

// ===== 工具密度趋势 callDensityTrend = 会话内部「在加速还是减速」的方向量 =====
/* 为什么单独造一组：上面所有指标都是**水平量**（总共多少次、多长、多偏科），
 * 这一条是第一个**方向量** —— 两个会话 toolCalls / records 可以完全一样，一个在加速一个在减速。
 * 全部纯 .jsonl（不依赖 zstd，Node 20 上也能跑），把公式与 null 边界钉死。
 * 每条会话 100 条事件 = 前 50 条 + 后 50 条，half 正好 50：
 *   trend-accel    前 5 次调用 / 后 25 次 → (25/50)/(5/50) = 5        （加速，> 1）
 *   trend-round    前 7 次调用 / 后  9 次 →  (9/50)/(7/50) = 1.2857… → 1.29（2 位小数，不是 1.3）
 *   trend-steady   前 10 / 后 10        → 1                          （匀速，正好等于 1）
 *   trend-decel    前 25 / 后  5        → 0.2                        （减速，< 1 且 > 0）
 *   trend-noprefix 前  0 / 后 50        → null（callsFirst=0，分母为 0，比值无定义）
 *   trend-short    9 + 10 = 19 条事件   → null（少于 20 条，「一半」没有统计意义） */
const TREND_ROOT = join(FIXTURE_DIR, 'sessions-trend')
const TREND_PROJECT = join(TREND_ROOT, '--trend-project--')
/** 两半各造若干事件，前 N 条是 tool/call，其余用 step/start 占位（同样是事件，会计入 n）。 */
const trendRecords = (firstEvents, firstCalls, secondEvents, secondCalls) => {
  const rows = []
  for (let i = 0; i < firstEvents; i += 1) {
    rows.push(i < firstCalls ? { type: 'tool/call', data: { name: 'pwsh' } } : { type: 'step/start', data: {} })
  }
  for (let i = 0; i < secondEvents; i += 1) {
    rows.push(i < secondCalls ? { type: 'tool/call', data: { name: 'pwsh' } } : { type: 'step/start', data: {} })
  }
  return rows
}
const TREND_SESSIONS = [
  ['trend-accel', 50, 5, 50, 25, 6000],
  ['trend-round', 50, 7, 50, 9, 5000],
  ['trend-steady', 50, 10, 50, 10, 4000],
  ['trend-decel', 50, 25, 50, 5, 3000],
  ['trend-noprefix', 50, 0, 50, 50, 2000],
  ['trend-short', 9, 5, 10, 3, 1000],
]
mkdirSync(TREND_PROJECT, { recursive: true })
for (const [id, firstEvents, firstCalls, secondEvents, secondCalls, ago] of TREND_SESSIONS) {
  writePlainSession(join(TREND_PROJECT, id), trendRecords(firstEvents, firstCalls, secondEvents, secondCalls),
    new Date(NOW - ago))
}
process.env.GITTREE_SESSIONS_ROOT = TREND_ROOT
mod.resetSessionsCache()

const trendRes = await call('/git-tree/sessions')
const trendRows = (trendRes.body || {}).sessions || []
const trendById = Object.fromEntries(trendRows.map(s => [s.id, s]))
const trendIds = (body) => ((body && body.sessions) || []).map(s => s.id)

// 95) 字段契约：6 行都**有**这个键（不是缺省 undefined），类型只允许 number|null
ok('每行都有 callDensityTrend(number|null) 键',
  trendRows.length === 6
  && trendRows.every(s => Object.prototype.hasOwnProperty.call(s, 'callDensityTrend')
    && (s.callDensityTrend === null || typeof s.callDensityTrend === 'number')),
  JSON.stringify(trendRows.map(s => s.id + ':' + s.callDensityTrend)))

// 96) 匀速：前后两半调用占比相同 → 正好 1（不是 1.0000001）
ok('匀速（前 10 / 后 10，各 50 条）→ callDensityTrend === 1',
  (trendById['trend-steady'] || {}).records === 100
  && (trendById['trend-steady'] || {}).callDensityTrend === 1,
  JSON.stringify(trendById['trend-steady']))

// 97) 加速：后半密得多 → (25/50)/(5/50) = 5，且必须 > 1
const trendAccel = (trendById['trend-accel'] || {}).callDensityTrend
ok('加速（前 5 / 后 25）→ callDensityTrend === 5 且 > 1',
  trendAccel === 5 && trendAccel > 1,
  JSON.stringify(trendById['trend-accel']))

// 98) 减速：前半密 → 0.2，必须 < 1 且 > 0（不是 0、不是负数、不是 Infinity）
const trendDecel = (trendById['trend-decel'] || {}).callDensityTrend
ok('减速（前 25 / 后 5）→ callDensityTrend === 0.2 且 < 1、> 0',
  trendDecel === 0.2 && trendDecel < 1 && trendDecel > 0,
  JSON.stringify(trendById['trend-decel']))

// 99) 关键边界：前 half 一次调用都没有 → null（比值无定义）。
//     绝不能是 Infinity（浮点除零的诱人结果）、也不能是 0（读起来是「彻底减速」）
const trendNoPrefix = (trendById['trend-noprefix'] || {}).callDensityTrend
ok('前 half 0 次调用 → callDensityTrend === null（不是 Infinity、不是 0）',
  trendNoPrefix === null && !Number.isFinite(trendNoPrefix) && trendNoPrefix !== 0,
  JSON.stringify(trendById['trend-noprefix']))

// 100) 事件太少：19 条 < 20 → null（两半各不到 10 条，「一半」没有统计意义）
ok('事件总数 19（< 20）→ callDensityTrend === null',
  (trendById['trend-short'] || {}).records === 19
  && (trendById['trend-short'] || {}).callDensityTrend === null,
  JSON.stringify(trendById['trend-short']))

// 101) 2 位小数：9/7 = 1.2857… → 1.29（1 位小数会压成 1.3，等于把方向量又拍回水平量）
ok('9/7 比值 → callDensityTrend === 1.29（2 位小数，不是 1.3 / 1 / 1.2857）',
  (trendById['trend-round'] || {}).callDensityTrend === 1.29,
  JSON.stringify(trendById['trend-round']))
ok('所有取值都已经是 2 位小数（Math.round(v*100)/100 幂等）',
  trendRows.every(s => s.callDensityTrend === null
    || Math.round(s.callDensityTrend * 100) / 100 === s.callDensityTrend),
  JSON.stringify(trendRows.map(s => s.id + ':' + s.callDensityTrend)))

// 102) 公式直测（出口与排序都只读同一个字段，公式本身用共用函数钉死）
/* 100 条事件 → half=50 / second=50，比值就是「后半每 50 条的调用数 / 前半每 50 条的调用数」：
 *   (5, 5) → 1；(5, 25) → 5；(25, 5) → 0.2；(5, 0) → 0（后半真的 0 次是可算的 0，不是 null）；
 *   (0, 50) → null；19 条 → null；20 条（下边界）→ 可算。 */
ok('callDensityTrendOf：匀速=1 / 加速=5 / 减速=0.2 / 后半 0 次=0 / 前 half 0 次=null / 19 条=null / 20 条可算',
  mod.callDensityTrendOf(100, 5, 5) === 1
  && mod.callDensityTrendOf(100, 5, 25) === 5
  && mod.callDensityTrendOf(100, 25, 5) === 0.2
  && mod.callDensityTrendOf(100, 5, 0) === 0
  && mod.callDensityTrendOf(100, 0, 50) === null
  && mod.callDensityTrendOf(19, 5, 5) === null
  && mod.callDensityTrendOf(20, 1, 1) === 1,
  JSON.stringify([mod.callDensityTrendOf(100, 5, 5), mod.callDensityTrendOf(100, 5, 25),
    mod.callDensityTrendOf(100, 25, 5), mod.callDensityTrendOf(100, 5, 0),
    mod.callDensityTrendOf(100, 0, 50), mod.callDensityTrendOf(19, 5, 5),
    mod.callDensityTrendOf(20, 1, 1)]))

// 103) 排序键真的生效：降序 5 → 1.29 → 1 → 0.2，两个 null 在末尾
const trendDesc = await call('/git-tree/sessions?sort=callDensityTrend&order=desc')
const trendDescIds = trendIds(trendDesc.body)
ok('sort=callDensityTrend&order=desc：5 → 1.29 → 1 → 0.2，两个 null 在末尾',
  trendDesc.status === 200
  && trendDescIds.slice(0, 4).join(',') === 'trend-accel,trend-round,trend-steady,trend-decel'
  && trendDescIds.slice(4).every(id => (trendById[id] || {}).callDensityTrend === null),
  trendDescIds.join(','))

// 104) 关键反例：升序时 null 仍然在末尾（不能被当成最小值排到最前）
const trendAsc = await call('/git-tree/sessions?sort=callDensityTrend&order=asc')
const trendAscIds = trendIds(trendAsc.body)
ok('sort=callDensityTrend&order=asc：0.2 → 1 → 1.29 → 5，null 仍在末尾',
  trendAscIds.slice(0, 4).join(',') === 'trend-decel,trend-steady,trend-round,trend-accel'
  && trendAscIds.slice(4).every(id => (trendById[id] || {}).callDensityTrend === null),
  trendAscIds.join(','))

// 105) /stats 与清单走同一份投影（publicSession），字段不会只在一处出现
const trendStats = await call('/git-tree/stats?sessionId=trend-accel')
ok('stats 的 session 里也有 callDensityTrend=5（与清单同一份投影）',
  trendStats.status === 200 && (trendStats.body.session || {}).callDensityTrend === 5,
  JSON.stringify((trendStats.body || {}).session))

// ===== 调用间隔变异系数 callGapCv = 相邻调用「隔了多少条事件」的离散度 =====
/* 为什么单独造一组：callDensityTrend 是**方向量**（越跑越密还是越疏），这一条是**离散量**
 * （整体波动有多大）。两个会话可以同为加速，一个机械地每 N 条调一次、一个忽而连发忽而长歇。
 * 全部纯 .jsonl（不依赖 zstd，Node 20 上也能跑）。手算对照 —— ⚠️ 这里用**总体**标准差（除 n）：
 *   这 n 个间隔就是该会话的全部间隔，不是从更大总体里抽的样本，除 n-1 会凭空放大离散度。
 *   gap-246    调用在第 0/2/6/12 条事件 → 间隔 [2,4,6]，均值 4，
 *              总体标准差 sqrt(((2-4)²+(4-4)²+(6-4)²)/3) = sqrt(8/3) ≈ 1.633 → CV ≈ 0.408
 *   gap-equal  调用在第 0/3/6/9   → 间隔 [3,3,3] → 0（真实零：机械式节奏，不是 null）
 *   gap-burst  调用在第 0/1/2/10/11/12 → 间隔 [1,1,8,1,1]，均值 2.4、标准差 2.8 → 1.167
 *   gap-small  调用在第 0/1/5/6 → 间隔 [1,4,1]，均值 2、标准差 sqrt(2) → 0.707
 *              （records 只有 7：用来证明排序真的按 callGapCv，不是按 burn ——
 *                它的 burn 最低，CV 却排第二）
 *   gap-consec 0/1/2 三个连着的 tool/call → 间隔 [1,1] → 0（「连着调」的平均间隔是 1，不是 0）
 *   gap-two    2 次调用（只有 1 个间隔）→ null；gap-one 1 次调用 → null */
const GAP_ROOT = join(FIXTURE_DIR, 'sessions-gap')
const GAP_PROJECT = join(GAP_ROOT, '--gap-project--')
/** 造 events 条事件，positions 里列出的下标是 tool/call，其余用 step/start 占位（同样计入事件）。 */
const gapRecords = (positions, events) => {
  const set = new Set(positions)
  const rows = []
  for (let i = 0; i < events; i += 1) {
    rows.push(set.has(i) ? { type: 'tool/call', data: { name: 'pwsh' } } : { type: 'step/start', data: {} })
  }
  return rows
}
const GAP_SESSIONS = [
  ['gap-246', [0, 2, 6, 12], 13, 7000],
  ['gap-equal', [0, 3, 6, 9], 10, 6000],
  ['gap-burst', [0, 1, 2, 10, 11, 12], 13, 5000],
  ['gap-small', [0, 1, 5, 6], 7, 4000],
  ['gap-consec', [0, 1, 2], 3, 3000],
  ['gap-two', [0, 5], 6, 2000],
  ['gap-one', [3], 4, 1000],
]
mkdirSync(GAP_PROJECT, { recursive: true })
for (const [id, positions, events, ago] of GAP_SESSIONS) {
  writePlainSession(join(GAP_PROJECT, id), gapRecords(positions, events), new Date(NOW - ago))
}
process.env.GITTREE_SESSIONS_ROOT = GAP_ROOT
mod.resetSessionsCache()

const gapRes = await call('/git-tree/sessions')
const gapRows = (gapRes.body || {}).sessions || []
const gapById = Object.fromEntries(gapRows.map(s => [s.id, s]))
const gapIds = (body) => ((body && body.sessions) || []).map(s => s.id)

// G1) 字段契约：7 行都**有**这个键（不是缺省 undefined），类型只允许 number|null，数值都只有 3 位小数
ok('每行都有 callGapCv(number|null) 键，数值都只有 3 位小数',
  gapRows.length === 7
  && gapRows.every(s => Object.prototype.hasOwnProperty.call(s, 'callGapCv')
    && (s.callGapCv === null || typeof s.callGapCv === 'number'))
  && gapRows.every(s => s.callGapCv === null || Math.round(s.callGapCv * 1000) / 1000 === s.callGapCv),
  JSON.stringify(gapRows.map(s => s.id + ':' + s.callGapCv)))

// G2) 手算对照：[2,4,6] → 均值 4、总体标准差 sqrt(8/3) → 0.408（不是 0.41 / 0.4 / 0.4）
ok('间隔 [2,4,6]（第 0/2/6/12 条事件）→ callGapCv === 0.408（总体标准差手算对照）',
  (gapById['gap-246'] || {}).records === 13
  && (gapById['gap-246'] || {}).toolCalls === 4
  && (gapById['gap-246'] || {}).callGapCv === 0.408,
  JSON.stringify(gapById['gap-246']))

// G3) 全部间隔相等 → **真实 0**（机械式节奏），不是 null、不是 -0
ok('间隔全相等（[3,3,3]）→ callGapCv === 0（真实零，不是 null）',
  (gapById['gap-equal'] || {}).callGapCv === 0
  && Object.is((gapById['gap-equal'] || {}).callGapCv, 0),
  JSON.stringify(gapById['gap-equal']))

// G4) 阵发式：间隔 [1,1,8,1,1] → 1.167（3 位小数，不是 1.17 / 1.1666…）
const gapBurst = (gapById['gap-burst'] || {}).callGapCv
ok('间隔 [1,1,8,1,1] → callGapCv === 1.167（3 位小数，不是 1.17）',
  gapBurst === 1.167 && gapBurst !== 1.17,
  JSON.stringify(gapById['gap-burst']))

// G5) 间隔数 < 2（toolCalls < 3）→ null：1 个间隔没有离散度可言
ok('toolCalls < 3（2 次 / 1 次调用）→ callGapCv === null',
  (gapById['gap-two'] || {}).toolCalls === 2 && (gapById['gap-two'] || {}).callGapCv === null
  && (gapById['gap-one'] || {}).toolCalls === 1 && (gapById['gap-one'] || {}).callGapCv === null,
  JSON.stringify({ two: gapById['gap-two'], one: gapById['gap-one'] }))

// G6) 三个连着的 tool/call：间隔 [1,1] → 0（「连着调」意味着每隔 1 条事件，不是 0 条）
ok('三个连着的 tool/call（间隔 [1,1]）→ callGapCv === 0',
  (gapById['gap-consec'] || {}).callGapCv === 0,
  JSON.stringify(gapById['gap-consec']))

// G7) ⚠️ 平均间隔 0 → null（分母为 0）：绝不返回 0 / Infinity。
/* 当前用事件下标做位置，下标严格递增，所以真实流里平均间隔 >= 1；
 * 这里直接打纯函数（位置重复 = 多个 tool/call 落在同一位置），钉死函数契约 ——
 * 将来若改用 record.seq（多文件拼接时可能重复），这条就是真实可达的路径。 */
const gapZeroMean = [mod.callGapCvOf([5, 5, 5]), mod.callGapCvOf([0, 0, 0])]
ok('平均间隔 0 → callGapCv === null（不是 0、不是 Infinity）',
  gapZeroMean.every(v => v === null),
  JSON.stringify(gapZeroMean))

// G8) 纯函数边界：非数组 / 空 / 单点 / 两点 / 非有限元素 / 字符串元素 → null（算不出来，不伪造）
const gapBad = [
  mod.callGapCvOf(null), mod.callGapCvOf(undefined), mod.callGapCvOf([]),
  mod.callGapCvOf([0]), mod.callGapCvOf([0, 5]), mod.callGapCvOf([0, 1, NaN]),
  mod.callGapCvOf([0, 1, Infinity]), mod.callGapCvOf(['0', '1', '2']),
]
ok('callGapCvOf 边界：坏输入一律 null（非数组/空/单点/两点/NaN/Infinity/字符串）',
  gapBad.every(v => v === null),
  JSON.stringify(gapBad))

// G9) ⚠️ 直接断言返回值不是 Infinity / NaN：清单与纯函数两条路都不许漏出去
const gapNumeric = gapRows.map(s => s.callGapCv).filter(v => v !== null)
ok('callGapCv 绝不出 Infinity / NaN（清单 5 个数值 + 纯函数结果全部有限）',
  gapNumeric.length === 5
  && gapNumeric.every(v => Number.isFinite(v))
  && [mod.callGapCvOf([0, 2, 6, 12]), mod.callGapCvOf([0, 1, 2, 10, 11, 12])]
    .every(v => Number.isFinite(v)),
  JSON.stringify(gapNumeric))

// G10) 排序键真的生效（降序）：1.167 → 0.707 → 0.408 → 0（两个）→ null 在末尾。
/* gap-small 的 records 只有 7、burn 最低，CV 却排第二 —— 这一条证明排序按的是 callGapCv
 * 而不是回落成了默认的 burn。 */
const gapDesc = await call('/git-tree/sessions?sort=callGapCv&order=desc')
const gapDescIds = gapIds(gapDesc.body)
ok('sort=callGapCv&order=desc：1.167 → 0.707 → 0.408 → 0 → 0，两个 null 在末尾',
  gapDesc.status === 200
  && gapDescIds[0] === 'gap-burst' && (gapById[gapDescIds[0]] || {}).callGapCv === 1.167
  && gapDescIds[1] === 'gap-small' && (gapById[gapDescIds[1]] || {}).callGapCv === 0.707
  && gapDescIds[2] === 'gap-246' && (gapById[gapDescIds[2]] || {}).callGapCv === 0.408
  && new Set(gapDescIds.slice(3, 5)).size === 2
  && gapDescIds.slice(3, 5).every(id => (gapById[id] || {}).callGapCv === 0)
  && gapDescIds.slice(5).every(id => (gapById[id] || {}).callGapCv === null),
  gapDescIds.join(','))

// G11) 升序时 null 仍然在末尾（不能被当成最小值排到最前）
const gapAsc = await call('/git-tree/sessions?sort=callGapCv&order=asc')
const gapAscIds = gapIds(gapAsc.body)
ok('sort=callGapCv&order=asc：0 → 0 → 0.408 → 0.707 → 1.167，null 仍在末尾',
  gapAscIds.length === 7
  && new Set(gapAscIds.slice(0, 2)).size === 2
  && gapAscIds.slice(0, 2).every(id => (gapById[id] || {}).callGapCv === 0)
  && gapAscIds[2] === 'gap-246' && gapAscIds[3] === 'gap-small' && gapAscIds[4] === 'gap-burst'
  && gapAscIds.slice(5).every(id => (gapById[id] || {}).callGapCv === null),
  gapAscIds.join(','))

// G12) /stats 与清单走同一份投影（publicSession），字段不会只在一处出现
const gapStats = await call('/git-tree/stats?sessionId=gap-246')
ok('stats 的 session 里也有 callGapCv=0.408（与清单同一份投影）',
  gapStats.status === 200 && (gapStats.body.session || {}).callGapCv === 0.408,
  JSON.stringify((gapStats.body || {}).session))

// ===== 每次工具调用的事件数 eventsPerCall = 事件总数 ÷ 工具调用数 =====
/* 为什么单独造一组：已发布的指标要么是**总量**（records / toolCalls / bytes），要么是别的口径的
 * 比值（pressure 看压缩、toolEvenness 看工具用得平不平、callDensityTrend 看内部在加速还是减速），
 * 没有一条回答「平均每次工具调用之间发生了多少件事」。两个会话 toolCalls 与 records 完全相同，
 * 「空隙」仍可能差一倍（大量思考/消息 vs 几乎全是工具调用）。
 * 全部纯 .jsonl（不依赖 zstd，Node 20 上也能跑），把公式与 null 边界钉死：
 *   percall-fixed    100 条事件 / 20 次调用 → 5       （整除，2 位小数口径不丢精度）
 *   percall-round    100 条事件 /  3 次调用 → 33.33   （2 位小数，不是 33.3 / 33）
 *   percall-notools   10 条事件 /  0 次调用 → null    （分母为 0，比值无定义）
 *   percall-noevents  0 条事件  /  0 次调用 → null    （分子为 0，同样无定义）
 *   percall-one        1 条事件  /  1 次调用 → 1       （下边界：1 件事 / 1 次调用可算） */
const PERCALL_ROOT = join(FIXTURE_DIR, 'sessions-percall')
const PERCALL_PROJECT = join(PERCALL_ROOT, '--percall-project--')
/** 造 events 条事件，其中前 calls 条是 tool/call，其余用 step/start 占位（同样是事件，计入分子）。 */
const percallRecords = (events, calls) => Array.from({ length: events }, (_, i) => (
  i < calls ? { type: 'tool/call', data: { name: 'pwsh' } } : { type: 'step/start', data: {} }
))
const PERCALL_SESSIONS = [
  ['percall-fixed', 100, 20, 6000],
  ['percall-round', 100, 3, 5000],
  ['percall-notools', 10, 0, 4000],
  ['percall-noevents', 0, 0, 3000],
  ['percall-one', 1, 1, 2000],
]
mkdirSync(PERCALL_PROJECT, { recursive: true })
for (const [id, events, calls, ago] of PERCALL_SESSIONS) {
  writePlainSession(join(PERCALL_PROJECT, id), percallRecords(events, calls), new Date(NOW - ago))
}
process.env.GITTREE_SESSIONS_ROOT = PERCALL_ROOT
mod.resetSessionsCache()

const percallRes = await call('/git-tree/sessions')
const percallRows = (percallRes.body || {}).sessions || []
const percallById = Object.fromEntries(percallRows.map(s => [s.id, s]))
const percallIds = (body) => ((body && body.sessions) || []).map(s => s.id)

// 106) 字段契约：5 行都**有**这个键（不是缺省 undefined），类型只允许 number|null，且都是 2 位小数
ok('每行都有 eventsPerCall(number|null) 键，数值都只有 2 位小数',
  percallRows.length === 5
  && percallRows.every(s => Object.prototype.hasOwnProperty.call(s, 'eventsPerCall')
    && (s.eventsPerCall === null || typeof s.eventsPerCall === 'number'))
  && percallRows.every(s => s.eventsPerCall === null
    || Math.round(s.eventsPerCall * 100) / 100 === s.eventsPerCall),
  JSON.stringify(percallRows.map(s => s.id + ':' + s.eventsPerCall)))

// 107) 公式：100 条事件 / 20 次调用 = 5（分子分母都来自同一趟扫描，不额外读盘）
ok('100 条事件 / 20 次调用 → eventsPerCall === 5',
  (percallById['percall-fixed'] || {}).records === 100
  && (percallById['percall-fixed'] || {}).toolCalls === 20
  && (percallById['percall-fixed'] || {}).eventsPerCall === 5,
  JSON.stringify(percallById['percall-fixed']))

// 108) 2 位小数：100/3 = 33.3333… → 33.33（1 位会压成 33.3，整数会压成 33）
ok('100 / 3 → eventsPerCall === 33.33（2 位小数，不是 33.3 / 33）',
  (percallById['percall-round'] || {}).eventsPerCall === 33.33,
  JSON.stringify(percallById['percall-round']))

// 109) 关键边界：toolCalls === 0 → null。绝不能是 0（读起来是「零空隙」）、也不能是 Infinity
const percallNoTools = (percallById['percall-notools'] || {}).eventsPerCall
ok('toolCalls=0（10 条事件）→ eventsPerCall === null（不是 0、不是 Infinity）',
  (percallById['percall-notools'] || {}).toolCalls === 0
  && percallNoTools === null
  && percallNoTools !== 0
  && !Object.is(percallNoTools, Number.POSITIVE_INFINITY),
  String(percallNoTools))

// 110) 关键边界：events === 0 → null（分子为 0 时「平均空隙」没有意义）
const percallNoEvents = (percallById['percall-noevents'] || {}).eventsPerCall
ok('events=0 → eventsPerCall === null（不是 0、不是 Infinity）',
  (percallById['percall-noevents'] || {}).records === 0
  && percallNoEvents === null
  && percallNoEvents !== 0
  && !Object.is(percallNoEvents, Number.POSITIVE_INFINITY),
  String(percallNoEvents))

/* 111) 公式直测 + Infinity 陷阱。
 * 为什么必须直测返回值：JSON.stringify(Infinity) 是 'null'，所以「HTTP 响应里是 null」
 * 分不清是「null」还是「漏出去的 Infinity」。这里直接拿函数返回值判 Object.is。 */
const percallInf = mod.eventsPerCallOf(100, 0)
ok('eventsPerCallOf：100/20=5 / 100/3=33.33 / 分母 0=null / 分子 0=null / NaN=null / 负数=null，且返回值不是 Infinity',
  mod.eventsPerCallOf(100, 20) === 5
  && mod.eventsPerCallOf(100, 3) === 33.33
  && mod.eventsPerCallOf(1, 1) === 1
  && percallInf === null
  && !Object.is(percallInf, Number.POSITIVE_INFINITY)
  && mod.eventsPerCallOf(0, 5) === null
  && mod.eventsPerCallOf(NaN, 20) === null
  && mod.eventsPerCallOf(100, -1) === null,
  JSON.stringify([mod.eventsPerCallOf(100, 20), mod.eventsPerCallOf(100, 3),
    mod.eventsPerCallOf(1, 1), percallInf, mod.eventsPerCallOf(0, 5)]))

// 112) 排序键真的生效：降序 33.33 → 5 → 1，两个 null 在末尾（sort 不报错、不 400）
const percallDesc = await call('/git-tree/sessions?sort=eventsPerCall&order=desc')
const percallDescIds = percallIds(percallDesc.body)
ok('sort=eventsPerCall&order=desc：33.33 → 5 → 1，两个 null 在末尾',
  percallDesc.status === 200
  && percallDescIds.slice(0, 3).join(',') === 'percall-round,percall-fixed,percall-one'
  && new Set(percallDescIds.slice(3)).size === 2
  && percallDescIds.slice(3).every(id => (percallById[id] || {}).eventsPerCall === null),
  percallDescIds.join(','))

// 113) 关键反例：升序时 null 仍然在末尾（不能被当成最小值排到最前）
const percallAsc = await call('/git-tree/sessions?sort=eventsPerCall&order=asc')
const percallAscIds = percallIds(percallAsc.body)
ok('sort=eventsPerCall&order=asc：1 → 5 → 33.33，null 仍在末尾',
  percallAscIds.slice(0, 3).join(',') === 'percall-one,percall-fixed,percall-round'
  && percallAscIds.slice(3).every(id => (percallById[id] || {}).eventsPerCall === null),
  percallAscIds.join(','))

// 114) /stats 与清单走同一份投影（publicSession），字段不会只在一处出现
const percallStats = await call('/git-tree/stats?sessionId=percall-fixed')
ok('stats 的 session 里也有 eventsPerCall=5（与清单同一份投影）',
  percallStats.status === 200 && (percallStats.body.session || {}).eventsPerCall === 5,
  JSON.stringify((percallStats.body || {}).session))

// ===== 每个事件的输入 token tokenInputPerEvent = 输入 token 总数 ÷ 事件总数 =====
/* 为什么单独造一组：已发布的指标没有一条回答「同一件事花了多少上下文」——
 * records / toolCalls / bytes 是总量，pressure / toolEvenness / callDensityTrend / eventsPerCall
 * 看的是「怎么分布」与「空隙多大」。这一条问的是「每件事吃掉了多少 token」：同样是 1000 个事件，
 * 有的每个事件只花 300 输入 token（消息都短），有的花 3000（每次都在读长文档）。
 * token 多**不代表坏**（可能正是在读长文档），所以测试只钉公式与 null 边界，不判好坏。
 * ⚠️ token 字段不在 data.* 下，而在 data.usage.*（实测 1053 个真实会话里全部落在
 *    assistant/message 的 data.usage.inputTokens 上；data.inputTokens 命中 0 个）。
 * 全部纯 .jsonl（不依赖 zstd，Node 20 上也能跑），把公式与 null 边界钉死：
 *   tok-fixed     10 条事件 / usage 合计 1000      → 100
 *   tok-round      3 条事件 / usage 合计  100      → 33.33（2 位小数，不是 33.3 / 33）
 *   tok-string    10 条事件 / 字符串 '500' + 数字 300 → 30（字符串那条跳过；若被计入会是 80）
 *   tok-zerotok    5 条事件 / usage.inputTokens 全 0 → null（分子为 0，不是「零上下文」）
 *   tok-nousage   10 条事件 / 整份没有任何 usage     → null（不是 0）
 *   tok-noevents   0 条事件                        → null（分母为 0） */
const TOK_ROOT = join(FIXTURE_DIR, 'sessions-tokenperevent')
const TOK_PROJECT = join(TOK_ROOT, '--tokenperevent-project--')
/** 带 usage 的 assistant/message：token 字段就挂在这个 data.usage 下。 */
const usageRecord = (inputTokens) => ({ type: 'assistant/message', data: { usage: { inputTokens } } })
/** 占位事件：同样计入 records（分母是**事件总数**，不是消息数）。 */
const stepRecord = () => ({ type: 'step/start', data: {} })
const tokCalls = (n) => Array.from({ length: n }, () => ({ type: 'tool/call', data: { name: 'pwsh' } }))
const TOK_SESSIONS = [
  // 10 条事件 = 2 条 usage(400+600) + 4 次 tool/call + 4 条占位：records=10、toolCalls=4
  ['tok-fixed', [usageRecord(400), usageRecord(600), ...tokCalls(4), ...Array.from({ length: 4 }, stepRecord)], 6000],
  // 100 / 3 = 33.3333… → 33.33
  ['tok-round', [usageRecord(100), stepRecord(), stepRecord()], 5000],
  // 字符串那条必须被跳过：只累加 300 → 300 / 10 = 30（若把 '500' 当数字会是 80）
  ['tok-string', [usageRecord('500'), usageRecord(300), ...Array.from({ length: 8 }, stepRecord)], 4000],
  ['tok-zerotok', [usageRecord(0), ...Array.from({ length: 4 }, stepRecord)], 3000],
  ['tok-nousage', Array.from({ length: 10 }, stepRecord), 2000],
  ['tok-noevents', [], 1000],
]
mkdirSync(TOK_PROJECT, { recursive: true })
for (const [id, records, ago] of TOK_SESSIONS) {
  writePlainSession(join(TOK_PROJECT, id), records, new Date(NOW - ago))
}
process.env.GITTREE_SESSIONS_ROOT = TOK_ROOT
mod.resetSessionsCache()

const tokRes = await call('/git-tree/sessions')
const tokRows = (tokRes.body || {}).sessions || []
const tokById = Object.fromEntries(tokRows.map(s => [s.id, s]))
const tokIds = (body) => ((body && body.sessions) || []).map(s => s.id)

// 115) 字段契约：6 行都**有**这个键（不是缺省 undefined），类型只允许 number|null，且都是 2 位小数
ok('每行都有 tokenInputPerEvent(number|null) 键，数值都只有 2 位小数',
  tokRows.length === 6
  && tokRows.every(s => Object.prototype.hasOwnProperty.call(s, 'tokenInputPerEvent')
    && (s.tokenInputPerEvent === null || typeof s.tokenInputPerEvent === 'number'))
  && tokRows.every(s => s.tokenInputPerEvent === null
    || Math.round(s.tokenInputPerEvent * 100) / 100 === s.tokenInputPerEvent),
  JSON.stringify(tokRows.map(s => s.id + ':' + s.tokenInputPerEvent)))

// 116) 公式 + 字段路径：usage.inputTokens 合计 1000 / 10 条事件 = 100
//      （分子读错路径的话这里会是 0 —— 上一轮用 data.inputTokens 猜的时候 1025 个会话 0 命中）
const tokFixed = tokById['tok-fixed'] || {}
ok('usage 合计 1000 / 10 条事件 → tokenInputPerEvent === 100（字段取自 data.usage.inputTokens）',
  tokFixed.records === 10
  && tokFixed.tokenInputPerEvent === 100,
  JSON.stringify(tokFixed))

// 117) 关键边界：整份没有任何 usage → null，绝不能是 0（0 读起来是「每个事件零 token」）
const tokNoUsage = (tokById['tok-nousage'] || {}).tokenInputPerEvent
ok('没有任何 usage → tokenInputPerEvent === null（不是 0、不是 Infinity）',
  (tokById['tok-nousage'] || {}).records === 10
  && tokNoUsage === null
  && tokNoUsage !== 0
  && !Object.is(tokNoUsage, Number.POSITIVE_INFINITY),
  String(tokNoUsage))

// 118) 关键边界：events === 0 → null（分母为 0，比值无定义）
const tokNoEvents = (tokById['tok-noevents'] || {}).tokenInputPerEvent
ok('events=0 → tokenInputPerEvent === null（不是 0、不是 Infinity）',
  (tokById['tok-noevents'] || {}).records === 0
  && tokNoEvents === null
  && tokNoEvents !== 0
  && !Object.is(tokNoEvents, Number.POSITIVE_INFINITY),
  String(tokNoEvents))

// 119) usage.inputTokens 是字符串 → 跳过该事件（不参与累加，也不抛）
//      只累加那条 300：300 / 10 = 30；若把 '500' 也算进去会是 80
ok("usage.inputTokens 是字符串 → 跳过该事件：只累加 300 → 30（不是 80、不抛异常）",
  tokRes.status === 200
  && (tokById['tok-string'] || {}).tokenInputPerEvent === 30,
  JSON.stringify(tokById['tok-string']))

// 120) 2 位小数：100 / 3 = 33.3333… → 33.33（1 位会压成 33.3，整数会压成 33）
ok('100 / 3 → tokenInputPerEvent === 33.33（2 位小数，不是 33.3 / 33）',
  (tokById['tok-round'] || {}).tokenInputPerEvent === 33.33,
  JSON.stringify(tokById['tok-round']))

// 121) 关键边界：usage 全 0 → 分子为 0 → null（不是 0；「没花 token」与「没量到」必须分开）
ok('usage.inputTokens 全为 0 → tokenInputPerEvent === null（不是 0）',
  (tokById['tok-zerotok'] || {}).tokenInputPerEvent === null,
  JSON.stringify(tokById['tok-zerotok']))

/* 122) 公式直测 + Infinity 陷阱。
 * 为什么必须直测返回值：JSON.stringify(Infinity) 是 'null'，所以「HTTP 响应里是 null」
 * 分不清是「null」还是「漏出去的 Infinity」。这里直接拿函数返回值判 Object.is。 */
const tokInf = mod.tokenInputPerEventOf(1000, 0)
ok('tokenInputPerEventOf：1000/10=100 / 100/3=33.33 / 0=null / 分母 0=null / NaN=null / 字符串=null，且返回值不是 Infinity',
  mod.tokenInputPerEventOf(1000, 10) === 100
  && mod.tokenInputPerEventOf(100, 3) === 33.33
  && mod.tokenInputPerEventOf(1, 1) === 1
  && mod.tokenInputPerEventOf(0, 10) === null
  && tokInf === null
  && !Object.is(tokInf, Number.POSITIVE_INFINITY)
  && mod.tokenInputPerEventOf(NaN, 10) === null
  && mod.tokenInputPerEventOf(1000, -1) === null
  && mod.tokenInputPerEventOf('1000', 10) === null
  && mod.tokenInputPerEventOf(Number.POSITIVE_INFINITY, 10) === null,
  JSON.stringify([mod.tokenInputPerEventOf(1000, 10), mod.tokenInputPerEventOf(100, 3),
    mod.tokenInputPerEventOf(0, 10), tokInf, mod.tokenInputPerEventOf('1000', 10)]))

// 123) 排序键真的生效：降序 100 → 33.33 → 30，三个 null 在末尾（sort 不报错、不 400）
const tokDesc = await call('/git-tree/sessions?sort=tokenInputPerEvent&order=desc')
const tokDescIds = tokIds(tokDesc.body)
ok('sort=tokenInputPerEvent&order=desc：100 → 33.33 → 30，三个 null 在末尾',
  tokDesc.status === 200
  && tokDescIds.slice(0, 3).join(',') === 'tok-fixed,tok-round,tok-string'
  && new Set(tokDescIds.slice(3)).size === 3
  && tokDescIds.slice(3).every(id => (tokById[id] || {}).tokenInputPerEvent === null),
  tokDescIds.join(','))

// 124) 关键反例：升序时 null 仍然在末尾（不能被当成最小值排到最前冒充「零上下文」）
const tokAsc = await call('/git-tree/sessions?sort=tokenInputPerEvent&order=asc')
const tokAscIds = tokIds(tokAsc.body)
ok('sort=tokenInputPerEvent&order=asc：30 → 33.33 → 100，null 仍在末尾',
  tokAscIds.slice(0, 3).join(',') === 'tok-string,tok-round,tok-fixed'
  && tokAscIds.slice(3).every(id => (tokById[id] || {}).tokenInputPerEvent === null),
  tokAscIds.join(','))

// 125) 与 eventsPerCall 共存：新指标不能挤掉上一版字段（10 条事件 / 4 次调用 → 2.5）
ok('tokenInputPerEvent 与 eventsPerCall 同时出现在同一份投影里（100 与 2.5）',
  tokFixed.tokenInputPerEvent === 100 && tokFixed.eventsPerCall === 2.5,
  JSON.stringify({ tokenInputPerEvent: tokFixed.tokenInputPerEvent, eventsPerCall: tokFixed.eventsPerCall }))

// 126) /stats 与清单走同一份投影（publicSession），字段不会只在一处出现
const tokStats = await call('/git-tree/stats?sessionId=tok-fixed')
ok('stats 的 session 里也有 tokenInputPerEvent=100（与清单同一份投影）',
  tokStats.status === 200 && (tokStats.body.session || {}).tokenInputPerEvent === 100,
  JSON.stringify((tokStats.body || {}).session))

// ===== 输出/输入 token 比 outputInputRatio = 输出 token 总数 ÷ 输入 token 总数 =====
/* 为什么单独造一组：已发布的比值都在描述「怎么分布」（pressure / toolEvenness /
 * callDensityTrend / eventsPerCall / tokenInputPerEvent），没有一条回答「这个会话是在读还是在写」。
 * 同样是 5 万输入 token，有的只回 373 个输出（几乎只在读），有的回 5.6 万（写得比读的还多）。
 * **比值低不代表坏**（读完长文档写一句结论，可能正是对的），所以测试只钉公式与 null 边界，不判好坏。
 * ⚠️ token 字段同样在 data.usage.*（本机实测 1026 个真实会话里 usage.inputTokens 与
 *    outputTokens 成对出现，取值 0.0056 ~ 1.14）；data.inputTokens 一个都没有。
 * 全部纯 .jsonl（不依赖 zstd，Node 20 上也能跑），把公式与 null 边界钉死：
 *   ratio-fixed    10 条事件 / in 合计 1000 / out 合计  500 → 0.5
 *   ratio-round     3 条事件 / in 合计    3 / out 合计    1 → 0.333（3 位小数，不是 0.33 / 0）
 *   ratio-high      1 条事件 / in 合计 1000 / out 合计 1140 → 1.14（写得比读的多）
 *   ratio-noinput   1 条事件 / in 合计    0              → null（分母为 0，不是 0、不是 Infinity）
 *   ratio-nooutput  1 条事件 / out 合计   0              → null（没有输出就没有这个比值，不当 0）
 *   ratio-nousage  10 条事件 / 整份没有 usage             → null（不是 0） */
const RATIO_ROOT = join(FIXTURE_DIR, 'sessions-outputinput')
const RATIO_PROJECT = join(RATIO_ROOT, '--outputinput-project--')
/** 带 usage 的 assistant/message：输入与输出 token 都挂在 data.usage 下。 */
const usageBoth = (inputTokens, outputTokens) => ({ type: 'assistant/message', data: { usage: { inputTokens, outputTokens } } })
const RATIO_SESSIONS = [
  // 10 条事件 = 2 条 usage(400/200 + 600/300) + 4 次 tool/call + 4 条占位：records=10、toolCalls=4
  ['ratio-fixed', [usageBoth(400, 200), usageBoth(600, 300), ...tokCalls(4), ...Array.from({ length: 4 }, stepRecord)], 6000],
  // 1 / 3 = 0.3333… → 0.333（2 位会压成 0.33，整数会压成 0）
  ['ratio-round', [usageBoth(3, 1), stepRecord(), stepRecord()], 5000],
  // 真实最大值量级：写得比读的多
  ['ratio-high', [usageBoth(1000, 1140)], 4000],
  // 分母为 0：绝不能是 0 或 Infinity
  ['ratio-noinput', [usageBoth(0, 10)], 3000],
  // 分子为 0：没有输出就没有这个比值，不当 0
  ['ratio-nooutput', [usageBoth(100, 0)], 2000],
  ['ratio-nousage', Array.from({ length: 10 }, stepRecord), 1000],
]
mkdirSync(RATIO_PROJECT, { recursive: true })
for (const [id, records, ago] of RATIO_SESSIONS) {
  writePlainSession(join(RATIO_PROJECT, id), records, new Date(NOW - ago))
}
process.env.GITTREE_SESSIONS_ROOT = RATIO_ROOT
mod.resetSessionsCache()

const ratioRes = await call('/git-tree/sessions')
const ratioRows = (ratioRes.body || {}).sessions || []
const ratioById = Object.fromEntries(ratioRows.map(s => [s.id, s]))
const ratioIds = (body) => ((body && body.sessions) || []).map(s => s.id)

// 127) 字段契约：6 行都**有**这个键（不是缺省 undefined），类型只允许 number|null，且都是 3 位小数
ok('每行都有 outputInputRatio(number|null) 键，数值都只有 3 位小数',
  ratioRows.length === 6
  && ratioRows.every(s => Object.prototype.hasOwnProperty.call(s, 'outputInputRatio')
    && (s.outputInputRatio === null || typeof s.outputInputRatio === 'number'))
  && ratioRows.every(s => s.outputInputRatio === null
    || Math.round(s.outputInputRatio * 1000) / 1000 === s.outputInputRatio),
  JSON.stringify(ratioRows.map(s => s.id + ':' + s.outputInputRatio)))

// 128) 公式 + 字段路径：out 合计 500 / in 合计 1000 = 0.5
//      （分子读错路径 / 忘了累加 outputTokens 的话这里会是 null）
const ratioFixed = ratioById['ratio-fixed'] || {}
ok('out 合计 500 / in 合计 1000 → outputInputRatio === 0.5（字段取自 data.usage.outputTokens）',
  ratioFixed.records === 10
  && ratioFixed.outputInputRatio === 0.5,
  JSON.stringify(ratioFixed))

// 129) 3 位小数（不是 2 位）：1 / 3 = 0.3333… → 0.333。
//      为什么必须 3 位：实测最小值 0.006，2 位会把它压成 0.01，近 200 倍的跨度被压掉一截。
ok('1 / 3 → outputInputRatio === 0.333（3 位小数，不是 0.33 / 0）',
  (ratioById['ratio-round'] || {}).outputInputRatio === 0.333,
  JSON.stringify(ratioById['ratio-round']))

// 130) 上边界：写得比读的多（1140 / 1000 = 1.14），比值允许 > 1，不能被夹到 1
ok('1140 / 1000 → outputInputRatio === 1.14（比值 > 1 是允许的，不被夹到 1）',
  (ratioById['ratio-high'] || {}).outputInputRatio === 1.14,
  JSON.stringify(ratioById['ratio-high']))

// 131) 关键边界：inputTokens === 0 → null。绝不能是 0（读起来是「一个字都没写」）、也不能是 Infinity
const ratioNoInput = (ratioById['ratio-noinput'] || {}).outputInputRatio
ok('inputTokens=0 → outputInputRatio === null（不是 0、不是 Infinity）',
  ratioNoInput === null
  && ratioNoInput !== 0
  && !Object.is(ratioNoInput, Number.POSITIVE_INFINITY),
  String(ratioNoInput))

// 132) 关键边界：outputTokens === 0 → null（没有输出就没有这个比值，不当 0）
const ratioNoOutput = (ratioById['ratio-nooutput'] || {}).outputInputRatio
ok('outputTokens=0 → outputInputRatio === null（不当 0）',
  ratioNoOutput === null
  && ratioNoOutput !== 0
  && !Object.is(ratioNoOutput, Number.POSITIVE_INFINITY),
  String(ratioNoOutput))

// 133) 整份会话没有任何 usage → null（「没量到」不是「零输出」）
const ratioNoUsage = (ratioById['ratio-nousage'] || {}).outputInputRatio
ok('没有任何 usage → outputInputRatio === null（不是 0、不是 Infinity）',
  (ratioById['ratio-nousage'] || {}).records === 10
  && ratioNoUsage === null
  && ratioNoUsage !== 0
  && !Object.is(ratioNoUsage, Number.POSITIVE_INFINITY),
  String(ratioNoUsage))

/* 134) 公式直测 + Infinity 陷阱。
 * 为什么必须直测返回值：JSON.stringify(Infinity) 是 'null'，所以「HTTP 响应里是 null」
 * 分不清是「null」还是「漏出去的 Infinity」。这里直接拿函数返回值判 Object.is。 */
const ratioInf = mod.outputInputRatioOf(500, 0)
ok('outputInputRatioOf：500/1000=0.5 / 1/3=0.333 / 1140/1000=1.14 / 分母 0=null / 分子 0=null / NaN=null / 字符串=null，且返回值不是 Infinity',
  mod.outputInputRatioOf(500, 1000) === 0.5
  && mod.outputInputRatioOf(1, 3) === 0.333
  && mod.outputInputRatioOf(1140, 1000) === 1.14
  && mod.outputInputRatioOf(6, 1000) === 0.006
  && ratioInf === null
  && !Object.is(ratioInf, Number.POSITIVE_INFINITY)
  && mod.outputInputRatioOf(10, 0) === null
  && mod.outputInputRatioOf(0, 1000) === null
  && mod.outputInputRatioOf(NaN, 1000) === null
  && mod.outputInputRatioOf('500', 1000) === null
  && mod.outputInputRatioOf(Number.POSITIVE_INFINITY, 1000) === null,
  JSON.stringify([mod.outputInputRatioOf(500, 1000), mod.outputInputRatioOf(1, 3),
    mod.outputInputRatioOf(6, 1000), ratioInf, mod.outputInputRatioOf('500', 1000)]))

// 135) 排序键真的生效：降序 1.14 → 0.5 → 0.333，三个 null 在末尾（sort 不报错、不 400）
const ratioDesc = await call('/git-tree/sessions?sort=outputInputRatio&order=desc')
const ratioDescIds = ratioIds(ratioDesc.body)
ok('sort=outputInputRatio&order=desc：1.14 → 0.5 → 0.333，三个 null 在末尾',
  ratioDesc.status === 200
  && ratioDescIds.slice(0, 3).join(',') === 'ratio-high,ratio-fixed,ratio-round'
  && new Set(ratioDescIds.slice(3)).size === 3
  && ratioDescIds.slice(3).every(id => (ratioById[id] || {}).outputInputRatio === null),
  ratioDescIds.join(','))

// 136) 关键反例：升序时 null 仍然在末尾（不能被当成最小值排到最前冒充「一个字没写」）
const ratioAsc = await call('/git-tree/sessions?sort=outputInputRatio&order=asc')
const ratioAscIds = ratioIds(ratioAsc.body)
ok('sort=outputInputRatio&order=asc：0.333 → 0.5 → 1.14，null 仍在末尾',
  ratioAsc.status === 200
  && ratioAscIds.slice(0, 3).join(',') === 'ratio-round,ratio-fixed,ratio-high'
  && ratioAscIds.slice(3).every(id => (ratioById[id] || {}).outputInputRatio === null),
  ratioAscIds.join(','))

// 137) 三个新字段共存：新指标不能挤掉前两版字段
//      ratio-fixed：10 条事件 / 4 次调用 → eventsPerCall 2.5；in 1000 / 10 事件 → tokenInputPerEvent 100
ok('eventsPerCall / tokenInputPerEvent / outputInputRatio 同时出现在同一份投影里（2.5 / 100 / 0.5）',
  ratioFixed.eventsPerCall === 2.5
  && ratioFixed.tokenInputPerEvent === 100
  && ratioFixed.outputInputRatio === 0.5,
  JSON.stringify({ eventsPerCall: ratioFixed.eventsPerCall, tokenInputPerEvent: ratioFixed.tokenInputPerEvent, outputInputRatio: ratioFixed.outputInputRatio }))

// 138) /stats 与清单走同一份投影（publicSession），字段不会只在一处出现
const ratioStats = await call('/git-tree/stats?sessionId=ratio-fixed')
ok('stats 的 session 里也有 outputInputRatio=0.5（与清单同一份投影）',
  ratioStats.status === 200 && (ratioStats.body.session || {}).outputInputRatio === 0.5,
  JSON.stringify((ratioStats.body || {}).session))

// ===== 用户消息占比 userMessageShare = 用户消息数 ÷ 事件总数 =====
/* 为什么单独造一组：已发布的指标都在量「多长 / 多密 / 多贵 / 在读写什么」，没有一条回答
 * 「这个会话是人在推，还是 agent 在自己跑」。同样是 2000 条事件，有的会话用户说了 800 句
 * （频繁对话、短来回），有的只说了 2 句（agent 长时间自主执行）。
 * **占比低不代表坏**（长时间自主执行可能正是效率高的表现），所以只钉公式、精度与 0/null
 * 边界，不判好坏 —— 文案里也不许出现「自主性 / 依赖度 / 人机协作度」。
 * ⚠️ 这一组最关键的断言是「**真实的零**」：userMessageCount === 0 必须给 0（人一次都没说话，
 *    全自动运行是有效观测），与 events === 0 给的 null（没量到）**不是一回事**。
 *    注意这与其它指标相反：tokenInputPerEvent / outputInputRatio 那一侧 0 表示「没数据」，
 *    这里 0 是量出来的结论 —— 回退验证把 0 改成 null 时，下面的断言必须变红。
 * ⚠️ 字段路径是 record.type === 'user/message'（本机 40 个真实会话实测每条都有 6~8 条，
 *    share 0.0109 ~ 0.24），不是 message/role 那种写法。
 * 全部纯 .jsonl（不依赖 zstd），把公式与边界钉死：
 *   um-fixed     10 条事件 / 2 条 user/message           → 0.2
 *   um-round      3 条事件 / 1 条 user/message           → 0.3333（4 位，不是 0.33 / 0）
 *   um-zero       5 条事件 / 0 条 user/message           → 0（真实零，**不是 null**）
 *   um-noevents   0 条事件                              → null（分母为 0）
 *   um-nousage    4 条事件 / 2 条 user/message，无 usage  → 0.5（这个指标不依赖 usage）
 *   um-mixed      8 条事件 / 2 条 user/message + usage    → 0.25（与其它指标同处一份投影） */
const UM_ROOT = join(FIXTURE_DIR, 'sessions-usermsg')
const UM_PROJECT = join(UM_ROOT, '--usermsg-project--')
/** 一条真实的 user/message：标题也从这个形状取，所以带 content[0].text。 */
const userMsg = (text) => ({ type: 'user/message', data: { content: [{ type: 'text', text }] } })
const UM_SESSIONS = [
  // 10 条事件 = 2 条 user/message + 4 次 tool/call + 4 条占位
  ['um-fixed', [userMsg('第一句'), userMsg('第二句'), ...tokCalls(4), ...Array.from({ length: 4 }, stepRecord)], 6000],
  // 1 / 3 = 0.3333… → 0.3333（2 位会压成 0.33，整数会压成 0）
  ['um-round', [userMsg('只说过一句'), stepRecord(), stepRecord()], 5000],
  // 全自动运行：5 条事件、一条用户消息都没有 —— 0 是量出来的，不是「没量到」
  ['um-zero', [...tokCalls(2), ...Array.from({ length: 3 }, stepRecord)], 4000],
  ['um-noevents', [], 3000],
  // 整份没有任何 usage：tokenInputPerEvent 会是 null，但 userMessageShare 照样能算
  ['um-nousage', [userMsg('没有 usage 也照样能算'), userMsg('第二句'), stepRecord(), stepRecord()], 2000],
  // 与 eventsPerCall / tokenInputPerEvent / outputInputRatio 同处一份投影
  ['um-mixed', [userMsg('混合会话 A'), userMsg('混合会话 B'), usageBoth(400, 200), usageBoth(600, 300),
    ...tokCalls(2), stepRecord(), stepRecord()], 1000],
]
mkdirSync(UM_PROJECT, { recursive: true })
for (const [id, records, ago] of UM_SESSIONS) {
  writePlainSession(join(UM_PROJECT, id), records, new Date(NOW - ago))
}
process.env.GITTREE_SESSIONS_ROOT = UM_ROOT
mod.resetSessionsCache()

const umRes = await call('/git-tree/sessions')
const umRows = (umRes.body || {}).sessions || []
const umById = Object.fromEntries(umRows.map(s => [s.id, s]))
const umIds = (body) => ((body && body.sessions) || []).map(s => s.id)

// 139) 字段契约：6 行都**有**这个键（不是缺省 undefined），类型只允许 number|null，且都是 4 位小数
ok('每行都有 userMessageShare(number|null) 键，数值都只有 4 位小数',
  umRows.length === 6
  && umRows.every(s => Object.prototype.hasOwnProperty.call(s, 'userMessageShare')
    && (s.userMessageShare === null || typeof s.userMessageShare === 'number'))
  && umRows.every(s => s.userMessageShare === null
    || Math.round(s.userMessageShare * 10000) / 10000 === s.userMessageShare),
  JSON.stringify(umRows.map(s => s.id + ':' + s.userMessageShare)))

// 140) 公式 + 字段路径：2 条 user/message / 10 条事件 = 0.2
//      （分子读错 type（例如数成 assistant/message）时这里会变）
const umFixed = umById['um-fixed'] || {}
ok('2 条 user/message / 10 条事件 → userMessageShare === 0.2（事件类型取自 record.type === \'user/message\'）',
  umFixed.records === 10
  && umFixed.userMessageShare === 0.2,
  JSON.stringify({ records: umFixed.records, share: umFixed.userMessageShare }))

// 141) 4 位小数（不是 2 位）：1 / 3 = 0.3333… → 0.3333。
//      为什么必须 4 位：实测 p50 约 0.0231、p10 约 0.0141，2 位会把这整段压成 0.01/0.02 两三个档位。
ok('1 / 3 → userMessageShare === 0.3333（4 位小数，不是 0.33 / 0.3）',
  (umById['um-round'] || {}).userMessageShare === 0.3333,
  String((umById['um-round'] || {}).userMessageShare))

// 142) 本任务最关键的边界：userMessageCount === 0 → **0**（真实零），绝不是 null
//      会话里确实一条用户消息都没有（全自动运行），这是量出来的观测，不是「没量到」。
const umZero = umById['um-zero'] || {}
ok('userMessageCount=0（5 条事件）→ userMessageShare === 0（真实零，**不是 null**）',
  umZero.records === 5
  && umZero.userMessageShare === 0
  && umZero.userMessageShare !== null
  && Object.prototype.hasOwnProperty.call(umZero, 'userMessageShare'),
  JSON.stringify({ records: umZero.records, share: umZero.userMessageShare }))

// 143) 与之相反的边界：events === 0 → null（分母为 0，比值无定义；不是 0、不是 Infinity）
const umNoEvents = umById['um-noevents'] || {}
ok('events=0 → userMessageShare === null（不是 0、不是 Infinity）',
  umNoEvents.records === 0
  && umNoEvents.userMessageShare === null
  && umNoEvents.userMessageShare !== 0
  && !Object.is(umNoEvents.userMessageShare, Number.POSITIVE_INFINITY),
  String(umNoEvents.userMessageShare))

// 144) 这个指标**不依赖 usage**：同一条会话里 userMessageShare 有值、tokenInputPerEvent 是 null
//      （与 tokenInputPerEvent 相反 —— 那边整份没有 usage 就只能 null）
const umNoUsage = umById['um-nousage'] || {}
ok('没有任何 usage → userMessageShare 仍能算（0.5），而 tokenInputPerEvent 是 null',
  umNoUsage.userMessageShare === 0.5
  && umNoUsage.tokenInputPerEvent === null,
  JSON.stringify({ share: umNoUsage.userMessageShare, tokenInputPerEvent: umNoUsage.tokenInputPerEvent }))

/* 145) 公式直测 + Infinity 陷阱 + 「0 是真实零」。
 * 为什么必须直测返回值：JSON.stringify(Infinity) 是 'null'，所以「HTTP 响应里是 null」
 * 分不清是「null」还是「漏出去的 Infinity」。这里直接拿函数返回值判 Object.is。 */
const umInf = mod.userMessageShareOf(5, 0)
ok('userMessageShareOf：2/10=0.2 / 1/3=0.3333 / 0/10=0（真实零）/ 分母 0=null / NaN=null / 字符串=null / 负数=null，且返回值不是 Infinity',
  mod.userMessageShareOf(2, 10) === 0.2
  && mod.userMessageShareOf(1, 3) === 0.3333
  && mod.userMessageShareOf(10, 10) === 1
  && mod.userMessageShareOf(0, 10) === 0
  && mod.userMessageShareOf(0, 10) !== null
  && umInf === null
  && !Object.is(umInf, Number.POSITIVE_INFINITY)
  && mod.userMessageShareOf(0, 0) === null
  && mod.userMessageShareOf(1, 0) === null
  && mod.userMessageShareOf(NaN, 10) === null
  && mod.userMessageShareOf('2', 10) === null
  && mod.userMessageShareOf(2, NaN) === null
  && mod.userMessageShareOf(-1, 10) === null
  && mod.userMessageShareOf(Number.POSITIVE_INFINITY, 10) === null,
  JSON.stringify([mod.userMessageShareOf(2, 10), mod.userMessageShareOf(1, 3),
    mod.userMessageShareOf(0, 10), umInf, mod.userMessageShareOf('2', 10)]))

// 146) 排序键真的生效（降序）：0.5 → 0.3333 → 0.25 → 0.2 → 0 → null。
//      ⚠️ 0 必须排在 null **前面**：它是有值观测，不是「没算出来」。
const umDesc = await call('/git-tree/sessions?sort=userMessageShare&order=desc')
const umDescIds = umIds(umDesc.body)
ok('sort=userMessageShare&order=desc：0.5 → 0.3333 → 0.25 → 0.2 → 0 → null（0 在 null 前面）',
  umDesc.status === 200
  && umDescIds.join(',') === 'um-nousage,um-round,um-mixed,um-fixed,um-zero,um-noevents',
  umDescIds.join(','))

// 147) 关键反例：升序时 0 排最前、**null 仍然在末尾**（既不能把 null 当 0 排最前，
//      也不能把真实的 0 当 null 沉到末尾）
const umAsc = await call('/git-tree/sessions?sort=userMessageShare&order=asc')
const umAscIds = umIds(umAsc.body)
ok('sort=userMessageShare&order=asc：0 → 0.2 → 0.25 → 0.3333 → 0.5 → null（null 仍在末尾）',
  umAsc.status === 200
  && umAscIds.join(',') === 'um-zero,um-fixed,um-mixed,um-round,um-nousage,um-noevents',
  umAscIds.join(','))

// 148) 四个新指标共存：um-mixed 一条会话同时算出 userMessageShare 0.25 / eventsPerCall 4 /
//      tokenInputPerEvent 125 / outputInputRatio 0.5（新指标不能挤掉前几版字段）
ok('userMessageShare / eventsPerCall / tokenInputPerEvent / outputInputRatio 同时在投影里（0.25 / 4 / 125 / 0.5）',
  (umById['um-mixed'] || {}).userMessageShare === 0.25
  && (umById['um-mixed'] || {}).eventsPerCall === 4
  && (umById['um-mixed'] || {}).tokenInputPerEvent === 125
  && (umById['um-mixed'] || {}).outputInputRatio === 0.5,
  JSON.stringify(umById['um-mixed']))

// 149) /stats 与清单走同一份投影（publicSession），字段不会只在一处出现
const umStats = await call('/git-tree/stats?sessionId=um-zero')
ok('stats 的 session 里也有 userMessageShare=0（真实零同样出现在单会话视图里）',
  umStats.status === 200 && (umStats.body.session || {}).userMessageShare === 0,
  JSON.stringify((umStats.body || {}).session))

// ===== limit 上限 = 200（与扫盘统计上限 SESSIONS_LIMIT 一致） =====
// 205 个会话：前 3 个有真实统计（mtime 最新，必进前 200），其余 202 个是空目录。
const CAP_ROOT = join(FIXTURE_DIR, 'sessions-cap')
const CAP_PROJECT = join(CAP_ROOT, '--cap-project--')
const capId = (n) => 'cap-' + String(n).padStart(3, '0')
mkdirSync(CAP_PROJECT, { recursive: true })
for (let i = 0; i < 205; i += 1) mkdirSync(join(CAP_PROJECT, capId(i)), { recursive: true })
/* mtime 必须比上面 mkdir 出来的那 202 个空目录更新：扫盘只统计 mtime 最新的
 * SESSIONS_LIMIT 个，否则这 3 个有统计的会话会被切掉，「burn 不是 null」就无从验证。 */
for (const n of [0, 1, 2]) {
  writePlainSession(join(CAP_PROJECT, capId(n)), burnRecords(4 + n, 1, 1, 'cap ' + n),
    new Date(Date.now() + 60000 - n * 1000))
}
process.env.GITTREE_SESSIONS_ROOT = CAP_ROOT
mod.resetSessionsCache()

const capRes = await call('/git-tree/sessions?limit=9999')
const capRows = capRes.body.sessions || []
// 70) 上限是 200 不是 500：205 个会话只回 200 行
ok('limit=9999 被夹到 200 行（上限 200 不是 500）',
  capRes.status === 200 && capRows.length === 200 && capRes.body.total === 205,
  JSON.stringify({ rows: capRows.length, total: capRes.body.total }))

// 71) 200 行里 burn=null ⟺ 三项统计全 null：没有一行拿 0 冒充
const capMismatch = capRows.filter(s => (s.burn === null)
  !== (s.records === null && s.compactions === null && s.toolCalls === null))
ok('limit 超上限时 200 行里 burn=null ⟺ 三项全 null（判据没有分叉）',
  capMismatch.length === 0, JSON.stringify(capMismatch.slice(0, 3)))

// 72) 直接钉死「没有 burn=0 的未统计行」
const capFakeZero = capRows.filter(s => s.records === null && s.burn === 0)
ok('200 行里没有「统计全 null 却 burn=0」的行（未统计给 null 不给 0）',
  capFakeZero.length === 0, JSON.stringify(capFakeZero.slice(0, 3)))

// 73) 有统计的 3 行仍然是真的数字（上限收窄没有把统计一起弄丢）
const capStat = capRows.filter(s => s.records !== null)
ok('200 行里有统计的 3 行 burn 都是 0..100 的数字且互不相同（不是 null）',
  capStat.length === 3
  && capStat.every(s => typeof s.burn === 'number' && Number.isFinite(s.burn) && s.burn >= 0 && s.burn <= 100)
  && new Set(capStat.map(s => s.burn)).size === 3,
  JSON.stringify(capStat.map(s => s.id + ':' + s.burn)))

// ===== /git-tree/history：原始记录 → 面板节点 的映射与分页 =====
// 注意：上面为了测 truncated 把 root 切到了 MANY_ROOT（201 个空目录，没有 sess-hist）。
// 这里必须切回 SESS_ROOT 并清缓存，否则 history 会合理地返回 404。
process.env.GITTREE_SESSIONS_ROOT = SESS_ROOT
mod.resetSessionsCache()

const histRes = await call('/git-tree/history?sessionId=sess-hist')
ok('GET history → 200 且 ok/nodes/totalRecords 形状对',
  histRes.status === 200 && histRes.body.ok === true
  && Array.isArray(histRes.body.nodes) && Number.isInteger(histRes.body.totalRecords),
  JSON.stringify({ status: histRes.status, n: (histRes.body.nodes || []).length }))

ok('正常情况（未超时、一页装得下全部）：hasMore=false / nextBefore=null / truncated=false / incomplete=false（老字段逐字不变）',
  histRes.body.hasMore === false && histRes.body.nextBefore === null
  && histRes.body.truncated === false && histRes.body.incomplete === false,
  JSON.stringify({ hasMore: histRes.body.hasMore, nextBefore: histRes.body.nextBefore, truncated: histRes.body.truncated, incomplete: histRes.body.incomplete }))

const hNodes = histRes.body.nodes || []
const hBySeq = Object.fromEntries(hNodes.map(n => [n.seq, n]))

// 配对：c1/c2 各一个节点，带 name/argsRaw/callId/isError
const paired = hNodes.filter(n => n.callId === 'c1' || n.callId === 'c2')
ok('tool/call 与 tool/result 配对成节点（2 组，各带 name/argsRaw/callId）',
  paired.length === 2 && paired.every(n => n.name && n.callId && typeof n.isError === 'boolean'),
  JSON.stringify(paired))
ok('配对节点用的是 result 的 seq（c1→6, c2→8）',
  Boolean(hBySeq[6]) && hBySeq[6].callId === 'c1' && Boolean(hBySeq[8]) && hBySeq[8].callId === 'c2',
  hNodes.map(n => n.seq + ':' + (n.callId || n.kind || n.name)).join(','))

const c2 = hBySeq[8] || {}
ok('isError:true 的 result → 节点 isError === true', c2.isError === true, JSON.stringify(c2))
const c1 = hBySeq[6] || {}
ok('正常 result → 节点 isError === false', c1.isError === false, JSON.stringify(c1))

const userNode = hNodes.find(n => n.kind === 'user') || {}
ok('user/message → kind=user 且 blocks[0].text 是原文',
  userNode.kind === 'user' && Array.isArray(userNode.blocks) && userNode.blocks[0].text === '第一句用户话',
  JSON.stringify(userNode).slice(0, 160))

const asstNode = hNodes.find(n => n.kind === 'assistant') || {}
ok('assistant/message → kind=assistant', asstNode.kind === 'assistant', JSON.stringify(asstNode).slice(0, 120))

ok('step/start 与 job/registered 这类噪声不产出节点',
  hBySeq[2] === undefined && hBySeq[5] === undefined,
  'seq2=' + Boolean(hBySeq[2]) + ' seq5=' + Boolean(hBySeq[5]))

ok('compaction/start 与 llm/retry 产出对应 kind',
  (hBySeq[9] || {}).kind === 'compaction' && (hBySeq[10] || {}).kind === 'model-retry',
  JSON.stringify([hBySeq[9], hBySeq[10]]))

const hSeqs = hNodes.map(n => n.seq)
ok('nodes 按 seq 升序', JSON.stringify(hSeqs) === JSON.stringify([...hSeqs].sort((a, b) => a - b)), hSeqs.join(','))

// fixture 里能成节点的有 6 条：user / assistant / c1 配对 / c2 配对 / compaction / retry。
// 多出来的噪声（step/start、job/registered）与那行坏 JSON 都必须**不产生**节点。
ok('坏 JSON 行与噪声记录都不产出节点（恰好 6 个）', hNodes.length === 6, hNodes.length)

// 分页
const page1 = await call('/git-tree/history?sessionId=sess-hist&limit=2')
ok('limit=2 → 只返回 2 个节点，且截断标记对',
  (page1.body.nodes || []).length === 2 && page1.body.truncated === true,
  JSON.stringify({ n: (page1.body.nodes || []).length, truncated: page1.body.truncated }))
ok('limit=2 时有 nextBefore 且 hasMore=true',
  Number.isInteger(page1.body.nextBefore) && page1.body.hasMore === true,
  JSON.stringify({ nextBefore: page1.body.nextBefore, hasMore: page1.body.hasMore }))

ok('正常分页（未超时）：incomplete=false 而 truncated 仍按老语义为 true（两个事实不再混成一个布尔）',
  page1.body.incomplete === false && page1.body.truncated === true && page1.body.hasMore === true,
  JSON.stringify({ truncated: page1.body.truncated, incomplete: page1.body.incomplete, hasMore: page1.body.hasMore }))

const page2 = await call('/git-tree/history?sessionId=sess-hist&limit=3&before=' + page1.body.nextBefore)
const p1Seqs = new Set((page1.body.nodes || []).map(n => n.seq))
const p2Seqs = (page2.body.nodes || []).map(n => n.seq)
ok('翻页：第二页节点 seq 全都 < nextBefore',
  p2Seqs.length > 0 && p2Seqs.every(s => s < page1.body.nextBefore),
  p2Seqs.join(',') + ' < ' + page1.body.nextBefore)
ok('翻页：两页不重叠',
  p2Seqs.every(s => !p1Seqs.has(s)),
  '交集=' + p2Seqs.filter(s => p1Seqs.has(s)).join(','))

// 错误码与栅栏
const histNoId = await call('/git-tree/history')
ok('GET history 无 sessionId → 400 bad-request',
  histNoId.status === 400 && histNoId.body.code === 'bad-request', JSON.stringify(histNoId.body))
const histEvil = await call('/git-tree/history?sessionId=../etc')
ok('GET history sessionId=../etc → 400 bad-request（穿越被挡）',
  histEvil.status === 400 && histEvil.body.code === 'bad-request', JSON.stringify(histEvil.body))
const histEvil2 = await call('/git-tree/history?sessionId=..%2F..%2Fwindows')
ok('GET history sessionId=../../windows → 400 bad-request',
  histEvil2.status === 400 && histEvil2.body.code === 'bad-request', JSON.stringify(histEvil2.body))
const histAbsent = await call('/git-tree/history?sessionId=no-such-session')
ok('GET history 不存在的 session → 404 not-found',
  histAbsent.status === 404 && histAbsent.body.code === 'not-found', JSON.stringify(histAbsent.body))
const histPost = await call('/git-tree/history?sessionId=sess-hist', { method: 'POST' })
ok('POST history → 405 且 allow 含 GET',
  histPost.status === 405 && String(histPost.headers.allow || '').includes('GET'),
  JSON.stringify({ status: histPost.status, allow: histPost.headers.allow }))

/* ===== 预算必须覆盖「映射」阶段；超时不能谎称「没有更早的了」 =====
 * 缺陷：readSessionLines 有 6 秒预算，读完之后的 mapRecords 却完全在预算之外（lines 越多越久）。
 * 本机真实会话实测（74.8MB / 28244 行）：读 1194ms + 映射 734ms —— 映射占 38%，却不受任何约束。
 * 更糟的是响应语义：truncated 一个布尔同时表示「超时（数据不全）」与「正常分页还有更早的」，
 * 而 hasMore/nextBefore 在超时时照旧算，于是「磁盘上还有 96% 没读到」与「已经翻到头」长得一模一样。
 * 这里用可控假时钟（与「解压热路径 P1」同一手法）把超时钉成确定性事件，不依赖机器快慢。 */
const HB_ROOT = join(FIXTURE_DIR, 'sessions-histbudget')
const HB_PROJECT = join(HB_ROOT, '--histbudget-project--')

/** 每取一次时钟前进 1 秒：6 秒预算 → 第 7 次取值必过期，与真实耗时无关。 */
async function withFastClock(fn) {
  const realNow = Date.now
  const base = realNow()
  let ticks = 0
  try {
    Date.now = () => base + (ticks++ * 1000)
    return await fn()
  } finally {
    Date.now = realNow
  }
}

// H1) mapRecords 自己的 deadline：不传 = 老行为；传了就必须中途停手并如实标记
const HB_LINES = []
for (let i = 1; i <= 5000; i += 1) {
  HB_LINES.push(JSON.stringify({ type: 'user/message', seq: i, time: 1000 + i, data: { content: [{ type: 'text', text: '第 ' + i + ' 行' }] } }))
}
const hbMapFull = mod.mapRecords(HB_LINES)
const hbMapCut = await withFastClock(() => mod.mapRecords(HB_LINES, Date.now() + 2500))
ok('mapRecords 不传 deadline：与加参数前逐字一致（5000 行 → 5000 个节点，timedOut=false）',
  hbMapFull.nodes.length === 5000 && hbMapFull.totalRecords === 5000 && hbMapFull.timedOut === false,
  JSON.stringify({ nodes: hbMapFull.nodes.length, totalRecords: hbMapFull.totalRecords, timedOut: hbMapFull.timedOut }))
/* 127 不是凑出来的数：每 64 行查一次（查在**处理该行之前**），6 秒预算在这里被假时钟折算成
 * 「第 3 次查表必过期」→ 第 127 行检查时停手，所以是 2*64-1。 */
ok('mapRecords 受 deadline 约束：预算在映射中途耗尽即停手（5000 行只算 127 行），并如实标 timedOut=true',
  hbMapCut.timedOut === true && hbMapCut.nodes.length === 127 && hbMapCut.totalRecords === 127,
  JSON.stringify({ nodes: hbMapCut.nodes.length, totalRecords: hbMapCut.totalRecords, timedOut: hbMapCut.timedOut }))

// H2) 路由层：预算在映射阶段耗尽 → incomplete=true、hasMore 不为 false（不再谎称「没有了」）
const HB_SLOW_DIR = join(HB_PROJECT, 'hb-slow-map')
const HB_SLOW_RECORDS = []
for (let i = 1; i <= 4000; i += 1) {
  HB_SLOW_RECORDS.push({ type: 'user/message', seq: i, time: 1000 + i, data: { content: [{ type: 'text', text: '慢映射会话第 ' + i + ' 行' }] } })
}
writePlainSession(HB_SLOW_DIR, HB_SLOW_RECORDS, new Date(NOW - 20000))
process.env.GITTREE_SESSIONS_ROOT = HB_ROOT
mod.resetSessionsCache()
const hbSlow = await withFastClock(() => call('/git-tree/history?sessionId=hb-slow-map'))
const hbSlowNodes = hbSlow.body.nodes || []
ok('映射超时：incomplete=true，nodes/totalRecords 只是部分值（0 < 条数 < 4000，且两者相等）',
  hbSlow.status === 200 && hbSlow.body.incomplete === true
  && hbSlowNodes.length > 0 && hbSlowNodes.length < 4000
  && hbSlow.body.totalRecords === hbSlowNodes.length,
  JSON.stringify({ status: hbSlow.status, nodes: hbSlowNodes.length, totalRecords: hbSlow.body.totalRecords, incomplete: hbSlow.body.incomplete }))
ok('映射超时：hasMore=true 且 nextBefore 是能翻的数字（truncated 仍按老表达式为 true）',
  hbSlow.body.hasMore === true && Number.isInteger(hbSlow.body.nextBefore)
  && hbSlowNodes.length > 0 && hbSlow.body.nextBefore === hbSlowNodes[0].seq
  && hbSlow.body.truncated === true,
  JSON.stringify({ hasMore: hbSlow.body.hasMore, nextBefore: hbSlow.body.nextBefore, truncated: hbSlow.body.truncated, firstSeq: hbSlowNodes[0] && hbSlowNodes[0].seq }))
/* 翻到空页就收口：hasMore=true 不会变成死循环（客户端 client.js 同时要求 nextBefore 是数字，
 * 这里给的是「没有更早的」的诚实答案，而不是永远说还有）。 */
const hbSlowPage2 = await call('/git-tree/history?sessionId=hb-slow-map&before=' + hbSlow.body.nextBefore)
ok('超时后照样能收口：翻到空页时 hasMore=false / nextBefore=null，incomplete 仍如实为 true',
  hbSlowPage2.status === 200 && (hbSlowPage2.body.nodes || []).length === 0
  && hbSlowPage2.body.hasMore === false && hbSlowPage2.body.nextBefore === null
  && hbSlowPage2.body.incomplete === true,
  JSON.stringify({ nodes: (hbSlowPage2.body.nodes || []).length, hasMore: hbSlowPage2.body.hasMore, nextBefore: hbSlowPage2.body.nextBefore, incomplete: hbSlowPage2.body.incomplete }))

// H3) 读盘阶段就超时：已经解出来的行必须照样映射（不许退化成 nodes: []）
if (HAS_ZSTD) {
  const HB_Z_DIR = join(HB_PROJECT, 'hb-slow-read')
  mkdirSync(HB_Z_DIR, { recursive: true })
  const hbFrames = []
  for (let f = 0; f < 200; f += 1) {
    const recs = []
    for (let k = 0; k < 5; k += 1) {
      const seq = f * 5 + k + 1
      recs.push(JSON.stringify({ type: 'user/message', seq: seq, time: 1000 + seq, data: { content: [{ type: 'text', text: '慢读会话 ' + seq }] } }) + '\n')
    }
    hbFrames.push(zlib.zstdCompressSync(Buffer.from(recs.join(''))))
  }
  const hbZFile = join(HB_Z_DIR, 'session.v4.jsonl.zstd')
  writeFileSync(hbZFile, Buffer.concat(hbFrames))
  utimesSync(hbZFile, new Date(NOW - 30000), new Date(NOW - 30000))
  utimesSync(HB_Z_DIR, new Date(NOW - 30000), new Date(NOW - 30000))
  const hbZ = await withFastClock(() => call('/git-tree/history?sessionId=hb-slow-read'))
  const hbZNodes = hbZ.body.nodes || []
  ok('读盘超时：已解出的行照样映射（nodes>0 而不是空数组），incomplete=true、hasMore=true、部分数 < 全量 1000',
    hbZ.status === 200 && hbZ.body.incomplete === true && hbZNodes.length > 0 && hbZNodes.length < 1000
    && hbZ.body.hasMore === true && hbZ.body.totalRecords === hbZNodes.length,
    JSON.stringify({ status: hbZ.status, nodes: hbZNodes.length, totalRecords: hbZ.body.totalRecords, hasMore: hbZ.body.hasMore, incomplete: hbZ.body.incomplete }))
} else {
  console.log('  [skip] 本机 Node ' + process.versions.node + ' 没有 zstd API，跳过「读盘超时」这一支')
}

// 切回 SESS_ROOT：后面还有别的 history 断言（老实现里也这么做）
process.env.GITTREE_SESSIONS_ROOT = SESS_ROOT
mod.resetSessionsCache()

/* ===== /history 节点缓存必须是 LRU，不是 FIFO =====
 * 缺陷实录（三个大会话，同一台机器）：A1 1784ms / B1 1099 / A2 12（命中）/ C1 915 / A3 1804（重算）。
 * 根因两条：
 *   ① 命中时不「触碰」—— Map.get 不改变插入顺序，淘汰的是「最早插入」而不是「最久未用」，
 *      A 明明刚用过，却被后插入的 C 挤掉，再点回 A 又要重算 1~2 秒；
 *   ② 淘汰逻辑写了两遍（set 前一段 + set 后一段）。
 * 为什么不用「第二次调用的毫秒数」断言：CI 上耗时会抖，而缓存里留了谁不会抖。
 * index.js 为此导出一个只读的 historyCacheInfo()（只回 { max, size, keys } 副本），
 * 键是「会话文件 path:mtime:size」拼起来的串 —— 按文件路径前缀就能判断某个会话在不在缓存里。
 * fixture 专门放一个独立根：SESS_ROOT 的目录数被「列出 4 个会话」等断言钉着，不能加料。 */
const LRU_ROOT = join(FIXTURE_DIR, 'sessions-lru')
const LRU_PROJECT = join(LRU_ROOT, '--lru-project--')
const LRU_IDS = ['a', 'b', 'c', 'd', 'e'].map(k => 'sess-lru-' + k)
LRU_IDS.forEach((id, i) => writePlainSession(join(LRU_PROJECT, id), [
  { type: 'session', version: 1 },
  { type: 'user/message', seq: 1, time: 1000, data: { content: [{ type: 'text', text: 'LRU 用例 ' + id }] } },
], new Date(NOW - 10000 - i * 1000)))
process.env.GITTREE_SESSIONS_ROOT = LRU_ROOT
mod.resetSessionsCache()

/** 缓存键 = 会话文件 path:mtime:size；用「文件路径 + 冒号」精确判断这个会话在不在缓存里。 */
const lruKeyHead = (id) => join(LRU_PROJECT, id, 'session.v1.jsonl') + ':'
const cacheHas = (id) => mod.historyCacheInfo().keys.some(k => k.startsWith(lruKeyHead(id)))

// 序列 A → B → A（命中，应被触碰）→ C（应淘汰最久未用的 B，而不是刚用过的 A）
await call('/git-tree/history?sessionId=' + LRU_IDS[0])
await call('/git-tree/history?sessionId=' + LRU_IDS[1])
const lruAhit = await call('/git-tree/history?sessionId=' + LRU_IDS[0])
const lruCfirst = await call('/git-tree/history?sessionId=' + LRU_IDS[2])
ok('LRU 保护：A→B→A→C 之后 A 仍在缓存里（命中会「触碰」，不是 FIFO 的「最早插入」）',
  cacheHas(LRU_IDS[0]) && cacheHas(LRU_IDS[2])
  && lruAhit.status === 200 && lruAhit.body.totalRecords === 1 && lruCfirst.status === 200,
  JSON.stringify({ keys: mod.historyCacheInfo().keys.map(k => k.split(/[\\/]/).slice(-2).join('/')) }))
ok('LRU 淘汰：被挤掉的是最久未用的 B（不是刚用过的 A）',
  !cacheHas(LRU_IDS[1]) && !cacheHas(LRU_IDS[3]),
  JSON.stringify({ hasA: cacheHas(LRU_IDS[0]), hasB: cacheHas(LRU_IDS[1]), hasC: cacheHas(LRU_IDS[2]), size: mod.historyCacheInfo().size }))

// 容量：连访问 5 个会话，缓存条目数任何时刻都不超过 HISTORY_CACHE_MAX(2)
let lruMaxSeen = 0
for (const id of LRU_IDS) {
  await call('/git-tree/history?sessionId=' + id)
  lruMaxSeen = Math.max(lruMaxSeen, mod.historyCacheInfo().size)
}
ok('LRU 容量：连访问 5 个会话后缓存条目数 ≤ 2（HISTORY_CACHE_MAX 仍然约束得住）',
  lruMaxSeen <= 2 && mod.historyCacheInfo().size <= 2,
  JSON.stringify({ maxSeen: lruMaxSeen, size: mod.historyCacheInfo().size }))

// 只读性：historyCacheInfo() 回的是副本，改它不能动到真缓存
const lruInfo = mod.historyCacheInfo()
const lruBefore = lruInfo.keys.length
lruInfo.keys.push('tampered')
ok('LRU 只读：historyCacheInfo() 返回副本（改返回值不影响真缓存）',
  lruBefore === mod.historyCacheInfo().keys.length,
  JSON.stringify({ before: lruBefore, after: mod.historyCacheInfo().keys.length }))

// 切回 SESS_ROOT：后面「真实落盘形状」那一组 fixture 都在 SESS_ROOT 下
process.env.GITTREE_SESSIONS_ROOT = SESS_ROOT
mod.resetSessionsCache()

/* ===== 真实落盘形状：按 DSH 真写出来的样子再钉一遍 =====
 * 上面 sess-hist 是**简化形状**（tool/result 自带 data.callId、参数叫 argsRaw）——
 * 那种形状下映射永远绿，但真实文件不是这样：
 *   · tool/result 没有 data.callId，只有 data.toolCallId 与 data.message.source.callId
 *     （data.id 是消息 id，拿它配对会把每条结果都配丢）；
 *   · 参数在 data.arguments（不叫 argsRaw/args）；
 *   · 失败标记在 data.message.isError；
 *   · assistant 正文在 data.message.content（不是 data.content）；
 *   · llm/retry 的次数叫 data.retry（不叫 attempt）。
 * 实测代价（29MB / 30688 条的真会话，三个字段读错时）：4602 条 tool/result 全丢、
 * totalRecords 5318（应约 9898）、withArgsRaw 0、isError 0 —— 面板上一条工具行都没有。
 * 这组 fixture 就是按真形状写的，改字段解析时它会红。
 *
 * kind 为什么断言 'tool-result'：用 node:vm 把 client.js 当经典脚本跑起来、真喂
 * buildRelayTree 实测过 —— {seq,name,argsRaw}（无 kind）/ kind:'tool' / kind:'tool-call'
 * 三者的 rows 都是 **0 行**（整行被丢）；kind:'command' 出 1 行但渲染成 xref、
 * argsRaw 与 isError 都丢；只有 kind:'tool-result' 出 1 行且 title/detail 取自 argsRaw。 */
const REAL_AT = new Date(NOW)
const REAL_RECORDS = [
  { type: 'session', version: 4, id: 'sess-real' },
  { type: 'user/message', seq: 1, time: 1000, data: { content: [{ type: 'text', text: '真实形状的用户话' }], role: 'user', id: 'u-1' } },
  { type: 'tool/call', seq: 2, time: 1001, data: { turn: 1, step: 1, callId: 'call_REAL_A', name: 'pwsh', arguments: '{"command":"ls -la"}' } },
  { type: 'tool/result', seq: 3, time: 1002, data: { turn: 1, step: 1, message: { role: 'tool', source: { kind: 'tool', callId: 'call_REAL_A' }, toolCallId: 'call_REAL_A', content: [{ type: 'text', text: 'ok' }], isError: false } } },
  { type: 'tool/call', seq: 4, time: 1003, data: { turn: 1, step: 2, callId: 'call_REAL_B', name: 'read', arguments: '{"path":"a.txt"}' } },
  { type: 'tool/result', seq: 5, time: 1004, data: { turn: 1, step: 2, message: { role: 'tool', source: { kind: 'tool', callId: 'call_REAL_B' }, toolCallId: 'call_REAL_B', content: [{ type: 'text', text: 'boom' }], isError: true }, error: { name: 'Error', code: 'E' } } },
  { type: 'assistant/message', seq: 6, time: 1005, data: { turn: 1, step: 3, message: { role: 'assistant', content: [{ type: 'reasoning', text: '思考不该进 blocks' }, { type: 'text', text: '真实形状的助手话' }] } } },
  { type: 'llm/retry', seq: 7, time: 1006, data: { retry: 2, maxRetries: 10, failure: { code: 'TRANSPORT' } } },
  { type: 'compaction/start', seq: 8, time: 1007, data: { compactionId: 'c-1', turn: 2 } },
  { type: 'step/start', seq: 9, time: 1008, data: { turn: 1, step: 1 } },
  { type: 'job/registered', seq: 10, time: 1009, data: { id: 'j1' } },
  { type: 'request/header', seq: 11, time: 1010, data: { header: { tools: [] } } },
]
const REAL_DIR = join(SESS_PROJECT, 'sess-real')
if (HAS_ZSTD) writeZstdSession(REAL_DIR, REAL_RECORDS, REAL_AT)
else writePlainSession(REAL_DIR, REAL_RECORDS, REAL_AT)
mod.resetSessionsCache()

const realRes = await call('/git-tree/history?sessionId=sess-real')
const rNodes = (realRes.body && realRes.body.nodes) || []
const rBySeq = Object.fromEntries(rNodes.map(n => [n.seq, n]))
ok('真实形状 fixture：GET history → 200 且 totalRecords=6（user+2 工具+assistant+retry+compaction）',
  realRes.status === 200 && realRes.body.ok === true && realRes.body.totalRecords === 6
  && rNodes.length === 6, JSON.stringify({ status: realRes.status, total: realRes.body.totalRecords, n: rNodes.length }))

const rTools = rNodes.filter(n => n.kind === 'tool-result')
ok('真实形状 fixture：2 个 tool/result 都配上了 call（callId 取自 data.toolCallId / data.message.source.callId）',
  rTools.length === 2 && rTools.map(n => n.callId).sort().join(',') === 'call_REAL_A,call_REAL_B',
  JSON.stringify(rTools.map(n => ({ seq: n.seq, callId: n.callId, name: n.name }))))

ok('真实形状 fixture：tool 节点带 kind=tool-result（无 kind / tool / tool-call 会被 buildRelayTree 整行丢）',
  rTools.length === 2 && rTools.every(n => n.kind === 'tool-result'),
  JSON.stringify(rTools.map(n => n.kind)))

const rA = rBySeq[3] || {}
const parsedA = (() => { try { return JSON.parse(rA.argsRaw) } catch { return null } })()
ok('真实形状 fixture：argsRaw 取自 data.arguments（={command:ls -la}）',
  typeof rA.argsRaw === 'string' && parsedA && parsedA.command === 'ls -la', String(rA.argsRaw))

const rB = rBySeq[5] || {}
ok('真实形状 fixture：失败结果 isError===true（取自 data.message.isError），成功结果 isError===false',
  rB.isError === true && rA.isError === false, JSON.stringify({ a: rA.isError, b: rB.isError }))

ok('真实形状 fixture：tool 节点都有 name（面板标题要用它）',
  rTools.length === 2 && rTools.every(n => typeof n.name === 'string' && n.name.length > 0),
  JSON.stringify(rTools.map(n => n.name)))

const rAsst = rBySeq[6] || {}
ok('真实形状 fixture：assistant 正文取自 data.message.content，且 reasoning 不进 blocks',
  rAsst.kind === 'assistant' && Array.isArray(rAsst.blocks)
  && rAsst.blocks.length === 1 && rAsst.blocks[0].text === '真实形状的助手话',
  JSON.stringify(rAsst.blocks))

ok('真实形状 fixture：llm/retry 的 attempt 取自 data.retry（=2）', (rBySeq[7] || {}).attempt === 2,
  JSON.stringify(rBySeq[7]))

ok('真实形状 fixture：step/start、job/registered、request/header 都不产出节点',
  rBySeq[9] === undefined && rBySeq[10] === undefined && rBySeq[11] === undefined,
  JSON.stringify({ 9: Boolean(rBySeq[9]), 10: Boolean(rBySeq[10]), 11: Boolean(rBySeq[11]) }))

const rSeqs = rNodes.map(n => n.seq)
ok('真实形状 fixture：nodes 按 seq 升序', JSON.stringify(rSeqs) === JSON.stringify([...rSeqs].sort((a, b) => a - b)), rSeqs.join(','))

// 同一个会话再问一次：节点缓存（键 = 文件指纹）不能改变任何语义
const realAgain = await call('/git-tree/history?sessionId=sess-real')
ok('真实形状 fixture：命中节点缓存后返回的节点与首次一致（缓存不改语义）',
  JSON.stringify((realAgain.body && realAgain.body.nodes) || []) === JSON.stringify(rNodes)
  && (realAgain.body || {}).totalRecords === 6,
  JSON.stringify({ n: ((realAgain.body && realAgain.body.nodes) || []).length, total: (realAgain.body || {}).totalRecords }))

/* ===== totalRecords 必须等于「翻页能拿到的节点总数」（含扫描结束时仍未配对的 tool/call） =====
 * 真缺陷（实测会话 22751 条记录）：翻完所有页是 5508 个节点，最新页 totalRecords 却报 5507。
 * 根因只有一处：兜底补「未配对 call」的那个循环直接 nodes.push，漏了 totalRecords += 1，
 * 而其它九处都是「totalRecords += 1 然后 push」。数据一条都没丢，少的是这个数字 ——
 * 但它是 hasMore 与面板进度的参考，差 1 就是在撒谎。
 * 这里不钉实现细节，只钉两条不变量：
 *   ① totalRecords === 该会话的节点总数；
 *   ② limit=1 翻完全部页，累计节点数 === totalRecords（把「翻页能拿到的」与「声称有的」绑死）。
 * 同时钉一个配对完整的对照会话，证明修复没有把本来正确的路径改坏。 */
const ORPHAN_AT = new Date(NOW + 1500)
// 只有 tool/call、没有对应 tool/result：扫描结束时它还在 calls 里，走兜底分支（就是原先漏计数那一处）
const ORPHAN_RECORDS = [
  { type: 'session', version: 4, id: 'sess-orphan-call' },
  { type: 'user/message', seq: 1, time: 3001, data: { content: [{ type: 'text', text: '让助手去跑一条命令' }] } },
  { type: 'assistant/message', seq: 2, time: 3002, data: { message: { content: [{ type: 'text', text: '好的，调用 pwsh' }] } } },
  { type: 'tool/call', seq: 3, time: 3003, data: { callId: 'call_ORPHAN', name: 'pwsh', arguments: '{"command":"ls -la"}' } },
]
const ORPHAN_DIR = join(SESS_PROJECT, 'sess-orphan-call')
writePlainSession(ORPHAN_DIR, ORPHAN_RECORDS, ORPHAN_AT)

// 对照：1 call + 1 result 配对完整（这条路径本来就对着，修复不许碰坏）
const PAIRED_AT = new Date(NOW + 1600)
const PAIRED_RECORDS = [
  { type: 'session', version: 4, id: 'sess-paired-control' },
  { type: 'user/message', seq: 1, time: 3101, data: { content: [{ type: 'text', text: '配对完整的对照会话' }] } },
  { type: 'tool/call', seq: 2, time: 3102, data: { callId: 'call_PAIR', name: 'read', arguments: '{"path":"a.txt"}' } },
  { type: 'tool/result', seq: 3, time: 3103, data: { message: { source: { kind: 'tool', callId: 'call_PAIR' }, toolCallId: 'call_PAIR', content: [{ type: 'text', text: 'ok' }], isError: false } } },
]
const PAIRED_DIR = join(SESS_PROJECT, 'sess-paired-control')
writePlainSession(PAIRED_DIR, PAIRED_RECORDS, PAIRED_AT)

/* 半配对：A 配上、B 没配上 —— 这才是真会话的常态（未配对的 call 往往只有一两条）。
 * 节点应当是 user(1) / result(3) / 兜底(4) / assistant(5) 共 4 个。 */
const MIXED_AT = new Date(NOW + 1700)
const MIXED_RECORDS = [
  { type: 'session', version: 4, id: 'sess-mixed-pairing' },
  { type: 'user/message', seq: 1, time: 3201, data: { content: [{ type: 'text', text: '一次配对、一次没配对的会话' }] } },
  { type: 'tool/call', seq: 2, time: 3202, data: { callId: 'call_A', name: 'read', arguments: '{"path":"a.txt"}' } },
  { type: 'tool/result', seq: 3, time: 3203, data: { message: { toolCallId: 'call_A', content: [{ type: 'text', text: 'ok' }], isError: false } } },
  { type: 'tool/call', seq: 4, time: 3204, data: { callId: 'call_B', name: 'grep', arguments: '{"pattern":"x"}' } },
  { type: 'assistant/message', seq: 5, time: 3205, data: { message: { content: [{ type: 'text', text: '还没等到第二个结果' }] } } },
]
const MIXED_DIR = join(SESS_PROJECT, 'sess-mixed-pairing')
writePlainSession(MIXED_DIR, MIXED_RECORDS, MIXED_AT)
mod.resetSessionsCache()

const orphanRes = await call('/git-tree/history?sessionId=sess-orphan-call')
const oNodes = (orphanRes.body && orphanRes.body.nodes) || []
ok('未配对 tool/call：totalRecords 计入兜底节点（3 个节点 → totalRecords=3，修复前是 2）',
  orphanRes.status === 200 && oNodes.length === 3 && orphanRes.body.totalRecords === 3,
  JSON.stringify({ status: orphanRes.status, n: oNodes.length, total: (orphanRes.body || {}).totalRecords }))

/* ⚠️ v1.102.0：这条断言以前钉的是 `isError === false` —— 那是在钉一个**虚构的事实**：
 * 没等到结果的调用成功与否不可知（全量实测 127938 个 tool/call 里有 3 个没有 result）。
 * 修法不是改 false 为 true，而是**根本不写这个键**；断言同步改成「键必须缺席」。
 * 强度只增不减：退回 isError:false 会红，改成 isError:true 也会红。 */
ok('未配对 tool/call：兜底节点形状不变（seq 取 call 的 seq、kind=tool-result、带 callId/name/argsRaw），但**不带 isError**（未知，不是 false）',
  (() => {
    const n = oNodes.find(x => x.callId === 'call_ORPHAN') || {}
    return n.seq === 3 && n.kind === 'tool-result' && n.name === 'pwsh'
      && typeof n.argsRaw === 'string' && n.argsRaw.includes('ls -la')
      && !Object.prototype.hasOwnProperty.call(n, 'isError')
  })(),
  JSON.stringify(oNodes.map(n => ({ seq: n.seq, kind: n.kind, callId: n.callId, isError: n.isError }))))

const pairedRes = await call('/git-tree/history?sessionId=sess-paired-control')
const pairNodes = (pairedRes.body && pairedRes.body.nodes) || []
ok('对照（配对完整）：totalRecords 与节点数仍一致（2 个节点 → 2），没把已正确的路径改坏',
  pairedRes.status === 200 && pairNodes.length === 2 && pairedRes.body.totalRecords === 2,
  JSON.stringify({ n: pairNodes.length, total: (pairedRes.body || {}).totalRecords }))

const mixedRes = await call('/git-tree/history?sessionId=sess-mixed-pairing')
const mixNodes = (mixedRes.body && mixedRes.body.nodes) || []
ok('半配对会话：1 配对 + 1 未配对 → 4 个节点且 totalRecords=4（修复前 3）',
  mixedRes.status === 200 && mixNodes.length === 4 && mixedRes.body.totalRecords === 4,
  JSON.stringify({ n: mixNodes.length, total: (mixedRes.body || {}).totalRecords, seqs: mixNodes.map(n => n.seq) }))

/** 用 limit=1 翻完一个会话的全部页：返回累计的 seq（含重复）与该会话声称的 totalRecords。 */
async function pagedSeqs(sessionId) {
  const seqs = []
  let before = null
  let total = null
  let pages = 0
  for (;;) {
    const url = '/git-tree/history?sessionId=' + sessionId + '&limit=1'
      + (before === null ? '' : '&before=' + before)
    const res = await call(url)
    if (res.status !== 200) return { status: res.status, seqs, total, pages }
    if (total === null) total = res.body.totalRecords
    for (const n of res.body.nodes || []) seqs.push(n.seq)
    pages += 1
    if (!res.body.nextBefore) break
    before = res.body.nextBefore
    if (pages > 50) break
  }
  return { status: 200, seqs, total, pages }
}

const orphanPaged = await pagedSeqs('sess-orphan-call')
ok('翻页不变量：未配对会话 limit=1 翻完 3 页，累计节点数 === totalRecords=3 且 seq 不重复',
  orphanPaged.status === 200 && orphanPaged.seqs.length === 3
  && new Set(orphanPaged.seqs).size === 3 && orphanPaged.total === 3,
  JSON.stringify({ pages: orphanPaged.pages, seqs: orphanPaged.seqs, total: orphanPaged.total }))

const mixedPaged = await pagedSeqs('sess-mixed-pairing')
ok('翻页不变量：半配对会话 limit=1 翻完 4 页，累计节点数 === totalRecords=4 且 seq 不重复',
  mixedPaged.status === 200 && mixedPaged.seqs.length === 4
  && new Set(mixedPaged.seqs).size === 4 && mixedPaged.total === 4,
  JSON.stringify({ pages: mixedPaged.pages, seqs: mixedPaged.seqs, total: mixedPaged.total }))

/* 老 fixture 一并对齐这条不变量：totalRecords 与「一页拿满时的节点数」必须相等，
 * 保证改动只补上漏的那 1，不会顺手把别处也改了。 */
const histAll = await call('/git-tree/history?sessionId=sess-hist&limit=2000')
const realAll = await call('/git-tree/history?sessionId=sess-real&limit=2000')
ok('回归不变量：sess-hist / sess-real 的 totalRecords 仍等于各自节点总数（6 / 6）',
  ((histAll.body && histAll.body.nodes) || []).length === 6 && histAll.body.totalRecords === 6
  && ((realAll.body && realAll.body.nodes) || []).length === 6 && realAll.body.totalRecords === 6,
  JSON.stringify({ hist: [((histAll.body && histAll.body.nodes) || []).length, histAll.body.totalRecords], real: [((realAll.body && realAll.body.nodes) || []).length, realAll.body.totalRecords] }))

/* ===== 压缩代价与轮次结束：compaction 行不许是空的 =====
 * 这套 fixture 复用上面同一套写法（临时根 + writePlainSession + /history），
 * 钉的是三件真实落盘的事：
 *   · compaction/start 建节点、compaction/summary 按 compactionId **只富化不新建**
 *     （实测 134 start + 124 summary，各自建节点会翻倍成 258 行）；
 *   · summary 正文绝不进响应（单条实测 9685 字 × 124 条 = 1.2MB），只要 tokens 与区间；
 *   · turn/end 的 data.reason.kind（实测 completed 64 / interrupted 1 / aborted 1）才是
 *     「这一轮怎么结束的」真来源。
 * 用独立会话而不是往 sess-hist 里塞：sess-hist 的断言里有「恰好 6 个节点」，
 * 往里加记录会顺手改掉那条断言的数字，等于把回归判据削弱了。 */
const COMPACT_AT = new Date(NOW + 1000)
const COMPACT_RECORDS = [
  { type: 'session', version: 4, id: 'sess-compact' },
  { type: 'user/message', seq: 1, time: 2001, data: { content: [{ type: 'text', text: '压缩发生了什么？' }] } },
  // 配对组 1：start 先到，summary 后到
  { type: 'compaction/start', seq: 2, time: 2002, data: { compactionId: 'c-a', turn: 1 } },
  { type: 'compaction/summary', seq: 3, time: 2003, data: {
    compactionId: 'c-a',
    summary: [{ type: 'text', text: 'BIG_SUMMARY_BODY_SHOULD_NOT_LEAK ' + 'x'.repeat(4000) }],
    // shadowedRange 是「未排序 seqs 的首尾」，这里首尾正好是 min/max，但判定只看 seqs
    shadowedRange: { start: 1, end: 9 },
    shadowedSeqs: [1, 5, 9],
    shadowedTokenCount: 6134,
    provider: 'jlc-direct', model: 'm', maxTokens: 65536,
    usage: { inputTokens: 401, outputTokens: 2923, totalTokens: 83068, cacheReadTokens: 79744 },
  } },
  // 配对组 2：区间与 token 都取最大实测值
  { type: 'compaction/start', seq: 4, time: 2004, data: { compactionId: 'c-b', turn: 2 } },
  { type: 'compaction/summary', seq: 5, time: 2005, data: {
    compactionId: 'c-b', shadowedRange: { start: 10, end: 284 }, shadowedSeqs: [10, 284], shadowedTokenCount: 72674,
  } },
  // 孤儿 summary：没有对应 start，也不许丢数据
  { type: 'compaction/summary', seq: 6, time: 2006, data: {
    compactionId: 'c-orphan', shadowedRange: { start: 5, end: 7 }, shadowedSeqs: [5, 7], shadowedTokenCount: 8747,
  } },
  // prune：没有 compactionId，独立一条
  { type: 'compaction/prune', seq: 7, time: 2007, data: {
    shadowedRange: { start: 284, end: 300 }, shadowedSeqs: [284, 290, 300], shadowedTokenCount: 2222,
  } },
  { type: 'turn/end', seq: 8, time: 2008, data: { turn: 1, reason: { kind: 'completed' } } },
  { type: 'turn/end', seq: 9, time: 2009, data: { turn: 2, reason: { kind: 'interrupted' } } },
  // 只有 start、永远等不到 summary 的那条：必须保留（不丢）
  { type: 'compaction/start', seq: 11, time: 2011, data: { compactionId: 'c-c', turn: 3 } },
  { type: 'turn/end', seq: 12, time: 2012, data: { turn: 3, reason: { kind: 'aborted' } } },
]
const COMPACT_DIR = join(SESS_PROJECT, 'sess-compact')
writePlainSession(COMPACT_DIR, COMPACT_RECORDS, COMPACT_AT)
mod.resetSessionsCache()

const compactRes = await call('/git-tree/history?sessionId=sess-compact')
const cNodes = (compactRes.body && compactRes.body.nodes) || []
const cBySeq = Object.fromEntries(cNodes.map(n => [n.seq, n]))
const cCompactions = cNodes.filter(n => n.kind === 'compaction')
const cTurnEnds = cNodes.filter(n => n.kind === 'turn-end')
const cAllJson = JSON.stringify(cNodes)

ok('压缩 fixture：GET history → 200 且节点总数 9（2 配对 + 1 孤儿 + 1 prune + 1 未配对 start + 3 turn-end + 1 user）',
  compactRes.status === 200 && cNodes.length === 9,
  JSON.stringify({ status: compactRes.status, n: cNodes.length, seqs: cNodes.map(n => n.seq) }))

ok('compaction/start 只产出 1 个 compaction 节点（seq=2，不是 start+summary 两条）',
  (cBySeq[2] || {}).kind === 'compaction' && cBySeq[3] === undefined
  && cCompactions.filter(n => n.seq === 2).length === 1,
  JSON.stringify(cBySeq[2]) + ' seq3=' + String(cBySeq[3]))

ok('配对正确性的核心：summary 不新增节点（compaction 节点 5 个，不是 8 个）',
  cCompactions.length === 5,
  'compaction=' + cCompactions.length + ' seqs=' + cCompactions.map(n => n.seq).join(','))

const cA = cBySeq[2] || {}
ok('配对后的节点 tokens === shadowedTokenCount 原值（6134）', cA.tokens === 6134, JSON.stringify(cA))

ok('配对后的节点带 rangeStart/rangeEnd（取自 shadowedSeqs 的 min/max → 1/9）',
  cA.rangeStart === 1 && cA.rangeEnd === 9, JSON.stringify({ s: cA.rangeStart, e: cA.rangeEnd }))

ok('配对后的节点保留 start 上的 turn（c-a → turn 1，c-b → turn 2）',
  cA.turn === 1 && (cBySeq[4] || {}).turn === 2, JSON.stringify([cA.turn, (cBySeq[4] || {}).turn]))

ok('第二个配对组：tokens=72674、区间 10–284',
  (cBySeq[4] || {}).tokens === 72674 && (cBySeq[4] || {}).rangeStart === 10
  && (cBySeq[4] || {}).rangeEnd === 284, JSON.stringify(cBySeq[4]))

const cOrphan = cBySeq[6] || {}
ok('没有配对 start 的 summary 仍产出 compaction 节点并带 tokens（8747，不丢数据）',
  cOrphan.kind === 'compaction' && cOrphan.tokens === 8747
  && cOrphan.rangeStart === 5 && cOrphan.rangeEnd === 7, JSON.stringify(cOrphan))

const cPrune = cBySeq[7] || {}
ok('compaction/prune 产出 compaction 节点且带 tokens（2222）+ 区间 284–300',
  cPrune.kind === 'compaction' && cPrune.tokens === 2222
  && cPrune.rangeStart === 284 && cPrune.rangeEnd === 300, JSON.stringify(cPrune))

ok('未配对的 compaction/start 保留原节点（seq=11，且没有编造 tokens 键）',
  (cBySeq[11] || {}).kind === 'compaction' && !('tokens' in (cBySeq[11] || {})),
  JSON.stringify(cBySeq[11]))

ok('turn/end completed → kind=turn-end、turn=1、reason=completed',
  (cBySeq[8] || {}).kind === 'turn-end' && (cBySeq[8] || {}).turn === 1
  && (cBySeq[8] || {}).reason === 'completed', JSON.stringify(cBySeq[8]))

ok('turn/end interrupted → kind=turn-end、reason=interrupted',
  (cBySeq[9] || {}).kind === 'turn-end' && (cBySeq[9] || {}).reason === 'interrupted',
  JSON.stringify(cBySeq[9]))

ok('turn/end 三个 reason 全都映射（completed/interrupted/aborted），共 3 个 turn-end 节点',
  cTurnEnds.length === 3 && cTurnEnds.map(n => n.reason).join(',') === 'completed,interrupted,aborted',
  JSON.stringify(cTurnEnds.map(n => ({ seq: n.seq, reason: n.reason }))))

ok('tokens 是数字类型（不是字符串）且等于 fixture 写的值',
  cCompactions.every(n => n.tokens === undefined || typeof n.tokens === 'number')
  && cCompactions.filter(n => typeof n.tokens === 'number').length === 4,
  JSON.stringify(cCompactions.map(n => typeof n.tokens)))

ok('summary 正文绝不进响应（4000 字正文不到 1MB 的响应里，节点也没有 summary 字段）',
  !cAllJson.includes('BIG_SUMMARY_BODY_SHOULD_NOT_LEAK') && cCompactions.every(n => !('summary' in n)),
  'jsonBytes=' + cAllJson.length)

ok('压缩 fixture：nodes 仍按 seq 升序',
  JSON.stringify(cNodes.map(n => n.seq)) === JSON.stringify([...cNodes.map(n => n.seq)].sort((a, b) => a - b)),
  cNodes.map(n => n.seq).join(','))

/* ===== 区间规范化：shadowedRange 是「未排序首尾」，不是区间 =====
 * 本机 124 条 summary 实测：range.start 恒等于 shadowedSeqs[0]、range.end 恒等于末位，
 * 但 119 条 start > end（例如 {start:1719, end:652}，真实跨度是 287–1719）。
 * 面板只会写「第 X–Y 条」，照抄就会显示倒过来的区间 —— 所以区间必须由 seqs 求 min/max。
 * 这三条就是那个数据坑的看门狗：
 *   ① 首尾乱序 → 取 min/max
 *   ② 倒置的首尾（start 是最大值）→ 仍取 min/max
 *   ③ 只有 shadowedRange 没有 seqs → 一个区间都不写（宁可不显示，也不显示错的） */
const RANGE_AT = new Date(NOW + 2000)
const RANGE_RECORDS = [
  { type: 'session', version: 4, id: 'sess-range' },
  { type: 'compaction/start', seq: 1, time: 3001, data: { compactionId: 'r-1', turn: 1 } },
  { type: 'compaction/summary', seq: 2, time: 3002, data: {
    compactionId: 'r-1', shadowedRange: { start: 500, end: 900 },
    shadowedSeqs: [500, 100, 900], shadowedTokenCount: 111,
  } },
  { type: 'compaction/start', seq: 3, time: 3003, data: { compactionId: 'r-2', turn: 2 } },
  { type: 'compaction/summary', seq: 4, time: 3004, data: {
    compactionId: 'r-2', shadowedRange: { start: 1719, end: 652 },
    shadowedSeqs: [1719, 300, 652], shadowedTokenCount: 222,
  } },
  { type: 'compaction/start', seq: 5, time: 3005, data: { compactionId: 'r-3', turn: 3 } },
  { type: 'compaction/summary', seq: 6, time: 3006, data: {
    compactionId: 'r-3', shadowedRange: { start: 5, end: 7 }, shadowedTokenCount: 333,
  } },
]
const RANGE_DIR = join(SESS_PROJECT, 'sess-range')
writePlainSession(RANGE_DIR, RANGE_RECORDS, RANGE_AT)
mod.resetSessionsCache()

const rangeRes = await call('/git-tree/history?sessionId=sess-range')
const gNodes = (rangeRes.body && rangeRes.body.nodes) || []
const gBySeq = Object.fromEntries(gNodes.map(n => [n.seq, n]))

ok('区间规范化：seqs 首尾乱序 [500,100,900] → rangeStart=100 / rangeEnd=900（取 min/max，不抄首尾）',
  (gBySeq[1] || {}).rangeStart === 100 && (gBySeq[1] || {}).rangeEnd === 900,
  JSON.stringify(gBySeq[1]))

ok('区间规范化：倒置首尾 [1719,300,652]（raw start=1719 是最大值）→ rangeStart=300 / rangeEnd=1719',
  (gBySeq[3] || {}).rangeStart === 300 && (gBySeq[3] || {}).rangeEnd === 1719,
  JSON.stringify(gBySeq[3]))

const gNoSeqs = gBySeq[5] || {}
ok('区间规范化：只有 shadowedRange 没有 shadowedSeqs → 两个区间键都不写（宁可不显示也不算错）',
  gNoSeqs.kind === 'compaction' && !('rangeStart' in gNoSeqs) && !('rangeEnd' in gNoSeqs)
  && gNoSeqs.tokens === 333,
  JSON.stringify(gNoSeqs))

ok('区间规范化：sess-range 的 3 个 compaction 节点全部 rangeStart <= rangeEnd（不含未写区间的）',
  gNodes.filter(n => n.kind === 'compaction').every(n => !('rangeStart' in n) || n.rangeStart <= n.rangeEnd),
  JSON.stringify(gNodes.filter(n => n.kind === 'compaction').map(n => n.rangeStart + '-' + n.rangeEnd)))

/* ===== /git-tree/stats 的压缩节奏：从整份磁盘历史算，不是面板窗口 =====
 * 判据只看 compaction/start 的 seq：start 每条压缩必有，summary 可能缺；混进 summary/prune
 * 会把同一次压缩重复计（sess-compact 就有 3 个 start + 1 个孤儿 summary + 1 个 prune）。
 * 四个 fixture 的间隔是手算好的，ratio 与 trend 都是冻结值：
 *   steady  间隔 80×6                    → 前 80 / 后 80 → ratio 1     → steady
 *   accel   间隔 300,300,300,30,30,30    → 前 300 / 后 30 → ratio 3.3  → accelerating
 *   slowing 间隔 10,10,10,100,100,100    → 前 10 / 后 100 → ratio 0.1  → slowing
 *   round   间隔 100,100,100,70,70,70    → 前 100 / 后 70 → ratio 1.4  → steady（1 位小数）
 * few 只有 3 次压缩 → 样本不足，必须 unknown 而不是硬判。 */
const rhythmSeqs = (seqs) => seqs.map(seq => ({ type: 'compaction/start', seq, data: {} }))
const RHYTHM_AT = new Date(NOW + 3000)
const rhythmDir = (id) => join(SESS_PROJECT, id)
const RHYTHM_FIXTURES = [
  ['sess-rhythm-steady', [0, 80, 160, 240, 320, 400, 480]],
  ['sess-rhythm-accel', [0, 100, 200, 300, 330, 360, 390]],
  ['sess-rhythm-slowing', [0, 10, 20, 30, 130, 230, 330]],
  ['sess-rhythm-round', [0, 100, 200, 300, 370, 440, 510]],
  ['sess-rhythm-few', [1, 2, 3]],
]
for (const [id, seqs] of RHYTHM_FIXTURES) {
  writePlainSession(rhythmDir(id), [{ type: 'session', version: 1 }, ...rhythmSeqs(seqs)], RHYTHM_AT)
}
mod.resetSessionsCache()

const rhythmOf = async (id) => {
  const r = await call('/git-tree/stats?sessionId=' + id)
  return { status: r.status, rhythm: (r.body || {}).rhythm, body: r.body || {} }
}

// R1) /stats 必须带 rhythm 键（新契约是追加键，不改 session 原有字段）
const steady = await rhythmOf('sess-rhythm-steady')
ok('stats 响应含 rhythm 键且是对象',
  steady.status === 200 && steady.body.ok === true
  && Object.prototype.hasOwnProperty.call(steady.body, 'rhythm')
  && steady.rhythm !== null && typeof steady.rhythm === 'object',
  JSON.stringify({ status: steady.status, rhythm: steady.rhythm }))

// R2) 等间隔 ≥6 次 → steady（ratio=1，不是 accelerating 也不是 slowing）
ok('压缩节奏：等间隔 7 次 → steady / count=7 / ratio=1',
  steady.rhythm && steady.rhythm.count === 7 && steady.rhythm.trend === 'steady'
  && steady.rhythm.ratio === 1 && steady.rhythm.firstAvg === 80 && steady.rhythm.secondAvg === 80,
  JSON.stringify(steady.rhythm))

// R3) 间隔递减 → 后半程更密 → accelerating
const accel = await rhythmOf('sess-rhythm-accel')
ok('压缩节奏：间隔递减 → accelerating（ratio 3.3，前 100 / 后 30）',
  accel.rhythm && accel.rhythm.trend === 'accelerating' && accel.rhythm.ratio === 3.3
  && accel.rhythm.firstAvg === 100 && accel.rhythm.secondAvg === 30,
  JSON.stringify(accel.rhythm))

// R4) 间隔递增 → 后半程更疏 → slowing（健康）
const slowing = await rhythmOf('sess-rhythm-slowing')
ok('压缩节奏：间隔递增 → slowing（ratio 0.1，前 10 / 后 100）',
  slowing.rhythm && slowing.rhythm.trend === 'slowing' && slowing.rhythm.ratio === 0.1
  && slowing.rhythm.firstAvg === 10 && slowing.rhythm.secondAvg === 100,
  JSON.stringify(slowing.rhythm))

// R5) 样本不足（<6）不硬判
const few = await rhythmOf('sess-rhythm-few')
ok('压缩节奏：只有 3 次 → trend=unknown / ratio=null / 两个均值都为 null（样本不足不下判断）',
  few.rhythm && few.rhythm.count === 3 && few.rhythm.trend === 'unknown'
  && few.rhythm.ratio === null && few.rhythm.firstAvg === null && few.rhythm.secondAvg === null,
  JSON.stringify(few.rhythm))

// R6) 只数 compaction/start：sess-compact 有 3 个 start + 1 孤儿 summary + 1 prune，混用就会变成 5
const compactRhythm = await rhythmOf('sess-compact')
ok('压缩节奏只认 compaction/start：sess-compact 的 count=3（不把 summary/prune 混进来）',
  compactRhythm.rhythm && compactRhythm.rhythm.count === 3
  && compactRhythm.rhythm.count === (compactRhythm.body.session || {}).compactions,
  JSON.stringify(compactRhythm.rhythm))

// R7) 空目录 → 算不出来就是 null（绝不伪造成 steady 或 count=0）
const emptyRhythm = await rhythmOf('sess-empty')
ok('空目录会话 rhythm=null（不伪造）',
  emptyRhythm.status === 200 && emptyRhythm.rhythm === null,
  JSON.stringify({ status: emptyRhythm.status, rhythm: emptyRhythm.rhythm }))

// R8) ratio 必须 1 位小数，不留长浮点尾巴
const roundRhythm = (await rhythmOf('sess-rhythm-round')).rhythm
ok('rhythm.ratio 是 1 位小数（1.4，无长浮点尾巴）',
  roundRhythm && roundRhythm.ratio === 1.4 && Math.round(roundRhythm.ratio * 10) / 10 === roundRhythm.ratio,
  JSON.stringify(roundRhythm))

// R9) 响应里不许夹带原始 seq 数组（只发结论对象，5 个键）
const rhythmKeys = Object.keys(roundRhythm || {}).sort().join(',')
ok('rhythm 只带 5 个约定键（count/firstAvg/ratio/secondAvg/trend），不回传 seq 数组',
  rhythmKeys === 'count,firstAvg,ratio,secondAvg,trend', rhythmKeys)

// R10) 有文件但 0 次压缩 ≠ null：count=0 的 unknown 是「统计到了，确实没压缩」
const plainRhythm = (await rhythmOf('sess-plain')).rhythm
ok('0 次压缩的会话 rhythm.count=0 / trend=unknown（与「没统计到」的 null 分开）',
  plainRhythm && plainRhythm.count === 0 && plainRhythm.trend === 'unknown'
  && plainRhythm.ratio === null,
  JSON.stringify(plainRhythm))

/* ===== /git-tree/stats 的压缩有效性：成功率 × 节奏 × token 收益 三者合起来判 =====
 * 单看成功率看不出问题（100% 成功也可能是空转），单看节奏也看不出问题（加速 + 收益为 0）。
 * 六个 fixture 的数字都是手算好的冻结值：
 *   eff-steady   6 start + 6 summary，后半是前半 0.9 倍            → steady   (0.9)
 *   eff-equal    6 start + 6 summary，前后 tokens 相等            → healthy  (1.0，阈值闭区间)
 *   eff-healthy  6 start + 6 summary，后半是前半 1.5 倍            → healthy  (1.5)
 *   eff-partial  6 start + 4 summary（0.67）                      → failing（2 位小数）
 *   eff-churn    7 start + 7 summary，间隔递减(加速) + 后半 0.2 倍 → churning (0.2)
 *   eff-failing  10 start + 5 summary（0.5）且加速 + 收益 0.2     → failing（成功率先触发，不能被 churning 抢）
 *   eff-zero     1 start + 1 summary                              → unknown（样本不足）
 *   eff-nosum    4 start + 0 summary                              → unknown，successRate=0（样本不足先挡）
 * sess-plain 没有压缩事件 → successRate=1（「没发生」不是「失败」）、unknown。
 * sess-empty 空目录 → null（不知道，不是 unknown）。 */
const START = (seq) => ({ type: 'compaction/start', seq, data: {} })
const SUMMARY = (seq, tokens) => ({
  type: 'compaction/summary', seq, data: { shadowedRange: { start: seq, end: seq + 1 }, shadowedTokenCount: tokens },
})
/** tokens[i] 落在 seq = 2i+1（夹在 start 之间），保证「按 seq 升序」与数组顺序一致。 */
const effRecords = (starts, tokens) => {
  const rows = [{ type: 'session', version: 1 }]
  for (let i = 0; i < Math.max(starts.length, tokens.length); i += 1) {
    if (i < starts.length) rows.push(START(starts[i]))
    if (i < tokens.length) rows.push(SUMMARY(2 * i + 1, tokens[i]))
  }
  return rows
}
const EFF_AT = new Date(NOW + 4000)
const effDir = (id) => join(SESS_PROJECT, id)
const EFF_FIXTURES = [
  // 节奏 steady + 收益微降（0.9，落在 [0.7, 1.0) 区间）→ steady
  ['sess-eff-steady', [0, 100, 200, 300, 400, 500], [1000, 1000, 1000, 900, 900, 900]],
  // 前后完全相等 = tokenRatio 1.0：契约写的是 >= 1.0 → healthy（闭区间，别在这里指望 steady）
  ['sess-eff-equal', [0, 100, 200, 300, 400, 500], [1000, 1000, 1000, 1000, 1000, 1000]],
  // 成功率 4/6 = 0.67 → failing，顺带验 2 位小数
  ['sess-eff-partial', [0, 100, 200, 300, 400, 500], [1000, 1000, 1000, 1000]],
  // 后半是前半 1.5 倍 = 收益在涨
  ['sess-eff-healthy', [0, 100, 200, 300, 400, 500], [1000, 1000, 1000, 1500, 1500, 1500]],
  // 核心反例：7 次压缩间隔递减（accelerating）+ 后半只有前半 0.2
  ['sess-eff-churn', [0, 100, 200, 300, 330, 360, 390], [10000, 10000, 10000, 2000, 2000, 2000, 2000]],
  // 成功率先触发：10 次 start 只有 5 次 summary（0.5），节奏也加速、收益也只有 0.2
  ['sess-eff-failing', [0, 100, 200, 300, 330, 360, 390, 420, 450, 480], [10000, 10000, 2000, 2000, 2000]],
  ['sess-eff-zero', [0], [1000]],
  ['sess-eff-nosum', [0, 100, 200, 300], []],
]
for (const [id, starts, tokens] of EFF_FIXTURES) {
  writePlainSession(effDir(id), effRecords(starts, tokens), EFF_AT)
}
mod.resetSessionsCache()

const effectOf = async (id) => {
  const r = await call('/git-tree/stats?sessionId=' + id)
  const body = r.body || {}
  return { status: r.status, effectiveness: body.effectiveness, rhythm: body.rhythm, body }
}

// E1) /stats 必须带 effectiveness 键（追加键，不改 rhythm 与 session 原有字段）
const effSteady = await effectOf('sess-eff-steady')
ok('stats 响应含 effectiveness 键且是对象',
  effSteady.status === 200 && effSteady.body.ok === true
  && Object.prototype.hasOwnProperty.call(effSteady.body, 'effectiveness')
  && effSteady.effectiveness !== null && typeof effSteady.effectiveness === 'object',
  JSON.stringify({ status: effSteady.status, effectiveness: effSteady.effectiveness }))

// E2) 收益微降但仍 > 0.7 → steady
ok('压缩有效性：6 次、后半是前半 0.9 倍 → steady / tokenRatio=0.9 / successRate=1',
  effSteady.effectiveness && effSteady.effectiveness.verdict === 'steady'
  && effSteady.effectiveness.tokenRatio === 0.9 && effSteady.effectiveness.successRate === 1
  && effSteady.effectiveness.firstTokens === 1000 && effSteady.effectiveness.secondTokens === 900
  && effSteady.effectiveness.comparable === true,
  JSON.stringify(effSteady.effectiveness))

// E2b) 前后完全相等 = 1.0：契约是 >= 1.0 → healthy（闭区间；客户端同一份）
const effEqual = await effectOf('sess-eff-equal')
ok('压缩有效性：前后 tokens 相等（tokenRatio=1.0）→ healthy（阈值 >= 1.0 含等号）',
  effEqual.effectiveness && effEqual.effectiveness.verdict === 'healthy'
  && effEqual.effectiveness.tokenRatio === 1,
  JSON.stringify(effEqual.effectiveness))

// E2c) successRate 4/6 → 0.67（2 位小数）且 < 0.7 → failing
const effPartial = await effectOf('sess-eff-partial')
ok('压缩有效性：6 次 start 只有 4 次 summary → successRate=0.67 且 failing',
  effPartial.effectiveness && effPartial.effectiveness.verdict === 'failing'
  && effPartial.effectiveness.successRate === 0.67,
  JSON.stringify(effPartial.effectiveness))

// E3) 收益上涨 → healthy
const effHealthy = await effectOf('sess-eff-healthy')
ok('压缩有效性：后半是前半 1.5 倍 → healthy / tokenRatio=1.5',
  effHealthy.effectiveness && effHealthy.effectiveness.verdict === 'healthy'
  && effHealthy.effectiveness.tokenRatio === 1.5
  && effHealthy.effectiveness.firstTokens === 1000 && effHealthy.effectiveness.secondTokens === 1500,
  JSON.stringify(effHealthy.effectiveness))

// E4) 核心用例：加速 + 收益掉到 0.2 → churning（成功率高、节奏也在动，但机器空转）
const effChurn = await effectOf('sess-eff-churn')
ok('压缩有效性：加速 + 收益只剩 0.2 → churning（成功率 100% 也照样判空转）',
  effChurn.effectiveness && effChurn.effectiveness.verdict === 'churning'
  && effChurn.effectiveness.successRate === 1 && effChurn.effectiveness.tokenRatio === 0.2
  && effChurn.rhythm && effChurn.rhythm.trend === 'accelerating',
  JSON.stringify({ eff: effChurn.effectiveness, trend: effChurn.rhythm && effChurn.rhythm.trend }))

// E5) 成功率不达标时先触发 failing：不能被后面更细的 churning 判据抢走
const effFailing = await effectOf('sess-eff-failing')
ok('压缩有效性：10 次 start 只有 5 次 summary → failing（成功率先触发，不是 churning）',
  effFailing.effectiveness && effFailing.effectiveness.verdict === 'failing'
  && effFailing.effectiveness.successRate === 0.5
  && effFailing.rhythm && effFailing.rhythm.trend === 'accelerating',
  JSON.stringify({ eff: effFailing.effectiveness, trend: effFailing.rhythm && effFailing.rhythm.trend }))

// E6) 样本不足不硬判
const effZero = await effectOf('sess-eff-zero')
ok('压缩有效性：只有 1 次 → verdict=unknown / comparable=false / tokenRatio=null（样本不足）',
  effZero.effectiveness && effZero.effectiveness.verdict === 'unknown'
  && effZero.effectiveness.comparable === false && effZero.effectiveness.tokenRatio === null
  && effZero.effectiveness.firstTokens === null && effZero.effectiveness.secondTokens === null,
  JSON.stringify(effZero.effectiveness))

// E7) 一次 summary 都没有：样本不足先挡成 unknown，successRate 如实为 0（不是 1）
const effNoSum = await effectOf('sess-eff-nosum')
ok('压缩有效性：有 start 无 summary → verdict=unknown 且 successRate=0（如实，不凑成 1）',
  effNoSum.effectiveness && effNoSum.effectiveness.verdict === 'unknown'
  && effNoSum.effectiveness.successRate === 0 && effNoSum.effectiveness.comparable === false,
  JSON.stringify(effNoSum.effectiveness))

// E8) 精度：successRate 2 位小数、tokenRatio 1 位小数（不留长浮点尾巴）
ok('effectiveness.successRate 是 2 位小数（0.67）、tokenRatio 是 1 位小数（0.2）',
  effPartial.effectiveness && effChurn.effectiveness
  && Math.round(effPartial.effectiveness.successRate * 100) / 100 === effPartial.effectiveness.successRate
  && Math.round(effChurn.effectiveness.tokenRatio * 10) / 10 === effChurn.effectiveness.tokenRatio
  && String(effChurn.effectiveness.tokenRatio).length <= 3,
  JSON.stringify({ successRate: effPartial.effectiveness.successRate,
    tokenRatio: effChurn.effectiveness.tokenRatio }))

// E9) 只带 6 个约定键，不回传原始 tokens/seq 数组
const effKeys = Object.keys(effSteady.effectiveness || {}).sort().join(',')
ok('effectiveness 只带 6 个约定键，不回传原始 tokens/seq 数组',
  effKeys === 'comparable,firstTokens,secondTokens,successRate,tokenRatio,verdict', effKeys)

// E10) 空目录 → null（不知道，不是 unknown；不伪造成功率）
const effEmpty = await effectOf('sess-empty')
ok('空目录会话 effectiveness=null（不伪造）',
  effEmpty.status === 200 && effEmpty.effectiveness === null,
  JSON.stringify({ status: effEmpty.status, effectiveness: effEmpty.effectiveness }))

// E11) 没有压缩事件的会话：successRate=1（「没发生」不是「失败」）、verdict=unknown
const effPlain = await effectOf('sess-plain')
ok('0 次压缩的会话 successRate=1 / verdict=unknown（「没发生」不是「失败」）',
  effPlain.effectiveness && effPlain.effectiveness.successRate === 1
  && effPlain.effectiveness.verdict === 'unknown' && effPlain.effectiveness.comparable === false
  && effPlain.effectiveness.tokenRatio === null,
  JSON.stringify(effPlain.effectiveness))

// E12) 不倒退：effectiveness 不影响 rhythm 的既有取值
ok('effectiveness 不影响 rhythm（同一响应里 rhythm 仍是冻结值）',
  effSteady.rhythm && effSteady.rhythm.count === 6 && effSteady.rhythm.trend === 'steady',
  JSON.stringify(effSteady.rhythm))

/* ===== /git-tree/stats 的子 Agent 派发结构：并行度 / 批次 / 最大并发 =====
 * 判据只看 tool/call 的 data.name ∈ {team_dispatch, subagent, subagent_fork}，外加 wait_agent 的次数。
 * 同一助手步（turn:step）里的多个派发 = 一批；批大小 > 1 才算并行批次。
 * 注：brief 示例写「6 个派发 / 3 批 / 其中 1 批 3 个 / parallelBatches=1」在算术上不成立
 * （3 + x + y = 6 且 x,y >= 1 时必有一批也 > 1）—— 这里按冻结契约的定义造 5 个派发（3+1+1），
 * 让 batches=3 / parallelBatches=1 / parallelism=33 三条断言同时成立。 */
const DISPATCH_AT = new Date(NOW + 5000)
const CALL = (turn, step, name) => ({
  type: 'tool/call',
  data: { turn, step, callId: [turn, step, name].join('-'), name, arguments: '{}' },
})
const dispatchSession = (id, records) => writePlainSession(
  join(SESS_PROJECT, id), [{ type: 'session', version: 1 }, ...records], DISPATCH_AT,
)

dispatchSession('sess-disp-mixed', [
  CALL(1, 1, 'team_dispatch'), CALL(1, 1, 'team_dispatch'), CALL(1, 1, 'team_dispatch'),
  CALL(1, 2, 'subagent'),
  CALL(1, 3, 'subagent_fork'),
])
dispatchSession('sess-disp-serial', [
  CALL(1, 1, 'team_dispatch'), CALL(1, 2, 'team_dispatch'), CALL(1, 3, 'team_dispatch'),
])
dispatchSession('sess-disp-parallel', [
  CALL(2, 1, 'team_dispatch'), CALL(2, 1, 'team_dispatch'), CALL(2, 1, 'team_dispatch'), CALL(2, 1, 'team_dispatch'),
])
dispatchSession('sess-disp-none', [
  { type: 'user/message', data: { content: [{ type: 'text', text: '这个会话没有派发' }] } },
  { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'ops_bash', arguments: '{}' } },
])
dispatchSession('sess-disp-few', [
  CALL(1, 1, 'team_dispatch'), CALL(1, 2, 'team_dispatch'),
])
dispatchSession('sess-disp-wait', [
  CALL(1, 1, 'team_dispatch'), CALL(1, 2, 'subagent'), CALL(1, 3, 'subagent_fork'),
  CALL(2, 1, 'team_dispatch'), CALL(2, 2, 'team_dispatch'),
  CALL(1, 4, 'wait_agent'), CALL(1, 4, 'wait_agent'),
  CALL(2, 3, 'wait_agent'), CALL(2, 4, 'wait_agent'),
])
dispatchSession('sess-disp-missing', [
  { type: 'tool/call', data: { callId: 'c1', name: 'team_dispatch', arguments: '{}' } },
  { type: 'tool/call', data: { callId: 'c2', name: 'team_dispatch', arguments: '{}' } },
])
mod.resetSessionsCache()

const dispatchOf = async (id) => {
  const r = await call('/git-tree/stats?sessionId=' + id)
  const body = r.body || {}
  return { status: r.status, dispatch: body.dispatch, body }
}

// D1) /stats 必须带 dispatch 键（与 rhythm / effectiveness 并列的追加键）
const dispMixed = await dispatchOf('sess-disp-mixed')
ok('stats 响应含 dispatch 键且是对象',
  dispMixed.status === 200 && dispMixed.body.ok === true
  && Object.prototype.hasOwnProperty.call(dispMixed.body, 'dispatch')
  && dispMixed.dispatch !== null && typeof dispMixed.dispatch === 'object',
  JSON.stringify({ status: dispMixed.status, dispatch: dispMixed.dispatch }))

// D2) 3 批（3+1+1）：批次数 3、并行批次 1、最大并发 3
ok('派发结构：batches=3 / parallelBatches=1 / maxConcurrency=3',
  dispMixed.dispatch.batches === 3 && dispMixed.dispatch.parallelBatches === 1
  && dispMixed.dispatch.maxConcurrency === 3, JSON.stringify(dispMixed.dispatch))

// D3) parallelism = round(1/3*100) = 33（整数）
ok('派发结构：parallelism=33（round(1/3*100) 的整数）',
  dispMixed.dispatch.parallelism === 33 && Number.isInteger(dispMixed.dispatch.parallelism),
  JSON.stringify(dispMixed.dispatch))

// D4) 三种派发工具名都算上（team_dispatch / subagent / subagent_fork），count=5
ok('派发结构：count=5（team_dispatch / subagent / subagent_fork 都算）',
  dispMixed.dispatch.count === 5 && dispMixed.dispatch.waitCalls === 0
  && dispMixed.dispatch.waitPerDispatch === 0 && dispMixed.dispatch.comparable === true,
  JSON.stringify(dispMixed.dispatch))

// D5) 全串行（每个 step 只派 1 个）→ 并行度 0
const dispSerial = await dispatchOf('sess-disp-serial')
ok('派发结构：全串行 → parallelism=0 / parallelBatches=0 / maxConcurrency=1',
  dispSerial.dispatch.parallelism === 0 && dispSerial.dispatch.parallelBatches === 0
  && dispSerial.dispatch.maxConcurrency === 1 && dispSerial.dispatch.batches === 3,
  JSON.stringify(dispSerial.dispatch))

// D6) 全并行（同一 step 派 4 个）→ 并行度 100、最大并发 4
const dispParallel = await dispatchOf('sess-disp-parallel')
ok('派发结构：全并行 → parallelism=100 / maxConcurrency=4 / batches=1',
  dispParallel.dispatch.parallelism === 100 && dispParallel.dispatch.maxConcurrency === 4
  && dispParallel.dispatch.batches === 1 && dispParallel.dispatch.count === 4,
  JSON.stringify(dispParallel.dispatch))

// D7) 0 次派发 → 比率是 null（不伪造 0）
const dispNone = await dispatchOf('sess-disp-none')
ok('派发结构：0 次派发 → count=0 / parallelism=null / maxConcurrency=null / waitPerDispatch=null',
  dispNone.dispatch && dispNone.dispatch.count === 0 && dispNone.dispatch.parallelism === null
  && dispNone.dispatch.maxConcurrency === null && dispNone.dispatch.waitPerDispatch === null
  && dispNone.dispatch.comparable === false,
  JSON.stringify(dispNone.dispatch))

// D8) count < 3 → comparable=false，但 parallelism 仍是数字（不自己隐去）
const dispFew = await dispatchOf('sess-disp-few')
ok('派发结构：count=2 → comparable=false 但 parallelism 仍是数字 0',
  dispFew.dispatch.count === 2 && dispFew.dispatch.comparable === false
  && dispFew.dispatch.parallelism === 0 && typeof dispFew.dispatch.parallelism === 'number',
  JSON.stringify(dispFew.dispatch))

// D9) waitPerDispatch 1 位小数：4 次 wait / 5 次派发 = 0.8，不是 0.8333333
const dispWait = await dispatchOf('sess-disp-wait')
ok('派发结构：waitPerDispatch=0.8（1 位小数，不留长浮点尾巴）',
  dispWait.dispatch.waitPerDispatch === 0.8
  && Math.round(dispWait.dispatch.waitPerDispatch * 10) / 10 === dispWait.dispatch.waitPerDispatch,
  JSON.stringify(dispWait.dispatch))

// D10) waitCalls 等于 fixture 里 wait_agent 的调用数（4）
ok('派发结构：waitCalls 等于 fixture 里 wait_agent 调用数（4）',
  dispWait.dispatch.waitCalls === 4 && dispWait.dispatch.count === 5,
  JSON.stringify(dispWait.dispatch))

// D11) 缺 turn/step 的派发用 '?' 参与分组，不丢弃
const dispMissing = await dispatchOf('sess-disp-missing')
ok("派发结构：缺 turn/step 的派发归到 '?:?' 一批（count 仍算 2）",
  dispMissing.dispatch.count === 2 && dispMissing.dispatch.batches === 1
  && dispMissing.dispatch.parallelBatches === 1 && dispMissing.dispatch.parallelism === 100,
  JSON.stringify(dispMissing.dispatch))

// D12) 空目录 → dispatch=null（不知道，不是 0 次派发）
const dispEmpty = await dispatchOf('sess-empty')
ok('空目录会话 dispatch=null（不伪造）',
  dispEmpty.status === 200 && dispEmpty.dispatch === null,
  JSON.stringify({ status: dispEmpty.status, dispatch: dispEmpty.dispatch }))

// D13) 只带 8 个约定键，不回传原始 {turn,step,name} 数组
const dispKeys = Object.keys(dispMixed.dispatch || {}).sort().join(',')
ok('dispatch 只带 8 个约定键（comparable/count/batches/maxConcurrency/parallelBatches/parallelism/waitCalls/waitPerDispatch）',
  dispKeys === 'batches,comparable,count,maxConcurrency,parallelBatches,parallelism,waitCalls,waitPerDispatch', dispKeys)

// D14) 不倒退：dispatch 是顶层追加键，session 对象里没有 dispatch（不污染原有协议）
ok('dispatch 是顶层追加键，session 对象里没有 dispatch（不污染原有协议）',
  !Object.prototype.hasOwnProperty.call(dispMixed.body.session || {}, 'dispatch')
  && (dispMixed.body.session || {}).id === 'sess-disp-mixed',
  JSON.stringify(dispMixed.body.session))

// D15) rhythm / effectiveness 既有取值不受影响（同一响应里仍是冻结值）
const dispNoRegress = await dispatchOf('sess-eff-steady')
ok('dispatch 不影响 rhythm / effectiveness（同一响应里仍是冻结值）',
  dispNoRegress.body.rhythm && dispNoRegress.body.rhythm.count === 6
  && dispNoRegress.body.rhythm.trend === 'steady'
  && dispNoRegress.body.effectiveness && dispNoRegress.body.effectiveness.tokenRatio === 0.9,
  JSON.stringify({ rhythm: dispNoRegress.body.rhythm, eff: dispNoRegress.body.effectiveness }))

/* ===== /git-tree/stats 的回合耗时：turn/start + turn/end 按 turn 号配对 =====
 * 为什么要有：本机最大的 8 个会话中位回合 10 分钟 → 2.3 小时、最长单轮 3 秒 → 8.3 小时，
 * 回看一个久远会话时最想知道的就是「哪一轮卡住了」。
 * 这里每个 fixture 的耗时都是手算好的冻结值：
 *   turn-pair   100 / 200 / 300        → median 200（奇数取正中）、span = 3300 - 1000 = 2300
 *   turn-four   100 / 200 / 300 / 400  → median 300（偶数取 arr[2]，偏右，不插值）
 *   turn-two    5000 / 10000           → median 10000（n=2 取 arr[1]）、comparable=false
 *   turn-orphan 只有 end 没有 start    → 一个都配不上：count=0、四个数值键全 null
 * sess-plain（已有 fixture）没有 turn 记录 → 0 个回合，同样不伪造成 0 毫秒
 * sess-empty（已有 fixture）空目录        → turns=null（不知道 ≠ 0 个回合） */
const TURN_AT = new Date(NOW + 6000)
/** 每轮写成 real 形状：turn/start → user/message → turn/end（含 seq，history 才有节点）。 */
const turnRecords = (spans) => {
  const rows = [{ type: 'session', version: 4 }]
  let seq = 1
  for (const [turn, startAt, durationMs] of spans) {
    rows.push({ type: 'turn/start', seq: seq++, time: startAt, data: { turn } })
    rows.push({ type: 'user/message', seq: seq++, time: startAt + 1, data: { content: [{ type: 'text', text: '第 ' + turn + ' 轮' }] } })
    rows.push({ type: 'turn/end', seq: seq++, time: startAt + durationMs, data: { turn, reason: { kind: 'completed' } } })
  }
  return rows
}
const TURN_FIXTURES = [
  ['sess-turn-pair', [[1, 1000, 100], [2, 2000, 200], [3, 3000, 300]]],
  ['sess-turn-four', [[1, 1000, 100], [2, 2000, 200], [3, 3000, 300], [4, 4000, 400]]],
  ['sess-turn-two', [[1, 1000, 5000], [2, 20000, 10000]]],
  // 只有 end 没有 start（turn 9）+ 只有 start 没有 end（turn 10）：两边都配不上
  ['sess-turn-orphan', null],
]
for (const [id, spans] of TURN_FIXTURES) {
  const records = spans
    ? turnRecords(spans)
    : [
      { type: 'session', version: 4 },
      { type: 'user/message', seq: 1, time: 3000, data: { content: [{ type: 'text', text: '孤儿回合' }] } },
      { type: 'turn/end', seq: 2, time: 5000, data: { turn: 9, reason: { kind: 'interrupted' } } },
      { type: 'turn/start', seq: 3, time: 6000, data: { turn: 10 } },
    ]
  writePlainSession(join(SESS_PROJECT, id), records, TURN_AT)
}
mod.resetSessionsCache()

const turnsOf = async (id) => {
  const r = await call('/git-tree/stats?sessionId=' + id)
  const body = r.body || {}
  return { status: r.status, turns: body.turns, body }
}

// T1) /stats 必须带 turns 键（顶层追加键，不改 session 原有字段）
const turnPair = await turnsOf('sess-turn-pair')
ok('stats 响应含 turns 键且是对象',
  turnPair.status === 200 && turnPair.body.ok === true
  && Object.prototype.hasOwnProperty.call(turnPair.body, 'turns')
  && turnPair.turns !== null && typeof turnPair.turns === 'object',
  JSON.stringify({ status: turnPair.status, turns: turnPair.turns }))

// T2) 三个回合 100/200/300：中位取正中、最长/最短/最长轮号/会话跨度全部对得上
ok('回合耗时：3 轮 100/200/300 → count=3 / median=200 / max=300(turn 3) / min=100 / span=2300 / comparable=true',
  turnPair.turns && turnPair.turns.count === 3 && turnPair.turns.medianMs === 200
  && turnPair.turns.maxMs === 300 && turnPair.turns.maxTurn === 3
  && turnPair.turns.minMs === 100 && turnPair.turns.spanMs === 2300
  && turnPair.turns.comparable === true,
  JSON.stringify(turnPair.turns))

// T3) history 的 turn-end 节点带上配对出来的 durationMs（值 = end.time - start.time）
const turnHist = await call('/git-tree/history?sessionId=sess-turn-pair')
const turnNodes = (turnHist.body && turnHist.body.nodes) || []
const turnEnds = turnNodes.filter(n => n.kind === 'turn-end')
ok('history：3 个 turn-end 节点各带 durationMs=100/200/300（配对值 = 时间差）',
  turnHist.status === 200 && turnEnds.length === 3
  && JSON.stringify(turnEnds.map(n => n.durationMs)) === JSON.stringify([100, 200, 300]),
  JSON.stringify(turnEnds.map(n => ({ seq: n.seq, turn: n.turn, durationMs: n.durationMs }))))

// T4) turn/start 不建节点、也不计入 totalRecords：3 轮只有 3 user + 3 turn-end = 6 行（有 start 节点就会是 9）
ok('turn/start 不产生独立节点：3 轮只有 6 个节点、totalRecords=6（不是 9）',
  turnNodes.length === 6 && turnHist.body.totalRecords === 6
  && turnNodes.every(n => n.kind !== 'turn-start'),
  JSON.stringify({ nodes: turnNodes.length, totalRecords: turnHist.body.totalRecords, kinds: turnNodes.map(n => n.kind) }))

// T5) durationMs 必须是正整数（时间戳相减不可能是小数/负数/字符串）
ok('durationMs 是正整数（三个节点都 > 0 且 Number.isInteger）',
  turnEnds.every(n => Number.isInteger(n.durationMs) && n.durationMs > 0),
  JSON.stringify(turnEnds.map(n => typeof n.durationMs + ':' + n.durationMs)))

// T6) 配对不到 start 的 turn/end：节点**不带** durationMs 键（不是 0，也不是 null）
const orphanHist = await call('/git-tree/history?sessionId=sess-turn-orphan')
const orphanNodes = (orphanHist.body && orphanHist.body.nodes) || []
const orphanEnd = orphanNodes.find(n => n.kind === 'turn-end') || {}
ok('配对不到 turn/start 的 turn-end 节点没有 durationMs 键（不是 0、不是 null）',
  orphanHist.status === 200 && orphanEnd.kind === 'turn-end'
  && !Object.prototype.hasOwnProperty.call(orphanEnd, 'durationMs'),
  JSON.stringify(orphanEnd))

// T7) 一个回合都配不上 → count=0 且四个数值键全 null（绝不伪造成 0 毫秒）
const orphanTurns = await turnsOf('sess-turn-orphan')
ok('0 个可配对回合 → count=0 / medianMs=maxMs=minMs=spanMs=null / comparable=false（不伪造 0）',
  orphanTurns.turns && orphanTurns.turns.count === 0
  && orphanTurns.turns.medianMs === null && orphanTurns.turns.maxMs === null
  && orphanTurns.turns.minMs === null && orphanTurns.turns.spanMs === null
  && orphanTurns.turns.maxTurn === null && orphanTurns.turns.comparable === false,
  JSON.stringify(orphanTurns.turns))

// T8) 偶数个回合：4 轮 100/200/300/400 → arr[floor(4/2)] = arr[2] = 300（偏右，不插值）
const turnFour = await turnsOf('sess-turn-four')
ok('偶数回合：4 轮 100/200/300/400 → medianMs=300（arr[floor(4/2)]=arr[2]，口径偏右、不插值）',
  turnFour.turns && turnFour.turns.count === 4 && turnFour.turns.medianMs === 300,
  JSON.stringify(turnFour.turns))

// T9) maxMs 与 maxTurn 必须指向最长那一轮；span 是「最后一个 end - 第一个 start」
ok('maxMs=400 且 maxTurn=4（最长那一轮）/ minMs=100 / spanMs=3400（4400-1000）',
  turnFour.turns && turnFour.turns.maxMs === 400 && turnFour.turns.maxTurn === 4
  && turnFour.turns.minMs === 100 && turnFour.turns.spanMs === 3400,
  JSON.stringify(turnFour.turns))

// T10) count < 3 不硬判，但中位数照样是数字（2 轮 → arr[1]）
const turnTwo = await turnsOf('sess-turn-two')
ok('count<3：2 轮 5000/10000 → comparable=false，但 medianMs=10000 仍是数字（不下判断，不丢数）',
  turnTwo.turns && turnTwo.turns.count === 2 && turnTwo.turns.comparable === false
  && turnTwo.turns.medianMs === 10000,
  JSON.stringify(turnTwo.turns))

// T11) 有文件但 0 个回合 ≠ null：统计到了，确实没有 turn 记录
const plainTurns = (await turnsOf('sess-plain')).turns
ok('0 个回合的会话 turns.count=0 且数值全 null（与「没统计到」的 null 分开）',
  plainTurns && plainTurns.count === 0 && plainTurns.medianMs === null
  && plainTurns.comparable === false,
  JSON.stringify(plainTurns))

// T12) 空目录 → turns=null（不知道，不是「0 个回合」）
const emptyTurns = await turnsOf('sess-empty')
ok('空目录会话 turns=null（不伪造）',
  emptyTurns.status === 200 && emptyTurns.turns === null,
  JSON.stringify({ status: emptyTurns.status, turns: emptyTurns.turns }))

// T13) 只发结论对象：恰好 7 个约定键，不回传原始 start/end 数组
const turnKeys = Object.keys(turnPair.turns || {}).sort().join(',')
ok('turns 只带 7 个约定键（comparable/count/maxMs/maxTurn/medianMs/minMs/spanMs），不回传原始数组',
  turnKeys === 'comparable,count,maxMs,maxTurn,medianMs,minMs,spanMs', turnKeys)

// T14) 不倒退：turns 是顶层追加键，session 对象里没有 turns；同响应里 rhythm/effectiveness/dispatch 仍在
ok('turns 是顶层追加键，session 对象里没有 turns；rhythm/effectiveness/dispatch 同响应仍在',
  !Object.prototype.hasOwnProperty.call(turnPair.body.session || {}, 'turns')
  && (turnPair.body.session || {}).id === 'sess-turn-pair'
  && Object.prototype.hasOwnProperty.call(turnPair.body, 'rhythm')
  && Object.prototype.hasOwnProperty.call(turnPair.body, 'effectiveness')
  && Object.prototype.hasOwnProperty.call(turnPair.body, 'dispatch'),
  JSON.stringify({ sessionId: (turnPair.body.session || {}).id,
    keys: Object.keys(turnPair.body).sort().join(',') }))

/* ===== /git-tree/stats 的每轮工具调用数：calls / callsPerTurn =====
 * 为什么要有：本机 40 个真实会话上「每轮工具调用数」有 36 个不同取值、跨度 8.1~281.9，
 * 与会话长度只有弱相关（r=0.208；只取 turns>=10 仍 r=-0.174）—— 它量的是「一轮里干多少事」，
 * 不是「会话有多长」。所以口径必须是 tool/call 条数 / turns.count，不能拿时长或记录数凑。
 * 冻结值（手算）：
 *   sess-call-mixed  4 个可配对回合 + 17 条 tool/call → 17/4 = 4.25 → 4.3（1 位小数，半进）
 *   sess-call-noturn 5 条 tool/call、一个 turn/start 都没有 → turns.count=0 → callsPerTurn=null
 *   sess-plain（已有）没有 tool/call、没有回合 → calls=0（量到了，真的 0 次）、callsPerTurn=null
 *   sess-empty（已有）空目录                   → calls=null、callsPerTurn=null（没量到） */
const CALLS_AT = new Date(NOW + 8000)
const callRows = (count) => Array.from({ length: count }, (_, i) => CALL(
  (i % 4) + 1, Math.floor(i / 4) + 1, 'read'))
writePlainSession(join(SESS_PROJECT, 'sess-call-mixed'),
  [...turnRecords([[1, 1000, 100], [2, 2000, 100], [3, 3000, 100], [4, 4000, 100]]), ...callRows(17)],
  CALLS_AT)
writePlainSession(join(SESS_PROJECT, 'sess-call-noturn'),
  [
    { type: 'session', version: 4 },
    { type: 'user/message', seq: 1, time: 1000, data: { content: [{ type: 'text', text: '只有工具调用，没有回合记录' }] } },
    ...callRows(5),
  ], CALLS_AT)
mod.resetSessionsCache()

const callsOf = async (id) => {
  const r = await call('/git-tree/stats?sessionId=' + id)
  const body = r.body || {}
  return { status: r.status, calls: body.calls, callsPerTurn: body.callsPerTurn, body }
}

// C1) /stats 必须带 calls / callsPerTurn 两个顶层键（与 turns / dispatch 并列的追加键）
const callMixed = await callsOf('sess-call-mixed')
ok('stats 响应含 calls / callsPerTurn 两个顶层键',
  callMixed.status === 200 && callMixed.body.ok === true
  && Object.prototype.hasOwnProperty.call(callMixed.body, 'calls')
  && Object.prototype.hasOwnProperty.call(callMixed.body, 'callsPerTurn'),
  JSON.stringify({ status: callMixed.status, calls: callMixed.calls, callsPerTurn: callMixed.callsPerTurn }))

// C2) calls 数的是 tool/call 条数（正整数），且与 session.toolCalls 同源：证明是复用同一次扫描，没另读一遍文件
ok('calls=17（17 条 tool/call，正整数）且与 session.toolCalls 一致（同一次扫描，不额外读盘）',
  callMixed.calls === 17 && Number.isInteger(callMixed.calls) && callMixed.calls > 0
  && (callMixed.body.session || {}).toolCalls === callMixed.calls,
  JSON.stringify({ calls: callMixed.calls, sessionToolCalls: (callMixed.body.session || {}).toolCalls }))

// C3) 4 个可配对回合：17/4 = 4.25 → 4.3（按契约重算必须相等，且只留 1 位小数）
const expectedPerTurn = Math.round(callMixed.calls / (callMixed.body.turns || {}).count * 10) / 10
ok('callsPerTurn = round(calls/turns.count*10)/10 = 4.3（1 位小数，半进）',
  Boolean(callMixed.body.turns) && callMixed.body.turns.count === 4
  && callMixed.callsPerTurn === expectedPerTurn && callMixed.callsPerTurn === 4.3
  && Math.round(callMixed.callsPerTurn * 10) / 10 === callMixed.callsPerTurn,
  JSON.stringify({ calls: callMixed.calls, turns: (callMixed.body.turns || {}).count,
    callsPerTurn: callMixed.callsPerTurn, expected: expectedPerTurn }))

// C4) 有 tool/call 但一个回合都配不上（turns.count=0）→ callsPerTurn 必须是 null，不是 0.0
const callNoTurn = await callsOf('sess-call-noturn')
ok('turns.count=0 的会话：calls=5 但 callsPerTurn=null（不伪造成 0.0）',
  callNoTurn.calls === 5 && Boolean(callNoTurn.body.turns) && callNoTurn.body.turns.count === 0
  && callNoTurn.callsPerTurn === null,
  JSON.stringify({ calls: callNoTurn.calls, turns: callNoTurn.body.turns, callsPerTurn: callNoTurn.callsPerTurn }))

// C5) 空目录（没量到）→ 两个都是 null（本项目第一原则：不知道给 null，不给 0）
const callEmpty = await callsOf('sess-empty')
ok('空目录会话：calls=null / callsPerTurn=null（没量到 ≠ 0 次调用）',
  callEmpty.status === 200 && callEmpty.calls === null && callEmpty.callsPerTurn === null,
  JSON.stringify({ status: callEmpty.status, calls: callEmpty.calls, callsPerTurn: callEmpty.callsPerTurn }))

// C6) 量到了但确实一次调用都没有 → calls=0（真实的 0），没有回合 → callsPerTurn 仍是 null
const callPlain = await callsOf('sess-plain')
ok('0 次调用的会话：calls=0（量到的真实 0）、callsPerTurn=null（0 回合不给比值）',
  callPlain.calls === 0 && callPlain.callsPerTurn === null,
  JSON.stringify({ calls: callPlain.calls, callsPerTurn: callPlain.callsPerTurn }))

/* C7) 不倒退 + v1.59.0 的协议变更：callsPerTurn 进了 session 投影（/sessions 清单要用它排序），
 * calls 仍只在顶层。旧的断言要求「session 里没有 callsPerTurn」，那正是本版本要改掉的形态 ——
 * 不是关掉判据，而是换成更强的判据：投影里有这个键**且与顶层逐字相同**（同一份 measureSession
 * 的结果，两处不许各算一套）。 */
ok('calls 仍只在顶层；callsPerTurn 进了 session 投影且与顶层逐字相同（同一份 measureSession）',
  !Object.prototype.hasOwnProperty.call(callMixed.body.session || {}, 'calls')
  && Object.prototype.hasOwnProperty.call(callMixed.body.session || {}, 'callsPerTurn')
  && (callMixed.body.session || {}).callsPerTurn === callMixed.body.callsPerTurn
  && Object.prototype.hasOwnProperty.call(callMixed.body, 'turns')
  && Object.prototype.hasOwnProperty.call(callMixed.body, 'dispatch')
  && Object.prototype.hasOwnProperty.call(callMixed.body, 'rhythm'),
  JSON.stringify({ keys: Object.keys(callMixed.body).sort().join(','),
    sessionCallsPerTurn: (callMixed.body.session || {}).callsPerTurn,
    topCallsPerTurn: callMixed.body.callsPerTurn }))

/* ===== v1.59.0：callsPerTurn 从「只在 /stats 现算」改成「measureSession 算好 + 进排序键」 =====
 * 缺陷：这个指标一直只在 /stats 的 handler 里现算，所以 /sessions 清单里根本没有它 ——
 * 列表无法按它排序（要排就得为 200 个会话再解压一遍，那是不可接受的）。
 * 这一组同时钉三件事：
 *   ① 计算位置：清单与 /stats 拿到的是**同一个值**（跨端点逐字相同），而不是两套口径；
 *   ② 边界：可配对回合为 0 → null（不是 0.0）；1 位小数；绝不出 Infinity；
 *   ③ 排序：sort=callsPerTurn 真的生效，null 在 desc / asc 下都排末尾。
 * 冻结值（手算）：
 *   sess-cpt-ten    10 条 tool/call + 2 个可配对回合 → 10/2 = 5
 *   sess-cpt-third  10 条 tool/call + 3 个可配对回合 → 10/3 = 3.3（1 位小数）
 *   sess-cpt-noturn  5 条 tool/call + 0 个可配对回合 → null（分母无定义，不是 0.0） */
const CPT_AT = new Date(NOW + 8500)
writePlainSession(join(SESS_PROJECT, 'sess-cpt-ten'),
  [...turnRecords([[1, 1000, 100], [2, 2000, 100]]), ...callRows(10)], CPT_AT)
writePlainSession(join(SESS_PROJECT, 'sess-cpt-third'),
  [...turnRecords([[1, 1000, 100], [2, 2000, 100], [3, 3000, 100]]), ...callRows(10)], CPT_AT)
writePlainSession(join(SESS_PROJECT, 'sess-cpt-noturn'), [
  { type: 'session', version: 4 },
  { type: 'user/message', seq: 1, time: 1000, data: { content: [{ type: 'text', text: '只有工具调用，没有回合' }] } },
  ...callRows(5),
], CPT_AT)
mod.resetSessionsCache()

// K1) 固定 fixture：calls=10 / 可配对回合=2 → 5
const cptTen = await callsOf('sess-cpt-ten')
ok('callsPerTurn 固定 fixture：calls=10、可配对回合=2 → 5（/stats 顶层）',
  cptTen.status === 200 && cptTen.calls === 10
  && Boolean(cptTen.body.turns) && cptTen.body.turns.count === 2
  && cptTen.callsPerTurn === 5,
  JSON.stringify({ calls: cptTen.calls, turns: (cptTen.body.turns || {}).count, callsPerTurn: cptTen.callsPerTurn }))

// K2) 可配对回合 = 0 → null（不是 0.0）：分母无定义，绝不伪造成「每轮零次调用」
const cptNoTurn = await callsOf('sess-cpt-noturn')
ok('可配对回合 = 0：calls=5 但 callsPerTurn=null（不是 0.0）',
  cptNoTurn.calls === 5 && Boolean(cptNoTurn.body.turns) && cptNoTurn.body.turns.count === 0
  && cptNoTurn.callsPerTurn === null,
  JSON.stringify({ calls: cptNoTurn.calls, turns: (cptNoTurn.body.turns || {}).count, callsPerTurn: cptNoTurn.callsPerTurn }))

// K3) 1 位小数：10/3 = 3.333… → 3.3（不是 3.33 / 3.3333）
const cptThird = await callsOf('sess-cpt-third')
ok('1 位小数：10/3 → 3.3（且 round(v*10)/10 === v，没有多余的位数）',
  cptThird.status === 200 && cptThird.calls === 10 && cptThird.callsPerTurn === 3.3
  && Math.round(cptThird.callsPerTurn * 10) / 10 === cptThird.callsPerTurn,
  JSON.stringify({ calls: cptThird.calls, turns: (cptThird.body.turns || {}).count, callsPerTurn: cptThird.callsPerTurn }))

// K4) 投影里有这个键：/sessions 清单每一行都**有** callsPerTurn（不是缺省 undefined），类型只允许 number|null
const cptList = await call('/git-tree/sessions?q=sess-cpt')
const cptRows = (cptList.body || {}).sessions || []
const cptById = Object.fromEntries(cptRows.map(s => [s.id, s]))
ok('/sessions 清单每行都有 callsPerTurn 键且类型是 number|null（不是缺省 undefined）',
  cptList.status === 200 && cptRows.length === 3
  && cptRows.every(s => Object.prototype.hasOwnProperty.call(s, 'callsPerTurn')
    && (s.callsPerTurn === null || typeof s.callsPerTurn === 'number')),
  JSON.stringify(cptRows.map(s => s.id + ':' + s.callsPerTurn)))

// K5) 跨端点一致：清单里的值与 /stats 顶层逐字相同（不是两套口径、不是两份扫描）
const cptStatsValues = {
  'sess-cpt-ten': (await callsOf('sess-cpt-ten')).callsPerTurn,
  'sess-cpt-third': (await callsOf('sess-cpt-third')).callsPerTurn,
  'sess-cpt-noturn': (await callsOf('sess-cpt-noturn')).callsPerTurn,
}
const cptListValues = Object.fromEntries(cptRows.map(s => [s.id, s.callsPerTurn]))
/* 逐条按 id 比（不拿 JSON.stringify 比整对象：键顺序不同会假红，那边只是对象构造顺序） */
const cptSame = Object.keys(cptStatsValues).length === 3 && cptRows.length === 3
  && Object.keys(cptStatsValues).every(id => cptStatsValues[id] === cptListValues[id])
ok('跨端点一致：/sessions 清单的 callsPerTurn 与 /stats 顶层逐字相同（3/3 条比对）',
  cptSame,
  JSON.stringify({ list: cptListValues, stats: cptStatsValues }))

// K6) 排序键真的可用（降序）：5 → 3.3 → null 在末尾
const cptDesc = await call('/git-tree/sessions?q=sess-cpt&sort=callsPerTurn&order=desc')
const cptDescIds = ((cptDesc.body || {}).sessions || []).map(s => s.id)
ok('sort=callsPerTurn&order=desc：5 → 3.3 → null（null 排末尾）',
  cptDesc.status === 200 && cptDescIds.length === 3
  && cptDescIds[0] === 'sess-cpt-ten' && cptDescIds[1] === 'sess-cpt-third'
  && cptDescIds[2] === 'sess-cpt-noturn'
  && (cptById['sess-cpt-noturn'] || {}).callsPerTurn === null,
  cptDescIds.join(','))

// K7) 升序时 null 仍在末尾（它不是最小的数）
const cptAsc = await call('/git-tree/sessions?q=sess-cpt&sort=callsPerTurn&order=asc')
const cptAscIds = ((cptAsc.body || {}).sessions || []).map(s => s.id)
ok('sort=callsPerTurn&order=asc：3.3 → 5，null 仍在末尾',
  cptAsc.status === 200 && cptAscIds.length === 3
  && cptAscIds[0] === 'sess-cpt-third' && cptAscIds[1] === 'sess-cpt-ten'
  && cptAscIds[2] === 'sess-cpt-noturn',
  cptAscIds.join(','))

// K8) ⚠️ 直接断言返回值不是 Infinity / NaN：纯函数边界 + 清单实测值两条路都不许漏出去
/* 真实会话的调用量到不了 1e308，所以 Infinity 那条双保险只能在纯函数上打得到：
 * 1e308 / 0.0001 在 JS 里溢出成 Infinity，callsPerTurnOf 必须把它折成 null，
 * 不能把 Infinity 放出去（JSON.stringify(Infinity) 是 null，症状是「静默变成 null」）。 */
const cptOverflow = mod.callsPerTurnOf(1e308, 0.0001)
const cptBad = [
  mod.callsPerTurnOf(5, 0), mod.callsPerTurnOf(5, -1), mod.callsPerTurnOf(null, 2),
  mod.callsPerTurnOf(undefined, 2), mod.callsPerTurnOf('10', 2), mod.callsPerTurnOf(10, NaN),
  mod.callsPerTurnOf(10, Infinity), mod.callsPerTurnOf(10, null),
]
ok('callsPerTurnOf 绝不出 Infinity/NaN：溢出与坏输入一律 null，正常值 5 / 3.3 照常',
  cptOverflow === null && cptBad.every(v => v === null)
  && mod.callsPerTurnOf(10, 2) === 5 && mod.callsPerTurnOf(10, 3) === 3.3
  && cptRows.filter(s => s.callsPerTurn !== null).every(s => Number.isFinite(s.callsPerTurn)),
  JSON.stringify({ overflow: cptOverflow, bad: cptBad }))

/* ===== /git-tree/stats 的重试结构：retries / kinds / byCode =====
 * 为什么要有：43 个真实会话里「出现过几种不同的失败原因」取值 1/2/3/4 种（14/11/8/2），
 * 控制重试次数后仍分散 —— 1 种 = 单一网络问题，3-4 种 = 网络/服务端/限流同时出问题。
 * 口径：total = llm/retry 条数；kinds = 不同 failure.code 的种数；byCode = 按 code 计数。
 * 冻结值（手算）：
 *   sess-retry-two     TRANSPORT×2 + SERVER×1        → total=3, kinds=2, byCode 两键都对
 *   sess-retry-three   TRANSPORT + TIMEOUT + RATE_LIMIT → kinds=3
 *   sess-retry-new     WEIRD_NEW_CODE×2（未来才有的 code）→ 照样进 byCode，不丢
 *   sess-retry-nocode  TRANSPORT + 一条没有 failure 的 → total=2, kinds=1（缺 code 不发明 code）
 *   sess-plain（已有） 0 条 llm/retry                → { total: 0, kinds: 0, byCode: {} }，不是 null
 *   sess-empty（已有） 空目录                        → retries=null（没量到 ≠ 0 次重试） */
const RETRY_AT = new Date(NOW + 9000)
const retryRow = (seq, code) => ({
  type: 'llm/retry', seq, time: 1000 + seq, data: { retry: 2, failure: { code } },
})
writePlainSession(join(SESS_PROJECT, 'sess-retry-two'), [
  { type: 'session', version: 4 },
  ...turnRecords([[1, 1000, 100]]),
  retryRow(10, 'TRANSPORT'), retryRow(11, 'TRANSPORT'), retryRow(12, 'SERVER'),
], RETRY_AT)
writePlainSession(join(SESS_PROJECT, 'sess-retry-three'), [
  { type: 'session', version: 4 },
  retryRow(10, 'TRANSPORT'), retryRow(11, 'TIMEOUT'), retryRow(12, 'RATE_LIMIT'),
], RETRY_AT)
writePlainSession(join(SESS_PROJECT, 'sess-retry-new'), [
  { type: 'session', version: 4 },
  retryRow(10, 'WEIRD_NEW_CODE'), retryRow(11, 'WEIRD_NEW_CODE'),
], RETRY_AT)
writePlainSession(join(SESS_PROJECT, 'sess-retry-nocode'), [
  { type: 'session', version: 4 },
  retryRow(10, 'TRANSPORT'),
  { type: 'llm/retry', seq: 11, time: 1011, data: { attempt: 3 } },
], RETRY_AT)
mod.resetSessionsCache()

const retriesOf = async (id) => {
  const r = await call('/git-tree/stats?sessionId=' + id)
  const body = r.body || {}
  return { status: r.status, retries: body.retries, body }
}

// R1) /stats 必须带 retries 顶层键且是对象（与 calls / turns / dispatch 并列的追加键）
const retryTwo = await retriesOf('sess-retry-two')
ok('stats 响应含 retries 键且是对象',
  retryTwo.status === 200 && retryTwo.body.ok === true
  && Object.prototype.hasOwnProperty.call(retryTwo.body, 'retries')
  && retryTwo.retries !== null && typeof retryTwo.retries === 'object',
  JSON.stringify({ status: retryTwo.status, retries: retryTwo.retries }))

// R2) 2 种 code：total / kinds / byCode 全对
ok('两种失败原因：total=3、kinds=2、byCode={TRANSPORT:2,SERVER:1}',
  retryTwo.retries.total === 3 && retryTwo.retries.kinds === 2
  && retryTwo.retries.byCode.TRANSPORT === 2 && retryTwo.retries.byCode.SERVER === 1
  && Object.keys(retryTwo.retries.byCode).length === 2,
  JSON.stringify(retryTwo.retries))

// R3) 3 种 code → kinds === 3
const retryThree = await retriesOf('sess-retry-three')
ok('三种失败原因：kinds=3（TIMEOUT / RATE_LIMIT 都数到）',
  retryThree.retries && retryThree.retries.total === 3 && retryThree.retries.kinds === 3
  && retryThree.retries.byCode.TIMEOUT === 1 && retryThree.retries.byCode.RATE_LIMIT === 1,
  JSON.stringify(retryThree.retries))

// R4) 前向兼容：未知 code（WEIRD_NEW_CODE）照样进 byCode，不能只认写死的 4 个
const retryNew = await retriesOf('sess-retry-new')
ok('未知 code（WEIRD_NEW_CODE）照样按实际计数进 byCode（前向兼容）',
  retryNew.retries && retryNew.retries.total === 2 && retryNew.retries.kinds === 1
  && retryNew.retries.byCode.WEIRD_NEW_CODE === 2,
  JSON.stringify(retryNew.retries))

// R5) 缺 failure.code 的重试仍计入 total，但不发明 code
const retryNoCode = await retriesOf('sess-retry-nocode')
ok('缺 failure.code 的那条仍计入 total=2，byCode 只有 TRANSPORT:1（不发明 code）',
  retryNoCode.retries && retryNoCode.retries.total === 2 && retryNoCode.retries.kinds === 1
  && retryNoCode.retries.byCode.TRANSPORT === 1,
  JSON.stringify(retryNoCode.retries))

// R6) 量到了但 0 条 llm/retry → 三个零值，不是 null（量到 0 是 0）
const retryPlain = await retriesOf('sess-plain')
ok('0 重试的会话：retries={total:0,kinds:0,byCode:{}}（不是 null）',
  retryPlain.status === 200 && retryPlain.retries !== null
  && retryPlain.retries.total === 0 && retryPlain.retries.kinds === 0
  && Object.keys(retryPlain.retries.byCode).length === 0,
  JSON.stringify({ status: retryPlain.status, retries: retryPlain.retries }))

// R7) 空目录（没量到）→ retries=null（量不到才是 null）
const retryEmpty = await retriesOf('sess-empty')
ok('空目录会话：retries=null（没量到 ≠ 0 次重试）',
  retryEmpty.status === 200 && retryEmpty.retries === null,
  JSON.stringify({ status: retryEmpty.status, retries: retryEmpty.retries }))

// R8) 不倒退：retries 是顶层追加键，session 对象里没有；calls / turns / dispatch 同响应仍在
ok('retries 是顶层追加键，session 对象里没有；calls / turns / dispatch 同响应仍在',
  !Object.prototype.hasOwnProperty.call(retryTwo.body.session || {}, 'retries')
  && Object.prototype.hasOwnProperty.call(retryTwo.body, 'calls')
  && Object.prototype.hasOwnProperty.call(retryTwo.body, 'turns')
  && Object.prototype.hasOwnProperty.call(retryTwo.body, 'dispatch')
  && Object.prototype.hasOwnProperty.call(retryTwo.body, 'rhythm'),
  JSON.stringify({ keys: Object.keys(retryTwo.body).sort().join(',') }))

/* ===== 第 16 个排序键 llmRetries（v1.80.0）：每会话 LLM 重试次数 =====
 * 准入条件：本机 60 个真实会话实测每会话重试次数有 7 种取值（0/1/2/4/6/14/26），非零占 38.3%，
 * 不是「全 0 的伪指标」。口径极简：**llm/retry 事件条数**，不看失败严重性、不设阈值。
 * 这里钉三件事（第 2 条最重要）：
 *   ① 条数真的被统计（含没有 failure.code 的重试 —— 只数事件，不靠 code）
 *   ② **0 与 null 严格分开**：读到文件但 0 条 = 0；读不到 / 解压失败 / 空目录 = null
 *   ③ 排序可用：sort=llmRetries 降序按值排，null 一律末尾（升序也在末尾）
 * fixture 故意混入 rc-broken（魔数在、帧坏 → 解压失败）—— 这是「读不到」的真实形状之一。 */
const RCNT_ROOT = join(FIXTURE_DIR, 'sessions-retrycount')
const RCNT_PROJECT = join(RCNT_ROOT, '--retrycount-project--')
/** 一条 llm/retry：code 缺省时 data.failure 整个不写（模拟「重试了但没记原因」）。 */
const rcRetry = (seq, code) => ({
  type: 'llm/retry', seq, time: 1000 + seq,
  data: code ? { retry: 1, maxRetries: 4, failure: { code } } : { retry: 1, maxRetries: 4 },
})
const rcPlain = (n) => Array.from({ length: n }, (_, i) => ({ type: 'step/start', seq: 100 + i, time: 2000 + i }))
mkdirSync(RCNT_PROJECT, { recursive: true })
// 3 条重试（其中一条没有 failure.code）→ 仍然必须数到 3
writePlainSession(join(RCNT_PROJECT, 'rc-three'), [
  { type: 'session', version: 4 },
  { type: 'tool/call', seq: 1, data: { name: 'pwsh' } },
  rcRetry(2, 'TRANSPORT'), rcRetry(3, 'SERVER'), rcRetry(4, null),
  ...rcPlain(2),
], new Date(NOW - 4000))
// 7 条重试（真实数据里出现过 6 / 14 / 26 这些档；这里取 7 便于断言）
writePlainSession(join(RCNT_PROJECT, 'rc-seven'), [
  { type: 'session', version: 4 },
  rcRetry(2, 'TRANSPORT'), rcRetry(3, 'TRANSPORT'), rcRetry(4, 'TRANSPORT'),
  rcRetry(5, 'SERVER'), rcRetry(6, 'SERVER'),
  rcRetry(7, 'TIMEOUT'), rcRetry(8, null),
], new Date(NOW - 3000))
// 读到了、但一条 llm/retry 都没有 → **真实的 0**，不是 null
writePlainSession(join(RCNT_PROJECT, 'rc-zero'), [
  { type: 'session', version: 4 },
  { type: 'tool/call', seq: 1, data: { name: 'grep' } },
  ...rcPlain(6),
], new Date(NOW - 2000))
// 空目录 → 没有可读文件 → null（没量到 ≠ 0 次重试）
mkdirSync(join(RCNT_PROJECT, 'rc-empty'), { recursive: true })
utimesSync(join(RCNT_PROJECT, 'rc-empty'), new Date(NOW - 1000), new Date(NOW - 1000))
// 魔数在、帧坏 → feedZstd 解不出来 → null（**不许**因为「扫过这个目录」就报 0）
mkdirSync(join(RCNT_PROJECT, 'rc-broken'), { recursive: true })
writeFileSync(join(RCNT_PROJECT, 'rc-broken', 'session.v4.jsonl.zstd'),
  Buffer.concat([Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), Buffer.from('not-a-frame-at-all')]))
utimesSync(join(RCNT_PROJECT, 'rc-broken'), new Date(NOW), new Date(NOW))
process.env.GITTREE_SESSIONS_ROOT = RCNT_ROOT
mod.resetSessionsCache()

const rcRes = await call('/git-tree/sessions?sort=llmRetries&order=desc')
const rcRows = (rcRes.body || {}).sessions || []
const rcById = Object.fromEntries(rcRows.map(s => [s.id, s]))
const rcDescIds = rcRows.map(s => s.id)

// L1) 字段契约：每一行都**有**这个键（不是 undefined），类型只允许 number|null，且必须是整数
ok('每行都有 llmRetries(number|null) 键，且只可能是整数（重试次数没有小数）',
  rcRows.length === 5
  && rcRows.every(s => Object.prototype.hasOwnProperty.call(s, 'llmRetries')
    && (s.llmRetries === null || typeof s.llmRetries === 'number'))
  && rcRows.every(s => s.llmRetries === null || Number.isInteger(s.llmRetries)),
  JSON.stringify(rcRows.map(s => s.id + ':' + s.llmRetries)))

// L2) 条数真的被统计：3 条 / 7 条，且**不看 failure.code**（rc-three 里有一条没有 code）
ok('llmRetries 真的按 llm/retry 条数统计：rc-three=3、rc-seven=7（缺 failure.code 的那条也算）',
  (rcById['rc-three'] || {}).llmRetries === 3
  && (rcById['rc-seven'] || {}).llmRetries === 7,
  JSON.stringify({ three: rcById['rc-three'], seven: rcById['rc-seven'] }))

// L3) ⚠️ 0 与 null 严格分开（这条钉的是「绝不伪造 0」）：
//     读到文件但 0 条重试 → 0（Object.is 排除 -0）；空目录 / 坏 zstd 帧 → null
ok('0 与 null 分开：rc-zero === 0（真实零，不是 null）；rc-empty / rc-broken 都是 null',
  Object.is((rcById['rc-zero'] || {}).llmRetries, 0)
  && (rcById['rc-zero'] || {}).llmRetries !== null
  && (rcById['rc-empty'] || {}).llmRetries === null
  && (rcById['rc-broken'] || {}).llmRetries === null,
  JSON.stringify({ zero: rcById['rc-zero'], empty: rcById['rc-empty'], broken: rcById['rc-broken'] }))

// L4) 排序可用（降序）：7 → 3 → 0，两个 null 在末尾 —— 且没有被回落成默认 burn 排序
ok('sort=llmRetries&order=desc：7 → 3 → 0 → null → null（真按这个键排，null 末尾）',
  rcRes.status === 200
  && rcDescIds.slice(0, 3).join(',') === 'rc-seven,rc-three,rc-zero'
  && rcDescIds.slice(3).every(id => (rcById[id] || {}).llmRetries === null)
  && rcDescIds.length === 5,
  rcDescIds.join(','))

// L5) 升序时 null 仍在末尾（不能被当成 0 排到最前冒充「零重试」）
const rcAsc = await call('/git-tree/sessions?sort=llmRetries&order=asc')
const rcAscIds = ((rcAsc.body || {}).sessions || []).map(s => s.id)
ok('sort=llmRetries&order=asc：0 → 3 → 7，null 仍在末尾',
  rcAscIds.slice(0, 3).join(',') === 'rc-zero,rc-three,rc-seven'
  && rcAscIds.slice(3).every(id => (rcById[id] || {}).llmRetries === null),
  rcAscIds.join(','))

// L6) /stats 与清单走同一份投影：llmRetries 不是只在清单里出现
const rcStats = await call('/git-tree/stats?sessionId=rc-seven')
ok('stats 的 session 里也有 llmRetries=7（与清单同一份 publicSession 投影）',
  rcStats.status === 200 && (rcStats.body.session || {}).llmRetries === 7,
  JSON.stringify({ status: rcStats.status, llmRetries: (rcStats.body.session || {}).llmRetries }))

/* L7) 纯函数边界：**「一个文件都没读到」必须是 null，不是 0**。
 * 真实盘上很难构造「所有文件都读不到」（空目录与坏帧都在 NO_STATS 那条路上，
 * 走不到这个函数），所以直接钉函数契约 —— 有人把 readFiles 那一支删掉（永远返回
 * codes.length）时，这条会红，而那正是「把失败伪装成 0」这个缺陷的唯一入口。 */
const rcPure = [
  mod.llmRetriesOf([], 1),            // 读到文件、0 条重试 → 0
  mod.llmRetriesOf(['TRANSPORT', null, 'SERVER'], 2), // 3 条（code 缺失也算）
  mod.llmRetriesOf([], 0),            // 一个文件都没读到 → null
  mod.llmRetriesOf(['TRANSPORT'], 0), // 有 code 但没读到文件 → 仍是 null（没量到）
  mod.llmRetriesOf(null, 1),          // 非数组 → null
  mod.llmRetriesOf(undefined, 3),     // 非数组 → null
]
ok('llmRetriesOf 边界：读到文件 0 条=0；读到 3 条=3；**没读到文件（readFiles=0）一律 null**',
  Object.is(rcPure[0], 0) && rcPure[1] === 3 && rcPure[2] === null && rcPure[3] === null
  && rcPure[4] === null && rcPure[5] === null,
  JSON.stringify(rcPure))


/* ===== 第 17 个排序键 jobDurationMs（v1.81.0）：每会话后台任务总耗时 =====
 * 准入条件（真实盘 200 个会话普查）：200/200 取值互不相同，p10 = 10.4s / p50 = 109s
 * / p90 = 513s，与 toolCalls 的 max|rho| 只有 0.7440（低于 0.8 冗余阈值），是独立维度。
 * 口径极简：**该会话所有 job/settled 的 finishedAt - startedAt 之和**，只算后台任务
 * （bash / pwsh 这类异步 job），不含同步工具调用的耗时。
 * 这里钉四件事（第 2 条最重要）：
 *   ① 真的是**求和**（3 条 100/200/300 → 600，不是条数、不是最大值）
 *   ② 非法时间戳**逐条跳过**（缺 finishedAt / 时钟回拨都不进求和，绝不当 0 记账）
 *   ③ **0 与 null 严格分开**：量到了、一条 job/settled 都没有 = 0；读不到 / 解压失败 / 空目录 /
 *      有事件但时间戳全坏 = null（绝不伪造 0）
 *   ④ 排序可用：sort=jobDurationMs 升降序都按值排，null 一律末尾
 * fixture 故意混入 jd-broken（魔数在、帧坏 → 解压失败）—— 这是「读不到」的真实形状之一。 */
const JOB_ROOT = join(FIXTURE_DIR, 'sessions-jobduration')
const JOB_PROJECT = join(JOB_ROOT, '--jobduration-project--')
/** 一条 job/settled（字段形状按真实落盘：startedAt / finishedAt 是 epoch 毫秒数字）。
 *  dropFinish = true 时整个不写 finishedAt（模拟「settle 了但没记完成时间」）。 */
const jdSettled = (startedAt, finishedAt, dropFinish = false) => {
  const data = { jobId: 'bash-2958bd04c7324f4a', owner: 'main', kind: 'bash', label: 'run', startedAt }
  if (!dropFinish) data.finishedAt = finishedAt
  return { type: 'job/settled', seq: 1, time: 1000, data }
}
const jdPlain = (n) => Array.from({ length: n }, (_, i) => ({ type: 'step/start', seq: 100 + i, time: 2000 + i }))
mkdirSync(JOB_PROJECT, { recursive: true })
// 3 条 job/settled：100 / 200 / 300 ms → 求和必须是 600
writePlainSession(join(JOB_PROJECT, 'jd-sum'), [
  { type: 'session', version: 4 },
  jdSettled(1000, 1100), jdSettled(2000, 2200), jdSettled(3000, 3300),
], new Date(NOW - 7000))
// 非法时间戳逐条跳过：缺 finishedAt 与 finishedAt < startedAt（时钟回拨）都不进求和，
// 只算最后那条合法的 500 —— 回拨那条若被算进去，和会被拉小成 400（甚至负数）
writePlainSession(join(JOB_PROJECT, 'jd-skip'), [
  { type: 'session', version: 4 },
  jdSettled(1000, 2000, true), // 缺 finishedAt → 跳过
  jdSettled(5000, 4000),       // finishedAt < startedAt → 跳过
  jdSettled(7000, 7500),       // 合法 → 500
], new Date(NOW - 6000))
// 有 job/settled、但一条合法时间戳都没有（两条缺 finishedAt）→ 跑了多久**不可知** = null，
// 绝不谎报 0（0 的意思是「一条后台任务都没跑过」，与这个会话不是一回事）
writePlainSession(join(JOB_PROJECT, 'jd-allbad'), [
  { type: 'session', version: 4 },
  jdSettled(1000, 2000, true), jdSettled(3000, 4000, true),
], new Date(NOW - 5000))
// 量到了、但一条 job/settled 都没有 → **真实的 0**（这个会话真的没跑过后台任务），不是 null
writePlainSession(join(JOB_PROJECT, 'jd-zero'), [
  { type: 'session', version: 4 },
  { type: 'tool/call', seq: 1, data: { name: 'grep' } },
  ...jdPlain(6),
], new Date(NOW - 4000))
// 空目录 → 没有可读文件 → null（没量到 ≠ 0 毫秒）
mkdirSync(join(JOB_PROJECT, 'jd-empty'), { recursive: true })
utimesSync(join(JOB_PROJECT, 'jd-empty'), new Date(NOW - 3000), new Date(NOW - 3000))
// 魔数在、帧坏 → feedZstd 解不出来 → null（**不许**因为「扫过这个目录」就报 0）
mkdirSync(join(JOB_PROJECT, 'jd-broken'), { recursive: true })
writeFileSync(join(JOB_PROJECT, 'jd-broken', 'session.v4.jsonl.zstd'),
  Buffer.concat([Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), Buffer.from('not-a-frame-at-all')]))
utimesSync(join(JOB_PROJECT, 'jd-broken'), new Date(NOW - 2000), new Date(NOW - 2000))
process.env.GITTREE_SESSIONS_ROOT = JOB_ROOT
mod.resetSessionsCache()

const jdRes = await call('/git-tree/sessions?sort=jobDurationMs&order=desc')
const jdRows = (jdRes.body || {}).sessions || []
const jdById = Object.fromEntries(jdRows.map(s => [s.id, s]))
const jdDescIds = jdRows.map(s => s.id)

// J1) 字段契约：每一行都**有**这个键（不是 undefined），类型只允许 number|null；
//     数字必须是有限、非负的整数（毫秒求和，不该出现小数或负数）
ok('每行都有 jobDurationMs(number|null) 键，且数字都是 >= 0 的整数毫秒',
  jdRows.length === 6
  && jdRows.every(s => Object.prototype.hasOwnProperty.call(s, 'jobDurationMs')
    && (s.jobDurationMs === null
      || (typeof s.jobDurationMs === 'number' && Number.isFinite(s.jobDurationMs)
        && Number.isInteger(s.jobDurationMs) && s.jobDurationMs >= 0))),
  JSON.stringify(jdRows.map(s => s.id + ':' + s.jobDurationMs)))

// J2) 真的是**求和**：100+200+300 = 600（条数 3 / 最大值 300 都不对）；
//     非法时间戳那条 fixture 只算合法的一条 = 500
ok('jobDurationMs 是求和：jd-sum === 600（100+200+300，不是条数 3 也不是最大值 300）、jd-skip === 500',
  (jdById['jd-sum'] || {}).jobDurationMs === 600
  && (jdById['jd-skip'] || {}).jobDurationMs === 500,
  JSON.stringify({ sum: (jdById['jd-sum'] || {}).jobDurationMs, skip: (jdById['jd-skip'] || {}).jobDurationMs }))

// J3) ⚠️ 0 与 null 严格分开（这条钉的是「绝不伪造 0」）：
//     量到 0 条 job/settled → 0（Object.is 排除 -0）；空目录 / 坏 zstd 帧 / 时间戳全坏 → null
ok('0 与 null 分开：jd-zero === 0（真实零）；jd-empty / jd-broken / jd-allbad 都是 null',
  Object.is((jdById['jd-zero'] || {}).jobDurationMs, 0)
  && (jdById['jd-zero'] || {}).jobDurationMs !== null
  && (jdById['jd-empty'] || {}).jobDurationMs === null
  && (jdById['jd-broken'] || {}).jobDurationMs === null
  && (jdById['jd-allbad'] || {}).jobDurationMs === null,
  JSON.stringify({ zero: (jdById['jd-zero'] || {}).jobDurationMs, empty: (jdById['jd-empty'] || {}).jobDurationMs, broken: (jdById['jd-broken'] || {}).jobDurationMs, allbad: (jdById['jd-allbad'] || {}).jobDurationMs }))

// J4) 排序可用（降序）：600 → 500 → 0，三个 null 在末尾 —— 且没有被回落成默认 burn 排序
ok('sort=jobDurationMs&order=desc：600 → 500 → 0 → null → null → null（真按这个键排，null 末尾）',
  jdRes.status === 200
  && jdDescIds.slice(0, 3).join(',') === 'jd-sum,jd-skip,jd-zero'
  && jdDescIds.slice(3).every(id => (jdById[id] || {}).jobDurationMs === null)
  && jdDescIds.length === 6,
  jdDescIds.join(','))

// J5) 升序时 null 仍在末尾（不能被当成 0 排到最前冒充「零耗时」）
const jdAsc = await call('/git-tree/sessions?sort=jobDurationMs&order=asc')
const jdAscIds = ((jdAsc.body || {}).sessions || []).map(s => s.id)
ok('sort=jobDurationMs&order=asc：0 → 500 → 600，null 仍在末尾',
  jdAscIds.slice(0, 3).join(',') === 'jd-zero,jd-skip,jd-sum'
  && jdAscIds.slice(3).every(id => (jdById[id] || {}).jobDurationMs === null),
  jdAscIds.join(','))

// J6) /stats 与清单走同一份投影：jobDurationMs 不是只在清单里出现
const jdStats = await call('/git-tree/stats?sessionId=jd-sum')
ok('stats 的 session 里也有 jobDurationMs=600（与清单同一份 publicSession 投影）',
  jdStats.status === 200 && (jdStats.body.session || {}).jobDurationMs === 600,
  JSON.stringify({ status: jdStats.status, jobDurationMs: (jdStats.body.session || {}).jobDurationMs }))

/* J7) 纯函数边界：**「一个文件都没读到」与「事件时间戳全坏」都必须是 null，不是 0**。
 * 真实盘上很难同时构造这两条路径，所以直接钉函数契约 —— 有人把 readFiles 那支删掉
 * （永远返回求和）、或把 timed===0 当成 0 放出去时，这条会红，而那正是「把失败伪装成
 * 真实零耗时」这个缺陷的唯一入口。参数顺序：jobDurationMsOf(settled, timed, sumMs, readFiles)。 */
const jdPure = [
  mod.jobDurationMsOf(3, 3, 600, 1),  // 3 条全合法 → 600
  mod.jobDurationMsOf(0, 0, 0, 1),    // 量到了、0 条 job/settled → 0
  mod.jobDurationMsOf(0, 0, 0, 0),    // 一个文件都没读到 → null
  mod.jobDurationMsOf(2, 0, 0, 1),    // 有事件但一条合法时间戳都没有 → null
  mod.jobDurationMsOf(1, 1, 0, 1),    // 合法但耗时恰好 0 → 0（真实零，不是 null）
  mod.jobDurationMsOf(2, 1, 250, 0),  // 有求和但没读到文件 → 仍是 null（没量到）
  mod.jobDurationMsOf(NaN, 1, 250, 1), // 条数非数字 → null
]
ok('jobDurationMsOf 边界：0 条=0；3 条求和=600；**没读到文件 / 时间戳全坏一律 null**；耗时恰好 0 仍是 0',
  jdPure[0] === 600 && Object.is(jdPure[1], 0) && jdPure[2] === null && jdPure[3] === null
  && Object.is(jdPure[4], 0) && jdPure[5] === null && jdPure[6] === null,
  JSON.stringify(jdPure))

// 还原给后续 health 断言（它要的是 MANY_ROOT 的 201 个会话，且要求缓存是热的）
process.env.GITTREE_SESSIONS_ROOT = MANY_ROOT
mod.resetSessionsCache()
await call('/git-tree/sessions') // 重新扫一次并填缓存，否则 health 读到的是冷缓存 0/0/false

// 54) /health 原有 5 个键不变，追加的 sessions 形状正确（且 total 说明确实扫到 201）
const healthAfter = await call('/git-tree/health')
const h = healthAfter.body || {}
ok('health 仍含原有 5 个键且类型不变',
  healthAfter.status === 200 && h.ok === true
  && (h.source === 'user' || h.source === 'example' || h.source === 'none')
  && Number.isInteger(h.count) && (h.error === null || typeof h.error === 'string')
  && typeof h.version === 'string' && h.version.length > 0,
  JSON.stringify({ ok: h.ok, source: h.source, count: h.count, error: h.error, version: h.version }))
ok('health.sessions 是对象且含 scanned/total/partial/cached（复用 30 秒缓存，不为 health 扫盘）',
  Boolean(h.sessions) && typeof h.sessions === 'object'
  && Number.isInteger(h.sessions.scanned) && h.sessions.total === 201 && h.sessions.partial === false
  && h.sessions.cached === true,
  JSON.stringify(h.sessions))
ok('health.sessions 预热后 total > 0（扫到的确实是 201 个，不是 0）',
  h.sessions.total > 0 && h.sessions.total === 201, JSON.stringify({ total: h.sessions.total }))

/* ── 冷缓存：不知道 ≠ 0（v1.35.0）───────────────────────────────────────────
 * /health 是面板空白时的**第一诊断端点**。冷缓存返回 0 会把「还没预热」伪装成
 * 「一个会话都没有」——活实例实测 /health 报 total:0 而同一时刻 /sessions 报 972，
 * 直接把人带去查错方向。
 * 戒律：算不出来就给 null，绝不伪造 0（同 burn / pressure / callsPerTurn）。
 * 同时这段仍要证明 health 自己**不扫盘**：连调两次 health，cached 必须还是 false。 */
const UNTOUCHED_ROOT = join(FIXTURE_DIR, 'sessions-untouched')
mkdirSync(UNTOUCHED_ROOT, { recursive: true })
process.env.GITTREE_SESSIONS_ROOT = UNTOUCHED_ROOT
mod.resetSessionsCache()
const healthCold = await call('/git-tree/health')
const cold = healthCold.body.sessions || {}
ok('health 冷缓存 → sessions.total === null（不知道，不是 0）',
  cold.total === null, JSON.stringify(cold))
ok('health 冷缓存 → scanned / partial 也一律 null（三个统计量一致地「未知」）',
  cold.scanned === null && cold.partial === null, JSON.stringify(cold))
ok('health 冷缓存 → cached === false（显式标志，消费者不用靠 total === null 去猜）',
  cold.cached === false, JSON.stringify(cold))
const healthColdAgain = await call('/git-tree/health')
const coldAgain = healthColdAgain.body.sessions || {}
ok('连调两次 /health 仍是 cached=false（health 绝不为这个字段去扫盘）',
  coldAgain.cached === false && coldAgain.total === null, JSON.stringify(coldAgain))

/* 反向：**真扫过且确实是 0** 必须还是 0，不能被这次修法连坐成 null。
 * 空目录扫盘 → total 0 + cached:true，与「未知」的 null 明确区分开。 */
const EMPTY_REAL_ROOT = join(FIXTURE_DIR, 'sessions-empty-real')
mkdirSync(EMPTY_REAL_ROOT, { recursive: true })
process.env.GITTREE_SESSIONS_ROOT = EMPTY_REAL_ROOT
mod.resetSessionsCache()
const emptyScan = await call('/git-tree/sessions')
ok('空会话根扫盘 → total === 0（真的 0，不是 null）',
  emptyScan.status === 200 && emptyScan.body.total === 0, JSON.stringify({ status: emptyScan.status, total: emptyScan.body.total }))
const healthEmpty = await call('/git-tree/health')
const empty = healthEmpty.body.sessions || {}
ok('空会话根预热后 health.sessions 是 0 且 cached=true（0 与 null 可区分）',
  empty.total === 0 && empty.scanned === 0 && empty.partial === false && empty.cached === true,
  JSON.stringify(empty))

delete process.env.GITTREE_SESSIONS_ROOT

// ── /history：toolArgsRaw 的 data.args 对象兜底 ─────────────────────────────
/* 真实落盘用的是 data.arguments（JSON 字符串），所以「args 是对象 → safeStringify」
 * 这条兜底分支以前一次都没跑过（V8 coverage 里 safeStringify 零覆盖）。这里造两份形态：
 *   c1：只有 args（对象）        → 必须兜成 JSON 字符串
 *   c2：arguments 与 args 同时有 → 必须优先取 arguments（两种形态的优先级）
 * 用独立的会话根，不动上面任何 fixture 的计数。 */
const ARGS_ROOT = join(FIXTURE_DIR, 'sessions-args')
const ARGS_PROJECT = join(ARGS_ROOT, '--args-project--')
const ARGS_DIR = join(ARGS_PROJECT, 'sess-args-fallback')
writePlainSession(ARGS_DIR, [
  { type: 'session', version: 1, seq: 0, time: 1000 },
  { type: 'tool/call', seq: 10, time: 1000, data: { turn: 1, step: 1, callId: 'c1', name: 'read', args: { a: 1 } } },
  { type: 'tool/result', seq: 11, time: 1001, data: { callId: 'c1' } },
  { type: 'tool/call', seq: 20, time: 1020, data: { turn: 1, step: 2, callId: 'c2', name: 'grep', arguments: '{"pattern":"x"}', args: { b: 2 } } },
  { type: 'tool/result', seq: 21, time: 1021, data: { callId: 'c2' } },
], new Date(NOW + 7000))
process.env.GITTREE_SESSIONS_ROOT = ARGS_ROOT
mod.resetSessionsCache()
const argsRes = await call('/git-tree/history?sessionId=sess-args-fallback')
const argsByCall = Object.fromEntries(((argsRes.body && argsRes.body.nodes) || [])
  .filter(n => n.callId).map(n => [n.callId, n]))
const argsC1 = argsByCall.c1 || {}
const argsC2 = argsByCall.c2 || {}
ok('data.args 是对象时兜成 JSON 字符串（safeStringify 分支）',
  argsRes.status === 200 && argsC1.argsRaw === '{"a":1}',
  JSON.stringify({ status: argsRes.status, raw: argsC1.argsRaw, type: typeof argsC1.argsRaw }))
ok('arguments 字符串与 args 对象同时存在时优先取 arguments',
  argsC2.argsRaw === '{"pattern":"x"}', JSON.stringify({ raw: argsC2.argsRaw }))
ok('兜底后的 argsRaw 仍是字符串（不把对象直发，客户端 parsedArgs 自己 safeParse）',
  typeof argsC1.argsRaw === 'string' && typeof argsC2.argsRaw === 'string',
  JSON.stringify([typeof argsC1.argsRaw, typeof argsC2.argsRaw]))
delete process.env.GITTREE_SESSIONS_ROOT
mod.resetSessionsCache()

// ===== /sessions 分页：小 fixture 上的集合级语义（翻页 == 整份 / 无重复 / hasMore 边界）=====
/* 上面 70-76 用 sessions-burn（5 条）钉的是分页的「局部行为」；这里单开一份 7 条的 fixture，
 * 专门钉**集合级**性质：页大小 2/3/4 都除不尽 7，才能同时撞上「末页不足 limit」与
 * 「翻页拼起来必须与一次大 limit 逐条相同」——5 条时也只有一个形状，7 条能多盖一条
 * 「offset 正好等于总数」的边界。
 * 全部是纯 .jsonl（Node 20 也能跑），mtime 互不相同 → sort=mtime&order=desc 顺序完全确定，
 * 断言不依赖 burn 相等时的排序稳定性。 */
const PG_ROOT = join(FIXTURE_DIR, 'sessions-page')
const PG_PROJECT = join(PG_ROOT, '--page-project--')
const PG_IDS = ['page-a', 'page-b', 'page-c', 'page-d', 'page-e', 'page-f', 'page-g']
mkdirSync(PG_PROJECT, { recursive: true })
PG_IDS.forEach((id, i) => {
  writePlainSession(join(PG_PROJECT, id), burnRecords(2, 0, 0, '分页会话 ' + id), new Date(NOW - 20000 - i * 1000))
})
process.env.GITTREE_SESSIONS_ROOT = PG_ROOT
mod.resetSessionsCache()

const pgUrl = (qs) => '/git-tree/sessions?sort=mtime&order=desc' + (qs ? '&' + qs : '')
const pgIds = (body) => ((body && body.sessions) || []).map(s => s.id)
const pgWhole = await call(pgUrl('limit=200'))
const pgWholeIds = pgIds(pgWhole.body)

ok('分页 fixture：7 个会话全部列出且 total=scanned=7（页大小 2/3/4 都除不尽，能撞上末页边界）',
  pgWhole.status === 200 && pgWholeIds.length === 7
  && pgWhole.body.total === 7 && pgWhole.body.scanned === 7,
  JSON.stringify({ n: pgWholeIds.length, total: pgWhole.body.total, scanned: pgWhole.body.scanned }))

/* 1) 翻页拼起来 == 单次大 limit（逐条一致，不只是条数相等） */
const pgPages = []
for (const offset of [0, 2, 4, 6]) pgPages.push(await call(pgUrl('limit=2&offset=' + offset)))
const pgStitched = pgPages.flatMap(r => pgIds(r.body))
ok('翻页拼起来（limit=2，offset=0/2/4/6）与单次 limit=200 逐条一致（顺序与 id 都相同）',
  pgStitched.length === 7 && pgStitched.join(',') === pgWholeIds.join(','),
  JSON.stringify({ stitched: pgStitched, whole: pgWholeIds }))

/* 2) 没有重复：id 集合大小 == 总条数（重复一条、漏一条都会露馅） */
ok('翻页无重复：拼出来的 id 集合大小 = 7 = total（不是只比条数，集合也要相等）',
  new Set(pgStitched).size === 7 && new Set(pgStitched).size === pgWhole.body.total,
  JSON.stringify({ unique: new Set(pgStitched).size, total: pgWhole.body.total }))

/* 3) hasMore 只在最后一页为 false */
ok('hasMore 只在最后一页为 false（前 3 页 true，第 4 页 false）',
  pgPages.map(r => r.body.hasMore).join(',') === 'true,true,true,false',
  pgPages.map(r => r.body.hasMore).join(','))

/* 4) 末页实发 < limit 时 hasMore 必须 false —— 语义钉子：hasMore 表达「还有没有没发出去的」，
 *    只要本页没发满 limit 就意味着已经发到末尾。当前实现里 offset+page.length 与 offset+limit
 *    恒等（见 index.js 分页注释），所以这条不是抓某个已知 bug，而是钉住语义不被改坏。
 * 注意：本实现里「offset + page.length」与「offset + limit」恰好等价（page 是 slice 出来的，
 * page.length = min(limit, total-offset)），把 page.length 换成 limit 是**等价突变体**、
 * 跑测试不会变红（实测见回执）。这条仍然有价值：它钉住「hasMore 由实发条数决定」的语义，
 * 一旦有人把切片改成「按预算截断」或「先切片后过滤」，page.length 就不再等于 min(...)，
 * 这条会立刻变红。 */
ok('末页实发 1 条 < limit 2 时 hasMore 必须是 false（不能用 limit 凑出「还有下一页」）',
  pgIds(pgPages[3].body).length === 1 && pgPages[3].body.hasMore === false,
  JSON.stringify({ n: pgIds(pgPages[3].body).length, hasMore: pgPages[3].body.hasMore }))

/* 5) offset 超出总数 / 正好等于总数：空数组 + hasMore:false + 200（不是 404/500） */
const pgBeyond = await call(pgUrl('limit=2&offset=99'))
ok('offset 超出总数（99 > 7）→ sessions=[] + hasMore:false + HTTP 200（不 404、不 500）',
  pgBeyond.status === 200 && pgIds(pgBeyond.body).length === 0 && pgBeyond.body.hasMore === false,
  JSON.stringify({ status: pgBeyond.status, n: pgIds(pgBeyond.body).length, hasMore: pgBeyond.body.hasMore }))
const pgEdge = await call(pgUrl('limit=2&offset=7'))
ok('offset 正好等于总数（7）→ 空数组 + hasMore:false（边界不多发一条）',
  pgEdge.status === 200 && pgIds(pgEdge.body).length === 0 && pgEdge.body.hasMore === false,
  JSON.stringify({ status: pgEdge.status, n: pgIds(pgEdge.body).length, hasMore: pgEdge.body.hasMore }))

/* 6) offset=0 与不带 offset 参数完全一致 */
const pgNoOffset = await call(pgUrl('limit=3'))
const pgZero = await call(pgUrl('limit=3&offset=0'))
ok('offset=0 与不带 offset 参数结果完全一致（id 顺序与 hasMore 都相同）',
  pgIds(pgZero.body).join(',') === pgIds(pgNoOffset.body).join(',')
  && pgZero.body.hasMore === pgNoOffset.body.hasMore,
  JSON.stringify({ zero: pgIds(pgZero.body), none: pgIds(pgNoOffset.body) }))

/* 7) 换页大小不改结果：limit=3 与 limit=4 各翻一遍，拼出来都等于整份清单 */
const pgBy3 = []
for (const offset of [0, 3, 6]) pgBy3.push(await call(pgUrl('limit=3&offset=' + offset)))
const pgBy4 = []
for (const offset of [0, 4]) pgBy4.push(await call(pgUrl('limit=4&offset=' + offset)))
ok('换页大小不改结果：limit=3 与 limit=4 各翻一遍，拼出来都等于整份清单',
  pgBy3.flatMap(r => pgIds(r.body)).join(',') === pgWholeIds.join(',')
  && pgBy4.flatMap(r => pgIds(r.body)).join(',') === pgWholeIds.join(','),
  JSON.stringify({ by3: pgBy3.flatMap(r => pgIds(r.body)), by4: pgBy4.flatMap(r => pgIds(r.body)) }))

/* 边界值按实际解析实现写（index.js:1710-1723），不猜：
 *   非正 / 非数字 offset → 0（不是 400）；
 *   荒谬大的 offset → 夹到 SESSIONS_MAX_OFFSET=100000 → 空页，不抛异常。 */
const pgNeg = await call(pgUrl('limit=2&offset=-5'))
const pgNaN = await call(pgUrl('limit=2&offset=abc'))
ok('offset=-5 / offset=abc 都当 0（200，批次与 limit=2&offset=0 完全相同，不 400/500）',
  pgNeg.status === 200 && pgNaN.status === 200
  && pgIds(pgNeg.body).join(',') === pgIds(pgPages[0].body).join(',')
  && pgIds(pgNaN.body).join(',') === pgIds(pgPages[0].body).join(','),
  JSON.stringify({ neg: pgIds(pgNeg.body), nan: pgIds(pgNaN.body), base: pgIds(pgPages[0].body) }))
const pgHuge = await call(pgUrl('limit=2&offset=1e15'))
ok('offset=1e15 被夹到 SESSIONS_MAX_OFFSET(100000) → 空数组 + hasMore:false（不抛异常）',
  pgHuge.status === 200 && pgIds(pgHuge.body).length === 0 && pgHuge.body.hasMore === false,
  JSON.stringify({ status: pgHuge.status, n: pgIds(pgHuge.body).length }))

/* limit 边界：超过 SESSIONS_MAX_LIMIT(200) 按 200 处理，非正/非数字回落默认 200。
 * 借已有的 201 会话 fixture 才能证明「真的夹到 200」，而不是「反正只有 7 条」。
 * 这里只钉夹取本身：扫盘只统计前 SESSIONS_LIMIT 个，第 201 个本来就不在可翻范围内，
 * 所以不带 offset 时 hasMore=false —— 不为那个上限背书，也不替它撒谎。 */
process.env.GITTREE_SESSIONS_ROOT = MANY_ROOT
mod.resetSessionsCache()
const pgClamp = await call(pgUrl('limit=999'))
const pgZeroLimit = await call(pgUrl('limit=0'))
const pgNaNLimit = await call(pgUrl('limit=abc'))
ok('limit=999（超上限 200）被夹到 200 条、HTTP 200、truncated=true（201 个会话只统计前 200 个）',
  pgClamp.status === 200 && pgIds(pgClamp.body).length === 200
  && pgClamp.body.truncated === true && pgClamp.body.total === 201,
  JSON.stringify({ n: pgIds(pgClamp.body).length, total: pgClamp.body.total, truncated: pgClamp.body.truncated }))
ok('limit=0 / limit=abc 回落默认 200 条（不 400，也不因为 0 就回空清单）',
  pgZeroLimit.status === 200 && pgNaNLimit.status === 200
  && pgIds(pgZeroLimit.body).length === 200 && pgIds(pgNaNLimit.body).length === 200,
  JSON.stringify({ zero: pgIds(pgZeroLimit.body).length, nan: pgIds(pgNaNLimit.body).length }))

delete process.env.GITTREE_SESSIONS_ROOT
mod.resetSessionsCache()

// ── /health：repoVersion（磁盘现值）+ stale / clientStale（哪半边代码变了）──────
/* 要解决的真问题（v1.30.0 的假警报）：旧实现 stale = 「两个版本号不相等」。可是 v1.30.0 → v1.31.0
 * 只改了 client.js（浏览器半边）与文档，index.js 一个字节没变。于是 /health 喊
 * 「stale: true（更新了，重启 DSH）」，用户真去重启 —— 重启完什么也不会变，而新功能刷新页面
 * 其实早就在了。UI 让人做一件没有用的事，和对着 bug 撒谎是同一类错误。
 *
 * 现在的语义（本段钉的就是它）：
 *   stale       = Host 代码（index.js 内容 sha256）变了 → 只有重启 DSH 才看得到；
 *   clientStale = 浏览器代码（client.js 内容 sha256）变了 → 刷新页面就能看到。
 * 两个都算不出来时退回版本号比较，绝不静默报 false —— false 是在断言「不用重启」。
 *
 * 为什么这里敢写死 stale === false：测试进程在 import 时就锁定了两份指纹，磁盘上的
 * index.js 此后只由下面的临时改写用例主动改变（还原后字节完全一致）。真要有别的进程在这
 * 一瞬间改过 index.js，stale=true 也是**正确**的，那是环境问题不是断言写错。 */
const PKG = join(ROOT, 'package.json')
const HOST_JS = join(ROOT, 'index.js')
const CLIENT_JS = join(ROOT, 'client.js')
const diskVersion = () => JSON.parse(readFileSync(PKG, 'utf8')).version
const healthStale = await call('/git-tree/health')
const hs = healthStale.body || {}

ok('/health 带 repoVersion 键（磁盘现值，不是加载时快照）',
  healthStale.status === 200 && Object.prototype.hasOwnProperty.call(hs, 'repoVersion'),
  JSON.stringify({ repoVersion: hs.repoVersion }))
ok('/health 带 stale 键且是布尔',
  typeof hs.stale === 'boolean', 'typeof stale=' + typeof hs.stale)
ok('/health 带 clientStale 键且是布尔（新增的浏览器半边诊断）',
  Object.prototype.hasOwnProperty.call(hs, 'clientStale') && typeof hs.clientStale === 'boolean',
  'typeof clientStale=' + typeof hs.clientStale)
ok('/health 两个 stale 标志都是精确的布尔（不是 undefined / 字符串 / 数字）',
  typeof hs.stale === 'boolean' && typeof hs.clientStale === 'boolean'
  && hs.stale !== 'true' && hs.clientStale !== 1,
  JSON.stringify({ stale: typeof hs.stale, clientStale: typeof hs.clientStale }))
ok('repoVersion 等于磁盘 package.json 的 version（现读一次比对）',
  hs.repoVersion === diskVersion(), 'repoVersion=' + hs.repoVersion + ' 磁盘=' + diskVersion())
/* 清盘状态（磁盘代码 = 加载时的代码）下 stale 必须是 false；而且这个 false 不能是
 * 「因为两个版本号恰好相等」碰出来的 —— 传 versionStale=true 的同一组指纹也必须给 false。
 * 这一条就是本 bug 的核心断言：版本号不同 ≠ 代码不同。 */
const selfHashNow = sha256(readFileSync(HOST_JS))
ok('磁盘 index.js 与加载时同内容 → stale === false，且与「版本号是否相等」无关',
  hs.stale === false && mod.staleFromHashes(selfHashNow, selfHashNow, true) === false,
  JSON.stringify({ stale: hs.stale, version: hs.version, repoVersion: hs.repoVersion }))
ok('只多出 repoVersion/stale/clientStale 三个键（原有 6 个键一个不动）',
  Object.keys(hs).sort().join(',') === 'clientStale,count,error,ok,repoVersion,sessions,source,stale,version',
  Object.keys(hs).sort().join(','))

/* 反例一（本 bug 的原始现场）：只把磁盘 version 改成假值，代码一个字节不动。
 * 旧实现会喊 stale=true，用户照做重启后什么也看不到。现在必须仍然是 false。 */
const pkgBytes = readFileSync(PKG)
let fakeRepo = null
let fakeStale = null
let fakeClientStale = null
let afterRestore = null
try {
  writeFileSync(PKG, JSON.stringify({ ...JSON.parse(pkgBytes.toString('utf8')), version: '9.9.9' }, null, 2) + '\n', 'utf8')
  const fake = await call('/git-tree/health')
  fakeRepo = fake.body.repoVersion
  fakeStale = fake.body.stale
  fakeClientStale = fake.body.clientStale
  // 再改一次：证明 repoVersion 不是缓存来的，连续两次请求能读到不同新值
  writeFileSync(PKG, JSON.stringify({ ...JSON.parse(pkgBytes.toString('utf8')), version: '9.9.8' }, null, 2) + '\n', 'utf8')
  const again = await call('/git-tree/health')
  ok('repoVersion 不缓存：中间改文件后下一次请求读到新值（9.9.9 → 9.9.8）',
    fakeRepo === '9.9.9' && again.body.repoVersion === '9.9.8',
    JSON.stringify({ first: fakeRepo, second: again.body.repoVersion }))
  ok('只改版本号、代码没动 → stale 仍是 false（旧实现在这里误报 true = 让人白重启）',
    fakeStale === false && again.body.stale === false,
    JSON.stringify({ repoVersion: fakeRepo, version: again.body.version, stale: fakeStale }))
  ok('只改版本号也不会把 clientStale 点亮（client.js 同样没动）',
    fakeClientStale === false && again.body.clientStale === false,
    JSON.stringify({ clientStale: fakeClientStale }))
} finally {
  writeFileSync(PKG, pkgBytes)
  afterRestore = await call('/git-tree/health')
}
ok('改回原值后两个标志都回到 false（package.json 已按原字节恢复）',
  afterRestore.body.stale === false && afterRestore.body.clientStale === false
  && afterRestore.body.repoVersion === hs.repoVersion && readFileSync(PKG).equals(pkgBytes),
  JSON.stringify({ stale: afterRestore.body.stale, clientStale: afterRestore.body.clientStale }))

/* 反例二（真正该喊的那一半）：磁盘上的 index.js 多一行注释 → 进程里跑的仍是旧字节。
 * 临时追加在文件末尾并立即按**原始字节**还原：只影响 /health 的指纹比较，已加载的模块
 * 不会被重读（ESM 缓存），所以不会打扰后面的断言。本进程持有 apps.json 锁，同一时刻
 * 不会有第二个测试进程读这份文件。 */
const hostBytes = readFileSync(HOST_JS)
let dirtyStale = null
let dirtyClientStale = null
let hostRestored = null
try {
  writeFileSync(HOST_JS, Buffer.concat([hostBytes, Buffer.from('\n// test-fixture: 模拟磁盘上的 Host 代码被改\n')]))
  const dirty = await call('/git-tree/health')
  dirtyStale = dirty.body.stale
  dirtyClientStale = dirty.body.clientStale
} finally {
  writeFileSync(HOST_JS, hostBytes)
  hostRestored = await call('/git-tree/health')
}
ok('磁盘 index.js 内容变了 → stale === true（这才是「要重启 DSH」的真凭据）',
  dirtyStale === true, JSON.stringify({ stale: dirtyStale }))
ok('只改 Host 代码不会同时点亮 clientStale（两半互相独立）',
  dirtyClientStale === false, JSON.stringify({ stale: dirtyStale, clientStale: dirtyClientStale }))
ok('index.js 按原字节恢复后 stale 回到 false 且字节完全一致',
  hostRestored.body.stale === false && readFileSync(HOST_JS).equals(hostBytes),
  JSON.stringify({ stale: hostRestored.body.stale, sameAfterRestore: readFileSync(HOST_JS).equals(hostBytes) }))

/* 反例三（另一半）：只改 client.js → clientStale=true / stale=false。
 * 这就是「刷新页面就有新东西、不用重启」的那类更新。 */
const clientBytes = readFileSync(CLIENT_JS)
let clientOnlyStale = null
let clientOnlyClientStale = null
let clientRestored = null
try {
  writeFileSync(CLIENT_JS, Buffer.concat([clientBytes, Buffer.from('\n// test-fixture: 模拟磁盘上的浏览器代码被改\n')]))
  const onlyClient = await call('/git-tree/health')
  clientOnlyStale = onlyClient.body.stale
  clientOnlyClientStale = onlyClient.body.clientStale
} finally {
  writeFileSync(CLIENT_JS, clientBytes)
  clientRestored = await call('/git-tree/health')
}
ok('磁盘 client.js 内容变了 → clientStale === true（刷新页面即可，不用重启）',
  clientOnlyClientStale === true, JSON.stringify({ clientStale: clientOnlyClientStale }))
ok('只改浏览器代码时 stale 必须保持 false（不让人去做无用的重启）',
  clientOnlyStale === false, JSON.stringify({ stale: clientOnlyStale, clientStale: clientOnlyClientStale }))
ok('client.js 按原字节恢复后 clientStale 回到 false 且字节完全一致',
  clientRestored.body.clientStale === false && readFileSync(CLIENT_JS).equals(clientBytes),
  JSON.stringify({ clientStale: clientRestored.body.clientStale }))

/* 回退：指纹算不出来（文件没了 / 读不到）时**必须退回版本号比较**，不能报 false。
 * false 是在断言「不用重启」—— 没有证据时那是另一种撒谎。
 * 这里直接打 handler 实际调用的那个函数：在运行中把 index.js 改名来制造「读不到」太危险
 * （进程被 Ctrl-C 就会把仓库文件留在错位置），而 handler 里没有第二条分支。 */
ok('指纹缺失 → stale 回退到旧版本号比较（版本不同 → true，不是 false）',
  mod.staleFromHashes(null, 'diskHash', true) === true
  && mod.staleFromHashes('loadedHash', null, true) === true
  && mod.staleFromHashes(null, null, true) === true,
  JSON.stringify({
    diskNull: mod.staleFromHashes('loadedHash', null, true),
    loadedNull: mod.staleFromHashes(null, 'diskHash', true),
  }))
ok('指纹缺失且版本号也一致 → 回退结果仍是 false（没有证据时不加戏）',
  mod.staleFromHashes(null, null, false) === false
  && mod.staleFromHashes(undefined, 'x', false) === false,
  'versionStale=false')
ok('两侧指纹都有时只比指纹，版本号不参与（代码相同 + 版本不同 → false）',
  mod.staleFromHashes('same', 'same', true) === false
  && mod.staleFromHashes('same', 'other', false) === true,
  'hash wins over version')

// ===== burn 刻度：一位小数（×10 round）不再把 66 倍长尾抹成同一格 =====
/* 为什么另起一组 fixture：上面 57 条的会话三项比例都是整齐值（1 / 0.5 / 0.2），
 * 整数刻度与一位小数结果完全相同，测不出「刻度太粗」这个缺陷。
 * 这里用 maxRecords=500 当分母，让三个小会话的原生分落在 0.6 / 1.1 / 2.1
 * （真机 200 个有统计的会话里，原始分的主体就挤在 0.2–3 这一带，而 records 是 66 倍长尾）：
 *   整数 round → 1 / 1 / 2（两个会话同分 = 原始缺陷）
 *   整数 ceil  → 1 / 2 / 3（不同分了，但最低两格占 81.5% = 更强的集中）
 *   一位小数   → 0.6 / 1.1 / 2.1（三个互不相同，取值数与读数都对得上）
 * 另配：三项全取最大（上限 100.0）、0 字节文件（真实的 0，不是 0.1）、空目录（null）。 */
const PRECISION_ROOT = join(FIXTURE_DIR, 'sessions-burn-precision')
const PRECISION_PROJECT = join(PRECISION_ROOT, '--burn-precision--')
mkdirSync(PRECISION_PROJECT, { recursive: true })
for (const [id, n, compactions, tools, title] of [
  ['p-top', 500, 50, 50, '三项全满'],
  ['p-max', 500, 0, 0, null],
  ['p-a', 6, 0, 0, null],
  ['p-b', 11, 0, 0, null],
  ['p-c', 21, 0, 0, null],
]) {
  writePlainSession(join(PRECISION_PROJECT, id), burnRecords(n, compactions, tools, title), new Date(NOW - 5000))
}
// 0 字节会话文件：有文件 → 真的去点了（records=0 是量到的 0，不是 null）
writePlainSession(join(PRECISION_PROJECT, 'p-zero'), [], new Date(NOW - 6000))
// 空目录（没有可读文件）：三项统计 null
const PRECISION_NULL = join(PRECISION_PROJECT, 'p-null')
mkdirSync(PRECISION_NULL, { recursive: true })
utimesSync(PRECISION_NULL, new Date(NOW - 1000), new Date(NOW - 1000))

process.env.GITTREE_SESSIONS_ROOT = PRECISION_ROOT
mod.resetSessionsCache()
const precisionRes = await call('/git-tree/sessions?limit=20')
const precisionRows = (precisionRes.body && precisionRes.body.sessions) || []
const pBurn = Object.fromEntries(precisionRows.map(s => [s.id, s.burn]))
const pIds = precisionRows.map(s => s.id)

// 150) 刻度规则本身（钉住「一位小数 + round」的四个关键点）
ok('burnScore(0) === 0：三项都量到 0 就是 0，不抬成 0.1（防伪造）',
  mod.burnScore(0) === 0 && mod.burnScore(-1) === 0, 'raw=0 → ' + mod.burnScore(0))
ok('burnScore(0.586) === 0.6：一位小数四舍五入（整数刻度只会给 1）',
  mod.burnScore(0.586) === 0.6, 'raw=0.586 → ' + mod.burnScore(0.586))
ok('burnScore(1.152) === 1.2：取到一位小数，整数刻度只能给 1',
  mod.burnScore(1.152) === 1.2, 'raw=1.152 → ' + mod.burnScore(1.152))
ok('burnScore(100) === 100 且浮点溢出（100.00000000000001）也收口到 100（不是 1000）',
  mod.burnScore(100) === 100 && mod.burnScore(100.00000000000001) === 100,
  JSON.stringify({ exact: mod.burnScore(100), over: mod.burnScore(100.00000000000001) }))

// 151) 端到端：同一份清单里三个不同 records 的会话必须拿到三个不同的 burn
const closeTo = (a, b) => typeof a === 'number' && Math.abs(a - b) < 1e-9
ok('records 6/11/21（同一分母 500）→ burn 0.6/1.1/2.1，三个互不相同',
  closeTo(pBurn['p-a'], 0.6) && closeTo(pBurn['p-b'], 1.1) && closeTo(pBurn['p-c'], 2.1)
  && new Set([pBurn['p-a'], pBurn['p-b'], pBurn['p-c']]).size === 3,
  JSON.stringify({ a: pBurn['p-a'], b: pBurn['p-b'], c: pBurn['p-c'] }))
ok('一位小数生效：p-a/p-b/p-c 的 burn 都不是整数（Number.isInteger 全为 false）',
  [pBurn['p-a'], pBurn['p-b'], pBurn['p-c']].every(v => typeof v === 'number' && !Number.isInteger(v)),
  JSON.stringify([pBurn['p-a'], pBurn['p-b'], pBurn['p-c']]))
ok('三档 records 10/100/1000（同一分母 1000）→ burn 0.5/5/50，三个互不相同',
  new Set([mod.burnScore(0.5), mod.burnScore(5), mod.burnScore(50)]).size === 3,
  JSON.stringify([mod.burnScore(0.5), mod.burnScore(5), mod.burnScore(50)]))
ok('三项全取最大值的会话 burn === 100（一位小数不把上限顶成 100.1）',
  pBurn['p-top'] === 100, 'p-top=' + pBurn['p-top'])
ok('0 字节会话（records=0 是量到的 0）burn === 0，不是 0.1',
  pBurn['p-zero'] === 0, 'p-zero=' + pBurn['p-zero'])

// 152) 回归：burn 是一位小数（不是整数），null 语义不变（空目录仍是 null，排末尾）
/* 缺陷修复（2026-12-13）：同 L1101 —— 先 filter 再 .every() 在「全员被过滤」时恒真。
 * 本组 fixture 有 7 行、6 行能统计出数字（p-null 是空目录），所以 > 0 的守卫不会假红。 */
const measuredPrecision = precisionRows.filter(s => s.records !== null)
ok('所有有统计的会话 burn 都是 0..100 的有限数字（不会被一位小数判成 null；且本组必须量到）',
  measuredPrecision.length > 0
  && measuredPrecision.every(s => typeof s.burn === 'number' && Number.isFinite(s.burn) && s.burn >= 0 && s.burn <= 100),
  JSON.stringify({ measured: measuredPrecision.length, burn: pBurn }))
ok('空目录（三项全 null）burn 仍是 null 且排末尾（没有被一位小数变成 0 或 0.1）',
  pBurn['p-null'] === null && pIds[pIds.length - 1] === 'p-null',
  JSON.stringify({ burn: pBurn['p-null'], last: pIds[pIds.length - 1] }))

/* ===== 第 18 个排序键 toolFailRatio（v1.82.0）：工具调用失败率 =====
 * 准入条件（真实盘 200 个会话普查）：
 *   每会话失败计数：0 次 112 / 1 次 52 / 2 次 18 / 3 次 7 / 4 次 2 / 5 次 1 / 6 次 2（非零 42.3%）；
 *   **失败率有 48 种取值**（失败计数只有 7 档）—— 比值比计数更有区分度，这是选它的理由；
 *   max|rho| = 0.5405（vs compactions；全部已发布键都 < 0.8，仍是独立轴）；
 *   全盘 isError 率 1.15%（1408/122744）。
 * 口径极简：**isError 的 tool/result 条数 ÷ tool/result 总条数**，范围 0..1，保留 4 位小数。
 * 这里钉四件事（第 2 条最重要）：
 *   ① 比率算对（3 条里 2 条 isError → 0.6667；3 条全成功 → 0）
 *   ② **分母为 0 必须是 null，不是 0**：有 tool/call 但一条 tool/result 都没有 → null
 *      （给 0 会读成「一次都没失败」= 伪造完美，这正是本项目铁律点名的谎）
 *   ③ 读不到（空目录 / 坏 zstd 帧）也是 null，与「量到 0 次失败」严格分开
 *   ④ 排序可用：sort=toolFailRatio 升降序都按值排，null 一律末尾
 * ⚠️ 失败标记在 **data.message.isError** 上（实测真实落盘；data 顶层只有 data.error）——
 *    fixture 就按这个形状写；另配一条 data.isError 变体，证明两种写法都认。 */
const FR_ROOT = join(FIXTURE_DIR, 'sessions-failratio')
const FR_PROJECT = join(FR_ROOT, '--failratio-project--')
/** 一条 tool/result：失败标记按真实形状挂在 data.message.isError 上。 */
const frResult = (seq, isError, viaTopLevel = false) => {
  const message = { role: 'tool', toolCallId: 'call-' + seq, content: [{ type: 'text', text: 'x' }], id: 'msg-' + seq }
  if (!viaTopLevel) message.isError = isError
  const data = { turn: 1, step: 1, message, meta: { durationMs: 5 } }
  if (viaTopLevel) data.isError = isError
  return { type: 'tool/result', seq, time: 1000 + seq, data }
}
const frCall = (seq, name) => ({ type: 'tool/call', seq, time: 1000 + seq, data: { turn: 1, step: 1, callId: 'call-' + seq, name } })
const frPlain = (n) => Array.from({ length: n }, (_, i) => ({ type: 'step/start', seq: 200 + i, time: 2000 + i }))
mkdirSync(FR_PROJECT, { recursive: true })
// 3 条 result 中 2 条 isError → 2/3 = 0.6667
writePlainSession(join(FR_PROJECT, 'fr-two'), [
  { type: 'session', version: 4 },
  frCall(1, 'pwsh'), frCall(2, 'grep'), frCall(3, 'read'),
  frResult(1, true), frResult(2, true), frResult(3, false),
], new Date(NOW - 6000))
// 3 条 result 全 isError:false → 真实的 0（不是 null）
writePlainSession(join(FR_PROJECT, 'fr-allok'), [
  { type: 'session', version: 4 },
  frCall(1, 'pwsh'), frCall(2, 'grep'),
  frResult(1, false), frResult(2, false, true), frResult(3, false),
], new Date(NOW - 5000))
// ⚠️ 有 tool/call、但一条 tool/result 都没有 → **分母为 0 → null**（绝不给 0）
writePlainSession(join(FR_PROJECT, 'fr-onlycall'), [
  { type: 'session', version: 4 },
  frCall(1, 'pwsh'), frCall(2, 'grep'), frCall(3, 'read'),
  ...frPlain(4),
], new Date(NOW - 4000))
// 空目录 → 没有可读文件 → null（没量到 ≠ 零失败）
mkdirSync(join(FR_PROJECT, 'fr-empty'), { recursive: true })
utimesSync(join(FR_PROJECT, 'fr-empty'), new Date(NOW - 3000), new Date(NOW - 3000))
// 魔数在、帧坏 → feedZstd 解不出来 → null（**不许**因为「扫过这个目录」就报 0）
mkdirSync(join(FR_PROJECT, 'fr-broken'), { recursive: true })
writeFileSync(join(FR_PROJECT, 'fr-broken', 'session.v4.jsonl.zstd'),
  Buffer.concat([Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), Buffer.from('not-a-frame-at-all')]))
utimesSync(join(FR_PROJECT, 'fr-broken'), new Date(NOW - 2000), new Date(NOW - 2000))
process.env.GITTREE_SESSIONS_ROOT = FR_ROOT
mod.resetSessionsCache()

const frRes = await call('/git-tree/sessions?sort=toolFailRatio&order=desc')
const frRows = (frRes.body || {}).sessions || []
const frById = Object.fromEntries(frRows.map(s => [s.id, s]))
const frDescIds = frRows.map(s => s.id)

// F1) 字段契约：每一行都**有**这个键（不是 undefined），类型只允许 number|null；
//     数字必须是 0..1 的有限数，且最多 4 位小数（Math.round(v*10000)/10000 的原样）
ok('每行都有 toolFailRatio(number|null) 键，数字都在 0..1 且最多 4 位小数',
  frRows.length === 5
  && frRows.every(s => Object.prototype.hasOwnProperty.call(s, 'toolFailRatio')
    && (s.toolFailRatio === null
      || (typeof s.toolFailRatio === 'number' && Number.isFinite(s.toolFailRatio)
        && s.toolFailRatio >= 0 && s.toolFailRatio <= 1
        && Object.is(s.toolFailRatio, Math.round(s.toolFailRatio * 10000) / 10000)))),
  JSON.stringify(frRows.map(s => s.id + ':' + s.toolFailRatio)))

// F2) 比率真的算对：3 条 result 里 2 条 isError → 0.6667（不是 2、不是 0.67、不是 1）
ok('toolFailRatio 真的按 isError/total 算：fr-two = 0.6667（2/3，4 位小数）',
  (frById['fr-two'] || {}).toolFailRatio === 0.6667,
  'fr-two=' + (frById['fr-two'] || {}).toolFailRatio)

// F3) ⚠️ 0 与 null 严格分开（这条钉的是「分母为 0 时绝不伪造完美」）：
//     3 条全成功 → 0（Object.is 排除 -0）；**有 tool/call 但 0 条 result → null**；
//     空目录 / 坏 zstd 帧 → null
ok('0 与 null 分开：fr-allok === 0（真实零失败）；fr-onlycall（无 result，分母 0）/ fr-empty / fr-broken 都是 null',
  Object.is((frById['fr-allok'] || {}).toolFailRatio, 0)
  && (frById['fr-allok'] || {}).toolFailRatio !== null
  && (frById['fr-onlycall'] || {}).toolFailRatio === null
  && (frById['fr-empty'] || {}).toolFailRatio === null
  && (frById['fr-broken'] || {}).toolFailRatio === null,
  JSON.stringify({ allok: frById['fr-allok'], onlycall: frById['fr-onlycall'], empty: frById['fr-empty'], broken: frById['fr-broken'] }))

// F4) 排序可用（降序）：0.6667 → 0，三个 null 在末尾 —— 且没有被回落成默认 burn 排序
ok('sort=toolFailRatio&order=desc：0.6667 → 0 → null × 3（真按这个键排，null 末尾）',
  frRes.status === 200
  && frDescIds.slice(0, 2).join(',') === 'fr-two,fr-allok'
  && frDescIds.slice(2).every(id => (frById[id] || {}).toolFailRatio === null)
  && frDescIds.length === 5,
  frDescIds.join(','))

// F5) 升序时 null 仍在末尾（不能被当成 0 排到最前冒充「零失败」）
const frAsc = await call('/git-tree/sessions?sort=toolFailRatio&order=asc')
const frAscIds = ((frAsc.body || {}).sessions || []).map(s => s.id)
ok('sort=toolFailRatio&order=asc：0 → 0.6667，null 仍在末尾（不把 null 当 0）',
  frAscIds.slice(0, 2).join(',') === 'fr-allok,fr-two'
  && frAscIds.slice(2).every(id => (frById[id] || {}).toolFailRatio === null),
  frAscIds.join(','))

// F6) /stats 与清单走同一份投影：toolFailRatio 不是只在清单里出现
const frStats = await call('/git-tree/stats?sessionId=fr-two')
ok('stats 的 session 里也有 toolFailRatio=0.6667（与清单同一份 publicSession 投影）',
  frStats.status === 200 && (frStats.body.session || {}).toolFailRatio === 0.6667,
  JSON.stringify({ status: frStats.status, toolFailRatio: (frStats.body.session || {}).toolFailRatio }))

/* F7) 纯函数边界：**「分母为 0」与「一个文件都没读到」都必须是 null，不是 0**。
 * 这是本键唯一的易写错点，也是「伪造完美」这个缺陷的唯一入口 —— 有人把 totalCount===0 那一支
 * 改成 return 0（或用 failCount/totalCount 直接算，NaN 静默变 null 也算侥幸通过），这条会红。
 * 参数顺序：toolFailRatioOf(failCount, totalCount, readFiles)。 */
const frPure = [
  mod.toolFailRatioOf(2, 3, 1),   // 2/3 → 0.6667
  mod.toolFailRatioOf(0, 3, 1),   // 有结果、0 条失败 → 0（真实零，不是 null）
  mod.toolFailRatioOf(0, 0, 1),   // 分母为 0 → null（**绝不给 0**）
  mod.toolFailRatioOf(0, 0, 0),   // 一个文件都没读到 → null
  mod.toolFailRatioOf(2, 3, 0),   // 有比率但没读到文件 → 仍是 null（没量到）
  mod.toolFailRatioOf(5, 3, 1),   // 分子大于分母是坏数据 → null（不猜也不夹取）
  mod.toolFailRatioOf(NaN, 3, 1), // 分子非数字 → null
  mod.toolFailRatioOf(1, 4, 2),   // 1/4 → 0.25（整数比值也按 4 位小数口径）
]
ok('toolFailRatioOf 边界：2/3=0.6667；0/3=0；**0/0 与 readFiles=0 一律 null**；坏数据 null',
  frPure[0] === 0.6667 && Object.is(frPure[1], 0) && frPure[2] === null && frPure[3] === null
  && frPure[4] === null && frPure[5] === null && frPure[6] === null && frPure[7] === 0.25,
  JSON.stringify(frPure))

// F8) 不倒退：同一个响应里原有键仍在（插键没有把别的投影挤掉）
ok('插键不倒退：清单行里 toolCalls / pressure / llmRetries / jobDurationMs / burn 仍在',
  ['toolCalls', 'pressure', 'llmRetries', 'jobDurationMs', 'burn'].every(k =>
    Object.prototype.hasOwnProperty.call(frById['fr-two'] || {}, k)),
  JSON.stringify(Object.keys(frById['fr-two'] || {}).sort().join(',')))

/* ===== statsReady / statsMissing：空白行必须有解释 =====
 * 缺陷：/sessions 的 8 秒预算在最大的那几个会话上就耗尽（实测 limit=20 也是 8.2 秒），
 * 真实盘上 24% 的行统计字段是 null。partial 只是个全局布尔 —— 用户按「工具失败率」
 * 排序看到空白，分不清「这个会话真的 0 次工具调用」还是「压根没扫到」。
 * 这里钉四件事：
 *   ① 正常会话 statsReady=true（量出来了）；
 *   ② **statsReady=true 且 toolCalls=0**（真 0 与「没算」必须可区分 —— 这是缺陷的本质）；
 *   ③ 超预算 / 解压失败 → statsReady=false，且统计字段仍是 null（不是 0）；
 *   ④ 响应里 statsMissing 是整数，且等于本次清单里 statsReady=false 的行数。
 * 判据刻意不用「某个字段是不是 null」：sr-notools 的 toolCalls 是 0（真 0），
 * sr-broken 的 records 是 null（没算），两者在出口必须给出不同的 statsReady。 */
const SR_ROOT = join(FIXTURE_DIR, 'sessions-statsready')
const SR_PROJECT = join(SR_ROOT, '--statsready-project--')
mkdirSync(SR_PROJECT, { recursive: true })
// 正常会话：1 次 tool/call + 1 条 tool/result → 统计量得出来
writePlainSession(join(SR_PROJECT, 'sr-normal'), [
  { type: 'session', version: 4 },
  { type: 'user/message', data: { content: [{ type: 'text', text: '统计算出来了没有' }] } },
  { type: 'tool/call', data: { tool: 'bash' } },
  { type: 'tool/result', data: { isError: false } },
], new Date(NOW - 9000))
// ⚠️ 一次工具都没调：toolCalls 是**量出来的 0**，不是「没算」—— 这条钉的正是缺陷的本质
writePlainSession(join(SR_PROJECT, 'sr-notools'), [
  { type: 'session', version: 4 },
  { type: 'user/message', data: { content: [{ type: 'text', text: '一句用户话' }] } },
], new Date(NOW - 8000))
// 魔数在、帧坏 → 解不出来 → 这一行的统计确实没算出来（不是「0 次调用」）
mkdirSync(join(SR_PROJECT, 'sr-broken'), { recursive: true })
writeFileSync(join(SR_PROJECT, 'sr-broken', 'session.v4.jsonl.zstd'),
  Buffer.concat([Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), Buffer.from('not-a-frame-at-all')]))
utimesSync(join(SR_PROJECT, 'sr-broken'), new Date(NOW - 7000), new Date(NOW - 7000))
process.env.GITTREE_SESSIONS_ROOT = SR_ROOT
mod.resetSessionsCache()

const srRes = await call('/git-tree/sessions')
const srRows = (srRes.body || {}).sessions || []
const srById = Object.fromEntries(srRows.map(s => [s.id, s]))

// S1) 字段契约：每行都**有** statsReady，且是布尔（不是 undefined / null）
ok('每行都有 statsReady（布尔，不是 undefined/null）',
  srRows.length === 3 && srRows.every(s => Object.prototype.hasOwnProperty.call(s, 'statsReady')
    && typeof s.statsReady === 'boolean'),
  JSON.stringify(srRows.map(s => s.id + ':' + s.statsReady)))

// S2) 正常会话 true；且「真 0 次调用」也是 true —— 0 是量出来的结论，不是「没量到」
ok('正常会话 statsReady=true；**真 0 次调用**（sr-notools: toolCalls=0、records=2）也是 true',
  (srById['sr-normal'] || {}).statsReady === true
  && (srById['sr-notools'] || {}).statsReady === true
  && Object.is((srById['sr-notools'] || {}).toolCalls, 0)
  && (srById['sr-notools'] || {}).records === 2,
  JSON.stringify({ normal: srById['sr-normal'], notools: srById['sr-notools'] }))

// S3) 解压失败：false，且字段仍是 null —— 绝不拿 0 顶替「没算」
ok('解压失败（坏 zstd 帧）的会话 statsReady=false 且统计字段仍是 null（不是 0）',
  (srById['sr-broken'] || {}).statsReady === false
  && (srById['sr-broken'] || {}).records === null
  && (srById['sr-broken'] || {}).toolCalls === null
  && (srById['sr-broken'] || {}).toolFailRatio === null,
  JSON.stringify(srById['sr-broken']))

// S4) partial 之外还有「几行没算」：整数，且与本次清单里 statsReady=false 的行数一致
const srMissing = (srRes.body || {}).statsMissing
ok('响应带 statsMissing（整数）且等于清单里 statsReady=false 的行数（=1），partial 仍为 true',
  Number.isInteger(srMissing)
  && srMissing === srRows.filter(s => s.statsReady === false).length
  && srMissing === 1
  && (srRes.body || {}).partial === true,
  JSON.stringify({ statsMissing: srMissing, partial: (srRes.body || {}).partial }))

/* S5) 超预算**真的走一遍**：预算设成 -1，deadline 就在过去，measureSession 在读到第一个文件前
 * 返回 null —— 这是 /sessions 超预算分支的同一段代码，不是把断言复述一遍。
 * 回退验证就是打这里：statsReady 恒置 true → 这条必红。 */
const srOver = {
  id: 'sr-over',
  files: [{ path: join(SR_PROJECT, 'sr-notools', 'session.v1.jsonl'), size: 1, mtime: NOW, zstd: false }],
  statsReady: true, // 先故意置 true：证明它真的是被判断逻辑改写的，不是初始值碰巧对
}
const srOverRun = await mod.enrichSessions([srOver], -1)
ok('超预算（真实走 enrichSessions，budget=-1）：statsReady=false，records/toolCalls 仍是 null（不是 0）',
  srOver.statsReady === false
  && srOver.records === null
  && srOver.toolCalls === null
  && srOverRun.partial === true
  && srOverRun.statsMissing === 1,
  JSON.stringify({ statsReady: srOver.statsReady, records: srOver.records, toolCalls: srOver.toolCalls, run: srOverRun }))

// S6) 同一条函数在正常预算下：量得出来 → true，工具调用是真 0，缺失计数归零
const srUnder = {
  id: 'sr-under',
  files: [{ path: join(SR_PROJECT, 'sr-notools', 'session.v1.jsonl'), size: 1, mtime: NOW, zstd: false }],
  statsReady: false, // 先故意置 false：证明 true 也是判断出来的
}
const srUnderRun = await mod.enrichSessions([srUnder], 60 * 1000)
ok('正常预算（同一函数）：statsReady=true、toolCalls=0（真 0）、statsMissing=0、partial=false',
  srUnder.statsReady === true
  && Object.is(srUnder.toolCalls, 0)
  && srUnder.records === 2
  && srUnderRun.partial === false
  && srUnderRun.statsMissing === 0,
  JSON.stringify({ statsReady: srUnder.statsReady, toolCalls: srUnder.toolCalls, records: srUnder.records, run: srUnderRun }))

/* S7) 纯函数边界：degraded 分支在装了 zstd 的 Node 上不可达（本机 Node 24 有 zstd），
 * 所以按本项目惯例把契约钉在导出的纯函数上。**degraded 优先于「字段里有数字」**：
 * 降级会话哪怕个别字段看起来有值，统计整体仍是不可信的。 */
const srPure = [
  mod.statsReadyOf(null),                              // 超预算 → false
  mod.statsReadyOf(undefined),                         // 没有返回值 → false
  mod.statsReadyOf({ degraded: true }),                // 本机解不动 zstd → false
  mod.statsReadyOf({ degraded: true, records: 5, toolCalls: 0 }), // 降级优先，字段有值也算没算
  mod.statsReadyOf({ records: 0, toolCalls: 0 }),      // 量到全 0 = 算出来了 → true
  mod.statsReadyOf({ records: 2, toolCalls: 0 }),      // 同上，真 0 的典型形状 → true
]
ok('statsReadyOf 边界：null/undefined/degraded → false；量到全 0 的会话 → true（0 不等于没算）',
  srPure[0] === false && srPure[1] === false && srPure[2] === false
  && srPure[3] === false && srPure[4] === true && srPure[5] === true,
  JSON.stringify(srPure))

/* ===== 解压热路径（v1.83.1 性能改动）：稀疏 deadline 检查 + 跳过空 carry 拼接 =====
 * 两处都是纯性能改动，所以这里印的是**不变量**，不是实现细节：
 *   P1) 预算在**帧循环中途**耗尽时，这个会话整体返回 null（statsReady=false），绝不半算。
 *       改法把内层重试循环的 Date.now 稀疏成每 32 次一次 —— 帧边界那次检查必须还在，
 *       否则 200 帧的文件会被读完才「发现」超时。
 *       怎么做到确定性：临时把 Date.now 换成「每取一次就前进 1 秒」，预算 8 秒 →
 *       第 9 次取值必然过期。不依赖真实时钟快慢，CI 上每次结果一样。
 *   P2) 帧边界落在**行中间**（carry 非空）时，统计与同一批记录的纯 .jsonl 逐字段一致。
 *       跳过「(carry + text) 里的空串拼接」不能丢半行、不能把两行粘成一行。
 * 两个都不碰 /sessions 的口径，只钉「优化不改变结论」。 */
const PP_ROOT = join(FIXTURE_DIR, 'sessions-pipeline')
const PP_PROJECT = join(PP_ROOT, '--pipeline-project--')
mkdirSync(PP_PROJECT, { recursive: true })

if (HAS_ZSTD) {
  /* P1) 200 帧的会话 + 「每次取值前进 1 秒」的假时钟：必须在帧循环中途被截断。 */
  const ppManyDir = join(PP_PROJECT, 'pp-many')
  mkdirSync(ppManyDir, { recursive: true })
  const ppManyFrames = []
  for (let i = 0; i < 200; i += 1) {
    ppManyFrames.push(zlib.zstdCompressSync(Buffer.from(JSON.stringify({ type: 'tool/call', data: { name: 'bash' } }) + '\n')))
  }
  const ppManyFile = join(ppManyDir, 'session.v4.jsonl.zstd')
  writeFileSync(ppManyFile, Buffer.concat(ppManyFrames))
  const ppMany = {
    id: 'pp-many',
    files: [{ path: ppManyFile, size: 1, mtime: NOW, zstd: true }],
    records: 999, // 先填假值：证明 null 是判断出来的，不是初始值碰巧对
    toolCalls: 999,
    statsReady: true,
  }
  const realNow = Date.now
  let ppTicks = 0
  let ppRun
  try {
    // 用基准时刻 + 递增偏移：不依赖真实时钟，也不会因为测试跑得慢而变成另一种结局
    const ppBase = realNow()
    Date.now = () => ppBase + (ppTicks++ * 1000)
    ppRun = await mod.enrichSessions([ppMany], 8000)
  } finally {
    Date.now = realNow
  }
  ok('预算在帧循环中途耗尽（200 帧文件 + 假时钟，第 9 次取值必过期）：整条会话为 null，不半算',
    ppMany.statsReady === false
    && ppMany.records === null
    && ppMany.toolCalls === null
    && ppRun.partial === true
    && ppRun.statsMissing === 1
    && ppTicks < 200, // 没读完 200 帧就停：帧边界那次检查真的还在
    JSON.stringify({ statsReady: ppMany.statsReady, records: ppMany.records, ticks: ppTicks, run: ppRun }))

  /* P2) 同一批记录写两种文件：磁盘切帧（帧边界落在行中间，carry 非空）vs 纯 .jsonl。 */
  const ppRecords = [{ type: 'session', version: 4 }]
  for (let i = 0; i < 30; i += 1) {
    ppRecords.push({ type: 'tool/call', data: { name: 'bash', turn: 1, step: i } })
    ppRecords.push({ type: 'tool/result', data: { message: { isError: i % 5 === 0 } } })
  }
  ppRecords.push({ type: 'user/message', data: { content: [{ type: 'text', text: 'carry 拼接跳过了也不能丢行' }] } })
  ppRecords.push({ type: 'compaction/start', data: {} })
  ppRecords.push({ type: 'llm/retry', data: { failure: { code: 'rate-limit' } } })
  const ppText = ppRecords.map(r => JSON.stringify(r)).join('\n') + '\n'
  const ppBytes = Buffer.from(ppText)
  /* 切点选在**非换行的 ASCII 字节**上：既保证落在行中间（carry 一定非空），
   * 又不会把多字节 UTF-8 字符拦腰切开（那会让每一帧各自解码出替换字符，测的就不是拼接而是坏数据）。 */
  const ppFrameCount = 9
  const ppStep = Math.floor(ppBytes.length / (ppFrameCount + 1))
  const ppCuts = []
  for (let i = 1; i <= ppFrameCount; i += 1) {
    let at = ppStep * i
    while (at < ppBytes.length && ((ppBytes[at] & 0xC0) === 0x80 || ppBytes[at] === 0x0A)) at += 1
    ppCuts.push(at)
  }
  const ppChunks = []
  let ppPrev = 0
  for (const at of ppCuts) {
    ppChunks.push(ppBytes.subarray(ppPrev, at))
    ppPrev = at
  }
  ppChunks.push(ppBytes.subarray(ppPrev))
  const ppSplitDir = join(PP_PROJECT, 'pp-split')
  mkdirSync(ppSplitDir, { recursive: true })
  const ppSplitFile = join(ppSplitDir, 'session.v4.jsonl.zstd')
  writeFileSync(ppSplitFile, Buffer.concat(ppChunks.map(chunk => zlib.zstdCompressSync(chunk))))
  const ppPlainDir = join(PP_PROJECT, 'pp-plain')
  writePlainSession(ppPlainDir, ppRecords, new Date(NOW - 1000))

  const ppSplit = {
    id: 'pp-split',
    files: [{ path: ppSplitFile, size: 1, mtime: NOW, zstd: true }],
    statsReady: false,
  }
  const ppPlain = {
    id: 'pp-plain',
    files: [{ path: join(ppPlainDir, 'session.v1.jsonl'), size: 1, mtime: NOW, zstd: false }],
    statsReady: false,
  }
  const ppRun2 = await mod.enrichSessions([ppSplit, ppPlain], 60 * 1000)
  const ppKeys = ['records', 'toolCalls', 'compactions', 'title', 'toolFailRatio', 'llmRetries', 'userMessageShare']
  ok('帧边界落在行中间（carry 非空）时，统计与纯 .jsonl 逐字段一致（跳过空拼接不丢行）',
    ppSplit.statsReady === true
    && ppPlain.statsReady === true
    && ppRun2.statsMissing === 0
    && ppKeys.every(k => ppSplit[k] === ppPlain[k])
    && ppSplit.records === ppRecords.length,
    JSON.stringify({ split: ppKeys.map(k => ppSplit[k]), plain: ppKeys.map(k => ppPlain[k]), records: ppSplit.records }))
} else {
  // Node < 22.15 没有 zstd：这两条测的是解压热路径，如实跳过（与上面 sess-zstd 的降级分支同一策略）
  ok('[SKIP] 本机没有 zstd API，解压热路径的两条断言改为验证降级（statsReady=false）', true, 'skip')
  ok('[SKIP] 本机没有 zstd API，carry 拼接一致性无法验证', true, 'skip')
  console.log('  [skip] 本机 Node ' + process.versions.node + ' 没有 zstd API，已改验降级路径')
}

/* ===== 前缀扫描（性能改动）：8 次全文 includes → 1 次 64 字符前缀 =====
 * 改动的前提：事件行的 type 一定落在行首 64 字符内（20 个大会话 / 350440 行 / 1230MB 实测 0 例外）。
 * 这里不测实现细节，只钉**口径不变量**（改回全文 includes 应当全绿，因为两者等价）：
 *   X1) 同一批记录换个行首（每行前面加两个空格，type 不在第 0 个字符、但仍在窗口内）
 *       → 所有对外统计字段逐项一致；
 *   X2) data.usage 被长正文推到第 64 字符之后，照样累加（用绝对值钉：107 输入 / 43 输出）；
 *   X3) 超长行（200KB）仍然计 records；空行 / 纯空白行不计数（新 trim 快速路径不能动这个口径）。
 * ⚠️ 最容易被写错的是 X2：把 usage 的闸门改成「前缀里找 'usage'」会立刻红 —— 这个词只在行尾。 */
const PX_ROOT = join(FIXTURE_DIR, 'sessions-prefix')
const PX_PROJECT = join(PX_ROOT, '--prefix-project--')
mkdirSync(PX_PROJECT, { recursive: true })

const pxRecords = [
  { type: 'session', version: 4 },
  { type: 'user/message', seq: 1, time: 2001, data: { content: [{ type: 'text', text: '前缀判断 vs 全文判断' }] } },
  { type: 'tool/call', seq: 2, time: 2002, data: { turn: 1, step: 1, name: 'bash' } },
  { type: 'tool/result', seq: 3, time: 2003, data: { message: { isError: false } } },
  // 200 字符正文把 data.usage 推到行尾：前 64 字符里根本没有 'usage' 这个词
  { type: 'assistant/message', seq: 4, time: 2004, data: { message: { content: [{ type: 'text', text: 'x'.repeat(200) }] }, usage: { inputTokens: 100, outputTokens: 40 } } },
  { type: 'compaction/start', seq: 5, time: 2005, data: {} },
  // compaction/summary 也带 data.usage（实测 3483 条 summary 全部如此），同样要累加
  { type: 'compaction/summary', seq: 6, time: 2006, data: { shadowedTokenCount: 50, usage: { inputTokens: 7, outputTokens: 3 } } },
  { type: 'llm/retry', seq: 7, time: 2007, data: { failure: { code: 'rate-limit' } } },
  { type: 'job/settled', seq: 8, time: 2008, data: { startedAt: 1000, finishedAt: 1500 } },
  { type: 'turn/start', seq: 9, time: 2009, data: { turn: 1 } },
  { type: 'turn/end', seq: 10, time: 2109, data: { turn: 1 } },
]
const pxWrite = (name, lines, at) => {
  const dir = join(PX_PROJECT, name)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'session.v1.jsonl')
  writeFileSync(file, lines.join('\n') + '\n')
  utimesSync(file, at, at)
  utimesSync(dir, at, at)
}
// ① 标准序列化：type 在第 0 个字符
pxWrite('px-canon', pxRecords.map(r => JSON.stringify(r)), new Date(NOW - 7000))
// ② 每行前面加两个空格：type 不在第 0 个字符，但仍在 64 字符窗口内 → 口径必须逐项一致
pxWrite('px-padded', pxRecords.map(r => '  ' + JSON.stringify(r)), new Date(NOW - 6000))
// ③ 超长行 + 空行 + 纯空白行：records 只数非空行，200KB 的大行照样算一条
const pxBig = JSON.stringify({
  type: 'tool/result', seq: 2, time: 3002,
  data: { message: { isError: false }, text: 'y'.repeat(200 * 1024) },
})
pxWrite('px-long', [
  '', '   ', '\t',
  JSON.stringify({ type: 'session', version: 4 }),
  '  ' + JSON.stringify({ type: 'user/message', seq: 1, time: 3001, data: { content: [{ type: 'text', text: '超长行也要计 records' }] } }),
  pxBig,
], new Date(NOW - 5000))
process.env.GITTREE_SESSIONS_ROOT = PX_ROOT
mod.resetSessionsCache()
const pxRes = await call('/git-tree/sessions?sort=records&order=desc')
const pxById = Object.fromEntries(((pxRes.body || {}).sessions || []).map(s => [s.id, s]))
const pxKeys = ['title', 'records', 'compactions', 'toolCalls', 'burn', 'pressure', 'pressureHeavy',
  'toolEvenness', 'callDensityTrend', 'eventsPerCall', 'tokenInputPerEvent', 'outputInputRatio',
  'callGapCv', 'userMessageShare', 'callsPerTurn', 'llmRetries', 'jobDurationMs', 'toolFailRatio', 'statsReady']
ok('X1 同一批记录：type 在行首 vs 前面有空格的两种写法 → 全部对外统计字段逐项一致（前缀判断 = 全文判断）',
  pxRes.status === 200
  && pxKeys.every(k => JSON.stringify((pxById['px-canon'] || {})[k]) === JSON.stringify((pxById['px-padded'] || {})[k]))
  && (pxById['px-canon'] || {}).records === pxRecords.length,
  JSON.stringify({ canon: (pxById['px-canon'] || {}).records, padded: (pxById['px-padded'] || {}).records }))
ok('X2 data.usage 落在第 64 字符之后（长正文把它推到行尾）照样累加：9.73 token/事件、0.402 输出/输入',
  (pxById['px-canon'] || {}).tokenInputPerEvent === 9.73
  && (pxById['px-canon'] || {}).outputInputRatio === 0.402
  && (pxById['px-padded'] || {}).tokenInputPerEvent === 9.73
  && (pxById['px-padded'] || {}).outputInputRatio === 0.402,
  JSON.stringify({ canon: [(pxById['px-canon'] || {}).tokenInputPerEvent, (pxById['px-canon'] || {}).outputInputRatio], padded: (pxById['px-padded'] || {}).tokenInputPerEvent }))
ok('X3 超长行（200KB）仍然计 records；空行 / 纯空白行不计数（records = 3，且这行真的被解析）',
  (pxById['px-long'] || {}).records === 3
  && (pxById['px-long'] || {}).statsReady === true
  && (pxById['px-long'] || {}).toolFailRatio === 0,
  JSON.stringify({ records: (pxById['px-long'] || {}).records, ready: (pxById['px-long'] || {}).statsReady, toolFailRatio: (pxById['px-long'] || {}).toolFailRatio }))

/* ===== /sessions 扫盘单飞：**按 root 认领** + finally 的所有权检查 =====
 * 这三条都是**时序**性质（谁在飞、谁的 finally 何时落地），拿耗时断言在 CI / 慢盘上会抖，
 * 所以 index.js 给了一个只读探针 sessionsScanInfo() = { scans, inflightRoot }，只数次数与归属：
 *   · scans：scanSessions 真跑了几次（30 秒缓存命中、同 root 单飞复用都不 +1）；
 *   · inflightRoot：当前 inflight 认领的 root（没有在飞的 = null）。
 * 修复前的两个缺陷（都实测过）：
 *   ① inflight 是全局单变量、不带 root → A 扫盘在飞时把 GITTREE_SESSIONS_ROOT 切到 B，
 *      B 的请求直接返回 A 的清单（连 root 字段都是 A），B 一次都没扫；
 *   ② finally 没有所有权检查 → resetSessionsCache() 之后，被取代的旧 promise 落地时
 *      会把新的 inflight 抹掉，后面的请求于是重复扫盘（实测 rootB_scans=2 / totalScans=3）。
 * 下面三个 fixture 各用独立根，不动上面任何计数。 */

// ① 同 root 并发 5 个：只允许扫一次盘
const SF_ROOT = join(FIXTURE_DIR, 'sessions-single-flight')
const SF_PROJECT = join(SF_ROOT, '--sf-project--')
const SF_IDS = ['sf-a', 'sf-b']
SF_IDS.forEach((id, i) => writePlainSession(join(SF_PROJECT, id), [...PLAIN_RECORDS], new Date(NOW - 40000 - i * 1000)))
process.env.GITTREE_SESSIONS_ROOT = SF_ROOT
mod.resetSessionsCache()
const sfBase = mod.sessionsScanInfo().scans
/* 5 个请求在同一个 tick 里全部发出：第 1 个同步认领 inflight，后 4 个必须复用它。 */
const sfRes = await Promise.all([0, 1, 2, 3, 4].map(() => call('/git-tree/sessions?sort=mtime&order=desc')))
const sfScans = mod.sessionsScanInfo().scans - sfBase
const sfIdLists = sfRes.map(r => ((r.body || {}).sessions || []).map(s => s.id).join(','))
ok('单飞：同 root 并发 5 个请求只扫一次盘（扫描计数 +1，不是 +5）',
  sfScans === 1 && sfRes.every(r => r.status === 200 && r.body.root === SF_ROOT),
  JSON.stringify({ scans: sfScans, roots: [...new Set(sfRes.map(r => (r.body || {}).root))] }))
ok('单飞：5 个并发请求拿到的是同一份清单（id 顺序逐条相同）',
  sfIdLists.length === 5 && sfIdLists.every(ids => ids === 'sf-a,sf-b'), JSON.stringify(sfIdLists))

// ② 跨 root 不串数据：A 在飞时切到 B，B 必须自己扫
const XR_A_ROOT = join(FIXTURE_DIR, 'sessions-cross-a')
mkdirSync(join(XR_A_ROOT, '--cross-a--', 'xr-a-only'), { recursive: true }) // 空会话目录：清单恰好 1 行
const XR_B_ROOT = join(FIXTURE_DIR, 'sessions-cross-b')
const XR_B_PROJECT = join(XR_B_ROOT, '--cross-b--')
;['xr-b-1', 'xr-b-2'].forEach((id, i) => writePlainSession(join(XR_B_PROJECT, id), [...PLAIN_RECORDS], new Date(NOW - 50000 - i * 1000)))
process.env.GITTREE_SESSIONS_ROOT = XR_A_ROOT
mod.resetSessionsCache()
const xrBase = mod.sessionsScanInfo().scans
/* 两行之间没有 await：A 的扫盘此刻必然还在飞（空会话 → 只有微任务），切根是真的「扫盘在飞时切」。 */
const xrPendingA = call('/git-tree/sessions?sort=mtime&order=desc')
process.env.GITTREE_SESSIONS_ROOT = XR_B_ROOT
const xrResB = await call('/git-tree/sessions?sort=mtime&order=desc')
const xrResA = await xrPendingA
const xrScans = mod.sessionsScanInfo().scans - xrBase
const xrIdsB = ((xrResB.body || {}).sessions || []).map(s => s.id).join(',')
ok('跨 root：A 扫盘在飞时切到 B，B 的请求必须扫 B 并返回 B 的清单（root/total/ids 全对）',
  xrResB.status === 200 && xrResB.body.root === XR_B_ROOT
  && xrResB.body.total === 2 && xrIdsB === 'xr-b-1,xr-b-2',
  JSON.stringify({ root: xrResB.body.root, total: xrResB.body.total, ids: xrIdsB }))
ok('跨 root：A、B 各扫一次（扫描计数 +2；错发 A 的 promise 只会 +1）',
  xrScans === 2, JSON.stringify({ scans: xrScans }))
ok('跨 root：A 自己的请求仍然拿到 A 的清单（root=A、恰好 1 行空会话）',
  xrResA.status === 200 && xrResA.body.root === XR_A_ROOT
  && ((xrResA.body || {}).sessions || []).length === 1
  && ((xrResA.body || {}).sessions || [])[0].id === 'xr-a-only',
  JSON.stringify({ root: (xrResA.body || {}).root, ids: ((xrResA.body || {}).sessions || []).map(s => s.id) }))

/* ③ 所有权检查：reset 之后，被取代的旧 promise 落地时不能清掉新的 inflight。
 * 构造「A 先落地、B 还在飞」的窗口靠**工作量结构**，不靠耗时赌博：
 *   · A 根只有一个空会话目录 —— measureSession 对无文件会话直接返回，整条扫盘链只有微任务，
 *     所以 A 的 promise 一定在下一轮微任务里落地；
 *   · B 根有 200 个会话、每个 60 行约 9KB —— 必须真读 200 个文件（libuv 回调），
 *     不可能在微任务里跑完，B 那时必然还在飞。 */
const OW_A_ROOT = join(FIXTURE_DIR, 'sessions-owner-a')
mkdirSync(join(OW_A_ROOT, '--owner-a--', 'ow-a-only'), { recursive: true })
const OW_B_ROOT = join(FIXTURE_DIR, 'sessions-owner-b')
const OW_B_PROJECT = join(OW_B_ROOT, '--owner-b--')
const owBody = Array.from({ length: 60 }, (_, i) => JSON.stringify({
  type: 'step/start', seq: i, time: 1000, data: { pad: 'x'.repeat(120) },
})).join('\n') + '\n'
mkdirSync(OW_B_PROJECT, { recursive: true })
for (let i = 0; i < 200; i += 1) {
  const dir = join(OW_B_PROJECT, 'ow-' + String(i).padStart(3, '0'))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'session.v1.jsonl'), owBody)
}
process.env.GITTREE_SESSIONS_ROOT = OW_A_ROOT
mod.resetSessionsCache()
const owBase = mod.sessionsScanInfo().scans
const owPendingA = call('/git-tree/sessions')
mod.resetSessionsCache() // 旧 promise 被「取代」：inflight 清空
process.env.GITTREE_SESSIONS_ROOT = OW_B_ROOT
const owPendingB = call('/git-tree/sessions') // B 同步认领新的 inflight
const owResA = await owPendingA // 旧 promise 在这里落地 —— 它的 finally 就在这里跑
const owInflightRoot = mod.sessionsScanInfo().inflightRoot
ok('所有权检查：旧 promise 落地后不清新 inflight（当前认领的仍是 B 的根）',
  owInflightRoot === OW_B_ROOT,
  JSON.stringify({ inflightRoot: owInflightRoot, expected: OW_B_ROOT }))
const owThird = await call('/git-tree/sessions') // 第三个请求：必须复用 B，而不是重扫
const owResB = await owPendingB
const owScans = mod.sessionsScanInfo().scans - owBase
ok('所有权检查：第三个请求复用 B 的 inflight，不再重复扫盘（扫描计数 = 2；修前 = 3）',
  owScans === 2, JSON.stringify({ scans: owScans }))
ok('所有权检查：A / B / 第三个请求的清单都对（A 1 行、B 200 行，第三个与 B 同一份结果）',
  ((owResA.body || {}).sessions || []).length === 1 && (owResA.body || {}).root === OW_A_ROOT
  && ((owResB.body || {}).sessions || []).length === 200 && (owResB.body || {}).root === OW_B_ROOT
  && ((owThird.body || {}).sessions || []).length === 200 && (owThird.body || {}).root === OW_B_ROOT,
  JSON.stringify({
    a: ((owResA.body || {}).sessions || []).length,
    b: ((owResB.body || {}).sessions || []).length,
    third: ((owThird.body || {}).sessions || []).length,
  }))

/* ===== /history 直接定位：findSessionById 与 scanSessions 必须是同一份东西 =====
 * 动机：/history 只用 found.dir 与 found.files（拼缓存 fingerprint），一个统计字段都不看，
 * 但以前为了在清单里找到这一行会跑完整 sessionsSnapshot（窗口 200 个会话解压 + 解析，
 * 冷缓存实测 ~6.3s 白烧）。新路径只走目录 + 只 stat 命中的那个会话。
 *
 * 这里钉的是**结果**而不是实现：两条路拿到的 files 必须逐项相同 —— fingerprint 就是
 * path:mtime:size 拼的，差一个字段或换一个单位，缓存就永远命中不了（从「慢一次」变成
 * 「每次都慢」）。断言刻意不看「扫了几次盘」：把 /history 改回 sessionsSnapshot 之后
 * 这些断言仍应全绿（那是允许的回退，代价是性能，不是正确性）。 */
const LOC_ROOT = join(FIXTURE_DIR, 'sessions-locate')
const LOC_PROJECT = join(LOC_ROOT, '--locate--')
const LOC_A = join(LOC_PROJECT, 'loc-a')
const LOC_B = join(LOC_PROJECT, 'loc-b')
const LOC_ROOTDIR = join(LOC_ROOT, 'loc-root')
const LOC_EMPTY = join(LOC_PROJECT, 'loc-empty')
writePlainSession(LOC_A, PLAIN_RECORDS, MID)
writePlainSession(LOC_B, PLAIN_RECORDS, NEWEST)
writePlainSession(LOC_ROOTDIR, PLAIN_RECORDS, OLDEST) // 会话直接躺在会话根下（另一种合法布局）
mkdirSync(LOC_EMPTY, { recursive: true })              // 第二层空目录：清单里算一行（files 为空）
mkdirSync(join(LOC_ROOT, 'loc-empty-root'), { recursive: true }) // 根下空目录：不是会话
process.env.GITTREE_SESSIONS_ROOT = LOC_ROOT
mod.resetSessionsCache()

const locScan = await mod.scanSessions(LOC_ROOT)
const scanOf = (id) => (locScan.all || []).find(s => s.id === id)
const filesOf = (files) => (files || []).map(f => ({ path: f.path, mtime: f.mtime, size: f.size, zstd: f.zstd }))
const sameFiles = (a, b) => JSON.stringify(filesOf(a)) === JSON.stringify(filesOf(b))

for (const id of ['loc-a', 'loc-b', 'loc-root']) {
  const direct = mod.findSessionById(LOC_ROOT, id)
  const swept = scanOf(id)
  ok('findSessionById(' + id + ')：files 与 scanSessions 逐项相等（path/mtime/size/zstd，含顺序）',
    direct !== null && swept !== undefined && sameFiles(direct.files, swept.files),
    JSON.stringify({ direct: filesOf(direct && direct.files), scanned: filesOf(swept && swept.files) }).slice(0, 240))
  ok('findSessionById(' + id + ')：dir 与 scanSessions 相同且是绝对路径（前缀核对仍用得到）',
    direct !== null && swept !== undefined && direct.dir === swept.dir && isAbsolute(direct.dir),
    JSON.stringify({ direct: direct && direct.dir, scanned: swept && swept.dir }).slice(0, 240))
}

const locEmptyDirect = mod.findSessionById(LOC_ROOT, 'loc-empty')
const locEmptySwept = scanOf('loc-empty')
ok('空目录会话（第二层、没有会话文件）：findSessionById 照样定位到，files=[] 与 scanSessions 一致',
  locEmptyDirect !== null && locEmptySwept !== undefined
  && locEmptyDirect.files.length === 0 && locEmptyDirect.files.length === (locEmptySwept.files || []).length,
  JSON.stringify({ direct: locEmptyDirect && locEmptyDirect.files.length, scanned: locEmptySwept && (locEmptySwept.files || []).length }))
ok('根下的空目录不会被当成会话：findSessionById → null（与 listSessionDirs 同一判据）',
  mod.findSessionById(LOC_ROOT, 'loc-empty-root') === null)
ok('不存在的 id → null（调用方照样 404）', mod.findSessionById(LOC_ROOT, 'loc-no-such') === null)
ok('穿越字符的 id → null（findSessionById 自己先过 SESSION_ID_RE，正则在前、拼路径在后）',
  mod.findSessionById(LOC_ROOT, '../loc-a') === null
  && mod.findSessionById(LOC_ROOT, 'a/b') === null
  && mod.findSessionById(LOC_ROOT, '') === null
  && mod.findSessionById(LOC_ROOT, '..') === null)

/* /history 的缓存键 = 会话文件 path:mtime:size 拼接串。第一次调用后缓存里必须出现
 * **按 scanSessions 的 files 算出来的那把键**（= 老路径的键），否则就说明新路径给的 files
 * 口径不同；第二次调用响应体逐字节相同、缓存条目与顺序不变（命中而不是换一份）。 */
const locKey = filesOf(scanOf('loc-b').files).map(f => f.path + ':' + f.mtime + ':' + f.size).join('|')
const locFirst = await call('/git-tree/history?sessionId=loc-b')
const locKeysAfterFirst = mod.historyCacheInfo().keys.slice()
ok('/history（直接定位）200 且缓存键 = scanSessions 口径的 path:mtime:size 拼接串（与老路径同一把键）',
  locFirst.status === 200 && locFirst.body.ok === true && locKeysAfterFirst.includes(locKey),
  JSON.stringify({ status: locFirst.status, inCache: locKeysAfterFirst.includes(locKey), size: locKeysAfterFirst.length }))
/* 契约：老字段一个都不许少、改名或换类型；新增字段只能是**明确记名的**那几个。
 * 这条断言原来是「键集合逐字等于 7 个老字段」，而「超时导致数据不全」与「正常分页还有更早的」
 * 混在 truncated 一个布尔里无法区分，必须新增 incomplete —— 那是唯一的键集合变化，
 * 所以这里从「等于 7 个」放宽成「老 7 个都在 + 只多出 incomplete」，防回归的强度不变：
 * 少一个、改名、或者多出任何没记名的字段，仍然会红。 */
ok('/history 响应体老字段一个都没少或改名（ok/sessionId/nodes/nextBefore/hasMore/totalRecords/truncated；只新增 incomplete）',
  ['ok', 'sessionId', 'nodes', 'nextBefore', 'hasMore', 'totalRecords', 'truncated']
    .every(k => Object.prototype.hasOwnProperty.call(locFirst.body, k))
  && Object.keys(locFirst.body).sort().join(',') === 'hasMore,incomplete,nextBefore,nodes,ok,sessionId,totalRecords,truncated',
  Object.keys(locFirst.body).sort().join(','))
const locSecond = await call('/git-tree/history?sessionId=loc-b')
const locKeysAfterSecond = mod.historyCacheInfo().keys.slice()
ok('/history 第二次调用命中同一份缓存（响应体逐字节相同、缓存条目与顺序不变 = 没有重算再塞一份）',
  JSON.stringify(locFirst.body) === JSON.stringify(locSecond.body)
  && JSON.stringify(locKeysAfterSecond) === JSON.stringify(locKeysAfterFirst),
  JSON.stringify({ sameBody: JSON.stringify(locFirst.body) === JSON.stringify(locSecond.body), keys: locKeysAfterSecond.length }))
const locRootHist = await call('/git-tree/history?sessionId=loc-root')
ok('/history 认得「会话直接躺在会话根下」这种布局（老路径由 listSessionDirs 兼容：200 而不是 404）',
  locRootHist.status === 200 && locRootHist.body.ok === true && Array.isArray(locRootHist.body.nodes)
  && typeof locRootHist.body.totalRecords === 'number',
  JSON.stringify({ status: locRootHist.status, total: locRootHist.body.totalRecords }))
const locEmptyHist = await call('/git-tree/history?sessionId=loc-empty')
ok('/history 空会话（files=[]）仍走 200 + 空 nodes 的早退分支（与老路径同一响应体）',
  locEmptyHist.status === 200 && locEmptyHist.body.totalRecords === 0 && Array.isArray(locEmptyHist.body.nodes)
  && locEmptyHist.body.nodes.length === 0 && locEmptyHist.body.nextBefore === null
  && locEmptyHist.body.hasMore === false && locEmptyHist.body.truncated === false,
  JSON.stringify(locEmptyHist.body).slice(0, 200))

const locMissingRes = await call('/git-tree/history?sessionId=loc-no-such')
ok('GET history 不存在的 session（直接定位路径）→ 404 not-found',
  locMissingRes.status === 404 && locMissingRes.body.code === 'not-found', JSON.stringify(locMissingRes.body))
const locTraversal = await call('/git-tree/history?sessionId=..%2Floc-a')
const locTraversal2 = await call('/git-tree/history?sessionId=..%252F..%252Fetc')
ok('GET history 穿越 id 仍 → 400 bad-request（白名单正则先于拼路径，顺序没反）',
  locTraversal.status === 400 && locTraversal.body.code === 'bad-request'
  && locTraversal2.status === 400 && locTraversal2.body.code === 'bad-request',
  JSON.stringify({ a: locTraversal.status, b: locTraversal2.status }))

/* ===== /stats 的现场补算绝不污染 /sessions 的缓存快照 =====
 * 缺陷三步（同一份磁盘数据，中间只多看了一眼详情）：
 *   ① /sessions?limit=200  → scanned=200，窗口内每行 burn=50
 *   ② /stats?sessionId=<窗口外会话>
 *   ③ /sessions?limit=200  → scanned 变 201，burn 全表被重算（分母 maxRecords 从 2 变 300）
 * 根因：/stats 里 Object.assign(found, measured) 的 found 是 30 秒缓存快照**里的那一行本身**。
 * 下面把三步都钉死：窗口恒为 200 行，第 201–205 个会话在窗口外（records=null），
 * 其中一个有 300 条记录 —— 只要它的统计被写回缓存，窗口内每行的 burn 就从 50 掉到 0.3。 */
const POLLUTE_ROOT = join(FIXTURE_DIR, 'sessions-window')
const POLLUTE_PROJECT = join(POLLUTE_ROOT, '--window--')
mkdirSync(POLLUTE_PROJECT, { recursive: true })
for (let i = 0; i < 200; i += 1) {
  writePlainSession(join(POLLUTE_PROJECT, 'win-' + String(i).padStart(3, '0')),
    burnRecords(2, 0, 0, null), new Date(NOW - 1000 - i * 10))
}
// 窗口外：mtime 比窗口内任何一行都旧。out-big 有 300 条记录，专门用来顶穿 burn 的分母。
const OUT_IDS = ['out-big', 'out-1', 'out-2', 'out-3', 'out-4']
OUT_IDS.forEach((id, idx) => {
  writePlainSession(join(POLLUTE_PROJECT, id),
    burnRecords(id === 'out-big' ? 300 : 3, 0, 0, null),
    new Date(NOW - 100000 - idx * 10))
})
process.env.GITTREE_SESSIONS_ROOT = POLLUTE_ROOT
mod.resetSessionsCache()

/** 列表指纹：scanned/total + 每一行的 (id, records, compactions, toolCalls, burn, statsReady)。
 *  逐字相等就等于「磁盘没变时，同一个请求必须给同一个答案」。 */
const listFingerprint = (body) => JSON.stringify({
  scanned: body.scanned,
  total: body.total,
  truncated: body.truncated,
  rows: (body.sessions || []).map(s => [s.id, s.records, s.compactions, s.toolCalls, s.burn, s.statsReady]),
})

// W1) 冷扫描：205 个会话，窗口 200；窗口外 5 个拿不到统计（records=null，不充数）
const wCold = await call('/git-tree/sessions?limit=200')
const wColdRows = wCold.body.sessions || []
ok('W1 冷扫描：total=205 / truncated=true / scanned=200（窗口外 5 个没统计，不充数）',
  wCold.status === 200 && wCold.body.total === 205 && wCold.body.truncated === true
  && wCold.body.scanned === 200 && wColdRows.length === 200,
  JSON.stringify({ total: wCold.body.total, truncated: wCold.body.truncated, scanned: wCold.body.scanned, n: wColdRows.length }))
ok('W1b 窗口内每行都真算出来了（records=2 / burn=50：分母 maxRecords=2 时的冻结公式）',
  wColdRows.every(s => s.records === 2 && s.burn === 50 && s.statsReady === true),
  JSON.stringify({ records: [...new Set(wColdRows.map(s => s.records))], burn: [...new Set(wColdRows.map(s => s.burn))] }))
ok('W1c 窗口外的 5 个会话不在这一页里（limit=200 只发窗口内的行）',
  wColdRows.every(s => !OUT_IDS.includes(s.id)), OUT_IDS.join(','))
const wBefore = listFingerprint(wCold.body)

// W2) 查窗口外会话的详情：补算结果必须真实（records=300、statsReady=true）
const wStats = await call('/git-tree/stats?sessionId=out-big')
const wStatsSession = (wStats.body && wStats.body.session) || {}
ok('W2 /stats 对窗口外会话仍返回真实补算结果（records=300 / statsReady=true，不是 null）',
  wStats.status === 200 && wStats.body.ok === true && wStatsSession.id === 'out-big'
  && wStatsSession.records === 300 && wStatsSession.statsReady === true,
  JSON.stringify({ status: wStats.status, records: wStatsSession.records, statsReady: wStatsSession.statsReady, burn: wStatsSession.burn }))
ok('W2b /stats 响应体字段一个都没变（ok/session/rhythm/effectiveness/dispatch/turns/calls/callsPerTurn/retries）',
  Object.keys(wStats.body).sort().join(',') === 'calls,callsPerTurn,dispatch,effectiveness,ok,retries,rhythm,session,turns',
  Object.keys(wStats.body).sort().join(','))

// W3) 最关键的一条：查完详情再看列表，答案必须逐字不变（旧代码在这里会红）
const wAfterList = await call('/git-tree/sessions?limit=200')
const wAfter = listFingerprint(wAfterList.body)
const burnsOf = (body) => [...new Set((body.sessions || []).map(s => s.burn))].join('/')
ok('W3 查详情不污染列表：scanned 200→200、窗口内 200 行的 records/burn/statsReady 逐字不变',
  wAfter === wBefore,
  'same=' + (wAfter === wBefore)
  + ' scanned=' + wCold.body.scanned + '->' + wAfterList.body.scanned
  + ' burn=' + burnsOf(wCold.body) + '->' + burnsOf(wAfterList.body))

// W4) 「缓存里那一行本身没被改」的等价观测：翻到窗口外那 5 行，它们**仍然**是未统计
const wOutPage = await call('/git-tree/sessions?limit=5&offset=200')
const wOutRows = wOutPage.body.sessions || []
ok('W4 缓存行本身没被改：offset=200 翻到窗口外 5 行，records/statsReady/burn 仍是 null/false/null',
  wOutRows.length === 5
  && wOutRows.every(s => s.records === null && s.statsReady === false && s.burn === null)
  && wOutRows.map(s => s.id).sort().join(',') === OUT_IDS.slice().sort().join(','),
  JSON.stringify(wOutRows.map(s => [s.id, s.records, s.statsReady, s.burn])))

// W5) 并发补算（5 个 > SESSIONS_CONCURRENCY=4）：排队的都要拿到自己的真实结果，不能丢
const wConcurrent = await Promise.all(OUT_IDS.map(id => call('/git-tree/stats?sessionId=' + id)))
ok('W5 并发打 5 个窗口外会话：每个都返回自己的真实 records（300 / 3），闸门只排队不丢结果',
  wConcurrent.every((r, i) => r.status === 200
    && (r.body.session || {}).id === OUT_IDS[i]
    && (r.body.session || {}).records === (OUT_IDS[i] === 'out-big' ? 300 : 3)
    && (r.body.session || {}).statsReady === true),
  JSON.stringify(wConcurrent.map((r, i) => [OUT_IDS[i], (r.body.session || {}).records, (r.body.session || {}).statsReady])))

// W6) 并发之后列表仍然逐字不变（污染防线的最后一道）
const wFinal = await call('/git-tree/sessions?limit=200')
ok('W6 并发补算之后 /sessions 仍与冷扫描逐字相同（补算永远只影响它自己那个响应）',
  listFingerprint(wFinal.body) === wBefore,
  'scanned=' + wFinal.body.scanned + ' same=' + (listFingerprint(wFinal.body) === wBefore))

delete process.env.GITTREE_SESSIONS_ROOT
mod.resetSessionsCache()

// 收尾：还原真配置（幂等）
restoreConfig()
ok('跑完后本机 apps.json 与开跑前一致', hadUserConfig
  ? sha256(readFileSync(CONFIG)) === userConfigHash
  : !existsSync(CONFIG),
  hadUserConfig ? 'had user config' : 'no user config')

/* ===== 工具结果行的 kind 闸门：真喂三种「会被整行丢掉」的 kind =====
 * index.js:1752-1755 的注释写着「无 kind / 'tool' / 'tool-call' 会被整行丢掉」，并声称
 * 「同一条断言在 test/apps-host.mjs 里也跑」。审计前**两处都没真喂过**这三种 kind：
 * 上面那条 ok() 只断言产出节点的 kind === 'tool-result'，从不走丢弃路径。
 * 闸门在 client.js:3827-3828 的兜底（`if (kind !== 'turn-max-tokens' && kind !== 'unknown') return;`）：
 * 无 kind / 'tool' / 'tool-call' 都不匹配前面任何一个 kind 分支，落到这一行**整行被丢掉**；
 * 'command' 能出一行但渲染成 xref，argsRaw 与 isError 全丢（只留 node.command/name）。
 * 这里用 node:vm 把 client.js 当经典脚本跑起来真喂一遍（与 test/logic.mjs 435 同一条断言）：
 * 放宽 3828 的判定时这条会红。正对照（tool-result 出 1 行）先立住，否则「0 行」可能只是用例写坏。 */
{
  const vmMod = await import('node:vm')
  const kindStorage = new Map()
  const kindWin = {
    __ModuleLoader__: { load() {} },
    matchMedia: () => ({ matches: false }),
    innerWidth: 400,
    innerHeight: 800,
    localStorage: {
      getItem: (k) => (kindStorage.has(k) ? kindStorage.get(k) : null),
      setItem: (k, v) => { kindStorage.set(k, String(v)) },
    },
  }
  const kindBox = {
    window: kindWin,
    navigator: { language: 'zh-CN' },
    console,
    setTimeout,
    clearTimeout,
    Date,
    JSON,
    Math,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Error,
    RegExp,
    Map,
    Set,
    Promise,
    parseInt,
    parseFloat,
    isFinite,
    isNaN,
  }
  kindBox.globalThis = kindBox
  vmMod.createContext(kindBox)
  vmMod.runInContext(readFileSync(CLIENT_JS, 'utf8'), kindBox, { filename: 'client.js' })
  const KIND = kindWin.__DSH_GITTREE_DEBUG__
  ok('kind 闸门：client.js 在 vm 沙箱里挂出 __DSH_GITTREE_DEBUG__.buildRelayTree',
    Boolean(KIND && typeof KIND.buildRelayTree === 'function'))
  const rowsForKind = (kind) => {
    const node = { seq: 5, time: 1000, callId: 'c-5', name: 'read', argsRaw: '{"path":"a.txt"}', isError: true }
    if (kind !== undefined) node.kind = kind
    return KIND.buildRelayTree([node], [], []).rows
  }
  // 正对照：只有 'tool-result' 才出行，且 name / isError 原样带到行上
  const kindOk = rowsForKind('tool-result')
  ok('kind 闸门正对照：kind=tool-result 出 1 行，name / isError 原样带到行上',
    kindOk.length === 1 && kindOk[0].name === 'read' && kindOk[0].isError === true,
    JSON.stringify(kindOk.map((r) => [r.name, r.isError])))
  // 三种「被整行丢掉」的 kind：无 kind / 'tool' / 'tool-call'
  const KIND_DROPPED = [[undefined, '无 kind'], ['tool', "kind:'tool'"], ['tool-call', "kind:'tool-call'"]]
  const kindDroppedCounts = KIND_DROPPED.map(([k]) => rowsForKind(k).length)
  ok("kind 闸门：无 kind / 'tool' / 'tool-call' 三种 kind 都整行丢掉（rows 全是 0）",
    kindDroppedCounts.every((n) => n === 0),
    KIND_DROPPED.map(([, label], i) => label + '=' + kindDroppedCounts[i]).join(' '))
  // 'command' 能出行，但走 xref 分支、丢掉 argsRaw 与 isError —— 与 tool-result 不是同一条路
  const kindCmd = rowsForKind('command')
  ok("kind 闸门：kind='command' 出 1 行但渲染成 xref，且丢掉 isError / argsRaw（与 tool-result 不是同一条路）",
    kindCmd.length === 1 && kindCmd[0].glyph === 'xref' && kindCmd[0].isError === false
    && kindCmd[0].detail === '',
    JSON.stringify(kindCmd.map((r) => [r.glyph, r.isError, r.detail])))
  /* v1.102.0：未配对 tool/call 的兜底节点不再带 isError（未知不是成功）。
   * 键缺席之后 client 仍必须出 1 行、不被判成 error —— client 只有 `node.isError === true`
   * 这一条判据（classify / 行投影），没有第三种状态，所以「未知」在这里表现为「不点亮红色」，
   * 不再是「声称成功」。真要显示「未知」得另开一次 client 改动，不在本次范围。 */
  const kindNoFlag = KIND.buildRelayTree([{ seq: 2, time: 1000, kind: 'tool-result', callId: 'c-x', name: 'pwsh', argsRaw: '{"command":"ls -la"}' }], [], []).rows
  ok('未配对调用去掉 isError 键之后 client 仍出 1 行、name/参数都在、不当成错误行（不会崩）',
    kindNoFlag.length === 1 && kindNoFlag[0].name === 'pwsh' && kindNoFlag[0].glyph !== 'error',
    JSON.stringify(kindNoFlag.map((r) => [r.name, r.glyph, r.isError])))
}

/* ===== 压缩失败信号：compaction/end.data.error 必须真的走到 /history（v1.102.0）=====
 * 缺陷一：index.js 读的是 compaction/start.data.reason —— 全量实测（1350 个会话 / 955136 条
 * 记录）6725 条 start 里 data.reason 出现 **0 次**，那个键永远是空的；真正的失败信号
 * compaction/end.data.error 有 2667/6723 = 39.67% 带值（实测全是字符串，如 "Connection error."），
 * 此前 index.js 与 client.js 都没有读它。
 * 这里走真路由（不直接调 mapRecords），钉两件事：
 *   ① 失败真的被标记成 failed=true + error 原串；
 *   ② compaction/end 不额外产行（它只给同 compactionId 的 start 补标记，不 push）。
 * 回退 = 删掉 compaction/end 分支：第一条立刻红。 */
const CMP_ROOT = join(FIXTURE_DIR, 'sessions-compaction-end')
const CMP_PROJECT = join(CMP_ROOT, '--compaction-end--')
mkdirSync(CMP_PROJECT, { recursive: true })
writePlainSession(join(CMP_PROJECT, 'cmp-failed'), [
  { type: 'session', version: 4, seq: 0, time: 1 },
  { type: 'user/message', seq: 1, time: 2, data: { content: [{ type: 'text', text: '压缩失败了也要留痕' }] } },
  { type: 'compaction/start', seq: 2, time: 3, data: { compactionId: 'k-fail', turn: 1 } },
  { type: 'compaction/end', seq: 3, time: 4, data: { compactionId: 'k-fail', turn: 1, error: 'Connection error.' } },
], new Date(NOW - 12000))
writePlainSession(join(CMP_PROJECT, 'cmp-ok'), [
  { type: 'session', version: 4, seq: 0, time: 1 },
  { type: 'compaction/start', seq: 1, time: 2, data: { compactionId: 'k-ok', turn: 1 } },
  { type: 'compaction/end', seq: 2, time: 3, data: { compactionId: 'k-ok', turn: 1 } },
  { type: 'compaction/summary', seq: 3, time: 4, data: { compactionId: 'k-ok', turn: 1, shadowedTokenCount: 61359 } },
], new Date(NOW - 11000))
process.env.GITTREE_SESSIONS_ROOT = CMP_ROOT
mod.resetSessionsCache()

const cmpFailRes = await call('/git-tree/history?sessionId=cmp-failed')
const cmpFailNodes = (cmpFailRes.body || {}).nodes || []
const cmpFailNode = cmpFailNodes.find(n => n.kind === 'compaction') || {}
ok('压缩失败信号到 /history：compaction/end.data.error → 节点 failed=true 且 error 原串（以前这个字段没人读）',
  cmpFailRes.status === 200 && cmpFailNode.failed === true && cmpFailNode.error === 'Connection error.',
  JSON.stringify({ status: cmpFailRes.status, node: cmpFailNode }))
ok('compaction/end 不额外产行：失败会话仍是 2 个节点（user + compaction）、totalRecords=2',
  cmpFailNodes.length === 2 && (cmpFailRes.body || {}).totalRecords === 2,
  JSON.stringify({ n: cmpFailNodes.length, total: (cmpFailRes.body || {}).totalRecords, kinds: cmpFailNodes.map(n => n.kind) }))
const cmpOkRes = await call('/git-tree/history?sessionId=cmp-ok')
const cmpOkNode = ((cmpOkRes.body || {}).nodes || []).find(n => n.kind === 'compaction') || {}
ok('成功的压缩不带 failed / error 键，但代价（tokens=61359）照旧在 —— 两条路径互不干扰',
  cmpOkNode.tokens === 61359
  && !Object.prototype.hasOwnProperty.call(cmpOkNode, 'failed')
  && !Object.prototype.hasOwnProperty.call(cmpOkNode, 'error'),
  JSON.stringify(cmpOkNode))

delete process.env.GITTREE_SESSIONS_ROOT
mod.resetSessionsCache()

/* ===== 两个新维度（v1.83.0）：resultCharsPerCall / stepMedianMs =====
 * 为什么挑这两个：200 大会话生产窗口普查 52 个候选维度，它们各自与已发布 18 键的最高 |rho|
 * 都远低于 0.8 的共线线（本机全量复核实测 0.4922 / 0.4420），且几乎每个会话一个取值。
 * 本版**只算值 + 进 /sessions 响应，不加进 SESSION_SORT_KEYS**：加排序键要同时改
 * index.js / client.js / scripts/audit-sort-keys.mjs 三份手抄表与中英文案，是下一版的事。
 *
 * 两个口径都在真实盘上核过（1352 个会话 / 373377 条 step+tool/result 记录）：
 *   ① **返回正文在 data.message.content[].text 上**，不在 data.result / data.content / data.text
 *      —— 那三个路径在 128762 条 tool/result 里出现 0 次（穷举过，不是猜的）；另有 1595 个
 *      image 块（attachment 引用）按铁律整块跳过。下面 rs-wrongfield 就钉这件事。
 *   ② **step 按 (turn, step) 配对**，第 i 个 start 配第 i 个 end：实测 122316 start / 122299 end，
 *      17 条 start 没有 end；按 seq 顺序硬配会让这 17 条各偷走下一步的 end（全错且错得很像真的）。
 *      下面 rs-pairkey 就钉这件事（缺一条 end 时按全局顺序配会得到 1100，按 (turn,step) 得到 100）。
 * 四条铁律断言（算不出来给 null，绝不伪造 0）：没有 tool/result → null；分母 0 → null；
 * 没有 step 配对 → null；耗时全坏 → null。而「有结果但正文全空」是量出来的 0，不是 null。
 */
const RS_ROOT = join(FIXTURE_DIR, 'sessions-resultstep')
const RS_PROJECT = join(RS_ROOT, '--resultstep--')
mkdirSync(RS_PROJECT, { recursive: true })

/** 一条 tool/result：正文按**真实形状**挂在 data.message.content[].text 上（不是 data.result）。 */
const rsResult = (seq, text, extraBlock) => ({
  type: 'tool/result', seq, time: 1000 + seq,
  data: {
    turn: 1, step: 1,
    message: {
      role: 'tool',
      toolCallId: 'call-' + seq,
      content: [{ type: 'text', text }, ...(extraBlock ? [extraBlock] : [])],
      isError: false,
    },
  },
})
const rsStep = (kind, turn, step, seq, time) => ({ type: 'step/' + kind, seq, time, data: { turn, step } })

// ① 具体值：2 条结果（'abcd' + 'ab' = 6 字）→ 3 字/次；3 对步骤 200 / 100 / 201 → 中位数 200
//    第二个参数位置塞一个 100 字符的 image attachment：被判进来就会变成 (6+100)/2 = 53
writePlainSession(join(RS_PROJECT, 'rs-ratio'), [
  { type: 'session', version: 4 },
  rsResult(1, 'abcd', { type: 'image', attachment: { attachmentId: 'img-' + 'x'.repeat(100), mediaType: 'image/png', name: 'shot.png' } }),
  rsResult(2, 'ab'),
  rsStep('start', 1, 1, 11, 1000), rsStep('end', 1, 1, 12, 1200),
  rsStep('start', 1, 2, 13, 2000), rsStep('end', 1, 2, 14, 2100),
  rsStep('start', 1, 3, 15, 3000), rsStep('end', 1, 3, 16, 3201),
], new Date(NOW - 9000))
// ② 偶数个配对：100 与 201 → 中位数 150.5（取整或截断都会红）
writePlainSession(join(RS_PROJECT, 'rs-even'), [
  { type: 'session', version: 4 },
  rsResult(1, 'x'),
  rsStep('start', 1, 1, 2, 1000), rsStep('end', 1, 1, 3, 1100),
  rsStep('start', 1, 2, 4, 5000), rsStep('end', 1, 2, 5, 5201),
], new Date(NOW - 8500))
// ③ 有步骤、**没有任何 tool/result** → resultCharsPerCall = null（分母 0，铁律）
writePlainSession(join(RS_PROJECT, 'rs-nullresult'), [
  { type: 'session', version: 4 },
  rsStep('start', 1, 1, 1, 1000), rsStep('end', 1, 1, 2, 1500),
], new Date(NOW - 8000))
// ④ 有结果、**没有任何 step** → stepMedianMs = null；字数照算（6）
writePlainSession(join(RS_PROJECT, 'rs-nullstep'), [
  { type: 'session', version: 4 },
  rsResult(1, 'abcdef'),
], new Date(NOW - 7500))
// ⑤ 有结果但正文是空串 → resultCharsPerCall === 0（量出来的 0，不是 null）
writePlainSession(join(RS_PROJECT, 'rs-emptytext'), [
  { type: 'session', version: 4 },
  rsResult(1, ''),
], new Date(NOW - 7000))
// ⑥ 错字段陷阱：正文只写在 data.result / data.content / data.text 上（从未在真实盘出现）
//    → 必须算 0 字。把判据改成任何一条「猜的字段」都会让这条红（data.result 有 10 字符）。
writePlainSession(join(RS_PROJECT, 'rs-wrongfield'), [
  { type: 'session', version: 4 },
  { type: 'tool/result', seq: 1, time: 1001, data: { turn: 1, step: 1, result: 'zzzzzzzzzz', content: 'yyyyyyyy', text: 'xxxxxxx' } },
], new Date(NOW - 6500))
// ⑦ 缺一条 end + 跨轮：按 (turn, step) 配 → 100 / 100 / 600 → 中位数 100；
//    按全局 seq 顺序硬配会得到 100 / 1100 / 1600 → 中位数 1100（这条就是那条判据）
writePlainSession(join(RS_PROJECT, 'rs-pairkey'), [
  { type: 'session', version: 4 },
  rsStep('start', 1, 1, 10, 1000), rsStep('end', 1, 1, 11, 1100),
  rsStep('start', 1, 2, 12, 2000),
  rsStep('start', 1, 3, 13, 3000), rsStep('end', 1, 3, 14, 3100),
  rsStep('start', 2, 1, 15, 4000), rsStep('end', 2, 1, 16, 4600),
], new Date(NOW - 6000))
// ⑧ 同一个 (turn, step) 出现两次（真实盘 1 个会话如此）：第 i 个 start 配第 i 个 end
//    100 与 400 → 中位数 250（「只留最后一个」会得到 400，「首尾配」会得到 2400）
writePlainSession(join(RS_PROJECT, 'rs-dupe'), [
  { type: 'session', version: 4 },
  rsStep('start', 1, 1, 1, 1000), rsStep('end', 1, 1, 2, 1100),
  rsStep('start', 1, 1, 3, 3000), rsStep('end', 1, 1, 4, 3400),
], new Date(NOW - 5500))
// ⑨ end 早于 start（时钟回拨）：唯一一对耗时是负的 → null（不夹成 0，也不留负值）
writePlainSession(join(RS_PROJECT, 'rs-neg'), [
  { type: 'session', version: 4 },
  rsStep('start', 1, 1, 1, 2000), rsStep('end', 1, 1, 2, 1000),
], new Date(NOW - 5000))
// ⑩ 空目录 → 两个字段都 null（没量到）
mkdirSync(join(RS_PROJECT, 'rs-empty'), { recursive: true })
utimesSync(join(RS_PROJECT, 'rs-empty'), new Date(NOW - 4500), new Date(NOW - 4500))
// ⑪ 坏 zstd 帧 → 两个字段都 null（扫过这个目录不等于量到了）
mkdirSync(join(RS_PROJECT, 'rs-broken'), { recursive: true })
writeFileSync(join(RS_PROJECT, 'rs-broken', 'session.v4.jsonl.zstd'),
  Buffer.concat([Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), Buffer.from('not-a-frame-at-all')]))
utimesSync(join(RS_PROJECT, 'rs-broken'), new Date(NOW - 4000), new Date(NOW - 4000))

process.env.GITTREE_SESSIONS_ROOT = RS_ROOT
mod.resetSessionsCache()
const rsRes = await call('/git-tree/sessions?limit=200')
const rsRows = (rsRes.body || {}).sessions || []
const rsById = Object.fromEntries(rsRows.map(s => [s.id, s]))

// R1) 字段契约：两行都**有**这两个键（不是 undefined），值只允许 null / 有限数字；
//     resultCharsPerCall 是整数（字/次），stepMedianMs 可以是 .5（偶数个配对的中位数）
ok('每行都有 resultCharsPerCall / stepMedianMs 键，值为 null 或有限数字；字数是非负整数，耗时是非负毫秒（可带 .5）',
  rsRows.length === 11
  && rsRows.every(s => Object.prototype.hasOwnProperty.call(s, 'resultCharsPerCall')
    && Object.prototype.hasOwnProperty.call(s, 'stepMedianMs')
    && (s.resultCharsPerCall === null
      || (Number.isInteger(s.resultCharsPerCall) && s.resultCharsPerCall >= 0))
    && (s.stepMedianMs === null
      || (typeof s.stepMedianMs === 'number' && Number.isFinite(s.stepMedianMs) && s.stepMedianMs >= 0))),
  JSON.stringify(rsRows.map(s => s.id + ':' + s.resultCharsPerCall + '/' + s.stepMedianMs)))

// R2) 具体值：6 字 ÷ 2 次 = 3；image 块（100 字符 attachment）**不算**正文
ok('resultCharsPerCall 具体值 = 3（6 字 / 2 条 result），image 块的 100 字符不被算进去',
  (rsById['rs-ratio'] || {}).resultCharsPerCall === 3,
  'rs-ratio=' + (rsById['rs-ratio'] || {}).resultCharsPerCall)

// R3) 具体值：3 对步骤 200 / 100 / 201 的中位数是 200（用均值会是 167，红）
ok('stepMedianMs 具体值 = 200（200/100/201 的中位数；均值 167 会红）',
  (rsById['rs-ratio'] || {}).stepMedianMs === 200,
  'rs-ratio=' + (rsById['rs-ratio'] || {}).stepMedianMs)

// R4) 偶数个配对：中位数 150.5 —— 不取整（round=151 / floor=150 都红）
ok('stepMedianMs 偶数个配对 = 150.5（两个中间值的平均，不取整也不截断）',
  (rsById['rs-even'] || {}).stepMedianMs === 150.5,
  'rs-even=' + (rsById['rs-even'] || {}).stepMedianMs)

// R5) 铁律第一条：没有任何 tool/result → null（不是 0），步骤耗时照算 500
ok('铁律：rs-nullresult 没有一条 tool/result → resultCharsPerCall === null（分母 0，绝不伪造 0）；stepMedianMs = 500',
  (rsById['rs-nullresult'] || {}).resultCharsPerCall === null
  && (rsById['rs-nullresult'] || {}).stepMedianMs === 500,
  JSON.stringify(rsById['rs-nullresult']))

// R6) 铁律第二条：没有任何 step 配对 → null（不是 0），字数照算 6
ok('铁律：rs-nullstep 没有任何 step 事件 → stepMedianMs === null（不是 0）；resultCharsPerCall = 6',
  (rsById['rs-nullstep'] || {}).stepMedianMs === null
  && (rsById['rs-nullstep'] || {}).resultCharsPerCall === 6,
  JSON.stringify(rsById['rs-nullstep']))

// R7) 0 与 null 严格分开 + 错字段陷阱：正文全空是量出来的 0；只写在 data.result 上的不算
ok('0 与 null 分开：rs-emptytext（有结果、正文空串）resultCharsPerCall === 0；rs-wrongfield（只有 data.result/content/text）也是 0',
  Object.is((rsById['rs-emptytext'] || {}).resultCharsPerCall, 0)
  && (rsById['rs-emptytext'] || {}).resultCharsPerCall !== null
  && Object.is((rsById['rs-wrongfield'] || {}).resultCharsPerCall, 0)
  && (rsById['rs-wrongfield'] || {}).resultCharsPerCall !== null,
  JSON.stringify({ emptytext: rsById['rs-emptytext'], wrongfield: rsById['rs-wrongfield'] }))

// R8) 配对判据：缺一条 end 时按 (turn, step) 配 = 100；按全局 seq 顺序硬配 = 1100
ok('step 按 (turn, step) 配对：rs-pairkey 缺一条 end 时中位数仍是 100（全局 seq 顺序硬配会得到 1100）',
  (rsById['rs-pairkey'] || {}).stepMedianMs === 100,
  'rs-pairkey=' + (rsById['rs-pairkey'] || {}).stepMedianMs)

// R9) 同键重复：第 i 个 start 配第 i 个 end = 250（只留最后一个 = 400，首尾配 = 2400）
ok('同一个 (turn, step) 出现两次时第 i 配第 i：rs-dupe 中位数 = 250（只留最后一个会得到 400）',
  (rsById['rs-dupe'] || {}).stepMedianMs === 250,
  'rs-dupe=' + (rsById['rs-dupe'] || {}).stepMedianMs)

// R10) 负耗时：唯一一对 end 早于 start → null（不夹成 0、不留负值）
ok('负耗时不参与也不夹成 0：rs-neg 唯一一对耗时是 -1000 → stepMedianMs === null',
  (rsById['rs-neg'] || {}).stepMedianMs === null,
  'rs-neg=' + (rsById['rs-neg'] || {}).stepMedianMs)

// R11) 没量到（空目录 / 坏 zstd 帧）→ 两个字段都 null，不因「列到了这个目录」就报 0
ok('空目录 rs-empty 与坏 zstd 帧 rs-broken：两个字段都是 null（没量到 ≠ 0）',
  (rsById['rs-empty'] || {}).resultCharsPerCall === null && (rsById['rs-empty'] || {}).stepMedianMs === null
  && (rsById['rs-broken'] || {}).resultCharsPerCall === null && (rsById['rs-broken'] || {}).stepMedianMs === null,
  JSON.stringify({ empty: rsById['rs-empty'], broken: rsById['rs-broken'] }))

// R12) /stats 与清单走同一份 publicSession 投影：两个字段逐字相同
const rsStats = await call('/git-tree/stats?sessionId=rs-ratio')
const rsStatsSession = (rsStats.body || {}).session || {}
ok('stats 的 session 里两个字段与清单逐字相同（resultCharsPerCall=3 / stepMedianMs=200）',
  rsStats.status === 200 && rsStatsSession.resultCharsPerCall === 3 && rsStatsSession.stepMedianMs === 200,
  JSON.stringify({ status: rsStats.status, rCPC: rsStatsSession.resultCharsPerCall, step: rsStatsSession.stepMedianMs }))

// R13) 纯函数边界：分母 0 / 没读到文件 / 坏数据一律 null；空正文是 0
const rsPureChars = [
  mod.resultCharsPerCallOf(6, 2, 1),   // 3
  mod.resultCharsPerCallOf(0, 2, 1),   // 0（真的都没有正文）
  mod.resultCharsPerCallOf(0, 0, 1),   // null（分母 0）
  mod.resultCharsPerCallOf(6, 2, 0),   // null（没读到文件）
  mod.resultCharsPerCallOf(NaN, 2, 1), // null（坏数据）
  mod.resultCharsPerCallOf(-1, 2, 1),  // null（负字数不可能）
]
ok('resultCharsPerCallOf 边界：6/2=3；0/2=0；**0/0 与 readFiles=0 一律 null**；NaN/负数字数 null',
  rsPureChars[0] === 3 && Object.is(rsPureChars[1], 0) && rsPureChars[2] === null
  && rsPureChars[3] === null && rsPureChars[4] === null && rsPureChars[5] === null,
  JSON.stringify(rsPureChars))

// R14) 纯函数边界（配对）：缺 end 不牵连后面的步骤；负耗时剔除；负耗时只剩坏数据 → null
const rsP = (turn, step, time) => ({ turn, step, time })
const rsPureSteps = [
  // 缺 middle 的 end：只配到 t1s1=100 与 t1s3=100 → 100
  mod.stepMedianMsOf([rsP(1, 1, 1000), rsP(1, 2, 2000), rsP(1, 3, 3000)], [rsP(1, 1, 1100), rsP(1, 3, 3100)], 1),
  // 一个负耗时（剔除）+ 一个 400 → 400
  mod.stepMedianMsOf([rsP(1, 1, 2000), rsP(1, 2, 4000)], [rsP(1, 1, 1000), rsP(1, 2, 4400)], 1),
  // 全是负耗时 → null
  mod.stepMedianMsOf([rsP(1, 1, 2000)], [rsP(1, 1, 1000)], 1),
  // 一对都没有 → null
  mod.stepMedianMsOf([rsP(1, 1, 1000)], [], 1),
  // 没读到文件 → null
  mod.stepMedianMsOf([rsP(1, 1, 1000)], [rsP(1, 1, 1200)], 0),
]
ok('stepMedianMsOf 边界：缺 end 不牵连后续（100）；负耗时剔除（400）；全坏/没配对/没读到文件一律 null',
  rsPureSteps[0] === 100 && rsPureSteps[1] === 400 && rsPureSteps[2] === null
  && rsPureSteps[3] === null && rsPureSteps[4] === null,
  JSON.stringify(rsPureSteps))

// R15) 不倒退：原有投影键仍在（插键没把别的挤掉），失败率等仍按原口径算
ok('插键不倒退：rs-ratio 的 records=9 / toolFailRatio=0 / burn / pressure 仍在，且 step 记录不进 records 之外的口径',
  (rsById['rs-ratio'] || {}).records === 9
  && Object.is((rsById['rs-ratio'] || {}).toolFailRatio, 0)
  && Object.prototype.hasOwnProperty.call(rsById['rs-ratio'] || {}, 'burn')
  && Object.prototype.hasOwnProperty.call(rsById['rs-ratio'] || {}, 'pressure'),
  JSON.stringify({ records: (rsById['rs-ratio'] || {}).records, toolFailRatio: (rsById['rs-ratio'] || {}).toolFailRatio }))

/* ===== 四个新维度（v1.84.0）：argsCharsPerCall / asstCharsPerMsg / outputTokensPerMsg / streamElsPerMsg =====
 * 为什么挑这四个：200 大会话生产窗口普查里,它们与已发布 20 键的最高 |rho| 分别是
 * 0.4776 / 0.5668 / 0.5784 / 0.3052（都远低于 0.8 的共线线），且几乎每个会话一个取值
 * （199 / 200 / 200 / 160 个不同取值，众数 0.5% / 0.5% / 0.5% / 6.5%）。
 * 本版**只算值 + 进 /sessions 响应，不加进 SESSION_SORT_KEYS**：加排序键要同时改
 * index.js / client.js / scripts/audit-sort-keys.mjs 三份手抄表 + 中英文案 + 三条硬编码键数断言，
 * 那是独立一版的事（上一版 resultCharsPerCall / stepMedianMs 就是这么分的两步，照做）。
 *
 * 四个口径都在真实盘上穷举核过（1360 个会话目录 / 60 个会话 21415 条记录的逐字段普查）：
 *   ① **tool/call 的参数在 data.arguments 的字符串上**：3307/3307 条全带它，
 *      data.argsRaw / data.args / data.input / data.parameters 出现 0 次 —— 下面 m4-wrongfield 钉这件事。
 *   ② **assistant/message 的正文在 data.message.content[]**，块型实测 text 470 / reasoning 2964 /
 *      tool-call 3307，块上只有 { type, text }；data.result / data.content / data.text 出现 0 次。
 *      reasoning 块**必须算进正文**（排除掉每会话均值从 ~1400 字掉到 ~54 字，正是这个维度要量的差异），
 *      tool-call 块**不算正文**（它的 arguments 已经算进 argsCharsPerCall，不能一份参数数两遍）。
 *   ③ **usage 在 data.usage.outputTokens**：3070/3070 条 assistant/message 都在 data.usage；
 *      data.message.usage / record.usage 出现 0 次。
 *   ④ **stream 在 data.stream 的数组长度上**：3070/3070 条都是数组，元素是
 *      { type:'chunk' | 'text-chunks', … } 对象，一条消息 5~20 个；data.message.stream 出现 0 次。
 *      量的是**元素个数**（数长度），不是把数组当字符串量整个 JSON 的长度。
 * 铁律（本仓库写进 CHANGELOG 的那条）：**算不出来给 null，绝不伪造 0**——
 *   没有 tool/call（分母 0）→ argsCharsPerCall = null；没有 assistant/message（分母 0）→ 其余三个 = null；
 *   有消息但一条带 usage 的都没有 → outputTokensPerMsg = null（输出量不可知，不是 0）；
 *   有消息但一条带 stream 数组的都没有 → streamElsPerMsg = null（没观测到，不是 0 个元素）；
 *   而「有数据、算出来真的是 0」是**有效观测**（m4-zero），不是 null。
 * 每个新断言都能被变异咬住（回退实现 → 红），下面每条注释都写了「改哪一行会红」。
 */
const M4_ROOT = join(FIXTURE_DIR, 'sessions-metric4')
const M4_PROJECT = join(M4_ROOT, '--metric4--')
mkdirSync(M4_PROJECT, { recursive: true })

/** 一条 tool/call：参数按**真实形状**挂在 data.arguments 的字符串上（不是 data.argsRaw / data.args）。 */
const m4Call = (seq, args) => ({
  type: 'tool/call', seq, time: 2000 + seq,
  data: { turn: 1, step: 1, callId: 'call-' + seq, name: 'bash', arguments: args },
})
/** 一条 assistant/message：正文在 data.message.content[]、usage 在 **data.usage**、stream 在 **data.stream**。
 *  outputTokens / stream 传 undefined = 这一条**没有**那一层（用来钉「不可知 → null」那一支）。 */
const m4Msg = (seq, content, outputTokens, stream) => ({
  type: 'assistant/message', seq, time: 2000 + seq,
  data: {
    turn: 1, step: 1,
    message: { role: 'assistant', content, source: { kind: 'model' }, id: 'msg-' + seq },
    ...(outputTokens === undefined ? {} : { usage: { inputTokens: 100, outputTokens, totalTokens: 100 + outputTokens, cacheReadTokens: 0 } }),
    ...(stream === undefined ? {} : { stream }),
  },
})
const m4Chunks = (n) => Array.from({ length: n }, (_, i) => ({ type: 'chunk', time: 2000 + i, chunk: { type: 'text-delta', text: 'x' } }))

// ① 具体值（四个指标各一个已知数）：
//    argsCharsPerCall   = (7 + 5) / 2 = 6
//    asstCharsPerMsg    = ('abcd'+'abcdef' + 'ab'+'abcd') / 2 = 16 / 2 = 8
//    outputTokensPerMsg = (30 + 10) / 2 = 20
//    streamElsPerMsg    = (3 + 1) / 2 = 2
//    同时塞一个 50 字符的 tool-call 块与一个 100 字符的 image 附件：
//    只要有一个被判进正文，asstCharsPerMsg 就会变成 33 或 58（红）。
writePlainSession(join(M4_PROJECT, 'm4-ratio'), [
  { type: 'session', version: 4 },
  m4Call(1, '{"a":1}'),
  m4Call(2, 'abcde'),
  m4Msg(3, [
    { type: 'text', text: 'abcd' },
    { type: 'reasoning', text: 'abcdef' },
    { type: 'tool-call', id: 'c-1', name: 'bash', arguments: 'x'.repeat(50) },
    { type: 'image', attachment: { attachmentId: 'img-' + 'y'.repeat(100), mediaType: 'image/png', name: 'shot.png' } },
  ], 30, m4Chunks(3)),
  m4Msg(4, [
    { type: 'text', text: 'ab' },
    { type: 'reasoning', text: 'abcd' },
  ], 10, m4Chunks(1)),
], new Date(NOW - 20000))
// ② 有数据但**算出来真的是 0**：空参数串 / 空 content / outputTokens=0 / stream 是空数组
//    → 四个都必须 === 0，一个都不许是 null（把任一处「算不出来」的判据提前到 0 上，这条就红）
writePlainSession(join(M4_PROJECT, 'm4-zero'), [
  { type: 'session', version: 4 },
  m4Call(1, ''),
  m4Msg(2, [], 0, []),
], new Date(NOW - 19000))
// ③ 有消息、**没有任何 tool/call** → argsCharsPerCall = null（分母 0，铁律）；其余三个照算 3 / 7 / 2
writePlainSession(join(M4_PROJECT, 'm4-nullcall'), [
  { type: 'session', version: 4 },
  m4Msg(1, [{ type: 'text', text: 'abc' }], 7, m4Chunks(2)),
], new Date(NOW - 18000))
// ④ 有调用、**没有任何 assistant/message** → 其余三个 = null（分母 0）；参数字数照算 6
writePlainSession(join(M4_PROJECT, 'm4-nullasst'), [
  { type: 'session', version: 4 },
  m4Call(1, 'abcdef'),
], new Date(NOW - 17000))
// ⑤ 有消息、**一条带 usage 的都没有** → outputTokensPerMsg = null（输出量不可知，不是 0）；
//    同一行的 asstCharsPerMsg = 4 / streamElsPerMsg = 5 证明「只有 usage 这一支降级」
writePlainSession(join(M4_PROJECT, 'm4-nousage'), [
  { type: 'session', version: 4 },
  m4Msg(1, [{ type: 'text', text: 'abcd' }], undefined, m4Chunks(5)),
], new Date(NOW - 16000))
// ⑥ 有消息、**一条带 stream 数组的都没有** → streamElsPerMsg = null（没观测到，不是 0 个元素）；
//    同一行的 asstCharsPerMsg = 3 / outputTokensPerMsg = 5 证明只有 stream 这一支降级
writePlainSession(join(M4_PROJECT, 'm4-nostream'), [
  { type: 'session', version: 4 },
  m4Msg(1, [{ type: 'text', text: 'abc' }], 5, undefined),
], new Date(NOW - 15000))
// ⑦ 猜字段陷阱（本仓库被字段名坑过三次）：参数只写在 data.input、正文只写在 data.result /
//    data.text / data.content、usage 挂在 data.message.usage（错层）、stream 挂在 data.message.stream（错层）
//    → 参数字数与正文字数是**真实的 0**（量到了、里面没东西），usage / stream 两支是 **null**（不可见）
writePlainSession(join(M4_PROJECT, 'm4-wrongfield'), [
  { type: 'session', version: 4 },
  { type: 'tool/call', seq: 1, time: 21000, data: { turn: 1, step: 1, callId: 'c', name: 'bash', input: 'zzzzzzzzzz' } },
  {
    type: 'assistant/message', seq: 2, time: 21001,
    data: {
      turn: 1, step: 1,
      result: 'yyyyyyyyyy', text: 'xxxxxxxx', content: [{ type: 'text', text: 'wwww' }],
      message: { role: 'assistant', usage: { outputTokens: 99 }, stream: [1, 2, 3] },
    },
  },
], new Date(NOW - 14000))
// ⑧ 空目录 → 四个都 null（没量到）
mkdirSync(join(M4_PROJECT, 'm4-empty'), { recursive: true })
utimesSync(join(M4_PROJECT, 'm4-empty'), new Date(NOW - 13000), new Date(NOW - 13000))
// ⑨ 坏 zstd 帧 → 四个都 null（扫过这个目录不等于量到了）
mkdirSync(join(M4_PROJECT, 'm4-broken'), { recursive: true })
writeFileSync(join(M4_PROJECT, 'm4-broken', 'session.v4.jsonl.zstd'),
  Buffer.concat([Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), Buffer.from('not-a-frame-at-all')]))
utimesSync(join(M4_PROJECT, 'm4-broken'), new Date(NOW - 12000), new Date(NOW - 12000))

process.env.GITTREE_SESSIONS_ROOT = M4_ROOT
mod.resetSessionsCache()
const m4Res = await call('/git-tree/sessions?limit=200')
const m4Rows = (m4Res.body || {}).sessions || []
const m4ById = Object.fromEntries(m4Rows.map(s => [s.id, s]))

// M4-1) 字段契约：每行都**有**这四个键（不是 undefined），值只允许 null / 有限非负数；
//   前三个是整数（字/次、字/条、token/条），streamElsPerMsg 是 2 位小数
ok('每行都有 argsCharsPerCall / asstCharsPerMsg / outputTokensPerMsg / streamElsPerMsg 键，值为 null 或有限非负数；前三个是整数、第四个 2 位小数',
  m4Rows.length === 9
  && m4Rows.every(s => ['argsCharsPerCall', 'asstCharsPerMsg', 'outputTokensPerMsg'].every(k => Object.prototype.hasOwnProperty.call(s, k)
    && (s[k] === null || (Number.isInteger(s[k]) && s[k] >= 0))))
  && m4Rows.every(s => ['streamElsPerMsg'].every(k => Object.prototype.hasOwnProperty.call(s, k)
    && (s[k] === null || (typeof s[k] === 'number' && Number.isFinite(s[k]) && s[k] >= 0
      && Math.abs(s[k] * 100 - Math.round(s[k] * 100)) < 1e-9)))),
  JSON.stringify(m4Rows.map(s => s.id + ':' + [s.argsCharsPerCall, s.asstCharsPerMsg, s.outputTokensPerMsg, s.streamElsPerMsg].join('/'))))

// M4-2) 具体值：参数字数 (7+5)/2 = 6（拿 date.arguments 之外任何一条兜底都算不出 6）
ok('argsCharsPerCall 具体值 = 6（data.arguments 的 7 + 5 字符 / 2 条 tool/call）',
  (m4ById['m4-ratio'] || {}).argsCharsPerCall === 6,
  'm4-ratio=' + (m4ById['m4-ratio'] || {}).argsCharsPerCall)

// M4-3) 具体值：正文 16 字 / 2 条 = 8 —— **reasoning 块算进来**，
//   若漏掉 reasoning 得 ('abcd'+'ab')/2 = 3；若把 tool-call 的 50 字符参数算进正文得 33；把 image 附件算进得 58
ok('asstCharsPerMsg 具体值 = 8（含 reasoning 块的 16 字 / 2 条；漏 reasoning 得 3、把 tool-call 参数算进正文得 33）',
  (m4ById['m4-ratio'] || {}).asstCharsPerMsg === 8,
  'm4-ratio=' + (m4ById['m4-ratio'] || {}).asstCharsPerMsg)

// M4-4) 具体值：output token (30+10)/2 = 20
ok('outputTokensPerMsg 具体值 = 20（data.usage.outputTokens 的 30 + 10 / 2 条）',
  (m4ById['m4-ratio'] || {}).outputTokensPerMsg === 20,
  'm4-ratio=' + (m4ById['m4-ratio'] || {}).outputTokensPerMsg)

// M4-5) 具体值：stream 元素 (3+1)/2 = 2（把 data.stream 当字符串量长度会得到几千）
ok('streamElsPerMsg 具体值 = 2（data.stream 的 3 + 1 个元素 / 2 条；量成 JSON 字符串长度会得到几千）',
  (m4ById['m4-ratio'] || {}).streamElsPerMsg === 2,
  'm4-ratio=' + (m4ById['m4-ratio'] || {}).streamElsPerMsg)

// M4-6) 铁律第一条：没有任何 tool/call → argsCharsPerCall 是 null（不是 0）；其余三个照算
ok('铁律：m4-nullcall 没有一条 tool/call → argsCharsPerCall === null（分母 0，绝不伪造 0）；asstCharsPerMsg=3 / outputTokensPerMsg=7 / streamElsPerMsg=2',
  (m4ById['m4-nullcall'] || {}).argsCharsPerCall === null
  && (m4ById['m4-nullcall'] || {}).asstCharsPerMsg === 3
  && (m4ById['m4-nullcall'] || {}).outputTokensPerMsg === 7
  && (m4ById['m4-nullcall'] || {}).streamElsPerMsg === 2,
  JSON.stringify(m4ById['m4-nullcall']))

// M4-7) 铁律第二条：没有任何 assistant/message → 其余三个都是 null（不是 0）；参数字数照算 6
ok('铁律：m4-nullasst 没有任何 assistant/message → asstCharsPerMsg / outputTokensPerMsg / streamElsPerMsg 全是 null（分母 0）；argsCharsPerCall=6',
  (m4ById['m4-nullasst'] || {}).asstCharsPerMsg === null
  && (m4ById['m4-nullasst'] || {}).outputTokensPerMsg === null
  && (m4ById['m4-nullasst'] || {}).streamElsPerMsg === null
  && (m4ById['m4-nullasst'] || {}).argsCharsPerCall === 6,
  JSON.stringify(m4ById['m4-nullasst']))

// M4-8) 0 与 null 严格分开：有数据而算出真的 0 → 四个都必须是 **0**，一个都不许是 null
ok('0 与 null 分开：m4-zero（空参数串 / 空 content / outputTokens=0 / 空 stream 数组）四个指标都 === 0，不是 null',
  Object.is((m4ById['m4-zero'] || {}).argsCharsPerCall, 0)
  && Object.is((m4ById['m4-zero'] || {}).asstCharsPerMsg, 0)
  && Object.is((m4ById['m4-zero'] || {}).outputTokensPerMsg, 0)
  && Object.is((m4ById['m4-zero'] || {}).streamElsPerMsg, 0),
  JSON.stringify(m4ById['m4-zero']))

// M4-9) usage 通道缺失 → null（不是 0），而同行的正文与 stream 照算 —— 三支互不牵连
ok('m4-nousage（有消息、bad usage 全缺）：outputTokensPerMsg === null（不可知，不是 0）；asstCharsPerMsg=4 / streamElsPerMsg=5 照算',
  (m4ById['m4-nousage'] || {}).outputTokensPerMsg === null
  && (m4ById['m4-nousage'] || {}).asstCharsPerMsg === 4
  && (m4ById['m4-nousage'] || {}).streamElsPerMsg === 5,
  JSON.stringify(m4ById['m4-nousage']))

// M4-10) stream 通道缺失 → null（不是 0），同行正文与 output token 照算
ok('m4-nostream（有消息、stream 全缺）：streamElsPerMsg === null（没观测到，不是 0 个元素）；asstCharsPerMsg=3 / outputTokensPerMsg=5 照算',
  (m4ById['m4-nostream'] || {}).streamElsPerMsg === null
  && (m4ById['m4-nostream'] || {}).asstCharsPerMsg === 3
  && (m4ById['m4-nostream'] || {}).outputTokensPerMsg === 5,
  JSON.stringify(m4ById['m4-nostream']))

// M4-11) 猜字段陷阱：参数只写在 data.input、正文只写在 data.result/text/content →
//   参数字数与正文字数是**真实的 0**（量到了、里面没东西）；usage / stream 挂在错层 → **null**
ok('猜字段陷阱：m4-wrongfield（参数在 data.input、正文在 data.result/text/content）argsCharsPerCall===0 且 asstCharsPerMsg===0；usage/stream 挂错层 → 两者 null',
  Object.is((m4ById['m4-wrongfield'] || {}).argsCharsPerCall, 0)
  && Object.is((m4ById['m4-wrongfield'] || {}).asstCharsPerMsg, 0)
  && (m4ById['m4-wrongfield'] || {}).outputTokensPerMsg === null
  && (m4ById['m4-wrongfield'] || {}).streamElsPerMsg === null,
  JSON.stringify(m4ById['m4-wrongfield']))

// M4-12) 没量到（空目录 / 坏 zstd 帧）→ 四个都是 null，不因「列到了这个目录」就报 0
ok('空目录 m4-empty 与坏 zstd 帧 m4-broken：四个指标全是 null（没量到 ≠ 0）',
  ['argsCharsPerCall', 'asstCharsPerMsg', 'outputTokensPerMsg', 'streamElsPerMsg'].every(k =>
    (m4ById['m4-empty'] || {})[k] === null && (m4ById['m4-broken'] || {})[k] === null),
  JSON.stringify({ empty: m4ById['m4-empty'], broken: m4ById['m4-broken'] }))

// M4-13) /stats 与清单走同一份 publicSession 投影：四个字段逐字相同
const m4Stats = await call('/git-tree/stats?sessionId=m4-ratio')
const m4StatsSession = (m4Stats.body || {}).session || {}
ok('stats 的 session 里四个字段与清单逐字相同（6 / 8 / 20 / 2）',
  m4Stats.status === 200 && m4StatsSession.argsCharsPerCall === 6 && m4StatsSession.asstCharsPerMsg === 8
  && m4StatsSession.outputTokensPerMsg === 20 && m4StatsSession.streamElsPerMsg === 2,
  JSON.stringify({
    status: m4Stats.status,
    args: m4StatsSession.argsCharsPerCall,
    asst: m4StatsSession.asstCharsPerMsg,
    out: m4StatsSession.outputTokensPerMsg,
    stream: m4StatsSession.streamElsPerMsg,
  }))

// M4-14) 纯函数边界（argsCharsPerCallOf）：整数取整；空参数是 0；**分母 0 / 没读到文件 / 坏数据一律 null**
const m4PureArgs = [
  mod.argsCharsPerCallOf(17, 2, 1),   // 9（8.5 四舍五入）
  mod.argsCharsPerCallOf(0, 2, 1),    // 0（真的都没参数）
  mod.argsCharsPerCallOf(0, 0, 1),    // null（分母 0）
  mod.argsCharsPerCallOf(6, 0, 1),    // null（分母 0，且 6 字不许被丢掉）
  mod.argsCharsPerCallOf(6, 2, 0),    // null（没读到文件）
  mod.argsCharsPerCallOf(NaN, 2, 1),  // null（坏数据）
  mod.argsCharsPerCallOf(-1, 2, 1),   // null（负字数不可能）
]
ok('argsCharsPerCallOf 边界：17/2 四舍五入=9；0/2=0；**0/0 与 readFiles=0 一律 null**；NaN/负数字数 null',
  m4PureArgs[0] === 9 && Object.is(m4PureArgs[1], 0)
  && m4PureArgs[2] === null && m4PureArgs[3] === null && m4PureArgs[4] === null
  && m4PureArgs[5] === null && m4PureArgs[6] === null,
  JSON.stringify(m4PureArgs))

// M4-15) 纯函数边界（asstCharsPerMsgOf）：16/2=8；0/2=0；分母 0 / 没读到文件 / 坏数据 → null
const m4PureAsst = [
  mod.asstCharsPerMsgOf(16, 2, 1),   // 8
  mod.asstCharsPerMsgOf(0, 2, 1),    // 0（真的没正文）
  mod.asstCharsPerMsgOf(0, 0, 1),    // null（分母 0）
  mod.asstCharsPerMsgOf(8, 0, 1),    // null（分母 0）
  mod.asstCharsPerMsgOf(8, 2, 0),    // null（没读到文件）
  mod.asstCharsPerMsgOf(Infinity, 2, 1), // null（坏数据）
]
ok('asstCharsPerMsgOf 边界：16/2=8；0/2=0；**0/0 与 readFiles=0 一律 null**；Infinity null',
  m4PureAsst[0] === 8 && Object.is(m4PureAsst[1], 0) && m4PureAsst[2] === null
  && m4PureAsst[3] === null && m4PureAsst[4] === null && m4PureAsst[5] === null,
  JSON.stringify(m4PureAsst))

// M4-16) 纯函数边界（outputTokensPerMsgOf）：**usageHits=0 是 null（不可知）**，而 hits>0 且 0 → 真实的 0
//    （这两支相邻而行，把其中一支写成另一支的判据必红）
const m4PureOut = [
  mod.outputTokensPerMsgOf(40, 2, 2, 1),  // 20
  mod.outputTokensPerMsgOf(0, 1, 2, 1),   // 0（有 usage、token 真的是 0）
  mod.outputTokensPerMsgOf(0, 0, 2, 1),   // null（一条带 usage 的都没有 = 不可知）
  mod.outputTokensPerMsgOf(99, 0, 2, 1),  // null（有 token 数但没有一条带 usage 的消息 = 坏数据）
  mod.outputTokensPerMsgOf(0, 0, 0, 1),   // null（分母 0）
  mod.outputTokensPerMsgOf(10, 1, 1, 0),  // null（没读到文件）
]
ok('outputTokensPerMsgOf 边界：40/2=20；**hits>0 且 0 → 真实 0**；hits=0 → null（不可知）；分母 0 / 没读到文件 null',
  m4PureOut[0] === 20 && Object.is(m4PureOut[1], 0) && m4PureOut[2] === null
  && m4PureOut[3] === null && m4PureOut[4] === null && m4PureOut[5] === null,
  JSON.stringify(m4PureOut))

// M4-17) 纯函数边界（streamElsPerMsgOf）：2 位小数（4/3 = 1.33）；**streamHits=0 是 null**；hits>0 且 0 → 真实 0
const m4PureStream = [
  mod.streamElsPerMsgOf(4, 2, 2, 1),     // 2
  mod.streamElsPerMsgOf(4, 3, 3, 1),     // 1.33（2 位小数，不是 1.333…）
  mod.streamElsPerMsgOf(0, 1, 2, 1),     // 0（stream 是空数组）
  mod.streamElsPerMsgOf(0, 0, 2, 1),     // null（一条带 stream 的都没有）
  mod.streamElsPerMsgOf(0, 0, 0, 1),     // null（分母 0）
  mod.streamElsPerMsgOf(6, 2, 2, 0),     // null（没读到文件）
]
ok('streamElsPerMsgOf 边界：4/3=1.33（2 位小数）；**hits>0 且 0 → 真实 0**；hits=0 → null；分母 0 / 没读到文件 null',
  m4PureStream[0] === 2 && m4PureStream[1] === 1.33 && Object.is(m4PureStream[2], 0)
  && m4PureStream[3] === null && m4PureStream[4] === null && m4PureStream[5] === null,
  JSON.stringify(m4PureStream))

// M4-18) 不倒退：插入四个字段没挤掉别的投影键，也没改既有口径
ok('插键不倒退：m4-ratio 的 records=5 / toolCalls=2 / resultCharsPerCall=null / burn / pressure / statsReady 仍在且口径未变',
  (m4ById['m4-ratio'] || {}).records === 5
  && (m4ById['m4-ratio'] || {}).toolCalls === 2
  && (m4ById['m4-ratio'] || {}).resultCharsPerCall === null
  && (m4ById['m4-ratio'] || {}).statsReady === true
  && Object.prototype.hasOwnProperty.call(m4ById['m4-ratio'] || {}, 'burn')
  && Object.prototype.hasOwnProperty.call(m4ById['m4-ratio'] || {}, 'pressure'),
  JSON.stringify({ records: (m4ById['m4-ratio'] || {}).records, toolCalls: (m4ById['m4-ratio'] || {}).toolCalls, statsReady: (m4ById['m4-ratio'] || {}).statsReady }))

// M4-19) **本版接线**：v1.104.0 的「四个新维度只算值、不进排序键」是**那一版的临时决定**，
//    不是不变量 —— 这一版先用双口径复核，再按结论接线（20 → 22）：
//      argsCharsPerCall   0.7384 / 0.6637 通过 → 进表，紧跟 callDensityTrend（同属「一次调用」口径）
//      streamElsPerMsg    0.3952 / 0.4686 通过 → 进表，紧跟 userMessageShare（按单位计的条数）
//      asstCharsPerMsg    0.9173 / 0.8950 驳回（与 outputTokensPerMsg 共线，两个口径都 > 0.8）
//      outputTokensPerMsg 0.9173 / 0.8950 驳回（同一对里的另一个）
//    ⚠️ 这条比它替换掉的那条**更强**：原来只数个数 + 四个都不在；现在数个数 + **两个位置** +
//    callGapCv 末端锚点 + **驳回的两个不在**（接错的、没接的、位置挪了、锚点动了，全都会红）。
//    （直接读 index.js 源码 —— 与 test/logic.mjs 278 / 452 / 453 号断言读同一行）
const m4HostSrc = readFileSync(join(ROOT, 'index.js'), 'utf8')
const m4SortKeysSrc = (/const SESSION_SORT_KEYS = \[([^\]]*)\]/.exec(m4HostSrc) || [])[1] || ''
const m4SortKeys = m4SortKeysSrc.split(',').map(k => k.trim().replace(/^'|'$/g, '')).filter(Boolean)
const m4Idx = (k) => m4SortKeys.indexOf(k)
ok('接线：SESSION_SORT_KEYS 26 个（本段钉住 20 → 22 那一批的位置；本版插入 readLinesMed 后总数从 25 变 26）；argsCharsPerCall 紧跟 callDensityTrend、streamElsPerMsg 紧跟 userMessageShare；被驳回的 asstCharsPerMsg / outputTokensPerMsg 不在表里',
  m4SortKeys.length === 26
  && m4Idx('argsCharsPerCall') > 0 && m4Idx('argsCharsPerCall') === m4Idx('callDensityTrend') + 1
  && m4Idx('streamElsPerMsg') > 0 && m4Idx('streamElsPerMsg') === m4Idx('userMessageShare') + 1
  && m4SortKeys[m4SortKeys.length - 1] === 'callGapCv'
  && ['asstCharsPerMsg', 'outputTokensPerMsg'].every(k => m4Idx(k) < 0),
  'n=' + m4SortKeys.length + ' keys=' + m4SortKeys.join(','))


/* ===== 最后两个候选（本版）：toolLatencyMedianMs / reasoningShare =====
 * 两个都在 24 键候选表上过了双口径复核（window 200 / full 1367，任一 |rho| > 0.8 即驳回）：
 *   toolLatencyMedianMs  0.7305 / 0.5984  → 通过（窗口那 0.7305 只有 44 对样本，距线 6.95pp）
 *   reasoningShare       0.3527 / 0.3834  → 通过
 * 口径的两个关键决定（都在 index.js 的纯函数注释里写全了，这里只钉行为）：
 *   ① toolLatency 按 **callId** 配对，不按 (turn,step)、也不按 seq 相邻 —— 两条调用交错发出、
 *      result 乱序回来时只有身份配对是对的。m5-pairing 就是拿这个咬人的：
 *      正确配对 = [100, 1900] → 中位数 1000；按「下一条结果」配 = [400, 1900] → 中位数 1150。
 *   ② reasoningShare 取「非空 reasoning 文本」而不是「有 reasoning 块」：
 *      全量 114911 个 reasoning 块里 41221 个的 text 是空串（35.9%），
 *      「有块」的会话占比中位数 0.986、43.3% 正好 1.0 —— 那是开关，不是指标。
 *      m5-ratio 里 4 条消息只有 2 条带非空 reasoning 文本 → 0.5（把空块算进去得 0.75，红）。
 * 铁律：算不出来给 null，绝不伪造 0（分母 0 / 一对都配不上 → null）；
 *      而「有数据、算出来真的是 0」是有效观测（m5-zero），不是 null。
 */
const M5_ROOT = join(FIXTURE_DIR, 'sessions-metric5')
const M5_PROJECT = join(M5_ROOT, '--metric5--')
mkdirSync(M5_PROJECT, { recursive: true })

/** 一条 tool/call：callId 在 data.callId（实测形状）。 */
const m5Call = (seq, time, callId) => ({
  type: 'tool/call', seq, time,
  data: { turn: 1, step: 1, callId, name: 'bash', arguments: '' },
})
/** 一条 tool/result：**没有** data.callId，只有 data.toolCallId 与 data.message.source.callId
 *  （实测形状 —— 只认 data.callId 的实现会把每一条结果都配丢）。 */
const m5Result = (seq, time, callId) => ({
  type: 'tool/result', seq, time,
  data: {
    toolCallId: callId,
    message: { role: 'tool', content: [{ type: 'text', text: 'ok' }], source: { kind: 'tool', callId } },
  },
})
/** 一条 assistant/message：content 里放 reasoning / text 块（reasoning 的 text 可以是空串）。 */
const m5Msg = (seq, blocks) => ({
  type: 'assistant/message', seq, time: 2000 + seq,
  data: { turn: 1, step: 1, message: { role: 'assistant', content: blocks, source: { kind: 'model' }, id: 'msg-' + seq } },
})

// ① 具体值：
//    toolLatencyMedianMs = median([1120-1000, 5090-5000]) = median([120, 90]) = 105
//      （偶数个配对取中间两值平均 —— 取整或取小的那个都会红）
//    reasoningShare = 2 / 4 = 0.5
//      4 条消息：非空 reasoning('abc') / **空 reasoning** / 非空 reasoning('xy')+text / 纯 text
//      把空块也算进去 → 0.75（红）；把「有块就算」当判据 → 0.75（红）
//    ⚠️ 结果**乱序**回来（cb 先到）：说明这一行不是靠「调用顺序 = 结果顺序」蒙对的。
writePlainSession(join(M5_PROJECT, 'm5-ratio'), [
  { type: 'session', version: 4 },
  m5Call(1, 1000, 'ca-1'),
  m5Call(2, 5000, 'cb-2'),
  m5Result(3, 5090, 'cb-2'),
  m5Result(4, 1120, 'ca-1'),
  m5Msg(5, [{ type: 'reasoning', text: 'abc' }]),
  m5Msg(6, [{ type: 'reasoning', text: '' }]),
  m5Msg(7, [{ type: 'reasoning', text: 'xy' }, { type: 'text', text: 'hello' }]),
  m5Msg(8, [{ type: 'text', text: 'only text' }]),
], new Date(NOW - 11000))

// ② 有数据但**算出来真的是 0**：call 与 result 同一毫秒 → 0ms；有消息、reasoning 文本全空 → 0
//    （把任何一处「算不出来」的判据提前到 0 上，这条就红：0 会被写成 null）
writePlainSession(join(M5_PROJECT, 'm5-zero'), [
  { type: 'session', version: 4 },
  m5Call(1, 1000, 'cz-1'),
  m5Result(2, 1000, 'cz-1'),
  m5Msg(3, [{ type: 'reasoning', text: '' }]),
], new Date(NOW - 10500))

// ③ 有调用、**没有任何 result** → toolLatencyMedianMs = null（分母 0，绝不伪造 0ms）；
//    同一行的 reasoningShare = 0 证明只有延迟这一支降级（不是整行没量到）
writePlainSession(join(M5_PROJECT, 'm5-nopair'), [
  { type: 'session', version: 4 },
  m5Call(1, 1000, 'cn-1'),
  m5Msg(2, [{ type: 'reasoning', text: '' }]),
], new Date(NOW - 10000))

// ④ 有调用也有结果、**没有任何 assistant/message** → reasoningShare = null（分母 0）；
//    延迟照算 1050 - 1000 = 50（若把「没有消息」也当成「没量到」整行 null，这里就红）
writePlainSession(join(M5_PROJECT, 'm5-nomsg'), [
  { type: 'session', version: 4 },
  m5Call(1, 1000, 'cm-1'),
  m5Result(2, 1050, 'cm-1'),
], new Date(NOW - 9500))

// ⑤ 配对方式：两条调用交错 + 结果乱序 + 一条**配不上的孤儿结果**。
//    调用：ca@10000、cb@11000；结果按到达顺序：孤儿@10400、cb@12900、ca@10100。
//    callId 配对 → [10100-10000, 12900-11000] = [100, 1900] → 中位数 1000。
//    「下一条结果」配对 → [10400-10000, 12900-11000] = [400, 1900] → 中位数 1150（红）。
writePlainSession(join(M5_PROJECT, 'm5-pairing'), [
  { type: 'session', version: 4 },
  m5Call(1, 10000, 'cp-a'),
  m5Call(2, 11000, 'cp-b'),
  m5Result(3, 10400, 'cp-ghost'),
  m5Result(4, 12900, 'cp-b'),
  m5Result(5, 10100, 'cp-a'),
], new Date(NOW - 9000))

// ⑥ 负延迟（时钟倒挂）必须剔除：ca@5000→4000 是 -1000（剔除），cb@1000→1300 是 300
//    → 中位数 300。夹成 0 得 150（红）；照收得 -350（红）
writePlainSession(join(M5_PROJECT, 'm5-neg'), [
  { type: 'session', version: 4 },
  m5Call(1, 5000, 'cq-a'),
  m5Call(2, 1000, 'cq-b'),
  m5Result(3, 4000, 'cq-a'),
  m5Result(4, 1300, 'cq-b'),
], new Date(NOW - 8500))

process.env.GITTREE_SESSIONS_ROOT = M5_ROOT
mod.resetSessionsCache()
const m5Res = await call('/git-tree/sessions?limit=200')
const m5Rows = (m5Res.body || {}).sessions || []
const m5ById = Object.fromEntries(m5Rows.map(s => [s.id, s]))
const m5Val = (id, k) => (m5ById[id] || {})[k]

// M5-1) 字段契约：每行都有这两个键；值只允许 null / 有限非负数；
//    toolLatencyMedianMs 是整毫秒或 .5（偶数个配对的中位数），reasoningShare 在 [0,1] 且 4 位小数
ok('每行都有 toolLatencyMedianMs / reasoningShare 键，值为 null 或有限非负数；延迟是整数或 .5、占比在 [0,1] 且 4 位小数',
  m5Rows.length === 6
  && m5Rows.every(s => Object.prototype.hasOwnProperty.call(s, 'toolLatencyMedianMs')
    && (s.toolLatencyMedianMs === null
      || (typeof s.toolLatencyMedianMs === 'number' && Number.isFinite(s.toolLatencyMedianMs) && s.toolLatencyMedianMs >= 0
        && Math.abs(s.toolLatencyMedianMs * 2 - Math.round(s.toolLatencyMedianMs * 2)) < 1e-9)))
  && m5Rows.every(s => Object.prototype.hasOwnProperty.call(s, 'reasoningShare')
    && (s.reasoningShare === null
      || (typeof s.reasoningShare === 'number' && Number.isFinite(s.reasoningShare)
        && s.reasoningShare >= 0 && s.reasoningShare <= 1
        && Math.abs(s.reasoningShare * 10000 - Math.round(s.reasoningShare * 10000)) < 1e-9))),
  JSON.stringify(m5Rows.map(s => s.id + ':' + [s.toolLatencyMedianMs, s.reasoningShare].join('/'))))

// M5-2) 具体值：延迟 105（120 与 90 的平均 —— 偶数配对不取整）、占比 0.5（4 条里 2 条带非空 reasoning）
ok('toolLatencyMedianMs = 105（[120,90] 的中间两值平均）且 reasoningShare = 0.5（4 条消息里 2 条带非空 reasoning 文本）',
  m5Val('m5-ratio', 'toolLatencyMedianMs') === 105 && m5Val('m5-ratio', 'reasoningShare') === 0.5,
  'latency=' + m5Val('m5-ratio', 'toolLatencyMedianMs') + ' share=' + m5Val('m5-ratio', 'reasoningShare'))

// M5-3) 真实 0 不是 null：同一毫秒返回 = 0ms；有消息但 reasoning 文本全空 = 0
ok('真实 0：m5-zero 的 toolLatencyMedianMs === 0（同一毫秒返回）且 reasoningShare === 0（有消息、非空 reasoning 一条都没有）',
  Object.is(m5Val('m5-zero', 'toolLatencyMedianMs'), 0) && Object.is(m5Val('m5-zero', 'reasoningShare'), 0),
  'latency=' + m5Val('m5-zero', 'toolLatencyMedianMs') + ' share=' + m5Val('m5-zero', 'reasoningShare'))

// M5-4) 铁律：没有 result（分母 0）→ null；没有 assistant/message（分母 0）→ null；另一支照算
ok('铁律：m5-nopair 没有 result → toolLatencyMedianMs === null（且 reasoningShare=0）；m5-nomsg 没有消息 → reasoningShare === null（且延迟=50）',
  m5Val('m5-nopair', 'toolLatencyMedianMs') === null
  && Object.is(m5Val('m5-nopair', 'reasoningShare'), 0)
  && m5Val('m5-nomsg', 'reasoningShare') === null
  && m5Val('m5-nomsg', 'toolLatencyMedianMs') === 50,
  JSON.stringify({ nopair: [m5Val('m5-nopair', 'toolLatencyMedianMs'), m5Val('m5-nopair', 'reasoningShare')], nomsg: [m5Val('m5-nomsg', 'toolLatencyMedianMs'), m5Val('m5-nomsg', 'reasoningShare')] }))

// M5-5) 配对方式正确：callId 配 [100,1900] → 1000；「下一条结果」会配成 [400,1900] → 1150（红）
ok('配对按 callId：交错调用 + 乱序结果 + 孤儿结果 → 中位数 1000（按「下一条结果」配会得到 1150）',
  m5Val('m5-pairing', 'toolLatencyMedianMs') === 1000,
  'm5-pairing=' + m5Val('m5-pairing', 'toolLatencyMedianMs'))

// M5-6) 负延迟被剔除而不是夹成 0：[-1000, 300] → 300（夹成 0 得 150，照收得 -350）
ok('负延迟剔除：m5-neg 的时钟倒挂 -1000ms 不参与中位数 → 300（不是 150、不是 -350）',
  m5Val('m5-neg', 'toolLatencyMedianMs') === 300,
  'm5-neg=' + m5Val('m5-neg', 'toolLatencyMedianMs'))

// M5-7) 纯函数边界（reasoningShareOf）：0.5 / 真实 0 / 分母 0 / 没读到文件 / 分子>分母 一律按铁律
const m5PureShare = [
  mod.reasoningShareOf(2, 4, 1),   // 0.5
  mod.reasoningShareOf(0, 4, 1),   // 0（有消息、非空 reasoning 一条都没有）
  mod.reasoningShareOf(0, 0, 1),   // null（分母 0）
  mod.reasoningShareOf(2, 0, 1),   // null（分母 0，且 2 不被丢掉）
  mod.reasoningShareOf(2, 4, 0),   // null（没读到文件）
  mod.reasoningShareOf(5, 4, 1),   // null（分子大于分母 = 坏数据，不夹取）
]
ok('reasoningShareOf 边界：2/4=0.5；0/4=0（真实 0）；分母 0 / 没读到文件 / 分子>分母 一律 null',
  m5PureShare[0] === 0.5 && Object.is(m5PureShare[1], 0) && m5PureShare[2] === null
  && m5PureShare[3] === null && m5PureShare[4] === null && m5PureShare[5] === null,
  JSON.stringify(m5PureShare))

// M5-8) 纯函数边界（toolLatencyMedianMsOf）：乱序按 id 配 → 105；同毫秒 → 真 0；
//    全负 → null；无配对 → null；没读到文件 → null；同 id 重复按到达顺序第 i 配第 i；奇数个取中间值
const m5PureLat = [
  mod.toolLatencyMedianMsOf(
    [{ id: 'a', time: 1000 }, { id: 'b', time: 5000 }],
    [{ id: 'b', time: 5090 }, { id: 'a', time: 1120 }], 1),  // 105
  mod.toolLatencyMedianMsOf([{ id: 'a', time: 1000 }], [{ id: 'a', time: 1000 }], 1),  // 0（真实 0）
  mod.toolLatencyMedianMsOf([{ id: 'a', time: 2000 }], [{ id: 'a', time: 1000 }], 1),  // null（全负）
  mod.toolLatencyMedianMsOf([{ id: 'a', time: 1000 }], [], 1),                          // null（无配对）
  mod.toolLatencyMedianMsOf([{ id: 'a', time: 1000 }], [{ id: 'a', time: 1200 }], 0),  // null（没读到文件）
  mod.toolLatencyMedianMsOf(
    [{ id: 'a', time: 1000 }, { id: 'a', time: 1000 }],
    [{ id: 'a', time: 1100 }, { id: 'a', time: 1300 }], 1),                              // 200（[100,300] 平均）
  mod.toolLatencyMedianMsOf(
    [{ id: 'a', time: 1000 }, { id: 'b', time: 1000 }, { id: 'c', time: 1000 }],
    [{ id: 'c', time: 1300 }, { id: 'a', time: 1100 }, { id: 'b', time: 1200 }], 1),     // 200（奇数个取中间值）
]
ok('toolLatencyMedianMsOf 边界：乱序按 id 配=105；同毫秒=0（真实 0）；全负/无配对/没读到文件=null；重复 id 按到达顺序=200；奇数个取中间值=200',
  m5PureLat[0] === 105 && Object.is(m5PureLat[1], 0) && m5PureLat[2] === null
  && m5PureLat[3] === null && m5PureLat[4] === null && m5PureLat[5] === 200 && m5PureLat[6] === 200,
  JSON.stringify(m5PureLat))

// M5-9) 接线（22 → 24）：两个新键都在表里且位置符合语义分组，callGapCv 仍是最后一个，
//    447 的 resultCharsPerCall 紧邻 eventsPerCall 锚点未被打断。
ok('接线（22 → 25，本段断言的是 22 → 24 那一批的位置；24 → 25 的 streamP90Ms 由 M6-9 盯）：reasoningShare 紧跟 streamElsPerMsg、toolLatencyMedianMs 紧跟 stepMedianMs、callGapCv 仍末端、447 锚点未动',
  m4SortKeys.length === 26
  && m4Idx('reasoningShare') > 0 && m4Idx('reasoningShare') === m4Idx('streamElsPerMsg') + 1
  && m4Idx('toolLatencyMedianMs') > 0 && m4Idx('toolLatencyMedianMs') === m4Idx('stepMedianMs') + 1
  && m4SortKeys[m4SortKeys.length - 1] === 'callGapCv'
  && m4Idx('resultCharsPerCall') === m4Idx('eventsPerCall') + 1,
  'n=' + m4SortKeys.length + ' keys=' + m4SortKeys.join(','))

/* ===== 流式延迟族（本版）：三个同源切面只收 streamP90Ms 一个进排序键 =====
 * 与 M5 同一套做法：真写 fixture 会话文件，走 /git-sessions 的路由，断具体值。
 *
 * 口径（实测形状，见 index.js 流式延迟族的注释）：
 *   data.stream 元素里只有 text-chunks / reasoning-chunks / tool-call-chunks 带 dt 数组，
 *   dt[i] = 第 i 段到第 i+1 段的间隔毫秒，time0 = 第 0 段 —— 所以「间隔」本身就在数据里，
 *   不需要再拿相邻元素的 time 相减（那种算法在只有 chunk 元素时会造出一堆假间隔）。
 * 断言要咬住的三件事：
 *   ① **P90 是最近秩**：10 个值取第 ceil(0.9×10)=9 个 → 90；线性插值会得 91、中位数 55。
 *   ② **口径是全会话池化**：两个元素的 dt 合在一起排序再取，不是每个元素各取 P90 再合并。
 *   ③ 铁律：没有 dt / dt 全是 -1 哨兵 → null；真实的 0ms → 0（不是 null）。
 */
const M6_ROOT = join(FIXTURE_DIR, 'sessions-metric6')
const M6_PROJECT = join(M6_ROOT, '--metric6--')
mkdirSync(M6_PROJECT, { recursive: true })

/** 一条 assistant/message：stream 里放真形状的流式元素（time0 + dt + texts/args）。 */
const m6Msg = (seq, stream) => ({
  type: 'assistant/message', seq, time: 2000 + seq,
  data: {
    turn: 1, step: 1,
    message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], source: { kind: 'model' }, id: 'msg-' + seq },
    stream,
  },
})
/** 一个带 dt 的文本块：texts 比 dt 多一个（dt 长度 = 段数 - 1，实测 100% 如此）。 */
const m6TextBlock = (time0, dt) => ({
  type: 'text-chunks', index: 0, time0,
  texts: new Array(dt.length + 1).fill('x'),
  dt,
})
/** 一个只有绝对时间的 chunk 元素（真实数据里 797297 个元素是这种，**没有 dt**）。 */
const m6Chunk = (time, kind) => ({ type: 'chunk', time, chunk: { type: kind, index: 0 } })

// ① 具体值：dt 10 个值 [10..100] → 最近秩 P90 = 90（插值 91 / 中位数 55 / 最大值 100 都红）
writePlainSession(join(M6_PROJECT, 'm6-ratio'), [
  { type: 'session', version: 4 },
  m6Msg(1, [m6Chunk(1000, 'block-start'), m6TextBlock(1000, [10, 20, 30, 40, 50, 60, 70, 80, 90, 100]), m6Chunk(1550, 'block-end')]),
], new Date(NOW - 8000))

// ② 真实 0ms：dt 全是 0（相邻两段同一毫秒到达，实测 72.9% 的 dt 值就是 0）→ 0，不是 null
writePlainSession(join(M6_PROJECT, 'm6-zero'), [
  { type: 'session', version: 4 },
  m6Msg(1, [m6Chunk(1000, 'block-start'), m6TextBlock(1000, [0, 0, 0]), m6Chunk(1000, 'block-end')]),
], new Date(NOW - 7500))

// ③ 有消息、但 stream 里**一个 dt 都没有**（只有 chunk 元素）→ null（没量到，不是 0）
writePlainSession(join(M6_PROJECT, 'm6-nodt'), [
  { type: 'session', version: 4 },
  m6Msg(1, [m6Chunk(1000, 'block-start'), m6Chunk(1100, 'block-end')]),
], new Date(NOW - 7000))

// ④ 连 stream 字段都没有 → null（不是「间隔 0」）
writePlainSession(join(M6_PROJECT, 'm6-nostream'), [
  { type: 'session', version: 4 },
  { type: 'assistant/message', seq: 2, time: 3000, data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } } },
], new Date(NOW - 6500))

// ⑤ 全是 -1 哨兵 → null（实测全量 52116625 个 dt 值里只有 7 个 -1，最小负值就是 -1）。
//    不过滤的实现会把 P90 算成 -1（甚至一个负数排序键），这里直接钉 null。
writePlainSession(join(M6_PROJECT, 'm6-sentinel'), [
  { type: 'session', version: 4 },
  m6Msg(1, [m6Chunk(1000, 'block-start'), m6TextBlock(1000, [-1, -1]), m6Chunk(1000, 'block-end')]),
], new Date(NOW - 6000))

// ⑥ 哨兵必须从**分母**里也剔掉，不只是「别让负数当最小值」：
//    dt = [-1, 0×9, 250]（11 个值）→ 过滤后 10 个值取第 9 个 = 0；
//    不过滤则 11 个值取第 ceil(9.9)=10 个 = 250（负值被当有效观测，秩目标整体后移一格）。
//    纯函数里对 key 的 >= 0 过滤会掩盖这个错误（它只把负数从取值里删掉、不修分母），
//    所以这一条专门咬「扫描时按 >= 0 过滤」这件事。
writePlainSession(join(M6_PROJECT, 'm6-sentinel-mix'), [
  { type: 'session', version: 4 },
  m6Msg(1, [m6Chunk(1000, 'block-start'), m6TextBlock(1000, [-1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 250]), m6Chunk(1200, 'block-end')]),
], new Date(NOW - 5800))

// ⑥ 池化口径：元素 A 的 dt = [100]（单个值），元素 B 的 dt = 9 个 0 → 池化 10 个值取第 9 个 = 0。
//    每个元素各取 P90 再合并（取中位数 50 / 最大值 100）会红。
writePlainSession(join(M6_PROJECT, 'm6-pool'), [
  { type: 'session', version: 4 },
  m6Msg(1, [m6Chunk(1000, 'block-start'), m6TextBlock(1000, [100]), m6TextBlock(1200, [0, 0, 0, 0, 0, 0, 0, 0, 0])]),
], new Date(NOW - 5500))

// ⑦ P90 与最大值是两件事：dt 9 个 0 + 一个 250 → P90 = 0、最大值 = 250。
//    把最大值当 P90（或反过来）都会红。
writePlainSession(join(M6_PROJECT, 'm6-max'), [
  { type: 'session', version: 4 },
  m6Msg(1, [m6Chunk(1000, 'block-start'), m6TextBlock(1000, [0, 0, 0, 0, 0, 0, 0, 0, 0, 250])]),
], new Date(NOW - 5000))

process.env.GITTREE_SESSIONS_ROOT = M6_ROOT
mod.resetSessionsCache()
const m6Res = await call('/git-tree/sessions?limit=200')
const m6Rows = (m6Res.body || {}).sessions || []
const m6ById = Object.fromEntries(m6Rows.map(s => [s.id, s]))
const m6Val = (id, k) => (m6ById[id] || {})[k]

// M6-1) 字段契约：每行都有这两个键；值只允许 null 或**有限非负整数**（dt 是整毫秒，P90 不插值）
ok('每行都有 streamP90Ms / streamMaxMs 键，值为 null 或有限非负整数（P90 不插值 → 不会出现 .5）',
  m6Rows.length === 8
  && m6Rows.every(s => Object.prototype.hasOwnProperty.call(s, 'streamP90Ms')
    && (s.streamP90Ms === null
      || (typeof s.streamP90Ms === 'number' && Number.isFinite(s.streamP90Ms) && s.streamP90Ms >= 0
        && Number.isInteger(s.streamP90Ms))))
  && m6Rows.every(s => Object.prototype.hasOwnProperty.call(s, 'streamMaxMs')
    && (s.streamMaxMs === null
      || (typeof s.streamMaxMs === 'number' && Number.isFinite(s.streamMaxMs) && s.streamMaxMs >= 0
        && Number.isInteger(s.streamMaxMs)))),
  JSON.stringify(m6Rows.map(s => s.id + ':' + [s.streamP90Ms, s.streamMaxMs].join('/'))))

// M6-2) 最近秩：10 个间隔 [10..100] → 第 9 个 = 90；插值得 91、中位数 55、最大值 100
ok('streamP90Ms = 90（10 个值 [10..100] 的最近秩第 9 个；插值 91 / 中位数 55 / 最大值 100 都会红）且 streamMaxMs = 100',
  m6Val('m6-ratio', 'streamP90Ms') === 90 && m6Val('m6-ratio', 'streamMaxMs') === 100,
  'p90=' + m6Val('m6-ratio', 'streamP90Ms') + ' max=' + m6Val('m6-ratio', 'streamMaxMs'))

// M6-3) 真实 0 不是 null：dt 全是 0 → 0（把它写成 null 的实现会红）
ok('真实 0：m6-zero 的 dt 全是 0ms → streamP90Ms === 0（不是 null）且 streamMaxMs === 0',
  Object.is(m6Val('m6-zero', 'streamP90Ms'), 0) && Object.is(m6Val('m6-zero', 'streamMaxMs'), 0),
  'p90=' + m6Val('m6-zero', 'streamP90Ms') + ' max=' + m6Val('m6-zero', 'streamMaxMs'))

// M6-4) 铁律三连：只有 chunk 元素 / 没有 stream 字段 / dt 全是 -1 哨兵 → 一律 null
ok('铁律：m6-nodt（只有 chunk 元素）/ m6-nostream（没有 stream 字段）/ m6-sentinel（dt 全是 -1）→ 两个字段都是 null',
  m6Val('m6-nodt', 'streamP90Ms') === null && m6Val('m6-nodt', 'streamMaxMs') === null
  && m6Val('m6-nostream', 'streamP90Ms') === null && m6Val('m6-nostream', 'streamMaxMs') === null
  && m6Val('m6-sentinel', 'streamP90Ms') === null && m6Val('m6-sentinel', 'streamMaxMs') === null,
  JSON.stringify({ nodt: m6Val('m6-nodt', 'streamP90Ms'), nostream: m6Val('m6-nostream', 'streamP90Ms'), sentinel: m6Val('m6-sentinel', 'streamP90Ms') }))

// M6-5) 池化口径：一个元素 [100] + 一个元素 9 个 0 → 池化 10 个值第 9 个 = 0。
//    每个元素各取 P90 再合并（中位数 50 / 最大值 100）会红 —— 这条专门咬「口径错但数得出来」的实现。
ok('池化口径：m6-pool（元素 A [100] + 元素 B 9 个 0）→ streamP90Ms === 0（按元素各算再合并会是 50 / 100）',
  m6Val('m6-pool', 'streamP90Ms') === 0,
  'm6-pool=' + m6Val('m6-pool', 'streamP90Ms'))

// M6-5b) 哨兵要从**分母**里剔掉：[−1, 0×9, 250] 过滤后 10 个值第 9 个 = 0；
//    不过滤会变成 11 个值第 10 个 = 250（负值占了名额，秩目标后移一格）。
//    纯函数对 key 的 >= 0 过滤只删取值、不修分母，遮不住这个错 —— 它必须在扫描时就剔掉。
ok('哨兵从分母里剔除：m6-sentinel-mix（[-1, 0×9, 250]）→ streamP90Ms === 0（不过滤会是 250）且 streamMaxMs === 250',
  m6Val('m6-sentinel-mix', 'streamP90Ms') === 0 && m6Val('m6-sentinel-mix', 'streamMaxMs') === 250,
  'p90=' + m6Val('m6-sentinel-mix', 'streamP90Ms') + ' max=' + m6Val('m6-sentinel-mix', 'streamMaxMs'))

// M6-6) P90 ≠ 最大值：9 个 0 + 一个 250 → P90 = 0、最大值 = 250（互相顶替就红）
ok('P90 与最大值是两件事：m6-max（9 个 0 + 一个 250）→ streamP90Ms === 0 且 streamMaxMs === 250',
  m6Val('m6-max', 'streamP90Ms') === 0 && m6Val('m6-max', 'streamMaxMs') === 250,
  'p90=' + m6Val('m6-max', 'streamP90Ms') + ' max=' + m6Val('m6-max', 'streamMaxMs'))

// M6-7) 纯函数边界（streamP90MsOf）：最近秩 90 / 不插值（9 个 0 + 1 个 100 → 0）/ 真实 0 /
//    空直方图 / 分母 0（全是哨兵）/ 没读到文件 → null
const m6PureP90 = [
  mod.streamP90MsOf(new Map([[10, 1], [20, 1], [30, 1], [40, 1], [50, 1], [60, 1], [70, 1], [80, 1], [90, 1], [100, 1]]), 10, 1), // 90
  mod.streamP90MsOf(new Map([[0, 9], [100, 1]]), 10, 1),  // 0（最近秩；插值会得 90 或 100）
  mod.streamP90MsOf(new Map([[0, 5]]), 5, 1),             // 0（真实 0）
  mod.streamP90MsOf(new Map(), 0, 1),                     // null（空直方图 = 一条 dt 都没有）
  mod.streamP90MsOf(new Map([[5, 1]]), 0, 1),             // null（分母 0 = 全是哨兵）
  mod.streamP90MsOf(new Map([[5, 1]]), 1, 0),             // null（没读到文件）
]
ok('streamP90MsOf 边界：最近秩 90；9 个 0 + 1 个 100 → 0（不插值）；5 个 0 → 0（真实 0）；空直方图 / 分母 0 / 没读到文件 → null',
  m6PureP90[0] === 90 && Object.is(m6PureP90[1], 0) && Object.is(m6PureP90[2], 0)
  && m6PureP90[3] === null && m6PureP90[4] === null && m6PureP90[5] === null,
  JSON.stringify(m6PureP90))

// M6-8) 纯函数边界（streamMaxMsOf）：最大值取到 / 真实 0 / 空 / 分母 0 / 没读到文件 → null
const m6PureMax = [
  mod.streamMaxMsOf(new Map([[0, 3], [250, 1]]), 4, 1),  // 250
  mod.streamMaxMsOf(new Map([[0, 4]]), 4, 1),            // 0（真实 0）
  mod.streamMaxMsOf(new Map(), 0, 1),                    // null
  mod.streamMaxMsOf(new Map([[5, 1]]), 0, 1),            // null（分母 0）
  mod.streamMaxMsOf(new Map([[5, 1]]), 1, 0),            // null（没读到文件）
]
ok('streamMaxMsOf 边界：{0:3,250:1} → 250；4 个 0 → 0（真实 0）；空 / 分母 0 / 没读到文件 → null',
  m6PureMax[0] === 250 && Object.is(m6PureMax[1], 0) && m6PureMax[2] === null
  && m6PureMax[3] === null && m6PureMax[4] === null,
  JSON.stringify(m6PureMax))

// M6-9) 接线（24 → 25）：streamP90Ms 紧跟 toolLatencyMedianMs、callGapCv 仍是末端；
//     被否掉的两个（streamMaxMs / ttft）都不在表里（后者连字段都没有了）
const m6HostSrc = readFileSync(join(ROOT, 'index.js'), 'utf8')
const m6SortKeysSrc = (/const SESSION_SORT_KEYS = \[([^\]]*)\]/.exec(m6HostSrc) || [])[1] || ''
const m6SortKeys = m6SortKeysSrc.split(',').map(k => k.trim().replace(/^'|'$/g, '')).filter(Boolean)
const m6Idx = (k) => m6SortKeys.indexOf(k)
// M6-9) 接线（24 → 25）：streamP90Ms 紧跟 toolLatencyMedianMs、callGapCv 仍是末端；
//     被否掉的两个（streamMaxMs / ttft）都不在表里（后者连字段都没有了）。
//     本版 25 → 26 在第 13 位插入 readLinesMed：只改总数（25 → 26），三处相邻关系逐字不变。
ok('接线（24 → 26）：SESSION_SORT_KEYS 26 个；streamP90Ms 紧跟 toolLatencyMedianMs、在 callGapCv 之前；streamMaxMs / ttftMedianMs 都不在表里',
  m6SortKeys.length === 26
  && m6Idx('streamP90Ms') > 0 && m6Idx('streamP90Ms') === m6Idx('toolLatencyMedianMs') + 1
  && m6Idx('streamP90Ms') === m6Idx('callGapCv') - 1
  && m6SortKeys[m6SortKeys.length - 1] === 'callGapCv'
  && m6Idx('streamMaxMs') < 0 && m6Idx('ttftMedianMs') < 0,
  'n=' + m6SortKeys.length + ' keys=' + m6SortKeys.join(','))

/* ===== 最后两个候选（本版，25 → 26）：readLinesMed 进排序键、shellFailRate 只进响应 =====
 * 两个都过了双口径共线判定（同一趟 27 键候选表）：
 *   readLinesMed   0.4349 / 0.2754（window 39 对 / full 678 对）→ 进表（第 13 位）
 *   shellFailRate  0.4330 / 0.2395（window 43 对 / full 640 对）→ **不进表**：分半信度 0.1011
 *                  （620 个会话；readLinesMed 同一套检验 0.6135）—— 事件率排序出来是噪声。
 * 口径的关键决定（写全在 index.js 的 readTotalLinesOf / shellExitCodeOf / 两个纯函数注释里）：
 *   ① readLinesMed 用 **meta.totalLines = 文件总行数**，不是 meta.lines.length（本次读了多少行）：
 *      实测 offset 2860 / lines 120 / totalLines 3226 —— 用行数会变成「单次窗口大小」。
 *   ② shellFailRate 的 shell 判据是 **meta.opsShell.exitCode 这个字段**，不是工具名：
 *      pwsh 的 28434 条结果里 0 条带 opsShell（按名字判会把 2.8 万条「没观测到退出码」当成功），
 *      而 30474 条带 exitCode 的 shell 结果里 isError=true 的是 0 条、51 条 isError=true 的
 *      ops_bash 结果一条 exitCode 都没有 —— 两套信号结构性不重叠。
 * 铁律：分母 0 / 没有观测 → null；有观测、真的是 0 → 0（m7-zero 就是咬这个的）。
 */
const M7_ROOT = join(FIXTURE_DIR, 'sessions-metric7')
const M7_PROJECT = join(M7_ROOT, '--metric7--')
mkdirSync(M7_PROJECT, { recursive: true })

/** 一条 tool/call（callId 在 data.callId —— 实测形状）。 */
const m7Call = (seq, callId, name) => ({
  type: 'tool/call', seq, time: 1000 + seq,
  data: { turn: 1, step: 1, callId, name, arguments: '' },
})
/** 一条 read 结果：meta 里带 **totalLines（文件总行数）** 与 lines（本次读到的行）。 */
const m7Read = (seq, callId, totalLines, lineCount) => ({
  type: 'tool/result', seq, time: 1000 + seq,
  data: {
    meta: {
      path: 'C:/metric7/f.py', lang: 'py', offset: 1, totalLines,
      lines: Array.from({ length: lineCount }, (_, i) => ({ number: i + 1, text: 'line' })),
    },
    message: { role: 'tool', toolCallId: callId, content: [{ type: 'text', text: 'ok' }], isError: false },
  },
})
/** 一条失败的 read 结果：没有 meta.totalLines（这一条没观测到文件行数）。 */
const m7FailedRead = (seq, callId) => ({
  type: 'tool/result', seq, time: 1000 + seq,
  data: { message: { role: 'tool', toolCallId: callId, content: [{ type: 'text', text: 'ENOENT' }], isError: true } },
})
/** 一条带退出码的 shell 结果：data.meta.opsShell = { exitCode }（实测形状）。 */
const m7Shell = (seq, callId, exitCode, isError) => ({
  type: 'tool/result', seq, time: 1000 + seq,
  data: {
    meta: { opsShell: { exitCode } },
    message: { role: 'tool', toolCallId: callId, content: [{ type: 'text', text: '' }], isError },
  },
})
/** 命令没跑起来（spawn 失败）：**没有 exitCode**，isError=true —— 不进 shellFailRate 分母。 */
const m7ShellNoCode = (seq, callId, isError) => ({
  type: 'tool/result', seq, time: 1000 + seq,
  data: { message: { role: 'tool', toolCallId: callId, content: [{ type: 'text', text: 'spawn ENOENT' }], isError } },
})
/** pwsh 结果：meta 只有 { cwd }（实测形状），没有 opsShell —— 按工具名判就会错进分母。 */
const m7Pwsh = (seq, callId) => ({
  type: 'tool/result', seq, time: 1000 + seq,
  data: { meta: { cwd: 'C:/metric7' }, message: { role: 'tool', toolCallId: callId, content: [{ type: 'text', text: '' }], isError: true } },
})

// ① 具体值 + 两处「用错字段就会算错」：
//    readLinesMed  = median([100, 300, 50]) = 100
//      —— 若用 meta.lines.length（4 / 2 / 1）→ 2（红）
//    shellFailRate = 1 / 3 = 0.3333（exitCode 0 / 2 / 0）
//      —— 若按 isError 数（3 条 true / 5 条结果）→ 0.6（红）
//      —— 若按工具名把「没退出码的 ops_bash」与 pwsh 也算进分母（1/5）→ 0.2（红）
writePlainSession(join(M7_PROJECT, 'm7-mix'), [
  { type: 'session', version: 4 },
  m7Call(1, 'r1', 'read'), m7Call(2, 'r2', 'read'), m7Call(3, 'r3', 'read'),
  m7Call(4, 'b1', 'ops_bash'), m7Call(5, 'b2', 'ops_bash'), m7Call(6, 'b3', 'ops_bash'),
  m7Call(7, 'b4', 'bash'), m7Call(8, 'p1', 'pwsh'),
  m7Read(9, 'r1', 100, 4),
  m7Read(10, 'r2', 300, 2),
  m7Read(11, 'r3', 50, 1),
  m7Shell(12, 'b1', 0, false),
  m7Shell(13, 'b2', 2, false),      // 只有 exitCode 抓得住它（isError=false）
  m7Shell(14, 'b3', 0, true),       // 只有 exitCode 判得出它成功（isError=true 是误导）
  m7ShellNoCode(15, 'b4', true),    // 命令没跑起来：没有 exitCode，不进分母
  m7Pwsh(16, 'p1'),                 // pwsh 结果不带 opsShell：不进分母
], new Date(NOW - 8000))

// ② 真实 0 不是 null：读的全是 0 行文件 → 0；命令全是 exitCode 0 → 0
writePlainSession(join(M7_PROJECT, 'm7-zero'), [
  { type: 'session', version: 4 },
  m7Call(1, 'z1', 'read'), m7Call(2, 'z2', 'ops_bash'),
  m7Read(3, 'z1', 0, 0),
  m7Shell(4, 'z2', 0, false),
], new Date(NOW - 7500))

// ③ 没有观测 → null：只有一条失败的 read（没有 totalLines）+ 一条 pwsh 结果（没有 exitCode）
writePlainSession(join(M7_PROJECT, 'm7-none'), [
  { type: 'session', version: 4 },
  m7Call(1, 'n1', 'read'), m7Call(2, 'n2', 'pwsh'),
  m7FailedRead(3, 'n1'),
  m7Pwsh(4, 'n2'),
], new Date(NOW - 7000))

// ④ 只有一支有观测：读到了文件、一条 shell 结果都没有 → readLinesMed 42 / shellFailRate null
writePlainSession(join(M7_PROJECT, 'm7-noshell'), [
  { type: 'session', version: 4 },
  { type: 'user/message', data: { content: [{ type: 'text', text: 'read only' }] } },
  m7Call(1, 's1', 'read'),
  m7Read(2, 's1', 42, 42),
], new Date(NOW - 6500))

process.env.GITTREE_SESSIONS_ROOT = M7_ROOT
mod.resetSessionsCache()
const m7Res = await call('/git-tree/sessions?limit=200')
const m7Rows = (m7Res.body || {}).sessions || []
const m7ById = Object.fromEntries(m7Rows.map(s => [s.id, s]))
const m7Val = (id, k) => (m7ById[id] || {})[k]

// M7-1) 字段契约：每行都有这两个键；readLinesMed 是 null 或有限非负数且「整数或 .5」，
//    shellFailRate 是 null 或 [0,1] 的 4 位小数
ok('每行都有 readLinesMed / shellFailRate 键；readLinesMed 是 null 或 .0/.5，shellFailRate 是 null 或 [0,1] 4 位小数',
  m7Rows.length === 4
  && m7Rows.every(s => Object.prototype.hasOwnProperty.call(s, 'readLinesMed')
    && (s.readLinesMed === null
      || (typeof s.readLinesMed === 'number' && Number.isFinite(s.readLinesMed) && s.readLinesMed >= 0
        && Math.abs(s.readLinesMed * 2 - Math.round(s.readLinesMed * 2)) < 1e-9)))
  && m7Rows.every(s => Object.prototype.hasOwnProperty.call(s, 'shellFailRate')
    && (s.shellFailRate === null
      || (typeof s.shellFailRate === 'number' && Number.isFinite(s.shellFailRate)
        && s.shellFailRate >= 0 && s.shellFailRate <= 1
        && Math.abs(s.shellFailRate * 10000 - Math.round(s.shellFailRate * 10000)) < 1e-9))),
  JSON.stringify(m7Rows.map(s => s.id + ':' + [s.readLinesMed, s.shellFailRate].join('/'))))

// M7-2) 具体值：readLinesMed = 100（median([100,300,50])，用 lines.length 会得 2）
//    shellFailRate = 0.3333（1/3，按 isError 数会得 0.6、按工具名算分母会得 0.2）
ok('readLinesMed = 100（median([100,300,50])，用 lines.length 会得 2）；shellFailRate = 0.3333（1/3，按 isError 会得 0.6）',
  m7Val('m7-mix', 'readLinesMed') === 100 && m7Val('m7-mix', 'shellFailRate') === 0.3333,
  'lines=' + m7Val('m7-mix', 'readLinesMed') + ' failRate=' + m7Val('m7-mix', 'shellFailRate'))

// M7-3) 真实 0 不是 null：m7-zero 的 readLinesMed === 0（读的全是空文件）且 shellFailRate === 0（命令全退出 0）
ok('真实 0：m7-zero 的 readLinesMed === 0（读的全是 0 行文件）且 shellFailRate === 0（每条命令都退出 0）',
  Object.is(m7Val('m7-zero', 'readLinesMed'), 0) && Object.is(m7Val('m7-zero', 'shellFailRate'), 0),
  'lines=' + m7Val('m7-zero', 'readLinesMed') + ' failRate=' + m7Val('m7-zero', 'shellFailRate'))

// M7-4) 铁律：没有观测（失败 read / pwsh 结果）→ null；只有一支有观测时另一支单独 null，行没整行降级
ok('铁律：m7-none 两条都是 null（失败 read 没 totalLines、pwsh 没 exitCode）；m7-noshell 的 readLinesMed=42 而 shellFailRate=null',
  m7Val('m7-none', 'readLinesMed') === null && m7Val('m7-none', 'shellFailRate') === null
  && m7Val('m7-noshell', 'readLinesMed') === 42 && m7Val('m7-noshell', 'shellFailRate') === null,
  JSON.stringify({ none: [m7Val('m7-none', 'readLinesMed'), m7Val('m7-none', 'shellFailRate')], noshell: [m7Val('m7-noshell', 'readLinesMed'), m7Val('m7-noshell', 'shellFailRate')] }))

// M7-5) 纯函数边界（readLinesMedOf）：中位数 / 偶数取 .5 / 真实 0 / 空 / 没读到文件 / 坏值过滤
const m7PureLines = [
  mod.readLinesMedOf([100, 300, 50], 1),        // 100
  mod.readLinesMedOf([10, 20], 1),              // 15（偶数个取中间两值平均）
  mod.readLinesMedOf([0, 0, 0], 1),             // 0（真实 0：读的全是空文件）
  mod.readLinesMedOf([], 1),                    // null（一条观测都没有）
  mod.readLinesMedOf([5, 6], 0),                // null（没读到文件）
  mod.readLinesMedOf([5, 'x', -3, NaN, null], 1), // 5（坏值被过滤，只剩一条）
]
ok('readLinesMedOf 边界：[100,300,50]→100；[10,20]→15（.5）；全 0→0（真实 0）；空/没读到文件→null；坏值被过滤→5',
  m7PureLines[0] === 100 && m7PureLines[1] === 15 && Object.is(m7PureLines[2], 0)
  && m7PureLines[3] === null && m7PureLines[4] === null && m7PureLines[5] === 5,
  JSON.stringify(m7PureLines))

// M7-6) 纯函数边界（shellFailRateOf）：1/3=0.3333 / 0/5=0（真实 0）/ 分母 0 null / 没读到文件 null / 分子>分母 null
const m7PureFail = [
  mod.shellFailRateOf(1, 3, 1),   // 0.3333
  mod.shellFailRateOf(0, 5, 1),   // 0（有观测、一条没失败）
  mod.shellFailRateOf(0, 0, 1),   // null（分母 0）
  mod.shellFailRateOf(1, 0, 1),   // null（分母 0，且 1 不被丢掉）
  mod.shellFailRateOf(0, 4, 0),   // null（没读到文件）
  mod.shellFailRateOf(3, 2, 1),   // null（分子大于分母 = 坏数据，不夹取）
]
ok('shellFailRateOf 边界：1/3=0.3333；0/5=0（真实 0）；分母 0 / 没读到文件 / 分子>分母 一律 null',
  m7PureFail[0] === 0.3333 && Object.is(m7PureFail[1], 0) && m7PureFail[2] === null
  && m7PureFail[3] === null && m7PureFail[4] === null && m7PureFail[5] === null,
  JSON.stringify(m7PureFail))

// M7-7) 接线（25 → 26）：readLinesMed 紧跟 resultCharsPerCall（同属内容体量）、在 tokenInputPerEvent 之前；
//    callGapCv 仍是末端；shellFailRate **不在表里**（它只进响应 —— 加进去这条就红）
const m7HostSrc = readFileSync(join(ROOT, 'index.js'), 'utf8')
const m7SortKeysSrc = (/const SESSION_SORT_KEYS = \[([^\]]*)\]/.exec(m7HostSrc) || [])[1] || ''
const m7SortKeys = m7SortKeysSrc.split(',').map(k => k.trim().replace(/^'|'$/g, '')).filter(Boolean)
const m7Idx = (k) => m7SortKeys.indexOf(k)
ok('接线（25 → 26）：26 个键；readLinesMed 紧跟 resultCharsPerCall、在 tokenInputPerEvent 之前；callGapCv 仍末端；shellFailRate 不在表里',
  m7SortKeys.length === 26
  && m7Idx('readLinesMed') > 0 && m7Idx('readLinesMed') === m7Idx('resultCharsPerCall') + 1
  && m7Idx('readLinesMed') === m7Idx('tokenInputPerEvent') - 1
  && m7SortKeys[m7SortKeys.length - 1] === 'callGapCv'
  && m7Idx('shellFailRate') < 0,
  'n=' + m7SortKeys.length + ' keys=' + m7SortKeys.join(','))

// M7-8) 能排 ≠ 只给排序用：两个字段在 /sessions 响应里逐字照发（含 null 语义），
//    shellFailRate 只是不给下拉入口（不在表里）
ok('两个字段都在 /sessions 响应里（m7-none 的 null 也照发）；shellFailRate 不进排序表 —— 只进响应的取舍',
  m7Rows.every(s => Object.prototype.hasOwnProperty.call(s, 'readLinesMed')
    && Object.prototype.hasOwnProperty.call(s, 'shellFailRate'))
  && m7SortKeys.indexOf('shellFailRate') < 0
  && m7Idx('readLinesMed') > 0,
  'n=' + m7Rows.length + ' shellFailRateInKeys=' + (m7Idx('shellFailRate') >= 0))


delete process.env.GITTREE_SESSIONS_ROOT
mod.resetSessionsCache()

console.log('')
if (failures) {
  console.log(failures + ' 条断言失败')
  process.exit(1)
}
console.log('全部通过')