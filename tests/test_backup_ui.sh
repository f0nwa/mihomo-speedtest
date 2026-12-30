#!/bin/sh
set -eu

REPO_DIR="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"

# 1. Проверка синтаксиса JS
node --check "$REPO_DIR/web/stats_app_backups.js"
node --check "$REPO_DIR/web/stats_app.js"

# 2. Проверка наличия маршрута /settings/backups и вкладки «Бэкапы» в NAV_LAYOUT
grep -q "'/settings/backups'" "$REPO_DIR/web/stats_app.js"
grep -q "renderBackups" "$REPO_DIR/web/stats_app.js"
grep -q "app-backups.js" "$REPO_DIR/web/stats_httpd.py"
grep -q "backup/backup_api.py" "$REPO_DIR/release/components.txt"
grep -q "backup/backup_restore.sh" "$REPO_DIR/release/components.txt"

# 3. Проверка генерации манифеста (гарантирует отсутствие коллизий и корректность components.txt)
sh "$REPO_DIR/release/generate_manifest.sh" 999 4 17 1.17.999 >/dev/null

echo "OK: test_backup_ui"
