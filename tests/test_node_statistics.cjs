// Aggregates must not dilute measured speeds or match unrelated source pairs.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const code = fs.readFileSync(path.join(__dirname, '../web/stats_app_stats.js'), 'utf8')
  .replace(/^import .*;\s*$/gm, '').replace(/^export /gm, '');
const c = vm.createContext({}); vm.runInContext(code, c);
c.nodeSources = {
  a: [{provider: 'A', protocol: 'VLESS'}],
  b: [{provider: 'A', protocol: 'VLESS'}],
  d: [{provider: 'B', protocol: 'Hysteria2'}],
  shared: [{provider: 'A', protocol: 'VLESS'}, {provider: 'B', protocol: 'Hysteria2'}, {provider: 'A', protocol: 'Hysteria2'}],
};
c.nodeProviders = Object.fromEntries(Object.entries(c.nodeSources).map(([name, sources]) => [name, sources.map(s => s.provider + ' · ' + s.protocol)]));
const rows = [
  {name: 'a', status: 'alive', last_speed_bytes: 100, avg_delay_ms: 10},
  {name: 'b', status: 'down', last_speed_bytes: null, avg_delay_ms: null},
  {name: 'd', status: 'skipped', last_speed_bytes: 0, avg_delay_ms: 30},
  {name: 'shared', status: 'alive', last_speed_bytes: 300, avg_delay_ms: 50},
];
const summary = c.summarizeNodes(rows, 'provider');
const a = summary.find(g => g.name === 'A');
assert.equal(a.total, 3); assert.equal(a.alive, 2); assert.equal(a.measured, 2);
assert.equal(a.avgSpeed, 200); assert.equal(a.avgPing, 30); assert.equal(a.bestSpeed, 300);
const b = summary.find(g => g.name === 'B');
assert.equal(b.total, 2); assert.equal(b.skipped, 1); assert.equal(b.measured, 2); assert.equal(b.avgSpeed, 150);
c.nodeSelection.provider = 'B'; c.nodeSelection.protocol = 'VLESS';
assert.equal(c.filteredNodeRows(rows).length, 0); // No cross product between sources of the same name.
c.nodeSelection.protocol = 'Hysteria2';
assert.equal(c.filteredNodeRows(rows).length, 2);
assert.equal(c.summarizeNodes(c.filteredNodeRows(rows), 'provider').length, 1);
c.stabilityFilter.other = false;
assert.equal(c.filteredNodeRows(rows).length, 1);
c.stabilityQuery = 'shared'; assert.equal(c.filteredNodeRows(rows).length, 1);
c.stabilityQuery = 'missing'; assert.equal(c.filteredNodeRows(rows).length, 0);
c.nodeSelection.provider = ''; c.nodeSelection.protocol = '';
const noData = c.summarizeNodes([{name: 'b', status: 'down', last_speed_bytes: null, avg_delay_ms: null}], 'provider')[0];
assert.equal(noData.avgSpeed, null); assert.equal(noData.avgPing, null);
console.log('test_node_statistics: OK (filters, pair identity, missing samples, zero speeds, deduplication)');

// Переключение панелей и восстановление активного вида после замера.
let focused, active;
c.el = function (tag, className, textContent) {
  return {
    tag, className, textContent, classList: {toggle() {}},
    attrs: {}, children: [], events: {},
    setAttribute(key, value) { this.attrs[key] = value; },
    appendChild(child) { this.children.push(child); },
    addEventListener(key, handler) { this.events[key] = handler; },
    focus() { focused = this; }
  };
};
function mount() {
  const views = ['summary', 'nodes', 'uptime'].map(key => ({key, panel: c.el()}));
  c.bindNodeViews(views, view => { active = view; });
  return views;
}
function check(views, key) {
  assert.equal(active.key, key);
  for (const {panel, key: name} of views) {
    assert.equal(panel.id, 'node-panel-' + name);
    assert.equal(panel.hidden, name !== key);
  }
}
let views = mount();
check(views, 'nodes');
c.selectStatsTab('summary');
check(views, 'summary');
c.selectStatsTab('uptime');
check(mount(), 'uptime');
console.log('test_node_statistics: OK (панели и восстановление вида)');

// Общая выборка, счётчики выключенных групп и восстановление формы.
c.document = {createElementNS: (_, tag) => c.el(tag)};
c.stabilityQuery = '';
c.stabilityFilter.other = true;
let selection;
function filters() {
  const {element, counter} = c.buildStabilityFilter(rows, result => { selection = result; });
  const find = name => element.children.find(child => child.className === name);
  const statuses = find('stability-filter-groups').children;
  const extra = find('stability-extra');
  return {
    counter, extra, more: find('stability-more'),
    search: find('stability-search').children.find(child => child.tag === 'input'),
    alive: statuses.find(child => child.attrs['data-group'] === 'alive'),
    reset: statuses.find(child => child.className === 'stability-reset'),
    provider: extra.children[0], protocol: extra.children[1]
  };
}
let f = filters();
assert.equal(f.counter.textContent, '4 из 4');
assert.ok(f.reset.hidden && f.extra.hidden);
f.search.value = '  SHARed ';
f.search.events.input();
assert.equal(selection.length, 1);
assert.equal(selection[0].name, 'shared');
f.alive.events.click();
assert.equal(selection.length, 0);
assert.equal(f.alive.attrs['aria-pressed'], 'false');
assert.equal(f.alive.children[0].textContent, '1');
f.more.events.click();
assert.equal(f.more.attrs['aria-expanded'], 'true');
f.provider.value = 'B';
f.provider.events.change();
f.protocol.value = 'Hysteria2';
f.protocol.events.change();
f = filters();
assert.equal(f.extra.hidden, false);
assert.equal(f.more.children[1].textContent, 'Фильтры · 2');
assert.equal(f.provider.value, 'B');
assert.equal(f.alive.attrs['aria-pressed'], 'false');
f.extra.events.keydown({key: 'Escape'});
assert.ok(f.extra.hidden && !f.reset.hidden);
assert.equal(focused, f.more);
f.reset.events.click();
assert.equal(focused, f.search);
assert.equal(f.search.value, '');
assert.equal(f.provider.value, '');
assert.equal(f.protocol.value, '');
assert.equal(f.alive.attrs['aria-pressed'], 'true');
assert.equal(selection.length, 4);
assert.ok(f.reset.hidden);
console.log('test_node_statistics: OK (статусы, счётчики, раскрытие и сброс)');

// Переход по внешнему адресу выбирает ту же панель без клика и смены URL.
c.location = {pathname:'/nodes', search:''};
c.history = {replaceState() { assert.fail('повторная запись URL'); }};
assert.equal(c.switchStatsView('/nodes/summary'), false);
c.statsSearch = '';
views = mount();
assert.equal(c.switchStatsView('/nodes/summary'), true);
check(views, 'summary');
assert.equal(c.switchStatsView('/nodes'), true);
check(views, 'nodes');
assert.equal(c.switchStatsView('/nodes/history'), true);
check(views, 'uptime');
assert.equal(c.switchStatsView('/nodes/online'), false);
assert.equal(c.switchStatsView('/services'), false);
assert.equal(c.switchStatsView('/stats/nodes'), true);
check(views, 'nodes');
assert.equal(c.switchStatsView('/stats/availability'), true);
check(views, 'uptime');
c.location.search = '?node=other';
assert.equal(c.switchStatsView('/nodes/summary'), false);
c.location.search = '';
c.stopProgressPolling();
assert.equal(c.switchStatsView('/nodes/summary'), false);
console.log('test_node_statistics: OK (переходы без повторного открытия)');
