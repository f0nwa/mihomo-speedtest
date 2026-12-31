// Веб-интерфейс mihomo-speedtest: точка входа (ES-модуль, без сборки).
// Клиентский роутер (меню, history API), футер, вход и выход.
// Разделы - в соседних модулях app-*.js; все файлы ставит install.sh как
// $DIR/stats_app*.js, stats_httpd.py раздаёт их как /app.js и /app-*.js.
//
// Порядок модулей не важен: модули ссылаются друг на друга только внутри
// функций, состояние общее через session и readings (app-core.js),
// configDirty()/leaveConfig() (app-config.js) и экспортируемые функции.

import { app, card, clearApp, el, fetchJson, logoutBtn, mainNav, nextView, resetReadings, session, setLoading, setUnauthorizedHandler, showError, showFormMessage } from './app-core.js';
import { renderActivity, stopActivity } from './app-activity.js';
import { renderStats, resetStatsFilters, stopProgressPolling, switchStatsView } from './app-stats.js';
import { renderSettings, renderSettingsAccess, renderSettingsMonitoring, renderSettingsNotifications } from './app-settings.js';
import { refreshUpdatesBadge, resetUpdatesBadge, renderUpdates, stopUpdateJobPolling, updatesBadgeVisible } from './app-updates.js';
import { renderLog, renderMonitoringLog, stopLogPolling } from './app-log.js';
import { configDirty, leaveConfig, renderConfig } from './app-config.js';
import { renderXkeen, stopXkeenPolling, xkeenDirty } from './app-xkeen.js';
import { filesDirty, renderFiles, stopFiles } from './app-files.js';
import { renderDiag, stopDiagPolling } from './app-diag.js';
import { renderMonitoring, resetMonitoringFilters, stopMonitoringPolling, switchMonitoringView } from './app-monitoring.js';
import { renderBackups } from './app-backups.js';

// Меню в два уровня по образцу Oh My Boot (internal/control/nav.go): разделы в
// шапке (#mainNav, ссылки с data-section в stats_index.html), у раздела с
// несколькими страницами под шапкой появляется строка #subNav. Ссылка
// раздела ведёт на его первую страницу. Настройки и служебное собраны
// в последнем разделе «Система» (docs/plans/13-разделы-панели.md).
export var NAV_LAYOUT = [
  { id: 'activity', title: 'Активность', pages: [
    { path: '/', label: 'Активность' }
  ] },
  { id: 'services', title: 'Сервисы', pages: [
    { path: '/services', label: 'Группы', title: 'Сервисы' },
    { path: '/services/radar', label: 'Радар', title: 'Сервисы: Радар' },
    { path: '/services/incidents', label: 'Инциденты', title: 'Сервисы: Инциденты' },
    { path: '/services/tools', label: 'Инструменты', title: 'Сервисы: Инструменты' }
  ] },
  { id: 'nodes', title: 'Ноды', pages: [
    { path: '/nodes', label: 'Замеры скорости', mobileLabel: 'Замеры', title: 'Ноды: Замеры скорости' },
    { path: '/nodes/summary', label: 'По провайдерам', mobileLabel: 'Провайдеры', title: 'Ноды: По провайдерам' },
    { path: '/nodes/history', label: 'История прогонов', mobileLabel: 'История', title: 'Ноды: История прогонов' },
    { path: '/nodes/online', label: 'Онлайн и подписки', mobileLabel: 'Онлайн', title: 'Ноды: Онлайн и подписки' }
  ] },
  { id: 'config', title: 'Конфиг', pages: [
    { path: '/config', label: 'Конструктор', title: 'Конфиг: Конструктор' },
    { path: '/config/yaml', label: 'YAML', title: 'Конфиг: YAML' }
  ] },
  { id: 'xkeen', title: 'XKeen', pages: [
    { path: '/xkeen', label: 'Команды', title: 'XKeen: Команды' },
    { path: '/xkeen/ports', label: 'Порты и исключения', title: 'XKeen: Порты и исключения' }
  ] },
  { id: 'log', title: 'Журнал', pages: [
    { path: '/log', label: 'Замеры', title: 'Журнал замеров' },
    { path: '/log/monitoring', label: 'Мониторинг', title: 'Журнал мониторинга' }
  ] },
  { id: 'system', title: 'Система', pages: [
    { path: '/settings', label: 'Быстрый пул' },
    { path: '/settings/monitoring', label: 'Мониторинг' },
    { path: '/settings/notifications', label: 'Уведомления' },
    { path: '/files', label: 'Файлы' },
    { path: '/settings/backups', label: 'Бэкапы', title: 'Система: Бэкапы' },
    { path: '/updates', label: 'Обновления', badge: 'updates' },
    { path: '/settings/access', label: 'Адреса' }
  ] }
];

// Старые адреса (закладки, ссылки из уведомлений) открывают новые страницы.
export var PATH_ALIASES = {
  '/stats': '/nodes/summary',
  '/stats/nodes': '/nodes',
  '/stats/availability': '/nodes/history',
  '/monitoring': '/services',
  '/monitoring/services': '/services',
  '/monitoring/nodes': '/nodes/online',
  '/monitoring/subscriptions': '/nodes/online',
  '/monitoring/radar': '/services/radar',
  '/monitoring/incidents': '/services/incidents',
  '/monitoring/tools': '/services/tools',
  '/monitoring/diag': '/services/tools',
  '/diag': '/services/tools'
};

export function canonicalPath(path) {
  var p = String(path || '/');
  if (p.length > 1 && p.charAt(p.length - 1) === '/') { p = p.slice(0, -1); }
  return PATH_ALIASES[p] || p;
}

// Раздел и страница для адреса. Неизвестный адрес открывает стартовую страницу.
export function findNavPage(path) {
  var p = canonicalPath(path);
  for (var i = 0; i < NAV_LAYOUT.length; i++) {
    var pages = NAV_LAYOUT[i].pages;
    for (var j = 0; j < pages.length; j++) {
      if (pages[j].path === p || (pages[j].also && pages[j].also.indexOf(p) >= 0)) {
        return { section: NAV_LAYOUT[i], page: pages[j] };
      }
    }
  }
  return { section: NAV_LAYOUT[0], page: NAV_LAYOUT[0].pages[0] };
}

export function buildZashboardUrl(info, hostname) {
  if (!info || typeof info !== 'object') { return null; }
  var port = Number(info.port);
  if (!port || Math.floor(port) !== port || port < 1 || port > 65535) { return null; }
  var path = (typeof info.path === 'string' && info.path.charAt(0) === '/') ? info.path : '/ui/';
  var host = String(hostname || '').trim();
  if (host.toLowerCase() === 'speedtest.home.arpa' && typeof info.local_host === 'string' && info.local_host) {
    host = info.local_host.trim();
  }
  if (!host) { return null; }
  if (host.indexOf(':') >= 0 && host.charAt(0) !== '[') { host = '[' + host + ']'; }
  return 'http://' + host + ':' + port + path;
}

var subNav = document.getElementById('subNav');
var subNavWrap = document.getElementById('subNavWrap');
var navShell = document.querySelector('.nav-shell');
var navToggle = document.getElementById('navToggle');
var brandLogo = document.getElementById('brandLogo');
var faviconLink = document.querySelector('link[rel="icon"]');
if (brandLogo && faviconLink) { brandLogo.src = faviconLink.href; }

function syncNavHeight() {
  if (!navShell) { return; }
  var h = Math.ceil(navShell.getBoundingClientRect().height);
  if (h > 0) { document.documentElement.style.setProperty('--nav-h', h + 'px'); }
}
function setMobileMenuOpen(open) {
  if (!navShell || !navToggle) { return; }
  var next = !!open && !navToggle.hidden;
  navShell.classList.toggle('nav-open', next);
  navToggle.setAttribute('aria-expanded', next ? 'true' : 'false');
  navToggle.setAttribute('aria-label', next ? 'Закрыть меню разделов' : 'Открыть меню разделов');
  syncNavHeight();
}
if (navToggle && navShell) {
  navToggle.addEventListener('click', function () {
    setMobileMenuOpen(!navShell.classList.contains('nav-open'));
  });
  document.addEventListener('click', function (e) {
    if (navShell.classList.contains('nav-open') && !navShell.contains(e.target)) {
      setMobileMenuOpen(false);
    }
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && navShell.classList.contains('nav-open')) {
      setMobileMenuOpen(false);
      navToggle.focus();
    }
  });
  if (typeof window.matchMedia === 'function') {
    var mqMobileNav = window.matchMedia('(max-width: 760px)');
    var onMqNav = function (ev) { if (!ev.matches) { setMobileMenuOpen(false); } };
    if (typeof mqMobileNav.addEventListener === 'function') { mqMobileNav.addEventListener('change', onMqNav); }
    else if (typeof mqMobileNav.addListener === 'function') { mqMobileNav.addListener(onMqNav); }
  }
}
if (navShell) {
  syncNavHeight();
  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(syncNavHeight).observe(navShell);
  }
}

function setSubNavHidden(hide) {
  if (subNav) { subNav.hidden = hide; }
  if (subNavWrap) { subNavWrap.hidden = hide; }
  syncNavHeight();
}

function renderSubNav(section, page) {
  if (!subNav) { return null; }
  while (subNav.firstChild) { subNav.removeChild(subNav.firstChild); }
  if (section.pages.length < 2) {
    setSubNavHidden(true);
    return null;
  }
  var active = null;
  subNav.dataset.count = String(section.pages.length);
  section.pages.forEach(function (pg) {
    var a = el('a', null, pg.mobileLabel ? null : pg.label);
    if (pg.mobileLabel) {
      a.appendChild(el('span', 'subnav-full', pg.label));
      a.appendChild(el('span', 'subnav-short', pg.mobileLabel));
      a.setAttribute('aria-label', pg.label);
    }
    a.href = pg.path;
    a.setAttribute('data-link', '');
    if (pg === page) {
      a.setAttribute('aria-current', 'page');
      active = a;
    }
    if (pg.badge === 'updates') {
      var dot = el('span', 'nav-badge');
      dot.setAttribute('data-badge', 'updates');
      dot.hidden = !updatesBadgeVisible();
      a.appendChild(dot);
    }
    subNav.appendChild(a);
  });
  setSubNavHidden(mainNav.hidden);
  return active;
}

function updateActiveNav(path) {
  var found = findNavPage(path);
  var links = mainNav.querySelectorAll('a[data-section]');
  var activeLink = null;
  for (var i = 0; i < links.length; i++) {
    var isActive = links[i].getAttribute('data-section') === found.section.id;
    links[i].classList.toggle('active', isActive);
    if (isActive) {
      links[i].setAttribute('aria-current', 'page');
      activeLink = links[i];
    } else {
      links[i].removeAttribute('aria-current');
    }
  }
  var activeSub = renderSubNav(found.section, found.page);
  document.title = (found.page.title || found.page.label) + ' · Mihomo-Speedtest';
  revealNavLink(mainNav, activeLink);
  revealNavLink(subNav, activeSub);
}

function revealNavLink(bar, link) {
  if (!bar || !link || bar.scrollWidth <= bar.clientWidth) { return; }
  var box = bar.getBoundingClientRect();
  var item = link.getBoundingClientRect();
  if (item.left < box.left) { bar.scrollLeft += item.left - box.left - 12; }
  else if (item.right > box.right) { bar.scrollLeft += item.right - box.right + 12; }
}

window.addEventListener('resize', function () {
  syncNavHeight();
  if (!mainNav.hidden) {
    revealNavLink(mainNav, mainNav.querySelector('[aria-current="page"]'));
    revealNavLink(subNav, subNav && subNav.querySelector('[aria-current="page"]'));
  }
});

// Показать страницу по текущему адресу: старый адрес заменяется новым без
// лишней записи в истории (кнопка «Назад» не вернёт на /diag).
function showPath(path) {
  var raw = String(path || '/');
  if (raw.length > 1 && raw.charAt(raw.length - 1) === '/') { raw = raw.slice(0, -1); }
  var canon = canonicalPath(raw);
  var search = location.search;
  if (canon !== location.pathname || search !== location.search) {
    history.replaceState(null, '', canon + search);
  }
  render(canon);
  updateActiveNav(canon);
  setMobileMenuOpen(false);
}

function navigate(path) {
  var nextUrl = new URL(path, location.origin);
  var raw = nextUrl.pathname;
  if (raw.length > 1 && raw.charAt(raw.length - 1) === '/') { raw = raw.slice(0, -1); }
  var canon = canonicalPath(raw);
  var search = nextUrl.search;
  if (canon === location.pathname && search === location.search) { return; }
  // Несохранённые правки на вкладке "Конфиг".
  if (configDirty() &&
      !window.confirm('В редакторе конфига есть несохранённые изменения. Уйти со страницы?')) { return; }
  if (xkeenDirty() &&
      !window.confirm('В списках XKeen есть несохранённые изменения. Уйти со страницы?')) { return; }
  if (filesDirty() &&
      !window.confirm('В файловом менеджере есть несохранённые изменения. Уйти со страницы?')) { return; }
  history.pushState(null, '', canon + search);
  render(canon);
  updateActiveNav(canon);
  setMobileMenuOpen(false);
}

document.addEventListener('click', function (e) {
  var el = e.target;
  while (el && el !== document && !(el.tagName === 'A' && el.hasAttribute('data-link'))) {
    el = el.parentNode;
  }
  if (!el || el === document) { return; }
  e.preventDefault();
  navigate(el.getAttribute('href'));
});

window.addEventListener('popstate', function () {
  if (session.auth) {
    showPath(location.pathname);
  } else {
    loadAuth();
  }
});

window.addEventListener('mst:nav-sync', function (e) {
  if (session.auth && e && e.detail) { updateActiveNav(e.detail); }
});

function stopAllViews() {
  stopActivity();
  leaveConfig();
  stopProgressPolling();
  stopUpdateJobPolling();
  stopLogPolling();
  stopXkeenPolling();
  stopFiles();
  stopDiagPolling();
  stopMonitoringPolling();
}

function render(path) {
  if (switchStatsView(path)) { return; }
  if (switchMonitoringView(path)) { return; }
  nextView();
  stopAllViews();
  if (path === '/updates') { renderUpdates(); }
  else if (path === '/settings') { renderSettings(); }
  else if (path === '/settings/monitoring') { renderSettingsMonitoring(); }
  else if (path === '/settings/notifications') { renderSettingsNotifications(); }
  else if (path === '/settings/backups') { renderBackups(); }
  else if (path === '/settings/access') { renderSettingsAccess(); }
  else if (path === '/log') { renderLog(); }
  else if (path === '/log/monitoring') { renderMonitoringLog(); }
  else if (path === '/config' || path === '/config/yaml') { renderConfig(path === '/config/yaml' ? 'yaml' : 'constructor'); }
  else if (path === '/xkeen' || path === '/xkeen/ports') { renderXkeen(path === '/xkeen/ports' ? 'net' : 'cmd'); }
  else if (path === '/files') { renderFiles(); }
  else if (path === '/services' || path.indexOf('/services/') === 0 || path === '/nodes/online') { renderMonitoring(); }
  else if (path === '/nodes' || path.indexOf('/nodes/') === 0) { renderStats(); }
  else { renderActivity(); }
  if (path !== '/updates') { refreshUpdatesBadge(); }
}

// ----- футер (артборд "Панель управления": версия/аптайм/CPU/MEM/mihomo,
// см. /api/system и CHANGELOG) -----

function sysFooterEls() {
  return {
    el: document.getElementById('sysFooter'),
    left: document.getElementById('sysFooterLeft'),
    right: document.getElementById('sysFooterRight')
  };
}

function pad2(n) { return (n < 10 ? '0' : '') + n; }

function fmtUptime(sec) {
  if (sec === null || sec === undefined) { return '-'; }
  var d = Math.floor(sec / 86400);
  var h = Math.floor((sec % 86400) / 3600);
  var m = Math.floor((sec % 3600) / 60);
  return d + 'D ' + pad2(h) + ':' + pad2(m);
}

function fmtPercent(v) { return (v === null || v === undefined) ? '-' : (v + '%'); }

function updateZashboardLink(info) {
  var link = document.getElementById('zashTopBtn');
  if (!link) { return; }
  if (!session.auth) {
    link.hidden = true;
    link.setAttribute('href', '#');
    link.removeAttribute('title');
    return;
  }
  var url = buildZashboardUrl(info, location.hostname);
  if (url) {
    link.setAttribute('href', url);
    link.setAttribute('title', 'Открыть Zashboard (' + url + ')');
    link.hidden = false;
  } else {
    link.hidden = true;
    link.setAttribute('href', '#');
    link.removeAttribute('title');
  }
}

var footerBusy = false;
var footerTime = 0;
function refreshSystemFooter() {
  if (document.hidden || footerBusy || !session.auth) { return; }
  var els = sysFooterEls();
  if (!els.el) { return; }
  footerBusy = true;
  fetchJson('/api/system').then(function (data) {
    footerTime = Date.now();
    if (!session.auth) { return; }
    updateZashboardLink(data.zashboard);
    var fw = data.release_version ? ('FIRMWARE v' + data.release_version) : 'FIRMWARE -';
    els.left.textContent = fw + ' \u00b7 UPTIME ' + fmtUptime(data.uptime_seconds);
    var mihomo = data.mihomo_active === true ? 'активен'
      : (data.mihomo_active === false ? 'не активен' : 'статус неизвестен');
    els.right.textContent = 'CPU ' + fmtPercent(data.cpu_percent) + ' \u00b7 MEM ' +
      fmtPercent(data.mem_percent) + ' \u00b7 mihomo core ' + mihomo;
    els.el.hidden = false;
  })['catch'](function () { /* футер - необязательная подсказка, сетевая ошибка не должна ломать страницу */ })
    .then(function () { footerBusy = false; });
}

var SYSTEM_FOOTER_POLL_MS = 30000;
var systemFooterPollTimer = null;

function startSystemFooterPolling() {
  if (systemFooterPollTimer) { return; }
  refreshSystemFooter();
  systemFooterPollTimer = setInterval(refreshSystemFooter, SYSTEM_FOOTER_POLL_MS);
}

document.addEventListener('visibilitychange', function () {
  if (!session.auth) { return; }
  if (systemFooterPollTimer) { clearInterval(systemFooterPollTimer); systemFooterPollTimer = null; }
  if (document.hidden) { return; }
  if (Date.now() - footerTime >= SYSTEM_FOOTER_POLL_MS) { refreshSystemFooter(); }
  systemFooterPollTimer = setInterval(refreshSystemFooter, SYSTEM_FOOTER_POLL_MS);
});

function stopSystemFooterPolling() {
  footerBusy = false;
  footerTime = 0;
  if (systemFooterPollTimer) { clearInterval(systemFooterPollTimer); systemFooterPollTimer = null; }
  var footer = sysFooterEls().el;
  if (footer) { footer.hidden = true; }
}

function setAuthenticatedUi(authenticated) {
  // auth-mode (экран входа без шапки) включает только renderAuthForm().
  document.body.classList.remove('auth-mode');
  mainNav.hidden = !authenticated;
  if (navToggle) { navToggle.hidden = !authenticated; }
  if (!authenticated) {
    setMobileMenuOpen(false);
    resetReadings();
    resetStatsFilters();
    resetMonitoringFilters();
    resetUpdatesBadge();
    setSubNavHidden(true);
    updateZashboardLink(null);
  }
  logoutBtn.hidden = !authenticated;
  if (authenticated) { startSystemFooterPolling(); } else { stopSystemFooterPolling(); }
}

function authInput(form, name, labelText, type, autocomplete) {
  var label = el('label', null, labelText);
  label.setAttribute('for', name);
  form.appendChild(label);
  var input = el('input');
  input.id = name;
  input.name = name;
  input.type = type || 'text';
  if (autocomplete) { input.autocomplete = autocomplete; }
  input.required = true;
  form.appendChild(input);
  return input;
}

function renderAuthForm(mode) {
  nextView();
  stopAllViews();
  setAuthenticatedUi(false);
  clearApp();
  // Экран входа: шапка скрыта, над карточкой - логотип (тот же, что у
  // вкладки браузера), карточка ~380 px по центру экрана.
  document.body.classList.add('auth-mode');
  var screen = el('div', 'auth-screen');
  var box = el('div', 'auth-box');
  var brand = el('div', 'auth-brand');
  var icon = document.querySelector('link[rel="icon"]');
  if (icon) {
    var logo = el('img', 'auth-logo');
    logo.src = icon.href;
    logo.alt = '';
    brand.appendChild(logo);
  }
  brand.appendChild(el('h1', null, 'MIHOMO-SPEEDTEST'));
  brand.appendChild(el('p', 'meta', 'УЗЕЛ УПРАВЛЕНИЯ'));
  box.appendChild(brand);
  var c = card(mode === 'setup' ? 'Первичная настройка' : 'Вход');
  document.title = (mode === 'setup' ? 'Первичная настройка' : 'Вход') + ' · Mihomo-Speedtest';
  c.classList.add('auth-card');
  var form = el('form', 'auth-form');
  if (mode === 'setup') {
    form.appendChild(el('p', 'hint', 'Введите одноразовый код из терминала роутера и создайте учётную запись.'));
    authInput(form, 'setup_code', 'Одноразовый код', 'text', 'one-time-code');
  }
  authInput(form, 'login_username', 'Логин', 'text', 'username');
  authInput(form, 'login_password', 'Пароль', 'password', mode === 'setup' ? 'new-password' : 'current-password');
  if (mode === 'setup') {
    authInput(form, 'login_password_confirm', 'Повторите пароль', 'password', 'new-password');
  }
  var submit = el('button', 'submit', mode === 'setup' ? 'Создать учётную запись' : 'Войти');
  submit.type = 'submit';
  form.appendChild(submit);
  form.addEventListener('submit', function (event) {
    event.preventDefault();
    submit.disabled = true;
    showFormMessage(form, null);
    var payload = {
      username: form.elements.login_username.value,
      password: form.elements.login_password.value
    };
    if (mode === 'setup') {
      payload.code = form.elements.setup_code.value;
      payload.password_confirm = form.elements.login_password_confirm.value;
    }
    fetchJson('/api/auth/' + mode, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }).then(function (data) {
      session.auth = data;
      setAuthenticatedUi(true);
      history.replaceState(null, '', '/');
      showPath('/');
    })['catch'](function (error) {
      var message = error.message === 'invalid_credentials' ? 'Неверный логин или пароль.' :
        error.message === 'invalid_setup' ? 'Неверный или устаревший одноразовый код.' :
        error.message === 'password_mismatch' ? 'Пароли не совпадают.' :
        error.message === 'rate_limited' ? 'Слишком много попыток. Повторите позже.' :
        'Не удалось выполнить запрос: ' + error.message;
      showFormMessage(form, message, 'err');
      submit.disabled = false;
    });
  });
  c.appendChild(form);
  box.appendChild(c);
  screen.appendChild(box);
  app.appendChild(screen);
}

function renderUninitialized() {
  nextView();
  stopAllViews();
  setAuthenticatedUi(false);
  clearApp();
  var c = card('Авторизация не настроена');
  c.appendChild(el('p', 'msg-err', 'Выполните stats_auth.sh reset в терминале роутера, затем откройте эту страницу снова.'));
  app.appendChild(c);
}

function loadAuth() {
  setLoading();
  return fetch('/api/auth/status', { credentials: 'same-origin' }).then(function (response) {
    return response.json()['catch'](function () { return { mode: 'uninitialized' }; });
  }).then(function (data) {
    if (data.mode === 'authenticated') {
      session.auth = data;
      setAuthenticatedUi(true);
      var path = location.pathname;
      if (path === '/login' || path === '/setup') {
        history.replaceState(null, '', '/');
        path = '/';
      }
      showPath(path);
    } else if (data.mode === 'setup') {
      session.auth = null;
      if (location.pathname !== '/setup') { history.replaceState(null, '', '/setup'); }
      renderAuthForm('setup');
    } else if (data.mode === 'login') {
      session.auth = null;
      if (location.pathname !== '/login') { history.replaceState(null, '', '/login'); }
      renderAuthForm('login');
    } else {
      session.auth = null;
      renderUninitialized();
    }
  })['catch'](function (error) {
    showError('Не удалось проверить авторизацию: ', error);
  });
}

logoutBtn.addEventListener('click', function () {
  logoutBtn.disabled = true;
  fetchJson('/api/auth/logout', { method: 'POST' }).then(function () {
    session.auth = null;
    history.replaceState(null, '', '/login');
    renderAuthForm('login');
  })['catch'](function (error) {
    if (error.status === 401) {
      session.auth = null;
      history.replaceState(null, '', '/login');
      renderAuthForm('login');
    } else {
      showError('Не удалось выйти: ', error);
    }
  }).then(function () { logoutBtn.disabled = false; });
});

setUnauthorizedHandler(function () { renderAuthForm('login'); });
loadAuth();
