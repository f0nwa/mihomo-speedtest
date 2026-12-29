#!/usr/bin/env python3
"""Безопасное ручное переключение собственного Selector и контролируемый возврат.

Правила безопасности (из ТЗ и архитектуры):
- переключение допустимо только для собственного `Selector` и только по
  явному действию пользователя (`explicit_confirm=True`);
- общие группы, URLTest, Fallback, LoadBalance и `config.yaml` не изменяются;
- перед действием повторно читается цепочка; при смене цепочки - отмена;
- намерение (`SwitchIntent`) атомарно сохраняется на диск ДО отправки `PUT`;
- после переключения состояние группы обязательно перечитывается;
- срок `until_recovery` запрещён, если прежний маршрут нельзя проверить независимо;
- возврат выполняется только при совпадении `config_id`, сохранении `target_node`
  в `now` (нет чужого выбора) и наличии `previous_now` среди допустимых кандидатов.
"""

from dataclasses import dataclass
import http.client
import json
import os
import socket
import tempfile
import time
import urllib.parse
import uuid
from typing import Callable, Dict, Iterable, List, Optional, Tuple

from monitoring.matrix import (
    DEFAULT_SHARED_GROUPS,
    ChainResolution,
    chain_changed,
    resolve_selector_chain,
)
from monitoring.mihomo_client import ControllerConfig, LOOPBACK_HOSTS


DURATION_SECONDS: Dict[str, Optional[int]] = {
    "30m": 30 * 60,
    "1h": 60 * 60,
    "3h": 3 * 60 * 60,
    "until_recovery": None,
    "manual": None,
}


@dataclass
class SwitchIntent:
    intent_id: str
    group: str
    previous_now: str
    target_node: str
    duration_mode: str
    created_at_s: int
    expires_at_s: Optional[int]
    config_id: str
    can_verify_previous: bool
    state: str = "pending"  # pending | active | reverted | conflict | failed
    conflict_reason: Optional[str] = None
    reverted_at_s: Optional[int] = None

    def to_dict(self) -> Dict[str, object]:
        return {
            "intent_id": self.intent_id,
            "group": self.group,
            "previous_now": self.previous_now,
            "target_node": self.target_node,
            "duration_mode": self.duration_mode,
            "created_at_s": self.created_at_s,
            "expires_at_s": self.expires_at_s,
            "config_id": self.config_id,
            "can_verify_previous": self.can_verify_previous,
            "state": self.state,
            "conflict_reason": self.conflict_reason,
            "reverted_at_s": self.reverted_at_s,
        }

    @classmethod
    def from_dict(cls, data: Dict[str, object]) -> "SwitchIntent":
        exp = data.get("expires_at_s")
        rev = data.get("reverted_at_s")
        return cls(
            intent_id=str(data["intent_id"]),
            group=str(data["group"]),
            previous_now=str(data["previous_now"]),
            target_node=str(data["target_node"]),
            duration_mode=str(data["duration_mode"]),
            created_at_s=int(data["created_at_s"]),
            expires_at_s=(None if exp is None else int(exp)),
            config_id=str(data.get("config_id") or ""),
            can_verify_previous=bool(data.get("can_verify_previous", False)),
            state=str(data.get("state") or "pending"),
            conflict_reason=(None if data.get("conflict_reason") is None else str(data.get("conflict_reason"))),
            reverted_at_s=(None if rev is None else int(rev)),
        )


@dataclass(frozen=True)
class SwitchOutcome:
    ok: bool
    reason: str
    intent: Optional[SwitchIntent] = None


def _atomic_write_json(path: str, data: object) -> None:
    parent = os.path.dirname(os.path.abspath(path))
    os.makedirs(parent, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".mst-sw-", suffix=".tmp", dir=parent)
    try:
        raw = json.dumps(data, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        with os.fdopen(fd, "wb") as fh:
            fh.write(raw)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_path, path)
    finally:
        if os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


class _UnixConn(http.client.HTTPConnection):
    def __init__(self, sock_path: str, timeout: float = 3.0) -> None:
        super().__init__("localhost", timeout=timeout)
        self._sock_path = sock_path

    def connect(self) -> None:
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(self.timeout)
        s.connect(self._sock_path)
        self.sock = s


def make_mihomo_selector_transport(
    config: ControllerConfig,
    *,
    timeout_s: float = 3.0,
) -> Tuple[Callable[[], Dict[str, Dict[str, object]]], Callable[[str, str], bool]]:
    """Создаёт локальный транспорт `(get_proxies_map, put_selector_choice)` для Mihomo."""
    if not config.unix_socket and config.host not in LOOPBACK_HOSTS:
        raise ValueError("Разрешён только локальный контроллер Mihomo")

    def _conn() -> http.client.HTTPConnection:
        if config.unix_socket:
            return _UnixConn(config.unix_socket, timeout=timeout_s)
        return http.client.HTTPConnection(config.host, config.port, timeout=timeout_s)

    def _headers(extra: Optional[Dict[str, str]] = None) -> Dict[str, str]:
        h = {"Connection": "close"}
        if config.secret:
            h["Authorization"] = f"Bearer {config.secret}"
        if extra:
            h.update(extra)
        return h

    def get_proxies_map() -> Dict[str, Dict[str, object]]:
        conn = _conn()
        try:
            conn.request("GET", "/proxies", headers=_headers({"Accept": "application/json"}))
            resp = conn.getresponse()
            raw = resp.read()
            if resp.status != 200:
                raise OSError(f"HTTP {resp.status} при чтении /proxies")
            data = json.loads(raw.decode("utf-8"))
            return data.get("proxies") or {}
        finally:
            conn.close()

    def put_selector(group_name: str, node_name: str) -> bool:
        encoded = urllib.parse.quote(group_name, safe="")
        body = json.dumps({"name": node_name}, ensure_ascii=False).encode("utf-8")
        conn = _conn()
        try:
            conn.request(
                "PUT",
                f"/proxies/{encoded}",
                body=body,
                headers=_headers({
                    "Content-Type": "application/json",
                    "Content-Length": str(len(body)),
                }),
            )
            resp = conn.getresponse()
            resp.read()
            return resp.status in (200, 204)
        finally:
            conn.close()

    return get_proxies_map, put_selector


class SafeSelectorSwitcher:
    """Управляемое ручное переключение собственного Selector с журналом намерений."""

    def __init__(
        self,
        data_dir: str,
        *,
        get_proxies_fn: Callable[[], Dict[str, Dict[str, object]]],
        put_selector_fn: Callable[[str, str], bool],
        config_id_fn: Callable[[], str] = lambda: "default",
        shared_groups: Iterable[str] = DEFAULT_SHARED_GROUPS,
        allow_direct: bool = False,
        allow_reject: bool = False,
        now_fn: Callable[[], float] = time.time,
    ) -> None:
        self.data_dir = os.path.abspath(data_dir)
        os.makedirs(self.data_dir, exist_ok=True)
        self.intents_path = os.path.join(self.data_dir, "switch_intents.json")
        self._get_proxies = get_proxies_fn
        self._put_selector = put_selector_fn
        self._config_id = config_id_fn
        self._shared_groups = tuple(shared_groups)
        self._allow_direct = bool(allow_direct)
        self._allow_reject = bool(allow_reject)
        self._now = now_fn

    def load_intents(self) -> List[SwitchIntent]:
        if not os.path.exists(self.intents_path):
            return []
        try:
            with open(self.intents_path, "r", encoding="utf-8") as fh:
                raw = json.load(fh)
            if not isinstance(raw, list):
                return []
            return [SwitchIntent.from_dict(x) for x in raw if isinstance(x, dict)]
        except (OSError, ValueError, KeyError):
            return []

    def _save_intents(self, intents: List[SwitchIntent]) -> None:
        _atomic_write_json(self.intents_path, [i.to_dict() for i in intents])

    def _upsert_intent(self, intent: SwitchIntent) -> None:
        items = self.load_intents()
        replaced = False
        for idx, cur in enumerate(items):
            if cur.intent_id == intent.intent_id:
                items[idx] = intent
                replaced = True
                break
        if not replaced:
            items.append(intent)
        self._save_intents(items)

    def available_durations(self, *, can_verify_previous: bool) -> List[str]:
        opts = ["30m", "1h", "3h"]
        if can_verify_previous:
            opts.append("until_recovery")
        opts.append("manual")
        return opts

    def switch(
        self,
        *,
        group_name: str,
        target_node: str,
        duration_mode: str = "1h",
        explicit_confirm: bool = False,
        can_verify_previous: bool = False,
        expected_chain: Optional[ChainResolution] = None,
    ) -> SwitchOutcome:
        """Выполняет явное ручное переключение собственного Selector."""
        if not explicit_confirm:
            return SwitchOutcome(False, "explicit_confirm_required")

        if duration_mode not in DURATION_SECONDS:
            return SwitchOutcome(False, "invalid_duration_mode")

        if duration_mode == "until_recovery" and not can_verify_previous:
            return SwitchOutcome(False, "cannot_verify_previous_route")

        # Повторное чтение цепочки перед действием
        proxies = self._get_proxies()
        res = resolve_selector_chain(
            proxies,
            group_name,
            shared_groups=self._shared_groups,
            allow_direct=self._allow_direct,
            allow_reject=self._allow_reject,
        )
        if not res.eligible:
            return SwitchOutcome(False, res.reason)

        if expected_chain is not None and chain_changed(expected_chain, res):
            return SwitchOutcome(False, "chain_changed_reconfirm_required")

        if target_node not in res.allowed_candidates:
            return SwitchOutcome(False, "candidate_not_allowed")

        if target_node == res.current_now:
            return SwitchOutcome(False, "already_selected")

        now_s = int(self._now())
        dur_s = DURATION_SECONDS[duration_mode]
        expires_at = (now_s + dur_s) if dur_s is not None else None

        # Сохраняем намерение ДО переключения
        intent = SwitchIntent(
            intent_id="sw-" + uuid.uuid4().hex[:10],
            group=group_name,
            previous_now=res.current_now,
            target_node=target_node,
            duration_mode=duration_mode,
            created_at_s=now_s,
            expires_at_s=expires_at,
            config_id=str(self._config_id()),
            can_verify_previous=bool(can_verify_previous),
            state="pending",
        )
        self._upsert_intent(intent)

        ok_put = False
        try:
            ok_put = bool(self._put_selector(group_name, target_node))
        except OSError:
            ok_put = False

        if not ok_put:
            intent.state = "failed"
            intent.conflict_reason = "put_failed"
            self._upsert_intent(intent)
            return SwitchOutcome(False, "put_failed", intent=intent)

        # Обязательное перечитывание состояния после переключения
        after = resolve_selector_chain(
            self._get_proxies(),
            group_name,
            shared_groups=self._shared_groups,
            allow_direct=self._allow_direct,
            allow_reject=self._allow_reject,
        )
        if after.current_now != target_node:
            intent.state = "failed"
            intent.conflict_reason = f"verify_mismatch:{after.current_now}"
            self._upsert_intent(intent)
            return SwitchOutcome(False, "verify_mismatch", intent=intent)

        # Снимаем прежние активные таймеры этой же группы, чтобы они не откатили новый выбор
        existing = self.load_intents()
        changed_old = False
        for old in existing:
            if old.intent_id != intent.intent_id and old.group == group_name and old.state in ("active", "conflict"):
                old.state = "superseded"
                changed_old = True
        if changed_old:
            self._save_intents(existing)

        intent.state = "manual" if duration_mode == "manual" else "active"
        self._upsert_intent(intent)
        return SwitchOutcome(True, "switched", intent=intent)

    def revert(self, intent_id: str, *, force: bool = False) -> SwitchOutcome:
        """Безопасный возврат к `previous_now` с проверкой конфликтов."""
        intents = self.load_intents()
        intent = next((i for i in intents if i.intent_id == intent_id), None)
        if intent is None:
            return SwitchOutcome(False, "intent_not_found")
        if intent.state != "active":
            return SwitchOutcome(False, f"intent_not_active:{intent.state}", intent=intent)

        cur_cfg = str(self._config_id())
        if not force and intent.config_id != cur_cfg:
            intent.state = "conflict"
            intent.conflict_reason = "config_changed"
            self._upsert_intent(intent)
            return SwitchOutcome(False, "config_changed", intent=intent)

        proxies = self._get_proxies()
        res = resolve_selector_chain(
            proxies,
            intent.group,
            shared_groups=self._shared_groups,
            allow_direct=self._allow_direct,
        )
        if not res.eligible:
            intent.state = "conflict"
            intent.conflict_reason = res.reason
            self._upsert_intent(intent)
            return SwitchOutcome(False, res.reason, intent=intent)

        # Проверка конфликта с чужим выбором (или сброса после рестарта ядра)
        if not force and res.current_now != intent.target_node:
            intent.state = "conflict"
            intent.conflict_reason = f"external_choice_changed:{res.current_now}"
            self._upsert_intent(intent)
            return SwitchOutcome(False, "external_choice_changed", intent=intent)

        # Проверка, что прежний кандидат всё ещё существует в группе
        if intent.previous_now not in res.allowed_candidates:
            intent.state = "conflict"
            intent.conflict_reason = "previous_candidate_missing"
            self._upsert_intent(intent)
            return SwitchOutcome(False, "previous_candidate_missing", intent=intent)

        if not self._put_selector(intent.group, intent.previous_now):
            return SwitchOutcome(False, "put_failed", intent=intent)

        after = resolve_selector_chain(
            self._get_proxies(),
            intent.group,
            shared_groups=self._shared_groups,
            allow_direct=self._allow_direct,
        )
        if after.current_now != intent.previous_now:
            return SwitchOutcome(False, "verify_mismatch", intent=intent)

        intent.state = "reverted"
        intent.reverted_at_s = int(self._now())
        self._upsert_intent(intent)
        return SwitchOutcome(True, "reverted", intent=intent)

    def evaluate_due_reverts(
        self,
        *,
        recovered_groups: Iterable[str] = (),
    ) -> List[SwitchOutcome]:
        """Проверяет активные намерения по таймеру и восстановлению."""
        now_s = int(self._now())
        rec_set = set(recovered_groups)
        outcomes: List[SwitchOutcome] = []
        for intent in self.load_intents():
            if intent.state != "active":
                continue
            due_timer = intent.expires_at_s is not None and now_s >= intent.expires_at_s
            due_recovery = (
                intent.duration_mode == "until_recovery"
                and intent.can_verify_previous
                and intent.group in rec_set
            )
            if due_timer or due_recovery:
                outcomes.append(self.revert(intent.intent_id))
        return outcomes
