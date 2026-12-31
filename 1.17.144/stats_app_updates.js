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
    updatesBadgeOn = updateAvailable(lc) || componentsAvailable(pair[1]);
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
  var pending = false;
  function tick() {
    if (pending) { return; }
    pending = true;
    fetchJson('/api/updates/status').then(function (data) {
      pending = false;
      if (timer === updateJobPollTimer) { onUpdate(data || {}); }
    })['catch'](function (err) { pending = false; if (timer === updateJobPollTimer && onError) { onError(err); } });
  }
  var timer = setInterval(tick, UPDATE_JOB_POLL_MS);
  updateJobPollTimer = timer;
  tick();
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

function sameRelease(expected, actual) {
  return !!(expected && actual && expected.release_tag && expected.release_version &&
    expected.release_tag === actual.release_tag && expected.release_version === actual.release_version);
}

function discardPrepared(job, container, after) {
  var alive = viewGuard();
  var body = new URLSearchParams();
  body.set('plan_id', job.plan_id);
  fetchJson('/api/updates/discard', { method: 'POST', body: body }).then(function (result) {
    if (!alive()) { return; }
    if (!result.ok) { throw new Error('Не удалось отменить подготовку'); }
    cachedUpdatesStatus = null;
    after();
  })['catch'](function (err) {
    if (alive()) { showFormMessage(container, err.message, 'err'); }
  });
}

function handlePrepareDone(job, container, expected) {
  var plan = job.plan;
  if (!plan || plan.prepared !== true || !job.plan_id || plan.plan_id !== job.plan_id || !plan.release_tag || !plan.release_version) {
    showFormMessage(container, 'Не удалось подтвердить план. Установка остановлена.', 'err');
    return;
  }
  var cancel = el('button', 'submit secondary', 'Отмена');
  cancel.type = 'button';
  cancel.onclick = function () {
    cancel.disabled = true;
    if (forceBtn) { forceBtn.disabled = true; }
    if (resume) { resume.disabled = true; }
    discardPrepared(job, container, renderUpdates);
  };
  // При возврате на страницу нет исходного выбора. Чужой план автоматически не применяем.
  if (!expected) {
    container.appendChild(el('p', 'hint', 'Подготовлена версия ' + plan.release_tag + '. Подтвердите установку.'));
    var resume = el('button', 'submit', 'Обновить до ' + plan.release_tag);
    resume.onclick = function () {
      resume.remove(); cancel.remove();
      handlePrepareDone(job, container, plan);
    };
    container.appendChild(resume);
    container.appendChild(cancel);
    return;
  }
  if (!sameRelease(expected, plan)) {
    var alive = viewGuard();
    discardPrepared(job, container, function () {
      fetchJson('/api/updates/check', { method: 'POST' }).then(function () {
        if (alive()) { renderUpdates(); refreshUpdatesBadge(true); }
      })['catch'](function (err) {
        if (alive()) { showFormMessage(container, 'Релиз изменился. ' + err.message, 'err'); }
      });
    });
    return;
  }
  var needsLocal = !!(plan && plan.overwrite_required);
  var needsConfig = !!(plan && plan.config_migration && plan.config_migration.confirmation_required);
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
    forceBtn.disabled = true; cancel.disabled = true;
    startApply(job.plan_id, needsLocal ? 1 : 0, needsConfig ? 1 : 0, container);
  });
  container.appendChild(forceBtn);
  container.appendChild(cancel);
}

function renderUpdatesProgress(action, expected) {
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
    if (job.state !== 'done') {
      status.className = 'msg-err'; status.textContent = 'Ошибка: ' + (job.error || 'неизвестная ошибка');
      var back = el('button', 'submit secondary', 'К обновлениям');
      back.onclick = function () { cachedUpdatesStatus = null; renderUpdates(); };
      c.appendChild(back);
      return;
    }
    if (action === 'prepare') {
      status.className = 'msg-ok'; status.textContent = 'Подготовка завершена.';
      handlePrepareDone(job, c, expected);
      return;
    }
    status.className = 'msg-ok'; status.textContent = 'Обновление применено. Страница сейчас перезагрузится с новой версией интерфейса...';
    // Пункт фидбека по макету: last_check.plan к этому моменту ещё
    // относится к состоянию ДО применения обновления, поэтому без
    // перепроверки раздел и бейдж продолжили бы показывать "есть
    // обновление" до ручной проверки. Перепроверяем тем же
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

function updateFold(title, child) {
  var fold = el('details', 'upd-fold');
  fold.appendChild(el('summary', null, title));
  fold.appendChild(child);
  return fold;
}

// Карточка «Настройки обновлений»: канал и частота проверки. Живёт в
// боковой колонке рядом с кнопками проверки и обновления.
// Сохраняет отдельным действием save_updates (save_update_settings() в
// stats_cgi.sh) - остальные настройки не трогает.
function buildUpdateSettingsCard(values) {
  var form = document.createElement('form');
  form.className = 'upd-settings-card';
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
        showFormMessage(form, 'Сохранено. Канал изменится при следующей проверке.', 'ok');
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

function updateAvailable(lc) {
  return !!(lc && lc.ok && lc.plan && Array.isArray(lc.plan.files) &&
    lc.plan.files.some(function (f) {
      return f.state === 'new' || f.state === 'modified' || f.state === 'changed' || f.state === 'missing';
    }));
}

export function renderUpdates() {
  stopProgressPolling();
  stopUpdateJobPolling();
  stopLogPolling();
  var alive = viewGuard();
  var usedCache = false;
  var interacted = false;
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
    var available = updateAvailable(lc);
    var releaseLabel = available && lc.plan.release_tag;
    var channelVal = settings && settings.values && settings.values.update_channel ? String(settings.values.update_channel) : '';
    var cs = data.config_schema;

    var layout = el('div', 'settings-layout upd-settings-layout');
    var mainCol = el('div', 'settings-main');
    var asideCol = el('aside', 'settings-aside');

    var summary = card();
    summary.classList.add('upd-hero-card');
    var head = el('div', 'upd-line');
    head.appendChild(el('h2', null, 'Панель' + (data.installed_tag ? ' ' + data.installed_tag : '')));
    head.appendChild(el('span', 'hint', channelVal));
    summary.appendChild(head);
    if (lc && !lc.ok) { summary.appendChild(el('p', 'msg-err', lc.error || 'Ошибка проверки')); }
    var primary = el('button', 'submit upd-primary', releaseLabel ? 'Обновить до ' + releaseLabel :
      (lc && !lc.ok ? 'Повторить проверку' : 'Проверить обновления'));
    primary.type = 'button';
    primary.setAttribute('aria-live', 'polite');
    summary.appendChild(primary);
    var footer = el('div', 'upd-line upd-footer');
    var again = el('button', 'upd-again', '↻');
    again.type = 'button';
    again.setAttribute('aria-label', 'Проверить ещё раз');
    if (releaseLabel) { footer.appendChild(again); }
    var checked = lc && lc.checked_at ? String(lc.checked_at).slice(11, 16) : '';
    var text = !lc ? 'Ещё не проверяли' : !lc.ok ? 'Ошибка проверки' :
      !available ? 'Актуально' : 'Проверено';
    var stamp = el('span', 'hint', text + (checked ? ' в ' + checked : ''));
    stamp.title = lc && lc.checked_at || '';
    footer.appendChild(stamp);
    var info = el('div', 'upd-info');
    if (lc && lc.checked_at) { info.appendChild(el('p', 'hint', 'Проверка · ' + lc.checked_at)); }
    if (cs && cs.template && cs.applied != null) {
      info.appendChild(el('p', 'hint', 'Схема конфига · ' + cs.applied +
        (cs.available > cs.applied ? ' → ' + cs.available : '')));
    }
    if (job && job.action === 'apply' && job.state === 'done') {
      info.appendChild(el('p', 'hint', 'Последнее обновление применено' + (job.finished_at ? ' ' + job.finished_at : '')));
    } else if (job && job.action === 'apply' && job.state === 'error') {
      summary.appendChild(el('p', 'msg-err', 'Последнее обновление не применено' + ' · ' + (job.error || 'неизвестная ошибка')));
    }
    var notes = buildReleaseNotesSection(lc, available);
    if (notes) { info.appendChild(notes); }
    var expand = el('button', 'upd-details', 'Подробности');
    expand.type = 'button';
    info.hidden = true;
    expand.setAttribute('aria-expanded', 'false');
    expand.onclick = function () {
      info.hidden = !info.hidden;
      expand.setAttribute('aria-expanded', String(!info.hidden));
    };
    footer.appendChild(expand);
    summary.appendChild(footer);
    summary.appendChild(info);

    function check(install) {
      if (primary.disabled) { return; }
      interacted = true;
      primary.disabled = again.disabled = true;
      primary.textContent = 'Проверяем…';
      fetchJson('/api/updates/check', { method: 'POST' }).then(function (fresh) {
        if (!alive() || !summary.isConnected) { return; }
        if (!fresh || !fresh.ok || !fresh.plan || !fresh.plan.release_tag || !fresh.plan.release_version || !Array.isArray(fresh.plan.files)) {
          throw new Error(fresh && fresh.error || 'Не удалось проверить релиз');
        }
        if (!install || !updateAvailable(fresh) || !sameRelease(lc.plan, fresh.plan)) {
          data.last_check = fresh;
          drawUpdates(data, settings);
          refreshUpdatesBadge(true);
          return;
        }
        primary.textContent = 'Загружаем…';
        return fetchJson('/api/updates/prepare', { method: 'POST' }).then(function (resp) {
          if (!alive() || !summary.isConnected) { return; }
          if (!resp.started) { throw new Error('Уже выполняется другая операция обновления.'); }
          renderUpdatesProgress('prepare', fresh.plan);
        });
      })['catch'](function (err) {
        if (!alive() || !summary.isConnected) { return; }
        showFormMessage(summary, err.message, 'err');
        primary.textContent = 'Повторить проверку';
        primary.onclick = function () { check(false); };
        primary.disabled = again.disabled = false;
      });
    }
    primary.onclick = function () { check(!!releaseLabel); };
    again.onclick = function () { check(false); };

    mainCol.appendChild(summary);
    var configCard = buildConfigSchemaCard(cs);
    if (configCard) { mainCol.appendChild(configCard); }
    mainCol.appendChild(buildComponentsCard(function () { refreshUpdatesBadge(true); }));
    var extras = card();
    extras.classList.add('upd-extras');
    if (settings && settings.values) {
      extras.appendChild(updateFold('Настройки обновлений', buildUpdateSettingsCard(settings.values)));
    }
    extras.appendChild(updateFold('Справка', buildUpdateGuideSteps()));
    asideCol.appendChild(extras);
    layout.appendChild(mainCol);
    layout.appendChild(asideCol);
    app.appendChild(layout);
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
    if (interacted) { return; }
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
    if (!alive() || interacted) { return; }
    showRefresh(false);
    if (!usedCache) { showError('Не удалось загрузить раздел обновлений: ', err); }
  });
}
