#!/usr/bin/env python3
"""Локальные сетевые инструменты роутера, комплексный отчёт и экспорт без секретов.

Инструменты (`ping`, `traceroute`, `dns`, `tcp`, `tls`, `http`, `external_ip`)
выполняются строго с указанием фактического места измерения (`probe_location`)
и без shell-интерполяции. Экспорт комплексного отчёта рекурсивно удаляет
токены, пароли, секреты, URL подписок и чувствительные параметры.
"""

from dataclasses import dataclass
import json
import re
import shutil
import subprocess
import time
from typing import Any, Callable, Dict, Iterable, List, Optional, Sequence

from monitoring.custom_monitors import (
    CustomMonitor,
    run_dns_probe,
    run_http_probe,
    run_ping_probe,
    run_tcp_probe,
    run_tls_probe,
)


SENSITIVE_KEYS = frozenset({
    "secret",
    "password",
    "passwd",
    "token",
    "bot_token",
    "api_key",
    "apikey",
    "authorization",
    "cookie",
    "set-cookie",
    "private_key",
    "private-key",
    "psk",
    "uuid",
    "webhook_url",
    "subscription_url",
    "sub_url",
    "auth",
    "credential",
    "credentials",
})

SECRET_PATTERNS: Sequence[re.Pattern] = (
    re.compile(r"(Bearer\s+)[A-Za-z0-9._\-~+/=]+", re.IGNORECASE),
    re.compile(r"(Basic\s+)[A-Za-z0-9+/=]+", re.IGNORECASE),
    re.compile(r"\b(vless|vmess|trojan|ss|ssr|hy2|hysteria2|tuic|wg)://[^\s\"'<>]+", re.IGNORECASE),
    re.compile(r"([?&](?:token|key|api_key|apikey|secret|password|passwd|auth|uuid|sig|signature)=)[^&\s\"'<>]+", re.IGNORECASE),
    re.compile(r"\b\d{7,12}:[A-Za-z0-9_-]{20,}\b"),  # Telegram bot token
    re.compile(r"(https?://)[^:@\s/]+:[^@\s/]+@", re.IGNORECASE),  # user:pass@host
)

SAFE_HOST_RE = re.compile(r"^[A-Za-z0-9._:\-\[\]]{1,253}$")


def sanitize_report_text(
    text: str,
    *,
    known_secrets: Iterable[str] = (),
) -> str:
    """Удаляет секреты, токены, ссылки подписок и чувствительные параметры из строки."""
    out = str(text)
    for sec in known_secrets:
        s = str(sec or "").strip()
        if len(s) >= 4:
            out = out.replace(s, "[REDACTED]")
    for pat in SECRET_PATTERNS:
        if pat.groups >= 1:
            out = pat.sub(r"\1[REDACTED]", out)
        else:
            out = pat.sub("[REDACTED]", out)
    return out


def sanitize_report_data(
    obj: Any,
    *,
    known_secrets: Iterable[str] = (),
) -> Any:
    """Рекурсивно очищает структуру данных от секретов и URL подписок."""
    secrets_tuple = tuple(str(s) for s in known_secrets if s)
    if isinstance(obj, dict):
        cleaned: Dict[str, Any] = {}
        for k, v in obj.items():
            k_low = str(k).strip().lower()
            if k_low in SENSITIVE_KEYS or (
                k_low == "url" and isinstance(v, str) and any(
                    hint in v.lower() for hint in ("sub", "token=", "key=", "uuid=", "secret=")
                )
            ):
                cleaned[str(k)] = "[REDACTED]"
            else:
                cleaned[str(k)] = sanitize_report_data(v, known_secrets=secrets_tuple)
        return cleaned
    if isinstance(obj, list):
        return [sanitize_report_data(x, known_secrets=secrets_tuple) for x in obj]
    if isinstance(obj, tuple):
        return [sanitize_report_data(x, known_secrets=secrets_tuple) for x in obj]
    if isinstance(obj, str):
        return sanitize_report_text(obj, known_secrets=secrets_tuple)
    return obj


@dataclass(frozen=True)
class ToolResult:
    tool: str
    target: str
    probe_location: str
    status: str  # ok | fail | unsupported
    delay_ms: Optional[int]
    output: str

    def to_dict(self) -> Dict[str, object]:
        return {
            "tool": self.tool,
            "target": self.target,
            "probe_location": self.probe_location,
            "status": self.status,
            "delay_ms": self.delay_ms,
            "output": self.output,
        }


def run_local_tool(
    tool: str,
    target: str,
    *,
    timeout_s: float = 8.0,
    which_fn: Callable[[str], Optional[str]] = shutil.which,
    run_fn=subprocess.run,
) -> ToolResult:
    """Запускает локальный сетевой инструмент с явным указанием места измерения."""
    t_kind = str(tool or "").lower()
    t_val = str(target or "").strip()

    if t_kind == "traceroute":
        if not SAFE_HOST_RE.match(t_val):
            return ToolResult("traceroute", t_val, "router_local", "fail", None, "Некорректный хост")
        tr_bin = which_fn("traceroute")
        if not tr_bin:
            return ToolResult("traceroute", t_val, "router_local", "unsupported", None, "Утилита traceroute не найдена")
        t0 = time.monotonic()
        try:
            proc = run_fn(
                [tr_bin, "-n", "-m", "15", "-w", "2", t_val],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=timeout_s,
                text=True,
            )
            ms = int((time.monotonic() - t0) * 1000)
            out = (proc.stdout or proc.stderr or "").strip()[:4000]
            return ToolResult("traceroute", t_val, "router_local", "ok" if proc.returncode == 0 else "fail", ms, out)
        except (OSError, subprocess.TimeoutExpired) as exc:
            return ToolResult("traceroute", t_val, "router_local", "fail", None, str(exc))

    if t_kind in ("ping", "dns", "tcp", "tls", "http"):
        mon = CustomMonitor("tool", t_kind, t_kind, t_val, route="router_local", timeout_s=timeout_s)
        if t_kind == "ping":
            r = run_ping_probe(mon, which_fn=which_fn, run_fn=run_fn)
        elif t_kind == "dns":
            r = run_dns_probe(mon)
        elif t_kind == "tcp":
            r = run_tcp_probe(mon)
        elif t_kind == "tls":
            r = run_tls_probe(mon)
        else:
            r = run_http_probe(mon)
        return ToolResult(t_kind, t_val, r.probe_location, r.status, r.delay_ms, r.detail)

    return ToolResult(t_kind, t_val, "router_local", "unsupported", None, f"Неизвестный инструмент: {t_kind}")


def build_diagnostic_report(
    *,
    worker_status: Dict[str, Any],
    subscriptions: Sequence[Dict[str, Any]] = (),
    services: Sequence[Dict[str, Any]] = (),
    incidents: Sequence[Dict[str, Any]] = (),
    tool_results: Sequence[ToolResult] = (),
    known_secrets: Iterable[str] = (),
) -> Dict[str, Any]:
    """Собирает и полностью санитизирует комплексный диагностический отчёт."""
    raw_report = {
        "report_version": 1,
        "generated_at_s": int(time.time()),
        "worker_status": worker_status,
        "subscriptions": list(subscriptions),
        "services": list(services),
        "incidents": list(incidents),
        "tools": [t.to_dict() for t in tool_results],
    }
    return sanitize_report_data(raw_report, known_secrets=known_secrets)


def export_report_json(report: Dict[str, Any], *, known_secrets: Iterable[str] = ()) -> str:
    clean = sanitize_report_data(report, known_secrets=known_secrets)
    return json.dumps(clean, ensure_ascii=False, indent=2)
