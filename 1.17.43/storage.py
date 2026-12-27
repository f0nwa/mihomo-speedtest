#!/usr/bin/env python3
"""Отказоустойчивое хранилище сырых точек мониторинга на неизменяемых блоках MSTB v1.

Архитектура сохранения:
1. Точки накапливаются в ограниченном RAM-буфере.
2. При сохранении (`flush`) блок полностью собирается, сжимается (`zlib`) и
   проверяется по CRC32 во временном каталоге (`tmp_dir`, на роутере `/tmp`).
3. После проверки свободного места блок один раз копируется во временный файл
   рядом с целью в `data_dir`, синхронизируется (`fsync`) и атомарно
   переименовывается (`os.replace`).
4. Повреждение последнего блока, нехватка места (`ENOSPC`), режим `read-only`
   или прерывание записи не затрагивают ранее сохранённые неизменяемые блоки.
"""

from dataclasses import dataclass
import os
import shutil
import struct
import tempfile
import time
import zlib
from typing import Callable, Dict, Iterable, List, Optional, Sequence, Tuple


BLOCK_MAGIC = b"MSTB"
BLOCK_VERSION = 1
BLOCK_KIND_RAW = 0

# magic(4), version(H), kind(H), count(I), min_ts(Q), max_ts(Q), crc32(I)
HEADER_STRUCT = struct.Struct("<4sHHIQQI")
# series_id(I), ts_offset_s(I), delay_ms(H), flags(H)
RECORD_STRUCT = struct.Struct("<IIHH")

FLAG_OK = 1 << 0
FLAG_VERIFIED = 1 << 1


@dataclass(frozen=True)
class RawPoint:
    series_id: int
    ts_s: int
    delay_ms: int
    ok: bool
    verified: bool = True

    def to_flags(self) -> int:
        flags = 0
        if self.ok:
            flags |= FLAG_OK
        if self.verified:
            flags |= FLAG_VERIFIED
        return flags

    @classmethod
    def from_tuple(cls, sid: int, ts_s: int, delay_ms: int, flags: int) -> "RawPoint":
        return cls(
            series_id=sid,
            ts_s=ts_s,
            delay_ms=delay_ms,
            ok=bool(flags & FLAG_OK),
            verified=bool(flags & FLAG_VERIFIED),
        )


@dataclass(frozen=True)
class BlockMeta:
    path: str
    seq: int
    min_ts: int
    max_ts: int
    count: int
    size_bytes: int


@dataclass(frozen=True)
class FlushResult:
    ok: bool
    written_points: int
    block_path: Optional[str]
    bytes_written: int
    error: Optional[str]
    last_flush_ts: Optional[float]


def encode_raw_block(points: Sequence[RawPoint]) -> Tuple[bytes, int, int]:
    """Кодирует последовательность RawPoint в бинарный блок MSTB v1."""
    if not points:
        raise ValueError("Нельзя закодировать пустой блок")
    ordered = sorted(points, key=lambda p: (p.ts_s, p.series_id))
    min_ts = ordered[0].ts_s
    max_ts = ordered[-1].ts_s
    if max_ts - min_ts > 0xFFFFFFFF:
        raise ValueError("Диапазон блока превышает uint32 секунд")

    raw = bytearray(len(ordered) * RECORD_STRUCT.size)
    pack_into = RECORD_STRUCT.pack_into
    step = RECORD_STRUCT.size
    offset = 0
    for pt in ordered:
        delay = max(0, min(65535, int(pt.delay_ms)))
        pack_into(raw, offset, int(pt.series_id), pt.ts_s - min_ts, delay, pt.to_flags())
        offset += step

    payload = zlib.compress(bytes(raw), level=6)
    crc = zlib.crc32(payload) & 0xFFFFFFFF
    header = HEADER_STRUCT.pack(
        BLOCK_MAGIC,
        BLOCK_VERSION,
        BLOCK_KIND_RAW,
        len(ordered),
        min_ts,
        max_ts,
        crc,
    )
    return header + payload, min_ts, max_ts


def decode_raw_block(
    data: bytes,
    *,
    series_id: Optional[int] = None,
    start_ts: Optional[int] = None,
    end_ts: Optional[int] = None,
) -> Tuple[int, int, int, List[RawPoint]]:
    """Проверяет целостность и декодирует бинарный блок MSTB v1."""
    if len(data) < HEADER_STRUCT.size:
        raise ValueError("Блок усечён: меньше размера заголовка")
    magic, ver, kind, count, min_ts, max_ts, expected_crc = HEADER_STRUCT.unpack_from(
        data, 0
    )
    if magic != BLOCK_MAGIC:
        raise ValueError("Некорректная сигнатура блока")
    if ver != BLOCK_VERSION:
        raise ValueError(f"Неподдерживаемая версия блока: {ver}")
    if kind != BLOCK_KIND_RAW:
        raise ValueError(f"Некорректный тип блока: {kind}")
    payload = data[HEADER_STRUCT.size:]
    actual_crc = zlib.crc32(payload) & 0xFFFFFFFF
    if actual_crc != expected_crc:
        raise ValueError("Повреждена контрольная сумма CRC32")

    try:
        raw = zlib.decompress(payload)
    except zlib.error as exc:
        raise ValueError(f"Ошибка распаковки zlib: {exc}") from exc

    expected_len = count * RECORD_STRUCT.size
    if len(raw) != expected_len:
        raise ValueError(
            f"Несовпадение длины данных блока: {len(raw)} != {expected_len}"
        )

    out: List[RawPoint] = []
    unpack_from = RECORD_STRUCT.unpack_from
    step = RECORD_STRUCT.size
    for idx in range(count):
        sid, dt, delay, flags = unpack_from(raw, idx * step)
        if series_id is not None and sid != series_id:
            continue
        ts = min_ts + dt
        if start_ts is not None and ts < start_ts:
            continue
        if end_ts is not None and ts > end_ts:
            continue
        out.append(RawPoint.from_tuple(sid, ts, delay, flags))

    return min_ts, max_ts, count, out


def _parse_block_seq(filename: str) -> int:
    # Формат: raw_<seq>_<min_ts>_<max_ts>.mstb
    parts = filename[:-5].split("_")
    if len(parts) >= 2 and parts[0] == "raw":
        try:
            return int(parts[1])
        except ValueError:
            return 0
    return 0


class BlockStore:
    """RAM-буфер и каталог неизменяемых блоков MSTB v1."""

    def __init__(
        self,
        data_dir: str,
        *,
        tmp_dir: Optional[str] = None,
        max_buffer_points: int = 50000,
        min_free_bytes: int = 1024 * 1024,
        fsync: bool = True,
        disk_usage_fn: Callable[[str], Tuple[int, int, int]] = shutil.disk_usage,
        now_fn: Callable[[], float] = time.time,
    ) -> None:
        self.data_dir = os.path.abspath(data_dir)
        self.tmp_dir = os.path.abspath(tmp_dir) if tmp_dir else tempfile.gettempdir()
        self.max_buffer_points = max(1, int(max_buffer_points))
        self.min_free_bytes = max(0, int(min_free_bytes))
        self.fsync = bool(fsync)
        self._disk_usage = disk_usage_fn
        self._now = now_fn

        self._buffer: List[RawPoint] = []
        self._blocks: List[BlockMeta] = []
        self._corrupted: List[Tuple[str, str]] = []
        self._next_seq: int = 1
        self._dropped_points: int = 0
        self._buffer_overflows: int = 0
        self._last_flush_ts: Optional[float] = None
        self._last_error: Optional[str] = None

        if not os.path.exists(self.data_dir):
            os.makedirs(self.data_dir, exist_ok=True)
        self.scan_and_recover()

    def scan_and_recover(self) -> None:
        """Перестраивает индекс по блокам, убирает брошенные .tmp и изолирует битые."""
        self._blocks = []
        self._corrupted = []
        max_seq = 0

        try:
            entries = sorted(os.listdir(self.data_dir))
        except OSError as exc:
            self._last_error = f"Не удалось прочитать каталог хранилища: {exc}"
            return

        for fname in entries:
            fpath = os.path.join(self.data_dir, fname)
            if ".tmp" in fname:
                try:
                    os.unlink(fpath)
                except OSError:
                    # В read-only каталоге просто пропускаем брошенный .tmp
                    pass
                continue
            if not (fname.startswith("raw_") and fname.endswith(".mstb")):
                continue
            seq = _parse_block_seq(fname)
            if seq > max_seq:
                max_seq = seq
            try:
                with open(fpath, "rb") as fh:
                    data = fh.read()
                min_ts, max_ts, count, _ = decode_raw_block(data)
                self._blocks.append(
                    BlockMeta(
                        path=fpath,
                        seq=seq,
                        min_ts=min_ts,
                        max_ts=max_ts,
                        count=count,
                        size_bytes=len(data),
                    )
                )
            except (OSError, ValueError) as exc:
                self._corrupted.append((fpath, str(exc)))

        self._blocks.sort(key=lambda b: (b.min_ts, b.seq))
        self._next_seq = max_seq + 1

    def append(self, point: RawPoint) -> None:
        """Добавляет точку в RAM-буфер с защитой от неограниченного роста."""
        if len(self._buffer) >= self.max_buffer_points:
            # Сдвигаем старейшие 10% (минимум 1 точку), чтобы сохранить хвост
            drop_n = max(1, self.max_buffer_points // 10)
            del self._buffer[:drop_n]
            self._dropped_points += drop_n
            self._buffer_overflows += 1
        self._buffer.append(point)

    def append_many(self, points: Iterable[RawPoint]) -> None:
        for pt in points:
            self.append(pt)

    def flush(self) -> FlushResult:
        """Атомарно сохраняет RAM-буфер в новый неизменяемый блок."""
        if not self._buffer:
            return FlushResult(
                ok=True,
                written_points=0,
                block_path=None,
                bytes_written=0,
                error=None,
                last_flush_ts=self._last_flush_ts,
            )

        snapshot = list(self._buffer)
        blob, min_ts, max_ts = encode_raw_block(snapshot)

        # 1. Подготовка и самопроверка блока во временном каталоге (RAM /tmp)
        tmp_work_path: Optional[str] = None
        stage_path: Optional[str] = None
        try:
            fd, tmp_work_path = tempfile.mkstemp(
                prefix="mst-blk-", suffix=".mstb.tmp", dir=self.tmp_dir
            )
            try:
                with os.fdopen(fd, "wb") as fh:
                    fh.write(blob)
                    fh.flush()
            except BaseException:
                raise

            # Верификация подготовленного блока перед копированием в data_dir
            with open(tmp_work_path, "rb") as fh:
                verified_blob = fh.read()
            decode_raw_block(verified_blob)

            # 2. Проверка свободного места в целевом каталоге
            usage = self._disk_usage(self.data_dir)
            free_bytes = usage[2] if isinstance(usage, tuple) else getattr(usage, "free", 0)
            if free_bytes < len(verified_blob) + self.min_free_bytes:
                raise OSError(
                    f"Недостаточно свободного места: свободно {free_bytes} Б, "
                    f"требуется {len(verified_blob) + self.min_free_bytes} Б"
                )

            # 3. Однократная запись во временный файл рядом с целью и атомарный rename
            seq = self._next_seq
            final_name = f"raw_{seq:06d}_{min_ts}_{max_ts}.mstb"
            final_path = os.path.join(self.data_dir, final_name)
            stage_path = os.path.join(
                self.data_dir, f".{final_name}.tmp.{os.getpid()}"
            )

            with open(stage_path, "wb") as dst:
                dst.write(verified_blob)
                dst.flush()
                if self.fsync:
                    os.fsync(dst.fileno())

            os.replace(stage_path, final_path)
            stage_path = None

            self._blocks.append(
                BlockMeta(
                    path=final_path,
                    seq=seq,
                    min_ts=min_ts,
                    max_ts=max_ts,
                    count=len(snapshot),
                    size_bytes=len(verified_blob),
                )
            )
            self._blocks.sort(key=lambda b: (b.min_ts, b.seq))
            self._next_seq = seq + 1
            self._buffer.clear()
            self._last_flush_ts = self._now()
            self._last_error = None
            return FlushResult(
                ok=True,
                written_points=len(snapshot),
                block_path=final_path,
                bytes_written=len(verified_blob),
                error=None,
                last_flush_ts=self._last_flush_ts,
            )
        except (OSError, ValueError) as exc:
            self._last_error = str(exc)
            return FlushResult(
                ok=False,
                written_points=0,
                block_path=None,
                bytes_written=0,
                error=self._last_error,
                last_flush_ts=self._last_flush_ts,
            )
        finally:
            if tmp_work_path and os.path.exists(tmp_work_path):
                try:
                    os.unlink(tmp_work_path)
                except OSError:
                    pass
            if stage_path and os.path.exists(stage_path):
                try:
                    os.unlink(stage_path)
                except OSError:
                    pass

    def read_range(
        self,
        start_ts: int,
        end_ts: int,
        *,
        series_id: Optional[int] = None,
        include_buffer: bool = True,
    ) -> List[RawPoint]:
        """Читает точки за `[start_ts, end_ts]` из исправных блоков и RAM-буфера."""
        by_key: Dict[Tuple[int, int], RawPoint] = {}

        for meta in self._blocks:
            if meta.max_ts < start_ts or meta.min_ts > end_ts:
                continue
            try:
                with open(meta.path, "rb") as fh:
                    data = fh.read()
                _, _, _, pts = decode_raw_block(
                    data, series_id=series_id, start_ts=start_ts, end_ts=end_ts
                )
            except (OSError, ValueError) as exc:
                self._corrupted.append((meta.path, str(exc)))
                continue
            for pt in pts:
                by_key[(pt.series_id, pt.ts_s)] = pt

        if include_buffer:
            for pt in self._buffer:
                if series_id is not None and pt.series_id != series_id:
                    continue
                if start_ts <= pt.ts_s <= end_ts:
                    by_key[(pt.series_id, pt.ts_s)] = pt

        result = list(by_key.values())
        result.sort(key=lambda p: (p.ts_s, p.series_id))
        return result

    def delete_block(self, path: str) -> bool:
        """Удаляет устаревший блок и убирает его из RAM-индекса."""
        try:
            os.unlink(path)
        except OSError:
            return False
        self._blocks = [b for b in self._blocks if b.path != path]
        return True

    @property
    def blocks(self) -> List[BlockMeta]:
        return list(self._blocks)

    @property
    def corrupted_blocks(self) -> List[Tuple[str, str]]:
        return list(self._corrupted)

    def status(self) -> Dict[str, object]:
        return {
            "buffer_points": len(self._buffer),
            "dropped_points": self._dropped_points,
            "buffer_overflows": self._buffer_overflows,
            "blocks_count": len(self._blocks),
            "corrupted_count": len(self._corrupted),
            "corrupted_blocks": [p for p, _ in self._corrupted],
            "last_flush_ts": self._last_flush_ts,
            "last_error": self._last_error,
        }
