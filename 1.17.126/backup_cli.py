#!/usr/bin/env python3
"""CLI-точка входа подсистемы резервного копирования (для cron и SSH)."""

import argparse
import json
import os
import sys

from backup.backup_scheduler import load_config, load_history, run_backup_job
from backup.backup_storage import check_dependencies


def default_state_dir() -> str:
    return os.environ.get("MST_BACKUP_STATE_DIR") or "/opt/etc/mihomo-speedtest/backups"


def default_notif_path() -> str:
    return os.environ.get("MST_NOTIFICATIONS_JSON") or "/opt/etc/mihomo-speedtest/monitoring/data/notifications.json"


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Mihomo-Speedtest backup CLI")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_run = sub.add_parser("run", help="Создать бэкап и отправить в настроенные хранилища")
    p_run.add_argument("--trigger", default="manual", choices=("manual", "cron"))
    p_run.add_argument("--state-dir", default=default_state_dir())
    p_run.add_argument("--opt-root", default=os.environ.get("MST_OPT_ROOT", "/opt"))
    p_run.add_argument("--tmp-dir", default=os.environ.get("TMPROOT", "/tmp"))

    p_st = sub.add_parser("status", help="Показать статус зависимостей и последней копии")
    p_st.add_argument("--state-dir", default=default_state_dir())

    args = parser.parse_args(argv)
    if args.cmd == "run":
        res = run_backup_job(
            args.state_dir,
            opt_root=args.opt_root,
            tmp_dir=args.tmp_dir,
            trigger=args.trigger,
            notifications_json_path=default_notif_path(),
        )
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0 if res.get("ok") else 1

    if args.cmd == "status":
        cfg = load_config(args.state_dir)
        hist = load_history(args.state_dir)
        out = {
            "dependencies": check_dependencies(),
            "destinations_count": len(cfg.get("destinations") or []),
            "schedule": cfg.get("schedule"),
            "last_run": hist[0] if hist else None,
        }
        print(json.dumps(out, ensure_ascii=False, indent=2))
        return 0

    return 2


if __name__ == "__main__":
    sys.exit(main())
