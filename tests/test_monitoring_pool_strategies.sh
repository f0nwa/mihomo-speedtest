#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)

python3 - "$ROOT" <<'PY'
import sys
import unittest

ROOT = sys.argv[1]
sys.argv = [sys.argv[0]]
sys.path.insert(0, ROOT)

from monitoring.pool_strategies import (
    PoolCandidate,
    compare_four_strategies,
    select_fast_pool,
)
from monitoring.quality import NodeMetrics, RatingWeights


class PoolStrategiesTests(unittest.TestCase):
    def test_compare_four_strategies_mixed_subs_and_wg(self):
        cands = [
            # Быстрая, но нестабильная (uptime 70%)
            PoolCandidate("Fast-Flaky", "sub_a", "subscription", 95.0,
                          NodeMetrics(40, 70.0, 100.0, 120.0, 400.0, 20.0, 95.0)),
            # Стабильная WG-нода со средней скоростью
            PoolCandidate("WG-Stable", "wg", "wg", 60.0,
                          NodeMetrics(40, 99.8, 100.0, 45.0, 55.0, 0.2, 60.0)),
            # Стабильная нода из sub_b
            PoolCandidate("SubB-Stable", "sub_b", "subscription", 70.0,
                          NodeMetrics(40, 98.5, 100.0, 65.0, 85.0, 1.0, 70.0)),
            # Исключённая пользователем нода
            PoolCandidate("Excluded-Fast", "sub_a", "subscription", 120.0,
                          NodeMetrics(40, 99.9, 100.0, 40.0, 50.0, 0.0, 120.0), excluded=True),
        ]

        res = compare_four_strategies(
            cands,
            top_n=2,
            min_uptime_pct=95.0,
            custom_weights=RatingWeights(uptime=0.10, stability=0.10, latency=0.10, speed=0.70),
        )
        # 1. Старый режим speed выбирает строго по скорости (исключённая отфильтрована)
        self.assertEqual(res["speed"].winners, ["Fast-Flaky", "SubB-Stable"])
        # 2. stability_threshold отбрасывает Fast-Flaky (70% < 95%) -> SubB-Stable + WG-Stable
        self.assertEqual(res["stability_threshold"].winners, ["SubB-Stable", "WG-Stable"])
        self.assertEqual(res["stability_threshold"].wg_count, 1)
        self.assertEqual(res["stability_threshold"].providers_used, ["sub_b", "wg"])
        # 3. balanced ставит WG-Stable и SubB-Stable выше Fast-Flaky
        self.assertNotIn("Fast-Flaky", res["balanced"].winners)
        # 4. custom_weights с упором на скорость 70% возвращает Fast-Flaky в топ
        self.assertIn("Fast-Flaky", res["custom_weights"].winners)

    def test_small_pool_and_missing_history_fallback_safely(self):
        # Нет истории вообще -> все 4 стратегии безопасно добирают по скорости
        no_hist = [
            PoolCandidate("N1", "sub_a", "subscription", 40.0, None),
            PoolCandidate("N2", "wg", "wg", 80.0, None),
        ]
        res = compare_four_strategies(no_hist, top_n=5)
        for st_name, r in res.items():
            self.assertEqual(r.winners, ["N2", "N1"], f"failed for {st_name}")
            self.assertEqual(r.wg_count, 1)
        self.assertTrue(res["stability_threshold"].fallback_used)
        self.assertTrue(res["balanced"].fallback_used)


suite = unittest.defaultTestLoader.loadTestsFromTestCase(PoolStrategiesTests)
result = unittest.TextTestRunner(verbosity=2).run(suite)
sys.exit(0 if result.wasSuccessful() else 1)
PY
