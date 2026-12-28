#!/usr/bin/env python3
"""Расчёт интервалов доступности, простоя и покрытия по наблюдениям.

Модуль строит полуинтервалы `[start_s, end_s)` в UTC по монотонной
последовательности наблюдений, учитывает срок свежести, скачки системных
часов, рестарты/смены поколений, перекрытия с глобальными сбоями и нулевые
знаменатели.
"""

from dataclasses import dataclass
from typing import Iterable, List, Optional, Sequence, Tuple


STATE_UP = "up"
STATE_DOWN = "down"
STATE_UNKNOWN = "unknown"


@dataclass(frozen=True)
class Observation:
    ts_utc_s: float
    ok: bool
    mono_s: Optional[float] = None
    quality: str = "verified"
    generation: Optional[str] = None


@dataclass(frozen=True)
class TimeInterval:
    start_s: float
    end_s: float
    state: str

    @property
    def duration_s(self) -> float:
        return max(0.0, self.end_s - self.start_s)


@dataclass(frozen=True)
class AvailabilitySummary:
    presence_s: float
    node_up_s: float
    node_down_s: float
    node_known_s: float
    global_outage_s: float
    conn_down_s: float
    conn_known_s: float
    unknown_s: float
    node_uptime_pct: Optional[float]
    conn_uptime_pct: Optional[float]
    node_coverage_pct: Optional[float]


def merge_ranges(
    ranges: Iterable[Tuple[float, float]],
    clip_start: Optional[float] = None,
    clip_end: Optional[float] = None,
) -> List[Tuple[float, float]]:
    """Объединяет перекрывающиеся и смежные полуинтервалы `[start, end)`."""
    cleaned: List[Tuple[float, float]] = []
    for start, end in ranges:
        s = float(start)
        e = float(end)
        if clip_start is not None and s < clip_start:
            s = float(clip_start)
        if clip_end is not None and e > clip_end:
            e = float(clip_end)
        if e > s:
            cleaned.append((s, e))
    if not cleaned:
        return []
    cleaned.sort(key=lambda r: (r[0], r[1]))
    merged: List[Tuple[float, float]] = [cleaned[0]]
    for s, e in cleaned[1:]:
        prev_s, prev_e = merged[-1]
        if s <= prev_e:
            merged[-1] = (prev_s, max(prev_e, e))
        else:
            merged.append((s, e))
    return merged


def _subtract_ranges(
    start: float,
    end: float,
    excluded: Sequence[Tuple[float, float]],
) -> List[Tuple[float, float]]:
    """Возвращает части `[start, end)`, не покрытые отсортированными `excluded`."""
    if end <= start:
        return []
    result: List[Tuple[float, float]] = []
    cursor = start
    for ex_s, ex_e in excluded:
        if ex_e <= cursor:
            continue
        if ex_s >= end:
            break
        if ex_s > cursor:
            result.append((cursor, min(ex_s, end)))
        cursor = max(cursor, ex_e)
        if cursor >= end:
            break
    if cursor < end:
        result.append((cursor, end))
    return result


def _append_coalesced(
    out: List[TimeInterval],
    start_s: float,
    end_s: float,
    state: str,
) -> None:
    if end_s <= start_s:
        return
    if out and out[-1].state == state and abs(out[-1].end_s - start_s) <= 1e-9:
        out[-1] = TimeInterval(out[-1].start_s, end_s, state)
    else:
        out.append(TimeInterval(start_s, end_s, state))


def build_intervals(
    observations: Sequence[Observation],
    window_start_s: float,
    window_end_s: float,
    *,
    freshness_s: float,
    restart_times_s: Iterable[float] = (),
    clock_jump_tolerance_s: float = 5.0,
    presence_start_s: Optional[float] = None,
) -> List[TimeInterval]:
    """Строит полуинтервалы состояний в окне `[eff_start, window_end_s)`.

    Правила:
    - До первого наблюдения состояние `unknown` (не переносится назад).
    - При скачке системных часов (обратный ход UTC или расхождение с `mono_s`
      свыше `clock_jump_tolerance_s`) текущий интервал разрывается.
    - При рестарте (`restart_times_s`) или смене `generation` интервал
      завершается на моменте рестарта (или не длится до следующего наблюдения).
    - Наблюдение действует не дольше `freshness_s`; после истечения срока
      наступает `unknown`.
    - Наблюдения с `quality != "verified"` трактуются как `unknown`.
    """
    eff_start = float(window_start_s)
    if presence_start_s is not None and presence_start_s > eff_start:
        eff_start = float(presence_start_s)
    w_end = float(window_end_s)
    if w_end <= eff_start:
        return []
    if freshness_s <= 0:
        return [TimeInterval(eff_start, w_end, STATE_UNKNOWN)]

    restarts = sorted(float(t) for t in restart_times_s)

    # Если у всех наблюдений есть монотонные часы, идём в порядке mono_s,
    # чтобы корректно обнаруживать обратный и прямой скачок системных часов.
    obs_list = list(observations)
    if obs_list and all(o.mono_s is not None for o in obs_list):
        obs_list.sort(key=lambda o: o.mono_s)  # type: ignore[arg-type]

    known_segments: List[TimeInterval] = []
    n = len(obs_list)
    for idx, obs in enumerate(obs_list):
        state = (
            STATE_UNKNOWN
            if obs.quality != "verified"
            else (STATE_UP if obs.ok else STATE_DOWN)
        )
        if state == STATE_UNKNOWN:
            continue

        seg_start = float(obs.ts_utc_s)
        seg_end = seg_start + float(freshness_s)

        if idx + 1 < n:
            nxt = obs_list[idx + 1]
            clock_jumped = False
            if nxt.ts_utc_s < obs.ts_utc_s:
                clock_jumped = True
            elif obs.mono_s is not None and nxt.mono_s is not None:
                dt_wall = nxt.ts_utc_s - obs.ts_utc_s
                dt_mono = nxt.mono_s - obs.mono_s
                if abs(dt_wall - dt_mono) > clock_jump_tolerance_s:
                    clock_jumped = True

            if clock_jumped:
                # При скачке часов разрываем интервал: статус не тянется через скачок.
                seg_end = seg_start
            else:
                if nxt.ts_utc_s < seg_end:
                    seg_end = float(nxt.ts_utc_s)
                if (
                    obs.generation is not None
                    and nxt.generation is not None
                    and obs.generation != nxt.generation
                ):
                    # Смена поколения между наблюдениями разрывает интервал.
                    seg_end = seg_start

        # Ограничиваем интервал первым рестартом после seg_start
        for r_ts in restarts:
            if seg_start <= r_ts < seg_end:
                seg_end = r_ts
                break

        # Обрезаем по окну
        c_start = max(eff_start, seg_start)
        c_end = min(w_end, seg_end)
        if c_end > c_start:
            known_segments.append(TimeInterval(c_start, c_end, state))

    # Сортируем подтверждённые сегменты по UTC и заполняем промежутки `unknown`
    known_segments.sort(key=lambda seg: (seg.start_s, seg.end_s))
    intervals: List[TimeInterval] = []
    cursor = eff_start
    for seg in known_segments:
        if seg.end_s <= cursor:
            continue
        seg_s = max(seg.start_s, cursor)
        if seg_s > cursor:
            _append_coalesced(intervals, cursor, seg_s, STATE_UNKNOWN)
        _append_coalesced(intervals, seg_s, seg.end_s, seg.state)
        cursor = seg.end_s
    if cursor < w_end:
        _append_coalesced(intervals, cursor, w_end, STATE_UNKNOWN)
    return intervals


def compute_availability(
    intervals: Sequence[TimeInterval],
    window_start_s: float,
    window_end_s: float,
    *,
    global_outages: Iterable[Tuple[float, float]] = (),
    presence_start_s: Optional[float] = None,
) -> AvailabilitySummary:
    """Вычисляет доступность ноды, доступность соединения и покрытие.

    - Периоды подтверждённого глобального сбоя (`global_outages`) исключаются
      из знаменателя ноды, но включаются в простой и знаменатель соединения
      с объединением перекрытий.
    - При нулевом знаменателе соответствующий процент равен `None`.
    """
    eff_start = float(window_start_s)
    if presence_start_s is not None and presence_start_s > eff_start:
        eff_start = float(presence_start_s)
    w_end = float(window_end_s)
    presence_s = max(0.0, w_end - eff_start)

    merged_global = merge_ranges(global_outages, clip_start=eff_start, clip_end=w_end)
    global_outage_s = sum(e - s for s, e in merged_global)

    node_up_s = 0.0
    node_down_s = 0.0
    unknown_outside_global_s = 0.0

    for iv in intervals:
        s = max(eff_start, iv.start_s)
        e = min(w_end, iv.end_s)
        if e <= s:
            continue
        for part_s, part_e in _subtract_ranges(s, e, merged_global):
            dur = part_e - part_s
            if iv.state == STATE_UP:
                node_up_s += dur
            elif iv.state == STATE_DOWN:
                node_down_s += dur
            else:
                unknown_outside_global_s += dur

    node_known_s = node_up_s + node_down_s
    conn_down_s = global_outage_s + node_down_s
    conn_known_s = global_outage_s + node_known_s

    node_uptime_pct = (
        ((node_known_s - node_down_s) / node_known_s) * 100.0
        if node_known_s > 0.0
        else None
    )
    conn_uptime_pct = (
        ((conn_known_s - conn_down_s) / conn_known_s) * 100.0
        if conn_known_s > 0.0
        else None
    )
    node_coverage_pct = (
        (node_known_s / presence_s) * 100.0
        if presence_s > 0.0
        else None
    )

    return AvailabilitySummary(
        presence_s=presence_s,
        node_up_s=node_up_s,
        node_down_s=node_down_s,
        node_known_s=node_known_s,
        global_outage_s=global_outage_s,
        conn_down_s=conn_down_s,
        conn_known_s=conn_known_s,
        unknown_s=unknown_outside_global_s,
        node_uptime_pct=node_uptime_pct,
        conn_uptime_pct=conn_uptime_pct,
        node_coverage_pct=node_coverage_pct,
    )
