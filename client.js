/**
 * dsh-session-task-remover - Web Client half.
 *
 * Registers a danger action in the shared session context menu and renders
 * its own confirmation dialog into the host's shell.overlay slot. No host
 * Client package is imported; only React from the module table is required.
 */
(function () {
  var PACKAGE = 'dsh-session-task-remover';
  // Module-level binding: Dialog is declared in this closure, while require('react')
  // only runs inside the lazy module factory below. A `var React` local to the
  // factory would leave Dialog resolving an undefined identifier at render time.
  var React = null;
  var PREVIEW = '/__dsh-session-remover/preview';
  var DELETE = '/__dsh-session-remover/delete';

  var TEXT = {
    zh: {
      menu: '删除会话',
      title: '删除会话',
      checking: '正在检查会话…',
      cancel: '取消',
      confirm: '永久删除',
      deleting: '正在删除…',
      close: '关闭',
      session: '会话',
      sessionId: '会话 ID',
      untitled: '未命名会话',
      running: '该任务正在运行：会先停止并释放它，再删除数据。',
      idle: '该任务当前未在运行。',
      subagents: '将一并永久删除 {n} 个子代理任务（最深 {d} 层）。',
      noSubagents: '该会话没有子代理任务。',
      subagentTarget: '这是一个子代理任务。删除后，父会话的历史子代理目录可能仍保留它的名字：DSH 的子代理目录只增，本插件不改写父会话日志。',
      forkSafe: '从它分叉出来的独立会话不受影响。',
      irreversible: '删除不可恢复：会话日志、投影缓存和工作区记账都会被移除。',
      previewFailed: '无法读取会话信息：{reason}',
      failed: '删除失败：{reason}',
      partial: '部分完成：已删除 {deleted} 个，失败 {failed} 个。',
      done: '已删除 {n} 个会话（含 {m} 个子代理任务）。',
      incomplete: '未完成项',
      notice: '提示',
      loadFailed: '网络或宿主不可用：{reason}'
    },
    en: {
      menu: 'Delete session',
      title: 'Delete session',
      checking: 'Inspecting the session…',
      cancel: 'Cancel',
      confirm: 'Delete permanently',
      deleting: 'Deleting…',
      close: 'Close',
      session: 'Session',
      sessionId: 'Session ID',
      untitled: 'Untitled session',
      running: 'This task is running: it is stopped and released before its data is removed.',
      idle: 'This task is not running.',
      subagents: '{n} owned subagent task(s) will also be deleted permanently (deepest level: {d}).',
      noSubagents: 'This session owns no subagent tasks.',
      subagentTarget: 'This is a subagent task. After deletion the parent history may still list its name: DSH builds that catalog from append-only events, and this plugin does not rewrite parent logs.',
      forkSafe: 'Independent sessions forked from it are not affected.',
      irreversible: 'Deletion is irreversible: the session log, projection cache and workspace accounting are removed.',
      previewFailed: 'Could not inspect the session: {reason}',
      failed: 'Delete failed: {reason}',
      partial: 'Partially completed: {deleted} deleted, {failed} failed.',
      done: 'Deleted {n} session(s), including {m} subagent task(s).',
      incomplete: 'Incomplete steps',
      notice: 'Note',
      loadFailed: 'Network or host unavailable: {reason}'
    }
  };

  var localeService = null;
  var sessionList = null;
  var uiWorkspace = null;
  var menuService = null;
  var seq = 0;
  var state = { request: null };
  var listeners = new Set();

  function getRequest() { return state.request; }
  function subscribe(listener) { listeners.add(listener); return function () { listeners.delete(listener); }; }
  function publish(next) {
    state = { request: next };
    listeners.forEach(function (listener) { try { listener(); } catch (error) { /* subscriber isolation */ } });
  }

  function language() {
    try {
      var loc = localeService;
      var snapshot = loc && loc.locale && typeof loc.locale.getSnapshot === 'function' ? loc.locale.getSnapshot() : undefined;
      var tag = (snapshot && (snapshot.current || snapshot.locale || snapshot.id)) || (loc && (loc.current || loc.locale)) || (typeof document !== 'undefined' && document.documentElement && document.documentElement.lang) || (typeof navigator !== 'undefined' && navigator.language) || 'zh';
      return String(tag || 'zh').toLowerCase();
    } catch (error) { return 'zh'; }
  }
  function isZh() { return language().indexOf('zh') >= 0; }
  function t(key, vars) {
    var dict = isZh() ? TEXT.zh : TEXT.en;
    var text = dict[key] !== undefined ? dict[key] : TEXT.en[key];
    if (text === undefined) return key;
    if (vars) {
      Object.keys(vars).forEach(function (name) { text = text.split('{' + name + '}').join(String(vars[name])); });
    }
    return text;
  }
  function errText(error) { return error && error.message ? error.message : String(error); }
  function core(value) { var text = String(value == null ? '' : value); return (text.indexOf('session-') === 0 ? text.slice(8) : text).toLowerCase(); }

  function patch(id, fields) {
    var current = state.request;
    if (!current || current.id !== id) return;
    var next = {};
    Object.keys(current).forEach(function (k) { next[k] = current[k]; });
    Object.keys(fields).forEach(function (k) { next[k] = fields[k]; });
    publish(next);
  }

  function post(path, body) {
    return fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(body)
    }).then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (payload) { return { status: response.status, ok: response.ok, body: payload || {} }; });
    });
  }

  function openRequest(sessionId, displayTitle) {
    var id = ++seq;
    publish({ id: id, sessionId: sessionId, displayTitle: displayTitle || '', loading: true, info: null, error: null, busy: false, result: null });
    post(PREVIEW, { sessionId: sessionId }).then(function (out) {
      if (!out.ok || out.body.ok !== true) throw new Error(out.body.error || ('HTTP ' + out.status));
      patch(id, { loading: false, info: out.body });
    }).catch(function (error) {
      patch(id, { loading: false, error: t('previewFailed', { reason: errText(error) }) });
    });
  }

  function closeRequest() {
    var current = state.request;
    if (current && current.busy) return;
    publish(null);
  }

  function notifySuccess(text) {
    try {
      if (menuService && typeof menuService.notify === 'function') menuService.notify(text, true);
    } catch (error) { /* feedback is optional */ }
  }

  function repairView(deletedIds, payload) {
    try {
      var deleted = {};
      deletedIds.forEach(function (id) { deleted[core(id)] = true; });
      var workspace = uiWorkspace;
      if (workspace) {
        var reference = workspace.mainReference;
        var openId = reference && reference.sessionId;
        if (typeof openId === 'string' && deleted[core(openId)] === true && typeof workspace.clearMain === 'function') workspace.clearMain();
      }
    } catch (error) { /* view repair is best effort */ }
    try {
      if (sessionList && typeof sessionList.refresh === 'function') {
        setTimeout(function () { try { Promise.resolve(sessionList.refresh()).catch(function () {}); } catch (error) { /* ignore */ } }, 30);
      }
    } catch (error) { /* refresh is best effort */ }
  }

  function confirmDelete() {
    var current = state.request;
    if (!current || current.busy) return;
    var id = current.id;
    patch(id, { busy: true, error: null });
    post(DELETE, { sessionId: current.sessionId, keepSubagents: false }).then(function (out) {
      var payload = out.body;
      if (!out.ok && !Array.isArray(payload.deleted)) throw new Error(payload.error || ('HTTP ' + out.status));
      var still = state.request;
      if (!still || still.id !== id) return;
      var deletedIds = Array.isArray(payload.deleted) ? payload.deleted.map(function (item) { return item.sessionId; }) : [];
      if (payload.ok === true) {
        publish(null);
        notifySuccess(t('done', { n: payload.deletedCount, m: Array.isArray(payload.descendants) ? payload.descendants.length : 0 }));
        repairView(deletedIds, payload);
      } else {
        patch(id, { busy: false, result: payload, error: payload.error || null });
        if (deletedIds.length > 0) repairView(deletedIds, payload);
      }
    }).catch(function (error) {
      patch(id, { busy: false, error: t('failed', { reason: errText(error) }) });
    });
  }

  var STYLE = {
    overlay: { position: 'fixed', inset: 0, zIndex: 10000, background: 'rgba(0,0,0,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16, boxSizing: 'border-box' },
    panel: { width: 'min(480px, 100%)', maxHeight: '85vh', overflow: 'auto', boxSizing: 'border-box', background: 'var(--dsw-alias-bg-primary, var(--dsw-alias-bg-base, #ffffff))', color: 'var(--dsw-alias-label-primary, #1f2328)', border: '1px solid var(--dsw-alias-border-secondary, rgba(128,128,128,0.28))', borderRadius: 14, padding: '20px 20px 16px', boxShadow: '0 16px 48px rgba(0,0,0,0.3)', fontFamily: 'inherit', fontSize: 14, lineHeight: '21px' },
    title: { margin: '0 0 12px', fontSize: 17, lineHeight: '24px', fontWeight: 600 },
    body: { fontSize: 13, lineHeight: '20px', color: 'var(--dsw-alias-label-secondary, #57606a)', overflowWrap: 'anywhere' },
    strong: { color: 'var(--dsw-alias-label-primary, #1f2328)', fontWeight: 600 },
    warning: { marginTop: 10, color: 'var(--dsw-alias-label-secondary, #57606a)', fontSize: 13, lineHeight: '20px' },
    error: { marginTop: 10, color: 'var(--dsw-alias-state-error-primary, #c0392b)', fontSize: 13, lineHeight: '20px', whiteSpace: 'pre-wrap' },
    list: { margin: '6px 0 0', paddingLeft: 18 },
    footer: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 18 },
    button: { font: 'inherit', fontSize: 13, lineHeight: '20px', padding: '7px 14px', borderRadius: 8, border: '1px solid var(--dsw-alias-border-primary, rgba(128,128,128,0.45))', background: 'transparent', color: 'var(--dsw-alias-label-primary, inherit)', cursor: 'pointer' },
    danger: { color: 'var(--dsw-alias-state-error-primary, #c0392b)' },
    disabled: { opacity: 0.55, cursor: 'default' }
  };

  function Dialog() {
    var pair = React.useState(getRequest());
    var request = pair[0];
    var setRequest = pair[1];
    React.useEffect(function () {
      setRequest(getRequest());
      return subscribe(function () { setRequest(getRequest()); });
    }, []);
    var busy = Boolean(request && request.busy);
    var requestId = request ? request.id : null;
    React.useEffect(function () {
      if (requestId === null) return undefined;
      function onKey(event) { if (event.key === 'Escape') { event.stopPropagation(); closeRequest(); } }
      window.addEventListener('keydown', onKey, true);
      return function () { window.removeEventListener('keydown', onKey, true); };
    }, [requestId, busy]);
    if (!request) return null;

    var info = request.info;
    var target = info && info.target ? info.target : null;
    var displayTitle = request.displayTitle || (target && target.title) || t('untitled');
    var children = [];

    children.push(React.createElement('h2', { key: 'title', id: 'dsr-dialog-title', style: STYLE.title }, t('title')));
    if (request.loading) {
      children.push(React.createElement('div', { key: 'loading', style: STYLE.body, role: 'status' }, t('checking')));
    } else if (info && target) {
      children.push(React.createElement('div', { key: 'meta', style: STYLE.body },
        React.createElement('div', null, t('session') + '：', React.createElement('span', { style: STYLE.strong }, displayTitle)),
        React.createElement('div', { style: { marginTop: 2 } }, t('sessionId') + '：' + target.sessionId),
        React.createElement('div', { style: { marginTop: 6 } }, target.running ? t('running') : t('idle'))));
      if (target.kind === 'subagent') {
        children.push(React.createElement('div', { key: 'subtarget', style: STYLE.warning }, t('subagentTarget')));
      }
      var count = info.descendants ? info.descendants.length : 0;
      if (count > 0) {
        children.push(React.createElement('div', { key: 'subs', style: STYLE.warning }, t('subagents', { n: count, d: info.maxDepth || 1 })));
      } else if (target.kind !== 'subagent') {
        children.push(React.createElement('div', { key: 'nosubs', style: STYLE.warning }, t('noSubagents')));
      }
      children.push(React.createElement('div', { key: 'fork', style: STYLE.warning }, t('forkSafe')));
      children.push(React.createElement('div', { key: 'irreversible', style: STYLE.warning }, t('irreversible')));
      if (info.notices && info.notices.length > 0) {
        var notes = info.notices.filter(function (n) { return n && n.code !== 'subagent-parent-catalog'; });
        if (notes.length > 0) {
          children.push(React.createElement('ul', { key: 'notes', style: STYLE.list }, notes.map(function (n, i) { return React.createElement('li', { key: i }, n.detail || String(n.code)); })));
        }
      }
    }
    if (request.result && request.result.ok !== true) {
      var result = request.result;
      var summary = result.deletedCount > 0 ? t('partial', { deleted: result.deletedCount, failed: result.failed ? result.failed.length : 0 }) : t('failed', { reason: '' });
      var rows = (result.incomplete || []).map(function (issue, i) {
        return React.createElement('li', { key: i }, issue.sessionId + ' [' + issue.step + '] ' + issue.detail);
      });
      children.push(React.createElement('div', { key: 'result', style: STYLE.error, role: 'alert' }, summary,
        rows.length > 0 ? React.createElement('ul', { style: STYLE.list }, rows) : null));
    }
    if (request.error) {
      children.push(React.createElement('div', { key: 'error', style: STYLE.error, role: 'alert' }, request.error));
    }
    var canConfirm = Boolean(info && target && !busy);
    var footer = React.createElement('div', { key: 'footer', style: STYLE.footer },
      React.createElement('button', { type: 'button', style: Object.assign({}, STYLE.button, busy ? STYLE.disabled : {}), onClick: closeRequest, disabled: busy }, request.result && request.result.ok !== true && !busy ? t('close') : t('cancel')),
      info && target ? React.createElement('button', { type: 'button', style: Object.assign({}, STYLE.button, STYLE.danger, !canConfirm ? STYLE.disabled : {}), onClick: confirmDelete, disabled: !canConfirm }, busy ? t('deleting') : t('confirm')) : null);
    children.push(footer);

    return React.createElement('div', {
      style: STYLE.overlay,
      onMouseDown: function (event) { if (event.target === event.currentTarget && !busy) closeRequest(); }
    }, React.createElement('div', {
      role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'dsr-dialog-title', style: STYLE.panel,
      onMouseDown: function (event) { event.stopPropagation(); }
    }, children));
  }

  function apply(ctx) {
    function optionalService(serviceName, assign) {
      try {
        var direct = typeof ctx.get === 'function' ? ctx.get(serviceName) : undefined;
        if (direct !== undefined && direct !== null) { assign(direct); return; }
      } catch (error) { /* service not ready yet */ }
      try {
        if (typeof ctx.inject === 'function') ctx.inject([serviceName], function (sub) { assign(sub[serviceName]); });
      } catch (error) { /* optional service unavailable */ }
    }
    optionalService('locale', function (value) { localeService = value; });
    optionalService('sessions', function (value) { sessionList = value; });
    optionalService('uiWorkspace', function (value) { uiWorkspace = value; });

    ctx.slots.inject('shell.overlay', function () {
      return ctx.slots.register({ name: 'shell.overlay', id: 'session-remover-dialog', order: 100 }, Dialog);
    });

    function registerMenu(menus) {
      menuService = menus;
      var dispose = menus.register({
        id: 'session.delete',
        target: 'session',
        order: 700,
        resolve: function (target) {
          if (!target || typeof target.sessionId !== 'string') return [];
          return [{
            id: 'delete',
            label: t('menu'),
            danger: true,
            separatorBefore: true,
            afterContent: true,
            run: function () { openRequest(target.sessionId, target.displayTitle); }
          }];
        }
      });
      return dispose;
    }

    if (typeof ctx.inject === 'function') {
      ctx.inject(['contextMenus'], function (sub) {
        var menus = sub.contextMenus || (typeof sub.get === 'function' ? sub.get('contextMenus') : undefined);
        if (!menus || typeof menus.register !== 'function') return;
        if (typeof sub.effect === 'function') sub.effect(function () { return registerMenu(menus); }, 'session-remover: session menu');
        else registerMenu(menus);
      });
    }
  }

  window.__ModuleLoader__.load({
    id: PACKAGE,
    factory: function (require) {
      var reactModule = require('react');
      React = reactModule && typeof reactModule.useState === 'function'
        ? reactModule
        : (reactModule && reactModule.default ? reactModule.default : reactModule);
      if (!React || typeof React.createElement !== 'function') throw new Error(PACKAGE + ': React is unavailable');
      return { apply: apply, inject: ['slots'] };
    }
  });
})();
