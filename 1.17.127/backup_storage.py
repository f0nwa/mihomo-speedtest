#!/usr/bin/env python3
"""Слой внешних хранилищ на базе rclone и управление зависимостями opkg.

Поддерживает профили назначений:
- `smb` (SMB / NAS: host, port, share, user, pass, domain, remote_path);
- `webdav` (WebDAV: url, vendor, user, pass, remote_path);
- `s3` (S3-совместимое хранилище: provider, endpoint, region, bucket,
  access_key_id, secret_access_key, remote_path);
- `sftp` (SFTP/SSH: host, port, user, pass, key_file, remote_path);
- `rclone_raw` (произвольная секция rclone.conf для Google Drive,
  Яндекс.Диск OAuth, OneDrive, Dropbox и других бэкендов).

Изолированный `rclone.conf` хранится с правами `0600` внутри каталога
состояния бэкапов и пересобирается атомарно.
"""

import json
import os
import re
import shutil
import subprocess
import tempfile
from typing import Callable, Dict, List, Optional, Sequence, Tuple

from backup.backup_archive import BACKUP_NAME_RE, BackupArchiveError, find_openssl, openssl_version


ALLOWED_OPKG_PACKAGES = ("rclone", "openssl-util")
ALLOWED_DEST_TYPES = ("smb", "webdav", "s3", "sftp", "rclone_raw")
SAFE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$")


class BackupStorageError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def find_bin(
    names: Sequence[str],
    which_fn: Callable[[str], Optional[str]] = shutil.which,
) -> Optional[str]:
    for cand in names:
        if os.path.isabs(cand):
            if os.path.isfile(cand) and os.access(cand, os.X_OK):
                return cand
        else:
            found = which_fn(cand)
            if found:
                return found
    return None


def find_rclone(which_fn: Callable[[str], Optional[str]] = shutil.which) -> Optional[str]:
    return find_bin(("/opt/bin/rclone", "/usr/bin/rclone", "rclone"), which_fn=which_fn)


def find_opkg(which_fn: Callable[[str], Optional[str]] = shutil.which) -> Optional[str]:
    return find_bin(("/opt/bin/opkg", "opkg"), which_fn=which_fn)


def rclone_version(rclone_bin: Optional[str] = None) -> Optional[str]:
    bin_path = rclone_bin or find_rclone()
    if not bin_path:
        return None
    try:
        proc = subprocess.run(
            [bin_path, "version"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=5,
            check=False,
        )
        if proc.returncode == 0:
            lines = [ln.strip() for ln in (proc.stdout or "").splitlines() if ln.strip()]
            return lines[0] if lines else "installed"
    except Exception:
        return None
    return None


def check_dependencies(
    *,
    rclone_bin: Optional[str] = None,
    openssl_bin: Optional[str] = None,
    opkg_bin: Optional[str] = None,
) -> Dict[str, object]:
    rc = rclone_bin or find_rclone()
    os_bin = openssl_bin or find_openssl()
    opkg = opkg_bin or find_opkg()
    return {
        "rclone": {
            "installed": bool(rc),
            "path": rc or "",
            "version": rclone_version(rc) or "",
            "install_cmd": "opkg update && opkg install rclone",
        },
        "openssl": {
            "installed": bool(os_bin),
            "path": os_bin or "",
            "version": openssl_version(os_bin) or "",
            "install_cmd": "opkg update && opkg install openssl-util",
        },
        "opkg_available": bool(opkg),
    }


def install_opkg_package(
    package: str,
    *,
    opkg_bin: Optional[str] = None,
    timeout_s: int = 180,
) -> Dict[str, object]:
    if package not in ALLOWED_OPKG_PACKAGES:
        raise BackupStorageError("package_not_allowed", f"Установка пакета '{package}' запрещена")
    bin_path = opkg_bin or find_opkg()
    if not bin_path:
        raise BackupStorageError("opkg_missing", "Менеджер пакетов opkg не найден")

    logs: List[str] = []
    for cmd in ([bin_path, "update"], [bin_path, "install", package]):
        proc = subprocess.run(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            timeout=timeout_s,
            check=False,
        )
        out = (proc.stdout or "").strip()
        if out:
            logs.append(f"$ {' '.join(cmd)}\n{out}")
        if proc.returncode != 0 and cmd[1] == "install":
            return {
                "ok": False,
                "package": package,
                "returncode": proc.returncode,
                "log": "\n\n".join(logs),
                "error": f"opkg install {package} завершился с кодом {proc.returncode}",
            }

    return {
        "ok": True,
        "package": package,
        "returncode": 0,
        "log": "\n\n".join(logs),
        "dependencies": check_dependencies(opkg_bin=bin_path),
    }


def _obscure_password(raw_pass: str, rclone_bin: str) -> str:
    if not raw_pass:
        return ""
    proc = subprocess.run(
        [rclone_bin, "obscure", "-"],
        input=raw_pass,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        timeout=10,
        check=False,
    )
    if proc.returncode != 0:
        # Фолбэк для старых/упрощённых сборок, где `rclone obscure -` не поддерживается
        proc2 = subprocess.run(
            [rclone_bin, "obscure", raw_pass],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=10,
            check=False,
        )
        if proc2.returncode != 0:
            err = (proc2.stderr or proc.stderr or "").strip()
            raise BackupStorageError("obscure_failed", f"Не удалось обфусцировать пароль rclone: {err}")
        return (proc2.stdout or "").strip()
    return (proc.stdout or "").strip()


def _sanitize_remote_name(dest_id: str) -> str:
    clean = re.sub(r"[^A-Za-z0-9_-]+", "_", str(dest_id or "dest")).strip("_")
    return f"mst_{clean[:40] or 'dest'}"


def _remote_target_spec(dest: Dict[str, object]) -> str:
    remote_name = _sanitize_remote_name(str(dest.get("id", "dest")))
    dtype = str(dest.get("type", "")).strip().lower()
    settings = dest.get("settings") or {}
    if not isinstance(settings, dict):
        settings = {}
    subpath = str(dest.get("remote_path", "") or "").strip().strip("/")

    if dtype == "smb":
        share = str(settings.get("share", "") or "").strip().strip("/")
        if not share:
            raise BackupStorageError("invalid_destination", "Для SMB необходимо указать имя шары (share)")
        full = f"{share}/{subpath}" if subpath else share
        return f"{remote_name}:{full}"
    if dtype == "s3":
        bucket = str(settings.get("bucket", "") or "").strip().strip("/")
        if not bucket:
            raise BackupStorageError("invalid_destination", "Для S3 необходимо указать bucket")
        full = f"{bucket}/{subpath}" if subpath else bucket
        return f"{remote_name}:{full}"
    return f"{remote_name}:{subpath}" if subpath else f"{remote_name}:"


def _format_ini_val(val: object) -> str:
    return str(val or "").replace("\r", "").replace("\n", "").strip()


def _render_destination_section(dest: Dict[str, object], rclone_bin: str) -> str:
    remote_name = _sanitize_remote_name(str(dest.get("id", "dest")))
    dtype = str(dest.get("type", "")).strip().lower()
    settings = dest.get("settings") or {}
    if not isinstance(settings, dict):
        settings = {}

    if dtype == "rclone_raw":
        raw_cfg = str(settings.get("raw_config", "") or "").strip()
        if not raw_cfg:
            raise BackupStorageError("invalid_destination", "Пустая конфигурация rclone_raw")
        lines = []
        replaced_header = False
        for ln in raw_cfg.splitlines():
            s = ln.strip()
            if not s or s.startswith("#") or s.startswith(";"):
                continue
            if s.startswith("[") and s.endswith("]"):
                if not replaced_header:
                    lines.append(f"[{remote_name}]")
                    replaced_header = True
                continue
            lines.append(s)
        if not replaced_header:
            lines.insert(0, f"[{remote_name}]")
        return "\n".join(lines) + "\n"

    lines = [f"[{remote_name}]"]
    if dtype == "smb":
        host = _format_ini_val(settings.get("host"))
        if not host:
            raise BackupStorageError("invalid_destination", "Для SMB необходимо указать хост (host)")
        lines.append("type = smb")
        lines.append(f"host = {host}")
        port = _format_ini_val(settings.get("port"))
        if port:
            lines.append(f"port = {port}")
        user = _format_ini_val(settings.get("user"))
        if user:
            lines.append(f"user = {user}")
        raw_pass = str(settings.get("pass", "") or "")
        if raw_pass:
            lines.append(f"pass = {_obscure_password(raw_pass, rclone_bin)}")
        domain = _format_ini_val(settings.get("domain"))
        if domain:
            lines.append(f"domain = {domain}")
    elif dtype == "webdav":
        url = _format_ini_val(settings.get("url"))
        if not url:
            raise BackupStorageError("invalid_destination", "Для WebDAV необходимо указать URL")
        lines.append("type = webdav")
        lines.append(f"url = {url}")
        vendor = _format_ini_val(settings.get("vendor")) or "other"
        lines.append(f"vendor = {vendor}")
        user = _format_ini_val(settings.get("user"))
        if user:
            lines.append(f"user = {user}")
        raw_pass = str(settings.get("pass", "") or "")
        if raw_pass:
            lines.append(f"pass = {_obscure_password(raw_pass, rclone_bin)}")
    elif dtype == "s3":
        lines.append("type = s3")
        provider = _format_ini_val(settings.get("provider")) or "Other"
        lines.append(f"provider = {provider}")
        endpoint = _format_ini_val(settings.get("endpoint"))
        if endpoint:
            lines.append(f"endpoint = {endpoint}")
        region = _format_ini_val(settings.get("region"))
        if region:
            lines.append(f"region = {region}")
        ak = _format_ini_val(settings.get("access_key_id"))
        sk = _format_ini_val(settings.get("secret_access_key"))
        if ak:
            lines.append(f"access_key_id = {ak}")
        if sk:
            lines.append(f"secret_access_key = {sk}")
    elif dtype == "sftp":
        host = _format_ini_val(settings.get("host"))
        if not host:
            raise BackupStorageError("invalid_destination", "Для SFTP необходимо указать хост (host)")
        lines.append("type = sftp")
        lines.append(f"host = {host}")
        port = _format_ini_val(settings.get("port")) or "22"
        lines.append(f"port = {port}")
        user = _format_ini_val(settings.get("user"))
        if user:
            lines.append(f"user = {user}")
        raw_pass = str(settings.get("pass", "") or "")
        if raw_pass:
            lines.append(f"pass = {_obscure_password(raw_pass, rclone_bin)}")
        key_file = _format_ini_val(settings.get("key_file"))
        if key_file:
            lines.append(f"key_file = {key_file}")
    else:
        raise BackupStorageError("unsupported_type", f"Неизвестный тип хранилища: {dtype}")

    return "\n".join(lines) + "\n"


def write_rclone_config(
    destinations: Sequence[Dict[str, object]],
    conf_path: str,
    *,
    rclone_bin: Optional[str] = None,
) -> str:
    bin_path = rclone_bin or find_rclone()
    if not bin_path:
        raise BackupStorageError(
            "rclone_missing",
            "Утилита rclone не найдена. Установите пакет rclone (opkg install rclone).",
        )
    parent = os.path.dirname(os.path.abspath(conf_path))
    os.makedirs(parent, exist_ok=True)

    chunks = []
    for dest in destinations:
        chunks.append(_render_destination_section(dest, bin_path))

    content = "\n".join(chunks)
    fd, tmp_path = tempfile.mkstemp(prefix=".rclone-", suffix=".conf", dir=parent)
    try:
        os.chmod(tmp_path, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(content)
            fh.flush()
        os.replace(tmp_path, conf_path)
        os.chmod(conf_path, 0o600)
    finally:
        if os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
    return conf_path


def _run_rclone(
    args: Sequence[str],
    conf_path: str,
    *,
    rclone_bin: Optional[str] = None,
    timeout_s: int = 120,
) -> subprocess.CompletedProcess:
    bin_path = rclone_bin or find_rclone()
    if not bin_path:
        raise BackupStorageError(
            "rclone_missing",
            "Утилита rclone не найдена. Установите пакет rclone (opkg install rclone).",
        )
    cmd = [
        bin_path,
        "--config",
        conf_path,
        "--contimeout",
        "15s",
        "--timeout",
        "60s",
    ] + list(args)
    return subprocess.run(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        timeout=timeout_s,
        check=False,
    )


def test_destination(
    dest: Dict[str, object],
    conf_path: str,
    *,
    rclone_bin: Optional[str] = None,
) -> Dict[str, object]:
    write_rclone_config([dest], conf_path, rclone_bin=rclone_bin)
    target = _remote_target_spec(dest)
    # Пробуем создать каталог (если его нет) и прочитать список файлов
    mk = _run_rclone(["mkdir", target, "--retries", "1"], conf_path, rclone_bin=rclone_bin, timeout_s=30)
    ls = _run_rclone(
        ["lsjson", target, "--files-only", "--retries", "1"],
        conf_path,
        rclone_bin=rclone_bin,
        timeout_s=30,
    )
    if ls.returncode != 0:
        err = (ls.stderr or mk.stderr or "").strip()
        return {
            "ok": False,
            "target": target,
            "error": err or f"rclone завершился с кодом {ls.returncode}",
        }
    try:
        items = json.loads(ls.stdout or "[]")
        backups_count = sum(
            1 for item in items if isinstance(item, dict) and BACKUP_NAME_RE.match(str(item.get("Name", "")))
        )
    except Exception:
        backups_count = 0
    return {
        "ok": True,
        "target": target,
        "backups_count": backups_count,
    }


def upload_backup(
    dest: Dict[str, object],
    local_path: str,
    conf_path: str,
    *,
    rclone_bin: Optional[str] = None,
    keep_last: Optional[int] = None,
) -> Dict[str, object]:
    if not os.path.isfile(local_path):
        raise BackupStorageError("file_missing", f"Локальный архив не найден: {local_path}")
    write_rclone_config([dest], conf_path, rclone_bin=rclone_bin)
    target_dir = _remote_target_spec(dest)
    filename = os.path.basename(local_path)
    remote_file = f"{target_dir.rstrip('/')}/{filename}" if not target_dir.endswith(":") else f"{target_dir}{filename}"

    _run_rclone(["mkdir", target_dir, "--retries", "1"], conf_path, rclone_bin=rclone_bin, timeout_s=30)
    up = _run_rclone(
        ["copyto", local_path, remote_file, "--retries", "2"],
        conf_path,
        rclone_bin=rclone_bin,
        timeout_s=300,
    )
    if up.returncode != 0:
        err = (up.stderr or up.stdout or "").strip()
        raise BackupStorageError("upload_failed", err or f"Ошибка загрузки в {target_dir}")

    pruned: List[str] = []
    limit = keep_last if keep_last is not None else int(dest.get("keep_last", 0) or 0)
    if limit > 0:
        pruned = prune_remote_backups(dest, conf_path, keep_last=limit, rclone_bin=rclone_bin)

    return {
        "ok": True,
        "remote_file": remote_file,
        "pruned": pruned,
    }


def list_remote_backups(
    dest: Dict[str, object],
    conf_path: str,
    *,
    rclone_bin: Optional[str] = None,
) -> List[Dict[str, object]]:
    write_rclone_config([dest], conf_path, rclone_bin=rclone_bin)
    target_dir = _remote_target_spec(dest)
    ls = _run_rclone(
        ["lsjson", target_dir, "--files-only", "--retries", "1"],
        conf_path,
        rclone_bin=rclone_bin,
        timeout_s=45,
    )
    if ls.returncode != 0:
        err = (ls.stderr or "").strip()
        raise BackupStorageError("list_failed", err or f"Не удалось получить список копий из {target_dir}")
    try:
        raw = json.loads(ls.stdout or "[]")
    except Exception as exc:
        raise BackupStorageError("list_parse_failed", f"Некорректный JSON от rclone lsjson: {exc}")

    out: List[Dict[str, object]] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        name = str(item.get("Name", ""))
        if not BACKUP_NAME_RE.match(name):
            continue
        out.append(
            {
                "name": name,
                "size": int(item.get("Size", 0) or 0),
                "mod_time": str(item.get("ModTime", "") or ""),
                "encrypted": name.endswith(".enc"),
            }
        )
    out.sort(key=lambda x: str(x["name"]), reverse=True)
    return out


def prune_remote_backups(
    dest: Dict[str, object],
    conf_path: str,
    *,
    keep_last: int,
    rclone_bin: Optional[str] = None,
) -> List[str]:
    if keep_last <= 0:
        return []
    items = list_remote_backups(dest, conf_path, rclone_bin=rclone_bin)
    if len(items) <= keep_last:
        return []
    target_dir = _remote_target_spec(dest)
    to_delete = items[keep_last:]
    deleted: List[str] = []
    for item in to_delete:
        name = str(item["name"])
        remote_file = f"{target_dir.rstrip('/')}/{name}" if not target_dir.endswith(":") else f"{target_dir}{name}"
        proc = _run_rclone(["deletefile", remote_file, "--retries", "1"], conf_path, rclone_bin=rclone_bin, timeout_s=30)
        if proc.returncode == 0:
            deleted.append(name)
    return deleted


def download_remote_backup(
    dest: Dict[str, object],
    filename: str,
    dst_path: str,
    conf_path: str,
    *,
    rclone_bin: Optional[str] = None,
) -> str:
    if not BACKUP_NAME_RE.match(str(filename or "")):
        raise BackupStorageError("invalid_filename", f"Некорректное имя архива: {filename}")
    write_rclone_config([dest], conf_path, rclone_bin=rclone_bin)
    target_dir = _remote_target_spec(dest)
    remote_file = f"{target_dir.rstrip('/')}/{filename}" if not target_dir.endswith(":") else f"{target_dir}{filename}"
    proc = _run_rclone(
        ["copyto", remote_file, dst_path, "--retries", "2"],
        conf_path,
        rclone_bin=rclone_bin,
        timeout_s=300,
    )
    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout or "").strip()
        raise BackupStorageError("download_failed", err or f"Не удалось скачать {filename}")
    return dst_path
