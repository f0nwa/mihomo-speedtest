#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
TEST_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/mst-manual-test.XXXXXX")
trap 'rm -rf "$TEST_ROOT"' EXIT INT TERM

python3 - "$ROOT" "$TEST_ROOT" <<'PY'
import os
import sys
import unittest

ROOT = sys.argv[1]
TEST_ROOT = sys.argv[2]
sys.argv = [sys.argv[0]]
sys.path.insert(0, ROOT)

from monitoring.manual_checks import ManualCheckRunner
from monitoring.storage import BlockStore


class ManualChecksTests(unittest.TestCase):
    def test_manual_history_isolated_from_uptime_supports_limit_cancel_and_rerun(self):
        data_dir = os.path.join(TEST_ROOT, "data")
        raw_store = BlockStore(os.path.join(data_dir, "raw"), tmp_dir=TEST_ROOT, min_free_bytes=0)
        runner = ManualCheckRunner(data_dir)

        pairs = [
            ("DE-01", "https://chatgpt.com"),
            ("DE-01", "https://claude.ai"),
            ("DIRECT", "https://chatgpt.com"),
            ("NL-02", "https://chatgpt.com"),
        ]
        # 1. Проверка лимита (max_checks=3) и закрытого DIRECT
        r1 = runner.run_checks(
            kind="route_compare",
            pairs=pairs,
            probe_fn=lambda r, u: ("ok", 85, "200 OK"),
            max_checks=3,
            allow_direct=False,
        )
        self.assertEqual(r1.source, "manual")
        self.assertEqual(len(r1.items), 3)
        self.assertEqual(r1.truncated_reason, "check_limit")
        self.assertEqual(r1.items[2]["status"], "disabled")

        # Фоновое хранилище uptime (raw/) НЕ затронуто ручным запуском!
        self.assertEqual(raw_store.blocks, [])
        self.assertEqual(raw_store.status()["buffer_points"], 0)

        # 2. Повтор с отменой после 1-го элемента
        calls = [0]

        def probe_and_cancel(r, u):
            calls[0] += 1
            return ("ok", 70, "200 OK")

        r2 = runner.rerun(r1.run_id, probe_fn=probe_and_cancel, cancel_fn=lambda: calls[0] >= 1)
        self.assertIsNotNone(r2)
        self.assertNotEqual(r2.run_id, r1.run_id)
        self.assertTrue(r2.cancelled)
        self.assertEqual(len(r2.items), 1)
        self.assertEqual(len(runner.load_history()), 2)


suite = unittest.defaultTestLoader.loadTestsFromTestCase(ManualChecksTests)
result = unittest.TextTestRunner(verbosity=2).run(suite)
sys.exit(0 if result.wasSuccessful() else 1)
PY
