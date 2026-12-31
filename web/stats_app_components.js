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

function componentLine(r, onApply) {
  var line = el('div', 'upd-part');
  var info = el('div', 'upd-part-info');
  var name = el('strong', null, r.key === 'mihomo' ? 'mihomo' : r.title);
  if (r.channel) {
    name.title = r.channel;
    name.appendChild(el('small', 'upd-channel', ' ' + r.channel));
  }
  info.appendChild(name);
  var version = r.installed;
  if (r.latest !== '-' && r.latest !== r.installed) { version += ' → ' + r.latest; }
  info.appendChild(el('span', 'upd-version', version));
  line.appendChild(info);
  var action;
  if (r.key === 'xkeen' && r.tone === 'warn') {
    action = el('button', 'theme-btn', 'По SSH');
    action.title = r.note;
    action.onclick = function () { window.alert(r.note); };
  } else if (r.canApply && r.key !== 'xkeen') {
    action = el('button', 'theme-btn upd-install', 'Обновить');
    action.setAttribute('aria-label', 'Обновить ' + r.title);
    action.onclick = function () { onApply(r.key); };
  } else {
    action = el('span', 'upd-part-status ' + r.tone, r.tone === 'err' ? 'Ошибка' : r.status);
  }
  line.appendChild(action);
  if (r.tone === 'err') { line.appendChild(el('div', 'upd-part-error', r.status)); }
  return line;
}

// onChanged - вызывается после проверки и после завершения обновления
// (app-updates.js пересчитывает бейдж и плитку).
export function buildComponentsCard(onChanged) {
  var c = card();
  c.classList.add('upd-components');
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

    var fold = el('details', 'upd-fold');
    fold.open = true;
    var title = el('summary', null, 'Компоненты');
    if (availCount) { title.appendChild(el('span', 'mon-pill mon-pill-warn', String(availCount))); }
    fold.appendChild(title);
    body.appendChild(fold);
    rows.forEach(function (row) { fold.appendChild(componentLine(row, apply)); });
    var footer = el('div', 'upd-part upd-part-footer');
    var checked = comps && comps.checked_at;
    var stamp = el('span', 'hint', checked ? 'Проверено в ' + checked.slice(11, 16) : 'Ещё не проверяли');
    stamp.title = checked || '';
    footer.appendChild(stamp);
    var checkBtn = el('button', 'upd-part-check', 'Проверить');
    checkBtn.setAttribute('aria-label', 'Проверить компоненты');
    checkBtn.type = 'button';
    checkBtn.addEventListener('click', function () {
      checkBtn.disabled = true;
      fetchJson('/api/components/check', { method: 'POST' }).then(function () { load(); changed(); })
        ['catch'](function (err) {
          showFormMessage(body, 'Не удалось проверить: ' + err.message, 'err');
          checkBtn.disabled = false;
        });
    });
    footer.appendChild(checkBtn);
    fold.appendChild(footer);
    if (msg) { showFormMessage(body, msg, kind); }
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

  body.appendChild(el('h2', null, 'Компоненты'));
  body.appendChild(el('p', 'hint', 'Загрузка...'));
  load();
  return c;
}
