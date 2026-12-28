// Раздел «Мониторинг» (/monitoring): пассивный сбор, обзор A, ноды с
// графиками истории, пауза/запуск/остановка и журнал воркера.
// Ручная диагностика сохраняется на /diag и доступна переходом отсюда.

import { app, card, clearApp, el, fetchJson, showError, viewGuard } from './app-core.js';

var POLL_MS = 15000;
var pollTimer = null;

var viewState = {
  tab: 'overview',
  query: '',
  urlDrivenQuery: false,
  status: 'all',
  provider: '',
  sortKey: 'status',
  sortDir: 'asc',
  selectedNodeId: null,
  selectedPeriod: '24h',
  incStatus: 'all',
  incSeverity: 'all',
  incQuery: ''
};

export function stopMonitoringPolling() {
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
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
      detail: 'Последний успешный снимок был слишком давно; проверьте состояние Mihomo.'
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
    var params = new URLSearchParams(location.search || '');
    var tab = params.get('tab');
    var node = params.get('node');
    if (tab && (tab === 'overview' || tab === 'nodes' || tab === 'services' || tab === 'subscriptions' || tab === 'incidents' || tab === 'tools' || tab === 'logs')) {
      viewState.tab = tab;
    }
    if (node) {
      viewState.tab = 'nodes';
      viewState.query = node;
      viewState.urlDrivenQuery = true;
    } else if (viewState.urlDrivenQuery) {
      viewState.query = '';
      viewState.urlDrivenQuery = false;
    }
  } catch (e) { /* ignore */ }
}

function goPath(path) {
  var a = document.createElement('a');
  a.href = path;
  a.setAttribute('data-link', '');
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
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
  var statusData = null;
  var nodesData = [];
  var servicesData = [];
  var serviceTargetsData = {};
  var settingsData = null;
  var subscriptionsData = [];
  var switchesData = [];
  var incidentsData = [];
  var logsData = [];
  var busyAction = false;
  var busyServiceEdit = false;
  var busySettings = false;
  var suggestionsOpen = false;
  var suggestionsLoading = false;
  var suggestionsData = null;
  var suggestionsCount = 0;
  var altLoadingByGroup = Object.create(null);
  var altMatrixByGroup = Object.create(null);
  var mountedTab = null;

  // Ссылки на живые узлы текущей вкладки для точечного обновления без сброса DOM
  var nodesView = null;
  var incidentsView = null;
  var toolsView = null;
  var logsView = null;
  var svcOpenState = Object.create(null);

  var root = el('div', 'mon-root');
  var headSlot = el('div', 'mon-head-slot');
  var bodySlot = el('div', 'mon-body-slot');
  root.appendChild(headSlot);
  root.appendChild(bodySlot);
  app.appendChild(root);

  function postControl(action) {
    if (busyAction) { return; }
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
        showError('Не удалось выполнить действие мониторинга: ' + (err && err.message ? err.message : err));
        updateHeader();
      }
    });
  }

  function renderHeader(st) {
    var info = describeState(st);
    var head = card();
    head.classList.add('mon-head-card');
    var top = el('div', 'mon-head-row');
    var left = el('div', 'mon-head-left');
    var titleRow = el('div', 'mon-title-row');
    titleRow.appendChild(el('h2', null, 'Мониторинг'));
    titleRow.appendChild(el('span', 'mon-pill ' + info.cls, info.label));
    left.appendChild(titleRow);
    left.appendChild(el('p', 'hint', info.detail));
    top.appendChild(left);

    var actions = el('div', 'mon-actions');
    if (!st || !st.running) {
      var startBtn = el('button', 'submit', busyAction ? 'Запускаю…' : 'Включить мониторинг');
      startBtn.type = 'button';
      startBtn.disabled = busyAction;
      startBtn.addEventListener('click', function () { postControl('start'); });
      actions.appendChild(startBtn);
    } else {
      var pauseBtn = el('button', 'theme-btn', st.paused ? 'Продолжить' : 'Пауза');
      pauseBtn.type = 'button';
      pauseBtn.disabled = busyAction;
      pauseBtn.addEventListener('click', function () { postControl(st.paused ? 'resume' : 'pause'); });
      actions.appendChild(pauseBtn);

      var restartBtn = el('button', 'theme-btn', 'Перезапустить');
      restartBtn.type = 'button';
      restartBtn.disabled = busyAction;
      restartBtn.addEventListener('click', function () { postControl('restart'); });
      actions.appendChild(restartBtn);

      var stopBtn = el('button', 'theme-btn danger', 'Остановить');
      stopBtn.type = 'button';
      stopBtn.disabled = busyAction;
      stopBtn.addEventListener('click', function () { postControl('stop'); });
      actions.appendChild(stopBtn);
    }
    var diagBtn = el('button', 'theme-btn', 'Ручная диагностика');
    diagBtn.type = 'button';
    diagBtn.addEventListener('click', function () { goPath('/monitoring/diag'); });
    actions.appendChild(diagBtn);

    top.appendChild(actions);
    head.appendChild(top);

    var pollSec = (st && st.poll_interval_s) ? Math.round(st.poll_interval_s) : 60;
    var flushMin = (st && st.flush_interval_s) ? Math.max(1, Math.round(st.flush_interval_s / 60)) : 30;
    var schedBar = el('div', 'mon-schedule-bar');
    schedBar.appendChild(el('span', 'mon-pill mon-pill-info', 'Постоянный фон'));
    schedBar.appendChild(el(
      'span',
      'hint',
      'Опрос API Mihomo каждые ' + pollSec + ' с (штатные проверки, без лишнего трафика) · запись на USB раз в ' +
      flushMin + ' мин · работает независимо от расписания Speedtest.'
    ));
    head.appendChild(schedBar);

    var tabs = el('div', 'xk-mode node-tabs mon-tabs');
    tabs.setAttribute('role', 'tablist');
    [
      ['overview', 'Обзор'],
      ['nodes', 'Ноды (' + nodesData.length + ')'],
      ['services', 'Сервисы (' + servicesData.length + ')'],
      ['subscriptions', 'Подписки (' + subscriptionsData.length + ')'],
      ['incidents', 'Инциденты (' + incidentsData.length + ')'],
      ['tools', 'Инструменты'],
      ['logs', 'Журнал']
    ].forEach(function (item) {
      var b = el('button', viewState.tab === item[0] ? 'active' : '', item[1]);
      b.type = 'button';
      b.setAttribute('role', 'tab');
      b.setAttribute('aria-selected', viewState.tab === item[0] ? 'true' : 'false');
      b.addEventListener('click', function () {
        if (viewState.tab === item[0]) { return; }
        viewState.tab = item[0];
        syncView(true);
      });
      tabs.appendChild(b);
    });
    head.appendChild(tabs);
    return head;
  }

  function updateHeader() {
    if (!loaded) { return; }
    var oldTabs = headSlot.querySelector('.mon-tabs');
    var prevScrollLeft = oldTabs ? oldTabs.scrollLeft : 0;
    replaceChildren(headSlot, renderHeader(statusData));
    if (prevScrollLeft > 0) {
      var newTabs = headSlot.querySelector('.mon-tabs');
      if (newTabs) { newTabs.scrollLeft = prevScrollLeft; }
    }
  }

  function postSettings(payload) {
    if (busySettings) { return; }
    busySettings = true;
    fetchJson('/api/v1/monitoring/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }).then(function (resp) {
      busySettings = false;
      if (!alive()) { return; }
      if (resp) { settingsData = resp; }
      syncView(false);
    })['catch'](function (err) {
      busySettings = false;
      if (alive()) {
        showError('Не удалось сохранить настройки мониторинга: ' + (err && err.message ? err.message : err));
        syncView(false);
      }
    });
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
        showError('Подбор замены для «' + groupName + '»: ' + (err && err.message ? err.message : err));
        syncView(false);
      }
    });
  }

  function renderOverview(st) {
    var box = el('div', 'mon-overview');

    if (!st || (!st.running && !nodesData.length)) {
      var welcome = card();
      welcome.appendChild(el('h3', null, 'Первый запуск пассивного мониторинга'));
      welcome.appendChild(el('p', null, 'Служба мониторинга по умолчанию выключена и не создаёт нагрузки на роутер. После включения она будет читать только штатные проверки Mihomo (без дополнительных запросов к подпискам) и сохранять историю на USB пакетами.'));
      welcome.appendChild(el('p', 'hint', 'Прежняя ручная проверка сервисов и доменов остаётся доступной по кнопке «Ручная диагностика» (/diag).'));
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

    var kpis = el('div', 'kpi-row mon-kpi-grid');
    [
      ['Нод в наблюдении', String(nodesData.length), 'из реестра', ''],
      ['Доступны', String(okCnt), 'последний снимок', okCnt > 0 ? 'kpi-ok' : ''],
      ['Сбой / Нет данных', failCnt + ' / ' + unkCnt, 'требуют внимания', failCnt > 0 ? 'kpi-warn' : ''],
      ['Свежесть', fmtAge(st.heartbeat_age_s), st.last_success_ts ? fmtTs(st.last_success_ts) : 'нет снимка', ''],
      ['Память воркера', st.rss_kib ? (Math.round(st.rss_kib / 1024) + ' МиБ') : '-', st.max_rss_kib ? ('лимит ' + Math.round(st.max_rss_kib / 1024) + ' МиБ') : '', '']
    ].forEach(function (item) {
      var k = el('div', 'kpi' + (item[3] ? ' ' + item[3] : ''));
      k.appendChild(el('div', 'kpi-label', item[0]));
      k.appendChild(el('div', 'kpi-value', item[1]));
      if (item[2]) { k.appendChild(el('div', 'kpi-sub', item[2])); }
      kpis.appendChild(k);
    });
    box.appendChild(kpis);

    if (settingsData) {
      var setCard = card();
      setCard.appendChild(el('h3', null, 'Режим мониторинга и стратегия пула'));
      var grid = el('div', 'mon-settings-grid');

      // 1. Профиль нагрузки
      var profBox = el('div', 'mon-setting-item');
      profBox.appendChild(el('label', null, 'Профиль нагрузки воркера'));
      var profMode = el('div', 'xk-mode');
      var curProf = settingsData.profile || 'balanced';
      var profList = (settingsData.profiles && settingsData.profiles.length) ? settingsData.profiles : [
        { id: 'eco', label: 'Эко', poll_s: 120, service_s: 900 },
        { id: 'balanced', label: 'Сбалансированный', poll_s: 60, service_s: 300 },
        { id: 'intensive', label: 'Интенсивный', poll_s: 30, service_s: 60 }
      ];
      profList.forEach(function (pr) {
        var b = el('button', curProf === pr.id ? 'active' : '', pr.label);
        b.type = 'button';
        b.disabled = busySettings;
        b.setAttribute('aria-pressed', curProf === pr.id ? 'true' : 'false');
        b.title = 'Опрос API каждые ' + pr.poll_s + ' с · проверка сервисов каждые ' + Math.max(1, Math.round(pr.service_s / 60)) + ' мин';
        b.addEventListener('click', function () {
          if (curProf === pr.id) { return; }
          postSettings({ profile: pr.id });
        });
        profMode.appendChild(b);
      });
      profBox.appendChild(profMode);
      var activeProfObj = profList.find(function (p) { return p.id === curProf; }) || profList[1];
      profBox.appendChild(el(
        'span',
        'hint',
        'Опрос API каждые ' + activeProfObj.poll_s + ' с · проверка сервисов раз в ' +
        Math.max(1, Math.round(activeProfObj.service_s / 60)) + ' мин · применяется воркером на лету.'
      ));
      grid.appendChild(profBox);

      // 2. Стратегия быстрого пула
      var stratBox = el('div', 'mon-setting-item');
      var stratLbl = el('label', null, 'Стратегия отбора «⚡ Быстрого пула»');
      stratBox.appendChild(stratLbl);
      var stratSel = el('select', 'mon-select');
      stratSel.setAttribute('aria-label', 'Стратегия отбора быстрого пула');
      stratSel.disabled = busySettings;
      [
        ['speed', 'Только скорость (исходная)'],
        ['stability_threshold', 'Порог стабильности (>= 95%) + скорость'],
        ['balanced', 'Сбалансированный рейтинг (0-100)'],
        ['custom_weights', 'Пользовательские веса']
      ].forEach(function (item) {
        var o = el('option', null, item[1]);
        o.value = item[0];
        stratSel.appendChild(o);
      });
      stratSel.value = settingsData.pool_strategy || 'speed';
      stratSel.addEventListener('change', function () {
        postSettings({ pool_strategy: stratSel.value });
      });
      stratBox.appendChild(stratSel);
      stratBox.appendChild(el('span', 'hint', 'Сохраняется в monitoring.env (MONITORING_POOL_STRATEGY); боевой config.yaml не меняется.'));
      grid.appendChild(stratBox);

      setCard.appendChild(grid);
      box.appendChild(setCard);
    }

    var probs = nodesData.filter(function (n) { return nodeStatusGroup(n) === 'fail'; });
    var probCard = card();
    probCard.appendChild(el('h3', null, 'Текущие проблемы (' + probs.length + ')'));
    if (!probs.length) {
      probCard.appendChild(el('p', 'hint', st.state === 'waiting_first_snapshot'
        ? 'Ожидаем первый снимок от Mihomo.'
        : 'Проблемных нод по последнему пассивному снимку не обнаружено.'));
    } else {
      var ul = el('div', 'mon-prob-list');
      probs.slice(0, 12).forEach(function (n) {
        var row = el('div', 'mon-prob-row');
        var meta = el('div', 'mon-prob-meta');
        meta.appendChild(el('div', 'node-name', n.node_name));
        meta.appendChild(el('small', 'node-provider', n.provider_name + (n.node_type ? ' · ' + n.node_type : '')));
        row.appendChild(meta);
        var btn = el('button', 'small', 'График');
        btn.type = 'button';
        btn.addEventListener('click', function () {
          viewState.tab = 'nodes';
          viewState.selectedNodeId = n.series_id;
          syncView(true);
        });
        row.appendChild(btn);
        ul.appendChild(row);
      });
      probCard.appendChild(ul);
    }
    box.appendChild(probCard);

    return box;
  }

  function renderNodeChartPanel(node, onChange) {
    var panel = card();
    panel.classList.add('mon-detail-card');
    var top = el('div', 'mon-detail-head');
    var titleBox = el('div');
    titleBox.appendChild(el('h3', null, node.node_name));
    titleBox.appendChild(el('div', 'hint', node.provider_name + (node.node_type ? ' · ' + node.node_type : '') + ' · поколение ' + (node.generation || 1)));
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
        var meta = el('p', 'hint', 'Уровень: ' + hist.source_level + ' · записей: ' + hist.count +
          (isAgg ? ' · P95 приближённый по гистограмме' : ''));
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

    function updateProviders() {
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
              showError('Не удалось обновить избранное: ' + (err && err.message ? err.message : err));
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
              showError('Не удалось обновить исключение: ' + (err && err.message ? err.message : err));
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
    dlg.appendChild(el('h3', null, 'Переключение группы «' + groupName + '»'));
    dlg.appendChild(el('p', 'hint', 'Меняется только собственный Selector группы. config.yaml и общие группы не изменяются.'));
    dlg.appendChild(el('p', null, 'Текущий выбор: ' + (currentNow || '-')));

    var selNode = el('select', 'mon-select');
    (candidates || []).forEach(function (c) {
      var o = el('option', null, c);
      o.value = c;
      selNode.appendChild(o);
    });
    if (preselectNode) { selNode.value = preselectNode; }
    dlg.appendChild(el('label', null, 'Новая нода'));
    dlg.appendChild(selNode);

    var selDur = el('select', 'mon-select');
    var durs = [['30m', 'На 30 минут'], ['1h', 'На 1 час'], ['3h', 'На 3 часа']];
    if (canVerifyPrev) { durs.push(['until_recovery', 'До восстановления прежнего маршрута']); }
    durs.push(['manual', 'До ручного возврата']);
    durs.forEach(function (d) {
      var o = el('option', null, d[1]);
      o.value = d[0];
      selDur.appendChild(o);
    });
    dlg.appendChild(el('label', null, 'Срок переключения'));
    dlg.appendChild(selDur);

    var btns = el('div', 'mon-actions');
    var cancelBtn = el('button', 'theme-btn', 'Отмена');
    cancelBtn.type = 'button';
    cancelBtn.addEventListener('click', function () { dlg.close(); dlg.remove(); });
    var okBtn = el('button', 'submit', 'Подтвердить переключение');
    okBtn.type = 'button';
    okBtn.addEventListener('click', function () {
      okBtn.disabled = true;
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
        dlg.remove();
        if (alive()) { loadAll(); }
      })['catch'](function (err) {
        okBtn.disabled = false;
        showError('Не удалось переключить селектор: ' + (err && err.message ? err.message : err));
      });
    });
    btns.appendChild(cancelBtn);
    btns.appendChild(okBtn);
    dlg.appendChild(btns);
    document.body.appendChild(dlg);
    if (typeof dlg.showModal === 'function') { dlg.showModal(); }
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
        showError('Не удалось обновить список адресов: ' + (err && err.message ? err.message : err));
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
        showError('Не удалось загрузить предложения адресов: ' + (err && err.message ? err.message : err));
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
          status: st,
          targets: (cfg.targets || []).map(function (t) {
            return { label: t.label, url: t.url, status: st, delay_ms: null };
          })
        });
      }
    });
    visibleGroups.sort(function (a, b) { return String(a.group).localeCompare(String(b.group)); });

    var topRow = el('div', 'mon-head-row');
    topRow.appendChild(el('h3', null, 'Сервисы по адресам (' + visibleGroups.length + ')'));
    var suggBtn = el('button', 'theme-btn mon-sugg-btn');
    suggBtn.type = 'button';
    if (!suggestionsOpen && suggestionsCount > 0) {
      var dot = el('span', 'mon-pulse-dot');
      dot.setAttribute('aria-hidden', 'true');
      suggBtn.appendChild(dot);
    }
    var suggLabel = suggestionsOpen
      ? 'Скрыть предложения'
      : ('Предложения из конфига' + (suggestionsCount > 0 ? ' (' + suggestionsCount + ')' : ''));
    suggBtn.appendChild(el('span', null, suggLabel));
    suggBtn.addEventListener('click', function () {
      suggestionsOpen = !suggestionsOpen;
      if (suggestionsOpen) {
        loadSuggestions();
      } else {
        syncView(false);
      }
    });
    topRow.appendChild(suggBtn);
    c.appendChild(topRow);
    c.appendChild(el('p', 'hint', 'Проверяются проксируемые группы (группы на DIRECT пропускаются). Изменения списка применяются воркером в течение минуты.'));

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

    // Форма добавления адреса в любую группу из config.yaml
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

    addBar.addEventListener('submit', function (ev) {
      ev.preventDefault();
      var g = grpInput.value.trim();
      var u = urlInput.value.trim();
      if (!g || !u) {
        showError('Укажите имя группы и домен/URL для проверки.');
        return;
      }
      svcOpenState[g] = true;
      postServiceTarget({ action: 'add', group: g, url: u }, function () {
        urlInput.value = '';
      });
    });
    c.appendChild(addBar);

    var activeSwitches = (switchesData || []).filter(function (sw) { return sw.state === 'active' || sw.state === 'conflict'; });
    if (activeSwitches.length) {
      var swBox = el('div', 'mon-prob-list');
      activeSwitches.forEach(function (sw) {
        var row = el('div', 'mon-prob-row');
        row.appendChild(el('span', null, 'Временный маршрут ' + sw.group + ': ' + sw.previous_now + ' -> ' + sw.target_node +
          (sw.state === 'conflict' ? (' (конфликт: ' + (sw.conflict_reason || '') + ')') : '')));
        var revBtn = el('button', 'small', 'Вернуть ' + sw.previous_now);
        revBtn.type = 'button';
        revBtn.addEventListener('click', function () {
          fetchJson('/api/v1/monitoring/revert', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ intent_id: sw.intent_id, force: sw.state === 'conflict' })
          }).then(function () { if (alive()) { loadAll(); } })
            ['catch'](function (err) { showError('Не удалось вернуть маршрут: ' + (err && err.message ? err.message : err)); });
        });
        row.appendChild(revBtn);
        swBox.appendChild(row);
      });
      c.appendChild(swBox);
    }

    if (!visibleGroups.length) {
      c.appendChild(el('p', 'hint', 'Данных активных проверок сервисов пока нет. Включите мониторинг или откройте «Ручную диагностику» (/diag).'));
      return c;
    }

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
      details.open = (grp.group in svcOpenState)
        ? svcOpenState[grp.group]
        : (grp.status !== 'ok' && grp.status !== 'direct' && grp.status !== 'reject');
      details.addEventListener('toggle', function () {
        svcOpenState[grp.group] = details.open;
      });
      var sum = el('summary', 'mon-prob-row');
      var m = stMeta[grp.status] || stMeta.unknown;
      var left = el('div', 'mon-title-row');
      left.appendChild(makeServiceIcon(grp.icon || (cfg && cfg.icon) || ''));
      left.appendChild(el('strong', null, grp.group));
      left.appendChild(el('span', 'mon-pill ' + m[1], m[0]));
      left.appendChild(el('small', 'hint', 'интервал: ' + (modeLabels[effMode] || effMode)));
      sum.appendChild(left);
      details.appendChild(sum);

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

      var findBtn = el('button', 'small', altLoadingByGroup[grp.group] ? 'Ищу замену…' : 'Подобрать замену');
      findBtn.type = 'button';
      findBtn.disabled = !!altLoadingByGroup[grp.group];
      findBtn.addEventListener('click', function () {
        runFindAlternatives(grp.group);
      });
      ed.appendChild(findBtn);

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
    c.appendChild(el('h3', null, 'Подписки и квоты (' + subscriptionsData.length + ')'));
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
        viewState.tab = 'nodes';
        syncView(true);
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
        box.appendChild(el('div', 'mon-pill mon-pill-warn', 'Ошибка API: ' + sub.last_error));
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
      var filtered = filterIncidents(incidentsData, viewState);
      if (!filtered.length) {
        replaceChildren(listSlot, el('p', 'hint', incidentsData.length ? 'По выбранным фильтрам инцидентов нет.' : 'Подтверждённых инцидентов пока нет.'));
        return;
      }
      var list = el('div', 'mon-prob-list');
      filtered.forEach(function (it) {
        var active = it.resolved_at_s === null || it.resolved_at_s === undefined;
        var row = el('div', 'mon-prob-row');
        var info = el('div');
        var headLine = el('div', 'mon-title-row');
        headLine.appendChild(el('span', 'mon-pill ' + (active ? 'mon-pill-err' : 'mon-pill-ok'), active ? 'Активен' : 'Восстановлен'));
        headLine.appendChild(el('span', 'mon-pill ' + (it.severity === 'crit' ? 'mon-pill-err' : 'mon-pill-warn'), it.severity === 'crit' ? 'Критично' : 'Внимание'));
        headLine.appendChild(el('strong', null, it.summary || it.object_id || it.id));
        info.appendChild(headLine);
        var meta = 'Первая ошибка: ' + fmtTs(it.started_at_s) +
          ' · Подтверждён: ' + fmtTs(it.confirmed_at_s) +
          (active ? '' : (' · Восстановлен: ' + fmtTs(it.resolved_at_s))) +
          (it.suppressed_count ? (' · Подавлено дочерних: ' + it.suppressed_count) : '');
        info.appendChild(el('div', 'hint', meta));
        row.appendChild(info);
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

    // Карточка настроек уведомлений (Telegram / Webhook / тихие часы) - монтируется один раз
    var nCard = card();
    nCard.classList.add('mon-notif-card');
    var nDet = el('details');
    var nSum = el('summary', 'mon-head-row');
    nSum.appendChild(el('strong', null, 'Уведомления (Telegram, Webhook, тихие часы)'));
    var nStatusPill = el('span', 'mon-pill mon-pill-muted', 'Загрузка…');
    nSum.appendChild(nStatusPill);
    nDet.appendChild(nSum);

    var nBody = el('div', 'mon-notif-form');
    var msgLine = el('p', 'hint', '');

    // Тихие часы
    var qSec = el('div', 'mon-notif-sec');
    var qCheckLbl = el('label', 'cx-check-row');
    var qCheck = el('input');
    qCheck.type = 'checkbox';
    qCheckLbl.appendChild(qCheck);
    qCheckLbl.appendChild(el('span', null, 'Тихие часы (откладывать несрочные уведомления в сводку)'));
    qSec.appendChild(qCheckLbl);
    var qRow = el('div', 'mon-notif-row');
    qRow.appendChild(el('span', 'hint', 'С часа (0-23):'));
    var qStart = el('input');
    qStart.type = 'number'; qStart.min = '0'; qStart.max = '23'; qStart.value = '23';
    qRow.appendChild(qStart);
    qRow.appendChild(el('span', 'hint', 'До часа (0-23):'));
    var qEnd = el('input');
    qEnd.type = 'number'; qEnd.min = '0'; qEnd.max = '23'; qEnd.value = '7';
    qRow.appendChild(qEnd);
    qSec.appendChild(qRow);
    nBody.appendChild(qSec);

    // Telegram
    var tgSec = el('div', 'mon-notif-sec');
    var tgCheckLbl = el('label', 'cx-check-row');
    var tgCheck = el('input');
    tgCheck.type = 'checkbox';
    tgCheckLbl.appendChild(tgCheck);
    tgCheckLbl.appendChild(el('span', null, 'Telegram (выключен по умолчанию)'));
    tgSec.appendChild(tgCheckLbl);
    var tgRow = el('div', 'mon-notif-row');
    var tgToken = el('input');
    tgToken.type = 'password';
    tgToken.placeholder = 'Bot Token (123456:ABC…)';
    tgRow.appendChild(tgToken);
    var tgChat = el('input');
    tgChat.type = 'text';
    tgChat.placeholder = 'Chat ID (например, 123456789)';
    tgRow.appendChild(tgChat);
    var tgTestBtn = el('button', 'small', 'Тест Telegram');
    tgTestBtn.type = 'button';
    tgRow.appendChild(tgTestBtn);
    tgSec.appendChild(tgRow);
    nBody.appendChild(tgSec);

    // Webhook
    var whSec = el('div', 'mon-notif-sec');
    var whCheckLbl = el('label', 'cx-check-row');
    var whCheck = el('input');
    whCheck.type = 'checkbox';
    whCheckLbl.appendChild(whCheck);
    whCheckLbl.appendChild(el('span', null, 'Webhook (выключен по умолчанию)'));
    whSec.appendChild(whCheckLbl);
    var whRow = el('div', 'mon-notif-row');
    var whUrl = el('input');
    whUrl.type = 'url';
    whUrl.placeholder = 'https://example.com/webhook';
    whRow.appendChild(whUrl);
    var whSecInp = el('input');
    whSecInp.type = 'password';
    whSecInp.placeholder = 'X-Webhook-Secret (необязательно)';
    whRow.appendChild(whSecInp);
    var whTestBtn = el('button', 'small', 'Тест Webhook');
    whTestBtn.type = 'button';
    whRow.appendChild(whTestBtn);
    whSec.appendChild(whRow);
    nBody.appendChild(whSec);

    var saveRow = el('div', 'mon-actions');
    var saveBtn = el('button', 'submit', 'Сохранить настройки уведомлений');
    saveBtn.type = 'button';
    saveRow.appendChild(saveBtn);
    nBody.appendChild(saveRow);
    nBody.appendChild(msgLine);
    nDet.appendChild(nBody);
    nCard.appendChild(nDet);
    wrap.appendChild(nCard);

    function applyNotifConfig(cfg) {
      if (!cfg) { return; }
      var qh = cfg.quiet_hours || {};
      var tg = cfg.telegram || {};
      var wh = cfg.webhook || {};
      qCheck.checked = !!qh.enabled;
      qStart.value = String(qh.start_hour !== undefined ? qh.start_hour : 23);
      qEnd.value = String(qh.end_hour !== undefined ? qh.end_hour : 7);
      tgCheck.checked = !!tg.enabled;
      tgChat.value = tg.chat_id || '';
      tgToken.value = '';
      tgToken.placeholder = tg.token_configured ? 'Токен сохранён (оставьте пустым, чтобы не менять)' : 'Bot Token (123456:ABC…)';
      whCheck.checked = !!wh.enabled;
      whUrl.value = '';
      whUrl.placeholder = wh.url_configured ? 'URL сохранён (оставьте пустым, чтобы не менять)' : 'https://example.com/webhook';
      whSecInp.value = '';
      whSecInp.placeholder = wh.secret_configured ? 'Секрет сохранён (оставьте пустым)' : 'X-Webhook-Secret (необязательно)';

      var activeCh = [];
      if (tg.enabled) { activeCh.push('Telegram'); }
      if (wh.enabled) { activeCh.push('Webhook'); }
      nStatusPill.textContent = activeCh.length ? ('Активны: ' + activeCh.join(', ')) : 'Внешние каналы выключены';
      nStatusPill.className = 'mon-pill ' + (activeCh.length ? 'mon-pill-ok' : 'mon-pill-muted');
    }

    fetchJson('/api/v1/monitoring/notifications').then(function (resp) {
      if (!alive()) { return; }
      applyNotifConfig(resp && resp.config);
    })['catch'](function () {
      if (alive()) { nStatusPill.textContent = 'Недоступно'; }
    });

    saveBtn.addEventListener('click', function () {
      saveBtn.disabled = true;
      msgLine.textContent = 'Сохранение…';
      fetchJson('/api/v1/monitoring/notifications', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          quiet_hours: { enabled: qCheck.checked, start_hour: Number(qStart.value), end_hour: Number(qEnd.value) },
          telegram: { enabled: tgCheck.checked, bot_token: tgToken.value, chat_id: tgChat.value },
          webhook: { enabled: whCheck.checked, url: whUrl.value, secret_header: whSecInp.value }
        })
      }).then(function (resp) {
        saveBtn.disabled = false;
        if (!alive()) { return; }
        applyNotifConfig(resp && resp.config);
        msgLine.textContent = 'Настройки сохранены и подхвачены воркером.';
      })['catch'](function (err) {
        saveBtn.disabled = false;
        if (alive()) { msgLine.textContent = 'Ошибка сохранения: ' + (err && err.message ? err.message : err); }
      });
    });

    function runTestChannel(ch) {
      msgLine.textContent = 'Отправка тестового сообщения (' + ch + ')…';
      fetchJson('/api/v1/monitoring/notifications/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel: ch, explicit_action: true })
      }).then(function (resp) {
        if (!alive()) { return; }
        msgLine.textContent = (resp && resp.ok)
          ? ('Тест ' + ch + ' доставлен (' + (resp.reason || 'OK') + ').')
          : ('Тест ' + ch + ' не доставлен: ' + ((resp && resp.reason) || 'проверьте настройки и сохраните их'));
      })['catch'](function (err) {
        if (alive()) { msgLine.textContent = 'Ошибка теста ' + ch + ': ' + (err && err.message ? err.message : err); }
      });
    }
    tgTestBtn.addEventListener('click', function () { runTestChannel('telegram'); });
    whTestBtn.addEventListener('click', function () { runTestChannel('webhook'); });

    state.refresh();
    return state;
  }

  function mountToolsTab() {
    var wrap = el('div', 'mon-tools-wrap');

    // 1. Локальные сетевые инструменты (с роутера)
    var tCard = card();
    tCard.appendChild(el('h3', null, 'Локальные сетевые инструменты (с роутера)'));
    tCard.appendChild(el('p', 'hint', 'Выполняются напрямую с роутера (router_local), отдельно от фонового uptime.'));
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
    wrap.appendChild(tCard);

    // 2. Свои мониторы (HTTP, Ping, TCP, Keyword, DNS, TLS)
    var mCard = card();
    mCard.appendChild(el('h3', null, 'Свои мониторы (HTTP, Ping, TCP, Keyword, DNS, TLS)'));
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
    wrap.appendChild(mCard);

    // 3. Комплексный диагностический отчёт без секретов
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
    wrap.appendChild(rCard);

    return { card: wrap, refresh: function () {} };
  }

  function mountLogsTab() {
    var c = card();
    var top = el('div', 'mon-head-row');
    var heading = el('h3', null, 'Журнал воркера');
    top.appendChild(heading);
    var refBtn = el('button', 'small', 'Обновить');
    refBtn.type = 'button';
    refBtn.addEventListener('click', function () { loadAll(); });
    top.appendChild(refBtn);
    c.appendChild(top);
    var pre = el('pre', 'mon-log-box');
    c.appendChild(pre);

    var state = {
      card: c,
      refresh: function () {
        heading.textContent = 'Журнал воркера (' + logsData.length + ')';
        var prevTop = pre.scrollTop;
        if (!logsData.length) {
          pre.textContent = 'Записей журнала пока нет.';
        } else {
          pre.textContent = logsData.slice().reverse().map(function (entry) {
            return '[' + fmtTs(entry.ts) + '] [' + String(entry.level || 'info').toUpperCase() + '] ' + (entry.message || '');
          }).join('\n');
        }
        pre.scrollTop = prevTop;
      }
    };
    state.refresh();
    return state;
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

    if (tabChanged || mountedTab !== viewState.tab) {
      mountedTab = viewState.tab;
      nodesView = null;
      incidentsView = null;
      toolsView = null;
      logsView = null;
      if (viewState.tab === 'nodes') {
        nodesView = mountNodesTab();
        replaceChildren(bodySlot, nodesView.wrap);
      } else if (viewState.tab === 'services') {
        replaceChildren(bodySlot, renderServices());
      } else if (viewState.tab === 'subscriptions') {
        replaceChildren(bodySlot, renderSubscriptions());
      } else if (viewState.tab === 'incidents') {
        incidentsView = mountIncidentsTab();
        replaceChildren(bodySlot, incidentsView.card);
      } else if (viewState.tab === 'tools') {
        toolsView = mountToolsTab();
        replaceChildren(bodySlot, toolsView.card);
      } else if (viewState.tab === 'logs') {
        logsView = mountLogsTab();
        replaceChildren(bodySlot, logsView.card);
      } else {
        replaceChildren(bodySlot, renderOverview(statusData));
      }
      return;
    }

    if (viewState.tab === 'nodes' && nodesView) {
      nodesView.refresh();
    } else if (viewState.tab === 'incidents' && incidentsView) {
      incidentsView.refresh();
    } else if (viewState.tab === 'tools' && toolsView) {
      toolsView.refresh();
    } else if (viewState.tab === 'logs' && logsView) {
      logsView.refresh();
    } else if (viewState.tab === 'services') {
      var ae = document.activeElement;
      if (ae && bodySlot.contains(ae) && (ae.tagName === 'INPUT' || ae.tagName === 'SELECT')) {
        return;
      }
      replaceChildren(bodySlot, renderServices());
    } else if (viewState.tab === 'subscriptions') {
      replaceChildren(bodySlot, renderSubscriptions());
    } else {
      replaceChildren(bodySlot, renderOverview(statusData));
    }
  }

  function schedulePoll() {
    stopMonitoringPolling();
    pollTimer = setTimeout(function () {
      if (alive()) { loadAll(); }
    }, POLL_MS);
  }

  function fetchLegacyAll() {
    return Promise.all([
      fetchJson('/api/v1/monitoring/status'),
      fetchJson('/api/v1/monitoring/nodes')['catch'](function () { return { nodes: [] }; }),
      fetchJson('/api/v1/monitoring/services')['catch'](function () { return { groups: [] }; }),
      fetchJson('/api/v1/monitoring/switches')['catch'](function () { return { intents: [] }; }),
      fetchJson('/api/v1/monitoring/incidents')['catch'](function () { return { incidents: [] }; }),
      fetchJson('/api/v1/monitoring/logs')['catch'](function () { return { logs: [] }; })
    ]).then(function (res) {
      return {
        status: res[0],
        nodes: (res[1] && res[1].nodes) || [],
        services: (res[2] && res[2].groups) || [],
        switches: (res[3] && res[3].intents) || [],
        incidents: (res[4] && res[4].incidents) || [],
        logs: (res[5] && res[5].logs) || []
      };
    });
  }

  function loadAll() {
    if (loadingNow) { return; }
    loadingNow = true;
    fetchJson('/api/v1/monitoring/summary')['catch'](function () {
      return fetchLegacyAll();
    }).then(function (data) {
      loadingNow = false;
      if (!alive()) { return; }
      statusData = data && data.status ? data.status : null;
      nodesData = (data && data.nodes) || [];
      servicesData = (data && data.services) || [];
      if (data && data.service_targets) { serviceTargetsData = data.service_targets; }
      if (data && data.settings) { settingsData = data.settings; }
      if (data && Array.isArray(data.subscriptions)) { subscriptionsData = data.subscriptions; }
      if (data && typeof data.service_suggestions_count === 'number') {
        suggestionsCount = data.service_suggestions_count;
      }
      switchesData = (data && data.switches) || [];
      incidentsData = (data && data.incidents) || [];
      logsData = (data && data.logs) || [];
      loaded = true;
      syncView(false);
      schedulePoll();
    })['catch'](function (err) {
      loadingNow = false;
      if (!alive()) { return; }
      showError('Не удалось загрузить состояние мониторинга: ' + (err && err.message ? err.message : err));
      schedulePoll();
    });
  }

  syncView(true);
  loadAll();
}
