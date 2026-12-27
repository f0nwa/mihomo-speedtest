#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)

python3 - "$ROOT" <<'PY'
import sys
import unittest

ROOT = sys.argv[1]
sys.argv = [sys.argv[0]]
sys.path.insert(0, ROOT)

from monitoring.services import (
    ServiceHistoryTracker,
    compute_group_status,
    resolve_group_interval,
)


class ServiceHistoryTests(unittest.TestCase):
    def test_ai_group_partial_when_chatgpt_ok_and_claude_fail(self):
        tr = ServiceHistoryTracker(allow_direct=False)
        tr.register_group(
            "AI",
            [("ChatGPT", "https://chatgpt.com"), ("Claude", "https://claude.ai")],
            mode="frequent",
            compare_mode="on_outage",
        )
        tr.record_sample("AI", "https://chatgpt.com", route="DE-01", ts_s=1000, status="ok", delay_ms=110)
        tr.record_sample("AI", "https://claude.ai", route="DE-01", ts_s=1000, status="fail", delay_ms=0)

        snap = tr.snapshot(primary_route_by_group={"AI": "DE-01"})
        self.assertEqual(len(snap), 1)
        self.assertEqual(snap[0]["group"], "AI")
        self.assertEqual(snap[0]["status"], "partial")
        by_lbl = {t["label"]: t for t in snap[0]["targets"]}
        self.assertEqual(by_lbl["ChatGPT"]["status"], "ok")
        self.assertEqual(by_lbl["Claude"]["status"], "fail")

    def test_missing_data_cell_never_yields_ok(self):
        # Нет данных у одного из адресов -> partial_unknown (НЕ ok!)
        self.assertEqual(compute_group_status(["ok", "unknown"]), "partial_unknown")
        self.assertEqual(compute_group_status(["unknown", "unknown"]), "unknown")
        self.assertEqual(compute_group_status([]), "unknown")
        self.assertEqual(compute_group_status(["ok", "ok"]), "ok")

        # Неизвестный/пустой status в record_sample всегда сохраняется как unknown
        tr = ServiceHistoryTracker()
        tr.register_group("AI", [("ChatGPT", "https://chatgpt.com"), ("Claude", "https://claude.ai")])
        tr.record_sample("AI", "https://chatgpt.com", route="DE-01", ts_s=1000, status="ok", delay_ms=90)
        tr.record_sample("AI", "https://claude.ai", route="DE-01", ts_s=1000, status=None, delay_ms=None)
        snap = tr.snapshot()
        self.assertEqual(snap[0]["status"], "partial_unknown")

    def test_route_comparison_keeps_series_separate_and_blocks_direct_by_default(self):
        tr = ServiceHistoryTracker(allow_direct=False)
        tr.register_group("YouTube", [("YouTube", "https://www.youtube.com")], mode="normal", compare_mode="always")
        self.assertTrue(tr.record_sample("YouTube", "https://www.youtube.com", route="DE-01", ts_s=100, status="ok", delay_ms=70))
        self.assertTrue(tr.record_sample("YouTube", "https://www.youtube.com", route="NL-02", ts_s=100, status="fail"))
        # DIRECT запрещён по умолчанию
        self.assertFalse(tr.record_sample("YouTube", "https://www.youtube.com", route="DIRECT", ts_s=100, status="ok", delay_ms=20))

        snap = tr.snapshot(primary_route_by_group={"YouTube": "DE-01"})
        routes = snap[0]["targets"][0]["routes"]
        self.assertIn("DE-01", routes)
        self.assertIn("NL-02", routes)
        self.assertNotIn("DIRECT", routes)

    def test_group_modes_intervals(self):
        self.assertEqual(resolve_group_interval("inherit", 300), 300)
        self.assertEqual(resolve_group_interval("frequent"), 60)
        self.assertEqual(resolve_group_interval("normal"), 300)
        self.assertEqual(resolve_group_interval("rare"), 900)
        self.assertIsNone(resolve_group_interval("manual"))


suite = unittest.defaultTestLoader.loadTestsFromTestCase(ServiceHistoryTests)
result = unittest.TextTestRunner(verbosity=2).run(suite)
sys.exit(0 if result.wasSuccessful() else 1)
PY
