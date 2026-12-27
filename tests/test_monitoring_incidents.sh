#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)

python3 - "$ROOT" <<'PY'
import sys
import unittest

ROOT = sys.argv[1]
sys.argv = [sys.argv[0]]
sys.path.insert(0, ROOT)

from monitoring.incidents import IncidentEngine


class IncidentCorrelationTests(unittest.TestCase):
    def test_confirmation_recovery_and_single_snapshot_guard(self):
        eng = IncidentEngine(confirm_fail_threshold=3, confirm_ok_threshold=2)

        # Повтор той же метки времени не подтверждает сбой
        self.assertIsNone(eng.observe(object_id="DE-01", kind="node", ts_s=100, ok=False))
        self.assertIsNone(eng.observe(object_id="DE-01", kind="node", ts_s=100, ok=False))
        self.assertEqual(eng.tracker_state("DE-01"), "rechecking")

        # 2-я ошибка (t=115) -> всё ещё rechecking
        self.assertIsNone(eng.observe(object_id="DE-01", kind="node", ts_s=115, ok=False))
        self.assertEqual(eng.tracker_state("DE-01"), "rechecking")

        # 3-я ошибка (t=130) -> подтверждение, но начало относится к первой ошибке (t=100)!
        inc = eng.observe(object_id="DE-01", kind="node", ts_s=130, ok=False)
        self.assertIsNotNone(inc)
        self.assertEqual(inc.root_cause, "node_failure")
        self.assertEqual(inc.started_at_s, 100)
        self.assertEqual(inc.confirmed_at_s, 130)
        self.assertIsNone(inc.resolved_at_s)

        # Восстановление: 1-й успех (t=200) -> recovering; 2-й успех (t=215) -> закрыт на t=200!
        self.assertIsNone(eng.observe(object_id="DE-01", kind="node", ts_s=200, ok=True))
        self.assertEqual(eng.tracker_state("DE-01"), "recovering")
        resolved = eng.observe(object_id="DE-01", kind="node", ts_s=215, ok=True)
        self.assertIsNotNone(resolved)
        self.assertEqual(resolved.resolved_at_s, 200)
        self.assertEqual(eng.tracker_state("DE-01"), "ok")

    def test_network_outage_suppresses_child_node_cascade(self):
        eng = IncidentEngine(confirm_fail_threshold=2, confirm_ok_threshold=2)
        eng.observe(object_id="internet", kind="infra", ts_s=100, ok=False)
        parent = eng.observe(object_id="internet", kind="infra", ts_s=115, ok=False)
        self.assertEqual(parent.root_cause, "network_down")

        # 5 нод падают во время общего сбоя -> прикрепляются к родителю, без новых инцидентов
        for i in range(5):
            eng.observe(object_id=f"Node-{i}", kind="node", ts_s=120, ok=False)
            eng.observe(object_id=f"Node-{i}", kind="node", ts_s=135, ok=False)

        all_inc = eng.list_incidents()
        self.assertEqual(len(all_inc), 1)
        self.assertEqual(all_inc[0].root_cause, "network_down")
        self.assertEqual(all_inc[0].suppressed_count, 5)
        self.assertIn("Node-0", all_inc[0].affected)

    def test_dns_failure_distinct_from_network_and_node(self):
        eng = IncidentEngine(confirm_fail_threshold=2, confirm_ok_threshold=2)
        eng.observe(object_id="dns", kind="infra", ts_s=500, ok=False)
        inc = eng.observe(object_id="dns", kind="infra", ts_s=515, ok=False)
        self.assertEqual(inc.root_cause, "dns_failure")
        self.assertEqual(inc.severity, "crit")

    def test_control_url_failure_detected_when_alt_target_ok(self):
        eng = IncidentEngine(confirm_fail_threshold=2, control_url_min_nodes=3)
        url = "https://www.gstatic.com/generate_204"
        # 3 независимые ноды не проходят url, но альтернативная цель на них жива
        for nid in ("DE-1", "NL-2", "FI-3"):
            eng.observe(object_id=nid, kind="node", ts_s=100, ok=False, target_url=url, alt_target_ok=True)
            eng.observe(object_id=nid, kind="node", ts_s=115, ok=False, target_url=url, alt_target_ok=True)

        causes = [i.root_cause for i in eng.list_incidents()]
        self.assertIn("control_url_failure", causes)


suite = unittest.defaultTestLoader.loadTestsFromTestCase(IncidentCorrelationTests)
result = unittest.TextTestRunner(verbosity=2).run(suite)
sys.exit(0 if result.wasSuccessful() else 1)
PY
