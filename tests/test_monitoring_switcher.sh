#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
TEST_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/mst-switch-test.XXXXXX")
trap 'rm -rf "$TEST_ROOT"' EXIT INT TERM

python3 - "$ROOT" "$TEST_ROOT" <<'PY'
import os
import sys
import unittest

ROOT = sys.argv[1]
TEST_ROOT = sys.argv[2]
sys.argv = [sys.argv[0]]
sys.path.insert(0, ROOT)

from monitoring.matrix import resolve_selector_chain
from monitoring.switcher import SafeSelectorSwitcher


class SafeSelectorSwitcherTests(unittest.TestCase):
    def _make(self, name, *, now_box=None, cfg_box=None):
        now_box = now_box or [1000.0]
        cfg_box = cfg_box or ["cfg-v1"]
        proxies = {
            "AI": {"type": "Selector", "now": "Node-Old", "all": ["Node-Old", "Node-New", "Node-External", "DIRECT"]},
            "🚀 Авто по пингу": {"type": "Selector", "now": "Node-Old", "all": ["Node-Old", "Node-New"]},
            "AUTO": {"type": "URLTest", "now": "Node-Old", "all": ["Node-Old", "Node-New"]},
            "Node-Old": {"type": "Vless"},
            "Node-New": {"type": "Vless"},
            "Node-External": {"type": "Vless"},
        }

        def put_fn(group, node):
            if group in proxies and node in proxies[group].get("all", []):
                proxies[group]["now"] = node
                return True
            return False

        sw = SafeSelectorSwitcher(
            os.path.join(TEST_ROOT, name),
            get_proxies_fn=lambda: proxies,
            put_selector_fn=put_fn,
            config_id_fn=lambda: cfg_box[0],
            now_fn=lambda: now_box[0],
        )
        return sw, proxies, now_box, cfg_box

    def test_requires_explicit_confirm_and_own_selector_only(self):
        sw, proxies, _, _ = self._make("explicit")
        # Без explicit_confirm -> отказ
        r1 = sw.switch(group_name="AI", target_node="Node-New", explicit_confirm=False)
        self.assertFalse(r1.ok)
        self.assertEqual(r1.reason, "explicit_confirm_required")
        self.assertEqual(proxies["AI"]["now"], "Node-Old")

        # Общий селектор и URLTest -> отказ
        self.assertFalse(sw.switch(group_name="🚀 Авто по пингу", target_node="Node-New", explicit_confirm=True).ok)
        self.assertFalse(sw.switch(group_name="AUTO", target_node="Node-New", explicit_confirm=True).ok)

        # Невозможность проверки старого маршрута -> until_recovery запрещён
        self.assertNotIn("until_recovery", sw.available_durations(can_verify_previous=False))
        r_unver = sw.switch(
            group_name="AI",
            target_node="Node-New",
            duration_mode="until_recovery",
            can_verify_previous=False,
            explicit_confirm=True,
        )
        self.assertFalse(r_unver.ok)
        self.assertEqual(r_unver.reason, "cannot_verify_previous_route")

    def test_timer_revert_and_chain_change_guard(self):
        sw, proxies, now_box, _ = self._make("timer")
        prev_chain = resolve_selector_chain(proxies, "AI")
        # Переключение с таймером 30m
        r = sw.switch(
            group_name="AI",
            target_node="Node-New",
            duration_mode="30m",
            explicit_confirm=True,
            expected_chain=prev_chain,
        )
        self.assertTrue(r.ok)
        self.assertEqual(proxies["AI"]["now"], "Node-New")

        # Пока таймер не вышел -> не возвращаем
        now_box[0] += 1000
        self.assertEqual(sw.evaluate_due_reverts(), [])
        self.assertEqual(proxies["AI"]["now"], "Node-New")

        # Таймер вышел -> безопасный возврат на Node-Old
        now_box[0] += 900
        res_list = sw.evaluate_due_reverts()
        self.assertEqual(len(res_list), 1)
        self.assertTrue(res_list[0].ok)
        self.assertEqual(proxies["AI"]["now"], "Node-Old")

    def test_external_choice_conflict_is_not_overwritten(self):
        sw, proxies, now_box, _ = self._make("conflict")
        r = sw.switch(group_name="AI", target_node="Node-New", duration_mode="30m", explicit_confirm=True)
        self.assertTrue(r.ok)

        # Чужой клиент (например Zashboard) сменил выбор на Node-External
        proxies["AI"]["now"] = "Node-External"
        now_box[0] += 2000
        res_list = sw.evaluate_due_reverts()
        self.assertEqual(len(res_list), 1)
        self.assertFalse(res_list[0].ok)
        self.assertEqual(res_list[0].reason, "external_choice_changed")
        # Чужой выбор не затёрт!
        self.assertEqual(proxies["AI"]["now"], "Node-External")

    def test_removed_candidate_and_config_restart_conflict(self):
        sw, proxies, now_box, cfg_box = self._make("removed")
        r = sw.switch(group_name="AI", target_node="Node-New", duration_mode="30m", explicit_confirm=True)
        self.assertTrue(r.ok)

        # Прежний кандидат удалён из группы
        proxies["AI"]["all"] = ["Node-New", "Node-External"]
        rev = sw.revert(r.intent.intent_id)
        self.assertFalse(rev.ok)
        self.assertEqual(rev.reason, "previous_candidate_missing")

        # Смена конфига также фиксирует конфликт
        sw2, proxies2, _, cfg2 = self._make("cfgchange")
        r2 = sw2.switch(group_name="AI", target_node="Node-New", duration_mode="1h", explicit_confirm=True)
        self.assertTrue(r2.ok)
        cfg2[0] = "cfg-v2"
        rev2 = sw2.revert(r2.intent.intent_id)
        self.assertFalse(rev2.ok)
        self.assertEqual(rev2.reason, "config_changed")

    def test_manual_permanent_switch_supports_direct_reject_and_supersedes_timer(self):
        now_box = [1000.0]
        proxies = {
            "Discord": {
                "type": "Selector",
                "now": "DIRECT",
                "all": ["DIRECT", "REJECT", "⚡ Быстрый пул", "Node-1"],
            },
            "⚡ Быстрый пул": {"type": "URLTest", "now": "Node-1", "all": ["Node-1"]},
            "Node-1": {"type": "Vless"},
        }

        def put_fn(group, node):
            if group in proxies and node in proxies[group].get("all", []):
                proxies[group]["now"] = node
                return True
            return False

        sw = SafeSelectorSwitcher(
            os.path.join(TEST_ROOT, "manual_perm"),
            get_proxies_fn=lambda: proxies,
            put_selector_fn=put_fn,
            allow_direct=True,
            allow_reject=True,
            now_fn=lambda: now_box[0],
        )
        # Сначала временное переключение на 30m
        r1 = sw.switch(group_name="Discord", target_node="Node-1", duration_mode="30m", explicit_confirm=True)
        self.assertTrue(r1.ok)
        self.assertEqual(r1.intent.state, "active")

        # Затем постоянное переключение на группу (как в Zashboard) снимает старый таймер
        r2 = sw.switch(group_name="Discord", target_node="⚡ Быстрый пул", duration_mode="manual", explicit_confirm=True)
        self.assertTrue(r2.ok)
        self.assertEqual(r2.intent.state, "manual")
        self.assertEqual(proxies["Discord"]["now"], "⚡ Быстрый пул")

        # Даже после истечения 30 минут старый таймер не откатывает постоянный выбор
        now_box[0] += 3600
        self.assertEqual(sw.evaluate_due_reverts(), [])
        self.assertEqual(proxies["Discord"]["now"], "⚡ Быстрый пул")

        # Обратное переключение на DIRECT и REJECT также работает
        r3 = sw.switch(group_name="Discord", target_node="DIRECT", duration_mode="manual", explicit_confirm=True)
        self.assertTrue(r3.ok)
        self.assertEqual(proxies["Discord"]["now"], "DIRECT")
        r4 = sw.switch(group_name="Discord", target_node="REJECT", duration_mode="manual", explicit_confirm=True)
        self.assertTrue(r4.ok)
        self.assertEqual(proxies["Discord"]["now"], "REJECT")


suite = unittest.defaultTestLoader.loadTestsFromTestCase(SafeSelectorSwitcherTests)
result = unittest.TextTestRunner(verbosity=2).run(suite)
sys.exit(0 if result.wasSuccessful() else 1)
PY
