/**
 * dsh-session-task-remover - Host entry.
 *
 * Registers two authenticated JSON routes for the Web UI. The optional
 * session_delete agent tool is registered only when config.exposeTool is
 * explicitly true, because registrations in this scope are inherited by all
 * unrestricted sessions. Manual deletion through the sidebar is the default.
 */
import {
  PACKAGE_NAME, ROUTE_PREFIX, TOOL_NAME, RemoveError,
  collectTree, deleteSession, formatReport, isValidSessionId, keyOf, listSessions,
  previewSession, resolveOptions, resolveRecord, sameId, snapshotSessions,
} from './lib/core.js';

export const name = 'session-remover';

const MAX_BODY_BYTES = 64 * 1024;

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  try {
    res.statusCode = status;
    res.setHeader('content-type', 'application/json; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.end(text);
  } catch { /* the connection may already be gone */ }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new RemoveError('request body too large', 'BODY_TOO_LARGE', 413));
        try { req.destroy(); } catch { /* ignore */ }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', (error) => reject(error));
  });
}

function service(ctx, serviceName) {
  try {
    const value = typeof ctx.get === 'function' ? ctx.get(serviceName) : undefined;
    if (value !== undefined && value !== null) return value;
  } catch { /* optional */ }
  try { return ctx[serviceName]; } catch { return undefined; }
}

/** Cross-site request guard. Same-origin browser calls pass; non-browser IPC may omit Origin. */
function originRejected(req) {
  const origin = req.headers && req.headers.origin;
  if (typeof origin !== 'string' || origin === '' || origin === 'null') return false;
  let parsed;
  try { parsed = new URL(origin); } catch { return true; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const host = req.headers && req.headers.host;
  if (typeof host !== 'string' || host === '') return true;
  return parsed.host.toLowerCase() !== host.toLowerCase();
}

/**
 * Current DSH enforces auth:'required' on the named route and passes an
 * admitted peer. If an older or newer server passes no peer, ask the
 * connection service; when that is impossible the request is refused.
 */
function authenticated(ctx, req, peer) {
  if (peer !== undefined && peer !== null) return true;
  const connection = service(ctx, 'connection');
  if (!connection) return false;
  try {
    if (typeof connection.admit === 'function') {
      const verdict = connection.admit({ headers: req.headers, method: req.method, socket: req.socket, url: req.url });
      return verdict === undefined || verdict === null || verdict.rejection === undefined;
    }
    if (typeof connection.requestRejection === 'function') {
      return connection.requestRejection({ headers: req.headers }) === undefined;
    }
  } catch { /* fail closed */ }
  return false;
}

function logger(ctx, level, text) {
  try {
    const log = ctx && ctx.logger;
    if (log && typeof log[level] === 'function') log[level]('[session-remover] ' + text);
  } catch { /* logging must never break an operation */ }
}

function route(ctx, config, action) {
  return async (req, res, peer) => {
    if (!authenticated(ctx, req, peer)) {
      sendJson(res, 401, { ok: false, error: 'authentication required' });
      return;
    }
    if (originRejected(req)) {
      sendJson(res, 403, { ok: false, error: 'cross-origin request refused' });
      return;
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method not allowed; use POST' });
      return;
    }
    let args;
    try {
      const text = await readBody(req);
      args = text ? JSON.parse(text) : {};
    } catch (error) {
      sendJson(res, error instanceof RemoveError ? error.status : 400, { ok: false, error: error instanceof RemoveError ? error.message : 'invalid JSON body' });
      return;
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      sendJson(res, 400, { ok: false, error: 'JSON object body required' });
      return;
    }
    const sessionId = typeof args.sessionId === 'string' ? args.sessionId.trim() : '';
    if (!isValidSessionId(sessionId)) {
      sendJson(res, 400, { ok: false, error: 'a valid sessionId is required' });
      return;
    }
    const options = { config: resolveOptions(config || {}, process.env) };
    try {
      if (action === 'preview') {
        const report = await previewSession(ctx, sessionId, options.config);
        sendJson(res, 200, report);
      } else {
        const report = await deleteSession(ctx, sessionId, { config: options.config, keepSubagents: args.keepSubagents === true });
        sendJson(res, 200, report);
      }
    } catch (error) {
      const status = error instanceof RemoveError ? error.status : 500;
      logger(ctx, 'warn', action + ' failed for ' + sessionId + ': ' + (error && error.message ? error.message : String(error)));
      sendJson(res, status, { ok: false, error: error && error.message ? error.message : String(error), code: error && error.code ? error.code : undefined });
    }
  };
}

function detectCaller(ctx, exec) {
  const candidates = [];
  try {
    const agents = service(ctx, 'agents');
    if (agents && typeof agents.currentInitiator === 'function') {
      const initiator = agents.currentInitiator();
      if (initiator) candidates.push(initiator.id, initiator.session && initiator.session.id);
    }
  } catch { /* outside an initiator boundary */ }
  if (exec && typeof exec === 'object') {
    candidates.push(exec.agent && exec.agent.id, exec.agentId, exec.sessionId, exec.callerSessionId);
  }
  try { candidates.push(process.env.DSH_SESSION_ID); } catch { /* env unavailable */ }
  return candidates.find((value) => typeof value === 'string' && value.trim() !== '');
}

const TOOL_DESCRIPTION = [
  'Permanently delete one DSH session (conversation/task). Running work is stopped and released first; then its log directory, projection cache and workspace accounting are removed.',
  'By default every subagent session the target owns is deleted too, deepest first, including nested subagents. Forked root sessions (isSeeded without origin=subagent) are independent and never deleted by a cascade.',
  'Use discover:true alone to list root sessions, or discoverTree with a session id to preview the owned subagent tree without deleting anything.',
  'Prefer an exact sessionId. title is only a fallback and is refused unless it uniquely identifies one session. keepSubagents:true deletes only the target and leaves owned subagent sessions on disk as orphans.',
  'The session this tool call runs in, and any ancestor of it, is refused. Deletion is irreversible.',
].join(' ');

/**
 * Opt-in model tool. Registration happens in the calling (global) scope, so
 * enabling this exposes session_delete to every session that is not filtered
 * by its preset. Keep it off unless the user explicitly asks for it.
 */
function registerTool(ctx, config) {
  const tools = service(ctx, 'tools');
  if (!tools || typeof tools.register !== 'function') return;
  tools.register({
    name: TOOL_NAME,
    description: TOOL_DESCRIPTION,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        sessionId: { type: 'string', description: 'Exact session id to delete (current format is a bare uuid or session-<uuid>; both spellings are accepted). Preferred over title.' },
        title: { type: 'string', description: 'Session title, used only when sessionId is omitted. Refused unless it matches exactly one session.' },
        discover: { type: 'boolean', description: 'List root sessions known to this profile and delete nothing. Pass alone.' },
        discoverTree: { type: 'string', description: 'Session id whose owned subagent tree should be listed without deleting anything.' },
        keepSubagents: { type: 'boolean', description: 'Delete only the target session and leave the subagent sessions it owns on disk. Defaults to false (cascade).' },
      },
    },
    output: {
      schema: { type: 'string' },
      render(_args, value) { return [{ type: 'text', text: String(value) }]; },
    },
    async execute(args, exec) {
      const a = args && typeof args === 'object' ? args : {};
      const options = { config: resolveOptions(config || {}, process.env), signal: exec && exec.signal };

      const treeRoot = typeof a.discoverTree === 'string' ? a.discoverTree.trim() : '';
      if (treeRoot !== '') {
        if (!isValidSessionId(treeRoot)) throw new TypeError('invalid arguments: discoverTree must be a session id');
        const snapshot = await snapshotSessions(ctx, options.signal);
        const record = await resolveRecord(ctx, treeRoot, snapshot);
        if (!record) throw new Error('session not found: ' + treeRoot);
        record.title = record.title || undefined;
        const tree = await collectTree(ctx, record, snapshot, options.signal);
        const lines = ['目标: ' + record.id + '  标题: ' + (tree.root.title || '(无标题)') + '  类型: ' + (record.header && record.header.origin === 'subagent' ? '子代理任务' : '根会话')];
        lines.push('拥有的子代理后代: ' + tree.entries.length + ' 个（删除时默认按由深到浅级联删除）');
        for (const entry of tree.entries) {
          lines.push('  depth ' + entry.depth + '  ' + entry.id + '  parent=' + (entry.parentId || 'unknown') + '  mode=' + (entry.mode || 'unknown') + '  running=' + (entry.running === true) + '  title=' + (entry.title || '(无标题)'));
        }
        for (const diagnostic of tree.diagnostics) lines.push('  ! catalog diagnostic ' + (diagnostic.id || '') + ': ' + diagnostic.reason);
        for (const notice of tree.notices) lines.push('  提示 [' + notice.code + '] ' + (notice.sessionId || '') + ' ' + notice.detail);
        lines.push('注意：从该会话分叉出来的独立根会话不是子代理，不会随本次删除被移除。');
        return lines.join('\n');
      }

      if (a.discover === true) {
        const listed = await listSessions(ctx, options.signal);
        const caller = detectCaller(ctx, exec);
        const lines = [];
        if (listed.listError) lines.push('读取持久化会话列表时出错: ' + listed.listError);
        lines.push('根会话 ' + listed.roots.length + ' 个；另有子代理会话 ' + listed.subagentCount + ' 个（用 discoverTree 查看某个会话的子代理树）。');
        for (const item of listed.roots) {
          const marker = caller && sameId(item.sessionId, caller) ? '  <- 当前会话' : '';
          lines.push(item.sessionId + '  running=' + item.running + '  live=' + item.live + '  ' + (item.title || '(无标题)') + marker);
        }
        return lines.join('\n');
      }

      let targetId = typeof a.sessionId === 'string' ? a.sessionId.trim() : '';
      if (targetId !== '') {
        if (!isValidSessionId(targetId)) throw new TypeError('invalid arguments: sessionId is not a valid session id');
      } else if (typeof a.title === 'string' && a.title.trim() !== '') {
        const wanted = a.title.trim().toLowerCase();
        const matches = [];
        // Titles come from the projection service; collect them for root records.
        const listed = await listSessions(ctx, options.signal);
        for (const item of listed.roots) {
          if (typeof item.title === 'string' && item.title.trim().toLowerCase() === wanted) matches.push(item);
        }
        if (matches.length === 0) throw new Error('no root session has the exact title ' + JSON.stringify(a.title.trim()) + '; pass sessionId or call discover');
        if (matches.length > 1) throw new Error('title is ambiguous (' + matches.length + ' sessions): ' + matches.map((m) => m.sessionId + ' ' + (m.title || '')).join('; ') + '; pass sessionId');
        targetId = matches[0].sessionId;
      } else {
        throw new TypeError('invalid arguments: provide sessionId, title, discover, or discoverTree');
      }

      const snapshot = await snapshotSessions(ctx, options.signal);
      const record = await resolveRecord(ctx, targetId, snapshot);
      if (!record) throw new Error('session not found: ' + targetId);
      const tree = await collectTree(ctx, record, snapshot, options.signal);
      const caller = detectCaller(ctx, exec);
      if (caller) {
        const callerKey = keyOf(caller);
        if (callerKey === record.key || tree.entries.some((entry) => entry.key === callerKey)) {
          throw new Error('refused: ' + record.id + ' is the session running this call or one of its ancestors; deleting it would erase the tool result. Delete it from its sidebar row menu instead.');
        }
      }

      const report = await deleteSession(ctx, record.id, { config: options.config, keepSubagents: a.keepSubagents === true, signal: options.signal });
      const text = formatReport(report);
      if (!report.ok && report.deletedCount === 0) throw new Error(text);
      return text;
    },
  });
}

export function apply(ctx, config = {}) {
  const settings = config && typeof config === 'object' ? config : {};
  const exposeTool = settings.exposeTool === true;
  // Routes: the web surface owns their lifetime through ctx.inject.
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (sub) => {
      const web = service(sub, 'webServer');
      if (!web || typeof web.register !== 'function') {
        logger(ctx, 'warn', 'webServer.register is unavailable; the delete dialog cannot reach the host');
        return;
      }
      const registerRoute = (path, action) => {
        const dispose = web.register({ kind: 'exact', path, auth: 'required', handler: route(ctx, settings, action) });
        if (typeof dispose === 'function' && typeof sub.effect === 'function') {
          sub.effect(() => dispose, 'session-remover: ' + action + ' route');
        }
      };
      registerRoute(ROUTE_PREFIX + '/preview', 'preview');
      registerRoute(ROUTE_PREFIX + '/delete', 'delete');
    });
    // Manual-first: the sidebar menu only calls the authenticated routes above.
    // The model tool is global when registered, so it must be opted into.
    if (exposeTool) {
      ctx.inject(['tools'], (sub) => {
        const tools = service(sub, 'tools');
        if (!tools || typeof tools.register !== 'function') return;
        registerTool(sub, settings);
      });
    }
  }
}
