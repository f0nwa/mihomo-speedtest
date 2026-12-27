#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
TEST_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/mst-pool-sel-test.XXXXXX")
trap 'rm -rf "$TEST_ROOT"' EXIT INT TERM

# 1. Старая вкладка «Доступность» в Статистике сохранена до отдельного решения
grep -q "label: 'Доступность'" "$ROOT/web/stats_app_stats.js"

python3 - "$ROOT" "$TEST_ROOT" <<'PY'
import os
import sys
import unittest

ROOT = sys.argv[1]
TEST_ROOT = sys.argv[2]
sys.argv = [sys.argv[0]]
sys.path.insert(0, ROOT)

from monitoring.api import read_pool_strategy, read_worker_status
from monitoring.pool_strategies import PoolCandidate, load_selected_strategy, select_fast_pool
from monitoring.quality import NodeMetrics


class PoolSelectionIntegrationTests(unittest.TestCase):
    def test_default_strategy_is_speed_and_explicit_env_switches_strategy(self):
        env_path = os.path.join(TEST_ROOT, "monitoring.env")
        # Без настройки всегда исходная стратегия speed
        self.assertEqual(load_selected_strategy(env_path), "speed")

        # Явный выбор владельца через monitoring.env
        with open(env_path, "w", encoding="utf-8") as fh:
            fh.write("MONITORING_ENABLE=0\nMONITORING_POOL_STRATEGY=balanced\n")
        self.assertEqual(load_selected_strategy(env_path), "balanced")

        api_info = read_pool_strategy(env_path=env_path)
        self.assertEqual(api_info["selected"], "balanced")
        self.assertTrue(api_info["legacy_availability_preserved"])

        # При выключенной службе (MONITORING_ENABLE=0) статус читается и не ломает доступ
        st = read_worker_status(
            data_dir=os.path.join(TEST_ROOT, "data"),
            runtime_dir=os.path.join(TEST_ROOT, "rt"),
            env_path=env_path,
        )
        self.assertEqual(st["state"], "stopped")
        self.assertFalse(st["enabled"])

        # Отбор не трогает боевые группы (чистая функция)
        cands = [
            PoolCandidate("Fast-Bad", "sub_a", "subscription", 90.0, NodeMetrics(30, 60.0, 100.0, 150.0, 400.0, 25.0, 90.0)),
            PoolCandidate("Good-Node", "sub_a", "subscription", 65.0, NodeMetrics(30, 99.5, 100.0, 55.0, 70.0, 0.5, 65.0)),
        ]
        res = select_fast_pool(cands, top_n=1, strategy=load_selected_strategy(env_path))
        self.assertEqual(res.winners, ["Good-Node"])


suite = unittest.defaultTestLoader.loadTestsFromTestCase(PoolSelectionIntegrationTests)
result = unittest.TextTestRunner(verbosity=2).run(suite)
sys.exit(0 if result.wasSuccessful() else 1)
PY
