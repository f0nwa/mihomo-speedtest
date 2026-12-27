#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
TEST_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/mst-storage-test.XXXXXX")
trap 'chmod -R u+w "$TEST_ROOT" 2>/dev/null || true; rm -rf "$TEST_ROOT"' EXIT INT TERM

python3 - "$ROOT" "$TEST_ROOT" <<'PY'
import errno
import os
import stat
import sys
import unittest
from unittest import mock

ROOT = sys.argv[1]
TEST_ROOT = sys.argv[2]
sys.argv = [sys.argv[0]]
sys.path.insert(0, ROOT)

from monitoring.storage import BlockStore, RawPoint


class BlockStoreResilienceTests(unittest.TestCase):
    def _make_dirs(self, name):
        base = os.path.join(TEST_ROOT, name)
        data_dir = os.path.join(base, "data")
        tmp_dir = os.path.join(base, "tmp")
        os.makedirs(data_dir, exist_ok=True)
        os.makedirs(tmp_dir, exist_ok=True)
        return data_dir, tmp_dir

    def test_interrupted_write_preserves_buffer_and_previous_blocks(self):
        data_dir, tmp_dir = self._make_dirs("interrupted")
        store = BlockStore(data_dir, tmp_dir=tmp_dir, min_free_bytes=0)

        store.append(RawPoint(1, 1000, 50, True))
        r1 = store.flush()
        self.assertTrue(r1.ok)

        # Имитируем обрыв на этапе os.replace
        store.append(RawPoint(1, 1300, 60, True))
        with mock.patch("os.replace", side_effect=OSError(errno.EIO, "Simulated crash")):
            r2 = store.flush()
        self.assertFalse(r2.ok)
        self.assertEqual(store.status()["buffer_points"], 1)
        # Недописанных .tmp не осталось
        self.assertEqual([f for f in os.listdir(data_dir) if ".tmp" in f], [])

        # Брошенный .tmp от внешнего аварийного падения убирается при перезапуске
        stale_tmp = os.path.join(data_dir, ".raw_000002_1300_1300.mstb.tmp.99999")
        with open(stale_tmp, "wb") as fh:
            fh.write(b"partial-garbage")

        # Повторный flush проходит успешно и сохраняет буфер
        r3 = store.flush()
        self.assertTrue(r3.ok)
        self.assertEqual(store.status()["buffer_points"], 0)

        reopened = BlockStore(data_dir, tmp_dir=tmp_dir, min_free_bytes=0)
        self.assertFalse(os.path.exists(stale_tmp))
        pts = reopened.read_range(0, 2000)
        self.assertEqual([p.ts_s for p in pts], [1000, 1300])

    def test_enospc_and_low_disk_space_keep_history_and_buffer(self):
        data_dir, tmp_dir = self._make_dirs("enospc")
        store = BlockStore(data_dir, tmp_dir=tmp_dir, min_free_bytes=0)
        store.append(RawPoint(1, 1000, 40, True))
        self.assertTrue(store.flush().ok)

        # 1. Отказ по резерву свободного места
        low_store = BlockStore(
            data_dir,
            tmp_dir=tmp_dir,
            min_free_bytes=10 * 1024 * 1024,
            disk_usage_fn=lambda _p: (100000, 99900, 100),
        )
        low_store.append(RawPoint(1, 1300, 45, True))
        res_low = low_store.flush()
        self.assertFalse(res_low.ok)
        self.assertIn("Недостаточно свободного места", res_low.error)
        self.assertEqual(low_store.status()["buffer_points"], 1)

        # 2. Реальный ENOSPC на записи
        store.append(RawPoint(1, 1600, 55, True))
        real_open = open

        def failing_open(path, mode="r", *args, **kwargs):
            if "w" in mode and str(path).startswith(store.data_dir):
                raise OSError(errno.ENOSPC, "No space left on device")
            return real_open(path, mode, *args, **kwargs)

        with mock.patch("builtins.open", side_effect=failing_open):
            res_nospc = store.flush()
        self.assertFalse(res_nospc.ok)
        self.assertEqual(store.status()["buffer_points"], 1)
        # Предыдущая история читается
        pts = store.read_range(0, 2000, include_buffer=False)
        self.assertEqual([p.ts_s for p in pts], [1000])

    def test_read_only_directory_fails_flush_but_allows_reading(self):
        data_dir, tmp_dir = self._make_dirs("readonly")
        store = BlockStore(data_dir, tmp_dir=tmp_dir, min_free_bytes=0)
        store.append(RawPoint(2, 2000, 70, True))
        self.assertTrue(store.flush().ok)

        os.chmod(data_dir, stat.S_IRUSR | stat.S_IXUSR)
        try:
            # Если тест запущен от root, chmod 0500 не блокирует запись; тогда
            # проверяем через EROFS, иначе - реальный отказ ФС.
            if os.geteuid() == 0:
                store.append(RawPoint(2, 2300, 75, True))
                with mock.patch("os.replace", side_effect=OSError(errno.EROFS, "Read-only file system")):
                    res = store.flush()
            else:
                store.append(RawPoint(2, 2300, 75, True))
                res = store.flush()
            self.assertFalse(res.ok)
            self.assertEqual(store.status()["buffer_points"], 1)

            # Новый экземпляр в read-only каталоге успешно читает старые блоки
            ro_store = BlockStore(data_dir, tmp_dir=tmp_dir, min_free_bytes=0)
            pts = ro_store.read_range(0, 3000, include_buffer=False)
            self.assertEqual([p.ts_s for p in pts], [2000])
        finally:
            os.chmod(data_dir, stat.S_IRWXU)

    def test_restart_and_corrupted_last_block_still_reads_previous_history(self):
        data_dir, tmp_dir = self._make_dirs("corrupt")
        store = BlockStore(data_dir, tmp_dir=tmp_dir, min_free_bytes=0)

        store.append(RawPoint(3, 1000, 30, True))
        store.append(RawPoint(3, 1300, 35, True))
        r1 = store.flush()
        self.assertTrue(r1.ok)

        store.append(RawPoint(3, 1600, 40, False))
        r2 = store.flush()
        self.assertTrue(r2.ok)

        # Портим последний блок (переворачиваем байты в сжатом теле)
        with open(r2.block_path, "r+b") as fh:
            content = bytearray(fh.read())
            content[-1] ^= 0xFF
            fh.seek(0)
            fh.write(content)

        # Повторный запуск на том же каталоге
        restarted = BlockStore(data_dir, tmp_dir=tmp_dir, min_free_bytes=0)
        self.assertEqual(len(restarted.corrupted_blocks), 1)
        self.assertEqual(restarted.corrupted_blocks[0][0], r2.block_path)
        self.assertEqual(len(restarted.blocks), 1)

        # Вся предыдущая исправная история читается
        pts = restarted.read_range(0, 5000)
        self.assertEqual([p.ts_s for p in pts], [1000, 1300])

        # Последующая запись не перезаписывает старые и битый блок, seq растёт
        restarted.append(RawPoint(3, 1900, 28, True))
        r3 = restarted.flush()
        self.assertTrue(r3.ok)
        self.assertNotEqual(r3.block_path, r1.block_path)
        self.assertNotEqual(r3.block_path, r2.block_path)
        pts2 = restarted.read_range(0, 5000)
        self.assertEqual([p.ts_s for p in pts2], [1000, 1300, 1900])

    def test_buffer_overflow_caps_memory_and_counts_drops(self):
        data_dir, tmp_dir = self._make_dirs("overflow")
        store = BlockStore(data_dir, tmp_dir=tmp_dir, max_buffer_points=10, min_free_bytes=0)
        for i in range(15):
            store.append(RawPoint(1, 1000 + i * 60, 50, True))
        st = store.status()
        self.assertLessEqual(st["buffer_points"], 10)
        self.assertGreaterEqual(st["dropped_points"], 5)
        self.assertGreaterEqual(st["buffer_overflows"], 1)


suite = unittest.defaultTestLoader.loadTestsFromTestCase(BlockStoreResilienceTests)
result = unittest.TextTestRunner(verbosity=2).run(suite)
sys.exit(0 if result.wasSuccessful() else 1)
PY
