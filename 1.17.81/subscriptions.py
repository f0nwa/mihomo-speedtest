#!/usr/bin/env python3
"""Сравнение подписок, квоты, отслеживание изменений состава и архив нод.

Инварианты:
- производные провайдеры (`File`/`fast`, `Compatible`) не увеличивают состав подписок;
- отсутствие `subscriptionInfo` или `Total <= 0` отображается как `no_data` («Нет данных»);
- ошибка API или пустой аварийный ответ никогда не удаляют и не архивируют состав;
- переименование (совпал отпечаток сервера) и замена сервера (изменился отпечаток)
  различаются; при замене сервера или неоднозначности пользовательские исключения
  не переносятся автоматически.
"""

from dataclasses import dataclass, field
import json
import os
import tempfile
from typing import Dict, List, Optional, Sequence, Tuple


@dataclass
class TrackedSubNode:
    record_id: str
    name: str
    node_type: str
    lifecycle: str = "active"  # new | active | archived
    server_fingerprint: Optional[str] = None
    prev_record_id: Optional[str] = None
    excluded: bool = False
    priority: int = 0
    last_ok: Optional[bool] = None
    last_delay_ms: Optional[int] = None
    generation: int = 1
    history_events: List[str] = field(default_factory=list)

    def to_dict(self) -> Dict[str, object]:
        return {
            "record_id": self.record_id,
            "name": self.name,
            "node_type": self.node_type,
            "lifecycle": self.lifecycle,
            "prev_record_id": self.prev_record_id,
            "excluded": self.excluded,
            "priority": self.priority,
            "last_ok": self.last_ok,
            "last_delay_ms": self.last_delay_ms,
            "generation": self.generation,
            "history_events": list(self.history_events[-10:]),
        }


def format_quota(raw_quota: Optional[Dict[str, object]]) -> Dict[str, object]:
    """Нормализует квоту; отсутствие данных или Total<=0 -> status='no_data'."""
    if not isinstance(raw_quota, dict) or not raw_quota:
        return {"status": "no_data"}

    def _opt(k: str) -> Optional[int]:
        v = raw_quota.get(k)
        if v is None or isinstance(v, bool):
            return None
        try:
            return int(v)
        except (TypeError, ValueError):
            return None

    up = _opt("Upload")
    down = _opt("Download")
    total = _opt("Total")
    expire = _opt("Expire")

    if (total is None or total <= 0) and (expire is None or expire <= 0):
        return {"status": "no_data"}

    used = (up or 0) + (down or 0)
    remaining = max(0, total - used) if (total is not None and total > 0) else None
    used_pct = round((used / float(total)) * 100.0, 1) if (total is not None and total > 0) else None
    return {
        "status": "ok",
        "upload_bytes": up,
        "download_bytes": down,
        "used_bytes": used,
        "total_bytes": total if (total is not None and total > 0) else None,
        "remaining_bytes": remaining,
        "used_pct": used_pct,
        "expire_ts": expire if (expire is not None and expire > 0) else None,
    }


class SubscriptionTracker:
    """Отслеживает состав, квоты, архив и изменения подписок."""

    def __init__(self) -> None:
        self._subs: Dict[str, Dict[str, object]] = {}
        self._rec_seq: int = 1

    def _new_record_id(self, sub_name: str) -> str:
        rid = f"{sub_name}-{self._rec_seq}"
        self._rec_seq += 1
        return rid

    def set_node_policy(
        self,
        sub_name: str,
        record_id: str,
        *,
        excluded: Optional[bool] = None,
        priority: Optional[int] = None,
    ) -> bool:
        sub = self._subs.get(sub_name)
        if not sub:
            return False
        node: Optional[TrackedSubNode] = sub["nodes"].get(record_id)
        if node is None:
            return False
        if excluded is not None:
            node.excluded = bool(excluded)
        if priority is not None:
            node.priority = int(priority)
        return True

    def record_api_error(self, sub_name: str, error_text: str) -> None:
        """Фиксирует ошибку обновления подписки без удаления её состава."""
        sub = self._subs.setdefault(
            sub_name,
            {"name": sub_name, "nodes": {}, "quota": {"status": "no_data"}, "last_error": None, "changes": []},
        )
        sub["last_error"] = str(error_text)

    def update_from_snapshot(
        self,
        sub_name: str,
        *,
        vehicle_type: str,
        nodes: Sequence[Dict[str, object]],
        subscription_info: Optional[Dict[str, object]] = None,
        confirmed_empty: bool = False,
    ) -> Dict[str, object]:
        """Обновляет состав подписки по снимку.

        Не-HTTP провайдеры (`File`/`fast`, `Compatible`) игнорируются.
        Пустой аварийный ответ (без `confirmed_empty=True`) при наличии прежнего
        состава трактуется как ошибка и НЕ удаляет ноды.
        """
        if vehicle_type != "HTTP":
            return {"ignored": True, "reason": f"non_http:{vehicle_type}"}

        sub = self._subs.setdefault(
            sub_name,
            {"name": sub_name, "nodes": {}, "quota": {"status": "no_data"}, "last_error": None, "changes": []},
        )
        existing: Dict[str, TrackedSubNode] = sub["nodes"]

        # Защита от пустого аварийного ответа
        if not nodes and existing and not confirmed_empty:
            sub["last_error"] = "empty_snapshot_rejected"
            return {"ignored": True, "reason": "empty_snapshot_rejected"}

        sub["last_error"] = None
        sub["quota"] = format_quota(subscription_info)
        changes: List[Dict[str, object]] = []

        # Индексы для сопоставления (только в рамках этой же подписки!)
        by_fp: Dict[str, List[TrackedSubNode]] = {}
        by_name: Dict[str, List[TrackedSubNode]] = {}
        for rec in existing.values():
            if rec.server_fingerprint:
                by_fp.setdefault(rec.server_fingerprint, []).append(rec)
            by_name.setdefault(rec.name, []).append(rec)

        matched_rids = set()

        for item in nodes:
            n_name = str(item.get("name") or "")
            n_type = str(item.get("type") or "")
            fp_raw = item.get("server_fingerprint")
            fp = str(fp_raw) if fp_raw else None
            ok = item.get("alive") if isinstance(item.get("alive"), bool) else None
            delay = item.get("delay_ms")
            delay_val = int(delay) if isinstance(delay, (int, float)) and delay > 0 else None

            # 1. Однозначное совпадение по отпечатку сервера (включая переименование!)
            if fp and fp in by_fp and len(by_fp[fp]) == 1 and by_fp[fp][0].record_id not in matched_rids:
                rec = by_fp[fp][0]
                matched_rids.add(rec.record_id)
                if rec.lifecycle == "archived":
                    rec.history_events.append("returned_from_archive")
                    changes.append({"event": "returned", "name": n_name, "record_id": rec.record_id})
                if rec.name != n_name:
                    old_name = rec.name
                    rec.name = n_name
                    rec.history_events.append(f"renamed:{old_name}->{n_name}")
                    changes.append({"event": "renamed", "old_name": old_name, "new_name": n_name, "record_id": rec.record_id})
                rec.lifecycle = "active"
                rec.node_type = n_type
                rec.last_ok = ok
                rec.last_delay_ms = delay_val
                continue

            # 2. Совпадение по имени
            name_matches = [r for r in by_name.get(n_name, []) if r.record_id not in matched_rids]
            if len(name_matches) == 1:
                rec = name_matches[0]
                # Если у обеих сторон есть отпечаток и они РАЗНЫЕ -> подтверждённая замена сервера!
                if fp and rec.server_fingerprint and fp != rec.server_fingerprint:
                    rec.lifecycle = "archived"
                    rec.history_events.append("replaced_by_new_server")
                    new_rid = self._new_record_id(sub_name)
                    new_rec = TrackedSubNode(
                        record_id=new_rid,
                        name=n_name,
                        node_type=n_type,
                        lifecycle="new",
                        server_fingerprint=fp,
                        prev_record_id=rec.record_id,
                        excluded=False,  # исключения НЕ переносятся при замене сервера!
                        priority=0,
                        last_ok=ok,
                        last_delay_ms=delay_val,
                        generation=rec.generation + 1,
                        history_events=[f"server_replaced_from:{rec.record_id}"],
                    )
                    existing[new_rid] = new_rec
                    matched_rids.add(new_rid)
                    matched_rids.add(rec.record_id)
                    changes.append({"event": "server_replaced", "name": n_name, "old_id": rec.record_id, "new_id": new_rid})
                    continue

                # Если отпечатков нет вообще -> сопоставляем только при однозначности имени;
                # если у прежней записи был отпечаток, а у новой нет -> неоднозначно, не переносим исключения!
                if rec.server_fingerprint and not fp:
                    new_rid = self._new_record_id(sub_name)
                    new_rec = TrackedSubNode(
                        record_id=new_rid,
                        name=n_name,
                        node_type=n_type,
                        lifecycle="new",
                        server_fingerprint=None,
                        excluded=False,
                        priority=0,
                        last_ok=ok,
                        last_delay_ms=delay_val,
                        history_events=["ambiguous_new_record"],
                    )
                    existing[new_rid] = new_rec
                    matched_rids.add(new_rid)
                    changes.append({"event": "ambiguous", "name": n_name, "new_id": new_rid})
                    continue

                matched_rids.add(rec.record_id)
                if rec.lifecycle == "archived":
                    rec.history_events.append("returned_from_archive")
                    changes.append({"event": "returned", "name": n_name, "record_id": rec.record_id})
                rec.lifecycle = "active"
                rec.node_type = n_type
                rec.last_ok = ok
                rec.last_delay_ms = delay_val
                continue

            # 3. Новая запись (или неоднозначный дубль имени -> создаём отдельную запись без переноса исключений)
            new_rid = self._new_record_id(sub_name)
            ev_kind = "ambiguous" if len(name_matches) > 1 else "added"
            new_rec = TrackedSubNode(
                record_id=new_rid,
                name=n_name,
                node_type=n_type,
                lifecycle="new",
                server_fingerprint=fp,
                excluded=False,
                priority=0,
                last_ok=ok,
                last_delay_ms=delay_val,
                history_events=[ev_kind],
            )
            existing[new_rid] = new_rec
            matched_rids.add(new_rid)
            changes.append({"event": ev_kind, "name": n_name, "record_id": new_rid})

        # Отсутствующие в успешном обновлении ноды переходят в архив
        for rid, rec in existing.items():
            if rid not in matched_rids and rec.lifecycle != "archived":
                rec.lifecycle = "archived"
                rec.history_events.append("archived")
                changes.append({"event": "archived", "name": rec.name, "record_id": rid})

        sub["changes"] = (sub["changes"] + changes)[-50:]
        return {"ignored": False, "changes": changes}

    def compare_subscriptions(self) -> List[Dict[str, object]]:
        """Возвращает сравнительную сводку по всем HTTP-подпискам."""
        out: List[Dict[str, object]] = []
        for sname in sorted(self._subs.keys()):
            sub = self._subs[sname]
            nodes: List[TrackedSubNode] = list(sub["nodes"].values())
            active = [n for n in nodes if n.lifecycle != "archived"]
            archived = [n for n in nodes if n.lifecycle == "archived"]
            alive = [n for n in active if n.last_ok is True]
            delays = [n.last_delay_ms for n in alive if isinstance(n.last_delay_ms, int) and n.last_delay_ms > 0]
            avg_delay = round(sum(delays) / float(len(delays)), 1) if delays else None
            out.append({
                "name": sname,
                "active_count": len(active),
                "archived_count": len(archived),
                "alive_count": len(alive),
                "avg_delay_ms": avg_delay,
                "quota": sub["quota"],
                "last_error": sub["last_error"],
                "changes_count": len(sub["changes"]),
                "nodes": [n.to_dict() for n in sorted(nodes, key=lambda x: (x.lifecycle == "archived", x.name))],
            })
        return out


def save_subscriptions_snapshot(data_dir: str, summary: Sequence[Dict[str, object]]) -> str:
    os.makedirs(data_dir, exist_ok=True)
    target = os.path.join(data_dir, "subscriptions_state.json")
    fd, tmp_path = tempfile.mkstemp(prefix=".mst-sub-", suffix=".tmp", dir=data_dir)
    try:
        payload = json.dumps(list(summary), ensure_ascii=False, separators=(",", ":")).encode("utf-8")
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
