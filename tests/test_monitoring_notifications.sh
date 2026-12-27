#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)

python3 - "$ROOT" <<'PY'
import sys
import unittest

ROOT = sys.argv[1]
sys.argv = [sys.argv[0]]
sys.path.insert(0, ROOT)

from monitoring.notifications import (
    NotificationEvent,
    NotificationQueue,
    QuietHours,
)


class InternalNotificationsTests(unittest.TestCase):
    def test_deduplication_quiet_hours_offline_recovery_and_daily_summary(self):
        hour_box = [14]  # 14:00 (не тихие часы)
        q = NotificationQueue(
            max_queue=20,
            quiet_hours=QuietHours(enabled=True, start_hour=23, end_hour=7),
            hour_fn=lambda _ts: hour_box[0],
        )

        e1 = NotificationEvent("inc-1", "opened", "AI", "service", "crit", 1000, "AI недоступен")
        # 1. Первое событие проходит, повтор по тому же (event_id, transition) отклоняется
        self.assertEqual(q.enqueue(e1), (True, "ready"))
        self.assertEqual(q.enqueue(e1), (False, "duplicate"))

        # Переход "resolved" для того же event_id разрешён
        e1_res = NotificationEvent("inc-1", "resolved", "AI", "service", "info", 1200, "AI восстановлен")
        self.assertEqual(q.enqueue(e1_res), (True, "ready"))

        # 2. Тихие часы (02:00) -> откладывается, затем сводится в один дайджест
        hour_box[0] = 2
        e2 = NotificationEvent("inc-2", "opened", "DE-01", "node", "warn", 2000, "Нода DE-01 недоступна")
        self.assertEqual(q.enqueue(e2), (True, "deferred_quiet"))
        digest_q = q.flush_deferred_digest(reason="quiet_hours_ended")
        self.assertIsNotNone(digest_q)
        self.assertIn("DE-01", digest_q.body)

        # 3. Отсутствие связи -> события копятся, при восстановлении выдаётся объединённый отчёт
        hour_box[0] = 12
        q.set_link_online(False)
        e3 = NotificationEvent("inc-3", "opened", "internet", "infra", "crit", 3000, "Нет интернета")
        e4 = NotificationEvent("inc-3", "resolved", "internet", "infra", "info", 3600, "Интернет восстановлен")
        self.assertEqual(q.enqueue(e3), (True, "deferred_offline"))
        self.assertEqual(q.enqueue(e4), (True, "deferred_offline"))
        digest_net = q.set_link_online(True)
        self.assertIsNotNone(digest_net)
        self.assertIn("2", digest_net.title)

        # 4. Ежедневная сводка
        daily = q.build_daily_summary(incidents_opened=3, incidents_active=0, nodes_total=165, nodes_alive=150, now_s=86400)
        self.assertEqual(daily.transition, "daily_summary")
        self.assertIn("150/165", daily.title)


suite = unittest.defaultTestLoader.loadTestsFromTestCase(InternalNotificationsTests)
result = unittest.TextTestRunner(verbosity=2).run(suite)
sys.exit(0 if result.wasSuccessful() else 1)
PY
