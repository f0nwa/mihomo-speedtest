#!/usr/bin/env python3
"""Фоновый воркер пассивного сбора мониторинга Mihomo-Speedtest.

Обеспечивает:
- блокировку одного экземпляра (`SingleInstanceLock` через `flock` в `/tmp`);
- периодический пассивный опрос контроллера без накопления очереди;
- таймер свежести данных и отдельный `heartbeat` в `/tmp`;
- защиту по памяти (RSS-лимит, ограничение буфера и множества `seen`);
- паузу, возобновление и корректную остановку с финальным сохранением буфера.
"""

from collections import deque
import ctypes
from dataclasses import dataclass
import fcntl
import gc
import json
import os
import resource
import signal
import sys
import tempfile
import threading
import time
from typing import Callable, Deque, Dict, List, Optional, Sequence, Tuple

from monitoring.coordinator import JobCoordinator
from monitoring.incidents import IncidentEngine
from monitoring.mihomo_client import (
    ControllerError,
    ControllerUnavailableError,
    MihomoClient,
)
from monitoring.passive_parser import (
    PassiveCollector,
    detect_generation_change,
)
from monitoring.quality import NodeMetrics, compute_node_rating, detect_degradation
from monitoring.retention import (
    IncidentStore,
    RetentionPolicy,
    RollupStore,
    run_retention_cycle,
)
from monitoring.services import (
    ServiceHistoryTracker,
    load_effective_service_plan,
    probe_direct_delay,
    probe_proxy_delay,
    resolve_group_interval,
    resolve_group_route_chain,
    save_service_routes,
    save_services_snapshot,
)
from monitoring.storage import BlockStore, RawPoint
from monitoring.notifications import (
    ExternalNotifier,
    NotificationEvent,
    NotificationQueue,
    load_notification_config,
    save_notification_inbox,
)
from monitoring.radar import RadarRuntime, probe_direct_radar
from monitoring.subscriptions import SubscriptionTracker, save_subscriptions_snapshot
from monitoring.switcher import SafeSelectorSwitcher, make_mihomo_selector_transport


NS_PER_SEC = 1_000_000_000
LOW_RAM_THRESHOLD_KIB = 576 * 1024
_LIBC_MALLOC_TRIM: Optional[object] = None
_LIBC_MALLOC_TRIM_INIT: bool = False


class AlreadyRunningError(RuntimeError):
    """Другой экземпляр воркера уже держит блокировку."""


def detect_total_mem_kib(meminfo_path: str = "/proc/meminfo") -> Optional[int]:
    """Читает MemTotal из /proc/meminfo в КиБ (None вне Linux или при ошибке)."""
    try:
        with open(meminfo_path, "r", encoding="utf-8") as fh:
            for line in fh:
                if line.startswith("MemTotal:"):
                    parts = line.split()
                    if len(parts) >= 2 and parts[1].isdigit():
                        return int(parts[1])
    except OSError:
        pass
    return None


def default_profile_for_host(total_mem_kib: Optional[int] = None) -> str:
    """На роутерах с <=512 МиБ RAM по умолчанию выбирает профиль eco."""
    mem = detect_total_mem_kib() if total_mem_kib is None else total_mem_kib
    if mem is not None and mem <= LOW_RAM_THRESHOLD_KIB:
        return "eco"
    return "balanced"


def trim_malloc_heap() -> bool:
    """Возвращает ОС освобождённые арены glibc (Linux); на остальных платформах no-op."""
    global _LIBC_MALLOC_TRIM, _LIBC_MALLOC_TRIM_INIT
    if not sys.platform.startswith("linux"):
        return False
    if not _LIBC_MALLOC_TRIM_INIT:
        _LIBC_MALLOC_TRIM_INIT = True
        try:
            libc = ctypes.CDLL("libc.so.6")
            fn = getattr(libc, "malloc_trim", None)
            if fn is not None:
                fn.argtypes = [ctypes.c_size_t]
                fn.restype = ctypes.c_int
                _LIBC_MALLOC_TRIM = fn
        except OSError:
            _LIBC_MALLOC_TRIM = None
    fn = _LIBC_MALLOC_TRIM
    if fn is None:
        return False
    try:
        return bool(fn(0))
    except Exception:
        return False


def read_current_rss_kib() -> int:
    """Читает текущий (Linux /proc) или пиковый (macOS) RSS процесса в КиБ."""
    if sys.platform.startswith("linux"):
        try:
            with open("/proc/self/status", "r", encoding="utf-8") as fh:
                for line in fh:
                    if line.startswith("VmRSS:"):
                        parts = line.split()
                        if len(parts) >= 2:
                            return int(parts[1])
        except OSError:
            pass
    rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    if sys.platform == "darwin":
        return int(rss // 1024)
    return int(rss)


class SingleInstanceLock:
    """Межпроцессная неблокирующая блокировка экземпляра через `fcntl.flock`."""

    def __init__(self, lock_path: str) -> None:
        self.lock_path = lock_path
        self._fd: Optional[int] = None

    def acquire(self) -> None:
        os.makedirs(os.path.dirname(os.path.abspath(self.lock_path)), exist_ok=True)
        fd = os.open(self.lock_path, os.O_CREAT | os.O_RDWR, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            os.close(fd)
            raise AlreadyRunningError(
                f"Экземпляр воркера уже запущен ({self.lock_path})"
            ) from exc
        except OSError as exc:
            os.close(fd)
            raise AlreadyRunningError(
                f"Не удалось получить блокировку {self.lock_path}: {exc}"
            ) from exc
        os.ftruncate(fd, 0)
        os.write(fd, f"{os.getpid()}\n".encode("ascii"))
        self._fd = fd

    def release(self) -> None:
        if self._fd is not None:
            try:
                fcntl.flock(self._fd, fcntl.LOCK_UN)
            except OSError:
                pass
            try:
                os.close(self._fd)
            except OSError:
                pass
            self._fd = None

    def __enter__(self) -> "SingleInstanceLock":
        self.acquire()
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self.release()


def _atomic_write_json(path: str, data: Dict[str, object]) -> None:
    parent = os.path.dirname(os.path.abspath(path))
    os.makedirs(parent, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".mst-json-", suffix=".tmp", dir=parent)
    try:
        payload = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        with os.fdopen(fd, "wb") as fh:
            fh.write(payload)
            fh.flush()
        os.replace(tmp_path, path)
    finally:
        if os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


@dataclass(frozen=True)
class WorkerConfig:
    data_dir: str
    tmp_dir: str
    provider_names: Tuple[str, ...] = ()
    poll_interval_s: float = 60.0
    flush_interval_s: float = 1800.0
    retention_interval_s: float = 3600.0
    freshness_s: float = 450.0
    max_rss_kib: int = 48 * 1024
    max_seen_keys: int = 10000
    max_buffer_points: int = 10000
    max_queue_size: int = 16
    min_free_bytes: int = 1024 * 1024
    log_maxlen: int = 200
    services_tsv_path: Optional[str] = None
    service_check_interval_s: float = 300.0
    service_probe_timeout_ms: int = 4000
    check_direct: bool = False
    enable_incidents: bool = True
    env_path: Optional[str] = None


class MonitoringWorker:
    """Фоновый цикл пассивного сбора мониторинга."""

    def __init__(
        self,
        client: MihomoClient,
        config: WorkerConfig,
        *,
        policy: Optional[RetentionPolicy] = None,
        rss_fn: Callable[[], int] = read_current_rss_kib,
        now_fn: Callable[[], float] = time.time,
        mono_fn: Callable[[], float] = time.monotonic,
        service_probe_fn: Optional[Callable[[str, str, int], Tuple[Optional[bool], Optional[int]]]] = None,
        direct_probe_fn: Optional[Callable[[str, int], Tuple[Optional[bool], Optional[int]]]] = None,
        radar_direct_fn: Optional[Callable[[str], Dict[str, object]]] = None,
        radar_probe_fn: Optional[Callable[[str, Optional[str], str, Optional[str]], Tuple[Optional[bool], Optional[int]]]] = None,
        radar_conns_fn: Optional[Callable[[], Optional[Dict[str, object]]]] = None,
        radar_enable_log_stream: bool = True,
        radar_verify_interval_s: float = 20.0,
        radar_min_span_s: float = 4.0,
        radar_check_provider_fn: Optional[Callable[[], bool]] = None,
        radar_reload_provider_fn: Optional[Callable[[], bool]] = None,
    ) -> None:
        self.client = client
        self.config = config
        self.policy = policy or RetentionPolicy.profile_full()
        self._rss_fn = rss_fn
        self._now = now_fn
        self._mono = mono_fn
        self._service_probe_fn = service_probe_fn or (
            lambda proxy_name, url, timeout_ms: probe_proxy_delay(
                self.client.config, proxy_name, url, timeout_ms=timeout_ms
            )
        )
        self._direct_probe_fn = direct_probe_fn or (
            lambda url, timeout_ms: probe_direct_delay(url, timeout_ms=timeout_ms)
        )
        self._check_direct: bool = bool(config.check_direct)
        self._check_direct_changed: bool = False

        os.makedirs(config.data_dir, exist_ok=True)
        os.makedirs(config.tmp_dir, exist_ok=True)

        self.lock = SingleInstanceLock(os.path.join(config.tmp_dir, "worker.lock"))
        self.heartbeat_path = os.path.join(config.tmp_dir, "heartbeat.json")
        self.logs_path = os.path.join(config.tmp_dir, "logs.json")
        self.control_path = os.path.join(config.tmp_dir, "control.json")
        self.registry_path = os.path.join(config.data_dir, "series_registry.json")

        self.raw_store = BlockStore(
            os.path.join(config.data_dir, "raw"),
            tmp_dir=config.tmp_dir,
            max_buffer_points=config.max_buffer_points,
            min_free_bytes=config.min_free_bytes,
            now_fn=now_fn,
        )
        self.rollup_store = RollupStore(
            os.path.join(config.data_dir, "rollup"),
            tmp_dir=config.tmp_dir,
        )
        self.incident_store = IncidentStore(
            os.path.join(config.data_dir, "incidents"),
            tmp_dir=config.tmp_dir,
        )
        self.incident_engine = IncidentEngine()
        self.notif_queue = NotificationQueue(now_fn=now_fn)
        self._notifier = ExternalNotifier()
        self._notif_cfg_mtime: float = -1.0
        self._known_incident_states: Dict[str, Optional[int]] = {}
        self.service_tracker = ServiceHistoryTracker(max_slots=48, allow_direct=self._check_direct)
        self.sub_tracker = SubscriptionTracker()
        self.coordinator = JobCoordinator(config.tmp_dir)
        self.collector = PassiveCollector()

        self._series_by_key: Dict[str, Dict[str, object]] = {}
        self._node_window: Dict[str, Deque[Tuple[int, bool, int]]] = {}
        self._next_series_id: int = 1
        self._provider_ids: Dict[str, List[str]] = {}
        self._provider_gen: Dict[str, int] = {}
        self._load_registry()

        self._stop_event = threading.Event()
        self._paused = False
        self._pause_reason: Optional[str] = None
        self._started_mono = self._mono()
        self._last_flush_mono = self._started_mono
        self._last_retention_mono = self._started_mono
        self._last_service_check_mono: Optional[float] = None
        self._group_last_check_mono: Dict[str, float] = {}
        self._service_targets_mtime: float = 0.0
        self._env_mtime: float = 0.0
        self._active_poll_interval_s: float = float(config.poll_interval_s)
        self._active_service_interval_s: float = float(config.service_check_interval_s)
        self._active_profile: str = "balanced"
        self._last_incidents_sig: str = ""
        self._last_subs_sig: str = ""
        self._last_service_skip_logged: bool = False
        self._last_poll_ts: Optional[float] = None
        self._last_success_ts: Optional[float] = None
        self._api_available: Optional[bool] = None
        self._api_error_count: int = 0
        self._last_error: Optional[str] = None
        self._polls_total: int = 0
        self._points_collected: int = 0
        self._skipped_ticks: int = 0
        self._pending_queue_size: int = 0
        self._memory_guard_active: bool = False
        self._memory_throttled_count: int = 0
        self._memory_consecutive_skips = 0
        self._memory_restarts = 0
        self._next_memory_restart = 0.0
        self._logs: Deque[Dict[str, object]] = deque(maxlen=config.log_maxlen)

        mihomo_dir = os.environ.get("MIHOMO_DIR", "/opt/etc/mihomo")
        config_yaml = os.environ.get("CONFIG", os.path.join(mihomo_dir, "config.yaml"))
        base_dir = os.environ.get("DIR", "/opt/etc/mihomo-speedtest")
        config_state_dir = os.environ.get("CONFIG_STATE_DIR", os.path.join(base_dir, "config-state"))
        self.radar = RadarRuntime(
            self.client.config,
            data_dir=config.data_dir,
            tmp_dir=config.tmp_dir,
            coordinator=self.coordinator,
            config_yaml=config_yaml,
            config_state_dir=config_state_dir,
            mihomo_dir=mihomo_dir,
            now_fn=now_fn,
            mono_fn=mono_fn,
            log_fn=self._log,
            conns_fn=radar_conns_fn,
            direct_fn=radar_direct_fn or probe_direct_radar,
            probe_fn=radar_probe_fn,
            check_provider_fn=radar_check_provider_fn,
            reload_provider_fn=radar_reload_provider_fn,
            enable_log_stream=radar_enable_log_stream,
            verify_interval_s=radar_verify_interval_s,
            min_span_s=radar_min_span_s,
        )

    def _log(self, level: str, message: str) -> None:
        self._logs.append(
            {
                "ts": round(self._now(), 3),
                "level": level,
                "message": message,
            }
        )

    def _load_registry(self) -> None:
        if not os.path.exists(self.registry_path):
            return
        try:
            with open(self.registry_path, "r", encoding="utf-8") as fh:
                data = json.load(fh)
            if isinstance(data, dict):
                items = data.get("series") or {}
                if isinstance(items, dict):
                    self._series_by_key = items
                self._next_series_id = max(1, int(data.get("next_series_id", 1)))
        except (OSError, ValueError, TypeError):
            self._log("warn", "Не удалось прочитать series_registry.json, начат заново")

    def _save_registry(self) -> bool:
        try:
            _atomic_write_json(
                self.registry_path,
                {
                    "version": 1,
                    "next_series_id": self._next_series_id,
                    "series": self._series_by_key,
                },
            )
        except OSError as exc:
            self._log("error", f"Ошибка сохранения series_registry.json: {exc}")
            return False
        return True

    def _get_or_create_series(
        self,
        provider_name: str,
        provider_kind: str,
        node_name: str,
        node_id: str,
        node_type: str,
        generation: int,
    ) -> int:
        key = f"{provider_name}\x00{node_name}"
        entry = self._series_by_key.get(key)
        if entry is None:
            sid = self._next_series_id
            self._next_series_id += 1
            entry = {
                "series_id": sid,
                "provider_name": provider_name,
                "provider_kind": provider_kind,
                "node_name": node_name,
                "node_type": node_type,
                "last_node_id": node_id,
                "generation": generation,
                "last_seen_ts": None,
                "last_ok": None,
                "last_delay_ms": None,
                "quality": "unknown",
            }
            self._series_by_key[key] = entry
        else:
            entry["provider_kind"] = provider_kind
            entry["node_type"] = node_type
            entry["last_node_id"] = node_id
            entry["generation"] = generation
        return int(entry["series_id"])

    def pause(self, reason: str = "manual") -> None:
        self._paused = True
        self._pause_reason = reason
        self.radar.set_suspended(True)
        self._log("info", f"Воркер поставлен на паузу ({reason})")
        self._write_heartbeat()

    def resume(self) -> None:
        self._paused = False
        self._pause_reason = None
        self.radar.set_suspended(False)
        self._log("info", "Воркер возобновил работу")
        self._write_heartbeat()

    def stop(self) -> None:
        self._stop_event.set()
        self.radar.request_stop()

    def is_stale(self, now_s: Optional[float] = None) -> bool:
        if self._last_success_ts is None:
            return True
        now_val = self._now() if now_s is None else float(now_s)
        return (now_val - self._last_success_ts) > self.config.freshness_s

    def _enforce_memory_guard(self) -> bool:
        rss_kib = self._rss_fn()
        if rss_kib > self.config.max_rss_kib:
            self._memory_guard_active = True
            self._memory_throttled_count += 1
            self._memory_consecutive_skips += 1
            self.collector.prune_seen(min(1000, self.config.max_seen_keys))
            result = self.raw_store.flush()
            gc.collect()
            trim_malloc_heap()
            if not result.ok:
                self._log("error", f"Буфер не сохранён, перезапуск отложен: {result.error}")
            self._log(
                "warn",
                f"Превышен лимит памяти RSS ({rss_kib} > {self.config.max_rss_kib} КиБ), "
                f"пропущено опросов подряд: {self._memory_consecutive_skips}",
            )
            return True
        self._memory_guard_active = False
        self._memory_consecutive_skips = 0
        if self.collector.seen_count > self.config.max_seen_keys:
            self.collector.prune_seen(self.config.max_seen_keys)
        return False

    def _poll_control_file(self) -> None:
        if not os.path.exists(self.control_path):
            return
        try:
            with open(self.control_path, "r", encoding="utf-8") as fh:
                cmd = json.load(fh)
            os.unlink(self.control_path)
        except (OSError, ValueError):
            return
        if not isinstance(cmd, dict):
            return
        action = cmd.get("action")
        if action == "pause" and not self._paused:
            self.pause("api_request")
        elif action == "resume" and self._paused:
            self.resume()

    def _reload_profile_if_changed(self) -> None:
        ep = self.config.env_path
        if not ep or not os.path.isfile(ep):
            return
        try:
            mt = os.path.getmtime(ep)
        except OSError:
            return
        if mt == self._env_mtime:
            return
        self._env_mtime = mt
        prof = default_profile_for_host()
        new_check_direct = False
        try:
            with open(ep, "r", encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    s = line.strip()
                    if s.startswith("MONITORING_PROFILE="):
                        cand = s.split("=", 1)[1].strip().strip("'\"").lower()
                        if cand in ("eco", "balanced", "intensive"):
                            prof = cand
                    elif s.startswith("MONITORING_CHECK_DIRECT="):
                        val = s.split("=", 1)[1].strip().strip("'\"").lower()
                        new_check_direct = val in ("1", "true", "yes", "on")
        except OSError:
            return
        from monitoring.scheduler import ProfileSpec
        spec = ProfileSpec.preset(prof)
        if prof != self._active_profile:
            self._log("info", f"Профиль нагрузки изменён на {prof} (опрос {int(spec.http_poll_s)} с, сервисы {int(spec.service_s)} с)")
        self._active_profile = prof
        self._active_poll_interval_s = float(spec.http_poll_s)
        self._active_service_interval_s = float(spec.service_s)
        if new_check_direct != self._check_direct:
            self._check_direct = new_check_direct
            self.service_tracker.allow_direct = new_check_direct
            self._check_direct_changed = True
            self._log(
                "info",
                "Проверка DIRECT-сервисов включена" if new_check_direct else "Проверка DIRECT-сервисов выключена",
            )

    def run_once(self) -> Dict[str, object]:
        """Выполняет один шаг пассивного опроса без накопления очереди."""
        self._poll_control_file()
        self._reload_profile_if_changed()
        now_s = self._now()
        mono_s = self._mono()
        self._last_poll_ts = now_s
        self._polls_total += 1

        if self._paused:
            self.radar.set_suspended(True)
            self._write_heartbeat()
            return self.status()

        if self._enforce_memory_guard():
            self.radar.set_suspended(True)
            self._skipped_ticks += 1
            self._write_heartbeat()
            return self.status()

        self.radar.set_suspended(False)

        # Проверяем доступность контроллера
        try:
            self.client.get_version()
            self._api_available = True
            self._last_error = None
        except ControllerError as exc:
            self._api_available = False
            self._api_error_count += 1
            self._last_error = str(exc)
            self._log("warn", f"API контроллера недоступен: {exc}")
            self._write_heartbeat()
            return self.status()

        # Определяем список провайдеров (точечный опрос предпочтителен)
        names: Sequence[str] = self.config.provider_names
        new_points_in_tick = 0
        had_provider_ok = False

        for prov_name in names:
            if self._stop_event.is_set():
                break
            try:
                payload = self.client.get_provider(prov_name)
            except ControllerUnavailableError as exc:
                self._api_error_count += 1
                self._last_error = str(exc)
                self._log("warn", f"Ошибка чтения провайдера {prov_name}: {exc}")
                self.sub_tracker.record_api_error(prov_name, str(exc))
                continue
            except ControllerError as exc:
                self._last_error = str(exc)
                self._log("warn", f"Провайдер {prov_name} пропущен политикой: {exc}")
                continue

            had_provider_ok = True
            proxies = payload.get("proxies") or []
            curr_ids = [
                str(n.get("id") or "")
                for n in proxies
                if isinstance(n, dict) and n.get("id")
            ]
            prev_ids = self._provider_ids.get(prov_name, [])
            changed, _reason = detect_generation_change(prev_ids, curr_ids)
            gen = self._provider_gen.get(prov_name, 1)
            if changed:
                gen += 1
                self._log("info", f"Смена поколения провайдера {prov_name} -> gen {gen}")
            self._provider_gen[prov_name] = gen
            if curr_ids:
                self._provider_ids[prov_name] = curr_ids

            parsed = self.collector.ingest_provider(payload, generation=str(gen))
            if parsed.skipped:
                continue

            for ev in sorted(parsed.events, key=lambda e: e.ts_utc_ns):
                sid = self._get_or_create_series(
                    ev.provider_name,
                    ev.provider_kind,
                    ev.node_name,
                    ev.node_id,
                    ev.node_type,
                    gen,
                )
                ts_s = int(ev.ts_utc_ns // NS_PER_SEC)
                self.raw_store.append(
                    RawPoint(
                        series_id=sid,
                        ts_s=ts_s,
                        delay_ms=ev.delay_ms,
                        ok=ev.ok,
                        verified=(ev.quality == "verified"),
                    )
                )
                entry = self._series_by_key[f"{ev.provider_name}\x00{ev.node_name}"]
                if entry["last_seen_ts"] is None or ts_s >= int(entry["last_seen_ts"]):
                    entry["last_seen_ts"] = ts_s
                    entry["last_ok"] = ev.ok
                    entry["last_delay_ms"] = ev.delay_ms
                    entry["quality"] = ev.quality
                if ev.quality == "verified":
                    self._update_node_quality(f"{ev.provider_name}\x00{ev.node_name}", entry, ts_s, ev.ok, ev.delay_ms)
                if self.config.enable_incidents and ev.quality == "verified":
                    self.incident_engine.observe(
                        object_id=f"node:{ev.provider_name}:{ev.node_name}",
                        kind="node",
                        ts_s=ts_s,
                        ok=ev.ok,
                        target_url=ev.target,
                        detail=f"{ev.provider_name}/{ev.node_name}",
                    )
                new_points_in_tick += 1

            # Обновляем сравнение подписок и квот для HTTP-провайдеров (без доп. запросов)
            if str(payload.get("vehicleType") or "") == "HTTP":
                sub_nodes: List[Dict[str, object]] = []
                for pnode in proxies:
                    if not isinstance(pnode, dict):
                        continue
                    nname = str(pnode.get("name") or "")
                    if not nname:
                        continue
                    reg_entry = self._series_by_key.get(f"{prov_name}\x00{nname}") or {}
                    if pnode.get("id") and pnode["id"] != reg_entry.get("last_node_id"):
                        reg_entry = {}
                    # Штатная проверка важнее общего alive, в который попадают и ручные пробы.
                    alive = reg_entry.get("last_ok")
                    sub_nodes.append({
                        "name": nname,
                        "type": str(pnode.get("type") or ""),
                        "alive": alive if alive is not None else pnode.get("alive"),
                        "delay_ms": reg_entry.get("last_delay_ms"),
                    })
                self.sub_tracker.update_from_snapshot(
                    prov_name,
                    vehicle_type="HTTP",
                    nodes=sub_nodes,
                    subscription_info=payload.get("subscriptionInfo") if isinstance(payload.get("subscriptionInfo"), dict) else None,
                )

        if had_provider_ok or not names:
            self._last_success_ts = now_s
        self._points_collected += new_points_in_tick

        # Сохраняем снимок подписок и квот при изменении
        self._persist_subscriptions_if_changed()

        # Периодическая активная проверка проксируемых сервисов под координатором
        try:
            self._run_service_checks(now_s, mono_s)
        except Exception as exc:
            self._log("error", f"Ошибка проверки сервисов: {exc}")

        # Автовозврат временных переключений Selector по таймеру
        try:
            self._evaluate_due_switches()
        except Exception as exc:
            self._log("warn", f"Ошибка проверки таймеров возврата Selector: {exc}")

        # Сохранение подтверждённых инцидентов при изменении и отправка уведомлений
        if self.config.enable_incidents:
            self._persist_incidents_if_changed()
            try:
                self._dispatch_incident_notifications()
            except Exception as exc:
                self._log("warn", f"Ошибка обработки уведомлений: {exc}")

        # Шаг фонового радара новых недоступных адресов (выключен по умолчанию)
        try:
            self._run_radar_step()
        except Exception as exc:
            self._log("warn", f"Ошибка шага радара: {exc}")

        # Ограничение памяти кэша дедупликации
        if self.collector.seen_count > self.config.max_seen_keys:
            self.collector.prune_seen(self.config.max_seen_keys)

        # Периодический сброс буфера
        if (mono_s - self._last_flush_mono) >= self.config.flush_interval_s:
            self.raw_store.flush()
            self._save_registry()
            gc.collect()
            trim_malloc_heap()
            self._last_flush_mono = mono_s

        # Периодическая агрегация и очистка
        if (mono_s - self._last_retention_mono) >= self.config.retention_interval_s:
            run_retention_cycle(
                self.raw_store,
                self.rollup_store,
                self.incident_store,
                now_s=int(now_s),
                policy=self.policy,
            )
            gc.collect()
            trim_malloc_heap()
            self._last_retention_mono = mono_s

        self._write_heartbeat()
        return self.status()

    def _update_node_quality(
        self,
        key: str,
        entry: Dict[str, object],
        ts_s: int,
        ok: bool,
        delay_ms: int,
    ) -> None:
        win = self._node_window.get(key)
        if win is None:
            win = deque(maxlen=60)
            self._node_window[key] = win
        win.append((ts_s, ok, int(delay_ms or 0)))
        n = len(win)
        ok_cnt = sum(1 for _, is_ok, _ in win if is_ok)
        uptime_pct = round((ok_cnt / float(n)) * 100.0, 2)
        err_pct = round(((n - ok_cnt) / float(n)) * 100.0, 2)
        ok_delays = sorted(d for _, is_ok, d in win if is_ok and d > 0)
        med = float(ok_delays[len(ok_delays) // 2]) if ok_delays else None
        p95 = float(ok_delays[min(len(ok_delays) - 1, int(len(ok_delays) * 0.95))]) if ok_delays else None
        res = compute_node_rating(
            NodeMetrics(
                sample_count=n,
                uptime_pct=uptime_pct,
                coverage_pct=100.0,
                median_ms=med,
                p95_ms=p95,
                error_rate_pct=err_pct,
            ),
            min_samples=10,
        )
        entry["rating_score"] = res.score
        entry["rating_status"] = res.status
        entry["uptime_pct"] = uptime_pct
        degraded = False
        if n >= 12:
            half = n // 2
            base_slice = list(win)[:half]
            cur_slice = list(win)[half:]
            b_ok = [d for _, o, d in base_slice if o and d > 0]
            c_ok = [d for _, o, d in cur_slice if o and d > 0]
            b_med = float(sorted(b_ok)[len(b_ok) // 2]) if b_ok else None
            c_med = float(sorted(c_ok)[len(c_ok) // 2]) if c_ok else None
            b_up = (sum(1 for _, o, _ in base_slice if o) / float(len(base_slice))) * 100.0
            c_up = (sum(1 for _, o, _ in cur_slice if o) / float(len(cur_slice))) * 100.0
            deg = detect_degradation(
                NodeMetrics(sample_count=len(base_slice), uptime_pct=b_up, coverage_pct=100.0, median_ms=b_med),
                NodeMetrics(sample_count=len(cur_slice), uptime_pct=c_up, coverage_pct=100.0, median_ms=c_med),
            )
            degraded = deg.degraded
        entry["degraded"] = degraded

    def _persist_incidents_if_changed(self) -> None:
        dicts = [inc.to_dict() for inc in self.incident_engine.list_incidents()]
        sig = json.dumps(dicts, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        if sig == self._last_incidents_sig:
            return
        try:
            self.incident_store.save_dicts(dicts)
            self._last_incidents_sig = sig
        except OSError as exc:
            self._log("error", f"Ошибка сохранения incidents.json: {exc}")

    def _reload_notification_config_if_changed(self) -> None:
        cfg_path = os.path.join(self.config.data_dir, "notifications_config.json")
        try:
            mt = os.path.getmtime(cfg_path) if os.path.isfile(cfg_path) else 0.0
        except OSError:
            mt = 0.0
        if mt == self._notif_cfg_mtime:
            return
        self._notif_cfg_mtime = mt
        qh, tg, wh = load_notification_config(self.config.data_dir)
        self.notif_queue.quiet_hours = qh
        self._notifier = ExternalNotifier(telegram=tg, webhook=wh)

    def _dispatch_incident_notifications(self) -> None:
        self._reload_notification_config_if_changed()
        changed_inbox = False
        for inc in self.incident_engine.list_incidents():
            prev_res = self._known_incident_states.get(inc.incident_id, -1)
            if prev_res == -1:
                self._known_incident_states[inc.incident_id] = inc.resolved_at_s
                if inc.resolved_at_s is None:
                    ev = NotificationEvent(
                        event_id=inc.incident_id,
                        transition="opened",
                        object_id=inc.object_id,
                        scope=inc.scope,
                        severity=inc.severity,
                        ts_s=inc.confirmed_at_s,
                        title=inc.summary or inc.object_id,
                        body="; ".join(inc.evidence),
                    )
                    accepted, st = self.notif_queue.enqueue(ev)
                    if accepted:
                        changed_inbox = True
                        if st == "ready":
                            self._notifier.dispatch(ev)
            elif prev_res is None and inc.resolved_at_s is not None:
                self._known_incident_states[inc.incident_id] = inc.resolved_at_s
                ev = NotificationEvent(
                    event_id=inc.incident_id,
                    transition="resolved",
                    object_id=inc.object_id,
                    scope=inc.scope,
                    severity="info",
                    ts_s=inc.resolved_at_s,
                    title=f"Восстановлено: {inc.summary or inc.object_id}",
                    body="; ".join(inc.evidence),
                )
                accepted, st = self.notif_queue.enqueue(ev)
                if accepted:
                    changed_inbox = True
                    if st == "ready":
                        self._notifier.dispatch(ev)
        if changed_inbox:
            try:
                save_notification_inbox(self.config.data_dir, self.notif_queue.unread_inbox())
            except OSError as exc:
                self._log("error", f"Ошибка сохранения notifications_inbox.json: {exc}")

    def _run_radar_step(self) -> None:
        parent_inc = self.incident_engine.active_parent_incident() if self.config.enable_incidents else None
        global_outage = bool(
            parent_inc is not None and parent_inc.root_cause in ("network_down", "dns_failure")
        )

        def _load_ctrl_state() -> Tuple[Dict[str, object], Dict[str, object]]:
            pr = self.client.get_proxies()
            proxies_map = pr.get("proxies") if isinstance(pr, dict) else {}
            if not isinstance(proxies_map, dict):
                proxies_map = {}
            try:
                providers_payload = self.client.get_all_providers()
            except ControllerError:
                providers_payload = {"providers": {}}
            return proxies_map, providers_payload

        ratings: Dict[str, int] = {}
        for entry in self._series_by_key.values():
            nname = entry.get("node_name")
            score = entry.get("quality_score")
            if isinstance(nname, str) and nname and isinstance(score, (int, float)):
                ratings[nname] = int(round(score))

        self.radar.step(
            global_outage=global_outage,
            load_controller_state_fn=_load_ctrl_state,
            rating_by_name=ratings,
            stop_event=self._stop_event,
        )

    def _persist_subscriptions_if_changed(self) -> None:
        summary = self.sub_tracker.compare_subscriptions()
        if not summary:
            return
        sig = json.dumps(summary, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        if sig == self._last_subs_sig:
            return
        try:
            save_subscriptions_snapshot(self.config.data_dir, summary)
            self._last_subs_sig = sig
        except OSError as exc:
            self._log("error", f"Ошибка сохранения subscriptions_state.json: {exc}")

    def _evaluate_due_switches(self) -> None:
        intents_path = os.path.join(self.config.data_dir, "switch_intents.json")
        if not os.path.isfile(intents_path):
            return
        get_px, put_sel = make_mihomo_selector_transport(self.client.config)
        switcher = SafeSelectorSwitcher(
            self.config.data_dir,
            get_proxies_fn=get_px,
            put_selector_fn=put_sel,
            now_fn=self._now,
        )
        outcomes = switcher.evaluate_due_reverts()
        for out in outcomes:
            if out.intent is None:
                continue
            if out.ok:
                self._log("info", f"Автовозврат группы {out.intent.group} -> {out.intent.previous_now}")
            else:
                self._log("warn", f"Конфликт автовозврата {out.intent.group}: {out.reason}")

    def _run_service_checks(self, now_s: float, mono_s: float) -> None:
        tsv_path = self.config.services_tsv_path
        default_interval_s = float(self._active_service_interval_s)
        if not tsv_path and not os.path.isfile(os.path.join(self.config.data_dir, "service_targets.json")):
            return
        if default_interval_s <= 0:
            return

        targets_file = os.path.join(self.config.data_dir, "service_targets.json")
        try:
            cur_mtime = os.path.getmtime(targets_file) if os.path.isfile(targets_file) else 0.0
        except OSError:
            cur_mtime = 0.0
        targets_changed = (cur_mtime != self._service_targets_mtime) or self._check_direct_changed

        mihomo_dir = os.environ.get("MIHOMO_DIR", "/opt/etc/mihomo")
        config_yaml = os.environ.get("CONFIG", os.path.join(mihomo_dir, "config.yaml"))
        plan = load_effective_service_plan(tsv_path, self.config.data_dir, config_yaml=config_yaml)
        if not plan:
            self._service_targets_mtime = cur_mtime
            self._last_service_check_mono = mono_s
            return

        # Определяем, какие группы пора проверять на этом тике
        due_groups: List[str] = []
        for gname, gcfg in plan.items():
            if not gcfg["targets"]:
                continue
            g_interval = resolve_group_interval(gcfg["mode"], int(default_interval_s))
            if g_interval is None:
                # manual: не опрашиваем автоматически
                continue
            # Если в конфиге воркера задан более короткий интервал (например, в тестах), не завышаем его
            eff_interval = min(float(g_interval), default_interval_s) if gcfg["mode"] == "normal" else float(g_interval)
            last_m = self._group_last_check_mono.get(gname)
            if targets_changed or last_m is None or (mono_s - last_m) >= eff_interval:
                due_groups.append(gname)

        if not due_groups and not targets_changed:
            return

        acq = self.coordinator.acquire("monitoring_active")
        if not acq.acquired or acq.lease is None:
            if not self._last_service_skip_logged:
                self._log("info", f"Проверка сервисов отложена: занято ({acq.blocked_by or acq.reason})")
                self._last_service_skip_logged = True
            return
        self._last_service_skip_logged = False

        try:
            try:
                proxies_resp = self.client.get_proxies()
            except ControllerError as exc:
                self._log("warn", f"Не удалось прочитать /proxies для проверки сервисов: {exc}")
                return
            proxies_map = proxies_resp.get("proxies") if isinstance(proxies_resp, dict) else {}
            if not isinstance(proxies_map, dict):
                return

            primary_routes: Dict[str, str] = {}
            group_routes: Dict[str, Dict[str, Any]] = {}
            active_groups: List[str] = []
            ts_int = int(now_s)

            for group_name in sorted(plan.keys()):
                gcfg = plan[group_name]
                targets = gcfg["targets"]
                leaf, non_proxy, chain = resolve_group_route_chain(proxies_map, group_name)
                if leaf:
                    group_routes[group_name] = {"kind": "proxy", "route": leaf, "chain": chain}
                elif non_proxy in ("REJECT", "REJECT-DROP"):
                    group_routes[group_name] = {"kind": "reject", "route": non_proxy, "chain": chain}
                elif non_proxy:
                    group_routes[group_name] = {"kind": "direct", "route": non_proxy, "chain": chain}
                else:
                    group_routes[group_name] = {"kind": "missing", "route": "", "chain": []}
                is_direct_checked = (not leaf) and (non_proxy == "DIRECT") and self._check_direct
                route_key = leaf if leaf else ("DIRECT" if is_direct_checked else "")
                if not route_key or not targets:
                    self.service_tracker.remove_group(group_name)
                    continue
                self.service_tracker.sync_group_targets(group_name, targets, mode=gcfg["mode"])
                primary_routes[group_name] = route_key
                active_groups.append(group_name)

                if group_name not in due_groups:
                    continue
                if self._stop_event.is_set() or self.coordinator.is_cancelled(acq.lease.job_id):
                    self._log("info", "Проверка сервисов прервана более приоритетной задачей")
                    break

                for label, url in targets:
                    if self._stop_event.is_set() or self.coordinator.is_cancelled(acq.lease.job_id):
                        break
                    # /proxies знает группу, но может не содержать ноду её провайдера.
                    # В истории по-прежнему разделяем результаты по выбранным нодам.
                    if is_direct_checked:
                        ok, delay_ms = self._direct_probe_fn(url, self.config.service_probe_timeout_ms)
                    else:
                        ok, delay_ms = self._service_probe_fn(group_name, url, self.config.service_probe_timeout_ms)
                    self.service_tracker.record_sample(
                        group_name,
                        url,
                        route=route_key,
                        ts_s=ts_int,
                        status="unknown" if ok is None else ("ok" if ok else "fail"),
                        delay_ms=delay_ms,
                    )
                    if self.config.enable_incidents and ok is not None:
                        self.incident_engine.observe(
                            object_id=f"service:{group_name}:{label}",
                            kind="service",
                            ts_s=ts_int,
                            ok=ok,
                            target_url=url,
                            detail=f"{group_name} ({label}) через {route_key}",
                        )
                self._group_last_check_mono[group_name] = mono_s

            if group_routes:
                try:
                    save_service_routes(self.config.tmp_dir, group_routes)
                except OSError as exc:
                    self._log("warn", f"Ошибка сохранения service_routes.json: {exc}")
            if active_groups or targets_changed:
                try:
                    save_services_snapshot(
                        self.config.data_dir,
                        self.service_tracker.snapshot(primary_route_by_group=primary_routes),
                    )
                except OSError as exc:
                    self._log("error", f"Ошибка сохранения services_state.json: {exc}")
            self._service_targets_mtime = cur_mtime
            self._check_direct_changed = False
            self._last_service_check_mono = mono_s
        finally:
            self.coordinator.release(acq.lease.job_id)

    def _recover_memory(self, restart: Callable[[], None]) -> None:
        # Даже при слишком низком лимите не повторяем перезапуск до успешного опроса.
        if (self._paused or self._stop_event.is_set() or self._memory_consecutive_skips < 2
                or self._mono() < self._next_memory_restart
                or (self._memory_restarts and self._last_success_ts is None)
                or self.raw_store.status()["buffer_points"]
                or self._rss_fn() <= self.config.max_rss_kib):
            return
        self._next_memory_restart = self._mono() + 900
        if not self._save_registry():
            return
        self._log("warn", "Память не освободилась, перезапускаю воркер мониторинга")
        self._write_heartbeat()
        if not self._stop_event.is_set():
            try:
                restart()
            except OSError as exc:
                self._log("error", f"Не удалось перезапустить воркер: {exc}")

    def run_loop(self, *, max_ticks: Optional[int] = None,
                 restart_fn: Optional[Callable[[], None]] = None) -> None:
        """Запускает основной цикл воркера под блокировкой одного экземпляра."""
        self.lock.acquire()
        self._log("info", "Воркер мониторинга запущен")
        self._write_heartbeat()
        ticks = 0
        next_tick_mono = self._mono()
        try:
            while not self._stop_event.is_set():
                now_mono = self._mono()
                if now_mono > next_tick_mono + self.config.poll_interval_s:
                    # Пропущенные тики не догоняем пачкой - помечаем пропуском
                    missed = int((now_mono - next_tick_mono) // self.config.poll_interval_s)
                    self._skipped_ticks += missed
                    next_tick_mono = now_mono

                self._pending_queue_size = 1
                try:
                    self.run_once()
                finally:
                    self._pending_queue_size = 0

                if restart_fn is not None and self._memory_guard_active:
                    self._recover_memory(restart_fn)
                ticks += 1
                if max_ticks is not None and ticks >= max_ticks:
                    break

                next_tick_mono += self._active_poll_interval_s
                sleep_s = max(0.0, next_tick_mono - self._mono())
                if sleep_s > 0:
                    self._stop_event.wait(timeout=sleep_s)
        finally:
            self.radar.stop()
            self.raw_store.flush()
            self._save_registry()
            self._log("info", "Воркер мониторинга остановлен")
            self._write_heartbeat(running=False)
            self.lock.release()

    def status(self, *, running: bool = True) -> Dict[str, object]:
        now_s = self._now()
        age_s = None if self._last_success_ts is None else round(now_s - self._last_success_ts, 3)
        return {
            "pid": os.getpid(),
            "running": running and not self._stop_event.is_set(),
            "paused": self._paused,
            "pause_reason": self._pause_reason,
            "api_available": self._api_available,
            "api_error_count": self._api_error_count,
            "last_error": self._last_error,
            "last_poll_ts": self._last_poll_ts,
            "last_success_ts": self._last_success_ts,
            "data_age_s": age_s,
            "stale": self.is_stale(now_s),
            "polls_total": self._polls_total,
            "points_collected": self._points_collected,
            "skipped_ticks": self._skipped_ticks,
            "queue_size": self._pending_queue_size,
            "seen_keys": self.collector.seen_count,
            "series_count": len(self._series_by_key),
            "rss_kib": self._rss_fn(),
            "max_rss_kib": self.config.max_rss_kib,
            "poll_interval_s": int(self._active_poll_interval_s),
            "flush_interval_s": int(self.config.flush_interval_s),
            "service_check_interval_s": int(self._active_service_interval_s),
            "profile": self._active_profile,
            "memory_guard_active": self._memory_guard_active,
            "memory_throttled_count": self._memory_throttled_count,
            "memory_consecutive_skips": self._memory_consecutive_skips,
            "memory_restarts": self._memory_restarts,
            "radar": self.radar.status_summary(),
            "storage": self.raw_store.status(),
        }

    def recent_logs(self) -> List[Dict[str, object]]:
        return list(self._logs)

    def _write_heartbeat(self, *, running: bool = True) -> None:
        try:
            _atomic_write_json(self.heartbeat_path, self.status(running=running))
        except OSError:
            pass
        try:
            parent = os.path.dirname(os.path.abspath(self.logs_path))
            os.makedirs(parent, exist_ok=True)
            fd, tmp_path = tempfile.mkstemp(prefix=".mst-log-", suffix=".tmp", dir=parent)
            try:
                payload = json.dumps(list(self._logs), ensure_ascii=False, separators=(",", ":")).encode("utf-8")
                with os.fdopen(fd, "wb") as fh:
                    fh.write(payload)
                    fh.flush()
                os.replace(tmp_path, self.logs_path)
            finally:
                if os.path.exists(tmp_path):
                    try:
                        os.unlink(tmp_path)
                    except OSError:
                        pass
        except OSError:
            pass


def install_signal_handlers(worker: MonitoringWorker) -> None:
    def _handle(_signum, _frame):
        worker.stop()

    signal.signal(signal.SIGTERM, _handle)
    signal.signal(signal.SIGINT, _handle)


def main() -> int:
    """Точка входа фоновой службы мониторинга."""
    from monitoring.mihomo_client import load_controller_config

    base_dir = os.environ.get("DIR", "/opt/etc/mihomo-speedtest")
    mihomo_dir = os.environ.get("MIHOMO_DIR", "/opt/etc/mihomo")
    config_yaml = os.environ.get("CONFIG", os.path.join(mihomo_dir, "config.yaml"))
    data_dir = os.environ.get("MONITORING_DATA_DIR", os.path.join(base_dir, "monitoring-data"))
    tmp_dir = os.environ.get("MONITORING_RUNTIME_DIR", "/tmp/mihomo-speedtest-monitoring")
    env_path = os.environ.get("MONITORING_ENV", os.path.join(base_dir, "monitoring.env"))
    raw_prof = os.environ.get("MONITORING_PROFILE", "").strip().lower()
    raw_check_direct = os.environ.get("MONITORING_CHECK_DIRECT", "").strip().lower()
    if (not raw_prof or not raw_check_direct) and os.path.isfile(env_path):
        try:
            with open(env_path, "r", encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    s = line.strip()
                    if not raw_prof and s.startswith("MONITORING_PROFILE="):
                        raw_prof = s.split("=", 1)[1].strip().strip("'\"").lower()
                    elif not raw_check_direct and s.startswith("MONITORING_CHECK_DIRECT="):
                        raw_check_direct = s.split("=", 1)[1].strip().strip("'\"").lower()
        except OSError:
            pass
    check_direct = raw_check_direct in ("1", "true", "yes", "on")
    from monitoring.scheduler import ProfileSpec
    fallback_prof = default_profile_for_host()
    prof_spec = ProfileSpec.preset(raw_prof if raw_prof in ("eco", "balanced", "intensive") else fallback_prof)
    poll_s = float(os.environ.get("MONITORING_POLL_INTERVAL", str(int(prof_spec.http_poll_s))))
    flush_s = float(os.environ.get("MONITORING_FLUSH_INTERVAL", "1800"))
    service_s = float(os.environ.get("MONITORING_SERVICE_INTERVAL", str(int(prof_spec.service_s))))
    max_rss_kib = int(os.environ.get("MONITORING_MAX_RSS_KIB", str(48 * 1024)))
    services_tsv = os.environ.get("MONITORING_SERVICES_TSV", os.path.join(base_dir, "services.default.tsv"))
    if not os.path.isfile(services_tsv):
        alt_tsv = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "config-tools", "services.default.tsv")
        services_tsv = alt_tsv if os.path.isfile(alt_tsv) else ""

    if os.path.isfile(config_yaml):
        ctrl_cfg = load_controller_config(config_yaml)
    else:
        from monitoring.mihomo_client import ControllerConfig
        ctrl_cfg = ControllerConfig()

    client = MihomoClient(ctrl_cfg)
    wcfg = WorkerConfig(
        data_dir=data_dir,
        tmp_dir=tmp_dir,
        provider_names=ctrl_cfg.provider_names,
        poll_interval_s=poll_s,
        flush_interval_s=flush_s,
        max_rss_kib=max_rss_kib,
        services_tsv_path=(services_tsv or None),
        service_check_interval_s=service_s,
        check_direct=check_direct,
        env_path=env_path,
    )
    worker = MonitoringWorker(client, wcfg)
    install_signal_handlers(worker)
    # exec сохраняет PID init-скрипта. Новый интерпретатор заново берёт flock.
    marker = os.environ.pop("MST_MONITOR_RESTARTS", "")
    if marker.isdigit() and len(marker) <= 9:
        worker._memory_restarts = int(marker)
        worker._next_memory_restart = time.monotonic() + 900
        worker._log("warn", "Воркер автоматически перезапущен из-за превышения лимита памяти")

    def restart_worker() -> None:
        env = dict(os.environ, MST_MONITOR_RESTARTS=str(worker._memory_restarts + 1))
        os.execve(sys.executable, [sys.executable, "-B", os.path.abspath(__file__)], env)

    try:
        worker.run_loop(restart_fn=restart_worker)
    except AlreadyRunningError as exc:
        sys.stderr.write(f"{exc}\n")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
