#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
FIXTURES_DIR=$ROOT/tests/fixtures/monitoring

python3 - "$FIXTURES_DIR" <<'PY'
import json
import os
import re
import sys
import unittest


FIXTURES_DIR = sys.argv[1]
sys.argv = [sys.argv[0]]


def load_json(name):
    with open(os.path.join(FIXTURES_DIR, name), "r", encoding="utf-8") as fh:
        return json.load(fh)


class MonitoringFixturesTests(unittest.TestCase):
    def test_required_vehicle_types_and_wg_present(self):
        providers = [
            load_json("provider_http_alpha.json"),
            load_json("provider_http_beta.json"),
            load_json("provider_file_fast.json"),
            load_json("provider_compatible_group.json"),
        ]
        vehicles = {p["vehicleType"] for p in providers}
        self.assertEqual(vehicles, {"HTTP", "File", "Compatible"})

        proxies_snap = load_json("proxies_snapshot.json")
        wg_nodes = [
            node for node in proxies_snap["proxies"].values()
            if node.get("type") == "WireGuard"
        ]
        self.assertGreaterEqual(len(wg_nodes), 1)

    def test_duplicate_node_name_across_providers(self):
        alpha = load_json("provider_http_alpha.json")
        beta = load_json("provider_http_beta.json")
        alpha_names = {p["name"] for p in alpha["proxies"]}
        beta_names = {p["name"] for p in beta["proxies"]}
        shared = alpha_names & beta_names
        self.assertIn("DE-Frankfurt-01", shared)

        alpha_ids = {p["id"] for p in alpha["proxies"] if p["name"] == "DE-Frankfurt-01"}
        beta_ids = {p["id"] for p in beta["proxies"] if p["name"] == "DE-Frankfurt-01"}
        self.assertTrue(alpha_ids.isdisjoint(beta_ids))

    def test_history_variants_extra_duplicates_and_two_targets(self):
        alpha = load_json("provider_http_alpha.json")
        by_name = {p["name"]: p for p in alpha["proxies"]}

        # Полная history (10 записей) + дубль в extra + вторая цель в extra
        de = by_name["DE-Frankfurt-01"]
        self.assertEqual(len(de["history"]), 10)
        self.assertEqual(
            de["extra"]["https://www.gstatic.com/generate_204"]["history"],
            de["history"],
        )
        self.assertGreaterEqual(len(de["extra"]), 2)
        self.assertIn("https://cp.cloudflare.com/generate_204", de["extra"])

        # Усечённая history (1..9 записей)
        nl = by_name["NL-Amsterdam-02"]
        self.assertTrue(1 <= len(nl["history"]) < 10)

        # Пустая history
        fi = by_name["FI-Helsinki-03"]
        self.assertEqual(fi["history"], [])
        self.assertFalse(fi["alive"])

    def test_quota_present_and_absent(self):
        alpha = load_json("provider_http_alpha.json")
        beta = load_json("provider_http_beta.json")
        self.assertIn("subscriptionInfo", alpha)
        for key in ("Upload", "Download", "Total", "Expire"):
            self.assertIn(key, alpha["subscriptionInfo"])
        self.assertNotIn("subscriptionInfo", beta)

    def test_no_owner_or_real_subscription_data(self):
        forbidden = [
            re.compile(r"192\.168\.10\.1"),
            re.compile(r"fonwa", re.IGNORECASE),
            re.compile(r"(vless|vmess|trojan|ss)://", re.IGNORECASE),
            re.compile(r"Bearer\s+\S+", re.IGNORECASE),
            re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", re.IGNORECASE),
        ]
        for fname in sorted(os.listdir(FIXTURES_DIR)):
            if not fname.endswith(".json"):
                continue
            with open(os.path.join(FIXTURES_DIR, fname), "r", encoding="utf-8") as fh:
                raw = fh.read()
            for pattern in forbidden:
                self.assertIsNone(
                    pattern.search(raw),
                    f"Найден запрещённый шаблон {pattern.pattern} в {fname}",
                )


suite = unittest.defaultTestLoader.loadTestsFromTestCase(MonitoringFixturesTests)
result = unittest.TextTestRunner(verbosity=2).run(suite)
sys.exit(0 if result.wasSuccessful() else 1)
PY
