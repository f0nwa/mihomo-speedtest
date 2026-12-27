#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)

python3 - "$ROOT" <<'PY'
import sys
import unittest

ROOT = sys.argv[1]
sys.argv = [sys.argv[0]]
sys.path.insert(0, ROOT)

from monitoring.scheduler import (
    AdaptiveScheduler,
    InfraProbes,
    OverloadGuard,
    ProfileSpec,
)


class SchedulerAndInfraTests(unittest.TestCase):
    def test_profiles_and_custom_safety_caps(self):
        eco = ProfileSpec.preset("eco")
        bal = ProfileSpec.preset("balanced")
        inten = ProfileSpec.preset("intensive")
        self.assertEqual((eco.max_concurrency, bal.max_concurrency, inten.max_concurrency), (1, 2, 4))
        self.assertFalse(eco.allow_direct)
        self.assertFalse(bal.allow_direct)
        self.assertFalse(inten.allow_direct)

        # Пользовательский профиль обрезается безопасными верхними пределами
        custom = ProfileSpec.custom(max_concurrency=99, infra_s=1.0, service_s=5.0, max_retries=20, max_queue=9999)
        self.assertEqual(custom.max_concurrency, 4)
        self.assertEqual(custom.infra_s, 10.0)
        self.assertEqual(custom.service_s, 30.0)
        self.assertEqual(custom.max_retries, 3)
        self.assertEqual(custom.max_queue, 256)
        self.assertFalse(custom.allow_direct)

    def test_direct_route_blocked_by_default_in_scheduler_and_infra(self):
        bal = ProfileSpec.preset("balanced")
        sched = AdaptiveScheduler(bal)
        # Попытка запланировать DIRECT-пробу при allow_direct=False отклоняется
        self.assertFalse(sched.schedule("service", "https://example.com", route="DIRECT"))
        self.assertEqual(sched.queue_size, 0)

        direct_called = [0]
        probes = InfraProbes(
            allow_direct=False,
            process_check_fn=lambda: True,
            dns_check_fn=lambda h: (True, 8, "ok"),
            direct_check_fn=lambda u: (direct_called.__setitem__(0, direct_called[0] + 1) or (True, 12, "ok")),
        )
        res = probes.run_all()
        self.assertEqual(res["internet_direct"].status, "disabled")
        self.assertIsNone(res["internet_direct"].ok)
        self.assertEqual(direct_called[0], 0)
        self.assertEqual(res["mihomo_process"].status, "ok")
        self.assertEqual(res["dns"].status, "ok")

    def test_hundred_timeouts_trigger_overload_and_cap_retries(self):
        clock = [1000.0]
        bal = ProfileSpec.preset("balanced")  # max_retries=2, max_queue=128
        sched = AdaptiveScheduler(bal, mono_fn=lambda: clock[0])

        # Моделируем 100 таймаутов по разным сервисам
        for i in range(100):
            sched.schedule("service", f"https://svc-{i}.invalid", route="AI")

        executed = 0
        for _step in range(300):
            due = sched.pop_due()
            if not due:
                clock[0] += 60.0
                due = sched.pop_due()
                if not due:
                    break
            for task in due:
                executed += 1
                sched.report_result(task, "timeout", base_retry_s=15.0)

        st = sched.status()
        # Защита от перегрузки сработала и перешла в infra_only
        self.assertEqual(st["overload"]["mode"], "infra_only")
        # Повторы жёстко ограничены (не бесконечный шторм)
        self.assertLess(executed, 100)
        self.assertLessEqual(st["queue_size"], bal.max_queue)

        # В режиме infra_only локальные датчики инфраструктуры всё равно проходят!
        self.assertTrue(sched.schedule("infra", "local_dns", route="local"))
        infra_due = sched.pop_due()
        self.assertEqual([t.kind for t in infra_due], ["infra"])

        # Серия успешных проб и сброс окна возвращают режим normal
        for _ in range(25):
            sched.guard.record_outcome("ok")
        self.assertEqual(sched.guard.mode, "normal")

    def test_system_overload_low_memory_and_recovery(self):
        guard = OverloadGuard(min_mem_avail_kib=65536, recovery_ok_streak=3)
        self.assertEqual(guard.update_system(load_1m=0.5, mem_avail_kib=40000), "infra_only")
        self.assertFalse(guard.allows_kind("service"))
        self.assertTrue(guard.allows_kind("infra"))

        # Возврат только после 3 нормальных замеров подряд
        self.assertEqual(guard.update_system(load_1m=0.4, mem_avail_kib=200000), "infra_only")
        self.assertEqual(guard.update_system(load_1m=0.4, mem_avail_kib=200000), "infra_only")
        self.assertEqual(guard.update_system(load_1m=0.4, mem_avail_kib=200000), "normal")


suite = unittest.defaultTestLoader.loadTestsFromTestCase(SchedulerAndInfraTests)
result = unittest.TextTestRunner(verbosity=2).run(suite)
sys.exit(0 if result.wasSuccessful() else 1)
PY
