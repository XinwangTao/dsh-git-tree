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
    window: win2, console, setTimeout, clearTimeout, Date, JSON, Math, Array, Object,
    String, Number, Boolean, Error, RegExp, Map, Set, Promise, parseInt, parseFloat, isFinite, isNaN,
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

  function renderEl(el) {
    if (el == null || typeof el !== 'object') return el;
    if (Array.isArray(el)) { el.forEach(renderEl); return el; }
    const type = el.type;
    const props = el.props || {};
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

  return { opened, warned };
}

try {
  const r = fakeRuntimeSmoke();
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

