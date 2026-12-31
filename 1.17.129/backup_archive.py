#!/usr/bin/env python3
"""Ядро сборки, проверки и шифрования резервных копий Mihomo-Speedtest и Entware.

Инварианты:
- сборка и проверка архива идут во временном каталоге (`/tmp`), без лишней
  записи на USB-флешку (`/opt`);
- перед сборкой проверяется свободное место в `/tmp`;
- тяжёлые перекачиваемые файлы (`cache.db`, `*.dat`, `*.mmdb`, `*.log`,
  `__pycache__`, временные и lock-файлы) исключаются автоматически;
- каждый файл внутри архива сопровождается размером, правами и SHA-256
  в `manifest.json`;
- при шифровании парольная фраза передаётся `openssl` только через переменную
  окружения (`-pass env:...`), никогда через аргументы командной строки.
"""

from dataclasses import dataclass, field
import fnmatch
import hashlib
import io
import json
import os
import re
import shutil
import socket
import stat
import subprocess
import tarfile
import tempfile
import time
from typing import Callable, Dict, Iterable, List, Optional, Sequence, Set, Tuple


FORMAT_VERSION = 1
MIN_TMP_FREE_BYTES = 32 * 1024 * 1024  # 32 МиБ

# Базовые исключения по имени файла/каталога (glob)
DEFAULT_EXCLUDE_NAMES: Tuple[str, ...] = (
    "cache.db",
    "cache.db-wal",
    "cache.db-shm",
    "*.dat",
    "*.mmdb",
    "*.log",
    "*.log.*",
    "*.tmp",
    "*.temp",
    "*.bak",
    "*.swp",
    "*.pyc",
    "*.pyo",
    "__pycache__",
    ".lock",
    "*.lock",
    "*.pid",
    "*.sock",
)

# Описания разделов для манифеста и выборочного восстановления
SECTION_TITLES: Dict[str, str] = {
    "mihomo": "Mihomo (конфиг и провайдеры)",
    "mihomo-speedtest": "Mihomo-Speedtest (настройки и данные)",
    "xkeen": "XKeen (порты, исключения, конфиги)",
    "cron": "Задания cron",
    "init.d": "Скрипты запуска (init.d)",
    "nfqws": "NFQWS / DPI-обход",
    "entware_etc": "Прочие конфиги Entware (/opt/etc)",
    "extra": "Дополнительные пути",
}

BACKUP_NAME_RE = re.compile(r"^mst-backup-\d{8}-\d{6}-[A-Za-z0-9._-]+\.tar\.gz(\.enc)?$")


class BackupArchiveError(Exception):
    """Ошибка сборки, проверки или шифрования резервной копии."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass
class BackupOptions:
    opt_root: str = "/opt"
    tmp_dir: str = "/tmp"
    include_monitoring_data: bool = False
    include_entware_etc: bool = True
    extra_paths: Tuple[str, ...] = ()
    encrypt: bool = False
    passphrase: str = ""
    project_version: str = ""
    hostname: str = ""
    min_free_bytes: int = MIN_TMP_FREE_BYTES
    max_file_bytes: int = 25 * 1024 * 1024  # 25 МиБ на один файл


@dataclass
class ArchiveResult:
    archive_path: str
    filename: str
    size_bytes: int
    sha256: str
    encrypted: bool
    manifest: Dict[str, object]


def find_openssl(which_fn: Callable[[str], Optional[str]] = shutil.which) -> Optional[str]:
    for cand in ("/opt/bin/openssl", "/usr/bin/openssl", "openssl"):
        if os.path.isabs(cand):
            if os.path.isfile(cand) and os.access(cand, os.X_OK):
                return cand
        else:
            found = which_fn(cand)
            if found:
                return found
    return None


def openssl_version(openssl_bin: Optional[str] = None) -> Optional[str]:
    bin_path = openssl_bin or find_openssl()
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
            line = (proc.stdout or "").strip().splitlines()
            return line[0].strip() if line else "installed"
    except Exception:
        return None
    return None


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        while True:
            chunk = fh.read(65536)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def _safe_host_slug(hostname: str) -> str:
    raw = (hostname or "").strip()
    if not raw:
        try:
            raw = socket.gethostname()
        except Exception:
            raw = "router"
    slug = re.sub(r"[^A-Za-z0-9._-]+", "-", raw).strip("-.")
    return (slug[:32] or "router")


def _is_excluded_name(name: str) -> bool:
    for pat in DEFAULT_EXCLUDE_NAMES:
        if fnmatch.fnmatch(name, pat):
            return True
    return False


def _normalize_rel_under_opt(path: str, opt_root: str) -> Optional[str]:
    """Преобразует путь (абсолютный или относительный к /opt) в безопасный относительный."""
    raw = str(path or "").strip()
    if not raw:
        return None
    opt_abs = os.path.abspath(opt_root)
    if raw.startswith("/opt/"):
        candidate = os.path.abspath(os.path.join(opt_abs, raw[5:]))
    elif raw == "/opt":
        return None
    elif os.path.isabs(raw):
        candidate = os.path.abspath(raw)
    else:
        candidate = os.path.abspath(os.path.join(opt_abs, raw.lstrip("/")))

    try:
        rel = os.path.relpath(candidate, opt_abs)
    except ValueError:
        return None
    if rel in (".", "..") or rel.startswith(".." + os.sep):
        return None
    return rel.replace(os.sep, "/")


def classify_section(rel_path: str, is_extra: bool = False) -> str:
    if is_extra:
        return "extra"
    p = rel_path.lstrip("/")
    if p == "etc/mihomo" or p.startswith("etc/mihomo/"):
        return "mihomo"
    if p == "etc/mihomo-speedtest" or p.startswith("etc/mihomo-speedtest/"):
        return "mihomo-speedtest"
    if p == "etc/xkeen" or p.startswith("etc/xkeen/"):
        return "xkeen"
    if p == "etc/init.d" or p.startswith("etc/init.d/"):
        return "init.d"
    if (
        p == "etc/crontab"
        or p.startswith("etc/cron.")
        or p == "var/spool/cron/crontabs"
        or p.startswith("var/spool/cron/crontabs/")
    ):
        return "cron"
    if p.startswith("etc/nfqws"):
        return "nfqws"
    if p.startswith("etc/"):
        return "entware_etc"
    return "extra"


def collect_opkg_packages(opkg_bin: Optional[str] = None) -> List[str]:
    """Снимает список установленных пакетов opkg (если opkg доступен)."""
    bin_path = opkg_bin
    if not bin_path:
        for cand in ("/opt/bin/opkg", "opkg"):
            if os.path.isabs(cand):
                if os.path.isfile(cand) and os.access(cand, os.X_OK):
                    bin_path = cand
                    break
            else:
                found = shutil.which(cand)
                if found:
                    bin_path = found
                    break
    if not bin_path:
        return []
    try:
        proc = subprocess.run(
            [bin_path, "list-installed"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=15,
            check=False,
        )
        if proc.returncode != 0:
            return []
        lines = [ln.strip() for ln in (proc.stdout or "").splitlines() if ln.strip()]
        return sorted(set(lines))
    except Exception:
        return []


def _should_skip_rel(rel_path: str, include_monitoring_data: bool) -> bool:
    p = rel_path.lstrip("/")
    if not include_monitoring_data:
        if p == "etc/mihomo-speedtest/monitoring/data" or p.startswith(
            "etc/mihomo-speedtest/monitoring/data/"
        ):
            return True
    # Никогда не архивируем временные локальные дампы внутри backups/tmp
    if p.startswith("etc/mihomo-speedtest/backups/tmp/"):
        return True
    # Избегаем кэша пакетов opkg, если вдруг в etc
    if p.startswith("etc/mihomo/providers/") and p.endswith(".tmp"):
        return True
    return False


def discover_files(options: BackupOptions) -> List[Tuple[str, str, str]]:
    """Возвращает список `(abs_path, rel_path, section)` для включения в архив."""
    opt_abs = os.path.abspath(options.opt_root)
    if not os.path.isdir(opt_abs):
        raise BackupArchiveError("opt_missing", f"Каталог {opt_abs} не найден")

    roots: List[Tuple[str, bool]] = []
    if options.include_entware_etc:
        roots.append(("etc", False))
    else:
        for base in (
            "etc/mihomo",
            "etc/mihomo-speedtest",
            "etc/xkeen",
            "etc/init.d",
            "etc/crontab",
            "etc/cron.d",
            "etc/cron.1min",
            "etc/cron.5mins",
            "etc/cron.hourly",
            "etc/cron.daily",
            "etc/cron.weekly",
            "etc/cron.monthly",
        ):
            roots.append((base, False))
        # nfqws*
        etc_dir = os.path.join(opt_abs, "etc")
        if os.path.isdir(etc_dir):
            for entry in sorted(os.listdir(etc_dir)):
                if entry.startswith("nfqws"):
                    roots.append((f"etc/{entry}", False))

    # crontabs всегда в /opt/var/spool/cron/crontabs
    roots.append(("var/spool/cron/crontabs", False))

    # Дополнительные пути пользователя
    for raw_extra in options.extra_paths:
        rel = _normalize_rel_under_opt(raw_extra, opt_abs)
        if rel:
            roots.append((rel, True))

    seen_rels: Set[str] = set()
    collected: List[Tuple[str, str, str]] = []

    def add_single_file(abs_p: str, rel_p: str, is_extra: bool) -> None:
        if rel_p in seen_rels:
            return
        if _should_skip_rel(rel_p, options.include_monitoring_data):
            return
        name = os.path.basename(rel_p)
        if _is_excluded_name(name):
            return
        try:
            st = os.lstat(abs_p)
        except OSError:
            return
        mode = st.st_mode
        if not (stat.S_ISREG(mode) or stat.S_ISLNK(mode)):
            return
        if stat.S_ISREG(mode) and options.max_file_bytes > 0 and st.st_size > options.max_file_bytes:
            return
        seen_rels.add(rel_p)
        collected.append((abs_p, rel_p, classify_section(rel_p, is_extra=is_extra)))

    for rel_root, is_extra in roots:
        abs_root = os.path.join(opt_abs, rel_root)
        if not os.path.lexists(abs_root):
            continue
        if os.path.islink(abs_root) or os.path.isfile(abs_root):
            add_single_file(abs_root, rel_root, is_extra)
            continue
        if not os.path.isdir(abs_root):
            continue
        for dirpath, dirnames, filenames in os.walk(abs_root, followlinks=False):
            rel_dir = os.path.relpath(dirpath, opt_abs).replace(os.sep, "/")
            if rel_dir == ".":
                rel_dir = ""
            # Фильтруем каталоги на месте
            kept_dirs = []
            for d in sorted(dirnames):
                d_rel = f"{rel_dir}/{d}" if rel_dir else d
                if _is_excluded_name(d) or _should_skip_rel(d_rel, options.include_monitoring_data):
                    continue
                kept_dirs.append(d)
            dirnames[:] = kept_dirs
            for fn in sorted(filenames):
                f_rel = f"{rel_dir}/{fn}" if rel_dir else fn
                add_single_file(os.path.join(dirpath, fn), f_rel, is_extra)

    collected.sort(key=lambda item: item[1])
    return collected


def encrypt_file(
    src_path: str,
    dst_path: str,
    passphrase: str,
    *,
    openssl_bin: Optional[str] = None,
) -> None:
    if not passphrase:
        raise BackupArchiveError("passphrase_empty", "Не задана парольная фраза для шифрования")
    bin_path = openssl_bin or find_openssl()
    if not bin_path:
        raise BackupArchiveError(
            "openssl_missing",
            "Утилита openssl не найдена. Установите пакет openssl-util (opkg install openssl-util).",
        )
    env = dict(os.environ)
    env["MST_BACKUP_PASS"] = passphrase
    proc = subprocess.run(
        [
            bin_path,
            "enc",
            "-aes-256-cbc",
            "-pbkdf2",
            "-iter",
            "100000",
            "-salt",
            "-in",
            src_path,
            "-out",
            dst_path,
            "-pass",
            "env:MST_BACKUP_PASS",
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=env,
        timeout=120,
        check=False,
    )
    if proc.returncode != 0:
        err = (proc.stderr or b"").decode("utf-8", errors="replace").strip()
        raise BackupArchiveError("encrypt_failed", f"Ошибка шифрования openssl: {err or proc.returncode}")


def decrypt_file(
    src_path: str,
    dst_path: str,
    passphrase: str,
    *,
    openssl_bin: Optional[str] = None,
) -> None:
    if not passphrase:
        raise BackupArchiveError("passphrase_required", "Для расшифровки архива требуется парольная фраза")
    bin_path = openssl_bin or find_openssl()
    if not bin_path:
        raise BackupArchiveError(
            "openssl_missing",
            "Утилита openssl не найдена. Установите пакет openssl-util (opkg install openssl-util).",
        )
    env = dict(os.environ)
    env["MST_BACKUP_PASS"] = passphrase
    proc = subprocess.run(
        [
            bin_path,
            "enc",
            "-d",
            "-aes-256-cbc",
            "-pbkdf2",
            "-iter",
            "100000",
            "-in",
            src_path,
            "-out",
            dst_path,
            "-pass",
            "env:MST_BACKUP_PASS",
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=env,
        timeout=120,
        check=False,
    )
    if proc.returncode != 0:
        raise BackupArchiveError(
            "decrypt_failed",
            "Не удалось расшифровать архив: неверная парольная фраза или повреждённый файл.",
        )


def is_encrypted_file(path: str) -> bool:
    if path.endswith(".enc"):
        return True
    try:
        with open(path, "rb") as fh:
            head = fh.read(8)
        return head == b"Salted__"
    except OSError:
        return False


def create_backup_archive(
    options: BackupOptions,
    *,
    output_dir: Optional[str] = None,
    opkg_packages: Optional[Sequence[str]] = None,
    openssl_bin: Optional[str] = None,
    now_ts: Optional[int] = None,
) -> ArchiveResult:
    """Собирает резервную копию в `/tmp` (или `output_dir`) и возвращает метаданные."""
    tmp_root = os.path.abspath(options.tmp_dir)
    os.makedirs(tmp_root, exist_ok=True)
    target_dir = os.path.abspath(output_dir) if output_dir else tmp_root
    os.makedirs(target_dir, exist_ok=True)

    if options.min_free_bytes > 0:
        free_bytes = shutil.disk_usage(tmp_root).free
        if free_bytes < options.min_free_bytes:
            raise BackupArchiveError(
                "no_space",
                f"Недостаточно свободного места в {tmp_root}: {free_bytes // (1024 * 1024)} МиБ",
            )

    ts = int(now_ts if now_ts is not None else time.time())
    tm_utc = time.gmtime(ts)
    stamp = time.strftime("%Y%m%d-%H%M%S", tm_utc)
    iso_utc = time.strftime("%Y-%m-%dT%H:%M:%SZ", tm_utc)
    host_slug = _safe_host_slug(options.hostname)

    discovered = discover_files(options)
    pkgs = list(opkg_packages) if opkg_packages is not None else collect_opkg_packages()

    sections_summary: Dict[str, Dict[str, int]] = {}
    manifest_files: List[Dict[str, object]] = []
    total_bytes = 0

    work_dir = tempfile.mkdtemp(prefix="mst-backup-work-", dir=tmp_root)
    try:
        raw_tar_path = os.path.join(work_dir, "archive.tar.gz")
        with tarfile.open(raw_tar_path, "w:gz", compresslevel=6) as tf:
            # 1. Добавляем файлы в files/...
            for abs_p, rel_p, section in discovered:
                arc_name = f"files/{rel_p}"
                try:
                    st = os.lstat(abs_p)
                except OSError:
                    continue
                is_link = stat.S_ISLNK(st.st_mode)
                ti = tf.gettarinfo(abs_p, arcname=arc_name)
                if is_link:
                    tf.addfile(ti)
                    entry_size = 0
                    entry_sha = ""
                    link_target = os.readlink(abs_p)
                else:
                    entry_sha = sha256_file(abs_p)
                    entry_size = st.st_size
                    link_target = ""
                    with open(abs_p, "rb") as fh:
                        tf.addfile(ti, fh)

                total_bytes += entry_size
                sec = sections_summary.setdefault(section, {"files": 0, "bytes": 0})
                sec["files"] += 1
                sec["bytes"] += entry_size
                item: Dict[str, object] = {
                    "path": arc_name,
                    "target": rel_p,
                    "section": section,
                    "size": entry_size,
                    "mode": f"{stat.S_IMODE(st.st_mode):04o}",
                    "sha256": entry_sha,
                }
                if is_link:
                    item["symlink"] = link_target
                manifest_files.append(item)

            # 2. Добавляем opkg-packages.txt
            pkg_bytes = ("\n".join(pkgs) + ("\n" if pkgs else "")).encode("utf-8")
            pkg_info = tarfile.TarInfo(name="opkg-packages.txt")
            pkg_info.size = len(pkg_bytes)
            pkg_info.mode = 0o644
            pkg_info.mtime = ts
            tf.addfile(pkg_info, io.BytesIO(pkg_bytes))

            # 3. Собираем и добавляем manifest.json
            manifest: Dict[str, object] = {
                "format_version": FORMAT_VERSION,
                "created_at": iso_utc,
                "created_ts": ts,
                "hostname": host_slug,
                "project_version": options.project_version or "",
                "encrypted": bool(options.encrypt),
                "include_monitoring_data": bool(options.include_monitoring_data),
                "include_entware_etc": bool(options.include_entware_etc),
                "extra_paths": list(options.extra_paths),
                "sections": sections_summary,
                "opkg_packages_count": len(pkgs),
                "total_files": len(manifest_files),
                "total_bytes": total_bytes,
                "files": manifest_files,
            }
            man_bytes = json.dumps(manifest, ensure_ascii=False, indent=2).encode("utf-8")
            man_info = tarfile.TarInfo(name="manifest.json")
            man_info.size = len(man_bytes)
            man_info.mode = 0o644
            man_info.mtime = ts
            tf.addfile(man_info, io.BytesIO(man_bytes))

        ext = ".tar.gz.enc" if options.encrypt else ".tar.gz"
        filename = f"mst-backup-{stamp}-{host_slug}{ext}"
        staged_final = os.path.join(work_dir, filename)

        if options.encrypt:
            encrypt_file(raw_tar_path, staged_final, options.passphrase, openssl_bin=openssl_bin)
        else:
            os.replace(raw_tar_path, staged_final)

        final_sha = sha256_file(staged_final)
        final_size = os.path.getsize(staged_final)
        final_path = os.path.join(target_dir, filename)

        if os.path.dirname(staged_final) == target_dir:
            os.replace(staged_final, final_path)
        else:
            fd, tmp_dst = tempfile.mkstemp(prefix=".mst-bak-", suffix=".tmp", dir=target_dir)
            os.close(fd)
            try:
                shutil.copy2(staged_final, tmp_dst)
                os.chmod(tmp_dst, 0o600)
                os.replace(tmp_dst, final_path)
            finally:
                if os.path.exists(tmp_dst):
                    try:
                        os.unlink(tmp_dst)
                    except OSError:
                        pass

        return ArchiveResult(
            archive_path=final_path,
            filename=filename,
            size_bytes=final_size,
            sha256=final_sha,
            encrypted=bool(options.encrypt),
            manifest=manifest,
        )
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)


def inspect_archive(
    archive_path: str,
    *,
    passphrase: str = "",
    verify_hashes: bool = True,
    tmp_dir: str = "/tmp",
    openssl_bin: Optional[str] = None,
) -> Dict[str, object]:
    """Читает `manifest.json` и `opkg-packages.txt`, опционально проверяет SHA-256 всех файлов."""
    if not os.path.isfile(archive_path):
        raise BackupArchiveError("not_found", f"Архив не найден: {archive_path}")

    encrypted = is_encrypted_file(archive_path)
    work_dir = tempfile.mkdtemp(prefix="mst-backup-inspect-", dir=tmp_dir)
    try:
        tar_path = archive_path
        if encrypted:
            tar_path = os.path.join(work_dir, "decrypted.tar.gz")
            decrypt_file(archive_path, tar_path, passphrase, openssl_bin=openssl_bin)

        try:
            tf = tarfile.open(tar_path, "r:gz")
        except (tarfile.TarError, OSError) as exc:
            raise BackupArchiveError("corrupt_archive", f"Повреждённый tar.gz архив: {exc}")

        with tf:
            members = {m.name: m for m in tf.getmembers()}
            if "manifest.json" not in members:
                raise BackupArchiveError("missing_manifest", "В архиве отсутствует manifest.json")
            raw_man = tf.extractfile(members["manifest.json"])
            if raw_man is None:
                raise BackupArchiveError("missing_manifest", "Не удалось прочитать manifest.json")
            try:
                manifest = json.loads(raw_man.read().decode("utf-8"))
            except Exception as exc:
                raise BackupArchiveError("invalid_manifest", f"Некорректный manifest.json: {exc}")

            opkg_list: List[str] = []
            if "opkg-packages.txt" in members:
                raw_pkg = tf.extractfile(members["opkg-packages.txt"])
                if raw_pkg is not None:
                    opkg_list = [
                        ln.strip()
                        for ln in raw_pkg.read().decode("utf-8", errors="replace").splitlines()
                        if ln.strip()
                    ]

            hash_errors: List[str] = []
            verified_count = 0
            if verify_hashes:
                for entry in manifest.get("files", []):
                    arc_name = str(entry.get("path", ""))
                    if arc_name not in members:
                        hash_errors.append(f"Отсутствует в архиве: {arc_name}")
                        continue
                    m = members[arc_name]
                    if m.issym() or entry.get("symlink"):
                        verified_count += 1
                        continue
                    expected_sha = str(entry.get("sha256", ""))
                    fh = tf.extractfile(m)
                    if fh is None:
                        hash_errors.append(f"Не читается: {arc_name}")
                        continue
                    h = hashlib.sha256()
                    while True:
                        chunk = fh.read(65536)
                        if not chunk:
                            break
                        h.update(chunk)
                    if expected_sha and h.hexdigest() != expected_sha:
                        hash_errors.append(f"Не совпал SHA-256: {arc_name}")
                    else:
                        verified_count += 1

        if hash_errors:
            raise BackupArchiveError(
                "hash_mismatch",
                f"Нарушена целостность архива ({len(hash_errors)} ошибок): {hash_errors[0]}",
            )

        sections_out = []
        raw_sections = manifest.get("sections", {})
        for sec_id, info in raw_sections.items():
            sections_out.append(
                {
                    "id": sec_id,
                    "title": SECTION_TITLES.get(sec_id, sec_id),
                    "files": int(info.get("files", 0)),
                    "bytes": int(info.get("bytes", 0)),
                }
            )

        return {
            "ok": True,
            "encrypted": encrypted,
            "archive_size": os.path.getsize(archive_path),
            "archive_sha256": sha256_file(archive_path),
            "manifest": manifest,
            "sections": sections_out,
            "opkg_packages": opkg_list,
            "verified_files": verified_count,
        }
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)
