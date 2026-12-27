#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)

python3 - "$ROOT" <<'PY'
import sys
import unittest

ROOT = sys.argv[1]
sys.argv = [sys.argv[0]]
sys.path.insert(0, ROOT)

from monitoring.tools_report import (
    ToolResult,
    build_diagnostic_report,
    export_report_json,
    run_local_tool,
)


class ToolsAndReportTests(unittest.TestCase):
    def test_report_export_strips_all_tokens_passwords_and_subscription_urls(self):
        secret_sub = "https://sub.provider.example/get?token=abc123SECRET"
        bot_token = "123456789:AAHfakeTelegramBotTokenXYZ123456"
        bearer = "myBearerSecretToken999"
        vless_uri = "vless://11111111-2222-3333-4444-555555555555@1.2.3.4:443?security=reality#DE-01"

        report = build_diagnostic_report(
            worker_status={
                "state": "ok",
                "secret": "controller-secret-42",
                "password": "admin-password-77",
                "last_error": f"Authorization: Bearer {bearer}; failed {secret_sub}",
            },
            subscriptions=[
                {"name": "sub_a", "url": secret_sub, "active_count": 39},
            ],
            incidents=[
                {"id": "inc-1", "summary": f"Webhook error for {bot_token} and {vless_uri}"},
            ],
            tool_results=[
                ToolResult("ping", "1.1.1.1", "router_local", "ok", 12, "Ping OK"),
            ],
            known_secrets=[secret_sub, "controller-secret-42"],
        )
        exported = export_report_json(report, known_secrets=[secret_sub])

        for forbidden in (
            "controller-secret-42",
            "admin-password-77",
            "abc123SECRET",
            bot_token,
            bearer,
            "11111111-2222-3333-4444-555555555555",
            secret_sub,
        ):
            self.assertNotIn(forbidden, exported)
        self.assertIn("[REDACTED]", exported)
        self.assertIn("router_local", exported)

    def test_local_traceroute_missing_binary_and_bad_host(self):
        r1 = run_local_tool("traceroute", "1.1.1.1", which_fn=lambda _b: None)
        self.assertEqual(r1.status, "unsupported")
        self.assertEqual(r1.probe_location, "router_local")

        r2 = run_local_tool("traceroute", "1.1.1.1; rm -rf /")
        self.assertEqual(r2.status, "fail")


suite = unittest.defaultTestLoader.loadTestsFromTestCase(ToolsAndReportTests)
result = unittest.TextTestRunner(verbosity=2).run(suite)
sys.exit(0 if result.wasSuccessful() else 1)
PY
