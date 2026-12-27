#!/usr/bin/env python3
"""Сравнение форматов хранения истории мониторинга: неизменяемые блоки vs SQLite.

Выполняет одинаковую нагрузку для заданного числа рядов (78, 202, 634 из
расчёта ресурсов) за 24 часа (48 получасовых пакетов) и измеряет:
- итоговый размер на диске;
- суммарный объём записи на диск за 48 пакетов;
- пиковый RSS отдельного процесса;
- время открытия периода (1 ряд за 1 ч, 1 ряд за 24 ч, все ряды за 1 ч).
"""

import json
import os
import resource
import shutil
import sqlite3
import struct
import subprocess
import sys
import tempfile
import time
import zlib
from typing import Dict, List, Tuple


BLOCK_MAGIC = b"MSTB"
BLOCK_VERSION = 1
HEADER_STRUCT = struct.Struct("<4sHHIQQI")  # magic, ver, flags, count, min_ts, max_ts, crc32
RECORD_STRUCT = struct.Struct("<IIHH")      # series_id, ts_offset_s, delay_ms, flags

# Конфигурации из docs/research/09-бюджет-мониторинга.md: (N, A, S, E) -> K, R
PROFILES: Dict[int, Tuple[int, int, int, int]] = {
    78: (60, 4, 10, 0),
    202: (165, 10, 23, 0),
    634: (500, 30, 50, 50),
}


def get_peak_rss_kib() -> int:
    rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
    if sys.platform == "darwin":
        return int(rss // 1024)
    return int(rss)


def generate_batch_records(
    n_sub: int,
    n_act: int,
    n_svc: int,
    n_own: int,
    batch_idx: int,
    base_ts: int = 1766793600,
) -> List[Tuple[int, int, int, int]]:
    """Генерирует детерминированный получасовой пакет записей (series_id, ts_s, delay_ms, flags).

    - N подписок: шаг 300 с (6 точек за 30 мин)
    - A активных: шаг 60 с (30 точек за 30 мин)
    - S + E сервисов/своих: шаг 300 с (6 точек за 30 мин)
    - 4 ряда инфраструктуры: шаг 30 с (60 точек за 30 мин)
    """
    batch_start = base_ts + batch_idx * 1800
    records: List[Tuple[int, int, int, int]] = []
    sid = 0

    for i in range(n_sub):
        for step in range(6):
            ts = batch_start + step * 300
            ok = 0 if ((i + batch_idx + step) % 97 == 0) else 1
            delay = 0 if not ok else (50 + ((i * 7 + step * 13 + batch_idx) % 180))
            records.append((sid, ts, delay, ok))
        sid += 1

    for i in range(n_act):
        for step in range(30):
            ts = batch_start + step * 60
            ok = 0 if ((i + batch_idx + step) % 113 == 0) else 1
            delay = 0 if not ok else (35 + ((i * 5 + step * 3 + batch_idx) % 120))
            records.append((sid, ts, delay, ok))
        sid += 1

    for i in range(n_svc + n_own):
        for step in range(6):
            ts = batch_start + step * 300
            ok = 0 if ((i + batch_idx + step) % 89 == 0) else 1
            delay = 0 if not ok else (90 + ((i * 11 + step * 17 + batch_idx) % 240))
            records.append((sid, ts, delay, ok))
        sid += 1

    for i in range(4):
        for step in range(60):
            ts = batch_start + step * 30
            delay = 5 + ((i * 3 + step + batch_idx) % 25)
            records.append((sid, ts, delay, 1))
        sid += 1

    return records


def write_immutable_block(path: str, records: List[Tuple[int, int, int, int]]) -> int:
    if not records:
        return 0
    min_ts = min(r[1] for r in records)
    max_ts = max(r[1] for r in records)
    raw = bytearray(len(records) * RECORD_STRUCT.size)
    offset = 0
    pack_into = RECORD_STRUCT.pack_into
    for sid, ts, delay, flags in records:
        pack_into(raw, offset, sid, ts - min_ts, delay, flags)
        offset += RECORD_STRUCT.size
    payload = zlib.compress(bytes(raw), level=6)
    crc = zlib.crc32(payload) & 0xFFFFFFFF
    header = HEADER_STRUCT.pack(
        BLOCK_MAGIC, BLOCK_VERSION, 0, len(records), min_ts, max_ts, crc
    )
    tmp_path = path + ".tmp"
    with open(tmp_path, "wb") as fh:
        fh.write(header)
        fh.write(payload)
        fh.flush()
    os.replace(tmp_path, path)
    return len(header) + len(payload)


def read_immutable_block(path: str, filter_sid: int = -1) -> List[Tuple[int, int, int, int]]:
    with open(path, "rb") as fh:
        data = fh.read()
    magic, ver, _flags, count, min_ts, _max_ts, expected_crc = HEADER_STRUCT.unpack_from(data, 0)
    if magic != BLOCK_MAGIC or ver != BLOCK_VERSION:
        raise ValueError("Некорректный заголовок блока")
    payload = data[HEADER_STRUCT.size:]
    if (zlib.crc32(payload) & 0xFFFFFFFF) != expected_crc:
        raise ValueError("Повреждена контрольная сумма блока")
    raw = zlib.decompress(payload)
    out: List[Tuple[int, int, int, int]] = []
    unpack_from = RECORD_STRUCT.unpack_from
    step = RECORD_STRUCT.size
    for i in range(count):
        sid, dt, delay, flags = unpack_from(raw, i * step)
        if filter_sid == -1 or sid == filter_sid:
            out.append((sid, min_ts + dt, delay, flags))
    return out


def bench_immutable_blocks(
    n_sub: int, n_act: int, n_svc: int, n_own: int, batches: int = 48
) -> Dict[str, object]:
    tmpdir = tempfile.mkdtemp(prefix="mst-bench-blk-")
    try:
        index: List[Tuple[int, int, str]] = []
        total_written_bytes = 0
        total_points = 0
        t_write_start = time.perf_counter()
        for b in range(batches):
            recs = generate_batch_records(n_sub, n_act, n_svc, n_own, b)
            total_points += len(recs)
            min_ts = min(r[1] for r in recs)
            max_ts = max(r[1] for r in recs)
            fname = f"raw_{b:04d}_{min_ts}_{max_ts}.mstb"
            fpath = os.path.join(tmpdir, fname)
            total_written_bytes += write_immutable_block(fpath, recs)
            index.append((min_ts, max_ts, fpath))
        write_ms = (time.perf_counter() - t_write_start) * 1000.0

        disk_bytes = sum(
            os.path.getsize(os.path.join(tmpdir, f)) for f in os.listdir(tmpdir)
        )

        # Чтение 1 ряда (sid=0) за 24 ч
        t0 = time.perf_counter()
        pts_24h = []
        for _min_ts, _max_ts, fpath in index:
            pts_24h.extend(read_immutable_block(fpath, filter_sid=0))
        read_1series_24h_ms = (time.perf_counter() - t0) * 1000.0

        # Чтение 1 ряда (sid=0) за последний 1 ч (2 блока)
        t1 = time.perf_counter()
        pts_1h = []
        for _min_ts, _max_ts, fpath in index[-2:]:
            pts_1h.extend(read_immutable_block(fpath, filter_sid=0))
        read_1series_1h_ms = (time.perf_counter() - t1) * 1000.0

        # Чтение всех рядов за последний 1 ч (2 блока)
        t2 = time.perf_counter()
        pts_all_1h = []
        for _min_ts, _max_ts, fpath in index[-2:]:
            pts_all_1h.extend(read_immutable_block(fpath, filter_sid=-1))
        read_all_1h_ms = (time.perf_counter() - t2) * 1000.0

        return {
            "format": "immutable_blocks_v1",
            "series_count": n_sub + n_act + n_svc + n_own + 4,
            "batches": batches,
            "points": total_points,
            "disk_bytes": disk_bytes,
            "written_bytes": total_written_bytes,
            "write_ms": round(write_ms, 2),
            "read_1series_24h_ms": round(read_1series_24h_ms, 2),
            "read_1series_1h_ms": round(read_1series_1h_ms, 2),
            "read_all_1h_ms": round(read_all_1h_ms, 2),
            "verify_counts": [len(pts_24h), len(pts_1h), len(pts_all_1h)],
            "peak_rss_kib": get_peak_rss_kib(),
        }
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)


def bench_sqlite_batch(
    n_sub: int, n_act: int, n_svc: int, n_own: int, batches: int = 48
) -> Dict[str, object]:
    tmpdir = tempfile.mkdtemp(prefix="mst-bench-sql-")
    try:
        db_path = os.path.join(tmpdir, "monitoring.db")
        wal_path = db_path + "-wal"
        conn = sqlite3.connect(db_path)
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=NORMAL")
        conn.execute("PRAGMA page_size=4096")
        conn.execute(
            "CREATE TABLE points ("
            "series_id INTEGER NOT NULL, "
            "ts_s INTEGER NOT NULL, "
            "delay_ms INTEGER NOT NULL, "
            "flags INTEGER NOT NULL, "
            "PRIMARY KEY (series_id, ts_s)"
            ") WITHOUT ROWID"
        )
        conn.commit()

        # Измеряем суммарный объём записи через WAL до checkpoint + финальный checkpoint
        total_written_bytes = 0
        total_points = 0
        t_write_start = time.perf_counter()
        last_ts = 0
        for b in range(batches):
            recs = generate_batch_records(n_sub, n_act, n_svc, n_own, b)
            total_points += len(recs)
            last_ts = max(last_ts, max(r[1] for r in recs))
            with conn:
                conn.executemany(
                    "INSERT OR REPLACE INTO points(series_id, ts_s, delay_ms, flags) "
                    "VALUES (?, ?, ?, ?)",
                    recs,
                )
            # Каждая транзакция дописывает изменённые страницы в WAL; при
            # checkpoint страницы переносятся в основной файл (удвоение записи).
            wal_sz = os.path.getsize(wal_path) if os.path.exists(wal_path) else 0
            conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            # Запись в WAL + перенос страниц в основной файл БД
            total_written_bytes += wal_sz * 2
        write_ms = (time.perf_counter() - t_write_start) * 1000.0

        disk_bytes = os.path.getsize(db_path)

        # Чтение 1 ряда за 24 ч
        t0 = time.perf_counter()
        pts_24h = conn.execute(
            "SELECT series_id, ts_s, delay_ms, flags FROM points "
            "WHERE series_id = 0 ORDER BY ts_s"
        ).fetchall()
        read_1series_24h_ms = (time.perf_counter() - t0) * 1000.0

        # Чтение 1 ряда за последний 1 ч
        cutoff_1h = last_ts - 3600 + 1
        t1 = time.perf_counter()
        pts_1h = conn.execute(
            "SELECT series_id, ts_s, delay_ms, flags FROM points "
            "WHERE series_id = 0 AND ts_s >= ? ORDER BY ts_s",
            (cutoff_1h,),
        ).fetchall()
        read_1series_1h_ms = (time.perf_counter() - t1) * 1000.0

        # Чтение всех рядов за последний 1 ч
        t2 = time.perf_counter()
        pts_all_1h = conn.execute(
            "SELECT series_id, ts_s, delay_ms, flags FROM points "
            "WHERE ts_s >= ?",
            (cutoff_1h,),
        ).fetchall()
        read_all_1h_ms = (time.perf_counter() - t2) * 1000.0

        conn.close()
        return {
            "format": "sqlite_wal_batch",
            "series_count": n_sub + n_act + n_svc + n_own + 4,
            "batches": batches,
            "points": total_points,
            "disk_bytes": disk_bytes,
            "written_bytes": total_written_bytes,
            "write_ms": round(write_ms, 2),
            "read_1series_24h_ms": round(read_1series_24h_ms, 2),
            "read_1series_1h_ms": round(read_1series_1h_ms, 2),
            "read_all_1h_ms": round(read_all_1h_ms, 2),
            "verify_counts": [len(pts_24h), len(pts_1h), len(pts_all_1h)],
            "peak_rss_kib": get_peak_rss_kib(),
        }
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)


def run_isolated(fmt: str, k_series: int, batches: int = 48) -> Dict[str, object]:
    """Запускает один замер в отдельном процессе для честного измерения RSS."""
    out = subprocess.check_output(
        [sys.executable, "-B", __file__, "--single", fmt, str(k_series), str(batches)],
        text=True,
    )
    return json.loads(out)


def main() -> int:
    if len(sys.argv) == 5 and sys.argv[1] == "--single":
        fmt = sys.argv[2]
        k = int(sys.argv[3])
        batches = int(sys.argv[4])
        n_sub, n_act, n_svc, n_own = PROFILES[k]
        if fmt == "blocks":
            res = bench_immutable_blocks(n_sub, n_act, n_svc, n_own, batches=batches)
        elif fmt == "sqlite":
            res = bench_sqlite_batch(n_sub, n_act, n_svc, n_own, batches=batches)
        else:
            raise SystemExit(f"Неизвестный формат: {fmt}")
        print(json.dumps(res, ensure_ascii=False))
        return 0

    results = []
    for k in (78, 202, 634):
        results.append(run_isolated("blocks", k, 48))
        results.append(run_isolated("sqlite", k, 48))
    print(json.dumps(results, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
