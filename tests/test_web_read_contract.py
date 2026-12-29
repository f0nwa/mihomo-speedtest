#!/usr/bin/env python3
"""Контрактные тесты чтения HTTP API веб-сервера (этап 1.1 плана 16).

Поднимает эталонный web/stats_httpd.py на одноразовых каталогах и фиксирует
HTTP-коды, разрешённые методы, Content-Type, Cache-Control, отсутствие тела
у HEAD и разобранный JSON для всех базовых маршрутов чтения и авторизации.
"""

import http.client
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import unittest

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WEB_DIR = os.path.join(REPO_ROOT, "web")
if WEB_DIR not in sys.path:
    sys.path.insert(0, WEB_DIR)
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)

import stats_auth  # noqa: E402
from monitoring import api as monitoring_api  # noqa: E402


def _free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def _dead_pid():
    proc = subprocess.Popen([sys.executable, "-c", "pass"])
    proc.wait(timeout=5)
    return proc.pid


def _write_text(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(text)


def _write_json(path, obj):
    _write_text(path, json.dumps(obj, ensure_ascii=False, separators=(",", ":")) + "\n")


class WebReadContractTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="mst-read-contract-")
        cls.www = os.path.join(cls.tmp, "www")
        cls.app = os.path.join(cls.tmp, "app")
        cls.tmproot = os.path.join(cls.tmp, "tmp")
        cls.auth_state = os.path.join(cls.tmp, "auth_state")
        cls.auth_runtime = os.path.join(cls.tmp, "auth_runtime")
        cls.update_runtime = os.path.join(cls.tmp, "update_runtime")
        cls.update_state = os.path.join(cls.tmp, "update_state")
        cls.mihomo_dir = os.path.join(cls.tmp, "mihomo")
        cls.mon_data = os.path.join(cls.tmp, "mon_data")
        cls.mon_runtime = os.path.join(cls.tmp, "mon_runtime")
        cls.mon_env = os.path.join(cls.app, "monitoring.env")
        cls.lock_dir = os.path.join(cls.tmproot, "mst.lock")
        cls.configedit_lock = os.path.join(cls.tmproot, "mst-configedit.lock")
        cls.progress_file = os.path.join(cls.tmproot, "mihomo-speedtest-progress.json")
        cls.config_yaml = os.path.join(cls.mihomo_dir, "config.yaml")

        for path in (
            cls.www,
            cls.app,
            cls.tmproot,
            cls.auth_state,
            cls.auth_runtime,
            cls.update_runtime,
            cls.update_state,
            cls.mihomo_dir,
            cls.mon_data,
            cls.mon_runtime,
        ):
            os.makedirs(path, exist_ok=True)

        _write_text(os.path.join(cls.app, "stats_index.html"), "<!doctype html><div>ok</div>\n")
        _write_text(os.path.join(cls.app, "stats_style.css"), "body{}\n")
        _write_text(os.path.join(cls.app, "stats_app.js"), "console.log('ok');\n")

        # Минимальная библиотека speedtest2.sh: stats_run.sh подключает её с MST_LIB_ONLY=1.
        _write_text(
            os.path.join(cls.app, "speedtest2.sh"),
            "#!/bin/sh\n"
            f"LOCK='{cls.lock_dir}'\n"
            "if [ \"${MST_LIB_ONLY:-0}\" = 1 ]; then return 0 2>/dev/null || exit 0; fi\n"
            "exit 0\n",
        )
        os.chmod(os.path.join(cls.app, "speedtest2.sh"), 0o755)

        for script in ("stats_run.sh", "stats_components.sh", "stats_update.sh"):
            src = os.path.join(WEB_DIR, script)
            dst = os.path.join(cls.app, script)
            shutil.copy2(src, dst)
            os.chmod(dst, 0o755)

        _write_text(cls.mon_env, "MONITORING_ENABLE=0\n")

        # Инициализируем учётные данные и рабочую + истёкшую сессии.
        stats_auth.write_credentials(
            cls.auth_state,
            "admin",
            "secret-pass",
            iterations=stats_auth.PBKDF2_MIN_ITERATIONS,
        )
        session = stats_auth.create_session(cls.auth_runtime, "admin")
        cls.cookie = f"mst_session={session['id']}"
        cls.csrf = session["csrf"]

        expired = stats_auth.create_session(
            cls.auth_runtime, "admin", now=time.time() - 365 * 24 * 3600
        )
        cls.expired_cookie = f"mst_session={expired['id']}"

        cls.port = _free_port()
        cls.env = os.environ.copy()
        cls.env.update(
            {
                "DIR": cls.app,
                "STATS_APP_DIR": cls.app,
                "STATS_AUTH_STATE_DIR": cls.auth_state,
                "STATS_AUTH_RUNTIME_DIR": cls.auth_runtime,
                "TMPROOT": cls.tmproot,
                "STATS_PROGRESS": cls.progress_file,
                "STATS_UPDATE_RUNTIME_DIR": cls.update_runtime,
                "UPDATE_STATE_DIR": cls.update_state,
                "CONFIGEDIT_LOCK": cls.configedit_lock,
                "MIHOMO_DIR": cls.mihomo_dir,
                "CONFIG": cls.config_yaml,
                "MONITORING_DATA_DIR": cls.mon_data,
                "MONITORING_RUNTIME_DIR": cls.mon_runtime,
                "MONITORING_ENV": cls.mon_env,
                "MONITORING_SERVICES_TSV": os.path.join(
                    REPO_ROOT, "config-tools", "services.default.tsv"
                ),
            }
        )

        cls.server_log = open(os.path.join(cls.tmp, "server.log"), "wb")
        cls.proc = subprocess.Popen(
            [
                sys.executable,
                "-B",
                os.path.join(WEB_DIR, "stats_httpd.py"),
                "-p",
                f"127.0.0.1:{cls.port}",
                "-h",
                cls.www,
                "-f",
            ],
            env=cls.env,
            stdout=cls.server_log,
            stderr=subprocess.STDOUT,
        )

        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            try:
                status, _, _ = cls._raw_request("GET", "/style.css")
                if status == 200:
                    break
            except OSError:
                time.sleep(0.05)
        else:
            cls.tearDownClass()
            raise RuntimeError("stats_httpd.py не поднялся за 5 секунд")

    @classmethod
    def tearDownClass(cls):
        proc = getattr(cls, "proc", None)
        if proc is not None and proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=3)
        log = getattr(cls, "server_log", None)
        if log is not None:
            log.close()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    @classmethod
    def _raw_request(cls, method, path, headers=None, body=b""):
        conn = http.client.HTTPConnection("127.0.0.1", cls.port, timeout=5)
        try:
            conn.request(method, path, body=body if body else None, headers=headers or {})
            resp = conn.getresponse()
            data = resp.read()
            hdrs = {k.lower(): v for k, v in resp.getheaders()}
            return resp.status, hdrs, data
        finally:
            conn.close()

    def _auth_headers(self, csrf=None):
        hdrs = {"Cookie": self.cookie}
        if csrf is not None:
            hdrs["X-CSRF-Token"] = csrf
        return hdrs

    def _reset_fixtures(self):
        for path in (
            os.path.join(self.www, "stats.json"),
            self.progress_file,
            self.lock_dir + ".start",
            os.path.join(self.update_runtime, "components.json"),
            os.path.join(self.update_runtime, "components-job.json"),
            os.path.join(self.update_runtime, "components-job.log"),
            os.path.join(self.update_runtime, "last-check.json"),
            os.path.join(self.update_runtime, "job.json"),
            os.path.join(self.update_runtime, "job.log"),
            os.path.join(self.update_state, "config-schema-version"),
            os.path.join(self.update_state, "installed-manifest.txt"),
            self.config_yaml,
        ):
            if os.path.islink(path) or os.path.isfile(path):
                os.unlink(path)
        for directory in (self.lock_dir, self.configedit_lock):
            shutil.rmtree(directory, ignore_errors=True)

    def setUp(self):
        self._reset_fixtures()

    def test_auth_csrf_and_expired_session(self):
        # Записываем секретные маркеры, чтобы убедиться в отсутствии утечки.
        _write_json(os.path.join(self.www, "stats.json"), {"secret_marker": "do-not-leak"})
        _write_json(self.progress_file, {"secret_marker": "do-not-leak"})

        protected_paths = (
            "/api/stats",
            "/api/progress",
            "/api/run",
            "/api/components/status",
            "/api/updates/status",
            "/api/v1/monitoring/summary",
        )
        for path in protected_paths:
            status, hdrs, body = self._raw_request("GET", path)
            self.assertEqual(status, 401, path)
            self.assertEqual(hdrs.get("content-type"), "application/json; charset=utf-8", path)
            self.assertEqual(hdrs.get("cache-control"), "no-store", path)
            self.assertEqual(json.loads(body), {"error": "authentication_required"}, path)
            self.assertNotIn(b"do-not-leak", body, path)

            status, hdrs, body = self._raw_request(
                "GET", path, headers={"Cookie": self.expired_cookie}
            )
            self.assertEqual(status, 401, f"expired {path}")
            self.assertEqual(hdrs.get("cache-control"), "no-store", f"expired {path}")
            self.assertEqual(json.loads(body), {"error": "authentication_required"}, f"expired {path}")
            self.assertNotIn(b"do-not-leak", body, f"expired {path}")

        for path in ("/api/stats", "/api/run", "/api/v1/monitoring/summary"):
            status, hdrs, body = self._raw_request(
                "POST", path, headers=self._auth_headers(csrf="wrong-csrf-token")
            )
            self.assertEqual(status, 403, f"bad csrf {path}")
            self.assertEqual(hdrs.get("content-type"), "application/json; charset=utf-8", path)
            self.assertEqual(hdrs.get("cache-control"), "no-store", path)
            self.assertEqual(json.loads(body), {"error": "invalid_csrf"}, path)

    def test_stats_and_progress_contract(self):
        cases = (
            ("/api/stats", os.path.join(self.www, "stats.json"), {"runs": {"total": 3}, "winners": ["N1"]}),
            ("/api/progress", self.progress_file, {"phase": "speed", "done": 2, "total": 10}),
        )
        for path, file_path, fixture in cases:
            # Отсутствие файла -> HTTP 200 и пустой объект {}.
            status, hdrs, body = self._raw_request("GET", path, headers=self._auth_headers())
            self.assertEqual(status, 200, path)
            self.assertEqual(hdrs.get("content-type"), "application/json; charset=utf-8", path)
            self.assertEqual(hdrs.get("cache-control"), "no-store", path)
            self.assertEqual(json.loads(body), {}, path)

            status, hdrs, head_body = self._raw_request("HEAD", path, headers=self._auth_headers())
            self.assertEqual(status, 200, f"HEAD empty {path}")
            self.assertEqual(head_body, b"", f"HEAD body {path}")
            self.assertEqual(int(hdrs["content-length"]), len(body), f"HEAD length {path}")
            self.assertEqual(hdrs.get("cache-control"), "no-store", f"HEAD cache {path}")

            # Наличие файла -> содержимое фикстуры.
            _write_json(file_path, fixture)
            status, hdrs, body = self._raw_request("GET", path, headers=self._auth_headers())
            self.assertEqual(status, 200, path)
            self.assertEqual(hdrs.get("content-type"), "application/json; charset=utf-8", path)
            self.assertEqual(hdrs.get("cache-control"), "no-store", path)
            self.assertEqual(json.loads(body), fixture, path)

            status, hdrs, head_body = self._raw_request("HEAD", path, headers=self._auth_headers())
            self.assertEqual(status, 200, f"HEAD fixture {path}")
            self.assertEqual(head_body, b"", f"HEAD fixture body {path}")
            self.assertEqual(int(hdrs["content-length"]), len(body), f"HEAD fixture length {path}")

            # Запрещённый метод с валидным CSRF -> 405 + Allow: GET, HEAD.
            status, hdrs, body = self._raw_request(
                "POST", path, headers=self._auth_headers(csrf=self.csrf)
            )
            self.assertEqual(status, 405, f"POST {path}")
            self.assertEqual(hdrs.get("allow"), "GET, HEAD", f"Allow {path}")
            self.assertEqual(hdrs.get("cache-control"), "no-store", f"405 cache {path}")
            self.assertEqual(json.loads(body), {"error": "method_not_allowed"}, f"POST {path}")

    def test_run_status_contract(self):
        # 1. Простой: running=false, started=false.
        status, hdrs, body = self._raw_request("GET", "/api/run", headers=self._auth_headers())
        self.assertEqual(status, 200)
        self.assertEqual(hdrs.get("content-type"), "application/json; charset=utf-8")
        self.assertEqual(hdrs.get("cache-control"), "no-store")
        self.assertEqual(json.loads(body), {"running": False, "started": False})

        # HEAD без тела, с Content-Length.
        status, hdrs, head_body = self._raw_request("HEAD", "/api/run", headers=self._auth_headers())
        self.assertEqual(status, 200)
        self.assertEqual(head_body, b"")
        self.assertEqual(int(hdrs["content-length"]), len(body))

        # 2. Живой PID замера в LOCK/pid -> running=true, started=false.
        os.makedirs(self.lock_dir, exist_ok=True)
        _write_text(os.path.join(self.lock_dir, "pid"), f"{os.getpid()}\n")
        status, _, body = self._raw_request("GET", "/api/run", headers=self._auth_headers())
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), {"running": True, "started": False})

        # 3. Протухший PID замера -> running=false, started=false.
        dead = _dead_pid()
        _write_text(os.path.join(self.lock_dir, "pid"), f"{dead}\n")
        status, _, body = self._raw_request("GET", "/api/run", headers=self._auth_headers())
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), {"running": False, "started": False})
        shutil.rmtree(self.lock_dir, ignore_errors=True)

        # 4. Живой PID старта в LOCK.start -> running=true, started=false.
        os.symlink(str(os.getpid()), self.lock_dir + ".start")
        status, _, body = self._raw_request("GET", "/api/run", headers=self._auth_headers())
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), {"running": True, "started": False})
        os.unlink(self.lock_dir + ".start")

        # 5. Протухший PID старта -> running=false, started=false.
        os.symlink(str(dead), self.lock_dir + ".start")
        status, _, body = self._raw_request("GET", "/api/run", headers=self._auth_headers())
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), {"running": False, "started": False})

    def test_components_status_contract(self):
        # 1. Отсутствие файлов -> все поля null.
        status, hdrs, body = self._raw_request(
            "GET", "/api/components/status", headers=self._auth_headers()
        )
        self.assertEqual(status, 200)
        self.assertEqual(hdrs.get("content-type"), "application/json; charset=utf-8")
        self.assertEqual(hdrs.get("cache-control"), "no-store")
        self.assertEqual(json.loads(body), {"components": None, "job": None, "log": None})

        status, hdrs, head_body = self._raw_request(
            "HEAD", "/api/components/status", headers=self._auth_headers()
        )
        self.assertEqual(status, 200)
        self.assertEqual(head_body, b"")
        self.assertEqual(int(hdrs["content-length"]), len(body))

        # 2. Заполненные фикстуры с завершённым заданием.
        comp_fixture = {
            "schema_version": 1,
            "checked_at": "2026-12-28 12:00:00",
            "source": "button",
            "items": {"mihomo": {"installed": "1.19.34", "latest": "1.19.34", "update": False}},
        }
        job_done = {
            "name": "mihomo",
            "state": "done",
            "started_at": "2026-12-28 12:00:01",
            "error": None,
        }
        _write_json(os.path.join(self.update_runtime, "components.json"), comp_fixture)
        _write_json(os.path.join(self.update_runtime, "components-job.json"), job_done)
        _write_text(os.path.join(self.update_runtime, "components-job.log"), "line1\nline2\n")

        status, _, body = self._raw_request(
            "GET", "/api/components/status", headers=self._auth_headers()
        )
        self.assertEqual(status, 200)
        self.assertEqual(
            json.loads(body),
            {"components": comp_fixture, "job": job_done, "log": "line1\nline2\n"},
        )

        # 3. Прерванное задание без живого замка -> state=error, error="задание прервано".
        job_running = {
            "name": "mihomo",
            "state": "running",
            "started_at": "2026-12-28 12:05:00",
            "error": None,
        }
        _write_json(os.path.join(self.update_runtime, "components-job.json"), job_running)
        status, _, body = self._raw_request(
            "GET", "/api/components/status", headers=self._auth_headers()
        )
        self.assertEqual(status, 200)
        parsed = json.loads(body)
        self.assertEqual(parsed["job"]["state"], "error")
        self.assertEqual(parsed["job"]["error"], "задание прервано")

        # 4. Живой замок сохраняет state=running.
        os.makedirs(self.configedit_lock, exist_ok=True)
        _write_text(os.path.join(self.configedit_lock, "pid"), f"{os.getpid()}\n")
        status, _, body = self._raw_request(
            "GET", "/api/components/status", headers=self._auth_headers()
        )
        self.assertEqual(status, 200)
        parsed = json.loads(body)
        self.assertEqual(parsed["job"]["state"], "running")
        self.assertIsNone(parsed["job"]["error"])

        # 5. Неразрешённый метод POST на status-маршруте в CGI.
        status, _, body = self._raw_request(
            "POST", "/api/components/status", headers=self._auth_headers(csrf=self.csrf)
        )
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), {"error": "unknown_action"})

    def test_updates_status_contract(self):
        # 1. Пустое состояние без файлов и без fast.yaml в конфиге.
        status, hdrs, body = self._raw_request(
            "GET", "/api/updates/status", headers=self._auth_headers()
        )
        self.assertEqual(status, 200)
        self.assertEqual(hdrs.get("content-type"), "application/json; charset=utf-8")
        self.assertEqual(hdrs.get("cache-control"), "no-store")
        self.assertEqual(
            json.loads(body),
            {
                "last_check": None,
                "job": None,
                "log": None,
                "config_schema": {"applied": 1, "available": None, "template": False},
            },
        )

        # 2. Заполненные last-check, job, log, схемы 14/16 и шаблонный config.yaml.
        last_check = {
            "schema_version": 1,
            "checked_at": "2026-12-28 12:10:00",
            "source": "button",
            "ok": True,
            "error": None,
            "diag": None,
            "plan": {"release_tag": "1.17.75", "release_version": "146"},
            "notes": [],
        }
        job_fixture = {
            "schema_version": 1,
            "action": "prepare",
            "state": "done",
            "requested_at": "2026-12-28 12:11:00",
            "finished_at": "2026-12-28 12:11:05",
            "components": "web",
            "plan_id": "a" * 64,
            "plan": None,
            "config_diff": None,
            "confirm_local": False,
            "confirm_config": False,
            "result": None,
            "error": None,
        }
        _write_json(os.path.join(self.update_runtime, "last-check.json"), last_check)
        _write_json(os.path.join(self.update_runtime, "job.json"), job_fixture)
        _write_text(os.path.join(self.update_runtime, "job.log"), "step 1\nstep 2\n")
        _write_text(os.path.join(self.update_state, "config-schema-version"), "14\n")
        _write_text(
            os.path.join(self.update_state, "installed-manifest.txt"),
            "RELEASE_TAG=1.17.75\nCONFIG_SCHEMA_VERSION=16\n",
        )
        _write_text(
            self.config_yaml,
            "proxy-providers:\n  fast:\n    type: file\n    path: ./fast.yaml\n",
        )

        status, hdrs, body = self._raw_request(
            "GET", "/api/updates/status", headers=self._auth_headers()
        )
        self.assertEqual(status, 200)
        self.assertEqual(
            json.loads(body),
            {
                "last_check": last_check,
                "job": job_fixture,
                "log": "step 1\nstep 2\n",
                "config_schema": {"applied": 14, "available": 16, "template": True},
            },
        )

        status, hdrs, head_body = self._raw_request(
            "HEAD", "/api/updates/status", headers=self._auth_headers()
        )
        self.assertEqual(status, 200)
        self.assertEqual(head_body, b"")
        self.assertEqual(int(hdrs["content-length"]), len(body))

        status, _, body = self._raw_request(
            "POST", "/api/updates/status", headers=self._auth_headers(csrf=self.csrf)
        )
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), {"error": "unknown_action"})

    def test_monitoring_summary_contract(self):
        # Выключенный воркер: сравнение напрямую с monitoring/api.py.
        expected = monitoring_api.read_summary(
            data_dir=self.mon_data,
            runtime_dir=self.mon_runtime,
            env_path=self.mon_env,
            services_tsv=os.path.join(REPO_ROOT, "config-tools", "services.default.tsv"),
            config_yaml=self.config_yaml,
        )

        status, hdrs, body = self._raw_request(
            "GET", "/api/v1/monitoring/summary", headers=self._auth_headers()
        )
        self.assertEqual(status, 200)
        self.assertEqual(hdrs.get("content-type"), "application/json; charset=utf-8")
        self.assertEqual(hdrs.get("cache-control"), "no-store")
        actual = json.loads(body)
        self.assertEqual(actual, expected)
        self.assertFalse(actual["status"]["enabled"])
        self.assertFalse(actual["status"]["running"])
        self.assertEqual(actual["status"]["state"], "stopped")

        status, hdrs, head_body = self._raw_request(
            "HEAD", "/api/v1/monitoring/summary", headers=self._auth_headers()
        )
        self.assertEqual(status, 200)
        self.assertEqual(head_body, b"")
        self.assertEqual(int(hdrs["content-length"]), len(body))
        self.assertEqual(hdrs.get("cache-control"), "no-store")

        # Запрещённый метод POST с валидным CSRF -> 405 + Allow: GET, HEAD.
        status, hdrs, body = self._raw_request(
            "POST", "/api/v1/monitoring/summary", headers=self._auth_headers(csrf=self.csrf)
        )
        self.assertEqual(status, 405)
        self.assertEqual(hdrs.get("allow"), "GET, HEAD")
        self.assertEqual(hdrs.get("cache-control"), "no-store")
        self.assertEqual(json.loads(body), {"error": "method_not_allowed"})

    def test_config_base_fingerprint_matches_stats_config_sh(self):
        _write_text(self.config_yaml, "rules:\n  - MATCH,DIRECT\n")
        status, _, body = self._raw_request("GET", "/api/config", headers=self._auth_headers())
        self.assertEqual(status, 200)
        payload = json.loads(body)
        with open(self.config_yaml, "rb") as fh:
            raw = fh.read()
        import hashlib
        expected_base = f"{hashlib.sha256(raw).hexdigest()}-{len(raw)}"
        self.assertEqual(payload["base"], expected_base)


if __name__ == "__main__":
    unittest.main(verbosity=2)
