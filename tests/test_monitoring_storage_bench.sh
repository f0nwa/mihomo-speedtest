#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)

python3 - "$ROOT" <<'PY'
import sys
import unittest

ROOT = sys.argv[1]
sys.argv = [sys.argv[0]]
sys.path.insert(0, ROOT)

from monitoring.storage_bench import bench_immutable_blocks, bench_sqlite_batch


class StorageBenchTests(unittest.TestCase):
    def test_both_formats_match_point_counts_on_same_dataset(self):
        # Быстрая проверка на 4 пакетах (2 часа) для 78 рядов
        r_blk = bench_immutable_blocks(60, 4, 10, 0, batches=4)
        r_sql = bench_sqlite_batch(60, 4, 10, 0, batches=4)

        self.assertEqual(r_blk["series_count"], 78)
        self.assertEqual(r_sql["series_count"], 78)
        self.assertEqual(r_blk["points"], r_sql["points"])
        self.assertEqual(r_blk["verify_counts"], r_sql["verify_counts"])
        self.assertGreater(r_blk["disk_bytes"], 0)
        self.assertGreater(r_sql["disk_bytes"], 0)
        # Неизменяемые блоки пишут ровно свой сжатый размер без усиления записи
        self.assertEqual(r_blk["written_bytes"], r_blk["disk_bytes"])
        self.assertLess(r_blk["written_bytes"], r_sql["written_bytes"])


suite = unittest.defaultTestLoader.loadTestsFromTestCase(StorageBenchTests)
result = unittest.TextTestRunner(verbosity=2).run(suite)
sys.exit(0 if result.wasSuccessful() else 1)
PY
