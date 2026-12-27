#!/usr/bin/env python3
"""Подтверждение сбоя/восстановления и корреляция родительских инцидентов.

Поддерживает:
- состояния объекта: `unknown`, `ok`, `rechecking`, `confirmed_down`, `recovering`;
- защиту от самоподтверждения одного снимка (одинаковый `ts_s` игнорируется);
- начало подтверждённого сбоя по первой ошибке (`started_at_s`), отдельное
  время подтверждения (`confirmed_at_s`) и закрытие по первому устойчивому успеху;
- различение причин: общее падение сети (`network_down`), отдельный отказ DNS
  (`dns_failure`), сбой контрольного адреса (`control_url_failure`) и
  независимая проблема ноды (`node_failure`);
- объединение массовых отказов в родительский инцидент с подавлением каскада.
"""

from dataclasses import dataclass, field
import uuid
from typing import Dict, List, Optional, Sequence, Set


@dataclass
class ObjectTracker:
    object_id: str
    kind: str  # "infra" | "node" | "service"
    state: str = "unknown"
    fail_streak: int = 0
    ok_streak: int = 0
    first_fail_ts: Optional[int] = None
    first_ok_ts: Optional[int] = None
    last_ts: Optional[int] = None
    active_incident_id: Optional[str] = None


@dataclass
class CorrelatedIncident:
    incident_id: str
    root_cause: str  # network_down | dns_failure | control_url_failure | node_failure | service_failure
    scope: str       # infra | node | service
    severity: str    # crit | warn
    object_id: str
    started_at_s: int
    confirmed_at_s: int
    resolved_at_s: Optional[int] = None
    parent_id: Optional[str] = None
    affected: List[str] = field(default_factory=list)
    suppressed_count: int = 0
    summary: str = ""
    evidence: List[str] = field(default_factory=list)

    def to_dict(self) -> Dict[str, object]:
        return {
            "id": self.incident_id,
            "root_cause": self.root_cause,
            "scope": self.scope,
            "severity": self.severity,
            "object_id": self.object_id,
            "started_at_s": self.started_at_s,
            "confirmed_at_s": self.confirmed_at_s,
            "resolved_at_s": self.resolved_at_s,
            "parent_id": self.parent_id,
            "affected": list(self.affected),
            "suppressed_count": self.suppressed_count,
            "summary": self.summary,
            "evidence": list(self.evidence),
        }


class IncidentEngine:
    """Машина подтверждения, восстановления и родительской корреляции."""

    def __init__(
        self,
        *,
        confirm_fail_threshold: int = 3,
        confirm_ok_threshold: int = 2,
        control_url_min_nodes: int = 3,
    ) -> None:
        self.confirm_fail_threshold = max(1, int(confirm_fail_threshold))
        self.confirm_ok_threshold = max(1, int(confirm_ok_threshold))
        self.control_url_min_nodes = max(2, int(control_url_min_nodes))
        self._trackers: Dict[str, ObjectTracker] = {}
        self._incidents: Dict[str, CorrelatedIncident] = {}
        self._active_parent_by_cause: Dict[str, str] = {}
        # (target_url) -> множество нод, где URL сейчас в сбое / успехе
        self._target_fail_nodes: Dict[str, Set[str]] = {}
        self._target_ok_nodes: Dict[str, Set[str]] = {}

    def _tracker(self, object_id: str, kind: str) -> ObjectTracker:
        tr = self._trackers.get(object_id)
        if tr is None:
            tr = ObjectTracker(object_id=object_id, kind=kind)
            self._trackers[object_id] = tr
        return tr

    def active_parent_incident(self) -> Optional[CorrelatedIncident]:
        for cause in ("network_down", "dns_failure", "control_url_failure"):
            inc_id = self._active_parent_by_cause.get(cause)
            if inc_id and inc_id in self._incidents and self._incidents[inc_id].resolved_at_s is None:
                return self._incidents[inc_id]
        return None

    def observe(
        self,
        *,
        object_id: str,
        kind: str,
        ts_s: int,
        ok: bool,
        target_url: str = "",
        alt_target_ok: Optional[bool] = None,
        detail: str = "",
    ) -> Optional[CorrelatedIncident]:
        """Обрабатывает одно наблюдение; возвращает открытый/обновлённый инцидент или None."""
        tr = self._tracker(object_id, kind)
        # Один и тот же снимок не может подтвердить сам себя
        if tr.last_ts is not None and ts_s <= tr.last_ts:
            return None
        tr.last_ts = int(ts_s)

        if kind == "node" and target_url:
            if ok:
                self._target_ok_nodes.setdefault(target_url, set()).add(object_id)
                self._target_fail_nodes.setdefault(target_url, set()).discard(object_id)
            else:
                self._target_fail_nodes.setdefault(target_url, set()).add(object_id)
                self._target_ok_nodes.setdefault(target_url, set()).discard(object_id)

        if ok:
            tr.fail_streak = 0
            tr.first_fail_ts = None
            if tr.state in ("confirmed_down", "recovering"):
                if tr.ok_streak == 0:
                    tr.first_ok_ts = int(ts_s)
                tr.ok_streak += 1
                if tr.ok_streak >= self.confirm_ok_threshold:
                    tr.state = "ok"
                    resolved_ts = tr.first_ok_ts if tr.first_ok_ts is not None else int(ts_s)
                    inc = self._resolve_for_tracker(tr, resolved_ts)
                    tr.first_ok_ts = None
                    return inc
                tr.state = "recovering"
                return None
            tr.state = "ok"
            tr.ok_streak += 1
            return None

        # Ошибка наблюдения
        tr.ok_streak = 0
        tr.first_ok_ts = None
        if tr.fail_streak == 0:
            tr.first_fail_ts = int(ts_s)
        tr.fail_streak += 1

        if tr.fail_streak < self.confirm_fail_threshold:
            if tr.state != "confirmed_down":
                tr.state = "rechecking"
            return None

        # Подтверждённый сбой
        tr.state = "confirmed_down"
        started_ts = tr.first_fail_ts if tr.first_fail_ts is not None else int(ts_s)
        return self._open_or_attach_incident(
            tr,
            started_ts=started_ts,
            confirmed_ts=int(ts_s),
            target_url=target_url,
            alt_target_ok=alt_target_ok,
            detail=detail,
        )

    def _open_or_attach_incident(
        self,
        tr: ObjectTracker,
        *,
        started_ts: int,
        confirmed_ts: int,
        target_url: str,
        alt_target_ok: Optional[bool],
        detail: str,
    ) -> CorrelatedIncident:
        if tr.active_incident_id and tr.active_incident_id in self._incidents:
            existing = self._incidents[tr.active_incident_id]
            if existing.resolved_at_s is None:
                return existing

        # 1. Инфраструктурные родительские инциденты
        if tr.kind == "infra":
            if tr.object_id in ("internet", "network"):
                cause, sev, title = "network_down", "crit", "Общее падение сети (интернет недоступен)"
            elif tr.object_id == "dns":
                cause, sev, title = "dns_failure", "crit", "Отдельный отказ локального DNS"
            else:
                cause, sev, title = "infra_failure", "crit", f"Сбой инфраструктуры: {tr.object_id}"
            inc = self._create_parent(
                cause=cause,
                object_id=tr.object_id,
                severity=sev,
                started_ts=started_ts,
                confirmed_ts=confirmed_ts,
                summary=title,
                evidence=detail or f"{tr.object_id} подтверждён в отказе",
            )
            tr.active_incident_id = inc.incident_id
            return inc

        # 2. Если уже открыт глобальный родительский инцидент (сеть или DNS) -
        # подавляем каскад и прикрепляем объект к родителю
        parent = self.active_parent_incident()
        if parent is not None and parent.root_cause in ("network_down", "dns_failure"):
            if tr.object_id not in parent.affected:
                parent.affected.append(tr.object_id)
            parent.suppressed_count += 1
            tr.active_incident_id = parent.incident_id
            return parent

        # 3. Проверка сбоя контрольного адреса: один URL отказал на >= N нодах,
        # но альтернативная цель на них работает (alt_target_ok=True)
        if tr.kind == "node" and target_url and alt_target_ok is True:
            failed_nodes = self._target_fail_nodes.get(target_url, set())
            if len(failed_nodes) >= self.control_url_min_nodes:
                inc = self._create_parent(
                    cause="control_url_failure",
                    object_id=target_url,
                    severity="warn",
                    started_ts=started_ts,
                    confirmed_ts=confirmed_ts,
                    summary=f"Сбой контрольного адреса {target_url} (альтернативная цель отвечает)",
                    evidence=f"Отказ {target_url} на {len(failed_nodes)} нодах при живой альтернативе",
                )
                for nid in sorted(failed_nodes):
                    if nid not in inc.affected:
                        inc.affected.append(nid)
                inc.suppressed_count += 1
                tr.active_incident_id = inc.incident_id
                return inc

        # 4. Независимая проблема отдельной ноды или сервиса
        cause = "node_failure" if tr.kind == "node" else "service_failure"
        sev = "warn" if tr.kind == "node" else "crit"
        summary = (
            f"Независимый сбой ноды {tr.object_id}"
            if tr.kind == "node"
            else f"Недоступен сервис {tr.object_id}"
        )
        inc_id = "inc-" + uuid.uuid4().hex[:10]
        inc = CorrelatedIncident(
            incident_id=inc_id,
            root_cause=cause,
            scope=tr.kind,
            severity=sev,
            object_id=tr.object_id,
            started_at_s=started_ts,
            confirmed_at_s=confirmed_ts,
            affected=[tr.object_id],
            summary=summary,
            evidence=[detail] if detail else [],
        )
        self._incidents[inc_id] = inc
        tr.active_incident_id = inc_id
        return inc

    def _create_parent(
        self,
        *,
        cause: str,
        object_id: str,
        severity: str,
        started_ts: int,
        confirmed_ts: int,
        summary: str,
        evidence: str,
    ) -> CorrelatedIncident:
        existing_id = self._active_parent_by_cause.get(cause)
        if existing_id and existing_id in self._incidents:
            ex = self._incidents[existing_id]
            if ex.resolved_at_s is None:
                return ex
        inc_id = "inc-" + uuid.uuid4().hex[:10]
        inc = CorrelatedIncident(
            incident_id=inc_id,
            root_cause=cause,
            scope="infra",
            severity=severity,
            object_id=object_id,
            started_at_s=started_ts,
            confirmed_at_s=confirmed_ts,
            affected=[object_id],
            summary=summary,
            evidence=[evidence] if evidence else [],
        )
        self._incidents[inc_id] = inc
        self._active_parent_by_cause[cause] = inc_id
        return inc

    def _resolve_for_tracker(self, tr: ObjectTracker, resolved_ts: int) -> Optional[CorrelatedIncident]:
        inc_id = tr.active_incident_id
        tr.active_incident_id = None
        if not inc_id or inc_id not in self._incidents:
            return None
        inc = self._incidents[inc_id]
        # Дочерний объект не закрывает родительский инцидент
        if inc.object_id != tr.object_id:
            return None
        if inc.resolved_at_s is None:
            inc.resolved_at_s = resolved_ts
            if self._active_parent_by_cause.get(inc.root_cause) == inc.incident_id:
                del self._active_parent_by_cause[inc.root_cause]
        return inc

    def list_incidents(self, *, active_only: bool = False) -> List[CorrelatedIncident]:
        items = list(self._incidents.values())
        if active_only:
            items = [i for i in items if i.resolved_at_s is None]
        items.sort(key=lambda i: (i.started_at_s, i.incident_id), reverse=True)
        return items

    def tracker_state(self, object_id: str) -> str:
        tr = self._trackers.get(object_id)
        return tr.state if tr is not None else "unknown"
