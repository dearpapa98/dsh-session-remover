import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CODE = fs.readFileSync(path.join(HERE, '..', 'client.js'), 'utf8');
const SESSION_ID = 'session-11111111-1111-4111-8111-111111111111';

function textOf(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (node == null) return '';
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node === 'object' && node.children) return node.children.map(textOf).join(' ');
  return '';
}

function buttonsOf(node, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) { for (const child of node) buttonsOf(child, out); return out; }
  if (node.type === 'button') out.push(node);
  for (const child of node.children || []) buttonsOf(child, out);
  return out;
}

function makeHarness({ reactModule, previewStatus = 200, deleteStatus = 200 } = {}) {
  const calls = [];
  const notes = [];
  const subscriptions = [];
  const windowListeners = new Map();
  const response = (obj, status = 200) => ({ status, ok: status >= 200 && status < 300, json: async () => obj });
  const fetchImpl = async (url, init) => {
    const body = init && init.body ? JSON.parse(init.body) : null;
    calls.push({ url: String(url), method: init && init.method, body });
    if (String(url).includes('/__dsh-session-remover/preview')) {
      if (previewStatus !== 200) return response({ ok: false, error: 'unauthorized' }, previewStatus);
      return response({ ok: true, target: { sessionId: SESSION_ID, title: '测试会话', running: false, kind: 'root' }, descendants: [{ sessionId: 'child-1', depth: 1 }], maxDepth: 1, notices: [] });
    }
    if (String(url).includes('/__dsh-session-remover/delete')) {
      if (deleteStatus !== 200) return response({ ok: false, deletedCount: 0, deleted: [], failed: [{ sessionId: SESSION_ID }], incomplete: [{ sessionId: SESSION_ID, step: 'stop-agent', detail: 'refused' }], error: 'refused' }, deleteStatus);
      return response({ ok: true, rootSessionId: SESSION_ID, title: '测试会话', total: 2, deletedCount: 2, deleted: [{ sessionId: SESSION_ID }, { sessionId: 'child-1' }], failed: [], descendants: [{ sessionId: 'child-1' }], incomplete: [], notices: [] });
    }
    return response({ error: 'not found' }, 404);
  };
  const ReactMock = {
    createElement(type, props, ...children) { return { type, props: props || {}, children }; },
    useState(initial) { return [typeof initial === 'function' ? initial() : initial, () => {}]; },
    useEffect(fn) { const clean = fn(); if (typeof clean === 'function') subscriptions.push(clean); },
  };
  let registration = null;
  const fakeWindow = {
    __ModuleLoader__: { load(reg) { registration = reg; } },
    addEventListener(type, fn) { windowListeners.set(type, (windowListeners.get(type) || 0) + 1); },
    removeEventListener(type) { windowListeners.set(type, Math.max(0, (windowListeners.get(type) || 0) - 1)); },
  };
  const ctx = {
    slots: {
      inject(name, cb) { assert.equal(name, 'shell.overlay'); return cb(); },
      register(options, component) { ctx.slot = { options, component }; return () => {}; },
    },
    inject(deps, cb) { cb(ctx); },
    effect(fn) { return fn(); },
  };
  ctx.get = () => undefined;
  ctx.contextMenus = {
    register(contribution) { ctx.menu = contribution; return () => {}; },
    notify(text, success) { notes.push({ text, success }); },
  };
  ctx.sessions = { refresh() { notes.push({ refreshed: true }); } };
  const sandbox = { window: fakeWindow, navigator: { language: 'zh-CN' }, fetch: fetchImpl, setTimeout, clearTimeout, console };
  vm.createContext(sandbox);
  vm.runInContext(CODE, sandbox, { filename: 'client.js' });
  assert.ok(registration, 'client.js must register a module factory');
  assert.equal(registration.id, 'dsh-session-task-remover');
  const required = [];
  const exportsObj = registration.factory((specifier) => { required.push(specifier); if (specifier !== 'react') throw new Error('unexpected require ' + specifier); return reactModule || ReactMock; });
  assert.deepEqual(required, ['react']);
  assert.deepEqual(Array.from(exportsObj.inject), ['slots']);
  exportsObj.apply(ctx);
  assert.ok(ctx.slot, 'overlay dialog must be registered');
  assert.deepEqual({ name: ctx.slot.options.name, id: ctx.slot.options.id }, { name: 'shell.overlay', id: 'session-remover-dialog' });
  assert.equal(typeof ctx.slot.component, 'function');
  assert.ok(ctx.menu, 'session menu contribution must be registered');
  assert.deepEqual({ id: ctx.menu.id, target: ctx.menu.target }, { id: 'session.delete', target: 'session' });
  const actions = ctx.menu.resolve({ sessionId: SESSION_ID, displayTitle: '测试会话' }, new AbortController().signal);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].label, '删除会话');
  assert.equal(actions[0].danger, true);
  return { ctx, actions: actions[0], calls, notes, subscriptions, windowListeners };
}

test('client registers overlay dialog and session menu and renders nothing before open', () => {
  const h = makeHarness();
  assert.equal(h.ctx.slot.component(), null);
  assert.equal(h.calls.length, 0);
});

test('opening the menu action renders the dialog and confirming deletes with the expected payloads', async () => {
  const h = makeHarness();
  h.actions.run();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(h.calls.map((c) => [c.method, c.url, c.body]), [['POST', '/__dsh-session-remover/preview', { sessionId: SESSION_ID }]]);
  const tree = h.ctx.slot.component();
  assert.ok(tree, 'Dialog must render after the menu action runs (React must be in scope)');
  const text = textOf(tree);
  assert.match(text, /删除会话/);
  assert.match(text, /测试会话/);
  assert.match(text, /1 个子代理任务/);
  assert.match(text, /永久删除/);
  const buttons = buttonsOf(tree);
  assert.deepEqual(buttons.map(textOf), ['取消', '永久删除']);
  const confirm = buttons.find((b) => textOf(b).includes('永久删除'));
  assert.equal(typeof confirm.props.onClick, 'function');
  confirm.props.onClick();
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(h.calls.map((c) => [c.method, c.url, c.body]), [
    ['POST', '/__dsh-session-remover/preview', { sessionId: SESSION_ID }],
    ['POST', '/__dsh-session-remover/delete', { sessionId: SESSION_ID, keepSubagents: false }],
  ]);
  assert.equal(h.ctx.slot.component(), null, 'dialog closes after success');
  assert.equal(h.notes[0].success, true);
  assert.match(h.notes[0].text, /已删除 2 个会话/);
  assert.ok(h.notes.some((n) => n.refreshed), 'session list refresh is requested');
  for (const clean of h.subscriptions) clean();
  assert.equal(h.windowListeners.get('keydown') || 0, 0, 'keyboard listener is removed');
});

test('cancel closes the dialog without calling delete', async () => {
  const h = makeHarness();
  h.actions.run();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const cancel = buttonsOf(h.ctx.slot.component()).find((b) => textOf(b) === '取消');
  cancel.props.onClick();
  assert.equal(h.ctx.slot.component(), null);
  assert.equal(h.calls.length, 1);
  assert.ok(!h.calls.some((c) => c.url.includes('/delete')));
  for (const clean of h.subscriptions) clean();
});

test('a REST-style failure response is shown in the dialog and keeps it open', async () => {
  const h = makeHarness({ previewStatus: 401 });
  h.actions.run();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const tree = h.ctx.slot.component();
  assert.ok(tree);
  assert.match(textOf(tree), /无法读取会话信息：unauthorized/);
  assert.deepEqual(buttonsOf(tree).map(textOf), ['取消'], 'no confirm button when preview failed');
  for (const clean of h.subscriptions) clean();
});

test('a failed delete keeps the dialog open with incomplete details', async () => {
  const h = makeHarness({ deleteStatus: 500 });
  h.actions.run();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const confirm1 = buttonsOf(h.ctx.slot.component()).find((b) => textOf(b).includes('永久删除'));
  confirm1.props.onClick();
  await new Promise((resolve) => setTimeout(resolve, 30));
  const tree = h.ctx.slot.component();
  assert.ok(tree, 'dialog stays open on failure');
  const text = textOf(tree);
  assert.match(text, /删除失败/);
  assert.match(text, /stop-agent/);
  assert.match(text, /refused/);
  assert.equal(h.calls.filter((c) => c.url.includes('/delete')).length, 1);
  assert.ok(!h.notes.some((n) => n.success === true));
  for (const clean of h.subscriptions) clean();
});

test('a React namespace wrapped as default export is unwrapped', async () => {
  const inner = { createElement(type, props, ...children) { return { type, props: props || {}, children }; }, useState(initial) { return [initial, () => {}]; }, useEffect(fn) { const clean = fn(); if (typeof clean === 'function') clean(); } };
  const h = makeHarness({ reactModule: { default: inner } });
  assert.equal(h.ctx.slot.component(), null);
  // A default-wrapped CJS interop object must not crash initial render.
});
