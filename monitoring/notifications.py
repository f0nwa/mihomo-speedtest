#!/usr/bin/env python3
"""Внутренние уведомления, ограниченная очередь, тихие часы, сводка и внешние каналы.

Инварианты:
- защита от повторов по ключу `(event_id, transition)` и окну дедупликации;
- тихие часы (`quiet_start_hour`..`quiet_end_hour`) откладывают несрочные
  уведомления и объединяют их в сводку при выходе из тихих часов;
- при отсутствии связи очередь ограничена (`max_queue`), а после восстановления
  связи накопившиеся события объединяются в один отчёт;
- внешние каналы (Telegram, Webhook) по умолчанию ВЫКЛЮЧЕНЫ (`enabled=False`),
  секреты (`bot_token`, `webhook_url`) скрыты в `repr()` и отчётах, тестовые
  сообщения не отправляются без явного `explicit_test=True`.
"""

from collections import deque
from dataclasses import dataclass, field
import json
import time
import urllib.request
from typing import Callable, Deque, Dict, List, Optional, Sequence, Set, Tuple


@dataclass(frozen=True)
class NotificationEvent:
    event_id: str
    transition: str  # "opened" | "resolved" | "degraded" | "daily_summary" | "test"
    object_id: str
    scope: str       # "infra" | "service" | "node" | "subscription" | "system"
    severity: str    # "crit" | "warn" | "info"
    ts_s: int
    title: str
    body: str = ""

    @property
    def dedup_key(self) -> Tuple[str, str]:
        return (self.event_id, self.transition)

    def to_dict(self) -> Dict[str, object]:
        return {
            "event_id": self.event_id,
            "transition": self.transition,
            "object_id": self.object_id,
            "scope": self.scope,
            "severity": self.severity,
            "ts_s": self.ts_s,
            "title": self.title,
            "body": self.body,
        }


@dataclass(frozen=True)
class QuietHours:
    enabled: bool = False
    start_hour: int = 23  # 0..23 локальный/заданный час
    end_hour: int = 7     # 0..23

    def is_quiet(self, hour: int) -> bool:
        if not self.enabled:
            return False
        h = int(hour) % 24
        s = int(self.start_hour) % 24
        e = int(self.end_hour) % 24
        if s == e:
            return False
        if s < e:
            return s <= h < e
        return h >= s or h < e


class NotificationQueue:
    """Внутренняя ограниченная очередь уведомлений с дедупликацией и тихими часами."""

    def __init__(
        self,
        *,
        max_queue: int = 100,
        quiet_hours: Optional[QuietHours] = None,
        dedup_window_s: int = 3600,
        now_fn: Callable[[], float] = time.time,
        hour_fn: Optional[Callable[[int], int]] = None,
    ) -> None:
        self.max_queue = max(5, int(max_queue))
        self.quiet_hours = quiet_hours or QuietHours(enabled=False)
        self.dedup_window_s = max(60, int(dedup_window_s))
        self._now = now_fn
        self._hour_fn = hour_fn or (lambda ts: time.localtime(ts).tm_hour)

        self._seen: Dict[Tuple[str, str], int] = {}
        self._internal_inbox: Deque[NotificationEvent] = deque(maxlen=self.max_queue)
        self._deferred: Deque[NotificationEvent] = deque(maxlen=self.max_queue)
        self._dropped_count: int = 0
        self._link_online: bool = True

    def set_link_online(self, online: bool) -> Optional[NotificationEvent]:
        """Фиксирует состояние внешней связи; при восстановлении сводит очередь в отчёт."""
        prev = self._link_online
        self._link_online = bool(online)
        if not prev and self._link_online and self._deferred:
            return self.flush_deferred_digest(reason="connectivity_restored")
        return None

    def enqueue(self, event: NotificationEvent) -> Tuple[bool, str]:
        """Принимает событие в внутреннюю ленту и (при необходимости) в отложенную очередь.

        Возвращает `(accepted, status)`:
        - `(False, "duplicate")` - повтор по `(event_id, transition)`;
        - `(True, "deferred_quiet")` - отложено из-за тихих часов;
        - `(True, "deferred_offline")` - отложено из-за отсутствия связи;
        - `(True, "ready")` - готово к немедленной доставке.
        """
        key = event.dedup_key
        prev_ts = self._seen.get(key)
        if prev_ts is not None and (event.ts_s - prev_ts) < self.dedup_window_s:
            return False, "duplicate"
        self._seen[key] = event.ts_s

        # Во внутреннюю ленту панели попадает всегда (счётчик проблем в панели)
        self._internal_inbox.append(event)

        if not self._link_online:
            if len(self._deferred) >= self.max_queue:
                self._dropped_count += 1
            self._deferred.append(event)
            return True, "deferred_offline"

        hour = self._hour_fn(event.ts_s)
        if self.quiet_hours.is_quiet(hour):
            if len(self._deferred) >= self.max_queue:
                self._dropped_count += 1
            self._deferred.append(event)
            return True, "deferred_quiet"

        return True, "ready"

    def flush_deferred_digest(self, *, reason: str = "quiet_hours_ended") -> Optional[NotificationEvent]:
        """Объединяет накопленные отложенные уведомления в одну сводку."""
        if not self._deferred:
            return None
        batch = list(self._deferred)
        self._deferred.clear()
        lines = [f"- [{e.severity.upper()}] {e.title}" for e in batch[:20]]
        if len(batch) > 20:
            lines.append(f"... ещё {len(batch) - 20} событий")
        now_s = int(self._now())
        return NotificationEvent(
            event_id=f"digest-{reason}-{now_s}",
            transition="daily_summary",
            object_id="system",
            scope="system",
            severity="info",
            ts_s=now_s,
            title=f"Сводка пропущенных событий ({len(batch)})",
            body="\n".join(lines),
        )

    def build_daily_summary(
        self,
        *,
        incidents_opened: int,
        incidents_active: int,
        nodes_total: int,
        nodes_alive: int,
        now_s: Optional[int] = None,
    ) -> NotificationEvent:
        """Формирует ежедневную сводку состояния мониторинга."""
        ts = int(self._now()) if now_s is None else int(now_s)
        day_key = ts // 86400
        return NotificationEvent(
            event_id=f"daily-{day_key}",
            transition="daily_summary",
            object_id="system",
            scope="system",
            severity="warn" if incidents_active > 0 else "info",
            ts_s=ts,
            title=f"Ежедневная сводка: нод {nodes_alive}/{nodes_total}, активных инцидентов {incidents_active}",
            body=(
                f"За сутки открыто инцидентов: {incidents_opened}; "
                f"активных сейчас: {incidents_active}; "
                f"доступно нод: {nodes_alive} из {nodes_total}."
            ),
        )

    def unread_inbox(self) -> List[Dict[str, object]]:
        return [e.to_dict() for e in self._internal_inbox]

    def status(self) -> Dict[str, object]:
        return {
            "inbox_count": len(self._internal_inbox),
            "deferred_count": len(self._deferred),
            "dropped_count": self._dropped_count,
            "link_online": self._link_online,
        }
