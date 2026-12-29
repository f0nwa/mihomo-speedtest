// Раздел «Статистика» (/stats): KPI, кнопка запуска, живой прогресс,
// лента доступности по нодам и таблица доступности нод.

import { app, bytesToMbit, card, clearApp, el, fetchJson, fetchReading, fmtMbit, invalidateStats, readings, showRefresh, warnRefresh, setLoading, showError, showNotYetMoved, statusLabel, viewGuard } from './app-core.js';
import { applyUpdatesBadge } from './app-updates.js';
import { describeState } from './app-monitoring.js';

// ----- строка состояния прогона с кнопкой "Запустить сейчас" -----
//
// Узкая панель над KPI: состояние (идёт прогон / нет), время последнего
// прогона, число прогонов в истории и кнопка ручного запуска. Пока идёт
// прогон, updateProgressCard() пишет сюда состояние замеров скорости и
// двигает полосу прогресса под панелью (см. runBar ниже).

// Source labels are display metadata; node identities and test history stay unchanged.
var nodeProviders = {};
var nodeSources = {};
var nodeSelection = { provider: '', protocol: '' };
var nodeBreakdownBy = 'provider';
function providerLabel(name) {
  var sources = Object.prototype.hasOwnProperty.call(nodeProviders, name) ? nodeProviders[name] : null;
  return Array.isArray(sources) && sources.length ? sources.join(' / ') : 'Провайдер неизвестен';
}
function nodeLabel(name) { return String(name || '') + ' · ' + providerLabel(name); }
var lastStatsScrollY = 0;
function nodeCell(name) {
  var cell = el('td', 'node-cell');
  cell.appendChild(el('div', 'node-name', name));
  var sub = el('div', 'node-sub-row');
  sub.appendChild(el('small', 'node-provider', providerLabel(name)));
  var link = el('a', 'mon-node-link', 'Мониторинг');
  link.href = '/monitoring/nodes?node=' + encodeURIComponent(String(name || ''));
  link.setAttribute('data-link', '');
  link.addEventListener('click', function () { lastStatsScrollY = window.scrollY || 0; });
  sub.appendChild(link);
  cell.appendChild(sub);
  return cell;
}

function sourcesForNode(name) {
  var sources = Object.prototype.hasOwnProperty.call(nodeSources, name) ? nodeSources[name] : null;
  return Array.isArray(sources) && sources.length ? sources : [{ provider: 'Провайдер неизвестен', protocol: 'Протокол неизвестен' }];
}
function sourceSelected(source) {
  return (!nodeSelection.provider || source.provider === nodeSelection.provider) &&
    (!nodeSelection.protocol || source.protocol === nodeSelection.protocol);
}
function nodeSelected(name) { return sourcesForNode(name).some(sourceSelected); }
function filteredNodeRows(rows, counts) {
  var query = stabilityQuery.trim().toLowerCase();
  return rows.filter(function (r) {
    if (!nodeSelected(r.name) || (query && nodeLabel(r.name).toLowerCase().indexOf(query) < 0)) { return false; }
    var group = stabilityGroup(r.status);
    // Счётчик показывает, сколько нод вернёт включение статуса.
    if (counts) { counts[group]++; }
    return stabilityFilter[group];
  });
}
function summarizeNodes(rows, dimension) {
  var groups = Object.create(null);
  rows.forEach(function (r) {
    var seen = Object.create(null);
    sourcesForNode(r.name).filter(sourceSelected).forEach(function (source) {
      var key = source[dimension];
      if (seen[key]) { return; }
      seen[key] = true;
      var g = groups[key] || (groups[key] = { name: key, total: 0, alive: 0, skipped: 0,
        measured: 0, speedSum: 0, bestSpeed: null, pingCount: 0, pingSum: 0 });
      g.total++;
      if (r.status === 'alive') { g.alive++; }
      if (r.status !== 'alive' && r.status !== 'down') { g.skipped++; }
      if (typeof r.last_speed_bytes === 'number' && isFinite(r.last_speed_bytes) && r.last_speed_bytes >= 0) {
        g.measured++; g.speedSum += r.last_speed_bytes;
        g.bestSpeed = g.bestSpeed === null ? r.last_speed_bytes : Math.max(g.bestSpeed, r.last_speed_bytes);
      }
      if (typeof r.avg_delay_ms === 'number' && isFinite(r.avg_delay_ms) && r.avg_delay_ms >= 0) {
        g.pingCount++; g.pingSum += r.avg_delay_ms;
      }
    });
  });
  return Object.keys(groups).sort(function (a, b) { return a.localeCompare(b); }).map(function (key) {
    var g = groups[key];
    g.avgSpeed = g.measured ? g.speedSum / g.measured : null;
    g.avgPing = g.pingCount ? g.pingSum / g.pingCount : null;
    return g;
  });
}
function buildNodeBreakdown() {
  var wrap = el('div', 'node-breakdown');
  var bar = el('div', 'node-breakdown-bar');
  var label = el('label', 'node-select', 'Разбивка');
  var select = el('select');
  select.setAttribute('aria-label', 'Группировать статистику');
  [['provider', 'По провайдерам'], ['protocol', 'По протоколам']].forEach(function (item) {
    var option = el('option', null, item[1]); option.value = item[0]; select.appendChild(option);
  });
  select.value = nodeBreakdownBy;
  label.appendChild(select); bar.appendChild(label); wrap.appendChild(bar);
  var box = el('div', 'table-scroll');
  box.tabIndex = 0;
  box.setAttribute('role', 'region');
  box.setAttribute('aria-label', 'Сводка по выбранным нодам');
  wrap.appendChild(box);
  wrap.appendChild(el('p', 'hint', 'Для скорости берём последний замер каждой ноды. Средние значения считаем только по нодам с данными.'));
  var currentRows = [];
  function update(rows) {
    currentRows = rows;
    while (box.firstChild) { box.removeChild(box.firstChild); }
    var summary = summarizeNodes(rows, nodeBreakdownBy);
    var table = el('table', 'node-summary-table');
    var head = el('thead'); var tr = el('tr');
    [nodeBreakdownBy === 'provider' ? 'Провайдер' : 'Протокол', 'Нод', 'Доступны', 'Не проверены',
      'Измерено', 'Средняя скорость, Мбит/с', 'Лучшая скорость, Мбит/с', 'Средний пинг, мс'].forEach(function (title, idx) {
      var th = el('th', idx > 0 ? 'col-num' : null, title);
      th.setAttribute('scope', 'col');
      tr.appendChild(th);
    });
    head.appendChild(tr); table.appendChild(head);
    var body = el('tbody');
    summary.forEach(function (g) {
      var row = el('tr');
      [g.name, String(g.total), g.alive + '/' + g.total, String(g.skipped), String(g.measured),
        fmtMbit(g.avgSpeed), fmtMbit(g.bestSpeed), g.avgPing === null ? '-' : String(Math.round(g.avgPing))].forEach(function (text, idx) {
        row.appendChild(el('td', idx > 0 ? 'col-num' : null, text));
      });
      body.appendChild(row);
    });
    table.appendChild(body); box.appendChild(table);
  }
  select.addEventListener('change', function () { nodeBreakdownBy = select.value; update(currentRows); });
  return { element: wrap, update: update };
}

var runBar = null;

function renderRunBar(container, onRunning, lastRun, runsCount) {
  // onRunning() - необязательный колбэк, вызывается, когда обнаружился
  // (при открытии страницы) или только что начался активный прогон -
  // им пользуется startProgressPolling() ниже (карточка "Идёт прогон").
  // lastRun/runsCount не передаются, когда /api/stats ещё не готов -
  // тогда в панели только состояние и кнопка.
  var bar = el('div', 'run-bar');
  var row = el('div', 'run-bar-row');
  var state = el('span', 'run-state');
  state.appendChild(el('span', 'run-led'));
  var stateText = el('span', null, 'Проверяем состояние...');
  state.appendChild(stateText);
  row.appendChild(state);
  function metaItem(label, value) {
    var m = el('span', 'run-meta', label);
    m.appendChild(el('b', null, value));
    return m;
  }
  var metaLast = metaItem('Последний прогон: ', '');
  var metaCount = metaItem('Прогонов в истории: ', '');
  function setMeta(lastRun, runsCount) {
    var lastRunText = 'ещё не было';
    if (lastRun && lastRun.iso) {
      lastRunText = lastRun.iso;
      if (lastRun.status && lastRun.status !== 'ok') {
        var statusDesc = {
          no_alive: 'нет доступных нод',
          no_candidates: 'нет кандидатов',
          no_winners: 'нет быстрых нод',
          core_failed: 'ошибка ядра',
          validation_failed: 'ошибка валидации',
          publish_failed: 'ошибка записи'
        };
        var desc = statusDesc[lastRun.status] || lastRun.status;
        lastRunText += ' (' + desc + ')';
      }
    }
    metaLast.lastChild.textContent = lastRunText;
    metaCount.lastChild.textContent = String(runsCount);
  }
  if (runsCount !== undefined) {
    setMeta(lastRun, runsCount);
    row.appendChild(metaLast);
    row.appendChild(metaCount);
  }
  var btn = el('button', 'submit', '\u25B6 Запустить сейчас');
  btn.type = 'button';
  var detailsBtn = el('button', 'theme-btn', 'Показать замеры по нодам');
  detailsBtn.type = 'button';
  detailsBtn.hidden = true;
  detailsBtn.setAttribute('aria-controls', 'run-node-results');
  detailsBtn.setAttribute('aria-expanded', 'false');
  row.appendChild(detailsBtn);
  row.appendChild(btn);
  var track = el('div', 'run-progress');
  var fill = el('div', 'run-progress-fill');
  track.appendChild(fill);
  track.hidden = true;
  bar.appendChild(row);
  bar.appendChild(track);
  container.appendChild(bar);

  var running = false;
  detailsBtn.addEventListener('click', function () {
    if (!progressCardEl) { return; }
    progressCardEl.hidden = !progressCardEl.hidden;
    detailsBtn.textContent = progressCardEl.hidden ? 'Показать замеры по нодам' : 'Скрыть замеры по нодам';
    detailsBtn.setAttribute('aria-expanded', progressCardEl.hidden ? 'false' : 'true');
  });
  function setRunning(on, text) {
    running = on;
    bar.classList.toggle('running', on);
    track.hidden = !on;
    if (!on) { fill.style.width = '0'; }
    btn.disabled = on;
    btn.textContent = on ? 'Идёт прогон...' : '\u25B6 Запустить сейчас';
    stateText.textContent = text || (on ? 'Идёт прогон' : 'Прогонов сейчас нет');
  }

  runBar = {
    setMeta: setMeta,
    showDetails: function () { detailsBtn.hidden = false; },
    progress: function (tested, total, measuring) {
      if (!running) { setRunning(true); }
      if (!measuring) {
        stateText.textContent = 'Замеры завершены, обрабатываем результаты...';
        fill.style.width = '100%';
      } else if (total > 0) {
        stateText.textContent = 'Проверка скорости: ' + tested + ' из ' + total + ' нод';
        fill.style.width = Math.min(100, Math.round(tested / total * 100)) + '%';
      }
    }
  };

  var alive = viewGuard();
  var generation = statsGeneration;

  btn.disabled = true;
  fetchJson('/api/run').then(function (d) {
    if (!alive() || generation !== statsGeneration) { return; }
    setRunning(!!d.running);
    if (d.running && onRunning) { onRunning(); }
  })['catch'](function (err) {
    if (!alive() || generation !== statsGeneration) { return; }
    stateText.textContent = 'Не удалось узнать статус: ' + err.message;
    btn.disabled = false;
  });

  btn.addEventListener('click', function () {
    btn.disabled = true;
    fetchJson('/api/run', { method: 'POST' }).then(function (d) {
      if (!alive() || generation !== statsGeneration) { return; }
      setRunning(!!d.running, d.started ? 'Прогон запущен' : (d.running ? 'Прогон уже шёл, новый не запускался' : null));
      if (d.running && onRunning) { onRunning(); }
    })['catch'](function (err) {
      if (!alive() || generation !== statsGeneration) { return; }
      setRunning(false, 'Не удалось запустить: ' + err.message);
    });
  });
}

// ----- живой прогресс скоростного теста по нодам ТЕКУЩЕГО прогона
// (/api/progress) -----
//
// У /api/progress нет отдельного признака "прогона нет вовсе" (до первого
// прогона сервер отвечает {}) - поэтому "идёт ли прогон" проверяется тем же
// /api/run, что и раньше у кнопки "Запустить сейчас" (см. renderRunBar
// выше). Карточка обновляется НА МЕСТЕ (без переотрисовки всей
// страницы) - полный renderStats() зовётся только один раз, когда
// прогон завершается, чтобы подтянуть уже посчитанные финальные данные
// (график/таблица/строка состояния прогона).

var PROGRESS_POLL_MS = 2000;
var progressPollTimer = null;
var progressCardEl = null;
var seenLiveProgress = false;
var timelineResize = null;
var statsGeneration = 0;
var refreshStats = null;

export function resetStatsFilters() {
  stabilityQuery = '';
  nodeSelection = { provider: '', protocol: '' };
  lastStatsScrollY = 0;
}

function detachTimeline() {
  if (timelineResize) { window.removeEventListener('resize', timelineResize); }
  timelineResize = null;
}

export function stopProgressPolling() {
  statsGeneration++;
  if (refreshStats) {
    document.removeEventListener('visibilitychange', refreshStats);
    refreshStats = null;
  }
  if (progressPollTimer && readings.stats) { invalidateStats(); }
  nodeProviders = {};
  nodeSources = {};
  detachTimeline();
  runBar = null;
  statsSearch = null;
  selectStatsTab = null;
  if (progressPollTimer) { clearTimeout(progressPollTimer); progressPollTimer = null; }
  progressCardEl = null;
  seenLiveProgress = false;
}

function buildProgressTable(results) {
  var box = el('div', 'table-scroll');
  box.tabIndex = 0;
  box.setAttribute('role', 'region');
  box.setAttribute('aria-label', 'Замеры скорости нод');
  var table = el('table', 'progress-table');
  var thead = el('thead');
  var htr = el('tr');
  [['Нода', null], ['Скорость, Мбит/с', 'col-num'], ['Статус', null]].forEach(function (col) {
    var th = el('th', col[1], col[0]);
    th.setAttribute('scope', 'col');
    htr.appendChild(th);
  });
  thead.appendChild(htr);
  table.appendChild(thead);
  var tbody = el('tbody');
  for (var i = 0; i < results.length; i++) {
    var r = results[i];
    var tr = el('tr');
    tr.appendChild(nodeCell(r.name));
    tr.appendChild(el('td', 'col-num', fmtMbit(r.speed_bytes)));
    var ok = r.status === 'ok';
    var stTd = el('td');
    stTd.appendChild(el('span', 'status-pill ' + (ok ? 'status-alive' : 'status-absent'), ok ? 'выше порога' : 'ниже порога'));
    tr.appendChild(stTd);
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  box.appendChild(table);
  return box;
}

function updateProgressCard(progress) {
  if (!progressCardEl) { return; }
  var tested = progress && typeof progress.tested === 'number' ? progress.tested : 0;
  var total = progress && typeof progress.total === 'number' ? progress.total : 0;
  var results = (progress && progress.results) || [];
  if (runBar && progress) { runBar.progress(tested, total, !!progress.running); }
  var summary = progressCardEl.querySelector('.progress-summary');
  summary.textContent = total > 0
    ? ('Протестировано ' + tested + ' из ' + total + '.')
    : 'Ожидание начала скоростного теста...';
  var oldTable = progressCardEl.querySelector('.table-scroll, table');
  var table = buildProgressTable(results);
  if (oldTable) { progressCardEl.replaceChild(table, oldTable); } else { progressCardEl.appendChild(table); }
}

function progressPollTick() {
  var alive = viewGuard();
  var generation = statsGeneration;
  var progress = fetchJson('/api/progress').then(function (data) {
    if (!alive() || generation !== statsGeneration) { return; }
    // {} - прогона ещё не было (файла progress.json нет) - трактуем как
    // "прогресса ещё нет", а не как ошибку.
    // До начала нового замера /api/progress может отдавать завершённый
    // прошлый прогон. Не показываем его как результат текущего.
    if (data && data.running) { seenLiveProgress = true; }
    updateProgressCard(seenLiveProgress && data && typeof data.tested === 'number' ? data : null);
  })['catch'](function () { /* временная сетевая заминка - опрос продолжится следующим тиком */ });

  var state = fetchJson('/api/run').then(function (d) {
    if (!alive() || generation !== statsGeneration) { return; }
    if (d.running === false) {
      invalidateStats();
      renderStats();
    }
  })['catch'](function () { /* см. выше */ });
  Promise.all([progress, state]).then(function () {
    if (alive() && generation === statsGeneration) {
      progressPollTimer = setTimeout(progressPollTick, PROGRESS_POLL_MS);
    }
  });
}

function startProgressPolling(container, insertBefore) {
  if (!progressCardEl) {
    progressCardEl = card('Замеры скорости нод');
    progressCardEl.id = 'run-node-results';
    progressCardEl.hidden = true;
    progressCardEl.appendChild(el('p', 'hint progress-summary', 'Ожидание начала скоростного теста...'));
    if (insertBefore) { container.insertBefore(progressCardEl, insertBefore); } else { container.appendChild(progressCardEl); }
    if (runBar) { runBar.showDetails(); }
  }
  if (progressPollTimer) { return; }
  progressPollTimer = setTimeout(progressPollTick, 0);
}

// ----- раздел "Статистика" (/api/stats) -----

// fmtDateShort/fmtTimeShort - как fmt_date_short()/fmt_time_short() в
// render_stats.awk: iso в формате "YYYY-MM-DD HH:MM:SS". Используются
// для подписей оси времени ленты доступности.
function fmtDateShort(iso) {
  return iso.slice(8, 10) + '.' + iso.slice(5, 7);
}
function fmtTimeShort(iso) {
  return iso.slice(11, 16);
}

// fmtLastSeen(iso) - "последний раз жива" в таблице "Доступность нод
// пула": last_seen из node_stability.tsv (см. node_stats_update.awk) -
// та же строка "YYYY-MM-DD HH:MM:SS", что и iso прогонов, пусто, если
// нода ни разу не отвечала (ещё не тестировалась/только добавлена).
function fmtLastSeen(iso) {
  if (!iso) { return '-'; }
  return fmtDateShort(iso) + ' ' + fmtTimeShort(iso);
}

// Все прогоны попадают в один календарный день - тогда подписи оси X
// это время, иначе дата (тот же критерий, что был у старого
// render_x_axis_dates() в render_stats.awk).
function sameCalendarDay(labels) {
  if (!labels.length) { return true; }
  var day1 = labels[0].slice(0, 10);
  for (var i = 1; i < labels.length; i++) {
    if (labels[i].slice(0, 10) !== day1) { return false; }
  }
  return true;
}

// ----- лента доступности по нодам -----
// Строка на ноду, клетка на прогон: жива / не ответила / не проверялась.
// Данные - поле window из node_stability.tsv (node_stats_update.awk: по
// символу на прогон, последний справа), на роутере ничего не считается.
// Ноды уже отсортированы по аптайму (render_stats.awk); по умолчанию
// показываются первые node_history.cap (настройка «Сколько нод
// показывать»), остальные - кнопкой «Все» или поиском.

var UPTIME_ROW_H = 14;      // высота строки, CSS px
var UPTIME_CELL_GAP = 1;    // зазор между клетками, если клетка шире 3 px
var showAllNodes = false;

function cssVar(name, fallback) {
  var v = getComputedStyle(document.documentElement).getPropertyValue(name);
  return (v && v.trim()) || fallback;
}

var UPTIME_LABELS = { A: 'жива', D: 'не ответила', S: 'не проверялась', '.': 'не было в подписке' };

function buildUptimeTimeline(nodes, runsSeries, cap) {
  var wrap = el('div', 'uptime');
  var cols = 0;
  nodes.forEach(function (n) { cols = Math.max(cols, (n.window || '').length); });
  if (!cols) {
    wrap.appendChild(el('p', 'hint', 'Пока недостаточно истории для ленты.'));
    return wrap;
  }
  // Клетка col (0..cols-1) - прогон runsSeries[runs - cols + col], если он
  // ещё есть в сводке (сводку могли обрезать по сроку хранения раньше окна).
  function runIso(col) {
    var r = runsSeries[runsSeries.length - cols + col];
    return r ? r.iso : '';
  }
  function cell(node, col) {
    var w = node.window || '';
    var i = col - (cols - w.length);
    return i >= 0 ? w.charAt(i) : '.';
  }

  var bar = el('div', 'node-chart-bar');
  var counter = el('span', 'hint node-chart-count');
  var toggle = el('button', 'theme-btn');
  toggle.type = 'button';
  bar.appendChild(counter);
  bar.appendChild(toggle);
  wrap.appendChild(bar);

  var prompt = 'Выберите ячейку, чтобы увидеть время прогона и статус ноды.';
  var readout = el('p', 'hint node-chart-readout', prompt);
  wrap.appendChild(readout);

  var rowsBox = el('div', 'uptime-rows');
  wrap.appendChild(rowsBox);
  var axis = el('div', 'uptime-axis');
  wrap.appendChild(axis);

  var legend = el('div', 'legend');
  [['sw-alive', 'жива'], ['sw-down', 'не ответила'], ['sw-skip', 'не проверялась'], ['sw-none', 'не было в подписке']].forEach(function (it) {
    var li = el('span', 'legend-item');
    li.appendChild(el('span', 'sw ' + it[0]));
    li.appendChild(document.createTextNode(it[1]));
    legend.appendChild(li);
  });
  wrap.appendChild(legend);

  var colors = {
    A: cssVar('--accent', '#35c7c7'),
    D: cssVar('--danger', '#d1453b'),
    S: cssVar('--muted', '#8b9096'),
    grid: cssVar('--border', '#26292c'),
    hover: cssVar('--text', '#e7e6e2')
  };
  var rows = [];      // {node, canvas}
  var hoverCol = -1;

  function draw(row) {
    var c = row.canvas;
    var wCss = c.clientWidth;
    if (!wCss) { return; }
    var dpr = window.devicePixelRatio || 1;
    c.width = Math.round(wCss * dpr);
    c.height = Math.round(UPTIME_ROW_H * dpr);
    var ctx = c.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, wCss, UPTIME_ROW_H);
    var cw = wCss / cols;
    var gap = cw > 3 ? UPTIME_CELL_GAP : 0;
    ctx.fillStyle = colors.grid;
    ctx.fillRect(0, UPTIME_ROW_H - 1, wCss, 1);
    for (var col = 0; col < cols; col++) {
      var ch = cell(row.node, col);
      if (ch === '.') { continue; }
      var x = col * cw;
      ctx.fillStyle = colors[ch] || colors.S;
      if (ch === 'S') {
        // «не проверялась» - половина высоты: отличается не только цветом
        ctx.fillRect(x, UPTIME_ROW_H / 2, Math.max(1, cw - gap), UPTIME_ROW_H / 2 - 1);
      } else {
        ctx.fillRect(x, 1, Math.max(1, cw - gap), UPTIME_ROW_H - 2);
      }
    }
    if (hoverCol >= 0) {
      ctx.fillStyle = colors.hover;
      ctx.globalAlpha = 0.35;
      ctx.fillRect(hoverCol * cw, 0, Math.max(1, cw - gap), UPTIME_ROW_H);
      ctx.globalAlpha = 1;
    }
  }
  function drawAll() { rows.forEach(draw); }

  function setHover(row, col) {
    hoverCol = col;
    drawAll();
    if (col < 0 || !row) {
      readout.textContent = prompt;
      readout.classList.remove('active');
      return;
    }
    var iso = runIso(col);
    readout.textContent = row.node.name + ' · ' + (iso ? fmtLastSeen(iso) : 'прогон старше сводки') + ' · ' + UPTIME_LABELS[cell(row.node, col)];
    readout.classList.add('active');
  }

  function rebuild() {
    while (rowsBox.firstChild) { rowsBox.removeChild(rowsBox.firstChild); }
    rows = [];
    setHover(null, -1);
    var limit = !showAllNodes && !stabilityQuery.trim();
    var list = limit ? nodes.slice(0, cap) : nodes;
    list.forEach(function (node) {
      var r = el('div', 'uptime-row');
      var name = el('span', 'uptime-name', node.name);
      name.title = node.name;
      var canvas = document.createElement('canvas');
      canvas.className = 'uptime-strip';
      canvas.setAttribute('role', 'img');
      canvas.setAttribute('aria-label', node.name + ': аптайм ' + (node.uptime_pct === null ? 'нет данных' : node.uptime_pct + '%'));
      var pct = el('span', 'uptime-pct', node.uptime_pct === null ? '-' : node.uptime_pct + '%');
      r.appendChild(name); r.appendChild(canvas); r.appendChild(pct);
      rowsBox.appendChild(r);
      var row = { node: node, canvas: canvas };
      rows.push(row);
      function inspect(e) {
        var rect = canvas.getBoundingClientRect();
        var col = Math.floor((e.clientX - rect.left) / rect.width * cols);
        setHover(row, Math.max(0, Math.min(cols - 1, col)));
      }
      canvas.addEventListener('mousemove', inspect);
      canvas.addEventListener('click', inspect);
      canvas.addEventListener('mouseleave', function () { setHover(null, -1); });
    });
    bar.hidden = nodes.length <= cap || !!stabilityQuery.trim();
    counter.textContent = 'В ленте ' + list.length + ' из ' + nodes.length;
    toggle.textContent = showAllNodes ? 'Топ-' + cap : 'Показать все';
    drawAll();
  }

  // подписи оси времени: первый, средний и последний прогон окна
  function buildAxis() {
    var isos = [];
    for (var col = 0; col < cols; col++) { isos.push(runIso(col)); }
    var known = isos.filter(Boolean);
    var sameDay = sameCalendarDay(known);
    [0, Math.floor((cols - 1) / 2), cols - 1].forEach(function (col, k) {
      var iso = isos[col];
      var s = el('span', '', iso ? (sameDay ? fmtTimeShort(iso) : fmtDateShort(iso) + ' ' + fmtTimeShort(iso)) : '');
      s.style.textAlign = ['left', 'center', 'right'][k];
      axis.appendChild(s);
    });
  }

  toggle.addEventListener('click', function () { showAllNodes = !showAllNodes; rebuild(); });
  var onResize = function () {
    if (!wrap.isConnected) { window.removeEventListener('resize', onResize); return; }
    drawAll();
  };
  timelineResize = onResize;
  window.addEventListener('resize', onResize);

  wrap.updateNodes = function (nextNodes) {
    if (nodes === nextNodes) { drawAll(); return; }
    nodes = nextNodes; rebuild();
  };
  buildAxis();
  return wrap;
}

// Фильтр «Статистики доступности нод» по статусу. Работает только в
// браузере по уже полученному /api/stats. Выбор хранится здесь, вне
// DOM: renderStats() пересоздаёт карточку при каждой загрузке и после
// завершения прогона, а фильтр должен пережить перерисовку. Сбрасывается
// только перезагрузкой страницы.
var STABILITY_GROUPS = [
  { key: 'alive', label: 'Доступны' },
  { key: 'down', label: 'Недоступны' },
  { key: 'other', label: 'Нет данных' }
];
var nodeFiltersOpen = false;
var stabilityFilter = { alive: true, down: true, other: true };
// Поиск по имени ноды - подстрока без учёта регистра; хранится рядом с
// фильтром по статусу и так же переживает перерисовку.
var stabilityQuery = '';

function stabilityGroup(status) {
  return status === 'alive' || status === 'down' ? status : 'other';
}

function svgIcon(size, shapes) {
  var ns = 'http://www.w3.org/2000/svg';
  var svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.7');
  svg.setAttribute('aria-hidden', 'true');
  shapes.forEach(function (sh) {
    var n = document.createElementNS(ns, sh[0]);
    Object.keys(sh[1]).forEach(function (k) { n.setAttribute(k, sh[1][k]); });
    svg.appendChild(n);
  });
  return svg;
}

function buildStabilityFilter(rows, onChange) {
  var wrap = el('div', 'stability-filter');
  var counter = el('span', 'stability-filter-count');
  counter.setAttribute('role', 'status');
  var buttons = {};
  function apply() {
    var counts = { alive: 0, down: 0, other: 0 };
    var filtered = filteredNodeRows(rows, counts);
    var allStatuses = true;
    STABILITY_GROUPS.forEach(function (g) {
      var pressed = stabilityFilter[g.key];
      buttons[g.key].button.setAttribute('aria-pressed', String(pressed));
      buttons[g.key].count.textContent = String(counts[g.key]);
      if (!pressed) { allStatuses = false; }
    });
    var selected = Number(!!nodeSelection.provider) + Number(!!nodeSelection.protocol);
    moreLabel.textContent = selected ? 'Фильтры · ' + selected : 'Фильтры';
    more.classList.toggle('changed', !!selected);
    reset.hidden = !selected && allStatuses && !stabilityQuery;
    clear.hidden = !stabilityQuery;
    counter.textContent = filtered.length + ' из ' + rows.length;
    onChange(filtered);
  }

  // --- поиск по имени ---
  var box = el('div', 'stability-search');
  var icon = svgIcon(14, [['circle', { cx: '6.5', cy: '6.5', r: '4.5' }], ['path', { d: 'M10 10l4 4' }]]);
  icon.setAttribute('class', 'stability-search-icon');
  var search = el('input');
  search.type = 'text';
  search.placeholder = 'Поиск';
  search.setAttribute('aria-label', 'Поиск ноды или провайдера');
  search.value = stabilityQuery;
  var clear = el('button', 'stability-search-clear');
  clear.type = 'button';
  clear.setAttribute('aria-label', 'Очистить поиск');
  clear.appendChild(svgIcon(12, [['path', { d: 'M3 3l10 10M13 3L3 13' }]]));
  search.addEventListener('input', function () {
    stabilityQuery = search.value;
    apply();
  });
  search.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && search.value) { search.value = ''; search.dispatchEvent(new Event('input')); }
  });
  clear.addEventListener('click', function () {
    search.value = '';
    search.dispatchEvent(new Event('input'));
    search.focus();
  });
  box.appendChild(icon);
  box.appendChild(search);
  var hint = el('span', 'stability-search-hint', 'Нода или провайдер');
  hint.setAttribute('aria-hidden', 'true');
  box.appendChild(hint);
  box.appendChild(clear);
  wrap.appendChild(box);

  var groups = el('div', 'stability-filter-groups');
  groups.setAttribute('role', 'group');
  groups.setAttribute('aria-label', 'Статусы нод');
  STABILITY_GROUPS.forEach(function (g) {
    var button = el('button', 'stability-filter-item', g.label);
    button.type = 'button';
    button.setAttribute('data-group', g.key);
    if (g.key === 'other') { button.title = 'Включая ноды, которые не проверялись'; }
    var count = el('b');
    button.appendChild(count);
    buttons[g.key] = { button: button, count: count };
    button.addEventListener('click', function () {
      stabilityFilter[g.key] = !stabilityFilter[g.key];
      apply();
    });
    groups.appendChild(button);
  });
  wrap.appendChild(groups);

  var more = el('button', 'stability-more');
  more.type = 'button';
  more.appendChild(svgIcon(16, [
    ['path', { d: 'M1 4h3m3 0h8M1 12h8m3 0h3' }],
    ['circle', { cx: 5.5, cy: 4, r: 1.7 }], ['circle', { cx: 10.5, cy: 12, r: 1.7 }]
  ]));
  var moreLabel = el('span');
  more.appendChild(moreLabel);
  var extra = el('div', 'stability-extra');
  extra.id = 'node-filters';
  more.setAttribute('aria-controls', extra.id);
  function expand(open) {
    nodeFiltersOpen = open;
    extra.hidden = !open;
    more.setAttribute('aria-expanded', String(open));
  }
  more.addEventListener('click', function () { expand(!nodeFiltersOpen); });
  extra.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') { expand(false); more.focus(); }
  });
  expand(nodeFiltersOpen);
  wrap.appendChild(more);
  wrap.appendChild(extra);

  function dimensionSelect(key, title, allTitle) {
    var options = Object.create(null);
    rows.forEach(function (r) { sourcesForNode(r.name).forEach(function (source) { options[source[key]] = true; }); });
    if (nodeSelection[key] && !options[nodeSelection[key]]) { nodeSelection[key] = ''; }
    var select = el('select'); select.setAttribute('aria-label', title);
    var all = el('option', null, allTitle); all.value = ''; select.appendChild(all);
    Object.keys(options).sort(function (a, b) { return a.localeCompare(b); }).forEach(function (name) {
      var option = el('option', null, name); option.value = name; select.appendChild(option);
    });
    select.value = nodeSelection[key];
    select.addEventListener('change', function () { nodeSelection[key] = select.value; apply(); });
    extra.appendChild(select);
    return select;
  }
  var providerSelect = dimensionSelect('provider', 'Провайдер', 'Все провайдеры');
  var protocolSelect = dimensionSelect('protocol', 'Протокол', 'Все протоколы');
  var reset = el('button', 'stability-reset');
  reset.type = 'button';
  reset.appendChild(svgIcon(15, [['path', { d: 'M2 2v5h5M2 7a6 6 0 1 1 1.4 5' }]]));
  reset.appendChild(el('span', null, 'Сбросить'));
  reset.addEventListener('click', function () {
    nodeSelection.provider = ''; nodeSelection.protocol = ''; stabilityQuery = ''; search.value = '';
    providerSelect.value = ''; protocolSelect.value = '';
    Object.keys(stabilityFilter).forEach(function (key) { stabilityFilter[key] = true; });
    apply();
    search.focus();
  });
  groups.appendChild(reset);
  apply();
  return { element: wrap, counter: counter };
}

// Сортировка «Статистики доступности нод» кликом по заголовку столбца: первый
// клик - направление по умолчанию для столбца (dir ниже), повторный -
// обратное. Пустые значения (null, нет данных) всегда внизу. Выбор
// хранится вне DOM, как stabilityFilter, и переживает перерисовку;
// до первого клика - порядок сервера (по убыванию uptime).
var STATUS_ORDER = { alive: 0, down: 1, skipped: 2 };
var STABILITY_COLUMNS = [
  { title: 'Нода', key: 'name', dir: 1, get: function (r) { return r.name ? r.name.toLowerCase() : null; } },
  { title: 'Статус', key: 'status', dir: 1, get: function (r) { return r.status in STATUS_ORDER ? STATUS_ORDER[r.status] : 3; } },
  { title: 'Последний раз жива', key: 'last_seen', dir: -1, get: function (r) { return r.last_seen || null; } },
  { title: 'Uptime', key: 'uptime', dir: -1, get: function (r) { return r.uptime_pct; } },
  { title: 'Пинг, мс', key: 'delay', dir: 1, get: function (r) { return r.avg_delay_ms; } },
  { title: 'Сейчас, Мбит/с', key: 'last', dir: -1, get: function (r) { return r.last_speed_bytes; } },
  { title: 'Средняя, Мбит/с', key: 'avg', dir: -1, get: function (r) { return r.avg_speed_bytes; } }
];
var stabilitySort = { key: null, dir: 1 };

function sortStabilityRows(rows) {
  var col = null;
  STABILITY_COLUMNS.forEach(function (c) { if (c.key === stabilitySort.key) { col = c; } });
  if (!col) { return rows.slice(); }
  return rows.map(function (r, i) { return { r: r, i: i, v: col.get(r) }; }).sort(function (a, b) {
    var an = a.v === null || a.v === undefined, bn = b.v === null || b.v === undefined;
    if (an || bn) { return an === bn ? a.i - b.i : (an ? 1 : -1); }
    var c = typeof a.v === 'string' ? a.v.localeCompare(b.v) : a.v - b.v;
    return c ? c * stabilitySort.dir : a.i - b.i;
  }).map(function (x) { return x.r; });
}

function buildStabilityTable(rows) {
  var table = el('table', 'stability-table');
  var thead = el('thead');
  var htr = el('tr');
  var headBtns = [];
  STABILITY_COLUMNS.forEach(function (col) {
    var isNum = col.key !== 'name' && col.key !== 'status';
    var th = el('th', isNum ? 'col-num' : null);
    th.setAttribute('scope', 'col');
    var btn = el('button', 'th-sort');
    btn.type = 'button';
    btn.addEventListener('click', function () {
      if (stabilitySort.key === col.key) { stabilitySort.dir = -stabilitySort.dir; }
      else { stabilitySort.key = col.key; stabilitySort.dir = col.dir; }
      fillBody();
    });
    th.appendChild(btn);
    htr.appendChild(th);
    headBtns.push({ col: col, th: th, btn: btn });
  });
  thead.appendChild(htr);
  table.appendChild(thead);
  var tbody = el('tbody');
  table.appendChild(tbody);

  function fillBody() {
    headBtns.forEach(function (h) {
      var on = stabilitySort.key === h.col.key;
      h.btn.textContent = h.col.title + (on ? (stabilitySort.dir > 0 ? ' ▲' : ' ▼') : '');
      h.btn.classList.toggle('on', on);
      h.th.setAttribute('aria-sort', on ? (stabilitySort.dir > 0 ? 'ascending' : 'descending') : 'none');
    });
    while (tbody.firstChild) { tbody.removeChild(tbody.firstChild); }
    sortStabilityRows(rows).forEach(function (r) {
      var tr = el('tr');
      var st = statusLabel(r.status);
      tr.appendChild(nodeCell(r.name));
      var stTd = el('td');
      stTd.appendChild(el('span', 'status-pill ' + st.cls, st.text));
      tr.appendChild(stTd);
      tr.appendChild(el('td', 'col-num', fmtLastSeen(r.last_seen)));
      tr.appendChild(el('td', 'col-num', r.uptime_pct === null ? '-' : r.uptime_pct + '%'));
      tr.appendChild(el('td', 'col-num', r.avg_delay_ms == null ? '-' : String(r.avg_delay_ms)));
      tr.appendChild(el('td', 'col-num', fmtMbit(r.last_speed_bytes)));
      tr.appendChild(el('td', 'col-num', fmtMbit(r.avg_speed_bytes)));
      tbody.appendChild(tr);
    });
  }
  fillBody();
  return table;
}

// Выбор сохраняется при переходе между разделами и после завершения замера.
var nodeView = 'summary';
var statsSearch = null;
var selectStatsTab = null;

// Адрес уже изменён через pushState или popstate. Пока идёт первый
// запрос, запоминаем последнюю выбранную вкладку для её отрисовки.
export function switchStatsView(path) {
  var key = nodeViewFromPath(path);
  if (!key || statsSearch === null || statsSearch !== location.search) { return false; }
  nodeView = key;
  if (selectStatsTab) { selectStatsTab(key); }
  if (refreshStats) { refreshStats(); }
  return true;
}

var NODE_VIEW_PATHS = {
  summary: '/stats',
  nodes: '/stats/nodes',
  uptime: '/stats/availability'
};

function nodeViewFromPath(path) {
  if (path === '/stats/nodes') { return 'nodes'; }
  if (path === '/stats/availability') { return 'uptime'; }
  if (path === '/stats' || path === '/') { return 'summary'; }
  return null;
}

function syncNodeViewUrl(viewKey) {
  var target = NODE_VIEW_PATHS[viewKey];
  if (!target || typeof location === 'undefined' || typeof history === 'undefined') { return; }
  if (location.pathname !== target && (location.pathname === '/' || location.pathname.indexOf('/stats') === 0)) {
    history.replaceState(null, '', target + location.search);
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent('mst:nav-sync', { detail: target }));
    }
  }
}

function buildNodeTabs(views, onSelect) {
  var tabs = el('div', 'xk-mode node-tabs');
  tabs.setAttribute('role', 'tablist');
  tabs.setAttribute('aria-label', 'Статистика нод');

  function select(view, fromUser) {
    nodeView = view.key;
    views.forEach(function (item) {
      var active = item === view;
      item.tab.setAttribute('aria-selected', String(active));
      item.tab.tabIndex = active ? 0 : -1;
      item.panel.hidden = !active;
    });
    if (fromUser) { syncNodeViewUrl(view.key); }
    onSelect(view);
  }

  views.forEach(function (view, index) {
    var tab = el('button', null, view.label);
    tab.type = 'button';
    tab.id = 'node-tab-' + view.key;
    tab.setAttribute('role', 'tab');
    view.panel.id = 'node-panel-' + view.key;
    view.panel.setAttribute('role', 'tabpanel');
    view.panel.tabIndex = 0;
    view.panel.setAttribute('aria-labelledby', tab.id);
    tab.setAttribute('aria-controls', view.panel.id);
    tab.addEventListener('click', function () { select(view, true); });
    tab.addEventListener('keydown', function (e) {
      var next;
      if (e.key === 'ArrowRight') { next = (index + 1) % views.length; }
      else if (e.key === 'ArrowLeft') { next = (index + views.length - 1) % views.length; }
      else if (e.key === 'Home') { next = 0; }
      else if (e.key === 'End') { next = views.length - 1; }
      else { return; }
      e.preventDefault();
      select(views[next], true);
      views[next].tab.focus();
    });
    view.tab = tab;
    tabs.appendChild(tab);
  });
  selectStatsTab = function (key) {
    select(views.find(function (view) { return view.key === key; }), false);
  };
  selectStatsTab(nodeView);
  return tabs;
}

function renderNodeStats(container, data) {
  var rows = data.node_stability || [];
  if (!rows.length) {
    container.appendChild(el('p', 'hint', 'Данных пока нет.'));
    return;
  }

  var breakdown = buildNodeBreakdown();
  var tableBox = el('div', 'table-scroll');
  tableBox.tabIndex = 0;
  tableBox.setAttribute('role', 'region');
  tableBox.setAttribute('aria-label', 'Таблица статистики нод');
  var timeline = buildUptimeTimeline(rows, (data.runs && data.runs.series) || [],
    (data.node_history && data.node_history.cap) || 8);
  var tableRows;
  var views = [
    { key: 'summary', label: 'Сводка', content: breakdown.element, update: breakdown.update },
    { key: 'nodes', label: 'Ноды', content: tableBox, update: function (selection) {
      if (selection === tableRows) { return; }
      tableRows = selection;
      if (tableBox.firstChild) { tableBox.removeChild(tableBox.firstChild); }
      tableBox.appendChild(buildStabilityTable(selection));
    } },
    { key: 'uptime', label: 'Доступность', content: timeline, update: timeline.updateNodes }
  ];
  var active;
  var filtered;
  function refresh() {
    active.content.hidden = !filtered.length;
    active.empty.hidden = !!filtered.length;
    if (!filtered.length) {
      active.empty.textContent = stabilityQuery.trim()
        ? 'Нет нод по запросу «' + stabilityQuery.trim() + '».'
        : 'Нет нод с выбранными фильтрами.';
      return;
    }
    // У скрытого canvas нет ширины. Рисуем только после открытия вкладки.
    if (active.update) { active.update(filtered); }
  }
  views.forEach(function (view) {
    view.panel = el('div', 'node-panel');
    view.empty = el('p', 'hint');
    view.panel.appendChild(view.content);
    view.panel.appendChild(view.empty);
  });
  var tabs = buildNodeTabs(views, function (view) {
    active = view;
    if (filtered) { refresh(); }
  });
  container.appendChild(tabs);
  views.forEach(function (view) { container.appendChild(view.panel); });
  var filters = buildStabilityFilter(rows, function (selection) {
    filtered = selection;
    refresh();
  });
  var heading = el('div', 'node-heading');
  heading.appendChild(container.querySelector('h2'));
  heading.appendChild(filters.counter);
  container.insertBefore(heading, tabs);
  container.insertBefore(filters.element, views[0].panel);
}

function buildKpiRow(runsCount, lastRun) {
  var row = el('div', 'kpi-row');
  function tile(label, value, id) {
    var t = el('div', 'kpi');
    if (id) { t.id = id; }
    t.appendChild(el('div', 'kpi-label', label));
    var v = el('div', 'kpi-value', value);
    if (id) { v.id = id + 'Value'; }
    t.appendChild(v);
    return t;
  }
  row.appendChild(tile('ПРОГОНОВ В ИСТОРИИ', String(runsCount)));
  row.appendChild(tile('ЖИВЫХ НОД', lastRun ? (lastRun.alive + '/' + lastRun.total) : '-'));
  row.appendChild(tile('КАНАЛ', lastRun && lastRun.channel_bytes !== null && lastRun.channel_bytes !== undefined ? (fmtMbit(lastRun.channel_bytes) + ' Мбит/с') : '-'));
  row.appendChild(tile('ПОРОГ', lastRun && lastRun.threshold_bytes !== null && lastRun.threshold_bytes !== undefined ? (fmtMbit(lastRun.threshold_bytes) + ' Мбит/с') : '-'));
  row.appendChild(tile('ПОБЕДИТЕЛЕЙ', lastRun ? String(lastRun.winners) : '-'));
  row.appendChild(tile('ОБНОВЛЕНИЕ', '-', 'kpiUpdateTile'));
  return row;
}

function buildMonitoringStatusBar(monStatus) {
  var info = describeState(monStatus);
  var bar = card();
  bar.classList.add('mon-stats-bar');
  var left = el('div', 'mon-stats-bar-left');
  left.appendChild(el('strong', null, 'Мониторинг'));
  left.appendChild(el('span', 'mon-pill ' + info.cls, info.label));
  var countText = (monStatus && typeof monStatus.series_count === 'number' && monStatus.series_count > 0)
    ? ('нод в истории: ' + monStatus.series_count)
    : info.detail;
  left.appendChild(el('span', 'hint', countText));
  bar.appendChild(left);
  var openLink = el('a', 'mon-node-link', 'Открыть мониторинг →');
  openLink.href = '/monitoring';
  openLink.setAttribute('data-link', '');
  openLink.addEventListener('click', function () { lastStatsScrollY = window.scrollY || 0; });
  bar.appendChild(openLink);
  return bar;
}

export function renderStats() {
  stopProgressPolling();
  var fromPath = typeof location !== 'undefined' ? nodeViewFromPath(location.pathname) : null;
  if (fromPath) { nodeView = fromPath; statsSearch = location.search; }
  var alive = viewGuard();
  var generation = statsGeneration;
  var cache = readings;
  var nodeCard, kpi, monitor;
  var refreshing = false;

  function paint(data, providers, status, redrawNodes) {
    var runsCount = data.runs && typeof data.runs.count === 'number' ? data.runs.count : 0;
    var lastRun = data.last_run || null;
    var first = !nodeCard;
    if (first) {
      clearApp();
      renderRunBar(app, function () { startProgressPolling(app, nodeCard); }, lastRun, runsCount);
      nodeCard = card('Статистика нод');
      nodeCard.classList.add('node-stats');
      app.appendChild(nodeCard);
    } else {
      runBar.setMeta(lastRun, runsCount);
    }
    if (first || redrawNodes) {
      if (kpi) { kpi.remove(); }
      kpi = buildKpiRow(runsCount, lastRun);
      app.insertBefore(kpi, monitor || nodeCard);
      applyUpdatesBadge();
      nodeProviders = providers.providers || {};
      nodeSources = providers.sources || {};
      var input = nodeCard.querySelector('.stability-search input');
      var focused = input && input === document.activeElement;
      var start = focused && input.selectionStart, end = focused && input.selectionEnd;
      var scroll = nodeCard.querySelector('.table-scroll');
      var left = scroll && scroll.scrollLeft;
      if (!first) {
        detachTimeline();
        selectStatsTab = null;
        nodeCard.replaceChildren(el('h2', null, 'Статистика нод'));
      }
      renderNodeStats(nodeCard, data);
      input = nodeCard.querySelector('.stability-search input');
      if (focused && input) { input.focus({ preventScroll: true }); input.setSelectionRange(start, end); }
      scroll = nodeCard.querySelector('.table-scroll');
      if (left && scroll) { scroll.scrollLeft = left; }
    }
    if (status) {
      if (monitor) { monitor.remove(); }
      monitor = buildMonitoringStatusBar(status);
      app.insertBefore(monitor, nodeCard);
    }
    if (first && lastStatsScrollY > 0) {
      window.scrollTo(0, lastStatsScrollY);
      lastStatsScrollY = 0;
    }
  }

  function refresh() {
    if (refreshing || !alive() || generation !== statsGeneration) { return; }
    var now = Date.now();
    var statsDue = cache.statsDirty || !cache.stats || now - cache.statsTime >= 60000;
    var providersDue = !cache.providers || now - cache.providersTime >= 300000;
    var statusDue = !cache.status || now - cache.statusTime >= 15000;
    if (!statsDue && !providersDue && !statusDue) { return; }
    refreshing = true;
    if (cache.stats) { showRefresh(true); }
    Promise.all([
      statsDue ? fetchReading('/api/stats') : cache.stats,
      providersDue ? fetchReading('/api/node-providers')['catch'](function () { return null; }) : cache.providers,
      statusDue ? fetchReading('/api/v1/monitoring/status')['catch'](function () { return null; }) : cache.status
    ]).then(function (responses) {
      refreshing = false;
      if (!alive() || generation !== statsGeneration) { return; }
      if (cache !== readings) { renderStats(); return; }
      showRefresh(false);
      var data = responses[0], providers = responses[1], status = responses[2];
      if (!data || typeof data !== 'object' || Array.isArray(data)) { throw new Error('Некорректная статистика'); }
      var updated = Date.now();
      paint(data, providers || cache.providers || {}, status || cache.status, statsDue || providersDue);
      if (statsDue) { cache.stats = data; cache.statsTime = updated; cache.statsDirty = false; }
      if (providersDue && providers) {
        cache.providers = { providers: providers.providers, sources: providers.sources };
        cache.providersTime = updated;
      }
      if (statusDue && status) { cache.status = status; cache.statusTime = updated; }
      if (providersDue && !providers && cache.providers) { warnRefresh(cache.providersTime, refresh); }
      else if (statusDue && !status && cache.status) { warnRefresh(cache.statusTime, refresh); }
    })['catch'](function (err) {
      refreshing = false;
      if (!alive() || generation !== statsGeneration) { return; }
      if (cache.stats) { warnRefresh(cache.statsTime, refresh); return; }
      statsSearch = null;
      if (err.message === 'not_implemented') {
        showNotYetMoved('Раздел статистики ещё переезжает на новый интерфейс.');
        renderRunBar(app, function () { startProgressPolling(app, null); });
        return;
      }
      showError('Не удалось загрузить статистику: ', err);
    });
  }

  refreshStats = function () {
    if (!document.hidden && cache.stats && !progressPollTimer &&
        (cache.statsDirty || Date.now() - cache.statsTime >= 60000)) { refresh(); }
  };
  document.addEventListener('visibilitychange', refreshStats);
  if (cache.stats) { paint(cache.stats, cache.providers || {}, cache.status, true); }
  else { setLoading(); }
  refresh();
}
