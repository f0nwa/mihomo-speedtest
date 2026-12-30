#!/usr/bin/env python3
"""Безопасное восстановление настроек из резервной копии (полное и выборочное).

Инварианты:
- до записи на диск архив полностью проверяется (`inspect_archive` с SHA-256);
- каждый путь проверяется на отсутствие выхода за пределы `opt_root`;
- перед применением по умолчанию создаётся страховочный снимок в `/tmp`;
- каждый файл записывается во временный файл рядом с целью и атомарно
  заменяется через `os.replace` с восстановлением прав доступа.
"""

import os
import shutil
import tarfile
import tempfile
import time
from typing import Dict, List, Optional, Sequence, Set

from backup.backup_archive import (
    BackupArchiveError,
    BackupOptions,
    collect_opkg_packages,
    create_backup_archive,
    decrypt_file,
    inspect_archive,
    is_encrypted_file,
)


def _safe_target_path(opt_root: str, rel_target: str) -> str:
    clean = str(rel_target or "").strip().lstrip("/")
    if not clean or ".." in clean.split("/"):
        raise BackupArchiveError("unsafe_path", f"Небезопасный путь в архиве: {rel_target}")
    opt_abs = os.path.abspath(opt_root)
    dst = os.path.abspath(os.path.join(opt_abs, clean))
    if dst != opt_abs and not dst.startswith(opt_abs + os.sep):
        raise BackupArchiveError("unsafe_path", f"Путь выходит за пределы {opt_abs}: {rel_target}")
    return dst


def _parse_mode(mode_str: object) -> int:
    try:
        val = int(str(mode_str or "0644"), 8)
        return val & 0o7777
    except ValueError:
        return 0o644


def compute_missing_opkg_packages(
    archive_packages: Sequence[str],
    installed_packages: Optional[Sequence[str]] = None,
) -> List[str]:
    installed = installed_packages if installed_packages is not None else collect_opkg_packages()
    installed_names: Set[str] = set()
    for ln in installed:
        name = ln.split(" - ", 1)[0].strip()
        if name:
            installed_names.add(name)
    missing: List[str] = []
    for ln in archive_packages:
        name = ln.split(" - ", 1)[0].strip()
        if name and name not in installed_names:
            missing.append(name)
    return sorted(set(missing))


def restore_backup_archive(
    archive_path: str,
    *,
    opt_root: str = "/opt",
    tmp_dir: str = "/tmp",
    passphrase: str = "",
    sections: Optional[Sequence[str]] = None,
    create_safety_backup: bool = True,
    safety_dir: Optional[str] = None,
    openssl_bin: Optional[str] = None,
    now_ts: Optional[int] = None,
) -> Dict[str, object]:
    """Восстанавливает выбранные разделы (или все) из архива в `opt_root`."""
    info = inspect_archive(
        archive_path,
        passphrase=passphrase,
        verify_hashes=True,
        tmp_dir=tmp_dir,
        openssl_bin=openssl_bin,
    )
    manifest = info["manifest"]
    all_files = manifest.get("files") or []
    wanted_sections: Optional[Set[str]] = None
    if sections is not None:
        wanted_sections = {str(s).strip() for s in sections if str(s).strip()}
        if not wanted_sections:
            raise BackupArchiveError("no_sections", "Не выбран ни один раздел для восстановления")

    selected_entries = [
        e for e in all_files
        if wanted_sections is None or str(e.get("section", "")) in wanted_sections
    ]
    if not selected_entries:
        raise BackupArchiveError("empty_selection", "В выбранных разделах нет файлов для восстановления")

    # Проверяем все целевые пути заранее до начала записи
    plan = []
    for entry in selected_entries:
        arc_name = str(entry.get("path", ""))
        target_rel = str(entry.get("target", ""))
        dst_path = _safe_target_path(opt_root, target_rel)
        plan.append((entry, arc_name, dst_path))

    safety_path = ""
    if create_safety_backup and os.path.isdir(opt_root):
        try:
            s_dir = safety_dir or os.path.join(tmp_dir, "mst-backup-safety")
            os.makedirs(s_dir, exist_ok=True)
            s_res = create_backup_archive(
                BackupOptions(
                    opt_root=opt_root,
                    tmp_dir=tmp_dir,
                    include_monitoring_data=False,
                    include_entware_etc=True,
                    encrypt=False,
                    hostname="pre-restore",
                    min_free_bytes=4 * 1024 * 1024,
                ),
                output_dir=s_dir,
                opkg_packages=[],
                now_ts=now_ts or int(time.time()),
            )
            safety_path = s_res.archive_path
        except Exception:
            safety_path = ""

    work_dir = tempfile.mkdtemp(prefix="mst-backup-restore-", dir=tmp_dir)
    restored_files = 0
    restored_sections: Set[str] = set()
    try:
        tar_path = archive_path
        if is_encrypted_file(archive_path):
            tar_path = os.path.join(work_dir, "decrypted.tar.gz")
            decrypt_file(archive_path, tar_path, passphrase, openssl_bin=openssl_bin)

        with tarfile.open(tar_path, "r:gz") as tf:
            members = {m.name: m for m in tf.getmembers()}
            for entry, arc_name, dst_path in plan:
                m = members.get(arc_name)
                if m is None:
                    raise BackupArchiveError("missing_member", f"Файл отсутствует в архиве: {arc_name}")
                parent = os.path.dirname(dst_path)
                os.makedirs(parent, exist_ok=True)

                if m.issym() or entry.get("symlink"):
                    link_target = str(entry.get("symlink") or m.linkname)
                    if os.path.lexists(dst_path):
                        if os.path.isdir(dst_path) and not os.path.islink(dst_path):
                            shutil.rmtree(dst_path)
                        else:
                            os.unlink(dst_path)
                    os.symlink(link_target, dst_path)
                else:
                    src_fh = tf.extractfile(m)
                    if src_fh is None:
                        raise BackupArchiveError("read_failed", f"Не удалось извлечь {arc_name}")
                    mode = _parse_mode(entry.get("mode"))
                    fd, tmp_dst = tempfile.mkstemp(prefix=".mst-rst-", suffix=".tmp", dir=parent)
                    try:
                        with os.fdopen(fd, "wb") as out_fh:
                            shutil.copyfileobj(src_fh, out_fh)
                            out_fh.flush()
                        os.chmod(tmp_dst, mode)
                        os.replace(tmp_dst, dst_path)
                    finally:
                        if os.path.exists(tmp_dst):
                            try:
                                os.unlink(tmp_dst)
                            except OSError:
                                pass

                restored_files += 1
                restored_sections.add(str(entry.get("section", "")))

        missing_pkgs = compute_missing_opkg_packages(info.get("opkg_packages") or [])
        return {
            "ok": True,
            "restored_files": restored_files,
            "restored_sections": sorted(restored_sections),
            "safety_backup": safety_path,
            "opkg_packages_count": len(info.get("opkg_packages") or []),
            "missing_opkg_packages": missing_pkgs,
        }
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)
