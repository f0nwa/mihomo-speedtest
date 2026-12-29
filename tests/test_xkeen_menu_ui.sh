#!/bin/sh
# Меню разделов вкладки «XKeen»: переключение «Команды» и «Порты и исключения»
# вынесено в верхнее подменю #subNav (/xkeen и /xkeen/ports), без боковой колонки.
set -eu
ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
fail() { echo "FAIL: $*" >&2; exit 1; }
grep -q 'xk-sec-num' "$ROOT/web/stats_app_xkeen.js" && fail "в меню XKeen остались номера разделов (xk-sec-num в JS)"
grep -q 'xk-sec-num' "$ROOT/web/stats_style.css" && fail "в стилях остались правила номеров разделов (xk-sec-num)"
! grep -q "'xk-sections'" "$ROOT/web/stats_app_xkeen.js" || fail "боковая колонка xk-sections должна быть убрана из XKeen"
grep -q "path: '/xkeen', label: 'Команды'" "$ROOT/web/stats_app.js" || fail "в подменю XKeen нет вкладки Команды"
grep -q "path: '/xkeen/ports', label: 'Порты и исключения'" "$ROOT/web/stats_app.js" || fail "в подменю XKeen нет вкладки Порты и исключения"
echo "OK test_xkeen_menu_ui"
