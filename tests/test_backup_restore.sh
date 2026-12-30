#!/bin/sh
set -eu

REPO_DIR="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
TMP_BASE="${TMPDIR:-/tmp}"
WORK="$(mktemp -d "${TMP_BASE%/}/test-backup-restore.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

python3 - "$REPO_DIR" "$WORK" <<'PY'
import os
import sys

repo_dir, work = sys.argv[1], sys.argv[2]
sys.path.insert(0, repo_dir)

from backup.backup_archive import BackupOptions, create_backup_archive, find_openssl
from backup.backup_restore import restore_backup_archive

opt_src = os.path.join(work, "opt_src")
opt_dst = os.path.join(work, "opt_dst")
tmp = os.path.join(work, "tmp")
out = os.path.join(work, "out")
os.makedirs(tmp, exist_ok=True)
os.makedirs(out, exist_ok=True)

def write(root, rel, text, mode=0o644):
    p = os.path.join(root, rel)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "w", encoding="utf-8") as fh:
        fh.write(text)
    os.chmod(p, mode)

write(opt_src, "etc/mihomo/config.yaml", "port: 7890\n", 0o600)
write(opt_src, "etc/xkeen/xkeen.json", '{"ports":[443]}\n', 0o644)
write(opt_src, "etc/init.d/S80speedtest-stats", "#!/bin/sh\necho ok\n", 0o755)

res = create_backup_archive(
    BackupOptions(opt_root=opt_src, tmp_dir=tmp, hostname="router", min_free_bytes=1024),
    output_dir=out,
    opkg_packages=["curl - 8.15.0", "rclone - 1.75.2"],
    now_ts=1798680600,
)

# 1. Выборочное восстановление только раздела mihomo на существующий opt_dst
write(opt_dst, "etc/mihomo/config.yaml", "port: 9999\n", 0o600)
write(opt_dst, "etc/xkeen/xkeen.json", '{"ports":[80]}\n', 0o644)

r1 = restore_backup_archive(
    res.archive_path,
    opt_root=opt_dst,
    tmp_dir=tmp,
    sections=["mihomo"],
    create_safety_backup=True,
)
assert r1["ok"] is True
assert r1["restored_sections"] == ["mihomo"]
assert os.path.isfile(r1["safety_backup"])
assert open(os.path.join(opt_dst, "etc/mihomo/config.yaml"), encoding="utf-8").read() == "port: 7890\n"
# xkeen не должен был перезаписаться
assert open(os.path.join(opt_dst, "etc/xkeen/xkeen.json"), encoding="utf-8").read() == '{"ports":[80]}\n'

# 2. Полное восстановление на чистый opt_clean
opt_clean = os.path.join(work, "opt_clean")
os.makedirs(opt_clean, exist_ok=True)
r2 = restore_backup_archive(
    res.archive_path,
    opt_root=opt_clean,
    tmp_dir=tmp,
    create_safety_backup=False,
)
assert r2["ok"] is True
assert r2["restored_files"] == 3
assert (os.stat(os.path.join(opt_clean, "etc/init.d/S80speedtest-stats")).st_mode & 0o777) == 0o755

# 3. Зашифрованный архив для проверки restore.sh
if find_openssl():
    res_enc = create_backup_archive(
        BackupOptions(
            opt_root=opt_src,
            tmp_dir=tmp,
            encrypt=True,
            passphrase="test-restore-pass",
            hostname="router",
            min_free_bytes=1024,
        ),
        output_dir=out,
        opkg_packages=["rclone - 1.75.2"],
        now_ts=1798680605,
    )
    with open(os.path.join(work, "enc_archive.path"), "w", encoding="utf-8") as fh:
        fh.write(res_enc.archive_path)

with open(os.path.join(work, "plain_archive.path"), "w", encoding="utf-8") as fh:
    fh.write(res.archive_path)
PY

# Проверка автономного restore.sh на чистом каталоге (plain)
PLAIN_ARC="$(cat "$WORK/plain_archive.path")"
FRESH_OPT="$WORK/fresh_opt"
sh "$REPO_DIR/backup/backup_restore.sh" --opt-root "$FRESH_OPT" --tmp-dir "$WORK/tmp" --dry-run "$PLAIN_ARC" >/dev/null
[ ! -e "$FRESH_OPT/etc/mihomo/config.yaml" ]
sh "$REPO_DIR/backup/backup_restore.sh" --opt-root "$FRESH_OPT" --tmp-dir "$WORK/tmp" --no-opkg --yes "$PLAIN_ARC" >/dev/null
grep -q "port: 7890" "$FRESH_OPT/etc/mihomo/config.yaml"
[ -x "$FRESH_OPT/etc/init.d/S80speedtest-stats" ]

# Проверка автономного restore.sh с зашифрованным архивом
if [ -f "$WORK/enc_archive.path" ]; then
  ENC_ARC="$(cat "$WORK/enc_archive.path")"
  FRESH_ENC="$WORK/fresh_enc"
  MY_PASS="test-restore-pass" sh "$REPO_DIR/backup/backup_restore.sh" \
    --opt-root "$FRESH_ENC" --tmp-dir "$WORK/tmp" --pass-env MY_PASS --no-opkg --yes "$ENC_ARC" >/dev/null
  grep -q "port: 7890" "$FRESH_ENC/etc/mihomo/config.yaml"
fi

echo "OK: test_backup_restore"
