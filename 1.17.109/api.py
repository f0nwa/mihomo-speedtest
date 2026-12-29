#!/usr/bin/env python3
"""Версионированный локальный API чтения состояния/истории и управления мониторингом.

Используется `web/stats_httpd.py` для маршрутов `/api/v1/monitoring/*`.
Ни одна функция этого модуля не обращается к API Mihomo: все чтения идут
из локальных файлов (`heartbeat.json`, `series_registry.json`, `MSTB` v1
блоки и агрегаты), поэтому N открытых вкладок браузера не создают нагрузку
на ядро Mihomo.
"""

import json
import os
import subprocess
import tempfile
import time
from typing import Any, Dict, List, Optional, Tuple

from monitoring.retention import RollupStore, SEC_PER_DAY
from monitoring.storage import BlockStore


API_VERSION = 1

PERIOD_SPEC: Dict[str, Tuple[int, str]] = {
    "1h": (3600, "raw"),
    "6h": (6 * 3600, "raw"),
    "24h": (24 * 3600, "raw"),
    "7d": (7 * SEC_PER_DAY, "5m"),
    "30d": (30 * SEC_PER_DAY, "1h"),
    "90d": (90 * SEC_PER_DAY, "1d"),
}

VALID_CONTROL_ACTIONS = ("start", "stop", "restart", "pause", "resume")


def default_paths() -> Dict[str, str]:
    base_dir = os.environ.get("DIR", "/opt/etc/mihomo-speedtest")
    init_default = "/opt/etc/init.d/S81speedtest-monitoring"
    if not os.path.isfile(init_default):
        fallback_init = os.path.join(base_dir, "monitoring_init.sh")
        if os.path.isfile(fallback_init):
            init_default = fallback_init
    tsv_default = os.path.join(base_dir, "services.default.tsv")
    if not os.path.isfile(tsv_default):
        alt_tsv = os.path.join(
            os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
            "config-tools",
            "services.default.tsv",
        )
        if os.path.isfile(alt_tsv):
            tsv_default = alt_tsv
    mihomo_dir = os.environ.get("MIHOMO_DIR", "/opt/etc/mihomo")
    return {
        "data_dir": os.environ.get("MONITORING_DATA_DIR", os.path.join(base_dir, "monitoring-data")),
        "runtime_dir": os.environ.get("MONITORING_RUNTIME_DIR", "/tmp/mihomo-speedtest-monitoring"),
        "init_script": os.environ.get("MONITORING_INIT", init_default),
        "env_path": os.environ.get("MONITORING_ENV", os.path.join(base_dir, "monitoring.env")),
        "services_tsv": os.environ.get("MONITORING_SERVICES_TSV", tsv_default),
        "config_yaml": os.environ.get("CONFIG", os.path.join(mihomo_dir, "config.yaml")),
    }


def _read_json_file(path: str) -> Optional[Any]:
    try:
        with open(path, "r", encoding="utf-8") as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return None


def _atomic_write_text(path: str, content: str) -> None:
    parent = os.path.dirname(os.path.abspath(path))
    os.makedirs(parent, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".mst-mon-", suffix=".tmp", dir=parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(content)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_path, path)
    finally:
        if os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


def _read_env_value(env_path: str, key: str, default: str = "") -> str:
    prefix = key + "="
    val = default
    try:
        with open(env_path, "r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                s = line.strip()
                if s.startswith(prefix):
                    val = s.split("=", 1)[1].strip().strip("'\"")
    except OSError:
        pass
    return val


def _set_env_values(env_path: str, updates: Dict[str, str]) -> None:
    """Атомарно обновляет указанные ключи в monitoring.env, сохраняя прочие строки."""
    lines: List[str] = []
    seen = set()
    try:
        with open(env_path, "r", encoding="utf-8", errors="replace") as fh:
            for raw in fh:
                line = raw.rstrip("\r\n")
                stripped = line.strip()
                replaced = False
                for k, v in updates.items():
                    if stripped.startswith(k + "="):
                        if k not in seen:
                            lines.append(f"{k}={v}")
                            seen.add(k)
                        replaced = True
                        break
                if not replaced:
                    lines.append(line)
    except OSError:
        pass
    for k, v in updates.items():
        if k not in seen:
            lines.append(f"{k}={v}")
    _atomic_write_text(env_path, "\n".join(lines) + "\n")


def is_monitoring_enabled(env_path: str) -> bool:
    """Читает MONITORING_ENABLE из monitoring.env (по умолчанию 0 - выключено)."""
    val = _read_env_value(env_path, "MONITORING_ENABLE", "0")
    return val == "1"


def set_monitoring_enabled(env_path: str, enabled: bool) -> None:
    """Атомарно обновляет MONITORING_ENABLE=1|0 в monitoring.env, сохраняя прочие строки."""
    _set_env_values(env_path, {"MONITORING_ENABLE": "1" if enabled else "0"})


def _pid_alive(pid: int) -> bool:
    if pid <= 1:
        return False
    try:
        os.kill(pid, 0)
        return True
    except PermissionError:
        return True
    except OSError:
        return False


def _read_pid_file(path: str) -> Optional[int]:
    try:
        with open(path, "r", encoding="utf-8") as fh:
            raw = fh.read().strip()
        return int(raw) if raw.isdigit() else None
    except OSError:
        return None


def read_worker_status(
    *,
    data_dir: str,
    runtime_dir: str,
    env_path: str,
    now_s: Optional[float] = None,
    heartbeat_timeout_s: float = 180.0,
) -> Dict[str, Any]:
    """Читает состояние воркера независимо от самого процесса воркера."""
    now_val = time.time() if now_s is None else float(now_s)
    enabled = is_monitoring_enabled(env_path)

    pid = _read_pid_file(os.path.join(runtime_dir, "worker.pid"))
    if pid is None:
        pid = _read_pid_file(os.path.join(runtime_dir, "worker.lock"))
    pid_running = pid is not None and _pid_alive(pid)

    hb = _read_json_file(os.path.join(runtime_dir, "heartbeat.json"))
    if not isinstance(hb, dict):
        hb = None

    hb_ts: Optional[float] = None
    if hb is not None:
        hb_ts_raw = hb.get("last_poll_ts") or hb.get("last_success_ts")
        if isinstance(hb_ts_raw, (int, float)):
            hb_ts = float(hb_ts_raw)
        try:
            mtime = os.path.getmtime(os.path.join(runtime_dir, "heartbeat.json"))
            if hb_ts is None or mtime > hb_ts:
                hb_ts = mtime
        except OSError:
            pass

    hb_age_s = None if hb_ts is None else max(0.0, round(now_val - hb_ts, 2))
    hb_pid = hb.get("pid") if hb is not None else None
    hb_matches_pid = (pid is None or not isinstance(hb_pid, int) or hb_pid == pid)
    worker_available = bool(
        pid_running and hb is not None and hb_matches_pid and bool(hb.get("running", False))
    )

    paused = bool(hb.get("paused", False)) if hb else False
    last_success_ts = hb.get("last_success_ts") if hb else None
    last_error = hb.get("last_error") if hb else None
    api_available = hb.get("api_available") if hb else None
    stale = bool(hb.get("stale", True)) if hb else True
    if hb_age_s is not None and hb_age_s > heartbeat_timeout_s:
        stale = True

    if not worker_available:
        state = "stopped"
    elif paused:
        state = "paused"
    elif api_available is False or (last_error and last_success_ts is None):
        state = "error"
    elif last_success_ts is None:
        state = "waiting_first_snapshot"
    elif stale:
        state = "stale"
    else:
        state = "ok"

    reg = _read_json_file(os.path.join(data_dir, "series_registry.json"))
    series_count = len(reg.get("series", {})) if isinstance(reg, dict) and isinstance(reg.get("series"), dict) else 0

    return {
        "api_version": API_VERSION,
        "enabled": enabled,
        "running": worker_available,
        "worker_available": worker_available,
        "pid": pid if pid_running else None,
        "state": state,
        "paused": paused,
        "pause_reason": hb.get("pause_reason") if hb else None,
        "api_available": api_available,
        "last_error": last_error,
        "last_poll_ts": hb.get("last_poll_ts") if hb else None,
        "last_success_ts": last_success_ts,
        "heartbeat_age_s": hb_age_s,
        "data_age_s": (max(0.0, round(now_val - last_success_ts, 2))
                       if isinstance(last_success_ts, (int, float)) else None),
        "memory_guard_active": bool(worker_available and hb.get("memory_guard_active")),
        "memory_consecutive_skips": hb.get("memory_consecutive_skips", 0) if hb else 0,
        "stale": stale,
        "series_count": series_count,
        "polls_total": hb.get("polls_total", 0) if hb else 0,
        "points_collected": hb.get("points_collected", 0) if hb else 0,
        "skipped_ticks": hb.get("skipped_ticks", 0) if hb else 0,
        "rss_kib": hb.get("rss_kib") if hb else None,
        "max_rss_kib": hb.get("max_rss_kib") if hb else None,
        "poll_interval_s": hb.get("poll_interval_s", 60) if hb else int(os.environ.get("MONITORING_POLL_INTERVAL", "60")),
        "flush_interval_s": hb.get("flush_interval_s", 1800) if hb else int(os.environ.get("MONITORING_FLUSH_INTERVAL", "1800")),
        "storage": hb.get("storage") if hb else None,
    }


def read_nodes(*, data_dir: str) -> Dict[str, Any]:
    """Возвращает список наблюдаемых нод из локального реестра без обхода Mihomo."""
    from monitoring.node_prefs import NodePrefsStore

    reg = _read_json_file(os.path.join(data_dir, "series_registry.json"))
    prefs_map = NodePrefsStore(data_dir).load_all() if os.path.isdir(data_dir) else {}
    now_s = int(time.time())
    items: List[Dict[str, Any]] = []
    if isinstance(reg, dict) and isinstance(reg.get("series"), dict):
        for entry in reg["series"].values():
            if not isinstance(entry, dict):
                continue
            prov = str(entry.get("provider_name", ""))
            nname = str(entry.get("node_name", ""))
            rec_id = f"{prov}:{nname}"
            pref = prefs_map.get(rec_id)
            items.append({
                "series_id": entry.get("series_id"),
                "record_id": rec_id,
                "provider_name": prov,
                "provider_kind": entry.get("provider_kind", ""),
                "node_name": nname,
                "node_type": entry.get("node_type", ""),
                "generation": entry.get("generation", 1),
                "last_seen_ts": entry.get("last_seen_ts"),
                "last_ok": entry.get("last_ok"),
                "last_delay_ms": entry.get("last_delay_ms"),
                "quality": entry.get("quality", "unknown"),
                "rating_score": entry.get("rating_score"),
                "rating_status": entry.get("rating_status", "insufficient_data"),
                "uptime_pct": entry.get("uptime_pct"),
                "degraded": bool(entry.get("degraded", False)),
                "favorite": bool(pref.favorite) if pref else False,
                "excluded": bool(pref.is_excluded_at(now_s)) if pref else False,
                "priority": int(pref.priority) if pref else 0,
                "tags": list(pref.tags) if pref else [],
                "note": str(pref.note) if pref else "",
            })
    items.sort(key=lambda x: (str(x.get("provider_name", "")), str(x.get("node_name", ""))))
    return {
        "api_version": API_VERSION,
        "count": len(items),
        "nodes": items,
    }


def read_node_prefs(*, data_dir: str) -> Dict[str, Any]:
    """Читает все пользовательские метаданные нод из node_prefs.json."""
    from monitoring.node_prefs import NodePrefsStore

    prefs = NodePrefsStore(data_dir).load_all() if os.path.isdir(data_dir) else {}
    return {
        "api_version": API_VERSION,
        "count": len(prefs),
        "prefs": {k: v.to_dict() for k, v in sorted(prefs.items())},
    }


def update_node_prefs(body: Dict[str, Any], *, data_dir: str) -> Tuple[int, Dict[str, Any]]:
    """Обновляет пользовательские метаданные ноды (избранное, исключение, заметка, метки, приоритет)."""
    from monitoring.node_prefs import NodePreference, NodePrefsStore

    rec_id = str(body.get("record_id") or "").strip()
    if not rec_id or len(rec_id) > 200:
        return 400, {"api_version": API_VERSION, "ok": False, "error": "Не указан record_id ноды"}

    store = NodePrefsStore(data_dir)
    existing = store.load_all().get(rec_id) or NodePreference(record_id=rec_id)

    if "favorite" in body:
        existing.favorite = bool(body["favorite"])
    if "excluded" in body:
        existing.excluded = bool(body["excluded"])
        if not existing.excluded:
            existing.exclude_until_s = None
    if "exclude_until_s" in body:
        u = body["exclude_until_s"]
        existing.exclude_until_s = None if u is None else int(u)
    if "priority" in body:
        try:
            existing.priority = max(-100, min(100, int(body["priority"])))
        except (TypeError, ValueError):
            return 400, {"api_version": API_VERSION, "ok": False, "error": "Некорректный приоритет"}
    if "note" in body:
        existing.note = str(body["note"] or "").strip()[:300]
    if "tags" in body and isinstance(body["tags"], list):
        existing.tags = sorted({str(t).strip()[:32] for t in body["tags"] if str(t).strip()})[:12]

    try:
        store.upsert(existing)
    except OSError as exc:
        return 503, {"api_version": API_VERSION, "ok": False, "error": str(exc)}

    return 200, {
        "api_version": API_VERSION,
        "ok": True,
        "pref": existing.to_dict(),
    }


def read_history(
    *,
    data_dir: str,
    runtime_dir: str,
    series_id: int,
    period: str = "24h",
    now_s: Optional[int] = None,
) -> Dict[str, Any]:
    """Читает историю ряда за выбранный период из локальных блоков/агрегатов."""
    if period not in PERIOD_SPEC:
        raise ValueError(f"Неподдерживаемый период: {period!r}")
    span_s, level = PERIOD_SPEC[period]
    end_ts = int(time.time()) if now_s is None else int(now_s)
    start_ts = max(0, end_ts - span_s)

    if level == "raw":
        raw_dir = os.path.join(data_dir, "raw")
        if os.path.isdir(raw_dir):
            store = BlockStore(raw_dir, tmp_dir=runtime_dir, min_free_bytes=0)
            pts = store.read_range(start_ts, end_ts, series_id=series_id, include_buffer=False)
        else:
            pts = []
        points = [
            {
                "ts": pt.ts_s,
                "delay_ms": pt.delay_ms,
                "ok": pt.ok,
                "verified": pt.verified,
            }
            for pt in pts
        ]
    else:
        rollup_dir = os.path.join(data_dir, "rollup")
        if os.path.isdir(rollup_dir):
            rstore = RollupStore(rollup_dir, tmp_dir=runtime_dir)
            buckets = rstore.read_buckets(level, start_ts, end_ts, series_id=series_id)
        else:
            buckets = []
        points = [
            {
                "ts": b.bucket_start_s,
                "step_s": b.step_s,
                "ok_count": b.ok_count,
                "fail_count": b.fail_count,
                "unknown_count": b.unknown_count,
                "min_ms": b.min_ms,
                "max_ms": b.max_ms,
                "mean_ms": round(b.mean_ms, 1) if b.mean_ms is not None else None,
                "p95_ms": round(b.p95_ms, 1) if b.p95_ms is not None else None,
                "p95_approx": True,
            }
            for b in buckets
        ]

    return {
        "api_version": API_VERSION,
        "series_id": series_id,
        "period": period,
        "source_level": level,
        "start_ts": start_ts,
        "end_ts": end_ts,
        "count": len(points),
        "points": points,
    }


def read_logs(*, runtime_dir: str) -> Dict[str, Any]:
    raw = _read_json_file(os.path.join(runtime_dir, "logs.json"))
    entries = raw if isinstance(raw, list) else []
    return {
        "api_version": API_VERSION,
        "count": len(entries),
        "logs": entries[-200:],
    }


def read_incidents(*, data_dir: str) -> Dict[str, Any]:
    """Читает сохранённые инциденты из локального каталога без обращения к Mihomo."""
    raw = _read_json_file(os.path.join(data_dir, "incidents", "incidents.json"))
    entries = raw if isinstance(raw, list) else []
    return {
        "api_version": API_VERSION,
        "count": len(entries),
        "incidents": entries,
    }


def read_services(
    *,
    data_dir: str,
    services_tsv: Optional[str] = None,
    config_yaml: Optional[str] = None,
) -> Dict[str, Any]:
    """Читает историю сервисов по адресам (компоновка B) без обращения к Mihomo."""
    raw = _read_json_file(os.path.join(data_dir, "services_state.json"))
    groups = raw if isinstance(raw, list) else []
    if services_tsv or config_yaml:
        from monitoring.services import load_service_icons

        icons = load_service_icons(services_tsv, config_yaml)
        enriched: List[Dict[str, Any]] = []
        for g in groups:
            if isinstance(g, dict):
                item = dict(g)
                gname = str(item.get("group") or "")
                if gname and not item.get("icon"):
                    item["icon"] = icons.get(gname, "")
                enriched.append(item)
        groups = enriched
    return {
        "api_version": API_VERSION,
        "count": len(groups),
        "groups": groups,
    }


def read_switches(*, data_dir: str) -> Dict[str, Any]:
    """Читает журнал намерений ручного переключения селекторов."""
    raw = _read_json_file(os.path.join(data_dir, "switch_intents.json"))
    items = raw if isinstance(raw, list) else []
    return {
        "api_version": API_VERSION,
        "count": len(items),
        "intents": items,
    }


def read_subscriptions(*, data_dir: str) -> Dict[str, Any]:
    """Читает сравнение подписок, квоты и архив без обращения к Mihomo."""
    raw = _read_json_file(os.path.join(data_dir, "subscriptions_state.json"))
    items = raw if isinstance(raw, list) else []
    return {
        "api_version": API_VERSION,
        "count": len(items),
        "subscriptions": items,
    }


def read_pool_strategy(*, env_path: str) -> Dict[str, Any]:
    """Возвращает текущую выбранную стратегию быстрого пула и список доступных."""
    from monitoring.pool_strategies import STRATEGIES, load_selected_strategy

    return {
        "api_version": API_VERSION,
        "selected": load_selected_strategy(env_path),
        "available": list(STRATEGIES),
        "legacy_availability_preserved": True,
    }


def read_service_targets(
    *,
    data_dir: str,
    services_tsv: Optional[str] = None,
    config_yaml: Optional[str] = None,
    runtime_dir: Optional[str] = None,
) -> Dict[str, Any]:
    """Возвращает эффективный список адресов, иконок, маршрутов и режимов проверки сервисов."""
    from monitoring.services import (
        load_effective_service_plan,
        load_service_icons,
        load_service_routes,
    )

    plan = load_effective_service_plan(services_tsv, data_dir, config_yaml=config_yaml)
    icons = load_service_icons(services_tsv, config_yaml)
    routes = load_service_routes(runtime_dir)
    out_groups: Dict[str, Dict[str, Any]] = {}
    for gname, gcfg in plan.items():
        bset = set(gcfg["builtin_urls"])
        rinfo = routes.get(gname) or {}
        out_groups[gname] = {
            "mode": gcfg["mode"],
            "icon": icons.get(gname, ""),
            "route_kind": rinfo.get("kind", ""),
            "route": rinfo.get("route", ""),
            "route_chain": list(rinfo.get("chain") or []),
            "targets": [
                {"label": lbl, "url": url, "builtin": url in bset}
                for lbl, url in gcfg["targets"]
            ],
            "disabled": list(gcfg["disabled_urls"]),
        }
    return {
        "api_version": API_VERSION,
        "count": len(out_groups),
        "groups": out_groups,
    }


def update_service_targets(
    body: Dict[str, Any],
    *,
    data_dir: str,
    services_tsv: Optional[str] = None,
    config_yaml: Optional[str] = None,
    runtime_dir: Optional[str] = None,
) -> Tuple[int, Dict[str, Any]]:
    """Применяет пользовательскую правку списка адресов или режима группы."""
    from monitoring.services import mutate_service_targets

    action = str(body.get("action") or "").strip()
    group_name = str(body.get("group") or "").strip()
    raw_url = str(body.get("url") or "").strip()
    label = str(body.get("label") or "").strip()
    mode = str(body.get("mode") or "").strip()
    try:
        mutate_service_targets(
            data_dir,
            tsv_path=services_tsv,
            action=action,
            group_name=group_name,
            raw_url=raw_url,
            label=label,
            mode=mode,
        )
    except ValueError as exc:
        return 400, {"api_version": API_VERSION, "ok": False, "error": str(exc)}
    except OSError as exc:
        return 503, {"api_version": API_VERSION, "ok": False, "error": str(exc)}
    res = read_service_targets(
        data_dir=data_dir,
        services_tsv=services_tsv,
        config_yaml=config_yaml,
        runtime_dir=runtime_dir,
    )
    res["ok"] = True
    return 200, res


def read_service_suggestions(
    *,
    data_dir: str,
    services_tsv: Optional[str] = None,
    config_yaml: Optional[str] = None,
) -> Dict[str, Any]:
    """Возвращает предложения адресов для добавления из config.yaml и справочника."""
    from monitoring.services import discover_service_suggestions

    groups = discover_service_suggestions(
        config_yaml=config_yaml,
        data_dir=data_dir,
        tsv_path=services_tsv,
    )
    return {
        "api_version": API_VERSION,
        "count": len(groups),
        "groups": groups,
    }


VALID_PROFILES = ("eco", "balanced", "intensive")


def _parse_env_bool(val: str) -> bool:
    return str(val or "").strip().lower() in ("1", "true", "yes", "on")


def read_monitoring_settings(*, env_path: str) -> Dict[str, Any]:
    """Читает профиль нагрузки, проверку DIRECT и стратегию быстрого пула из monitoring.env."""
    from monitoring.pool_strategies import STRATEGIES, load_selected_strategy
    from monitoring.scheduler import ProfileSpec
    from monitoring.worker import default_profile_for_host

    fallback_prof = default_profile_for_host()
    raw_prof = _read_env_value(env_path, "MONITORING_PROFILE", fallback_prof).lower()
    profile = raw_prof if raw_prof in VALID_PROFILES else fallback_prof
    check_direct = _parse_env_bool(_read_env_value(env_path, "MONITORING_CHECK_DIRECT", "0"))
    profiles_meta = []
    for pid, title in (("eco", "Эко"), ("balanced", "Сбалансированный"), ("intensive", "Интенсивный")):
        spec = ProfileSpec.preset(pid)
        profiles_meta.append({
            "id": pid,
            "label": title,
            "poll_s": int(spec.http_poll_s),
            "service_s": int(spec.service_s),
            "candidates": int(spec.candidates_per_outage),
        })
    return {
        "api_version": API_VERSION,
        "profile": profile,
        "profiles": profiles_meta,
        "check_direct": check_direct,
        "pool_strategy": load_selected_strategy(env_path),
        "pool_strategies": list(STRATEGIES),
    }


def update_monitoring_settings(body: Dict[str, Any], *, env_path: str) -> Tuple[int, Dict[str, Any]]:
    """Сохраняет профиль нагрузки, проверку DIRECT и/или стратегию быстрого пула в monitoring.env."""
    from monitoring.pool_strategies import STRATEGIES

    updates: Dict[str, str] = {}
    if "profile" in body and body["profile"] is not None:
        prof = str(body["profile"]).strip().lower()
        if prof not in VALID_PROFILES:
            return 400, {"api_version": API_VERSION, "ok": False, "error": f"Неизвестный профиль: {prof}"}
        updates["MONITORING_PROFILE"] = prof
    if "check_direct" in body and body["check_direct"] is not None:
        updates["MONITORING_CHECK_DIRECT"] = "1" if bool(body["check_direct"]) else "0"
    if "pool_strategy" in body and body["pool_strategy"] is not None:
        strat = str(body["pool_strategy"]).strip()
        if strat not in STRATEGIES:
            return 400, {"api_version": API_VERSION, "ok": False, "error": f"Неизвестная стратегия пула: {strat}"}
        updates["MONITORING_POOL_STRATEGY"] = strat
    if not updates:
        return 400, {"api_version": API_VERSION, "ok": False, "error": "Нет параметров для сохранения"}
    try:
        _set_env_values(env_path, updates)
    except OSError as exc:
        return 503, {"api_version": API_VERSION, "ok": False, "error": str(exc)}
    res = read_monitoring_settings(env_path=env_path)
    res["ok"] = True
    return 200, res


def find_group_alternatives(
    body: Dict[str, Any],
    *,
    data_dir: str,
    runtime_dir: str,
    env_path: str,
    services_tsv: Optional[str] = None,
    config_yaml: Optional[str] = None,
) -> Tuple[int, Dict[str, Any]]:
    """Строит ограниченную матрицу совместимости кандидатов для собственного Selector группы."""
    from monitoring.coordinator import JobCoordinator
    from monitoring.matrix import build_compatibility_matrix, resolve_selector_chain
    from monitoring.mihomo_client import ControllerConfig, ControllerError, MihomoClient, load_controller_config
    from monitoring.scheduler import ProfileSpec
    from monitoring.services import load_effective_service_plan, probe_proxy_delay, provider_by_node

    group_name = str(body.get("group") or "").strip()
    if not group_name:
        return 400, {"api_version": API_VERSION, "ok": False, "error": "Не указана группа"}

    raw_prof = _read_env_value(env_path, "MONITORING_PROFILE", "balanced").lower()
    prof_spec = ProfileSpec.preset(raw_prof if raw_prof in VALID_PROFILES else "balanced")
    req_limit = body.get("max_candidates")
    try:
        max_cands = int(req_limit) if req_limit is not None else int(prof_spec.candidates_per_outage)
    except (TypeError, ValueError):
        max_cands = int(prof_spec.candidates_per_outage)
    max_cands = max(1, min(15, max_cands))

    plan = load_effective_service_plan(services_tsv, data_dir, config_yaml=config_yaml)
    gcfg = plan.get(group_name) or {}
    targets = gcfg.get("targets") or []
    urls = [u for _, u in targets]
    if not urls:
        return 400, {"api_version": API_VERSION, "ok": False, "error": f"У группы «{group_name}» нет адресов для проверки"}

    cfg_path = config_yaml or os.path.join(os.environ.get("MIHOMO_DIR", "/opt/etc/mihomo"), "config.yaml")
    ctrl_cfg = load_controller_config(cfg_path) if os.path.isfile(cfg_path) else ControllerConfig()

    try:
        client = MihomoClient(ctrl_cfg)
        proxies_resp = client.get_proxies()
    except ControllerError as exc:
        return 503, {"api_version": API_VERSION, "ok": False, "error": f"Контроллер Mihomo недоступен: {exc}"}
    proxies_map = proxies_resp.get("proxies") if isinstance(proxies_resp, dict) else {}
    if not isinstance(proxies_map, dict):
        return 503, {"api_version": API_VERSION, "ok": False, "error": "Некорректный ответ /proxies"}

    chain_res = resolve_selector_chain(proxies_map, group_name, allow_direct=False)
    if not chain_res.eligible:
        return 409, {
            "api_version": API_VERSION,
            "ok": False,
            "error": f"Группа «{group_name}» недоступна для ручного переключения ({chain_res.reason})",
            "reason": chain_res.reason,
        }

    # Кандидаты: сначала альтернативы (не текущий now), приоритет живым нодам
    def _cand_rank(name: str) -> Tuple[int, int, str]:
        is_curr = 1 if name == chain_res.current_now else 0
        p = proxies_map.get(name) if isinstance(proxies_map.get(name), dict) else {}
        alive_rank = 0 if p.get("alive", True) else 1
        return (is_curr, alive_rank, name)

    candidates = sorted(chain_res.allowed_candidates, key=_cand_rank)

    coord = JobCoordinator(runtime_dir)
    acq = coord.acquire("manual_diag")
    if not acq.acquired or acq.lease is None:
        return 409, {
            "api_version": API_VERSION,
            "ok": False,
            "error": f"Роутер сейчас занят задачей {acq.blocked_by or acq.reason}, повторите чуть позже",
        }

    try:
        owners: Optional[Dict[str, Optional[str]]] = None

        def _probe(cand: str, url: str) -> Tuple[str, Optional[int]]:
            nonlocal owners
            provider = None
            if cand not in proxies_map:
                # Не запрашиваем все подписки, пока в лимит не попала нода провайдера.
                if owners is None:
                    try:
                        owners = provider_by_node(client.get_all_providers())
                    except ControllerError:
                        owners = {}
                provider = owners.get(cand)
                if not provider:
                    return "unknown", None
            ok, delay_ms = probe_proxy_delay(ctrl_cfg, cand, url, provider=provider, timeout_ms=3500)
            if ok is None:
                return "unknown", None
            return ("ok" if ok else "fail"), delay_ms

        mat = build_compatibility_matrix(
            group_name=group_name,
            urls=urls,
            candidates=candidates,
            probe_fn=_probe,
            max_candidates=max_cands,
            budget_s=15.0,
            cancel_fn=lambda: coord.is_cancelled(acq.lease.job_id),
        )
    finally:
        coord.release(acq.lease.job_id)

    can_verify_prev = bool(chain_res.current_now and chain_res.current_now.upper() not in ("DIRECT", "REJECT"))
    return 200, {
        "api_version": API_VERSION,
        "ok": True,
        "group": mat.group,
        "current_now": chain_res.current_now,
        "leaf_node": chain_res.leaf_node,
        "chain": list(chain_res.chain),
        "can_verify_previous": can_verify_prev,
        "urls": list(mat.urls),
        "checked_candidates": mat.checked_candidates,
        "total_candidates": mat.total_candidates,
        "truncated_reason": mat.truncated_reason,
        "elapsed_s": mat.elapsed_s,
        "rows": [
            {
                "candidate": r.candidate,
                "status": r.status,
                "ok_count": r.ok_count,
                "fail_count": r.fail_count,
                "unknown_count": r.unknown_count,
                "avg_delay_ms": r.avg_delay_ms,
                "cells": [
                    {"url": c.url, "status": c.status, "delay_ms": c.delay_ms}
                    for c in r.cells
                ],
            }
            for r in mat.rows
        ],
    }


def read_notifications(*, data_dir: str) -> Dict[str, Any]:
    """Возвращает публичные настройки уведомлений (без секретов) и внутреннюю ленту."""
    from monitoring.notifications import load_notification_inbox, public_notification_config

    return {
        "api_version": API_VERSION,
        "config": public_notification_config(data_dir),
        "inbox": load_notification_inbox(data_dir),
    }


def update_notifications(body: Dict[str, Any], *, data_dir: str) -> Tuple[int, Dict[str, Any]]:
    """Сохраняет настройки тихих часов, Telegram и Webhook без раскрытия секретов."""
    from monitoring.notifications import (
        QuietHours,
        TelegramConfig,
        WebhookConfig,
        load_notification_config,
        public_notification_config,
        save_notification_config,
    )

    cur_qh, cur_tg, cur_wh = load_notification_config(data_dir)

    qh_in = body.get("quiet_hours") if isinstance(body.get("quiet_hours"), dict) else {}
    new_qh = QuietHours(
        enabled=bool(qh_in.get("enabled", cur_qh.enabled)),
        start_hour=int(qh_in.get("start_hour", cur_qh.start_hour)) % 24,
        end_hour=int(qh_in.get("end_hour", cur_qh.end_hour)) % 24,
    )

    tg_in = body.get("telegram") if isinstance(body.get("telegram"), dict) else {}
    new_token = cur_tg.bot_token
    if tg_in.get("clear_token"):
        new_token = ""
    elif isinstance(tg_in.get("bot_token"), str) and tg_in["bot_token"].strip():
        new_token = tg_in["bot_token"].strip()
    new_tg = TelegramConfig(
        enabled=bool(tg_in.get("enabled", cur_tg.enabled)),
        bot_token=new_token,
        chat_id=str(tg_in.get("chat_id", cur_tg.chat_id)).strip(),
    )

    wh_in = body.get("webhook") if isinstance(body.get("webhook"), dict) else {}
    new_url = cur_wh.url
    if wh_in.get("clear_url"):
        new_url = ""
    elif isinstance(wh_in.get("url"), str) and wh_in["url"].strip():
        u = wh_in["url"].strip()
        if not (u.startswith("http://") or u.startswith("https://")):
            return 400, {"api_version": API_VERSION, "ok": False, "error": "Webhook URL должен начинаться с http:// или https://"}
        new_url = u
    new_sec = cur_wh.secret_header
    if wh_in.get("clear_secret"):
        new_sec = ""
    elif isinstance(wh_in.get("secret_header"), str) and wh_in["secret_header"].strip():
        new_sec = wh_in["secret_header"].strip()
    new_wh = WebhookConfig(
        enabled=bool(wh_in.get("enabled", cur_wh.enabled)),
        url=new_url,
        secret_header=new_sec,
    )

    try:
        save_notification_config(data_dir, quiet_hours=new_qh, telegram=new_tg, webhook=new_wh)
    except OSError as exc:
        return 503, {"api_version": API_VERSION, "ok": False, "error": str(exc)}

    return 200, {
        "api_version": API_VERSION,
        "ok": True,
        "config": public_notification_config(data_dir),
    }


def send_test_notification(body: Dict[str, Any], *, data_dir: str) -> Tuple[int, Dict[str, Any]]:
    """Отправляет тестовое уведомление ТОЛЬКО при явном действии пользователя."""
    from monitoring.notifications import ExternalNotifier, load_notification_config

    channel = str(body.get("channel") or "").strip().lower()
    explicit = body.get("explicit_action") is True
    if channel not in ("telegram", "webhook"):
        return 400, {"api_version": API_VERSION, "ok": False, "error": "Укажите канал telegram или webhook"}
    _, tg, wh = load_notification_config(data_dir)
    notifier = ExternalNotifier(telegram=tg, webhook=wh)
    res = notifier.send_test(channel, explicit_action=explicit)
    code = 200 if res.ok else 400
    return code, {
        "api_version": API_VERSION,
        "ok": res.ok,
        "sent": res.sent,
        "channel": res.channel,
        "reason": res.reason,
    }


def read_custom_monitors(*, data_dir: str) -> Dict[str, Any]:
    """Возвращает сохранённые пользовательские мониторы."""
    from monitoring.custom_monitors import CustomMonitorStore

    mons = CustomMonitorStore(data_dir).load_all() if os.path.isdir(data_dir) else []
    return {
        "api_version": API_VERSION,
        "count": len(mons),
        "monitors": [m.to_dict() for m in mons],
    }


def mutate_custom_monitors(body: Dict[str, Any], *, data_dir: str) -> Tuple[int, Dict[str, Any]]:
    """Импорт, удаление или разовая проверка пользовательских мониторов."""
    from monitoring.custom_monitors import CustomMonitorStore, run_monitor_probe

    action = str(body.get("action") or "").strip().lower()
    store = CustomMonitorStore(data_dir)

    if action == "import":
        text = str(body.get("text") or "")
        replace = bool(body.get("replace", False))
        ok, errors, final_list = store.import_text(
            text,
            default_route="router_local",
            allow_local_targets=False,
            allow_direct=False,
            replace=replace,
        )
        if not ok:
            return 400, {
                "api_version": API_VERSION,
                "ok": False,
                "error": "; ".join(f"строка {ln}: {msg}" for ln, msg in errors[:5]),
                "errors": [{"line": ln, "message": msg} for ln, msg in errors],
            }
        return 200, {
            "api_version": API_VERSION,
            "ok": True,
            "count": len(final_list),
            "monitors": [m.to_dict() for m in final_list],
        }

    if action == "delete":
        mid = str(body.get("id") or "").strip()
        cur = store.load_all()
        nxt = [m for m in cur if m.monitor_id != mid]
        store.save_all(nxt)
        return 200, {
            "api_version": API_VERSION,
            "ok": True,
            "count": len(nxt),
            "monitors": [m.to_dict() for m in nxt],
        }

    if action == "run":
        mid = str(body.get("id") or "").strip()
        mon = next((m for m in store.load_all() if m.monitor_id == mid), None)
        if mon is None:
            return 404, {"api_version": API_VERSION, "ok": False, "error": "Монитор не найден"}
        res = run_monitor_probe(mon)
        return 200, {
            "api_version": API_VERSION,
            "ok": True,
            "result": {
                "monitor_id": res.monitor_id,
                "status": res.status,
                "delay_ms": res.delay_ms,
                "probe_location": res.probe_location,
                "detail": res.detail,
            },
        }

    return 400, {"api_version": API_VERSION, "ok": False, "error": f"Неизвестное действие: {action}"}


def execute_local_tool(body: Dict[str, Any]) -> Tuple[int, Dict[str, Any]]:
    """Запускает локальный сетевой инструмент (ping/dns/tcp/tls/http/traceroute)."""
    from monitoring.tools_report import run_local_tool

    tool = str(body.get("tool") or "").strip().lower()
    target = str(body.get("target") or "").strip()
    if not tool or not target:
        return 400, {"api_version": API_VERSION, "ok": False, "error": "Укажите инструмент и цель"}
    res = run_local_tool(tool, target, timeout_s=8.0)
    return 200, {
        "api_version": API_VERSION,
        "ok": res.status == "ok",
        "result": res.to_dict(),
    }


def read_diagnostic_report(
    *,
    data_dir: str,
    runtime_dir: str,
    env_path: str,
    config_yaml: Optional[str] = None,
) -> Dict[str, Any]:
    """Собирает комплексный диагностический отчёт с полным удалением секретов."""
    from monitoring.mihomo_client import load_controller_config
    from monitoring.notifications import load_notification_config
    from monitoring.tools_report import build_diagnostic_report

    secrets: List[str] = []
    try:
        _, tg, wh = load_notification_config(data_dir)
        for s in (tg.bot_token, wh.url, wh.secret_header):
            if s:
                secrets.append(s)
    except Exception:
        pass
    try:
        if config_yaml and os.path.isfile(config_yaml):
            cfg = load_controller_config(config_yaml)
            if cfg.secret:
                secrets.append(cfg.secret)
    except Exception:
        pass

    return build_diagnostic_report(
        worker_status=read_worker_status(data_dir=data_dir, runtime_dir=runtime_dir, env_path=env_path),
        subscriptions=read_subscriptions(data_dir=data_dir)["subscriptions"],
        services=read_services(data_dir=data_dir)["groups"],
        incidents=read_incidents(data_dir=data_dir)["incidents"],
        known_secrets=secrets,
    )


def read_summary(
    *,
    data_dir: str,
    runtime_dir: str,
    env_path: str,
    services_tsv: Optional[str] = None,
    config_yaml: Optional[str] = None,
) -> Dict[str, Any]:
    """Возвращает сводку для раздела /monitoring за один HTTP-запрос."""
    suggs = read_service_suggestions(
        data_dir=data_dir,
        services_tsv=services_tsv,
        config_yaml=config_yaml,
    )["groups"]
    suggs_count = sum(len(g.get("suggestions") or []) for g in suggs)
    radar_state = read_radar(
        data_dir=data_dir,
        runtime_dir=runtime_dir,
        services_tsv=services_tsv,
        config_yaml=config_yaml,
    )
    radar_new_domains = [
        str(f.get("base_domain") or "")
        for f in radar_state.get("findings", [])
        if isinstance(f, dict) and f.get("verdict") in ("group_ok", "node_ok") and f.get("base_domain")
    ][:5]
    return {
        "api_version": API_VERSION,
        "status": read_worker_status(
            data_dir=data_dir,
            runtime_dir=runtime_dir,
            env_path=env_path,
        ),
        "nodes": read_nodes(data_dir=data_dir)["nodes"],
        "services": read_services(
            data_dir=data_dir,
            services_tsv=services_tsv,
            config_yaml=config_yaml,
        )["groups"],
        "service_targets": read_service_targets(
            data_dir=data_dir,
            services_tsv=services_tsv,
            config_yaml=config_yaml,
            runtime_dir=runtime_dir,
        )["groups"],
        "service_suggestions_count": suggs_count,
        "radar_enabled": bool(radar_state.get("enabled", False)),
        "radar_new_count": int(radar_state.get("new_count", 0)),
        "radar_new_domains": radar_new_domains,
        "radar_auto_bypass_count": int((radar_state.get("auto_bypass") or {}).get("active_count", 0)),
        "settings": read_monitoring_settings(env_path=env_path),
        "subscriptions": read_subscriptions(data_dir=data_dir)["subscriptions"],
        "switches": read_switches(data_dir=data_dir)["intents"],
        "incidents": read_incidents(data_dir=data_dir)["incidents"],
        "logs": read_logs(runtime_dir=runtime_dir)["logs"],
    }


def read_group_options(
    group_name: str,
    *,
    data_dir: str,
    config_yaml: Optional[str] = None,
) -> Tuple[int, Dict[str, Any]]:
    """Читает доступные варианты переключения Selector-группы из локального API Mihomo."""
    from monitoring.matrix import resolve_selector_chain
    from monitoring.mihomo_client import ControllerConfig, load_controller_config
    from monitoring.services import resolve_group_route_chain
    from monitoring.switcher import make_mihomo_selector_transport

    gname = str(group_name or "").strip()
    if not gname:
        return 400, {"api_version": API_VERSION, "error": "group_required"}

    cfg_path = config_yaml or os.path.join(os.environ.get("MIHOMO_DIR", "/opt/etc/mihomo"), "config.yaml")
    ctrl_cfg = load_controller_config(cfg_path) if os.path.isfile(cfg_path) else ControllerConfig()
    get_px, _put = make_mihomo_selector_transport(ctrl_cfg)
    try:
        proxies = get_px()
    except OSError as exc:
        return 503, {"api_version": API_VERSION, "error": f"Контроллер Mihomo недоступен: {exc}"}

    res = resolve_selector_chain(proxies, gname, allow_direct=True, allow_reject=True)
    if not res.eligible:
        return 409, {
            "api_version": API_VERSION,
            "eligible": False,
            "reason": res.reason,
            "group": gname,
            "current_now": res.current_now,
            "chain": list(res.chain),
        }

    # Обогащаем ноды последним статусом, провайдером и пингом из локального реестра
    reg = _read_json_file(os.path.join(data_dir, "series_registry.json"))
    by_name: Dict[str, Dict[str, Any]] = {}
    if isinstance(reg, dict) and isinstance(reg.get("series"), dict):
        for entry in reg["series"].values():
            if not isinstance(entry, dict):
                continue
            n = str(entry.get("node_name") or "")
            if n and (n not in by_name or entry.get("last_ok") is True):
                by_name[n] = entry

    group_types = {"Selector", "URLTest", "Fallback", "LoadBalance", "Relay"}
    special: List[Dict[str, Any]] = []
    groups: List[Dict[str, Any]] = []
    nodes: List[Dict[str, Any]] = []

    for cand in res.allowed_candidates:
        up = cand.upper()
        if up in ("DIRECT", "REJECT", "REJECT-DROP"):
            special.append({
                "name": cand,
                "kind": "special",
                "sub": "Напрямую без прокси" if up == "DIRECT" else "Блокировать трафик группы",
            })
            continue
        pobj = proxies.get(cand) if isinstance(proxies.get(cand), dict) else {}
        ptype = str(pobj.get("type") or "")
        if ptype in group_types:
            leaf, non_proxy, sub_chain = resolve_group_route_chain(proxies, cand)
            now_leaf = leaf or non_proxy or str(pobj.get("now") or "")
            groups.append({
                "name": cand,
                "kind": "group",
                "type": ptype,
                "now": now_leaf,
                "chain": sub_chain,
            })
            continue
        rentry = by_name.get(cand) or {}
        ok_val = rentry.get("last_ok")
        if ok_val is None and isinstance(pobj.get("alive"), bool):
            ok_val = pobj.get("alive")
        delay_val = rentry.get("last_delay_ms")
        nodes.append({
            "name": cand,
            "kind": "node",
            "type": str(rentry.get("node_type") or ptype),
            "provider": str(rentry.get("provider_name") or ""),
            "ok": ok_val if isinstance(ok_val, bool) else None,
            "delay_ms": delay_val if isinstance(delay_val, (int, float)) and delay_val > 0 else None,
        })

    return 200, {
        "api_version": API_VERSION,
        "eligible": True,
        "reason": "ok",
        "group": gname,
        "current_now": res.current_now,
        "chain": list(res.chain),
        "special": special,
        "groups": groups,
        "nodes": nodes,
    }


def _update_cached_service_route(
    runtime_dir: Optional[str],
    group_name: str,
    proxies: Dict[str, Any],
) -> None:
    """Сразу обновляет запись маршрута группы в runtime_dir/service_routes.json."""
    if not runtime_dir or not group_name or not isinstance(proxies, dict):
        return
    try:
        from monitoring.services import load_service_routes, resolve_group_route_chain, save_service_routes

        routes = load_service_routes(runtime_dir)
        leaf, non_proxy, chain = resolve_group_route_chain(proxies, group_name)
        if leaf:
            routes[group_name] = {"kind": "proxy", "route": leaf, "chain": chain}
        elif non_proxy in ("REJECT", "REJECT-DROP"):
            routes[group_name] = {"kind": "reject", "route": non_proxy, "chain": chain}
        elif non_proxy:
            routes[group_name] = {"kind": "direct", "route": non_proxy, "chain": chain}
        save_service_routes(runtime_dir, routes)
    except OSError:
        pass


def _prune_radar_findings_for_group(runtime_dir: Optional[str], group_name: str) -> None:
    """Убирает устаревшие находки радара для группы, переключённой с DIRECT на прокси."""
    if not runtime_dir or not group_name:
        return
    try:
        from monitoring.radar import load_radar_findings, save_radar_findings

        snap = load_radar_findings(runtime_dir)
        old_findings = [f for f in (snap.get("findings") or []) if isinstance(f, dict)]
        kept = [f for f in old_findings if str(f.get("source_group") or "") != group_name]
        if len(kept) == len(old_findings):
            return
        snap["findings"] = kept
        snap["new_count"] = sum(1 for f in kept if f.get("verdict") in ("group_ok", "node_ok"))
        save_radar_findings(runtime_dir, snap)
    except OSError:
        pass


def execute_manual_switch(
    body: Dict[str, Any],
    *,
    data_dir: str,
    runtime_dir: Optional[str] = None,
    config_yaml: Optional[str] = None,
) -> Tuple[int, Dict[str, Any]]:
    """Выполняет явное ручное переключение собственного Selector через локальный API Mihomo."""
    from monitoring.mihomo_client import ControllerConfig, load_controller_config
    from monitoring.switcher import SafeSelectorSwitcher, make_mihomo_selector_transport

    group = body.get("group")
    target_node = body.get("target_node")
    duration_mode = str(body.get("duration_mode") or "manual")
    explicit_confirm = body.get("explicit_confirm") is True
    can_verify_prev = body.get("can_verify_previous") is True

    if not isinstance(group, str) or not group or not isinstance(target_node, str) or not target_node:
        return 400, {"api_version": API_VERSION, "error": "invalid_request"}

    cfg_path = config_yaml or os.path.join(os.environ.get("MIHOMO_DIR", "/opt/etc/mihomo"), "config.yaml")
    ctrl_cfg = load_controller_config(cfg_path) if os.path.isfile(cfg_path) else ControllerConfig()
    get_px, put_sel = make_mihomo_selector_transport(ctrl_cfg)
    switcher = SafeSelectorSwitcher(
        data_dir,
        get_proxies_fn=get_px,
        put_selector_fn=put_sel,
        allow_direct=True,
        allow_reject=True,
    )
    try:
        out = switcher.switch(
            group_name=group,
            target_node=target_node,
            duration_mode=duration_mode,
            explicit_confirm=explicit_confirm,
            can_verify_previous=can_verify_prev,
        )
        if out.ok and runtime_dir:
            _update_cached_service_route(runtime_dir, group, get_px())
            if target_node.upper() not in ("DIRECT", "REJECT", "REJECT-DROP"):
                _prune_radar_findings_for_group(runtime_dir, group)
    except OSError as exc:
        return 503, {"api_version": API_VERSION, "ok": False, "error": str(exc)}

    code = 200 if out.ok else 409
    return code, {
        "api_version": API_VERSION,
        "ok": out.ok,
        "reason": out.reason,
        "intent": out.intent.to_dict() if out.intent else None,
    }


def execute_manual_revert(
    body: Dict[str, Any],
    *,
    data_dir: str,
    runtime_dir: Optional[str] = None,
    config_yaml: Optional[str] = None,
) -> Tuple[int, Dict[str, Any]]:
    """Выполняет безопасный возврат прежнего выбора Selector по intent_id."""
    from monitoring.mihomo_client import ControllerConfig, load_controller_config
    from monitoring.switcher import SafeSelectorSwitcher, make_mihomo_selector_transport

    intent_id = body.get("intent_id")
    force = body.get("force") is True
    if not isinstance(intent_id, str) or not intent_id:
        return 400, {"api_version": API_VERSION, "error": "invalid_request"}

    cfg_path = config_yaml or os.path.join(os.environ.get("MIHOMO_DIR", "/opt/etc/mihomo"), "config.yaml")
    ctrl_cfg = load_controller_config(cfg_path) if os.path.isfile(cfg_path) else ControllerConfig()
    get_px, put_sel = make_mihomo_selector_transport(ctrl_cfg)
    switcher = SafeSelectorSwitcher(
        data_dir,
        get_proxies_fn=get_px,
        put_selector_fn=put_sel,
        allow_direct=True,
        allow_reject=True,
    )
    try:
        out = switcher.revert(intent_id, force=force)
        if out.ok and out.intent and runtime_dir:
            _update_cached_service_route(runtime_dir, out.intent.group, get_px())
    except OSError as exc:
        return 503, {"api_version": API_VERSION, "ok": False, "error": str(exc)}

    code = 200 if out.ok else 409
    return code, {
        "api_version": API_VERSION,
        "ok": out.ok,
        "reason": out.reason,
        "intent": out.intent.to_dict() if out.intent else None,
    }


def control_worker(
    action: str,
    *,
    data_dir: str,
    runtime_dir: str,
    init_script: str,
    env_path: str,
) -> Tuple[int, Dict[str, Any]]:
    """Локальное управление службой мониторинга (start/stop/restart/pause/resume)."""
    if action not in VALID_CONTROL_ACTIONS:
        return 400, {"api_version": API_VERSION, "error": "invalid_action"}

    if action in ("pause", "resume"):
        ctrl_path = os.path.join(runtime_dir, "control.json")
        os.makedirs(runtime_dir, exist_ok=True)
        payload = json.dumps(
            {"action": action, "ts": time.time()}, separators=(",", ":")
        )
        _atomic_write_text(ctrl_path, payload)
        return 200, {
            "api_version": API_VERSION,
            "ok": True,
            "action": action,
            "status": read_worker_status(
                data_dir=data_dir, runtime_dir=runtime_dir, env_path=env_path
            ),
        }

    if not os.path.isfile(init_script):
        return 503, {
            "api_version": API_VERSION,
            "error": "init_script_missing",
            "status": read_worker_status(
                data_dir=data_dir, runtime_dir=runtime_dir, env_path=env_path
            ),
        }

    exec_action = action
    if action == "start":
        set_monitoring_enabled(env_path, True)
        cur = read_worker_status(
            data_dir=data_dir, runtime_dir=runtime_dir, env_path=env_path
        )
        pid = _read_pid_file(os.path.join(runtime_dir, "worker.pid"))
        if not cur.get("running") and pid is not None and _pid_alive(pid):
            exec_action = "restart"
    elif action == "stop":
        set_monitoring_enabled(env_path, False)

    env = os.environ.copy()
    env["MONITORING_DATA_DIR"] = data_dir
    env["MONITORING_RUNTIME_DIR"] = runtime_dir
    env["MONITORING_ENV"] = env_path
    try:
        proc = subprocess.run(
            ["sh", init_script, exec_action],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=15,
            text=True,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        return 500, {
            "api_version": API_VERSION,
            "error": "control_failed",
            "detail": str(exc),
        }

    ok = proc.returncode == 0
    return (200 if ok else 500), {
        "api_version": API_VERSION,
        "ok": ok,
        "action": action,
        "returncode": proc.returncode,
        "output": (proc.stdout or proc.stderr or "").strip()[:500],
        "status": read_worker_status(
            data_dir=data_dir, runtime_dir=runtime_dir, env_path=env_path
        ),
    }


def read_host_check_meta(*, config_yaml: Optional[str]) -> Tuple[int, Dict[str, Any]]:
    """Возвращает списки групп, подписок и нод для формы проверки хоста."""
    from monitoring.host_check import collect_host_check_meta
    from monitoring.mihomo_client import ControllerError, MihomoClient, load_controller_config

    if not config_yaml or not os.path.isfile(config_yaml):
        return 503, {"api_version": API_VERSION, "ok": False, "error": "Файл config.yaml не найден."}
    try:
        ctrl_cfg = load_controller_config(config_yaml)
        client = MihomoClient(ctrl_cfg)
        pr = client.get_proxies()
        proxies_map = pr.get("proxies") if isinstance(pr, dict) else {}
        providers_payload = client.get_all_providers()
    except ControllerError as exc:
        return 503, {"api_version": API_VERSION, "ok": False, "error": f"Контроллер Mihomo недоступен: {exc}"}

    meta = collect_host_check_meta(proxies_map or {}, providers_payload or {})
    meta["api_version"] = API_VERSION
    meta["ok"] = True
    return 200, meta


def read_host_check_status() -> Dict[str, Any]:
    """Возвращает текущее состояние и результаты последней проверки хоста."""
    from monitoring.host_check import get_global_host_check_manager

    st = get_global_host_check_manager().get_status()
    st["api_version"] = API_VERSION
    return st


def start_host_check(
    body: Dict[str, Any],
    *,
    data_dir: str,
    runtime_dir: str,
    config_yaml: Optional[str],
) -> Tuple[int, Dict[str, Any]]:
    """Запускает фоновую проверку хоста и подбор лучшей ноды."""
    from monitoring.host_check import DEFAULT_LIMIT, get_global_host_check_manager

    raw_host = str(body.get("host") or body.get("url") or "")
    scope = str(body.get("scope") or "group").strip()
    target = str(body.get("target") or "").strip()
    compare_direct = bool(body.get("compare_direct", True))
    try:
        limit = int(body.get("limit", DEFAULT_LIMIT))
    except (TypeError, ValueError):
        limit = DEFAULT_LIMIT

    rating_by_name: Dict[str, int] = {}
    try:
        nodes_resp = read_nodes(data_dir=data_dir)
        for n in nodes_resp.get("nodes") or []:
            nm = n.get("node_name")
            rt = n.get("quality_score")
            if isinstance(nm, str) and nm and isinstance(rt, (int, float)):
                rating_by_name[nm] = int(round(rt))
    except Exception:
        pass

    sc, pl = get_global_host_check_manager().start(
        raw_host=raw_host,
        scope=scope,
        target=target,
        limit=limit,
        compare_direct=compare_direct,
        runtime_dir=runtime_dir,
        config_yaml=config_yaml,
        rating_by_name=rating_by_name,
    )
    pl["api_version"] = API_VERSION
    return sc, pl


def cancel_host_check() -> Tuple[int, Dict[str, Any]]:
    """Останавливает текущую проверку хоста."""
    from monitoring.host_check import get_global_host_check_manager

    sc, pl = get_global_host_check_manager().cancel()
    pl["api_version"] = API_VERSION
    return sc, pl


def _config_has_auto_bypass_provider(config_yaml: Optional[str]) -> bool:
    """Пассивно проверяет наличие `mst_auto_bypass:` в config.yaml (0 запросов к Mihomo)."""
    if not config_yaml or not os.path.isfile(config_yaml):
        return False
    try:
        with open(config_yaml, "r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                if line.lstrip().startswith("mst_auto_bypass:"):
                    return True
    except OSError:
        pass
    return False


def _make_auto_bypass_manager(data_dir: str, config_yaml: Optional[str]):
    from monitoring.mihomo_client import ControllerConfig, load_controller_config
    from monitoring.radar import (
        AUTO_BYPASS_RULES_REL,
        AutoBypassManager,
        ConfiguredDomainIndex,
    )

    cfg_path = config_yaml or os.path.join(os.environ.get("MIHOMO_DIR", "/opt/etc/mihomo"), "config.yaml")
    mihomo_dir = os.path.dirname(cfg_path) if cfg_path else os.environ.get("MIHOMO_DIR", "/opt/etc/mihomo")
    ctrl_cfg = load_controller_config(cfg_path) if os.path.isfile(cfg_path) else ControllerConfig()
    base_dir = os.environ.get("DIR", "/opt/etc/mihomo-speedtest")
    state_dir = os.environ.get("CONFIG_STATE_DIR", os.path.join(base_dir, "config-state"))
    return AutoBypassManager(
        ctrl_cfg,
        data_dir=data_dir,
        rules_path=os.path.join(mihomo_dir, AUTO_BYPASS_RULES_REL),
        configured=ConfiguredDomainIndex(cfg_path, state_dir),
    )


def read_radar(
    *,
    data_dir: str,
    runtime_dir: str,
    services_tsv: Optional[str] = None,
    config_yaml: Optional[str] = None,
) -> Dict[str, Any]:
    """Возвращает состояние, настройки и находки радара (0 обращений к Mihomo)."""
    from monitoring.radar import (
        DEFAULT_AUTO_BYPASS_TTL_H,
        MAX_AUTO_BYPASS_ENTRIES,
        _matches_domain_set,
        load_auto_bypass_state,
        load_radar_findings,
        load_radar_prefs,
    )
    from monitoring.services import load_effective_service_plan

    prefs = load_radar_prefs(data_dir)
    snap = load_radar_findings(runtime_dir)
    ign_set = set(prefs.get("ignored") or [])

    findings: List[Dict[str, Any]] = []
    for item in snap.get("findings") or []:
        if not isinstance(item, dict):
            continue
        dom = str(item.get("base_domain") or "")
        if not dom or _matches_domain_set(dom, ign_set):
            continue
        findings.append(item)

    new_count = sum(1 for f in findings if f.get("verdict") in ("group_ok", "node_ok"))

    service_names: List[str] = []
    try:
        plan = load_effective_service_plan(services_tsv, data_dir, config_yaml=config_yaml)
        service_names = sorted(plan.keys(), key=lambda s: s.lower())
    except Exception:
        service_names = []

    now_s = int(time.time())
    ab_raw = load_auto_bypass_state(data_dir).get("entries") or []
    ab_entries: List[Dict[str, Any]] = []
    for entry in ab_raw:
        if not isinstance(entry, dict):
            continue
        exp = int(entry.get("expires_ts") or 0)
        if exp > 0 and exp <= now_s:
            continue
        item_copy = dict(entry)
        item_copy["remaining_s"] = max(0, exp - now_s) if exp > 0 else 0
        ab_entries.append(item_copy)

    snap_ab = snap.get("auto_bypass") if isinstance(snap.get("auto_bypass"), dict) else {}
    if "provider_ready" in snap_ab:
        provider_ready = bool(snap_ab.get("provider_ready"))
    else:
        provider_ready = _config_has_auto_bypass_provider(config_yaml)

    auto_bypass = {
        "enabled": bool(prefs.get("auto_bypass_enabled", False)),
        "ttl_h": int(prefs.get("auto_bypass_ttl_h", DEFAULT_AUTO_BYPASS_TTL_H)),
        "provider_ready": provider_ready,
        "active_count": len(ab_entries),
        "max_entries": MAX_AUTO_BYPASS_ENTRIES,
        "entries": ab_entries,
    }

    return {
        "api_version": API_VERSION,
        "enabled": bool(prefs.get("enabled", False)),
        "min_failures": int(prefs.get("min_failures", 3)),
        "window_s": int(prefs.get("window_s", 180)),
        "ignored": list(prefs.get("ignored") or []),
        "stream_active": bool(snap.get("stream_active", False)) if prefs.get("enabled") else False,
        "queue_size": int(snap.get("queue_size", 0)) if prefs.get("enabled") else 0,
        "updated_ts": int(snap.get("updated_ts", 0)),
        "new_count": new_count,
        "findings": findings,
        "services": service_names,
        "auto_bypass": auto_bypass,
    }


def update_radar_config(
    body: Dict[str, Any],
    *,
    data_dir: str,
    runtime_dir: str,
    services_tsv: Optional[str] = None,
    config_yaml: Optional[str] = None,
) -> Tuple[int, Dict[str, Any]]:
    """Сохраняет включение/выключение, порог и настройки автообхода в radar_prefs.json."""
    from monitoring.radar import (
        VALID_AUTO_BYPASS_TTL_H,
        load_radar_findings,
        load_radar_prefs,
        save_radar_findings,
        save_radar_prefs,
    )

    if not isinstance(body, dict):
        return 400, {"api_version": API_VERSION, "ok": False, "error": "invalid_request"}

    cur = load_radar_prefs(data_dir)
    if "enabled" in body:
        if not isinstance(body["enabled"], bool):
            return 400, {"api_version": API_VERSION, "ok": False, "error": "invalid_enabled"}
        cur["enabled"] = body["enabled"]
    if "min_failures" in body:
        try:
            mf = int(body["min_failures"])
        except (TypeError, ValueError):
            return 400, {"api_version": API_VERSION, "ok": False, "error": "invalid_min_failures"}
        if mf < 2 or mf > 20:
            return 400, {"api_version": API_VERSION, "ok": False, "error": "invalid_min_failures"}
        cur["min_failures"] = mf
    if "window_s" in body:
        try:
            ws = int(body["window_s"])
        except (TypeError, ValueError):
            return 400, {"api_version": API_VERSION, "ok": False, "error": "invalid_window_s"}
        if ws < 30 or ws > 1800:
            return 400, {"api_version": API_VERSION, "ok": False, "error": "invalid_window_s"}
        cur["window_s"] = ws
    if "auto_bypass_enabled" in body:
        if not isinstance(body["auto_bypass_enabled"], bool):
            return 400, {"api_version": API_VERSION, "ok": False, "error": "invalid_auto_bypass_enabled"}
        cur["auto_bypass_enabled"] = body["auto_bypass_enabled"]
    if "auto_bypass_ttl_h" in body:
        try:
            ttl_h = int(body["auto_bypass_ttl_h"])
        except (TypeError, ValueError):
            return 400, {"api_version": API_VERSION, "ok": False, "error": "invalid_auto_bypass_ttl_h"}
        if ttl_h not in VALID_AUTO_BYPASS_TTL_H:
            return 400, {"api_version": API_VERSION, "ok": False, "error": "invalid_auto_bypass_ttl_h"}
        cur["auto_bypass_ttl_h"] = ttl_h

    try:
        saved = save_radar_prefs(data_dir, cur)
    except OSError as exc:
        return 500, {"api_version": API_VERSION, "ok": False, "error": str(exc)}

    # При выключении автообхода (или всего радара) сразу очищаем временные правила
    if not saved["enabled"] or not saved["auto_bypass_enabled"]:
        try:
            mgr = _make_auto_bypass_manager(data_dir, config_yaml)
            mgr.clear()
        except Exception:
            pass

    # Синхронизируем флаг enabled в RAM-снимке, чтобы UI видел изменение мгновенно
    snap = load_radar_findings(runtime_dir)
    snap["enabled"] = bool(saved["enabled"])
    if not saved["enabled"]:
        snap["stream_active"] = False
    try:
        save_radar_findings(runtime_dir, snap)
    except OSError:
        pass

    return 200, {
        "api_version": API_VERSION,
        "ok": True,
        "radar": read_radar(
            data_dir=data_dir,
            runtime_dir=runtime_dir,
            services_tsv=services_tsv,
            config_yaml=config_yaml,
        ),
    }


def dismiss_radar_finding(
    body: Dict[str, Any],
    *,
    data_dir: str,
    runtime_dir: str,
    services_tsv: Optional[str] = None,
    config_yaml: Optional[str] = None,
) -> Tuple[int, Dict[str, Any]]:
    """Скрывает находку, добавляет/удаляет домен в ignored или очищает разобранные."""
    from monitoring.radar import (
        MAX_IGNORED_DOMAINS,
        extract_base_domain,
        load_radar_findings,
        load_radar_prefs,
        normalize_domain,
        save_radar_findings,
        save_radar_prefs,
    )

    if not isinstance(body, dict):
        return 400, {"api_version": API_VERSION, "ok": False, "error": "invalid_request"}

    action = str(body.get("action") or "dismiss").strip().lower()
    if action not in ("dismiss", "ignore", "unignore", "clear", "clear_all"):
        return 400, {"api_version": API_VERSION, "ok": False, "error": "invalid_action"}

    prefs = load_radar_prefs(data_dir)
    snap = load_radar_findings(runtime_dir)
    findings = [f for f in (snap.get("findings") or []) if isinstance(f, dict)]

    if action in ("clear", "clear_all"):
        if action == "clear_all":
            findings = []
        else:
            raw_doms = body.get("domains")
            drop_set = set()
            if isinstance(raw_doms, list):
                for d in raw_doms:
                    nd = normalize_domain(d)
                    if nd:
                        drop_set.add(extract_base_domain(nd) or nd)
            findings = [
                f for f in findings
                if f.get("verdict") != "unresolved" and str(f.get("base_domain") or "") not in drop_set
            ]
        snap["findings"] = findings
        snap["new_count"] = sum(1 for f in findings if f.get("verdict") in ("group_ok", "node_ok"))
        try:
            save_radar_findings(runtime_dir, snap)
        except OSError as exc:
            return 500, {"api_version": API_VERSION, "ok": False, "error": str(exc)}
    else:
        raw_dom = body.get("domain")
        norm = normalize_domain(raw_dom)
        if not norm:
            return 400, {"api_version": API_VERSION, "ok": False, "error": "invalid_domain"}
        base = extract_base_domain(norm) or norm

        if action in ("dismiss", "ignore"):
            findings = [f for f in findings if str(f.get("base_domain") or "") != base]
            snap["findings"] = findings
            snap["new_count"] = sum(1 for f in findings if f.get("verdict") in ("group_ok", "node_ok"))
            try:
                save_radar_findings(runtime_dir, snap)
            except OSError as exc:
                return 500, {"api_version": API_VERSION, "ok": False, "error": str(exc)}

        if action == "ignore":
            ign = list(prefs.get("ignored") or [])
            if base not in ign:
                if len(ign) >= MAX_IGNORED_DOMAINS:
                    return 400, {"api_version": API_VERSION, "ok": False, "error": "ignored_limit_reached"}
                ign.append(base)
                prefs["ignored"] = ign
                try:
                    save_radar_prefs(data_dir, prefs)
                except OSError as exc:
                    return 500, {"api_version": API_VERSION, "ok": False, "error": str(exc)}
            try:
                _make_auto_bypass_manager(data_dir, config_yaml).remove_domain(base)
            except Exception:
                pass
        elif action == "unignore":
            ign = [d for d in (prefs.get("ignored") or []) if d != base and d != norm]
            prefs["ignored"] = ign
            try:
                save_radar_prefs(data_dir, prefs)
            except OSError as exc:
                return 500, {"api_version": API_VERSION, "ok": False, "error": str(exc)}

    return 200, {
        "api_version": API_VERSION,
        "ok": True,
        "action": action,
        "radar": read_radar(
            data_dir=data_dir,
            runtime_dir=runtime_dir,
            services_tsv=services_tsv,
            config_yaml=config_yaml,
        ),
    }


def recheck_radar_domain(
    body: Dict[str, Any],
    *,
    runtime_dir: str,
) -> Tuple[int, Dict[str, Any]]:
    """Ставит домен в срочную перепроверку воркера через runtime_dir/radar_recheck.json."""
    from monitoring.radar import (
        MAX_VERIFY_QUEUE,
        RADAR_RECHECK_FILENAME,
        _atomic_write_json_file,
        extract_base_domain,
        normalize_domain,
    )

    if not isinstance(body, dict):
        return 400, {"api_version": API_VERSION, "ok": False, "error": "invalid_request"}

    raw_host = body.get("sample_host") or body.get("domain")
    sample = normalize_domain(raw_host)
    if not sample:
        return 400, {"api_version": API_VERSION, "ok": False, "error": "invalid_domain"}
    base = extract_base_domain(sample) or sample

    path = os.path.join(runtime_dir, RADAR_RECHECK_FILENAME)
    existing = _read_json_file(path)
    items: List[Dict[str, str]] = []
    if isinstance(existing, dict) and isinstance(existing.get("domains"), list):
        for it in existing["domains"]:
            if isinstance(it, dict) and isinstance(it.get("base_domain"), str) and it["base_domain"] != base:
                items.append({
                    "base_domain": it["base_domain"],
                    "sample_host": str(it.get("sample_host") or it["base_domain"]),
                })
    items.insert(0, {"base_domain": base, "sample_host": sample})
    items = items[:MAX_VERIFY_QUEUE]

    try:
        _atomic_write_json_file(path, {"ts": int(time.time()), "domains": items}, fsync=False)
    except OSError as exc:
        return 500, {"api_version": API_VERSION, "ok": False, "error": str(exc)}

    return 200, {
        "api_version": API_VERSION,
        "ok": True,
        "queued": {"base_domain": base, "sample_host": sample},
    }


def manage_radar_auto_bypass(
    body: Dict[str, Any],
    *,
    data_dir: str,
    runtime_dir: str,
    services_tsv: Optional[str] = None,
    config_yaml: Optional[str] = None,
) -> Tuple[int, Dict[str, Any]]:
    """Управляет временными правилами mst_auto_bypass (add / remove / clear)."""
    from monitoring.radar import (
        DEFAULT_AUTO_BYPASS_TTL_H,
        extract_base_domain,
        load_radar_prefs,
        normalize_domain,
    )

    if not isinstance(body, dict):
        return 400, {"api_version": API_VERSION, "ok": False, "error": "invalid_request"}

    action = str(body.get("action") or "").strip().lower()
    if action not in ("add", "remove", "clear"):
        return 400, {"api_version": API_VERSION, "ok": False, "error": "invalid_action"}

    mgr = _make_auto_bypass_manager(data_dir, config_yaml)
    prefs = load_radar_prefs(data_dir)
    reason = "ok"

    if action == "clear":
        mgr.clear()
    else:
        norm = normalize_domain(body.get("domain"))
        if not norm:
            return 400, {"api_version": API_VERSION, "ok": False, "error": "invalid_domain"}
        base = extract_base_domain(norm) or norm
        if action == "remove":
            mgr.remove_domain(base)
        else:
            sample = normalize_domain(body.get("sample_host")) or norm
            ttl_h = int(prefs.get("auto_bypass_ttl_h", DEFAULT_AUTO_BYPASS_TTL_H))
            delay_ms = body.get("delay_ms") if isinstance(body.get("delay_ms"), int) else None
            ok_add, reason = mgr.add_domain(
                base,
                sample,
                ttl_h=ttl_h,
                delay_ms=delay_ms,
                group=str(body.get("group") or "Заблок. сервисы"),
                ignored=prefs.get("ignored") or (),
            )
            if not ok_add:
                code = 409 if reason in ("provider_missing", "limit_reached") else 400
                return code, {
                    "api_version": API_VERSION,
                    "ok": False,
                    "error": reason,
                    "radar": read_radar(
                        data_dir=data_dir,
                        runtime_dir=runtime_dir,
                        services_tsv=services_tsv,
                        config_yaml=config_yaml,
                    ),
                }

    return 200, {
        "api_version": API_VERSION,
        "ok": True,
        "action": action,
        "reason": reason,
        "radar": read_radar(
            data_dir=data_dir,
            runtime_dir=runtime_dir,
            services_tsv=services_tsv,
            config_yaml=config_yaml,
        ),
    }
