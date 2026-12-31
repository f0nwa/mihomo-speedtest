#!/usr/bin/env python3
"""Ручные проверки адресов, групп, матрицы и сравнения маршрутов.

История ручных запусков хранится в отдельном файле `manual_history.json`
с пометкой `source="manual"` и никогда не попадает в фоновый ряд uptime.
Поддерживаются лимиты числа проверок и времени, отмена и повтор запуска.
"""

from dataclasses import dataclass
import json
import os
import tempfile
import time
import uuid
from typing import Callable, Dict, List, Optional, Sequence, Tuple


@dataclass(frozen=True)
class ManualRunRecord:
    run_id: str
    source: str  # всегда "manual"
    kind: str    # "single_url" | "group" | "matrix" | "route_compare"
    started_at_s: int
    finished_at_s: int
    cancelled: bool
    truncated_reason: Optional[str]
    params: Dict[str, object]
    items: List[Dict[str, object]]

    def to_dict(self) -> Dict[str, object]:
        return {
            "run_id": self.run_id,
            "source": self.source,
            "kind": self.kind,
            "started_at_s": self.started_at_s,
            "finished_at_s": self.finished_at_s,
            "cancelled": self.cancelled,
            "truncated_reason": self.truncated_reason,
            "params": self.params,
            "items": self.items,
        }

    @classmethod
    def from_dict(cls, data: Dict[str, object]) -> "ManualRunRecord":
        return cls(
            run_id=str(data["run_id"]),
            source="manual",
            kind=str(data["kind"]),
            started_at_s=int(data["started_at_s"]),
            finished_at_s=int(data["finished_at_s"]),
            cancelled=bool(data.get("cancelled", False)),
            truncated_reason=(None if data.get("truncated_reason") is None else str(data.get("truncated_reason"))),
            params=dict(data.get("params") or {}),
            items=list(data.get("items") or []),
        )


class ManualCheckRunner:
    """Исполнитель и отдельное хранилище ручных проверок (вне uptime)."""

    def __init__(
        self,
        data_dir: str,
        *,
        max_history: int = 100,
        now_fn: Callable[[], float] = time.time,
        mono_fn: Callable[[], float] = time.monotonic,
    ) -> None:
        self.data_dir = os.path.abspath(data_dir)
        os.makedirs(self.data_dir, exist_ok=True)
        self.history_path = os.path.join(self.data_dir, "manual_history.json")
        self.max_history = max(1, int(max_history))
        self._now = now_fn
        self._mono = mono_fn

    def load_history(self) -> List[ManualRunRecord]:
        if not os.path.exists(self.history_path):
            return []
        try:
            with open(self.history_path, "r", encoding="utf-8") as fh:
                raw = json.load(fh)
            if not isinstance(raw, list):
                return []
            return [ManualRunRecord.from_dict(x) for x in raw if isinstance(x, dict)]
        except (OSError, ValueError, KeyError):
            return []

    def _save_record(self, rec: ManualRunRecord) -> None:
        items = self.load_history()
        items.append(rec)
        if len(items) > self.max_history:
            items = items[-self.max_history:]
        fd, tmp_path = tempfile.mkstemp(prefix=".mst-man-", suffix=".tmp", dir=self.data_dir)
        try:
            payload = json.dumps([i.to_dict() for i in items], ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            with os.fdopen(fd, "wb") as fh:
                fh.write(payload)
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(tmp_path, self.history_path)
        finally:
            if os.path.exists(tmp_path):
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass

    def run_checks(
        self,
        *,
        kind: str,
        pairs: Sequence[Tuple[str, str]],  # (route, url)
        probe_fn: Callable[[str, str], Tuple[str, Optional[int], str]],
        max_checks: int = 30,
        budget_s: float = 20.0,
        cancel_fn: Optional[Callable[[], bool]] = None,
        allow_direct: bool = False,
    ) -> ManualRunRecord:
        """Выполняет набор ручных проверок с лимитами, отменой и записью в manual_history."""
        started_s = int(self._now())
        t0 = self._mono()
        deadline = t0 + max(0.01, float(budget_s))
        limit = max(1, int(max_checks))

        items: List[Dict[str, object]] = []
        cancelled = False
        truncated_reason: Optional[str] = None

        for idx, (route, url) in enumerate(pairs):
            if idx >= limit:
                truncated_reason = "check_limit"
                break
            if cancel_fn is not None and cancel_fn():
                cancelled = True
                truncated_reason = "cancelled"
                break
            if self._mono() >= deadline:
                truncated_reason = "time_budget"
                break

            if str(route).upper() == "DIRECT" and not allow_direct:
                items.append({
                    "route": route,
                    "url": url,
                    "status": "disabled",
                    "delay_ms": None,
                    "detail": "DIRECT закрыт по умолчанию",
                })
                continue

            st, d_ms, detail = probe_fn(route, url)
            items.append({
                "route": route,
                "url": url,
                "status": st if st in ("ok", "fail", "unknown", "unsupported") else "unknown",
                "delay_ms": d_ms if (st == "ok" and isinstance(d_ms, int) and d_ms > 0) else None,
                "detail": str(detail or ""),
            })

        rec = ManualRunRecord(
            run_id="man-" + uuid.uuid4().hex[:10],
            source="manual",
            kind=kind,
            started_at_s=started_s,
            finished_at_s=int(self._now()),
            cancelled=cancelled,
            truncated_reason=truncated_reason,
            params={
                "pairs": [[r, u] for r, u in pairs],
                "max_checks": limit,
                "budget_s": budget_s,
                "allow_direct": allow_direct,
            },
            items=items,
        )
        self._save_record(rec)
        return rec

    def rerun(
        self,
        run_id: str,
        *,
        probe_fn: Callable[[str, str], Tuple[str, Optional[int], str]],
        cancel_fn: Optional[Callable[[], bool]] = None,
    ) -> Optional[ManualRunRecord]:
        """Повторяет ранее сохранённый ручной запуск по `run_id`."""
        prev = next((r for r in self.load_history() if r.run_id == run_id), None)
        if prev is None:
            return None
        pairs = [(str(p[0]), str(p[1])) for p in (prev.params.get("pairs") or [])]
        return self.run_checks(
            kind=prev.kind,
            pairs=pairs,
            probe_fn=probe_fn,
            max_checks=int(prev.params.get("max_checks", 30)),
            budget_s=float(prev.params.get("budget_s", 20.0)),
            cancel_fn=cancel_fn,
            allow_direct=bool(prev.params.get("allow_direct", False)),
        )
