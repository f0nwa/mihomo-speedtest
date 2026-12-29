#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
TEST_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/mst-mon-api-test.XXXXXX")
trap 'rm -rf "$TEST_ROOT"' EXIT INT TERM

python3 - "$ROOT" "$TEST_ROOT" <<'PY'
import http.client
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
sys.path.insert(0, os.path.join(ROOT, "web"))
sys.path.insert(0, ROOT)

import stats_auth
import stats_httpd
from monitoring.storage import BlockStore, RawPoint


class MonitoringApiHttpTests(unittest.TestCase):
    def setUp(self):
        self.base = os.path.join(TEST_ROOT, self._testMethodName)
        self.docroot = os.path.join(self.base, "www")
        self.state_dir = os.path.join(self.base, "auth-state")
        self.auth_rt = os.path.join(self.base, "auth-rt")
        self.mon_data = os.path.join(self.base, "mon-data")
        self.mon_rt = os.path.join(self.base, "mon-rt")
        self.mon_env = os.path.join(self.base, "monitoring.env")
        self.init_log = os.path.join(self.base, "init.log")
        self.init_script = os.path.join(self.base, "mock_init.sh")
        for d in (self.docroot, self.state_dir, self.auth_rt, self.mon_data, self.mon_rt):
            os.makedirs(d, exist_ok=True)

        with open(self.init_script, "w", encoding="utf-8") as fh:
            fh.write(
                "#!/bin/sh\n"
                f'echo "$1" >> "{self.init_log}"\n'
                'echo "OK: $1"\n'
            )
        os.chmod(self.init_script, 0o755)

        # Инициализируем авторизацию и создаём сессию
        stats_auth.write_credentials(
            self.state_dir, "admin", "StrongPass123!", iterations=stats_auth.PBKDF2_MIN_ITERATIONS
        )
        self.session = stats_auth.authenticate_and_create_session(
            self.state_dir, self.auth_rt, "admin", "StrongPass123!"
        )

        # Подготавливаем сохранённые данные мониторинга (1 ряд, 2 точки)
        now_s = int(time.time())
        store = BlockStore(os.path.join(self.mon_data, "raw"), tmp_dir=self.mon_rt, min_free_bytes=0)
        store.append(RawPoint(1, now_s - 600, 72, True))
        store.append(RawPoint(1, now_s - 300, 68, True))
        self.assertTrue(store.flush().ok)
        with open(os.path.join(self.mon_data, "series_registry.json"), "w", encoding="utf-8") as fh:
            json.dump({
                "version": 1,
                "next_series_id": 2,
                "series": {
                    "sub_alpha\x00DE-01": {
                        "series_id": 1,
                        "provider_name": "sub_alpha",
                        "provider_kind": "subscription",
                        "node_name": "DE-01",
                        "node_type": "Vless",
                        "generation": 1,
                        "last_seen_ts": now_s - 300,
                        "last_ok": True,
                        "last_delay_ms": 68,
                        "quality": "verified",
                    }
                },
            }, fh)

        # Локальный фейковый Mihomo для проверки, что API-чтения его НЕ дёргают
        self.mihomo_hits = 0
        parent = self

        class MihomoCounter(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                parent.mihomo_hits += 1
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"{}")

            def log_message(self, fmt, *args):
                pass

        self.mihomo_srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), MihomoCounter)
        threading.Thread(target=self.mihomo_srv.serve_forever, daemon=True).start()

        self.orig_env = dict(os.environ)
        os.environ["MONITORING_DATA_DIR"] = self.mon_data
        os.environ["MONITORING_RUNTIME_DIR"] = self.mon_rt
        os.environ["MONITORING_INIT"] = self.init_script
        os.environ["MONITORING_ENV"] = self.mon_env

        handler_cls = stats_httpd.make_handler(
            self.docroot,
            state_dir=self.state_dir,
            runtime_dir=self.auth_rt,
            app_dir=os.path.join(ROOT, "web"),
        )
        self.httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler_cls)
        self.port = self.httpd.server_address[1]
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.mihomo_srv.shutdown()
        self.mihomo_srv.server_close()
        os.environ.clear()
        os.environ.update(self.orig_env)

    def _req(self, method, path, *, auth=True, csrf=False, body=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        headers = {}
        if auth:
            headers["Cookie"] = f"mst_session={self.session['id']}"
        if csrf:
            headers["X-CSRF-Token"] = self.session["csrf"]
        raw = None
        if body is not None:
            raw = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
            headers["Content-Length"] = str(len(raw))
        try:
            conn.request(method, path, body=raw, headers=headers)
            resp = conn.getresponse()
            data = json.loads(resp.read().decode("utf-8"))
            return resp.status, data
        finally:
            conn.close()

    def test_auth_and_csrf_protection(self):
        st, _ = self._req("GET", "/api/v1/monitoring/status", auth=False)
        self.assertEqual(st, 401)
        st, _ = self._req("GET", "/api/v1/monitoring/nodes", auth=False)
        self.assertEqual(st, 401)
        st, _ = self._req("POST", "/api/v1/monitoring/control", auth=True, csrf=False, body={"action": "start"})
        self.assertEqual(st, 403)

    def test_snapshot_age_is_independent_of_heartbeat_and_memory_guard(self):
        now = time.time()
        with open(os.path.join(self.mon_rt, "worker.pid"), "w") as fh:
            fh.write(str(os.getpid()))
        with open(os.path.join(self.mon_rt, "heartbeat.json"), "w") as fh:
            json.dump(dict(running=True, stale=True, last_poll_ts=now, last_success_ts=now-1680,
                           data_age_s=1620, memory_guard_active=True,
                           memory_consecutive_skips=28, skipped_ticks=49), fh)
        for endpoint in ("status", "summary"):
            code, result = self._req("GET", "/api/v1/monitoring/" + endpoint)
            self.assertEqual(code, 200)
            status = result["status"] if endpoint == "summary" else result
            self.assertAlmostEqual(status["data_age_s"], 1680, delta=5)
            self.assertLess(status["heartbeat_age_s"], 5)
            self.assertTrue(status["memory_guard_active"])
            self.assertEqual(status["memory_consecutive_skips"], 28)

    def test_stopped_worker_still_serves_status_and_saved_history(self):
        st, status = self._req("GET", "/api/v1/monitoring/status")
        self.assertEqual(st, 200)
        self.assertEqual(status["api_version"], 1)
        self.assertFalse(status["running"])
        self.assertFalse(status["worker_available"])
        self.assertEqual(status["state"], "stopped")
        self.assertIsNone(status["data_age_s"])
        self.assertEqual(status["series_count"], 1)

        st, nodes = self._req("GET", "/api/v1/monitoring/nodes")
        self.assertEqual(st, 200)
        self.assertEqual(nodes["count"], 1)
        self.assertEqual(nodes["nodes"][0]["node_name"], "DE-01")

        st, hist = self._req("GET", "/api/v1/monitoring/history?series_id=1&period=24h")
        self.assertEqual(st, 200)
        self.assertEqual(hist["count"], 2)
        self.assertEqual(hist["source_level"], "raw")

    def test_local_process_control_start_pause_resume_stop(self):
        st, res = self._req("POST", "/api/v1/monitoring/control", csrf=True, body={"action": "start"})
        self.assertEqual(st, 200)
        self.assertTrue(res["ok"])
        self.assertTrue(res["status"]["enabled"])

        st, res = self._req("POST", "/api/v1/monitoring/control", csrf=True, body={"action": "pause"})
        self.assertEqual(st, 200)
        self.assertTrue(os.path.exists(os.path.join(self.mon_rt, "control.json")))

        st, res = self._req("POST", "/api/v1/monitoring/control", csrf=True, body={"action": "stop"})
        self.assertEqual(st, 200)
        self.assertFalse(res["status"]["enabled"])

        with open(self.init_log, "r", encoding="utf-8") as fh:
            actions = [line.strip() for line in fh if line.strip()]
        self.assertEqual(actions, ["start", "stop"])

        # Если worker.pid указывает на живой процесс, но heartbeat остался от старого/остановленного
        # процесса (running=false), повторный start должен вызвать restart вместо холостого start.
        with open(os.path.join(self.mon_rt, "worker.pid"), "w", encoding="utf-8") as fh:
            fh.write(str(os.getpid()))
        with open(os.path.join(self.mon_rt, "heartbeat.json"), "w", encoding="utf-8") as fh:
            json.dump({"pid": 999999, "running": False}, fh)
        st, res = self._req("POST", "/api/v1/monitoring/control", csrf=True, body={"action": "start"})
        self.assertEqual(st, 200)
        self.assertTrue(res["ok"])
        with open(self.init_log, "r", encoding="utf-8") as fh:
            actions2 = [line.strip() for line in fh if line.strip()]
        self.assertEqual(actions2, ["start", "stop", "restart"])

    def test_ten_concurrent_tabs_make_zero_mihomo_calls(self):
        errors = []

        def tab_worker():
            try:
                for path in (
                    "/api/v1/monitoring/status",
                    "/api/v1/monitoring/nodes",
                    "/api/v1/monitoring/history?series_id=1&period=24h",
                ):
                    st, _ = self._req("GET", path)
                    if st != 200:
                        errors.append((path, st))
            except Exception as exc:
                errors.append(exc)

        threads = [threading.Thread(target=tab_worker) for _ in range(10)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()

        self.assertEqual(errors, [])
        self.assertEqual(self.mihomo_hits, 0)

    def test_radar_api_crud_csrf_and_summary(self):
        # Без авторизации -> 401
        st, _ = self._req("GET", "/api/v1/monitoring/radar", auth=False)
        self.assertEqual(st, 401)
        # POST без CSRF -> 403
        st, _ = self._req("POST", "/api/v1/monitoring/radar/config", csrf=False, body={"enabled": True})
        self.assertEqual(st, 403)

        # Начальное состояние: выключен, 0 находок
        st, r0 = self._req("GET", "/api/v1/monitoring/radar")
        self.assertEqual(st, 200)
        self.assertFalse(r0["enabled"])
        self.assertEqual(r0["new_count"], 0)
        self.assertEqual(r0["findings"], [])

        # Кладём 3 находки в RAM-файл radar_findings.json
        findings_path = os.path.join(self.mon_rt, "radar_findings.json")
        with open(findings_path, "w", encoding="utf-8") as fh:
            json.dump({
                "version": 1,
                "updated_ts": 1766962000,
                "enabled": True,
                "stream_active": True,
                "queue_size": 0,
                "new_count": 2,
                "findings": [
                    {"base_domain": "cursor.com", "sample_host": "api2.cursor.com", "verdict": "group_ok", "delay_ms": 68, "last_seen_ts": 1766962000},
                    {"base_domain": "civitai.com", "sample_host": "civitai.com", "verdict": "node_ok", "best_node": "DE-01", "delay_ms": 64, "last_seen_ts": 1766961900},
                    {"base_domain": "dead.org", "sample_host": "dead.org", "verdict": "unresolved", "last_seen_ts": 1766961800},
                ],
            }, fh)

        # Включаем радар и меняем порог
        st, cfg_res = self._req(
            "POST",
            "/api/v1/monitoring/radar/config",
            csrf=True,
            body={"enabled": True, "min_failures": 4, "window_s": 240},
        )
        self.assertEqual(st, 200)
        self.assertTrue(cfg_res["ok"])
        self.assertTrue(cfg_res["radar"]["enabled"])
        self.assertEqual(cfg_res["radar"]["min_failures"], 4)
        self.assertEqual(cfg_res["radar"]["window_s"], 240)
        self.assertEqual(cfg_res["radar"]["new_count"], 2)

        # Сводка /summary содержит radar_new_count и radar_new_domains
        st, summ = self._req("GET", "/api/v1/monitoring/summary")
        self.assertEqual(st, 200)
        self.assertTrue(summ["radar_enabled"])
        self.assertEqual(summ["radar_new_count"], 2)
        self.assertEqual(summ["radar_new_domains"], ["cursor.com", "civitai.com"])

        # Перепроверка создаёт radar_recheck.json в runtime_dir
        st, rc = self._req("POST", "/api/v1/monitoring/radar/recheck", csrf=True, body={"sample_host": "api2.cursor.com"})
        self.assertEqual(st, 200)
        self.assertEqual(rc["queued"]["base_domain"], "cursor.com")
        self.assertTrue(os.path.isfile(os.path.join(self.mon_rt, "radar_recheck.json")))

        # Игнорирование civitai.com
        st, ig = self._req("POST", "/api/v1/monitoring/radar/dismiss", csrf=True, body={"action": "ignore", "domain": "civitai.com"})
        self.assertEqual(st, 200)
        self.assertIn("civitai.com", ig["radar"]["ignored"])
        self.assertEqual(ig["radar"]["new_count"], 1)

        # Возврат из игнора
        st, unig = self._req("POST", "/api/v1/monitoring/radar/dismiss", csrf=True, body={"action": "unignore", "domain": "civitai.com"})
        self.assertEqual(st, 200)
        self.assertNotIn("civitai.com", unig["radar"]["ignored"])

        # Очистка unresolved (dead.org уходит, cursor.com остаётся)
        st, cl = self._req("POST", "/api/v1/monitoring/radar/dismiss", csrf=True, body={"action": "clear"})
        self.assertEqual(st, 200)
        self.assertEqual([f["base_domain"] for f in cl["radar"]["findings"]], ["cursor.com"])

        # Валидация плохих запросов
        st, _ = self._req("POST", "/api/v1/monitoring/radar/config", csrf=True, body={"min_failures": 99})
        self.assertEqual(st, 400)
        st, _ = self._req("POST", "/api/v1/monitoring/radar/dismiss", csrf=True, body={"action": "bad"})
        self.assertEqual(st, 400)
        st, _ = self._req("POST", "/api/v1/monitoring/radar/recheck", csrf=True, body={"domain": "127.0.0.1"})
        self.assertEqual(st, 400)
        self.assertEqual(self.mihomo_hits, 0)

    def test_radar_auto_bypass_api_and_csrf(self):
        # POST /radar/auto-bypass без CSRF -> 403
        st, _ = self._req("POST", "/api/v1/monitoring/radar/auto-bypass", csrf=False, body={"action": "clear"})
        self.assertEqual(st, 403)

        # GET /radar возвращает блок auto_bypass без обращений к Mihomo
        st, r0 = self._req("GET", "/api/v1/monitoring/radar")
        self.assertEqual(st, 200)
        ab0 = r0["auto_bypass"]
        self.assertFalse(ab0["enabled"])
        self.assertEqual(ab0["ttl_h"], 24)
        self.assertEqual(ab0["active_count"], 0)
        self.assertEqual(ab0["max_entries"], 50)
        self.assertEqual(self.mihomo_hits, 0)

        # Сохранение auto_bypass_enabled + auto_bypass_ttl_h=72 и валидация плохих значений
        st, _ = self._req("POST", "/api/v1/monitoring/radar/config", csrf=True, body={"auto_bypass_ttl_h": 12})
        self.assertEqual(st, 400)
        st, _ = self._req("POST", "/api/v1/monitoring/radar/config", csrf=True, body={"auto_bypass_enabled": "yes"})
        self.assertEqual(st, 400)
        st, cfg = self._req("POST", "/api/v1/monitoring/radar/config", csrf=True, body={
            "enabled": True, "auto_bypass_enabled": True, "auto_bypass_ttl_h": 72
        })
        self.assertEqual(st, 200)
        self.assertTrue(cfg["radar"]["auto_bypass"]["enabled"])
        self.assertEqual(cfg["radar"]["auto_bypass"]["ttl_h"], 72)

        # Кладём 2 активных правила в radar_auto_bypass.json и проверяем GET /radar и /summary
        now_s = int(time.time())
        ab_state_path = os.path.join(self.mon_data, "radar_auto_bypass.json")
        with open(ab_state_path, "w", encoding="utf-8") as fh:
            json.dump({
                "version": 1,
                "entries": [
                    {"base_domain": "cursor.com", "sample_host": "api2.cursor.com", "added_ts": now_s - 60, "expires_ts": now_s + 3600, "delay_ms": 68, "group": "Заблок. сервисы"},
                    {"base_domain": "vpnstatus.site", "sample_host": "vpnstatus.site", "added_ts": now_s - 120, "expires_ts": now_s + 7200, "delay_ms": 74, "group": "Заблок. сервисы"},
                ],
            }, fh)

        st, r1 = self._req("GET", "/api/v1/monitoring/radar")
        self.assertEqual(st, 200)
        self.assertEqual(r1["auto_bypass"]["active_count"], 2)
        self.assertGreater(r1["auto_bypass"]["entries"][0]["remaining_s"], 0)
        st, summ = self._req("GET", "/api/v1/monitoring/summary")
        self.assertEqual(st, 200)
        self.assertEqual(summ["radar_auto_bypass_count"], 2)
        self.assertEqual(self.mihomo_hits, 0)

        # Удаление одного домена через POST /radar/auto-bypass (action=remove)
        st, rm = self._req("POST", "/api/v1/monitoring/radar/auto-bypass", csrf=True, body={"action": "remove", "domain": "cursor.com"})
        self.assertEqual(st, 200)
        self.assertEqual(rm["radar"]["auto_bypass"]["active_count"], 1)

        # Очистка всех правил (action=clear) и валидация плохого action
        st, cl = self._req("POST", "/api/v1/monitoring/radar/auto-bypass", csrf=True, body={"action": "clear"})
        self.assertEqual(st, 200)
        self.assertEqual(cl["radar"]["auto_bypass"]["active_count"], 0)
        st, _ = self._req("POST", "/api/v1/monitoring/radar/auto-bypass", csrf=True, body={"action": "unknown"})
        self.assertEqual(st, 400)

    def test_group_options_http_endpoint(self):
        # Без авторизации -> 401
        st, _ = self._req("GET", "/api/v1/monitoring/group-options?group=AI", auth=False)
        self.assertEqual(st, 401)
        # Без параметра group -> 400 (проверяет разбор query в stats_httpd.py)
        st, body = self._req("GET", "/api/v1/monitoring/group-options")
        self.assertEqual(st, 400)
        self.assertEqual(body.get("error"), "group_required")
        # С параметром group и фейковым контроллером Mihomo (из setUp) -> 409 group_not_found
        mihomo_port = self.mihomo_srv.server_address[1]
        cfg_path = os.path.join(self.base, "config.yaml")
        with open(cfg_path, "w", encoding="utf-8") as fh:
            fh.write(f"external-controller: 127.0.0.1:{mihomo_port}\n")
        os.environ["CONFIG"] = cfg_path
        os.environ["MIHOMO_DIR"] = self.base
        st, body = self._req("GET", "/api/v1/monitoring/group-options?group=AI")
        self.assertEqual(st, 409)
        self.assertEqual(body.get("reason"), "group_not_found")

    def test_check_direct_setting_endpoint(self):
        st, cfg = self._req("GET", "/api/v1/monitoring/settings")
        self.assertEqual(st, 200)
        self.assertFalse(cfg.get("check_direct"))

        st, upd = self._req("POST", "/api/v1/monitoring/settings", csrf=True, body={"check_direct": True})
        self.assertEqual(st, 200)
        self.assertTrue(upd.get("ok"))
        self.assertTrue(upd.get("check_direct"))

        st, cfg2 = self._req("GET", "/api/v1/monitoring/settings")
        self.assertEqual(st, 200)
        self.assertTrue(cfg2.get("check_direct"))

        st, upd2 = self._req("POST", "/api/v1/monitoring/settings", csrf=True, body={"check_direct": False})
        self.assertEqual(st, 200)
        self.assertFalse(upd2.get("check_direct"))


suite = unittest.defaultTestLoader.loadTestsFromTestCase(MonitoringApiHttpTests)
result = unittest.TextTestRunner(verbosity=2).run(suite)
sys.exit(0 if result.wasSuccessful() else 1)
PY
