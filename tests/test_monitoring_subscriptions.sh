#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)

python3 - "$ROOT" <<'PY'
import sys
import unittest

ROOT = sys.argv[1]
sys.argv = [sys.argv[0]]
sys.path.insert(0, ROOT)

from monitoring.subscriptions import SubscriptionTracker, format_quota


class SubscriptionsTests(unittest.TestCase):
    def test_quota_missing_or_zero_returns_no_data_and_fast_ignored(self):
        self.assertEqual(format_quota(None)["status"], "no_data")
        self.assertEqual(format_quota({"Upload": 0, "Download": 0, "Total": 0, "Expire": 0})["status"], "no_data")
        q = format_quota({"Upload": 100, "Download": 400, "Total": 1000, "Expire": 1800000000})
        self.assertEqual(q["status"], "ok")
        self.assertEqual(q["remaining_bytes"], 500)
        self.assertEqual(q["used_pct"], 50.0)

        tr = SubscriptionTracker()
        # Производный File/fast не должен увеличивать число подписок/нод
        r_fast = tr.update_from_snapshot("fast", vehicle_type="File", nodes=[{"name": "DE-01", "type": "Vless"}])
        self.assertTrue(r_fast["ignored"])
        self.assertEqual(tr.compare_subscriptions(), [])

    def test_api_error_and_empty_snapshot_do_not_delete_composition(self):
        tr = SubscriptionTracker()
        tr.update_from_snapshot(
            "sub_a",
            vehicle_type="HTTP",
            nodes=[
                {"name": "DE-01", "type": "Vless", "alive": True, "delay_ms": 80, "server_fingerprint": "fp-de1"},
                {"name": "NL-02", "type": "Trojan", "alive": True, "delay_ms": 60, "server_fingerprint": "fp-nl2"},
            ],
        )
        tr.record_api_error("sub_a", "HTTP 502")
        r_empty = tr.update_from_snapshot("sub_a", vehicle_type="HTTP", nodes=[])
        self.assertTrue(r_empty["ignored"])
        comp = tr.compare_subscriptions()[0]
        self.assertEqual(comp["active_count"], 2)
        self.assertEqual(comp["archived_count"], 0)
        self.assertIsNotNone(comp["last_error"])

    def test_rename_vs_server_replacement_and_exclusions_not_transferred(self):
        tr = SubscriptionTracker()
        tr.update_from_snapshot(
            "sub_a",
            vehicle_type="HTTP",
            nodes=[
                {"name": "DE-01", "type": "Vless", "alive": True, "server_fingerprint": "fp-1"},
                {"name": "US-01", "type": "Vless", "alive": True, "server_fingerprint": "fp-2"},
            ],
        )
        comp0 = tr.compare_subscriptions()[0]
        by_name0 = {n["name"]: n["record_id"] for n in comp0["nodes"]}
        # Ставим пользовательское исключение на обе ноды
        tr.set_node_policy("sub_a", by_name0["DE-01"], excluded=True, priority=5)
        tr.set_node_policy("sub_a", by_name0["US-01"], excluded=True, priority=5)

        # Обновление:
        # - DE-01 переименована в DE-01-New (тот же fp-1) -> сохраняет record_id и excluded=True
        # - US-01 получила другой сервер (fp-2-changed) -> новая запись, excluded=False!
        r = tr.update_from_snapshot(
            "sub_a",
            vehicle_type="HTTP",
            nodes=[
                {"name": "DE-01-New", "type": "Vless", "alive": True, "server_fingerprint": "fp-1"},
                {"name": "US-01", "type": "Vless", "alive": True, "server_fingerprint": "fp-2-changed"},
            ],
        )
        events = [c["event"] for c in r["changes"]]
        self.assertIn("renamed", events)
        self.assertIn("server_replaced", events)

        comp1 = tr.compare_subscriptions()[0]
        active = {n["name"]: n for n in comp1["nodes"] if n["lifecycle"] != "archived"}
        self.assertEqual(active["DE-01-New"]["record_id"], by_name0["DE-01"])
        self.assertTrue(active["DE-01-New"]["excluded"])
        # При замене сервера исключение НЕ перенеслось!
        self.assertNotEqual(active["US-01"]["record_id"], by_name0["US-01"])
        self.assertFalse(active["US-01"]["excluded"])
        self.assertEqual(active["US-01"]["prev_record_id"], by_name0["US-01"])


suite = unittest.defaultTestLoader.loadTestsFromTestCase(SubscriptionsTests)
result = unittest.TextTestRunner(verbosity=2).run(suite)
sys.exit(0 if result.wasSuccessful() else 1)
PY
