/* dsh-git-tree · 纯逻辑自测（node 直跑）
 *
 * 用 node:vm 把 client.js 当经典脚本执行，伪造 window 与 window.__ModuleLoader__，
 * 从 window.__DSH_GITTREE_DEBUG__ 取纯函数断言 7 条用例。
 *
 * 跑法：node dsh-git-tree\test\logic.mjs   → 必须 exit 0 且输出 PASS 7/7
 */
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const src = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8');

const registry = {};
const storage = new Map();
const win = {
  __ModuleLoader__: { load(reg) { registry[reg.id] = reg; } },
  matchMedia: () => ({ matches: false }),
  innerWidth: 400,
  innerHeight: 800,
  localStorage: {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => { storage.set(k, String(v)); },
  },
};

const sandbox = {
  window: win,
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
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(src, sandbox, { filename: 'dsh-git-tree/client.js' });

const DEBUG = win.__DSH_GITTREE_DEBUG__;
if (!DEBUG) {
  console.error('client.js 没有挂 window.__DSH_GITTREE_DEBUG__');
  process.exit(1);
}

/* 造一个 tool-result 节点（callTime 默认比 time 早 100ms） */
function toolResult(seq, time, name, args, extra = {}) {
  const node = {
    kind: 'tool-result',
    seq,
    time,
    callId: 'c-' + seq,
    name,
    args: args || null,
    call: { name, argsRaw: args ? JSON.stringify(args) : null },
    callTime: typeof extra.callTime === 'number' ? extra.callTime : time - 100,
    content: '',
    isError: false,
    error: null,
    subCalls: [],
  };
  return Object.assign(node, extra);
}

let passed = 0;
const failures = [];

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log('ok ' + passed + ' - ' + name);
  } catch (err) {
    failures.push(name + ': ' + (err && err.message ? err.message : String(err)));
    console.error('not ok - ' + name + ': ' + (err && err.stack ? err.stack : err));
  }
}

/* 1. 线性会话：glyph 分类表对齐（单个 read 不算 review） */
test('线性会话分类', () => {
  const nodes = [
    toolResult(1, 1000, 'read', { path: 'a.js' }),
    toolResult(2, 2000, 'edit', { path: 'client.js' }),
    toolResult(3, 3000, 'pwsh', { command: 'git push origin main' }),
  ];
  const tree = DEBUG.buildRelayTree(nodes, [], []);
  const glyphs = tree.rows.map((r) => r.glyph).join(',');
  assert.equal(glyphs, 'tool,commit,push', 'glyph 序列应为 tool,commit,push，实际 ' + glyphs);
  assert.equal(tree.lanes.length, 1, '无子代理时只应有一条主泳道');
});

/* 2. 子代理分叉：fork / start / merge 三行 + 子泳道颜色 */
test('子代理分叉', () => {
  const nodes = [toolResult(1, 5000, 'subagent', { prompt: 'x' }, { callTime: 1000 })];
  const tree = DEBUG.buildRelayTree(nodes, [], []);
  assert.equal(tree.lanes.length, 2, '应有主泳道 + 1 条子泳道');
  assert.equal(tree.lanes[1].color, '#8B5CF6', '第 1 条子泳道应为紫色');
  const lane0 = tree.rows.filter((r) => r.lane === 0).map((r) => r.glyph);
  const lane1 = tree.rows.filter((r) => r.lane === 1).map((r) => r.glyph);
  assert.ok(lane0.indexOf('fork') >= 0, 'lane 0 应有 fork 行，实际 ' + lane0.join(','));
  assert.ok(lane0.indexOf('merge') >= 0, 'lane 0 应有 merge 行，实际 ' + lane0.join(','));
  assert.ok(lane1.indexOf('start') >= 0, '子泳道应有 start 行，实际 ' + lane1.join(','));
  assert.ok(tree.lanes[1].endRowId, '子泳道 endRowId 应非空');
});

/* 3. 在飞子代理：active 且 endRowId 为 null，线一直连到底 */
test('在飞子代理', () => {
  const running = [{
    callId: 'live-1',
    name: 'subagent',
    turn: 1,
    step: 1,
    time: 1000,
    phase: 'start',
    argsRaw: '{"prompt":"长任务"}',
    subCalls: [],
    parentCallId: null,
  }];
  const tree = DEBUG.buildRelayTree([], running, []);
  assert.equal(tree.lanes.length, 2, '应有主泳道 + 1 条在飞子泳道');
  assert.equal(tree.lanes[1].active, true, '在飞子泳道 active 应为 true');
  assert.equal(tree.lanes[1].endRowId, null, '在飞子泳道 endRowId 应为 null');
});

/* 4. catalog 对齐：子泳道 label 取 catalog 的 name */
test('catalog 对齐', () => {
  const nodes = [toolResult(1, 5000, 'subagent', { prompt: 'x' }, { callTime: 1000 })];
  const catalog = [{ id: 's1', name: 'reviewer', createdAt: 0, mode: 'default' }];
  const tree = DEBUG.buildRelayTree(nodes, [], catalog);
  assert.equal(tree.lanes.length, 2, '应有 2 条泳道');
  assert.ok(
    String(tree.lanes[1].label).indexOf('reviewer') >= 0,
    '子泳道 label 应含 reviewer，实际 ' + tree.lanes[1].label,
  );
});

/* 5. 错误：isError 的普通工具 → error glyph */
test('错误分类', () => {
  const nodes = [toolResult(1, 1000, 'pwsh', { command: 'node build.mjs' }, { isError: true })];
  const tree = DEBUG.buildRelayTree(nodes, [], []);
  assert.equal(tree.rows.length, 1, '应有 1 行');
  assert.equal(tree.rows[0].glyph, 'error', 'isError 应为 error，实际 ' + tree.rows[0].glyph);
});

/* 6. 截断：超过 MAX_ROWS 只留尾部；但一次派发（fork→任务→结果→merge）不许被切开 */
test('截断', () => {
  const cap = DEBUG.MAX_ROWS;
  const nodes = [];
  for (let i = 0; i < cap + 100; i += 1) {
    nodes.push(toolResult(i + 1, 1000 + i, 'pwsh', { command: 'node step-' + i + '.js' }));
  }
  const tree = DEBUG.buildRelayTree(nodes, [], []);
  assert.equal(tree.rows.length, cap, 'rows.length 应为 ' + cap + '，实际 ' + tree.rows.length);
  assert.equal(tree.truncated, 100, 'truncated 应为 100，实际 ' + tree.truncated);

  // 把一次派发放在「刚好会被切掉」的位置：整组必须一起保留
  nodes[cap + 95] = {
    kind: 'tool-result', seq: cap + 96, time: 1000 + cap + 95, callId: 'grp', name: 'team_dispatch',
    args: { name: 'rev', prompt: '审一遍截断逻辑' },
    call: { name: 'team_dispatch', argsRaw: '{"name":"rev","prompt":"审一遍截断逻辑"}' },
    callTime: 1000 + cap + 94, isError: false,
    content: [{ type: 'text', text: '看完了，没问题' }], subCalls: [],
  };
  const withGroup = DEBUG.buildRelayTree(nodes, [], [{ id: 's1', childSessionId: 's1', name: 'rev' }]);
  const grpRows = withGroup.rows.filter((row) => row.callId === 'grp');
  assert.ok(grpRows.length >= 5, '派发组的 5 条行应全部保留，实际 ' + grpRows.length);
  const lanes = withGroup.rows.filter((row) => row.lane > 0);
  assert.ok(lanes.some((row) => row.name === 'subagent-task'), '子泳道上应有「任务」行');
  assert.ok(lanes.some((row) => row.name === 'subagent-output'), '子泳道上应有「结果」行');
});

/* 7. 注册存在：模块 id 与 factory */
test('注册存在', () => {
  const reg = registry['@local/dsh-git-tree'];
  assert.ok(reg, 'ModuleLoader 未收到 @local/dsh-git-tree');
  assert.equal(typeof reg.factory, 'function', 'factory 应为函数');
});

if (failures.length) {
  console.error('FAIL ' + passed + '/' + 7);
  failures.forEach((f) => console.error(' - ' + f));
  process.exitCode = 1;
} else {
  console.log('PASS 7/7');
}

/* ================= 额外冒烟（不计入上面 7 条用例） =================
 * 用假 React 跑一遍：factory(require) → apply(ctx) 注册 → 渲染面板（含演示数据、
 * 真实 hooks 数据、半截 argsRaw、降级抽屉）。只证明「不会抛」，不校验像素。
 */
function fakeRuntimeSmoke() {
  const registry2 = {};
  const tabs = [];
  const slots = { injected: [], registered: [] };
  const opened = [];
  const store = new Map();

  const win2 = {
    __ModuleLoader__: { load(reg) { registry2[reg.id] = reg; } },
    innerWidth: 1280,
    innerHeight: 800,
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => { store.set(k, String(v)); },
    },
  };
  const sandbox2 = {
    window: win2, navigator: { language: 'zh-CN' }, console, setTimeout, clearTimeout, Date, JSON,
    Math, Array, Object, String, Number, Boolean, Error, RegExp, Map, Set, Promise,
    parseInt, parseFloat, isFinite, isNaN,
  };
  sandbox2.globalThis = sandbox2;
  vm.createContext(sandbox2);
  vm.runInContext(src, sandbox2, { filename: 'dsh-git-tree/client.js' });

  // 假 React：hook 顺序按每个组件独立计；setState 只在事件里调，这里给空实现
  let hookState = [];
  let hookIndex = 0;
  // 副作用先只记下来默认不跑（真实 DOM 依赖会失败）；要验 lastDiag 的地方显式 flush
  const effects = [];
  const React = {
    createElement(type, props, ...children) {
      const p = Object.assign({}, props);
      if (children.length === 1) p.children = children[0];
      else if (children.length > 1) p.children = children;
      return { type, props: p };
    },
    Component: class Component {
      constructor(props) { this.props = props; this.state = {}; }
      setState(updater) {
        this.state = Object.assign({}, this.state, typeof updater === 'function' ? updater(this.state) : updater);
      }
    },
    useState(init) {
      const i = hookIndex++;
      if (hookState[i] === undefined) hookState[i] = typeof init === 'function' ? init() : init;
      return [hookState[i], () => {}];
    },
    useRef(init) {
      const i = hookIndex++;
      if (!hookState[i]) hookState[i] = { current: init };
      return hookState[i];
    },
    useMemo(fn) { return fn(); },
    useEffect(fn) { if (typeof fn === 'function') effects.push(fn); },
    useCallback(fn) { return fn; },
  };

  // 渲染树采集：a11y / 搜索 smoke 要断言「某个按钮/输入框/文本真的出现在输出里」，
  // 但不引真的 DOM —— 只把每个元素的 type/props 与所有文本子节点记下来。
  const captured = { nodes: [], text: [] };

  /** 跑掉攒下的副作用（每个都 try/catch：没有真实 DOM 时部分副作用本来就跑不动） */
  const flushEffects = function () {
    const list = effects.splice(0, effects.length);
    list.forEach(function (fn) {
      try { fn(); } catch (err) { /* 无 DOM 环境里跑不动就算了，不影响断言 */ }
    });
  };

  function renderEl(el) {
    if (el == null) return el;
    if (typeof el === 'string' || typeof el === 'number') {
      captured.text.push(String(el));
      return el;
    }
    if (typeof el !== 'object') return el;
    if (Array.isArray(el)) { el.forEach(renderEl); return el; }
    const type = el.type;
    const props = el.props || {};
    captured.nodes.push({ type: type, props: props });
    if (typeof type === 'function') {
      const savedState = hookState;
      const savedIndex = hookIndex;
      hookState = [];
      hookIndex = 0;
      let out;
      try {
        const isClass = type.prototype && typeof type.prototype.render === 'function';
        out = isClass ? new type(props).render() : type(props);
      } finally {
        hookState = savedState;
        hookIndex = savedIndex;
      }
      renderEl(out);
      return el;
    }
    if (props.children != null) renderEl(props.children);
    return el;
  }

  const mod = registry2['@local/dsh-git-tree'];
  if (!mod || typeof mod.factory !== 'function') throw new Error('模块未注册');
  const plugin = mod.factory((name) => {
    if (name !== 'react') throw new Error('client.js 只能 require react，却取了 ' + name);
    return React;
  });
  if (!plugin || typeof plugin.apply !== 'function') throw new Error('factory 未返回 apply');
  if (!Array.isArray(plugin.inject)) throw new Error('inject 应为数组');
  if (plugin.inject.join(',') !== 'slots,sidebarRight,sidebarRightTabs,sessions,uiConversation') {
    throw new Error('inject 内容不对: ' + plugin.inject.join(','));
  }

  const ctx = {
    effect(factory) { return factory(); },
    slots: {
      inject(name, factory) { slots.injected.push(name); return factory(); },
      register(spec, component) { slots.registered.push({ spec, component }); return () => {}; },
    },
    sidebarRightTabs: { register(spec) { tabs.push(spec); return () => {}; } },
    sidebarRight: {
      mounted: { getSnapshot: () => 'sess-1', subscribe: () => () => {} },
      openTab(kind, opts) { opened.push([kind, opts]); },
      isExpanded: () => true,
    },
    logger: { warn() {} },
  };
  plugin.apply(ctx);
  if (tabs.length !== 1) throw new Error('tab 类型注册次数应为 1，实际 ' + tabs.length);
  if (tabs[0].kind !== 'gittree') throw new Error('tab kind 应为 gittree，实际 ' + tabs[0].kind);
  const pane = slots.registered.find((r) => r.spec.name === 'sidebar.right.pane.tab');
  const titleReg = slots.registered.find((r) => r.spec.name === 'sidebar.right.pane.tab.title');
  if (!pane) throw new Error('未注册 tab 正文');
  if (!titleReg) throw new Error('未注册 tab 标题');
  renderEl(React.createElement(titleReg.component, {}));

  // (a) 真实 hooks 数据
  const nodes = [
    { kind: 'user', seq: 1, time: 1000, content: 'hi' },
    { kind: 'assistant', seq: 2, time: 2000, turn: 1, step: 1, blocks: [{ kind: 'text', text: 'ok' }] },
    { kind: 'tool-result', seq: 3, time: 3000, callId: 'c3', name: 'pwsh', args: { command: 'git push origin main' }, call: { name: 'pwsh', argsRaw: '{"command":"git push origin main"}' }, callTime: 2900, isError: false, content: '', subCalls: [] },
    { kind: 'tool-result', seq: 4, time: 4000, callId: 'c4', name: 'subagent', args: { prompt: 'x' }, call: { name: 'subagent', argsRaw: '{"prompt":"x"}' }, callTime: 3500, isError: false, content: '', subCalls: [] },
  ];
  const useChat = (selector) => selector({ legacy: { nodes, runningCalls: [] } });
  const useProjection = () => [{ id: 's1', name: 'reviewer', mode: 'default' }];
  const useTabInfo = () => ({ sidebar: { expanded: true, fullscreen: false }, panel: { id: 'p1', isFloating: false }, tab: {} });
  renderEl(React.createElement(pane.component, { sessionId: 'sess-1', useChat, useProjection, useTabInfo }));

  // (b) 没有 hooks（降级抽屉形态）→ 演示数据
  renderEl(React.createElement(pane.component, {}));

  // (c) 半截 argsRaw + 在飞子代理 + useProjection 缺失，也不能抛
  const brokenChat = (selector) => selector({
    legacy: {
      nodes: [{ kind: 'tool-result', seq: 1, time: 1, name: 'read', call: { name: 'read', argsRaw: '{"path":' }, callTime: 0, isError: true }],
      runningCalls: [{ callId: 'x', name: 'subagent', time: 2, phase: 'start' }],
    },
  });
  renderEl(React.createElement(pane.component, { useChat: brokenChat }));

  // (d) sidebarRightTabs 抛错 → 必须退到 shell.overlay 抽屉且不往外抛
  const fbSlots = { injected: [], registered: [] };
  let warned = 0;
  const ctxBad = {
    effect(factory) { return factory(); },
    slots: {
      inject(name, factory) { fbSlots.injected.push(name); return factory(); },
      register(spec, component) { fbSlots.registered.push({ spec, component }); return () => {}; },
    },
    sidebarRightTabs: { register() { throw new Error('boom'); } },
    logger: { warn() { warned += 1; } },
  };
  plugin.apply(ctxBad);
  if (fbSlots.injected.indexOf('shell.overlay') < 0) throw new Error('降级未注入 shell.overlay');
  const drawer = fbSlots.registered.find((r) => r.spec.id === 'dsh-git-tree-fallback');
  if (!drawer) throw new Error('降级未注册抽屉');
  renderEl(React.createElement(drawer.component, {}));
  if (!warned) throw new Error('降级时没有走 logger.warn');

  // (e) 重会话降档：2600 个节点 → 行数上限降到 600、不画流动光线、底部给出说明条
  const heavyNodes = [];
  for (let i = 0; i < 2600; i += 1) {
    heavyNodes.push({
      kind: 'tool-result', seq: i + 1, time: 1000 + i, callId: 'h' + i, name: 'edit',
      args: { path: 'f' + i + '.js' }, call: { name: 'edit', argsRaw: '{"path":"f' + i + '.js"}' },
      callTime: 900 + i, isError: false, content: '', subCalls: [],
    });
  }
  const savedNodes = captured.nodes;
  const savedText = captured.text;
  captured.nodes = [];
  captured.text = [];
  renderEl(React.createElement(pane.component, {
    sessionId: 'sess-heavy',
    useChat: (selector) => selector({ legacy: { nodes: heavyNodes, runningCalls: [] } }),
    useProjection: () => [],
    useTabInfo: () => ({ sidebar: { expanded: true }, panel: {}, tab: {} }),
  }));
  const heavyCapture = { nodes: captured.nodes, text: captured.text };
  captured.nodes = savedNodes;
  captured.text = savedText;

  // (f) 被压缩过的会话：窗口里有 compaction 行 → 底部必须解释「压缩前的历史不在了」
  const compactNodes = [
    { kind: 'user', seq: 1, time: 1000, content: 'hi' },
    { kind: 'compaction', seq: 2, time: 2000, reason: '上下文超过阈值' },
    { kind: 'compaction', seq: 3, time: 3000, reason: '再次压缩' },
    { kind: 'tool-result', seq: 4, time: 4000, callId: 'c4', name: 'edit', args: { path: 'a.js' },
      call: { name: 'edit', argsRaw: '{"path":"a.js"}' }, callTime: 3900, isError: false, content: '', subCalls: [] },
  ];
  captured.nodes = [];
  captured.text = [];
  renderEl(React.createElement(pane.component, {
    sessionId: 'sess-compact',
    useChat: (selector) => selector({ legacy: { nodes: compactNodes, runningCalls: [] } }),
    useProjection: () => [],
    useTabInfo: () => ({ sidebar: { expanded: true }, panel: {}, tab: {} }),
  }));
  const compactCapture = { nodes: captured.nodes, text: captured.text };

  // (g) 历史被 DSH 修剪过：窗口里 seq 从 900 起（>1）→ 说明条 + 「加载更早的事件」按钮都要出现
  const trimmedNodes = [
    { kind: 'user', seq: 900, time: 1000, content: '继续' },
    { kind: 'tool-result', seq: 901, time: 2000, callId: 'c901', name: 'edit', args: { path: 'a.js' },
      call: { name: 'edit', argsRaw: '{"path":"a.js"}' }, callTime: 1900, isError: false, content: '', subCalls: [] },
    { kind: 'tool-result', seq: 902, time: 3000, callId: 'c902', name: 'pwsh', args: { command: 'npm test' },
      call: { name: 'pwsh', argsRaw: '{"command":"npm test"}' }, callTime: 2900, isError: false, content: '', subCalls: [] },
  ];
  effects.length = 0; // 丢掉前面几次渲染攒下的副作用，只跑这一次的
  captured.nodes = [];
  captured.text = [];
  renderEl(React.createElement(pane.component, {
    sessionId: 'sess-trimmed',
    useChat: (selector) => selector({ legacy: { nodes: trimmedNodes, runningCalls: [] } }),
    useProjection: () => [],
    useTabInfo: () => ({ sidebar: { expanded: true }, panel: {}, tab: {} }),
  }));
  const trimmedCapture = { nodes: captured.nodes, text: captured.text };
  // 真跑一次副作用，让组件里的 lastDiag effect 写进 window.__DSH_GITTREE_DEBUG__
  flushEffects();
  const trimmedDiag = win2.__DSH_GITTREE_DEBUG__ ? win2.__DSH_GITTREE_DEBUG__.lastDiag || null : null;

  // (h) 普通会话：seq 从 1 起 → 说明条与按钮都不该出现
  const plainNodes = [
    { kind: 'user', seq: 1, time: 1000, content: 'hi' },
    { kind: 'tool-result', seq: 2, time: 2000, callId: 'c2', name: 'edit', args: { path: 'a.js' },
      call: { name: 'edit', argsRaw: '{"path":"a.js"}' }, callTime: 1900, isError: false, content: '', subCalls: [] },
  ];
  captured.nodes = [];
  captured.text = [];
  renderEl(React.createElement(pane.component, {
    sessionId: 'sess-plain',
    useChat: (selector) => selector({ legacy: { nodes: plainNodes, runningCalls: [] } }),
    useProjection: () => [],
    useTabInfo: () => ({ sidebar: { expanded: true }, panel: {}, tab: {} }),
  }));
  const plainCapture = { nodes: captured.nodes, text: captured.text };

  // (i) 实测会话（真实 DSH 上量到的）：窗口从第 9 条开始、中间被压缩剪掉 658 条
  //     → firstSeq=9>1 仍显示「加载更早的事件」（是否死按钮只能点一次才知道），
  //       说明条必须同时说清「缺了 658 条」与「补不回来」。
  const bothSeqNodes = [
    { kind: 'user', seq: 9, time: 1000, content: '继续' },
    { kind: 'tool-result', seq: 10, time: 2000, callId: 'c10', name: 'edit', args: { path: 'a.js' },
      call: { name: 'edit', argsRaw: '{"path":"a.js"}' }, callTime: 1900, isError: false, content: '', subCalls: [] },
    // 9,10,669 → 缺口 658（把实测的 missing 原样复现）
    { kind: 'tool-result', seq: 669, time: 3000, callId: 'c669', name: 'pwsh', args: { command: 'npm test' },
      call: { name: 'pwsh', argsRaw: '{"command":"npm test"}' }, callTime: 2900, isError: false, content: '', subCalls: [] },
  ];
  captured.nodes = [];
  captured.text = [];
  renderEl(React.createElement(pane.component, {
    sessionId: 'sess-both',
    useChat: (selector) => selector({ legacy: { nodes: bothSeqNodes, runningCalls: [] } }),
    useProjection: () => [],
    useTabInfo: () => ({ sidebar: { expanded: true }, panel: {}, tab: {} }),
  }));
  const bothCapture = { nodes: captured.nodes, text: captured.text };

  // (j) 含 2 个错误行的会话：底部错误导航条必须出现，计数器从 1/2 起（未选中时）
  const errNodes = [
    { kind: 'user', seq: 1, time: 1000, content: 'hi' },
    { kind: 'tool-result', seq: 2, time: 2000, callId: 'e2', name: 'pwsh', args: { command: 'npm test' },
      call: { name: 'pwsh', argsRaw: '{"command":"npm test"}' }, callTime: 1900, isError: true, content: '', subCalls: [] },
    { kind: 'tool-result', seq: 3, time: 3000, callId: 'e3', name: 'edit', args: { path: 'a.js' },
      call: { name: 'edit', argsRaw: '{"path":"a.js"}' }, callTime: 2900, isError: false, content: '', subCalls: [] },
    { kind: 'tool-result', seq: 4, time: 4000, callId: 'e4', name: 'pwsh', args: { command: 'node build.mjs' },
      call: { name: 'pwsh', argsRaw: '{"command":"node build.mjs"}' }, callTime: 3900, isError: true, content: '', subCalls: [] },
  ];
  captured.nodes = [];
  captured.text = [];
  renderEl(React.createElement(pane.component, {
    sessionId: 'sess-errors',
    useChat: (selector) => selector({ legacy: { nodes: errNodes, runningCalls: [] } }),
    useProjection: () => [],
    useTabInfo: () => ({ sidebar: { expanded: true }, panel: {}, tab: {} }),
  }));
  const errorCapture = { nodes: captured.nodes, text: captured.text };

  /* (k) 会话总览视图：本地记住了「上次停在会话视图」，缓存里还有 2 个会话
   *     → 面板直接以会话列表打开，且**不**渲染事件树（省 DOM）。
   *     为什么用 localStorage 作入口：假 React 的 setState 是空实现，点按钮改不了
   *     初始 state；而「记住上次视图 + 列表缓存」是这块面板真实存在的初始态路径。 */
  store.set('dsh-git-tree:view.v1', 'sessions');
  store.set('dsh-git-tree:sessions.v1', JSON.stringify({
    at: 1,
    sessions: [
      { id: 'sess-burn-a', project: 'p1', title: '很烧的老会话', mtime: 1000, bytes: 9000, records: 15762, compactions: 31, toolCalls: 900, burn: 100 },
      { id: 'sess-burn-b', project: 'p1', title: null, mtime: 2000, bytes: 8000, records: null, compactions: null, toolCalls: null, burn: 0 },
    ],
  }));
  captured.nodes = [];
  captured.text = [];
  renderEl(React.createElement(pane.component, {
    sessionId: 'sess-plain',
    useChat: (selector) => selector({ legacy: { nodes: plainNodes, runningCalls: [] } }),
    useProjection: () => [],
    useTabInfo: () => ({ sidebar: { expanded: true }, panel: {}, tab: {} }),
  }));
  const sessionsCapture = { nodes: captured.nodes, text: captured.text };

  /* (k2) 有三个会话但其中一行的 records/compactions/toolCalls 全没算出来
   *      → Host 给 burn=null。这行**不许**画成 0 分，要显示「未统计」，
   *      并且排序时必须排在末尾（100 分在前）。 */
  store.set('dsh-git-tree:sessions.v1', JSON.stringify({
    at: 1,
    sessions: [
      { id: 'sess-burn-null', project: 'p1', title: '没算出来的会话', mtime: 3000, bytes: 7000, records: null, compactions: null, toolCalls: null, burn: null },
      { id: 'sess-burn-a', project: 'p1', title: '很烧的老会话', mtime: 1000, bytes: 9000, records: 15762, compactions: 31, toolCalls: 900, burn: 100 },
    ],
  }));
  captured.nodes = [];
  captured.text = [];
  renderEl(React.createElement(pane.component, {
    sessionId: 'sess-plain',
    useChat: (selector) => selector({ legacy: { nodes: plainNodes, runningCalls: [] } }),
    useProjection: () => [],
    useTabInfo: () => ({ sidebar: { expanded: true }, panel: {}, tab: {} }),
  }));
  const sessionsNullCapture = { nodes: captured.nodes, text: captured.text };

  /* (l) 「只显示最近 6 个子代理」：8 个被派发的子代理（+ 主会话 = 9 条泳道）
   *     → 只画主会话 + 最近 6 条子代理泳道，并出现 data-gt="recent-note" 说明条。
   *     开关状态走 localStorage（假 React 的 setState 是空实现，点按钮改不了初始 state）。 */
  store.set('dsh-git-tree:view.v1', 'tree');
  store.set('dsh-git-tree:prefs', JSON.stringify({ lang: 'zh', recentOnly: true }));
  const manySubNodes = [];
  for (let i = 1; i <= 8; i += 1) {
    manySubNodes.push({
      kind: 'tool-result', seq: i, time: 1000 + i * 100, callId: 'rs' + i, name: 'subagent',
      args: { prompt: '任务' + i }, call: { name: 'subagent', argsRaw: '{"prompt":"任务' + i + '"}' },
      callTime: 900 + i * 100, isError: false, content: '', subCalls: [],
    });
  }
  effects.length = 0; // 只跑这一次渲染攒下的副作用（lastDiag）
  captured.nodes = [];
  captured.text = [];
  renderEl(React.createElement(pane.component, {
    sessionId: 'sess-recent',
    useChat: (selector) => selector({ legacy: { nodes: manySubNodes, runningCalls: [] } }),
    useProjection: () => [],
    useTabInfo: () => ({ sidebar: { expanded: true }, panel: {}, tab: {} }),
  }));
  const recentCapture = { nodes: captured.nodes, text: captured.text };
  flushEffects();
  const recentDiag = win2.__DSH_GITTREE_DEBUG__ ? win2.__DSH_GITTREE_DEBUG__.lastDiag || null : null;

  /* (m) 压缩的真实代价 + turn-end 收尾：
   *     compaction 带 tokens/rangeStart/rangeEnd（新 Host 契约）→ 行标题要报出「切掉 6.1 万 tokens」；
   *     turn-end completed 不许落行，interrupted 要落一行错误行（错误导航能数到 1/1）；
   *     底部图例追加「压缩共切掉 …」。老 Host 不带这些字段时行为必须与改动前完全一致（见 (f)）。 */
  store.set('dsh-git-tree:view.v1', 'tree');
  store.set('dsh-git-tree:prefs', JSON.stringify({ lang: 'zh' }));
  const compactCostNodes = [
    { kind: 'user', seq: 1, time: 1000, content: 'hi' },
    { kind: 'compaction', seq: 2, time: 2000, tokens: 61359, rangeStart: 9, rangeEnd: 284, turn: 4 },
    { kind: 'tool-result', seq: 3, time: 3000, callId: 'cc3', name: 'edit', args: { path: 'a.js' },
      call: { name: 'edit', argsRaw: '{"path":"a.js"}' }, callTime: 2900, isError: false, content: '', subCalls: [] },
    { kind: 'turn-end', seq: 4, time: 4000, turn: 4, reason: 'completed' },
    { kind: 'turn-end', seq: 5, time: 5000, turn: 5, reason: 'interrupted' },
  ];
  effects.length = 0;
  captured.nodes = [];
  captured.text = [];
  renderEl(React.createElement(pane.component, {
    sessionId: 'sess-compact-cost',
    useChat: (selector) => selector({ legacy: { nodes: compactCostNodes, runningCalls: [] } }),
    useProjection: () => [],
    useTabInfo: () => ({ sidebar: { expanded: true }, panel: {}, tab: {} }),
  }));
  const compactCostCapture = { nodes: captured.nodes, text: captured.text };
  flushEffects();
  const compactCostDiag = win2.__DSH_GITTREE_DEBUG__ ? win2.__DSH_GITTREE_DEBUG__.lastDiag || null : null;
  // 同一份数据去掉 turn-end 后的行数：completed 不落行、interrupted 落 1 行 → 实渲染应比它多 1
  const compactCostRowsWithoutTurnEnd = win2.__DSH_GITTREE_DEBUG__.buildRelayTree(
    compactCostNodes.filter((n) => n.kind !== 'turn-end'), [], [], null, [], 'zh',
  ).rows.length;

  /* (n) 压缩节奏（够样本）：10 次等间隔压缩、每次都带 tokens
   *     → 底部必须出现 data-gt="compact-rhythm" 且文案含「稳定」，火花线每条一个 rect。 */
  const rhythmEvenNodes = [{ kind: 'user', seq: 1, time: 1000, content: 'hi' }];
  for (let i = 0; i < 10; i += 1) {
    rhythmEvenNodes.push({
      kind: 'compaction', seq: 11 + i * 10, time: 2000 + i * 100,
      tokens: 3000 + i * 100, reason: '压缩',
    });
  }
  effects.length = 0;
  captured.nodes = [];
  captured.text = [];
  renderEl(React.createElement(pane.component, {
    sessionId: 'sess-rhythm-even',
    useChat: (selector) => selector({ legacy: { nodes: rhythmEvenNodes, runningCalls: [] } }),
    useProjection: () => [],
    useTabInfo: () => ({ sidebar: { expanded: true }, panel: {}, tab: {} }),
  }));
  const rhythmCapture = { nodes: captured.nodes, text: captured.text };
  flushEffects();
  const rhythmDiag = win2.__DSH_GITTREE_DEBUG__ ? win2.__DSH_GITTREE_DEBUG__.lastDiag || null : null;

  /* (o) 样本不足：只有 3 次压缩 → 底部不许出现节奏（不显示「未知」占位）。 */
  const rhythmFewNodes = [{ kind: 'user', seq: 1, time: 1000, content: 'hi' }];
  for (let i = 0; i < 3; i += 1) {
    rhythmFewNodes.push({
      kind: 'compaction', seq: 11 + i * 10, time: 2000 + i * 100, tokens: 3000, reason: '压缩',
    });
  }
  captured.nodes = [];
  captured.text = [];
  renderEl(React.createElement(pane.component, {
    sessionId: 'sess-rhythm-few',
    useChat: (selector) => selector({ legacy: { nodes: rhythmFewNodes, runningCalls: [] } }),
    useProjection: () => [],
    useTabInfo: () => ({ sidebar: { expanded: true }, panel: {}, tab: {} }),
  }));
  const rhythmFewCapture = { nodes: captured.nodes, text: captured.text };

  /* (p) 压缩有效性（够样本 + 收益上升）：10 次压缩、后 5 次切掉的是前 5 次的 1.5 倍
   *     → 底部必须出现 data-gt="compact-effect" 且文案含「有效」。 */
  const effectGoodNodes = [{ kind: 'user', seq: 1, time: 1000, content: 'hi' }];
  for (let i = 0; i < 10; i += 1) {
    effectGoodNodes.push({
      kind: 'compaction', seq: 11 + i * 10, time: 2000 + i * 100,
      tokens: i < 5 ? 1000 : 1500, reason: '压缩',
    });
  }
  effects.length = 0;
  captured.nodes = [];
  captured.text = [];
  renderEl(React.createElement(pane.component, {
    sessionId: 'sess-effect-good',
    useChat: (selector) => selector({ legacy: { nodes: effectGoodNodes, runningCalls: [] } }),
    useProjection: () => [],
    useTabInfo: () => ({ sidebar: { expanded: true }, panel: {}, tab: {} }),
  }));
  const effectGoodCapture = { nodes: captured.nodes, text: captured.text };
  flushEffects();
  const effectGoodDiag = win2.__DSH_GITTREE_DEBUG__ ? win2.__DSH_GITTREE_DEBUG__.lastDiag || null : null;

  /* (q0) 半数的压缩没切出 tokens（= 压缩没产出）→ successRate 必须 < 1，判 failing。
   *     这条是端到端看门狗：早期实现把 compactionMarks 里「没切出 tokens 的补 0」原样传给
   *     compactionEffectiveness，导致 tokens.length === starts.length、successRate 恒为 1，
   *     failing 永远触发不了 —— 面板会静默显示「压缩没失败」。 */
  const effectHalfFailNodes = [{ kind: 'user', seq: 1, time: 1000, content: 'hi' }];
  for (let i = 0; i < 10; i += 1) {
    effectHalfFailNodes.push({
      kind: 'compaction', seq: 11 + i * 10, time: 2000 + i * 100,
      // 前 6 次真的切出 tokens，后 4 次没有（老 Host 或压缩失败）：successRate = 0.6
      tokens: i < 6 ? 1000 : undefined, reason: '压缩',
    });
  }
  captured.nodes = [];
  captured.text = [];
  renderEl(React.createElement(pane.component, {
    sessionId: 'sess-effect-half-fail',
    useChat: (selector) => selector({ legacy: { nodes: effectHalfFailNodes, runningCalls: [] } }),
    useProjection: () => [],
    useTabInfo: () => ({ sidebar: { expanded: true }, panel: {}, tab: {} }),
  }));
  const effectHalfFailCapture = { nodes: captured.nodes, text: captured.text };
  flushEffects();
  const effectHalfFailDiag = win2.__DSH_GITTREE_DEBUG__ ? win2.__DSH_GITTREE_DEBUG__.lastDiag || null : null;

  /* (q) 有效性的样本不足：只有 3 次压缩 → 底部不许出现 compact-effect（与节奏一致）。 */
  const effectFewNodes = [{ kind: 'user', seq: 1, time: 1000, content: 'hi' }];
  for (let i = 0; i < 3; i += 1) {
    effectFewNodes.push({
      kind: 'compaction', seq: 11 + i * 10, time: 2000 + i * 100, tokens: 3000, reason: '压缩',
    });
  }
  captured.nodes = [];
  captured.text = [];
  renderEl(React.createElement(pane.component, {
    sessionId: 'sess-effect-few',
    useChat: (selector) => selector({ legacy: { nodes: effectFewNodes, runningCalls: [] } }),
    useProjection: () => [],
    useTabInfo: () => ({ sidebar: { expanded: true }, panel: {}, tab: {} }),
  }));
  const effectFewCapture = { nodes: captured.nodes, text: captured.text };

  /* (r) 回合耗时（Host turn-end.durationMs 配对成功才有这个键）：
   *     带 durationMs → 回合分隔行要报出「第 3 轮 · 耗时 19 分钟」，底部还要有「最慢一轮」；
   *     不带 durationMs（老 Host）→ 逐字退回旧文案：completed 不落行、interrupted 就是「本轮中断」。 */
  store.set('dsh-git-tree:view.v1', 'tree');
  store.set('dsh-git-tree:prefs', JSON.stringify({ lang: 'zh' }));
  const turnDurNodes = [
    { kind: 'user', seq: 1, time: 1000, content: 'hi' },
    { kind: 'turn-end', seq: 2, time: 2000, turn: 3, reason: 'completed', durationMs: 1140000 },
  ];
  effects.length = 0;
  captured.nodes = [];
  captured.text = [];
  renderEl(React.createElement(pane.component, {
    sessionId: 'sess-turn-dur',
    useChat: (selector) => selector({ legacy: { nodes: turnDurNodes, runningCalls: [] } }),
    useProjection: () => [],
    useTabInfo: () => ({ sidebar: { expanded: true }, panel: {}, tab: {} }),
  }));
  const turnDurCapture = { nodes: captured.nodes, text: captured.text };
  flushEffects();
  const turnDurDiag = win2.__DSH_GITTREE_DEBUG__ ? win2.__DSH_GITTREE_DEBUG__.lastDiag || null : null;

  const turnNoDurNodes = [
    { kind: 'user', seq: 1, time: 1000, content: 'hi' },
    { kind: 'turn-end', seq: 2, time: 2000, turn: 3, reason: 'completed' },
    { kind: 'turn-end', seq: 3, time: 3000, turn: 4, reason: 'interrupted' },
  ];
  effects.length = 0;
  captured.nodes = [];
  captured.text = [];
  renderEl(React.createElement(pane.component, {
    sessionId: 'sess-turn-nodur',
    useChat: (selector) => selector({ legacy: { nodes: turnNoDurNodes, runningCalls: [] } }),
    useProjection: () => [],
    useTabInfo: () => ({ sidebar: { expanded: true }, panel: {}, tab: {} }),
  }));
  const turnNoDurCapture = { nodes: captured.nodes, text: captured.text };
  flushEffects();
  const turnNoDurDiag = win2.__DSH_GITTREE_DEBUG__ ? win2.__DSH_GITTREE_DEBUG__.lastDiag || null : null;

  /* (s) 最慢一轮：两轮带耗时（1 分钟 / 2.8 小时）→ 底部出现可点的那一条；
   *     同数据去掉 durationMs → 整条不渲染（绝不显示「最慢一轮：—」占位）。 */
  const slowestNodes = [
    { kind: 'user', seq: 1, time: 1000, content: 'hi' },
    { kind: 'turn-end', seq: 2, time: 2000, turn: 4, reason: 'completed', durationMs: 60000 },
    { kind: 'turn-end', seq: 3, time: 3000, turn: 5, reason: 'completed', durationMs: 10080000 },
  ];
  effects.length = 0;
  captured.nodes = [];
  captured.text = [];
  renderEl(React.createElement(pane.component, {
    sessionId: 'sess-slowest',
    useChat: (selector) => selector({ legacy: { nodes: slowestNodes, runningCalls: [] } }),
    useProjection: () => [],
    useTabInfo: () => ({ sidebar: { expanded: true }, panel: {}, tab: {} }),
  }));
  const slowestCapture = { nodes: captured.nodes, text: captured.text };
  flushEffects();
  const slowestDiag = win2.__DSH_GITTREE_DEBUG__ ? win2.__DSH_GITTREE_DEBUG__.lastDiag || null : null;

  const noSlowestNodes = [
    { kind: 'user', seq: 1, time: 1000, content: 'hi' },
    { kind: 'turn-end', seq: 2, time: 2000, turn: 4, reason: 'completed' },
    { kind: 'turn-end', seq: 3, time: 3000, turn: 5, reason: 'interrupted' },
  ];
  captured.nodes = [];
  captured.text = [];
  renderEl(React.createElement(pane.component, {
    sessionId: 'sess-no-slowest',
    useChat: (selector) => selector({ legacy: { nodes: noSlowestNodes, runningCalls: [] } }),
    useProjection: () => [],
    useTabInfo: () => ({ sidebar: { expanded: true }, panel: {}, tab: {} }),
  }));
  const noSlowestCapture = { nodes: captured.nodes, text: captured.text };

  /* (k3) 上下文压力：Host 契约新增 pressure / pressureHeavy。
   *      84.1 次/千条（>= 20）= heavy 一档，必须上屏且带警示样式；2.0 次/千条 = 普通色。
   *      为什么会话视图靠 localStorage 进：假 React 的 setState 是空实现，点不了按钮（见 (k)）。 */
  store.set('dsh-git-tree:view.v1', 'sessions');
  store.set('dsh-git-tree:sessions.v1', JSON.stringify({
    at: 1,
    sessions: [
      { id: 'sess-pressure-light', project: 'p1', title: '压力小的长期会话', mtime: 2000, bytes: 8000, records: 18552, compactions: 37, toolCalls: 500, burn: 72, pressure: 2.0, pressureHeavy: false },
      { id: 'sess-pressure-heavy', project: 'p1', title: '压力大的会话', mtime: 1000, bytes: 9000, records: 6679, compactions: 562, toolCalls: 900, burn: 53, pressure: 84.1, pressureHeavy: true },
    ],
  }));
  captured.nodes = [];
  captured.text = [];
  renderEl(React.createElement(pane.component, {
    sessionId: 'sess-pressure',
    useChat: (selector) => selector({ legacy: { nodes: plainNodes, runningCalls: [] } }),
    useProjection: () => [],
    useTabInfo: () => ({ sidebar: { expanded: true }, panel: {}, tab: {} }),
  }));
  const sessionsPressureCapture = { nodes: captured.nodes, text: captured.text };

  /* (k4) 老 Host / 没压缩过：pressure 为 null 或整个字段缺失 → 那一格**不渲染**（不占位、不写 0）。 */
  store.set('dsh-git-tree:sessions.v1', JSON.stringify({
    at: 1,
    sessions: [
      { id: 'sess-pressure-null', project: 'p1', title: '没算出来的会话', mtime: 3000, bytes: 7000, records: null, compactions: null, toolCalls: null, burn: null, pressure: null, pressureHeavy: false },
      { id: 'sess-pressure-legacy', project: 'p1', title: '老 Host 的会话', mtime: 1000, bytes: 9000, records: 1000, compactions: 0, toolCalls: 10, burn: 20 },
    ],
  }));
  captured.nodes = [];
  captured.text = [];
  renderEl(React.createElement(pane.component, {
    sessionId: 'sess-pressure-null',
    useChat: (selector) => selector({ legacy: { nodes: plainNodes, runningCalls: [] } }),
    useProjection: () => [],
    useTabInfo: () => ({ sidebar: { expanded: true }, panel: {}, tab: {} }),
  }));
  const sessionsNoPressureCapture = { nodes: captured.nodes, text: captured.text };

  /* (k4b) 工具分布均匀度（Host 契约：publicSession.toolEvenness，0–1 四位小数）。
   *      0.44 = 少数工具吃掉绝大多数调用、0.83 = 接近均摊 —— 两行都要上屏且各带自己的数；
   *      第三行 toolEvenness=null（工具 0 次 / 不同工具名 < 2）→ **整段不渲染**。
   *      这条是端到端看门狗：把 client.js 里 evenText 的判空改成显示 0，
   *      屏幕就会多出「工具均匀 0」，纯函数断言拦不住，只有渲染能拦住。 */
  store.set('dsh-git-tree:sessions.v1', JSON.stringify({
    at: 1,
    sessions: [
      { id: 'sess-even-skew', project: 'p1', title: '偏科的会话', mtime: 2000, bytes: 8000, records: 1000, compactions: 3, toolCalls: 100, burn: 40, toolEvenness: 0.44 },
      { id: 'sess-even-flat', project: 'p1', title: '均摊的会话', mtime: 1000, bytes: 9000, records: 2000, compactions: 5, toolCalls: 200, burn: 60, toolEvenness: 0.83 },
      { id: 'sess-even-null', project: 'p1', title: '算不出来的会话', mtime: 3000, bytes: 7000, records: null, compactions: null, toolCalls: null, burn: null, toolEvenness: null },
    ],
  }));
  captured.nodes = [];
  captured.text = [];
  renderEl(React.createElement(pane.component, {
    sessionId: 'sess-evenness',
    useChat: (selector) => selector({ legacy: { nodes: plainNodes, runningCalls: [] } }),
    useProjection: () => [],
    useTabInfo: () => ({ sidebar: { expanded: true }, panel: {}, tab: {} }),
  }));
  const sessionsEvennessCapture = { nodes: captured.nodes, text: captured.text };

  /* (k4c) 工具密度趋势（Host 契约：publicSession.callDensityTrend，2 位小数）——**第一个方向量**。
   *      2 = 后半调用密度是前半的两倍（加速 +100%）；0.33 = 只剩三分之一（减速 -67%）；
   *      1 = 前后完全一样（p50 就是 1，必须显示成「前后均匀」而不是「加速 1.00」）；
   *      第四行 null（事件 < 20 / 前半 0 次调用）→ **整段不渲染**。
   *      这是端到端看门狗：把 client.js 里 trendText 的判空改成显示数字，纯函数断言仍然绿，
   *      只有渲染能拦住「null 行凭空长出一格」。 */
  store.set('dsh-git-tree:sessions.v1', JSON.stringify({
    at: 1,
    sessions: [
      { id: 'sess-trend-fast', project: 'p1', title: '越跑越密的会话', mtime: 2000, bytes: 8000, records: 1000, compactions: 3, toolCalls: 100, burn: 40, callDensityTrend: 2 },
      { id: 'sess-trend-slow', project: 'p1', title: '越跑越疏的会话', mtime: 1000, bytes: 9000, records: 2000, compactions: 5, toolCalls: 200, burn: 60, callDensityTrend: 0.33 },
      { id: 'sess-trend-flat', project: 'p1', title: '前后一样的会话', mtime: 1500, bytes: 8500, records: 1200, compactions: 4, toolCalls: 150, burn: 50, callDensityTrend: 1 },
      { id: 'sess-trend-null', project: 'p1', title: '算不出来的会话', mtime: 3000, bytes: 7000, records: null, compactions: null, toolCalls: null, burn: null, callDensityTrend: null },
    ],
  }));
  captured.nodes = [];
  captured.text = [];
  renderEl(React.createElement(pane.component, {
    sessionId: 'sess-trend',
    useChat: (selector) => selector({ legacy: { nodes: plainNodes, runningCalls: [] } }),
    useProjection: () => [],
    useTabInfo: () => ({ sidebar: { expanded: true }, panel: {}, tab: {} }),
  }));
  const sessionsTrendCapture = { nodes: captured.nodes, text: captured.text };

  /* (k4d) 会话体积（Host 契约：publicSession.bytes，扫盘时就有、永不 null）。
   *      32.2MB / 566KB / 900B 三行各长出一格；第四行 bytes=null → **整格不渲染**
   *      （不是 0B：0B 是文件真的空的，null 是没拿到）。
   *      这条是端到端看门狗：把 client.js 里 bytesText 的判空改成 String(bytes) 或画 0B，
   *      纯函数断言仍然是绿的，只有渲染能拦住「null 行凭空长出一格 / 空值被画成 0B」。 */
  store.set('dsh-git-tree:sessions.v1', JSON.stringify({
    at: 1,
    sessions: [
      { id: 'sess-bytes-32mb', project: 'p1', title: '32.2MB 的超大会话', mtime: 3000, bytes: 32.2 * 1024 * 1024, records: 16860, compactions: 30, toolCalls: 900, burn: 100 },
      { id: 'sess-bytes-566kb', project: 'p1', title: '566KB 的会话', mtime: 2000, bytes: 566 * 1024, records: 900, compactions: 3, toolCalls: 120, burn: 80 },
      { id: 'sess-bytes-900b', project: 'p1', title: '900B 的会话', mtime: 1500, bytes: 900, records: 8, compactions: 0, toolCalls: 2, burn: 60 },
      { id: 'sess-bytes-null', project: 'p1', title: 'bytes 为 null 的会话', mtime: 1000, bytes: null, records: null, compactions: null, toolCalls: null, burn: null },
    ],
  }));
  captured.nodes = [];
  captured.text = [];
  renderEl(React.createElement(pane.component, {
    sessionId: 'sess-bytes',
    useChat: (selector) => selector({ legacy: { nodes: plainNodes, runningCalls: [] } }),
    useProjection: () => [],
    useTabInfo: () => ({ sidebar: { expanded: true }, panel: {}, tab: {} }),
  }));
  const sessionsBytesCapture = { nodes: captured.nodes, text: captured.text };

  /* (k4e) 工具调用失败率（Host 契约：publicSession.toolFailRatio，0–1 四位小数）。
   *      排序键切到 toolFailRatio 时，行上那一格必须显示 0.0735 —— **不许被格式化压成 0.1 或 0**：
   *      实测最大值只有 0.0735、前 10 名全在 0.05 上下，分辨率全在第 3–4 位。
   *      0 是真实观测（有 result、一条都没失败）→ 必须显示 0.0000；
   *      null 是「没扫到 result / 没扫完」→ 整格不渲染、行上也不带 data-sortval。
   *      这条是端到端看门狗：纯函数断言只看得到 format，拦不住渲染处换掉 sortValText 的来源
   *      （本仓库「能排序、看不见值」已记过三次，客户端限位必须真的上屏）。 */
  store.set('dsh-git-tree:sort.v1', JSON.stringify({ key: 'toolFailRatio', at: 1 }));
  store.set('dsh-git-tree:sessions.v1', JSON.stringify({
    at: 1,
    sessions: [
      { id: 'sess-fail-max', project: 'p1', title: '失败率最高的会话', mtime: 3000, bytes: 8000, records: 1000, compactions: 3, toolCalls: 100, burn: 40, toolFailRatio: 0.0735 },
      { id: 'sess-fail-zero', project: 'p1', title: '一条都没失败的会话', mtime: 2000, bytes: 7000, records: 900, compactions: 2, toolCalls: 80, burn: 30, toolFailRatio: 0 },
      { id: 'sess-fail-null', project: 'p1', title: '算不出来的会话', mtime: 1000, bytes: 6000, records: null, compactions: null, toolCalls: null, burn: null, toolFailRatio: null },
    ],
  }));
  captured.nodes = [];
  captured.text = [];
  renderEl(React.createElement(pane.component, {
    sessionId: 'sess-toolfail',
    useChat: (selector) => selector({ legacy: { nodes: plainNodes, runningCalls: [] } }),
    useProjection: () => [],
    useTabInfo: () => ({ sidebar: { expanded: true }, panel: {}, tab: {} }),
  }));
  const sessionsToolFailCapture = { nodes: captured.nodes, text: captured.text };
  // 排序偏好别泄漏到后面的用例：删掉后 readSortKey 回到默认 burn
  store.delete('dsh-git-tree:sort.v1');

  /* (k4f) 「这一行到底算没算出来」（Host 契约：行级 statsReady 布尔 + 响应级 statsMissing 整数）。
   *      预算必然不够（前 200 名合计 538MB / 8 秒解压）：超预算的行统计字段一律 null。
   *      屏幕上必须分得清两件事 ——
   *        · sess-stats-real-zero：statsReady=true、records=21（真的扫到了）但 toolCalls=0
   *          → 值格写「0」，这是**真观测值**；
   *        · sess-stats-missing：statsReady=false、字段全 null → 值格写「—」占位，
   *          行上带 data-stats="missing" 与一句 title，**不许画成 0**（那就是把「没算」说成「真的 0」）。
   *      这条是端到端看门狗：把 sessStatCell 里的 statsReady 分支删掉，纯函数的坏形状断言
   *      仍然绿，只有渲染能拦住「未统计被画成 0」。 */
  store.set('dsh-git-tree:sessions.v1', JSON.stringify({
    at: 1,
    sessions: [
      { id: 'sess-stats-real-zero', project: 'p1', title: '真的 0 次调用', mtime: 2000, bytes: 8000, records: 21, compactions: 0, toolCalls: 0, burn: 30, statsReady: true },
      { id: 'sess-stats-missing', project: 'p1', title: '超预算没算的会话', mtime: 1000, bytes: 9000, records: null, compactions: null, toolCalls: null, burn: null, statsReady: false },
    ],
  }));
  captured.nodes = [];
  captured.text = [];
  renderEl(React.createElement(pane.component, {
    sessionId: 'sess-stats-ready',
    useChat: (selector) => selector({ legacy: { nodes: plainNodes, runningCalls: [] } }),
    useProjection: () => [],
    useTabInfo: () => ({ sidebar: { expanded: true }, panel: {}, tab: {} }),
  }));
  const sessionsStatsCapture = { nodes: captured.nodes, text: captured.text };

  /* (k5) 插件已更新但没重启（GET /git-tree/health 的 stale / repoVersion / version）：
   *      磁盘 1.12.1、运行中 1.9.0 → 提示条出现且两个版本号都在；同一份数据 stale=false →
   *      整条不渲染（老 Host 没有这两个字段时行为与升级前一致）。health 走 props 注入：
   *      假 React 的 setState 是空实现，fetch 回来的数据没法触发重渲染（见 (k)）。 */
  store.set('dsh-git-tree:view.v1', 'tree');
  store.delete('dsh-git-tree:staleDismissed:1.12.1');
  effects.length = 0;
  captured.nodes = [];
  captured.text = [];
  renderEl(React.createElement(pane.component, {
    sessionId: 'sess-stale',
    health: { version: '1.9.0', repoVersion: '1.12.1', stale: true },
    useChat: (selector) => selector({ legacy: { nodes: plainNodes, runningCalls: [] } }),
    useProjection: () => [],
    useTabInfo: () => ({ sidebar: { expanded: true }, panel: {}, tab: {} }),
  }));
  const staleCapture = { nodes: captured.nodes, text: captured.text };
  flushEffects();
  const staleDiag = win2.__DSH_GITTREE_DEBUG__ ? win2.__DSH_GITTREE_DEBUG__.lastDiag || null : null;

  effects.length = 0;
  captured.nodes = [];
  captured.text = [];
  renderEl(React.createElement(pane.component, {
    sessionId: 'sess-stale-off',
    health: { version: '1.9.0', repoVersion: '1.12.1', stale: false },
    useChat: (selector) => selector({ legacy: { nodes: plainNodes, runningCalls: [] } }),
    useProjection: () => [],
    useTabInfo: () => ({ sidebar: { expanded: true }, panel: {}, tab: {} }),
  }));
  const noStaleCapture = { nodes: captured.nodes, text: captured.text };
  flushEffects();
  const noStaleDiag = win2.__DSH_GITTREE_DEBUG__ ? win2.__DSH_GITTREE_DEBUG__.lastDiag || null : null;

  /* (k6) 已经点掉过这个版本 → 同一份 stale 数据也不再出现（记忆键带版本号）。 */
  store.set('dsh-git-tree:staleDismissed:1.12.1', '1');
  captured.nodes = [];
  captured.text = [];
  renderEl(React.createElement(pane.component, {
    sessionId: 'sess-stale-dismissed',
    health: { version: '1.9.0', repoVersion: '1.12.1', stale: true },
    useChat: (selector) => selector({ legacy: { nodes: plainNodes, runningCalls: [] } }),
    useProjection: () => [],
    useTabInfo: () => ({ sidebar: { expanded: true }, panel: {}, tab: {} }),
  }));
  const staleDismissedCapture = { nodes: captured.nodes, text: captured.text };
  store.delete('dsh-git-tree:staleDismissed:1.12.1');

  /* (k7) 只改了浏览器那一半（stale=false + clientStale=true）：提示条要说「刷新页面即可」，
   *      **不许出现「重启」** —— 重启 Host 对这种情况毫无用处，正是本次要修的骗人提示。
   *      同时验 lastDiag.staleKind：真实环境里只能靠它确认「为什么叫刷新不叫重启」。 */
  store.delete('dsh-git-tree:staleDismissed:1.31.0');
  captured.nodes = [];
  captured.text = [];
  renderEl(React.createElement(pane.component, {
    sessionId: 'sess-client-stale',
    health: { version: '1.30.0', repoVersion: '1.31.0', stale: false, clientStale: true },
    useChat: (selector) => selector({ legacy: { nodes: plainNodes, runningCalls: [] } }),
    useProjection: () => [],
    useTabInfo: () => ({ sidebar: { expanded: true }, panel: {}, tab: {} }),
  }));
  const clientStaleCapture = { nodes: captured.nodes, text: captured.text };
  flushEffects();
  const clientStaleDiag = win2.__DSH_GITTREE_DEBUG__ ? win2.__DSH_GITTREE_DEBUG__.lastDiag || null : null;

  /* (k8) 两半都没变（版本号不同不代表要动）：stale=false + clientStale=false
   *      → 整条不渲染，用户什么都不用做。 */
  captured.nodes = [];
  captured.text = [];
  renderEl(React.createElement(pane.component, {
    sessionId: 'sess-fresh-both',
    health: { version: '1.30.0', repoVersion: '1.31.0', stale: false, clientStale: false },
    useChat: (selector) => selector({ legacy: { nodes: plainNodes, runningCalls: [] } }),
    useProjection: () => [],
    useTabInfo: () => ({ sidebar: { expanded: true }, panel: {}, tab: {} }),
  }));
  const freshBothCapture = { nodes: captured.nodes, text: captured.text };
  flushEffects();
  const freshBothDiag = win2.__DSH_GITTREE_DEBUG__ ? win2.__DSH_GITTREE_DEBUG__.lastDiag || null : null;

  /* (q) 折叠 + 截断同时发生：700 个只读工具（折成 1 行）+ 1200 条 edit（合计 1201 行 > MAX_ROWS）
   *     → 被切掉的窗口起点那一行其实是 700 条事件，提示文案必须报 700，而不是折叠后的行数 1。
   *     这是唯一覆盖「UI 取 tree.hiddenEvents」的渲染用例：把 client.js 那行改回 num(truncated)，
   *     屏幕数字就从 700 掉回 1（数据层的断言仍然是绿的，所以不能只测纯函数）。 */
  store.set('dsh-git-tree:view.v1', 'tree');
  store.set('dsh-git-tree:prefs', JSON.stringify({ lang: 'zh' }));
  const truncNodes = [];
  for (let i = 0; i < 700; i += 1) truncNodes.push(toolResult(i + 1, 1000 + i, 'read', { path: 'r' + i + '.js' }));
  for (let i = 0; i < 1200; i += 1) truncNodes.push(toolResult(701 + i, 5000 + i, 'edit', { path: 'e' + i + '.js' }));
  captured.nodes = [];
  captured.text = [];
  renderEl(React.createElement(pane.component, {
    sessionId: 'sess-trunc',
    useChat: (selector) => selector({ legacy: { nodes: truncNodes, runningCalls: [] } }),
    useProjection: () => [],
    useTabInfo: () => ({ sidebar: { expanded: true }, panel: {}, tab: {} }),
  }));
  const truncCapture = { nodes: captured.nodes, text: captured.text };
  /* 期望值从同一份节点直接算（面板的 rowCap 与「不传 options」的默认上限一致），
   * 不写死 700/1 —— 默认上限若调大调小，这里跟着走，不会假红。 */
  const truncTree = win2.__DSH_GITTREE_DEBUG__.buildRelayTree(truncNodes, [], [], null, [], 'zh');
  const truncExpect = {
    hiddenEvents: truncTree.hiddenEvents,
    truncated: truncTree.truncated,
    rows: truncTree.rows.length,
  };

  captured.nodes = savedNodes;
  captured.text = savedText;

  return {
    errorCapture: errorCapture,
    opened, warned, captured: captured, heavyCapture: heavyCapture, compactCapture: compactCapture,
    trimmedCapture: trimmedCapture, plainCapture: plainCapture, bothCapture: bothCapture, trimmedDiag: trimmedDiag,
    sessionsCapture: sessionsCapture, sessionsNullCapture: sessionsNullCapture,
    recentCapture: recentCapture, recentDiag: recentDiag,
    compactCostCapture: compactCostCapture, compactCostDiag: compactCostDiag,
    compactCostRowsWithoutTurnEnd: compactCostRowsWithoutTurnEnd,
    rhythmCapture: rhythmCapture, rhythmDiag: rhythmDiag, rhythmFewCapture: rhythmFewCapture,
    effectGoodCapture: effectGoodCapture, effectGoodDiag: effectGoodDiag,
    effectFewCapture: effectFewCapture,
    effectHalfFailCapture: effectHalfFailCapture, effectHalfFailDiag: effectHalfFailDiag,
    turnDurCapture: turnDurCapture, turnDurDiag: turnDurDiag,
    turnNoDurCapture: turnNoDurCapture, turnNoDurDiag: turnNoDurDiag,
    slowestCapture: slowestCapture, slowestDiag: slowestDiag, noSlowestCapture: noSlowestCapture,
    sessionsPressureCapture: sessionsPressureCapture, sessionsNoPressureCapture: sessionsNoPressureCapture,
    sessionsEvennessCapture: sessionsEvennessCapture,
    sessionsTrendCapture: sessionsTrendCapture,
    sessionsBytesCapture: sessionsBytesCapture,
    sessionsToolFailCapture: sessionsToolFailCapture,
    sessionsStatsCapture: sessionsStatsCapture,
    staleCapture: staleCapture, staleDiag: staleDiag,
    noStaleCapture: noStaleCapture, noStaleDiag: noStaleDiag,
    staleDismissedCapture: staleDismissedCapture,
    clientStaleCapture: clientStaleCapture, clientStaleDiag: clientStaleDiag,
    freshBothCapture: freshBothCapture, freshBothDiag: freshBothDiag,
    truncCapture: truncCapture, truncExpect: truncExpect,
  };
}

let smokeResult = null;
try {
  const r = fakeRuntimeSmoke();
  smokeResult = r;
  await new Promise((resolve) => setTimeout(resolve, 600));

  // 演示模式：必须是 3 条泳道且覆盖规格要求的全部 glyph
  const demo = DEBUG.getDemoData();
  const demoTree = DEBUG.buildRelayTree(demo.nodes, demo.runningCalls, demo.catalog);
  const have = new Set(demoTree.rows.map((row) => row.glyph));
  const need = ['review', 'commit', 'push', 'test', 'error', 'retry', 'artifact', 'wait', 'xref', 'handoff', 'start', 'fork', 'merge', 'tool'];
  const missing = need.filter((g) => !have.has(g));
  if (missing.length) throw new Error('演示数据缺 glyph: ' + missing.join(','));
  if (demoTree.lanes.length !== 5) throw new Error('演示数据应是 5 条泳道（主会话 + 4 个子代理），实际 ' + demoTree.lanes.length);

  // 同一助手步并发派发：必须收口成一个扇出节点，两条泳道共用它
  const fanNodes = demoTree.rows.filter((row) => String(row.title || '').indexOf('并行派发') === 0);
  if (fanNodes.length !== 1) throw new Error('演示数据应有 1 个「并行派发」节点，实际 ' + fanNodes.length);
  const fanLanes = demoTree.lanes.filter((lane) => lane.forkRowId === fanNodes[0].id);
  if (fanLanes.length < 2) throw new Error('扇出节点应被 ≥2 条泳道共用，实际 ' + fanLanes.length);
  if (demoTree.rows.length < 18) throw new Error('演示数据行数过少: ' + demoTree.rows.length);

  // 子代理「做了什么」：① 父日志里的派发参数/结果文本必须永远铺到子泳道
  //                    ② 额外的子会话 turnOutline 再补每轮任务/产出
  const noOutline = DEBUG.buildRelayTree(demo.nodes, demo.runningCalls, demo.catalog, null);
  const ownRows = noOutline.rows.filter((row) => row.lane > 0 && row.name === 'subagent-task');
  const ownOut = noOutline.rows.filter((row) => row.lane > 0 && row.name === 'subagent-output');
  if (!ownRows.length || !ownOut.length) {
    throw new Error('父日志里的「任务/结果」未铺到子泳道: task=' + ownRows.length + ' out=' + ownOut.length);
  }
  const outlineTree = DEBUG.buildRelayTree(demo.nodes, demo.runningCalls, demo.catalog, demo.outlines);
  const subRows = outlineTree.rows.filter((row) => row.lane > 0);
  const tasks = subRows.filter((row) => row.name === 'subagent-task').length;
  const outputs = subRows.filter((row) => row.name === 'subagent-output').length;
  if (tasks < 3 || outputs < 2) {
    throw new Error('子代理轨迹未铺到泳道: task=' + tasks + ' output=' + outputs + '（应 ≥3/≥2）');
  }
  if (!outlineTree.rows.some((row) => row.glyph === 'merge' && row.title.includes('·'))) {
    throw new Error('合并行没有带上耗时');
  }

  // 上方工具条的调用事件：必须作为 lane 0 的 app 节点出现在树上，并且失败要标红
  const callTree = DEBUG.buildRelayTree(demo.nodes, demo.runningCalls, demo.catalog, demo.outlines, [
    { id: 'a1', time: 9e12, appId: 'github', label: 'GitHub', color: '#24292f', glyph: 'GH', ok: true },
    { id: 'a2', time: 9e12 + 1, appId: 'solidworks', label: 'SOLIDWORKS', color: '#C8102E', glyph: 'SW', ok: false, detail: '找不到可执行文件' },
  ]);
  const appRows = callTree.rows.filter((row) => row.glyph === 'app');
  if (appRows.length !== 2) throw new Error('工具条调用应有 2 个 app 节点，实际 ' + appRows.length);
  if (!appRows.every((row) => row.lane === 0)) throw new Error('调用节点应落在主泳道');
  if (!appRows.some((row) => row.title === '调用 GitHub' && row.isError === false)) {
    throw new Error('成功调用没有渲染成「调用 GitHub」');
  }
  if (!appRows.some((row) => row.isError === true && row.detail === '找不到可执行文件')) {
    throw new Error('失败调用没有标红/带上原因');
  }
  if (!appRows.every((row) => row.appGlyph)) throw new Error('调用节点缺少品牌缩写');

  // 调用记录：只保留最近 120 条
  const many = [];
  for (let i = 0; i < 200; i += 1) many.push({ id: 'c' + i, time: i, appId: 'x', label: 'X', ok: true });
  DEBUG.saveCalls('test-session', many);
  const back = DEBUG.readCalls('test-session');
  if (back.length !== 120) throw new Error('调用记录应截到 120 条，实际 ' + back.length);
  if (DEBUG.FALLBACK_APPS.length < 4) throw new Error('Host 不可用时的兜底工具条缺失');

  console.log(
    'smoke ok - apply/渲染/降级/自动打开（openTab ' + r.opened.length + ' 次, warn ' + r.warned
    + ' 次）；演示 ' + demoTree.lanes.length + ' 泳道 / ' + demoTree.rows.length
    + ' 行 / 覆盖 ' + have.size + ' 种 glyph',
  );
} catch (err) {
  console.error('smoke FAIL - ' + (err && err.stack ? err.stack : err));
  process.exitCode = 1;
}

/* ================= 追加用例（i18n / 偏好 / 搜索 / 统计 / a11y） =================
 * 与原 7 条分开计数：原契约输出必须仍是「PASS 7/7」，新增用例单独一行 PASS extras。
 */
const X = DEBUG;
const EXTRA_TOTAL = 500; /* 本版 479 → 485：分半信度偏低的五项改成「选中态提示」（不改下拉标签，395 的 25 / 11 尺子因此一格没动）—— 提示齐备且其余键空串 / 四类诊断各写各的、数字不串门 / 中英都不含评价词（stable 藏在 unstable 里，这条表就是网） / 是整句不是换个词 / 真的上屏（默认 burn 一条都没有） / select title 跟着变 / 与 partial、missing、budget 三行共存 + 25 → 26：474 / 475 / 476 / 477 / 478（readLinesMed 落地 + shellFailRate 只进响应 ——
 * 三份表 26 键且新键位置一致、shellFailRate 一份都没有 / 文案映射与 395 尺子 / 真能排（0 与 .5 参与、按数值比、null 末尾）/
 * 不出值格 + 两个字段照发 + 两个纯函数导出 / shellFailRate 只进响应：不在任何排序表里也不出值格）+ 上一版 468 / 469 / 470 / 471 / 472 / 473（流式延迟族只收 streamP90Ms ——
 * 三份表 25 键且新键位置一致 / 位置（紧跟 toolLatencyMedianMs、callGapCv 仍末端 + 461 锚点改指新邻居）/
 * 文案映射与 395 尺子 / 真能排（0 参与、按数值比、null 末尾）/ 文案不判好坏 / 不出值格 + 两个字段照发 + 两个纯函数导出）。
 * 历史：460 / 461 / 462 / 463 / 464 / 465 / 466 / 467（上一版 22 → 24：最后两个候选过双口径后接线 —— 三份表 24 键且两个新键齐备 / 位置（reasoningShare 紧跟 streamElsPerMsg、toolLatencyMedianMs 紧跟 stepMedianMs、callGapCv 仍末端 + 447 锚点未动）/ 文案映射与 395 尺子 / reasoningShare 真能排（0 参与、null 末尾）/ toolLatencyMedianMs 真能排（0 与 .5 参与、按数值比）/ 文案不判好坏 / 新键不出值格 / 两个新字段照发）+ 426 / 427 / 428 / 429 / 430 / 431 / 432（v1.96.0 边界补钉：60 秒/分两侧 + ratio 0.67 / 1.5 + successRate 0.7 + kinds 1 + count 3 + 两位数补零 10 + 空转 tokenRatio 0.7）+ 390 + 272b（4 位渲染）+ 272c（该格无定宽）+ 393 / 394（v1.77.0 排序文案）+ 395（v1.78.0 实测最长）+ 396（v1.79.0 llmRetries 文案不判好坏）+ 397（v1.80.0 jobDurationMs 文案不判好坏）+ 398 / 399（v1.82.0 toolFailRatio 文案不判好坏 + 值格 4 位精度/上屏）+ 400 / 401 / 402（v1.83.0 statsReady 行级占位 vs 真 0 + statsMissing 响应级说明）+ 403 / 404 / 405 / 406 / 407（Host /history 的 incomplete：数据不全提示 + 空树区分 + 老 Host 向后兼容 + 说明条复用 + 接线）+ 408 / 409 / 410 / 411（磁盘历史跨会话污染：复位常量 = 初值 + 换会话复位 + 接线依赖 + 同会话翻页不变）+ 412 / 413 / 414 / 415 / 416（在飞回调跨会话污染：切走后响应整页丢弃 + 失败不污染 B + 同会话逐字不变 + 3s 探测不误判 + 复位收在飞灯/清定时器）+ 417 / 418 / 419 / 420 / 421（CSS 几何实测豁免：两条误报不再报 + 伪造第三条仍报 + 结构守卫失效即报 + 死豁免点名 + --strict 语义不变）+ 422 / 423 / 424 / 425（CHANGELOG 闸门自指豁免：自指提交记为 selfref 不进未匹配 + 豁免不过度（没改的照报、纯删一行也算没写）+ e227957 移出基线且被匹配器命中 + --pre-tag 只报当版区间新增）+ 433 / 434 / 435（v1.97.0 失效哨兵补钉：.gt-sessions-list:focus-visible 与 .gt-row:focus-visible 的「不占空间 + offset 负值」契约各自单独钉住（它们没有 all:unset，319–323 扫不到）+ 工具结果行 kind 闸门真喂无 kind / tool / tool-call 三种 kind 各自整行丢掉、command 走 xref 且丢 argsRaw/isError）+ 436（v1.101.0 第三份手抄表补钉：scripts/audit-sort-keys.mjs 的 SORT_KEYS 与 SESSION_SORT_KEYS 逐字一致（含顺序）—— v1.99.0「audit 停在 17 键」那种漂移以前整套测试全绿）+ 437 / 438 / 439 / 440 / 441 / 442 / 443 / 444 / 445（v1.102.0 三处字段假设缺陷：compaction/end.data.error 才是压缩失败信号（start.data.reason 实测 0/6725）、end 不产节点、command/run + command/done 不映射且 type==='command' 是死分支、未配对 tool/call 不再写 isError:false）+ 446 / 447 / 448 / 449 / 450 / 451（新维度接进排序键（18 → 20）：三份手抄表都是 22 键且逐字同序 / 位置与 callGapCv 末端锚点 / 每个键都有双语文案 / resultCharsPerCall 与 stepMedianMs 真能排（0 参与、null 排末尾）/ 两个新键文案不判好坏）+ 452 / 453 / 454 / 455 / 456 / 457 / 458 / 459（双口径复核后接线（20 → 22）：通过的两个三份表齐备、被驳回的两个一份都没有 / 位置锚点 / 文案与 395 尺子 / argsCharsPerCall 真能排（0 参与、null 末尾）/ streamElsPerMsg 按数值排 / 文案不判好坏 / 新键不出值格 / 被驳回的两个字段照发） */
let extraPassed = 0;
const extraFailures = [];

function testExtra(name, fn) {
  try {
    fn();
    extraPassed += 1;
    console.log('ok extra ' + extraPassed + ' - ' + name);
  } catch (err) {
    extraFailures.push(name + ': ' + (err && err.message ? err.message : String(err)));
    console.error('not ok extra - ' + name + ': ' + (err && err.stack ? err.stack : err));
  }
}

/** 递归收集叶子键路径，用来断言 zh/en 的键集完全相等。 */
function collectKeys(obj, prefix, out) {
  const acc = out || [];
  Object.keys(obj || {}).sort().forEach((k) => {
    const path = prefix ? prefix + '.' + k : k;
    const v = obj[k];
    if (v && typeof v === 'object' && !Array.isArray(v)) collectKeys(v, path, acc);
    else acc.push(path);
  });
  return acc;
}

const DEFAULT_PREFS = { lang: null, dense: false, follow: true, focusLane: null, recentOnly: false };

/* 1. STRINGS zh/en 键集完全相等 */
testExtra('STRINGS 中英键集完全相等', () => {
  const zh = collectKeys(X.STRINGS.zh);
  const en = collectKeys(X.STRINGS.en);
  const missing = zh.filter((k) => en.indexOf(k) < 0);
  const extra = en.filter((k) => zh.indexOf(k) < 0);
  assert.deepEqual(missing, [], 'en 缺少键: ' + missing.join(','));
  assert.deepEqual(extra, [], 'en 多出键: ' + extra.join(','));
  assert.ok(zh.length >= 60, '文案键数应 >= 60，实际 ' + zh.length);
  assert.ok(zh.indexOf('searchPlaceholder') >= 0, '缺少搜索文案键');
  assert.ok(zh.indexOf('statsLine') >= 0, '缺少统计文案键');
});

/* 2. t() 插值：替换 / 缺变量原样保留 / 不抛错 */
testExtra('t() 插值与缺变量容错', () => {
  assert.equal(X.t('zh', 'countEvents', { events: 3, lanes: 2 }), '3 个事件 · 2 条泳道');
  assert.equal(X.t('en', 'countEvents', { events: 3, lanes: 2 }), '3 events · 2 lanes');
  assert.equal(X.t('zh', 'countEvents', { events: 3 }), '3 个事件 · {lanes} 条泳道');
  assert.equal(X.t('zh', 'countEvents'), '{events} 个事件 · {lanes} 条泳道');
  assert.equal(X.t('en', 'no-such-key'), 'no-such-key');
  assert.doesNotThrow(() => X.t('zh', 'countEvents', { events: undefined, lanes: null }));
  assert.equal(X.t('zh', 'countEvents', { events: undefined, lanes: null }), '{events} 个事件 · {lanes} 条泳道');
});

/* 3. resolveLang 六种组合 */
testExtra('resolveLang 判定顺序', () => {
  assert.equal(X.resolveLang('zh-CN', null), 'zh');
  assert.equal(X.resolveLang('en-US', null), 'en');
  assert.equal(X.resolveLang(undefined, null), 'en');
  assert.equal(X.resolveLang('zh-CN', 'en'), 'en');
  assert.equal(X.resolveLang('en', 'auto'), 'en');
  assert.equal(X.resolveLang('zh', 'auto'), 'zh');
});

/* 4. matchEvent：空 query / 大小写 / detail / name / undefined 字段 */
testExtra('matchEvent 过滤语义', () => {
  const row = { title: 'git push origin main', detail: 'Detail-X', name: 'pwsh', callId: 'c-9' };
  assert.equal(X.matchEvent(row, ''), true);
  assert.equal(X.matchEvent(row, '   '), true);
  assert.equal(X.matchEvent(row, 'PUSH'), true);
  assert.equal(X.matchEvent(row, 'detail-x'), true);
  assert.equal(X.matchEvent(row, 'PWSH'), true);
  assert.equal(X.matchEvent(row, 'c-9'), true);
  assert.equal(X.matchEvent(row, 'not-there'), false);
  assert.equal(X.matchEvent(null, 'x'), false);
  assert.doesNotThrow(() => X.matchEvent({ title: undefined, detail: undefined, name: undefined, callId: undefined }, 'x'));
  assert.equal(X.matchEvent({}, 'x'), false);
});

/* 5. computeStats：固定 3 行 + 空数组 + top5 同数按 name 升序 */
testExtra('computeStats 计数与排序', () => {
  const rows = [
    { glyph: 'tool', name: 'read', sortTime: 1000 },
    { glyph: 'error', name: 'pwsh', sortTime: 5000 },
    { glyph: 'tool', name: 'read', sortTime: 9000 },
  ];
  const s = X.computeStats(rows, [{}, {}]);
  assert.equal(s.events, 3);
  assert.equal(s.lanes, 2);
  assert.equal(s.spanMs, 8000);
  assert.equal(s.errors, 1);
  assert.deepEqual(s.topTools, [{ name: 'read', count: 2 }, { name: 'pwsh', count: 1 }]);

  assert.deepEqual(X.computeStats([], []), { events: 0, lanes: 0, spanMs: 0, errors: 0, topTools: [] });
  // 倒序时间不能算出负跨度
  assert.equal(X.computeStats([{ sortTime: 9000 }, { sortTime: 1000 }], []).spanMs, 0);
  // top5 截断 + 同数按 name 升序
  const many = ['b', 'a', 'c', 'd', 'e', 'f'].map((name, i) => ({ glyph: 'tool', name: name, sortTime: i }));
  assert.deepEqual(X.computeStats(many, []).topTools.map((t) => t.name), ['a', 'b', 'c', 'd', 'e']);
});

/* 6. formatSpan 五个边界 */
testExtra('formatSpan 边界', () => {
  assert.equal(X.formatSpan(0), '0s');
  assert.equal(X.formatSpan(999), '0s');
  assert.equal(X.formatSpan(1000), '1s');
  assert.equal(X.formatSpan(65000), '1m 05s');
  assert.equal(X.formatSpan(3725000), '1h 02m');
});

/* 7. readPrefs 四种坏输入都不抛错 */
testExtra('readPrefs 容错', () => {
  assert.deepEqual(X.readPrefs(undefined), DEFAULT_PREFS);
  assert.deepEqual(X.readPrefs(null), DEFAULT_PREFS);
  const broken = { getItem: () => '{' };
  assert.doesNotThrow(() => X.readPrefs(broken));
  assert.deepEqual(X.readPrefs(broken), DEFAULT_PREFS);
  const arr = { getItem: () => '[1,2]' };
  assert.deepEqual(X.readPrefs(arr), DEFAULT_PREFS);
  const normal = { getItem: () => JSON.stringify({ lang: 'en', dense: true, follow: false, focusLane: 2 }) };
  // recentOnly 默认关闭：老存档里没有这个键，读出来必须是 false（不改现有行为）
  assert.deepEqual(X.readPrefs(normal), { lang: 'en', dense: true, follow: false, focusLane: 2, recentOnly: false });
  const recentOn = { getItem: () => JSON.stringify({ recentOnly: true }) };
  assert.equal(X.readPrefs(recentOn).recentOnly, true, 'recentOnly 应能从存档读回');
  const recentBad = { getItem: () => JSON.stringify({ recentOnly: 'yes' }) };
  assert.equal(X.readPrefs(recentBad).recentOnly, false, '非 true 的 recentOnly 应归一化成 false');
  const throwing = { getItem() { throw new Error('denied'); } };
  assert.doesNotThrow(() => X.readPrefs(throwing));
  assert.deepEqual(X.readPrefs(throwing), DEFAULT_PREFS);
});

/* 8. writePrefs → readPrefs 原样读回 */
testExtra('writePrefs 往返', () => {
  const map = new Map();
  const storage = {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
  };
  const prefs = { lang: 'en', dense: true, follow: false, focusLane: 3, recentOnly: true };
  X.writePrefs(storage, prefs);
  assert.deepEqual(X.readPrefs(storage), prefs);
  assert.doesNotThrow(() => X.writePrefs(null, prefs));
  assert.doesNotThrow(() => X.writePrefs(undefined, prefs));
});

/* 9. 渲染 smoke：语言按钮 / role=searchbox / footer 统计 / tree 语义 */
testExtra('渲染 smoke 的 a11y 与统计', () => {
  assert.ok(smokeResult, 'smoke 未产出渲染结果');
  const nodes = smokeResult.captured.nodes;
  const text = smokeResult.captured.text.join(' ');
  assert.ok(nodes.some((n) => n.props && n.props['data-gt'] === 'lang'), '头部缺少 data-gt="lang" 语言按钮');
  assert.ok(nodes.some((n) => n.type === 'input' && n.props.role === 'searchbox'), '缺少 role="searchbox" 的搜索框');
  assert.ok(nodes.some((n) => n.props && n.props['data-gt'] === 'stats'), 'footer 缺少统计节点');
  assert.ok(text.indexOf('个事件') >= 0, 'footer 未出现统计文案片段');
  assert.ok(nodes.some((n) => n.props && n.props.role === 'tree'), '缺少 role="tree" 容器');
  assert.ok(nodes.some((n) => n.props && n.props.role === 'treeitem'), '缺少 role="treeitem" 的行');
  assert.ok(nodes.some((n) => n.props && n.props['data-gt'] === 'search'), '缺少搜索输入框 data-gt="search"');

  // 重会话降档（需求 2.2 / 1.3）：行数砍到 HEAVY_MAX_ROWS、无流动光线、有 history-hint 说明条
  const heavy = smokeResult.heavyCapture;
  assert.ok(heavy, 'smoke 未渲染重会话');
  const hintEl = heavy.nodes.find((n) => n.props && n.props['data-gt'] === 'history-hint');
  assert.ok(hintEl, '重会话缺少 data-gt="history-hint" 说明条');
  assert.equal(hintEl.props.role, 'status', '说明条应有 role="status"');
  assert.equal(hintEl.props['data-level'], 'info', '说明条 data-level 应为 info');
  assert.ok(heavy.text.join(' ').indexOf('降档') >= 0, '重会话说明条文案缺失');
  const heavyRows = heavy.nodes.filter((n) => n.props && n.props.role === 'treeitem').length;
  assert.equal(heavyRows, X.HEAVY_MAX_ROWS, '重会话行数应降到 ' + X.HEAVY_MAX_ROWS + '，实际 ' + heavyRows);
  assert.ok(!heavy.nodes.some((n) => n.props && n.props.className === 'gt-beam'), '重会话不应画流动光线');

  // 压缩过的会话（需求 1.2 / 1.3）：说明条必须给出「压缩 N 次 + 历史不在了」
  const compact = smokeResult.compactCapture;
  assert.ok(compact, 'smoke 未渲染压缩过的会话');
  const cHint = compact.nodes.find((n) => n.props && n.props['data-gt'] === 'history-hint');
  assert.ok(cHint, '压缩会话缺少 data-gt="history-hint" 说明条');
  assert.equal(cHint.props.role, 'status', '压缩说明条应有 role="status"');
  const cText = compact.text.join(' ');
  assert.ok(cText.indexOf('压缩') >= 0, '压缩说明条文案缺失，实际: ' + cText.slice(0, 160));
  assert.ok(cText.indexOf('2') >= 0, '压缩说明条没带上次数 2，实际: ' + cText.slice(0, 160));
});

/* 10. 搜索组合：matchEvent 过滤 + computeStats 精确对上 */
testExtra('搜索过滤与统计组合', () => {
  const demo = X.getDemoData();
  const tree = X.buildRelayTree(demo.nodes, demo.runningCalls, demo.catalog, demo.outlines);
  const rows = tree.rows;
  const hit = rows.filter((r) => X.matchEvent(r, 'client.js'));
  assert.ok(hit.length > 0, 'client.js 应有命中');
  assert.ok(hit.length < rows.length, 'client.js 不应命中全部行');
  const st = X.computeStats(hit, tree.lanes);
  assert.equal(st.events, hit.length, '统计事件数应等于命中行数');
  assert.ok(st.events < X.computeStats(rows, tree.lanes).events, '过滤后事件数应更少');
  assert.equal(rows.filter((r) => X.matchEvent(r, 'zzz-not-exist')).length, 0, '无关键词应 0 命中');
});

/* 11. buildRelayTree en 模式：fork 行标题前缀 */
testExtra('buildRelayTree en 模式 fork 前缀', () => {
  const nodes = [toolResult(1, 5000, 'subagent', { prompt: 'x' }, { callTime: 1000 })];
  const findFork = (tree) => tree.rows.find((row) => row.glyph === 'fork' || row.glyph === 'handoff');
  const zhFork = findFork(X.buildRelayTree(nodes, [], [], null, [], 'zh'));
  const enFork = findFork(X.buildRelayTree(nodes, [], [], null, [], 'en'));
  assert.ok(zhFork, 'zh 缺少 fork 行');
  assert.ok(enFork, 'en 缺少 fork 行');
  assert.ok(zhFork.title.indexOf('子代理') === 0, 'zh fork 应以「子代理」开头，实际 ' + zhFork.title);
  assert.ok(enFork.title.indexOf('Subagent') === 0, 'en fork 应以 Subagent 开头，实际 ' + enFork.title);
});

/* 12. en 模式：start detail / merge / task / result 标题 */
testExtra('buildRelayTree en 模式行文案', () => {
  const nodes = [{
    kind: 'tool-result', seq: 1, time: 5000, callId: 'c1', name: 'subagent',
    args: { prompt: 'do it' }, call: { name: 'subagent', argsRaw: '{"prompt":"do it"}' },
    callTime: 1000, content: [{ type: 'text', text: 'done' }], isError: false,
  }];
  const tree = X.buildRelayTree(nodes, [], [], null, [], 'en');
  const byName = (name) => tree.rows.find((row) => row.name === name);
  const start = tree.rows.find((row) => row.glyph === 'start');
  const merge = tree.rows.find((row) => row.glyph === 'merge');
  assert.ok(start, 'en 缺少 start 行');
  assert.equal(start.detail, 'spawn subagent');
  assert.ok(merge && merge.title.indexOf('Merge ') === 0, 'merge 标题应含 Merge，实际 ' + (merge && merge.title));
  assert.ok(byName('subagent-task') && byName('subagent-task').title.indexOf('Task ') === 0,
    'task 标题应含 Task，实际 ' + (byName('subagent-task') || {}).title);
  assert.ok(byName('subagent-output') && byName('subagent-output').title.indexOf('Result ') === 0,
    'result 标题应含 Result，实际 ' + (byName('subagent-output') || {}).title);
});

/* 13. 主泳道 label 跟语言 */
testExtra('lanes[0].label 跟语言', () => {
  const nodes = [toolResult(1, 5000, 'subagent', { prompt: 'x' }, { callTime: 1000 })];
  assert.equal(X.buildRelayTree(nodes, [], [], null, [], 'zh').lanes[0].label, '主会话');
  assert.equal(X.buildRelayTree(nodes, [], [], null, [], 'en').lanes[0].label, 'Main session');
});

/* 14. 缺省 lang 与 'zh' 完全一致（回归保护）+ 未知语言按 zh */
testExtra('缺省 lang 与 zh 一致', () => {
  const demo = X.getDemoData();
  const plain = X.buildRelayTree(demo.nodes, demo.runningCalls, demo.catalog, demo.outlines, []);
  const zh = X.buildRelayTree(demo.nodes, demo.runningCalls, demo.catalog, demo.outlines, [], 'zh');
  assert.deepEqual(plain.rows.map((row) => row.title), zh.rows.map((row) => row.title));
  assert.deepEqual(plain.rows.map((row) => row.detail), zh.rows.map((row) => row.detail));
  assert.deepEqual(plain.lanes.map((lane) => lane.label), zh.lanes.map((lane) => lane.label));
  const other = X.buildRelayTree(demo.nodes, demo.runningCalls, demo.catalog, demo.outlines, [], 'fr');
  assert.deepEqual(other.rows.map((row) => row.title), zh.rows.map((row) => row.title));
});

/* 15. buildMarkdownExport 标题行跟语言 */
testExtra('导出 Markdown 标题行双语', () => {
  assert.ok(X.buildMarkdownExport([], [], 'zh').startsWith('# GitTree 会话事件树'), 'zh 标题不对');
  assert.ok(X.buildMarkdownExport([], [], 'en').startsWith('# GitTree session event tree'), 'en 标题不对');
});

/* 16. 泳道分组：顺序跟 lanes 一致，空泳道不出小节 */
testExtra('导出 Markdown 泳道分组与顺序', () => {
  const rows = [
    { id: 'a', index: 0, lane: 0, glyph: 'tool', title: 'read a.js', detail: '', sortTime: 1000 },
    { id: 'b', index: 1, lane: 1, glyph: 'tool', title: 'read b.js', detail: '', sortTime: 2000 },
    { id: 'c', index: 2, lane: 1, glyph: 'tool', title: 'read c.js', detail: '', sortTime: 3000 },
  ];
  const lanes = [
    { index: 0, label: '主会话', color: '#3B82F6' },
    { index: 1, label: 'reviewer', color: '#8B5CF6' },
    { index: 2, label: '空泳道', color: '#10B981' },
  ];
  const md = X.buildMarkdownExport(rows, lanes, 'zh');
  const heads = md.split('\n').filter((l) => l.indexOf('## ') === 0);
  assert.equal(heads.length, 2, '应只有 2 个泳道小节，实际 ' + heads.length);
  assert.ok(heads[0].indexOf('主会话') >= 0 && heads[0].indexOf('1 个事件') >= 0, '第 1 节应是主会话: ' + heads[0]);
  assert.ok(heads[1].indexOf('reviewer') >= 0 && heads[1].indexOf('2 个事件') >= 0, '第 2 节应是 reviewer: ' + heads[1]);
  assert.ok(md.indexOf('空泳道') < 0, '空泳道不应输出小节');
  const en = X.buildMarkdownExport(rows, lanes, 'en');
  assert.ok(en.indexOf('## reviewer (2 events)') >= 0, 'en 小节标题不对: ' + en);
  assert.ok(en.indexOf('## 主会话 (1 event)') >= 0, 'en 单行泳道应用单数');
});

/* 17. 行格式：- `HH:MM:SS` **title** — detail；detail 为空没有尾巴 */
testExtra('导出 Markdown 行格式', () => {
  const stamp = new Date(2026, 0, 2, 3, 4, 5).getTime();
  const rows = [
    { id: 'a', index: 0, lane: 0, glyph: 'tool', title: 'git push', detail: 'git push origin main', sortTime: stamp },
    { id: 'b', index: 1, lane: 0, glyph: 'test', title: 'push done', detail: '', sortTime: stamp },
  ];
  const md = X.buildMarkdownExport(rows, [{ index: 0, label: '主会话' }], 'zh');
  assert.ok(md.indexOf('- `03:04:05` **git push** — git push origin main') >= 0, '行格式不对:\n' + md);
  assert.ok(md.indexOf('- `03:04:05` **push done**') >= 0, '无 detail 的行格式不对:\n' + md);
  const tail = md.split('\n').filter((l) => l.indexOf('push done') >= 0)[0];
  assert.equal(tail.indexOf(' — '), -1, 'detail 为空时不应有 " — " 尾巴');
});

/* 18. detail 里的换行与反引号被清理（不破坏 Markdown） */
testExtra('导出 Markdown detail 单行化', () => {
  const rows = [{
    id: 'a', index: 0, lane: 0, glyph: 'error', title: '修复 build',
    detail: '第一行\n第二行 `code`', sortTime: 1000,
  }];
  const md = X.buildMarkdownExport(rows, [{ index: 0, label: '主会话' }], 'zh');
  const hit = md.split('\n').filter((l) => l.indexOf('修复 build') >= 0);
  assert.equal(hit.length, 1, '该行应只出现一次（不应被换行拆开）');
  const line = hit[0];
  assert.equal((line.match(/\*\*/g) || []).length, 2, '每行只应有一对 **粗体**: ' + line);
  assert.ok(line.indexOf('`code`') < 0, 'detail 里的反引号应被替换: ' + line);
  assert.ok(line.indexOf('’code’') >= 0, '反引号应换成撇号: ' + line);
  assert.ok(line.indexOf('第一行 第二行') >= 0, '换行应压成空格: ' + line);
});

/* 19. 空输入：中英文空态文案 */
testExtra('导出 Markdown 空输入', () => {
  assert.equal(X.buildMarkdownExport([], []), '# GitTree 会话事件树\n\n（没有事件）\n');
  assert.ok(X.buildMarkdownExport([], [], 'en').indexOf('no events') >= 0, 'en 空态应含 no events');
  assert.ok(
    X.buildMarkdownExport([{ id: 'a', index: 0, lane: 0, title: 'x', detail: '', sortTime: 1 }], []).indexOf('没有事件') >= 0,
    '只有 rows 没有 lanes 也应走空态',
  );
});

/* 20. buildSvgExport：xmlns / 结尾 / XML 转义 / 空树 */
testExtra('导出 SVG 结构合法且转义', () => {
  const rows = [{
    id: 'a', index: 0, lane: 0, glyph: 'tool',
    title: 'a < b & c "d" \'e\'', detail: 'x', sortTime: 1000,
  }];
  const svg = X.buildSvgExport({ rows, lanes: [{ index: 0, label: '主会话', color: '#3B82F6' }], canvasW: 420, canvasH: 60 }, 'zh');
  assert.equal(svg.indexOf('<svg'), 0, 'SVG 应以 <svg 开头');
  assert.ok(svg.indexOf('xmlns="http://www.w3.org/2000/svg"') >= 0, '缺少 xmlns（独立打开会是空白）');
  assert.ok(svg.trim().endsWith('</svg>'), 'SVG 应以 </svg> 结尾');
  assert.ok(svg.indexOf('a &lt; b &amp; c &quot;d&quot; &#39;e&#39;') >= 0, '标题未按 XML 转义: ' + svg);
  assert.ok(svg.indexOf('a < b') < 0, '不应出现未转义的 <');
  assert.ok(!/&(?!(amp|lt|gt|quot|#39);)/.test(svg), '不应出现裸 &');
  const empty = X.buildSvgExport({ rows: [], lanes: [], canvasW: 300, canvasH: 120 }, 'zh');
  assert.equal(empty.indexOf('<svg'), 0, '空树也应是合法 SVG');
  assert.ok(empty.trim().endsWith('</svg>'), '空树 SVG 应以 </svg> 结尾');
});

/* 21. 超过 400 行：截断 + 明确省略提示 */
testExtra('导出 SVG 超 400 行给省略提示', () => {
  const rows = [];
  for (let i = 0; i < X.MAX_SVG_ROWS + 5; i += 1) {
    rows.push({ id: 'r' + i, index: i, lane: 0, glyph: 'tool', title: 'step ' + i, detail: '', sortTime: 1000 + i });
  }
  const svg = X.buildSvgExport({ rows, lanes: [{ index: 0, label: '主会话' }], canvasW: 420, canvasH: 20000 }, 'zh');
  assert.ok(svg.indexOf('已省略') >= 0, '缺少省略提示');
  assert.ok(svg.indexOf('已省略 5 行') >= 0, '省略条数不对: ' + (svg.match(/已省略[^<]*/) || [''])[0]);
  assert.ok(svg.indexOf('step 399') >= 0, '第 400 行应在导出里');
  assert.equal(svg.indexOf('step 400'), -1, '第 401 行不应导出');
  const en = X.buildSvgExport({ rows, lanes: [{ index: 0, label: 'main' }], canvasW: 420, canvasH: 20000 }, 'en');
  assert.ok(en.indexOf('rows omitted') >= 0, 'en 省略提示缺失');
});

/* 22. 导出文案键齐备 + 顶栏导出按钮（a11y） */
testExtra('导出文案键与顶栏按钮', () => {
  const keys = ['btnExport', 'exportCopy', 'exportMd', 'exportSvg', 'exportCopied', 'exportFailed', 'exportDownloadFailed',
    'mdTitle', 'mdEvents', 'mdLanes', 'mdSpan', 'mdErrors', 'mdEmpty', 'mdLaneHead', 'mdLaneHeadOne', 'svgOmitted'];
  keys.forEach((k) => {
    assert.equal(typeof X.STRINGS.zh[k], 'string', 'zh 缺少导出文案键 ' + k);
    assert.equal(typeof X.STRINGS.en[k], 'string', 'en 缺少导出文案键 ' + k);
  });
  assert.equal(X.t('zh', 'btnExport'), '导出');
  assert.equal(X.t('en', 'btnExport'), 'Export');
  assert.equal(X.t('zh', 'exportCopied'), '已复制');
  assert.equal(X.t('en', 'exportCopied'), 'Copied');
  assert.ok(smokeResult, 'smoke 未产出渲染结果');
  const btn = smokeResult.captured.nodes.find((n) => n.props && n.props['data-gt'] === 'export');
  assert.ok(btn, '顶栏缺少 data-gt="export" 导出按钮');
  assert.equal(btn.props['aria-haspopup'], 'menu', '导出按钮应有 aria-haspopup="menu"');
  assert.ok(smokeResult.captured.text.join(' ').indexOf('导出') >= 0, '导出按钮文案缺失');
});

/* 23. appsNotice：source=example → info，中文文案讲清「示例配置」 */
testExtra('appsNotice 示例配置给 info', () => {
  const n = X.appsNotice({ source: 'example', apps: [{ id: 'github' }], error: null }, 'zh');
  assert.ok(n, '示例配置应给出一条提示');
  assert.equal(n.level, 'info');
  assert.ok(n.text.indexOf('示例') >= 0, '中文文案应含「示例」，实际 ' + n.text);
  assert.ok(n.text.indexOf('apps.example.json') >= 0, '文案应给出怎么改成自己的配置，实际 ' + n.text);
});

/* 24. appsNotice：en 文案是英文（含 example），未知语言按 zh 兜底 */
testExtra('appsNotice en 文案含 example', () => {
  const n = X.appsNotice({ source: 'example', apps: [], error: null }, 'en');
  assert.ok(n, 'en 示例配置应给出一条提示');
  assert.equal(n.level, 'info');
  assert.ok(/example/i.test(n.text), 'en 文案应含 example，实际 ' + n.text);
  assert.ok(!/[\u4e00-\u9fa5]/.test(n.text), 'en 文案不应出现中文，实际 ' + n.text);
  const fallback = X.appsNotice({ source: 'example' }, 'fr');
  assert.equal(fallback.level, 'info');
  assert.ok(fallback.text.indexOf('示例') >= 0, '未知语言应按 zh 兜底，实际 ' + fallback.text);
});

/* 25. appsNotice：用户配置 / 无配置且没错误 → 不提示 */
testExtra('appsNotice 正常来源不提示', () => {
  assert.equal(X.appsNotice({ source: 'user', apps: [{ id: 'x' }], error: null }, 'zh'), null);
  assert.equal(X.appsNotice({ source: 'none', apps: [], error: null }, 'zh'), null);
  assert.equal(X.appsNotice({ source: 'user' }, 'en'), null);
});

/* 26. appsNotice：error 非空 → warn，且 warn 优先于 example */
testExtra('appsNotice 解析失败给 warn 且优先', () => {
  const n = X.appsNotice({ source: 'example', error: 'bad json' }, 'zh');
  assert.ok(n, '解析失败应给出一条提示');
  assert.equal(n.level, 'warn');
  assert.ok(n.text.indexOf('bad json') >= 0, '文案应带上错误原文，实际 ' + n.text);
  const en = X.appsNotice({ source: 'user', error: 'bad json' }, 'en');
  assert.equal(en.level, 'warn');
  assert.ok(/parse/i.test(en.text), 'en 解析失败文案应说明解析，实际 ' + en.text);
  // error 只有空白 → 当成没有错误
  assert.equal(X.appsNotice({ source: 'user', error: '   ' }, 'zh'), null);
  // 非字符串 error 不当成错误（外部 JSON 可能给任意类型）
  assert.equal(X.appsNotice({ source: 'example', error: 42 }, 'zh').level, 'info');
  assert.equal(X.appsNotice({ source: 'user', error: 42 }, 'zh'), null);
});

/* 27. appsNotice：坏输入一律返回 null，绝不抛错 */
testExtra('appsNotice 坏输入容错', () => {
  assert.equal(X.appsNotice(null, 'zh'), null);
  assert.equal(X.appsNotice(undefined, 'zh'), null);
  assert.equal(X.appsNotice({}, 'zh'), null);
  assert.doesNotThrow(() => X.appsNotice([], 'zh'));
  assert.equal(X.appsNotice([], 'zh'), null);
  assert.equal(X.appsNotice('example', 'zh'), null);
  assert.equal(X.appsNotice(0, 'zh'), null);
  assert.doesNotThrow(() => X.appsNotice({ source: 'example' }, null));
});

/* 28. appsNotice 文案键 zh/en 都存在（键集相等由第 1 条用例兜住） */
testExtra('appsNotice 文案键齐备', () => {
  ['appsNoticeExample', 'appsNoticeError', 'appsNoticeDismiss'].forEach((k) => {
    assert.equal(typeof X.STRINGS.zh[k], 'string', 'zh 缺少 ' + k);
    assert.equal(typeof X.STRINGS.en[k], 'string', 'en 缺少 ' + k);
  });
  assert.ok(X.STRINGS.zh.appsNoticeExample.indexOf('示例') >= 0, 'zh 示例文案不含「示例」');
  assert.ok(X.t('zh', 'appsNoticeError', { error: 'x' }).indexOf('x') >= 0, 'zh 错误文案未插值');
  assert.ok(X.t('en', 'appsNoticeError', { error: 'x' }).indexOf('x') >= 0, 'en 错误文案未插值');
});

/* ================= 压缩可见性 + 重会话降档 ================= */

/* 29. buildRelayTree 数出窗口内的 compaction 次数 */
testExtra('buildRelayTree 统计 compaction 次数', () => {
  const nodes = [
    toolResult(1, 1000, 'edit', { path: 'a.js' }),
    { kind: 'compaction', seq: 2, time: 2000, reason: '上下文超过阈值' },
    toolResult(3, 3000, 'edit', { path: 'b.js' }),
    { kind: 'compaction', seq: 4, time: 4000, reason: '再次压缩' },
    toolResult(5, 5000, 'edit', { path: 'c.js' }),
  ];
  const tree = X.buildRelayTree(nodes, [], []);
  assert.equal(tree.compactions, 2, '应有 2 次压缩，实际 ' + tree.compactions);
  // 压缩行本身仍按原语义画成 wait 行，rows/truncated 不受影响
  assert.equal(tree.rows.filter((r) => r.glyph === 'wait').length, 2, '压缩行应仍是 wait 行');
  assert.equal(tree.truncated, 0, '小会话不应截断');
});

/* 30. 没有 compaction 时是 0（不是 undefined / null） */
testExtra('无 compaction 时次数为 0', () => {
  assert.equal(X.buildRelayTree([toolResult(1, 1000, 'edit', { path: 'a.js' })], [], []).compactions, 0);
  assert.equal(X.buildRelayTree([], [], []).compactions, 0);
  // 演示数据里恰好有 1 条 compaction（顺带证明是真的在数，不是恒 0）
  const demo = X.getDemoData();
  assert.equal(X.buildRelayTree(demo.nodes, demo.runningCalls, demo.catalog).compactions, 1);
});

/* 31. 压缩优先：有压缩就只提压缩，不再提 truncated 的条数 */
testExtra('historyHint 压缩优先且带次数', () => {
  const zh = X.historyHint({ compactions: 3, truncated: 100 }, 'zh');
  assert.ok(zh, '有压缩时必须给提示');
  assert.equal(zh.level, 'info');
  assert.ok(zh.text.indexOf('3') >= 0, '文案应含压缩次数 3，实际 ' + zh.text);
  assert.equal(zh.text.indexOf('100'), -1, '压缩优先时不应再提 truncated=100，实际 ' + zh.text);
});

/* 32. 只有 truncated：交给现有 .gt-trunc 渲染 → 这里返回 null（同一件事只说一遍）。
 *     理由：UI 里「⋯ 已折叠更早的 N 个事件」本来就是单独一行、带确切条数；historyHint 再写
 *     一遍会同时出现两条提示。断言的是实际实现（返回 null），并在 UI 侧靠 showTrunc 去重。 */
testExtra('historyHint 不重复 truncated 提示', () => {
  assert.equal(X.historyHint({ compactions: 0, truncated: 100 }, 'zh'), null);
  assert.equal(X.historyHint({ compactions: 0, truncated: 100 }, 'en'), null);
});

/* 33. 没有压缩、没有截断、单泳道且没子代理 → 静默 */
testExtra('historyHint 普通会话返回 null', () => {
  assert.equal(X.historyHint({ compactions: 0, truncated: 0, lanes: [1], catalogCount: 0 }, 'zh'), null);
  assert.equal(X.historyHint({}, 'zh'), null);
  assert.equal(X.historyHint(null, 'zh'), null);
  assert.doesNotThrow(() => X.historyHint({ compactions: 'x', truncated: NaN, lanes: 'bad' }, 'en'));
});

/* 34. 文案双语：en 是英文（含 compact），zh 含「压缩」 */
testExtra('historyHint 中英文案', () => {
  const zh = X.historyHint({ compactions: 2 }, 'zh');
  const en = X.historyHint({ compactions: 2 }, 'en');
  assert.ok(zh.text.indexOf('压缩') >= 0, 'zh 文案应含「压缩」，实际 ' + zh.text);
  assert.ok(/compact/i.test(en.text), 'en 文案应含 compact，实际 ' + en.text);
  assert.ok(!/[一-龥]/.test(en.text), 'en 文案不应出现中文，实际 ' + en.text);
  assert.ok(en.text.indexOf('2') >= 0, 'en 文案应含次数 2');
});

/* 35. 降档参数真的生效：maxRows 覆盖截断上限；默认仍是 MAX_ROWS；重会话给降档提示 */
testExtra('maxRows 降档参数与降档提示', () => {
  const nodes = [];
  for (let i = 0; i < 400; i += 1) {
    nodes.push(toolResult(i + 1, 1000 + i, 'edit', { path: 'f' + i + '.js' }));
  }
  const trim = X.buildRelayTree(nodes, [], [], null, [], 'zh', { maxRows: 5 });
  assert.equal(trim.rows.length, 5, '降档后只应留 5 行，实际 ' + trim.rows.length);
  assert.equal(trim.truncated, 395, 'truncated 应为 395，实际 ' + trim.truncated);
  // 不传 options 时仍是原上限（回归保护）
  const full = X.buildRelayTree(nodes, [], [], null, [], 'zh');
  assert.equal(full.rows.length, 400, '默认上限下 400 行不该被截');
  assert.equal(full.truncated, 0);
  // 节点数过阈值 → 提示「会话很大，行数上限 N 行」
  const heavyHint = X.historyHint({
    compactions: 0, truncated: 900, lanes: [1], catalogCount: 0,
    nodes: new Array(X.HEAVY_NODES + 1),
  }, 'zh');
  assert.ok(heavyHint, '重会话应给降档提示');
  assert.ok(heavyHint.text.indexOf(String(X.HEAVY_MAX_ROWS)) >= 0,
    '降档文案应含行数上限 ' + X.HEAVY_MAX_ROWS + '，实际 ' + heavyHint.text);
});

/* ================= seq 缺口：历史被压缩修剪的可见证据 =================
 * 为什么改判据：compaction 节点不进 chat store，真实会话里 tree.compactions 永远是 0。
 * DSH 修剪旧记录后窗口里节点的 seq 会从大数开始、中间可能有空洞 —— 这是唯一可观测信号。
 */

/* 36. 窗口从第 500 条开始、连续无洞 → firstSeq=500 且 missing=0 */
testExtra('buildRelayTree history.firstSeq 与无缺口', () => {
  const nodes = [
    toolResult(500, 1000, 'edit', { path: 'a.js' }),
    toolResult(501, 2000, 'edit', { path: 'b.js' }),
    toolResult(502, 3000, 'edit', { path: 'c.js' }),
  ];
  const tree = X.buildRelayTree(nodes, [], []);
  assert.ok(tree.history, '应给出 history');
  assert.equal(tree.history.firstSeq, 500, 'firstSeq 应为 500，实际 ' + tree.history.firstSeq);
  assert.equal(tree.history.lastSeq, 502, 'lastSeq 应为 502');
  assert.equal(tree.history.missing, 0, '连续 seq 的 missing 应为 0，实际 ' + tree.history.missing);
});

/* 37. 中间有洞 → 缺口求和（510 - 501 - 1 = 8） */
testExtra('buildRelayTree history 缺口求和', () => {
  const nodes = [
    toolResult(500, 1000, 'edit', { path: 'a.js' }),
    toolResult(501, 2000, 'edit', { path: 'b.js' }),
    toolResult(510, 3000, 'edit', { path: 'c.js' }),
  ];
  const tree = X.buildRelayTree(nodes, [], []);
  assert.ok(tree.history, '应给出 history');
  assert.equal(tree.history.missing, 8, 'missing 应为 8，实际 ' + tree.history.missing);
});

/* 38. 一个有效 seq 都没有 → history 为 null（不抛错）；坏形状节点也不能炸 */
testExtra('buildRelayTree 无 seq 时 history 为 null', () => {
  const nodes = [
    { kind: 'user', time: 1000, content: 'hi' },
    { kind: 'assistant', time: 2000, turn: 1, step: 1, blocks: [{ kind: 'text', text: 'ok' }] },
    null,
    42,
  ];
  let tree = null;
  assert.doesNotThrow(() => { tree = X.buildRelayTree(nodes, [], []); });
  assert.equal(tree.history, null, '没有有效 seq 时 history 必须为 null');
  // 空输入同理
  assert.equal(X.buildRelayTree([], [], []).history, null);
});

/* 39. firstSeq > 1 就提示（即使没有缺口），且文案带真实 firstSeq */
testExtra('historyHint 按 firstSeq 提示历史被修剪', () => {
  const hint = X.historyHint({ history: { firstSeq: 500, lastSeq: 502, missing: 0 } }, 'zh');
  assert.ok(hint, 'firstSeq=500 时必须提示');
  assert.equal(hint.level, 'info');
  assert.ok(hint.text.indexOf('500') >= 0, '文案应含真实 firstSeq 500，实际 ' + hint.text);
  assert.ok(hint.text.indexOf('压缩') >= 0, '文案应说明「压缩」，实际 ' + hint.text);
  // 缺口 > 0 时也要带上缺口数
  const withGap = X.historyHint({ history: { firstSeq: 500, lastSeq: 510, missing: 8 } }, 'zh');
  assert.ok(withGap && withGap.text.indexOf('8') >= 0, '缺口数应出现在文案里，实际 ' + (withGap && withGap.text));
  // en 也要是英文
  const en = X.historyHint({ history: { firstSeq: 500, missing: 0 } }, 'en');
  assert.ok(/500/.test(en.text) && /prune|compact/i.test(en.text), 'en 文案不对: ' + en.text);
  assert.ok(!/[一-龥]/.test(en.text), 'en 文案不应出现中文: ' + en.text);
});

/* 40. 窗口从第 1 条开始 + heavy → 走降档文案（seq 判据不误报） */
testExtra('historyHint 从头开始的重会话走降档', () => {
  const hint = X.historyHint({ history: { firstSeq: 1, lastSeq: 3, missing: 0 }, heavy: true }, 'zh');
  assert.ok(hint, '重会话应给提示');
  assert.equal(hint.level, 'info');
  assert.ok(hint.text.indexOf('降档') >= 0, '文案应含「降档」，实际 ' + hint.text);
  assert.equal(hint.text.indexOf('压缩'), -1, '从头开始的会话不该说「压缩」，实际 ' + hint.text);
});

/* 41. history=null + truncated>0 → 交给既有 .gt-trunc，不重复提示 */
testExtra('historyHint 不重复 truncated 且无 history 时静默', () => {
  assert.equal(X.historyHint({ history: null, compactions: 0, truncated: 50, lanes: [1], catalogCount: 0 }, 'zh'), null);
  assert.equal(X.historyHint({ history: undefined, compactions: 0, truncated: 50 }, 'en'), null);
});

/* 42. 渲染 smoke：seq 从 900 起 → 说明条出现且文案含「压缩」/900 */
testExtra('渲染 smoke 见证 seq 起点 900 的说明条', () => {
  const truck = smokeResult && smokeResult.trimmedCapture;
  assert.ok(truck, 'smoke 未渲染「历史被修剪」的会话');
  const hintEl = truck.nodes.find((n) => n.props && n.props['data-gt'] === 'history-hint');
  assert.ok(hintEl, '缺少 data-gt="history-hint" 说明条');
  assert.equal(hintEl.props.role, 'status', '说明条应有 role="status"');
  assert.equal(hintEl.props['data-level'], 'info', '说明条 data-level 应为 info');
  const text = truck.text.join(' ');
  assert.ok(text.indexOf('压缩') >= 0, '文案应含「压缩」，实际: ' + text.slice(0, 200));
  assert.ok(text.indexOf('900') >= 0, '文案应含 firstSeq 900，实际: ' + text.slice(0, 200));
});

/* 43. 渲染 smoke：同一份数据里必须有真能点回来的「加载更早的事件」按钮 */
testExtra('渲染 smoke 出现加载更早按钮', () => {
  const truck = smokeResult && smokeResult.trimmedCapture;
  assert.ok(truck, 'smoke 未渲染「历史被修剪」的会话');
  const btn = truck.nodes.find((n) => n.props && n.props['data-gt'] === 'load-earlier');
  assert.ok(btn, '缺少 data-gt="load-earlier" 按钮');
  assert.equal(btn.type, 'button', '加载更早应是 button');
  assert.equal(btn.props.type, 'button');
  assert.equal(typeof btn.props.onClick, 'function', '按钮必须有 onClick（复用 loadOlder）');
  const labels = truck.text.join(' ');
  assert.ok(labels.indexOf('加载更早的事件') >= 0, '按钮文案缺失，实际: ' + labels.slice(0, 200));
});

/* 44. 渲染 smoke：seq 从 1 起的普通会话 → 说明条与按钮都不出现 */
testExtra('渲染 smoke 普通会话不出现说明条与按钮', () => {
  const plain = smokeResult && smokeResult.plainCapture;
  assert.ok(plain, 'smoke 未渲染普通会话');
  assert.ok(!plain.nodes.some((n) => n.props && n.props['data-gt'] === 'history-hint'),
    '普通会话不该有 history-hint 说明条');
  assert.ok(!plain.nodes.some((n) => n.props && n.props['data-gt'] === 'load-earlier'),
    '普通会话不该有 load-earlier 按钮');
});

/* 45. 调试出口：lastDiag 真的写进了 window.__DSH_GITTREE_DEBUG__（真实环境只能靠它验） */
testExtra('lastDiag 暴露 seq 判据结论', () => {
  const d = smokeResult && smokeResult.trimmedDiag;
  assert.ok(d, 'lastDiag 没被写入（effect 没跑或调试口不可写）');
  assert.equal(d.nodeCount, 3, 'nodeCount 应为 3，实际 ' + d.nodeCount);
  assert.equal(d.firstSeq, 900, 'firstSeq 应为 900，实际 ' + d.firstSeq);
  assert.equal(d.lastSeq, 902, 'lastSeq 应为 902，实际 ' + d.lastSeq);
  assert.equal(d.missing, 0, 'missing 应为 0，实际 ' + d.missing);
  assert.equal(d.heavy, false, 'heavy 应为 false');
  assert.ok(typeof d.hint === 'string' && d.hint.indexOf('900') >= 0,
    'lastDiag.hint 应是带 firstSeq 的文案，实际 ' + d.hint);
});

/* ================= 46–52：「可翻页缺失」vs「压缩修剪缺失」 =================
 * 实测背景：会话「文件管理器被反复打开」（107 次压缩）窗口 firstSeq=9、missing=658。
 * firstSeq=9 说明更早的页可能还在；658 说明窗口中间被压缩剪掉了一大段 —— 翻页补不回来。
 * 静态判据分不出「还有更早页」和「死按钮」，所以两者都出现时给按钮试一次（3s 无增长 →
 * 终态 noMore）；pruned（窗口从第 1 条开始）则根本不该说「还能往回翻」。
 */

/* 46. missingKind 四态里的 none / paged / pruned */
testExtra('missingKind 四态：null/无缺口从头 → none；firstSeq>1 → paged；内部缺口 → pruned', () => {
  assert.equal(X.missingKind(null), 'none', 'null 应为 none');
  assert.equal(X.missingKind(undefined), 'none', 'undefined 应为 none');
  assert.equal(X.missingKind([]), 'none', '数组不是 history，应为 none');
  assert.equal(X.missingKind({ firstSeq: 1, missing: 0 }), 'none', '从第 1 条开始且无缺口应为 none');
  assert.equal(X.missingKind({ firstSeq: 500, missing: 0 }), 'paged', 'firstSeq>1 且无缺口应为 paged');
  assert.equal(X.missingKind({ firstSeq: 1, missing: 50 }), 'pruned', '窗口从第 1 条开始但内部有缺口应为 pruned');
});

/* 47. 实测会话（firstSeq=9 / missing=658，107 次压缩）→ both */
testExtra('missingKind 实测会话 firstSeq=9/missing=658 → both', () => {
  assert.equal(X.missingKind({ firstSeq: 9, lastSeq: 950, missing: 658 }), 'both',
    '9>1 且 658>0 必须判为 both（可翻页 + 被修剪同时成立）');
});

/* 48. both：文案必须如实说「补不回来」并带真实缺失条数 658 */
testExtra('historyHint 实测会话说「补不回来」且带 658', () => {
  const hint = X.historyHint({ history: { firstSeq: 9, lastSeq: 950, missing: 658 } }, 'zh');
  assert.ok(hint, 'both 必须给说明条');
  assert.equal(hint.level, 'info');
  assert.ok(hint.text.indexOf('补不回来') >= 0, '文案应说明补不回来，实际: ' + hint.text);
  assert.ok(hint.text.indexOf('658') >= 0, '文案应带缺失条数 658，实际: ' + hint.text);
  // 反过来：真正的 pruned（窗口从第 1 条开始）才是「没有任何可翻页」——不该说还能往回翻
  const pruned = X.historyHint({ history: { firstSeq: 1, missing: 50 } }, 'zh');
  assert.ok(pruned && pruned.text.indexOf('补不回来') >= 0, 'pruned 也应说补不回来，实际: ' + (pruned && pruned.text));
  assert.equal(pruned.text.indexOf('还能往回翻'), -1,
    'pruned 没有可翻页，不该说「还能往回翻」，实际: ' + pruned.text);
});

/* 49. paged（firstSeq=500 / missing=0）才提示「还能往回翻」，且不该出现「补不回来」 */
testExtra('historyHint paged 才提示「还能往回翻」', () => {
  const paged = X.historyHint({ history: { firstSeq: 500, missing: 0 } }, 'zh');
  assert.ok(paged, 'paged 必须给说明条');
  assert.ok(paged.text.indexOf('500') >= 0, '文案应含 firstSeq 500，实际: ' + paged.text);
  assert.ok(paged.text.indexOf('还能往回翻') >= 0, 'paged 应说明还能往回翻，实际: ' + paged.text);
  assert.equal(paged.text.indexOf('补不回来'), -1, 'paged 没有缺口，不该说补不回来，实际: ' + paged.text);
  const en = X.historyHint({ history: { firstSeq: 500, missing: 0 } }, 'en');
  assert.ok(/page further back/i.test(en.text), 'en paged 文案不对: ' + en.text);
  assert.ok(!/[\u4e00-\u9fa5]/.test(en.text), 'en 文案不该出现中文: ' + en.text);
});

/* 50. noMore：探测过「点了也翻不动」→ 终态句替换「还能往回翻」（如实反馈的核心） */
testExtra('historyHint noMore 走终态文案', () => {
  const dead = X.historyHint({ history: { firstSeq: 9, lastSeq: 950, missing: 658 }, noMore: true }, 'zh');
  assert.ok(dead, 'noMore 时必须给说明条');
  assert.ok(dead.text.indexOf('没有更早的可加载页') >= 0, '终态句缺失，实际: ' + dead.text);
  assert.equal(dead.text.indexOf('还能往回翻'), -1, '终态后不该再说还能往回翻，实际: ' + dead.text);
  assert.ok(dead.text.indexOf('658') >= 0, '终态文案仍应带缺失条数 658，实际: ' + dead.text);
});

/* 51. 渲染 smoke：实测会话 firstSeq=9/missing=658 → 说明条出现，且 firstSeq>1 → 按钮仍在 */
testExtra('渲染 smoke firstSeq=9/missing=658 出现说明条与按钮', () => {
  const both = smokeResult && smokeResult.bothCapture;
  assert.ok(both, 'smoke 未渲染 firstSeq=9/missing=658 的会话');
  const hintEl = both.nodes.find((n) => n.props && n.props['data-gt'] === 'history-hint');
  assert.ok(hintEl, '缺少 data-gt="history-hint" 说明条');
  const btn = both.nodes.find((n) => n.props && n.props['data-gt'] === 'load-earlier');
  assert.ok(btn, 'firstSeq=9>1 必须给出「加载更早的事件」按钮（是否死按钮靠点一次探测）');
  assert.equal(btn.type, 'button', '加载更早应是 button');
  assert.equal(btn.props.disabled, false, '还没探测过，按钮不该一开始就 disabled');
  const text = both.text.join(' ');
  assert.ok(text.indexOf('658') >= 0, '说明条应带缺失条数 658，实际: ' + text.slice(0, 260));
  assert.ok(text.indexOf('补不回来') >= 0, '说明条应说明补不回来，实际: ' + text.slice(0, 260));
});

/* 52. 渲染 smoke：普通会话 firstSeq=1/missing=0 → 说明条与按钮都不出现 */
testExtra('渲染 smoke 普通会话说明条与按钮都不出现', () => {
  const plain = smokeResult && smokeResult.plainCapture;
  assert.ok(plain, 'smoke 未渲染普通会话');
  assert.ok(!plain.nodes.some((n) => n.props && n.props['data-gt'] === 'history-hint'),
    '普通会话不该有 history-hint 说明条');
  assert.ok(!plain.nodes.some((n) => n.props && n.props['data-gt'] === 'load-earlier'),
    '普通会话不该有 load-earlier 按钮');
  const text = plain.text.join(' ');
  assert.equal(text.indexOf('补不回来'), -1, '普通会话不该出现「补不回来」');
});

/* ================= 53–64：错误导航 / 搜索高亮 / JSON 导出 ================= */

/* 53. navRows('error') 取下标升序（isError 与 glyph 两种标记都算） */
testExtra('navRows 错误下标', () => {
  const rows = [
    { glyph: 'tool' },
    { glyph: 'error' },
    { glyph: 'tool' },
    { glyph: 'tool', isError: true },
  ];
  assert.deepEqual(X.navRows(rows, 'error'), [1, 3]);
});

/* 54. 没有错误 → 空数组（含空输入 / 坏输入） */
testExtra('navRows 无错误返回空数组', () => {
  assert.deepEqual(X.navRows([{ glyph: 'tool' }, { glyph: 'merge' }], 'error'), []);
  assert.deepEqual(X.navRows([], 'error'), []);
  assert.deepEqual(X.navRows(null, 'error'), []);
  assert.deepEqual(X.navRows([{ glyph: 'error' }], 'nope'), [], '未知类别应返回空数组');
});

/* 55. 向下循环：最后一个 → 第一个 */
testExtra('nextNavIndex 向下循环', () => {
  assert.equal(X.nextNavIndex([1, 3], 1, 1), 3);
  assert.equal(X.nextNavIndex([1, 3], 3, 1), 1);
});

/* 56. 向上循环：第一个 → 最后一个 */
testExtra('nextNavIndex 向上循环', () => {
  assert.equal(X.nextNavIndex([1, 3], 3, -1), 1);
  assert.equal(X.nextNavIndex([1, 3], 1, -1), 3);
});

/* 57. 空列表 → -1 */
testExtra('nextNavIndex 空列表', () => {
  assert.equal(X.nextNavIndex([], 0, 1), -1);
  assert.equal(X.nextNavIndex([], 5, -1), -1);
  assert.equal(X.nextNavIndex(null, 0, 1), -1);
});

/* 58. currentIndex 不在 list 里、向后：取第一个更大的 */
testExtra('nextNavIndex 未命中向后取最近', () => {
  assert.equal(X.nextNavIndex([5, 9], 0, 1), 5);
  assert.equal(X.nextNavIndex([5, 9], 9, 1), 5, '正好在末尾也要循环');
});

/* 59. currentIndex 不在 list 里、向前：取最后一个更小的 */
testExtra('nextNavIndex 未命中向前取最近', () => {
  assert.equal(X.nextNavIndex([5, 9], 7, -1), 5);
  assert.equal(X.nextNavIndex([5, 9], 0, -1), 9, '没有更小的就绕到末尾');
});

/* 60. buildJsonExport 顶层键完整 */
testExtra('buildJsonExport 顶层键完整', () => {
  const demo = X.getDemoData();
  const tree = X.buildRelayTree(demo.nodes, demo.runningCalls, demo.catalog);
  const baseStats = X.computeStats(tree.rows, tree.lanes);
  const out = X.buildJsonExport({
    rows: tree.rows, lanes: tree.lanes, stats: baseStats,
    history: tree.history, lang: 'zh', demo: true, sessionId: 's-1', sessionTitle: '标题',
    generatedAt: '2026-01-02T03:04:05.000Z',
  });
  // 注意 sort() 是字典序：'lanes' 排在 'lang' 前面（lane < lang）
  assert.deepEqual(Object.keys(out).sort(), [
    'events', 'format', 'generatedAt', 'history', 'lanes', 'lang', 'session', 'stats', 'version',
  ]);
  assert.equal(out.format, 'dsh-git-tree/export');
  assert.equal(out.version, 1);
  // generatedAt 只验「是个字符串」等于没验：调用方给了就必须逐字用它（不许恒取当前时间）
  assert.strictEqual(out.generatedAt, '2026-01-02T03:04:05.000Z',
    '传进来的 generatedAt 被丢掉了（实现恒取 new Date()）: ' + out.generatedAt);
  // 没给时才用当前时间，且仍必须是可解析的 ISO 时间（两条路径都要有人管）
  const auto = X.buildJsonExport({ rows: tree.rows, lanes: tree.lanes, lang: 'zh' });
  assert.equal(typeof auto.generatedAt, 'string');
  assert.ok(!isNaN(Date.parse(auto.generatedAt)), 'generatedAt 应是可解析的 ISO 时间');
  assert.equal(out.lang, 'zh');
  assert.deepEqual(out.session, { id: 's-1', title: '标题', demo: true });
  assert.deepEqual(Object.keys(out.history).sort(), ['firstSeq', 'lastSeq', 'missing', 'noMore', 'truncated']);
  // history 的值也要有人管：noMore 恒 false、truncated 被吞都要红
  assert.deepEqual(out.history, { firstSeq: 1, lastSeq: 24, missing: 0, truncated: 0, noMore: false },
    'history 的值没透传（真值来自 buildRelayTree）: ' + JSON.stringify(out.history));
  const hist = X.buildJsonExport({
    rows: tree.rows, lanes: tree.lanes, lang: 'zh',
    history: { firstSeq: 3, lastSeq: 40, missing: 2, truncated: 2, noMore: true },
  });
  assert.deepEqual(hist.history, { firstSeq: 3, lastSeq: 40, missing: 2, truncated: 2, noMore: true },
    'history 的 noMore / truncated 被写死成 false / 0 了: ' + JSON.stringify(hist.history));
  // 没有 history 时 noMore 仍认顶层 noMore（老调用方的写法）
  const topNoMore = X.buildJsonExport({ rows: [], lanes: [], noMore: true, truncated: 4 });
  assert.deepEqual(topNoMore.history, { firstSeq: 0, lastSeq: 0, missing: 0, truncated: 4, noMore: true },
    '顶层 noMore / truncated 没被认: ' + JSON.stringify(topNoMore.history));
  assert.deepEqual(Object.keys(out.stats).sort(), ['errors', 'events', 'lanes', 'spanMs', 'topTools']);
  // stats 的值级断言：键名对、值恒 0 的那版实现要在这里红
  assert.equal(out.stats.events, tree.rows.length, 'stats.events 恒 0？');
  assert.ok(out.stats.events > 0);
  assert.equal(out.stats.lanes, tree.lanes.length, 'stats.lanes 恒 0？');
  assert.ok(out.stats.lanes > 0);
  assert.equal(out.stats.errors, tree.rows.filter((r) => r.isError === true).length, 'stats.errors 恒 0？');
  assert.ok(tree.rows.some((r) => r.isError === true), 'fixture 里必须有错误行，否则上面那条空转');
  const firstT = tree.rows[0].sortTime;
  const lastT = tree.rows[tree.rows.length - 1].sortTime;
  assert.equal(out.stats.spanMs, lastT - firstT, 'stats.spanMs 不是首末时间差');
  assert.ok(out.stats.spanMs > 0);
  // topTools：列表恒 [] 与 count 恒 0 都要红 —— 先守长度，再守真值
  assert.equal(Array.from(out.stats.topTools).length, 5, 'topTools 列表恒空？');
  Array.from(out.stats.topTools).forEach((tp) => assert.deepEqual(Object.keys(tp).sort(), ['count', 'name']));
  assert.deepEqual(Array.from(out.stats.topTools).map((tp) => tp.name + ':' + tp.count),
    ['subagent:5', 'team_dispatch:5', 'pwsh:4', 'subagent-task:4', 'subagent-output:3'],
    'topTools 的值不是 fixture 真值（count 恒 0 / 顺序乱）: ' + JSON.stringify(Array.from(out.stats.topTools)));
  // 调用方算好的 stats 必须被采用（那拿的是未过滤全量），不许被内部 recompute 覆盖
  const forged = Object.assign({}, baseStats, {
    events: 999, lanes: 42, spanMs: 5, errors: 7, topTools: [{ name: 'zzz', count: 7 }],
  });
  const outForged = X.buildJsonExport({ rows: tree.rows, lanes: tree.lanes, stats: forged, history: null, lang: 'zh' });
  assert.deepEqual(outForged.stats, {
    events: 999, lanes: 42, spanMs: 5, errors: 7, topTools: [{ name: 'zzz', count: 7 }],
  }, '传入的 stats 被忽略了（内部 recompute 覆盖了调用方的全量统计）: ' + JSON.stringify(outForged.stats));
});

/* 61. events 每项都有全部约定键，且 isError 是布尔 */
testExtra('buildJsonExport 事件形状固定', () => {
  const demo = X.getDemoData();
  const tree = X.buildRelayTree(demo.nodes, demo.runningCalls, demo.catalog, demo.outlines);
  const out = X.buildJsonExport({ rows: tree.rows, lanes: tree.lanes, lang: 'en' });
  assert.ok(out.events.length > 0, '事件不应为空');
  const want = 'callId,detail,glyph,index,isError,kind,lane,seq,time,title,tool';
  out.events.forEach((ev, i) => {
    assert.equal(Object.keys(ev).sort().join(), want, '第 ' + i + ' 个事件键不对: ' + Object.keys(ev).sort().join());
    assert.equal(typeof ev.isError, 'boolean', 'isError 必须是布尔');
  });
  // 值的断言：time / seq 恒 null 的实现也要在这里红（只查键名是真空转）
  assert.strictEqual(out.events[0].time, tree.rows[0].sortTime, 'time 没透传 sortTime（恒 null？）');
  assert.strictEqual(out.events[0].seq, tree.rows[0].seq, 'seq 没透传（恒 null？）');
  assert.ok(out.events.every((ev) => typeof ev.time === 'number' && ev.time > 0),
    'time 出现了 null / 非数字：sortTime 没透传');
  assert.ok(out.events.every((ev) => typeof ev.seq === 'number'), 'seq 出现了 null：行上的 seq 没透传');
  // isError 必须逐行映射：取反或恒 false 都要红
  const errSeqs = Array.from(out.events).filter((ev) => ev.isError === true).map((ev) => ev.seq);
  assert.deepEqual(errSeqs, tree.rows.filter((r) => r.isError === true).map((r) => r.seq),
    'isError 不是逐行映射（取反 / 恒 false 都要红）: ' + JSON.stringify(errSeqs));
  assert.ok(errSeqs.length > 0, 'fixture 里必须有错误行，否则上面那条空转');
  assert.deepEqual(Object.keys(out.lanes[0]).sort(),
    ['color', 'endMs', 'events', 'index', 'label', 'running', 'startMs']);
  // lanes 的值：label / color 恒 null、events 数错、时间窗口没透传都要红
  const lanesOut = Array.from(out.lanes);
  assert.deepEqual(lanesOut.map((l) => l.label), ['主会话', 'reviewer', 'tester', 'auditor', 'watcher'],
    'lane label 恒 null？: ' + JSON.stringify(lanesOut.map((l) => l.label)));
  assert.deepEqual(lanesOut.map((l) => l.color), ['#3B82F6', '#8B5CF6', '#10B981', '#DB2777', '#3B82F6'],
    'lane color 恒 null？');
  assert.deepEqual(lanesOut.map((l) => l.index), [0, 1, 2, 3, 4]);
  assert.deepEqual(lanesOut.map((l) => l.running), [false, false, false, false, true],
    'running 只该由 active 推');
  assert.deepEqual(lanesOut.map((l) => l.events), [26, 6, 3, 3, 2],
    '每泳道事件数没按 lane 数: ' + JSON.stringify(lanesOut.map((l) => l.events)));
  assert.deepEqual(lanesOut.map((l) => l.startMs), [1000, 11500, 20500, 20500, 20500],
    'startMs 没透传');
  assert.deepEqual(lanesOut.map((l) => l.endMs), [26000, 14999, 21499, 24499, 20501],
    'endMs 没透传');
  const errCount = tree.rows.filter((r) => r.isError === true).length;
  assert.equal(out.stats.errors, errCount, 'stats.errors 应与行上的 isError 对上');
});

/* 62. stats.events 等于 rows.length、lanes 长度等于 lanes.length */
testExtra('buildJsonExport 统计与行数一致', () => {
  const rows = [
    { id: 'a', index: 0, lane: 0, glyph: 'tool', title: 't', detail: '', name: 'read', sortTime: 1000 },
    { id: 'b', index: 1, lane: 1, glyph: 'error', title: 'e', detail: 'd', name: 'pwsh', sortTime: 2000, isError: true },
  ];
  const lanes = [
    { index: 0, label: '主会话', color: '#3B82F6', active: false, startMs: 1000, endMs: 1000 },
    { index: 1, label: 'reviewer', color: '#8B5CF6', active: true, startMs: 2000, endMs: 2000 },
  ];
  const out = X.buildJsonExport({ rows: rows, lanes: lanes, history: null, lang: 'zh' });
  assert.equal(out.stats.events, rows.length);
  assert.equal(out.stats.lanes, lanes.length);
  assert.equal(out.lanes.length, lanes.length);
  assert.equal(out.lanes[1].running, true, 'active → running');
  assert.equal(out.lanes[0].running, false);
  assert.equal(out.lanes[1].events, 1, '每条泳道的事件数应只数自己那条');
  assert.equal(out.stats.spanMs, 1000);
  assert.equal(out.stats.errors, 1);
});

/* 63. history 为 null → 全 0 / noMore false，不抛错 */
testExtra('buildJsonExport 无 history 兜底', () => {
  assert.doesNotThrow(() => X.buildJsonExport({}));
  const out = X.buildJsonExport({ rows: [], lanes: [], history: null });
  assert.deepEqual(out.history, { firstSeq: 0, lastSeq: 0, missing: 0, truncated: 0, noMore: false });
  assert.deepEqual(out.events, []);
  assert.deepEqual(out.lanes, []);
  assert.equal(out.stats.events, 0);
  assert.equal(out.session.id, null, '没有会话时 id 是 null（键不能省）');
  assert.equal(out.session.title, null);
  assert.equal(out.session.demo, false);
  assert.equal(out.lang, 'zh', '非法语言按 zh 兜底');
  const lp = X.hitParts('abcdef', 'CD');
  assert.deepEqual(lp, ['ab', 'cd', 'ef'], '高亮要保留原文大小写: ' + JSON.stringify(lp));
});

/* 64. 渲染 smoke：2 个错误行 → 出现 nav-error 条，计数器显示 1/2 */
testExtra('渲染 smoke 错误导航条 1/2', () => {
  const cap = smokeResult && smokeResult.errorCapture;
  assert.ok(cap, 'smoke 未渲染含错误行的会话');
  const box = cap.nodes.find((n) => n.props && n.props['data-gt'] === 'nav-error');
  assert.ok(box, '缺少 data-gt="nav-error" 导航容器');
  const prev = cap.nodes.find((n) => n.props && n.props['data-gt'] === 'nav-error-prev');
  const next = cap.nodes.find((n) => n.props && n.props['data-gt'] === 'nav-error-next');
  assert.ok(prev && next, '缺少上一个/下一个错误按钮');
  assert.equal(prev.props.disabled, false, '有错误时按钮不该 disabled');
  assert.equal(typeof next.props.onClick, 'function', '下一个错误按钮必须有 onClick');
  const text = cap.text.join(' ');
  assert.ok(text.indexOf('1/2') >= 0, '计数器应显示 1/2，实际: ' + text.slice(-200));
});

/* ================= 65–74：从磁盘加载完整历史（合并 / 护栏 / 提示条） =================
 * 背景：DSH 压缩会话时会修剪旧记录，面板窗口里只剩尾部；磁盘上的会话原始记录其实还在。
 * Host 侧 GET /git-tree/history 一页页把旧节点吐回来（与 legacy.nodes 同构），
 * 客户端用 mergeHistoryNodes 叠进树 —— 这段只测纯函数与「按钮真的在」，不测网络。
 */

/* 65. 合并后按 seq 升序排：磁盘的 1/2 排在实时 3 前面 */
testExtra('mergeHistoryNodes 按 seq 升序合并', () => {
  const out = X.mergeHistoryNodes([{ seq: 3 }], [{ seq: 1 }, { seq: 2 }]);
  assert.equal(out.length, 3, '合并后应有 3 条，实际 ' + out.length);
  assert.deepEqual(out.map((n) => n.seq), [1, 2, 3], 'seq 应升序');
});

/* 66. 同 seq 冲突保留 current 里的那份（实时节点可能比磁盘那份新） */
testExtra('mergeHistoryNodes 同 seq 保留已存在的', () => {
  const live = { seq: 7, tag: 'live' };
  const disk = { seq: 7, tag: 'disk' };
  const out = X.mergeHistoryNodes([live], [disk, { seq: 8, tag: 'disk8' }]);
  assert.equal(out.length, 2, '同 seq 只应留一条，实际 ' + out.length);
  assert.equal(out[0].seq, 7);
  assert.equal(out[0].tag, 'live', '同 seq 必须保留 current 里那份，实际 ' + out[0].tag);
});

/* 67. 没有 seq 的节点全部保留，且排在前面 */
testExtra('mergeHistoryNodes 无 seq 节点全保留', () => {
  const a = { tag: 'no-seq-1' };
  const b = { tag: 'no-seq-2' };
  const out = X.mergeHistoryNodes([{ seq: 2 }], [a, b, { seq: 1 }]);
  assert.equal(out.length, 4, '应为 2(无 seq) + 2(有 seq)，实际 ' + out.length);
  assert.deepEqual(out.slice(0, 2).map((n) => n.tag), ['no-seq-1', 'no-seq-2'], '无 seq 节点应在前且保持顺序');
  assert.deepEqual(out.slice(2).map((n) => n.seq), [1, 2], '有 seq 的按升序在后');
});

/* 68. 纯函数：不改入参数组 */
testExtra('mergeHistoryNodes 不修改入参', () => {
  const cur = [{ seq: 5 }, { seq: 9 }];
  const inc = [{ seq: 1 }, { seq: 2 }];
  const out = X.mergeHistoryNodes(cur, inc);
  assert.equal(cur.length, 2, 'current 不该被改，实际 ' + cur.length);
  assert.equal(inc.length, 2, 'incoming 不该被改，实际 ' + inc.length);
  assert.notEqual(out, cur, '必须返回新数组');
  assert.notEqual(out, inc, '必须返回新数组');
});

/* 69. 行数护栏下档：<=2000 条时 1200 行 */
testExtra('historyBudget 下档 1200', () => {
  assert.equal(X.historyBudget(0).maxRows, 1200);
  assert.equal(X.historyBudget(0).warnAt, 2000);
  assert.equal(X.historyBudget(1999).maxRows, 1200);
  assert.equal(X.historyBudget(2000).maxRows, 1200, '边界 2000 仍属下档');
});

/* 70. 中档：2001–5000 条给 2400 行 */
testExtra('historyBudget 中档 2400', () => {
  assert.equal(X.historyBudget(3000).maxRows, 2400);
  assert.equal(X.historyBudget(5000).maxRows, 2400, '边界 5000 仍属中档');
  assert.equal(X.historyBudget(5000).warnAt, 5000);
});

/* 71. 硬上限：再大也不涨过 3000 行（防 DOM 爆掉） */
testExtra('historyBudget 硬上限 3000', () => {
  assert.equal(X.historyBudget(99999).maxRows, 3000);
  assert.equal(X.historyBudget(5001).maxRows, 3000);
  const a = X.historyBudget(99999).maxRows;
  const b = X.historyBudget(999999).maxRows;
  assert.equal(a, b, '上限不随数量无限涨');
});

/* 72. 从磁盘补过之后，提示条不再说「补不回来」，改说「已从磁盘补回 N 条」 */
testExtra('historyHint restored 替换「补不回来」', () => {
  const hint = X.historyHint({
    history: { firstSeq: 9, lastSeq: 726, missing: 717 },
    nodes: 40,
  }, 'zh');
  assert.ok(hint, '被修剪过就必须有提示条');
  const restored = X.historyHint({
    history: { firstSeq: 9, lastSeq: 726, missing: 717 },
    nodes: 40,
    restored: 500,
  }, 'zh');
  assert.ok(restored, 'restored 不该让提示条消失');
  assert.ok(restored.text.indexOf('补回') >= 0, '应说明已从磁盘补回，实际: ' + restored.text);
  assert.equal(restored.text.indexOf('补不回来'), -1, '补过之后不该再说补不回来: ' + restored.text);
});

/* 73. 回归保护：不传 restored 时文案与原来逐字相同 */
testExtra('historyHint 不传 restored 逐字不变', () => {
  const hint = X.historyHint({ history: { firstSeq: 9, lastSeq: 726, missing: 717 }, nodes: 40 }, 'zh');
  const want = '本会话已被压缩过，从第 9 条开始画（窗口内还缺了 717 条）。'
    + '缺的 717 条是压缩时修剪掉的，翻页补不回来。'
    + '更早的记录还能往回翻（点右侧按钮），插件不会自动翻，避免给会话加压。';
  assert.equal(hint.text, want, '不传 restored 的文案必须与 1.2.0 完全一致，实际: ' + hint.text);
});

/* 74. 渲染 smoke：pruned+both 的会话 → 「加载更早」与「从磁盘加载完整历史」两个按钮同时在 */
testExtra('渲染 smoke both 会话出现磁盘加载按钮', () => {
  const both = smokeResult && smokeResult.bothCapture;
  assert.ok(both, 'smoke 未渲染 firstSeq=9/missing=658 的会话');
  const earlier = both.nodes.find((n) => n.props && n.props['data-gt'] === 'load-earlier');
  const disk = both.nodes.find((n) => n.props && n.props['data-gt'] === 'load-disk-history');
  assert.ok(earlier, 'load-earlier 仍应在（不是在原来基础上替换）');
  assert.ok(disk, 'both 会话必须给出 data-gt="load-disk-history" 按钮');
  assert.equal(disk.type, 'button', '磁盘加载应是 button');
  assert.equal(disk.props.disabled, false, '未加载过、没降级，按钮不该 disabled');
  assert.equal(typeof disk.props.onClick, 'function', '磁盘加载按钮必须有 onClick');
  assert.equal(both.nodes.some((n) => n.props && n.props['data-gt'] === 'disk-count'), false,
    '还没加载任何一页，不该出现「已加载 N 条」');
  // 普通会话（无缺失）不该出现磁盘按钮
  const plain = smokeResult.plainCapture;
  assert.ok(!plain.nodes.some((n) => n.props && n.props['data-gt'] === 'load-disk-history'),
    '普通会话不该出现磁盘加载按钮');
});

/* 75. sortSessions 按 records 降序 */
testExtra('sortSessions records 降序', () => {
  const list = [
    { id: 'a', records: 10, burn: 20 },
    { id: 'b', records: 90, burn: 30 },
    { id: 'c', records: 50, burn: 40 },
  ];
  assert.deepEqual(X.sortSessions(list, 'records', 'desc').map((s) => s.id), ['b', 'c', 'a']);
});

/* 76. sortSessions 按 mtime 升序 */
testExtra('sortSessions mtime 升序', () => {
  const list = [
    { id: 'a', mtime: 3000 },
    { id: 'b', mtime: 1000 },
    { id: 'c', mtime: 2000 },
  ];
  assert.deepEqual(X.sortSessions(list, 'mtime', 'asc').map((s) => s.id), ['b', 'c', 'a']);
});

/* 77. null 值排在末尾（desc） */
testExtra('sortSessions null 排末尾（desc）', () => {
  const list = [
    { id: 'nil1', records: null },
    { id: 'low', records: 1 },
    { id: 'nil2' },
    { id: 'high', records: 99 },
  ];
  assert.deepEqual(X.sortSessions(list, 'records', 'desc').map((s) => s.id), ['high', 'low', 'nil1', 'nil2']);
});

/* 78. null 值也排在末尾（asc，关键反例：别让它跑到最前面） */
testExtra('sortSessions null 也排末尾（asc）', () => {
  const list = [
    { id: 'nil', records: null },
    { id: 'high', records: 99 },
    { id: 'low', records: 1 },
  ];
  const out = X.sortSessions(list, 'records', 'asc').map((s) => s.id);
  assert.deepEqual(out, ['low', 'high', 'nil'], '升序时 null 也不能排到最前，实际 ' + out.join(','));
});

/* 79. 不修改入参数组 */
testExtra('sortSessions 不改入参', () => {
  const list = [{ id: 'a', burn: 1 }, { id: 'b', burn: 3 }, { id: 'c', burn: 2 }];
  const before = list.map((s) => s.id).join(',');
  const out = X.sortSessions(list, 'burn', 'desc');
  assert.equal(list.map((s) => s.id).join(','), before, '入参顺序被改了');
  assert.notEqual(out, list, '必须返回新数组');
});

/* 80. 未知 key 回落 burn，不抛错 */
testExtra('sortSessions 未知 key 回落 burn', () => {
  const list = [{ id: 'lo', burn: 5 }, { id: 'hi', burn: 80 }];
  assert.deepEqual(X.sortSessions(list, 'nope', 'desc').map((s) => s.id), ['hi', 'lo']);
  assert.doesNotThrow(() => X.sortSessions(list, '', 'desc'));
  assert.deepEqual(X.sortSessions(undefined, 'burn', 'desc'), [], '非数组输入返回空数组');
});

/* 81. filterSessions 大小写不敏感（大写查询命中小写标题） */
testExtra('filterSessions 大小写不敏感', () => {
  const list = [{ id: 's1', title: 'big refactor of client' }, { id: 's2', title: 'docs' }];
  assert.deepEqual(X.filterSessions(list, 'BIG REFACTOR').map((s) => s.id), ['s1']);
});

/* 82. filterSessions 能匹配 id */
testExtra('filterSessions 能匹配 id', () => {
  const list = [{ id: 'abc-123', title: 'x' }, { id: 'zzz', title: null }];
  assert.deepEqual(X.filterSessions(list, 'ABC').map((s) => s.id), ['abc-123']);
});

/* 83. 空白 / 空串 query 返回全部 */
testExtra('filterSessions 空白 query 返回全部', () => {
  const list = [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }];
  assert.equal(X.filterSessions(list, ' ').length, 2);
  assert.equal(X.filterSessions(list, '').length, 2);
  assert.equal(X.filterSessions(list, null).length, 2);
  assert.notEqual(X.filterSessions(list, ''), list, '要返回新数组');
});

/* 84. burnLevel 三档边界 */
testExtra('burnLevel 三档边界', () => {
  assert.equal(X.burnLevel(0), 'low');
  assert.equal(X.burnLevel(33), 'low');
  assert.equal(X.burnLevel(34), 'mid');
  assert.equal(X.burnLevel(66), 'mid');
  assert.equal(X.burnLevel(67), 'high');
  assert.equal(X.burnLevel(100), 'high');
});

/* 85. relativeTime 四个档位（nowMs 必须可传，否则写不死） */
testExtra('relativeTime 四档', () => {
  const now = 1700000000000;
  assert.equal(X.relativeTime(now - 3 * 60000, now), '3 分钟前');
  assert.equal(X.relativeTime(now - 2 * 3600000, now), '2 小时前');
  assert.equal(X.relativeTime(now - 4 * 86400000, now), '4 天前');
  assert.equal(X.relativeTime(now + 60000, now), '刚刚', '未来时间应显示刚刚');
  assert.equal(X.relativeTime(NaN, now), '', '非法时间返回空串');
});

/* 86. 渲染 smoke：2 个会话的会话视图 → 开关与排序控件都在，两行都画出来 */
testExtra('渲染 smoke 打开会话视图', () => {
  const cap = smokeResult && smokeResult.sessionsCapture;
  assert.ok(cap, 'smoke 未渲染会话视图');
  const toggle = cap.nodes.find((n) => n.props && n.props['data-gt'] === 'view-sessions');
  assert.ok(toggle, '顶栏缺少 data-gt="view-sessions" 开关');
  const sort = cap.nodes.find((n) => n.props && n.props['data-gt'] === 'sessions-sort');
  assert.ok(sort, '会话视图缺少 data-gt="sessions-sort" 排序控件');
  const rows = cap.nodes.filter((n) => n.props && n.props['data-session']);
  assert.equal(rows.length, 2, '应画出 2 个会话行，实际 ' + rows.length);
  const texts = cap.text.join(' ');
  assert.ok(texts.indexOf('很烧的老会话') >= 0, '会话标题没渲染出来');
  assert.ok(texts.indexOf('显示 2 / 共 2 个') >= 0, '缺少「显示 N / 共 N 个」计数');
});

/* 87. 渲染 smoke：会话视图打开时没有事件树行（证明没渲染事件树） */
testExtra('渲染 smoke 会话视图没有事件树行', () => {
  const cap = smokeResult && smokeResult.sessionsCapture;
  assert.ok(cap, 'smoke 未渲染会话视图');
  const treeRows = cap.nodes.filter((n) => typeof n.props.className === 'string'
    && n.props.className.split(' ').indexOf('gt-row') >= 0);
  assert.equal(treeRows.length, 0, '会话视图不该渲染 .gt-row，实际 ' + treeRows.length);
  const canvas = cap.nodes.find((n) => n.props && n.props.role === 'tree');
  assert.equal(canvas, undefined, '会话视图不该渲染事件树画布');
});

/* ===== 88–101：「只显示最近 N 个子代理」视图（显示层后置过滤） ===== */
const RECENT = X.RECENT_LANE_LIMIT;
assert.equal(RECENT, 6, 'RECENT_LANE_LIMIT 应为 6');

/** 造一条泳道（字段形状与 buildRelayTree 产出一致）。 */
function recentLane(index, opts) {
  const o = opts || {};
  return {
    index: index,
    id: o.id || 'lane-' + index,
    label: o.label || ('子代理 #' + index),
    color: '#8B5CF6',
    parentLane: 0,
    active: o.active === true,
    startRowId: null,
    endRowId: null,
    forkRowId: null,
    lastRowId: null,
    startMs: o.startMs === undefined ? null : o.startMs,
    endMs: o.endMs === undefined ? null : o.endMs,
  };
}

/** 主会话 + subCount 条子代理泳道；每条子泳道 2 行，主泳道穿插 1 行。 */
function recentFixture(subCount, activeIndex) {
  const lanes = [recentLane(0, { id: 'main', label: '主会话', startMs: 0, endMs: 9e9 })];
  for (let i = 1; i <= subCount; i += 1) {
    lanes.push(recentLane(i, { startMs: 900 + i * 100, endMs: 1000 + i * 100, active: i === activeIndex }));
  }
  const rows = [];
  const push = (lane, title) => {
    rows.push({
      id: 'r' + rows.length, index: rows.length, lane: lane, title: title, sortTime: rows.length * 10,
      glyph: 'tool', detail: '', name: '', isError: false, running: false,
      callId: '', appColor: '', appGlyph: '',
    });
  };
  push(0, 'main-1');
  for (let i = 1; i <= subCount; i += 1) {
    push(i, 'sub' + i + '-a');
    push(0, 'main-' + (i + 1));
    push(i, 'sub' + i + '-b');
  }
  return { rows: rows, lanes: lanes };
}

/* 88. 主会话泳道永远保留（且仍是第 0 条） */
testExtra('recentLanesFilter 保留主会话泳道', () => {
  const f = recentFixture(12);
  const r = X.recentLanesFilter(f.rows, f.lanes, 6);
  assert.equal(r.lanes[0].id, 'main', '第一条必须仍是主会话');
  assert.equal(r.lanes[0].index, 0, '主会话 index 应为 0');
  assert.equal(r.lanes[0].label, '主会话', '主会话 label 应原样保留');
});

/* 89. 12 条子泳道 + limit 6 → 主 + 6 */
testExtra('recentLanesFilter 12 子泳道只留 6', () => {
  const f = recentFixture(12);
  const r = X.recentLanesFilter(f.rows, f.lanes, 6);
  assert.equal(r.lanes.length, 7, '应是主 + 6 条子泳道，实际 ' + r.lanes.length);
  assert.equal(r.hiddenLanes, 6, 'hiddenLanes 应为 6，实际 ' + r.hiddenLanes);
});

/* 90. active 优先：最老但还在跑的泳道必须入选 */
testExtra('recentLanesFilter active 优先入选', () => {
  const f = recentFixture(7, 1); // 1 号 endMs 最小（1100）但 active
  const r = X.recentLanesFilter(f.rows, f.lanes, 6);
  assert.ok(r.lanes.some((lane) => lane.id === 'lane-1'), 'active 的老泳道必须入选');
  assert.ok(!r.lanes.some((lane) => lane.id === 'lane-2'), '被挤掉的应是 endMs 最小的 inactive 泳道');
  assert.equal(r.hiddenLanes, 1);
});

/* 91. 其余按 endMs 降序入选 */
testExtra('recentLanesFilter 其余按 endMs 降序入选', () => {
  const f = recentFixture(7);
  const r = X.recentLanesFilter(f.rows, f.lanes, 6);
  assert.deepEqual(r.lanes.map((lane) => lane.id),
    ['main', 'lane-2', 'lane-3', 'lane-4', 'lane-5', 'lane-6', 'lane-7'],
    '应保留最近结束的 6 条，实际 ' + r.lanes.map((lane) => lane.id).join(','));
});

/* 92. 重编号：泳道与行的 index 都连续 */
testExtra('recentLanesFilter 重编号后 index 连续', () => {
  const f = recentFixture(12);
  const r = X.recentLanesFilter(f.rows, f.lanes, 6);
  r.lanes.forEach((lane, i) => assert.equal(lane.index, i, '第 ' + i + ' 条泳道 index 应为 ' + i));
  r.rows.forEach((row, i) => assert.equal(row.index, i, '第 ' + i + ' 行 index 应为 ' + i));
});

/* 93. 行的 lane 被重映射 */
testExtra('recentLanesFilter 行的 lane 被重映射', () => {
  const f = recentFixture(12);
  const r = X.recentLanesFilter(f.rows, f.lanes, 6);
  const byTitle = new Map(r.rows.map((row) => [row.title, row]));
  assert.equal(byTitle.get('sub12-a').lane, 6, '原 lane 12 应映射成 6');
  assert.equal(byTitle.get('sub7-b').lane, 1, '原 lane 7 应映射成 1');
  assert.equal(byTitle.get('main-1').lane, 0, '主会话行仍是 0');
});

/* 94. 被隐藏泳道的行全部不出现 */
testExtra('recentLanesFilter 被隐藏泳道的行全部不出现', () => {
  const f = recentFixture(12);
  const r = X.recentLanesFilter(f.rows, f.lanes, 6);
  const titles = r.rows.map((row) => row.title);
  for (let i = 1; i <= 6; i += 1) {
    assert.equal(titles.indexOf('sub' + i + '-a'), -1, '被隐藏泳道 sub' + i + '-a 不该出现');
    assert.equal(titles.indexOf('sub' + i + '-b'), -1, '被隐藏泳道 sub' + i + '-b 不该出现');
  }
  assert.equal(titles.filter((t) => t.indexOf('main-') === 0).length, 13, '主泳道 13 行应全部保留');
});

/* 95. hiddenRows 数字正确 */
testExtra('recentLanesFilter hiddenRows 数字正确', () => {
  const f = recentFixture(12);
  const r = X.recentLanesFilter(f.rows, f.lanes, 6);
  assert.equal(r.hiddenRows, 12, '6 条被隐藏泳道 × 2 行 = 12，实际 ' + r.hiddenRows);
  assert.equal(r.rows.length + r.hiddenRows, f.rows.length, '保留 + 隐藏应等于原行数');
});

/* 96. 不修改入参 */
testExtra('recentLanesFilter 不修改入参', () => {
  const f = recentFixture(12);
  const rowsSnap = JSON.stringify(f.rows);
  const lanesSnap = JSON.stringify(f.lanes);
  const r = X.recentLanesFilter(f.rows, f.lanes, 6);
  assert.equal(JSON.stringify(f.rows), rowsSnap, 'rows 入参被改了');
  assert.equal(JSON.stringify(f.lanes), lanesSnap, 'lanes 入参被改了');
  assert.notEqual(r.rows, f.rows, '应返回新的 rows 数组');
  assert.notEqual(r.lanes, f.lanes, '应返回新的 lanes 数组');
  assert.notEqual(r.rows[0], f.rows[0], '行应是新对象');
  assert.notEqual(r.lanes[1], f.lanes[1], '泳道应是新对象');
});

/* 97. 装得下就原样返回 */
testExtra('recentLanesFilter 装得下就不裁', () => {
  const f = recentFixture(6); // 主 + 6 = limit + 1
  const r = X.recentLanesFilter(f.rows, f.lanes, 6);
  assert.equal(r.hiddenLanes, 0, 'hiddenLanes 应为 0');
  assert.equal(r.hiddenRows, 0, 'hiddenRows 应为 0');
  assert.equal(r.lanes.length, f.lanes.length);
  assert.equal(r.rows.length, f.rows.length);
  assert.deepEqual(r.lanes.map((lane) => lane.index), f.lanes.map((lane) => lane.index));
  assert.notEqual(r.lanes, f.lanes, '仍应返回新数组');
  const onlyMain = X.recentLanesFilter([], [f.lanes[0]], 6);
  assert.equal(onlyMain.hiddenLanes, 0);
  assert.equal(onlyMain.lanes.length, 1);
});

/* 98. limit 非法按 6 处理 */
testExtra('recentLanesFilter limit 非法按 6 处理', () => {
  const f = recentFixture(12);
  [0, -1, NaN, '6', null, undefined, Infinity].forEach((bad) => {
    assert.doesNotThrow(() => X.recentLanesFilter(f.rows, f.lanes, bad));
    const r = X.recentLanesFilter(f.rows, f.lanes, bad);
    assert.equal(r.lanes.length, 7, 'limit=' + String(bad) + ' 应按 6 处理，实际 ' + r.lanes.length);
    assert.equal(r.hiddenLanes, 6, 'limit=' + String(bad) + ' 应隐藏 6 条');
  });
});

/* 99. 空 / 坏输入安全返回 */
testExtra('recentLanesFilter 空输入安全返回', () => {
  assert.deepEqual(X.recentLanesFilter([], [], 6), { rows: [], lanes: [], hiddenLanes: 0, hiddenRows: 0 });
  assert.deepEqual(X.recentLanesFilter(null, null, 6), { rows: [], lanes: [], hiddenLanes: 0, hiddenRows: 0 });
  assert.doesNotThrow(() => X.recentLanesFilter(undefined, undefined, 6));
});

/* 100. recentSummary：有隐藏才有文案 */
testExtra('recentSummary 有隐藏才有文案', () => {
  assert.equal(X.recentSummary([], 0, 'zh'), '', '没有隐藏时应返回空串');
  assert.equal(X.recentSummary([], 0, 'en'), '');
  const zh = X.recentSummary([], 3, 'zh');
  assert.ok(zh.indexOf('6') >= 0, '文案应含 limit 6，实际 ' + zh);
  assert.ok(zh.indexOf('3') >= 0, '文案应含隐藏数 3，实际 ' + zh);
  const en = X.recentSummary([], 2, 'en');
  assert.ok(en.indexOf('6') >= 0 && en.indexOf('2') >= 0, '英文文案缺数字，实际 ' + en);
});

/* 101. 渲染 smoke：打开开关后说明条出现、泳道卡片 = 过滤后数量、lastDiag 同步 */
testExtra('渲染 smoke 最近 N 个子代理视图', () => {
  const cap = smokeResult && smokeResult.recentCapture;
  assert.ok(cap, 'smoke 未渲染最近 N 个子代理视图');
  const note = cap.nodes.find((n) => n.props && n.props['data-gt'] === 'recent-note');
  assert.ok(note, '缺少 data-gt="recent-note" 说明条');
  assert.equal(note.props.role, 'status', '说明条应有 role="status"');
  const cards = cap.nodes.filter((n) => n.props && n.props['data-lane'] !== undefined);
  assert.equal(cards.length, 7, '泳道卡片应是主会话 + 6 条子代理，实际 ' + cards.length);
  const toggle = cap.nodes.find((n) => n.props && n.props['data-gt'] === 'recent-only');
  assert.ok(toggle, '顶栏缺少 data-gt="recent-only" 开关');
  assert.equal(toggle.props['aria-pressed'], 'true', '打开时 aria-pressed 应为 true');
  const text = cap.text.join(' ');
  assert.ok(text.indexOf('最近 6 个') >= 0, '开关文案缺失');
  assert.ok(text.indexOf('还有 2 个未显示') >= 0, '说明条没写清隐藏了 2 个');
  const diag = smokeResult.recentDiag;
  assert.ok(diag, 'lastDiag 未写入');
  assert.equal(diag.recentOnly, true, 'lastDiag.recentOnly 应为 true');
  assert.equal(diag.lanesShown, 7, 'lastDiag.lanesShown 应为 7');
  assert.equal(diag.lanesHidden, 2, 'lastDiag.lanesHidden 应为 2');
  // 默认关闭：普通会话（没开 recentOnly）不该出现说明条，也不能有裁掉的泳道
  const plainNotes = smokeResult.plainCapture.nodes.filter((n) => n.props && n.props['data-gt'] === 'recent-note');
  assert.equal(plainNotes.length, 0, '默认关闭时不应出现 data-gt="recent-note"');
  assert.equal(smokeResult.plainCapture.nodes.filter((n) => n.props && n.props['data-lane'] !== undefined).length, 1,
    '默认关闭时应画出全部泳道（普通会话只有主会话 1 条）');
});

/* ===== 102–108：burn=null 是「未统计」，不是 0 分 ===== */

/* 102. burnLevel(null) → 'none'（新档位） */
testExtra('burnLevel null 返回 none', () => {
  assert.equal(X.burnLevel(null), 'none', 'null 应是未统计档，不能落回 low');
});

/* 103. 真算出来的 0 分仍是 low（不能被 null 分支吃掉） */
testExtra('burnLevel 0 仍是 low', () => {
  assert.equal(X.burnLevel(0), 'low');
  assert.equal(X.burnLevel(0.5), 'low');
});

/* 104. undefined / NaN / 字符串一律 none（不是有限数字就是没算出来） */
testExtra('burnLevel undefined 返回 none', () => {
  assert.equal(X.burnLevel(undefined), 'none');
  assert.equal(X.burnLevel(NaN), 'none');
  assert.equal(X.burnLevel('50'), 'none');
  assert.equal(X.burnLevel(Infinity), 'none');
});

/* 105. 100 分回归 high */
testExtra('burnLevel 100 仍是 high', () => {
  assert.equal(X.burnLevel(100), 'high');
});

/* 106. burn 降序：null 排末尾 */
testExtra('sortSessions burn desc null 排末尾', () => {
  const list = [
    { id: 'nil', burn: null },
    { id: 'high', burn: 100 },
    { id: 'low', burn: 5 },
  ];
  assert.deepEqual(X.sortSessions(list, 'burn', 'desc').map((s) => s.id), ['high', 'low', 'nil']);
});

/* 107. burn 升序：null 仍排末尾（关键反例：不许因为 asc 就把 null 当 0 顶到前面） */
testExtra('sortSessions burn asc null 仍排末尾', () => {
  const list = [
    { id: 'nil', burn: null },
    { id: 'high', burn: 100 },
    { id: 'low', burn: 5 },
  ];
  assert.deepEqual(X.sortSessions(list, 'burn', 'asc').map((s) => s.id), ['low', 'high', 'nil']);
});

/* 108. 渲染 smoke：burn=null 的行不出现 0 分、显示「未统计」、排末尾 */
testExtra('渲染 smoke burn=null 显示未统计', () => {
  const cap = smokeResult && smokeResult.sessionsNullCapture;
  assert.ok(cap, 'smoke 未渲染 burn=null 的会话视图');
  const rows = cap.nodes.filter((n) => n.props && n.props['data-session']);
  assert.equal(rows.length, 2, '应画出 2 个会话行，实际 ' + rows.length);
  assert.equal(rows[1].props['data-session'], 'sess-burn-null', 'burn=null 的行应排在末尾');
  const row = rows.find((n) => n.props['data-session'] === 'sess-burn-null');
  const kids = Array.isArray(row.props.children) ? row.props.children : [row.props.children];
  const score = kids.find((c) => c && c.props && c.props.className === 'gt-session-score');
  assert.ok(score, '缺少分数格');
  assert.equal(score.props.children, '未统计', '应显示「未统计」，实际 ' + score.props.children);
  assert.notEqual(String(score.props.children), '0', 'burn=null 不许画成 0 分');
  const bar = kids.find((c) => c && c.props && c.props.className === 'gt-session-bar');
  assert.ok(bar, '缺少色条占位');
  assert.equal(bar.props['data-level'], 'none', 'burn=null 的色条 data-level 应为 none');
  assert.equal(bar.props.children, null, '未统计不该画分色条填充');
  const text = cap.text.join(' ');
  assert.ok(text.indexOf('未统计') >= 0, '页面文本缺少「未统计」');
  assert.ok(text.indexOf('其中 1 个未统计') >= 0, '计数旁缺少「其中 1 个未统计」');
  // 真的算出来的 0 分仍走 low 档（渲染路径没有被 null 分支带偏）
  assert.equal(X.burnLevel(0), 'low');
  assert.equal(X.STRINGS.en.sessionsUncounted, 'not measured', 'en 文案缺失');
  assert.equal(X.STRINGS.zh.sessionsUncountedNote, '其中 {n} 个未统计', 'zh 说明文案缺失');
});

/* 109. formatTokens：中文大数用「万」（61359 → 6.1 万） */
testExtra('formatTokens zh 大数用万', () => {
  assert.equal(X.formatTokens(61359, 'zh'), '6.1 万');
  assert.ok(X.formatTokens(61359, 'zh').indexOf('万') >= 0, 'zh 应含「万」');
  assert.equal(X.formatTokens(72674, 'zh'), '7.3 万');
});

/* 110. formatTokens：英文大数用 k（61359 → 61.4k） */
testExtra('formatTokens en 大数用 k', () => {
  assert.equal(X.formatTokens(61359, 'en'), '61.4k');
  assert.equal(X.formatTokens(72674, 'en'), '72.7k');
  assert.equal(X.formatTokens(3883428, 'en'), '3.9M');
  assert.equal(X.formatTokens(3883428, 'zh'), '388.3 万');
});

/* 111. formatTokens：小于 1 万不缩写，保留千分位（8747 → 8,747） */
testExtra('formatTokens 小于一万保留千分位', () => {
  assert.equal(X.formatTokens(8747, 'zh'), '8,747');
  assert.equal(X.formatTokens(8747, 'en'), '8,747');
  assert.equal(X.formatTokens(999, 'zh'), '999');
  assert.equal(X.formatTokens(1000, 'zh'), '1,000');
});

/* 112. formatTokens：非数字 / 空串 / undefined / NaN → 空串（调用方据此不显示） */
testExtra('formatTokens 非法输入返回空串', () => {
  assert.equal(X.formatTokens(null, 'zh'), '');
  assert.equal(X.formatTokens('', 'zh'), '');
  assert.equal(X.formatTokens(undefined, 'zh'), '');
  assert.equal(X.formatTokens(NaN, 'zh'), '');
  assert.equal(X.formatTokens('61359', 'zh'), '');
});

/* 113. formatTokens：0 / 负数不是有效代价，别显示「0 tokens」 */
testExtra('formatTokens 0 与负数返回空串', () => {
  assert.equal(X.formatTokens(0, 'zh'), '');
  assert.equal(X.formatTokens(-5, 'zh'), '');
  assert.equal(X.formatTokens(0, 'en'), '');
});

/* 114. 渲染 smoke：带 tokens 的 compaction 节点 → 该行文本含「6.1 万」 */
testExtra('渲染 smoke compaction 行显示切掉的 token', () => {
  const cap = smokeResult && smokeResult.compactCostCapture;
  assert.ok(cap, 'smoke 未渲染带 tokens 的压缩会话');
  const text = cap.text.join(' ');
  assert.ok(text.indexOf('6.1 万') >= 0, '压缩行没显示 token 代价，实际: ' + text.slice(0, 200));
  assert.ok(text.indexOf('压缩上下文 · 切掉 6.1 万 tokens') >= 0, '压缩行标题不合契约，实际: ' + text.slice(0, 200));
});

/* 115. 渲染 smoke：不带 tokens 的 compaction 节点 → 不崩、不显示空白 tokens、退回旧文案 */
testExtra('渲染 smoke 无 tokens 的压缩行退回旧文案', () => {
  const cap = smokeResult && smokeResult.compactCapture;
  assert.ok(cap, 'smoke 未渲染压缩会话');
  const text = cap.text.join(' ');
  assert.ok(text.indexOf('压缩上下文') >= 0, '缺少旧文案「压缩上下文」');
  assert.equal(text.indexOf('切掉'), -1, '没有 tokens 时不许出现「切掉」');
  assert.equal(text.indexOf('tokens'), -1, '没有 tokens 时不许显示空白 tokens');
  assert.equal(cap.nodes.filter((n) => n.props && n.props['data-gt'] === 'compact-tokens').length, 0,
    '没有数据时底部不许出现压缩代价（不许显示 0）');
});

/* 116. 渲染 smoke：turn-end + completed → 不产生额外行（断言行数） */
testExtra('渲染 smoke turn-end completed 不产生行', () => {
  const cap = smokeResult && smokeResult.compactCostCapture;
  assert.ok(cap, 'smoke 未渲染 turn-end 会话');
  const rows = cap.nodes.filter((n) => n.props && n.props.role === 'treeitem').length;
  assert.equal(rows, smokeResult.compactCostRowsWithoutTurnEnd + 1,
    'completed 不该落行、interrupted 应落 1 行：实渲染 ' + rows
    + ' / 去掉 turn-end 后 ' + smokeResult.compactCostRowsWithoutTurnEnd);
});

/* 117. 渲染 smoke：turn-end + interrupted → 一行错误行，且错误导航数到 1/1 */
testExtra('渲染 smoke turn-end interrupted 落错误行', () => {
  const cap = smokeResult && smokeResult.compactCostCapture;
  assert.ok(cap, 'smoke 未渲染 turn-end 会话');
  const text = cap.text.join(' ');
  assert.ok(text.indexOf('本轮中断') >= 0, '缺少「本轮中断」行，实际: ' + text.slice(0, 200));
  assert.ok(text.indexOf('错误 1/1') >= 0, '中断行没进错误导航，实际: ' + text.slice(0, 240));
});

/* 118. lastDiag.compactTokens 等于窗口内 compaction 的 tokens 之和 */
testExtra('lastDiag.compactTokens 等于压缩 token 之和', () => {
  const d = smokeResult && smokeResult.compactCostDiag;
  assert.ok(d, 'lastDiag 未写入');
  assert.equal(d.compactTokens, 61359, '实际 compactTokens=' + (d && d.compactTokens));
});

/* 119. 渲染 smoke：底部图例条追加「压缩共切掉 6.1 万 tokens」 */
testExtra('渲染 smoke 底部显示压缩总代价', () => {
  const cap = smokeResult && smokeResult.compactCostCapture;
  assert.ok(cap, 'smoke 未渲染带 tokens 的压缩会话');
  const el = cap.nodes.find((n) => n.props && n.props['data-gt'] === 'compact-tokens');
  assert.ok(el, '底部缺少 data-gt="compact-tokens"');
  const kids = Array.isArray(el.props.children) ? el.props.children : [el.props.children];
  const line = kids.join(' ');
  assert.ok(line.indexOf('压缩共切掉 6.1 万 tokens') >= 0, '文案不合契约: ' + line);
});

/* 120. compaction 行 detail 带条数区间；老 Host（无 tokens/range）逐字退回旧文案 */
testExtra('compaction 行 detail 带条数区间且老 Host 原样退回', () => {
  const tree = X.buildRelayTree([
    { kind: 'compaction', seq: 2, time: 2000, tokens: 61359, rangeStart: 9, rangeEnd: 284 },
  ], [], [], null, [], 'zh');
  const row = tree.rows[0];
  assert.equal(row.glyph, 'wait', '分类必须仍是 wait（灰圈不动光束/图例）');
  assert.equal(row.title, '压缩上下文 · 切掉 6.1 万 tokens');
  assert.ok(row.detail.indexOf('第 9–284 条') >= 0, 'detail 缺条数区间: ' + row.detail);
  assert.equal(tree.compactTokens, 61359);
  // 老版本 Host：只写 kind/seq/time —— 必须与改动前逐字一致
  const legacy = X.buildRelayTree([{ kind: 'compaction', seq: 1, time: 1000 }], [], [], null, [], 'zh');
  assert.equal(legacy.rows[0].title, '压缩上下文');
  assert.equal(legacy.rows[0].detail, '压缩历史消息');
  assert.equal(legacy.rows[0].glyph, 'wait');
  assert.equal(legacy.compactTokens, 0);
  // 只有一端区间时不写半个区间
  const half = X.buildRelayTree([{ kind: 'compaction', seq: 1, time: 1, rangeStart: 9 }], [], [], null, [], 'zh');
  assert.equal(half.rows[0].detail, '压缩历史消息');
});

/* 121. compaction 行 en 文案（61.4k / records） */
testExtra('compaction 行 en 文案', () => {
  const tree = X.buildRelayTree([
    { kind: 'compaction', seq: 1, time: 1000, tokens: 61359, rangeStart: 9, rangeEnd: 284 },
  ], [], [], null, [], 'en');
  assert.equal(tree.rows[0].title, 'Context compacted · 61.4k tokens');
  assert.ok(tree.rows[0].detail.indexOf('records 9–284') >= 0, 'en detail: ' + tree.rows[0].detail);
});

/* 122. turn-end：aborted 文案 + 都分类成 error（错误导航能取到）；completed 不落行 */
testExtra('turn-end 文案与 error 分类', () => {
  const zh = X.buildRelayTree([{ kind: 'turn-end', seq: 1, time: 1000, turn: 1, reason: 'aborted' }], [], [], null, [], 'zh');
  assert.equal(zh.rows.length, 1, 'aborted 应落 1 行');
  assert.equal(zh.rows[0].title, '本轮中止');
  assert.equal(zh.rows[0].glyph, 'error');
  assert.equal(zh.rows[0].isError, true);
  assert.deepEqual(X.navRows(zh.rows, 'error'), [0], '中断行必须能被错误导航取到');
  const en = X.buildRelayTree([{ kind: 'turn-end', seq: 1, time: 1000, turn: 1, reason: 'interrupted' }], [], [], null, [], 'en');
  assert.equal(en.rows[0].title, 'Turn interrupted');
  assert.deepEqual(X.navRows(en.rows, 'error'), [0]);
  const done = X.buildRelayTree([{ kind: 'turn-end', seq: 1, time: 1000, turn: 1, reason: 'completed' }], [], [], null, [], 'zh');
  assert.equal(done.rows.length, 0, 'completed 不许落行');
  // 缺 reason（老 Host / 残缺数据）同样不落行
  const bare = X.buildRelayTree([{ kind: 'turn-end', seq: 1, time: 1000, turn: 1 }], [], [], null, [], 'zh');
  assert.equal(bare.rows.length, 0, '缺 reason 时不许凭空落行');
});

/* 123. turn-end 的第四种 reason：'error'（真实数据里存在，早期版本会静默丢弃） */
testExtra('turn-end reason=error 不能静默丢弃', () => {
  const zh = X.buildRelayTree([{ kind: 'turn-end', seq: 1, time: 1000, turn: 1, reason: 'error' }], [], [], null, [], 'zh');
  assert.equal(zh.rows.length, 1, 'reason=error 必须落 1 行（早期版本会静默丢掉）');
  assert.equal(zh.rows[0].title, '本轮出错');
  assert.equal(zh.rows[0].glyph, 'error');
  assert.equal(zh.rows[0].isError, true);
  assert.deepEqual(X.navRows(zh.rows, 'error'), [0], '出错行必须能被错误导航取到');
  const en = X.buildRelayTree([{ kind: 'turn-end', seq: 1, time: 1000, turn: 1, reason: 'error' }], [], [], null, [], 'en');
  assert.equal(en.rows[0].title, 'Turn errored');
  // 三档文案互不相同：error / interrupted / aborted 不能混用同一个
  const titles = new Set(['error', 'interrupted', 'aborted'].map((r) =>
    X.buildRelayTree([{ kind: 'turn-end', seq: 1, time: 1000, turn: 1, reason: r }], [], [], null, [], 'zh').rows[0].title));
  assert.equal(titles.size, 3, '三种异常收尾的文案必须互不相同');
});

/* 124. compactionRhythm([])：空输入 → count 0 / unknown / ratio null（不下判断） */
testExtra('compactionRhythm 空输入不下判断', () => {
  const h = X.compactionRhythm([]);
  assert.equal(h.count, 0);
  assert.equal(h.trend, 'unknown');
  assert.equal(h.ratio, null);
  assert.equal(h.firstAvg, null);
  assert.equal(h.secondAvg, null);
  // 非数组（老 Host 字段缺失 / 脏数据）同样不许抛
  const bare = X.compactionRhythm(null);
  assert.equal(bare.count, 0);
  assert.equal(bare.trend, 'unknown');
});

/* 125. 5 个 seq（样本不足）：必须是 unknown，不许给出 accelerating / steady 判断 */
testExtra('compactionRhythm 5 次压缩样本不足', () => {
  const h = X.compactionRhythm([10, 20, 30, 40, 50]);
  assert.equal(h.count, 5);
  assert.equal(h.trend, 'unknown', '样本不足时不许下判断，实际 ' + h.trend);
  assert.equal(h.ratio, null);
});

/* 126. 恰好 6 个 seq：有判断（不再是 unknown） */
testExtra('compactionRhythm 恰好 6 次开始判断', () => {
  const h = X.compactionRhythm([10, 20, 30, 40, 50, 60]);
  assert.equal(h.count, 6);
  assert.ok(h.trend === 'accelerating' || h.trend === 'steady' || h.trend === 'slowing',
    '6 次压缩必须有明确趋势，实际 ' + h.trend);
  assert.equal(h.trend, 'steady', '等间隔应为 steady，实际 ' + h.trend);
  assert.equal(h.ratio, 1);
});

/* 127. 等间隔 → steady、ratio 1（11 个 seq，间隔恒为 10） */
testExtra('compactionRhythm 等间隔判稳定', () => {
  const h = X.compactionRhythm([10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
  assert.equal(h.count, 10);
  assert.equal(h.trend, 'steady');
  assert.equal(h.ratio, 1);
  assert.equal(h.firstAvg, 10);
  assert.equal(h.secondAvg, 10);
});

/* 128. 间隔递减（前 4 段 20、后 4 段 10）→ accelerating、ratio 2
 * 注：brief 里给的样本 [10..90,104] 最后一段是 14（间隔在**变大**），按冻结算法是 steady，
 * 与「断言 accelerating」自相矛盾；这里换成真正在加速的样本，阈值一个字没改。 */
testExtra('compactionRhythm 间隔递减判加速', () => {
  const h = X.compactionRhythm([10, 30, 50, 70, 90, 100, 110, 120, 130]);
  assert.equal(h.trend, 'accelerating', '实际 trend=' + h.trend + ' ratio=' + h.ratio);
  assert.equal(h.ratio, 2, 'ratio 应为 2，实际 ' + h.ratio);
  assert.equal(h.firstAvg, 20);
  assert.equal(h.secondAvg, 10);
  // 上屏文案必须与冻结契约逐字一致（zh/en 各一条，键集相等有 1 号用例把关）
  assert.equal(X.compactionRhythmText(h, 'zh'), '压缩在加速（间隔 20 → 10 条）');
  assert.equal(X.compactionRhythmText(h, 'en'), 'compaction accelerating (20 → 10)');
});

/* 129. 间隔递增 → slowing（前半段 ~10、后半段 ~18） */
testExtra('compactionRhythm 间隔递增判变慢', () => {
  const h = X.compactionRhythm([10, 20, 30, 40, 50, 60, 80, 100, 120, 140]);
  assert.equal(h.trend, 'slowing', '实际 trend=' + h.trend + ' ratio=' + h.ratio);
  assert.equal(h.ratio, 0.6, 'ratio 应为 0.6，实际 ' + h.ratio);
  assert.equal(h.firstAvg, 10);
  assert.equal(h.secondAvg, 18);
  assert.equal(X.compactionRhythmText(h, 'zh'), '压缩在变慢（间隔 10 → 18 条）');
  assert.equal(X.compactionRhythmText(h, 'en'), 'compaction slowing (10 → 18)');
});

/* 130. ratio 保留 1 位小数（1.0 这种形状，不是长浮点） */
testExtra('compactionRhythm ratio 只留一位小数', () => {
  const even = X.compactionRhythm([10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
  assert.equal(String(even.ratio), '1', 'ratio 形状不对: ' + String(even.ratio));
  const slow = X.compactionRhythm([10, 20, 30, 40, 50, 60, 80, 100, 120, 140]);
  assert.equal(String(slow.ratio), '0.6');
  const acc = X.compactionRhythm([10, 30, 50, 70, 90, 100, 110, 120, 130]);
  assert.equal(String(acc.ratio), '2');
  ['1', '0.6', '2'].forEach((form) => {
    const decimals = form.indexOf('.') >= 0 ? form.split('.')[1].length : 0;
    assert.ok(decimals <= 1, 'ratio 小数位超过 1: ' + form);
  });
});

/* 131. 乱序输入先排序：不崩，且与升序输入逐字段一致（负间隔会让 trend 乱判） */
testExtra('compactionRhythm 乱序输入先排序', () => {
  const small = X.compactionRhythm([50, 10, 30]);
  assert.equal(small.count, 3, '乱序 3 个应去重计数为 3');
  assert.equal(small.trend, 'unknown');
  const unsorted = X.compactionRhythm([130, 10, 30, 50, 70, 90, 100, 110, 120]);
  const sorted = X.compactionRhythm([10, 30, 50, 70, 90, 100, 110, 120, 130]);
  assert.deepEqual(unsorted, sorted, '乱序结果必须与升序一致');
  assert.equal(unsorted.trend, 'accelerating');
});

/* 132. 重复 seq 去重：不产生 0 间隔，也不把「同一次压缩」数两次 */
testExtra('compactionRhythm 重复 seq 去重', () => {
  const dup = X.compactionRhythm([10, 10, 20, 20, 30]);
  assert.equal(dup.count, 3, 'count 应是去重后的次数，实际 ' + dup.count);
  assert.equal(dup.trend, 'unknown');
  const many = X.compactionRhythm([10, 10, 20, 20, 30, 30, 40, 40, 50, 50, 60, 60]);
  assert.equal(many.count, 6, '去重后应是 6 次，实际 ' + many.count);
  assert.equal(many.trend, 'steady', '0 间隔若混进来会判成加速，实际 ' + many.trend);
  assert.equal(many.ratio, 1);
});

/* 133. 只有 2 个 seq：间隔只有 1 个，样本不足 → unknown */
testExtra('compactionRhythm 两个 seq 样本不足', () => {
  const h = X.compactionRhythm([10, 50]);
  assert.equal(h.count, 2);
  assert.equal(h.trend, 'unknown');
  assert.equal(h.ratio, null);
});

/* 134. 渲染 smoke：10 个等间隔 compaction → 底部出现 compact-rhythm 且文案含「稳定」 */
testExtra('渲染 smoke 压缩节奏稳定', () => {
  const cap = smokeResult && smokeResult.rhythmCapture;
  assert.ok(cap, 'smoke 未渲染 10 个等间隔压缩的会话');
  const el = cap.nodes.find((n) => n.props && n.props['data-gt'] === 'compact-rhythm');
  assert.ok(el, '底部缺少 data-gt="compact-rhythm"');
  const kids = Array.isArray(el.props.children) ? el.props.children : [el.props.children];
  const line = kids.join(' ');
  assert.ok(line.indexOf('稳定') >= 0, '文案不含「稳定」: ' + line);
  assert.equal(line, '压缩节奏稳定（平均每 10 条）', '文案不合契约: ' + line);
  // 火花线：每次压缩一个 rect，且整块对读屏隐藏
  const spark = cap.nodes.find((n) => n.props && n.props['data-gt'] === 'compact-spark');
  assert.ok(spark, '底部缺少火花线 compact-spark');
  assert.equal(spark.props['aria-hidden'], 'true', '火花线必须 aria-hidden（纯装饰）');
  const sparkKids = Array.isArray(spark.props.children) ? spark.props.children : [spark.props.children];
  const bars = sparkKids.filter((k) => k && k.type === 'rect');
  assert.equal(bars.length, 10, '火花线应有 10 根竖条，实际 ' + bars.length);
  // 几何：x 随 seq 递增且落在 120px 内；高度按 tokens 归一化（最大那次顶满 16px，最小 2px）
  const xs = bars.map((k) => k.props.x);
  for (let i = 1; i < xs.length; i += 1) {
    assert.ok(xs[i] > xs[i - 1], '竖条 x 必须随 seq 递增: ' + xs.join(','));
  }
  assert.ok(xs[0] >= 0 && xs[xs.length - 1] <= 118, '竖条 x 超出 120px: ' + xs.join(','));
  const hs = bars.map((k) => k.props.height);
  assert.ok(hs.every((v) => v >= 2), '最小高度不得低于 2px: ' + hs.join(','));
  assert.equal(hs[hs.length - 1], 16, 'tokens 最大的那次应顶满 16px，实际 ' + hs.join(','));
  assert.ok(hs[0] < hs[hs.length - 1], 'tokens 递增时高度应递增: ' + hs.join(','));
  // lastDiag 同步趋势（真实环境只能靠它确认底部那行为什么出现/不出现）
  const diag = smokeResult.rhythmDiag;
  assert.ok(diag, 'lastDiag 未写入');
  assert.equal(diag.compactTrend, 'steady', 'lastDiag.compactTrend 实际 ' + (diag && diag.compactTrend));
  // 向后兼容：老 Host 一个 tokens 都不带 → 趋势照算、火花线只剩等高细线（不编造高度）
  const legacyNodes = [];
  for (let i = 0; i < 6; i += 1) {
    legacyNodes.push({ kind: 'compaction', seq: 10 + i * 10, time: 1000 + i * 100 });
  }
  const legacyTree = X.buildRelayTree(legacyNodes, [], [], null, [], 'zh');
  assert.equal(legacyTree.compactionSeqs.length, 6, '没有 tokens 也要收 seq');
  assert.equal(legacyTree.compactTokens, 0);
  const legacyBars = X.rhythmBars(legacyTree.compactionMarks, 1, 60);
  assert.equal(legacyBars.length, 6);
  assert.ok(legacyBars.every((b) => b.h === 2), '无 tokens 时高度必须是 2px: '
    + legacyBars.map((b) => b.h).join(','));
  assert.equal(X.compactionRhythmText(X.compactionRhythm(legacyTree.compactionSeqs), 'zh'),
    '压缩节奏稳定（平均每 10 条）', '只有 seq 也要能正常显示节奏');
});

/* 135. 渲染 smoke：只有 3 个 compaction → 不出现 compact-rhythm（样本不足不显示占位） */
testExtra('渲染 smoke 样本不足不显示节奏', () => {
  const cap = smokeResult && smokeResult.rhythmFewCapture;
  assert.ok(cap, 'smoke 未渲染 3 个压缩的会话');
  const n = cap.nodes.filter((x) => x.props && x.props['data-gt'] === 'compact-rhythm').length;
  assert.equal(n, 0, '样本不足（3 次）时底部不许出现压缩节奏，实际 ' + n);
  const spark = cap.nodes.filter((x) => x.props && x.props['data-gt'] === 'compact-spark').length;
  assert.equal(spark, 0, '样本不足时火花线也不许出现，实际 ' + spark);
  assert.equal(cap.text.join(' ').indexOf('未知'), -1, '不许显示「未知」占位');
});


/* ================= 136–147：压缩有效性（failing / churning / healthy / steady） ================= */

/* 136. 空输入：不下判断、不可比 */
testExtra('compactionEffectiveness 空输入', () => {
  const e = X.compactionEffectiveness([], [], X.compactionRhythm([]));
  assert.equal(e.verdict, 'unknown');
  assert.equal(e.comparable, false);
  assert.equal(e.tokenRatio, null);
  assert.equal(e.firstTokens, null);
  assert.equal(e.secondTokens, null);
  assert.equal(X.compactionEffectText(e, 'zh'), '', '不可比时文案必须是空串');
});

/* 137. 5 次 start：样本不足 → unknown（不显示占位） */
testExtra('compactionEffectiveness 5 次样本不足', () => {
  const starts = [10, 20, 30, 40, 50];
  const e = X.compactionEffectiveness(starts, [1000, 1000, 1000, 1000, 1000], X.compactionRhythm(starts));
  assert.equal(e.verdict, 'unknown');
  assert.equal(e.comparable, false);
  assert.equal(e.successRate, 1);
  /* 上面这条只有 5 份 tokens → tokenRatio 恒 null，`startCount < 6` 这条闸门被
   * 「tokenRatio === null → unknown」那条分支遮住了（改成 < 5 也不红）。
   * 补一条「5 次 start + 6 份 tokens」：ratio 算得出来（会判 healthy），但样本不足必须仍是 unknown。 */
  const masked = X.compactionEffectiveness(starts, [1000, 1000, 1000, 1000, 1000, 1000], X.compactionRhythm(starts));
  assert.equal(masked.tokenRatio, 1, '5 次 start + 6 份 tokens：收益比算得出来，实际 ' + masked.tokenRatio);
  assert.equal(masked.verdict, 'unknown',
    'startCount < 6 必须 unknown（不许被后面的 tokenRatio 分支绕过去），实际 ' + masked.verdict);
  assert.equal(masked.comparable, false);
});

/* 138. 6 次 start + 后半略降（0.9）：steady。
 * 注：brief 里写「6 个相同 tokens → steady」，但合同第 4 条是 tokenRatio >= 1.0 → healthy，
 * 两半完全相等时 ratio 恰好 1 → 按冻结算法属于 healthy；这里改用真正持平的样本，阈值一个字没改。 */
testExtra('compactionEffectiveness 收益持平判稳定', () => {
  const starts = [10, 20, 30, 40, 50, 60];
  const e = X.compactionEffectiveness(starts, [2000, 2000, 1900, 1800, 1700, 1600], X.compactionRhythm(starts));
  assert.equal(e.tokenRatio, 0.9, '实际 ratio=' + e.tokenRatio);
  assert.equal(e.verdict, 'steady', '实际 verdict=' + e.verdict);
  assert.equal(e.comparable, true);
  assert.equal(X.compactionEffectText(e, 'zh'), '压缩收益持平');
  assert.equal(X.compactionEffectText(e, 'en'), 'compaction yield steady');
  // 合同原文：两半相等（ratio 恰好 1.0）算 healthy，不是 steady
  const even = X.compactionEffectiveness(starts, [1000, 1000, 1000, 1000, 1000, 1000], X.compactionRhythm(starts));
  assert.equal(even.tokenRatio, 1);
  assert.equal(even.verdict, 'healthy');
});

/* 139. 后半 = 前半 1.5 倍 → healthy，文案带倍数 */
testExtra('compactionEffectiveness 收益上升判有效', () => {
  const starts = [10, 20, 30, 40, 50, 60];
  const tokens = [1000, 1000, 1000, 1500, 1500, 1500];
  const e = X.compactionEffectiveness(starts, tokens, X.compactionRhythm(starts));
  assert.equal(e.firstTokens, 1000);
  assert.equal(e.secondTokens, 1500);
  assert.equal(e.tokenRatio, 1.5);
  assert.equal(e.verdict, 'healthy');
  assert.equal(X.compactionEffectText(e, 'zh'), '压缩有效（收益上升 1.5 倍）');
  assert.equal(X.compactionEffectText(e, 'en'), 'compaction effective (1.5× yield)');
});

/* 140. 核心用例：压缩在加速、但每次切掉的只剩 0.2 → churning（空转） */
testExtra('compactionEffectiveness 加速但收益塌陷判空转', () => {
  const starts = [10, 30, 50, 70, 90, 100, 110, 120];
  const rhythm = X.compactionRhythm(starts);
  assert.equal(rhythm.trend, 'accelerating', '样本必须真的在加速，实际 ' + rhythm.trend + ' ratio=' + rhythm.ratio);
  const e = X.compactionEffectiveness(starts, [5000, 5000, 5000, 1000, 1000, 1000], rhythm);
  assert.equal(e.successRate, 0.75, '成功率 6/8，实际 ' + e.successRate);
  assert.equal(e.tokenRatio, 0.2, '实际 ratio=' + e.tokenRatio);
  assert.equal(e.verdict, 'churning', '实际 verdict=' + e.verdict);
  assert.equal(e.comparable, true);
  assert.equal(X.compactionEffectText(e, 'zh'), '压缩在空转（每次切掉的只剩 20%）');
  assert.equal(X.compactionEffectText(e, 'en'), 'compaction churning (20% yield)');
});

/* 141. 成功率 0.6 → failing；节奏再加速、收益比也塌陷，也不许被 churning 抢走（优先级：failing 在前） */
testExtra('compactionEffectiveness 失败优先于空转', () => {
  const starts = [10, 30, 50, 70, 90, 100, 110, 120, 130, 140];
  const rhythm = X.compactionRhythm(starts);
  assert.equal(rhythm.trend, 'accelerating', '样本必须真的在加速，实际 ' + rhythm.trend);
  // tokens 6 个：成功率 6/10 = 0.6，且后半远低于前半（收益比也确实塌陷）
  const tokens = [1000, 1000, 1000, 150, 150, 150];
  const e = X.compactionEffectiveness(starts, tokens, rhythm);
  assert.equal(e.successRate, 0.6, '成功率 6/10，实际 ' + e.successRate);
  assert.equal(e.tokenRatio, 0.2, '实际 ratio=' + e.tokenRatio);
  assert.equal(e.verdict, 'failing', '实际 verdict=' + e.verdict);
  assert.ok(e.tokenRatio !== null && e.tokenRatio < 0.7, '这条样本的收益比也确实塌陷，实际 ' + e.tokenRatio);
  assert.equal(X.compactionEffectText(e, 'zh'), '压缩有失败（成功率 60%）');
  assert.equal(X.compactionEffectText(e, 'en'), 'compaction failing (60% ok)');
});

/* 142. successRate 是 2 位小数（0.5 而不是 0.5000001） */
testExtra('compactionEffectiveness successRate 两位小数', () => {
  const starts = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const e = X.compactionEffectiveness(starts, [1, 2, 3, 4, 5], X.compactionRhythm(starts));
  assert.equal(String(e.successRate), '0.5', '形状不对: ' + String(e.successRate));
  const one = X.compactionEffectiveness([1, 2, 3, 4, 5, 6, 7], [1, 2, 3, 4, 5, 6], X.compactionRhythm([1, 2, 3, 4, 5, 6, 7]));
  assert.equal(String(one.successRate), '0.86', '6/7 应四舍五入到两位，实际 ' + String(one.successRate));
  const full = X.compactionEffectiveness([1, 2, 3, 4, 5, 6], [1, 2, 3, 4, 5, 6], X.compactionRhythm([1, 2, 3, 4, 5, 6]));
  assert.equal(String(full.successRate), '1');
});

/* 143. tokenRatio 是 1 位小数 */
testExtra('compactionEffectiveness tokenRatio 一位小数', () => {
  // 前半 3000、后半 2000 → 0.6667 → 0.7
  const starts = [10, 20, 30, 40, 50, 60];
  const e = X.compactionEffectiveness(starts, [3000, 3000, 3000, 2000, 2000, 2000], X.compactionRhythm(starts));
  assert.equal(String(e.tokenRatio), '0.7', '形状不对: ' + String(e.tokenRatio));
  const up = X.compactionEffectiveness(starts, [2000, 2000, 2000, 2000, 2000, 2000], X.compactionRhythm(starts));
  assert.equal(String(up.tokenRatio), '1');
  [e.tokenRatio, up.tokenRatio].forEach((v) => {
    const s = String(v);
    const decimals = s.indexOf('.') >= 0 ? s.split('.')[1].length : 0;
    assert.ok(decimals <= 1, '小数位超过 1: ' + s);
  });
});

/* 144. 没有压缩事件（starts 空）→ successRate === 1：「没发生」不是「失败」 */
testExtra('compactionEffectiveness 没有压缩不是失败', () => {
  const e = X.compactionEffectiveness([], [], X.compactionRhythm([]));
  assert.equal(e.successRate, 1);
  assert.equal(e.verdict, 'unknown');
  // starts 有、tokens 空：这才真的是一次都没成功
  const none = X.compactionEffectiveness([1, 2, 3, 4, 5, 6], [], X.compactionRhythm([1, 2, 3, 4, 5, 6]));
  assert.equal(none.successRate, 0);
  assert.equal(none.verdict, 'failing');
});

/* 145. tokens 少于 6 个 → tokenRatio null、comparable false（老 Host 不崩、不上屏） */
testExtra('compactionEffectiveness tokens 不足', () => {
  const starts = [10, 20, 30, 40, 50, 60];
  const e = X.compactionEffectiveness(starts, [1000, 1000, 1000, 1000, 1000], X.compactionRhythm(starts));
  assert.equal(e.tokenRatio, null);
  assert.equal(e.firstTokens, null);
  assert.equal(e.secondTokens, null);
  assert.equal(e.comparable, false);
  assert.equal(e.verdict, 'unknown');
  assert.equal(X.compactionEffectText(e, 'zh'), '');
  // 老 Host 的 compaction 节点一个 tokens 都不带 → 全是 0，同样不上屏，且不抛
  const legacy = X.compactionEffectiveness(starts, [0, 0, 0, 0, 0, 0], X.compactionRhythm(starts));
  assert.equal(legacy.tokenRatio, null, '前半均值为 0 时 ratio 必须 null');
  assert.equal(legacy.comparable, false);
  assert.doesNotThrow(() => X.compactionEffectiveness(null, null, null));
});

/* 146. 渲染 smoke：10 次压缩、收益比 1.5 → 底部出现 compact-effect 且文案含「有效」 */
testExtra('渲染 smoke 压缩有效性上屏', () => {
  const cap = smokeResult && smokeResult.effectGoodCapture;
  assert.ok(cap, 'smoke 未渲染 10 次压缩 / 收益上升的会话');
  const el = cap.nodes.find((n) => n.props && n.props['data-gt'] === 'compact-effect');
  assert.ok(el, '底部缺少 data-gt="compact-effect"');
  const kids = Array.isArray(el.props.children) ? el.props.children : [el.props.children];
  const line = kids.join(' ');
  assert.ok(line.indexOf('有效') >= 0, '文案不含「有效」: ' + line);
  assert.equal(line, '压缩有效（收益上升 1.5 倍）', '文案不合契约: ' + line);
  assert.equal(el.props['data-verdict'], 'healthy', 'data-verdict 实际 ' + el.props['data-verdict']);
  /* 只有坏消息才用警示色（healthy/steady 是中性色，色值走 token 不写死在这里）。
   * 原来的写法拿 JSX 的 className 串去匹配 CSS 选择器语法（gt-effect[data-verdict="healthy"]）——
   * 类名字符串里永远不可能出现选择器语法，那条断言在结构上恒真。判据搬回 CSS 源码：
   * 警示色规则只许命中 churning / failing，加进 healthy 就红。 */
  const warnVerdicts = Array.from(new Set(
    Array.from(src.matchAll(/\.gt-effect\[data-verdict="([a-z-]+)"\]/g)).map((m) => m[1]))).sort();
  assert.deepEqual(warnVerdicts, ['churning', 'failing'],
    '警示色选择器只许命中 churning / failing（healthy/steady 不许进）: ' + JSON.stringify(warnVerdicts));
  assert.ok(/\.gt-effect\s*\{[^}]*color\s*:\s*var\(--/.test(src),
    '.gt-effect 的基色不再是中性色 token（healthy/steady 靠它，别写死色值）');
  // JSX 侧只负责挂钩子：className 里有 gt-effect，判定值走 data-verdict 属性
  assert.ok(String(el.props.className).split(/\s+/).indexOf('gt-effect') >= 0,
    'className 里没有 gt-effect 钩子: ' + el.props.className);
  assert.strictEqual(String(el.props.className).indexOf('data-verdict'), -1,
    'className 里塞了选择器语法（浏览器不会当选择器解释）: ' + el.props.className);
  // lastDiag 同步判定（真实环境只能靠它确认底部那行怎么写）
  const diag = smokeResult.effectGoodDiag;
  assert.ok(diag, 'lastDiag 未写入');
  assert.equal(diag.compactVerdict, 'healthy', 'lastDiag.compactVerdict 实际 ' + (diag && diag.compactVerdict));
  // 现有键一个都不能少（只许新增）
  ['nodeCount', 'firstSeq', 'lastSeq', 'missing', 'heavy', 'hint', 'noMore', 'diskLoaded',
    'diskMore', 'recentOnly', 'lanesShown', 'lanesHidden', 'compactTokens', 'compactTrend']
    .forEach((k) => assert.ok(Object.prototype.hasOwnProperty.call(diag, k), 'lastDiag 丢了键 ' + k));
});

/* 147. 渲染 smoke：3 次压缩（样本不足）→ 不出现 compact-effect */
testExtra('渲染 smoke 样本不足不显示有效性', () => {
  const cap = smokeResult && smokeResult.effectFewCapture;
  assert.ok(cap, 'smoke 未渲染 3 次压缩的会话');
  const n = cap.nodes.filter((x) => x.props && x.props['data-gt'] === 'compact-effect').length;
  assert.equal(n, 0, '样本不足（3 次）时底部不许出现压缩有效性，实际 ' + n);
  assert.equal(cap.text.join(' ').indexOf('空转'), -1, '样本不足时不许出现「空转」');
  assert.equal(cap.text.join(' ').indexOf('压缩收益持平'), -1, '样本不足时不许出现「持平」');
});

/* 148. 端到端：半数压缩没切出 tokens → successRate < 1 且判 failing（防止静默显示「没失败」） */
testExtra('面板 successRate 不能恒为 1（半数压缩没产出）', () => {
  const d = smokeResult && smokeResult.effectHalfFailDiag;
  assert.ok(d, '缺少 effectHalfFail 的 lastDiag');
  assert.equal(d.compactVerdict, 'failing', '成功率 0.6 < 0.7 必须判 failing，实际: ' + d.compactVerdict);
  const cap = smokeResult.effectHalfFailCapture;
  assert.ok(cap, '缺少 effectHalfFail 渲染捕获');
  const box = cap.nodes.find((n) => n.props && n.props['data-gt'] === 'compact-effect');
  assert.ok(box, 'failing 时底部必须出现 compact-effect');
  const text = cap.text.join(' ');
  assert.ok(text.indexOf('失败') >= 0 || text.indexOf('failing') >= 0,
    '文案必须说出失败，实际: ' + text.slice(-200));
});


/* ================= 派发结构（并行度）=================
 * 与 Host 侧 task-47 的 dispatch 同一套口径：批次 = (turn, step) 组合；
 * parallelism = round(parallelBatches / batches * 100)，**批次口径**。
 * 这一组同时是对口径清单：Host 与客户端算错任何一个数都会红。
 */

/** 造派发记录（Host 侧字段形状 { turn, step, name }）：batches 是「每批几个」。 */
function dispatchFixture(batches) {
  const out = [];
  (batches || []).forEach((size, bi) => {
    for (let i = 0; i < size; i += 1) out.push({ turn: bi + 1, step: 1, name: 'team_dispatch' });
  });
  return out;
}

/* 149. 空输入：count 0，parallelism / maxConcurrency 都是 null（不伪造 0%） */
testExtra('subagentDispatchStats 空输入不伪造 0', () => {
  const s = X.subagentDispatchStats([]);
  assert.equal(s.count, 0);
  assert.equal(s.batches, 0);
  assert.equal(s.parallelBatches, 0);
  assert.strictEqual(s.parallelism, null, '没有批次就没有并行度可言，给 null 不给 0');
  assert.strictEqual(s.maxConcurrency, null, '没有派发就没有最大并发，给 null 不给 0');
  assert.equal(s.waitCalls, 0);
  assert.strictEqual(s.waitPerDispatch, null);
  assert.equal(s.comparable, false);
  // null / undefined 也得安静
  assert.equal(X.subagentDispatchStats(null).count, 0);
  assert.strictEqual(X.subagentDispatchStats(undefined).parallelism, null);
});

/* 150. 6 个派发分 3 批（3+2+1）→ batches 3 / parallelBatches 2 / maxConcurrency 3 / parallelism 67 */
testExtra('subagentDispatchStats 6 派发 3 批（3+2+1）', () => {
  const s = X.subagentDispatchStats(dispatchFixture([3, 2, 1]));
  assert.equal(s.count, 6);
  assert.equal(s.batches, 3);
  assert.equal(s.parallelBatches, 2, '3+2+1 里有 2 批是并行批');
  assert.equal(s.maxConcurrency, 3);
  assert.equal(s.parallelism, 67, 'round(2/3*100) = 67');
  assert.equal(s.comparable, true);
});

/* 151. 只有 1 个并行批（3+1+1）→ parallelism 33 = round(1/3*100) */
testExtra('subagentDispatchStats 1 个并行批 → 33', () => {
  const s = X.subagentDispatchStats(dispatchFixture([3, 1, 1]));
  assert.equal(s.count, 5);
  assert.equal(s.batches, 3);
  assert.equal(s.parallelBatches, 1);
  assert.equal(s.maxConcurrency, 3);
  assert.equal(s.parallelism, 33, 'round(1/3*100) = 33');
});

/* 152. 全串行（每批 1 个）→ parallelism 0（算出来的 0，不是 null） */
testExtra('subagentDispatchStats 全串行 → 0', () => {
  const s = X.subagentDispatchStats(dispatchFixture([1, 1, 1, 1]));
  assert.equal(s.count, 4);
  assert.equal(s.batches, 4);
  assert.equal(s.parallelBatches, 0);
  assert.equal(s.maxConcurrency, 1);
  assert.equal(s.parallelism, 0);
  assert.notStrictEqual(s.parallelism, null, '串行是 0，不是「没算出来」');
});

/* 153. 全并行（同一批 4 个）→ parallelism 100 且 maxConcurrency 4 */
testExtra('subagentDispatchStats 同批 4 个 → 100', () => {
  const s = X.subagentDispatchStats(dispatchFixture([4]));
  assert.equal(s.count, 4);
  assert.equal(s.batches, 1);
  assert.equal(s.parallelBatches, 1);
  assert.equal(s.parallelism, 100);
  assert.equal(s.maxConcurrency, 4);
});

/* 154. 样本不足（count < 3）→ comparable false，但 parallelism 仍是数字（UI 决定显不显示） */
testExtra('subagentDispatchStats 样本不足仍给数字', () => {
  const s = X.subagentDispatchStats(dispatchFixture([2]));
  assert.equal(s.count, 2);
  assert.equal(s.comparable, false);
  assert.equal(s.parallelism, 100, '样本不足不改变算出来的数');
  assert.equal(typeof s.parallelism, 'number');
  assert.equal(X.subagentDispatchStats(dispatchFixture([1, 1])).parallelism, 0);
  assert.equal(X.subagentDispatchStats(dispatchFixture([1, 1])).comparable, false);
});

/* 155. waitPerDispatch 只留 1 位小数；并钉死 parallelism 的口径（批次口径，不是派发口径） */
testExtra('subagentDispatchStats waitPerDispatch 一位小数 / parallelism 是批次口径', () => {
  const s = X.subagentDispatchStats(dispatchFixture([3, 2, 1]), 5);
  assert.equal(s.waitCalls, 5);
  assert.equal(s.waitPerDispatch, 0.8, 'round(5/6*10)/10 = 0.8，不能是 0.8333333');
  assert.equal(String(s.waitPerDispatch), '0.8', '不能带长浮点尾巴');
  // count 为 0 时不可算，但 waitCalls 是实际发生的次数，不因没有派发就清零
  assert.strictEqual(X.subagentDispatchStats([], 3).waitPerDispatch, null);
  assert.equal(X.subagentDispatchStats([], 3).waitCalls, 3);

  /* 口径断言：批大小 3+2+1 = 6 个派发、3 批、2 批并行
   *   批次口径 = 2/3 = 67%      ← 本函数用这个
   *   派发口径 = (3+2)/6 = 83%  ← 不是这个
   * 以后谁把实现改成「并行发出的派发占比」，这里立刻红：那不是无改动重构。 */
  const byBatch = X.subagentDispatchStats(dispatchFixture([3, 2, 1])).parallelism;
  const byDispatch = Math.round(((3 + 2) / 6) * 100);
  assert.equal(byBatch, 67);
  assert.equal(byDispatch, 83);
  assert.notEqual(byBatch, byDispatch, 'parallelism 必须是批次口径 67，不是派发口径 83');
});

/* 156. turn/step 缺失的派发不被丢弃（count 仍算上，用 ? 分组） */
testExtra('subagentDispatchStats 缺 turn/step 不丢派发', () => {
  const s = X.subagentDispatchStats([
    { name: 'subagent' }, // turn / step 都缺 → ?:?
    { name: 'subagent_fork', turn: 2 }, // 缺 step → 2:?
    { turn: 3, step: 5, name: 'team_dispatch' }, // 3:5
    { turn: 3, step: 5, name: 'subagent' }, // 与上一条同批
  ]);
  assert.equal(s.count, 4, '缺字段的派发必须计入 count');
  assert.equal(s.batches, 3, '?:? / 2:? / 3:5 共 3 批');
  assert.equal(s.parallelBatches, 1, '只有 3:5 这一批是并行批');
  assert.equal(s.maxConcurrency, 2);
  // 非对象项与 Host 一致：跳过、不虚增 count（null 不是「缺字段的派发」）
  assert.equal(X.subagentDispatchStats([null, null]).count, 0);
  assert.equal(X.subagentDispatchStats([null, { turn: 1, step: 1 }]).count, 1);
  /* 只测 null 时 !d 就兜住了，typeof d !== 'object' 那条守卫删掉也不红。
   * 补非 null 的原始值（数字 / 字符串 / 布尔）：它们同样不是派发记录。 */
  assert.equal(X.subagentDispatchStats([5, 'x', true, 3]).count, 0,
    '数字 / 字符串 / 布尔不是派发记录，不该计入 count');
  assert.equal(X.subagentDispatchStats([5, 'x', true, 3]).batches, 0);
  assert.equal(X.subagentDispatchStats([{ turn: 1 }, 7, 'y']).count, 1,
    '混入原始值时只该数那个对象');
  assert.equal(X.subagentDispatchStats([{ turn: 1 }, 7, 'y']).batches, 1);
});

/* 157. dispatchSummaryText 的四个数都在（zh / en 各一句，键集相等由上面的断言守着） */
testExtra('dispatchSummaryText 四个数都在', () => {
  const d = {
    count: 89, batches: 79, parallelBatches: 8, parallelism: 10, maxConcurrency: 4,
    waitCalls: 74, waitPerDispatch: 0.8, comparable: true,
  };
  const zh = X.dispatchSummaryText(d, 'zh');
  assert.equal(zh, '派发 89 次 · 79 批 · 并行 10% · 最大并发 4', 'zh 文案不合契约: ' + zh);
  const en = X.dispatchSummaryText(d, 'en');
  assert.equal(en, '89 dispatches · 79 batches · 10% parallel · max 4', 'en 文案不合契约: ' + en);
  ['89', '79', '10', '4'].forEach((n) => assert.ok(zh.indexOf(n) >= 0, 'zh 缺数字 ' + n + ': ' + zh));
  // 语言缺失按 zh（与其他文案的 t() 一致）
  assert.equal(X.dispatchSummaryText(d, null), zh);
  assert.equal(X.dispatchSummaryText(d, 'fr'), zh);
});

/* 158. comparable 不为 true 或 dispatch 为 null → 空串（不猜、不占位） */
testExtra('dispatchSummaryText 不可比 / null 一律空串', () => {
  assert.equal(X.dispatchSummaryText(null, 'zh'), '');
  assert.equal(X.dispatchSummaryText(undefined, 'en'), '');
  assert.equal(X.dispatchSummaryText({
    count: 2, batches: 1, parallelBatches: 1, parallelism: 100, maxConcurrency: 2, comparable: false,
  }, 'zh'), '', '样本不足不猜');
  // 老 Host 没有 comparable 字段：同样不显示
  assert.equal(X.dispatchSummaryText({ count: 89, batches: 79, parallelism: 10, maxConcurrency: 4 }, 'zh'), '');
  // comparable true 但数字缺失：不许打印 NaN / undefined
  assert.equal(X.dispatchSummaryText({ comparable: true }, 'zh'), '');
  // 渲染侧对照：没有 fetch 的环境（老 Host / 假运行时）下，会话视图不许出现派发那一行
  const cap = smokeResult && smokeResult.sessionsCapture;
  assert.ok(cap, '缺少会话视图渲染捕获');
  const n = cap.nodes.filter((x) => x.props && x.props['data-gt'] === 'sessions-dispatch').length;
  assert.equal(n, 0, '拉不到 dispatch 时不许出现占位行，实际 ' + n);
});

/* ============ 回合耗时（turn-end.durationMs）：159–169 ============
 * Host 只在配对到 turn/start 且差值为正时写这个键 —— 配对不到时**键不存在**（不是 0、不是 null）。
 * 所以这里既钉死正常值，也钉死「没有这个键」时逐字退回旧文案。
 */

/* 159. 秒级：14000ms → 「14 秒」 */
testExtra('159 formatDuration 秒级 zh', () => {
  assert.equal(X.formatDuration(14000, 'zh'), '14 秒');
});

/* 160. 秒级 en + 语言参数必须真的可传 */
testExtra('160 formatDuration 秒级 en', () => {
  assert.equal(X.formatDuration(14000, 'en'), '14s');
  assert.equal(X.formatDuration(14000), '14 秒', 'lang 缺省按 zh');
  assert.equal(X.formatDuration(14000, 'fr'), '14 秒', '未知语言按 zh（与其他文案一致）');
});

/* 161. 分钟级：1140000ms → 19 分钟 / 19m */
testExtra('161 formatDuration 分钟级', () => {
  assert.equal(X.formatDuration(1140000, 'zh'), '19 分钟');
  assert.equal(X.formatDuration(1140000, 'en'), '19m');
  assert.equal(X.formatDuration(300000, 'zh'), '5 分钟');
});

/* 162. 小时级：10080000ms → 2.8 小时 / 2.8h；整数小时不带 .0 */
testExtra('162 formatDuration 小时级', () => {
  assert.equal(X.formatDuration(10080000, 'zh'), '2.8 小时');
  assert.equal(X.formatDuration(10080000, 'en'), '2.8h');
  assert.equal(X.formatDuration(7200000, 'zh'), '2 小时', '整数小时不许写成 2.0 小时');
  /* 逐档扫整数小时：任何一格出现「N.0 小时」都红。
   * 注意：实现里的 .replace(/\.0$/, '') 是**等价变异** —— Math.round((sec/3600)*10)/10 的结果
   * 若带 .0 就说明它本来就是整数，而整数不带小数点，那条 replace 永远不命中，删了也没有
   * 任何可观察差异。所以不为它编断言，改为把「可观察的输出形状」逐个钉死。 */
  [1, 2, 3, 5, 10, 24].forEach((h) => {
    const s = X.formatDuration(h * 3600000, 'zh');
    assert.strictEqual(s, h + ' 小时', '整数小时写成: ' + s);
    assert.strictEqual(/\.0\s*小时/.test(s), false, '整数小时带了 .0: ' + s);
  });
  assert.equal(X.formatDuration(5400000, 'zh'), '1.5 小时', '非整数小时保留一位小数');
  assert.equal(X.formatDuration(12600000, 'zh'), '3.5 小时');
});

/* 163. 无效值一律空串（调用方据此整条不显示，绝不显示「0 秒」） */
testExtra('163 formatDuration 无效值一律空串', () => {
  [0, null, undefined, '', NaN, '-5', -5, Infinity, {}].forEach((v) => {
    assert.equal(X.formatDuration(v, 'zh'), '', '无效值应给空串，实际 ' + String(v) + ' → ' + X.formatDuration(v, 'zh'));
  });
  // 亚秒级是有效耗时：说「1 秒」，绝不显示「0 秒」（Math.max(1, …) 就在守这个）
  assert.equal(X.formatDuration(400, 'zh'), '1 秒', '400ms 必须说 1 秒，不能是 0 秒');
  assert.equal(X.formatDuration(400, 'en'), '1s');
  assert.equal(X.formatDuration(1, 'zh'), '1 秒', '1ms 也说 1 秒');
  assert.equal(X.formatDuration(499, 'zh'), '1 秒');
  assert.strictEqual(X.formatDuration(400, 'zh').indexOf('0 秒'), -1, '出现了 0 秒');
});

/* 164. 渲染 smoke：turn-end 带 durationMs → 该行文本含耗时 */
testExtra('164 渲染 smoke turn-end 带 durationMs → 行文本含耗时', () => {
  const cap = smokeResult && smokeResult.turnDurCapture;
  assert.ok(cap, '缺少回合耗时渲染捕获');
  const joined = cap.text.join('\n');
  assert.ok(joined.indexOf('19 分钟') >= 0, '该行文本应含「19 分钟」，实际：' + joined.slice(0, 400));
  assert.ok(joined.indexOf('第 3 轮') >= 0, '该行文本应含轮次「第 3 轮」，实际：' + joined.slice(0, 400));
  assert.ok(cap.text.every((s) => s !== '耗时' && s !== '· 耗时'), '不许出现空的「耗时」占位');
  const d = smokeResult.turnDurDiag;
  assert.ok(d, 'lastDiag 未写入');
  assert.equal(d.slowestTurnMs, 1140000, 'lastDiag.slowestTurnMs 实际 ' + (d && d.slowestTurnMs));
});

/* 165. 渲染 smoke：turn-end 不带 durationMs → 不崩、不显示耗时、逐字退回旧文案 */
testExtra('165 渲染 smoke 无 durationMs → 逐字退回旧文案', () => {
  const cap = smokeResult && smokeResult.turnNoDurCapture;
  assert.ok(cap, '缺少无耗时渲染捕获');
  const joined = cap.text.join('\n');
  assert.ok(joined.indexOf('耗时') < 0, '没有 durationMs 时不许出现「耗时」，实际：' + joined.slice(0, 400));
  // 行口径：completed 不落行，interrupted 落一行且标题逐字等于旧文案
  const nodes = [
    { kind: 'user', seq: 1, time: 1000, content: 'hi' },
    { kind: 'turn-end', seq: 2, time: 2000, turn: 3, reason: 'completed' },
    { kind: 'turn-end', seq: 3, time: 3000, turn: 4, reason: 'interrupted' },
  ];
  const tree = X.buildRelayTree(nodes, [], []);
  assert.equal(tree.rows.length, 2, 'completed 不落行、interrupted 落 1 行（总 2 行）');
  const ends = tree.rows.filter((r) => r.name === 'turn-end');
  assert.equal(ends.length, 1, 'turn-end 行数实际 ' + ends.length);
  assert.equal(ends[0].title, '本轮中断', '无 durationMs 时标题必须逐字等于旧文案');
  assert.equal(ends[0].isError, true, 'interrupted 仍按错误行渲染');
});

/* 166. buildRelayTree 返回 slowestTurn，指向窗口内 durationMs 最大的那一轮 */
testExtra('166 slowestTurn 指向窗口内最慢的一轮', () => {
  const nodes = [
    { kind: 'user', seq: 1, time: 1000, content: 'hi' },
    { kind: 'turn-end', seq: 2, time: 2000, turn: 1, reason: 'completed', durationMs: 14000 },
    { kind: 'turn-end', seq: 3, time: 3000, turn: 2, reason: 'completed', durationMs: 10080000 },
    { kind: 'turn-end', seq: 4, time: 4000, turn: 3, reason: 'interrupted', durationMs: 1140000 },
  ];
  const tree = X.buildRelayTree(nodes, [], []);
  assert.deepEqual(tree.slowestTurn, { seq: 3, turn: 2, ms: 10080000 },
    'slowestTurn 实际 ' + JSON.stringify(tree.slowestTurn));
  assert.equal(tree.slowestSeq, 3);
  // 最慢那一轮必须真的有可跳转的那一行
  const row = tree.rows.filter((r) => r.name === 'turn-end' && r.seq === 3)[0];
  assert.ok(row, '最慢一轮没有可跳转的行');
  assert.equal(row.title, '第 2 轮 · 耗时 2.8 小时');
  assert.equal(row.isError, false);
  // 英文侧同一行也要换语言（lang 透传到行标题，不是只会写中文）
  const enTree = X.buildRelayTree(nodes, [], [], null, [], 'en');
  const enRow = enTree.rows.filter((r) => r.name === 'turn-end' && r.seq === 3)[0];
  assert.ok(enRow, '英文树里最慢一轮也该有行');
  assert.equal(enRow.title, 'turn 2 · 2.8h');
  /* 并列最慢：留先遇到的那条（seq 升序），结果稳定可复现。
   * 专守实现里的 ms <= slowestTurn.ms —— 改成 < 会让后一条把前一条顶掉。 */
  const tie = X.buildRelayTree([
    { kind: 'user', seq: 1, time: 1000, content: 'hi' },
    { kind: 'turn-end', seq: 2, time: 2000, turn: 1, reason: 'completed', durationMs: 5000 },
    { kind: 'turn-end', seq: 3, time: 3000, turn: 2, reason: 'completed', durationMs: 5000 },
    { kind: 'turn-end', seq: 4, time: 4000, turn: 3, reason: 'completed', durationMs: 5000 },
  ], [], []);
  assert.deepEqual(tie.slowestTurn, { seq: 2, turn: 1, ms: 5000 },
    '并列时必须留先遇到的那条（seq 最小的），实际 ' + JSON.stringify(tie.slowestTurn));
  // 纯新增：rows / lanes 仍是数组，行结构没动
  assert.ok(Array.isArray(tree.rows) && Array.isArray(tree.lanes));
});

/* 167. 没有 durationMs（或 0 / null）→ slowestTurn === null，绝不伪造 */
testExtra('167 无 durationMs → slowestTurn === null', () => {
  const nodes = [
    { kind: 'user', seq: 1, time: 1000, content: 'hi' },
    { kind: 'turn-end', seq: 2, time: 2000, turn: 1, reason: 'completed' },
    { kind: 'turn-end', seq: 3, time: 3000, turn: 2, reason: 'interrupted' },
    { kind: 'turn-end', seq: 4, time: 4000, turn: 3, reason: 'completed', durationMs: 0 },
    { kind: 'turn-end', seq: 5, time: 5000, turn: 4, reason: 'completed', durationMs: null },
  ];
  const tree = X.buildRelayTree(nodes, [], []);
  assert.strictEqual(tree.slowestTurn, null);
  assert.strictEqual(tree.slowestSeq, null);
  assert.strictEqual(X.buildRelayTree([], [], []).slowestTurn, null, '空树不许伪造最慢一轮');
});

/* 168. 渲染 smoke：有慢回合 → 底部出现 [data-gt="slowest-turn"]，含轮次与耗时且可点击 */
testExtra('168 渲染 smoke 有慢回合 → 底部出现最慢一轮', () => {
  const cap = smokeResult && smokeResult.slowestCapture;
  assert.ok(cap, '缺少最慢一轮渲染捕获');
  const els = cap.nodes.filter((n) => n.props && n.props['data-gt'] === 'slowest-turn');
  assert.equal(els.length, 1, '底部应恰好一条「最慢一轮」，实际 ' + els.length);
  const el = els[0];
  assert.equal(el.type, 'button', '必须可点击（button）');
  assert.equal(typeof el.props.onClick, 'function', '必须挂了点击处理器');
  assert.equal(el.props['aria-label'], '跳到最慢的一轮');
  assert.equal(el.props.children, '最慢一轮：第 5 轮，2.8 小时');
  // 点击处理器在没有 DOM 的假环境里也不许抛（跳转靠既有 jumpToRow，找不到就什么都不做）
  assert.doesNotThrow(() => el.props.onClick(), '点击最慢一轮不许抛');
  const d = smokeResult.slowestDiag;
  assert.ok(d, 'lastDiag 未写入');
  assert.equal(d.slowestTurnMs, 10080000, 'lastDiag.slowestTurnMs 实际 ' + (d && d.slowestTurnMs));
});

/* 169. 渲染 smoke：没有慢回合 → 底部整条不渲染 */
testExtra('169 渲染 smoke 无慢回合 → 底部不出现最慢一轮', () => {
  const cap = smokeResult && smokeResult.noSlowestCapture;
  assert.ok(cap, '缺少无慢回合渲染捕获');
  const n = cap.nodes.filter((x) => x.props && x.props['data-gt'] === 'slowest-turn').length;
  assert.equal(n, 0, '没有 durationMs 时不许出现占位行，实际 ' + n);
  const d = smokeResult.turnNoDurDiag;
  assert.ok(d, 'lastDiag 未写入');
  assert.strictEqual(d.slowestTurnMs, null, '没有 durationMs 时 lastDiag.slowestTurnMs 应为 null');
});

/* ===== 170–178：上下文压力（每千条记录的压缩次数）+ 排序 =====
 * 为什么是归一化而不是原始压缩次数：0.5*records 的 burn 偏向最长会话，562 次压缩的 6679 条会话
 * 排在第 5；压力（84.1 次/千条）才是「单位工作里最吃力」。阈值只有 heavy 一档（>= 20）。
 */

/* 170. formatPressure 中文：84.1 → 含「84.1」与「千条」 */
testExtra('170 formatPressure zh 含 84.1 与千条', () => {
  const s = X.formatPressure(84.1, true, 'zh');
  assert.equal(typeof s, 'string');
  assert.ok(s.indexOf('84.1') >= 0, '应含 84.1，实际 ' + s);
  assert.ok(s.indexOf('千条') >= 0, '应含「千条」，实际 ' + s);
  assert.equal(s, '84.1 /千条');
});

/* 171. formatPressure 英文：84.1 → 含「84.1」与「1k」 */
testExtra('171 formatPressure en 含 84.1 与 1k', () => {
  const s = X.formatPressure(84.1, true, 'en');
  assert.ok(s.indexOf('84.1') >= 0, '应含 84.1，实际 ' + s);
  assert.ok(s.indexOf('1k') >= 0, '应含 1k，实际 ' + s);
  assert.equal(s, '84.1 /1k');
});

/* 172. null（Host 没算出来）→ 空串，不画「—」也不画 0 */
testExtra('172 formatPressure null → 空串', () => {
  assert.equal(X.formatPressure(null, false, 'zh'), '');
  assert.equal(X.formatPressure(null, false, 'en'), '');
});

/* 173. 0（一次没压过）→ 空串；一排 0 是噪声，不是「压力 0」 */
testExtra('173 formatPressure 0 → 空串', () => {
  assert.equal(X.formatPressure(0, false, 'zh'), '');
  assert.equal(X.formatPressure(0, true, 'en'), '', 'heavy 与 0 矛盾时也不许画 0');
  assert.ok(X.formatPressure(0, false, 'zh').indexOf('0') < 0, '0 不许上屏');
});

/* 174. undefined / NaN / 字符串 → 空串（容错，绝不上屏 NaN） */
testExtra('174 formatPressure 非数字 → 空串', () => {
  assert.equal(X.formatPressure(undefined, false, 'zh'), '');
  assert.equal(X.formatPressure(NaN, false, 'en'), '');
  assert.equal(X.formatPressure('84.1', true, 'zh'), '');
});

/* 175. 渲染 smoke：会话行带 pressure 84.1 + pressureHeavy → 该行文本含 84.1 */
testExtra('175 渲染 smoke 会话行显示上下文压力', () => {
  const cap = smokeResult && smokeResult.sessionsPressureCapture;
  assert.ok(cap, 'smoke 未渲染带压力的会话视图');
  const rows = cap.nodes.filter((n) => n.props && n.props['data-session']);
  assert.equal(rows.length, 2, '应画出 2 个会话行，实际 ' + rows.length);
  const row = rows.find((n) => n.props['data-session'] === 'sess-pressure-heavy');
  assert.ok(row, '缺少压力大的那一行');
  const kids = Array.isArray(row.props.children) ? row.props.children : [row.props.children];
  const press = kids.find((c) => c && c.props && String(c.props.className).indexOf('gt-session-pressure') >= 0);
  assert.ok(press, '该行缺少压力格');
  assert.ok(String(press.props.children).indexOf('84.1') >= 0, '压力格应含 84.1，实际 ' + press.props.children);
  assert.ok(cap.text.join(' ').indexOf('84.1') >= 0, '整页文本里没有 84.1');
});

/* 176. 渲染 smoke：pressure 为 null（或字段缺失）→ 不崩、不出现 null 字样、不占位 */
testExtra('176 渲染 smoke 无压力不占位', () => {
  const cap = smokeResult && smokeResult.sessionsNoPressureCapture;
  assert.ok(cap, 'smoke 未渲染无压力的会话视图');
  const rows = cap.nodes.filter((n) => n.props && n.props['data-session']);
  assert.equal(rows.length, 2, '应画出 2 个会话行，实际 ' + rows.length);
  assert.equal(cap.nodes.filter((n) => n.props && n.props['data-gt'] === 'session-pressure').length, 0,
    'pressure=null / 缺字段时不渲染压力格');
  const text = cap.text.join(' ');
  assert.ok(text.indexOf('null') < 0, '页面文本出现了 null');
  assert.ok(text.indexOf('NaN') < 0, '页面文本出现了 NaN');
  assert.ok(text.indexOf('千条') < 0, '没有压力时不该出现单位');
});

/* 177. 渲染 smoke：pressureHeavy 那一格带警示样式（data-level=warn + warn 类名） */
testExtra('177 渲染 smoke heavy 压力带警示样式', () => {
  const cap = smokeResult && smokeResult.sessionsPressureCapture;
  const rows = cap.nodes.filter((n) => n.props && n.props['data-session']);
  const rowOf = (id) => {
    const row = rows.find((n) => n.props['data-session'] === id);
    const kids = Array.isArray(row.props.children) ? row.props.children : [row.props.children];
    return kids.find((c) => c && c.props && String(c.props.className).indexOf('gt-session-pressure') >= 0);
  };
  const heavy = rowOf('sess-pressure-heavy');
  assert.equal(heavy.props['data-level'], 'warn', 'heavy 应为 warn 档');
  assert.ok(String(heavy.props.className).indexOf('warn') >= 0, 'heavy 的 className 应含 warn');
  const light = rowOf('sess-pressure-light');
  assert.equal(light.props['data-level'], 'normal', '非 heavy 应为 normal 档');
  assert.ok(String(light.props.className).indexOf('warn') < 0, '非 heavy 不许带警示色');
});

/* 178. 排序：是合法排序键、走 ?sort=pressure、null 排末尾、UI 里有「压力」选项 */
testExtra('178 压力可作为排序键', () => {
  assert.ok(X.SESSION_SORT_KEYS.indexOf('pressure') >= 0, 'SESSION_SORT_KEYS 缺少 pressure');
  const cap = smokeResult && smokeResult.sessionsPressureCapture;
  const sel = cap.nodes.find((n) => n.props && n.props['data-gt'] === 'sessions-sort');
  assert.ok(sel, '缺少排序控件');
  const opts = Array.isArray(sel.props.children) ? sel.props.children : [sel.props.children];
  const opt = opts.find((o) => o && o.props && o.props.value === 'pressure');
  assert.ok(opt, '排序控件缺少 pressure 选项');
  /* 文案是规格的一部分，但不再是「上下文压力」：pressure 与 compactions 实测同序
   * （ρ = 1.000），标签必须写明它与压缩次数相关，所以这里改为比对 STRINGS 真源，
   * 并额外断言标签仍说明「压力 / 压缩」这层关系（只认字面量会把这次规格变更卡死）。 */
  assert.equal(opt.props.children, X.STRINGS.zh.sessionsSortPressure);
  assert.ok(String(opt.props.children).indexOf('压缩') >= 0, '压力选项文案应说明与压缩次数相关: ' + opt.props.children);
  const list = [
    { id: 'nil', pressure: null },
    { id: 'low', pressure: 2 },
    { id: 'high', pressure: 84.1 },
  ];
  assert.deepEqual(X.sortSessions(list, 'pressure', 'desc').map((s) => s.id), ['high', 'low', 'nil']);
  assert.deepEqual(X.sortSessions(list, 'pressure', 'asc').map((s) => s.id), ['low', 'high', 'nil']);
});

/* ===== 179–185：插件已更新但没重启（GET /git-tree/health 的 stale） =====
 * 实测背景：磁盘 package.json 1.12.1，运行中 /health 还是 1.9.0 —— 用户看文档说有新功能、
 * 打开面板没有。提示条只在「stale === true 且两个版本号都是非空字符串」时出现。 */
const STALE_HEALTH = { version: '1.9.0', repoVersion: '1.12.1', stale: true };

/* 179. 纯函数：stale 为 true 且有版本号 → 文案含两个版本号 */
testExtra('179 stale 文案含两个版本号', () => {
  const zh = X.staleVersionText(STALE_HEALTH, 'zh');
  assert.ok(zh.indexOf('1.12.1') >= 0, 'zh 文案缺磁盘版本: ' + zh);
  assert.ok(zh.indexOf('1.9.0') >= 0, 'zh 文案缺运行版本: ' + zh);
  assert.ok(zh.indexOf('重启') >= 0, 'zh 文案应说「重启」: ' + zh);
  const en = X.staleVersionText(STALE_HEALTH, 'en');
  assert.ok(en.indexOf('1.12.1') >= 0 && en.indexOf('1.9.0') >= 0, 'en 文案缺版本号: ' + en);
  assert.ok(en.indexOf('restart') >= 0, 'en 文案应说 restart: ' + en);
  assert.ok(X.staleVersionText(STALE_HEALTH, 'fr').indexOf('重启') >= 0, '未知语言按 zh 兜底');
});

/* 180. 纯函数：stale 为 false → 空串 */
testExtra('180 stale=false 给空串', () => {
  assert.equal(X.staleVersionText({ version: '1.9.0', repoVersion: '1.12.1', stale: false }, 'zh'), '');
  assert.equal(X.staleVersionText({ version: '1.9.0', repoVersion: '1.12.1' }, 'en'), '', '缺 stale 字段等同老 Host');
  assert.equal(X.staleVersionText({ version: '1.9.0', repoVersion: '1.9.0', stale: false }, 'zh'), '');
  assert.equal(X.staleVersionText({ version: '1.9.0', repoVersion: '1.9.0' }, 'zh'), '');
});

/* 181. 纯函数：stale 为 true 但 repoVersion 为 null → 空串（不知道版本就别喊） */
testExtra('181 repoVersion 缺失给空串', () => {
  assert.equal(X.staleVersionText({ version: '1.9.0', repoVersion: null, stale: true }, 'zh'), '');
  assert.equal(X.staleVersionText({ version: '1.9.0', stale: true }, 'en'), '');
  assert.equal(X.staleVersionText({ version: null, repoVersion: '1.12.1', stale: true }, 'zh'), '', '缺运行版本也不喊');
  assert.equal(X.staleVersionText({ version: '  ', repoVersion: '1.12.1', stale: true }, 'zh'), '', '空白版本号不算');
  assert.equal(X.staleVersionText(null, 'zh'), '');
  assert.equal(X.staleVersionText([], 'zh'), '');
  assert.equal(X.staleVersionText('stale', 'zh'), '');
});

/* 182. 渲染 smoke：stale 为 true → 出现 [data-gt="stale-version"] 且文案含「重启」/ restart */
testExtra('182 渲染 smoke 出现重启提示条', () => {
  const cap = smokeResult && smokeResult.staleCapture;
  assert.ok(cap, 'smoke 未渲染 stale 会话');
  const el = cap.nodes.find((n) => n.props && n.props['data-gt'] === 'stale-version');
  assert.ok(el, '缺少 data-gt="stale-version" 提示条');
  assert.equal(el.props.role, 'status', '提示条应有 role="status"');
  assert.equal(el.props['data-level'], 'info', '提示条 data-level 应为 info');
  assert.ok(String(el.props.className).indexOf('gt-apps-notice') >= 0, '应复用 apps-notice 的样式类');
  const text = cap.text.join(' ');
  assert.ok(text.indexOf('重启') >= 0 || text.indexOf('restart') >= 0,
    '文案应含「重启」/restart，实际: ' + text.slice(0, 240));
  assert.ok(text.indexOf('1.12.1') >= 0 && text.indexOf('1.9.0') >= 0,
    '文案应含两个版本号，实际: ' + text.slice(0, 240));
});

/* 183. 渲染 smoke：stale 为 false → 不出现该元素 */
testExtra('183 渲染 smoke 非 stale 不出现提示条', () => {
  const cap = smokeResult && smokeResult.noStaleCapture;
  assert.ok(cap, 'smoke 未渲染非 stale 会话');
  assert.equal(cap.nodes.filter((n) => n.props && n.props['data-gt'] === 'stale-version').length, 0,
    'stale=false 时不许渲染提示条');
  const text = cap.text.join(' ');
  assert.ok(text.indexOf('重启') < 0, '不该出现重启文案');
  assert.ok(text.indexOf('1.12.1') < 0, '不该出现磁盘版本号');
  // 老 Host 的 /health 没有 stale / repoVersion：面板行为必须与升级前完全一致（静默）
  const legacy = smokeResult && smokeResult.plainCapture;
  assert.ok(legacy, 'smoke 未渲染普通会话');
  assert.equal(legacy.nodes.filter((n) => n.props && n.props['data-gt'] === 'stale-version').length, 0,
    '没有 health 数据时不许渲染提示条');
});

/* 184. 关闭后的记忆键包含版本号（下次真升级会重新提示） */
testExtra('184 关闭记忆键带版本号', () => {
  const key = X.staleDismissKey('1.12.1');
  assert.ok(key.indexOf('1.12.1') >= 0, '记忆键必须含 repoVersion，实际 ' + key);
  assert.notEqual(X.staleDismissKey('1.13.0'), key, '不同版本必须是不同键（否则永久静音）');
  assert.equal(X.staleDismissKey(''), '', '没有版本号时不该产生键');
  assert.equal(X.staleDismissKey(null), '');
  assert.equal(X.staleDismissKey(42), '');
  // 端到端：点掉过这个版本 → 同一份 stale 数据也不再出现
  const cap = smokeResult && smokeResult.staleDismissedCapture;
  assert.ok(cap, 'smoke 未渲染「已点掉」会话');
  assert.equal(cap.nodes.filter((n) => n.props && n.props['data-gt'] === 'stale-version').length, 0,
    '已点掉的版本不该再提示');
  // 真写进 localStorage 后读得回来；别的版本不受影响
  X.writeStaleDismissed('1.12.1');
  assert.equal(X.readStaleDismissed('1.12.1'), true);
  assert.equal(X.readStaleDismissed('1.13.0'), false, '别的版本不该被这次点掉影响');
});

/* 185. lastDiag.staleVersion 在有提示时等于 repo 版本 */
testExtra('185 lastDiag 暴露 staleVersion', () => {
  const d = smokeResult && smokeResult.staleDiag;
  assert.ok(d, 'lastDiag 没被写入（effect 没跑或调试口不可写）');
  assert.equal(d.staleVersion, '1.12.1', 'staleVersion 应为磁盘版本，实际 ' + d.staleVersion);
  const off = smokeResult && smokeResult.noStaleDiag;
  assert.ok(off, '非 stale 会话的 lastDiag 没被写入');
  assert.equal(off.staleVersion, null, '不提示时 staleVersion 应为 null，实际 ' + off.staleVersion);
  // 不猜：stale=true 但缺 repoVersion 时也不上屏
  assert.equal(X.staleVersionText({ version: '1.9.0', repoVersion: null, stale: true }, 'zh'), '');
});

/* ================= 泳道「必须全色」的源码契约（186–192） =================
 * 用户反馈「子 agent 的颜色都淡了」。下面是**源码契约**断言，不是渲染验证：
 * vm sandbox 里 CSS 字符串不参与样式计算，JSX 的 opacity 也不进 lastDiag，
 * 所以「渲染出来一定是 1.0」这种断言只能造假 —— 假断言比没有更糟，故不做。
 * 这里只咬住 client.js 源码里的字面量：谁把透明度折扣加回去，谁在这里变红。
 * 具体数值一律以源码为准，不硬编码任务书里的写法。
 */

/** 按选择器取 CSS 规则块正文。选择器后允许空白，但必须紧跟左花括号，
 *  因此引号里的 className（.gt-lane-bar 出现在 JSX 里）不会被误命中。 */
function cssRuleBodies(selector) {
  const bodies = [];
  let from = 0;
  for (;;) {
    const at = src.indexOf(selector, from);
    if (at < 0) return bodies;
    let j = at + selector.length;
    while (j < src.length && /\s/.test(src[j])) j += 1;
    if (src[j] !== '{') { from = j; continue; }
    const end = src.indexOf('}', j);
    if (end < 0) return bodies;
    bodies.push(src.slice(j + 1, end));
    from = end + 1;
  }
}

/** 把 cond ? 压暗值 : 全色值 拆开；没有三元就返回 dim=null、full=整个字面量。 */
function splitOpacity(expr) {
  const s = String(expr || '').trim();
  const q = s.indexOf('?');
  if (q < 0) return { cond: null, dim: null, full: s };
  const rest = s.slice(q + 1);
  const c = rest.indexOf(':');
  if (c < 0) throw new Error('透明度三元表达式不完整: ' + s);
  return { cond: s.slice(0, q).trim(), dim: rest.slice(0, c).trim(), full: rest.slice(c + 1).trim() };
}

function opacityNumber(text, label) {
  const n = Number(String(text).trim());
  if (!isFinite(n)) throw new Error(label + ' 不是数字字面量: ' + text);
  return n;
}

/** 泳道竖线：key: 'lane-' + lane.index 那个 path 上的 opacity。 */
function laneLineOpacity() {
  const m = /key: 'lane-' \+ lane\.index,[\s\S]{0,600}?opacity: ([^,\n]+),/.exec(src);
  assert.ok(m, '找不到泳道竖线的 opacity（源码结构变了？先修断言，别让它空转）');
  return m[1].trim();
}

/** 分叉/合流虚线：path 上只引用局部变量，要再追它的赋值。 */
function forkDashOpacity() {
  const m = /key: 'fork-' \+ lane\.index,[\s\S]{0,400}?opacity: ([A-Za-z_$][\w$]*)/.exec(src);
  assert.ok(m, '找不到分叉虚线的 opacity');
  const name = m[1];
  const decl = new RegExp('(?:const|let|var)\\s+' + name + '\\s*=\\s*([^;\\n]+);').exec(src);
  assert.ok(decl, '分叉虚线的 ' + name + ' 找不到赋值');
  return decl[1].trim();
}

/* 186 CSS：泳道耗时条不再整体降透明（改前 opacity:.85） */
testExtra('186 CSS .gt-lane-bar 不带 opacity', () => {
  const bodies = cssRuleBodies('.gt-lane-bar');
  assert.ok(bodies.length >= 1, '找不到 .gt-lane-bar 规则块，断言不能空转');
  bodies.forEach((b) => assert.ok(!/opacity/i.test(b), '.gt-lane-bar 的透明度又加回来了: ' + b.trim()));
});

/* 187 CSS：tool 小圆点不再整体降透明（改前 opacity:.75） */
testExtra('187 CSS .gt-g.tool 不带 opacity', () => {
  const bodies = cssRuleBodies('.gt-g.tool');
  assert.ok(bodies.length >= 1, '找不到 .gt-g.tool 规则块，断言不能空转');
  bodies.forEach((b) => assert.ok(!/opacity/i.test(b), '.gt-g.tool 的透明度又加回来了: ' + b.trim()));
});

/* 188 泳道竖线：非聚焦分支必须 1（原来 0.8，看着发灰） */
testExtra('188 泳道竖线非聚焦透明度是 1', () => {
  const t = splitOpacity(laneLineOpacity());
  assert.ok(t.cond && t.cond.indexOf('dimmed') >= 0, '竖线 opacity 不再按 dimmed 区分: ' + (t.cond || '无三元'));
  assert.equal(opacityNumber(t.full, '竖线非聚焦透明度'), 1, '竖线非聚焦态必须全色，实际 ' + t.full);
});

/* 189 分叉/合流虚线：同上（原来 0.9） */
testExtra('189 分叉虚线非聚焦透明度是 1', () => {
  const t = splitOpacity(forkDashOpacity());
  assert.ok(t.cond && t.cond.indexOf('dimmed') >= 0, '虚线 opacity 不再按 dimmed 区分: ' + (t.cond || '无三元'));
  assert.equal(opacityNumber(t.full, '虚线非聚焦透明度'), 1, '虚线非聚焦态必须全色，实际 ' + t.full);
});

/* 190 没把 focus 语义改坏：聚焦态仍压暗（0 < v < 1），不是全 1 */
testExtra('190 聚焦态仍然压暗（未退化成全 1）', () => {
  [['竖线', laneLineOpacity()], ['虚线', forkDashOpacity()]].forEach((pair) => {
    const t = splitOpacity(pair[1]);
    const v = opacityNumber(t.dim, pair[0] + '聚焦透明度');
    assert.ok(v > 0 && v < 1, pair[0] + '聚焦态应压暗但可见（0<v<1），实际 ' + v);
  });
});

/* 191 泳道光束 glow：模糊上限 1.5（2.2 会把泳道色晕成灰白）。
 *     注意 #gt-beam-glow（2.6）是飞行动效光晕，语义不同，不在本条范围。 */
testExtra('191 gt-glow 的 feGaussianBlur 不超过 1.5', () => {
  const m = /id: 'gt-glow'[\s\S]{0,400}?stdDeviation: '([\d.]+)'/.exec(src);
  assert.ok(m, '找不到 #gt-glow 的 feGaussianBlur');
  const n = opacityNumber(m[1], 'gt-glow stdDeviation');
  assert.ok(n > 0, 'gt-glow 的 stdDeviation 不能为 0: ' + n);
  assert.ok(n <= 1.5, 'gt-glow 模糊又调大到 ' + n + '（上限 1.5）');
});

/* 192 兜底：耗时条的内联 style 也不许写 opacity */
testExtra('192 .gt-lane-bar 内联 style 不带 opacity', () => {
  const m = /className: 'gt-lane-bar'[\s\S]{0,300}?style: \{([^}]*)\}/.exec(src);
  assert.ok(m, '找不到 .gt-lane-bar 的内联 style');
  assert.ok(!/opacity/i.test(m[1]), '耗时条把透明度写进了内联 style: ' + m[1].trim());
});

/* ===== 193–196 流动光束：占空比 / 节奏 / 颜色来源 =====
 * 用户反馈「子 agent 的颜色都淡了」。前一轮修了 4 处透明度折扣；
 * 剩下的光束是子 agent 运行中的视觉标识，原先 '12 110' 只有 ~10% 占空比：
 * 450px 的路径上约 44px 有颜色，再叠一层 glow 模糊就只剩几个淡糊块。
 * 这几条断的是「性质」（占空比 / 周期 / 颜色来源），不是某次运行的魔数。
 */

/** 流动光线的渲染块：从唯一的 key: b.key 取到 className: 'gt-beam'，只包一条 path。 */
function beamPathSource() {
  const at = src.indexOf('key: b.key');
  assert.ok(at > 0, '找不到流动光线的 key: b.key（源码结构变了？先修断言，别让它空转）');
  const cls = src.indexOf("className: 'gt-beam'", at);
  assert.ok(cls > at, '流动光线块里没有 className: gt-beam（锚点取错了？）');
  return src.slice(at, cls + 30);
}

/** 从光线路径里读出 dasharray 的「实线段 空档段」两个长度。 */
function beamDashPair() {
  const m = /strokeDasharray:\s*'([\d.]+)\s+([\d.]+)'/.exec(beamPathSource());
  assert.ok(m, "流动光线没有 strokeDasharray，或格式不是 '<a> <b>'");
  const on = Number(m[1]);
  const off = Number(m[2]);
  assert.ok(isFinite(on) && isFinite(off) && on > 0 && off > 0,
    'dasharray 不是两个正数: ' + m[1] + ' / ' + m[2]);
  return [on, off];
}

/* 193 占空比：可见段 / 周期 >= 15%（原先 12/122 ≈ 9.8%） */
testExtra('193 光束 dasharray 占空比 >= 15%', () => {
  const pair = beamDashPair();
  const duty = pair[0] / (pair[0] + pair[1]);
  assert.ok(duty >= 0.15,
    '光束占空比只有 ' + (duty * 100).toFixed(1) + '%（应 >= 15%），又会淡成几个糊块');
});

/* 194 调大占空比不能把流动节奏改坏：周期仍在 90..160 */
testExtra('194 光束周期仍在 90..160', () => {
  const pair = beamDashPair();
  const period = pair[0] + pair[1];
  assert.ok(period >= 90 && period <= 160,
    '光束周期 ' + period + ' 跑出 90..160，流动节奏变了');
});

/* 195 光束颜色取自泳道色：来源对象必须是 color: lane.color，不许写死字面量 */
testExtra('195 光束颜色取自泳道色而非写死', () => {
  const m = /beams\.push\(\{[\s\S]{0,200}?\}\)/.exec(src);
  assert.ok(m, '找不到光束的来源对象 beams.push({...})');
  assert.ok(/color:\s*lane\.color/.test(m[0]), '光束颜色没取自 lane.color: ' + m[0].trim());
  assert.ok(!/#[0-9A-Fa-f]{6}/.test(m[0]), '光束来源对象里写死了色值: ' + m[0].trim());
});

/* 196 光线路径本身也走 b.color，不许回落成固定色 */
testExtra('196 光束路径 stroke 用 b.color', () => {
  const m = /stroke:\s*([^,\n]+),/.exec(beamPathSource());
  assert.ok(m, '找不到光线路径的 stroke');
  const expr = m[1].trim();
  assert.ok(/^[A-Za-z_$][\w$]*\.color$/.test(expr), '光束 stroke 不是「<对象>.color」而是 ' + expr);
});

/* ===== 197–199 「UI 文案不能承诺做不到的动作」的源码契约 =====
 * 会话面板底部文案曾写「Enter 打开」，但 DSH 没有切换会话的接口（见 openSessionRow 的注释）：
 * ctx.sidebarRight 只有 openTab（开本插件自己的标签），ctx.sessions 没有切会话的方法。
 * 点一行真实发生的事只有「选中」，多出来的内容只有一行派发摘要。
 *
 * 这几条断的是**性质**，不是某句文案：措辞怎么改（「点一行看派发」→「选中查看派发」）
 * 都不会红；只有「又承诺一个做不到的动作」才红。断死整句文案的写法在本项目已经假红过几次。
 */

/** 取某个 `字段: '字面量'` 的全部字符串值（zh / en 各一处，将来多语言会更多）。 */
function fieldStringValues(field) {
  const out = [];
  const re = new RegExp(field + '\\s*:\\s*([\'"])([\\s\\S]*?)\\1', 'g');
  let m = re.exec(src);
  while (m) {
    out.push(m[2]);
    m = re.exec(src);
  }
  return out;
}

/** 按名字取 `const 名 = function (...) { ... }` 的函数体：花括号配平，不依赖缩进与换行。 */
function fnBodySource(name) {
  const at = src.indexOf('const ' + name + ' = function');
  assert.ok(at >= 0, '找不到 const ' + name + ' = function（源码结构变了？先修断言，别让它空转）');
  const open = src.indexOf('{', at);
  assert.ok(open > at, name + ' 的函数体缺少左花括号');
  let depth = 0;
  for (let i = open; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(open + 1, i);
    }
  }
  throw new Error(name + ' 的函数体花括号没配平');
}

/* 197 底部文案不许说「打开」/ open：承诺一个做不到的动作比不承诺更糟 */
testExtra('197 sessionsFoot 不承诺「打开」会话', () => {
  const values = fieldStringValues('sessionsFoot');
  assert.ok(values.length >= 2, 'sessionsFoot 应中英各一处，实际取到 ' + values.length + ' 处');
  values.forEach((v) => {
    assert.ok(v.trim().length > 0, 'sessionsFoot 出现空文案，等于没说');
    assert.ok(!/打开/.test(v), 'sessionsFoot 又承诺「打开」了: ' + v);
    assert.ok(!/open/i.test(v), 'sessionsFoot 又承诺 open 了: ' + v);
  });
});

/* 198 实现里不许出现「切会话」的调用：真接上切换能力时，必须先改文案（197）再改实现 */
testExtra('198 openSessionRow 不调用切换会话的接口', () => {
  const body = fnBodySource('openSessionRow');
  assert.ok(!/openSession|openTab|switchSession|sessions\s*\.\s*open/.test(body),
    'openSessionRow 出现了会话切换调用：接上能力后要同步改底部文案（197 会拦着「打开」），不许让文案继续只承诺「看派发结构」: '
      + body.trim());
});

/* 199 点一行至少真的会「选中」：否则「点一行看派发结构」同样是假承诺 */
testExtra('199 openSessionRow 真的会选中', () => {
  const body = fnBodySource('openSessionRow');
  assert.ok(/setSessSel\s*\(/.test(body), 'openSessionRow 不再调用 setSessSel，点一行什么都不做了: ' + body.trim());
});

/* ===== 200–205 「样本不足不显示，绝不伪造 0」——dispatchSummaryText 的空串契约 =====
 * 这个函数在样本不足 / 老 Host 没有字段时返回空串，调用方据此整条不渲染。
 * 它有一个「看起来像 bug」的外表：明明有数据却不显示。后来人很容易把它当缺陷「修」成
 *   num(dispatch.count, 0)   ← 把缺失当 0
 * 于是用户看到「派发 0 次 · 0 批」这种假信息，正好踩碎本项目「算不出来就给 null，绝不伪造 0」的第一原则。
 * 下面 6 条守的就是这条边界：缺字段 / 坏形状一律空串，只有四个数都真的存在才出文案。
 * 断的是性质（空串 / 非空 / 数字可见），不断完整措辞 —— 措辞会变，性质不该变。
 */

/* 200 comparable 不为 true（样本不足）→ 空串，不占位 */
testExtra('200 dispatchSummaryText 样本不足不给文案', () => {
  const s = X.dispatchSummaryText({
    count: 2, batches: 1, parallelBatches: 1, parallelism: 100, maxConcurrency: 2, comparable: false,
  }, 'zh');
  assert.strictEqual(s, '', 'comparable=false 必须整条不渲染，实际: ' + s);
  assert.equal(typeof s, 'string', '返回类型必须是字符串（调用方直接判断真值）');
});

/* 201 comparable 字段缺失（老 Host 的旧 payload）→ 空串，不能默认当成可比 */
testExtra('201 dispatchSummaryText 缺 comparable 字段 → 空串', () => {
  const s = X.dispatchSummaryText({ count: 10, batches: 5, parallelism: 50, maxConcurrency: 4 }, 'zh');
  assert.strictEqual(s, '', '没有 comparable 就是样本不可比，不许显示，实际: ' + s);
});

/* 202 dispatch 整个是 null / undefined（老 Host / 还没拉到）→ 空串 */
testExtra('202 dispatchSummaryText 老 Host 没有 dispatch → 空串', () => {
  assert.strictEqual(X.dispatchSummaryText(null, 'zh'), '');
  assert.strictEqual(X.dispatchSummaryText(undefined, 'zh'), '');
  assert.strictEqual(X.dispatchSummaryText(null, 'en'), '');
  assert.strictEqual(X.dispatchSummaryText(undefined, 'en'), '');
});

/* 203 形状坏了（字符串 / 数字 / 数组）→ 空串，且不许抛异常把整条会话视图打挂 */
testExtra('203 dispatchSummaryText 形状坏了返回空串不抛', () => {
  [['字符串', '89'], ['数字', 89], ['布尔', true], ['数组', []],
    /* 函数不是数据记录（typeof 是 'function'）。带着 comparable / 四个数的函数能绕过
     * 「comparable !== true」那条兜底，只有显式的 typeof !== 'object' 拦得住 ——
     * 删掉那条守卫，这一项立刻红。 */
    ['函数带字段', Object.assign(function () {}, {
      comparable: true, count: 10, batches: 5, parallelism: 50, maxConcurrency: 4,
    })],
  ].forEach((pair) => {
    let out;
    assert.doesNotThrow(() => { out = X.dispatchSummaryText(pair[1], 'zh'); },
      '非对象输入（' + pair[0] + '）把 dispatchSummaryText 抛挂了');
    assert.strictEqual(out, '', pair[0] + ' 这种坏形状必须给空串，实际: ' + out);
  });
});

/* 204 comparable true 但数字字段是 null → 空串（重点：null 不是 0，不能拿 0 顶） */
testExtra('204 dispatchSummaryText 数字字段 null 不当 0', () => {
  const base = { comparable: true, count: 10, batches: 5, parallelism: 50, maxConcurrency: 4 };
  // 四个字段轮流置 null：任意一个缺失都不许出文案
  ['count', 'batches', 'parallelism', 'maxConcurrency'].forEach((field) => {
    const d = Object.assign({}, base);
    d[field] = null;
    assert.strictEqual(X.dispatchSummaryText(d, 'zh'), '',
      field + '=null 被当成了 0 显示出来（伪造数据）');
  });
  // 老 Host 压根没有这个键（undefined）与 nan，同样空串
  const miss = Object.assign({}, base);
  delete miss.maxConcurrency;
  assert.strictEqual(X.dispatchSummaryText(miss, 'zh'), '', 'maxConcurrency 缺失不许补 0');
  assert.strictEqual(X.dispatchSummaryText(Object.assign({}, base, { count: NaN }), 'zh'), '', 'NaN 不是 0');
});

/* 205 四个数齐全 → 非空，且 zh / en 两套文案都能看出 count 与 batches（文案措辞本身不断死） */
testExtra('205 dispatchSummaryText 四数齐全才出文案（zh / en）', () => {
  const d = { comparable: true, count: 128, batches: 46, parallelism: 62, maxConcurrency: 7 };
  ['zh', 'en'].forEach((lang) => {
    const s = X.dispatchSummaryText(d, lang);
    assert.equal(typeof s, 'string', lang + ' 返回类型不是字符串');
    assert.ok(s.length > 0, lang + ' 四个数齐全却整条不显示（调用方会因此丢信息）');
    assert.ok(s.indexOf('128') >= 0, lang + ' 文案里看不到派发数 128: ' + s);
    assert.ok(s.indexOf('46') >= 0, lang + ' 文案里看不到批数 46: ' + s);
    assert.ok(s.indexOf('62') >= 0, lang + ' 文案里看不到并行度 62: ' + s);
  });
  assert.notEqual(X.dispatchSummaryText(d, 'zh'), X.dispatchSummaryText(d, 'en'),
    'zh / en 必须是两套文案（同一套说明 STRINGS 的那套键没生效）');
});


/* ===== 206–212：版本提示的「生命周期」契约（与 179–185 不重复） =====
 * 179–185 证的是「该显示时显示、点掉后不显示、键里带版本号」。这里补最容易悄悄退化的另一半：
 * 什么输入**不该**显示（半截提示 / 假提示）、两个版本号相同时 Host 响应自相矛盾怎么办、
 * 以及记忆键到底和版本号怎么绑（键退化成固定串 = 升级一次之后永远不再提示，界面上毫无异常）。
 * 纯函数 + localStorage 两层，不依赖渲染 smoke。 */

/* 206 stale 必须是布尔 true：字符串 "true" / "1" / 数字 / null 都不是 true（JSON 里 typeof 常错） */
testExtra('206 stale 非布尔 true 一律空串', () => {
  const values = [
    ['字符串 "true"', 'true'],
    ['字符串 "1"', '1'],
    ['数字 1', 1],
    ['数字 0', 0],
    ['null', null],
    ['undefined', undefined],
    ['布尔 false', false],
  ];
  values.forEach((pair) => {
    ['zh', 'en'].forEach((lang) => {
      assert.strictEqual(
        X.staleVersionText({ version: '1.9.0', repoVersion: '1.21.0', stale: pair[1] }, lang), '',
        'stale=' + pair[0] + ' 不是布尔 true，却出了提示（' + lang + '）');
    });
  });
});

/* 207 stale=true 但版本号不是「非空字符串」→ 空串（绝不能拼出「更新到 null」这种半截提示） */
testExtra('207 stale=true 但版本号不成形 → 空串', () => {
  const bad = [
    ['repoVersion 空串', { version: '1.9.0', repoVersion: '', stale: true }],
    ['version 空串', { version: '', repoVersion: '1.21.0', stale: true }],
    ['repoVersion 是数字', { version: '1.9.0', repoVersion: 121, stale: true }],
    ['version 是数字', { version: 1.9, repoVersion: '1.21.0', stale: true }],
    ['repoVersion 是对象', { version: '1.9.0', repoVersion: { v: '1.21.0' }, stale: true }],
  ];
  bad.forEach((pair) => {
    ['zh', 'en'].forEach((lang) => {
      assert.strictEqual(X.staleVersionText(pair[1], lang), '',
        pair[0] + ' 时不许上屏（' + lang + '），半截提示比不提示更伤');
    });
  });
});

/* 208 stale=true 但两个版本号相同 → 按代码现行为照常提示（Host 的矛盾响应，UI 不替它猜）
 * 记录真实口径：stale 是 Host 给的布尔诊断，面板只信它 + 两个非空版本号，不做「相等就压掉」。 */
testExtra('208 stale=true 且两版本相同 → 照常提示（不猜 Host 意图）', () => {
  const same = { version: '1.21.0', repoVersion: '1.21.0', stale: true };
  const zh = X.staleVersionText(same, 'zh');
  assert.ok(zh.length > 0, '现实现是照 stale 提示，不是按版本相等压掉；行为变了要同步改这里');
  assert.strictEqual(zh.split('1.21.0').length - 1, 2, '两处版本号都应是同一个值，用户才看得出矛盾: ' + zh);
  const en = X.staleVersionText(same, 'en');
  assert.ok(en.length > 0, 'en 同样照提示');
  assert.strictEqual(en.split('1.21.0').length - 1, 2, 'en 也是两处同一版本号: ' + en);
});

/* 209 记忆键与版本绑定：同一版本幂等、带空白归一、结构是「前缀 + 完整版本号」
 * 若退化成固定串（忽略版本），升级后提示永远不再出现 —— 最隐蔽的失效方式。 */
testExtra('209 dismiss 键幂等 / 去空白 / 前缀+完整版本号', () => {
  const v = '1.21.0';
  const k1 = X.staleDismissKey(v);
  assert.ok(k1, '有版本号却拿不到键（等于每次都要重新弹）');
  assert.strictEqual(X.staleDismissKey(v), k1, '同一版本调两次必须是同一个键（幂等）');
  assert.strictEqual(X.staleDismissKey('  1.21.0  '), k1,
    'Host 返回值带前后空白时必须归一，否则会另生一把键、点掉也不生效');
  assert.ok(k1.startsWith(X.STALE_DISMISS_PREFIX), '键必须以固定前缀开头，实际 ' + k1);
  assert.ok(k1.endsWith(v), '键必须以完整版本号结尾（否则升级边界会串版本）: ' + k1);
});

/* 210 前缀相似的版本号不许撞键（'1.2' / '1.21' / '1.21.0' / 预发布 / 构建元数据） */
testExtra('210 前缀相似 / 预发布版本不撞键', () => {
  const seen = new Map();
  ['1.2', '1.21', '1.21.0', '1.21.0-rc.1', '1.21.0+build.7'].forEach((v) => {
    const k = X.staleDismissKey(v);
    assert.ok(k, v + ' 没产生键');
    assert.strictEqual(seen.has(k), false,
      v + ' 与 ' + seen.get(k) + ' 共用了同一个键（键没绑到完整版本号）');
    seen.set(k, v);
  });
});

/* 211 升级链路：点掉旧版本不能吞掉新版本的提示 */
testExtra('211 点掉旧版本不吞新版本提示', () => {
  const prefix = X.STALE_DISMISS_PREFIX;
  ['1.20.0', '1.21.0', '1.21.0-rc.1'].forEach((v) => storage.delete(prefix + v));
  try {
    X.writeStaleDismissed('1.20.0');
    assert.strictEqual(X.readStaleDismissed('1.20.0'), true, '点掉过的版本必须记得住');
    assert.strictEqual(X.readStaleDismissed('1.21.0'), false,
      '升级到 1.21.0 后必须重新提示，否则用户永远看不到新功能');
    assert.strictEqual(X.readStaleDismissed('1.21.0-rc.1'), false, '预发布版同样不该被旧键吞掉');
    X.writeStaleDismissed('1.21.0');
    assert.strictEqual(X.readStaleDismissed('1.21.0'), true, '新版本也要能点掉');
  } finally {
    ['1.20.0', '1.21.0', '1.21.0-rc.1'].forEach((v) => storage.delete(prefix + v));
  }
});

/* 212 localStorage 抛错（隐私模式 / 被策略禁用）→ 读当「没点掉过」、写不抛，面板不许挂 */
testExtra('212 localStorage 抛错时读 false / 写不抛', () => {
  const real = win.localStorage;
  const boom = () => { throw new Error('SecurityError: localStorage 不可用'); };
  try {
    win.localStorage = { getItem: boom, setItem: boom };
    let read;
    assert.doesNotThrow(() => { read = X.readStaleDismissed('9.9.9'); },
      '读 localStorage 抛错时把面板打挂了');
    assert.strictEqual(read, false, '读失败一律当「没点掉过」，实际 ' + read);
    assert.doesNotThrow(() => { X.writeStaleDismissed('9.9.9'); },
      '写失败不许抛（隐私模式下点「知道了」不能崩）');
  } finally {
    win.localStorage = real;
  }
});

/* ===== 213–218：每轮调用数（/stats 顶层 callsPerTurn）的空串契约 =====
 * 与 200–205（dispatch）同一条规矩：Host 没给 / 解不出来 / 形状不对 → 整条不渲染。
 * 多出来的一条边界是「实测 0」：有轮次但一次工具都没调，Host 会明确给 0。
 * 0 是事实、null 才是空白 —— 把 0 一起压掉同样是在改数据，所以两种都要钉住。 */

/* 213 null / undefined（turns.count 为 0、calls 解不出来、老 Host 没这个字段）→ 空串 */
testExtra('213 callsPerTurnText null / undefined → 空串', () => {
  ['zh', 'en'].forEach((lang) => {
    assert.strictEqual(X.callsPerTurnText(null, lang), '', 'null 被画成了文案（' + lang + '）');
    assert.strictEqual(X.callsPerTurnText(undefined, lang), '', 'undefined 被画成了文案（' + lang + '）');
  });
});

/* 214 缺字段 / 坏形状一律空串，且不许抛 —— 字符串 "48.8" 绝不能被当数字用 */
testExtra('214 callsPerTurnText 缺字段 / 坏形状 → 空串', () => {
  const bad = [
    ['缺字段', ({}).callsPerTurn],
    ['字符串 "48.8"', '48.8'],
    ['数字字符串 "0"', '0'],
    ['布尔 true', true],
    ['空对象', {}],
    ['数组', [48.8]],
    ['NaN', NaN],
    ['Infinity', Infinity],
    ['负数', -1],
  ];
  bad.forEach((pair) => {
    ['zh', 'en'].forEach((lang) => {
      let out;
      assert.doesNotThrow(() => { out = X.callsPerTurnText(pair[1], lang); },
        pair[0] + ' 把 callsPerTurnText 抛挂了（' + lang + '）');
      assert.strictEqual(out, '', pair[0] + ' 不是有限数字却出了文案：' + out);
    });
  });
});

/* 215 正常值 48.8：中英各一句，串里必须带 48.8（只断数字，不断整句） */
testExtra('215 callsPerTurnText 正常值中英都带 48.8', () => {
  const zh = X.callsPerTurnText(48.8, 'zh');
  const en = X.callsPerTurnText(48.8, 'en');
  assert.ok(zh.length > 0, '正常值 zh 不出文案');
  assert.ok(en.length > 0, '正常值 en 不出文案');
  assert.ok(zh.indexOf('48.8') >= 0, 'zh 文案丢了数字: ' + zh);
  assert.ok(en.indexOf('48.8') >= 0, 'en 文案丢了数字: ' + en);
  assert.notStrictEqual(zh, en, '中英文案不该相同');
  // 语言缺失 / 未知按 zh（与 dispatchSummaryText / t() 一致）
  assert.strictEqual(X.callsPerTurnText(48.8, null), zh);
  assert.strictEqual(X.callsPerTurnText(48.8, 'fr'), zh);
});

/* 216 一位小数口径；实测 0 上屏、null 不上屏（两者在数据层就不是一回事） */
testExtra('216 callsPerTurnText 一位小数；实测 0 上屏、null 不上屏', () => {
  const rounded = X.callsPerTurnText(48.84, 'en');
  assert.ok(rounded.indexOf('48.8') >= 0, 'Host 契约是一位小数，实际: ' + rounded);
  assert.strictEqual(rounded.indexOf('48.84'), -1, '四位小数被原样画出来了: ' + rounded);
  const whole = X.callsPerTurnText(50, 'en');
  assert.strictEqual(whole.indexOf('50.0'), -1, '整数不该补成 50.0: ' + whole);
  assert.ok(whole.indexOf('50') >= 0, '整数 50 丢了数字: ' + whole);
  const zero = X.callsPerTurnText(0, 'zh');
  assert.ok(zero.length > 0, '实测 0（有轮次、一次工具没调）是事实，不该被压成空白');
  assert.ok(zero.indexOf('0') >= 0, '实测 0 的文案里没有 0: ' + zero);
  assert.strictEqual(X.callsPerTurnText(null, 'zh'), '', 'null 才是没测出来，必须空白');
});

/* 217 两套 STRINGS 都有这个键，且都带 {callsPerTurn} 占位（键集相等由 extra 1 守着） */
testExtra('217 STRINGS 中英都有 sessionsCallsPerTurn', () => {
  ['zh', 'en'].forEach((lang) => {
    const table = X.STRINGS[lang];
    assert.ok(table && typeof table === 'object', lang + ' 文案表缺失');
    assert.ok(Object.prototype.hasOwnProperty.call(table, 'sessionsCallsPerTurn'),
      lang + ' 缺少 sessionsCallsPerTurn');
    const raw = table.sessionsCallsPerTurn;
    assert.strictEqual(typeof raw, 'string', lang + ' 的 sessionsCallsPerTurn 不是字符串');
    assert.ok(raw.indexOf('{callsPerTurn}') >= 0, lang + ' 的文案没有 {callsPerTurn} 占位: ' + raw);
  });
});

/* 218 渲染侧：拿不到 /stats（老 Host / 没有 fetch）时这一行整条不出现 */
testExtra('218 渲染 smoke 无 /stats 时不出现每轮调用数', () => {
  const cap = smokeResult && smokeResult.sessionsCapture;
  assert.ok(cap, '缺少会话视图渲染捕获');
  const n = cap.nodes.filter((x) => x.props && x.props['data-gt'] === 'sessions-calls').length;
  assert.strictEqual(n, 0, '拉不到 callsPerTurn 时不许出现占位行，实际 ' + n);
});

/* 219 retries 为 null / 缺失 / 坏形状 → 整条空串（不抛、不补 0） */
testExtra('219 retries 缺失或坏形状 → 空串', () => {
  const bad = [
    undefined, null, '35', 35, true, [], [{ total: 35 }], {}, { kinds: 2 },
    { total: NaN }, { total: Infinity }, { total: '35', kinds: 2 }, { total: -1 },
  ];
  bad.forEach((v) => {
    assert.strictEqual(X.retrySummaryText(v, 'zh'), '', '坏形状不该出文案: ' + JSON.stringify(v));
    assert.strictEqual(X.retrySummaryText(v, 'en'), '', '坏形状不该出文案(en): ' + JSON.stringify(v));
  });
  /* 数组即使自带 total / kinds 也不是 retries 对象：typeof total 那条挡不住它，
   * 只有 Array.isArray(retries) 这条守卫能拦（删掉它这一条就红）。 */
  const arrWithTotal = Object.assign([], { total: 35, kinds: 2 });
  assert.strictEqual(X.retrySummaryText(arrWithTotal, 'zh'), '', '数组带 total 也不是 retries 对象');
  assert.strictEqual(X.retrySummaryText(arrWithTotal, 'en'), '', '数组带 total 也不是 retries 对象(en)');
});

/* 220 有效数据 {total:35,kinds:2} → 非空，中英都看得见 35 与 2（只断数字可见） */
testExtra('220 {total:35,kinds:2} 中英都看得见 35 和 2', () => {
  const zh = X.retrySummaryText({ total: 35, kinds: 2, byCode: { TRANSPORT: 30, SERVER: 5 } }, 'zh');
  assert.ok(zh.length > 0, '有效数据不该是空串');
  assert.ok(zh.indexOf('35') >= 0, '缺少次数 35: ' + zh);
  assert.ok(zh.indexOf('2') >= 0, '缺少种类数 2: ' + zh);
  assert.strictEqual(zh.indexOf('多种原因并存'), -1, '2 种不该报「多种原因并存」: ' + zh);
  const en = X.retrySummaryText({ total: 35, kinds: 2 }, 'en');
  assert.ok(en.length > 0, 'en 有效数据不该是空串');
  assert.ok(en.indexOf('35') >= 0, 'en 缺少次数 35: ' + en);
  assert.ok(en.indexOf('2') >= 0, 'en 缺少种类数 2: ' + en);
  assert.strictEqual(en.indexOf('mixed causes'), -1, 'en 2 种不该报 mixed causes: ' + en);
});

/* 221 kinds>=3 才出现「多种原因并存」；kinds 1/2 不出现（中英各跑一次） */
testExtra('221 kinds>=3 才出现「多种原因并存」', () => {
  ['zh', 'en'].forEach((lang) => {
    const note = lang === 'zh' ? '多种原因并存' : 'mixed causes';
    [3, 4].forEach((k) => {
      const s = X.retrySummaryText({ total: 35, kinds: k }, lang);
      assert.ok(s.indexOf(note) >= 0, lang + ' kinds=' + k + ' 缺少提示: ' + s);
    });
    [1, 2].forEach((k) => {
      const s = X.retrySummaryText({ total: 35, kinds: k }, lang);
      assert.strictEqual(s.indexOf(note), -1, lang + ' kinds=' + k + ' 不该有提示: ' + s);
      assert.ok(s.indexOf('35') >= 0, lang + ' kinds=' + k + ' 丢了次数: ' + s);
    });
  });
});

/* 222 {total:0,kinds:0,byCode:{}} 是有效数据 → 照样上屏；kinds 缺失但 total 有效 → 只说次数 */
testExtra('222 0 重试照样上屏，kinds 缺失不补 0 种', () => {
  const zeroZh = X.retrySummaryText({ total: 0, kinds: 0, byCode: {} }, 'zh');
  assert.ok(zeroZh.length > 0, '0 重试是有效数据，不该整条消失');
  assert.ok(zeroZh.indexOf('0') >= 0, '0 重试的文案里没有 0: ' + zeroZh);
  assert.strictEqual(zeroZh.indexOf('种原因'), -1, '0 重试不该报「0 种原因」: ' + zeroZh);
  const zeroEn = X.retrySummaryText({ total: 0, kinds: 0, byCode: {} }, 'en');
  assert.ok(zeroEn.indexOf('0') >= 0, 'en 0 重试丢了数字: ' + zeroEn);
  assert.ok(zeroEn.indexOf('retries') >= 0, 'en 0 重试丢了 retries: ' + zeroEn);
  const noKinds = X.retrySummaryText({ total: 12 }, 'zh');
  assert.ok(noKinds.indexOf('12') >= 0, '缺少次数 12: ' + noKinds);
  assert.strictEqual(noKinds.indexOf('种原因'), -1, 'kinds 缺失时不许编出种类数: ' + noKinds);
  const nanKinds = X.retrySummaryText({ total: 12, kinds: NaN }, 'zh');
  assert.strictEqual(nanKinds.indexOf('种原因'), -1, 'kinds=NaN 时不许编出种类数: ' + nanKinds);
});

/* 223 三套文案中英都有，且占位符齐全（键集相等由 extra 1 守着） */
testExtra('223 STRINGS 中英都有 retries 文案与占位符', () => {
  ['zh', 'en'].forEach((lang) => {
    const table = X.STRINGS[lang];
    assert.ok(table && typeof table === 'object', lang + ' 文案表缺失');
    const need = {
      sessionsRetriesCount: ['{total}'],
      sessionsRetries: ['{total}', '{kinds}'],
      sessionsRetriesMixed: ['{total}', '{kinds}'],
    };
    Object.keys(need).forEach((key) => {
      assert.ok(Object.prototype.hasOwnProperty.call(table, key), lang + ' 缺少 ' + key);
      const raw = table[key];
      assert.strictEqual(typeof raw, 'string', lang + ' 的 ' + key + ' 不是字符串');
      need[key].forEach((ph) => {
        assert.ok(raw.indexOf(ph) >= 0, lang + ' 的 ' + key + ' 没有 ' + ph + ': ' + raw);
      });
    });
  });
});

/* 224 渲染侧：拿不到 /stats（老 Host / 没有 fetch）时这一行整条不出现 */
testExtra('224 渲染 smoke 无 /stats 时不出现重试行', () => {
  const cap = smokeResult && smokeResult.sessionsCapture;
  assert.ok(cap, '缺少会话视图渲染捕获');
  const n = cap.nodes.filter((x) => x.props && x.props['data-gt'] === 'sessions-retries').length;
  assert.strictEqual(n, 0, '拉不到 retries 时不许出现占位行，实际 ' + n);
});

/* 225 纯函数已挂调试口；lang 非法时回落中文 */
testExtra('225 retrySummaryText 已挂调试口，非法 lang 回落中文', () => {
  assert.strictEqual(typeof X.retrySummaryText, 'function', '调试口没有 retrySummaryText');
  const s = X.retrySummaryText({ total: 3, kinds: 1 }, 'xx');
  assert.ok(s.indexOf('重试') >= 0, '非法 lang 应回落中文: ' + s);
  const en = X.retrySummaryText({ total: 3, kinds: 1 }, 'en');
  assert.ok(en.indexOf('retries') >= 0, 'en 文案缺失: ' + en);
});

/* 226 排序键文案：compactions / pressure 中英都是一条非空字符串 */
testExtra('226 排序文案 compactions / pressure 中英键都存在且非空', () => {
  ['zh', 'en'].forEach((lang) => {
    const table = X.STRINGS[lang];
    assert.ok(table && typeof table === 'object', lang + ' 文案表缺失');
    ['sessionsSortCompactions', 'sessionsSortPressure'].forEach((key) => {
      assert.ok(Object.prototype.hasOwnProperty.call(table, key), lang + ' 缺少 ' + key);
      const raw = table[key];
      assert.strictEqual(typeof raw, 'string', lang + ' 的 ' + key + ' 不是字符串');
      assert.ok(raw.trim().length > 0, lang + ' 的 ' + key + ' 是空串');
    });
  });
});

/* 227 pressure 的标签必须自证「与压缩次数相关」：pressure = compactions/records*1000，
 * 实测本机 200 个会话两者 Spearman ρ = 1.000（191/200 同值），本质是同序的两个排序键。
 * 这条断言的作用是：以后谁改这段文案，改到不带「压缩 / compactions」字样时会变红，
 * 逼他先想清楚要不要保留这个「两个排序结果一样」的说明。 */
testExtra('227 pressure 标签必须写明与压缩数相关（zh 含「压缩」，en 含 compactions）', () => {
  const zh = X.STRINGS.zh.sessionsSortPressure;
  const en = X.STRINGS.en.sessionsSortPressure;
  assert.ok(String(zh).indexOf('压缩') >= 0, 'zh pressure 标签没提压缩: ' + zh);
  assert.ok(String(en).toLowerCase().indexOf('compaction') >= 0, 'en pressure 标签没提 compactions: ' + en);
});

/* 228 标签还得放得下：.gt-sessions-sort 是 max-width:100% + 按内容取自然宽（v1.55.1 起，已没有像素上限），
 * 过长只会让下拉框按内容变宽、把 .gt-sessions-bar 挤到 flex-wrap 的第二行。换行不是错误，
 * 但没人会主动想让工具栏变两行，所以仍守一条经验上限（zh <= 12 字 / en <= 32 字符）。
 * 同时要求带「≈ / 同序」提示——只写「压缩」不够，用户仍不知道这两个排序结果一样。 */
testExtra('228 pressure 标签要短（能进下拉框）且带「≈/同序」提示', () => {
  const zh = X.STRINGS.zh.sessionsSortPressure;
  const en = X.STRINGS.en.sessionsSortPressure;
  assert.ok(zh.length <= 12, 'zh pressure 文案过长（下拉框按内容自适应，过长会把工具栏挤到换行）: ' + zh);
  assert.ok(en.length <= 32, 'en pressure 文案过长（下拉框按内容自适应，过长会把工具栏挤到换行）: ' + en);
  assert.ok(zh.indexOf('≈') >= 0 || zh.indexOf('同序') >= 0 || zh.indexOf('同') >= 0,
    'zh pressure 文案没提示与压缩次数同序: ' + zh);
  assert.ok(en.indexOf('≈') >= 0 || /same/i.test(en),
    'en pressure 文案没提示与 compactions 同序: ' + en);
});

/* ── 229~231 排序维度的区分度（v1.25 补）─────────────────────────────────────
 * 背景：/sessions 有 7 个排序键，其中 pressure = compactions / records * 1000，
 * 实测本机 200 个会话两者 Spearman ρ = 1.000 —— 它们不是两个独立维度。
 * 这里守的是**性质**，不是本机那组数字（数字随数据变，钉死会假红）：
 *   229 pressure 与 compactions 同序；230 pressureOf 的 null 语义；
 *   231 burn 三个分量里 records 权重最大。
 * 为什么 import index.js：pressure 与 burn 的真源都在 Host 半边（client.js 只展示）。
 * index.js 顶层只 import node 内置、没有副作用；不调 apply() 就不会注册路由。
 */
let HOST = null;
let HOST_ERR = null;
try {
  HOST = await import(new URL('../index.js', import.meta.url).href);
} catch (err) {
  HOST_ERR = err && err.message ? err.message : String(err);
}

/* 231 的探针：造 3 个临时会话（records / compactions / toolCalls 各占一个最大值），
 * 走真 route 跑一次 /git-tree/sessions?sort=burn，拿回相对先后。
 * 临时目录建在系统 tmp 下、finally 删掉，不落进仓库；GITTREE_SESSIONS_ROOT 与缓存原样还原。 */
const BURN_PROBE = await (async () => {
  if (!HOST || typeof HOST.apply !== 'function') return { error: 'index.js 没导出可用的 apply' };
  const root = fs.mkdtempSync(join(os.tmpdir(), 'gittree-dim-'));
  const prevRoot = process.env.GITTREE_SESSIONS_ROOT;
  try {
    const project = join(root, '--dim-project--');
    const rowsOf = (records, compactions, toolCalls) => {
      const list = [];
      for (let i = 0; i < records - compactions - toolCalls; i += 1) list.push({ type: 'step/start', data: {} });
      for (let i = 0; i < toolCalls; i += 1) list.push({ type: 'tool/call', data: { i: i } });
      for (let i = 0; i < compactions; i += 1) list.push({ type: 'compaction/start', data: {} });
      return list;
    };
    const writeSession = (id, records, compactions, toolCalls, ago) => {
      const dir = join(project, id);
      fs.mkdirSync(dir, { recursive: true });
      const file = join(dir, 'session.v1.jsonl');
      fs.writeFileSync(file, rowsOf(records, compactions, toolCalls).map((r) => JSON.stringify(r)).join('\n') + '\n');
      const at = new Date(Date.now() - ago);
      fs.utimesSync(file, at, at);
      fs.utimesSync(dir, at, at);
    };
    writeSession('dim-records', 1000, 0, 0, 3000);
    writeSession('dim-compactions', 100, 100, 0, 2000);
    writeSession('dim-toolcalls', 100, 0, 100, 1000);
    process.env.GITTREE_SESSIONS_ROOT = root;
    HOST.resetSessionsCache();
    const routes = [];
    HOST.apply({
      get: () => ({ requestRejection: () => undefined }),
      effect: (fn) => fn(),
      webServer: { register: (def) => { routes.push(def); return () => {}; } },
    });
    const route = routes.find((r) => r.kind === 'exact' && r.path === '/git-tree/sessions');
    if (!route) throw new Error('没注册 /git-tree/sessions');
    const req = {
      method: 'GET',
      url: '/git-tree/sessions?sort=burn&order=desc&limit=200',
      headers: {},
      async *[Symbol.asyncIterator]() {},
      resume() {},
    };
    let text = '';
    await route.handler(req, { statusCode: 0, setHeader: () => {}, end: (s) => { text = s; } });
    const body = JSON.parse(text);
    const list = Array.isArray(body.sessions) ? body.sessions : [];
    const byId = {};
    list.forEach((s) => { byId[s.id] = s; });
    return { byId, order: list.map((s) => s.id).join(',') };
  } catch (err) {
    return { error: err && err.message ? err.message : String(err) };
  } finally {
    if (prevRoot === undefined) delete process.env.GITTREE_SESSIONS_ROOT;
    else process.env.GITTREE_SESSIONS_ROOT = prevRoot;
    if (HOST && typeof HOST.resetSessionsCache === 'function') HOST.resetSessionsCache();
    fs.rmSync(root, { recursive: true, force: true });
  }
})();

/* 229 pressure 与 compactions 同序：records 相同时两种排序给出同一串 id。
 * 这条守的是「pressure 不是独立维度」这个已存在的事实 —— 如果以后有人改公式让它真的独立，
 * 它会红，提醒去更新 UI 里「≈压缩次数」的说明，而不是让两个选项继续骗人。 */
testExtra('229 pressureOf 与 compactions 同序（records 相同 / 差异不足以翻转）', () => {
  assert.ok(HOST && typeof HOST.pressureOf === 'function',
    'index.js 没有导出 pressureOf' + (HOST_ERR ? '：' + HOST_ERR : ''));
  const orderBy = (list, valueOf) => list.slice().sort((a, b) => valueOf(b) - valueOf(a)).map((s) => s.id).join(',');
  const sameRecords = [
    { records: 1000, compactions: [0, 3, 9, 12, 41] },
    { records: 500, compactions: [1, 2, 4, 7, 9] },
    { records: 3000, compactions: [11, 13, 29, 37, 60] },
  ];
  sameRecords.forEach((group) => {
    const list = group.compactions.map((c) => ({ id: 'c' + c, records: group.records, compactions: c }));
    assert.strictEqual(
      orderBy(list, (s) => HOST.pressureOf(s)),
      orderBy(list, (s) => s.compactions),
      'records=' + group.records + ' 时两种排序不同序',
    );
  });
  /* records 只差 ±20%：归一化不足以翻转，仍然与压缩次数同序 —— 这就是「同量级清单里两个选项一模一样」 */
  const near = [
    { id: 'n4', records: 900, compactions: 4 },
    { id: 'n5', records: 1000, compactions: 5 },
    { id: 'n7', records: 1200, compactions: 7 },
  ];
  assert.strictEqual(
    orderBy(near, (s) => HOST.pressureOf(s)),
    orderBy(near, (s) => s.compactions),
    'records 差 ±20% 时顺序不该翻转',
  );
  /* 反例同样重要：records 差一个数量级时顺序会翻 —— 两条不是完全等价，所以 UI 才写「≈」而不是「等于」。
   * 若这里也永远一致，说明 pressure 退化成了「只数压缩次数」，归一化被改没了。 */
  const far = [
    { id: 'f-big', records: 2000, compactions: 5 },
    { id: 'f-small', records: 200, compactions: 3 },
  ];
  assert.notStrictEqual(
    orderBy(far, (s) => HOST.pressureOf(s)),
    orderBy(far, (s) => s.compactions),
    'records 差 10 倍时应能翻转顺序（否则归一化已失效）',
  );
});

/* 230 null 是「不知道」，不是 0；但真的 0 次压缩就是 0。
 * 与 apps-host 的出入口断言互补：这里测的是共用函数本身（出口与排序都调它）。 */
testExtra('230 pressureOf：records 为 0/null、compactions 为 null 时是 null；0 次压缩是 0', () => {
  assert.ok(HOST && typeof HOST.pressureOf === 'function',
    'index.js 没有导出 pressureOf' + (HOST_ERR ? '：' + HOST_ERR : ''));
  assert.strictEqual(HOST.pressureOf({ records: 0, compactions: 9 }), null, 'records=0 是除零无定义，必须是 null 不是 0');
  assert.strictEqual(HOST.pressureOf({ records: null, compactions: 9 }), null, 'records 没统计出来是 null');
  assert.strictEqual(HOST.pressureOf({ records: 1000, compactions: null }), null, 'compactions 不知道也是 null');
  assert.strictEqual(HOST.pressureOf({ compactions: 9 }), null, '缺 records 字段同样是 null');
  assert.strictEqual(HOST.pressureOf(null), null, '没有会话就不知道');
  assert.strictEqual(HOST.pressureOf({ records: 1000, compactions: 0 }), 0, '真的 0 次压缩是 0，不能折成 null');
  assert.strictEqual(HOST.pressureOf({ records: 6679, compactions: 562 }), 84.1, '归一化口径：每千条记录压 84.1 次');
});

/* 231 burn 三个分量里 records 权重最大 —— 行为级：真 route + 真扫盘。
 * 只比较**相对先后**（分数随清单最大值变形，钉死具体分会随 fixture 变假红；apps-host 已钉过一次）。
 * 三个会话互相把「最大项」让出来：A 只 records 高，B 只 compactions 高，C 只 toolCalls 高，
 * 期望 A > B > C 正好对应 0.5 > 0.3 > 0.2。 */
testExtra('231 burn：records 权重最大（A > B > C 对应 0.5 > 0.3 > 0.2）', () => {
  assert.ok(!BURN_PROBE.error, 'route 探针失败：' + BURN_PROBE.error);
  const byId = BURN_PROBE.byId || {};
  const rec = byId['dim-records'];
  const cmp = byId['dim-compactions'];
  const tls = byId['dim-toolcalls'];
  assert.ok(rec && cmp && tls, '没扫到三个 fixture 会话，实际清单：' + BURN_PROBE.order);
  [rec, cmp, tls].forEach((s) => {
    assert.ok(Number.isInteger(s.burn), s.id + ' 的 burn 不是整数：' + s.burn);
  });
  assert.ok(rec.burn > cmp.burn, 'records 项（0.5）应压过 compactions 项（0.3）：' + rec.burn + ' vs ' + cmp.burn);
  assert.ok(cmp.burn > tls.burn, 'compactions 项（0.3）应压过 toolCalls 项（0.2）：' + cmp.burn + ' vs ' + tls.burn);
  /* 同一条清单里 records 最高的那个 pressure 反而最低：burn 回答「谁最大最忙」，pressure 回答「谁最吃力」 */
  assert.ok(rec.pressure < cmp.pressure, 'records 多的会话 pressure 应更低：' + rec.pressure + ' vs ' + cmp.pressure);
});

/* ================= 截断提示数「事件」不数「行」 =================
 * 折叠（连续 ≥3 个只读工具 → 1 行）与截断叠在一起时，被切掉的那 1 行可能代表上百条事件。
 * 这里守的是**性质**（事件数 ≥ 行数、无折叠时两者相等），不是具体数字 —— 行数上限随时会调，
 * 钉死 208/800 之类的数会变成假红。唯一的数字断言是「屏幕上那个数 = tree.hiddenEvents」，
 * 它取自同一份节点算出来的结果，不是写死的常量。
 */

/* 232 渲染层：屏幕上报事件数，不报折叠后的行数
 * 只有这一条覆盖 client.js 里 `num(tree.hiddenEvents, truncated)` 那一行；
 * 把它改回 `num(truncated)`（旧的错误行为），数据层断言仍然全绿，只有这条会红。 */
testExtra('232 截断提示按事件计：屏幕上报 hiddenEvents，不是 truncated 行数', () => {
  const cap = smokeResult && smokeResult.truncCapture;
  assert.ok(cap, 'smoke 未渲染「折叠 + 截断」会话');
  const expect = (smokeResult && smokeResult.truncExpect) || {};
  assert.ok(expect.truncated > 0, '该用例必须发生截断，否则测不到这行文案，实际 truncated=' + expect.truncated);
  assert.ok(expect.hiddenEvents > expect.truncated,
    '折叠行代表的事件数应大于被切的行数：' + expect.hiddenEvents + ' vs ' + expect.truncated);
  const el = cap.nodes.find((n) => n.props && n.props.className === 'gt-trunc');
  assert.ok(el, '发生截断时应出现 .gt-trunc 提示条');
  const text = typeof el.props.children === 'string' ? el.props.children : '';
  const digits = (text.replace(/[,，\s]/g, '').match(/\d+/) || [''])[0];
  const shown = digits === '' ? NaN : Number(digits);
  assert.equal(shown, expect.hiddenEvents,
    '提示应报事件数 ' + expect.hiddenEvents + '，实际报 ' + shown + '（文案：' + text + '）');
  assert.notEqual(shown, expect.truncated,
    '提示报成了折叠后的行数 ' + expect.truncated + '，这正是被修的 bug（文案：' + text + '）');
});

/* 233 折叠 + 截断同时发生：前 5 行里 8 条只读事件被折成 1 行，切掉 2 行 → 事件数远大于行数 */
testExtra('233 折叠 + 截断：hiddenEvents 计入折叠掉的事件，大于 truncated', () => {
  const nodes = [];
  for (let i = 0; i < 8; i += 1) nodes.push(toolResult(i + 1, 1000 + i, 'read', { path: 'r' + i + '.js' }));
  for (let i = 0; i < 4; i += 1) nodes.push(toolResult(9 + i, 2000 + i, 'edit', { path: 'e' + i + '.js' }));
  const tree = X.buildRelayTree(nodes, [], [], null, [], 'zh', { maxRows: 3 });
  assert.equal(tree.rows.length, 3, '只应留 3 行，实际 ' + tree.rows.length);
  assert.ok(tree.truncated > 0, '该用例必须发生截断，实际 truncated=' + tree.truncated);
  assert.ok(tree.hiddenEvents >= 8,
    '被切掉的折叠行代表 8 条事件，hiddenEvents 至少 8，实际 ' + tree.hiddenEvents);
  assert.ok(tree.hiddenEvents > tree.truncated,
    'hiddenEvents 应大于 truncated 行数：' + tree.hiddenEvents + ' vs ' + tree.truncated);
});

/* 234 无折叠 + 截断：每行就是一条事件 → 事件数恒等于行数 */
testExtra('234 无折叠 + 截断：hiddenEvents 等于 truncated', () => {
  const nodes = [];
  for (let i = 0; i < 6; i += 1) nodes.push(toolResult(i + 1, 1000 + i, 'edit', { path: 'e' + i + '.js' }));
  const tree = X.buildRelayTree(nodes, [], [], null, [], 'zh', { maxRows: 4 });
  assert.ok(tree.truncated > 0, '该用例必须发生截断，实际 truncated=' + tree.truncated);
  assert.equal(tree.hiddenEvents, tree.truncated,
    '无折叠时事件数应等于行数：' + tree.hiddenEvents + ' vs ' + tree.truncated);
});

/* 235 不截断：一条都没被切掉 → hiddenEvents 必须是 0（折叠行仍留在树上，不算隐藏） */
testExtra('235 不截断：hiddenEvents 为 0（有折叠行也一样）', () => {
  const nodes = [];
  for (let i = 0; i < 6; i += 1) nodes.push(toolResult(i + 1, 1000 + i, 'grep', { pattern: 'x' }));
  for (let i = 0; i < 2; i += 1) nodes.push(toolResult(7 + i, 2000 + i, 'edit', { path: 'e' + i + '.js' }));
  const tree = X.buildRelayTree(nodes, [], [], null, [], 'zh', { maxRows: 100 });
  assert.equal(tree.truncated, 0, '该用例不该截断，实际 truncated=' + tree.truncated);
  assert.equal(tree.hiddenEvents, 0, '没截断就不该有隐藏事件，实际 ' + tree.hiddenEvents);
  assert.ok(tree.rows.some((row) => row.foldedCount > 1), '前提：这棵树里确实有折叠行');
});

/* 236 恒等式：折叠只合行、不会凭空多出事件 —— 任何组合下 hiddenEvents >= truncated，
 * 且 truncated=0 时 hiddenEvents 恰好为 0（不许用「行数」冒充事件数把 0 变成别的数）。 */
testExtra('236 hiddenEvents 恒 >= truncated（多组折叠/截断组合）', () => {
  const cases = [];
  for (const reads of [0, 3, 8]) {
    for (const edits of [1, 4, 9]) {
      for (const cap of [1, 2, 5, 50]) cases.push([reads, edits, cap]);
    }
  }
  cases.forEach((c) => {
    const nodes = [];
    for (let i = 0; i < c[0]; i += 1) nodes.push(toolResult(i + 1, 1000 + i, 'read', { path: 'r' + i + '.js' }));
    for (let i = 0; i < c[1]; i += 1) nodes.push(toolResult(100 + i, 2000 + i, 'edit', { path: 'e' + i + '.js' }));
    const tree = X.buildRelayTree(nodes, [], [], null, [], 'zh', { maxRows: c[2] });
    const tag = '（reads=' + c[0] + ', edits=' + c[1] + ', maxRows=' + c[2] + '）';
    assert.ok(tree.hiddenEvents >= tree.truncated,
      'hiddenEvents 不应小于 truncated：' + tree.hiddenEvents + ' vs ' + tree.truncated + tag);
    if (tree.truncated === 0) assert.equal(tree.hiddenEvents, 0, '没截断时必须为 0，实际 ' + tree.hiddenEvents + tag);
    assert.equal(tree.rows.length, Math.min(tree.rows.length, c[2]), '行数不该超过上限' + tag);
  });
});

/* 237 对外暴露的 foldedCount：折叠行 = 原始 run 长度，未折叠行 = 1（UI 之外也读得到） */
testExtra('237 foldedCount：折叠行等于原始 run 长度，未折叠行为 1', () => {
  const nodes = [];
  for (let i = 0; i < 5; i += 1) nodes.push(toolResult(i + 1, 1000 + i, 'glob', { pattern: '*.js' }));
  for (let i = 0; i < 2; i += 1) nodes.push(toolResult(6 + i, 2000 + i, 'edit', { path: 'e' + i + '.js' }));
  const tree = X.buildRelayTree(nodes, [], [], null, [], 'zh', { maxRows: 100 });
  assert.equal(tree.rows.length, 3, '5 个只读折成 1 行 + 2 条 edit = 3 行，实际 ' + tree.rows.length);
  assert.equal(tree.rows[0].glyph, 'review', '首行应是折叠出的 review 行，实际 ' + tree.rows[0].glyph);
  assert.equal(tree.rows[0].foldedCount, 5, '折叠行应代表 5 条事件，实际 ' + tree.rows[0].foldedCount);
  assert.deepEqual(tree.rows.slice(1).map((row) => row.foldedCount), [1, 1],
    '未折叠行的 foldedCount 必须是 1');
  // 只有 2 个只读工具时不该折叠（< 3 条），每条各自成行
  const two = X.buildRelayTree(nodes.slice(0, 2), [], [], null, [], 'zh', { maxRows: 100 });
  assert.deepEqual(two.rows.map((row) => row.foldedCount), [1, 1], '不足 3 条不该折叠');
});

/* 238 CSS 契约：会话总览列必须 min-width:0。
 * 为什么断 CSS 而不是量布局：vm 沙箱里算不出 getBoundingClientRect，布局断言只能造假。
 * 这条规则的语义是硬事实 —— 父级 .gt-body 是 display:flex，flex 项默认 min-width:auto
 * 不收缩到内容宽度以下，本列因此被内容撑到容器的 145%（实测 1100px / 755px），
 * 右侧每行被裁 345px。删掉 min-width:0 时没有任何渲染用例会红，所以由这条兜住。 */
testExtra('238 CSS .gt-sessions 必须 min-width:0', () => {
  const bodies = cssRuleBodies('.gt-sessions');
  assert.ok(bodies.length >= 1, '找不到 .gt-sessions 规则块，断言不能空转');
  const hit = bodies.filter((b) => /(?:^|;|\s)min-width\s*:\s*0(?:px)?\s*(?:;|$)/.test(b));
  assert.ok(hit.length >= 1,
    '.gt-sessions 丢了 min-width:0 —— flex 项会按内容撑宽（右侧被裁 345px）。现有规则: ' + bodies.join(' | '));
});

/* 239 树视图的横向滚动不能被「顺手」改成收缩：gt-canvas 的内联 minWidth: canvasW 是故意的，
 * 树宽超过面板时要横向滚动；改成 min-width:0 / 去掉它会把画布压窄、连线与节点错位。 */
testExtra('239 树视图 .gt-canvas 仍保留内联 minWidth: canvasW', () => {
  const m = /className: 'gt-canvas',[\s\S]{0,300}?style:\s*\{[^}]{0,200}?minWidth:\s*canvasW/.exec(src);
  assert.ok(m, 'gt-canvas 的内联 minWidth: canvasW 不见了（树视图横向滚动会坏）');
  const bodies = cssRuleBodies('.gt-canvas');
  // 守卫：规则块找不到时 bodies 为空，下面的 forEach 在空数组上永远绿（真空真）
  assert.ok(bodies.length >= 1, '找不到 .gt-canvas 规则块，断言不能空转');
  bodies.forEach((b) => assert.ok(!/min-width\s*:\s*0/.test(b),
    '.gt-canvas 的 CSS 里出现了 min-width:0，会压窄画布: ' + b.trim()));
});

/* ===== 会话列表翻页（Host：offset / hasMore）=====
 * 240–246 守的是「UI 不承诺做不到的动作」：老 Host（活实例还是旧代码）没有 hasMore 键时，
 * 按钮必须根本不存在；只有严格 true 才长出来。 */

/* 240 老 Host 的响应里根本没有 hasMore 这个键 → 不许给按钮。 */
testExtra('240 老 Host 响应没有 hasMore 键 → 不显示加载更多', () => {
  const stub = (type, props, ...kids) => ({ type, props: Object.assign({}, props, { children: kids.length === 1 ? kids[0] : kids }) });
  assert.strictEqual(X.sessionsHasMore({ sessions: [], total: 941 }), false);
  assert.strictEqual(X.sessionsHasMore({ sessions: [], total: 941, missing: 0, scanned: 200, truncated: true }), false);
  assert.strictEqual(X.sessionsMoreRow(stub, { hasMore: false, label: 'x' }), null);
  assert.strictEqual(X.sessionsMoreRow(stub, { label: 'x' }), null, '没有 hasMore 键时必须整行不渲染');
});

/* 241 只有严格 true 才算；false 与坏形状（字符串 "true" 等）一律不当真。 */
testExtra('241 hasMore 严格 true 才算，坏形状不当真', () => {
  assert.strictEqual(X.sessionsHasMore({ hasMore: true }), true);
  assert.strictEqual(X.sessionsHasMore({ hasMore: false }), false);
  ['true', 'yes', 1, '1', {}, [], NaN, null].forEach((v) => {
    assert.strictEqual(X.sessionsHasMore({ hasMore: v }), false,
      '坏形状不该当成「还有更多」: ' + String(v));
  });
  assert.strictEqual(X.sessionsHasMore(null), false);
  assert.strictEqual(X.sessionsHasMore('hasMore'), false);
});

/* 242 追加而不是替换：新页接在末尾、按 id 去重、不改入参。 */
testExtra('242 mergeSessionPages 追加去重且不改入参', () => {
  const page1 = [{ id: 'a' }, { id: 'b' }];
  // 跨 realm：函数在 vm 里跑，返回的数组原型属于沙箱，先 Array.from 成宿主数组再比
  const ids = (list) => Array.from(list).map((s) => s.id);
  const merged = X.mergeSessionPages(page1, [{ id: 'b' }, { id: 'c' }, null, 'bad']);
  assert.deepStrictEqual(ids(merged), ['a', 'b', 'c'], '应追加去重: ' + JSON.stringify(ids(merged)));
  assert.strictEqual(page1.length, 2, '入参数组被改了');
  assert.notStrictEqual(merged, page1, '必须返回新数组');
  assert.deepStrictEqual(ids(X.mergeSessionPages(page1, null)), ['a', 'b']);
  assert.deepStrictEqual(ids(X.mergeSessionPages(null, [{ id: 'z' }])), ['z']);
  // 没有 id 的行照收：Host 真返回了就不静默吞掉
  assert.strictEqual(X.mergeSessionPages([], [{ title: 't' }]).length, 1);
});

/* 243 首页 URL 与改动前逐字一致；翻页才加 offset（老 Host 不认识它，也不该看见它）。 */
testExtra('243 sessionsListUrl：首页不带 offset，翻页按已加载条数带 offset', () => {
  assert.strictEqual(X.sessionsListUrl('burn', 'desc', 200, 0, ''),
    '/git-tree/sessions?sort=burn&order=desc&limit=200');
  assert.strictEqual(X.sessionsListUrl('mtime', 'desc', 200, 200, ''),
    '/git-tree/sessions?sort=mtime&order=desc&limit=200&offset=200');
  assert.strictEqual(X.sessionsListUrl('nope', 'desc', 0, -5, ''),
    '/git-tree/sessions?sort=burn&order=desc&limit=200', '坏参数必须兜底，不许拼出 NaN');
  assert.strictEqual(X.sessionsListUrl('burn', 'asc', 50, 900, ' 页面 1 '),
    '/git-tree/sessions?sort=burn&order=asc&limit=50&offset=900&q=' + encodeURIComponent('页面 1'));
});

/* 244 「这些没统计」要说原因（预算），而且不知道预算时不编数字。 */
testExtra('244 未统计的原因说是预算：没有未统计行 / 不知道预算就不编', () => {
  assert.strictEqual(X.sessionBudgetNote(null, 3, 'zh'), '');
  assert.strictEqual(X.sessionBudgetNote({ scanned: 200 }, 0, 'zh'), '', '没有未统计行不该出解释');
  assert.strictEqual(X.sessionBudgetNote({ scanned: 0 }, 741, 'zh'), '', '不知道预算就不编数字');
  assert.strictEqual(X.sessionBudgetNote({ scanned: '200' }, 741, 'zh'), '', '坏形状不当真');
  assert.strictEqual(X.sessionBudgetNote({ scanned: -1 }, 741, 'zh'), '');
  const zh = X.sessionBudgetNote({ scanned: 200 }, 741, 'zh');
  assert.ok(zh.indexOf('200') >= 0, '中文没带预算数: ' + zh);
  assert.ok(zh.indexOf('不是 0') >= 0, '中文要说清 null 不是 0: ' + zh);
  const en = X.sessionBudgetNote({ scanned: 200 }, 741, 'en');
  assert.ok(en.indexOf('200') >= 0, 'en 没带预算数: ' + en);
  assert.ok(en.toLowerCase().indexOf('null') >= 0, 'en 要说清 null: ' + en);
  // 只有一个正例时把 { n } 写死成 200 也不会红（Host 说 50 时提示仍写 200）。
  // 换两个不同的预算数：任何「不读 info.scanned」的实现立刻红。
  const zh50 = X.sessionBudgetNote({ scanned: 50 }, 741, 'zh');
  assert.ok(zh50.indexOf('50') >= 0, '中文没带预算数 50: ' + zh50);
  assert.strictEqual(zh50.indexOf('200'), -1, '预算数是 50 却报出 200（数字被写死）: ' + zh50);
  const en50 = X.sessionBudgetNote({ scanned: 50 }, 741, 'en');
  assert.ok(en50.indexOf('50') >= 0, 'en 没带预算数 50: ' + en50);
  assert.strictEqual(en50.indexOf('200'), -1, 'en 预算数是 50 却报出 200: ' + en50);
  // 再钉一次「用的是 info.scanned」：小数按 floor，不许原样带小数点
  const zhFloor = X.sessionBudgetNote({ scanned: 1731.9 }, 741, 'zh');
  assert.ok(zhFloor.indexOf('1731') >= 0, '预算数 1731.9 应按 floor 显示 1731: ' + zhFloor);
  assert.strictEqual(zhFloor.indexOf('1731.9'), -1, '预算数不该带小数: ' + zhFloor);
});

/* 245 中英都有新文案；顺手把「统计没解出来」这个错说法钉住（missing 是目录读不到）。 */
testExtra('245 STRINGS 中英都有翻页与预算文案', () => {
  ['zh', 'en'].forEach((lang) => {
    const table = X.STRINGS[lang];
    assert.ok(table && typeof table === 'object', lang + ' 文案表缺失');
    ['sessionsLoadMore', 'sessionsLoadMoreFailed', 'sessionsLoadMoreStuck', 'sessionsBudgetNote'].forEach((key) => {
      assert.ok(Object.prototype.hasOwnProperty.call(table, key), lang + ' 缺少 ' + key);
      assert.strictEqual(typeof table[key], 'string', lang + ' 的 ' + key + ' 不是字符串');
      assert.ok(table[key].trim().length > 0, lang + ' 的 ' + key + ' 是空串');
    });
    assert.ok(table.sessionsLoadMoreFailed.indexOf('{error}') >= 0,
      lang + ' 的失败文案没有 {error}: ' + table.sessionsLoadMoreFailed);
    assert.ok(table.sessionsBudgetNote.indexOf('{n}') >= 0,
      lang + ' 的预算文案没有 {n}: ' + table.sessionsBudgetNote);
    assert.ok(table.sessionsMissing.indexOf('{n}') >= 0, lang + ' 的 missing 文案没有 {n}');
  });
  assert.strictEqual(X.STRINGS.zh.sessionsMissing.indexOf('没解出来'), -1,
    'missing 是「目录读不到」，不是「统计没解出来」: ' + X.STRINGS.zh.sessionsMissing);
  assert.strictEqual(X.STRINGS.en.sessionsMissing.indexOf('could not be measured'), -1,
    'en 的 missing 文案仍是「测不出来」: ' + X.STRINGS.en.sessionsMissing);
});

/* 246 渲染：Host 没说 hasMore 时这一行根本不存在；说了才由同一个入口长出来。 */
testExtra('246 渲染：没 hasMore 不出按钮，hasMore:true 才出', () => {
  const cap = smokeResult && smokeResult.sessionsCapture;
  assert.ok(cap, '缺少会话视图渲染捕获');
  const more = cap.nodes.filter((x) => x.props && x.props['data-gt'] === 'sessions-more').length;
  assert.strictEqual(more, 0, '老 Host / 还没拿到响应时不许出现加载更多，实际 ' + more);
  const list = cap.nodes.filter((x) => x.props && x.props.className === 'gt-sessions-list').length;
  assert.ok(list >= 1, '会话列表没渲染，这条断言会空转');
  const budget = cap.nodes.filter((x) => x.props && x.props['data-gt'] === 'sessions-budget').length;
  assert.strictEqual(budget, 0, '不知道预算时不许编一条「只统计了最近 N 个」, 实际 ' + budget);
  // 同一个构建入口：hasMore:true → 真的产出按钮与文案
  const stub = (type, props, ...kids) => ({ type, props: Object.assign({}, props, { children: kids.length === 1 ? kids[0] : kids }) });
  const row = X.sessionsMoreRow(stub, { hasMore: true, label: '加载更早的会话', loadingLabel: '加载中…', onLoad: () => {} });
  assert.ok(row, 'hasMore:true 时没产出加载更多这一行');
  assert.strictEqual(row.props['data-gt'], 'sessions-more');
  const first = (el) => (Array.isArray(el.props.children) ? el.props.children[0] : el.props.children);
  const btn = first(row);
  assert.strictEqual(btn.props['data-gt'], 'sessions-more-btn');
  assert.strictEqual(btn.props.children, '加载更早的会话');
  assert.strictEqual(btn.props.disabled, false);
  const loading = X.sessionsMoreRow(stub, { hasMore: true, loading: true, label: '加载更早的会话', loadingLabel: '加载中…' });
  assert.strictEqual(first(loading).props.disabled, true, '加载中必须禁用按钮（防连点）');
  assert.strictEqual(first(loading).props.children, '加载中…');
});

/* 247 预览横幅：没在预览 → 空串（不占位）；有 id → 带前 8 位 + 「只读 / 不是当前会话」。
 * 这条是 v1.19.0 的规矩：UI 不许让人以为真的切了会话。 */
testExtra('247 预览横幅：非预览空串，预览带 id 前缀与只读字样', () => {
  assert.strictEqual(X.previewBannerText(null, 'zh'), '');
  assert.strictEqual(X.previewBannerText(undefined, 'en'), '');
  assert.strictEqual(X.previewBannerText({}, 'zh'), '');
  assert.strictEqual(X.previewBannerText({ id: '' }, 'zh'), '');
  assert.strictEqual(X.previewBannerText({ id: '   ' }, 'zh'), '');
  assert.strictEqual(X.previewBannerText({ id: 42 }, 'zh'), '');
  assert.strictEqual(X.previewBannerText({ id: { a: 1 } }, 'zh'), '');
  assert.strictEqual(X.previewBannerText(['x'], 'zh'), '');
  assert.strictEqual(X.previewBannerText('session-x', 'zh'), '');
  const full = 'session-15d7c8e0-aaaa-bbbb-cccc-dddddddddddd';
  const short = X.previewIdLabel(full);
  assert.strictEqual(short, '15d7c8e0', '短码应是 "session-" 之后那 8 位，实际 ' + short);
  const zh = X.previewBannerText({ id: full }, 'zh');
  assert.ok(zh.indexOf(short) >= 0, '中文横幅没带 id 短码: ' + zh);
  assert.ok(zh.indexOf('只读') >= 0, '中文横幅必须写明「只读」: ' + zh);
  assert.ok(zh.indexOf('不是当前会话') >= 0, '中文横幅必须写明「不是当前会话」: ' + zh);
  assert.ok(zh.indexOf(full) < 0, '横幅不该糊上完整 id（只要短码）: ' + zh);
  /* 真浏览器实测过的坑：所有会话 id 都以 'session-' 开头，直接取前 8 位只会显示
   * 「正在预览 session- 的事件树」—— 对用户零信息量。这条把它钉死。 */
  assert.ok(zh.indexOf('预览 session- ') < 0, '横幅又退化成没有信息量的 「session-」: ' + zh);
  const en = X.previewBannerText({ id: full }, 'en');
  assert.ok(en.indexOf(short) >= 0, 'en 横幅没带 id 短码: ' + en);
  assert.ok(/read-only/i.test(en), 'en 横幅必须写明 read-only: ' + en);
  assert.ok(/not the current session/i.test(en), 'en 横幅必须写明 not the current session: ' + en);
});

/* 248 预览说明：坏形状空串；读不到一律说清是哪一种；ok 且没被截断就闭嘴（不占位）。
 * 「读不到」绝不许落到「还没有事件 / 开始一次对话后…」那句假话上。 */
testExtra('248 预览说明：坏形状空串，读不到说清原因，未截断不占位', () => {
  const id = 'session-abcdef0123';
  assert.strictEqual(X.previewNoteText(null, 'zh'), '');
  assert.strictEqual(X.previewNoteText({ status: 'ok' }, 'zh'), '', '没有 id 就不是预览');
  assert.strictEqual(X.previewNoteText({ id: id, status: 'weird' }, 'zh'), '');
  assert.strictEqual(X.previewNoteText({ id: id, status: 'ok', nodes: [] }, 'zh'), '', 'ok 且没截断 → 不占位');
  const loading = X.previewNoteText({ id: id, status: 'loading' }, 'zh');
  assert.ok(loading.length > 0, 'loading 要说「正在读取」');
  const empty = X.previewNoteText({ id: id, status: 'empty' }, 'zh');
  assert.ok(empty.indexOf('修剪') >= 0, '空历史要说「被压缩修剪掉」: ' + empty);
  const nf = X.previewNoteText({ id: id, status: 'failed', reason: 'not-found' }, 'zh');
  assert.ok(nf.indexOf('找不到') >= 0, 'not-found 要说找不到这个会话: ' + nf);
  const deg = X.previewNoteText({ id: id, status: 'failed', reason: 'degraded' }, 'zh');
  assert.ok(deg.indexOf('zstd') >= 0, 'degraded 要说 zstd: ' + deg);
  const nofetch = X.previewNoteText({ id: id, status: 'failed', reason: 'unsupported' }, 'zh');
  assert.ok(nofetch.indexOf('fetch') >= 0, '没有 fetch 要说清楚: ' + nofetch);
  const http = X.previewNoteText({ id: id, status: 'failed', reason: 'HTTP 500' }, 'zh');
  assert.ok(http.indexOf('HTTP 500') >= 0, '别的错误要把错误码带上: ' + http);
  const lim = X.previewNoteText({ id: id, status: 'ok', nodes: [1, 2, 3], truncated: true }, 'zh');
  assert.ok(lim.indexOf('3') >= 0, '被截断要说清只加载了多少条: ' + lim);
  const limMore = X.previewNoteText({ id: id, status: 'ok', nodes: [1, 2], hasMore: true }, 'en');
  assert.ok(limMore.length > 0, 'hasMore:true 也要说明只加载了最近一批');
  assert.strictEqual(X.previewNoteText({ id: id, status: 'ok', nodes: [1], hasMore: false }, 'en'), '');
});

/* 249 中英两套新键都存在且非空；横幅里的「只读」不能在某次文案改写里丢掉。 */
testExtra('249 STRINGS 中英都有预览文案，横幅带 {id} 且写明只读', () => {
  const keys = [
    'previewBanner', 'previewBack', 'previewOpen', 'previewOpenAria', 'previewOpenTitle', 'previewOpenNote',
    'previewLoading', 'previewFailed', 'previewNotFound', 'previewDegraded', 'previewNoFetch',
    'previewEmpty', 'previewEmptyTitle', 'previewLimited',
  ];
  ['zh', 'en'].forEach((lang) => {
    const table = X.STRINGS[lang];
    assert.ok(table && typeof table === 'object', lang + ' 文案表缺失');
    keys.forEach((key) => {
      assert.ok(Object.prototype.hasOwnProperty.call(table, key), lang + ' 缺少 ' + key);
      assert.strictEqual(typeof table[key], 'string', lang + ' 的 ' + key + ' 不是字符串');
      assert.ok(table[key].trim().length > 0, lang + ' 的 ' + key + ' 是空串');
    });
    assert.ok(table.previewBanner.indexOf('{id}') >= 0, lang + ' 的横幅没带 {id}');
    assert.ok(table.previewLimited.indexOf('{n}') >= 0, lang + ' 的截断说明没带 {n}');
    assert.ok(table.previewFailed.indexOf('{error}') >= 0, lang + ' 的失败说明没带 {error}');
    assert.ok(table.previewOpenAria.indexOf('{id}') >= 0, lang + ' 的入口无障碍名没带 {id}');
  });
  assert.ok(X.STRINGS.zh.previewBanner.indexOf('只读') >= 0, 'zh 横幅丢了「只读」: ' + X.STRINGS.zh.previewBanner);
  assert.ok(X.STRINGS.zh.previewBanner.indexOf('不是当前会话') >= 0,
    'zh 横幅丢了「不是当前会话」: ' + X.STRINGS.zh.previewBanner);
  assert.ok(/read-only/i.test(X.STRINGS.en.previewBanner), 'en 横幅丢了 read-only: ' + X.STRINGS.en.previewBanner);
  assert.ok(/not the current session/i.test(X.STRINGS.en.previewBanner),
    'en 横幅丢了 not the current session: ' + X.STRINGS.en.previewBanner);
});

/* 250 「看树」入口：当前会话 / 坏形状不出按钮；别的会话出可点、带无障碍名的按钮。
 * 入口放在详情区（列表外）就是为了不误触：这条把「点了会传回对的那个 sessionId」钉住。 */
testExtra('250 看树入口：当前会话与坏形状不出按钮，别的会话出可点按钮', () => {
  const stub = (type, props, ...kids) => ({ type, props: Object.assign({}, props, { children: kids.length === 1 ? kids[0] : kids }) });
  assert.strictEqual(X.previewOpenRow(null, { id: 'a', label: '看树' }), null);
  assert.strictEqual(X.previewOpenRow(stub, { id: '', label: '看树' }), null);
  assert.strictEqual(X.previewOpenRow(stub, { id: 'a', currentId: 'a', label: '看树' }), null,
    '当前会话本来就在看实时树，不该出现「预览自己」');
  assert.strictEqual(X.previewOpenRow(stub, { id: 'a', label: '' }), null, '没文案就不画无名按钮');
  assert.strictEqual(X.previewOpenRow(stub, null), null);
  assert.strictEqual(X.previewOpenRow(stub, ['x']), null);
  let opened = '';
  const el = X.previewOpenRow(stub, {
    id: 'session-x', currentId: 'session-cur', label: '看树',
    ariaLabel: '看 session-x 的树', title: '只读预览',
    onOpen: (sid) => { opened = sid; },
  });
  assert.ok(el, '别的会话没产出「看树」按钮');
  assert.strictEqual(el.props['data-gt'], 'preview-open');
  assert.strictEqual(el.props['data-session'], 'session-x');
  assert.strictEqual(el.props.className, 'gt-btn gt-preview-open');
  assert.strictEqual(el.props['aria-label'], '看 session-x 的树');
  assert.strictEqual(el.props.title, '只读预览');
  assert.strictEqual(el.props.disabled, undefined, '看树是一次明确的只读请求，不该被禁用');
  el.props.onClick();
  assert.strictEqual(opened, 'session-x');
});

/* 251 id 归一化 + 预览页大小必须在 Host 的上限内（/history 的 limit 上限 2000）。 */
testExtra('251 previewIdOf 归一化，预览页大小在 Host 上限内', () => {
  assert.strictEqual(X.previewIdOf(null), '');
  assert.strictEqual(X.previewIdOf(undefined), '');
  assert.strictEqual(X.previewIdOf([]), '');
  assert.strictEqual(X.previewIdOf({ id: ' session-1 ' }), 'session-1');
  assert.strictEqual(X.previewIdOf({ id: '' }), '');
  assert.strictEqual(X.previewIdOf({ id: 7 }), '');
  assert.strictEqual(X.previewIdOf({ id: null }), '');
  assert.ok(X.PREVIEW_PAGE_LIMIT > 0 && X.PREVIEW_PAGE_LIMIT <= 2000,
    '预览一页必须 > 0 且不超过 Host 的 2000 上限，实际 ' + X.PREVIEW_PAGE_LIMIT);
  /* 短码：剥掉公共前缀；没有前缀的 id 照旧取前 8 位；坏形状空串 */
  assert.strictEqual(X.previewIdLabel('session-abcdef123456'), 'abcdef12');
  assert.strictEqual(X.previewIdLabel('abcdef123456'), 'abcdef12');
  assert.strictEqual(X.previewIdLabel('  session-abcdef  '), 'abcdef');
  assert.strictEqual(X.previewIdLabel('session-'), 'session-');
  assert.strictEqual(X.previewIdLabel(''), '');
  assert.strictEqual(X.previewIdLabel(null), '');
  assert.strictEqual(X.previewIdLabel(7), '');
});

/* 252 预览翻页的会话隔离：**不同 sessionId 的翻页数据不相容**。
 * 这是整块最容易出 bug 的地方（A 预览 → 退出 → 预览 B），所以在纯函数层就把规矩钉死：
 * merge 时 prev.sid 与本次 sid 不一致 → 旧 nodes 全部丢弃；读取侧 previewPageOf/previewPageNodes
 * 同样按 sid 校验（即使组件某次漏清，A 的节点也进不了 B 的树）。 */
testExtra('252 预览翻页：换会话时旧翻页节点被丢弃（不同 sessionId 不相容）', () => {
  const a = 'session-aaaa1111';
  const b = 'session-bbbb2222';
  const firstA = X.mergePreviewPage(null, a, [{ seq: 900 }, { seq: 901 }], 900, true);
  assert.strictEqual(firstA.sid, a);
  assert.strictEqual(Array.from(firstA.nodes).length, 2);
  // 同一个会话再并一页：追加（按 seq 升序），不丢已加载的
  const moreA = X.mergePreviewPage(firstA, a, [{ seq: 898 }, { seq: 899 }], 898, true);
  assert.deepStrictEqual(Array.from(moreA.nodes).map((n) => n.seq), [898, 899, 900, 901]);
  // 换会话：A 的节点一条都不许留下
  const firstB = X.mergePreviewPage(firstA, b, [{ seq: 5 }], 5, false);
  assert.strictEqual(firstB.sid, b);
  assert.deepStrictEqual(Array.from(firstB.nodes).map((n) => n.seq), [5],
    'B 的翻页状态里出现了 A 的节点');
  // 读取侧同样按 sid 隔离
  assert.strictEqual(X.previewPageOf(firstA, b), null, '别的会话拿到了 A 的翻页状态');
  assert.strictEqual(Array.from(X.previewPageNodes({ id: b, nodes: [{ seq: 1 }] }, firstA)).length, 0,
    'A 的翻页节点被并进了 B 的树');
  assert.strictEqual(Array.from(X.previewPageNodes({ id: a, nodes: [{ seq: 1 }] }, firstA)).length, 2);
  assert.strictEqual(Array.from(X.previewPageNodes(null, firstA)).length, 0, '没在预览时不许有翻页节点');
  // 与磁盘那条同一规矩：hasMore 不严格 true / 没有 nextBefore → 不能再翻
  assert.strictEqual(X.mergePreviewPage(null, a, [{ seq: 3 }], null, true).more, false);
  assert.strictEqual(X.mergePreviewPage(null, a, [{ seq: 3 }], 3, 'true').more, false);
});

/* 253 横幅必须跟着翻页变：没翻页说「只加载了最近 N 条」，翻过页说**实际已加载数 + 还没到底**。 */
testExtra('253 预览横幅：没翻页说只加载了最近 N 条，翻过页说实际已加载数', () => {
  const id = 'session-abcdef0123';
  const page1 = { id: id, status: 'ok', nodes: [{ seq: 800 }, { seq: 801 }], hasMore: true, truncated: false };
  const before = X.previewNoteText(page1, 'zh');
  assert.ok(before.indexOf('2') >= 0, '未翻页要说清只加载了 2 条: ' + before);
  assert.ok(before.indexOf('更早') >= 0, '未翻页必须说明更早的没取: ' + before);
  const paged = { sid: id, nodes: [{ seq: 700 }, { seq: 701 }, { seq: 702 }], next: 700, more: true };
  const after = X.previewNoteText(page1, 'zh', paged);
  assert.notStrictEqual(after, before, '翻页前后横幅文案必须不同（否则用户看不出翻了）');
  assert.ok(after.indexOf('5') >= 0, '翻页后要报实际已加载数（2 + 3）: ' + after);
  assert.ok(after.indexOf('更早') >= 0, '翻过页但没到底，仍要说明还有更早的没取: ' + after);
  // 别的会话的翻页状态不许影响这一页的文案（同一个隔离规矩）
  const foreign = { sid: 'session-other', nodes: [{ seq: 1 }, { seq: 2 }], next: 1, more: false };
  assert.strictEqual(X.previewNoteText(page1, 'zh', foreign), before, '别的会话的翻页状态污染了横幅');
  const en = X.previewNoteText(page1, 'en', paged);
  assert.ok(en.indexOf('5') >= 0, 'en 也要带实际已加载数: ' + en);
});

/* 254 翻到底（hasMore=false）：说「更早的没有了」，不许继续暗示还有。 */
testExtra('254 预览翻到底：说明更早的没有了而不是继续假装还有', () => {
  const id = 'session-fedcba98';
  const page1 = { id: id, status: 'ok', nodes: [{ seq: 900 }, { seq: 901 }], hasMore: true };
  const atEnd = { sid: id, nodes: [{ seq: 898 }, { seq: 899 }], next: null, more: false };
  const zh = X.previewNoteText(page1, 'zh', atEnd);
  assert.ok(zh.indexOf('没有了') >= 0, '到底时必须说更早的没有了: ' + zh);
  assert.ok(zh.indexOf('4') >= 0, '到底时要报实际总数 4: ' + zh);
  assert.strictEqual(zh.indexOf('还有'), -1, '到底了不该再说「还有更早的」: ' + zh);
  const en = X.previewNoteText(page1, 'en', atEnd);
  assert.ok(/nothing earlier/i.test(en), 'en 到底文案要写明没有更早的了: ' + en);
});

/* 255 新文案键中英齐备；翻页失败/降级要如实说明原因（成功/没翻过不占位）。 */
testExtra('255 预览翻页文案：中英新键齐备，失败与降级如实说明', () => {
  ['zh', 'en'].forEach((lang) => {
    const table = X.STRINGS[lang];
    assert.ok(table && typeof table === 'object', lang + ' 文案表缺失');
    ['previewLimitedMore', 'previewLimitedAll', 'previewPageFailed', 'previewPageStuck'].forEach((key) => {
      assert.ok(Object.prototype.hasOwnProperty.call(table, key), lang + ' 缺少 ' + key);
      assert.strictEqual(typeof table[key], 'string', lang + ' 的 ' + key + ' 不是字符串');
      assert.ok(table[key].trim().length > 0, lang + ' 的 ' + key + ' 是空串');
    });
    assert.ok(table.previewLimitedMore.indexOf('{n}') >= 0, lang + ' 的 more 文案没带 {n}');
    assert.ok(table.previewLimitedAll.indexOf('{n}') >= 0, lang + ' 的 all 文案没带 {n}');
    assert.ok(table.previewPageFailed.indexOf('{error}') >= 0, lang + ' 的失败文案没带 {error}');
  });
  assert.strictEqual(X.previewPageNoteText(null, 'zh'), '', '没翻过页不该占位');
  assert.strictEqual(X.previewPageNoteText({ sid: 'a', dead: false, reason: 'x' }, 'zh'), '', '没失败不该占位');
  const f = X.previewPageNoteText({ sid: 'a', dead: true, reason: 'HTTP 500' }, 'zh');
  assert.ok(f.indexOf('HTTP 500') >= 0, '失败要把原因带上: ' + f);
  assert.ok(X.previewPageNoteText({ dead: true, reason: 'degraded' }, 'zh').indexOf('zstd') >= 0,
    'degraded 要说 zstd');
  assert.ok(X.previewPageNoteText({ dead: true, reason: 'unsupported' }, 'en').indexOf('fetch') >= 0,
    '没有 fetch 要说清楚');
  const stuck = X.previewPageNoteText({ dead: true, reason: 'no-growth' }, 'zh');
  assert.ok(stuck.length > 0 && stuck.indexOf('HTTP') < 0, '翻不动要说清是到底了而不是报错: ' + stuck);
});

/* 256 before 取值：优先 Host 的 nextBefore（它算得准），否则退回已加载的最小 seq；
 * 两条都拿不到必须是 null —— 调用方据此不出按钮/置终态，绝不去猜一个数字。 */
testExtra('256 previewNextBefore：优先 nextBefore，退回最小 seq，都不行给 null', () => {
  const id = 'session-1111aaaa';
  const prev = { id: id, nodes: [{ seq: 13825 }, { seq: 13826 }] };
  assert.strictEqual(X.previewNextBefore(prev, null), 13825, '没有翻页状态时应退回已加载的最小 seq');
  assert.strictEqual(X.previewNextBefore(prev, { sid: id, nodes: [], next: 13828 }), 13828,
    'Host 给了 nextBefore 就该用它');
  assert.strictEqual(X.previewNextBefore(prev, { sid: 'session-other', nodes: [{ seq: 1 }], next: 1 }), 13825,
    '别的会话的 nextBefore 不许拿来用');
  assert.strictEqual(X.previewNextBefore({ id: id, nodes: [{ note: 'x' }] }, null), null,
    '没有 seq 时必须返回 null（不许猜数字）');
  assert.strictEqual(X.previewNextBefore(null, null), null);
});

/* ===== 257–265：提示条要说对「重启」还是「刷新」（v1.31.0 的 stale / clientStale 契约）=====
 * 实测本机：/health 报 version 1.30.0 / repoVersion 1.31.0 / stale true，但
 * git diff v1.30.0 v1.31.0 -- index.js 是 0 行 —— Host 代码一样，重启什么都没变，新功能刷新就有。
 * v1.31.0 起 stale 精确到 Host 代码 hash，clientStale（新增）表示浏览器 bundle 变了：
 *   stale:true → 只有重启有用；stale:false + clientStale:true → 刷新即可；两个都 false → 不提示。
 * 老 Host 没有 clientStale 键 → 退回只看 stale（与升级前一致），绝不静默。
 */

/* 257 stale:true（Host 代码变了）→ 文案说「重启」，不是「刷新」 */
testExtra('257 stale:true 只说重启（Host 代码变了）', () => {
  ['zh', 'en'].forEach((lang) => {
    const h = { version: '1.30.0', repoVersion: '1.31.0', stale: true, clientStale: false };
    const notice = X.staleNotice(h, lang);
    assert.strictEqual(notice.kind, 'restart', lang + ' 动作类型应为 restart');
    const text = notice.text;
    assert.ok(text.length > 0, lang + ' 该说话却空串');
    assert.ok(lang === 'zh' ? text.indexOf('重启') >= 0 : text.indexOf('restart') >= 0,
      lang + ' 文案应说重启: ' + text);
    assert.ok(lang === 'zh' ? text.indexOf('刷新') < 0 : text.indexOf('refresh') < 0,
      lang + ' 重启文案不该混进「刷新」（两个动作成本不同）: ' + text);
    assert.ok(text.indexOf('1.31.0') >= 0 && text.indexOf('1.30.0') >= 0, lang + ' 缺版本号: ' + text);
  });
  // 两半都变了：重启覆盖两端，仍然是 restart
  assert.strictEqual(
    X.staleNotice({ version: 'a', repoVersion: 'b', stale: true, clientStale: true }, 'zh').kind,
    'restart', 'Host 也变了 → 只有重启够用');
});

/* 258 只改了浏览器那一半 → 文案说「刷新」，且**不许出现「重启」** */
testExtra('258 只 clientStale 说刷新，不提重启', () => {
  ['zh', 'en'].forEach((lang) => {
    const h = { version: '1.30.0', repoVersion: '1.31.0', stale: false, clientStale: true };
    const notice = X.staleNotice(h, lang);
    assert.strictEqual(notice.kind, 'refresh', lang + ' 动作类型应为 refresh');
    const text = notice.text;
    assert.ok(text.length > 0, lang + ' 该说刷新却空串');
    assert.ok(lang === 'zh' ? text.indexOf('刷新') >= 0 : text.indexOf('refresh') >= 0,
      lang + ' 文案应说刷新: ' + text);
    assert.ok(lang === 'zh' ? text.indexOf('重启') < 0 : text.indexOf('restart') < 0,
      lang + ' 刷新文案里出现「重启」= 让人做没用的动作: ' + text);
    assert.ok(text.indexOf('1.31.0') >= 0 && text.indexOf('1.30.0') >= 0, lang + ' 缺版本号: ' + text);
  });
});

/* 259 两个都 false → 空串（版本号不同也不代表要动） */
testExtra('259 两半都没变就不提示', () => {
  const h = { version: '1.30.0', repoVersion: '1.31.0', stale: false, clientStale: false };
  ['zh', 'en'].forEach((lang) => {
    assert.strictEqual(X.staleVersionText(h, lang), '', lang + ' 不该有任何提示');
    assert.strictEqual(X.staleNotice(h, lang).kind, '', lang + ' 动作类型应为空');
  });
  // 真实响应体还有 ok / source / count 等字段：多余字段不该改变判定
  assert.strictEqual(
    X.staleVersionText(Object.assign({ ok: true, source: 'file', count: 5 }, h), 'zh'), '',
    '多余字段不该改变判定');
});

/* 260 老 Host（没有 clientStale 键）+ stale:true → 仍显示重启提示（向后兼容） */
testExtra('260 老 Host 缺 clientStale 仍按 stale 提示重启', () => {
  const legacy = { version: '1.9.0', repoVersion: '1.12.1', stale: true };
  assert.strictEqual(X.staleNoticeKind(legacy), 'restart', '缺键必须退回老语义（缺键 ≠ false）');
  ['zh', 'en'].forEach((lang) => {
    const text = X.staleVersionText(legacy, lang);
    assert.ok(text.indexOf('1.12.1') >= 0 && text.indexOf('1.9.0') >= 0,
      lang + ' 老 Host 文案缺版本号: ' + text);
    assert.ok(lang === 'zh' ? text.indexOf('重启') >= 0 : text.indexOf('restart') >= 0,
      lang + ' 老 Host 的提示必须还是重启（行为与升级前一致）: ' + text);
  });
  // 老 Host + stale:false → 静默（本来就分不清两半，别瞎喊）
  assert.strictEqual(X.staleVersionText({ version: '1.9.0', repoVersion: '1.12.1', stale: false }, 'zh'), '');
});

/* 261 坏形状不当真：字符串 'true' / 数字 1 都不等于布尔 true */
testExtra('261 坏形状的 stale / clientStale 不当真', () => {
  // stale 不是布尔 true：连「重启」都不许出现
  ['true', '1', 1, 0, null, undefined].forEach((bad) => {
    assert.strictEqual(
      X.staleVersionText({ version: '1.30.0', repoVersion: '1.31.0', stale: bad }, 'zh'), '',
      'stale=' + String(bad) + ' 不是布尔 true，却出了提示');
  });
  // clientStale 不是布尔：当成老 Host（只看 stale），不许当成 refresh
  [1, 'true', 'yes', null, undefined].forEach((bad) => {
    assert.strictEqual(
      X.staleNoticeKind({ version: '1.30.0', repoVersion: '1.31.0', stale: false, clientStale: bad }), '',
      'clientStale=' + String(bad) + ' 不该被当成 true');
    assert.strictEqual(
      X.staleNoticeKind({ version: '1.30.0', repoVersion: '1.31.0', stale: true, clientStale: bad }), 'restart',
      'clientStale 坏形状不该影响 stale 这件真事');
  });
});

/* 262 中英两套新键齐备，且两种动作的文案必须不同 */
testExtra('262 重启/刷新两套文案中英齐备且互不混用', () => {
  ['zh', 'en'].forEach((lang) => {
    const table = X.STRINGS[lang];
    ['staleRestart', 'staleRefresh'].forEach((key) => {
      assert.ok(typeof table[key] === 'string' && table[key].trim().length > 0,
        lang + ' 缺少文案键 ' + key);
      assert.ok(table[key].indexOf('{repo}') >= 0 && table[key].indexOf('{loaded}') >= 0,
        lang + ' 的 ' + key + ' 缺插值占位');
    });
    assert.notStrictEqual(table.staleRestart, table.staleRefresh, lang + ' 两种动作不许共用一句话');
    // 旧键 staleVersion 原本只说「重启」：语义已变，改用新键，绝不把新含义塞回旧键
    assert.strictEqual(Object.prototype.hasOwnProperty.call(table, 'staleVersion'), false,
      lang + ' 仍留着旧键 staleVersion（语义已变，会害下一个人）');
    if (lang === 'zh') {
      assert.ok(table.staleRefresh.indexOf('重启') < 0, 'zh 刷新文案不许提重启: ' + table.staleRefresh);
      assert.ok(table.staleRestart.indexOf('刷新') < 0, 'zh 重启文案不许提刷新: ' + table.staleRestart);
    } else {
      assert.ok(table.staleRefresh.indexOf('restart') < 0, 'en 刷新文案不许提 restart: ' + table.staleRefresh);
      assert.ok(table.staleRestart.indexOf('refresh') < 0, 'en 重启文案不许提 refresh: ' + table.staleRestart);
    }
  });
});

/* 263 「知道了」的键带动作类型：点掉刷新不该连重启一起静音；旧键仍然认 */
testExtra('263 dismiss 键分动作，旧版键仍兼容', () => {
  const v = '1.31.0';
  const kRestart = X.staleDismissKindKey('restart', v);
  const kRefresh = X.staleDismissKindKey('refresh', v);
  assert.ok(kRestart && kRefresh && kRestart !== kRefresh, '两种动作必须是不同的键');
  /* kind 维度：只有认识的 kind 才进键，未知动作必须退化成旧格式（前缀 + 版本号）。
   * 之前只测了 restart / refresh 两个已知值，「任何 kind 都拼进键」那类改法不会红。 */
  const kWhole = X.staleDismissKindKey('', v);
  const kBogus = X.staleDismissKindKey('bogus', v);
  assert.strictEqual(kBogus, kWhole, '未知 kind 必须退化成旧格式键，实际 ' + kBogus);
  assert.strictEqual(kBogus.indexOf('bogus'), -1, '未知 kind 不许拼进键: ' + kBogus);
  assert.ok(kBogus.endsWith(v), '旧格式键仍要以版本号结尾: ' + kBogus);
  assert.strictEqual(X.staleDismissKindKey('Refresh', v), kWhole,
    'kind 大小写敏感：Refresh 不是认识的 kind');
  assert.ok(kRestart.indexOf(X.STALE_DISMISS_PREFIX) === 0, '新键仍以前缀开头: ' + kRestart);
  assert.ok(kRestart.endsWith(v) && kRefresh.endsWith(v), '新键必须以完整版本号结尾（升级边界）');
  const prefix = X.STALE_DISMISS_PREFIX;
  try {
    storage.delete(kRestart);
    storage.delete(kRefresh);
    storage.delete(prefix + v);
    X.writeStaleDismissed(v, 'refresh');
    assert.strictEqual(X.readStaleDismissed(v, 'refresh'), true, '点掉过的刷新提示要记住');
    assert.strictEqual(X.readStaleDismissed(v, 'restart'), false,
      '点掉「刷新即可」不能把「需要重启」一起静音（正是本次要修的该说的不说）');
    // 升级前点掉的旧键（前缀 + 版本号）仍然有效，不该重新烦人
    X.writeStaleDismissed(v);
    assert.strictEqual(storage.has(prefix + v), true, '不带动作类型时写的还是旧格式键');
    assert.strictEqual(X.readStaleDismissed(v, 'restart'), true, '旧键必须仍然认（向后兼容）');
  } finally {
    storage.delete(kRestart);
    storage.delete(kRefresh);
    storage.delete(prefix + v);
  }
});

/* 264 渲染 smoke：只改浏览器代码 → 上屏「刷新」，且绝不出现「重启」 */
testExtra('264 渲染 smoke 刷新提示条不叫人重启', () => {
  const cap = smokeResult && smokeResult.clientStaleCapture;
  assert.ok(cap, 'smoke 未渲染 clientStale 会话');
  const els = cap.nodes.filter((n) => n.props && n.props['data-gt'] === 'stale-version');
  assert.strictEqual(els.length, 1, '只改浏览器代码时必须出现一条提示');
  assert.strictEqual(els[0].props['data-level'], 'info', 'data-level 应为 info');
  assert.strictEqual(els[0].props.role, 'status', '提示条应有 role="status"');
  const text = cap.text.join(' ');
  assert.ok(text.indexOf('刷新') >= 0, '文案应说「刷新」: ' + text.slice(0, 240));
  assert.ok(text.indexOf('重启') < 0, '文案里出现「重启」= 让人做没用的动作: ' + text.slice(0, 240));
  assert.ok(text.indexOf('1.31.0') >= 0 && text.indexOf('1.30.0') >= 0, '文案应含两个版本号');
  const d = smokeResult.clientStaleDiag;
  assert.ok(d, 'clientStale 会话的 lastDiag 没被写入');
  assert.strictEqual(d.staleKind, 'refresh', 'lastDiag.staleKind 实际 ' + (d && d.staleKind));
  assert.strictEqual(d.staleVersion, '1.31.0', 'lastDiag.staleVersion 实际 ' + (d && d.staleVersion));
});

/* 265 渲染 smoke：两半都没变 → 不出提示条，lastDiag 两项都是 null */
testExtra('265 渲染 smoke 两半都没变不打扰', () => {
  const cap = smokeResult && smokeResult.freshBothCapture;
  assert.ok(cap, 'smoke 未渲染「两半都没变」会话');
  assert.strictEqual(cap.nodes.filter((n) => n.props && n.props['data-gt'] === 'stale-version').length, 0,
    '没有要做的动作就不许出提示条');
  assert.ok(cap.text.join(' ').indexOf('1.31.0') < 0, '不提示时不该把版本号撒在面板上');
  const d = smokeResult.freshBothDiag;
  assert.ok(d, '「两半都没变」会话的 lastDiag 没被写入');
  assert.strictEqual(d.staleKind, null, '不提示时 lastDiag.staleKind 应为 null');
  assert.strictEqual(d.staleVersion, null, '不提示时 lastDiag.staleVersion 应为 null');
});

/* ===== 266–271：全新用户「还没有会话」不是假报错（Host 的 rootAbsent 契约）=====
 * 实测：全新用户（会话根目录根本不存在）时 /sessions 返回 missing:1，客户端于是说
 * 「1 个会话目录读不到（不是 0 个会话）」—— 让刚装插件的人去找一个不存在的权限问题。
 * v1.32.0 起 Host 用 rootAbsent:true 表示「目录还不存在」＝正常起点；真错误（ENOTDIR /
 * EACCES）仍然 missing >= 1。老 Host 没有 rootAbsent 键 → 必须与升级前逐字一致。
 */

/* 266 rootAbsent:true ＝全新用户 → 说「还没有会话」，且绝不出现「读不到」 */
testExtra('266 rootAbsent 是正常起点，不说读不到', () => {
  const fresh = { total: 0, missing: 0, scanned: 0, sessions: [], partial: false, rootAbsent: true };
  const zh = X.sessionsEmptyNotice(fresh, 'zh');
  assert.strictEqual(zh.kind, 'noRoot', 'rootAbsent 应判成 noRoot，实际 ' + zh.kind);
  assert.ok(zh.text.indexOf('还没有会话') >= 0, 'zh 文案应说「还没有会话」: ' + zh.text);
  assert.ok(zh.text.indexOf('读不到') < 0, 'zh 全新用户不许出现「读不到」: ' + zh.text);
  const en = X.sessionsEmptyNotice(fresh, 'en');
  assert.strictEqual(en.kind, 'noRoot', 'en 也应判成 noRoot，实际 ' + en.kind);
  assert.ok(/no sessions yet/i.test(en.text), 'en 文案应说 No sessions yet: ' + en.text);
  assert.ok(en.text.toLowerCase().indexOf('could not be read') < 0,
    'en 全新用户不许说 could not be read: ' + en.text);
  // 未知语言按 zh 兜底（与 t() 同一规矩）
  assert.strictEqual(X.sessionsEmptyNotice(fresh, 'fr').text, zh.text);
});

/* 267 老 Host（没有 rootAbsent 键）+ missing:1 → 仍是「读不到」那一句（向后兼容） */
testExtra('267 老 Host 缺 rootAbsent 仍说读不到', () => {
  const broken = { total: 0, missing: 1, scanned: 0, sessions: [], partial: false };
  const zh = X.sessionsEmptyNotice(broken, 'zh');
  assert.strictEqual(zh.kind, 'missing', '真错误应判成 missing，实际 ' + zh.kind);
  assert.ok(zh.text.indexOf('读不到') >= 0, 'zh 真错误仍要说读不到: ' + zh.text);
  assert.strictEqual(zh.text, X.t('zh', 'sessionsMissing', { n: 1 }), '必须还是升级前那一句');
  const en = X.sessionsEmptyNotice(broken, 'en');
  assert.strictEqual(en.kind, 'missing');
  assert.ok(en.text.toLowerCase().indexOf('could not be read') >= 0,
    'en 真错误仍要说 could not be read: ' + en.text);
});

/* 268 rootAbsent 与 missing 同时为真 → 以 rootAbsent 为准（本次要修的假报错） */
testExtra('268 rootAbsent 优先于 missing', () => {
  const both = { total: 0, missing: 1, scanned: 0, sessions: [], partial: false, rootAbsent: true };
  ['zh', 'en'].forEach((lang) => {
    const n = X.sessionsEmptyNotice(both, lang);
    assert.strictEqual(n.kind, 'noRoot', lang + ' 应判成 noRoot，实际 ' + n.kind);
    assert.strictEqual(n.text, X.sessionsEmptyNotice({ rootAbsent: true }, lang).text,
      lang + ' 混进 missing 不该改变这句话');
    assert.ok(lang === 'zh'
      ? n.text.indexOf('读不到') < 0
      : n.text.toLowerCase().indexOf('could not be read') < 0,
    lang + ' rootAbsent 时不许再显示「读不到」: ' + n.text);
  });
});

/* 269 坏形状不当真：字符串 'true' / 数字 1 都不等于布尔 true */
testExtra('269 坏形状的 rootAbsent 不当真', () => {
  ['true', '1', 1, 'yes', null, undefined].forEach((bad) => {
    const noMissing = X.sessionsEmptyNotice({ total: 0, missing: 0, rootAbsent: bad }, 'zh');
    assert.strictEqual(noMissing.kind, 'empty', 'rootAbsent=' + String(bad) + ' 被当成了全新用户');
    assert.strictEqual(noMissing.text, X.t('zh', 'sessionsEmpty'), '坏形状应退回原来的「没有会话」');
    const withMissing = X.sessionsEmptyNotice({ total: 0, missing: 2, rootAbsent: bad }, 'zh');
    assert.strictEqual(withMissing.kind, 'missing', 'rootAbsent=' + String(bad) + ' 吞掉了真错误');
  });
  // 非对象 / 完全没有信息：退回「没有会话」，不抛
  [null, undefined, 42, 'x', []].forEach((junk) => {
    const n = X.sessionsEmptyNotice(junk, 'zh');
    assert.strictEqual(n.kind, 'empty', String(junk) + ' 应退回 empty');
    assert.strictEqual(n.text, X.t('zh', 'sessionsEmpty'));
  });
});

/* 270 中英两套新键齐备，且不与「没有会话 / 读不到」共用一句话 */
testExtra('270 sessionsNoRoot 中英齐备且语义独立', () => {
  ['zh', 'en'].forEach((lang) => {
    const table = X.STRINGS[lang];
    const v = table.sessionsNoRoot;
    assert.ok(typeof v === 'string' && v.trim().length > 0, lang + ' 缺少非空文案键 sessionsNoRoot');
    assert.notStrictEqual(v, table.sessionsEmpty, lang + ' 不许复用 sessionsEmpty（语义不同）');
    assert.notStrictEqual(v, table.sessionsMissing, lang + ' 不许复用 sessionsMissing');
    assert.ok(v.indexOf('{n}') < 0, lang + ' 全新用户没有数字可插，文案不该带 {n}: ' + v);
  });
  assert.ok(X.STRINGS.zh.sessionsNoRoot.indexOf('还没有会话') >= 0,
    'zh 文案要表明这是正常起点: ' + X.STRINGS.zh.sessionsNoRoot);
  assert.ok(X.STRINGS.zh.sessionsNoRoot.indexOf('读不到') < 0,
    'zh 文案不许暗示读不到: ' + X.STRINGS.zh.sessionsNoRoot);
  assert.ok(/no sessions yet/i.test(X.STRINGS.en.sessionsNoRoot),
    'en 文案要表明这是正常起点: ' + X.STRINGS.en.sessionsNoRoot);
  assert.ok(X.STRINGS.en.sessionsNoRoot.toLowerCase().indexOf('could not') < 0,
    'en 文案不许暗示读不到: ' + X.STRINGS.en.sessionsNoRoot);
});

/* 271 total === 0 且非 rootAbsent → 仍是原来的「没有会话」（别把新话术撒给所有人） */
testExtra('271 扫到目录但没有会话仍是「没有会话」', () => {
  const empty = { total: 0, missing: 0, scanned: 0, sessions: [], partial: false, rootAbsent: false };
  ['zh', 'en'].forEach((lang) => {
    const n = X.sessionsEmptyNotice(empty, lang);
    assert.strictEqual(n.kind, 'empty', lang + ' 应判成 empty');
    assert.strictEqual(n.text, X.t(lang, 'sessionsEmpty'), lang + ' 必须是升级前的那句');
    assert.notStrictEqual(n.text, X.t(lang, 'sessionsNoRoot'), lang + ' 不许把全新用户的话术撒给已有目录的人');
  });
});

/* 272 均匀度：0.44 / 0.83 / 1 都要上屏，且是两个**看得出差别**的数
 *     （标签写「均匀」：0.83 比 0.44 更均摊，所以 0.44 更偏科 —— 只描述分布）。 */
testExtra('272 均匀度：有值就上屏，0.44 与 0.83 显示成不同的数', () => {
  const skew = X.toolEvennessText(0.44, 'zh');
  const flat = X.toolEvennessText(0.83, 'zh');
  const full = X.toolEvennessText(1, 'zh');
  assert.ok(skew.indexOf('0.44') >= 0, '0.44 没显示出来: ' + skew);
  assert.ok(flat.indexOf('0.83') >= 0, '0.83 没显示出来: ' + flat);
  assert.ok(/(^|\D)1(\.0+)?$/.test(full), '1 应显示成 1（等价 1.0），实际 ' + full);
  assert.notStrictEqual(skew, flat, '两个不同取值必须显示成不同的文案，否则看不出谁更偏');
  assert.ok(skew.indexOf('均匀') >= 0, 'zh 标签要说明这是「均匀度」（越大越均摊）: ' + skew);
  const en = X.toolEvennessText(0.44, 'en');
  assert.ok(en.indexOf('0.44') >= 0 && /even/i.test(en), 'en 也要带数值与标签: ' + en);
});

/* 272b 4 位精度真的上屏：Host 已算到 4 位，界面不许又舍回 2 位。
 *      0.8158 → 「工具均匀 0.8158」（2 位会显示成 0.82，两层刻度就对不上了）。
 *      这条与 Host 侧 apps-host 的 91e（0.8157）成对：一边守算，一边守显示。 */
testExtra('272b 均匀度按 4 位渲染：0.8158 上屏（不是 0.82），有几位就显示几位', () => {
  const four = X.toolEvennessText(0.8158, 'zh');
  assert.ok(four.indexOf('0.8158') >= 0, '4 位没渲染出来: ' + four);
  assert.strictEqual(four.indexOf('0.82'), -1, '被舍回 2 位了（0.82）: ' + four);
  assert.ok(X.toolEvennessText(0.8158, 'en').indexOf('0.8158') >= 0, 'en 也要 4 位');
  // 不补零：Host 给 0.793（本身只有 3 位有意义的数字）就显示 0.793，不补成 0.7930
  const three = X.toolEvennessText(0.793, 'zh');
  assert.ok(three.indexOf('0.793') >= 0, '0.793 没原样显示: ' + three);
  assert.strictEqual(three.indexOf('0.7930'), -1, '补零等于凭空多报一层精度: ' + three);
  // 0.82 这种本来就只有 2 位的值仍然显示 0.82（不因为刻度变细就补零到 4 位）
  assert.ok(X.toolEvennessText(0.82, 'zh').indexOf('0.82') >= 0, '0.82 应原样显示');
});

/* 272c 列宽：4 位小数（0.8158）比 2 位（0.82）宽 2 个字符，会不会被裁？
 *      这一格是 flex:0 0 auto 且**没有定宽**，多出的宽度由标题（flex:1 1 auto + min-width:0 +
 *      省略号）让出，不会溢出也不会截断 —— 所以不需要「放宽列宽」；反过来说，谁给它加了
 *      width / flex-basis / min-width，谁就必须在这里同时改宽，这条断言会先变红。 */
testExtra('272c 均匀度格没有定宽：4 位小数由标题让出宽度，不裁切不换行', () => {
  const bodies = cssRuleBodies('.gt-session-evenness');
  assert.ok(bodies.length >= 1, '找不到 .gt-session-evenness 规则块，断言不能空转');
  const all = bodies.join(' | ');
  assert.ok(/flex\s*:\s*0\s+0\s+auto/.test(all), '该格不是 flex:0 0 auto（会参与伸缩）: ' + all);
  // 定宽的每一种写法都要认：width / min-width / max-width / flex-basis / inline-size(逻辑宽) / size，
  // 以及 flex 简写里带长度的第三段（flex:0 0 60px）。只认 min-width 会让 flex-basis:60px 溜过去。
  const FIXED_W = /(?:^|[;{])\s*(?:min-width|max-width|width|inline-size|block-size|flex-basis|size)\s*:/;
  assert.strictEqual(FIXED_W.test(all), false,
    '该格被加了定宽（width / flex-basis / inline-size 等）：4 位小数（0.8158 比 0.82 宽 2 字符）会被裁掉，必须一并放宽: ' + all);
  const FLEX_LEN = /(?:^|[;{])\s*flex\s*:\s*[^;{}]*?[\s,]\d+(?:px|%|em|rem|ch|ex)\b/;
  assert.strictEqual(FLEX_LEN.test(all), false,
    '该格的 flex 简写给了定长基值（例如 flex:0 0 60px），宽度不随标题让出: ' + all);
  assert.ok(/white-space\s*:\s*nowrap/.test(all), '该格必须 nowrap（换行会撑高整行）: ' + all);
});

/* 273 null = 没算出来（工具 0 次 / 不同工具名 < 2）→ 整段不渲染。
 *     绝不能画成「—」或「0」：除零/单工具本来就算不出熵，那是缺失不是 0。 */
testExtra('273 均匀度 null / 缺失：整段空串（不画 — 也不画 0）', () => {
  ['zh', 'en'].forEach((lang) => {
    assert.strictEqual(X.toolEvennessText(null, lang), '', lang + ' null 必须空串');
    assert.strictEqual(X.toolEvennessText(undefined, lang), '', lang + ' undefined 必须空串');
  });
  // 老 Host 压根没有这个键：从行对象上取出来的就是 undefined，同一个判据
  const row = { id: 'sess-old-host', records: 10, compactions: 1, toolCalls: 5 };
  assert.strictEqual(X.toolEvennessText(row.toolEvenness, 'zh'), '', '缺键必须空串');
});

/* 274 坏形状一律空串且不抛：字符串 '0.66' 不是数、NaN / ±Infinity 不是有限数、
 *     负数与 > 1 越界（均匀度定义域就是 [0,1]）—— 统统当作没数据，不猜、不截断。 */
testExtra('274 均匀度坏形状：空串且不抛', () => {
  const bad = ['0.66', 'x', '', NaN, Infinity, -Infinity, -0.1, -1, 1.0001, 1.5, 2, true, false, {}, [], function () {}, Symbol('0.5')];
  bad.forEach((v) => {
    assert.doesNotThrow(() => X.toolEvennessText(v, 'zh'), '坏形状抛错了: ' + String(v));
    assert.strictEqual(X.toolEvennessText(v, 'zh'), '', '坏形状必须空串: ' + String(v));
  });
  // 边界值本身是合法数据（0 = 完全偏科，1 = 完全均摊）
  assert.ok(X.toolEvennessText(0, 'zh').indexOf('0') >= 0, '0 是合法取值');
  assert.ok(X.toolEvennessText(1, 'zh').indexOf('1') >= 0, '1 是合法取值');
});

/* 275 两套文案都齐，且插值真的接参数（不是写死的数字）。 */
testExtra('275 均匀度文案：中英新键齐备且带 {value} 插值', () => {
  ['zh', 'en'].forEach((lang) => {
    const table = X.STRINGS[lang];
    ['sessionsToolEvenness', 'sessionsToolEvennessNote'].forEach((key) => {
      assert.ok(Object.prototype.hasOwnProperty.call(table, key), lang + ' 缺少 ' + key);
      assert.strictEqual(typeof table[key], 'string', lang + ' 的 ' + key + ' 不是字符串');
      assert.ok(table[key].trim().length > 0, lang + ' 的 ' + key + ' 是空串');
    });
    assert.ok(table.sessionsToolEvenness.indexOf('{value}') >= 0,
      lang + ' 的标签没有 {value}: ' + table.sessionsToolEvenness);
    assert.ok(X.t(lang, 'sessionsToolEvenness', { value: '0.66' }).indexOf('0.66') >= 0,
      lang + ' 插值没生效');
    // 说明文字（title）要交代量纲，否则 0.66 是个没有参照的数字
    assert.ok(table.sessionsToolEvennessNote.indexOf('0–1') >= 0 || table.sessionsToolEvennessNote.indexOf('0-1') >= 0,
      lang + ' 的说明没写量纲: ' + table.sessionsToolEvennessNote);
  });
});

/* 276 只描述事实，不判好坏：均匀度不是「得分」，偏科也不一定是缺陷
 *     （3 个工具深挖 vs 20 个工具乱试，都是正常做法）。 */
testExtra('276 均匀度文案不含价值判断', () => {
  const zhText = [
    X.STRINGS.zh.sessionsToolEvenness, X.STRINGS.zh.sessionsToolEvennessNote,
    X.toolEvennessText(0.44, 'zh'), X.toolEvennessText(0.83, 'zh'), X.toolEvennessText(1, 'zh'),
  ].join(' ');
  assert.strictEqual(/[好差优劣]/.test(zhText), false, 'zh 文案出现了价值判断: ' + zhText);
  const enText = [
    X.STRINGS.en.sessionsToolEvenness, X.STRINGS.en.sessionsToolEvennessNote,
    X.toolEvennessText(0.44, 'en'), X.toolEvennessText(0.83, 'en'), X.toolEvennessText(1, 'en'),
  ].join(' ');
  assert.strictEqual(/\b(good|bad|better|worse|best|worst|poor|great|excellent)\b/i.test(enText), false,
    'en 文案出现了价值判断: ' + enText);
});

/* 277 渲染：有值的行长出这一格（带说明 title），null 行整段不存在 ——
 *     这条守的是「26% 的会话不能看起来像坏了」。 */
testExtra('277 渲染：有值的行显示均匀度，null 行整段不渲染', () => {
  const cap = smokeResult && smokeResult.sessionsEvennessCapture;
  assert.ok(cap, '缺少均匀度渲染捕获');
  const cells = cap.nodes.filter((n) => n.props && n.props['data-gt'] === 'session-evenness');
  assert.strictEqual(cells.length, 2, '只有两行有值，第三行 null 必须整段不渲染，实际 ' + cells.length);
  const texts = cells.map((n) => String(n.props.children));
  assert.ok(texts.some((t) => t.indexOf('0.44') >= 0), '0.44 那行没上屏: ' + texts.join(' | '));
  assert.ok(texts.some((t) => t.indexOf('0.83') >= 0), '0.83 那行没上屏: ' + texts.join(' | '));
  texts.forEach((t) => {
    assert.strictEqual(t.indexOf('—'), -1, '空白不许用 — 占位: ' + t);
  });
  cells.forEach((n) => {
    assert.ok(typeof n.props.title === 'string' && n.props.title.trim().length > 0,
      '每一格都要带说明（0.66 单独出现，用户不知道参照）');
  });
  // 行数没变：加一格不许把别的行挤掉
  const rows = cap.nodes.filter((n) => n.props && typeof n.props.className === 'string' && n.props.className.indexOf('gt-session') >= 0 && n.props['data-session']);
  assert.strictEqual(rows.length, 3, '三个会话应都在，实际 ' + rows.length);
});

/* ── 278~284 工具均匀度（toolEvenness）也是一个排序键（v1.36.1 补）─────────────
 * 背景：Host 从 v1.36.0 起就把 toolEvenness 列进 SESSION_SORT_KEYS（sortValue 里有显式
 * 分支、null 排末尾），会话行上也显示了 0.44 / 0.83 这种数字 —— 但客户端那份表漏了它，
 * 下拉框里没有这一项：**数字看得见，却没法按它排**。
 * 这不是「UI 承诺做不到的动作」（v1.19.0），是它的反面：Host 做得到、UI 不给入口。
 * 这里守三件事：两份表逐字一致 / 排序时 null 仍排末尾 / 文案只描述分布、不判好坏。 */

/* 278 两份表逐字一致。
 * 为什么读 index.js 源码而不是 import：两份表都是模块内 const（都没导出），
 * 而为了读一个私有常量去 import 整份 Host 不值当；源码文本是唯一真源，
 * 用正则抽出来逐项比对 —— 任何一边加键或删键都会变红。 */
testExtra('278 客户端 SESSION_SORT_KEYS 与 Host 逐字一致（含 toolEvenness）', () => {
  assert.ok(X.SESSION_SORT_KEYS.indexOf('toolEvenness') >= 0,
    '客户端缺 toolEvenness: ' + X.SESSION_SORT_KEYS.join(','));
  assert.strictEqual(X.isSessionSortKey('toolEvenness'), true,
    'isSessionSortKey 拒了 toolEvenness（onChange 会把用户的选项打回 burn）');
  const hostSrc = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  const m = hostSrc.match(/const SESSION_SORT_KEYS = \[([^\]]*)\]/);
  assert.ok(m, 'index.js 里找不到 SESSION_SORT_KEYS 定义');
  const hostKeys = m[1].split(',')
    .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
    .filter((s) => s.length > 0);
  assert.deepEqual(X.SESSION_SORT_KEYS, hostKeys,
    '两份排序键表不一致：客户端 [' + X.SESSION_SORT_KEYS.join(',') + '] / Host [' + hostKeys.join(',') + ']');
});

/* 279 入口真的在界面上：下拉框的选项列表逐项等于 SESSION_SORT_KEYS，
 *     并且每个键都有能解析成非空文本的文案（漏一条 = 下拉里出现一行空白）。 */
testExtra('279 下拉框有 toolEvenness 选项且每个键都有双语文案', () => {
  const cap = smokeResult && smokeResult.sessionsEvennessCapture;
  assert.ok(cap, '缺少会话视图渲染捕获');
  const sel = cap.nodes.find((n) => n.props && n.props['data-gt'] === 'sessions-sort');
  assert.ok(sel, '会话视图缺少 data-gt="sessions-sort" 排序控件');
  const opts = Array.isArray(sel.props.children) ? sel.props.children : [sel.props.children];
  const values = opts.map((o) => o && o.props && o.props.value);
  assert.deepEqual(values, X.SESSION_SORT_KEYS, '下拉选项必须与 SESSION_SORT_KEYS 一一对应: ' + values.join(','));
  const opt = opts.find((o) => o && o.props && o.props.value === 'toolEvenness');
  assert.ok(opt, '排序控件缺少 toolEvenness 选项（这就是本 bug 本身）');
  assert.strictEqual(opt.props.children, X.STRINGS.zh.sessionsSortToolEvenness, '选项文案应取 STRINGS.zh');
  X.SESSION_SORT_KEYS.forEach((k) => {
    const labelKey = X.SESSION_SORT_LABELS[k];
    assert.ok(labelKey, '排序键缺少文案键: ' + k);
    ['zh', 'en'].forEach((lang) => {
      const s = X.STRINGS[lang][labelKey];
      assert.ok(typeof s === 'string' && s.trim().length > 0, lang + ' 的 ' + labelKey + ' 为空');
    });
  });
});

/* 280 降序：0.9 在 0.3 前面；且不修改入参数组（sortSessions 契约：返回新数组）。 */
testExtra('280 按工具均匀度降序排序', () => {
  const list = [
    { id: 'skew', toolEvenness: 0.3 },
    { id: 'flat', toolEvenness: 0.9 },
    { id: 'mid', toolEvenness: 0.6 },
  ];
  assert.deepEqual(X.sortSessions(list, 'toolEvenness', 'desc').map((s) => s.id), ['flat', 'mid', 'skew']);
  assert.deepEqual(list.map((s) => s.id), ['skew', 'flat', 'mid'], 'sortSessions 改了入参数组');
});

/* 281 null 排末尾（降序）：[0.3, null, 0.9] → [0.9, 0.3, null]。
 *     口径与 Host 的 sortValue 一致：算不出来就是 null，不许当 0 参与排序
 *     （当 0 会让「没测过」的会话沉到最底，看着像「最均匀」）。 */
testExtra('281 工具均匀度 null 排末尾（降序，不当 0）', () => {
  const list = [
    { id: 'low', toolEvenness: 0.3 },
    { id: 'nil', toolEvenness: null },
    { id: 'high', toolEvenness: 0.9 },
  ];
  assert.deepEqual(X.sortSessions(list, 'toolEvenness', 'desc').map((s) => s.id), ['high', 'low', 'nil']);
});

/* 282 升序时 null 仍排末尾（不是跑到最前面）；缺失键与坏形状（字符串）同样当 null。 */
testExtra('282 工具均匀度升序时 null 仍排末尾', () => {
  const list = [
    { id: 'low', toolEvenness: 0.3 },
    { id: 'nil', toolEvenness: null },
    { id: 'high', toolEvenness: 0.9 },
    { id: 'missing' },
    { id: 'stringy', toolEvenness: '0.5' },
  ];
  assert.deepEqual(X.sortSessions(list, 'toolEvenness', 'asc').map((s) => s.id),
    ['low', 'high', 'nil', 'missing', 'stringy']);
});

/* 283 文案口径：只描述分布、不判好坏；且要短到不会把工具栏挤成两行
 *     （与 228 同一条尺子：zh <= 12 字 / en <= 32 字符。.gt-sessions-sort 是 max-width:100% +
 *     按内容取自然宽，过长的选项撑不破工具栏，只会让它 flex-wrap 换行 —— 换行是降级，不是想要的结果）。 */
testExtra('283 工具均匀度文案不判好坏且不会把工具栏挤成两行', () => {
  const zh = X.STRINGS.zh.sessionsSortToolEvenness;
  const en = X.STRINGS.en.sessionsSortToolEvenness;
  assert.ok(zh.length <= 12, 'zh 文案过长（下拉框按内容自适应，过长会把工具栏挤到换行）: ' + zh);
  assert.ok(en.length <= 32, 'en 文案过长（下拉框按内容自适应，过长会把工具栏挤到换行）: ' + en);
  assert.ok(zh.indexOf('均匀') >= 0, 'zh 文案应写明指标名（均匀度）: ' + zh);
  assert.ok(/evenness/i.test(en), 'en 文案应写明指标名（evenness）: ' + en);
  assert.strictEqual(/[好差优劣]/.test(zh), false, 'zh 文案出现了价值判断（只描述分布）: ' + zh);
  assert.strictEqual(/\b(good|bad|better|worse|best|worst|poor|great|excellent|higher)\b/i.test(en), false,
    'en 文案出现了价值判断（只描述分布）: ' + en);
});

/* 284 选这一项时请求真的带出去：URL 是唯一构建入口，sort 走编码后的键名；
 *     不认识的键仍回落 burn —— 不能把 toolEvenness 写成默认值。 */
testExtra('284 选工具均匀度时 URL 带 sort=toolEvenness', () => {
  assert.strictEqual(X.sessionsListUrl('toolEvenness', 'desc', 200, 0, ''),
    '/git-tree/sessions?sort=toolEvenness&order=desc&limit=200');
  assert.strictEqual(X.sessionsListUrl('nope', 'desc', 200, 0, ''),
    '/git-tree/sessions?sort=burn&order=desc&limit=200', '未知键应回落 burn');
});

/* ── 285~293 工具密度趋势 callDensityTrend（**第一个方向量**）────────────────────
 * 已发布的指标全是水平量（总共多少次、多长、多偏科）。这个是方向量：
 *   trend = (后半工具调用数 / 后半事件数) / (前半工具调用数 / 前半事件数)
 * > 1 越跑越密、= 1 前后一样、< 1 越跑越疏（Host 已舍到 2 位小数）。
 * 这里守四件事：① 方向一眼看懂（不给「0.33 是加速还是减速」这种心算）；② 正好 1 说「前后均匀」
 * 而不是「加速 1.00」；③ null / 坏形状整段不渲染；④ 只描述、不评价。 */

/* 285 加速：2 = 后半密度是前半的两倍 → 「加速 +100%」。
 * 用百分比而不是倍数：方向词已经给了方向，数字只需要给「差多少」，免得用户心算「×2 是什么的 2 倍」。 */
testExtra('285 密度趋势 2：文案表明在加速（+100%）', () => {
  const zh = X.callDensityTrendText(2, 'zh');
  const en = X.callDensityTrendText(2, 'en');
  assert.ok(zh.indexOf('加速') >= 0, 'zh 没说明方向（加速）: ' + zh);
  assert.ok(zh.indexOf('+100%') >= 0, 'zh 缺偏离量 +100%: ' + zh);
  assert.strictEqual(zh.indexOf('减速'), -1, 'zh 把加速说成了减速: ' + zh);
  assert.ok(/faster/i.test(en), 'en 没说明方向（faster）: ' + en);
  assert.ok(en.indexOf('+100%') >= 0, 'en 缺偏离量 +100%: ' + en);
});

/* 286 减速：0.33 = 后半只剩三分之一密度 → 「减速 -67%」，且不许带「加速」两个字。 */
testExtra('286 密度趋势 0.33：文案表明在减速（-67%）', () => {
  const zh = X.callDensityTrendText(0.33, 'zh');
  const en = X.callDensityTrendText(0.33, 'en');
  assert.ok(zh.indexOf('减速') >= 0, 'zh 没说明方向（减速）: ' + zh);
  assert.ok(zh.indexOf('-67%') >= 0, 'zh 缺偏离量 -67%: ' + zh);
  assert.strictEqual(zh.indexOf('加速'), -1, 'zh 把减速说成了加速: ' + zh);
  assert.ok(/slower/i.test(en), 'en 没说明方向（slower）: ' + en);
  assert.ok(en.indexOf('-67%') >= 0, 'en 缺偏离量 -67%: ' + en);
});

/* 287 **本任务的核心**：正好 1 必须说「前后均匀」。
 * p50 就是 1.000 —— 一半真实会话前后完全一样。写成「加速 1.00」等于给「没变化」贴了一个方向，
 * 而且所有行的数字都在 1 附近，会让人以为有个叫「加速」的指标、值恒为 1。 */
testExtra('287 密度趋势 1：文案表明「前后均匀」，不是「加速 1.00」', () => {
  ['zh', 'en'].forEach((lang) => {
    const s = X.callDensityTrendText(1, lang);
    assert.ok(s.length > 0, lang + ' 1 必须上屏（不是缺失）');
    assert.strictEqual(/\d/.test(s), false, lang + ' 前后一样时不该给数字: ' + s);
    assert.strictEqual(/加速|faster|减速|slower/i.test(s), false, lang + ' 把「没变化」贴成了方向: ' + s);
  });
  assert.ok(X.callDensityTrendText(1, 'zh').indexOf('前后均匀') >= 0, 'zh 1 应写「前后均匀」');
  assert.ok(/even/i.test(X.callDensityTrendText(1, 'en')), 'en 1 应写 even');
  // 比 2 位更细的输入（1.001 / 0.999）四舍五入后偏离 0 个百分点：同样不许输出「+0%」
  [1.001, 0.999].forEach((v) => {
    ['zh', 'en'].forEach((lang) => {
      const s = X.callDensityTrendText(v, lang);
      assert.strictEqual(/%/.test(s), false, '偏离不足 1% 不许输出 0%: ' + v + ' → ' + s);
    });
  });
});

/* 288 null = 没算出来（事件 < 20 / 前半 0 次调用 / 根本没量到）→ 整段不渲染。
 * 95.8% 的会话有值，给剩下 4% 画「—」或 0 会让人以为功能坏了，或者以为「已经停手」。 */
testExtra('288 密度趋势 null / 缺失：整段空串', () => {
  ['zh', 'en'].forEach((lang) => {
    assert.strictEqual(X.callDensityTrendText(null, lang), '', lang + ' null 必须空串');
    assert.strictEqual(X.callDensityTrendText(undefined, lang), '', lang + ' undefined 必须空串');
  });
  const row = { id: 'sess-old-host', records: 10, compactions: 1, toolCalls: 5 };
  assert.strictEqual(X.callDensityTrendText(row.callDensityTrend, 'zh'), '', '老 Host 缺键必须空串');
});

/* 289 坏形状一律空串且不抛：字符串 '1.5' 不是数、NaN / ±Infinity 不是有限数、负数越出比值定义域。
 * 另一面：**0 是合法值**（Host 明说「后半一次调用都没有」= 可算的 0）→ 减速 -100%，
 * 不能把它和 null 一起吞掉，否则「会话后半程停手」这件事永远看不见。 */
testExtra('289 密度趋势坏形状：空串且不抛；0 是合法值', () => {
  const bad = ['1.5', 'x', '', NaN, Infinity, -Infinity, -0.1, -1, -2, true, false, {}, [], function () {}, Symbol('2')];
  bad.forEach((v) => {
    assert.doesNotThrow(() => X.callDensityTrendText(v, 'zh'), '坏形状抛错了: ' + String(v));
    assert.strictEqual(X.callDensityTrendText(v, 'zh'), '', '坏形状必须空串: ' + String(v));
  });
  const zero = X.callDensityTrendText(0, 'zh');
  assert.ok(zero.indexOf('减速') >= 0 && zero.indexOf('-100%') >= 0, '0 应是减速 -100%（后半没调用），实际 ' + zero);
});

/* 290 两套文案齐备、插值真的接参数、说明交代了量纲与「1 = 一样」。 */
testExtra('290 密度趋势文案：中英键齐备、{pct} 插值生效、说明写清量纲', () => {
  ['zh', 'en'].forEach((lang) => {
    const table = X.STRINGS[lang];
    ['sessionsTrendUp', 'sessionsTrendDown', 'sessionsTrendEven', 'sessionsTrendNote', 'sessionsSortCallDensityTrend']
      .forEach((key) => {
        assert.ok(Object.prototype.hasOwnProperty.call(table, key), lang + ' 缺少 ' + key);
        assert.strictEqual(typeof table[key], 'string', lang + ' 的 ' + key + ' 不是字符串');
        assert.ok(table[key].trim().length > 0, lang + ' 的 ' + key + ' 是空串');
      });
    assert.ok(table.sessionsTrendUp.indexOf('{pct}') >= 0, lang + ' 加速文案没有 {pct}: ' + table.sessionsTrendUp);
    assert.ok(table.sessionsTrendDown.indexOf('{pct}') >= 0, lang + ' 减速文案没有 {pct}: ' + table.sessionsTrendDown);
    assert.ok(X.t(lang, 'sessionsTrendUp', { pct: 42 }).indexOf('42') >= 0, lang + ' 插值没生效');
    // 说明文字要交代「比值怎么读」：单看「+20%」不知道是相对什么
    assert.ok(table.sessionsTrendNote.indexOf('>1') >= 0 && table.sessionsTrendNote.indexOf('<1') >= 0,
      lang + ' 的说明没写清方向判据: ' + table.sessionsTrendNote);
  });
});

/* 291 只描述、不评价：加速不是好消息，减速也不是坏消息（会话收尾时调用变疏是正常的）。
 *     顺带守文案长度：.gt-sessions-sort 是 max-width:100% + 按内容取自然宽（同 283 的尺子），
 *     过长撑不破工具栏，只会让它 flex-wrap 换行 —— 工具栏变成两行。 */
testExtra('291 密度趋势文案不判好坏，且不会把工具栏挤成两行', () => {
  const zhText = [
    X.STRINGS.zh.sessionsTrendUp, X.STRINGS.zh.sessionsTrendDown, X.STRINGS.zh.sessionsTrendEven,
    X.STRINGS.zh.sessionsTrendNote, X.callDensityTrendText(2, 'zh'),
    X.callDensityTrendText(0.33, 'zh'), X.callDensityTrendText(1, 'zh'),
  ].join(' ');
  assert.strictEqual(/[好差优劣]/.test(zhText), false, 'zh 文案出现了价值判断: ' + zhText);
  const enText = [
    X.STRINGS.en.sessionsTrendUp, X.STRINGS.en.sessionsTrendDown, X.STRINGS.en.sessionsTrendEven,
    X.STRINGS.en.sessionsTrendNote, X.callDensityTrendText(2, 'en'),
    X.callDensityTrendText(0.33, 'en'), X.callDensityTrendText(1, 'en'),
  ].join(' ');
  assert.strictEqual(/\b(good|bad|better|worse|best|worst|poor|great|excellent|higher)\b/i.test(enText), false,
    'en 文案出现了价值判断: ' + enText);
  assert.ok(X.STRINGS.zh.sessionsSortCallDensityTrend.length <= 12,
    'zh 排序文案过长（下拉框按内容自适应，过长会把工具栏挤到换行）: ' + X.STRINGS.zh.sessionsSortCallDensityTrend);
  assert.ok(X.STRINGS.en.sessionsSortCallDensityTrend.length <= 32,
    'en 排序文案过长（下拉框按内容自适应，过长会把工具栏挤到换行）: ' + X.STRINGS.en.sessionsSortCallDensityTrend);
  assert.ok(X.STRINGS.zh.sessionsSortCallDensityTrend.indexOf('趋势') >= 0, 'zh 排序文案要写明是趋势');
  assert.ok(/trend/i.test(X.STRINGS.en.sessionsSortCallDensityTrend), 'en 排序文案要写明是 trend');
});

/* 292 渲染：三行有值各自长出一格（加速 / 减速 / 前后均匀），null 行整段不存在。
 *     这条守两件事：① 纯函数对、接线没接上；② null 行凭空长出「加速 0.00」这种假数据。 */
testExtra('292 渲染：有值的行显示方向，null 行整段不渲染', () => {
  const cap = smokeResult && smokeResult.sessionsTrendCapture;
  assert.ok(cap, '缺少密度趋势渲染捕获');
  const cells = cap.nodes.filter((n) => n.props && n.props['data-gt'] === 'session-trend');
  assert.strictEqual(cells.length, 3, '只有三行有值，null 行必须整段不渲染，实际 ' + cells.length);
  const texts = cells.map((n) => String(n.props.children));
  assert.ok(texts.some((t) => t.indexOf('加速') >= 0 && t.indexOf('+100%') >= 0), '加速那行没上屏: ' + texts.join(' | '));
  assert.ok(texts.some((t) => t.indexOf('减速') >= 0 && t.indexOf('-67%') >= 0), '减速那行没上屏: ' + texts.join(' | '));
  assert.ok(texts.some((t) => t.indexOf('前后均匀') >= 0), '前后一样那行没写「前后均匀」: ' + texts.join(' | '));
  texts.forEach((t) => {
    assert.strictEqual(t.indexOf('—'), -1, '空白不许用 — 占位: ' + t);
    assert.strictEqual(/加速\s*1(\.0+)?%?/.test(t), false, '出现了「加速 1.00」这种废话: ' + t);
  });
  cells.forEach((n) => {
    assert.ok(typeof n.props.title === 'string' && n.props.title.trim().length > 0,
      '每一格都要带说明（「+100%」单独出现，用户不知道是相对前半还是相对平均）');
  });
  const rows = cap.nodes.filter((n) => n.props && typeof n.props.className === 'string'
    && n.props.className.indexOf('gt-session') >= 0 && n.props['data-session']);
  assert.strictEqual(rows.length, 4, '四个会话应都在（加一格不许挤掉行），实际 ' + rows.length);
});

/* 293 它真的是排序键：Host 与客户端两份表逐字一致（278 已守），这里守排序行为 ——
 *     null 与坏形状一律排末尾，升序降序都一样（不许跑到最前面冒充「最疏」）。 */
testExtra('293 按密度趋势排序：升序降序都把 null 排末尾', () => {
  const list = [
    { id: 'slow', callDensityTrend: 0.33 },
    { id: 'nil', callDensityTrend: null },
    { id: 'fast', callDensityTrend: 2 },
    { id: 'flat', callDensityTrend: 1 },
    { id: 'missing' },
    { id: 'stringy', callDensityTrend: '1.5' },
  ];
  assert.strictEqual(X.isSessionSortKey('callDensityTrend'), true,
    'isSessionSortKey 拒了 callDensityTrend（onChange 会把用户的选项打回 burn）');
  assert.deepEqual(X.sortSessions(list, 'callDensityTrend', 'desc').map((s) => s.id),
    ['fast', 'flat', 'slow', 'nil', 'missing', 'stringy']);
  assert.deepEqual(X.sortSessions(list, 'callDensityTrend', 'asc').map((s) => s.id),
    ['slow', 'flat', 'fast', 'nil', 'missing', 'stringy']);
  assert.deepEqual(list.map((s) => s.id), ['slow', 'nil', 'fast', 'flat', 'missing', 'stringy'],
    'sortSessions 改了入参数组');
  assert.strictEqual(X.sessionsListUrl('callDensityTrend', 'desc', 200, 0, ''),
    '/git-tree/sessions?sort=callDensityTrend&order=desc&limit=200');
});

/* 294 这一格不能把会话行撑破（v1.27.0「右侧被裁 345px」那类 bug 的同类哨兵）。
 * 数字来自真实测量（headless Edge + 本文件的行 CSS + 13px 基准字号）：
 *   含趋势格的固定宽度和是 459px（不含是 402px），>=480px 整行放得下，
 *   再窄只会挤标题/溢出右侧。所以约定：<=480px 时这一格隐藏 ——
 *   等于把窄面板的几何还原成加这格之前。删掉这条媒体查询不会让任何纯函数用例变红，
 *   只会让窄面板真的开始裁字，所以由这条静态契约兜住（同 238 的判据思路）。 */
testExtra('294 趋势格窄面板（<=480px）隐藏，不撑破会话行', () => {
  const bodies = cssRuleBodies('.gt-session-trend');
  assert.ok(bodies.length >= 1, '找不到 .gt-session-trend 规则块，断言不能空转');
  assert.ok(bodies.some((b) => /white-space\s*:\s*nowrap/.test(b)),
    '趋势格必须 nowrap：换行会把整行撑高、与相邻行错位。现有规则: ' + bodies.join(' | '));
  assert.ok(bodies.some((b) => /flex\s*:\s*0\s+0\s+auto/.test(b)),
    '趋势格必须 flex:0 0 auto（不参与伸缩，宽度由标题让出）。现有规则: ' + bodies.join(' | '));
  const media = /@media \(max-width: 480px\) \{ \.gt-session-trend \{ display:\s*none; \} \}/.exec(src);
  assert.ok(media, '缺 (max-width: 480px) 下隐藏 .gt-session-trend 的媒体查询：459px 固定宽在窄面板会裁掉右侧');
});

/* ===== 窄侧栏溢出（容器查询，v1.38.0）=====
 * 背景：会话行的降级规则原来只有 @media（看视口宽），但侧栏宽是用户拖的 ——
 * 实测侧栏拖到 400px、视口仍 1680px 时四格 computed display 全是 block，
 * 行宽 399 而固定格之和 466，溢出 16 个元素、.gt-sessions-list 横向 +133px。
 * 修法：把 .gt-sessions-list 变成查询容器，按容器宽（≈行宽）阶梯隐藏格子。
 * 这些是静态 CSS 契约（同 238 / 294 的判据思路）：布局事实在 vm 沙箱里量不出来，
 * 所以只咬住源码里的字面量 + 实测出来的阈值下限。
 */

/* 295 容器本体：没有 container-type 就没有容器查询，窄侧栏照旧溢出。 */
testExtra('295 会话列表是容器查询的容器（container-type:inline-size）', () => {
  const bodies = cssRuleBodies('.gt-sessions-list');
  assert.ok(bodies.length >= 1, '找不到 .gt-sessions-list 规则块，断言不能空转');
  assert.ok(bodies.some((b) => /(?:^|;|\s)container-type\s*:\s*inline-size\s*(?:;|$)/.test(b)),
    '.gt-sessions-list 缺 container-type:inline-size —— 拖窄侧栏时没有东西按本容器宽度降级。现有规则: '
    + bodies.join(' | '));
});

/* 296 至少两档，且宽档在前（先撤宽的格，再撤窄的格）。 */
testExtra('296 存在 @container 且至少两档不同宽度，从宽到窄阶梯降级', () => {
  /* 只认「@container (max-width: Npx) { 选择器 { … } }」这种真规则：注释里提到的阈值不参与。
   * 原来的写法先 Set 去重、再取每档首次出现的下标比较 —— uniq 本来就按首次出现构造，
   * 那个下标序列结构上必然单调递增，等于恒真（620 与 560 两条对调照样全绿）。
   * 这里直接比原始序列：源码顺序必须从宽到窄，对调立刻红。 */
  const re = /@container\s*\(max-width:\s*(\d+)px\)\s*\{\s*([^{}]+?)\s*\{/g;
  const found = [];
  const targets = [];
  let m;
  while ((m = re.exec(src))) {
    found.push(Number(m[1]));
    targets.push(m[2].trim());
  }
  const uniq = Array.from(new Set(found));
  assert.ok(uniq.length >= 2,
    '@container 宽度档少于 2 个（拖窄侧栏没有阶梯降级）。现有: ' + JSON.stringify(found));
  assert.deepEqual(found.slice().sort((a, b) => b - a), found,
    '宽度档必须按从宽到窄的源码顺序排列（宽档在前，窄档在后）。现有: ' + JSON.stringify(found));
  /* 每一档得撤掉不同的东西：两档撤同一格 = 其中一档是死规则，阶梯降级名不副实 */
  assert.strictEqual(Array.from(new Set(targets)).length, targets.length,
    '有两个 @container 档撤的是同一个选择器（其中一档是死规则）。现有: ' + JSON.stringify(targets));
});

/* 297 两格必须都被 @container 覆盖：趋势 60px、均匀度 51px（2 位口径；4 位小数后最宽
 *      「工具均匀 0.8158」约 83px —— 见 272c 与 client.js 里 680 档的「精度注」），
 *      是最先要撤的两格。 */
testExtra('297 @container 里隐藏趋势格与均匀度格，且趋势先撤', () => {
  const grab = (sel) => {
    const re = new RegExp('@container\\s*\\(max-width:\\s*(\\d+)px\\)\\s*\\{\\s*' + sel
      + '\\s*\\{\\s*display\\s*:\\s*none\\s*;?\\s*\\}\\s*\\}');
    const m = re.exec(src);
    return m ? Number(m[1]) : null;
  };
  const tTrend = grab('\\.gt-session-trend');
  const tEven = grab('\\.gt-session-evenness');
  assert.ok(tTrend !== null, '@container 里没有隐藏 .gt-session-trend —— 窄侧栏仍会被它撑破（60px）');
  assert.ok(tEven !== null, '@container 里没有隐藏 .gt-session-evenness（51px）');
  assert.ok(tTrend > tEven,
    '趋势必须先于均匀度隐藏（趋势更宽：60px vs 51px）。趋势档 ' + tTrend + 'px / 均匀度档 ' + tEven + 'px');
});

/* 298 阈值不许凭感觉往下调：低于实测「整行装得下的最小行宽」就还会溢出。
 * 实测（真实面板 + 本文件行 CSS + 13px 基准字号，最坏文案）：
 *   含趋势 466 固定格 + 56 间隙 + 20 内边距 = 542px
 *   撤趋势 406 + 48 + 20 = 474px
 *   撤均匀度 355 + 40 + 20 = 415px
 * 均匀度改 4 位小数后含它的两行各 +约31px（573 / 505，见 client.js 的「精度注」）：
 * 620 与 560 两档仍高于需要宽，所以下面 NEED 不动 —— 动的只是标题余量。
 * 隐藏点必须 >= 该档需要宽，否则「已降级」的那一段仍然溢出（就是这次的 bug）。 */
testExtra('298 容器查询阈值不低于实测「整行装得下的最小行宽」', () => {
  const NEED = { trend: 542, evenness: 474, meta: 415 };
  const grab = (sel) => {
    const re = new RegExp('@container\\s*\\(max-width:\\s*(\\d+)px\\)\\s*\\{\\s*' + sel);
    const m = re.exec(src);
    return m ? Number(m[1]) : null;
  };
  const tTrend = grab('\\.gt-session-trend');
  const tEven = grab('\\.gt-session-evenness');
  const tMeta = grab('\\.gt-session-meta');
  assert.ok(tTrend >= NEED.trend,
    '趋势格隐藏点 ' + tTrend + 'px 低于实测需要 ' + NEED.trend + 'px：' + tTrend + '~' + NEED.trend
    + 'px 这段仍会溢出右侧');
  assert.ok(tEven >= NEED.evenness,
    '均匀度隐藏点 ' + tEven + 'px 低于实测需要 ' + NEED.evenness + 'px');
  assert.ok(tMeta >= NEED.meta,
    'meta/时间隐藏点 ' + tMeta + 'px 低于实测需要 ' + NEED.meta + 'px');
});

/* 299 原来的 @media 不许删：窗口真的很窄时仍然有用，也是回归保护。 */
testExtra('299 原有 @media 降级规则保留（窗口确实很窄时仍用）', () => {
  const medias = [
    '@media (max-width: 480px) { .gt-session-trend { display:none; } }',
    '@media (max-width: 320px) { .gt-session-meta, .gt-session-evenness, .gt-session-time { display:none; } }',
  ];
  medias.forEach((m) => assert.ok(src.includes(m),
    '原有媒体查询被删/被改写（窗口真窄时仍要靠它，且 294 的哨兵也依赖原文）：' + m));
});

/* 300 v1.27.0 的修法不许回退：标题必须能收缩到 0（flex:1 1 auto + min-width:0）。 */
testExtra('300 .gt-session-title 仍能收缩（flex:1 1 auto + min-width:0）', () => {
  const bodies = cssRuleBodies('.gt-session-title');
  assert.ok(bodies.length >= 1, '找不到 .gt-session-title 规则块，断言不能空转');
  assert.ok(bodies.some((b) => /(?:^|;|\s)min-width\s*:\s*0(?:px)?\s*(?:;|$)/.test(b)),
    '.gt-session-title 丢了 min-width:0 —— 标题会把整行撑宽（v1.27.0 修过的那半）。现有规则: '
    + bodies.join(' | '));
  assert.ok(bodies.some((b) => /flex\s*:\s*1\s+1\s+auto/.test(b)),
    '.gt-session-title 不再是 flex:1 1 auto —— 宽度不再由标题让出。现有规则: ' + bodies.join(' | '));
});

/* ===== 工具栏横向溢出（v1.40.0）=====
 * 背景：v1.38.0 用容器查询把会话行修好了（四档 0 溢出），但如实留了一条已知限制：
 *   300px 最窄档 .gt-sessions 仍有横向滚动，来源是行外工具栏 .gt-sessions-bar，不是会话行。
 * 实测（headless Chromium / 1680 视口 / 本文件 CSS）：
 *   最坏计数文案「显示 4 / 共 972 个 · 其中 1 个未统计」= 171px；
 *   工具栏内容宽 = 标题 46 + 「排序」21 + 下拉 140 + 刷新 40 + 计数 171 + 4×8 间隙 = 450px
 *   侧栏 300 → 内容宽 279：改前 .gt-sessions 横向 +116px（v1.38.0 的验证文案较短，记的是 +19px）
 *   侧栏 400 → 内容宽 379：改前 +16px
 *   两条都收不下去：计数格 white-space:nowrap 不可压；<select> 的默认最小宽度是浏览器行为
 *   （实测稳定 140px，给 min-width:0 也压不动）。
 * 修法：让工具栏换行（计数格整格落到第二行，文字一个都不截）+ 计数格自己可省略做兜底。
 * 实测修后：300 / 400 / 756 / 1000 四档 —— 工具栏、.gt-sessions、.gt-sessions-list 横向全 0，
 *   行内元素越界 0；容器查询在 400/300 仍照常撤掉趋势/均匀度/meta/时间四格；
 *   756 档各格 x/width 与改前逐像素相同（工具条仍是单行，换行未触发）。
 * 为什么只做静态契约：布局事实在 vm 沙箱里量不出来，写「渲染一定不溢出」是假断言（同 238 / 294 / 295）。
 */

/* 301 换行是这次修法的机制本身：删掉它，300px 档立刻回到横向滚动。 */
testExtra('301 工具栏允许换行（flex-wrap:wrap），窄档不被计数格撑破', () => {
  const bodies = cssRuleBodies('.gt-sessions-bar');
  assert.ok(bodies.length >= 1, '找不到 .gt-sessions-bar 规则块，断言不能空转');
  assert.ok(bodies.some((b) => /(?:^|;|\s)flex-wrap\s*:\s*wrap\s*(?:;|$)/.test(b)),
    '.gt-sessions-bar 没有 flex-wrap:wrap —— 计数格 nowrap（171px）与下拉框（140px）都压不下去，'
    + '整条会溢出 .gt-sessions（300px 档改前实测横向 +116px / v1.38.0 记的 +19px）。现有规则: '
    + bodies.join(' | '));
});

/* 302 兜底：换行之后计数格独占一行，正常情况下 171px 放得下；万一文案更长 / 字号更大，
 * 单格比整条还宽时必须自己收成省略号，而不是把工具栏撑出横向滚动。
 * 「可省略」三件套缺一不可：min-width:0 才允许压到内容宽以下，overflow:hidden 才真的裁，
 * text-overflow 才显示成省略号。它只在 <=470px（= 会换行的档位）生效，
 * 基础规则里不许写 overflow:hidden —— 那会在默认宽 756 裁掉末字右边 1px 反锯齿（要求外观一像素不变）。 */
testExtra('302 计数格的可省略兜底只在窄档生效（三件套缺一不可）', () => {
  const base = cssRuleBodies('.gt-sessions-count');
  assert.ok(base.length >= 1, '找不到 .gt-sessions-count 规则块，断言不能空转');
  // cssRuleBodies 只按选择器找、不管它是不是在 @container 里，所以同名块会被一起收进来；
  // 源码里第一条就是无条件的基础规则，向上面的断言只咬它。
  const baseRule = base[0];
  assert.ok(/white-space\s*:\s*nowrap/.test(baseRule),
    '计数格必须仍然 nowrap（它本来就是一行文字；允许换行会把工具栏撑成三行）');
  assert.ok(!/(?:^|;|\s)overflow\s*:\s*hidden\s*(?:;|$)/.test(baseRule),
    '基础规则里出现了 overflow:hidden —— 默认宽 756 会裁掉末字的反锯齿像素（改前后整块截图逐像素相同的判据）。'
    + '兜底要写在 @container 里。现有: ' + baseRule);
  const m = /@container\s*\(max-width:\s*(\d+)px\)\s*\{\s*\.gt-sessions-count\s*\{([^}]*)\}\s*\}/.exec(src);
  assert.ok(m, '缺 @container 里给 .gt-sessions-count 的窄档兜底规则块');
  const body = m[2];
  assert.ok(/(?:^|;|\s)min-width\s*:\s*0(?:px)?\s*(?:;|$)/.test(body),
    '兜底块缺 min-width:0 —— flex 项默认 min-width:auto，压不到内容宽度以下。现有: ' + body);
  assert.ok(/(?:^|;|\s)overflow\s*:\s*hidden\s*(?:;|$)/.test(body),
    '兜底块缺 overflow:hidden —— 没有它 text-overflow 不生效，文字照旧溢出。现有: ' + body);
  assert.ok(/(?:^|;|\s)text-overflow\s*:\s*ellipsis\s*(?:;|$)/.test(body),
    '兜底块缺 text-overflow:ellipsis。现有: ' + body);
  assert.ok(Number(m[1]) <= 470,
    '兜底阈值 ' + m[1] + 'px 高于换行门槛 470px：真正会换行（<=470px）的档位反而没有兜底');
});

/* 303 回归保护：两个查询容器各管各的 —— 会话行仍靠 .gt-sessions-list 的容器宽度降级，
 * 工具栏的窄档兜底靠 .gt-sessions-bar 自己。混在一起会静默失效：
 * 行那三档阈值（620/560/500）是按行宽标定的，量到工具栏宽就整体打偏；
 * 工具栏 302 那条 @container 若没有 bar 这个容器，就永远不触发。 */
testExtra('303 回归保护：行容器与工具栏容器各就各位，.gt-sessions-list 未被波及', () => {
  const list = cssRuleBodies('.gt-sessions-list');
  assert.ok(list.length >= 1, '找不到 .gt-sessions-list 规则块');
  assert.ok(list.some((b) => /(?:^|;|\s)container-type\s*:\s*inline-size\s*(?:;|$)/.test(b)),
    '.gt-sessions-list 丢了 container-type:inline-size（v1.38.0 的修法被这次改动波及）。现有: '
    + list.join(' | '));
  assert.ok(list.some((b) => /(?:^|;|\s)overflow\s*:\s*auto\s*(?:;|$)/.test(b)),
    '.gt-sessions-list 丢了 overflow:auto —— 它同时是滚动容器，删了会让长列表顶破面板。现有: '
    + list.join(' | '));
  const bar = cssRuleBodies('.gt-sessions-bar');
  assert.ok(bar.some((b) => /(?:^|;|\s)container-type\s*:\s*inline-size\s*(?:;|$)/.test(b)),
    '.gt-sessions-bar 缺 container-type:inline-size —— 302 的窄档兜底 @container 就永远找不到容器，静默失效');
});

/* 304 回归保护：三条 @container 降级规则逐字仍在（比 296/297 更严：连阈值和元素都不许动）。 */
testExtra('304 回归保护：@container 三条降级规则逐字仍在', () => {
  const rules = [
    '@container (max-width: 620px) { .gt-session-trend { display:none; } }',
    '@container (max-width: 560px) { .gt-session-evenness { display:none; } }',
    '@container (max-width: 500px) { .gt-session-meta, .gt-session-time { display:none; } }',
  ];
  rules.forEach((r) => assert.ok(src.includes(r), 'v1.38.0 的容器查询被删/被改写：' + r));
});

/* ===== 会话体积（bytes，v1.41.0）=========================================
 * 背景：bytes 是 /sessions 的字段、也是 9 个排序键之一，却从来没有渲染过。
 * 按体积排序时最该被看见的超大会话，records / compactions / toolCalls 全是 null
 * （超出解压预算，Host 诚实地说「没算出来」），bytes 是那些行**唯一能显示的东西**。
 * 这里守四件事：格式化（量级 / 进位）、null 与坏形状不伪造 0B、渲染接线、
 * 以及这一格不许把会话行撑破（新增固定格 = 布局风险，同 294/297/298 的判据思路）。
 */

/* 305 三个真实量级：32.2MB / 566KB / 900B。 */
testExtra('305 体积格格式化：32.2MB / 566KB / 900B', () => {
  assert.strictEqual(X.formatBytesText(32.2 * 1024 * 1024), '32.2MB');
  assert.strictEqual(X.formatBytesText(566 * 1024), '566KB');
  assert.strictEqual(X.formatBytesText(900), '900B');
  // 1 位小数且不补零：566.0KB 那种写法等于凭空多报一位精度
  assert.strictEqual(/\.0[A-Z]/.test(X.formatBytesText(566 * 1024)), false,
    '整数 KB 被写成 566.0KB：' + X.formatBytesText(566 * 1024));
  assert.strictEqual(/\.0[A-Z]/.test(X.formatBytesText(900)), false, '整数 B 被写成 900.0B');
});

/* 306 进位只进不退：四舍五入后到 1024 就再进一级，绝不出现「1024KB」这种读数。 */
testExtra('306 体积格进位：1024→1KB、1536→1.5KB、1048575→1MB（无 1024KB）', () => {
  assert.strictEqual(X.formatBytesText(1024), '1KB');
  assert.strictEqual(X.formatBytesText(1536), '1.5KB');
  assert.strictEqual(X.formatBytesText(1023), '1023B');
  assert.strictEqual(X.formatBytesText(1048575), '1MB', '1023.999KB 必须进位成 1MB');
  assert.strictEqual(X.formatBytesText(1023.96 * 1024), '1MB', '四舍五入后才满 1024 的也要进位');
  assert.strictEqual(X.formatBytesText(1.5 * 1024 * 1024 * 1024), '1.5GB');
  [1048575, 1023.96 * 1024, 1023.999 * 1024 * 1024].forEach((v) => {
    assert.strictEqual(/^1024/.test(X.formatBytesText(v)), false,
      '出现了 1024 前缀的读数（该进位了）: ' + X.formatBytesText(v));
  });
  // 0 字节是「文件真的是空的」，如实写 0B —— 它和 null（没拿到）不是一回事
  assert.strictEqual(X.formatBytesText(0), '0B');
});

/* 307 null / 缺失键 / 坏形状一律空串且不抛：调用方据此整格不渲染。
 *     绝不许画成 0B —— 0B 是「空会话」，null 是「没拿到」，混成一个数就是编数据。 */
testExtra('307 体积格 null / 坏形状：空串、不抛、绝不画 0B', () => {
  assert.strictEqual(X.formatBytesText(null), '', 'null 必须空串');
  assert.strictEqual(X.formatBytesText(undefined), '', 'undefined 必须空串');
  const oldHostRow = { id: 'sess-old-host' };
  assert.strictEqual(X.formatBytesText(oldHostRow.bytes), '', '老 Host 缺 bytes 键必须空串');
  const bad = ['32', 'x', '', NaN, Infinity, -Infinity, -1, -0.5, true, false, {}, [], function () {}, Symbol('b')];
  bad.forEach((v) => {
    assert.doesNotThrow(() => X.formatBytesText(v), '坏形状抛错了: ' + String(v));
    assert.strictEqual(X.formatBytesText(v), '', '坏形状必须空串: ' + String(v));
  });
  assert.notStrictEqual(X.formatBytesText(null), '0B', 'null 被画成了 0B');
});

/* 308 渲染：三条有值的行各长出一格，bytes=null 那一行整段不存在。 */
testExtra('308 渲染：有值的行显示体积，bytes=null 整段不渲染', () => {
  const cap = smokeResult && smokeResult.sessionsBytesCapture;
  assert.ok(cap, '缺少体积渲染捕获');
  const cells = cap.nodes.filter((n) => n.props && n.props['data-gt'] === 'session-bytes');
  assert.strictEqual(cells.length, 3, '只有三行有值，null 行必须整段不渲染，实际 ' + cells.length);
  const texts = cells.map((n) => String(n.props.children));
  ['32.2MB', '566KB', '900B'].forEach((want) => {
    assert.ok(texts.indexOf(want) >= 0, want + ' 没上屏: ' + texts.join(' | '));
  });
  texts.forEach((t) => {
    assert.strictEqual(t.indexOf('—'), -1, '空白不许用 — 占位: ' + t);
    assert.notStrictEqual(t, '0B', 'null 行不该出现 0B');
  });
  cells.forEach((n) => {
    assert.ok(typeof n.props.title === 'string' && n.props.title.trim().length > 0,
      '每一格都要带说明（单独一个 32.2MB，用户不知道是什么）');
  });
  const rows = cap.nodes.filter((n) => n.props && typeof n.props.className === 'string'
    && n.props.className.indexOf('gt-session') >= 0 && n.props['data-session']);
  assert.strictEqual(rows.length, 4, '四个会话应都在（加一格不许挤掉行），实际 ' + rows.length);
});

/* 309 新格子必须纳入 @container 降级，且阈值不低于实测「整行装得下」的最小行宽。
 *     实测（headless Chromium / 1680 视口 / 本文件行 CSS / 13px 基准字号）：
 *     · 该格 900B=25 / 566KB=32 / 32.2MB=38px，最宽合法形态「999.9MB」≈46px
 *     · 756 档：标题 253→207（正好 −46 = 38+8），evenness/trend/pressure/time/bar/score 的 x 不动
 *     · 最坏文案固定格之和 512 + 8 个间隙 64 + 内边距 20 = 596px（+「当前」徽章 38 = 634）
 *     隐藏点 >= 596 才叫「已降级」；再要求它比趋势那一档更宽（它更靠左，先挤标题）。 */
testExtra('309 体积格纳入 @container 降级，阈值不低于实测 596px 且先于趋势撤', () => {
  const grab = (sel) => {
    const re = new RegExp('@container\\s*\\(max-width:\\s*(\\d+)px\\)\\s*\\{\\s*' + sel
      + '\\s*\\{\\s*display\\s*:\\s*none\\s*;?\\s*\\}\\s*\\}');
    const m = re.exec(src);
    return m ? Number(m[1]) : null;
  };
  const tBytes = grab('\\.gt-session-bytes');
  assert.ok(tBytes !== null,
    '@container 里没有隐藏 .gt-session-bytes —— 窄侧栏里这一格会挤掉标题并撑破行');
  assert.ok(tBytes >= 596,
    '体积格隐藏点 ' + tBytes + 'px 低于实测「整行装得下」的 596px：'
    + tBytes + '~596px 这段仍会溢出右侧');
  const tTrend = grab('\\.gt-session-trend');
  assert.ok(tTrend !== null, '@container 里没有隐藏 .gt-session-trend');
  assert.ok(tBytes > tTrend,
    '体积格必须先于趋势撤掉（它排在 meta 之后、更靠左）。体积 ' + tBytes + 'px / 趋势 ' + tTrend + 'px');
});

/* 310 回归保护：v1.38.0 的三条 @container 与 .gt-sessions-list 的 container-type 逐字仍在。
 *     加新格子最危险的不是新代码，是把旧的降级规则顺手改掉（改了就整段窄档失效）。 */
testExtra('310 回归保护：v1.38.0 三条 @container 与 container-type 仍在', () => {
  const rules = [
    '@container (max-width: 620px) { .gt-session-trend { display:none; } }',
    '@container (max-width: 560px) { .gt-session-evenness { display:none; } }',
    '@container (max-width: 500px) { .gt-session-meta, .gt-session-time { display:none; } }',
  ];
  rules.forEach((r) => assert.ok(src.includes(r), 'v1.38.0 的容器查询被删/被改写：' + r));
  const list = cssRuleBodies('.gt-sessions-list');
  assert.ok(list.some((b) => /(?:^|;|\s)container-type\s*:\s*inline-size\s*(?:;|$)/.test(b)),
    '.gt-sessions-list 丢了 container-type:inline-size —— 新格子的降级规则永远不触发');
  const bar = cssRuleBodies('.gt-sessions-bar');
  assert.ok(bar.some((b) => /(?:^|;|\s)container-type\s*:\s*inline-size\s*(?:;|$)/.test(b)),
    '.gt-sessions-bar 的 container-type 被波及（302 的窄档兜底会静默失效）');
});

/* 311 文案中英齐备、只描述大小不判好坏；该格自己的几何契约（nowrap + 不参与伸缩）。 */
testExtra('311 体积文案中英齐备、不判好坏，该格 nowrap 且不参与伸缩', () => {
  ['zh', 'en'].forEach((lang) => {
    const table = X.STRINGS[lang];
    const key = 'sessionsBytesNote';
    assert.ok(Object.prototype.hasOwnProperty.call(table, key), lang + ' 缺少 ' + key);
    assert.strictEqual(typeof table[key], 'string', lang + ' 的 ' + key + ' 不是字符串');
    assert.ok(table[key].trim().length > 0, lang + ' 的 ' + key + ' 是空串');
  });
  const zhText = [X.STRINGS.zh.sessionsBytesNote, X.formatBytesText(32.2 * 1024 * 1024)].join(' ');
  assert.strictEqual(/[好差优劣]/.test(zhText), false, 'zh 体积文案出现了价值判断: ' + zhText);
  const enText = [X.STRINGS.en.sessionsBytesNote, X.formatBytesText(32.2 * 1024 * 1024)].join(' ');
  assert.strictEqual(/\b(good|bad|better|worse|best|worst|poor|great|excellent)\b/i.test(enText), false,
    'en 体积文案出现了价值判断: ' + enText);
  const bodies = cssRuleBodies('.gt-session-bytes');
  assert.ok(bodies.length >= 1, '找不到 .gt-session-bytes 规则块，断言不能空转');
  assert.ok(bodies.some((b) => /white-space\s*:\s*nowrap/.test(b)),
    '体积格必须 nowrap：换行会把整行撑高、与相邻行错位。现有规则: ' + bodies.join(' | '));
  assert.ok(bodies.some((b) => /flex\s*:\s*0\s+0\s+auto/.test(b)),
    '体积格必须 flex:0 0 auto（宽度由标题让出，不参与伸缩）。现有规则: ' + bodies.join(' | '));
});

/* ===== v1.43.0：会话列表 Enter = 只读预览树（当前会话给解释，不再静默无反应） ===== */

/* 计划对象是在 vm 里造的，和本文件不是同一个 realm：assert.deepStrictEqual 会因原型不同而报
 * 「same structure but not reference-equal」。所以按字段断言（kind / id 都是字符串或 null，跨 realm 安全）。
 *
 * ⚠️ 统计口径提醒（2026-12-13 审计）：按 testExtra/test 块做 grep、数块内 assert* 调用，会把下面
 * 312 / 313 / 316 / 317 这四条误判成「零断言」。**它们不是零断言**：断言委托给了本助手 planEq()，
 * 每个 planEq 调用都是一次 assert.ok + 两次 assert.strictEqual（kind / id 各一次，跨 realm 只能这样比）。
 * 所以 grep 会低估断言数，改测试时不要因为「看起来没断言」就把它们当摆设删掉。 */
function planEq(actual, kind, id) {
  assert.ok(actual && typeof actual === 'object', '计划不是对象: ' + String(actual));
  assert.strictEqual(actual.kind, kind, 'kind 应为 ' + kind + '，实际 ' + String(actual.kind));
  const gotId = actual.id === undefined ? null : actual.id;
  assert.strictEqual(gotId, id, 'id 应为 ' + String(id) + '，实际 ' + String(gotId));
}

/* 312 Enter 对**非当前会话** → 预览。之前的实现 Enter = openSessionRow = 只 setSessSel，
 *     键盘用户能选中、能看统计，但永远进不了预览树（那棵树只有鼠标点「看树」能进）。 */
testExtra('312 非当前会话按 Enter 的计划是 preview（Enter 不再只是「再选一次」）', () => {
  planEq(X.sessionsEnterPlan({ id: 'sess-other' }, 'sess-current'), 'preview', 'sess-other');
  // Host 没给当前 sessionId（空串）= 「不存在当前会话」，任何有 id 的行都该能预览
  planEq(X.sessionsEnterPlan({ id: 'sess-other' }, ''), 'preview', 'sess-other');
  // 键盘层同一判据（不是两条互不相干的路径）
  const rows = [{ id: 'sess-current' }, { id: 'sess-other' }];
  planEq(X.sessionsKeyPlan(rows, 'sess-other', 'Enter', 'sess-current'), 'preview', 'sess-other');
});

/* 313 当前会话按 Enter → current：不预览自己。这是 startPreview 的既有设计（内部就 return），
 *     本次**不修改**该设计，只负责把「为什么没反应」说出来。 */
testExtra('313 当前会话按 Enter 的计划是 current（不预览自己，保留既有设计）', () => {
  planEq(X.sessionsEnterPlan({ id: 'sess-current' }, 'sess-current'), 'current', 'sess-current');
  const rows = [{ id: 'a' }, { id: 'sess-current' }];
  planEq(X.sessionsKeyPlan(rows, 'sess-current', 'Enter', 'sess-current'), 'current', 'sess-current');
  // 空 id 的行不是「当前会话」（'' === 当前 id 会让每行都变成 current）
  planEq(X.sessionsEnterPlan({ id: '' }, ''), 'none', null);
});

/* 314 「有可见反馈」不能靠嘴说：解释条必须是真节点、有 role=status、文本非空；
 *     文案为空时要返回 null（不画空条占位、不空转断言）。 */
testExtra('314 当前会话按 Enter 的反馈是真节点：status 条 + 非空文案', () => {
  const fakeH = (type, props, child) => ({ type, props: Object.assign({}, props, { children: child }) });
  const text = X.STRINGS.zh.sessionsSelfHint;
  const el = X.sessionsSelfHint(fakeH, text);
  assert.ok(el && el.type === 'div', '应渲染一个 div 解释条，实际 ' + JSON.stringify(el));
  assert.strictEqual(el.props['data-gt'], 'sessions-self-hint', '缺少稳定的 DOM 锚点（验收/自测都要能取到）');
  assert.strictEqual(el.props.role, 'status', '解释条应是 role=status（读屏会念）');
  assert.ok(el.props.className.indexOf('gt-sessions-selfhint') >= 0, '缺少样式类，实际 ' + el.props.className);
  assert.strictEqual(el.props.children, text);
  assert.ok(/\S/.test(el.props.children), '反馈文案不能是空白');
  // 没有文案 / 没有 h 就不画（宁可不说，也不留一条空条）
  assert.strictEqual(X.sessionsSelfHint(fakeH, '   '), null);
  assert.strictEqual(X.sessionsSelfHint(null, text), null);
});

/* 315 文案中英齐备 —— 面板跟随 lang 切换，缺一种语言就等于对一半用户静默。 */
testExtra('315 反馈文案中英齐备、都说清「当前会话已经在看实时树」', () => {
  ['zh', 'en'].forEach((lang) => {
    const table = X.STRINGS[lang];
    assert.ok(Object.prototype.hasOwnProperty.call(table, 'sessionsSelfHint'), lang + ' 缺少 sessionsSelfHint');
    assert.strictEqual(typeof table.sessionsSelfHint, 'string', lang + ' 的 sessionsSelfHint 不是字符串');
    assert.ok(table.sessionsSelfHint.trim().length >= 10,
      lang + ' 文案太短 / 是空串: ' + JSON.stringify(table.sessionsSelfHint));
  });
  assert.ok(/当前会话/.test(X.STRINGS.zh.sessionsSelfHint),
    'zh 文案没说清是「当前会话」: ' + X.STRINGS.zh.sessionsSelfHint);
  assert.ok(/current session/i.test(X.STRINGS.en.sessionsSelfHint),
    'en 文案没说清是 current session: ' + X.STRINGS.en.sessionsSelfHint);
  // t() 真能取到（键名写错时 t() 会回落成键名本身，上面两条正则就抓不到）
  assert.strictEqual(X.t('zh', 'sessionsSelfHint'), X.STRINGS.zh.sessionsSelfHint);
  assert.strictEqual(X.t('en', 'sessionsSelfHint'), X.STRINGS.en.sessionsSelfHint);
});

/* 316 回归保护：v1.42.0 的 ArrowDown/ArrowUp/j/k 语义逐字不变（含首行/末行/未选中边界）。 */
testExtra('316 回归：ArrowDown/ArrowUp/j/k 的换行语义与 v1.42.0 一致', () => {
  const rows = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  planEq(X.sessionsKeyPlan(rows, 'a', 'ArrowDown', 'zz'), 'move', 'b');
  planEq(X.sessionsKeyPlan(rows, 'b', 'ArrowUp', 'zz'), 'move', 'a');
  planEq(X.sessionsKeyPlan(rows, 'c', 'ArrowDown', 'zz'), 'move', 'c'); // 末行停在末行
  planEq(X.sessionsKeyPlan(rows, 'a', 'ArrowUp', 'zz'), 'move', 'a'); // 首行停在首行
  // 没选中时上下都落到第一行（v1.42.0 就是 cur < 0 ? 0 : ...）
  planEq(X.sessionsKeyPlan(rows, null, 'ArrowDown', 'zz'), 'move', 'a');
  planEq(X.sessionsKeyPlan(rows, null, 'ArrowUp', 'zz'), 'move', 'a');
  // j/k 与方向键同义（含大写）
  planEq(X.sessionsKeyPlan(rows, 'a', 'j', 'zz'), 'move', 'b');
  planEq(X.sessionsKeyPlan(rows, 'b', 'K', 'zz'), 'move', 'a');
  // 「当前会话」那条限制只作用于 Enter：它自己的行仍可被上下键选中/穿过去
  planEq(X.sessionsKeyPlan(rows, 'c', 'ArrowUp', 'c'), 'move', 'b');
  planEq(X.sessionsKeyPlan(rows, 'c', 'ArrowDown', 'c'), 'move', 'c');
});

/* 317 没选中行时按 Enter：不做事、不抛（也不能「顺手预览第一个」）。 */
testExtra('317 Enter 在没有选中行时不做事、不抛', () => {
  const rows = [{ id: 'a' }, { id: 'b' }];
  planEq(X.sessionsKeyPlan(rows, null, 'Enter', 'a'), 'none', null);
  planEq(X.sessionsKeyPlan(rows, 'not-in-list', 'Enter', 'a'), 'none', null);
  planEq(X.sessionsKeyPlan([], null, 'Enter', 'a'), 'none', null);
  planEq(X.sessionsKeyPlan(null, 'a', 'Enter', 'a'), 'none', null);
  planEq(X.sessionsEnterPlan(null, 'a'), 'none', null);
  planEq(X.sessionsEnterPlan({}, 'a'), 'none', null);
  planEq(X.sessionsEnterPlan({ id: 42 }, 'a'), 'none', null);
  // 未映射的键既不 move 也不 preview（处理器据此不 preventDefault、不吞键）
  planEq(X.sessionsKeyPlan(rows, 'a', 'Delete', 'a'), 'none', null);
});

/* 318 接入断言：纯函数再对，没接进处理器也等于没修。同时锁住 startPreview 的既有设计。 */
testExtra('318 接入：Enter 走 startPreview、current 分支先 return、不预览当前会话', () => {
  const start = src.indexOf('const onSessionsKeyDown = function (ev) {');
  assert.ok(start > 0, '源码里找不到 onSessionsKeyDown');
  const end = src.indexOf('\n          };', start);
  assert.ok(end > start, 'onSessionsKeyDown 的范围切不出来');
  const body = src.slice(start, end);
  assert.ok(body.indexOf('sessionsKeyPlan(') >= 0, '处理器没走 sessionsKeyPlan（判定与副作用又混在一起）');
  assert.strictEqual(body.indexOf('openSessionRow'), -1,
    'Enter 又回到 openSessionRow（= 只重选一次）—— 键盘用户会再次进不了预览树');
  const iCurrent = body.indexOf("plan.kind === 'current'");
  const iPreview = body.indexOf('startPreview(plan.id)');
  assert.ok(iCurrent >= 0, '处理器没有 current 分支（当前会话按 Enter 会静默无反应）');
  assert.ok(iPreview >= 0, '处理器没有 startPreview(plan.id)（Enter 进不了预览树）');
  assert.ok(iCurrent < iPreview, 'current 分支必须在 startPreview 之前 return，否则会预览当前会话');
  assert.ok(body.indexOf('setSessSelfHint(true)') > iCurrent, 'current 分支没有点亮解释条');
  assert.ok(body.indexOf("if (plan.kind === 'none') return;") >= 0,
    '未识别的情况必须先 return（否则空列表/未选中也会 preventDefault 吞键）');
  // 面板真的把解释条画出来（有函数没人调 = 用户看不到）
  assert.ok(src.indexOf("? sessionsSelfHint(h, tt('sessionsSelfHint'))") >= 0,
    '面板没有渲染 sessionsSelfHint —— 反馈永远看不见');
  // startPreview 的两条既有设计没被这次改动顺手改掉
  assert.ok(src.indexOf('if (sid === sessCurrentId) return;') >= 0,
    'startPreview 丢了「不预览当前会话」的保护');
  assert.ok(src.indexOf("setViewMode('tree')") >= 0, 'startPreview 丢了切到树视图');
  // 鼠标路径回归：点「看树」按钮仍接 startPreview
  assert.ok(src.indexOf('onOpen: startPreview') >= 0, '「看树」按钮的 onOpen 不再接 startPreview');
  // 反馈不许用阻塞式对话框
  assert.strictEqual(/\b(alert|confirm)\s*\(/.test(src), false, '不许用 alert/confirm 做反馈');
});
/* ===== 焦点可见性（all:unset 副作用，v1.44.0）=====
 * 实测（真实浏览器 + 真实 Tab，检测器带阳性对照）：
 *   .gt-app ×4 / .gt-apps-notice-close ×2 / .gt-lane ×1 / .gt-app-menu-item ×1
 *   全部 :focus-visible=True，但 outline=none 0px、box-shadow=none —— 键盘焦点完全不可见。
 * 根因：all:unset 把「所有属性」还原掉，浏览器默认的焦点轮廓也在里面；
 *       而这几类都没有配套的 :focus-visible。
 * 这组是静态 CSS 契约（同 295–300 / 309 的判据思路）：焦点环是样式计算的结果，
 * vm 沙箱里量不出来，所以只咬住「all:unset 的类必须有 :focus-visible，且环不为 none」。
 */
/** 从 CSS 字符串里取出所有用了 all:unset 的类名（顺序即出现顺序，可含重复，按出现去重）。 */
function allUnsetClasses() {
  const re = /\.([A-Za-z][A-Za-z0-9_-]*)\s*\{\s*all:\s*unset\b/g;
  const out = [];
  let m;
  while ((m = re.exec(src))) {
    if (out.indexOf(m[1]) < 0) out.push(m[1]);
  }
  return out;
}

/* 每个 :focus-visible 规则体都取一遍（任何一条退化成 none 都变红）。 */
function focusVisibleBodies() {
  const out = [];
  allUnsetClasses().forEach((c) => {
    cssRuleBodies('.' + c + ':focus-visible').forEach((b) => out.push({ cls: c, body: b }));
  });
  return out;
}

/* 319 用了 all:unset 的可聚焦类，必须自己补 :focus-visible（浏览器默认环已被抹掉）。 */
testExtra('319 所有 all:unset 的可聚焦类都有 :focus-visible 规则', () => {
  const classes = allUnsetClasses();
  assert.ok(classes.length >= 5,
    'all:unset 的类少于 5 个（正则没咬住，断言会空转）。实际: ' + JSON.stringify(classes));
  ['gt-app', 'gt-lane', 'gt-apps-notice-close', 'gt-app-menu-item', 'gt-btn'].forEach((c) => {
    assert.ok(classes.indexOf(c) >= 0,
      c + ' 已经不用 all:unset 了 —— 本用例的前提变了，别让它静默失效（先确认真实焦点行为再改断言）');
  });
  classes.forEach((c) => {
    const bodies = cssRuleBodies('.' + c + ':focus-visible');
    assert.ok(bodies.length >= 1,
      '.' + c + ' 用了 all:unset 却没有 :focus-visible —— 键盘用户看不到焦点（实测 outline:none 0px）');
  });
});

/* 320 环必须真的看得见：outline 非 none 且宽度 > 0，或 box-shadow 非 none。 */
testExtra('320 每个 all:unset 类的焦点环都不是 none（outline 有宽度或 box-shadow）', () => {
  const bodies = focusVisibleBodies();
  assert.ok(bodies.length >= 5, '取到的 :focus-visible 规则少于 5 条。实际 ' + bodies.length);
  bodies.forEach((b) => {
    const name = '.' + b.cls + ':focus-visible';
    assert.ok(!/(?:^|;|\s)outline\s*:\s*none\s*(?:;|$)/.test(b.body),
      name + ' 里写了 outline:none —— 焦点环被关掉: ' + b.body.trim());
    const hasOutline = /(?:^|;|\s)outline\s*:\s*\d+(?:\.\d+)?px\s+(?:solid|dashed|dotted|double)\b/.test(b.body)
      || /(?:^|;|\s)outline-width\s*:\s*[1-9]/.test(b.body);
    const hasShadow = /(?:^|;|\s)box-shadow\s*:\s*(?!none\b)\S/.test(b.body);
    assert.ok(hasOutline || hasShadow,
      name + ' 既没有带宽度 > 0 的 outline，也没有 box-shadow —— 环等于不存在: ' + b.body.trim());
  });
});

/* 321 不许用「:focus { outline:none }」一刀切 —— 那正是本 bug 的制造方式。 */
testExtra('321 没有 :focus{outline:none} 一刀切，源码里也没有 outline:none', () => {
  const focusBodies = cssRuleBodies(':focus');
  assert.ok(focusBodies.length >= 1, ':focus 规则一条都没取到（正则没咬住，断言会空转）');
  focusBodies.forEach((b) => {
    assert.ok(!/(?:^|;|\s)outline\s*:\s*(?:none|0(?:px)?)\s*(?:;|$)/.test(b),
      ':focus 规则把 outline 关掉了（会重新制造「焦点不可见」）: ' + b.trim());
  });
  assert.strictEqual(/outline\s*:\s*(?:none|0(?:px)?)\b/.test(src), false,
    '全仓库出现了 outline:none —— 任何一处都可能吃掉某个可聚焦元素的焦点环');
});

/* 322 颜色必须走 --dsw- 变量：本插件支持深浅主题，硬编码颜色总有一边看不清。 */
testExtra('322 焦点环颜色取自 --dsw- 变量（不硬编码色值）', () => {
  const bodies = focusVisibleBodies();
  assert.ok(bodies.length >= 5, '取到的 :focus-visible 规则少于 5 条。实际 ' + bodies.length);
  bodies.forEach((b) => {
    const name = '.' + b.cls + ':focus-visible';
    assert.ok(/var\(--dsw-[A-Za-z0-9-]+/.test(b.body),
      name + ' 的焦点环没走 --dsw- 变量（硬编码颜色在深浅主题下必有一边看不清）: ' + b.body.trim());
    const decl = /(?:^|;|\s)(?:outline|outline-color)\s*:\s*([^;]+)/.exec(b.body);
    if (decl) {
      assert.ok(/var\(--dsw-/.test(decl[1]),
        name + ' 的 outline 颜色不是 --dsw- 变量: ' + decl[1].trim());
    }
  });
});

/* 323 焦点环不许改尺寸/布局：只允许不占空间的属性（outline 系 + box-shadow）。 */
testExtra('323 焦点规则只用不占空间的属性（不改元素尺寸与布局）', () => {
  const ALLOW = ['outline', 'outline-width', 'outline-style', 'outline-color', 'outline-offset', 'box-shadow'];
  const bodies = focusVisibleBodies();
  assert.ok(bodies.length >= 5, '取到的 :focus-visible 规则少于 5 条。实际 ' + bodies.length);
  bodies.forEach((b) => {
    b.body.split(';').forEach((decl) => {
      const d = decl.trim();
      if (!d) return;
      const prop = d.split(':')[0].trim().toLowerCase();
      assert.ok(ALLOW.indexOf(prop) >= 0,
        '.' + b.cls + ':focus-visible 用了占空间的属性 ' + prop
        + '（聚焦时元素会变形/挤动相邻元素）: ' + d);
    });
  });
});

/* 324 回归保护：这次只加焦点规则，v1.38.0 的容器查询与容器本体必须原样还在。 */
testExtra('324 回归：焦点改动没波及 v1.38.0 的 @container 与 container-type', () => {
  [
    '@container (max-width: 620px) { .gt-session-trend { display:none; } }',
    '@container (max-width: 560px) { .gt-session-evenness { display:none; } }',
    '@container (max-width: 500px) { .gt-session-meta, .gt-session-time { display:none; } }',
  ].forEach((r) => assert.ok(src.includes(r), 'v1.38.0 的容器查询被删/被改写：' + r));
  const list = cssRuleBodies('.gt-sessions-list');
  assert.ok(list.some((b) => /(?:^|;|\s)container-type\s*:\s*inline-size\s*(?:;|$)/.test(b)),
    '.gt-sessions-list 丢了 container-type:inline-size —— 窄侧栏降级规则永远不触发');
});

/* ================= 焦点 ↔ 选中 的 ARIA 通道（v1.45.0） =================
 * 实测病灶：两个列表都是「焦点不动而选中动」，且容器没有任何 ARIA 通道指向被选中项。
 * 修法二选一（ARIA APG）：会话列表走 aria-activedescendant，树视图走 roving tabindex。
 * 下面先打纯函数（id 生成器 / 通道取值 / 停点判据），再用 smoke 渲染断言 props 真的落在 DOM 上。
 */

/* 325 domIdPart：非法字符压成合法 id 片段，且转义可逆（'_' 本身也要转） */
testExtra('325 焦点通道：domIdPart 把非法字符压成合法 id 片段', () => {
  assert.equal(X.domIdPart('a.b:c d'), 'a_2e_b_3a_c_20_d', 'id 片段的转义格式变了');
  assert.ok(/^[A-Za-z0-9_-]+$/.test(X.domIdPart('a.b:c d')), '产出必须只含 [A-Za-z0-9_-]（HTML id 允许下划线）');
  // '_' 是转义标记本身：不转的话 'a b' 与 'a_20_b' 会压成同一个 id（转义不可逆）
  assert.notEqual(X.domIdPart('a b'), X.domIdPart('a_20_b'), '转义必须可逆，否则两行会撞成同一个 id');
  assert.notEqual(X.domIdPart('a.b'), X.domIdPart('a_b'), '. 与 _ 不许压成一样');
  // 空值兜底：绝不能产出空串（空串拼上前缀后仍然是合法 id，但会与「无 id」混淆）
  assert.equal(X.domIdPart(''), 'none');
  assert.equal(X.domIdPart(null), 'none');
  assert.equal(X.domIdPart(undefined), 'none');
  assert.ok(/^[A-Za-z0-9_-]+$/.test(X.domIdPart('中文 会话/一')), '非 ASCII 也必须压成合法片段');
});

/* 326 会话行 id 稳定：同一条会话两次渲染必须给出同一 id（否则 activedescendant 会指向不存在的东西） */
testExtra('326 焦点通道：会话行 id 稳定且带统一前缀', () => {
  const id = 'session-734f1973-05cd-4b54-b60a-7f60880c935a';
  assert.equal(X.sessionOptionId(id), 'gt-sess-opt-' + id, '会话行 id 前缀变了');
  assert.equal(X.sessionOptionId(id), X.sessionOptionId(id), '同一会话两次必须相同');
  assert.notEqual(X.sessionOptionId('a'), X.sessionOptionId('b'), '不同会话不许撞 id');
});

/* 327 树行 id 稳定，且与会话行不同前缀（两套视图的 id 不许互相冒充） */
testExtra('327 焦点通道：树行 id 稳定且与会话行不同前缀', () => {
  assert.equal(X.treeItemId('row-1'), 'gt-tree-item-row-1');
  assert.equal(X.treeItemId('row-1'), X.treeItemId('row-1'));
  assert.notEqual(X.treeItemId('x'), X.sessionOptionId('x'), '两个列表必须用不同前缀');
});

/* 328 无选中 / 选中行被过滤 → 不渲染 aria-activedescendant（undefined，而不是空串） */
testExtra('328 焦点通道：无选中或选中行不在列表里时不渲染 aria-activedescendant', () => {
  const rows = [{ id: 'a' }, { id: 'b' }];
  assert.equal(X.activeDescendantId(null, rows), undefined, '无选中时必须是 undefined（不是空串）');
  assert.equal(X.activeDescendantId('', rows), undefined);
  assert.equal(X.activeDescendantId('gone', rows), undefined, '选中行被搜索过滤掉时不许指向不存在的元素');
  assert.equal(X.activeDescendantId(undefined, []), undefined);
  assert.equal(X.activeDescendantId(null, null), undefined, 'rows 坏形状也要能跑');
});

/* 329 有选中 → 通道指向被选中行的 id（正是 option 上渲出去的那个） */
testExtra('329 焦点通道：有选中时 aria-activedescendant 指向被选中行', () => {
  const rows = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  assert.equal(X.activeDescendantId('b', rows), 'gt-sess-opt-b');
  assert.equal(X.activeDescendantId('b', rows), X.sessionOptionId('b'), '通道取值必须等于行上的 id');
  assert.notEqual(X.activeDescendantId('b', rows), X.activeDescendantId('c', rows));
  // 行 id 含非法字符时，两边都必须走同一套转义（否则通道指向一个不存在的 id）
  assert.equal(X.activeDescendantId('a.b', [{ id: 'a.b' }]), X.sessionOptionId('a.b'));
});

/* 330 roving tabindex：整棵树只留一个 tab 停点；无选中时第一行兜底 */
testExtra('330 焦点通道：roving tabindex 只留一个 tab 停点（无选中时第一行兜底）', () => {
  assert.equal(X.rovingTabIndex(0, -1), 0, '无选中时第一行必须是停点，否则键盘进不了树');
  assert.equal(X.rovingTabIndex(1, -1), -1);
  assert.equal(X.rovingTabIndex(0, 2), -1, '有选中时第一行必须让位');
  assert.equal(X.rovingTabIndex(2, 2), 0);
  const withSel = [0, 1, 2, 3, 4].map((i) => X.rovingTabIndex(i, 3)).filter((v) => v === 0);
  assert.deepEqual(withSel, [0], '有选中时停点必须恰好一个');
  const noSel = [0, 1, 2].map((i) => X.rovingTabIndex(i, -1)).filter((v) => v === 0);
  assert.deepEqual(noSel, [0], '无选中时停点也必须恰好一个（第一行）');
});

/* 331 smoke：listbox 是唯一焦点入口，且无选中时不渲染 aria-activedescendant */
testExtra('331 smoke：listbox 可聚焦且无选中时不渲染 aria-activedescendant', () => {
  const cap = smokeResult && smokeResult.sessionsCapture;
  assert.ok(cap, 'smoke 未渲染会话列表');
  const list = cap.nodes.find((n) => n.props && n.props.role === 'listbox');
  assert.ok(list, '缺少 role="listbox" 容器');
  assert.equal(list.props.tabIndex, 0, 'listbox 必须能收焦点（tabIndex:0）');
  assert.equal(list.props['aria-activedescendant'], undefined,
    '无选中时不许渲染 aria-activedescendant（空串也是合法 id 引用，会指错）');
  const wrap = cap.nodes.find((n) => n.props && n.props['data-gt'] === 'sessions-view');
  assert.ok(wrap, '缺少 data-gt="sessions-view" 包裹层');
  assert.notEqual(wrap.props.tabIndex, 0,
    '包裹层不该再是 tab 停点（否则焦点有两个入口，activedescendant 只覆盖其中一个）');
});

/* 332 smoke：200 行 option 都有唯一 id，且 id 与 data-session 一一对应 */
testExtra('332 smoke：会话行 id 唯一、前缀统一且与 data-session 对应', () => {
  const cap = smokeResult && smokeResult.sessionsCapture;
  const opts = cap.nodes.filter((n) => n.props && n.props.role === 'option');
  assert.ok(opts.length >= 2, '会话行太少: ' + opts.length);
  const ids = opts.map((n) => n.props.id);
  ids.forEach((id) => assert.ok(typeof id === 'string' && id.indexOf('gt-sess-opt-') === 0,
    '行 id 缺失或前缀不对: ' + id));
  assert.equal(new Set(ids).size, ids.length, '行 id 必须唯一（重复 id 会让 activedescendant 指错行）');
  opts.forEach((n) => assert.equal(n.props.id, 'gt-sess-opt-' + n.props['data-session'],
    '行 id 必须由 data-session 推出：' + n.props.id));
});

/* 333 smoke：树行都有唯一 id，初始无选中时停点只在第一行 */
testExtra('333 smoke：树行 id 唯一、初始态 tab 停点只在第一行', () => {
  /* 用 errorCapture：它是**单次**渲染的快照。smokeResult.captured 是多次渲染拼接的数组
   * （savedNodes 恢复的那一份），同一个行 id 会在里面出现多次，拿它断言唯一性只会假红。 */
  const cap = smokeResult && smokeResult.errorCapture;
  assert.ok(cap, 'smoke 未渲染树视图');
  const items = cap.nodes.filter((n) => n.props && n.props.role === 'treeitem');
  assert.ok(items.length >= 2, '树行太少: ' + items.length);
  const ids = items.map((n) => n.props.id);
  ids.forEach((id) => assert.ok(typeof id === 'string' && id.indexOf('gt-tree-item-') === 0,
    '树行 id 缺失或前缀不对: ' + id));
  assert.equal(new Set(ids).size, ids.length, '树行 id 必须唯一（roving 靠它搬焦点）');
  const stops = items.map((n, i) => (n.props.tabIndex === 0 ? i : -1)).filter((i) => i >= 0);
  assert.deepEqual(stops, [0], '无选中时整棵树只应有一个 tab 停点（第一行兜底），实际 ' + JSON.stringify(stops));
  items.forEach((n) => assert.ok(n.props.tabIndex === 0 || n.props.tabIndex === -1,
    'treeitem 的 tabIndex 只能是 0 / -1，实际 ' + n.props.tabIndex));
});

/* 334 smoke：树容器走 roving，不混 aria-activedescendant（两套模型二选一） */
testExtra('334 smoke：树容器不渲染 aria-activedescendant（roving 模型二选一）', () => {
  const cap = smokeResult && smokeResult.errorCapture;
  const tree = cap.nodes.find((n) => n.props && n.props.role === 'tree');
  assert.ok(tree, '缺少 role="tree" 容器');
  assert.equal(tree.props['aria-activedescendant'], undefined,
    'roving tabindex 与 aria-activedescendant 不能混用：树容器不许再有通道属性');
  // roving 模型下容器本身不该抢 tab 停点（停点在 treeitem 上）
  assert.notEqual(tree.props.tabIndex, 0, 'roving 模型下容器不许是 tab 停点');
});

/* 335 回归：ArrowDown / ArrowUp 的换行语义与 v1.42.0 逐字一致 */
testExtra('335 回归：ArrowDown/ArrowUp 换行语义不变（v1.42.0）', () => {
  const rows = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  assert.deepEqual(X.sessionsKeyPlan(rows, null, 'ArrowDown', null), { kind: 'move', id: 'a' });
  assert.deepEqual(X.sessionsKeyPlan(rows, 'a', 'ArrowDown', null), { kind: 'move', id: 'b' });
  assert.deepEqual(X.sessionsKeyPlan(rows, 'c', 'ArrowDown', null), { kind: 'move', id: 'c' });
  assert.deepEqual(X.sessionsKeyPlan(rows, 'b', 'ArrowUp', null), { kind: 'move', id: 'a' });
  assert.deepEqual(X.sessionsKeyPlan(rows, null, 'ArrowUp', null), { kind: 'move', id: 'a' });
  assert.deepEqual(X.sessionsKeyPlan(rows, 'a', 'j', null), { kind: 'move', id: 'b' });
  assert.deepEqual(X.sessionsKeyPlan(rows, 'b', 'k', null), { kind: 'move', id: 'a' });
});

/* 336 回归：Enter 仍是「看树」预览（v1.43.0），当前会话只给解释 */
testExtra('336 回归：Enter 仍是预览（v1.43.0）', () => {
  const rows = [{ id: 'a' }, { id: 'b' }];
  assert.deepEqual(X.sessionsKeyPlan(rows, 'b', 'Enter', 'a'), { kind: 'preview', id: 'b' });
  assert.deepEqual(X.sessionsKeyPlan(rows, 'a', 'Enter', 'a'), { kind: 'current', id: 'a' });
  assert.deepEqual(X.sessionsKeyPlan(rows, null, 'Enter', 'a'), { kind: 'none', id: null });
});

/* 337 回归：v1.38.0 的三条 @container 与容器本体仍在（焦点改动没波及布局降级） */
testExtra('337 回归：v1.38.0 的 @container 与 container-type 仍在', () => {
  [
    '@container (max-width: 620px) { .gt-session-trend { display:none; } }',
    '@container (max-width: 560px) { .gt-session-evenness { display:none; } }',
    '@container (max-width: 500px) { .gt-session-meta, .gt-session-time { display:none; } }',
  ].forEach((r) => assert.ok(src.includes(r), 'v1.38.0 的容器查询被删/被改写：' + r));
  const list = cssRuleBodies('.gt-sessions-list');
  assert.ok(list.some((b) => /(?:^|;|\s)container-type\s*:\s*inline-size\s*(?:;|$)/.test(b)),
    '.gt-sessions-list 丢了 container-type:inline-size');
});

/* ===== 值格（v1.52.0，方案 C）=============================================
 * 缺陷回顾：v1.49–v1.51 三个新指标（eventsPerCall / tokenInputPerEvent / outputInputRatio）
 * 进了 SESSION_SORT_KEYS（能排序、下拉框有入口），但会话行上一个像素都没有它们的值 ——
 * 与 v1.41.0 的 bytes 是同一类缺陷（能排、看不见）。
 * 方案 C 的机制：**按什么排，就看什么** —— 排序键属于这三个指标时，行上出一个值格，
 * 同时把趋势格撤掉（换格，不是叠加），所以一旦排序键变回其它 9 个键，值格整格消失。
 * 下面守五件事：格式化精度与 null 口径、键→值的映射、值格自己的降级档、换格规则、
 * 以及「现有 7 个格子一格都没动」的回归。
 */

/* 338 三个新指标的格式化：null / 0 / 负数 / 非数字 / 坏形状一律空串（绝不画成 0） */
testExtra('338 值格格式化：null/0/负数/非数字一律空串，绝不画成 0', () => {
  const bad = [null, undefined, 0, -0.5, -1, NaN, Infinity, -Infinity, '3.42', '', {}, []];
  bad.forEach((v) => {
    const label = '值=' + String(v);
    assert.strictEqual(X.eventsPerCallText(v, 'zh'), '', 'eventsPerCallText 应为空串：' + label);
    assert.strictEqual(X.tokenInputPerEventText(v, 'zh'), '', 'tokenInputPerEventText 应为空串：' + label);
    assert.strictEqual(X.outputInputRatioText(v, 'zh'), '', 'outputInputRatioText 应为空串：' + label);
  });
  // 空串 = 调用方整格不渲染：不画「—」也不画 0（Host 侧这三个值算不出来时给的就是 null）
  assert.strictEqual(X.eventsPerCallText(0, 'zh'), '', '0 不是「零空隙」，是没算出来');
});

/* 339 eventsPerCall：2 位小数、不补零、中英双语 + 缺省 zh */
testExtra('339 值格 eventsPerCall：2 位小数不补零，中英一致', () => {
  assert.strictEqual(X.eventsPerCallText(3.456, 'zh'), '事件/调用 3.46');
  assert.strictEqual(X.eventsPerCallText(33.33, 'zh'), '事件/调用 33.33');
  // 不补零：3.40 / 3.00 等于凭空多报一层精度（同 toolEvennessText 的口径）
  assert.strictEqual(X.eventsPerCallText(3.4, 'zh'), '事件/调用 3.4');
  assert.strictEqual(X.eventsPerCallText(3, 'zh'), '事件/调用 3');
  assert.strictEqual(X.eventsPerCallText(3.456, 'en'), 'events/call 3.46');
  assert.strictEqual(X.eventsPerCallText(3.456), '事件/调用 3.46', 'lang 缺省应回落 zh');
});

/* 340 tokenInputPerEvent：2 位小数，且不做「万/k」压缩（后几位就是这个指标的信息） */
testExtra('340 值格 tokenInputPerEvent：2 位小数且不压缩成大单位', () => {
  assert.strictEqual(X.tokenInputPerEventText(336.14, 'zh'), '输入/事件 336.14');
  assert.strictEqual(X.tokenInputPerEventText(300, 'zh'), '输入/事件 300');
  assert.strictEqual(X.tokenInputPerEventText(12345.67, 'zh'), '输入/事件 12345.67',
    '压成「1.2 万」会把 12345.67 与 12345.9 变成同一个数');
  assert.strictEqual(X.tokenInputPerEventText(336.14, 'en'), 'in tok/event 336.14');
});

/* 341 outputInputRatio：3 位小数（实测最小 0.0056，2 位会压成 0.01） */
testExtra('341 值格 outputInputRatio：3 位小数不补零，中英一致', () => {
  assert.strictEqual(X.outputInputRatioText(0.0056, 'zh'), '输出/输入 0.006', '3 位才留得住低端那一段');
  assert.strictEqual(X.outputInputRatioText(0.123, 'zh'), '输出/输入 0.123');
  assert.strictEqual(X.outputInputRatioText(1.14, 'zh'), '输出/输入 1.14');
  assert.strictEqual(X.outputInputRatioText(0.5, 'zh'), '输出/输入 0.5');
  assert.strictEqual(X.outputInputRatioText(1.14, 'en'), 'out/in 1.14');
});

/* 342 机制：排序键 → 值格的那一格（只有三个键会出格，其余 9 个键整格不渲染） */
testExtra('342 机制：值格只在三个新指标排序键下出现，其余 9 个键不出格', () => {
  const row = {
    id: 's1', burn: 90, mtime: 1, records: 10, compactions: 1, toolCalls: 3,
    bytes: 1024, pressure: 2.5, toolEvenness: 0.5, callDensityTrend: 1.2,
    eventsPerCall: 3.42, tokenInputPerEvent: 336.14, outputInputRatio: 0.123,
  };
  assert.strictEqual(X.sessionSortKeyValueText(row, 'eventsPerCall', 'zh'), '事件/调用 3.42');
  assert.strictEqual(X.sessionSortKeyValueText(row, 'tokenInputPerEvent', 'zh'), '输入/事件 336.14');
  assert.strictEqual(X.sessionSortKeyValueText(row, 'outputInputRatio', 'zh'), '输出/输入 0.123');
  // 其余 9 个键在行上本来就有固定的格子，绝不能再出一个值格（否则同一数字出现两次）
  X.SESSION_SORT_KEYS.filter((k) => ['eventsPerCall', 'tokenInputPerEvent', 'outputInputRatio'].indexOf(k) < 0)
    .forEach((k) => assert.strictEqual(X.sessionSortKeyValueText(row, k, 'zh'), '',
      '排序键 ' + k + ' 已经有自己的格子，不应再出值格'));
  // 值缺失 / 坏形状 / 未知键 / 空行：一律空串（整格不渲染，不画占位符）
  assert.strictEqual(X.sessionSortKeyValueText({ id: 'x' }, 'eventsPerCall', 'zh'), '');
  assert.strictEqual(X.sessionSortKeyValueText({ eventsPerCall: null }, 'eventsPerCall', 'zh'), '');
  assert.strictEqual(X.sessionSortKeyValueText(row, 'bogus', 'zh'), '');
  assert.strictEqual(X.sessionSortKeyValueText(null, 'eventsPerCall', 'zh'), '');
  assert.strictEqual(typeof X.sessionSortKeyValueText, 'function', '机制函数必须导出给自测');
});

/* 343 值格自己的降级档：420px 以下整格不出现（400/300 档几何与加这一格之前一致） */
testExtra('343 值格纳入 @container 降级：420px 以下整格隐藏', () => {
  const bodies = cssRuleBodies('.gt-session-sortval');
  assert.ok(bodies.length >= 2, '值格应有基础规则 + @container 降级两条，实际 ' + bodies.length);
  assert.ok(bodies.some((b) => /flex\s*:\s*0\s+0\s+auto/.test(b)), '值格必须 flex:0 0 auto（不参与伸缩）');
  assert.ok(bodies.some((b) => /white-space\s*:\s*nowrap/.test(b)), '值格必须 nowrap（换行会撑高整行）');
  assert.ok(src.includes('@container (max-width: 420px) { .gt-session-sortval { display:none; } }'),
    '缺 420px 档：400/300 档会被一格 90.9px 的值格吃掉标题');
});

/* 344 换格而不是叠加：有值格时趋势格让位，且接线写死在渲染处 */
testExtra('344 换格机制：值格出现时趋势格让位（不叠加）', () => {
  assert.ok(src.includes('.gt-session[data-sortval] .gt-session-trend { display:none; }'),
    '缺「有值格则趋势格让位」的规则：那就变成加一格，756 档标题会被挤掉 98.9px');
  assert.ok(src.includes("'data-sortval': sortValText ? sessSort : undefined"),
    '行上没有 data-sortval 接线，上面的规则永远不会命中');
  assert.ok(src.includes("className: 'gt-session-sortval'"), '渲染处没有值格');
  assert.ok(src.includes("'data-metric': sessSort"), '值格缺少 data-metric（看不出这一格是哪个指标）');
});

/* 345 回归：现有 7 个格子一格没动 + 五档 @container 逐字仍在 */
testExtra('345 回归：现有 7 个格子与五档 @container 逐字仍在', () => {
  [
    "className: 'gt-session-meta'",
    "className: 'gt-session-bytes'",
    "className: 'gt-session-evenness'",
    "className: 'gt-session-trend'",
    "className: 'gt-session-pressure' + (pressHeavy ? ' warn' : '')",
    "className: 'gt-session-time'",
    "className: 'gt-session-score'",
  ].forEach((s) => assert.ok(src.includes(s), '现有格子被删/被改写：' + s));
  [
    '@container (max-width: 680px) { .gt-session-bytes { display:none; } }',
    '@container (max-width: 620px) { .gt-session-trend { display:none; } }',
    '@container (max-width: 560px) { .gt-session-evenness { display:none; } }',
    '@container (max-width: 500px) { .gt-session-meta, .gt-session-time { display:none; } }',
    '@container (max-width: 470px) { .gt-sessions-count { min-width:0; overflow:hidden; text-overflow:ellipsis; } }',
  ].forEach((s) => assert.ok(src.includes(s), '既有 @container 档被删/被改写：' + s));
});

/* ===== v1.53.0 用户消息占比（userMessageShare = 用户消息数 ÷ 事件总数）=====
 * 这一条与其它三个值格**方向相反**：别的指标 0 表示「没数据」，这里 0 是量出来的观测
 * （会话里一条用户消息都没有 = 全自动运行），必须显示成 0.0000 而不是空串/「—」。
 * 精度 4 位且**补零**：实测 p50 约 0.0231、p10 约 0.0141，2 位会把这整段压成 0.01/0.02
 * 两三个档位，359 个不同取值的分辨力全丢 —— 所以这里不用 shortDecimals（它会去掉尾零，
 * 把 0.2 显示成 0.2，与 Host 的 4 位口径对不上，也让 0 看起来像「没有」）。
 */

/* 346 4 位小数且补零：0.2 → 0.2000（不压成 0.2）、1 → 1.0000、中英双语 + 缺省 zh */
testExtra('346 值格 userMessageShare：4 位小数补零，中英一致', () => {
  assert.strictEqual(X.userMessageShareText(0.2, 'zh'), '用户消息占比 0.2000', '补零到 4 位');
  assert.strictEqual(X.userMessageShareText(0.3333, 'zh'), '用户消息占比 0.3333');
  assert.strictEqual(X.userMessageShareText(0.0109, 'zh'), '用户消息占比 0.0109',
    '实测最小值量级：2 位会把 0.0109 压成 0.01');
  assert.strictEqual(X.userMessageShareText(1, 'zh'), '用户消息占比 1.0000');
  assert.strictEqual(X.userMessageShareText(0.2, 'en'), 'user msg share 0.2000');
  assert.strictEqual(X.userMessageShareText(0.2), '用户消息占比 0.2000', 'lang 缺省应回落 zh');
});

/* 347 关键：0 必须显示成 0.0000（真实零值），而 null / 坏形状才是空串 */
testExtra('347 值格 userMessageShare：0 显示成 0.0000（真实零），null → 空串', () => {
  // 这一条是本指标与其它三个值格相反的地方：0 是观测，不是「没量到」
  assert.strictEqual(X.userMessageShareText(0, 'zh'), '用户消息占比 0.0000', '真实的 0 必须显示');
  assert.notStrictEqual(X.userMessageShareText(0, 'zh'), '', '0 不能当成「没有」画成空串');
  assert.strictEqual(X.userMessageShareText(0, 'en'), 'user msg share 0.0000');
  // null / 缺失 / 坏形状 / 负数 / 非有限数 → 空串（整格不渲染：那是「没测到」）
  [null, undefined, NaN, Infinity, -Infinity, '', '0.2', {}, [], -0.5, -1].forEach((v) => {
    assert.strictEqual(X.userMessageShareText(v, 'zh'), '',
      '应为空串（没量到）：值=' + String(v));
  });
});

/* 348 机制 + 入口 + 文案口径：排序键、文案、值格、悬停说明四处都要在 */
testExtra('348 userMessageShare：排序键/文案/值格/悬停说明四处齐备且不评价', () => {
  assert.ok(X.SESSION_SORT_KEYS.indexOf('userMessageShare') >= 0,
    '客户端缺 userMessageShare: ' + X.SESSION_SORT_KEYS.join(','));
  assert.strictEqual(X.isSessionSortKey('userMessageShare'), true,
    'isSessionSortKey 拒了它（onChange 会把用户的选项打回 burn）');
  assert.strictEqual(X.SESSION_SORT_LABELS.userMessageShare, 'sessionsSortUserMessageShare');
  ['zh', 'en'].forEach((lang) => {
    const label = X.STRINGS[lang][X.SESSION_SORT_LABELS.userMessageShare];
    assert.ok(typeof label === 'string' && label.trim().length > 0, lang + ' 排序文案为空');
    const noteKey = X.SESSION_SORT_VALUE_NOTES.userMessageShare;
    assert.ok(noteKey, '值格缺悬停说明的键');
    assert.ok(typeof X.STRINGS[lang][noteKey] === 'string' && X.STRINGS[lang][noteKey].trim().length > 0,
      lang + ' 悬停说明为空');
  });
  // 「按什么排就看什么」：值格真的出格，且 0 也出格
  assert.strictEqual(X.sessionSortKeyValueText({ id: 'x', userMessageShare: 0.25 }, 'userMessageShare', 'zh'),
    '用户消息占比 0.2500');
  assert.strictEqual(X.sessionSortKeyValueText({ id: 'x', userMessageShare: 0 }, 'userMessageShare', 'zh'),
    '用户消息占比 0.0000', '真实零也要出格（不能整格不渲染）');
  assert.strictEqual(X.sessionSortKeyValueText({ id: 'x', userMessageShare: null }, 'userMessageShare', 'zh'), '');
  // 文案只描述、不评价：绝不用「自主性 / 依赖度 / 人机协作度」这类词（占比低不代表坏）
  const zhText = [X.STRINGS.zh.sessionsSortUserMessageShare, X.STRINGS.zh.sessionsValueUserMessageShare,
    X.STRINGS.zh.sessionsValueUserMessageShareNote].join(' ');
  assert.strictEqual(/自主性|依赖度|人机协作度/.test(zhText), false, 'zh 文案出现了评价词: ' + zhText);
  assert.ok(X.STRINGS.zh.sessionsSortUserMessageShare.indexOf('用户消息占比') >= 0,
    'zh 排序文案应写明指标名: ' + X.STRINGS.zh.sessionsSortUserMessageShare);
  assert.ok(/user message share/i.test(X.STRINGS.en.sessionsSortUserMessageShare),
    'en 排序文案应写明指标名: ' + X.STRINGS.en.sessionsSortUserMessageShare);
});

/* ===== 349~351 调用间隔变异系数 callGapCv（v1.54.0）=============================
 * 缺陷回顾：Host 侧新增了 callGapCv（能排序、下拉框有入口），如果客户端没有值格，
 * 就是 v1.41.0 bytes / v1.52.0 三指标那两次「能排、看不见」的同一类缺陷。
 * 这里守三件事：格式化精度与零值口径、null 口径、四处（排序键/文案/值格/悬停说明）齐备且不评价。
 * ⚠️ 与另外四个值格不同：callGapCv 的 **0 是有效观测**（每个间隔都相等 = 机械式调用节奏），
 * 必须显示成 0.000；只有 null / 非数才是「没量到」。
 */

/* 349 值格格式化：3 位小数、**补零**（Host 侧已经舍到 3 位，补零不虚报精度），中英一致 */
testExtra('349 值格 callGapCv：3 位小数补零，中英一致', () => {
  assert.strictEqual(X.callGapCvText(0.408, 'zh'), '调用间隔波动 0.408');
  assert.strictEqual(X.callGapCvText(1.167, 'zh'), '调用间隔波动 1.167');
  assert.strictEqual(X.callGapCvText(0.4, 'zh'), '调用间隔波动 0.400',
    '补零到 3 位：一列数字小数点对齐（Host 侧已 Math.round(*1000)/1000）');
  assert.strictEqual(X.callGapCvText(1.167, 'en'), 'call gap variability 1.167');
  assert.strictEqual(X.callGapCvText(0.408), '调用间隔波动 0.408', 'lang 缺省应回落 zh');
});

/* 350 零值必须上屏，坏值必须空串：0.000 与「没量到」严格分开 */
testExtra('350 值格 callGapCv：0 → 0.000（真实零），null/非数/负数 → 空串', () => {
  assert.strictEqual(X.callGapCvText(0, 'zh'), '调用间隔波动 0.000',
    '间隔全相等是有效观测，必须出格（不是空串、不是「—」）');
  assert.strictEqual(X.callGapCvText(0, 'en'), 'call gap variability 0.000');
  [null, undefined, NaN, Infinity, -Infinity, '0.408', '', {}, [], -0.001].forEach((v) => {
    assert.strictEqual(X.callGapCvText(v, 'zh'), '', '坏值应为空串（整格不渲染）：' + String(v));
  });
  // 机制函数：0 出格、null 不出格
  assert.strictEqual(X.sessionSortKeyValueText({ id: 'x', callGapCv: 0 }, 'callGapCv', 'zh'),
    '调用间隔波动 0.000');
  assert.strictEqual(X.sessionSortKeyValueText({ id: 'x', callGapCv: null }, 'callGapCv', 'zh'), '');
});

/* 351 四处齐备 + 文案只描述不评价（波动大不代表坏） */
testExtra('351 callGapCv：排序键/文案/值格/悬停说明四处齐备且不评价', () => {
  assert.ok(X.SESSION_SORT_KEYS.indexOf('callGapCv') >= 0,
    '客户端缺 callGapCv: ' + X.SESSION_SORT_KEYS.join(','));
  assert.strictEqual(X.SESSION_SORT_LABELS.callGapCv, 'sessionsSortCallGapCv', '排序标签必须指到文案键');
  assert.strictEqual(X.STRINGS.zh.sessionsSortCallGapCv, '调用间隔波动',
    'zh 排序文案: ' + X.STRINGS.zh.sessionsSortCallGapCv);
  assert.ok(/call gap variability/i.test(X.STRINGS.en.sessionsSortCallGapCv),
    'en 排序文案: ' + X.STRINGS.en.sessionsSortCallGapCv);
  assert.strictEqual(X.SESSION_SORT_VALUE_NOTES.callGapCv, 'sessionsValueCallGapCvNote',
    '值格缺少悬停说明映射');
  [X.STRINGS.zh.sessionsValueCallGapCv, X.STRINGS.en.sessionsValueCallGapCv,
    X.STRINGS.zh.sessionsValueCallGapCvNote, X.STRINGS.en.sessionsValueCallGapCvNote].forEach((s) => {
    assert.ok(typeof s === 'string' && s.length > 0, '文案不得为空');
  });
  // 只描述、不评价：阵发式调用可能正是「先想很久再连着做」
  const zhText = [X.STRINGS.zh.sessionsSortCallGapCv, X.STRINGS.zh.sessionsValueCallGapCv,
    X.STRINGS.zh.sessionsValueCallGapCvNote].join(' ');
  assert.strictEqual(/规律性|节奏感|稳定性|波动过|忽快忽慢|越低越好|越高越好/.test(zhText), false,
    'zh 文案出现了评价词: ' + zhText);
  const enText = [X.STRINGS.en.sessionsSortCallGapCv, X.STRINGS.en.sessionsValueCallGapCv,
    X.STRINGS.en.sessionsValueCallGapCvNote].join(' ');
  assert.strictEqual(/stability|regularity|rhythm|too (high|low)|better/i.test(enText), false,
    'en 文案出现了评价词: ' + enText);
  // 值格真的出格
  assert.strictEqual(X.sessionSortKeyValueText({ callGapCv: 0.408 }, 'callGapCv', 'zh'),
    '调用间隔波动 0.408');
});

/* ===== 352~358 会话排序下拉：英文选项不被截断 + 方向键不失焦（v1.55.1）=========
 * 两个都是真实浏览器（headless Chromium / 1680 视口 / 受控 14 行数据）量出来的缺陷：
 *  1) 旧上限（max-width:144px）是照中文量的，v1.55.1 起已改成 max-width:100% + 按内容取自然宽。
 *     英文最长选项「Pressure ≈ Compactions」自然宽 158px，
 *     680 / 560 / 470 / 400 四档侧栏宽下**都**恒定截掉 14px —— 与侧栏宽无关 = 上限设小了。
 *  2) <select> 用 disabled 防连点是拿错工具：disabled 会把元素移出 tab 序列并强制失焦，
 *     按一次 ArrowDown 换键 → 请求发出 → 焦点消失 → 想按第二下必须重新点一次。
 * 修法：宽度按内容自适应（100% 封顶，窄档交给工具栏的 flex-wrap）；禁用语义改用 aria-disabled，
 * 请求在 onChange 里提前 return 拦掉 —— 「一次点击只发一次请求」仍然成立。只改 <select>，
 * 同一工具栏里的刷新按钮**保持原生 disabled**（356 守这条）。
 */

/** 取出 <select data-gt="sessions-sort"> 的属性对象源码（到选项列表 .map 之前）。 */
function sortSelectAttrs() {
  const at = src.indexOf("'data-gt': 'sessions-sort'");
  if (at < 0) throw new Error('找不到排序下拉的 data-gt 标记');
  const start = src.lastIndexOf("h('select'", at);
  const end = src.indexOf('}, SESSION_SORT_KEYS.map(', at);
  if (start < 0 || end < 0) throw new Error('找不到排序下拉属性对象的边界');
  return src.slice(start, end);
}

/** 取出 <select> 的 onChange 处理函数源码。 */
function sortOnChangeBody() {
  const at = src.indexOf("'data-gt': 'sessions-sort'");
  const start = src.indexOf('onChange:', at);
  const end = src.indexOf('}, SESSION_SORT_KEYS.map(', at);
  if (start < 0 || end < 0) throw new Error('找不到排序下拉 onChange');
  return src.slice(start, end);
}

/* 352 原生 disabled 必须从 select 上消失（照 295-300 / 319-324 的静态契约写法） */
testExtra('352 排序下拉不再用原生 disabled（它会强制失焦，键盘按第二下要重新点）', () => {
  const attrs = sortSelectAttrs();
  assert.strictEqual(/[^-\w'"]disabled\s*:/.test(attrs), false,
    '排序下拉还在用原生 disabled —— 它会夺焦：' + (attrs.match(/disabled\s*:[^\n]*/) || [''])[0]);
  assert.strictEqual(/disabled:\s*sessLoading/.test(attrs), false, '仍然是 disabled: sessLoading');
});

/* 353 语义禁用走 aria-disabled */
testExtra('353 排序下拉用 aria-disabled 表达「请求中」（播报状态、不夺焦）', () => {
  const attrs = sortSelectAttrs();
  assert.ok(attrs.indexOf("'aria-disabled': sessLoading === true ? 'true' : 'false'") >= 0,
    '缺 aria-disabled（或取值不是布尔字符串三元）: ' + attrs.slice(0, 320));
});

/* 354 aria-disabled 不拦事件：防连点必须由 onChange 的提前 return 兜住 */
testExtra('354 onChange 里请求中提前 return（防连点不靠夺焦，取值逻辑一字未改）', () => {
  const body = sortOnChangeBody();
  assert.ok(/if\s*\(\s*sessLoading === true\s*\)\s*\{/.test(body),
    'onChange 里没有 sessLoading 的提前判断: ' + body);
  assert.ok(/return;/.test(body), 'onChange 里没有提前 return（一次点击会发两次请求）');
  assert.ok(/ev\.target\.value = sessSort/.test(body),
    '被拦下的那次按键没有把控件拨回 sessSort —— 下拉框会显示一个没生效的键');
  // 取值逻辑是唯一真源，不许跟着这次改动变
  assert.ok(src.indexOf("setSessSort(isSessionSortKey(next) ? next : 'burn')") >= 0,
    "取值逻辑被改了：setSessSort(isSessionSortKey(next) ? next : 'burn') 不见了");
});

/* 355 宽度上限：不再是 144px，改成按内容自适应 + 100% 封顶 */
testExtra('355 排序下拉宽度上限不再是写死的 144px（英文最长选项自然宽 158px）', () => {
  const bodies = cssRuleBodies('.gt-sessions-sort');
  assert.ok(bodies.length >= 1, '找不到 .gt-sessions-sort 规则块');
  const joined = bodies.join(' | ');
  assert.strictEqual(/max-width\s*:\s*144px/.test(joined), false,
    'max-width 仍是 144px —— 英文选项会被截掉 14px: ' + joined);
  assert.ok(bodies.some((b) => /(?:^|;|\s)max-width\s*:\s*100%\s*(?:;|$)/.test(b)),
    'max-width 不是 100%（按内容自适应）: ' + joined);
  assert.ok(/(?:^|;|\s)flex\s*:\s*0 0 auto\s*(?:;|$)/.test(joined),
    'flex:0 0 auto 被改成可收缩了 —— 窄档下会被压窄再截断: ' + joined);
});

/* 356 回归：只改了下拉，刷新按钮的原生 disabled 不许被动 */
testExtra('356 回归：刷新按钮仍用原生 disabled（只改了下拉，不殃及按钮）', () => {
  const at = src.indexOf("'data-gt': 'sessions-refresh'");
  assert.ok(at > 0, '找不到刷新按钮');
  const start = src.lastIndexOf("h('button'", at);
  const end = src.indexOf("}, sessLoading ? tt('sessionsLoading')", at);
  const region = src.slice(start, end > 0 ? end : at + 600);
  assert.ok(/disabled:\s*sessLoading === true/.test(region),
    '刷新按钮丢了 disabled: sessLoading（防连点在按钮上是对的，不该改）: ' + region);
  assert.strictEqual(/aria-disabled/.test(region), false, '刷新按钮不该有 aria-disabled（它没被改）');
});

/* 357 回归：v1.38.0 的三条 @container 降级规则逐字仍在 */
testExtra('357 回归：v1.38.0 的三条 @container 逐字仍在（放宽宽度没波及降级档）', () => {
  [
    '@container (max-width: 620px) { .gt-session-trend { display:none; } }',
    '@container (max-width: 560px) { .gt-session-evenness { display:none; } }',
    '@container (max-width: 500px) { .gt-session-meta, .gt-session-time { display:none; } }',
  ].forEach((r) => assert.ok(src.includes(r), 'v1.38.0 的容器查询被删/被改写：' + r));
});

/* 358 请求中的视觉态跟着 aria-disabled 走，不再是 :disabled 的僵尸规则 */
testExtra('358 请求中视觉态迁到 [aria-disabled="true"]（:disabled 规则已无意义）', () => {
  assert.ok(src.includes('.gt-sessions-sort[aria-disabled="true"] { opacity:.55; }'),
    '缺 aria-disabled 的暗化规则 —— 请求中看不出「正在跑」');
  assert.strictEqual(src.includes('.gt-sessions-sort:disabled {'), false,
    ':disabled 规则成了僵尸（select 不会再 disabled），留着会误导');
});


/* ===== 359~365 「排不出来」的计数跟着当前排序键走（v1.56.0）=====
 * 缺陷（真浏览器受控实验，四场景）：计数 n 只数 s.burn 为 null 的行，与当前排序键无关。
 * A  toolEvenness 排序 + 6 行该键为 null → 文本一个字不提（6 行默默沉底）；
 * B  burn 排序 + 同一份数据 → 文本正确（该键 0 行缺值）；
 * C1 burn 排序 + 3 行 burn=null → 「其中 3 个未统计」正确；
 * C2 同一份数据换 toolEvenness 排序 → 文本还是「3 个未统计」，而该键一行 null 都没有（决定性证据）。
 * 实测本机 200 个会话：toolEvenness null 率 63.0%（126 个），其余 13 个键 0%，burn 0 个。
 * 修法：判据换成**当前排序键**的值；文案分两种（burn = 没算统计 / 其它 = 该指标不适用）。
 */

/* 359 判据只看当前排序键：同一行在两个键下判定相反 */
testExtra('359 排不出来的判据只看当前排序键（toolEvenness 缺 / burn 有值 判定相反）', () => {
  const s = { id: 's-1', burn: 42, toolEvenness: null };
  assert.strictEqual(X.sessSortValueMissing(s, 'toolEvenness'), true, 'toolEvenness=null 应算排不出来');
  assert.strictEqual(X.sessSortValueMissing(s, 'burn'), false, 'burn 有值时不该算缺（证明判据不是看 burn）');
  const t2 = { id: 's-2', burn: null, toolEvenness: 0.5 };
  assert.strictEqual(X.sessSortValueMissing(t2, 'burn'), true, 'burn=null 应算排不出来');
  assert.strictEqual(X.sessSortValueMissing(t2, 'toolEvenness'), false, 'toolEvenness 有值时不该算缺');
});

/* 360 0 是有效观测；缺键 / 坏形状 / 坏行如实算缺 */
testExtra('360 0 是有效观测；缺键/坏形状/坏行如实算「排不出来」', () => {
  assert.strictEqual(X.sessSortValueMissing({ id: 'a', toolEvenness: 0 }, 'toolEvenness'), false,
    '均匀度 0 是有效观测，不能算缺');
  assert.strictEqual(X.sessSortValueMissing({ id: 'a', bytes: 0 }, 'bytes'), false, '0 字节是有效观测');
  assert.strictEqual(X.sessSortValueMissing({ id: 'a' }, 'toolEvenness'), true, '缺键应算排不出来');
  assert.strictEqual(X.sessSortValueMissing({ id: 'a', toolEvenness: '0.5' }, 'toolEvenness'), true,
    '字符串不算有值');
  assert.strictEqual(X.sessSortValueMissing({ id: 'a', toolEvenness: NaN }, 'toolEvenness'), true);
  assert.strictEqual(X.sessSortValueMissing({ id: 'a', burn: Infinity }, 'burn'), true);
  assert.strictEqual(X.sessSortValueMissing(null, 'burn'), true, '坏行没有值，它确实会沉到底');
});

/* 361 决定性数字：10 行 / 6 个 toolEvenness=null → 6（改前是 0），同一数据 burn 键 → 0 */
testExtra('361 计数函数对 10 行 6 个 null 返回 6 而不是 0（同一数据 burn 键返回 0）', () => {
  const rows = [];
  for (let i = 0; i < 10; i += 1) {
    rows.push({
      id: 'nc-' + i, burn: 10 + i, toolEvenness: i < 6 ? null : 0.5,
      mtime: 1700000000000 + i, bytes: 100 + i,
    });
  }
  assert.strictEqual(X.sessSortMissingCount(rows, 'toolEvenness'), 6, 'A 场景应为 6（旧实现是 0）');
  assert.strictEqual(X.sessSortMissingCount(rows, 'burn'), 0, '同一份数据按 burn 应为 0（B 场景）');
  const cRows = [];
  for (let i = 0; i < 10; i += 1) {
    cRows.push({
      id: 'nc-c' + i, burn: i < 3 ? null : 30 + i, toolEvenness: 0.3 + i * 0.05,
      mtime: 1700000000000, bytes: 1,
    });
  }
  assert.strictEqual(X.sessSortMissingCount(cRows, 'burn'), 3, 'C1 应为 3（原有语义不能丢）');
  assert.strictEqual(X.sessSortMissingCount(cRows, 'toolEvenness'), 0, 'C2 必须为 0（该键没有 null）');
  assert.strictEqual(X.sessSortMissingCount(null, 'burn'), 0, '坏输入不抛错，按 0 算');
});

/* 362 计数就是「排序时真的会被沉底的行数」：与 sortSessions 同源，不是另起一套口径 */
testExtra('362 计数与 sortSessions 的沉底行为逐键一致（同一判据，不是另一套口径）', () => {
  const rows = [];
  for (let i = 0; i < 12; i += 1) {
    rows.push({
      id: 'k' + i,
      burn: i === 4 || i === 9 ? null : i * 5,
      toolEvenness: i % 3 === 0 ? null : 0.5,
      mtime: 1700000000000 + i,
      bytes: 10 * i,
      records: i % 4 === 0 ? null : i,
    });
  }
  ['burn', 'toolEvenness', 'mtime', 'bytes', 'records'].forEach((key) => {
    const sorted = X.sortSessions(rows, key, 'desc');
    let tail = 0;
    for (let i = sorted.length - 1; i >= 0; i -= 1) {
      if (X.sessSortValueMissing(sorted[i], key)) tail += 1;
      else break;
    }
    assert.strictEqual(X.sessSortMissingCount(rows, key), tail,
      key + ' 的计数与末尾连续缺值行数不一致（计数说了假话）');
  });
  // mtime / bytes 永不为 null：即使其它字段全空，这两个键的计数也是 0
  const bare = [{ id: 'b1', mtime: 1, bytes: 2 }, { id: 'b2', mtime: 3, bytes: 4 }];
  assert.strictEqual(X.sessSortMissingCount(bare, 'mtime'), 0, 'mtime 来自扫盘，不该算缺');
  assert.strictEqual(X.sessSortMissingCount(bare, 'bytes'), 0, 'bytes 来自扫盘，不该算缺');
});

/* 363 文案：burn 键照旧「其中 n 个未统计」，其它键说「排不出来」，n=0 整句不出现 */
testExtra('363 计数后缀：burn 保留「其中 n 个未统计」，其它键说「排不出来」，n<=0 整句不出现', () => {
  assert.strictEqual(X.sessUncountedSuffix(3, 'burn', 'zh'), ' · 其中 3 个未统计',
    'C1 的原有文案被改坏了');
  const sortSuffix = X.sessUncountedSuffix(6, 'toolEvenness', 'zh');
  assert.ok(sortSuffix.indexOf('6') >= 0, '数字没进文案：' + sortSuffix);
  assert.ok(sortSuffix.indexOf('排不出来') >= 0, '没说「排不出来」：' + sortSuffix);
  assert.strictEqual(sortSuffix.indexOf('未统计'), -1, '把「这一维排不了」说成了「没统计」：' + sortSuffix);
  assert.strictEqual(X.sessUncountedSuffix(0, 'toolEvenness', 'zh'), '', 'n=0 时整句不出现');
  assert.strictEqual(X.sessUncountedSuffix(0, 'burn', 'zh'), '');
  assert.strictEqual(X.sessUncountedSuffix(-1, 'toolEvenness', 'zh'), '');
  assert.strictEqual(X.sessUncountedSuffix(NaN, 'toolEvenness', 'zh'), '');
  assert.strictEqual(X.sessUncountedSuffix(2, 'no-such-key', 'zh'), ' · 其中 2 个未统计',
    '未知排序键按 burn 兜底（与 sortSessions / sessionsListUrl 一致）');
  assert.strictEqual(X.sessUncountedSuffix(6, 'toolEvenness', 'en'),
    ' · 6 not ranked (the metric does not apply to them)');
  assert.strictEqual(X.sessUncountedSuffix(3, 'burn', 'en'), ' · 3 not measured');
  assert.strictEqual(X.sessUncountedSuffix(4, 'toolEvenness'), ' · 4 个排不出来（这个指标对它们不适用）',
    'lang 缺省应回落 zh');
});

/* 364 新文案两条齐备，且口径是「排不出来」不是「没统计」 */
testExtra('364 新文案 zh/en 齐备、带 {n}，且说的是「排不出来」不是「没统计」', () => {
  ['zh', 'en'].forEach((lg) => {
    const s = X.STRINGS[lg].sessionsUncountedSort;
    assert.ok(typeof s === 'string' && s.length > 0, lg + ' 缺 sessionsUncountedSort');
    assert.ok(s.indexOf('{n}') >= 0, lg + ' 的文案没有 {n}: ' + s);
  });
  assert.ok(/排不出来/.test(X.STRINGS.zh.sessionsUncountedSort), 'zh 文案没说「排不出来」');
  assert.strictEqual(/未统计|没统计/.test(X.STRINGS.zh.sessionsUncountedSort), false,
    'zh 新文案仍是「未统计」口径: ' + X.STRINGS.zh.sessionsUncountedSort);
  assert.ok(/not ranked/i.test(X.STRINGS.en.sessionsUncountedSort), 'en 文案没说「not ranked」');
  assert.strictEqual(/not measured/i.test(X.STRINGS.en.sessionsUncountedSort), false,
    'en 新文案仍是「not measured」口径');
  // 原有 burn 文案一个字都不许动
  assert.strictEqual(X.STRINGS.zh.sessionsUncountedNote, '其中 {n} 个未统计');
  assert.strictEqual(X.STRINGS.en.sessionsUncountedNote, '{n} not measured');
});

/* 365 回归：仍是单个 [data-gt=sessions-count] 的 span，文案经 suffix 函数拼；
 *      「统计只覆盖最近 n 个会话」的预算说明仍按 burn 口径（不许被排序键的计数污染）。 */
testExtra('365 回归：计数仍是单个 data-gt="sessions-count" 的 span，预算说明仍按 burn 口径', () => {
  const hits = (src.match(/'data-gt': 'sessions-count'/g) || []).length;
  assert.strictEqual(hits, 1, '计数元素的 data-gt 被改 / 被拆成多个: ' + hits);
  const at = src.indexOf("'data-gt': 'sessions-count'");
  const end = src.indexOf('+ sessUncountedSuffix(', at);
  assert.ok(end > at, '计数文案没有走 sessUncountedSuffix（数字仍与排序键脱钩）');
  const region = src.slice(at, end);
  assert.strictEqual(region.indexOf('h('), -1, '不新增 DOM 层级：计数 span 里又冒出一个元素: ' + region);
  assert.ok(src.indexOf('+ sessUncountedSuffix(sessNullCount, sessSort, lang)') >= 0,
    '计数的判据不是当前排序键（传进去的不是 sessSort）');
  assert.ok(/const sessNullCount = sessSortMissingCount\(sessVisible, sessSort\);/.test(src),
    'sessNullCount 没有按当前排序键计算');
  assert.ok(/const sessBurnNullCount = sessSortMissingCount\(sessVisible, 'burn'\);/.test(src),
    'sessBurnNullCount 缺失：预算说明会跟着排序键变');
  assert.ok(src.indexOf('sessionBudgetNote(sessInfo, sessBurnNullCount, lang)') >= 0,
    '预算说明的判据不是 burn 口径（会把「这个指标不适用」误说成「Host 没算」）');
});

/* ===== 366–372 搜索时计数不混用未过滤 total（v1.57.0）=====
 * Host 协议：total = 扫到的会话目录总数，q 只裁 sessions、不裁 total（index.js:2186 / docs/APPS.md）。
 * 原缺陷：屏幕把 shown（过滤后行数）与 total 拼成「显示 1 / 共 1077 个」，读起来像「1077 个匹配」。
 * 计数文案现在只有一个入口 sessionsCountText —— 下面直接打它，不靠渲染冒烟。 */

/* 366 不搜索时一个字都不许变：这句仍是「显示 N / 共 M 个」，200 < 1077 =「只发了前 200 个」。 */
testExtra('366 不搜索时计数文案保持原样（含 total，中英两版）', () => {
  assert.strictEqual(X.sessionsCountText(200, 1077, false, 'zh'), '显示 200 / 共 1077 个',
    '不搜索时的原句被改了（回归）');
  assert.strictEqual(X.sessionsCountText(200, 1077, false, 'en'), 'showing 200 of 1077');
  // 第三个参数缺省 / 非 true 时与旧行为逐字一致（老调用点不会因为新参数改口）
  assert.strictEqual(X.sessionsCountText(200, 1077, undefined, 'zh'), '显示 200 / 共 1077 个');
  assert.strictEqual(X.sessionsCountText(3, 3, 0, 'zh'), '显示 3 / 共 3 个', '只认布尔 true');
  assert.strictEqual(X.sessionsCountText(200, 1077, false).indexOf('1077') >= 0, true,
    '不搜索时 total 必须还在（缺 lang 回落 zh）');
});

/* 367 搜索态不复用 shown/total 的形状：两个数字各带一个名词，且走的是另一个 key。 */
testExtra('367 搜索时换 key：两个数字各带名词，不再出现「显示 N / 共 M 个」的形状', () => {
  const zh = X.sessionsCountText(1, 1077, true, 'zh');
  assert.strictEqual(zh, '显示 1 个匹配 / 共 1077 个会话');
  assert.ok(zh.indexOf('匹配') >= 0, '没说清 shown 是匹配数: ' + zh);
  assert.ok(zh.indexOf('个会话') >= 0, 'total 没带「会话」这个名词，仍会被读成匹配总数: ' + zh);
  assert.notStrictEqual(zh, X.t('zh', 'sessionsShown', { shown: 1, total: 1077 }),
    '搜索态仍在用不搜索的那条文案');
  assert.strictEqual(zh, X.t('zh', 'sessionsShownSearch', { shown: 1, total: 1077 }),
    '搜索态没有走 sessionsShownSearch（换 key 是这条修复的核心）');
  // 与探针固化的旧形状正则互斥：/显示 N \/ 共 M 个/ 不该再匹配搜索态
  assert.strictEqual(/显示\s*\d+\s*\/\s*共\s*\d+\s*个/.test(zh), false,
    '搜索态仍是旧形状（探针/读者都会读成「共 N 个匹配」）: ' + zh);
  assert.strictEqual(/showing\s*\d+\s+of\s+\d+/.test(X.sessionsCountText(1, 1077, true, 'en')), false,
    'en 搜索态仍是旧形状');
});

/* 368 形状差异不是「数字不同」：搜索（1 行）与不搜索（200 行）抹掉数字后仍不一样。 */
testExtra('368 搜索态与不搜索态的文本形状不同（shown=1 与 shown=200 对照）', () => {
  const shape = (s) => String(s).replace(/\d+/g, '#');
  const search1 = X.sessionsCountText(1, 1077, true, 'zh');
  const plain200 = X.sessionsCountText(200, 1077, false, 'zh');
  assert.notStrictEqual(shape(search1), shape(plain200),
    '两个状态只是数字不同、形状没变 —— 读者仍分不清「匹配」和「会话」');
  // 搜索态换数字只换数字：同一套名词（1 行与 200 行都是同一句话）
  assert.strictEqual(shape(X.sessionsCountText(200, 1077, true, 'zh')), shape(search1),
    '搜索态在不同 shown 下换了措辞');
  assert.strictEqual(shape(X.sessionsCountText(1, 30, true, 'en')), shape(X.sessionsCountText(9, 30, true, 'en')));
});

/* 369 中英双语齐备：三个新键两张表都有，插值不露 key 名。 */
testExtra('369 新文案 zh/en 齐备且插值正确（缺一条语言就会露出 key）', () => {
  ['zh', 'en'].forEach((lang) => {
    const table = X.STRINGS[lang];
    ['sessionsShownSearch', 'sessionsEmptySearch', 'sessionsLoadMoreSearch'].forEach((key) => {
      assert.ok(Object.prototype.hasOwnProperty.call(table, key), lang + ' 缺少 ' + key);
      assert.strictEqual(typeof table[key], 'string', lang + ' 的 ' + key + ' 不是字符串');
      assert.ok(table[key].trim().length > 0, lang + ' 的 ' + key + ' 是空串');
    });
    ['{shown}', '{total}'].forEach((ph) => {
      assert.ok(table.sessionsShownSearch.indexOf(ph) >= 0, lang + ' 的计数文案缺 ' + ph);
    });
  });
  assert.strictEqual(X.sessionsCountText(2, 1075, true, 'en'), 'showing 2 matches of 1075 sessions');
  assert.strictEqual(X.t('en', 'sessionsEmptySearch'), 'No sessions match');
  assert.strictEqual(X.sessionsMoreLabel(true, 'zh'), '加载更多匹配的会话');
  assert.strictEqual(X.sessionsMoreLabel(true, 'en'), 'Load more matching sessions');
  assert.strictEqual(X.sessionsMoreLabel(true), '加载更多匹配的会话', '缺 lang 应回落 zh');
});

/* 370 回归：计数元素仍是单个 [data-gt=sessions-count]；两个站点（顶栏 + 会话条）同一句话。 */
testExtra('370 回归：计数仍是单个 data-gt="sessions-count"，两处站点都走 sessionsCountText', () => {
  const hits = (src.match(/'data-gt': 'sessions-count'/g) || []).length;
  assert.strictEqual(hits, 1, '计数元素的 data-gt 被改 / 被拆成多个: ' + hits);
  const calls = (src.match(/sessionsCountText\(sessVisible\.length, sessTotal, sessSearching, lang\)/g) || []).length;
  assert.strictEqual(calls, 2, '顶栏与会话条必须用同一个入口（否则两处会说两种话）: ' + calls);
  assert.strictEqual((src.match(/tt\('sessionsShown'/g) || []).length, 0,
    '还有站点直接用旧模板拼 total');
  assert.ok(/const sessSearching = typeof sessQuery === 'string' && sessQuery\.trim\(\) !== '';/.test(src),
    '搜索态判据不唯一（应为 Host 真正收到的 q = sessQuery）');
  assert.ok(src.indexOf('sessionsEmptyNotice(sessInfo, lang, sessSearching)') >= 0,
    '空列表文案没把搜索态传进去（会继续说「没有会话」）');
});

/* 371 第二个面：搜索态的翻页按钮不能承诺「更早的会话」，但仍由 hasMore 一处决定出现。 */
testExtra('371 翻页行：搜索态说「更多匹配」，hasMore 判据不变、不搜索仍说「更早」', () => {
  assert.strictEqual(X.sessionsMoreLabel(false, 'zh'), '加载更早的会话');
  assert.notStrictEqual(X.sessionsMoreLabel(true, 'zh'), X.sessionsMoreLabel(false, 'zh'),
    '搜索态还在说「加载更早的会话」——命中 2 条时点它不会有新匹配行');
  const stub = (type, props, ...kids) => ({ type, props: Object.assign({}, props, { children: kids.length === 1 ? kids[0] : kids }) });
  // 出现条件仍然只看 Host 的 hasMore：搜索态 + hasMore=false / 缺键依旧整行不存在
  assert.strictEqual(X.sessionsMoreRow(stub, { hasMore: false, label: X.sessionsMoreLabel(true, 'zh') }), null);
  assert.strictEqual(X.sessionsMoreRow(stub, { label: X.sessionsMoreLabel(true, 'zh') }), null);
  const row = X.sessionsMoreRow(stub, { hasMore: true, label: X.sessionsMoreLabel(true, 'zh') });
  assert.ok(row, 'host 说 hasMore 时这一行仍要出现（真 Host 在 >200 个匹配时翻得动）');
  const first = (el) => (Array.isArray(el.props.children) ? el.props.children[0] : el.props.children);
  assert.strictEqual(first(row).props.children, '加载更多匹配的会话');
});

/* 372 第三种说法：搜索没命中 ≠ 一个会话都没有（否则与同一行的「共 N 个会话」打架）。 */
testExtra('372 搜索没命中说「没有匹配」，不搜索/缺省仍说「没有会话」，rootAbsent/missing 仍优先', () => {
  const empty = { total: 0, missing: 0, rootAbsent: false };
  assert.strictEqual(X.sessionsEmptyNotice(empty, 'zh').text, '没有会话', '旧调用点被改坏了');
  assert.strictEqual(X.sessionsEmptyNotice(empty, 'zh', false).text, '没有会话');
  assert.strictEqual(X.sessionsEmptyNotice(empty, 'zh', 1).text, '没有会话', '只认布尔 true');
  const hit = X.sessionsEmptyNotice(empty, 'zh', true);
  assert.strictEqual(hit.text, '没有匹配的会话');
  assert.strictEqual(hit.kind, 'emptyMatch', '搜索态没走独立分支（kind 会与「没有会话」混在一起）');
  assert.strictEqual(X.sessionsEmptyNotice(empty, 'en', true).text, 'No sessions match');
  assert.strictEqual(X.sessionsEmptyNotice({ rootAbsent: true }, 'zh', true).kind, 'noRoot',
    '目录都不存在时「没有匹配」也是假话');
  assert.strictEqual(X.sessionsEmptyNotice({ missing: 2 }, 'zh', true).kind, 'missing',
    '读不到的目录不该被说成「没有匹配」');
});

/* ===== 373–379 排序选择持久化（v1.58.0）=====
 * 缺陷：会话排序的初始值硬编码 'burn'，14 个键里选了第 10 个（callGapCv），一刷新就回到
 * burn —— 而语言 / 视图 / 密集 / 关注泳道 / 跟随 全都记得住，排序是唯一「选了就丢」的偏好。
 * 修法照 view.v1：另开 dsh-git-tree:sort.v1，值用 { key, at } 信封，只认 SESSION_SORT_KEYS。
 * 为什么不塞进 prefs：readPrefs 的五个字段被本文件 7/8 号用例 deepEqual 到字段级，且
 * normalizePrefs 是个白名单 —— 未知字段读回来就被丢掉（下面 379 号现场证明），
 * 往里加 sort 要么破坏老形状，要么得改白名单，两头都不划算。 */

/** 假 storage：Map 背书，可按需让 getItem 抛错。 */
function fakeStorage(initial, throwOnGet) {
  const map = new Map(Object.entries(initial || {}));
  return {
    getItem(k) {
      if (throwOnGet) throw new Error('denied');
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) { map.set(k, String(v)); },
  };
}
const SORT_STORE_KEY = X.SORT_STORAGE_KEY;

/* 373 存了合法键 → 读回同一个键（全 14 个都过一遍；现场那个键是 callGapCv） */
testExtra('373 存了合法排序键 → readSortKey 读回同一个键', () => {
  assert.strictEqual(X.DEFAULT_SESS_SORT, 'burn', '默认排序键必须还是 burn');
  assert.strictEqual(SORT_STORE_KEY, 'dsh-git-tree:sort.v1');
  X.SESSION_SORT_KEYS.forEach((key) => {
    const s = fakeStorage({ [SORT_STORE_KEY]: JSON.stringify({ key: key, at: 1 }) });
    assert.strictEqual(X.readSortKey(s), key, key + ' 没读回来');
  });
  // 现场：缺陷里用户选的就是列表最后一个键
  assert.strictEqual(X.SESSION_SORT_KEYS[X.SESSION_SORT_KEYS.length - 1], 'callGapCv');
  assert.strictEqual(X.readSortKey(fakeStorage({ [SORT_STORE_KEY]: JSON.stringify({ key: 'callGapCv' }) })), 'callGapCv');
});

/* 374 非法键（hacked / 空串 / 老键名 / 非字符串 / 非信封）→ burn，不报错 */
testExtra('374 非法排序键 → 回落 burn（hacked / 空串 / 老键名 toolDiversity / 非字符串）', () => {
  const badKeys = ['hacked', '', 'toolDiversity', 'BURN', ' burn', 'burn ', 42, null, true, {}, ['burn']];
  badKeys.forEach((v) => {
    const s = fakeStorage({ [SORT_STORE_KEY]: JSON.stringify({ key: v }) });
    assert.strictEqual(X.readSortKey(s), 'burn', '坏值应回落 burn: ' + JSON.stringify(v));
  });
  // 不是 { key } 信封的 JSON：数组 / 标量 / null / 裸字符串，一律当没存过
  ['[]', '["burn"]', '"callGapCv"', '42', 'true', 'null'].forEach((raw) => {
    assert.strictEqual(X.readSortKey(fakeStorage({ [SORT_STORE_KEY]: raw })), 'burn', '非信封 JSON 应回落: ' + raw);
  });
});

/* 375 没存过 / storage 缺失 → burn；不串读别的键 */
testExtra('375 没存过 / storage 缺失 → burn（且不串读视图键）', () => {
  assert.strictEqual(X.readSortKey(fakeStorage({})), 'burn');
  assert.strictEqual(X.readSortKey(null), 'burn');
  assert.strictEqual(X.readSortKey(undefined), 'burn');
  assert.strictEqual(X.readSortKey({}), 'burn', '没有 getItem 也得回落，不许抛');
  assert.strictEqual(X.readSortKey(fakeStorage({ [SORT_STORE_KEY]: '' })), 'burn');
  assert.strictEqual(X.readSortKey(fakeStorage({ 'dsh-git-tree:view.v1': 'sessions' })), 'burn');
  assert.strictEqual(X.readSortKey(fakeStorage({ 'dsh-git-tree:prefs': JSON.stringify({ lang: 'en' }) })), 'burn');
});

/* 376 getItem 抛错 / 返回非字符串 → burn，不抛异常 */
testExtra('376 getItem 抛错 → burn 且不抛异常', () => {
  const thrown = fakeStorage({}, true);
  assert.doesNotThrow(() => X.readSortKey(thrown));
  assert.strictEqual(X.readSortKey(thrown), 'burn');
  assert.strictEqual(X.readSortKey({ getItem() { throw new Error('SecurityError: denied'); } }), 'burn');
  // 隐私模式里的怪返回值（数字 / 对象 / undefined）同样回落，不 String() 硬拼
  assert.strictEqual(X.readSortKey({ getItem: () => 42 }), 'burn');
  assert.strictEqual(X.readSortKey({ getItem: () => ({ key: 'callGapCv' }) }), 'burn');
  assert.strictEqual(X.readSortKey({ getItem: () => undefined }), 'burn');
});

/* 377 坏 JSON（半截 / 乱码）→ burn，不抛异常 */
testExtra('377 坏 JSON → burn', () => {
  ['{', '{"key":', 'not json', '{"key":"callGapCv"', '{{}}', '{]'].forEach((raw) => {
    assert.doesNotThrow(() => X.readSortKey(fakeStorage({ [SORT_STORE_KEY]: raw })));
    assert.strictEqual(X.readSortKey(fakeStorage({ [SORT_STORE_KEY]: raw })), 'burn', '坏 JSON 应回落 burn: ' + raw);
  });
});

/* 378 写入后立刻读回一致；坏键不落盘；storage 抛错不抛 */
testExtra('378 writeSortKey → readSortKey 往返一致，坏键不落盘', () => {
  const s = fakeStorage({});
  X.writeSortKey(s, 'callGapCv');
  assert.strictEqual(X.readSortKey(s), 'callGapCv');
  const parsed = JSON.parse(s.getItem(SORT_STORE_KEY));
  assert.strictEqual(parsed.key, 'callGapCv');
  assert.strictEqual(typeof parsed.at, 'number', '信封要带 at（与 sessions.v1 一致）');
  // 换一个键立刻一致：不是只认第一次写入
  X.writeSortKey(s, 'mtime');
  assert.strictEqual(X.readSortKey(s), 'mtime');
  // 坏键不覆盖已存的选择；没存过时坏键也写不进去
  X.writeSortKey(s, 'hacked');
  assert.strictEqual(X.readSortKey(s), 'mtime', '坏键不该覆盖已存的选择');
  const empty = fakeStorage({});
  X.writeSortKey(empty, 'hacked');
  assert.strictEqual(empty.getItem(SORT_STORE_KEY), null, '坏键不该被写进去');
  // storage 缺失 / 抛错：静默，不抛
  assert.doesNotThrow(() => X.writeSortKey(null, 'burn'));
  assert.doesNotThrow(() => X.writeSortKey(undefined, 'burn'));
  assert.doesNotThrow(() => X.writeSortKey({ getItem: () => null }, 'burn'));
  assert.doesNotThrow(() => X.writeSortKey({ setItem() { throw new Error('quota'); } }, 'mtime'));
});

/* 379 回归：readPrefs / readViewKey 行为不变；排序读写真的接在组件上，且不是每渲染都写 */
testExtra('379 回归：readPrefs/readViewKey 不变，排序读写接线正确（值变了才写）', () => {
  // prefs 白名单会把未知字段丢掉 —— 这正是「不把 sort 塞进 prefs」的现场证据
  const prefs = X.readPrefs({ getItem: () => JSON.stringify({ lang: 'en', dense: true, sort: 'callGapCv' }) });
  assert.deepEqual(prefs, { lang: 'en', dense: true, follow: true, focusLane: null, recentOnly: false });
  assert.strictEqual(Object.prototype.hasOwnProperty.call(prefs, 'sort'), false, 'readPrefs 不该多出 sort 字段');
  assert.strictEqual(X.readViewKey({ getItem: () => 'sessions' }), 'sessions');
  assert.strictEqual(X.readViewKey({ getItem: () => 'bogus' }), null);
  // 两个键互不干扰，也不与 prefs 同键
  const s = fakeStorage({});
  X.writeSortKey(s, 'callGapCv');
  X.writeViewKey(s, 'sessions');
  assert.strictEqual(X.readSortKey(s), 'callGapCv');
  assert.strictEqual(X.readViewKey(s), 'sessions');
  assert.notStrictEqual(X.SORT_STORAGE_KEY, X.VIEW_STORAGE_KEY);
  assert.notStrictEqual(X.SORT_STORAGE_KEY, 'dsh-git-tree:prefs');
  // 组件接线：初始 state 读 storage（不再硬编码 'burn'）
  assert.strictEqual(/const sessSortState = React\.useState\('burn'\)/.test(src), false,
    '排序初始值仍硬编码 burn');
  assert.ok(src.indexOf('React.useState(function () { return readSortKey(prefsStorage()); })') >= 0,
    '初始 state 没有读 readSortKey');
  // 写回只有一处，且挂在依赖 [sessSort] 的 effect 上（不是每渲染都写；首帧跳过）
  assert.strictEqual((src.match(/writeSortKey\(/g) || []).length, 2, 'writeSortKey 应只有定义 + 1 个调用点');
  assert.ok(/const sortReadyRef = React\.useRef\(false\);/.test(src), '缺少首帧跳过的就绪 ref');
  assert.ok(/React\.useEffect\(function \(\) \{[\s\S]{0,220}writeSortKey\(prefsStorage\(\), sessSort\);\s*\n\s*\}, \[sessSort\]\);/.test(src),
    '排序写回没有挂在依赖 [sessSort] 的 effect 上（要么没写，要么每渲染都写）');
  // 取值归一化仍是原来那一个表达式（持久化不许在 onChange 里另立一套口径）
  assert.ok(src.indexOf("setSessSort(isSessionSortKey(next) ? next : 'burn')") >= 0,
    'onChange 的取值逻辑被改成了另一套口径');
});

/* ===== 380–383 每轮调用次数（callsPerTurn）成为排序键（v1.59.0）=====
 * 背景：Host 一直只在 /stats 里现算这个数（/sessions 清单没有它）。v1.59.0 把它挪进
 * measureSession、加进 SESSION_SORT_KEYS 与 publicSession 投影，客户端这一侧必须跟上，
 * 否则又是「Host 能排、下拉框不给入口」那类缺陷（本仓库已记过多次）。
 *
 * 口径（三条硬纪律）：
 *   · **1 位小数**：实测 p50 = 52、p10 = 37、p90 = 95，一位足够；Host 已舍到 1 位，这里补零对齐；
 *   · **0 是有效观测**：有回合、但这几轮里一次工具都没调 → 必须显示 0.0，
 *     所以判空是 v < 0，**不是** eventsPerCall 那种 v <= 0（照抄会把真实零画成「没量到」）；
 *   · **不判好坏**：调用多可能是反复试错，文案里绝不许出现「效率 / 积极度 / 勤奋」。 */

/* 380 值格：1 位小数补零 + 0 是有效观测 + 中英双语 */
testExtra('380 值格 callsPerTurn：1 位小数补零，0 显成 0.0（有效观测），中英一致', () => {
  assert.strictEqual(X.sessionSortKeyValueText({ id: 's', callsPerTurn: 52.3 }, 'callsPerTurn', 'zh'),
    '每轮 52.3 次调用');
  assert.strictEqual(X.sessionSortKeyValueText({ id: 's', callsPerTurn: 5 }, 'callsPerTurn', 'zh'),
    '每轮 5.0 次调用', '整数也要补到 1 位（Host 已舍到 1 位，不算虚报精度）');
  assert.strictEqual(X.sessionSortKeyValueText({ id: 's', callsPerTurn: 0 }, 'callsPerTurn', 'zh'),
    '每轮 0.0 次调用', '有回合但一次工具没调 = 量出来的 0，不许当「没量到」');
  assert.strictEqual(X.sessionSortKeyValueText({ id: 's', callsPerTurn: 52.3 }, 'callsPerTurn', 'en'),
    '52.3 calls/turn');
  assert.strictEqual(X.sessionSortKeyValueText({ id: 's', callsPerTurn: 0 }, 'callsPerTurn', 'en'),
    '0.0 calls/turn');
  // 直接用格式化函数打：两者必须一致（渲染处与自测同一条路径）
  assert.strictEqual(X.callsPerTurnCellText(52.3, 'zh'), '每轮 52.3 次调用');
  assert.strictEqual(X.callsPerTurnCellText(3.3, 'en'), '3.3 calls/turn');
});

/* 381 null / 坏形状 → 空串（整格不渲染，不画「—」也不画 0） */
testExtra('381 值格 callsPerTurn：null / 缺失 / 负数 / 非有限 / 非数字 → 空串', () => {
  assert.strictEqual(X.sessionSortKeyValueText({ id: 's', callsPerTurn: null }, 'callsPerTurn', 'zh'), '');
  assert.strictEqual(X.sessionSortKeyValueText({ id: 's' }, 'callsPerTurn', 'zh'), '');
  assert.strictEqual(X.sessionSortKeyValueText({ id: 's', callsPerTurn: -1 }, 'callsPerTurn', 'zh'), '');
  assert.strictEqual(X.sessionSortKeyValueText({ id: 's', callsPerTurn: Infinity }, 'callsPerTurn', 'zh'), '');
  assert.strictEqual(X.sessionSortKeyValueText({ id: 's', callsPerTurn: NaN }, 'callsPerTurn', 'zh'), '');
  assert.strictEqual(X.sessionSortKeyValueText({ id: 's', callsPerTurn: '5' }, 'callsPerTurn', 'zh'), '');
  // 其余键不受影响：eventsPerCall 的值格仍走自己那条（两个口径不能互相顶替）
  assert.strictEqual(X.sessionSortKeyValueText({ id: 's', eventsPerCall: 3.42 }, 'eventsPerCall', 'zh'),
    '事件/调用 3.42');
});

/* 382 排序键在表里 + 文案严格（每轮调用（部分同序）/ Calls/turn (partly same)），且不出现评价词
 * v1.77.0 把标签从「每轮调用次数」改成带「（部分同序）」的写法（与 burn 前 20 名重叠 12/20），
 * 这里的逐字断言跟着更新 —— 它守的是「文案就是这句、没被悄悄改回裸指标名」，不是旧措辞本身。 */
testExtra('382 callsPerTurn 是排序键：中英文案严格、无「效率/积极度」类评价词', () => {
  assert.ok(X.SESSION_SORT_KEYS.indexOf('callsPerTurn') >= 0,
    '客户端缺 callsPerTurn: ' + X.SESSION_SORT_KEYS.join(','));
  assert.strictEqual(X.isSessionSortKey('callsPerTurn'), true,
    'isSessionSortKey 拒了 callsPerTurn（onChange 会把用户的选项打回 burn）');
  assert.strictEqual(X.SESSION_SORT_LABELS.callsPerTurn, 'sessionsSortCallsPerTurn');
  assert.strictEqual(X.STRINGS.zh.sessionsSortCallsPerTurn, '每轮调用（部分同序）');
  assert.strictEqual(X.STRINGS.en.sessionsSortCallsPerTurn, 'Calls/turn (partly same)');
  // 值格与悬停说明的双语文案都要有（漏一条 = 出现空白格 / title="undefined"）
  ['zh', 'en'].forEach((lang) => {
    ['sessionsValueCallsPerTurn', 'sessionsValueCallsPerTurnNote'].forEach((key) => {
      assert.strictEqual(typeof X.STRINGS[lang][key], 'string', lang + ' 缺 ' + key);
      assert.ok(X.STRINGS[lang][key].trim().length > 0, lang + ' 的 ' + key + ' 是空串');
    });
  });
  assert.strictEqual(X.SESSION_SORT_VALUE_NOTES.callsPerTurn, 'sessionsValueCallsPerTurnNote');
  // 措辞纪律：调用多不代表好（可能是反复试错），绝不许出现这三类评价词
  const zhText = [X.STRINGS.zh.sessionsSortCallsPerTurn, X.STRINGS.zh.sessionsValueCallsPerTurn,
    X.STRINGS.zh.sessionsValueCallsPerTurnNote].join(' ');
  ['效率', '积极', '勤奋'].forEach((word) => {
    assert.strictEqual(zhText.indexOf(word), -1, '文案里出现了评价词「' + word + '」: ' + zhText);
  });
});

/* 383 客户端兜底排序：sortSessions 按 callsPerTurn 生效，null 在 desc/asc 下都排末尾 */
testExtra('383 sortSessions 按 callsPerTurn 排序：降序 / 升序，null 都在末尾且不改入参', () => {
  const list = [
    { id: 'none', callsPerTurn: null },
    { id: 'low', callsPerTurn: 3.3 },
    { id: 'high', callsPerTurn: 52.3 },
    { id: 'zero', callsPerTurn: 0 },
  ];
  const before = JSON.stringify(list);
  const desc = X.sortSessions(list, 'callsPerTurn', 'desc').map((s) => s.id).join(',');
  assert.strictEqual(desc, 'high,low,zero,none', '降序：52.3 → 3.3 → 0 → null，实际 ' + desc);
  const asc = X.sortSessions(list, 'callsPerTurn', 'asc').map((s) => s.id).join(',');
  assert.strictEqual(asc, 'zero,low,high,none', '升序：0 → 3.3 → 52.3，null 仍在末尾，实际 ' + asc);
  assert.strictEqual(JSON.stringify(list), before, 'sortSessions 不许修改入参数组');
});

/* ===== 384–388 注释与代码同步：七个值格 / 四个例外 / 其余 13 个键（v1.63.0 起）=====
 * 为什么要有这一组：client.js 那两条文档注释曾长期写着「只有五个」「唯一的例外在
 * userMessageShareText 里」，而代码早就是六个键、三个 v < 0 的例外 —— 注释比代码旧，
 * 后人照着注释改代码就会把「量出来的 0」画成「没量到」。
 *
 * 所以这组断言不是重复测值格行为，而是**同时**钉住两件事：
 *   · 值格函数对 0 的真实行为（v <= 0 的三个空串 / v < 0 的四个上屏，位数 4/4/3/1）；
 *   · 注释里的说法与代码一致（说「七个」就真的有七个 if (key === '...') 分支）。
 * 将来加第八个键时，必须同时改注释、值格与这里 —— 这条断言的价值就是逼人同步。
 */

/** 取 client.js 里 sessionSortKeyValueText 的文档注释（函数正上方那一整块）。 */
function sortValueDocSrc() {
  const start = src.indexOf('/* 排序键 → 行上那一格的值');
  if (start < 0) throw new Error('client.js 里找不到 sessionSortKeyValueText 的文档注释');
  const end = src.indexOf('*/', start);
  if (end < 0) throw new Error('sessionSortKeyValueText 的文档注释没有闭合');
  return src.slice(start, end + 2);
}

/** 取某个函数正上方那一块文档注释（先找函数签名，再往前找最近的块注释开头）。 */
function commentAbove(anchor) {
  const at = src.indexOf(anchor);
  if (at < 0) return '';
  const open = src.lastIndexOf('/*', at);
  if (open < 0) return '';
  const close = src.indexOf('*/', open);
  return close < 0 ? '' : src.slice(open, close + 2);
}

/** 取某个值格函数的函数体源码（"function name(v, lang) {" 到缩进 2 的 "}" 之间）。 */
function valueCellFnSrc(name) {
  const start = src.indexOf('function ' + name + '(v, lang) {');
  if (start < 0) return '';
  const end = src.indexOf('\n  }', start);
  return end < 0 ? '' : src.slice(start, end);
}

/** 取 sessionSortKeyValueText 实际有几个 if (key === '...') 分支、分别是什么键。 */
function sortValueBranchKeys() {
  const start = src.indexOf('function sessionSortKeyValueText(session, key, lang) {');
  if (start < 0) throw new Error('client.js 里找不到 sessionSortKeyValueText 的函数体');
  const end = src.indexOf('\n  }', start);
  if (end < 0) throw new Error('sessionSortKeyValueText 的函数体没有闭合');
  const body = src.slice(start, end);
  const re = /if \(key === '([A-Za-z0-9_]+)'\)/g;
  const keys = [];
  let hit;
  while ((hit = re.exec(body)) !== null) keys.push(hit[1]);
  return keys;
}

/** 值格键的预期集合（与注释里的「七个」对应；改这里必须同时改注释）。
 *  v1.82.0 起含 toolFailRatio：它同样是没有自己格子的排序键，必须有值格（否则「能排、看不见」）。 */
const SIX_VALUE_KEYS = ['callGapCv', 'callsPerTurn', 'eventsPerCall', 'outputInputRatio',
  'tokenInputPerEvent', 'toolFailRatio', 'userMessageShare'];

/* 384 三个 v <= 0 的值格：0 = 没量到，返回空串（注释「也不画 0」的原口径） */
testExtra('384 判空 v <= 0 的三个值格：0 = 没量到 → 空串', () => {
  assert.strictEqual(X.eventsPerCallText(0, 'zh'), '', 'eventsPerCallText(0) 必须空串（整格不渲染）');
  assert.strictEqual(X.tokenInputPerEventText(0, 'zh'), '', 'tokenInputPerEventText(0) 必须空串');
  assert.strictEqual(X.outputInputRatioText(0, 'zh'), '', 'outputInputRatioText(0) 必须空串');
  // 同口径的其它坏值一起打：谁把 v <= 0 放宽了（例如抄成 v < 0），这三条立刻红
  const fns = [
    ['eventsPerCallText', X.eventsPerCallText],
    ['tokenInputPerEventText', X.tokenInputPerEventText],
    ['outputInputRatioText', X.outputInputRatioText],
  ];
  fns.forEach((pair) => {
    [-1, -0.001, null, undefined, NaN, Infinity, -Infinity, '0'].forEach((v) => {
      assert.strictEqual(pair[1](v, 'zh'), '', pair[0] + '(' + String(v) + ') 必须空串');
    });
  });
});

/* 385 三个 v < 0 的值格：0 = 量出来的观测，必须上屏，位数分别 4 / 3 / 1 */
testExtra('385 判空 v < 0 的三个值格：0 是有效观测 → 0.0000 / 0.000 / 0.0', () => {
  assert.strictEqual(X.userMessageShareText(0, 'zh'), '用户消息占比 0.0000',
    'userMessageShare 的 0 必须显示成 0.0000（4 位，全自动会话一个人都没说话）');
  assert.strictEqual(X.callGapCvText(0, 'zh'), '调用间隔波动 0.000',
    'callGapCv 的 0 必须显示成 0.000（3 位，每个间隔都相等 = 机械式节奏）');
  assert.strictEqual(X.callsPerTurnCellText(0, 'zh'), '每轮 0.0 次调用',
    'callsPerTurn 的 0 必须显示成 0.0（1 位，有回合但一次工具都没调）');
  assert.strictEqual(X.userMessageShareText(0, 'en'), 'user msg share 0.0000');
  assert.strictEqual(X.callGapCvText(0, 'en'), 'call gap variability 0.000');
  assert.strictEqual(X.callsPerTurnCellText(0, 'en'), '0.0 calls/turn');
  // 反面：负数 / 缺失 / 非有限 才算「没量到」——把 v < 0 改回 v <= 0，上面三条里必有一条变空串而红
  [X.userMessageShareText, X.callGapCvText, X.callsPerTurnCellText].forEach((fn) => {
    [-0.0001, -1, null, undefined, NaN, Infinity, '0'].forEach((v) => {
      assert.strictEqual(fn(v, 'zh'), '', fn.name + '(' + String(v) + ') 必须空串');
    });
  });
});

/* 386 注释「七个」= sessionSortKeyValueText 实际分支数（v1.82.0 起七个） */
testExtra('386 注释「七个」= sessionSortKeyValueText 实际 if (key === ...) 分支数', () => {
  const keys = sortValueBranchKeys();
  assert.deepStrictEqual(keys.slice().sort(), SIX_VALUE_KEYS.slice().sort(),
    '分支名与预期七个不一致，实际 ' + keys.join(','));
  assert.strictEqual(keys.length, 7, '注释说七个，实际 ' + keys.length + ' 个：' + keys.join(','));
  const doc = sortValueDocSrc();
  assert.ok(doc.indexOf('七个') >= 0, '文档注释里没有「七个」（代码与注释不同步）');
  assert.strictEqual(doc.indexOf('只有五个'), -1, '文档注释里还留着「只有五个」');
  // 七个键都必须是排序键，否则这几个值格永远走不到（Host 给得出、行上看得见）
  keys.forEach((k) => assert.ok(X.SESSION_SORT_KEYS.indexOf(k) >= 0,
    k + ' 不在 SESSION_SORT_KEYS 里（值格永远走不到）'));
});

/* 387 注释里的「四个例外」与代码一一对上（判空方向都是 v < 0；v1.82.0 起四个） */
testExtra('387 注释的「四个例外」= userMessageShare / toolFailRatio / callGapCv / callsPerTurn（4/4/3/1 位，v < 0）', () => {
  const doc = sortValueDocSrc();
  assert.ok(doc.indexOf('四个例外') >= 0, '文档注释没有写「四个例外」');
  assert.strictEqual(src.indexOf('唯一的例外'), -1, 'client.js 里还留着「唯一的例外」（实际有四个）');
  const names = ['userMessageShareText', 'toolFailRatioText', 'callGapCvText', 'callsPerTurnCellText'];
  names.forEach((n) => assert.ok(doc.indexOf(n) >= 0, '「四个例外」没点名 ' + n));
  ['4 位', '3 位', '1 位'].forEach((s) => assert.ok(doc.indexOf(s) >= 0, '文档注释缺位数「' + s + '」'));
  // 注释说「判空方向是一组：v < 0」——那就逐个把函数体抓出来验，注释不许比代码松
  names.forEach((n) => {
    const body = valueCellFnSrc(n);
    assert.ok(body, '找不到 ' + n + ' 的函数体');
    assert.ok(body.indexOf('v < 0') >= 0, n + ' 的判空不再是 v < 0（注释与代码打架）');
    assert.strictEqual(body.indexOf('v <= 0'), -1, n + ' 的判空被改成了 v <= 0（0 会被画成「没量到」）');
  });
  // callGapCvText 自己的注释也要点到 callsPerTurnCellText，否则后人只看到「两个一组」
  const gapDoc = commentAbove('function callGapCvText(v, lang) {');
  assert.ok(gapDoc, '找不到 callGapCvText 的文档注释');
  assert.ok(gapDoc.indexOf('callsPerTurnCellText') >= 0,
    'callGapCvText 的注释没点到 callsPerTurnCellText（三个是一组）');
});

/* 388 注释「其余 13 个键」与实际差集（20 − 7 = 13）逐个一致 */
testExtra('388 注释「其余 19 个键」= SESSION_SORT_KEYS 减去七个值格键（逐个点名，顺序一致）', () => {
  const doc = sortValueDocSrc();
  assert.strictEqual(X.SESSION_SORT_KEYS.length, 26,
    '排序键总数从 26 变了（注释里的「其余 19 个键」必须跟着改）');
  const branch = sortValueBranchKeys();
  // Array.from 先把 vm 域数组转成宿主域数组：deepStrictEqual 会连原型一起比
  const rest = Array.from(X.SESSION_SORT_KEYS).filter((k) => branch.indexOf(k) < 0);
  assert.strictEqual(rest.length, 19, '注释说「其余 19 个键」，实际 ' + rest.length + ' 个：' + rest.join(','));
  assert.ok(doc.indexOf('其余 19 个键') >= 0, '文档注释没有写「其余 19 个键」');
  // 从注释里把括号中的列举原样切出来，与差集逐项对比（多一个 / 少一个 / 顺序变都红）
  const open = doc.indexOf('（', doc.indexOf('其余 19 个键'));
  const close = doc.indexOf('）', open);
  assert.ok(open >= 0 && close > open, '「其余 19 个键」后面没有括号列举');
  const listed = doc.slice(open + 1, close)
    .replace(/\s*\n\s*\*\s*/g, ' ') // 列举跨了两行，先把注释行首的 '* ' 抹成空格
    .split(' / ').map((s) => s.trim());
  assert.deepStrictEqual(listed, rest, '注释列举的键与实际差集不一致');
});

/* 389–390：燃烧分改一位小数（0 ~ 100.0）之后的**渲染**契约
 *
 * 为什么要这两条：v1.68.0 把 Host 的 burn 从整数（0–100）改成一位小数（0.0–100.0），
 * 渲染处从 String(burn) 换成 burn.toFixed(1) —— 于是 0 变成 "0.0"、100 变成 "100.0"。
 * 这一列是右对齐的定宽格，少一位小数或多一个字符都直接影响观感与宽度，
 * 所以用已有的会话视图渲染快照（sessionsCapture 里正好有 burn=100 与 burn=0 两行）
 * 断到**真实渲染出的文本**上，而不是断 "String(53.44).toFixed(1)" 这种同义反复。
 */

/** 从会话视图的渲染快照里取某一行的分数格文本（取不到就 throw，避免断言空转）。 */
function sessScoreText(cap, id) {
  assert.ok(cap, 'smoke 未渲染会话视图');
  const row = cap.nodes.find((n) => n.props && n.props['data-session'] === id);
  assert.ok(row, '会话行没画出来：' + id + '（快照里只有 '
    + cap.nodes.filter((n) => n.props && n.props['data-session']).map((n) => n.props['data-session']).join(',') + '）');
  const kids = Array.isArray(row.props.children) ? row.props.children : [row.props.children];
  const score = kids.find((c) => c && c.props && c.props.className === 'gt-session-score');
  assert.ok(score, id + ' 缺少 .gt-session-score 分数格');
  return score.props.children;
}

/* 389. burn=0 渲染成 "0.0"（不是 "0"、不是空串、也不是「未统计」） */
testExtra('389 渲染 smoke burn=0 显示 0.0（补零，不省略小数位）', () => {
  const txt = sessScoreText(smokeResult && smokeResult.sessionsCapture, 'sess-burn-b');
  assert.strictEqual(typeof txt, 'string', 'burn=0 的分数格应渲染成字符串，实际 ' + typeof txt);
  assert.strictEqual(txt, '0.0', 'burn=0 必须显示成 0.0，实际 ' + JSON.stringify(txt));
  assert.notStrictEqual(txt, '0', 'burn=0 不许省掉小数位（整列会跳位）');
  assert.notStrictEqual(txt, '', 'burn=0 不许渲染成空串（那是「没量到」的样子）');
  assert.notStrictEqual(txt, X.STRINGS.zh.sessionsUncounted,
    'burn=0 是量到的 0，不许说成「未统计」（那是 burn=null 的话）');
  // 真 0 仍然是 low 档：色条有值，不像 null 那样留虚线占位
  assert.strictEqual(X.burnLevel(0), 'low', 'burn=0 的档位应是 low');
});

/* 390. burn=100 渲染成 "100.0"（5 个字符 —— .gt-session-score 的 3.1em 就是按它算的） */
testExtra('390 渲染 smoke burn=100 显示 100.0（5 个字符：3 位整数 + 小数点 + 1 位）', () => {
  const txt = sessScoreText(smokeResult && smokeResult.sessionsCapture, 'sess-burn-a');
  assert.strictEqual(txt, '100.0', 'burn=100 必须显示成 100.0，实际 ' + JSON.stringify(txt));
  assert.strictEqual(txt.length, 5, '100.0 必须正好 5 个字符，实际 ' + txt.length + ' 个：' + txt);
  assert.strictEqual(txt.indexOf('.'), 3, '小数点应在第 3 位（3 位整数），实际在第 ' + txt.indexOf('.') + ' 位');
  assert.strictEqual(X.burnLevel(100), 'high', 'burn=100 的档位应是 high');
  /* 源码断言（渲染快照量不到宽度，这条补的就是「放不放得下」）：
   * 分数格必须容得下 5 个字符 —— 定宽 3.1em + 不换行。把 flex-basis 改回 2.4em 或删掉
   * white-space:nowrap，"100.0" 就会溢出压到色条上，而上面几条渲染断言**不会**变红。 */
  assert.ok(src.includes('.gt-session-score { flex:0 0 3.1em;'),
    '.gt-session-score 的定宽不再是 3.1em（"100.0" 会放不下）');
  assert.ok(/\.gt-session-score \{[^}]*white-space:nowrap/.test(src),
    '.gt-session-score 丢了 white-space:nowrap（"100.0" 会被折行）');
});

/* ── 393~394 下拉框文案里的「哪些键没有独立信息」（v1.77.0）────────────────────
 * 背景：15 个排序键里 6 个被 scripts/audit-sort-keys.mjs 判成「没有独立信息」
 * （burn / records / toolCalls 共线，bytes 共线，callsPerTurn 共线，toolEvenness 覆盖低），
 * 但下拉框里 15 个选项长得一样重要 —— 用户切来切去，其实在看同一份列表。
 * pressure 的「压力（≈压缩次数）」是 v1.25.0 立的先例：**在文案里说明两个键同序**，
 * 不改渲染、不删选项（排序偏好存在 localStorage，删键是破坏性变更）。
 *
 * 这两条守的是「文案与实测结论一致」，依据是本机 200 个会话的「前 20 名 id 重叠」：
 *   burn       17/20 与 records      → 同序
 *   records    17/20 与 burn         → 同序
 *   toolCalls  16/20 与 burn         → 同序
 *   callsPerTurn 12/20 与 burn       → 过半数，但不是同一份列表 → 「部分同序」
 *   toolEvenness 8/20 与 userMessageShare → 没有同序对象；覆盖率 38% → 「六成空」
 *   bytes       4/20 与 burn         → **排行完全不同**。它与 records 的 ρ = 0.92 是
 *               「值共线」，不是「列表相同」：写「同序 X」会被上面这份实测直接推翻。
 *
 * 393 为什么既断语义记号又断逐字：只断记号（同序 / 独立 / 空）的话，把文案改回
 * 『燃烧分』仍可能被别的地方凑巧满足；只断逐字的话，换成另一个同样正确的措辞也会
 * 变红、逼人事后改测试。所以两层都断：逐字钉住当前这句，记号说明它凭什么这么写。
 */

/* 393 六个「没有独立信息」的键，下拉文案必须把这件事说出来 */
testExtra('393 六个无独立信息的键：下拉文案与审计结论一致（同序 / 独立 / 空）', () => {
  const zhOf = (k) => {
    const labelKey = X.SESSION_SORT_LABELS[k];
    assert.ok(labelKey, k + ' 缺少文案键');
    return X.STRINGS.zh[labelKey];
  };
  const enOf = (k) => X.STRINGS.en[X.SESSION_SORT_LABELS[k]];

  // ① 三个真同序的键：文案里要有「≈」，并逐字钉住。
  //    用「≈」而不是「同序」：实测前 20 名重叠是 18/20、18/20、15/20 —— 高度重合但不是一字不差，
  //    「同序」会说过头。三条里只有 records 的对象变过（原写「同序体积」= 与 bytes，
  //    实测 records~bytes 只有 4/20，撑不住；改成与 burn 18/20）。
  [
    { key: 'burn', zh: '燃烧分（≈记录数）', en: 'Burn score ≈ Records', ov: 18 },
    { key: 'records', zh: '记录数（≈燃烧分）', en: 'Records ≈ Burn score', ov: 18 },
    { key: 'toolCalls', zh: '工具调用（≈记录数）', en: 'Tool calls ≈ Records', ov: 15 },
  ].forEach(({ key, zh, en, ov }) => {
    assert.strictEqual(zhOf(key), zh, key + ' 的 zh 文案被改了（应为「' + zh + '」）: ' + zhOf(key));
    assert.strictEqual(enOf(key), en, key + ' 的 en 文案被改了（应为「' + en + '」）: ' + enOf(key));
    assert.ok(zhOf(key).indexOf('≈') >= 0, key + ' 的 zh 文案没说「≈」: ' + zhOf(key));
    assert.ok(enOf(key).indexOf('≈') >= 0 || /same/i.test(enOf(key)),
      key + ' 的 en 文案没提示同一份列表: ' + enOf(key));
    /* 只许写「≈」或「部分」，不许写「同序」—— 没有一个键的前 20 名是完全相同的
     * （最高的 burn~records 是 18/20）。这条防的是把「高度重合」写成「一样」。 */
    assert.strictEqual(zhOf(key).indexOf('同序'), -1,
      key + ' 的前 20 名并非完全相同（best ' + ov + '/20），不该写「同序」: ' + zhOf(key));
  });

  // ② bytes：排行独立 —— 只许说「独立 / own」，**绝不许说「同序 / same」**（实测 4/20）
  assert.strictEqual(zhOf('bytes'), '体积（排行独立）', 'bytes 的 zh 文案: ' + zhOf('bytes'));
  assert.strictEqual(enOf('bytes'), 'Size (own order)', 'bytes 的 en 文案: ' + enOf('bytes'));
  assert.ok(zhOf('bytes').indexOf('独立') >= 0, 'bytes 的 zh 文案没写「独立」: ' + zhOf('bytes'));
  assert.ok(/own/i.test(enOf('bytes')), 'bytes 的 en 文案没写 own: ' + enOf('bytes'));
  assert.strictEqual(zhOf('bytes').indexOf('同序'), -1,
    'bytes 与所有键的前 20 名重叠最高只有 4/20，绝不能写「同序」: ' + zhOf('bytes'));
  assert.strictEqual(/≈|\bsame\b/i.test(enOf('bytes')), false,
    'bytes 的 en 文案不许暗示同一份列表（ρ 0.92 是值共线，不是排行相同）: ' + enOf('bytes'));

  // ③ callsPerTurn：12/20 —— 过半数但不是同一份列表，只能写「部分」
  assert.strictEqual(zhOf('callsPerTurn'), '每轮调用（部分同序）', 'callsPerTurn 的 zh 文案: ' + zhOf('callsPerTurn'));
  assert.strictEqual(enOf('callsPerTurn'), 'Calls/turn (partly same)', 'callsPerTurn 的 en 文案: ' + enOf('callsPerTurn'));
  assert.ok(zhOf('callsPerTurn').indexOf('部分') >= 0, 'callsPerTurn 只重叠 12/20，必须写「部分」: ' + zhOf('callsPerTurn'));
  assert.ok(/partly/i.test(enOf('callsPerTurn')), 'callsPerTurn 的 en 文案没写 partly: ' + enOf('callsPerTurn'));

  // ④ toolEvenness：覆盖率 38% → 六成多是 null。描述事实，**不许写成「没用」**
  assert.strictEqual(zhOf('toolEvenness'), '工具均匀度（六成空）', 'toolEvenness 的 zh 文案: ' + zhOf('toolEvenness'));
  assert.strictEqual(enOf('toolEvenness'), 'Tool evenness (60% null)', 'toolEvenness 的 en 文案: ' + enOf('toolEvenness'));
  assert.ok(zhOf('toolEvenness').indexOf('空') >= 0, 'toolEvenness 的 zh 文案没写「空」: ' + zhOf('toolEvenness'));
  assert.ok(/null|sparse/i.test(enOf('toolEvenness')), 'toolEvenness 的 en 文案没写 null/sparse: ' + enOf('toolEvenness'));
  ['没用', '无用', '无意义', 'useless'].forEach((w) => {
    assert.strictEqual(String(zhOf('toolEvenness')).toLowerCase().indexOf(w), -1,
      'toolEvenness 不是「没用」，只是很多会话量不到 —— 文案出现「' + w + '」: ' + zhOf('toolEvenness'));
    assert.strictEqual(String(enOf('toolEvenness')).toLowerCase().indexOf(w), -1,
      'toolEvenness 的 en 文案出现「' + w + '」: ' + enOf('toolEvenness'));
  });

  // ⑤ 只改了文案：选项数、键名、文案键映射都不许动（删选项 = 破坏 localStorage 里的排序偏好）
  assert.strictEqual(X.SESSION_SORT_KEYS.length, 26, '排序键数变了: ' + X.SESSION_SORT_KEYS.join(','));
  assert.strictEqual(X.SESSION_SORT_LABELS.burn, 'sessionsSortBurn');
  assert.strictEqual(X.SESSION_SORT_LABELS.records, 'sessionsSortRecords');
  assert.strictEqual(X.SESSION_SORT_LABELS.toolCalls, 'sessionsSortToolCalls');
  assert.strictEqual(X.SESSION_SORT_LABELS.bytes, 'sessionsSortBytes');
  assert.strictEqual(X.SESSION_SORT_LABELS.callsPerTurn, 'sessionsSortCallsPerTurn');
  assert.strictEqual(X.SESSION_SORT_LABELS.toolEvenness, 'sessionsSortToolEvenness');
});

/* 394 通用尺子：**所有 20 个键**的文案都要短到不会把工具栏挤成两行（zh <= 12 / en <= 32）。
 * .gt-sessions-sort 是 max-width:100% + 按内容取自然宽（v1.55.1 起没有像素上限），
 * 过长的选项撑不破工具栏，只会被 .gt-sessions-bar 的 flex-wrap 兜成第二行 —— 换行是降级，不是想要的结果。
 * 228 / 283 / 291 只各盯一个键；v1.77.0 一次改了 6 个键的文案，如果只有个别键有尺子，
 * 剩下 9 个键谁超长也没人管。这条把 228 的尺子套到全表上 —— 只会更严，不会放松任何一条。
 * 这两条阈值仍是经验值（没有真实浏览器实测宽度）；真正数过字符的是 395。 */
testExtra('394 全部 26 个排序键的文案都要短到不会把工具栏挤成两行（zh<=12 / en<=32）', () => {
  assert.strictEqual(X.SESSION_SORT_KEYS.length, 26, '排序键数变了: ' + X.SESSION_SORT_KEYS.length);
  X.SESSION_SORT_KEYS.forEach((k) => {
    const labelKey = X.SESSION_SORT_LABELS[k];
    assert.ok(labelKey, k + ' 缺少文案键（下拉里会出现一行空白）');
    const zh = X.STRINGS.zh[labelKey];
    const en = X.STRINGS.en[labelKey];
    assert.strictEqual(typeof zh, 'string', 'zh 的 ' + labelKey + ' 不是字符串');
    assert.strictEqual(typeof en, 'string', 'en 的 ' + labelKey + ' 不是字符串');
    assert.ok(zh.trim().length > 0, 'zh 的 ' + labelKey + ' 是空串');
    assert.ok(en.trim().length > 0, 'en 的 ' + labelKey + ' 是空串');
    assert.ok(zh.length <= 12, k + ' 的 zh 文案超过 12 字（下拉框会变宽、把工具栏挤到换行）: ' + zh.length + ' 字 ' + zh);
    assert.ok(en.length <= 32, k + ' 的 en 文案超过 32 字符（下拉框会变宽、把工具栏挤到换行）: ' + en.length + ' 字符 ' + en);
  });
});

/* 395 真正数过字符的尺子（v1.78.0 补）：228 / 283 / 291 / 394 用的 zh<=12 / en<=32 都是经验值，
 * 而它们原来的理由写的是「旧像素上限放不下」—— 那个上限 v1.55.1 就删掉了，理由先于数字失效（历史见 355）。
 * 这条不再谈像素，只钉住「自己数出来的现状」：
 *   en 最长 25 字符 = `Density trend (direction)`（callDensityTrend）
 *   zh 最长 11 字符 = `每事件输入 token`（tokenInputPerEvent）
 * 两个数都是 2026-12-12 直接跑 client.js 数出来的，不是估算出来的 px。
 * 不编造「每个字符折多少 px」：每多一个字符，下拉框（width 取自然宽、max-width:100%）就更宽一点，
 * 最终由 .gt-sessions-bar 的 flex-wrap 兜成第二行 —— 换行不是错误，只是没人会主动想要。
 * 想把文案写长的人得先真的量一次、再改这两个数字，而不是让上限悄悄滑过去。 */

/** 395 的尺子：2026-12-12 在本仓库 client.js 上真数出来的当前最长（en 25 / zh 11）。
 *  改大 = 放松这条断言，得说清为什么；只为了让红变绿去改数字，等于把哨兵撤了。 */
const SORT_LABEL_MAX = { en: 25, zh: 11 };

testExtra('395 排序键文案的实测最长不许被顶破（en <= ' + SORT_LABEL_MAX.en + ' / zh <= ' + SORT_LABEL_MAX.zh + ' 字符）', () => {
  let zhMax = { len: 0, key: '' };
  let enMax = { len: 0, key: '' };
  X.SESSION_SORT_KEYS.forEach((k) => {
    const labelKey = X.SESSION_SORT_LABELS[k];
    const zh = X.STRINGS.zh[labelKey];
    const en = X.STRINGS.en[labelKey];
    assert.strictEqual(typeof zh, 'string', 'zh 的 ' + labelKey + ' 不是字符串');
    assert.strictEqual(typeof en, 'string', 'en 的 ' + labelKey + ' 不是字符串');
    if (zh.length > zhMax.len) zhMax = { len: zh.length, key: k };
    if (en.length > enMax.len) enMax = { len: en.length, key: k };
  });
  assert.ok(enMax.len <= SORT_LABEL_MAX.en,
    'en 最长排序文案变长了（' + enMax.key + ' ' + enMax.len + ' 字符 > 上限 ' + SORT_LABEL_MAX.en + '）—— 下拉框会更宽、把工具栏挤到换行');
  assert.ok(zhMax.len <= SORT_LABEL_MAX.zh,
    'zh 最长排序文案变长了（' + zhMax.key + ' ' + zhMax.len + ' 字 > 上限 ' + SORT_LABEL_MAX.zh + '）—— 下拉框会更宽、把工具栏挤到换行');
});

/* 396 第 16 个排序键 llmRetries（v1.79.0）的文案不判好坏。
 *
 * 这个键 = 会话文件里 llm/retry 事件的条数，即「这个会话被重试过几次」。
 * 本机 200 个会话实测：188 个是 0，前 10 名是 32 / 14 / 13 / 11 / 10 / 6 / 4 / 1 / 1 / 1。
 * 分布极度偏斜，但**重试多不等于会话有问题**：可能是网络抖动、被限流，也可能是超长任务
 * 被迫重来 —— 行上没有任何证据能支持「差 / 不稳定 / 失败率高」这种判断。
 *
 * 这条和 283 / 382 / 393 是同一把尺子（只描述事实、不判好坏），但它守的是一个新键，
 * 所以单独一条：把禁忌词钉成表，谁把文案改成评价性说法，谁就红。
 * 中英各查一遍（en 用小写化后的子串查，避免大小写漏网）。 */
testExtra('396 llmRetries 文案只描述重试次数、中英都不出现评价词', () => {
  const labelKey = X.SESSION_SORT_LABELS.llmRetries;
  assert.strictEqual(labelKey, 'sessionsSortLlmRetries',
    'llmRetries 的文案键被改了（278 / 279 靠它把下拉选项接到 STRINGS）: ' + labelKey);
  const zh = X.STRINGS.zh[labelKey];
  const en = X.STRINGS.en[labelKey];
  assert.strictEqual(typeof zh, 'string', 'zh 的 ' + labelKey + ' 不是字符串');
  assert.strictEqual(typeof en, 'string', 'en 的 ' + labelKey + ' 不是字符串');
  // 必须点明量的是什么：文案退化成空壳或换个词（「尝试」「轮次」）也算没接上
  assert.ok(zh.indexOf('重试') >= 0, 'zh 文案应写明量的是「重试」: ' + zh);
  assert.ok(/retr/i.test(en), 'en 文案应写明量的是 retry: ' + en);
  // 评价性词汇表：出现任一个就是「替用户下判断」
  const bannedZh = ['稳定', '可靠', '失败', '错误', '质量', '差', '坏', '风险', '弱'];
  const bannedEn = ['stab', 'relia', 'fail', 'error', 'quality', 'bad', 'worst', 'brittle', 'risk'];
  bannedZh.forEach((w) => {
    assert.strictEqual(zh.indexOf(w), -1,
      'zh 文案出现评价词「' + w + '」（重试多不代表会话差）: ' + zh);
  });
  bannedEn.forEach((w) => {
    assert.strictEqual(en.toLowerCase().indexOf(w), -1,
      'en 文案出现评价词「' + w + '」: ' + en);
  });
  // 反向自检：这张表真的抓得住典型改写 —— 否则「禁忌词表」本身成了摆设
  const trap = '重试失败率';
  assert.ok(bannedZh.some((w) => trap.indexOf(w) >= 0),
    '禁忌词表必须能抓住「' + trap + '」这种评价性改写');
});

/* 397 第 17 个排序键 jobDurationMs（v1.80.0）的文案只描述后台任务的总耗时，不判好坏。
 *
 * 这个键 = 该会话所有 job/settled 事件的 finishedAt − startedAt 之和（毫秒），
 * 即「这个会话里后台任务（bash / pwsh）一共跑了多久」。
 * 本机 200 个会话实测：全部有值（null 0 个），200 个值互不相同；
 * 前 10 名（秒）37041 / 20732 / 20422 / 18032 / 12397 / 6807 / 2135 / 1013 / 935 / 917 ——
 * 最大值 37041 秒 ≈ 10.3 小时，是真的在跑长任务，不是异常数据。
 *
 * 所以文案只能描述时长：跑得久可能正是在做长任务，也可能只是在等外部资源，
 * 行上没有任何证据能支持「慢 / 拖沓 / 低效 / 性能差」这种判断 —— 把禁忌词钉成表，
 * 谁把文案改成评价性说法，谁就红。中英各查一遍（en 用小写化后的子串查，避免大小写漏网）。
 * 长度尺子归 395（zh <= 11 / en <= 25），这条只管「别下判断」。
 */
testExtra('397 jobDurationMs 文案只描述后台任务总耗时、中英都不出现评价词', () => {
  const labelKey = X.SESSION_SORT_LABELS.jobDurationMs;
  assert.strictEqual(labelKey, 'sessionsSortJobDurationMs',
    'jobDurationMs 的文案键被改了（278 / 279 靠它把下拉选项接到 STRINGS）: ' + labelKey);
  const zh = X.STRINGS.zh[labelKey];
  const en = X.STRINGS.en[labelKey];
  assert.strictEqual(typeof zh, 'string', 'zh 的 ' + labelKey + ' 不是字符串');
  assert.strictEqual(typeof en, 'string', 'en 的 ' + labelKey + ' 不是字符串');
  // 必须点明量的是「时长」：退化成空壳、或换个量（任务数 / 次数）也算没接上
  assert.ok(zh.indexOf('耗时') >= 0 || zh.indexOf('时长') >= 0,
    'zh 文案应写明量的是耗时 / 时长: ' + zh);
  assert.ok(/duration|elapsed|\btime\b/i.test(en), 'en 文案应写明量的是 duration: ' + en);
  // 评价性词汇表：出现任一个就是「替用户下判断」
  const bannedZh = ['慢', '拖沓', '低效', '性能', '耗时高', '卡顿', '差', '坏', '瓶颈'];
  const bannedEn = ['slow', 'slowest', 'inefficient', 'performance', 'bad', 'worst', 'lag', 'stall', 'bottleneck'];
  bannedZh.forEach((w) => {
    assert.strictEqual(zh.indexOf(w), -1,
      'zh 文案出现评价词「' + w + '」（跑得久不代表会话慢 / 差）: ' + zh);
  });
  bannedEn.forEach((w) => {
    assert.strictEqual(en.toLowerCase().indexOf(w), -1,
      'en 文案出现评价词「' + w + '」: ' + en);
  });
  // 反向自检：这张表真的抓得住典型改写 —— 否则「禁忌词表」本身成了摆设
  const trapZh = '后台任务耗时高';
  assert.ok(bannedZh.some((w) => trapZh.indexOf(w) >= 0),
    '禁忌词表必须能抓住「' + trapZh + '」这种评价性改写');
  const trapEn = 'Slow job duration';
  assert.ok(bannedEn.some((w) => trapEn.toLowerCase().indexOf(w) >= 0),
    'en 禁忌词表必须能抓住「' + trapEn + '」这种评价性改写');
});

/* ── 398~399 第 18 个排序键 toolFailRatio（v1.82.0）────────────────────────────
 * 这个键 = isError 的 tool/result 条数 ÷ tool/result 总条数（0–1，Host 侧已舍到 4 位小数）。
 * 本机 200 个真实会话实测：非 null 155（其中 =0 的 87 个）、null 45；前 10 名
 * 0.0735 / 0.0682 / 0.0632 / 0.0625 / 0.0571 / 0.0566 / 0.0556 / 0.0526 / 0.0508 / 0.0500。
 * 两件事必须同时站住：
 *   · 文案只说比例、不判好坏 —— 失败多可能正是在试错、在探路，行上没有任何证据支持
 *     「差 / 质量低 / 不可靠」这种判断；
 *   · **数值很小**（最大 0.0735），格式化不许把它吃掉 —— 1 位小数会变成 0.1、截成整数就是 0，
 *     而 0 在这个键里有专门含义（有 result、一条都没失败），两者绝不能混成同一格。
 */

/* 398 文案不判好坏（禁忌词表 + 反向自检） */
testExtra('398 toolFailRatio 文案只描述失败比例、中英都不出现评价词', () => {
  const labelKey = X.SESSION_SORT_LABELS.toolFailRatio;
  assert.strictEqual(labelKey, 'sessionsSortToolFailRatio',
    'toolFailRatio 的文案键被改了（278 / 279 靠它把下拉选项接到 STRINGS）: ' + labelKey);
  const zh = X.STRINGS.zh[labelKey];
  const en = X.STRINGS.en[labelKey];
  assert.strictEqual(typeof zh, 'string', 'zh 的 ' + labelKey + ' 不是字符串');
  assert.strictEqual(typeof en, 'string', 'en 的 ' + labelKey + ' 不是字符串');
  // 必须点明量的是「失败率」：退化成空壳、或换个量（重试 / 错误数）也算没接上
  assert.ok(zh.indexOf('失败率') >= 0, 'zh 文案应写明量的是失败率: ' + zh);
  assert.ok(/fail/i.test(en) && /rate/i.test(en), 'en 文案应写明 fail rate: ' + en);
  /* 评价性词汇表：出现任一个就是「替用户下判断」。
   * ⚠️ 表里**不许**放「失败 / fail」：那是指标名本身（量什么 ≠ 怎么评价它）。 */
  const bannedZh = ['质量', '健康', '可靠', '糟糕', '好坏', '优劣', '风险', '差'];
  const bannedEn = ['quality', 'health', 'reliable', 'unreliable', 'bad', 'worst', 'good', 'stable', 'brittle'];
  assert.strictEqual(bannedZh.indexOf('失败'), -1, '「失败」是指标名，不能进禁忌表');
  const zhAll = [zh, X.STRINGS.zh.sessionsValueToolFailRatio, X.STRINGS.zh.sessionsValueToolFailRatioNote].join(' ');
  const enAll = [en, X.STRINGS.en.sessionsValueToolFailRatio, X.STRINGS.en.sessionsValueToolFailRatioNote].join(' ');
  bannedZh.forEach((w) => {
    assert.strictEqual(zhAll.indexOf(w), -1, 'zh 文案出现评价词「' + w + '」（失败多可能正是在试错）: ' + zhAll);
  });
  bannedEn.forEach((w) => {
    assert.strictEqual(enAll.toLowerCase().indexOf(w), -1, 'en 文案出现评价词「' + w + '」: ' + enAll);
  });
  // 值格文案与悬停说明都得在（缺一个就是「能排、看不见值」的第四次）
  assert.ok(typeof X.STRINGS.zh.sessionsValueToolFailRatio === 'string', '缺 zh 值格文案');
  assert.strictEqual(X.SESSION_SORT_VALUE_NOTES.toolFailRatio, 'sessionsValueToolFailRatioNote',
    '值格的悬停说明键被改了');
  ['zh', 'en'].forEach((lang) => {
    assert.ok(typeof X.STRINGS[lang][X.SESSION_SORT_VALUE_NOTES.toolFailRatio] === 'string',
      lang + ' 的悬停说明为空');
  });
  // 反向自检：这张表真的抓得住典型改写 —— 否则「禁忌词表」本身成了摆设
  const trapZh = '工具质量评分';
  const trapEn = 'Tool call health score';
  assert.ok(bannedZh.some((w) => trapZh.indexOf(w) >= 0), '禁忌词表必须能抓住「' + trapZh + '」');
  assert.ok(bannedEn.some((w) => trapEn.toLowerCase().indexOf(w) >= 0), 'en 禁忌词表必须能抓住「' + trapEn + '」');
});

/** 从会话视图的渲染快照里取某一行的值格文本（.gt-session-sortval）；没有值格返回 null。 */
function sessSortValText(cap, id) {
  assert.ok(cap, 'smoke 未渲染会话视图');
  const row = cap.nodes.find((n) => n.props && n.props['data-session'] === id);
  assert.ok(row, '会话行没画出来：' + id);
  const kids = Array.isArray(row.props.children) ? row.props.children : [row.props.children];
  const cell = kids.find((c) => c && c.props && c.props.className === 'gt-session-sortval');
  return cell ? cell.props.children : null;
}

/* 399 值格精度：**这一条是本键的重点** —— 0.0735 上屏时不许变成 0.1 或 0 */
testExtra('399 值格 toolFailRatio：4 位小数补零，0.0735 上屏不被压成 0.1 / 0', () => {
  // ① 纯函数：4 位小数、补零（0.05 → 0.0500，不是 0.5、也不是 0.05）
  assert.strictEqual(X.toolFailRatioText(0.0735, 'zh'), '工具失败率 0.0735');
  assert.strictEqual(X.toolFailRatioText(0.0682, 'zh'), '工具失败率 0.0682');
  assert.strictEqual(X.toolFailRatioText(0.05, 'zh'), '工具失败率 0.0500', '补零到 4 位：一列数字小数点对齐');
  assert.strictEqual(X.toolFailRatioText(0, 'zh'), '工具失败率 0.0000', '0 是真实观测（有 result、一条都没失败），必须上屏');
  assert.strictEqual(X.toolFailRatioText(1, 'zh'), '工具失败率 1.0000');
  assert.strictEqual(X.toolFailRatioText(0.0735, 'en'), 'tool fail rate 0.0735');
  assert.strictEqual(X.toolFailRatioText(0.0735), '工具失败率 0.0735', 'lang 缺省应回落 zh');
  // ② 关键反面：不许退化成 1 位 / 2 位 / 整数（0.0735 → 0.1 / 0.07 / 0）
  const shown = X.toolFailRatioText(0.0735, 'zh');
  ['工具失败率 0.1', '工具失败率 0.07', '工具失败率 0', '工具失败率 0.0'].forEach((bad) => {
    assert.notStrictEqual(shown, bad, '0.0735 被格式化吃掉了 → ' + bad + '（分辨率全在第 3–4 位）');
  });
  assert.ok(shown.indexOf('0.0735') >= 0, '必须能看见 0.0735，实际 ' + shown);
  // ③ 机制函数走同一条格式化（改了 toolFailRatioText 忘改分支、或反之，立刻红）
  assert.strictEqual(X.sessionSortKeyValueText({ id: 'x', toolFailRatio: 0.0735 }, 'toolFailRatio', 'zh'),
    '工具失败率 0.0735');
  assert.strictEqual(X.sessionSortKeyValueText({ id: 'x', toolFailRatio: 0 }, 'toolFailRatio', 'zh'),
    '工具失败率 0.0000');
  // ④ 坏值 → 空串（整格不渲染）：Host 算不出来给的是 null，绝不许画成 0
  [null, undefined, NaN, Infinity, -Infinity, '0.0735', '', {}, [], -0.0001, 1.2].forEach((v) => {
    assert.strictEqual(X.toolFailRatioText(v, 'zh'), '', '坏值应为空串（没量到）：' + String(v));
  });
  // ⑤ 端到端：真渲染出来的那一格就是 0.0735（不是 0.1、也不是 0）
  const cap = smokeResult && smokeResult.sessionsToolFailCapture;
  assert.ok(cap, '缺少排序键=toolFailRatio 的会话视图渲染捕获');
  const maxCell = sessSortValText(cap, 'sess-fail-max');
  assert.strictEqual(typeof maxCell, 'string', '0.0735 的那一行应有值格，实际 ' + typeof maxCell);
  assert.strictEqual(maxCell, '工具失败率 0.0735', '上屏文本必须保住 4 位，实际 ' + JSON.stringify(maxCell));
  assert.strictEqual(String(maxCell).indexOf('0.1'), -1, '上屏成了 0.1（1 位小数把 0.0735 吃掉了）');
  assert.notStrictEqual(maxCell, '工具失败率 0', '上屏成了 0（截成整数会吃掉整列）');
  assert.strictEqual(maxCell.length, '工具失败率 0.0735'.length, '字符数与 4 位口径不一致');
  // 0（量到了、一条都没失败）必须出格；null（没量到）整格不存在
  assert.strictEqual(sessSortValText(cap, 'sess-fail-zero'), '工具失败率 0.0000', '真实 0 也必须出格');
  assert.strictEqual(sessSortValText(cap, 'sess-fail-null'), null, 'null 不许出格（不画「—」也不画 0）');
  // 值格必须挂在 data-sortval 上，否则趋势格不让位 —— 那就变成「加一格」而不是「换一格」
  const rowMax = cap.nodes.find((n) => n.props && n.props['data-session'] === 'sess-fail-max');
  assert.strictEqual(rowMax.props['data-sortval'], 'toolFailRatio', '行上缺 data-sortval 接线');
  // ⑥ 回归：它真的是排序键，且列表最后一个键仍是 callGapCv（373 号用例的现场锚点）
  assert.strictEqual(X.isSessionSortKey('toolFailRatio'), true, 'isSessionSortKey 拒了它（onChange 会打回 burn）');
  assert.strictEqual(X.SESSION_SORT_KEYS[X.SESSION_SORT_KEYS.length - 1], 'callGapCv',
    '列表最后一个键必须仍是 callGapCv');
});


/* ===== 400–402 哪些行没统计（v1.83.0）= stata 类缺陷：真 0 与「没算」长得一样 =====
 * /sessions 只有 8 秒解压预算，会话 p50=372KB / p90=738KB / 前 200 名合计 538MB —— 预算必然不够。
 * 超预算的行统计字段一律 null（Host 绝不伪造 0，这是对的），但界面此前只留空白 / 「—」，
 * 用户分不清「这个会话真的 0 次工具调用」和「没扫到，不知道」。
 * Host 现在给行级 statsReady（布尔）与响应级 statsMissing（整数）—— 下面三条把它们钉死。 */

/** 取某一行的值格（gt-session-meta）：缺行直接抛，断言不许空转。 */
function sessMetaOf(cap, id) {
  assert.ok(cap, '缺少会话视图渲染捕获');
  const row = cap.nodes.find((n) => n.props && n.props['data-session'] === id);
  assert.ok(row, '会话行没画出来：' + id);
  const kids = Array.isArray(row.props.children) ? row.props.children : [row.props.children];
  const meta = kids.find((c) => c && c.props && c.props.className === 'gt-session-meta');
  assert.ok(meta, id + ' 缺少值格（gt-session-meta）');
  return { row: row, meta: meta, text: String(meta.props.children) };
}

/* 400 行级：statsReady=false → 值格是「—」占位（不是 0、也不是空白），并带未统计标记 */
testExtra('400 statsReady=false 的行值格是「—」占位（不是 0、不是空白），且带未统计标记', () => {
  // ① 纯函数：Host 说没算 → 占位；哪怕字段里混进了数字也不当真（不把「没算」伪装成观测值）
  assert.deepEqual(X.sessStatCell({ statsReady: false }, null), { text: '—', missing: true });
  assert.deepEqual(X.sessStatCell({ statsReady: false }, 0), { text: '—', missing: true },
    'statsReady=false 的行哪怕字段里是 0 也不许当真（Host 已声明这一行没算）');
  assert.deepEqual(X.sessStatCell({ statsReady: false }, 21), { text: '—', missing: true });
  // ② 老 Host 没有 statsReady：退回逐字段判据，行为与升级前逐字一致
  assert.deepEqual(X.sessStatCell({}, null), { text: '—', missing: true });
  assert.deepEqual(X.sessStatCell({}, 0), { text: '0', missing: false }, '老 Host 的 0 仍是真 0');
  assert.deepEqual(X.sessStatCell(null, null), { text: '—', missing: true });
  assert.deepEqual(X.sessStatCell(undefined, 5), { text: '5', missing: false });
  // ③ 标记只认布尔 false（"false" / 0 / null 都不算「没算」）
  assert.strictEqual(X.sessStatsNotMeasured({ statsReady: false }), true);
  assert.strictEqual(X.sessStatsNotMeasured({ statsReady: true }), false);
  assert.strictEqual(X.sessStatsNotMeasured({}), false);
  assert.strictEqual(X.sessStatsNotMeasured({ statsReady: 'false' }), false, '坏形状不当真');
  assert.strictEqual(X.sessStatsNotMeasured(null), false);
  // ④ 端到端：渲染出来的那一格就是「—」，不是 0、也不是空白
  const cap = smokeResult && smokeResult.sessionsStatsCapture;
  const m = sessMetaOf(cap, 'sess-stats-missing');
  assert.strictEqual(m.text, '记录 — · 压缩 — · 工具 —',
    '未统计的行应显示占位，实际 ' + JSON.stringify(m.text));
  assert.strictEqual(m.text.indexOf('0'), -1, '未统计的行被画出了 0：' + m.text);
  assert.ok(m.text.trim().length > 0, '未统计的行是空白（用户看不出发生了什么）');
  assert.strictEqual(m.row.props['data-stats'], 'missing', '行上缺 data-stats="missing"');
  assert.strictEqual(m.meta.props['data-stats'], 'missing', '值格上缺 data-stats="missing"');
  assert.ok(typeof m.meta.props.title === 'string' && m.meta.props.title.indexOf('未统计') >= 0,
    '值格缺「未统计」的解释：' + JSON.stringify(m.meta.props.title));
  assert.strictEqual(X.SESS_STAT_PLACEHOLDER, '—', '占位符被改成别的了（不是现有视觉语言）');
});

/* 401 行级：statsReady=true 且值 0 → 真实 0 上屏（不是占位）。与 400 合起来钉的就是本缺陷 */
testExtra('401 statsReady=true 且值为 0 的行渲染出真实的 0（不是占位）', () => {
  assert.deepEqual(X.sessStatCell({ statsReady: true }, 0), { text: '0', missing: false },
    '真 0 必须是 "0"，不是占位');
  assert.deepEqual(X.sessStatCell({ statsReady: true }, 21), { text: '21', missing: false });
  const cap = smokeResult && smokeResult.sessionsStatsCapture;
  const m = sessMetaOf(cap, 'sess-stats-real-zero');
  assert.strictEqual(m.text, '记录 21 · 压缩 0 · 工具 0', '真 0 应上屏，实际 ' + JSON.stringify(m.text));
  assert.strictEqual(m.text.indexOf('—'), -1, '真 0 的行冒出了占位符：' + m.text);
  assert.strictEqual(m.row.props['data-stats'], undefined, '真 0 的行不该带未统计标记');
  assert.strictEqual(m.meta.props['data-stats'], undefined);
  assert.ok(m.text.indexOf('工具 0') >= 0, '「0 次工具调用」必须看得见');
  // 两者必须长得不一样 —— 这正是本缺陷的核心
  const miss = sessMetaOf(cap, 'sess-stats-missing');
  assert.notStrictEqual(m.text, miss.text, '「真 0」与「没算」渲染成了同一串文本（缺陷未修）');
});

/* 402 响应级：statsMissing>0 才出「N 行未统计」，文案只描述不判好坏，且复用现有说明条 */
testExtra('402 响应级 statsMissing>0 才出「N 行未统计」说明，中英都不判好坏且复用现有说明条', () => {
  // ① 判据：只认整数且 > 0；缺失 / 0 / 坏形状一律不解释（不替 Host 编数字）
  const zh = X.sessionsStatsMissingNote({ statsMissing: 3 }, 'zh');
  assert.ok(zh.indexOf('3') >= 0, '中文没带行数: ' + zh);
  assert.ok(zh.indexOf('未统计') >= 0, '中文没说「未统计」: ' + zh);
  assert.ok(zh.indexOf('不是 0') >= 0, '中文要说清占位不是 0: ' + zh);
  const en = X.sessionsStatsMissingNote({ statsMissing: 3 }, 'en');
  assert.ok(en.indexOf('3') >= 0 && /not measured/i.test(en), 'en 文案不对: ' + en);
  assert.strictEqual(X.sessionsStatsMissingNote({ statsMissing: 3 }),
    X.sessionsStatsMissingNote({ statsMissing: 3 }, 'zh'), 'lang 缺省应回落 zh');
  [0, -1, null, undefined, '3', NaN, Infinity, {}].forEach((v) => {
    assert.strictEqual(X.sessionsStatsMissingNote({ statsMissing: v }, 'zh'), '',
      '坏形状 / 0 不该出说明：' + String(v));
  });
  assert.strictEqual(X.sessionsStatsMissingNote(null, 'zh'), '');
  assert.strictEqual(X.sessionsStatsMissingNote({}, 'zh'), '');
  // ② 中英双语文案齐备、都只描述不判好坏
  ['zh', 'en'].forEach((lg) => {
    ['sessionsStatsMissing', 'sessionsStatsMissingRow'].forEach((key) => {
      const s = X.STRINGS[lg][key];
      assert.ok(typeof s === 'string' && s.trim().length > 0, lg + ' 缺 ' + key);
    });
    assert.ok(X.STRINGS[lg].sessionsStatsMissing.indexOf('{n}') >= 0, lg + ' 的说明缺 {n}');
  });
  const badZh = /失败|错误|损坏|异常|坏掉/;
  const badEn = /failed|failure|error|corrupt|broken|damaged/i;
  assert.strictEqual(badZh.test(X.STRINGS.zh.sessionsStatsMissing), false,
    'zh 说明在判好坏: ' + X.STRINGS.zh.sessionsStatsMissing);
  assert.strictEqual(badEn.test(X.STRINGS.en.sessionsStatsMissing), false,
    'en 说明在判好坏: ' + X.STRINGS.en.sessionsStatsMissing);
  assert.strictEqual(badZh.test(X.STRINGS.zh.sessionsStatsMissingRow), false,
    'zh 行级解释在判好坏: ' + X.STRINGS.zh.sessionsStatsMissingRow);
  assert.strictEqual(badEn.test(X.STRINGS.en.sessionsStatsMissingRow), false,
    'en 行级解释在判好坏: ' + X.STRINGS.en.sessionsStatsMissingRow);
  // ③ 构建入口：复用现有 .gt-sessions-note（灰字说明），空串 → 整条不出现
  const stub = (type, props, ...kids) => ({ type: type, props: Object.assign({}, props, { children: kids.length === 1 ? kids[0] : kids }) });
  const el = X.sessionsStatsMissingRow(stub, zh);
  assert.ok(el, '有行数时没产出说明条');
  assert.strictEqual(el.props['data-gt'], 'sessions-stats-missing');
  assert.strictEqual(el.props.className, 'gt-sessions-note',
    '没复用现有说明条样式（发明了新视觉语言）');
  assert.strictEqual(el.props.role, 'status');
  assert.strictEqual(el.props.children, zh);
  assert.strictEqual(X.sessionsStatsMissingRow(stub, ''), null, '空串必须整条不出现');
  assert.strictEqual(X.sessionsStatsMissingRow(stub, null), null);
  assert.strictEqual(X.sessionsStatsMissingRow(stub, undefined), null);
  // ④ 接线：渲染处打同一个函数 / 同一个文本；statsMissing 真的存进 sessInfo；预算说明让位
  assert.ok(src.indexOf('sessionsStatsMissingRow(h, sessStatsNoteText)') >= 0,
    '说明条没有接进渲染（纯函数再好也不上屏）');
  assert.ok(/const sessStatsNoteText = sessionsStatsMissingNote\(sessInfo, lang\);/.test(src),
    '说明条的判据不是 statsMissing');
  assert.ok(/statsMissing: data\.statsMissing/.test(src), 'statsMissing 没从响应里存下来');
  assert.ok(/const sessBudgetText = sessStatsNoteText[\s\S]{0,120}sessionBudgetNote\(sessInfo, sessBurnNullCount, lang\);/.test(src),
    '新 Host 上预算说明没有让位（同一件事会说两遍）');
});

/* 403 incomplete=true：预览横幅/树区上真的多出一句「本次只读到部分记录」，中英成对且只描述 */
testExtra('403 incomplete=true 时预览说明多出「本次只读到部分记录」，分页那句不丢、中英都不判好坏', () => {
  // Host 因为预算超时只给出了其中两条：截断（分页）与不完全（数据本身）同时成立
  const inc = { id: 'session-inc', status: 'ok', nodes: [{ seq: 2 }, { seq: 3 }], truncated: true, hasMore: true, incomplete: true };
  const zh = X.previewNoteText(inc, 'zh');
  const en = X.previewNoteText(inc, 'en');
  // ① 两件事都要在：先说看得见的范围（只加载了最近的 N 条），再说数据本身的缺口（不完全）
  assert.ok(zh.indexOf(X.t('zh', 'previewLimited', { n: 2 })) === 0, 'zh 丢了「只加载了最近的 N 条」: ' + zh);
  assert.ok(zh.indexOf(X.STRINGS.zh.previewIncomplete) > 0, 'zh 没带「本次只读到部分记录」: ' + zh);
  assert.ok(en.indexOf(X.t('en', 'previewLimited', { n: 2 })) === 0, 'en 丢了「only the latest N」: ' + en);
  assert.ok(en.indexOf(X.STRINGS.en.previewIncomplete) > 0, 'en 没带「only part of the records」: ' + en);
  // ② 没有截断但数据不全（Host 只给了这几条、也没说还有更早的）也照样要说明
  const incOnly = { id: 'session-inc', status: 'ok', nodes: [{ seq: 9 }], truncated: false, hasMore: false, incomplete: true };
  assert.strictEqual(X.previewNoteText(incOnly, 'zh'), X.STRINGS.zh.previewIncomplete,
    '只有 incomplete 时说明条应正好是那句');
  // ③ lang 缺省回落 zh（与其它预览文案同一规矩）
  assert.strictEqual(X.previewNoteText(inc), X.previewNoteText(inc, 'zh'));
  // ④ 只描述、不判好坏：禁用词一个都不许出现
  const badZh = /失败|错误|损坏|糟糕/;
  const badEn = /failed|failure|error|broken|bad/i;
  ['previewIncomplete', 'previewIncompleteEmpty', 'previewIncompleteTitle', 'previewIncompletePage', 'historyIncomplete'].forEach((key) => {
    assert.strictEqual(badZh.test(X.STRINGS.zh[key]), false, 'zh 文案在判好坏（' + key + '）: ' + X.STRINGS.zh[key]);
    assert.strictEqual(badEn.test(X.STRINGS.en[key]), false, 'en 文案在判好坏（' + key + '）: ' + X.STRINGS.en[key]);
    // 长度参照现有提示：一条横幅的量级，不能写成一整段
    assert.ok(X.STRINGS.zh[key].length <= 40, 'zh 文案过长（' + key + '）: ' + X.STRINGS.zh[key].length);
    assert.ok(X.STRINGS.en[key].length <= 130, 'en 文案过长（' + key + '）: ' + X.STRINGS.en[key].length);
  });
});

/* 404 最坏一格：nodes:0 + incomplete=true 是「这次没读出来」，不是「这个会话没有记录」 */
testExtra('404 nodes:0 + incomplete=true 说「这次没读出来」，绝不落到「没有记录 / 被修剪掉」那句', () => {
  const emptyInc = { id: 'session-empty-inc', status: 'empty', nodes: [], incomplete: true };
  const zh = X.previewNoteText(emptyInc, 'zh');
  const en = X.previewNoteText(emptyInc, 'en');
  assert.strictEqual(zh, X.STRINGS.zh.previewIncompleteEmpty);
  assert.strictEqual(en, X.STRINGS.en.previewIncompleteEmpty);
  assert.notStrictEqual(zh, X.STRINGS.zh.previewEmpty,
    '空树 + 数据不全被说成了「历史已被压缩修剪掉」—— 有 2.8 万条但一条没读出来时这就是假话');
  // 标题与说明同源：两边都必须切到「这次没读出」这一组，不能一个说没读出、一个说被修剪掉
  assert.strictEqual(X.previewEmptyTitleKey(emptyInc), 'previewIncompleteTitle');
  assert.notStrictEqual(X.previewEmptyTitleKey(emptyInc), 'previewEmptyTitle');
  assert.notStrictEqual(X.STRINGS.zh.previewIncompleteTitle, X.STRINGS.zh.previewEmptyTitle);
  // 真的没有记录（incomplete=false）仍然说原句 —— 新说法不能把「空会话」也一起改掉
  const emptyDone = { id: 'session-empty-done', status: 'empty', nodes: [], incomplete: false };
  assert.strictEqual(X.previewNoteText(emptyDone, 'zh'), X.STRINGS.zh.previewEmpty);
  assert.strictEqual(X.previewNoteText(emptyDone, 'en'), X.STRINGS.en.previewEmpty);
  assert.strictEqual(X.previewEmptyTitleKey(emptyDone), 'previewEmptyTitle');
  // 翻页同一格：这一页 0 条 + incomplete 是「没读出来」，不是「已经到底」
  const paged = { sid: 'session-empty-inc', nodes: [], next: null, more: false, loading: false, dead: true, reason: 'incomplete' };
  const pageNote = X.previewPageNoteText(paged, 'zh');
  assert.strictEqual(pageNote, X.STRINGS.zh.previewIncompletePage);
  assert.notStrictEqual(pageNote, X.STRINGS.zh.previewPageStuck,
    '这一页没读出来被说成了「没有更早的记录了（已经到底）」');
  // 老理由不受影响：「到底」还是原来那句
  assert.strictEqual(X.previewPageNoteText({ sid: 's', dead: true, reason: 'no-growth' }, 'zh'), X.STRINGS.zh.previewPageStuck);
});

/* 405 向后兼容（本切片最重要的一条）：老 Host 没有 incomplete 这个键 → 一句新文案都不出现 */
testExtra('405 老 Host 缺失 incomplete：预览说明/空树标题/说明条逐字回到升级前，一句新文案都不出现', () => {
  // ① ok + 截断：逐字仍是「只加载了最近的 N 条」
  const okLegacy = { id: 'session-legacy', status: 'ok', nodes: [{ seq: 1 }, { seq: 2 }], truncated: true, hasMore: true };
  assert.strictEqual(X.previewNoteText(okLegacy, 'zh'), X.t('zh', 'previewLimited', { n: 2 }));
  assert.strictEqual(X.previewNoteText(okLegacy, 'en'), X.t('en', 'previewLimited', { n: 2 }));
  // ② 空树：仍是「历史已被压缩修剪掉，读不到事件」+ 原标题
  const emptyLegacy = { id: 'session-legacy', status: 'empty', nodes: [] };
  assert.strictEqual(X.previewNoteText(emptyLegacy, 'zh'), X.STRINGS.zh.previewEmpty);
  assert.strictEqual(X.previewEmptyTitleKey(emptyLegacy), 'previewEmptyTitle');
  assert.strictEqual(X.previewEmptyTitleKey(emptyLegacy), X.previewEmptyTitleKey({ id: 'x', status: 'empty', nodes: [], incomplete: false }));
  // ③ 坏形状（字符串 / 数字 / 对象 / null）都不算 true —— 只认布尔 true，不然会出现假警报
  ['true', 1, {}, [], null, 0].forEach((v) => {
    const p = { id: 'session-legacy', status: 'empty', nodes: [], incomplete: v };
    assert.strictEqual(X.previewNoteText(p, 'zh'), X.STRINGS.zh.previewEmpty, '坏形状触发了新文案: ' + String(v));
    assert.strictEqual(X.previewEmptyTitleKey(p), 'previewEmptyTitle', '坏形状触发了新标题: ' + String(v));
    const okp = { id: 'session-legacy', status: 'ok', nodes: [{ seq: 1 }], truncated: true, hasMore: true, incomplete: v };
    assert.strictEqual(X.previewNoteText(okp, 'zh'), X.t('zh', 'previewLimited', { n: 1 }), '坏形状触发了新文案: ' + String(v));
  });
  // ④ 说明条（当前会话）：没有 incomplete / false / null 三种输入产出完全相同（都是 null = 不占位）
  const ctxBase = { compactions: 0, history: null, nodes: 0, heavy: false };
  assert.strictEqual(X.historyHint(ctxBase, 'zh'), null);
  [undefined, false, null, 0, 'true', {}].forEach((v) => {
    assert.strictEqual(X.historyHint(Object.assign({}, ctxBase, { incomplete: v }), 'zh'), null,
      '老 Host / 坏形状不该冒出说明条: ' + String(v));
  });
  // ⑤ 现有说明条的判据一点没变：重会话降档那句逐字相同
  const heavyCtx = { compactions: 0, history: null, nodes: X.HEAVY_NODES + 1 };
  assert.strictEqual(X.historyHint(heavyCtx, 'zh').text,
    X.t('zh', 'historyHeavy', { nodes: X.HEAVY_NODES + 1, rows: X.HEAVY_MAX_ROWS }));
  // ⑥ 翻页的其它老理由不变：degraded / unsupported / no-seq 各走原句
  assert.strictEqual(X.previewPageNoteText({ dead: true, reason: 'degraded' }, 'zh'), X.STRINGS.zh.previewDegraded);
  assert.strictEqual(X.previewPageNoteText({ dead: true, reason: 'unsupported' }, 'zh'), X.STRINGS.zh.previewNoFetch);
  assert.strictEqual(X.previewPageNoteText({ dead: true, reason: 'no-seq' }, 'zh'), X.STRINGS.zh.previewPageStuck);
});

/* 406 当前会话的磁盘历史：incomplete=true 由现有 .gt-history-hint 说明条说，不另造视觉语言 */
testExtra('406 当前会话磁盘历史 incomplete=true → 现有说明条说「本次只读到部分记录」，优先级在降档之前', () => {
  const hint = X.historyHint({ compactions: 0, history: null, nodes: 0, incomplete: true }, 'zh');
  assert.ok(hint && hint.level === 'info', '没有产出 info 说明条');
  assert.strictEqual(hint.text, X.STRINGS.zh.historyIncomplete);
  assert.strictEqual(X.historyHint({ compactions: 0, history: null, nodes: 0, incomplete: true }, 'en').text,
    X.STRINGS.en.historyIncomplete);
  assert.strictEqual(X.historyHint({ compactions: 0, history: null, nodes: 0, incomplete: true }).text,
    X.historyHint({ compactions: 0, history: null, nodes: 0, incomplete: true }, 'zh').text, 'lang 缺省应回落 zh');
  // 优先级：数据本身不全比「主动降档」更需要先说（降档是插件自己砍的，不全是 Host 没读完）
  const heavyInc = X.historyHint({ compactions: 0, history: null, nodes: X.HEAVY_NODES + 1, incomplete: true }, 'zh');
  assert.strictEqual(heavyInc.text, X.STRINGS.zh.historyIncomplete, 'incomplete 被降档那句盖住了');
  // 但也只是「先说」：不算缺口时它照样是 info 级灰字，不是警告色
  assert.strictEqual(heavyInc.level, 'info');
});

/* 407 接线：三态从响应存进状态 → 标题/说明/说明条都接上；纯函数再好不上屏也等于零 */
testExtra('407 接线：incomplete 按三态读入（缺失≠false），空树标题/预览说明/磁盘说明条三处都接上', () => {
  // ① 读响应：typeof 判布尔，缺失存 null（缺失不是 false —— 那是老 Host 不知道）
  assert.ok(/const incomplete = typeof data\.incomplete === 'boolean' \? data\.incomplete : null;/.test(src),
    'incomplete 没有按三态读（缺失被压成 false 了）');
  // ② 预览状态：两个出口（empty / ok）都带上它
  assert.ok(/status: 'empty', nodes: EMPTY, totalRecords: totalRecords,\s*\n\s*hasMore: hasMore, truncated: truncated, incomplete: incomplete, reason: '',/.test(src),
    '预览 empty 分支没带 incomplete');
  assert.ok(/status: 'ok', nodes: nodes, totalRecords: totalRecords,\s*\n\s*hasMore: hasMore, truncated: truncated, incomplete: incomplete, reason: '',/.test(src),
    '预览 ok 分支没带 incomplete');
  // ③ 磁盘那条路径：存下来 + 交给现有说明条
  assert.ok(/setDiskIncomplete\(typeof data\.incomplete === 'boolean' \? data\.incomplete : null\);/.test(src),
    '磁盘加载没记 incomplete');
  assert.ok(/incomplete: diskIncomplete === true,/.test(src), 'incomplete 没交给 historyHint');
  // ④ 上屏：空树标题跟 incomplete 走（老字面量必须已被替换），说明仍走 previewNoteText
  assert.strictEqual(src.indexOf("tt('previewEmptyTitle')"), -1, '空树标题还没跟着 incomplete 走');
  assert.ok(src.indexOf('tt(previewEmptyTitleKey(preview))') >= 0, '空树标题没接上 previewEmptyTitleKey');
  assert.ok(src.indexOf('previewNoteText(preview, lang, previewPage)') >= 0, '预览说明没接进渲染');
  // ⑤ 翻页那条：0 条 + incomplete 走新理由，不落进 no-growth
  assert.ok(/data\.incomplete === true && data\.nodes\.length === 0/.test(src), '翻页没区分「0 条 + 数据不全」');
  assert.ok(/previewPageFail\(prev, sid, 'incomplete'\)/.test(src), '翻页没走 incomplete 这个理由');
  // ⑥ 中英成对（键集相等由第 1 条兜底，这里再钉一次存在与非空）
  ['previewIncomplete', 'previewIncompleteEmpty', 'previewIncompleteTitle', 'previewIncompletePage', 'historyIncomplete'].forEach((key) => {
    ['zh', 'en'].forEach((lg) => {
      assert.ok(typeof X.STRINGS[lg][key] === 'string' && X.STRINGS[lg][key].trim().length > 0, lg + ' 缺 ' + key);
    });
  });
  // ⑦ 不新增 CSS 类：提示都复用现有 .gt-preview-note / .gt-history-hint / .gt-empty
  assert.strictEqual(src.indexOf('.gt-incomplete'), -1, '发明了新的 CSS 类');
  assert.ok(src.indexOf("'gt-history-hint'") >= 0 && src.indexOf("'gt-preview-note'") >= 0);
});

/* 408 「磁盘历史」复位常量 = 各 useState 初值：换会话复位绝不能把初值写反（more=true 是「还有下一页」） */
testExtra('408 DISK_RESET 与 diskNodes/diskNext/diskMore/diskDead/diskReason/diskIncomplete/olderDead 的 useState 初值逐项相同', () => {
  const R = X.DISK_RESET;
  assert.ok(R && typeof R === 'object' && !Array.isArray(R), '没有 DISK_RESET（换会话复位没有单点定义）');
  assert.ok(Array.isArray(R.nodes), 'DISK_RESET.nodes 应为数组');
  assert.strictEqual(R.nodes.length, 0, 'diskNodes 复位值必须是空');
  assert.strictEqual(R.next, null, 'diskNext 复位值必须是 null（不是 0 / undefined）');
  assert.strictEqual(R.more, true, 'diskMore 初值是 true（还有下一页），复位写成 false 会让按钮一上线就永久禁用');
  assert.strictEqual(R.dead, false, 'diskDead 复位值必须是 false');
  assert.strictEqual(R.reason, '', 'diskReason 复位值必须是空串');
  assert.strictEqual(R.incomplete, null, 'diskIncomplete 复位值必须是 null（老 Host「不知道」，不是 false）');
  assert.strictEqual(R.olderDead, false, 'olderDead 复位值必须是 false');
  // 与源码里的 useState 初值逐项对齐：两边漂移（改一边不改另一边）= 换会话后状态不对
  assert.ok(/const diskNodesState = React\.useState\(EMPTY\);\n\s*const diskNodes = diskNodesState\[0\];/.test(src), 'diskNodes 初值不再是 EMPTY');
  assert.ok(/const diskNextState = React\.useState\(null\);/.test(src), 'diskNext 初值不再是 null');
  assert.ok(/const diskMoreState = React\.useState\(true\);/.test(src), 'diskMore 初值不再是 true');
  assert.ok(/const diskDeadState = React\.useState\(false\);/.test(src), 'diskDead 初值不再是 false');
  assert.ok(/const diskReasonState = React\.useState\(''\);/.test(src), 'diskReason 初值不再是空串');
  assert.ok(/const diskIncompleteState = React\.useState\(null\);/.test(src), 'diskIncomplete 初值不再是 null');
  assert.ok(/const olderDeadState = React\.useState\(false\);/.test(src), 'olderDead 初值不再是 false');
  // 定义了没人用 = 换会话照样不复位（旧代码就是这种情况）
  assert.ok(src.indexOf('setDiskNodes(DISK_RESET.nodes);') > 0, 'DISK_RESET 只是定义了，复位根本没接上');
});

/* 409 换会话复位：A 加载两页磁盘历史（带游标与终态）→ 切到 B，7 个状态全回初值，提示条随之消失 */
testExtra('409 换会话复位：A 加载两页磁盘历史后切到 B，diskNodes/游标/终态全回初值，「已加载 N 条」不再出现', () => {
  // A 会话：第一页（seq 9,10，nextBefore=9）→ 第二页（seq 7，hasMore=false = 加载到底）
  const pageA1 = [{ kind: 'tool-result', seq: 9 }, { kind: 'tool-result', seq: 10 }];
  const pageA2 = [{ kind: 'tool-result', seq: 7 }];
  const a = {
    nodes: X.mergeHistoryNodes(X.DISK_RESET.nodes, pageA1.slice()),
    next: 9,
    more: true,
    dead: false,
    reason: '',
    incomplete: null,
    olderDead: false,
  };
  a.nodes = X.mergeHistoryNodes(a.nodes, pageA2.slice());
  a.next = 7;
  a.more = false;          // 这一页回 hasMore=false：A 已加载到底
  a.olderDead = true;      // A 点过「加载更早」并且没涨行
  assert.strictEqual(a.nodes.length, 3, '前置：A 应先有 3 条磁盘节点');
  assert.strictEqual(a.more, false, '前置：A 应加载到底');
  // 切到 B：复位 effect 逐项套用 DISK_RESET（与源码里 7 个 setter 同序）
  const b = {
    nodes: X.DISK_RESET.nodes,
    next: X.DISK_RESET.next,
    more: X.DISK_RESET.more,
    dead: X.DISK_RESET.dead,
    reason: X.DISK_RESET.reason,
    incomplete: X.DISK_RESET.incomplete,
    olderDead: X.DISK_RESET.olderDead,
  };
  assert.strictEqual(b.nodes.length, 0, 'B 会话还挂着 A 的磁盘节点（跨会话污染）');
  assert.strictEqual(b.next, null, 'B 会话还留着 A 的游标 —— 下一次请求会发 A 的 before');
  assert.strictEqual(b.more, true, 'B 会话的「还能翻页」没恢复，按钮会被永久禁用');
  assert.strictEqual(b.dead, false, 'B 会话还带着 A 的「读不了」结论，按钮会隐藏');
  assert.strictEqual(b.reason, '', 'B 会话还带着 A 的失败理由');
  assert.strictEqual(b.incomplete, null, 'B 会话还带着 A 的「数据不全」结论');
  assert.strictEqual(b.olderDead, false, 'B 会话还带着 A 的「翻不动」终态');
  // 上屏后果 ①：「已加载 N 条」只在 diskNodes.length > 0 时渲染 → 复位后消失
  assert.ok(/diskNodes\.length > 0\s*\n\s*\? h\('span', \{\s*\n\s*className: 'gt-history-hint-count',/.test(src),
    '「已加载 N 条」的显隐条件不再是 diskNodes.length > 0');
  assert.strictEqual(b.nodes.length > 0, false, '复位后提示条仍会出现');
  // 上屏后果 ②：下一次「加载更早」的 URL 里 before 只由 diskNext 决定 → 复位后一定没有 before
  assert.ok(/\+ \(diskNext === null \|\| diskNext === undefined \? '' : '&before=' \+ encodeURIComponent\(String\(diskNext\)\)\)/.test(src),
    'before 参数不再只由 diskNext 决定（复位后仍可能发出别处的游标）');
  // 触发条件：这 7 个值必须真的在 sessionId 变化时套用（旧代码一段都没有 → 本条在旧代码上红）
  assert.ok(/setOlderDead\(DISK_RESET\.olderDead\);\s*\n\s*\}, \[props\.sessionId\]\);/.test(src),
    '复位没挂在 props.sessionId 上，换会话根本不会触发');
});

/* 410 接线：复位必须真的挂在 props.sessionId 上、7 个 setter 一个不少、依赖里不许出现分页状态 */
testExtra('410 接线：复位 effect 依赖正好是 [props.sessionId]，7 个 setter 全用 DISK_RESET，demo 跳过，依赖里没有分页状态', () => {
  assert.strictEqual(src.split('setDiskNodes(DISK_RESET.nodes);').length - 1, 1, '复位 effect 不存在或重复');
  const start = src.indexOf('setDiskNodes(DISK_RESET.nodes);');
  const open = src.lastIndexOf('React.useEffect(function () {', start);
  assert.ok(open >= 0, '复位没有写在 effect 里（换会话时根本不会触发）');
  assert.ok(/if \(demo\) return;/.test(src.slice(open, start)), 'demo 模式没有跳过（参考 calls 那条 effect 的规矩）');
  const depsStart = src.indexOf('}, [', start);
  const deps = src.slice(depsStart, src.indexOf(']);', depsStart) + 3);
  assert.strictEqual(deps, '}, [props.sessionId]);', '复位 effect 的依赖必须正好是 [props.sessionId]，实际: ' + deps.replace(/\s+/g, ' '));
  ['setDiskNext(DISK_RESET.next)', 'setDiskMore(DISK_RESET.more)', 'setDiskDead(DISK_RESET.dead)',
    'setDiskReason(DISK_RESET.reason)', 'setDiskIncomplete(DISK_RESET.incomplete)', 'setOlderDead(DISK_RESET.olderDead)']
    .forEach((call) => { assert.ok(src.indexOf(call) >= 0, '复位漏了一项: ' + call); });
  // 复位区间里不许碰分页状态：它们一旦进依赖，「刚加载的这一页」会自己把自己清掉，翻页当场坏
  const span = src.slice(start, depsStart);
  ['diskNodes', 'diskNext', 'diskMore', 'diskLoading', 'previewPage'].forEach((bad) => {
    assert.strictEqual(span.indexOf(bad), -1, '复位把加载中的状态也带进来了（' + bad + '）');
  });
  // 也别把预计要清的 previewPage 混进来（那是另一个会话的隔离机制，本切片不动它）
  assert.strictEqual(src.split('setPreviewPage(DISK_RESET').length - 1, 0, '预览翻页状态被并进了磁盘复位');
});

/* 411 同会话内行为不变（最重要的防回归）：连加载两页仍纯合并、游标跟最后一页、复位不插进来 */
testExtra('411 同会话两页：合并结果逐字不变（seq 升序 + 同 seq 留先来的那份），空页不清空，复位不会打断翻页', () => {
  const first = X.mergeHistoryNodes([], [
    { kind: 'tool-result', seq: 9, name: 'a' },
    { kind: 'tool-result', seq: 11, name: 'b' },
  ]);
  const laterCopy = { kind: 'tool-result', seq: 9, name: 'later-page-copy' };
  const second = X.mergeHistoryNodes(first, [laterCopy, { kind: 'tool-result', seq: 5, name: 'c' }]);
  assert.strictEqual(second.length, 3, '两页合并后应只有 3 条（同 seq 不许重复）');
  assert.strictEqual(second.map((n) => n.seq).join(','), '5,9,11', '合并后的顺序 / 去重变了: ' + second.map((n) => n.seq).join(','));
  assert.strictEqual(second[1].name, 'a', '同 seq 应保留先来的那份（翻页不许把已显示的节点换掉）');
  assert.strictEqual(X.mergeHistoryNodes(second, []).length, 3, '空页把已加载的节点清掉了');
  // 加载路径本身没被改：仍然是「并进 prev」，不是整份替换
  assert.ok(/setDiskNodes\(function \(prev\) \{ return mergeHistoryNodes\(prev, page\); \}\);/.test(src), '磁盘加载不再是合并（被改成整份替换了）');
  // 游标 / 终态仍按「最后一页」推进：数字才记，拿不到就置 null（与升级前逐字相同）
  assert.ok(/if \(typeof nb === 'number' && isFinite\(nb\)\) setDiskNext\(nb\);\s*\n\s*else setDiskNext\(null\);/.test(src), 'nextBefore 的推进语义被改了');
  assert.ok(/setDiskMore\(data\.hasMore === true && typeof nb === 'number' && isFinite\(nb\)\);/.test(src), 'hasMore 的判定被改了');
});

/* ===== 412 起：切会话时「在飞」的 /history 回调 =====
 * 这几条不靠正则「看代码长得像」，而是把 loadDiskOnce / loadEarlierOnce 的回调
 * **从 client.js 里原样切出来**，用假 setter 真跑一遍。理由：整组件要真 React + 几十个
 * props/ctx 才跑得起来，而这里要证明的恰恰是「回调的第一个动作是不是归属检查」。
 * 只切回调 = 测的是改动过的那段真代码；测试里另写一份复刻永远绿，测不出回归。 */
const BT = String.fromCharCode(96);

/* 从 openIdx 指向的 '{' 起做花括号配对，跳过字符串与注释。返回 { body, end }。 */
function sliceBlock(text, openIdx) {
  assert.strictEqual(text[openIdx], '{', 'sliceBlock 起点不是 {');
  let depth = 0;
  let i = openIdx;
  let quote = null;
  while (i < text.length) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i += 2; continue; }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i);
      i = nl < 0 ? text.length : nl + 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      i = close < 0 ? text.length : close + 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === BT) { quote = ch; i += 1; continue; }
    if (ch === '{') { depth += 1; i += 1; continue; }
    if (ch === '}') {
      depth -= 1;
      if (depth === 0) return { body: text.slice(openIdx + 1, i), end: i + 1 };
      i += 1;
      continue;
    }
    i += 1;
  }
  throw new Error('花括号没闭合（源码结构变了，切片器要跟着改）');
}

function sliceNamedFunction(text, marker) {
  const at = text.indexOf(marker);
  assert.ok(at >= 0, '找不到 ' + marker);
  const open = text.indexOf('{', at);
  assert.ok(open > at, '找不到 ' + marker + ' 的函数体');
  return sliceBlock(text, open).body;
}

/* loadDiskOnce 的两个 promise 回调：.then(function (data) {...}) / .catch(function () {...}) */
function diskHandlers() {
  const body = sliceNamedFunction(src, 'const loadDiskOnce = function () {');
  const thenAt = body.indexOf('.then(function (data) ');
  assert.ok(thenAt >= 0, 'loadDiskOnce 里找不到 .then(function (data)');
  const thenBody = sliceBlock(body, body.indexOf('{', thenAt)).body;
  const catchAt = body.indexOf('.catch(function () ');
  assert.ok(catchAt >= 0, 'loadDiskOnce 里找不到 .catch(function ()');
  const catchBody = sliceBlock(body, body.indexOf('{', catchAt)).body;
  return { thenBody: thenBody, catchBody: catchBody };
}

/* 组件里 diskNodes 那一组状态的假替身：功能更新（function updater）也照 useState 的语义走 */
function fakeDiskState() {
  return { loading: false, dead: false, reason: '', incomplete: null, nodes: [], next: null, more: true };
}

function runDiskThen(handlers, st, liveSid, reqSid, data) {
  const fn = new Function(
    'setDiskLoading', 'setDiskDead', 'setDiskReason', 'setDiskIncomplete',
    'setDiskNodes', 'setDiskNext', 'setDiskMore', 'mergeHistoryNodes',
    'historyPageOwned', 'liveSidRef', 'sid', 'data',
    handlers.thenBody
  );
  fn(
    function (v) { st.loading = v; },
    function (v) { st.dead = v; },
    function (v) { st.reason = v; },
    function (v) { st.incomplete = v; },
    function (v) { st.nodes = typeof v === 'function' ? v(st.nodes) : v; },
    function (v) { st.next = v; },
    function (v) { st.more = v; },
    X.mergeHistoryNodes,
    X.historyPageOwned,
    { current: liveSid },
    reqSid,
    data
  );
}

function runDiskCatch(handlers, st, liveSid, reqSid) {
  const fn = new Function(
    'setDiskLoading', 'setDiskDead', 'setDiskReason', 'setDiskIncomplete',
    'setDiskNodes', 'setDiskNext', 'setDiskMore', 'mergeHistoryNodes',
    'historyPageOwned', 'liveSidRef', 'sid', 'data',
    handlers.catchBody
  );
  fn(
    function (v) { st.loading = v; },
    function (v) { st.dead = v; },
    function (v) { st.reason = v; },
    function (v) { st.incomplete = v; },
    function (v) { st.nodes = typeof v === 'function' ? v(st.nodes) : v; },
    function (v) { st.next = v; },
    function (v) { st.more = v; },
    X.mergeHistoryNodes,
    X.historyPageOwned,
    { current: liveSid },
    reqSid,
    null
  );
}

/* 412 归属判定本身 + 真跑回调：A 发起、切到 B、A 的页才到 —— B 一个字段都不许被写 */
testExtra('412 切会话后在飞的响应整页丢弃：A 发起 → 切到 B → A 的页到达，B 的 diskNodes 里没有 A 的记录、游标/终态/加载灯一个不动', () => {
  assert.strictEqual(typeof X.historyPageOwned, 'function', '没导出归属判定 historyPageOwned');
  assert.strictEqual(X.historyPageOwned('A', 'A'), true, '同会话必须算自己人');
  assert.strictEqual(X.historyPageOwned('B', 'A'), false, '切走后旧会话的响应必须算他人');
  assert.strictEqual(X.historyPageOwned(undefined, 'A'), false, '拿不到当前会话时必须保守丢弃');
  const handlers = diskHandlers();
  const page = {
    ok: true,
    nodes: [{ kind: 'tool-result', seq: 3, name: 'A-early' }, { kind: 'tool-result', seq: 4, name: 'A-late' }],
    nextBefore: 3,
    hasMore: true,
    incomplete: true,
  };
  // B：自己正好有一个请求在飞（loading=true），A 的响应此刻回来
  const b = fakeDiskState();
  b.loading = true;
  runDiskThen(handlers, b, 'B', 'A', page);
  assert.strictEqual(b.nodes.length, 0, 'B 的 diskNodes 里混进了 A 的记录（跨会话污染）');
  assert.strictEqual(b.next, null, 'B 的游标被 A 的 nextBefore 改写了（下一次会发 A 的 before）');
  assert.strictEqual(b.more, true, 'B 的「还能翻页」被 A 的 hasMore 改掉了');
  assert.strictEqual(b.incomplete, null, 'B 的「数据全不全」结论被 A 覆盖了');
  assert.strictEqual(b.loading, true, 'B 自己的请求还在飞，却被 A 的响应解掉了「加载中」（按钮会提前解禁、连点）');
  // 对照：同一页在「还是 A」时照常落地 —— 丢弃的是「切走了」，不是「所有响应」
  const a = fakeDiskState();
  a.loading = true;
  runDiskThen(handlers, a, 'A', 'A', page);
  assert.strictEqual(a.nodes.length, 2, '同会话的响应也拿不到数据了（防过度丢弃）');
  assert.strictEqual(a.next, 3, '同会话的游标没推进');
  assert.strictEqual(a.incomplete, true, '同会话的三态没存进来');
  assert.strictEqual(a.loading, false, '同会话的「加载中」没被收掉');
});

/* 413 .catch 也不能跨会话：A 的失败不许把 B 的按钮永久禁用 */
testExtra('413 切会话后在飞的失败不污染 B：A 请求失败 → 已切到 B，B 的 diskDead 仍 false、理由为空、按钮可用', () => {
  const handlers = diskHandlers();
  const b = fakeDiskState();
  b.loading = true;
  runDiskCatch(handlers, b, 'B', 'A');
  assert.strictEqual(b.dead, false, 'B 被 A 的失败判成「读不了」，按钮会永久隐藏');
  assert.strictEqual(b.reason, '', 'B 被写上 A 的失败理由（说明条会凭空冒出「读不了」）');
  assert.strictEqual(b.loading, true, 'B 自己的请求还在飞，却被 A 的失败解掉了「加载中」');
  // 对照：同一会话内失败仍照旧静默降级（按钮隐藏 + 说明理由，绝不白屏/抛错）
  const a = fakeDiskState();
  a.loading = true;
  runDiskCatch(handlers, a, 'A', 'A');
  assert.strictEqual(a.dead, true, '同会话失败不再降级了');
  assert.strictEqual(a.reason, 'failed', '同会话失败的 reason 变了');
  assert.strictEqual(a.loading, false, '同会话失败的「加载中」没被收掉');
});

/* 414 同会话内逐字不变（最重要的防回归）：真跑源码回调，连翻两页 + 四种降级/边界 */
testExtra('414 同会话内加载/翻页逐字不变：连翻两页合并去重、空页不清空、游标只按最后一页推进、degraded/failed 照旧降级', () => {
  const handlers = diskHandlers();
  const s = fakeDiskState();
  runDiskThen(handlers, s, 'A', 'A', {
    ok: true, nodes: [{ kind: 'tool-result', seq: 9, name: 'a' }, { kind: 'tool-result', seq: 11, name: 'b' }],
    nextBefore: 9, hasMore: true, incomplete: null,
  });
  assert.strictEqual(s.loading, false, '第一页回来没收掉「加载中」');
  assert.strictEqual(s.nodes.map((n) => n.seq).join(','), '9,11', '第一页没按 seq 顺序落进树里');
  assert.strictEqual(s.next, 9, '游标没按 nextBefore 推进');
  assert.strictEqual(s.more, true, 'hasMore=true 时「还能翻页」没了');
  assert.strictEqual(s.incomplete, null, 'incomplete 缺失（老 Host）被压成了别的值');
  runDiskThen(handlers, s, 'A', 'A', {
    ok: true, nodes: [{ kind: 'tool-result', seq: 9, name: 'later-copy' }, { kind: 'tool-result', seq: 5, name: 'c' }],
    nextBefore: 5, hasMore: false, incomplete: true,
  });
  assert.strictEqual(s.nodes.length, 3, '第二页合并后条数不对（同 seq 必须去重）');
  assert.strictEqual(s.nodes.map((n) => n.seq).join(','), '5,9,11', '合并后的顺序变了');
  assert.strictEqual(s.nodes[1].name, 'a', '同 seq 应保留先来的那份（翻页不许把已显示的节点换掉）');
  assert.strictEqual(s.next, 5, '游标没跟着最后一页走');
  assert.strictEqual(s.more, false, 'hasMore=false 时没置终态');
  assert.strictEqual(s.incomplete, true, '三态 true 没存进来');
  runDiskThen(handlers, s, 'A', 'A', { ok: true, nodes: [], nextBefore: 2, hasMore: false, incomplete: false });
  assert.strictEqual(s.nodes.length, 3, '空页把已加载的节点清掉了');
  assert.strictEqual(s.more, false, '空页没保持终态');
  runDiskThen(handlers, s, 'A', 'A', { ok: true, nodes: [{ kind: 'tool-result', seq: 1 }], nextBefore: null, hasMore: true });
  assert.strictEqual(s.nodes.length, 4, '没有 nextBefore 的那一页没被并进树');
  assert.strictEqual(s.next, null, 'nextBefore 不是数字时应置 null');
  assert.strictEqual(s.more, false, 'nextBefore 拿不到时不许留着「还能翻页」（同一页会被反复拉）');
  const d = fakeDiskState();
  runDiskThen(handlers, d, 'A', 'A', { ok: true, degraded: true });
  assert.strictEqual(d.dead, true, 'degraded 不再降级');
  assert.strictEqual(d.reason, 'degraded', 'degraded 的理由变了');
  assert.strictEqual(d.nodes.length, 0, 'degraded 时节点不该进树');
  const f = fakeDiskState();
  runDiskThen(handlers, f, 'A', 'A', { ok: false });
  assert.strictEqual(f.dead, true, 'ok!==true 不再降级');
  assert.strictEqual(f.reason, 'failed', 'ok!==true 的理由变了');
  assert.strictEqual(f.nodes.length, 0, 'ok!==true 时节点不该进树');
});

/* 415 「加载更早」的 3s 探测定时器：切走后到点不许把「翻不动」判给新会话 */
testExtra('415 切会话后 3s 探测定时器不误判新会话：A 的定时器到点只收「加载中」，不把 olderDead 写给 B', () => {
  const body = sliceNamedFunction(src, 'const loadEarlierOnce = function () {');
  const timers = [];
  const fn = new Function(
    'props', 'setOlderLoading', 'setOlderDead', 'olderLoading', 'olderDead',
    'nodeCountRef', 'olderTimerRef', 'loadOlder', 'clearTimeout', 'setTimeout',
    'liveSidRef', 'historyPageOwned', body
  );
  function arm(sessionId, liveSid, state) {
    timers.length = 0;
    const st = { olderLoading: state.olderLoading, olderDead: state.olderDead, loads: 0 };
    fn(
      { sessionId: sessionId },
      function (v) { st.olderLoading = v; },
      function (v) { st.olderDead = v; },
      state.olderLoading, state.olderDead,
      state.nodeCountRef, state.timerRef,
      function () { st.loads += 1; },
      function () { /* 本用例不测 clearTimeout 的调用次数 */ },
      function (cb, ms) { timers.push({ cb: cb, ms: ms }); return timers.length; },
      { current: liveSid },
      X.historyPageOwned
    );
    return st;
  }
  // A：点一下，定时器挂上；行数没涨（nodeCountRef 仍是 100）
  const stateA = { olderLoading: false, olderDead: false, nodeCountRef: { current: 100 }, timerRef: { current: 0 } };
  const stA = arm('A', 'A', stateA);
  assert.strictEqual(stA.olderLoading, true, '点了之后没进「加载中…」');
  assert.strictEqual(stA.loads, 1, '没真的去翻一页');
  assert.strictEqual(timers.length, 1, '3s 探测定时器没挂上');
  assert.strictEqual(timers[0].ms, 3000, '探测窗口不是 3s');
  // 切到 B 之后这个定时器才到点（复位 effect 正常会清掉它；这里故意让它跑，验兜底认领）
  const stateB = { olderLoading: false, olderDead: false, nodeCountRef: { current: 100 }, timerRef: { current: 0 } };
  const stB = arm('A', 'B', stateB);
  assert.strictEqual(stB.olderLoading, true, '前置：点了应进加载中');
  timers[0].cb();
  assert.strictEqual(stB.olderLoading, false, '切走后定时器没把「加载中」收掉（按钮会永远点不动）');
  assert.strictEqual(stB.olderDead, false, 'A 的探测给 B 判了「翻不动」，B 的「加载更早」按钮永久禁用');
  // 同会话对照：行数真的没涨 → 照样如实判「翻不动」（旧行为一个字节都不变）
  const stateC = { olderLoading: false, olderDead: false, nodeCountRef: { current: 100 }, timerRef: { current: 0 } };
  const stC = arm('A', 'A', stateC);
  timers[0].cb();
  assert.strictEqual(stC.olderLoading, false, '同会话到点没把「加载中」收掉');
  assert.strictEqual(stC.olderDead, true, '同会话行数没涨时不再判「翻不动」（如实降级被改坏了）');
  // 同会话 + 行数涨了 → 不许判死
  const stateD = { olderLoading: false, olderDead: false, nodeCountRef: { current: 100 }, timerRef: { current: 0 } };
  const stD = arm('A', 'A', stateD);
  stateD.nodeCountRef.current = 140;
  timers[0].cb();
  assert.strictEqual(stD.olderDead, false, '行数涨了却判成「翻不动」');
});

/* 416 换会话复位必须把两个「在飞灯」收掉、把 3s 定时器清掉（否则响应被丢弃后灯没人收，按钮永远转圈） */
testExtra('416 换会话复位收掉两个在飞灯并清掉 3s 定时器：DISK_RESET 里 loading/olderLoading 是 false，effect 里真的调了', () => {
  assert.strictEqual(X.DISK_RESET.loading, false, 'DISK_RESET.loading 必须是 false');
  assert.strictEqual(X.DISK_RESET.olderLoading, false, 'DISK_RESET.olderLoading 必须是 false');
  const start = src.indexOf('setDiskNodes(DISK_RESET.nodes);');
  assert.ok(start > 0, '复位 effect 不见了');
  const depsStart = src.indexOf('}, [', start);
  const span = src.slice(start, depsStart);
  assert.ok(span.indexOf('setDiskLoading(DISK_RESET.loading);') >= 0,
    '复位没把「磁盘加载中」收掉：A 的响应被丢弃后这个灯没人关，B 的按钮永远停在「加载中…」');
  assert.ok(span.indexOf('setOlderLoading(DISK_RESET.olderLoading);') >= 0,
    '复位没把「加载更早」的加载中收掉');
  assert.ok(span.indexOf('clearTimeout(olderTimerRef.current)') >= 0,
    '复位没清 3s 探测定时器：它到点会给新会话判「翻不动」（A 的行数不是 B 的行数）');
  assert.strictEqual(src.slice(depsStart, src.indexOf(']);', depsStart) + 3), '}, [props.sessionId]);',
    '复位 effect 的依赖被动过（必须仍只有 props.sessionId）');
});

/* ===== 417–421 CSS 几何「实测豁免」（scripts/lint-css-geometry.mjs 的 MEASURED_EXEMPT）=====
 * 为什么在这里测、而不是只用脚本自己的 --self-test：验收要的是「真实 client.js 上警告 2 → 0」
 * 与「豁免只命中这两条」——那是脚本面对真文件的端到端行为。手法：把它当 CLI 跑（与 npm test
 * 同一条命令），读它的输出。**不 import 它**：那个脚本顶层就是 process.exit(main(...))，
 * import 会把测试进程直接带走（而且还可能看起来像全绿）。 */
const LINT_SCRIPT = fileURLToPath(new URL('../scripts/lint-css-geometry.mjs', import.meta.url));

/** 跑 lint 脚本 → { status, out }。非 strict 时「有警告」也是 exit 0，所以状态与文本都要看。 */
function runLintCli(args) {
  try {
    const out = execFileSync(process.execPath, [LINT_SCRIPT].concat(args), {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, out };
  } catch (err) {
    const status = err && typeof err.status === 'number' ? err.status : -1;
    return { status, out: String((err && (err.stdout || err.stderr)) || '') };
  }
}

/** 把几条 CSS 规则写进临时文件（数组形态 = lint 的 array 模式），跑一次并解析出被警告的选择器。 */
function lintFixture(rules, extraArgs) {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'gt-css-exempt-'));
  try {
    const file = join(dir, 'fixture.js');
    fs.writeFileSync(file, ['const CSS = [', ...rules.map((rule) => "  '" + rule + "',"), '];'].join('\n'), 'utf8');
    const res = runLintCli(['--file', file].concat(extraArgs || []));
    const warned = [];
    res.out.split(/\r?\n/).forEach((line) => {
      // 告警行形如「  ⚠️  <selector>  flex:1 1 auto 且无 …」：选择器截到 flex 之前
      const m = /^\s*⚠️\s+(.+?)\s+flex(?:-grow)?:/.exec(line);
      if (m) warned.push(m[1].trim());
    });
    return { status: res.status, out: res.out, warned };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/* 417 两处误报在真实 client.js 上不再报警：警告 2 → 0，且被豁免的正好是那两条。
 * 这两条的实测依据（加 min-width:0 是 no-op）写在 lint 脚本的 MEASURED_EXEMPT 里；
 * 本用例只咬「结果变了」，不复制测量数据 —— 数字一旦进了两个地方就会各自漂移。 */
testExtra('417 CSS 实测豁免在真实 client.js 上生效：警告 2 → 0，只免 .gt-body / .gt-sessions-state', () => {
  const res = runLintCli([]);
  assert.strictEqual(res.status, 0, '真实 client.js 上 lint 应 exit 0，实际 ' + res.status + '\n' + res.out);
  assert.ok(!/⚠️/.test(res.out), '真实 client.js 仍有几何警告（豁免没生效）：\n' + res.out);
  assert.ok(res.out.indexOf('CSS-GEOMETRY=ok') >= 0, '缺少 CSS-GEOMETRY=ok：\n' + res.out);
  const m = /实测豁免\s*(\d+)\s*条（([^）]*)）/.exec(res.out);
  assert.ok(m, '报告里没有「实测豁免 N 条（…）」这一行，无法核对豁免范围：\n' + res.out);
  assert.strictEqual(m[1], '2', '豁免条数应为 2，实际 ' + m[1] + '：\n' + res.out);
  const names = m[2].split('、').map((s) => s.trim()).sort();
  assert.deepStrictEqual(names, ['.gt-body', '.gt-sessions-state'],
    '被豁免的选择器必须正好是这两条，实际 ' + JSON.stringify(names));
});

/* 418 防「豁免过度」——本切片最重要的一条：伪造的第三/第四/第五条必须仍然报警。
 * 造法：形状与两条豁免规则**完全相同**，只把选择器改成前缀 / 后缀 / 后代组合器 / 属性选择器。
 * 一个按前缀或 includes 匹配的实现会在这里露出原形；只有「整条选择器精确查表」才过得去。 */
testExtra('418 豁免不过度：伪造的第三条（前缀 / 后缀 / 后代组合器 / 属性选择器）仍然警告', () => {
  const res = lintFixture([
    '.gt-body { position:relative; flex:1 1 auto; min-height:0; display:flex; }',
    '.gt-sessions-state { flex:1 1 auto; display:flex; word-break:break-word; }',
    '.gt-body-extra { flex:1 1 auto; display:flex; }',
    '.gt-sessions-state-note { flex:1 1 auto; }',
    '.gt-body .gt-child { flex:1 1 auto; }',
    '.gt-sessions-state[data-level="warn"] { flex:1 1 auto; }',
  ]);
  assert.ok(/实测豁免\s*2\s*条/.test(res.out), '夹具里的两条豁免规则没生效，这条用例就没在测豁免：\n' + res.out);
  assert.deepStrictEqual(
    res.warned.slice().sort(),
    ['.gt-body .gt-child', '.gt-body-extra', '.gt-sessions-state-note', '.gt-sessions-state[data-level="warn"]'].sort(),
    '豁免把不该免的规则一起放过了（按前缀/包含匹配了？）：' + JSON.stringify(res.warned),
  );
});

/* 419 豁免自带结构守卫：实测前提被改坏时不是静默继续免，而是**重新警告并说明理由**。
 * 理由必须点名具体前提（width / word-break:break-word），否则人无法复核。 */
testExtra('419 豁免带结构守卫：钉死 width / 删掉 word-break 后重新警告，并点名失效前提', () => {
  const res = lintFixture([
    '.gt-body { position:relative; flex:1 1 auto; width:1100px; }',
    '.gt-sessions-state { flex:1 1 auto; display:flex; }',
  ]);
  assert.deepStrictEqual(res.warned.slice().sort(), ['.gt-body', '.gt-sessions-state'].sort(),
    '前提被改坏后豁免还在生效 —— 这正是「假绿」：' + JSON.stringify(res.warned));
  assert.ok(res.out.indexOf('结构守卫拒绝了豁免') >= 0, '警告里没说明为什么没免（人无法复核）：\n' + res.out);
  assert.ok(res.out.indexOf('width') >= 0 && res.out.indexOf('word-break:break-word') >= 0,
    '拒绝理由没点名具体前提：\n' + res.out);
  // 反向：width:auto 等于没写，不该触发守卫 —— 否则守卫会为了「安全」到处误报，人就会开始忽略它
  const auto = lintFixture(['.gt-body { position:relative; flex:1 1 auto; width:auto; }']);
  assert.deepStrictEqual(auto.warned, [],
    'width:auto 不构成约束，不该被结构守卫拒绝：' + JSON.stringify(auto.warned));
});

/* 420 豁免表不许静默变死：选择器改名/删规则后，表里的条目会命中不到任何规则。
 * 真文件上必须 0 条失效；换成不含这两条规则的文件时必须被点名（说明结算是按真实规则来的）。 */
testExtra('420 豁免表不许静默变死：真实 client.js 上失效 0 条，换文件时 2 条被点名', () => {
  const real = runLintCli([]);
  assert.ok(!/豁免表里有\s*\d+\s*条没命中/.test(real.out), '真实 client.js 上出现失效豁免条目：\n' + real.out);
  ['.gt-body', '.gt-sessions-state'].forEach((sel) => {
    assert.ok(cssRuleBodies(sel).length >= 1,
      '豁免表里的 ' + sel + ' 在 client.js 里找不到规则块（改名/删除后豁免变成死的，必须回来更新 MEASURED_EXEMPT）');
  });
  const dead = lintFixture(['.gt-plain { flex:1 1 auto; }']);
  const m = /豁免表里有\s*(\d+)\s*条没命中[^（]*（([^）]*)）/.exec(dead.out);
  assert.ok(m, '换成一个不含豁免规则的文件时没有点名失效条目：\n' + dead.out);
  assert.strictEqual(m[1], '2', '失效条数应等于豁免表条数 2，实际 ' + m[1] + '：\n' + dead.out);
  assert.deepStrictEqual(m[2].split('、').map((s) => s.trim()).sort(), ['.gt-body', '.gt-sessions-state'].sort(),
    '点名到的失效条目不对：' + m[2]);
});

/* 421 --strict 语义没被豁免改软：豁免后真实文件仍 exit 0；而任何一条真警告在 --strict 下仍 exit 1。 */
testExtra('421 --strict 语义不变：豁免后仍 exit 0，真警告在 --strict 下照样 exit 1', () => {
  const ok = runLintCli(['--strict']);
  assert.strictEqual(ok.status, 0, '--strict 在豁免后应 exit 0，实际 ' + ok.status + '\n' + ok.out);
  assert.ok(ok.out.indexOf('CSS-GEOMETRY=ok') >= 0, '--strict 输出不是 ok：\n' + ok.out);
  const bad = lintFixture(['.gt-plain { flex:1 1 auto; }'], ['--strict']);
  assert.strictEqual(bad.status, 1, '--strict 下真警告必须 exit 1（strict 被豁免改软了）：\n' + bad.out);
  assert.ok(bad.out.indexOf('CSS-GEOMETRY=warn') >= 0, '--strict 没有打出 CSS-GEOMETRY=warn：\n' + bad.out);
});

/* ===== 422–425 CHANGELOG 完整性闸门的「自指豁免」（scripts/check-changelog-completeness.mjs）=====
 * 为什么在夹具仓库里测、而不是只对真仓库跑一次：验收要三件事同时成立 ——
 *   ① 自己改了 CHANGELOG.md 的提交不报（它就是在写记载）；
 *   ② 没改 CHANGELOG 且匹配不上的提交**照报**（防豁免过度）；
 *   ③ 只是**删**了 CHANGELOG 一行的提交不算「写了记载」，照报。
 * 真仓库里数不出这种可控组合（那是历史，会被下一次提交带跑），所以造一个最小 git 仓库，
 * 把脚本当 CLI 跑（与 npm test 同一条命令），读它的 --json。**不 import 它**：
 * 那个脚本顶层就是 process.exit，import 会把测试进程直接带走。
 */
const CHANGELOG_SCRIPT = fileURLToPath(new URL('../scripts/check-changelog-completeness.mjs', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

/** 跑 changelog 闸门 → { status, out }；cwd 决定它读哪个仓库的 CHANGELOG/package.json */
function runChangelogCli(args, cwd) {
  try {
    const out = execFileSync(process.execPath, [CHANGELOG_SCRIPT].concat(args), {
      cwd: cwd || REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, out };
  } catch (err) {
    const status = err && typeof err.status === 'number' ? err.status : -1;
    return { status, out: String((err && (err.stdout || err.stderr)) || '') };
  }
}

/** 在夹具仓库里跑 git（关掉签名与 hooks，避免吃用户全局配置；date 决定 creatordate 排序） */
function gitFixture(dir, args, date) {
  const env = Object.assign({}, process.env);
  if (date) { env.GIT_AUTHOR_DATE = date; env.GIT_COMMITTER_DATE = date; }
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false'].concat(args), {
    cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env,
  });
}

function commitFixture(dir, msg, date) {
  gitFixture(dir, ['add', '-A']);
  gitFixture(dir, ['commit', '-q', '--no-verify', '-m', msg], date);
  return gitFixture(dir, ['log', '-1', '--format=%h']).trim();
}

const FIXTURE_FILL = '夹具正文占位，用来把版本段撑过 200 字的空壳判据，不承载任何语义。'.repeat(6);

function fixtureSection(v, date, extraLine) {
  return [
    '## [' + v + '] - ' + date,
    '',
    '### Added',
    '- 夹具条目：' + v,
    '',
    '### Changed',
    '- 夹具条目：' + v + ' 的另一处',
    extraLine || '',
    FIXTURE_FILL,
    '',
  ].join('\n');
}

/**
 * 造一个最小 CHANGELOG 仓库，tag v1.0.0 之后放三笔区间提交：
 *   ① 自指：改 CHANGELOG.md 且新增了一行；
 *   ② 非自指：只改代码，标题关键词在正文里找不到；
 *   ③ 纯删除：只删掉 CHANGELOG 里一行（新增行数 0）。
 * tagHead=false → 不打 v1.1.0（给 --pre-tag 用：新版本 tag 还不存在）。
 */
function makeChangelogFixture(tagHead) {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'gt-changelog-'));
  gitFixture(dir, ['init', '-q', '.']);
  const head = fixtureSection('1.1.0', '2026-12-01');
  const old = fixtureSection('1.0.0', '2026-11-01');
  fs.writeFileSync(join(dir, 'CHANGELOG.md'), ['# CHANGELOG', '', head, old].join('\n'), 'utf8');
  fs.writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.1.0' }, null, 2) + '\n', 'utf8');
  fs.writeFileSync(join(dir, 'src.js'), '// 夹具\n', 'utf8');
  commitFixture(dir, 'chore: 初始化夹具', '2026-01-01T00:00:00');
  gitFixture(dir, ['tag', 'v1.0.0']);

  fs.writeFileSync(join(dir, 'src.js'), fs.readFileSync(join(dir, 'src.js'), 'utf8') + 'const selfRef = 1;\n', 'utf8');
  fs.writeFileSync(join(dir, 'CHANGELOG.md'),
    ['# CHANGELOG', '', fixtureSection('1.1.0', '2026-12-01', '- 补一条与提交标题无关的说明行'), old].join('\n'), 'utf8');
  const selfHash = commitFixture(dir, 'feat: 甲乙自指样本一', '2026-01-02T00:00:00');

  fs.writeFileSync(join(dir, 'src.js'), fs.readFileSync(join(dir, 'src.js'), 'utf8') + 'const plain = 2;\n', 'utf8');
  const plainHash = commitFixture(dir, 'feat: 丙丁无自指样本二', '2026-01-03T00:00:00');

  fs.writeFileSync(join(dir, 'CHANGELOG.md'),
    ['# CHANGELOG', '', fixtureSection('1.1.0', '2026-12-01', '- 补一条与提交标题无关的说明行'), old]
      .join('\n').replace('- 夹具条目：1.0.0 的另一处\n', ''), 'utf8');
  const delHash = commitFixture(dir, 'fix: 戊己纯删样本三', '2026-01-04T00:00:00');

  if (tagHead) gitFixture(dir, ['tag', 'v1.1.0']);
  return { dir, selfHash, plainHash, delHash };
}

/* 422 自指豁免生效：自己改了 CHANGELOG.md 的提交不进「新增未匹配」，单独记成 selfref */
testExtra('422 自指豁免：自己改过 CHANGELOG.md 的提交不算「新增未匹配」，单独记为 selfref', () => {
  const fx = makeChangelogFixture(true);
  try {
    const res = runChangelogCli(['--json'], fx.dir);
    assert.strictEqual(res.status, 0, '夹具仓库上应 exit 0，实际 ' + res.status + '\n' + res.out);
    const j = JSON.parse(res.out);
    const ver = j.perVersion.find((x) => x.version === '1.1.0');
    assert.ok(ver, '夹具里没有 v1.1.0 区间行：\n' + res.out);
    const row = ver.rows.find((r) => r.hash === fx.selfHash);
    assert.strictEqual(row && row.status, 'selfref',
      '自己改了 CHANGELOG 的提交应被判 selfref，实际 ' + JSON.stringify(row));
    assert.ok(!j.warns.some((w) => w.hash === fx.selfHash), '自指提交仍被列进「新增未匹配」warns');
    assert.deepStrictEqual(j.selfRecorded.map((s) => s.hash), [fx.selfHash],
      'selfRecorded 应只含这一笔自指提交，实际 ' + JSON.stringify(j.selfRecorded));
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

/* 423 防「豁免过度」——本切片最关键的一条：没改 CHANGELOG 的照报；
 * 只删一行的（新增行数 0）也不算「写了记载」。一个只看「文件名出现过」的实现会在这里露原形。 */
testExtra('423 豁免不过度：没改 CHANGELOG 的照报，只删一行的（新增行数 0）也不算已记载', () => {
  const fx = makeChangelogFixture(true);
  try {
    const res = runChangelogCli(['--json'], fx.dir);
    const j = JSON.parse(res.out);
    const ver = j.perVersion.find((x) => x.version === '1.1.0');
    const plainRow = ver.rows.find((r) => r.hash === fx.plainHash);
    const delRow = ver.rows.find((r) => r.hash === fx.delHash);
    assert.strictEqual(plainRow && plainRow.status, 'unmatched',
      '没改 CHANGELOG 且匹配不上的提交必须仍然报，实际 ' + JSON.stringify(plainRow));
    assert.ok(j.warns.some((w) => w.hash === fx.plainHash), '没改 CHANGELOG 的提交从 warns 里消失了 —— 豁免过度');
    assert.strictEqual(delRow && delRow.status, 'unmatched',
      '只删 CHANGELOG 一行的提交不算写了记载，必须仍然报，实际 ' + JSON.stringify(delRow));
    assert.ok(j.warns.some((w) => w.hash === fx.delHash), '纯删除被当成了「写了记载」（added === 0 的闸门失效）');
    assert.strictEqual(j.selfRecorded.length, 1, '夹具里应只有 1 笔自指提交，实际 ' + JSON.stringify(j.selfRecorded));
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

/* 424 e227957 已从基线移除：它现在能被匹配器命中（1.4.0 段逐字引用短 hash），不该再报「可以移除」 */
testExtra('424 e227957 已从基线移除且不再报「可以移除」：先证明 CHANGELOG 里还引用着它', () => {
  const baseline = JSON.parse(fs.readFileSync(join(REPO_ROOT, 'docs/CHANGELOG-AUDIT-BASELINE.json'), 'utf8'));
  assert.ok(!(baseline.entries || []).some((e) => e.hash === 'e227957'), 'e227957 仍在审计基线里（它已能被匹配器命中）');
  assert.ok(fs.readFileSync(join(REPO_ROOT, 'CHANGELOG.md'), 'utf8').indexOf('e227957') >= 0,
    'CHANGELOG 里已经找不到 e227957 —— 先证明它真被引用了，才允许把它从基线移走');
  const res = runChangelogCli(['--json']);
  assert.strictEqual(res.status, 0, '真仓库上应 exit 0，实际 ' + res.status + '\n' + res.out);
  const j = JSON.parse(res.out);
  assert.ok(!(j.staleBaseline || []).some((s) => s.hash === 'e227957'), 'e227957 仍被报成「可以移除」的基线条目');
  const row = j.perVersion.flatMap((x) => x.rows).find((r) => r.hash === 'e227957');
  assert.ok(row, 'e227957 不在任何版本区间里（tag 结构变了？）');
  assert.strictEqual(row.status, 'matched', 'e227957 应被匹配器命中，实际 ' + row.status);
});

/* 425 --pre-tag 不再整段跳过 WARN：只报当版区间（prevTag..HEAD）新增了几笔，不报历史累积 */
testExtra('425 --pre-tag 报「本版新增」而不是整段跳过：计数只覆盖 prevTag..HEAD', () => {
  const fx = makeChangelogFixture(false);
  try {
    const res = runChangelogCli(['--pre-tag'], fx.dir);
    assert.strictEqual(res.status, 0, '夹具 --pre-tag 应 exit 0，实际 ' + res.status + '\n' + res.out);
    assert.ok(res.out.indexOf('跳过 WARN 层') < 0, '--pre-tag 仍在整段跳过 WARN 层');
    const m = /本版新增：v1\.0\.0\.\.HEAD 区间 (\d+) 笔提交/.exec(res.out);
    assert.ok(m, '没有「本版新增：…区间 N 笔提交」这一行：\n' + res.out);
    assert.strictEqual(m[1], '3', '区间应覆盖 tag 之后的 3 笔提交（不是历史累积），实际 ' + m[1] + '\n' + res.out);
    assert.ok(/本版新增 2 笔未匹配提交/.test(res.out), '应报出区间内 2 笔未匹配（自指那笔不算）：\n' + res.out);
    /* 上面几条只看得到 counts.unmatched（由 rows 分类算出）与不严格的退出码，谁都看不见 warns
     * 数组本身：把「selfref 也算进 WARN」那种改法（脚本里 if (r.status === 'unmatched')
     * 改成 || r.status === 'selfref'）只让 warns 变长，counts.unmatched 不变、非 strict 下
     * exit 仍 0 —— 原来的断言全绿。所以这里真读 --json，直接咬 warns / selfRecorded。 */
    const jr = runChangelogCli(['--pre-tag', '--json'], fx.dir);
    assert.strictEqual(jr.status, 0, '夹具 --pre-tag --json 应 exit 0，实际 ' + jr.status + '\n' + jr.out);
    const j = JSON.parse(jr.out);
    assert.strictEqual(j.mode, 'pre-tag', '--pre-tag --json 的模式标记不对: ' + j.mode);
    assert.strictEqual(j.failed, false, '非 strict 下不该判失败: ' + JSON.stringify(j.fails));
    assert.ok(j.preTagWarn && j.preTagWarn.available === true, '本版新增统计不可用: ' + JSON.stringify(j.preTagWarn));
    assert.strictEqual(j.preTagWarn.prevTag, 'v1.0.0', '区间起点应是上一个 tag v1.0.0，实际 ' + j.preTagWarn.prevTag);
    assert.strictEqual(j.preTagWarn.total, 3, '区间应覆盖 3 笔提交，实际 ' + j.preTagWarn.total);
    assert.deepEqual(j.preTagWarn.counts,
      { matched: 0, exempt: 0, audited: 0, selfref: 1, unmatched: 2 },
      '区间分类计数不对: ' + JSON.stringify(j.preTagWarn.counts));
    // warns 必须恰好是那两笔真未匹配：自指那笔一旦混进来（被判 selfref 又塞进 WARN）这里就红
    const warnHashes = j.warns.map((w) => w.hash).sort();
    assert.deepEqual(warnHashes, [fx.plainHash, fx.delHash].sort(),
      'warns 不是「恰好两笔真未匹配」（自指那笔混进来了？）: ' + JSON.stringify(j.warns));
    assert.ok(!j.warns.some((w) => w.hash === fx.selfHash), '自指提交不该进 warns');
    // selfRecorded 里要有它，且只算本版
    assert.deepEqual(j.selfRecorded.map((s) => s.hash), [fx.selfHash],
      'selfRecorded 应只含本版那一笔自指提交: ' + JSON.stringify(j.selfRecorded));
    // strict 语义：warns 里真有两笔未匹配 → 升级为失败
    const jrs = runChangelogCli(['--pre-tag', '--json', '--strict'], fx.dir);
    assert.strictEqual(jrs.status, 1, '--strict 下有两笔未匹配应 exit 1，实际 ' + jrs.status + '\n' + jrs.out);
    const js = JSON.parse(jrs.out);
    assert.strictEqual(js.failed, true, '--strict 下 failed 应为 true');
    assert.strictEqual(js.warns.length, 2, '--strict 下 warns 应仍是那两笔，实际 ' + JSON.stringify(js.warns));
    // 人读输出那一行也留着（非 strict 下 WARN 不该把结论变红；数据侧由上面的 failed 断言盯）
    assert.ok(res.out.indexOf('PRE-TAG=PASS') >= 0, '非 strict 下 --pre-tag 不该因 WARN 变红：\n' + res.out);
    const real = runChangelogCli(['--pre-tag']);
    assert.strictEqual(real.status, 0, '真仓库 --pre-tag 应 exit 0，实际 ' + real.status + '\n' + real.out);
    assert.ok(/本版新增：v[0-9.]+\.\.HEAD 区间 \d+ 笔提交/.test(real.out), '真仓库没有「本版新增」那一行：\n' + real.out);
  } finally {
    fs.rmSync(fx.dir, { recursive: true, force: true });
  }
});

/* ===== v1.96.0 边界补钉：组合变异审计挖出的「单点看不见」边界 =====
 * 共同病根：临界值本身从没被测过，把 `<=` 改成 `<`（或反过来）测试全绿。
 * 每条都测「临界值上」和「临界值另一侧」各一次；纯函数一律经 window.__DSH_GITTREE_DEBUG__ 直接打。 */

/* 426 60 秒 / 60 分钟边界：formatSpan 的秒→分（client.js:2113 `total < 60`）、
 * 分→时（client.js:2116 `m < 60`），以及 relativeTime 的分→时（client.js:1990 `minutes < 60`）。
 * 三条里任何一条改 `<=`，这里就红：整 60 秒 / 60 分 / 60 分钟各自必须进位到上一档。 */
testExtra('426 60 秒 / 60 分边界两侧：59s / 1m 00s、59m 59s / 1h 00m、59 分钟前 / 1 小时前', () => {
  assert.equal(X.formatSpan(59000), '59s', '59 秒仍是秒档');
  assert.equal(X.formatSpan(60000), '1m 00s', '整 60 秒必须进位成分（total < 60 改成 <= 60 这里就红）');
  assert.equal(X.formatSpan(3599000), '59m 59s');
  assert.equal(X.formatSpan(3600000), '1h 00m', '整 60 分必须进位成时（m < 60 改成 <= 60 这里就红）');
  const now = 1700000000000;
  assert.equal(X.relativeTime(now - 59 * 60000, now), '59 分钟前');
  assert.equal(X.relativeTime(now - 60 * 60000, now), '1 小时前',
    '整 60 分钟必须进位成小时（minutes < 60 改成 <= 60 这里就红）');
  /* 同一个 `total < 60` 在 fmtDuration（client.js:3369，合并行耗时）里也有一份，且它没挂调试口：
   * 只能经合并行标题间接打。59 秒 →「· 59s」，整 60 秒 →「· 1m」（改成 <= 60 会写「· 60s」）。 */
  const mergeTitle = (elapsedMs) => {
    const tree = X.buildRelayTree(
      [toolResult(1, 5000000, 'subagent', { name: 'x' }, { callTime: 5000000 - elapsedMs })],
      [], null, null, [], 'zh',
    );
    const row = tree.rows.find((r) => r.glyph === 'merge');
    assert.ok(row, '前提不成立：没生成合并行（elapsed=' + elapsedMs + '）');
    return row.title;
  };
  assert.ok(/ · 59s$/.test(mergeTitle(59000)), '合并行耗时应是 59s，实际: ' + mergeTitle(59000));
  assert.ok(/ · 1m$/.test(mergeTitle(60000)),
    '整 60 秒必须写成 1m（fmtDuration 的 total < 60 改成 <= 60 这里就红），实际: ' + mergeTitle(60000));
});

/* 427 compactionRhythm 的 ratio 阈值（client.js:2196 `ratio <= 0.67`；上界 client.js:2195 `ratio >= 1.5`）。
 * 钉住的是「阈值落在 (0.6, 0.7]」这个窗口：0.6 必须 slowing、0.7 必须 steady。
 * 注意 ratio = Math.round(x*10)/10，永远只有一位小数，所以 0.67 这个字面值本身测不出来 ——
 * `<= 0.67` 与 `< 0.67` 对任何输入同结果（等价变异，任何断言都咬不住），能咬住的是窗口边界。 */
testExtra('427 compactionRhythm ratio 0.67 / 1.5 边界两侧', () => {
  const r06 = X.compactionRhythm([0, 60, 120, 180, 280, 380, 480]); // 前 3 间隔 60、后 3 间隔 100 → 0.6
  assert.equal(r06.ratio, 0.6);
  assert.equal(r06.trend, 'slowing', 'ratio 0.6 必须判 slowing');
  const r07 = X.compactionRhythm([0, 70, 140, 210, 310, 410, 510]); // 0.7，已越过阈值
  assert.equal(r07.ratio, 0.7);
  assert.equal(r07.trend, 'steady', 'ratio 0.7 必须判 steady（阈值被挪到 0.7 这里就红）');
  const r15 = X.compactionRhythm([0, 150, 300, 450, 550, 650, 750]);
  assert.equal(r15.ratio, 1.5);
  assert.equal(r15.trend, 'accelerating', 'ratio 正好 1.5 必须判 accelerating');
  const r14 = X.compactionRhythm([0, 140, 280, 420, 520, 620, 720]);
  assert.equal(r14.ratio, 1.4);
  assert.equal(r14.trend, 'steady', 'ratio 1.4 还没到 1.5，必须判 steady');
});

/* 428 compactionEffectiveness 的 successRate 阈值（client.js:2279 `successRate < 0.7`）。
 * successRate = round(分子/分母*100)/100，两位小数，0.70 是可达临界值：
 * 0.70 不算失败（healthy），0.69 才算（failing）。改 `<=` 时 0.70 会掉进 failing。 */
testExtra('428 compactionEffectiveness successRate 0.7 边界两侧', () => {
  const starts10 = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100]; // 10 次压缩
  const rate70 = X.compactionEffectiveness(
    starts10, [1000, 1000, 1000, 1000, 1000, 1000, 1000], X.compactionRhythm(starts10),
  );
  assert.equal(rate70.successRate, 0.7, '7/10 应得 0.70');
  assert.notStrictEqual(rate70.verdict, 'failing', '0.70 不满足 < 0.7，不许判 failing（改成 <= 0.7 这里就红）');
  assert.equal(rate70.verdict, 'healthy', '成功率够、收益比 1.0 → healthy');
  const starts100 = Array.from({ length: 100 }, (_, i) => i * 10);
  const rate69 = X.compactionEffectiveness(
    starts100, new Array(69).fill(1000), X.compactionRhythm(starts100),
  );
  assert.equal(rate69.successRate, 0.69);
  assert.equal(rate69.verdict, 'failing', '0.69 < 0.7 必须判 failing');
});

/* 429 retrySummaryText 的 kinds 门槛（client.js:2423 `total > 0 && kinds >= 1`）。
 * kinds=1 必须带「1 种原因」；kinds=0 / total=0 只说次数。改 `> 1` 时 kinds=1 掉进纯次数文案。 */
testExtra('429 retrySummaryText kinds=1 边界两侧', () => {
  assert.strictEqual(X.retrySummaryText({ total: 35, kinds: 1 }, 'zh'), '重试 35 次 · 1 种原因',
    'kinds=1 必须带上「1 种原因」（kinds >= 1 改成 > 1 这里就红）');
  assert.strictEqual(X.retrySummaryText({ total: 35, kinds: 1 }, 'en'), '35 retries · 1 reasons');
  assert.strictEqual(X.retrySummaryText({ total: 35, kinds: 0 }, 'zh'), '重试 35 次',
    'kinds=0 只说次数，不许补「0 种原因」');
  assert.strictEqual(X.retrySummaryText({ total: 0, kinds: 1 }, 'zh'), '重试 0 次',
    'total=0 时即使 kinds=1 也不拼原因（total > 0 是前提）');
});

/* 430 subagentDispatchStats 的 comparable 门槛（client.js:2366 `comparable: count >= 3`）。
 * count 正好 3 必须 comparable=true，count 2 仍是样本不足。改 `> 3` 时 count=3 掉成 false。 */
testExtra('430 subagentDispatchStats comparable count=3 边界两侧', () => {
  const c3 = X.subagentDispatchStats(dispatchFixture([1, 1, 1]));
  assert.equal(c3.count, 3);
  assert.strictEqual(c3.comparable, true, 'count 正好 3 就必须可上屏（count >= 3 改成 > 3 这里就红）');
  const c2 = X.subagentDispatchStats(dispatchFixture([1, 1]));
  assert.equal(c2.count, 2);
  assert.strictEqual(c2.comparable, false, 'count 2 仍算样本不足');
});

/* 431 两位数补零的 10 边界（client.js:2116 `s < 10`、2119 `mm < 10`、2476 pad2 的 `n < 10`）。
 * 9 要补零、10 不许补零；秒 / 分 / 时三个字段都打一遍。改成 `<= 10` 时 10 会变成 010。 */
testExtra('431 两位数补零 10 边界两侧：formatSpan 秒/分、clockHms 秒/分/时', () => {
  assert.equal(X.formatSpan(69000), '1m 09s');
  assert.equal(X.formatSpan(70000), '1m 10s', '满 10 秒不许再补零（s < 10 改成 <= 10 这里就红）');
  assert.equal(X.formatSpan(4200000), '1h 10m', '满 10 分不许再补零（mm < 10 改成 <= 10 这里就红）');
  assert.equal(X.clockHms(new Date(2020, 0, 1, 5, 6, 9).getTime()), '05:06:09');
  assert.equal(X.clockHms(new Date(2020, 0, 1, 5, 6, 10).getTime()), '05:06:10',
    '秒=10 不补零（pad2 的 n < 10 改成 <= 10 这里就红）');
  assert.equal(X.clockHms(new Date(2020, 0, 1, 10, 10, 10).getTime()), '10:10:10', '时/分=10 也不补零');
});

/* 432 同一次审计里同类的第 7 个边界：compactionEffectiveness 的空转门槛（client.js:2281 `tokenRatio < 0.7`）。
 * tokenRatio 与 ratio 同口径（Math.round(x*10)/10），只有一位小数：0.7 可达且必须不算空转（steady），
 * 下一档 0.6 才算（churning）。改 `<=` 时 0.7 掉进 churning，这里就红。 */
testExtra('432 compactionEffectiveness 空转判定 tokenRatio 0.7 边界两侧', () => {
  const starts = [0, 30, 60, 70, 80, 90]; // 间隔 30,30,10,10,10 → rhythm ratio 3.0 = accelerating
  const rhythm = X.compactionRhythm(starts);
  assert.equal(rhythm.trend, 'accelerating');
  const at070 = X.compactionEffectiveness(starts, [1000, 1000, 1000, 700, 700, 700], rhythm);
  assert.equal(at070.successRate, 1);
  assert.equal(at070.tokenRatio, 0.7);
  assert.strictEqual(at070.verdict, 'steady', '收益比正好 0.7 不满足 < 0.7，不是空转（改成 <= 0.7 这里就红）');
  const at060 = X.compactionEffectiveness(starts, [1000, 1000, 1000, 600, 600, 600], rhythm);
  assert.equal(at060.tokenRatio, 0.6, '收益比只有一位小数：0.6 是 0.7 的下一档');
  assert.equal(at060.verdict, 'churning', '0.6 < 0.7 且在加速 → 空转');
});


/* ===== 失效哨兵补钉：两条 :focus-visible 规则此前零断言（v1.97.0 审计）=====
 * 这两条规则**不**经过 all:unset，所以 319–323 的扫描集合（allUnsetClasses()）里根本没有它们：
 *   · .gt-sessions-list —— 只有 flex/overflow/padding/container-type，没有 all:unset；
 *   · .gt-row          —— 绝对定位 + 固定 height:26px + padding-right:8px，也没有 all:unset。
 * 而 client.js:4749-4752 的注释却声称「test 323 是这条的哨兵」。隔离副本实测四种变异
 * （删 outline-offset:-2px / 改 :2px / 加 padding:2px / 整条规则删除）全部 PASS 432/432
 * —— 注释是假哨兵。323 的 ALLOW 白名单本身没错，缺口在「被扫的集合」不含这两个类。
 * 修法（二选一里选第二种）：**不**把这两个类塞进 allUnsetClasses()（那会改掉 319 的语义，
 * 而且这两个类本来就没有 all:unset，塞进去等于撒谎），改为对这两条规则单独钉同一套契约。
 */
function assertNonLayoutFocusRing(selector) {
  const ALLOW = ['outline', 'outline-width', 'outline-style', 'outline-color', 'outline-offset', 'box-shadow'];
  const bodies = cssRuleBodies(selector);
  assert.ok(bodies.length >= 1,
    selector + ' 规则不存在 —— 键盘焦点完全不可见（整条规则被删这里就红）');
  bodies.forEach((body) => {
    const decls = body.split(';').map((d) => d.trim()).filter(Boolean);
    assert.ok(decls.length >= 2,
      selector + ' 至少要有「环可见」+「offset 负值」两条声明（少一条就是被改瘦了）: ' + body.trim());
    decls.forEach((d) => {
      const prop = d.split(':')[0].trim().toLowerCase();
      assert.ok(ALLOW.indexOf(prop) >= 0,
        selector + ' 用了占空间的属性 ' + prop + '（聚焦时元素会变形/挤动相邻元素）: ' + d);
    });
    // 环必须真的看得见：outline 有宽度，或 box-shadow 非 none
    const hasOutline = /(?:^|;|\s)outline\s*:\s*\d+(?:\.\d+)?px\s+(?:solid|dashed|dotted|double)\b/.test(body)
      || /(?:^|;|\s)outline-width\s*:\s*[1-9]/.test(body);
    const hasShadow = /(?:^|;|\s)box-shadow\s*:\s*(?!none\b)\S/.test(body);
    assert.ok(hasOutline || hasShadow,
      selector + ' 既没有带宽度 > 0 的 outline，也没有 box-shadow —— 环等于不存在: ' + body.trim());
    // 颜色必须走 --dsw- 变量：深浅主题下硬编码颜色必有一边看不清
    assert.ok(/var\(--dsw-[A-Za-z0-9-]+/.test(body),
      selector + ' 的焦点环没走 --dsw- 变量（硬编码颜色在深浅主题下必有一边看不清）: ' + body.trim());
    // offset 必须取负值：环画在盒内，不撑破相邻元素、不引出滚动条
    const off = /(?:^|;|\s)outline-offset\s*:\s*(-?\d+(?:\.\d+)?)(?:px)?\s*(?:;|$)/.exec(body);
    assert.ok(off, selector + ' 没有 outline-offset —— 焦点环会画到盒外（删掉 outline-offset 这里就红）: ' + body.trim());
    assert.ok(parseFloat(off[1]) < 0,
      selector + ' 的 outline-offset 必须取负值（环画在盒内，不挤动任何一行），实际 ' + off[1] + 'px（改成正值这里就红）');
  });
}

/* 433 .gt-sessions-list:focus-visible（client.js:4751）—— 列表本体有 padding:2px 0（4748），
 * 焦点规则里再加 padding / 改 width 会把行挤动；offset 取正数则环画到盒外、卖进滚动条。 */
testExtra('433 .gt-sessions-list:focus-visible 只改不占空间的属性，outline-offset 为负', () => {
  assertNonLayoutFocusRing('.gt-sessions-list:focus-visible');
});

/* 434 .gt-row:focus-visible（client.js:4576）—— 审计顺带发现的同类缺口（**没有**哨兵注释）。
 * 行是绝对定位 + 固定 height:26px + padding-right:8px（4572）：焦点规则里加 padding 会把
 * 26px 的行撑开、与相邻行错位；改 width/margin 同理。 */
testExtra('434 .gt-row:focus-visible 只改不占空间的属性，outline-offset 为负', () => {
  assertNonLayoutFocusRing('.gt-row:focus-visible');
});

/* 435 工具结果行的 kind 闸门：node.kind 必须**正好**是 'tool-result'。
 * 闸门在 client.js:3827-3828 的兜底（`if (kind !== 'turn-max-tokens' && kind !== 'unknown') return;`）：
 * 无 kind / 'tool' / 'tool-call' 都不匹配前面任何一个 kind 分支（3607 的 'tool-result'、3704 的
 * 'user'、3722 的 'assistant'、3779 的 'turn-end'、3818 的 'command' …），落到这一行**整行被丢掉**；
 * 'command' 能出一行但渲染成 xref，argsRaw 与 isError 全丢（只留 node.command/name）。
 * index.js:1752-1755 的注释就是这么写的（「无 kind / tool / tool-call 会被整行丢掉」），
 * 而审计前**没有任何用例真喂过这三种 kind**（grep 只命中注释本身）。放宽 3828 的判定时
 * logic 432/432 + apps-host 534 ok 全绿 —— 所以这里真喂一遍。
 * 正对照（kind:'tool-result' 出 1 行）必须先立住，否则「0 行」也可能只是用例自己写坏了。 */
testExtra('435 工具结果行的 kind 闸门：无 kind / tool / tool-call 整行丢掉，tool-result 出 1 行', () => {
  const mk = (kind) => {
    const node = { seq: 5, time: 1000, callId: 'c-5', name: 'read', argsRaw: '{"path":"a.txt"}', isError: true };
    if (kind !== undefined) node.kind = kind;
    return node;
  };
  const rowsFor = (kind) => X.buildRelayTree([mk(kind)], [], []).rows;
  // 正对照：只有 'tool-result' 才出行，且 argsRaw / isError 必须原样带到行上
  const hit = rowsFor('tool-result');
  assert.equal(hit.length, 1, 'kind:tool-result 必须出 1 行（正对照不成立 = 本用例写坏了）');
  assert.equal(hit[0].name, 'read');
  assert.strictEqual(hit[0].isError, true, 'isError 必须原样带到行上（丢了说明配对路径被改坏）');
  // 三种「被整行丢掉」的 kind
  [[undefined, '无 kind'], ['tool', "kind:'tool'"], ['tool-call', "kind:'tool-call'"]].forEach(([k, label]) => {
    assert.equal(rowsFor(k).length, 0,
      label + ' 必须整行丢掉（放宽 client.js:3828 的 kind 判定这里就红）');
  });
  // 'command' 能出行，但走的是 xref 分支、丢掉 argsRaw 与 isError —— 与 tool-result 不是同一条路
  const cmd = rowsFor('command');
  assert.equal(cmd.length, 1, "kind:'command' 能出 1 行");
  assert.equal(cmd[0].glyph, 'xref', "kind:'command' 必须走 xref 分支");
  assert.notEqual(cmd[0].glyph, hit[0].glyph, 'command 与 tool-result 的 glyph 必须不同（否则两种 kind 无法从行上区分）');
  assert.strictEqual(cmd[0].isError, false, "kind:'command' 丢掉 isError（恒 false）");
  assert.equal(cmd[0].detail, '', "kind:'command' 丢掉 argsRaw（detail 取 node.command/message，不取 argsRaw）");
});

/* 436 第三份手抄表也要钉：scripts/audit-sort-keys.mjs 的 SORT_KEYS 必须与
 *     SESSION_SORT_KEYS 逐字一致（**含顺序**）。
 * 背景：排序键在仓库里有三份手抄表 —— index.js 的 SESSION_SORT_KEYS（权威源）、
 * client.js 的下拉框键表、scripts/audit-sort-keys.mjs 的 SORT_KEYS。278 钉的是
 * 「客户端 <-> index.js」、279 钉的是「下拉框 <-> 客户端」，**第三份谁都没钉**：
 * v1.99.0 那次 bug 就是 audit 停在 17 键、其余两份 18 键，整套测试全绿，事后靠人读
 * 文档才发现（docs/APPS.md 自己也写着「--self-test 不会替你比对这两份手抄表」）。
 * 这条用例把第三份接进来：同样的漂移现在会直接变红，不必再靠人眼。
 *
 * 读法照 278（三份都是模块内 const，都没导出，源码文本是唯一真源），区别是 audit 的数组
 * 是多行的带引号字面量，所以按字符扫一遍：跳过行注释与块注释、收集引号里的键名、
 * 遇到收尾的 ] 就停 —— 不猜展开运算符，也不依赖缩进/换行格式。 */
testExtra('436 audit 脚本的 SORT_KEYS 与 SESSION_SORT_KEYS 逐字一致（含顺序）', () => {
  const auditSrc = fs.readFileSync(new URL('../scripts/audit-sort-keys.mjs', import.meta.url), 'utf8');
  const start = auditSrc.search(/const SORT_KEYS = \[/);
  assert.notStrictEqual(start, -1, 'scripts/audit-sort-keys.mjs 里找不到 SORT_KEYS 定义');
  const auditKeys = [];
  let index = auditSrc.indexOf('[', start) + 1;
  assert.ok(index > 0, 'SORT_KEYS 的左方括号没找到');
  while (index < auditSrc.length) {
    const char = auditSrc[index];
    if (char === ']') break;
    if (char === '/' && auditSrc[index + 1] === '/') {
      const end = auditSrc.indexOf('\n', index);
      if (end < 0) break;
      index = end + 1;
      continue;
    }
    if (char === '/' && auditSrc[index + 1] === '*') {
      const end = auditSrc.indexOf('*/', index + 2);
      if (end < 0) break;
      index = end + 2;
      continue;
    }
    if (char === "'" || char === '"') {
      const quote = char;
      let end = index + 1;
      let text = '';
      while (end < auditSrc.length && auditSrc[end] !== quote) {
        text += auditSrc[end];
        end += 1;
      }
      auditKeys.push(text);
      index = end + 1;
      continue;
    }
    index += 1;
  }
  assert.ok(auditKeys.length > 0, 'SORT_KEYS 里一个键都没解析出来（数组写法变了？）');
  assert.deepEqual(auditKeys, X.SESSION_SORT_KEYS,
    '第三份手抄表与 SESSION_SORT_KEYS 不一致：audit [' + auditKeys.join(',')
    + '] / 客户端 [' + X.SESSION_SORT_KEYS.join(',') + ']');
});

/* ── 437~445 三处字段假设缺陷（v1.102.0 补钉）────────────────────────────────
 * 三个缺陷都是「读了一个不存在的字段 / 读了一个不存在的 type / 把一个不知道写成成功」，
 * 由全量盘数据穷举发现（1350 个会话、955136 条记录、逐帧解压）：
 *   · 缺陷一：compaction/start.data.reason 出现 **0 次**（6725 条 start 的 data 只有
 *     {compactionId, turn[, sourceCommandId]}）；真正的失败信号是 compaction/end.data.error
 *     （6723 条 end 里 2667 条带 error = 39.67%，实测全是字符串）。
 *   · 缺陷二：type === 'command' 出现 **0 次**（真实是 command/run 23 + command/done 23）。
 *   · 缺陷三：127938 个 tool/call 里有 3 个没等到 result，旧代码把它们写成 isError: false。
 * 全部钉在导出的纯函数 mapRecords 上：不读盘、不建路由、任何机器上同一结论。
 * 回退验证（逐个改动单独回退，确认对应断言变红）见 CHANGELOG 那一版的重跑记录。
 */
const MAP_LINES_OF = (records) => records.map((r) => JSON.stringify(r));
const mapRecordsOrDie = (records) => {
  assert.ok(HOST && typeof HOST.mapRecords === 'function',
    'index.js 没有导出 mapRecords' + (HOST_ERR ? '：' + HOST_ERR : ''));
  return HOST.mapRecords(MAP_LINES_OF(records), undefined);
};
const oneCompactionNode = (records) => {
  const out = mapRecordsOrDie(records);
  assert.strictEqual(out.nodes.length, 1,
    '应当恰好 1 个压缩节点，实际 ' + JSON.stringify(out.nodes));
  return out.nodes[0];
};

/* 437 缺陷一正例：compaction/end.data.error 真的被读到，节点标 failed 并带上错误串。
 * 回退 = 删掉 compaction/end 分支（或退回只读 start.reason）：这条立刻红。 */
testExtra('437 compaction/end.data.error → 压缩节点 failed=true 且 error 原样（以前这个字段没人读）', () => {
  const node = oneCompactionNode([
    { type: 'compaction/start', seq: 1, time: 1000, data: { compactionId: 'k1', turn: 3 } },
    { type: 'compaction/end', seq: 2, time: 1200, data: { compactionId: 'k1', turn: 3, error: 'Connection error.' } },
  ]);
  assert.strictEqual(node.kind, 'compaction');
  assert.strictEqual(node.failed, true, 'failed 必须是 true：' + JSON.stringify(node));
  assert.strictEqual(node.error, 'Connection error.');
  assert.strictEqual(node.turn, 3);
  assert.ok(!('tokens' in node), '没有 summary 就不许有 tokens：' + JSON.stringify(node));
});

/* 438 反例：不带 error 的 end 不许「补一个 false」—— 键必须缺席（真实成功时才由 summary 出 token）。 */
testExtra('438 不带 error 的 compaction/end：failed / error 键缺席（不是 false —— 不伪造「成功」）', () => {
  const node = oneCompactionNode([
    { type: 'compaction/start', seq: 1, time: 1000, data: { compactionId: 'k2', turn: 1 } },
    { type: 'compaction/end', seq: 2, time: 1200, data: { compactionId: 'k2', turn: 1 } },
  ]);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(node, 'failed'), false,
    'failed 不许出现：' + JSON.stringify(node));
  assert.strictEqual(Object.prototype.hasOwnProperty.call(node, 'error'), false,
    'error 不许出现：' + JSON.stringify(node));
});

/* 439 end 只补标记、不产节点：两个不同 compactionId → 2 个节点（不是 3 行），失败的只有 k1。 */
testExtra('439 compaction/end 不产节点、不计 totalRecords：2 次压缩仍是 2 个节点，只有带 error 那条 failed', () => {
  const out = mapRecordsOrDie([
    { type: 'compaction/start', seq: 1, time: 1000, data: { compactionId: 'k1' } },
    { type: 'compaction/end', seq: 2, time: 1200, data: { compactionId: 'k1', error: 'boom' } },
    { type: 'compaction/start', seq: 4, time: 1400, data: { compactionId: 'k2' } },
    { type: 'compaction/end', seq: 5, time: 1500, data: { compactionId: 'k2' } },
  ]);
  assert.strictEqual(out.nodes.length, 2, JSON.stringify(out.nodes));
  assert.strictEqual(out.totalRecords, 2, 'totalRecords 只数节点，不数 end');
  assert.strictEqual(out.nodes[0].failed, true);
  assert.ok(!('failed' in out.nodes[1]), 'k2 没 error 就不许有 failed：' + JSON.stringify(out.nodes[1]));
});

/* 440 孤儿 end（没有 start）：不建节点 —— end 不带任何代价，凭空一行等于多报一次压缩。 */
testExtra('440 孤儿 compaction/end（没有 start）：不产节点、totalRecords=0（不凭空多一次压缩）', () => {
  const out = mapRecordsOrDie([
    { type: 'compaction/end', seq: 1, time: 1000, data: { compactionId: 'k-orphan', error: 'Connection error.' } },
  ]);
  assert.strictEqual(out.nodes.length, 0, JSON.stringify(out.nodes));
  assert.strictEqual(out.totalRecords, 0);
});

/* 441 缺陷二：真实类型 command/run + command/done **当前不映射**（已知缺口，46 条）。
 * 这条钉的是「别以为能看到斜杠命令」：接上去要动 client 渲染，谁接了谁就得改这条。 */
testExtra('441 真实类型 command/run + command/done 都不产节点（已知缺口，注释已标 0 覆盖 / 不触发）', () => {
  const out = mapRecordsOrDie([
    { type: 'command/run', seq: 1, time: 1000, data: { commandId: 'cmd-1', name: 'roles', args: ' planner x' } },
    { type: 'command/done', seq: 2, time: 1100, data: { commandId: 'cmd-1', kind: 'success', text: 'ok' } },
  ]);
  assert.strictEqual(out.nodes.length, 0, JSON.stringify(out.nodes));
  assert.strictEqual(out.totalRecords, 0);
});

/* 442 那个分支只被一个真实数据里不存在的 type 触发：合成一条 type:'command' 才出得了行。 */
testExtra("442 type === 'command' 分支只能被真实数据里不存在的 type 触发（合成一条才出 kind=command）", () => {
  const out = mapRecordsOrDie([
    { type: 'command', seq: 1, time: 1000, data: { command: 'goal' } },
  ]);
  assert.strictEqual(out.nodes.length, 1, JSON.stringify(out.nodes));
  assert.strictEqual(out.nodes[0].kind, 'command');
  assert.strictEqual(out.nodes[0].command, 'goal');
});

/* 443 缺陷三（核心铁律）：没等到结果的调用**不设 isError** —— 未知就是未知。 */
testExtra('443 未配对 tool/call：兜底节点不带 isError 键（未知，不是 false），其余字段照旧', () => {
  const out = mapRecordsOrDie([
    { type: 'tool/call', seq: 2, time: 1000, data: { callId: 'c-x', name: 'pwsh', arguments: '{"command":"ls -la"}' } },
  ]);
  assert.strictEqual(out.nodes.length, 1);
  const node = out.nodes[0];
  assert.strictEqual(Object.prototype.hasOwnProperty.call(node, 'isError'), false,
    'isError 必须缺席（以前是固定 false）：' + JSON.stringify(node));
  assert.strictEqual(node.kind, 'tool-result');
  assert.strictEqual(node.callId, 'c-x');
  assert.strictEqual(node.name, 'pwsh');
  assert.strictEqual(node.argsRaw, '{"command":"ls -la"}');
  assert.strictEqual(out.totalRecords, 1);
});

/* 444 正对照：配对成功的路径不许被上一条改坏 —— isError 仍是真布尔。 */
testExtra('444 配对成功的 tool/result 仍给布尔 isError（false / true 都是真判断），没被缺陷三的修法改坏', () => {
  const out = mapRecordsOrDie([
    { type: 'tool/call', seq: 1, time: 1000, data: { callId: 'a', name: 'read' } },
    { type: 'tool/result', seq: 2, time: 1001, data: { callId: 'a', message: { isError: false } } },
    { type: 'tool/call', seq: 3, time: 1002, data: { callId: 'b', name: 'grep' } },
    { type: 'tool/result', seq: 4, time: 1003, data: { callId: 'b', message: { isError: true } } },
  ]);
  const byCall = {};
  out.nodes.forEach((n) => { byCall[n.callId] = n; });
  assert.strictEqual(byCall.a.isError, false, JSON.stringify(byCall.a));
  assert.strictEqual(byCall.b.isError, true, JSON.stringify(byCall.b));
});

/* 445 错误串的边界：超长只留 200 字符（带省略号），非字符串也照样标 failed。 */
testExtra('445 compaction/end 的 error 只留 200 字符（超长截断）、非字符串也标 failed', () => {
  const long = 'x'.repeat(500);
  const cut = oneCompactionNode([
    { type: 'compaction/start', seq: 1, time: 1000, data: { compactionId: 'k1' } },
    { type: 'compaction/end', seq: 2, time: 1200, data: { compactionId: 'k1', error: long } },
  ]);
  assert.strictEqual(cut.failed, true);
  assert.strictEqual(cut.error.length, 201, '200 字符 + 省略号，实际 ' + cut.error.length);
  assert.ok(cut.error.slice(-1) === '…', JSON.stringify(cut.error.slice(-3)));
  const obj = oneCompactionNode([
    { type: 'compaction/start', seq: 1, time: 1000, data: { compactionId: 'k2' } },
    { type: 'compaction/end', seq: 2, time: 1200, data: { compactionId: 'k2', error: { message: 'io' } } },
  ]);
  assert.strictEqual(obj.failed, true);
  assert.ok(String(obj.error).indexOf('io') >= 0, JSON.stringify(obj));
});

/* ── 446~451 两个新维度接进排序键（18 → 20）───────────────────────────────
 * 背景：resultCharsPerCall（每次工具调用平均返回多少字符）与 stepMedianMs（一个推理步骤的
 * 耗时中位数）在 v1.102.0 已经算出来、也进了 /sessions 响应，但**故意没加进排序键** ——
 * 加一个排序键要同时改三份手抄表（index.js / client.js / scripts/audit-sort-keys.mjs）、
 * 中英文案，还要跟着改审计脚本里描述键数的那些句子。这一版把它们接进去（18 → 20）。
 *
 * 这组断言守四件事：
 *   · 三份手抄表**仍是 20 键、逐字同序**（278 只钉客户端↔Host，436 只钉 audit↔客户端，
 *     这条把三份放在一起数一次，任何一份退回 19 键都红）；
 *   · 位置：resultCharsPerCall 紧跟 eventsPerCall（同属「一次调用」口径）、stepMedianMs
 *     紧跟 jobDurationMs（同属墙钟耗时），callGapCv 仍是最后一个键（373 的现场锚点）；
 *   · 每个键都有非空的 zh / en 文案，且两个新键的文案**只描述量、不判好坏**；
 *   · 排序真的可用：0 是有效观测（不沉底），null 两个方向都排末尾。
 * 两个新键在行上没有常驻格（与 llmRetries / jobDurationMs 同类，见 388 的「其余 13 个键」）。
 */

/* 446 三份手抄表都是 25 键、逐字同序。改任一份的顺序或漏一个键都会在这里红。 */
testExtra('446 三份排序键表都是 25 键且逐字同序（Host / 客户端 / audit）', () => {
  const hostSrc = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  const m = hostSrc.match(/const SESSION_SORT_KEYS = \[([^\]]*)\]/);
  assert.ok(m, 'index.js 里找不到 SESSION_SORT_KEYS 定义');
  const hostKeys = m[1].split(',')
    .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
    .filter((s) => s.length > 0);
  const auditSrc = fs.readFileSync(new URL('../scripts/audit-sort-keys.mjs', import.meta.url), 'utf8');
  const start = auditSrc.search(/const SORT_KEYS = \[/);
  assert.notStrictEqual(start, -1, 'scripts/audit-sort-keys.mjs 里找不到 SORT_KEYS 定义');
  const open = auditSrc.indexOf('[', start);
  const close = auditSrc.indexOf(']', open);
  assert.ok(open > 0 && close > open, 'SORT_KEYS 的方括号没配对');
  const auditKeys = [];
  const re = /'([A-Za-z0-9_]+)'/g;
  let hit;
  const body = auditSrc.slice(open + 1, close);
  while ((hit = re.exec(body)) !== null) auditKeys.push(hit[1]);
  assert.strictEqual(hostKeys.length, 26, 'Host 排序键数不是 26: ' + hostKeys.join(','));
  assert.strictEqual(X.SESSION_SORT_KEYS.length, 26,
    '客户端排序键数不是 26: ' + X.SESSION_SORT_KEYS.join(','));
  assert.strictEqual(auditKeys.length, 26, 'audit 排序键数不是 26: ' + auditKeys.join(','));
  assert.deepEqual(X.SESSION_SORT_KEYS, hostKeys,
    '客户端与 Host 的排序键表不一致：' + X.SESSION_SORT_KEYS.join(',') + ' / ' + hostKeys.join(','));
  assert.deepEqual(auditKeys, hostKeys,
    'audit 与 Host 的排序键表不一致：' + auditKeys.join(',') + ' / ' + hostKeys.join(','));
  ['resultCharsPerCall', 'stepMedianMs', 'argsCharsPerCall', 'streamElsPerMsg'].forEach((k) => {
    assert.ok(hostKeys.indexOf(k) >= 0, 'Host 缺新键 ' + k);
    assert.ok(auditKeys.indexOf(k) >= 0, 'audit 缺新键 ' + k);
  });
});

/* 447 位置：语义分组 + callGapCv 的末端锚点。回退成「简单怼末尾」这里会红。 */
testExtra('447 新键位置：resultCharsPerCall 紧跟 eventsPerCall、stepMedianMs 紧跟 jobDurationMs、callGapCv 仍是最后一个', () => {
  const keys = Array.from(X.SESSION_SORT_KEYS);
  const at = (k) => {
    const i = keys.indexOf(k);
    assert.ok(i >= 0, '排序键表里没有 ' + k);
    return i;
  };
  assert.strictEqual(keys[at('eventsPerCall') + 1], 'resultCharsPerCall',
    'resultCharsPerCall 必须紧跟 eventsPerCall（两者共用「工具调用条数」这个分母）: ' + keys.join(','));
  assert.strictEqual(keys[at('tokenInputPerEvent') - 1], 'readLinesMed',
    '本版在 resultCharsPerCall 与 tokenInputPerEvent 之间插入 readLinesMed（同属内容体量），锚点改指新邻居: ' + keys.join(','));
  assert.strictEqual(keys[at('jobDurationMs') + 1], 'stepMedianMs',
    'stepMedianMs 必须紧跟 jobDurationMs（两者同属墙钟耗时）: ' + keys.join(','));
  assert.strictEqual(keys[keys.length - 1], 'callGapCv',
    '列表最后一个键必须仍是 callGapCv（373 号用例的现场锚点）: ' + keys[keys.length - 1]);
});

/* 448 每个键都有非空的双语文案；两个新键的文案与映射逐字钉住。 */
testExtra('448 26 个排序键每个都有非空的 zh / en 文案，新键的文案与映射逐字可用', () => {
  assert.strictEqual(X.SESSION_SORT_KEYS.length, 26, '排序键数变了: ' + X.SESSION_SORT_KEYS.length);
  X.SESSION_SORT_KEYS.forEach((k) => {
    const labelKey = X.SESSION_SORT_LABELS[k];
    assert.ok(labelKey, '排序键缺文案键（下拉里会出现一行空白）: ' + k);
    ['zh', 'en'].forEach((lang) => {
      const txt = X.STRINGS[lang][labelKey];
      assert.strictEqual(typeof txt, 'string', lang + ' 缺文案: ' + labelKey);
      assert.ok(txt.trim().length > 0, lang + ' 文案是空串: ' + labelKey);
      assert.ok(X.t(lang, labelKey).length > 0, lang + ' 的 t() 解析不出非空文本: ' + labelKey);
    });
  });
  assert.strictEqual(X.SESSION_SORT_LABELS.resultCharsPerCall, 'sessionsSortResultCharsPerCall',
    'resultCharsPerCall 的文案键被改了（279 靠它把下拉接到 STRINGS）');
  assert.strictEqual(X.STRINGS.zh.sessionsSortResultCharsPerCall, '每次返回字数',
    'zh 文案: ' + X.STRINGS.zh.sessionsSortResultCharsPerCall);
  assert.strictEqual(/chars/i.test(X.STRINGS.en.sessionsSortResultCharsPerCall), true,
    'en 文案应写清量的是字符数: ' + X.STRINGS.en.sessionsSortResultCharsPerCall);
  assert.strictEqual(X.SESSION_SORT_LABELS.stepMedianMs, 'sessionsSortStepMedianMs',
    'stepMedianMs 的文案键被改了');
  assert.strictEqual(X.STRINGS.zh.sessionsSortStepMedianMs, '步骤耗时中位数',
    'zh 文案: ' + X.STRINGS.zh.sessionsSortStepMedianMs);
  assert.strictEqual(/median/i.test(X.STRINGS.en.sessionsSortStepMedianMs), true,
    'en 文案应写清是「中位数」: ' + X.STRINGS.en.sessionsSortStepMedianMs);
});

/* 449 resultCharsPerCall 真的能排：0 是有效观测（不沉底），null / 缺失两个方向都排末尾。
 * 回退＝把 0 当 null（typeof === 'number' 改成 v > 0）这里就红。 */
testExtra('449 resultCharsPerCall 能排序：0 参与排序、null 与缺失一律排末尾（asc / desc 都是）', () => {
  const rows = [
    { id: 'nil', resultCharsPerCall: null },
    { id: 'zero', resultCharsPerCall: 0 },
    { id: 'big', resultCharsPerCall: 9000 },
    { id: 'small', resultCharsPerCall: 12 },
    { id: 'missing' },
  ];
  assert.deepEqual(X.sortSessions(rows, 'resultCharsPerCall', 'desc').map((s) => s.id),
    ['big', 'small', 'zero', 'nil', 'missing'],
    'desc 顺序: ' + X.sortSessions(rows, 'resultCharsPerCall', 'desc').map((s) => s.id).join(','));
  assert.deepEqual(X.sortSessions(rows, 'resultCharsPerCall', 'asc').map((s) => s.id),
    ['zero', 'small', 'big', 'nil', 'missing'],
    'asc 顺序: ' + X.sortSessions(rows, 'resultCharsPerCall', 'asc').map((s) => s.id).join(','));
  // 0 不是「没量到」：desc 里它必须排在那两个 null 前面（拿 0 当 null 会把它压到末尾）
  const desc = X.sortSessions(rows, 'resultCharsPerCall', 'desc').map((s) => s.id);
  assert.ok(desc.indexOf('zero') < desc.indexOf('nil'), '0 被当成 null 沉底了: ' + desc.join(','));
  assert.strictEqual(X.isSessionSortKey('resultCharsPerCall'), true,
    'isSessionSortKey 拒了 resultCharsPerCall（onChange 会把用户的选项打回 burn）');
});

/* 450 stepMedianMs 同理（中位数可能带 .5，比较必须按数值而不是字符串）。 */
testExtra('450 stepMedianMs 能排序：0 与 .5 都参与、null 排末尾，且按数值比较', () => {
  const rows = [
    { id: 'nil', stepMedianMs: null },
    { id: 'zero', stepMedianMs: 0 },
    { id: 'half', stepMedianMs: 150.5 },
    { id: 'big', stepMedianMs: 2000 },
    { id: 'missing' },
  ];
  assert.deepEqual(X.sortSessions(rows, 'stepMedianMs', 'desc').map((s) => s.id),
    ['big', 'half', 'zero', 'nil', 'missing'],
    'desc 顺序: ' + X.sortSessions(rows, 'stepMedianMs', 'desc').map((s) => s.id).join(','));
  assert.deepEqual(X.sortSessions(rows, 'stepMedianMs', 'asc').map((s) => s.id),
    ['zero', 'half', 'big', 'nil', 'missing'],
    'asc 顺序: ' + X.sortSessions(rows, 'stepMedianMs', 'asc').map((s) => s.id).join(','));
  assert.strictEqual(X.isSessionSortKey('stepMedianMs'), true,
    'isSessionSortKey 拒了 stepMedianMs（onChange 会把用户的选项打回 burn）');
});

/* 451 两个新键的文案只描述量、不判好坏（同 396 / 397 / 398 那把尺子）。
 * 返回字数多 / 一步耗时长都可能正是对的（读长文档、跑大工具），文案不许替用户下判断。 */
testExtra('451 resultCharsPerCall / stepMedianMs 文案只描述量、中英都不含评价词', () => {
  const bannedZh = ['好', '坏', '差', '低效', '高效', '慢', '拖沓', '卡顿', '性能', '质量', '健康', '稳定', '可靠', '失败', '错误', '风险', '优秀'];
  const bannedEn = ['good', 'bad', 'worst', 'best', 'efficien', 'slow', 'fast', 'quality', 'health', 'stable', 'fail', 'error', 'risk', 'brittle', 'poor', 'waste'];
  ['resultCharsPerCall', 'stepMedianMs'].forEach((k) => {
    const labelKey = X.SESSION_SORT_LABELS[k];
    const zh = String(X.STRINGS.zh[labelKey]);
    const en = String(X.STRINGS.en[labelKey]).toLowerCase();
    bannedZh.forEach((w) => assert.strictEqual(zh.indexOf(w), -1,
      k + ' 的 zh 文案出现评价词「' + w + '」: ' + zh));
    bannedEn.forEach((w) => assert.strictEqual(en.indexOf(w), -1,
      k + ' 的 en 文案出现评价词「' + w + '」: ' + en));
  });
  // 正对照：两个键都点名了量的是什么（退化成空壳或换成「尝试」也算没接上）
  assert.ok(X.STRINGS.zh.sessionsSortResultCharsPerCall.indexOf('字数') >= 0,
    'zh 文案应写清量的是字数: ' + X.STRINGS.zh.sessionsSortResultCharsPerCall);
  assert.ok(X.STRINGS.zh.sessionsSortStepMedianMs.indexOf('中位数') >= 0,
    'zh 文案应写清量的是中位数: ' + X.STRINGS.zh.sessionsSortStepMedianMs);
});

/* ── 452~459 双口径复核之后接线（20 → 22）──────────────────────────────
 * 背景：v1.84.0 已经把四个维度（argsCharsPerCall / asstCharsPerMsg / outputTokensPerMsg /
 * streamElsPerMsg）算出来、也发进了 /sessions 响应，但**故意没进排序键** —— v1.103.0 刚把
 * 「双口径」（window 200 个会话 + full 全量）机制化，这一版是它第一次真用。
 *
 * 复核命令：node scripts/audit-sort-keys.mjs --lens both --skip-overlap
 * 结果（max|rho|，window / full；任一 > 0.8 即驳回）：
 *   argsCharsPerCall    0.7384 / 0.6637  → 通过
 *   streamElsPerMsg     0.3952 / 0.4686  → 通过
 *   asstCharsPerMsg     0.9173 / 0.8950  → 驳回（与 outputTokensPerMsg 共线）
 *   outputTokensPerMsg  0.9173 / 0.8950  → 驳回（同一对里的另一个）
 * 所以这一版只接 2 个键（20 → 22），**被驳回的两个不许被接进来** —— 452 专门钉这件事。
 *
 * 这组断言守五件事：
 *   · 键数 22，且被驳回的两个不在任何一份手抄表里（三份都查）；
 *   · 位置：argsCharsPerCall 紧跟 callDensityTrend（同属「一次工具调用」口径）、
 *     streamElsPerMsg 紧跟 userMessageShare（按单位计的条数），callGapCv 仍是最后一个；
 *   · 每个新键都有非空双语文案，且文案只描述量、不判好坏；
 *   · 排序真的可用：0 是有效观测（不沉底）、小数按数值比、null 两个方向都排末尾；
 *   · 新键在行上不出值格（342 的前提：同一个数字不许出现两次）；
 *   · 被驳回不等于被删数据：Host 的 publicSession 仍在发那两个字段。
 */

/* 452 键数 26（20 + 双口径通过的四个 + 流式延迟族一个 + 本版 readLinesMed 一个）；
 * 通过的四个（上一版再加两个、本版再加一个）在三份表里都有；被驳回的两个在三份表里都没有。
 * ⚠️ 本版只改**期望条数**（25 → 26）：这条断言的判据仍是「通过的都在、驳回的都不在」，
 * 452 的历史口径（20 → 22 那批的位置）由 453 与 474 继续盯。 */
testExtra('452 排序键 26 个：通过复核的四个三份表齐备，被驳回的两个三份表都没有', () => {
  assert.strictEqual(X.SESSION_SORT_KEYS.length, 26,
    '排序键数应为 26（20 + 双口径通过的四个 + 流式延迟族的一个 + 本版 readLinesMed）: ' + X.SESSION_SORT_KEYS.join(','));

  const hostSrc452 = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  const hostMatch = hostSrc452.match(/const SESSION_SORT_KEYS = \[([^\]]*)\]/);
  assert.ok(hostMatch, 'index.js 里找不到 SESSION_SORT_KEYS 定义');
  const hostKeys452 = hostMatch[1].split(',')
    .map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter((s) => s.length > 0);
  const auditSrc452 = fs.readFileSync(new URL('../scripts/audit-sort-keys.mjs', import.meta.url), 'utf8');
  const auditOpen = auditSrc452.search(/const SORT_KEYS = \[/);
  assert.notStrictEqual(auditOpen, -1, 'scripts/audit-sort-keys.mjs 里找不到 SORT_KEYS 定义');
  const auditBracket = auditSrc452.indexOf('[', auditOpen);
  const auditClose = auditSrc452.indexOf(']', auditBracket);
  const auditKeys452 = [];
  const re452 = /'([A-Za-z0-9_]+)'/g;
  const auditBody452 = auditSrc452.slice(auditBracket + 1, auditClose);
  let hit452;
  while ((hit452 = re452.exec(auditBody452)) !== null) auditKeys452.push(hit452[1]);
  const tables = { host: hostKeys452, client: Array.from(X.SESSION_SORT_KEYS), audit: auditKeys452 };
  ['argsCharsPerCall', 'streamElsPerMsg', 'toolLatencyMedianMs', 'reasoningShare'].forEach((k) => {
    Object.keys(tables).forEach((name) => {
      assert.ok(tables[name].indexOf(k) >= 0, name + ' 的键表缺了通过复核的 ' + k);
    });
  });
  ['asstCharsPerMsg', 'outputTokensPerMsg'].forEach((k) => {
    Object.keys(tables).forEach((name) => {
      assert.strictEqual(tables[name].indexOf(k), -1,
        name + ' 的键表里出现了被驳回的 ' + k + '（双口径 |rho| 0.92 上下，共线）');
    });
  });
});

/* 453 位置：两个新键按「同一个分母相邻」插进去，callGapCv 的末端锚点不动。 */
testExtra('453 新键位置：argsCharsPerCall 紧跟 callDensityTrend、streamElsPerMsg 紧跟 userMessageShare、callGapCv 仍是最后一个', () => {
  const keys = Array.from(X.SESSION_SORT_KEYS);
  const at = (k) => {
    const i = keys.indexOf(k);
    assert.ok(i >= 0, '排序键表里没有 ' + k);
    return i;
  };
  assert.strictEqual(keys[at('callDensityTrend') + 1], 'argsCharsPerCall',
    'argsCharsPerCall 必须紧跟 callDensityTrend（三把「一次调用」尺子紧挨着）: ' + keys.join(','));
  assert.strictEqual(keys[at('argsCharsPerCall') + 1], 'eventsPerCall',
    'argsCharsPerCall 必须在 eventsPerCall 之前（resultCharsPerCall 仍紧邻 tokenInputPerEvent，447 的口径不被打断）: ' + keys.join(','));
  assert.strictEqual(keys[at('userMessageShare') + 1], 'streamElsPerMsg',
    'streamElsPerMsg 必须紧跟 userMessageShare: ' + keys.join(','));
  /* 22 → 24 之后这个「按单位计的条数」家族多了一个成员：streamElsPerMsg 与 reasoningShare
   * 共用 assistant/message 条数这个分母，所以链变成 userMessageShare → streamElsPerMsg →
   * reasoningShare → callsPerTurn。断言仍是**逐格相邻**（不是放宽成「在之前」）——
   * 往中间再塞一个键、或把 reasoningShare 挪走，这两条都会红。 */
  assert.strictEqual(keys[at('streamElsPerMsg') + 1], 'reasoningShare',
    'reasoningShare 必须紧跟 streamElsPerMsg（同一个分母）: ' + keys.join(','));
  assert.strictEqual(keys[at('reasoningShare') + 1], 'callsPerTurn',
    'reasoningShare 必须在 callsPerTurn 之前（两者都是「按单位计的条数」）: ' + keys.join(','));
  assert.strictEqual(keys[keys.length - 1], 'callGapCv',
    '列表最后一个键必须仍是 callGapCv（373 号用例的现场锚点）: ' + keys[keys.length - 1]);
});

/* 454 两个新键的文案：映射逐字、zh 逐字、en 写明量的什么，且没顶破 395 的尺子。 */
testExtra('454 两个新键的文案与映射逐字可用，且都没顶破 395 的 en<=25 / zh<=11', () => {
  assert.strictEqual(X.SESSION_SORT_LABELS.argsCharsPerCall, 'sessionsSortArgsCharsPerCall',
    'argsCharsPerCall 的文案键被改了');
  assert.strictEqual(X.STRINGS.zh.sessionsSortArgsCharsPerCall, '每次参数字数',
    'zh 文案: ' + X.STRINGS.zh.sessionsSortArgsCharsPerCall);
  assert.strictEqual(X.SESSION_SORT_LABELS.streamElsPerMsg, 'sessionsSortStreamElsPerMsg',
    'streamElsPerMsg 的文案键被改了');
  assert.strictEqual(X.STRINGS.zh.sessionsSortStreamElsPerMsg, '每条流式元素',
    'zh 文案: ' + X.STRINGS.zh.sessionsSortStreamElsPerMsg);
  [['argsCharsPerCall', /chars/i], ['streamElsPerMsg', /stream|element/i]].forEach(([k, re]) => {
    const labelKey = X.SESSION_SORT_LABELS[k];
    const en = String(X.STRINGS.en[labelKey]);
    assert.ok(en.trim().length > 0, k + ' 的 en 文案是空串');
    assert.strictEqual(re.test(en), true, k + ' 的 en 文案没写清量的是什么: ' + en);
    assert.ok(en.length <= 25, k + ' 的 en 文案超过 395 的实测最长（25 字符）: ' + en.length);
    assert.ok(String(X.STRINGS.zh[labelKey]).length <= 11,
      k + ' 的 zh 文案超过 395 的实测最长（11 字）: ' + String(X.STRINGS.zh[labelKey]).length);
  });
});

/* 455 argsCharsPerCall 真的能排：0 是有效观测（不沉底），null / 缺失两个方向都排末尾。 */
testExtra('455 argsCharsPerCall 能排序：0 参与排序、null 与缺失一律排末尾（asc / desc 都是）', () => {
  const rows = [
    { id: 'nil', argsCharsPerCall: null },
    { id: 'zero', argsCharsPerCall: 0 },
    { id: 'big', argsCharsPerCall: 9000 },
    { id: 'small', argsCharsPerCall: 12 },
    { id: 'missing' },
  ];
  assert.deepEqual(X.sortSessions(rows, 'argsCharsPerCall', 'desc').map((s) => s.id),
    ['big', 'small', 'zero', 'nil', 'missing'],
    'desc 顺序: ' + X.sortSessions(rows, 'argsCharsPerCall', 'desc').map((s) => s.id).join(','));
  assert.deepEqual(X.sortSessions(rows, 'argsCharsPerCall', 'asc').map((s) => s.id),
    ['zero', 'small', 'big', 'nil', 'missing'],
    'asc 顺序: ' + X.sortSessions(rows, 'argsCharsPerCall', 'asc').map((s) => s.id).join(','));
  const desc = X.sortSessions(rows, 'argsCharsPerCall', 'desc').map((s) => s.id);
  assert.ok(desc.indexOf('zero') < desc.indexOf('nil'), '0 被当成 null 沉底了: ' + desc.join(','));
  assert.strictEqual(X.isSessionSortKey('argsCharsPerCall'), true,
    'isSessionSortKey 拒了 argsCharsPerCall（onChange 会把用户的选项打回 burn）');
});

/* 456 streamElsPerMsg 同理，而且它的值是 2 位小数：必须按数值比，不能按字符串比。 */
testExtra('456 streamElsPerMsg 能排序：0 与小数都参与、按数值比较、null 排末尾', () => {
  const rows = [
    { id: 'nil', streamElsPerMsg: null },
    { id: 'zero', streamElsPerMsg: 0 },
    { id: 'half', streamElsPerMsg: 2.5 },
    { id: 'big', streamElsPerMsg: 8 },
    { id: 'missing' },
  ];
  assert.deepEqual(X.sortSessions(rows, 'streamElsPerMsg', 'desc').map((s) => s.id),
    ['big', 'half', 'zero', 'nil', 'missing'],
    'desc 顺序（字符串比会把 8 排到 2.5 前面）: ' +
    X.sortSessions(rows, 'streamElsPerMsg', 'desc').map((s) => s.id).join(','));
  assert.deepEqual(X.sortSessions(rows, 'streamElsPerMsg', 'asc').map((s) => s.id),
    ['zero', 'half', 'big', 'nil', 'missing'],
    'asc 顺序: ' + X.sortSessions(rows, 'streamElsPerMsg', 'asc').map((s) => s.id).join(','));
  assert.strictEqual(X.isSessionSortKey('streamElsPerMsg'), true,
    'isSessionSortKey 拒了 streamElsPerMsg（onChange 会把用户的选项打回 burn）');
});

/* 457 两个新键的文案只描述量、不判好坏（同 396 / 397 / 398 / 451 那把尺子）。 */
testExtra('457 argsCharsPerCall / streamElsPerMsg 文案只描述量、中英都不含评价词', () => {
  const bannedZh = ['好', '坏', '差', '低效', '高效', '慢', '拖沓', '卡顿', '性能', '质量', '健康', '稳定', '可靠', '失败', '错误', '风险', '优秀'];
  const bannedEn = ['good', 'bad', 'worst', 'best', 'efficien', 'slow', 'fast', 'quality', 'health', 'stable', 'fail', 'error', 'risk', 'brittle', 'poor', 'waste'];
  ['argsCharsPerCall', 'streamElsPerMsg'].forEach((k) => {
    const labelKey = X.SESSION_SORT_LABELS[k];
    const zh = String(X.STRINGS.zh[labelKey]);
    const en = String(X.STRINGS.en[labelKey]).toLowerCase();
    bannedZh.forEach((w) => assert.strictEqual(zh.indexOf(w), -1,
      k + ' 的 zh 文案出现评价词「' + w + '」: ' + zh));
    bannedEn.forEach((w) => assert.strictEqual(en.indexOf(w), -1,
      k + ' 的 en 文案出现评价词「' + w + '」: ' + en));
  });
  // 正对照：都点名了量的是什么（退化成空壳或换成「尝试」也算没接上）
  assert.ok(X.STRINGS.zh.sessionsSortArgsCharsPerCall.indexOf('参数') >= 0,
    'zh 文案应写清量的是参数字数: ' + X.STRINGS.zh.sessionsSortArgsCharsPerCall);
  assert.ok(X.STRINGS.zh.sessionsSortStreamElsPerMsg.indexOf('流式') >= 0,
    'zh 文案应写清量的是流式元素: ' + X.STRINGS.zh.sessionsSortStreamElsPerMsg);
});

/* 458 两个新键在行上**不出值格**（342 的前提：同一个数字绝不许出现两次）。
 * 行上给足四个新维度的值，仍然必须返回空串 —— 不是「没值所以空」，是「这个键压根不打算出格」。 */
testExtra('458 两个新键不出值格：行上有值也返回空串（不重复上屏）', () => {
  const row = {
    id: 's1', burn: 90, mtime: 1, records: 10, compactions: 1, toolCalls: 3,
    bytes: 1024, pressure: 2.5, toolEvenness: 0.5, callDensityTrend: 1.2,
    argsCharsPerCall: 766, asstCharsPerMsg: 2115, outputTokensPerMsg: 629, streamElsPerMsg: 8.2,
  };
  ['argsCharsPerCall', 'streamElsPerMsg'].forEach((k) => {
    assert.strictEqual(X.sessionSortKeyValueText(row, k, 'zh'), '',
      k + ' 不该再出值格（行上已经有自己的格子 / 由固定列呈现）');
  });
  // 与 342 的名单同源：值格只属于那 7 个键，新键一个都不能混进去
  ['eventsPerCall', 'tokenInputPerEvent', 'outputInputRatio', 'userMessageShare',
    'callGapCv', 'callsPerTurn', 'toolFailRatio'].forEach((k) => {
    assert.strictEqual(X.sessionSortKeyValueText({
      id: 'x', eventsPerCall: 3.42, tokenInputPerEvent: 336.14, outputInputRatio: 0.123,
      userMessageShare: 0.0145, callGapCv: 0.408, callsPerTurn: 3.5, toolFailRatio: 0.0735,
    }, k, 'zh').length > 0, true, '332/342 的值格键 ' + k + ' 不再出值格了');
  });
});

/* 459 被驳回 ≠ 被删数据：Host 的 publicSession 仍然把这两个字段发出去（只是不给排序入口）。 */
testExtra('459 被驳回的两个维度仍在 /sessions 响应里（字段照发，只是不进排序键）', () => {
  const hostSrc459 = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  ['asstCharsPerMsg', 'outputTokensPerMsg'].forEach((k) => {
    assert.ok(hostSrc459.indexOf(k + ": typeof session." + k + " === 'number' ? session." + k + ' : null') >= 0,
      'index.js 的 publicSession 不再发 ' + k + ' 了（被驳回的是排序入口，不是数据）');
  });
});

/* ── 460~467 22 → 24：最后两个候选（toolLatencyMedianMs / reasoningShare）过双口径后接线 ──
 * 复核命令：node scripts/audit-sort-keys.mjs --lens both --skip-overlap
 * 24 键实测 max|rho|（window 200 / full 1367，任一 > 0.8 即驳回）：
 *   toolLatencyMedianMs  0.7305 / 0.5984  → 通过
 *     ⚠️ 距 0.8 只有 6.95pp，而且窗口口径那 0.7305 是在 **44 对**样本上算的
 *     （最高相关是 toolEvenness，它覆盖率 22%）—— 随语料增长可能越线，那时按共线撤掉它。
 *   reasoningShare       0.3527 / 0.3834  → 通过
 * 口径决定（本版最难的一步）：reasoningShare 取「**非空 reasoning 文本**的助手消息 ÷ 助手消息条数」，
 *   不取「有 reasoning 块」——
 *     算法A「有块」      1336 个会话 / 269 种取值 / **众数 1.0 占 43.3%** / p50 0.986  ← 接近恒定值
 *     算法B「文本非空」  1336 / 606 种 / 众数 0.8 只占 1.8% / p50 0.805              ← 真的在分布
 *   根因在盘上：114911 个 reasoning 块里 41221 个的 text 是空串（35.9%，流式占位块），
 *   于是「有块」几乎恒为真 —— 它量的是 reasoning 开关，不是用量。硬要求：恒定值不是指标。
 * toolLatency 的配对口径：按 **callId**（不是 (turn,step)、也不是 seq 相邻）。
 *   本机全量实测三种配法都配到 129003 对、逐会话中位数完全相同 —— 选身份配对是因为
 *   数据变乱（两条调用交错、结果乱序回来）时只有它仍然对，不是因为这里数字更好看。
 * 这组断言守六件事（三份表同序与 395 尺子已由 446 / 448 覆盖，这里只补新键与语义）：
 *   · 三份表 24 键，两个新键在三份里都在同一位置；
 *   · 位置：reasoningShare 紧跟 streamElsPerMsg（同一个分母）、toolLatencyMedianMs 紧跟
 *     stepMedianMs（同属墙钟耗时），callGapCv 仍是末端，447 的 resultCharsPerCall 锚点未动；
 *   · 文案：映射逐字、zh 逐字、en 写明量的什么、不顶破 395 的 25 / 11，且中英都不含评价词；
 *   · 排序真的可用：0 是有效观测（不沉底）、.5 按数值比、null 两个方向都排末尾；
 *   · 新键在行上不出值格（同一个数字不许出现两次）；
 *   · publicSession 照发这两个字段（能排 ≠ 只给排序用）。
 */

/* 460 三份手抄表 25 键，两个新键在 Host / 客户端 / audit 三份里都出现，且位置逐字一致。 */
testExtra('460 三份表 25 键：toolLatencyMedianMs / reasoningShare 在三份里都在（含顺序）', () => {
  const hostSrc460 = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  const hostMatch460 = hostSrc460.match(/const SESSION_SORT_KEYS = \[([^\]]*)\]/);
  assert.ok(hostMatch460, 'index.js 里找不到 SESSION_SORT_KEYS 定义');
  const hostKeys460 = hostMatch460[1].split(',')
    .map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter((s) => s.length > 0);
  const auditSrc460 = fs.readFileSync(new URL('../scripts/audit-sort-keys.mjs', import.meta.url), 'utf8');
  const auditOpen460 = auditSrc460.search(/const SORT_KEYS = \[/);
  assert.notStrictEqual(auditOpen460, -1, 'scripts/audit-sort-keys.mjs 里找不到 SORT_KEYS 定义');
  const auditBracket460 = auditSrc460.indexOf('[', auditOpen460);
  const auditClose460 = auditSrc460.indexOf(']', auditBracket460);
  const auditKeys460 = [];
  const re460 = /'([A-Za-z0-9_]+)'/g;
  const auditBody460 = auditSrc460.slice(auditBracket460 + 1, auditClose460);
  let hit460;
  while ((hit460 = re460.exec(auditBody460)) !== null) auditKeys460.push(hit460[1]);
  const tables460 = { host: hostKeys460, client: Array.from(X.SESSION_SORT_KEYS), audit: auditKeys460 };
  ['toolLatencyMedianMs', 'reasoningShare'].forEach((k) => {
    Object.keys(tables460).forEach((name) => {
      assert.ok(tables460[name].indexOf(k) >= 0, name + ' 的键表缺了本版通过的 ' + k);
    });
  });
  const hostAt460 = hostKeys460.indexOf('toolLatencyMedianMs');
  const clientAt460 = Array.from(X.SESSION_SORT_KEYS).indexOf('toolLatencyMedianMs');
  const auditAt460 = auditKeys460.indexOf('toolLatencyMedianMs');
  assert.strictEqual(hostAt460, clientAt460, 'toolLatencyMedianMs 的位置三份不一致（host ' + hostAt460 + ' / client ' + clientAt460 + '）');
  assert.strictEqual(hostAt460, auditAt460, 'toolLatencyMedianMs 的位置三份不一致（host ' + hostAt460 + ' / audit ' + auditAt460 + '）');
});

/* 461 位置：两个新键按语义分组插进去，callGapCv 末端锚点与 447 的 447 锚点都不动。 */
testExtra('461 新键位置：reasoningShare 紧跟 streamElsPerMsg、toolLatencyMedianMs 紧跟 stepMedianMs、callGapCv 仍末端', () => {
  const keys = Array.from(X.SESSION_SORT_KEYS);
  const at = (k) => {
    const i = keys.indexOf(k);
    assert.ok(i >= 0, '排序键表里没有 ' + k);
    return i;
  };
  assert.strictEqual(keys[at('streamElsPerMsg') + 1], 'reasoningShare',
    'reasoningShare 必须紧跟 streamElsPerMsg（两者共用 assistant/message 条数这个分母）: ' + keys.join(','));
  assert.strictEqual(keys[at('reasoningShare') + 1], 'callsPerTurn',
    'reasoningShare 必须在 callsPerTurn 之前（不与「每回合几次」混在一起）: ' + keys.join(','));
  assert.strictEqual(keys[at('stepMedianMs') + 1], 'toolLatencyMedianMs',
    'toolLatencyMedianMs 必须紧跟 stepMedianMs（两者同属墙钟耗时）: ' + keys.join(','));
  /* 本版 24 → 25：toolLatencyMedianMs 之后插进了 streamP90Ms（同属墙钟耗时一族），
   * 所以「它的下一个是 callGapCv」这条相邻断言改成「它的下一个是 streamP90Ms」——
   * 强度不变（仍然钉住相邻关系与末端锚点），只是邻居换了人。 */
  assert.strictEqual(keys[at('toolLatencyMedianMs') + 1], 'streamP90Ms',
    'toolLatencyMedianMs 之后必须是 streamP90Ms（墙钟耗时一族相邻）: ' + keys.join(','));
  assert.strictEqual(keys[at('streamP90Ms') + 1], 'callGapCv',
    'streamP90Ms 必须在 callGapCv 之前（末端锚点不动）: ' + keys.join(','));
  assert.strictEqual(keys[keys.length - 1], 'callGapCv',
    '列表最后一个键必须仍是 callGapCv（373 号用例的现场锚点）: ' + keys[keys.length - 1]);
  assert.strictEqual(keys[at('eventsPerCall') + 1], 'resultCharsPerCall',
    '447 的锚点被打断了：resultCharsPerCall 不再紧跟 eventsPerCall: ' + keys.join(','));
});

/* 462 文案：映射逐字、zh 逐字、en 写明量的什么，且不顶破 395 的 en<=25 / zh<=11。 */
testExtra('462 两个新键的文案与映射逐字可用，且都没顶破 395 的 en<=25 / zh<=11', () => {
  assert.strictEqual(X.SESSION_SORT_LABELS.toolLatencyMedianMs, 'sessionsSortToolLatencyMedianMs',
    'toolLatencyMedianMs 的文案键被改了');
  assert.strictEqual(X.STRINGS.zh.sessionsSortToolLatencyMedianMs, '工具延迟中位数',
    'zh 文案: ' + X.STRINGS.zh.sessionsSortToolLatencyMedianMs);
  assert.strictEqual(X.SESSION_SORT_LABELS.reasoningShare, 'sessionsSortReasoningShare',
    'reasoningShare 的文案键被改了');
  assert.strictEqual(X.STRINGS.zh.sessionsSortReasoningShare, '推理正文占比',
    'zh 文案: ' + X.STRINGS.zh.sessionsSortReasoningShare);
  [['toolLatencyMedianMs', /latency/i], ['reasoningShare', /reason/i]].forEach(([k, re]) => {
    const labelKey = X.SESSION_SORT_LABELS[k];
    const en = String(X.STRINGS.en[labelKey]);
    assert.ok(en.trim().length > 0, k + ' 的 en 文案是空串');
    assert.strictEqual(re.test(en), true, k + ' 的 en 文案没写清量的是什么: ' + en);
    assert.ok(en.length <= 25, k + ' 的 en 文案超过 395 的实测最长（25 字符）: ' + en.length);
    assert.ok(String(X.STRINGS.zh[labelKey]).length <= 11,
      k + ' 的 zh 文案超过 395 的实测最长（11 字）: ' + String(X.STRINGS.zh[labelKey]).length);
  });
});

/* 463 reasoningShare 真的能排：0 是有效观测（不沉底），小数按数值比，null / 缺失两个方向都排末尾。 */
testExtra('463 reasoningShare 能排序：0 参与、按数值比较、null 与缺失一律排末尾（asc / desc 都是）', () => {
  const rows = [
    { id: 'nil', reasoningShare: null },
    { id: 'zero', reasoningShare: 0 },
    { id: 'half', reasoningShare: 0.5 },
    { id: 'high', reasoningShare: 0.9 },
    { id: 'missing' },
  ];
  assert.deepEqual(X.sortSessions(rows, 'reasoningShare', 'desc').map((s) => s.id),
    ['high', 'half', 'zero', 'nil', 'missing'],
    'desc 顺序: ' + X.sortSessions(rows, 'reasoningShare', 'desc').map((s) => s.id).join(','));
  assert.deepEqual(X.sortSessions(rows, 'reasoningShare', 'asc').map((s) => s.id),
    ['zero', 'half', 'high', 'nil', 'missing'],
    'asc 顺序: ' + X.sortSessions(rows, 'reasoningShare', 'asc').map((s) => s.id).join(','));
  const desc = X.sortSessions(rows, 'reasoningShare', 'desc').map((s) => s.id);
  assert.ok(desc.indexOf('zero') < desc.indexOf('nil'), '0 被当成 null 沉底了: ' + desc.join(','));
  assert.strictEqual(X.isSessionSortKey('reasoningShare'), true,
    'isSessionSortKey 拒了 reasoningShare（onChange 会把用户的选项打回 burn）');
});

/* 464 toolLatencyMedianMs 同理，而且它的中位数可能是 .5：必须按数值比，不能按字符串比。 */
testExtra('464 toolLatencyMedianMs 能排序：0 与 .5 都参与、按数值比较、null 排末尾', () => {
  const rows = [
    { id: 'nil', toolLatencyMedianMs: null },
    { id: 'zero', toolLatencyMedianMs: 0 },
    { id: 'half', toolLatencyMedianMs: 150.5 },
    { id: 'big', toolLatencyMedianMs: 2000 },
    { id: 'missing' },
  ];
  assert.deepEqual(X.sortSessions(rows, 'toolLatencyMedianMs', 'desc').map((s) => s.id),
    ['big', 'half', 'zero', 'nil', 'missing'],
    'desc 顺序: ' + X.sortSessions(rows, 'toolLatencyMedianMs', 'desc').map((s) => s.id).join(','));
  assert.deepEqual(X.sortSessions(rows, 'toolLatencyMedianMs', 'asc').map((s) => s.id),
    ['zero', 'half', 'big', 'nil', 'missing'],
    'asc 顺序: ' + X.sortSessions(rows, 'toolLatencyMedianMs', 'asc').map((s) => s.id).join(','));
  assert.strictEqual(X.isSessionSortKey('toolLatencyMedianMs'), true,
    'isSessionSortKey 拒了 toolLatencyMedianMs（onChange 会把用户的选项打回 burn）');
});

/* 465 文案只描述量、不判好坏（同 396 / 397 / 398 / 451 / 457 那把尺子）。 */
testExtra('465 toolLatencyMedianMs / reasoningShare 文案只描述量、中英都不含评价词', () => {
  const bannedZh = ['好', '坏', '差', '低效', '高效', '慢', '拖沓', '卡顿', '性能', '质量', '健康', '稳定', '可靠', '失败', '错误', '风险', '优秀'];
  const bannedEn = ['good', 'bad', 'worst', 'best', 'efficien', 'slow', 'fast', 'quality', 'health', 'stable', 'fail', 'error', 'risk', 'brittle', 'poor', 'waste'];
  ['toolLatencyMedianMs', 'reasoningShare'].forEach((k) => {
    const labelKey = X.SESSION_SORT_LABELS[k];
    const zh = String(X.STRINGS.zh[labelKey]);
    const en = String(X.STRINGS.en[labelKey]).toLowerCase();
    bannedZh.forEach((w) => assert.strictEqual(zh.indexOf(w), -1,
      k + ' 的 zh 文案出现评价词「' + w + '」: ' + zh));
    bannedEn.forEach((w) => assert.strictEqual(en.indexOf(w), -1,
      k + ' 的 en 文案出现评价词「' + w + '」: ' + en));
  });
  // 正对照：两个键都点名了量的是什么（退化成空壳也算没接上）
  assert.ok(X.STRINGS.zh.sessionsSortToolLatencyMedianMs.indexOf('延迟') >= 0,
    'zh 文案应写清量的是延迟: ' + X.STRINGS.zh.sessionsSortToolLatencyMedianMs);
  assert.ok(X.STRINGS.zh.sessionsSortReasoningShare.indexOf('推理') >= 0,
    'zh 文案应写清量的是推理正文: ' + X.STRINGS.zh.sessionsSortReasoningShare);
});

/* 466 新键在行上**不出值格**（342 的前提：同一个数字绝不许出现两次）。 */
testExtra('466 两个新键不出值格：行上有值也返回空串（值格仍是那 7 个键）', () => {
  const row = {
    id: 's2', burn: 90, mtime: 1, records: 10, compactions: 1, toolCalls: 3,
    bytes: 1024, pressure: 2.5, toolEvenness: 0.5, callDensityTrend: 1.2,
    toolLatencyMedianMs: 512, reasoningShare: 0.75,
  };
  ['toolLatencyMedianMs', 'reasoningShare'].forEach((k) => {
    assert.strictEqual(X.sessionSortKeyValueText(row, k, 'zh'), '',
      k + ' 不该出值格（行上已经有自己的格子 / 由固定列呈现）');
  });
  // 值格名单不许被顺手扩大：7 个键仍然出值格
  ['eventsPerCall', 'tokenInputPerEvent', 'outputInputRatio', 'userMessageShare',
    'callGapCv', 'callsPerTurn', 'toolFailRatio'].forEach((k) => {
    assert.strictEqual(X.sessionSortKeyValueText({
      id: 'x', eventsPerCall: 3.42, tokenInputPerEvent: 336.14, outputInputRatio: 0.123,
      userMessageShare: 0.0145, callGapCv: 0.408, callsPerTurn: 3.5, toolFailRatio: 0.0735,
    }, k, 'zh').length > 0, true, '342 的值格键 ' + k + ' 不再出值格了');
  });
});

/* 467 能排 ≠ 只给排序用：publicSession 仍要把这两个字段发出去（null 语义也照发）。 */
testExtra('467 两个新字段仍在 /sessions 响应里（publicSession 逐字照发，含 null 语义）', () => {
  const hostSrc467 = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  ['toolLatencyMedianMs', 'reasoningShare'].forEach((k) => {
    assert.ok(hostSrc467.indexOf(k + ": typeof session." + k + " === 'number' ? session." + k + ' : null') >= 0,
      'index.js 的 publicSession 不再发 ' + k + ' 了（能排不等于只给排序用）');
  });
  // 纯函数必须导出（Host 自测的 M5-7 / M5-8 直接调它们钉边界）
  ['toolLatencyMedianMsOf', 'reasoningShareOf'].forEach((name) => {
    assert.ok(hostSrc467.indexOf('export function ' + name + '(') >= 0,
      'index.js 没导出 ' + name + '（Host 自测直接依赖它）');
  });
});

/* ── 468~473 24 → 25：流式延迟族（三个同源切面）只取 streamP90Ms 一个进排序键 ──
 *
 * 原料与口径（全量实测，见 index.js 流式延迟族的注释）：
 *   data.stream 元素里只有 text-chunks / reasoning-chunks / tool-call-chunks 带 dt 数组
 *   （234203 个元素 / 52116625 个值）；dt[i] = 第 i 段到第 i+1 段的间隔毫秒，time0 = 第 0 段。
 *   三个候选一起临时进 27 键候选表跑 `--lens both --skip-overlap`，max|rho|：
 *     streamP90Ms   0.2434 / 0.4535 → 通过（jobDurationMs / llmRetries）
 *     streamMaxMs   0.4345 / 0.6762 → 不进表（stepMedianMs；距 0.8 只剩 12.38pp）
 *     dt[0] 中位数  0.3046 / 0.3791 → 不进表（不是真 TTFT + 众数 0 占 80%，字段已删）
 *   三个同源（互测 rho -0.43 / 0.31 / -0.38），所以最多只收一个。
 * 铁律：算不出来给 null（没有 dt / dt 全是 -1 哨兵）；真实 0ms 是有效观测（不是 null）。
 */

/* 468 三份手抄表 26 键，streamP90Ms 在 Host / 客户端 / audit 三份里都出现且位置逐字一致。
 * 本版 25 → 26 在第 13 位插入 readLinesMed 之后，streamP90Ms 从 0 基 23 移到 24 ——
 * 这条锚点跟着移位（只改期望值，判据不变：仍是「三份表逐字同序 + 位置一致」）。 */
testExtra('468 三份表 26 键：streamP90Ms 在三份里都在、位置一致（插入 readLinesMed 后位于第 25 个），且与 toolLatencyMedianMs / callGapCv 相邻', () => {
  const hostSrc468 = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  const hostMatch468 = hostSrc468.match(/const SESSION_SORT_KEYS = \[([^\]]*)\]/);
  assert.ok(hostMatch468, 'index.js 里找不到 SESSION_SORT_KEYS 定义');
  const hostKeys468 = hostMatch468[1].split(',')
    .map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter((s) => s.length > 0);
  const auditSrc468 = fs.readFileSync(new URL('../scripts/audit-sort-keys.mjs', import.meta.url), 'utf8');
  const auditOpen468 = auditSrc468.search(/const SORT_KEYS = \[/);
  assert.notStrictEqual(auditOpen468, -1, 'scripts/audit-sort-keys.mjs 里找不到 SORT_KEYS 定义');
  const auditBracket468 = auditSrc468.indexOf('[', auditOpen468);
  const auditClose468 = auditSrc468.indexOf(']', auditBracket468);
  const auditKeys468 = [];
  const re468 = /'([A-Za-z0-9_]+)'/g;
  let hit468;
  const auditBody468 = auditSrc468.slice(auditBracket468 + 1, auditClose468);
  while ((hit468 = re468.exec(auditBody468)) !== null) auditKeys468.push(hit468[1]);
  const tables468 = { host: hostKeys468, client: Array.from(X.SESSION_SORT_KEYS), audit: auditKeys468 };
  Object.keys(tables468).forEach((name) => {
    assert.strictEqual(tables468[name].length, 26, name + ' 的排序键数不是 26: ' + tables468[name].join(','));
    assert.strictEqual(tables468[name].indexOf('streamP90Ms'), 24,
      name + ' 里 streamP90Ms 的位置不是 25（0 基 24）: ' + tables468[name].join(','));
  });
  assert.deepEqual(Array.from(X.SESSION_SORT_KEYS), hostKeys468, '客户端与 Host 的键表不一致');
  assert.deepEqual(auditKeys468, hostKeys468, 'audit 与 Host 的键表不一致');
});

/* 469 位置语义：新键夹在 toolLatencyMedianMs 与 callGapCv 之间（墙钟耗时一族），末端锚点还在。 */
testExtra('469 streamP90Ms 紧跟 toolLatencyMedianMs、在 callGapCv 之前；373 的末端锚点与 447 的 resultCharsPerCall 锚点都没动', () => {
  const keys = Array.from(X.SESSION_SORT_KEYS);
  const at = (k) => {
    const i = keys.indexOf(k);
    assert.ok(i >= 0, '排序键表里没有 ' + k);
    return i;
  };
  assert.strictEqual(keys[at('toolLatencyMedianMs') + 1], 'streamP90Ms',
    'streamP90Ms 必须紧跟 toolLatencyMedianMs（同属墙钟耗时）: ' + keys.join(','));
  assert.strictEqual(keys[at('streamP90Ms') + 1], 'callGapCv',
    'streamP90Ms 必须在 callGapCv 之前（末端锚点不动）: ' + keys.join(','));
  assert.strictEqual(keys[keys.length - 1], 'callGapCv', '373 的末端锚点被挪走了');
  assert.strictEqual(keys[at('eventsPerCall') + 1], 'resultCharsPerCall', '447 的锚点被打断了');
  assert.strictEqual(keys[at('stepMedianMs') + 1], 'toolLatencyMedianMs', '461 的锚点被打断了');
});

/* 470 文案：映射逐字、zh 逐字、en 写清「流式间隔 + P90」，且不顶破 395 的 en<=25 / zh<=11。 */
testExtra('470 streamP90Ms 的文案与映射逐字可用，en 写清 gap + p90，长度不顶破 395（en<=25 / zh<=11）', () => {
  assert.strictEqual(X.SESSION_SORT_LABELS.streamP90Ms, 'sessionsSortStreamP90Ms',
    'streamP90Ms 的文案键被改了');
  assert.strictEqual(X.STRINGS.zh.sessionsSortStreamP90Ms, '流式间隔 P90',
    'zh 文案: ' + X.STRINGS.zh.sessionsSortStreamP90Ms);
  const en = String(X.STRINGS.en.sessionsSortStreamP90Ms);
  assert.ok(/gap/i.test(en), 'en 文案没写清量的是间隔: ' + en);
  assert.ok(/p90/i.test(en), 'en 文案没写清是 P90: ' + en);
  assert.ok(en.length <= 25, 'en 文案超过 395 的实测最长（25 字符）: ' + en.length);
  assert.ok(String(X.STRINGS.zh.sessionsSortStreamP90Ms).length <= 11,
    'zh 文案超过 395 的实测最长（11 字）: ' + X.STRINGS.zh.sessionsSortStreamP90Ms.length);
  assert.strictEqual(X.t('zh', 'sessionsSortStreamP90Ms'), '流式间隔 P90');
  assert.strictEqual(X.t('en', 'sessionsSortStreamP90Ms'), en);
});

/* 471 能排序：0 是有效观测（不沉底）、null 两个方向都排末尾、按**数值**比较（19 < 100）。
 * 按字符串比会把 '100' < '19'（'1' < '9'），降序就变成 19 排第一 —— 这条专门咬这个。 */
testExtra('471 streamP90Ms 能排序：0 参与、按数值比较（19 < 100，字符串比较会反过来）、null 排末尾', () => {
  const rows = [
    { id: 'nil', streamP90Ms: null },
    { id: 'zero', streamP90Ms: 0 },
    { id: 'n19', streamP90Ms: 19 },
    { id: 'n100', streamP90Ms: 100 },
  ];
  assert.deepEqual(X.sortSessions(rows, 'streamP90Ms', 'desc').map((s) => s.id),
    ['n100', 'n19', 'zero', 'nil'],
    'desc 顺序: ' + X.sortSessions(rows, 'streamP90Ms', 'desc').map((s) => s.id).join(','));
  assert.deepEqual(X.sortSessions(rows, 'streamP90Ms', 'asc').map((s) => s.id),
    ['zero', 'n19', 'n100', 'nil'],
    'asc 顺序: ' + X.sortSessions(rows, 'streamP90Ms', 'asc').map((s) => s.id).join(','));
  assert.strictEqual(X.isSessionSortKey('streamP90Ms'), true,
    'isSessionSortKey 拒了 streamP90Ms（onChange 会把用户的选项打回 burn）');
  // 0 不是「没量到」：只有 0 与 null 两行时，两个方向 0 都必须在前（0 被当 null 会沉底）
  assert.deepEqual(X.sortSessions([{ id: 'nil', streamP90Ms: null }, { id: 'zero', streamP90Ms: 0 }],
    'streamP90Ms', 'desc').map((s) => s.id), ['zero', 'nil'],
    '0 被当成 null 沉底了（0 是有效观测：相邻两段在同一毫秒到达）');
});

/* 472 文案不判好坏：只描述「间隔有多长」，不评价流畅度/性能。 */
testExtra('472 streamP90Ms 的中英文案只描述量、不判好坏（无卡/流畅/性能/lag/slow 一类词）', () => {
  const zh = String(X.STRINGS.zh[X.SESSION_SORT_LABELS.streamP90Ms]);
  const en = String(X.STRINGS.en[X.SESSION_SORT_LABELS.streamP90Ms]).toLowerCase();
  ['卡', '流畅', '性能', '慢', '拖沓', '低效', '卡顿'].forEach((w) => {
    assert.strictEqual(zh.indexOf(w), -1, 'zh 文案出现评价词「' + w + '」: ' + zh);
  });
  ['lag', 'slow', 'fast', 'smooth', 'stutter', 'performance'].forEach((w) => {
    assert.strictEqual(en.indexOf(w), -1, 'en 文案出现评价词「' + w + '」: ' + en);
  });
});

/* 473 新键不出值格；Host 仍把字段发出去（能排不等于只给排序用）；两个纯函数都导出。 */
testExtra('473 streamP90Ms 不出值格；publicSession 照发 streamP90Ms / streamMaxMs；两个纯函数已导出', () => {
  assert.strictEqual(X.sessionSortKeyValueText({ id: 'x', streamP90Ms: 42 }, 'streamP90Ms', 'zh'), '',
    'streamP90Ms 不该出值格（行上没有它的常驻格，同一个数字不许出现两次）');
  const hostSrc473 = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  ['streamP90Ms', 'streamMaxMs'].forEach((k) => {
    assert.ok(hostSrc473.indexOf(k + ": typeof session." + k + " === 'number' ? session." + k + ' : null') >= 0,
      'index.js 的 publicSession 不再发 ' + k + ' 了（能排不等于只给排序用）');
  });
  ['streamP90MsOf', 'streamMaxMsOf'].forEach((name) => {
    assert.ok(hostSrc473.indexOf('export function ' + name + '(') >= 0,
      'index.js 没导出 ' + name + '（Host 自测直接依赖它）');
  });
  // 三个同源里被否掉的那个连字段都不该留（名字骗人 + 众数 0 占 80%）。
  // 只查**代码**（属性 / 函数名），注释里留下的复核数字是刻意写的记录，不算残留。
  ['ttftMedianMs:', 'ttftMedianMsOf(', 'streamDt0s'].forEach((needle) => {
    assert.strictEqual(hostSrc473.indexOf(needle), -1,
      'index.js 里还留着 ' + needle + '（它不是真 TTFT，已决定从代码里删掉，只保留注释里的记录）');
  });
});

/* ── 474~478 25 → 26：readLinesMed 落地、shellFailRate 只进响应 ──
 *
 * 两个候选先一起临时进 audit 的 27 键候选表跑 --lens both --skip-overlap（同一次跑）：
 *   readLinesMed   0.4349 / 0.2754（window 39 对 / full 678 对）→ 通过，进表（第 13 位）
 *   shellFailRate  0.4330 / 0.2395（window 43 对 / full 640 对）→ 没被共线驳回，但**不进表**：
 *                  同一批有退出码的 shell 结果按到达顺序劈两半、两半各算一个比率，
 *                  620 个会话上的分半 Spearman 只有 0.1011（readLinesMed 同一套检验是 0.6135）——
 *                  事件率不是会话稳定属性，排出来的是噪声。字段照发，不给下拉入口。
 * 覆盖：readLinesMed 窗口 19.5% / 全量 49.4%（678/1373）；shellFailRate 21.5% / 46.6%。
 *  两个都判 low-coverage —— 覆盖不足不是驳回理由（toolEvenness 窗口 23.5% 照样是排序键），
 *  但这个真实可用度写进了 index.js 那段注释，别读成「八成会话都读文件」。
 */

/* 474 三份手抄表 26 键：readLinesMed 三份都有、紧跟 resultCharsPerCall（在 tokenInputPerEvent 之前）；
 * shellFailRate 三份**都没有**（只进响应，不给下拉入口）。 */
testExtra('474 三份表 26 键：readLinesMed 三份都有且紧跟 resultCharsPerCall；shellFailRate 三份都没有（只进响应）', () => {
  const hostSrc474 = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  const hostMatch474 = hostSrc474.match(/const SESSION_SORT_KEYS = \[([^\]]*)\]/);
  assert.ok(hostMatch474, 'index.js 里找不到 SESSION_SORT_KEYS 定义');
  const hostKeys474 = hostMatch474[1].split(',')
    .map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter((s) => s.length > 0);
  const auditSrc474 = fs.readFileSync(new URL('../scripts/audit-sort-keys.mjs', import.meta.url), 'utf8');
  const auditOpen474 = auditSrc474.search(/const SORT_KEYS = \[/);
  assert.notStrictEqual(auditOpen474, -1, 'scripts/audit-sort-keys.mjs 里找不到 SORT_KEYS 定义');
  const auditBracket474 = auditSrc474.indexOf('[', auditOpen474);
  const auditClose474 = auditSrc474.indexOf(']', auditBracket474);
  const auditKeys474 = [];
  const re474 = /'([A-Za-z0-9_]+)'/g;
  let hit474;
  const auditBody474 = auditSrc474.slice(auditBracket474 + 1, auditClose474);
  while ((hit474 = re474.exec(auditBody474)) !== null) auditKeys474.push(hit474[1]);
  const tables474 = { host: hostKeys474, client: Array.from(X.SESSION_SORT_KEYS), audit: auditKeys474 };
  Object.keys(tables474).forEach((name) => {
    const keys = tables474[name];
    assert.strictEqual(keys.length, 26, name + ' 的排序键数不是 26: ' + keys.join(','));
    const at = keys.indexOf('readLinesMed');
    assert.ok(at > 0, name + ' 里没有 readLinesMed: ' + keys.join(','));
    assert.strictEqual(keys[at - 1], 'resultCharsPerCall',
      name + ' 里 readLinesMed 没紧跟 resultCharsPerCall（同属内容体量一族）: ' + keys.join(','));
    assert.strictEqual(keys[at + 1], 'tokenInputPerEvent',
      name + ' 里 readLinesMed 之后不是 tokenInputPerEvent: ' + keys.join(','));
    assert.strictEqual(keys[keys.length - 1], 'callGapCv', name + ' 的 callGapCv 末端锚点被挪走了');
    assert.strictEqual(keys.indexOf('shellFailRate'), -1,
      name + ' 里出现了 shellFailRate（它只进响应、不进排序键）: ' + keys.join(','));
  });
  assert.deepEqual(Array.from(X.SESSION_SORT_KEYS), hostKeys474, '客户端与 Host 的键表不一致');
  assert.deepEqual(auditKeys474, hostKeys474, 'audit 与 Host 的键表不一致');
});

/* 475 文案：映射逐字、zh 逐字、en 写清「文件 + 中位」，且不顶破 395 的 en<=25 / zh<=11。 */
testExtra('475 readLinesMed 的文案与映射逐字可用，en 写清 file / median，长度不顶破 395（en<=25 / zh<=11）', () => {
  assert.strictEqual(X.SESSION_SORT_LABELS.readLinesMed, 'sessionsSortReadLinesMed',
    'readLinesMed 的文案键被改了');
  assert.strictEqual(X.STRINGS.zh.sessionsSortReadLinesMed, '读文件行数中位',
    'zh 文案: ' + X.STRINGS.zh.sessionsSortReadLinesMed);
  const en = String(X.STRINGS.en.sessionsSortReadLinesMed);
  assert.ok(/file/i.test(en), 'en 文案没写清量的是文件: ' + en);
  assert.ok(/median/i.test(en), 'en 文案没写清是中位数: ' + en);
  assert.ok(en.length <= 25, 'en 文案超过 395 的实测最长（25 字符）: ' + en.length);
  assert.ok(String(X.STRINGS.zh.sessionsSortReadLinesMed).length <= 11,
    'zh 文案超过 395 的实测最长（11 字）: ' + X.STRINGS.zh.sessionsSortReadLinesMed.length);
  assert.strictEqual(X.t('zh', 'sessionsSortReadLinesMed'), '读文件行数中位');
  assert.strictEqual(X.t('en', 'sessionsSortReadLinesMed'), en);
});

/* 476 能排序：0 是有效观测（不沉底）、.5 按数值参与、null 两个方向都排末尾、按数值而不是字符串比。 */
testExtra('476 readLinesMed 能排序：0 参与、.5 按数值比、null 两个方向都排末尾、按数值比较（50.5 < 204.5）', () => {
  const rows = [
    { id: 'nil', readLinesMed: null },
    { id: 'zero', readLinesMed: 0 },
    { id: 'half', readLinesMed: 50.5 },
    { id: 'mid', readLinesMed: 204.5 },
    { id: 'big', readLinesMed: 3000 },
  ];
  assert.deepEqual(X.sortSessions(rows, 'readLinesMed', 'desc').map((s) => s.id),
    ['big', 'mid', 'half', 'zero', 'nil'],
    'desc 顺序: ' + X.sortSessions(rows, 'readLinesMed', 'desc').map((s) => s.id).join(','));
  assert.deepEqual(X.sortSessions(rows, 'readLinesMed', 'asc').map((s) => s.id),
    ['zero', 'half', 'mid', 'big', 'nil'],
    'asc 顺序: ' + X.sortSessions(rows, 'readLinesMed', 'asc').map((s) => s.id).join(','));
  assert.strictEqual(X.isSessionSortKey('readLinesMed'), true,
    'isSessionSortKey 拒了 readLinesMed（onChange 会把用户的选项打回 burn）');
  assert.deepEqual(X.sortSessions([{ id: 'nil', readLinesMed: null }, { id: 'zero', readLinesMed: 0 }],
    'readLinesMed', 'desc').map((s) => s.id), ['zero', 'nil'],
    '0 被当成 null 沉底了（0 是有效观测：读到的都是空文件）');
});

/* 477 新键不出值格；Host 仍把两个字段发出去（能排不等于只给排序用）；两个纯函数都导出。 */
testExtra('477 readLinesMed 不出值格；publicSession 照发 readLinesMed / shellFailRate；两个纯函数已导出', () => {
  assert.strictEqual(X.sessionSortKeyValueText({ id: 'x', readLinesMed: 204.5 }, 'readLinesMed', 'zh'), '',
    'readLinesMed 不该出值格（行上没有它的常驻格，同一个数字不许出现两次）');
  const hostSrc477 = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  ['readLinesMed', 'shellFailRate'].forEach((k) => {
    assert.ok(hostSrc477.indexOf(k + ": typeof session." + k + " === 'number' ? session." + k + ' : null') >= 0,
      'index.js 的 publicSession 不再发 ' + k + ' 了（能排 / 能看 不等于只给排序用）');
  });
  ['readLinesMedOf', 'shellFailRateOf'].forEach((name) => {
    assert.ok(hostSrc477.indexOf('export function ' + name + '(') >= 0,
      'index.js 没导出 ' + name + '（Host 自测直接依赖它）');
  });
});

/* 478 shellFailRate 只进响应：不在任何排序表里、也没有文案键/值格 —— 加了它会红。
 * 反过来 readLinesMed 的入口必须在（它是这一版唯一新加的排序键），否则「两个都只进响应」
 * 这种误改也能全绿。 */
testExtra('478 shellFailRate 只进响应：不在三份表 / 文案表 / 值格里；readLinesMed 的入口必须在', () => {
  assert.strictEqual(Array.from(X.SESSION_SORT_KEYS).indexOf('shellFailRate'), -1,
    'shellFailRate 进了客户端排序表（分半信度 0.10，排出来是噪声，只该进响应）');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(X.SESSION_SORT_LABELS, 'shellFailRate'), false,
    'shellFailRate 有了文案键（说明它被当成排序键接进去了）');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(X.STRINGS.zh, 'sessionsSortShellFailRate'), false,
    'zh 里出现了 sessionsSortShellFailRate');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(X.STRINGS.en, 'sessionsSortShellFailRate'), false,
    'en 里出现了 sessionsSortShellFailRate');
  assert.strictEqual(X.isSessionSortKey('shellFailRate'), false, 'isSessionSortKey 认了 shellFailRate');
  assert.strictEqual(X.sessionSortKeyValueText({ id: 'x', shellFailRate: 0.3333 }, 'shellFailRate', 'zh'), '',
    'shellFailRate 不该出值格');
  assert.strictEqual(X.isSessionSortKey('readLinesMed'), true,
    'readLinesMed 的入口丢了（这一版唯一新加的排序键）');
});

/* ══════ 479~485 分半信度偏低的那五项：选中时给「这条尺子怎么量」（不撤键、不改标签）══════
 *
 * 背景：G6 分半信度闸门第一次真跑就判出现役五项偏低（两次独立测量，负相关也算低）：
 *   userMessageShare    -0.3999 / -0.218
 *   callDensityTrend    -0.1983 / -0.189
 *   toolFailRatio        0.1831 /  0.210
 *   resultCharsPerCall   0.2116 /  0.222
 *   outputInputRatio     0.2512 /  0.286
 *
 * 做法：**不改下拉框标签**（395 的 en<=25 / zh<=11 是实测钉住的，其中两项余量为 0），
 * 改成「选中态提示」—— sort 落到这五项时，在既有的 .gt-sessions-note 说明条里补一句整句，
 * 同一句也拼进 select 的 title。键数、键序、选项文案、渲染结构一律不动。
 *
 * **按诊断分流，四类不共用一句话**（一句概括五种情况等于没说）：
 *   · 判据不适用 —— 它的值本身就是两半之比，再切是「半场的半场」
 *   · 结构性     —— 负的分半信度 = 两半测的不是同一件事，且随会话进程变化
 *   · 小分母     —— 56.6% 恒为 0，1 次失败 / 4 次调用就能排到榜首
 *   · 相位效应   —— 整份值近似前半（同一类里两项各带自己的实测数字）
 *
 * 每条断言都写明预期的红色变异。
 */

/* 479 五项各有一条整句提示（中英各一份），其余键返回空串。
 * 红法：删掉任一项的提示 / 把其它键也塞进表里。 */
testExtra('479 五项各有整句提示，其余键返回空串（中英都查、缺省回落 zh）', () => {
  const expect = ['callDensityTrend', 'userMessageShare', 'toolFailRatio', 'resultCharsPerCall', 'outputInputRatio'];
  expect.forEach((k) => {
    const zh = X.sessionsSortCaveat(k, 'zh');
    const en = X.sessionsSortCaveat(k, 'en');
    assert.ok(typeof zh === 'string' && zh.trim().length > 0, k + ' 的 zh 提示是空串（选中态会什么都不说）');
    assert.ok(typeof en === 'string' && en.trim().length > 0, k + ' 的 en 提示是空串（只写了一边）');
    assert.strictEqual(/[一-龥]/.test(zh), true, k + ' 的 zh 提示里没有中文: ' + zh);
    assert.strictEqual(/[A-Za-z]/.test(en), true, k + ' 的 en 提示里没有英文: ' + en);
    assert.strictEqual(X.sessionsSortCaveat(k), zh, k + ' 的 lang 缺省没有回落 zh');
  });
  const others = X.SESSION_SORT_KEYS.filter((k) => expect.indexOf(k) < 0);
  assert.strictEqual(others.length, 21, '受检的其余排序键不是 21 个（键表变了？）: ' + others.length);
  others.forEach((k) => {
    assert.strictEqual(X.sessionsSortCaveat(k, 'zh'), '', k + ' 不该有提示（会误导：它不是低信度键）');
    assert.strictEqual(X.sessionsSortCaveat(k, 'en'), '', k + ' 的 en 也不该有提示');
  });
  ['', 'burn', null, undefined, 0].forEach((bad) => {
    assert.strictEqual(X.sessionsSortCaveat(bad, 'zh'), '', '坏形状的键不该产出提示: ' + String(bad));
  });
});

/* 480 四类按诊断分流，各写各的：一个词概括五种情况在这里红。
 * 红法：把五条都写成同一句（甚至同一个词）→ 文本去重后少于 5 条；把两项的实测数字抄混 → 数字归属断言红。 */
testExtra('480 四类提示各写各的：判据不适用 / 结构性 / 小分母 / 相位效应，数字不串门', () => {
  const texts = ['callDensityTrend', 'userMessageShare', 'toolFailRatio', 'resultCharsPerCall', 'outputInputRatio']
    .map((k) => X.sessionsSortCaveat(k, 'zh'));
  assert.strictEqual(new Set(texts).size, 5, '五条提示不是句句不同的：' + texts.join(' | '));
  const has = (k, needle) => {
    const t = X.sessionsSortCaveat(k, 'zh');
    assert.ok(t.indexOf(needle) >= 0, k + ' 的提示里缺「' + needle + '」: ' + t);
  };
  // 判据不适用（不是「不稳」，是尺子量不了它）
  has('callDensityTrend', '不适用');
  has('callDensityTrend', '半场');
  // 结构性：负相关 + 随会话进程变化 + 与记录数的关系
  has('userMessageShare', '负');
  has('userMessageShare', '随会话进程');
  has('userMessageShare', '记录数');
  // 小分母：恒为 0 的比例 + 少量调用时被放大
  has('toolFailRatio', '86 / 152');
  has('toolFailRatio', '少量调用');
  // 相位效应：两项同一类，但各写自己的实测数（前半/后半不一）
  has('resultCharsPerCall', '3693');
  has('resultCharsPerCall', '1408');
  has('outputInputRatio', '0.257');
  has('outputInputRatio', '0.576');
  // 数字不串门：相位效应那两个值只属于各自那一项
  assert.strictEqual(X.sessionsSortCaveat('toolFailRatio', 'zh').indexOf('3693'), -1, '小分母的提示里混进了字数额');
  assert.strictEqual(X.sessionsSortCaveat('resultCharsPerCall', 'zh').indexOf('0.257'), -1, '两项的实测数抄混了');
});

/* 481 措辞纪律：只描述「这个量在什么情况下会误导」，不判好坏。
 * 红法：把提示改成「这个指标很差 / 不可靠 / unstable」→ 这里红。
 * 表里留 stable 是有意的：它藏在 unstable 里 —— 想用一个更重的词表达「不稳」会被咬住。
 * 但「失败 / fail」不进表：那是 toolFailRatio 的指标名本身（同 398 的口径）。 */
testExtra('481 五条提示中英都不含评价词（同 396 / 398 / 451 那把尺子）', () => {
  const bannedZh = ['好', '坏', '差', '低效', '高效', '慢', '拖沓', '卡顿', '性能', '质量', '健康', '稳定', '可靠', '错误', '风险', '优秀', '弱'];
  const bannedEn = ['good', 'bad', 'worst', 'best', 'efficien', 'slow', 'fast', 'quality', 'health', 'stable', 'error', 'risk', 'brittle', 'poor', 'waste'];
  assert.strictEqual(bannedZh.indexOf('失败'), -1, '「失败」是指标名，不能进禁忌表');
  assert.strictEqual(bannedEn.indexOf('fail'), -1, '「fail」是指标名，不能进禁忌表');
  ['callDensityTrend', 'userMessageShare', 'toolFailRatio', 'resultCharsPerCall', 'outputInputRatio'].forEach((k) => {
    const zh = X.sessionsSortCaveat(k, 'zh');
    const en = X.sessionsSortCaveat(k, 'en').toLowerCase();
    bannedZh.forEach((w) => assert.strictEqual(zh.indexOf(w), -1,
      k + ' 的 zh 提示出现评价词「' + w + '」（说的是尺子，不是会话）: ' + zh));
    bannedEn.forEach((w) => assert.strictEqual(en.indexOf(w), -1,
      k + ' 的 en 提示出现评价词「' + w + '」: ' + en));
  });
  // 反向自检：这张表抓得住典型改写（否则纪律本身成了摆设）
  assert.ok(bannedZh.some((w) => '这个指标很差'.indexOf(w) >= 0), '禁忌词表抓不住「很差」');
  assert.ok(bannedEn.some((w) => 'this metric is unstable'.toLowerCase().indexOf(w) >= 0),
    'en 禁忌词表抓不住 unstable（stable 本该在表里）');
});

/* 482 形状是「一句整话」，不是一个词：太短会把「按诊断分流」退化成换个词再说一遍。
 * 红法：把提示改成「偏低」两个字 → 长度下界红。 */
testExtra('482 提示是一句整话（够长、单行），不是换个词再说一遍', () => {
  ['callDensityTrend', 'userMessageShare', 'toolFailRatio', 'resultCharsPerCall', 'outputInputRatio'].forEach((k) => {
    const zh = X.sessionsSortCaveat(k, 'zh');
    const en = X.sessionsSortCaveat(k, 'en');
    assert.ok(zh.length >= 30, k + ' 的 zh 提示太短，说明不了「怎么 misleading」: ' + zh.length + ' 字 ' + zh);
    assert.ok(en.length >= 60, k + ' 的 en 提示太短: ' + en.length + ' 字符 ' + en);
    assert.ok(zh.length <= 160, k + ' 的 zh 提示太长（说明条是整句，不是一段）: ' + zh.length + ' 字');
    assert.ok(en.length <= 320, k + ' 的 en 提示太长: ' + en.length + ' 字符');
    [zh, en].forEach((s) => assert.strictEqual(s.indexOf('\n'), -1, k + ' 的提示里有换行（说明条会断成两行）'));
  });
});

/* 483 真的上屏：选中 toolFailRatio（现成的渲染捕获）→ 说明条出现且文本逐字等于纯函数；
 * 默认 burn → 一条都不出现。红法：只写 STRINGS 不接渲染 / 让提示对所有键都出现。 */
testExtra('483 选中低信度键时说明条真的出现（默认 burn 时一条都没有）', () => {
  const pick = (cap) => (cap && Array.isArray(cap.nodes) ? cap.nodes : [])
    .filter((n) => n.props && n.props['data-gt'] === 'sessions-sort-caveat');
  const hit = pick(smokeResult.sessionsToolFailCapture);
  assert.strictEqual(hit.length, 1, 'sort=toolFailRatio 时应恰好一条选中态提示，实际 ' + hit.length);
  assert.strictEqual(hit[0].props.className, 'gt-sessions-note',
    '没复用现有说明条样式（发明了新视觉语言）');
  assert.strictEqual(hit[0].props.role, 'status', '说明条缺 role=status');
  assert.strictEqual(hit[0].props.children, X.sessionsSortCaveat('toolFailRatio', 'zh'),
    '上屏文本与纯函数不是同一句');
  assert.strictEqual(pick(smokeResult.sessionsEvennessCapture).length, 0,
    '默认排序（burn）不该出现选中态提示');
});

/* 484 下拉框 title 会跟着当前键变（悬停就能看到，不用先滚到底部）。
 * 红法：title 写死回 tt('sessionsSortLabel') → 红。 */
testExtra('484 select 的 title 在选中低信度键时带上提示，其余键与升级前逐字一致', () => {
  const titleOf = (cap) => {
    const sel = (cap && cap.nodes ? cap.nodes : []).find((n) => n.props && n.props['data-gt'] === 'sessions-sort');
    assert.ok(sel, '渲染捕获里找不到排序下拉');
    return String(sel.props.title);
  };
  const zhLabel = X.STRINGS.zh.sessionsSortLabel;
  assert.strictEqual(titleOf(smokeResult.sessionsEvennessCapture), zhLabel,
    '默认排序的 title 变了（应保持升级前的「排序」）');
  const cav = titleOf(smokeResult.sessionsToolFailCapture);
  assert.ok(cav.indexOf(zhLabel) === 0, 'title 应以「排序」开头: ' + cav);
  assert.ok(cav.indexOf(X.sessionsSortCaveat('toolFailRatio', 'zh')) >= 0,
    'title 里没有当前键的提示: ' + cav);
});

/* 485 与 partial / missing / budget 共存：四条说明行是各自独立的兄弟节点，谁也不覆盖谁。
 * 红法：把 partial 那条说明改成提示行（覆盖）→ 源码里 sessions-partial 消失，这里红。 */
testExtra('485 选中态提示与 partial / missing / budget 三行共存（各自独立，不互相覆盖）', () => {
  const stub = (type, props, ...kids) => ({
    type, props: Object.assign({}, props, { children: kids.length === 1 ? kids[0] : kids }),
  });
  const row = X.sessionsSortCaveatRow(stub, 'toolFailRatio', 'zh');
  assert.ok(row, 'toolFailRatio 没产出说明条');
  assert.strictEqual(row.props['data-gt'], 'sessions-sort-caveat');
  assert.strictEqual(row.props.className, 'gt-sessions-note', '没复用现有说明条样式');
  assert.strictEqual(row.props.children, X.sessionsSortCaveat('toolFailRatio', 'zh'));
  assert.strictEqual(X.sessionsSortCaveatRow(stub, 'burn', 'zh'), null, '默认键不该产出说明条');
  assert.strictEqual(X.sessionsSortCaveatRow(stub, 'nope', 'zh'), null, '未知键不该产出说明条');
  // 构建器不读 sessInfo（签名里根本没有）：共存由结构保证，不靠「谁先谁后」
  assert.ok(/function sessionsSortCaveatRow\(h, key, lang\)/.test(src),
    '说明条构建器多读了信息参数（共存会退化成覆盖）');
  // 四条说明行的 data-gt 一个都不许少（覆盖 = 这里红）
  ['sessions-partial', 'sessions-missing', 'sessions-budget', 'sessions-sort-caveat'].forEach((g) => {
    assert.ok(src.indexOf("'data-gt': '" + g + "'") >= 0, g + ' 说明行不在源码里了（被覆盖？）');
  });
  // 接线：渲染处真的调构建器（纯函数再好不上屏也等于零）
  assert.ok(src.indexOf('sessionsSortCaveatRow(h, sessSort, lang)') >= 0,
    '说明条没接进渲染（纯函数再好也不上屏）');
});

/* ── v1.110.0 · DSH 0.3.0-rc.1 适配 ────────────────────────────────────────
 * 0.3.0 把三处客户端 API 换了形状。这里钉的是「新旧两种形状都认」，
 * 而不是「改成新的」—— 插件要能在两个版本上都跑，删掉旧分支等于替一部分用户开门。
 *
 * 每条的红色变异都写在行内。
 */

/* 486 投影取值认两种形状：新 faceOf(key).getSnapshot()、旧 get(key)。
 * 红法：删掉新版分支 -> 新夹具 null；删掉旧版分支 -> 旧夹具 null。 */
testExtra('486 readOneProjection 认新旧两种投影形状（faceOf+getSnapshot / get）', () => {
  const R = X.readOneProjection;
  assert.strictEqual(typeof R, 'function', 'readOneProjection 没导出（自测打不到）');
  // 新形状：faceOf -> ObservableSnapshot
  const newShape = { faceOf: (k) => ({ getSnapshot: () => (k === 'turnOutline' ? [{ id: 1 }] : { settledMs: 42 }) }) };
  assert.deepStrictEqual(R(newShape, 'turnOutline'), [{ id: 1 }], '新版形状取不到 turnOutline');
  assert.deepStrictEqual(R(newShape, 'subagentTiming'), { settledMs: 42 }, '新版形状取不到 subagentTiming');
  // 旧形状：get 直接给值
  const oldShape = { get: (k) => (k === 'turnOutline' ? [{ id: 2 }] : { settledMs: 7 }) };
  assert.deepStrictEqual(R(oldShape, 'turnOutline'), [{ id: 2 }], '旧版形状取不到 turnOutline（删了旧分支？）');
  assert.deepStrictEqual(R(oldShape, 'subagentTiming'), { settledMs: 7 }, '旧版形状取不到 subagentTiming');
  // 两种都没有 = null（不是 {}、不是 []：宁可没有，也不编一个空壳）
  assert.strictEqual(R({}, 'turnOutline'), null, '两种形状都没有时应当是 null');
  assert.strictEqual(R(null, 'turnOutline'), null, 'store 为 null 时应当返回 null 而不是抛错');
  assert.strictEqual(R(undefined, 'x'), null, 'store 为 undefined 时应当返回 null');
  // 新版 faceOf 返回的不是快照（形状不对）-> null，不要瞎调
  assert.strictEqual(R({ faceOf: () => ({}) }, 'k'), null, 'faceOf 返回无 getSnapshot 的对象时应为 null');
  assert.strictEqual(R({ faceOf: () => null }, 'k'), null, 'faceOf 返回 null 时应为 null');
});

/* 487 新版优先：两种形状同时存在时用 faceOf（0.3.0 的 get 已移除，留着是残留）。
 * 红法：把两个分支顺序调换。 */
testExtra('487 两种形状并存时优先用新形状（faceOf），不退回 get', () => {
  const both = {
    faceOf: () => ({ getSnapshot: () => 'NEW' }),
    get: () => 'OLD',
  };
  assert.strictEqual(X.readOneProjection(both, 'k'), 'NEW',
    '两种形状并存时取到了旧形状（分支顺序反了）');
});

/* 488 readProjections 的落点：两种形状都能拼出 { entries, settledMs }。
 * 红法：把 readProjections 里的 readOneProjection 换回 store.get -> 新夹具恒 null。 */
testExtra('488 readProjections 用 readOneProjection（新版投影能拼出 entries/settledMs）', () => {
  const src488 = X.__src || src;
  assert.ok(src488.indexOf('readOneProjection(store, \'turnOutline\')') >= 0,
    'readProjections 没用 readOneProjection（新版投影会恒 null）');
  assert.ok(src488.indexOf('readOneProjection(store, \'subagentTiming\')') >= 0,
    'readProjections 没对 subagentTiming 用 readOneProjection');
  // 旧写法不许残留
  assert.strictEqual(src488.indexOf("typeof store.get === 'function' ? store.get('turnOutline')"), -1,
    '还留着旧的 store.get 直取（新版下恒 null）');
});

/* 489 sessions.list 认两种形状：新版 ObservableSnapshot（有 getSnapshot）、旧版函数。
 * 红法：只留函数分支 -> 新版拿不到会话；只留快照分支 -> 旧版拿不到。 */
testExtra('489 sessions.list 的新版形状（getSnapshot().ids/byId）与旧版函数都被认', () => {
  const src489 = X.__src || src;
  // 新版分支存在：getSnapshot -> ids -> byId
  assert.ok(/list\.getSnapshot\(\)/.test(src489), '没有 list.getSnapshot() 分支（新版拿不到会话）');
  assert.ok(/snap2\.ids/.test(src489), '新版分支没读 ids');
  assert.ok(/snap2\.byId/.test(src489), '新版分支没读 byId');
  // 旧版分支还在：typeof list === 'function'
  assert.ok(/typeof list === 'function'/.test(src489), '删掉了旧版函数分支（老 Host 会拿不到会话）');
});

/* 490 cwd 回退链：先 binding.session（旧），再无 cwd 时读会话列表快照的 byId（新）。
 * 红法：删掉 byId 回退 -> 新版 cwd 恒空。 */
testExtra('490 cwd 先读 binding.session，取不到再读列表快照 byId（新版）', () => {
  const src490 = X.__src || src;
  assert.ok(/session\.cwd \|\| session\.workingDirectory/.test(src490),
    '删掉了旧版 binding.session.cwd 分支');
  assert.ok(/snap\.byId && props\.sessionId/.test(src490),
    '没有从列表快照 byId 取 cwd 的回退（新版 cwd 会恒空）');
  assert.ok(/typeof row\.cwd === 'string'/.test(src490),
    'byId 取 cwd 时没做类型检查（可能塞进非字符串）');
});

/* ── v1.110.1 · 子会话 Chat 的 conversation facet ───────────────────────────
 * DSH 0.3.0 起，Chat 组装只在某个 reference 持有 facets.conversation 时运行；
 * 不声明它，legacy.nodes 永远是空数组，泳道只剩 turnOutline 的任务/结果。
 * 这一组钉的是「必须声明」与「空数组的两种意思不能混」，不是某个具体写法。
 */

/* 491 retain 必须显式持有 conversation facet（漏了就是静默空 Chat）。
 * 红法：删掉 facets / 把 conversation 改成 false / 把 source 改掉。 */
testExtra('491 子会话 retain 显式持有 conversation facet，且保留 source 与 signal', () => {
  const sig = { aborted: false };
  const opt = X.childRetainOptions(sig);
  assert.ok(opt && typeof opt === 'object', 'childRetainOptions 没返回对象');
  assert.ok(opt.facets && typeof opt.facets === 'object', '没传 facets（Chat 组装器不会折叠）');
  assert.strictEqual(opt.facets.conversation, true, 'conversation facet 不是 true（空 Chat 会静默发生）');
  assert.strictEqual(opt.source, 'git-tree', 'source 被改掉了（retainInfo 的来源归属会错）');
  assert.strictEqual(opt.signal, sig, 'signal 没透传（取消/释放语义会坏）');
  assert.strictEqual(opt.connection, undefined, '不该显式改 connection：缺省 true 的语义要原样保留');
});

/* 492 调用点真的用了这个选项（纯函数对、调用点不用 = 白修）。
 * 红法：把 retain 调用改回内联 { source, signal }。 */
testExtra('492 真实 retain 调用点使用 childRetainOptions（不是内联对象）', () => {
  assert.ok(src.indexOf('svc.retain(address, childRetainOptions(ac.signal))') >= 0,
    'retain 调用点没走 childRetainOptions（facet 又会漏）');
  assert.strictEqual(src.indexOf("svc.retain(address, { source: 'git-tree', signal: ac.signal })"), -1,
    '还留着旧的、不带 facets 的 retain 调用');
});

/* 493 空数组的两种意思必须分开：facet 缺失是配置错，不是「还没加载」。
 * 红法：把 no-facet 与 empty 合并 / 让缺失也返回 empty（会继续无限轮询空 Chat）。 */
testExtra('493 childChatState 区分 rows / empty / no-facet / absent', () => {
  const C = X.childChatState;
  assert.strictEqual(C([{ kind: 'assistant' }], 1), 'rows', '有节点时应当 rows');
  assert.strictEqual(C([], 1), 'empty', 'facet 已持有但空 -> empty（继续轮询是对的）');
  assert.strictEqual(C([], 0), 'no-facet', 'facet 计数 0 -> no-facet（永远空，不是还没加载）');
  assert.strictEqual(C([], undefined), 'absent', '拿不到 retainInfo -> absent（老 Host 不改行为）');
  assert.strictEqual(C(null, 0), 'no-facet', 'nodes 为 null 且 facet 0 时也应当 no-facet');
  assert.notStrictEqual(C([], 0), 'empty', 'no-facet 被当成 empty 了（会永远轮询一个不存在的 Chat）');
  assert.notStrictEqual(C([], 1), 'no-facet', 'empty 被当成 no-facet 了（正常加载中的子会话被误报）');
});

/* 494 空 Chat 时诊断只报一次，且必须区分两种情况（不刷屏、不静默）。
 * 红法：删掉 chatFacetLogged 守卫 / 删掉诊断分支。 */
testExtra('494 空 Chat 只在结构性缺口时报一次：no-facet/absent 报，empty/rows 不报', () => {
  const S = X.shouldLogChildChatFacet;
  assert.strictEqual(S('no-facet', false), true, 'facet 缺失却不报（又变成静默）');
  assert.strictEqual(S('absent', false), true, '拿不到 retainInfo 时不报（老 Host 线索丢失）');
  assert.strictEqual(S('empty', false), false, '正常加载中也报（刷屏、误导）');
  assert.strictEqual(S('rows', false), false, '有节点还报（无意义日志）');
  assert.strictEqual(S('no-facet', true), false, '同一个子会话重复报（只报一次没生效）');
  assert.strictEqual(S('absent', true), false, '同一个子会话重复报 absent');
  assert.ok(src.indexOf("chat-' + state") >= 0, '诊断没带状态（分不出 facet 缺失与暂时为空）');
  assert.ok(/retainedFacets/.test(src), '诊断没读 retainedFacets（等于没判据）');
  assert.ok(/retainInfo\(id\)/.test(src), '诊断没走 retainInfo（拿不到 facet 计数）');
  assert.ok(src.indexOf('shouldLogChildChatFacet(state, chatFacetLogged[id] === true)') >= 0,
    '调用点没走 shouldLogChildChatFacet（守卫又变成不可测）');
});

/* ── v1.110.2 · 三条「子 Agent 轨迹」缺陷的回归 ───────────────────────────
 * 共同点：三条都是**静默**丢数据 —— 泳道串位、已收工子代理整类不读、长子代理只留最老 60 行。
 * 每条都配一个能杀死错误实现的断言，而不是只查源码字符串。
 */

/* 495 已收工的子代理必须有人读（旧实现在重会话里把它们整类剔掉）。
 * 红法：planChildReads 对 !isActive 直接丢弃（旧 filter 行为）。 */
testExtra('495 planChildReads 把已收工的子代理排进一次性读取，而不是丢掉', () => {
  const P = X.planChildReads;
  const cand = [
    { id: 'a-running' }, { id: 'b-done' }, { id: 'c-done' }, { id: 'd-running' },
  ];
  const active = { 'a-running': true, 'b-done': false, 'c-done': false, 'd-running': true };
  const fetched = {};
  const plan = P(cand, (id) => active[id] === true, (id) => fetched[id] === true, 32);
  assert.strictEqual(plan.poll.map((t) => t.id).join(','), 'a-running,d-running',
    '活跃的应进 poll，实际 ' + JSON.stringify(plan.poll.map((t) => t.id)));
  assert.strictEqual(plan.once.map((t) => t.id).join(','), 'b-done,c-done',
    '已收工的必须进 once（否则永远读不到），实际 ' + JSON.stringify(plan.once.map((t) => t.id)));
  assert.ok(plan.once.length > 0, '已收工的被整类丢弃了（重会话里泳道会永远空白）');
});

/* 496 已取过的（onceRead）不再重排；上限生效且活跃优先。
 * 红法：忽略 isFetched / 不切上限。 */
testExtra('496 planChildReads 尊重已取标记并按上限截断', () => {
  const P = X.planChildReads;
  const cand = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const done = { a: true, b: true, c: true };
  const allFetched = P(cand, () => true, (id) => done[id] === true, 32);
  assert.strictEqual(allFetched.poll.length + allFetched.once.length, 0,
    '三个都取过了还在排（会无限重复读）');
  const many = [];
  for (let i = 0; i < 50; i += 1) many.push({ id: 'c' + i });
  const capped = P(many, () => false, () => false, 8);
  assert.strictEqual(capped.once.length, 8, '上限没生效，实际 ' + capped.once.length);
  assert.strictEqual(capped.once.map((t) => t.id).join(','), 'c0,c1,c2,c3,c4,c5,c6,c7',
    '截断顺序不对（应当保持发现顺序）');
});

/* 497 子会话 Chat 只保留**最新** 60 条（旧实现保留最老，交付被切）。
 * 红法：改回从头部取。 */
testExtra('497 子会话节点超过上限时保留最新，而不是最老', () => {
  const nodes = [toolResult(1, 5000, 'subagent', { prompt: 'x', name: 'kid' }, { callTime: 1000 })];
  const childNodes = [];
  for (let i = 0; i < 100; i += 1) {
    childNodes.push({
      kind: 'tool-result', seq: i, time: 2000 + i * 10, callId: 'k' + i, name: 'pwsh',
      args: {}, call: { name: 'pwsh', argsRaw: '{}' }, isError: false, content: '', subCalls: [],
    });
  }
  const outlines = { 'kid': { nodes: childNodes, settledMs: 0 } };
  const catalog = [{ id: 'kid', childSessionId: 'kid', name: 'kid', createdAt: 0, mode: 'default' }];
  const tree = DEBUG.buildRelayTree(nodes, [], catalog, outlines);
  // 只看子会话自己的节点：父日志那条派发行时间戳是 1000，不参与上限统计
  const laneRows = tree.rows.filter((r) => r.lane > 0 && typeof r.sortTime === 'number' && r.sortTime >= 2000);
  assert.ok(laneRows.length > 0, '子泳道一行都没有');
  const lastTime = 2000 + 99 * 10;
  assert.ok(laneRows.some((r) => r.sortTime === lastTime),
    '最新的一条（' + lastTime + '）没出现 —— 保留了最老的 60 条？');
  const earliest = Math.min.apply(null, laneRows.map((r) => r.sortTime));
  assert.ok(earliest > 2000, '仍从最早的节点开始取（起点应为尾部窗口），实际最早 ' + earliest);
  assert.ok(laneRows.length <= 60, '超过 60 条上限，实际 ' + laneRows.length);
});

/* 498 子代理再派子代理时，那一行不能整条消失（旧实现 `return` 连行一起丢）。
 * 红法：把 isLaunchName 的分支改回 return。 */
testExtra('498 子会话里的派发（孙代理）仍有自己的一行，不再整条丢弃', () => {
  const nodes = [toolResult(1, 5000, 'subagent', { prompt: 'x', name: 'kid' }, { callTime: 1000 })];
  const outlines = {
    'kid': {
      nodes: [
        { kind: 'tool-result', seq: 1, time: 2100, callId: 'g1', name: 'team_dispatch',
          args: {}, call: { name: 'team_dispatch', argsRaw: '{}' }, isError: false, content: '', subCalls: [] },
        { kind: 'tool-result', seq: 2, time: 2200, callId: 'g2', name: 'pwsh',
          args: {}, call: { name: 'pwsh', argsRaw: '{}' }, isError: false, content: '', subCalls: [] },
      ],
      settledMs: 0,
    },
  };
  const catalog = [{ id: 'kid', childSessionId: 'kid', name: 'kid', createdAt: 0, mode: 'default' }];
  const tree = DEBUG.buildRelayTree(nodes, [], catalog, outlines);
  const names = tree.rows.filter((r) => r.lane > 0).map((r) => r.name);
  assert.ok(names.indexOf('pwsh') >= 0, '普通工具行丢了：' + JSON.stringify(names));
  assert.ok(names.indexOf('team_dispatch') >= 0,
    '孙代理那一行整条消失（旧实现的 return）：' + JSON.stringify(names));
});

/* 499 catalog 与派发按**名字**认人，位置错位时不串到别人头上。
 * 红法：改回一律 catalogList[k]。 */
testExtra('499 泳道按名字认 catalog，catalog 多一条也不会串到别的子代理', () => {
  const nodes = [toolResult(1, 5000, 'subagent', { prompt: 'x', name: 'tester' }, { callTime: 1000 })];
  // 故意把 catalog 的第一条换成别人：位置配对会把泳道 id 指到 's-other'
  const catalog = [
    { id: 's-other', childSessionId: 's-other', name: 'other', createdAt: 0, mode: 'default' },
    { id: 's-tester', childSessionId: 's-tester', name: 'tester', createdAt: 1, mode: 'default' },
  ];
  const outlines = { 's-tester': { nodes: [{ kind: 'type' }], settledMs: 0 } };
  const tree = DEBUG.buildRelayTree(nodes, [], catalog, outlines);
  assert.strictEqual(tree.lanes.length, 2, '应只有主泳道 + 1 条子泳道，实际 ' + tree.lanes.length);
  assert.strictEqual(tree.lanes[1].id, 's-tester',
    '泳道 id 串到了 ' + tree.lanes[1].id + '（按位置配对了 catalog）');
});

/* 500 discover 不再按「活跃」剔人（旧实现在重会话里把已收工的整类剔掉）。
 * 红法：把 discover 的 return 改回 out.filter(laneIsActive)。 */
testExtra('500 discover 的返回值不经过活跃性过滤（已收工的仍在候选里）', () => {
  // 行为面：discover 内部只依赖 catalogRef / svc；这里查它的返回表达式不含活跃过滤。
  const seg = src.slice(src.indexOf('const discover = function () {'), src.indexOf('const ac = new AbortController();'));
  assert.ok(seg.length > 0, '没找到 discover 源码段（重构了？请同步这条断言）');
  assert.strictEqual(/out\.filter\(function \(t\) \{ return t && laneIsActive/.test(seg), false,
    'discover 又按活跃性剔人（已收工子代理会永久读不到）');
  assert.ok(/return out;/.test(seg), 'discover 没有直接返回候选集');
});

if (extraFailures.length) {
  console.error('FAIL extras ' + extraPassed + '/' + EXTRA_TOTAL);
  extraFailures.forEach((f) => console.error(' - ' + f));
  process.exitCode = 1;
} else {
  console.log('PASS extras ' + EXTRA_TOTAL + '/' + EXTRA_TOTAL);
}

