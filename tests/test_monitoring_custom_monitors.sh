#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
TEST_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/mst-cmon-test.XXXXXX")
trap 'rm -rf "$TEST_ROOT"' EXIT INT TERM

python3 - "$ROOT" "$TEST_ROOT" <<'PY'
import http.server
import os
import socket
import sys
import threading
import unittest

ROOT = sys.argv[1]
TEST_ROOT = sys.argv[2]
sys.argv = [sys.argv[0]]
sys.path.insert(0, ROOT)

from monitoring.custom_monitors import (
    CustomMonitor,
    CustomMonitorStore,
    run_dns_probe,
    run_http_probe,
    run_ping_probe,
    run_tcp_probe,
    run_tls_probe,
    validate_monitor_spec,
)


class CustomMonitorsTests(unittest.TestCase):
    def test_bulk_import_validation_keeps_old_list_on_error(self):
        store = CustomMonitorStore(os.path.join(TEST_ROOT, "imp"))
        ok1, errs1, list1 = store.import_text(
            "# Исходный список\n"
            "http https://example.com Основной сайт\n"
            "tcp example.com:443 HTTPS порт\n"
            "ping 1.1.1.1 Cloudflare\n"
        )
        self.assertTrue(ok1)
        self.assertEqual(errs1, [])
        self.assertEqual(len(list1), 3)

        # Импорт с ошибкой в строке 2 (запрещённая схема file://) и строке 3 (127.0.0.1)
        ok2, errs2, list2 = store.import_text(
            "http https://example.org OK\n"
            "http file:///etc/passwd Плохо\n"
            "tcp 127.0.0.1:22 Локальный\n"
        )
        self.assertFalse(ok2)
        self.assertEqual([ln for ln, _ in errs2], [2, 3])
        # Старый список полностью сохранён!
        self.assertEqual([m.target for m in list2], ["https://example.com", "example.com:443", "1.1.1.1"])

    def test_http_and_tcp_probes_and_no_silent_proxy_fallback(self):
        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                body = b"hello monitoring world"
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            def log_message(self, fmt, *args):
                pass

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        port = srv.server_address[1]
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            m_http = CustomMonitor("m1", "Local", "http", f"http://127.0.0.1:{port}/", expected_status=200)
            r_http = run_http_probe(m_http)
            self.assertEqual(r_http.status, "ok")
            self.assertEqual(r_http.probe_location, "router_local")

            # Запрос через прокси без proxy_url НЕ подменяется прямым!
            m_proxy = CustomMonitor("m2", "ViaProxy", "http", f"http://127.0.0.1:{port}/", route="proxy:DE-01")
            r_proxy = run_http_probe(m_proxy, proxy_url=None)
            self.assertEqual(r_proxy.status, "unsupported")

            # TCP-проба
            m_tcp = CustomMonitor("m3", "LocalTCP", "tcp", f"127.0.0.1:{port}")
            r_tcp = run_tcp_probe(m_tcp)
            self.assertEqual(r_tcp.status, "ok")
            self.assertEqual(r_tcp.probe_location, "router_local")

            # Ping без утилиты ping честно возвращает unsupported
            m_ping = CustomMonitor("m4", "Ping", "ping", "1.1.1.1")
            r_ping = run_ping_probe(m_ping, which_fn=lambda _b: None)
            self.assertEqual(r_ping.status, "unsupported")
        finally:
            srv.shutdown()
            srv.server_close()

    def test_direct_and_ping_via_proxy_validation(self):
        self.assertIsNotNone(validate_monitor_spec("http", "https://example.com", route="DIRECT", allow_direct=False))
        self.assertIsNone(validate_monitor_spec("http", "https://example.com", route="DIRECT", allow_direct=True))
        self.assertIsNotNone(validate_monitor_spec("ping", "1.1.1.1", route="proxy:DE-01"))

    def test_keyword_size_limit_timeout_dns_and_tls_no_proxy_substitution(self):
        import time

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                if self.path == "/slow":
                    time.sleep(0.4)
                    body = b"slow-ok"
                elif self.path == "/big":
                    body = b"A" * 5000
                else:
                    body = b"status: OPERATIONAL"
                self.send_response(200)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                try:
                    self.wfile.write(body)
                except BrokenPipeError:
                    pass
            def log_message(self, fmt, *args):
                pass

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        port = srv.server_address[1]
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            # Keyword найден / не найден
            m_ok = CustomMonitor("k1", "KW", "keyword", f"http://127.0.0.1:{port}/", keyword="OPERATIONAL")
            self.assertEqual(run_http_probe(m_ok).status, "ok")
            m_miss = CustomMonitor("k2", "KW", "keyword", f"http://127.0.0.1:{port}/", keyword="MISSING")
            self.assertEqual(run_http_probe(m_miss).status, "fail")

            # Превышение лимита размера ответа
            m_big = CustomMonitor("k3", "Big", "keyword", f"http://127.0.0.1:{port}/big", keyword="A")
            self.assertEqual(run_http_probe(m_big, max_bytes=1024).status, "fail")

            # Таймаут
            m_slow = CustomMonitor("k4", "Slow", "keyword", f"http://127.0.0.1:{port}/slow", keyword="slow", timeout_s=0.1)
            self.assertEqual(run_http_probe(m_slow).status, "fail")

            # DNS: успех, отказ и запрет подмены прокси
            m_dns = CustomMonitor("d1", "DNS", "dns", "example.com")
            self.assertEqual(run_dns_probe(m_dns, resolver_fn=lambda h: ["93.184.216.34"]).status, "ok")
            m_dns_px = CustomMonitor("d2", "DNS-px", "dns", "example.com", route="proxy:DE-01")
            self.assertEqual(run_dns_probe(m_dns_px).status, "unsupported")

            # TLS: срок сертификата, отсутствие ssl, запрет подмены прокси
            m_tls = CustomMonitor("t1", "TLS", "tls", "example.com:443")
            r_tls = run_tls_probe(m_tls, cert_fetcher=lambda h, p, t: 45)
            self.assertEqual(r_tls.status, "ok")
            self.assertEqual(r_tls.tls_days_left, 45)
            r_tls_nossl = run_tls_probe(m_tls, ssl_module=False)
            self.assertEqual(r_tls_nossl.status, "unsupported")
            m_tls_px = CustomMonitor("t2", "TLS-px", "tls", "example.com:443", route="proxy:DE-01")
            self.assertEqual(run_tls_probe(m_tls_px).status, "unsupported")
        finally:
            srv.shutdown()
            srv.server_close()


suite = unittest.defaultTestLoader.loadTestsFromTestCase(CustomMonitorsTests)
result = unittest.TextTestRunner(verbosity=2).run(suite)
sys.exit(0 if result.wasSuccessful() else 1)
PY
