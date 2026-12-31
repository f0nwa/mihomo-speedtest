#!/bin/sh
# Тесты UI раздела «Мониторинг» (web/stats_app_monitoring.js):
# подключение маршрута /monitoring, сохранение /diag и чистые функции.
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
fail() { echo "FAIL: $*" >&2; exit 1; }
JS=$ROOT/web/stats_app_monitoring.js
[ -f "$JS" ] || fail "нет web/stats_app_monitoring.js"

grep -Fq "'mon-route-arrow', '→" "$JS" || fail "нужна цельная стрелка маршрута"
grep -Fq "nodeLabel.appendChild(el('span', 'mon-route-arrow'" "$JS" || fail "стрелка переносится вместе с нодой"
grep -Fq "isDirect && grp.status === 'direct'" "$JS" || fail "дублирование DIRECT в карточке"
grep -q 'href="/services" data-link data-section="services">Сервисы</a>' "$ROOT/web/stats_index.html" || fail "нет раздела Сервисы в меню"
grep -q 'href="/nodes" data-link data-section="nodes">Ноды</a>' "$ROOT/web/stats_index.html" || fail "нет раздела Ноды в меню"
grep -q "'/diag': '/services/tools'" "$ROOT/web/stats_app.js" || fail "старый адрес /diag должен перенаправляться на /services/tools"
grep -q "'/monitoring/diag': '/services/tools'" "$ROOT/web/stats_app.js" || fail "старый адрес /monitoring/diag должен перенаправляться на /services/tools"
grep -q "path === '/services' || path.indexOf('/services/') === 0 || path === '/nodes/online'" "$ROOT/web/stats_app.js" || fail "нет ветки /services* и /nodes/online в render()"
grep -q "switchMonitoringView(path)" "$ROOT/web/stats_app.js" || fail "render() не вызывает switchMonitoringView()"
grep -q "stopMonitoringPolling()" "$ROOT/web/stats_app.js" || fail "render() не останавливает опрос мониторинга"
grep -q '/api/v1/monitoring/host-check/start' "$JS" || fail "нет запуска проверки хоста /api/v1/monitoring/host-check/start"
grep -q '/api/v1/monitoring/host-check/meta' "$JS" || fail "нет загрузки областей /api/v1/monitoring/host-check/meta"
grep -q '"app-monitoring.js": "stats_app_monitoring.js"' "$ROOT/web/stats_httpd.py" || fail "app-monitoring.js не раздаётся"
grep -q 'stats_app_monitoring.js' "$ROOT/install.sh" || fail "stats_app_monitoring.js нет в install.sh"
grep -q 'stats_app_monitoring.js' "$ROOT/release/components.txt" || fail "stats_app_monitoring.js нет в components.txt"
grep -q 'stats_app_monitoring.js' "$ROOT/uninstall.sh" || fail "stats_app_monitoring.js нет в uninstall.sh"
grep -q '/api/v1/monitoring/summary' "$JS" || fail "нет сводного чтения /api/v1/monitoring/summary"
grep -q '/api/v1/monitoring/service-targets' "$JS" || fail "нет редактирования /api/v1/monitoring/service-targets"
grep -q '/api/v1/monitoring/service-suggestions' "$JS" || fail "нет предложений /api/v1/monitoring/service-suggestions"
grep -q '/api/v1/monitoring/find-alternatives' "$JS" || fail "нет подбора замены /api/v1/monitoring/find-alternatives"
grep -q '/api/v1/monitoring/settings' "$ROOT/web/stats_app_settings.js" || fail "нет настроек /api/v1/monitoring/settings в Системе"
grep -q 'sys-mon-check-direct' "$ROOT/web/stats_app_settings.js" || fail "нет переключателя check_direct в Системе -> Мониторинг"
grep -q 'check_direct' "$ROOT/web/stats_app_settings.js" || fail "нет передачи check_direct в Системе -> Мониторинг"
grep -q 'data-svc-rkind' "$JS" || fail "нет фильтрации DIRECT-сервисов по маршруту data-svc-rkind"
grep -q '/api/v1/monitoring/node-prefs' "$JS" || fail "нет управления нодами /api/v1/monitoring/node-prefs"
grep -q '/api/v1/monitoring/notifications' "$ROOT/web/stats_app_settings.js" || fail "нет настроек уведомлений /api/v1/monitoring/notifications в Системе"
! grep -q 'pool_strategy' "$JS" || fail "неподключённый селект pool_strategy должен быть убран из Мониторинга"
! grep -q 'pool_strategy' "$ROOT/web/stats_app_settings.js" || fail "неподключённый селект pool_strategy не должен попадать в Систему"
grep -q '/api/v1/monitoring/custom-monitors' "$JS" || fail "нет своих мониторов /api/v1/monitoring/custom-monitors"
grep -q '/api/v1/monitoring/tool-run' "$JS" || fail "нет сетевых инструментов /api/v1/monitoring/tool-run"
grep -q '/api/v1/monitoring/report' "$JS" || fail "нет экспорта отчёта /api/v1/monitoring/report"
grep -q '/api/v1/monitoring/status' "$JS" || fail "нет чтения /api/v1/monitoring/status"
! grep -q "mon-kpi-grid" "$JS" || fail "виджеты мониторинга переехали в Активность"
! grep -q "el('div', 'kpi-val'" "$JS" || fail "устаревший класс kpi-val"
grep -q '/api/v1/monitoring/history' "$JS" || fail "нет чтения /api/v1/monitoring/history"
grep -q '/api/v1/monitoring/control' "$JS" || fail "нет управления /api/v1/monitoring/control"
grep -q '/api/v1/monitoring/logs' "$ROOT/web/stats_app_log.js" || fail "журнал воркера должен читаться в stats_app_log.js"
! grep -q "'logs', 'Журнал'" "$JS" || fail "вкладка Журнал должна быть убрана из Мониторинга"
! grep -q "el('button',.*'Ручная диагностика'" "$JS" || fail "дублирующая кнопка Ручная диагностика должна быть убрана из шапки Мониторинга"
grep -q '/settings/monitoring' "$JS" || fail "в плашке мониторинга нет ссылки на /settings/monitoring"
grep -q 'mon-status-meta' "$ROOT/web/stats_app_settings.js" || fail "в Система -> Мониторинг нет строки телеметрии воркера"
! grep -q '/api/v1/monitoring/status' "$ROOT/web/stats_app_stats.js" || fail "Замеры не должны опрашивать мониторинг"
grep -q '/nodes/online?node=' "$ROOT/web/stats_app_stats.js" || fail "в Замерах нет перехода к графику ноды /nodes/online?node="
! grep -q "xk-mode node-tabs mon-tabs" "$JS" || fail "внутренние вкладки .mon-tabs должны быть перенесены в #subNav"
grep -q "mon-quiet-alert" "$JS" || fail "нет тихой полосы состояния для нештатного воркера на подразделах"
grep -q "mon-quiet-alert{" "$ROOT/web/stats_style.css" || fail "в stats_style.css нет стилей .mon-quiet-alert"
grep -q "mon-svc-icon" "$JS" || fail "в списке сервисов должны отображаться иконки .mon-svc-icon"
grep -q "DIRECT (не проверяется)" "$JS" || fail "для DIRECT-групп должен быть явный статус"
! grep -q "el('button', 'primary'" "$JS" || fail "вместо primary использовать submit"
! grep -q "el('button', 'secondary'" "$JS" || fail "вместо secondary использовать theme-btn или small"
grep -q "mon-switch-body" "$JS" || fail "диалог переключения должен использовать .mon-switch-body"
grep -q "mon-switch-foot" "$JS" || fail "диалог переключения должен использовать .xk-foot.mon-switch-foot"
grep -q "aria-labelledby" "$JS" || fail "диалог переключения должен задавать aria-labelledby"
grep -q "mon-switch-body{" "$ROOT/web/stats_style.css" || fail "в stats_style.css нет стилей .mon-switch-body"
! grep -q 'var(--mono' "$ROOT/web/stats_style.css" || fail "в stats_style.css осталась неопределённая переменная --mono"
! grep -q 'var(--accent-ink' "$ROOT/web/stats_style.css" || fail "в stats_style.css осталась неопределённая переменная --accent-ink"
! grep -q 'showError(' "$JS" || fail "stats_app_monitoring.js не должен вызывать глобальный showError (стирает экран)"
grep -q 'showNotice(' "$JS" || fail "stats_app_monitoring.js должен показывать нефатальные ошибки через showNotice"
! grep -q 'function renderOverview' "$JS" || fail "дублирующий Обзор должен быть удалён из stats_app_monitoring.js"
grep -q '/api/v1/monitoring/radar' "$JS" || fail "в stats_app_monitoring.js нет обращения к API радара"
grep -q 'readings.radarDraftQueue' "$JS" || fail "в stats_app_monitoring.js нет передачи находок в черновик конструктора"
grep -q 'readings.radarDraftQueue' "$ROOT/web/stats_app_constructor.js" || fail "в stats_app_constructor.js нет подхвата очереди радара"
grep -q '/api/v1/monitoring/radar/config' "$ROOT/web/stats_app_settings.js" || fail "в stats_app_settings.js нет настроек радара"
grep -q 'radar-overview-banner{' "$ROOT/web/stats_style.css" || fail "в stats_style.css нет стилей радара"
grep -q '/api/v1/monitoring/radar/auto-bypass' "$JS" || fail "в stats_app_monitoring.js нет API автообхода Этапа Б"
grep -q 'ab-panel' "$JS" || fail "в stats_app_monitoring.js нет блока .ab-panel Этапа Б"
grep -q 'sys-radar-ttl' "$ROOT/web/stats_app_settings.js" || fail "в stats_app_settings.js нет выбора TTL автообхода"
grep -q 'mon-settings-layout' "$ROOT/web/stats_app_settings.js" || fail "в stats_app_settings.js нет двухколоночной раскладки Мониторинга"
grep -q 'radar-panels' "$ROOT/web/stats_app_settings.js" || fail "в stats_app_settings.js нет панелей радара radar-panels"
grep -q 'radar-panels' "$ROOT/web/stats_style.css" || fail "в stats_style.css нет стиля radar-panels"
grep -q 'notif-settings-layout' "$ROOT/web/stats_app_settings.js" || fail "в stats_app_settings.js нет двухколоночной раскладки Уведомлений"
grep -q 'notif-channels' "$ROOT/web/stats_style.css" || fail "в stats_style.css нет стиля notif-channels"
grep -q 'ab-panel{' "$ROOT/web/stats_style.css" || fail "в stats_style.css нет стилей .ab-panel"
grep -q 'data-radar-domain' "$JS" || fail "в карточках радара нет якоря data-radar-domain для удержания прокрутки"
grep -q 'openPickerDomain !== null' "$JS" || fail "фоновый опрос радара должен пропускать перерисовку при открытом выборе сервиса"
grep -q 'mon-sub-strip' "$JS" || fail "в Нодах должна быть встроенная полоса подписок .mon-sub-strip"
grep -q 'mon-nodes-controls' "$JS" || fail "панель поиска и фильтров нод должна иметь класс .mon-nodes-controls (макет 47А)"
grep -q 'mon-filter-toggle' "$JS" || fail "в мобильных фильтрах нод должна быть кнопка .mon-filter-toggle"
grep -q 'node-name-btn' "$JS" || fail "длинные имена нод должны раскрываться кнопкой .node-name-btn"
grep -q 'node-name-btn' "$ROOT/web/stats_app_stats.js" || fail "в Замерах скорости имена нод должны раскрываться кнопкой .node-name-btn"
grep -q "el('button', 'uptime-name'" "$ROOT/web/stats_app_stats.js" || fail "в Истории прогонов имена нод должны быть кнопками для раскрытия касанием"
grep -q 'mon-controls mon-svc-controls' "$JS" || fail "нет отдельного ряда поиска и фильтров сервисов"
grep -Fq '.mon-head-row+.mon-svc-controls{margin-top:12px}' "$ROOT/web/stats_style.css" || fail "между действиями сервисов и поиском нужен отступ 12 px"
grep -Fq '.mon-svc-controls .mon-status-btns{gap:8px}' "$ROOT/web/stats_style.css" || fail "между фильтрами сервисов нужен отступ 8 px"
grep -q 'mon-drawer-panel' "$JS" || fail "форма добавления адреса в Сервисах должна раскрываться в .mon-drawer-panel"
grep -q 'mon-tools-fold' "$JS" || fail "в Инструментах блоки должны раскладываться в .mon-tools-fold (макет 46Б)"
grep -q 'mon-tool-item' "$JS" || fail "в Инструментах секции должны иметь класс .mon-tool-item"
grep -q 'mon-tool-results' "$JS" || fail "в Инструментах результаты должны выводиться в .mon-tool-results"
! grep -q 'mon-seg-tabs' "$JS" || fail "переключатель .mon-seg-tabs должен быть убран из Инструментов"
grep -q 'button\.small\.mon-btn-active:hover:not(:disabled)' "$ROOT/web/stats_style.css" || fail "активная кнопка фильтра должна сохранять контраст на :hover"
grep -q 'a\.small{' "$ROOT/web/stats_style.css" || fail "ссылка a.small должна иметь стиль кнопки"
grep -q '/api/v1/monitoring/group-options' "$JS" || fail "в Сервисах нет загрузки вариантов группы /api/v1/monitoring/group-options"
grep -q 'mon-svc-route-bar' "$JS" || fail "в Сервисах нет панели переключения маршрута .mon-svc-route-bar"
grep -q 'mon-route-dialog' "$JS" || fail "нет диалога выбора группы/ноды .mon-route-dialog"
grep -q 'radar-src-meta' "$JS" || fail "в карточке радара нет блока устройства-источника .radar-src-meta"
grep -q 'source_ips' "$JS" || fail "в карточке радара нет чтения source_ips"
grep -q '\.radar-src-meta code' "$ROOT/web/stats_style.css" || fail "нет стилей .radar-src-meta code"

command -v node >/dev/null 2>&1 || { echo "SKIP test_monitoring_ui (node): нет node"; echo "OK test_monitoring_ui"; exit 0; }
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
cp "$JS" "$T/mon.mjs"
printf '%s\n' "export var app = null; export function el() {} export function card() {} export function clearApp() {}" \
  "export function fetchJson() {} export function viewGuard() { return function () { return true; }; }" \
  "export function fetchReading() {} export var readings = {}; export function showRefresh() {} export function warnRefresh() {}" \
  "export function showError() {}" > "$T/app-core.js"
node --check "$T/mon.mjs" || fail "синтаксис stats_app_monitoring.js"
node --input-type=module - "$T/mon.mjs" <<'JS'
import { pathToFileURL } from 'node:url';
const M = await import(pathToFileURL(process.argv[2]).href);
let failed = 0;
function eq(a, b, what) {
  const A = JSON.stringify(a), B = JSON.stringify(b);
  if (A !== B) { console.error('FAIL: ' + what + '\n  ожидалось ' + B + '\n  получено  ' + A); failed = 1; }
}

eq(M.monitoringTabFromPath('/services'), 'services', 'route services');
eq(M.monitoringTabFromPath('/services/'), 'services', 'route services trailing slash');
eq(M.monitoringTabFromPath('/monitoring'), 'services', 'legacy route monitoring -> services');
eq(M.monitoringTabFromPath('/monitoring/services'), 'services', 'legacy route monitoring/services');
eq(M.monitoringTabFromPath('/nodes/online'), 'nodes', 'route nodes/online');
eq(M.monitoringTabFromPath('/monitoring/nodes'), 'nodes', 'legacy route monitoring/nodes');
eq(M.monitoringTabFromPath('/monitoring/subscriptions'), 'nodes', 'route subscriptions alias to nodes');
eq(M.monitoringTabFromPath('/services/radar'), 'radar', 'route radar');
eq(M.monitoringTabFromPath('/services/incidents'), 'incidents', 'route incidents');
eq(M.monitoringTabFromPath('/services/tools'), 'tools', 'route tools');
eq(M.monitoringTabFromPath('/nodes'), null, 'route non-monitoring (/nodes)');
eq(M.monitoringTabFromPath('/stats'), null, 'route non-monitoring (/stats)');

const sub = { active_count: 1, alive_count: 0, nodes: [{ last_ok: null }] };
eq(M.subscriptionStatus(sub).cls, 'mon-pill-muted', 'нет результатов проверки');
sub.nodes[0].last_ok = false;
eq(M.subscriptionStatus(sub).cls, 'mon-pill-err', 'подтверждённый отказ');
sub.nodes.push({ lifecycle: 'archived', last_ok: null });
eq(M.subscriptionStatus(sub).cls, 'mon-pill-err', 'архив исключён из расчёта');
sub.nodes[0].last_ok = true;
sub.alive_count = 1;
eq(M.subscriptionStatus(sub).cls, 'mon-pill-ok', 'живая подписка');

// Различение состояний сервисных групп: проксируемые, DIRECT, REJECT и ожидание проверки
eq(M.resolveServiceGroupStatus({ status: 'ok' }, { route_kind: 'direct' }), 'ok', 'live status wins');
eq(M.resolveServiceGroupStatus(null, { route_kind: 'direct' }), 'direct', 'direct route');
eq(M.resolveServiceGroupStatus(null, { route_kind: 'reject' }), 'reject', 'reject route');
eq(M.resolveServiceGroupStatus(null, { route_kind: 'proxy' }), 'unknown', 'proxy waiting');
eq(M.resolveServiceGroupStatus(null, null), 'unknown', 'no route info');

// Различение состояний: выключен, ожидание первого снимка, пауза, ошибка, устарело, работает
const guard = { running: true, state: 'stale', stale: true, memory_guard_active: true,
  heartbeat_age_s: 54, last_success_ts: 100, data_age_s: 1680,
  memory_consecutive_skips: 28, skipped_ticks: 49, rss_kib: 55772, max_rss_kib: 49152 };
eq(M.describeState(guard).label, 'Лимит памяти', 'причина пропуска');
eq(M.describeState({...guard, paused:true}).code, 'paused', 'пауза важнее защиты');
eq(M.describeState({...guard, running:false}).code, 'stopped', 'остановка важнее защиты');
eq(M.snapshotAge(guard, 0), '28 мин назад', 'возраст снимка, а не сигнала процесса');
eq(M.snapshotAge(guard, 60000), '29 мин назад', 'возраст с учётом кэша');
eq(M.snapshotAge({last_success_ts:null,heartbeat_age_s:4}, 0), '-', 'нет снимка');
eq(M.memoryCard(guard), ['Память воркера','54 / 48 МиБ','Пропущено опросов подряд: 28','kpi-warn'], 'расход и серия пропусков');
eq(M.memoryCard({...guard, memory_guard_active:false, rss_kib:29696}),
   ['Память воркера','29 / 48 МиБ','занято / лимит',''], 'после восстановления');

eq(M.describeState({ running: false, state: 'stopped' }).code, 'stopped', 'stopped');
eq(M.describeState({ running: true, state: 'waiting_first_snapshot', last_success_ts: null }).code, 'waiting', 'waiting_first_snapshot');
eq(M.describeState({ running: true, paused: true, state: 'paused' }).code, 'paused', 'paused');
eq(M.describeState({ running: true, state: 'error', api_available: false, last_error: 'timeout' }).code, 'error', 'error');
eq(M.describeState({ running: true, state: 'stale', stale: true, last_success_ts: 100 }).code, 'stale', 'stale');
eq(M.describeState({ running: true, state: 'ok', stale: false, last_success_ts: 100 }).code, 'ok', 'ok');

const nodes = [
  { series_id: 1, node_name: 'DE-01', provider_name: 'sub_a', node_type: 'Vless', last_ok: true, last_delay_ms: 80, quality: 'verified' },
  { series_id: 2, node_name: 'NL-02', provider_name: 'sub_b', node_type: 'Trojan', last_ok: false, last_delay_ms: 0, quality: 'verified' },
  { series_id: 3, node_name: 'FI-03', provider_name: 'sub_a', node_type: 'Vless', last_ok: true, last_delay_ms: 60, quality: 'unknown' }
];
eq(M.filterMonitoringNodes(nodes, { status: 'fail' }).map(n => n.node_name), ['NL-02'], 'filter fail');
eq(M.filterMonitoringNodes(nodes, { status: 'unknown' }).map(n => n.node_name), ['FI-03'], 'filter unknown quality');
eq(M.filterMonitoringNodes(nodes, { provider: 'sub_a', query: 'de' }).map(n => n.node_name), ['DE-01'], 'filter provider + query');
eq(M.sortMonitoringNodes(nodes, 'status', 'asc').map(n => n.node_name), ['NL-02', 'FI-03', 'DE-01'], 'sort status');
eq(M.sortMonitoringNodes(nodes, 'delay', 'asc').map(n => n.node_name), ['FI-03', 'DE-01', 'NL-02'], 'sort delay');

const svg = M.renderSparklineSvg([{ ts: 1, delay_ms: 50, ok: true }, { ts: 2, delay_ms: 0, ok: false }, { ts: 3, delay_ms: 90, ok: true }], false);
eq(svg.includes('<svg') && svg.includes('mon-chart-svg'), true, 'svg sparkline');
const emptySvg = M.renderSparklineSvg([{ ts: 1, delay_ms: 0, ok: false }], false);
eq(emptySvg.includes('Нет успешных замеров'), true, 'empty sparkline');

if (failed) process.exit(1);
JS
echo "OK test_monitoring_ui"
