// Вкладка «Журнал» (/log): живой журнал speedtest2.sh и службы.

import { app, card, clearApp, el, fetchJson, readings, showRefresh, viewGuard } from './app-core.js';

// ----- вкладка «Журнал» (/log): живой журнал speedtest2.sh и службы -----
// Пока вкладка открыта, раз в LOG_POLL_MS опрашиваем /api/log (см.
// live_log_poll() в stats_httpd.py): сам опрос и включает сбор строк в
// /tmp, без опроса сервер через ~30 с прекращает сбор и удаляет файл.
// gen/offset - с какого места дочитывать; при обрыве связи опрос просто
// повторяется с тем же местом, а при смене поколения (обрезка журнала,
// перезапуск сервера, долгий перерыв) сервер отвечает reset, и вывод
// перерисовывается с затравки. Строки выводятся только через textContent
// (el()), без innerHTML - содержимое журнала в браузере не исполняется.
var LOG_POLL_MS = 2000;
var LOG_RETRY_MS = 5000;
var MON_LOG_POLL_MS = 15000;
var LOG_MAX_LINES = 2000;
var logPollTimer = null;
var logView = null;
var monLogPollTimer = null;

export function stopLogPolling() {
  if (logPollTimer) { clearTimeout(logPollTimer); logPollTimer = null; }
  if (monLogPollTimer) { clearTimeout(monLogPollTimer); monLogPollTimer = null; }
  logView = null;
}

function logLineClass(line) {
  if (line.indexOf('--- ') === 0) { return 'log-line sep'; }
  if (/ERROR|WARN|FAIL|ошибк/i.test(line)) { return 'log-line err'; }
  return 'log-line';
}

function appendLogText(view, text) {
  if (!text) { return; }
  var lines = String(text).split('\n');
  if (lines[lines.length - 1] === '') { lines.pop(); }
  lines.forEach(function (line) {
    view.pre.appendChild(el('div', logLineClass(line), line === '' ? ' ' : line));
    view.lines.push(line);
  });
  while (view.pre.childNodes.length > LOG_MAX_LINES) { view.pre.removeChild(view.pre.firstChild); }
  if (view.lines.length > LOG_MAX_LINES) {
    view.lines.splice(0, view.lines.length - LOG_MAX_LINES);
  }
}

function scheduleLogPoll(view, delay) {
  if (logView !== view) { return; }
  logPollTimer = setTimeout(function () { logPollTick(view); }, delay);
}

function logPollTick(view) {
  logPollTimer = null;
  if (logView !== view) { return; }
  var url = '/api/log?gen=' + encodeURIComponent(view.gen) + '&offset=' + view.offset;
  fetchJson(url).then(function (data) {
    if (logView !== view) { return; }
    var atBottom = view.pre.scrollHeight - view.pre.scrollTop - view.pre.clientHeight < 24;
    if (data.reset) {
      while (view.pre.firstChild) { view.pre.removeChild(view.pre.firstChild); }
      view.lines = [];
      appendLogText(view, data.seed);
    }
    appendLogText(view, data.text);
    view.gen = data.gen || '';
    view.offset = typeof data.offset === 'number' ? data.offset : 0;
    readings.runLogSnap = { gen: view.gen, offset: view.offset, lines: view.lines.slice() };
    view.status.textContent = 'Журнал обновляется, пока открыта эта вкладка.';
    view.status.className = 'hint';
    if (view.autoScroll.checked && (atBottom || data.reset)) { view.pre.scrollTop = view.pre.scrollHeight; }
    scheduleLogPoll(view, data.more ? 0 : LOG_POLL_MS);
  })['catch'](function (err) {
    if (logView !== view) { return; }
    view.status.textContent = 'Нет связи с роутером (' + err.message + '), повтор через ' + (LOG_RETRY_MS / 1000) + ' с...';
    view.status.className = 'hint msg-err';
    scheduleLogPoll(view, LOG_RETRY_MS);
  });
}

export function renderLog() {
  stopLogPolling();
  clearApp();
  var c = card('Журнал');
  var bar = el('div', 'log-bar');
  var status = el('p', 'hint', 'Подключение...');
  status.setAttribute('role', 'status');
  bar.appendChild(status);
  var row = el('div', 'row-checkbox log-auto');
  var auto = el('input');
  auto.type = 'checkbox';
  auto.setAttribute('role', 'switch');
  auto.id = 'logAutoScroll';
  auto.checked = true;
  row.appendChild(auto);
  var autoLabel = el('label', null, 'Автопрокрутка');
  autoLabel.setAttribute('for', 'logAutoScroll');
  row.appendChild(autoLabel);
  bar.appendChild(row);
  c.appendChild(bar);
  var pre = el('div', 'update-console live-log');
  pre.setAttribute('role', 'log');
  pre.setAttribute('aria-live', 'polite');
  c.appendChild(pre);
  app.appendChild(c);
  var snap = readings.runLogSnap;
  var view = {
    gen: snap ? snap.gen : '',
    offset: snap ? snap.offset : 0,
    lines: [],
    pre: pre,
    status: status,
    autoScroll: auto
  };
  if (snap && snap.lines && snap.lines.length) {
    snap.lines.forEach(function (line) {
      pre.appendChild(el('div', logLineClass(line), line === '' ? ' ' : line));
      view.lines.push(line);
    });
    pre.scrollTop = pre.scrollHeight;
    status.textContent = 'Журнал обновляется, пока открыта эта вкладка.';
  }
  logView = view;
  logPollTick(view);
}

function fmtMonLogTs(ts) {
  if (!ts) { return '-'; }
  var d = new Date(Number(ts) * 1000);
  if (!isFinite(d.getTime())) { return '-'; }
  var p = function (n) { return (n < 10 ? '0' : '') + n; };
  return p(d.getDate()) + '.' + p(d.getMonth() + 1) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

// Страница «Журнал -> Мониторинг» (/log/monitoring): журнал фонового
// воркера мониторинга (/api/v1/monitoring/logs).
export function renderMonitoringLog() {
  stopLogPolling();
  clearApp();
  var alive = viewGuard();
  var c = card();
  var top = el('div', 'mon-head-row');
  var heading = el('h2', null, 'Журнал воркера мониторинга');
  top.appendChild(heading);
  var refBtn = el('button', 'small', 'Обновить');
  refBtn.type = 'button';
  top.appendChild(refBtn);
  c.appendChild(top);
  var status = el('p', 'hint', 'Загрузка журнала…');
  status.setAttribute('role', 'status');
  c.appendChild(status);
  var pre = el('pre', 'mon-log-box');
  pre.setAttribute('role', 'log');
  pre.setAttribute('aria-live', 'polite');
  c.appendChild(pre);
  app.appendChild(c);

  function paintMonLogs(data) {
    var logs = (data && data.logs) || [];
    heading.textContent = 'Журнал воркера мониторинга (' + logs.length + ')';
    var prevTop = pre.scrollTop;
    if (!logs.length) {
      pre.textContent = 'Записей журнала пока нет.';
    } else {
      pre.textContent = logs.slice().reverse().map(function (entry) {
        return '[' + fmtMonLogTs(entry.ts) + '] [' + String(entry.level || 'info').toUpperCase() + '] ' + (entry.message || '');
      }).join('\n');
    }
    pre.scrollTop = prevTop;
    status.className = 'hint';
    status.textContent = 'Обновляется каждые 15 с, пока открыта вкладка.';
  }

  function load(background) {
    if (!alive()) { return; }
    if (monLogPollTimer) { clearTimeout(monLogPollTimer); monLogPollTimer = null; }
    if (background) { showRefresh(true); }
    refBtn.disabled = true;
    fetchJson('/api/v1/monitoring/logs').then(function (data) {
      refBtn.disabled = false;
      if (!alive()) { return; }
      if (background) { showRefresh(false); }
      readings.monLogSnap = data;
      paintMonLogs(data);
      monLogPollTimer = setTimeout(function () { load(false); }, MON_LOG_POLL_MS);
    })['catch'](function (err) {
      refBtn.disabled = false;
      if (!alive()) { return; }
      if (background) { showRefresh(false); }
      status.className = 'hint msg-err';
      status.textContent = 'Не удалось загрузить журнал: ' + (err && err.message ? err.message : err);
      monLogPollTimer = setTimeout(function () { load(false); }, MON_LOG_POLL_MS);
    });
  }

  refBtn.addEventListener('click', function () { load(false); });
  if (readings.monLogSnap) {
    paintMonLogs(readings.monLogSnap);
    load(true);
  } else {
    load(false);
  }
}
