#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)

python3 - "$ROOT" <<'PY'
import sys
import unittest

ROOT = sys.argv[1]
sys.argv = [sys.argv[0]]
sys.path.insert(0, ROOT)

from monitoring.services import (
    ServiceHistoryTracker,
    compute_group_status,
    resolve_group_interval,
)


class ServiceHistoryTests(unittest.TestCase):
    def test_ai_group_partial_when_chatgpt_ok_and_claude_fail(self):
        tr = ServiceHistoryTracker(allow_direct=False)
        tr.register_group(
            "AI",
            [("ChatGPT", "https://chatgpt.com"), ("Claude", "https://claude.ai")],
            mode="frequent",
            compare_mode="on_outage",
        )
        tr.record_sample("AI", "https://chatgpt.com", route="DE-01", ts_s=1000, status="ok", delay_ms=110)
        tr.record_sample("AI", "https://claude.ai", route="DE-01", ts_s=1000, status="fail", delay_ms=0)

        snap = tr.snapshot(primary_route_by_group={"AI": "DE-01"})
        self.assertEqual(len(snap), 1)
        self.assertEqual(snap[0]["group"], "AI")
        self.assertEqual(snap[0]["status"], "partial")
        by_lbl = {t["label"]: t for t in snap[0]["targets"]}
        self.assertEqual(by_lbl["ChatGPT"]["status"], "ok")
        self.assertEqual(by_lbl["Claude"]["status"], "fail")

    def test_missing_data_cell_never_yields_ok(self):
        # Нет данных у одного из адресов -> partial_unknown (НЕ ok!)
        self.assertEqual(compute_group_status(["ok", "unknown"]), "partial_unknown")
        self.assertEqual(compute_group_status(["unknown", "unknown"]), "unknown")
        self.assertEqual(compute_group_status([]), "unknown")
        self.assertEqual(compute_group_status(["ok", "ok"]), "ok")

        # Неизвестный/пустой status в record_sample всегда сохраняется как unknown
        tr = ServiceHistoryTracker()
        tr.register_group("AI", [("ChatGPT", "https://chatgpt.com"), ("Claude", "https://claude.ai")])
        tr.record_sample("AI", "https://chatgpt.com", route="DE-01", ts_s=1000, status="ok", delay_ms=90)
        tr.record_sample("AI", "https://claude.ai", route="DE-01", ts_s=1000, status=None, delay_ms=None)
        snap = tr.snapshot()
        self.assertEqual(snap[0]["status"], "partial_unknown")

    def test_route_comparison_keeps_series_separate_and_blocks_direct_by_default(self):
        tr = ServiceHistoryTracker(allow_direct=False)
        tr.register_group("YouTube", [("YouTube", "https://www.youtube.com")], mode="normal", compare_mode="always")
        self.assertTrue(tr.record_sample("YouTube", "https://www.youtube.com", route="DE-01", ts_s=100, status="ok", delay_ms=70))
        self.assertTrue(tr.record_sample("YouTube", "https://www.youtube.com", route="NL-02", ts_s=100, status="fail"))
        # DIRECT запрещён по умолчанию
        self.assertFalse(tr.record_sample("YouTube", "https://www.youtube.com", route="DIRECT", ts_s=100, status="ok", delay_ms=20))

        snap = tr.snapshot(primary_route_by_group={"YouTube": "DE-01"})
        routes = snap[0]["targets"][0]["routes"]
        self.assertIn("DE-01", routes)
        self.assertIn("NL-02", routes)
        self.assertNotIn("DIRECT", routes)

    def test_group_modes_intervals(self):
        self.assertEqual(resolve_group_interval("inherit", 300), 300)
        self.assertEqual(resolve_group_interval("frequent"), 60)
        self.assertEqual(resolve_group_interval("normal"), 300)
        self.assertEqual(resolve_group_interval("rare"), 900)
        self.assertIsNone(resolve_group_interval("manual"))

    def test_custom_service_targets_add_remove_restore_and_mode(self):
        import os
        import tempfile
        from monitoring.services import (
            load_effective_service_plan,
            mutate_service_targets,
            normalize_service_url,
        )

        self.assertEqual(normalize_service_url("facebook.com"), ("facebook.com", "https://facebook.com"))
        with self.assertRaises(ValueError):
            normalize_service_url("ftp://example.com")
        with self.assertRaises(ValueError):
            normalize_service_url("bad host")

        with tempfile.TemporaryDirectory() as tmp:
            tsv = os.path.join(tmp, "services.tsv")
            with open(tsv, "w", encoding="utf-8") as fh:
                fh.write("svc\tmeta\tMeta\tsocial\ncheck\tmeta\thttps://www.instagram.com\n")
            data_dir = os.path.join(tmp, "data")

            plan = mutate_service_targets(data_dir, tsv_path=tsv, action="add", group_name="Meta", raw_url="facebook.com")
            urls = [u for _, u in plan["Meta"]["targets"]]
            self.assertEqual(urls, ["https://www.instagram.com", "https://facebook.com"])

            plan = mutate_service_targets(data_dir, tsv_path=tsv, action="set_mode", group_name="Meta", mode="frequent")
            self.assertEqual(plan["Meta"]["mode"], "frequent")

            plan = mutate_service_targets(data_dir, tsv_path=tsv, action="remove", group_name="Meta", raw_url="https://www.instagram.com")
            self.assertEqual([u for _, u in plan["Meta"]["targets"]], ["https://facebook.com"])
            self.assertEqual(plan["Meta"]["disabled_urls"], ["https://www.instagram.com"])

            plan = mutate_service_targets(data_dir, tsv_path=tsv, action="restore_builtin", group_name="Meta")
            self.assertEqual([u for _, u in plan["Meta"]["targets"]], ["https://www.instagram.com", "https://facebook.com"])

            # Новая пользовательская группа вне services.default.tsv
            plan = mutate_service_targets(data_dir, tsv_path=tsv, action="add", group_name="other", raw_url="https://archive.org")
            self.assertIn("other", plan)
            self.assertEqual(load_effective_service_plan(tsv, data_dir)["other"]["targets"], [("archive.org", "https://archive.org")])

    def test_discover_service_suggestions_filters_noise_and_existing(self):
        import os
        import tempfile
        from monitoring.services import discover_service_suggestions, mutate_service_targets

        with tempfile.TemporaryDirectory() as tmp:
            cfg = os.path.join(tmp, "config.yaml")
            with open(cfg, "w", encoding="utf-8") as fh:
                fh.write(
                    "proxy-groups:\n"
                    "  - name: AI\n"
                    "  - name: other\n"
                    "rules:\n"
                    "  - DOMAIN-SUFFIX,archive.org,other\n"
                    "  - DOMAIN-SUFFIX,deezer.com,other\n"
                    "  - DOMAIN-SUFFIX,firebase-settings.crashlytics.com,other\n"
                    "  - DOMAIN-SUFFIX,example.com,DIRECT\n"
                )
            data_dir = os.path.join(tmp, "data")
            mutate_service_targets(data_dir, tsv_path=None, action="add", group_name="other", raw_url="archive.org")

            suggs = {g["group"]: g["suggestions"] for g in discover_service_suggestions(config_yaml=cfg, data_dir=data_dir)}
            self.assertIn("AI", suggs)
            self.assertTrue(any("gemini.google.com" in s["url"] for s in suggs["AI"]))
            self.assertIn("other", suggs)
            other_urls = [s["url"] for s in suggs["other"]]
            self.assertIn("https://deezer.com", other_urls)
            # Уже добавленный archive.org и шумный crashlytics не предлагаются
            self.assertNotIn("https://archive.org", other_urls)
            self.assertFalse(any("crashlytics" in u for u in other_urls))

    def test_resolve_group_route_icons_and_routes_storage(self):
        import os
        import tempfile
        from monitoring.services import (
            load_service_icons,
            load_service_routes,
            resolve_group_route,
            save_service_routes,
        )

        proxies = {
            "AI": {"now": "Fast"},
            "Fast": {"now": "DE-01"},
            "Discord": {"now": "DIRECT"},
            "Ads": {"now": "REJECT"},
            "LoopA": {"now": "LoopB"},
            "LoopB": {"now": "LoopA"},
        }
        self.assertEqual(resolve_group_route(proxies, "AI"), ("DE-01", None))
        self.assertEqual(resolve_group_route(proxies, "Discord"), (None, "DIRECT"))
        self.assertEqual(resolve_group_route(proxies, "Ads"), (None, "REJECT"))
        self.assertEqual(resolve_group_route(proxies, "LoopA"), (None, None))
        self.assertEqual(resolve_group_route(proxies, "Missing"), (None, None))

        with tempfile.TemporaryDirectory() as tmp:
            tsv = os.path.join(tmp, "services.tsv")
            with open(tsv, "w", encoding="utf-8") as fh:
                fh.write(
                    "svc\tai\tAI\tplatforms\n"
                    "icon\tai\thttps://example.org/ai-default.png\n"
                    "svc\tdiscord\tDiscord\tsocial\n"
                    "icon\tdiscord\thttps://example.org/discord.png\n"
                )
            cfg = os.path.join(tmp, "config.yaml")
            with open(cfg, "w", encoding="utf-8") as fh:
                fh.write(
                    "proxy-groups:\n"
                    "  - name: AI\n"
                    "    icon: https://example.org/ai-custom.png\n"
                    "  - name: CustomGroup\n"
                    "    icon: 'https://example.org/custom.svg'\n"
                )
            icons = load_service_icons(tsv, cfg)
            self.assertEqual(icons["AI"], "https://example.org/ai-custom.png")
            self.assertEqual(icons["Discord"], "https://example.org/discord.png")
            self.assertEqual(icons["CustomGroup"], "https://example.org/custom.svg")

            save_service_routes(tmp, {"AI": {"kind": "proxy", "route": "DE-01"}, "Discord": {"kind": "direct", "route": "DIRECT"}})
            loaded = load_service_routes(tmp)
            self.assertEqual(loaded["AI"]["kind"], "proxy")
            self.assertEqual(loaded["Discord"]["kind"], "direct")
            self.assertEqual(loaded["Discord"]["route"], "DIRECT")

    def test_custom_config_service_group_deepseek_and_route_chain(self):
        import os, tempfile
        from monitoring.services import (
            load_effective_service_plan,
            resolve_group_route_chain,
            save_service_routes,
            load_service_routes,
        )
        proxies = {
            "DeepSeek": {"now": "⚡ Быстрый пул"},
            "⚡ Быстрый пул": {"now": "[sub1] DE-01"},
            "[sub1] DE-01": {"type": "VLESS"},
        }
        leaf, non_proxy, chain = resolve_group_route_chain(proxies, "DeepSeek")
        self.assertEqual(leaf, "[sub1] DE-01")
        self.assertIsNone(non_proxy)
        self.assertEqual(chain, ["⚡ Быстрый пул", "[sub1] DE-01"])

        with tempfile.TemporaryDirectory() as tmp:
            tsv = os.path.join(tmp, "services.default.tsv")
            with open(tsv, "w", encoding="utf-8") as fh:
                fh.write("svc\tai\tAI\tplatforms\ncheck\tai\tchatgpt\thttps://chatgpt.com\n")
            cfg = os.path.join(tmp, "config.yaml")
            with open(cfg, "w", encoding="utf-8") as fh:
                fh.write(
                    "proxy-groups:\n"
                    "  # --- SERVICE_GROUPS:BEGIN ---\n"
                    "  - name: DeepSeek\n"
                    "    icon: https://example.org/deepseek.png\n"
                    "  # --- SERVICE_GROUPS:END ---\n"
                )
            plan = load_effective_service_plan(tsv, tmp, config_yaml=cfg)
            self.assertIn("DeepSeek", plan)
            urls = [u for _, u in plan["DeepSeek"]["targets"]]
            self.assertIn("https://chat.deepseek.com", urls)
            self.assertIn("https://api.deepseek.com", urls)

            save_service_routes(tmp, {"DeepSeek": {"kind": "proxy", "route": leaf, "chain": chain}})
            loaded = load_service_routes(tmp)
            self.assertEqual(loaded["DeepSeek"]["chain"], ["⚡ Быстрый пул", "[sub1] DE-01"])

    def test_probe_direct_delay_http_codes(self):
        from http.server import BaseHTTPRequestHandler, HTTPServer
        import threading
        from monitoring.services import probe_direct_delay

        class Handler(BaseHTTPRequestHandler):
            def do_HEAD(self):
                code = 200 if self.path == "/ok" else (405 if self.path == "/mna" else 403)
                self.send_response(code)
                self.end_headers()
            def log_message(self, *args):
                pass

        srv = HTTPServer(("127.0.0.1", 0), Handler)
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            base = f"http://127.0.0.1:{srv.server_address[1]}"
            ok1, ms1 = probe_direct_delay(f"{base}/ok", timeout_ms=2000)
            self.assertTrue(ok1)
            self.assertIsInstance(ms1, int)
            self.assertGreaterEqual(ms1, 1)

            ok2, ms2 = probe_direct_delay(f"{base}/mna", timeout_ms=2000)
            self.assertTrue(ok2)
            self.assertIsInstance(ms2, int)

            ok3, ms3 = probe_direct_delay(f"{base}/deny", timeout_ms=2000)
            self.assertFalse(ok3)
            self.assertIsNone(ms3)

            ok4, ms4 = probe_direct_delay("not-a-url", timeout_ms=2000)
            self.assertIsNone(ok4)
            self.assertIsNone(ms4)
        finally:
            srv.shutdown()
            srv.server_close()


suite = unittest.defaultTestLoader.loadTestsFromTestCase(ServiceHistoryTests)
result = unittest.TextTestRunner(verbosity=2).run(suite)
sys.exit(0 if result.wasSuccessful() else 1)
PY
