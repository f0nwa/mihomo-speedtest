#!/bin/sh
# Замер скорости нод на собственном ядре mihomo -> fast.yaml. Запуск по cron.
# В отличие от clash-speedtest тестирует ВСЕ транспорты, которые понимает установленный mihomo
# (xhttp, hysteria2, AmneziaWG и прочее): поднимает второй экземпляр на своих портах,
# переключает селектор через API и качает файл через локальный прокси.

DIR=${DIR:-/opt/etc/mihomo-speedtest}
MIHOMO_DIR=${MIHOMO_DIR:-/opt/etc/mihomo}
PROV=${PROV:-$MIHOMO_DIR/proxy-providers}
SOURCES=${SOURCES:-"$MIHOMO_DIR/config.yaml"}   # установщик добавляет кэши провайдеров через speedtest2.env
OUT=${OUT:-$MIHOMO_DIR/fast.yaml}
LOG=${LOG:-$DIR/speedtest.log}
LAST=${LAST:-$DIR/speedtest_last.txt}
BIN=${BIN:-/opt/sbin/mihomo}
PREP=${PREP:-$DIR/prep.awk}
SUB_CONVERT=${SUB_CONVERT:-$DIR/sub_convert.awk}
TMPROOT=${TMPROOT:-/tmp}
WORK=${WORK:-$TMPROOT/mst.$$}
LOCK=${LOCK:-$TMPROOT/mst.lock}
LOCK_HELD=0
FORCE=${FORCE:-0}             # 1 -- ручной внеочередной запуск: живой вывод в терминал,
                              # ожидание/захват чужой блокировки вместо немедленного выхода
FORCE_WAIT=${FORCE_WAIT:-180} # force: сколько ждать (сек) чужую блокировку, прежде чем сдаться
MPID=
PUBLISH_TMP=
PROGRESS_ACTIVE=0   # 1, когда цикл шага 5 (write_progress) начат в этом прогоне - см. cleanup()
RUN_LOG=${RUN_LOG:-$WORK/speedtest.log}
LOG_LIMIT=${LOG_LIMIT:-102400}
LOG_FLUSHED=0
# Живой журнал для вкладки «Журнал» веб-интерфейса. Пока страница открыта,
# stats_httpd.py держит в LIVE_LOG_DIR свежий файл-маркер viewer, и say()
# дублирует каждую строку в live.log. Без маркера say() в каталог не пишет
# вовсе. Всё живёт только в /tmp (tmpfs), в /opt ничего не пишется; размер
# ограничивает и удаляет файлы после ухода зрителя сам stats_httpd.py.
# LOG_TAG - метка источника строки в живом журнале; скрипты, подключающие
# этот файл как библиотеку (stats_service.sh, stats_cgi.sh), переопределяют
# её после подключения, не экспортируя.
LIVE_LOG_DIR=${LIVE_LOG_DIR:-$TMPROOT/mihomo-speedtest-live}
LIVE_LOG=$LIVE_LOG_DIR/live.log
LIVE_LOG_VIEWER=$LIVE_LOG_DIR/viewer
LOG_TAG=speedtest

MIXED_PORT=7899
API=127.0.0.1:9099
API_MAIN=127.0.0.1:9090   # уточняется по external-controller рабочего конфига, см. main_api_init()
# WireGuard/AmneziaWG (один ключ - один клиент) проверяются не во втором ядре,
# а на уже работающем экземпляре ноды в основном: служебная группа и вход
# из config.example.yaml (порция 1 плана 2026-09-28-wg-main-core-speedtest).
WG_GROUP=MST-SPEEDTEST
FAST_WG_AWK=${FAST_WG_AWK:-$DIR/fast_wg.awk}
CONFIGEDIT_LOCK=${CONFIGEDIT_LOCK:-$TMPROOT/mst-configedit.lock}
WG_LISTENER=mst-speedtest
WG_PORT=7896
MAIN_CONFIG=${MAIN_CONFIG:-$MIHOMO_DIR/config.yaml}
MAIN_CURL_CFG=
MAIN_API_OK=0

SIZE=10485760         # сколько качать с каждой ноды, байт. Меньше 10 МБ занижает: на 3 МБ
                      # треть времени уходит на TTFB и та же нода показывает 4.5 вместо 12 МБ/с
DL_TIMEOUT=15         # потолок на одну закачку, секунд
MIN_SPEED=1048576     # запасной порог для досрочной остановки, байт/с
MIN_RATIO=0.25         # динамический порог = доля от прямого канала
MIN_FLOOR=524288       # абсолютный минимум порога, байт/с (0.5 МиБ/с)
FIXED_MIN_SPEED=0     # байт/с; >0 = простой режим: порог фиксированный (без доли от канала),
                      # в пул идут только ноды не медленнее него, медленные - лишь до MIN_WINNERS
TOPN=15               # сколько нод держать в быстром пуле суммарно, включая WG
ENOUGH=20             # набрали столько выше порога - дальше не меряем; 0 = без ограничения
MAX_TESTED=40         # максимум кандидатов на загрузку; 0 = без ограничения
MIN_WINNERS=3         # минимум нод во всём быстром пуле, включая WG - см. select_winners()
STABLE_MIN_UPTIME=80  # %, нода с накопленной статистикой и uptime ниже этого в fast.yaml не идёт (0 = не учитывать)
STABLE_LOOKBACK=24    # за сколько последних прогонов считать uptime для отбора (24 ~ 3 дня при прогоне раз в 3 часа)
STABLE_MIN_RUNS=8     # фильтр по uptime включается, когда в этих прогонах у ноды не меньше стольких проверок
DELAY_BATCH_SIZE=10   # сколько нод одновременно проверяет второе ядро
DELAY_TIMEOUT_MS=5000 # таймаут одной ноды внутри небольшой пакетной группы
DELAY_URL='https%3A%2F%2Fwww.gstatic.com%2Fgenerate_204'
# SPEED_URL строится ниже, ПОСЛЕ считывания speedtest2.env - иначе смена
# SIZE через веб-форму/env молча не действовала бы (строка была бы уже
# подставлена со старым SIZE до чтения $ENV).
# гео-стоп-лист: ноды с такими кусками в имени не тестируются вовсе
EXTYPE='trojan|ss'      # типы нод, которые вообще не тестируем
BLOCK=${BLOCK:-}       # обязательный фильтр загружает install.sh через speedtest2.env

HISTORY_RUNS=${HISTORY_RUNS:-$DIR/speedtest_runs.tsv}       # сводка по прогонам: канал, порог, счётчики
HISTORY_NODES=${HISTORY_NODES:-$DIR/speedtest_history.tsv}  # история нод-победителей по прогонам
HISTORY_KEEP_RUNS=${HISTORY_KEEP_RUNS:-200}   # хранить не больше стольких последних прогонов (0 = не ограничивать)
HISTORY_KEEP_DAYS=${HISTORY_KEEP_DAYS:-30}    # и не старше стольких дней (0 = не ограничивать)
HISTORY_STABILITY=${HISTORY_STABILITY:-$DIR/node_stability.tsv}  # агрегат стабильности всех нод пула (доступность delay-check, не скорость)
NODE_STATS_UPDATE=${NODE_STATS_UPDATE:-$DIR/node_stats_update.awk}
STABILITY_WINDOW=${STABILITY_WINDOW:-200}          # длина окна "недавних" прогонов на ноду (символы A/D/.), ~месяц при прогоне раз в 3 часа
STABILITY_DROP_AFTER=${STABILITY_DROP_AFTER:-$HISTORY_KEEP_RUNS}  # прогонов подряд без ноды в пуле -> строка удаляется из node_stability.tsv (0 = не удалять)

STATS_JSON=${STATS_JSON:-$DIR/stats_www/stats.json}   # данные статистики (render_stats.awk) - раздаётся веб-сервисом как /api/stats
STATS_HTML=${STATS_HTML:-$DIR/stats_www/stats.html}   # устаревшая HTML-страница (удалена 2026-09-28): больше не пишется, render_stats() удаляет оставшуюся от старых версий
RENDER_STATS=${RENDER_STATS:-$DIR/render_stats.awk}
STATS_PROGRESS=${STATS_PROGRESS:-$TMPROOT/mihomo-speedtest-progress.json}   # прогресс текущего прогона по нодам (/api/progress); в RAM - пишется после каждой ноды
RENDER_PROGRESS=${RENDER_PROGRESS:-$DIR/render_progress.awk}
STATS_HTTP_ENABLE=${STATS_HTTP_ENABLE:-1}          # 1 = поднимать отдельный веб-сервис со статистикой, 0 = только писать файл
STATS_HTTP_BIND=${STATS_HTTP_BIND:-0.0.0.0}        # адрес привязки (0.0.0.0 = вся локальная сеть, как и 9090)
STATS_HTTP_PORT=${STATS_HTTP_PORT:-8899}           # порт веб-сервиса статистики; должен быть свободен (не 5000/5001/9090)
STATS_HTTP_DIR=${STATS_HTTP_DIR:-$DIR/stats_www}   # данные веб-интерфейса (stats.json); создаётся сам
STATS_HTTP_PIDFILE=${STATS_HTTP_PIDFILE:-$DIR/stats_httpd.pid}
STATS_HTTP_LOG=${STATS_HTTP_LOG:-$DIR/stats_httpd.log}
STATS_HTTPD_PY=${STATS_HTTPD_PY:-$DIR/stats_httpd.py}   # обязательный сервер на Python 3: чистые URL, API и общая авторизация
STATS_HTTPD_PY_CMD=${STATS_HTTPD_PY_CMD:-python3}       # интерпретатор для основного сервера
STATS_NODE_CAP=${STATS_NODE_CAP:-8}                 # сколько нод графика по нодам показывать сразу, 1..50 (см. render_stats.awk)
STATS_SERVICE=${STATS_SERVICE:-$DIR/stats_service.sh}               # порция 3: независимый supervisor (см. design), ставится install.sh
STATS_INIT_SCRIPT=${STATS_INIT_SCRIPT:-/opt/etc/init.d/S80speedtest-stats}  # порция 3: Entware init-скрипт независимой службы, ставится install.sh

# providers.awk - разбор блоков подписок из config.yaml. Имя переменной
# историческое (осталось от удалённого самообновления --update-core); её
# читает stats_cgi.sh после подключения этого файла (кандидаты для
# гео-фильтра спидтеста), поэтому имя не меняется.
UPDATE_PROVIDERS_AWK=${UPDATE_PROVIDERS_AWK:-$DIR/providers.awk}

ENV=${ENV:-$DIR/speedtest2.env}
[ -f "$ENV" ] && . "$ENV"
SPEED_URL="https://speed.cloudflare.com/__down?bytes=$SIZE"  # см. комментарий у DELAY_URL выше

# Скорости curl и история хранятся в байтах/с; журнал показывает Мбит/с.
# Расчёт в awk без умножения в shell исключает переполнение на 32-битных роутерах.
format_mbit() {
  LC_ALL=C awk -v speed="$1" 'BEGIN { printf "%.1f", speed / 125000 }'
}

say() {
  log_line="$(date '+%H:%M:%S') $*"
  [ "$FORCE" = 1 ] && echo "$log_line"
  run_dir=${RUN_LOG%/*}
  if [ -d "$run_dir" ]; then
    echo "$log_line" >> "$RUN_LOG"
  else
    echo "$log_line" >> "$LOG" 2>/dev/null || echo "$log_line" >&2
  fi
  if [ -f "$LIVE_LOG_VIEWER" ]; then
    echo "${log_line%% *} [$LOG_TAG] $*" >> "$LIVE_LOG" 2>/dev/null || :
  fi
}

flush_log() {
  [ "$LOG_FLUSHED" = 1 ] && return 0
  LOG_FLUSHED=1
  [ -s "$RUN_LOG" ] || return 0

  if ! cat "$RUN_LOG" >> "$LOG"; then
    cat "$RUN_LOG" >&2
    return 1
  fi

  log_size=$(wc -c < "$LOG" 2>/dev/null || echo 0)
  if [ "$log_size" -gt "$LOG_LIMIT" ]; then
    log_tmp=${LOG%/*}/.${LOG##*/}.$$
    if tail -300 "$LOG" > "$log_tmp"; then
      mv "$log_tmp" "$LOG" || rm -f "$log_tmp"
    else
      rm -f "$log_tmp"
    fi
  fi
}

acquire_lock() {
  if [ "$FORCE" = 1 ]; then
    waited=0
    while ! mkdir "$LOCK" 2>/dev/null; do
      old_pid=$(cat "$LOCK/pid" 2>/dev/null)
      if [ -n "$old_pid" ] && ! kill -0 "$old_pid" 2>/dev/null; then
        say "force: Забираю зависшую блокировку (pid $old_pid не отвечает)"
        rm -rf "$LOCK"
        continue
      fi
      if [ "$waited" -ge "$FORCE_WAIT" ]; then
        say "WARN: force -- блокировка занята${old_pid:+ (pid $old_pid)} дольше ${FORCE_WAIT}с, выхожу"
        return 1
      fi
      [ "$waited" -eq 0 ] && say "force: Блокировка занята${old_pid:+ (pid $old_pid)}, жду освобождения..."
      sleep 2
      waited=$((waited + 2))
    done
  else
    if ! mkdir "$LOCK" 2>/dev/null; then
      # Блокировку от убитого kill -9/OOM прогона забираем, иначе все
      # следующие прогоны по cron выходили бы до перезагрузки роутера.
      old_pid=$(cat "$LOCK/pid" 2>/dev/null)
      [ -n "$old_pid" ] && ! kill -0 "$old_pid" 2>/dev/null || return 1
      say "Забираю зависшую блокировку (pid $old_pid не отвечает)"
      rm -rf "$LOCK"
      mkdir "$LOCK" 2>/dev/null || return 1
    fi
  fi
  LOCK_HELD=1
  if ! echo $$ > "$LOCK/pid"; then
    rm -rf "$LOCK"
    LOCK_HELD=0
    return 1
  fi
}

install_traps() {
  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
}

publish_file() {
  src=$1
  dst=$2
  FILE_CHANGED=0

  if [ -f "$dst" ] && cmp -s "$src" "$dst"; then
    return 0
  fi

  dstdir=${dst%/*}
  dstbase=${dst##*/}
  PUBLISH_TMP=$dstdir/.$dstbase.$$
  if ! cp -p "$src" "$PUBLISH_TMP"; then
    rm -f "$PUBLISH_TMP"
    PUBLISH_TMP=
    return 1
  fi
  if ! mv "$PUBLISH_TMP" "$dst"; then
    rm -f "$PUBLISH_TMP"
    PUBLISH_TMP=
    return 1
  fi
  PUBLISH_TMP=
  FILE_CHANGED=1
}

publish_fast() {
  publish_file "$1" "$2" || return 1
  FAST_CHANGED=$FILE_CHANGED
}

write_progress() {
  # Прогресс скоростного теста по нодам ТЕКУЩЕГО прогона - шаг 1 задачи
  # "видно по нодам при прогоне" (пока только пишет файл, без раздачи
  # через веб-сервис и без страницы - следующие шаги отдельными
  # коммитами). Источник - $WORK/progress.tsv, накапливается построчно в
  # цикле шага 5 ниже (по одной строке на протестированную ноду). $1 - 1,
  # пока цикл ещё идёт (вызов после каждой ноды и один раз перед циклом с
  # пустым progress.tsv), 0 - финальный вызов (сразу после цикла и
  # повторно, для надёжности, из cleanup() перед удалением $WORK - см. её
  # комментарий про early-exit/INT/TERM). Не критично для работы
  # замерщика - любая ошибка здесь WARN, publish_fast/fast.yaml не
  # трогает - та же схема, что и у update_node_stability()/render_stats().
  # kill -9 (в отличие от INT/TERM) обычным trap не перехватить - тогда
  # файл так и останется running:true до следующего прогона, то же
  # ограничение, что и у lock-файла в acquire_lock().
  progress_running=$1
  if [ ! -f "$RENDER_PROGRESS" ]; then
    say "WARN: $RENDER_PROGRESS не найден, progress.json не обновлён"
    return 0
  fi
  progressdir=${STATS_PROGRESS%/*}
  if [ ! -d "$progressdir" ] && ! mkdir -p "$progressdir" 2>/dev/null; then
    say "WARN: Не удалось создать $progressdir, progress.json не обновлён"
    return 0
  fi
  if ! awk -v running="$progress_running" -v total="${PROGRESS_TOTAL:-0}" \
       -v started_iso="${PROGRESS_STARTED_ISO:-}" -v updated_iso="$(date '+%Y-%m-%d %H:%M:%S')" \
       -f "$RENDER_PROGRESS" "$WORK/progress.tsv" \
       > "$WORK/progress.new" 2> "$WORK/progress.err"; then
    say "WARN: render_progress.awk завершился с ошибкой, progress.json не обновлён"
    [ -s "$WORK/progress.err" ] && sed -n '1,3p' "$WORK/progress.err" >> "$RUN_LOG"
    return 0
  fi
  publish_file "$WORK/progress.new" "$STATS_PROGRESS" || say "WARN: progress.json не записан"
}

remember_name() {
  name=$1
  seen_file=$2
  if grep -qxF -- "$name" "$seen_file" 2>/dev/null; then
    return 1
  fi
  echo "$name" >> "$seen_file"
}

select_candidates() {
  # Вход: техническое время ответа и имя. Число приходит от второго,
  # только что запущенного ядра под массовой нагрузкой и не сопоставимо с
  # пингом рабочего Mihomo, поэтому служит только для сортировки. Перед
  # последовательными загрузками применяется лишь лимит количества.
  sort -n "$1" | awk -v cap="$MAX_TESTED" '
    $1 > 0 {
      if (cap == 0 || n < cap) { print; n++ }
    }' > "$2"
}

select_winners() {
  # $5 (top) - целевой максимум всего быстрого пула. Свободные места
  # заполняются рабочими нодами (speed > 0) по убыванию скорости, даже
  # когда нод выше порога меньше top.
  # $6 (min_winners) - минимум, для которого можно добрать нестабильные
  # обычные ноды, если стабильных не хватило.
  # $8/$9 - проверенные WG и файл их победителей. WG идут в группу
  # прямыми ссылками, обычные ноды - в fast.yaml.
  # $7 (stabfile, опционально) - node_stability.tsv. Нода, у которой за
  # последние STABLE_LOOKBACK прогонов не меньше STABLE_MIN_RUNS проверок
  # (A/D) и доля живых ниже STABLE_MIN_UPTIME %, считается нестабильной:
  # в пул не идёт даже при высокой скорости. Добирается последней - только
  # если min_winners не набрать ни прошедшими порог, ни медленными
  # стабильными. Ноды без накопленной статистики проходят как раньше.
  # Отсеянные (и не добранные) пишутся в "$output.unstable": "uptime% имя".
  # FIXED_MIN_SPEED > 0 (фиксированный порог): медленные ноды добираются
  # только до min_winners, а не до top - в пуле только ноды не ниже порога.
  results=$1
  mapfile=$2
  output=$3
  minimum=$4
  top=$5
  min_winners=$6
  stabfile=${7:-}
  wgfile=${8:-}
  wgoutput=${9:-}
  [ -n "$stabfile" ] && [ -f "$stabfile" ] || stabfile=""

  sort -rn "$results" | awk -F ' ' -v mapfile="$mapfile" -v minimum="$minimum" -v top="$top" -v min_winners="$min_winners" \
      -v stabfile="$stabfile" -v min_uptime="${STABLE_MIN_UPTIME:-0}" -v lookback="${STABLE_LOOKBACK:-24}" \
      -v min_runs="${STABLE_MIN_RUNS:-8}" -v exclfile="$output.unstable" -v belowfile="$output.below" \
      -v history="$output.history" -v wgfile="$wgfile" -v wgout="$wgoutput" -v fixed="${FIXED_MIN_SPEED:-0}" '
    function emit(sp, idx, name,   wireguard) {
      wireguard = (idx in wg)
      # Для истории сохраняем скорость и имя до разделения по типу ноды.
      print sp "\t" name > history
      if (wireguard) print name > wgout
      else print sp, idx
      if (sp < minimum) below++
      seen[name] = 1
      count++
    }
    BEGIN {
      bn = 0; un = 0
      printf "" > history
      if (wgout != "") printf "" > wgout
      while ((getline line < mapfile) > 0) {
        tab = index(line, "\t")
        if (tab > 0) names[substr(line, 1, tab - 1)] = substr(line, tab + 1)
      }
      close(mapfile)
      if (wgfile != "" && wgout != "") {
        while ((getline line < wgfile) > 0) {
          tab = index(line, "\t")
          if (tab > 0) wg[substr(line, 1, tab - 1)] = 1
        }
        close(wgfile)
      }
      min_uptime += 0; lookback += 0; min_runs += 0
      if (lookback < 1) lookback = 24
      if (min_runs < 1) min_runs = 1
      if (stabfile != "" && min_uptime > 0) {
        while ((getline line < stabfile) > 0) {
          if (split(line, f, "\t") < 10 || f[1] == "") continue
          win = f[10]
          if (length(win) > lookback) win = substr(win, length(win) - lookback + 1)
          a = gsub(/A/, "A", win); d = gsub(/D/, "D", win)
          if (a + d >= min_runs && a * 100 < min_uptime * (a + d))
            unstable[f[1]] = int(a * 100 / (a + d) + 0.5)
        }
        close(stabfile)
      }
    }
    {
      name = names[$2]
      if (name == "" || seen[name] || $1 <= 0) next
      wireguard = ($2 in wg)
      if (!wireguard && name in unstable) {
        if ($1 > 0 && !useen[name]) {
          useen[name] = 1
          u_sp[un] = $1; u_idx[un] = $2; u_name[un] = name; un++
        }
        next
      }
      if ($1 >= minimum && count < top) {
        emit($1, $2, name)
      } else if ($1 > 0) {
        # Вход отсортирован по убыванию скорости, поэтому backlog тоже
        # идёт от быстрых к медленным для заполнения до top.
        backlog_sp[bn] = $1
        backlog_idx[bn] = $2
        backlog_name[bn] = name
        bn++
      }
    }
    END {
      fill = top
      if (fixed + 0 > 0 && min_winners < top) fill = min_winners
      for (i = 0; i < bn && count < fill; i++) {
        if (seen[backlog_name[i]]) continue
        emit(backlog_sp[i], backlog_idx[i], backlog_name[i])
      }
      # нестабильные - самый последний резерв, тоже по убыванию скорости
      printf "" > exclfile
      for (i = 0; i < un; i++) {
        if (count < min_winners && count < top) {
          emit(u_sp[i], u_idx[i], u_name[i])
        } else {
          print unstable[u_name[i]] "% " u_name[i] > exclfile
        }
      }
      close(exclfile)
      print below + 0 > belowfile
    }
  ' > "$output"
}

trim_runs() {
  # $1=входной TSV (эпоха первым полем, строки в хронологическом порядке),
  # $2=выходной файл, $3=HISTORY_KEEP_RUNS (0=не ограничивать по числу),
  # $4=HISTORY_KEEP_DAYS (0=не ограничивать по времени), $5=текущая эпоха.
  src=$1; dst=$2; keep_runs=$3; keep_days=$4; now=$5
  awk -F'\t' -v keep_runs="$keep_runs" -v keep_days="$keep_days" -v now="$now" '
    { lines[NR] = $0; epoch[NR] = $1; n = NR }
    END {
      cutoff = (keep_days > 0) ? now - keep_days * 86400 : -1
      start = 1
      if (keep_runs > 0 && n > keep_runs) start = n - keep_runs + 1
      for (i = start; i <= n; i++) {
        if (cutoff >= 0 && epoch[i] + 0 < cutoff) continue
        print lines[i]
      }
    }
  ' "$src" > "$dst"
}

trim_nodes_since() {
  # $1=входной TSV, $2=выходной файл, $3=минимальная эпоха (пусто = не оставлять ничего).
  # Держит историю нод строго в границах уже обрезанной speedtest_runs.tsv:
  # $3 берётся как эпоха самой старой оставшейся строки сводки прогонов.
  src=$1; dst=$2; cutoff=$3
  if [ -z "$cutoff" ]; then
    : > "$dst"
    return 0
  fi
  awk -F'\t' -v c="$cutoff" '$1 + 0 >= c + 0' "$src" > "$dst"
}

zash_ui_dir() {
  # Каталог external-ui из config.yaml (обычно "./zash", относительно
  # $DIR - именно так mihomo распаковывает туда zashboard при первом
  # запуске, см. external-ui-url в config.yaml/config.example.yaml).
  # Используется только cleanup_old_zash_stats() ниже. Разбор нарочно
  # минимальный - одна строка верхнего уровня "external-ui: <путь>" без
  # общего YAML-парсера, ровно то, что кладёт туда сама установка (см.
  # config.example.yaml). Пусто, если config.yaml отсутствует, строки
  # нет или значение после разбора пустое.
  zcfg=$MAIN_CONFIG
  [ -f "$zcfg" ] || zcfg=${SOURCES%% *}
  [ -f "$zcfg" ] || return 0
  raw=$(sed -n 's/^external-ui:[[:space:]]*//p' "$zcfg" | head -n 1)
  raw=${raw%%#*}
  raw=$(printf '%s' "$raw" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e "s/^'\(.*\)'\$/\1/" -e 's/^"\(.*\)"$/\1/')
  raw=${raw#./}   # "./zash" -> "zash" - косметика, чтобы не собирать путь вида "<dir>/./zash"
  [ -n "$raw" ] || return 0
  case "$raw" in
    /*) printf '%s' "$raw" ;;
    *) printf '%s/%s' "${zcfg%/*}" "$raw" ;;
  esac
}

cleanup_old_zash_stats() {
  # Убирает хвост старой схемы (см. TODO.md - "убрать старую страницу
  # статистики из встроенного веб-UI mihomo"): до появления отдельного
  # веб-сервиса статистики (см. комментарий в начале prepare() в stats_service.sh)
  # stats.html лежал прямо в каталоге external-ui и раздавался вместе с
  # zashboard на порту API_MAIN (обычно 9090, например
  # http://<роутер>:9090/ui/stats.html). Текущий код туда больше ничего
  # не пишет (render_stats() работает только с
  # $STATS_HTTP_DIR, не связанным с zashboard) - оставшийся там файл
  # только дублирует новый сервис и путает читателя двумя разными
  # адресами с похожим содержимым.
  #
  # Вызывается из prepare() в stats_service.sh при каждом прогоне (включая
  # --force), поэтому самовосстанавливается так же, как остальной код
  # этого файла: если zashboard когда-нибудь переустановят и туда снова
  # вручную скопируют stats.html - следующий прогон уберёт его опять.
  # Удаляется только файл с нашей подписью (проверка заголовка ниже) -
  # чтобы случайно не стереть чужой файл с тем же именем, если он когда-
  # нибудь там окажется.
  zdir=$(zash_ui_dir)
  [ -n "$zdir" ] || return 0
  target=$zdir/stats.html
  [ -f "$target" ] || return 0
  grep -q '<title>speedtest2 - статистика</title>' "$target" 2>/dev/null || return 0
  if rm -f "$target"; then
    say "OK: Убран устаревший $target (дублировал новый веб-сервис статистики, см. TODO.md)"
  else
    say "WARN: Не удалось убрать устаревший $target - уберите вручную"
  fi
}

render_stats() {
  # Атомарно публикует stats.json. HTTP-бэкенд запускает и перезапускает
  # stats_service.sh, прогоны speedtest2.sh его не трогают.
  statsdir=${STATS_JSON%/*}
  if [ ! -d "$statsdir" ]; then
    say "WARN: Каталог $statsdir не найден, stats.json не записан"
    return 0
  fi
  # Старый HTML-интерфейс (stats.html) удалён 2026-09-28 - убираем файл,
  # оставшийся от прежних версий, чтобы по /stats.html не открывалась
  # навсегда застывшая статистика. Одна запись в /opt и только если файл есть.
  if [ -f "$STATS_HTML" ]; then
    rm -f "$STATS_HTML" 2>/dev/null || say "WARN: Не удалось удалить устаревший $STATS_HTML"
  fi
  if [ ! -f "$RENDER_STATS" ]; then
    say "WARN: $RENDER_STATS не найден, stats.json не обновлён"
    return 0
  fi
  generated_ts=$(date '+%Y-%m-%d %H:%M:%S')
  # stats.json - данные для /api/stats (маршрут "api/stats" в
  # stats_httpd.py). Ошибка/пустой результат - только WARN: app.js сам
  # покажет отсутствие данных, а прогон спидтеста от этого не страдает.
  # Явный формат нужен старому web-компоненту при обновлении только runtime.
  if ! awk -v last="$LAST" -v nodes="$HISTORY_NODES" -v cap="$STATS_NODE_CAP" \
       -v stability="$HISTORY_STABILITY" \
       -v generated="$generated_ts" \
       -v format=json \
       -f "$RENDER_STATS" "$HISTORY_RUNS" > "$WORK/stats.json" 2> "$WORK/stats.json.err"; then
    say "WARN: render_stats.awk завершился с ошибкой, stats.json не обновлён"
    [ -s "$WORK/stats.json.err" ] && sed -n '1,3p' "$WORK/stats.json.err" >> "$RUN_LOG"
    return 0
  fi
  if [ ! -s "$WORK/stats.json" ]; then
    say "WARN: render_stats.awk вернул пустой файл, stats.json не обновлён"
    return 0
  fi
  publish_file "$WORK/stats.json" "$STATS_JSON" || say "WARN: stats.json не записан"
}

update_node_stability() {
  # Обновляет агрегат стабильности всех нод пула (node_stability.tsv) -
  # источники данных: групповой delay-check шага 4 (map.txt - весь пул,
  # alive.txt - живые + задержка) и speed-тест шага 5 (res.txt - только
  # ноды, реально прошедшие speed-тест в этом прогоне; тестируются не все
  # живые ноды каждый прогон - см. ENOUGH). Вызывается после обоих шагов,
  # до отбора победителей и публикации fast.yaml - статистика стабильности
  # пишется независимо от исхода остальных шагов прогона. Не критично для
  # работы замерщика - любая ошибка здесь WARN в лог, старый файл не
  # трогаем (та же схема, что и у record_history()).
  if [ ! -f "$NODE_STATS_UPDATE" ]; then
    say "WARN: $NODE_STATS_UPDATE не найден, node_stability.tsv не обновлён"
    return 0
  fi
  statold=$HISTORY_STABILITY
  [ -f "$statold" ] || statold=/dev/null
  if ! awk -v iso="$(date '+%Y-%m-%d %H:%M:%S')" -v window_len="$STABILITY_WINDOW" \
       -v drop_after="$STABILITY_DROP_AFTER" -v mapfile="$WORK/map.txt" \
       -v alivefile="$WORK/alive.txt" -v speedfile="$WORK/res.txt" -v skipfile="$WORK/wg_skip.txt" \
       -f "$NODE_STATS_UPDATE" "$statold" \
       > "$WORK/stability.new" 2> "$WORK/stability.err"; then
    say "WARN: node_stats_update.awk завершился с ошибкой, node_stability.tsv не обновлён"
    [ -s "$WORK/stability.err" ] && sed -n '1,3p' "$WORK/stability.err" >> "$RUN_LOG"
    return 0
  fi
  if [ ! -s "$WORK/stability.new" ]; then
    say "WARN: node_stats_update.awk вернул пустой файл, node_stability.tsv не обновлён"
    return 0
  fi
  publish_file "$WORK/stability.new" "$HISTORY_STABILITY" || say "WARN: node_stability.tsv не записан"
}

record_history() {
  # Дописывает сводку прогона в speedtest_runs.tsv и историю нод-победителей
  # в speedtest_history.tsv, применяет ротацию по HISTORY_KEEP_RUNS/HISTORY_KEEP_DAYS,
  # затем перегенерирует stats.json. Вызывается из main() после успешной
  # публикации fast.yaml или при ранних выходах (нет живых/кандидатов/победителей) -
  # сам по себе не критичен для работы замерщика: любая ошибка здесь - WARN в лог, а не остановка.
  channel=$1; threshold=$2; total=$3; alive=$4; tested=$5; good=$6; winners=$7
  status=${8:-ok}

  if [ "$HISTORY_KEEP_RUNS" = 0 ] && [ "$HISTORY_KEEP_DAYS" = 0 ]; then
    say "WARN: HISTORY_KEEP_RUNS и HISTORY_KEEP_DAYS оба 0, включаю дефолт HISTORY_KEEP_RUNS=200"
    HISTORY_KEEP_RUNS=200
  fi

  ts=$(date +%s)
  iso=$(date '+%Y-%m-%d %H:%M:%S')

  {
    [ -f "$HISTORY_RUNS" ] && cat "$HISTORY_RUNS"
    printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
      "$ts" "$iso" "$channel" "$threshold" "$total" "$alive" "$tested" "$good" "$winners" "$status"
  } > "$WORK/runs.new"
  trim_runs "$WORK/runs.new" "$WORK/runs.trimmed" "$HISTORY_KEEP_RUNS" "$HISTORY_KEEP_DAYS" "$ts"
  if ! publish_file "$WORK/runs.trimmed" "$HISTORY_RUNS"; then
    say "WARN: speedtest_runs.tsv не записан, статистика прогона потеряна"
    return 0
  fi

  cutoff=$(awk -F'\t' 'NR==1 { print $1; exit }' "$HISTORY_RUNS")

  {
    [ -f "$HISTORY_NODES" ] && cat "$HISTORY_NODES"
    if [ "$winners" -gt 0 ]; then
      awk -v ts="$ts" '{ print ts "\t" $0 }' "$WORK/win.txt.history"
    fi
  } > "$WORK/nodes.new"
  trim_nodes_since "$WORK/nodes.new" "$WORK/nodes.trimmed" "$cutoff"
  if ! publish_file "$WORK/nodes.trimmed" "$HISTORY_NODES"; then
    say "WARN: speedtest_history.tsv не записан, история нод потеряна"
  fi

  render_stats
}

record_success() {
  # Одинаковый TSV последнего замера и общая статистика для всех транспортов.
  if ! sort -rn -k1 "$WORK/full.txt" > "$WORK/last.new" 2>/dev/null ||
     [ ! -s "$WORK/last.new" ] || ! publish_file "$WORK/last.new" "$LAST"; then
    say "WARN: speedtest_last.txt не записан, прежний файл сохранён"
  fi
  record_history "$CHANNEL" "$EFFECTIVE_MIN" "$TOTAL" "$ALIVE" "$(wc -l < "$WORK/res.txt" | tr -d ' ')" "$GOOD" "$POOL_WIN" "ok"
}

looks_like_clash_yaml() {
  grep -Eq '^proxies:[[:space:]]*$' "$1" 2>/dev/null
}

validate_provider() {
  conv_file=$1
  {
    echo "mixed-port: $MIXED_PORT"
    echo "external-controller: $API"
    echo "log-level: silent"
    echo "mode: rule"
    cat "$conv_file"
    echo "proxy-groups:"
    echo "  - name: T"
    echo "    type: select"
    echo "    include-all-proxies: true"
    echo "rules:"
    echo "  - MATCH,T"
  } > "$WORK/provcheck.yaml"
  "$BIN" -t -d "$WORK" -f "$WORK/provcheck.yaml" > "$WORK/provcheck.log" 2>&1
}

convert_source() {
  src=$1
  if looks_like_clash_yaml "$src"; then
    printf '%s\n' "$src"
    return 0
  fi
  base=$(basename "$src")
  decoded="$WORK/subdec-$base.txt"
  if ! base64 -d "$src" > "$decoded" 2>/dev/null || [ ! -s "$decoded" ]; then
    if ! openssl base64 -d -A -in "$src" > "$decoded" 2>/dev/null || [ ! -s "$decoded" ]; then
      say "WARN: Источник $src не похож ни на clash-yaml, ни на base64-подписку, пропускаю"
      return 1
    fi
  fi
  if ! grep -q '^vless://' "$decoded"; then
    say "WARN: Источник $src раскодирован, но не похож на vless-подписку, пропускаю"
    return 1
  fi
  conv="$WORK/subconv-$base.yaml"
  LC_ALL=C awk -f "$SUB_CONVERT" "$decoded" > "$conv" 2> "$WORK/subconv-$base.log"
  n_converted=$(sed -n 's/.*converted=\([0-9]*\).*/\1/p' "$WORK/subconv-$base.log")
  if [ -z "${n_converted:-}" ] || [ "$n_converted" -eq 0 ]; then
    say "WARN: Из $src не удалось получить ни одной ноды, пропускаю"
    return 1
  fi
  if ! validate_provider "$conv"; then
    say "WARN: Конфиг из $src не прошёл проверку \$BIN -t, пропускаю весь провайдер"
    tail -3 "$WORK/provcheck.log" >> "$RUN_LOG"
    return 1
  fi
  printf '%s\n' "$conv"
  return 0
}

prepare_nodes() {
  # speedtest2.env сохраняет SOURCES при установке, но список провайдеров в
  # config.yaml может измениться позже через конструктор или YAML-редактор.
  # Перед каждым прогоном берём актуальные пути; при ошибке разбора оставляем
  # прежний список, чтобы не потерять рабочие источники.
  : > "$WORK/raw_prefixes.tsv"
  : > "$WORK/prefixes.tsv"
  if [ -f "$MAIN_CONFIG" ] && [ -f "$UPDATE_PROVIDERS_AWK" ]; then
    if parsed_sources=$(awk -v CONFIG="$MAIN_CONFIG" -v CONFDIR="$(dirname "$MAIN_CONFIG")" \
      -v PREFIXOUT="$WORK/raw_prefixes.tsv" \
      -f "$UPDATE_PROVIDERS_AWK" "$MAIN_CONFIG" 2> "$WORK/providers.err"); then
      fresh_sources=$(printf '%s\n' "$parsed_sources" | sed -n "s/^SOURCES='\(.*\)'$/\1/p")
      [ -z "$fresh_sources" ] || SOURCES=$fresh_sources
    elif grep -q 'Не найдено ни одного проверенного proxy-provider с url' "$WORK/providers.err"; then
      SOURCES=$MAIN_CONFIG
    fi
  fi
  conv_sources=""
  for src in $SOURCES; do
    csrc=$(convert_source "$src") || continue
    conv_sources="$conv_sources $csrc"
    if [ -s "$WORK/raw_prefixes.tsv" ]; then
      src_pfx=$(awk -F '\t' -v s="$src" '$1 == s { print $2; exit }' "$WORK/raw_prefixes.tsv")
      [ -n "$src_pfx" ] && printf '%s\t%s\n' "$csrc" "$src_pfx" >> "$WORK/prefixes.tsv"
    fi
  done
  if [ -z "$conv_sources" ]; then
    say "WARN: Ни один источник не прошёл проверку/конвертацию, пул пуст"
    : > "$WORK/all.yaml"
    echo 0 > "$WORK/cnt.txt"
    return 0
  fi
  : > "$WORK/wg.txt"
  awk -v NODEDIR="$WORK/nodes" -v MAPFILE="$WORK/map.txt" -v WGFILE="$WORK/wg.txt" \
      -v CNTFILE="$WORK/cnt.txt" -v BLOCK="$BLOCK" -v EXTYPE="$EXTYPE" \
      -v PREFIXMAP="$WORK/prefixes.tsv" \
      -f "$PREP" $conv_sources > "$WORK/all.yaml" 2> "$WORK/prep.err"
}

# Отпечаток провайдера fast (path: ./fast.yaml) - копия has_fast_group()
# из uninstall.sh.
has_fast_group() {
  grep -qE '^[[:space:]]*path:[[:space:]]*[^[:space:]]*/?fast\.yaml[[:space:]]*$' "$1" 2>/dev/null
}

reload_provider() {
  main_curl -f -s -m 10 -X PUT "http://$API_MAIN/providers/proxies/fast" >/dev/null 2>&1
}

# --- API основного ядра и WireGuard/AmneziaWG через него ---

# main_api_init - адрес и secret API основного ядра из рабочего конфига
# (external-controller/secret - только однострочные значения верхнего
# уровня). secret уходит в заголовок через файл настроек curl (-K) с правами
# 0600, а не в аргументы (их видно в ps). MAIN_API_OK=1, если адрес
# определён; без external-controller остаётся API_MAIN по умолчанию.
main_api_init() {
  MAIN_API_OK=0
  # Ссылка config.yaml на начало прогона: по ней wg_publish_config замечает
  # переключение профиля (пусто - config.yaml обычный файл).
  RUN_CONFIG_LINK=$(readlink "$MAIN_CONFIG" 2>/dev/null || true)
  MAIN_CURL_CFG=$WORK/main-api.curl
  ( umask 077; : > "$MAIN_CURL_CFG" ) || { MAIN_CURL_CFG=; return 1; }
  [ -f "$MAIN_CONFIG" ] || return 1
  main_vals=$(awk '
    function val(s) { sub(/^[^:]*:[ \t]*/, "", s); sub(/[ \t]+#.*$/, "", s); sub(/[ \t\r]+$/, "", s)
      if (s ~ /^".*"$/ || s ~ /^\047.*\047$/) s = substr(s, 2, length(s) - 2); return s }
    /^external-controller:/ { c = val($0) }
    /^secret:/ { k = val($0) }
    END { printf "%s\t%s", c, k }' "$MAIN_CONFIG") || return 1
  main_ctl=${main_vals%%"$(printf '\t')"*}
  main_secret=${main_vals#*"$(printf '\t')"}
  [ -n "$main_ctl" ] || return 1
  main_port=${main_ctl##*:}
  case $main_port in ''|*[!0-9]*) return 1 ;; esac
  case $main_ctl in
    :*|0.0.0.0:*|'[::]:'*|'::':*) main_host=127.0.0.1 ;;
    *) main_host=${main_ctl%:*} ;;
  esac
  case $main_host in ''|*[!A-Za-z0-9.:\[\]-]*) return 1 ;; esac
  if [ -n "$main_secret" ]; then
    case $main_secret in *'"'*|*'\'*) return 1 ;; esac
    printf 'header = "Authorization: Bearer %s"\n' "$main_secret" > "$MAIN_CURL_CFG" || return 1
  fi
  API_MAIN=$main_host:$main_port
  MAIN_API_OK=1
}

main_curl() {
  if [ -n "$MAIN_CURL_CFG" ]; then curl -K "$MAIN_CURL_CFG" "$@"; else curl "$@"; fi
}

# urlencode - процентное кодирование всего, кроме [A-Za-z0-9._~-] (имена нод
# бывают с пробелами, эмодзи и скобками). Только awk в побайтовом режиме
# (LC_ALL=C): минимальный BusyBox od на Keenetic не знает -t/-A, и прежняя
# версия через od давала пустую строку - запросы уходили на /proxies/.
urlencode() {
  printf '%s\n' "$1" | LC_ALL=C awk '
    BEGIN { for (i = 1; i < 256; i++) ord[sprintf("%c", i)] = i }
    NR > 1 { printf "%%0A" }
    { for (i = 1; i <= length($0); i++) { c = substr($0, i, 1)
        if (c ~ /[A-Za-z0-9._~-]/) printf "%s", c; else printf "%%%02X", ord[c] } }'
}

json_escape() {
  printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'
}

# wg_group_members - имена из поля "all" группы WG_GROUP основного ядра, по
# одному в строке. \u-экранирование Go (<, >, &) раскрывается, прочие
# экранированные символы дают заведомо несовпадающее имя.
wg_group_members() {
  main_curl -f -s -m 5 "http://$API_MAIN/proxies/$(urlencode "$WG_GROUP")" > "$WORK/wg-group.json" 2>/dev/null || return 1
  # Ответ списка всех прокси (/proxies/ при пустом имени) - не наша группа.
  grep -q '"proxies":{' "$WORK/wg-group.json" && return 1
  awk 'BEGIN { RS = "\001" }
  {
    s = $0; i = index(s, "\"all\":[")
    if (!i) exit 1
    i += 7; n = length(s); q = 0
    while (i <= n) {
      c = substr(s, i, 1)
      if (!q) {
        if (c == "]") { found = 1; break }
        if (c == "\"") { q = 1; out = "" }
        i++; continue
      }
      if (c == "\\") {
        d = substr(s, i + 1, 1)
        if (d == "u") {
          h = tolower(substr(s, i + 2, 4))
          ch = (h == "003c") ? "<" : (h == "003e") ? ">" : (h == "0026") ? "&" : "\001"
          out = out ch
          i += 6; continue
        }
        # BusyBox awk читает "out ((...))" как вызов функции out - через переменную.
        ch = (d == "n" || d == "t" || d == "r") ? "\001" : d
        out = out ch; i += 2; continue
      }
      if (c == "\"") { print out; q = 0; i++; continue }
      out = out c; i++
    }
  }
  END { exit !found }' "$WORK/wg-group.json"
}

# wg_prepare - из $WORK/wg.txt (idx<TAB>имя, prep.awk) отбирает ноды, которые
# можно проверить через основное ядро ($WORK/wg_ok.txt), остальные - в
# $WORK/wg_skip.txt (idx) с причиной в логе. Второе ядро такие ноды не
# получает никогда - второй клиент с тем же ключом ломает соединение.
wg_prepare() {
  : > "$WORK/wg_ok.txt"; : > "$WORK/wg_skip.txt"
  [ -s "$WORK/wg.txt" ] || return 0
  wg_reason=
  if ! grep -q "^  - name: $WG_LISTENER\$" "$MAIN_CONFIG" 2>/dev/null; then
    wg_reason="в рабочем конфиге нет входа $WG_LISTENER (нужна миграция конфига через обновление)"
  elif [ "$MAIN_API_OK" != 1 ]; then
    wg_reason="не удалось определить адрес или secret API основного ядра"
  elif command -v netstat >/dev/null 2>&1 && ! netstat -ltn 2>/dev/null | awk -v p=":$WG_PORT" 'substr($4, length($4) - length(p) + 1) == p { f = 1 } END { exit !f }'; then
    wg_reason="вход 127.0.0.1:$WG_PORT не слушает (основное ядро не перезапущено после миграции?)"
  elif ! wg_group_members > "$WORK/wg-members.txt"; then
    wg_reason="группа $WG_GROUP недоступна через API основного ядра"
  fi
  if [ -n "$wg_reason" ]; then
    cut -f1 "$WORK/wg.txt" > "$WORK/wg_skip.txt"
    say "WARN: WireGuard/AmneziaWG-ноды ($(wc -l < "$WORK/wg.txt" | tr -d ' ')) не проверяются: $wg_reason"
    return 0
  fi
  while IFS="$(printf '\t')" read -r wg_idx wg_name; do
    [ -n "$wg_idx" ] || continue
    wg_dups=$(WG_NAME="$wg_name" awk -F '\t' '$2 == ENVIRON["WG_NAME"] { c++ } END { print c + 0 }' "$WORK/map.txt")
    wg_members=$(grep -cxF -- "$wg_name" "$WORK/wg-members.txt" 2>/dev/null) || wg_members=0
    if [ "$wg_dups" -gt 1 ]; then
      wg_why="имя встречается в пуле несколько раз"
    elif [ "$wg_members" != 1 ]; then
      wg_why="нет в группе $WG_GROUP основного ядра (другое имя, например префикс провайдера?)"
    else
      printf '%s\t%s\n' "$wg_idx" "$wg_name" >> "$WORK/wg_ok.txt"
      continue
    fi
    echo "$wg_idx" >> "$WORK/wg_skip.txt"
    say "WARN: WG-нода не проверяется: $wg_name - $wg_why"
  done < "$WORK/wg.txt"
}

wg_delay_one() {
  main_curl -s -m $((DELAY_TIMEOUT_MS / 1000 + 3)) \
    "http://$API_MAIN/proxies/$(urlencode "$1")/delay?url=$DELAY_URL&timeout=$DELAY_TIMEOUT_MS" 2>/dev/null \
    | sed -n 's/.*"delay":\([0-9][0-9]*\).*/\1/p'
}

# wg_delays - задержка WG-нод через основное ядро; первый запрос прогревает
# туннель (рукопожатие), в зачёт идёт второй. Дописывает "delay idx" в
# $WORK/alive.raw, как fetch_delays() для второго ядра.
wg_delays() {
  while IFS="$(printf '\t')" read -r wg_idx wg_name; do
    [ -n "$wg_idx" ] || continue
    wg_delay_one "$wg_name" > /dev/null
    wg_d=$(wg_delay_one "$wg_name")
    [ "${wg_d:-0}" -gt 0 ] 2>/dev/null && echo "$wg_d $wg_idx" >> "$WORK/alive.raw"
  done < "$WORK/wg_ok.txt"
  return 0
}

# WG-победители входят в быстрый пул ссылками на исходные ноды.
# Конфиг перечитывается только при изменении состава; копий туннелей нет.
# При общем отборе состав ссылок равен победителям; старый вызов без
# списка победителей сохраняет незамеренные ноды для совместимости.
# $3: 1 - в пуле только WG, 0 - свежий fast.yaml уже опубликован.
wg_publish_fast() {
  # При обычных победителях убрать устаревшие ссылки и вернуть fast
  # нужно даже тогда, когда на этот раз не проверялась ни одна WG.
  if [ ! -s "$WORK/wg_ok.txt" ]; then
    [ "${3:-}" = 0 ] && [ -f "$MAIN_CONFIG" ] || return 0
    awk '
      /^    # MST-WG-ONLY use:/ { found = 1 }
      /# --- FAST_WG_REF:BEGIN ---/ { inside = 1 }
      /# --- FAST_WG_REF:END ---/ { inside = 0 }
      inside && /^ *proxies:/ { found = 1 }
      END { exit !found }
    ' "$MAIN_CONFIG" || return 0
  fi
  if ! wg_publish_config "$1" "${2:-}" "${3:-}"; then
    say "WARN: Не удалось применить WG-победителей к быстрому пулу; см. причину выше"
    return 1
  fi
  return 0
}

wg_reload_config() {
  main_curl -f -s -m 30 -X PUT -H 'Content-Type: application/json' \
    --data-binary "{\"path\":\"$(json_escape "$MAIN_CONFIG")\"}" \
    "http://$API_MAIN/configs" >/dev/null 2>&1
}

# Фактический файл рабочего конфига. config.yaml может быть ссылкой на профиль
# внутри $MIHOMO_DIR (так переключает профили XKeen UI: config.yaml ->
# profiles/<имя>.yaml) - тогда правится сам профиль, ссылка не трогается.
# Правила те же, что у обновлятора (update_prepare.sh:config_path): одна
# ссылка, цель внутри $MIHOMO_DIR, без "..", "." и цепочек; остальное - отказ.
# Задаёт WG_CFG (файл) и WG_PROFILE (имя профиля, пусто без ссылки), WG_LINK -
# текст ссылки для проверки, что профиль не переключили за время прогона.
wg_config_resolve() {
  WG_CFG=$MAIN_CONFIG; WG_PROFILE=; WG_LINK=
  [ -L "$MAIN_CONFIG" ] || {
    [ -f "$WG_CFG" ] || { say "WARN: Конфиг $MAIN_CONFIG не обычный файл"; return 1; }
    return 0
  }
  WG_LINK=$(readlink "$MAIN_CONFIG") || { say "WARN: Не удалось прочитать ссылку конфига $MAIN_CONFIG"; return 1; }
  case $WG_LINK in
    "$MIHOMO_DIR"/*) WG_CFG=$WG_LINK ;;
    /*|'') say "WARN: Ссылка конфига ведёт за пределы $MIHOMO_DIR: $WG_LINK; WG-победители не применены"; return 1 ;;
    *) WG_CFG=$MIHOMO_DIR/$WG_LINK ;;
  esac
  case ${WG_CFG#"$MIHOMO_DIR"/} in
    ''|.|..|./*|../*|*/.|*/..|*/./*|*/../*|*//*)
      say "WARN: Недопустимая цель ссылки конфига: $WG_LINK"; return 1 ;;
  esac
  if [ -L "$WG_CFG" ] || [ ! -f "$WG_CFG" ]; then
    say "WARN: Цель ссылки конфига ($WG_CFG) не обычный файл; цепочки ссылок не поддерживаются"; return 1
  fi
  WG_PROFILE=${WG_CFG##*/}; WG_PROFILE=${WG_PROFILE%.yaml}
  return 0
}

# Подоболочка ограничивает время жизни блокировки редактора и отката.
wg_publish_config() (
  [ -f "$FAST_WG_AWK" ] || {
    say "WARN: Нет обработчика WG ($FAST_WG_AWK); переустановите проект"; exit 1;
  }
  wg_config_resolve || exit 1
  wg_cfg=$WG_CFG
  [ -z "$WG_PROFILE" ] || say "WG: Активный профиль: $WG_PROFILE"
  grep -q '^[ ]*# --- FAST_WG_REF:BEGIN ---' "$wg_cfg" || {
    say "WARN: В конфиге нет блока WG-победителей; обновите конфиг"; exit 1;
  }
  if ! mkdir "$CONFIGEDIT_LOCK" 2>/dev/null; then
    say "WARN: Конфиг занят редактором; WG-победители не применены"; exit 1
  fi
  wg_pending=0
  wg_config_cleanup() {
    if [ "$wg_pending" = 1 ]; then
      if publish_file "$WORK/wg-config.old" "$wg_cfg"; then
        wg_reload_config || say "WARN: Прежний конфиг восстановлен на диске, но API не подтвердил его применение"
      else
        say "WARN: Не удалось восстановить прежний конфиг после ошибки применения"
      fi
    fi
    [ -z "$PUBLISH_TMP" ] || rm -f "$PUBLISH_TMP"
    rm -rf "$CONFIGEDIT_LOCK"
  }
  trap wg_config_cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM HUP
  echo $$ > "$CONFIGEDIT_LOCK/pid" || exit 1
  cp -p "$wg_cfg" "$WORK/wg-config.old" || exit 1
  cp -p "$wg_cfg" "$WORK/wg-config.new" || exit 1
  : > "$WORK/wg-winners" || exit 1
  : > "$WORK/wg-tested" || exit 1
  awk -F '\t' -v results="$WORK/res.txt" -v min="$1" -v selected="$2" \
      -v winners="$WORK/wg-winners" -v tested="$WORK/wg-tested" '
    BEGIN { while ((getline l < results) > 0) { split(l, a, " "); speed[a[2]] = a[1] + 0 } }
    $1 in speed { print $2 > tested }
    selected == "" && ($1 in speed) && speed[$1] >= min { print $2 > winners }
  ' "$WORK/wg_ok.txt" || exit 1
  if [ -n "$2" ]; then
    cp "$2" "$WORK/wg-winners" || exit 1
  fi
  tested_file=$WORK/wg-tested
  [ -z "$2" ] || tested_file=
  awk -v WG_ONLY="$3" -v WINNERS="$WORK/wg-winners" -v TESTED="$tested_file" \
    -f "$FAST_WG_AWK" "$WORK/wg-config.old" > "$WORK/wg-config.new" || exit 1
  cmp -s "$WORK/wg-config.old" "$WORK/wg-config.new" && exit 0
  if ! "$BIN" -t -d "$MIHOMO_DIR" -f "$WORK/wg-config.new" > "$WORK/wg-check.log" 2>&1; then
    say "WARN: Конфиг с WG-победителями не прошёл проверку; прежний сохранён"; exit 1
  fi
  # Чужие изменения без общей блокировки тоже не перезаписываем.
  cmp -s "$wg_cfg" "$WORK/wg-config.old" || exit 1
  # Профиль переключили, пока шёл прогон: победители относятся к прежнему, а
  # config.yaml теперь указывает на другой.
  [ "${RUN_CONFIG_LINK-$WG_LINK}" = "$WG_LINK" ] || {
    say "WARN: Профиль конфига переключён во время прогона; WG-победители не применены"; exit 1
  }
  wg_pending=1
  publish_file "$WORK/wg-config.new" "$wg_cfg" || exit 1
  if ! wg_reload_config; then
    say "WARN: API не применил WG-победителей; восстанавливаю прежний конфиг"; exit 1
  fi
  wg_pending=0
  say "WG: Прямые ссылки в '⚡ Быстрый пул' обновлены"
)

wg_select() {
  main_curl -f -s -m 3 -X PUT -H 'Content-Type: application/json' \
    --data-binary "{\"name\":\"$(json_escape "$1")\"}" \
    "http://$API_MAIN/proxies/$(urlencode "$WG_GROUP")" >/dev/null 2>&1
}

write_test_config() {
  # Пул второго ядра - map2.txt (без WireGuard/AmneziaWG, см. main()); без
  # него (вызов вне main) - весь map.txt.
  pool2=$WORK/map2.txt
  [ -f "$pool2" ] || pool2=$WORK/map.txt
  # T содержит весь пул, но используется только для последовательного
  # переключения нод во время замера скорости. Группы D0001... разбивают
  # массовый delay-check на небольшие последовательные партии: внутри
  # каждой Mihomo проверяет ноды параллельно, между партиями - нет.
  awk -F '\t' -v size="$DELAY_BATCH_SIZE" '
    (NR - 1) % size == 0 {
      group++
      printf "  - name: D%04d\n", group
      print "    type: select"
      print "    proxies:"
    }
    { print "      - " $1 }
  ' "$pool2" > "$WORK/delay_groups.yaml"

  awk -v size="$DELAY_BATCH_SIZE" '
    (NR - 1) % size == 0 { printf "D%04d\n", ++group }
  ' "$pool2" > "$WORK/delay_groups.txt"

  {
    echo "mixed-port: $MIXED_PORT"
    echo "external-controller: $API"
    echo "log-level: silent"
    echo "mode: rule"
    # Метка исключает соединения второго ядра из перехвата OUTPUT в XKeen.
    echo "routing-mark: 255"
    echo "proxies:"
    cat "$WORK/all.yaml"
    echo "proxy-groups:"
    echo "  - name: T"
    echo "    type: select"
    echo "    include-all-proxies: true"
    cat "$WORK/delay_groups.yaml"
    echo "rules:"
    echo "  - MATCH,T"
  } > "$WORK/config.yaml"
}

fetch_delays() {
  : > "$WORK/alive.raw"
  delay_batches_ok=0
  while IFS= read -r delay_group; do
    [ -n "$delay_group" ] || continue
    delay_json=$WORK/delay-$delay_group.json
    if curl -f -s -m 10 \
         "http://$API/group/$delay_group/delay?url=$DELAY_URL&timeout=$DELAY_TIMEOUT_MS" \
         -o "$delay_json" 2>/dev/null; then
      delay_batches_ok=$((delay_batches_ok + 1))
      tr ',' '\n' < "$delay_json" \
        | sed -n 's/.*"\(n[0-9]\{4\}\)":\([0-9]*\).*/\2 \1/p' \
        >> "$WORK/alive.raw"
    else
      say "WARN: Пакетная проверка задержки $delay_group не выполнена, продолжаю с остальными"
    fi
  done < "$WORK/delay_groups.txt"

  sort -n "$WORK/alive.raw" > "$WORK/alive.txt"
  [ "$delay_batches_ok" -gt 0 ]
}

select_proxy() {
  idx=$1
  curl -f -s -m 3 -X PUT -H 'Content-Type: application/json' \
       --data-binary "{\"name\":\"$idx\"}" "http://$API/proxies/T" >/dev/null 2>&1
}

normalize_speed() {
  speed=${1%%.*}
  case $speed in
    ''|*[!0-9]*) echo 0 ;;
    *) echo "$speed" ;;
  esac
}

accepted_speed() {
  http_status=$1
  raw_speed=$2
  case $http_status in
    2[0-9][0-9]) normalize_speed "$raw_speed" ;;
    *) echo 0 ;;
  esac
}

compute_threshold() {
  channel=$1
  awk -v c="$channel" -v r="$MIN_RATIO" -v f="$MIN_FLOOR" 'BEGIN {
    t = int(c * r)
    print (t > f) ? t : f
  }'
}

measure_direct() {
  METRICS=$(curl -s -m "$DL_TIMEOUT" -o /dev/null -w '%{http_code} %{speed_download}' \
            "$SPEED_URL" 2>/dev/null) || METRICS=""
  HTTP_STATUS=${METRICS%% *}
  SP_RAW=${METRICS#* }
  accepted_speed "$HTTP_STATUS" "$SP_RAW"
}

cleanup() {
  trap - EXIT INT TERM
  if [ -n "$MPID" ]; then
    kill "$MPID" 2>/dev/null || true
    wait "$MPID" 2>/dev/null || true
    MPID=
  fi
  [ -n "$PUBLISH_TMP" ] && rm -f "$PUBLISH_TMP"
  # Страховка на случай, если цикл шага 5 (write_progress 0 после него,
  # см. main()) не был достигнут - ранний return/exit по ходу самого
  # цикла, INT/TERM и т.п.: без этого progress.json мог бы остаться
  # running:true до следующего прогона. Порядок важен - до rm -rf "$WORK"
  # (write_progress читает "$WORK/progress.tsv").
  [ "$PROGRESS_ACTIVE" = 1 ] && write_progress 0
  # Журнал - после write_progress: её WARN тоже должны попасть в speedtest.log.
  flush_log 2>/dev/null || true
  [ -n "$WORK" ] && rm -rf "$WORK"
  if [ "$LOCK_HELD" = 1 ]; then
    rm -rf "$LOCK"
    LOCK_HELD=0
  fi
}

main() {
case $MAX_TESTED in
  ''|*[!0-9]*) say "WARN: MAX_TESTED должен быть целым неотрицательным числом"; return 1 ;;
esac
case $ENOUGH in
  ''|*[!0-9]*) say "WARN: ENOUGH должен быть целым неотрицательным числом"; return 1 ;;
esac
if [ -z "$BLOCK" ]; then
  say "WARN: BLOCK не задан; запустите install.sh для создания speedtest2.env"
  return 1
fi
if ! acquire_lock; then
  OLD=$(cat "$LOCK/pid" 2>/dev/null)
  say "WARN: Уже выполняется${OLD:+ (pid $OLD)}, выхожу"
  return 0
fi
install_traps

# После публикации PID новый подбор уже не стартует. Даём текущей ноде
# завершить основной и контрольный запросы (до 5,5 с каждый).
hc_file=${MONITORING_RUNTIME_DIR:-$TMPROOT/mihomo-speedtest-monitoring}/host_check.json
hc_wait=0
while [ -f "$hc_file" ] && [ ! -L "$hc_file" ]; do
  hc_pid=$(sed -n 's/.*"pid":\([0-9][0-9]*\).*/\1/p' "$hc_file" 2>/dev/null) || break
  [ -n "$hc_pid" ] && kill -0 "$hc_pid" 2>/dev/null || break
  if [ "$hc_wait" -ge 12 ]; then
    say "WARN: Проверка хоста не завершилась, пропускаю замер"
    return 0
  fi
  sleep 1
  hc_wait=$((hc_wait + 1))
done

if ! mkdir -p "$WORK/nodes"; then
  say "WARN: Не удалось создать временный каталог $WORK"
  return 0
fi
echo "=== $(date) start ===" >> "$RUN_LOG"

# 1. разбор кэшей провайдеров: ноды по файлам + конфиг с техническими именами
if ! prepare_nodes; then
  say "WARN: prep.awk не разобрал входной YAML, fast.yaml не трогаю"
  [ -s "$WORK/prep.err" ] && sed -n '1,3p' "$WORK/prep.err" >> "$RUN_LOG"
  exit 0
fi
TOTAL=$(cat "$WORK/cnt.txt" 2>/dev/null)
[ -z "$TOTAL" ] && TOTAL=0
if [ "$TOTAL" -lt 1 ]; then
  say "WARN: Ни одной ноды не разобрано, fast.yaml не трогаю"; exit 0
fi

# WireGuard/AmneziaWG (wg.txt) во второе ядро не попадают вовсе: пул второго
# ядра - map2.txt; их проверяет основное ядро (wg_prepare/wg_delays ниже).
main_api_init || true
awk -F '\t' -v wgfile="$WORK/wg.txt" '
  BEGIN { while ((getline l < wgfile) > 0) { split(l, f, "\t"); wg[f[1]] = 1 } }
  !($1 in wg)' "$WORK/map.txt" > "$WORK/map2.txt"
WG_TOTAL=$(wc -l < "$WORK/wg.txt" | tr -d ' ')
POOL2=$(wc -l < "$WORK/map2.txt" | tr -d ' ')
: > "$WORK/alive.raw"

if [ "$POOL2" -gt 0 ]; then
# 2. конфиг для тестового ядра
write_test_config

if ! "$BIN" -t -d "$WORK" -f "$WORK/config.yaml" > "$WORK/test.log" 2>&1; then
  say "WARN: Тестовый конфиг не прошёл валидацию, fast.yaml не трогаю"
  tail -3 "$WORK/test.log" >> "$RUN_LOG"; exit 0
fi

# 3. поднять тестовое ядро
"$BIN" -d "$WORK" > "$WORK/run.log" 2>&1 &
MPID=$!
i=0
while [ $i -lt 20 ]; do
  curl -s -m 2 "http://$API/version" > /dev/null 2>&1 && break
  sleep 1; i=$((i+1))
done
if ! curl -s -m 2 "http://$API/version" > /dev/null 2>&1; then
  say "WARN: Тестовое ядро не поднялось, fast.yaml не трогаю"; exit 0
fi

# 4. отсев мёртвых последовательными пакетами (внутри пакета - параллельно)
if ! fetch_delays; then
  say "WARN: Групповая проверка задержки не выполнена, fast.yaml не трогаю"
  exit 0
fi
else
  say "Второе ядро не запускается: в пуле только WireGuard/AmneziaWG-ноды"
fi

# 4a. WireGuard/AmneziaWG - через основное ядро (вход $WG_LISTENER, группа $WG_GROUP)
if [ "$WG_TOTAL" -gt 0 ]; then
  wg_prepare
  wg_delays
  say "WireGuard/AmneziaWG: $WG_TOTAL в пуле, проверяются через основное ядро: $(wc -l < "$WORK/wg_ok.txt" | tr -d ' ')"
else
  : > "$WORK/wg_ok.txt"; : > "$WORK/wg_skip.txt"
fi
sort -n "$WORK/alive.raw" > "$WORK/alive.txt"
ALIVE=$(wc -l < "$WORK/alive.txt")
say "Нод в пуле: $TOTAL, живых: $ALIVE"
: > "$WORK/res.txt"
if [ "$ALIVE" -lt 1 ]; then
  update_node_stability
  record_history "" "" "$TOTAL" 0 0 0 0 "no_alive"
  say "WARN: Живых нод нет, fast.yaml не трогаю"; exit 0
fi

# 5. отбор по задержке и количеству до последовательных загрузок
select_candidates "$WORK/alive.txt" "$WORK/candidates.txt"
CANDIDATES=$(wc -l < "$WORK/candidates.txt")
say "Кандидатов на скорость: $CANDIDATES из $ALIVE живых; MAX_TESTED=$MAX_TESTED"
if [ "$CANDIDATES" -lt 1 ]; then
  update_node_stability
  record_history "" "" "$TOTAL" "$ALIVE" 0 0 0 "no_candidates"
  say "WARN: Нет кандидатов в пределах лимитов, сохраняю прежний fast.yaml"
  exit 0
fi
CHANNEL=$(measure_direct)
if [ "${FIXED_MIN_SPEED:-0}" -gt 0 ] 2>/dev/null; then
  # Простой режим: порог задан напрямую, канал меряется только для журнала/истории.
  EFFECTIVE_MIN=$FIXED_MIN_SPEED
  if [ "$CHANNEL" -gt 0 ] 2>/dev/null; then
    say "Канал: $(format_mbit "$CHANNEL") Мбит/с, порог (фиксированный): $(format_mbit "$EFFECTIVE_MIN") Мбит/с"
  else
    say "Прямой замер канала не удался, порог (фиксированный): $(format_mbit "$EFFECTIVE_MIN") Мбит/с"
  fi
elif [ "$CHANNEL" -gt 0 ] 2>/dev/null; then
  EFFECTIVE_MIN=$(compute_threshold "$CHANNEL")
  say "Канал: $(format_mbit "$CHANNEL") Мбит/с, порог: $(format_mbit "$EFFECTIVE_MIN") Мбит/с"
else
  EFFECTIVE_MIN=$MIN_SPEED
  say "WARN: Прямой замер канала не удался, порог из настроек: $(format_mbit "$EFFECTIVE_MIN") Мбит/с"
fi
PROGRESS_TOTAL=$CANDIDATES
PROGRESS_STARTED_ISO=$(date '+%Y-%m-%d %H:%M:%S')
PROGRESS_ACTIVE=1
: > "$WORK/progress.tsv"
write_progress 1
GOOD=0
: > "$WORK/good_names.txt"
while read -r D IDX; do
  WG_NAME=$(awk -F '\t' -v k="$IDX" '$1 == k { print $2 }' "$WORK/wg_ok.txt")
  if [ -n "$WG_NAME" ]; then
    wg_select "$WG_NAME" || { say "WARN: Не удалось выбрать $WG_NAME в группе $WG_GROUP основного ядра"; continue; }
    SPEED_PORT=$WG_PORT
  else
    select_proxy "$IDX" || continue
    SPEED_PORT=$MIXED_PORT
  fi
  METRICS=$(curl -s -m "$DL_TIMEOUT" -o /dev/null -w '%{http_code} %{speed_download}' \
            -x "http://127.0.0.1:$SPEED_PORT" "$SPEED_URL" 2>/dev/null)
  HTTP_STATUS=${METRICS%% *}
  SP_RAW=${METRICS#* }
  SP=$(accepted_speed "$HTTP_STATUS" "$SP_RAW")
  echo "$SP $IDX" >> "$WORK/res.txt"
  NM=$(awk -v k="$IDX" -F'	' '$1 == k {print $2}' "$WORK/map.txt")
  echo "$(format_mbit "$SP")	Мбит/с	$NM" >> "$WORK/full.txt"
  [ "$FORCE" = 1 ] && say "  $(format_mbit "$SP") Мбит/с  $NM"
  PROGRESS_STATUS=slow
  [ "$SP" -ge "$EFFECTIVE_MIN" ] && PROGRESS_STATUS=ok
  printf '%s\t%s\t%s\n' "$NM" "$SP" "$PROGRESS_STATUS" >> "$WORK/progress.tsv"
  write_progress 1
  if [ "$SP" -ge "$EFFECTIVE_MIN" ] && remember_name "$NM" "$WORK/good_names.txt"; then
    GOOD=$((GOOD+1))
    [ "$ENOUGH" -gt 0 ] && [ "$GOOD" -ge "$ENOUGH" ] && break
  fi
done < "$WORK/candidates.txt"
write_progress 0
update_node_stability

# 6. отбор победителей и сборка fast.yaml
# WG/AWG-ноды в fast.yaml не пишутся: полное определение подняло бы в
# основном ядре второго клиента с тем же ключом, а псевдоним direct +
# dialer-proxy на роутере шёл мимо туннеля (задержка 33 мс против 126 мс).
# Отбор идёт по общим результатам, а WG-победители публикуются отдельно.
if [ -s "$WORK/wg_ok.txt" ]; then
  while read -r WSP WIDX; do
    WNM=$(awk -F '\t' -v k="$WIDX" '$1 == k { print $2 }' "$WORK/wg_ok.txt")
    [ -n "$WNM" ] && say "WG: $(format_mbit "$WSP") Мбит/с  $WNM"
  done < "$WORK/res.txt"
fi
select_winners "$WORK/res.txt" "$WORK/map.txt" "$WORK/win.txt" "$EFFECTIVE_MIN" "$TOPN" "$MIN_WINNERS" \
  "$HISTORY_STABILITY" "$WORK/wg_ok.txt" "$WORK/win-wg.txt"
if [ -s "$WORK/win.txt.unstable" ]; then
  say "Не взяты в fast.yaml как нестабильные (uptime за $STABLE_LOOKBACK прогонов ниже $STABLE_MIN_UPTIME%): $(wc -l < "$WORK/win.txt.unstable" | tr -d ' ')"
  while read -r UPCT UNM; do say "  $UPCT  $UNM"; done < "$WORK/win.txt.unstable"
fi
WIN=$(wc -l < "$WORK/win.txt")
WG_WIN=$(wc -l < "$WORK/win-wg.txt")
POOL_WIN=$((WIN + WG_WIN))
BELOW_MIN=$(cat "$WORK/win.txt.below")
below_note=""
if [ "$BELOW_MIN" -ne 0 ]; then
  if [ "${FIXED_MIN_SPEED:-0}" -gt 0 ] 2>/dev/null; then
    below_note=" (всего $POOL_WIN в быстром пуле, из них $BELOW_MIN ниже порога скорости - добрано до минимума $MIN_WINNERS)"
  else
    below_note=" (всего $POOL_WIN в быстром пуле, из них $BELOW_MIN ниже порога скорости - заполнено до лимита $TOPN)"
  fi
fi
if [ "$WIN" -lt 1 ]; then
  if [ "$WG_WIN" -gt 0 ]; then
    if ! wg_publish_fast "$EFFECTIVE_MIN" "$WORK/win-wg.txt" 1; then
      record_history "$CHANNEL" "$EFFECTIVE_MIN" "$TOTAL" "$ALIVE" "$(wc -l < "$WORK/res.txt" | tr -d ' ')" "$GOOD" 0 "publish_failed"
      exit 0
    fi
    say "WG: Отобрано $WG_WIN нод для быстрого пула (только WG, прежний fast.yaml в пул не входит)$below_note"
  else
    say "WARN: Рабочих победителей для быстрого пула нет, оставляю прежний fast.yaml"
  fi
  best_line=$(sort -rn "$WORK/res.txt" | head -1)
  best_sp=${best_line%% *}
  best_idx=${best_line#* }
  best_nm=$(awk -v k="$best_idx" -F'\t' '$1 == k {print $2}' "$WORK/map.txt")
  say "Лучший результат: $(format_mbit "$best_sp") Мбит/с  $best_nm"
  if [ "$WG_WIN" -gt 0 ]; then
    record_success
  else
    record_history "$CHANNEL" "$EFFECTIVE_MIN" "$TOTAL" "$ALIVE" "$(wc -l < "$WORK/res.txt" | tr -d ' ')" "$GOOD" 0 "no_winners"
  fi
  exit 0
fi

echo "proxies:" > "$WORK/fast.new"
while read -r SP IDX; do
  NAME=$(awk -v k="$IDX" -F'\t' '$1 == k {print $2}' "$WORK/map.txt")
  cat "$WORK/nodes/$IDX.yaml" >> "$WORK/fast.new"
  say "  $(format_mbit "$SP") Мбит/с  $NAME"
done < "$WORK/win.txt"

# 7. проверить, что собранное читается
{
  echo "mixed-port: 7893"; echo "mode: rule"
  cat "$WORK/fast.new"
  echo "proxy-groups:"; echo "  - name: C"; echo "    type: select"; echo "    include-all-proxies: true"
  echo "rules:"; echo "  - MATCH,C"
} > "$WORK/check.yaml"
if ! "$BIN" -t -d "$WORK" -f "$WORK/check.yaml" > "$WORK/check.log" 2>&1; then
  say "WARN: Собранный fast.yaml не проходит валидацию, оставляю прежний"
  tail -3 "$WORK/check.log" >> "$RUN_LOG"
  record_history "$CHANNEL" "$EFFECTIVE_MIN" "$TOTAL" "$ALIVE" "$(wc -l < "$WORK/res.txt" | tr -d ' ')" "$GOOD" 0 "validation_failed"
  exit 0
fi

# 8. подменить и перечитать провайдер в боевом ядре
if ! publish_fast "$WORK/fast.new" "$OUT"; then
  say "WARN: fast.yaml не записан, прежний файл сохранён"
  record_history "$CHANNEL" "$EFFECTIVE_MIN" "$TOTAL" "$ALIVE" "$(wc -l < "$WORK/res.txt" | tr -d ' ')" "$GOOD" 0 "publish_failed"
  exit 0
fi
# Подключать fast к группе можно только после записи свежего файла.
if ! wg_publish_fast "$EFFECTIVE_MIN" "$WORK/win-wg.txt" 0; then
  record_history "$CHANNEL" "$EFFECTIVE_MIN" "$TOTAL" "$ALIVE" "$(wc -l < "$WORK/res.txt" | tr -d ' ')" "$GOOD" 0 "publish_failed"
  exit 0
fi
if ! has_fast_group "$MAIN_CONFIG"; then
  # Режим "свой конфиг" (см. install.sh:resolve_config_mode): провайдера
  # fast нет, перечитывать нечего - это не ошибка, а выбор пользователя.
  say "INFO: в конфиге нет провайдера fast - быстрый пул не применяется, только статистика ($WIN нод -> fast.yaml)$below_note"
elif reload_provider; then
  say "OK: $WIN нод -> fast.yaml (проверено $(wc -l < "$WORK/res.txt") из $ALIVE живых, провайдер перечитан)$below_note"
elif [ "$FAST_CHANGED" = 1 ]; then
  say "WARN: fast.yaml обновлён, провайдер не перечитан"
else
  say "WARN: fast.yaml не изменился, провайдер не перечитан"
fi

record_success
}

parse_args() {
  for _arg in "$@"; do
    case $_arg in
      --force) FORCE=1 ;;
      # Старое самообновление с ветки main (VERSIONS, без SHA256) удалено:
      # обновления ставятся только управляемым обновлятором update.sh.
      # Флаги распознаются, чтобы по старой привычке не запустить вместо
      # них полный прогон спидтеста.
      --check-update | --update-core | --update-stats) REMOVED_UPDATE_FLAG=$_arg ;;
    esac
  done
}

if [ "${MST_LIB_ONLY:-0}" != 1 ]; then
  REMOVED_UPDATE_FLAG=
  parse_args "$@"
  if [ -n "$REMOVED_UPDATE_FLAG" ]; then
    echo "speedtest2.sh: $REMOVED_UPDATE_FLAG больше не поддерживается - используйте раздел «Обновления» веб-интерфейса или mihomo-speedtest update --check" >&2
    exit 2
  fi
  main "$@"
fi
