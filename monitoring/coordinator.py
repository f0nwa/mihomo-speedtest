#!/usr/bin/env python3
"""Единая координация и блокировка активных заданий мониторинга.

Приоритеты заданий:
- `update` (100): обновление/откат проекта;
- `speedtest` (80): штатный или ручной замер скорости;
- `manual_diag` (60): ручная диагностика сервисов (`/diag`);
- `monitoring_active` (20): активные проверки мониторинга.

Обеспечивает:
- атомарное разрешение гонки одновременного старта через `fcntl.flock`;
- вытеснение (прерывание через флаг отмены) низкоприоритетного задания
  высокоприоритетным;
- автоматическое восстановление после аварии (протухший PID владельца);
- видимость внешних shell-замков `speedtest2.sh`, `stats_diag.sh` и `update.sh`.
"""

from dataclasses import dataclass
import fcntl
import json
import os
import tempfile
import time
import uuid
from typing import Dict, Optional, Tuple


JOB_PRIORITIES: Dict[str, int] = {
    "monitoring_active": 20,
    "manual_diag": 60,
    "speedtest": 80,
    "update": 100,
}


@dataclass(frozen=True)
class JobLease:
    job_id: str
    kind: str
    priority: int
    pid: int
    started_at: float
    recovered_stale: bool = False


@dataclass(frozen=True)
class AcquireResult:
    acquired: bool
    lease: Optional[JobLease]
    blocked_by: Optional[str] = None
    preempt_requested: bool = False
    reason: str = ""


def pid_alive(pid: int) -> bool:
    if pid <= 1:
        return False
    try:
        os.kill(pid, 0)
        return True
    except PermissionError:
        return True
    except OSError:
        return False


def _read_pid_file(path: str) -> Optional[int]:
    try:
        with open(path, "r", encoding="utf-8") as fh:
            raw = fh.read().strip()
        return int(raw) if raw.isdigit() else None
    except OSError:
        return None


def _atomic_write_json(path: str, payload: Dict[str, object]) -> None:
    parent = os.path.dirname(os.path.abspath(path))
    os.makedirs(parent, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".mst-coord-", suffix=".tmp", dir=parent)
    try:
        raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        with os.fdopen(fd, "wb") as fh:
            fh.write(raw)
            fh.flush()
        os.replace(tmp_path, path)
    finally:
        if os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


class JobCoordinator:
    """Файловый координатор активных заданий с приоритетами и отменой."""

    def __init__(
        self,
        runtime_dir: str,
        *,
        speedtest_lock_dir: Optional[str] = None,
        diag_lock_dir: Optional[str] = None,
        update_lock_dir: Optional[str] = None,
        pid_alive_fn=pid_alive,
        now_fn=time.time,
    ) -> None:
        self.runtime_dir = os.path.abspath(runtime_dir)
        os.makedirs(self.runtime_dir, exist_ok=True)
        self._meta_lock_path = os.path.join(self.runtime_dir, "coordinator.flock")
        self._state_path = os.path.join(self.runtime_dir, "active_job.json")
        self._speedtest_lock = speedtest_lock_dir or os.path.join(
            os.environ.get("TMPROOT", "/tmp"), "mst.lock"
        )
        self._diag_lock = diag_lock_dir or os.path.join(
            os.environ.get("TMPROOT", "/tmp"), "mihomo-speedtest-diag", "lock"
        )
        self._update_lock = update_lock_dir or os.path.join(
            os.environ.get("TMPROOT", "/tmp"), "mihomo-speedtest-update.lock"
        )
        self._pid_alive = pid_alive_fn
        self._now = now_fn

    def _external_blocker(self, requested_kind: str) -> Optional[Tuple[str, int]]:
        """Проверяет внешние shell-замки проекта с приоритетом >= запрошенного."""
        req_prio = JOB_PRIORITIES[requested_kind]
        checks = (
            ("update", self._update_lock),
            ("speedtest", self._speedtest_lock),
            ("manual_diag", self._diag_lock),
        )
        for ext_kind, lock_dir in checks:
            if ext_kind == requested_kind:
                continue
            if JOB_PRIORITIES[ext_kind] < req_prio:
                continue
            pid = _read_pid_file(os.path.join(lock_dir, "pid"))
            if pid is not None and self._pid_alive(pid):
                return ext_kind, pid
        return None

    def _read_state_unlocked(self) -> Optional[Dict[str, object]]:
        if not os.path.exists(self._state_path):
            return None
        try:
            with open(self._state_path, "r", encoding="utf-8") as fh:
                data = json.load(fh)
            return data if isinstance(data, dict) else None
        except (OSError, ValueError):
            return None

    def _with_meta_lock(self, fn):
        fd = os.open(self._meta_lock_path, os.O_CREAT | os.O_RDWR, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
            return fn()
        finally:
            try:
                fcntl.flock(fd, fcntl.LOCK_UN)
            finally:
                os.close(fd)

    def acquire(
        self,
        kind: str,
        *,
        pid: Optional[int] = None,
        wait_preempt_s: float = 0.0,
    ) -> AcquireResult:
        """Пытается получить замок для задания `kind`.

        Если занято более низкоприоритетным заданием, выставляет ему флаг
        отмены (`cancel_requested=True`) и при `wait_preempt_s > 0` ждёт
        освобождения.
        """
        if kind not in JOB_PRIORITIES:
            raise ValueError(f"Неизвестный тип задания: {kind!r}")
        prio = JOB_PRIORITIES[kind]
        owner_pid = os.getpid() if pid is None else int(pid)
        deadline = self._now() + max(0.0, float(wait_preempt_s))

        while True:
            result = self._try_acquire_once(kind, prio, owner_pid)
            if result.acquired or not result.preempt_requested:
                return result
            if self._now() >= deadline:
                return result
            time.sleep(0.02)

    def _try_acquire_once(self, kind: str, prio: int, owner_pid: int) -> AcquireResult:
        def _op() -> AcquireResult:
            ext = self._external_blocker(kind)
            if ext is not None:
                return AcquireResult(
                    acquired=False,
                    lease=None,
                    blocked_by=ext[0],
                    preempt_requested=False,
                    reason=f"Внешняя блокировка {ext[0]} (pid {ext[1]})",
                )

            cur = self._read_state_unlocked()
            recovered_stale = False
            if cur is not None:
                cur_pid = int(cur.get("pid", 0) or 0)
                cur_kind = str(cur.get("kind", "unknown"))
                cur_prio = int(cur.get("priority", 0) or 0)
                if cur_pid <= 0 or not self._pid_alive(cur_pid):
                    # Владелец аварийно завершился - восстанавливаем замок
                    try:
                        os.unlink(self._state_path)
                    except OSError:
                        pass
                    recovered_stale = True
                else:
                    if prio > cur_prio:
                        # Более приоритетное задание запрашивает отмену текущего
                        cur["cancel_requested"] = True
                        cur["preempted_by"] = kind
                        _atomic_write_json(self._state_path, cur)
                        return AcquireResult(
                            acquired=False,
                            lease=None,
                            blocked_by=cur_kind,
                            preempt_requested=True,
                            reason=f"Запрошена отмена {cur_kind} в пользу {kind}",
                        )
                    return AcquireResult(
                        acquired=False,
                        lease=None,
                        blocked_by=cur_kind,
                        preempt_requested=False,
                        reason=f"Занято заданием {cur_kind} (приоритет {cur_prio})",
                    )

            job_id = uuid.uuid4().hex[:12]
            started_at = float(self._now())
            state = {
                "job_id": job_id,
                "kind": kind,
                "priority": prio,
                "pid": owner_pid,
                "started_at": started_at,
                "cancel_requested": False,
                "preempted_by": None,
            }
            _atomic_write_json(self._state_path, state)
            return AcquireResult(
                acquired=True,
                lease=JobLease(
                    job_id=job_id,
                    kind=kind,
                    priority=prio,
                    pid=owner_pid,
                    started_at=started_at,
                    recovered_stale=recovered_stale,
                ),
            )

        return self._with_meta_lock(_op)

    def release(self, job_id: str) -> bool:
        """Освобождает замок, только если он принадлежит `job_id`."""
        def _op() -> bool:
            cur = self._read_state_unlocked()
            if cur is None or cur.get("job_id") != job_id:
                return False
            try:
                os.unlink(self._state_path)
            except OSError:
                return False
            return True

        return self._with_meta_lock(_op)

    def request_cancel(self, job_id: Optional[str] = None, reason: str = "manual") -> bool:
        """Запрашивает отмену текущего (или указанного) активного задания."""
        def _op() -> bool:
            cur = self._read_state_unlocked()
            if cur is None:
                return False
            if job_id is not None and cur.get("job_id") != job_id:
                return False
            cur["cancel_requested"] = True
            cur["preempted_by"] = reason
            _atomic_write_json(self._state_path, cur)
            return True

        return self._with_meta_lock(_op)

    def is_cancelled(self, job_id: str) -> bool:
        cur = self._read_state_unlocked()
        if cur is None or cur.get("job_id") != job_id:
            return True
        if bool(cur.get("cancel_requested", False)):
            return True
        # Если появился внешний высокоприоритетный замок - тоже отменяем
        kind = str(cur.get("kind", "monitoring_active"))
        if kind in JOB_PRIORITIES and self._external_blocker(kind) is not None:
            return True
        return False

    def current_status(self) -> Dict[str, object]:
        def _op() -> Dict[str, object]:
            ext = self._external_blocker("monitoring_active")
            cur = self._read_state_unlocked()
            active = None
            if cur is not None:
                cur_pid = int(cur.get("pid", 0) or 0)
                if cur_pid > 0 and self._pid_alive(cur_pid):
                    active = cur
            return {
                "active_job": active,
                "external_blocker": ext[0] if ext else None,
            }

        return self._with_meta_lock(_op)
