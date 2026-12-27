#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)

python3 - "$ROOT" <<'PY'
import sys
import unittest

ROOT = sys.argv[1]
sys.argv = [sys.argv[0]]
sys.path.insert(0, ROOT)

from monitoring.intervals import (
    Observation,
    STATE_DOWN,
    STATE_UNKNOWN,
    STATE_UP,
    TimeInterval,
    build_intervals,
    compute_availability,
)


MIN = 60.0


class IntervalsTests(unittest.TestCase):
    def test_tz_reference_example_exact_percentages(self):
        # Пример из ТЗ и архитектуры за сутки (1440 мин):
        # 30 мин нет интернета, 10 мин не работает ядро,
        # 20 мин нет данных, 15 мин не работает нода.
        # Ожидается: нода 98.91%, соединение 96.13%, покрытие ноды 95.83%.
        day_s = 1440.0 * MIN
        intervals = [
            TimeInterval(0.0, 30.0 * MIN, STATE_UNKNOWN),       # нет интернета
            TimeInterval(30.0 * MIN, 40.0 * MIN, STATE_UNKNOWN),  # не работает ядро
            TimeInterval(40.0 * MIN, 60.0 * MIN, STATE_UNKNOWN),  # нет данных (пробел)
            TimeInterval(60.0 * MIN, 75.0 * MIN, STATE_DOWN),     # простой ноды
            TimeInterval(75.0 * MIN, day_s, STATE_UP),            # нода работает
        ]
        global_outages = [
            (0.0, 30.0 * MIN),
            (30.0 * MIN, 40.0 * MIN),
        ]
        summary = compute_availability(
            intervals, 0.0, day_s, global_outages=global_outages
        )
        self.assertAlmostEqual(summary.node_known_s, 1380.0 * MIN)
        self.assertAlmostEqual(summary.conn_known_s, 1420.0 * MIN)
        self.assertEqual(round(summary.node_uptime_pct, 2), 98.91)
        self.assertEqual(round(summary.conn_uptime_pct, 2), 96.13)
        self.assertEqual(round(summary.node_coverage_pct, 2), 95.83)

    def test_clock_jump_breaks_interval(self):
        # 3 наблюдения с шагом 60 с по mono_s, но между 1 и 2 системные часы
        # прыгнули вперёд на 600 с -> интервал 1..2 разрывается в unknown.
        obs = [
            Observation(ts_utc_s=1000.0, mono_s=10.0, ok=True),
            Observation(ts_utc_s=1660.0, mono_s=70.0, ok=True),
            Observation(ts_utc_s=1720.0, mono_s=130.0, ok=True),
        ]
        ivs = build_intervals(obs, 1000.0, 1780.0, freshness_s=120.0)
        # Интервал после 1000 разорван (0 с), участок [1000, 1660) -> unknown,
        # участок [1660, 1780) -> up (60 с между 1660 и 1720 + 60 с до 1780).
        summary = compute_availability(ivs, 1000.0, 1780.0)
        self.assertAlmostEqual(summary.node_up_s, 120.0)
        self.assertAlmostEqual(summary.unknown_s, 660.0)

        # Обратный скачок часов (UTC ушёл назад) тоже разрывает интервал
        obs_back = [
            Observation(ts_utc_s=2000.0, mono_s=10.0, ok=True),
            Observation(ts_utc_s=1900.0, mono_s=70.0, ok=True),
            Observation(ts_utc_s=1960.0, mono_s=130.0, ok=True),
        ]
        ivs_back = build_intervals(obs_back, 1900.0, 2060.0, freshness_s=120.0)
        summary_back = compute_availability(ivs_back, 1900.0, 2060.0)
        self.assertAlmostEqual(summary_back.node_up_s, 160.0)

    def test_missing_eleven_observations_creates_unknown_gap(self):
        # Штатный шаг 300 с, срок свежести 450 с.
        # Отсутствуют 11 наблюдений (пропуск 12 * 300 = 3600 с между 0 и 3600).
        obs = [
            Observation(ts_utc_s=0.0, mono_s=0.0, ok=True),
            Observation(ts_utc_s=3600.0, mono_s=3600.0, ok=True),
            Observation(ts_utc_s=3900.0, mono_s=3900.0, ok=True),
        ]
        ivs = build_intervals(obs, 0.0, 4200.0, freshness_s=450.0)
        # [0, 450) up, [450, 3600) unknown (3150 с), [3600, 4200) up (600 с)
        summary = compute_availability(ivs, 0.0, 4200.0)
        self.assertAlmostEqual(summary.node_up_s, 1050.0)
        self.assertAlmostEqual(summary.unknown_s, 3150.0)
        self.assertAlmostEqual(summary.node_uptime_pct, 100.0)
        self.assertAlmostEqual(summary.node_coverage_pct, 25.0)

    def test_restart_cuts_previous_interval(self):
        obs = [
            Observation(ts_utc_s=0.0, mono_s=0.0, ok=True),
            Observation(ts_utc_s=300.0, mono_s=300.0, ok=True),
        ]
        # Рестарт на 100 с обрезает первый интервал в 100 с; [100, 300) -> unknown
        ivs = build_intervals(
            obs, 0.0, 600.0, freshness_s=450.0, restart_times_s=[100.0]
        )
        summary = compute_availability(ivs, 0.0, 600.0)
        self.assertAlmostEqual(summary.node_up_s, 400.0)
        self.assertAlmostEqual(summary.unknown_s, 200.0)

    def test_overlap_with_global_outage_does_not_double_count(self):
        # Нода в простое [1000, 2500) (1500 с), глобальный сбой [1500, 2000) (500 с).
        # Всё окно [0, 3000): [0, 1000) up, [1000, 2500) down, [2500, 3000) up.
        ivs = [
            TimeInterval(0.0, 1000.0, STATE_UP),
            TimeInterval(1000.0, 2500.0, STATE_DOWN),
            TimeInterval(2500.0, 3000.0, STATE_UP),
        ]
        summary = compute_availability(
            ivs, 0.0, 3000.0, global_outages=[(1500.0, 2000.0), (1700.0, 1900.0)]
        )
        self.assertAlmostEqual(summary.global_outage_s, 500.0)
        self.assertAlmostEqual(summary.node_down_s, 1000.0)
        self.assertAlmostEqual(summary.node_known_s, 2500.0)
        # Простой соединения = 1000 + 500 = 1500 с (без двойного счёта!)
        self.assertAlmostEqual(summary.conn_down_s, 1500.0)
        self.assertAlmostEqual(summary.conn_known_s, 3000.0)
        self.assertAlmostEqual(summary.node_uptime_pct, 60.0)
        self.assertAlmostEqual(summary.conn_uptime_pct, 50.0)

    def test_zero_denominator_returns_none(self):
        # Полностью неизвестное окно -> uptime None, покрытие 0%
        ivs = build_intervals([], 0.0, 3600.0, freshness_s=300.0)
        s1 = compute_availability(ivs, 0.0, 3600.0)
        self.assertIsNone(s1.node_uptime_pct)
        self.assertIsNone(s1.conn_uptime_pct)
        self.assertAlmostEqual(s1.node_coverage_pct, 0.0)

        # Пустое окно присутствия -> все проценты None
        s2 = compute_availability([], 1000.0, 1000.0)
        self.assertIsNone(s2.node_uptime_pct)
        self.assertIsNone(s2.conn_uptime_pct)
        self.assertIsNone(s2.node_coverage_pct)

        # Всё окно покрыто глобальным сбоем -> у ноды знаменатель 0 (None),
        # у соединения знаменатель > 0 (0.0% доступности)
        s3 = compute_availability(
            [TimeInterval(0.0, 600.0, STATE_DOWN)],
            0.0,
            600.0,
            global_outages=[(0.0, 600.0)],
        )
        self.assertIsNone(s3.node_uptime_pct)
        self.assertAlmostEqual(s3.conn_uptime_pct, 0.0)
        self.assertAlmostEqual(s3.node_coverage_pct, 0.0)

    def test_unknown_quality_observations_excluded_from_known_time(self):
        obs = [
            Observation(ts_utc_s=0.0, mono_s=0.0, ok=True, quality="unknown"),
            Observation(ts_utc_s=300.0, mono_s=300.0, ok=True, quality="verified"),
        ]
        ivs = build_intervals(obs, 0.0, 600.0, freshness_s=300.0)
        summary = compute_availability(ivs, 0.0, 600.0)
        self.assertAlmostEqual(summary.node_up_s, 300.0)
        self.assertAlmostEqual(summary.unknown_s, 300.0)
        self.assertAlmostEqual(summary.node_coverage_pct, 50.0)


suite = unittest.defaultTestLoader.loadTestsFromTestCase(IntervalsTests)
result = unittest.TextTestRunner(verbosity=2).run(suite)
sys.exit(0 if result.wasSuccessful() else 1)
PY
