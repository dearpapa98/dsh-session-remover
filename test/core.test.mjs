import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import {
  deleteSession, previewSession, listSessions, resolveOptions, scanSessionDirs, keyOf, rawId, variants, RemoveError,
} from '../lib/core.js';
import { apply } from '../index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TMP_BASE = path.join(HERE, '.tmp');
fs.mkdirSync(TMP_BASE, { recursive: true });

const ROOT = 'session-11111111-1111-4111-8111-111111111111';
const NEWROOT = '22222222-2222-4222-8222-222222222222';
const FORK = '33333333-3333-4333-8333-333333333333';
const SUB1 = '44444444-4444-4444-8444-444444444444';
const SUB2 = '55555555-5555-4555-8555-555555555555';
const SUB3 = '66666666-6666-4666-8666-666666666666';
const UNRELATED = '77777777-7777-4777-8777-777777777777';
const SUBFORK = '88888888-8888-4888-8888-888888888888';
const OPAQUE = '99999999-9999-4999-8999-999999999999';

function makeWorld() {
  const tmp = fs.mkdtempSync(path.join(TMP_BASE, 'run-'));
  const home = path.join(tmp, 'home');
  const sessionsRoot = path.join(home, 'sessions');
  const projectionRoot = path.join(home, 'storages', 'session_projcache', 'sessions');
  fs.mkdirSync(projectionRoot, { recursive: true });
  const rawConfig = {
    home, sessionsRoot, projectionRoot,
    stopTimeoutMs: 60, releaseDelayMs: 5, removeRetries: 3, removeRetryDelayMs: 10, cacheRetries: 3, cacheRetryDelayMs: 10,
  };
  const config = resolveOptions(rawConfig);
  const records = new Map();
  const state = { sessions: new Map(), agents: new Map(), events: [], workspaceCalls: [], flushed: 0, disposers: [], routes: new Map(), tools: [], initiator: undefined };

  function addSession(opts) {
    const { id, origin, parentSession, isSeeded = false, title, live = false, running = false, cached = true, materialize = true, blockIdle = false } = opts;
    const dir = path.join(sessionsRoot, 'proj', id);
    if (materialize) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), 'fake-log');
    }
    const header = { id, version: 4, createdAt: 1, cwd: 'C:\\work', isSeeded, delegationDepth: origin === 'subagent' ? 1 : 0 };
    if (origin !== undefined) header.origin = origin;
    if (parentSession !== undefined) header.parentSession = parentSession;
    const snapshot = { header, revision: 'r1', location: materialize ? { kind: 'jsonl', path: path.join(dir, 'session.v4.jsonl.zstd') } : undefined };
    records.set(keyOf(id), { header, dir, snapshot, title });
    if (cached) fs.writeFileSync(path.join(projectionRoot, id + '.json'), JSON.stringify({ version: 1, record: {} }));
    let liveSession;
    if (live || running) {
      liveSession = { id, header };
      const entry = { id, session: liveSession, detach() { state.sessions.delete(id); state.events.push(['session/disposed', id]); } };
      state.sessions.set(id, entry);
    }
    let agent;
    if (running || live) {
      let resolveIdle;
      const idle = new Promise((resolve) => { resolveIdle = resolve; });
      agent = {
        id, session: liveSession || { id, header }, status: running ? 'running' : 'idle', cancelled: [],
        cancel(cause) { this.cancelled.push(cause); if (!blockIdle) { this.status = 'idle'; resolveIdle(); } },
        whenIdle() { return idle; },
      };
      state.agents.set(id, { id, agent });
    }
    return { id, dir, agent };
  }

  const workspaces = [
    { id: 'w1', path: 'C:\\work', sessionIds: [ROOT, 'session-' + NEWROOT, 'session-' + UNRELATED], async detachSession(id) { state.workspaceCalls.push(['detach', id]); this.sessionIds = this.sessionIds.filter((x) => x !== id); } },
  ];
  const services = {
    sessionPersistence: {
      async list() { return [...records.values()].filter((r) => r.snapshot).map((r) => r.snapshot); },
      async stat(id) { for (const r of records.values()) if (r.header.id === id) return r.snapshot; return undefined; },
    },
    sessions: {
      store: state.sessions,
      list() { return [...state.sessions.values()].map((e) => e.session); },
      get(id) { return state.sessions.get(id)?.session; },
      async flush() { state.flushed += 1; return true; },
    },
    agents: {
      store: state.agents,
      list() { return [...state.agents.values()].map((e) => e.agent); },
      get(id) { return state.agents.get(id)?.agent; },
      detachEntered(entry) { state.agents.delete(entry.id); state.events.push(['agent/disposed', entry.id]); },
      currentInitiator() { return state.initiator; },
    },
    sessionProjections: {
      getProjectionsFromCache(header) { const r = records.get(keyOf(header.id)); return { values: { title: r && r.title } }; },
    },
    workspaceRegistry: {
      workspaces,
      archivedSessionIds: [ROOT, 'session-' + NEWROOT],
      pinnedSessionIds: [ROOT, 'session-' + NEWROOT],
      list() { return this.workspaces; },
      async unarchiveSession(id) { state.workspaceCalls.push(['unarchive', id]); this.archivedSessionIds = this.archivedSessionIds.filter((x) => x !== id); },
      async unpinSession(id) { state.workspaceCalls.push(['unpin', id]); this.pinnedSessionIds = this.pinnedSessionIds.filter((x) => x !== id); },
    },
    tools: {
      register(definition) { state.tools.push(definition); return () => {}; },
    },
    webServer: {
      register(route) { state.routes.set(route.path, route); return () => { state.routes.delete(route.path); }; },
    },
  };
  const ctx = {
    get(name) { return services[name]; },
    emit(...args) { state.events.push(args); },
    inject(deps, callback) {
      if (!deps.every((name) => services[name] !== undefined)) return;
      const sub = {
        get: ctx.get,
        effect(fn) { const dispose = fn(); if (typeof dispose === 'function') state.disposers.push(dispose); return dispose; },
      };
      callback(sub);
    },
    effect(fn) { return fn(); },
    logger: { warn() {}, info() {} },
  };
  return { tmp, home, sessionsRoot, projectionRoot, rawConfig, config, records, state, ctx, services, addSession };
}

function seedStandard(w) {
  w.addSession({ id: ROOT, title: '主任务' });
  w.addSession({ id: NEWROOT, title: '新格式根会话' });
  w.addSession({ id: FORK, isSeeded: true, parentSession: ROOT, title: '分叉分支' });
  w.addSession({ id: SUB1, origin: 'subagent', parentSession: ROOT, title: '子代理一' });
  w.addSession({ id: SUB2, origin: 'subagent', parentSession: SUB1, title: '嵌套子代理' });
  w.addSession({ id: SUB3, origin: 'subagent', parentSession: ROOT, title: '运行中的子代理', running: true });
  w.addSession({ id: SUBFORK, origin: 'subagent', isSeeded: true, parentSession: ROOT, title: '子代理内部分叉' });
  w.addSession({ id: UNRELATED, title: '无关会话' });
}

function exists(p) { try { fs.lstatSync(p); return true; } catch { return false; } }

test('ids normalize across both spellings and reject traversal', () => {
  assert.equal(rawId(ROOT), ROOT.slice(8));
  assert.equal(keyOf(ROOT), keyOf(ROOT.slice(8)));
  assert.deepEqual(variants(ROOT).sort(), [ROOT, ROOT.slice(8)].sort());
  assert.equal(variants('../evil').length, 0);
});

test('cascade deletes owned subagents deepest-first and leaves forks alone', async (t) => {
  const w = makeWorld();
  t.after(() => fs.rmSync(w.tmp, { recursive: true, force: true }));
  seedStandard(w);
  const report = await deleteSession(w.ctx, 'session-' + rawId(ROOT), { config: w.config });
  assert.equal(report.ok, true);
  const deleted = report.deleted.map((d) => d.sessionId).sort();
  assert.deepEqual(deleted, [ROOT, SUB1, SUB2, SUB3, SUBFORK].sort());
  assert.equal(report.deletedCount, 5);
  assert.deepEqual(report.descendants.sort(), [SUB1, SUB2, SUB3, SUBFORK].sort());
  assert.ok(report.results.findIndex((r) => r.sessionId === SUB2) < report.results.findIndex((r) => r.sessionId === ROOT));
  for (const id of [ROOT, SUB1, SUB2, SUB3, SUBFORK]) {
    assert.equal(exists(path.join(w.sessionsRoot, 'proj', id)), false, 'log dir removed: ' + id);
    assert.equal(exists(path.join(w.projectionRoot, id + '.json')), false, 'cache removed: ' + id);
  }
  for (const id of [FORK, UNRELATED, NEWROOT]) {
    assert.equal(exists(path.join(w.sessionsRoot, 'proj', id)), true, 'kept: ' + id);
    assert.equal(exists(path.join(w.projectionRoot, id + '.json')), true, 'cache kept: ' + id);
  }
  const running = report.results.find((r) => r.sessionId === SUB3);
  assert.equal(running.stopped, true);
  assert.equal(running.wasLive, true);
  assert.equal(running.released.agent, true);
  assert.equal(running.released.session, true);
  assert.equal(w.state.agents.size, 0);
  assert.equal(w.state.sessions.size, 0);
  assert.deepEqual(w.services.workspaceRegistry.workspaces[0].sessionIds, ['session-' + NEWROOT, 'session-' + UNRELATED]);
  assert.ok(w.state.workspaceCalls.some((c) => c[0] === 'detach' && c[1] === ROOT));
  assert.ok(w.state.workspaceCalls.some((c) => c[0] === 'unarchive' && c[1] === ROOT));
  assert.ok(w.state.workspaceCalls.some((c) => c[0] === 'unpin' && c[1] === ROOT));
  assert.equal(w.services.workspaceRegistry.archivedSessionIds.includes(ROOT), false);
  for (const id of [ROOT, SUB1, SUB2, SUB3, SUBFORK]) {
    assert.ok(w.state.events.some((e) => e[0] === 'api-session/removed' && e[1] === id), 'removed event: ' + id);
  }
  assert.equal(w.state.events.some((e) => e[0] === 'api-session/removed' && e[1] === FORK), false);
});

test('keepSubagents deletes only the target', async (t) => {
  const w = makeWorld();
  t.after(() => fs.rmSync(w.tmp, { recursive: true, force: true }));
  seedStandard(w);
  const report = await deleteSession(w.ctx, ROOT, { config: w.config, keepSubagents: true });
  assert.equal(report.ok, true);
  assert.deepEqual(report.deleted.map((d) => d.sessionId), [ROOT]);
  for (const id of [SUB1, SUB2, SUB3, SUBFORK]) assert.equal(exists(path.join(w.sessionsRoot, 'proj', id)), true);
});

test('deleting a subagent removes its own subtree, never the parent or siblings', async (t) => {
  const w = makeWorld();
  t.after(() => fs.rmSync(w.tmp, { recursive: true, force: true }));
  seedStandard(w);
  const report = await deleteSession(w.ctx, SUB1, { config: w.config });
  assert.equal(report.ok, true);
  assert.deepEqual(report.deleted.map((d) => d.sessionId).sort(), [SUB1, SUB2].sort());
  for (const id of [ROOT, SUB3, FORK, UNRELATED]) assert.equal(exists(path.join(w.sessionsRoot, 'proj', id)), true);
  assert.ok(report.notices.some((n) => n.code === 'subagent-parent-catalog'));
});

test('deleting a root fork touches no subagent', async (t) => {
  const w = makeWorld();
  t.after(() => fs.rmSync(w.tmp, { recursive: true, force: true }));
  seedStandard(w);
  const report = await deleteSession(w.ctx, FORK, { config: w.config });
  assert.equal(report.ok, true);
  assert.deepEqual(report.deleted.map((d) => d.sessionId), [FORK]);
  for (const id of [ROOT, SUB1, SUB2, SUB3, SUBFORK]) assert.equal(exists(path.join(w.sessionsRoot, 'proj', id)), true);
});

test('new-format root (bare uuid) cleans workspace spellings with session- prefix', async (t) => {
  const w = makeWorld();
  t.after(() => fs.rmSync(w.tmp, { recursive: true, force: true }));
  seedStandard(w);
  const report = await deleteSession(w.ctx, NEWROOT, { config: w.config });
  assert.equal(report.ok, true);
  assert.deepEqual(report.deleted.map((d) => d.sessionId), [NEWROOT]);
  assert.deepEqual(w.services.workspaceRegistry.workspaces[0].sessionIds, [ROOT, 'session-' + UNRELATED]);
  assert.equal(w.services.workspaceRegistry.archivedSessionIds.includes('session-' + NEWROOT), false);
  assert.equal(w.services.workspaceRegistry.pinnedSessionIds.includes('session-' + NEWROOT), false);
});

test('a running agent that never settles blocks deletion and keeps its files', async (t) => {
  const w = makeWorld();
  t.after(() => fs.rmSync(w.tmp, { recursive: true, force: true }));
  w.addSession({ id: ROOT, title: '主任务' });
  const blocked = w.addSession({ id: SUB3, origin: 'subagent', parentSession: ROOT, title: '卡住的子代理', running: true, blockIdle: true });
  const report = await deleteSession(w.ctx, SUB3, { config: w.config });
  assert.equal(report.ok, false);
  assert.equal(report.deletedCount, 0);
  assert.equal(report.incomplete[0].step, 'stop-agent');
  assert.equal(exists(blocked.dir), true);
  assert.equal(exists(path.join(w.projectionRoot, SUB3 + '.json')), true);
  assert.equal(w.state.events.some((e) => e[0] === 'api-session/removed'), false);
  assert.equal(blocked.agent.cancelled.length, 1);
});

test('an opaque backend without per-session artifacts is refused, not reported as deleted', async (t) => {
  const w = makeWorld();
  t.after(() => fs.rmSync(w.tmp, { recursive: true, force: true }));
  w.addSession({ id: OPAQUE, materialize: false, cached: false, title: '不透明后端会话' });
  const report = await deleteSession(w.ctx, OPAQUE, { config: w.config });
  assert.equal(report.ok, false);
  assert.equal(report.deletedCount, 0);
  assert.equal(report.incomplete[0].step, 'log-directory');
  assert.ok(report.incomplete[0].detail.includes('opaque'));
  assert.equal(w.state.events.some((e) => e[0] === 'api-session/removed'), false);
});

test('invalid and unknown ids fail with explicit codes', async (t) => {
  const w = makeWorld();
  t.after(() => fs.rmSync(w.tmp, { recursive: true, force: true }));
  await assert.rejects(() => deleteSession(w.ctx, '../etc', { config: w.config }), (error) => error instanceof RemoveError && error.code === 'INVALID_ID');
  await assert.rejects(() => deleteSession(w.ctx, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', { config: w.config }), (error) => error instanceof RemoveError && error.code === 'NOT_FOUND');
});

test('preview and discovery describe the owned tree without mutating anything', async (t) => {
  const w = makeWorld();
  t.after(() => fs.rmSync(w.tmp, { recursive: true, force: true }));
  seedStandard(w);
  const preview = await previewSession(w.ctx, 'session-' + rawId(ROOT), w.config);
  assert.equal(preview.ok, true);
  assert.equal(preview.target.sessionId, ROOT);
  assert.equal(preview.target.archived, true);
  assert.equal(preview.running, true);
  assert.equal(preview.total, 5);
  assert.equal(preview.maxDepth, 2);
  assert.deepEqual(preview.descendants.map((d) => d.sessionId).sort(), [SUB1, SUB2, SUB3, SUBFORK].sort());
  assert.equal(exists(path.join(w.sessionsRoot, 'proj', ROOT)), true);
  assert.equal(w.state.workspaceCalls.length, 0);
  const listed = await listSessions(w.ctx);
  assert.deepEqual(listed.roots.map((r) => r.sessionId).sort(), [ROOT, NEWROOT, FORK, UNRELATED].sort());
  assert.equal(listed.subagentCount, 4);
});

test('scanSessionDirs only matches directories named after the id inside the root', (t) => {
  const w = makeWorld();
  t.after(() => fs.rmSync(w.tmp, { recursive: true, force: true }));
  w.addSession({ id: SUB1, origin: 'subagent', parentSession: ROOT });
  const dirs = scanSessionDirs(w.sessionsRoot, SUB1);
  assert.equal(dirs.length, 1);
  assert.equal(path.basename(dirs[0]), SUB1);
  assert.equal(scanSessionDirs(w.sessionsRoot, ROOT).length, 0);
});

function mockRequest(method, body, headers) {
  const req = new EventEmitter();
  req.method = method;
  req.headers = headers || {};
  req.socket = {};
  req.url = '/';
  req.destroy = () => {};
  queueMicrotask(() => { if (body !== undefined) req.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))); req.emit('end'); });
  return req;
}
function mockResponse() {
  const res = { statusCode: 0, headers: {}, body: '', setHeader(k, v) { this.headers[k] = v; }, end(text) { this.body = text || ''; } };
  res.json = () => JSON.parse(res.body);
  return res;
}

test('host entry registers authenticated routes and no model tool by default', async (t) => {
  const w = makeWorld();
  t.after(() => fs.rmSync(w.tmp, { recursive: true, force: true }));
  seedStandard(w);
  apply(w.ctx, w.rawConfig);
  assert.ok(w.state.routes.has('/__dsh-session-remover/preview'));
  assert.ok(w.state.routes.has('/__dsh-session-remover/delete'));
  assert.equal(w.state.tools.length, 0);

  const deleteRoute = w.state.routes.get('/__dsh-session-remover/delete');
  const previewRoute = w.state.routes.get('/__dsh-session-remover/preview');
  assert.equal(deleteRoute.auth, 'required');

  let res = mockResponse();
  await previewRoute.handler(mockRequest('GET'), res, {});
  assert.equal(res.statusCode, 405);
  res = mockResponse();
  await previewRoute.handler(mockRequest('POST', { sessionId: UNRELATED }), res, undefined);
  assert.equal(res.statusCode, 401);
  res = mockResponse();
  await previewRoute.handler(mockRequest('POST', { sessionId: UNRELATED }, { origin: 'https://evil.example', host: '127.0.0.1:44275' }), res, {});
  assert.equal(res.statusCode, 403);
  res = mockResponse();
  await previewRoute.handler(mockRequest('POST', { sessionId: UNRELATED }, { origin: 'http://127.0.0.1:44275', host: '127.0.0.1:44275' }), res, {});
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().target.sessionId, UNRELATED);
  res = mockResponse();
  await previewRoute.handler(mockRequest('POST', { sessionId: '../x' }), res, {});
  assert.equal(res.statusCode, 400);

  // Manual deletion works entirely through the authenticated route.
  res = mockResponse();
  await deleteRoute.handler(mockRequest('POST', { sessionId: ROOT }), res, {});
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().ok, true);
  assert.equal(exists(path.join(w.sessionsRoot, 'proj', ROOT)), false);
  assert.equal(exists(path.join(w.sessionsRoot, 'proj', FORK)), true);

  res = mockResponse();
  await deleteRoute.handler(mockRequest('POST', { sessionId: NEWROOT }), res, {});
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().ok, true);
});

test('only boolean exposeTool: true opts into registering the model tool', async (t) => {
  const w = makeWorld();
  t.after(() => fs.rmSync(w.tmp, { recursive: true, force: true }));
  seedStandard(w);
  apply(w.ctx, { ...w.rawConfig, exposeTool: 'true' });
  assert.equal(w.state.routes.has('/__dsh-session-remover/delete'), true);
  assert.equal(w.state.tools.length, 0);
  apply(w.ctx, { ...w.rawConfig, exposeTool: 1 });
  assert.equal(w.state.tools.length, 0);
});

test('opted-in session_delete still refuses the calling session and its ancestors', async (t) => {
  const w = makeWorld();
  t.after(() => fs.rmSync(w.tmp, { recursive: true, force: true }));
  seedStandard(w);
  apply(w.ctx, { ...w.rawConfig, exposeTool: true });
  assert.equal(w.state.tools.length, 1);
  assert.equal(w.state.tools[0].name, 'session_delete');
  const tool = w.state.tools[0];
  w.state.initiator = { id: UNRELATED };
  await assert.rejects(() => tool.execute({ sessionId: UNRELATED }, {}), /refused/);
  w.state.initiator = { id: SUB1 };
  await assert.rejects(() => tool.execute({ sessionId: ROOT }, {}), /refused/);
  w.state.initiator = { id: NEWROOT };
  const text = await tool.execute({ sessionId: ROOT }, {});
  assert.ok(text.includes('已永久删除 5 个会话'));
  assert.equal(exists(path.join(w.sessionsRoot, 'proj', ROOT)), false);
  assert.equal(exists(path.join(w.sessionsRoot, 'proj', FORK)), true);
  const discover = await tool.execute({ discover: true }, {});
  assert.ok(discover.includes(NEWROOT));
  const tree = await tool.execute({ discoverTree: NEWROOT }, {});
  assert.ok(tree.includes('子代理后代: 0 个'));
});
