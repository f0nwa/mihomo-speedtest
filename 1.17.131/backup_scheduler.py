#!/usr/bin/env python3
"""Конфигурация, расписание cron, история запусков и интеграция уведомлений бэкапов."""

import copy
import fcntl
import json
import os
import re
import secrets
import shutil
import tempfile
import time
import urllib.request
from typing import Dict, List, Optional, Sequence, Tuple

from backup.backup_archive import (
    BackupArchiveError,
    BackupOptions,
    create_backup_archive,
)
from backup.backup_storage import (
    ALLOWED_DEST_TYPES,
    BackupStorageError,
    SAFE_ID_RE,
    upload_backup,
)


HISTORY_LIMIT = 50
CRON_FIELD_RE = re.compile(r"^[0-9*,/-]+$")
SECRET_SETTINGS_KEYS = ("pass", "secret_access_key", "raw_config")


def default_config() -> Dict[str, object]:
    return {
        "schedule": {
            "mode": "off",  # off | daily | weekly | custom
            "hour": 4,
            "minute": 0,
            "weekday": 0,  # 0 = воскресенье (cron)
            "cron": "0 4 * * *",
        },
        "include_monitoring_data": False,
        "include_entware_etc": True,
        "extra_paths": [],
        "encryption": {
            "enabled": False,
            "passphrase": "",
        },
        "notifications": {
            "enabled": True,
            "on_error": True,
            "on_success": False,
        },
        "destinations": [],
    }


def _atomic_write_json(path: str, payload: object, mode: int = 0o600) -> None:
    parent = os.path.dirname(os.path.abspath(path))
    os.makedirs(parent, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".mst-bak-json-", suffix=".tmp", dir=parent)
    try:
        os.chmod(tmp_path, mode)
        raw = json.dumps(payload, ensure_ascii=False, indent=2).encode("utf-8")
        with os.fdopen(fd, "wb") as fh:
            fh.write(raw)
            fh.flush()
        os.replace(tmp_path, path)
        os.chmod(path, mode)
    finally:
        if os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


def load_config(state_dir: str) -> Dict[str, object]:
    cfg_path = os.path.join(state_dir, "config.json")
    base = default_config()
    if not os.path.isfile(cfg_path):
        return base
    try:
        with open(cfg_path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        if not isinstance(data, dict):
            return base
    except Exception:
        return base

    for key in ("include_monitoring_data", "include_entware_etc"):
        if key in data:
            base[key] = bool(data[key])
    if isinstance(data.get("extra_paths"), list):
        base["extra_paths"] = [str(p).strip() for p in data["extra_paths"] if str(p).strip()]
    if isinstance(data.get("schedule"), dict):
        base["schedule"].update(data["schedule"])
    if isinstance(data.get("encryption"), dict):
        base["encryption"].update(data["encryption"])
    if isinstance(data.get("notifications"), dict):
        base["notifications"].update(data["notifications"])
    if isinstance(data.get("destinations"), list):
        base["destinations"] = [d for d in data["destinations"] if isinstance(d, dict)]
    return base


def mask_config_for_api(cfg: Dict[str, object]) -> Dict[str, object]:
    out = copy.deepcopy(cfg)
    enc = out.get("encryption")
    if isinstance(enc, dict):
        pw = str(enc.get("passphrase", "") or "")
        enc["passphrase_set"] = bool(pw)
        enc["passphrase"] = ""
    dests = out.get("destinations")
    if isinstance(dests, list):
        for d in dests:
            if not isinstance(d, dict):
                continue
            settings = d.get("settings")
            if isinstance(settings, dict):
                masked_flags = {}
                for sk in SECRET_SETTINGS_KEYS:
                    if sk in settings:
                        val = str(settings.get(sk, "") or "")
                        masked_flags[f"{sk}_set"] = bool(val)
                        settings[sk] = ""
                d["secrets_set"] = masked_flags
    return out


def build_cron_expression(schedule: Dict[str, object]) -> Optional[str]:
    mode = str(schedule.get("mode", "off") or "off").strip().lower()
    if mode == "off":
        return None
    if mode == "daily":
        h = max(0, min(23, int(schedule.get("hour", 4) or 0)))
        m = max(0, min(59, int(schedule.get("minute", 0) or 0)))
        return f"{m} {h} * * *"
    if mode == "weekly":
        h = max(0, min(23, int(schedule.get("hour", 4) or 0)))
        m = max(0, min(59, int(schedule.get("minute", 0) or 0)))
        wd = max(0, min(6, int(schedule.get("weekday", 0) or 0)))
        return f"{m} {h} * * {wd}"
    if mode == "custom":
        expr = " ".join(str(schedule.get("cron", "") or "").strip().split())
        parts = expr.split(" ")
        if len(parts) != 5 or not all(CRON_FIELD_RE.match(p) for p in parts):
            raise ValueError("Некорректное cron-выражение (ожидается 5 полей)")
        return expr
    raise ValueError(f"Неизвестный режим расписания: {mode}")


def sync_cron_job(
    schedule: Dict[str, object],
    *,
    cron_dir: str = "/opt/etc/cron.d",
    python_bin: str = "/opt/bin/python3",
    project_dir: str = "/opt/etc/mihomo-speedtest",
    job_name: str = "mihomo-speedtest-backup",
) -> Dict[str, object]:
    expr = build_cron_expression(schedule)
    cron_file = os.path.join(cron_dir, job_name)
    if expr is None:
        if os.path.exists(cron_file):
            try:
                os.unlink(cron_file)
            except OSError:
                pass
        return {"enabled": False, "cron": "", "path": cron_file}

    os.makedirs(cron_dir, exist_ok=True)
    line = (
        f"# Управляется Mihomo-Speedtest (Система -> Бэкапы)\n"
        f"{expr} root PYTHONPATH={project_dir} {python_bin} -m backup.backup_cli run --trigger cron >/dev/null 2>&1\n"
    )
    fd, tmp_path = tempfile.mkstemp(prefix=".mst-cron-", suffix=".tmp", dir=cron_dir)
    try:
        os.chmod(tmp_path, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(line)
            fh.flush()
        os.replace(tmp_path, cron_file)
        os.chmod(cron_file, 0o600)
    finally:
        if os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
    return {"enabled": True, "cron": expr, "path": cron_file}


def save_config(
    state_dir: str,
    new_cfg: Dict[str, object],
    *,
    cron_dir: Optional[str] = None,
    project_dir: str = "/opt/etc/mihomo-speedtest",
) -> Dict[str, object]:
    current = load_config(state_dir)
    merged = copy.deepcopy(current)

    if "include_monitoring_data" in new_cfg:
        merged["include_monitoring_data"] = bool(new_cfg["include_monitoring_data"])
    if "include_entware_etc" in new_cfg:
        merged["include_entware_etc"] = bool(new_cfg["include_entware_etc"])
    if "extra_paths" in new_cfg and isinstance(new_cfg["extra_paths"], list):
        merged["extra_paths"] = [str(p).strip() for p in new_cfg["extra_paths"] if str(p).strip()][:50]

    if isinstance(new_cfg.get("schedule"), dict):
        sch = merged["schedule"]
        for k in ("mode", "hour", "minute", "weekday", "cron"):
            if k in new_cfg["schedule"]:
                sch[k] = new_cfg["schedule"][k]
        # Проверяем валидность расписания до записи
        build_cron_expression(sch)

    if isinstance(new_cfg.get("encryption"), dict):
        enc_in = new_cfg["encryption"]
        enc = merged["encryption"]
        if "enabled" in enc_in:
            enc["enabled"] = bool(enc_in["enabled"])
        if enc_in.get("clear_passphrase"):
            enc["passphrase"] = ""
        elif "passphrase" in enc_in and str(enc_in["passphrase"]):
            enc["passphrase"] = str(enc_in["passphrase"])

    if isinstance(new_cfg.get("notifications"), dict):
        ntf_in = new_cfg["notifications"]
        ntf = merged["notifications"]
        for k in ("enabled", "on_error", "on_success"):
            if k in ntf_in:
                ntf[k] = bool(ntf_in[k])

    if "destinations" in new_cfg and isinstance(new_cfg["destinations"], list):
        old_by_id = {str(d.get("id", "")): d for d in current.get("destinations", []) if isinstance(d, dict)}
        cleaned_dests = []
        seen_ids = set()
        for raw_d in new_cfg["destinations"]:
            if not isinstance(raw_d, dict):
                continue
            did = str(raw_d.get("id", "") or "").strip()
            if not did:
                did = "dest-" + secrets.token_hex(4)
            if not SAFE_ID_RE.match(did):
                raise ValueError(f"Некорректный идентификатор назначения: {did}")
            if did in seen_ids:
                continue
            seen_ids.add(did)
            dtype = str(raw_d.get("type", "") or "").strip().lower()
            if dtype not in ALLOWED_DEST_TYPES:
                raise ValueError(f"Неподдерживаемый тип хранилища: {dtype}")
            keep = max(0, min(365, int(raw_d.get("keep_last", 7) or 0)))
            in_settings = raw_d.get("settings") if isinstance(raw_d.get("settings"), dict) else {}
            prev_settings = (old_by_id.get(did) or {}).get("settings") or {}
            merged_settings = {}
            for k, v in in_settings.items():
                if k in SECRET_SETTINGS_KEYS and not str(v or "") and k in prev_settings:
                    merged_settings[k] = prev_settings[k]
                else:
                    merged_settings[k] = str(v or "").strip() if k != "raw_config" else str(v or "")
            # Сохраняем прежние секреты, если их вообще не прислали в payload
            for sk in SECRET_SETTINGS_KEYS:
                if sk not in merged_settings and sk in prev_settings:
                    merged_settings[sk] = prev_settings[sk]

            cleaned_dests.append(
                {
                    "id": did,
                    "name": str(raw_d.get("name", "") or did).strip()[:64],
                    "type": dtype,
                    "enabled": bool(raw_d.get("enabled", True)),
                    "keep_last": keep,
                    "remote_path": str(raw_d.get("remote_path", "") or "").strip().strip("/"),
                    "settings": merged_settings,
                }
            )
        merged["destinations"] = cleaned_dests

    _atomic_write_json(os.path.join(state_dir, "config.json"), merged, mode=0o600)
    if cron_dir is not None:
        sync_cron_job(merged["schedule"], cron_dir=cron_dir, project_dir=project_dir)
    return merged


def load_history(state_dir: str) -> List[Dict[str, object]]:
    path = os.path.join(state_dir, "history.json")
    if not os.path.isfile(path):
        return []
    try:
        with open(path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        return data if isinstance(data, list) else []
    except Exception:
        return []


def append_history(state_dir: str, entry: Dict[str, object]) -> List[Dict[str, object]]:
    items = load_history(state_dir)
    items.insert(0, entry)
    items = items[:HISTORY_LIMIT]
    _atomic_write_json(os.path.join(state_dir, "history.json"), items, mode=0o600)
    return items


def _send_notification(
    title: str,
    body: str,
    *,
    notifications_json_path: Optional[str] = None,
    opener=urllib.request.urlopen,
) -> bool:
    """Отправляет уведомление через уже настроенные каналы Telegram/Webhook из мониторинга."""
    if not notifications_json_path or not os.path.isfile(notifications_json_path):
        return False
    try:
        with open(notifications_json_path, "r", encoding="utf-8") as fh:
            cfg = json.load(fh)
    except Exception:
        return False
    if not isinstance(cfg, dict):
        return False

    sent_any = False
    tg = cfg.get("telegram") or {}
    if isinstance(tg, dict) and tg.get("enabled") and tg.get("bot_token") and tg.get("chat_id"):
        try:
            url = f"https://api.telegram.org/bot{tg['bot_token']}/sendMessage"
            data = json.dumps(
                {"chat_id": str(tg["chat_id"]), "text": f"{title}\n{body}"},
                ensure_ascii=False,
            ).encode("utf-8")
            req = urllib.request.Request(url, data=data, headers={"Content-Type": "application/json"}, method="POST")
            with opener(req, timeout=10) as resp:
                if 200 <= getattr(resp, "status", 200) < 300:
                    sent_any = True
        except Exception:
            pass

    wh = cfg.get("webhook") or {}
    if isinstance(wh, dict) and wh.get("enabled") and wh.get("url"):
        try:
            data = json.dumps({"title": title, "body": body, "source": "backup"}, ensure_ascii=False).encode("utf-8")
            req = urllib.request.Request(
                str(wh["url"]),
                data=data,
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with opener(req, timeout=10) as resp:
                if 200 <= getattr(resp, "status", 200) < 300:
                    sent_any = True
        except Exception:
            pass

    return sent_any


def run_backup_job(
    state_dir: str,
    *,
    opt_root: str = "/opt",
    tmp_dir: str = "/tmp",
    trigger: str = "manual",
    destination_ids: Optional[Sequence[str]] = None,
    project_version: str = "",
    rclone_bin: Optional[str] = None,
    openssl_bin: Optional[str] = None,
    notifications_json_path: Optional[str] = None,
    keep_local_path: Optional[str] = None,
    now_ts: Optional[int] = None,
) -> Dict[str, object]:
    """Выполняет сборку архива в `/tmp` и отправку на включённые назначения с ротацией."""
    os.makedirs(state_dir, exist_ok=True)
    lock_path = os.path.join(tmp_dir, "mst-backup.flock")
    os.makedirs(tmp_dir, exist_ok=True)
    lock_fd = open(lock_path, "a+")
    try:
        try:
            fcntl.flock(lock_fd.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            return {
                "ok": False,
                "status": "busy",
                "error": "Резервное копирование уже выполняется",
            }

        cfg = load_config(state_dir)
        ts = int(now_ts if now_ts is not None else time.time())
        enc = cfg.get("encryption") or {}
        enc_enabled = bool(enc.get("enabled", False))
        passphrase = str(enc.get("passphrase", "") or "")

        all_dests = [d for d in cfg.get("destinations", []) if isinstance(d, dict)]
        if destination_ids is not None:
            wanted = set(destination_ids)
            targets = [d for d in all_dests if d.get("id") in wanted]
        else:
            targets = [d for d in all_dests if d.get("enabled", True)]

        stage_dir = tempfile.mkdtemp(prefix="mst-backup-run-", dir=tmp_dir)
        try:
            opts = BackupOptions(
                opt_root=opt_root,
                tmp_dir=tmp_dir,
                include_monitoring_data=bool(cfg.get("include_monitoring_data", False)),
                include_entware_etc=bool(cfg.get("include_entware_etc", True)),
                extra_paths=tuple(cfg.get("extra_paths") or ()),
                encrypt=enc_enabled,
                passphrase=passphrase,
                project_version=project_version,
            )
            archive = create_backup_archive(
                opts,
                output_dir=stage_dir,
                openssl_bin=openssl_bin,
                now_ts=ts,
            )

            if keep_local_path:
                os.makedirs(os.path.dirname(os.path.abspath(keep_local_path)), exist_ok=True)
                shutil.copy2(archive.archive_path, keep_local_path)

            rclone_conf = os.path.join(state_dir, "rclone.conf")
            dest_results: List[Dict[str, object]] = []
            any_err = False

            for dest in targets:
                did = str(dest.get("id", ""))
                dname = str(dest.get("name", did))
                try:
                    res = upload_backup(
                        dest,
                        archive.archive_path,
                        rclone_conf,
                        rclone_bin=rclone_bin,
                    )
                    dest_results.append(
                        {
                            "id": did,
                            "name": dname,
                            "ok": True,
                            "pruned": res.get("pruned", []),
                        }
                    )
                except Exception as exc:
                    any_err = True
                    dest_results.append(
                        {
                            "id": did,
                            "name": dname,
                            "ok": False,
                            "error": str(exc),
                        }
                    )

            status = "ok" if not any_err else ("partial" if any(r["ok"] for r in dest_results) else "error")
            entry: Dict[str, object] = {
                "ts": ts,
                "trigger": trigger,
                "status": status,
                "filename": archive.filename,
                "size_bytes": archive.size_bytes,
                "sha256": archive.sha256,
                "encrypted": archive.encrypted,
                "files_count": int(archive.manifest.get("total_files", 0)),
                "opkg_count": int(archive.manifest.get("opkg_packages_count", 0)),
                "destinations": dest_results,
            }
            append_history(state_dir, entry)

            ntf = cfg.get("notifications") or {}
            if ntf.get("enabled", True):
                if any_err and ntf.get("on_error", True):
                    failed_names = ", ".join(r["name"] for r in dest_results if not r["ok"])
                    _send_notification(
                        "Mihomo-Speedtest: ошибка резервного копирования",
                        f"Файл: {archive.filename}\nСбой отправки: {failed_names}",
                        notifications_json_path=notifications_json_path,
                    )
                elif not any_err and ntf.get("on_success", False):
                    ok_names = ", ".join(r["name"] for r in dest_results) or "локально"
                    _send_notification(
                        "Mihomo-Speedtest: резервная копия создана",
                        f"Файл: {archive.filename} ({archive.size_bytes} Б)\nХранилища: {ok_names}",
                        notifications_json_path=notifications_json_path,
                    )

            return {"ok": not any_err, **entry}
        except (BackupArchiveError, BackupStorageError, Exception) as exc:
            entry = {
                "ts": ts,
                "trigger": trigger,
                "status": "error",
                "error": str(exc),
                "destinations": [],
            }
            append_history(state_dir, entry)
            ntf = cfg.get("notifications") or {}
            if ntf.get("enabled", True) and ntf.get("on_error", True):
                _send_notification(
                    "Mihomo-Speedtest: ошибка резервного копирования",
                    str(exc),
                    notifications_json_path=notifications_json_path,
                )
            return {"ok": False, **entry}
        finally:
            shutil.rmtree(stage_dir, ignore_errors=True)
    finally:
        try:
            fcntl.flock(lock_fd.fileno(), fcntl.LOCK_UN)
        except OSError:
            pass
        lock_fd.close()
