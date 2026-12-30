#!/bin/sh
set -eu

REPO_DIR="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
TMP_BASE="${TMPDIR:-/tmp}"
WORK="$(mktemp -d "${TMP_BASE%/}/test-backup-storage.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

# Мок rclone для автономного тестирования загрузки, листинга, ротации и скачивания
MOCK_BIN="$WORK/bin"
MOCK_REMOTE="$WORK/remote_store"
mkdir -p "$MOCK_BIN" "$MOCK_REMOTE"

cat > "$MOCK_BIN/rclone" <<EOF
#!/usr/bin/env python3
import json, os, shutil, sys

STORE = os.environ["MOCK_RCLONE_STORE"]
args = sys.argv[1:]

# Убираем глобальные флаги --config/--contimeout/--timeout/--retries
cleaned = []
i = 0
while i < len(args):
    a = args[i]
    if a in ("--config", "--contimeout", "--timeout", "--retries"):
        i += 2
        continue
    if a == "--files-only":
        i += 1
        continue
    cleaned.append(a)
    i += 1

cmd = cleaned[0] if cleaned else ""
if cmd == "version":
    print("rclone v1.75.2-mock")
    sys.exit(0)
if cmd == "obscure":
    val = sys.stdin.read() if (len(cleaned) > 1 and cleaned[1] == "-") else (cleaned[1] if len(cleaned) > 1 else "")
    print("OBSCURED_" + val.strip())
    sys.exit(0)

def map_remote(spec):
    if ":" not in spec:
        return spec
    remote, rel = spec.split(":", 1)
    return os.path.join(STORE, remote, rel.lstrip("/"))

if cmd == "mkdir":
    os.makedirs(map_remote(cleaned[1]), exist_ok=True)
    sys.exit(0)
if cmd == "copyto":
    src, dst = cleaned[1], cleaned[2]
    src_p = map_remote(src) if ":" in src else src
    dst_p = map_remote(dst) if ":" in dst else dst
    os.makedirs(os.path.dirname(dst_p), exist_ok=True)
    shutil.copy2(src_p, dst_p)
    sys.exit(0)
if cmd == "lsjson":
    d = map_remote(cleaned[1])
    items = []
    if os.path.isdir(d):
        for fn in sorted(os.listdir(d)):
            p = os.path.join(d, fn)
            if os.path.isfile(p):
                items.append({"Name": fn, "Size": os.path.getsize(p), "ModTime": "2026-12-31T04:00:00Z"})
    print(json.dumps(items))
    sys.exit(0)
if cmd == "deletefile":
    p = map_remote(cleaned[1])
    if os.path.isfile(p):
        os.unlink(p)
    sys.exit(0)
sys.exit(1)
EOF
chmod +x "$MOCK_BIN/rclone"

MOCK_RCLONE_STORE="$MOCK_REMOTE" python3 - "$REPO_DIR" "$WORK" "$MOCK_BIN/rclone" <<'PY'
import os
import sys

repo_dir, work, mock_rclone = sys.argv[1], sys.argv[2], sys.argv[3]
sys.path.insert(0, repo_dir)

from backup.backup_scheduler import (
    load_config,
    load_history,
    mask_config_for_api,
    run_backup_job,
    save_config,
)
from backup.backup_storage import (
    download_remote_backup,
    list_remote_backups,
    test_destination,
)

opt = os.path.join(work, "opt")
tmp = os.path.join(work, "tmp")
state = os.path.join(work, "state")
cron_dir = os.path.join(work, "cron.d")
os.makedirs(os.path.join(opt, "etc/mihomo"), exist_ok=True)
os.makedirs(tmp, exist_ok=True)

with open(os.path.join(opt, "etc/mihomo/config.yaml"), "w", encoding="utf-8") as fh:
    fh.write("port: 7890\n")

# 1. Сохраняем конфиг с двумя назначениями (SMB + WebDAV) и расписанием
cfg = save_config(
    state,
    {
        "schedule": {"mode": "daily", "hour": 4, "minute": 15},
        "include_monitoring_data": False,
        "include_entware_etc": True,
        "destinations": [
            {
                "id": "nas1",
                "name": "Synology NAS",
                "type": "smb",
                "enabled": True,
                "keep_last": 2,
                "remote_path": "keenetic",
                "settings": {"host": "192.168.10.50", "share": "backups", "user": "admin", "pass": "nas-secret"},
            },
            {
                "id": "dav1",
                "name": "Yandex WebDAV",
                "type": "webdav",
                "enabled": True,
                "keep_last": 1,
                "remote_path": "router",
                "settings": {"url": "https://webdav.yandex.ru", "user": "u", "pass": "dav-secret"},
            },
        ],
    },
    cron_dir=cron_dir,
)
cron_file = os.path.join(cron_dir, "mihomo-speedtest-backup")
assert os.path.isfile(cron_file)
cron_text = open(cron_file, encoding="utf-8").read()
assert "15 4 * * * root" in cron_text, cron_text

# Маскирование секретов для API
masked = mask_config_for_api(cfg)
assert masked["destinations"][0]["settings"]["pass"] == ""
assert masked["destinations"][0]["secrets_set"]["pass_set"] is True

# Повторное сохранение без передачи пароля не должно затирать пароль
cfg2 = save_config(
    state,
    {
        "destinations": [
            {
                "id": "nas1",
                "name": "Synology NAS Updated",
                "type": "smb",
                "enabled": True,
                "keep_last": 2,
                "remote_path": "keenetic",
                "settings": {"host": "192.168.10.50", "share": "backups", "user": "admin", "pass": ""},
            },
            cfg["destinations"][1],
        ]
    },
    cron_dir=cron_dir,
)
assert cfg2["destinations"][0]["settings"]["pass"] == "nas-secret"

# 2. Тест подключения
rconf = os.path.join(state, "rclone.conf")
t_res = test_destination(cfg2["destinations"][0], rconf, rclone_bin=mock_rclone)
assert t_res["ok"] is True, t_res

# 3. Три запуска подряд -> проверка ротации (keep_last=2 на nas1, keep_last=1 на dav1)
for ts in (1798680000, 1798680100, 1798680200):
    r = run_backup_job(
        state,
        opt_root=opt,
        tmp_dir=tmp,
        trigger="cron",
        rclone_bin=mock_rclone,
        now_ts=ts,
    )
    assert r["ok"] is True, r

nas_list = list_remote_backups(cfg2["destinations"][0], rconf, rclone_bin=mock_rclone)
dav_list = list_remote_backups(cfg2["destinations"][1], rconf, rclone_bin=mock_rclone)
assert len(nas_list) == 2, nas_list
assert len(dav_list) == 1, dav_list

# 4. Скачивание копии с удалённого назначения
dl_path = os.path.join(work, "downloaded.tar.gz")
download_remote_backup(cfg2["destinations"][0], nas_list[0]["name"], dl_path, rconf, rclone_bin=mock_rclone)
assert os.path.isfile(dl_path) and os.path.getsize(dl_path) > 0

# 5. История прогонов
hist = load_history(state)
assert len(hist) == 3
assert hist[0]["status"] == "ok"

# 6. Выключение расписания удаляет cron-файл
save_config(state, {"schedule": {"mode": "off"}}, cron_dir=cron_dir)
assert not os.path.exists(cron_file)

print("OK: test_backup_storage")
PY
