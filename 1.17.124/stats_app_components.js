// Карточка «Компоненты» раздела «Обновления»: версии ядра mihomo, zashboard
// и xkeen, проверка и обновление ядра/zashboard (/api/components/*).
// Обновление самого проекта - в stats_app_updates.js, здесь его нет.

import { card, el, fetchJson, showFormMessage } from './app-core.js';

var COMPONENT_ORDER = ['mihomo', 'zashboard', 'xkeen'];
var COMPONENT_TITLES = { mihomo: 'Ядро mihomo', zashboard: 'Zashboard', xkeen: 'XKeen' };
var CONFIRM_TEXTS = {
  mihomo: 'Обновить ядро mihomo? Прокси и замеры скорости кратко прервутся. Если ядро не поднимется, прежняя версия вернётся сама.',
  zashboard: 'Обновить zashboard?'
};
var JOB_POLL_MS = 2000;
var jobPollTimer = null;

export function stopComponentsPolling() {
  if (jobPollTimer) { clearInterval(jobPollTimer); jobPollTimer = null; }
}

// data - ответ /api/components/status. «Есть обновление» хоть у одного
// компонента (включая индикатор xkeen): по этому правилу считаются бейдж в
// меню и плитка на /stats (см. refreshUpdatesBadge в app-updates.js).
export function componentsAvailable(data) {
  var items = data && data.components && data.components.items;
  if (!items) { return false; }
  return COMPONENT_ORDER.some(function (key) { return !!(items[key] && items[key].available); });
}

// components - поле components из ответа status (или null). Три строки в
// фиксированном порядке; без данных строка получает tone 'muted'.
export function componentRows(components) {
  var items = (components && components.items) || {};
  return COMPONENT_ORDER.map(function (key) {
    var it = items[key] || {};
    var status; var tone;
    if (it.error) { status = it.error; tone = 'err'; }
    else if (it.available) { status = 'Доступно обновление'; tone = 'warn'; }
    else if (it.installed && it.latest) { status = 'Актуально'; tone = 'ok'; }
    else if (!it.installed && it.latest) { status = 'Версия не определена'; tone = 'muted'; }
    else { status = 'Нет данных'; tone = 'muted'; }
    var canApply = !!it.can_apply && !it.error && (!!it.available || (!it.installed && !!it.latest));
    return {
      key: key,
      title: COMPONENT_TITLES[key],
      installed: it.installed || 'неизвестна',
      latest: it.latest || '-',
      channel: it.channel || null,
      status: status,
      tone: tone,
      canApply: canApply,
      note: key === 'xkeen' ? 'Обновляется вручную по SSH.' : ''
    };
  });
}

function renderConsole(pre, text) {
  while (pre.firstChild) { pre.removeChild(pre.firstChild); }
  var lines = String(text || '').split('\n');
  lines.forEach(function (line, i) {
    if (line === '' && i === lines.length - 1) { return; }
    pre.appendChild(el('div', 'log-line' + (line.indexOf('ОШИБКА') >= 0 ? ' err' : ''), line === '' ? ' ' : line));
  });
  pre.scrollTop = pre.scrollHeight;
}

function buildTable(rows, onApply, busy) {
  var wrap = el('div', 'table-wrap component-table-wrap');
  var table = el('table', 'component-table');
  var columns = ['Компонент', 'Установлено', 'Последняя', 'Статус', ''];
  var head = el('tr');
  columns.forEach(function (t) {
    var th = el('th', null, t);
    th.setAttribute('scope', 'col');
    head.appendChild(th);
  });
  table.createTHead().appendChild(head);
  var body = table.createTBody();
  rows.forEach(function (r) {
    var tr = el('tr');
    var name = el('td', 'component-name', r.title + (r.channel ? ' (' + r.channel + ')' : ''));
    if (r.note) { name.appendChild(el('div', 'hint', r.note)); }
    tr.appendChild(name);
    [r.installed, r.latest].forEach(function (version, i) {
      var cell = el('td', 'component-version');
      var label = el('span', 'component-label', columns[i + 1]);
      label.setAttribute('aria-hidden', 'true');
      cell.appendChild(label);
      cell.appendChild(document.createTextNode(version));
      tr.appendChild(cell);
    });
    var status = el('td', 'component-status');
    status.appendChild(el('span', 'component-state ' + r.tone, r.status));
    tr.appendChild(status);
    var act = el('td');
    if (r.canApply) {
      var b = el('button', 'submit secondary', 'Обновить');
      b.setAttribute('aria-label', 'Обновить ' + r.title);
      b.type = 'button';
      b.disabled = !!busy;
      b.addEventListener('click', function () { onApply(r.key); });
      act.appendChild(b);
    }
    tr.appendChild(act);
    body.appendChild(tr);
  });
  wrap.appendChild(table);
  return wrap;
}

// onChanged - вызывается после проверки и после завершения обновления
// (app-updates.js пересчитывает бейдж и плитку).
export function buildComponentsCard(onChanged) {
  var c = card('Компоненты');
  var body = el('div');
  c.appendChild(body);
  var changed = function () { if (onChanged) { onChanged(); } };

  function clear() { while (body.firstChild) { body.removeChild(body.firstChild); } }

  function showProgress(name) {
    clear();
    body.appendChild(el('h2', null, 'Компоненты'));
    var status = el('p', 'hint', 'Обновление ' + (COMPONENT_TITLES[name] || name) + ': выполняется...');
    var pre = el('pre', 'update-console');
    body.appendChild(status);
    body.appendChild(pre);
    stopComponentsPolling();
    function tick() {
      if (!document.body.contains(c)) { stopComponentsPolling(); return; }
      fetchJson('/api/components/status').then(function (data) {
        if (!document.body.contains(c)) { stopComponentsPolling(); return; }
        renderConsole(pre, data.log);
        var job = data.job;
        if (!job || job.state === 'running') { return; }
        stopComponentsPolling();
        load(job.state === 'error' ? 'Обновление не выполнено: ' + (job.error || 'неизвестная ошибка') : 'Обновление выполнено.', job.state === 'error' ? 'err' : 'ok');
        changed();
      })['catch'](function () {
        if (!document.body.contains(c)) { stopComponentsPolling(); return; }
        status.textContent = 'Нет ответа от панели, жду...';
      });
    }
    tick();
    jobPollTimer = setInterval(tick, JOB_POLL_MS);
  }

  function apply(name) {
    if (!window.confirm(CONFIRM_TEXTS[name] || 'Обновить?')) { return; }
    fetchJson('/api/components/apply?name=' + encodeURIComponent(name), { method: 'POST' }).then(function () {
      if (!document.body.contains(c)) { return; }
      showProgress(name);
    })['catch'](function (err) {
      if (!document.body.contains(c)) { return; }
      showFormMessage(body, 'Не удалось запустить обновление: ' + err.message, 'err');
    });
  }

  function render(data, msg, kind) {
    clear();
    var comps = data && data.components;
    var rows = componentRows(comps);
    var availCount = rows.filter(function (r) { return r.tone === 'warn'; }).length;

    var head = el('div', 'upd-card-head');
    var headText = el('div', 'upd-card-head-text');
    var title = el('h2', null, 'Компоненты');
    if (availCount > 0) {
      var suffix = availCount === 1 ? ' обновление' : ' обновления';
      title.appendChild(el('span', 'mon-pill mon-pill-warn', availCount + suffix));
    }
    headText.appendChild(title);
    headText.appendChild(el('p', 'hint', comps && comps.checked_at
      ? 'Последняя проверка: ' + comps.checked_at + '.'
      : 'Проверок ещё не было.'));
    head.appendChild(headText);

    var act = el('div', 'upd-card-act');
    var checkBtn = el('button', 'submit secondary', 'Проверить компоненты');
    checkBtn.type = 'button';
    checkBtn.addEventListener('click', function () {
      checkBtn.disabled = true;
      fetchJson('/api/components/check', { method: 'POST' }).then(function () { load(); changed(); })
        ['catch'](function (err) {
          showFormMessage(body, 'Не удалось проверить: ' + err.message, 'err');
          checkBtn.disabled = false;
        });
    });
    act.appendChild(checkBtn);
    head.appendChild(act);
    body.appendChild(head);

    if (msg) { showFormMessage(body, msg, kind); }
    body.appendChild(buildTable(rows, apply, false));
  }

  function load(msg, kind) {
    fetchJson('/api/components/status').then(function (data) {
      if (!document.body.contains(c)) { return; }
      if (data && data.job && data.job.state === 'running') { showProgress(data.job.name); return; }
      render(data, msg, kind);
    })['catch'](function (err) {
      if (!document.body.contains(c)) { return; }
      clear();
      body.appendChild(el('h2', null, 'Компоненты'));
      body.appendChild(el('p', 'msg-err', 'Не удалось загрузить компоненты: ' + err.message));
    });
  }

  var initialTitle = c.querySelector('h2');
  if (initialTitle) { initialTitle.remove(); }
  body.appendChild(el('h2', null, 'Компоненты'));
  body.appendChild(el('p', 'hint', 'Загрузка...'));
  load();
  return c;
}
