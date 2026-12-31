// Раздел «Обновления» (/updates) и бейдж новой версии в меню.

import { app, card, clearApp, el, fetchJson, setLoading, showError, showFormMessage, showRefresh, viewGuard } from './app-core.js';
import { stopProgressPolling } from './app-stats.js';
import { stopLogPolling } from './app-log.js';
import { buildField } from './app-settings.js';
import { requestTemplateMigration } from './app-config.js';
import { buildComponentsCard, componentsAvailable, stopComponentsPolling } from './app-components.js';

// ----- раздел "Обновления" (/api/updates/*) -----

// Точка новой версии стоит у раздела «Система» и у его страницы
// «Обновления» (строку страниц app.js перерисовывает при переходах,
// поэтому последнее состояние запоминается).
var updatesBadgeOn = false;

export function updatesBadgeVisible() { return updatesBadgeOn; }

var badgeTime = 0;
var badgeRequest = null;
var cachedUpdatesStatus = null;
var cachedUpdatesSettings = null;

export function resetUpdatesBadge() {
  badgeRequest = null;
  badgeTime = 0;
  cachedUpdatesStatus = null;
  cachedUpdatesSettings = null;
  updatesBadgeOn = false;
  applyUpdatesBadge();
}

// Плитка может появиться как до, так и после ответа для меню.
export function applyUpdatesBadge() {
  var marks = document.querySelectorAll('[data-badge="updates"]');
  for (var i = 0; i < marks.length; i++) { marks[i].hidden = !updatesBadgeOn; }
  var tile = document.getElementById('kpiUpdateTile');
  if (!tile || !badgeTime) { return; }
  var checked = cachedUpdatesStatus && cachedUpdatesStatus.last_check && cachedUpdatesStatus.last_check.ok;
  tile.classList.toggle('kpi-danger', updatesBadgeOn);
  tile.classList.toggle('kpi-ok', !updatesBadgeOn && !!checked);
  var value = document.getElementById('kpiUpdateTileValue');
  if (value) { value.textContent = updatesBadgeOn ? 'Есть обновление' : checked ? 'Актуально' : 'Нет данных'; }
}

export function refreshUpdatesBadge(force) {
  if (!force && (badgeRequest || Date.now() - badgeTime < 300000)) { return; }
  // Не сохраняем журналы и планы. Запоздалый ответ после выхода или
  // ручной проверки не должен заменить более свежий результат.
  var request = {};
  badgeRequest = request;
  Promise.all([
    fetchJson('/api/updates/status'),
    fetchJson('/api/components/status')['catch'](function () { return null; })
  ]).then(function (pair) {
    if (request !== badgeRequest) { return; }
    cachedUpdatesStatus = pair[0] || null;
    var lc = pair[0] && pair[0].last_check;
    updatesBadgeOn = !!(lc && lc.ok && lc.plan && lc.plan.files &&
      lc.plan.files.some(function (f) {
        return f.state === 'new' || f.state === 'modified' || f.state === 'changed' || f.state === 'missing';
      })) || componentsAvailable(pair[1]);
    badgeTime = Date.now();
    applyUpdatesBadge();
  })['catch'](function () { /* Необязательная подсказка. */ }).then(function () {
    if (request === badgeRequest) { badgeRequest = null; }
  });
}

var UPDATE_JOB_POLL_MS = 2000;
var UPDATE_RELOAD_DELAY_MS = 1500;
var updateJobPollTimer = null;

export function stopUpdateJobPolling() {
  if (updateJobPollTimer) { clearInterval(updateJobPollTimer); updateJobPollTimer = null; }
  stopComponentsPolling();
}

// onUpdate получает целиком ответ /api/updates/status (а не только
// data.job) - мини консоли (renderUpdatesProgress) на каждый тик нужен
// ещё и data.log, второй отдельный fetch на то же самое был бы лишним.
// onError (необязательный) вызывается при неудачном опросе: во время
// применения обновления веб-служба перезапускается, и несколько опросов
// подряд закономерно не получают ответа - страница должна показать это,
// а не молча висеть на «Выполняется...». Опрос при этом продолжается.
function startUpdateJobPolling(onUpdate, onError) {
  stopUpdateJobPolling();
  function tick() {
    fetchJson('/api/updates/status').then(function (data) {
      onUpdate(data || {});
    })['catch'](function (err) { if (onError) { onError(err); } });
  }
  tick();
  updateJobPollTimer = setInterval(tick, UPDATE_JOB_POLL_MS);
}

// Мини консоль хода обновления (задача веб-редизайна раздела /updates,
// п.3: "видны все этапы и ошибки"). Рендерим построчно (а не одним
// textContent) - строки "ERROR:"/"WARN:" получают свой класс для
// подсветки; пустая последняя "строка" (хвостовой перевод строки файла)
// не рисуется отдельной пустой строкой.
function renderConsoleLog(pre, text) {
  while (pre.firstChild) { pre.removeChild(pre.firstChild); }
  var lines = String(text || '').split('\n');
  lines.forEach(function (line, i) {
    if (line === '' && i === lines.length - 1) { return; }
    var isErr = line.indexOf('ERROR:') === 0 || line.indexOf('WARN:') === 0;
    pre.appendChild(el('div', 'log-line' + (isErr ? ' err' : ''), line === '' ? ' ' : line));
  });
  pre.scrollTop = pre.scrollHeight;
}

// Запускает apply для уже подготовленного плана - как в обычном пути
// (план не требует подтверждения, автоматически продолжаем сразу после
// prepare, п.2: "пользователь нажал обновить и операция началась"), так
// и в принудительном повторе после блокирующего сообщения о локальных
// изменениях/миграции конфига (см. handlePrepareDone ниже).
function startApply(planId, confirmLocal, confirmConfig, container) {
  var alive = viewGuard();
  var body = new URLSearchParams();
  body.set('plan_id', planId);
  if (confirmLocal) { body.set('confirm_local', '1'); }
  if (confirmConfig) { body.set('confirm_config', '1'); }
  fetchJson('/api/updates/apply', { method: 'POST', body: body }).then(function (resp) {
    if (!alive()) { return; }
    if (!resp.started) { showFormMessage(container, 'Уже выполняется другая операция обновления.', 'err'); return; }
    renderUpdatesProgress('apply');
  })['catch'](function (err) {
    if (!alive()) { return; }
    showFormMessage(container, 'Не удалось запустить обновление: ' + err.message, 'err');
  });
}

// По завершении prepare: если план не требует подтверждения - обновление
// продолжается само (без отдельного экрана подтверждения, п.2 задачи
// редизайна). Если есть локальные изменения и/или требуется миграция
// config.yaml - операция останавливается, сообщение уходит в консоль, и
// единственный путь вперёд - кнопка "Обновить принудительно" (решение,
// согласованное с пользователем при обсуждении дизайна).
function handlePrepareDone(job, container) {
  var plan = job.plan;
  var needsLocal = !!(plan && plan.overwrite_required);
  var needsConfig = !!(job.config_diff !== null && plan && plan.config_migration && plan.config_migration.confirmation_required);
  if (!needsLocal && !needsConfig) {
    startApply(job.plan_id, 0, 0, container);
    return;
  }
  var reasons = [];
  if (needsLocal) { reasons.push('есть локально изменённые файлы - они будут перезаписаны'); }
  if (needsConfig) { reasons.push('миграция config.yaml требует отдельного подтверждения'); }
  showFormMessage(container, 'Обновление остановлено: ' + reasons.join('; ') + '.', 'err');
  var forceBtn = el('button', 'submit secondary danger', 'Обновить принудительно');
  forceBtn.type = 'button';
  forceBtn.addEventListener('click', function () {
    forceBtn.disabled = true;
    startApply(job.plan_id, needsLocal ? 1 : 0, needsConfig ? 1 : 0, container);
  });
  container.appendChild(forceBtn);
}

function renderUpdatesProgress(action) {
  var alive = viewGuard();
  clearApp();
  var c = card(action === 'prepare' ? 'Подготовка обновления' : 'Применение обновления');
  var status = el('p', 'hint', 'Выполняется...');
  c.appendChild(status);
  var consolePre = el('pre', 'update-console');
  c.appendChild(consolePre);
  app.appendChild(c);
  var offline = false;
  startUpdateJobPolling(function (data) {
    if (!alive()) { stopUpdateJobPolling(); return; }
    renderConsoleLog(consolePre, data.log);
    if (offline) {
      offline = false;
      status.className = 'hint'; status.textContent = 'Веб-служба снова на связи, выполняется...';
    }
    var job = data.job;
    if (!job || job.action !== action) { return; }
    if (job.state === 'queued' || job.state === 'running') { return; }
    stopUpdateJobPolling();
    if (job.state === 'error') {
      status.className = 'msg-err'; status.textContent = 'Ошибка: ' + (job.error || 'неизвестная ошибка');
      return;
    }
    if (action === 'prepare') {
      status.className = 'msg-ok'; status.textContent = 'Подготовка завершена.';
      handlePrepareDone(job, c);
      return;
    }
    status.className = 'msg-ok'; status.textContent = 'Обновление применено. Страница сейчас перезагрузится с новой версией интерфейса...';
    // Пункт фидбека по макету: last_check.plan к этому моменту ещё
    // относится к состоянию ДО применения обновления, поэтому без
    // перепроверки раздел и бейдж продолжили бы показывать "есть
    // обновление" до ручного "Проверить сейчас". Перепроверяем тем же
    // запросом, что и кнопка, и только потом перезагружаем страницу:
    // в браузере до сих пор работает СТАРЫЙ app.js/style.css, а новые
    // файлы веб-интерфейса подхватятся только перезагрузкой (сервер
    // отдаёт их с Cache-Control: no-store). После перезагрузки
    // renderUpdates() покажет итог по job.json (карточка «Последнее
    // обновление»), так что результат не теряется.
    var reload = function () { setTimeout(function () { location.reload(); }, UPDATE_RELOAD_DELAY_MS); };
    fetchJson('/api/updates/check', { method: 'POST' }).then(reload, reload);
  }, function () {
    if (!alive()) { stopUpdateJobPolling(); return; }
    if (offline) { return; }
    offline = true;
    status.className = 'hint';
    status.textContent = action === 'apply'
      ? 'Нет ответа от веб-службы - при обновлении она перезапускается. Ожидаем, страница продолжит сама...'
      : 'Нет ответа от веб-службы, повторяем запрос...';
  });
}

var UPDATE_CHANNEL_CARDS = [
  { value: 'stable', title: 'Стабильный', sub: 'Проверенные релизы', hint: 'Только стабильные релизы. Возврат на стабильный безопасен.' },
  { value: 'dev', title: 'Разработка', sub: 'Новое раньше, возможны баги', hint: 'В канале «Разработка» выходят тестовые сборки. В них возможны ошибки.' }
];

var UPDATE_GUIDE_STEPS = [
  ['Проверка без установки.', 'По расписанию роутер только проверяет GitHub и показывает точку в меню.'],
  ['Атомарная замена.', 'Файлы скачиваются в /tmp, сверяются по SHA-256 и заменяются одной транзакцией.'],
  ['Конфиг не трогается.', 'Рабочий config.yaml остаётся нетронутым; миграция шаблона всегда запускается отдельно.'],
  ['Автооткат ядра.', 'Если новое ядро mihomo не поднимется, прежняя версия вернётся автоматически.']
];

function buildUpdateGuideSteps() {
  var list = el('ol', 'settings-steps');
  UPDATE_GUIDE_STEPS.forEach(function (item, idx) {
    var li = el('li');
    li.appendChild(el('span', 'settings-step-n', String(idx + 1)));
    var body = el('div');
    body.appendChild(el('strong', null, item[0]));
    body.appendChild(document.createTextNode(' ' + item[1]));
    li.appendChild(body);
    list.appendChild(li);
  });
  return list;
}

function buildUpdateGuideCards() {
  var desktop = el('section', 'card settings-desktop-guide');
  var h = el('h2', null, 'Как устроены обновления');
  h.style.fontSize = '15px';
  desktop.appendChild(h);
  desktop.appendChild(buildUpdateGuideSteps());

  var mobile = el('details', 'card settings-fold settings-mobile-guide');
  var sum = el('summary');
  var left = el('span', 'sum-left');
  left.appendChild(el('span', null, 'Как устроены обновления'));
  sum.appendChild(left);
  sum.appendChild(el('span', 'sum-meta', '4 шага'));
  mobile.appendChild(sum);
  var body = el('div', 'settings-adv-body');
  body.appendChild(buildUpdateGuideSteps());
  mobile.appendChild(body);
  return { desktop: desktop, mobile: mobile };
}

// Карточка «Настройки обновлений»: канал и частота проверки. Живёт в
// боковой колонке рядом с кнопками проверки и обновления.
// Сохраняет отдельным действием save_updates (save_update_settings() в
// stats_cgi.sh) - остальные настройки не трогает.
function buildUpdateSettingsCard(values) {
  var form = document.createElement('form');
  form.className = 'card upd-settings-card';
  form.appendChild(el('h2', null, 'Настройки обновлений'));
  var fields = el('div', 'upd-aside-fields');

  var chanField = buildField('update_channel', values.update_channel);
  var chanSelect = chanField.querySelector('select[name="update_channel"]');
  var chanHint = chanField.querySelector('.hint');
  if (chanSelect) {
    chanSelect.hidden = true;
    var chanGrid = el('div', 'upd-chan-grid');
    chanGrid.setAttribute('role', 'group');
    chanGrid.setAttribute('aria-label', 'Канал обновлений');
    var chanButtons = [];
    UPDATE_CHANNEL_CARDS.forEach(function (item) {
      var btn = el('button', 'upd-chan-btn');
      btn.type = 'button';
      btn.setAttribute('data-channel', item.value);
      btn.appendChild(el('span', 'upd-chan-title', item.title));
      btn.appendChild(el('span', 'upd-chan-sub', item.sub));
      btn.addEventListener('click', function () {
        if (chanSelect.value === item.value) { return; }
        chanSelect.value = item.value;
        syncChannelButtons();
        chanSelect.dispatchEvent(new Event('change', { bubbles: true }));
      });
      chanButtons.push({ btn: btn, item: item });
      chanGrid.appendChild(btn);
    });
    function syncChannelButtons() {
      var cur = chanSelect.value || 'stable';
      chanButtons.forEach(function (entry) {
        var active = entry.item.value === cur;
        entry.btn.setAttribute('aria-pressed', active ? 'true' : 'false');
        if (active && chanHint) { chanHint.textContent = entry.item.hint; }
      });
    }
    chanSelect.parentNode.insertBefore(chanGrid, chanSelect);
    syncChannelButtons();
  }
  fields.appendChild(chanField);
  fields.appendChild(buildField('update_check_hours', values.update_check_hours));
  form.appendChild(fields);

  var actWrap = el('div', 'settings-aside-actions upd-aside-save');
  var saveBtn = el('button', 'submit', 'Сохранить настройки');
  saveBtn.type = 'submit';
  actWrap.appendChild(saveBtn);
  form.appendChild(actWrap);

  function snapshot() { return new URLSearchParams(new FormData(form)).toString(); }
  var saved = snapshot();
  var saving = false;
  function syncSave() { saveBtn.disabled = saving || snapshot() === saved; }
  fields.addEventListener('change', function () {
    showFormMessage(form, null);
    form.querySelectorAll('.input-err').forEach(function (x) { x.classList.remove('input-err'); });
    syncSave();
  });
  syncSave();
  form.addEventListener('submit', function (e) {
    e.preventDefault();
    if (saveBtn.disabled) { return; }
    saving = true;
    syncSave();
    showFormMessage(form, null);
    form.querySelectorAll('.input-err').forEach(function (x) { x.classList.remove('input-err'); });
    var submitted = snapshot();
    var body = new URLSearchParams(submitted);
    body.set('action', 'save_updates');
    fetchJson('/api/settings', { method: 'POST', body: body }).then(function (resp) {
      saving = false;
      if (resp.ok) { saved = submitted; }
      syncSave();
      if (snapshot() !== submitted) { return; }
      if (resp.ok) {
        showFormMessage(form, 'Сохранено. Новый канал учтётся при следующей проверке или сразу по кнопке «Проверить сейчас».', 'ok');
        return;
      }
      var errs = resp.errors || {};
      var texts = [];
      Object.keys(errs).forEach(function (key) {
        texts.push(errs[key]);
        var bad = form.querySelector('[name="' + key + '"]');
        if (bad) { bad.classList.add('input-err'); }
      });
      showFormMessage(form, texts.join(' ') || 'Не удалось сохранить.', 'err');
    })['catch'](function (err) {
      saving = false;
      syncSave();
      showFormMessage(form, 'Не удалось сохранить: ' + err.message, 'err');
    });
  });
  return form;
}

// Отдельное обновление конфига: обновление проекта config.yaml не трогает,
// а если шаблон в установленном релизе новее (схема выросла), карточка
// висит, пока конфиг не мигрирован. Кнопка ведёт на вкладку «Конфиг» и
// запускает там «Миграцию к шаблону»; применение - обычным «Сохранить и
// применить», оно и записывает новую схему (stats_config.sh save?schema=N).
// Своему конфигу без провайдера fast (template=false) карточка не нужна.
function buildConfigSchemaCard(cs) {
  if (!(cs && cs.template && cs.available !== null && cs.available > cs.applied)) { return null; }
  var c = card('Доступно обновление конфига');
  c.classList.add('upd-schema-card');
  var h = c.querySelector('h2');
  if (h) {
    var badge = el('span', 'mon-pill mon-pill-warn upd-schema-pill', 'схема ' + cs.applied + ' → ' + cs.available);
    h.appendChild(badge);
  }
  var copy = el('div', 'upd-schema-copy');
  if (h) { copy.appendChild(h); }
  copy.appendChild(el('p', 'hint', 'Подписки, прокси, DNS и локальные настройки сохранятся. Перед применением вы увидите все изменения в редакторе, бэкап создаётся автоматически.'));
  c.appendChild(copy);
  var row = el('div', 'upd-schema-act');
  var go = el('a', 'submit secondary', 'Обновить конфиг');
  go.setAttribute('href', '/config');
  go.setAttribute('data-link', '');
  // Навигацию делает общий обработчик data-link (app.js); флаг ставится
  // раньше - слушатель на самой ссылке срабатывает до всплытия к document.
  go.addEventListener('click', function () { requestTemplateMigration(); });
  row.appendChild(go);
  c.appendChild(row);
  return c;
}

function buildReleaseNotesSection(lc, available) {
  if (!(lc && lc.ok && lc.notes && lc.notes.length)) { return null; }
  var title = available ? 'Что нового' : 'Что нового в установленной версии';
  if (!available) {
    var fold = el('details', 'card settings-fold upd-notes-fold');
    var sum = el('summary');
    var left = el('span', 'sum-left');
    left.appendChild(el('span', null, title));
    sum.appendChild(left);
    var firstTag = lc.notes[0] && lc.notes[0].tag ? String(lc.notes[0].tag) : '';
    if (firstTag) { sum.appendChild(el('span', 'sum-meta upd-mono', firstTag)); }
    fold.appendChild(sum);
    var body = el('div', 'settings-adv-body upd-notes-body');
    lc.notes.forEach(function (n) {
      if (lc.notes.length > 1) { body.appendChild(el('h3', 'upd-note-tag', 'Релиз ' + n.tag)); }
      body.appendChild(el('pre', 'release-notes', n.body || '(описание не указано)'));
    });
    fold.appendChild(body);
    return fold;
  }
  var notesCard = card(title);
  lc.notes.forEach(function (n) {
    notesCard.appendChild(el('h3', 'upd-note-tag', 'Релиз ' + n.tag));
    notesCard.appendChild(el('pre', 'release-notes', n.body || '(описание не указано)'));
  });
  return notesCard;
}

export function renderUpdates() {
  stopProgressPolling();
  stopUpdateJobPolling();
  stopLogPolling();
  var alive = viewGuard();
  var usedCache = false;
  var initialJob = cachedUpdatesStatus && cachedUpdatesStatus.job;
  var hasFreshCache = !!(cachedUpdatesStatus && Date.now() - badgeTime < 60000 &&
    !(initialJob && (initialJob.state === 'queued' || initialJob.state === 'running')));
  if (!hasFreshCache) {
    setLoading();
  }

  function drawUpdates(data, settings) {
    clearApp();
    var lc = data.last_check;
    var job = data.job;
    if (job && (job.state === 'queued' || job.state === 'running')) {
      renderUpdatesProgress(job.action);
      return;
    }
    // 'missing' - см. комментарий у refreshUpdatesBadge() выше.
    var available = !!(lc && lc.ok && lc.plan && lc.plan.files &&
      lc.plan.files.some(function (f) {
        return f.state === 'new' || f.state === 'modified' || f.state === 'changed' || f.state === 'missing';
      }));
    var releaseLabel = lc && lc.ok && lc.plan ? (lc.plan.release_tag || lc.plan.release_version || '') : '';
    var channelVal = settings && settings.values && settings.values.update_channel ? String(settings.values.update_channel) : '';
    var cs = data.config_schema;

    var layout = el('div', 'settings-layout upd-settings-layout');
    var mainCol = el('div', 'settings-main');
    var asideCol = el('aside', 'settings-aside');

    // Одна карточка сверху с обеими кнопками рядом в шапке.
    var summary = card('Обновления');
    summary.classList.add('upd-hero-card');
    var head = el('div', 'upd-card-head');
    var headText = el('div', 'upd-card-head-text');
    var titleEl = summary.querySelector('h2');
    if (titleEl) {
      var statusPill = null;
      if (lc && lc.ok) {
        statusPill = el('span', 'mon-pill ' + (available ? 'mon-pill-warn' : 'mon-pill-ok'),
          available ? ('Доступна ' + releaseLabel) : 'Актуально');
      } else if (lc) {
        statusPill = el('span', 'mon-pill mon-pill-err', 'Ошибка проверки');
      } else {
        statusPill = el('span', 'mon-pill mon-pill-muted', 'Нет данных');
      }
      titleEl.appendChild(statusPill);
      headText.appendChild(titleEl);
    }
    if (lc && lc.ok) {
      // Одна короткая фраза по available (та же проверка, что показывает
      // кнопку "Обновить"): либо доступна новая версия N, либо N уже
      // установлена.
      var versionMsg = 'Последняя проверка: ' + lc.checked_at + '. ' +
        (available ? 'Доступна новая версия: ' : 'Установлена актуальная версия: ') +
        releaseLabel + '.';
      headText.appendChild(el('p', 'hint', versionMsg));
    } else if (lc) {
      headText.appendChild(el('p', 'msg-err', 'Последняя проверка не удалась: ' + (lc.error || '')));
    } else {
      headText.appendChild(el('p', 'hint', 'Проверок ещё не было.'));
    }
    head.appendChild(headText);

    var row = el('div', 'upd-card-act');
    var checkBtn = el('button', available ? 'submit secondary' : 'submit', 'Проверить сейчас');
    checkBtn.type = 'button';
    var updateBtn = el('button', 'submit', 'Обновить');
    updateBtn.type = 'button';
    // "Обновить" показывается только когда есть обновление (available);
    // при актуальной версии и после неудачной проверки кнопки нет вовсе.
    checkBtn.addEventListener('click', function () {
      checkBtn.disabled = true; updateBtn.disabled = true;
      fetchJson('/api/updates/check', { method: 'POST' }).then(function () { if (alive()) { renderUpdates(); } refreshUpdatesBadge(true); })
        ['catch'](function (err) {
          showFormMessage(summary, 'Не удалось проверить: ' + err.message, 'err');
          checkBtn.disabled = false; updateBtn.disabled = false;
        });
    });
    updateBtn.addEventListener('click', function () {
      // Клик "Обновить" сразу запускает операцию, без отдельного экрана
      // подтверждения - подготовка (prepare) сама переходит в применение
      // (apply), если план не требует подтверждения (см. handlePrepareDone).
      checkBtn.disabled = true; updateBtn.disabled = true;
      fetchJson('/api/updates/prepare', { method: 'POST' }).then(function (resp) {
        if (!alive()) { return; }
        if (!resp.started) {
          showFormMessage(summary, 'Уже выполняется другая операция обновления.', 'err');
          checkBtn.disabled = false; updateBtn.disabled = false;
          return;
        }
        renderUpdatesProgress('prepare');
      })['catch'](function (err) {
        if (!alive()) { return; }
        showFormMessage(summary, 'Не удалось начать подготовку: ' + err.message, 'err');
        checkBtn.disabled = false; updateBtn.disabled = false;
      });
    });
    row.appendChild(checkBtn); if (available) { row.appendChild(updateBtn); }
    head.appendChild(row);
    summary.appendChild(head);

    if (lc && !lc.ok && lc.diag) {
      var diagBox = el('pre', 'hint', String(lc.diag));
      diagBox.style.whiteSpace = 'pre-wrap';
      summary.appendChild(diagBox);
    }

    if (lc && lc.ok && releaseLabel) {
      var meta = el('div', 'upd-meta-strip');
      var verBlock = el('span', 'upd-meta-item');
      verBlock.appendChild(document.createTextNode(available ? 'Релиз: ' : 'Версия: '));
      verBlock.appendChild(el('strong', available ? 'upd-meta-warn' : null, String(releaseLabel)));
      meta.appendChild(verBlock);
      if (channelVal) {
        meta.appendChild(el('span', 'upd-meta-sep', '·'));
        var chItem = el('span', 'upd-meta-item');
        chItem.appendChild(document.createTextNode('Канал: '));
        chItem.appendChild(el('strong', null, channelVal));
        meta.appendChild(chItem);
      }
      if (cs && cs.template && cs.applied !== null && cs.applied !== undefined) {
        meta.appendChild(el('span', 'upd-meta-sep', '·'));
        var scItem = el('span', 'upd-meta-item');
        scItem.appendChild(document.createTextNode('Схема конфига: '));
        var scText = cs.available !== null && cs.available > cs.applied
          ? (cs.applied + ' → ' + cs.available)
          : String(cs.applied);
        scItem.appendChild(el('strong', cs.available !== null && cs.available > cs.applied ? 'upd-meta-warn' : null, scText));
        meta.appendChild(scItem);
      }
      summary.appendChild(meta);
    }

    // Итог последнего применения (job.json живёт в /tmp до следующей
    // операции или перезагрузки роутера): после автоматической
    // перезагрузки страницы по окончании обновления пользователь сразу
    // видит, что оно встало, или почему не встало.
    if (job && job.action === 'apply' && job.state === 'done') {
      summary.appendChild(el('p', 'msg-ok', 'Последнее обновление применено' +
        (job.finished_at ? ' ' + job.finished_at : '') + '.'));
    } else if (job && job.action === 'apply' && job.state === 'error') {
      summary.appendChild(el('p', 'msg-err', 'Последнее обновление не применено' +
        (job.finished_at ? ' (' + job.finished_at + ')' : '') + ': ' + (job.error || 'неизвестная ошибка')));
    }

    mainCol.appendChild(summary);
    var configCard = buildConfigSchemaCard(cs);
    if (configCard) { mainCol.appendChild(configCard); }
    mainCol.appendChild(buildComponentsCard(function () { refreshUpdatesBadge(true); }));
    var notesSection = buildReleaseNotesSection(lc, available);
    if (notesSection) { mainCol.appendChild(notesSection); }

    if (settings && settings.values) { asideCol.appendChild(buildUpdateSettingsCard(settings.values)); }
    var guides = buildUpdateGuideCards();
    asideCol.appendChild(guides.desktop);

    layout.appendChild(mainCol);
    layout.appendChild(asideCol);
    app.appendChild(layout);
    app.appendChild(guides.mobile);
  }

  var prevSig = '';
  if (hasFreshCache) {
    usedCache = true;
    prevSig = JSON.stringify([cachedUpdatesStatus, cachedUpdatesSettings]);
    drawUpdates(cachedUpdatesStatus, cachedUpdatesSettings);
    showRefresh(true);
  }

  // Настройки обновлений грузятся параллельно; их ошибка не ломает раздел -
  // просто не будет карточки «Настройки обновлений».
  var settingsReq = fetchJson('/api/settings')['catch'](function () { return null; });
  fetchJson('/api/updates/status').then(function (data) {
    return settingsReq.then(function (settings) { return [data, settings]; });
  }).then(function (pair) {
    if (!alive()) { return; }
    showRefresh(false);
    var data = pair[0];
    var settings = pair[1];
    cachedUpdatesStatus = data || null;
    if (settings) { cachedUpdatesSettings = settings; }
    badgeTime = Date.now();
    var nextSig = JSON.stringify([data, settings]);
    if (!usedCache || nextSig !== prevSig) {
      drawUpdates(data, settings);
    }
  })['catch'](function (err) {
    if (!alive()) { return; }
    showRefresh(false);
    if (!usedCache) { showError('Не удалось загрузить раздел обновлений: ', err); }
  });
}
