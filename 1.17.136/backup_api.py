#!/usr/bin/env python3
"""HTTP API подсистемы резервного копирования (`/api/v1/backups/*`).

Вызывается напрямую из `web/stats_httpd.py` (авторизация и CSRF проверяются
на уровне HTTP-сервера до входа в обработчики этого модуля).
"""

import os
import re
import secrets
import shutil
import tempfile
import time
from typing import Dict, List, Optional, Tuple

from backup.backup_archive import (
    BACKUP_NAME_RE,
    BackupArchiveError,
    BackupOptions,
    SECTION_TITLES,
    create_backup_archive,
    inspect_archive,
)
from backup.backup_restore import compute_missing_opkg_packages, restore_backup_archive
from backup.backup_scheduler import (
    load_config,
    load_history,
    mask_config_for_api,
    run_backup_job,
    save_config,
)
from backup.backup_storage import (
    BackupStorageError,
    check_dependencies,
    download_remote_backup,
    install_opkg_package,
    list_remote_backups,
    test_destination,
)


STAGE_TOKEN_RE = re.compile(r"^[a-f0-9]{16,64}$")
STAGE_TTL_S = 1800  # 30 минут


def default_paths() -> Dict[str, str]:
    project_dir = os.environ.get("STATS_APP_DIR") or "/opt/etc/mihomo-speedtest"
    opt_root = os.environ.get("MST_OPT_ROOT") or "/opt"
    tmp_dir = os.environ.get("TMPROOT") or "/tmp"
    state_dir = os.environ.get("MST_BACKUP_STATE_DIR") or os.path.join(project_dir, "backups")
    cron_dir = os.environ.get("MST_CRON_DIR") or os.path.join(opt_root, "etc", "cron.d")
    notif_json = os.environ.get("MST_NOTIFICATIONS_JSON") or os.path.join(
        project_dir, "monitoring", "data", "notifications.json"
    )
    return {
        "project_dir": project_dir,
        "opt_root": opt_root,
        "tmp_dir": tmp_dir,
        "state_dir": state_dir,
        "cron_dir": cron_dir,
        "notif_json": notif_json,
    }


def _stage_dir(tmp_dir: str) -> str:
    d = os.path.join(tmp_dir, "mst-backup-stage")
    os.makedirs(d, exist_ok=True)
    try:
        os.chmod(d, 0o700)
    except OSError:
        pass
    # Чистим протухшие staged-файлы старше STAGE_TTL_S
    now = time.time()
    try:
        for fn in os.listdir(d):
            p = os.path.join(d, fn)
            try:
                if os.path.isfile(p) and (now - os.path.getmtime(p)) > STAGE_TTL_S:
                    os.unlink(p)
            except OSError:
                pass
    except OSError:
        pass
    return d


def _find_destination(cfg: Dict[str, object], dest_id: str) -> Optional[Dict[str, object]]:
    for d in cfg.get("destinations") or []:
        if isinstance(d, dict) and str(d.get("id", "")) == dest_id:
            return d
    return None


def _project_version(project_dir: str) -> str:
    for fn in (".mst-version", "VERSION"):
        p = os.path.join(project_dir, fn)
        if os.path.isfile(p):
            try:
                return open(p, "r", encoding="utf-8").read().strip().splitlines()[0].strip()
            except Exception:
                pass
    return ""


def read_status(paths: Optional[Dict[str, str]] = None) -> Tuple[int, Dict[str, object]]:
    p = paths or default_paths()
    cfg = load_config(p["state_dir"])
    hist = load_history(p["state_dir"])
    return 200, {
        "ok": True,
        "config": mask_config_for_api(cfg),
        "history": hist,
        "dependencies": check_dependencies(),
        "section_titles": SECTION_TITLES,
        "restore_cmd": "sh /opt/etc/mihomo-speedtest/backup/backup_restore.sh /tmp/mst-backup.tar.gz.enc",
    }


def update_config(body: Dict[str, object], paths: Optional[Dict[str, str]] = None) -> Tuple[int, Dict[str, object]]:
    p = paths or default_paths()
    if not isinstance(body, dict):
        return 400, {"ok": False, "error": "invalid_request"}
    try:
        saved = save_config(
            p["state_dir"],
            body,
            cron_dir=p["cron_dir"],
            project_dir=p["project_dir"],
        )
    except ValueError as exc:
        return 400, {"ok": False, "error": str(exc)}
    except Exception as exc:
        return 500, {"ok": False, "error": f"Не удалось сохранить настройки: {exc}"}
    return 200, {"ok": True, "config": mask_config_for_api(saved)}


def handle_passphrase(body: Dict[str, object], paths: Optional[Dict[str, str]] = None) -> Tuple[int, Dict[str, object]]:
    p = paths or default_paths()
    action = str((body or {}).get("action", "reveal") or "reveal").strip().lower()
    cfg = load_config(p["state_dir"])
    if action == "generate":
        # 24 символа URL-safe (высокая энтропия, удобно копировать)
        phrase = secrets.token_urlsafe(18)
        save_config(
            p["state_dir"],
            {"encryption": {"enabled": True, "passphrase": phrase}},
            cron_dir=None,
            project_dir=p["project_dir"],
        )
        return 200, {"ok": True, "passphrase": phrase, "generated": True}
    if action == "reveal":
        enc = cfg.get("encryption") or {}
        return 200, {"ok": True, "passphrase": str(enc.get("passphrase", "") or "")}
    return 400, {"ok": False, "error": "invalid_action"}


def test_dest(body: Dict[str, object], paths: Optional[Dict[str, str]] = None) -> Tuple[int, Dict[str, object]]:
    p = paths or default_paths()
    cfg = load_config(p["state_dir"])
    dest = None
    if isinstance(body.get("destination"), dict):
        dest = dict(body["destination"])
        # Если тестируем существующее назначение с пустым паролем, подставим сохранённый секрет
        prev = _find_destination(cfg, str(dest.get("id", "")))
        if prev:
            prev_s = prev.get("settings") or {}
            cur_s = dict(dest.get("settings") or {})
            for sk in ("pass", "secret_access_key", "raw_config"):
                if not str(cur_s.get(sk, "") or "") and prev_s.get(sk):
                    cur_s[sk] = prev_s[sk]
            dest["settings"] = cur_s
    elif body.get("destination_id"):
        dest = _find_destination(cfg, str(body["destination_id"]))
    if not dest:
        return 404, {"ok": False, "error": "Хранилище не найдено"}

    rclone_conf = os.path.join(p["state_dir"], "rclone.conf")
    try:
        res = test_destination(dest, rclone_conf)
    except BackupStorageError as exc:
        return 400, {"ok": False, "code": exc.code, "error": exc.message}
    except Exception as exc:
        return 500, {"ok": False, "error": str(exc)}
    return (200 if res.get("ok") else 400), res


def run_backup(body: Dict[str, object], paths: Optional[Dict[str, str]] = None) -> Tuple[int, Dict[str, object]]:
    p = paths or default_paths()
    dest_ids = body.get("destination_ids") if isinstance(body, dict) else None
    if dest_ids is not None and not isinstance(dest_ids, list):
        return 400, {"ok": False, "error": "invalid_destination_ids"}
    res = run_backup_job(
        p["state_dir"],
        opt_root=p["opt_root"],
        tmp_dir=p["tmp_dir"],
        trigger="manual",
        destination_ids=dest_ids,
        project_version=_project_version(p["project_dir"]),
        notifications_json_path=p["notif_json"],
    )
    if res.get("status") == "busy":
        return 409, res
    return (200 if res.get("ok") else 500), res


def remote_list(dest_id: str, paths: Optional[Dict[str, str]] = None) -> Tuple[int, Dict[str, object]]:
    p = paths or default_paths()
    cfg = load_config(p["state_dir"])
    dest = _find_destination(cfg, dest_id)
    if not dest:
        return 404, {"ok": False, "error": "Хранилище не найдено"}
    rclone_conf = os.path.join(p["state_dir"], "rclone.conf")
    try:
        items = list_remote_backups(dest, rclone_conf)
    except BackupStorageError as exc:
        return 400, {"ok": False, "code": exc.code, "error": exc.message}
    except Exception as exc:
        return 500, {"ok": False, "error": str(exc)}
    return 200, {"ok": True, "destination_id": dest_id, "items": items}


def prepare_download(
    dest_id: Optional[str],
    filename: Optional[str],
    paths: Optional[Dict[str, str]] = None,
) -> Tuple[int, Optional[str], Optional[str], Optional[Dict[str, object]]]:
    """Готовит временный файл архива для скачивания браузером.

    Возвращает `(status_code, file_path, download_filename, error_payload)`.
    Вызывающая сторона обязана удалить `file_path` после отправки ответа.
    """
    p = paths or default_paths()
    cfg = load_config(p["state_dir"])
    os.makedirs(p["tmp_dir"], exist_ok=True)

    if dest_id and filename:
        dest = _find_destination(cfg, dest_id)
        if not dest:
            return 404, None, None, {"ok": False, "error": "Хранилище не найдено"}
        if not BACKUP_NAME_RE.match(filename):
            return 400, None, None, {"ok": False, "error": "Некорректное имя файла"}
        fd, dst = tempfile.mkstemp(prefix="mst-dl-", suffix=".bak", dir=p["tmp_dir"])
        os.close(fd)
        rclone_conf = os.path.join(p["state_dir"], "rclone.conf")
        try:
            download_remote_backup(dest, filename, dst, rclone_conf)
            return 200, dst, filename, None
        except Exception as exc:
            try:
                os.unlink(dst)
            except OSError:
                pass
            return 400, None, None, {"ok": False, "error": str(exc)}

    # Иначе собираем свежую локальную копию в /tmp
    enc = cfg.get("encryption") or {}
    opts = BackupOptions(
        opt_root=p["opt_root"],
        tmp_dir=p["tmp_dir"],
        include_monitoring_data=bool(cfg.get("include_monitoring_data", False)),
        include_entware_etc=bool(cfg.get("include_entware_etc", True)),
        extra_paths=tuple(cfg.get("extra_paths") or ()),
        encrypt=bool(enc.get("enabled", False)),
        passphrase=str(enc.get("passphrase", "") or ""),
        project_version=_project_version(p["project_dir"]),
    )
    try:
        res = create_backup_archive(opts, output_dir=p["tmp_dir"])
        return 200, res.archive_path, res.filename, None
    except BackupArchiveError as exc:
        return 400, None, None, {"ok": False, "code": exc.code, "error": exc.message}
    except Exception as exc:
        return 500, None, None, {"ok": False, "error": str(exc)}


def _inspect_staged_file(
    staged_path: str,
    token: str,
    filename: str,
    passphrase: str,
    tmp_dir: str,
) -> Tuple[int, Dict[str, object]]:
    try:
        info = inspect_archive(staged_path, passphrase=passphrase, verify_hashes=True, tmp_dir=tmp_dir)
    except BackupArchiveError as exc:
        if exc.code in ("passphrase_required", "decrypt_failed"):
            # Оставляем staged-файл, чтобы пользователь мог ввести парольную фразу и повторить
            return 422, {
                "ok": False,
                "code": exc.code,
                "needs_passphrase": True,
                "token": token,
                "filename": filename,
                "error": exc.message,
            }
        try:
            os.unlink(staged_path)
        except OSError:
            pass
        return 400, {"ok": False, "code": exc.code, "error": exc.message}

    man = info["manifest"]
    missing = compute_missing_opkg_packages(info.get("opkg_packages") or [])
    return 200, {
        "ok": True,
        "token": token,
        "filename": filename,
        "encrypted": info["encrypted"],
        "archive_size": info["archive_size"],
        "archive_sha256": info["archive_sha256"],
        "created_at": man.get("created_at", ""),
        "hostname": man.get("hostname", ""),
        "project_version": man.get("project_version", ""),
        "total_files": man.get("total_files", 0),
        "total_bytes": man.get("total_bytes", 0),
        "sections": info["sections"],
        "opkg_packages_count": len(info.get("opkg_packages") or []),
        "missing_opkg_packages": missing,
    }


def stage_uploaded_archive(
    raw_bytes: bytes,
    filename: str,
    passphrase: str = "",
    paths: Optional[Dict[str, str]] = None,
) -> Tuple[int, Dict[str, object]]:
    p = paths or default_paths()
    if not raw_bytes:
        return 400, {"ok": False, "error": "Пустой файл архива"}
    sdir = _stage_dir(p["tmp_dir"])
    token = secrets.token_hex(16)
    ext = ".enc" if str(filename or "").endswith(".enc") else ".tar.gz"
    staged_path = os.path.join(sdir, f"{token}{ext}")
    with open(staged_path, "wb") as fh:
        fh.write(raw_bytes)
    os.chmod(staged_path, 0o600)

    pw = passphrase
    if not pw:
        cfg = load_config(p["state_dir"])
        pw = str((cfg.get("encryption") or {}).get("passphrase", "") or "")
    return _inspect_staged_file(staged_path, token, os.path.basename(filename or "uploaded.tar.gz"), pw, p["tmp_dir"])


def inspect_remote_archive(body: Dict[str, object], paths: Optional[Dict[str, str]] = None) -> Tuple[int, Dict[str, object]]:
    p = paths or default_paths()
    cfg = load_config(p["state_dir"])
    token = str(body.get("token", "") or "").strip()
    passphrase = str(body.get("passphrase", "") or "")
    if not passphrase:
        passphrase = str((cfg.get("encryption") or {}).get("passphrase", "") or "")

    sdir = _stage_dir(p["tmp_dir"])
    if token:
        if not STAGE_TOKEN_RE.match(token):
            return 400, {"ok": False, "error": "Некорректный токен"}
        staged = _locate_staged(sdir, token)
        if not staged:
            return 404, {"ok": False, "error": "Временный архив устарел, выберите копию заново"}
        return _inspect_staged_file(staged, token, str(body.get("filename", "backup")), passphrase, p["tmp_dir"])

    dest_id = str(body.get("destination_id", "") or "").strip()
    filename = str(body.get("filename", "") or "").strip()
    dest = _find_destination(cfg, dest_id)
    if not dest:
        return 404, {"ok": False, "error": "Хранилище не найдено"}
    if not BACKUP_NAME_RE.match(filename):
        return 400, {"ok": False, "error": "Некорректное имя файла"}

    token = secrets.token_hex(16)
    ext = ".enc" if filename.endswith(".enc") else ".tar.gz"
    staged_path = os.path.join(sdir, f"{token}{ext}")
    rclone_conf = os.path.join(p["state_dir"], "rclone.conf")
    try:
        download_remote_backup(dest, filename, staged_path, rclone_conf)
        os.chmod(staged_path, 0o600)
    except BackupStorageError as exc:
        return 400, {"ok": False, "code": exc.code, "error": exc.message}
    except Exception as exc:
        return 500, {"ok": False, "error": str(exc)}

    return _inspect_staged_file(staged_path, token, filename, passphrase, p["tmp_dir"])


def _locate_staged(sdir: str, token: str) -> Optional[str]:
    for ext in (".enc", ".tar.gz"):
        cand = os.path.join(sdir, f"{token}{ext}")
        if os.path.isfile(cand):
            return cand
    return None


def execute_restore(body: Dict[str, object], paths: Optional[Dict[str, str]] = None) -> Tuple[int, Dict[str, object]]:
    p = paths or default_paths()
    token = str(body.get("token", "") or "").strip()
    if not STAGE_TOKEN_RE.match(token):
        return 400, {"ok": False, "error": "Некорректный токен восстановления"}
    sdir = _stage_dir(p["tmp_dir"])
    staged = _locate_staged(sdir, token)
    if not staged:
        return 404, {"ok": False, "error": "Временный архив устарел, выберите копию заново"}

    cfg = load_config(p["state_dir"])
    passphrase = str(body.get("passphrase", "") or "")
    if not passphrase:
        passphrase = str((cfg.get("encryption") or {}).get("passphrase", "") or "")
    sections = body.get("sections")
    if sections is not None and not isinstance(sections, list):
        return 400, {"ok": False, "error": "Некорректный список разделов"}
    safety = bool(body.get("create_safety_backup", True))

    try:
        res = restore_backup_archive(
            staged,
            opt_root=p["opt_root"],
            tmp_dir=p["tmp_dir"],
            passphrase=passphrase,
            sections=sections,
            create_safety_backup=safety,
        )
    except BackupArchiveError as exc:
        return 400, {"ok": False, "code": exc.code, "error": exc.message}
    except Exception as exc:
        return 500, {"ok": False, "error": str(exc)}
    finally:
        try:
            os.unlink(staged)
        except OSError:
            pass

    return 200, res


def install_dep(body: Dict[str, object]) -> Tuple[int, Dict[str, object]]:
    pkg = str((body or {}).get("package", "") or "").strip()
    try:
        res = install_opkg_package(pkg)
    except BackupStorageError as exc:
        return 400, {"ok": False, "code": exc.code, "error": exc.message}
    except Exception as exc:
        return 500, {"ok": False, "error": str(exc)}
    return (200 if res.get("ok") else 500), res
