#!/bin/sh
# Тесты модуля проверки хоста и подбора лучшей ноды (monitoring/host_check.py).
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
command -v python3 >/dev/null 2>&1 || { echo "SKIP test_monitoring_host_check: нет python3"; exit 0; }

cd "$ROOT"
PYTHONPATH="$ROOT" python3 - <<'PY'
import os
import subprocess
import tempfile
from pathlib import Path
from unittest.mock import patch
import threading
import time

from monitoring.coordinator import JobCoordinator
from monitoring.host_check import (
    FAST_POOL_NAME,
    HostCheckManager,
    collect_host_check_meta,
    normalize_host_url,
    rank_outcomes,
    run_single_candidate_probe,
    select_candidates,
)

# 1. Валидация и нормализация хоста/URL
u, err = normalize_host_url("tmdb.org")
assert u == "https://tmdb.org" and err is None, (u, err)
u, err = normalize_host_url("https://api.openai.com/v1/models")
assert u == "https://api.openai.com/v1/models" and err is None
for bad in ("", "   ", "localhost", "127.0.0.1", "192.168.10.1", "ftp://example.com", "https://bad host.com", "notadomain"):
    u, err = normalize_host_url(bad)
    assert u is None and err, f"ожидалась ошибка для {bad!r}, получено {(u, err)}"

# 2. Фикстуры Mihomo (/proxies + /providers/proxies)
proxies_map = {
    "GLOBAL": {"type": "Selector", "now": "TMDB", "all": ["TMDB"]},
    "TMDB": {"type": "Selector", "now": "Blanc_SK_02", "all": ["DIRECT", "REJECT", "Blanc_SK_02", "DE-01", "FI-03", "Dead-04"]},
    FAST_POOL_NAME: {"type": "URLTest", "now": "DE-01", "all": ["DE-01", "WG-Home"]},
    "WG-Home": {"type": "WireGuard", "alive": True},
    "Blanc_SK_02": {"type": "Vless", "alive": True},
}
providers_payload = {
    "providers": {
        "sub_eu": {
            "vehicleType": "HTTP",
            "proxies": [
                {"name": "DE-01", "type": "Vless", "alive": True},
                {"name": "FI-03", "type": "Trojan", "alive": True},
                {"name": "Dead-04", "type": "Shadowsocks", "alive": False},
            ],
        },
        "fast": {
            "vehicleType": "File",
            "proxies": [{"name": "DE-01", "type": "Vless", "alive": True}],
        },
        "default": {
            "vehicleType": "Compatible",
            "proxies": [{"name": "DIRECT", "type": "Direct", "alive": True}],
        },
    }
}

meta = collect_host_check_meta(proxies_map, providers_payload)
assert meta["has_fast_pool"] is True
gnames = [g["name"] for g in meta["groups"]]
assert "GLOBAL" not in gnames and "TMDB" in gnames and FAST_POOL_NAME in gnames
tmdb_meta = next(g for g in meta["groups"] if g["name"] == "TMDB")
assert tmdb_meta["can_switch"] is True and tmdb_meta["current_now"] == "Blanc_SK_02"
assert [p["name"] for p in meta["providers"]] == ["sub_eu"]
assert any(n["name"] == "WG-Home" and n["provider"] == "" for n in meta["nodes"])
assert any(n["name"] == "DE-01" and n["provider"] == "sub_eu" for n in meta["nodes"])

# 3. Отбор кандидатов по всем 5 областям
ratings = {"FI-03": 95, "DE-01": 80, "Blanc_SK_02": 70}
cands, cmeta, cerr = select_candidates(
    scope="group", target="TMDB", proxies_map=proxies_map,
    providers_payload=providers_payload, rating_by_name=ratings, limit=10,
)
assert cerr is None and cmeta["can_switch"] is True
assert [c.name for c in cands] == ["Blanc_SK_02", "FI-03", "DE-01", "Dead-04"], [c.name for c in cands]
assert cands[0].is_current is True
assert cands[1].provider == "sub_eu" and cands[0].provider is None

cands_fast, _, cerr = select_candidates(
    scope="fast", target="", proxies_map=proxies_map,
    providers_payload=providers_payload, limit=10,
)
assert cerr is None and set(c.name for c in cands_fast) == {"DE-01", "WG-Home"}

cands_prov, _, cerr = select_candidates(
    scope="provider", target="sub_eu", proxies_map=proxies_map,
    providers_payload=providers_payload, limit=2,
)
assert cerr is None and len(cands_prov) == 2

cands_alive, _, cerr = select_candidates(
    scope="all_alive", target="", proxies_map=proxies_map,
    providers_payload=providers_payload, limit=10,
)
assert cerr is None and "Dead-04" not in [c.name for c in cands_alive]
assert "WG-Home" in [c.name for c in cands_alive] and "DE-01" in [c.name for c in cands_alive]

cands_node, _, cerr = select_candidates(
    scope="node", target="DE-01", proxies_map=proxies_map,
    providers_payload=providers_payload, limit=10,
)
assert cerr is None and len(cands_node) == 1 and cands_node[0].provider == "sub_eu"

# Служебная запись не занимает лимит даже при высшем рейтинге или выборе в группе.
builtins_map = {
    "COMPATIBLE": {"type": "Compatible", "alive": True},
    "alias": {"type": "Compatible", "alive": True},
    "Compatible-DE": {"type": "Vless", "alive": True},
    "Test": {"type": "Selector", "now": "COMPATIBLE", "all": ["COMPATIBLE", "alias", "Compatible-DE"]},
    FAST_POOL_NAME: {"type": "URLTest", "now": "COMPATIBLE", "all": ["COMPATIBLE", "Compatible-DE"]},
}
builtins_providers = {"providers": {"sub": {"vehicleType": "HTTP", "proxies": [
    {"name": "compatible", "alive": True},
    {"name": "internal", "type": "Compatible", "alive": True},
    {"name": "Real", "type": "Vless", "alive": True},
]}}}
selection = dict(proxies_map=builtins_map, providers_payload=builtins_providers,
                 limit=1, rating_by_name={"COMPATIBLE": 100, "alias": 99, "compatible": 98, "internal": 97})
for scope, target, expected, total in (
    ("all_alive", "", "Compatible-DE", 2), ("group", "Test", "Compatible-DE", 1),
    ("fast", "", "Compatible-DE", 1), ("provider", "sub", "Real", 1),
):
    picks, info, err = select_candidates(scope=scope, target=target, **selection)
    assert not err and [c.name for c in picks] == [expected], (scope, picks, err)
    assert info["all_candidates_count"] == total, (scope, info)
for name in ("COMPATIBLE", "alias", "compatible", "internal"):
    picks, info, err = select_candidates(scope="node", target=name, **selection)
    assert err and not picks and info["all_candidates_count"] == 0, name
options = collect_host_check_meta(builtins_map, builtins_providers)
assert [n["name"] for n in options["nodes"]] == ["Compatible-DE", "Real"]
assert options["providers"] == [{"name": "sub", "count": 1}]

# 4. Пробы и ранжирование (ok / blocked / dead / unknown + is_best)
def fake_probe(name, provider, url):
    if "generate_204" in url:
        return (True, 55) if name == "Blanc_SK_02" else (False, None)
    if name == "DE-01":
        return True, 64
    if name == "FI-03":
        return True, 85
    if name == "Blanc_SK_02":
        return False, None
    if name == "Dead-04":
        return False, None
    return None, None

outcomes = [run_single_candidate_probe(c, "https://tmdb.org", fake_probe) for c in cands]
ranked = rank_outcomes(outcomes)
assert [r.name for r in ranked] == ["DE-01", "FI-03", "Blanc_SK_02", "Dead-04"], [r.name for r in ranked]
assert ranked[0].is_best is True and ranked[0].status == "ok" and ranked[0].delay_ms == 64
assert ranked[1].is_best is False and ranked[1].status == "ok"
assert ranked[2].status == "blocked" and ranked[2].control_ms == 55 and ranked[2].is_current is True
assert ranked[3].status == "dead"

# 5. HostCheckManager: синхронный прогон + сравнение с DIRECT + отмена + замок координатора
with tempfile.TemporaryDirectory() as rt:
    mgr = HostCheckManager()
    sc, pl = mgr.start(
        raw_host="tmdb.org",
        scope="group",
        target="TMDB",
        limit=10,
        compare_direct=True,
        runtime_dir=rt,
        proxies_map=proxies_map,
        providers_payload=providers_payload,
        rating_by_name=ratings,
        probe_fn=fake_probe,
        direct_fn=lambda u: {"status": "fail", "delay_ms": 4000, "http_code": None, "detail": "Timeout"},
        sync=True,
    )
    assert sc == 200 and pl["ok"] is True
    st = pl["state"]
    assert st["running"] is False and st["checked"] == 4 and st["total"] == 4
    assert st["best"]["name"] == "DE-01"
    assert st["counts"] == {"ok": 2, "blocked": 1, "dead": 1, "unknown": 0}
    assert st["direct_result"]["status"] == "fail"
    assert st["can_switch"] is True and st["current_now"] == "Blanc_SK_02"

    # Блокировка при занятом speedtest
    coord = JobCoordinator(rt)
    acq = coord.acquire("speedtest")
    assert acq.acquired and acq.lease is not None
    try:
        sc2, pl2 = mgr.start(
            raw_host="tmdb.org", scope="group", target="TMDB",
            runtime_dir=rt, proxies_map=proxies_map, providers_payload=providers_payload,
            probe_fn=fake_probe, direct_fn=lambda u: {"status": "ok"}, sync=True,
        )
        assert sc2 == 409 and pl2["ok"] is False
    finally:
        coord.release(acq.lease.job_id)

    # Асинхронный запуск и отмена
    gate = threading.Event()
    def slow_probe(name, provider, url):
        gate.wait(0.25)
        return True, 50

    sc3, _ = mgr.start(
        raw_host="tmdb.org", scope="group", target="TMDB",
        compare_direct=False, runtime_dir=rt,
        proxies_map=proxies_map, providers_payload=providers_payload,
        probe_fn=slow_probe, sync=False,
    )
    assert sc3 == 200
    sc_dup, _ = mgr.start(
        raw_host="tmdb.org", scope="group", target="TMDB",
        compare_direct=False, runtime_dir=rt,
        proxies_map=proxies_map, providers_payload=providers_payload,
        probe_fn=slow_probe, sync=False,
    )
    assert sc_dup == 409
    sc_can, pl_can = mgr.cancel()
    assert sc_can == 200 and pl_can["cancelled"] is True
    gate.set()
    for _ in range(40):
        if not mgr.get_status()["running"]:
            break
        time.sleep(0.05)
    st_end = mgr.get_status()
    assert st_end["running"] is False and st_end["cancelled"] is True

# Фон и подбор совместимы при любом порядке запуска, два подбора запрещены.
with tempfile.TemporaryDirectory() as rt:
    os.environ["TMPROOT"] = rt
    coord = JobCoordinator(rt)
    args = dict(raw_host="example.org", scope="all_alive", target="", limit=2,
                compare_direct=False, runtime_dir=rt, proxies_map=proxies_map,
                providers_payload=providers_payload, probe_fn=lambda *a: (True, 12), sync=True)
    bg = coord.acquire("monitoring_active").lease
    code, result = HostCheckManager().start(**args)
    assert code == 200 and result["state"]["checked"] == 2, result
    assert not coord.is_cancelled(bg.job_id) and coord.release(bg.job_id)

    def during_check(*unused):
        bg = coord.acquire("monitoring_active").lease
        assert bg and not coord.is_cancelled(bg.job_id)
        assert HostCheckManager().start(**args)[0] == 409
        assert coord.release(bg.job_id)
        return True, 12

    code, result = HostCheckManager().start(**dict(args, probe_fn=during_check))
    assert code == 200 and result["state"]["checked"] == 2, result
    assert not result["state"]["error"]

    # При нехватке ресурсов для нового потока нельзя оставить занятый роутер.
    mgr = HostCheckManager()
    with patch.object(threading.Thread, "start", side_effect=RuntimeError("no thread")):
        assert mgr.start(**dict(args, sync=False))[0] == 503
    assert not mgr.get_status()["running"]
    assert mgr.start(**args)[0] == 200

    # Штатные lock-каталоги на роутере, в том числе появление во время проверки.
    for name in ("mst.lock", "mst-update-plans/.lock"):
        pid = Path(rt, name, "pid")
        pid.parent.mkdir(parents=True)
        pid.write_text(str(os.getpid()))
        assert HostCheckManager().start(**args)[0] == 409, name
        pid.unlink()

        def start_external_job(*unused):
            pid.write_text(str(os.getpid()))
            return True, 12

        code, result = HostCheckManager().start(**dict(args, probe_fn=start_external_job))
        assert result["state"]["cancelled"] and result["state"]["checked"] == 1, result
        pid.unlink()

# Замер и обновлятор должны дать уже отправленному запросу завершиться.
with tempfile.TemporaryDirectory() as root:
    rt = Path(root, "mihomo-speedtest-monitoring")
    os.environ["TMPROOT"] = root
    coord = JobCoordinator(str(rt))
    env = dict(os.environ, MONITORING_RUNTIME_DIR=str(rt), UPDATE_STATE_DIR=root+"/state",
               DIR=root, BLOCK="test", MIHOMO_DIR=root, UPDATE_ENV_FILE=root+"/no-env")
    speed = ["sh", "-c", 'MST_LIB_ONLY=1 . ./speedtest-runtime/speedtest2.sh; prepare_nodes() { return 1; }; main']
    update = ["sh", "updater/update.sh", "--recover"]
    for command in (speed, update):
        lease = coord.acquire("host_check").lease
        with subprocess.Popen(command, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as proc:
            try:
                deadline = time.monotonic() + 4
                while not coord.is_cancelled(lease.job_id) and proc.poll() is None and time.monotonic() < deadline:
                    time.sleep(0.01)
                assert coord.is_cancelled(lease.job_id), (command, proc.poll())
                time.sleep(0.1)
                assert proc.poll() is None, (command, "не дождались завершения проверки")
            finally:
                coord.release(lease.job_id)
            out, err = proc.communicate(timeout=4)
            assert proc.returncode == 0, (command, out, err)

print("OK test_monitoring_host_check")
PY
