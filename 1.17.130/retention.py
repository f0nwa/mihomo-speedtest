#!/usr/bin/env python3
"""Сроки хранения, агрегация (5 мин, 1 ч, 1 день) и отдельный журнал инцидентов.

Поддерживает:
- профили глубины хранения из ТЗ (целевой профиль В: raw 1 д, 5m 7 д, 1h 30 д,
  1d 90 д, инциденты 180 д);
- детерминированную идемпотентную агрегацию без двойного счёта;
- объединение компактных гистограмм задержек (без усреднения перцентилей);
- порядок «сначала зафиксировать старший уровень, затем удалить истёкшие блоки»;
- отдельное атомарное хранение и очистку инцидентов.
"""

from dataclasses import dataclass
import json
import os
import tempfile
import zlib
from typing import Dict, Iterable, List, Optional, Sequence, Tuple

from monitoring.storage import BlockStore, RawPoint


STEP_5M = 300
STEP_1H = 3600
STEP_1D = 86400
SEC_PER_DAY = 86400

# 32 верхние границы корзин гистограммы задержек (мс).
HIST_BOUNDS: Tuple[int, ...] = (
    5, 10, 15, 20, 30, 40, 50, 65,
    80, 100, 120, 150, 180, 220, 260, 320,
    400, 500, 650, 800, 1000, 1300, 1700, 2200,
    3000, 4000, 5500, 7500, 10000, 15000, 30000, 65535,
)


@dataclass(frozen=True)
class RetentionPolicy:
    raw_days: int = 1
    m5_days: int = 7
    h1_days: int = 30
    d1_days: int = 90
    incidents_days: int = 180

    @classmethod
    def profile_short(cls) -> "RetentionPolicy":
        return cls(raw_days=1, m5_days=1, h1_days=1, d1_days=1, incidents_days=7)

    @classmethod
    def profile_medium(cls) -> "RetentionPolicy":
        return cls(raw_days=1, m5_days=7, h1_days=30, d1_days=30, incidents_days=30)

    @classmethod
    def profile_full(cls) -> "RetentionPolicy":
        return cls(raw_days=1, m5_days=7, h1_days=30, d1_days=90, incidents_days=180)


def histogram_bucket_index(delay_ms: int) -> int:
    val = max(0, int(delay_ms))
    for idx, bound in enumerate(HIST_BOUNDS):
        if val <= bound:
            return idx
    return len(HIST_BOUNDS) - 1


def histogram_percentile(hist: Sequence[int], q: float) -> Optional[float]:
    """Оценивает перцентиль `q` (0..1) по гистограмме с линейной интерполяцией."""
    total = sum(hist)
    if total <= 0:
        return None
    rank = max(0.0, min(1.0, float(q))) * total
    if rank <= 0.0:
        for idx, cnt in enumerate(hist):
            if cnt > 0:
                lo = 0 if idx == 0 else HIST_BOUNDS[idx - 1]
                return float(lo)
        return None

    acc = 0
    for idx, cnt in enumerate(hist):
        if cnt <= 0:
            continue
        prev_acc = acc
        acc += cnt
        if acc >= rank:
            lo = 0.0 if idx == 0 else float(HIST_BOUNDS[idx - 1])
            hi = float(HIST_BOUNDS[idx])
            frac = (rank - prev_acc) / float(cnt)
            return lo + frac * (hi - lo)
    return float(HIST_BOUNDS[-1])


def exact_percentile(values: Sequence[int], q: float) -> Optional[float]:
    """Точный перцентиль по отсортированной выборке (для сравнения с гистограммой)."""
    if not values:
        return None
    ordered = sorted(values)
    n = len(ordered)
    if n == 1:
        return float(ordered[0])
    pos = max(0.0, min(1.0, float(q))) * (n - 1)
    lo = int(pos)
    hi = min(n - 1, lo + 1)
    frac = pos - lo
    return ordered[lo] + frac * (ordered[hi] - ordered[lo])


@dataclass(frozen=True)
class AggBucket:
    series_id: int
    bucket_start_s: int
    step_s: int
    ok_count: int
    fail_count: int
    unknown_count: int
    min_ms: int
    max_ms: int
    sum_ms: int
    hist: Tuple[int, ...]

    @property
    def mean_ms(self) -> Optional[float]:
        return (self.sum_ms / float(self.ok_count)) if self.ok_count > 0 else None

    @property
    def p50_ms(self) -> Optional[float]:
        return histogram_percentile(self.hist, 0.50)

    @property
    def p95_ms(self) -> Optional[float]:
        return histogram_percentile(self.hist, 0.95)

    def to_dict(self) -> Dict[str, object]:
        return {
            "sid": self.series_id,
            "ts": self.bucket_start_s,
            "step": self.step_s,
            "ok": self.ok_count,
            "fail": self.fail_count,
            "unk": self.unknown_count,
            "min": self.min_ms,
            "max": self.max_ms,
            "sum": self.sum_ms,
            "h": list(self.hist),
        }

    @classmethod
    def from_dict(cls, data: Dict[str, object]) -> "AggBucket":
        return cls(
            series_id=int(data["sid"]),
            bucket_start_s=int(data["ts"]),
            step_s=int(data["step"]),
            ok_count=int(data["ok"]),
            fail_count=int(data["fail"]),
            unknown_count=int(data["unk"]),
            min_ms=int(data["min"]),
            max_ms=int(data["max"]),
            sum_ms=int(data["sum"]),
            hist=tuple(int(x) for x in data["h"]),
        )


def bucket_floor(ts_s: int, step_s: int) -> int:
    return (int(ts_s) // step_s) * step_s


def aggregate_points_to_buckets(
    points: Iterable[RawPoint],
    step_s: int,
) -> List[AggBucket]:
    """Агрегирует сырые точки в бакеты шага `step_s` с дедупликацией по (sid, ts)."""
    # Дедуплицируем сырые точки перед агрегацией, чтобы повтор не удваивал счёт
    unique_pts: Dict[Tuple[int, int], RawPoint] = {}
    for pt in points:
        unique_pts[(pt.series_id, pt.ts_s)] = pt

    grouped: Dict[Tuple[int, int], List[RawPoint]] = {}
    for pt in unique_pts.values():
        b_start = bucket_floor(pt.ts_s, step_s)
        grouped.setdefault((pt.series_id, b_start), []).append(pt)

    out: List[AggBucket] = []
    for (sid, b_start), grp in sorted(grouped.items()):
        ok_cnt = 0
        fail_cnt = 0
        unk_cnt = 0
        min_ms = 0
        max_ms = 0
        sum_ms = 0
        hist = [0] * len(HIST_BOUNDS)
        for pt in grp:
            if not pt.verified:
                unk_cnt += 1
            elif pt.ok and pt.delay_ms > 0:
                ok_cnt += 1
                d = int(pt.delay_ms)
                min_ms = d if ok_cnt == 1 else min(min_ms, d)
                max_ms = d if ok_cnt == 1 else max(max_ms, d)
                sum_ms += d
                hist[histogram_bucket_index(d)] += 1
            else:
                fail_cnt += 1
        out.append(
            AggBucket(
                series_id=sid,
                bucket_start_s=b_start,
                step_s=step_s,
                ok_count=ok_cnt,
                fail_count=fail_cnt,
                unknown_count=unk_cnt,
                min_ms=min_ms,
                max_ms=max_ms,
                sum_ms=sum_ms,
                hist=tuple(hist),
            )
        )
    return out


def rollup_buckets(
    source_buckets: Iterable[AggBucket],
    target_step_s: int,
) -> List[AggBucket]:
    """Сворачивает бакеты меньшего шага в `target_step_s` с объединением гистограмм."""
    # Дедуплицируем входные бакеты по (series_id, bucket_start_s)
    dedup_src: Dict[Tuple[int, int], AggBucket] = {}
    for b in source_buckets:
        if target_step_s % b.step_s != 0:
            raise ValueError(
                f"Целевой шаг {target_step_s} не кратен исходному {b.step_s}"
            )
        dedup_src[(b.series_id, b.bucket_start_s)] = b

    return sorted(_aggregate_unique(dedup_src.values(), target_step_s),
                  key=lambda b: (b.series_id, b.bucket_start_s))


def _aggregate_unique(rows: Iterable[AggBucket], step: int) -> Iterable[AggBucket]:
    """Для потока уникальных ключей храним лишь итоговые интервалы."""
    totals = {}
    for row in rows:
        if step % row.step_s:
            raise ValueError("Некратный шаг агрегации")
        start = bucket_floor(row.bucket_start_s, step)
        key = (row.series_id, start)
        prev = totals.get(key)
        if prev is None:
            totals[key] = AggBucket(row.series_id, start, step, row.ok_count, row.fail_count,
                                    row.unknown_count, row.min_ms, row.max_ms, row.sum_ms, row.hist)
        else:
            low = min(prev.min_ms, row.min_ms) if prev.ok_count and row.ok_count else max(prev.min_ms, row.min_ms)
            totals[key] = AggBucket(
                row.series_id, start, step, prev.ok_count + row.ok_count,
                prev.fail_count + row.fail_count, prev.unknown_count + row.unknown_count,
                low, max(prev.max_ms, row.max_ms), prev.sum_ms + row.sum_ms,
                tuple(a + b for a, b in zip(prev.hist, row.hist)),
            )
    yield from totals.values()


def _atomic_write_bytes(target_path: str, payload: bytes, tmp_dir: str) -> None:
    os.makedirs(os.path.dirname(target_path), exist_ok=True)
    fd, work_path = tempfile.mkstemp(prefix="mst-agg-", suffix=".tmp", dir=tmp_dir)
    stage_path = target_path + f".tmp.{os.getpid()}"
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(payload)
            fh.flush()
        with open(stage_path, "wb") as dst:
            dst.write(payload)
            dst.flush()
            os.fsync(dst.fileno())
        os.replace(stage_path, target_path)
        stage_path = None
    finally:
        if os.path.exists(work_path):
            try:
                os.unlink(work_path)
            except OSError:
                pass
        if stage_path and os.path.exists(stage_path):
            try:
                os.unlink(stage_path)
            except OSError:
                pass


class RollupStore:
    """Хранилище агрегированных уровней (`5m`, `1h`, `1d`) по UTC-суткам."""

    LEVEL_STEPS = {"5m": STEP_5M, "1h": STEP_1H, "1d": STEP_1D}

    def __init__(self, data_dir: str, *, tmp_dir: Optional[str] = None) -> None:
        self.data_dir = os.path.abspath(data_dir)
        self.tmp_dir = os.path.abspath(tmp_dir) if tmp_dir else tempfile.gettempdir()
        for level in self.LEVEL_STEPS:
            os.makedirs(os.path.join(self.data_dir, f"agg_{level}"), exist_ok=True)

    def _partition_path(self, level: str, day_start_s: int) -> str:
        return os.path.join(self.data_dir, f"agg_{level}", f"day_{day_start_s}.json.z")

    @staticmethod
    def _iter_partition(path: str) -> Iterable[AggBucket]:
        """Читает массив числовых записей по частям, включая старые файлы."""
        decoder = json.JSONDecoder()
        inflater = zlib.decompressobj()
        buf = ""
        pos = 0
        state = "start"
        with open(path, "rb") as fh:
            while not inflater.eof:
                chunk = inflater.unconsumed_tail or fh.read(8192)
                if not chunk:
                    raise ValueError("Оборвана сжатая партиция")
                buf = buf[pos:] + inflater.decompress(chunk, 32768).decode("ascii")
                pos = 0
                while pos < len(buf):
                    ch = buf[pos]
                    if ch.isspace():
                        pos += 1
                        continue
                    if state == "start" and ch == "[":
                        state = "first"
                    elif state in ("first", "next") and ch == "{":
                        try:
                            item, pos = decoder.raw_decode(buf, pos)
                        except json.JSONDecodeError:
                            if inflater.eof or len(buf) - pos > 32768:
                                raise
                            break
                        yield AggBucket.from_dict(item)
                        state = "separator"
                        continue
                    elif state in ("first", "separator") and ch == "]":
                        state = "end"
                    elif state == "separator" and ch == ",":
                        state = "next"
                    else:
                        raise ValueError("Неверный формат партиции")
                    pos += 1
            if state != "end" or inflater.unused_data or fh.read(1):
                raise ValueError("Неверное окончание партиции")

    def _merge_day(self, level: str, day_s: int, fresh: Iterable[AggBucket]) -> int:
        """Новые уникальные интервалы идут первыми, затем прежние без пересечений."""
        path = self._partition_path(level, day_s)
        compressor = zlib.compressobj(6)
        payload = bytearray(compressor.compress(b"["))
        seen = set()
        count = 0

        def emit(bucket):
            nonlocal count
            row = json.dumps(bucket.to_dict(), separators=(",", ":")).encode("ascii")
            payload.extend(compressor.compress((b"," if count else b"") + row))
            count += 1

        def key(bucket):
            # Одно число на интервал вместо кортежа и двух объектов int.
            return bucket.series_id * STEP_1D + (bucket.bucket_start_s - day_s)

        for bucket in fresh:
            seen.add(key(bucket))
            emit(bucket)
        saved = count
        if not saved:
            return 0
        if os.path.exists(path):
            for bucket in self._iter_partition(path):
                if key(bucket) not in seen:
                    emit(bucket)
        payload.extend(compressor.compress(b"]"))
        payload.extend(compressor.flush())
        if os.path.exists(path):
            with open(path, "rb") as fh:
                if fh.read() == payload:
                    return saved
        _atomic_write_bytes(path, payload, self.tmp_dir)
        return saved

    def upsert_buckets(self, level: str, buckets: Iterable[AggBucket]) -> int:
        """Идемпотентно сохраняет бакеты уровня (перезапись по (sid, bucket_start))."""
        by_day: Dict[int, List[AggBucket]] = {}
        for b in buckets:
            day_s = bucket_floor(b.bucket_start_s, STEP_1D)
            by_day.setdefault(day_s, []).append(b)

        saved = 0
        for day_s, day_buckets in sorted(by_day.items()):
            unique = {(b.series_id, b.bucket_start_s): b for b in day_buckets}
            self._merge_day(level, day_s, unique.values())
            saved += len(day_buckets)
        return saved

    def iter_days(self, level: str, start_ts: int, end_ts: int):
        directory = os.path.join(self.data_dir, f"agg_{level}")
        for name in sorted(os.listdir(directory)):
            if not (name.startswith("day_") and name.endswith(".json.z")):
                continue
            try:
                day = int(name[4:-7])
            except ValueError:
                continue
            if day <= end_ts and day + STEP_1D > start_ts:
                yield day, self._iter_partition(os.path.join(directory, name))

    def read_buckets(
        self,
        level: str,
        start_ts: int,
        end_ts: int,
        *,
        series_id: Optional[int] = None,
    ) -> List[AggBucket]:
        out: List[AggBucket] = []
        for _, part in self.iter_days(level, start_ts, end_ts):
            for b in part:
                if series_id is not None and b.series_id != series_id:
                    continue
                if start_ts <= b.bucket_start_s <= end_ts:
                    out.append(b)
        out.sort(key=lambda b: (b.bucket_start_s, b.series_id))
        return out

    def prune_level(self, level: str, cutoff_ts: int) -> int:
        """Удаляет партиции уровня, полностью завершившиеся до `cutoff_ts`."""
        level_dir = os.path.join(self.data_dir, f"agg_{level}")
        if not os.path.isdir(level_dir):
            return 0
        removed = 0
        for fname in sorted(os.listdir(level_dir)):
            if not (fname.startswith("day_") and fname.endswith(".json.z")):
                continue
            try:
                day_s = int(fname[4:-7])
            except ValueError:
                continue
            # Суточная партиция покрывает [day_s, day_s + 86400)
            if day_s + STEP_1D <= cutoff_ts:
                os.unlink(os.path.join(level_dir, fname))
                removed += 1
        return removed


@dataclass(frozen=True)
class IncidentRecord:
    incident_id: str
    started_at_s: int
    confirmed_at_s: int
    resolved_at_s: Optional[int]
    scope: str
    severity: str
    summary: str

    def to_dict(self) -> Dict[str, object]:
        return {
            "id": self.incident_id,
            "started_at_s": self.started_at_s,
            "confirmed_at_s": self.confirmed_at_s,
            "resolved_at_s": self.resolved_at_s,
            "scope": self.scope,
            "severity": self.severity,
            "summary": self.summary,
        }

    @classmethod
    def from_dict(cls, data: Dict[str, object]) -> "IncidentRecord":
        res = data.get("resolved_at_s")
        return cls(
            incident_id=str(data["id"]),
            started_at_s=int(data["started_at_s"]),
            confirmed_at_s=int(data["confirmed_at_s"]),
            resolved_at_s=(None if res is None else int(res)),
            scope=str(data["scope"]),
            severity=str(data["severity"]),
            summary=str(data["summary"]),
        )


class IncidentStore:
    """Отдельное атомарное хранилище инцидентов со своим сроком хранения."""

    def __init__(self, data_dir: str, *, tmp_dir: Optional[str] = None) -> None:
        self.data_dir = os.path.abspath(data_dir)
        self.tmp_dir = os.path.abspath(tmp_dir) if tmp_dir else tempfile.gettempdir()
        self.path = os.path.join(self.data_dir, "incidents.json")
        os.makedirs(self.data_dir, exist_ok=True)

    def load_all(self) -> List[IncidentRecord]:
        if not os.path.exists(self.path):
            return []
        with open(self.path, "r", encoding="utf-8") as fh:
            raw = json.load(fh)
        out = [IncidentRecord.from_dict(item) for item in raw]
        out.sort(key=lambda r: (r.started_at_s, r.incident_id))
        return out

    def _save_all(self, records: Sequence[IncidentRecord]) -> None:
        ordered = [r.to_dict() for r in sorted(records, key=lambda r: (r.started_at_s, r.incident_id))]
        payload = json.dumps(ordered, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        _atomic_write_bytes(self.path, payload, self.tmp_dir)

    def upsert(self, record: IncidentRecord) -> None:
        by_id = {r.incident_id: r for r in self.load_all()}
        by_id[record.incident_id] = record
        self._save_all(list(by_id.values()))

    def save_dicts(self, records: Sequence[Dict[str, object]]) -> None:
        """Атомарно сохраняет расширенные словари инцидентов (CorrelatedIncident)."""
        ordered = sorted(
            records,
            key=lambda r: (int(r.get("started_at_s", 0)), str(r.get("id", ""))),
            reverse=True,
        )
        payload = json.dumps(ordered, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        _atomic_write_bytes(self.path, payload, self.tmp_dir)

    def prune(self, now_s: int, retention_days: int) -> int:
        """Удаляет только закрытые инциденты старше `retention_days`."""
        cutoff = int(now_s) - int(retention_days) * SEC_PER_DAY
        records = self.load_all()
        kept: List[IncidentRecord] = []
        removed = 0
        for rec in records:
            if rec.resolved_at_s is not None and rec.resolved_at_s < cutoff:
                removed += 1
            else:
                kept.append(rec)
        if removed > 0:
            self._save_all(kept)
        return removed


def _hourly_windows(store: BlockStore, hours: List[int]) -> Iterable[AggBucket]:
    for hour in hours:
        points = store.read_range(hour, hour + STEP_1H - 1, include_buffer=False)
        yield from aggregate_points_to_buckets(points, STEP_5M)


def run_retention_cycle(
    raw_store: BlockStore,
    rollup_store: RollupStore,
    incident_store: IncidentStore,
    *,
    now_s: int,
    policy: RetentionPolicy,
) -> Dict[str, int]:
    """Выполняет полный цикл агрегации и очистки по срокам хранения.

    Порядок строго безопасный:
    1. Агрегирует все доступные сырые точки -> `5m`, затем `5m -> 1h`, `1h -> 1d`.
    2. Только после фиксации старших уровней удаляет истёкшие сырые блоки,
       затем истёкшие партиции `5m`, `1h`, `1d` и закрытые инциденты.
    """
    # Соседние блоки могут перекрываться. Читаем каждый час целиком ровно раз.
    hours = set()
    for meta in raw_store.blocks:
        hours.update(range(bucket_floor(meta.min_ts, STEP_1H), meta.max_ts + 1, STEP_1H))
    days: Dict[int, List[int]] = {}
    for hour in sorted(hours):
        days.setdefault(bucket_floor(hour, STEP_1D), []).append(hour)
    saved_5m = sum(rollup_store._merge_day("5m", day, _hourly_windows(raw_store, windows))
                   for day, windows in days.items())

    def aggregate_level(source, target):
        step = rollup_store.LEVEL_STEPS[target]
        end = now_s + SEC_PER_DAY
        saved = 0
        for day, rows in rollup_store.iter_days(source, 0, end):
            window = (row for row in rows if 0 <= row.bucket_start_s <= end)
            saved += rollup_store._merge_day(target, day, _aggregate_unique(window, step))
        return saved

    saved_1h = aggregate_level("5m", "1h")
    saved_1d = aggregate_level("1h", "1d")

    # 4. Удаление истёкших сырых блоков (только полностью завершившихся до cutoff)
    raw_cutoff = int(now_s) - policy.raw_days * SEC_PER_DAY
    pruned_raw = 0
    for meta in list(raw_store.blocks):
        if meta.max_ts < raw_cutoff:
            if raw_store.delete_block(meta.path):
                pruned_raw += 1

    # 5. Удаление истёкших партиций уровней и закрытых инцидентов
    pruned_5m = rollup_store.prune_level("5m", int(now_s) - policy.m5_days * SEC_PER_DAY)
    pruned_1h = rollup_store.prune_level("1h", int(now_s) - policy.h1_days * SEC_PER_DAY)
    pruned_1d = rollup_store.prune_level("1d", int(now_s) - policy.d1_days * SEC_PER_DAY)
    pruned_inc = incident_store.prune(now_s, policy.incidents_days)

    return {
        "saved_5m": saved_5m,
        "saved_1h": saved_1h,
        "saved_1d": saved_1d,
        "pruned_raw": pruned_raw,
        "pruned_5m": pruned_5m,
        "pruned_1h": pruned_1h,
        "pruned_1d": pruned_1d,
        "pruned_incidents": pruned_inc,
    }
