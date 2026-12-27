#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
FIXTURES_DIR=$ROOT/tests/fixtures/monitoring

python3 - "$ROOT" "$FIXTURES_DIR" <<'PY'
import copy
import json
import os
import sys
import unittest

ROOT = sys.argv[1]
FIXTURES_DIR = sys.argv[2]
sys.argv = [sys.argv[0]]
sys.path.insert(0, ROOT)

from monitoring.passive_parser import (
    PassiveCollector,
    parse_provider_snapshot,
    parse_rfc3339_utc_ns,
    parse_wg_proxies_snapshot,
)


def load_fixture(name):
    with open(os.path.join(FIXTURES_DIR, name), "r", encoding="utf-8") as fh:
        return json.load(fh)


class PassiveParserTests(unittest.TestCase):
    def test_different_timezones_same_instant_yield_single_key(self):
        ns1, iso1 = parse_rfc3339_utc_ns("2026-12-27T08:00:00.100000000+03:00")
        ns2, iso2 = parse_rfc3339_utc_ns("2026-12-27T05:00:00.1Z")
        ns3, iso3 = parse_rfc3339_utc_ns("2026-12-27T05:00:00.100000+00:00")
        ns4, iso4 = parse_rfc3339_utc_ns("2026-12-27T00:00:00.100000000-05:00")
        self.assertEqual(ns1, ns2)
        self.assertEqual(ns2, ns3)
        self.assertEqual(ns3, ns4)
        self.assertEqual(iso1, "2026-12-27T05:00:00.100000000Z")
        self.assertEqual(iso1, iso2)
        self.assertEqual(iso2, iso3)
        self.assertEqual(iso3, iso4)

    def test_provider_snapshot_deduplicates_extra_and_filters_foreign_delay(self):
        alpha = load_fixture("provider_http_alpha.json")
        res = parse_provider_snapshot(alpha)

        self.assertFalse(res.skipped)
        self.assertEqual(res.provider_kind, "subscription")
        self.assertIsNotNone(res.quota)
        self.assertTrue(res.quota.has_traffic_limit)
        self.assertTrue(res.quota.has_expire)

        # DE-Frankfurt-01: 10 записей (без удвоения из extra и без cloudflare extra)
        # NL-Amsterdam-02: 3 записи
        # FI-Helsinki-03: 0 записей
        self.assertEqual(len(res.events), 13)
        de_events = [e for e in res.events if e.node_name == "DE-Frankfurt-01"]
        self.assertEqual(len(de_events), 10)
        # Внеплановый /delay (112 мс на cloudflare) не попал в штатный ряд
        self.assertNotIn(112, [e.delay_ms for e in de_events])
        # Запись с delay=0 помечена ok=False
        failed = [e for e in de_events if not e.ok]
        self.assertEqual(len(failed), 1)
        self.assertEqual(failed[0].delay_ms, 0)
        self.assertTrue(all(e.quality == "verified" for e in res.events))

    def test_two_identical_polls_and_timezone_change_do_not_grow_sample(self):
        alpha = load_fixture("provider_http_alpha.json")
        collector = PassiveCollector()

        first = collector.ingest_provider(alpha)
        self.assertEqual(len(first.events), 13)
        self.assertEqual(collector.seen_count, 13)

        # Повторный идентичный обход -> 0 новых событий
        second = collector.ingest_provider(alpha)
        self.assertEqual(second.events, [])
        self.assertEqual(collector.seen_count, 13)

        # Тот же снимок, но время переведено из +03:00 в Z -> 0 новых событий
        alpha_utc = copy.deepcopy(alpha)
        for node in alpha_utc["proxies"]:
            for item in node.get("history", []):
                _, item["time"] = parse_rfc3339_utc_ns(item["time"])
            for entry in (node.get("extra") or {}).values():
                for item in entry.get("history", []):
                    _, item["time"] = parse_rfc3339_utc_ns(item["time"])
        third = collector.ingest_provider(alpha_utc)
        self.assertEqual(third.events, [])
        self.assertEqual(collector.seen_count, 13)

    def test_foreign_delay_leaked_into_base_history_is_excluded(self):
        beta = load_fixture("provider_http_beta.json")
        # Смоделируем утечку отметки внепланового /delay (215 мс) в base history
        leaked_ts = "2026-12-27T05:46:12.000000000Z"
        beta_leaked = copy.deepcopy(beta)
        beta_leaked["proxies"][1]["history"].append({"time": leaked_ts, "delay": 215})

        res = parse_provider_snapshot(beta_leaked)
        self.assertIsNone(res.quota)
        us_events = [e for e in res.events if e.node_name == "US-NewYork-02"]
        self.assertEqual(len(us_events), 1)
        self.assertEqual(us_events[0].delay_ms, 0)
        self.assertNotIn(215, [e.delay_ms for e in us_events])

    def test_explicit_excluded_manual_timestamp_is_filtered(self):
        alpha = load_fixture("provider_http_alpha.json")
        manual_ns, _ = parse_rfc3339_utc_ns("2026-12-27T08:45:00.170000000+03:00")
        res = parse_provider_snapshot(alpha, excluded_timestamps_ns={manual_ns})
        de_events = [e for e in res.events if e.node_name == "DE-Frankfurt-01"]
        self.assertEqual(len(de_events), 9)
        self.assertNotIn(manual_ns, [e.ts_utc_ns for e in de_events])

    def test_compatible_is_skipped_and_file_fast_is_tagged(self):
        compat = load_fixture("provider_compatible_group.json")
        res_compat = parse_provider_snapshot(compat)
        self.assertTrue(res_compat.skipped)
        self.assertEqual(res_compat.events, [])

        fast = load_fixture("provider_file_fast.json")
        res_fast = parse_provider_snapshot(fast)
        self.assertFalse(res_fast.skipped)
        self.assertEqual(res_fast.provider_kind, "fast")
        self.assertEqual(len(res_fast.events), 3)

    def test_duplicate_name_across_providers_kept_separate(self):
        alpha = load_fixture("provider_http_alpha.json")
        beta = load_fixture("provider_http_beta.json")
        collector = PassiveCollector()
        r1 = collector.ingest_provider(alpha)
        r2 = collector.ingest_provider(beta)
        self.assertEqual(len(r1.events), 13)
        self.assertEqual(len(r2.events), 3)
        self.assertEqual(collector.seen_count, 16)

    def test_wg_snapshot_and_ambiguous_quality(self):
        proxies_snap = load_fixture("proxies_snapshot.json")
        wg_events = parse_wg_proxies_snapshot(
            proxies_snap,
            expected_target="https://www.gstatic.com/generate_204",
        )
        self.assertEqual(len(wg_events), 3)
        self.assertTrue(all(e.provider_kind == "wg" for e in wg_events))
        # Чужой URL cloudflare (51 мс) не попал в ряд
        self.assertNotIn(51, [e.delay_ms for e in wg_events])

        ambiguous = parse_wg_proxies_snapshot(
            proxies_snap,
            expected_target="https://www.gstatic.com/generate_204",
            ambiguous_sources=True,
        )
        self.assertTrue(all(e.quality == "unknown" for e in ambiguous))


suite = unittest.defaultTestLoader.loadTestsFromTestCase(PassiveParserTests)
result = unittest.TextTestRunner(verbosity=2).run(suite)
sys.exit(0 if result.wasSuccessful() else 1)
PY
