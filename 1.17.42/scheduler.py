#!/usr/bin/env python3
"""Адаптивный планировщик активных проверок, профили, датчики и контроль перегрузки.

Особенности:
- 4 профиля нагрузки (`eco`, `balanced`, `intensive`, `custom`) с жёсткими
  верхними пределами безопасности;
- приоритетная очередь с дедупликацией по `(kind, target, route)` и
  ограничением размера очереди и повторов;
- ступенчатая защита от перегрузки (`normal` -> `reduced` -> `infra_only`) по
  таймаутам, загрузке CPU и `MemAvailable`, с возвратом после серии норм;
- датчики инфраструктуры (процесс Mihomo, API, DNS, интернет), причём
  прямой доступ (`DIRECT`) по умолчанию закрыт (`allow_direct=False`).
"""

from collections import deque
from dataclasses import dataclass
import heapq
import socket
import time
from typing import Callable, Deque, Dict, List, Optional, Set, Tuple

from monitoring.mihomo_client import ControllerError, MihomoClient


# Приоритеты задач внутри планировщика (меньше число = выше приоритет)
TASK_PRIORITY: Dict[str, int] = {
    "infra": 10,
    "confirm": 20,
    "manual": 30,
    "service": 40,
    "node_active": 45,
    "alt_search": 50,
}

# Верхние безопасные пределы для пользовательского профиля
MAX_SAFE_CONCURRENCY = 4
MIN_SAFE_INFRA_S = 10.0
MIN_SAFE_SERVICE_S = 30.0
MAX_SAFE_RETRIES = 3
MAX_SAFE_QUEUE = 256


@dataclass(frozen=True)
class ProfileSpec:
    name: str
    max_concurrency: int
    http_poll_s: float
    active_node_s: float
    service_s: float
    infra_s: float
    candidates_per_outage: int
    max_retries: int = 2
    max_queue: int = 128
    allow_direct: bool = False

    @classmethod
    def preset(cls, name: str, *, allow_direct: bool = False) -> "ProfileSpec":
        key = str(name or "balanced").lower()
        if key == "eco":
            return cls(
                name="eco",
                max_concurrency=1,
                http_poll_s=120.0,
                active_node_s=180.0,
                service_s=900.0,
                infra_s=60.0,
                candidates_per_outage=3,
                max_retries=2,
                max_queue=64,
                allow_direct=allow_direct,
            )
        if key == "intensive":
            return cls(
                name="intensive",
                max_concurrency=4,
                http_poll_s=30.0,
                active_node_s=30.0,
                service_s=60.0,
                infra_s=15.0,
                candidates_per_outage=15,
                max_retries=3,
                max_queue=256,
                allow_direct=allow_direct,
            )
        return cls(
            name="balanced",
            max_concurrency=2,
            http_poll_s=60.0,
            active_node_s=60.0,
            service_s=300.0,
            infra_s=30.0,
            candidates_per_outage=10,
            max_retries=2,
            max_queue=128,
            allow_direct=allow_direct,
        )

    @classmethod
    def custom(
        cls,
        *,
        max_concurrency: int = 2,
        http_poll_s: float = 60.0,
        active_node_s: float = 60.0,
        service_s: float = 300.0,
        infra_s: float = 30.0,
        candidates_per_outage: int = 10,
        max_retries: int = 2,
        max_queue: int = 128,
        allow_direct: bool = False,
    ) -> "ProfileSpec":
        """Пользовательский профиль с принудительным ограничением безопасных пределов."""
        return cls(
            name="custom",
            max_concurrency=max(1, min(MAX_SAFE_CONCURRENCY, int(max_concurrency))),
            http_poll_s=max(15.0, float(http_poll_s)),
            active_node_s=max(15.0, float(active_node_s)),
            service_s=max(MIN_SAFE_SERVICE_S, float(service_s)),
            infra_s=max(MIN_SAFE_INFRA_S, float(infra_s)),
            candidates_per_outage=max(1, min(20, int(candidates_per_outage))),
            max_retries=max(0, min(MAX_SAFE_RETRIES, int(max_retries))),
            max_queue=max(16, min(MAX_SAFE_QUEUE, int(max_queue))),
            allow_direct=bool(allow_direct),
        )


@dataclass(frozen=True)
class ScheduledTask:
    kind: str
    target: str
    route: str
    due_mono: float
    attempt: int = 0

    @property
    def dedup_key(self) -> Tuple[str, str, str]:
        return (self.kind, self.target, self.route)

    @property
    def priority(self) -> int:
        return TASK_PRIORITY.get(self.kind, 50)


class OverloadGuard:
    """Ступенчатый контроль перегрузки (`normal` -> `reduced` -> `infra_only`)."""

    def __init__(
        self,
        *,
        max_cpu_load: float = 2.4,
        min_mem_avail_kib: int = 64 * 1024,
        timeout_window: int = 20,
        reduced_timeout_ratio: float = 0.4,
        infra_only_timeout_ratio: float = 0.7,
        recovery_ok_streak: int = 3,
    ) -> None:
        self.max_cpu_load = float(max_cpu_load)
        self.min_mem_avail_kib = int(min_mem_avail_kib)
        self.reduced_timeout_ratio = float(reduced_timeout_ratio)
        self.infra_only_timeout_ratio = float(infra_only_timeout_ratio)
        self.recovery_ok_streak = max(1, int(recovery_ok_streak))
        self._outcomes: Deque[str] = deque(maxlen=max(5, int(timeout_window)))
        self._mode: str = "normal"
        self._reason: Optional[str] = None
        self._ok_streak: int = 0
        self._timeouts_total: int = 0

    @property
    def mode(self) -> str:
        return self._mode

    @property
    def reason(self) -> Optional[str]:
        return self._reason

    def record_outcome(self, outcome: str) -> str:
        """Фиксирует итог пробы: `'ok'`, `'error'` или `'timeout'`."""
        self._outcomes.append(outcome)
        if outcome == "timeout":
            self._timeouts_total += 1
            self._ok_streak = 0
        elif outcome == "ok":
            self._ok_streak += 1
        else:
            self._ok_streak = 0
        self._recompute_from_timeouts()
        return self._mode

    def update_system(
        self,
        *,
        load_1m: Optional[float] = None,
        mem_avail_kib: Optional[int] = None,
    ) -> str:
        high_cpu = load_1m is not None and load_1m > self.max_cpu_load
        low_mem = mem_avail_kib is not None and mem_avail_kib < self.min_mem_avail_kib
        if low_mem:
            self._mode = "infra_only"
            self._reason = f"low_memory ({mem_avail_kib} KiB)"
            self._ok_streak = 0
            return self._mode
        if high_cpu:
            if self._mode == "normal":
                self._mode = "reduced"
            self._reason = f"high_load ({load_1m:.2f})"
            self._ok_streak = 0
            return self._mode

        # Системные показатели в норме: если перегрузка была из-за CPU/RAM,
        # выходим только после серии нормальных измерений
        if self._reason and (self._reason.startswith("high_load") or self._reason.startswith("low_memory")):
            self._ok_streak += 1
            if self._ok_streak >= self.recovery_ok_streak:
                self._mode = "normal"
                self._reason = None
        return self._mode

    def _recompute_from_timeouts(self) -> None:
        n = len(self._outcomes)
        if n < 5:
            return
        to_cnt = sum(1 for x in self._outcomes if x == "timeout")
        ratio = to_cnt / float(n)
        if ratio >= self.infra_only_timeout_ratio:
            self._mode = "infra_only"
            self._reason = f"timeout_storm ({to_cnt}/{n})"
        elif ratio >= self.reduced_timeout_ratio:
            if self._mode != "infra_only":
                self._mode = "reduced"
                self._reason = f"elevated_timeouts ({to_cnt}/{n})"
        elif self._ok_streak >= self.recovery_ok_streak:
            self._mode = "normal"
            self._reason = None

    def effective_concurrency(self, profile: ProfileSpec) -> int:
        if self._mode == "infra_only":
            return 1
        if self._mode == "reduced":
            return 1
        return profile.max_concurrency

    def allows_kind(self, kind: str) -> bool:
        if self._mode == "infra_only":
            return kind == "infra"
        if self._mode == "reduced":
            return kind != "alt_search"
        return True

    def status(self) -> Dict[str, object]:
        return {
            "mode": self._mode,
            "reason": self._reason,
            "timeouts_total": self._timeouts_total,
            "window_size": len(self._outcomes),
            "ok_streak": self._ok_streak,
        }


class AdaptiveScheduler:
    """Приоритетный планировщик активных задач с ограничением повторов и очереди."""

    def __init__(
        self,
        profile: ProfileSpec,
        *,
        guard: Optional[OverloadGuard] = None,
        mono_fn: Callable[[], float] = time.monotonic,
        max_backoff_s: float = 900.0,
    ) -> None:
        self.profile = profile
        self.guard = guard or OverloadGuard()
        self._mono = mono_fn
        self.max_backoff_s = float(max_backoff_s)
        self._heap: List[Tuple[int, float, int, ScheduledTask]] = []
        self._queued_keys: Set[Tuple[str, str, str]] = set()
        self._seq: int = 0
        self._dropped_tasks: int = 0
        self._retries_scheduled: int = 0
        self._retries_exhausted: int = 0

    @property
    def queue_size(self) -> int:
        return len(self._heap)

    def schedule(
        self,
        kind: str,
        target: str,
        route: str = "",
        *,
        delay_s: float = 0.0,
        attempt: int = 0,
    ) -> bool:
        """Добавляет задачу, если её ещё нет в очереди и не превышен лимит."""
        if route.upper() == "DIRECT" and not self.profile.allow_direct:
            self._dropped_tasks += 1
            return False

        key = (kind, target, route)
        if key in self._queued_keys:
            return False

        if len(self._heap) >= self.profile.max_queue:
            self._dropped_tasks += 1
            return False

        task = ScheduledTask(
            kind=kind,
            target=target,
            route=route,
            due_mono=self._mono() + max(0.0, float(delay_s)),
            attempt=attempt,
        )
        self._seq += 1
        heapq.heappush(self._heap, (task.priority, task.due_mono, self._seq, task))
        self._queued_keys.add(key)
        return True

    def pop_due(self) -> List[ScheduledTask]:
        """Извлекает до `effective_concurrency` созревших и разрешённых задач."""
        now = self._mono()
        limit = self.guard.effective_concurrency(self.profile)
        ready: List[ScheduledTask] = []
        deferred: List[Tuple[int, float, int, ScheduledTask]] = []

        while self._heap and len(ready) < limit:
            item = heapq.heappop(self._heap)
            _prio, due, _seq, task = item
            if due > now or not self.guard.allows_kind(task.kind):
                deferred.append(item)
                continue
            self._queued_keys.discard(task.dedup_key)
            ready.append(task)

        for item in deferred:
            heapq.heappush(self._heap, item)
        return ready

    def report_result(self, task: ScheduledTask, outcome: str, *, base_retry_s: float = 15.0) -> bool:
        """Фиксирует результат задачи и при ошибке/таймауте планирует ограниченный повтор.

        Возвращает True, если повтор запланирован; False, если повторы исчерпаны или успех.
        """
        self.guard.record_outcome(outcome)
        if outcome == "ok":
            return False
        if task.attempt >= self.profile.max_retries:
            self._retries_exhausted += 1
            return False
        if not self.guard.allows_kind(task.kind):
            self._retries_exhausted += 1
            return False
        backoff = min(self.max_backoff_s, base_retry_s * (2 ** task.attempt))
        if self.guard.mode == "reduced":
            backoff = min(self.max_backoff_s, backoff * 2.0)
        ok = self.schedule(
            task.kind,
            task.target,
            task.route,
            delay_s=backoff,
            attempt=task.attempt + 1,
        )
        if ok:
            self._retries_scheduled += 1
        return ok

    def status(self) -> Dict[str, object]:
        return {
            "profile": self.profile.name,
            "allow_direct": self.profile.allow_direct,
            "queue_size": len(self._heap),
            "max_queue": self.profile.max_queue,
            "effective_concurrency": self.guard.effective_concurrency(self.profile),
            "dropped_tasks": self._dropped_tasks,
            "retries_scheduled": self._retries_scheduled,
            "retries_exhausted": self._retries_exhausted,
            "overload": self.guard.status(),
        }


@dataclass(frozen=True)
class InfraCheckResult:
    name: str
    status: str  # "ok" | "fail" | "disabled" | "unknown"
    ok: Optional[bool]
    delay_ms: Optional[int] = None
    detail: str = ""


class InfraProbes:
    """Локальные датчики инфраструктуры (Mihomo, API, DNS, интернет)."""

    def __init__(
        self,
        *,
        client: Optional[MihomoClient] = None,
        allow_direct: bool = False,
        process_check_fn: Optional[Callable[[], bool]] = None,
        dns_check_fn: Optional[Callable[[str], Tuple[bool, int, str]]] = None,
        direct_check_fn: Optional[Callable[[str], Tuple[bool, int, str]]] = None,
    ) -> None:
        self.client = client
        self.allow_direct = bool(allow_direct)
        self._process_check = process_check_fn
        self._dns_check = dns_check_fn
        self._direct_check = direct_check_fn

    def check_mihomo_process(self) -> InfraCheckResult:
        if self._process_check is None:
            return InfraCheckResult("mihomo_process", "unknown", None, detail="Датчик процесса не задан")
        try:
            alive = bool(self._process_check())
        except Exception as exc:
            return InfraCheckResult("mihomo_process", "fail", False, detail=str(exc))
        return InfraCheckResult(
            "mihomo_process",
            "ok" if alive else "fail",
            alive,
            detail="Процесс Mihomo активен" if alive else "Процесс Mihomo не найден",
        )

    def check_mihomo_api(self) -> InfraCheckResult:
        if self.client is None:
            return InfraCheckResult("mihomo_api", "unknown", None, detail="Клиент API не задан")
        t0 = time.monotonic()
        try:
            info = self.client.get_version()
            ms = int((time.monotonic() - t0) * 1000)
            ver = info.get("version") or "unknown"
            return InfraCheckResult("mihomo_api", "ok", True, delay_ms=ms, detail=f"Mihomo {ver}")
        except ControllerError as exc:
            return InfraCheckResult("mihomo_api", "fail", False, detail=str(exc))

    def check_dns(self, host: str = "example.com") -> InfraCheckResult:
        if self._dns_check is not None:
            ok, ms, detail = self._dns_check(host)
            return InfraCheckResult("dns", "ok" if ok else "fail", ok, delay_ms=ms if ok else None, detail=detail)
        t0 = time.monotonic()
        try:
            socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)
            ms = int((time.monotonic() - t0) * 1000)
            return InfraCheckResult("dns", "ok", True, delay_ms=ms, detail=f"DNS {host} OK")
        except OSError as exc:
            return InfraCheckResult("dns", "fail", False, detail=f"DNS ошибка: {exc}")

    def check_direct_internet(self, url: str = "https://www.gstatic.com/generate_204") -> InfraCheckResult:
        """Прямой доступ (DIRECT) строго закрыт, пока не задан `allow_direct=True`."""
        if not self.allow_direct:
            return InfraCheckResult(
                "internet_direct",
                "disabled",
                None,
                detail="Прямой доступ (DIRECT) закрыт по умолчанию",
            )
        if self._direct_check is None:
            return InfraCheckResult("internet_direct", "unknown", None, detail="Нет обработчика прямого теста")
        ok, ms, detail = self._direct_check(url)
        return InfraCheckResult(
            "internet_direct",
            "ok" if ok else "fail",
            ok,
            delay_ms=ms if ok else None,
            detail=detail,
        )

    def run_all(self) -> Dict[str, InfraCheckResult]:
        return {
            "mihomo_process": self.check_mihomo_process(),
            "mihomo_api": self.check_mihomo_api(),
            "dns": self.check_dns(),
            "internet_direct": self.check_direct_internet(),
        }
