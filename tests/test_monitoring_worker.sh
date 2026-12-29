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

from monitoring.api import find_group_alternatives, read_subscriptions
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
                            "AI": {"type": "Selector", "now": "FastPool",
                                   "all": ["FastPool", "Node #1", "Missing", "Duplicate", "WG"]},
                            "Discord": {"type": "Selector", "now": "DIRECT"},
                            "Gone": {"type": "Selector", "now": "OldNode"},
                            "FastPool": {"type": "URLTest", "now": "Node #1"},
                            "WG": {"type": "WireGuard"},
                        }
                    }).encode("utf-8")
                elif self.path.startswith("/proxies/AI/delay?"):
                    if "claude.ai" in self.path:
                        self.send_response(504)
                        self.end_headers()
                        return
                    body = json.dumps({"delay": 120}).encode("utf-8")
                elif self.path.startswith("/proxies/WG/delay?"):
                    body = b'{"delay":88}'
                elif self.path == "/providers/proxies":
                    body = json.dumps({"providers": {
                        "sub a": {"vehicleType": "HTTP", "proxies": [
                            {"name": "Node #1"}, {"name": "Duplicate"}, {"name": "Missing"}]},
                        "fast": {"vehicleType": "File", "proxies": [{"name": "Duplicate"}]},
                        "AI": {"vehicleType": "Compatible", "proxies": [{"name": "Node #1"}]},
                    }}).encode("utf-8")
                elif self.path.startswith("/providers/proxies/sub%20a/Node%20%231/healthcheck?"):
                    body = b'{"delay":91}'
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

    def test_memory_pressure_recovers_after_two_misses_and_preserves_history(self):
        rss = [20480]
        clock = [1000.]
        cfg = self._cfg("recover")
        worker = MonitoringWorker(self.client, cfg, rss_fn=lambda: rss[0],
                                  mono_fn=lambda: clock[0])
        restarts = []
        def restart():
            with open(worker.registry_path, encoding="utf-8") as fh:
                self.assertTrue(json.load(fh)["series"])
            self.assertEqual(worker.raw_store.status()["buffer_points"], 0)
            restarts.append(clock[0])
        worker.run_once()
        rss[0] = 55000
        worker.run_once()
        rss[0] = 20480
        self.assertFalse(worker.run_once()["memory_guard_active"])
        rss[0] = 55000
        worker.run_loop(max_ticks=1, restart_fn=restart)
        self.assertEqual(restarts, [])
        worker.run_loop(max_ticks=3, restart_fn=restart)
        self.assertEqual(restarts, [1000.])
        self.assertEqual(worker.status()["memory_consecutive_skips"], 4)
        rss[0] = 20480
        self.assertEqual(worker.run_once()["memory_consecutive_skips"], 0)
        self.assertTrue(worker.raw_store.blocks)

    def test_memory_pressure_with_failed_flush_keeps_buffer(self):
        cfg = self._cfg("noflush", min_free_bytes=2**60)
        rss = [20000]
        worker = MonitoringWorker(self.client, cfg, rss_fn=lambda: rss[0])
        worker.run_once()
        rss[0] = 55000
        worker.run_loop(max_ticks=3, restart_fn=lambda: self.fail("потерян буфер"))
        self.assertEqual(worker.raw_store.status()["buffer_points"], 1)
        self.assertTrue(worker.raw_store.status()["last_error"])

    def test_memory_reexec_resumes_polling_with_same_pid(self):
        cfg = self._cfg("restart-poll")
        with open(os.path.join(TEST_ROOT, "config-test.yaml"), "w") as fh:
            fh.write(f"external-controller: 127.0.0.1:{self.fake.port}\n")
        env = dict(os.environ, PYTHONPATH=ROOT, DIR=TEST_ROOT,
                   CONFIG=os.path.join(TEST_ROOT, "config-test.yaml"),
                   MONITORING_DATA_DIR=cfg.data_dir, MONITORING_RUNTIME_DIR=cfg.tmp_dir,
                   MONITORING_MAX_RSS_KIB="131072", MONITORING_POLL_INTERVAL="0.1")
        # Только первый интерпретатор превышает лимит, после exec запускается штатный файл.
        code = """
import monitoring.worker as w
original = w.MonitoringWorker
w.MonitoringWorker = lambda *a, **kw: original(*a, rss_fn=lambda: 200000, **kw)
w.main()
"""
        proc = subprocess.Popen([sys.executable, "-B", "-c", code], env=env)
        try:
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                try:
                    with open(os.path.join(cfg.tmp_dir, "heartbeat.json")) as fh:
                        state = json.load(fh)
                    if state.get("last_success_ts") and state.get("memory_restarts") == 1:
                        self.assertEqual(state["pid"], proc.pid)
                        self.assertFalse(state["memory_guard_active"])
                        break
                except FileNotFoundError:
                    pass
                time.sleep(.05)
            else:
                self.fail("Опрос не возобновился после перезапуска")
        finally:
            proc.terminate()
            proc.wait(timeout=5)

    def test_memory_reexec_keeps_pid_and_does_not_loop_on_low_limit(self):
        cfg = self._cfg("process")
        env = dict(os.environ, PYTHONPATH=ROOT, DIR=TEST_ROOT, MIHOMO_DIR=TEST_ROOT,
                   MONITORING_DATA_DIR=cfg.data_dir, MONITORING_RUNTIME_DIR=cfg.tmp_dir,
                   MONITORING_MAX_RSS_KIB="1", MONITORING_POLL_INTERVAL="0.1")
        proc = subprocess.Popen([sys.executable, "-B", os.path.join(ROOT,"monitoring","worker.py")],
                                env=env)
        try:
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                try:
                    with open(os.path.join(cfg.tmp_dir, "heartbeat.json")) as fh:
                        state = json.load(fh)
                    if state.get("memory_restarts") == 1 and state["polls_total"] >= 4:
                        self.assertEqual(state["pid"], proc.pid)
                        self.assertTrue(state["memory_guard_active"])
                        break
                except FileNotFoundError:
                    pass
                time.sleep(.05)
            else:
                self.fail("Воркер не восстановился или циклически перезапускается")
        finally:
            proc.terminate()
            proc.wait(timeout=5)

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

    def test_subscription_reports_last_check_and_ping_across_repeated_polls(self):
        cfg = self._cfg("subscriptions")
        worker = MonitoringWorker(self.client, cfg)
        for tick in (0, 0, 1):
            self.fake.tick = tick
            worker.run_once()
            sub = read_subscriptions(data_dir=cfg.data_dir)["subscriptions"][0]
            self.assertEqual(sub["alive_count"], 1)
            self.assertEqual(sub["avg_delay_ms"], 55 + tick)
            self.assertIs(sub["nodes"][0]["last_ok"], True)

    def test_subscription_distinguishes_missing_history_from_failure(self):
        cfg = self._cfg("no_history")
        worker = MonitoringWorker(self.client, cfg)
        worker.run_once()
        self.client.get_provider = lambda name: {
            "name": name, "vehicleType": "HTTP", "proxies": [
                {"name": "Live", "alive": True}, {"name": "Down", "alive": False},
                {"name": "Node-1", "id": "replaced"},
            ],
        }
        worker.run_once()
        sub = read_subscriptions(data_dir=cfg.data_dir)["subscriptions"][0]
        self.assertEqual(sub["alive_count"], 1)
        self.assertIsNone(sub["avg_delay_ms"])
        self.assertEqual({n["name"]: n["last_ok"] for n in sub["nodes"]},
                         {"Live": True, "Down": False, "Node-1": None})

    def test_missing_controller_route_does_not_create_service_incident(self):
        tsv = os.path.join(TEST_ROOT, "gone.tsv")
        with open(tsv, "w") as fh:
            fh.write("svc\tgone\tGone\tplatforms\ncheck\tgone\thttps://example.org\n")
        cfg = self._cfg("gone", services_tsv_path=tsv)
        clock = [1766793600.0]
        worker = MonitoringWorker(self.client, cfg, now_fn=lambda: clock[0], mono_fn=lambda: clock[0])
        for i in range(3):
            worker.run_once()
            clock[0] += 300
        with open(os.path.join(cfg.data_dir, "services_state.json")) as fh:
            self.assertEqual(json.load(fh)[0]["status"], "unknown")
        self.assertFalse(worker.incident_engine.list_incidents())

    def test_matrix_probes_provider_node_and_standalone_proxy(self):
        cfg = self._cfg("matrix")
        config_path = os.path.join(TEST_ROOT, "matrix.yaml")
        with open(config_path, "w") as fh:
            fh.write(f"external-controller: 127.0.0.1:{self.fake.port}\n")
        tsv = os.path.join(TEST_ROOT, "matrix.tsv")
        with open(tsv, "w") as fh:
            fh.write("svc\tai\tAI\tplatforms\ncheck\tai\thttps://chatgpt.com\n")
        code, result = find_group_alternatives(
            {"group": "AI", "max_candidates": 5}, data_dir=cfg.data_dir,
            runtime_dir=cfg.tmp_dir, env_path="", services_tsv=tsv, config_yaml=config_path,
        )
        self.assertEqual(code, 200)
        rows = {r["candidate"]: r for r in result["rows"]}
        self.assertEqual(rows["Node #1"]["avg_delay_ms"], 91)
        self.assertEqual(rows["WG"]["avg_delay_ms"], 88)
        self.assertEqual(rows["Missing"]["status"], "unknown")
        self.assertEqual(rows["Duplicate"]["status"], "unknown")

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
        self.assertEqual(groups[0]["targets"][0]["delay_ms"], 120)
        self.assertIn("Node #1", groups[0]["targets"][0]["routes"])

        routes_path = os.path.join(cfg.tmp_dir, "service_routes.json")
        self.assertTrue(os.path.isfile(routes_path))
        with open(routes_path, "r", encoding="utf-8") as fh:
            routes_map = json.load(fh)
        self.assertEqual(routes_map["AI"]["kind"], "proxy")
        self.assertEqual(routes_map["Discord"]["kind"], "direct")
        self.assertEqual(routes_map["Discord"]["route"], "DIRECT")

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

    def test_run_loop_writes_running_heartbeat_before_first_tick_finishes(self):
        cfg = self._cfg("early_hb")
        hb_path = os.path.join(cfg.tmp_dir, "heartbeat.json")
        os.makedirs(cfg.tmp_dir, exist_ok=True)
        # Имитируем старый heartbeat от предыдущего остановленного PID
        with open(hb_path, "w", encoding="utf-8") as fh:
            json.dump({"pid": 12345, "running": False}, fh)

        entered = threading.Event()
        release = threading.Event()
        worker = MonitoringWorker(self.client, cfg)
        orig_run_once = worker.run_once

        def slow_first_tick():
            entered.set()
            release.wait(timeout=3.0)
            return orig_run_once()

        worker.run_once = slow_first_tick
        t = threading.Thread(target=lambda: worker.run_loop(max_ticks=1), daemon=True)
        t.start()
        self.assertTrue(entered.wait(timeout=2.0))
        with open(hb_path, "r", encoding="utf-8") as fh:
            hb_mid = json.load(fh)
        self.assertTrue(hb_mid["running"])
        self.assertEqual(hb_mid["pid"], os.getpid())
        release.set()
        t.join(timeout=3.0)
        self.assertFalse(t.is_alive())

    def test_low_ram_defaults_and_malloc_trim(self):
        from monitoring.worker import (
            default_profile_for_host,
            detect_total_mem_kib,
            trim_malloc_heap,
        )

        cfg = WorkerConfig(data_dir=TEST_ROOT, tmp_dir=TEST_ROOT)
        self.assertEqual(cfg.max_seen_keys, 10000)
        self.assertEqual(cfg.max_buffer_points, 10000)

        self.assertEqual(default_profile_for_host(512 * 1024), "eco")
        self.assertEqual(default_profile_for_host(490000), "eco")
        self.assertEqual(default_profile_for_host(1015072), "balanced")

        fake_mem = os.path.join(TEST_ROOT, "fake_meminfo")
        with open(fake_mem, "w", encoding="utf-8") as fh:
            fh.write("MemTotal:         507536 kB\nMemFree:          100000 kB\n")
        self.assertEqual(detect_total_mem_kib(fake_mem), 507536)
        self.assertEqual(default_profile_for_host(detect_total_mem_kib(fake_mem)), "eco")
        self.assertIsInstance(trim_malloc_heap(), bool)

        for rel in ("monitoring/monitoring_init.sh", "web/stats_service.sh"):
            with open(os.path.join(ROOT, rel), "r", encoding="utf-8") as fh:
                src = fh.read()
            self.assertIn("MALLOC_ARENA_MAX", src, rel)

    def test_check_direct_services_toggle_and_hot_reload(self):
        d = os.path.join(TEST_ROOT, "direct_svc")
        os.makedirs(d, exist_ok=True)
        env_path = os.path.join(d, "monitoring.env")
        with open(env_path, "w", encoding="utf-8") as fh:
            fh.write("MONITORING_PROFILE=balanced\nMONITORING_CHECK_DIRECT=0\n")
        tsv_path = os.path.join(d, "services.tsv")
        with open(tsv_path, "w", encoding="utf-8") as fh:
            fh.write(
                "svc\tdiscord\tDiscord\tsocial\n"
                "check\tdiscord\thttps://discord.com\n"
            )

        direct_calls = []
        proxy_calls = []

        def fake_direct(url, timeout_ms):
            direct_calls.append(url)
            return True, 42

        def fake_proxy(grp, url, timeout_ms):
            proxy_calls.append((grp, url))
            return True, 55

        t_now = [1766793600.0]
        t_mono = [1000.0]
        cfg = self._cfg(
            "direct_svc_run",
            services_tsv_path=tsv_path,
            service_check_interval_s=300.0,
            check_direct=False,
            env_path=env_path,
        )
        worker = MonitoringWorker(
            self.client,
            cfg,
            now_fn=lambda: t_now[0],
            mono_fn=lambda: t_mono[0],
            service_probe_fn=fake_proxy,
            direct_probe_fn=fake_direct,
            radar_enable_log_stream=False,
        )
        # По умолчанию DIRECT пропускается
        worker.run_once()
        self.assertEqual(direct_calls, [])
        self.assertEqual(proxy_calls, [])

        # Включаем MONITORING_CHECK_DIRECT=1 на лету
        with open(env_path, "w", encoding="utf-8") as fh:
            fh.write("MONITORING_PROFILE=balanced\nMONITORING_CHECK_DIRECT=1\n")
        os.utime(env_path, (t_now[0] + 5, t_now[0] + 5))
        t_now[0] += 10
        t_mono[0] += 10
        worker.run_once()
        self.assertEqual(direct_calls, ["https://discord.com"])
        self.assertEqual(proxy_calls, [])
        with open(os.path.join(cfg.data_dir, "services_state.json"), "r", encoding="utf-8") as fh:
            snap = json.load(fh)
        by_group = {g["group"]: g for g in snap}
        self.assertIn("Discord", by_group)
        self.assertEqual(by_group["Discord"]["status"], "ok")
        self.assertEqual(by_group["Discord"]["targets"][0]["delay_ms"], 42)
        self.assertIn("DIRECT", by_group["Discord"]["targets"][0]["routes"])

        # Выключаем обратно -> DIRECT-группа удаляется из services_state.json
        with open(env_path, "w", encoding="utf-8") as fh:
            fh.write("MONITORING_PROFILE=balanced\nMONITORING_CHECK_DIRECT=0\n")
        os.utime(env_path, (t_now[0] + 15, t_now[0] + 15))
        t_now[0] += 20
        t_mono[0] += 20
        worker.run_once()
        with open(os.path.join(cfg.data_dir, "services_state.json"), "r", encoding="utf-8") as fh:
            snap_off = json.load(fh)
        self.assertEqual(snap_off, [])


suite = unittest.defaultTestLoader.loadTestsFromTestCase(MonitoringWorkerTests)
result = unittest.TextTestRunner(verbosity=2).run(suite)
sys.exit(0 if result.wasSuccessful() else 1)
PY
