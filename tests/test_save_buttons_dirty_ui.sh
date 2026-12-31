#!/bin/sh
# Проверка, что все кнопки сохранения в веб-панели выключены до внесения
# изменений и активируются только после правки полей.
set -eu

REPO_DIR="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"

node --input-type=commonjs - "$REPO_DIR" <<'EOF'
const fs = require('fs');
const path = require('path');

const repo = process.argv[2];
function read(rel) {
  return fs.readFileSync(path.join(repo, rel), 'utf8');
}
function assert(cond, msg) {
  if (!cond) {
    console.error('FAIL:', msg);
    process.exit(1);
  }
}

// 1. Система -> Быстрый пул: Сохранить и Сохранить и запустить
const settings = read('web/stats_app_settings.js');
assert(settings.includes('var dis = saving || snapshot() === saved;'),
  'Быстрый пул: syncSave сравнивает snapshot() с saved');
assert(settings.includes('saveBtn.disabled = dis;') && settings.includes('saveRunBtn.disabled = dis;'),
  'Быстрый пул: обе кнопки сохранения привязаны к syncSave');
assert(settings.includes("form.addEventListener('change', updateSummary);"),
  'Быстрый пул: change обновляет состояние кнопок');

// 2. Система -> Мониторинг: Профиль/DIRECT и Радар
assert(settings.includes('syncProfSave = function () { profSaveBtn.disabled = busyProfile || profSnap() === savedProf; };'),
  'Мониторинг: кнопка профиля/DIRECT привязана к profSnap()');
assert(settings.includes('function syncRadarSave() { radSaveBtn.disabled = busyRadar || radarSnap() === savedRadar; }'),
  'Мониторинг: кнопка радара привязана к radarSnap()');
assert(settings.includes('savedRadar = submitted;'),
  'Мониторинг: после сохранения радара снимок обновляется');

// 3. Система -> Уведомления: Сохранить настройки
assert(settings.includes('function syncNotifSave() { saveBtn.disabled = savingNotif || notifSnap() === savedNotif; }'),
  'Уведомления: кнопка сохранения привязана к notifSnap()');
assert(settings.includes('[tgToken, whUrl, whSecInp].forEach'),
  'Уведомления: секретные поля тоже активируют кнопку сохранения');

// 4. Система -> Обновления: Сохранить настройки (уже было)
const updates = read('web/stats_app_updates.js');
assert(updates.includes('function syncSave() { saveBtn.disabled = saving || snapshot() === saved; }'),
  'Обновления: кнопка сохранения привязана к snapshot()');

// 5. Система -> Бэкапы: Сохранить настройки и диалог редактирования хранилища
const backups = read('web/stats_app_backups.js');
assert(backups.includes('function syncOptsSave() { saveOptsBtn.disabled = savingOpts || optsSnap() === savedOpts; }'),
  'Бэкапы: кнопка настроек привязана к optsSnap()');
assert(backups.includes('function syncDestSave() {') && backups.includes('saveBtn.disabled = destSnap() === savedDest;'),
  'Бэкапы: кнопка Сохранить в диалоге редактирования хранилища привязана к destSnap()');

// 6. Система -> Файлы: Сохранить
const files = read('web/stats_app_files.js');
assert(files.includes('fm.savedContent = data.content;') && files.includes('save.disabled = true;'),
  'Файлы: кнопка Сохранить выключена до правок');
assert(files.includes('fm.dirty = curVal === null ? true : curVal !== fm.savedContent;'),
  'Файлы: dirty снимается при возврате к исходному тексту');

// 7. Конфиг -> YAML: Сохранить и применить (основная и полноэкранная)
const config = read('web/stats_app_config.js');
assert(config.includes('var dis = isBusy || !(view.dirty || migrationSchema !== null);'),
  'Конфиг YAML: кнопка сохранения зависит от view.dirty / migrationSchema');
assert(config.includes('nav.setSaveDisabled(dis);'),
  'Конфиг YAML: полноэкранная кнопка сохранения синхронизирована');

// 8. Конфиг -> Конструктор: Устройство и редактирование подписки
const mods = read('web/stats_app_constructor_modules.js');
assert(mods.includes('function syncDeviceSave()') && mods.includes('save.disabled = isBusy || !dirty;'),
  'Конструктор -> Устройство: кнопка Сохранить устройство зависит от isDeviceDirty()');
assert(mods.includes('function syncSubSave()') && mods.includes('main.disabled = detect.disabled || subSnap() === savedSub;'),
  'Конструктор -> Подписки: кнопка Сохранить при редактировании зависит от subSnap()');

// 9. Диагностика: Сохранить список доменов
const diag = read('web/stats_app_diag.js');
assert(diag.includes('function syncSaveList() { saveBtn.disabled = savingList || listTa.value === savedText; }'),
  'Диагностика: кнопка Сохранить список доменов зависит от savedText');

// 10. Конструктор (главная) и XKeen (уже были)
const ctor = read('web/stats_app_constructor.js');
assert(ctor.includes('applyBtn.disabled = !list.length || !!rulesErr.textContent || problems.length > 0;'),
  'Конструктор: Проверить и применить выключена без изменений');
const xkeen = read('web/stats_app_xkeen.js');
assert(xkeen.includes('save.disabled = !keys.length || errs || !!xk.saving;'),
  'XKeen: Сохранить и перезапустить выключена без изменений');

console.log('OK test_save_buttons_dirty_ui');
EOF
