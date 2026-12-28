#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
TEST_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/mst-worker-test.XXXXXX")
trap 'rm -rf "$TEST_ROOT"' EXIT INT TERM

python3 - "$ROOT" "$TEST_ROOT" <<'PY'
import http.server
import json
import os
import subprocess
import sys
import threading
import time
import unittest

ROOT = sys.argv[1]
TEST_ROOT = sys.argv[2]
sys.argv = [sys.argv[0]]
sys.path.insert(0, ROOT)

from monitoring.mihomo_client import ControllerConfig, MihomoClient
from monitoring.worker import (
    AlreadyRunningError,
    MonitoringWorker,
    SingleInstanceLock,
    WorkerConfig,
)


class FakeController:
    def __init__(self):
        self.available = True
        self.tick = 0
        self.lock = threading.Lock()
        parent = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                with parent.lock:
                    avail = parent.available
                    tick = parent.tick
                if not avail:
                    self.send_response(503)
                    self.end_headers()
                    return
                if self.path == "/version":
                    body = json.dumps({"version": "v1.19.34"}).encode("utf-8")
                elif self.path == "/proxies":
                    body = json.dumps({
                        "proxies": {
                            "AI": {"type": "Selector", "now": "FastPool"},
                            "Discord": {"type": "Selector", "now": "DIRECT"},
                            "FastPool": {"type": "URLTest", "now": "Node-1"},
                            "Node-1": {"type": "Vless"},
                        }
                    }).encode("utf-8")
                elif self.path.startswith("/proxies/Node-1/delay?"):
                    if "claude.ai" in self.path:
                        self.send_response(504)
                        self.end_headers()
                        return
                    body = json.dumps({"delay": 120}).encode("utf-8")
                elif self.path == "/providers/proxies/sub_a":
                    # Каждые тики выдаём новые отметки времени
                    base_sec = 1766793600 + tick * 60
                    t_str = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(base_sec))
                    body = json.dumps({
                        "name": "sub_a",
                        "type": "Proxy",
                        "vehicleType": "HTTP",
                        "testUrl": "https://www.gstatic.com/generate_204",
                        "updatedAt": "2026-12-27T00:00:00Z",
                        "proxies": [
                            {
                                "id": "id-node-1",
                                "name": "Node-1",
                                "type": "Vless",
                                "alive": True,
                                "history": [{"time": t_str, "delay": 55 + (tick % 40)}],
                                "extra": {
                                    "https://www.gstatic.com/generate_204": {
                                        "alive": True,
                                        "history": [{"time": t_str, "delay": 55 + (tick % 40)}],
                                    }
                                },
                            }
                        ],
                    }).encode("utf-8")
                else:
                    self.send_response(404)
                    self.end_headers()
                    return
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, fmt, *args):
                pass

        self.srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.srv.server_address[1]
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    def close(self):
        self.srv.shutdown()
        self.srv.server_close()


class MonitoringWorkerTests(unittest.TestCase):
    def setUp(self):
        self.fake = FakeController()
        self.client = MihomoClient(ControllerConfig(host="127.0.0.1", port=self.fake.port))

    def tearDown(self):
        self.fake.close()

    def _cfg(self, name, **kwargs):
        base = os.path.join(TEST_ROOT, name)
        params = dict(
            data_dir=os.path.join(base, "data"),
            tmp_dir=os.path.join(base, "tmp"),
            provider_names=("sub_a",),
            poll_interval_s=0.05,
            flush_interval_s=300.0,
            freshness_s=10.0,
            min_free_bytes=0,
        )
        params.update(kwargs)
        return WorkerConfig(**params)

    def test_two_simultaneous_instances_second_is_rejected(self):
        lock_path = os.path.join(TEST_ROOT, "single", "worker.lock")
        lock1 = SingleInstanceLock(lock_path)
        lock1.acquire()
        try:
            # Проверяем отказ из отдельного дочернего процесса (реальный flock!)
            code = (
                "import sys\n"
                f"sys.path.insert(0, {ROOT!r})\n"
                "from monitoring.worker import SingleInstanceLock, AlreadyRunningError\n"
                f"l = SingleInstanceLock({lock_path!r})\n"
                "try:\n"
                "  l.acquire()\n"
                "  sys.exit(0)\n"
                "except AlreadyRunningError:\n"
                "  sys.exit(42)\n"
            )
            proc = subprocess.run([sys.executable, "-B", "-c", code], check=False)
            self.assertEqual(proc.returncode, 42)
        finally:
            lock1.release()

        # После освобождения повторный захват проходит
        lock2 = SingleInstanceLock(lock_path)
        lock2.acquire()
        lock2.release()

    def test_api_unavailability_freshness_pause_and_clean_stop(self):
        clock = [1000.0]
        cfg = self._cfg("avail", freshness_s=120.0)
        worker = MonitoringWorker(
            self.client, cfg, now_fn=lambda: clock[0], mono_fn=lambda: clock[0]
        )

        # 1. API недоступен -> воркер не падает, stale=True
        self.fake.available = False
        st1 = worker.run_once()
        self.assertFalse(st1["api_available"])
        self.assertEqual(st1["api_error_count"], 1)
        self.assertTrue(st1["stale"])

        # 2. API восстановился -> собрана 1 точка, stale=False
        self.fake.available = True
        clock[0] = 1060.0
        st2 = worker.run_once()
        self.assertTrue(st2["api_available"])
        self.assertEqual(st2["points_collected"], 1)
        self.assertFalse(st2["stale"])

        # 3. Пауза -> не опрашивает API, но после истечения freshness_s -> stale=True
        worker.pause("user_pause")
        clock[0] = 1300.0
        self.fake.tick = 1
        st3 = worker.run_once()
        self.assertTrue(st3["paused"])
        self.assertEqual(st3["points_collected"], 1)
        self.assertTrue(st3["stale"])

        # 4. Возобновление + запуск в цикле и остановка с финальным flush
        worker.resume()
        clock[0] = 1360.0
        t = threading.Thread(target=worker.run_loop, kwargs={"max_ticks": 2})
        t.start()
        t.join(timeout=5)
        self.assertFalse(t.is_alive())
        self.assertEqual(worker.raw_store.status()["buffer_points"], 0)
        self.assertGreaterEqual(worker.raw_store.status()["blocks_count"], 1)
        self.assertTrue(os.path.exists(worker.heartbeat_path))

    def test_memory_guard_and_bounded_memory_over_long_run(self):
        rss_val = [20 * 1024]
        cfg = self._cfg(
            "longrun",
            max_rss_kib=32 * 1024,
            max_seen_keys=50,
            max_buffer_points=40,
            log_maxlen=30,
        )
        worker = MonitoringWorker(self.client, cfg, rss_fn=lambda: rss_val[0])

        # Длительный прогон: 250 тиков с уникальными точками
        for i in range(250):
            self.fake.tick = i
            worker.run_once()

        st = worker.status()
        self.assertEqual(st["polls_total"], 250)
        self.assertEqual(st["queue_size"], 0)
        self.assertLessEqual(st["seen_keys"], 50)
        self.assertLessEqual(st["storage"]["buffer_points"], 40)
        self.assertLessEqual(len(worker.recent_logs()), 30)

        # Имитация превышения RSS-лимита -> срабатывает защита памяти и flush
        rss_val[0] = 64 * 1024
        st_guard = worker.run_once()
        self.assertTrue(st_guard["memory_guard_active"])
        self.assertEqual(st_guard["memory_throttled_count"], 1)
        self.assertEqual(st_guard["skipped_ticks"], 1)
        self.assertEqual(st_guard["storage"]["buffer_points"], 0)

    def test_missed_ticks_are_skipped_not_queued(self):
        # Моделируем скачок монотонного времени (пропущено 5 интервалов по 10 с)
        mono = [100.0]
        calls = [0]

        def step_mono():
            return mono[0]

        cfg = self._cfg("skip", poll_interval_s=10.0)
        worker = MonitoringWorker(self.client, cfg, mono_fn=step_mono)
        orig_run_once = worker.run_once

        def wrapped_run_once():
            calls[0] += 1
            if calls[0] == 1:
                mono[0] += 55.0  # имитация задержки на 5.5 интервалов
            return orig_run_once()

        worker.run_once = wrapped_run_once
        worker.run_loop(max_ticks=2)
        self.assertEqual(calls[0], 2)
        self.assertGreaterEqual(worker.status()["skipped_ticks"], 4)
        self.assertEqual(worker.status()["queue_size"], 0)

    def test_worker_checks_proxied_services_and_records_incidents(self):
        tsv_path = os.path.join(TEST_ROOT, "services.tsv")
        with open(tsv_path, "w", encoding="utf-8") as fh:
            fh.write(
                "svc\tai\tAI\tplatforms\n"
                "check\tai\thttps://chatgpt.com\n"
                "check\tai\thttps://claude.ai\n"
                "svc\tdiscord\tDiscord\tsocial\n"
                "check\tdiscord\thttps://discord.com\n"
            )

        now_v = [1766793600.0]
        mono_v = [100.0]

        cfg = self._cfg(
            "svc_inc",
            services_tsv_path=tsv_path,
            service_check_interval_s=60.0,
        )
        # Используем штатный probe_proxy_delay (без подмены service_probe_fn)
        worker = MonitoringWorker(
            self.client,
            cfg,
            now_fn=lambda: now_v[0],
            mono_fn=lambda: mono_v[0],
        )
        # 3 цикла с шагом 60 с -> claude.ai падает 3 раза подряд -> подтверждается инцидент
        for i in range(3):
            self.fake.tick = i
            now_v[0] = 1766793600.0 + i * 60.0
            mono_v[0] = 100.0 + i * 60.0
            worker.run_once()

        svc_path = os.path.join(cfg.data_dir, "services_state.json")
        self.assertTrue(os.path.isfile(svc_path))
        with open(svc_path, "r", encoding="utf-8") as fh:
            groups = json.load(fh)
        self.assertEqual(len(groups), 1)
        self.assertEqual(groups[0]["group"], "AI")
        self.assertEqual(groups[0]["status"], "partial")

        inc_path = os.path.join(cfg.data_dir, "incidents", "incidents.json")
        self.assertTrue(os.path.isfile(inc_path))
        with open(inc_path, "r", encoding="utf-8") as fh:
            incs = json.load(fh)
        self.assertGreaterEqual(len(incs), 1)
        self.assertTrue(any("claude.ai" in str(it.get("object_id", "")) for it in incs))

        # HTTP-подписка sub_a также сохранена в subscriptions_state.json
        subs_path = os.path.join(cfg.data_dir, "subscriptions_state.json")
        self.assertTrue(os.path.isfile(subs_path))
        with open(subs_path, "r", encoding="utf-8") as fh:
            subs = json.load(fh)
        self.assertEqual(len(subs), 1)
        self.assertEqual(subs[0]["name"], "sub_a")
        self.assertEqual(subs[0]["active_count"], 1)


suite = unittest.defaultTestLoader.loadTestsFromTestCase(MonitoringWorkerTests)
result = unittest.TextTestRunner(verbosity=2).run(suite)
sys.exit(0 if result.wasSuccessful() else 1)
PY
