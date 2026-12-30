// Вкладка «Конфиг», режим «Конструктор»: сервисы, свои домены и свои
// правила без правки YAML. Данные - /api/constructor (stats_constructor.sh),
// модель правок - app-constructor-model.js. Применение идёт тем же путём,
// что и сохранение в YAML-режиме: сборка на роутере, mihomo -t, бэкап,
// перезапуск, автооткат; состояние пишется только после успеха.
// См. docs/superpowers/specs/2026-10-05-config-constructor-design.md, п. 3-4.

import { app, clearApp, el, fetchJson, nextView, readings, setLoading, showError, viewGuard } from './app-core.js';
import { createModules, parseWords } from './app-constructor-modules-model.js';
import { buildDevice, createLayout, createModuleCards, plural } from './app-constructor-modules.js';
import { ROUTES, createModel, parseTemplateBase, parseCatalog, parseCatalogDate, searchCatalog, parseIconCatalog, searchIcons, stateBody } from './app-constructor-model.js';

var view = null;   // {dirty:bool}
var catalogPromise = null;   // каталог наборов правил грузится один раз
var catalogDate = '';        // дата сборки каталога (шапка файла)
var iconCatalogPromise = null; // каталог иконок загружается только после выбора набора

function constructorApplyResult(r) {
  var text = r.unchanged
    ? (r.state_sync === 'ok' ? 'Конфиг не изменился, настройки конструктора сохранены.' : 'Конфиг не изменился.')
    : ('Применено' + (r.restarted === false ? ' (ядро не перезапускалось - перезапустите XKeen вручную)' : ', ядро перезапущено') +
       (r.backup ? '. Бэкап прежнего конфига: ' + r.backup : '') + '.');
  var kind = 'ok';
  if (r.state_sync === 'reimport_required') {
    kind = 'warn';
    text += ' При следующем открытии конструктора появится результат повторного переноса из фактического config.yaml со строками REVIEW.';
  } else if (r.state_sync === 'failed') {
    kind = 'err';
    text += ' Конфиг применён, но устаревшее состояние конструктора не заблокировано. Не применяйте конструктор: удалите config-state по SSH либо восстановите права записи и повторите перенос.';
  }
  return { text: text, kind: kind };
}

function loadCatalog() {
  if (!catalogPromise) {
    catalogPromise = fetchJson('/api/constructor/catalog').then(function (d) { catalogDate = parseCatalogDate(d.text || ''); return parseCatalog(d.text || ''); })
      ['catch'](function (e) { catalogPromise = null; throw e; });
  }
  return catalogPromise;
}

function loadIconCatalog() {
  if (!iconCatalogPromise) {
    iconCatalogPromise = fetchJson('/api/constructor/icons').then(function (data) { return parseIconCatalog(data.text || ''); })
      ['catch'](function (e) { iconCatalogPromise = null; throw e; });
  }
  return iconCatalogPromise;
}

var SOURCE_LABELS = { metacubex: 'MetaCubeX', 'zxc-rv': 'zxc-rv', itdog: 'itdog', legiz: 'legiz' };
var KIND_LABELS = { domain: 'домены', ipcidr: 'IP-адреса', classical: 'правила' };

// Чипы-фильтры окна: источник набора или «уже в конфиге».
var FILTERS = [
  { id: '', label: 'Все базы' },
  { id: 'metacubex', label: 'MetaCubeX geosite' },
  { id: 'zxc-rv', label: 'zxc-rv ipcidr' },
  { id: 'itdog', label: 'itdog' },
  { id: 'legiz', label: 'legiz-ru' },
  { id: 'used', label: 'Уже в конфиге' }
];

// Короткая метка вида справа в строке результата (как в самой базе).
function kindTag(e) {
  return e.source === 'metacubex' && e.kind === 'domain' ? 'geosite' : e.kind;
}

function routeLabel(r, i) { return i === 0 ? 'Напрямую - DIRECT' : r; }

// Имя группы из названия набора: без пометки источника в скобках и
// символов, недопустимых в имени группы.
function suggestName(title) {
  return String(title || '').replace(/\s*\([^)]*\)\s*$/, '').replace(/,.*$/, '').replace(/[,#:'"]/g, ' ').replace(/\s+/g, ' ').trim();
}

var activeDialogClose = null;
var activeMenuClose = null;
export function constructorDirty() { return !!(view && view.dirty); }
export function leaveConstructor() {
  view = null;
  if (activeMenuClose) {
    var mfn = activeMenuClose;
    activeMenuClose = null;
    mfn();
  }
  if (activeDialogClose) {
    var fn = activeDialogClose;
    activeDialogClose = null;
    fn();
  }
}

var TYPE_LABELS = { suffix: 'домен и поддомены', full: 'точный адрес', keyword: 'по слову' };

function button(text, cls) {
  var b = el('button', cls || 'small', text);
  b.type = 'button';
  return b;
}

function typeSelect() {
  var s = el('select');
  s.setAttribute('aria-label', 'Как сопоставлять');
  Object.keys(TYPE_LABELS).forEach(function (k) {
    var o = el('option', null, TYPE_LABELS[k]); o.value = k; s.appendChild(o);
  });
  return s;
}

function errText(err) {
  return err && err.data && err.data.message ? err.data.message : (err && err.message ? err.message : String(err));
}

// modeBar - переключатель режимов (рисует app-config.js); opts.renderDiff -
// показ различий (из app-config.js); opts.forceImport - «Перенести в
// конструктор» (?import=1).
export function renderConstructor(modeBar, opts) {
  opts = opts || {};
  // перерисовка изнутри конструктора (отмена, перенос, после применения):
  // ответы прежней отрисовки больше не нужны
  if (opts.again) { nextView(); }
  setLoading();
  view = { dirty: false };
  var v = view;
  var alive = viewGuard();
  fetchJson('/api/constructor' + (opts.forceImport ? '?import=1' : '')).then(function (data) {
    if (!alive()) { return; }
    clearApp();
    if (modeBar) { app.appendChild(modeBar); }
    var model = createModel(data.defaults || '', data.services || '', data.user_rules || '', data.template_base || '');
    var mods = createModules({
      subscriptions: data.subscriptions, proxies: data.proxies, geofilter: data.geofilter,
      geofilter_default: parseTemplateBase(data.template_base || '').geofilter.replace(/\|/g, '\n'), block: data.block
    });
    // Перенос (состояния ещё нет или «Перенести в конструктор») - в
    // состоянии пока ничего не записано: всё перенесённое - изменения.
    // Подписки, свои ноды и фильтр при переносе тоже берутся из config.yaml.
    var initial = data.imported ? { services: '', user_rules: '' } : model.serialize();
    var initialMods = mods.serialize();

    // Подхват доменов, переданных из «Мониторинг -> Инструменты -> Радар»
    var radarAddedCount = 0;
    if (Array.isArray(readings.radarDraftQueue) && readings.radarDraftQueue.length) {
      var queued = readings.radarDraftQueue.slice();
      readings.radarDraftQueue = [];
      queued.forEach(function (item) {
        if (!item || !item.base_domain) { return; }
        var dom = String(item.base_domain).trim().toLowerCase();
        if (!dom) { return; }
        if (item.kind === 'user_rule') {
          var grp = String(item.group || 'Заблок. сервисы').trim() || 'Заблок. сервисы';
          var line = 'DOMAIN-SUFFIX,' + dom + ',' + grp;
          var curLines = model.userRules().split('\n').map(function (x) { return x.trim(); }).filter(Boolean);
          if (curLines.indexOf(line) < 0) {
            curLines.push(line);
            try { model.setUserRules(curLines.join('\n')); radarAddedCount++; } catch (e) { /* ignore */ }
          }
        } else if (item.kind === 'service' && item.service) {
          var targetSvc = model.services().filter(function (s) {
            return !s.deleted && s.name.toLowerCase() === String(item.service).toLowerCase();
          })[0];
          if (targetSvc) {
            try { model.addDomain(targetSvc.id, 'suffix', dom); radarAddedCount++; } catch (e) { /* already exists */ }
          }
        } else if (item.kind === 'new_service') {
          var existing = model.services().filter(function (s) {
            return !s.deleted && s.name.toLowerCase() === dom;
          })[0];
          var svcId = existing ? existing.id : null;
          if (!svcId) {
            try { svcId = model.addService(dom, 'other', ''); } catch (e) { svcId = null; }
          }
          if (svcId) {
            try { model.addDomain(svcId, 'suffix', dom); radarAddedCount++; } catch (e) { /* already exists */ }
            if (item.sample_host) {
              try { model.setCheckUrl(svcId, 'https://' + item.sample_host); } catch (e) { /* ignore */ }
            }
          }
        }
      });
    }
    var savedWords = initialMods.geofilter ? parseWords(initialMods.geofilter) : mods.defaultWords();
    var selectedServiceId = null;
    var svcMobileView = 'list';
    var svcListScroll = 0;
    var svcSearchQuery = '';
    var svcApplyFilter = null;
    var svcDrafts = {};
    var svcWorkspaceEl = null;
    var svcListEl = null;
    var svcListCountEl = null;
    var svcEditorEl = null;
    var svcAddBtnEl = null;
    var svcRowMap = {};

    function isCompactSvc() {
      return typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(max-width: 660px)').matches;
    }
    function getSvcDraft(id) {
      if (!svcDrafts[id]) {
        svcDrafts[id] = {
          checkUrl: null, checkErr: '',
          iconUrl: null, iconErr: '',
          domainValue: '', domainType: 'suffix', domainErr: '',
          iconOpen: false
        };
      }
      return svcDrafts[id];
    }
    function validateCheckUrl(val) {
      var trimmed = String(val || '').trim();
      if (!trimmed) { return ''; }
      if (/[\s"']/.test(trimmed)) { return 'Адрес проверки - без пробелов и кавычек.'; }
      if (!/^https?:\/\/[^\/]+/.test(trimmed)) { return 'Введите полный адрес, начиная с http:// или https://.'; }
      return '';
    }
    function validateIconUrl(val) {
      var trimmed = String(val || '').trim();
      if (!trimmed) { return ''; }
      if (!/^https?:\/\/[^\s"'#]+$/.test(trimmed)) { return 'Адрес иконки должен начинаться с http(s):// и не содержать пробелов, кавычек и #.'; }
      return '';
    }
    function serviceErrorList() {
      var errs = [];
      model.services().forEach(function (s) {
        if (s.deleted) { return; }
        var dr = svcDrafts[s.id];
        if (!dr) { return; }
        if (dr.checkErr) { errs.push({ id: s.id, name: s.name, field: 'checkUrl', message: dr.checkErr }); }
        else if (dr.iconErr) { errs.push({ id: s.id, name: s.name, field: 'iconUrl', message: dr.iconErr }); }
      });
      return errs;
    }
    function serviceSummaryText(s) {
      var doms = model.domains(s.id).filter(function (d) { return !d.removed; }).length;
      var rules = model.sources(s.id).length + (s.user ? 0 : model.rules(s.id).filter(function (x) { return !x.removed; }).length);
      return (s.user ? 'свой · ' : '') + 'доменов: ' + doms + ', наборов и правил: ' + rules +
        (model.blockQuic(s.id) ? ' · QUIC заблокирован' : '');
    }

    var head = el('section', 'cx-head');
    head.setAttribute('aria-label', 'Конструктор конфига');
    var bar = el('div', 'cx-topbar');
    var chList = el('ul', 'config-fixes');
    var chOut = el('div');
    var help = el('p', 'hint cx-help', 'Правки остаются в черновике. Перед применением Mihomo проверяет конфиг командой mihomo -t. Предыдущая версия сохраняется в резервной копии.');
    help.id = 'cx-apply-help';
    help.hidden = true;
    var helpBtn = button('?', 'help-q');
    helpBtn.setAttribute('aria-label', 'Как применяются изменения');
    helpBtn.setAttribute('aria-controls', help.id);
    helpBtn.setAttribute('aria-expanded', 'false');
    function toggleHelp() {
      help.hidden = !help.hidden;
      helpBtn.setAttribute('aria-expanded', String(!help.hidden));
    }
    helpBtn.addEventListener('click', toggleHelp);
    helpBtn.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape' && !help.hidden) { toggleHelp(); }
    });
    head.appendChild(bar);
    head.appendChild(chList);
    head.appendChild(chOut);
    head.appendChild(help);
    var msgBox = el('div');
    head.appendChild(msgBox);
    if (radarAddedCount > 0) {
      msgBox.appendChild(el('p', 'msg-ok', 'Добавлено из радара новых адресов: ' + radarAddedCount + '. Проверьте изменения и нажмите «Проверить и применить».'));
    }
    if (opts.flash) { msgBox.appendChild(el('p', opts.flashKind === 'err' ? 'msg-err' : (opts.flashKind === 'warn' ? 'hint' : 'msg-ok'), opts.flash)); }
    if (data.manual_edits) {
      var w = el('div', 'geo-warn warn');
      w.appendChild(el('span', 'geo-warn-tag', 'ВНИМАНИЕ'));
      var wt = el('div');
      wt.appendChild(el('div', null, 'Группы и правила в config.yaml менялись вручную (в YAML-режиме или откатом к бэкапу). ' +
        'Применение конструктора перезапишет их по настройкам ниже.'));
      var importBtn = button('Перенести в конструктор');
      importBtn.addEventListener('click', function () {
        if (v.dirty && !window.confirm('Несохранённые правки конструктора пропадут. Продолжить?')) { return; }
        renderConstructor(modeBar, { forceImport: true, renderDiff: opts.renderDiff, templateAction: opts.templateAction, again: true });
      });
      wt.appendChild(importBtn);
      w.appendChild(wt);
      head.appendChild(w);
    }
    if (data.imported) {
      var info = el('div', 'geo-warn');
      info.appendChild(el('span', 'geo-warn-tag', 'ПЕРЕНОС'));
      var it = el('div', null, 'Настройки перенесены из текущего config.yaml. Проверьте их и нажмите «Проверить и применить» - ' +
        'после этого конструктор будет помнить их и при обновлении шаблона.');
      var review = (data.report || []).filter(function (l) { return /^REVIEW\|/.test(l); });
      if (review.length) {
        var det = el('details');
        det.appendChild(el('summary', null, 'Не перенесено автоматически: ' + review.length));
        det.appendChild(el('pre', null, review.join('\n')));
        it.appendChild(det);
      }
      info.appendChild(it);
      head.appendChild(info);
    }
    var chStatus = el('span', 'cx-status hint config-status');
    chStatus.setAttribute('role', 'status');
    var diffBtn = button('Показать изменения', 'submit secondary');
    var resetBtn = button('Отменить', 'submit secondary');
    var applyBtn = button('Проверить и применить', 'submit');
    var stateRow = el('div', 'cx-state');
    stateRow.appendChild(chStatus); stateRow.appendChild(helpBtn);
    var edits = el('div', 'cx-edits');
    edits.appendChild(diffBtn); edits.appendChild(resetBtn);
    var actions = el('div', 'cx-actions');
    bar.appendChild(stateRow); bar.appendChild(edits); bar.appendChild(actions);
    // Те же две операции шаблона, что на панели YAML-режима, убраны в дропдаун
    // под стандартной кнопкой «Шаблон ▾».
    if (opts.templateAction) {
      var menuWrap = el('div', 'cx-menu-wrap');
      var tplBtn = button('Шаблон ▾', 'submit secondary');
      tplBtn.setAttribute('aria-haspopup', 'menu');
      tplBtn.setAttribute('aria-expanded', 'false');
      var menuPop = el('div', 'cx-menu-pop');
      menuPop.setAttribute('role', 'menu');
      menuPop.hidden = true;
      var migrateBtn = el('button', 'cx-menu-item', 'Миграция к шаблону');
      migrateBtn.type = 'button';
      migrateBtn.setAttribute('role', 'menuitem');
      migrateBtn.title = 'Служебные разделы из шаблона, подписки и локальные настройки сохраняются; результат - в редакторе YAML';
      var replaceBtn = el('button', 'cx-menu-item danger', 'Заменить шаблоном…');
      replaceBtn.type = 'button';
      replaceBtn.setAttribute('role', 'menuitem');
      replaceBtn.title = 'Оставляет только подписки и прокси, всё остальное берётся из шаблона; старый конфиг уходит в бэкап';
      function closeTplMenu() {
        menuPop.hidden = true;
        tplBtn.setAttribute('aria-expanded', 'false');
      }
      function onDocClick(ev) {
        if (!menuWrap.contains(ev.target)) { closeTplMenu(); }
      }
      function onDocKey(ev) {
        if (ev.key === 'Escape' && !menuPop.hidden) { closeTplMenu(); tplBtn.focus(); }
      }
      tplBtn.addEventListener('click', function (ev) {
        ev.stopPropagation();
        var nextOpen = menuPop.hidden;
        menuPop.hidden = !nextOpen;
        tplBtn.setAttribute('aria-expanded', nextOpen ? 'true' : 'false');
      });
      migrateBtn.addEventListener('click', function () { closeTplMenu(); opts.templateAction('migrate'); });
      replaceBtn.addEventListener('click', function () { closeTplMenu(); opts.templateAction('reset'); });
      document.addEventListener('click', onDocClick);
      document.addEventListener('keydown', onDocKey);
      if (activeMenuClose) { activeMenuClose(); }
      activeMenuClose = function () {
        document.removeEventListener('click', onDocClick);
        document.removeEventListener('keydown', onDocKey);
      };
      menuPop.appendChild(migrateBtn);
      menuPop.appendChild(replaceBtn);
      menuWrap.appendChild(tplBtn);
      menuWrap.appendChild(menuPop);
      actions.appendChild(menuWrap);
    }
    actions.appendChild(applyBtn);
    app.appendChild(head);

    // слева список модулей, справа выбранный (по умолчанию «Подписки»;
    // после сохранения устройства - снова «Устройство»)
    var layout = createLayout(opts.module != null ? opts.module : 1);
    // Устройство для панелей подписок с лимитом устройств: своё сохранение,
    // сразу применяет config.yaml - поэтому только без несохранённых правок
    // конструктора, а после него страница перечитывается.
    var devBlk = layout.add(0, 'Устройство');
    buildDevice(devBlk.body, {
      summary: devBlk.summary, heading: devBlk.heading,
      canSave: function () {
        return v.dirty ? 'Сначала примените или отмените изменения конструктора: сохранение устройства тоже применяет конфиг.' : '';
      },
      saved: function (r, text) {
        if (r.applied === false) { return; }
        renderConstructor(modeBar, { renderDiff: opts.renderDiff, templateAction: opts.templateAction, again: true, module: 0, flash: text });
      }
    });
    var modCards = createModuleCards({ layout: layout, mods: mods, model: model, savedWords: savedWords, edit: edit, msg: msg,
      redraw: draw, changed: refreshChanges });

    var svcBlk = layout.add(3, 'Сервисы'), svcCard = svcBlk.body;
    svcCard.appendChild(el('p', 'hint', 'Группы сервисов в Mihomo и правила, по которым в них попадает трафик.'));
    var svcHost = el('div');
    svcCard.appendChild(svcHost);

    var domBlk = layout.add(4, 'Свои домены'), domCard = domBlk.body;
    domCard.appendChild(el('p', 'hint', 'Все добавленные вами домены. Свои домены проверяются раньше любых наборов правил.'));
    var domHost = el('div');
    domCard.appendChild(domHost);

    var rulesBlk = layout.add(7, 'Свои правила'), rulesCard = rulesBlk.body;
    rulesCard.appendChild(el('p', 'hint', 'Правила Mihomo как есть, по одному в строке, без «- » (например ' +
      'DOMAIN-SUFFIX,example.com,DIRECT). Проверяются первыми. Сюда попадают и правила, которые не удалось разложить по сервисам при переносе.'));
    var rulesArea = el('textarea', 'xk-text');
    rulesArea.rows = 6;
    rulesArea.value = model.userRules();
    rulesArea.setAttribute('aria-label', 'Свои правила');
    var rulesErr = el('p', 'xk-err');
    rulesCard.appendChild(rulesArea);
    rulesCard.appendChild(rulesErr);
    rulesArea.addEventListener('input', function () {
      try { model.setUserRules(rulesArea.value); rulesErr.textContent = ''; } catch (e) { rulesErr.textContent = e.message; }
      refreshChanges();
    });

    app.appendChild(layout.root);

    function msg(text, kind) {
      while (msgBox.firstChild) { msgBox.removeChild(msgBox.firstChild); }
      if (text) {
        msgBox.appendChild(el('p', kind === 'ok' ? 'msg-ok' : (kind === 'err' ? 'msg-err' : 'hint'), text));
        head.scrollIntoView({ block: 'start', behavior: 'smooth' });
      }
    }
    function clear(n) { while (n.firstChild) { n.removeChild(n.firstChild); } }
    function busy(on) { [diffBtn, applyBtn, resetBtn].forEach(function (b) { b.disabled = on; }); }
    function edit(fn, onError) {
      try { fn(); msg(''); } catch (e) {
        if (onError) { onError(e.message); } else { msg(e.message, 'err'); }
        return;
      }
      draw();
    }

    function refreshChanges() {
      var list = model.summary(initial).concat(mods.summary(initialMods));
      var problems = mods.problems();
      var svcErrs = serviceErrorList();
      if (rulesErr.textContent) { list.push('Свои правила: исправьте ошибку'); }
      svcErrs.forEach(function (item) { list.push(item.name + ': ' + item.message); });
      problems.forEach(function (t) { list.push(t); });
      // правки пользователя; перенос из config.yaml сам по себе уйти со
      // страницы не мешает (в нём нечего терять - всё лежит в config.yaml)
      v.dirty = list.length > 0;
      // перенос ещё не сохранён в конструкторе - это изменение, даже если
      // переносить нечего (иначе предупреждение о ручных правках не снять)
      var pending = list.length;
      if (mods.fromBlock() && mods.serialize().geofilter === initialMods.geofilter) { list.unshift('Исключения нод: взят текущий список спидтеста (BLOCK) - при применении он станет и фильтром подписок'); }
      if (data.imported) { list.unshift('Перенос из config.yaml (настройки ещё не сохранены в конструкторе)'); }
      clear(chList);
      list.forEach(function (t) { chList.appendChild(el('li', null, t)); });
      chStatus.textContent = list.length ? plural(list.length, 'изменение', 'изменения', 'изменений') : 'Изменений нет';
      chStatus.className = 'cx-status hint config-status' + (pending ? ' config-dirty' : '');
      applyBtn.disabled = !list.length || !!rulesErr.textContent || problems.length > 0;
      edits.hidden = chList.hidden = !list.length;
      diffBtn.disabled = !list.length || !!rulesErr.textContent || svcErrs.length > 0;
      // пометки «изменён» и сводки свёрнутых блоков
      var ch = model.changes(initial);
      var modCh = mods.changes(initialMods);
      if (ch.proxies) { modCh.proxies = true; }   // «куда попадают прокси» хранится в services.tsv
      modCards.markChanged(modCh);
      modCards.blocks.base.changed(ch.base);
      svcBlk.changed(ch.services || svcErrs.length > 0); domBlk.changed(ch.domains); rulesBlk.changed(ch.rules);
      var live = model.services().filter(function (s) { return !s.deleted; }).length;
      svcBlk.summary(plural(live, 'группа', 'группы', 'групп'));
      var ownDoms = 0;
      model.services().forEach(function (s) {
        if (!s.deleted) { model.domains(s.id).forEach(function (d) { if (!d.builtin && !d.removed) { ownDoms++; } }); }
      });
      domBlk.summary(plural(ownDoms, 'домен', 'домена', 'доменов'));
      var nr = model.userRules().split('\n').filter(Boolean).length;
      rulesBlk.summary(nr ? plural(nr, 'правило', 'правила', 'правил') : 'нет');
      syncServiceListMeta();
    }

    function domainRow(id, d) {
      var r = el('div', 'xk-row cx-row' + (d.removed ? (d.builtin ? ' off' : ' cx-domain-removed') : ''));
      if (d.builtin) {
        r.appendChild(el('span', 'xk-val', d.value));
      } else {
        var inp = el('input', 'cx-name'); inp.type = 'text'; inp.value = d.value; inp.spellcheck = false;
        inp.disabled = d.removed;
        inp.setAttribute('aria-label', 'Домен ' + d.value);
        var save = button('Сохранить', 'small'); save.hidden = true;
        inp.addEventListener('input', function () { save.hidden = inp.value.trim() === d.value; });
        inp.addEventListener('keydown', function (e) {
          if (e.key === 'Enter' && !save.hidden) { e.preventDefault(); save.click(); }
          if (e.key === 'Escape') { inp.value = d.value; save.hidden = true; }
        });
        save.addEventListener('click', function () { edit(function () { model.editDomain(id, d.type, d.value, inp.value); }); });
        r.appendChild(inp); r.appendChild(save);
      }
      r.appendChild(el('span', 'geo-code', TYPE_LABELS[d.type] + (d.builtin ? ', встроенный' : '')));
      if (d.removed && !d.builtin) { r.appendChild(el('span', 'cx-domain-removed-note', 'Убрана')); }
      var b = button(d.removed ? 'Вернуть' : 'Убрать', 'small muted');
      b.setAttribute('aria-label', (d.removed ? 'Вернуть ' : 'Убрать ') + d.value);
      b.addEventListener('click', function () {
        edit(function () {
          if (d.removed) { model.addDomain(id, d.type, d.value); } else { model.removeDomain(id, d.type, d.value); }
        });
      });
      r.appendChild(b);
      return r;
    }

    function addDomainRow(services, fixedId) {
      var wrap = el('div', 'cx-domain-add');
      var dr = fixedId ? getSvcDraft(fixedId) : null;
      var row = el('div', 'xk-add cx-domain-form');
      var inp = el('input'); inp.type = 'text'; inp.placeholder = 'example.com';
      inp.spellcheck = false;
      inp.autocomplete = 'off';
      inp.setAttribute('aria-label', 'Новый домен');
      var ts = typeSelect();
      if (dr) {
        inp.value = dr.domainValue || '';
        ts.value = dr.domainType || 'suffix';
      }
      var sel = null;
      var errEl = el('p', 'xk-err');
      errEl.id = fixedId ? ('cx-domain-err-' + fixedId) : 'cx-domain-err-all';
      errEl.hidden = !(dr && dr.domainErr);
      if (dr && dr.domainErr) { errEl.textContent = dr.domainErr; }
      inp.setAttribute('aria-describedby', errEl.id);
      inp.setAttribute('aria-invalid', (dr && dr.domainErr) ? 'true' : 'false');
      row.appendChild(inp); row.appendChild(ts);
      if (!fixedId) {
        sel = el('select'); sel.setAttribute('aria-label', 'Сервис');
        services.forEach(function (s) { if (!s.deleted) { var o = el('option', null, s.name); o.value = s.id; sel.appendChild(o); } });
        row.appendChild(sel);
      }
      var add = button('Добавить', 'submit');
      function syncDraft() {
        if (!dr) { return; }
        dr.domainValue = inp.value;
        dr.domainType = ts.value;
        dr.domainErr = '';
        errEl.textContent = '';
        errEl.hidden = true;
        inp.setAttribute('aria-invalid', 'false');
      }
      inp.addEventListener('input', syncDraft);
      ts.addEventListener('change', syncDraft);
      add.addEventListener('click', function () {
        var targetSvcId = fixedId || (sel ? sel.value : '');
        try {
          model.addDomain(targetSvcId, ts.value, inp.value);
          msg('');
        } catch (e) {
          if (dr) { dr.domainErr = e.message; }
          errEl.textContent = e.message;
          errEl.hidden = false;
          inp.setAttribute('aria-invalid', 'true');
          inp.focus();
          return;
        }
        if (dr) { dr.domainValue = ''; dr.domainErr = ''; }
        inp.value = '';
        draw();
        if (fixedId) {
          var nextInp = svcEditorEl && svcEditorEl.querySelector && svcEditorEl.querySelector('.cx-domain-form input[type="text"]');
          if (nextInp) { nextInp.focus(); }
        }
      });
      inp.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); add.click(); } });
      row.appendChild(add);
      wrap.appendChild(row);
      wrap.appendChild(errEl);
      return wrap;
    }

    // Адрес, который открывает вкладка «Диагностика», чтобы понять, пускает
    // ли сервис ноду (строка check в services.tsv). Пусто - по умолчанию.
    function checkUrlRow(id) {
      var wrap = el('div', 'cx-field');
      var dr = getSvcDraft(id);
      var def = model.defaultCheckUrls(id);
      var lbl = el('label', null, 'Адрес для проверки');
      lbl.setAttribute('for', 'cx-check-url');
      wrap.appendChild(lbl);
      var inp = el('input');
      inp.id = 'cx-check-url';
      inp.type = 'url';
      inp.inputMode = 'url';
      inp.spellcheck = false;
      inp.value = dr.checkUrl !== null ? dr.checkUrl : model.checkUrl(id);
      inp.placeholder = def[0] || 'https://example.com';
      var helpId = 'cx-check-help';
      var msgId = 'cx-check-msg';
      inp.setAttribute('aria-describedby', helpId + ' ' + msgId);
      var help = el('p', 'hint', 'Этот адрес открывается при проверке сервиса в «Диагностике». ' +
        (def.length ? 'Пусто - ' + def.join(', ') + '.' : 'Пусто - первый домен сервиса.'));
      help.id = helpId;
      var errEl = el('p', 'xk-err');
      errEl.id = msgId;
      function applyCheckState(raw) {
        dr.checkUrl = raw;
        var err = validateCheckUrl(raw);
        dr.checkErr = err;
        inp.setAttribute('aria-invalid', err ? 'true' : 'false');
        errEl.textContent = err;
        errEl.hidden = !err;
        if (!err) {
          try { model.setCheckUrl(id, raw); } catch (e) {
            dr.checkErr = e.message;
            inp.setAttribute('aria-invalid', 'true');
            errEl.textContent = e.message;
            errEl.hidden = false;
          }
        }
      }
      var initErr = dr.checkErr || validateCheckUrl(inp.value);
      dr.checkErr = initErr;
      inp.setAttribute('aria-invalid', initErr ? 'true' : 'false');
      errEl.textContent = initErr;
      errEl.hidden = !initErr;
      inp.addEventListener('input', function () {
        applyCheckState(inp.value);
        msg('');
        refreshChanges();
      });
      wrap.appendChild(inp);
      wrap.appendChild(help);
      wrap.appendChild(errEl);
      return wrap;
    }

    // Блокировка QUIC сервиса (строка noquic в services.tsv).
    function quicRow(id) {
      var wrap = el('div', 'cx-field');
      var lw = el('label', 'cx-check-row');
      var cb = el('input'); cb.type = 'checkbox'; cb.checked = model.blockQuic(id);
      cb.id = 'cx-quic';
      var helpId = 'cx-quic-help';
      cb.setAttribute('aria-describedby', helpId);
      cb.addEventListener('change', function () {
        try { model.setBlockQuic(id, cb.checked); msg(''); } catch (e) { msg(e.message, 'err'); return; }
        updateSelectedServiceSummary();
        refreshChanges();
      });
      lw.appendChild(cb); lw.appendChild(el('span', null, 'Блокировать QUIC (UDP/443)'));
      wrap.appendChild(lw);
      var help = el('p', 'hint', 'Приложения сервиса перейдут на обычный HTTPS (TCP). Включайте, если сервис не открывается или ' +
        'работает плохо через QUIC (например, ChatGPT через прокси). Нужен QUIC в sniffer: конфига.');
      help.id = helpId;
      wrap.appendChild(help);
      return wrap;
    }

    function applyServiceIconVisual(iconBox, url) {
      clear(iconBox);
      iconBox.classList.toggle('has-image', false);
      if (url && /^https?:\/\/[^\s"'#]+$/.test(url)) {
        var img = el('img'); img.alt = '';
        iconBox.classList.toggle('has-image', true);
        img.addEventListener('error', function () { img.hidden = true; iconBox.classList.toggle('has-image', false); });
        img.src = url;
        iconBox.appendChild(img);
      }
    }

    function serviceIconRow(id) {
      var svc = model.services().filter(function (s) { return s.id === id; })[0];
      var dr = getSvcDraft(id);
      var resetUrl = svc.user ? '' : model.defaultServiceIcon(id);
      var currentUrl = dr.iconUrl !== null ? dr.iconUrl : model.serviceIcon(id);
      var wrap = el('div', 'cx-icon-picker');

      var topRow = el('div', 'cx-icon-summary-row');
      var previewIcon = el('span', 'cx-service-icon cx-service-icon-lg');
      previewIcon.setAttribute('aria-hidden', 'true');
      applyServiceIconVisual(previewIcon, currentUrl.trim());
      var toggleBtn = button('Сменить иконку', 'small muted');
      var fieldBox = el('div', 'cx-icon-field');
      var isOpen = Boolean(dr.iconOpen || dr.iconErr);
      fieldBox.hidden = !isOpen;
      toggleBtn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
      topRow.appendChild(previewIcon);
      topRow.appendChild(toggleBtn);
      wrap.appendChild(topRow);

      var urlLbl = el('label', null, 'URL иконки');
      urlLbl.setAttribute('for', 'cx-icon-url');
      fieldBox.appendChild(urlLbl);
      var iconIn = el('input');
      iconIn.id = 'cx-icon-url';
      iconIn.type = 'url';
      iconIn.inputMode = 'url';
      iconIn.spellcheck = false;
      iconIn.value = currentUrl;
      iconIn.placeholder = 'https://example.org/icon.svg';
      var iconErrId = 'cx-icon-msg';
      iconIn.setAttribute('aria-describedby', iconErrId);
      fieldBox.appendChild(iconIn);

      var iconErrEl = el('p', 'xk-err');
      iconErrEl.id = iconErrId;
      fieldBox.appendChild(iconErrEl);

      var preview = el('div', 'cx-icon-preview');
      fieldBox.appendChild(preview);

      function showPreview() {
        clear(preview);
        var url = iconIn.value.trim();
        applyServiceIconVisual(previewIcon, url);
        var headIcon = svcEditorEl && svcEditorEl.querySelector && svcEditorEl.querySelector('.cx-svc-editor-top .cx-service-icon');
        if (headIcon) { applyServiceIconVisual(headIcon, url); }
        var rowRec = svcRowMap[id];
        if (rowRec && rowRec.icon) { applyServiceIconVisual(rowRec.icon, url); }
        if (!url || !/^https?:\/\/[^\s"'#]+$/.test(url)) { return; }
        var img = el('img'); img.alt = 'Текущая иконка группы';
        img.addEventListener('error', function () {
          if (img.parentNode !== preview) { return; }
          clear(preview);
          preview.appendChild(el('span', 'hint', 'Не удалось загрузить предпросмотр. URL всё ещё можно сохранить.'));
        });
        preview.appendChild(img); img.src = url;
      }

      function applyIconValue(raw) {
        dr.iconUrl = raw;
        var err = validateIconUrl(raw);
        dr.iconErr = err;
        iconIn.setAttribute('aria-invalid', err ? 'true' : 'false');
        iconErrEl.textContent = err;
        iconErrEl.hidden = !err;
        if (!err) {
          try { model.setServiceIcon(id, iconIn.value.trim()); } catch (e) {
            dr.iconErr = e.message;
            iconIn.setAttribute('aria-invalid', 'true');
            iconErrEl.textContent = e.message;
            iconErrEl.hidden = false;
          }
        }
        showPreview();
      }

      var initIconErr = dr.iconErr || validateIconUrl(iconIn.value);
      dr.iconErr = initIconErr;
      iconIn.setAttribute('aria-invalid', initIconErr ? 'true' : 'false');
      iconErrEl.textContent = initIconErr;
      iconErrEl.hidden = !initIconErr;
      showPreview();

      iconIn.addEventListener('input', function () {
        applyIconValue(iconIn.value);
        msg('');
        refreshChanges();
      });

      var actions = el('div', 'cx-icon-row');
      var choose = button('Выбрать из каталога', 'small muted');
      var reset = button(svc.user || !resetUrl ? 'Без иконки' : 'Вернуть иконку шаблона', 'small muted');
      actions.appendChild(choose); actions.appendChild(reset);
      fieldBox.appendChild(actions);

      reset.addEventListener('click', function () {
        iconIn.value = resetUrl;
        applyIconValue(resetUrl);
        msg('');
        refreshChanges();
      });

      var catalogBox = el('div', 'cx-icon-picker'); catalogBox.hidden = true;
      var search = el('input'); search.type = 'search'; search.placeholder = 'Поиск иконки';
      search.setAttribute('aria-label', 'Поиск иконки для группы');
      var options = el('div', 'cx-icon-options');
      catalogBox.appendChild(search); catalogBox.appendChild(options);
      fieldBox.appendChild(catalogBox);

      var entries = null;
      function showOptions() {
        clear(options);
        if (!entries) { options.appendChild(el('span', 'hint', 'Загружаю иконки...')); return; }
        var found = searchIcons(entries, search.value.trim() || svc.name, 6);
        if (!found.length) {
          options.appendChild(el('span', 'hint', 'Иконки не найдены. Можно указать URL вручную.'));
          return;
        }
        found.forEach(function (item) {
          var option = button('', 'cx-icon-option');
          option.setAttribute('aria-label', 'Выбрать иконку ' + item.label);
          var img = el('img'); img.alt = ''; img.loading = 'lazy';
          img.addEventListener('error', function () { img.style.visibility = 'hidden'; });
          option.appendChild(img);
          option.appendChild(el('span', 'cx-icon-name', item.label));
          option.addEventListener('click', function () {
            iconIn.value = item.url;
            applyIconValue(item.url);
            msg('');
            refreshChanges();
          });
          options.appendChild(option); img.src = item.url;
        });
      }
      search.addEventListener('input', showOptions);
      choose.addEventListener('click', function () {
        catalogBox.hidden = !catalogBox.hidden;
        if (catalogBox.hidden) { return; }
        showOptions();
        loadIconCatalog().then(function (data) {
          if (!wrap.isConnected) { return; }
          entries = data; showOptions();
        })['catch'](function (e) {
          if (!wrap.isConnected) { return; }
          clear(options);
          options.appendChild(el('span', 'hint', 'Каталог иконок не загрузился: ' + errText(e) + '. URL можно указать вручную.'));
        });
        search.focus();
      });

      toggleBtn.addEventListener('click', function () {
        fieldBox.hidden = !fieldBox.hidden;
        dr.iconOpen = !fieldBox.hidden;
        toggleBtn.setAttribute('aria-expanded', dr.iconOpen ? 'true' : 'false');
        if (dr.iconOpen) { iconIn.focus(); }
      });

      wrap.appendChild(fieldBox);
      return wrap;
    }

    function updateSelectedServiceSummary() {
      if (!selectedServiceId || !svcEditorEl) { return; }
      var s = model.services().filter(function (item) { return item.id === selectedServiceId; })[0];
      if (!s) { return; }
      var sum = serviceSummaryText(s);
      var edSum = svcEditorEl && svcEditorEl.querySelector && svcEditorEl.querySelector('.cx-svc-editor-summary');
      if (edSum) { edSum.textContent = sum; }
      var rec = svcRowMap[s.id];
      if (rec && rec.summary) { rec.summary.textContent = sum; }
    }

    function serviceIsDirty(s) {
      var dr = svcDrafts[s.id];
      if (dr && (dr.checkErr || dr.iconErr)) { return true; }
      return false;
    }

    function syncServiceListMeta() {
      if (!svcListEl) { return; }
      var services = model.services();
      var initLines = String(initial.services || '');
      var curLines = String(model.serialize().services || '');
      services.forEach(function (s) {
        var rec = svcRowMap[s.id];
        if (!rec) { return; }
        if (selectedServiceId === s.id) { rec.btn.setAttribute('aria-current', 'true'); }
        else if (rec.btn.removeAttribute) { rec.btn.removeAttribute('aria-current'); }
        else { rec.btn.setAttribute('aria-current', 'false'); }
        var dr = svcDrafts[s.id];
        var prefix = '\t' + s.id + '\t';
        var re = new RegExp('(^|\\n)[^\\t]+\\t' + s.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(\\t|\\n|$)');
        var hasLineDiff = initLines !== curLines && (re.test(curLines) !== re.test(initLines) ||
          curLines.split('\n').filter(function (l) { return l.indexOf(prefix) >= 0 || l.endsWith('\t' + s.id); }).join('\n') !==
          initLines.split('\n').filter(function (l) { return l.indexOf(prefix) >= 0 || l.endsWith('\t' + s.id); }).join('\n'));
        var dirty = serviceIsDirty(s) || hasLineDiff || Boolean(dr && (dr.checkUrl !== null && dr.checkUrl.trim() !== model.checkUrl(s.id)));
        rec.dot.hidden = !dirty;
        rec.summary.textContent = s.deleted ? 'Убрана в черновике' : serviceSummaryText(s);
      });
    }

    function openService(id, moveFocus) {
      if (isCompactSvc() && svcMobileView === 'list') {
        svcListScroll = window.scrollY || window.pageYOffset || 0;
      }
      var rec = svcRowMap[id];
      if (rec && rec.btn && rec.btn.hidden && svcSearchQuery) {
        svcSearchQuery = '';
        if (svcApplyFilter) { svcApplyFilter(); }
      }
      selectedServiceId = id;
      svcMobileView = 'editor';
      if (svcWorkspaceEl) { svcWorkspaceEl.setAttribute('data-view', 'editor'); }
      renderServiceEditor();
      syncServiceListMeta();
      if (isCompactSvc()) { window.scrollTo(0, 0); }
      if (moveFocus !== false) {
        var title = svcEditorEl && svcEditorEl.querySelector && svcEditorEl.querySelector('.cx-svc-editor-title');
        if (title) { title.focus({ preventScroll: true }); }
      }
    }

    function renderServiceEditor() {
      if (!svcEditorEl) { return; }
      clear(svcEditorEl);
      var services = model.services();
      var s = services.filter(function (item) { return item.id === selectedServiceId; })[0];
      if (!s && services.length) {
        s = services[0];
        selectedServiceId = s.id;
      }
      if (!s) {
        svcEditorEl.appendChild(el('div', 'cx-svc-editor-empty', 'Выберите сервис из списка или добавьте новый.'));
        return;
      }

      var top = el('div', 'cx-svc-editor-top');
      var icon = el('span', 'cx-service-icon cx-service-icon-lg');
      icon.setAttribute('aria-hidden', 'true');
      applyServiceIconVisual(icon, model.serviceIcon(s.id));
      var headText = el('div', 'cx-svc-editor-headtext');
      var title = el('h3', 'cx-svc-editor-title', s.name);
      title.tabIndex = -1;
      var sum = el('p', 'cx-svc-editor-summary', s.deleted ? 'Сервис убран в черновике' : serviceSummaryText(s));
      headText.appendChild(title);
      headText.appendChild(sum);
      top.appendChild(icon);
      top.appendChild(headText);
      svcEditorEl.appendChild(top);

      var bodyBox = el('div', 'cx-svc-editor-body');
      if (s.deleted) {
        var note = el('p', 'hint', 'Сервис помечен на удаление в черновике. После применения его группа и правила будут убраны из config.yaml.');
        bodyBox.appendChild(note);
      } else {
        // 1. Домены и правила
        var g1 = el('section', 'cx-svc-group');
        g1.appendChild(el('h4', null, 'Домены и правила'));
        var doms = model.domains(s.id);
        if (doms.length) {
          var domList = el('div', 'xk-rows');
          doms.forEach(function (d) { domList.appendChild(domainRow(s.id, d)); });
          g1.appendChild(domList);
        }
        g1.appendChild(addDomainRow(null, s.id));

        var rulesRow = el('div', 'cx-svc-rules-row');
        var chips = el('div', 'geo-chips');
        model.rules(s.id).forEach(function (x) {
          var c = button(x.text + (x.removed ? '  ↺' : '  ×'), 'geo-chip' + (x.removed ? ' removed' : ''));
          c.title = x.removed ? 'Вернуть правило' : 'Убрать правило';
          c.addEventListener('click', function () {
            edit(function () { if (x.removed) { model.restoreRule(s.id, x.text); } else { model.removeRule(s.id, x.text); } });
          });
          chips.appendChild(c);
        });
        model.sources(s.id).forEach(function (src) {
          var c = button('набор ' + src.name + (src.kind === 'ipcidr' ? ' (IP)' : '') + '  ×', 'geo-chip');
          c.title = 'Отключить набор';
          c.addEventListener('click', function () { edit(function () { model.removeSource(s.id, src.name, src.kind); }); });
          chips.appendChild(c);
        });
        var addSrc = button('Подключить набор', 'small muted');
        addSrc.addEventListener('click', function () { openAdd(s.id); });
        rulesRow.appendChild(chips);
        rulesRow.appendChild(addSrc);
        g1.appendChild(rulesRow);
        bodyBox.appendChild(g1);

        // 2. Диагностика и QUIC
        var g2 = el('section', 'cx-svc-group');
        g2.appendChild(el('h4', null, 'Диагностика и QUIC'));
        g2.appendChild(checkUrlRow(s.id));
        g2.appendChild(quicRow(s.id));
        bodyBox.appendChild(g2);

        // 3. Иконка группы
        var g3 = el('section', 'cx-svc-group');
        g3.appendChild(el('h4', null, 'Иконка группы'));
        g3.appendChild(serviceIconRow(s.id));
        bodyBox.appendChild(g3);
      }
      svcEditorEl.appendChild(bodyBox);

      var foot = el('div', 'cx-svc-editor-foot');
      var del = button(s.deleted ? 'Вернуть сервис' : (s.user ? 'Удалить сервис' : 'Убрать сервис'), s.deleted ? 'small' : 'small danger');
      del.setAttribute('aria-label', (s.deleted ? 'Вернуть ' : (s.user ? 'Удалить ' : 'Убрать ')) + s.name);
      del.addEventListener('click', function () {
        var wasUser = s.user;
        var nextId = selectedServiceId;
        edit(function () {
          if (s.deleted) { model.restoreService(s.id); }
          else if (s.user) {
            delete svcDrafts[s.id];
            model.removeUserService(s.id);
            var rest = model.services();
            nextId = rest.length ? rest[0].id : null;
          } else {
            model.deleteService(s.id);
          }
        });
        if (wasUser) {
          selectedServiceId = nextId;
          if (isCompactSvc()) { svcMobileView = 'list'; }
          draw();
          if (isCompactSvc() && svcAddBtnEl) { svcAddBtnEl.focus(); }
        }
      });
      foot.appendChild(del);
      svcEditorEl.appendChild(foot);
    }

    function renderServiceList() {
      var services = model.services();
      if (!selectedServiceId || !services.some(function (s) { return s.id === selectedServiceId; })) {
        selectedServiceId = services.length ? services[0].id : null;
      }
      clear(svcHost);
      svcRowMap = {};

      var workspace = el('div', 'cx-svc-workspace');
      workspace.setAttribute('data-view', svcMobileView);
      svcWorkspaceEl = workspace;

      var backBtn = button('← К списку сервисов', 'small muted cx-svc-back');
      backBtn.addEventListener('click', function () {
        svcMobileView = 'list';
        workspace.setAttribute('data-view', 'list');
        var rec = selectedServiceId && svcRowMap[selectedServiceId];
        if (rec && rec.btn) { rec.btn.focus({ preventScroll: true }); }
        window.scrollTo(0, svcListScroll);
      });
      workspace.appendChild(backBtn);

      var grid = el('div', 'cx-svc-grid');

      // Левая колонка: список сервисов
      var listPane = el('section', 'cx-svc-list');
      listPane.setAttribute('aria-label', 'Список сервисов');
      var listBar = el('div', 'cx-svc-list-bar');
      var liveCount = services.filter(function (s) { return !s.deleted; }).length;
      svcListCountEl = el('span', 'cx-svc-list-count', plural(liveCount, 'сервис', 'сервиса', 'сервисов'));
      svcAddBtnEl = button('Добавить сервис из базы', 'small');
      svcAddBtnEl.addEventListener('click', function () { openAdd(null); });
      listBar.appendChild(svcListCountEl);
      listBar.appendChild(svcAddBtnEl);
      listPane.appendChild(listBar);

      var searchWrap = el('div', 'cx-svc-search');
      var searchIn = el('input');
      searchIn.type = 'search';
      searchIn.placeholder = 'Поиск сервиса...';
      searchIn.setAttribute('aria-label', 'Поиск по сервисам');
      searchIn.value = svcSearchQuery;
      var searchClear = el('button', 'cx-svc-search-clear', '✕');
      searchClear.type = 'button';
      searchClear.setAttribute('aria-label', 'Очистить поиск по сервисам');
      searchClear.hidden = !svcSearchQuery;
      searchWrap.appendChild(searchIn);
      searchWrap.appendChild(searchClear);
      listPane.appendChild(searchWrap);

      svcListEl = el('div', 'cx-svc-list-content');
      var secNodes = [];
      model.sections().forEach(function (sec) {
        var inSec = services.filter(function (s) { return s.section === sec.id; });
        if (!inSec.length) { return; }
        var secWrap = el('div', 'cx-svc-sec');
        secWrap.appendChild(el('h3', 'cx-svc-group-title', sec.title));
        var items = [];
        inSec.forEach(function (s) {
          var rowBtn = el('button', 'cx-svc-row' + (s.deleted ? ' cx-service-removed' : ''));
          rowBtn.type = 'button';
          rowBtn.setAttribute('data-service', s.id);
          if (selectedServiceId === s.id) { rowBtn.setAttribute('aria-current', 'true'); }

          var icon = el('span', 'cx-service-icon');
          icon.setAttribute('aria-hidden', 'true');
          applyServiceIconVisual(icon, model.serviceIcon(s.id));

          var copy = el('span', 'cx-svc-copy');
          var nameWrap = el('span', 'xk-val cx-service-name');
          nameWrap.appendChild(icon);
          nameWrap.appendChild(document.createTextNode(s.name));
          copy.appendChild(nameWrap);
          var sumEl = el('span', 'cx-svc-summary', s.deleted ? 'Убрана в черновике' : serviceSummaryText(s));
          copy.appendChild(sumEl);

          var dot = el('span', 'changed-dot');
          dot.setAttribute('aria-label', 'Есть правки');
          dot.hidden = true;

          rowBtn.appendChild(copy);
          rowBtn.appendChild(dot);
          rowBtn.addEventListener('click', function () { openService(s.id, true); });
          var hayParts = [s.name, sec.title];
          model.domains(s.id).forEach(function (d) { hayParts.push(d.value); });
          model.rules(s.id).forEach(function (r) { hayParts.push(r.text); });
          model.sources(s.id).forEach(function (src) { hayParts.push(src.name); });
          var haystack = hayParts.join(' ').toLowerCase();
          svcRowMap[s.id] = { btn: rowBtn, icon: icon, summary: sumEl, dot: dot };
          items.push({ btn: rowBtn, hay: haystack });
          secWrap.appendChild(rowBtn);
        });
        secNodes.push({ wrap: secWrap, items: items });
        svcListEl.appendChild(secWrap);
      });
      var noHitsEl = el('p', 'hint cx-svc-empty cx-svc-nohits', '');
      noHitsEl.hidden = true;
      svcListEl.appendChild(noHitsEl);
      if (!services.length) {
        svcListEl.appendChild(el('p', 'hint cx-svc-empty', 'Добавьте сервис из базы или создайте вручную ниже.'));
      }
      listPane.appendChild(svcListEl);

      function applySvcFilter() {
        var q = svcSearchQuery.trim().toLowerCase();
        if (searchIn.value !== svcSearchQuery) { searchIn.value = svcSearchQuery; }
        searchClear.hidden = !svcSearchQuery;
        var matched = 0;
        secNodes.forEach(function (sec) {
          var secMatched = 0;
          sec.items.forEach(function (item) {
            var vis = !q || item.hay.indexOf(q) >= 0;
            item.btn.hidden = !vis;
            if (vis) { secMatched++; matched++; }
          });
          sec.wrap.hidden = secMatched === 0;
        });
        if (q) {
          svcListCountEl.textContent = 'Найдено ' + matched + ' из ' + services.length;
        } else {
          svcListCountEl.textContent = plural(liveCount, 'сервис', 'сервиса', 'сервисов');
        }
        noHitsEl.hidden = !q || matched > 0 || !services.length;
        if (!noHitsEl.hidden) {
          noHitsEl.textContent = 'Нет сервисов по запросу «' + svcSearchQuery.trim() + '».';
        }
      }
      svcApplyFilter = applySvcFilter;
      searchIn.addEventListener('input', function () {
        svcSearchQuery = searchIn.value;
        applySvcFilter();
      });
      searchIn.addEventListener('keydown', function (e) {
        if (e.key === 'Escape' && svcSearchQuery) {
          svcSearchQuery = '';
          applySvcFilter();
        }
      });
      searchClear.addEventListener('click', function () {
        svcSearchQuery = '';
        applySvcFilter();
        searchIn.focus();
      });
      applySvcFilter();

      // Свой сервис вручную - компактно под списком
      var manualWrap = el('details', 'cx-svc-manual');
      manualWrap.appendChild(el('summary', null, 'Создать свой сервис вручную'));
      var manualBody = el('div', 'cx-svc-manual-body');
      var nameIn = el('input'); nameIn.type = 'text'; nameIn.placeholder = 'Имя группы, например Netflix';
      nameIn.setAttribute('aria-label', 'Имя своего сервиса');
      var secSel = el('select'); secSel.setAttribute('aria-label', 'Раздел');
      model.sections().forEach(function (sec) { var o = el('option', null, sec.title); o.value = sec.id; secSel.appendChild(o); });
      secSel.value = 'other';
      var addBtn = button('Создать', 'small');
      addBtn.addEventListener('click', function () {
        var id = null;
        edit(function () { id = model.addService(nameIn.value.trim(), secSel.value); });
        if (id) { openService(id, true); }
      });
      manualBody.appendChild(nameIn);
      manualBody.appendChild(secSel);
      manualBody.appendChild(addBtn);
      manualBody.appendChild(el('p', 'hint', 'Новый сервис появится как группа с выбором; добавьте ему домены в редакторе.'));
      manualWrap.appendChild(manualBody);
      listPane.appendChild(manualWrap);

      // Правая колонка: редактор выбранного сервиса
      svcEditorEl = el('section', 'cx-svc-editor');
      svcEditorEl.setAttribute('aria-label', 'Редактор сервиса');

      grid.appendChild(listPane);
      grid.appendChild(svcEditorEl);
      workspace.appendChild(grid);
      svcHost.appendChild(workspace);

      renderServiceEditor();
    }

    // Окно «Добавить сервис из базы» (targetId пуст) или «Подключить набор»
    // к сервису targetId: поиск по каталогу с фильтром по базам, отметка
    // наборов, имя группы и куда её направить, предпросмотр правок.
    function openAdd(targetId) {
      var target = targetId ? model.services().filter(function (x) { return x.id === targetId; })[0] : null;
      var d = el('dialog', 'xk-dialog');
      var hd = el('div', 'xk-head');
      hd.appendChild(el('b', null, target ? 'Подключить набор правил к ' + target.name : 'Добавить сервис'));
      var dateEl = el('span', 'hint', '');
      var x = el('button', 'xk-x', '✕'); x.type = 'button'; x.setAttribute('aria-label', 'Закрыть');
      hd.appendChild(el('span', 'xk-grow'));
      hd.appendChild(dateEl);
      hd.appendChild(x);
      d.appendChild(hd);
      var bodyBox = el('div', 'cx-dlg-body');
      var q = el('input'); q.type = 'search'; q.placeholder = 'Поиск: netflix, chatgpt, заблокированное...';
      q.setAttribute('aria-label', 'Поиск по базе');
      bodyBox.appendChild(q);
      var filter = '';
      var chips = el('div', 'cx-chips');
      chips.setAttribute('role', 'group');
      chips.setAttribute('aria-label', 'Фильтр наборов правил');
      var chipEls = {};
      FILTERS.forEach(function (f) {
        var c = button(f.label, 'cx-chip' + (f.id === filter ? ' on' : ''));
        c.setAttribute('aria-pressed', f.id === filter ? 'true' : 'false');
        chipEls[f.id] = c;
        c.addEventListener('click', function () {
          filter = f.id;
          Object.keys(chipEls).forEach(function (k) {
            chipEls[k].className = 'cx-chip' + (k === filter ? ' on' : '');
            chipEls[k].setAttribute('aria-pressed', k === filter ? 'true' : 'false');
          });
          if (catalog) { show(catalog); }
        });
        chips.appendChild(c);
      });
      bodyBox.appendChild(chips);
      var results = el('div', 'cx-results');
      bodyBox.appendChild(results);
      var picked = {};   // имя@вид -> запись каталога
      var catalog = null;
      var closed = false, iconRequested = false, iconEntries = null, iconError = '';
      var selectedIconUrl = '', iconRenderKey = '', iconButtons = [];
      var nameIn = null, nameEdited = false, routeSel = null, iconBox = null, iconIn = null, iconPreview = null;
      var iconSearch = null, iconOptions = null;
      if (!target) {
        var cols = el('div', 'cx-cols');
        var c1 = el('div'), c2 = el('div');
        c1.appendChild(el('label', null, 'Имя группы'));
        nameIn = el('input'); nameIn.type = 'text';
        nameIn.setAttribute('aria-label', 'Имя группы');
        c1.appendChild(nameIn);
        c2.appendChild(el('label', null, 'Куда отправлять'));
        routeSel = el('select'); routeSel.setAttribute('aria-label', 'Куда отправлять');
        var def = el('option', null, 'Как у остальных сервисов'); def.value = '';
        routeSel.appendChild(def);
        ROUTES.forEach(function (r, i) { var o = el('option', null, routeLabel(r, i)); o.value = r; routeSel.appendChild(o); });
        c2.appendChild(routeSel);
        cols.appendChild(c1); cols.appendChild(c2);
        bodyBox.appendChild(cols);
        iconBox = el('div', 'cx-icon-picker'); iconBox.hidden = true;
        iconBox.appendChild(el('label', null, 'Иконка'));
        iconSearch = el('input'); iconSearch.type = 'search'; iconSearch.placeholder = 'Поиск другой иконки';
        iconSearch.setAttribute('aria-label', 'Поиск иконки');
        iconBox.appendChild(iconSearch);
        iconOptions = el('div', 'cx-icon-options'); iconBox.appendChild(iconOptions);
        iconBox.appendChild(el('label', null, 'URL иконки'));
        var iconRow = el('div', 'cx-icon-row');
        iconIn = el('input'); iconIn.type = 'url'; iconIn.placeholder = 'https://example.org/icon.svg';
        iconIn.setAttribute('aria-label', 'URL иконки');
        var noIcon = button('Без иконки', 'secondary');
        iconRow.appendChild(iconIn); iconRow.appendChild(noIcon);
        iconBox.appendChild(iconRow);
        iconPreview = el('div', 'cx-icon-preview'); iconBox.appendChild(iconPreview);
        bodyBox.appendChild(iconBox);
        iconSearch.addEventListener('input', renderIconOptions);
        iconIn.addEventListener('input', function () { selectedIconUrl = ''; clear(iconPreview); updateIconSelection(); });
        iconIn.addEventListener('change', showIconPreview);
        noIcon.addEventListener('click', function () {
          iconIn.value = ''; selectedIconUrl = ''; showIconPreview(); updateIconSelection();
        });
      }
      var preview = el('div', 'geo-summary');
      var err = el('p', 'xk-err');
      bodyBox.appendChild(preview); bodyBox.appendChild(err);
      d.appendChild(bodyBox);
      var ft = el('div', 'xk-foot');
      var ok = button(target ? 'Подключить' : 'Добавить', 'submit');
      var cancel = button('Отмена', 'submit secondary');
      ft.appendChild(el('span', 'hint', target ? '' : 'Можно и без базы - вписать домены вручную на следующем шаге'));
      ft.appendChild(el('span', 'xk-grow'));
      ft.appendChild(cancel); ft.appendChild(ok);
      d.appendChild(ft);
      document.body.appendChild(d);
      function close() {
        if (closed) { return; }
        closed = true;
        if (activeDialogClose === close) { activeDialogClose = null; }
        if (d.open) { d.close(); }
        if (d.parentNode) { d.parentNode.removeChild(d); }
      }
      if (activeDialogClose) { activeDialogClose(); }
      activeDialogClose = close;
      x.addEventListener('click', close);
      cancel.addEventListener('click', close);
      d.addEventListener('cancel', function (e) { e.preventDefault(); close(); });

      function keys() { return Object.keys(picked); }
      function updateSuggestedName() {
        if (!nameIn || nameEdited) { return; }
        var first = keys()[0];
        nameIn.value = first ? suggestName(picked[first].title) : '';
      }
      function suggestedIcons() {
        var queries = [], seenQueries = {};
        function addQuery(value) {
          value = String(value || '').trim();
          var key = value.toLowerCase();
          if (value && !seenQueries[key]) { queries.push(value); seenQueries[key] = true; }
        }
        addQuery(nameIn.value);
        keys().forEach(function (key) {
          var item = picked[key];
          addQuery(suggestName(item.title));
          addQuery(item.name.replace(/^(itdog|legiz)-/, '').replace(/[-_]/g, ' '));
        });
        var lists = queries.map(function (query) { return searchIcons(iconEntries, query, 6); });
        var out = [], seenUrls = {};
        for (var rank = 0; rank < 6 && out.length < 6; rank++) {
          lists.forEach(function (list) {
            var item = list[rank];
            if (item && out.length < 6 && !seenUrls[item.url]) { out.push(item); seenUrls[item.url] = true; }
          });
        }
        return out;
      }
      function updateIconSelection() {
        iconButtons.forEach(function (item) {
          var selected = item.url === selectedIconUrl;
          item.button.className = 'cx-icon-option' + (selected ? ' on' : '');
          item.button.setAttribute('aria-pressed', selected ? 'true' : 'false');
        });
      }
      function renderIconOptions() {
        if (closed || iconBox.hidden) { return; }
        if (!iconEntries) {
          var status = iconError || 'Загружаю иконки...';
          if (iconRenderKey !== status) {
            clear(iconOptions); iconButtons = [];
            iconOptions.appendChild(el('span', 'hint', status)); iconRenderKey = status;
          }
          return;
        }
        var query = iconSearch.value.trim();
        var found = query ? searchIcons(iconEntries, query, 6) : suggestedIcons();
        var renderKey = found.length ? found.map(function (item) { return item.url; }).join('\n') : 'empty:' + query;
        if (renderKey === iconRenderKey) { updateIconSelection(); return; }
        clear(iconOptions); iconButtons = []; iconRenderKey = renderKey;
        if (!found.length) {
          iconOptions.appendChild(el('span', 'hint', query ? 'Иконки не найдены. Можно указать URL вручную.' :
            'Подходящих иконок нет. Поищите по другому названию или укажите URL.'));
          return;
        }
        found.forEach(function (item) {
          var option = button('', 'cx-icon-option');
          option.setAttribute('aria-label', 'Выбрать иконку ' + item.label);
          var img = el('img'); img.alt = ''; img.loading = 'lazy'; img.decoding = 'async';
          img.addEventListener('error', function () { img.style.visibility = 'hidden'; });
          option.appendChild(img);
          option.appendChild(el('span', 'cx-icon-name', item.label));
          option.appendChild(el('span', 'hint', item.source === 'qure' ? 'Qure' : 'Dashboard'));
          option.addEventListener('click', function () {
            selectedIconUrl = item.url; iconIn.value = item.url;
            updateIconSelection(); showIconPreview();
          });
          iconButtons.push({ button: option, url: item.url });
          iconOptions.appendChild(option);
          img.src = item.url;
        });
        updateIconSelection();
      }
      function showIconPreview() {
        if (!iconPreview) { return; }
        clear(iconPreview);
        var url = iconIn.value.trim();
        if (!url || iconBox.hidden) { return; }
        if (!/^https?:\/\/[^\s"'#]+$/.test(url)) {
          iconPreview.appendChild(el('span', 'hint', 'Укажите прямой URL без пробелов, кавычек и #.'));
          return;
        }
        var img = el('img'); img.alt = 'Предпросмотр иконки';
        img.addEventListener('error', function () {
          if (img.parentNode !== iconPreview) { return; }
          clear(iconPreview);
          iconPreview.appendChild(el('span', 'hint', 'Не удалось загрузить предпросмотр. URL всё ещё можно сохранить.'));
        });
        iconPreview.appendChild(img);
        img.src = url;
      }
      function updatePreview() {
        clear(preview);
        var ks = keys();
        if (iconBox) {
          var showIcon = ks.length > 0 && !model.findByName(nameIn.value.trim());
          if (!showIcon) {
            if (!iconBox.hidden) {
              iconBox.hidden = true; clear(iconOptions); clear(iconPreview);
              iconButtons = []; iconRenderKey = '';
            }
          } else {
            var becameVisible = iconBox.hidden;
            iconBox.hidden = false;
            if (becameVisible) { showIconPreview(); }
            renderIconOptions();
            if (!iconRequested) {
              iconRequested = true;
              loadIconCatalog().then(function (entries) {
                iconEntries = entries;
                if (closed || iconBox.hidden) { return; }
                renderIconOptions();
              })['catch'](function (e) {
                iconError = 'Каталог иконок не загрузился: ' + errText(e) + '. URL можно указать вручную.';
                if (closed || iconBox.hidden) { return; }
                renderIconOptions();
              });
            }
          }
        }
        // без набора - пустая группа, домены вписываются вручную
        ok.disabled = target ? !ks.length : !ks.length && !nameIn.value.trim();
        if (!ks.length && target) { preview.appendChild(el('span', 'hint', 'Отметьте хотя бы один набор.')); return; }
        var group = target ? target.name : (nameIn.value.trim() || '...');
        preview.appendChild(el('div', 'geo-group-title', 'Что появится в конфиге'));
        if (!target) {
          var rt = routeSel.value ? ', по умолчанию - ' + routeSel.value : ' (как у остальных сервисов)';
          preview.appendChild(el('div', 'cx-add', '+ группа ' + group + rt));
        }
        var used = model.usedSources(), taken = [];
        ks.forEach(function (k) {
          var e = picked[k];
          preview.appendChild(el('div', 'cx-add', '+ база правил ' + e.name + '@' + e.kind + ' (' + (SOURCE_LABELS[e.source] || e.source) + ')'));
          preview.appendChild(el('div', 'cx-add', '+ правило: ' + e.name + ' → ' + group + ', перед встроенными сервисами'));
          (used[k] || []).forEach(function (n) { if (n !== group && taken.indexOf(n) < 0) { taken.push(n); } });
        });
        if (taken.length) {
          var w = el('div', 'geo-warn warn');
          w.appendChild(el('span', 'geo-warn-tag', 'ПЕРЕХВАТ'));
          w.appendChild(el('div', null, 'Эти наборы уже работают в: ' + taken.join(', ') + '. Правила ' + group +
            ' проверяются раньше, поэтому группа ' + group + ' заберёт (перехватит) этот трафик себе. ' +
            'Если нужно просто поменять, куда идёт трафик сервиса, - выберите это в панели Mihomo, новая группа не нужна.'));
          preview.appendChild(w);
        }
      }
      function show(cat) {
        clear(results);
        var used = model.usedSources();
        if (!q.value.trim()) { results.appendChild(el('p', 'hint', 'Начните вводить название сервиса.')); return; }
        var pool = cat.filter(function (e) {
          return !filter || (filter === 'used' ? !!used[e.name + '@' + e.kind] : e.source === filter);
        });
        var groups = searchCatalog(pool, q.value, 30);
        if (!groups.length) {
          results.appendChild(el('p', 'hint', 'Ничего не нашлось. Можно создать свой сервис и добавить ему домены вручную.'));
          return;
        }
        groups.forEach(function (g) {
          g.items.forEach(function (e) {
            var k = e.name + '@' + e.kind;
            var lab = el('label', 'geo-country' + (picked[k] ? ' on' : ''));
            var cb = el('input'); cb.type = 'checkbox'; cb.checked = !!picked[k];
            var usedBy = used[k] || [];
            if (target && usedBy.indexOf(target.name) >= 0) { cb.disabled = true; }
            cb.addEventListener('change', function () {
              if (cb.checked) { picked[k] = e; } else { delete picked[k]; }
              lab.className = 'geo-country' + (cb.checked ? ' on' : '');
              updateSuggestedName();
              updatePreview();
            });
            lab.appendChild(cb);
            lab.appendChild(el('span', 'geo-name', e.name));
            lab.appendChild(el('span', 'hint cx-desc', e.title + (usedBy.length ? ' · уже в: ' + usedBy.join(', ') : '')));
            lab.appendChild(el('span', 'geo-code', kindTag(e)));
            results.appendChild(lab);
          });
        });
      }
      if (nameIn) {
        nameIn.addEventListener('input', function () { nameEdited = true; updatePreview(); });
        routeSel.addEventListener('change', updatePreview);
      }
      updatePreview();
      results.appendChild(el('p', 'hint', 'Загружаю базу...'));
      loadCatalog().then(function (cat) {
        catalog = cat;
        if (catalogDate) { dateEl.textContent = 'базы обновлены ' + catalogDate.slice(8) + '.' + catalogDate.slice(5, 7); }
        show(cat);
        q.addEventListener('input', function () { show(cat); });
      })['catch'](function (e) { clear(results); results.appendChild(el('p', 'msg-err', 'База не загрузилась: ' + errText(e))); });

      ok.addEventListener('click', function () {
        err.textContent = '';
        var id = targetId, created = false, note = '';
        try {
          if (!target) {
            // имя занято существующей группой - подключить наборы к ней
            var existing = model.findByName(nameIn.value.trim());
            if (existing) { id = existing; note = 'Группа ' + nameIn.value.trim() + ' уже есть - наборы подключены к ней.'; }
            else {
              id = model.addService(nameIn.value.trim(), 'other', routeSel.value); created = true;
              if (keys().length && iconIn.value.trim()) { model.setServiceIcon(id, iconIn.value.trim()); }
            }
          }
          // сначала проверить все отмеченные наборы, потом добавлять - без «половины»
          keys().forEach(function (k) { var e = picked[k]; model.checkSource(id, e.name, e.kind, e.url); });
          keys().forEach(function (k) { var e = picked[k]; model.addSource(id, e.name, e.kind, e.url); });
        } catch (e) {
          if (created) { model.removeUserService(id); }
          err.textContent = e.message; return;
        }
        close();
        selectedServiceId = id;
        svcMobileView = 'editor';
        msg(note, note ? 'ok' : null);
        draw();
      });
      d.showModal();
      q.focus();
    }

    function draw() {
      // Перерисовка сначала опустошает список: страница на миг укорачивается,
      // и браузер сбрасывает прокрутку вверх. Держим высоту и позицию.
      var keepY = window.pageYOffset;
      svcHost.style.minHeight = svcHost.offsetHeight + 'px';
      modCards.render();
      var services = model.services();
      renderServiceList();

      clear(domHost);
      var any = false;
      var rows2 = el('div', 'xk-rows');
      services.forEach(function (s) {
        if (s.deleted) { return; }
        model.domains(s.id).forEach(function (d) {
          if (d.builtin) { return; }
          any = true;
          var r = domainRow(s.id, d);
          r.insertBefore(el('span', 'geo-code', '→ ' + s.name), r.lastChild);
          rows2.appendChild(r);
        });
      });
      if (!any) { rows2.appendChild(el('div', 'xk-empty', 'Своих доменов пока нет.')); }
      domHost.appendChild(rows2);
      domHost.appendChild(addDomainRow(services, null));
      svcHost.style.minHeight = '';
      if (window.pageYOffset !== keepY) { window.scrollTo(window.pageXOffset, keepY); }
      refreshChanges();
    }

    function body() {
      var st = model.serialize(), ms = mods.serialize();
      st.geofilter = ms.geofilter;
      st.subscriptions = ms.subscriptions;
      st.proxies = ms.proxies;
      return stateBody(st);
    }
    function post(url) {
      return fetchJson(url, { method: 'POST', body: body(), headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }

    diffBtn.addEventListener('click', function () {
      busy(true); clear(chOut); chOut.appendChild(el('p', 'hint', 'Собираю конфиг на роутере...'));
      Promise.all([fetchJson('/api/config'), post('/api/constructor/preview')]).then(function (res) {
        if (!alive()) { return; }
        clear(chOut);
        if (res[1].check && !res[1].check.ok) {
          chOut.appendChild(el('p', 'msg-err', 'Собранный конфиг не проходит mihomo -t:'));
          chOut.appendChild(el('pre', null, res[1].check.output || ''));
        }
        opts.renderDiff(chOut, res[0].text || '', res[1].text || '', 'сейчас', 'после применения');
      })['catch'](function (e) { clear(chOut); chOut.appendChild(el('p', 'msg-err', 'Не удалось собрать: ' + errText(e))); })
        .then(function () { busy(false); refreshChanges(); });
    });

    applyBtn.addEventListener('click', function () {
      var svcErrs = serviceErrorList();
      if (svcErrs.length) {
        var bad = svcErrs[0];
        var dr = getSvcDraft(bad.id);
        if (bad.field === 'iconUrl') { dr.iconOpen = true; }
        svcBlk.select();
        openService(bad.id, false);
        msg(bad.name + ' · ' + bad.message, 'err');
        var badField = svcEditorEl && svcEditorEl.querySelector && svcEditorEl.querySelector(bad.field === 'iconUrl' ? '#cx-icon-url' : '#cx-check-url');
        if (badField) { badField.focus(); }
        return;
      }
      busy(true); clear(chOut);
      chOut.appendChild(el('p', 'hint', 'Применяю: сборка, mihomo -t, бэкап, перезапуск ядра - до пары минут...'));
      post('/api/constructor/apply?base=' + encodeURIComponent(data.base || '')).then(function (r) {
        if (!alive()) { return; }
        v.dirty = false;
        // перечитать состояние с роутера, сообщение - сверху новой страницы
        var applied = constructorApplyResult(r);
        renderConstructor(modeBar, { renderDiff: opts.renderDiff, templateAction: opts.templateAction, again: true,
          flash: applied.text, flashKind: applied.kind });
      })['catch'](function (e) {
        clear(chOut);
        var d = e.data || {};
        if (d.error === 'check_failed' && d.check) {
          chOut.appendChild(el('p', 'msg-err', 'Конфиг не прошёл mihomo -t - ничего не записано:'));
          chOut.appendChild(el('pre', null, d.check.output || ''));
        } else if (d.error === 'restart_failed') {
          if (d.base) { data.base = d.base; }
          chOut.appendChild(el('p', 'msg-err', 'Ядро не поднялось с новым конфигом' + (d.rolled_back ? ' - вернул прежний конфиг.' : ' - откат не удался, проверьте по SSH.')));
        } else if (d.error === 'conflict') {
          // config.yaml поменяли с момента открытия - правки конструктора от
          // текста не зависят: берём новый отпечаток и применяем ещё раз
          chOut.appendChild(el('p', 'msg-err', 'config.yaml изменился, пока была открыта вкладка (например, в YAML-режиме). ' +
            'Ваши правки сохранены - нажмите «Проверить и применить» ещё раз.'));
          fetchJson('/api/constructor').then(function (fresh) { if (alive()) { data.base = fresh.base; } })['catch'](function () {});
        } else {
          chOut.appendChild(el('p', 'msg-err', 'Не применено: ' + errText(e)));
        }
        busy(false); refreshChanges();
      });
    });

    resetBtn.addEventListener('click', function () {
      if (v.dirty && !window.confirm('Отменить все несохранённые изменения конструктора?')) { return; }
      v.dirty = false;
      renderConstructor(modeBar, { renderDiff: opts.renderDiff, templateAction: opts.templateAction, again: true });
    });

    draw();
  })['catch'](function (err) {
    if (!alive()) { return; }
    showError('Не удалось загрузить конструктор: ', { message: errText(err) });
    if (modeBar) { app.insertBefore(modeBar, app.firstChild); }
  });
}
