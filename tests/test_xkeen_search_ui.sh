#!/bin/sh
# Приёмка поиска по каталогу команд в «XKeen -> Команды».
set -eu
ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
command -v node >/dev/null 2>&1 || { echo "SKIP test_xkeen_search_ui: нет node"; exit 0; }
TMPD=$(mktemp -d /tmp/test-xkeen-search-ui.XXXXXX)
trap 'rm -rf "$TMPD"' EXIT INT TERM
cp "$ROOT/web/stats_app_core.js" "$TMPD/app-core.js"
cp "$ROOT/web/stats_app_xkeen.js" "$TMPD/app-xkeen.js"

node --input-type=module - "$TMPD/app-xkeen.js" <<'JS'
import { pathToFileURL } from 'node:url';

class Element {
  constructor(tag) {
    this.tag = tag; this.children = []; this.listeners = {}; this.attrs = {};
    this.className = ''; this.value = ''; this.hidden = false; this.disabled = false;
    this.id = ''; this.type = ''; this.open = false;
    this.style = {}; this._text = ''; this.parentNode = null;
    this.classList = { toggle: (name, on) => {
      this.className = this.className.replace(new RegExp('(?:^| )' + name + '(?= |$)', 'g'), '').trim() + (on ? ' ' + name : '');
    } };
  }
  get firstChild() { return this.children[0] || null; }
  appendChild(child) { child.parentNode = this; this.children.push(child); return child; }
  removeChild(child) { this.children.splice(this.children.indexOf(child), 1); child.parentNode = null; return child; }
  setAttribute(key, value) { this.attrs[key] = String(value); }
  addEventListener(type, listener) { (this.listeners[type] ||= []).push(listener); }
  fire(type, event = {}) { (this.listeners[type] || []).forEach(listener => listener({ preventDefault() {}, target: this, ...event })); }
  click() { this.fire('click'); }
  focus() {}
  showModal() { this.open = true; }
  close() { this.open = false; }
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
const calls = [];
globalThis.fetch = async (url) => {
  calls.push(url);
  return { ok: true, json: async () => ({ files: { port_exclude: { rows: [] }, port_proxying: { rows: [] }, ip_exclude: { rows: [] } } }) };
};

const { renderXkeen, searchXkeenCommands } = await import(pathToFileURL(process.argv[2]).href);
function all(node, match) { return (match(node) ? [node] : []).concat(node.children.flatMap(child => all(child, match))); }
function one(node, match, msg) { const hit = all(node, match)[0]; if (!hit) { throw new Error(msg); } return hit; }
function assert(cond, msg) { if (!cond) { throw new Error(msg); } }

// 1. Чистая функция поиска
const r1 = searchXkeenCommands('-i');
assert(r1 && r1[0].cmd.flag === '-i', '-i должен быть первым (точное совпадение)');
assert(r1.some(x => x.cmd.flag === '-i auto') && r1.some(x => x.cmd.flag === '-io'), '-i должен находить варианты по началу флага');
const r2 = searchXkeenCommands('xkeen -mte');
assert(r2 && r2[0].cmd.flag === '-mtest', 'xkeen -mte должен находить -mtest');
const r3 = searchXkeenCommands('резервная копия mihomo');
const f3 = r3.map(x => x.cmd.flag);
assert(f3.includes('-mb') && f3.includes('-mbr'), 'резервная копия mihomo должна находить -mb и -mbr');
assert(searchXkeenCommands('несуществующая_команда_xyz').length === 0, 'пустая выдача должна быть пустым массивом');
assert(searchXkeenCommands('   ') === null, 'пустой запрос возвращает null');

// 2. Интерфейс: ввод, выбор результата открывает окно без запуска, очистка возвращает блоки
renderXkeen();
const input = one(app, n => n.id === 'xk-cmd-search', 'нет поля поиска #xk-cmd-search');
const clearBtn = one(app, n => n.className.includes('xk-search-clear'), 'нет кнопки очистки');
assert(clearBtn.hidden, 'кнопка очистки скрыта при пустом запросе');

input.value = 'xkeen -mte';
input.fire('input');
assert(!clearBtn.hidden, 'кнопка очистки видна при непустом запросе');
const flagEl = one(app, n => n.className === 'xk-flag' && n.textContent === '-mtest', 'в выдаче нет -mtest');
const execBtn = one(flagEl.parentNode, n => n.tag === 'button' && n.textContent === 'Выполнить', 'нет кнопки Выполнить');
execBtn.click();
assert(calls.filter(u => u.includes('/api/xkeen/run')).length === 0, 'открытие окна не должно сразу запускать команду');
const dlg = one(body, n => n.tag === 'dialog', 'окно команды не открылось');
assert(dlg.open, 'окно команды должно быть открыто через showModal()');

clearBtn.click();
assert(input.value === '' && clearBtn.hidden, 'очистка должна сбросить запрос');
const tabs = one(app, n => n.className === 'xk-gtabs', 'нет переключателя блоков');
assert(!tabs.hidden, 'после очистки должны вернуться блоки команд');
console.log('OK test_xkeen_search_ui');
JS
