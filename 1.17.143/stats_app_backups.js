// Раздел «Система -> Бэкапы»: настройка хранилищ rclone, расписания,
// шифрования, запуск/скачивание копий и восстановление с предпросмотром.

import { app, card, clearApp, el, fetchJson, session, setLoading, showError, showFormMessage, viewGuard } from './app-core.js';

var DEST_TYPE_LABELS = {
  smb: 'SMB (NAS)',
  webdav: 'WebDAV',
  s3: 'S3',
  sftp: 'SFTP / SSH',
  rclone_raw: 'rclone.conf (OAuth / облако)'
};

var WEEKDAYS = [
  { v: 1, l: 'Понедельник' },
  { v: 2, l: 'Вторник' },
  { v: 3, l: 'Среда' },
  { v: 4, l: 'Четверг' },
  { v: 5, l: 'Пятница' },
  { v: 6, l: 'Суббота' },
  { v: 0, l: 'Воскресенье' }
];

function fmtBytes(n) {
  var v = Number(n || 0);
  if (v < 1024) { return v + ' Б'; }
  if (v < 1024 * 1024) { return (v / 1024).toFixed(1) + ' КиБ'; }
  return (v / (1024 * 1024)).toFixed(2) + ' МиБ';
}

function fmtTs(ts) {
  if (!ts) { return '-'; }
  try {
    return new Date(Number(ts) * 1000).toLocaleString('ru-RU');
  } catch (e) {
    return String(ts);
  }
}

function postJson(url, payload) {
  return fetchJson(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload || {})
  });
}

function makeSwitchRow(id, labelText, hintText, checked) {
  var row = el('div', 'bak-switch-row');
  var text = el('div', 'bak-switch-text');
  var lbl = el('label', 'bak-switch-label', labelText);
  lbl.htmlFor = id;
  text.appendChild(lbl);
  if (hintText) { text.appendChild(el('div', 'hint', hintText)); }
  var cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.id = id;
  cb.checked = !!checked;
  cb.setAttribute('role', 'switch');
  row.appendChild(text);
  row.appendChild(cb);
  return { row: row, input: cb };
}

function destSummaryLine(d) {
  var s = d.settings || {};
  var path = d.remote_path ? '/' + d.remote_path : '';
  if (d.type === 'smb') {
    return 'smb://' + (s.host || '?') + '/' + (s.share || '?') + path;
  }
  if (d.type === 'webdav') {
    return (s.url || 'webdav') + path;
  }
  if (d.type === 's3') {
    return 's3://' + (s.bucket || '?') + path;
  }
  if (d.type === 'sftp') {
    return 'sftp://' + (s.host || '?') + ':' + (s.port || '22') + path;
  }
  return 'rclone:' + (d.remote_path || '/');
}

function openDestinationDialog(existing, onSave) {
  var dlg = document.createElement('dialog');
  dlg.className = 'xk-dialog bak-dialog';
  var isEdit = !!existing;
  var draft = existing ? JSON.parse(JSON.stringify(existing)) : {
    id: '',
    name: '',
    type: 'smb',
    enabled: true,
    keep_last: 14,
    remote_path: 'keenetic-backups',
    settings: {}
  };
  draft.settings = draft.settings || {};

  var head = el('div', 'bak-dlg-head');
  head.appendChild(el('h3', null, isEdit ? 'Редактировать хранилище' : 'Новое хранилище'));
  var closeBtn = el('button', 'small', 'Закрыть');
  closeBtn.type = 'button';
  closeBtn.addEventListener('click', function () { dlg.close(); });
  head.appendChild(closeBtn);
  dlg.appendChild(head);

  var form = el('form', 'bak-dlg-form');

  var fields = el('div', 'bak-dlg-fields');
  form.appendChild(fields);
  // При переходе по Tab браузер иногда показывает только первую строку textarea.
  fields.addEventListener('focusin', function (event) {
    if (event.target.tagName === 'TEXTAREA') {
      event.target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  });
  var fieldIndex = 0;
  function addField(labelText, inputEl, hintText) {
    var wrap = el('div', 'bak-field');
    var label = el('label', null, labelText);
    inputEl.id = 'bak-input-' + (++fieldIndex);
    label.htmlFor = inputEl.id;
    wrap.appendChild(label);
    wrap.appendChild(inputEl);
    if (hintText) { wrap.appendChild(el('div', 'hint', hintText)); }
    return wrap;
  }

  var nameInp = document.createElement('input');
  nameInp.type = 'text';
  nameInp.required = true;
  nameInp.placeholder = 'Например, Synology NAS';
  nameInp.value = draft.name || '';
  fields.appendChild(addField('Название', nameInp));

  var typeSel = document.createElement('select');
  Object.keys(DEST_TYPE_LABELS).forEach(function (k) {
    var opt = document.createElement('option');
    opt.value = k;
    opt.textContent = DEST_TYPE_LABELS[k];
    if (draft.type === k) { opt.selected = true; }
    typeSel.appendChild(opt);
  });
  fields.appendChild(addField('Тип хранилища', typeSel));

  var pathInp = document.createElement('input');
  pathInp.type = 'text';
  pathInp.placeholder = 'backups/keenetic';
  pathInp.value = draft.remote_path || '';
  fields.appendChild(addField('Папка на хранилище', pathInp));

  var keepInp = document.createElement('input');
  keepInp.type = 'number';
  keepInp.min = '0';
  keepInp.max = '365';
  keepInp.value = String(draft.keep_last !== undefined ? draft.keep_last : 14);
  fields.appendChild(addField('Сколько копий хранить (0 = все)', keepInp));

  var enSw = makeSwitchRow('bak-dlg-en', 'Использовать при авто-бэкапе', null, draft.enabled !== false);
  fields.appendChild(enSw.row);

  var dynBox = el('div', 'bak-dyn-fields');
  fields.appendChild(dynBox);

  var dynInputs = {};
  function renderTypeFields() {
    while (dynBox.firstChild) { dynBox.removeChild(dynBox.firstChild); }
    dynInputs = {};
    var t = typeSel.value;
    var s = draft.settings || {};
    var sec = draft.secrets_set || {};

    function mkInp(key, label, type, ph, hint) {
      var inp = document.createElement(type === 'textarea' ? 'textarea' : 'input');
      if (type !== 'textarea') { inp.type = type || 'text'; }
      else { inp.rows = 6; inp.className = 'mono'; }
      if (type === 'password') { inp.autocomplete = 'new-password'; }
      inp.placeholder = ph || '';
      inp.value = s[key] || '';
      if (sec[key + '_set'] && !inp.value) {
        inp.placeholder = 'Сохранён';
        hint = 'Оставьте поле пустым, чтобы сохранить текущее значение.';
      }
      dynInputs[key] = inp;
      dynBox.appendChild(addField(label, inp, hint));
    }

    if (t === 'smb') {
      mkInp('host', 'Адрес NAS (IP или имя)', 'text', '192.168.10.50');
      mkInp('share', 'Имя общей папки (share)', 'text', 'backups');
      mkInp('port', 'Порт SMB', 'text', '445');
      mkInp('user', 'Пользователь', 'text', 'backup');
      mkInp('pass', 'Пароль', 'password', '');
      mkInp('domain', 'Домен / рабочая группа (необязательно)', 'text', 'WORKGROUP');
    } else if (t === 'webdav') {
      mkInp('url', 'WebDAV URL', 'text', 'https://webdav.yandex.ru');
      mkInp('vendor', 'Тип сервера (other, nextcloud, owncloud)', 'text', 'other');
      mkInp('user', 'Логин', 'text', 'user@yandex.ru');
      mkInp('pass', 'Пароль / пароль приложения', 'password', '');
    } else if (t === 's3') {
      mkInp('provider', 'Провайдер (Other, AWS, Minio, Cloudflare)', 'text', 'Other');
      mkInp('endpoint', 'Endpoint URL', 'text', 'https://storage.yandexcloud.net');
      mkInp('region', 'Регион', 'text', 'ru-central1');
      mkInp('bucket', 'Bucket', 'text', 'my-router-backups');
      mkInp('access_key_id', 'Access Key ID', 'text', '');
      mkInp('secret_access_key', 'Secret Access Key', 'password', '');
    } else if (t === 'sftp') {
      mkInp('host', 'Хост SFTP/SSH', 'text', '192.168.10.50');
      mkInp('port', 'Порт', 'text', '22');
      mkInp('user', 'Пользователь', 'text', 'root');
      mkInp('pass', 'Пароль (или оставьте пустым при входе по ключу)', 'password', '');
      mkInp('key_file', 'Путь к приватному ключу на роутере (необязательно)', 'text', '/opt/root/.ssh/id_ed25519');
    } else if (t === 'rclone_raw') {
      mkInp(
        'raw_config',
        'Секция из rclone.conf',
        'textarea',
        '[yandex]\ntype = yandex\ntoken = {"access_token":"..."}',
        'Для Google Drive, Яндекс.Диск OAuth, OneDrive и Dropbox выполните на ПК "rclone authorize <provider>" и вставьте готовую секцию.'
      );
    }
  }

  typeSel.addEventListener('change', renderTypeFields);
  renderTypeFields();

  var foot = el('div', 'bak-dlg-foot');
  var saveBtn = el('button', 'submit', isEdit ? 'Сохранить' : 'Добавить');
  saveBtn.type = 'submit';
  var cancelBtn = el('button', 'small', 'Отмена');
  cancelBtn.type = 'button';
  cancelBtn.addEventListener('click', function () { dlg.close(); });
  foot.appendChild(cancelBtn);
  foot.appendChild(saveBtn);
  form.appendChild(foot);

  function destSnap() {
    var dyn = Object.keys(dynInputs).sort().map(function (k) { return [k, dynInputs[k].value]; });
    return JSON.stringify([nameInp.value, typeSel.value, enSw.input.checked, keepInp.value, pathInp.value, dyn]);
  }
  var savedDest = isEdit ? destSnap() : '';
  function syncDestSave() {
    if (isEdit) { saveBtn.disabled = destSnap() === savedDest; }
  }
  if (isEdit) {
    form.addEventListener('input', syncDestSave);
    form.addEventListener('change', syncDestSave);
    syncDestSave();
  }

  form.addEventListener('submit', function (ev) {
    ev.preventDefault();
    if (saveBtn.disabled) { return; }
    var settings = {};
    Object.keys(dynInputs).forEach(function (k) {
      settings[k] = dynInputs[k].value;
    });
    var updated = {
      id: draft.id || '',
      name: nameInp.value.trim() || 'Хранилище',
      type: typeSel.value,
      enabled: enSw.input.checked,
      keep_last: Math.max(0, Math.min(365, parseInt(keepInp.value, 10) || 0)),
      remote_path: pathInp.value.trim(),
      settings: settings
    };
    dlg.close();
    onSave(updated);
  });

  dlg.appendChild(form);
  dlg.addEventListener('close', function () { dlg.remove(); });
  document.body.appendChild(dlg);
  dlg.showModal();
}

export function renderBackups() {
  var alive = viewGuard();
  setLoading();

  fetchJson('/api/v1/backups/status', { strictJson: true }).then(function (state) {
    if (!alive()) { return; }
    drawBackupsPage(state, alive);
  })['catch'](function (err) {
    if (!alive()) { return; }
    showError('Не удалось загрузить настройки резервного копирования: ', err);
  });
}

function drawBackupsPage(state, alive) {
  clearApp();
  var cfg = state.config || {};
  var hist = Array.isArray(state.history) ? state.history : [];
  var deps = state.dependencies || {};
  var destinations = Array.isArray(cfg.destinations) ? cfg.destinations.slice() : [];

  var layout = el('div', 'settings-layout bak-settings-layout');
  var mainCol = el('div', 'settings-main');
  var sideCol = el('div', 'settings-side');

  function reloadPage() {
    renderBackups();
  }

  function persistConfig(patch, msgHost, okText) {
    showFormMessage(msgHost, null);
    return postJson('/api/v1/backups/config', patch).then(function (res) {
      if (!alive()) { return; }
      cfg = res.config || cfg;
      destinations = Array.isArray(cfg.destinations) ? cfg.destinations.slice() : destinations;
      if (okText) { showFormMessage(msgHost, okText, 'ok'); }
      return res;
    })['catch'](function (err) {
      if (!alive()) { return; }
      showFormMessage(msgHost, 'Ошибка сохранения: ' + (err.message || err), 'err');
      throw err;
    });
  }

  // ===== 1. Карточка подключённых хранилищ (скрыта, пока список пуст) =====
  var destCard = card('Подключённые хранилища');
  destCard.classList.add('bak-dest-card');

  var destMsg = el('div', 'bak-msg-slot');
  destCard.appendChild(destMsg);

  var destList = el('div', 'bak-dest-list');
  destCard.appendChild(destList);

  var remoteCopiesBox = el('div', 'bak-remote-box');
  remoteCopiesBox.hidden = true;
  destCard.appendChild(remoteCopiesBox);

  // ===== 3. Карточка восстановления (появляется только при выборе архива или копии) =====
  var restoreCard = el('div', 'card bak-restore-card');
  restoreCard.hidden = true;
  var restoreHead = el('div', 'bak-remote-head');
  restoreHead.appendChild(el('h2', null, 'Восстановление из архива'));
  var closeRestoreBtn = el('button', 'small', 'Закрыть');
  closeRestoreBtn.type = 'button';
  restoreHead.appendChild(closeRestoreBtn);
  restoreCard.appendChild(restoreHead);

  var fileInp = document.createElement('input');
  fileInp.type = 'file';
  fileInp.accept = '.gz,.enc,.tar.gz,.tar.gz.enc';
  fileInp.hidden = true;

  var restorePreview = el('div', 'bak-restore-preview');
  restoreCard.appendChild(restorePreview);

  function showRestoreCard() {
    restoreCard.hidden = false;
    restoreCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function clearRestoreCard() {
    while (restorePreview.firstChild) { restorePreview.removeChild(restorePreview.firstChild); }
    restoreCard.hidden = true;
  }

  closeRestoreBtn.addEventListener('click', clearRestoreCard);

  function renderRestorePreview(info, opts) {
    opts = opts || {};
    while (restorePreview.firstChild) { restorePreview.removeChild(restorePreview.firstChild); }
    restoreCard.hidden = false;

    if (info && info.needs_passphrase) {
      var pBox = el('div', 'bak-pass-prompt');
      pBox.appendChild(el('p', 'msg-err', info.error || 'Архив зашифрован. Введите парольную фразу.'));
      var pInp = document.createElement('input');
      pInp.type = 'password';
      pInp.autocomplete = 'new-password';
      pInp.placeholder = 'Парольная фраза архива';
      var pBtn = el('button', 'small primary', 'Расшифровать и проверить');
      pBtn.type = 'button';
      pBtn.addEventListener('click', function () {
        pBtn.disabled = true;
        postJson('/api/v1/backups/remote-inspect', {
          token: info.token,
          filename: info.filename,
          passphrase: pInp.value
        }).then(function (nextInfo) {
          if (!alive()) { return; }
          renderRestorePreview(nextInfo, { passphrase: pInp.value });
        })['catch'](function (err) {
          if (!alive()) { return; }
          pBtn.disabled = false;
          if (err && err.data && err.data.needs_passphrase) {
            renderRestorePreview(err.data, {});
          } else {
            showFormMessage(pBox, 'Ошибка: ' + (err.message || err), 'err');
          }
        });
      });
      var row = el('div', 'bak-btn-row');
      row.appendChild(pInp);
      row.appendChild(pBtn);
      pBox.appendChild(row);
      restorePreview.appendChild(pBox);
      return;
    }

    if (!info || !info.ok) { return; }

    var box = el('div', 'bak-inspect-box');
    box.appendChild(el('div', 'bak-inspect-title', 'Архив проверен: ' + (info.filename || '')));
    var meta = el('div', 'hint', [
      'Дата: ' + (info.created_at || '-'),
      'Хост: ' + (info.hostname || '-'),
      'Файлов: ' + (info.total_files || 0),
      'Пакетов opkg: ' + (info.opkg_packages_count || 0),
      'Размер: ' + fmtBytes(info.archive_size)
    ].join(' · '));
    box.appendChild(meta);

    var secWrap = el('div', 'bak-sec-checks');
    var secChecks = [];
    (info.sections || []).forEach(function (sec) {
      var lbl = el('label', 'bak-sec-item');
      var cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = true;
      cb.value = sec.id;
      lbl.appendChild(cb);
      lbl.appendChild(document.createTextNode(' ' + sec.title + ' (' + sec.files + ' ф., ' + fmtBytes(sec.bytes) + ')'));
      secWrap.appendChild(lbl);
      secChecks.push(cb);
    });
    box.appendChild(secWrap);

    var safetySw = makeSwitchRow('bak-rst-safety', 'Создать страховочный снимок в /tmp перед откатом', null, true);
    box.appendChild(safetySw.row);

    var rstMsg = el('div', 'bak-msg-slot');
    box.appendChild(rstMsg);

    var applyBtn = el('button', 'submit', 'Восстановить выбранные разделы');
    applyBtn.type = 'button';
    applyBtn.addEventListener('click', function () {
      var selected = secChecks.filter(function (c) { return c.checked; }).map(function (c) { return c.value; });
      if (!selected.length) {
        showFormMessage(rstMsg, 'Выберите хотя бы один раздел.', 'err');
        return;
      }
      if (!window.confirm('Перезаписать выбранные разделы (' + selected.join(', ') + ') из архива ' + info.filename + '?')) {
        return;
      }
      applyBtn.disabled = true;
      showFormMessage(rstMsg, 'Восстановление...', 'ok');
      postJson('/api/v1/backups/restore', {
        token: info.token,
        passphrase: opts.passphrase || '',
        sections: selected,
        create_safety_backup: safetySw.input.checked
      }).then(function (res) {
        if (!alive()) { return; }
        var extra = res.safety_backup ? (' Страховочный снимок: ' + res.safety_backup) : '';
        var miss = (res.missing_opkg_packages && res.missing_opkg_packages.length)
          ? (' Недостающие пакеты opkg: ' + res.missing_opkg_packages.join(', '))
          : '';
        showFormMessage(rstMsg, 'Восстановлено файлов: ' + res.restored_files + '.' + extra + miss, 'ok');
      })['catch'](function (err) {
        if (!alive()) { return; }
        applyBtn.disabled = false;
        showFormMessage(rstMsg, 'Ошибка восстановления: ' + (err.message || err), 'err');
      });
    });
    box.appendChild(applyBtn);
    restorePreview.appendChild(box);
  }

  fileInp.addEventListener('change', function () {
    var file = fileInp.files && fileInp.files[0];
    if (!file) { return; }
    fileInp.value = '';
    while (restorePreview.firstChild) { restorePreview.removeChild(restorePreview.firstChild); }
    restorePreview.appendChild(el('p', 'hint', 'Загрузка и проверка архива ' + file.name + '...'));
    showRestoreCard();
    var headers = {
      'Content-Type': 'application/octet-stream',
      'X-Backup-Filename': encodeURIComponent(file.name)
    };
    if (session.auth && session.auth.csrf) {
      headers['X-CSRF-Token'] = session.auth.csrf;
    }
    fetch('/api/v1/backups/upload-inspect', {
      method: 'POST',
      credentials: 'same-origin',
      headers: headers,
      body: file
    }).then(function (resp) {
      return resp.json().then(function (data) { return { status: resp.status, data: data }; });
    }).then(function (r) {
      if (!alive()) { return; }
      if (r.status === 422 && r.data && r.data.needs_passphrase) {
        renderRestorePreview(r.data, {});
      } else if (r.status >= 200 && r.status < 300) {
        renderRestorePreview(r.data, {});
      } else {
        while (restorePreview.firstChild) { restorePreview.removeChild(restorePreview.firstChild); }
        restorePreview.appendChild(el('p', 'msg-err', (r.data && r.data.error) || 'Ошибка проверки архива'));
      }
    })['catch'](function (err) {
      if (!alive()) { return; }
      while (restorePreview.firstChild) { restorePreview.removeChild(restorePreview.firstChild); }
      restorePreview.appendChild(el('p', 'msg-err', 'Ошибка загрузки: ' + (err.message || err)));
    });
  });

  function showRemoteCopies(dest) {
    remoteCopiesBox.hidden = false;
    while (remoteCopiesBox.firstChild) { remoteCopiesBox.removeChild(remoteCopiesBox.firstChild); }
    remoteCopiesBox.appendChild(el('p', 'hint', 'Загрузка списка копий с «' + dest.name + '»...'));
    fetchJson('/api/v1/backups/remote-list?destination_id=' + encodeURIComponent(dest.id), { strictJson: true })
      .then(function (res) {
        if (!alive()) { return; }
        while (remoteCopiesBox.firstChild) { remoteCopiesBox.removeChild(remoteCopiesBox.firstChild); }
        var hdr = el('div', 'bak-remote-head');
        hdr.appendChild(el('strong', null, 'Копии на «' + dest.name + '» (' + (res.items || []).length + ')'));
        var hideBtn = el('button', 'small', 'Скрыть');
        hideBtn.type = 'button';
        hideBtn.addEventListener('click', function () { remoteCopiesBox.hidden = true; });
        hdr.appendChild(hideBtn);
        remoteCopiesBox.appendChild(hdr);

        var items = res.items || [];
        if (!items.length) {
          remoteCopiesBox.appendChild(el('p', 'hint', 'Резервных копий на этом хранилище пока нет.'));
          return;
        }
        items.forEach(function (it) {
          var row = el('div', 'bak-remote-item');
          var info = el('div');
          info.appendChild(el('div', 'mono', it.name));
          info.appendChild(el('div', 'hint', fmtBytes(it.size) + (it.encrypted ? ' · Зашифрован' : '')));
          var acts = el('div', 'bak-btn-row');
          var dl = el('a', 'small bak-link-btn', 'Скачать');
          dl.href = '/api/v1/backups/download?destination_id=' + encodeURIComponent(dest.id) + '&filename=' + encodeURIComponent(it.name);
          var rst = el('button', 'small primary', 'Восстановить');
          rst.type = 'button';
          rst.addEventListener('click', function () {
            rst.disabled = true;
            while (restorePreview.firstChild) { restorePreview.removeChild(restorePreview.firstChild); }
            restorePreview.appendChild(el('p', 'hint', 'Скачивание и проверка ' + it.name + '...'));
            showRestoreCard();
            postJson('/api/v1/backups/remote-inspect', {
              destination_id: dest.id,
              filename: it.name
            }).then(function (ins) {
              if (!alive()) { return; }
              rst.disabled = false;
              renderRestorePreview(ins, {});
            })['catch'](function (err) {
              if (!alive()) { return; }
              rst.disabled = false;
              if (err && err.data && err.data.needs_passphrase) {
                renderRestorePreview(err.data, {});
              } else {
                while (restorePreview.firstChild) { restorePreview.removeChild(restorePreview.firstChild); }
                restorePreview.appendChild(el('p', 'msg-err', 'Ошибка проверки: ' + (err.message || err)));
              }
            });
          });
          acts.appendChild(dl);
          acts.appendChild(rst);
          row.appendChild(info);
          row.appendChild(acts);
          remoteCopiesBox.appendChild(row);
        });
      })['catch'](function (err) {
        if (!alive()) { return; }
        while (remoteCopiesBox.firstChild) { remoteCopiesBox.removeChild(remoteCopiesBox.firstChild); }
        remoteCopiesBox.appendChild(el('p', 'msg-err', 'Не удалось получить список копий: ' + (err.message || err)));
      });
  }

  var activeDestDd = null;
  var runMsg = el('div', 'bak-msg-slot');

  function syncActiveDestCount() {
    if (activeDestDd) {
      activeDestDd.textContent = String(destinations.filter(function (d) { return d.enabled; }).length);
    }
  }

  function renderDestinationsList() {
    while (destList.firstChild) { destList.removeChild(destList.firstChild); }
    syncActiveDestCount();
    if (!destinations.length) {
      destCard.hidden = true;
      remoteCopiesBox.hidden = true;
      while (remoteCopiesBox.firstChild) { remoteCopiesBox.removeChild(remoteCopiesBox.firstChild); }
      return;
    }
    destCard.hidden = false;
    destinations.forEach(function (d, idx) {
      var item = el('div', 'bak-dest-item');
      var info = el('div', 'bak-dest-info');
      var top = el('div', 'bak-dest-top');
      top.appendChild(el('strong', null, d.name || d.id));
      var badge = el('span', 'status-pill ' + (d.enabled ? 'ok' : 'muted'), (DEST_TYPE_LABELS[d.type] || d.type) + (d.enabled ? ' · Вкл' : ' · Выкл'));
      top.appendChild(badge);
      info.appendChild(top);
      var keepStr = d.keep_last > 0 ? ('хранить ' + d.keep_last + ' копий') : 'без автоудаления';
      info.appendChild(el('div', 'hint mono', destSummaryLine(d) + ' · ' + keepStr));

      var acts = el('div', 'bak-btn-row');
      var testBtn = el('button', 'small', 'Тест');
      testBtn.type = 'button';
      testBtn.addEventListener('click', function () {
        testBtn.disabled = true;
        showFormMessage(destMsg, 'Проверка подключения к «' + d.name + '»...', 'ok');
        postJson('/api/v1/backups/test', { destination_id: d.id }).then(function (r) {
          if (!alive()) { return; }
          testBtn.disabled = false;
          showFormMessage(destMsg, 'Подключение к «' + d.name + '» успешно (копий: ' + (r.backups_count || 0) + ').', 'ok');
        })['catch'](function (err) {
          if (!alive()) { return; }
          testBtn.disabled = false;
          showFormMessage(destMsg, 'Ошибка подключения к «' + d.name + '»: ' + (err.message || err), 'err');
        });
      });

      var listBtn = el('button', 'small', 'Копии');
      listBtn.type = 'button';
      listBtn.addEventListener('click', function () { showRemoteCopies(d); });

      var editBtn = el('button', 'small', 'Изменить');
      editBtn.type = 'button';
      editBtn.addEventListener('click', function () {
        openDestinationDialog(d, function (updated) {
          var next = destinations.slice();
          next[idx] = updated;
          persistConfig({ destinations: next }, destMsg, 'Хранилище сохранено.').then(renderDestinationsList);
        });
      });

      var delBtn = el('button', 'small danger', 'Удалить');
      delBtn.type = 'button';
      delBtn.addEventListener('click', function () {
        if (!window.confirm('Удалить профиль хранилища «' + d.name + '»? Файлы на самом хранилище удалены не будут.')) { return; }
        var next = destinations.filter(function (_, i) { return i !== idx; });
        var targetMsg = next.length ? destMsg : runMsg;
        persistConfig({ destinations: next }, targetMsg, 'Хранилище удалено.').then(renderDestinationsList);
      });

      acts.appendChild(testBtn);
      acts.appendChild(listBtn);
      acts.appendChild(editBtn);
      acts.appendChild(delBtn);
      item.appendChild(info);
      item.appendChild(acts);
      destList.appendChild(item);
    });
  }
  renderDestinationsList();

  // ===== 2. Карточка состава, шифрования, расписания и уведомлений =====
  var optsCard = card('Состав, шифрование и расписание');
  var optsForm = el('form', 'bak-opts-form');

  var etcSw = makeSwitchRow(
    'bak-inc-etc',
    'Включать прочие конфиги Entware (/opt/etc)',
    'Автоматически исключаются тяжёлые geo-базы (*.dat, *.mmdb), cache.db, логи и временные файлы. Список пакетов opkg включается всегда.',
    cfg.include_entware_etc !== false
  );
  optsForm.appendChild(etcSw.row);

  var monSw = makeSwitchRow(
    'bak-inc-mon',
    'Включать историю мониторинга (monitoring/data)',
    'Может заметно увеличить размер архива (десятки мегабайт при долгом хранении).',
    !!cfg.include_monitoring_data
  );
  optsForm.appendChild(monSw.row);

  var extraWrap = el('div', 'bak-field');
  extraWrap.appendChild(el('label', null, 'Дополнительные пути внутри /opt (по одному на строку)'));
  var extraTa = document.createElement('textarea');
  extraTa.rows = 2;
  extraTa.className = 'mono';
  extraTa.placeholder = '/opt/root/.ssh';
  extraTa.value = (cfg.extra_paths || []).join('\n');
  extraWrap.appendChild(extraTa);
  optsForm.appendChild(extraWrap);

  // Шифрование
  var enc = cfg.encryption || {};
  var encSw = makeSwitchRow(
    'bak-enc-en',
    'Шифровать архивы парольной фразой (AES-256-CBC, PBKDF2)',
    'Рекомендуется для облачных хранилищ. Требует пакет openssl-util на роутере.',
    !!enc.enabled
  );
  optsForm.appendChild(encSw.row);

  var passWrap = el('div', 'bak-field');
  passWrap.appendChild(el('label', null, 'Парольная фраза для шифрования'));
  var passRow = el('div', 'bak-btn-row');
  var passInp = document.createElement('input');
  passInp.type = 'password';
  passInp.autocomplete = 'new-password';
  passInp.placeholder = enc.passphrase_set ? 'Фраза сохранена' : 'Введите фразу';
  var genBtn = el('button', 'small', 'Сгенерировать');
  genBtn.type = 'button';
  var revBtn = el('button', 'small', 'Показать текущую');
  revBtn.type = 'button';
  passRow.appendChild(passInp);
  passRow.appendChild(genBtn);
  passRow.appendChild(revBtn);
  passWrap.appendChild(passRow);
  if (enc.passphrase_set) {
    passWrap.appendChild(el('div', 'hint', 'Оставьте поле пустым, чтобы сохранить текущую фразу.'));
  }
  var passOut = el('div', 'hint mono');
  passWrap.appendChild(passOut);
  optsForm.appendChild(passWrap);

  genBtn.addEventListener('click', function () {
    postJson('/api/v1/backups/passphrase', { action: 'generate' }).then(function (r) {
      if (!alive()) { return; }
      encSw.input.checked = true;
      passInp.value = '';
      passInp.placeholder = 'Фраза сохранена';
      passOut.textContent = 'Новая фраза (сохраните в надёжном месте): ' + r.passphrase;
      markEncEnabledSaved();
    })['catch'](function (err) {
      passOut.textContent = 'Ошибка: ' + (err.message || err);
    });
  });
  revBtn.addEventListener('click', function () {
    postJson('/api/v1/backups/passphrase', { action: 'reveal' }).then(function (r) {
      if (!alive()) { return; }
      passOut.textContent = r.passphrase ? ('Текущая фраза: ' + r.passphrase) : 'Парольная фраза ещё не задана.';
    })['catch'](function (err) {
      passOut.textContent = 'Ошибка: ' + (err.message || err);
    });
  });

  // Расписание
  var sch = cfg.schedule || {};
  var schGrid = el('div', 'bak-sch-grid');
  var modeSel = document.createElement('select');
  [
    { v: 'off', l: 'Только вручную' },
    { v: 'daily', l: 'Ежедневно' },
    { v: 'weekly', l: 'Еженедельно' },
    { v: 'custom', l: 'Своё cron-выражение' }
  ].forEach(function (o) {
    var opt = document.createElement('option');
    opt.value = o.v;
    opt.textContent = o.l;
    if ((sch.mode || 'off') === o.v) { opt.selected = true; }
    modeSel.appendChild(opt);
  });
  var modeField = el('div', 'bak-field');
  modeField.appendChild(el('label', null, 'Расписание (cron)'));
  modeField.appendChild(modeSel);
  schGrid.appendChild(modeField);

  var hourInp = document.createElement('input');
  hourInp.type = 'number'; hourInp.min = '0'; hourInp.max = '23';
  hourInp.value = String(sch.hour !== undefined ? sch.hour : 4);
  var hourField = el('div', 'bak-field');
  hourField.appendChild(el('label', null, 'Час (0-23)'));
  hourField.appendChild(hourInp);
  schGrid.appendChild(hourField);

  var minInp = document.createElement('input');
  minInp.type = 'number'; minInp.min = '0'; minInp.max = '59';
  minInp.value = String(sch.minute !== undefined ? sch.minute : 0);
  var minField = el('div', 'bak-field');
  minField.appendChild(el('label', null, 'Минута (0-59)'));
  minField.appendChild(minInp);
  schGrid.appendChild(minField);

  var wdSel = document.createElement('select');
  WEEKDAYS.forEach(function (w) {
    var opt = document.createElement('option');
    opt.value = String(w.v);
    opt.textContent = w.l;
    if (Number(sch.weekday || 0) === w.v) { opt.selected = true; }
    wdSel.appendChild(opt);
  });
  var wdField = el('div', 'bak-field');
  wdField.appendChild(el('label', null, 'День недели'));
  wdField.appendChild(wdSel);
  schGrid.appendChild(wdField);

  var cronInp = document.createElement('input');
  cronInp.type = 'text';
  cronInp.className = 'mono';
  cronInp.placeholder = '0 4 * * *';
  cronInp.value = sch.cron || '0 4 * * *';
  var cronField = el('div', 'bak-field');
  cronField.appendChild(el('label', null, 'Cron (5 полей)'));
  cronField.appendChild(cronInp);
  schGrid.appendChild(cronField);

  function syncSchVisibility() {
    var m = modeSel.value;
    hourField.hidden = !(m === 'daily' || m === 'weekly');
    minField.hidden = !(m === 'daily' || m === 'weekly');
    wdField.hidden = (m !== 'weekly');
    cronField.hidden = (m !== 'custom');
  }
  modeSel.addEventListener('change', syncSchVisibility);
  syncSchVisibility();
  optsForm.appendChild(schGrid);

  // Уведомления
  var ntf = cfg.notifications || {};
  var ntfErrSw = makeSwitchRow('bak-ntf-err', 'Уведомлять об ошибках бэкапа (Telegram / Webhook)', null, ntf.on_error !== false);
  var ntfOkSw = makeSwitchRow('bak-ntf-ok', 'Уведомлять и об успешных копиях', null, !!ntf.on_success);
  optsForm.appendChild(ntfErrSw.row);
  optsForm.appendChild(ntfOkSw.row);

  var optsMsg = el('div', 'bak-msg-slot');
  optsForm.appendChild(optsMsg);

  var saveOptsBtn = el('button', 'submit', 'Сохранить настройки');
  saveOptsBtn.type = 'submit';
  optsForm.appendChild(saveOptsBtn);

  function optsSnapArr() {
    return [
      etcSw.input.checked,
      monSw.input.checked,
      extraTa.value,
      encSw.input.checked,
      passInp.value,
      modeSel.value,
      hourInp.value,
      minInp.value,
      wdSel.value,
      cronInp.value,
      ntfErrSw.input.checked,
      ntfOkSw.input.checked
    ];
  }
  function optsSnap() { return JSON.stringify(optsSnapArr()); }
  var savedOpts = optsSnap();
  var savingOpts = false;
  function syncOptsSave() { saveOptsBtn.disabled = savingOpts || optsSnap() === savedOpts; }
  function markEncEnabledSaved() {
    try {
      var arr = JSON.parse(savedOpts);
      arr[3] = true;
      arr[4] = '';
      savedOpts = JSON.stringify(arr);
    } catch (_) {}
    syncOptsSave();
  }
  optsForm.addEventListener('input', syncOptsSave);
  optsForm.addEventListener('change', syncOptsSave);
  syncOptsSave();

  optsForm.addEventListener('submit', function (ev) {
    ev.preventDefault();
    if (savingOpts || saveOptsBtn.disabled) { return; }
    savingOpts = true;
    syncOptsSave();
    var extra = extraTa.value.split('\n').map(function (s) { return s.trim(); }).filter(Boolean);
    var patch = {
      include_entware_etc: etcSw.input.checked,
      include_monitoring_data: monSw.input.checked,
      extra_paths: extra,
      encryption: {
        enabled: encSw.input.checked,
        passphrase: passInp.value
      },
      schedule: {
        mode: modeSel.value,
        hour: parseInt(hourInp.value, 10) || 0,
        minute: parseInt(minInp.value, 10) || 0,
        weekday: parseInt(wdSel.value, 10) || 0,
        cron: cronInp.value.trim()
      },
      notifications: {
        enabled: ntfErrSw.input.checked || ntfOkSw.input.checked,
        on_error: ntfErrSw.input.checked,
        on_success: ntfOkSw.input.checked
      }
    };
    persistConfig(patch, optsMsg, 'Настройки резервного копирования сохранены.').then(function () {
      passInp.value = '';
      savingOpts = false;
      savedOpts = optsSnap();
      syncOptsSave();
    }, function () {
      savingOpts = false;
      syncOptsSave();
    });
  });

  optsCard.appendChild(optsForm);

  // ===== 4. История запусков =====
  var histCard = card('История запусков');
  if (!hist.length) {
    histCard.appendChild(el('p', 'hint', 'Запусков резервного копирования ещё не было.'));
  } else {
    var table = el('table', 'bak-hist-table');
    var thead = document.createElement('thead');
    var htr = document.createElement('tr');
    ['Время', 'Статус', 'Размер', 'Хранилища'].forEach(function (h) {
      htr.appendChild(el('th', null, h));
    });
    thead.appendChild(htr);
    table.appendChild(thead);
    var tbody = document.createElement('tbody');
    hist.slice(0, 15).forEach(function (item) {
      var tr = document.createElement('tr');
      tr.appendChild(el('td', 'mono', fmtTs(item.ts)));
      var stCls = item.status === 'ok' ? 'ok' : (item.status === 'partial' ? 'warn' : 'err');
      var stTd = document.createElement('td');
      stTd.appendChild(el('span', 'status-pill ' + stCls, item.status || 'error'));
      tr.appendChild(stTd);
      tr.appendChild(el('td', 'mono', item.size_bytes ? fmtBytes(item.size_bytes) : '-'));
      var dstNames = (item.destinations || []).map(function (d) {
        return d.name + (d.ok ? ' (ok)' : ' (ошибка)');
      }).join(', ') || (item.error || 'локально');
      tr.appendChild(el('td', null, dstNames));
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    var scroll = el('div', 'bak-hist-scroll');
    scroll.appendChild(table);
    histCard.appendChild(scroll);
  }

  mainCol.appendChild(destCard);
  mainCol.appendChild(restoreCard);
  mainCol.appendChild(optsCard);
  mainCol.appendChild(histCard);

  // ===== Правая колонка: управление, зависимости, чистая флешка =====
  var ctrlCard = card('Управление');
  ctrlCard.classList.add('bak-ctrl-card');
  var last = hist[0] || null;
  var summary = el('dl', 'settings-summary-list');
  function addMeta(k, v) {
    summary.appendChild(el('dt', null, k));
    var dd = el('dd', 'mono', v);
    summary.appendChild(dd);
    return dd;
  }
  addMeta('Последний запуск', last ? fmtTs(last.ts) : 'Нет');
  addMeta('Статус', last ? String(last.status || '-') : '-');
  addMeta('Размер архива', last && last.size_bytes ? fmtBytes(last.size_bytes) : '-');
  activeDestDd = addMeta('Активных хранилищ', String(destinations.filter(function (d) { return d.enabled; }).length));
  ctrlCard.appendChild(summary);

  ctrlCard.appendChild(runMsg);

  var ctrlBtns = el('div', 'bak-ctrl-btns');
  var runBtn = el('button', 'submit', 'Создать бэкап сейчас');
  runBtn.type = 'button';
  runBtn.addEventListener('click', function () {
    runBtn.disabled = true;
    showFormMessage(runMsg, 'Сборка архива в /tmp и отправка...', 'ok');
    postJson('/api/v1/backups/run', {}).then(function (r) {
      if (!alive()) { return; }
      runBtn.disabled = false;
      showFormMessage(runMsg, 'Готово: ' + (r.filename || '') + ' (' + fmtBytes(r.size_bytes) + ')', 'ok');
      setTimeout(reloadPage, 900);
    })['catch'](function (err) {
      if (!alive()) { return; }
      runBtn.disabled = false;
      showFormMessage(runMsg, 'Ошибка: ' + (err.message || err), 'err');
    });
  });

  var dlNow = el('a', 'small bak-link-btn bak-dl-btn', 'Скачать локальную копию');
  dlNow.href = '/api/v1/backups/download';

  var addDestBtn = el('button', 'small', 'Добавить хранилище');
  addDestBtn.type = 'button';
  addDestBtn.addEventListener('click', function () {
    openDestinationDialog(null, function (created) {
      var next = destinations.concat([created]);
      persistConfig({ destinations: next }, runMsg, 'Хранилище добавлено.').then(renderDestinationsList);
    });
  });

  var restoreBtn = el('button', 'small', 'Восстановить из архива');
  restoreBtn.type = 'button';
  restoreBtn.addEventListener('click', function () { fileInp.click(); });

  var restoreHelp = el('details', 'bak-restore-help');
  restoreHelp.appendChild(el('summary', null, 'Форматы и проверка'));
  restoreHelp.appendChild(el('p', 'hint', 'Поддерживаются .tar.gz и .tar.gz.enc. Перед записью проверяется SHA-256. По умолчанию создаётся страховочная копия в /tmp.'));

  ctrlBtns.appendChild(runBtn);
  ctrlBtns.appendChild(dlNow);
  ctrlBtns.appendChild(addDestBtn);
  ctrlBtns.appendChild(restoreBtn);
  ctrlBtns.appendChild(fileInp);
  ctrlBtns.appendChild(restoreHelp);
  ctrlCard.appendChild(ctrlBtns);
  sideCol.appendChild(ctrlCard);

  // Зависимости
  var depCard = card('Зависимости на роутере');
  var depLog = el('pre', 'bak-dep-log mono');
  depLog.hidden = true;

  function addDepRow(key, pkgName, label) {
    var d = deps[key] || {};
    var row = el('div', 'bak-dep-row');
    var left = el('div');
    left.appendChild(el('strong', null, label));
    left.appendChild(el('div', 'hint mono', d.installed ? (d.version || d.path || 'установлен') : 'не установлен'));
    row.appendChild(left);
    if (d.installed) {
      row.appendChild(el('span', 'status-pill ok', 'OK'));
    } else if (deps.opkg_available) {
      var ib = el('button', 'small primary', 'Установить');
      ib.type = 'button';
      ib.addEventListener('click', function () {
        if (!window.confirm('Установить пакет ' + pkgName + ' через opkg?')) { return; }
        ib.disabled = true;
        depLog.hidden = false;
        depLog.textContent = 'Установка ' + pkgName + ' через opkg...';
        postJson('/api/v1/backups/install-dep', { package: pkgName }).then(function (r) {
          if (!alive()) { return; }
          depLog.textContent = r.log || 'Пакет установлен.';
          setTimeout(reloadPage, 1000);
        })['catch'](function (err) {
          if (!alive()) { return; }
          ib.disabled = false;
          depLog.textContent = (err && err.data && err.data.log) || ('Ошибка: ' + (err.message || err));
        });
      });
      row.appendChild(ib);
    } else {
      row.appendChild(el('span', 'status-pill warn', 'SSH'));
    }
    depCard.appendChild(row);
    if (!d.installed && d.install_cmd) {
      depCard.appendChild(el('div', 'hint mono', 'SSH: ' + d.install_cmd));
    }
  }
  addDepRow('rclone', 'rclone', 'rclone (SMB, WebDAV, S3, облака)');
  addDepRow('openssl', 'openssl-util', 'openssl (шифрование архивов)');
  depCard.appendChild(depLog);
  sideCol.appendChild(depCard);

  // Памятка чистой флешки
  var drCard = card('Восстановление на чистой флешке');
  drCard.appendChild(el('p', 'hint', 'После установки чистого Entware скопируйте архив на роутер и запустите автономный скрипт (работает без Python):'));
  var cmdBox = el('pre', 'bak-cmd-box mono', state.restore_cmd || 'sh /opt/etc/mihomo-speedtest/backup/backup_restore.sh /tmp/mst-backup.tar.gz.enc');
  drCard.appendChild(cmdBox);
  sideCol.appendChild(drCard);

  layout.appendChild(mainCol);
  layout.appendChild(sideCol);
  app.appendChild(layout);
}
