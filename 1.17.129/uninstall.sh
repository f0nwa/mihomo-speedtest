#!/bin/sh
# Полностью деинсталлирует проект mihomo-speedtest, установленный install.sh
# (и, если найден бэкап, откатывает config.yaml к состоянию до последнего
# запуска setup.sh). Сам mihomo/XKeen не устанавливался этим проектом и не
# удаляется - трогается только то, что относится к проекту.
#
# Снос полный и намеренный: удаляются вообще все файлы проекта, включая
# version_check.sh, setup.sh, update.sh и сам себя/install.sh - после
# uninstall.sh переустановка всегда идёт через bootstrap install.sh
# (curl ... | sh, свежая закачка с GitHub), а не подхватом локальных
# файлов. Это НЕ отменяет офлайн-переустановку как таковую: пока проект не
# деинсталлирован, "sh install.sh" без сети на месте работает как и
# раньше (см. install.sh) - uninstall.sh просто ставит чёткую границу,
# после которой офлайн-путь закономерно недоступен.
#
# Список удаляемых файлов - $INSTALLED_MANIFEST_PATH (пишет install.sh
# после установки/bootstrap, см. install.sh:bootstrap_selfinstall) - это
# точное отражение того, что реально стоит на диске. Если файла нет
# (установка до этого изменения, ни разу не обновлялись через update.sh) -
# запасной список FALLBACK_PROJECT_FILES ниже. См. project_files_to_remove().
#
# Проверка версий (version_check.sh) сюда намеренно не подключается:
# в отличие от установки, деинсталляция должна работать и на роутере
# с версиями ниже минимума из AGENTS.md - например, если владелец решил
# откатиться именно из-за несовместимости.
#
# Порядок действий: подтверждение -> остановка веб-службы статистики ->
# снятие cron-строк -> откат config.yaml (если есть бэкап setup.sh) ->
# удаление всех файлов проекта (включая install.sh/uninstall.sh и
# служебное состояние обновлятора) -> по запросу (PURGE_DATA=1) удаление
# журналов/истории/веб-статики. Каждый шаг использует rm -f/-rf и безопасен
# при повторном запуске на уже деинсталлированном каталоге.
set -eu

DIR=${DIR:-/opt/etc/mihomo-speedtest}
BIN=${BIN:-/opt/sbin/mihomo}
API_MAIN=${API_MAIN:-127.0.0.1:9090}
MIHOMO_DIR=${MIHOMO_DIR:-/opt/etc/mihomo}
CONFIG=${CONFIG:-$MIHOMO_DIR/config.yaml}
INSTALLED_SCRIPT=${INSTALLED_SCRIPT:-$DIR/speedtest2.sh}
UPDATE_CHECK_SCRIPT=${UPDATE_CHECK_SCRIPT:-$DIR/stats_update.sh}
STATS_UPDATE_RUNTIME_DIR=${STATS_UPDATE_RUNTIME_DIR:-/tmp/mihomo-speedtest-update}
STATS_SERVICE_DEST=${STATS_SERVICE_DEST:-$DIR/stats_service.sh}
INITD_DIR=${INITD_DIR:-/opt/etc/init.d}
INITD_SCRIPT=${INITD_SCRIPT:-$INITD_DIR/S80speedtest-stats}
STATS_SERVICE_RUNTIME_DIR=${STATS_SERVICE_RUNTIME_DIR:-/tmp/mihomo-speedtest-stats}
STATS_AUTH_RUNTIME_DIR=${STATS_AUTH_RUNTIME_DIR:-/tmp/mihomo-speedtest-auth}
LIVE_LOG_DIR=${LIVE_LOG_DIR:-/tmp/mihomo-speedtest-live}   # живой журнал вкладки «Журнал» (см. say() в speedtest2.sh)
STATS_PROGRESS=${STATS_PROGRESS:-/tmp/mihomo-speedtest-progress.json}   # прогресс текущего прогона (см. write_progress() в speedtest2.sh)
STATS_HTTP_DIR=${STATS_HTTP_DIR:-$DIR/stats_www}
UPDATE_STATE_DIR=${UPDATE_STATE_DIR:-$DIR/.update}
INSTALLED_MANIFEST_PATH=${INSTALLED_MANIFEST_PATH:-$UPDATE_STATE_DIR/installed-manifest.txt}
# 1 - не спрашивать подтверждения (для запуска по SSH одной командой).
SKIP_CONFIRM=${SKIP_CONFIRM:-0}
# 1 - не трогать config.yaml, даже если рядом есть бэкап setup.sh.
SKIP_CONFIG_REVERT=${SKIP_CONFIG_REVERT:-0}
# 1 - откатывать config.yaml не к самому свежему бэкапу *.bak, а к самому
# РАННЕМУ из тех бэкапов, где ещё нет провайдера "fast" (группы, которую
# ведёт speedtest2.sh - см. has_fast_group()/find_backup_before_fast()).
REVERT_BEFORE_FAST=${REVERT_BEFORE_FAST:-0}
# 1 - дополнительно удалить журналы, историю замеров и веб-статику
# статистики (по умолчанию они остаются на диске).
PURGE_DATA=${PURGE_DATA:-0}

# Полный набор файлов проекта (все 5 компонентов из release/components.txt) -
# всегда объединяется с $INSTALLED_MANIFEST_PATH в project_files_to_remove()
# (не запасной вариант "если манифеста нет" - манифест может быть неполным,
# см. комментарий там). Не включает $STATS_SERVICE_DEST/$INITD_SCRIPT - у
# них свои переменные с возможным переопределением пути, удаляются отдельно
# в remove_project_files(). Включает stats_init.sh как файл ПОД $DIR - его
# манифестный dest (release/components.txt) - $INITD_SCRIPT, а не $DIR, так
# что из манифеста путь $DIR/stats_init.sh не появится никогда: это чисто
# промежуточный артефакт bootstrap (докачивается в $DIR/$SELFDIR, оттуда уже
# install_files() копирует его в $INITD_SCRIPT) - без явного перечисления
# здесь оставался бы на роутере вечно (найдено при реальном тесте).
# VERSIONS в релизы больше не входит (файл удалённого самообновления
# speedtest2.sh --check-update), но остаётся в списке, чтобы удаление
# убирало его и со старых установок.
FALLBACK_PROJECT_FILES="speedtest2.sh prep.awk providers.awk node_stats_update.awk sub_convert.awk
render_stats.awk stats_cgi.sh stats_local_dns.sh stats_run.sh stats_update.sh stats_httpd.py stats_auth.py stats_auth.sh
stats_index.html stats_style.css stats_app.js stats_app_core.js stats_app_activity.js stats_app_stats.js stats_app_settings.js stats_app_updates.js stats_app_log.js stats_app_config.js stats_app_xkeen.js stats_app_diag.js stats_app_monitoring.js stats_app_backups.js stats_app_files.js stats_app_components.js stats_app_constructor.js stats_app_constructor_model.js stats_app_constructor_modules.js stats_app_constructor_modules_model.js stats_chart.js render_progress.awk stats_init.sh
stats_system.sh stats_config.sh stats_xkeen.sh stats_diag.sh diag.awk stats_components.sh stats_constructor.sh stats_codemirror.js stats_codemirror.css stats_files.py
uninstall.sh VERSIONS install.sh version_check.sh local_dns_check.sh ui.sh netcheck.sh update_interactive.sh mihomo-speedtest.sh
migrate_config.sh migrate_config.awk config_diff.awk setup.sh detect_ua.sh render_config.awk fast_wg.awk wg_import.awk existing_config.awk config.example.yaml render_services.awk services.default.tsv config_to_state.awk constructor_build.sh reset_config.sh rule-catalog.tsv icon-catalog.tsv
update_transaction.sh update_prepare.sh update.sh update_plan.awk"

# Общее оформление вывода (installer/ui.sh). На роутере библиотека лежит в
# $DIR рядом с uninstall.sh; при запуске из клона репозитория - рядом со
# скриптом; в старой установке её может не быть вовсе - тогда короткие
# plain-заглушки: деинсталляция никогда не должна падать из-за оформления.
# ui.sh удаляется самим uninstall.sh (remove_project_files), но функции уже
# загружены в оболочку, так что вызовы после удаления файла работают.
# Значения по умолчанию - чтобы функции, вызванные напрямую (тесты с
# UNINSTALL_LIB_ONLY=1, без ui_init), не падали под `set -u`.
UI_LOG=${UI_LOG:-/opt/var/log/mihomo-speedtest-install.log}
UI_MODE=${UI_MODE:-plain}
UI_COLS=${UI_COLS:-80}
: "${UI_C_ACC=}" "${UI_C_OK=}" "${UI_C_ERR=}" "${UI_C_WARN=}" "${UI_C_DIM=}" "${UI_C_B=}" "${UI_C_0=}"
UI_G_OK=${UI_G_OK:-[OK]}; UI_G_ERR=${UI_G_ERR:-[!!]}; UI_G_WARN=${UI_G_WARN:-[!]}
UI_G_BAR=${UI_G_BAR:-|}; UI_SLEEP=${UI_SLEEP:-sleep 1}
if [ -f "$DIR/ui.sh" ]; then
  . "$DIR/ui.sh"
elif [ -f "$(dirname "$0")/ui.sh" ]; then
  . "$(dirname "$0")/ui.sh"
else
  ui_init() { :; }
  ui_log() { :; }
  ui_banner() { printf '== %s - %s ==\n' "$1" "$2" >&2; }
  ui_ok() { printf '[OK] %s\n' "$1" >&2; }
  ui_fail() { printf '[!!] %s\n' "$1" >&2; }
  ui_warn() { printf '[!] %s\n' "$1" >&2; }
  ui_done() { printf '[OK] %s\n' "$1" >&2; }
  ui_ask() { printf '[??] %s: ' "$1" >&2; }
  ui_note() { while IFS= read -r _l || [ -n "$_l" ]; do printf '| %s\n' "$_l" >&2; done; }
fi

atomic_install() {
  src=$1
  dst=$2
  dstdir=${dst%/*}
  dstbase=${dst##*/}
  tmp=$dstdir/.$dstbase.$$
  if ! cp "$src" "$tmp"; then rm -f "$tmp"; return 1; fi
  if ! mv "$tmp" "$dst"; then rm -f "$tmp"; return 1; fi
}

pid_alive() {
  p=$(cat "$1" 2>/dev/null) || return 1
  case "$p" in
    ''|*[!0-9]*) return 1 ;;
  esac
  kill -0 "$p" 2>/dev/null
}

confirm() {
  [ "$SKIP_CONFIRM" = 1 ] && return 0
  # Перечень того, что будет сделано, - одним блоком; вопрос после него.
  {
    echo "Будут остановлена веб-служба статистики, сняты cron-записи,"
    echo "удалены ВСЕ файлы проекта в $DIR (включая install.sh/uninstall.sh) и $UPDATE_STATE_DIR,"
    echo "а также ссылка mihomo-speedtest в /opt/sbin и /opt/bin."
    if [ "$SKIP_CONFIG_REVERT" != 1 ] && [ -f "$CONFIG" ]; then
      echo "Если рядом с $CONFIG найден бэкап setup.sh (*.bak), config.yaml будет откачен к нему, а текущий config.yaml сохранён своим бэкапом; xkeen перезапустится."
    fi
    if [ "$PURGE_DATA" = 1 ]; then
      echo "PURGE_DATA=1 - также будут удалены журналы, история замеров, веб-статика статистики и учётные данные веб-интерфейса (логин и пароль)."
    fi
  } | ui_note warn
  ui_ask "Продолжить? [y/N]"
  # Под "curl ... | sh" стандартный ввод занят телом самого uninstall.sh -
  # без переоткрытия от терминала read -r ниже сразу получит EOF, и
  # деинсталляция молча отменится (безопасный отказ, но не то, чего хочет
  # человек за интерактивным терминалом). Редиректим саму команду read на
  # /dev/tty точечно (а не весь stdin интерпретатора через "exec <
  # /dev/tty") - так надёжнее: не зависит от того, как конкретный sh
  # продолжает читать оставшийся текст ЭТОГО ЖЕ скрипта после глобальной
  # смены fd 0 (на BusyBox ash это оказалось ненадёжно на практике).
  if [ -t 0 ]; then
    read -r ans || ans=""
  elif (exec < /dev/tty) 2>/dev/null; then
    # /dev/tty реально открывается (проверено пробным exec в подшелле,
    # его неудача не фатальна для основного скрипта) - читаем ответ прямо
    # оттуда, точечным редиректом самой команды read.
    read -r ans < /dev/tty || ans=""
  else
    # /dev/tty недоступен (нет управляющего терминала - обычное дело в
    # автоматизации/тестах и, как показала практика на одном из роутеров,
    # иногда и в реальной SSH-сессии на BusyBox) - откатываемся на
    # исходный stdin как раньше: при "printf 'y' | sh uninstall.sh" это
    # рабочий сценарий, при "curl ... | sh" стандартный ввод к этому
    # моменту уже исчерпан телом скрипта - EOF и штатная отмена.
    read -r ans || ans=""
  fi
  case "$ans" in
    [Yy]*) return 0 ;;
    *) ui_warn "Отменено, ничего не изменено"; return 1 ;;
  esac
}

stop_service() {
  if [ -x "$INITD_SCRIPT" ]; then
    if "$INITD_SCRIPT" stop >/dev/null 2>&1; then
      ui_ok "Служба остановлена"
    else
      ui_warn "$INITD_SCRIPT stop не удался, продолжаю"
    fi
    return 0
  fi
  # init-скрипт уже отсутствует (или так и не был установлен), но
  # supervisor мог остаться запущенным с прошлой сессии - гасим напрямую
  # по тем же pid-файлам, что использует do_stop() в stats_init.sh.
  sup_pidfile=$STATS_SERVICE_RUNTIME_DIR/supervisor.pid
  http_pidfile=$STATS_SERVICE_RUNTIME_DIR/httpd.pid
  if pid_alive "$sup_pidfile"; then
    kill "$(cat "$sup_pidfile")" 2>/dev/null || true
    sleep 1
  fi
  if pid_alive "$http_pidfile"; then
    kill "$(cat "$http_pidfile")" 2>/dev/null || true
  fi
  rm -f "$sup_pidfile" "$http_pidfile" "$http_pidfile.addr"
  # Останавливаем независимую службу мониторинга, если она была запущена.
  for mon_init in "$INITD_DIR/S81speedtest-monitoring" "$DIR/monitoring_init.sh"; do
    if [ -f "$mon_init" ]; then
      sh "$mon_init" stop >/dev/null 2>&1 || true
      break
    fi
  done
  rm -f "$INITD_DIR/S81speedtest-monitoring" "$DIR/monitoring_init.sh"
  rm -rf "$DIR/monitoring" "$DIR/backup"
  rm -f /opt/etc/cron.d/mihomo-speedtest-backup
  ui_ok "Служба остановлена"
}

remove_cron() {
  current=$(crontab -l 2>/dev/null || true)
  if [ -z "$current" ] || ! printf '%s\n' "$current" | grep -qF "$INSTALLED_SCRIPT"; then
    return 0
  fi
  filtered=$(printf '%s\n' "$current" | grep -vF "$INSTALLED_SCRIPT" || true)
  printf '%s\n' "$filtered" | crontab -
  ui_log "cron-строка для $INSTALLED_SCRIPT удалена"
}

remove_update_cron() {
  current=$(crontab -l 2>/dev/null || true)
  if [ -z "$current" ] || ! printf '%s\n' "$current" | grep -qF "$UPDATE_CHECK_SCRIPT"; then
    return 0
  fi
  filtered=$(printf '%s\n' "$current" | grep -vF "$UPDATE_CHECK_SCRIPT" || true)
  printf '%s\n' "$filtered" | crontab -
  ui_log "cron-строка для $UPDATE_CHECK_SCRIPT удалена"
}

# Отпечаток группы "fast" (proxy-providers -> fast -> path: ./fast.yaml,
# см. config.example.yaml) - именно этот провайдер speedtest2.sh ведёт
# автоматически, а не любое упоминание слова "fast" (например, в
# fastly@domain/fastly@ipcidr среди правил).
has_fast_group() {
  grep -qE '^[[:space:]]*path:[[:space:]]*[^[:space:]]*/?fast\.yaml[[:space:]]*$' "$1" 2>/dev/null
}

# Среди $CONFIG.*.bak (имена вида config.yaml.YYYY-MM-DD_HHMMSS.bak - глоб
# перебирает их в хронологическом порядке) - самый РАННИЙ бэкап, где
# группы fast ещё нет. Не самый свежий из pre-fast: цель -
# гарантированно чистое, самое старое известное состояние до того, как
# fast появилась вообще, а не последнее состояние перед самим её
# появлением. Как только нашли первый подходящий - выходим, дальше не
# смотрим (более новые pre-fast бэкапы, если они есть, не нужны).
find_backup_before_fast() {
  for b in "$CONFIG".*.bak; do
    [ -f "$b" ] || continue
    if ! has_fast_group "$b"; then
      printf '%s\n' "$b"
      return 0
    fi
  done
}

revert_config() {
  [ "$SKIP_CONFIG_REVERT" = 1 ] && return 0
  [ -f "$CONFIG" ] || return 0

  if [ "$REVERT_BEFORE_FAST" = 1 ]; then
    latest=$(find_backup_before_fast)
    if [ -z "$latest" ]; then
      ui_warn "REVERT_BEFORE_FAST=1, но среди бэкапов $CONFIG.*.bak нет ни одного без группы fast - config.yaml оставлен как есть"
      return 0
    fi
  else
    latest=""
    for b in "$CONFIG".*.bak; do
      [ -f "$b" ] || continue
      latest=$b
    done
    if [ -z "$latest" ]; then
      ui_warn "Рядом с $CONFIG нет бэкапов setup.sh (*.bak) - config.yaml оставлен как есть, providers/proxies надстройки при необходимости нужно убрать вручную"
      return 0
    fi
  fi

  ui_log "Найден бэкап $latest, проверяю mihomo -t"
  if ! "$BIN" -t -d "$MIHOMO_DIR" -f "$latest" >/dev/null 2>&1; then
    ui_warn "$latest не проходит mihomo -t, config.yaml не тронут"
    return 0
  fi

  own_backup="$CONFIG.$(date '+%Y-%m-%d_%H%M%S').bak"
  if ! cp "$CONFIG" "$own_backup"; then
    ui_warn "не удалось сохранить $own_backup, config.yaml не тронут"
    return 0
  fi
  ui_log "Текущий config.yaml сохранён в $own_backup"

  if ! atomic_install "$latest" "$CONFIG"; then
    ui_warn "не удалось записать $CONFIG из $latest"
    return 0
  fi
  ui_ok "config.yaml откачен к $latest (текущий сохранён в $own_backup)"

  xkeen -restart
  i=0
  while [ "$i" -lt 20 ]; do
    curl -s -m 2 "http://$API_MAIN/version" >/dev/null 2>&1 && break
    sleep 1; i=$((i + 1))
  done
  if ! curl -s -m 2 "http://$API_MAIN/version" >/dev/null 2>&1; then
    ui_warn "mihomo не поднялся после xkeen -restart, проверьте $CONFIG вручную"
  fi
}

# Абсолютные пути всех файлов проекта, один на строку: объединение
# $INSTALLED_MANIFEST_PATH (если он есть - см. install.sh:bootstrap_selfinstall)
# и FALLBACK_PROJECT_FILES - см. комментарий внутри функции, почему не "или/или".
project_files_to_remove() {
  # Манифест может оказаться устаревшим или неполным: update_transaction.sh
  # переписывает в нём декларации только "выбранных" в конкретном прогоне
  # обновления компонентов, остальные могут остаться от более раннего
  # состояния (или отсутствовать, если этот компонент вообще ни разу не
  # обновлялся через update.sh). Поэтому берём ОБЪЕДИНЕНИЕ манифеста (если
  # есть) и полного запасного списка - лишний rm -f по несуществующему
  # пути безвреден, а недостача в одном источнике покрывается другим.
  if [ -f "$INSTALLED_MANIFEST_PATH" ]; then
    awk -F'|' '$1=="FILE"{print $4}' "$INSTALLED_MANIFEST_PATH"
  fi
  for f in $FALLBACK_PROJECT_FILES; do
    printf '%s\n' "$DIR/$f"
  done
}

remove_mihomo_speedtest_symlink() {
  # Удаляет /opt/sbin/mihomo-speedtest или /opt/bin/mihomo-speedtest, но
  # только если это символическая ссылка именно на $DIR/mihomo-speedtest.sh -
  # посторонний файл/ссылка по тому же имени не трогается. install.sh мог
  # создать ссылку в любом из двух каталогов в зависимости от того, что
  # было доступно на момент установки (ensure_mihomo_speedtest_symlink()) -
  # проверяем оба, а не только /opt/sbin.
  own_target=$DIR/mihomo-speedtest.sh
  for bindir in "${BIN_SBIN_DIR:-/opt/sbin}" "${BIN_BIN_DIR:-/opt/bin}"; do
    link=$bindir/mihomo-speedtest
    [ -L "$link" ] || continue
    current=$(readlink "$link" 2>/dev/null) || current=""
    # if/then, а не "&&" отдельной командой цикла: несовпадение (обычный,
    # ожидаемый случай для чужой ссылки в другом каталоге) даёт статус 1 -
    # под set -eu это раньше валило remove_project_files() и весь
    # uninstall.sh целиком, не дойдя до остальной очистки (найдено финальным
    # обзором ветки 2026-09-26 - см. ledger плана).
    if [ "$current" = "$own_target" ]; then
      rm -f "$link"
    fi
  done
}

remove_project_files() {
  remove_mihomo_speedtest_symlink
  ui_ok "Ссылка mihomo-speedtest"
  project_files_to_remove | while IFS= read -r p; do
    [ -n "$p" ] || continue
    rm -f "$p"
  done
  rm -f "$STATS_SERVICE_DEST" "$DIR/speedtest2.env" "$DIR/sub-device.env"
  rm -f "$INITD_SCRIPT"
  rm -rf "$STATS_SERVICE_RUNTIME_DIR"
  rm -rf "$STATS_AUTH_RUNTIME_DIR"
  rm -rf "$LIVE_LOG_DIR"
  rm -f "$STATS_PROGRESS"
  rm -rf "$STATS_UPDATE_RUNTIME_DIR"
  rm -rf "$DIR/__pycache__"
  rm -rf "$UPDATE_STATE_DIR"
  # Страховка: install.sh/uninstall.sh снимаются явно независимо от
  # источника списка выше (например, устаревший installed-manifest.txt от
  # версии до этого изменения мог не содержать их) - переустановка после
  # uninstall.sh должна безусловно идти через bootstrap, а не искать себя
  # рядом. Безопасно при запуске как "sh .../uninstall.sh" (Linux не
  # трогает уже открытый исполняемый файл до завершения процесса) и
  # пропускается сам собой, если файлов уже нет.
  rm -f "$DIR/install.sh" "$DIR/uninstall.sh"
  ui_ok "Файлы проекта"
}

remove_local_dns_name() {
  # Маркер означает, что запись создал проект. При ошибке оставляем маркер
  # и предупреждаем: чужую запись удалять нельзя.
  for target in speedtest mihomo; do
    case $target in
      speedtest) marker=.local-dns-state; name=speedtest.home.arpa ;;
      mihomo) marker=.local-dns-mihomo-state; name=mi.home.arpa ;;
    esac
    [ -f "$DIR/$marker" ] || continue
    if [ ! -f "$DIR/stats_local_dns.sh" ]; then
      ui_warn "Локальное имя $name не удалено: скрипт управления отсутствует"
      continue
    fi
    result=$(printf 'enabled=0' | DIR="$DIR" ENV="$DIR/speedtest2.env" MST_LOCAL_DNS_TARGET="$target" REQUEST_METHOD=POST CONTENT_LENGTH=9 \
      sh "$DIR/stats_local_dns.sh" 2>/dev/null) || result=
    case $result in
      *'"ok":true'*) ui_ok "Локальное имя $name удалено" ;;
      *) ui_warn "Не удалось удалить локальное имя $name; проверьте DNS-запись Keenetic вручную" ;;
    esac
  done
}

purge_data() {
  [ "$PURGE_DATA" = 1 ] || return 0
  # fast.yaml/speedtest_last.txt - тоже результат работы speedtest2.sh (см.
  # OUT/LAST в его шапке), не только журналы - раньше не удалялись, найдено
  # при реальном тесте полного сноса (после revert_config() config.yaml уже
  # не ссылается на fast.yaml, но сам файл оставался).
  rm -f "$DIR/speedtest.log" "$DIR/speedtest_runs.tsv" "$DIR/speedtest_history.tsv" "$DIR/node_stability.tsv" "$DIR/diag_last.json" "$DIR/diag_domains.txt" "$MIHOMO_DIR/fast.yaml" "$DIR/speedtest_last.txt"
  rm -rf "$STATS_HTTP_DIR"
  rm -rf "$DIR/.stats-auth"
  ui_ok "Журналы, история замеров, веб-статика и учётные данные (PURGE_DATA=1)"
}

# Состояние перед удалением (без сети: под "curl | sh" она заведомо работает,
# а сам снос ничего не качает): запущено ли ядро, чем закончится откат
# config.yaml, что останется нетронутым. Только сообщения, ничего не меняет.
uninstall_state() {
  if curl -s -m 2 "http://$API_MAIN/version" >/dev/null 2>&1; then
    ui_ok "Ядро mihomo запущено - его перезапустит xkeen после отката config.yaml"
  else
    ui_warn "Ядро mihomo сейчас не отвечает на $API_MAIN - проект будет удалён, но проверить откат config.yaml на живом ядре не получится"
  fi
  if [ "$SKIP_CONFIG_REVERT" = 1 ]; then
    ui_ok "config.yaml останется как есть (SKIP_CONFIG_REVERT=1)"
  elif [ ! -f "$CONFIG" ]; then
    ui_warn "config.yaml не найден ($CONFIG) - откатывать нечего"
  else
    ds_backup=""
    if [ "$REVERT_BEFORE_FAST" = 1 ]; then
      ds_backup=$(find_backup_before_fast)
    else
      for ds_b in "$CONFIG".*.bak; do
        [ -f "$ds_b" ] && ds_backup=$ds_b
      done
    fi
    if [ -n "$ds_backup" ]; then
      ui_ok "Бэкап для отката найден: $ds_backup"
      command -v xkeen >/dev/null 2>&1 || ui_warn "команда xkeen не найдена - после отката перезапустите ядро вручную"
    else
      ui_warn "Бэкапов setup.sh (*.bak) рядом с config.yaml нет - config.yaml останется как есть, надстройку проекта в нём (proxy-providers, группы, правила) придётся убрать вручную или заменить своим конфигом"
    fi
  fi
  ui_ok "mihomo, XKeen и ваши подписки не удаляются - только файлы проекта"
}

main() {
  ui_init
  ui_banner "MIHOMO-SPEEDTEST" "Удаление"
  uninstall_state
  confirm || return 1
  stop_service
  remove_cron
  remove_update_cron
  ui_ok "Задачи cron"
  revert_config
  remove_local_dns_name
  remove_project_files
  purge_data
  ui_done "Деинсталляция завершена"
  # Журнал UI удаляем самым последним (после него ничего не пишется в лог) и
  # только при PURGE_DATA=1; /dev/null не трогаем.
  if [ "$PURGE_DATA" = 1 ] && [ "$UI_LOG" != /dev/null ]; then
    rm -f "$UI_LOG"
  fi
}

if [ "${UNINSTALL_LIB_ONLY:-0}" != 1 ]; then
  main "$@"
fi
