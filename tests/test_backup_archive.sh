#!/bin/sh
set -eu

REPO_DIR="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
TMP_BASE="${TMPDIR:-/tmp}"
WORK="$(mktemp -d "${TMP_BASE%/}/test-backup-archive.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

python3 - "$REPO_DIR" "$WORK" <<'PY'
import os
import sys
import tarfile

repo_dir, work = sys.argv[1], sys.argv[2]
sys.path.insert(0, repo_dir)

from backup.backup_archive import (
    BackupArchiveError,
    BackupOptions,
    create_backup_archive,
    find_openssl,
    inspect_archive,
)

opt = os.path.join(work, "opt")
tmp = os.path.join(work, "tmp")
out = os.path.join(work, "out")
os.makedirs(tmp, exist_ok=True)
os.makedirs(out, exist_ok=True)

def write(rel, data, mode=0o644):
    p = os.path.join(opt, rel)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "wb") as fh:
        fh.write(data if isinstance(data, bytes) else data.encode("utf-8"))
    os.chmod(p, mode)

# Создаём реалистичную структуру /opt
write("etc/mihomo/config.yaml", "port: 7890\n", 0o600)
write("etc/mihomo/cache.db", b"huge-cache")
write("etc/mihomo/geoip.dat", b"huge-geoip")
write("etc/mihomo/geosite.mmdb", b"huge-mmdb")
write("etc/mihomo-speedtest/speedtest2.env", "TOPN=15\n", 0o644)
write("etc/mihomo-speedtest/monitoring/data/2026-12-31.mstb", b"monitoring-blob")
write("etc/xkeen/xkeen.json", '{"ports": [80, 443]}\n')
write("etc/init.d/S80speedtest-stats", "#!/bin/sh\necho ok\n", 0o755)
write("etc/cron.d/custom", "0 4 * * * root /bin/true\n", 0o600)
write("var/spool/cron/crontabs/root", "0 3 * * * /opt/etc/mihomo-speedtest/speedtest2.sh\n", 0o600)
write("etc/nfqws2/config", "mode=1\n")
write("etc/custom.conf", "hello=1\n")
write("root/.ssh/authorized_keys", "ssh-ed25519 AAAA test@host\n", 0o600)

# 1. Базовый незашифрованный архив без monitoring/data, но с extra_paths
opts = BackupOptions(
    opt_root=opt,
    tmp_dir=tmp,
    include_monitoring_data=False,
    include_entware_etc=True,
    extra_paths=("/opt/root/.ssh",),
    encrypt=False,
    project_version="1.17.126",
    hostname="Keenetic Test",
    min_free_bytes=1024,
)
res = create_backup_archive(
    opts,
    output_dir=out,
    opkg_packages=["curl - 8.15.0-2", "rclone - 1.75.2-1"],
    now_ts=1798680600,
)
assert res.filename.endswith(".tar.gz"), res.filename
assert not res.encrypted
assert os.path.isfile(res.archive_path)

info = inspect_archive(res.archive_path, verify_hashes=True, tmp_dir=tmp)
targets = {f["target"]: f for f in info["manifest"]["files"]}
assert "etc/mihomo/config.yaml" in targets
assert "etc/mihomo/cache.db" not in targets
assert "etc/mihomo/geoip.dat" not in targets
assert "etc/mihomo/geosite.mmdb" not in targets
assert "etc/mihomo-speedtest/monitoring/data/2026-12-31.mstb" not in targets
assert "etc/xkeen/xkeen.json" in targets
assert "etc/init.d/S80speedtest-stats" in targets
assert targets["etc/init.d/S80speedtest-stats"]["mode"] == "0755"
assert "var/spool/cron/crontabs/root" in targets
assert "etc/nfqws2/config" in targets
assert "etc/custom.conf" in targets
assert "root/.ssh/authorized_keys" in targets
assert info["opkg_packages"] == ["curl - 8.15.0-2", "rclone - 1.75.2-1"]

# 2. С включённой историей мониторинга
opts_mon = BackupOptions(
    opt_root=opt,
    tmp_dir=tmp,
    include_monitoring_data=True,
    include_entware_etc=False,
    encrypt=False,
    hostname="Keenetic",
    min_free_bytes=1024,
)
res_mon = create_backup_archive(opts_mon, output_dir=out, opkg_packages=[], now_ts=1798680601)
info_mon = inspect_archive(res_mon.archive_path, verify_hashes=True, tmp_dir=tmp)
targets_mon = {f["target"] for f in info_mon["manifest"]["files"]}
assert "etc/mihomo-speedtest/monitoring/data/2026-12-31.mstb" in targets_mon
assert "etc/custom.conf" not in targets_mon

# 3. Проверка шифрования и расшифровки через openssl
if find_openssl():
    opts_enc = BackupOptions(
        opt_root=opt,
        tmp_dir=tmp,
        encrypt=True,
        passphrase="super-secret-passphrase!",
        hostname="Keenetic",
        min_free_bytes=1024,
    )
    res_enc = create_backup_archive(opts_enc, output_dir=out, opkg_packages=["rclone - 1.75.2-1"], now_ts=1798680602)
    assert res_enc.filename.endswith(".tar.gz.enc")
    assert res_enc.encrypted

    # Без пароля - ошибка
    try:
        inspect_archive(res_enc.archive_path, passphrase="", tmp_dir=tmp)
        raise AssertionError("expected passphrase_required")
    except BackupArchiveError as err:
        assert err.code == "passphrase_required", err.code

    # Неверный пароль - ошибка
    try:
        inspect_archive(res_enc.archive_path, passphrase="wrong-password", tmp_dir=tmp)
        raise AssertionError("expected decrypt_failed")
    except BackupArchiveError as err:
        assert err.code == "decrypt_failed", err.code

    # Верный пароль - успех
    info_enc = inspect_archive(
        res_enc.archive_path,
        passphrase="super-secret-passphrase!",
        verify_hashes=True,
        tmp_dir=tmp,
    )
    assert info_enc["encrypted"] is True
    assert info_enc["verified_files"] > 0

print("OK: test_backup_archive")
PY
