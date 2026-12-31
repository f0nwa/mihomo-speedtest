// Блоки конструктора конфига: «Подписки», «Прокси», «Исключения нод» и
// «Базовые группы». Логика - app-constructor-modules-model.js (подписки,
// ноды, фильтр) и app-constructor-model.js (базовые группы в отличиях
// сервисов); здесь только отрисовка. Применяется вместе с остальным
// конструктором (см. app-constructor.js): сборка на роутере, mihomo -t.

import { el, fetchJson, viewGuard } from './app-core.js';
import { UA_PRESETS, linkToProxy, proxiesFromYaml } from './app-constructor-modules-model.js';

// ----- фильтр нод: страны и свои слова -----
// Один фильтр на всё: слова идут в exclude-filter подписок в config.yaml и в
// список нод, которые не проверяет спидтест (BLOCK в speedtest2.env) - сервер
// пишет BLOCK при применении конструктора. BLOCK - не regex, а список
// подстрок через | (см. prep.awk): нода пропускается, если её имя содержит
// любое слово без учёта регистра. Блок между метками GEO-LOGIC-BEGIN/END -
// чистые функции без DOM; tests/test_stats_geo_filter.sh вырезает его и
// проверяет в node.
// GEO-LOGIC-BEGIN
function geoCountry(code, flag, ru, en, extra, common) {
  return { code: code, flag: flag, ru: ru, words: [flag, en, ru].concat(extra || []), common: !!common };
}

// Наборы слов - только флаг и полные названия (у "других" стран ещё
// столица/хаб): голые 2-3-буквенные коды совпадали бы внутри чужих
// имён ("RU" - Brussels, Peru; "USA" - Jerusalem). У России - ещё
// привычные метки нод из шаблона (MSK/SPB оставлены сознательно).
export var GEO_CATALOG = [
  geoCountry('RU', '🇷🇺', 'Россия', 'Russia', ['RU-', 'RU_', 'Moscow', 'Москва', 'MSK', 'МСК', 'SPB', 'СПб'], true),
  geoCountry('UA', '🇺🇦', 'Украина', 'Ukraine', [], true),
  geoCountry('KZ', '🇰🇿', 'Казахстан', 'Kazakhstan', [], true),
  geoCountry('BY', '🇧🇾', 'Беларусь', 'Belarus', ['Minsk', 'Минск', 'Белоруссия'], true),
  geoCountry('TR', '🇹🇷', 'Турция', 'Turkey', ['Türkiye'], true),
  geoCountry('IL', '🇮🇱', 'Израиль', 'Israel', [], true),
  geoCountry('IN', '🇮🇳', 'Индия', 'India', [], true),
  geoCountry('JP', '🇯🇵', 'Япония', 'Japan', [], true),
  geoCountry('KR', '🇰🇷', 'Корея', 'Korea', [], true),
  geoCountry('MY', '🇲🇾', 'Малайзия', 'Malaysia', [], true),
  geoCountry('AU', '🇦🇺', 'Австралия', 'Australia', [], true),
  geoCountry('ZA', '🇿🇦', 'ЮАР', 'South Africa', [], true),
  geoCountry('NG', '🇳🇬', 'Нигерия', 'Nigeria', [], true),
  geoCountry('BR', '🇧🇷', 'Бразилия', 'Brazil', [], true),
  geoCountry('AR', '🇦🇷', 'Аргентина', 'Argentina', [], true),
  geoCountry('CL', '🇨🇱', 'Чили', 'Chile', [], true),
  geoCountry('CO', '🇨🇴', 'Колумбия', 'Colombia', [], true),
  geoCountry('PE', '🇵🇪', 'Перу', 'Peru', [], true),
  geoCountry('MX', '🇲🇽', 'Мексика', 'Mexico', [], true),
  geoCountry('US', '🇺🇸', 'США', 'United States', []),
  geoCountry('CA', '🇨🇦', 'Канада', 'Canada', []),
  geoCountry('GB', '🇬🇧', 'Великобритания', 'United Kingdom', ['London']),
  geoCountry('DE', '🇩🇪', 'Германия', 'Germany', ['Frankfurt']),
  geoCountry('NL', '🇳🇱', 'Нидерланды', 'Netherlands', ['Amsterdam']),
  geoCountry('FR', '🇫🇷', 'Франция', 'France', ['Paris']),
  geoCountry('FI', '🇫🇮', 'Финляндия', 'Finland', ['Helsinki']),
  geoCountry('SE', '🇸🇪', 'Швеция', 'Sweden', ['Stockholm']),
  geoCountry('PL', '🇵🇱', 'Польша', 'Poland', ['Warsaw']),
  geoCountry('EE', '🇪🇪', 'Эстония', 'Estonia', ['Tallinn']),
  geoCountry('LV', '🇱🇻', 'Латвия', 'Latvia', ['Riga']),
  geoCountry('LT', '🇱🇹', 'Литва', 'Lithuania', ['Vilnius']),
  geoCountry('CH', '🇨🇭', 'Швейцария', 'Switzerland', ['Zurich']),
  geoCountry('AT', '🇦🇹', 'Австрия', 'Austria', ['Vienna']),
  geoCountry('SG', '🇸🇬', 'Сингапур', 'Singapore', []),
  geoCountry('HK', '🇭🇰', 'Гонконг', 'Hong Kong', []),
  geoCountry('BG', '🇧🇬', 'Болгария', 'Bulgaria', ['Sofia', 'София']),
  geoCountry('RO', '🇷🇴', 'Румыния', 'Romania', ['Bucharest', 'Бухарест']),
  geoCountry('MD', '🇲🇩', 'Молдова', 'Moldova', ['Chisinau', 'Кишинёв']),
  geoCountry('CZ', '🇨🇿', 'Чехия', 'Czech', ['Prague', 'Прага']),
  geoCountry('SK', '🇸🇰', 'Словакия', 'Slovakia', ['Bratislava']),
  geoCountry('HU', '🇭🇺', 'Венгрия', 'Hungary', ['Budapest', 'Будапешт']),
  geoCountry('SI', '🇸🇮', 'Словения', 'Slovenia', ['Ljubljana']),
  geoCountry('HR', '🇭🇷', 'Хорватия', 'Croatia', ['Zagreb']),
  geoCountry('RS', '🇷🇸', 'Сербия', 'Serbia', ['Belgrade', 'Белград']),
  geoCountry('GR', '🇬🇷', 'Греция', 'Greece', ['Athens', 'Афины']),
  geoCountry('CY', '🇨🇾', 'Кипр', 'Cyprus', ['Limassol', 'Nicosia']),
  geoCountry('IT', '🇮🇹', 'Италия', 'Italy', ['Milan', 'Милан']),
  geoCountry('ES', '🇪🇸', 'Испания', 'Spain', ['Madrid', 'Мадрид']),
  geoCountry('PT', '🇵🇹', 'Португалия', 'Portugal', ['Lisbon', 'Лиссабон']),
  geoCountry('IE', '🇮🇪', 'Ирландия', 'Ireland', ['Dublin']),
  geoCountry('BE', '🇧🇪', 'Бельгия', 'Belgium', []),
  geoCountry('LU', '🇱🇺', 'Люксембург', 'Luxembourg', []),
  geoCountry('DK', '🇩🇰', 'Дания', 'Denmark', ['Copenhagen']),
  geoCountry('NO', '🇳🇴', 'Норвегия', 'Norway', ['Oslo']),
  geoCountry('IS', '🇮🇸', 'Исландия', 'Iceland', ['Reykjavik']),
  geoCountry('GE', '🇬🇪', 'Грузия', 'Georgia', ['Tbilisi', 'Тбилиси']),
  geoCountry('AM', '🇦🇲', 'Армения', 'Armenia', ['Yerevan', 'Ереван']),
  geoCountry('AZ', '🇦🇿', 'Азербайджан', 'Azerbaijan', ['Baku', 'Баку']),
  geoCountry('UZ', '🇺🇿', 'Узбекистан', 'Uzbekistan', ['Tashkent', 'Ташкент']),
  geoCountry('KG', '🇰🇬', 'Киргизия', 'Kyrgyzstan', ['Bishkek', 'Бишкек']),
  geoCountry('AE', '🇦🇪', 'ОАЭ', 'United Arab Emirates', ['Dubai', 'Дубай', 'Emirates']),
  geoCountry('TW', '🇹🇼', 'Тайвань', 'Taiwan', ['Taipei']),
  geoCountry('VN', '🇻🇳', 'Вьетнам', 'Vietnam', ['Hanoi']),
  geoCountry('TH', '🇹🇭', 'Таиланд', 'Thailand', ['Bangkok']),
  geoCountry('ID', '🇮🇩', 'Индонезия', 'Indonesia', ['Jakarta']),
  geoCountry('PH', '🇵🇭', 'Филиппины', 'Philippines', ['Manila']),
  geoCountry('NZ', '🇳🇿', 'Новая Зеландия', 'New Zealand', ['Auckland'])
];

function geoLc(s) { return String(s).toLowerCase(); }

// Строка BLOCK (или exclude-filter из config.yaml) -> слова: режем по |,
// срезаем пробелы и префикс "(?i)" (в BLOCK он не нужен и ломал поиск).
function geoSplit(s) {
  return String(s || '').split('|').map(function (t) {
    return t.trim().replace(/^\(\?i\)/, '').trim();
  }).filter(function (t) { return t !== ''; });
}

// Текст поля "Свои слова": по слову на строку (| внутри строки тоже делит).
function geoCustomList(text) {
  return geoSplit(String(text || '').replace(/\r?\n/g, '|'));
}

// Страна отмечена, если в строке есть её флаг; все её слова уходят из
// "своих", остальные слова остаются как есть.
export function geoParse(s) {
  var tokens = geoSplit(s);
  var have = {}, sel = {}, used = {};
  tokens.forEach(function (t) { have[geoLc(t)] = true; });
  GEO_CATALOG.forEach(function (c) {
    if (have[geoLc(c.flag)]) {
      sel[c.code] = true;
      c.words.forEach(function (w) { used[geoLc(w)] = true; });
    }
  });
  return {
    sel: sel,
    custom: tokens.filter(function (t) { return !used[geoLc(t)]; }),
    hadRegex: /(^|\|)\s*\(\?i\)/.test(String(s || ''))
  };
}

// Слова отмеченных стран (в порядке каталога), затем свои; дубликаты
// без учёта регистра убираются.
export function geoBuild(sel, customList) {
  var seen = {}, out = [];
  function add(t) {
    var k = geoLc(t);
    if (k && !seen[k]) { seen[k] = true; out.push(t); }
  }
  GEO_CATALOG.forEach(function (c) { if (sel[c.code]) { c.words.forEach(add); } });
  customList.forEach(add);
  return out;
}

// Замечания к фильтру. kind: 'err' - сервер не примет, 'important' -
// Россия не выбрана, 'warn' - слово, скорее всего, работает не так,
// как задумано, 'info' - к сведению. Сохранять мешает только 'err'.
function geoWarnings(sel, customList, hadRegex) {
  var out = [], owner = {};
  GEO_CATALOG.forEach(function (c) {
    c.words.forEach(function (w) { if (!owner[geoLc(w)]) { owner[geoLc(w)] = c; } });
  });
  if (geoBuild(sel, customList).length === 0) {
    out.push({ kind: 'err', text: 'Фильтр пуст - сохранить нельзя.' });
  }
  if (!sel.RU) {
    out.push({ kind: 'important', text: 'Россия не выбрана - российская нода может выиграть замер по пингу.' });
  }
  customList.forEach(function (t) {
    if (/[\\^$*+?()[\]{}]/.test(t)) {
      out.push({ kind: 'warn', text: '«' + t + '» похоже на регулярное выражение. Символы ищутся буквально, так что правило, скорее всего, не сработает.' });
    } else if (/^[A-Za-z]{1,3}$/.test(t)) {
      var isRu = geoLc(t) === 'ru';
      out.push({ kind: 'warn', text: '«' + t + '» слишком короткое: совпадёт и там, где эти буквы стоят внутри слова' +
        (isRu ? ' (Brussels, Peru, Truckee).' + (sel.RU ? ' Для России уже есть RU- и RU_.' : '') : '.') });
    }
    var o = owner[geoLc(t)];
    if (o && sel[o.code]) {
      out.push({ kind: 'info', text: '«' + t + '» уже входит в страну «' + o.ru + '» - строку можно удалить.' });
    }
  });
  if (hadRegex) {
    out.push({ kind: 'info', text: 'Префикс (?i) убран: здесь это не регулярное выражение, регистр и так не важен, а с префиксом первое слово не находилось.' });
  }
  return out;
}
// GEO-LOGIC-END

var GEO_WARN_TAGS = { err: 'ОШИБКА', important: 'ВАЖНО', warn: 'ВНИМАНИЕ', info: 'ИНФО' };

// Панель фильтра нод: поиск по странам, две группы стран (обе раскрыты),
// свои слова с проверкой и итог относительно сохранённого. words - текущие
// слова, saved - сохранённые (для «+» и «исчезнут»); onChange(слова) зовётся
// при каждой правке пользователя (не при первой отрисовке).
function buildFilterPanel(words, saved, onChange) {
  var c = el('div', 'geo-panel');
  c.appendChild(el('p', 'hint', 'Ноды с выбранными словами в имени исключаются из групп подписок и спидтеста (регистр не важен). Россию лучше оставить исключённой.'));

  var savedSet = {};
  saved.forEach(function (t) { savedSet[geoLc(t)] = true; });
  var st = { sel: {}, loadedRegex: false };
  var boxes = {};
  var ready = false;

  var flash = el('p', 'msg-ok geo-flash');
  flash.hidden = true;
  c.appendChild(flash);

  // --- страны ---
  var searchLabel = el('label', null, 'Страны');
  searchLabel.setAttribute('for', 'geo_search');
  c.appendChild(searchLabel);
  var search = el('input', 'geo-search');
  search.type = 'text';
  search.id = 'geo_search';
  search.placeholder = 'Найти страну: Россия, Japan…';
  search.autocomplete = 'off';
  c.appendChild(search);

  function group(title, list) {
    var head = el('div', 'geo-group-title');
    var grid = el('div', 'geo-grid');
    list.forEach(function (country) {
      var lab = el('label', 'geo-country');
      var cb = el('input');
      cb.type = 'checkbox';
      cb.addEventListener('change', function () {
        if (cb.checked) { st.sel[country.code] = true; } else { delete st.sel[country.code]; }
        flash.hidden = true;
        update();
      });
      lab.appendChild(cb);
      lab.appendChild(el('span', 'geo-flag', country.flag));
      lab.appendChild(el('span', 'geo-name', country.ru));
      lab.appendChild(el('span', 'geo-code', country.code));
      grid.appendChild(lab);
      boxes[country.code] = { cb: cb, label: lab, country: country };
    });
    c.appendChild(head);
    c.appendChild(grid);
    return { title: title, head: head, grid: grid, list: list };
  }
  var groups = [
    group('Обычно исключают', GEO_CATALOG.filter(function (x) { return x.common; })),
    group('Другие страны', GEO_CATALOG.filter(function (x) { return !x.common; }))
  ];
  var noMatch = el('p', 'hint', 'Страна не найдена в списке - её можно добавить словом в поле ниже.');
  noMatch.hidden = true;
  c.appendChild(noMatch);

  search.addEventListener('input', function () {
    var q = geoLc(search.value.trim());
    var shown = 0;
    groups.forEach(function (g) {
      var inGroup = 0;
      g.list.forEach(function (country) {
        var hit = !q || geoLc(country.code).indexOf(q) >= 0 ||
          country.words.some(function (w) { return geoLc(w).indexOf(q) >= 0; });
        boxes[country.code].label.hidden = !hit;
        if (hit) { inGroup++; }
      });
      g.head.hidden = g.grid.hidden = inGroup === 0;
      shown += inGroup;
    });
    noMatch.hidden = shown > 0;
  });

  // --- свои слова и замечания ---
  var cols = el('div', 'geo-cols');
  var left = el('div');
  var taLabel = el('label', null, 'Свои слова - по одному на строку');
  taLabel.setAttribute('for', 'geo_custom');
  left.appendChild(taLabel);
  var customTa = el('textarea');
  customTa.id = 'geo_custom';
  customTa.rows = 7;
  customTa.setAttribute('aria-label', 'Свои слова фильтра');
  customTa.addEventListener('input', function () { flash.hidden = true; update(); });
  left.appendChild(customTa);
  left.appendChild(el('p', 'hint', 'Например: whitelist, Обход, RU- . Слово ищется как есть, без регулярных выражений.'));
  var right = el('div');
  right.appendChild(el('label', null, 'Проверка'));
  var warnBox = el('div');
  right.appendChild(warnBox);
  cols.appendChild(left);
  cols.appendChild(right);
  c.appendChild(cols);

  // --- итог ---
  var summary = el('div', 'geo-summary');
  var countLine = el('div');
  summary.appendChild(countLine);
  var chips = el('div', 'geo-chips');
  summary.appendChild(chips);
  var removedLine = el('div', 'geo-chips');
  summary.appendChild(removedLine);
  summary.appendChild(el('p', 'hint', '+ и пунктир - слово добавится, зачёркнутое - исчезнет по сравнению с сохранённым.'));
  var details = el('details');
  details.appendChild(el('summary', null, 'Строка фильтра: BLOCK в speedtest2.env, она же слова exclude-filter'));
  var pre = el('pre');
  details.appendChild(pre);
  summary.appendChild(details);
  c.appendChild(summary);

  function update() {
    var custom = geoCustomList(customTa.value);
    var tokens = geoBuild(st.sel, custom);

    Object.keys(boxes).forEach(function (code) {
      var b = boxes[code];
      b.cb.checked = !!st.sel[code];
      b.label.classList.toggle('on', !!st.sel[code]);
    });
    groups.forEach(function (g) {
      var n = g.list.filter(function (x) { return st.sel[x.code]; }).length;
      g.head.textContent = g.title + ' · выбрано ' + n + ' из ' + g.list.length;
    });

    while (warnBox.firstChild) { warnBox.removeChild(warnBox.firstChild); }
    var hadRegex = st.loadedRegex || /\(\?i\)/.test(customTa.value);
    var warns = geoWarnings(st.sel, custom, hadRegex);
    if (!warns.length) { warnBox.appendChild(el('p', 'geo-warn', 'Замечаний нет.')); }
    warns.forEach(function (w) {
      var row = el('div', 'geo-warn ' + w.kind);
      row.appendChild(el('span', 'geo-warn-tag', GEO_WARN_TAGS[w.kind]));
      row.appendChild(el('span', null, w.text));
      warnBox.appendChild(row);
    });

    countLine.textContent = 'Будут пропущены ноды, в имени которых есть (слов: ' + tokens.length + '):';
    while (chips.firstChild) { chips.removeChild(chips.firstChild); }
    var nowSet = {};
    tokens.forEach(function (t) {
      nowSet[geoLc(t)] = true;
      var isNew = !savedSet[geoLc(t)];
      chips.appendChild(el('span', 'geo-chip' + (isNew ? ' new' : ''), (isNew ? '+ ' : '') + t));
    });
    while (removedLine.firstChild) { removedLine.removeChild(removedLine.firstChild); }
    var removed = saved.filter(function (t) { return !nowSet[geoLc(t)]; });
    removedLine.hidden = removed.length === 0;
    if (removed.length) {
      removedLine.appendChild(el('span', 'hint', 'Исчезнут:'));
      removed.forEach(function (t) { removedLine.appendChild(el('span', 'geo-chip removed', t)); });
    }
    pre.textContent = "BLOCK='" + tokens.join('|') + "'";
    if (ready) { onChange(tokens); }
  }

  var p = geoParse(words.join('|'));
  st.sel = p.sel;
  st.loadedRegex = p.hadRegex;
  customTa.value = p.custom.join('\n');
  update();
  ready = true;
  return c;
}

function button(text, cls) {
  var b = el('button', cls || 'small', text);
  b.type = 'button';
  return b;
}

// Русское число с существительным: plural(3, 'подписка', 'подписки', 'подписок').
export function plural(n, one, few, many) {
  var m10 = n % 10, m100 = n % 100;
  var w = m10 === 1 && m100 !== 11 ? one : (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? few : many);
  return n + ' ' + w;
}

// Раскладка конструктора: слева список модулей (название, краткая
// сводка, пометка «изменён»), справа содержимое выбранного модуля.
// add(num, title) добавляет модуль на место по номеру и возвращает
// {body, summary(текст), changed(bool), select()}.
export function createLayout(activeNum) {
  var root = el('div', 'cx-layout');
  var nav = el('nav', 'cx-nav');
  nav.setAttribute('aria-label', 'Модули конфига');
  var pane = el('div', 'cx-pane');
  root.appendChild(nav); root.appendChild(pane);
  var items = [];   // {num, btn, panel}
  var active = activeNum;
  var positions = Object.create(null);
  var compactTitles = { 4: 'Домены', 5: 'Исключения', 6: 'Группы', 7: 'Правила' };

  function show() {
    items.forEach(function (it) {
      var on = it.num === active;
      it.panel.hidden = !on;
      it.btn.className = 'cx-nitem' + (on ? ' on' : '');
      it.btn.setAttribute('aria-current', on ? 'true' : 'false');
    });
  }

  function add(num, title, titleHost) {
    var btn = el('button', 'cx-nitem');
    btn.type = 'button';
    var text = el('span', 'cx-ntext');
    var ttl = el('span', 'cx-btitle', title);
    if (compactTitles[num]) {
      ttl.textContent = '';
      ttl.appendChild(el('span', 'cx-full-title', title));
      ttl.appendChild(el('span', 'cx-short-title', compactTitles[num]));
    }
    var sum = el('span', 'cx-bsum', '');
    text.appendChild(ttl); text.appendChild(sum);
    var chg = el('span', 'cx-bchg', 'изменён'); chg.hidden = true;
    btn.appendChild(text); btn.appendChild(chg);
    var panel = el('section', 'cx-panel');
    panel.setAttribute('aria-label', title);
    var heading = el('h2', null, title);
    (titleHost || panel).appendChild(heading);
    var body = el('div', 'cx-bbody');
    panel.appendChild(body);
    var it = { num: num, btn: btn, panel: panel };
    // место по номеру
    var at = 0;
    while (at < items.length && items[at].num < num) { at++; }
    items.splice(at, 0, it);
    nav.insertBefore(btn, nav.children[at] || null);
    pane.insertBefore(panel, pane.children[at] || null);
    function select() {
      if (active === num) { return; }
      var compact = window.matchMedia('(max-width: 940px)').matches;
      if (compact) { positions[active] = window.scrollY; }
      active = num;
      show();
      if (compact) {
        // При первом открытии оставляем видимым начало модуля под сеткой.
        var top = root.getBoundingClientRect().top + window.scrollY;
        var header = parseFloat(getComputedStyle(nav).top) || 0;
        var first = Math.min(window.scrollY, Math.max(0, top - header));
        window.scrollTo(0, positions[num] == null ? first : positions[num]);
      }
    }
    btn.addEventListener('click', select);
    show();
    return {
      body: body, heading: heading,
      summary: function (t) { sum.textContent = t; },
      changed: function (on) { chg.hidden = !on; },
      select: select
    };
  }

  return { root: root, add: add };
}

function clear(n) { while (n.firstChild) { n.removeChild(n.firstChild); } }

function errText(err) {
  return err && err.data && err.data.message ? err.data.message : (err && err.message ? err.message : String(err));
}

// Адрес подписки содержит ключ доступа - в списке только домен.
function hostOf(url) {
  var m = /^https?:\/\/([^\/?#]+)/.exec(url || '');
  return m ? m[1].replace(/^.*@/, '') : '...';
}

var CUSTOM_UA = '__custom__';

// Выбор User-Agent: готовые значения, «без заголовка» и свой вариант.
// getUrl (необязательно) - откуда взять адрес подписки: тогда рядом кнопка
// «Определить», которая просит роутер перебрать типичные клиентские UA
// (/api/constructor/detect-ua, config-tools/detect_ua.sh) и подставляет
// первый, под которым панель отдаёт clash YAML или список нод.
// hwidBox (необязательно) - флажок «HWID устройства» (hwidCheck): подбор
// отмечает его, если панель без данных устройства отдала заглушку, и
// проверка нод идёт с ними.
// extra (необязательно): noteHost - куда выводить итоги подбора (иначе в
// само поле), button - своя кнопка подбора вместо встроенной «Определить»,
// onDone(d) - после подбора (d - ответ detect-ua или null при сбое).
// wrap.detect() запускает подбор.
export function uaField(value, getUrl, hwidBox, extra) {
  var wrap = el('span', 'cx-ua');
  var sel = el('select');
  sel.setAttribute('aria-label', 'User-Agent');
  var opts = [['', 'без User-Agent']].concat(UA_PRESETS.map(function (u) { return [u, u]; })).concat([[CUSTOM_UA, 'другой...']]);
  opts.forEach(function (o) { var op = el('option', null, o[1]); op.value = o[0]; sel.appendChild(op); });
  var custom = el('input'); custom.type = 'text'; custom.placeholder = 'User-Agent';
  custom.setAttribute('aria-label', 'Свой User-Agent');
  function sync() { custom.hidden = sel.value !== CUSTOM_UA; }
  function set(v) {
    var known = opts.some(function (o) { return o[0] === v && o[0] !== CUSTOM_UA; });
    sel.value = known ? v : CUSTOM_UA;
    custom.value = known ? '' : v;
    sync();
  }
  sel.addEventListener('change', function () { sync(); if (!custom.hidden) { custom.focus(); } });
  set(value);
  wrap.appendChild(sel); wrap.appendChild(custom);
  wrap.value = function () { return sel.value === CUSTOM_UA ? custom.value.trim() : sel.value; };
  if (getUrl) { wrap.detect = addDetect(wrap, getUrl, set, hwidBox, extra || {}); }
  return wrap;
}

// Флажок «HWID устройства» подписки: панелям с лимитом устройств роутер
// отправляет x-hwid и данные устройства (одни на роутер), остальным - нет.
export function hwidCheck(checked) {
  var lab = el('label', 'cx-hwid');
  var box = el('input'); box.type = 'checkbox'; box.checked = !!checked;
  lab.title = 'Отправлять панели подписки HWID и данные устройства роутера. Нужно только провайдерам с лимитом устройств: ' +
    'без HWID они отдают заглушку вместо нод. «Определить» включает это само, когда нужно.';
  lab.appendChild(box); lab.appendChild(document.createTextNode(' Отправлять HWID устройства'));
  lab.box = box;
  return lab;
}

// Переключатель префикса провайдера в Zashboard (override.additional-prefix)
// с опциональным коротким тегом (если пусто - подставится имя подписки).
export function prefixField(initialPrefix, getFallbackName) {
  var wrap = el('div', 'cx-prefix');
  var lab = el('label', 'cx-hwid');
  var box = el('input'); box.type = 'checkbox'; box.checked = !!initialPrefix;
  lab.title = 'Добавлять префикс [тег] перед именем каждой ноды этой подписки в Zashboard.';
  lab.appendChild(box); lab.appendChild(document.createTextNode(' Префикс в Zashboard'));
  var tagIn = el('input', 'cx-prefix-input');
  tagIn.type = 'text'; tagIn.spellcheck = false; tagIn.maxLength = 24;
  tagIn.setAttribute('aria-label', 'Короткий тег префикса');
  var preview = el('span', 'cx-prefix-preview');
  var fallback = typeof getFallbackName === 'function' ? String(getFallbackName() || '').trim() : '';
  tagIn.value = initialPrefix && initialPrefix !== fallback ? initialPrefix : '';
  function sync() {
    var fb = typeof getFallbackName === 'function' ? String(getFallbackName() || '').trim() : '';
    tagIn.placeholder = fb ? ('тег, по умолч. ' + fb) : 'тег, напр. BL';
    tagIn.hidden = !box.checked;
    preview.hidden = !box.checked;
    if (box.checked) {
      var shown = tagIn.value.trim() || fb || 'провайдер';
      preview.textContent = '[' + shown + '] Нода';
    }
  }
  box.addEventListener('change', sync);
  tagIn.addEventListener('input', sync);
  wrap.appendChild(lab);
  wrap.appendChild(tagIn);
  wrap.appendChild(preview);
  wrap.box = box;
  wrap.input = tagIn;
  wrap.sync = sync;
  wrap.value = function (resolvedSubName) {
    if (!box.checked) { return ''; }
    var custom = tagIn.value.trim();
    if (custom) { return custom; }
    return String(resolvedSubName || (typeof getFallbackName === 'function' ? getFallbackName() : '') || '').trim();
  };
  sync();
  return wrap;
}

// Кнопка «Определить» и строки результата под полем UA. Запросы идут на
// роутер: сначала перебор User-Agent (до нескольких минут), потом проверка,
// отвечают ли ноды выбранным UA (подписка качается ещё раз, ноды проверяет
// временное ядро); кнопка занята, пока идёт то и другое. Адрес уходит телом
// POST - ключ доступа не попадает в строку запроса и журналы.
function addDetect(wrap, getUrl, setUa, hwidBox, opts) {
  var own = !opts.button;
  var btn = opts.button || button('Определить', 'small muted');
  var btnText = btn.textContent;
  btn.title = 'Проверить адрес под разными User-Agent, выбрать подходящий и проверить, отвечают ли ноды';
  var note = el('div', 'hint cx-ua-note');
  var probe = el('div', 'hint cx-ua-note');
  note.hidden = true; probe.hidden = true;
  var host = opts.noteHost || wrap;
  if (own) { wrap.appendChild(btn); }
  host.appendChild(note); host.appendChild(probe);
  var done = opts.onDone || function () {};

  function put(node, text, kind) {
    clear(node);
    node.className = 'hint cx-ua-note' + (kind ? ' ' + kind : '');
    node.hidden = !text;
    if (text) { node.appendChild(document.createTextNode(text)); }
  }
  function say(text, kind) { put(note, text, kind); put(probe, '', ''); }
  function triedList(tried) {
    var d = el('details');
    d.appendChild(el('summary', null, 'Что вернула панель'));
    tried.forEach(function (t) { d.appendChild(el('div', null, t.ua + ' - HTTP ' + t.http + ', ' + t.bytes + ' байт, ' + t.kind)); });
    note.appendChild(d);
  }
  function post(route, body) {
    return fetchJson(route, { method: 'POST', body: body, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }

  // Итог проверки нод: отвечают, сервер отклоняет Reality-клиента Mihomo или не отвечают.
  function verdict(r) {
    if (r.verdict === 'alive') {
      put(probe, 'Ноды отвечают: ' + r.alive + ' из ' + r.tested + (r.total > r.tested ? ' проверенных (в подписке ' + r.total + ')' : '') + '.', 'msg-ok-text');
    } else if (r.verdict === 'reality_rejected') {
      put(probe, 'Подписка загружается, но ноды не отвечают: сервер отклоняет подключение Mihomo по REALITY' +
        (r.mlkem === 'false' ? ' (Mihomo не отправляет X25519MLKEM768, а новые версии Xray его требуют)' : '') +
        '. Другой User-Agent или отпечаток этого не исправят: те же ноды у клиентов на Xray (например Happ) могут работать, а в Mihomo нет. См. раздел про REALITY в документации.', 'msg-err-text');
    } else {
      put(probe, 'Подписка загружается, но ни одна из ' + r.tested + ' нод не ответила (сервер недоступен или режется сетью). Проверка могла попасть на временный сбой: повторите позже.', 'msg-err-text');
    }
  }

  function run() {
    var url = (getUrl() || '').trim();
    if (!url) { say('Сначала введите адрес подписки.', 'msg-err-text'); return; }
    var found = null;
    btn.disabled = true; btn.textContent = 'Проверяю...';
    say('Перебираю User-Agent, это может занять до нескольких минут.', '');
    function current() { return !opts.active || opts.active(); }
    post('/api/constructor/detect-ua', url).then(function (d) {
      if (!current()) { return; }
      found = d;
      var tried = d.tried || [];
      if (!d.ua) {
        if (d.reason === 'unreachable') {
          say('Адрес не открылся: проверьте ссылку и доступ роутера в интернет.', 'msg-err-text');
        } else {
          say('Ни один из ' + tried.length + ' User-Agent не дал подходящий формат. Проверьте ссылку или выберите User-Agent вручную.', 'msg-err-text');
          if (tried.length) { triedList(tried); }
        }
        return null;
      }
      setUa(d.ua);
      // Подбор только включает HWID, когда панель его требует; отметку,
      // поставленную вручную, не снимает.
      if (hwidBox && d.hwid && !hwidBox.box.checked) {
        hwidBox.box.checked = true;
        if (opts.onAutoHwid) { opts.onAutoHwid(); }
      }
      var hw = d.hwid ? ' Панель требует HWID устройства - включён.' : '';
      say((d.quality === 'short'
        ? 'Выбран ' + d.ua + ': панель отдаёт только укороченный YAML, после применения сверьте набор нод.'
        : 'Выбран ' + d.ua + ': ' + d.kind + '.') + hw, d.quality === 'short' ? '' : 'msg-ok-text');
      put(probe, 'Проверяю, отвечают ли ноды...', '');
      // Сбой самой проверки нод не отменяет найденный User-Agent.
      var withHwid = d.hwid || (hwidBox && hwidBox.box.checked);
      return post('/api/constructor/probe-nodes', url + '\n' + d.ua + (withHwid ? '\nhwid' : '')).then(verdict, function (err) {
        put(probe, 'Проверить, отвечают ли ноды, не удалось: ' + errText(err), '');
      });
    }, function (err) {
      say('Не удалось определить: ' + errText(err), 'msg-err-text');
    }).then(function () {
      btn.disabled = false;
      if (own) { btn.textContent = btnText; }
      if (current()) { done(found); }
    });
  }
  if (own) { btn.addEventListener('click', run); }
  return run;
}

// ----- устройство для панелей подписок с лимитом устройств (HWID) -----
// /api/constructor/device (stats_constructor.sh, данные - sub-device.env,
// config-tools/detect_ua.sh). Отправляется только подпискам с флажком
// «HWID устройства». Пресеты - готовые ОС/версия/модель; правка поля
// переключает выбор на «Свой». Сохранение применяет config.yaml сразу,
// отдельно от «Проверить и применить» конструктора.
export var DEVICE_PRESETS = [
  { id: 'a55', label: 'Galaxy A55', os: 'Android', os_ver: '15', model: 'SM-A556B' },
  { id: 's24', label: 'Galaxy S24', os: 'Android', os_ver: '15', model: 'SM-S921B' },
  { id: 'px8', label: 'Pixel 8', os: 'Android', os_ver: '15', model: 'Pixel 8' },
  { id: 'rn13', label: 'Redmi Note 13', os: 'Android', os_ver: '14', model: 'Redmi Note 13' },
  { id: 'ip15', label: 'iPhone 15', os: 'iOS', os_ver: '18.3', model: 'iPhone 15' },
  { id: 'mac', label: 'Mac', os: 'macOS', os_ver: '15.3', model: 'Mac' }
];
var DEVICE_FIELDS = [['os', 'ОС'], ['os_ver', 'Версия ОС'], ['model', 'Модель']];
// Как в Remnawave: иначе панель молча игнорирует заголовок.
var HWID_RE = /^[A-Za-z0-9=-]{10,64}$/;
var DEVICE_TEXT_RE = /^[^"\\\u0000-\u001f\u007f]{1,64}$/;
var HWID_HINT = 'Создаётся один раз и у каждого роутера свой. Новый HWID провайдер считает новым устройством: займётся ещё один слот лимита.';

function deviceErrText(err) {
  var d = err && err.data ? err.data : {};
  if (d.error === 'check_failed') { return 'конфиг с новыми данными не прошёл проверку mihomo -t, ничего не изменено.'; }
  if (d.error === 'restart_failed') { return 'ядро не поднялось с новым конфигом' + (d.rolled_back ? ', возвращён прежний конфиг.' : ', проверьте по SSH.'); }
  return errText(err);
}

function devicePresetOf(v) {
  var hit = DEVICE_PRESETS.filter(function (p) { return p.os === v.os && p.os_ver === v.os_ver && p.model === v.model; })[0];
  return hit ? hit.id : 'own';
}

// host - тело модуля. opts: summary(текст) - сводка в списке модулей;
// canSave() - текст, почему сохранять нельзя (несохранённые правки
// конструктора), или пусто; saved(ответ) - после успешного сохранения.
export function buildDevice(host, opts) {
  opts = opts || {};
  var c = el('div', 'device-body');
  host.appendChild(c);
  c.appendChild(el('p', 'hint', 'Роутер отправляет идентификатор только подпискам с флажком «HWID устройства».'));
  var status = el('span', 'device-status mon-pill mon-pill-ok', 'Загружаю...');
  if (opts.heading) { opts.heading.className = 'device-head'; opts.heading.appendChild(status); }
  else { c.appendChild(status); }
  var profile = el('div', 'device-profile');
  var fields = el('div', 'device-fields');
  profile.appendChild(fields);
  c.appendChild(profile);

  var gChips = el('div', 'device-group');
  gChips.appendChild(el('span', 'device-label', 'Представляться как'));
  var chips = el('div', 'device-chips');
  chips.setAttribute('role', 'group');
  chips.setAttribute('aria-label', 'Пресет устройства');
  gChips.appendChild(chips);
  fields.appendChild(gChips);

  var gFields = el('div', 'device-group');
  var grid = el('div', 'device-grid');
  var inputs = {};
  DEVICE_FIELDS.forEach(function (f) {
    var wrap = el('div', 'device-field');
    var label = el('label', null, f[1]);
    label.setAttribute('for', 'device_' + f[0]);
    wrap.appendChild(label);
    var input = el('input'); input.type = 'text'; input.id = 'device_' + f[0]; input.maxLength = 64;
    input.addEventListener('input', function () { picked = 'own'; drawChips(); drawPreview(); syncDeviceSave(); });
    wrap.appendChild(input);
    inputs[f[0]] = input;
    grid.appendChild(wrap);
  });
  gFields.appendChild(grid);
  gFields.appendChild(el('p', 'hint', 'Если изменить поле вручную, выберется профиль «Свой».'));
  fields.appendChild(gFields);

  var preview = el('div', 'device-preview');
  profile.appendChild(preview);

  var gHw = el('div', 'device-group device-ident');
  var hwLabel = el('label', null, 'HWID');
  hwLabel.setAttribute('for', 'device_hwid');
  gHw.appendChild(hwLabel);
  var hwRow = el('div', 'device-hwid-row');
  var hwVal = el('code', 'device-hwid');
  var hwInput = el('input'); hwInput.type = 'text'; hwInput.maxLength = 64; hwInput.id = 'device_hwid';
  hwInput.className = 'device-hwid-input'; hwInput.hidden = true;
  var manual = button('Ввести вручную', 'submit secondary');
  var regen = button('Сгенерировать новый', 'submit secondary');
  hwRow.appendChild(hwVal); hwRow.appendChild(hwInput); hwRow.appendChild(manual); hwRow.appendChild(regen);
  gHw.appendChild(hwRow);
  var hwHint = el('p', 'hint', HWID_HINT);
  gHw.appendChild(hwHint);
  c.appendChild(gHw);

  var save = button('Сохранить устройство', 'submit');
  var cancel = button('Отменить', 'submit secondary');
  var row = el('div', 'btn-row');
  row.appendChild(save); row.appendChild(cancel);
  c.appendChild(row);
  var msg = el('p', 'hint');
  msg.hidden = true;
  c.appendChild(msg);

  var alive = viewGuard();
  var loaded = {}, subs = [], picked = 'own', manualOn = false, isBusy = false, isLoaded = false;

  function cur() { return { os: inputs.os.value.trim(), os_ver: inputs.os_ver.value.trim(), model: inputs.model.value.trim() }; }
  function isDeviceDirty() {
    var v = cur();
    if (v.os !== (loaded.os || '') || v.os_ver !== (loaded.os_ver || '') || v.model !== (loaded.model || '')) {
      return true;
    }
    if (manualOn && hwInput.value.trim() !== (loaded.hwid || '')) {
      return true;
    }
    return false;
  }
  function syncDeviceSave() {
    var dirty = isLoaded && isDeviceDirty();
    save.disabled = isBusy || !dirty;
    cancel.disabled = isBusy || !dirty;
  }
  hwInput.addEventListener('input', syncDeviceSave);
  function drawChips() {
    clear(chips);
    DEVICE_PRESETS.concat([{ id: 'own', label: 'Свой' }]).forEach(function (p) {
      var b = button(p.label, 'device-chip' + (p.id === picked ? ' on' : ''));
      b.setAttribute('aria-pressed', p.id === picked ? 'true' : 'false');
      b.addEventListener('click', function () {
        picked = p.id;
        if (p.id !== 'own') { inputs.os.value = p.os; inputs.os_ver.value = p.os_ver; inputs.model.value = p.model; }
        else { inputs.model.focus(); }
        drawChips(); drawPreview(); syncDeviceSave();
      });
      chips.appendChild(b);
    });
  }
  function line(name, value) {
    var d = el('div', 'device-preview-line');
    d.appendChild(el('span', null, name));
    d.appendChild(el('b', null, value || '-'));
    return d;
  }
  function drawPreview() {
    clear(preview);
    var v = cur();
    preview.appendChild(el('div', 'device-preview-title', 'Что увидит провайдер'));
    preview.appendChild(line('ОС', v.os));
    preview.appendChild(line('Версия ОС', v.os_ver));
    preview.appendChild(line('Модель', v.model));
    preview.appendChild(el('div', 'hint', 'Приложение зависит от User-Agent в настройках подписки.'));
  }
  function setManual(on) {
    manualOn = on;
    hwInput.hidden = !on; hwVal.hidden = on;
    manual.textContent = on ? 'Не вводить' : 'Ввести вручную';
    if (on) { hwInput.value = loaded.hwid || ''; hwInput.focus(); }
    hwHint.textContent = on
      ? 'Свой HWID: 10-64 символа - латиница, цифры, «=» и «-». Пригодится, чтобы вернуть прежний HWID после переустановки, не занимая новый слот.'
      : HWID_HINT;
    syncDeviceSave();
  }
  function say(text, kind) { msg.hidden = !text; msg.className = kind || 'hint'; msg.textContent = text; }
  function show(d) {
    loaded = d;
    isLoaded = true;
    subs = d.subs || [];
    hwVal.textContent = d.hwid || 'ещё не создан - появится, когда подписке понадобится';
    regen.hidden = !d.hwid;
    inputs.os.value = d.os || ''; inputs.os_ver.value = d.os_ver || ''; inputs.model.value = d.model || '';
    picked = devicePresetOf(cur());
    setManual(false);
    drawChips(); drawPreview();
    syncDeviceSave();
    status.className = 'device-status mon-pill mon-pill-ok';
    status.textContent = subs.length
      ? 'HWID сейчас получают подписки: ' + subs.join(', ') + '.'
      : 'HWID не используется';
    if (opts.summary) { opts.summary(subs.length ? plural(subs.length, 'подписка', 'подписки', 'подписок') : 'не используется'); }
  }
  function busy(on) {
    isBusy = !!on;
    [manual, regen].forEach(function (b) { b.disabled = isBusy; });
    syncDeviceSave();
  }
  function load() {
    return fetchJson('/api/constructor/device').then(function (d) { if (alive()) { show(d); } })['catch'](function (err) {
      if (alive()) { status.className = 'device-status mon-pill mon-pill-err'; status.textContent = 'Не удалось загрузить данные устройства: ' + deviceErrText(err); }
    });
  }
  function send(hwMode) {
    var v = cur();
    var bad = DEVICE_FIELDS.filter(function (f) { return !DEVICE_TEXT_RE.test(v[f[0]]); })[0];
    if (bad) { say(bad[1] + ': от 1 до 64 символов, без кавычек и обратной косой черты.', 'msg-err'); inputs[bad[0]].focus(); return; }
    var hwLine = '';
    if (hwMode === 'reset') { hwLine = 'reset'; }
    if (hwMode === 'manual') {
      var h = hwInput.value.trim();
      if (!HWID_RE.test(h)) { say('HWID: 10-64 символа - латиница, цифры, «=» и «-», без пробелов. Иначе панель его не примет.', 'msg-err'); hwInput.focus(); return; }
      if (h !== loaded.hwid) { hwLine = 'set:' + h; }
    }
    var block = opts.canSave ? opts.canSave() : '';
    if (block && subs.length) { say(block, 'msg-err'); return; }
    var applyNote = subs.length ? 'Данные обновятся в конфиге у подписок: ' + subs.join(', ') + '. Конфиг будет проверен, ядро mihomo перезапустится.' : '';
    var hwNote = hwLine ? 'Провайдеры увидят новое устройство и займут ещё один слот лимита; старое можно удалить у провайдера. ' : '';
    if ((hwNote || applyNote) && !window.confirm((hwNote + applyNote + ' Продолжить?').trim())) { return; }
    busy(true);
    say(applyNote ? 'Применяю конфиг...' : 'Сохраняю...');
    var body = [v.os, v.os_ver, v.model, hwLine].join('\n');
    fetchJson('/api/constructor/device', { method: 'POST', body: body, headers: { 'Content-Type': 'text/plain; charset=utf-8' } }).then(function (r) {
      if (!alive()) { return; }
      var text = r.applied === false || r.unchanged ? 'Устройство сохранено.'
        : (r.restarted ? 'Устройство сохранено: конфиг применён, ядро перезапущено.' : 'Устройство сохранено: конфиг записан, перезапустите ядро вручную.');
      say(text, 'msg-ok');
      if (opts.saved) { opts.saved(r, text); }
      return load();
    }, function (err) {
      if (alive()) { say('Не удалось сохранить: ' + deviceErrText(err), 'msg-err'); }
    }).then(function () { busy(false); });
  }
  save.addEventListener('click', function () { if (!save.disabled) { send(manualOn ? 'manual' : ''); } });
  regen.addEventListener('click', function () { send('reset'); });
  manual.addEventListener('click', function () { setManual(!manualOn); });
  cancel.addEventListener('click', function () { say(''); show(loaded); });
  drawChips(); drawPreview(); syncDeviceSave();
  load();
  return c;
}

// ctx: {layout, mods, model, savedWords, edit(fn, onError), msg(text, kind), redraw(), changed()}.
// Возвращает {cards, blocks, render, markChanged}: блоки созданы один раз,
// render() перерисовывает содержимое и сводки, markChanged(ch) - пометки
// «изменён» ({subs, proxies, filter}).
export function createModuleCards(ctx) {
  var mods = ctx.mods, model = ctx.model;

  // ----- подписки -----
  var subTitle = el('div');
  var subsBlk = ctx.layout.add(1, 'Подписки', subTitle), subsCard = subsBlk.body;
  var addSubBtn = button('+ Новая подписка', 'submit');
  addSubBtn.setAttribute('aria-haspopup', 'dialog');
  addSubBtn.addEventListener('click', function () { subDialog(null); });
  var intro = el('div', 'cx-sub-intro');
  subTitle.appendChild(el('p', 'hint', 'В списке виден только домен. Ключ подписки скрыт.'));
  intro.appendChild(subTitle);
  intro.appendChild(addSubBtn);
  subsCard.appendChild(intro);
  var subsHost = el('div', 'cx-subs');
  subsCard.appendChild(subsHost);

  function subRow(s) {
    var r = el('div', 'xk-row cx-row cx-sub-row' + (s.removed ? ' cx-sub-removed' : ''));
    // Имя правится прямо в строке, как у нод в «Прокси»: «Сохранить имя»
    // появляется, только когда имя изменено (Enter - сохранить, Esc - вернуть).
    // Адрес и User-Agent - по кнопке «Изменить».
    var nm = el('input', 'cx-name'); nm.type = 'text'; nm.value = s.name; nm.spellcheck = false;
    nm.disabled = s.removed;
    nm.setAttribute('aria-label', 'Имя подписки ' + s.name);
    var save = button('Сохранить имя', 'small'); save.hidden = true;
    nm.addEventListener('input', function () { save.hidden = nm.value.trim() === s.name; });
    nm.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !save.hidden) { e.preventDefault(); save.click(); }
      if (e.key === 'Escape') { nm.value = s.name; save.hidden = true; }
    });
    save.addEventListener('click', function () { ctx.edit(function () { mods.editSub(s.name, { name: nm.value }); }); });
    var names = el('div', 'btn-row');
    names.appendChild(nm); names.appendChild(save);
    r.appendChild(names);
    r.appendChild(el('span', null, hostOf(s.url)));
    r.appendChild(el('span', null, (s.ua || 'Без User-Agent') + (s.hwid ? ' · HWID' : '') + (s.prefix ? ' · [' + s.prefix + ']' : '')));
    var actions = el('div', 'btn-row cx-sub-actions');
    r.appendChild(actions);
    // Убранная подписка остаётся в списке красной до применения, как нода
    // в «Прокси»: её можно вернуть, но не править.
    if (s.removed) {
      actions.appendChild(el('span', 'cx-sub-removed-note', 'Убрана'));
    } else {
      var ed = button('Изменить', 'small muted');
      ed.addEventListener('click', function () { subDialog(s); });
      actions.appendChild(ed);
    }
    var rm = button(s.removed ? 'Вернуть' : 'Убрать', 'small muted');
    rm.setAttribute('aria-label', (s.removed ? 'Вернуть ' : 'Убрать ') + s.name);
    rm.addEventListener('click', function () { ctx.edit(function () { if (s.removed) { mods.restoreSub(s.name); } else { mods.removeSub(s.name); } }); });
    actions.appendChild(rm);
    return r;
  }

  function renderSubs() {
    clear(subsHost);
    var list = mods.subRows();
    if (!list.length) { subsHost.appendChild(el('div', 'xk-empty', 'Подписок нет.')); return; }
    var head = el('div', 'cx-sub-row cx-sub-labels');
    ['Имя', 'Домен', 'User-Agent'].forEach(function (t) { head.appendChild(el('span', null, t)); });
    subsHost.appendChild(head);
    list.forEach(function (s) { subsHost.appendChild(subRow(s)); });
  }

  function subDialog(s) {
    var dialog = el('dialog', 'xk-dialog cx-sub-dialog');
    dialog.setAttribute('aria-labelledby', 'cx-sub-title');
    var head = el('div', 'cx-sub-head');
    var title = el('h2', null, s ? 'Изменить подписку' : 'Новая подписка');
    title.id = 'cx-sub-title';
    var close = button('×', 'small');
    close.setAttribute('aria-label', 'Закрыть');
    head.appendChild(title); head.appendChild(close);
    dialog.appendChild(head);
    var body = el('div', 'cx-sub-form');
    var url = el('input'); url.type = 'text'; url.value = s ? s.url : ''; url.placeholder = 'https://...';
    url.autocomplete = 'off'; url.spellcheck = false;
    url.setAttribute('aria-label', s ? 'Адрес подписки' : 'Адрес новой подписки');
    var name = el('input'); name.type = 'text'; name.value = s ? s.name : ''; name.placeholder = s ? '' : 'Необязательно';
    name.setAttribute('aria-label', 'Имя подписки');
    var hw = hwidCheck(s && s.hwid);
    var pref = prefixField(s ? s.prefix : '', function () { return name.value.trim(); });
    name.addEventListener('input', pref.sync);
    var main = button(s ? 'Сохранить' : 'Определить', 'submit');
    var skip = button('Добавить без проверки', 'small muted cx-sub-skip');
    var cancel = button('Отмена', 'submit secondary');
    var notes = el('div', 'cx-sub-notes');
    notes.setAttribute('aria-live', 'polite');
    var error = el('div', 'msg-err-text');
    error.setAttribute('role', 'alert');
    var detected = false;
    var autoHwid = false;
    hw.box.addEventListener('change', function () { autoHwid = false; });
    function stage(ready) {
      detected = ready;
      main.textContent = ready ? 'Добавить подписку' : 'Определить';
      skip.hidden = ready;
    }
    // Пока роутер подбирает UA, ответ относится только к исходному адресу.
    var detect = s ? button('Определить', 'small') : main;
    var ua = uaField(s ? s.ua : UA_PRESETS[0], function () { return url.value; }, hw, {
      button: detect, noteHost: notes,
      active: function () { return dialog.open && dialog.isConnected; },
      onAutoHwid: function () { autoHwid = true; },
      onDone: function () {
        url.readOnly = false;
        if (s) { detect.textContent = 'Определить'; syncSubSave(); } else { main.disabled = false; stage(true); }
      }
    });
    function subSnap() {
      return JSON.stringify([url.value, name.value, ua.value(), hw.box.checked, pref.box.checked, pref.input.value]);
    }
    var savedSub = s ? subSnap() : '';
    function syncSubSave() {
      if (s) { main.disabled = detect.disabled || subSnap() === savedSub; }
    }
    function check() {
      error.textContent = '';
      ua.detect();
      url.readOnly = detect.disabled;
      if (s) { syncSubSave(); } else { main.disabled = detect.disabled; }
    }
    function save() {
      if (s && main.disabled) { return; }
      ctx.edit(function () {
        if (s) {
          mods.editSub(s.name, { url: url.value, name: name.value, ua: ua.value(), hwid: hw.box.checked, prefix: pref.value(name.value.trim()) });
        } else {
          var prefix = pref.box.checked ? (pref.input.value.trim() || true) : '';
          mods.addSub(url.value, ua.value(), name.value, hw.box.checked, prefix);
        }
        dialog.close();
      }, function (message) { error.textContent = message; });
    }
    main.addEventListener('click', function () { if (s || detected) { save(); } else { check(); } });
    if (s) {
      detect.addEventListener('click', check);
      body.addEventListener('input', syncSubSave);
      body.addEventListener('change', syncSubSave);
      syncSubSave();
    } else { skip.addEventListener('click', save); }
    url.addEventListener('input', function () {
      if (!s) { stage(false); }
      // Подбор для прежнего провайдера не даёт согласия передать HWID другому.
      if (autoHwid) { hw.box.checked = false; autoHwid = false; }
      error.textContent = '';
      Array.prototype.forEach.call(notes.children, function (n) { n.hidden = true; });
    });
    url.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); main.click(); } });
    function field(label, input) {
      var box = el('div', 'cx-sub-field');
      var caption = el('label', null, label);
      var control = input === ua ? ua.firstChild : input;
      control.id = input === ua ? 'cx-sub-ua' : (input === url ? 'cx-sub-url' : 'cx-sub-name');
      caption.htmlFor = control.id;
      box.appendChild(caption); box.appendChild(input);
      return box;
    }
    body.appendChild(field('Ссылка на подписку', url));
    var pair = el('div', 'cx-sub-pair');
    pair.appendChild(field('Имя', name)); pair.appendChild(field('User-Agent', ua));
    body.appendChild(pair);
    var flags = el('div', 'cx-sub-flags');
    flags.appendChild(hw); flags.appendChild(pref);
    body.appendChild(flags); body.appendChild(notes); body.appendChild(error);
    dialog.appendChild(body);
    var acts = el('div', 'btn-row cx-sub-footer');
    acts.appendChild(s ? detect : skip); acts.appendChild(cancel); acts.appendChild(main);
    dialog.appendChild(acts);
    close.addEventListener('click', function () { dialog.close(); });
    cancel.addEventListener('click', function () { dialog.close(); });
    dialog.addEventListener('close', function () { subsCard.removeChild(dialog); });
    subsCard.appendChild(dialog);
    dialog.showModal();
    url.focus();
  }

  // ----- прокси (ноды, добавленные вручную, не из подписок) -----
  var proxBlk = ctx.layout.add(2, 'Прокси'), proxCard = proxBlk.body;
  proxCard.appendChild(el('p', 'hint', 'Ноды, добавленные вручную (Hysteria2, VLESS, Trojan, Shadowsocks, VMess, TrustTunnel, WG/AWG). Пароли и ключи скрыты; провайдер сохраняется сразу.'));
  var proxHost = el('div');
  proxCard.appendChild(proxHost);

  // Вставленный текст: ссылки по одной в строке или YAML нод. Возвращает
  // {added, errs, rest, renamed}: сколько нод добавлено, ошибки по строкам,
  // строки, которые не добавились (остаются в поле для правки), и ноды, чьё
  // имя было занято и изменилось ("hy2 → hy2 nl.example").
  function addPasted(text) {
    var t = String(text || '');
    if (!t.trim()) { throw new Error('Вставьте ссылку на ноду (hy2://, vless://, trojan://, ss://, vmess://, tt://) или YAML'); }
    if (/^\s*-\s/m.test(t) || /^\s*name:/m.test(t)) {
      var orig = proxiesFromYaml(t).map(function (p) { return p.name; });
      var got = mods.addProxyYaml(t);
      var ren = [];
      got.forEach(function (n, i) { if (n !== orig[i]) { ren.push(orig[i] + ' → ' + n); } });
      return { added: got.length, errs: [], rest: [], renamed: ren, names: got };
    }
    var res = { added: 0, errs: [], rest: [], renamed: [], names: [] };
    t.split(/\r?\n/).forEach(function (l, i) {
      var line = l.trim();
      if (!line) { return; }
      try {
        var want = linkToProxy(line).name;
        var got2 = mods.addProxyLink(line);
        res.added++;
        res.names.push(got2);
        if (got2 !== want) { res.renamed.push(want + ' → ' + got2); }
      } catch (e) { res.errs.push('строка ' + (i + 1) + ': ' + e.message); res.rest.push(line); }
    });
    return res;
  }

  var proxDraft = '';

  // ----- провайдеры своих нод (подписи в статистике) -----
  // В config.yaml провайдера у нод из proxies: нет: по умолчанию он берётся из
  // имени (до первого "_"), ручное имя хранится отдельно (node_providers.json)
  // и сохраняется сразу, без «Применить» - конфиг оно не меняет.
  var provManual = {};
  var provSel = {};
  var provDraft = '';
  fetchJson('/api/node-providers').then(function (r) {
    provManual = (r && r.manual) || {};
    if (!editingProxy) { renderProxies(); }
  }, function () {});
  function provGuess(name) {
    var i = name.indexOf('_');
    return i > 0 ? name.slice(0, i).trim() || 'Без провайдера' : 'Без провайдера';
  }
  function saveProviders(names, provider, note) {
    names = names.filter(function (n) { return n; });
    if (!names.length) { return Promise.resolve(); }
    return fetchJson('/api/node-providers', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ names: names, provider: provider })
    }).then(function (r) {
      provManual = (r && r.manual) || {};
      renderProxies();
      if (note) { ctx.msg(note, 'ok'); }
    }, function (e) { ctx.msg('Провайдер не сохранён: ' + errText(e), 'err'); });
  }

  var editingProxy = null;

  function proxyEditor(p) {
    var r = el('div', 'xk-row cx-row cx-proxy-editor');
    var opts = mods.proxyOptions(p.name);
    var mtu, mtuRemove, keepOn, keep, transport, fingerprint;
    r.appendChild(el('div', 'geo-group-title', 'Изменение ноды ' + p.name));
    r.appendChild(el('p', 'hint', 'Обычная форма меняет только перечисленные поля и сохраняет остальной YAML. Расширенный редактор принимает одну запись с прежними name и type. «Готово» меняет черновик, применение конфига остаётся общим.'));
    var activeTab = 'simple';
    var tabs = el('div', 'xk-mode cx-proxy-tabs');
    var simpleTab = button('Обычные поля'), yamlTab = button('Расширенный YAML');
    simpleTab.setAttribute('aria-pressed', 'true'); yamlTab.setAttribute('aria-pressed', 'false');
    tabs.appendChild(simpleTab); tabs.appendChild(yamlTab); r.appendChild(tabs);
    var simpleStart = r.children.length;

    if (p.type === 'wireguard') {
      r.appendChild(el('label', null, 'MTU'));
      mtu = el('input'); mtu.type = 'number'; mtu.value = opts.mtu.value;
      mtu.disabled = !opts.mtu.supported;
      mtu.setAttribute('aria-label', 'MTU ноды ' + p.name);
      r.appendChild(mtu);
      var mtuDelete = el('label', 'cx-hwid');
      mtuRemove = el('input'); mtuRemove.type = 'checkbox';
      mtuRemove.disabled = !opts.mtu.present || !opts.mtu.supported;
      mtuRemove.setAttribute('aria-label', 'Удалить поле MTU');
      mtuRemove.addEventListener('change', function () { mtu.disabled = mtuRemove.checked || !opts.mtu.supported; });
      mtuDelete.appendChild(mtuRemove);
      mtuDelete.appendChild(document.createTextNode(' Удалить поле, использовать значение Mihomo по умолчанию'));
      r.appendChild(mtuDelete);
      var mtuSaved = button('Как в сохранённом конфиге', 'small muted');
      mtuSaved.setAttribute('aria-label', 'Вернуть сохранённый MTU');
      mtuSaved.addEventListener('click', function () {
        mtu.value = opts.mtu.value; mtuRemove.checked = false; mtu.disabled = !opts.mtu.supported;
      });
      r.appendChild(mtuSaved);
      r.appendChild(el('p', 'hint', opts.mtu.supported
        ? 'Целое число ' + (opts.ipv6 ? '1280' : '576') + '-65535' + (opts.ipv6 ? ': у ноды есть локальный IPv6.' : '.') + ' Пустое поле не означает удаление.'
        : 'Поле MTU имеет сложную структуру. Обычная форма его не меняет.'));

      var keepLabel = el('label', 'cx-hwid');
      keepOn = el('input'); keepOn.type = 'checkbox';
      keepOn.checked = opts.keepalive.present && opts.keepalive.value !== '0';
      keepOn.disabled = !opts.keepalive.supported;
      keepOn.setAttribute('aria-label', 'Включить Persistent Keepalive');
      keepLabel.appendChild(keepOn);
      keepLabel.appendChild(document.createTextNode(' Persistent Keepalive'));
      r.appendChild(keepLabel);
      keep = el('input'); keep.type = 'number';
      keep.value = keepOn.checked ? opts.keepalive.value : '';
      keep.disabled = !keepOn.checked || !opts.keepalive.supported;
      keep.setAttribute('aria-label', 'Keepalive ноды ' + p.name);
      keepOn.addEventListener('change', function () { keep.disabled = !keepOn.checked || !opts.keepalive.supported; });
      r.appendChild(keep);
      var keepSaved = button('Как в сохранённом конфиге', 'small muted');
      keepSaved.setAttribute('aria-label', 'Вернуть сохранённый Keepalive');
      keepSaved.addEventListener('click', function () {
        keepOn.checked = opts.keepalive.present && opts.keepalive.value !== '0';
        keep.value = keepOn.checked ? opts.keepalive.value : '';
        keep.disabled = !keepOn.checked || !opts.keepalive.supported;
      });
      r.appendChild(keepSaved);
      r.appendChild(el('p', 'hint', opts.keepalive.supported
        ? 'Интервал 1-65535 секунд. Выключение удаляет поле; сохранённый 0 без изменений остаётся как есть.'
        : 'Поле persistent-keepalive имеет сложную структуру. Обычная форма его не меняет.'));
    } else if (p.type === 'trusttunnel') {
      r.appendChild(el('label', null, 'Транспорт'));
      transport = el('select');
      transport.disabled = !opts.quic.supported;
      transport.setAttribute('aria-label', 'Транспорт TrustTunnel');
      [['h2', 'HTTP/2'], ['h3', 'QUIC (HTTP/3)']].forEach(function (item) {
        var option = el('option', null, item[1]); option.value = item[0]; transport.appendChild(option);
      });
      transport.value = opts.quic.value ? 'h3' : 'h2';
      r.appendChild(transport);

      r.appendChild(el('label', null, 'Client Fingerprint'));
      fingerprint = el('select');
      fingerprint.setAttribute('aria-label', 'Client Fingerprint');
      function option(value, text) { var item = el('option', null, text); item.value = value; fingerprint.appendChild(item); }
      option('__saved__', 'Как в сохранённом конфиге');
      option('__absent__', 'Не задан');
      var presets = ['chrome', 'firefox', 'safari', 'ios', 'android', 'edge', 'random', 'randomized'];
      presets.forEach(function (value) { option(value, value); });
      if (opts.fingerprint.present && opts.fingerprint.supported && presets.indexOf(opts.fingerprint.value) < 0) {
        option('__custom__', 'Пользовательский: ' + opts.fingerprint.value);
      }
      if (!opts.fingerprint.present) { fingerprint.value = '__absent__'; }
      else if (opts.fingerprint.supported && presets.indexOf(opts.fingerprint.value) >= 0) { fingerprint.value = opts.fingerprint.value; }
      else if (opts.fingerprint.supported) { fingerprint.value = '__custom__'; }
      else { fingerprint.value = '__saved__'; }
      function fingerprintState() {
        fingerprint.disabled = transport.value === 'h3' || !opts.fingerprint.supported;
      }
      transport.addEventListener('change', fingerprintState);
      fingerprintState();
      r.appendChild(fingerprint);
      r.appendChild(el('p', 'hint', 'В Mihomo 1.19.32 fingerprint используется для HTTP/2 и не применяется к QUIC. При переходе на QUIC сохранённый профиль остаётся в YAML. ALPN форма не меняет: для HTTP/2 нужен h2, для QUIC - h3.'));
    }

    var simpleNodes = Array.prototype.slice.call(r.children, simpleStart);
    var yamlHint = el('p', 'hint', 'Одна блочная запись, name первым ключом. Разрешены вложенные блоки, однострочные flow-коллекции и скаляры |/>. Anchors, aliases, теги, директивы и повторы ключей не поддерживаются.');
    yamlHint.hidden = true; r.appendChild(yamlHint);
    var yaml = el('textarea', 'xk-text cx-proxy-yaml');
    yaml.rows = 18; yaml.spellcheck = false; yaml.hidden = true;
    yaml.value = mods.getProxyYaml(p.name);
    yaml.setAttribute('aria-label', 'YAML ноды ' + p.name);
    r.appendChild(yaml);
    function showTab(advanced) {
      activeTab = advanced ? 'yaml' : 'simple';
      simpleNodes.forEach(function (node) { node.hidden = advanced; });
      yamlHint.hidden = !advanced; yaml.hidden = !advanced;
      simpleTab.setAttribute('aria-pressed', advanced ? 'false' : 'true');
      yamlTab.setAttribute('aria-pressed', advanced ? 'true' : 'false');
    }
    simpleTab.addEventListener('click', function () { showTab(false); });
    yamlTab.addEventListener('click', function () { showTab(true); });

    var actions = el('div', 'xk-add');
    var done = button('Готово', 'submit'), cancel = button('Отмена', 'submit secondary');
    done.addEventListener('click', function () {
      if (activeTab === 'yaml') {
        ctx.edit(function () { mods.replaceProxyYaml(p.name, yaml.value, { advanced: true }); editingProxy = null; });
        return;
      }
      var patch = {};
      try {
        if (p.type === 'wireguard') {
          if (opts.mtu.supported) {
            if (mtuRemove.checked) {
              if (opts.mtu.present) { patch.mtu = null; }
            } else if (mtu.value.trim() !== opts.mtu.value) {
              if (!mtu.value.trim()) { throw new Error('MTU: введите целое число или отметьте удаление поля'); }
              patch.mtu = Number(mtu.value);
            }
          }
          if (opts.keepalive.supported) {
            if (keepOn.checked) {
              if (!keep.value.trim()) { throw new Error('Persistent Keepalive: введите интервал 1-65535 секунд'); }
              if (!opts.keepalive.present || keep.value.trim() !== opts.keepalive.value) { patch['persistent-keepalive'] = Number(keep.value); }
            } else if (opts.keepalive.present && opts.keepalive.value !== '0') {
              patch['persistent-keepalive'] = null;
            }
          }
        } else if (p.type === 'trusttunnel') {
          var wantQuic = transport.value === 'h3';
          if (opts.quic.supported && wantQuic !== opts.quic.value) { patch.quic = wantQuic; }
          if (fingerprint.value === '__absent__') {
            if (opts.fingerprint.present) { patch['client-fingerprint'] = null; }
          } else if (fingerprint.value !== '__saved__' && fingerprint.value !== '__custom__' && fingerprint.value !== opts.fingerprint.value) {
            patch['client-fingerprint'] = fingerprint.value;
          }
        }
      } catch (e) { ctx.msg(e.message, 'err'); return; }
      ctx.edit(function () { mods.updateProxyOptions(p.name, patch); editingProxy = null; });
    });
    cancel.addEventListener('click', function () { editingProxy = null; render(); });
    actions.appendChild(done); actions.appendChild(cancel); r.appendChild(actions);
    return r;
  }

  function renderProxies() {
    clear(proxHost);
    var rows = el('div', 'xk-rows');
    var list = mods.proxyRows();
    var active = list.filter(function (p) { return !p.removed; });
    Object.keys(provSel).forEach(function (n) {
      if (!active.some(function (p) { return p.name === n; })) { delete provSel[n]; }
    });
    if (active.length) { proxHost.appendChild(buildProviderBar(active)); }
    list.forEach(function (p) {
      if (editingProxy === p.name && !p.removed) { rows.appendChild(proxyEditor(p)); return; }
      var r = el('div', 'xk-row cx-row' + (p.removed ? ' cx-proxy-removed' : ''));
      var pick = el('input'); pick.type = 'checkbox'; pick.disabled = p.removed;
      pick.checked = !!provSel[p.name];
      pick.setAttribute('aria-label', 'Отметить ' + p.name);
      pick.addEventListener('change', function () {
        if (pick.checked) { provSel[p.name] = true; } else { delete provSel[p.name]; }
        renderProxies();
      });
      r.appendChild(pick);
      // Имя правится прямо в строке; «Сохранить имя» появляется, только когда
      // имя изменено (Enter - сохранить, Esc - вернуть как было).
      var nm = el('input', 'cx-name'); nm.type = 'text'; nm.value = p.name; nm.spellcheck = false;
      nm.disabled = p.removed;
      nm.setAttribute('aria-label', 'Имя ноды ' + p.name);
      var save = button('Сохранить имя', 'small'); save.hidden = true;
      nm.addEventListener('input', function () { save.hidden = nm.value.trim() === p.name; });
      nm.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' && !save.hidden) { e.preventDefault(); save.click(); }
        if (e.key === 'Escape') { nm.value = p.name; save.hidden = true; }
      });
      save.addEventListener('click', function () {
        var was = provManual[p.name];
        ctx.edit(function () { mods.renameProxy(p.name, nm.value); });
        // ручной провайдер переезжает вместе с именем (старое имя остаётся,
        // пока изменения не применены)
        var to = nm.value.trim();
        if (was && to && to !== p.name && mods.proxyRows().some(function (x) { return x.name === to; })) { saveProviders([to], was); }
      });
      r.appendChild(nm); r.appendChild(save);
      var prov = el('input', 'cx-provider'); prov.type = 'text'; prov.maxLength = 60; prov.spellcheck = false;
      prov.disabled = p.removed;
      prov.value = provManual[p.name] || '';
      prov.placeholder = provGuess(p.name);
      prov.title = 'Провайдер в статистике. Пусто - по имени ноды: ' + provGuess(p.name);
      prov.setAttribute('aria-label', 'Провайдер ноды ' + p.name);
      prov.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); prov.blur(); }
        if (e.key === 'Escape') { prov.value = provManual[p.name] || ''; prov.blur(); }
      });
      prov.addEventListener('change', function () {
        if (prov.value.trim() !== (provManual[p.name] || '')) { saveProviders([p.name], prov.value.trim()); }
      });
      r.appendChild(prov);
      r.appendChild(el('span', 'geo-code', (p.type || '?') + (p.server ? ' · ' + p.server + (p.port ? ':' + p.port : '') : '')));
      if (p.removed) { r.appendChild(el('span', 'cx-proxy-removed-note', 'Убрана')); }
      if (!p.removed && (p.type === 'wireguard' || p.type === 'trusttunnel')) {
        var edit = button('Изменить', 'small muted');
        edit.setAttribute('aria-label', 'Изменить ноду ' + p.name);
        edit.addEventListener('click', function () { editingProxy = p.name; renderProxies(); });
        r.appendChild(edit);
      }
      var rm = button(p.removed ? 'Вернуть' : 'Убрать', 'small muted');
      rm.setAttribute('aria-label', (p.removed ? 'Вернуть ' : 'Убрать ') + p.name);
      rm.addEventListener('click', function () { ctx.edit(function () { if (p.removed) { mods.restoreProxy(p.name); } else { mods.removeProxy(p.name); } }); });
      r.appendChild(rm);
      rows.appendChild(r);
    });
    if (!list.length) { rows.appendChild(el('div', 'xk-empty', 'Прокси не добавлены - работают только подписки.')); }
    proxHost.appendChild(rows);

    // Куда попадают прокси: по умолчанию только в базовые группы, по желанию
    // ещё и во все сервисные (через общий якорь select-default в шаблоне).
    var scope = el('div', 'xk-scope');
    scope.setAttribute('role', 'radiogroup');
    scope.setAttribute('aria-label', 'Куда попадают прокси');
    scope.appendChild(el('p', 'hint', 'Где эти прокси можно выбрать:'));
    [[false, 'Только в базовые группы', 'Авто по пингу, Fallback-Stable и Manual (как сейчас)'],
     [true, 'Ещё и во все сервисные группы', 'в списке выбора каждого сервиса: YouTube, Telegram и т. д.']].forEach(function (o) {
      var lab = el('label', 'xk-scope-opt');
      var inp = el('input'); inp.type = 'radio'; inp.name = 'cx-own-scope';
      inp.checked = model.ownScope() === o[0];
      inp.addEventListener('change', function () { ctx.edit(function () { model.setOwnScope(o[0]); }); });
      lab.appendChild(inp);
      lab.appendChild(document.createTextNode(' ' + o[1] + ' - ' + o[2]));
      scope.appendChild(lab);
    });
    proxHost.appendChild(scope);

    var area = el('textarea', 'xk-text');
    area.rows = 3;
    area.placeholder = 'Вставьте ссылку hy2:// vless:// trojan:// ss:// vmess://, tt:// (по одной в строке) или YAML ноды';
    area.setAttribute('aria-label', 'Ссылки или YAML нод');
    area.value = proxDraft;
    area.addEventListener('input', function () { proxDraft = area.value; });
    var add = button('Добавить', 'submit');
    add.addEventListener('click', function () {
      var res = null;
      try { res = addPasted(area.value); } catch (e) { ctx.msg(e.message, 'err'); return; }
      proxDraft = res.rest.join('\n');
      ctx.redraw();
      if (provDraft.trim()) { saveProviders(res.names, provDraft.trim()); }
      var renNote = res.renamed.length ? '. Имя было занято, переименованы: ' + res.renamed.join('; ') : '';
      if (res.errs.length) { ctx.msg((res.added ? 'Добавлено нод: ' + res.added + renNote + '. ' : '') + 'Не добавлено - ' + res.errs.join('; '), 'err'); }
      else { ctx.msg('Добавлено нод: ' + res.added + renNote, 'ok'); }
    });
    var file = el('input'); file.type = 'file'; file.accept = '.conf'; file.multiple = true; file.hidden = true;
    file.setAttribute('aria-label', 'WireGuard .conf');
    var wg = button('Выбрать .conf файл', 'submit secondary');
    wg.title = 'WireGuard или AmneziaWG (формат wg-quick); имя ноды - по имени файла';
    wg.addEventListener('click', function () { file.click(); });
    file.addEventListener('change', function () {
      var files = Array.prototype.slice.call(file.files || []);
      file.value = '';
      importConf(files);
    });
    // Два отдельных способа: вставка ссылок/YAML (кнопка справа от поля) и
    // файл WireGuard/AmneziaWG - чтобы не гадать, какую кнопку нажимать.
    var newProv = el('div', 'xk-add cx-provider-new');
    newProv.appendChild(el('span', 'hint', 'Провайдер для добавляемых нод:'));
    var newProvIn = el('input', 'cx-provider'); newProvIn.type = 'text'; newProvIn.maxLength = 60;
    newProvIn.placeholder = 'пусто - по имени ноды'; newProvIn.value = provDraft;
    newProvIn.setAttribute('aria-label', 'Провайдер для добавляемых нод');
    newProvIn.addEventListener('input', function () { provDraft = newProvIn.value; });
    newProv.appendChild(newProvIn);
    newProv.appendChild(el('span', 'hint xk-grow', 'присвоится всем нодам, добавленным ниже ссылкой, YAML или .conf'));
    proxHost.appendChild(newProv);
    proxHost.appendChild(el('div', 'geo-group-title', 'Добавить по ссылке или YAML'));
    var paste = el('div', 'cx-paste');
    paste.appendChild(area); paste.appendChild(add);
    proxHost.appendChild(paste);
    proxHost.appendChild(el('div', 'geo-group-title', 'Добавить из файла WireGuard / AmneziaWG'));
    var conf = el('div', 'xk-add');
    conf.appendChild(wg); conf.appendChild(file);
    conf.appendChild(el('span', 'hint xk-grow', 'файл .conf в формате wg-quick, можно несколько сразу; имя ноды - по имени файла'));
    proxHost.appendChild(conf);
  }

  // Массовое назначение: галочки в строках + общее поле над списком.
  function buildProviderBar(active) {
    var bar = el('div', 'xk-add cx-provider-bar');
    var picked = active.filter(function (p) { return provSel[p.name]; }).map(function (p) { return p.name; });
    var all = el('input'); all.type = 'checkbox';
    all.checked = picked.length === active.length;
    all.indeterminate = picked.length > 0 && picked.length < active.length;
    all.setAttribute('aria-label', 'Отметить все ноды');
    all.addEventListener('change', function () {
      active.forEach(function (p) { if (all.checked) { provSel[p.name] = true; } else { delete provSel[p.name]; } });
      renderProxies();
    });
    var lab = el('label', 'cx-provider-all');
    lab.appendChild(all); lab.appendChild(document.createTextNode(' все'));
    bar.appendChild(lab);
    var inp = el('input', 'cx-provider'); inp.type = 'text'; inp.maxLength = 60;
    inp.placeholder = 'Провайдер для отмеченных';
    inp.setAttribute('aria-label', 'Провайдер для отмеченных нод');
    var set = button('Задать', 'small'); set.disabled = !picked.length;
    var reset = button('По имени', 'small muted'); reset.disabled = !picked.length;
    reset.title = 'Убрать ручное имя - провайдер снова берётся из имени ноды';
    set.addEventListener('click', function () {
      if (!inp.value.trim()) { ctx.msg('Впишите имя провайдера', 'err'); return; }
      saveProviders(picked, inp.value.trim(), 'Провайдер «' + inp.value.trim() + '»: ' + plural(picked.length, 'нода', 'ноды', 'нод'));
    });
    inp.addEventListener('keydown', function (e) { if (e.key === 'Enter' && !set.disabled) { e.preventDefault(); set.click(); } });
    reset.addEventListener('click', function () { saveProviders(picked, '', 'Провайдер по имени: ' + plural(picked.length, 'нода', 'ноды', 'нод')); });
    bar.appendChild(inp); bar.appendChild(set); bar.appendChild(reset);
    bar.appendChild(el('span', 'hint xk-grow', picked.length ? 'отмечено: ' + picked.length : 'отметьте ноды галочками'));
    return bar;
  }

  // .conf файлы -> ноды (перевод на роутере: wg_import.awk), по одному запросу.
  function importConf(files) {
    if (!files.length) { return; }
    var done = [], errs = [], added = [];
    var chain = Promise.resolve();
    files.forEach(function (f) {
      chain = chain.then(function () { return f.text(); }).then(function (text) {
        var name = f.name.replace(/\.conf$/i, '');
        return fetchJson('/api/constructor/wgconf', { method: 'POST', body: '### MST-WG ' + name + '\n' + text,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' } }).then(function (r) {
          try { added = added.concat(mods.addProxyYaml(r.yaml || '', true)); done.push(name); } catch (e) { errs.push(f.name + ': ' + e.message); }
        }, function (e) { errs.push(f.name + ': ' + errText(e)); });
      });
    });
    chain.then(function () {
      render(); ctx.changed();
      if (provDraft.trim()) { saveProviders(added, provDraft.trim()); }
      if (errs.length) { ctx.msg((done.length ? 'Добавлено: ' + done.join(', ') + '. ' : '') + 'Не добавлено - ' + errs.join('; '), 'err'); }
      else { ctx.msg('Добавлено: ' + done.join(', '), 'ok'); }
    });
  }

  // ----- исключения нод -----
  var filtBlk = ctx.layout.add(5, 'Исключения нод'), filtCard = filtBlk.body;
  var filtHost = el('div');
  filtCard.appendChild(filtHost);

  function renderFilter() {
    clear(filtHost);
    filtHost.appendChild(buildFilterPanel(mods.words(), ctx.savedWords, function (tokens) {
      // правки идут в модель без перерисовки блока (иначе поле теряло бы фокус)
      try { mods.setWords(tokens); mods.setFilterError(''); } catch (e) { mods.setFilterError(e.message); }
      ctx.changed();
      filtBlk.summary(filterSummary());
      reset.disabled = mods.isDefaultWords();
    }));
    var row = el('div', 'btn-row');
    var reset = button('Вернуть слова шаблона', 'submit secondary');
    reset.disabled = mods.isDefaultWords();
    reset.addEventListener('click', function () { ctx.edit(function () { mods.resetWords(); mods.setFilterError(''); }); });
    row.appendChild(reset);
    filtHost.appendChild(row);
  }

  function filterSummary() {
    var countries = Object.keys(geoParse(mods.words().join('|')).sel).length;
    return plural(countries, 'страна', 'страны', 'стран') + ', слов: ' + mods.words().length;
  }

  // ----- базовые группы -----
  var baseBlk = ctx.layout.add(6, 'Базовые группы'), baseCard = baseBlk.body;
  baseCard.appendChild(el('p', 'hint', 'Автовыбор нод и маршрут по умолчанию для сервисов. Нажмите на группу, чтобы изменить тип, интервал проверки (от 300 с для больших подписок) и состав.'));
  var baseHost = el('div');
  // Раскрытые группы (аккордеон): переживают перерисовку после правки.
  var baseOpen = {};
  baseCard.appendChild(baseHost);

  // Текстовое поле параметра (interval, tolerance, url): пусто - как в шаблоне.
  function baseField(group, key, info, numeric) {
    var wrap = el('label', 'cx-num' + (numeric ? '' : ' cx-url'));
    wrap.appendChild(el('span', null, key));
    var inp = el('input'); inp.type = 'text'; inp.value = String(info.value); inp.spellcheck = false;
    if (numeric) { inp.inputMode = 'numeric'; }
    inp.setAttribute('aria-label', key + ' группы ' + group);
    inp.title = 'в шаблоне: ' + info.def;
    inp.addEventListener('change', function () {
      var v = inp.value.trim();
      ctx.edit(function () { model.setBase(group, key, v === '' ? String(info.def) : v); });
    });
    wrap.appendChild(inp);
    if (info.value !== info.def) { wrap.appendChild(el('span', 'hint', 'шаблон: ' + info.def)); }
    return wrap;
  }

  function changedGroup(g) {
    if (g.type.value !== g.type.def || g.members.value.join('\n') !== g.members.def.join('\n')) { return true; }
    return ['url', 'interval', 'tolerance', 'lazy'].some(function (k) { return g[k] && g[k].value !== g[k].def; });
  }

  function membersEditor(g) {
    var box = el('div', 'cx-members');
    box.appendChild(el('div', 'geo-group-title', 'Входят в группу'));
    var rows = el('div', 'xk-rows');
    var mem = g.members.value;
    function setM(list) { ctx.edit(function () { model.setMembers(g.name, list); }); }
    mem.forEach(function (t, i) {
      var r = el('div', 'xk-row cx-row');
      r.appendChild(el('span', 'xk-val', (i === 0 ? '★ ' : '') + t));
      var up = button('↑', 'small muted'); up.disabled = i === 0;
      up.setAttribute('aria-label', 'Выше: ' + t);
      up.addEventListener('click', function () { var l = mem.slice(); l.splice(i - 1, 0, l.splice(i, 1)[0]); setM(l); });
      var dn = button('↓', 'small muted'); dn.disabled = i === mem.length - 1;
      dn.setAttribute('aria-label', 'Ниже: ' + t);
      dn.addEventListener('click', function () { var l = mem.slice(); l.splice(i + 1, 0, l.splice(i, 1)[0]); setM(l); });
      var rm = button('Убрать', 'small muted'); rm.setAttribute('aria-label', 'Убрать ' + t + ' из ' + g.name);
      rm.addEventListener('click', function () { setM(mem.filter(function (x) { return x !== t; })); });
      r.appendChild(up); r.appendChild(dn); r.appendChild(rm);
      rows.appendChild(r);
    });
    if (!mem.length) { rows.appendChild(el('div', 'xk-empty', 'Других групп в составе нет.')); }
    box.appendChild(rows);
    if (g.candidates.length) {
      var add = el('div', 'xk-add');
      var sel = el('select'); sel.setAttribute('aria-label', 'Добавить в ' + g.name);
      g.candidates.forEach(function (t) { var o = el('option', null, t); o.value = t; sel.appendChild(o); });
      var ab = button('Добавить', 'small');
      ab.addEventListener('click', function () { setM(mem.concat([sel.value])); });
      add.appendChild(sel); add.appendChild(ab);
      box.appendChild(add);
    }
    if (g.fixed) { box.appendChild(el('p', 'hint', 'Плюс закреплено: ' + g.fixed + ' - это не правится здесь.')); }
    return box;
  }

  // Сводка для свёрнутой группы: «url-test · 600 с · tol 50 · lazy».
  function baseSummary(g) {
    var parts = [g.type.value];
    if (g.interval) { parts.push(g.interval.value + ' с'); }
    if (g.tolerance) { parts.push('tol ' + g.tolerance.value); }
    if (g.lazy && g.lazy.value === 'true') { parts.push('lazy'); }
    return parts.join(' · ');
  }

  function renderBase() {
    clear(baseHost);
    var groups = model.baseGroups();
    groups.forEach(function (g) {
      var open = !!baseOpen[g.name], changed = changedGroup(g);
      var box = el('div', 'cx-bgroup' + (open ? ' open' : ''));
      // Шапка - кнопка: стрелка, имя, сводка параметров, состав.
      var head = el('button', 'cx-bhead');
      head.type = 'button';
      head.setAttribute('aria-expanded', open ? 'true' : 'false');
      head.appendChild(el('span', 'cx-chev', open ? '▾' : '▸'));
      head.appendChild(el('span', 'cx-bname', g.name));
      head.appendChild(el('span', 'cx-bsum', baseSummary(g)));
      if (changed) { head.appendChild(el('span', 'cx-bcnt cx-bchanged', 'изменена')); }
      head.appendChild(el('span', 'cx-bcnt', g.locked ? 'закреплена' :
        (g.members.value.length ? g.members.value.length + ' в составе' : 'без вложенных групп')));
      head.addEventListener('click', function () { baseOpen[g.name] = !open; renderBase(); });
      box.appendChild(head);
      if (!open) { baseHost.appendChild(box); return; }
      var body = el('div', 'cx-bbody');
      if (changed) {
        var rs = button('Вернуть как в шаблоне', 'small muted cx-breset');
        rs.addEventListener('click', function () { ctx.edit(function () { model.resetBase(g.name); }); });
        body.appendChild(rs);
      }
      var params = el('div', 'xk-row cx-row cx-bparams');
      var tw = el('label', 'cx-num');
      tw.appendChild(el('span', null, 'тип'));
      var ts = el('select'); ts.setAttribute('aria-label', 'Тип группы ' + g.name); ts.disabled = g.locked;
      ['select', 'url-test', 'fallback'].forEach(function (t) { var o = el('option', null, t); o.value = t; ts.appendChild(o); });
      ts.value = g.type.value;
      ts.addEventListener('change', function () { ctx.edit(function () { model.setBase(g.name, 'type', ts.value); }); });
      tw.appendChild(ts);
      if (g.type.value !== g.type.def) { tw.appendChild(el('span', 'hint', 'шаблон: ' + g.type.def)); }
      params.appendChild(tw);
      if (g.url && !g.locked) { params.appendChild(baseField(g.name, 'url', g.url, false)); }
      if (g.interval) { params.appendChild(baseField(g.name, 'interval', g.interval, true)); }
      if (g.tolerance) { params.appendChild(baseField(g.name, 'tolerance', g.tolerance, true)); }
      if (g.lazy) {
        var lw = el('label', 'cx-num');
        var cb = el('input'); cb.type = 'checkbox'; cb.checked = g.lazy.value === 'true';
        cb.setAttribute('aria-label', 'lazy группы ' + g.name);
        cb.addEventListener('change', function () { ctx.edit(function () { model.setBase(g.name, 'lazy', cb.checked ? 'true' : 'false'); }); });
        lw.appendChild(cb); lw.appendChild(el('span', null, 'lazy'));
        params.appendChild(lw);
      }
      body.appendChild(params);
      if (g.locked) { body.appendChild(el('p', 'hint', 'Плюс закреплено: ' + g.fixed + ' - их отбирает спидтест, состав не правится.')); }
      else { body.appendChild(membersEditor(g)); }
      box.appendChild(body);
      baseHost.appendChild(box);
    });
    var routes = model.routes();
    if (routes.length) {
      baseHost.appendChild(el('div', 'geo-group-title', 'Что выбрано по умолчанию'));
      routes.forEach(function (rt) {
        var r = el('div', 'xk-row cx-row');
        r.appendChild(el('span', 'xk-val', rt.label));
        var sel = el('select'); sel.setAttribute('aria-label', 'По умолчанию: ' + rt.label);
        rt.tokens.forEach(function (tk) { var o = el('option', null, tk); o.value = tk; sel.appendChild(o); });
        sel.value = rt.value;
        sel.addEventListener('change', function () { ctx.edit(function () { model.setRoute(rt.name, sel.value); }); });
        r.appendChild(sel);
        if (rt.value !== rt.def) { r.appendChild(el('span', 'hint', 'шаблон: ' + rt.def)); }
        baseHost.appendChild(r);
      });
      baseHost.appendChild(el('p', 'hint', 'Это значение до первого ручного выбора: в панели Mihomo группу по-прежнему можно переключить, ' +
        'выбор запоминается (store-selected). У базовых групп по умолчанию выбирается первая в составе.'));
    }
    if (!groups.length && !routes.length) { baseHost.appendChild(el('div', 'xk-empty', 'Шаблон не отдал базовые группы.')); }
  }

  function render() {
    renderSubs(); renderProxies(); renderFilter(); renderBase();
    subsBlk.summary(plural(mods.subs().length, 'подписка', 'подписки', 'подписок'));
    proxBlk.summary(plural(mods.proxies().length, 'нода', 'ноды', 'нод'));
    filtBlk.summary(filterSummary());
    baseBlk.summary(plural(model.baseGroups().length, 'группа', 'группы', 'групп'));
  }

  function markChanged(ch) {
    subsBlk.changed(ch.subs); proxBlk.changed(ch.proxies); filtBlk.changed(ch.filter);
  }

  return {
    blocks: { subs: subsBlk, proxies: proxBlk, filter: filtBlk, base: baseBlk },
    render: render,
    markChanged: markChanged
  };
}
