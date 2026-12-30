#!/usr/bin/env python3
"""Проверка доступности хоста и подбор лучшей ноды через Mihomo.

Особенности:
- поддерживает области проверки: `group`, `fast`, `provider`, `all_alive`, `node`;
- учитывает особенность Mihomo v1.19.34 (ноды подписок проверяются через
  `/providers/proxies/<провайдер>/<нода>/healthcheck`, прямые и группы - через
  `/proxies/<имя>/delay`);
- отличает отказ хоста (`blocked`: целевой хост не ответил, но контрольный тест
  через ту же ноду успешен) от недоступности самой ноды (`dead`);
- опционально выполняет сравнение с `DIRECT` (напрямую с роутера) с запретом
  локальных/частных адресов;
- не меняет маршруты автоматически и не пишет временные файлы на USB `/opt`;
- хранит состояние текущей/последней проверки в памяти с поддержкой прогресса
  и безопасной отмены.
"""

from dataclasses import dataclass
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from typing import Any, Callable, Dict, List, Optional, Sequence, Set, Tuple

from monitoring.coordinator import JobCoordinator
from monitoring.custom_monitors import _is_forbidden_host
from monitoring.matrix import DEFAULT_SHARED_GROUPS, resolve_selector_chain
from monitoring.mihomo_client import (
    ControllerConfig,
    ControllerError,
    MihomoClient,
    load_controller_config,
)
from monitoring.services import probe_proxy_delay, provider_by_node


VALID_SCOPES = ("group", "fast", "provider", "all_alive", "node")
FAST_POOL_NAME = "⚡ Быстрый пул"
DEFAULT_CONTROL_URL = "https://cp.cloudflare.com/generate_204"
NON_PROXY_GROUPS = frozenset({
    "DIRECT", "REJECT", "REJECT-DROP", "PASS", "COMPATIBLE",
    "Selector", "URLTest", "Fallback", "LoadBalance", "Relay", "Direct", "Reject",
})
GROUP_TYPES = frozenset({"Selector", "URLTest", "Fallback", "LoadBalance", "Relay"})

DEFAULT_LIMIT = 30
MIN_LIMIT = 1
MAX_LIMIT = 50
DEFAULT_PROBE_TIMEOUT_MS = 4000
DEFAULT_BUDGET_S = 60.0


@dataclass(frozen=True)
class HostCandidate:
    name: str
    provider: Optional[str] = None
    node_type: str = ""
    alive: bool = True
    rating: Optional[int] = None
    is_current: bool = False


@dataclass(frozen=True)
class HostProbeOutcome:
    name: str
    provider: Optional[str]
    node_type: str
    status: str  # "ok" | "blocked" | "dead" | "unknown"
    delay_ms: Optional[int] = None
    control_ms: Optional[int] = None
    rating: Optional[int] = None
    detail: str = ""
    is_current: bool = False
    is_best: bool = False

    def to_dict(self) -> Dict[str, Any]:
        return {
            "name": self.name,
            "provider": self.provider or "",
            "node_type": self.node_type,
            "status": self.status,
            "delay_ms": self.delay_ms,
            "control_ms": self.control_ms,
            "rating": self.rating,
            "detail": self.detail,
            "is_current": self.is_current,
            "is_best": self.is_best,
        }


def normalize_host_url(raw: Any) -> Tuple[Optional[str], Optional[str]]:
    """Нормализует домен или URL в безопасный http(s)-адрес."""
    if not isinstance(raw, str):
        return None, "Укажите домен или URL."
    text = raw.strip()
    if not text:
        return None, "Укажите домен или URL."
    if any(ch.isspace() or ord(ch) < 32 for ch in text):
        return None, "Адрес не должен содержать пробелы или управляющие символы."
    if "://" not in text:
        text = "https://" + text
    parsed = urllib.parse.urlparse(text)
    if parsed.scheme.lower() not in ("http", "https"):
        return None, "Разрешены только адреса http:// и https://."
    host = parsed.hostname or ""
    if not host or "." not in host:
        return None, "Укажите корректный домен (например, tmdb.org)."
    forb = _is_forbidden_host(host, allow_local=False)
    if forb:
        return None, forb
    return text, None


def _extract_provider_nodes(providers_payload: Dict[str, Any]) -> Dict[str, List[Dict[str, Any]]]:
    out: Dict[str, List[Dict[str, Any]]] = {}
    providers = providers_payload.get("providers") if isinstance(providers_payload, dict) else {}
    if not isinstance(providers, dict):
        return out
    for pname, pobj in providers.items():
        if not pname or not isinstance(pobj, dict):
            continue
        if pobj.get("vehicleType") == "Compatible":
            continue
        plist = pobj.get("proxies")
        if not isinstance(plist, list):
            continue
        out[str(pname)] = [x for x in plist if isinstance(x, dict) and isinstance(x.get("name"), str) and x.get("name")]
    return out


def _resolve_any_chain(proxies_map: Dict[str, Any], group_name: str) -> Tuple[str, str, Tuple[str, ...]]:
    entry = proxies_map.get(group_name)
    if not isinstance(entry, dict):
        return "", "", ()
    now = str(entry.get("now") or "")
    chain: List[str] = [group_name]
    visited: Set[str] = {group_name}
    cur = now
    while cur and cur not in visited:
        chain.append(cur)
        visited.add(cur)
        nxt = proxies_map.get(cur)
        if not isinstance(nxt, dict):
            break
        nxt_now = str(nxt.get("now") or "")
        if not nxt_now:
            break
        cur = nxt_now
    leaf = chain[-1] if len(chain) > 1 else ""
    return now, leaf, tuple(chain)


def collect_host_check_meta(
    proxies_map: Dict[str, Any],
    providers_payload: Dict[str, Any],
) -> Dict[str, Any]:
    """Собирает списки групп, подписок и нод для формы проверки хоста."""
    groups: List[Dict[str, Any]] = []
    nodes_list: List[Dict[str, Any]] = []
    seen_nodes: Set[Tuple[str, str]] = set()
    has_fast = False

    if isinstance(proxies_map, dict):
        for name, obj in proxies_map.items():
            if not isinstance(obj, dict) or not isinstance(name, str) or not name:
                continue
            gtype = str(obj.get("type") or "")
            if gtype in GROUP_TYPES:
                if name == FAST_POOL_NAME:
                    has_fast = True
                if name.upper() in ("GLOBAL",):
                    continue
                chain_res = resolve_selector_chain(proxies_map, name, allow_direct=False)
                all_raw = obj.get("all") if isinstance(obj.get("all"), list) else []
                groups.append({
                    "name": name,
                    "type": gtype,
                    "can_switch": bool(chain_res.eligible),
                    "current_now": str(obj.get("now") or ""),
                    "count": len(all_raw),
                })
            elif gtype not in NON_PROXY_GROUPS and name.upper() not in ("DIRECT", "REJECT", "REJECT-DROP", "PASS"):
                seen_nodes.add(("", name))
                nodes_list.append({
                    "name": name,
                    "provider": "",
                    "type": gtype,
                    "alive": bool(obj.get("alive", True)),
                })

    groups.sort(key=lambda g: (0 if g["can_switch"] else 1, g["name"].lower()))

    prov_nodes = _extract_provider_nodes(providers_payload)
    providers: List[Dict[str, Any]] = []
    for pname, plist in sorted(prov_nodes.items(), key=lambda kv: kv[0].lower()):
        if pname == "fast":
            continue
        providers.append({"name": pname, "count": len(plist)})
        for item in plist:
            nname = str(item.get("name") or "")
            if not nname or (pname, nname) in seen_nodes:
                continue
            seen_nodes.add((pname, nname))
            nodes_list.append({
                "name": nname,
                "provider": pname,
                "type": str(item.get("type") or ""),
                "alive": bool(item.get("alive", True)),
            })

    nodes_list.sort(key=lambda n: (0 if n["alive"] else 1, n["name"].lower(), n["provider"].lower()))
    return {
        "groups": groups,
        "providers": providers,
        "nodes": nodes_list,
        "has_fast_pool": has_fast,
    }


def select_candidates(
    *,
    scope: str,
    target: str,
    proxies_map: Dict[str, Any],
    providers_payload: Dict[str, Any],
    rating_by_name: Optional[Dict[str, int]] = None,
    limit: int = DEFAULT_LIMIT,
) -> Tuple[List[HostCandidate], Dict[str, Any], Optional[str]]:
    """Подбирает упорядоченный список кандидатов для выбранной области проверки."""
    if scope not in VALID_SCOPES:
        return [], {}, f"Неизвестная область проверки: {scope}"

    lim = max(MIN_LIMIT, min(MAX_LIMIT, int(limit or DEFAULT_LIMIT)))
    ratings = rating_by_name or {}
    owners = provider_by_node(providers_payload)
    prov_nodes = _extract_provider_nodes(providers_payload)

    # Индекс метаданных нод из провайдеров (type, alive)
    prov_meta: Dict[Tuple[str, str], Tuple[str, bool]] = {}
    for pname, plist in prov_nodes.items():
        for item in plist:
            prov_meta[(pname, str(item["name"]))] = (str(item.get("type") or ""), bool(item.get("alive", True)))

    def _make_cand(name: str, provider: Optional[str] = None, is_current: bool = False) -> HostCandidate:
        p = proxies_map.get(name) if isinstance(proxies_map, dict) else None
        eff_prov = provider
        if eff_prov is None and not isinstance(p, dict):
            eff_prov = owners.get(name)
        ntype = ""
        alive = True
        if isinstance(p, dict):
            ntype = str(p.get("type") or "")
            alive = bool(p.get("alive", True))
        elif eff_prov and (eff_prov, name) in prov_meta:
            ntype, alive = prov_meta[(eff_prov, name)]
        return HostCandidate(
            name=name,
            provider=eff_prov,
            node_type=ntype,
            alive=alive,
            rating=ratings.get(name),
            is_current=is_current,
        )

    meta: Dict[str, Any] = {
        "can_switch": False,
        "group_chain": [],
        "current_now": "",
        "leaf_node": "",
        "all_candidates_count": 0,
    }
    raw_cands: List[HostCandidate] = []

    if scope == "group":
        gname = target.strip()
        if not gname or not isinstance(proxies_map.get(gname), dict):
            return [], meta, f"Группа «{gname or '-'}» не найдена в Mihomo."
        gobj = proxies_map[gname]
        chain_res = resolve_selector_chain(proxies_map, gname, allow_direct=False)
        now, leaf, chain = _resolve_any_chain(proxies_map, gname)
        meta["can_switch"] = bool(chain_res.eligible)
        meta["group_chain"] = list(chain)
        meta["current_now"] = now
        meta["leaf_node"] = leaf
        all_raw = gobj.get("all") if isinstance(gobj.get("all"), list) else []
        seen: Set[str] = set()
        for cname in all_raw:
            s = str(cname or "")
            if not s or s.upper() in ("DIRECT", "REJECT", "REJECT-DROP", "PASS") or s in seen:
                continue
            seen.add(s)
            raw_cands.append(_make_cand(s, is_current=(s == now)))
    elif scope == "fast":
        gobj = proxies_map.get(FAST_POOL_NAME) if isinstance(proxies_map, dict) else None
        if not isinstance(gobj, dict):
            return [], meta, f"Группа «{FAST_POOL_NAME}» не найдена в Mihomo."
        now, leaf, chain = _resolve_any_chain(proxies_map, FAST_POOL_NAME)
        meta["group_chain"] = list(chain)
        meta["current_now"] = now
        meta["leaf_node"] = leaf
        all_raw = gobj.get("all") if isinstance(gobj.get("all"), list) else []
        seen = set()
        for cname in all_raw:
            s = str(cname or "")
            if not s or s.upper() in ("DIRECT", "REJECT", "REJECT-DROP", "PASS") or s in seen:
                continue
            seen.add(s)
            raw_cands.append(_make_cand(s, is_current=(s == now)))
    elif scope == "provider":
        pname = target.strip()
        if not pname or pname not in prov_nodes:
            return [], meta, f"Подписка «{pname or '-'}» не найдена в Mihomo."
        seen = set()
        for item in prov_nodes[pname]:
            nname = str(item["name"])
            if nname in seen:
                continue
            seen.add(nname)
            raw_cands.append(_make_cand(nname, provider=pname))
    elif scope == "all_alive":
        seen_pairs: Set[Tuple[str, str]] = set()
        # Прямые ноды (например, WireGuard)
        if isinstance(proxies_map, dict):
            for name, obj in proxies_map.items():
                if not isinstance(obj, dict) or not isinstance(name, str) or not name:
                    continue
                gtype = str(obj.get("type") or "")
                if gtype in GROUP_TYPES or gtype in NON_PROXY_GROUPS or name.upper() in ("DIRECT", "REJECT", "REJECT-DROP", "PASS"):
                    continue
                if not obj.get("alive", True):
                    continue
                seen_pairs.add(("", name))
                raw_cands.append(_make_cand(name, provider=""))
        # Ноды провайдеров (кроме fast)
        for pname, plist in prov_nodes.items():
            if pname == "fast":
                continue
            for item in plist:
                if not item.get("alive", True):
                    continue
                nname = str(item["name"])
                if (pname, nname) in seen_pairs:
                    continue
                seen_pairs.add((pname, nname))
                raw_cands.append(_make_cand(nname, provider=pname))
    elif scope == "node":
        nname = target.strip()
        if not nname:
            return [], meta, "Выберите ноду для проверки."
        prov_opt = None
        if nname not in proxies_map:
            prov_opt = owners.get(nname)
            if prov_opt is None:
                # Попробуем найти в любой подписке (если имя совпало в нескольких - берём первую не-fast)
                for pname, plist in sorted(prov_nodes.items()):
                    if pname == "fast":
                        continue
                    if any(str(x.get("name")) == nname for x in plist):
                        prov_opt = pname
                        break
            if prov_opt is None:
                return [], meta, f"Нода «{nname}» не найдена в Mihomo."
        raw_cands.append(_make_cand(nname, provider=prov_opt))
        lim = 1

    meta["all_candidates_count"] = len(raw_cands)
    if not raw_cands:
        return [], meta, "В выбранной области нет подходящих нод для проверки."

    # Сортируем кандидатов: сначала текущая, затем живые, затем по рейтингу убыв., затем по имени
    def _sort_key(c: HostCandidate) -> Tuple[int, int, int, str]:
        return (
            0 if c.is_current else 1,
            0 if c.alive else 1,
            -(c.rating if c.rating is not None else -1),
            c.name.lower(),
        )

    raw_cands.sort(key=_sort_key)
    return raw_cands[:lim], meta, None


def rank_outcomes(outcomes: Sequence[HostProbeOutcome]) -> List[HostProbeOutcome]:
    """Сортирует результаты проверки от лучшей ноды к худшей и помечает `is_best`."""
    status_order = {"ok": 0, "blocked": 1, "unknown": 2, "dead": 3}

    def _key(o: HostProbeOutcome) -> Tuple[int, int, int, str]:
        st_rank = status_order.get(o.status, 4)
        ms_val = o.delay_ms if (o.status == "ok" and o.delay_ms is not None) else (
            o.control_ms if o.control_ms is not None else 10**9
        )
        rat_val = -(o.rating if o.rating is not None else -1)
        return (st_rank, ms_val, rat_val, o.name.lower())

    ordered = sorted(outcomes, key=_key)
    best_marked = False
    final: List[HostProbeOutcome] = []
    for o in ordered:
        is_best = False
        if not best_marked and o.status == "ok":
            is_best = True
            best_marked = True
        final.append(HostProbeOutcome(
            name=o.name,
            provider=o.provider,
            node_type=o.node_type,
            status=o.status,
            delay_ms=o.delay_ms,
            control_ms=o.control_ms,
            rating=o.rating,
            detail=o.detail,
            is_current=o.is_current,
            is_best=is_best,
        ))
    return final


def probe_direct_http(url: str, *, timeout_s: float = 4.0) -> Dict[str, Any]:
    """Выполняет прямой HTTP-запрос с роутера (DIRECT) для сравнения с прокси."""
    started = time.monotonic()
    req = urllib.request.Request(
        url,
        method="HEAD",
        headers={"User-Agent": "mihomo-speedtest-host-check/1"},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout_s) as resp:
            ms = int(round((time.monotonic() - started) * 1000))
            code = getattr(resp, "status", None) or resp.getcode()
            ok = isinstance(code, int) and 200 <= code < 400
            return {
                "status": "ok" if ok else "blocked",
                "delay_ms": ms,
                "http_code": code,
                "detail": f"HTTP {code}",
            }
    except urllib.error.HTTPError as exc:
        ms = int(round((time.monotonic() - started) * 1000))
        code = int(exc.code)
        # 405 Method Not Allowed на HEAD значит хост доступен напрямую
        if code == 405:
            return {"status": "ok", "delay_ms": ms, "http_code": code, "detail": "HTTP 405 (хост ответил)"}
        return {
            "status": "blocked" if code in (401, 403, 451) else "fail",
            "delay_ms": ms,
            "http_code": code,
            "detail": f"HTTP {code}",
        }
    except Exception as exc:
        ms = int(round((time.monotonic() - started) * 1000))
        return {
            "status": "fail",
            "delay_ms": ms,
            "http_code": None,
            "detail": str(exc)[:160] or "Таймаут или ошибка сети",
        }


def run_single_candidate_probe(
    cand: HostCandidate,
    url: str,
    probe_fn: Callable[[str, Optional[str], str], Tuple[Optional[bool], Optional[int]]],
    *,
    control_url: str = DEFAULT_CONTROL_URL,
) -> HostProbeOutcome:
    """Проверяет одного кандидата на целевом хосте с контрольным тестом при отказе."""
    ok, delay_ms = probe_fn(cand.name, cand.provider, url)
    if ok is True:
        return HostProbeOutcome(
            name=cand.name,
            provider=cand.provider,
            node_type=cand.node_type,
            status="ok",
            delay_ms=delay_ms,
            control_ms=None,
            rating=cand.rating,
            detail="Доступен",
            is_current=cand.is_current,
        )
    if ok is None:
        return HostProbeOutcome(
            name=cand.name,
            provider=cand.provider,
            node_type=cand.node_type,
            status="unknown",
            delay_ms=None,
            control_ms=None,
            rating=cand.rating,
            detail="Нет ответа контроллера",
            is_current=cand.is_current,
        )
    # Целевой хост не прошёл: проверяем контрольный URL, чтобы отличить блокировку хостом от мёртвой ноды
    ctrl_ok, ctrl_ms = probe_fn(cand.name, cand.provider, control_url)
    if ctrl_ok is True:
        return HostProbeOutcome(
            name=cand.name,
            provider=cand.provider,
            node_type=cand.node_type,
            status="blocked",
            delay_ms=None,
            control_ms=ctrl_ms,
            rating=cand.rating,
            detail="Не пускает хост (нода жива)",
            is_current=cand.is_current,
        )
    return HostProbeOutcome(
        name=cand.name,
        provider=cand.provider,
        node_type=cand.node_type,
        status="dead",
        delay_ms=None,
        control_ms=None,
        rating=cand.rating,
        detail="Нода не отвечает",
        is_current=cand.is_current,
    )


class HostCheckManager:
    """Управляет фоновой проверкой хоста в памяти процесса без записи на USB."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._cancel_event: Optional[threading.Event] = None
        self._thread: Optional[threading.Thread] = None
        self._state: Dict[str, Any] = {
            "id": "",
            "running": False,
            "host": "",
            "url": "",
            "scope": "group",
            "target": "",
            "limit": DEFAULT_LIMIT,
            "compare_direct": True,
            "started_ts": 0,
            "finished_ts": 0,
            "elapsed_s": 0.0,
            "checked": 0,
            "total": 0,
            "all_candidates_count": 0,
            "current_candidate": "",
            "can_switch": False,
            "group_chain": [],
            "current_now": "",
            "leaf_node": "",
            "direct_result": None,
            "best": None,
            "counts": {"ok": 0, "blocked": 0, "dead": 0, "unknown": 0},
            "results": [],
            "cancelled": False,
            "truncated_reason": "",
            "error": "",
        }

    def get_status(self) -> Dict[str, Any]:
        with self._lock:
            snap = dict(self._state)
            snap["counts"] = dict(self._state["counts"])
            snap["results"] = list(self._state["results"])
            snap["group_chain"] = list(self._state["group_chain"])
            if snap["running"] and snap["started_ts"]:
                snap["elapsed_s"] = round(max(0.0, time.time() - snap["started_ts"]), 2)
            return snap

    def cancel(self) -> Tuple[int, Dict[str, Any]]:
        with self._lock:
            if not self._state["running"] or self._cancel_event is None:
                return 200, {"ok": True, "cancelled": False, "state": self._snapshot_unlocked()}
            self._cancel_event.set()
            self._state["cancelled"] = True
            return 200, {"ok": True, "cancelled": True, "state": self._snapshot_unlocked()}

    def _snapshot_unlocked(self) -> Dict[str, Any]:
        snap = dict(self._state)
        snap["counts"] = dict(self._state["counts"])
        snap["results"] = list(self._state["results"])
        snap["group_chain"] = list(self._state["group_chain"])
        return snap

    def start(
        self,
        *,
        raw_host: str,
        scope: str,
        target: str,
        limit: int = DEFAULT_LIMIT,
        compare_direct: bool = True,
        runtime_dir: str,
        config_yaml: Optional[str] = None,
        rating_by_name: Optional[Dict[str, int]] = None,
        proxies_map: Optional[Dict[str, Any]] = None,
        providers_payload: Optional[Dict[str, Any]] = None,
        probe_fn: Optional[Callable[[str, Optional[str], str], Tuple[Optional[bool], Optional[int]]]] = None,
        direct_fn: Optional[Callable[[str], Dict[str, Any]]] = None,
        budget_s: float = DEFAULT_BUDGET_S,
        sync: bool = False,
    ) -> Tuple[int, Dict[str, Any]]:
        norm_url, err = normalize_host_url(raw_host)
        if err or not norm_url:
            return 400, {"ok": False, "error": err or "Некорректный адрес."}
        if scope not in VALID_SCOPES:
            return 400, {"ok": False, "error": f"Недопустимая область проверки: {scope}"}

        with self._lock:
            if self._state["running"]:
                return 409, {"ok": False, "error": "Проверка хоста уже выполняется.", "state": self._snapshot_unlocked()}

        ctrl_cfg: Optional[ControllerConfig] = None
        if proxies_map is None or providers_payload is None or probe_fn is None:
            if not config_yaml:
                return 503, {"ok": False, "error": "Не указан путь к config.yaml для подключения к Mihomo."}
            try:
                ctrl_cfg = load_controller_config(config_yaml)
                client = MihomoClient(ctrl_cfg)
                if proxies_map is None:
                    pr = client.get_proxies()
                    proxies_map = pr.get("proxies") if isinstance(pr, dict) else {}
                if providers_payload is None:
                    providers_payload = client.get_all_providers()
            except ControllerError as exc:
                return 503, {"ok": False, "error": f"Контроллер Mihomo недоступен: {exc}"}

        cands, meta, sel_err = select_candidates(
            scope=scope,
            target=target,
            proxies_map=proxies_map or {},
            providers_payload=providers_payload or {},
            rating_by_name=rating_by_name,
            limit=limit,
        )
        if sel_err:
            return 400, {"ok": False, "error": sel_err}

        coord = JobCoordinator(runtime_dir)
        acq = coord.acquire("host_check")
        if not acq.acquired or acq.lease is None:
            return 409, {
                "ok": False,
                "error": f"Роутер занят задачей {acq.blocked_by or acq.reason}, повторите чуть позже.",
            }
        lease = acq.lease

        if probe_fn is None:
            assert ctrl_cfg is not None

            def _default_probe(name: str, provider: Optional[str], u: str) -> Tuple[Optional[bool], Optional[int]]:
                eff_prov = provider if provider else None
                return probe_proxy_delay(ctrl_cfg, name, u, provider=eff_prov, timeout_ms=DEFAULT_PROBE_TIMEOUT_MS)

            probe_fn = _default_probe

        if direct_fn is None:
            direct_fn = probe_direct_http

        job_id = uuid.uuid4().hex[:12]
        cancel_ev = threading.Event()
        started_ts = int(time.time())
        started_mono = time.monotonic()

        with self._lock:
            self._cancel_event = cancel_ev
            self._state = {
                "id": job_id,
                "running": True,
                "host": raw_host.strip(),
                "url": norm_url,
                "scope": scope,
                "target": target.strip(),
                "limit": max(MIN_LIMIT, min(MAX_LIMIT, int(limit or DEFAULT_LIMIT))),
                "compare_direct": bool(compare_direct),
                "started_ts": started_ts,
                "finished_ts": 0,
                "elapsed_s": 0.0,
                "checked": 0,
                "total": len(cands),
                "all_candidates_count": meta.get("all_candidates_count", len(cands)),
                "current_candidate": "",
                "can_switch": bool(meta.get("can_switch", False)),
                "group_chain": list(meta.get("group_chain") or []),
                "current_now": str(meta.get("current_now") or ""),
                "leaf_node": str(meta.get("leaf_node") or ""),
                "direct_result": None,
                "best": None,
                "counts": {"ok": 0, "blocked": 0, "dead": 0, "unknown": 0},
                "results": [],
                "cancelled": False,
                "truncated_reason": "",
                "error": "",
            }

        def _worker() -> None:
            outcomes: List[HostProbeOutcome] = []
            truncated = ""
            err_msg = ""
            try:
                if compare_direct and not cancel_ev.is_set() and not coord.is_cancelled(lease.job_id):
                    with self._lock:
                        self._state["current_candidate"] = "DIRECT"
                    d_res = direct_fn(norm_url)
                    with self._lock:
                        self._state["direct_result"] = d_res

                for cand in cands:
                    if cancel_ev.is_set() or coord.is_cancelled(lease.job_id):
                        truncated = "cancelled"
                        break
                    if (time.monotonic() - started_mono) >= budget_s:
                        truncated = "budget_exceeded"
                        break
                    with self._lock:
                        self._state["current_candidate"] = cand.name
                    res = run_single_candidate_probe(cand, norm_url, probe_fn)
                    outcomes.append(res)
                    ranked = rank_outcomes(outcomes)
                    counts = {"ok": 0, "blocked": 0, "dead": 0, "unknown": 0}
                    for r in ranked:
                        counts[r.status] = counts.get(r.status, 0) + 1
                    best_obj = next((r.to_dict() for r in ranked if r.is_best), None)
                    with self._lock:
                        self._state["checked"] = len(outcomes)
                        self._state["counts"] = counts
                        self._state["results"] = [r.to_dict() for r in ranked]
                        self._state["best"] = best_obj
                        self._state["elapsed_s"] = round(time.monotonic() - started_mono, 2)
            except Exception as exc:
                err_msg = str(exc)[:200]
            finally:
                with self._lock:
                    coord.release(lease.job_id)
                    self._state["running"] = False
                    self._state["current_candidate"] = ""
                    self._state["finished_ts"] = int(time.time())
                    self._state["elapsed_s"] = round(time.monotonic() - started_mono, 2)
                    if truncated:
                        self._state["truncated_reason"] = truncated
                        if truncated == "cancelled":
                            self._state["cancelled"] = True
                    if err_msg:
                        self._state["error"] = err_msg

        if sync:
            _worker()
            return 200, {"ok": True, "started": True, "state": self.get_status()}

        th = threading.Thread(target=_worker, name=f"host-check-{job_id}", daemon=True)
        with self._lock:
            self._thread = th
        try:
            th.start()
        except RuntimeError:
            with self._lock:
                coord.release(lease.job_id)
                self._thread = None
                self._cancel_event = None
                self._state["running"] = False
                self._state["finished_ts"] = int(time.time())
                self._state["error"] = "Не удалось запустить поток проверки хоста."
                return 503, {"ok": False, "error": self._state["error"]}
        return 200, {"ok": True, "started": True, "state": self.get_status()}


_GLOBAL_MANAGER = HostCheckManager()


def get_global_host_check_manager() -> HostCheckManager:
    return _GLOBAL_MANAGER
