#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
TEST_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/mst-coord-test.XXXXXX")
trap 'rm -rf "$TEST_ROOT"' EXIT INT TERM

python3 - "$ROOT" "$TEST_ROOT" <<'PY'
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

from monitoring.coordinator import JobCoordinator


class JobCoordinatorTests(unittest.TestCase):
    def _coord(self, name, **kwargs):
        base = os.path.join(TEST_ROOT, name)
        return JobCoordinator(
            os.path.join(base, "rt"),
            speedtest_lock_dir=os.path.join(base, "mst.lock"),
            diag_lock_dir=os.path.join(base, "diag.lock"),
            update_lock_dir=os.path.join(base, "upd.lock"),
            **kwargs,
        )

    def test_simultaneous_start_only_one_process_acquires(self):
        rt = os.path.join(TEST_ROOT, "race", "rt")
        code = (
            "import sys, time\n"
            f"sys.path.insert(0, {ROOT!r})\n"
            "from monitoring.coordinator import JobCoordinator\n"
            f"c = JobCoordinator({rt!r}, speedtest_lock_dir={rt+'/s'!r}, diag_lock_dir={rt+'/d'!r}, update_lock_dir={rt+'/u'!r})\n"
            "r = c.acquire('monitoring_active')\n"
            "if r.acquired:\n"
            "    time.sleep(0.4)\n"
            "    c.release(r.lease.job_id)\n"
            "    sys.exit(0)\n"
            "sys.exit(10)\n"
        )
        procs = [subprocess.Popen([sys.executable, "-B", "-c", code]) for _ in range(4)]
        codes = [p.wait(timeout=5) for p in procs]
        self.assertEqual(codes.count(0), 1)
        self.assertEqual(codes.count(10), 3)

    def test_priorities_preemption_and_manual_cancel(self):
        c = self._coord("prio")

        # 1. monitoring_active получает замок
        r_mon = c.acquire("monitoring_active")
        self.assertTrue(r_mon.acquired)
        self.assertFalse(c.is_cancelled(r_mon.lease.job_id))

        # 2. speedtest (приоритет 80 > 20) запрашивает вытеснение monitoring_active
        r_spd_try = c.acquire("speedtest")
        self.assertFalse(r_spd_try.acquired)
        self.assertTrue(r_spd_try.preempt_requested)
        self.assertEqual(r_spd_try.blocked_by, "monitoring_active")
        self.assertTrue(c.is_cancelled(r_mon.lease.job_id))

        # 3. monitoring_active освобождает замок -> speedtest получает его
        self.assertTrue(c.release(r_mon.lease.job_id))
        r_spd = c.acquire("speedtest")
        self.assertTrue(r_spd.acquired)

        # 4. manual_diag (60 < 80) НЕ может вытеснить speedtest
        r_diag = c.acquire("manual_diag")
        self.assertFalse(r_diag.acquired)
        self.assertFalse(r_diag.preempt_requested)
        self.assertFalse(c.is_cancelled(r_spd.lease.job_id))

        # 5. Явная отмена speedtest работает
        self.assertTrue(c.request_cancel(r_spd.lease.job_id, reason="user_cancel"))
        self.assertTrue(c.is_cancelled(r_spd.lease.job_id))
        self.assertTrue(c.release(r_spd.lease.job_id))

    def test_host_check_does_not_displace_monitoring(self):
        c = self._coord("parallel")
        background = c.acquire("monitoring_active").lease
        host = c.acquire("host_check").lease
        self.assertIsNotNone(host)
        self.assertEqual({job["kind"] for job in c.current_status()["active_jobs"]},
                         {"monitoring_active", "host_check"})
        self.assertFalse(c.acquire("host_check").acquired)
        self.assertFalse(c.acquire("manual_diag").acquired)
        self.assertFalse(c.is_cancelled(background.job_id))
        self.assertTrue(c.request_cancel(host.job_id))
        self.assertTrue(c.is_cancelled(host.job_id))
        self.assertTrue(c.release(host.job_id))
        self.assertFalse(c.is_cancelled(background.job_id))
        self.assertTrue(c.release(background.job_id))

    def test_exclusive_jobs_block_and_preempt_both_checks(self):
        for kind in ("speedtest", "update"):
            c = self._coord(kind)
            host = c.acquire("host_check").lease
            bg = c.acquire("monitoring_active").lease
            self.assertTrue(c.acquire(kind).preempt_requested)
            for lease in (host, bg):
                self.assertTrue(c.is_cancelled(lease.job_id))
                self.assertTrue(c.release(lease.job_id))
            exclusive = c.acquire(kind).lease
            self.assertEqual(c.acquire("host_check").blocked_by, kind)
            self.assertTrue(c.release(exclusive.job_id))

    def test_recovery_after_crash_stale_pid(self):
        # Имитируем процесс, который получил замок и умер (SIGKILL / мёртвый PID)
        c_dead = self._coord("crash", pid_alive_fn=lambda p: p == os.getpid())
        r1 = c_dead.acquire("monitoring_active", pid=999998)
        self.assertTrue(r1.acquired)

        # Следующий запуск видит мёртвый PID 999998 и восстанавливает замок
        r2 = c_dead.acquire("monitoring_active", pid=os.getpid())
        self.assertTrue(r2.acquired)
        self.assertTrue(r2.lease.recovered_stale)
        self.assertTrue(c_dead.release(r2.lease.job_id))

    def test_external_speedtest_and_diag_locks_block_monitoring_active(self):
        base = os.path.join(TEST_ROOT, "ext")
        spd_lock = os.path.join(base, "mst.lock")
        os.makedirs(spd_lock, exist_ok=True)
        with open(os.path.join(spd_lock, "pid"), "w", encoding="utf-8") as fh:
            fh.write(f"{os.getpid()}\n")

        c = self._coord("ext")
        r = c.acquire("monitoring_active")
        self.assertFalse(r.acquired)
        self.assertEqual(r.blocked_by, "speedtest")

        # При мёртвом PID во внешнем замке monitoring_active не блокируется
        with open(os.path.join(spd_lock, "pid"), "w", encoding="utf-8") as fh:
            fh.write("999997\n")
        c2 = self._coord("ext", pid_alive_fn=lambda p: p == os.getpid())
        r2 = c2.acquire("monitoring_active")
        self.assertTrue(r2.acquired)
        self.assertTrue(c2.release(r2.lease.job_id))


suite = unittest.defaultTestLoader.loadTestsFromTestCase(JobCoordinatorTests)
result = unittest.TextTestRunner(verbosity=2).run(suite)
sys.exit(0 if result.wasSuccessful() else 1)
PY
