// Стартовая страница. Замеры и мониторинг обновляются независимо.
import { app, clearApp, el, fetchReading, fmtMbit, readings, viewGuard } from './app-core.js';
import { POLL_MS, cacheMonitoringSummary, describeState, memoryCard, monitoringCounts, snapshotAge } from './app-monitoring.js';
import { applyUpdatesBadge, refreshUpdatesBadge } from './app-updates.js';

var listeners = [];

export function stopActivity() {
  listeners.forEach(function (stop) { stop(); });
  listeners = [];
}

function link(path, label, cls) {
  var a = el('a', cls || 'act-link', label);
  a.href = path;
  a.setAttribute('data-link', '');
  return a;
}

function row(first, last) {
  var box = el('div', 'act-row');
  box.append(first, last);
  return box;
}

function value(text, unit) {
  var b = el('b', null, text == null ? '-' : String(text));
  if (unit && text != null) { b.appendChild(el('em', null, ' ' + unit)); }
  return b;
}

function drawMonitoring(slots, snap) {
  var st = snap.status;
  var state = describeState(st);
  var age = st.last_success_ts == null ? '' : ' · ' + snapshotAge(st, Date.now() - snap.time);
  var fresh = state.code === 'ok';
  slots.status.textContent = (fresh ? 'Мониторинг работает' : 'Мониторинг · ' + state.label) + age;
  slots.status.className = 'act-status ' + (fresh ? 'act-ok' : 'act-warn');
  var c = monitoringCounts(snap.nodes, snap.services, snap.incidents);
  var failed = c.failedNodes.length;
  var total = snap.nodes.length;
  var unknown = total - c.available - failed;
  var services = c.failedServices;
  var radar = snap.radar_new_count;
  var mem = memoryCard(st);
  var cards = [];

  function tile(path, label, number, sub, tone, ratio) {
    var visible = fresh || (path === '/monitoring' && state.code === 'memory');
    var a = link(path, null, 'act-tile');
    a.append(el('span', 'kpi-label', label), visible ? number : value('Нет данных'),
      el('small', null, visible ? sub : state.label));
    if (visible && tone) { a.classList.add('act-' + tone); }
    if (visible && Number.isFinite(ratio)) {
      var track = el('span', 'act-track');
      var fill = el('i');
      fill.style.width = Math.min(100, Math.max(0, 100 * ratio)) + '%';
      track.appendChild(fill);
      a.appendChild(track);
    }
    cards.push(a);
  }
  tile('/monitoring/nodes', 'Доступно нод', value(c.available, '/ ' + total),
    [failed && 'Не отвечают · ' + failed, unknown && 'Без данных · ' + unknown].filter(Boolean).join(' · ') ||
      (total ? 'Все отвечают' : 'Нет нод'),
    failed || unknown ? 'warn' : total ? 'ok' : '', c.available / total);
  tile('/monitoring/services', 'Сервисы', value(c.ok, '/ ' + c.checked),
    services.length ? 'Сбой · ' + services[0].group : !c.checked ? 'Нет активных проверок' :
      c.ok === c.checked ? 'Все доступны' : 'Ожидаем результаты',
    services.length ? 'bad' : c.ok !== c.checked ? 'warn' : c.checked ? 'ok' : '', c.ok / c.checked);
  tile('/monitoring/radar', 'Новых в радаре', value(radar || (snap.radar_enabled ? 0 : 'Выкл')),
    radar ? 'Маршруты найдены' : snap.radar_enabled ? 'Новых адресов нет' : 'Радар выключен', radar ? 'accent' : '');
  var ratio = st.rss_kib != null && st.max_rss_kib ? st.rss_kib / st.max_rss_kib : null;
  tile('/monitoring', mem[0], ratio == null ? value(mem[1]) :
    value(Math.round(st.rss_kib / 1024), '/ ' + Math.round(st.max_rss_kib / 1024) + ' МиБ'),
    mem[3] ? mem[2] : ratio == null ? 'Нет данных' : 'Занято ' + Math.round(100 * ratio) + '%',
    mem[3] ? 'warn' : 'accent', ratio);

  var rows = [];
  function issue(path, title, detail, tone) {
    var a = link(path, null, 'act-issue act-' + tone);
    var text = el('span', null, title);
    text.appendChild(el('small', null, detail));
    a.appendChild(text);
    rows.push(a);
  }
  if (!fresh) {
    issue('/monitoring', state.label, state.detail, 'warn');
  } else {
    if (services.length) {
      var first = services[0];
      issue('/monitoring/services', first.group + (first.status === 'partial' ? ' частично недоступен' : ' не открывается'),
        services.length > 1 ? 'Сервисов со сбоями · ' + services.length :
          first.route ? 'Текущий маршрут · ' + first.route : 'Проверить маршрут', 'bad');
    }
    if (failed) { issue('/monitoring/nodes', 'Не отвечают ноды · ' + failed, 'Открыть список нод', 'warn'); }
    if (radar) { issue('/monitoring/radar', 'Новых адресов · ' + radar, 'Посмотреть доступные маршруты', 'accent'); }
    if (!rows.length && c.active.length) {
      issue('/monitoring/incidents', 'Есть открытые инциденты', c.active[0].summary || 'Проверить подробности', 'warn');
    }
    if (!rows.length) {
      var pending = unknown || c.ok !== c.checked || (!total && !c.checked);
      issue('/monitoring', pending ? 'Проверки ещё не завершены' : 'Всё работает штатно',
        pending ? 'Нет результатов части проверок' : 'Сбоев и новых находок радара нет', pending ? 'warn' : 'ok');
    }
  }
  rows.unshift(row(el('h2', null, fresh && !failed && !services.length && !radar && !c.active.length ?
    'Проверки' : 'Требует внимания'), link('/monitoring', 'Все подробности →')));
  if (fresh) {
    rows.push(row(el('small', null, 'Открытых инцидентов · ' + c.active.length), link('/monitoring/incidents', 'К инцидентам →')));
  }
  replaceContent(slots.tiles, cards);
  replaceContent(slots.attention, rows);
}

// Опрос не должен сбрасывать клавиатурный фокус со ссылки.
function replaceContent(box, items) {
  var focused = box.contains(document.activeElement) ? document.activeElement.getAttribute('href') : null;
  box.replaceChildren(...items);
  if (focused) {
    var next = Array.from(box.querySelectorAll('a')).find(function (a) { return a.getAttribute('href') === focused; });
    if (next) { next.focus({ preventScroll: true }); }
  }
}

function drawStats(box, data) {
  var last = data.last_run;
  var title = 'Последний замер';
  if (last && last.iso) { title += ' · ' + last.iso.replace(/^\d{4}-\d\d-\d\d[T ](\d\d:\d\d).*/, '$1'); }
  var items = [row(el('h2', null, title), link('/stats', 'К статистике →'))];
  if (last) {
    var result = link('/stats', null, 'act-result');
    function metric(label, val) {
      var cell = el('span');
      cell.append(el('span', 'kpi-label', label), val);
      result.appendChild(cell);
    }
    function speed(bytes) { return bytes == null ? value(null) : value(fmtMbit(bytes), 'Мбит/с'); }
    metric('Канал', speed(last.channel_bytes));
    metric('Порог', speed(last.threshold_bytes));
    metric('Живых нод', value(last.alive, '/ ' + last.total));
    metric('Победителей', value(last.winners));
    items.push(result);
    if (last.status && last.status !== 'ok') { items.push(el('small','act-warn','Замер завершился с ошибкой')); }
  } else {
    items.push(el('p', 'hint', 'Замеров пока нет.'));
  }
  var runsCount = data.runs && typeof data.runs.count === 'number' ? data.runs.count : 0;
  items.push(row(el('small', null, 'Прогонов в истории · ' + runsCount), link('/stats/nodes', 'К нодам →')));
  replaceContent(box, items);
}

function watch(url, interval, cached, save, paint, failed) {
  var alive = viewGuard();
  var timer, busy = false;
  function refresh() {
    clearTimeout(timer);
    if (!alive() || document.hidden || busy) { return; }
    var snap = cached();
    var delay = snap && snap.time + interval - Date.now();
    if (delay > 0) {
      paint(snap.data);
      timer = setTimeout(refresh, delay);
      return;
    }
    var cache = readings;
    busy = true;
    fetchReading(url).then(function (data) {
      if (!alive() || cache !== readings) { return; }
      paint(save(cache, data));
    })['catch'](function () {
      if (!alive() || cache !== readings) { return; }
      var retry = el('button', 'small', 'Повторить');
      retry.type = 'button';
      retry.addEventListener('click', refresh);
      failed(retry);
    }).then(function () {
      busy = false;
      if (alive() && !document.hidden) { timer = setTimeout(refresh, cache === readings ? interval : 0); }
    });
  }
  document.addEventListener('visibilitychange', refresh);
  listeners.push(function () {
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', refresh);
  });
  refresh();
}

export function renderActivity() {
  clearApp();
  var root = el('div', 'activity');
  var status = link('/monitoring', 'Загрузка мониторинга…');
  var tiles = el('div', 'act-grid');
  var attention = el('section', 'act-panel', 'Загрузка проверок…');
  var stats = el('section', 'act-panel', 'Загрузка замеров…');
  var updates = link('/updates', null, 'act-row act-panel act-updates');
  updates.id = 'kpiUpdateTile';
  var version = el('span', null, 'Нет данных');
  version.id = 'kpiUpdateTileValue';
  updates.append(el('span', null, 'Обновления'), version);
  var right = el('div', 'act-stack');
  right.append(stats, updates);
  var split = el('div', 'act-split');
  split.append(attention, right);
  root.append(row(el('h1', null, 'Активность'), status), tiles, split);
  app.appendChild(root);
  applyUpdatesBadge();

  watch('/api/v1/monitoring/summary', POLL_MS, function () {
    var snap = readings.monFull;
    return snap && { time: snap.time, data: snap };
  }, cacheMonitoringSummary, function (snap) {
    drawMonitoring({ status: status, tiles: tiles, attention: attention }, snap);
    refreshUpdatesBadge();
  }, function (retry) {
    status.className = 'act-status act-warn';
    status.textContent = 'Мониторинг недоступен';
    tiles.replaceChildren();
    attention.replaceChildren(row(el('span', null, 'Не удалось получить снимок'), retry));
  });

  watch('/api/stats', 60000, function () {
    return !readings.statsDirty && readings.stats && { time: readings.statsTime, data: readings.stats };
  }, function (cache, data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) { throw new Error('Некорректная статистика'); }
    cache.stats = data;
    cache.statsTime = Date.now();
    cache.statsDirty = false;
    return data;
  }, function (data) { drawStats(stats, data); }, function (retry) {
    stats.replaceChildren(row(el('span', null, 'Не удалось загрузить замеры'), retry));
  });
}
