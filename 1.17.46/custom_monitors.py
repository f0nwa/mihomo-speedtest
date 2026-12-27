#!/usr/bin/env python3
"""Пользовательские мониторы (HTTP, Ping, TCP, а также расширение Keyword/DNS/TLS).

Поддерживает:
- валидацию разрешённых целей (запрет опасных схем и локальных/link-local
  адресов без явного разрешения);
- атомарный массовый импорт строками с номерами ошибочных строк и сохранением
  старого списка при любой ошибке;
- явное указание места проверки (`probe_location`) и запрет молчаливой подмены
  запроса через прокси прямым подключением.
"""

from dataclasses import dataclass
import ipaddress
import json
import os
import shutil
import socket
import subprocess
import tempfile
import time
import urllib.parse
import urllib.request
import uuid
from typing import Callable, Dict, List, Optional, Sequence, Tuple


BASIC_KINDS = ("http", "ping", "tcp")
EXTENDED_KINDS = ("keyword", "dns", "tls")
ALL_KINDS = BASIC_KINDS + EXTENDED_KINDS

MAX_HTTP_RESPONSE_BYTES = 256 * 1024


@dataclass(frozen=True)
class CustomMonitor:
    monitor_id: str
    name: str
    kind: str
    target: str
    route: str = "router_local"
    interval_s: int = 300
    timeout_s: float = 5.0
    expected_status: Optional[int] = None
    keyword: Optional[str] = None
    notify: bool = True

    def to_dict(self) -> Dict[str, object]:
        return {
            "id": self.monitor_id,
            "name": self.name,
            "kind": self.kind,
            "target": self.target,
            "route": self.route,
            "interval_s": self.interval_s,
            "timeout_s": self.timeout_s,
            "expected_status": self.expected_status,
            "keyword": self.keyword,
            "notify": self.notify,
        }

    @classmethod
    def from_dict(cls, data: Dict[str, object]) -> "CustomMonitor":
        exp = data.get("expected_status")
        kw = data.get("keyword")
        return cls(
            monitor_id=str(data["id"]),
            name=str(data["name"]),
            kind=str(data["kind"]),
            target=str(data["target"]),
            route=str(data.get("route") or "router_local"),
            interval_s=int(data.get("interval_s", 300)),
            timeout_s=float(data.get("timeout_s", 5.0)),
            expected_status=(None if exp is None else int(exp)),
            keyword=(None if kw is None else str(kw)),
            notify=bool(data.get("notify", True)),
        )


@dataclass(frozen=True)
class MonitorProbeResult:
    monitor_id: str
    kind: str
    target: str
    route: str
    probe_location: str
    status: str  # "ok" | "fail" | "unsupported" | "unknown"
    delay_ms: Optional[int] = None
    detail: str = ""
    tls_days_left: Optional[int] = None


def _is_forbidden_host(host: str, *, allow_local: bool) -> Optional[str]:
    h = host.strip().lower().strip("[]")
    if not h:
        return "Пустой хост"
    if not allow_local and h in ("localhost", "localhost.localdomain"):
        return "Локальный хост запрещён без явного разрешения"
    try:
        ip = ipaddress.ip_address(h)
        if not allow_local and (ip.is_loopback or ip.is_link_local or ip.is_private or ip.is_unspecified):
            return f"Локальный/частный IP {h} запрещён без явного разрешения"
    except ValueError:
        pass
    return None


def validate_monitor_spec(
    kind: str,
    target: str,
    *,
    route: str = "router_local",
    interval_s: int = 300,
    timeout_s: float = 5.0,
    keyword: Optional[str] = None,
    allow_local_targets: bool = False,
    allow_direct: bool = False,
) -> Optional[str]:
    """Проверяет допустимость параметров монитора; возвращает текст ошибки или None."""
    if kind not in ALL_KINDS:
        return f"Неподдерживаемый тип монитора: {kind}"
    if interval_s < 30 or interval_s > 86400:
        return "Интервал должен быть в диапазоне 30..86400 с"
    if timeout_s < 0.5 or timeout_s > 30.0:
        return "Таймаут должен быть в диапазоне 0.5..30 с"

    r_low = str(route or "").lower()
    if r_low == "direct" and not allow_direct:
        return "Прямой маршрут (DIRECT) закрыт по умолчанию"

    # Ping и сырые локальные сокеты не поддерживают подмену маршрута через HTTP-прокси
    if kind == "ping" and r_low.startswith("proxy:"):
        return "Ping через прокси не поддерживается; используйте локальный маршрут роутера"

    t = str(target or "").strip()
    if not t:
        return "Пустой адрес цели"

    if kind in ("http", "keyword"):
        parsed = urllib.parse.urlsplit(t)
        if parsed.scheme not in ("http", "https"):
            return f"Разрешены только схемы http/https, получено: {parsed.scheme or 'нет'}"
        if not parsed.hostname:
            return "Не указан хост в URL"
        err = _is_forbidden_host(parsed.hostname, allow_local=allow_local_targets)
        if err:
            return err
        if kind == "keyword" and (not keyword or not str(keyword).strip()):
            return "Для монитора keyword требуется непустое ключевое слово"
    elif kind in ("tcp", "tls"):
        host, sep, port_s = t.rpartition(":")
        if not sep or not host or not port_s.isdigit():
            return "Ожидается формат host:port"
        port = int(port_s)
        if port < 1 or port > 65535:
            return f"Некорректный порт: {port}"
        err = _is_forbidden_host(host, allow_local=allow_local_targets)
        if err:
            return err
    elif kind in ("ping", "dns"):
        if "://" in t or "/" in t or " " in t:
            return f"Для {kind} ожидается имя хоста или IP без схемы"
        err = _is_forbidden_host(t, allow_local=allow_local_targets)
        if err:
            return err

    return None


def parse_bulk_import_lines(
    text: str,
    *,
    default_route: str = "router_local",
    allow_local_targets: bool = False,
    allow_direct: bool = False,
) -> Tuple[List[CustomMonitor], List[Tuple[int, str]]]:
    """Разбирает строки массового импорта, возвращая `(monitors, errors)`.

    Каждая ошибка содержит `(line_number, message)`. При непустом `errors`
    вызывающий код обязан сохранить старый список без изменений.
    """
    monitors: List[CustomMonitor] = []
    errors: List[Tuple[int, str]] = []

    for line_no, raw_line in enumerate(text.splitlines(), start=1):
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        parts = line.split()
        first = parts[0].lower()
        if first in ALL_KINDS:
            if len(parts) < 2:
                errors.append((line_no, f"Строка {line_no}: не указан адрес после типа {first}"))
                continue
            kind = first
            target = parts[1]
            rest = parts[2:]
        elif first.startswith("http://") or first.startswith("https://"):
            kind = "http"
            target = parts[0]
            rest = parts[1:]
        else:
            errors.append((line_no, f"Строка {line_no}: нераспознанный тип или URL ({parts[0]})"))
            continue

        keyword = None
        if kind == "keyword":
            if not rest:
                errors.append((line_no, f"Строка {line_no}: не указано ключевое слово"))
                continue
            keyword = rest[0]
            name = " ".join(rest[1:]) if len(rest) > 1 else target
        else:
            name = " ".join(rest) if rest else target

        err = validate_monitor_spec(
            kind,
            target,
            route=default_route,
            keyword=keyword,
            allow_local_targets=allow_local_targets,
            allow_direct=allow_direct,
        )
        if err:
            errors.append((line_no, f"Строка {line_no}: {err}"))
            continue

        monitors.append(
            CustomMonitor(
                monitor_id="mon-" + uuid.uuid4().hex[:8],
                name=name,
                kind=kind,
                target=target,
                route=default_route,
                keyword=keyword,
            )
        )

    return monitors, errors


class CustomMonitorStore:
    """Атомарное хранилище пользовательских мониторов."""

    def __init__(self, data_dir: str) -> None:
        self.data_dir = os.path.abspath(data_dir)
        os.makedirs(self.data_dir, exist_ok=True)
        self.path = os.path.join(self.data_dir, "custom_monitors.json")

    def load_all(self) -> List[CustomMonitor]:
        if not os.path.exists(self.path):
            return []
        try:
            with open(self.path, "r", encoding="utf-8") as fh:
                raw = json.load(fh)
            if not isinstance(raw, list):
                return []
            return [CustomMonitor.from_dict(x) for x in raw if isinstance(x, dict)]
        except (OSError, ValueError, KeyError):
            return []

    def save_all(self, monitors: Sequence[CustomMonitor]) -> None:
        fd, tmp_path = tempfile.mkstemp(prefix=".mst-cmon-", suffix=".tmp", dir=self.data_dir)
        try:
            raw = json.dumps([m.to_dict() for m in monitors], ensure_ascii=False, separators=(",", ":")).encode("utf-8")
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

    def import_text(
        self,
        text: str,
        *,
        default_route: str = "router_local",
        allow_local_targets: bool = False,
        allow_direct: bool = False,
        replace: bool = True,
    ) -> Tuple[bool, List[Tuple[int, str]], List[CustomMonitor]]:
        """Импортирует список строк; при любой ошибке старый список не меняется."""
        parsed, errors = parse_bulk_import_lines(
            text,
            default_route=default_route,
            allow_local_targets=allow_local_targets,
            allow_direct=allow_direct,
        )
        if errors:
            return False, errors, self.load_all()
        final_list = parsed if replace else (self.load_all() + parsed)
        self.save_all(final_list)
        return True, [], final_list


def run_http_probe(
    monitor: CustomMonitor,
    *,
    proxy_url: Optional[str] = None,
    max_bytes: int = MAX_HTTP_RESPONSE_BYTES,
) -> MonitorProbeResult:
    """Выполняет HTTP(S)-пробу с ограничением размера ответа и таймаута.

    Если `monitor.route` начинается с `proxy:`, а `proxy_url` не передан -
    возвращает `unsupported`, никогда не подменяя прокси прямым подключением!
    """
    wants_proxy = monitor.route.lower().startswith("proxy:")
    if wants_proxy and not proxy_url:
        return MonitorProbeResult(
            monitor_id=monitor.monitor_id,
            kind=monitor.kind,
            target=monitor.target,
            route=monitor.route,
            probe_location="proxy_unavailable",
            status="unsupported",
            detail="Запрошен маршрут через прокси, но локальный прокси-порт недоступен (подмена прямым запрещена)",
        )
    location = f"proxy:{monitor.route[6:]}" if wants_proxy else "router_local"
    handlers = []
    if wants_proxy and proxy_url:
        handlers.append(urllib.request.ProxyHandler({"http": proxy_url, "https": proxy_url}))
    else:
        handlers.append(urllib.request.ProxyHandler({}))
    opener = urllib.request.build_opener(*handlers)
    req = urllib.request.Request(monitor.target, headers={"User-Agent": "Mihomo-Speedtest-Monitor/1"})
    t0 = time.monotonic()
    try:
        with opener.open(req, timeout=monitor.timeout_s) as resp:
            status_code = getattr(resp, "status", resp.getcode())
            body = resp.read(max_bytes + 1)
            ms = int((time.monotonic() - t0) * 1000)
            if len(body) > max_bytes:
                return MonitorProbeResult(
                    monitor_id=monitor.monitor_id,
                    kind=monitor.kind,
                    target=monitor.target,
                    route=monitor.route,
                    probe_location=location,
                    status="fail",
                    delay_ms=ms,
                    detail=f"Превышен лимит размера ответа ({max_bytes} Б)",
                )
            exp = monitor.expected_status
            if exp is not None and status_code != exp:
                return MonitorProbeResult(
                    monitor_id=monitor.monitor_id,
                    kind=monitor.kind,
                    target=monitor.target,
                    route=monitor.route,
                    probe_location=location,
                    status="fail",
                    delay_ms=ms,
                    detail=f"HTTP {status_code}, ожидалось {exp}",
                )
            if exp is None and not (200 <= status_code < 400):
                return MonitorProbeResult(
                    monitor_id=monitor.monitor_id,
                    kind=monitor.kind,
                    target=monitor.target,
                    route=monitor.route,
                    probe_location=location,
                    status="fail",
                    delay_ms=ms,
                    detail=f"HTTP {status_code}",
                )
            if monitor.kind == "keyword":
                text = body.decode("utf-8", errors="replace")
                if monitor.keyword and monitor.keyword not in text:
                    return MonitorProbeResult(
                        monitor_id=monitor.monitor_id,
                        kind=monitor.kind,
                        target=monitor.target,
                        route=monitor.route,
                        probe_location=location,
                        status="fail",
                        delay_ms=ms,
                        detail=f"Ключевое слово не найдено (HTTP {status_code})",
                    )
            return MonitorProbeResult(
                monitor_id=monitor.monitor_id,
                kind=monitor.kind,
                target=monitor.target,
                route=monitor.route,
                probe_location=location,
                status="ok",
                delay_ms=ms,
                detail=f"HTTP {status_code}",
            )
    except OSError as exc:
        return MonitorProbeResult(
            monitor_id=monitor.monitor_id,
            kind=monitor.kind,
            target=monitor.target,
            route=monitor.route,
            probe_location=location,
            status="fail",
            detail=str(exc),
        )


def run_tcp_probe(monitor: CustomMonitor) -> MonitorProbeResult:
    if monitor.route.lower().startswith("proxy:"):
        return MonitorProbeResult(
            monitor_id=monitor.monitor_id,
            kind="tcp",
            target=monitor.target,
            route=monitor.route,
            probe_location="proxy_unavailable",
            status="unsupported",
            detail="Прямой TCP через прокси без SOCKS5 не подменяется прямым соединением",
        )
    host, _, port_s = monitor.target.rpartition(":")
    t0 = time.monotonic()
    try:
        with socket.create_connection((host.strip("[]"), int(port_s)), timeout=monitor.timeout_s):
            ms = int((time.monotonic() - t0) * 1000)
        return MonitorProbeResult(
            monitor_id=monitor.monitor_id,
            kind="tcp",
            target=monitor.target,
            route=monitor.route,
            probe_location="router_local",
            status="ok",
            delay_ms=ms,
            detail="TCP подключено",
        )
    except OSError as exc:
        return MonitorProbeResult(
            monitor_id=monitor.monitor_id,
            kind="tcp",
            target=monitor.target,
            route=monitor.route,
            probe_location="router_local",
            status="fail",
            detail=str(exc),
        )


def run_ping_probe(
    monitor: CustomMonitor,
    *,
    which_fn: Callable[[str], Optional[str]] = shutil.which,
    run_fn=subprocess.run,
) -> MonitorProbeResult:
    if monitor.route.lower().startswith("proxy:"):
        return MonitorProbeResult(
            monitor_id=monitor.monitor_id,
            kind="ping",
            target=monitor.target,
            route=monitor.route,
            probe_location="proxy_unavailable",
            status="unsupported",
            detail="ICMP ping через прокси не поддерживается",
        )
    ping_bin = which_fn("ping")
    if not ping_bin:
        return MonitorProbeResult(
            monitor_id=monitor.monitor_id,
            kind="ping",
            target=monitor.target,
            route=monitor.route,
            probe_location="router_local",
            status="unsupported",
            detail="Утилита ping не найдена",
        )
    t0 = time.monotonic()
    try:
        proc = run_fn(
            [ping_bin, "-c", "1", monitor.target],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=monitor.timeout_s,
            text=True,
        )
        ms = int((time.monotonic() - t0) * 1000)
        ok = proc.returncode == 0
        return MonitorProbeResult(
            monitor_id=monitor.monitor_id,
            kind="ping",
            target=monitor.target,
            route=monitor.route,
            probe_location="router_local",
            status="ok" if ok else "fail",
            delay_ms=ms if ok else None,
            detail="Ping OK" if ok else (proc.stderr or proc.stdout or "Ping failed").strip()[:120],
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        return MonitorProbeResult(
            monitor_id=monitor.monitor_id,
            kind="ping",
            target=monitor.target,
            route=monitor.route,
            probe_location="router_local",
            status="fail",
            detail=str(exc),
        )


def run_dns_probe(
    monitor: CustomMonitor,
    *,
    resolver_fn: Optional[Callable[[str], List[str]]] = None,
) -> MonitorProbeResult:
    """Локальная проверка DNS; запрос через прокси не подменяется прямым."""
    if monitor.route.lower().startswith("proxy:"):
        return MonitorProbeResult(
            monitor_id=monitor.monitor_id,
            kind="dns",
            target=monitor.target,
            route=monitor.route,
            probe_location="proxy_unavailable",
            status="unsupported",
            detail="Системный DNS не подменяет запрос через прокси",
        )
    t0 = time.monotonic()
    try:
        if resolver_fn is not None:
            addrs = resolver_fn(monitor.target)
        else:
            infos = socket.getaddrinfo(monitor.target, 443, type=socket.SOCK_STREAM)
            addrs = sorted({info[4][0] for info in infos if info and info[4]})
        ms = int((time.monotonic() - t0) * 1000)
        if not addrs:
            return MonitorProbeResult(
                monitor_id=monitor.monitor_id,
                kind="dns",
                target=monitor.target,
                route=monitor.route,
                probe_location="router_local",
                status="fail",
                delay_ms=ms,
                detail="DNS не вернул адресов",
            )
        return MonitorProbeResult(
            monitor_id=monitor.monitor_id,
            kind="dns",
            target=monitor.target,
            route=monitor.route,
            probe_location="router_local",
            status="ok",
            delay_ms=ms,
            detail=f"DNS OK ({addrs[0]})",
        )
    except OSError as exc:
        return MonitorProbeResult(
            monitor_id=monitor.monitor_id,
            kind="dns",
            target=monitor.target,
            route=monitor.route,
            probe_location="router_local",
            status="fail",
            detail=str(exc),
        )


def run_tls_probe(
    monitor: CustomMonitor,
    *,
    ssl_module=None,
    cert_fetcher: Optional[Callable[[str, int, float], int]] = None,
) -> MonitorProbeResult:
    """Проверяет срок действия TLS-сертификата; без подмены прокси прямым."""
    if monitor.route.lower().startswith("proxy:"):
        return MonitorProbeResult(
            monitor_id=monitor.monitor_id,
            kind="tls",
            target=monitor.target,
            route=monitor.route,
            probe_location="proxy_unavailable",
            status="unsupported",
            detail="Прямой TLS-handshake не подменяет запрос через прокси",
        )
    host, _, port_s = monitor.target.rpartition(":")
    host_clean = host.strip("[]")
    port = int(port_s) if port_s.isdigit() else 443

    t0 = time.monotonic()
    if cert_fetcher is not None:
        try:
            days_left = int(cert_fetcher(host_clean, port, monitor.timeout_s))
            ms = int((time.monotonic() - t0) * 1000)
            ok = days_left > 0
            return MonitorProbeResult(
                monitor_id=monitor.monitor_id,
                kind="tls",
                target=monitor.target,
                route=monitor.route,
                probe_location="router_local",
                status="ok" if ok else "fail",
                delay_ms=ms,
                detail=f"TLS сертификат: осталось {days_left} дн." if ok else "TLS сертификат просрочен",
                tls_days_left=days_left,
            )
        except OSError as exc:
            return MonitorProbeResult(
                monitor_id=monitor.monitor_id,
                kind="tls",
                target=monitor.target,
                route=monitor.route,
                probe_location="router_local",
                status="fail",
                detail=str(exc),
            )

    mod = ssl_module
    if mod is None:
        try:
            import ssl as _ssl
            mod = _ssl
        except ImportError:
            return MonitorProbeResult(
                monitor_id=monitor.monitor_id,
                kind="tls",
                target=monitor.target,
                route=monitor.route,
                probe_location="router_local",
                status="unsupported",
                detail="Модуль ssl недоступен в текущем Python",
            )
    if mod is False:
        return MonitorProbeResult(
            monitor_id=monitor.monitor_id,
            kind="tls",
            target=monitor.target,
            route=monitor.route,
            probe_location="router_local",
            status="unsupported",
            detail="Модуль ssl недоступен",
        )

    try:
        ctx = mod.create_default_context()
        with socket.create_connection((host_clean, port), timeout=monitor.timeout_s) as sock:
            with ctx.wrap_socket(sock, server_hostname=host_clean) as ssock:
                cert = ssock.getpeercert()
        ms = int((time.monotonic() - t0) * 1000)
        not_after = cert.get("notAfter") if isinstance(cert, dict) else None
        if not not_after:
            return MonitorProbeResult(
                monitor_id=monitor.monitor_id,
                kind="tls",
                target=monitor.target,
                route=monitor.route,
                probe_location="router_local",
                status="fail",
                delay_ms=ms,
                detail="Не удалось прочитать срок сертификата",
            )
        exp_ts = mod.cert_time_to_seconds(not_after)
        days_left = int((exp_ts - time.time()) // 86400)
        ok = days_left > 0
        return MonitorProbeResult(
            monitor_id=monitor.monitor_id,
            kind="tls",
            target=monitor.target,
            route=monitor.route,
            probe_location="router_local",
            status="ok" if ok else "fail",
            delay_ms=ms,
            detail=f"TLS OK ({days_left} дн.)" if ok else "TLS сертификат просрочен",
            tls_days_left=days_left,
        )
    except OSError as exc:
        return MonitorProbeResult(
            monitor_id=monitor.monitor_id,
            kind="tls",
            target=monitor.target,
            route=monitor.route,
            probe_location="router_local",
            status="fail",
            detail=str(exc),
        )


def run_monitor_probe(
    monitor: CustomMonitor,
    *,
    proxy_url: Optional[str] = None,
    max_bytes: int = MAX_HTTP_RESPONSE_BYTES,
) -> MonitorProbeResult:
    if monitor.kind in ("http", "keyword"):
        return run_http_probe(monitor, proxy_url=proxy_url, max_bytes=max_bytes)
    if monitor.kind == "tcp":
        return run_tcp_probe(monitor)
    if monitor.kind == "ping":
        return run_ping_probe(monitor)
    if monitor.kind == "dns":
        return run_dns_probe(monitor)
    if monitor.kind == "tls":
        return run_tls_probe(monitor)
    return MonitorProbeResult(
        monitor_id=monitor.monitor_id,
        kind=monitor.kind,
        target=monitor.target,
        route=monitor.route,
        probe_location="unknown",
        status="unsupported",
        detail=f"Неподдерживаемый тип монитора: {monitor.kind}",
    )
