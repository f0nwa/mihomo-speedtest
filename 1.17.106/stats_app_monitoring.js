// Раздел «Мониторинг» (/monitoring): пассивный сбор, обзор A, ноды с
// графиками истории, пауза/запуск/остановка и журнал воркера.
// Ручная диагностика доступна в соседней подвкладке «Диагностика» (/monitoring/diag).

import { app, card, clearApp, el, fetchJson, fetchReading, readings, showRefresh, warnRefresh, viewGuard } from './app-core.js';

var POLL_MS = 15000;
var pollTimer = null;
var hcPollTimer = null;
var visibilityListener = null;
var activeMonitoringSwitch = null;

export var MONITORING_TAB_PATHS = {
  overview: '/monitoring',
  services: '/monitoring/services',
  nodes: '/monitoring/nodes',
  radar: '/monitoring/radar',
  incidents: '/monitoring/incidents',
  tools: '/monitoring/tools'
};

export function monitoringTabFromPath(path) {
  var p = String(path || '');
  if (p.length > 1 && p.charAt(p.length - 1) === '/') { p = p.slice(0, -1); }
  if (p === '/monitoring') { return 'overview'; }
  if (p === '/monitoring/services') { return 'services'; }
  if (p === '/monitoring/nodes' || p === '/monitoring/subscriptions') { return 'nodes'; }
  if (p === '/monitoring/radar') { return 'radar'; }
  if (p === '/monitoring/incidents') { return 'incidents'; }
  if (p === '/monitoring/tools') { return 'tools'; }
  return null;
}

export function switchMonitoringView(path) {
  var tab = monitoringTabFromPath(path);
  if (!tab || !activeMonitoringSwitch) { return false; }
  activeMonitoringSwitch(tab);
  return true;
}

var initialState = {
  tab: 'overview',
  query: '',
  urlDrivenQuery: false,
  status: 'all',
  provider: '',
  sortKey: 'status',
  sortDir: 'asc',
  selectedNodeId: null,
  selectedPeriod: '24h',
  svcQuery: '',
  svcFilter: 'all',
  svcAddOpen: false,
  toolTab: 'host',
  pendingHostCheck: '',
  incStatus: 'all',
  incSeverity: 'all',
  incQuery: ''
};

var viewState = Object.assign({}, initialState);
export function resetMonitoringFilters() {
  viewState = Object.assign({}, initialState);
}

export function stopMonitoringPolling() {
  activeMonitoringSwitch = null;
  if (visibilityListener) {
    document.removeEventListener('visibilitychange', visibilityListener);
    visibilityListener = null;
  }
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  if (hcPollTimer) {
    clearTimeout(hcPollTimer);
    hcPollTimer = null;
  }
}

export function subscriptionStatus(sub) {
  var total = sub.active_count;
  var alive = sub.alive_count;
  var unknown = (sub.nodes || []).filter(function (node) {
    return node.lifecycle !== 'archived' && typeof node.last_ok !== 'boolean';
  }).length;
  if (!total) return { label: '0 нод', cls: 'mon-pill-muted' };
  if (unknown === total) return { label: 'Нет данных о доступности · всего ' + total, cls: 'mon-pill-muted' };
  return {
    label: alive + ' / ' + total + ' живых' + (unknown ? ' · без данных ' + unknown : ''),
    cls: alive === total ? 'mon-pill-ok' : (alive || unknown ? 'mon-pill-warn' : 'mon-pill-err')
  };
}

export function resolveServiceGroupStatus(liveGroup, targetCfg) {
  if (liveGroup && liveGroup.status) return liveGroup.status;
  var kind = targetCfg && targetCfg.route_kind;
  if (kind === 'direct') return 'direct';
  if (kind === 'reject') return 'reject';
  return 'unknown';
}

export function describeState(st) {
  if (!st || !st.running) {
    return {
      code: 'stopped',
      label: 'Выключен',
      cls: 'mon-pill-muted',
      detail: 'Фоновый сбор остановлен. Сохранённая история и ручная диагностика доступны.'
    };
  }
  if (st.state === 'paused' || st.paused) {
    return {
      code: 'paused',
      label: 'На паузе',
      cls: 'mon-pill-warn',
      detail: 'Сбор приостановлен пользователем' + (st.pause_reason ? ' (' + st.pause_reason + ')' : '') + '.'
    };
  }
  if (st.memory_guard_active) {
    return {
      code: 'memory',
      label: 'Лимит памяти',
      cls: 'mon-pill-warn',
      detail: 'Опрос пропущен из-за нехватки памяти. Восстановление автоматическое.'
    };
  }
  if (st.state === 'error' || st.api_available === false) {
    return {
      code: 'error',
      label: 'Ошибка API',
      cls: 'mon-pill-err',
      detail: st.last_error || 'Контроллер Mihomo недоступен.'
    };
  }
  if (st.state === 'waiting_first_snapshot' || st.last_success_ts === null || st.last_success_ts === undefined) {
    return {
      code: 'waiting',
      label: 'Ожидание первого снимка',
      cls: 'mon-pill-info',
      detail: 'Служба запущена, ожидаем первый ответ от контроллера Mihomo.'
    };
  }
  if (st.state === 'stale' || st.stale) {
    return {
      code: 'stale',
      label: 'Данные устарели',
      cls: 'mon-pill-warn',
      detail: 'Давно нет успешного снимка. Проверьте журнал мониторинга.'
    };
  }
  return {
    code: 'ok',
    label: 'Работает',
    cls: 'mon-pill-ok',
    detail: 'Пассивный сбор штатных проверок Mihomo активен.'
  };
}

export function nodeStatusGroup(node) {
  if (!node || node.last_ok === null || node.last_ok === undefined) { return 'unknown'; }
  if (node.quality === 'unknown') { return 'unknown'; }
  return node.last_ok ? 'ok' : 'fail';
}

export function filterMonitoringNodes(nodes, opts) {
  var q = String((opts && opts.query) || '').trim().toLowerCase();
  var st = (opts && opts.status) || 'all';
  var prov = (opts && opts.provider) || '';
  return (nodes || []).filter(function (n) {
    if (prov && n.provider_name !== prov) { return false; }
    if (st === 'fav') {
      if (!n.favorite) { return false; }
    } else if (st === 'excluded') {
      if (!n.excluded) { return false; }
    } else if (st !== 'all') {
      var grp = nodeStatusGroup(n);
      if (grp !== st) { return false; }
    }
    if (q) {
      var hay = (String(n.node_name || '') + ' ' + String(n.provider_name || '') + ' ' + String(n.node_type || '') + ' ' + String((n.tags || []).join(' '))).toLowerCase();
      if (hay.indexOf(q) < 0) { return false; }
    }
    return true;
  });
}

export function sortMonitoringNodes(nodes, sortKey, sortDir) {
  var dir = sortDir === 'desc' ? -1 : 1;
  var rank = { fail: 0, unknown: 1, ok: 2 };
  return (nodes || []).slice().sort(function (a, b) {
    var cmp = 0;
    if (sortKey === 'name') {
      cmp = String(a.node_name || '').localeCompare(String(b.node_name || ''));
    } else if (sortKey === 'provider') {
      cmp = String(a.provider_name || '').localeCompare(String(b.provider_name || ''));
    } else if (sortKey === 'rating') {
      var ra = (typeof a.rating_score === 'number') ? a.rating_score : -1;
      var rb = (typeof b.rating_score === 'number') ? b.rating_score : -1;
      cmp = rb - ra;
    } else if (sortKey === 'delay') {
      var da = (typeof a.last_delay_ms === 'number' && a.last_delay_ms > 0) ? a.last_delay_ms : 999999;
      var db = (typeof b.last_delay_ms === 'number' && b.last_delay_ms > 0) ? b.last_delay_ms : 999999;
      cmp = da - db;
    } else {
      cmp = (rank[nodeStatusGroup(a)] - rank[nodeStatusGroup(b)]);
      if (cmp === 0) {
        cmp = String(a.node_name || '').localeCompare(String(b.node_name || ''));
      }
    }
    return cmp * dir;
  });
}

export function renderSparklineSvg(points, isAgg) {
  var vals = [];
  (points || []).forEach(function (p) {
    var v = isAgg ? (p.p95_ms !== null && p.p95_ms !== undefined ? p.p95_ms : p.mean_ms) : (p.ok ? p.delay_ms : null);
    if (typeof v === 'number' && isFinite(v) && v > 0) {
      vals.push({ ts: p.ts, val: v, ok: true });
    } else {
      vals.push({ ts: p.ts, val: null, ok: false });
    }
  });
  var okVals = vals.filter(function (x) { return x.ok; }).map(function (x) { return x.val; });
  if (!okVals.length) {
    return '<div class="hint">Нет успешных замеров за выбранный период.</div>';
  }
  var minV = Math.min.apply(null, okVals);
  var maxV = Math.max.apply(null, okVals);
  if (maxV === minV) { maxV = minV + 10; }
  var W = 560, H = 130, padX = 12, padY = 14;
  var innerW = W - padX * 2, innerH = H - padY * 2;
  var n = vals.length;
  var segments = [];
  var cur = [];
  var failMarks = [];
  for (var i = 0; i < n; i++) {
    var x = n === 1 ? (padX + innerW / 2) : (padX + (i / (n - 1)) * innerW);
    if (vals[i].ok) {
      var y = padY + innerH - ((vals[i].val - minV) / (maxV - minV)) * innerH;
      cur.push(x.toFixed(1) + ',' + y.toFixed(1));
    } else {
      if (cur.length) { segments.push(cur); cur = []; }
      failMarks.push('<line x1="' + x.toFixed(1) + '" y1="' + padY + '" x2="' + x.toFixed(1) + '" y2="' + (H - padY) + '" stroke="var(--err,#f87171)" stroke-opacity="0.45" stroke-width="2"/>');
    }
  }
  if (cur.length) { segments.push(cur); }
  var paths = segments.map(function (seg) {
    if (seg.length === 1) {
      var xy = seg[0].split(',');
      return '<circle cx="' + xy[0] + '" cy="' + xy[1] + '" r="3" fill="var(--accent,#2dd4bf)"/>';
    }
    return '<polyline fill="none" stroke="var(--accent,#2dd4bf)" stroke-width="2" points="' + seg.join(' ') + '"/>';
  }).join('');
  return '<svg class="mon-chart-svg" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="График задержки">' +
    '<line x1="' + padX + '" y1="' + (H - padY) + '" x2="' + (W - padX) + '" y2="' + (H - padY) + '" stroke="var(--line,#26323c)" stroke-width="1"/>' +
    failMarks.join('') + paths +
    '<text x="' + padX + '" y="11" fill="var(--muted,#8e969e)" font-size="10">max ' + Math.round(maxV) + ' мс</text>' +
    '<text x="' + (W - padX) + '" y="11" text-anchor="end" fill="var(--muted,#8e969e)" font-size="10">min ' + Math.round(minV) + ' мс</text>' +
    '</svg>';
}

function fmtTs(ts) {
  if (!ts) { return '-'; }
  var d = new Date(ts * 1000);
  function p(n) { return (n < 10 ? '0' : '') + n; }
  return p(d.getDate()) + '.' + p(d.getMonth() + 1) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

function fmtAge(sec) {
  if (sec === null || sec === undefined) { return '-'; }
  sec = Math.max(0, Math.round(sec));
  if (sec < 60) { return sec + ' с назад'; }
  var m = Math.floor(sec / 60);
  if (m < 60) { return m + ' мин назад'; }
  return Math.floor(m / 60) + ' ч ' + (m % 60) + ' мин назад';
}

export function snapshotAge(st, cachedMs) {
  if (st.last_success_ts == null) { return '-'; }
  var age = typeof st.data_age_s === 'number'
    ? st.data_age_s + Math.max(0, cachedMs || 0) / 1000
    : Date.now() / 1000 - st.last_success_ts;
  return fmtAge(age);
}

export function memoryCard(st) {
  var used = st.rss_kib == null ? '-' : Math.round(st.rss_kib / 1024);
  var limit = st.max_rss_kib ? Math.round(st.max_rss_kib / 1024) : '-';
  var warning = st.running && !st.paused && st.memory_guard_active;
  var value = st.rss_kib == null ? '-' : used + ' / ' + limit + ' МиБ';
  var detail = warning && st.memory_consecutive_skips
    ? 'Пропущено опросов подряд: ' + st.memory_consecutive_skips : 'занято / лимит';
  return ['Память воркера', value, detail, warning ? 'kpi-warn' : ''];
}

export function filterIncidents(items, opts) {
  var st = (opts && opts.incStatus) || 'all';
  var sev = (opts && opts.incSeverity) || 'all';
  var q = String((opts && opts.incQuery) || '').trim().toLowerCase();
  return (items || []).filter(function (it) {
    var isActive = it.resolved_at_s === null || it.resolved_at_s === undefined;
    if (st === 'active' && !isActive) { return false; }
    if (st === 'resolved' && isActive) { return false; }
    if (sev !== 'all' && it.severity !== sev) { return false; }
    if (q) {
      var hay = (String(it.summary || '') + ' ' + String(it.object_id || '') + ' ' + String(it.root_cause || '') + ' ' + String(it.scope || '')).toLowerCase();
      if (hay.indexOf(q) < 0) { return false; }
    }
    return true;
  });
}

function parseUrlIntent() {
  try {
    var pathTab = typeof location !== 'undefined' ? monitoringTabFromPath(location.pathname) : null;
    viewState.tab = pathTab || 'overview';
    var params = new URLSearchParams((typeof location !== 'undefined' && location.search) || '');
    var tab = params.get('tab');
    var node = params.get('node');
    var normalized = null;
    if (tab === 'subscriptions') {
      tab = 'nodes';
    }
    if (tab && Object.prototype.hasOwnProperty.call(MONITORING_TAB_PATHS, tab)) {
      viewState.tab = tab;
      params.delete('tab');
      normalized = MONITORING_TAB_PATHS[tab];
    }
    if (node) {
      viewState.tab = 'nodes';
      viewState.query = node;
      viewState.urlDrivenQuery = true;
      if (typeof location !== 'undefined' && location.pathname !== '/monitoring/nodes') {
        normalized = '/monitoring/nodes';
      }
    } else if (viewState.urlDrivenQuery) {
      viewState.query = '';
      viewState.urlDrivenQuery = false;
    }
    if (normalized && typeof history !== 'undefined' && typeof location !== 'undefined') {
      var qs = params.toString();
      var nextUrl = normalized + (qs ? ('?' + qs) : '');
      if (location.pathname + location.search !== nextUrl) {
        history.replaceState(null, '', nextUrl);
        if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
          window.dispatchEvent(new CustomEvent('mst:nav-sync', { detail: normalized }));
        }
      }
    }
  } catch (e) { /* ignore */ }
}

function replaceChildren(node, child) {
  while (node.firstChild) { node.removeChild(node.firstChild); }
  if (child) { node.appendChild(child); }
}

export function renderMonitoring() {
  stopMonitoringPolling();
  parseUrlIntent();
  var alive = viewGuard();
  clearApp();

  var loaded = false;
  var loadingNow = false;
  var lastRead = 0;
  var overviewOnly = false;
  var cachedCounts = null;
  var statusData = null;
  var nodesData = [];
  var servicesData = [];
  var serviceTargetsData = {};
  var settingsData = null;
  var subscriptionsData = [];
  var switchesData = [];
  var incidentsData = [];
  var radarEnabled = false;
  var radarNewCount = 0;
  var radarNewDomains = [];
  var notifSummaryText = readings.notifLabel || null;
  var notifFetched = !!notifSummaryText;
  var busyAction = false;
  var busyServiceEdit = false;
  var suggestionsOpen = false;
  var suggestionsLoading = false;
  var suggestionsData = null;
  var suggestionsCount = 0;
  var altLoadingByGroup = Object.create(null);
  var altMatrixByGroup = Object.create(null);
  var mountedTab = null;

  // Ссылки на живые узлы текущей вкладки для точечного обновления без сброса DOM
  var nodesView = null;
  var radarView = null;
  var incidentsView = null;
  var toolsView = null;
  var svcOpenState = Object.create(null);

  function syncRadarNavBadge() {
    if (typeof document === 'undefined') { return; }
    var link = document.querySelector('#subNav a[href="/monitoring/radar"]');
    if (!link) { return; }
    var badge = link.querySelector('.subnav-badge');
    if (radarNewCount > 0) {
      if (!badge) {
        badge = el('span', 'subnav-badge', '');
        link.appendChild(badge);
      }
      badge.textContent = String(radarNewCount);
      badge.hidden = false;
    } else if (badge) {
      badge.remove();
    }
  }

  var root = el('div', 'mon-root');
  var headSlot = el('div', 'mon-head-slot');
  var noticeSlot = el('div', 'mon-notice-slot');
  var bodySlot = el('div', 'mon-body-slot');
  root.appendChild(headSlot);
  root.appendChild(noticeSlot);
  root.appendChild(bodySlot);
  app.appendChild(root);

  function clearNotice() {
    replaceChildren(noticeSlot, null);
  }

  function showNotice(text) {
    var box = el('div', 'msg-err mon-notice');
    box.setAttribute('role', 'alert');
    box.appendChild(el('span', 'mon-notice-text', text));
    var closeBtn = el('button', 'xk-x', '✕');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', 'Скрыть сообщение');
    closeBtn.addEventListener('click', clearNotice);
    box.appendChild(closeBtn);
    replaceChildren(noticeSlot, box);
  }

  function postControl(action) {
    if (busyAction) { return; }
    if (Date.now() - lastRead >= POLL_MS) { loadAll(); return; }
    busyAction = true;
    updateHeader();
    fetchJson('/api/v1/monitoring/control', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: action })
    }).then(function () {
      busyAction = false;
      if (alive()) { loadAll(); }
    })['catch'](function (err) {
      busyAction = false;
      if (alive()) {
        showNotice('Не удалось выполнить действие мониторинга: ' + (err && err.message ? err.message : err));
        updateHeader();
      }
    });
  }

  function goToTab(tab) {
    var target = MONITORING_TAB_PATHS[tab] || '/monitoring';
    viewState.tab = tab;
    if (typeof location !== 'undefined' && typeof history !== 'undefined' && location.pathname !== target) {
      history.pushState(null, '', target);
      if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
        window.dispatchEvent(new CustomEvent('mst:nav-sync', { detail: target }));
      }
    }
    syncView(true);
  }

  function renderHeader(st) {
    var info = describeState(st);
    if (viewState.tab !== 'overview') {
      if (info.code === 'ok') { return null; }
      var alertCls = 'mon-quiet-alert';
      if (info.code === 'stopped') { alertCls += ' is-muted'; }
      else if (info.code === 'error') { alertCls += ' is-err'; }
      var bar = el('div', alertCls);
      var qLeft = el('div', 'mon-quiet-left');
      qLeft.appendChild(el('span', 'mon-pill ' + info.cls, info.label));
      qLeft.appendChild(el('span', null, info.detail));
      bar.appendChild(qLeft);
      var ovLink = el('a', null, 'Управление в Обзоре →');
      ovLink.href = '/monitoring';
      ovLink.setAttribute('data-link', '');
      bar.appendChild(ovLink);
      return bar;
    }

    if (!st || (!st.running && !nodesData.length)) {
      return null;
    }

    var bar = el('div', 'mon-status-bar');
    var left = el('div', 'mon-status-bar-left');
    left.appendChild(el('span', 'mon-pill ' + info.cls, info.label));

    var pollSec = (st && st.poll_interval_s) ? Math.round(st.poll_interval_s) : 60;
    var profNames = { eco: 'Эко', balanced: 'Сбалансированный', intensive: 'Интенсивный' };
    var profLabel = profNames[(settingsData && settingsData.profile) || 'balanced'] || 'Сбалансированный';
    var ageText = st.last_success_ts == null ? 'нет снимка' : ('снимок ' + snapshotAge(st, Date.now() - lastRead));

    var meta = el('span', 'mon-status-meta mon-settings-strip');
    meta.appendChild(document.createTextNode(
      ageText + ' · опрос раз в ' + pollSec + ' с · профиль «' + profLabel + '» · '
    ));
    var profLink = el('a', null, 'Настройки');
    profLink.href = '/settings/monitoring';
    profLink.setAttribute('data-link', '');
    meta.appendChild(profLink);
    meta.appendChild(document.createTextNode(' · '));
    var notifLink = el('a', null, 'Уведомления' + (notifSummaryText && notifSummaryText !== 'выключены' ? (' (' + notifSummaryText + ')') : ''));
    notifLink.href = '/settings/notifications';
    notifLink.setAttribute('data-link', '');
    meta.appendChild(notifLink);
    left.appendChild(meta);
    bar.appendChild(left);

    var actions = el('div', 'mon-actions');
    var unavailable = busyAction || Date.now() - lastRead >= POLL_MS;
    if (!st || !st.running) {
      var startBtn = el('button', 'submit', busyAction ? 'Запускаю…' : 'Включить мониторинг');
      startBtn.type = 'button';
      startBtn.disabled = unavailable;
      startBtn.addEventListener('click', function () { postControl('start'); });
      actions.appendChild(startBtn);
    } else {
      var pauseBtn = el('button', st.paused ? 'submit' : 'small', st.paused ? 'Продолжить' : 'Пауза');
      pauseBtn.type = 'button';
      pauseBtn.disabled = unavailable;
      pauseBtn.addEventListener('click', function () { postControl(st.paused ? 'resume' : 'pause'); });
      actions.appendChild(pauseBtn);

      var restartBtn = el('button', 'small', 'Перезапустить');
      restartBtn.type = 'button';
      restartBtn.disabled = unavailable;
      restartBtn.addEventListener('click', function () { postControl('restart'); });
      actions.appendChild(restartBtn);

      var stopBtn = el('button', 'small theme-btn danger', 'Остановить');
      stopBtn.type = 'button';
      stopBtn.disabled = unavailable;
      stopBtn.addEventListener('click', function () { postControl('stop'); });
      actions.appendChild(stopBtn);
    }

    bar.appendChild(actions);
    return bar;
  }

  function updateHeader() {
    if (!loaded) { return; }
    replaceChildren(headSlot, renderHeader(statusData));
  }

  function runFindAlternatives(groupName) {
    if (altLoadingByGroup[groupName]) { return; }
    altLoadingByGroup[groupName] = true;
    svcOpenState[groupName] = true;
    syncView(false);
    fetchJson('/api/v1/monitoring/find-alternatives', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ group: groupName })
    }).then(function (resp) {
      altLoadingByGroup[groupName] = false;
      if (!alive()) { return; }
      altMatrixByGroup[groupName] = resp;
      syncView(false);
    })['catch'](function (err) {
      altLoadingByGroup[groupName] = false;
      if (alive()) {
        showNotice('Подбор замены для «' + groupName + '»: ' + (err && err.message ? err.message : err));
        syncView(false);
      }
    });
  }

  function renderOverview(st) {
    var box = el('div', 'mon-overview');

    if (!st || (!st.running && !nodesData.length)) {
      var welcome = card();
      var wHead = el('div', 'mon-page-head');
      var wTitle = el('div', 'mon-page-title');
      wTitle.appendChild(el('h2', null, 'Мониторинг'));
      wTitle.appendChild(el('span', 'mon-pill mon-pill-muted', 'Выключен'));
      wHead.appendChild(wTitle);
      var wStart = el('button', 'submit', busyAction ? 'Запускаю…' : 'Включить мониторинг');
      wStart.type = 'button';
      wStart.disabled = busyAction;
      wStart.addEventListener('click', function () { postControl('start'); });
      wHead.appendChild(wStart);
      welcome.appendChild(wHead);
      welcome.appendChild(el('p', 'hint', 'Служба выключена по умолчанию и не нагружает роутер. После включения она начнёт:'));
      var wList = el('div', 'mon-att-list');
      [
        ['Следить за нодами и подписками', 'Читает готовые проверки Mihomo раз в минуту, без лишнего трафика.'],
        ['Проверять нужные сервисы', 'Показывает, какие сайты открываются и через какую ноду идут.'],
        ['Искать новые заблокированные адреса (Радар)', 'Помогает быстро добавить их в обход без ручного поиска доменов.']
      ].forEach(function (it) {
        var r = el('div', 'mon-att-row');
        var m = el('div', 'mon-att-main');
        m.appendChild(el('span', 'mon-dot mon-dot-ok'));
        var txt = el('div');
        txt.appendChild(el('div', 'mon-att-title', it[0]));
        txt.appendChild(el('div', 'mon-att-sub', it[1]));
        m.appendChild(txt);
        r.appendChild(m);
        wList.appendChild(r);
      });
      welcome.appendChild(wList);
      var toolsHint = el('p', 'hint');
      toolsHint.appendChild(document.createTextNode('Разовые проверки хоста и сетевые утилиты работают в разделе '));
      var toolsLink = el('a', null, 'Инструменты');
      toolsLink.href = '/monitoring/tools';
      toolsLink.setAttribute('data-link', '');
      toolsHint.appendChild(toolsLink);
      toolsHint.appendChild(document.createTextNode(' даже без включения службы.'));
      welcome.appendChild(toolsHint);
      box.appendChild(welcome);
      return box;
    }

    var okCnt = 0, failCnt = 0, unkCnt = 0;
    nodesData.forEach(function (n) {
      var g = nodeStatusGroup(n);
      if (g === 'ok') { okCnt++; }
      else if (g === 'fail') { failCnt++; }
      else { unkCnt++; }
    });

    var checkedSvcs = (servicesData || []).filter(function (g) {
      return g.status !== 'direct' && g.status !== 'reject';
    });
    var okSvcs = checkedSvcs.filter(function (g) { return g.status === 'ok'; }).length;
    var failSvcs = checkedSvcs.filter(function (g) { return g.status === 'fail' || g.status === 'partial'; });
    var activeInc = (incidentsData || []).filter(function (it) {
      return it.resolved_at_s === null || it.resolved_at_s === undefined;
    });

    var mem = memoryCard(st);
    var subCount = subscriptionsData.length || (cachedCounts && cachedCounts.subscriptions) || 0;
    var nodesSubParts = [];
    if (subCount) { nodesSubParts.push(subCount + ' подписок'); }
    if (failCnt) { nodesSubParts.push(failCnt + ' со сбоем'); }
    else if (unkCnt) { nodesSubParts.push(unkCnt + ' без данных'); }
    else { nodesSubParts.push('все отвечают'); }

    var svcVal = checkedSvcs.length ? (okSvcs + ' / ' + checkedSvcs.length) : (servicesData.length ? String(servicesData.length) : '-');
    var svcSub = failSvcs.length
      ? (failSvcs.length + ' требуют внимания (' + failSvcs[0].group + ')')
      : (checkedSvcs.length ? 'все доступны' : 'нет активных проверок');

    var radarVal = radarNewCount > 0 ? (radarNewCount + ' адр.') : (radarEnabled ? '0' : 'Выкл');
    var radarSub = radarNewCount > 0
      ? 'маршрут уже подобран'
      : (radarEnabled ? 'новых сбоев нет' : 'включите на странице Радара');

    var memSub = mem[3] ? mem[2] : (activeInc.length ? (activeInc.length + ' активных инцидентов') : mem[2]);

    var kpis = el('div', 'kpi-row mon-kpi-grid');
    [
      { label: 'Доступно нод', val: okCnt + ' / ' + nodesData.length, sub: nodesSubParts.join(' · '), cls: okCnt > 0 ? 'kpi-ok' : '', tab: 'nodes' },
      { label: 'Сервисы', val: svcVal, sub: svcSub, cls: failSvcs.length ? 'kpi-warn' : '', tab: 'services' },
      { label: 'Новых в радаре', val: radarVal, sub: radarSub, cls: radarNewCount > 0 ? 'kpi-accent' : '', tab: 'radar' },
      { label: mem[0], val: mem[1], sub: memSub, cls: mem[3] || (activeInc.length ? 'kpi-warn' : ''), tab: 'incidents' }
    ].forEach(function (item) {
      var k = el('button', 'kpi mon-kpi-btn' + (item.cls ? ' ' + item.cls : ''));
      k.type = 'button';
      k.appendChild(el('div', 'kpi-label', item.label));
      k.appendChild(el('div', 'kpi-value', item.val));
      if (item.sub) { k.appendChild(el('div', 'kpi-sub', item.sub)); }
      k.addEventListener('click', function () { goToTab(item.tab); });
      kpis.appendChild(k);
    });
    box.appendChild(kpis);

    var probs = nodesData.filter(function (n) { return nodeStatusGroup(n) === 'fail'; });
    var attItems = [];

    if (radarNewCount > 0) {
      var rRow = el('div', 'mon-att-row is-accent radar-overview-banner');
      var rMain = el('div', 'mon-att-main');
      rMain.appendChild(el('span', 'mon-dot mon-dot-ok'));
      var rTxt = el('div');
      rTxt.appendChild(el('div', 'mon-att-title', 'Радар нашёл новые недоступные адреса (' + radarNewCount + ')'));
      var rSub = el('div', 'mon-att-sub');
      if (radarNewDomains.length) {
        radarNewDomains.forEach(function (d, idx) {
          if (idx > 0) { rSub.appendChild(document.createTextNode(', ')); }
          rSub.appendChild(el('code', null, d));
        });
        rSub.appendChild(document.createTextNode(' - маршрут уже подобран.'));
      } else {
        rSub.appendChild(document.createTextNode('Рабочий маршрут уже подобран.'));
      }
      rTxt.appendChild(rSub);
      rMain.appendChild(rTxt);
      rRow.appendChild(rMain);
      var openRadarBtn = el('button', 'small primary-soft', 'Открыть радар');
      openRadarBtn.type = 'button';
      openRadarBtn.addEventListener('click', function () { goToTab('radar'); });
      rRow.appendChild(openRadarBtn);
      attItems.push(rRow);
    }

    failSvcs.slice(0, 3).forEach(function (sg) {
      var sRow = el('div', 'mon-att-row is-warn');
      var sMain = el('div', 'mon-att-main');
      sMain.appendChild(el('span', 'mon-dot mon-dot-err'));
      var sTxt = el('div');
      sTxt.appendChild(el('div', 'mon-att-title', 'Сервис «' + sg.group + '» ' + (sg.status === 'partial' ? 'частично недоступен' : 'не открывается')));
      var sSubText = sg.route ? ('Текущий маршрут: ' + sg.route) : 'Проверьте маршрут или подберите замену.';
      sTxt.appendChild(el('div', 'mon-att-sub', sSubText));
      sMain.appendChild(sTxt);
      sRow.appendChild(sMain);
      var sBtn = el('button', 'small', 'К сервисам');
      sBtn.type = 'button';
      sBtn.addEventListener('click', function () {
        svcOpenState[sg.group] = true;
        goToTab('services');
      });
      sRow.appendChild(sBtn);
      attItems.push(sRow);
    });

    if (activeInc.length) {
      var iRow = el('div', 'mon-att-row is-warn');
      var iMain = el('div', 'mon-att-main');
      iMain.appendChild(el('span', 'mon-dot mon-dot-err'));
      var iTxt = el('div');
      iTxt.appendChild(el('div', 'mon-att-title', 'Активные инциденты (' + activeInc.length + ')'));
      iTxt.appendChild(el('div', 'mon-att-sub', activeInc[0].summary || activeInc[0].object_id || 'Есть незакрытые сбои.'));
      iMain.appendChild(iTxt);
      iRow.appendChild(iMain);
      var iBtn = el('button', 'small', 'К инцидентам');
      iBtn.type = 'button';
      iBtn.addEventListener('click', function () {
        viewState.incStatus = 'active';
        goToTab('incidents');
      });
      iRow.appendChild(iBtn);
      attItems.push(iRow);
    }

    if (probs.length) {
      var nRow = el('div', 'mon-att-row');
      var nMain = el('div', 'mon-att-main');
      nMain.appendChild(el('span', 'mon-dot mon-dot-warn'));
      var nTxt = el('div');
      nTxt.appendChild(el('div', 'mon-att-title', probs.length + ' нод не отвечают в последнем снимке'));
      var sampleNames = probs.slice(0, 3).map(function (n) {
        return n.node_name + (n.provider_name ? (' (' + n.provider_name + ')') : '');
      }).join(', ');
      if (probs.length > 3) { sampleNames += ' и ещё ' + (probs.length - 3); }
      nTxt.appendChild(el('div', 'mon-att-sub', sampleNames));
      nMain.appendChild(nTxt);
      nRow.appendChild(nMain);
      var nBtn = el('button', 'small', 'Показать сбойные');
      nBtn.type = 'button';
      nBtn.addEventListener('click', function () {
        viewState.status = 'fail';
        goToTab('nodes');
      });
      nRow.appendChild(nBtn);
      attItems.push(nRow);
    }

    var attCard = card();
    var attHead = el('div', 'mon-page-head');
    var attTitle = el('div', 'mon-page-title');
    attTitle.appendChild(el('h3', null, 'Требует внимания'));
    if (attItems.length) {
      attTitle.appendChild(el('span', 'mon-page-count', String(attItems.length)));
    }
    attHead.appendChild(attTitle);
    attCard.appendChild(attHead);

    if (!attItems.length) {
      attCard.appendChild(el('p', 'hint', st.state === 'waiting_first_snapshot'
        ? 'Ожидаем первый снимок от Mihomo.'
        : 'Всё работает штатно - сбоев и новых находок радара нет.'));
    } else {
      var list = el('div', 'mon-att-list');
      attItems.forEach(function (r) { list.appendChild(r); });
      attCard.appendChild(list);
    }
    box.appendChild(attCard);

    return box;
  }

  function renderNodeChartPanel(node, onChange) {
    var panel = card();
    panel.classList.add('mon-detail-card');
    var top = el('div', 'mon-detail-head');
    var titleBox = el('div');
    titleBox.appendChild(el('h3', null, node.node_name));
    titleBox.appendChild(el('div', 'hint', node.provider_name + (node.node_type ? ' · ' + node.node_type : '')));
    top.appendChild(titleBox);

    var periods = el('div', 'mon-periods');
    ['1h', '6h', '24h', '7d', '30d', '90d'].forEach(function (per) {
      var b = el('button', 'small' + (viewState.selectedPeriod === per ? ' mon-btn-active' : ''), per);
      b.type = 'button';
      b.addEventListener('click', function () {
        if (viewState.selectedPeriod === per) { return; }
        viewState.selectedPeriod = per;
        onChange();
      });
      periods.appendChild(b);
    });
    var refreshBtn = el('button', 'small', 'Обновить');
    refreshBtn.type = 'button';
    refreshBtn.addEventListener('click', function () { onChange(true); });
    periods.appendChild(refreshBtn);

    var closeBtn = el('button', 'small', 'Закрыть');
    closeBtn.type = 'button';
    closeBtn.addEventListener('click', function () {
      viewState.selectedNodeId = null;
      onChange();
    });
    periods.appendChild(closeBtn);
    top.appendChild(periods);
    panel.appendChild(top);

    var chartBox = el('div', 'mon-chart-box', 'Загрузка истории…');
    panel.appendChild(chartBox);

    var targetSid = node.series_id;
    var targetPer = viewState.selectedPeriod;
    fetchJson('/api/v1/monitoring/history?series_id=' + encodeURIComponent(targetSid) + '&period=' + encodeURIComponent(targetPer))
      .then(function (hist) {
        if (!alive() || viewState.selectedNodeId !== targetSid || viewState.selectedPeriod !== targetPer) { return; }
        var isAgg = hist.source_level !== 'raw';
        chartBox.innerHTML = renderSparklineSvg(hist.points || [], isAgg);
        var meta = el('p', 'hint', 'Точек на графике: ' + hist.count + (isAgg ? ' (усреднённые интервалы)' : ''));
        meta.title = 'Источник: ' + hist.source_level;
        chartBox.appendChild(meta);
      })['catch'](function (err) {
        if (!alive()) { return; }
        chartBox.textContent = 'Не удалось загрузить историю: ' + (err && err.message ? err.message : err);
      });

    return panel;
  }

  function mountNodesTab() {
    var wrap = el('div', 'mon-nodes-wrap');
    var chartSlot = el('div', 'mon-chart-slot');
    wrap.appendChild(chartSlot);

    var c = card();
    var nodesHead = el('div', 'mon-page-head');
    var nodesTitle = el('div', 'mon-page-title');
    nodesTitle.appendChild(el('h2', null, 'Ноды и подписки'));
    var nodesCountEl = el('span', 'mon-page-count', '');
    nodesTitle.appendChild(nodesCountEl);
    nodesHead.appendChild(nodesTitle);
    var clearProvBtn = el('button', 'small', 'Сбросить подписку');
    clearProvBtn.type = 'button';
    clearProvBtn.hidden = !viewState.provider;
    clearProvBtn.addEventListener('click', function () {
      viewState.provider = '';
      updateSubStrip();
      updateNodesTable();
    });
    nodesHead.appendChild(clearProvBtn);
    c.appendChild(nodesHead);

    var subStrip = el('div', 'mon-sub-strip');
    c.appendChild(subStrip);

    var controls = el('div', 'mon-controls');
    var search = el('input', 'mon-search');
    search.type = 'search';
    search.placeholder = 'Поиск по имени, подписке или протоколу';
    search.value = viewState.query;
    search.addEventListener('input', function () {
      viewState.query = search.value;
      viewState.urlDrivenQuery = false;
      updateNodesTable();
    });
    controls.appendChild(search);

    var provSel = el('select', 'mon-select');
    provSel.setAttribute('aria-label', 'Фильтр по подписке');
    provSel.addEventListener('change', function () {
      viewState.provider = provSel.value;
      updateSubStrip();
      updateNodesTable();
    });
    controls.appendChild(provSel);

    var statusBtns = el('div', 'mon-status-btns');
    var statusBtnMap = {};
    [['all', 'Все'], ['ok', 'Доступны'], ['fail', 'Сбой'], ['unknown', 'Нет данных'], ['fav', '★ Избранные']].forEach(function (item) {
      var b = el('button', 'small', item[1]);
      b.type = 'button';
      b.addEventListener('click', function () {
        viewState.status = item[0];
        updateStatusButtons();
        updateNodesTable();
      });
      statusBtnMap[item[0]] = b;
      statusBtns.appendChild(b);
    });
    controls.appendChild(statusBtns);
    c.appendChild(controls);

    var scroll = el('div', 'table-scroll');
    scroll.tabIndex = 0;
    var tbl = el('table', 'stability-table mon-nodes-table');
    var thead = el('thead');
    var trH = el('tr');
    var sortBtns = [];
    [['name', 'Нода'], ['provider', 'Подписка'], ['status', 'Статус'], ['rating', 'Рейтинг'], ['delay', 'Задержка, мс']].forEach(function (col, idx) {
      var th = el('th', idx >= 3 ? 'col-num' : null);
      var btn = el('button', 'sort-btn', col[1]);
      btn.type = 'button';
      btn.addEventListener('click', function () {
        if (viewState.sortKey === col[0]) {
          viewState.sortDir = viewState.sortDir === 'asc' ? 'desc' : 'asc';
        } else {
          viewState.sortKey = col[0];
          viewState.sortDir = 'asc';
        }
        updateSortHeaders();
        updateNodesTable();
      });
      sortBtns.push({ key: col[0], label: col[1], btn: btn });
      th.appendChild(btn);
      trH.appendChild(th);
    });
    trH.appendChild(el('th', null, 'Действия'));
    thead.appendChild(trH);
    tbl.appendChild(thead);

    var tbody = el('tbody');
    tbl.appendChild(tbody);
    scroll.appendChild(tbl);
    c.appendChild(scroll);
    wrap.appendChild(c);

    var state = {
      wrap: wrap,
      chartSlot: chartSlot,
      provSel: provSel,
      provKey: '',
      statusBtnMap: statusBtnMap,
      sortBtns: sortBtns,
      tbody: tbody,
      renderedChartKey: ''
    };

    function updateStatusButtons() {
      Object.keys(state.statusBtnMap).forEach(function (k) {
        state.statusBtnMap[k].className = 'small' + (viewState.status === k ? ' mon-btn-active' : '');
      });
    }

    function updateSortHeaders() {
      state.sortBtns.forEach(function (s) {
        s.btn.textContent = s.label + (viewState.sortKey === s.key ? (viewState.sortDir === 'asc' ? ' ▲' : ' ▼') : '');
      });
    }

    function updateSubStrip() {
      clearProvBtn.hidden = !viewState.provider;
      while (subStrip.firstChild) { subStrip.removeChild(subStrip.firstChild); }
      if (!subscriptionsData || !subscriptionsData.length) {
        subStrip.hidden = true;
        provSel.hidden = false;
        return;
      }
      subStrip.hidden = false;
      provSel.hidden = true;
      subscriptionsData.forEach(function (sub) {
        var active = viewState.provider === sub.name;
        var chip = el('button', 'mon-sub-chip' + (active ? ' on' : ''));
        chip.type = 'button';
        chip.setAttribute('aria-pressed', active ? 'true' : 'false');
        var chHead = el('div', 'mon-sub-chip-head');
        chHead.appendChild(el('strong', null, sub.name));
        var st = subscriptionStatus(sub);
        chHead.appendChild(el('span', 'mon-pill ' + st.cls, sub.active_count ? (sub.alive_count + ' / ' + sub.active_count) : '0 нод'));
        chip.appendChild(chHead);

        var metaParts = [];
        var q = sub.quota || { status: 'no_data' };
        if (q.status === 'ok') {
          if (q.total_bytes) {
            metaParts.push(fmtBytes(q.used_bytes) + ' / ' + fmtBytes(q.total_bytes));
          }
          if (q.expire_ts) {
            var expired = q.expire_ts * 1000 < Date.now();
            metaParts.push(expired ? ('истекла ' + fmtDateShort(q.expire_ts)) : ('до ' + fmtDateShort(q.expire_ts)));
          }
        } else {
          metaParts.push('квота не передаётся');
        }
        if (typeof sub.avg_delay_ms === 'number' && sub.avg_delay_ms > 0) {
          metaParts.push(Math.round(sub.avg_delay_ms) + ' мс');
        }
        chip.appendChild(el('div', 'mon-sub-chip-meta', metaParts.join(' · ')));

        if (sub.last_error) {
          chip.appendChild(el('div', 'mon-sub-err', 'Ошибка API: ' + sub.last_error));
        }
        if (q.status === 'ok' && typeof q.used_pct === 'number') {
          var bar = el('div', 'mon-quota-bar');
          var fill = el('div', 'mon-quota-fill' + (q.used_pct >= 90 ? ' err' : (q.used_pct >= 75 ? ' warn' : '')));
          fill.style.width = Math.min(100, Math.max(0, q.used_pct)) + '%';
          bar.appendChild(fill);
          chip.appendChild(bar);
        }

        chip.addEventListener('click', function () {
          viewState.provider = (viewState.provider === sub.name) ? '' : sub.name;
          state.provSel.value = viewState.provider;
          updateSubStrip();
          updateNodesTable();
        });
        subStrip.appendChild(chip);
      });
    }

    function updateProviders() {
      updateSubStrip();
      var providers = [];
      var provSeen = Object.create(null);
      nodesData.forEach(function (n) {
        if (n.provider_name && !provSeen[n.provider_name]) {
          provSeen[n.provider_name] = 1;
          providers.push(n.provider_name);
        }
      });
      providers.sort();
      var key = providers.join('\n');
      if (key === state.provKey) { return; }
      state.provKey = key;
      while (state.provSel.firstChild) { state.provSel.removeChild(state.provSel.firstChild); }
      var optAll = el('option', null, 'Все подписки');
      optAll.value = '';
      state.provSel.appendChild(optAll);
      providers.forEach(function (p) {
        var o = el('option', null, p);
        o.value = p;
        state.provSel.appendChild(o);
      });
      state.provSel.value = viewState.provider;
    }

    function updateChart(force) {
      var sel = viewState.selectedNodeId !== null
        ? nodesData.find(function (n) { return n.series_id === viewState.selectedNodeId; })
        : null;
      var nextKey = sel ? (sel.series_id + ':' + viewState.selectedPeriod) : '';
      if (!force && nextKey === state.renderedChartKey) { return; }
      state.renderedChartKey = nextKey;
      replaceChildren(state.chartSlot, sel ? renderNodeChartPanel(sel, function (f) { updateChart(!!f); updateNodesTable(); }) : null);
    }

    function updateNodesTable() {
      var okCount = 0;
      nodesData.forEach(function (n) { if (nodeStatusGroup(n) === 'ok') { okCount++; } });
      nodesCountEl.textContent = okCount + ' живых из ' + nodesData.length + (viewState.provider ? (' · ' + viewState.provider) : '');
      var filtered = sortMonitoringNodes(
        filterMonitoringNodes(nodesData, viewState),
        viewState.sortKey,
        viewState.sortDir
      );
      var frag = document.createDocumentFragment();
      if (!filtered.length) {
        var emptyRow = el('tr');
        var td = el('td', 'hint', nodesData.length ? 'По текущим фильтрам нод не найдено.' : 'Нод пока нет в реестре мониторинга.');
        td.colSpan = 6;
        emptyRow.appendChild(td);
        frag.appendChild(emptyRow);
      } else {
        filtered.forEach(function (n) {
          var tr = el('tr');
          var tdName = el('td', 'node-cell');
          var nHead = el('div', 'mon-node-head');
          var starBtn = el('button', 'mon-star-btn' + (n.favorite ? ' on' : ''), n.favorite ? '★' : '☆');
          starBtn.type = 'button';
          starBtn.title = n.favorite ? 'Убрать из избранного' : 'В избранное';
          starBtn.addEventListener('click', function () {
            var nextFav = !n.favorite;
            n.favorite = nextFav;
            updateNodesTable();
            fetchJson('/api/v1/monitoring/node-prefs', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ record_id: n.record_id || (n.provider_name + ':' + n.node_name), favorite: nextFav })
            })['catch'](function (err) {
              n.favorite = !nextFav;
              updateNodesTable();
              showNotice('Не удалось обновить избранное: ' + (err && err.message ? err.message : err));
            });
          });
          nHead.appendChild(starBtn);
          nHead.appendChild(el('div', 'node-name', n.node_name));
          if (n.excluded) {
            nHead.appendChild(el('span', 'mon-pill mon-pill-muted', 'Исключена'));
          }
          tdName.appendChild(nHead);
          if (n.node_type) { tdName.appendChild(el('small', 'node-provider', n.node_type)); }
          tr.appendChild(tdName);
          tr.appendChild(el('td', null, n.provider_name || '-'));
          var grp = nodeStatusGroup(n);
          var stLbl = grp === 'ok' ? 'Доступна' : (grp === 'fail' ? 'Сбой' : 'Нет данных');
          var stCls = grp === 'ok' ? 'mon-pill-ok' : (grp === 'fail' ? 'mon-pill-err' : 'mon-pill-muted');
          var tdSt = el('td');
          tdSt.appendChild(el('span', 'mon-pill ' + stCls, stLbl));
          tr.appendChild(tdSt);

          var tdRate = el('td', 'col-num');
          if (typeof n.rating_score === 'number') {
            var rVal = Math.round(n.rating_score);
            var rCls = rVal >= 80 ? 'mon-pill-ok' : (rVal >= 50 ? 'mon-pill-warn' : 'mon-pill-err');
            var rPill = el('span', 'mon-pill ' + rCls, String(rVal) + (n.degraded ? ' ↓' : ''));
            rPill.title = (typeof n.uptime_pct === 'number' ? ('Доступность: ' + n.uptime_pct + '%') : '') +
              (n.degraded ? ' · обнаружена деградация' : '');
            tdRate.appendChild(rPill);
          } else {
            tdRate.appendChild(el('span', 'hint', 'мало данных'));
          }
          tr.appendChild(tdRate);

          tr.appendChild(el('td', 'col-num', (typeof n.last_delay_ms === 'number' && n.last_delay_ms > 0) ? String(n.last_delay_ms) : '-'));
          var tdAct = el('td');
          var actWrap = el('div', 'mon-row-actions');
          var isSel = viewState.selectedNodeId === n.series_id;
          var gBtn = el('button', 'small' + (isSel ? ' mon-btn-active' : ''), isSel ? 'Открыт' : 'График');
          gBtn.type = 'button';
          gBtn.addEventListener('click', function () {
            viewState.selectedNodeId = isSel ? null : n.series_id;
            updateChart(false);
            updateNodesTable();
          });
          actWrap.appendChild(gBtn);

          var exBtn = el('button', 'small', n.excluded ? 'Вернуть' : 'Исключить');
          exBtn.type = 'button';
          exBtn.addEventListener('click', function () {
            var nextEx = !n.excluded;
            n.excluded = nextEx;
            updateNodesTable();
            fetchJson('/api/v1/monitoring/node-prefs', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ record_id: n.record_id || (n.provider_name + ':' + n.node_name), excluded: nextEx })
            })['catch'](function (err) {
              n.excluded = !nextEx;
              updateNodesTable();
              showNotice('Не удалось обновить исключение: ' + (err && err.message ? err.message : err));
            });
          });
          actWrap.appendChild(exBtn);
          tdAct.appendChild(actWrap);
          tr.appendChild(tdAct);
          frag.appendChild(tr);
        });
      }
      while (state.tbody.firstChild) { state.tbody.removeChild(state.tbody.firstChild); }
      state.tbody.appendChild(frag);
    }

    state.refresh = function () {
      updateProviders();
      updateStatusButtons();
      updateSortHeaders();
      updateChart(false);
      updateNodesTable();
    };
    state.refresh();
    return state;
  }

  function openSwitchDialog(groupName, currentNow, candidates, canVerifyPrev, preselectNode) {
    var dlg = el('dialog', 'xk-dialog mon-switch-dialog');
    var titleId = 'mon-switch-title';
    dlg.setAttribute('aria-labelledby', titleId);

    var head = el('div', 'xk-head');
    var titleEl = el('h3', 'mon-switch-title', 'Переключение группы «' + groupName + '»');
    titleEl.id = titleId;
    head.appendChild(titleEl);
    head.appendChild(el('span', 'xk-grow'));
    var closeX = el('button', 'xk-x', '✕');
    closeX.type = 'button';
    closeX.setAttribute('aria-label', 'Закрыть');
    closeX.addEventListener('click', function () { dlg.close(); });
    head.appendChild(closeX);
    dlg.appendChild(head);

    var body = el('div', 'mon-switch-body');
    body.appendChild(el('p', 'hint', 'Меняется только собственный Selector группы. config.yaml и общие группы не изменяются.'));
    var curBox = el('div', 'mon-switch-current');
    curBox.appendChild(document.createTextNode('Текущий выбор: '));
    curBox.appendChild(el('strong', null, currentNow || '-'));
    body.appendChild(curBox);

    var nodeField = el('div', 'mon-switch-field');
    var nodeLbl = el('label', null, 'Новая нода');
    nodeLbl.htmlFor = 'mon-switch-node';
    var selNode = el('select');
    selNode.id = 'mon-switch-node';
    selNode.autofocus = true;
    (candidates || []).forEach(function (c) {
      var o = el('option', null, c);
      o.value = c;
      selNode.appendChild(o);
    });
    if (preselectNode) { selNode.value = preselectNode; }
    nodeField.appendChild(nodeLbl);
    nodeField.appendChild(selNode);
    body.appendChild(nodeField);

    var durField = el('div', 'mon-switch-field');
    var durLbl = el('label', null, 'Срок переключения');
    durLbl.htmlFor = 'mon-switch-dur';
    var selDur = el('select');
    selDur.id = 'mon-switch-dur';
    var durs = [['manual', 'Постоянно (как в Zashboard)'], ['30m', 'На 30 минут'], ['1h', 'На 1 час'], ['3h', 'На 3 часа']];
    if (canVerifyPrev) { durs.push(['until_recovery', 'До восстановления прежнего маршрута']); }
    durs.forEach(function (d) {
      var o = el('option', null, d[1]);
      o.value = d[0];
      selDur.appendChild(o);
    });
    durField.appendChild(durLbl);
    durField.appendChild(selDur);
    body.appendChild(durField);
    var dlgErr = el('p', 'msg-err', '');
    dlgErr.hidden = true;
    dlgErr.setAttribute('role', 'alert');
    body.appendChild(dlgErr);
    dlg.appendChild(body);

    var foot = el('div', 'xk-foot mon-switch-foot');
    var cancelBtn = el('button', 'theme-btn', 'Отмена');
    cancelBtn.type = 'button';
    cancelBtn.addEventListener('click', function () { dlg.close(); });
    var okBtn = el('button', 'submit', 'Подтвердить переключение');
    okBtn.type = 'button';
    okBtn.addEventListener('click', function () {
      okBtn.disabled = true;
      dlgErr.hidden = true;
      fetchJson('/api/v1/monitoring/switch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          group: groupName,
          target_node: selNode.value,
          duration_mode: selDur.value,
          can_verify_previous: !!canVerifyPrev,
          explicit_confirm: true
        })
      }).then(function () {
        dlg.close();
        if (alive()) { loadAll(); }
      })['catch'](function (err) {
        okBtn.disabled = false;
        dlgErr.textContent = 'Не удалось переключить селектор: ' + (err && err.message ? err.message : err);
        dlgErr.hidden = false;
      });
    });
    foot.appendChild(cancelBtn);
    foot.appendChild(okBtn);
    dlg.appendChild(foot);
    dlg.addEventListener('close', function () { dlg.remove(); });
    document.body.appendChild(dlg);
    if (typeof dlg.showModal === 'function') { dlg.showModal(); }
  }

  function openGroupRouteDialog(groupName) {
    var dlg = el('dialog', 'xk-dialog mon-switch-dialog mon-route-dialog');
    var titleId = 'mon-route-title';
    dlg.setAttribute('aria-labelledby', titleId);

    var head = el('div', 'xk-head');
    var titleEl = el('h3', 'mon-switch-title', 'Маршрут для «' + groupName + '»');
    titleEl.id = titleId;
    head.appendChild(titleEl);
    head.appendChild(el('span', 'xk-grow'));
    var closeX = el('button', 'xk-x', '✕');
    closeX.type = 'button';
    closeX.setAttribute('aria-label', 'Закрыть');
    closeX.addEventListener('click', function () { dlg.close(); });
    head.appendChild(closeX);
    dlg.appendChild(head);

    var body = el('div', 'mon-switch-body mon-route-body');
    var statusMsg = el('p', 'hint', 'Загрузка вариантов группы из Mihomo…');
    body.appendChild(statusMsg);
    dlg.appendChild(body);

    var foot = el('div', 'xk-foot mon-switch-foot');
    var cancelBtn = el('button', 'theme-btn', 'Отмена');
    cancelBtn.type = 'button';
    cancelBtn.addEventListener('click', function () { dlg.close(); });
    var okBtn = el('button', 'submit', 'Применить');
    okBtn.type = 'button';
    okBtn.disabled = true;
    foot.appendChild(cancelBtn);
    foot.appendChild(okBtn);
    dlg.appendChild(foot);

    dlg.addEventListener('close', function () { dlg.remove(); });
    document.body.appendChild(dlg);
    if (typeof dlg.showModal === 'function') { dlg.showModal(); }

    fetchJson('/api/v1/monitoring/group-options?group=' + encodeURIComponent(groupName)).then(function (data) {
      if (!dlg.isConnected) { return; }
      while (body.firstChild) { body.removeChild(body.firstChild); }

      if (!data || !data.eligible) {
        var rMsg = (data && data.reason === 'shared_selector')
          ? 'Эта группа относится к общим пулам и не переключается напрямую.'
          : ('Группа недоступна для ручного переключения: ' + ((data && data.reason) || 'не Selector'));
        body.appendChild(el('p', 'msg-err', rMsg));
        return;
      }

      var currentNow = data.current_now || '';
      var chain = (data.chain && data.chain.length > 1) ? data.chain.slice(1) : (currentNow ? [currentNow] : []);
      var selected = currentNow;
      var filterKind = 'all';
      var query = '';

      var curBox = el('div', 'mon-switch-current');
      curBox.appendChild(document.createTextNode('Сейчас выбрано: '));
      curBox.appendChild(el('strong', null, chain.length ? chain.join(' → ') : '-'));
      body.appendChild(curBox);

      var controls = el('div', 'mon-picker-controls');
      var search = el('input', 'mon-search');
      search.type = 'search';
      search.placeholder = 'Поиск по группам и нодам…';
      controls.appendChild(search);

      var filterWrap = el('div', 'mon-status-btns');
      var fBtns = {};
      [['all', 'Все'], ['groups', 'Группы'], ['nodes', 'Ноды']].forEach(function (it) {
        var b = el('button', 'small' + (it[0] === 'all' ? ' mon-btn-active' : ''), it[1]);
        b.type = 'button';
        b.addEventListener('click', function () {
          filterKind = it[0];
          Object.keys(fBtns).forEach(function (k) {
            fBtns[k].className = 'small' + (k === filterKind ? ' mon-btn-active' : '');
          });
          drawList();
        });
        fBtns[it[0]] = b;
        filterWrap.appendChild(b);
      });
      controls.appendChild(filterWrap);
      body.appendChild(controls);

      var scrollBox = el('div', 'mon-opt-scroll');
      body.appendChild(scrollBox);

      var durRow = el('div', 'mon-dur-row');
      var durLbl = el('label', null, 'Срок действия');
      durLbl.htmlFor = 'mon-route-dur';
      var selDur = el('select');
      selDur.id = 'mon-route-dur';
      [
        ['manual', 'Постоянно (как в Zashboard)'],
        ['30m', 'На 30 минут (автовозврат)'],
        ['1h', 'На 1 час (автовозврат)'],
        ['3h', 'На 3 часа (автовозврат)']
      ].forEach(function (d) {
        var o = el('option', null, d[1]);
        o.value = d[0];
        selDur.appendChild(o);
      });
      durRow.appendChild(durLbl);
      durRow.appendChild(selDur);
      body.appendChild(durRow);

      var dlgErr = el('p', 'msg-err', '');
      dlgErr.hidden = true;
      dlgErr.setAttribute('role', 'alert');
      body.appendChild(dlgErr);

      var specialItems = (data.special || []).map(function (s) {
        return {
          name: s.name,
          sub: s.sub || '',
          dot: s.name === 'DIRECT' ? 'mon-dot-info' : 'mon-dot-muted',
          right: ''
        };
      });
      var groupItems = (data.groups || []).map(function (g) {
        return {
          name: g.name,
          sub: g.now ? ('Сейчас: ' + g.now) : (g.type || 'Группа'),
          dot: 'mon-dot-ok',
          right: ''
        };
      });
      var nodeItems = (data.nodes || []).map(function (n) {
        var subParts = [];
        if (n.provider) { subParts.push(n.provider); }
        if (n.type) { subParts.push(n.type); }
        var dot = n.ok === true ? 'mon-dot-ok' : (n.ok === false ? 'mon-dot-err' : 'mon-dot-muted');
        var right = n.delay_ms ? (Math.round(n.delay_ms) + ' мс') : (n.ok === false ? 'сбой' : '');
        return { name: n.name, sub: subParts.join(' · '), dot: dot, right: right };
      });

      function appendSection(frag, title, items) {
        var q = query.trim().toLowerCase();
        var filtered = items.filter(function (it) {
          return !q || (it.name + ' ' + it.sub).toLowerCase().indexOf(q) >= 0;
        });
        if (!filtered.length) { return 0; }
        frag.appendChild(el('div', 'mon-opt-sec-title', title));
        var list = el('div', 'mon-opt-list');
        filtered.forEach(function (it) {
          var row = el('button', 'mon-opt-row' + (selected === it.name ? ' is-sel' : ''));
          row.type = 'button';
          var left = el('div', 'mon-opt-left');
          left.appendChild(el('span', 'mon-dot ' + it.dot));
          var txt = el('div', 'mon-opt-txt');
          txt.appendChild(el('div', 'mon-opt-name', it.name));
          if (it.sub) { txt.appendChild(el('div', 'mon-opt-sub', it.sub)); }
          left.appendChild(txt);
          row.appendChild(left);

          var right = el('div', 'mon-opt-right');
          if (it.right) { right.appendChild(el('span', null, it.right)); }
          if (it.name === currentNow) {
            right.appendChild(el('span', 'mon-pill mon-pill-muted', 'текущий'));
          }
          row.appendChild(right);
          row.addEventListener('click', function () {
            selected = it.name;
            drawList();
          });
          list.appendChild(row);
        });
        frag.appendChild(list);
        return filtered.length;
      }

      function drawList() {
        var frag = document.createDocumentFragment();
        var total = 0;
        if (filterKind === 'all' || filterKind === 'groups') {
          total += appendSection(frag, 'Группы и прямые правила', specialItems.concat(groupItems));
        }
        if (filterKind === 'all' || filterKind === 'nodes') {
          total += appendSection(frag, 'Отдельные ноды', nodeItems);
        }
        if (!total) {
          frag.appendChild(el('p', 'hint', 'Подходящих вариантов не найдено.'));
        }
        replaceChildren(scrollBox, frag);
        okBtn.disabled = !selected || selected === currentNow;
      }

      search.addEventListener('input', function () {
        query = search.value;
        drawList();
      });

      okBtn.addEventListener('click', function () {
        if (!selected || selected === currentNow) { return; }
        okBtn.disabled = true;
        dlgErr.hidden = true;
        fetchJson('/api/v1/monitoring/switch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            group: groupName,
            target_node: selected,
            duration_mode: selDur.value,
            can_verify_previous: false,
            explicit_confirm: true
          })
        }).then(function () {
          dlg.close();
          if (alive()) { loadAll(); }
        })['catch'](function (err) {
          okBtn.disabled = false;
          dlgErr.textContent = 'Не удалось переключить маршрут: ' + (err && err.message ? err.message : err);
          dlgErr.hidden = false;
        });
      });

      drawList();
      search.focus();
    })['catch'](function (err) {
      if (!dlg.isConnected) { return; }
      while (body.firstChild) { body.removeChild(body.firstChild); }
      body.appendChild(el('p', 'msg-err', 'Не удалось загрузить варианты из Mihomo: ' + (err && err.message ? err.message : err)));
    });
  }

  function postServiceTarget(payload, onDone) {
    if (busyServiceEdit) { return; }
    busyServiceEdit = true;
    fetchJson('/api/v1/monitoring/service-targets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }).then(function (resp) {
      busyServiceEdit = false;
      if (!alive()) { return; }
      if (resp && resp.groups) { serviceTargetsData = resp.groups; }
      if (onDone) { onDone(); }
      syncView(false);
    })['catch'](function (err) {
      busyServiceEdit = false;
      if (alive()) {
        showNotice('Не удалось обновить список адресов: ' + (err && err.message ? err.message : err));
      }
    });
  }

  function loadSuggestions() {
    if (suggestionsLoading) { return; }
    suggestionsLoading = true;
    syncView(false);
    fetchJson('/api/v1/monitoring/service-suggestions').then(function (resp) {
      suggestionsLoading = false;
      if (!alive()) { return; }
      suggestionsData = (resp && resp.groups) || [];
      suggestionsCount = suggestionsData.reduce(function (acc, g) {
        return acc + ((g.suggestions && g.suggestions.length) || 0);
      }, 0);
      syncView(false);
    })['catch'](function (err) {
      suggestionsLoading = false;
      if (alive()) {
        showNotice('Не удалось загрузить предложения адресов: ' + (err && err.message ? err.message : err));
        syncView(false);
      }
    });
  }

  function renderServices() {
    var c = card();
    var modeLabels = {
      frequent: '1 мин',
      normal: '5 мин',
      rare: '15 мин',
      manual: 'вручную',
      inherit: '5 мин'
    };

    // Объединяем живые результаты проверки (servicesData) и настроенные адреса (serviceTargetsData)
    var stateByGroup = Object.create(null);
    (servicesData || []).forEach(function (g) { stateByGroup[g.group] = g; });
    var knownGroups = Object.keys(stateByGroup);
    Object.keys(serviceTargetsData || {}).forEach(function (g) {
      if (!stateByGroup[g]) { knownGroups.push(g); }
    });
    knownGroups.sort();

    function makeServiceIcon(url) {
      var box = el('span', 'cx-service-icon mon-svc-icon');
      box.setAttribute('aria-hidden', 'true');
      if (url && /^https?:\/\/[^\s"'#]+$/.test(url)) {
        var img = el('img');
        img.alt = '';
        img.loading = 'lazy';
        box.classList.add('has-image');
        img.addEventListener('error', function () {
          img.hidden = true;
          box.classList.remove('has-image');
        });
        img.src = url;
        box.appendChild(img);
      }
      return box;
    }

    function iconUrlForGroup(gname) {
      var live = stateByGroup[gname];
      if (live && live.icon) { return live.icon; }
      var cfg = serviceTargetsData && serviceTargetsData[gname];
      if (cfg && cfg.icon) { return cfg.icon; }
      return '';
    }

    // Показываем группы, у которых есть результаты проверки или пользовательские адреса
    var visibleGroups = servicesData.slice();
    Object.keys(serviceTargetsData || {}).forEach(function (gname) {
      if (stateByGroup[gname]) { return; }
      var cfg = serviceTargetsData[gname];
      var hasCustom = (cfg.targets || []).some(function (t) { return !t.builtin; });
      if (hasCustom) {
        var st = resolveServiceGroupStatus(null, cfg);
        visibleGroups.push({
          group: gname,
          mode: cfg.mode || 'normal',
          icon: cfg.icon || '',
          route_kind: cfg.route_kind || '',
          route: cfg.route || '',
          route_chain: cfg.route_chain || [],
          status: st,
          targets: (cfg.targets || []).map(function (t) {
            return { label: t.label, url: t.url, status: st, delay_ms: null };
          })
        });
      }
    });
    visibleGroups.sort(function (a, b) { return String(a.group).localeCompare(String(b.group)); });

    var okSvcCnt = visibleGroups.filter(function (g) { return g.status === 'ok'; }).length;
    var failSvcCnt = visibleGroups.filter(function (g) { return g.status === 'fail' || g.status === 'partial'; }).length;
    var profKey = (settingsData && settingsData.profile) || (statusData && statusData.profile) || 'balanced';
    var baseSvcSec = (statusData && statusData.service_check_interval_s)
      ? Number(statusData.service_check_interval_s)
      : (profKey === 'eco' ? 900 : (profKey === 'intensive' ? 60 : 300));
    var baseSvcMin = Math.max(1, Math.round(baseSvcSec / 60));

    var topRow = el('div', 'mon-head-row');
    var svcTitle = el('div', 'mon-page-title');
    svcTitle.appendChild(el('h2', null, 'Сервисы'));
    svcTitle.appendChild(el(
      'span',
      'mon-page-count',
      okSvcCnt + ' работают' + (failSvcCnt ? (' · ' + failSvcCnt + ' сбой') : (' · всего ' + visibleGroups.length)) +
      ' · проверка раз в ' + baseSvcMin + ' мин'
    ));
    topRow.appendChild(svcTitle);

    var topActs = el('div', 'mon-actions');
    var suggBtn = el('button', 'small mon-sugg-btn' + (suggestionsOpen ? ' mon-btn-active' : ''));
    suggBtn.type = 'button';
    if (!suggestionsOpen && suggestionsCount > 0) {
      var dot = el('span', 'mon-pulse-dot');
      dot.setAttribute('aria-hidden', 'true');
      suggBtn.appendChild(dot);
    }
    var suggLabel = suggestionsOpen
      ? 'Скрыть предложения'
      : ('Предложения' + (suggestionsCount > 0 ? ' (' + suggestionsCount + ')' : ''));
    suggBtn.appendChild(el('span', null, suggLabel));
    suggBtn.addEventListener('click', function () {
      suggestionsOpen = !suggestionsOpen;
      if (suggestionsOpen) {
        viewState.svcAddOpen = false;
        loadSuggestions();
      } else {
        syncView(false);
      }
    });
    topActs.appendChild(suggBtn);

    var addToggleBtn = el('button', 'small' + (viewState.svcAddOpen ? ' mon-btn-active' : ''), viewState.svcAddOpen ? 'Скрыть форму' : '+ Добавить адрес');
    addToggleBtn.type = 'button';
    addToggleBtn.addEventListener('click', function () {
      viewState.svcAddOpen = !viewState.svcAddOpen;
      if (viewState.svcAddOpen) { suggestionsOpen = false; }
      syncView(false);
    });
    topActs.appendChild(addToggleBtn);
    topRow.appendChild(topActs);
    c.appendChild(topRow);

    if (suggestionsOpen) {
      var sp = el('div', 'mon-sugg-panel');
      if (suggestionsLoading && !suggestionsData) {
        sp.appendChild(el('p', 'hint', 'Ищем домены в config.yaml и справочнике…'));
      } else if (!suggestionsData || !suggestionsData.length) {
        sp.appendChild(el('p', 'hint', 'Новых предложений не найдено - все доступные адреса уже добавлены.'));
      } else {
        sp.appendChild(el('div', 'hint', 'Нажмите на адрес, чтобы добавить его в проверку (config.yaml не меняется):'));
        suggestionsData.forEach(function (sg) {
          if (!sg.suggestions || !sg.suggestions.length) { return; }
          var gBox = el('div', 'mon-sugg-group');
          var gHead = el('div', 'mon-title-row');
          gHead.appendChild(makeServiceIcon(iconUrlForGroup(sg.group)));
          gHead.appendChild(el('strong', null, sg.group));
          gBox.appendChild(gHead);
          var chips = el('div', 'mon-sugg-chips');
          sg.suggestions.forEach(function (it) {
            var b = el('button', 'small', '+ ' + it.label);
            b.type = 'button';
            b.title = it.url + (it.source === 'config' ? ' (из config.yaml)' : ' (популярный адрес)');
            b.addEventListener('click', function () {
              svcOpenState[sg.group] = true;
              postServiceTarget({ action: 'add', group: sg.group, url: it.url }, function () {
                sg.suggestions = sg.suggestions.filter(function (x) { return x.url !== it.url; });
                suggestionsData = suggestionsData.filter(function (x) { return x.suggestions && x.suggestions.length; });
                suggestionsCount = Math.max(0, suggestionsCount - 1);
              });
            });
            chips.appendChild(b);
          });
          gBox.appendChild(chips);
          sp.appendChild(gBox);
        });
      }
      c.appendChild(sp);
    }

    // Форма добавления адреса - раскрывается по кнопке «+ Добавить адрес»
    if (viewState.svcAddOpen) {
      var addDrawer = el('div', 'mon-drawer-panel');
      var addBar = el('form', 'mon-svc-add-bar');
      var dlId = 'mon-svc-groups-datalist';
      var dl = el('datalist');
      dl.id = dlId;
      knownGroups.forEach(function (g) {
        var o = el('option');
        o.value = g;
        dl.appendChild(o);
      });
      addBar.appendChild(dl);

      var grpInput = el('input');
      grpInput.type = 'text';
      grpInput.placeholder = 'Группа (например, AI или other)';
      grpInput.setAttribute('list', dlId);
      grpInput.setAttribute('aria-label', 'Имя группы сервисов');
      addBar.appendChild(grpInput);

      var urlInput = el('input');
      urlInput.type = 'text';
      urlInput.placeholder = 'Домен или URL (например, facebook.com)';
      urlInput.setAttribute('aria-label', 'Адрес для проверки');
      addBar.appendChild(urlInput);

      var addSubmit = el('button', 'submit', 'Добавить адрес');
      addSubmit.type = 'submit';
      addBar.appendChild(addSubmit);

      var addErr = el('p', 'msg-err mon-svc-add-err', '');
      addErr.hidden = true;
      addErr.setAttribute('role', 'alert');
      addBar.appendChild(addErr);

      function clearAddErr() {
        grpInput.classList.remove('input-err');
        urlInput.classList.remove('input-err');
        addErr.hidden = true;
      }
      grpInput.addEventListener('input', clearAddErr);
      urlInput.addEventListener('input', clearAddErr);

      addBar.addEventListener('submit', function (ev) {
        ev.preventDefault();
        var g = grpInput.value.trim();
        var u = urlInput.value.trim();
        clearAddErr();
        if (!g || !u) {
          if (!g) { grpInput.classList.add('input-err'); }
          if (!u) { urlInput.classList.add('input-err'); }
          addErr.textContent = !g && !u
            ? 'Укажите имя группы и домен/URL для добавления.'
            : (!g ? 'Укажите имя группы.' : 'Укажите домен или URL для добавления в группу «' + g + '».');
          addErr.hidden = false;
          (!g ? grpInput : urlInput).focus();
          return;
        }
        svcOpenState[g] = true;
        postServiceTarget({ action: 'add', group: g, url: u }, function () {
          urlInput.value = '';
        });
      });
      addDrawer.appendChild(addBar);
      addDrawer.appendChild(el('p', 'hint', 'Проверяются проксируемые группы (группы на DIRECT пропускаются). Изменения подхватываются воркером в течение минуты.'));
      c.appendChild(addDrawer);
    }

    var activeSwitches = (switchesData || []).filter(function (sw) { return sw.state === 'active' || sw.state === 'conflict'; });
    if (activeSwitches.length) {
      var swBox = el('div', 'mon-prob-list');
      activeSwitches.forEach(function (sw) {
        var row = el('div', 'mon-prob-row');
        row.appendChild(el('div', 'mon-prob-meta', 'Временный маршрут ' + sw.group + ': ' + sw.previous_now + ' -> ' + sw.target_node +
          (sw.state === 'conflict' ? (' (конфликт: ' + (sw.conflict_reason || '') + ')') : '')));
        var revBtn = el('button', 'small', 'Вернуть ' + sw.previous_now);
        revBtn.type = 'button';
        revBtn.addEventListener('click', function () {
          fetchJson('/api/v1/monitoring/revert', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ intent_id: sw.intent_id, force: sw.state === 'conflict' })
          }).then(function () { if (alive()) { loadAll(); } })
            ['catch'](function (err) { showNotice('Не удалось вернуть маршрут: ' + (err && err.message ? err.message : err)); });
        });
        row.appendChild(revBtn);
        swBox.appendChild(row);
      });
      c.appendChild(swBox);
    }

    if (!visibleGroups.length) {
      c.appendChild(el('p', 'hint', 'Данных активных проверок сервисов пока нет. Включите мониторинг или воспользуйтесь «Проверкой хоста» во вкладке «Инструменты».'));
      return c;
    }

    var svcControls = el('div', 'mon-controls');
    var svcSearch = el('input', 'mon-search');
    svcSearch.type = 'search';
    svcSearch.placeholder = 'Поиск по сервису или домену';
    svcSearch.value = viewState.svcQuery || '';
    svcControls.appendChild(svcSearch);

    var svcFilterBtns = el('div', 'mon-status-btns');
    var svcFilterMap = {};
    [['all', 'Все'], ['fail', 'Со сбоем'], ['direct', 'Прямо']].forEach(function (it) {
      var fb = el('button', 'small' + ((viewState.svcFilter || 'all') === it[0] ? ' mon-btn-active' : ''), it[1]);
      fb.type = 'button';
      svcFilterMap[it[0]] = fb;
      svcFilterBtns.appendChild(fb);
    });
    svcControls.appendChild(svcFilterBtns);
    c.appendChild(svcControls);

    var svcEmptyFilter = el('p', 'hint', 'По текущему фильтру сервисов не найдено.');
    svcEmptyFilter.hidden = true;

    var stMeta = {
      ok: ['Доступна', 'mon-pill-ok'],
      partial: ['Частично доступна', 'mon-pill-warn'],
      partial_unknown: ['Неполные данные', 'mon-pill-warn'],
      fail: ['Недоступна', 'mon-pill-err'],
      direct: ['DIRECT (не проверяется)', 'mon-pill-info'],
      reject: ['REJECT (не проверяется)', 'mon-pill-muted'],
      unknown: ['Ожидает проверки', 'mon-pill-muted']
    };
    var targetStMeta = {
      ok: stMeta.ok,
      partial: stMeta.partial,
      partial_unknown: stMeta.partial_unknown,
      fail: stMeta.fail,
      direct: ['DIRECT', 'mon-pill-info'],
      reject: ['REJECT', 'mon-pill-muted'],
      unknown: stMeta.unknown
    };
    var list = el('div', 'mon-prob-list');
    visibleGroups.forEach(function (grp) {
      var cfg = (serviceTargetsData && serviceTargetsData[grp.group]) || null;
      var effMode = (cfg && cfg.mode) || grp.mode || 'normal';
      var details = el('details', 'mon-svc-group');
      var hayParts = [String(grp.group || ''), String(grp.route || '')];
      (grp.targets || []).forEach(function (t) {
        if (t && t.label) { hayParts.push(String(t.label)); }
        if (t && t.url) { hayParts.push(String(t.url)); }
      });
      details.setAttribute('data-svc-hay', hayParts.join(' ').toLowerCase());
      details.setAttribute('data-svc-st', String(grp.status || 'unknown'));
      details.open = !!svcOpenState[grp.group];
      details.addEventListener('toggle', function () {
        svcOpenState[grp.group] = details.open;
      });
      var sum = el('summary', 'mon-prob-row');
      var m = stMeta[grp.status] || stMeta.unknown;
      var left = el('div', 'mon-title-row');
      left.appendChild(makeServiceIcon(grp.icon || (cfg && cfg.icon) || ''));
      left.appendChild(el('strong', null, grp.group));
      left.appendChild(el('span', 'mon-pill ' + m[1], m[0]));
      if (effMode && effMode !== 'normal' && effMode !== 'inherit') {
        left.appendChild(el('span', 'mon-pill mon-pill-muted', modeLabels[effMode] || effMode));
      }
      sum.appendChild(left);

      var rKind = grp.route_kind || (cfg && cfg.route_kind) || '';
      var rLeaf = (cfg && cfg.route) || grp.route || '';
      var rChain = (cfg && cfg.route_chain && cfg.route_chain.length)
        ? cfg.route_chain
        : ((grp.route_chain && grp.route_chain.length) ? grp.route_chain : []);
      if (rLeaf || rKind === 'direct' || rKind === 'reject') {
        var isDirect = rKind === 'direct' || rLeaf === 'DIRECT';
        var isReject = rKind === 'reject' || rLeaf === 'REJECT' || rLeaf === 'REJECT-DROP';
        var chipCls = 'mon-route-chip' + (isDirect ? ' direct' : (isReject ? ' reject' : ''));
        var chip = el('span', chipCls);
        var fullChain = rChain.length ? rChain.join(' -> ') : (rLeaf || (isDirect ? 'DIRECT' : 'REJECT'));
        chip.title = 'Текущий маршрут: ' + fullChain;
        if (isDirect) {
          chip.textContent = 'DIRECT';
        } else if (isReject) {
          chip.textContent = rLeaf || 'REJECT';
        } else if (rChain.length >= 2) {
          chip.appendChild(el('span', 'mon-route-group', rChain[0]));
          chip.appendChild(el('span', 'mon-route-arrow', '->'));
          chip.appendChild(document.createTextNode(rChain[rChain.length - 1]));
        } else {
          chip.textContent = rLeaf;
        }
        sum.appendChild(chip);
      }
      details.appendChild(sum);

      // Панель текущего маршрута группы с прямым переключением через API Mihomo
      var routeBar = el('div', 'mon-svc-route-bar');
      var routeInfo = el('div', 'mon-svc-route-info');
      routeInfo.appendChild(el('span', 'mon-svc-route-lbl', 'Текущий маршрут в Mihomo'));
      var routeDisplay = rChain.length ? rChain.join(' → ') : (rLeaf || 'не определён');
      routeInfo.appendChild(el('span', 'mon-svc-route-val', routeDisplay));
      routeBar.appendChild(routeInfo);
      var routeActs = el('div', 'mon-actions');
      var switchRouteBtn = el('button', 'small primary-soft', 'Сменить маршрут');
      switchRouteBtn.type = 'button';
      switchRouteBtn.addEventListener('click', function () {
        svcOpenState[grp.group] = true;
        openGroupRouteDialog(grp.group);
      });
      routeActs.appendChild(switchRouteBtn);
      var findBtnTop = el('button', 'small', altLoadingByGroup[grp.group] ? 'Ищу замену…' : 'Подобрать замену');
      findBtnTop.type = 'button';
      findBtnTop.disabled = !!altLoadingByGroup[grp.group];
      findBtnTop.addEventListener('click', function () {
        runFindAlternatives(grp.group);
      });
      routeActs.appendChild(findBtnTop);
      routeBar.appendChild(routeActs);
      details.appendChild(routeBar);

      // Объединяем живые результаты с только что добавленными (ещё не проверенными) адресами
      var targetMap = Object.create(null);
      var targetsToShow = [];
      (grp.targets || []).forEach(function (t) {
        targetMap[t.url] = t;
        targetsToShow.push(t);
      });
      if (cfg && cfg.targets) {
        cfg.targets.forEach(function (ct) {
          if (!targetMap[ct.url]) {
            var fallbackSt = (grp.status === 'direct' || grp.status === 'reject') ? grp.status : 'unknown';
            targetsToShow.push({ label: ct.label, url: ct.url, status: fallbackSt, delay_ms: null });
          }
        });
      }

      targetsToShow.forEach(function (t) {
        var row = el('div', 'mon-svc-target');
        var tm = targetStMeta[t.status] || targetStMeta.unknown;
        var nameWrap = el('div', 'mon-prob-meta');
        nameWrap.appendChild(el('span', 'node-name', t.label || t.url));
        if (t.url && t.url !== t.label) {
          nameWrap.appendChild(el('small', 'node-provider', t.url));
        }
        row.appendChild(nameWrap);

        var right = el('div', 'mon-svc-target-right');
        right.appendChild(el('span', 'mon-pill ' + tm[1], tm[0]));
        if (typeof t.delay_ms === 'number' && t.delay_ms > 0) {
          right.appendChild(el('span', 'hint', t.delay_ms + ' мс'));
        }
        var delBtn = el('button', 'small', 'Удалить');
        delBtn.type = 'button';
        delBtn.addEventListener('click', function () {
          svcOpenState[grp.group] = true;
          postServiceTarget({ action: 'remove', group: grp.group, url: t.url });
        });
        right.appendChild(delBtn);
        row.appendChild(right);
        details.appendChild(row);
      });

      if (cfg && cfg.disabled && cfg.disabled.length) {
        var disRow = el('div', 'mon-svc-disabled');
        disRow.appendChild(el('span', null, 'Скрыты встроенные: ' + cfg.disabled.join(', ')));
        var resBtn = el('button', 'small', 'Вернуть');
        resBtn.type = 'button';
        resBtn.addEventListener('click', function () {
          svcOpenState[grp.group] = true;
          postServiceTarget({ action: 'restore_builtin', group: grp.group });
        });
        disRow.appendChild(resBtn);
        details.appendChild(disRow);
      }

      // Панель редактирования конкретной группы (режим + быстрое добавление URL)
      var ed = el('form', 'mon-svc-editor');
      var modeSel = el('select', 'mon-select');
      modeSel.setAttribute('aria-label', 'Интервал проверки группы ' + grp.group);
      [['frequent', 'Часто (1 мин)'], ['normal', 'Обычно (5 мин)'], ['rare', 'Редко (15 мин)'], ['manual', 'Вручную']].forEach(function (opt) {
        var o = el('option', null, opt[1]);
        o.value = opt[0];
        modeSel.appendChild(o);
      });
      modeSel.value = (effMode in modeLabels && effMode !== 'inherit') ? effMode : 'normal';
      modeSel.addEventListener('change', function () {
        svcOpenState[grp.group] = true;
        postServiceTarget({ action: 'set_mode', group: grp.group, mode: modeSel.value });
      });
      ed.appendChild(modeSel);

      var gUrl = el('input');
      gUrl.type = 'text';
      gUrl.placeholder = 'Добавить домен или URL в ' + grp.group + '…';
      ed.appendChild(gUrl);

      var gAddBtn = el('button', 'small', 'Добавить');
      gAddBtn.type = 'submit';
      ed.appendChild(gAddBtn);

      ed.addEventListener('submit', function (ev) {
        ev.preventDefault();
        var u = gUrl.value.trim();
        if (!u) { return; }
        svcOpenState[grp.group] = true;
        postServiceTarget({ action: 'add', group: grp.group, url: u }, function () {
          gUrl.value = '';
        });
      });
      details.appendChild(ed);

      // Матрица подобранных альтернатив для этой группы (если запускалась)
      var mat = altMatrixByGroup[grp.group];
      if (mat && mat.rows) {
        var mBox = el('div', 'mon-matrix-box');
        var mHead = el('div', 'mon-matrix-head');
        var chainText = (mat.chain && mat.chain.length) ? mat.chain.join(' -> ') : (mat.current_now || '-');
        mHead.appendChild(el(
          'span',
          'hint',
          'Подбор замены (' + mat.checked_candidates + ' из ' + mat.total_candidates + ' проверено · текущий путь: ' + chainText + ')'
        ));
        var hideMatBtn = el('button', 'small', 'Скрыть');
        hideMatBtn.type = 'button';
        hideMatBtn.addEventListener('click', function () {
          delete altMatrixByGroup[grp.group];
          syncView(false);
        });
        mHead.appendChild(hideMatBtn);
        mBox.appendChild(mHead);

        var allCandNames = mat.rows.map(function (r) { return r.candidate; });
        var matStatusMeta = {
          full_ok: ['Все OK', 'mon-pill-ok'],
          partial: ['Частично', 'mon-pill-warn'],
          fail: ['Сбой', 'mon-pill-err'],
          unknown: ['Нет данных', 'mon-pill-muted']
        };
        if (!mat.rows.length) {
          mBox.appendChild(el('p', 'hint', 'Подходящих кандидатов для проверки не найдено.'));
        } else {
          mat.rows.forEach(function (r) {
            var rEl = el('div', 'mon-matrix-row');
            var info = el('div', 'mon-prob-meta');
            info.appendChild(el('div', 'node-name', r.candidate + (r.candidate === mat.current_now ? ' (текущий)' : '')));
            var cellsWrap = el('div', 'mon-matrix-cells');
            (r.cells || []).forEach(function (cell) {
              var host = cell.url;
              try { host = new URL(cell.url).hostname || cell.url; } catch (e) { /* ignore */ }
              var cCls = cell.status === 'ok' ? 'mon-pill-ok' : (cell.status === 'fail' ? 'mon-pill-err' : 'mon-pill-muted');
              var cTxt = host + (cell.status === 'ok' && cell.delay_ms ? (' ' + cell.delay_ms + ' мс') : (cell.status === 'fail' ? ' сбой' : ' ?'));
              cellsWrap.appendChild(el('span', 'mon-pill ' + cCls, cTxt));
            });
            info.appendChild(cellsWrap);
            rEl.appendChild(info);

            var rRight = el('div', 'mon-svc-target-right');
            var rm = matStatusMeta[r.status] || matStatusMeta.unknown;
            rRight.appendChild(el('span', 'mon-pill ' + rm[1], rm[0]));
            if (r.candidate !== mat.current_now) {
              var swBtn = el('button', 'small', 'Переключить');
              swBtn.type = 'button';
              swBtn.addEventListener('click', function () {
                openSwitchDialog(grp.group, mat.current_now, allCandNames, !!mat.can_verify_previous, r.candidate);
              });
              rRight.appendChild(swBtn);
            }
            rEl.appendChild(rRight);
            mBox.appendChild(rEl);
          });
        }
        details.appendChild(mBox);
      }

      list.appendChild(details);
    });
    c.appendChild(list);
    c.appendChild(svcEmptyFilter);

    function applySvcFilter() {
      var q = String(viewState.svcQuery || '').trim().toLowerCase();
      var f = viewState.svcFilter || 'all';
      var shown = 0;
      var rows = list.children;
      for (var i = 0; i < rows.length; i++) {
        var row = rows[i];
        var st = row.getAttribute('data-svc-st') || '';
        var hay = row.getAttribute('data-svc-hay') || '';
        var okF = f === 'all'
          || (f === 'fail' && (st === 'fail' || st === 'partial' || st === 'partial_unknown'))
          || (f === 'direct' && (st === 'direct' || st === 'reject'));
        var okQ = !q || hay.indexOf(q) >= 0;
        var vis = okF && okQ;
        row.hidden = !vis;
        if (vis) { shown++; }
      }
      svcEmptyFilter.hidden = shown > 0;
    }

    svcSearch.addEventListener('input', function () {
      viewState.svcQuery = svcSearch.value;
      applySvcFilter();
    });
    Object.keys(svcFilterMap).forEach(function (k) {
      svcFilterMap[k].addEventListener('click', function () {
        viewState.svcFilter = k;
        Object.keys(svcFilterMap).forEach(function (x) {
          svcFilterMap[x].className = 'small' + (x === k ? ' mon-btn-active' : '');
        });
        applySvcFilter();
      });
    });
    applySvcFilter();
    return c;
  }

  function fmtBytes(b) {
    if (b === null || b === undefined || !isFinite(b)) { return '-'; }
    var gb = b / (1024 * 1024 * 1024);
    if (gb >= 1024) { return (gb / 1024).toFixed(2) + ' ТБ'; }
    if (gb >= 1) { return gb.toFixed(1) + ' ГБ'; }
    return Math.round(b / (1024 * 1024)) + ' МБ';
  }

  function fmtDateShort(ts) {
    if (!ts) { return '-'; }
    var d = new Date(ts * 1000);
    function p(n) { return (n < 10 ? '0' : '') + n; }
    return p(d.getDate()) + '.' + p(d.getMonth() + 1) + '.' + d.getFullYear();
  }

  function renderSubscriptions() {
    var c = card();
    var subHead = el('div', 'mon-page-head');
    var subTitle = el('div', 'mon-page-title');
    subTitle.appendChild(el('h2', null, 'Подписки и квоты'));
    subTitle.appendChild(el('span', 'mon-page-count', String(subscriptionsData.length)));
    subHead.appendChild(subTitle);
    c.appendChild(subHead);
    if (!subscriptionsData.length) {
      c.appendChild(el('p', 'hint', 'Данных по HTTP-подпискам пока нет - они появятся после ближайшего цикла опроса воркера.'));
      return c;
    }

    var grid = el('div', 'mon-sub-grid');
    subscriptionsData.forEach(function (sub) {
      var box = el('div', 'mon-sub-card');
      var head = el('div', 'mon-head-row');
      var title = el('div', 'mon-title-row');
      title.appendChild(el('strong', null, sub.name));
      var status = subscriptionStatus(sub);
      title.appendChild(el('span', 'mon-pill ' + status.cls, status.label));
      head.appendChild(title);

      var openNodesBtn = el('button', 'small', 'Ноды');
      openNodesBtn.type = 'button';
      openNodesBtn.addEventListener('click', function () {
        viewState.provider = sub.name;
        goToTab('nodes');
      });
      head.appendChild(openNodesBtn);
      box.appendChild(head);

      var statsParts = [];
      if (typeof sub.avg_delay_ms === 'number' && sub.avg_delay_ms > 0) {
        statsParts.push('средний пинг ' + Math.round(sub.avg_delay_ms) + ' мс');
      }
      if (sub.archived_count > 0) {
        statsParts.push('в архиве: ' + sub.archived_count);
      }
      if (statsParts.length) {
        box.appendChild(el('div', 'hint', statsParts.join(' · ')));
      }

      if (sub.last_error) {
        box.appendChild(el('div', 'mon-sub-err', 'Ошибка API: ' + sub.last_error));
      }

      var q = sub.quota || { status: 'no_data' };
      if (q.status === 'ok') {
        var qMeta = [];
        if (q.total_bytes) {
          qMeta.push('Трафик: ' + fmtBytes(q.used_bytes) + ' / ' + fmtBytes(q.total_bytes) +
            (q.used_pct !== null && q.used_pct !== undefined ? (' (' + q.used_pct + '%)') : ''));
        }
        if (q.expire_ts) {
          var expired = q.expire_ts * 1000 < Date.now();
          qMeta.push(expired ? ('Истекла ' + fmtDateShort(q.expire_ts)) : ('Действует до ' + fmtDateShort(q.expire_ts)));
        }
        if (qMeta.length) {
          box.appendChild(el('div', 'hint', qMeta.join(' · ')));
        }
        if (typeof q.used_pct === 'number') {
          var bar = el('div', 'mon-quota-bar');
          var fill = el('div', 'mon-quota-fill' + (q.used_pct >= 90 ? ' err' : (q.used_pct >= 75 ? ' warn' : '')));
          fill.style.width = Math.min(100, Math.max(0, q.used_pct)) + '%';
          bar.appendChild(fill);
          box.appendChild(bar);
        }
      } else {
        box.appendChild(el('div', 'hint', 'Квота: нет данных от провайдера'));
      }

      if (sub.archived_count > 0 && sub.nodes && sub.nodes.length) {
        var archNodes = sub.nodes.filter(function (n) { return n.lifecycle === 'archived'; });
        if (archNodes.length) {
          var det = el('details');
          det.appendChild(el('summary', 'hint', 'Архивные ноды (' + archNodes.length + ')'));
          archNodes.slice(0, 20).forEach(function (an) {
            det.appendChild(el('div', 'hint', an.name + (an.node_type ? (' · ' + an.node_type) : '')));
          });
          box.appendChild(det);
        }
      }
      grid.appendChild(box);
    });
    c.appendChild(grid);
    return c;
  }

  function mountIncidentsTab() {
    var wrap = el('div', 'mon-inc-wrap');
    var c = card();
    var incHead = el('div', 'mon-page-head');
    var incTitle = el('div', 'mon-page-title');
    incTitle.appendChild(el('h2', null, 'Инциденты'));
    var incCountEl = el('span', 'mon-page-count', '');
    incTitle.appendChild(incCountEl);
    incHead.appendChild(incTitle);
    c.appendChild(incHead);

    var controls = el('div', 'mon-controls');
    var search = el('input', 'mon-search');
    search.type = 'search';
    search.placeholder = 'Поиск по объекту, причине или описанию';
    search.value = viewState.incQuery;
    search.addEventListener('input', function () {
      viewState.incQuery = search.value;
      updateIncList();
    });
    controls.appendChild(search);

    var stBtns = el('div', 'mon-status-btns');
    var stBtnMap = {};
    [['all', 'Все'], ['active', 'Активные'], ['resolved', 'Закрытые']].forEach(function (item) {
      var b = el('button', 'small', item[1]);
      b.type = 'button';
      b.addEventListener('click', function () {
        viewState.incStatus = item[0];
        updateIncButtons();
        updateIncList();
      });
      stBtnMap[item[0]] = b;
      stBtns.appendChild(b);
    });
    controls.appendChild(stBtns);

    var sevSel = el('select', 'mon-select');
    sevSel.setAttribute('aria-label', 'Важность инцидента');
    [['all', 'Любая важность'], ['crit', 'Критичные'], ['warn', 'Предупреждения']].forEach(function (item) {
      var o = el('option', null, item[1]);
      o.value = item[0];
      sevSel.appendChild(o);
    });
    sevSel.value = viewState.incSeverity;
    sevSel.addEventListener('change', function () {
      viewState.incSeverity = sevSel.value;
      updateIncList();
    });
    controls.appendChild(sevSel);
    c.appendChild(controls);

    var listSlot = el('div', 'mon-inc-slot');
    c.appendChild(listSlot);

    function updateIncButtons() {
      Object.keys(stBtnMap).forEach(function (k) {
        stBtnMap[k].className = 'small' + (viewState.incStatus === k ? ' mon-btn-active' : '');
      });
    }

    function updateIncList() {
      var activeCnt = incidentsData.filter(function (it) {
        return it.resolved_at_s === null || it.resolved_at_s === undefined;
      }).length;
      incCountEl.textContent = incidentsData.length + ' всего' + (activeCnt ? (' · ' + activeCnt + ' активных') : '');
      var filtered = filterIncidents(incidentsData, viewState);
      if (!filtered.length) {
        replaceChildren(listSlot, el('p', 'hint', incidentsData.length ? 'По выбранным фильтрам инцидентов нет.' : 'Подтверждённых инцидентов пока нет.'));
        return;
      }
      var list = el('div', 'mon-att-list');
      filtered.forEach(function (it) {
        var active = it.resolved_at_s === null || it.resolved_at_s === undefined;
        var row = el('div', 'mon-att-row' + (active ? ' is-warn' : ''));
        var main = el('div', 'mon-att-main');
        var dotCls = active ? (it.severity === 'crit' ? 'mon-dot-err' : 'mon-dot-warn') : 'mon-dot-ok';
        main.appendChild(el('span', 'mon-dot ' + dotCls));
        var info = el('div');
        info.appendChild(el('div', 'mon-att-title', it.summary || it.object_id || it.id));
        var metaParts = [];
        if (active) {
          var durS = it.started_at_s ? Math.max(0, Math.round(Date.now() / 1000 - it.started_at_s)) : null;
          metaParts.push('Начался ' + fmtTs(it.started_at_s));
          if (durS !== null) {
            metaParts.push('длится ' + (durS < 60 ? (durS + ' с') : (durS < 3600 ? (Math.round(durS / 60) + ' мин') : (Math.round(durS / 3600) + ' ч'))));
          }
        } else {
          metaParts.push(fmtTs(it.started_at_s) + ' -> ' + fmtTs(it.resolved_at_s));
          if (it.started_at_s && it.resolved_at_s && it.resolved_at_s >= it.started_at_s) {
            var spanS = Math.round(it.resolved_at_s - it.started_at_s);
            metaParts.push(spanS < 60 ? (spanS + ' с') : (Math.round(spanS / 60) + ' мин'));
          }
        }
        if (it.suppressed_count) {
          metaParts.push('+ ' + it.suppressed_count + ' связанных сбоев');
        }
        info.appendChild(el('div', 'mon-att-sub', metaParts.join(' · ')));
        main.appendChild(info);
        row.appendChild(main);
        row.appendChild(el('span', 'mon-pill ' + (active ? (it.severity === 'crit' ? 'mon-pill-err' : 'mon-pill-warn') : 'mon-pill-ok'), active ? 'Активен' : 'Закрыт'));
        list.appendChild(row);
      });
      replaceChildren(listSlot, list);
    }

    var state = {
      card: wrap,
      refresh: function () {
        updateIncButtons();
        updateIncList();
      }
    };
    wrap.appendChild(c);

    state.refresh();
    return state;
  }

  function mountHostCheckCard() {
    var hcCard = card();
    hcCard.appendChild(el('h3', null, 'Проверка хоста и подбор лучшей ноды'));
    hcCard.appendChild(el('p', 'hint', 'Проверяет доступность домена или URL через выбранную область маршрутов Mihomo и ранжирует ноды по задержке до хоста и стабильности.'));

    var form = el('form', 'hc-form');
    var rowMain = el('div', 'hc-row-main');

    var hostField = el('div', 'hc-field');
    var hostLbl = el('label', null, 'Домен или URL');
    hostLbl.htmlFor = 'mon-hc-host';
    var hostIn = el('input');
    hostIn.id = 'mon-hc-host';
    hostIn.type = 'text';
    hostIn.placeholder = 'tmdb.org или https://api.openai.com';
    hostField.appendChild(hostLbl);
    hostField.appendChild(hostIn);
    rowMain.appendChild(hostField);

    var scopeField = el('div', 'hc-field');
    var scopeLbl = el('label', null, 'Область проверки');
    scopeLbl.htmlFor = 'mon-hc-scope';
    var scopeSel = el('select');
    scopeSel.id = 'mon-hc-scope';
    [
      ['group', 'Группа из конфига'],
      ['fast', '⚡ Быстрый пул'],
      ['provider', 'Подписка'],
      ['all_alive', 'Все живые ноды'],
      ['node', 'Конкретная нода']
    ].forEach(function (it) {
      var o = el('option', null, it[1]);
      o.value = it[0];
      scopeSel.appendChild(o);
    });
    scopeField.appendChild(scopeLbl);
    scopeField.appendChild(scopeSel);
    rowMain.appendChild(scopeField);

    var targetField = el('div', 'hc-field');
    var targetLbl = el('label', null, 'Группа');
    targetLbl.htmlFor = 'mon-hc-target';
    var targetSel = el('select');
    targetSel.id = 'mon-hc-target';
    targetField.appendChild(targetLbl);
    targetField.appendChild(targetSel);
    rowMain.appendChild(targetField);

    var runBtn = el('button', 'submit', 'Подобрать ноду');
    runBtn.type = 'submit';
    rowMain.appendChild(runBtn);
    form.appendChild(rowMain);

    var rowOpts = el('div', 'hc-row-opts');
    var optsLeft = el('div', 'hc-opts-left');
    var directLbl = el('label', 'hc-check');
    var directChk = el('input');
    directChk.type = 'checkbox';
    directChk.checked = true;
    directLbl.appendChild(directChk);
    directLbl.appendChild(el('span', null, 'Сравнить с DIRECT (с роутера)'));
    optsLeft.appendChild(directLbl);

    var limitWrap = el('label', 'hc-limit');
    limitWrap.appendChild(el('span', null, 'Лимит нод:'));
    var limitSel = el('select');
    limitSel.setAttribute('aria-label', 'Лимит проверяемых нод');
    ['15', '30', '50'].forEach(function (v) {
      var o = el('option', null, v);
      o.value = v;
      if (v === '30') { o.selected = true; }
      limitSel.appendChild(o);
    });
    limitWrap.appendChild(limitSel);
    optsLeft.appendChild(limitWrap);
    rowOpts.appendChild(optsLeft);

    var exWrap = el('div', 'hc-examples');
    exWrap.appendChild(el('span', null, 'Примеры:'));
    ['tmdb.org', 'chat.deepseek.com', 'api.openai.com'].forEach(function (h) {
      var b = el('button', 'hc-ex-btn', h);
      b.type = 'button';
      b.addEventListener('click', function () {
        hostIn.value = h;
        hostIn.classList.remove('input-err');
        hcErr.hidden = true;
      });
      exWrap.appendChild(b);
    });
    rowOpts.appendChild(exWrap);
    form.appendChild(rowOpts);

    var hcErr = el('p', 'msg-err hc-form-err', '');
    hcErr.hidden = true;
    hcErr.setAttribute('role', 'alert');
    form.appendChild(hcErr);
    hcCard.appendChild(form);

    var resSlot = el('div', 'hc-res-slot');
    hcCard.appendChild(resSlot);

    var meta = { groups: [], providers: [], nodes: [], has_fast_pool: false };
    var lastState = null;
    var curFilter = 'all';

    function copyNodeName(name, btn) {
      function markCopied() {
        var orig = btn.textContent;
        btn.textContent = 'Скопировано';
        setTimeout(function () { if (alive()) { btn.textContent = orig; } }, 1400);
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(name).then(markCopied)['catch'](function () {});
      }
    }

    function populateTargets(preferVal) {
      var sc = scopeSel.value;
      var prev = preferVal !== undefined ? preferVal : targetSel.value;
      while (targetSel.firstChild) { targetSel.removeChild(targetSel.firstChild); }
      var items = [];
      if (sc === 'group') {
        targetField.hidden = false;
        targetLbl.textContent = 'Группа';
        items = (meta.groups || []).map(function (g) {
          return { value: g.name, label: g.name + ' (' + g.type + ')' };
        });
      } else if (sc === 'provider') {
        targetField.hidden = false;
        targetLbl.textContent = 'Подписка';
        items = (meta.providers || []).map(function (p) {
          return { value: p.name, label: p.name + ' (' + p.count + ' нод)' };
        });
      } else if (sc === 'node') {
        targetField.hidden = false;
        targetLbl.textContent = 'Нода';
        items = (meta.nodes || []).map(function (n) {
          return { value: n.name, label: n.name + (n.provider ? (' · ' + n.provider) : '') };
        });
      } else {
        targetField.hidden = true;
      }
      items.forEach(function (it) {
        var o = el('option', null, it.label);
        o.value = it.value;
        targetSel.appendChild(o);
      });
      if (prev && items.some(function (x) { return x.value === prev; })) {
        targetSel.value = prev;
      }
      limitWrap.hidden = (sc === 'node');
      runBtn.textContent = (sc === 'node') ? 'Проверить ноду' : 'Подобрать ноду';
    }

    scopeSel.addEventListener('change', function () { populateTargets(); });
    hostIn.addEventListener('input', function () {
      hostIn.classList.remove('input-err');
      hcErr.hidden = true;
    });

    function hostStatusMeta(code) {
      if (code === 'ok') { return ['Работает', 'mon-pill-ok']; }
      if (code === 'blocked') { return ['Не пускает хост', 'mon-pill-warn']; }
      if (code === 'dead') { return ['Нода не отвечает', 'mon-pill-err']; }
      return ['Нет данных', 'mon-pill-muted'];
    }

    function renderHostCheckState(st) {
      lastState = st;
      while (resSlot.firstChild) { resSlot.removeChild(resSlot.firstChild); }
      if (!st || (!st.running && !st.id)) {
        resSlot.appendChild(el('p', 'hint hc-empty-hint', 'Введите домен или URL, выберите область проверки и нажмите «Подобрать ноду». Проверка не меняет маршруты автоматически и не пишет временные файлы на USB.'));
        runBtn.disabled = false;
        return;
      }

      runBtn.disabled = !!st.running;

      if (st.running) {
        var prog = el('div', 'hc-progress');
        var top = el('div', 'hc-progress-top');
        var okCnt = (st.counts && st.counts.ok) || 0;
        var label = 'Проверяю ' + (st.host || st.url) +
          ' · проверено ' + (st.checked || 0) + ' из ' + (st.total || 0) +
          ' (подходят: ' + okCnt + ')' +
          ' · прошло ' + Math.round(st.elapsed_s || 0) + ' с';
        top.appendChild(el('span', null, label));
        var canBtn = el('button', 'small danger', 'Остановить');
        canBtn.type = 'button';
        canBtn.addEventListener('click', function () {
          canBtn.disabled = true;
          fetchJson('/api/v1/monitoring/host-check/cancel', { method: 'POST' })
            .then(function () { if (alive()) { pollHostCheck(); } })
            ['catch'](function () { canBtn.disabled = false; });
        });
        top.appendChild(canBtn);
        prog.appendChild(top);

        var bar = el('div', 'hc-bar');
        var pct = st.total ? Math.min(100, Math.round((st.checked || 0) * 100 / st.total)) : 0;
        var fill = el('div', 'hc-bar-fill');
        fill.style.width = pct + '%';
        bar.appendChild(fill);
        prog.appendChild(bar);
        if (st.current_candidate) {
          prog.appendChild(el('div', 'hint', 'Текущая проверка: ' + st.current_candidate));
        }
        resSlot.appendChild(prog);
      }

      if (st.error) {
        var errP = el('p', 'msg-err', 'Ошибка проверки: ' + st.error);
        errP.setAttribute('role', 'alert');
        resSlot.appendChild(errP);
      }

      var results = st.results || [];
      var counts = st.counts || { ok: 0, blocked: 0, dead: 0, unknown: 0 };
      var canSwitchGroup = !!(st.can_switch && st.scope === 'group' && st.target);
      var allCandNames = results.map(function (r) { return r.name; });

      if (!st.running || results.length || st.direct_result) {
        var summary = el('div', 'hc-summary');

        var bestBox = el('div', 'hc-box' + (st.best ? ' best' : ''));
        bestBox.appendChild(el('div', 'hc-box-lbl', 'Лучшая нода для ' + (st.host || st.url)));
        if (st.best) {
          bestBox.appendChild(el('div', 'hc-box-val', st.best.name));
          var bParts = ['Работает'];
          if (typeof st.best.delay_ms === 'number') { bParts.push(st.best.delay_ms + ' мс'); }
          if (typeof st.best.rating === 'number') { bParts.push('рейтинг ' + st.best.rating); }
          if (st.best.provider) { bParts.push(st.best.provider); }
          bestBox.appendChild(el('div', 'hc-box-sub', bParts.join(' · ')));
          var bAct = el('div', 'hc-box-act');
          if (canSwitchGroup) {
            var swBest = el('button', 'submit', 'Переключить ' + st.target);
            swBest.type = 'button';
            swBest.addEventListener('click', function () {
              openSwitchDialog(st.target, st.current_now, allCandNames, true, st.best.name);
            });
            bAct.appendChild(swBest);
          }
          var cpBest = el('button', 'small', 'Копировать');
          cpBest.type = 'button';
          cpBest.addEventListener('click', function () { copyNodeName(st.best.name, cpBest); });
          bAct.appendChild(cpBest);
          bestBox.appendChild(bAct);
        } else {
          bestBox.appendChild(el('div', 'hc-box-val', st.running ? 'Поиск…' : 'Подходящая нода не найдена'));
          bestBox.appendChild(el('div', 'hc-box-sub', st.running ? 'Ожидаем первый успешный ответ.' : 'Ни одна из проверенных нод не открыла хост.'));
        }
        summary.appendChild(bestBox);

        if (st.scope === 'group' || st.scope === 'fast') {
          var curBox = el('div', 'hc-box');
          var grpTitle = st.scope === 'fast' ? '⚡ Быстрый пул' : ('группы «' + st.target + '»');
          curBox.appendChild(el('div', 'hc-box-lbl', 'Текущий маршрут ' + grpTitle));
          var chainTxt = (st.group_chain && st.group_chain.length) ? st.group_chain.join(' -> ') : (st.current_now || '-');
          curBox.appendChild(el('div', 'hc-box-val', chainTxt));
          var curRow = results.filter(function (r) { return r.is_current; })[0];
          if (curRow) {
            var cSub = el('div', 'hc-box-sub');
            var cMeta = hostStatusMeta(curRow.status);
            cSub.appendChild(el('span', 'mon-pill ' + cMeta[1], cMeta[0]));
            if (typeof curRow.delay_ms === 'number') {
              cSub.appendChild(document.createTextNode(' · ' + curRow.delay_ms + ' мс'));
            } else if (typeof curRow.control_ms === 'number') {
              cSub.appendChild(document.createTextNode(' · контрольный тест ' + curRow.control_ms + ' мс (нода жива)'));
            }
            curBox.appendChild(cSub);
          } else {
            curBox.appendChild(el('div', 'hc-box-sub', 'Текущий выбор: ' + (st.current_now || '-')));
          }
          summary.appendChild(curBox);
        }

        if (st.compare_direct) {
          var dirBox = el('div', 'hc-box');
          dirBox.appendChild(el('div', 'hc-box-lbl', 'Сравнение с DIRECT (с роутера)'));
          var dr = st.direct_result;
          if (!dr) {
            dirBox.appendChild(el('div', 'hc-box-val', st.running ? 'Проверяется…' : '-'));
          } else {
            var dPill = dr.status === 'ok'
              ? ['Доступен напрямую', 'mon-pill-ok']
              : (dr.status === 'blocked' ? ['Отказ хоста', 'mon-pill-warn'] : ['Недоступен напрямую', 'mon-pill-err']);
            var dVal = el('div', 'hc-box-val');
            dVal.appendChild(el('span', 'mon-pill ' + dPill[1], dPill[0]));
            dirBox.appendChild(dVal);
            dirBox.appendChild(el('div', 'hc-box-sub', (dr.detail || '') + (typeof dr.delay_ms === 'number' ? (' · ' + dr.delay_ms + ' мс') : '')));
          }
          summary.appendChild(dirBox);
        }

        resSlot.appendChild(summary);
      }

      if (results.length) {
        var headBar = el('div', 'hc-res-head');
        var infoTxt = 'Проверено ' + (st.checked || results.length) + ' из ' + (st.total || results.length) +
          ' за ' + Math.round(st.elapsed_s || 0) + ' с · работают: ' + (counts.ok || 0) +
          ', не пускает: ' + (counts.blocked || 0) + ', сбой: ' + ((counts.dead || 0) + (counts.unknown || 0)) +
          (st.cancelled ? ' (остановлено)' : '');
        headBar.appendChild(el('div', 'hint', infoTxt));

        var fltWrap = el('div', 'hc-filters');
        [
          ['all', 'Все (' + results.length + ')'],
          ['ok', 'Работают (' + (counts.ok || 0) + ')'],
          ['blocked', 'Не пускает (' + (counts.blocked || 0) + ')'],
          ['dead', 'Сбой (' + ((counts.dead || 0) + (counts.unknown || 0)) + ')']
        ].forEach(function (f) {
          var fb = el('button', 'small' + (curFilter === f[0] ? ' mon-btn-active' : ''), f[1]);
          fb.type = 'button';
          fb.addEventListener('click', function () {
            curFilter = f[0];
            renderHostCheckState(lastState);
          });
          fltWrap.appendChild(fb);
        });
        headBar.appendChild(fltWrap);
        resSlot.appendChild(headBar);

        var shown = results.filter(function (r) {
          if (curFilter === 'all') { return true; }
          if (curFilter === 'dead') { return r.status === 'dead' || r.status === 'unknown'; }
          return r.status === curFilter;
        });

        var scWrap = el('div', 'table-scroll hc-table-wrap');
        scWrap.tabIndex = 0;
        var tbl = el('table', 'hc-table');
        var thead = el('thead');
        var htr = el('tr');
        [
          ['Нода', ''],
          ['Результат', ''],
          ['Задержка', 'col-num'],
          ['Рейтинг', 'col-num'],
          ['Детали', ''],
          ['Действие', 'col-num']
        ].forEach(function (h) {
          var th = el('th', h[1] || null, h[0]);
          th.setAttribute('scope', 'col');
          htr.appendChild(th);
        });
        thead.appendChild(htr);
        tbl.appendChild(thead);

        var tbody = el('tbody');
        if (!shown.length) {
          var etr = el('tr');
          var etd = el('td', 'hint', 'По выбранному фильтру нод нет.');
          etd.colSpan = 6;
          etr.appendChild(etd);
          tbody.appendChild(etr);
        } else {
          shown.forEach(function (r) {
            var tr = el('tr');
            var tdName = el('td');
            tdName.setAttribute('data-label', 'Нода');
            var nmMain = el('div', 'hc-node-main');
            nmMain.appendChild(el('span', null, r.name));
            if (r.is_best) { nmMain.appendChild(el('span', 'hc-tag-mini', 'Лучшая')); }
            if (r.is_current) { nmMain.appendChild(el('span', 'hc-tag-mini hc-tag-cur', 'Текущая')); }
            tdName.appendChild(nmMain);
            var subMeta = [r.provider, r.node_type].filter(Boolean).join(' · ');
            if (subMeta) { tdName.appendChild(el('div', 'node-provider', subMeta)); }
            tr.appendChild(tdName);

            var tdSt = el('td');
            tdSt.setAttribute('data-label', 'Результат');
            var sm = hostStatusMeta(r.status);
            tdSt.appendChild(el('span', 'mon-pill ' + sm[1], sm[0]));
            tr.appendChild(tdSt);

            var tdMs = el('td', 'col-num');
            tdMs.setAttribute('data-label', 'Задержка');
            tdMs.textContent = typeof r.delay_ms === 'number'
              ? (r.delay_ms + ' мс')
              : (typeof r.control_ms === 'number' ? (r.control_ms + ' мс (ctrl)') : '-');
            tr.appendChild(tdMs);

            var tdRat = el('td', 'col-num');
            tdRat.setAttribute('data-label', 'Рейтинг');
            tdRat.textContent = typeof r.rating === 'number' ? String(r.rating) : '-';
            tr.appendChild(tdRat);

            var tdDet = el('td');
            tdDet.setAttribute('data-label', 'Детали');
            tdDet.appendChild(el('span', 'hint', r.detail || '-'));
            tr.appendChild(tdDet);

            var tdAct = el('td', 'col-num');
            tdAct.setAttribute('data-label', 'Действие');
            if (r.status === 'ok' && canSwitchGroup && !r.is_current) {
              var swB = el('button', 'small', 'Переключить');
              swB.type = 'button';
              swB.addEventListener('click', function () {
                openSwitchDialog(st.target, st.current_now, allCandNames, true, r.name);
              });
              tdAct.appendChild(swB);
            } else {
              var cpB = el('button', 'small', 'Копировать');
              cpB.type = 'button';
              cpB.addEventListener('click', function () { copyNodeName(r.name, cpB); });
              tdAct.appendChild(cpB);
            }
            tr.appendChild(tdAct);
            tbody.appendChild(tr);
          });
        }
        tbl.appendChild(tbody);
        scWrap.appendChild(tbl);
        resSlot.appendChild(scWrap);
      }
    }

    function pollHostCheck() {
      if (hcPollTimer) { clearTimeout(hcPollTimer); hcPollTimer = null; }
      fetchJson('/api/v1/monitoring/host-check').then(function (st) {
        if (!alive()) { return; }
        renderHostCheckState(st);
        if (st && st.running) {
          hcPollTimer = setTimeout(pollHostCheck, 1000);
        }
      })['catch'](function () {
        if (alive()) { renderHostCheckState(lastState); }
      });
    }

    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      var h = hostIn.value.trim();
      hcErr.hidden = true;
      hostIn.classList.remove('input-err');
      if (!h) {
        hostIn.classList.add('input-err');
        hcErr.textContent = 'Укажите домен или URL для проверки.';
        hcErr.hidden = false;
        hostIn.focus();
        return;
      }
      var sc = scopeSel.value;
      var tgt = targetField.hidden ? '' : targetSel.value;
      if (!targetField.hidden && !tgt) {
        hcErr.textContent = 'Выберите цель в выбранной области проверки.';
        hcErr.hidden = false;
        return;
      }
      runBtn.disabled = true;
      curFilter = 'all';
      fetchJson('/api/v1/monitoring/host-check/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          host: h,
          scope: sc,
          target: tgt,
          limit: Number(limitSel.value) || 30,
          compare_direct: !!directChk.checked
        })
      }).then(function (resp) {
        if (!alive()) { return; }
        if (resp && resp.state) { renderHostCheckState(resp.state); }
        pollHostCheck();
      })['catch'](function (err) {
        runBtn.disabled = false;
        if (alive()) {
          hcErr.textContent = 'Не удалось запустить проверку: ' + (err && err.message ? err.message : err);
          hcErr.hidden = false;
        }
      });
    });

    populateTargets();
    renderHostCheckState(null);
    fetchJson('/api/v1/monitoring/host-check/meta').then(function (m) {
      if (!alive() || !m) { return; }
      meta = m;
      populateTargets(lastState && lastState.scope === scopeSel.value ? lastState.target : undefined);
    })['catch'](function () {});
    fetchJson('/api/v1/monitoring/host-check').then(function (st) {
      if (!alive() || !st) { return; }
      if (st.host && !hostIn.value) { hostIn.value = st.host; }
      if (st.scope) { scopeSel.value = st.scope; populateTargets(st.target); }
      renderHostCheckState(st);
      if (st.running) { hcPollTimer = setTimeout(pollHostCheck, 1000); }
    })['catch'](function () {});

    return hcCard;
  }

  function mountRadarCard(onFillHostCheck) {
    var rCard = card();
    rCard.classList.add('radar-card');

    var radarState = readings.radarSnap || null;
    var openPickerDomain = null;
    var busyRadar = false;
    var localNotice = '';

    function getDraftQueue() {
      if (!Array.isArray(readings.radarDraftQueue)) {
        readings.radarDraftQueue = [];
      }
      return readings.radarDraftQueue;
    }

    function findDraftEntry(baseDomain) {
      var q = getDraftQueue();
      for (var i = 0; i < q.length; i++) {
        if (q[i].base_domain === baseDomain) { return q[i]; }
      }
      return null;
    }

    function upsertDraftEntry(entry) {
      var q = getDraftQueue();
      for (var i = 0; i < q.length; i++) {
        if (q[i].base_domain === entry.base_domain) {
          q[i] = entry;
          return;
        }
      }
      q.push(entry);
    }

    function triggerLabel(f) {
      var kind = f.trigger_kind || 'dial_error';
      if (kind === 'tls_freeze') { return 'Зависание TLS после рукопожатия (' + (f.trigger_detail || '0 Б в ответе') + ')'; }
      if (kind === 'mixed') { return 'Ошибки подключения и зависания TLS (' + (f.trigger_detail || 'сбой') + ')'; }
      return 'Ошибки dial DIRECT (' + (f.trigger_detail || 'таймаут') + ')';
    }

    function renderCard(anchorDomain) {
      var prevScrollY = typeof window !== 'undefined' ? (window.scrollY || 0) : 0;
      var prevScrollX = typeof window !== 'undefined' ? (window.scrollX || 0) : 0;
      var prevTop = null;
      if (anchorDomain && rCard.querySelectorAll) {
        var prevItems = rCard.querySelectorAll('.radar-item[data-radar-domain]');
        for (var pi = 0; pi < prevItems.length; pi++) {
          if (prevItems[pi].getAttribute('data-radar-domain') === anchorDomain) {
            prevTop = prevItems[pi].getBoundingClientRect().top;
            break;
          }
        }
      }
      var frag = document.createDocumentFragment();

      var st = radarState || {
        enabled: radarEnabled,
        min_failures: 3,
        window_s: 180,
        ignored: [],
        findings: [],
        services: [],
        new_count: radarNewCount
      };
      var findings = Array.isArray(st.findings) ? st.findings : [];
      var ignored = Array.isArray(st.ignored) ? st.ignored : [];
      var services = Array.isArray(st.services) ? st.services : [];
      var draftQ = getDraftQueue();

      var head = el('div', 'radar-card-head');
      var hLeft = el('div');
      var hTitle = el('div', 'radar-head-title');
      hTitle.appendChild(el('h2', null, 'Радар недоступных адресов'));
      var minWin = Math.max(1, Math.round((st.window_s || 180) / 60));
      hTitle.appendChild(el(
        'span',
        'mon-pill ' + (st.enabled ? 'mon-pill-ok' : 'mon-pill-muted'),
        st.enabled ? ('Активен · ' + (st.min_failures || 3) + ' сбоя / ' + minWin + ' мин') : 'Выключен'
      ));
      hLeft.appendChild(hTitle);
      hLeft.appendChild(el('p', 'hint', 'Находит сайты, которые не открываются напрямую, и подбирает для них обход без автоправки конфига.'));
      head.appendChild(hLeft);

      var hActions = el('div', 'radar-head-actions');
      if (st.enabled && findings.length) {
        var clearAllBtn = el('button', 'small ghost', 'Очистить всё');
        clearAllBtn.type = 'button';
        clearAllBtn.disabled = busyRadar;
        clearAllBtn.addEventListener('click', function () {
          postDismiss({ action: 'clear_all' });
        });
        hActions.appendChild(clearAllBtn);
      }
      var cfgLink = el('a', 'small', 'Настройки');
      cfgLink.href = '/settings/monitoring';
      cfgLink.setAttribute('data-link', '');
      hActions.appendChild(cfgLink);
      head.appendChild(hActions);
      frag.appendChild(head);

      if (localNotice) {
        frag.appendChild(el('p', 'hint radar-local-msg', localNotice));
      }

      if (st.enabled && draftQ.length) {
        var dBar = el('div', 'draft-bar');
        var dTxt = el('span');
        dTxt.appendChild(document.createTextNode('В черновик «Конфиг -> Конструктор» передано правил: '));
        dTxt.appendChild(el('strong', null, String(draftQ.length)));
        dTxt.appendChild(document.createTextNode('. Mihomo не перезапускается, пока вы не нажмёте «Проверить и применить».'));
        dBar.appendChild(dTxt);
        var openC = el('a', 'submit', 'Открыть Конструктор и применить');
        openC.href = '/config';
        openC.setAttribute('data-link', '');
        dBar.appendChild(openC);
        frag.appendChild(dBar);
      }

      // Блок Этапа Б: временный автообход на лету (mst_auto_bypass)
      if (st.enabled) {
        var ab = st.auto_bypass || { enabled: false, ttl_h: 24, provider_ready: false, active_count: 0, max_entries: 50, entries: [] };
        var abEntries = Array.isArray(ab.entries) ? ab.entries : [];

        function fmtRem(sec) {
          var s = Math.max(0, Math.floor(Number(sec || 0)));
          if (s < 60) { return 'осталось < 1 мин'; }
          var m = Math.floor(s / 60);
          if (m < 60) { return 'осталось ' + m + ' мин'; }
          return 'осталось ' + Math.floor(m / 60) + ' ч ' + (m % 60) + ' мин';
        }

        if (!ab.provider_ready) {
          var abWarn = el('div', 'ab-panel is-warn');
          var wHead = el('div', 'ab-head');
          var wLeft = el('div');
          var wTitle = el('div', 'ab-title');
          wTitle.appendChild(el('strong', null, 'Временный автообход ожидает обновления конфига'));
          wTitle.appendChild(el('span', 'mon-pill mon-pill-warn', 'Нет правила mst_auto_bypass'));
          wLeft.appendChild(wTitle);
          wLeft.appendChild(el('p', 'hint', 'В текущем config.yaml ещё нет провайдера правил mst_auto_bypass (схема 17). Примените новую схему в «Система -> Обновления» или пересоберите конфиг в Конструкторе, чтобы включить горячий автообход.'));
          wHead.appendChild(wLeft);
          var wActs = el('div', 'ab-actions');
          var updLink = el('a', 'small primary-soft', 'Открыть Обновления');
          updLink.href = '/updates';
          updLink.setAttribute('data-link', '');
          wActs.appendChild(updLink);
          wHead.appendChild(wActs);
          abWarn.appendChild(wHead);
          frag.appendChild(abWarn);
        } else if (!ab.enabled) {
          var abOff = el('div', 'ab-panel is-off');
          var oHead = el('div', 'ab-head');
          var oLeft = el('div');
          var oTitle = el('div', 'ab-title');
          oTitle.appendChild(el('strong', null, 'Временный автообход на лету выключен'));
          oTitle.appendChild(el('span', 'mon-pill mon-pill-muted', 'Только рекомендации (Этап А)'));
          oLeft.appendChild(oTitle);
          oLeft.appendChild(el('p', 'hint', 'Радар показывает находки ниже, но сам не добавляет домены в mst_auto_bypass. Включите автообход, чтобы новые заблокированные сайты открывались сами на ' + (ab.ttl_h || 24) + ' ч.'));
          oHead.appendChild(oLeft);
          var oActs = el('div', 'ab-actions');
          var enAbBtn = el('button', 'small primary-soft', 'Включить на ' + (ab.ttl_h || 24) + ' ч');
          enAbBtn.type = 'button';
          enAbBtn.disabled = busyRadar;
          enAbBtn.addEventListener('click', function () {
            postConfig({ auto_bypass_enabled: true });
          });
          oActs.appendChild(enAbBtn);
          oHead.appendChild(oActs);
          abOff.appendChild(oHead);
          frag.appendChild(abOff);
        } else {
          var abOn = el('div', 'ab-panel');
          var aHead = el('div', 'ab-head');
          var aLeft = el('div');
          var aTitle = el('div', 'ab-title');
          aTitle.appendChild(el('strong', null, 'Временный автообход на лету (mst_auto_bypass)'));
          aTitle.appendChild(el('span', 'mon-pill mon-pill-ok', 'Активен · TTL ' + (ab.ttl_h || 24) + ' ч · ' + abEntries.length + ' / ' + (ab.max_entries || 50)));
          aLeft.appendChild(aTitle);
          aLeft.appendChild(el('p', 'hint', 'Новые домены из MATCH -> DIRECT с вердиктом «общий обход» сразу добавляются в mst-auto-bypass.txt и обновляются в Mihomo без рестарта.'));
          aHead.appendChild(aLeft);
          if (abEntries.length) {
            var aActs = el('div', 'ab-actions');
            var clrAbBtn = el('button', 'small danger', 'Очистить автообход');
            clrAbBtn.type = 'button';
            clrAbBtn.disabled = busyRadar;
            clrAbBtn.addEventListener('click', function () {
              postAutoBypass({ action: 'clear' });
            });
            aActs.appendChild(clrAbBtn);
            aHead.appendChild(aActs);
          }
          abOn.appendChild(aHead);

          if (!abEntries.length) {
            abOn.appendChild(el('p', 'hint', 'Активных временных правил сейчас нет. Новые подтверждённые сайты появятся здесь автоматически.'));
          } else {
            var abList = el('div', 'ab-list');
            abEntries.forEach(function (entry) {
              var edom = entry.base_domain || '';
              var esample = entry.sample_host || edom;
              var egroup = entry.group || 'Заблок. сервисы';
              var row = el('div', 'ab-row');
              var rLeft = el('div', 'ab-row-left');
              var dLine = el('div', 'ab-dom-line');
              dLine.appendChild(el('span', 'ab-dom', '+.' + edom));
              dLine.appendChild(el('span', 'mon-pill mon-pill-ok', egroup + (entry.delay_ms ? (' · ' + entry.delay_ms + ' мс') : '')));
              dLine.appendChild(el('span', 'mon-pill mon-pill-muted', fmtRem(entry.remaining_s)));
              rLeft.appendChild(dLine);
              var mLine = el('div', 'ab-meta');
              mLine.appendChild(document.createTextNode('Обновлено в Mihomo без рестарта · проверен хост '));
              mLine.appendChild(el('code', null, esample));
              rLeft.appendChild(mLine);
              row.appendChild(rLeft);

              var rActs = el('div', 'ab-row-acts');
              var pinBtn = el('button', 'small primary-soft', 'Закрепить в Конструкторе');
              pinBtn.type = 'button';
              pinBtn.addEventListener('click', function () {
                upsertDraftEntry({
                  kind: 'user_rule',
                  base_domain: edom,
                  sample_host: esample,
                  group: egroup,
                  label: 'DOMAIN-SUFFIX,' + edom + ',' + egroup
                });
                localNotice = 'Домен ' + edom + ' передан в черновик Конструктора для постоянного закрепления.';
                renderCard();
              });
              rActs.appendChild(pinBtn);

              var rmBtn = el('button', 'small ghost', 'Убрать');
              rmBtn.type = 'button';
              rmBtn.disabled = busyRadar;
              rmBtn.addEventListener('click', function () {
                postAutoBypass({ action: 'remove', domain: edom });
              });
              rActs.appendChild(rmBtn);
              row.appendChild(rActs);
              abList.appendChild(row);
            });
            abOn.appendChild(abList);
          }
          frag.appendChild(abOn);
        }
      }

      if (!st.enabled) {
        var offBox = el('div', 'radar-empty');
        offBox.appendChild(el('strong', null, 'Фоновый радар новых адресов выключен'));
        offBox.appendChild(el('p', 'hint', 'Включите радар, чтобы воркер сам замечал новые сайты, которые не открываются напрямую несколько раз подряд, и заранее подбирал для них обход или рабочую ноду.'));
        var enBtn = el('button', 'submit', 'Включить радар');
        enBtn.type = 'button';
        enBtn.disabled = busyRadar;
        enBtn.addEventListener('click', function () {
          postConfig({ enabled: true });
        });
        offBox.appendChild(enBtn);
        frag.appendChild(offBox);
      } else if (!findings.length) {
        var qBox = el('div', 'radar-empty');
        qBox.appendChild(el('strong', null, 'Новых проблемных адресов не обнаружено'));
        qBox.appendChild(el('p', 'hint', 'Радар слушает ошибки Match -> DIRECT в фоне (0 записей на USB). Локальные зоны, .ru/.рф и уже добавленные в конфиг правила отсекаются автоматически.'));
        frag.appendChild(qBox);
      } else {
        var list = el('div', 'radar-list');
        findings.forEach(function (f) {
          var base = f.base_domain || '';
          var sample = f.sample_host || base;
          var drafted = findDraftEntry(base);
          var art = el('article', 'radar-item' + (drafted ? ' is-drafted' : '') + (f.verdict === 'unresolved' ? ' is-unresolved' : ''));
          art.setAttribute('data-radar-domain', base);

          var top = el('div', 'radar-top');
          var domWrap = el('div', 'radar-domain-wrap');
          var domLine = el('div', 'radar-domain-line');
          domLine.appendChild(el('span', 'radar-domain', base));
          if (drafted) {
            domLine.appendChild(el('span', 'mon-pill mon-pill-ok', 'В черновике: ' + drafted.label));
          } else if (f.verdict === 'group_ok') {
            domLine.appendChild(el('span', 'mon-pill mon-pill-ok', 'Открывается через общий обход' + (f.delay_ms ? (' · ' + f.delay_ms + ' мс') : '')));
          } else if (f.verdict === 'node_ok') {
            domLine.appendChild(el('span', 'mon-pill mon-pill-warn', 'Нужна конкретная нода' + (f.delay_ms ? (' · ' + f.delay_ms + ' мс') : '')));
          } else {
            domLine.appendChild(el('span', 'mon-pill mon-pill-muted', 'Сервер не отвечает и через прокси'));
          }
          domWrap.appendChild(domLine);

          var subH = el('span', 'radar-subhost');
          if (f.source_group) {
            subH.appendChild(document.createTextNode('группа '));
            subH.appendChild(el('strong', null, '«' + f.source_group + '»'));
            subH.appendChild(document.createTextNode(' сейчас направлена в DIRECT · хост '));
            subH.appendChild(el('code', null, sample));
          } else if (sample && sample !== base) {
            subH.appendChild(document.createTextNode('замечен хост '));
            subH.appendChild(el('code', null, sample));
            subH.appendChild(document.createTextNode(' -> правило на '));
            subH.appendChild(el('code', null, 'DOMAIN-SUFFIX,' + base));
          } else {
            subH.appendChild(document.createTextNode('правило на '));
            subH.appendChild(el('code', null, 'DOMAIN-SUFFIX,' + base));
          }
          domWrap.appendChild(subH);
          top.appendChild(domWrap);
          if (f.last_seen_ts) {
            top.appendChild(el('span', 'hint', fmtAge((Date.now() / 1000) - f.last_seen_ts)));
          }
          art.appendChild(top);

          var metaRow = el('div', 'radar-meta');
          var fCntSpan = el('span');
          fCntSpan.appendChild(document.createTextNode('Сбоев подряд: '));
          fCntSpan.appendChild(el('strong', null, String(f.fail_count || 0)));
          metaRow.appendChild(fCntSpan);
          metaRow.appendChild(el('span', null, 'Причина: ' + triggerLabel(f)));
          art.appendChild(metaRow);

          var vGrid = el('div', 'radar-verdict-grid');
          var vDir = el('div', 'radar-vbox');
          vDir.appendChild(el('div', 'radar-vlbl', 'Напрямую (DIRECT с роутера)'));
          var vDirVal = el('div', 'radar-vval');
          vDirVal.appendChild(el('span', 'mon-pill mon-pill-err', 'Недоступен'));
          vDir.appendChild(vDirVal);
          vDir.appendChild(el('div', 'radar-vsub', f.direct_detail || 'Таймаут или ошибка сети'));
          vGrid.appendChild(vDir);

          var vRight = el('div', 'radar-vbox' + (f.verdict === 'group_ok' ? ' good' : (f.verdict === 'node_ok' ? ' warn' : '')));
          if (f.verdict === 'group_ok') {
            vRight.appendChild(el('div', 'radar-vlbl', 'Подобранный маршрут'));
            var rv1 = el('div', 'radar-vval');
            rv1.appendChild(el('span', null, 'Группа «' + (f.recommended_group || 'Заблок. сервисы') + '»'));
            if (f.delay_ms) { rv1.appendChild(el('span', 'mon-pill mon-pill-ok', f.delay_ms + ' мс')); }
            vRight.appendChild(rv1);
            var viaChain = Array.isArray(f.route_chain) && f.route_chain.length ? (f.route_chain.join(' -> ') + ' · ') : '';
            vRight.appendChild(el('div', 'radar-vsub', viaChain + (f.probe_note || '')));
          } else if (f.verdict === 'node_ok') {
            vRight.appendChild(el('div', 'radar-vlbl', 'Подобранная нода (общий пул получил отказ)'));
            var rv2 = el('div', 'radar-vval');
            rv2.appendChild(el('span', null, f.best_node || '-'));
            if (f.delay_ms) { rv2.appendChild(el('span', 'mon-pill mon-pill-ok', f.delay_ms + ' мс')); }
            vRight.appendChild(rv2);
            var provInfo = (f.best_provider ? f.best_provider : 'своя нода') + (f.best_rating != null ? (' · рейтинг ' + f.best_rating) : '');
            vRight.appendChild(el('div', 'radar-vsub', provInfo + (f.probe_note ? (' · ' + f.probe_note) : '')));
          } else {
            vRight.appendChild(el('div', 'radar-vlbl', 'Проверка через прокси'));
            var rv3 = el('div', 'radar-vval');
            rv3.appendChild(el('span', null, 'Ответа нет'));
            vRight.appendChild(rv3);
            vRight.appendChild(el('div', 'radar-vsub', f.probe_note || 'Не ответил ни напрямую, ни через проверенные ноды.'));
          }
          vGrid.appendChild(vRight);
          art.appendChild(vGrid);

          if (openPickerDomain === base) {
            var picker = el('div', 'svc-picker');
            var sSel = el('select');
            sSel.setAttribute('aria-label', 'Выберите сервис Конструктора');
            services.forEach(function (sname) {
              var opt = el('option', null, sname);
              opt.value = sname;
              sSel.appendChild(opt);
            });
            var newOpt = el('option', null, 'Новый сервис в «Прочее»');
            newOpt.value = '__NEW_OTHER__';
            sSel.appendChild(newOpt);
            picker.appendChild(sSel);

            var okSvc = el('button', 'small primary-soft', 'В черновик');
            okSvc.type = 'button';
            okSvc.addEventListener('click', function () {
              var picked = sSel.value;
              if (picked === '__NEW_OTHER__') {
                upsertDraftEntry({
                  kind: 'new_service',
                  base_domain: base,
                  sample_host: sample,
                  label: 'Новый сервис «' + base + '»'
                });
              } else {
                upsertDraftEntry({
                  kind: 'service',
                  base_domain: base,
                  sample_host: sample,
                  service: picked,
                  label: 'Сервис «' + picked + '»'
                });
              }
              openPickerDomain = null;
              localNotice = 'Домен ' + base + ' добавлен в черновик Конструктора.';
              renderCard(base);
            });
            picker.appendChild(okSvc);

            var cancelSvc = el('button', 'small ghost', 'Отмена');
            cancelSvc.type = 'button';
            cancelSvc.addEventListener('click', function () {
              openPickerDomain = null;
              renderCard(base);
            });
            picker.appendChild(cancelSvc);
            art.appendChild(picker);
          }

          var acts = el('div', 'radar-actions');
          var actMain = el('div', 'radar-act-main');
          var targetGroup = f.recommended_group || 'Заблок. сервисы';

          function addBypassBtn(cls, label) {
            var b = el('button', cls, label);
            b.type = 'button';
            b.addEventListener('click', function () {
              upsertDraftEntry({
                kind: 'user_rule',
                base_domain: base,
                sample_host: sample,
                group: targetGroup,
                label: 'DOMAIN-SUFFIX,' + base + ',' + targetGroup
              });
              openPickerDomain = null;
              localNotice = 'Добавлено в черновик Конструктора: DOMAIN-SUFFIX,' + base + ',' + targetGroup;
              renderCard(base);
            });
            return b;
          }

          function openSvcBtn(cls, label) {
            var b = el('button', cls, label);
            b.type = 'button';
            b.addEventListener('click', function () {
              openPickerDomain = (openPickerDomain === base) ? null : base;
              renderCard(base);
            });
            return b;
          }

          if (f.verdict === 'group_ok') {
            actMain.appendChild(addBypassBtn('submit', drafted ? 'Обновить в черновике обхода' : '+ В общий обход'));
            actMain.appendChild(openSvcBtn('small', 'В сервис...'));
          } else if (f.verdict === 'node_ok') {
            actMain.appendChild(openSvcBtn('submit', '+ В сервис Конструктора...'));
            actMain.appendChild(addBypassBtn('small', 'В общий обход'));
          } else {
            var rcBtn = el('button', 'small', 'Перепроверить');
            rcBtn.type = 'button';
            rcBtn.disabled = busyRadar;
            rcBtn.addEventListener('click', function () {
              postRecheck(sample);
            });
            actMain.appendChild(rcBtn);
          }
          acts.appendChild(actMain);

          var actSec = el('div', 'radar-act-sec');
          var toHc = el('button', 'small ghost', 'В проверку хоста');
          toHc.type = 'button';
          toHc.addEventListener('click', function () {
            if (onFillHostCheck) { onFillHostCheck(sample); }
          });
          actSec.appendChild(toHc);

          var dismBtn = el('button', 'small ghost', 'Убрать');
          dismBtn.type = 'button';
          dismBtn.disabled = busyRadar;
          dismBtn.title = 'Убрать запись из списка без добавления в игнор';
          dismBtn.addEventListener('click', function () {
            postDismiss({ action: 'dismiss', domain: base });
          });
          actSec.appendChild(dismBtn);

          var ignBtn = el('button', 'small ghost', 'Игнорировать');
          ignBtn.type = 'button';
          ignBtn.disabled = busyRadar;
          ignBtn.addEventListener('click', function () {
            postDismiss({ action: 'ignore', domain: base });
          });
          actSec.appendChild(ignBtn);
          acts.appendChild(actSec);
          art.appendChild(acts);
          list.appendChild(art);
        });
        frag.appendChild(list);
      }

      if (ignored.length) {
        var det = el('details', 'radar-ignored');
        det.appendChild(el('summary', null, 'Игнорируемые домены (' + ignored.length + ') - нажмите, чтобы показать'));
        var chips = el('div', 'ignored-chips');
        ignored.forEach(function (dom) {
          var chip = el('span', 'ign-chip');
          chip.appendChild(el('span', null, dom));
          var xBtn = el('button', null, '✕');
          xBtn.type = 'button';
          xBtn.title = 'Вернуть под наблюдение';
          xBtn.setAttribute('aria-label', 'Убрать ' + dom + ' из игнорируемых');
          xBtn.disabled = busyRadar;
          xBtn.addEventListener('click', function () {
            postDismiss({ action: 'unignore', domain: dom });
          });
          chip.appendChild(xBtn);
          chips.appendChild(chip);
        });
        det.appendChild(chips);
        frag.appendChild(det);
      }

      if (typeof rCard.replaceChildren === 'function') {
        rCard.replaceChildren(frag);
      } else {
        while (rCard.firstChild) { rCard.removeChild(rCard.firstChild); }
        rCard.appendChild(frag);
      }

      if (typeof window !== 'undefined') {
        if (anchorDomain && prevTop !== null && rCard.querySelectorAll) {
          var nextItems = rCard.querySelectorAll('.radar-item[data-radar-domain]');
          for (var ni = 0; ni < nextItems.length; ni++) {
            if (nextItems[ni].getAttribute('data-radar-domain') === anchorDomain) {
              var delta = nextItems[ni].getBoundingClientRect().top - prevTop;
              if (Math.abs(delta) > 0.5) {
                window.scrollBy(0, delta);
              }
              return;
            }
          }
        }
        if (Math.abs((window.scrollY || 0) - prevScrollY) > 1) {
          window.scrollTo(prevScrollX, prevScrollY);
        }
      }
    }

    function applyRadarPayload(data, forceRender) {
      if (!data || typeof data !== 'object') { return; }
      radarState = data;
      readings.radarSnap = data;
      radarEnabled = !!data.enabled;
      radarNewCount = Number(data.new_count || 0);
      syncRadarNavBadge();
      radarNewDomains = (data.findings || [])
        .filter(function (f) { return f && (f.verdict === 'group_ok' || f.verdict === 'node_ok'); })
        .map(function (f) { return f.base_domain; })
        .slice(0, 5);
      if (!forceRender) {
        if (openPickerDomain !== null) { return; }
        var ae = typeof document !== 'undefined' ? document.activeElement : null;
        if (ae && rCard.contains(ae) && (ae.tagName === 'SELECT' || ae.tagName === 'INPUT')) {
          return;
        }
      }
      renderCard();
    }

    function loadRadar() {
      fetchJson('/api/v1/monitoring/radar').then(function (data) {
        if (!alive()) { return; }
        applyRadarPayload(data);
      })['catch'](function () {});
    }

    function postConfig(payload) {
      if (busyRadar) { return; }
      busyRadar = true;
      renderCard();
      fetchJson('/api/v1/monitoring/radar/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      }).then(function (resp) {
        busyRadar = false;
        if (!alive()) { return; }
        if (Object.prototype.hasOwnProperty.call(payload, 'auto_bypass_enabled') && !Object.prototype.hasOwnProperty.call(payload, 'enabled')) {
          localNotice = payload.auto_bypass_enabled ? 'Временный автообход включён.' : 'Временный автообход выключен и очищен.';
        } else {
          localNotice = payload.enabled ? 'Радар включён и начнёт отслеживать новые сбои в памяти.' : 'Радар выключен.';
        }
        if (resp && resp.radar) { applyRadarPayload(resp.radar, true); }
        else { loadRadar(); }
      })['catch'](function (err) {
        busyRadar = false;
        if (alive()) { showNotice('Не удалось обновить настройки радара: ' + (err && err.message ? err.message : err)); renderCard(); }
      });
    }

    function postAutoBypass(payload) {
      if (busyRadar) { return; }
      busyRadar = true;
      renderCard();
      fetchJson('/api/v1/monitoring/radar/auto-bypass', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      }).then(function (resp) {
        busyRadar = false;
        if (!alive()) { return; }
        if (payload.action === 'clear') { localNotice = 'Все временные правила автообхода очищены в Mihomo.'; }
        else if (payload.action === 'remove') { localNotice = 'Домен ' + payload.domain + ' убран из автообхода и обновлён в Mihomo.'; }
        else { localNotice = 'Автообход обновлён.'; }
        if (resp && resp.radar) { applyRadarPayload(resp.radar, true); }
        else { loadRadar(); }
      })['catch'](function (err) {
        busyRadar = false;
        if (alive()) { showNotice('Ошибка автообхода: ' + (err && err.message ? err.message : err)); renderCard(); }
      });
    }

    function postDismiss(payload) {
      if (busyRadar) { return; }
      busyRadar = true;
      renderCard();
      fetchJson('/api/v1/monitoring/radar/dismiss', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      }).then(function (resp) {
        busyRadar = false;
        if (!alive()) { return; }
        if (payload.action === 'ignore') { localNotice = 'Домен ' + payload.domain + ' добавлен в игнорируемые.'; }
        else if (payload.action === 'unignore') { localNotice = 'Домен ' + payload.domain + ' убран из игнорируемых.'; }
        else if (payload.action === 'clear') { localNotice = 'Разобранные и недоступные записи очищены.'; }
        if (resp && resp.radar) { applyRadarPayload(resp.radar, true); }
        else { loadRadar(); }
      })['catch'](function (err) {
        busyRadar = false;
        if (alive()) { showNotice('Ошибка действия радара: ' + (err && err.message ? err.message : err)); renderCard(); }
      });
    }

    function postRecheck(sampleHost) {
      if (busyRadar) { return; }
      busyRadar = true;
      renderCard();
      fetchJson('/api/v1/monitoring/radar/recheck', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sample_host: sampleHost })
      }).then(function () {
        busyRadar = false;
        if (!alive()) { return; }
        localNotice = 'Хост ' + sampleHost + ' поставлен в очередь перепроверки воркера.';
        renderCard();
      })['catch'](function (err) {
        busyRadar = false;
        if (alive()) { showNotice('Не удалось поставить на перепроверку: ' + (err && err.message ? err.message : err)); renderCard(); }
      });
    }

    renderCard();
    loadRadar();
    return { card: rCard, refresh: loadRadar };
  }

  function mountToolsTab() {
    var wrap = el('div', 'mon-tools-wrap');

    var navCard = card();
    navCard.classList.add('mon-tools-nav-card');
    var navHead = el('div', 'mon-page-head');
    navHead.appendChild(el('h2', null, 'Инструменты'));
    navCard.appendChild(navHead);

    var segTabs = el('div', 'mon-seg-tabs');
    segTabs.setAttribute('role', 'tablist');
    var tabDefs = [
      ['host', 'Проверка хоста'],
      ['net', 'Сетевые утилиты'],
      ['custom', 'Свои проверки'],
      ['report', 'Экспорт отчёта']
    ];
    var tabBtns = {};
    var panels = {};

    function setToolTab(key) {
      viewState.toolTab = key;
      tabDefs.forEach(function (t) {
        var isOn = t[0] === key;
        if (tabBtns[t[0]]) {
          tabBtns[t[0]].className = 'mon-seg-tab' + (isOn ? ' on' : '');
          tabBtns[t[0]].setAttribute('aria-selected', isOn ? 'true' : 'false');
        }
        if (panels[t[0]]) {
          panels[t[0]].hidden = !isOn;
        }
      });
    }

    tabDefs.forEach(function (t) {
      var b = el('button', 'mon-seg-tab', t[1]);
      b.type = 'button';
      b.setAttribute('role', 'tab');
      b.addEventListener('click', function () { setToolTab(t[0]); });
      tabBtns[t[0]] = b;
      segTabs.appendChild(b);
    });
    navCard.appendChild(segTabs);
    wrap.appendChild(navCard);

    // 1. Проверка хоста и подбор лучшей ноды через Mihomo
    var hcCard = mountHostCheckCard();
    panels.host = hcCard;
    wrap.appendChild(hcCard);

    if (viewState.pendingHostCheck) {
      var pending = viewState.pendingHostCheck;
      viewState.pendingHostCheck = '';
      var hcInp = hcCard.querySelector('#mon-hc-host');
      if (hcInp) {
        hcInp.value = pending;
        hcInp.classList.remove('input-err');
      }
    }

    // 2. Сетевые утилиты (с роутера)
    var tCard = card();
    tCard.appendChild(el('h3', null, 'Сетевые утилиты с роутера'));
    tCard.appendChild(el('p', 'hint', 'Разовая проверка напрямую с роутера (не влияет на фоновую статистику).'));
    var tForm = el('form', 'mon-svc-add-bar');
    var tSel = el('select', 'mon-select');
    tSel.setAttribute('aria-label', 'Сетевой инструмент');
    [
      ['ping', 'Ping'],
      ['dns', 'DNS'],
      ['tcp', 'TCP (host:port)'],
      ['tls', 'TLS-сертификат'],
      ['http', 'HTTP'],
      ['traceroute', 'Traceroute']
    ].forEach(function (it) {
      var o = el('option', null, it[1]);
      o.value = it[0];
      tSel.appendChild(o);
    });
    tForm.appendChild(tSel);

    var tTarget = el('input');
    tTarget.type = 'text';
    tTarget.placeholder = '1.1.1.1, google.com или https://example.com';
    tForm.appendChild(tTarget);

    var tRunBtn = el('button', 'submit', 'Запустить');
    tRunBtn.type = 'submit';
    tForm.appendChild(tRunBtn);
    tCard.appendChild(tForm);

    var tOut = el('pre', 'mon-log-box', 'Выберите инструмент и цель, затем нажмите «Запустить».');
    tCard.appendChild(tOut);

    tForm.addEventListener('submit', function (ev) {
      ev.preventDefault();
      var target = tTarget.value.trim();
      if (!target) { return; }
      tRunBtn.disabled = true;
      tOut.textContent = 'Выполняется ' + tSel.value + ' ' + target + '…';
      fetchJson('/api/v1/monitoring/tool-run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tool: tSel.value, target: target })
      }).then(function (resp) {
        tRunBtn.disabled = false;
        if (!alive()) { return; }
        var r = (resp && resp.result) || {};
        tOut.textContent =
          'Инструмент: ' + (r.tool || tSel.value) + ' · Цель: ' + (r.target || target) + '\n' +
          'Место проверки: ' + (r.probe_location || 'router_local') + ' · Статус: ' + (r.status || '-') +
          (r.delay_ms ? (' · Задержка: ' + r.delay_ms + ' мс') : '') + '\n\n' +
          (r.detail || '');
      })['catch'](function (err) {
        tRunBtn.disabled = false;
        if (alive()) { tOut.textContent = 'Ошибка: ' + (err && err.message ? err.message : err); }
      });
    });
    panels.net = tCard;
    wrap.appendChild(tCard);

    // 3. Свои проверки (HTTP, Ping, TCP, Keyword, DNS, TLS)
    var mCard = card();
    mCard.appendChild(el('h3', null, 'Свои проверки (HTTP, Ping, TCP, Keyword, DNS, TLS)'));
    mCard.appendChild(el('p', 'hint', 'Формат строк: «http https://example.com», «tcp 1.1.1.1:443», «tls google.com», «dns cloudflare.com», «ping 8.8.8.8».'));
    var mListSlot = el('div', 'mon-prob-list');
    mCard.appendChild(mListSlot);

    var mArea = el('textarea', 'mon-cmon-textarea');
    mArea.placeholder = 'http https://example.com\ntcp 1.1.1.1:443\ntls google.com';
    mCard.appendChild(mArea);

    var mActions = el('div', 'mon-actions');
    var mAddBtn = el('button', 'submit', 'Добавить строки');
    mAddBtn.type = 'button';
    mActions.appendChild(mAddBtn);
    var mMsg = el('span', 'hint', '');
    mActions.appendChild(mMsg);
    mCard.appendChild(mActions);

    var probeOutById = Object.create(null);

    function drawMonitors(list) {
      while (mListSlot.firstChild) { mListSlot.removeChild(mListSlot.firstChild); }
      if (!list || !list.length) {
        mListSlot.appendChild(el('p', 'hint', 'Пользовательских мониторов пока нет.'));
        return;
      }
      list.forEach(function (mon) {
        var row = el('div', 'mon-prob-row');
        var meta = el('div', 'mon-prob-meta');
        meta.appendChild(el('div', 'node-name', String(mon.kind || '').toUpperCase() + ' · ' + (mon.target || '')));
        var subLine = 'маршрут: ' + (mon.route || 'router_local');
        var pr = probeOutById[mon.id];
        if (pr) {
          subLine += ' · ' + pr.status + (pr.delay_ms ? (' (' + pr.delay_ms + ' мс)') : '') + (pr.detail ? (' - ' + pr.detail) : '');
        }
        meta.appendChild(el('small', 'node-provider', subLine));
        row.appendChild(meta);

        var rBtns = el('div', 'mon-row-actions');
        var runBtn = el('button', 'small', 'Проверить');
        runBtn.type = 'button';
        runBtn.addEventListener('click', function () {
          runBtn.disabled = true;
          fetchJson('/api/v1/monitoring/custom-monitors', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'run', id: mon.id })
          }).then(function (resp) {
            runBtn.disabled = false;
            if (!alive()) { return; }
            if (resp && resp.result) { probeOutById[mon.id] = resp.result; }
            drawMonitors(list);
          })['catch'](function (err) {
            runBtn.disabled = false;
            if (alive()) { mMsg.textContent = 'Ошибка проверки: ' + (err && err.message ? err.message : err); }
          });
        });
        rBtns.appendChild(runBtn);

        var delBtn = el('button', 'small', 'Удалить');
        delBtn.type = 'button';
        delBtn.addEventListener('click', function () {
          fetchJson('/api/v1/monitoring/custom-monitors', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'delete', id: mon.id })
          }).then(function (resp) {
            if (!alive()) { return; }
            drawMonitors((resp && resp.monitors) || []);
          })['catch'](function (err) {
            if (alive()) { mMsg.textContent = 'Ошибка удаления: ' + (err && err.message ? err.message : err); }
          });
        });
        rBtns.appendChild(delBtn);
        row.appendChild(rBtns);
        mListSlot.appendChild(row);
      });
    }

    fetchJson('/api/v1/monitoring/custom-monitors').then(function (resp) {
      if (alive()) { drawMonitors((resp && resp.monitors) || []); }
    })['catch'](function () {
      if (alive()) { drawMonitors([]); }
    });

    mAddBtn.addEventListener('click', function () {
      var text = mArea.value.trim();
      if (!text) { return; }
      mAddBtn.disabled = true;
      mMsg.textContent = 'Импорт…';
      fetchJson('/api/v1/monitoring/custom-monitors', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'import', text: text, replace: false })
      }).then(function (resp) {
        mAddBtn.disabled = false;
        if (!alive()) { return; }
        mArea.value = '';
        mMsg.textContent = 'Добавлено.';
        drawMonitors((resp && resp.monitors) || []);
      })['catch'](function (err) {
        mAddBtn.disabled = false;
        if (alive()) { mMsg.textContent = 'Ошибка импорта: ' + (err && err.message ? err.message : err); }
      });
    });
    panels.custom = mCard;
    wrap.appendChild(mCard);

    // 4. Экспорт диагностического отчёта без секретов
    var rCard = card();
    rCard.appendChild(el('h3', null, 'Экспорт диагностического отчёта'));
    rCard.appendChild(el('p', 'hint', 'Выгружает состояние воркера, сервисов, подписок и инцидентов в JSON. Все токены, пароли, secret и URL подписок автоматически удаляются.'));
    var rActions = el('div', 'mon-actions');
    var expBtn = el('button', 'theme-btn', 'Скачать отчёт (JSON)');
    expBtn.type = 'button';
    var expMsg = el('span', 'hint', '');
    expBtn.addEventListener('click', function () {
      expBtn.disabled = true;
      expMsg.textContent = 'Сборка отчёта…';
      fetchJson('/api/v1/monitoring/report').then(function (rep) {
        expBtn.disabled = false;
        if (!alive()) { return; }
        var blob = new Blob([JSON.stringify(rep, null, 2)], { type: 'application/json;charset=utf-8' });
        var url = URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = url;
        a.download = 'mihomo-monitoring-report.json';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        expMsg.textContent = 'Отчёт скачан.';
      })['catch'](function (err) {
        expBtn.disabled = false;
        if (alive()) { expMsg.textContent = 'Ошибка экспорта: ' + (err && err.message ? err.message : err); }
      });
    });
    rActions.appendChild(expBtn);
    rActions.appendChild(expMsg);
    rCard.appendChild(rActions);
    panels.report = rCard;
    wrap.appendChild(rCard);

    setToolTab(panels[viewState.toolTab] ? viewState.toolTab : 'host');

    return { card: wrap, refresh: function () {} };
  }

  function syncView(tabChanged) {
    if (!alive()) { return; }
    if (!loaded) {
      var loadingCard = card();
      loadingCard.appendChild(el('h2', null, 'Мониторинг'));
      loadingCard.appendChild(el('p', 'hint', 'Загрузка состояния мониторинга…'));
      replaceChildren(headSlot, null);
      replaceChildren(bodySlot, loadingCard);
      return;
    }

    updateHeader();
    syncRadarNavBadge();

    if (overviewOnly && viewState.tab !== 'overview') {
      // Снимок обзора не содержит адресов сервисов и данных редакторов.
      // До полного ответа оставляем на экране последнюю сводку.
      if (!loadingNow) { loadAll(); }
      return;
    }
    if (tabChanged || mountedTab !== viewState.tab) {
      clearNotice();
      mountedTab = viewState.tab;
      nodesView = null;
      radarView = null;
      incidentsView = null;
      toolsView = null;
      if (viewState.tab === 'nodes') {
        nodesView = mountNodesTab();
        replaceChildren(bodySlot, nodesView.wrap);
      } else if (viewState.tab === 'services') {
        replaceChildren(bodySlot, renderServices());
      } else if (viewState.tab === 'radar') {
        radarView = mountRadarCard(function (sampleHost) {
          viewState.pendingHostCheck = sampleHost || '';
          viewState.toolTab = 'host';
          goToTab('tools');
        });
        replaceChildren(bodySlot, radarView.card);
      } else if (viewState.tab === 'incidents') {
        incidentsView = mountIncidentsTab();
        replaceChildren(bodySlot, incidentsView.card);
      } else if (viewState.tab === 'tools') {
        toolsView = mountToolsTab();
        replaceChildren(bodySlot, toolsView.card);
      } else {
        replaceChildren(bodySlot, renderOverview(statusData));
      }
      return;
    }

    if (viewState.tab === 'nodes' && nodesView) {
      nodesView.refresh();
    } else if (viewState.tab === 'radar' && radarView) {
      radarView.refresh();
    } else if (viewState.tab === 'incidents' && incidentsView) {
      incidentsView.refresh();
    } else if (viewState.tab === 'tools' && toolsView) {
      toolsView.refresh();
    } else if (viewState.tab === 'services') {
      var ae = document.activeElement;
      if (ae && bodySlot.contains(ae) && (ae.tagName === 'INPUT' || ae.tagName === 'SELECT')) {
        return;
      }
      replaceChildren(bodySlot, renderServices());
    } else {
      replaceChildren(bodySlot, renderOverview(statusData));
    }
  }

  function schedulePoll(delay) {
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
    if (!alive() || document.hidden) { return; }
    pollTimer = setTimeout(function () {
      if (alive() && !document.hidden) { loadAll(); }
    }, delay);
  }

  function fetchLegacyAll() {
    return Promise.all([
      fetchJson('/api/v1/monitoring/status'),
      fetchJson('/api/v1/monitoring/nodes')['catch'](function () { return { nodes: [] }; }),
      fetchJson('/api/v1/monitoring/services')['catch'](function () { return { groups: [] }; }),
      fetchJson('/api/v1/monitoring/switches')['catch'](function () { return { intents: [] }; }),
      fetchJson('/api/v1/monitoring/incidents')['catch'](function () { return { incidents: [] }; })
    ]).then(function (res) {
      return {
        status: res[0],
        nodes: (res[1] && res[1].nodes) || [],
        services: (res[2] && res[2].groups) || [],
        switches: (res[3] && res[3].intents) || [],
        incidents: (res[4] && res[4].incidents) || []
      };
    });
  }

  function loadNotifSummaryOnce() {
    if (notifFetched) { return; }
    notifFetched = true;
    var cache = readings;
    fetchJson('/api/v1/monitoring/notifications').then(function (resp) {
      if (!alive()) { return; }
      var cfg = resp && resp.config;
      var ch = [];
      if (cfg && cfg.telegram && cfg.telegram.enabled) { ch.push('Telegram'); }
      if (cfg && cfg.webhook && cfg.webhook.enabled) { ch.push('Webhook'); }
      notifSummaryText = ch.length ? ch.join(', ') : 'выключены';
      cache.notifLabel = notifSummaryText;
      if (loaded && viewState.tab === 'overview') { syncView(false); }
    })['catch'](function () {
      if (!alive()) { return; }
      notifSummaryText = 'недоступны';
      if (loaded && viewState.tab === 'overview') { syncView(false); }
    });
  }

  function loadAll() {
    if (loadingNow || !alive()) { return; }
    var cache = readings;
    loadingNow = true;
    if (loaded) { showRefresh(true); }
    fetchReading('/api/v1/monitoring/summary')['catch'](function (err) {
      // Только старое API. При сетевом сбое не умножаем нагрузку пятью запросами.
      if (!alive() || (err.status !== 404 && err.status !== 501)) { throw err; }
      return fetchLegacyAll();
    }).then(function (data) {
      loadingNow = false;
      if (!alive()) { return; }
      if (cache !== readings) { loadAll(); return; }
      if (!data || !data.status || !Array.isArray(data.nodes)) { throw new Error('Неполная сводка'); }
      statusData = data.status;
      nodesData = data.nodes;
      servicesData = data.services || [];
      serviceTargetsData = data.service_targets || {};
      settingsData = data.settings || null;
      subscriptionsData = data.subscriptions || [];
      suggestionsCount = data.service_suggestions_count || 0;
      radarEnabled = !!data.radar_enabled;
      radarNewCount = Number(data.radar_new_count || 0);
      radarNewDomains = Array.isArray(data.radar_new_domains) ? data.radar_new_domains : [];
      switchesData = data.switches || [];
      incidentsData = data.incidents || [];
      lastRead = Date.now();
      overviewOnly = false;
      loaded = true;
      // Оставляем только поля для обзора. Журнал, настройки, заметки,
      // адреса проверок и ответы на команды не попадают в снимок.
      cache.status = statusData;
      cache.statusTime = lastRead;
      cache.overview = {
        time: lastRead, status: statusData, profile: settingsData && settingsData.profile,
        radar_enabled: radarEnabled, radar_new_count: radarNewCount, radar_new_domains: radarNewDomains,
        counts: { services: servicesData.length, subscriptions: subscriptionsData.length,
          incidents: incidentsData.length },
        nodes: nodesData.map(function (n) {
          return { series_id: n.series_id, node_name: n.node_name, node_type: n.node_type,
            provider_name: n.provider_name, last_ok: n.last_ok, quality: n.quality };
        })
      };
      // Безопасный снимок всех вкладок мониторинга в памяти вкладки (без
      // секретов уведомлений и без журналов; сбрасывается при выходе/401).
      cache.monFull = {
        time: lastRead,
        status: statusData,
        nodes: nodesData,
        services: servicesData,
        service_targets: serviceTargetsData,
        settings: settingsData,
        subscriptions: subscriptionsData,
        service_suggestions_count: suggestionsCount,
        radar_enabled: radarEnabled,
        radar_new_count: radarNewCount,
        radar_new_domains: radarNewDomains,
        switches: switchesData,
        incidents: incidentsData
      };
      showRefresh(false);
      loadNotifSummaryOnce();
      syncView(false);
      schedulePoll(POLL_MS);
    })['catch'](function () {
      loadingNow = false;
      if (!alive()) { return; }
      if (!loaded) { replaceChildren(bodySlot, null); }
      else { updateHeader(); }
      warnRefresh(lastRead, loadAll);
      schedulePoll(POLL_MS);
    });
  }

  var fullSnap = readings.monFull;
  var snapshot = readings.overview;
  if (fullSnap) {
    overviewOnly = false;
    loaded = true;
    lastRead = fullSnap.time;
    statusData = fullSnap.status;
    nodesData = fullSnap.nodes;
    servicesData = fullSnap.services;
    serviceTargetsData = fullSnap.service_targets;
    settingsData = fullSnap.settings;
    subscriptionsData = fullSnap.subscriptions;
    suggestionsCount = fullSnap.service_suggestions_count;
    radarEnabled = !!fullSnap.radar_enabled;
    radarNewCount = Number(fullSnap.radar_new_count || 0);
    radarNewDomains = Array.isArray(fullSnap.radar_new_domains) ? fullSnap.radar_new_domains : [];
    switchesData = fullSnap.switches;
    incidentsData = fullSnap.incidents;
  } else if (snapshot && viewState.tab === 'overview') {
    overviewOnly = loaded = true;
    lastRead = snapshot.time;
    statusData = snapshot.status;
    nodesData = snapshot.nodes;
    settingsData = { profile: snapshot.profile };
    radarEnabled = !!snapshot.radar_enabled;
    radarNewCount = Number(snapshot.radar_new_count || 0);
    radarNewDomains = Array.isArray(snapshot.radar_new_domains) ? snapshot.radar_new_domains : [];
    cachedCounts = snapshot.counts;
  }
  visibilityListener = function () {
    if (!alive()) { return; }
    var remaining = lastRead + POLL_MS - Date.now();
    if (!document.hidden && remaining <= 0) { updateHeader(); loadAll(); }
    else { schedulePoll(remaining); }
  };
  activeMonitoringSwitch = function (tab) {
    if (!alive()) { return; }
    parseUrlIntent();
    if (tab) { viewState.tab = tab; }
    syncView(true);
  };
  document.addEventListener('visibilitychange', visibilityListener);
  syncView(true);
  if (loaded) { loadNotifSummaryOnce(); }
  visibilityListener();
}
