// Вкладка «Файлы» (/files): файловый менеджер от корня «/» - дерево каталогов,
// список текущего каталога и редактор текстового файла (макет B).
//
// Сервер (stats_files.py через /api/fm/*) сам отклоняет всё опасное: выход за
// пределы пути, чтение устройств, удаление системных каталогов. Здесь только
// интерфейс. Все строки с сервера выводятся только через textContent.
// На узком экране колонки превращаются в экраны (дерево -> список -> редактор).

import { app, clearApp, el, fetchJson, session, viewGuard } from './app-core.js';

var ERRORS = {
  bad_path: 'Некорректный путь.',
  bad_query: 'Пустой запрос поиска.',
  bad_name: 'Некорректное имя файла.',
  not_found: 'Не найдено.',
  not_dir: 'Это не каталог.',
  permission: 'Нет прав на эту операцию.',
  readonly: 'Файл панели доступен только для чтения.',
  protected: 'Системный каталог нельзя удалить или переименовать.',
  exists: 'Такое имя уже есть.',
  not_empty: 'Каталог не пуст.',
  confirm_required: 'Нужно подтверждение удаления.',
  conflict: 'Файл на роутере изменился после открытия.',
  too_large: 'Файл слишком большой.',
  not_text: 'Это не текстовый файл - его можно только скачать.',
  not_regular: 'Это не обычный файл (устройство, сокет или каталог).',
  no_space: 'Не хватает места на диске.',
  truncated: 'Загрузка оборвалась.',
  rate_limited: 'Слишком много операций подряд, подождите.',
  io: 'Ошибка ввода-вывода на роутере.'
};

var fm = null;        // состояние открытой вкладки; null - вкладка закрыта
var cmPromise = null;

function errText(err) {
  var code = err && err.message;
  return ERRORS[code] || (code ? 'Ошибка: ' + code : 'Ошибка запроса.');
}

function enc(s) { return encodeURIComponent(s); }

function fmtSize(n) {
  if (n === null || n === undefined) { return '-'; }
  if (n < 1024) { return n + ' Б'; }
  if (n < 1048576) { return (n / 1024).toFixed(1).replace('.', ',') + ' КБ'; }
  if (n < 1073741824) { return (n / 1048576).toFixed(1).replace('.', ',') + ' МБ'; }
  return (n / 1073741824).toFixed(1).replace('.', ',') + ' ГБ';
}

function fmtTime(t) {
  if (!t) { return '-'; }
  var d = new Date(t * 1000);
  function p(n) { return (n < 10 ? '0' : '') + n; }
  return p(d.getDate()) + '.' + p(d.getMonth() + 1) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

function joinPath(dir, name) { return (dir === '/' ? '' : dir) + '/' + name; }
function parentPath(path) {
  var i = path.lastIndexOf('/');
  return i <= 0 ? '/' : path.slice(0, i);
}
function baseName(path) { return path.slice(path.lastIndexOf('/') + 1) || '/'; }
// Схлопывает «.» и «..»: выше корня не поднимается.
function normPath(path) {
  var out = [];
  path.split('/').forEach(function (s) {
    if (!s || s === '.') { return; }
    if (s === '..') { out.pop(); } else { out.push(s); }
  });
  return '/' + out.join('/');
}

export function filesDirty() { return !!(fm && fm.file && fm.dirty); }

export function stopFiles() {
  if (fm) {
    fm.uploads.forEach(function (x) { try { x.abort(); } catch (e) { /* уже завершён */ } });
    fm = null;
  }
}

// ----- CodeMirror (грузится только на этой вкладке) -----

function loadCodeMirror() {
  if (window.CodeMirror) { return Promise.resolve(window.CodeMirror); }
  if (cmPromise) { return cmPromise; }
  var cssReady = new Promise(function (resolve) {
    var link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = 'codemirror.css';
    link.onload = resolve;
    link.onerror = resolve;
    document.head.appendChild(link);
  });
  cmPromise = cssReady.then(function () { return new Promise(function (resolve, reject) {
    var s = document.createElement('script');
    s.src = 'codemirror.js';
    s.onload = function () { window.CodeMirror ? resolve(window.CodeMirror) : reject(new Error('cm')); };
    s.onerror = function () { cmPromise = null; reject(new Error('cm')); };
    document.head.appendChild(s);
  }); });
  return cmPromise;
}

// Обёртка одинаковая для CodeMirror и запасного textarea.
function createEditor(host, text, readonly, onChange) {
  return loadCodeMirror().then(function (CM) {
    var cm = CM(host, {
      value: text, lineNumbers: true, indentUnit: 2, tabSize: 2, indentWithTabs: false,
      readOnly: readonly ? 'nocursor' : false,
      extraKeys: { Tab: function (c) { c.replaceSelection('  '); } }
    });
    cm.on('change', onChange);
    return { getValue: function () { return cm.getValue(); }, refresh: function () { cm.refresh(); } };
  }, function () {
    var ta = el('textarea', 'fm-textarea');
    ta.value = text;
    ta.readOnly = readonly;
    ta.spellcheck = false;
    ta.addEventListener('input', onChange);
    host.appendChild(ta);
    return { getValue: function () { return ta.value; }, refresh: function () {} };
  });
}

// ----- каркас -----

export function renderFiles() {
  stopFiles();
  clearApp();
  fm = {
    guard: viewGuard(), cwd: null, listing: null, hidden: false, sort: 'name',
    tree: {}, file: null, dirty: false, editor: null, uploads: [], busy: false, query: '', scope: 'here', results: null
  };
  var root = el('div', 'fm');
  root.setAttribute('data-view', 'list');
  fm.root = root;
  fm.treeCol = el('div', 'fm-col fm-tree');
  fm.listCol = el('div', 'fm-col fm-list');
  fm.editCol = el('div', 'fm-col fm-edit');
  root.appendChild(fm.treeCol);
  root.appendChild(fm.listCol);
  root.appendChild(fm.editCol);
  app.appendChild(root);
  fm.tree['/'] = { open: true, dirs: null };
  drawEditor();
  var start = '/';
  try { start = sessionStorage.getItem('fm.cwd') || '/'; } catch (e) { /* хранилище недоступно */ }
  openDir(start, true);
}

function setView(v) {
  if (!fm) { return; }
  fm.root.setAttribute('data-view', v);
  refreshMore();
}

// ----- прокрутка с маркером «ниже ещё N» -----

// Маркер прилипает к низу прокручиваемого блока и считает строки, которые
// целиком или наполовину ниже видимой области. Клик прокручивает на экран.
function moreMarker(box, rowSel) {
  var more = el('button', 'fm-more');
  more.type = 'button';
  more.addEventListener('click', function () { box.scrollTop += Math.max(40, box.clientHeight - 60); });
  function update() {
    var bottom = box.scrollTop + box.clientHeight - more.offsetHeight;
    var rows = box.querySelectorAll(rowSel);
    var n = 0;
    for (var i = rows.length - 1; i >= 0; i--) {
      if (rows[i].hidden) { continue; }
      if (rows[i].offsetTop + rows[i].offsetHeight / 2 > bottom) { n++; } else { break; }
    }
    more.textContent = '▼ ниже ещё ' + n;
    more.style.visibility = n ? 'visible' : 'hidden';
  }
  box.addEventListener('scroll', update);
  box.appendChild(more);
  return update;
}

function refreshMore() {
  if (!fm) { return; }
  if (fm.updateTreeMore) { fm.updateTreeMore(); }
  if (fm.updateListMore) { fm.updateListMore(); }
}

function notice(text, bad) {
  if (!fm) { return; }
  var old = fm.listCol.querySelector('.fm-msg');
  if (old) { old.parentNode.removeChild(old); }
  if (!text) { return; }
  var n = el('div', bad ? 'msg-err fm-msg' : 'msg-ok fm-msg', text);
  fm.listCol.insertBefore(n, fm.listCol.firstChild);
}

function fail(err) { notice(errText(err), true); }

// ----- дерево -----

function loadChildren(path) {
  var node = fm.tree[path] || (fm.tree[path] = { open: false, dirs: null });
  if (node.dirs) { return Promise.resolve(node); }
  var guard = fm.guard;
  return fetchJson('/api/fm/tree?path=' + enc(path)).then(function (d) {
    if (!guard()) { return node; }
    node.dirs = d.dirs || [];
    return node;
  }, function () { node.dirs = []; return node; });
}

function revealPath(path) {
  var parts = path.split('/').filter(Boolean);
  var chain = Promise.resolve();
  var cur = '/';
  var steps = ['/'];
  parts.forEach(function (p) { cur = joinPath(cur, p); steps.push(cur); });
  steps.forEach(function (p, i) {
    chain = chain.then(function () {
      if (!fm || i === steps.length - 1) { return null; }
      return loadChildren(p).then(function (node) { node.open = true; });
    });
  });
  return chain.then(drawTree);
}

function drawTree() {
  if (!fm) { return; }
  var col = fm.treeCol;
  var keep = col.scrollTop;
  while (col.firstChild) { col.removeChild(col.firstChild); }
  col.appendChild(toolBtn('← К списку', 'fm-back', function () { setView('list'); }));
  col.appendChild(el('div', 'fm-head', 'ФАЙЛОВАЯ СИСТЕМА'));
  function walk(path, depth) {
    var node = fm.tree[path] || { open: false, dirs: null };
    var row = el('div', 'fm-trow' + (path === fm.cwd ? ' on' : ''));
    row.style.setProperty('--indent', (8 + depth * 14) + 'px');
    var tog = el('button', 'fm-tog', node.open ? '▾' : '▸');
    tog.type = 'button';
    tog.setAttribute('aria-label', node.open ? 'Свернуть' : 'Развернуть');
    tog.addEventListener('click', function () {
      if (node.open) { node.open = false; drawTree(); return; }
      loadChildren(path).then(function (n) { n.open = true; drawTree(); });
    });
    var name = el('button', 'fm-tname', path === '/' ? '/' : baseName(path));
    name.type = 'button';
    name.addEventListener('click', function () { openDir(path); });
    row.appendChild(tog);
    row.appendChild(name);
    col.appendChild(row);
    if (node.open && node.dirs) {
      node.dirs.forEach(function (d) { walk(joinPath(path, d), depth + 1); });
    }
  }
  walk('/', 0);
  fm.updateTreeMore = moreMarker(col, '.fm-trow');
  col.scrollTop = keep;
  fm.updateTreeMore();
}

// ----- список -----

function openDir(path, silent, repeatSearch) {
  if (!fm) { return Promise.resolve(); }
  if (fm.dirty && !silent && !window.confirm('Несохранённые правки файла пропадут. Перейти?')) { return Promise.resolve(); }
  var guard = fm.guard;
  var seq = (fm.dirSeq = (fm.dirSeq || 0) + 1);
  return fetchJson('/api/fm/list?path=' + enc(path) + '&hidden=' + (fm.hidden ? '1' : '0')).then(function (data) {
    if (!guard() || !fm || fm.dirSeq !== seq) { return; }
    if (data.path !== fm.cwd) { fm.query = ''; fm.results = null; }
    fm.searchSeq = (fm.searchSeq || 0) + 1;
    fm.cwd = data.path;
    fm.listing = data;
    try { sessionStorage.setItem('fm.cwd', data.path); } catch (e) { /* не страшно */ }
    drawList();
    setView('list');
    if (repeatSearch && fm.query.trim() && !isLiveFilter()) { runSearch(); }
    return revealPath(data.path);
  }, function (err) {
    if (!guard() || !fm || fm.dirSeq !== seq) { return; }
    if (!fm.listing) { fm.cwd = '/'; fm.listing = { entries: [], path: '/', truncated: false }; drawList(); drawTree(); }
    fail(err);
  });
}

function sortedEntries(entries) {
  var list = entries.slice();
  var key = fm.sort;
  list.sort(function (a, b) {
    var ad = a.type === 'dir' || a.link_dir ? 0 : 1;
    var bd = b.type === 'dir' || b.link_dir ? 0 : 1;
    if (ad !== bd) { return ad - bd; }
    if (key === 'size') { return (b.size || 0) - (a.size || 0); }
    if (key === 'mtime') { return (b.mtime || 0) - (a.mtime || 0); }
    var left = a.name || a.path;
    var right = b.name || b.path;
    return left < right ? -1 : (left > right ? 1 : 0);
  });
  return list;
}

function drawCrumbs(host) {
  var parts = fm.cwd.split('/').filter(Boolean);
  var cur = '/';
  var root = el('button', 'fm-crumb', '/');
  root.type = 'button';
  root.addEventListener('click', function () { openDir('/'); });
  host.appendChild(root);
  parts.forEach(function (p) {
    cur = joinPath(cur, p);
    var target = cur;
    host.appendChild(el('span', 'hint', '/'));
    var b = el('button', 'fm-crumb', p);
    b.type = 'button';
    b.addEventListener('click', function () { openDir(target); });
    host.appendChild(b);
  });
}

function toolBtn(label, cls, fn) {
  var b = el('button', 'theme-btn fm-btn' + (cls ? ' ' + cls : ''), label);
  b.type = 'button';
  b.addEventListener('click', fn);
  return b;
}

function mobileButton(label, text, fn) {
  var button = toolBtn(text, 'fm-mobile', fn);
  button.setAttribute('aria-label', label);
  button.title = label;
  return button;
}

function iconButton(label, path, fn) {
  var button = mobileButton(label, '', fn);
  var ns = 'http://www.w3.org/2000/svg';
  var svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  var shape = document.createElementNS(ns, 'path');
  shape.setAttribute('d', path);
  svg.appendChild(shape);
  button.appendChild(svg);
  return button;
}

// Диалог принадлежит текущей колонке и исчезает при её перерисовке.
function showSheet(host, title, fill) {
  var dlg = el('dialog', 'fm-sheet');
  dlg.setAttribute('aria-label', title);
  var head = el('div', 'fm-sheet-head');
  head.appendChild(el('strong', null, title));
  var close = toolBtn('×', '', function () { dlg.close(); });
  close.setAttribute('aria-label', 'Закрыть');
  head.appendChild(close);
  dlg.appendChild(head);
  function action(label, fn, cls) {
    dlg.appendChild(toolBtn(label, cls, function () { dlg.close(); fn(); }));
  }
  fill(dlg, action);
  dlg.addEventListener('close', function () { dlg.remove(); });
  dlg.addEventListener('click', function (e) {
    if (e.target !== dlg) { return; }
    var box = dlg.getBoundingClientRect();
    if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom) { dlg.close(); }
  });
  host.appendChild(dlg);
  dlg.showModal();
}

function downloadLink(path) {
  var dl = el('a', 'theme-btn fm-btn', 'Скачать');
  dl.href = '/api/fm/download?path=' + enc(path);
  dl.setAttribute('download', baseName(path));
  return dl;
}

function fileMenu(path, dir, regular, editor) {
  return mobileButton('Действия ' + baseName(path), editor ? 'Действия ⋯' : '•••', function () {
    showSheet(editor ? fm.editCol : fm.listCol, baseName(path), function (dlg, action) {
      if (!editor && (dir || regular)) {
        action('Открыть', function () { if (dir) { openDir(path); } else { openFile(path); } });
      }
      if (regular) {
        var dl = downloadLink(path);
        dl.addEventListener('click', function () { dlg.close(); });
        dlg.appendChild(dl);
        action('Переименовать', function () { renamePath(path); });
      }
      action('Удалить…', function () { removePath(path, false); }, 'danger');
    });
  });
}

function filterSheet(scope, sort) {
  showSheet(fm.listCol, 'Поиск и сортировка', function (dlg, action) {
    function field(title, source) {
      var label = el('label', null, title);
      var select = source.cloneNode(true);
      select.value = source.value;
      label.appendChild(select);
      dlg.appendChild(label);
      return select;
    }
    var where = field('Где искать', scope);
    var order = field('Сортировка', sort);
    var hidden = el('input');
    hidden.type = 'checkbox';
    hidden.checked = fm.hidden;
    var label = el('label', 'fm-hid');
    label.appendChild(hidden);
    label.appendChild(document.createTextNode('Показывать .bak и .part'));
    dlg.appendChild(label);
    action('Применить', function () {
      var reload = fm.hidden !== hidden.checked;
      fm.searchSeq = (fm.searchSeq || 0) + 1;
      fm.scope = where.value;
      fm.sort = order.value;
      fm.hidden = hidden.checked;
      fm.results = null;
      if (reload) { openDir(fm.cwd, true, true); return; }
      drawList();
      if (fm.query.trim() && !isLiveFilter()) { runSearch(); }
    }, 'fm-primary');
  });
}

function drawList() {
  var col = fm.listCol;
  // Перерисовка того же каталога (открыли файл, загрузили) не сбрасывает прокрутку.
  var key = fm.results ? 'find:' + fm.results.path + '\n' + fm.results.query : fm.cwd;
  var keep = fm.rowsBox && fm.rowsKey === key ? fm.rowsBox.scrollTop : 0;
  while (col.firstChild) { col.removeChild(col.firstChild); }
  var top = el('div', 'fm-location');
  top.appendChild(iconButton('Дерево каталогов', 'M3 3H9V9H3Z M6 9V18H14 M14 15H21V21H14Z M6 12H11', function () { setView('tree'); }));
  var up = iconButton('На уровень выше', 'M5 11L12 4L19 11 M12 4V20', function () { openDir(parentPath(fm.cwd)); });
  up.disabled = fm.cwd === '/';
  top.appendChild(up);
  var crumbs = el('div', 'fm-crumbs');
  drawCrumbs(crumbs);
  top.appendChild(crumbs);
  var add = mobileButton('Добавить', '+', function () {
    showSheet(col, 'Добавить в ' + fm.cwd, function (dlg, action) {
      action('Загрузить', function () { input.click(); });
      action('Новая папка', makeDir);
      action('Новый файл', makeFile);
    });
  });
  add.classList.add('fm-primary');
  top.appendChild(add);
  col.appendChild(top);

  var bar = el('div', 'fm-bar');
  var input = el('input');
  input.type = 'file';
  input.multiple = true;
  input.hidden = true;
  input.addEventListener('change', function () { uploadFiles(input.files); input.value = ''; });
  bar.appendChild(input);
  bar.appendChild(toolBtn('Загрузить', 'fm-primary', function () { input.click(); }));
  bar.appendChild(toolBtn('Папка', '', makeDir));
  bar.appendChild(toolBtn('Файл', '', makeFile));
  col.appendChild(bar);

  var drop = el('div', 'fm-drop', 'Перетащите файлы сюда');
  ['dragenter', 'dragover'].forEach(function (ev) {
    drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.add('over'); });
  });
  ['dragleave', 'drop'].forEach(function (ev) {
    drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.remove('over'); });
  });
  drop.addEventListener('drop', function (e) {
    if (e.dataTransfer && e.dataTransfer.files) { uploadFiles(e.dataTransfer.files); }
  });
  col.appendChild(drop);
  fm.progress = el('div', 'fm-progress');
  col.appendChild(fm.progress);

  var controls = el('div', 'fm-controls');
  var find = el('div', 'fm-find');
  var q = el('input');
  q.type = 'search';
  q.placeholder = 'Имя, *.yaml или путь';
  q.title = 'Имя, *.yaml или путь /opt/etc/';
  q.enterKeyHint = 'search';
  q.setAttribute('aria-label', 'Поиск');
  q.value = fm.query;
  q.addEventListener('input', function () {
    fm.searchSeq = (fm.searchSeq || 0) + 1;
    fm.query = q.value;
    if (fm.results) { fm.results = null; drawList(); focusFind(); return; }
    applyFilter();
  });
  q.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') { e.preventDefault(); runSearch(); }
    else if (e.key === 'Escape' && (q.value || fm.results)) {
      e.preventDefault();
      fm.searchSeq = (fm.searchSeq || 0) + 1;
      fm.query = ''; fm.results = null; drawList(); focusFind();
    }
  });
  find.appendChild(q);
  var scope = el('select', 'fm-sort');
  [['here', 'в каталоге'], ['deep', 'вглубь'], ['root', 'от корня /']].forEach(function (o) {
    var opt = el('option', null, o[1]);
    opt.value = o[0];
    if (o[0] === fm.scope) { opt.selected = true; }
    scope.appendChild(opt);
  });
  scope.setAttribute('aria-label', 'Где искать');
  scope.title = 'В каталоге - фильтр текущего списка; вглубь - во всех подкаталогах текущего; от корня - по всему роутеру';
  scope.addEventListener('change', function () {
    fm.searchSeq = (fm.searchSeq || 0) + 1;
    fm.scope = scope.value;
    fm.results = null;
    if (fm.query.trim() && !isLiveFilter()) { runSearch(); } else { drawList(); }
  });
  find.appendChild(scope);
  controls.appendChild(find);

  var viewOpts = el('div', 'fm-view-opts');
  var sort = el('select', 'fm-sort');
  [['name', 'по имени'], ['size', 'по размеру'], ['mtime', 'по дате']].forEach(function (o) {
    var opt = el('option', null, o[1]);
    opt.value = o[0];
    if (o[0] === fm.sort) { opt.selected = true; }
    sort.appendChild(opt);
  });
  sort.setAttribute('aria-label', 'Сортировка');
  sort.addEventListener('change', function () { fm.sort = sort.value; drawList(); });
  viewOpts.appendChild(sort);
  var hid = el('label', 'fm-hid');
  var cb = el('input');
  cb.type = 'checkbox';
  cb.checked = fm.hidden;
  cb.addEventListener('change', function () { fm.hidden = cb.checked; openDir(fm.cwd, true); });
  hid.appendChild(cb);
  hid.appendChild(document.createTextNode(' .bak/.part'));
  viewOpts.appendChild(hid);
  controls.appendChild(viewOpts);
  var filter = iconButton('Фильтры и сортировка', 'M3 7H7 M11 7H21 M3 17H13 M17 17H21 M7 7A2 2 0 1 0 11 7A2 2 0 1 0 7 7 M13 17A2 2 0 1 0 17 17A2 2 0 1 0 13 17', function () {
    filterSheet(scope, sort);
  });
  find.appendChild(filter);
  col.appendChild(controls);
  var options = [];
  if (fm.scope !== 'here') { options.push(fm.scope === 'deep' ? 'С подпапками' : 'От корня'); }
  if (fm.sort !== 'name') { options.push(sort.options[sort.selectedIndex].text); }
  if (fm.hidden) { options.push('.bak/.part'); }
  if (options.length) { col.appendChild(el('div', 'fm-option-summary hint', options.join(' · '))); }
  fm.findInfo = el('div', 'hint fm-found');
  col.appendChild(fm.findInfo);
  fm.findInput = q;

  var table = el('div', 'fm-rows');
  if (fm.results) {
    sortedEntries(fm.results.results).forEach(function (r) { table.appendChild(rowForResult(r, fm.results.path)); });
  } else {
    if (fm.cwd !== '/') {
      table.appendChild(rowFor({ name: '..', type: 'dir' }, parentPath(fm.cwd), true));
    }
    sortedEntries(fm.listing.entries).forEach(function (e) {
      var row = rowFor(e, joinPath(fm.cwd, e.name), false);
      row.setAttribute('data-name', e.name.toLowerCase());
      table.appendChild(row);
    });
  }
  fm.noHits = el('p', 'hint fm-nohits', 'Ничего не найдено.');
  table.appendChild(fm.noHits);
  col.appendChild(table);
  fm.rowsBox = table;
  fm.rowsKey = key;
  fm.updateListMore = moreMarker(table, '.fm-row');
  if (fm.listing.truncated && !fm.results) {
    col.appendChild(el('p', 'hint', 'Показаны не все записи: в каталоге их слишком много.'));
  }
  applyFilter();
  table.scrollTop = keep;
  fm.updateListMore();
}

function focusFind() {
  if (fm && fm.findInput) {
    fm.findInput.focus();
    var n = fm.findInput.value.length;
    try { fm.findInput.setSelectionRange(n, n); } catch (e) { /* type=search без выделения */ }
  }
}

// Фильтр текущего списка на лету: область «в каталоге» и запрос без «/».
function isLiveFilter() { return fm.scope === 'here' && fm.query.indexOf('/') < 0; }

// Строка поиска: имя или маска ищется по области из списка; запрос с «/»
// задаёт и каталог: «/opt/etc/mih» - от /opt/etc, «etc/mih» - от текущего,
// «../» или «/opt/etc/» (имя пустое) - просто переход в каталог.
function runSearch() {
  var raw = fm.query.trim();
  if (!raw) { return; }
  var base, name;
  var slash = raw.lastIndexOf('/');
  if (slash >= 0) {
    var dirPart = raw.slice(0, slash);
    name = raw.slice(slash + 1);
    base = normPath(raw.charAt(0) === '/' ? dirPart || '/' : joinPath(fm.cwd, dirPart));
    if (!name) { fm.query = ''; fm.results = null; openDir(base); return; }
  } else {
    if (fm.scope === 'here') { applyFilter(); return; }
    name = raw;
    base = fm.scope === 'root' ? '/' : fm.cwd;
  }
  fm.findInfo.textContent = 'Ищу «' + name + '» в ' + base + '...';
  var guard = fm.guard;
  var seq = (fm.searchSeq = (fm.searchSeq || 0) + 1);
  fetchJson('/api/fm/find?path=' + enc(base) + '&q=' + enc(name) + '&hidden=' + (fm.hidden ? '1' : '0')).then(function (data) {
    if (!guard() || !fm || fm.searchSeq !== seq) { return; }
    fm.results = data;
    drawList();
    focusFind();
  }, function (err) {
    if (!guard() || !fm || fm.searchSeq !== seq) { return; }
    fm.findInfo.textContent = errText(err);
  });
}

function rowFor(e, path, isUp) {
  var isDir = e.type === 'dir' || e.link_dir;
  var row = el('div', 'fm-row' + (fm.file && fm.file.path === path ? ' on' : ''));
  var main = el('button', 'fm-rmain');
  main.type = 'button';
  main.appendChild(el('span', 'fm-ico ' + (isDir ? 'dir' : 'file')));
  var label = e.name + (e.type === 'link' ? ' -> ' + (e.link || '') : '');
  main.appendChild(el('span', 'fm-name', label));
  main.appendChild(el('span', 'fm-size', isDir || isUp ? '' : fmtSize(e.size)));
  main.appendChild(el('span', 'fm-time', isUp ? '' : fmtTime(e.mtime)));
  main.addEventListener('click', function () {
    if (isDir) { openDir(path); }
    else if (e.type === 'file' || e.type === 'link') { openFile(path); }
  });
  row.appendChild(main);
  if (!isUp) {
    var del = el('button', 'fm-rdel', '×');
    del.type = 'button';
    del.setAttribute('aria-label', 'Удалить ' + e.name);
    del.addEventListener('click', function () { removePath(path, false); });
    row.appendChild(del);
    row.appendChild(fileMenu(path, isDir, !isDir && (e.type === 'file' || e.type === 'link'), false));
  } else { row.classList.add('fm-parent'); }
  return row;
}

function rowForResult(r, base) {
  var isDir = r.type === 'dir' || r.link_dir;
  var row = el('div', 'fm-row' + (fm.file && fm.file.path === r.path ? ' on' : ''));
  var main = el('button', 'fm-rmain');
  main.type = 'button';
  main.title = r.path;
  main.appendChild(el('span', 'fm-ico ' + (isDir ? 'dir' : 'file')));
  var rel = base === '/' ? r.path.slice(1) : r.path.slice(base.length + 1);
  var name = el('span', 'fm-name fm-rpath');
  var cut = rel.lastIndexOf('/');
  if (cut >= 0) { name.appendChild(el('span', 'fm-rdir', rel.slice(0, cut + 1))); }
  name.appendChild(el('span', 'fm-rfile', rel.slice(cut + 1)));
  main.appendChild(name);
  main.appendChild(el('span', 'fm-size', isDir ? '' : fmtSize(r.size)));
  main.appendChild(el('span', 'fm-time', fmtTime(r.mtime)));
  main.addEventListener('click', function () {
    if (isDir) { openDir(r.path); }
    else if (r.type === 'file' || r.type === 'link') { openFile(r.path); }
  });
  row.appendChild(main);
  row.appendChild(fileMenu(r.path, isDir, !isDir && (r.type === 'file' || r.type === 'link'), false));
  return row;
}

var STOPPED = {
  limit: 'показаны первые совпадения - уточните запрос',
  dirs: 'просмотрено слишком много каталогов - начните поиск глубже',
  time: 'поиск остановлен по времени - начните глубже'
};

function applyFilter() {
  if (fm.results) {
    var res = fm.results;
    var n = res.results.length;
    fm.findInfo.textContent = 'Найдено ' + n + ' в ' + res.path +
      (res.truncated ? ' · ' + (STOPPED[res.reason] || 'не все') : '') + ' · Esc - к каталогу';
    fm.noHits.hidden = n > 0;
    fm.updateListMore();
    return;
  }
  var q = isLiveFilter() ? fm.query.trim().toLowerCase() : '';
  var rows = fm.rowsBox.querySelectorAll('.fm-row[data-name]');
  var parts = q.split('*');
  function matches(name) {
    if (parts.length === 1) { return name.indexOf(q) >= 0; }
    var last = parts[parts.length - 1];
    if (!name.startsWith(parts[0]) || !name.endsWith(last)) { return false; }
    var pos = parts[0].length;
    for (var i = 1; i < parts.length - 1; i++) {
      var at = name.indexOf(parts[i], pos);
      if (at < 0) { return false; }
      pos = at + parts[i].length;
    }
    return pos <= name.length - last.length;
  }
  var shown = 0;
  Array.prototype.forEach.call(rows, function (r) {
    var ok = !q || matches(r.getAttribute('data-name'));
    r.hidden = !ok;
    if (ok) { shown++; }
  });
  if (q) { fm.findInfo.textContent = shown + ' из ' + rows.length + ' в каталоге'; }
  else if (fm.query.trim()) { fm.findInfo.textContent = 'Enter - искать'; }
  else { fm.findInfo.textContent = ''; }
  fm.noHits.hidden = !(q && !shown);
  if (q) { fm.rowsBox.scrollTop = 0; }
  fm.updateListMore();
}

// ----- операции со списком -----

function makeDir() {
  if (!fm) { return; }
  var name = window.prompt('Имя новой папки:');
  if (!name) { return; }
  var guard = fm.guard;
  fetchJson('/api/fm/mkdir', jsonBody({ path: joinPath(fm.cwd, name) })).then(function () {
    if (!guard() || !fm) { return; }
    return openDir(fm.cwd, true);
  }, function (err) { if (guard() && fm) { fail(err); } });
}

function makeFile() {
  if (!fm) { return; }
  var name = window.prompt('Имя нового файла:');
  if (!name) { return; }
  var path = joinPath(fm.cwd, name);
  var guard = fm.guard;
  fetchJson('/api/fm/write', jsonBody({ path: path, content: '' }, 'PUT')).then(function () {
    if (!guard() || !fm) { return; }
    return openDir(fm.cwd, true).then(function () { if (guard() && fm) { return openFile(path); } });
  }, function (err) { if (guard() && fm) { fail(err); } });
}

function jsonBody(obj, method) {
  return { method: method || 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(obj) };
}

function uploadFiles(files) {
  var queue = Array.prototype.slice.call(files || []);
  var dir = fm.cwd;
  var guard = fm.guard;
  function next() {
    if (!guard() || !queue.length) {
      if (guard()) { openDir(dir, true); }
      return;
    }
    var file = queue.shift();
    var line = el('div', 'fm-up');
    var label = el('span', null, file.name + ' - 0%');
    var bar = el('div', 'run-progress');
    var fill = el('div', 'run-progress-fill');
    bar.appendChild(fill);
    line.appendChild(label);
    line.appendChild(bar);
    fm.progress.appendChild(line);
    var xhr = new XMLHttpRequest();
    fm.uploads.push(xhr);
    xhr.open('POST', '/api/fm/upload?path=' + enc(dir) + '&name=' + enc(file.name));
    xhr.setRequestHeader('X-CSRF-Token', csrf());
    xhr.upload.onprogress = function (ev) {
      if (!ev.lengthComputable) { return; }
      var pct = Math.round(ev.loaded * 100 / ev.total);
      label.textContent = file.name + ' - ' + pct + '%';
      fill.style.width = pct + '%';
    };
    xhr.onload = function () {
      if (xhr.status === 200) { label.textContent = file.name + ' - готово'; fill.style.width = '100%'; }
      else {
        var code = '';
        try { code = JSON.parse(xhr.responseText).error; } catch (e) { /* не JSON */ }
        label.textContent = file.name + ' - ' + errText({ message: code });
        line.classList.add('bad');
      }
      next();
    };
    xhr.onerror = function () { label.textContent = file.name + ' - ошибка сети'; line.classList.add('bad'); next(); };
    xhr.send(file);
  }
  next();
}

function csrf() {
  return (session.auth && session.auth.csrf) || '';
}

// ----- редактор -----

function drawEditor() {
  var col = fm.editCol;
  while (col.firstChild) { col.removeChild(col.firstChild); }
  fm.editor = null;
  col.appendChild(toolBtn('← Список', 'fm-back', function () {
    if (fm.dirty && !window.confirm('Несохранённые правки пропадут. Вернуться к списку?')) { return; }
    fm.file = null; fm.dirty = false; drawEditor(); drawList(); setView('list');
  }));
  if (!fm.file) {
    col.appendChild(el('p', 'hint fm-empty', 'Выберите файл в списке: текстовые файлы откроются здесь.'));
  }
}

function openFile(path) {
  if (!fm) { return Promise.resolve(); }
  if (fm.dirty && !window.confirm('Несохранённые правки пропадут. Открыть другой файл?')) { return Promise.resolve(); }
  var guard = fm.guard;
  var seq = (fm.fileSeq = (fm.fileSeq || 0) + 1);
  return fetchJson('/api/fm/read?path=' + enc(path)).then(function (data) {
    if (!guard() || !fm || fm.fileSeq !== seq) { return; }
    showFile(path, data);
  }, function (err) {
    if (!guard() || !fm || fm.fileSeq !== seq) { return; }
    var text = errText(err);
    fm.file = { path: path, binary: true };
    fm.dirty = false;
    drawEditor();
    drawFileHead(path, text, null);
    drawList();
    setView('edit');
  });
}

function drawFileHead(path, info, data) {
  var head = el('div', 'fm-fhead');
  head.appendChild(el('strong', 'fm-fname', baseName(path)));
  head.appendChild(el('span', 'hint', info));
  var acts = el('span', 'fm-acts');
  var ro = !!(data && data.readonly);
  if (data) {
    var save = toolBtn('Сохранить', 'fm-primary', saveFile);
    save.disabled = true;
    fm.saveBtn = save;
    acts.appendChild(save);
  }
  acts.appendChild(downloadLink(path));
  acts.appendChild(toolBtn('Переименовать', '', function () { renamePath(path); }));
  acts.appendChild(toolBtn('Удалить', 'danger', function () { removePath(path, false); }));
  acts.appendChild(fileMenu(path, false, true, true));
  head.appendChild(acts);
  fm.editCol.appendChild(head);
}

function showFile(path, data) {
  fm.file = { path: path, mtime: data.mtime, readonly: data.readonly };
  fm.savedContent = data.content;
  fm.dirty = false;
  fm.saving = false;
  drawEditor();
  drawFileHead(path, fmtSize(data.size) + ' · изменён ' + fmtTime(data.mtime) +
    (data.readonly ? ' · только чтение' : ''), data);
  var host = el('div', 'fm-cm');
  fm.editCol.appendChild(host);
  fm.status = el('div', 'fm-status hint', data.readonly ? 'Файл панели: только чтение' : 'Ctrl+S - сохранить');
  fm.editCol.appendChild(fm.status);
  setView('edit');
  var guard = fm.guard;
  createEditor(host, data.content, data.readonly, function () {
    if (!fm || !fm.file) { return; }
    var curVal = fm.editor ? fm.editor.getValue() : null;
    fm.dirty = curVal === null ? true : curVal !== fm.savedContent;
    if (fm.saveBtn) { fm.saveBtn.disabled = fm.file.readonly || fm.saving || !fm.dirty; }
    fm.status.textContent = fm.dirty
      ? ('Изменено, не сохранено · при сохранении создаётся ' + baseName(path) + '.bak')
      : (fm.file.readonly ? 'Файл панели: только чтение' : 'Ctrl+S - сохранить');
  }).then(function (ed) {
    if (!guard() || !fm.file || fm.file.path !== path) { return; }
    fm.editor = ed;
    ed.refresh();
  });
  host.addEventListener('keydown', function (e) {
    if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')) { e.preventDefault(); saveFile(); }
  });
  drawList();
}

function saveFile() {
  if (!fm || !fm.file || !fm.editor || fm.file.readonly || !fm.dirty || fm.saving) { return; }
  var f = fm.file;
  var guard = fm.guard;
  var content = fm.editor.getValue();
  fm.saving = true;
  if (fm.saveBtn) { fm.saveBtn.disabled = true; }
  fetchJson('/api/fm/write', jsonBody({ path: f.path, content: content, mtime: f.mtime }, 'PUT')).then(function (res) {
    if (!guard() || !fm || fm.file !== f) { return; }
    f.mtime = res.mtime;
    fm.saving = false;
    fm.savedContent = content;
    fm.dirty = fm.editor.getValue() !== fm.savedContent;
    if (fm.saveBtn) { fm.saveBtn.disabled = f.readonly || !fm.dirty; }
    fm.status.textContent = 'Сохранено ' + fmtTime(Date.now() / 1000);
  }, function (err) {
    if (!guard() || !fm || fm.file !== f) { return; }
    fm.saving = false;
    if (fm.saveBtn) { fm.saveBtn.disabled = f.readonly || !fm.dirty; }
    if (err && err.message === 'conflict') {
      fm.status.textContent = errText(err) + ' Откройте файл заново, чтобы увидеть чужие правки.';
    } else {
      fm.status.textContent = errText(err);
    }
  });
}

function refreshAfterChange() {
  var repeat = !!fm.results;
  fm.results = null;
  return openDir(fm.cwd, true, repeat);
}

function renamePath(path) {
  if (!fm) { return; }
  var dst = window.prompt('Новый полный путь:', path);
  if (!dst || dst === path) { return; }
  var guard = fm.guard;
  fetchJson('/api/fm/rename', jsonBody({ src: path, dst: dst })).then(function () {
    if (!guard() || !fm) { return; }
    if (fm.file && fm.file.path === path) { fm.file = null; fm.dirty = false; drawEditor(); }
    return refreshAfterChange();
  }, function (err) { if (guard() && fm) { fail(err); } });
}

function removePath(path, recursive) {
  if (!fm) { return; }
  var what = baseName(path);
  if (!recursive && !window.confirm('Удалить «' + what + '»?')) { return; }
  var body = { path: path };
  if (recursive) { body.recursive = true; body.confirm = path; }
  var guard = fm.guard;
  fetchJson('/api/fm/delete', jsonBody(body)).then(function () {
    if (!guard() || !fm) { return; }
    if (fm.file && fm.file.path === path) { fm.file = null; fm.dirty = false; drawEditor(); }
    return refreshAfterChange();
  }, function (err) {
    if (!guard() || !fm) { return; }
    if (err && err.message === 'not_empty' && !recursive) {
      var typed = window.prompt('Каталог не пуст. Чтобы удалить его вместе со всем содержимым, введите его путь:\n' + path);
      if (typed === path) { removePath(path, true); }
      return;
    }
    fail(err);
  });
}
