#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
TEST_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/mst-client-test.XXXXXX")
trap 'rm -rf "$TEST_ROOT"' EXIT INT TERM

python3 - "$ROOT" "$TEST_ROOT" <<'PY'
import http.server
import json
import os
import sys
import threading
import time
import unittest

ROOT = sys.argv[1]
TEST_ROOT = sys.argv[2]
sys.argv = [sys.argv[0]]
sys.path.insert(0, ROOT)

from monitoring.mihomo_client import (
    ControllerConfig,
    ControllerPolicyError,
    ControllerUnavailableError,
    MihomoClient,
    ResponseTooLargeError,
    load_controller_config,
)


SECRET_TOKEN = "super-secret-token-do-not-leak-98765"


class FakeMihomoServer:
    def __init__(self):
        self.requests = []
        self.in_flight = 0
        self.max_in_flight = 0
        self.lock = threading.Lock()
        self.delay_s = 0.0
        self.large_body = False
        self.bad_json = False
        self.force_status = None

        parent = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def _handle(self, method):
                with parent.lock:
                    parent.requests.append((method, self.path, self.headers.get("Authorization")))
                    parent.in_flight += 1
                    if parent.in_flight > parent.max_in_flight:
                        parent.max_in_flight = parent.in_flight
                try:
                    if parent.delay_s > 0:
                        time.sleep(parent.delay_s)

                    if parent.force_status is not None:
                        self.send_response(parent.force_status)
                        self.end_headers()
                        return

                    if self.headers.get("Authorization") != f"Bearer {SECRET_TOKEN}":
                        self.send_response(401)
                        self.end_headers()
                        return

                    if parent.large_body:
                        payload = b'{"pad":"' + (b"x" * 20000) + b'"}'
                    elif parent.bad_json:
                        payload = b"{not-valid-json"
                    elif self.path == "/version":
                        payload = json.dumps({"version": "v1.19.34"}).encode("utf-8")
                    elif self.path == "/providers/proxies/sub_alpha":
                        payload = json.dumps({
                            "name": "sub_alpha",
                            "vehicleType": "HTTP",
                            "proxies": [],
                        }).encode("utf-8")
                    elif self.path == "/proxies":
                        payload = json.dumps({"proxies": {}}).encode("utf-8")
                    else:
                        self.send_response(404)
                        self.end_headers()
                        return

                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)
                finally:
                    with parent.lock:
                        parent.in_flight -= 1

            def do_GET(self):
                self._handle("GET")

            def do_PUT(self):
                self._handle("PUT")

            def log_message(self, fmt, *args):
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class MihomoClientTests(unittest.TestCase):
    def setUp(self):
        self.fake = FakeMihomoServer()
        self.cfg = ControllerConfig(host="127.0.0.1", port=self.fake.port, secret=SECRET_TOKEN)
        self.client = MihomoClient(self.cfg, timeout_s=1.0, max_response_bytes=8192, max_concurrency=1)

    def tearDown(self):
        self.fake.close()

    def test_load_controller_config_parses_address_secret_and_providers(self):
        cfg_path = os.path.join(TEST_ROOT, "config.yaml")
        with open(cfg_path, "w", encoding="utf-8") as fh:
            fh.write(
                "external-controller: 0.0.0.0:9091\n"
                f'secret: "{SECRET_TOKEN}"\n'
                "proxy-providers:\n"
                "  sub_alpha:\n"
                "    type: http\n"
                "  sub_beta:\n"
                "    type: http\n"
                "  fast:\n"
                "    type: file\n"
                "proxies:\n"
                "  - name: WG1\n"
            )
        parsed = load_controller_config(cfg_path)
        self.assertEqual(parsed.host, "127.0.0.1")
        self.assertEqual(parsed.port, 9091)
        self.assertEqual(parsed.secret, SECRET_TOKEN)
        self.assertEqual(parsed.provider_names, ("sub_alpha", "sub_beta", "fast"))
        # Секрет не попадает в repr()
        self.assertNotIn(SECRET_TOKEN, repr(parsed))
        self.assertNotIn(SECRET_TOKEN, repr(self.client))

    def test_passive_gets_succeed_and_never_send_delay_put_or_sub_update(self):
        v = self.client.get_version()
        self.assertEqual(v["version"], "v1.19.34")
        p = self.client.get_provider("sub_alpha")
        self.assertEqual(p["name"], "sub_alpha")
        px = self.client.get_proxies()
        self.assertIn("proxies", px)

        # Запрещённые пути и методы отклоняются до отправки запроса
        with self.assertRaises(ControllerPolicyError):
            self.client._request_json("PUT", "/providers/proxies/sub_alpha")
        with self.assertRaises(ControllerPolicyError):
            self.client._request_json("GET", "/proxies/Node-A/delay")
        with self.assertRaises(ControllerPolicyError):
            self.client._request_json("GET", "/providers/proxies/sub_alpha/healthcheck")
        with self.assertRaises(ControllerPolicyError):
            MihomoClient(ControllerConfig(host="192.168.10.1", port=9090))

        # На стенде были ТОЛЬКО разрешённые GET без delay/PUT/healthcheck
        self.assertEqual(len(self.fake.requests), 3)
        for method, path, _auth in self.fake.requests:
            self.assertEqual(method, "GET")
            self.assertNotIn("delay", path.lower())
            self.assertNotIn("healthcheck", path.lower())

    def test_size_timeout_and_concurrency_limits(self):
        # 1. Лимит размера
        self.fake.large_body = True
        with self.assertRaises(ResponseTooLargeError):
            self.client.get_provider("sub_alpha")
        self.fake.large_body = False

        # 2. Лимит времени
        self.fake.delay_s = 0.35
        fast_timeout_client = MihomoClient(self.cfg, timeout_s=0.1, max_concurrency=1)
        with self.assertRaises(ControllerUnavailableError) as ctx:
            fast_timeout_client.get_version()
        self.assertNotIn(SECRET_TOKEN, str(ctx.exception))

        # Дожидаемся завершения отвалившегося по таймауту обработчика на стенде
        for _ in range(50):
            if self.fake.in_flight == 0:
                break
            time.sleep(0.02)

        # 3. Лимит параллельности (max_concurrency=1)
        self.fake.delay_s = 0.08
        self.fake.max_in_flight = 0
        errs = []

        def worker():
            try:
                self.client.get_version()
            except Exception as e:
                errs.append(e)

        threads = [threading.Thread(target=worker) for _ in range(4)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        self.assertEqual(errs, [])
        self.assertEqual(self.fake.max_in_flight, 1)

    def test_unavailable_api_and_bad_json_do_not_leak_secret(self):
        # HTTP 500
        self.fake.force_status = 500
        with self.assertRaises(ControllerUnavailableError) as c1:
            self.client.get_version()
        self.assertNotIn(SECRET_TOKEN, str(c1.exception))
        self.fake.force_status = None

        # Битый JSON
        self.fake.bad_json = True
        with self.assertRaises(ControllerUnavailableError) as c2:
            self.client.get_version()
        self.assertNotIn(SECRET_TOKEN, str(c2.exception))
        self.fake.bad_json = False

        # Недоступный порт
        dead_client = MihomoClient(
            ControllerConfig(host="127.0.0.1", port=1, secret=SECRET_TOKEN),
            timeout_s=0.3,
        )
        with self.assertRaises(ControllerUnavailableError) as c3:
            dead_client.get_version()
        self.assertNotIn(SECRET_TOKEN, str(c3.exception))


suite = unittest.defaultTestLoader.loadTestsFromTestCase(MihomoClientTests)
result = unittest.TextTestRunner(verbosity=2).run(suite)
sys.exit(0 if result.wasSuccessful() else 1)
PY
