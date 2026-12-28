#!/usr/bin/env python3
"""Пользовательские метаданные нод: метки, заметки, избранное, паузы, приоритеты, исключения.

Хранятся отдельно от подписок в `node_prefs.json` и не изменяют боевые группы.
Поддерживают временный срок исключения, массовые действия, сохранение при
возвращении из архива и защиту от конфликта идентичности при смене сервера.
"""

from dataclasses import dataclass, field
import json
import os
import tempfile
import time
from typing import Callable, Dict, Iterable, List, Optional, Sequence, Tuple


@dataclass
class NodePreference:
    record_id: str
    server_fingerprint: Optional[str] = None
    favorite: bool = False
    priority: int = 0
    tags: List[str] = field(default_factory=list)
    note: str = ""
    excluded: bool = False
    exclude_until_s: Optional[int] = None
    pause_extra_checks: bool = False
    mute_notifications: bool = False

    def is_excluded_at(self, now_s: int) -> bool:
        if not self.excluded:
            return False
        if self.exclude_until_s is not None and int(now_s) >= self.exclude_until_s:
            return False
        return True

    def to_dict(self) -> Dict[str, object]:
        return {
            "record_id": self.record_id,
            "server_fingerprint": self.server_fingerprint,
            "favorite": self.favorite,
            "priority": self.priority,
            "tags": sorted(set(self.tags)),
            "note": self.note,
            "excluded": self.excluded,
            "exclude_until_s": self.exclude_until_s,
            "pause_extra_checks": self.pause_extra_checks,
            "mute_notifications": self.mute_notifications,
        }

    @classmethod
    def from_dict(cls, data: Dict[str, object]) -> "NodePreference":
        until = data.get("exclude_until_s")
        fp = data.get("server_fingerprint")
        return cls(
            record_id=str(data["record_id"]),
            server_fingerprint=(None if fp is None else str(fp)),
            favorite=bool(data.get("favorite", False)),
            priority=int(data.get("priority", 0)),
            tags=[str(t) for t in (data.get("tags") or []) if str(t).strip()],
            note=str(data.get("note") or ""),
            excluded=bool(data.get("excluded", False)),
            exclude_until_s=(None if until is None else int(until)),
            pause_extra_checks=bool(data.get("pause_extra_checks", False)),
            mute_notifications=bool(data.get("mute_notifications", False)),
        )


class NodePrefsStore:
    """Атомарное хранилище пользовательских настроек нод."""

    def __init__(self, data_dir: str, *, now_fn: Callable[[], float] = time.time) -> None:
        self.data_dir = os.path.abspath(data_dir)
        os.makedirs(self.data_dir, exist_ok=True)
        self.path = os.path.join(self.data_dir, "node_prefs.json")
        self._now = now_fn

    def load_all(self) -> Dict[str, NodePreference]:
        if not os.path.exists(self.path):
            return {}
        try:
            with open(self.path, "r", encoding="utf-8") as fh:
                raw = json.load(fh)
            if not isinstance(raw, dict):
                return {}
            return {
                str(k): NodePreference.from_dict(v)
                for k, v in raw.items()
                if isinstance(v, dict)
            }
        except (OSError, ValueError, KeyError):
            return {}

    def _save_all(self, prefs: Dict[str, NodePreference]) -> None:
        fd, tmp_path = tempfile.mkstemp(prefix=".mst-pref-", suffix=".tmp", dir=self.data_dir)
        try:
            raw = json.dumps(
                {k: v.to_dict() for k, v in sorted(prefs.items())},
                ensure_ascii=False,
                separators=(",", ":"),
            ).encode("utf-8")
            with os.fdopen(fd, "wb") as fh:
                fh.write(raw)
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(tmp_path, self.path)
        finally:
            if os.path.exists(tmp_path):
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass

    def upsert(self, pref: NodePreference) -> None:
        prefs = self.load_all()
        prefs[pref.record_id] = pref
        self._save_all(prefs)

    def get_effective(
        self,
        record_id: str,
        *,
        server_fingerprint: Optional[str] = None,
        now_s: Optional[int] = None,
    ) -> Tuple[Optional[NodePreference], bool]:
        """Возвращает `(effective_pref, identity_conflict)`.

        При несовпадении `server_fingerprint` возвращает `(None, True)` -
        исключения, приоритеты и метки не применяются к другому серверу!
        """
        prefs = self.load_all()
        pref = prefs.get(record_id)
        if pref is None:
            return None, False
        if (
            pref.server_fingerprint
            and server_fingerprint
            and pref.server_fingerprint != server_fingerprint
        ):
            return None, True
        cur_s = int(self._now()) if now_s is None else int(now_s)
        if pref.excluded and not pref.is_excluded_at(cur_s):
            # Временное исключение истекло
            pref = NodePreference(
                record_id=pref.record_id,
                server_fingerprint=pref.server_fingerprint,
                favorite=pref.favorite,
                priority=pref.priority,
                tags=list(pref.tags),
                note=pref.note,
                excluded=False,
                exclude_until_s=None,
                pause_extra_checks=pref.pause_extra_checks,
                mute_notifications=pref.mute_notifications,
            )
        return pref, False

    def bulk_apply(
        self,
        record_ids: Sequence[str],
        action: str,
        *,
        value: object = None,
        duration_s: Optional[int] = None,
        fingerprints: Optional[Dict[str, str]] = None,
    ) -> int:
        """Массовое действие над списком нод за одну атомарную запись."""
        prefs = self.load_all()
        fp_map = fingerprints or {}
        now_s = int(self._now())
        updated = 0

        for rid in record_ids:
            pref = prefs.get(rid) or NodePreference(record_id=rid, server_fingerprint=fp_map.get(rid))
            if rid in fp_map and pref.server_fingerprint is None:
                pref.server_fingerprint = fp_map[rid]

            if action == "add_tag" and value:
                tag = str(value).strip()
                if tag and tag not in pref.tags:
                    pref.tags.append(tag)
            elif action == "remove_tag" and value:
                tag = str(value).strip()
                pref.tags = [t for t in pref.tags if t != tag]
            elif action == "set_favorite":
                pref.favorite = bool(value)
            elif action == "set_priority":
                pref.priority = int(value or 0)
            elif action == "set_note":
                pref.note = str(value or "")[:500]
            elif action == "exclude":
                pref.excluded = True
                pref.exclude_until_s = (now_s + int(duration_s)) if duration_s is not None else None
            elif action == "unexclude":
                pref.excluded = False
                pref.exclude_until_s = None
            elif action == "pause_extra":
                pref.pause_extra_checks = bool(value)
            elif action == "mute_notifications":
                pref.mute_notifications = bool(value)
            else:
                raise ValueError(f"Неизвестное массовое действие: {action!r}")

            prefs[rid] = pref
            updated += 1

        self._save_all(prefs)
        return updated
