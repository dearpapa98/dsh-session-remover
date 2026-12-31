/**
 * dsh-session-task-remover - host-side core.
 *
 * No imports from @deepseek-ai/* packages: every DSH capability is discovered
 * from the running Cordis context. Current-version internals are only used as
 * guarded fallbacks after public/future APIs have been probed.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const PACKAGE_NAME = 'dsh-session-task-remover';
export const ROUTE_PREFIX = '/__dsh-session-remover';
export const TOOL_NAME = 'session_delete';

export class RemoveError extends Error {
  constructor(message, code = 'REMOVE_FAILED', status = 500) {
    super(message);
    this.name = 'RemoveError';
    this.code = code;
    this.status = status;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

/** A session id is used as a path segment candidate, so it must be a single safe segment. */
export function isValidSessionId(value) {
  return typeof value === 'string' && SAFE_ID.test(value) && !value.includes('..');
}

/** Strip the optional historical "session-" prefix. */
export function rawId(value) {
  const text = String(value ?? '').trim();
  return text.startsWith('session-') ? text.slice('session-'.length) : text;
}

/** Case-insensitive identity key shared by every spelling of one session. */
export function keyOf(value) {
  return rawId(value).toLowerCase();
}

export function sameId(left, right) {
  const a = keyOf(left);
  return a !== '' && a === keyOf(right);
}

/** Every safe spelling a session may use in workspace accounting or cache filenames. */
export function variants(value) {
  const original = String(value ?? '').trim();
  const raw = rawId(original);
  const out = new Set();
  for (const candidate of [original, raw, 'session-' + raw]) {
    if (isValidSessionId(candidate)) out.add(candidate);
  }
  return [...out];
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function positive(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function nonNegative(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

/** Resolve tunables defensively; apply() receives the raw row config. */
export function resolveOptions(config = {}, env = process.env) {
  const home = nonEmpty(config.home) || nonEmpty(env.DSH_HOME) || path.join(os.homedir(), '.dsh');
  const sessionsRoot = nonEmpty(config.sessionsRoot) || path.join(home, 'sessions');
  const projectionRoot = nonEmpty(config.projectionRoot) || path.join(home, 'storages', 'session_projcache', 'sessions');
  return {
    home,
    sessionsRoot,
    projectionRoot,
    deleteSubagents: config.deleteSubagents !== false && config.cascadeSubagents !== false,
    stopTimeoutMs: positive(config.stopTimeoutMs, 10000),
    releaseDelayMs: nonNegative(config.releaseDelayMs, 120),
    removeRetries: positive(config.removeRetries, 12),
    removeRetryDelayMs: nonNegative(config.removeRetryDelayMs, 120),
    cacheRetries: positive(config.cacheRetries, 10),
    cacheRetryDelayMs: nonNegative(config.cacheRetryDelayMs, 80),
  };
}

function messageOf(error) {
  if (error instanceof Error) return error.message;
  return String(error);
}

function svc(ctx, name) {
  try {
    const value = ctx && typeof ctx.get === 'function' ? ctx.get(name) : undefined;
    if (value !== undefined && value !== null) return value;
  } catch { /* optional service lookup */ }
  try {
    const value = ctx ? ctx[name] : undefined;
    return value === null ? undefined : value;
  } catch {
    return undefined;
  }
}

function safeList(service) {
  try {
    const value = service && typeof service.list === 'function' ? service.list() : [];
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

function headerOfSession(session) {
  if (!session || typeof session !== 'object') return undefined;
  if (session.header && typeof session.header === 'object') return session.header;
  if (session.data && session.data.header && typeof session.data.header === 'object') return session.data.header;
  if (typeof session.id === 'string') return { id: session.id };
  return undefined;
}

function titleFromProjection(result) {
  const value = result && result.values ? result.values.title : undefined;
  if (typeof value === 'string' && value.trim() !== '') return value.trim();
  if (value && typeof value === 'object' && typeof value.title === 'string') return value.title;
  return undefined;
}

function titleOf(ctx, record) {
  if (record.title) return record.title;
  const projections = svc(ctx, 'sessionProjections');
  try {
    if (record.liveSession && projections && typeof projections.getProjections === 'function') {
      const title = titleFromProjection(projections.getProjections(record.liveSession, ['title']));
      if (title) return title;
    }
  } catch { /* projection is optional */ }
  try {
    const header = record.header || record.snapshot?.header;
    if (header && projections && typeof projections.getProjectionsFromCache === 'function') {
      const title = titleFromProjection(projections.getProjectionsFromCache(header, ['title']));
      if (title) return title;
    }
  } catch { /* projection cache is optional */ }
  return undefined;
}

/**
 * Collect every session this process can see: persisted headers from the
 * backend-neutral persistence service, live sessions and live agents.
 */
export async function snapshotSessions(ctx, signal) {
  const map = new Map();
  let listError;
  const put = (header, extra = {}) => {
    const id = header && typeof header.id === 'string' ? header.id : undefined;
    if (!id) return undefined;
    const key = keyOf(id);
    const existing = map.get(key);
    const record = existing || { key, id, header, title: undefined, live: false, liveSession: undefined, agent: undefined, running: false, snapshot: undefined };
    record.id = id;
    record.header = { ...record.header, ...header };
    if (extra.snapshot) record.snapshot = extra.snapshot;
    if (extra.liveSession) { record.liveSession = extra.liveSession; record.live = true; }
    if (extra.agent) {
      record.agent = extra.agent;
      record.live = true;
      record.running = extra.agent.status === 'running';
    }
    if (extra.running === true) record.running = true;
    map.set(key, record);
    return record;
  };

  const persistence = svc(ctx, 'sessionPersistence');
  if (persistence && typeof persistence.list === 'function') {
    try {
      const snapshots = await persistence.list(signal === undefined ? undefined : { signal });
      for (const snapshot of Array.isArray(snapshots) ? snapshots : []) {
        if (snapshot && snapshot.header) put(snapshot.header, { snapshot });
      }
    } catch (error) {
      listError = messageOf(error);
    }
  }

  for (const session of safeList(svc(ctx, 'sessions'))) {
    const header = headerOfSession(session);
    if (header) put(header, { liveSession: session });
  }

  for (const agent of safeList(svc(ctx, 'agents'))) {
    if (!agent) continue;
    const header = headerOfSession(agent.session) || (typeof agent.id === 'string' ? { id: agent.id } : undefined);
    if (header) put(header, { agent });
  }

  return { map, listError };
}

/** Resolve one user-supplied id against the snapshot, then against stat(). */
export async function resolveRecord(ctx, requested, snapshot) {
  const key = keyOf(requested);
  if (!key) return undefined;
  const existing = snapshot.map.get(key);
  if (existing) return existing;

  const persistence = svc(ctx, 'sessionPersistence');
  if (persistence && typeof persistence.stat === 'function') {
    for (const candidate of variants(requested)) {
      try {
        const st = await persistence.stat(candidate);
        if (st && st.header && typeof st.header.id === 'string') {
          const record = { key: keyOf(st.header.id), id: st.header.id, header: st.header, live: false, running: false, snapshot: st };
          snapshot.map.set(record.key, record);
          return record;
        }
      } catch { /* try the next spelling */ }
    }
  }
  return undefined;
}

function entryFromRecord(record, depth, parentId, extra = {}) {
  return {
    key: record.key,
    id: record.id,
    header: record.header,
    title: titleOf(record.__ctx, record),
    depth,
    parentId,
    running: record.running === true,
    live: record.live === true,
    mode: extra.mode,
    label: extra.label,
    name: extra.name,
    sources: extra.sources || ['header'],
  };
}

/**
 * Compute the sessions owned by a target: subagent sessions whose durable
 * parentSession chain leads to the target, united with the runtime subagent
 * catalog (ctx.subagents.listDescendants). Root forks are never included;
 * only headers with origin === 'subagent' enter the ownership tree.
 */
export async function collectTree(ctx, target, snapshot, signal) {
  const root = target;
  const diagnostics = [];
  const notices = [];
  const entries = new Map();
  const depthByKey = new Map([[root.key, 0]]);

  // 1. Durable header ownership.
  const childrenByParent = new Map();
  for (const record of snapshot.map.values()) {
    const header = record.header || {};
    if (header.origin !== 'subagent') continue;
    const parentKey = keyOf(header.parentSession);
    if (!parentKey) continue;
    if (!childrenByParent.has(parentKey)) childrenByParent.set(parentKey, []);
    childrenByParent.get(parentKey).push(record);
  }
  const queue = [root.key];
  while (queue.length > 0) {
    const currentKey = queue.shift();
    const currentDepth = depthByKey.get(currentKey) || 0;
    for (const child of childrenByParent.get(currentKey) || []) {
      if (depthByKey.has(child.key)) continue;
      depthByKey.set(child.key, currentDepth + 1);
      entries.set(child.key, entryFromRecord({ ...child, __ctx: ctx }, currentDepth + 1, currentKey, { sources: ['header'] }));
      queue.push(child.key);
    }
  }

  // 2. Runtime catalog ownership (covers ids or depths the header scan missed).
  const subagents = svc(ctx, 'subagents');
  if (subagents && typeof subagents.listDescendants === 'function') {
    let listed;
    let lastError;
    for (const candidate of variants(root.id)) {
      try {
        listed = await subagents.listDescendants(candidate, signal);
        lastError = undefined;
        break;
      } catch (error) {
        lastError = error;
      }
    }
    if (Array.isArray(listed)) {
      for (const item of listed) {
        if (!item || typeof item.id !== 'string') continue;
        const key = keyOf(item.id);
        if (!key || key === root.key) continue;
        if (item.kind === 'diagnostic') {
          diagnostics.push({ id: item.id, reason: item.reason || 'unavailable', depth: item.depth, parentId: item.parentId });
          continue;
        }
        if (item.mode === 'external') continue;
        let record = snapshot.map.get(key);
        if (!record) {
          const persistence = svc(ctx, 'sessionPersistence');
          if (persistence && typeof persistence.stat === 'function') {
            for (const candidate of variants(item.id)) {
              try {
                const st = await persistence.stat(candidate);
                if (st && st.header && typeof st.header.id === 'string') {
                  record = { key, id: st.header.id, header: st.header, live: false, running: false, snapshot: st };
                  snapshot.map.set(key, record);
                  break;
                }
              } catch { /* not persisted under this spelling */ }
            }
          }
        }
        if (!record) {
          notices.push({ code: 'catalog-entry-without-session', sessionId: item.id, detail: 'catalog lists this child but no stored session was found; it was skipped' });
          continue;
        }
        if (record.header && record.header.origin !== 'subagent' && !entries.has(key)) {
          notices.push({ code: 'catalog-entry-not-subagent', sessionId: record.id, detail: 'catalog entry does not have origin=subagent; it was not deleted' });
          continue;
        }
        const catalogDepth = Number.isInteger(item.depth) && item.depth > 0 ? item.depth : 1;
        const depth = Math.max(catalogDepth, depthByKey.get(key) || 0);
        depthByKey.set(key, depth);
        const prior = entries.get(key);
        entries.set(key, entryFromRecord({ ...record, __ctx: ctx }, depth, item.parentId ? keyOf(item.parentId) : prior?.parentId, {
          mode: item.mode || prior?.mode,
          label: item.label || prior?.label,
          name: item.name || prior?.name,
          sources: prior ? ['header', 'catalog'] : ['catalog'],
        }));
      }
    } else {
      diagnostics.push({ id: root.id, reason: 'catalog unavailable: ' + messageOf(lastError || 'listDescendants failed'), depth: 0, parentId: undefined });
    }
  }

  const list = [...entries.values()].sort((a, b) => b.depth - a.depth || a.id.localeCompare(b.id));
  return { root, entries: list, diagnostics, notices };
}

function describe(record, depth) {
  const header = record.header || {};
  const kind = header.origin === 'subagent' ? 'subagent' : 'root';
  return {
    sessionId: record.id,
    title: record.title,
    kind,
    depth: depth === undefined ? 0 : depth,
    parentId: header.parentSession,
    running: record.running === true,
    live: record.live === true,
    mode: record.mode,
    label: record.label,
    name: record.name,
    forked: header.isSeeded === true && header.origin !== 'subagent',
    archived: undefined,
  };
}

/** List root sessions (subagents are summarized by count) for tool discovery. */
export async function listSessions(ctx, signal) {
  const snapshot = await snapshotSessions(ctx, signal);
  const roots = [];
  let subagentCount = 0;
  for (const record of snapshot.map.values()) {
    record.title = titleOf(ctx, record);
    if (record.header && record.header.origin === 'subagent') { subagentCount += 1; continue; }
    roots.push(describe(record, 0));
  }
  roots.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
  return { roots, subagentCount, listError: snapshot.listError };
}

/** Read-only preview of what deleting this target would remove. */
export async function previewSession(ctx, requested, config = {}, options = {}) {
  const raw = String(requested ?? '').trim();
  if (!isValidSessionId(raw)) throw new RemoveError('invalid session id', 'INVALID_ID', 400);
  const snapshot = await snapshotSessions(ctx, options.signal);
  const record = await resolveRecord(ctx, raw, snapshot);
  if (!record) throw new RemoveError('session not found: ' + raw, 'NOT_FOUND', 404);
  record.title = titleOf(ctx, record);
  const tree = await collectTree(ctx, record, snapshot, options.signal);
  const cascade = config.deleteSubagents !== false && config.cascadeSubagents !== false;
  const descendants = cascade ? tree.entries.map((entry) => describe(entry, entry.depth)) : [];
  const target = describe(record, 0);
  target.archived = archivedSet(svc(ctx, 'workspaceRegistry')).some((id) => sameId(id, record.id));
  return {
    ok: true,
    target,
    descendants,
    total: descendants.length + 1,
    maxDepth: descendants.reduce((max, item) => Math.max(max, item.depth), 0),
    cascade,
    running: target.running || descendants.some((item) => item.running),
    diagnostics: tree.diagnostics,
    notices: tree.notices,
    backend: backendOf(record.snapshot),
  };
}

function archivedSet(registry) {
  try {
    return registry && Array.isArray(registry.archivedSessionIds) ? [...registry.archivedSessionIds] : [];
  } catch {
    return [];
  }
}

function backendOf(snapshot) {
  if (!snapshot) return 'unknown';
  if (snapshot.location && typeof snapshot.location.kind === 'string') return snapshot.location.kind;
  if (snapshot.location && typeof snapshot.location.path === 'string') return 'file';
  return 'opaque';
}

// ---------------------------------------------------------------------------
// Live-object lookup and guarded release
// ---------------------------------------------------------------------------

function findLiveSession(sessions, id) {
  if (!sessions || typeof sessions.get !== 'function') return undefined;
  for (const candidate of variants(id)) {
    try {
      const found = sessions.get(candidate);
      if (found) return found;
    } catch { /* try next */ }
  }
  for (const session of safeList(sessions)) {
    const header = headerOfSession(session);
    if (header && sameId(header.id, id)) return session;
  }
  return undefined;
}

function findLiveAgent(agents, id) {
  if (!agents) return undefined;
  if (typeof agents.get === 'function') {
    for (const candidate of variants(id)) {
      try {
        const found = agents.get(candidate);
        if (found) return found;
      } catch { /* try next */ }
    }
  }
  for (const agent of safeList(agents)) {
    const candidates = [agent && agent.id, agent && agent.session && agent.session.id];
    if (candidates.some((candidate) => typeof candidate === 'string' && sameId(candidate, id))) return agent;
  }
  return undefined;
}

function findStoreEntry(service, id) {
  const store = service && service.store;
  if (!(store instanceof Map)) return undefined;
  for (const [key, entry] of store) {
    const candidates = [
      entry && typeof entry === 'object' ? entry.id : undefined,
      entry && entry.agent && entry.agent.id,
      typeof key === 'string' ? key : undefined,
    ];
    if (candidates.some((candidate) => typeof candidate === 'string' && sameId(candidate, id))) return { key, entry };
  }
  return undefined;
}

async function waitWithTimeout(promise, ms) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve(promise).then(() => true, () => false),
      new Promise((resolve) => { timer = setTimeout(() => resolve(false), ms); if (timer && typeof timer.unref === 'function') timer.unref(); }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Release one live agent. Public-looking registry methods are probed first so
 * a future DSH release that ships an official disposer is used automatically;
 * the current 0.3.x implementation is reached through its entered entry.
 */
async function releaseAgent(agents, agent, id) {
  if (!agent) return { ok: true, method: 'absent' };
  const stillLive = () => findLiveAgent(agents, id) !== undefined;
  if (agents) {
    for (const name of ['disposeAgent', 'dispose', 'removeAgent', 'remove', 'releaseAgent', 'release', 'deleteAgent', 'delete', 'detachAgent', 'detach', 'close']) {
      if (typeof agents[name] !== 'function') continue;
      try {
        const result = agents[name](id, agent);
        if (result && typeof result.then === 'function') await result;
        if (!stillLive()) return { ok: true, method: 'agents.' + name };
      } catch { /* try the next capability */ }
    }
  }
  for (const name of ['dispose', 'destroy', 'close']) {
    if (typeof agent[name] !== 'function') continue;
    try {
      const result = agent[name]();
      if (result && typeof result.then === 'function') await result;
      if (!stillLive()) return { ok: true, method: 'agent.' + name };
    } catch { /* fall through */ }
  }
  const found = findStoreEntry(agents, id);
  if (found && agents) {
    if (typeof agents.detachEntered === 'function') {
      try {
        agents.detachEntered(found.entry);
        if (!stillLive()) return { ok: true, method: 'agents.detachEntered (current-version adapter)' };
      } catch { /* fall through */ }
    }
    if (found.entry && typeof found.entry.detach === 'function') {
      try {
        found.entry.detach();
        if (!stillLive()) return { ok: true, method: 'agents.store entry.detach' };
      } catch { /* fall through */ }
    }
  }
  return { ok: !stillLive(), method: 'unavailable' };
}

/** Release one live session so session/disposed closes its write handle and notifies the UI. */
async function releaseSession(sessions, session, id) {
  if (!session) return { ok: true, method: 'absent' };
  const stillLive = () => findLiveSession(sessions, id) !== undefined;
  if (sessions) {
    for (const name of ['disposeSession', 'dispose', 'removeSession', 'remove', 'deleteSession', 'delete', 'detachSession', 'detach', 'close']) {
      if (typeof sessions[name] !== 'function') continue;
      try {
        const result = sessions[name](session, id);
        if (result && typeof result.then === 'function') await result;
        if (!stillLive()) return { ok: true, method: 'sessions.' + name };
      } catch { /* try the next capability */ }
    }
  }
  const found = findStoreEntry(sessions, id);
  if (found && found.entry && typeof found.entry.detach === 'function') {
    try {
      found.entry.detach();
      if (!stillLive()) return { ok: true, method: 'sessions entry.detach (current-version adapter)' };
    } catch { /* fall through */ }
  }
  if (found && sessions && typeof sessions.detachEntered === 'function') {
    try {
      sessions.detachEntered(found.entry);
      if (!stillLive()) return { ok: true, method: 'sessions.detachEntered (current-version adapter)' };
    } catch { /* fall through */ }
  }
  return { ok: !stillLive(), method: 'unavailable' };
}

// ---------------------------------------------------------------------------
// Filesystem cleanup
// ---------------------------------------------------------------------------

function exists(target) {
  try {
    fs.lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

function isDirectory(target) {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/** Enumerate <root>/<project>/<sessionDir> whose directory name is a spelling of this id. */
export function scanSessionDirs(root, id) {
  const found = [];
  const key = keyOf(id);
  let projects;
  try {
    projects = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const project of projects) {
    if (!project.isDirectory() || project.isSymbolicLink()) continue;
    const projectPath = path.join(root, project.name);
    let entries;
    try {
      entries = fs.readdirSync(projectPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (keyOf(entry.name) !== key) continue;
      const candidate = path.join(projectPath, entry.name);
      if (isOwnedSessionDir(candidate, key)) found.push(candidate);
    }
  }
  return found;
}

/** Final guard: the leaf directory itself must be named after the target session. */
function isOwnedSessionDir(dir, key) {
  if (typeof dir !== 'string' || dir === '') return false;
  const resolved = path.resolve(dir);
  if (resolved === path.parse(resolved).root) return false;
  if (keyOf(path.basename(resolved)) !== key) return false;
  if (!isValidSessionId(path.basename(resolved))) return false;
  return true;
}

function pruneEmptyProjectDirs(removedDirs, sessionsRoot) {
  const root = path.resolve(sessionsRoot);
  const seen = new Set();
  for (const dir of removedDirs) {
    const project = path.dirname(path.resolve(dir));
    if (seen.has(project)) continue;
    seen.add(project);
    if (path.dirname(project) !== root) continue;
    try {
      if (fs.readdirSync(project).length === 0) fs.rmdirSync(project);
    } catch { /* another writer may have arrived */ }
  }
}

/**
 * Remove the projection-cache documents for one session. The cache is a fold
 * shortcut; the backend rewrites a final row asynchronously after
 * session/disposed, so a live release is followed by bounded retries.
 */
async function removeProjectionCache(config, id, wasLive) {
  const files = new Set();
  for (const candidate of variants(id)) files.add(path.join(config.projectionRoot, candidate + '.json'));
  let everExisted = false;
  let removed = 0;
  const sweep = () => {
    for (const file of files) {
      try {
        if (!exists(file)) continue;
        everExisted = true;
        fs.rmSync(file, { force: true });
        removed += 1;
      } catch { /* reported by the leftover check */ }
    }
  };
  sweep();
  if (wasLive) {
    for (let attempt = 0; attempt < config.cacheRetries; attempt++) {
      if ([...files].every((file) => !exists(file)) && attempt > 0) break;
      await sleep(config.cacheRetryDelayMs);
      sweep();
    }
  }
  const leftover = [...files].filter(exists);
  return { state: leftover.length > 0 ? 'leftover' : everExisted ? 'removed' : 'absent', removed, leftover };
}

/**
 * Detach the session from every workspace and from the archive/pin sets
 * through the registry's public methods. The registry owns the write chain,
 * so direct edits of workspace.json are deliberately avoided.
 */
async function cleanupWorkspace(ctx, id) {
  const result = { changed: false, archive: false, pin: false, error: undefined, skipped: false };
  const registry = svc(ctx, 'workspaceRegistry');
  if (!registry) { result.skipped = true; return result; }
  try {
    if (typeof registry.list === 'function') {
      for (const workspace of registry.list() || []) {
        if (!workspace) continue;
        let ids = [];
        try { ids = Array.isArray(workspace.sessionIds) ? [...workspace.sessionIds] : []; } catch { ids = []; }
        const hit = ids.find((candidate) => typeof candidate === 'string' && sameId(candidate, id));
        if (hit === undefined) continue;
        if (typeof workspace.detachSession === 'function') {
          await workspace.detachSession(hit);
          result.changed = true;
        } else if (typeof registry.detachSession === 'function') {
          await registry.detachSession(hit);
          result.changed = true;
        } else {
          result.error = 'workspace still lists the session and exposes no detachSession()';
        }
      }
    }
    for (const archived of archivedSet(registry)) {
      if (!sameId(archived, id)) continue;
      if (typeof registry.unarchiveSession !== 'function') { result.error = 'workspace registry exposes no unarchiveSession()'; continue; }
      await registry.unarchiveSession(archived);
      result.archive = true;
    }
    let pins = [];
    try { pins = Array.isArray(registry.pinnedSessionIds) ? [...registry.pinnedSessionIds] : []; } catch { pins = []; }
    for (const pinned of pins) {
      if (!sameId(pinned, id)) continue;
      if (typeof registry.unpinSession !== 'function') { result.error = 'workspace registry exposes no unpinSession()'; continue; }
      await registry.unpinSession(pinned);
      result.pin = true;
    }
  } catch (error) {
    result.error = messageOf(error);
  }
  return result;
}

function emitRemoved(ctx, id) {
  if (!ctx || typeof ctx.emit !== 'function') return false;
  ctx.emit('api-session/removed', id);
  return true;
}

// ---------------------------------------------------------------------------
// Per-session purge
// ---------------------------------------------------------------------------

async function purgeOne(ctx, target, config, signal, preCancelled) {
  const id = target.id;
  const key = target.key;
  const incomplete = [];
  const persistence = svc(ctx, 'sessionPersistence');
  const sessions = svc(ctx, 'sessions');
  const agents = svc(ctx, 'agents');

  // Resolve artifacts before releasing anything: a live session's stat still
  // names its materialized file, and the cold log is cheapest while present.
  const dirs = new Set();
  let snapshot;
  for (const candidate of variants(id)) {
    try {
      const st = persistence && typeof persistence.stat === 'function' ? await persistence.stat(candidate, signal === undefined ? undefined : { signal }) : undefined;
      if (st && st.header) {
        if (!snapshot) snapshot = st;
        if (st.location && typeof st.location.path === 'string' && st.location.path !== '') {
          const dir = path.dirname(st.location.path);
          if (isOwnedSessionDir(dir, key)) dirs.add(dir);
        }
      }
    } catch { /* not stored under this spelling */ }
  }
  for (const dir of scanSessionDirs(config.sessionsRoot, id)) dirs.add(dir);

  let liveSession = findLiveSession(sessions, id);
  let liveAgent = findLiveAgent(agents, id);
  const wasLive = Boolean(liveSession || liveAgent);
  const kind = target.header && target.header.origin === 'subagent' ? 'subagent' : 'root';

  let stopped = false;
  if (liveAgent) {
    const wasRunning = target.wasRunning === true || liveAgent.status === 'running';
    const alreadyCancelled = preCancelled instanceof Set && preCancelled.has(key);
    try {
      if (!alreadyCancelled && typeof liveAgent.cancel === 'function') liveAgent.cancel({ kind: 'user' });
    } catch { /* already settling */ }
    if (typeof liveAgent.whenIdle === 'function') {
      const idle = await waitWithTimeout(Promise.resolve().then(() => liveAgent.whenIdle()), config.stopTimeoutMs);
      if (!idle) {
        incomplete.push({ step: 'stop-agent', detail: 'agent did not become idle within ' + config.stopTimeoutMs + 'ms; nothing was deleted for this session' });
        return {
          sessionId: id, title: target.title, kind, depth: target.depth, ok: false, wasLive, stopped: false,
          released: { agent: false, session: false },
          removed: { logDirectory: false, projectionCache: 'skipped', workspace: false },
          incomplete,
        };
      }
      stopped = wasRunning;
    }
  }

  // Re-resolve after awaiting idle: the session object may have been replaced.
  liveSession = findLiveSession(sessions, id);
  liveAgent = findLiveAgent(agents, id);

  let flushed = false;
  if (liveSession && sessions && typeof sessions.flush === 'function') {
    try { await sessions.flush(liveSession); flushed = true; } catch { /* the log is about to be deleted */ }
  }

  let agentRelease = { ok: true, method: 'absent' };
  if (liveAgent) {
    agentRelease = await releaseAgent(agents, liveAgent, id);
    if (!agentRelease.ok) incomplete.push({ step: 'release-agent', detail: 'the live agent could not be released by this DSH version' });
  }

  let sessionRelease = { ok: true, method: 'absent' };
  if (liveSession) {
    sessionRelease = await releaseSession(sessions, liveSession, id);
    if (!sessionRelease.ok) incomplete.push({ step: 'release-session', detail: 'the live session could not be released by this DSH version' });
  }

  // session/disposed listeners drain the persistence writer and write the
  // final projection-cache row asynchronously.
  if (wasLive) await sleep(config.releaseDelayMs);

  // ---- log directory ----
  let removedAnyDir = false;
  let lastRemoveError;
  if (dirs.size > 0) {
    for (let attempt = 0; attempt < config.removeRetries; attempt++) {
      for (const dir of dirs) {
        if (!exists(dir)) continue;
        try {
          fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 80 });
          removedAnyDir = true;
        } catch (error) {
          lastRemoveError = error;
        }
      }
      if ([...dirs].every((dir) => !exists(dir))) break;
      await sleep(config.removeRetryDelayMs);
    }
    const left = [...dirs].filter(exists);
    if (left.length > 0) {
      incomplete.push({ step: 'log-directory', detail: 'could not remove ' + left.join(', ') + (lastRemoveError ? ': ' + messageOf(lastRemoveError) : '') });
    } else if (removedAnyDir) {
      pruneEmptyProjectDirs([...dirs], config.sessionsRoot);
    }
  } else if (snapshot && !snapshot.location && !wasLive) {
    incomplete.push({ step: 'log-directory', detail: 'the active session persistence backend (' + backendOf(snapshot) + ') exposes no per-session artifact this plugin can delete; nothing was removed' });
    return {
      sessionId: id, title: target.title, kind, depth: target.depth, ok: false, wasLive, stopped, flushed,
      released: { agent: agentRelease.ok && agentRelease.method !== 'absent', session: sessionRelease.ok && sessionRelease.method !== 'absent', agentMethod: agentRelease.method, sessionMethod: sessionRelease.method },
      removed: { logDirectory: false, projectionCache: 'skipped', workspace: false },
      incomplete,
    };
  }

  // ---- projection cache ----
  const cache = await removeProjectionCache(config, id, wasLive);
  if (cache.leftover.length > 0) incomplete.push({ step: 'projection-cache', detail: 'cache document survived removal: ' + cache.leftover.join(', ') });

  // ---- workspace accounting ----
  const workspace = await cleanupWorkspace(ctx, id);
  if (workspace.error) incomplete.push({ step: 'workspace-accounting', detail: workspace.error });

  // ---- UI notification ----
  let announced = false;
  try { announced = emitRemoved(ctx, id); } catch (error) { incomplete.push({ step: 'notify-ui', detail: messageOf(error) }); }

  return {
    sessionId: id,
    title: target.title,
    kind,
    depth: target.depth,
    ok: incomplete.length === 0,
    wasLive,
    stopped,
    flushed,
    released: {
      agent: agentRelease.ok && agentRelease.method !== 'absent',
      session: sessionRelease.ok && sessionRelease.method !== 'absent',
      agentMethod: agentRelease.method,
      sessionMethod: sessionRelease.method,
    },
    removed: {
      logDirectory: removedAnyDir,
      projectionCache: cache.state,
      workspace: workspace.changed,
      archive: workspace.archive,
      pin: workspace.pin,
      workspaceSkipped: workspace.skipped === true,
    },
    announced,
    incomplete,
  };
}

// ---------------------------------------------------------------------------
// Public delete operation
// ---------------------------------------------------------------------------

/**
 * Permanently delete a session and, by default, every subagent session it
 * owns (deepest first). Returns a structured report; never throws for a
 * per-session failure, only for invalid arguments or an unknown target.
 */
export async function deleteSession(ctx, requested, options = {}) {
  const config = options.config || resolveOptions({}, options.env || process.env);
  const signal = options.signal;
  const raw = String(requested ?? '').trim();
  if (!isValidSessionId(raw)) throw new RemoveError('invalid session id', 'INVALID_ID', 400);

  const snapshot = await snapshotSessions(ctx, signal);
  const root = await resolveRecord(ctx, raw, snapshot);
  if (!root) throw new RemoveError('session not found: ' + raw, 'NOT_FOUND', 404);
  root.title = titleOf(ctx, root);

  const keepSubagents = options.keepSubagents === true || config.deleteSubagents === false;
  const tree = await collectTree(ctx, root, snapshot, signal);
  const targets = [];
  if (!keepSubagents) {
    for (const entry of tree.entries) targets.push({ ...entry, title: entry.title || titleOf(ctx, entry) });
  }
  targets.push({ key: root.key, id: root.id, header: root.header, title: root.title, depth: 0, parentId: root.header?.parentSession });

  // Cancel every running target first so a child cannot keep working while
  // its ancestors are being removed.
  const agents = svc(ctx, 'agents');
  const preCancelled = new Set();
  for (const target of targets) {
    const agent = findLiveAgent(agents, target.id);
    if (!agent || agent.status !== 'running' || typeof agent.cancel !== 'function') continue;
    target.wasRunning = true;
    preCancelled.add(target.key);
    try { agent.cancel({ kind: 'user' }); } catch { /* reported by the idle wait below */ }
  }

  const results = [];
  for (const target of targets) {
    if (signal && signal.aborted) {
      results.push({ sessionId: target.id, title: target.title, kind: target.header?.origin === 'subagent' ? 'subagent' : 'root', depth: target.depth, ok: false, wasLive: false, stopped: false, released: { agent: false, session: false }, removed: { logDirectory: false, projectionCache: 'skipped', workspace: false }, incomplete: [{ step: 'cancelled', detail: 'operation was cancelled before this session was processed' }] });
      continue;
    }
    try {
      const result = await purgeOne(ctx, target, config, signal, preCancelled);
      results.push(result);
    } catch (error) {
      results.push({ sessionId: target.id, title: target.title, kind: target.header?.origin === 'subagent' ? 'subagent' : 'root', depth: target.depth, ok: false, wasLive: false, stopped: false, released: { agent: false, session: false }, removed: { logDirectory: false, projectionCache: 'skipped', workspace: false }, incomplete: [{ step: 'delete', detail: messageOf(error) }] });
    }
  }

  const deleted = results.filter((item) => item.ok);
  const failed = results.filter((item) => !item.ok);
  const incomplete = [];
  for (const item of failed) {
    for (const issue of item.incomplete || []) incomplete.push({ sessionId: item.sessionId, step: issue.step, detail: issue.detail });
  }
  const notices = [...tree.notices];
  if (root.header && root.header.origin === 'subagent') {
    notices.push({ code: 'subagent-parent-catalog', detail: 'DSH builds the parent subagent list from append-only events. This child was deleted, but the parent history may still list its name until the parent session itself is deleted or DSH adds catalog removal.' });
  }
  if (tree.diagnostics.length > 0) {
    for (const diagnostic of tree.diagnostics) notices.push({ code: 'catalog-diagnostic', sessionId: diagnostic.id, detail: diagnostic.reason });
  }

  return {
    ok: failed.length === 0,
    partial: deleted.length > 0 && failed.length > 0,
    rootSessionId: root.id,
    title: root.title,
    keepSubagents,
    total: targets.length,
    deletedCount: deleted.length,
    deleted: deleted.map((item) => ({ sessionId: item.sessionId, kind: item.kind, depth: item.depth, stopped: item.stopped })),
    failed: failed.map((item) => ({ sessionId: item.sessionId, kind: item.kind, depth: item.depth, incomplete: item.incomplete })),
    results,
    incomplete,
    descendants: deleted.filter((item) => item.depth > 0).map((item) => item.sessionId),
    notices,
  };
}

/** Short human-readable summary used by the agent tool. */
export function formatReport(report) {
  const lines = [];
  if (report.ok) {
    lines.push('已永久删除 ' + report.deletedCount + ' 个会话（目标 ' + report.rootSessionId + '，其中子代理 ' + report.descendants.length + ' 个）。');
  } else if (report.partial) {
    lines.push('部分完成：已删除 ' + report.deletedCount + ' 个，失败 ' + report.failed.length + ' 个（目标 ' + report.rootSessionId + '）。');
  } else {
    lines.push('删除失败：目标 ' + report.rootSessionId + ' 没有被删除。');
  }
  for (const item of report.deleted) {
    const parts = [];
    if (item.stopped) parts.push('已停止运行中的任务');
    parts.push(item.depth > 0 ? '子代理 depth=' + item.depth : '目标会话');
    lines.push('  - ' + item.sessionId + ' (' + parts.join('，') + ')');
  }
  for (const issue of report.incomplete) {
    lines.push('  ! ' + issue.sessionId + ' [' + issue.step + '] ' + issue.detail);
  }
  for (const notice of report.notices) {
    lines.push('  提示 [' + notice.code + ']' + (notice.sessionId ? ' ' + notice.sessionId : '') + ' ' + notice.detail);
  }
  return lines.join('\n');
}
