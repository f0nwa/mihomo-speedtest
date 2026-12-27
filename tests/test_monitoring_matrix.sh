#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)

python3 - "$ROOT" <<'PY'
import sys
import unittest

ROOT = sys.argv[1]
sys.argv = [sys.argv[0]]
sys.path.insert(0, ROOT)

from monitoring.matrix import (
    build_compatibility_matrix,
    chain_changed,
    resolve_selector_chain,
)


class MatrixAndChainTests(unittest.TestCase):
    def _proxies(self, ai_now="DE-01"):
        return {
            "AI": {"type": "Selector", "now": ai_now, "all": ["DE-01", "NL-02", "FI-03", "DIRECT", "REJECT"]},
            "🚀 Авто по пингу": {"type": "Selector", "now": "DE-01", "all": ["DE-01", "NL-02"]},
            "AUTO-URL": {"type": "URLTest", "now": "DE-01", "all": ["DE-01", "NL-02"]},
            "DE-01": {"type": "Vless"},
            "NL-02": {"type": "Vless"},
            "FI-03": {"type": "Trojan"},
            "DIRECT": {"type": "Direct"},
        }

    def test_chain_change_shared_selector_and_unsupported_path(self):
        p1 = self._proxies("DE-01")
        p2 = self._proxies("NL-02")

        r1 = resolve_selector_chain(p1, "AI")
        r2 = resolve_selector_chain(p2, "AI")
        self.assertTrue(r1.eligible)
        self.assertTrue(r1.is_own_selector)
        self.assertNotIn("DIRECT", r1.allowed_candidates)
        self.assertNotIn("REJECT", r1.allowed_candidates)
        # Смена цепочки между снимками зафиксирована
        self.assertTrue(chain_changed(r1, r2))
        self.assertFalse(chain_changed(r1, resolve_selector_chain(p1, "AI")))

        # Общий селектор не допускается к переключению
        r_shared = resolve_selector_chain(p1, "🚀 Авто по пингу")
        self.assertFalse(r_shared.eligible)
        self.assertEqual(r_shared.reason, "shared_selector")

        # Неподдерживаемый тип группы (URLTest) отклоняется
        r_urltest = resolve_selector_chain(p1, "AUTO-URL")
        self.assertFalse(r_urltest.eligible)
        self.assertEqual(r_urltest.reason, "unsupported_type:URLTest")

    def test_matrix_prefers_full_ok_over_partial_and_respects_limits(self):
        urls = ["https://chatgpt.com", "https://claude.ai"]
        cands = ["Node-Partial", "Node-Full-Slow", "Node-Full-Fast", "Node-Fail", "Node-Skipped"]

        outcomes = {
            ("Node-Partial", urls[0]): ("ok", 50),
            ("Node-Partial", urls[1]): ("fail", None),
            ("Node-Full-Slow", urls[0]): ("ok", 180),
            ("Node-Full-Slow", urls[1]): ("ok", 200),
            ("Node-Full-Fast", urls[0]): ("ok", 70),
            ("Node-Full-Fast", urls[1]): ("ok", 90),
            ("Node-Fail", urls[0]): ("fail", None),
            ("Node-Fail", urls[1]): ("fail", None),
        }

        res = build_compatibility_matrix(
            group_name="AI",
            urls=urls,
            candidates=cands,
            probe_fn=lambda c, u: outcomes.get((c, u), ("unknown", None)),
            max_candidates=4,
            budget_s=10.0,
        )
        self.assertEqual(res.checked_candidates, 4)
        self.assertEqual(res.truncated_reason, "candidate_limit")
        # Порядок: full_ok (быстрый -> медленный), затем partial, затем fail
        self.assertEqual(
            [(r.candidate, r.status) for r in res.rows],
            [
                ("Node-Full-Fast", "full_ok"),
                ("Node-Full-Slow", "full_ok"),
                ("Node-Partial", "partial"),
                ("Node-Fail", "fail"),
            ],
        )

    def test_time_budget_leaves_unchecked_cells_unknown(self):
        clock = [0.0]

        def slow_probe(c, u):
            clock[0] += 6.0
            return ("ok", 100)

        res = build_compatibility_matrix(
            group_name="AI",
            urls=["https://chatgpt.com", "https://claude.ai"],
            candidates=["N1", "N2"],
            probe_fn=slow_probe,
            max_candidates=5,
            budget_s=5.0,
            mono_fn=lambda: clock[0],
        )
        self.assertEqual(res.truncated_reason, "time_budget")
        # Первая ячейка проверена, вторая не уложилась в бюджет -> unknown!
        self.assertEqual(res.unknown_cells, 1)
        self.assertEqual(res.rows[0].status, "partial")


suite = unittest.defaultTestLoader.loadTestsFromTestCase(MatrixAndChainTests)
result = unittest.TextTestRunner(verbosity=2).run(suite)
sys.exit(0 if result.wasSuccessful() else 1)
PY
