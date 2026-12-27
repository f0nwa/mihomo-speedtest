#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
TEST_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/mst-mon-svc-test.XXXXXX")
trap '
  if [ -f "$TEST_ROOT/mon-rt/worker.pid" ]; then
    kill -9 "$(cat "$TEST_ROOT/mon-rt/worker.pid" 2>/dev/null)" 2>/dev/null || true
  fi
  if [ -f "$TEST_ROOT/web.pid" ]; then
    kill -9 "$(cat "$TEST_ROOT/web.pid" 2>/dev/null)" 2>/dev/null || true
  fi
  rm -rf "$TEST_ROOT"
' EXIT INT TERM

# 1. Проверка генерации и валидации манифеста с новыми файлами monitoring/*
sh "$ROOT/release/generate_manifest.sh" 999 1 16 1.99.0 > "$TEST_ROOT/manifest.txt"
grep -q '|worker.py|/opt/etc/mihomo-speedtest/monitoring/worker.py|' "$TEST_ROOT/manifest.txt"
grep -q '|monitoring_init.sh|/opt/etc/mihomo-speedtest/monitoring_init.sh|' "$TEST_ROOT/manifest.txt"

# 2. Копия файлов службы в изолированном каталоге
INST_DIR=$TEST_ROOT/inst
MON_DATA=$TEST_ROOT/mon-data
MON_RT=$TEST_ROOT/mon-rt
MON_ENV=$TEST_ROOT/monitoring.env
mkdir -p "$INST_DIR/monitoring" "$MON_DATA" "$MON_RT"
cp "$ROOT"/monitoring/*.py "$INST_DIR/monitoring/"
cp "$ROOT/monitoring/monitoring_init.sh" "$INST_DIR/monitoring_init.sh"
chmod +x "$INST_DIR/monitoring_init.sh"

# 3. Проверка отсутствия необязательных модулей (sqlite3, yaml)
NO_OPT_DIR=$TEST_ROOT/no-optional
mkdir -p "$NO_OPT_DIR"
printf 'raise ImportError("sqlite3 blocked in test")\n' > "$NO_OPT_DIR/sqlite3.py"
printf 'raise ImportError("yaml blocked in test")\n' > "$NO_OPT_DIR/yaml.py"
PYTHONPATH="$NO_OPT_DIR:$INST_DIR" python3 -B -c '
import monitoring.passive_parser
import monitoring.intervals
import monitoring.storage
import monitoring.retention
import monitoring.mihomo_client
import monitoring.worker
import monitoring.api
'

# 4. По умолчанию (MONITORING_ENABLE отсутствует / 0) служба не запускается
out=$(DIR="$INST_DIR" MONITORING_ENV="$MON_ENV" MONITORING_DATA_DIR="$MON_DATA" \
  MONITORING_RUNTIME_DIR="$MON_RT" MONITORING_POLL_INTERVAL=0.2 \
  sh "$INST_DIR/monitoring_init.sh" start)
case "$out" in
  *выключена*) ;;
  *) echo "Ожидалось сообщение о выключенной службе, получено: $out" >&2; exit 1 ;;
esac
if DIR="$INST_DIR" MONITORING_ENV="$MON_ENV" MONITORING_RUNTIME_DIR="$MON_RT" \
  sh "$INST_DIR/monitoring_init.sh" check >/dev/null 2>&1; then
  echo "Служба не должна быть запущена при MONITORING_ENABLE=0" >&2
  exit 1
fi

# 5. Включаем службу и проверяем запуск + независимость от веб-службы
printf 'MONITORING_ENABLE=1\n' > "$MON_ENV"
# Запускаем имитацию веб-службы (отдельный sleep-процесс)
sleep 60 &
WEB_PID=$!
printf '%s\n' "$WEB_PID" > "$TEST_ROOT/web.pid"

DIR="$INST_DIR" MONITORING_ENV="$MON_ENV" MONITORING_DATA_DIR="$MON_DATA" \
  MONITORING_RUNTIME_DIR="$MON_RT" MONITORING_POLL_INTERVAL=0.2 \
  PYTHONPATH="$NO_OPT_DIR" \
  sh "$INST_DIR/monitoring_init.sh" start >/dev/null

DIR="$INST_DIR" MONITORING_ENV="$MON_ENV" MONITORING_RUNTIME_DIR="$MON_RT" \
  sh "$INST_DIR/monitoring_init.sh" check >/dev/null

MON_PID=$(cat "$MON_RT/worker.pid")
# Остановка имитации веб-службы НЕ останавливает воркер мониторинга
kill "$WEB_PID" 2>/dev/null || true
wait "$WEB_PID" 2>/dev/null || true
kill -0 "$MON_PID"

# 6. Имитация цикла обновления/отката: сохранение включённого состояния
DIR="$INST_DIR" MONITORING_ENV="$MON_ENV" MONITORING_RUNTIME_DIR="$MON_RT" \
  sh "$INST_DIR/monitoring_init.sh" stop >/dev/null
if kill -0 "$MON_PID" 2>/dev/null; then
  echo "Воркер не остановился после stop" >&2
  exit 1
fi
# После stop+start при MONITORING_ENABLE=1 служба снова запущена
DIR="$INST_DIR" MONITORING_ENV="$MON_ENV" MONITORING_DATA_DIR="$MON_DATA" \
  MONITORING_RUNTIME_DIR="$MON_RT" MONITORING_POLL_INTERVAL=0.2 \
  sh "$INST_DIR/monitoring_init.sh" start >/dev/null
DIR="$INST_DIR" MONITORING_ENV="$MON_ENV" MONITORING_RUNTIME_DIR="$MON_RT" \
  sh "$INST_DIR/monitoring_init.sh" check >/dev/null

# Выключаем (MONITORING_ENABLE=0): restart останавливает и не запускает заново
printf 'MONITORING_ENABLE=0\n' > "$MON_ENV"
DIR="$INST_DIR" MONITORING_ENV="$MON_ENV" MONITORING_DATA_DIR="$MON_DATA" \
  MONITORING_RUNTIME_DIR="$MON_RT" \
  sh "$INST_DIR/monitoring_init.sh" restart >/dev/null
if DIR="$INST_DIR" MONITORING_ENV="$MON_ENV" MONITORING_RUNTIME_DIR="$MON_RT" \
  sh "$INST_DIR/monitoring_init.sh" check >/dev/null 2>&1; then
  echo "Служба не должна запускаться после restart при MONITORING_ENABLE=0" >&2
  exit 1
fi

echo "test_monitoring_service.sh: OK"
