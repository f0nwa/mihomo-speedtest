#!/bin/sh
# CGI-скрипт кнопки "Запустить прогон сейчас" на странице статистики (см.
# /api/run). Ставится install.sh в $DIR/stats_run.sh, stats_httpd.py
# запускает его оттуда.
#
# GET  -> {"running":true|false} - идёт ли сейчас прогон (проверяется тот
#         же файл-блокировка $LOCK, что и у cron/--force, см. acquire_lock()
#         в speedtest2.sh).
# POST во время диагностики сервисов -> 409 с текстом в "error".
# POST -> если блокировка свободна - запускает "$DIR/speedtest2.sh" --force
#         в фоне (полностью отвязанным от текущего CGI-процесса: stdin/out/err
#         не наследуются, иначе httpd/stats_httpd.py будет ждать EOF от
#         фонового процесса вместо немедленного ответа). Если блокировка уже
#         занята (cron или предыдущий клик по кнопке), веб-запрос
#         не ставит ещё один замер в очередь.
#         Отвечает тем же JSON, что и GET, плюс "started".
#
# Тот же приём, что и в stats_cgi.sh: подключаем speedtest2.sh с
# MST_LIB_ONLY=1, чтобы получить DIR/LOCK/... из окружения, которое
# stats_service.sh экспортирует дочернему httpd (и его CGI-процессам),
# без запуска main().

export MST_LIB_ONLY=1
[ -n "$DIR" ] && [ -f "$DIR/speedtest2.sh" ] && . "$DIR/speedtest2.sh"

json_error() {
  echo "Content-Type: application/json; charset=utf-8"
  echo
  printf '{"error":"%s"}\n' "$1"
  exit 0
}

if [ -z "$DIR" ] || [ -z "$LOCK" ] || [ ! -f "$DIR/speedtest2.sh" ]; then
  json_error "config: Не удалось подключить speedtest2.sh (DIR=[$DIR])"
fi

is_running() {
  run_pid=$(cat "$LOCK/pid" 2>/dev/null)
  [ -n "$run_pid" ] && kill -0 "$run_pid" 2>/dev/null
}

# До появления $LOCK/pid два CGI могут одновременно увидеть свободную
# блокировку. Ссылка публикует PID обработчика за одну операцию в /tmp.
start_guard=$LOCK.start
starting() {
  start_pid=$(readlink "$start_guard" 2>/dev/null) || return 1
  case $start_pid in ''|0|*[!0-9]*) return 1 ;; esac
  kill -0 "$start_pid" 2>/dev/null
}
reserve_start() {
  [ ! -d "$start_guard" ] || return 1
  if [ -L "$start_guard" ] && ! starting; then
    rm -f "$start_guard" || return 1
  fi
  ln -s "$$" "$start_guard" 2>/dev/null || return 1
  trap '[ "$(readlink "$start_guard" 2>/dev/null)" != "$$" ] || rm -f "$start_guard"' EXIT
}

method=${REQUEST_METHOD:-GET}
started=false
running=false

# Идёт диагностика сервисов (stats_diag.sh) - замеры забили бы канал, и
# диагностика показала бы ложные блокировки: прогон не запускается.
diag_running() {
  diag_pid=$(cat "${TMPROOT:-/tmp}/mst-diag/lock/pid" 2>/dev/null)
  [ -n "$diag_pid" ] && kill -0 "$diag_pid" 2>/dev/null
}

if [ "$method" = "POST" ]; then
  if ! is_running && ! starting && diag_running; then
    echo "Status: 409"
    echo "Content-Type: application/json; charset=utf-8"
    echo
    printf '{"error":"Сейчас идёт диагностика сервисов. Запустите прогон после неё.","running":false,"started":false}\n'
    exit 0
  fi
  if is_running || starting; then
    running=true
  elif ! reserve_start; then
    starting || is_running || json_error "Не удалось зарезервировать запуск замера"
    running=true
  elif is_running; then
    running=true
  else
    # MST_LIB_ONLY=1 экспортирован выше (см. шапку) - без явного
    # сброса до 0 дочерний speedtest2.sh унаследует его и main() у
    # него не запустится (см. условие "MST_LIB_ONLY != 1" в самом
    # низу speedtest2.sh).
    # RUN_LOG экспортирует stats_service.sh (журнал службы) - прогону нужен
    # свой временный журнал в $WORK, иначе flush_log() дописал бы весь
    # service.log в speedtest.log.
    ( unset RUN_LOG; export MST_LIB_ONLY=0 FORCE_WAIT=0; exec "$DIR/speedtest2.sh" --force ) </dev/null >/dev/null 2>&1 &
    child=$!
    # Отдаём запуск самому замеру, как только он опубликовал PID.
    # Если cron успел первым, --force с FORCE_WAIT=0 не ждёт его окончания.
    tries=0
    while [ "$tries" -lt 20 ] && kill -0 "$child" 2>/dev/null && ! is_running; do
      sleep 0.05 2>/dev/null || { sleep 1; break; }
      tries=$((tries + 1))
    done
    started=true
    if is_running && [ "$run_pid" != "$child" ]; then started=false; fi
    running=true
  fi
else
  if is_running || starting; then running=true; fi
fi

echo "Content-Type: application/json; charset=utf-8"
echo
printf '{"running":%s,"started":%s}\n' "$running" "$started"
