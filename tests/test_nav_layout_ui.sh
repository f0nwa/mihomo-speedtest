#!/bin/sh
# Тесты двухуровневой навигации (Oh My Boot): 7 разделов в #mainNav,
# строка подвкладок #subNav, абсолютные пути ресурсов и алиасы старых URL.
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
fail() { echo "FAIL: $*" >&2; exit 1; }

HTML=$ROOT/web/stats_index.html
APP=$ROOT/web/stats_app.js
CSS=$ROOT/web/stats_style.css

# 1. В шапке ровно 7 разделов верхнего уровня и пустой контейнер #subNav.
count=$(grep -c 'data-section="' "$HTML")
[ "$count" = "7" ] || fail "ожидалось 7 разделов в #mainNav, получено $count"
for sec in activity services nodes config xkeen log system; do
  grep -q "data-section=\"$sec\"" "$HTML" || fail "нет раздела data-section=\"$sec\""
done
grep -q 'id="subNav" class="subnav"' "$HTML" || fail "нет контейнера #subNav"

# 2. Ресурсы подключены абсолютными путями для вложенных SPA-адресов.
grep -q 'href="/style.css"' "$HTML" || fail "style.css должен подключаться по абсолютному пути /style.css"
grep -q 'src="/app.js"' "$HTML" || fail "app.js должен подключаться по абсолютному пути /app.js"
grep -q "link.href = '/codemirror.css'" "$ROOT/web/stats_app_config.js" || fail "codemirror.css должен грузиться по /codemirror.css"
grep -q "s.src = '/codemirror.js'" "$ROOT/web/stats_app_config.js" || fail "codemirror.js должен грузиться по /codemirror.js"

# 3. Бейдж обновлений привязан к data-badge="updates" на «Системе» и подвкладке.
grep -q 'data-badge="updates"' "$HTML" || fail "нет точки обновлений на разделе Система"
grep -q 'data-badge="updates"' "$ROOT/web/stats_app_updates.js" || fail "stats_app_updates.js не обновляет data-badge=updates"

# 4. Стили шапки OMB: .nav-shell, кнопки #mainNav, GitHub, .btn-ghost и underline #subNav.
grep -q '\.nav-shell{' "$CSS" || fail "нет стилей .nav-shell"
grep -q '\.topbar{' "$CSS" || fail "нет стилей .topbar"
grep -q 'class="brand-logo"' "$HTML" || fail "в шапке должен быть логотип .brand-logo вместо квадрата"
grep -q 'class="zash-top-btn" id="zashTopBtn"' "$HTML" || fail "нет ссылки на Zashboard в шапке"
grep -q '\.zash-top-btn{' "$CSS" || fail "нет стилей .zash-top-btn"
grep -q 'class="github-top-btn" href="https://github.com/f0nwa/mihomo-speedtest"' "$HTML" || fail "нет ссылки на GitHub в шапке"
grep -q '\.github-top-btn{' "$CSS" || fail "нет стилей .github-top-btn"
grep -q '\.btn-ghost{' "$CSS" || fail "нет стилей .btn-ghost"
grep -q '#mainNav a\[aria-current="page"\].*background:var(--chip)' "$CSS" || fail "активный раздел #mainNav должен выделяться плашкой var(--chip)"
grep -q '#subNav{' "$CSS" || fail "нет стилей #subNav"
grep -q '#subNav a\[aria-current="page"\].*border-bottom-color:var(--accent)' "$CSS" || fail "активная подвкладка #subNav должна выделяться нижней линией var(--accent)"
grep -q 'id="navToggle"' "$HTML" || fail "в шапке должна быть кнопка сэндвич-меню #navToggle"
grep -q 'nav-toggle-dot' "$HTML" || fail "на кнопке сэндвич-меню должна быть точка обновления"
grep -q '@media (max-width:760px)' "$CSS" || fail "нет брейкпоинта <= 760px для мобильного сэндвич-меню"
grep -q '\.nav-shell\.nav-open #mainNav' "$CSS" || fail "нет стилей раскрытого мобильного сэндвич-меню"

# 5. Проверка чистой логики маршрутизации через node.
if command -v node >/dev/null 2>&1; then
  node --input-type=module - "$APP" <<'EOF'
import fs from 'fs';
import assert from 'assert';

const src = fs.readFileSync(process.argv[2], 'utf8');
// Вырезаем объявления NAV_LAYOUT, PATH_ALIASES, canonicalPath, findNavPage.
const start = src.indexOf('export var NAV_LAYOUT');
const end = src.indexOf('var subNav = document.getElementById');
assert(start >= 0 && end > start, 'не найден блок NAV_LAYOUT в stats_app.js');
const code = src.slice(start, end)
  .replace(/export var /g, 'var ')
  .replace(/export function /g, 'function ');
const fn = new Function(code + '\nreturn { NAV_LAYOUT, PATH_ALIASES, canonicalPath, findNavPage, buildZashboardUrl };');
const { NAV_LAYOUT, PATH_ALIASES, canonicalPath, findNavPage, buildZashboardUrl } = fn();

assert.deepStrictEqual(findNavPage('/nodes').section.pages.map(p => p.mobileLabel),
  ['Замеры', 'Провайдеры', 'История', 'Онлайн']);
assert.strictEqual(findNavPage('/nodes/online').page.label, 'Онлайн и подписки');
assert.strictEqual(NAV_LAYOUT.length, 7, 'должно быть 7 разделов');
assert.strictEqual(PATH_ALIASES['/diag'], '/services/tools');
assert.strictEqual(PATH_ALIASES['/monitoring/diag'], '/services/tools');
assert.strictEqual(PATH_ALIASES['/monitoring/subscriptions'], '/nodes/online');
assert.strictEqual(PATH_ALIASES['/monitoring'], '/services');
assert.strictEqual(PATH_ALIASES['/stats'], '/nodes/summary');
assert.strictEqual(PATH_ALIASES['/stats/nodes'], '/nodes');
assert.strictEqual(PATH_ALIASES['/stats/availability'], '/nodes/history');
assert.strictEqual(canonicalPath('/diag'), '/services/tools');
assert.strictEqual(canonicalPath('/monitoring/diag/'), '/services/tools');
assert.strictEqual(canonicalPath('/monitoring/subscriptions'), '/nodes/online');
assert.strictEqual(canonicalPath('/stats/nodes'), '/nodes');
assert.strictEqual(canonicalPath('/'), '/');

assert.strictEqual(findNavPage('/').section.id, 'activity');
assert.strictEqual(findNavPage('/services').section.id, 'services');
assert.strictEqual(findNavPage('/services/radar').section.id, 'services');
assert.strictEqual(findNavPage('/services/incidents').section.id, 'services');
assert.strictEqual(findNavPage('/services/tools').section.id, 'services');
assert.strictEqual(NAV_LAYOUT.find((s) => s.id === 'services').pages.length, 4, 'в Сервисах должно быть 4 страницы');
assert.strictEqual(findNavPage('/nodes').section.id, 'nodes');
assert.strictEqual(findNavPage('/nodes/summary').section.id, 'nodes');
assert.strictEqual(findNavPage('/nodes/history').section.id, 'nodes');
assert.strictEqual(findNavPage('/nodes/online').section.id, 'nodes');
assert.strictEqual(NAV_LAYOUT.find((s) => s.id === 'nodes').pages.length, 4, 'в Нодах должно быть 4 страницы');
assert.strictEqual(findNavPage('/stats').section.id, 'nodes');
assert.strictEqual(findNavPage('/stats').page.path, '/nodes/summary');
assert.strictEqual(findNavPage('/stats/nodes').page.path, '/nodes');
assert.strictEqual(findNavPage('/stats/availability').page.path, '/nodes/history');
assert.strictEqual(findNavPage('/diag').section.id, 'services');
assert.strictEqual(findNavPage('/diag').page.path, '/services/tools');
assert.strictEqual(findNavPage('/monitoring').section.id, 'services');
assert.strictEqual(findNavPage('/monitoring').page.path, '/services');
assert.strictEqual(findNavPage('/monitoring/services').page.path, '/services');
assert.strictEqual(findNavPage('/monitoring/nodes').section.id, 'nodes');
assert.strictEqual(findNavPage('/monitoring/nodes').page.path, '/nodes/online');
assert.strictEqual(findNavPage('/monitoring/subscriptions').page.path, '/nodes/online');
assert.strictEqual(findNavPage('/monitoring/radar').page.path, '/services/radar');
assert.strictEqual(findNavPage('/monitoring/incidents').page.path, '/services/incidents');
assert.strictEqual(findNavPage('/monitoring/tools').page.path, '/services/tools');
assert.strictEqual(findNavPage('/config').section.id, 'config');
assert.strictEqual(findNavPage('/config/yaml').section.id, 'config');
assert.strictEqual(NAV_LAYOUT.find((s) => s.id === 'config').pages.length, 2, 'в Конфиге должно быть 2 страницы (Конструктор, YAML)');
assert.strictEqual(findNavPage('/xkeen').section.id, 'xkeen');
assert.strictEqual(findNavPage('/xkeen/ports').section.id, 'xkeen');
assert.strictEqual(NAV_LAYOUT.find((s) => s.id === 'xkeen').pages.length, 2, 'в XKeen должно быть 2 страницы (Команды, Порты и исключения)');
assert.strictEqual(findNavPage('/files').section.id, 'system');
assert.strictEqual(findNavPage('/log').section.id, 'log');
assert.strictEqual(findNavPage('/log/monitoring').section.id, 'log');
assert.strictEqual(NAV_LAYOUT.find((s) => s.id === 'log').pages.length, 2, 'в Журнале должно быть 2 страницы');
assert.strictEqual(findNavPage('/updates').section.id, 'system');
assert.strictEqual(findNavPage('/settings').section.id, 'system');
assert.strictEqual(findNavPage('/settings/monitoring').section.id, 'system');
assert.strictEqual(findNavPage('/settings/notifications').section.id, 'system');
assert.strictEqual(findNavPage('/settings/backups').section.id, 'system');
assert.strictEqual(findNavPage('/settings/backups').page.label, 'Бэкапы');
assert.strictEqual(findNavPage('/settings/access').section.id, 'system');
assert.strictEqual(findNavPage('/settings/access').page.label, 'Адреса');
assert.strictEqual(NAV_LAYOUT.find((s) => s.id === 'system').pages.length, 7, 'в Системе должно быть 7 страниц');
assert.strictEqual(findNavPage('/unknown').section.id, 'activity');

assert.strictEqual(buildZashboardUrl({ port: 9090, path: '/ui/', local_host: null }, '192.168.10.1'), 'http://192.168.10.1:9090/ui/');
assert.strictEqual(buildZashboardUrl({ port: 9191, path: '/ui/', local_host: 'mi.home.arpa' }, 'speedtest.home.arpa'), 'http://mi.home.arpa:9191/ui/');
assert.strictEqual(buildZashboardUrl({ port: 9090, path: '/ui/', local_host: null }, 'speedtest.home.arpa'), 'http://speedtest.home.arpa:9090/ui/');
assert.strictEqual(buildZashboardUrl({ port: 9090, path: '/ui/', local_host: null }, 'fd00::1'), 'http://[fd00::1]:9090/ui/');
assert.strictEqual(buildZashboardUrl(null, '192.168.10.1'), null);
assert.strictEqual(buildZashboardUrl({ port: 0, path: '/ui/' }, '192.168.10.1'), null);
assert(src.includes('function setMobileMenuOpen(') && src.includes("navShell.classList.toggle('nav-open'"), 'app.js должен управлять открытием и закрытием мобильного меню');
EOF
fi

echo "OK test_nav_layout_ui"
