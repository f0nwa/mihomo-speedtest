#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)

python3 - "$ROOT" <<'PY'
import sys
import unittest

ROOT = sys.argv[1]
sys.argv = [sys.argv[0]]
sys.path.insert(0, ROOT)

from monitoring.notifications import (
    ChannelRules,
    ExternalNotifier,
    NotificationEvent,
    NotificationQueue,
    QuietHours,
    TelegramConfig,
    WebhookConfig,
)


class InternalNotificationsTests(unittest.TestCase):
    def test_deduplication_quiet_hours_offline_recovery_and_daily_summary(self):
        hour_box = [14]  # 14:00 (не тихие часы)
        q = NotificationQueue(
            max_queue=20,
            quiet_hours=QuietHours(enabled=True, start_hour=23, end_hour=7),
            hour_fn=lambda _ts: hour_box[0],
        )

        e1 = NotificationEvent("inc-1", "opened", "AI", "service", "crit", 1000, "AI недоступен")
        # 1. Первое событие проходит, повтор по тому же (event_id, transition) отклоняется
        self.assertEqual(q.enqueue(e1), (True, "ready"))
        self.assertEqual(q.enqueue(e1), (False, "duplicate"))

        # Переход "resolved" для того же event_id разрешён
        e1_res = NotificationEvent("inc-1", "resolved", "AI", "service", "info", 1200, "AI восстановлен")
        self.assertEqual(q.enqueue(e1_res), (True, "ready"))

        # 2. Тихие часы (02:00) -> откладывается, затем сводится в один дайджест
        hour_box[0] = 2
        e2 = NotificationEvent("inc-2", "opened", "DE-01", "node", "warn", 2000, "Нода DE-01 недоступна")
        self.assertEqual(q.enqueue(e2), (True, "deferred_quiet"))
        digest_q = q.flush_deferred_digest(reason="quiet_hours_ended")
        self.assertIsNotNone(digest_q)
        self.assertIn("DE-01", digest_q.body)

        # 3. Отсутствие связи -> события копятся, при восстановлении выдаётся объединённый отчёт
        hour_box[0] = 12
        q.set_link_online(False)
        e3 = NotificationEvent("inc-3", "opened", "internet", "infra", "crit", 3000, "Нет интернета")
        e4 = NotificationEvent("inc-3", "resolved", "internet", "infra", "info", 3600, "Интернет восстановлен")
        self.assertEqual(q.enqueue(e3), (True, "deferred_offline"))
        self.assertEqual(q.enqueue(e4), (True, "deferred_offline"))
        digest_net = q.set_link_online(True)
        self.assertIsNotNone(digest_net)
        self.assertIn("2", digest_net.title)

        # 4. Ежедневная сводка
        daily = q.build_daily_summary(incidents_opened=3, incidents_active=0, nodes_total=165, nodes_alive=150, now_s=86400)
        self.assertEqual(daily.transition, "daily_summary")
        self.assertIn("150/165", daily.title)

    def test_telegram_and_webhook_disabled_by_default_rules_errors_and_secret_masking(self):
        import http.server
        import json
        import threading

        received = []
        fail_mode = [False]

        class MockReceiver(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                body = self.rfile.read(length).decode("utf-8", "replace")
                received.append((self.path, json.loads(body)))
                if fail_mode[0]:
                    self.send_response(500)
                    self.end_headers()
                    return
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'{"ok":true}')
            def log_message(self, fmt, *args):
                pass

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), MockReceiver)
        port = srv.server_address[1]
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            tg_token = "987654321:AAHsecretMockTokenForTest123456"
            wh_url = f"http://127.0.0.1:{port}/hook?token=whSecret999"

            # 1. По умолчанию оба канала выключены -> 0 запросов
            default_n = ExternalNotifier()
            ev = NotificationEvent("e1", "opened", "AI", "service", "crit", 1000, "AI down")
            self.assertEqual(default_n.dispatch(ev), [])
            self.assertEqual(len(received), 0)

            # 2. Включённые каналы с правилами и сокрытием секретов
            tg_cfg = TelegramConfig(
                enabled=True,
                bot_token=tg_token,
                chat_id="100500",
                api_base=f"http://127.0.0.1:{port}",
                rules=ChannelRules(severities=("crit",), muted_objects=("MutedNode",)),
            )
            wh_cfg = WebhookConfig(enabled=True, url=wh_url, secret_header="hdr-secret-77")
            self.assertNotIn(tg_token, repr(tg_cfg))
            self.assertNotIn(wh_url, repr(wh_cfg))
            self.assertNotIn("hdr-secret-77", repr(wh_cfg))
            self.assertNotIn(tg_token, str(tg_cfg.public_dict()))

            notifier = ExternalNotifier(telegram=tg_cfg, webhook=wh_cfg)
            # Заглушённый объект не уходит в Telegram
            ev_muted = NotificationEvent("e2", "opened", "MutedNode", "node", "crit", 1001, "Muted")
            res_m = {r.channel: r for r in notifier.dispatch(ev_muted)}
            self.assertFalse(res_m["telegram"].sent)
            self.assertEqual(res_m["telegram"].reason, "filtered_by_rules")
            self.assertTrue(res_m["webhook"].sent)

            # Тест без explicit_action=True не отправляется!
            r_no = notifier.send_test("telegram", explicit_action=False)
            self.assertFalse(r_no.sent)
            self.assertEqual(r_no.reason, "explicit_action_required")

            # Тест с explicit_action=True доставляется
            r_yes = notifier.send_test("telegram", explicit_action=True)
            self.assertTrue(r_yes.sent and r_yes.ok)

            # Ошибка доставки (HTTP 500) не раскрывает секреты
            fail_mode[0] = True
            res_err = notifier.dispatch(ev)
            for r in res_err:
                self.assertFalse(r.ok)
                self.assertNotIn(tg_token, r.reason)
                self.assertNotIn("whSecret999", r.reason)
        finally:
            srv.shutdown()
            srv.server_close()


suite = unittest.defaultTestLoader.loadTestsFromTestCase(InternalNotificationsTests)
result = unittest.TextTestRunner(verbosity=2).run(suite)
sys.exit(0 if result.wasSuccessful() else 1)
PY
