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
import http.client
import ipaddress
import json
import os
import re
import socket
import threading
import time
from typing import Any, Deque, Dict, Iterator, List, Optional, Sequence, Set, Tuple

from monitoring.custom_monitors import _is_forbidden_host
from monitoring.mihomo_client import ControllerConfig, LOOPBACK_HOSTS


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
MAX_EVENTS_PER_CANDIDATE = 32
CHUNK_SIZE = 16384

DEFAULT_MIN_FAILURES = 3
DEFAULT_WINDOW_S = 180.0
DEFAULT_MIN_SPAN_S = 4.0
DEFAULT_COOLDOWN_S = 1800.0
DEFAULT_STALL_AGE_S = 5.0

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
    r"\S+\s+-->\s+(?P<dst>\S+)\s+error:\s*(?P<err>.+)$",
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


@dataclass
class _CandidateWindow:
    base_domain: str
    sample_host: str
    events: Deque[Tuple[float, str, str, str]] = field(
        default_factory=lambda: deque(maxlen=MAX_EVENTS_PER_CANDIDATE)
    )  # (ts_mono, kind, host, detail)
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
    if m.group("rule").strip().lower() != "match":
        return None

    dst_host_raw, dst_port = _split_host_port(m.group("dst"))
    if dst_port is None or dst_port not in allowed_ports:
        return None
    host = normalize_domain(dst_host_raw)
    if not host:
        return None

    detail = m.group("err").strip()[:160]
    ts = time.monotonic() if now_mono is None else float(now_mono)
    return RadarSignal(
        host=host,
        port=dst_port,
        kind="dial_error",
        detail=detail or "dial DIRECT error",
        ts_mono=ts,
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
    """Находит зависшие сессии `Match -> DIRECT` с `upload > 0` и `download == 0`."""
    if not isinstance(payload, dict):
        return []
    conns = payload.get("connections")
    if not isinstance(conns, list):
        return []

    wall = time.time() if now_wall is None else float(now_wall)
    mono = time.monotonic() if now_mono is None else float(now_mono)
    min_age = max(1.0, float(stall_age_s))
    out: List[RadarSignal] = []

    for item in conns:
        if not isinstance(item, dict):
            continue
        rule = str(item.get("rule") or "").strip().lower()
        if rule != "match":
            continue
        chains = item.get("chains")
        if not isinstance(chains, list) or not chains:
            continue
        # В Mihomo chains идёт от конечного выхода к группе: ["DIRECT"]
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

        host = normalize_domain(meta.get("host"))
        if not host:
            continue

        conn_id = str(item.get("id") or "")
        out.append(RadarSignal(
            host=host,
            port=port,
            kind="tls_freeze",
            detail=f"upload={int(upload)} Б, download=0 Б ({int(age_s)} с)",
            ts_mono=mono,
            conn_id=conn_id,
        ))
    return out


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


def iter_warning_log_lines(
    ctrl_cfg: ControllerConfig,
    *,
    stop_event: threading.Event,
    connect_timeout_s: float = 5.0,
    read_timeout_s: float = 2.0,
    max_line_bytes: int = MAX_LOG_LINE_BYTES,
) -> Iterator[str]:
    """Потоково читает строки из локального `GET /logs?level=warning`.

    Защищает память: строки длиннее `max_line_bytes` отбрасываются без
    накопления в буфере. Завершается при установке `stop_event` или обрыве.
    """
    conn = _open_local_controller_conn(ctrl_cfg, timeout_s=max(0.5, float(connect_timeout_s)))
    if conn is None:
        return
    limit = max(256, int(max_line_bytes))
    try:
        headers = {"Accept": "application/json"}
        if ctrl_cfg.secret:
            headers["Authorization"] = f"Bearer {ctrl_cfg.secret}"
        conn.request("GET", "/logs?level=warning", headers=headers)
        resp = conn.getresponse()
        if resp.status != 200:
            return
        if conn.sock is not None:
            conn.sock.settimeout(max(0.2, float(read_timeout_s)))

        buf = bytearray()
        discarding = False
        while not stop_event.is_set():
            try:
                chunk = resp.read1(2048) if hasattr(resp, "read1") else resp.read(2048)
            except socket.timeout:
                continue
            except (OSError, http.client.HTTPException):
                break
            if not chunk:
                break

            pos = 0
            n = len(chunk)
            while pos < n:
                nl = chunk.find(b"\n", pos)
                if nl == -1:
                    if not discarding:
                        if len(buf) + (n - pos) > limit:
                            buf.clear()
                            discarding = True
                        else:
                            buf.extend(chunk[pos:])
                    break
                if discarding:
                    discarding = False
                else:
                    if len(buf) + (nl - pos) <= limit:
                        buf.extend(chunk[pos:nl])
                        yield buf.decode("utf-8", errors="replace")
                    buf.clear()
                pos = nl + 1
    except (OSError, http.client.HTTPException):
        return
    finally:
        try:
            conn.close()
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

    def _prune_cooldowns(self, now: float) -> None:
        for k in [k for k, until in self._cooldowns.items() if until <= now]:
            del self._cooldowns[k]
        while len(self._cooldowns) > MAX_COOLDOWNS:
            oldest = min(self._cooldowns, key=lambda k: self._cooldowns[k])
            del self._cooldowns[oldest]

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

        reason = is_excluded_domain(
            host,
            ignored=self._ignored,
            configured=self.configured,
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
                configured=self.configured,
                noise_domains=self.noise_domains,
            )
            if base_reason is not None:
                self._bump_filtered(base_reason)
                return None

        now = signal.ts_mono if now_mono is None else float(now_mono)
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
            cand = _CandidateWindow(base_domain=base, sample_host=host, last_seen_mono=now)
            self._candidates[base] = cand

        cutoff = now - self.window_s
        while cand.events and cand.events[0][0] < cutoff:
            cand.events.popleft()

        cand.events.append((now, signal.kind, host, signal.detail))
        cand.sample_host = host
        cand.last_seen_mono = now

        if len(cand.events) < self.min_failures:
            return None

        first_ts = cand.events[0][0]
        last_ts = cand.events[-1][0]
        if (last_ts - first_ts) < self.min_span_s:
            return None

        kinds = {ev[1] for ev in cand.events}
        trigger_kind = "mixed" if len(kinds) > 1 else next(iter(kinds))
        trigger = RadarTrigger(
            base_domain=base,
            sample_host=cand.sample_host,
            fail_count=len(cand.events),
            first_seen_mono=first_ts,
            last_seen_mono=last_ts,
            trigger_kind=trigger_kind,
            last_detail=cand.events[-1][3],
        )
        self._triggers_count += 1
        self.mark_cooldown(base, self.cooldown_s, now_mono=now)
        return trigger

    def stats(self) -> Dict[str, Any]:
        return {
            "active_candidates": len(self._candidates),
            "cooldowns": len(self._cooldowns),
            "seen_conn_ids": len(self._seen_conn_set),
            "triggers": self._triggers_count,
            "filtered": dict(self._filtered_counts),
        }
