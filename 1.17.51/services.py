#!/usr/bin/env python3
"""История сервисов по адресам (компоновка B), режимы групп и сравнение маршрутов.

Ключевые инварианты:
- каждый адрес внутри группы (например, ChatGPT и Claude в группе AI)
  имеет собственный ряд истории и собственный статус;
- группа `ok` только если ВСЕ её адреса подтверждённо `ok`;
- ячейка без данных (`unknown`) никогда не считается успешной;
- сравнение маршрутов ведёт раздельные ряды по `(group, url, route)`,
  прямой маршрут `DIRECT` допускается только при явном `allow_direct=True`.
"""

from dataclasses import dataclass
import json
import os
import tempfile
from typing import Dict, List, Optional, Sequence, Tuple


SERVICE_MODE_INTERVALS: Dict[str, Optional[int]] = {
    "frequent": 60,
    "normal": 300,
    "rare": 900,
    "manual": None,
}

COMPARE_MODES = ("off", "manual", "on_outage", "always")


def resolve_group_interval(mode: str, default_interval_s: int = 300) -> Optional[int]:
    """Возвращает интервал проверки группы в секундах (None для manual)."""
    m = str(mode or "inherit").lower()
    if m == "inherit":
        return int(default_interval_s)
    if m not in SERVICE_MODE_INTERVALS:
        raise ValueError(f"Неизвестный режим интервала группы: {mode!r}")
    return SERVICE_MODE_INTERVALS[m]


def compute_group_status(target_statuses: Sequence[str]) -> str:
    """Вычисляет агрегированный статус группы по статусам её адресов.

    - пусто или все `unknown` -> `unknown`;
    - все `ok` -> `ok`;
    - все `fail` -> `fail`;
    - есть `ok` и `fail` (например ChatGPT ok, Claude fail) -> `partial`;
    - есть `ok` и `unknown` (ячейка без данных!) -> `partial_unknown` (НЕ `ok`!).
    """
    if not target_statuses:
        return "unknown"
    norm = [s if s in ("ok", "fail", "unknown") else "unknown" for s in target_statuses]
    ok_cnt = sum(1 for s in norm if s == "ok")
    fail_cnt = sum(1 for s in norm if s == "fail")
    unk_cnt = sum(1 for s in norm if s == "unknown")
    total = len(norm)

    if ok_cnt == total:
        return "ok"
    if fail_cnt == total:
        return "fail"
    if unk_cnt == total:
        return "unknown"
    if fail_cnt > 0 and ok_cnt > 0:
        return "partial"
    if fail_cnt > 0 and unk_cnt > 0:
        return "fail"
    # Остаётся ok_cnt > 0 и unk_cnt > 0 (часть адресов без данных)
    return "partial_unknown"


@dataclass(frozen=True)
class ServiceSample:
    ts_s: int
    route: str
    status: str  # "ok" | "fail" | "unknown"
    delay_ms: Optional[int] = None

    def to_dict(self) -> Dict[str, object]:
        return {
            "ts": self.ts_s,
            "route": self.route,
            "status": self.status,
            "delay_ms": self.delay_ms,
        }


class ServiceHistoryTracker:
    """Отслеживает историю по адресам групп и раздельным маршрутам."""

    def __init__(self, *, max_slots: int = 48, allow_direct: bool = False) -> None:
        self.max_slots = max(1, int(max_slots))
        self.allow_direct = bool(allow_direct)
        # group_name -> {"mode": str, "compare_mode": str, "targets": {url: {"label": str, "routes": {route: [ServiceSample]}}}}
        self._groups: Dict[str, Dict[str, object]] = {}

    def register_group(
        self,
        group_name: str,
        targets: Sequence[Tuple[str, str]],
        *,
        mode: str = "inherit",
        compare_mode: str = "off",
    ) -> None:
        if compare_mode not in COMPARE_MODES:
            raise ValueError(f"Неизвестный режим сравнения маршрутов: {compare_mode!r}")
        resolve_group_interval(mode)
        grp = self._groups.setdefault(
            group_name,
            {"mode": mode, "compare_mode": compare_mode, "targets": {}},
        )
        grp["mode"] = mode
        grp["compare_mode"] = compare_mode
        tmap = grp["targets"]
        for label, url in targets:
            tmap.setdefault(url, {"label": label, "routes": {}})

    def record_sample(
        self,
        group_name: str,
        url: str,
        *,
        route: str,
        ts_s: int,
        status: Optional[str],
        delay_ms: Optional[int] = None,
    ) -> bool:
        """Записывает точку в ряд `(group_name, url, route)`.

        Возвращает False, если маршрут `DIRECT` запрещён (`allow_direct=False`).
        Пустой/неизвестный `status` всегда сохраняется как `"unknown"`, никогда не `"ok"`.
        """
        if str(route).upper() == "DIRECT" and not self.allow_direct:
            return False
        grp = self._groups.get(group_name)
        if grp is None:
            return False
        tmap = grp["targets"]
        if url not in tmap:
            tmap[url] = {"label": url, "routes": {}}
        norm_status = status if status in ("ok", "fail", "unknown") else "unknown"
        if norm_status != "ok":
            delay_val = None
        else:
            delay_val = int(delay_ms) if delay_ms is not None and delay_ms > 0 else None
        sample = ServiceSample(ts_s=int(ts_s), route=route, status=norm_status, delay_ms=delay_val)
        routes = tmap[url]["routes"]
        series: List[ServiceSample] = routes.setdefault(route, [])
        series.append(sample)
        if len(series) > self.max_slots:
            del series[: len(series) - self.max_slots]
        return True

    def snapshot(self, *, primary_route_by_group: Optional[Dict[str, str]] = None) -> List[Dict[str, object]]:
        """Формирует срез для API и UI компоновки B."""
        primary_map = primary_route_by_group or {}
        out: List[Dict[str, object]] = []
        for gname in sorted(self._groups.keys()):
            grp = self._groups[gname]
            primary_route = primary_map.get(gname)
            targets_out: List[Dict[str, object]] = []
            target_statuses: List[str] = []

            for url, tinfo in grp["targets"].items():
                routes_dict: Dict[str, List[Dict[str, object]]] = {}
                latest_status = "unknown"
                latest_delay: Optional[int] = None

                for rname, samples in sorted(tinfo["routes"].items()):
                    routes_dict[rname] = [s.to_dict() for s in samples]
                    if samples and (primary_route is None or rname == primary_route):
                        latest_status = samples[-1].status
                        latest_delay = samples[-1].delay_ms

                target_statuses.append(latest_status)
                targets_out.append({
                    "label": tinfo["label"],
                    "url": url,
                    "status": latest_status,
                    "delay_ms": latest_delay,
                    "routes": routes_dict,
                })

            out.append({
                "group": gname,
                "mode": grp["mode"],
                "compare_mode": grp["compare_mode"],
                "status": compute_group_status(target_statuses),
                "targets": targets_out,
            })
        return out


def save_services_snapshot(data_dir: str, groups_snapshot: Sequence[Dict[str, object]]) -> str:
    os.makedirs(data_dir, exist_ok=True)
    target = os.path.join(data_dir, "services_state.json")
    fd, tmp_path = tempfile.mkstemp(prefix=".mst-svc-", suffix=".tmp", dir=data_dir)
    try:
        payload = json.dumps(list(groups_snapshot), ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        with os.fdopen(fd, "wb") as fh:
            fh.write(payload)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_path, target)
    finally:
        if os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
    return target
