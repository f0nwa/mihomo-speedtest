#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)

python3 - "$ROOT" <<'PY'
import sys
import unittest

ROOT = sys.argv[1]
sys.argv = [sys.argv[0]]
sys.path.insert(0, ROOT)

from monitoring.quality import (
    NodeMetrics,
    compute_node_rating,
    detect_degradation,
)


class QualityAndDegradationTests(unittest.TestCase):
    def test_insufficient_sample_returns_no_rating(self):
        m = NodeMetrics(sample_count=4, uptime_pct=100.0, coverage_pct=100.0, median_ms=50.0, p95_ms=60.0)
        res = compute_node_rating(m, min_samples=10)
        self.assertEqual(res.status, "insufficient_data")
        self.assertIsNone(res.score)

    def test_observation_gaps_do_not_penalize_rating(self):
        full_cov = NodeMetrics(sample_count=50, uptime_pct=99.0, coverage_pct=100.0, median_ms=80.0, p95_ms=100.0, error_rate_pct=1.0, speed_mbit=60.0)
        half_cov = NodeMetrics(sample_count=50, uptime_pct=99.0, coverage_pct=50.0, median_ms=80.0, p95_ms=100.0, error_rate_pct=1.0, speed_mbit=60.0)
        r1 = compute_node_rating(full_cov)
        r2 = compute_node_rating(half_cov)
        self.assertEqual(r1.status, "ok")
        self.assertEqual(r1.score, r2.score)
        self.assertTrue(any("Покрытие" in line for line in r2.explanation))

    def test_degradation_detected_against_own_baseline_and_target_mismatch_guarded(self):
        base = NodeMetrics(sample_count=40, uptime_pct=99.5, coverage_pct=98.0, median_ms=70.0, p95_ms=95.0, target="url-a")
        good = NodeMetrics(sample_count=20, uptime_pct=99.0, coverage_pct=95.0, median_ms=82.0, p95_ms=110.0, target="url-a")
        slow = NodeMetrics(sample_count=20, uptime_pct=91.0, coverage_pct=95.0, median_ms=160.0, p95_ms=260.0, target="url-a")
        diff_t = NodeMetrics(sample_count=20, uptime_pct=91.0, coverage_pct=95.0, median_ms=160.0, p95_ms=260.0, target="url-b")

        self.assertFalse(detect_degradation(base, good).degraded)
        deg = detect_degradation(base, slow)
        self.assertTrue(deg.degraded)
        self.assertEqual(len(deg.reasons), 2)
        self.assertEqual(detect_degradation(base, diff_t).status, "target_mismatch")


suite = unittest.defaultTestLoader.loadTestsFromTestCase(QualityAndDegradationTests)
result = unittest.TextTestRunner(verbosity=2).run(suite)
sys.exit(0 if result.wasSuccessful() else 1)
PY
