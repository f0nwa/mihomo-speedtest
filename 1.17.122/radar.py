#!/usr/bin/env python3
"""Ядро детектора и фильтрации радара новых недоступных адресов (Этап А).

Отвечает за:
- нормализацию доменов и схлопывание поддоменов до базового домена (eTLD+1);
- жёсткий отсев голых IP, локальных/служебных зон, региональных прямых доменов
  (.ru, .рф, .su, .by, .kz), фоновой телеметрии и доменов, уже описанных в
  config.yaml / config-state/;
- разбор локального потока ошибок `GET /logs?level=warning` и зависших сессий
  `GET /connections` (`Match -> DIRECT`, `upload > 0`, `download == 0`);
- скользящее окно повторов в RAM с жёсткими лимитами памяти (0 записей на USB).
"""

from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
import base64
import http.client
import ipaddress
import json
import os
import random
import re
import socket
import struct
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable, Deque, Dict, Iterator, List, Optional, Sequence, Set, Tuple

from monitoring.coordinator import JobCoordinator
from monitoring.custom_monitors import _is_forbidden_host
from monitoring.host_check import (
    DEFAULT_CONTROL_URL,
    FAST_POOL_NAME,
    run_single_candidate_probe,
    select_candidates,
)
from monitoring.mihomo_client import ControllerConfig, LOOPBACK_HOSTS
from monitoring.services import probe_proxy_delay, resolve_group_route_chain


# Единый критерий HTTP-кодов для радара (используется в Порции 2):
# 200..499 кроме 403, 429 и 451. Живые API-поддомены (401/404/405) считаются
# доступными, а геоблоки 403/429/451 и 5xx - отказом.
RADAR_EXPECTED_STATUS = "200-402,404-428,430-450,452-499"
RADAR_BLOCKED_HTTP_CODES = frozenset({403, 429, 451})
RADAR_ALLOWED_PORTS = frozenset({80, 443, 8080, 8443})

MAX_LOG_LINE_BYTES = 4096
MAX_CONNECTIONS_BYTES = 1024 * 1024  # 1 МиБ
MAX_CANDIDATES = 256
MAX_SEEN_CONN_IDS = 512
MAX_COOLDOWNS = 512
MAX_HOST_COOLDOWNS = 512
MAX_EVENTS_PER_CANDIDATE = 32
MAX_SOURCE_IPS_PER_FINDING = 5
CHUNK_SIZE = 16384

DEFAULT_MIN_FAILURES = 3
DEFAULT_WINDOW_S = 180.0
DEFAULT_MIN_SPAN_S = 4.0
DEFAULT_COOLDOWN_S = 1800.0
DEFAULT_NXDOMAIN_COOLDOWN_S = 86400.0
DEFAULT_STALL_AGE_S = 5.0

DNS_TYPE_A = 1
DNS_TYPE_AAAA = 28
DNS_RCODE_NOERROR = 0
DNS_RCODE_NXDOMAIN = 3
DEFAULT_DOH_ENDPOINTS = (
    "https://1.1.1.1/dns-query",
    "https://8.8.8.8/resolve",
)

RADAR_PREFS_FILENAME = "radar_prefs.json"
RADAR_FINDINGS_FILENAME = "radar_findings.json"
RADAR_RECHECK_FILENAME = "radar_recheck.json"
RADAR_AUTO_BYPASS_FILENAME = "radar_auto_bypass.json"

AUTO_BYPASS_PROVIDER = "mst_auto_bypass"
AUTO_BYPASS_RULES_REL = os.path.join("rule-providers", "mst-auto-bypass.txt")
VALID_AUTO_BYPASS_TTL_H = (6, 24, 72)
DEFAULT_AUTO_BYPASS_TTL_H = 24
MAX_AUTO_BYPASS_ENTRIES = 50
AUTO_BYPASS_SYNC_INTERVAL_S = 60.0

MAX_IGNORED_DOMAINS = 200
MAX_FINDINGS = 50
MAX_VERIFY_QUEUE = 8
DEFAULT_VERIFY_INTERVAL_S = 20.0
DEFAULT_VERIFY_BUDGET_S = 20.0
DEFAULT_CONNECTIONS_POLL_S = 15.0
DEFAULT_STAGE2_LIMIT = 10
DEFAULT_STAGE2_TARGET_OK = 2
BYPASS_GROUP_PRIORITY = (
    "Заблок. сервисы",
    "⚡ Самые быстрые + Fallback",
    FAST_POOL_NAME,
)

LOCAL_SUFFIXES = (
    ".local",
    ".lan",
    ".arpa",
    ".internal",
    ".localhost",
    ".home",
    ".home.arpa",
    ".keenetic.io",
    ".keenetic.pro",
    ".keenetic.net",
    ".ndns.ru",
)
LOCAL_EXACT = frozenset({
    "localhost",
    "keenetic.io",
    "keenetic.pro",
    "keenetic.net",
    "ndns.ru",
})

# Региональные зоны, которые никогда не должны уводиться через зарубежный прокси
REGIONAL_DIRECT_TLDS = frozenset({"ru", "xn--p1ai", "su", "by", "kz"})

# Распространённые двухкомпонентные публичные суффиксы для выделения eTLD+1
MULTIPART_PUBLIC_SUFFIXES = frozenset({
    "co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk", "net.uk",
    "com.au", "net.au", "org.au", "edu.au", "gov.au",
    "co.jp", "ne.jp", "or.jp", "go.jp", "ac.jp",
    "com.tr", "org.tr", "net.tr", "gov.tr",
    "com.br", "net.br", "org.br",
    "com.cn", "net.cn", "org.cn",
    "com.tw", "org.tw", "net.tw",
    "com.hk", "org.hk",
    "com.sg", "org.sg",
    "co.kr", "or.kr",
    "co.il", "org.il",
    "co.in", "org.in", "net.in",
    "com.ua", "org.ua", "net.ua",
    "com.mx", "org.mx",
    "co.nz", "org.nz", "net.nz",
    "com.pl", "net.pl", "org.pl",
    "com.ar", "com.co", "co.za", "com.vn", "com.my", "com.ph", "co.id", "co.th",
})

# Компактный встроенный фильтр фоновой телеметрии и рекламных/аналитических SDK
DEFAULT_NOISE_DOMAINS = frozenset({
    "app-measurement.com",
    "doubleclick.net",
    "googlesyndication.com",
    "googleadservices.com",
    "google-analytics.com",
    "adservice.google.com",
    "crashlytics.com",
    "firebaselogging.googleapis.com",
    "events.data.microsoft.com",
    "telemetry.microsoft.com",
    "vortex.data.microsoft.com",
    "watson.telemetry.microsoft.com",
    "metrics.icloud.com",
    "xp.apple.com",
    "analytics.tiktok.com",
    "sentry.io",
    "bugsnag.com",
    "datadoghq.com",
    "mixpanel.com",
    "amplitude.com",
    "segment.io",
    "appsflyer.com",
    "adjust.com",
    "branch.io",
    "onesignal.com",
    "scorecardresearch.com",
})

_DNS_LABEL_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")

# Пример payload Mihomo (tunnel/tunnel.go logMetadataErr):
# [TCP] dial DIRECT (match Match/) 192.168.10.50:51234 --> api2.cursor.com:443 error: i/o timeout
_LOG_DIAL_ERR_RE = re.compile(
    r"^\[(?P<net>TCP|UDP)\]\s+dial\s+(?P<outbound>\S+)\s+"
    r"\(match\s+(?P<rule>[^/)]+)(?:/(?P<payload>[^)]*))?\)\s+"
    r"(?P<src>\S+)\s+-->\s+(?P<dst>\S+)\s+error:\s*(?P<err>.+)$",
    re.IGNORECASE,
)

# Извлечение DOMAIN / DOMAIN-SUFFIX из правил config.yaml и user-rules.txt
_RULE_DOMAIN_RE = re.compile(
    r"(?:^|[\s,(])(?P<kind>DOMAIN-SUFFIX|DOMAIN)\s*,\s*(?P<dom>[A-Za-z0-9._-]+)",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class RadarSignal:
    """Единичное событие сбоя подключения из Mihomo (/logs или /connections)."""

    host: str
    port: int
    kind: str  # "dial_error" | "tls_freeze"
    detail: str
    ts_mono: float
    conn_id: str = ""
    source_group: str = ""
    source_ip: str = ""


@dataclass(frozen=True)
class RadarTrigger:
    """Подтверждённый кандидат, прошедший окно повторов и готовый к проверке."""

    base_domain: str
    sample_host: str
    fail_count: int
    first_seen_mono: float
    last_seen_mono: float
    trigger_kind: str  # "dial_error" | "tls_freeze" | "mixed"
    last_detail: str
    source_group: str = ""
    source_ips: Tuple[str, ...] = ()


@dataclass
class _CandidateWindow:
    base_domain: str
    sample_host: str
    source_group: str = ""
    events: Deque[Tuple[float, str, str, str, str]] = field(
        default_factory=lambda: deque(maxlen=MAX_EVENTS_PER_CANDIDATE)
    )  # (ts_mono, kind, host, detail, source_ip)
    last_seen_mono: float = 0.0


def _split_host_port(raw: str) -> Tuple[str, Optional[int]]:
    text = raw.strip()
    if not text:
        return "", None
    if text.startswith("["):
        end = text.find("]")
        if end == -1:
            return text, None
        host = text[1:end]
        rest = text[end + 1:]
        if rest.startswith(":") and rest[1:].isdigit():
            return host, int(rest[1:])
        return host, None
    if text.count(":") == 1:
        host, port_s = text.rsplit(":", 1)
        if port_s.isdigit():
            return host, int(port_s)
    return text, None


def _normalize_source_ip(raw: Any) -> str:
    """Извлекает и валидирует IP устройства-источника (без порта); пусто для невалидных."""
    if not isinstance(raw, str):
        return ""
    text = raw.strip()
    if not text:
        return ""
    host, _ = _split_host_port(text)
    host = host.strip().split("%", 1)[0]
    if not host:
        return ""
    try:
        ip_obj = ipaddress.ip_address(host)
    except ValueError:
        return ""
    if ip_obj.is_unspecified:
        return ""
    return str(ip_obj)


def normalize_domain(raw: Any) -> Optional[str]:
    """Нормализует доменное имя; возвращает None для IP, пустых и битых строк."""
    if not isinstance(raw, str):
        return None
    text = raw.strip()
    if not text:
        return None
    host, _ = _split_host_port(text)
    host = host.strip().rstrip(".").lower()
    if not host or len(host) > 253 or "." not in host:
        return None
    # Голые IPv4/IPv6 отбрасываем
    try:
        ipaddress.ip_address(host)
        return None
    except ValueError:
        pass
    # Преобразуем IDN (кириллицу и т.д.) в punycode, если есть не-ASCII
    if not host.isascii():
        try:
            host = host.encode("idna").decode("ascii").lower()
        except UnicodeError:
            return None
    labels = host.split(".")
    if len(labels) < 2:
        return None
    for lbl in labels:
        if not lbl or not _DNS_LABEL_RE.match(lbl):
            return None
    # TLD не может состоять только из цифр
    if labels[-1].isdigit():
        return None
    return host


def extract_base_domain(domain: str) -> str:
    """Выделяет базовый домен (eTLD+1) для группировки поддоменов."""
    norm = normalize_domain(domain)
    if not norm:
        return ""
    parts = norm.split(".")
    if len(parts) <= 2:
        return norm
    tail2 = ".".join(parts[-2:])
    if tail2 in MULTIPART_PUBLIC_SUFFIXES:
        return ".".join(parts[-3:]) if len(parts) >= 3 else norm
    return tail2


def _matches_domain_set(domain: str, domain_set: Set[str]) -> bool:
    if not domain_set:
        return False
    cur = domain
    while cur:
        if cur in domain_set:
            return True
        dot = cur.find(".")
        if dot == -1:
            break
        cur = cur[dot + 1:]
    return False


def _stat_sig(path: Optional[str]) -> Optional[Tuple[int, int]]:
    if not path:
        return None
    try:
        st = os.stat(path)
        return (int(st.st_mtime_ns), int(st.st_size))
    except OSError:
        return None


class ConfiguredDomainIndex:
    """Кэшируемый индекс доменов, уже покрытых правилами config.yaml и config-state/."""

    def __init__(
        self,
        config_yaml: Optional[str] = None,
        config_state_dir: Optional[str] = None,
    ) -> None:
        self.config_yaml = config_yaml
        self.config_state_dir = config_state_dir
        self._sig: Optional[Tuple[Optional[Tuple[int, int]], ...]] = None
        self._exact: Set[str] = set()
        self._suffix: Set[str] = set()

    def _paths(self) -> Tuple[Optional[str], Optional[str], Optional[str]]:
        ur = os.path.join(self.config_state_dir, "user-rules.txt") if self.config_state_dir else None
        svc = os.path.join(self.config_state_dir, "services.tsv") if self.config_state_dir else None
        return (self.config_yaml, ur, svc)

    def _reload_if_needed(self) -> None:
        paths = self._paths()
        sig = tuple(_stat_sig(p) for p in paths)
        if sig == self._sig:
            return
        exact: Set[str] = set()
        suffix: Set[str] = set()

        cfg_path, ur_path, svc_path = paths
        if cfg_path and os.path.isfile(cfg_path):
            self._parse_rules_file(cfg_path, exact, suffix, yaml_section=True)
        if ur_path and os.path.isfile(ur_path):
            self._parse_rules_file(ur_path, exact, suffix, yaml_section=False)
        if svc_path and os.path.isfile(svc_path):
            self._parse_services_tsv(svc_path, exact, suffix)

        self._exact = exact
        self._suffix = suffix
        self._sig = sig

    @staticmethod
    def _parse_rules_file(
        path: str,
        exact: Set[str],
        suffix: Set[str],
        *,
        yaml_section: bool,
    ) -> None:
        in_rules = not yaml_section
        try:
            with open(path, "r", encoding="utf-8", errors="replace") as fh:
                for raw in fh:
                    line = raw.rstrip("\r\n")
                    stripped = line.strip()
                    if not stripped or stripped.startswith("#"):
                        continue
                    if yaml_section and not line[0].isspace():
                        in_rules = stripped.startswith("rules:")
                        continue
                    if not in_rules:
                        continue
                    # Обрезаем inline-комментарий
                    hash_idx = stripped.find(" #")
                    if hash_idx != -1:
                        stripped = stripped[:hash_idx].rstrip()
                    for m in _RULE_DOMAIN_RE.finditer(stripped):
                        dom = normalize_domain(m.group("dom"))
                        if not dom:
                            continue
                        if m.group("kind").upper() == "DOMAIN-SUFFIX":
                            suffix.add(dom)
                        else:
                            exact.add(dom)
        except OSError:
            pass

    @staticmethod
    def _parse_services_tsv(path: str, exact: Set[str], suffix: Set[str]) -> None:
        try:
            with open(path, "r", encoding="utf-8", errors="replace") as fh:
                for raw in fh:
                    line = raw.strip()
                    if not line or line.startswith("#"):
                        continue
                    parts = line.split("\t")
                    if len(parts) >= 4 and parts[0] == "dom":
                        dtype = parts[2].strip().lower()
                        dom = normalize_domain(parts[3])
                        if not dom:
                            continue
                        if dtype == "suffix":
                            suffix.add(dom)
                        elif dtype == "full":
                            exact.add(dom)
        except OSError:
            pass

    def is_covered(self, domain: str) -> bool:
        self._reload_if_needed()
        if domain in self._exact:
            return True
        return _matches_domain_set(domain, self._suffix)


def is_excluded_domain(
    domain: str,
    *,
    ignored: Optional[Set[str]] = None,
    configured: Optional[ConfiguredDomainIndex] = None,
    noise_domains: Set[str] = DEFAULT_NOISE_DOMAINS,
) -> Optional[str]:
    """Проверяет, должен ли домен быть отсеян до окна повторов.

    Возвращает код причины исключения или None, если домен подходит.
    """
    norm = normalize_domain(domain)
    if not norm:
        return "invalid"
    if _is_forbidden_host(norm, allow_local=False) is not None:
        return "local"
    if norm in LOCAL_EXACT or norm.endswith(LOCAL_SUFFIXES):
        return "local"
    tld = norm.rsplit(".", 1)[-1]
    if tld in REGIONAL_DIRECT_TLDS:
        return "regional_direct"
    if _matches_domain_set(norm, noise_domains):
        return "telemetry"
    if ignored and _matches_domain_set(norm, ignored):
        return "ignored"
    if configured is not None and configured.is_covered(norm):
        return "configured"
    return None


def parse_mihomo_warning_log_line(
    raw_line: str,
    *,
    now_mono: Optional[float] = None,
    allowed_ports: Set[int] = RADAR_ALLOWED_PORTS,
) -> Optional[RadarSignal]:
    """Разбирает одну строку потока `GET /logs?level=warning` от Mihomo.

    Принимает как JSON-строку `{"type":"warning","payload":"..."}`, так и
    сырой текст payload. Возвращает RadarSignal только для ошибок `dial DIRECT`
    по правилу `Match` на разрешённых портах с доменным именем.
    """
    if not isinstance(raw_line, str):
        return None
    text = raw_line.strip()
    if not text:
        return None

    payload = text
    if text.startswith("{"):
        try:
            obj = json.loads(text)
        except ValueError:
            return None
        if not isinstance(obj, dict):
            return None
        ltype = str(obj.get("type") or obj.get("level") or "").lower()
        if ltype and ltype not in ("warning", "warn", "error"):
            return None
        payload = str(obj.get("payload") or obj.get("message") or "").strip()
        if not payload:
            return None

    m = _LOG_DIAL_ERR_RE.match(payload)
    if not m:
        return None
    if m.group("outbound").upper() != "DIRECT":
        return None
    rule_name = m.group("rule").strip().lower()
    rule_payload = (m.group("payload") or "").strip()

    dst_host_raw, dst_port = _split_host_port(m.group("dst"))
    if dst_port is None or dst_port not in allowed_ports:
        return None
    host = normalize_domain(dst_host_raw)
    if not host:
        return None

    detail = m.group("err").strip()[:160]
    ts = time.monotonic() if now_mono is None else float(now_mono)
    src_grp = "" if rule_name == "match" else (rule_payload or rule_name)
    src_ip = _normalize_source_ip(m.group("src"))
    return RadarSignal(
        host=host,
        port=dst_port,
        kind="dial_error",
        detail=detail or "dial DIRECT error",
        ts_mono=ts,
        source_group=src_grp,
        source_ip=src_ip,
    )


def _parse_rfc3339_ts(raw: Any) -> Optional[float]:
    if not isinstance(raw, str) or not raw.strip():
        return None
    s = raw.strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    # Python 3.11+ fromisoformat принимает 3/6 цифр в дробной части, но 9 цифр
    # (наносекунды Go time.RFC3339Nano) обрезаем до 6 цифр микросекунд.
    dot = s.find(".")
    if dot != -1:
        tz_pos = -1
        for sep in ("+", "-"):
            idx = s.find(sep, dot)
            if idx != -1:
                tz_pos = idx
                break
        if tz_pos != -1:
            frac = s[dot + 1:tz_pos]
            s = s[:dot + 1] + (frac[:6].ljust(6, "0")) + s[tz_pos:]
        else:
            frac = s[dot + 1:]
            s = s[:dot + 1] + (frac[:6].ljust(6, "0"))
    try:
        dt = datetime.fromisoformat(s)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.timestamp()


def extract_stalled_connections(
    payload: Dict[str, Any],
    *,
    now_wall: Optional[float] = None,
    now_mono: Optional[float] = None,
    stall_age_s: float = DEFAULT_STALL_AGE_S,
    allowed_ports: Set[int] = RADAR_ALLOWED_PORTS,
) -> List[RadarSignal]:
    """Находит зависшие DIRECT-сессии с `upload > 0` и `download == 0`."""
    if not isinstance(payload, dict):
        return []
    conns = payload.get("connections")
    if not isinstance(conns, list):
        return []

    wall = time.time() if now_wall is None else float(now_wall)
    mono = time.monotonic() if now_mono is None else float(now_mono)
    min_age = max(1.0, float(stall_age_s))
    staged: List[Tuple[float, RadarSignal]] = []

    for item in conns:
        if not isinstance(item, dict):
            continue
        chains = item.get("chains")
        if not isinstance(chains, list) or not chains:
            continue
        # В Mihomo chains идёт от конечного выхода к группе: ["DIRECT"] или ["DIRECT", "Discord"]
        if str(chains[0]).upper() != "DIRECT":
            continue

        upload = item.get("upload")
        download = item.get("download")
        if not isinstance(upload, (int, float)) or not isinstance(download, (int, float)):
            continue
        if upload <= 0 or download != 0:
            continue

        start_ts = _parse_rfc3339_ts(item.get("start"))
        if start_ts is None:
            continue
        age_s = wall - start_ts
        if age_s < min_age:
            continue

        meta = item.get("metadata")
        if not isinstance(meta, dict):
            continue
        raw_port = meta.get("destinationPort")
        try:
            port = int(str(raw_port))
        except (TypeError, ValueError):
            continue
        if port not in allowed_ports:
            continue

        host = normalize_domain(meta.get("sniffHost") or meta.get("host"))
        if not host:
            continue

        source_group = ""
        if len(chains) >= 2:
            cand_grp = str(chains[-1] or "").strip()
            if cand_grp and cand_grp.upper() != "DIRECT":
                source_group = cand_grp

        # Сохраняем реальный относительный разнос по времени старта соединений
        # (ограниченный 120 с, чтобы долго висящие сессии не выпадали из окна).
        rel_ts = mono - min(max(0.0, age_s), 120.0)
        conn_id = str(item.get("id") or "")
        src_ip = _normalize_source_ip(meta.get("sourceIP"))
        staged.append((
            start_ts,
            RadarSignal(
                host=host,
                port=port,
                kind="tls_freeze",
                detail=f"upload={int(upload)} Б, download=0 Б ({int(age_s)} с)",
                ts_mono=rel_ts,
                conn_id=conn_id,
                source_group=source_group,
                source_ip=src_ip,
            ),
        ))
    staged.sort(key=lambda pair: pair[0])
    return [sig for _, sig in staged]


class _UnixHTTPConnection(http.client.HTTPConnection):
    def __init__(self, sock_path: str, timeout: float) -> None:
        super().__init__("localhost", timeout=timeout)
        self._sock_path = sock_path

    def connect(self) -> None:
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(self.timeout)
        sock.connect(self._sock_path)
        self.sock = sock


def _open_local_controller_conn(
    ctrl_cfg: ControllerConfig,
    timeout_s: float,
) -> Optional[http.client.HTTPConnection]:
    if not ctrl_cfg.unix_socket and ctrl_cfg.host.lower() not in LOOPBACK_HOSTS:
        return None
    if ctrl_cfg.unix_socket:
        return _UnixHTTPConnection(ctrl_cfg.unix_socket, timeout=timeout_s)
    return http.client.HTTPConnection(ctrl_cfg.host, ctrl_cfg.port, timeout=timeout_s)


def fetch_connections_snapshot(
    ctrl_cfg: ControllerConfig,
    *,
    timeout_s: float = 3.0,
    max_bytes: int = MAX_CONNECTIONS_BYTES,
) -> Optional[Dict[str, Any]]:
    """Читает `GET /connections` с жёстким лимитом размера (при превышении возвращает None)."""
    conn = _open_local_controller_conn(ctrl_cfg, timeout_s=max(0.5, float(timeout_s)))
    if conn is None:
        return None
    limit = max(4096, int(max_bytes))
    try:
        headers = {"Accept": "application/json", "Connection": "close"}
        if ctrl_cfg.secret:
            headers["Authorization"] = f"Bearer {ctrl_cfg.secret}"
        conn.request("GET", "/connections", headers=headers)
        resp = conn.getresponse()
        if resp.status != 200:
            return None
        cl = resp.getheader("Content-Length")
        if cl is not None:
            try:
                if int(cl) > limit:
                    return None
            except ValueError:
                pass
        chunks: List[bytes] = []
        total = 0
        while True:
            chunk = resp.read(CHUNK_SIZE)
            if not chunk:
                break
            total += len(chunk)
            if total > limit:
                return None
            chunks.append(chunk)
        parsed = json.loads(b"".join(chunks).decode("utf-8"))
        return parsed if isinstance(parsed, dict) else None
    except (OSError, http.client.HTTPException, ValueError):
        return None
    finally:
        try:
            conn.close()
        except OSError:
            pass


def _open_local_raw_socket(
    ctrl_cfg: ControllerConfig,
    timeout_s: float,
) -> Optional[socket.socket]:
    if not ctrl_cfg.unix_socket and ctrl_cfg.host.lower() not in LOOPBACK_HOSTS:
        return None
    if ctrl_cfg.unix_socket:
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(timeout_s)
        sock.connect(ctrl_cfg.unix_socket)
        return sock
    return socket.create_connection((ctrl_cfg.host, ctrl_cfg.port), timeout=timeout_s)


def iter_warning_log_lines(
    ctrl_cfg: ControllerConfig,
    *,
    stop_event: threading.Event,
    connect_timeout_s: float = 5.0,
    read_timeout_s: float = 2.0,
    max_line_bytes: int = MAX_LOG_LINE_BYTES,
) -> Iterator[str]:
    """Потоково читает строки из локального `GET /logs?level=warning` (WebSocket или HTTP).

    В Mihomo v1.19.x обычный HTTP GET /logs буферизует заголовки 200 OK до
    первого события, тогда как WebSocket (`Upgrade: websocket`) отвечает
    `101 Switching Protocols` сразу. Поддерживается и fallback на HTTP 200.
    """
    sock: Optional[socket.socket] = None
    limit = max(256, int(max_line_bytes))
    try:
        sock = _open_local_raw_socket(ctrl_cfg, timeout_s=max(0.5, float(connect_timeout_s)))
        if sock is None:
            return
        ws_key = base64.b64encode(os.urandom(16)).decode("ascii")
        host_hdr = "localhost" if ctrl_cfg.unix_socket else f"{ctrl_cfg.host}:{ctrl_cfg.port}"
        req_lines = [
            "GET /logs?level=warning HTTP/1.1",
            f"Host: {host_hdr}",
            "Upgrade: websocket",
            "Connection: Upgrade",
            f"Sec-WebSocket-Key: {ws_key}",
            "Sec-WebSocket-Version: 13",
            "Accept: application/json",
        ]
        if ctrl_cfg.secret:
            req_lines.append(f"Authorization: Bearer {ctrl_cfg.secret}")
        req_raw = ("\r\n".join(req_lines) + "\r\n\r\n").encode("ascii")
        sock.sendall(req_raw)

        # Читаем HTTP-заголовки ответа
        hdr_buf = bytearray()
        while b"\r\n\r\n" not in hdr_buf:
            chunk = sock.recv(2048)
            if not chunk:
                return
            hdr_buf.extend(chunk)
            if len(hdr_buf) > 16384:
                return
        sep = hdr_buf.find(b"\r\n\r\n")
        head_text = hdr_buf[:sep].decode("latin-1", errors="replace")
        rest = bytearray(hdr_buf[sep + 4:])
        status_line = head_text.splitlines()[0] if head_text else ""
        is_ws = " 101 " in status_line
        is_http_ok = " 200 " in status_line
        if not is_ws and not is_http_ok:
            return

        sock.settimeout(max(0.2, float(read_timeout_s)))

        if is_ws:
            def _read_exact(n_bytes: int) -> Optional[bytes]:
                while len(rest) < n_bytes:
                    if stop_event.is_set():
                        return None
                    try:
                        c = sock.recv(max(2048, n_bytes - len(rest)))
                    except socket.timeout:
                        continue
                    except OSError:
                        return None
                    if not c:
                        return None
                    rest.extend(c)
                out = bytes(rest[:n_bytes])
                del rest[:n_bytes]
                return out

            def _discard_exact(n_bytes: int) -> bool:
                rem = n_bytes
                if rest:
                    take = min(rem, len(rest))
                    del rest[:take]
                    rem -= take
                while rem > 0:
                    if stop_event.is_set():
                        return False
                    try:
                        c = sock.recv(min(4096, rem))
                    except socket.timeout:
                        continue
                    except OSError:
                        return False
                    if not c:
                        return False
                    rem -= len(c)
                return True

            while not stop_event.is_set():
                hdr2 = _read_exact(2)
                if hdr2 is None:
                    break
                b0, b1 = hdr2[0], hdr2[1]
                opcode = b0 & 0x0F
                masked = (b1 & 0x80) != 0
                plen = b1 & 0x7F
                if plen == 126:
                    ext = _read_exact(2)
                    if ext is None:
                        break
                    plen = struct.unpack("!H", ext)[0]
                elif plen == 127:
                    ext = _read_exact(8)
                    if ext is None:
                        break
                    plen = struct.unpack("!Q", ext)[0]
                mask_key = _read_exact(4) if masked else b""
                if masked and not mask_key:
                    break
                if opcode == 0x8:  # Close
                    break
                if opcode == 0x9:  # Ping -> Pong
                    if plen <= 125:
                        pdata = _read_exact(plen)
                        if pdata is None:
                            break
                        pmask = os.urandom(4)
                        mbytes = bytes(pdata[i] ^ pmask[i & 3] for i in range(len(pdata)))
                        try:
                            sock.sendall(bytes([0x8A, 0x80 | len(pdata)]) + pmask + mbytes)
                        except OSError:
                            break
                    elif not _discard_exact(plen):
                        break
                    continue
                if opcode == 0xA:  # Pong
                    if plen and not _discard_exact(plen):
                        break
                    continue
                if plen > limit:
                    if not _discard_exact(plen):
                        break
                    continue
                data = _read_exact(plen) if plen else b""
                if data is None:
                    break
                if masked and mask_key:
                    data = bytes(data[i] ^ mask_key[i & 3] for i in range(len(data)))
                if opcode in (0x1, 0x0):
                    text = data.decode("utf-8", errors="replace")
                    for line in text.splitlines():
                        s = line.strip()
                        if s:
                            yield s
            return

        # Fallback: обычный HTTP 200 NDJSON (например, для простых тестовых серверов)
        buf = bytearray()
        discarding = False

        def _feed(chunk_bytes: bytes) -> Iterator[str]:
            nonlocal discarding
            pos = 0
            n = len(chunk_bytes)
            while pos < n:
                nl = chunk_bytes.find(b"\n", pos)
                if nl == -1:
                    if not discarding:
                        if len(buf) + (n - pos) > limit:
                            buf.clear()
                            discarding = True
                        else:
                            buf.extend(chunk_bytes[pos:])
                    break
                if discarding:
                    discarding = False
                else:
                    if len(buf) + (nl - pos) <= limit:
                        buf.extend(chunk_bytes[pos:nl])
                        yield buf.decode("utf-8", errors="replace")
                    buf.clear()
                pos = nl + 1

        if rest:
            for ln in _feed(bytes(rest)):
                yield ln
            rest.clear()

        while not stop_event.is_set():
            try:
                chunk = sock.recv(2048)
            except socket.timeout:
                continue
            except OSError:
                break
            if not chunk:
                break
            for ln in _feed(chunk):
                yield ln
    except OSError:
        return
    finally:
        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass


class RadarDetector:
    """Скользящее окно повторов новых недоступных доменов в RAM."""

    def __init__(
        self,
        *,
        min_failures: int = DEFAULT_MIN_FAILURES,
        window_s: float = DEFAULT_WINDOW_S,
        min_span_s: float = DEFAULT_MIN_SPAN_S,
        cooldown_s: float = DEFAULT_COOLDOWN_S,
        max_candidates: int = MAX_CANDIDATES,
        max_seen_conn_ids: int = MAX_SEEN_CONN_IDS,
        ignored: Optional[Sequence[str]] = None,
        configured: Optional[ConfiguredDomainIndex] = None,
        noise_domains: Set[str] = DEFAULT_NOISE_DOMAINS,
    ) -> None:
        self.min_failures = max(2, min(20, int(min_failures)))
        self.window_s = max(30.0, min(1800.0, float(window_s)))
        self.min_span_s = max(0.0, float(min_span_s))
        self.cooldown_s = max(60.0, float(cooldown_s))
        self.max_candidates = max(16, int(max_candidates))
        self.max_seen_conn_ids = max(32, int(max_seen_conn_ids))
        self.configured = configured
        self.noise_domains = noise_domains

        self._ignored: Set[str] = set()
        self._candidates: Dict[str, _CandidateWindow] = {}
        self._seen_conn_order: Deque[str] = deque()
        self._seen_conn_set: Set[str] = set()
        self._cooldowns: Dict[str, float] = {}
        self._host_cooldowns: Dict[str, float] = {}

        self._filtered_counts: Dict[str, int] = {}
        self._triggers_count: int = 0
        self.set_ignored(ignored or ())

    def set_ignored(self, domains: Sequence[str]) -> None:
        clean: Set[str] = set()
        for raw in domains:
            norm = normalize_domain(raw)
            if norm:
                clean.add(norm)
        self._ignored = clean
        # Вычищаем из текущего окна то, что попало в игнор
        for base in list(self._candidates.keys()):
            if _matches_domain_set(base, self._ignored):
                del self._candidates[base]

    def set_thresholds(self, *, min_failures: Optional[int] = None, window_s: Optional[float] = None) -> None:
        if min_failures is not None:
            self.min_failures = max(2, min(20, int(min_failures)))
        if window_s is not None:
            self.window_s = max(30.0, min(1800.0, float(window_s)))

    def mark_cooldown(
        self,
        base_domain: str,
        duration_s: Optional[float] = None,
        *,
        now_mono: Optional[float] = None,
    ) -> None:
        norm = extract_base_domain(base_domain)
        if not norm:
            return
        now = time.monotonic() if now_mono is None else float(now_mono)
        dur = self.cooldown_s if duration_s is None else max(1.0, float(duration_s))
        self._cooldowns[norm] = now + dur
        self._candidates.pop(norm, None)
        if len(self._cooldowns) > MAX_COOLDOWNS:
            self._prune_cooldowns(now)

    def clear_cooldown(self, base_domain: str) -> None:
        """Снимает базовый кулдаун (например, если сбой был вызван NXDOMAIN одного поддомена)."""
        norm = extract_base_domain(base_domain)
        if norm:
            self._cooldowns.pop(norm, None)

    def mark_host_cooldown(
        self,
        host: str,
        duration_s: float = DEFAULT_NXDOMAIN_COOLDOWN_S,
        *,
        now_mono: Optional[float] = None,
    ) -> None:
        """Откладывает повторную проверку только конкретного хоста (не затрагивая базовый домен)."""
        norm = normalize_domain(host)
        if not norm:
            return
        now = time.monotonic() if now_mono is None else float(now_mono)
        dur = max(1.0, float(duration_s))
        self._host_cooldowns[norm] = now + dur
        if len(self._host_cooldowns) > MAX_HOST_COOLDOWNS:
            self._prune_host_cooldowns(now)

    def is_host_in_cooldown(self, host: str, *, now_mono: Optional[float] = None) -> bool:
        norm = normalize_domain(host)
        if not norm:
            return False
        until = self._host_cooldowns.get(norm)
        if until is None:
            return False
        now = time.monotonic() if now_mono is None else float(now_mono)
        if until > now:
            return True
        del self._host_cooldowns[norm]
        return False

    def _prune_cooldowns(self, now: float) -> None:
        for k in [k for k, until in self._cooldowns.items() if until <= now]:
            del self._cooldowns[k]
        while len(self._cooldowns) > MAX_COOLDOWNS:
            oldest = min(self._cooldowns, key=lambda k: self._cooldowns[k])
            del self._cooldowns[oldest]

    def _prune_host_cooldowns(self, now: float) -> None:
        for k in [k for k, until in self._host_cooldowns.items() if until <= now]:
            del self._host_cooldowns[k]
        while len(self._host_cooldowns) > MAX_HOST_COOLDOWNS:
            oldest = min(self._host_cooldowns, key=lambda k: self._host_cooldowns[k])
            del self._host_cooldowns[oldest]

    def _remember_conn_id(self, conn_id: str) -> bool:
        """Возвращает True, если conn_id новый, и False при дубле."""
        if not conn_id:
            return True
        if conn_id in self._seen_conn_set:
            return False
        self._seen_conn_set.add(conn_id)
        self._seen_conn_order.append(conn_id)
        while len(self._seen_conn_order) > self.max_seen_conn_ids:
            old = self._seen_conn_order.popleft()
            self._seen_conn_set.discard(old)
        return True

    def _bump_filtered(self, reason: str) -> None:
        self._filtered_counts[reason] = self._filtered_counts.get(reason, 0) + 1

    def ingest(
        self,
        signal: RadarSignal,
        *,
        now_mono: Optional[float] = None,
        global_outage: bool = False,
    ) -> Optional[RadarTrigger]:
        """Обрабатывает один сигнал сбоя; при достижении порога возвращает RadarTrigger."""
        if global_outage:
            self._bump_filtered("global_outage")
            return None

        host = normalize_domain(signal.host)
        if not host:
            self._bump_filtered("invalid")
            return None

        # Если трафик пришёл через сервисную группу, переключённую в DIRECT,
        # не отбрасываем домен по ConfiguredDomainIndex (иначе не заметим сбой).
        eff_configured = None if signal.source_group else self.configured
        reason = is_excluded_domain(
            host,
            ignored=self._ignored,
            configured=eff_configured,
            noise_domains=self.noise_domains,
        )
        if reason is not None:
            self._bump_filtered(reason)
            return None

        base = extract_base_domain(host)
        if not base:
            self._bump_filtered("invalid")
            return None
        # Повторно проверяем базовый домен на игнор/конфиг (если правило на eTLD+1)
        if base != host:
            base_reason = is_excluded_domain(
                base,
                ignored=self._ignored,
                configured=eff_configured,
                noise_domains=self.noise_domains,
            )
            if base_reason is not None:
                self._bump_filtered(base_reason)
                return None

        now = signal.ts_mono if now_mono is None else float(now_mono)
        host_until = self._host_cooldowns.get(host)
        if host_until is not None:
            if host_until > now:
                self._bump_filtered("nxdomain_host")
                return None
            del self._host_cooldowns[host]

        until = self._cooldowns.get(base)
        if until is not None:
            if until > now:
                self._bump_filtered("cooldown")
                return None
            del self._cooldowns[base]

        if signal.kind == "tls_freeze" and signal.conn_id:
            if not self._remember_conn_id(signal.conn_id):
                self._bump_filtered("dup_conn")
                return None

        cand = self._candidates.get(base)
        if cand is None:
            if len(self._candidates) >= self.max_candidates:
                oldest = min(self._candidates, key=lambda k: self._candidates[k].last_seen_mono)
                del self._candidates[oldest]
            cand = _CandidateWindow(
                base_domain=base,
                sample_host=host,
                source_group=signal.source_group,
                last_seen_mono=now,
            )
            self._candidates[base] = cand

        cutoff = now - self.window_s
        while cand.events and cand.events[0][0] < cutoff:
            cand.events.popleft()

        cand.events.append((now, signal.kind, host, signal.detail, _normalize_source_ip(signal.source_ip)))
        cand.sample_host = host
        if signal.source_group:
            cand.source_group = signal.source_group
        cand.last_seen_mono = max(cand.last_seen_mono, now)

        if len(cand.events) < self.min_failures:
            return None

        first_ts = min(ev[0] for ev in cand.events)
        last_ts = max(ev[0] for ev in cand.events)
        if (last_ts - first_ts) < self.min_span_s:
            return None

        kinds = {ev[1] for ev in cand.events}
        trigger_kind = "mixed" if len(kinds) > 1 else next(iter(kinds))
        src_ips: List[str] = []
        seen_ips: Set[str] = set()
        for ev in reversed(cand.events):
            sip = ev[4]
            if sip and sip not in seen_ips:
                seen_ips.add(sip)
                src_ips.append(sip)
                if len(src_ips) >= MAX_SOURCE_IPS_PER_FINDING:
                    break
        trigger = RadarTrigger(
            base_domain=base,
            sample_host=cand.sample_host,
            fail_count=len(cand.events),
            first_seen_mono=first_ts,
            last_seen_mono=last_ts,
            trigger_kind=trigger_kind,
            last_detail=cand.events[-1][3],
            source_group=cand.source_group,
            source_ips=tuple(src_ips),
        )
        self._triggers_count += 1
        self.mark_cooldown(base, self.cooldown_s, now_mono=now)
        return trigger

    def stats(self) -> Dict[str, Any]:
        return {
            "active_candidates": len(self._candidates),
            "cooldowns": len(self._cooldowns),
            "host_cooldowns": len(self._host_cooldowns),
            "seen_conn_ids": len(self._seen_conn_set),
            "triggers": self._triggers_count,
            "filtered": dict(self._filtered_counts),
        }


def _atomic_write_json_file(path: str, payload: Dict[str, Any], *, fsync: bool = False) -> None:
    parent = os.path.dirname(os.path.abspath(path))
    os.makedirs(parent, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".mst-radar-", suffix=".tmp", dir=parent)
    try:
        raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        with os.fdopen(fd, "wb") as fh:
            fh.write(raw)
            fh.flush()
            if fsync:
                os.fsync(fh.fileno())
        os.replace(tmp_path, path)
    finally:
        if os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


def default_radar_prefs() -> Dict[str, Any]:
    return {
        "version": 1,
        "enabled": False,
        "min_failures": DEFAULT_MIN_FAILURES,
        "window_s": int(DEFAULT_WINDOW_S),
        "ignored": [],
        "auto_bypass_enabled": False,
        "auto_bypass_ttl_h": DEFAULT_AUTO_BYPASS_TTL_H,
    }


def normalize_radar_prefs(raw: Any) -> Dict[str, Any]:
    base = default_radar_prefs()
    if not isinstance(raw, dict):
        return base
    base["enabled"] = bool(raw.get("enabled", False))
    try:
        mf = int(raw.get("min_failures", DEFAULT_MIN_FAILURES))
    except (TypeError, ValueError):
        mf = DEFAULT_MIN_FAILURES
    base["min_failures"] = max(2, min(20, mf))
    try:
        ws = int(raw.get("window_s", int(DEFAULT_WINDOW_S)))
    except (TypeError, ValueError):
        ws = int(DEFAULT_WINDOW_S)
    base["window_s"] = max(30, min(1800, ws))

    base["auto_bypass_enabled"] = bool(raw.get("auto_bypass_enabled", False))
    try:
        ttl_h = int(raw.get("auto_bypass_ttl_h", DEFAULT_AUTO_BYPASS_TTL_H))
    except (TypeError, ValueError):
        ttl_h = DEFAULT_AUTO_BYPASS_TTL_H
    base["auto_bypass_ttl_h"] = ttl_h if ttl_h in VALID_AUTO_BYPASS_TTL_H else DEFAULT_AUTO_BYPASS_TTL_H

    raw_ign = raw.get("ignored")
    clean_ign: List[str] = []
    seen: Set[str] = set()
    if isinstance(raw_ign, list):
        for item in raw_ign:
            dom = normalize_domain(item)
            if dom and dom not in seen:
                seen.add(dom)
                clean_ign.append(dom)
                if len(clean_ign) >= MAX_IGNORED_DOMAINS:
                    break
    base["ignored"] = clean_ign
    return base


def load_radar_prefs(data_dir: Optional[str]) -> Dict[str, Any]:
    if not data_dir:
        return default_radar_prefs()
    path = os.path.join(data_dir, RADAR_PREFS_FILENAME)
    if not os.path.isfile(path):
        return default_radar_prefs()
    try:
        with open(path, "r", encoding="utf-8") as fh:
            raw = json.load(fh)
    except (OSError, ValueError):
        return default_radar_prefs()
    return normalize_radar_prefs(raw)


def save_radar_prefs(data_dir: str, prefs: Dict[str, Any]) -> Dict[str, Any]:
    norm = normalize_radar_prefs(prefs)
    path = os.path.join(data_dir, RADAR_PREFS_FILENAME)
    _atomic_write_json_file(path, norm, fsync=True)
    return norm


def load_radar_findings(runtime_dir: Optional[str]) -> Dict[str, Any]:
    empty: Dict[str, Any] = {
        "version": 1,
        "updated_ts": 0,
        "enabled": False,
        "stream_active": False,
        "queue_size": 0,
        "new_count": 0,
        "findings": [],
    }
    if not runtime_dir:
        return empty
    path = os.path.join(runtime_dir, RADAR_FINDINGS_FILENAME)
    if not os.path.isfile(path):
        return empty
    try:
        with open(path, "r", encoding="utf-8") as fh:
            raw = json.load(fh)
    except (OSError, ValueError):
        return empty
    if not isinstance(raw, dict):
        return empty
    out = dict(empty)
    out.update(raw)
    if not isinstance(out.get("findings"), list):
        out["findings"] = []
    return out


def save_radar_findings(runtime_dir: str, snapshot: Dict[str, Any]) -> str:
    path = os.path.join(runtime_dir, RADAR_FINDINGS_FILENAME)
    _atomic_write_json_file(path, snapshot, fsync=False)
    return path


def is_radar_http_code_ok(code: Optional[int]) -> bool:
    """Единый критерий HTTP-кода живого хоста для радара (200..499 кроме 403/429/451)."""
    if not isinstance(code, int) or isinstance(code, bool):
        return False
    return 200 <= code <= 499 and code not in RADAR_BLOCKED_HTTP_CODES


def _read_system_dns_servers(resolv_conf: str = "/etc/resolv.conf") -> List[str]:
    servers: List[str] = []
    seen: Set[str] = set()
    try:
        with open(resolv_conf, "r", encoding="utf-8", errors="replace") as fh:
            for raw in fh:
                line = raw.strip()
                if not line or line.startswith(("#", ";")):
                    continue
                parts = line.split()
                if len(parts) >= 2 and parts[0].lower() == "nameserver":
                    cand = parts[1].split("%", 1)[0]
                    try:
                        ipaddress.ip_address(cand)
                    except ValueError:
                        continue
                    if cand not in seen:
                        seen.add(cand)
                        servers.append(cand)
                        if len(servers) >= 2:
                            break
    except OSError:
        pass
    return servers or ["127.0.0.1"]


def _build_dns_query_packet(host: str, qtype: int, txid: int) -> Optional[bytes]:
    norm = normalize_domain(host)
    if not norm:
        return None
    qname = bytearray()
    for lbl in norm.split("."):
        b = lbl.encode("ascii")
        if not b or len(b) > 63:
            return None
        qname.append(len(b))
        qname.extend(b)
    qname.append(0)
    header = struct.pack("!HHHHHH", txid & 0xFFFF, 0x0100, 1, 0, 0, 0)
    question = bytes(qname) + struct.pack("!HH", int(qtype) & 0xFFFF, 1)
    return header + question


def _parse_dns_response_packet(data: bytes, expected_txid: int) -> Optional[str]:
    if not isinstance(data, (bytes, bytearray)) or len(data) < 12:
        return None
    txid, flags, _qd, ancount, _ns, _ar = struct.unpack("!HHHHHH", data[:12])
    if txid != (expected_txid & 0xFFFF):
        return None
    if (flags & 0x8000) == 0:
        return None
    rcode = flags & 0x0F
    if rcode == DNS_RCODE_NXDOMAIN:
        return "nxdomain"
    if rcode == DNS_RCODE_NOERROR:
        return "resolved" if ancount > 0 else "nodata"
    return "error"


def _query_udp_dns_single(
    server_ip: str,
    host: str,
    qtype: int,
    *,
    timeout_s: float = 6.0,
    port: int = 53,
) -> str:
    txid = random.randint(1, 65534)
    pkt = _build_dns_query_packet(host, qtype, txid)
    if pkt is None:
        return "error"
    family = socket.AF_INET6 if ":" in server_ip else socket.AF_INET
    deadline = time.monotonic() + max(0.2, float(timeout_s))
    sock: Optional[socket.socket] = None
    try:
        sock = socket.socket(family, socket.SOCK_DGRAM)
        sock.sendto(pkt, (server_ip, int(port)))
        while True:
            rem = deadline - time.monotonic()
            if rem <= 0:
                return "error"
            sock.settimeout(rem)
            data, _ = sock.recvfrom(4096)
            parsed = _parse_dns_response_packet(data, txid)
            if parsed is not None:
                return parsed
    except OSError:
        return "error"
    finally:
        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass


def _resolve_host_a_aaaa(
    query_fn: Callable[[str, int], str],
    host: str,
    *,
    strict: bool = False,
) -> str:
    """Различает resolved, nodata (пустой ответ для типа записи), nxdomain и error."""
    a_st = query_fn(host, DNS_TYPE_A)
    if a_st == "resolved":
        return "resolved"
    if a_st == "error":
        return "error"
    aaaa_st = query_fn(host, DNS_TYPE_AAAA)
    if aaaa_st == "resolved":
        return "resolved"
    if a_st == "nodata":
        # A вернул NOERROR без записей -> имя существует, просто нет A/AAAA (не NXDOMAIN)
        return "nodata"
    # Здесь a_st == "nxdomain"
    if aaaa_st in ("nxdomain", "nodata"):
        return "nxdomain"
    return "error" if strict else "nxdomain"


def query_local_dns_status(
    host: str,
    *,
    servers: Optional[Sequence[str]] = None,
    timeout_s: float = 6.0,
) -> str:
    """Проверяет статус хоста через локальный системный DNS (UDP RFC 1035)."""
    norm = normalize_domain(host)
    if not norm:
        return "error"
    srv_list = list(servers) if servers else _read_system_dns_servers()
    for srv in srv_list[:2]:
        res = _resolve_host_a_aaaa(
            lambda h, qt, _s=srv: _query_udp_dns_single(_s, h, qt, timeout_s=timeout_s),
            norm,
            strict=False,
        )
        if res != "error":
            return res
    return "error"


def _query_doh_single(
    endpoint: str,
    host: str,
    qtype: int,
    *,
    timeout_s: float = 3.0,
) -> str:
    qtype_name = "AAAA" if int(qtype) == DNS_TYPE_AAAA else "A"
    qs = urllib.parse.urlencode({"name": host, "type": qtype_name})
    sep = "&" if "?" in endpoint else "?"
    url = f"{endpoint}{sep}{qs}"
    req = urllib.request.Request(
        url,
        method="GET",
        headers={
            "Accept": "application/dns-json",
            "User-Agent": "mihomo-speedtest-radar/1",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=max(0.5, float(timeout_s))) as resp:
            if getattr(resp, "status", 200) != 200:
                return "error"
            raw = resp.read(65536)
        parsed = json.loads(raw.decode("utf-8", errors="replace"))
        if not isinstance(parsed, dict):
            return "error"
        status = parsed.get("Status")
        if not isinstance(status, int) or isinstance(status, bool):
            return "error"
        if status == DNS_RCODE_NXDOMAIN:
            return "nxdomain"
        if status == DNS_RCODE_NOERROR:
            ans = parsed.get("Answer")
            return "resolved" if (isinstance(ans, list) and len(ans) > 0) else "nodata"
        return "error"
    except (OSError, urllib.error.URLError, ValueError):
        return "error"


def query_independent_dns_status(
    host: str,
    *,
    endpoints: Sequence[str] = DEFAULT_DOH_ENDPOINTS,
    timeout_s: float = 3.0,
) -> str:
    """Перепроверяет хост через независимый DoH-резолвер (1.1.1.1 / 8.8.8.8)."""
    norm = normalize_domain(host)
    if not norm:
        return "error"
    for ep in endpoints:
        res = _resolve_host_a_aaaa(
            lambda h, qt, _ep=ep: _query_doh_single(_ep, h, qt, timeout_s=timeout_s),
            norm,
            strict=True,
        )
        if res != "error":
            return res
    return "error"


def check_host_dns_for_radar(
    host: str,
    *,
    local_dns_fn: Optional[Callable[[str], str]] = None,
    independent_dns_fn: Optional[Callable[[str], str]] = None,
) -> Dict[str, Any]:
    """Различает подтверждённый NXDOMAIN, блокировку NXDOMAIN провайдером и NODATA."""
    norm = normalize_domain(host)
    if not norm:
        return {"status": "error", "local": "error", "independent": None}
    loc_fn = local_dns_fn or query_local_dns_status
    ind_fn = independent_dns_fn or query_independent_dns_status
    local_st = loc_fn(norm)
    if local_st != "nxdomain":
        return {"status": local_st, "local": local_st, "independent": None}
    indep_st = ind_fn(norm)
    if indep_st == "nxdomain":
        return {"status": "confirmed_nxdomain", "local": local_st, "independent": indep_st}
    if indep_st == "resolved":
        return {"status": "local_nxdomain_blocked", "local": local_st, "independent": indep_st}
    return {"status": "unconfirmed_nxdomain", "local": local_st, "independent": indep_st}


def probe_direct_radar(url: str, *, timeout_s: float = 4.0) -> Dict[str, Any]:
    """Прямая HTTP HEAD-проверка с роутера по критерию кодов радара."""
    started = time.monotonic()
    req = urllib.request.Request(
        url,
        method="HEAD",
        headers={"User-Agent": "mihomo-speedtest-radar/1"},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout_s) as resp:
            ms = int(round((time.monotonic() - started) * 1000))
            code = getattr(resp, "status", None) or resp.getcode()
            ok = is_radar_http_code_ok(code)
            return {
                "status": "ok" if ok else "blocked",
                "delay_ms": ms,
                "http_code": code,
                "detail": f"HTTP {code}",
            }
    except urllib.error.HTTPError as exc:
        ms = int(round((time.monotonic() - started) * 1000))
        code = int(exc.code)
        if is_radar_http_code_ok(code):
            return {
                "status": "ok",
                "delay_ms": ms,
                "http_code": code,
                "detail": f"HTTP {code} (хост ответил)",
            }
        return {
            "status": "blocked" if code in RADAR_BLOCKED_HTTP_CODES else "fail",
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


def resolve_bypass_group(proxies_map: Dict[str, Any]) -> Tuple[Optional[str], List[str]]:
    """Выбирает основную группу общего обхода, ведущую в прокси (не DIRECT/REJECT)."""
    if not isinstance(proxies_map, dict):
        return None, []
    for gname in BYPASS_GROUP_PRIORITY:
        if gname not in proxies_map:
            continue
        leaf, _non_proxy, chain = resolve_group_route_chain(proxies_map, gname)
        if leaf:
            return gname, chain
    return None, []


@dataclass(frozen=True)
class RadarFinding:
    """Подтверждённая находка радара с подобранным маршрутом."""

    base_domain: str
    sample_host: str
    first_seen_ts: int
    last_seen_ts: int
    fail_count: int
    trigger_kind: str  # "dial_error" | "tls_freeze" | "mixed"
    trigger_detail: str
    direct_status: str
    direct_detail: str
    verdict: str  # "group_ok" | "node_ok" | "unresolved"
    recommended_group: str = ""
    route_chain: Tuple[str, ...] = ()
    best_node: str = ""
    best_provider: str = ""
    best_rating: Optional[int] = None
    delay_ms: Optional[int] = None
    checked_nodes: int = 0
    probe_note: str = ""
    source_group: str = ""
    source_ips: Tuple[str, ...] = ()

    def to_dict(self) -> Dict[str, Any]:
        return {
            "base_domain": self.base_domain,
            "sample_host": self.sample_host,
            "first_seen_ts": self.first_seen_ts,
            "last_seen_ts": self.last_seen_ts,
            "fail_count": self.fail_count,
            "trigger_kind": self.trigger_kind,
            "trigger_detail": self.trigger_detail,
            "direct_status": self.direct_status,
            "direct_detail": self.direct_detail,
            "verdict": self.verdict,
            "recommended_group": self.recommended_group,
            "route_chain": list(self.route_chain),
            "best_node": self.best_node,
            "best_provider": self.best_provider,
            "best_rating": self.best_rating,
            "delay_ms": self.delay_ms,
            "checked_nodes": self.checked_nodes,
            "probe_note": self.probe_note,
            "source_group": self.source_group,
            "source_ips": list(self.source_ips),
        }


def verify_radar_trigger(
    trigger: RadarTrigger,
    *,
    proxies_map: Dict[str, Any],
    providers_payload: Dict[str, Any],
    rating_by_name: Optional[Dict[str, int]] = None,
    direct_fn: Callable[[str], Dict[str, Any]] = probe_direct_radar,
    dns_check_fn: Optional[Callable[[str], Dict[str, Any]]] = None,
    probe_fn: Optional[Callable[[str, Optional[str], str, Optional[str]], Tuple[Optional[bool], Optional[int]]]] = None,
    ctrl_cfg: Optional[ControllerConfig] = None,
    cancel_fn: Optional[Callable[[], bool]] = None,
    now_wall: Optional[float] = None,
    now_mono: Optional[float] = None,
    stage2_limit: int = DEFAULT_STAGE2_LIMIT,
    stage2_target_ok: int = DEFAULT_STAGE2_TARGET_OK,
    budget_s: float = DEFAULT_VERIFY_BUDGET_S,
    timeout_ms: int = 4000,
) -> Optional[RadarFinding]:
    """Выполняет двухступенчатую верификацию кандидата радара.

    Возвращает:
    - None, если сайт доступен напрямую (`DIRECT` вернул ok) или проверка отменена;
    - RadarFinding со статусом `nxdomain` (подтверждённое отсутствие имени в DNS,
      перебор нод не запускается), `group_ok` (Ступень 1 - 1 запрос), `node_ok`
      (Ступень 2 - топ живых нод) или `unresolved` (не ответил нигде).
    """
    if cancel_fn and cancel_fn():
        return None

    url = f"https://{trigger.sample_host}"
    direct_res = direct_fn(url)
    if direct_res.get("status") == "ok":
        return None

    if cancel_fn and cancel_fn():
        return None

    wall = int(time.time() if now_wall is None else now_wall)
    mono = time.monotonic() if now_mono is None else float(now_mono)
    first_ts = max(0, wall - max(0, int(round(mono - trigger.first_seen_mono))))
    last_ts = max(first_ts, wall - max(0, int(round(mono - trigger.last_seen_mono))))
    direct_status = str(direct_res.get("status") or "fail")
    direct_detail = str(direct_res.get("detail") or "Недоступен напрямую")

    # До перебора нод отличаем подтверждённый NXDOMAIN от недоступности сервера.
    # Если сервер уже вернул HTTP-код (http_code is not None), имя точно резолвится.
    eff_dns_fn = dns_check_fn
    if eff_dns_fn is None and direct_fn is probe_direct_radar:
        eff_dns_fn = check_host_dns_for_radar
    if eff_dns_fn is not None and direct_status == "fail" and direct_res.get("http_code") is None:
        dns_res = eff_dns_fn(trigger.sample_host)
        if cancel_fn and cancel_fn():
            return None
        dns_status = str(dns_res.get("status") or "") if isinstance(dns_res, dict) else ""
        if dns_status == "confirmed_nxdomain":
            return RadarFinding(
                base_domain=trigger.base_domain,
                sample_host=trigger.sample_host,
                first_seen_ts=first_ts,
                last_seen_ts=last_ts,
                fail_count=trigger.fail_count,
                trigger_kind=trigger.trigger_kind,
                trigger_detail=trigger.last_detail,
                direct_status="nxdomain",
                direct_detail="NXDOMAIN подтверждён локальным и независимым DNS",
                verdict="nxdomain",
                checked_nodes=0,
                probe_note="Хост не существует в DNS (перебор нод пропущен)",
                source_group=trigger.source_group,
                source_ips=trigger.source_ips,
            )
        if dns_status == "local_nxdomain_blocked":
            direct_detail = f"{direct_detail} (локальный NXDOMAIN, независимый DNS вернул IP)"

    if probe_fn is None:
        if ctrl_cfg is None:
            return None
        _cfg = ctrl_cfg

        def _default_probe(
            name: str,
            provider: Optional[str],
            target_url: str,
            expected: Optional[str],
        ) -> Tuple[Optional[bool], Optional[int]]:
            return probe_proxy_delay(
                _cfg,
                name,
                target_url,
                provider=provider,
                timeout_ms=timeout_ms,
                expected=expected,
            )

        probe_fn = _default_probe

    # Ступень 1: 1 запрос через основную группу общего обхода
    bypass_group, bypass_chain = resolve_bypass_group(proxies_map)
    checked = 0
    if bypass_group:
        checked += 1
        g_ok, g_delay = probe_fn(bypass_group, None, url, RADAR_EXPECTED_STATUS)
        if g_ok is True:
            return RadarFinding(
                base_domain=trigger.base_domain,
                sample_host=trigger.sample_host,
                first_seen_ts=first_ts,
                last_seen_ts=last_ts,
                fail_count=trigger.fail_count,
                trigger_kind=trigger.trigger_kind,
                trigger_detail=trigger.last_detail,
                direct_status=direct_status,
                direct_detail=direct_detail,
                verdict="group_ok",
                recommended_group=bypass_group,
                route_chain=tuple(bypass_chain),
                best_node=(bypass_chain[-1] if bypass_chain else ""),
                delay_ms=g_delay,
                checked_nodes=checked,
                probe_note="Ступень 1: подтверждено за 1 запрос к общему обходу",
                source_group=trigger.source_group,
                source_ips=trigger.source_ips,
            )

    if cancel_fn and cancel_fn():
        return None

    # Ступень 2: перебор топ-10 живых нод с ранней остановкой на 2 рабочих
    cands, _meta, _err = select_candidates(
        scope="all_alive",
        target="",
        proxies_map=proxies_map,
        providers_payload=providers_payload,
        rating_by_name=rating_by_name,
        limit=max(1, int(stage2_limit)),
    )

    def _stage2_adapter(name: str, provider: Optional[str], target_url: str) -> Tuple[Optional[bool], Optional[int]]:
        exp = RADAR_EXPECTED_STATUS if target_url == url else None
        return probe_fn(name, provider, target_url, exp)

    started = time.monotonic()
    ok_outcomes = []
    stage2_checked = 0
    target_ok = max(1, int(stage2_target_ok))

    for cand in cands:
        if cancel_fn and cancel_fn():
            return None
        if (time.monotonic() - started) >= max(2.0, float(budget_s)):
            break
        stage2_checked += 1
        outcome = run_single_candidate_probe(
            cand,
            url,
            _stage2_adapter,
            control_url=DEFAULT_CONTROL_URL,
        )
        if outcome.status == "ok":
            ok_outcomes.append(outcome)
            if len(ok_outcomes) >= target_ok:
                break

    total_checked = checked + stage2_checked
    if ok_outcomes:
        ok_outcomes.sort(
            key=lambda o: (
                o.delay_ms if o.delay_ms is not None else 10**9,
                -(o.rating if o.rating is not None else -1),
                o.name.lower(),
            )
        )
        best = ok_outcomes[0]
        return RadarFinding(
            base_domain=trigger.base_domain,
            sample_host=trigger.sample_host,
            first_seen_ts=first_ts,
            last_seen_ts=last_ts,
            fail_count=trigger.fail_count,
            trigger_kind=trigger.trigger_kind,
            trigger_detail=trigger.last_detail,
            direct_status=direct_status,
            direct_detail=direct_detail,
            verdict="node_ok",
            recommended_group=bypass_group or "",
            best_node=best.name,
            best_provider=best.provider or "",
            best_rating=best.rating,
            delay_ms=best.delay_ms,
            checked_nodes=total_checked,
            probe_note=f"Ступень 2: общий обход не подошёл, найдена рабочая нода за {stage2_checked} проб",
            source_group=trigger.source_group,
            source_ips=trigger.source_ips,
        )

    return RadarFinding(
        base_domain=trigger.base_domain,
        sample_host=trigger.sample_host,
        first_seen_ts=first_ts,
        last_seen_ts=last_ts,
        fail_count=trigger.fail_count,
        trigger_kind=trigger.trigger_kind,
        trigger_detail=trigger.last_detail,
        direct_status=direct_status,
        direct_detail=direct_detail,
        verdict="unresolved",
        recommended_group=bypass_group or "",
        checked_nodes=total_checked,
        probe_note=f"Не ответил ни напрямую, ни через {stage2_checked} живых нод - вероятно, сервер недоступен сам по себе",
        source_group=trigger.source_group,
        source_ips=trigger.source_ips,
    )


def check_rule_provider_exists(
    ctrl_cfg: ControllerConfig,
    provider_name: str = AUTO_BYPASS_PROVIDER,
    *,
    timeout_s: float = 3.0,
) -> bool:
    """Проверяет через локальный `GET /providers/rules`, объявлен ли провайдер в Mihomo."""
    conn = _open_local_controller_conn(ctrl_cfg, timeout_s=max(0.5, float(timeout_s)))
    if conn is None:
        return False
    try:
        headers = {"Accept": "application/json", "Connection": "close"}
        if ctrl_cfg.secret:
            headers["Authorization"] = f"Bearer {ctrl_cfg.secret}"
        conn.request("GET", "/providers/rules", headers=headers)
        resp = conn.getresponse()
        if resp.status != 200:
            return False
        raw = resp.read(512 * 1024 + 1)
        if len(raw) > 512 * 1024:
            return False
        parsed = json.loads(raw.decode("utf-8"))
        provs = parsed.get("providers") if isinstance(parsed, dict) else None
        return isinstance(provs, dict) and provider_name in provs
    except (OSError, http.client.HTTPException, ValueError):
        return False
    finally:
        try:
            conn.close()
        except OSError:
            pass


def reload_rule_provider(
    ctrl_cfg: ControllerConfig,
    provider_name: str = AUTO_BYPASS_PROVIDER,
    *,
    timeout_s: float = 4.0,
) -> bool:
    """Вызывает локальный `PUT /providers/rules/{name}` для мгновенного обновления без рестарта."""
    if not provider_name or "/" in provider_name or "\\" in provider_name:
        return False
    conn = _open_local_controller_conn(ctrl_cfg, timeout_s=max(0.5, float(timeout_s)))
    if conn is None:
        return False
    try:
        headers = {"Accept": "application/json", "Connection": "close", "Content-Length": "0"}
        if ctrl_cfg.secret:
            headers["Authorization"] = f"Bearer {ctrl_cfg.secret}"
        conn.request("PUT", f"/providers/rules/{provider_name}", body=b"", headers=headers)
        resp = conn.getresponse()
        resp.read(4096)
        return resp.status in (200, 204)
    except (OSError, http.client.HTTPException):
        return False
    finally:
        try:
            conn.close()
        except OSError:
            pass


def load_auto_bypass_state(data_dir: Optional[str]) -> Dict[str, Any]:
    empty: Dict[str, Any] = {"version": 1, "entries": []}
    if not data_dir:
        return empty
    path = os.path.join(data_dir, RADAR_AUTO_BYPASS_FILENAME)
    if not os.path.isfile(path):
        return empty
    try:
        with open(path, "r", encoding="utf-8") as fh:
            raw = json.load(fh)
    except (OSError, ValueError):
        return empty
    if not isinstance(raw, dict) or not isinstance(raw.get("entries"), list):
        return empty
    entries: List[Dict[str, Any]] = []
    seen: Set[str] = set()
    for item in raw["entries"]:
        if not isinstance(item, dict):
            continue
        dom = extract_base_domain(str(item.get("base_domain") or ""))
        if not dom or dom in seen:
            continue
        seen.add(dom)
        entries.append({
            "base_domain": dom,
            "sample_host": str(item.get("sample_host") or dom),
            "added_ts": int(item.get("added_ts") or 0),
            "expires_ts": int(item.get("expires_ts") or 0),
            "delay_ms": item.get("delay_ms") if isinstance(item.get("delay_ms"), int) else None,
            "group": str(item.get("group") or "Заблок. сервисы"),
        })
        if len(entries) >= MAX_AUTO_BYPASS_ENTRIES:
            break
    return {"version": 1, "entries": entries}


def save_auto_bypass_state(data_dir: str, entries: Sequence[Dict[str, Any]]) -> None:
    path = os.path.join(data_dir, RADAR_AUTO_BYPASS_FILENAME)
    _atomic_write_json_file(path, {"version": 1, "entries": list(entries)}, fsync=True)


def write_auto_bypass_rules_file(rules_path: str, domains: Sequence[str]) -> None:
    """Атомарно записывает файл `mst-auto-bypass.txt` для Mihomo (behavior: domain, format: text)."""
    parent = os.path.dirname(os.path.abspath(rules_path))
    os.makedirs(parent, exist_ok=True)
    clean: List[str] = []
    seen: Set[str] = set()
    for d in domains:
        norm = extract_base_domain(d)
        if norm and norm not in seen:
            seen.add(norm)
            clean.append(norm)
    clean.sort()
    lines = ["# managed by mihomo-speedtest radar"] + [f"+.{d}" for d in clean]
    content = ("\n".join(lines) + "\n").encode("utf-8")

    fd, tmp_path = tempfile.mkstemp(prefix=".mst-ab-", suffix=".tmp", dir=parent)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(content)
            fh.flush()
            os.fsync(fh.fileno())
        os.chmod(tmp_path, 0o644)
        os.replace(tmp_path, rules_path)
    finally:
        if os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


class AutoBypassManager:
    """Управляет временными правилами `mst_auto_bypass` (TTL, лимит 50, reload в Mihomo)."""

    def __init__(
        self,
        ctrl_cfg: ControllerConfig,
        *,
        data_dir: str,
        rules_path: str,
        configured: Optional[ConfiguredDomainIndex] = None,
        now_fn: Callable[[], float] = time.time,
        check_provider_fn: Optional[Callable[[], bool]] = None,
        reload_provider_fn: Optional[Callable[[], bool]] = None,
        log_fn: Optional[Callable[[str, str], None]] = None,
    ) -> None:
        self.ctrl_cfg = ctrl_cfg
        self.data_dir = data_dir
        self.rules_path = rules_path
        self.configured = configured
        self._now = now_fn
        self._check_provider = check_provider_fn or (lambda: check_rule_provider_exists(self.ctrl_cfg))
        self._reload_provider = reload_provider_fn or (lambda: reload_rule_provider(self.ctrl_cfg))
        self._log = log_fn or (lambda _lvl, _msg: None)
        self._lock = threading.Lock()
        self._provider_ready: bool = False
        self._entries: Dict[str, Dict[str, Any]] = {}
        self._reload_state_from_disk()

    def _reload_state_from_disk(self) -> None:
        st = load_auto_bypass_state(self.data_dir)
        self._entries = {e["base_domain"]: e for e in st.get("entries", [])}

    def _commit_unlocked(self, *, trigger_reload: bool = True) -> bool:
        ordered = sorted(
            self._entries.values(),
            key=lambda e: int(e.get("added_ts") or 0),
            reverse=True,
        )[:MAX_AUTO_BYPASS_ENTRIES]
        save_auto_bypass_state(self.data_dir, ordered)
        write_auto_bypass_rules_file(self.rules_path, [e["base_domain"] for e in ordered])
        if trigger_reload and self._provider_ready:
            return bool(self._reload_provider())
        return True

    def refresh_provider_status(self) -> bool:
        ready = bool(self._check_provider())
        with self._lock:
            self._provider_ready = ready
        return ready

    def sync(
        self,
        *,
        enabled: bool,
        ignored: Sequence[str] = (),
        refresh_provider: bool = True,
    ) -> bool:
        """Очищает истёкшие/игнорируемые/закреплённые домены и синхронизирует файл с Mihomo."""
        if refresh_provider:
            self.refresh_provider_status()
        now_s = int(self._now())
        ign_set = {normalize_domain(x) for x in ignored if normalize_domain(x)}
        changed = False
        with self._lock:
            self._reload_state_from_disk()
            if not enabled:
                if self._entries:
                    self._entries.clear()
                    changed = True
            else:
                for dom in list(self._entries.keys()):
                    entry = self._entries[dom]
                    exp = int(entry.get("expires_ts") or 0)
                    if exp > 0 and exp <= now_s:
                        del self._entries[dom]
                        changed = True
                        continue
                    if _matches_domain_set(dom, ign_set):
                        del self._entries[dom]
                        changed = True
                        continue
                    if self.configured is not None and self.configured.is_covered(dom):
                        del self._entries[dom]
                        changed = True
                        continue
            if changed:
                try:
                    self._commit_unlocked(trigger_reload=True)
                except OSError as exc:
                    self._log("warn", f"Ошибка синхронизации mst-auto-bypass.txt: {exc}")
        return changed

    def add_domain(
        self,
        base_domain: str,
        sample_host: str = "",
        *,
        ttl_h: int = DEFAULT_AUTO_BYPASS_TTL_H,
        delay_ms: Optional[int] = None,
        group: str = "Заблок. сервисы",
        ignored: Sequence[str] = (),
    ) -> Tuple[bool, str]:
        """Добавляет домен во временный автообход и сразу обновляет провайдер в Mihomo."""
        norm = extract_base_domain(base_domain)
        if not norm:
            return False, "invalid_domain"
        ign_set = {normalize_domain(x) for x in ignored if normalize_domain(x)}
        reason = is_excluded_domain(norm, ignored=ign_set, configured=self.configured)
        if reason is not None:
            return False, f"excluded:{reason}"

        if not self.refresh_provider_status():
            return False, "provider_missing"

        eff_ttl = int(ttl_h) if int(ttl_h) in VALID_AUTO_BYPASS_TTL_H else DEFAULT_AUTO_BYPASS_TTL_H
        now_s = int(self._now())
        with self._lock:
            self._reload_state_from_disk()
            if norm not in self._entries and len(self._entries) >= MAX_AUTO_BYPASS_ENTRIES:
                return False, "limit_reached"
            self._entries[norm] = {
                "base_domain": norm,
                "sample_host": normalize_domain(sample_host) or norm,
                "added_ts": now_s,
                "expires_ts": now_s + eff_ttl * 3600,
                "delay_ms": delay_ms if isinstance(delay_ms, int) else None,
                "group": group or "Заблок. сервисы",
            }
            try:
                reloaded = self._commit_unlocked(trigger_reload=True)
            except OSError as exc:
                self._log("error", f"Ошибка записи mst-auto-bypass.txt: {exc}")
                return False, "write_error"
        if not reloaded:
            return False, "reload_failed"
        return True, "added"

    def remove_domain(self, base_domain: str) -> bool:
        norm = extract_base_domain(base_domain)
        if not norm:
            return False
        self.refresh_provider_status()
        with self._lock:
            self._reload_state_from_disk()
            if norm not in self._entries:
                return False
            del self._entries[norm]
            try:
                self._commit_unlocked(trigger_reload=True)
            except OSError as exc:
                self._log("warn", f"Ошибка удаления {norm} из автообхода: {exc}")
                return False
        return True

    def clear(self) -> int:
        self.refresh_provider_status()
        with self._lock:
            self._reload_state_from_disk()
            count = len(self._entries)
            self._entries.clear()
            try:
                self._commit_unlocked(trigger_reload=True)
            except OSError as exc:
                self._log("warn", f"Ошибка очистки mst-auto-bypass.txt: {exc}")
        return count

    def snapshot(self, *, enabled: bool, ttl_h: int) -> Dict[str, Any]:
        with self._lock:
            self._reload_state_from_disk()
            ordered = sorted(
                self._entries.values(),
                key=lambda e: int(e.get("added_ts") or 0),
                reverse=True,
            )
            return {
                "enabled": bool(enabled),
                "ttl_h": int(ttl_h),
                "provider_ready": bool(self._provider_ready),
                "active_count": len(ordered),
                "max_entries": MAX_AUTO_BYPASS_ENTRIES,
                "entries": ordered,
            }


class RadarRuntime:
    """Рантайм радара внутри MonitoringWorker (поток /logs, опрос /connections, верификация)."""

    def __init__(
        self,
        ctrl_cfg: ControllerConfig,
        *,
        data_dir: str,
        tmp_dir: str,
        coordinator: JobCoordinator,
        config_yaml: Optional[str] = None,
        config_state_dir: Optional[str] = None,
        mihomo_dir: Optional[str] = None,
        now_fn: Callable[[], float] = time.time,
        mono_fn: Callable[[], float] = time.monotonic,
        log_fn: Optional[Callable[[str, str], None]] = None,
        conns_fn: Optional[Callable[[], Optional[Dict[str, Any]]]] = None,
        direct_fn: Callable[[str], Dict[str, Any]] = probe_direct_radar,
        dns_check_fn: Optional[Callable[[str], Dict[str, Any]]] = None,
        probe_fn: Optional[Callable[[str, Optional[str], str, Optional[str]], Tuple[Optional[bool], Optional[int]]]] = None,
        check_provider_fn: Optional[Callable[[], bool]] = None,
        reload_provider_fn: Optional[Callable[[], bool]] = None,
        enable_log_stream: bool = True,
        connections_poll_s: float = DEFAULT_CONNECTIONS_POLL_S,
        verify_interval_s: float = DEFAULT_VERIFY_INTERVAL_S,
        min_span_s: float = DEFAULT_MIN_SPAN_S,
        nxdomain_cooldown_s: float = DEFAULT_NXDOMAIN_COOLDOWN_S,
    ) -> None:
        self.ctrl_cfg = ctrl_cfg
        self.data_dir = data_dir
        self.tmp_dir = tmp_dir
        self.coordinator = coordinator
        self._now = now_fn
        self._mono = mono_fn
        self._log = log_fn or (lambda _lvl, _msg: None)
        self._conns_fn = conns_fn or (lambda: fetch_connections_snapshot(self.ctrl_cfg))
        self._direct_fn = direct_fn
        self._dns_check_fn = dns_check_fn
        self._probe_fn = probe_fn
        self._enable_log_stream = bool(enable_log_stream)
        self._connections_poll_s = max(1.0, float(connections_poll_s))
        self._verify_interval_s = max(0.0, float(verify_interval_s))
        self._nxdomain_cooldown_s = max(60.0, float(nxdomain_cooldown_s))

        self._lock = threading.Lock()
        self._configured = ConfiguredDomainIndex(config_yaml, config_state_dir)
        self._prefs = default_radar_prefs()
        self._prefs_sig: Optional[Tuple[int, int]] = None
        self.detector = RadarDetector(
            min_failures=self._prefs["min_failures"],
            window_s=float(self._prefs["window_s"]),
            min_span_s=min_span_s,
            configured=self._configured,
        )

        self._verify_queue: Deque[RadarTrigger] = deque()
        self._queued_bases: Set[str] = set()
        self._findings: Dict[str, Dict[str, Any]] = {}
        self._last_conns_mono: float = -1e9
        self._last_verify_mono: float = -1e9
        self._last_ab_sync_mono: float = -1e9
        self._global_outage: bool = False
        self._suspended: bool = False

        eff_mihomo_dir = mihomo_dir or (os.path.dirname(config_yaml) if config_yaml else "/opt/etc/mihomo")
        ab_rules_path = os.path.join(eff_mihomo_dir, AUTO_BYPASS_RULES_REL)
        self.auto_bypass = AutoBypassManager(
            self.ctrl_cfg,
            data_dir=data_dir,
            rules_path=ab_rules_path,
            configured=self._configured,
            now_fn=now_fn,
            check_provider_fn=check_provider_fn,
            reload_provider_fn=reload_provider_fn,
            log_fn=self._log,
        )

        self._stream_stop = threading.Event()
        self._stream_thread: Optional[threading.Thread] = None
        self._conns_thread: Optional[threading.Thread] = None
        self._stream_active: bool = False

        # Загружаем сохранённые в /tmp находки (если воркер перезапускался по памяти)
        self._findings_sig: Optional[Tuple[int, int]] = _stat_sig(
            os.path.join(self.tmp_dir, RADAR_FINDINGS_FILENAME)
        )
        prev = load_radar_findings(self.tmp_dir)
        for item in prev.get("findings", []):
            if isinstance(item, dict) and isinstance(item.get("base_domain"), str) and item["base_domain"]:
                self._findings[item["base_domain"]] = item
        self._reload_prefs(force=True)

    def _sync_external_dismissals(self) -> None:
        """Если API удалил находки из radar_findings.json, убираем их и из памяти воркера."""
        path = os.path.join(self.tmp_dir, RADAR_FINDINGS_FILENAME)
        sig = _stat_sig(path)
        if sig is None or sig == self._findings_sig:
            return
        disk = load_radar_findings(self.tmp_dir)
        disk_domains = {
            str(it.get("base_domain") or "")
            for it in (disk.get("findings") or [])
            if isinstance(it, dict) and it.get("base_domain")
        }
        with self._lock:
            for dom in list(self._findings.keys()):
                if dom not in disk_domains:
                    del self._findings[dom]
            self._findings_sig = sig

    def _reload_prefs(self, *, force: bool = False) -> bool:
        path = os.path.join(self.data_dir, RADAR_PREFS_FILENAME)
        sig = _stat_sig(path)
        if not force and sig == self._prefs_sig:
            return False
        prefs = load_radar_prefs(self.data_dir)
        with self._lock:
            self._prefs = prefs
            self._prefs_sig = sig
            self.detector.set_thresholds(
                min_failures=prefs["min_failures"],
                window_s=float(prefs["window_s"]),
            )
            self.detector.set_ignored(prefs["ignored"])
            ign_set = set(prefs["ignored"])
            for dom in list(self._findings.keys()):
                if _matches_domain_set(dom, ign_set):
                    del self._findings[dom]
            if ign_set and self._verify_queue:
                kept: Deque[RadarTrigger] = deque()
                self._queued_bases.clear()
                for tr in self._verify_queue:
                    if not _matches_domain_set(tr.base_domain, ign_set):
                        kept.append(tr)
                        self._queued_bases.add(tr.base_domain)
                self._verify_queue = kept
        return True

    def _enqueue_trigger_unlocked(self, trigger: RadarTrigger, *, front: bool = False) -> bool:
        if trigger.base_domain in self._queued_bases:
            return False
        if len(self._verify_queue) >= MAX_VERIFY_QUEUE:
            if not front:
                return False
            dropped = self._verify_queue.pop()
            self._queued_bases.discard(dropped.base_domain)
        if front:
            self._verify_queue.appendleft(trigger)
        else:
            self._verify_queue.append(trigger)
        self._queued_bases.add(trigger.base_domain)
        return True

    def ingest_signal(self, signal: RadarSignal, *, global_outage: Optional[bool] = None) -> Optional[RadarTrigger]:
        with self._lock:
            outage = self._global_outage if global_outage is None else bool(global_outage)
            trig = self.detector.ingest(signal, now_mono=signal.ts_mono, global_outage=outage)
            if trig is not None:
                self._enqueue_trigger_unlocked(trig)
            return trig

    def _start_log_stream(self) -> None:
        if not self._enable_log_stream:
            return
        if self._stream_thread is not None and self._stream_thread.is_alive():
            return
        self._stream_stop.clear()

        def _loop() -> None:
            backoff = 5.0
            while not self._stream_stop.is_set():
                got_any = False
                self._stream_active = True
                try:
                    for raw_line in iter_warning_log_lines(
                        self.ctrl_cfg,
                        stop_event=self._stream_stop,
                        connect_timeout_s=5.0,
                        read_timeout_s=1.0,
                    ):
                        if self._stream_stop.is_set():
                            break
                        got_any = True
                        sig = parse_mihomo_warning_log_line(raw_line, now_mono=self._mono())
                        if sig is not None:
                            self.ingest_signal(sig)
                except Exception:
                    pass
                finally:
                    self._stream_active = False
                if self._stream_stop.is_set():
                    break
                backoff = 5.0 if got_any else min(60.0, backoff * 2.0)
                self._stream_stop.wait(timeout=backoff)

        t = threading.Thread(target=_loop, name="mst-radar-logs", daemon=True)
        self._stream_thread = t
        t.start()

        if self._conns_thread is None or not self._conns_thread.is_alive():
            def _conns_loop() -> None:
                while not self._stream_stop.is_set():
                    if not self._global_outage:
                        try:
                            payload = self._conns_fn()
                            if isinstance(payload, dict):
                                m_now = self._mono()
                                w_now = self._now()
                                for sig in extract_stalled_connections(payload, now_wall=w_now, now_mono=m_now):
                                    self.ingest_signal(sig, global_outage=self._global_outage)
                        except Exception:
                            pass
                    self._stream_stop.wait(timeout=self._connections_poll_s)

            ct = threading.Thread(target=_conns_loop, name="mst-radar-conns", daemon=True)
            self._conns_thread = ct
            ct.start()

    def _stop_log_stream(self) -> None:
        self._stream_stop.set()
        for attr in ("_stream_thread", "_conns_thread"):
            t = getattr(self, attr)
            if t is not None and t.is_alive():
                t.join(timeout=2.5)
            setattr(self, attr, None)
        self._stream_active = False

    def set_suspended(self, suspended: bool) -> None:
        self._suspended = bool(suspended)
        if self._suspended:
            self._stop_log_stream()

    def request_stop(self) -> None:
        """Неблокирующий сигнал остановки потока (безопасен для signal handler)."""
        self._suspended = True
        self._stream_stop.set()

    def stop(self) -> None:
        self._suspended = True
        self._stop_log_stream()
        self._save_snapshot()

    def _consume_recheck_requests(self, mono_s: float) -> None:
        path = os.path.join(self.tmp_dir, RADAR_RECHECK_FILENAME)
        if not os.path.isfile(path):
            return
        try:
            with open(path, "r", encoding="utf-8") as fh:
                raw = json.load(fh)
        except (OSError, ValueError):
            raw = None
        try:
            os.unlink(path)
        except OSError:
            pass
        if not isinstance(raw, dict):
            return
        items = raw.get("domains")
        if not isinstance(items, list):
            return
        with self._lock:
            for item in items[:MAX_VERIFY_QUEUE]:
                if not isinstance(item, dict):
                    continue
                sample = normalize_domain(item.get("sample_host") or item.get("base_domain"))
                if not sample:
                    continue
                base = extract_base_domain(sample)
                if not base:
                    continue
                prev = self._findings.get(base) or {}
                prev_ips: List[str] = []
                raw_ips = prev.get("source_ips")
                if isinstance(raw_ips, list):
                    for ip_item in raw_ips:
                        nip = _normalize_source_ip(ip_item)
                        if nip and nip not in prev_ips:
                            prev_ips.append(nip)
                            if len(prev_ips) >= MAX_SOURCE_IPS_PER_FINDING:
                                break
                trig = RadarTrigger(
                    base_domain=base,
                    sample_host=sample,
                    fail_count=int(prev.get("fail_count") or self._prefs["min_failures"]),
                    first_seen_mono=mono_s,
                    last_seen_mono=mono_s,
                    trigger_kind=str(prev.get("trigger_kind") or "dial_error"),
                    last_detail=str(prev.get("trigger_detail") or "Ручная перепроверка"),
                    source_group=str(prev.get("source_group") or ""),
                    source_ips=tuple(prev_ips),
                )
                self._enqueue_trigger_unlocked(trig, front=True)

    def _save_snapshot(self) -> None:
        self._sync_external_dismissals()
        with self._lock:
            ordered = sorted(
                self._findings.values(),
                key=lambda x: int(x.get("last_seen_ts") or 0),
                reverse=True,
            )[:MAX_FINDINGS]
            new_cnt = sum(1 for x in ordered if x.get("verdict") in ("group_ok", "node_ok"))
            ab_snap = self.auto_bypass.snapshot(
                enabled=bool(self._prefs.get("auto_bypass_enabled", False)),
                ttl_h=int(self._prefs.get("auto_bypass_ttl_h", DEFAULT_AUTO_BYPASS_TTL_H)),
            )
            snap = {
                "version": 1,
                "updated_ts": int(self._now()),
                "enabled": bool(self._prefs.get("enabled", False)),
                "stream_active": bool(self._stream_active),
                "queue_size": len(self._verify_queue),
                "new_count": new_cnt,
                "auto_bypass": ab_snap,
                "findings": ordered,
            }
        try:
            saved_path = save_radar_findings(self.tmp_dir, snap)
            with self._lock:
                self._findings_sig = _stat_sig(saved_path)
        except OSError:
            pass

    def step(
        self,
        *,
        global_outage: bool,
        load_controller_state_fn: Callable[[], Tuple[Dict[str, Any], Dict[str, Any]]],
        rating_by_name: Optional[Dict[str, int]] = None,
        stop_event: Optional[threading.Event] = None,
    ) -> Optional[RadarFinding]:
        """Один шаг работы радара, вызываемый из цикла MonitoringWorker."""
        self._sync_external_dismissals()
        prefs_changed = self._reload_prefs()
        self._global_outage = bool(global_outage)
        enabled = bool(self._prefs.get("enabled", False))
        ab_enabled = enabled and bool(self._prefs.get("auto_bypass_enabled", False))
        mono_s = self._mono()
        wall_s = self._now()

        ab_changed = False
        if prefs_changed or (mono_s - self._last_ab_sync_mono) >= AUTO_BYPASS_SYNC_INTERVAL_S:
            self._last_ab_sync_mono = mono_s
            prev_ready = self.auto_bypass._provider_ready
            sync_changed = self.auto_bypass.sync(
                enabled=ab_enabled,
                ignored=self._prefs.get("ignored") or (),
                refresh_provider=True,
            )
            ab_changed = bool(sync_changed or (self.auto_bypass._provider_ready != prev_ready))

        if not enabled or self._suspended:
            self._stop_log_stream()
            if prefs_changed or ab_changed:
                self._save_snapshot()
            return None

        self._start_log_stream()

        # Опрос /connections не чаще раз в connections_poll_s
        if not global_outage and (mono_s - self._last_conns_mono) >= self._connections_poll_s:
            self._last_conns_mono = mono_s
            payload = self._conns_fn()
            if isinstance(payload, dict):
                for sig in extract_stalled_connections(payload, now_wall=wall_s, now_mono=mono_s):
                    self.ingest_signal(sig, global_outage=global_outage)

        self._consume_recheck_requests(mono_s)

        # Обработка не более 1 кандидата из очереди за verify_interval_s под координатором
        if global_outage or (mono_s - self._last_verify_mono) < self._verify_interval_s:
            if prefs_changed or ab_changed:
                self._save_snapshot()
            return None

        trigger: Optional[RadarTrigger] = None
        with self._lock:
            if self._verify_queue:
                trigger = self._verify_queue[0]
        if trigger is None:
            if prefs_changed or ab_changed:
                self._save_snapshot()
            return None

        acq = self.coordinator.acquire("monitoring_active")
        if not acq.acquired or acq.lease is None:
            return None

        finding: Optional[RadarFinding] = None
        try:
            def _is_cancelled() -> bool:
                if stop_event is not None and stop_event.is_set():
                    return True
                return self.coordinator.is_cancelled(acq.lease.job_id)

            proxies_map, providers_payload = load_controller_state_fn()
            finding = verify_radar_trigger(
                trigger,
                proxies_map=proxies_map,
                providers_payload=providers_payload,
                rating_by_name=rating_by_name,
                direct_fn=self._direct_fn,
                dns_check_fn=self._dns_check_fn,
                probe_fn=self._probe_fn,
                ctrl_cfg=self.ctrl_cfg,
                cancel_fn=_is_cancelled,
                now_wall=wall_s,
                now_mono=mono_s,
            )
            self._last_verify_mono = self._mono()
            with self._lock:
                if self._verify_queue and self._verify_queue[0].base_domain == trigger.base_domain:
                    self._verify_queue.popleft()
                self._queued_bases.discard(trigger.base_domain)
                if finding is not None and finding.verdict == "nxdomain":
                    # Подтверждённый NXDOMAIN конкретного хоста: откладываем только этот хост
                    # на 24 часа и не переносим сбой на весь базовый домен.
                    prev_f = self._findings.get(trigger.base_domain)
                    if (
                        isinstance(prev_f, dict)
                        and prev_f.get("verdict") == "unresolved"
                        and prev_f.get("sample_host") == trigger.sample_host
                    ):
                        del self._findings[trigger.base_domain]
                    self.detector.clear_cooldown(trigger.base_domain)
                    self.detector.mark_host_cooldown(
                        trigger.sample_host,
                        self._nxdomain_cooldown_s,
                        now_mono=self._mono(),
                    )
                    self._log(
                        "info",
                        f"Радар: {trigger.sample_host} -> nxdomain (подтверждено, пауза 24 ч только для хоста)",
                    )
                elif finding is not None:
                    self._findings[finding.base_domain] = finding.to_dict()
                    if len(self._findings) > MAX_FINDINGS:
                        oldest_key = min(
                            self._findings,
                            key=lambda k: int(self._findings[k].get("last_seen_ts") or 0),
                        )
                        del self._findings[oldest_key]
                    self._log(
                        "info",
                        f"Радар: {finding.base_domain} -> {finding.verdict}"
                        + (f" ({finding.best_node}, {finding.delay_ms} мс)" if finding.best_node else ""),
                    )
                else:
                    # Доступен напрямую или отменён - ставим паузу, если не отменено
                    if not _is_cancelled():
                        self.detector.mark_cooldown(trigger.base_domain, now_mono=self._mono())

            # Этап Б: для нового домена из MATCH -> DIRECT с вердиктом group_ok
            # при включённом автообходе сразу добавляем в mst_auto_bypass и обновляем Mihomo.
            if (
                finding is not None
                and ab_enabled
                and finding.verdict == "group_ok"
                and not finding.source_group
            ):
                ttl_h = int(self._prefs.get("auto_bypass_ttl_h", DEFAULT_AUTO_BYPASS_TTL_H))
                added, ab_reason = self.auto_bypass.add_domain(
                    finding.base_domain,
                    finding.sample_host,
                    ttl_h=ttl_h,
                    delay_ms=finding.delay_ms,
                    group=finding.recommended_group or "Заблок. сервисы",
                    ignored=self._prefs.get("ignored") or (),
                )
                if added:
                    self._log(
                        "info",
                        f"Радар автообход: +.{finding.base_domain} добавлен в {AUTO_BYPASS_PROVIDER} на {ttl_h} ч",
                    )
                elif ab_reason != "provider_missing":
                    self._log("warn", f"Радар автообход: {finding.base_domain} пропущен ({ab_reason})")
            self._save_snapshot()
        finally:
            self.coordinator.release(acq.lease.job_id)

        return finding

    def status_summary(self) -> Dict[str, Any]:
        with self._lock:
            new_cnt = sum(1 for x in self._findings.values() if x.get("verdict") in ("group_ok", "node_ok"))
            ab_snap = self.auto_bypass.snapshot(
                enabled=bool(self._prefs.get("auto_bypass_enabled", False)),
                ttl_h=int(self._prefs.get("auto_bypass_ttl_h", DEFAULT_AUTO_BYPASS_TTL_H)),
            )
            return {
                "enabled": bool(self._prefs.get("enabled", False)),
                "stream_active": bool(self._stream_active),
                "queue_size": len(self._verify_queue),
                "findings_count": len(self._findings),
                "new_count": new_cnt,
                "auto_bypass_enabled": ab_snap["enabled"],
                "auto_bypass_provider_ready": ab_snap["provider_ready"],
                "auto_bypass_active_count": ab_snap["active_count"],
            }
