/* dsh-git-tree · 浏览器半边（client.js）
 *
 * 在 DSH 右侧栏把一次会话画成「多泳道事件图」：主会话是蓝色泳道，开子代理时父泳道
 * 分叉出一条彩色光线到新泳道，每个事件按类型用不同的圆圈/方块表示（审查、提交、推送、
 * 测试、错误、产物、等待、交叉引用、派发、分叉、合流）。
 *
 * 为什么是这种写法：这个文件被 DSH 原样拼接进浏览器当**经典脚本**执行（不是 ES module、
 * 没有构建步骤），所以整文件只能用一个 IIFE 包住，禁止 import / export / JSX，require
 * 也只能取 'react'。纯函数放模块顶层并挂到 window.__DSH_GITTREE_DEBUG__ 供自测脚本用。
 */
(function () {
  'use strict';

  /* ===== 几何与配色（照 Lancer 原值，别改） ===== */
  const ROW_H = 26; // 常规行高
  const DENSE_ROW_H = 9; // 总览模式行高（压扁成点阵）
  const LANE_W = 112; // 泳道列间距：顶部要放得下会话/子代理卡片
  const LANE_X0 = 14; // lane 0 的 x
  const MAX_ROWS = 1200; // 行数上限（超出只留尾部，且不会把一次派发切开）
  const MAX_BEAMS = 128; // 流动光线上限，超出只画静态底轨
  const GLYPH_MASK_R = 6.5; // 泳道线在节点处挖洞的半径（略大于最大图形半径）
  const LANE_COLORS = ['#3B82F6', '#8B5CF6', '#10B981', '#DB2777']; // 蓝 紫 绿 粉
  const EMPTY = [];

  const PKG = '@local/dsh-git-tree';
  const TAB_KIND = 'gittree';

  /* ===== glyph 表（名称 ↔ 中文，tooltip 与图例用） ===== */
  const GLYPHS = {
    review: { label: '审查', hint: '带勾圆圈' },
    commit: { label: '提交', hint: '空心圆' },
    push: { label: '推送', hint: '实心圆' },
    test: { label: '测试', hint: '绿 ✓ / 红 ✕' },
    error: { label: '错误', hint: '红实心圆 !' },
    retry: { label: '重试', hint: '红描边 ↻' },
    artifact: { label: '产物', hint: '折角方块' },
    wait: { label: '等待', hint: '琥珀圆环' },
    xref: { label: '交叉引用', hint: '虚线圆环' },
    handoff: { label: '派发', hint: '菱形' },
    start: { label: '开始', hint: '小空心圆环' },
    fork: { label: '分叉', hint: '空心圆环' },
    merge: { label: '合流', hint: '双环' },
    tool: { label: '工具', hint: '小圆点' },
    app: { label: '调用', hint: '工具条图标' },
  };

  /* ===== 上方工具条：Host 不可用时的兜底清单（只有展示信息） ===== */
  const FALLBACK_APPS = [
    { id: 'github', label: 'GitHub', color: '#24292f', glyph: 'GH' },
    { id: 'solidworks', label: 'SOLIDWORKS', color: '#C8102E', glyph: 'SW' },
    { id: 'lceda', label: '立创EDA Pro', color: '#1F6FEB', glyph: 'EDA' },
    { id: 'forma', label: 'forma', color: '#7C3AED', glyph: 'F' },
  ];

  /* ===== 光线层（照 Lancer light-ui 的做法：曲线画入 + 头部亮点 + 落点脉冲，rAF 驱动） =====
   * 为什么用 rAF 手写而不是 React state：每帧 60 次 setState 会拖垮面板，
   * 这里只改 SVG 属性；组件只负责在点击时调用 emit()。 */
  function createBeamLayer(svg) {
    if (!svg) return null;
    const NS = 'http://www.w3.org/2000/svg';
    const host = svg.querySelector('g') || svg;
    const beams = new Set();
    let alive = true;
    let raf = 0;

    const reduced = function () {
      try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (err) { return false; }
    };
    const ease = function (t) { return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; };

    function route(from, to) {
      const dx = to.x - from.x;
      const dy = to.y - from.y;
      const dist = Math.max(1, Math.sqrt(dx * dx + dy * dy));
      // 一点侧向弓形，避免多条光线完全重叠；随机但幅度受控
      const bow = (Math.random() * 2 - 1) * Math.min(56, dist * 0.16);
      const mx = (from.x + to.x) / 2 + (dy / dist) * bow;
      const my = (from.y + to.y) / 2 - (dx / dist) * bow;
      return { d: 'M ' + from.x + ' ' + from.y + ' Q ' + mx + ' ' + my + ' ' + to.x + ' ' + to.y, dist: dist };
    }

    function frame(now) {
      raf = 0;
      if (!alive) return;
      beams.forEach(function (b) {
        const age = now - b.t0;
        const t = Math.min(1, age / b.draw);
        const e = ease(t);
        b.path.setAttribute('stroke-dashoffset', String(1 - e));
        try {
          const pt = b.path.getPointAtLength(e * b.dist);
          b.head.setAttribute('cx', String(pt.x));
          b.head.setAttribute('cy', String(pt.y));
        } catch (err) { /* 路径不可测（隐藏时）就只跑虚线 */ }
        b.head.setAttribute('opacity', t < 0.06 ? String(t / 0.06) : '1');
        if (t >= 1) {
          const hitT = Math.min(1, (age - b.draw) / b.fade);
          b.hit.setAttribute('opacity', String(0.85 * (1 - hitT)));
          b.hit.setAttribute('r', String(3 + hitT * 10));
          b.path.setAttribute('opacity', String(Math.max(0, 1 - hitT * (b.fade / 260))));
          b.head.setAttribute('opacity', String(Math.max(0, 1 - hitT * 2)));
          if (hitT >= 1) {
            try { b.path.remove(); b.head.remove(); b.hit.remove(); } catch (err) { /* ignore */ }
            beams.delete(b);
          }
        }
      });
      if (beams.size) raf = requestAnimationFrame(frame);
    }

    function emit(fromVp, toVp, color) {
      if (!alive || !fromVp || !toVp) return;
      if (beams.size >= 8) return; // 并发上限，超了就不发（不影响功能）
      // 调用方给的是视口坐标，这里换算成图层自己的局部坐标
      let lr = { left: 0, top: 0 };
      try { lr = svg.getBoundingClientRect(); } catch (err) { /* ignore */ }
      const from = { x: fromVp.x - lr.left, y: fromVp.y - lr.top };
      const to = { x: toVp.x - lr.left, y: toVp.y - lr.top };
      const c = color || '#3B82F6';
      const r = route(from, to);
      const path = document.createElementNS(NS, 'path');
      path.setAttribute('d', r.d);
      path.setAttribute('fill', 'none');
      path.setAttribute('stroke', c);
      path.setAttribute('stroke-width', '2');
      path.setAttribute('stroke-linecap', 'round');
      path.setAttribute('filter', 'url(#gt-beam-glow)');
      path.setAttribute('pathLength', '1');
      path.setAttribute('stroke-dasharray', '1');
      path.setAttribute('stroke-dashoffset', reduced() ? '0' : '1');
      const head = document.createElementNS(NS, 'circle');
      head.setAttribute('r', '3.2');
      head.setAttribute('fill', '#fff');
      head.setAttribute('filter', 'url(#gt-beam-glow)');
      head.setAttribute('opacity', reduced() ? '0' : '1');
      const hit = document.createElementNS(NS, 'circle');
      hit.setAttribute('cx', String(to.x));
      hit.setAttribute('cy', String(to.y));
      hit.setAttribute('r', '3');
      hit.setAttribute('fill', c);
      hit.setAttribute('opacity', '0');
      try {
        host.appendChild(path);
        host.appendChild(head);
        host.appendChild(hit);
      } catch (err) { return; }
      const beam = {
        path: path, head: head, hit: hit, dist: r.dist,
        t0: (typeof performance !== 'undefined' ? performance.now() : Date.now()),
        draw: reduced() ? 0 : 760,
        fade: reduced() ? 320 : 240,
      };
      beams.add(beam);
      if (!reduced() && !raf) raf = requestAnimationFrame(frame);
    }

    return {
      emit: emit,
      destroy: function () {
        alive = false;
        if (raf) { try { cancelAnimationFrame(raf); } catch (err) { /* ignore */ } raf = 0; }
        beams.forEach(function (b) {
          try { b.path.remove(); b.head.remove(); b.hit.remove(); } catch (err) { /* ignore */ }
        });
        beams.clear();
      },
    };
  }

  /** 每个会话在本机记过的「调用」事件（本地事件，不写会话日志）。 */
  function readCalls(sessionId) {
    if (!sessionId) return EMPTY;
    try {
      const raw = window.localStorage.getItem('dsh.gittree.calls.v1.' + sessionId);
      const list = raw ? JSON.parse(raw) : null;
      return Array.isArray(list) ? list.filter(Boolean).slice(-120) : EMPTY;
    } catch (err) {
      return EMPTY;
    }
  }

  function saveCalls(sessionId, list) {
    if (!sessionId) return;
    try {
      window.localStorage.setItem('dsh.gittree.calls.v1.' + sessionId, JSON.stringify(list.slice(-120)));
    } catch (err) { /* 隐私模式写不进去就算了 */ }
  }

  /* ===== 名称分类表 ===== */
  const REVIEW_NAMES = new Set([
    'team_status_check', 'team_board', 'team_task_get', 'team_task_list',
    'cordis_inspect_query', 'cordis_inspect_list',
  ]);
  const REVIEW_HINTS = ['review', 'inspect', 'check'];
  const COMMIT_NAMES = new Set(['write', 'edit', 'apply_patch', 'str_replace', 'multi_edit']);
  const PUSH_NAMES = new Set(['plugin_manager', 'matrix_publish', 'video_ship', 'present']);
  const ARTIFACT_NAMES = new Set(['mcp__forma__export', 'pcb_build', 'video_from_run', 'video_idea_to_film']);
  const WAIT_NAMES = new Set(['wait_agent', 'ask_user_question']);
  const XREF_NAMES = new Set(['send_message', 'list_agents']);
  const HANDOFF_NAMES = new Set(['team_dispatch', 'team_task_create', 'team_task_update', 'skill']);
  const LAUNCH_NAMES = new Set(['subagent', 'subagent_fork', 'workflow', 'team_dispatch']);
  const READ_NAMES = new Set(['read', 'grep', 'glob']);
  const SHELL_NAMES = new Set(['bash', 'pwsh', 'shell', 'sh', 'powershell', 'cmd', 'zsh']);

  const TEST_RE = /\b(pytest|vitest|jest|npm (run )?test|pnpm (run )?test|cargo test|tsc|eslint)\b/i;
  const COMMIT_RE = /\bgit\s+commit\b/i;
  const GIT_PUSH_RE = /\bgit\s+push\b/i;
  const PUSH_RE = /\bgit\s+push\b|\bnpm\s+publish\b|\bpnpm\s+publish\b|\bgh\s+release\b/i;

  /* ===== 基础工具函数 ===== */
  function num(v, d) {
    return typeof v === 'number' && isFinite(v) ? v : d;
  }

  function oneLine(s, max) {
    const text = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
    return text.length > max ? text.slice(0, max) + '…' : text;
  }

  function baseName(p) {
    const s = String(p == null ? '' : p);
    const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
    return i >= 0 ? s.slice(i + 1) : s;
  }

  // 任何外部 JSON.parse 都必须兜住：argsRaw 可能半截、可能不是 JSON
  function safeParse(raw) {
    if (typeof raw !== 'string' || !raw) return null;
    try {
      const v = JSON.parse(raw);
      return v && typeof v === 'object' ? v : null;
    } catch (err) {
      return null;
    }
  }

  function toolNameOf(ev) {
    if (!ev || typeof ev !== 'object') return '';
    if (typeof ev.name === 'string' && ev.name) return ev.name;
    if (ev.call && typeof ev.call.name === 'string' && ev.call.name) return ev.call.name;
    return '';
  }

  function rawArgsText(ev) {
    if (!ev || typeof ev !== 'object') return '';
    if (typeof ev.argsRaw === 'string') return ev.argsRaw;
    if (ev.call && typeof ev.call.argsRaw === 'string') return ev.call.argsRaw;
    if (ev.args && typeof ev.args === 'object') {
      try {
        return JSON.stringify(ev.args);
      } catch (err) {
        return '';
      }
    }
    return '';
  }

  /** 派发参数里的任务原文（brief / prompt / description / task 都认）。 */
  function briefOfSource(ev) {
    const args = parsedArgs(ev) || {};
    const raw = (typeof args.brief === 'string' && args.brief)
      || (typeof args.prompt === 'string' && args.prompt)
      || (typeof args.description === 'string' && args.description)
      || (typeof args.task === 'string' && args.task)
      || '';
    return oneLine(raw, 200);
  }

  /**
   * 取工具参数。
   * 注意：真实 Chat 节点里的 `node.args` 是惰性 PartialArguments 视图（只有 field()/text()），
   * 直接读 `.command`/`.prompt` 全是 undefined —— 所以必须优先解析 argsRaw 那段 JSON，
   * 否则 git push / git commit / 派发 brief 在真实会话里全都识别不到。
   */
  function parsedArgs(ev) {
    if (!ev) return null;
    const parsed = safeParse(rawArgsText(ev));
    if (parsed) return parsed;
    if (ev.args && typeof ev.args === 'object') {
      try {
        if (Object.keys(ev.args).length) return ev.args;
      } catch (err) { /* 视图对象读不到键就算了 */ }
    }
    return null;
  }

  function commandOf(ev) {
    const args = parsedArgs(ev);
    if (args && typeof args.command === 'string') return args.command;
    return '';
  }

  function hasText(node) {
    if (!node || !Array.isArray(node.blocks)) return false;
    for (let i = 0; i < node.blocks.length; i += 1) {
      const b = node.blocks[i];
      if (b && b.kind === 'text' && typeof b.text === 'string' && b.text.trim()) return true;
    }
    return false;
  }

  function assistantText(node) {
    if (!node || !Array.isArray(node.blocks)) return '';
    const parts = [];
    for (let i = 0; i < node.blocks.length; i += 1) {
      const b = node.blocks[i];
      if (b && b.kind === 'text' && typeof b.text === 'string') parts.push(b.text);
    }
    return parts.join(' ');
  }

  function contentText(node) {
    if (!node) return '';
    if (typeof node.content === 'string') return node.content;
    if (Array.isArray(node.content)) {
      return node.content
        .map(function (c) {
          if (typeof c === 'string') return c;
          if (c && typeof c.text === 'string') return c.text;
          if (c && typeof c.content === 'string') return c.content;
          return '';
        })
        .join(' ');
    }
    if (Array.isArray(node.blocks)) return assistantText(node);
    return '';
  }

  function isLaunchName(name) {
    if (!name) return false;
    if (LAUNCH_NAMES.has(name)) return true;
    return name.indexOf('subagent') === 0;
  }

  /* ===== 分类：glyph 表（用户口述优先） ===== */
  function classify(node, ctx) {
    ctx = ctx || {};
    if (!node || typeof node !== 'object') return 'tool';
    const kind = node.kind;
    const name = toolNameOf(node);
    const command = commandOf(node);

    // 非工具节点先按 kind 判
    if (kind === 'turn-error') return 'error';
    if (kind === 'model-retry') return 'retry';
    if (kind === 'compaction') return 'wait';
    if (kind === 'command') return 'xref';
    if (kind === 'user') return 'start';
    if (kind === 'assistant') {
      // 只有 reasoning / tool-call 的 assistant 步不算独立事件（结果行承载）
      if (!hasText(node)) return 'tool';
      return ctx.lastOfTurn === true ? 'push' : 'tool';
    }

    const isError = node.isError === true;
    const isTest = TEST_RE.test(command) || TEST_RE.test(name);
    // 测试失败必须仍归 test（渲染成红 ✕），否则「失败」信号会被 error 盖掉
    if (isTest) return 'test';
    if (isError) return 'error';
    if (REVIEW_NAMES.has(name)) return 'review';
    for (let i = 0; i < REVIEW_HINTS.length; i += 1) {
      if (name.indexOf(REVIEW_HINTS[i]) >= 0) return 'review';
    }
    // office_ 在「提交」与「产物」两行都出现，按规格表格顺序取「提交」
    if (COMMIT_NAMES.has(name) || name.indexOf('office_') === 0 || COMMIT_RE.test(command)) return 'commit';
    if (PUSH_NAMES.has(name) || PUSH_RE.test(command)) return 'push';
    if (ARTIFACT_NAMES.has(name)) return 'artifact';
    if (WAIT_NAMES.has(name)) return 'wait';
    if (XREF_NAMES.has(name)) return 'xref';
    if (HANDOFF_NAMES.has(name)) return 'handoff';
    return 'tool';
  }

  /* ===== 标题 / 摘要 ===== */
  function summarize(name, ev) {
    const args = parsedArgs(ev) || {};
    const command = commandOf(ev);
    let what = '';
    if (command) what = command;
    else if (typeof args.path === 'string') what = args.path;
    else if (typeof args.file_path === 'string') what = args.file_path;
    else if (typeof args.pattern === 'string') what = args.pattern;
    else if (typeof args.query === 'string') what = args.query;
    else if (typeof args.url === 'string') what = args.url;
    else if (typeof args.title === 'string') what = args.title;
    else if (typeof args.subject === 'string') what = args.subject;
    else if (typeof args.text === 'string') what = args.text;
    else if (typeof args.description === 'string') what = args.description;
    else if (typeof args.agent === 'string') what = args.agent;
    else if (typeof args.name === 'string') what = args.name;

    let title;
    if (command) {
      if (GIT_PUSH_RE.test(command)) title = 'git push';
      else if (COMMIT_RE.test(command)) title = 'git commit';
      else {
        const m = TEST_RE.exec(command);
        if (m) title = name + ' ' + String(m[0]).toLowerCase().replace(/\s+/g, ' ');
        else title = name + ' ' + oneLine(command, 56);
      }
    } else {
      title = what ? name + ' ' + oneLine(baseName(what), 56) : name;
    }
    const detailSource = command || rawArgsText(ev) || what;
    return { title: oneLine(title, 90), detail: oneLine(detailSource, 160) };
  }

  /* ===== 泳道几何 ===== */
  /** 毫秒 → 「2m14s」；用于合并行上的耗时。 */
  function fmtDuration(ms) {
    if (typeof ms !== 'number' || !isFinite(ms) || ms < 0) return '—';
    const total = Math.round(ms / 1000);
    if (total < 60) return total + 's';
    const m = Math.floor(total / 60);
    const s = total % 60;
    if (m < 60) return m + 'm' + (s ? s + 's' : '');
    return Math.floor(m / 60) + 'h' + (m % 60) + 'm';
  }

  function laneX(i) {
    return LANE_X0 + i * LANE_W;
  }

  function rowY(i) {
    return i * ROW_H + ROW_H / 2;
  }

  /* ===== 折叠算法 ===== */
  function childLabel(launch, entry, k) {
    // 工具参数里的 name 就是模型给这个子代理起的名字，比按顺序对 catalog 更可靠
    if (launch && typeof launch.argsName === 'string' && launch.argsName) return launch.argsName;
    if (entry) {
      const named = entry.name || entry.label;
      if (typeof named === 'string' && named) return named;
    }
    const args = parsedArgs(launch && launch.source);
    if (args && typeof args.name === 'string' && args.name) return args.name;
    if (args && typeof args.label === 'string' && args.label) return args.label;
    return '子代理 #' + (k + 1);
  }

  function buildRelayTree(nodes, runningCalls, catalog, outlines, localCalls) {
    const nodeList = Array.isArray(nodes) ? nodes : EMPTY;
    const runList = Array.isArray(runningCalls) ? runningCalls : EMPTY;
    const outlineMap = outlines && typeof outlines === 'object' ? outlines : null;
    const callList = Array.isArray(localCalls) ? localCalls : EMPTY;
    const catalogList = (Array.isArray(catalog) ? catalog : EMPTY).filter(function (e) {
      return e && typeof e === 'object' && e.mode !== 'external';
    });

    // 已经有结果行的 callId：runningCalls 里若还残留同一次调用，不能重复画一条泳道/一行
    const finishedCallIds = new Set();
    nodeList.forEach(function (n) {
      if (n && n.kind === 'tool-result' && n.callId) finishedCallIds.add(n.callId);
    });

    /* callId → 发出它的那个助手步（turn:step）。
     * 同一助手步里的多个 tool-call 是并行派发，视觉上应该从同一个节点呈扇形分叉。 */
    const stepOfCall = Object.create(null);
    nodeList.forEach(function (n) {
      if (!n || n.kind !== 'assistant' || !Array.isArray(n.blocks)) return;
      const anchor = String(num(n.turn, 0)) + ':' + String(num(n.step, 0));
      n.blocks.forEach(function (b) {
        if (b && b.kind === 'tool-call' && b.callId) stepOfCall[b.callId] = anchor;
      });
    });

    // 一轮里最后一条含文本的 assistant = 交付点（push）
    const lastAssistantSeq = new Map();
    nodeList.forEach(function (n, i) {
      if (!n || n.kind !== 'assistant' || !hasText(n)) return;
      const key = n.turn == null ? 's' + i : 't' + n.turn;
      const seq = num(n.seq, i);
      const prev = lastAssistantSeq.get(key);
      if (prev == null || seq >= prev) lastAssistantSeq.set(key, seq);
    });
    const isLastAssistant = function (n, i) {
      if (!n || n.kind !== 'assistant' || !hasText(n)) return false;
      const key = n.turn == null ? 's' + i : 't' + n.turn;
      return lastAssistantSeq.get(key) === num(n.seq, i);
    };

    /* ---- 1) 收集「开子代理」事件，按发生时间分配泳道 ---- */
    const launches = [];
    nodeList.forEach(function (n, i) {
      if (!n || n.kind !== 'tool-result' || !isLaunchName(toolNameOf(n))) return;
      const time = num(n.time, 0);
      const hasCallTime = typeof n.callTime === 'number' && isFinite(n.callTime);
      launches.push({
        source: n,
        name: toolNameOf(n),
        callId: n.callId || 'call-' + i,
        sortTime: hasCallTime ? n.callTime : time,
        endTime: time,
        seq: num(n.seq, i),
        hasResult: true,
        lane: null,
        label: '',
        forkDraft: null,
        startDraft: null,
        mergeDraft: null,
      });
    });
    runList.forEach(function (c, i) {
      if (!c || !isLaunchName(toolNameOf(c))) return;
      if (c.callId && finishedCallIds.has(c.callId)) return;
      launches.push({
        source: c,
        name: toolNameOf(c),
        callId: c.callId || 'running-' + i,
        sortTime: num(c.time, 0),
        endTime: Infinity,
        seq: nodeList.length + i,
        hasResult: false,
        lane: null,
        label: '',
        forkDraft: null,
        startDraft: null,
        mergeDraft: null,
      });
    });
    launches.sort(function (a, b) {
      return a.sortTime - b.sortTime || a.seq - b.seq;
    });

    // 先判定成败与参数名，再决定哪些派发真的开了分支
    launches.forEach(function (L) {
      L.isError = Boolean(L.source && L.source.isError === true);
      const a = parsedArgs(L.source);
      L.argsName = a && typeof a.name === 'string' && a.name ? a.name
        : (a && typeof a.label === 'string' && a.label ? a.label : '');
      // 「同一个节点派发多个子代理」的锚点 = 发出这批 tool-call 的那个助手步
      L.anchor = (L.callId && stepOfCall[L.callId]) || '';
    });

    /* 失败的派发不会产生子会话：不能给它开泳道，否则后面所有泳道标签整体错位一位。
     * 它仍然作为主泳道上的普通（错误）行出现。 */
    const branches = launches.filter(function (L) { return !L.isError; });

    const lanes = [{
      index: 0,
      id: 'main',
      label: '主会话',
      color: LANE_COLORS[0],
      parentLane: -1,
      startRowId: null,
      endRowId: null,
      active: false,
      forkRowId: null,
      lastRowId: null,
      startTime: -Infinity,
      endTime: Infinity,
    }];
    const launchBySource = new Map();
    const launchByCallId = new Map();
    const forkByAnchor = Object.create(null); // 锚点 → 共用的扇出节点

    branches.forEach(function (L, k) {
      const entry = catalogList[k] || null;
      const laneIndex = lanes.length;
      L.laneIndex = laneIndex;
      L.label = childLabel(L, entry, k);
      const lane = {
        index: laneIndex,
        // id 优先 catalog 的 childSessionId，否则用 callId
        id: (entry && (entry.childSessionId || entry.id)) || L.callId,
        label: L.label,
        // 新泳道从第 2 个颜色开始，主会话固定蓝
        color: LANE_COLORS[laneIndex % LANE_COLORS.length],
        parentLane: 0,
        startRowId: null,
        endRowId: null,
        active: !L.hasResult,
        forkRowId: null,
        lastRowId: null,
        startTime: L.sortTime,
        endTime: L.hasResult ? L.endTime : Infinity,
      };
      lanes.push(lane);
      L.lane = lane;
      launchBySource.set(L.source, L);
      launchByCallId.set(L.callId, L);
    });

    /* ---- 2) 生成行草稿 ---- */
    const drafts = [];
    function add(draft) {
      draft.__i = drafts.length;
      drafts.push(draft);
    }

    function baseOf(seq, sortTime) {
      return {
        seq: seq,
        sortTime: sortTime,
        order: 0,
        lane: 0,
        glyph: 'tool',
        title: '',
        detail: '',
        name: '',
        isError: false,
        running: false,
        callId: '',
        __argsRaw: '',
        __i: 0,
      };
    }

    nodeList.forEach(function (node, i) {
      if (!node || typeof node !== 'object') return;
      const seq = num(node.seq, i);
      const time = num(node.time, 0);
      const kind = node.kind;
      const base = baseOf(seq, time);
      base.callId = node.callId || '';
      base.__argsRaw = rawArgsText(node);

      if (kind === 'tool-result') {
        const L = launchBySource.get(node);
        if (L) {
          /* 开子代理：父节点行(fork) + 子泳道起点行(start) + 合流行(merge)
           * 同一助手步里并发派发多个子代理时（parallel tool calls），共用一个扇出节点：
           * 一个节点挂 N 条曲线，而不是 N 个几乎重合的节点。 */
          const anchorKey = L.anchor || '';
          const shared = anchorKey ? forkByAnchor[anchorKey] : null;
          let fork = shared || null;
          if (!fork) {
            fork = baseOf(seq, L.sortTime);
            fork.order = 0;
            fork.lane = 0;
            fork.glyph = L.name === 'team_dispatch' ? 'handoff' : 'fork';
            fork.title = L.label.indexOf('子代理') === 0 ? L.label : '子代理 ' + L.label;
            fork.detail = oneLine(base.__argsRaw, 160) || '开子代理';
            fork.name = L.name;
            fork.callId = L.callId;
            fork.__children = [{ label: L.label, brief: briefOfSource(L.source), callId: L.callId }];
            add(fork);
            if (anchorKey) forkByAnchor[anchorKey] = fork;
          } else {
            fork.__children.push({ label: L.label, brief: briefOfSource(L.source), callId: L.callId });
            fork.__fanout = true;
          }
          L.forkDraft = fork;

          const start = baseOf(seq, L.sortTime);
          start.order = 1;
          start.lane = L.laneIndex;
          start.glyph = 'start';
          start.title = L.label;
          start.detail = '开子代理';
          start.name = L.name;
          start.callId = L.callId;
          add(start);

          /* 子代理「被派了什么 / 回来交付了什么」：这两条直接来自父会话自己的日志
           * （派发参数里的 prompt + 工具结果文本），所以永远拿得到，不依赖子会话是否还活着。 */
          const brief = briefOfSource(L.source);
          if (brief) {
            const task = baseOf(seq + 0.1, L.sortTime + 1);
            task.order = 1.2;
            task.lane = L.laneIndex;
            task.glyph = 'handoff';
            task.title = '任务 ' + oneLine(brief, 46);
            task.detail = brief;
            task.name = 'subagent-task';
            task.callId = L.callId;
            task.__fromParent = true; // 子会话细节可用时这一条会被更细的「任务 第 N 轮」替换
            add(task);
          }
          const returned = oneLine(contentText(node), 200);
          if (returned) {
            const ret = baseOf(seq + 0.2, Math.max(L.sortTime + 2, time - 1));
            ret.order = 1.8;
            ret.lane = L.laneIndex;
            ret.glyph = 'commit';
            ret.title = '结果 ' + oneLine(returned, 46);
            ret.detail = returned;
            ret.name = 'subagent-output';
            ret.callId = L.callId;
            ret.isError = node.isError === true;
            add(ret);
          }

          const merge = baseOf(seq, time);
          merge.order = 2;
          merge.lane = 0;
          merge.glyph = 'merge';
          // 耗时只在拿到真实 callTime 时才有意义（窗口裁掉调用头时两者相等，别显示 0s）
          const elapsed = L.endTime - L.sortTime;
          merge.title = '合并 ' + L.label + (elapsed >= 1000 ? ' · ' + fmtDuration(elapsed) : '');
          merge.detail = oneLine(base.__argsRaw, 160) || '子代理结束';
          merge.name = L.name;
          merge.callId = L.callId;
          add(merge);

          L.forkDraft = fork;
          L.startDraft = start;
          L.mergeDraft = merge;
          return;
        }
        const name = toolNameOf(node);
        const info = summarize(name, node);
        const row = base;
        row.lane = 0;
        row.glyph = classify(node, { lastOfTurn: false });
        row.title = info.title;
        row.detail = info.detail;
        row.name = name;
        row.isError = node.isError === true;
        add(row);
        return;
      }

      if (kind === 'user') {
        const row = base;
        row.glyph = 'start';
        row.title = '开始一轮';
        row.detail = oneLine(contentText(node), 160);
        add(row);
        return;
      }

      if (kind === 'steering' || kind === 'context') {
        const row = base;
        row.glyph = 'xref';
        row.title = kind === 'steering' ? '插话' : '上下文';
        row.detail = oneLine(contentText(node), 160);
        add(row);
        return;
      }

      if (kind === 'assistant') {
        // 纯 tool-call 步不单独立行：对应工具的结果行已承载这次调用
        if (!hasText(node)) return;
        const text = assistantText(node);
        const last = isLastAssistant(node, i);
        const row = base;
        row.glyph = last ? 'push' : 'tool';
        row.title = (last ? '交付 ' : '回复 ') + oneLine(text, 42);
        row.detail = oneLine(text, 160);
        add(row);
        return;
      }

      if (kind === 'model-retry') {
        const row = base;
        row.glyph = 'retry';
        row.title = '重试' + (node.attempt ? ' #' + node.attempt : '');
        row.detail = oneLine(node.reason || node.code || node.message || '模型调用重试', 160);
        add(row);
        return;
      }

      if (kind === 'turn-error') {
        const row = base;
        row.glyph = 'error';
        row.isError = true;
        row.title = '错误' + (node.code ? ' ' + node.code : '');
        row.detail = oneLine(node.message || node.code || '本轮失败', 160);
        add(row);
        return;
      }

      if (kind === 'compaction') {
        const row = base;
        row.glyph = 'wait';
        row.title = '压缩上下文';
        row.detail = oneLine(node.reason || node.message || '压缩历史消息', 160);
        add(row);
        return;
      }

      if (kind === 'command') {
        const row = base;
        row.glyph = 'xref';
        row.title = '命令 ' + oneLine(node.command || node.name || '', 40);
        row.detail = oneLine(node.command || node.message || '', 160);
        add(row);
        return;
      }

      // turn-max-tokens / unknown 是真 kind，给一行小圆点；其它来历不明的对象直接丢掉
      if (kind !== 'turn-max-tokens' && kind !== 'unknown') return;
      const row = base;
      row.glyph = 'tool';
      row.title = kind === 'turn-max-tokens' ? '达到最大 token' : '未知事件';
      row.detail = oneLine(node.message || '', 160);
      add(row);
    });

    /* ---- 3) 在飞工具调用 ---- */
    runList.forEach(function (call, i) {
      if (!call || typeof call !== 'object') return;
      if (call.callId && finishedCallIds.has(call.callId)) return; // 结果行已在，别重复
      const L = launchBySource.get(call);
      const time = num(call.time, 0);
      if (L) {
        /* 在飞的派发也要并入同一个扇出节点：一批里 2 个已完工 + 1 个在跑时，
         * 不能显示「并行派发 2 个」再加一个孤立的「子代理」节点。
         * seq 用 nodeList.length + i（排在同刻真实事件之后），不用 runList 下标，
         * 否则它会排到扇出节点上方、等完工后再跳变。 */
        const forkSeq = nodeList.length + i;
        const anchorKey = L.anchor || '';
        const shared = anchorKey ? forkByAnchor[anchorKey] : null;
        let fork = shared || null;
        if (!fork) {
          fork = baseOf(forkSeq, L.sortTime);
          fork.order = 0;
          fork.lane = 0;
          fork.glyph = L.name === 'team_dispatch' ? 'handoff' : 'fork';
          fork.title = L.label.indexOf('子代理') === 0 ? L.label : '子代理 ' + L.label;
          fork.detail = oneLine(rawArgsText(call), 160) || '开子代理';
          fork.name = L.name;
          fork.running = true;
          fork.callId = L.callId;
          fork.__children = [{ label: L.label, brief: briefOfSource(call), callId: L.callId }];
          add(fork);
          if (anchorKey) forkByAnchor[anchorKey] = fork;
        } else {
          fork.__children.push({ label: L.label, brief: briefOfSource(call), callId: L.callId });
          fork.running = true;
        }
        L.forkDraft = fork;

        const start = baseOf(forkSeq, L.sortTime);
        start.order = 1;
        start.lane = L.laneIndex;
        start.glyph = 'start';
        start.title = L.label;
        start.detail = '开子代理';
        start.name = L.name;
        start.running = true;
        start.callId = L.callId;
        add(start);

        const brief = briefOfSource(call);
        if (brief) {
          const task = baseOf(forkSeq, L.sortTime + 1);
          task.order = 1.2;
          task.lane = L.laneIndex;
          task.glyph = 'handoff';
          task.title = '任务 ' + oneLine(brief, 46);
          task.detail = brief;
          task.name = 'subagent-task';
          task.callId = L.callId;
          task.running = true;
          task.__fromParent = true;
          add(task);
        }
        L.startDraft = start;
        return;
      }
      const name = toolNameOf(call);
      const info = summarize(name, call);
      const row = baseOf(i, time);
      row.lane = 0;
      row.glyph = classify(call, {});
      row.title = info.title;
      row.detail = info.detail;
      row.name = name;
      row.running = true;
      row.callId = call.callId || '';
      add(row);
    });

    /* ---- 3.5) 本机「调用工具条」事件（来自上方图标的一次点击） ---- */
    callList.forEach(function (c, i) {
      if (!c || typeof c !== 'object') return;
      const row = baseOf(-100 - i, num(c.time, Date.now()));
      row.lane = 0;
      row.glyph = 'app';
      row.title = '调用 ' + (c.label || c.appId || '工具') + (c.projectLabel ? ' · ' + c.projectLabel : '');
      row.detail = c.detail || (c.ok === false ? '启动失败' : '已启动');
      row.name = 'launch:' + (c.appId || '') + (c.projectId ? ':' + c.projectId : '');
      row.callId = c.id || '';
      row.isError = c.ok === false;
      row.appColor = c.color || '';
      row.appGlyph = c.glyph || '';
      add(row);
    });

    /* ---- 4) 排序：sortTime → seq → 内部次序 → 原始顺序（稳定） ---- */
    // 扇出节点收口：同一个助手步并发派发的 N 个子代理写成一个节点
    Object.keys(forkByAnchor).forEach(function (key) {
      const f = forkByAnchor[key];
      if (!f || !f.__children || f.__children.length < 2) return;
      const names = f.__children.map(function (c) { return c.label; }).join(' + ');
      f.title = '并行派发 ' + f.__children.length + ' 个子代理';
      f.detail = names + (f.__children[0].brief ? ' ｜ ' + f.__children[0].brief : '');
      // 扇出节点属于每个子代理那一组：截断时按组保留，它必须跟任一子代理一起被保住
      f.__groupCallIds = f.__children.map(function (c) { return c.callId; });
      f.__fanout = true;
    });
    const sortDrafts = function () {
      drafts.sort(function (a, b) {
        return a.sortTime - b.sortTime || a.seq - b.seq || a.order - b.order || a.__i - b.__i;
      });
    };
    sortDrafts();

    /* ---- 4.5) 子代理自己做了什么 ----
     * 两条来源：① 子会话的 Chat 节点（真实工具调用 + 回复，带真实时间戳，最优）
     *          ② 子会话的 turnOutline（每轮任务/产出，时间未知，按 fork→merge 均分）
     * 都只往它自己的泳道上放行，绝不改主泳道。 ---- */
    if (outlineMap) {
      let outlineSeq = -1; // 占位 seq（只参与同 sortTime 的排序）
      lanes.forEach(function (lane) {
        if (lane.index === 0) return;
        const info = outlineMap[lane.id];
        if (!info) return;

        // ① 子会话的真实事件
        const childNodes = Array.isArray(info.nodes) ? info.nodes : null;
        if (childNodes) {
          let count = 0;
          childNodes.forEach(function (n, ni) {
            if (!n || typeof n !== 'object' || count >= 60) return;
            const t = num(n.time, NaN);
            if (!isFinite(t)) return;
            if (n.kind === 'tool-result') {
              const name = toolNameOf(n);
              if (isLaunchName(name)) return; // 孙代理不在这里展开
              const info2 = summarize(name, n);
              const row = baseOf(outlineSeq -= 1, t);
              row.order = 1;
              row.lane = lane.index;
              row.glyph = classify(n, { lastOfTurn: false });
              row.title = info2.title;
              row.detail = info2.detail;
              row.name = name;
              row.isError = n.isError === true;
              row.callId = n.callId || '';
              add(row);
              count += 1;
              return;
            }
            if (n.kind === 'assistant' && hasText(n)) {
              const text = oneLine(assistantText(n), 42);
              if (!text) return;
              const row = baseOf(outlineSeq -= 1, t);
              row.order = 1;
              row.lane = lane.index;
              row.glyph = 'handoff';
              row.title = '说 ' + text;
              row.detail = oneLine(assistantText(n), 160);
              row.name = 'subagent-say';
              add(row);
              count += 1;
            }
          });
          return;
        }

        // ② 只有 turnOutline 时，按区间铺
        const entries = Array.isArray(info.entries) ? info.entries : EMPTY;
        if (!entries.length) return;
        const t0 = lane.startTime;
        const t1 = lane.endTime === Infinity ? t0 + (entries.length + 1) * 1000 : lane.endTime;
        const span = Math.max(1000, t1 - t0);
        const step = span / (entries.length + 1);
        entries.forEach(function (e, i) {
          const at = t0 + step * (i + 1);
          const turn = e && e.turn != null ? '第 ' + e.turn + ' 轮 ' : '';
          const prompt = e && typeof e.prompt === 'string' ? oneLine(e.prompt, 60) : '';
          const response = e && typeof e.response === 'string' ? oneLine(e.response, 60) : '';
          if (prompt) {
            const ask = baseOf(outlineSeq -= 1, at);
            ask.order = 1;
            ask.lane = lane.index;
            ask.glyph = 'handoff';
            ask.title = '任务 ' + turn + oneLine(prompt, 34);
            ask.detail = prompt;
            ask.name = 'subagent-task';
            add(ask);
          }
          if (response) {
            const out = baseOf(outlineSeq -= 1, at + step * 0.35);
            out.order = 1;
            out.lane = lane.index;
            out.glyph = 'commit';
            out.title = '产出 ' + turn + oneLine(response, 34);
            out.detail = response;
            out.name = 'subagent-output';
            add(out);
          }
        });
      });
      // 有更细的子会话轨迹时，去掉父日志那份笼统的「任务」行，避免同一件事写两遍
      for (let di = drafts.length - 1; di >= 0; di -= 1) {
        const d = drafts[di];
        if (d && d.__fromParent && d.name === 'subagent-task') {
          const laneInfo = outlineMap[lanes[d.lane] && lanes[d.lane].id];
          // 只有 turnOutline（逐轮任务+产出）才算「更细」；子会话的工具轨迹不含任务原文，不能顶掉它
          const richer = laneInfo && laneInfo.entries && laneInfo.entries.length;
          if (richer) drafts.splice(di, 1);
        }
      }
      sortDrafts();
    }

    /* ---- 5) 交叉引用：send_message / wait_agent / list_agents 落到相关子泳道 ---- */
    drafts.forEach(function (row) {
      if (row.lane !== 0) return;
      if (row.name !== 'send_message' && row.name !== 'wait_agent' && row.name !== 'list_agents') return;
      const raw = row.__argsRaw || '';
      if (!raw) return;
      let best = null;
      for (let li = 1; li < lanes.length; li += 1) {
        const lane = lanes[li];
        const hit = raw.indexOf(lane.label) >= 0 || (!!lane.id && raw.indexOf(lane.id) >= 0);
        if (!hit) continue;
        if (row.sortTime < lane.startTime) continue;
        if (lane.endTime !== Infinity && row.sortTime > lane.endTime) continue;
        if (!best || lane.startTime > best.startTime) best = lane;
      }
      if (best) {
        row.lane = best.index;
        row.glyph = 'xref';
      }
    });

    /* ---- 6) 连续 ≥3 个只读工具折叠成一行「审查 N 处」 ---- */
    const folded = [];
    let run = [];
    let runLane = -2;
    const flush = function () {
      if (run.length >= 3) {
        const head = run[0];
        const merged = {};
        Object.keys(head).forEach(function (k) { merged[k] = head[k]; });
        merged.glyph = 'review';
        merged.title = '审查 ' + run.length + ' 处';
        merged.detail = oneLine(run.map(function (r) { return r.title; }).join(' · '), 160);
        folded.push(merged);
      } else {
        run.forEach(function (r) { folded.push(r); });
      }
      run = [];
    };
    drafts.forEach(function (row) {
      const readonly = row.glyph === 'tool' && READ_NAMES.has(row.name) && !row.running;
      if (readonly) {
        if (run.length && row.lane !== runLane) flush();
        runLane = row.lane;
        run.push(row);
        return;
      }
      flush();
      folded.push(row);
    });
    flush();

    /* ---- 7) 截断：只保留最后 MAX_ROWS 行，但绝不把一次派发（fork→任务→结果→merge）切开 ---- */
    let rows = folded;
    let truncated = 0;
    if (rows.length > MAX_ROWS) {
      let cut = rows.length - MAX_ROWS;
      // 同一 callId 的行属于同一次派发：窗口起点落在组内，就把起点前移到组首
      const groupHead = new Map();
      folded.forEach(function (d, i) {
        const ids = [];
        if (d.callId) ids.push(d.callId);
        // 扇出节点同时属于多个子代理的组：任一子代理被保留，它都得留下
        if (Array.isArray(d.__groupCallIds)) {
          d.__groupCallIds.forEach(function (id) { if (id) ids.push(id); });
        }
        ids.forEach(function (id) { if (!groupHead.has(id)) groupHead.set(id, i); });
      });
      let moved = true;
      while (moved && cut > 0) {
        moved = false;
        for (let i = cut; i < folded.length; i += 1) {
          const head = groupHead.get(folded[i].callId);
          if (head != null && head < cut) { cut = head; moved = true; }
        }
      }
      truncated = cut;
      rows = folded.slice(cut);
    }

    /* ---- 8) 定稿：写 index / id 并把泳道端点接上 ---- */
    rows.forEach(function (d, i) { d.__id = 'r' + i; });
    {
      // lane 端点（fork/start/merge 的 id）
      launches.forEach(function (L) {
        const lane = L.lane;
        if (!lane) return;
        if (L.forkDraft && L.forkDraft.__id) lane.forkRowId = L.forkDraft.__id;
        if (L.startDraft && L.startDraft.__id) lane.startRowId = L.startDraft.__id;
        if (L.mergeDraft && L.mergeDraft.__id) lane.endRowId = L.mergeDraft.__id;
        lane.active = !L.hasResult;
        if (!L.hasResult) lane.endRowId = null;
      });
      const lastByLane = new Map();
      rows.forEach(function (d) {
        if (d.lane > 0) lastByLane.set(d.lane, d.__id);
      });
      lanes.forEach(function (lane) {
        if (lane.index === 0) return;
        lane.lastRowId = lastByLane.get(lane.index) || lane.startRowId || null;
      });
    }

    const out = rows.map(function (d, i) {
      return {
        id: 'r' + i,
        index: i,
        sortTime: d.sortTime,
        seq: d.seq,
        lane: d.lane,
        glyph: d.glyph,
        title: d.title,
        detail: d.detail || '',
        name: d.name || '',
        isError: d.isError === true,
        running: d.running === true,
        callId: d.callId || '',
        appColor: d.appColor || '',
        appGlyph: d.appGlyph || '',
      };
    });

    return { rows: out, lanes: lanes, truncated: truncated };
  }

  /* ===== CSS（几何/配色照 Lancer，主题 token 全部带 fallback） ===== */
  const CSS = [
    '.gt-root { position:relative; display:flex; flex-direction:column; height:100%; min-height:0; color: var(--dsw-alias-label-primary,#e8eaed); font: 12px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif; }',
    '.gt-head { display:flex; align-items:center; gap:8px; padding:0 10px; height:34px; flex:0 0 auto; border-bottom:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.08)); }',
    '.gt-name { font-weight:600; font-size:12px; }',
    '.gt-count, .gt-meta { color: var(--dsw-alias-label-tertiary,#8b919c); font-size:11px; }',
    '.gt-trunc { flex:0 0 auto; padding:4px 10px; font-size:10.5px; color: var(--dsw-alias-label-tertiary,#8b919c); border-bottom:1px dashed var(--dsw-alias-border-l1,rgba(255,255,255,.08)); }',
    '.gt-body { position:relative; flex:1 1 auto; min-height:0; display:flex; }',
    '.gt-scroll { flex:1 1 auto; min-height:0; overflow:auto; overscroll-behavior:contain; }',
    '.gt-canvas { position:relative; }',
    '.gt-lines { position:absolute; left:0; top:0; pointer-events:none; }',
    '.gt-row { position:absolute; left:0; right:0; height:26px; display:flex; align-items:center; gap:8px; padding-right:8px; border-radius:6px; cursor:default; }',
    '.gt-row:hover { background: var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.06)); }',
    '.gt-row.sel { background: var(--dsw-alias-interactive-bg-active,rgba(59,130,246,.16)); }',
    '.gt-row.dim { opacity:.3; }',
    '.gt-title { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }',
    '.gt-meta { margin-left:auto; flex:0 0 auto; }',
    /* 顶部泳道卡片：参考 Lancer 的「会话列头」 */
    '.gt-lanes { flex:0 0 auto; display:flex; gap:6px; padding:6px 8px; overflow-x:auto; overscroll-behavior-x:contain; border-bottom:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.08)); }',
    '.gt-lane { all:unset; cursor:pointer; box-sizing:border-box; display:flex; flex-direction:column; gap:1px; flex:0 0 auto; width:104px; padding:4px 6px 4px 7px; border-left:2px solid var(--lc,#3B82F6); border-radius:6px; background: var(--dsw-alias-bg-layer-2,rgba(127,127,127,.09)); }',
    '.gt-lane:hover { background: var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16)); }',
    '.gt-lane[data-on="1"] { background: var(--dsw-alias-interactive-bg-active,rgba(59,130,246,.16)); }',
    '.gt-lane-name { display:block; font-size:11px; font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }',
    '.gt-lane-state { display:flex; align-items:center; gap:4px; font-size:10px; color: var(--dsw-alias-label-tertiary,#8b919c); }',
    '.gt-lane-dot { width:5px; height:5px; border-radius:50%; background:#22c55e; flex:0 0 auto; }',
    '.gt-lane-dot.idle { background: var(--dsw-alias-label-tertiary,#8b919c); }',
    /* 总览：压扁成点阵，只留图形 */
    '.gt-root.dense .gt-title, .gt-root.dense .gt-meta { display:none; }',
    '.gt-root.dense .gt-g-holder { transform: scale(.62); transform-origin: center; }',
    '.gt-root.dense .gt-count { display:none; }',
    '.gt-btn { all:unset; cursor:pointer; padding:2px 8px; border-radius:6px; font-size:11px; color: var(--dsw-alias-label-secondary,#a8aeb8); border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.1)); }',
    '.gt-btn:hover { background: var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08)); }',
    '.gt-btn[data-on="1"] { color: var(--dsw-alias-brand-primary,#3B82F6); border-color: currentColor; }',
    '.gt-legend { flex:0 0 auto; display:flex; flex-wrap:wrap; gap:2px 10px; padding:5px 10px; font-size:10.5px; line-height:1.5; color: var(--dsw-alias-label-tertiary,#8b919c); border-top:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.08)); }',
    '.gt-legend-hint { color: var(--dsw-alias-label-tertiary,#8b919c); opacity:.8; }',
    '@media (max-width: 240px) { .gt-meta, .gt-count { display:none !important; } }',
    /* 图形：14×14 容器内居中（.gt-g 的 absolute 保持规格原样，居中由 holder 负责） */
    '.gt-g-holder { position:absolute; width:14px; height:14px; display:flex; align-items:center; justify-content:center; pointer-events:none; }',
    '.gt-g-holder > .gt-g:not(.merge):not(.artifact) { position:static; }',
    '.gt-g { position:absolute; display:grid; place-items:center; line-height:1; }',
    '.gt-g.review { width:14px;height:14px;border-radius:50%;border:1.5px solid var(--lc); }',
    '.gt-g.review svg { width:9px;height:9px;display:block; }',
    '.gt-g.commit { width:11px;height:11px;border-radius:50%;border:2px solid var(--lc);background:transparent; }',
    '.gt-g.push { width:9px;height:9px;border-radius:50%;background:var(--lc); }',
    '.gt-g.start { width:7px;height:7px;border-radius:50%;border:2px solid var(--lc);background:transparent; }',
    '.gt-g.fork { width:9px;height:9px;border-radius:50%;border:2px solid var(--lc);background:transparent; }',
    '.gt-g.merge { width:11px;height:11px;border-radius:50%;border:2px solid var(--lc);background:transparent;position:relative; }',
    '.gt-g.merge::after { content:\'\';position:absolute;inset:2.5px;border-radius:50%;border:1px solid var(--lc); }',
    '.gt-g.handoff { width:8px;height:8px;background:var(--lc);transform:rotate(45deg); }',
    '.gt-g.test { width:13px;height:13px;border-radius:50%;background:#22c55e;color:#fff;font-size:8.5px;font-weight:700; }',
    '.gt-g.test.bad { background:#ef4444; }',
    '.gt-g.error { width:13px;height:13px;border-radius:50%;background:#ef4444;color:#fff;font-size:9px;font-weight:700; }',
    '.gt-g.retry { width:13px;height:13px;border-radius:50%;border:1.5px solid #ef4444;color:#ef4444;font-size:9px; }',
    '.gt-g.artifact { width:12px;height:12px;border:1.5px solid var(--lc);border-radius:2px;position:relative; }',
    '.gt-g.artifact::after { content:\'\';position:absolute;right:-1.5px;top:-1.5px;width:5px;height:5px;background:var(--dsw-alias-bg-base,#14161a);border-left:1.5px solid var(--lc);border-bottom:1.5px solid var(--lc); }',
    '.gt-g.tool { width:4px;height:4px;border-radius:50%;background:var(--lc);opacity:.75; }',
    '.gt-g.wait { width:12px;height:12px;border-radius:50%;border:2px solid #f59e0b;background:transparent; }',
    '.gt-g.xref { width:11px;height:11px;border-radius:50%;border:1.5px dashed var(--lc);background:transparent; }',
    /* 工具条调用节点：方形品牌徽标 */
    '.gt-g.app { width:13px;height:13px;border-radius:3px;color:#fff;font-size:7px;font-weight:700;letter-spacing:-.2px;display:grid;place-items:center;box-shadow:0 0 0 1px rgba(0,0,0,.18); }',
    '.gt-g.app.bad { opacity:.55; }',
    /* 上方工具条 */
    '.gt-apps { flex:0 0 auto; display:flex; align-items:center; gap:4px; padding:5px 8px; overflow-x:auto; overscroll-behavior-x:contain; border-bottom:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.08)); background: var(--dsw-alias-bg-layer-1,rgba(127,127,127,.04)); }',
    '.gt-app { all:unset; cursor:pointer; position:relative; display:flex; flex-direction:column; align-items:center; gap:2px; flex:0 0 auto; width:44px; padding:3px 2px; border-radius:7px; }',
    '.gt-app:hover { background: var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.16)); }',
    '.gt-app:active { transform: translateY(1px); }',
    '.gt-app-ico { width:22px; height:22px; border-radius:6px; display:grid; place-items:center; color:#fff; font-size:9px; font-weight:700; overflow:hidden; box-shadow:0 1px 2px rgba(0,0,0,.25); }',
    '.gt-app-ico img { width:100%; height:100%; object-fit:cover; }',
    '.gt-app-name { font-size:9px; line-height:1.1; max-width:44px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color: var(--dsw-alias-label-tertiary,#8b919c); }',
    '.gt-app-add .gt-app-ico { background: transparent; border:1px dashed var(--dsw-alias-border-l2,rgba(127,127,127,.5)); color: var(--dsw-alias-label-tertiary,#8b919c); }',
    '.gt-app-msg { flex:0 0 auto; padding:3px 10px; font-size:10.5px; color: var(--dsw-alias-state-warn-label,#f59e0b); border-bottom:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.08)); }',
    /* 工具条 + 项目菜单的定位锚点（菜单是该行的绝对定位子元素，不掺面板偏移） */
    '.gt-apps-wrap { position:relative; flex:0 0 auto; }',
    '.gt-app-dot { position:absolute; top:3px; right:5px; width:5px; height:5px; border-radius:50%; background: currentColor; opacity:.55; }',
    /* 项目菜单：选「调用了哪个工程」 */
    '.gt-app-menu { position:absolute; z-index:120; min-width:190px; max-width:300px; padding:5px; border-radius:9px; background: var(--dsw-alias-bg-overlay,#1b1d22); border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.14)); box-shadow:0 10px 30px rgba(0,0,0,.45); display:flex; flex-direction:column; gap:2px; }',
    '.gt-app-menu-head { padding:3px 7px 5px; font-size:10.5px; opacity:.62; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }',
    '.gt-app-menu-item { all:unset; cursor:pointer; display:flex; align-items:center; gap:7px; padding:5px 8px; border-radius:6px; font-size:11.5px; }',
    '.gt-app-menu-item:hover { background: var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.18)); }',
    '.gt-app-menu-dot { flex:0 0 auto; width:6px; height:6px; border-radius:2px; }',
    '.gt-app-menu-dot-plain { background:transparent; border:1px solid currentColor; opacity:.5; }',
    '.gt-app-menu-label { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }',
    '.gt-app-menu-plain { opacity:.72; }',
    /* 光线层：铺满整个面板，永远不吃鼠标（贴 absolute 而不是 fixed，
     * 因为右侧栏滑动时祖先带 transform，fixed 会被它的坐标系带偏） */
    '.gt-beam-layer { position:absolute; inset:0; width:100%; height:100%; pointer-events:none; z-index:95; overflow:visible; }',
    /* 流动光线 */
    '.gt-beam { animation: gt-beam-dash 2.2s cubic-bezier(.4,0,.2,1) infinite; }',
    '@keyframes gt-beam-dash { from { stroke-dashoffset: 134; } to { stroke-dashoffset: 0; } }',
    '@media (prefers-reduced-motion: reduce) { .gt-beam { animation: none !important; } }',
    /* 空态 */
    '.gt-empty { position:absolute; inset:0; display:flex; flex-direction:column; align-items:center; justify-content:center; gap:6px; padding:0 16px; text-align:center; color: var(--dsw-alias-label-tertiary,#8b919c); font-size:11.5px; }',
    '.gt-empty b { color: var(--dsw-alias-label-secondary,#a8aeb8); font-weight:600; font-size:12px; }',
    /* 跟随胶囊 */
    '.gt-capsule { position:absolute; left:50%; transform:translateX(-50%); bottom:26px; z-index:6; cursor:pointer; padding:4px 12px; border-radius:999px; font-size:11px; color: var(--dsw-alias-label-primary,#e8eaed); background: var(--dsw-alias-bg-layer-2,#20242b); border:1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.12)); box-shadow:0 4px 16px rgba(0,0,0,.35); }',
    '.gt-capsule:hover { background: var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08)); }',
    /* 浮层 tooltip */
    '.gt-tip { position:fixed; z-index:80; width:max-content; max-width:320px; padding:8px 10px; border-radius:8px; background: var(--dsw-alias-tooltip-bg,#1b1e24); color: var(--dsw-alias-tooltip-label,#e8eaed); font-size:11.5px; line-height:1.45; box-shadow:0 8px 28px rgba(0,0,0,.4); pointer-events:none; }',
    '.gt-tip-head { display:flex; align-items:center; gap:6px; color: var(--dsw-alias-label-secondary,#a8aeb8); font-size:10.5px; }',
    '.gt-tip-bar { display:inline-block; width:10px; height:3px; border-radius:2px; }',
    '.gt-tip-t { margin-top:2px; font-weight:600; }',
    '.gt-tip-d { margin-top:2px; color: var(--dsw-alias-label-secondary,#a8aeb8); word-break:break-word; }',
    '.gt-tip-e { margin-top:3px; color:#ef4444; }',
    /* 兜底 */
    '.gt-fail { padding:12px; font-size:11.5px; color:#ef4444; }',
    '.gt-tab-title { font-weight:600; }',
  ].join('\n');

  /* ===== 演示数据（3 条泳道 + 覆盖全部 glyph） ===== */
  let demoCache = null;

  function demoTool(seq, time, name, args, extra) {
    const callTime = extra && typeof extra.callTime === 'number' ? extra.callTime : time - 100;
    const base = {
      kind: 'tool-result',
      seq: seq,
      time: time,
      callId: 'demo-' + seq,
      name: name,
      args: args || null,
      call: { name: name, argsRaw: args ? JSON.stringify(args) : null },
      callTime: callTime,
      content: '',
      isError: false,
      error: null,
      subCalls: [],
    };
    if (extra) Object.keys(extra).forEach(function (k) { base[k] = extra[k]; });
    return base;
  }

  function getDemoData() {
    if (demoCache) return demoCache;
    const nodes = [
      { kind: 'user', seq: 1, time: 1000, content: '在右侧栏做出 GitTree 事件树，泳道要能分叉。' },
      {
        kind: 'assistant', seq: 2, time: 2000, turn: 1, step: 1,
        blocks: [
          { kind: 'text', text: '先读规格，再改 client.js。' },
          { kind: 'tool-call', callId: 'demo-3', name: 'read', argsRaw: '{"path":"_specs/gittree/SPEC-client.md"}' },
        ],
      },
      demoTool(3, 3000, 'read', { path: '_specs/gittree/SPEC-client.md' }, { callTime: 2900 }),
      demoTool(4, 3100, 'grep', { pattern: 'buildRelayTree' }, { callTime: 3050 }),
      demoTool(5, 3200, 'glob', { pattern: 'dsh-git-tree/**' }, { callTime: 3150 }),
      demoTool(6, 4000, 'edit', { path: 'dsh-git-tree/client.js' }, { callTime: 3900 }),
      demoTool(7, 4500, 'todo_write', { todos: 5 }, { callTime: 4400 }),
      demoTool(8, 5000, 'pwsh', { command: 'git commit -m "feat: gittree"' }, { callTime: 4900 }),
      demoTool(9, 6000, 'pwsh', { command: 'git push origin main' }, { callTime: 5900 }),
      demoTool(10, 7000, 'pwsh', { command: 'pnpm test' }, { callTime: 6900 }),
      demoTool(11, 8000, 'pwsh', { command: 'node build.mjs' }, {
        callTime: 7900, isError: true, error: { message: 'ReferenceError: x is not defined' },
      }),
      demoTool(12, 9000, 'mcp__forma__export', { path: 'out/label.3mf' }, { callTime: 8900 }),
      demoTool(13, 10000, 'wait_agent', { agent: 'reviewer' }, { callTime: 9900 }),
      demoTool(14, 10500, 'send_message', { agent: 'reviewer', message: '看一下 diff' }, { callTime: 10400 }),
      demoTool(15, 11000, 'team_task_create', { subject: 'review client.js' }, { callTime: 10900 }),
      demoTool(16, 15000, 'subagent', { name: 'reviewer', prompt: '审查 client.js 的折叠算法与空心圆绘制，给修法' }, {
        callTime: 11500,
        content: [{ type: 'text', text: '8/8 通过；空心圆要用 SVG mask 挖洞，半径 6.5px' }],
      }),
      demoTool(17, 15500, 'skill', { name: 'code-reviewer' }, { callTime: 15400 }),
      {
        // 同一个助手步里并发派发两个子代理：演示「并行派发 → 扇出两条泳道」
        kind: 'assistant', seq: 22.5, time: 20300, turn: 3, step: 1,
        blocks: [
          { kind: 'text', text: 'tester 和 auditor 一起放出去。' },
          { kind: 'tool-call', callId: 'demo-23', name: 'team_dispatch', argsRaw: '{"name":"tester"}' },
          { kind: 'tool-call', callId: 'demo-24', name: 'team_dispatch', argsRaw: '{"name":"auditor"}' },
        ],
      },
      demoTool(23, 21500, 'team_dispatch', { name: 'tester', prompt: '把 headless 截图脚本跑一遍，回归三种圆圈' }, {
        callTime: 20500,
        content: [{ type: 'text', text: 'v7 截图已出：虚线分叉与合流清楚，三种圆圈可辨' }],
      }),
      demoTool(24, 24500, 'team_dispatch', { name: 'auditor', prompt: '审计交付物清单，挑出漏项' }, {
        callTime: 20500,
        content: [{ type: 'text', text: '漏了 docs/preview.svg 的打包声明，已补' }],
      }),
      {
        kind: 'assistant', seq: 18, time: 22000, turn: 2, step: 1,
        blocks: [{ kind: 'text', text: '两个子代理都回来了，diff 已合并。' }],
      },
      { kind: 'model-retry', seq: 19, time: 23000, attempt: 2, code: 'E_RATE_LIMIT' },
      { kind: 'compaction', seq: 20, time: 24000, reason: '上下文超过阈值' },
      { kind: 'command', seq: 21, time: 25000, command: '/clear' },
      { kind: 'turn-error', seq: 22, time: 26000, code: 'E_TIMEOUT', message: '上游 30s 未响应' },
    ];
    const runningCalls = [{
      callId: 'demo-live',
      name: 'subagent',
      turn: 3,
      step: 1,
      time: 20500,
      phase: 'start',
      argsRaw: '{"name":"watcher","brief":"在飞演示：持续盯日志，发现异常就报"}',
      subCalls: [],
      parentCallId: null,
    }];
    const catalog = [
      { id: 's-reviewer', childSessionId: 's-reviewer', name: 'reviewer', createdAt: 11500, mode: 'default' },
      { id: 's-tester', childSessionId: 's-tester', name: 'tester', createdAt: 20500, mode: 'default' },
    ];
    // 演示「子代理做了什么」：子会话 turnOutline 的形状
    const outlines = {
      's-reviewer': {
        settledMs: 132000,
        entries: [
          { turn: 1, prompt: '审一遍 client.js 的空心圆/泳道线叠压问题', response: '已核对 mask 半径，建议 6.5px' },
          { turn: 2, prompt: '把结论写成 review-lead.md', response: '8/8 PASS，6 条非阻断反驳点' },
        ],
      },
      's-tester': {
        settledMs: 0,
        entries: [
          { turn: 1, prompt: '在 headless 里跑 capture.py --tag v7', response: '' },
        ],
      },
    };
    demoCache = { nodes: nodes, runningCalls: runningCalls, catalog: catalog, outlines: outlines };
    return demoCache;
  }

  /* ===== 模块加载（factory 里才 require react） ===== */
  function loadModule() {
    if (typeof window === 'undefined') return;
    const loader = window.__ModuleLoader__;
    if (!loader || typeof loader.load !== 'function') return;
    window.__ModuleLoader__.load({
      id: '@local/dsh-git-tree',
      factory(require) {
        try { console.log('[git-tree] factory start'); } catch (e) { /* 日志不许抛 */ }
        const React = require('react');
        const h = React.createElement;
        const noop = function () {};
        function warn(ctx, message, err) {
          // 浏览器端没有 Host 的 logger 时也要留痕，否则“注册失败”会静默。
          try { console.warn('[git-tree] ' + message, err); } catch (e) { /* 日志不许抛 */ }
          try {
            if (ctx && ctx.logger && typeof ctx.logger.warn === 'function') {
              ctx.logger.warn('[git-tree] ' + message, err);
            }
          } catch (e) {
            /* 日志也不许抛 */
          }
        }

        function tipPos(x, y) {
          const vw = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 1200;
          const vh = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 800;
          return {
            left: Math.max(4, Math.min(x + 12, vw - 336)),
            top: Math.max(4, Math.min(y + 12, vh - 180)),
          };
        }

        function glyphMeta(glyph) {
          return GLYPHS[glyph] || GLYPHS.tool;
        }

        function laneOf(lanes, index) {
          return lanes && lanes[index] ? lanes[index] : (lanes && lanes[0]) || { color: LANE_COLORS[0], label: '主会话' };
        }

        function timeStr(t) {
          if (typeof t !== 'number' || !isFinite(t)) return '';
          try {
            return new Date(t).toLocaleTimeString();
          } catch (err) {
            return '';
          }
        }

        /* 图形：14×14 holder 里居中；--lc 由行内联覆盖为该行泳道色 */
        function renderGlyph(row, color) {
          const cls = 'gt-g ' + row.glyph + (row.glyph === 'test' && row.isError ? ' bad' : '');
          const style = { '--lc': color };
          let inner = null;
          if (row.glyph === 'app') {
            // 工具条调用：方形图标，用该软件的品牌色 + 它的缩写，一眼能认出是哪个工具
            const appStyle = { background: row.appColor || color };
            return h('span', { className: 'gt-g app' + (row.isError ? ' bad' : ''), style: appStyle },
              row.appGlyph || '•');
          }
          if (row.glyph === 'review') {
            inner = h('svg', { viewBox: '0 0 10 10', 'aria-hidden': 'true' },
              h('path', {
                d: 'M2 5.3 L4.2 7.4 L8.2 2.7',
                fill: 'none', stroke: color, strokeWidth: 1.6,
                strokeLinecap: 'round', strokeLinejoin: 'round',
              }));
          } else if (row.glyph === 'test') {
            inner = row.isError ? '✕' : '✓';
          } else if (row.glyph === 'error') {
            inner = '!';
          } else if (row.glyph === 'retry') {
            inner = '↻';
          }
          return h('span', { className: cls, style: style }, inner);
        }

        /* ErrorBoundary：组件崩了也绝不能把异常抛到 slot 外（会白屏整个入口） */
        class GitTreeBoundary extends React.Component {
          constructor(props) {
            super(props);
            this.state = { error: null };
          }
          static getDerivedStateFromError(error) {
            return { error: error };
          }
          componentDidCatch(error) {
            try {
              console.error('[git-tree] 渲染失败', error); // eslint 意义上的真异常才打
            } catch (e) {
              /* 无 console 也无所谓 */
            }
          }
          render() {
            const err = this.state && this.state.error;
            if (err) {
              const msg = err && err.message ? err.message : String(err);
              return h('div', { className: 'gt-fail' }, 'GitTree 渲染失败: ' + msg);
            }
            return this.props.children;
          }
        }

        const SEL_NODES = function (s) {
          return (s && s.legacy && s.legacy.nodes) || EMPTY;
        };
        const SEL_RUNNING = function (s) {
          return (s && s.legacy && s.legacy.runningCalls) || EMPTY;
        };

        function GitTreeInner(props) {
          props = props || {};
          const useChat = typeof props.useChat === 'function' ? props.useChat : null;
          const useProjection = typeof props.useProjection === 'function' ? props.useProjection : null;
          const useTabInfo = typeof props.useTabInfo === 'function' ? props.useTabInfo : null;
          const hasHooks = !!useChat;

          const demoState = React.useState(!hasHooks); // 拿不到 hook 时直接演示数据兜底
          const demo = demoState[0];
          const setDemo = demoState[1];
          const followState = React.useState(true); // 自动跟随默认开
          const follow = followState[0];
          const setFollow = followState[1];
          const capsuleState = React.useState(false);
          const showCapsule = capsuleState[0];
          const setShowCapsule = capsuleState[1];
          const selState = React.useState(null);
          const selected = selState[0];
          const setSelected = selState[1];
          const tipState = React.useState(null);
          const tip = tipState[0];
          const setTip = tipState[1];
          // 聚焦某条泳道（null = 全部）；总览把行高压扁成点阵
          const focusState = React.useState(null);
          const focusLane = focusState[0];
          const setFocusLane = focusState[1];
          const denseState = React.useState(false);
          const dense = denseState[0];
          const setDense = denseState[1];

          const scrollRef = React.useRef(null);
          const rootRef = React.useRef(null);
          const mountGuardRef = React.useRef(0);
          const lastTipPos = React.useRef({ x: -999, y: -999 });
          // 面板实际宽度：泳道列距按可用宽度自适应，保证右侧文字永远留在可视区
          const [panelW, setPanelW] = React.useState(0);
          // 子会话的 turnOutline（子代理「做了什么」）：{ laneId: { entries, settledMs } }
          const [outlines, setOutlines] = React.useState(null);
          const outlineFetched = React.useRef({});
          // 上方工具条：配置来自 Host 的 apps.json；本机调用记录按会话存在 localStorage
          const [apps, setApps] = React.useState(FALLBACK_APPS);
          const [calls, setCalls] = React.useState(EMPTY);
          const [appMsg, setAppMsg] = React.useState(null);
          const beamSvgRef = React.useRef(null);
          const beamRef = React.useRef(null);
          React.useEffect(function () {
            const el = rootRef.current;
            if (!el || typeof ResizeObserver !== 'function') {
              if (el && el.clientWidth) setPanelW(el.clientWidth);
              return;
            }
            const read = function () {
              const w = el.clientWidth || 0;
              setPanelW(function (prev) { return Math.abs(prev - w) < 2 ? prev : w; });
            };
            read();
            const ro = new ResizeObserver(read);
            ro.observe(el);
            return function () { try { ro.disconnect(); } catch (err) { /* ignore */ } };
          }, []);

          // 光线层只建一次；组件卸载时销毁，避免残留 SVG 与 rAF
          React.useEffect(function () {
            beamRef.current = createBeamLayer(beamSvgRef.current);
            return function () {
              if (beamRef.current) { beamRef.current.destroy(); beamRef.current = null; }
            };
          }, []);

          // 本机调用记录跟着会话走
          React.useEffect(function () {
            if (demo) return;
            setCalls(readCalls(props.sessionId));
          }, [props.sessionId, demo]);

          // 工具条清单：优先用 Host 的 apps.json，取不到就退回内置的四个
          React.useEffect(function () {
            if (typeof fetch !== 'function') return;
            let cancelled = false;
            fetch('/git-tree/apps', { credentials: 'same-origin' })
              .then(function (r) { return r.ok ? r.json() : null; })
              .then(function (data) {
                if (cancelled || !data || !Array.isArray(data.apps) || !data.apps.length) return;
                setApps(data.apps);
              })
              .catch(function () { /* 没装 Host 路由就继续用兜底清单 */ });
            return function () { cancelled = true; };
          }, []);

          // 这几个 prop 要么一直在、要么一直没有，所以条件调用是安全的（见 SPEC 三）
          const chatNodes = useChat ? useChat(SEL_NODES) : EMPTY;
          const chatRunning = useChat ? useChat(SEL_RUNNING) : EMPTY;
          const catalog = useProjection ? useProjection('subagentCatalog') : undefined;
          const tabInfo = useTabInfo ? useTabInfo() : undefined;

          // 当前会话所属工作区的目录（给工具条的 {cwd} 用）
          const useWorkspaces = typeof props.useWorkspaces === 'function' ? props.useWorkspaces : null;
          const SEL_WS_PATH = function (s) {
            if (!s || !Array.isArray(s.items)) return '';
            const sid = props.sessionId;
            for (let i = 0; i < s.items.length; i += 1) {
              const w = s.items[i];
              if (w && Array.isArray(w.sessionIds) && sid && w.sessionIds.indexOf(sid) >= 0) return w.path || '';
            }
            return '';
          };
          const workspacePath = useWorkspaces ? useWorkspaces(SEL_WS_PATH) : '';

          const demoData = demo ? getDemoData() : null;
          const sourceNodes = demo ? demoData.nodes : chatNodes;
          const sourceRunning = demo ? demoData.runningCalls : chatRunning;
          const sourceCatalog = demo ? demoData.catalog : catalog;

          const tree = React.useMemo(function () {
            return buildRelayTree(
              sourceNodes, sourceRunning, sourceCatalog,
              demo ? demoData.outlines : outlines,
              demo ? EMPTY : calls,
            );
          }, [sourceNodes, sourceRunning, sourceCatalog, demo, outlines, calls]);
          const rows = tree.rows || EMPTY;
          const lanes = tree.lanes || [];
          const truncated = tree.truncated || 0;

          /* 子代理「做了什么」：子会话的事件不在父会话日志里，所以要对每个子会话
           * 短暂 retain（打开它自己的历史），再读它的 Chat 会话快照 —— 里面是它真实的
           * 工具调用与回复，带真实时间戳，可以直接和父会话的行按时间交错。
           * 取不到 Chat 就退回它的 turnOutline 投影（每轮任务/产出）。
           * 都拿不到（子会话已删/未落盘）就静默降级成只有 fork/merge。 */
          const catalogList = Array.isArray(sourceCatalog) ? sourceCatalog : EMPTY;
          const lanesRef = React.useRef(EMPTY);
          lanesRef.current = lanes;
          /* 第四层 bug：effect 只依赖 [sessionId, demo]，闭包里的 sourceCatalog 被冻结在
           * **首次渲染**（此时还没有子代理，是空数组）。新会话里子代理是之后才出现的，
           * discover() 于是永远返回 []，泳道只剩 turnOutline 的 1~2 行。
           * 用一个每次渲染都更新的 ref 读「当前」catalog。 */
          const catalogRef = React.useRef(EMPTY);
          catalogRef.current = catalogList;
          React.useEffect(function () {
            if (demo) return; // 演示数据自带 outlines，不需要去拉真子会话
            const hostCtx = props.__ctx;
            const svc = hostCtx && hostCtx.sessions;
            /* 静默降级是这里最大的问题：以前 svc/retain 缺失就直接 return，
             * 用户看到的是「子代理只做了任务+结果，什么都没干」，却没有任何线索。
             * 现在把每种放弃原因都打出来（前缀统一 gt-diag，便于抓日志）。 */
            const diag = function (why, extra) {
              try {
                console.log('[git-tree][gt-diag] ' + why + (extra ? ' ' + extra : ''));
              } catch (e) { /* ignore */ }
            };
            if (!svc) { diag('no-sessions-service', 'ctx=' + Object.keys(hostCtx || {}).join('|')); return; }
            if (typeof svc.retain !== 'function') { diag('no-retain', 'keys=' + Object.keys(svc).join('|')); return; }
            const parentId = props.sessionId;
            if (!parentId) { diag('no-parent-session'); return; }
            diag('effect-start', 'parent=' + parentId
              + ' catalog=' + (catalogRef.current || EMPTY).length);

            /* 候选子会话：catalog 投影 + 会话目录里「父会话是当前会话」的那些。
             * 两者都是异步到达的，所以每次调用都重新读 catalogRef.current（不要闭包捕获）。 */
            const discover = function () {
              const seen = {};
              const out = [];
              const push = function (id, mode) {
                if (!id || seen[id] || outlineFetched.current[parentId + ':' + id]) return;
                seen[id] = true;
                out.push({ id: id, mode: mode || 'continuable' });
              };
              (catalogRef.current || EMPTY).forEach(function (e) {
                if (!e || e.mode === 'external') return;
                push(e.childSessionId || e.id, e.mode);
              });
              try {
                const snap = svc.list && typeof svc.list.getSnapshot === 'function' ? svc.list.getSnapshot() : null;
                const byId = snap && snap.byId ? snap.byId : null;
                if (byId && typeof svc.subagentAddress === 'function') {
                  Object.keys(byId).forEach(function (id) {
                    let addr = null;
                    try { addr = svc.subagentAddress(id); } catch (err) { addr = null; }
                    if (addr && addr.parentSessionId === parentId) push(id, addr.mode);
                  });
                }
              } catch (err) { /* 目录读不到就只靠 catalog */ }
              return out.slice(0, 8);
            };
            const ac = new AbortController();
            const refs = [];
            const chatSubs = {}; // 每个子会话 chat target 的订阅（激活用的，必须留存）
            let cancelled = false;

            const readProjections = function (ref) {
              const store = ref && ref.binding && ref.binding.session && ref.binding.session.projections;
              if (!store) return null;
              try {
                const outline = typeof store.get === 'function' ? store.get('turnOutline') : null;
                const timing = typeof store.get === 'function' ? store.get('subagentTiming') : null;
                if (Array.isArray(outline) || timing) {
                  return { entries: Array.isArray(outline) ? outline : [], settledMs: timing && timing.settledMs || 0 };
                }
              } catch (err) { /* ignore */ }
              return null;
            };
            const readChat = function (ref, id) {
              const conv = hostCtx.uiConversation;
              if (!conv || typeof conv.binding !== 'function') return null;
              try {
                const target = conv.binding(ref.binding).target('chat');
                if (!target) return null;
                // 关键：target 只有被订阅才会开始组装（ui-conversation README: 首次订阅时激活）
                if (!chatSubs[id] && typeof target.subscribe === 'function') {
                  chatSubs[id] = target.subscribe(function () {});
                }
                const snap = typeof target.getSnapshot === 'function' ? target.getSnapshot() : null;
                const nodes = snap && snap.legacy && Array.isArray(snap.legacy.nodes) ? snap.legacy.nodes : null;
                return nodes && nodes.length ? nodes : null;
              } catch (err) {
                if (!chatErrLogged) {
                  chatErrLogged = true;
                  try { console.log('[git-tree] chat err', String(err && err.message || err)); } catch (e) { /* ignore */ }
                }
                return null;
              }
            };

            /* 读一个子会话：**并行**、**持续重试到拿到丰富数据为止**。
             *
             * 曾经的两个错误（都能单独造成「子代理只跑了一步」）：
             *  ① 轮询只等 8×350ms ≈ 2.8s。子代理要跑几分钟，那时它的 Chat 还没落盘，
             *     于是只读到 turnOutline 的 1 条（任务），泳道就永远 3 行。
             *  ② 拿到「薄数据」也把 outlineFetched 标记成已取 → 之后再也不重试。
             * 现在：薄数据先渲染（用户立刻能看到任务），但**不标记已取**，
             * 只要泳道还活跃就继续轮询（700ms 一次，活跃期最多 5 分钟），拿到 Chat 就替换。
             * 各子会话并行处理，互不阻塞（以前是串行 step，一个慢的全队等着）。 */
            const RICH_MIN_ENTRIES = 2; // turnOutline >= 2 条（任务+产出）才算「丰富」
            const pollChild = function (entry) {
              if (cancelled) return;
              const id = entry.id;
              let ref = null;
              try {
                const address = (typeof svc.subagentAddress === 'function' ? svc.subagentAddress(id) : null)
                  || {
                    parentSessionId: parentId,
                    childSessionId: id,
                    mode: entry.mode === 'one-shot' || entry.mode === 'unknown' || entry.mode === 'continuable'
                      ? entry.mode : 'continuable',
                  };
                ref = svc.retain(address, { source: 'git-tree', signal: ac.signal });
                refs.push(ref);
              } catch (err) {
                try { console.log('[git-tree] retain failed', id, String(err && err.message || err)); } catch (e) { /* ignore */ }
                return;
              }
              /* 第五层 bug（真凶）：「子代理已结束」这个判断一直是错的。
               *
               * 原来 settled() 读的是 lane.active，而 lane.active = !hasResult ——
               * hasResult 指的是**派发那一刻**父会话里已经有结果（任务建好了/已受理），
               * 不是子代理跑完。于是每条子泳道一出现就是「已结束」：
               * 第一次读到非空 Chat（实测 chat=5：system + 用户 brief + 首条 assistant）
               * 就同时满足 gotRich && settled()，立刻写 outlineFetched → 之后再也不读，
               * 泳道永远 3 行。而子代理其实在后台跑了 14~27 次工具调用
               * （会话记录 ~/.dsh/sessions 下 session.v4.jsonl.zstd 的 tool/call 计数为证）。
               *
               * 这一版不再相信任何状态位，只相信**它还在不在长**：
               *  · 每 700ms 读一次快照，长度变长就刷新 lastGrow；
               *  · 连续 QUIET_FINAL_MS(45s) 没变长，才算这个子代理收工（降级到 turnOutline 也不再重读）；
               *  · 收工之后仍然每 8s 回看一眼，发现又长了就「复活」继续读 —— 子代理跑到一半
               *    安静 45s（比如在跑一条长命令）而后面还有十几步的情况，靠这一步补回来。
               */
              const QUIET_FINAL_MS = 45000;
              const SLOW_POLL_MS = 1500;
              const RECHECK_MS = 8000;
              let tries = 0;
              let lastCount = -1;
              let lastGrow = Date.now();
              const publish = function (payload) {
                setOutlines(function (prev) {
                  const cur = prev && prev[id];
                  // 已经拿到更长的 Chat 就别退回短的
                  if (cur && cur.nodes && payload.nodes && cur.nodes.length > payload.nodes.length) return prev;
                  if (cur && cur.nodes && !payload.nodes) return prev;
                  const next = Object.assign({}, prev || {});
                  next[id] = payload;
                  return next;
                });
              };
              const countOf = function (payload) {
                if (!payload) return 0;
                if (payload.nodes) return payload.nodes.length;
                return (payload.entries || []).length;
              };
              /* 读一次子会话快照：优先真实 Chat（每一步工具调用都在里面），
               * 读不到才退回 turnOutline 投影（只有每轮任务/产出，很薄）。 */
              const readOnce = function () {
                let payload = null;
                let gotRich = false;
                const chat = readChat(ref, id);
                if (chat && chat.length) {
                  payload = { nodes: chat };
                  gotRich = true;
                } else {
                  const proj = readProjections(ref);
                  if (proj && (proj.entries.length || proj.settledMs)) {
                    payload = proj;
                    gotRich = proj.entries.length >= RICH_MIN_ENTRIES;
                  }
                }
                return { payload: payload, gotRich: gotRich, count: countOf(payload) };
              };
              /* 收工后回看：真收工的子代理这里永远读到同样的长度（每 8s 一次，可以忽略成本）；
               * 还在跑的子代理这里会读到更长，于是复活成 700ms 快读。 */
              const scheduleRecheck = function () {
                if (cancelled) return;
                setTimeout(function () {
                  if (cancelled) return;
                  let cur = null;
                  try { cur = readOnce(); } catch (err) { cur = null; }
                  if (cur && cur.gotRich && cur.count > lastCount) {
                    delete outlineFetched.current[parentId + ':' + id];
                    inFlight[id] = true;
                    lastGrow = Date.now();
                    lastCount = cur.count;
                    diag('child-revive', id, 'count=' + cur.count);
                    publish(cur.payload);
                    poll();
                    return;
                  }
                  scheduleRecheck();
                }, RECHECK_MS);
              };
              const poll = function () {
                if (cancelled) return;
                const got = readOnce();
                if (got.payload) publish(got.payload);
                if (got.count > lastCount) {
                  lastCount = got.count;
                  lastGrow = Date.now();
                }
                tries += 1;
                const quiet = Date.now() - lastGrow;
                if (got.gotRich && quiet >= QUIET_FINAL_MS) {
                  outlineFetched.current[parentId + ':' + id] = true;
                  delete inFlight[id];
                  diag('child-quiet-final', id, 'chat=' + lastCount
                    + ' quiet=' + Math.round(quiet / 1000) + 's tries=' + tries);
                  scheduleRecheck();
                  return;
                }
                if (tries >= 1800) { // 700ms × 1800 ≈ 21 分钟
                  delete inFlight[id];
                  diag('child-give-up', id, 'tries=' + tries + ' chat=' + lastCount
                    + ' quiet=' + Math.round(quiet / 1000) + 's');
                  scheduleRecheck();
                  return;
                }
                setTimeout(poll, quiet >= 12000 ? SLOW_POLL_MS : 700);
              };
              Promise.resolve(ref.ready).then(poll).catch(function (err) {
                try { console.log('[git-tree] ready failed', id, String(err && err.message || err)); } catch (e) { /* ignore */ }
              });
            };

            const run = function (targets) {
              (targets || EMPTY).forEach(pollChild);
            };

            /* 发现 + 处理子会话。
             *
             * 曾经的错误：只处理「还在跑」的子代理（`l.active`），理由是省成本。
             * 后果是所有**已结束**的子代理泳道永远只有 start/任务/结果 三行 ——
             * 用户看到的“子代理只跑了一步”，其实是插件没去读它做过什么。
             * 正确做法：全部子代理都读（有上限、有缓存），活跃的优先。 */
            /* 发现循环：只要有子代理还没拿到「丰富数据」就一直重试。
             *
             * 曾经是 `if (round <= 12) setTimeout(start, 500)` —— 12 轮 ≈ 6 秒就彻底停。
             * 但子代理要跑几分钟，6 秒时它的 Chat 还没落盘，于是永远只剩 turnOutline 的那一条，
             * 泳道固定 3 行。这是「子代理只跑了一步」的第三层原因。
             * 现在：1 秒一轮，只要还有 pending 就继续（最多 10 分钟），
             * 并且新出现的子代理会被自动接上（inFlight 去重，避免同一 id 开两条轮询）。 */
            const inFlight = {};
            let round = 0;
            /* 600 轮 × 1~3s ≈ 20~30 分钟。为什么不再「没 pending 就停」：
             * 子代理可能是分波派出的（实测一次会话里 task-1..6 派了两轮），
             * 第一波都被标记成「已收工」之后发现循环就停了，第二波永远进不来。
             * 树的价值就在于「它一直在长」，所以宁可留着这个 1~3s 的低成本探测。 */
            const MAX_ROUNDS = 600;
            const start = function () {
              if (cancelled) return;
              round += 1;
              const all = discover();
              const fresh = all.filter(function (t) {
                if (!t || !t.id) return false;
                if (outlineFetched.current[parentId + ':' + t.id]) return false; // 已拿到丰富数据
                if (inFlight[t.id]) return false;                                 // 已经在轮询
                return true;
              });
              if (fresh.length) {
                if (round === 1 || Object.keys(inFlight).length === 0) {
                  diag('children', 'all=' + all.length + ' fresh=' + fresh.length
                    + ' ids=' + fresh.map(function (t) { return t.id; }).join('|'));
                }
                fresh.forEach(function (t) { inFlight[t.id] = true; });
                run(fresh);
              } else if (round === 1) {
                diag('no-children', 'lanes=' + (lanesRef.current || EMPTY)
                  .map(function (l) { return l.index + ':' + (l.active ? 'A' : '-') + ':' + l.id; }).join(',')
                  + ' catalog=' + (catalogRef.current || EMPTY).length);
              }
              // 还有没拿到丰富数据的子代理（或还没发现任何子代理）→ 继续等
              const stillThin = all.some(function (t) {
                return t && t.id && !outlineFetched.current[parentId + ':' + t.id];
              });
              // 前 120 轮（≈2 分钟）1s 一轮盯着；之后降到 3s 一轮，仍然一直盯着（分波派出的也能接上）
              if (round < MAX_ROUNDS) {
                setTimeout(start, round < 120 ? 1000 : 3000);
              } else {
                diag('discovery-stop', 'round=' + round + ' all=' + all.length
                  + ' thin=' + stillThin);
              }
            };
            start();

            return function () {
              cancelled = true;
              try { ac.abort(); } catch (err) { /* ignore */ }
              Object.keys(chatSubs).forEach(function (id) {
                try { if (typeof chatSubs[id] === 'function') chatSubs[id](); } catch (err) { /* ignore */ }
                delete chatSubs[id];
              });
              refs.forEach(function (ref) { try { ref.release(); } catch (err) { /* ignore */ } });
              refs.length = 0;
            };
          }, [props.sessionId, demo]);

          const rowH = dense ? DENSE_ROW_H : ROW_H;
          const laneCount = Math.max(1, lanes.length);
          // 列距先取理想值（放得下顶部卡片），面板变窄就等比压缩，右侧文字列永远留在可视区
          const TEXT_MIN = 148;
          const usable = Math.max(0, (panelW || 420) - TEXT_MIN);
          const pitch = laneCount <= 1 ? LANE_W : Math.max(34, Math.min(LANE_W, usable / (laneCount - 1)));
          const lanesWidth = LANE_X0 + (laneCount - 1) * pitch + 10;
          const canvasW = lanesWidth + TEXT_MIN + 20;
          const canvasH = Math.max(rows.length * rowH, rowH);
          const yOf = function (i) { return i * rowH + rowH / 2; };
          const xOf = function (i) { return LANE_X0 + i * pitch; };
          const dimmed = function (laneIndex) {
            return focusLane !== null && focusLane !== laneIndex;
          };

          /* 点上方工具条：① 算出这条光线从哪飞到哪 ② 先记一条本机事件（树里立刻多一个节点）
           * ③ 发光线 ④ 真正启动（Host 按 apps.json 执行，浏览器只送 id / 项目 id）。
           * 有 projects[] 的条目先弹项目菜单 —— 「调用了哪个工程」必须看得见。 */
          const [appMenu, setAppMenu] = React.useState(null);

          const onLaunch = function (app, ev, idx) {
            if (!app) return;
            const btn = ev && ev.currentTarget;
            // 项目菜单：坐标算成「相对工具条这一行」的偏移（外层 .gt-apps-wrap 是 position:relative）
            if (app.projects && app.projects.length > 0) {
              const r = btn && typeof btn.getBoundingClientRect === 'function' ? btn.getBoundingClientRect() : null;
              const wrap = btn && btn.parentElement && btn.parentElement.parentElement;
              const wr = wrap && typeof wrap.getBoundingClientRect === 'function' ? wrap.getBoundingClientRect() : null;
              const x = r && wr ? Math.round(r.left - wr.left) : 6;
              const y = r && wr ? Math.round(r.bottom - wr.top + 2) : 56;
              setAppMenu(function (prev) {
                if (prev && prev.appId === app.id) return null; // 再点一次收起
                return { appId: app.id, x, y };
              });
              setAppMsg(null);
              return;
            }
            setAppMenu(null);
            doLaunch(app, ev, null);
          };

          const doLaunch = function (app, ev, project) {
            if (!app) return;
            const btn = ev && ev.currentTarget;
            const r = btn && typeof btn.getBoundingClientRect === 'function' ? btn.getBoundingClientRect() : null;
            const from = r
              ? { x: r.left + r.width / 2, y: r.top + r.height / 2 }
              : { x: 40, y: 110 };
            const call = {
              id: 'app-' + Date.now().toString(36) + '-' + String(Math.random()).slice(2, 6),
              time: Date.now(),
              appId: app.id,
              label: app.label,
              color: app.color,
              glyph: app.glyph,
              projectId: project ? project.id : '',
              projectLabel: project ? project.label : '',
              ok: true,
            };
            const persist = function (list) {
              saveCalls(props.sessionId, list);
              return list;
            };
            const patch = function (extra) {
              setCalls(function (prev) {
                const base = Array.isArray(prev) ? prev.slice() : [];
                let found = false;
                for (let i = 0; i < base.length; i += 1) {
                  if (base[i] && base[i].id === call.id) { base[i] = Object.assign({}, base[i], extra); found = true; }
                }
                if (!found) base.push(Object.assign({}, call, extra));
                return persist(base);
              });
            };
            const next = persist((Array.isArray(calls) ? calls : []).concat([call]));
            setCalls(next);
            setAppMsg(null);

            /* 落点要在「新节点已经渲染完」之后量：节点是 DOM 里最后一个 app 图标，
             * 直接读它的屏幕矩形最准（跟滚动、跟随、换列都无关）。 */
            const fly = function (attempt) {
              try {
                const holder = scrollRef.current
                  ? scrollRef.current.querySelectorAll('.gt-g-holder .gt-g.app')
                  : null;
                const last = holder && holder.length ? holder[holder.length - 1] : null;
                if (last) {
                  const lr = last.getBoundingClientRect();
                  if (beamRef.current) {
                    beamRef.current.emit(from, { x: lr.left + lr.width / 2, y: lr.top + lr.height / 2 }, app.color);
                  }
                  return;
                }
              } catch (err) { /* 读不到就退回几何位置 */ }
              if (attempt < 6) { setTimeout(function () { fly(attempt + 1); }, 40); return; }
              // 兜底：按几何算（画布最后一行 + lane 0）
              const box = scrollRef.current;
              const canvas = box ? box.querySelector('.gt-canvas') : null;
              const cr = canvas ? canvas.getBoundingClientRect() : null;
              if (cr && beamRef.current) {
                beamRef.current.emit(from, { x: cr.left + xOf(0), y: cr.top + rows.length * rowH }, app.color);
              }
            };
            setTimeout(function () { fly(0); }, 60);

            // 当前工作区目录：优先会话绑定的、其次工作区快照里包含本会话的那个
            let cwd = '';
            try {
              const svc = props.__ctx && props.__ctx.sessions;
              const binding = svc && typeof svc.binding === 'function' ? svc.binding(props.sessionId) : null;
              const session = binding && binding.session;
              cwd = (session && (session.cwd || session.workingDirectory)) || '';
            } catch (err) { cwd = ''; }
            if (!cwd && workspacePath) cwd = workspacePath;

            if (typeof fetch !== 'function') { patch({ ok: false, detail: '这个环境不能启动本机程序' }); return; }
            fetch('/git-tree/launch', {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ id: app.id, projectId: project ? project.id : '', cwd: cwd }),
            })
              .then(function (res) { return res.json().catch(function () { return null; }); })
              .then(function (res) {
                if (res && res.ok === true) {
                  const launched = res.launched || {};
                  patch({
                    ok: true,
                    detail: launched.path || '已启动',
                    projectLabel: launched.project || (project ? project.label : ''),
                  });
                  return;
                }
                const why = (res && (res.message || res.code)) || '启动失败';
                patch({ ok: false, detail: why });
                setAppMsg(app.label + (project ? ' · ' + project.label : '') + ' · ' + why);
              })
              .catch(function (err) {
                patch({ ok: false, detail: String(err && err.message || err) });
                setAppMsg(app.label + ' · 启动请求失败');
              });
          };

          // 参考 Lancer：分叉/合流是「虚线」曲线，运行中的泳道再叠一条流动光线。
          const view = React.useMemo(function () {
            const byId = new Map();
            rows.forEach(function (r) { byId.set(r.id, r); });
            const items = [];
            const beams = [];

            lanes.forEach(function (lane) {
              const x = xOf(lane.index);
              const startRow = lane.startRowId ? byId.get(lane.startRowId) : null;
              const lastRow = lane.lastRowId ? byId.get(lane.lastRowId) : null;
              const isMain = lane.index === 0;
              // 子泳道的竖线止于它自己最后一行；合流行在主泳道上，不能把线拉到那边（会多出一截尾巴）
              let y0 = isMain ? 0 : (startRow ? yOf(startRow.index) : 0);
              let y1 = isMain || lane.active
                ? canvasH
                : lastRow ? yOf(lastRow.index) : y0;
              if (y1 < y0) y1 = y0;
              items.push(h('path', {
                key: 'lane-' + lane.index,
                d: 'M ' + x + ' ' + y0 + ' L ' + x + ' ' + y1,
                stroke: lane.color, strokeWidth: 1.4, fill: 'none',
                opacity: dimmed(lane.index) ? 0.18 : 0.8,
              }));
            });

            lanes.forEach(function (lane) {
              if (lane.index === 0) return;
              const opacity = dimmed(lane.index) ? 0.18 : 0.9;
              const fork = lane.forkRowId ? byId.get(lane.forkRowId) : null;
              const start = lane.startRowId ? byId.get(lane.startRowId) : null;
              if (fork && start) {
                const x0 = xOf(0);
                const y0 = yOf(fork.index);
                const x1 = xOf(lane.index);
                const y1 = yOf(start.index);
                const d = 'M ' + x0 + ' ' + y0
                  + ' C ' + x0 + ' ' + (y0 + rowH * 0.4) + ', ' + x1 + ' ' + (y1 - rowH * 0.4) + ', ' + x1 + ' ' + y1;
                items.push(h('path', {
                  key: 'fork-' + lane.index, d: d,
                  stroke: lane.color, strokeWidth: 1.3, fill: 'none',
                  strokeDasharray: '3 3', opacity: opacity,
                }));
                // 只有「还在跑」的子代理才给流动光线，历史分叉保持静态虚线
                if (lane.active && beams.length < MAX_BEAMS) {
                  beams.push({ key: 'beam-' + lane.index, d: d, color: lane.color });
                }
              }
              const last = lane.lastRowId ? byId.get(lane.lastRowId) : null;
              const merge = lane.endRowId ? byId.get(lane.endRowId) : null;
              if (last && merge) {
                const x1 = xOf(lane.index);
                const y1 = yOf(last.index);
                const x0 = xOf(0);
                const y0 = yOf(merge.index);
                const d = 'M ' + x1 + ' ' + y1
                  + ' C ' + x1 + ' ' + (y1 + rowH * 0.4) + ', ' + x0 + ' ' + (y0 - rowH * 0.4) + ', ' + x0 + ' ' + y0;
                items.push(h('path', {
                  key: 'merge-' + lane.index, d: d,
                  stroke: lane.color, strokeWidth: 1.3, fill: 'none',
                  strokeDasharray: '3 3', opacity: opacity,
                }));
              }
            });

            // 光线层：同一条分叉路径再叠一条流动虚线（只在运行中泳道）
            beams.forEach(function (b) {
              items.push(h('path', {
                key: b.key, d: b.d, stroke: b.color, strokeWidth: 2.2, fill: 'none',
                strokeLinecap: 'round', strokeDasharray: '12 110',
                filter: 'url(#gt-glow)', className: 'gt-beam',
              }));
            });

            // 每个节点在泳道线上挖一个洞：空心圆（提交/审查/起点）不能被线穿过，
            // 否则“空心”看起来就像被切开的实心。用 SVG mask 而不是描边底色，
            // 这样在明暗两套主题、任意容器底色下都对。
            const holes = rows.map(function (r) {
              return h('circle', {
                key: 'hole-' + r.id,
                cx: xOf(r.lane), cy: yOf(r.index), r: dense ? 4.5 : GLYPH_MASK_R, fill: '#000',
              });
            });

            return { items: items, holes: holes };
          }, [rows, lanes, canvasH, rowH, dense, focusLane, pitch]);

          // 挂载与行数变化后滚到底：首帧字体/CSS 可能还没算出高度，所以补一帧再滚一次。
          React.useEffect(function () {
            const el = scrollRef.current;
            if (!el || !follow) return;
            mountGuardRef.current = Date.now();
            const scroll = function () {
              if (!scrollRef.current) return;
              const box = scrollRef.current;
              if (box.scrollHeight > box.clientHeight) box.scrollTop = box.scrollHeight;
            };
            scroll();
            let raf = 0;
            try { raf = requestAnimationFrame(scroll); } catch (err) { raf = 0; }
            const t = setTimeout(scroll, 80);
            return function () {
              if (raf) { try { cancelAnimationFrame(raf); } catch (err) { /* ignore */ } }
              clearTimeout(t);
            };
          }, [rows.length, follow]);

          const onScroll = function (e) {
            const el = e && e.currentTarget;
            if (!el) return;
            // 刚挂载时的滚动事件不算“用户向上翻”，否则跟随会被自己关掉。
            if (Date.now() - mountGuardRef.current < 400) return;
            const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
            if (gap > 40) {
              setFollow(false);
              setShowCapsule(true);
            } else {
              setFollow(true);
              setShowCapsule(false);
            }
          };

          const resumeFollow = function () {
            setFollow(true);
            setShowCapsule(false);
            const el = scrollRef.current;
            if (el) el.scrollTop = el.scrollHeight;
          };

          /** 长会话只加载了尾部一页时，往回翻一页历史，让更早的子代理回到窗口里。 */
          const loadOlder = function () {
            try {
              const svc = props.__ctx && props.__ctx.sessions;
              if (!svc || typeof svc.binding !== 'function') return;
              const binding = svc.binding(props.sessionId);
              const session = binding && binding.session;
              if (session && typeof session.loadOlder === 'function') {
                const p = session.loadOlder();
                if (p && typeof p.catch === 'function') p.catch(function () {});
              }
            } catch (err) { /* 页面没绑定就什么也不做 */ }
          };

          const toggleFollow = function () {
            if (follow) {
              setFollow(false);
              setShowCapsule(true);
            } else {
              resumeFollow();
            }
          };

          const onMove = function (ev) {
            const p = lastTipPos.current;
            const x = ev.clientX;
            const y = ev.clientY;
            if (Math.abs(x - p.x) < 6 && Math.abs(y - p.y) < 6) return;
            lastTipPos.current = { x: x, y: y };
            setTip(function (t) { return (t ? { row: t.row, x: x, y: y } : t); });
          };

          const onRowClick = function (row) {
            setSelected(row.id);
            try {
              if (typeof document === 'undefined') return;
              let target = null;
              if (row.seq != null && row.seq !== '') {
                try { target = document.querySelector('[data-seq="' + row.seq + '"]'); } catch (e) { target = null; }
              }
              if (!target && row.callId) {
                try { target = document.querySelector('[data-call-id="' + row.callId + '"]'); } catch (e) { target = null; }
              }
              if (target && typeof target.scrollIntoView === 'function') {
                target.scrollIntoView({ behavior: 'smooth', block: 'center' });
              }
            } catch (err) {
              /* 找不到只高亮，不报错 */
            }
          };

          const rowEls = React.useMemo(function () {
            return rows.map(function (row) {
              const lane = laneOf(lanes, row.lane);
              const color = lane.color || LANE_COLORS[0];
              const dim = dimmed(row.lane);
              return h('div', {
                key: row.id,
                className: 'gt-row' + (selected === row.id ? ' sel' : '') + (dim ? ' dim' : ''),
                style: { top: row.index * rowH, height: rowH, paddingLeft: lanesWidth + 6 },
                onMouseEnter: function (ev) {
                  lastTipPos.current = { x: ev.clientX, y: ev.clientY };
                  setTip({ row: row, x: ev.clientX, y: ev.clientY });
                },
                onMouseMove: onMove,
                onMouseLeave: function () {
                  lastTipPos.current = { x: -999, y: -999 };
                  setTip(null);
                },
                onClick: function () { onRowClick(row); },
              },
                h('span', { className: 'gt-g-holder', style: { left: xOf(row.lane) - 7, top: rowH / 2 - 7 } },
                  renderGlyph(row, color)),
                h('span', { className: 'gt-title' }, row.title),
                h('span', { className: 'gt-meta' }, row.running ? '⋯' : '')
              );
            });
          }, [rows, lanes, lanesWidth, rowH, selected, focusLane, dense]);

          /* 每长出一行就拉一根光线：上一行的图形 → 新行的图形。
           * 为什么放在 DOM 之后：落点必须量**渲染后**的坐标（行会被压缩/换列/滚动），
           * 提前算几何会和实际位置差十几像素。首次挂载不发光（那是历史，不是「刚刚发生」）。 */
          const seenRowsRef = React.useRef(null);
          React.useEffect(function () {
            const ids = rows.map(function (r) { return r.id; });
            const prevIds = seenRowsRef.current;
            seenRowsRef.current = ids;
            if (!prevIds) return;
            const added = ids.filter(function (id) { return prevIds.indexOf(id) < 0; });
            if (!added.length) return;
            const timer = setTimeout(function () {
              try {
                const box = scrollRef.current;
                if (!box || !beamRef.current) return;
                const holders = box.querySelectorAll('.gt-row .gt-g-holder');
                for (let k = 0; k < added.length; k += 1) {
                  const idx = ids.indexOf(added[k]);
                  const cur = holders[idx];
                  const prev = holders[idx - 1] || holders[idx];
                  if (!cur || !prev) continue;
                  const a = prev.getBoundingClientRect();
                  const b = cur.getBoundingClientRect();
                  const row = rows[idx];
                  const lane = laneOf(lanes, row ? row.lane : 0);
                  beamRef.current.emit(
                    { x: a.left + a.width / 2, y: a.top + a.height / 2 },
                    { x: b.left + b.width / 2, y: b.top + b.height / 2 },
                    (row && row.appColor) || (lane && lane.color) || '#3B82F6'
                  );
                }
              } catch (err) { /* 光线是装饰，失败不影响树 */ }
            }, 70);
            return function () { clearTimeout(timer); };
          }, [rows]);

          let tipEl = null;
          if (tip) {
            const tipLane = laneOf(lanes, tip.row.lane);
            const pos = tipPos(tip.x, tip.y);
            tipEl = h('div', { className: 'gt-tip', style: pos },
              h('div', { className: 'gt-tip-head' },
                h('span', null, glyphMeta(tip.row.glyph).label),
                h('span', { className: 'gt-tip-bar', style: { background: tipLane.color } }),
                h('span', null, tipLane.label),
                h('span', null, timeStr(tip.row.sortTime))
              ),
              h('div', { className: 'gt-tip-t' }, tip.row.title),
              tip.row.detail ? h('div', { className: 'gt-tip-d' }, tip.row.detail) : null,
              tip.row.isError ? h('div', { className: 'gt-tip-e' }, '错误：' + (tip.row.detail || '执行失败')) : null
            );
          }

          const totalEvents = rows.length + truncated;

          // 顶部每条泳道一张卡片：这是「哪个会话 / 哪个子代理」的唯一身份来源
          const laneCards = lanes.map(function (lane) {
            const on = focusLane === lane.index;
            return h('button', {
              key: 'card-' + lane.index,
              className: 'gt-lane',
              type: 'button',
              'data-on': on ? '1' : '0',
              'data-lane': String(lane.index),
              style: { '--lc': lane.color },
              title: lane.label + (lane.active ? '（运行中）' : '（已结束）'),
              onClick: function () { setFocusLane(on ? null : lane.index); },
            },
              h('span', { className: 'gt-lane-name' }, lane.label),
              h('span', { className: 'gt-lane-state' },
                h('span', { className: 'gt-lane-dot' + (lane.active ? '' : ' idle') }),
                lane.active ? '运行中' : '已结束')
            );
          });

          return h('div', {
            className: 'gt-root' + (dense ? ' dense' : ''),
            ref: rootRef,
            'data-panel': tabInfo && tabInfo.panel && tabInfo.panel.id ? String(tabInfo.panel.id) : '',
          },
            h('style', null, CSS),
            h('header', { className: 'gt-head' },
              h('span', { className: 'gt-name' }, 'GitTree'),
              h('span', { className: 'gt-count' }, totalEvents + ' 个事件 · ' + lanes.length + ' 条泳道'),
              h('button', {
                className: 'gt-btn', type: 'button', 'data-gt': 'focus',
                'data-on': focusLane !== null ? '1' : '0',
                onClick: function () { setFocusLane(null); },
              }, focusLane !== null ? '全部' : '聚焦'),
              h('button', {
                className: 'gt-btn', type: 'button', 'data-gt': 'dense',
                'data-on': dense ? '1' : '0',
                onClick: function () { setDense(!dense); },
              }, '总览'),
              h('button', {
                className: 'gt-btn', type: 'button', 'data-gt': 'demo',
                'data-on': demo ? '1' : '0',
                onClick: function () { setDemo(!demo); },
              }, '演示'),
              h('button', {
                className: 'gt-btn', type: 'button', 'data-gt': 'fit',
                'data-on': follow ? '1' : '0',
                onClick: toggleFollow,
              }, '跟随')
            ),
            // 上方工具条：点一下 → 启动 + 树上记一个节点 + 一条光线飞过去。
            // 外面这层是**定位锚点**：项目菜单是它的绝对定位子元素，
            // 所以坐标一律算成「相对本行」的偏移，不掺任何全局面板偏移（否则菜单会画到别处）。
            h('div', { className: 'gt-apps-wrap' },
              h('div', { className: 'gt-apps' },
              apps.map(function (app, idx) {
                return h('button', {
                  key: app.id,
                  className: 'gt-app',
                  type: 'button',
                  'data-app': app.id,
                  title: app.label + (app.note ? ' · ' + app.note : ''),
                  onClick: function (ev) { onLaunch(app, ev, idx); },
                },
                  h('span', { className: 'gt-app-ico', style: { background: app.color || '#3B82F6' } },
                    app.hasIcon
                      ? h('img', { src: '/git-tree/icon/' + encodeURIComponent(app.id), alt: '' })
                      : (app.glyph || String(app.label || '').slice(0, 2))),
                  h('span', { className: 'gt-app-name' }, app.label),
                  app.projectCount > 0
                    ? h('span', { className: 'gt-app-dot', title: app.projectCount + ' 个项目' })
                    : null);
              }),
              h('button', {
                className: 'gt-app gt-app-add',
                type: 'button',
                title: '在插件目录的 apps.json 里增删条目（改完刷新页面即生效）',
                onClick: function () {
                  setAppMsg('配置位置：插件目录 / apps.json（改完刷新页面）');
                },
              },
                h('span', { className: 'gt-app-ico' }, '+'),
                h('span', { className: 'gt-app-name' }, '配置'))
              ),
              // 项目菜单：一条软件下配了多个工程/模型时，先选「哪个项目」再启动
              appMenu
                ? (function () {
                    const app = apps.find(function (a) { return a.id === appMenu.appId; });
                    if (!app) return null;
                    return h('div', {
                      className: 'gt-app-menu',
                      style: { left: Math.max(2, appMenu.x), top: appMenu.y },
                    },
                      h('div', { className: 'gt-app-menu-head' }, app.label + ' · 选择要打开的项目'),
                      (app.projects || []).map(function (p) {
                        return h('button', {
                          key: app.id + ':' + p.id,
                          className: 'gt-app-menu-item',
                          type: 'button',
                          'data-project': p.id,
                          title: p.label,
                          onClick: function (ev) {
                            setAppMenu(null);
                            doLaunch(app, ev, p);
                          },
                        },
                          h('span', { className: 'gt-app-menu-dot', style: { background: app.color || '#3B82F6' } }),
                          h('span', { className: 'gt-app-menu-label' }, p.label));
                      }),
                      h('button', {
                        className: 'gt-app-menu-item gt-app-menu-plain',
                        type: 'button',
                        'data-project': '',
                        onClick: function (ev) { setAppMenu(null); doLaunch(app, ev, null); },
                      }, h('span', { className: 'gt-app-menu-dot gt-app-menu-dot-plain' }),
                         h('span', { className: 'gt-app-menu-label' }, '只打开应用（不带项目）')));
                  })()
                : null
            ),
            appMsg ? h('div', { className: 'gt-app-msg' }, appMsg) : null,
            lanes.length > 0 ? h('div', { className: 'gt-lanes' }, laneCards) : null,
            truncated > 0
              ? h('div', { className: 'gt-trunc' }, '⋯ 已折叠更早的 ' + truncated + ' 个事件')
              : null,
            h('div', { className: 'gt-body' },
              h('div', { className: 'gt-scroll', ref: scrollRef, onScroll: onScroll },
                h('div', { className: 'gt-canvas', style: { height: canvasH, minWidth: canvasW, position: 'relative' } },
                  h('svg', { className: 'gt-lines', width: canvasW, height: canvasH },
                    h('defs', null,
                      h('filter', { id: 'gt-glow', x: '-60%', y: '-60%', width: '220%', height: '220%' },
                        h('feGaussianBlur', { stdDeviation: '2.2' })
                      ),
                      h('mask', { id: 'gt-node-mask', maskUnits: 'userSpaceOnUse', x: 0, y: 0, width: canvasW, height: canvasH },
                        h('rect', { x: 0, y: 0, width: canvasW, height: canvasH, fill: '#fff' }),
                        view.holes
                      )
                    ),
                    h('g', { mask: 'url(#gt-node-mask)' }, view.items)
                  ),
                  rowEls,
                  rows.length === 0
                    ? h('div', { className: 'gt-empty' },
                        h('b', null, '还没有事件'),
                        h('span', null, '开始一次对话后，这里会出现分叉的事件树')
                      )
                    : null
                )
              ),
              showCapsule
                ? h('button', { className: 'gt-capsule', type: 'button', onClick: resumeFollow }, '↓ 最新事件')
                : null
            ),
            h('footer', { className: 'gt-legend' },
              h('span', null, '◯ 提交 · ● 推送 · ◉ 审查 · ✓ 测试 · ✕ 失败 · ◇ 派发 · ◎ 合流'),
              h('span', null, '▢ 产物 · ◌ 等待 · ⤳ 引用 · ↻ 重试 · ! 错误 · ○ 起点'),
              lanes.length <= 1
                ? (catalogList.length > 0
                  // 已经有子代理、但它们在更早的、还没加载的历史里
                  ? h('span', { className: 'gt-legend-hint' }, '· 更早的子代理不在这页历史里')
                  : h('span', { className: 'gt-legend-hint' }, '· 开子代理后会从这里分叉出彩色光线'))
                : null,
              // 长会话只加载了尾部一页时，早先的子代理不在窗口里：给一个明确的「往前翻」入口
              lanes.length <= 1 && catalogList.length > 0
                ? h('button', { className: 'gt-btn', type: 'button', 'data-gt': 'older', onClick: loadOlder }, '加载更早的子代理')
                : null),
            // 光线层（整屏固定、不吃鼠标）：所有飞行动效都画在这里
            h('svg', { className: 'gt-beam-layer', ref: beamSvgRef, 'aria-hidden': 'true' },
              h('defs', null,
                h('filter', { id: 'gt-beam-glow', x: '-200%', y: '-200%', width: '500%', height: '500%' },
                  h('feGaussianBlur', { stdDeviation: '2.6', result: 'blur' }),
                  h('feMerge', null,
                    h('feMergeNode', { in: 'blur' }),
                    h('feMergeNode', { in: 'SourceGraphic' })))),
              h('g', null)),
            tipEl
          );
        }

        /* 对外组件 = ErrorBoundary 包住的面板；把 client ctx 顺带传进去，面板要靠它读子会话 projection */
        function GitTreePanel(props) {
          return h(GitTreeBoundary, null, h(GitTreeInner, props));
        }

        /** 注册用的组件：把 ctx 塞进 props（slot 只传框架 props）。 */
        function makePanel(ctx) {
          return function GitTreePanelWithHost(props) {
            return h(GitTreePanel, Object.assign({}, props, { __ctx: ctx }));
          };
        }

        function GitTreeTitle() {
          return h('span', { className: 'gt-tab-title' }, 'GitTree');
        }

        /* 降级抽屉：sidebarRightTabs 不可用时用 shell.overlay 兜底 */
        function makeFallbackDrawer(ctx) {
          return function FallbackDrawer() {
            let sessionId;
            try {
              if (ctx && ctx.sessions && typeof ctx.sessions.list === 'function') {
                const list = ctx.sessions.list();
                const arr = Array.isArray(list) ? list : (list && Array.isArray(list.items) ? list.items : []);
                const last = arr.length ? arr[arr.length - 1] : null;
                if (last) sessionId = last.sessionId || last.id;
              }
            } catch (err) {
              sessionId = undefined;
            }
            return h('div', {
              className: 'gt-drawer',
              style: {
                position: 'fixed', right: 0, top: 44, bottom: 0, width: 320, zIndex: 90,
                pointerEvents: 'auto',
                background: 'var(--dsw-alias-bg-layer-1,#16181d)',
                borderLeft: '1px solid var(--dsw-alias-border-l1,rgba(255,255,255,.08))',
              },
            }, h(GitTreePanel, { sessionId: sessionId }));
          };
        }

        /* ===== 每个会话首次自动打开一次 ===== */
        function readFlag(key) {
          try {
            if (typeof window === 'undefined' || !window.localStorage) return null;
            return window.localStorage.getItem(key);
          } catch (err) {
            return null;
          }
        }

        function writeFlag(key) {
          try {
            if (typeof window === 'undefined' || !window.localStorage) return;
            window.localStorage.setItem(key, '1');
          } catch (err) {
            /* 隐私模式写不进去也无所谓 */
          }
        }

        /* 每个会话首次自动打开一次。
         * 为什么不用单一来源：`ctx.sidebarRight.mounted` 在某些时机还没产出值，
         * 而 `openTab` 在没有“屏上会话的 store”时会抛。这里三条来源 + 轮询兜底，
         * 任一条拿到 session 就先试开，开成功才写 localStorage 标记。 */
        function installAutoOpen(ctx) {
          const sb = ctx && ctx.sidebarRight;
          const timers = [];
          let stopped = false;
          const handled = Object.create(null); // sid → 本页内已试过（成功或本来就有标记）
          const retries = Object.create(null); // sid → openTab 未就绪的失败次数
          let lastSid = null;

          const later = function (fn, ms) {
            const t = setTimeout(function () {
              if (stopped) return;
              try { fn(); } catch (err) { warn(ctx, 'auto open 定时器异常', err); }
            }, ms);
            timers.push(t);
            return t;
          };

          const isExpanded = function () {
            try {
              return typeof sb.isExpanded === 'function' ? sb.isExpanded() !== false : true;
            } catch (err) {
              return true;
            }
          };

          const openTab = function () {
            if (!sb || typeof sb.openTab !== 'function') throw new Error('sidebarRight.openTab 不存在');
            sb.openTab(TAB_KIND, { revealIfOpened: true });
          };

          // 屏上会话 id：mounted observable → mounted 值/函数 → 会话列表。
          const readSid = function () {
            try {
              const m = sb && sb.mounted;
              if (m && typeof m.getSnapshot === 'function') {
                const v = m.getSnapshot();
                if (v) return v;
              }
              if (typeof m === 'function') {
                const v = m();
                if (v) return v;
              }
              if (m && typeof m === 'object' && typeof m.sessionId === 'string') return m.sessionId;
            } catch (err) { /* 继续往下试 */ }
            try {
              const list = ctx.sessions && ctx.sessions.list;
              const snap = list && typeof list.getSnapshot === 'function' ? list.getSnapshot() : null;
              if (!snap) return null;
              return snap.current || snap.selected || snap.currentSessionId
                || (snap.byId && snap.selectedId ? snap.byId[snap.selectedId] : null) || null;
            } catch (err) {
              return null;
            }
          };

          const attempt = function (sid) {
            if (!sid) return;
            if (handled[sid]) return;
            if (readFlag('dsh.gittree.autoOpened.v1.' + sid)) { handled[sid] = true; return; }
            try {
              openTab();
            } catch (err) {
              // 没有屏上 store 时会抛：同会话短退避重试几次，别把这次机会丢掉。
              retries[sid] = (retries[sid] || 0) + 1;
              if (retries[sid] <= 4) {
                later(function () { attempt(sid); }, 500);
              } else {
                handled[sid] = true;
                warn(ctx, 'openTab 多次未就绪，放弃该会话', err);
              }
              lastSid = sid;
              return;
            }
            // openTab 作用于“当前屏上会话”；切换的瞬间可能已经不是 sid 了，所以重读一次再记账。
            const cur = readSid() || sid;
            handled[sid] = true;
            handled[cur] = true;
            writeFlag('dsh.gittree.autoOpened.v1.' + cur);
            try { console.log('[git-tree] auto opened for', String(cur)); } catch (e) { /* ignore */ }
            if (!isExpanded()) later(function () { try { openTab(); } catch (err) { /* ignore */ } }, 700);
          };

          // 轮询 20 × 600ms = 12s，够等连接世代与会话 store 就绪。
          // 注意：**不要**用全局“已开过”开关 —— 右侧栏布局是按会话存的，
          // 每个会话首次进来都要有自己的那个 tab，否则切会话后就是空面板。
          let tick = 0;
          const loop = function () {
            if (stopped) return;
            tick += 1;
            const sid = readSid();
            if (sid) attempt(sid);
            if (tick < 20) later(loop, 600);
          };
          later(loop, 500);

          // 同时挂 mounted 订阅：之后每次切会话都会触发一次（会话切换不限于启动那 12 秒）。
          let unsub = null;
          try {
            const m = sb && sb.mounted;
            if (m && typeof m.subscribe === 'function') unsub = m.subscribe(function (sid) { attempt(sid); });
          } catch (err) {
            warn(ctx, 'mounted.subscribe 失败', err);
          }
          try { console.log('[git-tree] autoopen installed'); } catch (e) { /* ignore */ }

          return function dispose() {
            stopped = true;
            timers.forEach(function (t) {
              try { clearTimeout(t); } catch (err) { /* ignore */ }
            });
            timers.length = 0;
            if (unsub && typeof unsub === 'function') {
              try { unsub(); } catch (err) { /* ignore */ }
            }
            unsub = null;
          };
        }

        function runEffect(ctx, factory, label) {
          if (ctx && typeof ctx.effect === 'function') {
            try {
              ctx.effect(factory, label);
              return;
            } catch (err) {
              warn(ctx, label + ' 注册抛错', err);
            }
          }
          try {
            factory();
          } catch (err) {
            warn(ctx, label + ' 直接执行抛错', err);
          }
        }

        function registerOverlayFallback(ctx) {
          try {
            if (!ctx || !ctx.slots || typeof ctx.slots.inject !== 'function') return noop;
            const dispose = ctx.slots.inject('shell.overlay', function () {
              return ctx.slots.register({
                name: 'shell.overlay',
                id: 'dsh-git-tree-fallback',
                order: 900,
              }, makeFallbackDrawer(ctx));
            });
            return typeof dispose === 'function' ? dispose : noop;
          } catch (err) {
            warn(ctx, 'shell.overlay 降级也失败', err);
            return noop;
          }
        }

        return {
          inject: ['slots', 'sidebarRight', 'sidebarRightTabs', 'sessions', 'uiConversation'],
          apply(ctx) {
            if (!ctx) return;
            try { console.log('[git-tree] apply'); } catch (e) { /* 日志不许抛 */ }

            // ① 右侧栏 tab 类型；失败就退到 shell.overlay 抽屉
            runEffect(ctx, function () {
              let dispose = noop;
              try {
                dispose = ctx.sidebarRightTabs.register({
                  id: PKG,
                  kind: TAB_KIND,
                  title: function () { return 'GitTree'; },
                  guide: [{
                    id: TAB_KIND,
                    order: 520,
                    title: function () { return 'GitTree 事件树'; },
                    description: function () { return '子代理分叉 / 审查 / 提交 / 推送的会话事件图'; },
                  }],
                });
                try { console.log('[git-tree] tab type registered'); } catch (e) { /* 日志不许抛 */ }
              } catch (err) {
                warn(ctx, 'sidebarRightTabs.register 失败，改用 shell.overlay 降级', err);
                dispose = registerOverlayFallback(ctx);
              }
              return typeof dispose === 'function' ? dispose : noop;
            }, 'git-tree: tab type');

            // ② tab 正文
            runEffect(ctx, function () {
              try {
                return ctx.slots.inject('sidebar.right.pane.tab', function () {
                  return ctx.slots.register({ name: 'sidebar.right.pane.tab', key: PKG }, makePanel(ctx));
                });
              } catch (err) {
                warn(ctx, 'tab 正文注册失败', err);
                return noop;
              }
            }, 'git-tree: tab body');

            // ③ tab 标题
            runEffect(ctx, function () {
              try {
                return ctx.slots.inject('sidebar.right.pane.tab.title', function () {
                  return ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: PKG }, GitTreeTitle);
                });
              } catch (err) {
                warn(ctx, 'tab 标题注册失败', err);
                return noop;
              }
            }, 'git-tree: tab title');

            // ④ 每个会话首次自动打开一次（不装用户根本看不到面板）
            runEffect(ctx, function () { return installAutoOpen(ctx); }, 'git-tree: auto open');
          },
        };
      },
    });
  }

  /* ===== 纯函数挂到调试口（自测脚本要用） ===== */
  try {
    window.__DSH_GITTREE_DEBUG__ = {
      buildRelayTree: buildRelayTree,
      classify: classify,
      GLYPHS: GLYPHS,
      ROW_H: ROW_H,
      LANE_W: LANE_W,
      LANE_X0: LANE_X0,
      LANE_COLORS: LANE_COLORS,
      MAX_ROWS: MAX_ROWS,
      laneX: laneX,
      rowY: rowY,
      getDemoData: getDemoData,
      createBeamLayer: createBeamLayer,
      FALLBACK_APPS: FALLBACK_APPS,
      readCalls: readCalls,
      saveCalls: saveCalls,
    };
  } catch (err) {
    /* window 不存在时安静跳过 */
  }

  loadModule();
})();

