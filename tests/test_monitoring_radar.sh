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

# 7. Порция 2: критерий HTTP-кодов и передача expected в probe_proxy_delay
from monitoring.radar import (
    RADAR_FINDINGS_FILENAME,
    RADAR_PREFS_FILENAME,
    RadarTrigger,
    is_radar_http_code_ok,
    load_radar_findings,
    load_radar_prefs,
    resolve_bypass_group,
    save_radar_prefs,
    verify_radar_trigger,
)
from monitoring.services import probe_proxy_delay
from monitoring.worker import MonitoringWorker, WorkerConfig

for ok_code in (200, 204, 301, 401, 404, 405):
    assert is_radar_http_code_ok(ok_code) is True, ok_code
for bad_code in (403, 429, 451, 500, 502, 503, 504, None):
    assert is_radar_http_code_ok(bad_code) is False, bad_code

# Проверка реальной передачи query-параметра expected в probe_proxy_delay
seen_queries = []


class ExpectedCheckHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def do_GET(self):
        seen_queries.append(self.path)
        body = b'{"delay":73}'
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


srv2 = http.server.ThreadingHTTPServer(("127.0.0.1", 0), ExpectedCheckHandler)
t2 = threading.Thread(target=srv2.serve_forever, daemon=True)
t2.start()
try:
    cfg2 = ControllerConfig(host="127.0.0.1", port=srv2.server_address[1])
    ok_d, ms_d = probe_proxy_delay(cfg2, "Заблок. сервисы", "https://api2.cursor.com", expected=RADAR_EXPECTED_STATUS)
    assert ok_d is True and ms_d == 73
    assert seen_queries and "expected=200-402" in seen_queries[0], seen_queries
finally:
    srv2.shutdown()
    srv2.server_close()

# 8. Двухступенчатый автоподбор verify_radar_trigger
proxies_map = {
    "Заблок. сервисы": {"type": "Selector", "now": "⚡ Быстрый пул", "all": ["⚡ Быстрый пул", "DIRECT"]},
    "⚡ Быстрый пул": {"type": "URLTest", "now": "FI-03", "all": ["FI-03", "DE-01"]},
}
providers_payload = {
    "providers": {
        "sub_eu": {
            "vehicleType": "HTTP",
            "proxies": [
                {"name": "DE-01", "type": "Vless", "alive": True},
                {"name": "FI-03", "type": "Vless", "alive": True},
                {"name": "NL-02", "type": "Trojan", "alive": True},
                {"name": "US-04", "type": "Vless", "alive": True},
                {"name": "SE-05", "type": "Vless", "alive": True},
            ],
        }
    }
}
bgrp, bchain = resolve_bypass_group(proxies_map)
assert bgrp == "Заблок. сервисы" and bchain == ["⚡ Быстрый пул", "FI-03"]

trig_cursor = RadarTrigger("cursor.com", "api2.cursor.com", 4, 100.0, 110.0, "tls_freeze", "0 B")

# 8a. DIRECT вернул ok (живой API 404) -> ложная тревога, 0 прокси-запросов
proxy_calls = []
res_direct_ok = verify_radar_trigger(
    trig_cursor,
    proxies_map=proxies_map,
    providers_payload=providers_payload,
    direct_fn=lambda url: {"status": "ok", "delay_ms": 40, "http_code": 404, "detail": "HTTP 404"},
    probe_fn=lambda n, p, u, e: (proxy_calls.append((n, p, u, e)) or (True, 50)),
    now_wall=1766960100.0,
    now_mono=115.0,
)
assert res_direct_ok is None and len(proxy_calls) == 0

# 8b. Ступень 1 (group_ok): DIRECT упал, группа общего обхода ответила за 1 запрос
proxy_calls.clear()
res_grp = verify_radar_trigger(
    trig_cursor,
    proxies_map=proxies_map,
    providers_payload=providers_payload,
    direct_fn=lambda url: {"status": "fail", "delay_ms": 4000, "http_code": None, "detail": "Таймаут"},
    probe_fn=lambda n, p, u, e: (proxy_calls.append((n, p, u, e)) or (True, 68)),
    now_wall=1766960100.0,
    now_mono=115.0,
)
assert res_grp is not None
assert res_grp.verdict == "group_ok" and res_grp.recommended_group == "Заблок. сервисы"
assert res_grp.delay_ms == 68 and res_grp.checked_nodes == 1
assert len(proxy_calls) == 1 and proxy_calls[0][3] == RADAR_EXPECTED_STATUS

# 8c. Ступень 2 (node_ok): группа получила отказ (403), ранняя остановка на 2 рабочих нодах
trig_civit = RadarTrigger("civitai.com", "civitai.com", 3, 200.0, 220.0, "dial_error", "reset")
stage2_calls = []


def _fake_probe_stage2(name, provider, url, expected):
    stage2_calls.append((name, url, expected))
    if name == "Заблок. сервисы":
        return (False, None)
    if "cloudflare" in url:
        return (True, 55)
    # FI-03 заблокирована, NL-02 = 110 мс, DE-01 = 64 мс -> ранняя остановка на 2 ok (US-04/SE-05 не проверяются)
    if name == "FI-03":
        return (False, None)
    if name == "NL-02":
        return (True, 110)
    if name == "DE-01":
        return (True, 64)
    return (True, 200)


res_node = verify_radar_trigger(
    trig_civit,
    proxies_map=proxies_map,
    providers_payload=providers_payload,
    rating_by_name={"FI-03": 98, "NL-02": 95, "DE-01": 94, "US-04": 90, "SE-05": 80},
    direct_fn=lambda url: {"status": "blocked", "delay_ms": 120, "http_code": 451, "detail": "HTTP 451"},
    probe_fn=_fake_probe_stage2,
    now_wall=1766960200.0,
    now_mono=225.0,
    stage2_limit=10,
    stage2_target_ok=2,
)
assert res_node is not None
assert res_node.verdict == "node_ok" and res_node.best_node == "DE-01" and res_node.delay_ms == 64
# Проверено 1 группа + 3 ноды (FI-03, NL-02, DE-01), US-04 и SE-05 не трогались
tested_names = {c[0] for c in stage2_calls}
assert "US-04" not in tested_names and "SE-05" not in tested_names

# 8d. unresolved: ни группа, ни ноды не открыли хост
res_unres = verify_radar_trigger(
    trig_civit,
    proxies_map=proxies_map,
    providers_payload=providers_payload,
    direct_fn=lambda url: {"status": "fail", "delay_ms": 4000, "http_code": None, "detail": "Таймаут"},
    probe_fn=lambda n, p, u, e: (True, 50) if "cloudflare" in u else (False, None),
    now_wall=1766960300.0,
    now_mono=230.0,
    stage2_limit=3,
)
assert res_unres is not None and res_unres.verdict == "unresolved"

# 9. Интеграция с MonitoringWorker: выключен по умолчанию -> включение -> находка в /tmp -> замок и память
class FakeClient:
    def __init__(self):
        self.config = ControllerConfig(host="127.0.0.1", port=9090)
        self.proxies_calls = 0

    def get_version(self):
        return {"version": "v1.19.34"}

    def get_proxies(self):
        self.proxies_calls += 1
        return {"proxies": proxies_map}

    def get_all_providers(self):
        return providers_payload


with tempfile.TemporaryDirectory() as tmp:
    data_dir = os.path.join(tmp, "data")
    run_dir = os.path.join(tmp, "run")
    os.makedirs(data_dir, exist_ok=True)
    os.makedirs(run_dir, exist_ok=True)

    clk = {"now": 1766961000.0, "mono": 1000.0, "rss": 20 * 1024}
    conns_calls = {"n": 0}

    def _fake_conns():
        conns_calls["n"] += 1
        return {"connections": []}

    fake_client = FakeClient()
    wcfg = WorkerConfig(
        data_dir=data_dir,
        tmp_dir=run_dir,
        provider_names=(),
        poll_interval_s=60.0,
        max_rss_kib=48 * 1024,
    )
    worker = MonitoringWorker(
        fake_client,
        wcfg,
        rss_fn=lambda: clk["rss"],
        now_fn=lambda: clk["now"],
        mono_fn=lambda: clk["mono"],
        radar_direct_fn=lambda url: {"status": "fail", "delay_ms": 4000, "http_code": None, "detail": "Таймаут"},
        radar_probe_fn=lambda n, p, u, e: (True, 65),
        radar_conns_fn=_fake_conns,
        radar_enable_log_stream=False,
        radar_verify_interval_s=0.0,
        radar_min_span_s=4.0,
    )

    # По умолчанию радар выключен: 0 вызовов /connections и /proxies
    st0 = worker.run_once()
    assert st0["radar"]["enabled"] is False
    assert conns_calls["n"] == 0 and fake_client.proxies_calls == 0

    # Включаем радар через radar_prefs.json (как сделает API)
    save_radar_prefs(data_dir, {"enabled": True, "min_failures": 3, "window_s": 180, "ignored": []})
    assert load_radar_prefs(data_dir)["enabled"] is True

    # Подаём 3 сбоя с разносом 6 с
    worker.radar.ingest_signal(RadarSignal("api2.cursor.com", 443, "dial_error", "timeout", 1001.0))
    worker.radar.ingest_signal(RadarSignal("api2.cursor.com", 443, "dial_error", "timeout", 1004.0))
    tr_ok = worker.radar.ingest_signal(RadarSignal("api2.cursor.com", 443, "dial_error", "timeout", 1007.0))
    assert tr_ok is not None

    # При занятом замке speedtest верификация откладывается
    lock_acq = worker.coordinator.acquire("speedtest")
    assert lock_acq.acquired and lock_acq.lease is not None
    clk["mono"] = 1020.0
    worker.run_once()
    assert fake_client.proxies_calls == 0
    worker.coordinator.release(lock_acq.lease.job_id)

    # После освобождения замка воркер верифицирует кандидата и пишет radar_findings.json в /tmp (run_dir)
    clk["mono"] = 1040.0
    clk["now"] = 1766961040.0
    st1 = worker.run_once()
    assert st1["radar"]["enabled"] is True and st1["radar"]["new_count"] == 1
    assert fake_client.proxies_calls == 1
    assert os.path.isfile(os.path.join(run_dir, RADAR_FINDINGS_FILENAME))
    snap_tmp = load_radar_findings(run_dir)
    assert len(snap_tmp["findings"]) == 1 and snap_tmp["findings"][0]["base_domain"] == "cursor.com"
    assert snap_tmp["findings"][0]["verdict"] == "group_ok"
    # Находки не пишутся в data_dir (/opt)
    assert not os.path.exists(os.path.join(data_dir, RADAR_FINDINGS_FILENAME))
    assert os.path.isfile(os.path.join(data_dir, RADAR_PREFS_FILENAME))

    # При превышении RSS радар приостанавливается
    clk["rss"] = 60 * 1024
    clk["mono"] = 1060.0
    worker.run_once()
    assert worker.radar._suspended is True

    worker.radar.stop()

# 10. Регрессия на реальный случай Keenetic:
# 10a. Discord в группе, переключённой в DIRECT (rule=RuleSet, chains=["DIRECT","Discord"]),
# несколько зависших сессий в одном снимке /connections с разными start-временами
discord_snap = {
    "connections": [
        {
            "id": "d-1", "rule": "RuleSet", "rulePayload": "discord@classical",
            "chains": ["DIRECT", "Discord"], "upload": 1791, "download": 0,
            "start": "2025-12-28T22:11:00Z",
            "metadata": {"host": "discord.com", "sniffHost": "discord.com", "destinationPort": "443"},
        },
        {
            "id": "d-2", "rule": "RuleSet", "rulePayload": "discord@classical",
            "chains": ["DIRECT", "Discord"], "upload": 1791, "download": 0,
            "start": "2025-12-28T22:12:00Z",
            "metadata": {"host": "discord.com", "sniffHost": "discord.com", "destinationPort": "443"},
        },
        {
            "id": "d-3", "rule": "RuleSet", "rulePayload": "discord@classical",
            "chains": ["DIRECT", "Discord"], "upload": 1791, "download": 0,
            "start": "2025-12-28T22:13:05Z",
            "metadata": {"host": "discord.com", "sniffHost": "discord.com", "destinationPort": "443"},
        },
        # Параллельный burst из 3 соединений за 0.5 с не должен триггерить
        {
            "id": "b-1", "rule": "Match", "rulePayload": "",
            "chains": ["DIRECT"], "upload": 500, "download": 0,
            "start": "2025-12-28T22:13:10.0Z",
            "metadata": {"host": "burst.example.org", "destinationPort": "443"},
        },
        {
            "id": "b-2", "rule": "Match", "rulePayload": "",
            "chains": ["DIRECT"], "upload": 500, "download": 0,
            "start": "2025-12-28T22:13:10.2Z",
            "metadata": {"host": "burst.example.org", "destinationPort": "443"},
        },
        {
            "id": "b-3", "rule": "Match", "rulePayload": "",
            "chains": ["DIRECT"], "upload": 500, "download": 0,
            "start": "2025-12-28T22:13:10.4Z",
            "metadata": {"host": "burst.example.org", "destinationPort": "443"},
        },
    ]
}
sigs_d = extract_stalled_connections(discord_snap, now_wall=now_wall, now_mono=2000.0, stall_age_s=5.0)
det_d = RadarDetector(min_failures=3, window_s=180.0, min_span_s=4.0)
fired = [det_d.ingest(s) for s in sigs_d]
fired = [x for x in fired if x is not None]
assert len(fired) == 1, fired
assert fired[0].base_domain == "discord.com" and fired[0].source_group == "Discord"

# 10b. dial DIRECT при rule=RuleSet тоже разбирается
rs_line = json.dumps({
    "type": "warning",
    "payload": "[TCP] dial DIRECT (match RuleSet/discord@classical) 192.168.10.5:50000 --> discord.com:443 error: i/o timeout",
})
sig_rs = parse_mihomo_warning_log_line(rs_line, now_mono=50.0)
assert sig_rs is not None and sig_rs.host == "discord.com" and sig_rs.source_group == "discord@classical"

# 10c. WebSocket 101 Switching Protocols для /logs?level=warning (как на реальном Mihomo v1.19.34)
import socket as _sock
ws_srv = _sock.socket(_sock.AF_INET, _sock.SOCK_STREAM)
ws_srv.setsockopt(_sock.SOL_SOCKET, _sock.SO_REUSEADDR, 1)
ws_srv.bind(("127.0.0.1", 0))
ws_srv.listen(1)
ws_port = ws_srv.getsockname()[1]


def _ws_server_once():
    conn, _ = ws_srv.accept()
    try:
        req = conn.recv(4096)
        assert b"Upgrade: websocket" in req
        conn.sendall(
            b"HTTP/1.1 101 Switching Protocols\r\n"
            b"Upgrade: websocket\r\n"
            b"Connection: Upgrade\r\n"
            b"Sec-WebSocket-Accept: dummy\r\n\r\n"
        )
        # Отправляем 1 текстовый фрейм (FIN=1, opcode=1, unmasked)
        msg = rs_line.encode("utf-8")
        if len(msg) < 126:
            frame = bytes([0x81, len(msg)]) + msg
        else:
            frame = bytes([0x81, 126]) + len(msg).to_bytes(2, "big") + msg
        conn.sendall(frame)
        # Close frame
        conn.sendall(b"\x88\x00")
    finally:
        conn.close()


wt = threading.Thread(target=_ws_server_once, daemon=True)
wt.start()
try:
    ws_stop = threading.Event()
    ws_lines = list(iter_warning_log_lines(
        ControllerConfig(host="127.0.0.1", port=ws_port),
        stop_event=ws_stop,
        read_timeout_s=0.5,
    ))
    assert len(ws_lines) == 1 and "discord.com" in ws_lines[0], ws_lines
finally:
    wt.join(timeout=2.0)
    ws_srv.close()

# 11. Этап Б, Порция 2: AutoBypassManager + GET/PUT /providers/rules + интеграция в worker
from monitoring.radar import (
    AUTO_BYPASS_PROVIDER,
    AUTO_BYPASS_RULES_REL,
    AutoBypassManager,
    check_rule_provider_exists,
    load_auto_bypass_state,
    reload_rule_provider,
)

# 11a. HTTP транспорт GET /providers/rules и PUT /providers/rules/mst_auto_bypass
rp_state = {"exists": True, "reloads": 0}


class RuleProviderHandler(http.server.BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def do_GET(self):
        if self.headers.get("Authorization") != f"Bearer {secret}":
            self.send_response(401); self.end_headers(); return
        if self.path == "/providers/rules":
            provs = {AUTO_BYPASS_PROVIDER: {"behavior": "domain"}} if rp_state["exists"] else {}
            body = json.dumps({"providers": provs}).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        else:
            self.send_response(404); self.end_headers()

    def do_PUT(self):
        if self.headers.get("Authorization") != f"Bearer {secret}":
            self.send_response(401); self.end_headers(); return
        if self.path == f"/providers/rules/{AUTO_BYPASS_PROVIDER}":
            rp_state["reloads"] += 1
            self.send_response(204); self.end_headers()
        else:
            self.send_response(404); self.end_headers()


srv_rp = http.server.ThreadingHTTPServer(("127.0.0.1", 0), RuleProviderHandler)
t_rp = threading.Thread(target=srv_rp.serve_forever, daemon=True)
t_rp.start()
try:
    rp_cfg = ControllerConfig(host="127.0.0.1", port=srv_rp.server_address[1], secret=secret)
    assert check_rule_provider_exists(rp_cfg) is True
    assert reload_rule_provider(rp_cfg) is True and rp_state["reloads"] == 1
    rp_state["exists"] = False
    assert check_rule_provider_exists(rp_cfg) is False
    # Нелокальный адрес запрещён
    assert check_rule_provider_exists(ControllerConfig(host="192.168.10.1", port=srv_rp.server_address[1], secret=secret)) is False
    assert reload_rule_provider(ControllerConfig(host="192.168.10.1", port=srv_rp.server_address[1], secret=secret)) is False
finally:
    srv_rp.shutdown()
    srv_rp.server_close()

# 11b. AutoBypassManager: предохранители, TTL, очистка при выключении и при добавлении в config.yaml
with tempfile.TemporaryDirectory() as tmp:
    data_d = os.path.join(tmp, "data")
    mih_d = os.path.join(tmp, "mihomo")
    cfg_y = os.path.join(mih_d, "config.yaml")
    os.makedirs(data_d, exist_ok=True)
    os.makedirs(mih_d, exist_ok=True)
    with open(cfg_y, "w", encoding="utf-8") as fh:
        fh.write("rules:\n  - MATCH,DIRECT\n")

    ab_clk = {"now": 1766970000.0}
    prov_ok = {"ready": False, "reloads": 0}
    rules_file = os.path.join(mih_d, AUTO_BYPASS_RULES_REL)
    mgr = AutoBypassManager(
        ControllerConfig(),
        data_dir=data_d,
        rules_path=rules_file,
        configured=ConfiguredDomainIndex(cfg_y),
        now_fn=lambda: ab_clk["now"],
        check_provider_fn=lambda: prov_ok["ready"],
        reload_provider_fn=lambda: (prov_ok.__setitem__("reloads", prov_ok["reloads"] + 1) or True),
    )

    # Пока провайдер не объявлен в Mihomo -> отказ provider_missing
    ok_a, why_a = mgr.add_domain("cursor.com", "api2.cursor.com", ttl_h=24, delay_ms=68)
    assert ok_a is False and why_a == "provider_missing"

    # Включаем провайдер: .ru и локальные всё равно отклоняются
    prov_ok["ready"] = True
    ok_ru, why_ru = mgr.add_domain("sberbank.ru")
    assert ok_ru is False and why_ru == "excluded:regional_direct"

    # Успешное добавление cursor.com
    ok_c, why_c = mgr.add_domain("cursor.com", "api2.cursor.com", ttl_h=24, delay_ms=68)
    assert ok_c is True and why_c == "added" and prov_ok["reloads"] == 1
    with open(rules_file, "r", encoding="utf-8") as fh:
        txt = fh.read()
    assert "+.cursor.com\n" in txt
    assert len(load_auto_bypass_state(data_d)["entries"]) == 1

    # Проматываем время на 25 часов -> sync удаляет истёкший домен и перезагружает провайдер
    ab_clk["now"] += 25 * 3600
    assert mgr.sync(enabled=True) is True
    assert prov_ok["reloads"] == 2
    assert len(load_auto_bypass_state(data_d)["entries"]) == 0
    with open(rules_file, "r", encoding="utf-8") as fh:
        assert "+.cursor.com" not in fh.read()

    # Добавляем снова и проверяем очистку при выключении автообхода
    ok_c2, _ = mgr.add_domain("vpnstatus.site", ttl_h=6)
    assert ok_c2 is True
    assert mgr.sync(enabled=False) is True
    assert len(load_auto_bypass_state(data_d)["entries"]) == 0

    # 11c. Интеграция с MonitoringWorker: MATCH+group_ok попадает в автообход, а source_group="Discord" - НЕТ
    run_d = os.path.join(tmp, "run")
    os.makedirs(run_d, exist_ok=True)
    save_radar_prefs(data_d, {"enabled": True, "min_failures": 3, "window_s": 180, "ignored": [], "auto_bypass_enabled": True, "auto_bypass_ttl_h": 24})
    os.environ["MIHOMO_DIR"] = mih_d
    os.environ["CONFIG"] = cfg_y
    try:
        w2 = MonitoringWorker(
            FakeClient(),
            WorkerConfig(data_dir=data_d, tmp_dir=run_d, provider_names=(), poll_interval_s=60.0),
            rss_fn=lambda: 20 * 1024,
            now_fn=lambda: ab_clk["now"],
            mono_fn=lambda: ab_clk["now"],
            radar_direct_fn=lambda url: {"status": "fail", "delay_ms": 4000, "http_code": None, "detail": "Таймаут"},
            radar_probe_fn=lambda n, p, u, e: (True, 70),
            radar_conns_fn=lambda: {"connections": []},
            radar_enable_log_stream=False,
            radar_verify_interval_s=0.0,
            radar_min_span_s=4.0,
            radar_check_provider_fn=lambda: True,
            radar_reload_provider_fn=lambda: (prov_ok.__setitem__("reloads", prov_ok["reloads"] + 1) or True),
        )
        # 0) Первый тик воркера при включённом радаре и ПУСТОЙ очереди кандидатов
        # (регрессия дедлока: ab_changed=True при пустой _verify_queue не должен вызывать _save_snapshot под self._lock)
        first_tick_err = []
        t_tick = threading.Thread(target=lambda: (w2.run_once() and None), daemon=True)
        t_tick.start()
        t_tick.join(timeout=2.0)
        assert not t_tick.is_alive(), "Deadlock in RadarRuntime.step() on empty verify_queue when ab_changed=True!"

        # 1) Новый домен из MATCH -> должен попасть в mst-auto-bypass.txt
        for i in range(3):
            w2.radar.ingest_signal(RadarSignal("api2.cursor.com", 443, "dial_error", "timeout", ab_clk["now"] + i * 3.0))
        ab_clk["now"] += 20.0
        st_ab = w2.run_once()
        assert st_ab["radar"]["auto_bypass_active_count"] == 1
        assert "+.cursor.com" in open(rules_file, encoding="utf-8").read()

        # 2) Discord из группы (source_group="Discord") -> в находки попадёт, но в mst-auto-bypass.txt НЕТ
        for i in range(3):
            w2.radar.ingest_signal(RadarSignal("discord.com", 443, "tls_freeze", "0 B", ab_clk["now"] + i * 3.0, conn_id=f"dc-{i}", source_group="Discord"))
        ab_clk["now"] += 20.0
        st_ab2 = w2.run_once()
        assert st_ab2["radar"]["auto_bypass_active_count"] == 1
        assert "+.discord.com" not in open(rules_file, encoding="utf-8").read()

        # 3) Внешнее удаление находки (через API dismiss/clear_all) синхронизируется в память воркера
        # и не воскрешается при следующем _save_snapshot()
        from monitoring.api import dismiss_radar_finding
        sc_d, pl_d = dismiss_radar_finding({"action": "dismiss", "domain": "discord.com"}, data_dir=data_d, runtime_dir=run_d)
        assert sc_d == 200 and pl_d["ok"]
        w2.radar._save_snapshot()
        assert "discord.com" not in [f["base_domain"] for f in load_radar_findings(run_d)["findings"]]
        sc_ca, pl_ca = dismiss_radar_finding({"action": "clear_all"}, data_dir=data_d, runtime_dir=run_d)
        assert sc_ca == 200 and pl_ca["radar"]["findings"] == []
        w2.radar._save_snapshot()
        assert load_radar_findings(run_d)["findings"] == []
        w2.radar.stop()
    finally:
        os.environ.pop("MIHOMO_DIR", None)
        os.environ.pop("CONFIG", None)

# 12. DNS-проверка NXDOMAIN vs NODATA и 24ч хост-кулдаун без влияния на базовый домен
import struct
from monitoring.radar import (
    DEFAULT_NXDOMAIN_COOLDOWN_S,
    DNS_TYPE_A,
    DNS_TYPE_AAAA,
    RadarRuntime,
    _build_dns_query_packet,
    _parse_dns_response_packet,
    _resolve_host_a_aaaa,
    check_host_dns_for_radar,
    save_radar_findings,
)
from monitoring.coordinator import JobCoordinator

# 12a. Сборка и разбор DNS-пакетов (NOERROR+ans / NODATA / NXDOMAIN / SERVFAIL / чужой txid)
q_pkt = _build_dns_query_packet("d9o60d133f2ffc1.yahoo.com", DNS_TYPE_A, 0x1234)
assert q_pkt is not None and len(q_pkt) > 12
assert _parse_dns_response_packet(struct.pack("!HHHHHH", 0x1234, 0x8180, 1, 1, 0, 0), 0x1234) == "resolved"
assert _parse_dns_response_packet(struct.pack("!HHHHHH", 0x1234, 0x8180, 1, 0, 0, 0), 0x1234) == "nodata"
assert _parse_dns_response_packet(struct.pack("!HHHHHH", 0x1234, 0x8183, 1, 0, 0, 0), 0x1234) == "nxdomain"
assert _parse_dns_response_packet(struct.pack("!HHHHHH", 0x1234, 0x8182, 1, 0, 0, 0), 0x1234) == "error"
assert _parse_dns_response_packet(struct.pack("!HHHHHH", 0x9999, 0x8183, 1, 0, 0, 0), 0x1234) is None
assert _parse_dns_response_packet(struct.pack("!HHHHHH", 0x1234, 0x0100, 1, 0, 0, 0), 0x1234) is None

# 12b. Различение NXDOMAIN и пустого ответа (NODATA) для A/AAAA
assert _resolve_host_a_aaaa(lambda h, qt: "resolved" if qt == DNS_TYPE_A else "error", "a.com") == "resolved"
assert _resolve_host_a_aaaa(lambda h, qt: "nodata" if qt == DNS_TYPE_A else "resolved", "v6.com") == "resolved"
assert _resolve_host_a_aaaa(lambda h, qt: "nodata", "empty.com") == "nodata"
assert _resolve_host_a_aaaa(lambda h, qt: "nxdomain" if qt == DNS_TYPE_A else "nodata", "d9o60d133f2ffc1.yahoo.com") == "nxdomain"
assert _resolve_host_a_aaaa(lambda h, qt: "nxdomain", "dead.yahoo.com") == "nxdomain"
assert _resolve_host_a_aaaa(lambda h, qt: "nxdomain" if qt == DNS_TYPE_A else "resolved", "v6only.example") == "resolved"
assert _resolve_host_a_aaaa(lambda h, qt: "nxdomain" if qt == DNS_TYPE_A else "error", "x.com", strict=False) == "nxdomain"
assert _resolve_host_a_aaaa(lambda h, qt: "nxdomain" if qt == DNS_TYPE_A else "error", "x.com", strict=True) == "error"

# 12c. check_host_dns_for_radar: независимый DNS вызывается только при локальном NXDOMAIN
ind_calls = []
r_nodata = check_host_dns_for_radar(
    "nodata.example",
    local_dns_fn=lambda h: "nodata",
    independent_dns_fn=lambda h: (ind_calls.append(h) or "nxdomain"),
)
assert r_nodata["status"] == "nodata" and len(ind_calls) == 0

r_conf = check_host_dns_for_radar(
    "d9o60d133f2ffc1.yahoo.com",
    local_dns_fn=lambda h: "nxdomain",
    independent_dns_fn=lambda h: (ind_calls.append(h) or "nxdomain"),
)
assert r_conf["status"] == "confirmed_nxdomain" and ind_calls == ["d9o60d133f2ffc1.yahoo.com"]

r_isp = check_host_dns_for_radar(
    "blocked.example",
    local_dns_fn=lambda h: "nxdomain",
    independent_dns_fn=lambda h: "resolved",
)
assert r_isp["status"] == "local_nxdomain_blocked"

r_unconf = check_host_dns_for_radar(
    "flaky.example",
    local_dns_fn=lambda h: "nxdomain",
    independent_dns_fn=lambda h: "nodata",
)
assert r_unconf["status"] == "unconfirmed_nxdomain"

# 12d. verify_radar_trigger: confirmed_nxdomain -> 0 прокси-проб; local_nxdomain_blocked / nodata -> перебор идёт
trig_nx = RadarTrigger("yahoo.com", "d9o60d133f2ffc1.yahoo.com", 4, 100.0, 110.0, "dial_error", "no such host")
nx_probe_calls = []
res_nx = verify_radar_trigger(
    trig_nx,
    proxies_map=proxies_map,
    providers_payload=providers_payload,
    direct_fn=lambda url: {"status": "fail", "delay_ms": 15, "http_code": None, "detail": "Name or service not known"},
    dns_check_fn=lambda host: {"status": "confirmed_nxdomain", "local": "nxdomain", "independent": "nxdomain"},
    probe_fn=lambda n, p, u, e: (nx_probe_calls.append(n) or (True, 50)),
    now_wall=1766960400.0,
    now_mono=115.0,
)
assert res_nx is not None and res_nx.verdict == "nxdomain" and res_nx.checked_nodes == 0
assert len(nx_probe_calls) == 0

# Провайдерская блокировка NXDOMAIN -> перебор нод запускается и находит рабочий маршрут
nx_probe_calls.clear()
res_isp = verify_radar_trigger(
    trig_nx,
    proxies_map=proxies_map,
    providers_payload=providers_payload,
    direct_fn=lambda url: {"status": "fail", "delay_ms": 15, "http_code": None, "detail": "Name or service not known"},
    dns_check_fn=lambda host: {"status": "local_nxdomain_blocked", "local": "nxdomain", "independent": "resolved"},
    probe_fn=lambda n, p, u, e: (nx_probe_calls.append(n) or (True, 60)),
    now_wall=1766960400.0,
    now_mono=115.0,
)
assert res_isp is not None and res_isp.verdict == "group_ok" and len(nx_probe_calls) == 1

# NODATA -> не подавляется как NXDOMAIN, перебор нод запускается
nx_probe_calls.clear()
res_nd = verify_radar_trigger(
    trig_nx,
    proxies_map=proxies_map,
    providers_payload=providers_payload,
    direct_fn=lambda url: {"status": "fail", "delay_ms": 15, "http_code": None, "detail": "no address"},
    dns_check_fn=lambda host: {"status": "nodata", "local": "nodata", "independent": None},
    probe_fn=lambda n, p, u, e: (nx_probe_calls.append(n) or (True, 72)),
    now_wall=1766960400.0,
    now_mono=115.0,
)
assert res_nd is not None and res_nd.verdict == "group_ok" and len(nx_probe_calls) == 1

# Если direct_fn получил HTTP-код (451), DNS-проверка не вызывается
dns_called_on_http = []
res_http = verify_radar_trigger(
    trig_nx,
    proxies_map=proxies_map,
    providers_payload=providers_payload,
    direct_fn=lambda url: {"status": "blocked", "delay_ms": 40, "http_code": 451, "detail": "HTTP 451"},
    dns_check_fn=lambda host: (dns_called_on_http.append(host) or {"status": "confirmed_nxdomain"}),
    probe_fn=lambda n, p, u, e: (True, 55),
    now_wall=1766960400.0,
    now_mono=115.0,
)
assert res_http is not None and res_http.verdict == "group_ok" and len(dns_called_on_http) == 0

# 12e. RadarRuntime: подтверждённый NXDOMAIN откладывает только d9o60d133f2ffc1.yahoo.com на 24 ч,
# удаляет старую unresolved-карточку того же хоста и НЕ мешает проверке www.yahoo.com
with tempfile.TemporaryDirectory() as tmp_nx:
    data_nx = os.path.join(tmp_nx, "data")
    run_nx = os.path.join(tmp_nx, "run")
    os.makedirs(data_nx, exist_ok=True)
    os.makedirs(run_nx, exist_ok=True)
    save_radar_prefs(data_nx, {"enabled": True, "min_failures": 3, "window_s": 180, "ignored": []})
    # Подкладываем старую unresolved-карточку именно для d9o60d133f2ffc1.yahoo.com
    save_radar_findings(run_nx, {
        "version": 1,
        "updated_ts": 1000,
        "enabled": True,
        "findings": [{
            "base_domain": "yahoo.com",
            "sample_host": "d9o60d133f2ffc1.yahoo.com",
            "verdict": "unresolved",
            "last_seen_ts": 1000,
        }],
    })
    nx_clk = {"now": 5000.0}
    rt_probes = []
    coord_nx = JobCoordinator(run_nx, now_fn=lambda: nx_clk["now"])
    rt = RadarRuntime(
        ControllerConfig(host="127.0.0.1", port=9090),
        data_dir=data_nx,
        tmp_dir=run_nx,
        coordinator=coord_nx,
        now_fn=lambda: nx_clk["now"],
        mono_fn=lambda: nx_clk["now"],
        conns_fn=lambda: {"connections": []},
        direct_fn=lambda url: {"status": "fail", "delay_ms": 10, "http_code": None, "detail": "DNS error"},
        dns_check_fn=lambda host: (
            {"status": "confirmed_nxdomain", "local": "nxdomain", "independent": "nxdomain"}
            if host == "d9o60d133f2ffc1.yahoo.com"
            else {"status": "resolved", "local": "resolved", "independent": None}
        ),
        probe_fn=lambda n, p, u, e: (rt_probes.append((n, u)) or (True, 65)),
        check_provider_fn=lambda: False,
        enable_log_stream=False,
        verify_interval_s=0.0,
        min_span_s=4.0,
    )
    # 3 сбоя несуществующего поддомена -> confirmed_nxdomain
    for i in range(3):
        rt.ingest_signal(RadarSignal("d9o60d133f2ffc1.yahoo.com", 443, "dial_error", "no such host", nx_clk["now"] + i * 3.0))
    nx_clk["now"] += 10.0
    f1 = rt.step(global_outage=False, load_controller_state_fn=lambda: (proxies_map, providers_payload))
    assert f1 is not None and f1.verdict == "nxdomain"
    assert len(rt_probes) == 0
    # Старая unresolved-карточка удалена, новая не создана
    snap_after_nx = load_radar_findings(run_nx)
    assert snap_after_nx["findings"] == []
    assert rt.detector.is_host_in_cooldown("d9o60d133f2ffc1.yahoo.com", now_mono=nx_clk["now"])

    # Повторные события того же хоста в пределах 24 ч сразу отбрасываются
    for i in range(4):
        tr_again = rt.ingest_signal(RadarSignal("d9o60d133f2ffc1.yahoo.com", 443, "dial_error", "no such host", nx_clk["now"] + 60.0 + i * 3.0))
        assert tr_again is None
    assert rt.detector.stats()["filtered"].get("nxdomain_host", 0) >= 4

    # Другой хост того же базового домена (www.yahoo.com) НЕ заблокирован и проверяется сразу
    for i in range(3):
        rt.ingest_signal(RadarSignal("www.yahoo.com", 443, "dial_error", "i/o timeout", nx_clk["now"] + 120.0 + i * 3.0))
    nx_clk["now"] += 130.0
    f2 = rt.step(global_outage=False, load_controller_state_fn=lambda: (proxies_map, providers_payload))
    assert f2 is not None and f2.verdict == "group_ok" and f2.base_domain == "yahoo.com" and f2.sample_host == "www.yahoo.com"
    assert len(rt_probes) == 1
    assert load_radar_findings(run_nx)["findings"][0]["sample_host"] == "www.yahoo.com"

    # После истечения 24 ч хост-кулдаун снимается
    assert not rt.detector.is_host_in_cooldown("d9o60d133f2ffc1.yahoo.com", now_mono=nx_clk["now"] + DEFAULT_NXDOMAIN_COOLDOWN_S + 1.0)
    rt.stop()

# 13. Разбор и сохранение IP устройства-источника (Этап 2)
from datetime import datetime, timezone
from monitoring.radar import MAX_SOURCE_IPS_PER_FINDING, _normalize_source_ip

assert _normalize_source_ip("192.168.10.50:51234") == "192.168.10.50"
assert _normalize_source_ip("[fd00::10]:51234") == "fd00::10"
assert _normalize_source_ip("0.0.0.0:1234") == ""
assert _normalize_source_ip("not-an-ip:80") == ""

sig_v4 = parse_mihomo_warning_log_line(
    '{"type":"warning","payload":"[TCP] dial DIRECT (match Match/) 192.168.10.50:51234 --> api2.cursor.com:443 error: i/o timeout"}',
    now_mono=100.0,
)
assert sig_v4 is not None and sig_v4.source_ip == "192.168.10.50"

sig_v6 = parse_mihomo_warning_log_line(
    '{"type":"warning","payload":"[TCP] dial DIRECT (match Match/) [fd00::10]:51234 --> api2.cursor.com:443 error: i/o timeout"}',
    now_mono=105.0,
)
assert sig_v6 is not None and sig_v6.source_ip == "fd00::10"

stalled_src = extract_stalled_connections(
    {
        "connections": [
            {
                "id": "conn-src-1",
                "upload": 517,
                "download": 0,
                "start": "2026-12-29T10:00:00Z",
                "chains": ["DIRECT"],
                "metadata": {
                    "host": "api2.cursor.com",
                    "destinationPort": "443",
                    "sourceIP": "192.168.10.12",
                },
            }
        ]
    },
    now_wall=datetime(2026, 12, 29, 10, 0, 20, tzinfo=timezone.utc).timestamp(),
    now_mono=110.0,
)
assert len(stalled_src) == 1 and stalled_src[0].source_ip == "192.168.10.12"

# Сбор уникальных source_ips в порядке от свежего к старому и проброс в RadarFinding
det_src = RadarDetector(min_failures=3, window_s=180.0, min_span_s=4.0, cooldown_s=600.0)
assert det_src.ingest(RadarSignal("api2.cursor.com", 443, "dial_error", "timeout", 10.0, source_ip="192.168.10.50")) is None
assert det_src.ingest(RadarSignal("api2.cursor.com", 443, "dial_error", "timeout", 13.0, source_ip="192.168.10.12")) is None
tr_src = det_src.ingest(RadarSignal("api2.cursor.com", 443, "dial_error", "timeout", 16.0, source_ip="192.168.10.50"))
assert tr_src is not None and tr_src.source_ips == ("192.168.10.50", "192.168.10.12")

res_src = verify_radar_trigger(
    tr_src,
    proxies_map=proxies_map,
    providers_payload=providers_payload,
    direct_fn=lambda url: {"status": "fail", "delay_ms": 100, "http_code": None, "detail": "timeout"},
    dns_check_fn=lambda host: {"status": "resolved", "local": "resolved", "independent": None},
    probe_fn=lambda n, p, u, e: (True, 55),
    now_wall=1766960500.0,
    now_mono=20.0,
)
assert res_src is not None and res_src.to_dict()["source_ips"] == ["192.168.10.50", "192.168.10.12"]

# Проверка лимита MAX_SOURCE_IPS_PER_FINDING
det_lim = RadarDetector(min_failures=7, window_s=180.0, min_span_s=4.0, cooldown_s=600.0)
tr_lim = None
for idx in range(7):
    tr_lim = det_lim.ingest(
        RadarSignal("lim.example", 443, "dial_error", "timeout", 10.0 + idx * 2.0, source_ip=f"192.168.10.{10 + idx}")
    )
assert tr_lim is not None and len(tr_lim.source_ips) == MAX_SOURCE_IPS_PER_FINDING
assert tr_lim.source_ips[0] == "192.168.10.16"

print("PASS test_monitoring_radar")
PY
