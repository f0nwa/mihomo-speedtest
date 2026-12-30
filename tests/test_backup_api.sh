#!/bin/sh
set -eu

REPO_DIR="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
TMP_BASE="${TMPDIR:-/tmp}"
WORK="$(mktemp -d "${TMP_BASE%/}/test-backup-api.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

python3 - "$REPO_DIR" "$WORK" <<'PY'
import os
import sys

repo_dir, work = sys.argv[1], sys.argv[2]
sys.path.insert(0, repo_dir)

from backup import backup_api

opt = os.path.join(work, "opt")
tmp = os.path.join(work, "tmp")
state = os.path.join(work, "state")
cron = os.path.join(work, "cron.d")
os.makedirs(os.path.join(opt, "etc/mihomo"), exist_ok=True)
os.makedirs(tmp, exist_ok=True)

with open(os.path.join(opt, "etc/mihomo/config.yaml"), "w", encoding="utf-8") as fh:
    fh.write("mixed-port: 7890\n")

paths = {
    "project_dir": os.path.join(opt, "etc/mihomo-speedtest"),
    "opt_root": opt,
    "tmp_dir": tmp,
    "state_dir": state,
    "cron_dir": cron,
    "notif_json": os.path.join(work, "notif.json"),
}

# 1. Status
sc, st = backup_api.read_status(paths=paths)
assert sc == 200 and st["ok"] is True

# 2. Update config
sc, cfg_res = backup_api.update_config(
    {"schedule": {"mode": "weekly", "hour": 3, "minute": 30, "weekday": 1}},
    paths=paths,
)
assert sc == 200 and cfg_res["ok"] is True
assert os.path.isfile(os.path.join(cron, "mihomo-speedtest-backup"))

# 3. Generate & reveal passphrase
sc, gp = backup_api.handle_passphrase({"action": "generate"}, paths=paths)
assert sc == 200 and len(gp["passphrase"]) >= 16
sc, rv = backup_api.handle_passphrase({"action": "reveal"}, paths=paths)
assert sc == 200 and rv["passphrase"] == gp["passphrase"]

# Выключаем шифрование для простого скачивания/загрузки
backup_api.update_config({"encryption": {"enabled": False}}, paths=paths)

# 4. Prepare local download
sc, dl_path, dl_name, err = backup_api.prepare_download(None, None, paths=paths)
assert sc == 200 and dl_path and os.path.isfile(dl_path), (sc, err)
raw_bytes = open(dl_path, "rb").read()
os.unlink(dl_path)

# 5. Stage uploaded archive & inspect
sc, ins = backup_api.stage_uploaded_archive(raw_bytes, dl_name, paths=paths)
assert sc == 200 and ins["ok"] is True and ins["token"], ins
token = ins["token"]

# Меняем файл на диске и откатываем через execute_restore
with open(os.path.join(opt, "etc/mihomo/config.yaml"), "w", encoding="utf-8") as fh:
    fh.write("mixed-port: 1234\n")

sc, rst = backup_api.execute_restore({"token": token, "sections": ["mihomo"]}, paths=paths)
assert sc == 200 and rst["ok"] is True, rst
assert open(os.path.join(opt, "etc/mihomo/config.yaml"), encoding="utf-8").read() == "mixed-port: 7890\n"

# 6. Запрет произвольного пакета opkg
sc, dep = backup_api.install_dep({"package": "busybox"})
assert sc == 400 and dep["ok"] is False

print("OK: test_backup_api")
PY
