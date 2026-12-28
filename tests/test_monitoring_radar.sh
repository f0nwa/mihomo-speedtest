#!/bin/sh
# Тесты ядра детектора и фильтрации радара новых адресов (monitoring/radar.py, Порция 1).
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
command -v python3 >/dev/null 2>&1 || { echo "SKIP test_monitoring_radar: нет python3"; exit 0; }

PYTHONPATH="$ROOT" python3 - <<'PY'
import http.server
import json
import os
import tempfile
import threading
import time

from monitoring.mihomo_client import ControllerConfig
from monitoring.radar import (
    ConfiguredDomainIndex,
    RADAR_EXPECTED_STATUS,
    RadarDetector,
    RadarSignal,
    extract_base_domain,
    extract_stalled_connections,
    fetch_connections_snapshot,
    is_excluded_domain,
    iter_warning_log_lines,
    normalize_domain,
    parse_mihomo_warning_log_line,
)

# 1. Нормализация доменов и eTLD+1
assert normalize_domain("API2.Cursor.COM.:443") == "api2.cursor.com"
assert normalize_domain("Example.ORG.") == "example.org"
assert normalize_domain("госуслуги.рф") == "xn--c1aapkosapc.xn--p1ai"
for bad in ("", "   ", "1.1.1.1", "192.168.10.1:443", "[::1]:443", "localhost", "-bad.com", "bad-.com", "a..b.com", "123.456"):
    assert normalize_domain(bad) is None, f"ожидался None для {bad!r}"

assert extract_base_domain("api2.cursor.com") == "cursor.com"
assert extract_base_domain("img.cdn.bbc.co.uk") == "bbc.co.uk"
assert extract_base_domain("sub.shop.com.au") == "shop.com.au"
assert extract_base_domain("civitai.com") == "civitai.com"

# 2. Фильтр исключений (локальные, региональные, телеметрия, игнор, конфиг)
assert is_excluded_domain("router.local") == "local"
assert is_excluded_domain("nas.lan") == "local"
assert is_excluded_domain("my.keenetic.io") == "local"
assert is_excluded_domain("speedtest.home.arpa") == "local"
assert is_excluded_domain("online.sberbank.ru") == "regional_direct"
assert is_excluded_domain("госуслуги.рф") == "regional_direct"
assert is_excluded_domain("site.su") == "regional_direct"
assert is_excluded_domain("bank.by") == "regional_direct"
assert is_excluded_domain("gov.kz") == "regional_direct"
assert is_excluded_domain("app-measurement.com") == "telemetry"
assert is_excluded_domain("sub.doubleclick.net") == "telemetry"
assert is_excluded_domain("api.cursor.com", ignored={"cursor.com"}) == "ignored"
assert is_excluded_domain("api2.cursor.com") is None

# Индекс правил из config.yaml, user-rules.txt и services.tsv
with tempfile.TemporaryDirectory() as tmp:
    cfg_path = os.path.join(tmp, "config.yaml")
    state_dir = os.path.join(tmp, "config-state")
    os.makedirs(state_dir, exist_ok=True)
    with open(cfg_path, "w", encoding="utf-8") as fh:
        fh.write(
            "proxy-groups:\n"
            "  - name: AI\n"
            "rules:\n"
            "  - DOMAIN-SUFFIX,opencode.ai,AI # комментарий\n"
            "  - OR,((DOMAIN-SUFFIX,gql.twitch.tv),(DOMAIN,exact.example.org)),Manual\n"
            "  - MATCH,DIRECT\n"
        )
    with open(os.path.join(state_dir, "user-rules.txt"), "w", encoding="utf-8") as fh:
        fh.write("DOMAIN-SUFFIX,custom-rule.net,Заблок. сервисы\n")
    with open(os.path.join(state_dir, "services.tsv"), "w", encoding="utf-8") as fh:
        fh.write("dom\tai\tsuffix\tclaude.ai\ndom\tai\tfull\tspecific.host.io\n")

    idx = ConfiguredDomainIndex(cfg_path, state_dir)
    assert is_excluded_domain("api.opencode.ai", configured=idx) == "configured"
    assert is_excluded_domain("gql.twitch.tv", configured=idx) == "configured"
    assert is_excluded_domain("exact.example.org", configured=idx) == "configured"
    assert is_excluded_domain("sub.exact.example.org", configured=idx) is None
    assert is_excluded_domain("a.custom-rule.net", configured=idx) == "configured"
    assert is_excluded_domain("chat.claude.ai", configured=idx) == "configured"
    assert is_excluded_domain("specific.host.io", configured=idx) == "configured"
    assert is_excluded_domain("other.host.io", configured=idx) is None

# 3. Разбор строк GET /logs?level=warning
json_line = json.dumps({
    "type": "warning",
    "payload": "[TCP] dial DIRECT (match Match/) 192.168.10.50:51234 --> api2.cursor.com:443 error: dial tcp: i/o timeout",
})
sig = parse_mihomo_warning_log_line(json_line, now_mono=100.0)
assert sig is not None
assert sig.host == "api2.cursor.com" and sig.port == 443 and sig.kind == "dial_error" and "i/o timeout" in sig.detail

# Нерелевантные строки должны отбрасываться
for ignored_line in (
    json.dumps({"type": "info", "payload": "[TCP] dial DIRECT (match Match/) 1.2.3.4:1234 --> cursor.com:443 error: x"}),
    json.dumps({"type": "warning", "payload": "[TCP] dial AI (match RuleSet/ai) 1.2.3.4:1234 --> cursor.com:443 error: timeout"}),
    json.dumps({"type": "warning", "payload": "[TCP] dial DIRECT (match Match/) 1.2.3.4:1234 --> 8.8.8.8:443 error: timeout"}),
    json.dumps({"type": "warning", "payload": "[TCP] dial DIRECT (match Match/) 1.2.3.4:1234 --> cursor.com:22 error: timeout"}),
    "not json and not dial line",
):
    assert parse_mihomo_warning_log_line(ignored_line, now_mono=100.0) is None, ignored_line

# 4. Разбор зависших соединений GET /connections
now_wall = 1766960000.0
conns_payload = {
    "connections": [
        {
            "id": "c-stalled-1",
            "rule": "Match",
            "chains": ["DIRECT"],
            "upload": 517,
            "download": 0,
            "start": "2025-12-28T22:13:10.123456789Z",  # 10 с назад
            "metadata": {"host": "civitai.com", "destinationPort": "443"},
        },
        {
            "id": "c-too-fresh",
            "rule": "Match",
            "chains": ["DIRECT"],
            "upload": 517,
            "download": 0,
            "start": "2025-12-28T22:13:18Z",  # 2 с назад (< 5 с)
            "metadata": {"host": "civitai.com", "destinationPort": "443"},
        },
        {
            "id": "c-has-download",
            "rule": "Match",
            "chains": ["DIRECT"],
            "upload": 517,
            "download": 1200,
            "start": "2025-12-28T22:13:00Z",
            "metadata": {"host": "civitai.com", "destinationPort": "443"},
        },
        {
            "id": "c-proxy-chain",
            "rule": "RuleSet",
            "chains": ["DE-01", "AI"],
            "upload": 517,
            "download": 0,
            "start": "2025-12-28T22:13:00Z",
            "metadata": {"host": "openai.com", "destinationPort": "443"},
        },
    ]
}
stalled = extract_stalled_connections(conns_payload, now_wall=now_wall, now_mono=200.0, stall_age_s=5.0)
assert len(stalled) == 1
assert stalled[0].host == "civitai.com" and stalled[0].kind == "tls_freeze" and stalled[0].conn_id == "c-stalled-1"

# 5. Скользящее окно RadarDetector
det = RadarDetector(min_failures=3, window_s=180.0, min_span_s=4.0, cooldown_s=600.0, max_candidates=16, max_seen_conn_ids=32)

# 5a. Защита от параллельного всплеска за 0.5 с (не должен срабатывать до разноса >= 4 с)
assert det.ingest(RadarSignal("a.cursor.com", 443, "dial_error", "timeout", 10.0)) is None
assert det.ingest(RadarSignal("b.cursor.com", 443, "dial_error", "timeout", 10.2)) is None
assert det.ingest(RadarSignal("c.cursor.com", 443, "dial_error", "timeout", 10.5)) is None

# Через 5 с приходит зависшая сессия - теперь срабатывает mixed на базовый домен cursor.com
trig = det.ingest(RadarSignal("api2.cursor.com", 443, "tls_freeze", "0 B", 15.0, conn_id="c1"))
assert trig is not None
assert trig.base_domain == "cursor.com"
assert trig.sample_host == "api2.cursor.com"
assert trig.fail_count == 4
assert trig.trigger_kind == "mixed"

# Повтор во время cooldown подавляется
assert det.ingest(RadarSignal("api2.cursor.com", 443, "dial_error", "timeout", 25.0)) is None

# 5b. Дедупликация conn_id для tls_freeze
assert det.ingest(RadarSignal("civitai.com", 443, "tls_freeze", "0 B", 100.0, conn_id="dup-1")) is None
assert det.ingest(RadarSignal("civitai.com", 443, "tls_freeze", "0 B", 115.0, conn_id="dup-1")) is None
assert det.ingest(RadarSignal("civitai.com", 443, "tls_freeze", "0 B", 130.0, conn_id="dup-1")) is None
# Только 1 уникальное соединение, поэтому не сработал
assert det.ingest(RadarSignal("civitai.com", 443, "tls_freeze", "0 B", 135.0, conn_id="dup-2")) is None
trig2 = det.ingest(RadarSignal("civitai.com", 443, "tls_freeze", "0 B", 140.0, conn_id="dup-3"))
assert trig2 is not None and trig2.base_domain == "civitai.com" and trig2.trigger_kind == "tls_freeze"

# 5c. Глобальный сбой сети полностью подавляет накопление
for i in range(5):
    assert det.ingest(RadarSignal("outage-site.org", 443, "dial_error", "timeout", 300.0 + i * 5), global_outage=True) is None
assert det.stats()["filtered"].get("global_outage", 0) == 5

# 5d. Лимит max_candidates=16 не превышается
for i in range(30):
    det.ingest(RadarSignal(f"dom-{i}.example.net", 443, "dial_error", "timeout", 400.0 + i))
assert det.stats()["active_candidates"] <= 16

# 5e. set_ignored вычищает накопленного кандидата
det.ingest(RadarSignal("noisy.test.org", 443, "dial_error", "timeout", 500.0))
det.set_ignored(["test.org"])
assert det.ingest(RadarSignal("noisy.test.org", 443, "dial_error", "timeout", 510.0)) is None

# 6. Локальный транспорт /connections и /logs?level=warning (с лимитами и секретом)
secret = "top-secret-token"
large_mode = {"big": False}


class FakeMihomoHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def do_GET(self):
        if self.headers.get("Authorization") != f"Bearer {secret}":
            self.send_response(401)
            self.end_headers()
            return
        if self.path == "/connections":
            if large_mode["big"]:
                body = (b'{"connections":[]}' + b" " * 9000)
            else:
                body = json.dumps(conns_payload).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        elif self.path == "/logs?level=warning":
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            # Первая строка слишком длинная (> 300 Б), вторая нормальная
            oversized = b'{"type":"warning","payload":"' + (b"x" * 500) + b'"}\n'
            normal = (json_line + "\n").encode("utf-8")
            self.wfile.write(oversized + normal)
            self.wfile.flush()
        else:
            self.send_response(404)
            self.end_headers()


srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), FakeMihomoHandler)
port = srv.server_address[1]
t = threading.Thread(target=srv.serve_forever, daemon=True)
t.start()
try:
    # Нелокальный адрес запрещён
    remote_cfg = ControllerConfig(host="192.168.10.1", port=port, secret=secret)
    assert fetch_connections_snapshot(remote_cfg) is None

    local_cfg = ControllerConfig(host="127.0.0.1", port=port, secret=secret)
    snap = fetch_connections_snapshot(local_cfg, max_bytes=65536)
    assert isinstance(snap, dict) and len(snap.get("connections", [])) == 4

    # Превышение лимита размера безопасно возвращает None
    large_mode["big"] = True
    assert fetch_connections_snapshot(local_cfg, max_bytes=4096) is None

    # Поток /logs: длинная строка отброшена, следующая нормальная доставлена
    stop_ev = threading.Event()
    lines = list(iter_warning_log_lines(local_cfg, stop_event=stop_ev, read_timeout_s=0.5, max_line_bytes=300))
    assert len(lines) == 1
    parsed_sig = parse_mihomo_warning_log_line(lines[0], now_mono=1.0)
    assert parsed_sig is not None and parsed_sig.host == "api2.cursor.com"
finally:
    srv.shutdown()
    srv.server_close()

assert "403" not in RADAR_EXPECTED_STATUS and "451" not in RADAR_EXPECTED_STATUS
print("PASS test_monitoring_radar")
PY
