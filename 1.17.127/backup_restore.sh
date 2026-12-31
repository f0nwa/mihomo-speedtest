#!/bin/sh
# Автономный скрипт восстановления настроек Entware и Mihomo-Speedtest
# из резервной копии на чистой флешке или рабочем роутере.
# Не требует Python - достаточно sh, tar, gzip (и openssl для .enc).
set -eu

OPT_ROOT="/opt"
TMP_ROOT="${TMPROOT:-/tmp}"
ARCHIVE=""
PASS_ENV=""
INSTALL_OPKG="ask"
DRY_RUN=0
ASSUME_YES=0

usage() {
  cat <<'EOF'
Использование: sh restore.sh [параметры] <путь_к_архиву.tar.gz[.enc]>

Параметры:
  --opt-root DIR     Корневой каталог Entware (по умолчанию /opt)
  --tmp-dir DIR      Временный каталог в RAM (по умолчанию /tmp)
  --pass-env VAR     Имя переменной окружения с парольной фразой для .enc
  --install-opkg     Доустановить недостающие пакеты из opkg-packages.txt
  --no-opkg          Не устанавливать пакеты opkg автоматически
  --dry-run          Только проверить архив и показать состав без записи
  -y, --yes          Не запрашивать подтверждение перед записью
  -h, --help         Показать эту справку
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --opt-root) OPT_ROOT="$2"; shift 2 ;;
    --tmp-dir) TMP_ROOT="$2"; shift 2 ;;
    --pass-env) PASS_ENV="$2"; shift 2 ;;
    --install-opkg) INSTALL_OPKG="yes"; shift ;;
    --no-opkg) INSTALL_OPKG="no"; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -y|--yes) ASSUME_YES=1; shift ;;
    -h|--help) usage; exit 0 ;;
    -*) echo "Неизвестный параметр: $1" >&2; usage >&2; exit 2 ;;
    *)
      if [ -n "$ARCHIVE" ]; then
        echo "Лишний аргумент: $1" >&2
        exit 2
      fi
      ARCHIVE="$1"
      shift
      ;;
  esac
done

if [ -z "$ARCHIVE" ]; then
  echo "Ошибка: укажите путь к файлу резервной копии." >&2
  usage >&2
  exit 2
fi

if [ ! -f "$ARCHIVE" ]; then
  echo "Ошибка: файл архива не найден: $ARCHIVE" >&2
  exit 1
fi

WORK="$(mktemp -d "${TMP_ROOT%/}/mst-restore.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

TAR_FILE="$ARCHIVE"
IS_ENC=0
case "$ARCHIVE" in
  *.enc) IS_ENC=1 ;;
esac
if [ "$IS_ENC" -eq 0 ]; then
  HEAD_BYTES="$(dd if="$ARCHIVE" bs=8 count=1 2>/dev/null || true)"
  if [ "$HEAD_BYTES" = "Salted__" ]; then
    IS_ENC=1
  fi
fi

if [ "$IS_ENC" -eq 1 ]; then
  OPENSSL_BIN=""
  for cand in /opt/bin/openssl /usr/bin/openssl openssl; do
    if command -v "$cand" >/dev/null 2>&1; then
      OPENSSL_BIN="$cand"
      break
    fi
  done
  if [ -z "$OPENSSL_BIN" ]; then
    echo "Ошибка: архив зашифрован, но openssl не найден. Выполните: opkg update && opkg install openssl-util" >&2
    exit 1
  fi

  if [ -n "$PASS_ENV" ]; then
    eval "MST_RESTORE_PASS=\${$PASS_ENV:-}"
  else
    printf "Введите парольную фразу для расшифровки архива: " >&2
    stty -echo 2>/dev/null || true
    IFS= read -r MST_RESTORE_PASS || true
    stty echo 2>/dev/null || true
    printf "\n" >&2
  fi
  if [ -z "${MST_RESTORE_PASS:-}" ]; then
    echo "Ошибка: пустая парольная фраза." >&2
    exit 1
  fi
  export MST_RESTORE_PASS
  TAR_FILE="$WORK/decrypted.tar.gz"
  if ! "$OPENSSL_BIN" enc -d -aes-256-cbc -pbkdf2 -iter 100000 -in "$ARCHIVE" -out "$TAR_FILE" -pass env:MST_RESTORE_PASS; then
    echo "Ошибка: не удалось расшифровать архив (неверная фраза или повреждённый файл)." >&2
    exit 1
  fi
fi

STAGE="$WORK/extracted"
mkdir -p "$STAGE"
if ! tar -xzf "$TAR_FILE" -C "$STAGE"; then
  echo "Ошибка: не удалось распаковать tar.gz архив." >&2
  exit 1
fi

if [ ! -f "$STAGE/manifest.json" ] || [ ! -d "$STAGE/files" ]; then
  echo "Ошибка: архив не похож на резервную копию Mihomo-Speedtest (нет manifest.json или files/)." >&2
  exit 1
fi

FILES_COUNT="$(find "$STAGE/files" \( -type f -o -type l \) | wc -l | tr -d ' ')"
PKGS_COUNT=0
if [ -f "$STAGE/opkg-packages.txt" ]; then
  PKGS_COUNT="$(grep -c '[^[:space:]]' "$STAGE/opkg-packages.txt" 2>/dev/null || true)"
fi

echo "Архив проверен: файлов - $FILES_COUNT, пакетов opkg в списке - $PKGS_COUNT."
echo "Целевой каталог Entware: $OPT_ROOT"

if [ "$DRY_RUN" -eq 1 ]; then
  echo "Режим --dry-run: изменения на диск не вносились."
  exit 0
fi

if [ "$ASSUME_YES" -ne 1 ]; then
  printf "Восстановить файлы поверх %s? [y/N]: " "$OPT_ROOT"
  IFS= read -r ans || ans=""
  case "$ans" in
    y|Y|yes|YES|д|Д|да|ДА) ;;
    *) echo "Отменено пользователем."; exit 0 ;;
  esac
fi

mkdir -p "$OPT_ROOT"
# Переносим содержимое files/ в OPT_ROOT с сохранением прав и симлинков
(cd "$STAGE/files" && tar -cf - .) | (cd "$OPT_ROOT" && tar -xpf -)
echo "Конфигурационные файлы восстановлены в $OPT_ROOT."

if [ "$PKGS_COUNT" -gt 0 ] && command -v opkg >/dev/null 2>&1; then
  DO_OPKG=0
  if [ "$INSTALL_OPKG" = "yes" ]; then
    DO_OPKG=1
  elif [ "$INSTALL_OPKG" = "ask" ] && [ "$ASSUME_YES" -ne 1 ]; then
    printf "Доустановить отсутствующие пакеты opkg из списка (%s шт.)? [y/N]: " "$PKGS_COUNT"
    IFS= read -r ans_pkg || ans_pkg=""
    case "$ans_pkg" in
      y|Y|yes|YES|д|Д|да|ДА) DO_OPKG=1 ;;
    esac
  fi

  if [ "$DO_OPKG" -eq 1 ]; then
    echo "Обновление списка пакетов opkg..."
    opkg update || true
    INSTALLED_LIST="$WORK/installed.txt"
    opkg list-installed 2>/dev/null | awk -F ' - ' '{print $1}' > "$INSTALLED_LIST" || true
    while IFS= read -r line; do
      pkg="$(printf '%s' "$line" | awk -F ' - ' '{print $1}')"
      [ -n "$pkg" ] || continue
      if ! grep -Fxq "$pkg" "$INSTALLED_LIST"; then
        echo "Установка пакета: $pkg"
        opkg install "$pkg" || echo "Предупреждение: не удалось установить $pkg" >&2
      fi
    done < "$STAGE/opkg-packages.txt"
  fi
fi

echo "Восстановление завершено. Проверьте службы в $OPT_ROOT/etc/init.d/ и при необходимости перезапустите Mihomo и веб-панель."
