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
import os
import tempfile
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


@dataclass(frozen=True)
class ChannelRules:
    severities: Tuple[str, ...] = ("crit", "warn")
    scopes: Tuple[str, ...] = ("infra", "service", "node", "subscription", "system")
    transitions: Tuple[str, ...] = ("opened", "resolved", "daily_summary")
    muted_objects: Tuple[str, ...] = ()

    def matches(self, event: NotificationEvent) -> bool:
        if event.transition == "test":
            return True
        if event.object_id in self.muted_objects:
            return False
        if self.severities and event.severity not in self.severities:
            return False
        if self.scopes and event.scope not in self.scopes:
            return False
        if self.transitions and event.transition not in self.transitions:
            return False
        return True


@dataclass(frozen=True)
class TelegramConfig:
    enabled: bool = False
    bot_token: str = ""
    chat_id: str = ""
    api_base: str = "https://api.telegram.org"
    rules: ChannelRules = field(default_factory=ChannelRules)

    def __repr__(self) -> str:
        return (
            f"TelegramConfig(enabled={self.enabled!r}, "
            f"bot_token={'***' if self.bot_token else ''!r}, "
            f"chat_id={self.chat_id!r})"
        )

    def public_dict(self) -> Dict[str, object]:
        return {
            "enabled": self.enabled,
            "token_configured": bool(self.bot_token),
            "chat_id": self.chat_id,
        }


@dataclass(frozen=True)
class WebhookConfig:
    enabled: bool = False
    url: str = ""
    secret_header: str = ""
    rules: ChannelRules = field(default_factory=ChannelRules)

    def __repr__(self) -> str:
        return (
            f"WebhookConfig(enabled={self.enabled!r}, "
            f"url={'***' if self.url else ''!r}, "
            f"secret_header={'***' if self.secret_header else ''!r})"
        )

    def public_dict(self) -> Dict[str, object]:
        return {
            "enabled": self.enabled,
            "url_configured": bool(self.url),
            "secret_configured": bool(self.secret_header),
        }


@dataclass(frozen=True)
class DeliveryResult:
    channel: str
    sent: bool
    ok: bool
    reason: str = ""


class ExternalNotifier:
    """Отправка уведомлений в Telegram и Webhook (оба выключены по умолчанию)."""

    def __init__(
        self,
        *,
        telegram: Optional[TelegramConfig] = None,
        webhook: Optional[WebhookConfig] = None,
        timeout_s: float = 5.0,
    ) -> None:
        self.telegram = telegram or TelegramConfig(enabled=False)
        self.webhook = webhook or WebhookConfig(enabled=False)
        self.timeout_s = max(0.5, float(timeout_s))

    def _mask(self, text: str) -> str:
        out = str(text)
        for sec in (self.telegram.bot_token, self.webhook.url, self.webhook.secret_header):
            if sec:
                out = out.replace(sec, "***")
        return out

    def _post_json(self, url: str, payload: Dict[str, object], extra_headers: Optional[Dict[str, str]] = None) -> Tuple[bool, str]:
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers = {"Content-Type": "application/json", "User-Agent": "Mihomo-Speedtest-Monitor/1"}
        if extra_headers:
            headers.update(extra_headers)
        req = urllib.request.Request(url, data=raw, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=self.timeout_s) as resp:
                code = getattr(resp, "status", resp.getcode())
                resp.read(4096)
                if 200 <= code < 300:
                    return True, f"HTTP {code}"
                return False, f"HTTP {code}"
        except Exception as exc:
            return False, self._mask(str(exc))

    def dispatch(self, event: NotificationEvent) -> List[DeliveryResult]:
        results: List[DeliveryResult] = []

        if self.telegram.enabled:
            if not self.telegram.bot_token or not self.telegram.chat_id:
                results.append(DeliveryResult("telegram", False, False, "not_configured"))
            elif not self.telegram.rules.matches(event):
                results.append(DeliveryResult("telegram", False, True, "filtered_by_rules"))
            else:
                url = f"{self.telegram.api_base.rstrip('/')}/bot{self.telegram.bot_token}/sendMessage"
                text = f"[{event.severity.upper()}] {event.title}" + (f"\n{event.body}" if event.body else "")
                ok, reason = self._post_json(url, {"chat_id": self.telegram.chat_id, "text": text})
                results.append(DeliveryResult("telegram", True, ok, reason))

        if self.webhook.enabled:
            if not self.webhook.url:
                results.append(DeliveryResult("webhook", False, False, "not_configured"))
            elif not self.webhook.rules.matches(event):
                results.append(DeliveryResult("webhook", False, True, "filtered_by_rules"))
            else:
                hdrs = {"X-Webhook-Secret": self.webhook.secret_header} if self.webhook.secret_header else None
                ok, reason = self._post_json(self.webhook.url, event.to_dict(), extra_headers=hdrs)
                results.append(DeliveryResult("webhook", True, ok, reason))

        return results

    def send_test(self, channel: str, *, explicit_action: bool = False) -> DeliveryResult:
        """Отправляет тестовое сообщение ТОЛЬКО при явном `explicit_action=True`."""
        if not explicit_action:
            return DeliveryResult(channel, False, False, "explicit_action_required")
        ev = NotificationEvent(
            event_id=f"test-{int(time.time())}",
            transition="test",
            object_id="system",
            scope="system",
            severity="info",
            ts_s=int(time.time()),
            title="Тестовое уведомление Mihomo-Speedtest",
            body="Проверка доставки по явному запросу пользователя.",
        )
        for res in self.dispatch(ev):
            if res.channel == channel:
                return res
        return DeliveryResult(channel, False, False, "channel_disabled")


def _atomic_write_private_json(path: str, data: object) -> None:
    parent = os.path.dirname(os.path.abspath(path))
    os.makedirs(parent, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".mst-notif-", suffix=".tmp", dir=parent)
    try:
        try:
            os.fchmod(fd, 0o600)
        except OSError:
            pass
        payload = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        with os.fdopen(fd, "wb") as fh:
            fh.write(payload)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_path, path)
    finally:
        if os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


def load_notification_config(data_dir: str) -> Tuple[QuietHours, TelegramConfig, WebhookConfig]:
    """Читает notifications_config.json (по умолчанию все внешние каналы выключены)."""
    path = os.path.join(data_dir, "notifications_config.json")
    if not os.path.isfile(path):
        return QuietHours(enabled=False), TelegramConfig(enabled=False), WebhookConfig(enabled=False)
    try:
        with open(path, "r", encoding="utf-8") as fh:
            raw = json.load(fh)
    except (OSError, ValueError):
        return QuietHours(enabled=False), TelegramConfig(enabled=False), WebhookConfig(enabled=False)
    if not isinstance(raw, dict):
        return QuietHours(enabled=False), TelegramConfig(enabled=False), WebhookConfig(enabled=False)

    qh_raw = raw.get("quiet_hours") if isinstance(raw.get("quiet_hours"), dict) else {}
    qh = QuietHours(
        enabled=bool(qh_raw.get("enabled", False)),
        start_hour=int(qh_raw.get("start_hour", 23)) % 24,
        end_hour=int(qh_raw.get("end_hour", 7)) % 24,
    )
    tg_raw = raw.get("telegram") if isinstance(raw.get("telegram"), dict) else {}
    tg = TelegramConfig(
        enabled=bool(tg_raw.get("enabled", False)),
        bot_token=str(tg_raw.get("bot_token") or ""),
        chat_id=str(tg_raw.get("chat_id") or ""),
    )
    wh_raw = raw.get("webhook") if isinstance(raw.get("webhook"), dict) else {}
    wh = WebhookConfig(
        enabled=bool(wh_raw.get("enabled", False)),
        url=str(wh_raw.get("url") or ""),
        secret_header=str(wh_raw.get("secret_header") or ""),
    )
    return qh, tg, wh


def save_notification_config(
    data_dir: str,
    *,
    quiet_hours: QuietHours,
    telegram: TelegramConfig,
    webhook: WebhookConfig,
) -> str:
    """Атомарно сохраняет notifications_config.json с правами 0600."""
    path = os.path.join(data_dir, "notifications_config.json")
    _atomic_write_private_json(
        path,
        {
            "version": 1,
            "quiet_hours": {
                "enabled": quiet_hours.enabled,
                "start_hour": quiet_hours.start_hour,
                "end_hour": quiet_hours.end_hour,
            },
            "telegram": {
                "enabled": telegram.enabled,
                "bot_token": telegram.bot_token,
                "chat_id": telegram.chat_id,
            },
            "webhook": {
                "enabled": webhook.enabled,
                "url": webhook.url,
                "secret_header": webhook.secret_header,
            },
        },
    )
    return path


def public_notification_config(data_dir: str) -> Dict[str, object]:
    """Возвращает публичное представление настроек уведомлений без секретов."""
    qh, tg, wh = load_notification_config(data_dir)
    return {
        "quiet_hours": {
            "enabled": qh.enabled,
            "start_hour": qh.start_hour,
            "end_hour": qh.end_hour,
        },
        "telegram": tg.public_dict(),
        "webhook": wh.public_dict(),
    }


def load_notification_inbox(data_dir: str) -> List[Dict[str, object]]:
    path = os.path.join(data_dir, "notifications_inbox.json")
    if not os.path.isfile(path):
        return []
    try:
        with open(path, "r", encoding="utf-8") as fh:
            raw = json.load(fh)
        return raw if isinstance(raw, list) else []
    except (OSError, ValueError):
        return []


def save_notification_inbox(data_dir: str, events: Sequence[Dict[str, object]]) -> str:
    path = os.path.join(data_dir, "notifications_inbox.json")
    _atomic_write_private_json(path, list(events)[-100:])
    return path
