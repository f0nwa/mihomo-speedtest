#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)

python3 - "$ROOT" <<'PY'
import sys
import unittest

ROOT = sys.argv[1]
sys.argv = [sys.argv[0]]
sys.path.insert(0, ROOT)

from monitoring.passive_parser import (
    PassiveCollector,
    detect_generation_change,
    parse_provider_snapshot,
    parse_rfc3339_utc_ns,
)


TARGET_A = "http://127.0.0.1:54921/target-a"
TARGET_B = "http://127.0.0.1:54921/target-b"


def make_provider_payload(nodes, test_url=TARGET_A, updated_at="2026-12-27T11:01:44Z"):
    return {
        "name": "sub_iso",
        "type": "Proxy",
        "vehicleType": "HTTP",
        "testUrl": test_url,
        "updatedAt": updated_at,
        "proxies": nodes,
    }


class CoreBehaviorTests(unittest.TestCase):
    def test_manual_delay_on_other_target_does_not_pollute_extra_target_series(self):
        # Точная модель ответа Mihomo v1.19.34 после /healthcheck?url=target-b
        # и /group/TEST/delay?url=target-b: в корневом history смешаны оба URL,
        # но в extra[TARGET_A] только проверки TARGET_A.
        payload = make_provider_payload([
            {
                "id": "iso-id-01",
                "name": "Prov-Node",
                "type": "Http",
                "alive": True,
                "history": [
                    {"time": "2026-12-27T11:02:10.49404848Z", "delay": 15},
                    {"time": "2026-12-27T11:02:11.751636865Z", "delay": 99},
                    {"time": "2026-12-27T11:02:12.170385557Z", "delay": 105},
                ],
                "extra": {
                    TARGET_A: {
                        "alive": True,
                        "history": [
                            {"time": "2026-12-27T11:02:10.49404848Z", "delay": 15},
                        ],
                    },
                    TARGET_B: {
                        "alive": True,
                        "history": [
                            {"time": "2026-12-27T11:02:11.751636865Z", "delay": 99},
                            {"time": "2026-12-27T11:02:12.170385557Z", "delay": 105},
                        ],
                    },
                },
            }
        ])
        res = parse_provider_snapshot(payload)
        self.assertEqual(len(res.events), 1)
        self.assertEqual(res.events[0].delay_ms, 15)
        self.assertEqual(res.events[0].quality, "verified")

    def test_mixed_base_history_without_extra_target_is_marked_unknown(self):
        # Если extra[TARGET_A] отсутствует, но в extra есть чужой TARGET_B,
        # корневой history мог быть смешан; чужие отметки отбрасываются, а
        # оставшиеся помечаются quality="unknown".
        payload = make_provider_payload([
            {
                "id": "iso-id-02",
                "name": "Prov-Node",
                "type": "Http",
                "alive": True,
                "history": [
                    {"time": "2026-12-27T11:02:10.000000000Z", "delay": 20},
                    {"time": "2026-12-27T11:02:11.000000000Z", "delay": 88},
                ],
                "extra": {
                    TARGET_B: {
                        "alive": True,
                        "history": [
                            {"time": "2026-12-27T11:02:11.000000000Z", "delay": 88},
                        ],
                    }
                },
            }
        ])
        res = parse_provider_snapshot(payload)
        self.assertEqual(len(res.events), 1)
        self.assertEqual(res.events[0].delay_ms, 20)
        self.assertEqual(res.events[0].quality, "unknown")

    def test_manual_delay_on_same_target_excluded_by_timestamp_or_marked_unknown(self):
        # На Mihomo v1.19.34 ручной /delay на тот же TARGET_A попадает в
        # extra[TARGET_A] неотличимо от штатного health-check.
        ts_sched = "2026-12-27T11:02:10.49404848Z"
        ts_manual = "2026-12-27T11:02:11.962116326Z"
        payload = make_provider_payload([
            {
                "id": "iso-id-03",
                "name": "Prov-Node",
                "type": "Http",
                "alive": True,
                "history": [
                    {"time": ts_sched, "delay": 15},
                    {"time": ts_manual, "delay": 45},
                ],
                "extra": {
                    TARGET_A: {
                        "alive": True,
                        "history": [
                            {"time": ts_sched, "delay": 15},
                            {"time": ts_manual, "delay": 45},
                        ],
                    }
                },
            }
        ])
        # Свой ручной запуск известен -> исключаем по ts_utc_ns
        manual_ns, _ = parse_rfc3339_utc_ns(ts_manual)
        res_clean = parse_provider_snapshot(payload, excluded_timestamps_ns={manual_ns})
        self.assertEqual(len(res_clean.events), 1)
        self.assertEqual(res_clean.events[0].delay_ms, 15)
        self.assertEqual(res_clean.events[0].quality, "verified")

        # Сторонний неразличимый источник -> помечаем quality="unknown"
        res_amb = parse_provider_snapshot(payload, ambiguous_sources=True)
        self.assertEqual(len(res_amb.events), 2)
        self.assertTrue(all(e.quality == "unknown" for e in res_amb.events))

    def test_generation_change_detection_for_update_rename_and_restart(self):
        gen0 = ["id-a-1", "id-b-1"]
        # Первый снимок
        self.assertEqual(detect_generation_change([], gen0), (False, "initial"))
        # PUT update без изменений -> id сохранены
        self.assertEqual(detect_generation_change(gen0, ["id-a-1", "id-b-1"]), (False, "unchanged"))
        # Переименование одной ноды / смена порта / рестарт ядра -> все id новые
        gen1 = ["id-a-2", "id-b-2"]
        self.assertEqual(detect_generation_change(gen0, gen1), (True, "recreated"))
        # Частичное изменение (например, в другом типе провайдера)
        self.assertEqual(detect_generation_change(gen0, ["id-a-1", "id-b-2"]), (True, "partial_change"))
        # Пустой аварийный ответ не считается сменой поколения
        self.assertEqual(detect_generation_change(gen0, []), (False, "empty_snapshot"))

    def test_rename_and_restart_do_not_merge_distinct_ids_in_collector(self):
        collector = PassiveCollector()
        p1 = make_provider_payload([
            {
                "id": "gen1-node-a",
                "name": "Node-A",
                "type": "Http",
                "alive": True,
                "history": [{"time": "2026-12-27T11:01:44Z", "delay": 12}],
                "extra": {
                    TARGET_A: {
                        "alive": True,
                        "history": [{"time": "2026-12-27T11:01:44Z", "delay": 12}],
                    }
                },
            }
        ], updated_at="2026-12-27T11:01:44Z")
        p2 = make_provider_payload([
            {
                "id": "gen2-node-a-renamed",
                "name": "Node-A-Renamed",
                "type": "Http",
                "alive": True,
                "history": [{"time": "2026-12-27T11:01:46Z", "delay": 14}],
                "extra": {
                    TARGET_A: {
                        "alive": True,
                        "history": [{"time": "2026-12-27T11:01:46Z", "delay": 14}],
                    }
                },
            }
        ], updated_at="2026-12-27T11:01:46Z")

        r1 = collector.ingest_provider(p1, generation="1")
        r2 = collector.ingest_provider(p2, generation="2")
        self.assertEqual(len(r1.events), 1)
        self.assertEqual(len(r2.events), 1)
        self.assertNotEqual(r1.events[0].node_id, r2.events[0].node_id)
        self.assertEqual(r1.events[0].generation, "1")
        self.assertEqual(r2.events[0].generation, "2")


suite = unittest.defaultTestLoader.loadTestsFromTestCase(CoreBehaviorTests)
result = unittest.TextTestRunner(verbosity=2).run(suite)
sys.exit(0 if result.wasSuccessful() else 1)
PY
