#!/bin/sh
# Приёмка редактора «Сервисов» конструктора: отдельный редактор, общий черновик,
# сохранение правок при переключении, переход к полю с ошибкой при применении.
set -eu
ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
fail() { echo "FAIL: $*" >&2; exit 1; }

grep -q '<html lang="ru">' "$ROOT/web/stats_index.html" || fail "нет lang=ru в stats_index.html"
grep -q 'name="viewport"' "$ROOT/web/stats_index.html" || fail "нет meta viewport в stats_index.html"

command -v node >/dev/null 2>&1 || { echo "SKIP test_constructor_services_editor_ui: нет node"; exit 0; }
TMPD=$(mktemp -d /tmp/test-constructor-svc-editor.XXXXXX)
trap 'rm -rf "$TMPD"' EXIT INT TERM
cp "$ROOT/web/stats_app_core.js" "$TMPD/app-core.js"
cp "$ROOT/web/stats_app_constructor_model.js" "$TMPD/app-constructor-model.js"
cp "$ROOT/web/stats_app_constructor_modules_model.js" "$TMPD/app-constructor-modules-model.js"
cp "$ROOT/web/stats_app_constructor_modules.js" "$TMPD/app-constructor-modules.js"
cp "$ROOT/web/stats_app_constructor.js" "$TMPD/app-constructor.js"

node --input-type=module - "$TMPD/app-constructor.js" <<'JS'
import { pathToFileURL } from 'node:url';

let activeEl = null;
class Element {
  constructor(tag) {
    this.tag = tag; this.children = []; this.listeners = {}; this.attrs = {};
    this.className = ''; this.value = ''; this.hidden = false; this.disabled = false;
    this.checked = false; this.id = ''; this.type = '';
    this.style = {}; this._text = ''; this.parentNode = null;
    this.classList = { toggle: (name, on) => {
      this.className = this.className.replace(new RegExp('(?:^| )' + name + '(?= |$)', 'g'), '').trim() + (on ? ' ' + name : '');
    } };
  }
  get firstChild() { return this.children[0] || null; }
  get nextSibling() { return this.parentNode?.children[this.parentNode.children.indexOf(this) + 1] || null; }
  get offsetHeight() { return 0; }
  appendChild(child) { child.parentNode = this; this.children.push(child); return child; }
  removeChild(child) { this.children.splice(this.children.indexOf(child), 1); child.parentNode = null; return child; }
  insertBefore(child, before) {
    if (!before) { return this.appendChild(child); }
    child.parentNode = this; this.children.splice(this.children.indexOf(before), 0, child); return child;
  }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  removeAttribute(key) { delete this.attrs[key]; }
  addEventListener(type, listener) { (this.listeners[type] ||= []).push(listener); }
  fire(type, event = {}) { (this.listeners[type] || []).forEach(listener => listener({ preventDefault() {}, target: this, ...event })); }
  click() { this.fire('click'); }
  focus() { activeEl = this; }
  showModal() {}
  close() {}
  scrollIntoView() {}
  querySelector(sel) {
    const match = (n) => {
      if (sel.startsWith('#')) { return n.id === sel.slice(1); }
      if (sel.startsWith('.')) {
        const cls = sel.slice(1).split(' ');
        if (cls.length === 1) { return n.className.split(/\s+/).includes(cls[0]); }
      }
      return false;
    };
    const walk = (node) => {
      for (const ch of node.children) {
        if (match(ch)) { return ch; }
        const hit = walk(ch);
        if (hit) { return hit; }
      }
      return null;
    };
    return walk(this);
  }
  set textContent(value) { this._text = String(value); this.children = []; }
  get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
}

const app = new Element('main');
const body = new Element('body');
globalThis.document = {
  body,
  getElementById(id) { return id === 'app' ? app : null; },
  createElement(tag) { return new Element(tag); },
  createTextNode(text) { const n = new Element('#text'); n.textContent = text; return n; },
};
globalThis.window = { pageYOffset: 0, pageXOffset: 0, scrollY: 0, scrollTo() {}, matchMedia: () => ({ matches: false }) };

const calls = [];
globalThis.fetch = async (url, init) => {
  calls.push({ url, method: init?.method || 'GET', body: init?.body || '' });
  if (url.startsWith('/api/constructor/apply')) {
    return { ok: true, json: async () => ({ unchanged: false, restarted: true, state_sync: 'ok' }) };
  }
  return { ok: true, json: async () => ({
    base: 'abc',
    defaults: 'section\tmedia\tВидео и медиа\nsvc\tyoutube\tYouTube\tmedia\nsvc\ttwitch\tTwitch\tmedia\n',
    services: '',
    user_rules: '', template_base: '', subscriptions: 'sub\tsub1\thttps://example.org/sub\n', proxies: '',
    geofilter: '', geofilter_default: '', block: ''
  }) };
};

const { renderConstructor } = await import(pathToFileURL(process.argv[2]).href);
renderConstructor(new Element('div'), { module: 3 });
await new Promise(resolve => setTimeout(resolve, 0));

function all(node, match) { return (match(node) ? [node] : []).concat(node.children.flatMap(child => all(child, match))); }
function one(node, match, message) { const found = all(node, match)[0]; if (!found) { throw new Error(message); } return found; }
function assert(cond, msg) { if (!cond) { throw new Error(msg); } }

const bar = app.querySelector('.cx-topbar');
const help = bar.querySelector('.help-q');
assert(help && help.attrs['aria-controls'], 'нет кнопки справки о применении');
const hint = one(app, n => n.id === help.attrs['aria-controls'], 'нет пояснения к применению');
const edits = bar.querySelector('.cx-edits');
for (const title of ['Показать изменения', 'Отменить']) {
  one(edits, n => n.tag === 'button' && n.textContent === title, 'нет действия черновика «' + title + '»');
}
assert(hint.hidden && edits.hidden && bar.querySelector('.cx-status').textContent === 'Изменений нет', 'шапка без правок должна быть компактной');
help.click();
assert(!hint.hidden && help.attrs['aria-expanded'] === 'true' && hint.textContent.includes('mihomo -t'), 'справка не открылась');
help.fire('keydown', { key: 'Escape' });
assert(hint.hidden && help.attrs['aria-expanded'] === 'false', 'Escape должен закрыть справку');

// 1. В YouTube меняем адрес проверки, переключаемся на Twitch, включаем QUIC, возвращаемся в YouTube
const ytRow = one(app, n => n.attrs['data-service'] === 'youtube', 'нет строки YouTube');
const twRow = one(app, n => n.attrs['data-service'] === 'twitch', 'нет строки Twitch');
ytRow.click();
let checkIn = one(app, n => n.id === 'cx-check-url', 'нет поля адреса проверки YouTube');
checkIn.value = 'https://m.youtube.com/robots.txt';
checkIn.fire('input');
assert(!edits.hidden && bar.querySelector('.cx-status').textContent === '1 изменение', 'нет действий или счётчика черновика');

twRow.click();
const quicCb = one(app, n => n.id === 'cx-quic', 'нет чекбокса QUIC Twitch');
quicCb.checked = true;
quicCb.fire('change');

ytRow.click();
checkIn = one(app, n => n.id === 'cx-check-url', 'нет поля адреса проверки после возврата');
assert(checkIn.value === 'https://m.youtube.com/robots.txt', 'адрес проверки YouTube не сохранился при переключении');

// 2. Вводим некорректный адрес, уходим на Twitch, жмём «Проверить и применить» -> фокус в поле YouTube, POST не отправлен
checkIn.value = 'bad-address';
checkIn.fire('input');
assert(checkIn.attrs['aria-invalid'] === 'true', 'невалидный URL должен ставить aria-invalid=true');
twRow.click();

const applyBtn = one(app, n => n.tag === 'button' && n.textContent === 'Проверить и применить', 'нет кнопки применения');
assert(!applyBtn.disabled, 'кнопка применения должна быть кликабельной для перехода к полю с ошибкой');
applyBtn.click();
assert(calls.filter(c => c.url.startsWith('/api/constructor/apply')).length === 0, 'при ошибке POST apply не должен отправляться');
assert(activeEl && activeEl.id === 'cx-check-url', 'фокус должен перейти в поле с ошибкой #cx-check-url');
assert(activeEl.value === 'bad-address', 'некорректное значение должно остаться в поле');

// 3. Исправляем адрес и применяем оба изменения одним действием
activeEl.value = 'https://m.youtube.com/robots.txt';
activeEl.fire('input');
applyBtn.click();
await new Promise(resolve => setTimeout(resolve, 0));
const applyCall = calls.find(c => c.url.startsWith('/api/constructor/apply'));
assert(applyCall, 'после исправления должен уйти POST /api/constructor/apply');
assert(applyCall.body.includes('check\tyoutube\thttps://m.youtube.com/robots.txt'), 'в payload нет правки YouTube');
assert(applyCall.body.includes('noquic\ttwitch'), 'в payload нет правки Twitch');
// 4. Поиск по сервисам фильтрует список и сбрасывается по очистке / Escape
const ytRowAfter = one(app, n => n.attrs['data-service'] === 'youtube', 'нет строки YouTube после применения');
const twRowAfter = one(app, n => n.attrs['data-service'] === 'twitch', 'нет строки Twitch после применения');
const searchIn = one(app, n => n.attrs['aria-label'] === 'Поиск по сервисам', 'нет поля поиска по сервисам');
const clearBtn = one(app, n => n.attrs['aria-label'] === 'Очистить поиск по сервисам', 'нет кнопки очистки поиска');
const countEl = one(app, n => n.className === 'cx-svc-list-count', 'нет счётчика сервисов');
assert(clearBtn.hidden === true, 'кнопка очистки скрыта при пустом поиске');
searchIn.value = 'twit';
searchIn.fire('input');
assert(ytRowAfter.hidden === true && twRowAfter.hidden === false, 'поиск по имени должен оставить только Twitch');
assert(countEl.textContent === 'Найдено 1 из 2', 'счётчик должен показывать число найденных сервисов');
assert(clearBtn.hidden === false, 'кнопка очистки должна появиться при непустом запросе');
searchIn.value = 'несуществующий';
searchIn.fire('input');
assert(ytRowAfter.hidden === true && twRowAfter.hidden === true, 'при отсутствии совпадений все строки скрыты');
const noHits = one(app, n => n.className.includes('cx-svc-nohits'), 'нет сообщения о пустом поиске');
assert(noHits.hidden === false && noHits.textContent.includes('несуществующий'), 'должно показаться сообщение о пустом поиске');
searchIn.fire('keydown', { key: 'Escape' });
assert(searchIn.value === '' && ytRowAfter.hidden === false && twRowAfter.hidden === false, 'Escape должен сбрасывать поиск и возвращать все сервисы');
console.log('OK test_constructor_services_editor_ui');
JS
