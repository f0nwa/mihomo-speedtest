#!/usr/bin/env python3
"""Преобразование пассивных снимков контроллера Mihomo в события мониторинга.

Модуль работает без сетевого ввода: принимает распарсенные JSON-ответы
`/providers/proxies/{name}` и `/proxies`, нормализует временные метки в UTC
с наносекундной точностью, дедуплицирует повторные обходы и `extra`,
отфильтровывает `Compatible`-провайдеров и внеплановые `/delay` по чужим целям.
"""

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import re
from typing import Any, Dict, Iterable, List, Optional, Set, Tuple


RFC3339_RE = re.compile(
    r"^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})"
    r"(?:\.(\d+))?"
    r"(Z|z|[+-]\d{2}:\d{2})$"
)

NS_PER_SEC = 1_000_000_000


@dataclass(frozen=True)
class SubscriptionQuota:
    upload: Optional[int]
    download: Optional[int]
    total: Optional[int]
    expire: Optional[int]

    @property
    def has_traffic_limit(self) -> bool:
        return self.total is not None and self.total > 0

    @property
    def has_expire(self) -> bool:
        return self.expire is not None and self.expire > 0


@dataclass(frozen=True)
class PassiveEvent:
    source: str
    provider_name: str
    provider_kind: str
    node_id: str
    node_name: str
    node_type: str
    generation: str
    check_kind: str
    target: str
    ts_utc_ns: int
    ts_utc: str
    ok: bool
    delay_ms: int
    quality: str

    def dedup_key(self) -> Tuple[str, str, str, str, int]:
        node_key = self.node_id if self.node_id else self.node_name
        return (self.source, self.provider_name, node_key, self.target, self.ts_utc_ns)


@dataclass(frozen=True)
class ProviderParseResult:
    provider_name: str
    provider_kind: str
    vehicle_type: str
    skipped: bool
    target: str
    updated_at_ns: Optional[int]
    quota: Optional[SubscriptionQuota]
    events: List[PassiveEvent]
    node_count: int


def parse_rfc3339_utc_ns(value: str) -> Tuple[int, str]:
    """Парсит RFC3339 с произвольной точностью долей секунды в UTC-наносекунды.

    Разные часовые пояса одной и той же отметки (`+03:00`, `Z`, `+00:00`) и
    разная длина дробной части (`.1` и `.100000000`) дают идентичные
    `(ts_utc_ns, ts_utc)`.
    """
    if not isinstance(value, str):
        raise ValueError("Ожидалась строка времени RFC3339")
    match = RFC3339_RE.match(value.strip())
    if not match:
        raise ValueError(f"Некорректный формат времени RFC3339: {value!r}")

    year, month, day, hour, minute, second = (int(match.group(i)) for i in range(1, 7))
    frac_raw = match.group(7) or ""
    tz_raw = match.group(8)

    if len(frac_raw) >= 9:
        nanos = int(frac_raw[:9])
    else:
        nanos = int(frac_raw.ljust(9, "0"))

    if tz_raw in ("Z", "z"):
        tz = timezone.utc
    else:
        sign = 1 if tz_raw[0] == "+" else -1
        tz_hours = int(tz_raw[1:3])
        tz_mins = int(tz_raw[4:6])
        tz = timezone(timedelta(minutes=sign * (tz_hours * 60 + tz_mins)))

    dt = datetime(year, month, day, hour, minute, second, tzinfo=tz).astimezone(timezone.utc)
    epoch_sec = int(dt.timestamp())
    ts_utc_ns = epoch_sec * NS_PER_SEC + nanos
    ts_utc = dt.strftime("%Y-%m-%dT%H:%M:%S") + f".{nanos:09d}Z"
    return ts_utc_ns, ts_utc


def parse_subscription_quota(raw: Any) -> Optional[SubscriptionQuota]:
    """Разбирает subscriptionInfo. Отсутствие поля возвращает None."""
    if not isinstance(raw, dict) or not raw:
        return None

    def _opt_int(key: str) -> Optional[int]:
        val = raw.get(key)
        if val is None or isinstance(val, bool):
            return None
        try:
            return int(val)
        except (TypeError, ValueError):
            return None

    quota = SubscriptionQuota(
        upload=_opt_int("Upload"),
        download=_opt_int("Download"),
        total=_opt_int("Total"),
        expire=_opt_int("Expire"),
    )
    if (
        quota.upload is None
        and quota.download is None
        and quota.total is None
        and quota.expire is None
    ):
        return None
    return quota


def _classify_provider(name: str, vehicle_type: str) -> Tuple[str, bool]:
    if vehicle_type == "Compatible":
        return "compatible", True
    if vehicle_type == "HTTP":
        return "subscription", False
    if vehicle_type == "File":
        return ("fast" if name == "fast" else "file"), False
    return "unknown", True


def _collect_foreign_extra_timestamps(
    extra: Any,
    target: str,
) -> Set[int]:
    """Собирает метки времени из extra по чужим URL (внеплановые /delay)."""
    foreign_ts: Set[int] = set()
    if not isinstance(extra, dict):
        return foreign_ts
    for url, entry in extra.items():
        if target and url == target:
            continue
        if not isinstance(entry, dict):
            continue
        for item in entry.get("history") or ():
            if not isinstance(item, dict) or "time" not in item:
                continue
            try:
                ts_ns, _ = parse_rfc3339_utc_ns(item["time"])
            except ValueError:
                continue
            foreign_ts.add(ts_ns)
    return foreign_ts


def _extract_node_history(
    node: Dict[str, Any],
    target: str,
    ambiguous_sources: bool,
) -> Tuple[List[Dict[str, Any]], str, Set[int]]:
    """Выбирает одну проверенную историю для контрольной цели без удвоения.

    Приоритет:
    1. `extra[target]["history"]`, если присутствует и не пуста - явно привязана
       к контрольному URL.
    2. `node["history"]` с исключением отметок, совпавших с чужими URL в `extra`.
    """
    extra = node.get("extra") if isinstance(node.get("extra"), dict) else {}
    foreign_ts = _collect_foreign_extra_timestamps(extra, target)

    if target and target in extra and isinstance(extra[target], dict):
        target_hist = extra[target].get("history")
        if isinstance(target_hist, list) and target_hist:
            quality = "unknown" if ambiguous_sources else "verified"
            return target_hist, quality, foreign_ts

    base_hist = node.get("history")
    if not isinstance(base_hist, list):
        return [], ("unknown" if ambiguous_sources or not target else "verified"), foreign_ts

    # По результатам проверки на изолированном Mihomo v1.19.34 корневой
    # node["history"] смешивает все URL подряд. Если extra содержит только
    # чужие URL (без ключа target), принадлежность оставшихся записей
    # к контрольной цели не подтверждена -> quality="unknown".
    has_foreign_extra = bool(foreign_ts) or any(
        url != target for url in extra.keys()
    )
    quality = (
        "unknown"
        if (ambiguous_sources or not target or has_foreign_extra)
        else "verified"
    )
    return base_hist, quality, foreign_ts


def parse_provider_snapshot(
    payload: Dict[str, Any],
    *,
    expected_target: Optional[str] = None,
    generation: Optional[str] = None,
    excluded_timestamps_ns: Optional[Iterable[int]] = None,
    ambiguous_sources: bool = False,
) -> ProviderParseResult:
    """Преобразует один снимок `/providers/proxies/{name}` в список событий."""
    provider_name = str(payload.get("name") or "")
    vehicle_type = str(payload.get("vehicleType") or "")
    provider_kind, skipped = _classify_provider(provider_name, vehicle_type)
    target = str(expected_target if expected_target is not None else (payload.get("testUrl") or ""))

    updated_at_ns: Optional[int] = None
    updated_raw = payload.get("updatedAt")
    if isinstance(updated_raw, str) and updated_raw.strip():
        try:
            updated_at_ns, _ = parse_rfc3339_utc_ns(updated_raw)
        except ValueError:
            updated_at_ns = None

    quota = parse_subscription_quota(payload.get("subscriptionInfo"))
    if skipped:
        return ProviderParseResult(
            provider_name=provider_name,
            provider_kind=provider_kind,
            vehicle_type=vehicle_type,
            skipped=True,
            target=target,
            updated_at_ns=updated_at_ns,
            quota=quota,
            events=[],
            node_count=0,
        )

    gen_value = generation if generation is not None else (
        str(updated_at_ns) if updated_at_ns is not None else "0"
    )
    excluded_set: Set[int] = set(excluded_timestamps_ns or ())

    proxies = payload.get("proxies")
    if not isinstance(proxies, list):
        proxies = []

    events: List[PassiveEvent] = []
    local_seen: Set[Tuple[str, str, str, str, int]] = set()

    for node in proxies:
        if not isinstance(node, dict):
            continue
        node_id = str(node.get("id") or "")
        node_name = str(node.get("name") or "")
        node_type = str(node.get("type") or "")
        if not node_name and not node_id:
            continue

        raw_hist, quality, foreign_ts = _extract_node_history(
            node, target, ambiguous_sources
        )
        for item in raw_hist:
            if not isinstance(item, dict) or "time" not in item:
                continue
            try:
                ts_ns, ts_utc = parse_rfc3339_utc_ns(item["time"])
            except ValueError:
                continue
            if ts_ns in excluded_set or ts_ns in foreign_ts:
                continue

            raw_delay = item.get("delay", 0)
            try:
                delay_ms = int(raw_delay)
            except (TypeError, ValueError):
                delay_ms = 0
            if delay_ms < 0:
                delay_ms = 0

            ev = PassiveEvent(
                source="passive_provider",
                provider_name=provider_name,
                provider_kind=provider_kind,
                node_id=node_id,
                node_name=node_name,
                node_type=node_type,
                generation=gen_value,
                check_kind="urltest",
                target=target,
                ts_utc_ns=ts_ns,
                ts_utc=ts_utc,
                ok=(delay_ms > 0),
                delay_ms=delay_ms,
                quality=quality,
            )
            key = ev.dedup_key()
            if key in local_seen:
                continue
            local_seen.add(key)
            events.append(ev)

    events.sort(key=lambda e: (e.ts_utc_ns, e.node_id, e.node_name))
    return ProviderParseResult(
        provider_name=provider_name,
        provider_kind=provider_kind,
        vehicle_type=vehicle_type,
        skipped=False,
        target=target,
        updated_at_ns=updated_at_ns,
        quota=quota,
        events=events,
        node_count=len(proxies),
    )


def parse_wg_proxies_snapshot(
    proxies_payload: Dict[str, Any],
    *,
    expected_target: str,
    generation: str = "0",
    excluded_timestamps_ns: Optional[Iterable[int]] = None,
    ambiguous_sources: bool = False,
) -> List[PassiveEvent]:
    """Извлекает пассивные события для прямых WireGuard-нод из `/proxies`."""
    proxies_map = proxies_payload.get("proxies")
    if not isinstance(proxies_map, dict):
        return []

    excluded_set: Set[int] = set(excluded_timestamps_ns or ())
    events: List[PassiveEvent] = []
    local_seen: Set[Tuple[str, str, str, str, int]] = set()

    for fallback_name, node in proxies_map.items():
        if not isinstance(node, dict):
            continue
        if node.get("type") != "WireGuard":
            continue
        node_id = str(node.get("id") or "")
        node_name = str(node.get("name") or fallback_name or "")
        raw_hist, quality, foreign_ts = _extract_node_history(
            node, expected_target, ambiguous_sources
        )
        for item in raw_hist:
            if not isinstance(item, dict) or "time" not in item:
                continue
            try:
                ts_ns, ts_utc = parse_rfc3339_utc_ns(item["time"])
            except ValueError:
                continue
            if ts_ns in excluded_set or ts_ns in foreign_ts:
                continue
            try:
                delay_ms = max(0, int(item.get("delay", 0)))
            except (TypeError, ValueError):
                delay_ms = 0
            ev = PassiveEvent(
                source="passive_wg",
                provider_name="wg",
                provider_kind="wg",
                node_id=node_id,
                node_name=node_name,
                node_type="WireGuard",
                generation=generation,
                check_kind="urltest",
                target=expected_target,
                ts_utc_ns=ts_ns,
                ts_utc=ts_utc,
                ok=(delay_ms > 0),
                delay_ms=delay_ms,
                quality=quality,
            )
            key = ev.dedup_key()
            if key in local_seen:
                continue
            local_seen.add(key)
            events.append(ev)

    events.sort(key=lambda e: (e.ts_utc_ns, e.node_id, e.node_name))
    return events


class PassiveCollector:
    """Накопительный дедупликатор пассивных обходов контроллера."""

    def __init__(self) -> None:
        self._seen: Set[Tuple[str, str, str, str, int]] = set()

    @property
    def seen_count(self) -> int:
        return len(self._seen)

    def prune_seen(self, max_keys: int) -> int:
        """Ограничивает множество виденных ключей, оставляя самые свежие по ts_utc_ns."""
        limit = max(1, int(max_keys))
        if len(self._seen) <= limit:
            return 0
        # Ключ имеет вид (source, provider_name, node_key, target, ts_utc_ns)
        ordered = sorted(self._seen, key=lambda k: k[4])
        drop_n = len(ordered) - limit
        self._seen = set(ordered[drop_n:])
        return drop_n

    def ingest_provider(
        self,
        payload: Dict[str, Any],
        *,
        expected_target: Optional[str] = None,
        generation: Optional[str] = None,
        excluded_timestamps_ns: Optional[Iterable[int]] = None,
        ambiguous_sources: bool = False,
    ) -> ProviderParseResult:
        parsed = parse_provider_snapshot(
            payload,
            expected_target=expected_target,
            generation=generation,
            excluded_timestamps_ns=excluded_timestamps_ns,
            ambiguous_sources=ambiguous_sources,
        )
        if parsed.skipped:
            return parsed

        fresh: List[PassiveEvent] = []
        for ev in parsed.events:
            key = ev.dedup_key()
            if key in self._seen:
                continue
            self._seen.add(key)
            fresh.append(ev)

        return ProviderParseResult(
            provider_name=parsed.provider_name,
            provider_kind=parsed.provider_kind,
            vehicle_type=parsed.vehicle_type,
            skipped=False,
            target=parsed.target,
            updated_at_ns=parsed.updated_at_ns,
            quota=parsed.quota,
            events=fresh,
            node_count=parsed.node_count,
        )

    def ingest_wg_proxies(
        self,
        proxies_payload: Dict[str, Any],
        *,
        expected_target: str,
        generation: str = "0",
        excluded_timestamps_ns: Optional[Iterable[int]] = None,
        ambiguous_sources: bool = False,
    ) -> List[PassiveEvent]:
        parsed = parse_wg_proxies_snapshot(
            proxies_payload,
            expected_target=expected_target,
            generation=generation,
            excluded_timestamps_ns=excluded_timestamps_ns,
            ambiguous_sources=ambiguous_sources,
        )
        fresh: List[PassiveEvent] = []
        for ev in parsed:
            key = ev.dedup_key()
            if key in self._seen:
                continue
            self._seen.add(key)
            fresh.append(ev)
        return fresh


def detect_generation_change(
    prev_ids: Iterable[str],
    curr_ids: Iterable[str],
) -> Tuple[bool, str]:
    """Определяет смену поколения провайдера по множеству id нод.

    На Mihomo v1.19.34 id - это случайный UUIDv4, который сохраняется при
    обновлении провайдера без изменений, но полностью пересоздаётся у всех нод
    при любом изменении подписки или перезапуске ядра.

    Возвращает `(changed, reason)`:
    - `(False, "initial")` - первый снимок (предыдущих id нет);
    - `(False, "unchanged")` - все прежние id сохранились;
    - `(True, "recreated")` - ни один прежний id не совпал (обновление/рестарт);
    - `(True, "partial_change")` - часть id изменилась.
    """
    prev_set = {str(x) for x in prev_ids if x}
    curr_set = {str(x) for x in curr_ids if x}
    if not prev_set:
        return False, "initial"
    if not curr_set:
        return False, "empty_snapshot"
    if prev_set == curr_set:
        return False, "unchanged"
    if prev_set.isdisjoint(curr_set):
        return True, "recreated"
    return True, "partial_change"
