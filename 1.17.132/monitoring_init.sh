#!/bin/sh
# Независимый init-скрипт фоновой службы мониторинга Mihomo-Speedtest.
# По умолчанию служба ВЫКЛЮЧЕНА (MONITORING_ENABLE=0 в $MONITORING_ENV) и
# запускается только после явного включения из веб-панели.
#
# Не зависит от веб-службы S80speedtest-stats: остановка веб-панели не
# останавливает мониторинг, а остановка мониторинга не затрагивает панель.

DIR=${DIR:-/opt/etc/mihomo-speedtest}
MIHOMO_DIR=${MIHOMO_DIR:-/opt/etc/mihomo}
MONITORING_ENV=${MONITORING_ENV:-$DIR/monitoring.env}
MONITORING_DATA_DIR=${MONITORING_DATA_DIR:-$DIR/monitoring-data}
MONITORING_RUNTIME_DIR=${MONITORING_RUNTIME_DIR:-/tmp/mihomo-speedtest-monitoring}
MONITORING_PIDFILE=${MONITORING_PIDFILE:-$MONITORING_RUNTIME_DIR/worker.pid}
MONITORING_LOG=${MONITORING_LOG:-$MONITORING_RUNTIME_DIR/worker.log}
MONITORING_WORKER=${MONITORING_WORKER:-$DIR/monitoring/worker.py}
PYTHON_BIN=${PYTHON_BIN:-python3}
STOP_WAIT=${STOP_WAIT:-10}
MALLOC_ARENA_MAX=${MALLOC_ARENA_MAX:-2}

export DIR MIHOMO_DIR MONITORING_ENV MONITORING_DATA_DIR MONITORING_RUNTIME_DIR MALLOC_ARENA_MAX

pid_alive() {
  p=$(cat "$1" 2>/dev/null) || return 1
  case "$p" in
    ''|*[!0-9]*) return 1 ;;
  esac
  kill -0 "$p" 2>/dev/null
}

monitoring_enabled() {
  val=0
  if [ -f "$MONITORING_ENV" ]; then
    line=$(sed -n 's/^MONITORING_ENABLE=//p' "$MONITORING_ENV" | tail -n 1 | tr -d "'\"")
    case "$line" in
      0|1) val=$line ;;
    esac
  fi
  printf '%s' "$val"
}

do_start() {
  if [ ! -f "$MONITORING_WORKER" ]; then
    echo "$MONITORING_WORKER не найден - переустановите проект" >&2
    return 1
  fi
  if [ "$(monitoring_enabled)" != 1 ]; then
    echo "MONITORING_ENABLE=0 - служба мониторинга выключена, запуск пропущен"
    return 0
  fi
  if pid_alive "$MONITORING_PIDFILE"; then
    echo "Служба мониторинга уже запущена (pid $(cat "$MONITORING_PIDFILE"))"
    return 0
  fi
  if ! command -v "$PYTHON_BIN" >/dev/null 2>&1; then
    echo "$PYTHON_BIN не найден - служба мониторинга требует Python 3" >&2
    return 1
  fi
  mkdir -p "$MONITORING_RUNTIME_DIR" "$MONITORING_DATA_DIR" 2>/dev/null || return 1
  PYTHONPATH="$DIR${PYTHONPATH:+:$PYTHONPATH}" \
    "$PYTHON_BIN" -B "$MONITORING_WORKER" >> "$MONITORING_LOG" 2>&1 < /dev/null &
  child=$!
  printf '%s\n' "$child" > "$MONITORING_PIDFILE"
  sleep 1
  if kill -0 "$child" 2>/dev/null; then
    echo "OK: Служба мониторинга запущена (pid $child)"
    return 0
  fi
  rm -f "$MONITORING_PIDFILE"
  echo "Служба мониторинга завершилась сразу после запуска - подробности в $MONITORING_LOG" >&2
  return 1
}

do_stop() {
  if ! pid_alive "$MONITORING_PIDFILE"; then
    rm -f "$MONITORING_PIDFILE"
    return 0
  fi
  pid=$(cat "$MONITORING_PIDFILE")
  kill -TERM "$pid" 2>/dev/null || true
  i=0
  while [ "$i" -lt "$STOP_WAIT" ] && kill -0 "$pid" 2>/dev/null; do
    sleep 1
    i=$((i + 1))
  done
  if kill -0 "$pid" 2>/dev/null; then
    kill -9 "$pid" 2>/dev/null || true
  fi
  rm -f "$MONITORING_PIDFILE"
  return 0
}

do_check() {
  if pid_alive "$MONITORING_PIDFILE"; then
    echo "Служба мониторинга работает (pid $(cat "$MONITORING_PIDFILE"))"
    return 0
  fi
  echo "Служба мониторинга остановлена"
  return 1
}

case "${1:-}" in
  start) do_start ;;
  stop) do_stop ;;
  restart) do_stop; do_start ;;
  check|status) do_check ;;
  *)
    echo "usage: $0 {start|stop|restart|check|status}" >&2
    exit 2
    ;;
esac
