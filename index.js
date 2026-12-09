/**
 * GitTree「上方工具条」的 Host 半边：
 *  - GET  /git-tree/apps      → 当前允许的工具条条目（**不含可执行命令**，只含展示信息）
 *  - POST /git-tree/launch    → 按 id 启动一个已配置的软件/项目/链接
 *  - GET  /git-tree/icon/<id> → 该条目的自定义图标（apps.json 里 icon 指向的文件）
 *
 * 为什么 Host 端要有一份：浏览器里点一下不能直接拉起本机程序，
 * 必须由 Host 执行；同时「能启动什么」只在磁盘配置里，请求体只送 id，
 * 所以前端无法把任意命令塞进来执行。
 */

import { spawn } from 'node:child_process'
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Cordis 插件名。 */
export const name = 'git-tree-apps'

/** 需要路由与外层信任栅栏。 */
export const inject = ['webServer', 'connection']

const HERE = dirname(fileURLToPath(import.meta.url))
const CONFIG_PATH = join(HERE, 'apps.json')
const ICON_DIR = join(HERE, 'icons')
const ROUTE = '/git-tree'
const MAX_BODY = 16 * 1024

/** 配置缓存（按 mtime 失效，改 apps.json 不用重启）。 */
let cached = { mtime: 0, apps: [] }

const KINDS = new Set(['url', 'exe', 'dir', 'shell', 'file'])

/**
 * 规范化 `projects[]`（项目级条目）：一条软件可以挂多个具体工程/模型/文件。
 * 只接受「绝对路径或 http(s)」，且 id 必须唯一 —— 浏览器只能送 id，送不了路径。
 */
function readProjects(item) {
  const list = Array.isArray(item.projects) ? item.projects : []
  const seen = new Set()
  const out = []
  for (const p of list) {
    if (!p || typeof p !== 'object') continue
    const pid = typeof p.id === 'string' ? p.id.trim() : ''
    const path = typeof p.path === 'string' ? p.path.trim() : ''
    if (!pid || !path || seen.has(pid)) continue
    const kind = typeof p.kind === 'string' && KINDS.has(p.kind) ? p.kind : ''
    if (kind !== 'url' && !isAbsolute(path)) continue
    seen.add(pid)
    out.push({
      id: pid,
      label: typeof p.label === 'string' && p.label ? p.label : pid,
      path,
      kind,
      args: Array.isArray(p.args) ? p.args.filter(a => typeof a === 'string') : [],
      note: typeof p.note === 'string' ? p.note : '',
    })
  }
  return out
}

/** 读取并规范化 apps.json；坏条目直接跳过，不让一条写错拖垮整条工具条。 */
function readApps() {
  let stat
  try {
    stat = statSync(CONFIG_PATH)
  } catch {
    cached = { mtime: 0, apps: [] }
    return cached.apps
  }
  if (stat.mtimeMs === cached.mtime) return cached.apps
  let raw
  try {
    raw = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'))
  } catch {
    cached = { mtime: stat.mtimeMs, apps: [] }
    return cached.apps
  }
  const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.apps) ? raw.apps : [])
  const seen = new Set()
  const apps = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    if (!id || seen.has(id)) continue
    const kind = typeof item.kind === 'string' && KINDS.has(item.kind) ? item.kind : 'exe'
    const target = typeof item.target === 'string' ? item.target.trim() : ''
    if (!target) continue
    seen.add(id)
    apps.push({
      id,
      label: typeof item.label === 'string' && item.label ? item.label : id,
      color: typeof item.color === 'string' ? item.color : '#3B82F6',
      glyph: typeof item.glyph === 'string' ? item.glyph : '',
      icon: typeof item.icon === 'string' && item.icon ? item.icon : '',
      kind,
      target,
      args: Array.isArray(item.args) ? item.args.filter(a => typeof a === 'string') : [],
      cwd: typeof item.cwd === 'string' ? item.cwd : '',
      projects: readProjects(item),
      // 给前端看的说明，方便别人照着配
      note: typeof item.note === 'string' ? item.note : '',
    })
  }
  cached = { mtime: stat.mtimeMs, apps }
  return apps
}

/** 只把展示字段发给浏览器（命令与项目绝对路径永远不出 Host）。 */
function publicApp(app) {
  return {
    id: app.id,
    label: app.label,
    color: app.color,
    glyph: app.glyph,
    hasIcon: app.icon !== '',
    kind: app.kind,
    note: app.note,
    // 项目菜单只用得到 id/label；path 留在 Host，启动时按 id 解析
    projects: (app.projects || []).map(p => ({ id: p.id, label: p.label, hasPath: true })),
    projectCount: (app.projects || []).length,
  }
}

function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

function methodNotAllowed(res, allow) {
  res.statusCode = 405
  res.setHeader('allow', allow)
  res.end()
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.byteLength
    if (size > MAX_BODY) {
      req.resume()
      return null
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size).toString('utf8')
}

/** Windows 上「用默认程序打开某个 URL/文件/目录」最省事的写法，且不经过 shell 拼接。 */
function launchDetached(command, args, options) {
  const child = spawn(command, args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
    ...options,
  })
  child.on('error', () => { /* 启动失败由结果轮询/下一次点击体现，不在日志里刷屏 */ })
  child.unref()
}

/** 打开一个路径/链接（默认程序）。dir 用资源管理器。 */
function openPath(path) {
  if (process.platform === 'win32') launchDetached('explorer.exe', [path], {})
  else if (process.platform === 'darwin') launchDetached('open', [path], {})
  else launchDetached('xdg-open', [path], {})
}

function openUrl(url) {
  if (!/^https?:\/\//i.test(url)) return false
  if (process.platform === 'win32') launchDetached('cmd', ['/c', 'start', '', url], {})
  else if (process.platform === 'darwin') launchDetached('open', [url], {})
  else launchDetached('xdg-open', [url], {})
  return true
}

/**
 * 执行一个条目。target 里的 `{cwd}` 用调用方给的当前工作目录替换，
 * 且替换后必须仍是绝对路径（避免被拼成任意命令）。
 *
 * 给了 project（项目级条目）时：exe 类把项目路径作为第一个参数传进去
 * （SolidWorks / 立创EDA 都是「exe <文件>」这种用法），其余类直接打开项目路径。
 * @returns {{ ok: true, launched: object } | { ok: false, code: string, message: string }}
 */
function runApp(app, context, payload) {
  const cwdInput = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : ''
  const cwd = cwdInput && isAbsolute(cwdInput) && existsSync(cwdInput) ? resolve(cwdInput) : ''

  // ── 项目级：先在磁盘配置里按 id 解析（浏览器送不了路径） ──
  const projectId = typeof payload.projectId === 'string' ? payload.projectId.trim() : ''
  let project = null
  if (projectId) {
    project = (app.projects || []).find(p => p.id === projectId) || null
    if (!project) return { ok: false, code: 'unknown-project', message: `「${app.label}」下没有项目 ${projectId}` }
    const pkind = project.kind || app.kind
    if (pkind === 'url') {
      if (!openUrl(project.path)) return { ok: false, code: 'bad-target', message: 'url 必须是 http(s) 开头' }
      return { ok: true, launched: { app: app.label, project: project.label, path: project.path } }
    }
    if (!existsSync(project.path)) {
      return { ok: false, code: 'missing-project', message: `项目文件不存在：${project.path}` }
    }
    if (app.kind === 'exe') {
      let exe = app.target.replace(/\{cwd\}/g, cwd)
      if (isAbsolute(exe) && !existsSync(exe)) {
        return { ok: false, code: 'missing-exe', message: `找不到可执行文件：${exe}` }
      }
      const extra = project.args.concat(app.args).map(a => a.replace(/\{cwd\}/g, cwd))
      launchDetached(exe, [project.path, ...extra], { cwd: app.cwd || cwd || undefined })
      return { ok: true, launched: { app: app.label, project: project.label, path: project.path } }
    }
    // dir/file/shell：直接打开项目路径（shell 类不支持项目，按打开文件处理）
    openPath(project.path)
    return { ok: true, launched: { app: app.label, project: project.label, path: project.path } }
  }

  let target = app.target.replace(/\{cwd\}/g, cwd)
  if (app.kind !== 'url' && app.kind !== 'shell' && target.includes('\uFFFD')) {
    return { ok: false, code: 'bad-config', message: '无法解析的路径' }
  }

  if (app.kind === 'url') {
    // 只允许 http/https，避免把 file: / javascript: 送进系统打开器
    if (!openUrl(target)) return { ok: false, code: 'bad-target', message: 'url 必须是 http(s) 开头' }
    return { ok: true, launched: { app: app.label, path: target } }
  }

  if (app.kind === 'dir' || app.kind === 'file') {
    if (!isAbsolute(target)) return { ok: false, code: 'bad-target', message: '路径必须是绝对路径' }
    const path = app.kind === 'file' ? target : (existsSync(target) ? target : cwd)
    if (!path) return { ok: false, code: 'bad-target', message: '没有可打开的路径' }
    openPath(path)
    return { ok: true, launched: { app: app.label, path } }
  }

  if (app.kind === 'shell') {
    // 明确标记为 shell 的条目才走命令行（给 exe + 参数不好写的老软件用）
    if (process.platform === 'win32') {
      launchDetached('cmd', ['/c', target], { cwd: app.cwd || cwd || undefined })
    } else {
      launchDetached('/bin/sh', ['-c', target], { cwd: app.cwd || cwd || undefined })
    }
    return { ok: true, launched: { app: app.label, path: target } }
  }

  // exe：target 是可执行文件绝对路径或 PATH 名，参数逐个传（永不拼 shell 串）
  if (isAbsolute(target) && !existsSync(target)) {
    return { ok: false, code: 'missing-exe', message: `找不到可执行文件：${target}` }
  }
  const args = app.args.map(a => a.replace(/\{cwd\}/g, cwd))
  if (cwd && !app.args.length) args.push(cwd)
  launchDetached(target, args, {
    cwd: app.cwd || cwd || undefined,
  })
  return { ok: true, launched: { app: app.label, path: cwd || target } }
}

/**
 * Host 插件体：注册三条路由。
 * @param ctx Cordis 上下文（webServer / connection 由 inject 保证）。
 */
export function apply(ctx) {
  const fence = (req, res) => {
    const connection = ctx.get('connection')
    const rejection = connection && typeof connection.requestRejection === 'function'
      ? connection.requestRejection(req)
      : undefined
    if (rejection === undefined) return false
    res.statusCode = rejection
    res.end()
    return true
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: `${ROUTE}/apps`,
    handler: async (req, res) => {
      if (fence(req, res)) return
      if (req.method !== 'GET') return methodNotAllowed(res, 'GET')
      sendJson(res, 200, { apps: readApps().map(publicApp) })
    },
  }), 'git-tree: GET /git-tree/apps')

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: `${ROUTE}/icon`,
    handler: async (req, res) => {
      if (fence(req, res)) return
      if (req.method !== 'GET') return methodNotAllowed(res, 'GET')
      const pathname = new URL(String(req.url), 'http://localhost').pathname
      const id = decodeURIComponent(pathname.slice(`${ROUTE}/icon`.length).replace(/^\//, ''))
      const app = readApps().find(entry => entry.id === id)
      if (!app || !app.icon) return sendJson(res, 404, { code: 'not-found' })
      const file = resolve(ICON_DIR, app.icon)
      // 图标只能来自 icons/ 目录，防止 ../ 读到别处
      if (!file.startsWith(resolve(ICON_DIR)) || !existsSync(file)) return sendJson(res, 404, { code: 'not-found' })
      res.statusCode = 200
      res.setHeader('content-type', file.endsWith('.svg') ? 'image/svg+xml' : 'image/png')
      res.setHeader('cache-control', 'public, max-age=300')
      createReadStream(file).on('error', () => { try { res.end() } catch { /* ignore */ } }).pipe(res)
    },
  }), 'git-tree: GET /git-tree/icon/<id>')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: `${ROUTE}/launch`,
    handler: async (req, res) => {
      if (fence(req, res)) return
      if (req.method !== 'POST') return methodNotAllowed(res, 'POST')
      const essence = String(req.headers['content-type']).split(';', 1)[0].trim().toLowerCase()
      if (essence !== 'application/json') return sendJson(res, 415, { code: 'unsupported-media-type' })
      let text
      try {
        text = await readBody(req)
      } catch {
        return sendJson(res, 400, { code: 'bad-request' })
      }
      if (text === null) return sendJson(res, 413, { code: 'payload-too-large' })
      let payload
      try {
        payload = JSON.parse(text)
      } catch {
        return sendJson(res, 400, { code: 'bad-json' })
      }
      const id = payload && typeof payload.id === 'string' ? payload.id : ''
      const app = readApps().find(entry => entry.id === id)
      if (!app) return sendJson(res, 404, { code: 'unknown-app', message: `apps.json 里没有 ${id}` })
      const result = runApp(app, ctx, payload)
      sendJson(res, result.ok ? 200 : 400, result)
    },
  }), 'git-tree: POST /git-tree/launch')
}
