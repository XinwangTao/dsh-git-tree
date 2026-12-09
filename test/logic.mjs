/* dsh-git-tree · 纯逻辑自测（node 直跑）
 *
 * 用 node:vm 把 client.js 当经典脚本执行，伪造 window 与 window.__ModuleLoader__，
 * 从 window.__DSH_GITTREE_DEBUG__ 取纯函数断言 7 条用例。
 *
 * 跑法：node dsh-git-tree\test\logic.mjs   → 必须 exit 0 且输出 PASS 7/7
 */
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert';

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
    useEffect() { /* 不跑副作用，避免依赖真实 DOM */ },
    useCallback(fn) { return fn; },
  };

  // 渲染树采集：a11y / 搜索 smoke 要断言「某个按钮/输入框/文本真的出现在输出里」，
  // 但不引真的 DOM —— 只把每个元素的 type/props 与所有文本子节点记下来。
  const captured = { nodes: [], text: [] };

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

  return { opened, warned, captured: captured };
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
const EXTRA_TOTAL = 22;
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

const DEFAULT_PREFS = { lang: null, dense: false, follow: true, focusLane: null };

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
  assert.deepEqual(X.readPrefs(normal), { lang: 'en', dense: true, follow: false, focusLane: 2 });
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
  const prefs = { lang: 'en', dense: true, follow: false, focusLane: 3 };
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

if (extraFailures.length) {
  console.error('FAIL extras ' + extraPassed + '/' + EXTRA_TOTAL);
  extraFailures.forEach((f) => console.error(' - ' + f));
  process.exitCode = 1;
} else {
  console.log('PASS extras ' + EXTRA_TOTAL + '/' + EXTRA_TOTAL);
}

