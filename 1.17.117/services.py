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
import http.client
import json
import os
import socket
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, List, Optional, Sequence, Set, Tuple

from monitoring.mihomo_client import ControllerConfig, LOOPBACK_HOSTS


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

    def sync_group_targets(
        self,
        group_name: str,
        targets: Sequence[Tuple[str, str]],
        *,
        mode: str = "normal",
    ) -> None:
        """Синхронизирует состав адресов группы (удаляет убранные, добавляет новые)."""
        self.register_group(group_name, targets, mode=mode)
        grp = self._groups[group_name]
        allowed = {url for _, url in targets}
        tmap = grp["targets"]
        for existing_url in list(tmap.keys()):
            if existing_url not in allowed:
                del tmap[existing_url]
        for label, url in targets:
            if url in tmap:
                tmap[url]["label"] = label

    def remove_group(self, group_name: str) -> None:
        self._groups.pop(group_name, None)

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


_BUILTIN_NON_PROXY = {"DIRECT", "REJECT", "REJECT-DROP", "PASS", "COMPATIBLE"}
MAX_TARGETS_PER_GROUP = 12
MAX_TOTAL_CUSTOM_TARGETS = 80
MAX_SUGGESTIONS_PER_GROUP = 8

BUILTIN_SERVICE_SUGGESTIONS: Dict[str, List[str]] = {
    "AI": [
        "https://gemini.google.com",
        "https://www.perplexity.ai",
        "https://chat.deepseek.com",
        "https://grok.com",
    ],
    "Meta": [
        "https://www.facebook.com",
        "https://www.threads.net",
        "https://web.whatsapp.com",
    ],
    "YouTube": [
        "https://music.youtube.com",
        "https://m.youtube.com",
    ],
    "Google": [
        "https://play.google.com",
        "https://mail.google.com",
        "https://drive.google.com",
    ],
    "Telegram": [
        "https://t.me",
        "https://core.telegram.org",
    ],
    "Discord": [
        "https://cdn.discordapp.com",
        "https://status.discord.com",
    ],
    "Twitter": [
        "https://api.x.com",
        "https://pbs.twimg.com",
    ],
    "Spotify": [
        "https://accounts.spotify.com",
        "https://api.spotify.com",
    ],
    "Reddit": [
        "https://old.reddit.com",
        "https://i.redd.it",
    ],
    "Twitch": [
        "https://gql.twitch.tv",
        "https://static-cdn.jtvnw.net",
    ],
    "TMDB": [
        "https://api.themoviedb.org",
        "https://image.tmdb.org",
    ],
    "Torrents": [
        "https://nnmclub.to",
        "https://rutor.info",
    ],
    "Steam": [
        "https://steamcommunity.com",
        "https://api.steampowered.com",
    ],
    "DeepSeek": [
        "https://chat.deepseek.com",
        "https://api.deepseek.com",
    ],
}

_NOISY_DOMAIN_TOKENS = (
    "crashlytics",
    "telemetry",
    "metrics",
    "analytics",
    "doubleclick",
    "googlesyndication",
    "firebaseinstallations",
    "firebaseremoteconfig",
    "firebase-settings",
    "sentry",
    "app-measurement",
    "adservice",
    "adsystem",
    "staticdn",
)


def normalize_service_url(raw: str) -> Tuple[str, str]:
    """Нормализует ввод URL/домена -> (label, url). Бросает ValueError при невалидном вводе."""
    text = str(raw or "").strip()
    if not text or len(text) > 256 or any(ch.isspace() for ch in text):
        raise ValueError("Укажите корректный домен или URL (без пробелов, до 256 символов)")
    if "://" not in text:
        text = "https://" + text
    parsed = urllib.parse.urlsplit(text)
    if parsed.scheme not in ("http", "https"):
        raise ValueError("Поддерживаются только схемы http и https")
    host = (parsed.hostname or "").strip().lower()
    if not host or "." not in host:
        raise ValueError("Некорректное имя хоста")
    norm_url = urllib.parse.urlunsplit((
        parsed.scheme,
        parsed.netloc,
        parsed.path or "",
        parsed.query or "",
        "",
    ))
    return host, norm_url


def _service_targets_path(data_dir: str) -> str:
    return os.path.join(data_dir, "service_targets.json")


def load_service_target_overrides(data_dir: str) -> Dict[str, Dict[str, Any]]:
    """Читает пользовательские правки адресов и режимов из service_targets.json."""
    path = _service_targets_path(data_dir)
    if not os.path.isfile(path):
        return {}
    try:
        with open(path, "r", encoding="utf-8") as fh:
            raw = json.load(fh)
    except (OSError, ValueError):
        return {}
    groups = raw.get("groups") if isinstance(raw, dict) else None
    if not isinstance(groups, dict):
        return {}
    out: Dict[str, Dict[str, Any]] = {}
    for gname, item in groups.items():
        if not isinstance(gname, str) or not gname.strip() or not isinstance(item, dict):
            continue
        mode = str(item.get("mode") or "normal").lower()
        if mode not in SERVICE_MODE_INTERVALS and mode != "inherit":
            mode = "normal"
        added: List[Dict[str, str]] = []
        for t in (item.get("added") or []):
            if isinstance(t, dict) and isinstance(t.get("url"), str) and t["url"]:
                added.append({
                    "label": str(t.get("label") or t["url"]),
                    "url": t["url"],
                })
        disabled = [str(u) for u in (item.get("disabled") or []) if isinstance(u, str) and u]
        out[gname.strip()] = {
            "mode": mode,
            "added": added,
            "disabled": disabled,
        }
    return out


def save_service_target_overrides(data_dir: str, groups: Dict[str, Dict[str, Any]]) -> str:
    """Атомарно сохраняет пользовательские правки service_targets.json."""
    os.makedirs(data_dir, exist_ok=True)
    target = _service_targets_path(data_dir)
    fd, tmp_path = tempfile.mkstemp(prefix=".mst-svctgt-", suffix=".tmp", dir=data_dir)
    try:
        payload = json.dumps(
            {"version": 1, "groups": groups},
            ensure_ascii=False,
            separators=(",", ":"),
        ).encode("utf-8")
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


_SERVICE_GROUPS_CACHE: Dict[str, Tuple[Tuple[int, int], List[str]]] = {}
_BUILTIN_SUGGESTIONS_BY_LOWER: Dict[str, List[str]] = {
    k.lower(): list(v) for k, v in BUILTIN_SERVICE_SUGGESTIONS.items()
}


def _extract_service_groups_from_config(config_yaml: Optional[str]) -> List[str]:
    """Извлекает имена пользовательских/сервисных групп из config.yaml.

    Берёт группы внутри маркеров `# --- SERVICE_GROUPS:BEGIN/END ---`, а также
    любые группы из `proxy-groups:`, чьё имя известно в BUILTIN_SERVICE_SUGGESTIONS.
    """
    if not config_yaml or not os.path.isfile(config_yaml):
        return []
    skey = _stat_key(config_yaml)
    if skey is not None:
        cached = _SERVICE_GROUPS_CACHE.get(config_yaml)
        if cached is not None and cached[0] == skey:
            return list(cached[1])

    groups: List[str] = []
    seen: Set[str] = set()
    section = ""
    in_service_block = False
    try:
        with open(config_yaml, "r", encoding="utf-8", errors="replace") as fh:
            for raw in fh:
                line = raw.rstrip("\r\n")
                stripped = line.strip()
                if "SERVICE_GROUPS:BEGIN" in stripped:
                    in_service_block = True
                    continue
                if "SERVICE_GROUPS:END" in stripped:
                    in_service_block = False
                    continue
                if not stripped or stripped.startswith("#"):
                    continue
                if not line[0].isspace():
                    section = stripped.split(":", 1)[0].strip()
                    continue
                if section != "proxy-groups":
                    continue
                if stripped.startswith("- name:") or stripped.startswith("name:"):
                    val = stripped.split(":", 1)[1].strip()
                    if " #" in val:
                        val = val.split(" #", 1)[0].rstrip()
                    gname = val.strip("'\"")
                    if not gname or gname.upper() in _BUILTIN_NON_PROXY or gname in seen:
                        continue
                    if in_service_block or gname.lower() in _BUILTIN_SUGGESTIONS_BY_LOWER:
                        seen.add(gname)
                        groups.append(gname)
    except OSError:
        pass

    if skey is not None:
        _SERVICE_GROUPS_CACHE[config_yaml] = (skey, list(groups))
    return groups


def load_effective_service_plan(
    tsv_path: Optional[str],
    data_dir: str,
    *,
    config_yaml: Optional[str] = None,
) -> Dict[str, Dict[str, Any]]:
    """Объединяет встроенные адреса из services.default.tsv, сервисные группы
    из config.yaml и пользовательские правки из service_targets.json.

    Возвращает {group_name: {"mode": str, "targets": [(label, url), ...],
                             "builtin_urls": [url, ...], "disabled_urls": [url, ...]}}.
    """
    builtins = load_service_checks(tsv_path) if tsv_path else {}
    overrides = load_service_target_overrides(data_dir)
    cfg_groups = _extract_service_groups_from_config(config_yaml) if config_yaml else []
    all_groups = sorted(set(builtins.keys()) | set(overrides.keys()) | set(cfg_groups))
    plan: Dict[str, Dict[str, Any]] = {}

    for gname in all_groups:
        ov = overrides.get(gname) or {}
        mode = str(ov.get("mode") or "normal")
        disabled_set = set(ov.get("disabled") or [])
        builtin_list = builtins.get(gname) or []
        if not builtin_list and gname in cfg_groups:
            sugg_urls = _BUILTIN_SUGGESTIONS_BY_LOWER.get(gname.lower()) or []
            builtin_list = [normalize_service_url(u) for u in sugg_urls]
        builtin_urls = [u for _, u in builtin_list]

        targets: List[Tuple[str, str]] = []
        seen_urls: Set[str] = set()
        for label, url in builtin_list:
            if url in disabled_set or url in seen_urls:
                continue
            seen_urls.add(url)
            targets.append((label, url))

        for item in (ov.get("added") or []):
            url = item["url"]
            if url in disabled_set or url in seen_urls:
                continue
            if len(targets) >= MAX_TARGETS_PER_GROUP:
                break
            seen_urls.add(url)
            targets.append((item.get("label") or url, url))

        plan[gname] = {
            "mode": mode,
            "targets": targets,
            "builtin_urls": builtin_urls,
            "disabled_urls": sorted(disabled_set),
        }
    return plan


def mutate_service_targets(
    data_dir: str,
    *,
    tsv_path: Optional[str],
    action: str,
    group_name: str,
    raw_url: str = "",
    label: str = "",
    mode: str = "",
) -> Dict[str, Dict[str, Any]]:
    """Применяет одно пользовательское изменение к service_targets.json."""
    gname = str(group_name or "").strip()
    if not gname or len(gname) > 80:
        raise ValueError("Укажите корректное имя группы")
    overrides = load_service_target_overrides(data_dir)
    builtins = load_service_checks(tsv_path) if tsv_path else {}
    builtin_urls = {u for _, u in (builtins.get(gname) or [])}

    ov = overrides.setdefault(gname, {"mode": "normal", "added": [], "disabled": []})

    if action == "add":
        host_label, norm_url = normalize_service_url(raw_url)
        final_label = str(label or "").strip() or host_label
        # Если адрес был среди отключённых встроенных - просто включаем обратно
        if norm_url in ov["disabled"]:
            ov["disabled"] = [u for u in ov["disabled"] if u != norm_url]
        if norm_url not in builtin_urls:
            existing_urls = {t["url"] for t in ov["added"]}
            if norm_url not in existing_urls:
                total_custom = sum(len(g.get("added") or []) for g in overrides.values())
                if total_custom >= MAX_TOTAL_CUSTOM_TARGETS:
                    raise ValueError(f"Достигнут лимит пользовательских адресов ({MAX_TOTAL_CUSTOM_TARGETS})")
                effective_cnt = len([u for u in builtin_urls if u not in ov["disabled"]]) + len(ov["added"])
                if effective_cnt >= MAX_TARGETS_PER_GROUP:
                    raise ValueError(f"В одной группе не более {MAX_TARGETS_PER_GROUP} адресов")
                ov["added"].append({"label": final_label, "url": norm_url})
    elif action == "remove":
        target_url = str(raw_url or "").strip()
        if not target_url:
            raise ValueError("Не указан адрес для удаления")
        ov["added"] = [t for t in ov["added"] if t.get("url") != target_url]
        if target_url in builtin_urls and target_url not in ov["disabled"]:
            ov["disabled"].append(target_url)
    elif action == "restore_builtin":
        target_url = str(raw_url or "").strip()
        if target_url:
            ov["disabled"] = [u for u in ov["disabled"] if u != target_url]
        else:
            ov["disabled"] = []
    elif action == "set_mode":
        m = str(mode or "").strip().lower()
        if m not in SERVICE_MODE_INTERVALS:
            raise ValueError(f"Неизвестный режим интервала: {mode!r}")
        ov["mode"] = m
    else:
        raise ValueError(f"Неизвестное действие: {action!r}")

    # Удаляем пустую запись, если она полностью совпадает с дефолтом
    if ov["mode"] == "normal" and not ov["added"] and not ov["disabled"]:
        overrides.pop(gname, None)

    save_service_target_overrides(data_dir, overrides)
    return load_effective_service_plan(tsv_path, data_dir)


def _is_good_suggested_domain(host: str) -> bool:
    h = host.strip().lower().lstrip(".")
    if not h or "." not in h or len(h) > 120:
        return False
    if any(ch in h for ch in ("*", " ", "/", ":", "_", "@")):
        return False
    # Отсекаем IP-адреса
    parts = h.split(".")
    if all(p.isdigit() for p in parts):
        return False
    for tok in _NOISY_DOMAIN_TOKENS:
        if tok in h:
            return False
    return True


_CONFIG_RULES_CACHE: Dict[str, Tuple[Tuple[int, int], Set[str], Dict[str, List[str]]]] = {}
_ICONS_CACHE: Dict[Tuple[str, str], Tuple[Tuple[Any, Any], Dict[str, str]]] = {}


def _stat_key(path: Optional[str]) -> Optional[Tuple[int, int]]:
    if not path:
        return None
    try:
        st = os.stat(path)
        return (st.st_mtime_ns, st.st_size)
    except OSError:
        return None


def _extract_rules_domains_from_config(config_yaml: Optional[str]) -> Tuple[Set[str], Dict[str, List[str]]]:
    """Читает config.yaml (только чтение) и извлекает:
    - множество имён групп из `proxy-groups:`
    - `{group_name: [domain, ...]}` из `rules:` (DOMAIN / DOMAIN-SUFFIX).
    """
    groups_in_cfg: Set[str] = set()
    domains_by_group: Dict[str, List[str]] = {}
    if not config_yaml or not os.path.isfile(config_yaml):
        return groups_in_cfg, domains_by_group

    skey = _stat_key(config_yaml)
    if skey is not None:
        cached = _CONFIG_RULES_CACHE.get(config_yaml)
        if cached is not None and cached[0] == skey:
            return set(cached[1]), {k: list(v) for k, v in cached[2].items()}

    section = ""
    try:
        with open(config_yaml, "r", encoding="utf-8", errors="replace") as fh:
            for raw in fh:
                line = raw.rstrip("\r\n")
                stripped = line.strip()
                if not stripped or stripped.startswith("#"):
                    continue
                if not line[0].isspace():
                    key = stripped.split(":", 1)[0].strip()
                    section = key
                    continue

                if section == "proxy-groups":
                    if stripped.startswith("- name:") or stripped.startswith("name:"):
                        val = stripped.split(":", 1)[1].strip().strip("'\"")
                        if val and val.upper() not in _BUILTIN_NON_PROXY:
                            groups_in_cfg.add(val)
                elif section == "rules":
                    if not stripped.startswith("- "):
                        continue
                    rule_body = stripped[2:].strip().strip("'\"")
                    # Убираем inline-комментарий
                    if " #" in rule_body:
                        rule_body = rule_body.split(" #", 1)[0].rstrip()
                    parts = [p.strip() for p in rule_body.split(",")]
                    if len(parts) < 3:
                        continue
                    rtype = parts[0].upper()
                    if rtype not in ("DOMAIN", "DOMAIN-SUFFIX"):
                        continue
                    host = parts[1].lower().lstrip(".")
                    target_group = parts[2]
                    if target_group.upper() in _BUILTIN_NON_PROXY:
                        continue
                    if not _is_good_suggested_domain(host):
                        continue
                    lst = domains_by_group.setdefault(target_group, [])
                    if host not in lst:
                        lst.append(host)
    except OSError:
        pass
    if skey is not None:
        _CONFIG_RULES_CACHE[config_yaml] = (
            skey,
            set(groups_in_cfg),
            {k: list(v) for k, v in domains_by_group.items()},
        )
    return groups_in_cfg, domains_by_group


def discover_service_suggestions(
    *,
    config_yaml: Optional[str],
    data_dir: str,
    tsv_path: Optional[str] = None,
    max_per_group: int = MAX_SUGGESTIONS_PER_GROUP,
) -> List[Dict[str, Any]]:
    """Предлагает дополнительные адреса для групп из config.yaml и встроенного справочника.

    Исключает адреса, уже добавленные в эффективный план проверки.
    Ничего не меняет в config.yaml и не добавляет адреса автоматически.
    """
    plan = load_effective_service_plan(tsv_path, data_dir)
    cfg_groups, rules_domains = _extract_rules_domains_from_config(config_yaml)

    candidate_groups = sorted(
        (set(plan.keys()) & (cfg_groups if cfg_groups else set(plan.keys())))
        | set(rules_domains.keys())
        | (set(BUILTIN_SERVICE_SUGGESTIONS.keys()) & (cfg_groups if cfg_groups else set(BUILTIN_SERVICE_SUGGESTIONS.keys())))
    )

    out: List[Dict[str, Any]] = []
    for gname in candidate_groups:
        existing_urls = {u for _, u in (plan.get(gname, {}).get("targets") or [])}
        existing_hosts = {urllib.parse.urlsplit(u).hostname or "" for u in existing_urls}
        items: List[Dict[str, str]] = []
        seen_hosts: Set[str] = set()

        # 1. Сначала проверенные популярные адреса из справочника
        for url in BUILTIN_SERVICE_SUGGESTIONS.get(gname, []):
            host = (urllib.parse.urlsplit(url).hostname or "").lower()
            if not host or url in existing_urls or host in existing_hosts or host in seen_hosts:
                continue
            seen_hosts.add(host)
            items.append({"label": host, "url": url, "source": "preset"})

        # 2. Затем домены из rules: config.yaml (короткие корневые домены первыми)
        raw_hosts = list(rules_domains.get(gname, []))
        raw_hosts.sort(key=lambda h: (h.count("."), len(h), h))
        for host in raw_hosts:
            if len(items) >= max_per_group:
                break
            if host in existing_hosts or host in seen_hosts:
                continue
            url = "https://" + host
            if url in existing_urls:
                continue
            seen_hosts.add(host)
            items.append({"label": host, "url": url, "source": "config"})

        if items:
            out.append({
                "group": gname,
                "suggestions": items[:max_per_group],
            })
    return out


def load_service_checks(tsv_path: str) -> Dict[str, List[Tuple[str, str]]]:
    """Читает services.default.tsv и возвращает {group_title: [(label, url), ...]}."""
    id_to_title: Dict[str, str] = {}
    checks_by_id: Dict[str, List[Tuple[str, str]]] = {}
    if not tsv_path or not os.path.isfile(tsv_path):
        return {}
    try:
        with open(tsv_path, "r", encoding="utf-8", errors="replace") as fh:
            for raw in fh:
                line = raw.strip()
                if not line or line.startswith("#"):
                    continue
                parts = line.split("\t")
                kind = parts[0]
                if kind == "svc" and len(parts) >= 3:
                    id_to_title[parts[1].strip()] = parts[2].strip()
                elif kind == "check" and len(parts) >= 3:
                    sid = parts[1].strip()
                    url = parts[2].strip()
                    if not url:
                        continue
                    parsed = urllib.parse.urlsplit(url)
                    label = parsed.hostname or url
                    checks_by_id.setdefault(sid, []).append((label, url))
    except OSError:
        return {}

    out: Dict[str, List[Tuple[str, str]]] = {}
    for sid, targets in checks_by_id.items():
        title = id_to_title.get(sid)
        if title and targets:
            out[title] = targets
    return out


def resolve_group_route_chain(
    proxies_map: Dict[str, Any],
    group_name: str,
    *,
    max_depth: int = 12,
) -> Tuple[Optional[str], Optional[str], List[str]]:
    """Разрешает цепочку `now` группы до конечной прокси-ноды или встроенного выхода.

    Возвращает `(leaf, non_proxy, chain)`:
    - `chain` содержит шаги после самой `group_name`, например
      `["⚡ Быстрый пул", "[sub1] DE-01"]` или `["[sub1] FI-02"]` или `["DIRECT"]`.
    """
    if not isinstance(proxies_map, dict) or group_name not in proxies_map:
        return None, None, []
    cur = group_name
    seen: Set[str] = set()
    chain: List[str] = []
    for _ in range(max_depth):
        if cur in seen:
            return None, None, []
        seen.add(cur)
        entry = proxies_map.get(cur)
        if not isinstance(entry, dict):
            return None, None, []
        now = entry.get("now")
        if not isinstance(now, str) or not now:
            if cur == group_name:
                return None, None, []
            upper_cur = cur.upper()
            if upper_cur in _BUILTIN_NON_PROXY:
                return None, upper_cur, chain
            return cur, None, chain
        chain.append(now)
        upper_now = now.upper()
        if upper_now in _BUILTIN_NON_PROXY:
            return None, upper_now, chain
        if now not in proxies_map:
            return now, None, chain
        cur = now
    return None, None, []


def resolve_group_route(
    proxies_map: Dict[str, Any],
    group_name: str,
    *,
    max_depth: int = 12,
) -> Tuple[Optional[str], Optional[str]]:
    """Разрешает цепочку `now` группы до конечной прокси-ноды или встроенного выхода.

    Возвращает `(leaf, non_proxy)`:
    - `(leaf, None)` если группа ведёт к прокси-ноде;
    - `(None, terminal)` если цепочка оканчивается на `DIRECT`/`REJECT`/и т.п.;
    - `(None, None)` если группа не найдена, пуста или содержит цикл.
    """
    leaf, non_proxy, _ = resolve_group_route_chain(proxies_map, group_name, max_depth=max_depth)
    return leaf, non_proxy


def resolve_group_leaf(proxies_map: Dict[str, Any], group_name: str, *, max_depth: int = 12) -> Optional[str]:
    """Разрешает цепочку `now` группы до конечной прокси-ноды.

    Возвращает None, если группа не найдена, ведёт в DIRECT/REJECT или содержит цикл.
    """
    leaf, _ = resolve_group_route(proxies_map, group_name, max_depth=max_depth)
    return leaf


def load_service_icons(
    tsv_path: Optional[str],
    config_yaml: Optional[str] = None,
) -> Dict[str, str]:
    """Возвращает карту `{group_title: icon_url}` из services.default.tsv и config.yaml.

    Иконки из `proxy-groups:` в `config.yaml` имеют приоритет над встроенными из TSV.
    """
    cache_id = (tsv_path or "", config_yaml or "")
    sig = (_stat_key(tsv_path), _stat_key(config_yaml))
    cached = _ICONS_CACHE.get(cache_id)
    if cached is not None and cached[0] == sig:
        return dict(cached[1])

    icons: Dict[str, str] = {}
    if tsv_path and os.path.isfile(tsv_path):
        id_to_title: Dict[str, str] = {}
        icon_by_id: Dict[str, str] = {}
        try:
            with open(tsv_path, "r", encoding="utf-8", errors="replace") as fh:
                for raw in fh:
                    line = raw.strip()
                    if not line or line.startswith("#"):
                        continue
                    parts = line.split("\t")
                    if parts[0] == "svc" and len(parts) >= 3:
                        id_to_title[parts[1].strip()] = parts[2].strip()
                    elif parts[0] == "icon" and len(parts) >= 3:
                        url = parts[2].strip()
                        if url.startswith(("http://", "https://")):
                            icon_by_id[parts[1].strip()] = url
        except OSError:
            pass
        for sid, url in icon_by_id.items():
            title = id_to_title.get(sid)
            if title:
                icons[title] = url

    if config_yaml and os.path.isfile(config_yaml):
        section = ""
        current_group = ""
        try:
            with open(config_yaml, "r", encoding="utf-8", errors="replace") as fh:
                for raw in fh:
                    line = raw.rstrip("\r\n")
                    stripped = line.strip()
                    if not stripped or stripped.startswith("#"):
                        continue
                    if not line[0].isspace():
                        section = stripped.split(":", 1)[0].strip()
                        current_group = ""
                        continue
                    if section != "proxy-groups":
                        continue
                    if stripped.startswith("- name:") or (stripped.startswith("name:") and not current_group):
                        val = stripped.split(":", 1)[1].strip()
                        if " #" in val:
                            val = val.split(" #", 1)[0].rstrip()
                        current_group = val.strip("'\"")
                        continue
                    if stripped.startswith("- "):
                        # Другой элемент списка (например, flow-запись или новый блок без name в первой строке)
                        current_group = ""
                        if "name:" in stripped and "icon:" in stripped:
                            inner = stripped[2:].strip().strip("{}")
                            parts_map: Dict[str, str] = {}
                            for chunk in inner.split(","):
                                if ":" in chunk:
                                    k, v = chunk.split(":", 1)
                                    parts_map[k.strip()] = v.strip().strip("'\"")
                            gname = parts_map.get("name", "")
                            iurl = parts_map.get("icon", "")
                            if gname and iurl.startswith(("http://", "https://")):
                                icons[gname] = iurl
                        continue
                    if current_group and stripped.startswith("icon:"):
                        val = stripped.split(":", 1)[1].strip()
                        if " #" in val:
                            val = val.split(" #", 1)[0].rstrip()
                        url = val.strip("'\"")
                        if url.startswith(("http://", "https://")):
                            icons[current_group] = url
        except OSError:
            pass

    _ICONS_CACHE[cache_id] = (sig, dict(icons))
    return icons


def save_service_routes(runtime_dir: str, routes: Dict[str, Dict[str, Any]]) -> str:
    """Атомарно сохраняет текущие маршруты групп сервисов в runtime_dir (в RAM /tmp)."""
    os.makedirs(runtime_dir, exist_ok=True)
    target = os.path.join(runtime_dir, "service_routes.json")
    fd, tmp_path = tempfile.mkstemp(prefix=".mst-svcr-", suffix=".tmp", dir=runtime_dir)
    try:
        payload = json.dumps(routes, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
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


def load_service_routes(runtime_dir: Optional[str]) -> Dict[str, Dict[str, Any]]:
    """Читает карту маршрутов групп сервисов из runtime_dir/service_routes.json."""
    if not runtime_dir:
        return {}
    path = os.path.join(runtime_dir, "service_routes.json")
    if not os.path.isfile(path):
        return {}
    try:
        with open(path, "r", encoding="utf-8") as fh:
            raw = json.load(fh)
    except (OSError, ValueError):
        return {}
    if not isinstance(raw, dict):
        return {}
    out: Dict[str, Dict[str, Any]] = {}
    for gname, item in raw.items():
        if isinstance(gname, str) and isinstance(item, dict):
            raw_chain = item.get("chain")
            chain = [str(x) for x in raw_chain if isinstance(x, str) and x] if isinstance(raw_chain, list) else []
            out[gname] = {
                "kind": str(item.get("kind") or ""),
                "route": str(item.get("route") or ""),
                "chain": chain,
            }
    return out


class _UnixHTTPConnection(http.client.HTTPConnection):
    def __init__(self, socket_path: str, timeout: float) -> None:
        super().__init__("localhost", timeout=timeout)
        self._socket_path = socket_path

    def connect(self) -> None:
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(self.timeout)
        sock.connect(self._socket_path)
        self.sock = sock


def provider_by_node(payload: Dict[str, Any]) -> Dict[str, Optional[str]]:
    """Сопоставляет ноды с провайдерами. При совпадении имён выбирать наугад нельзя."""
    owners: Dict[str, Optional[str]] = {}
    providers = payload.get("providers")
    if not isinstance(providers, dict):
        return owners
    for name, provider in providers.items():
        if not name or not isinstance(provider, dict) or provider.get("vehicleType") == "Compatible":
            continue
        for node in provider.get("proxies") or []:
            key = node.get("name") if isinstance(node, dict) else None
            if isinstance(key, str) and key:
                owners[key] = name if key not in owners else None
    return owners


def is_builtin_route(name: str, node_type: str = "") -> bool:
    """Служебные маршруты Mihomo нельзя проверять как отдельные прокси."""
    return name.upper() in _BUILTIN_NON_PROXY or node_type.upper() in _BUILTIN_NON_PROXY


def probe_proxy_delay(
    ctrl_cfg: ControllerConfig,
    proxy_name: str,
    url: str,
    *,
    provider: Optional[str] = None,
    timeout_ms: int = 4000,
    max_bytes: int = 64 * 1024,
    expected: Optional[str] = None,
) -> Tuple[Optional[bool], Optional[int]]:
    """Проверяет один маршрут. None означает отсутствие результата от контроллера."""
    if not proxy_name or is_builtin_route(proxy_name):
        return None, None
    if not ctrl_cfg.unix_socket and ctrl_cfg.host.lower() not in LOOPBACK_HOSTS:
        return None, None

    t_ms = max(500, min(15000, int(timeout_ms)))
    sock_timeout = (t_ms / 1000.0) + 1.5
    quoted_name = urllib.parse.quote(proxy_name, safe="")
    params = {"url": url, "timeout": str(t_ms)}
    if expected:
        params["expected"] = str(expected)
    qs = urllib.parse.urlencode(params)
    if provider:
        quoted_provider = urllib.parse.quote(provider, safe="")
        path = f"/providers/proxies/{quoted_provider}/{quoted_name}/healthcheck?{qs}"
    else:
        path = f"/proxies/{quoted_name}/delay?{qs}"

    headers = {"Accept": "application/json", "Connection": "close"}
    if ctrl_cfg.secret:
        headers["Authorization"] = f"Bearer {ctrl_cfg.secret}"

    conn: Optional[http.client.HTTPConnection] = None
    try:
        if ctrl_cfg.unix_socket:
            conn = _UnixHTTPConnection(ctrl_cfg.unix_socket, timeout=sock_timeout)
        else:
            conn = http.client.HTTPConnection(ctrl_cfg.host, ctrl_cfg.port, timeout=sock_timeout)
        conn.request("GET", path, headers=headers)
        resp = conn.getresponse()
        raw = resp.read(max_bytes + 1)
        if resp.status in (503, 504):
            return False, None
        if resp.status != 200 or len(raw) > max_bytes:
            return None, None
        data = json.loads(raw.decode("utf-8"))
        delay = data.get("delay") if isinstance(data, dict) else None
        if isinstance(delay, int) and not isinstance(delay, bool) and delay >= 0:
            return (True, delay) if delay else (False, None)
        return None, None
    except (OSError, http.client.HTTPException, ValueError):
        return None, None
    finally:
        if conn is not None:
            try:
                conn.close()
            except OSError:
                pass


def probe_direct_delay(
    url: str,
    *,
    timeout_ms: int = 4000,
) -> Tuple[Optional[bool], Optional[int]]:
    """Прямая HTTP HEAD-проверка с роутера (DIRECT) для сервисных групп.

    200-399 и 405 считаются успешным ответом хоста; 401/403/451/5xx, таймаут
    и сетевые ошибки возвращают (False, None). Невалидный URL возвращает (None, None).
    """
    raw_url = str(url or "").strip()
    if not raw_url or not raw_url.lower().startswith(("http://", "https://")):
        return None, None
    timeout_s = max(0.5, min(15.0, float(timeout_ms) / 1000.0))
    started = time.monotonic()
    req = urllib.request.Request(
        raw_url,
        method="HEAD",
        headers={"User-Agent": "mihomo-speedtest-service-check/1"},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout_s) as resp:
            ms = max(1, int(round((time.monotonic() - started) * 1000)))
            code = getattr(resp, "status", None) or resp.getcode()
            if isinstance(code, int) and 200 <= code < 400:
                return True, ms
            return False, None
    except urllib.error.HTTPError as exc:
        ms = max(1, int(round((time.monotonic() - started) * 1000)))
        if int(exc.code) == 405:
            return True, ms
        return False, None
    except Exception:
        return False, None
