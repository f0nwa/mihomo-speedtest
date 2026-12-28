#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
TEST_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/mst-retention-test.XXXXXX")
trap 'rm -rf "$TEST_ROOT"' EXIT INT TERM

python3 - "$ROOT" "$TEST_ROOT" <<'PY'
import os
import sys
import unittest

ROOT = sys.argv[1]
TEST_ROOT = sys.argv[2]
sys.argv = [sys.argv[0]]
sys.path.insert(0, ROOT)

from monitoring.retention import (
    IncidentRecord,
    IncidentStore,
    RetentionPolicy,
    RollupStore,
    SEC_PER_DAY,
    STEP_1D,
    STEP_1H,
    STEP_5M,
    aggregate_points_to_buckets,
    exact_percentile,
    rollup_buckets,
    run_retention_cycle,
)
from monitoring.storage import BlockStore, RawPoint


BASE_DAY = 1766793600  # 2025-12-27T00:00:00Z (ровно граница суток UTC)


class RetentionAndAggregationTests(unittest.TestCase):
    def _make_stores(self, name):
        base = os.path.join(TEST_ROOT, name)
        tmp_dir = os.path.join(base, "tmp")
        os.makedirs(tmp_dir, exist_ok=True)
        raw = BlockStore(os.path.join(base, "raw"), tmp_dir=tmp_dir, min_free_bytes=0)
        rollup = RollupStore(os.path.join(base, "rollup"), tmp_dir=tmp_dir)
        inc = IncidentStore(os.path.join(base, "incidents"), tmp_dir=tmp_dir)
        return raw, rollup, inc

    def test_hour_windows_merge_with_older_history_without_full_day_in_memory(self):
        import tracemalloc
        raw, rollup, inc = self._make_stores("windows")
        rollup.upsert_buckets("5m", aggregate_points_to_buckets([
            RawPoint(1, BASE_DAY, 25, True),
            RawPoint(1, BASE_DAY + 3600, 999, True),
        ], STEP_5M))
        for h in range(1, 24):
            raw.append_many(RawPoint(sid, BASE_DAY + h * 3600 + t, 40, True)
                            for sid in range(1, 51) for t in range(0, 3600, 300))
            self.assertTrue(raw.flush().ok)
        tracemalloc.start()
        try:
            for _ in range(2):
                run_retention_cycle(raw, rollup, inc, now_s=BASE_DAY + SEC_PER_DAY,
                                    policy=RetentionPolicy.profile_full())
            peak = tracemalloc.get_traced_memory()[1]
        finally:
            tracemalloc.stop()
        day = rollup.read_buckets("1d", BASE_DAY, BASE_DAY, series_id=1)[0]
        self.assertEqual((day.ok_count, day.sum_ms), (277, 11065))
        self.assertLess(peak, 8 * 1024 * 1024)

    def test_truncated_partition_keeps_expired_source_blocks(self):
        raw, rollup, inc = self._make_stores("truncated")
        raw.append(RawPoint(1, BASE_DAY, 50, True))
        self.assertTrue(raw.flush().ok)
        run_retention_cycle(raw, rollup, inc, now_s=BASE_DAY, policy=RetentionPolicy())
        path = rollup._partition_path("5m", BASE_DAY)
        with open(path, "r+b") as fh:
            fh.truncate(os.path.getsize(path) - 1)
        import zlib
        with self.assertRaises((ValueError, zlib.error)):
            run_retention_cycle(raw, rollup, inc, now_s=BASE_DAY + 2 * SEC_PER_DAY,
                                policy=RetentionPolicy())
        self.assertEqual(len(raw.blocks), 1)

    def test_day_boundary_split_and_no_double_count_on_repeat(self):
        raw, rollup, inc = self._make_stores("boundary")
        # 2 точки за 23:55 и 23:59 первого дня, 2 точки за 00:00 и 00:04 второго дня
        pts = [
            RawPoint(1, BASE_DAY + SEC_PER_DAY - 300, 80, True),
            RawPoint(1, BASE_DAY + SEC_PER_DAY - 60, 90, True),
            RawPoint(1, BASE_DAY + SEC_PER_DAY, 100, True),
            RawPoint(1, BASE_DAY + SEC_PER_DAY + 240, 110, True),
        ]
        raw.append_many(pts)
        self.assertTrue(raw.flush().ok)

        policy = RetentionPolicy.profile_full()
        now_s = BASE_DAY + SEC_PER_DAY + 600

        # Первый прогон агрегации
        run_retention_cycle(raw, rollup, inc, now_s=now_s, policy=policy)
        # Повторный прогон агрегации на тех же данных
        run_retention_cycle(raw, rollup, inc, now_s=now_s, policy=policy)

        d1 = rollup.read_buckets("1d", BASE_DAY, BASE_DAY + 2 * SEC_PER_DAY)
        self.assertEqual(len(d1), 2)
        self.assertEqual(d1[0].bucket_start_s, BASE_DAY)
        self.assertEqual(d1[1].bucket_start_s, BASE_DAY + SEC_PER_DAY)
        # Отсутствие двойного счёта после повторного запуска: по 2 точки в каждых сутках
        self.assertEqual(d1[0].ok_count, 2)
        self.assertEqual(d1[0].sum_ms, 170)
        self.assertEqual(d1[1].ok_count, 2)
        self.assertEqual(d1[1].sum_ms, 210)

    def test_retention_boundaries_1d_7d_30d_90d_and_180d_incidents(self):
        raw, rollup, inc = self._make_stores("boundaries")
        policy = RetentionPolicy.profile_full()

        # Текущее время - BASE_DAY + 200 дней
        now_s = BASE_DAY + 200 * SEC_PER_DAY

        # Сырые блоки: один старше 1 дня (day 197), один свежий (day 200)
        raw.append(RawPoint(1, BASE_DAY + 197 * SEC_PER_DAY + 60, 50, True))
        self.assertTrue(raw.flush().ok)
        raw.append(RawPoint(1, BASE_DAY + 200 * SEC_PER_DAY - 60, 55, True))
        self.assertTrue(raw.flush().ok)

        # Исторические бакеты для проверки 7, 30 и 90 дней:
        # 5m: day 192 (старше 7 д) и day 194 (внутри 7 д)
        b_5m_old = aggregate_points_to_buckets(
            [RawPoint(1, BASE_DAY + 192 * SEC_PER_DAY + 300, 60, True)], STEP_5M
        )
        b_5m_new = aggregate_points_to_buckets(
            [RawPoint(1, BASE_DAY + 194 * SEC_PER_DAY + 300, 65, True)], STEP_5M
        )
        rollup.upsert_buckets("5m", b_5m_old + b_5m_new)

        # 1h: day 169 (старше 30 д) и day 171 (внутри 30 д)
        b_1h_old = aggregate_points_to_buckets(
            [RawPoint(1, BASE_DAY + 169 * SEC_PER_DAY + 3600, 70, True)], STEP_1H
        )
        b_1h_new = aggregate_points_to_buckets(
            [RawPoint(1, BASE_DAY + 171 * SEC_PER_DAY + 3600, 75, True)], STEP_1H
        )
        rollup.upsert_buckets("1h", b_1h_old + b_1h_new)

        # 1d: day 109 (старше 90 д) и day 111 (внутри 90 д)
        b_1d_old = aggregate_points_to_buckets(
            [RawPoint(1, BASE_DAY + 109 * SEC_PER_DAY + 100, 80, True)], STEP_1D
        )
        b_1d_new = aggregate_points_to_buckets(
            [RawPoint(1, BASE_DAY + 111 * SEC_PER_DAY + 100, 85, True)], STEP_1D
        )
        rollup.upsert_buckets("1d", b_1d_old + b_1d_new)

        # Инциденты:
        # - закрытый 185 дней назад (удаляется)
        # - закрытый 170 дней назад (остаётся)
        # - открытый 195 дней назад (остаётся, так как не закрыт!)
        inc.upsert(IncidentRecord(
            "inc-old-closed", BASE_DAY + 14 * SEC_PER_DAY, BASE_DAY + 14 * SEC_PER_DAY + 30,
            BASE_DAY + 15 * SEC_PER_DAY, "node", "warn", "Старый закрытый"
        ))
        inc.upsert(IncidentRecord(
            "inc-fresh-closed", BASE_DAY + 29 * SEC_PER_DAY, BASE_DAY + 29 * SEC_PER_DAY + 30,
            BASE_DAY + 30 * SEC_PER_DAY, "service", "crit", "Актуальный закрытый"
        ))
        inc.upsert(IncidentRecord(
            "inc-old-open", BASE_DAY + 5 * SEC_PER_DAY, BASE_DAY + 5 * SEC_PER_DAY + 30,
            None, "infra", "crit", "Давний открытый"
        ))

        res = run_retention_cycle(raw, rollup, inc, now_s=now_s, policy=policy)
        self.assertEqual(res["pruned_raw"], 1)
        self.assertEqual(len(raw.blocks), 1)

        # Проверяем, что day 197 из удалённого raw-блока успел сохраниться в 5m/1h/1d
        d1_days = [b.bucket_start_s for b in rollup.read_buckets("1d", 0, now_s + SEC_PER_DAY)]
        self.assertIn(BASE_DAY + 197 * SEC_PER_DAY, d1_days)
        self.assertNotIn(BASE_DAY + 109 * SEC_PER_DAY, d1_days)
        self.assertIn(BASE_DAY + 111 * SEC_PER_DAY, d1_days)

        h1_days = {b.bucket_start_s // SEC_PER_DAY for b in rollup.read_buckets("1h", 0, now_s + SEC_PER_DAY)}
        self.assertNotIn((BASE_DAY + 169 * SEC_PER_DAY) // SEC_PER_DAY, h1_days)
        self.assertIn((BASE_DAY + 171 * SEC_PER_DAY) // SEC_PER_DAY, h1_days)

        m5_days = {b.bucket_start_s // SEC_PER_DAY for b in rollup.read_buckets("5m", 0, now_s + SEC_PER_DAY)}
        self.assertNotIn((BASE_DAY + 192 * SEC_PER_DAY) // SEC_PER_DAY, m5_days)
        self.assertIn((BASE_DAY + 194 * SEC_PER_DAY) // SEC_PER_DAY, m5_days)

        kept_inc = [r.incident_id for r in inc.load_all()]
        self.assertEqual(res["pruned_incidents"], 1)
        self.assertEqual(kept_inc, ["inc-old-open", "inc-fresh-closed"])

    def test_p95_from_merged_histograms_matches_raw_sample_closely(self):
        # 288 точек за сутки с непрерывным распределением задержек 50..420 мс
        delays = []
        pts = []
        for i in range(288):
            frac = i / 287.0
            # Плавный рост к хвосту (квадратичный профиль типичных задержек)
            d = int(55 + 90 * frac + 260 * (frac ** 4))
            delays.append(d)
            pts.append(RawPoint(1, BASE_DAY + i * 300, d, True))

        exact_p95 = exact_percentile(delays, 0.95)
        b_1d_direct = aggregate_points_to_buckets(pts, STEP_1D)
        b_5m = aggregate_points_to_buckets(pts, STEP_5M)
        b_1h = rollup_buckets(b_5m, STEP_1H)
        b_1d = rollup_buckets(b_1h, STEP_1D)
        self.assertEqual(len(b_1d), 1)

        # Объединение гистограмм 5m -> 1h -> 1d даёт тот же P95, что и прямой расчёт
        self.assertAlmostEqual(b_1d[0].p95_ms, b_1d_direct[0].p95_ms, places=9)
        self.assertEqual(b_1d[0].hist, b_1d_direct[0].hist)

        # Относительное отклонение гистограммного P95 от точного < 10%
        agg_p95 = b_1d[0].p95_ms
        self.assertIsNotNone(agg_p95)
        rel_err = abs(agg_p95 - exact_p95) / exact_p95
        self.assertLess(
            rel_err,
            0.10,
            f"P95 гистограммы ({agg_p95:.1f}) слишком далёк от точного ({exact_p95:.1f})",
        )


suite = unittest.defaultTestLoader.loadTestsFromTestCase(RetentionAndAggregationTests)
result = unittest.TextTestRunner(verbosity=2).run(suite)
sys.exit(0 if result.wasSuccessful() else 1)
PY
