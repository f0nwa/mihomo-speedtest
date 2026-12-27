#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
TEST_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/mst-prefs-test.XXXXXX")
trap 'rm -rf "$TEST_ROOT"' EXIT INT TERM

python3 - "$ROOT" "$TEST_ROOT" <<'PY'
import os
import sys
import unittest

ROOT = sys.argv[1]
TEST_ROOT = sys.argv[2]
sys.argv = [sys.argv[0]]
sys.path.insert(0, ROOT)

from monitoring.node_prefs import NodePrefsStore


class NodePrefsTests(unittest.TestCase):
    def test_bulk_actions_expiry_archive_return_and_identity_conflict(self):
        clock = [1000.0]
        store = NodePrefsStore(os.path.join(TEST_ROOT, "prefs"), now_fn=lambda: clock[0])

        # 1. Массовые действия: метка, избранное, временное исключение на 1800 с
        n = store.bulk_apply(
            ["sub_a-1", "sub_a-2"],
            "add_tag",
            value="gaming",
            fingerprints={"sub_a-1": "fp-1", "sub_a-2": "fp-2"},
        )
        self.assertEqual(n, 2)
        store.bulk_apply(["sub_a-1"], "set_favorite", value=True)
        store.bulk_apply(["sub_a-1"], "set_priority", value=10)
        store.bulk_apply(["sub_a-1"], "set_note", value="Низкий пинг вечером")
        store.bulk_apply(["sub_a-1"], "exclude", duration_s=1800)

        p1, conflict = store.get_effective("sub_a-1", server_fingerprint="fp-1")
        self.assertFalse(conflict)
        self.assertTrue(p1.excluded)
        self.assertTrue(p1.favorite)
        self.assertIn("gaming", p1.tags)

        # 2. Истечение срока временного исключения
        clock[0] = 3000.0
        p1_after, conflict2 = store.get_effective("sub_a-1", server_fingerprint="fp-1")
        self.assertFalse(conflict2)
        self.assertFalse(p1_after.excluded)
        # Избранное, метка и приоритет при возвращении из архива сохранились!
        self.assertTrue(p1_after.favorite)
        self.assertEqual(p1_after.priority, 10)

        # 3. Конфликт идентичности (другой отпечаток сервера) -> настройки не применяются!
        p_conf, is_conflict = store.get_effective("sub_a-1", server_fingerprint="fp-OTHER")
        self.assertTrue(is_conflict)
        self.assertIsNone(p_conf)


suite = unittest.defaultTestLoader.loadTestsFromTestCase(NodePrefsTests)
result = unittest.TextTestRunner(verbosity=2).run(suite)
sys.exit(0 if result.wasSuccessful() else 1)
PY
