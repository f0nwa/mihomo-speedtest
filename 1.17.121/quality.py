#!/usr/bin/env python3
"""Объяснимый рейтинг качества нод (0-100) и выявление деградации.

Инварианты:
- при малой выборке (`sample_count < min_samples`) или отсутствии известных
  секунд рейтинг не выдаётся (`score=None`, `status="insufficient_data"`);
- пробелы наблюдения (`unknown`) не штрафуют рейтинг, а отражаются отдельно
  в покрытии;
- отсутствие замера скорости не считается нулём: вес перераспределяется между
  имеющимися метриками с явным объяснением;
- деградация выявляется сравнением с собственной базой той же ноды и цели.
"""

from dataclasses import dataclass
from typing import Dict, List, Optional, Tuple


@dataclass(frozen=True)
class RatingWeights:
    uptime: float = 0.40
    stability: float = 0.25
    latency: float = 0.20
    speed: float = 0.15


@dataclass(frozen=True)
class NodeMetrics:
    sample_count: int
    uptime_pct: Optional[float]          # 0..100 по известным секундам (без пробелов)
    coverage_pct: Optional[float]        # 0..100
    median_ms: Optional[float] = None
    p95_ms: Optional[float] = None
    error_rate_pct: Optional[float] = None  # 0..100
    speed_mbit: Optional[float] = None
    target: str = ""


@dataclass(frozen=True)
class RatingResult:
    status: str  # "ok" | "insufficient_data"
    score: Optional[float]
    breakdown: Dict[str, Optional[float]]
    explanation: List[str]


def _clamp(val: float, lo: float = 0.0, hi: float = 100.0) -> float:
    return max(lo, min(hi, float(val)))


def _score_latency(median_ms: float) -> float:
    # <= 40 мс -> 100, >= 500 мс -> 0
    if median_ms <= 40.0:
        return 100.0
    if median_ms >= 500.0:
        return 0.0
    return _clamp(100.0 * (500.0 - median_ms) / 460.0)


def _score_stability(median_ms: Optional[float], p95_ms: Optional[float], error_rate_pct: Optional[float]) -> Optional[float]:
    parts: List[float] = []
    if error_rate_pct is not None:
        parts.append(_clamp(100.0 - error_rate_pct * 2.0))
    if median_ms is not None and p95_ms is not None and median_ms > 0:
        # Относительный разброс (p95 - median) / median: <=0.2 -> 100, >=2.0 -> 0
        spread = max(0.0, (p95_ms - median_ms) / median_ms)
        if spread <= 0.2:
            parts.append(100.0)
        elif spread >= 2.0:
            parts.append(0.0)
        else:
            parts.append(_clamp(100.0 * (2.0 - spread) / 1.8))
    if not parts:
        return None
    return sum(parts) / float(len(parts))


def _score_speed(speed_mbit: float) -> float:
    # 0 Мбит/с -> 0, >= 100 Мбит/с -> 100
    return _clamp((speed_mbit / 100.0) * 100.0)


def compute_node_rating(
    metrics: NodeMetrics,
    *,
    weights: RatingWeights = RatingWeights(),
    min_samples: int = 10,
) -> RatingResult:
    """Рассчитывает объяснимый рейтинг 0-100 без штрафа за пробелы наблюдения."""
    if metrics.sample_count < min_samples or metrics.uptime_pct is None:
        return RatingResult(
            status="insufficient_data",
            score=None,
            breakdown={"uptime": None, "stability": None, "latency": None, "speed": None},
            explanation=[
                f"Недостаточно данных: {metrics.sample_count} наблюдений (минимум {min_samples})."
            ],
        )

    up_score = _clamp(metrics.uptime_pct)
    stab_score = _score_stability(metrics.median_ms, metrics.p95_ms, metrics.error_rate_pct)
    lat_score = _score_latency(metrics.median_ms) if (metrics.median_ms is not None and metrics.median_ms > 0) else None
    spd_score = _score_speed(metrics.speed_mbit) if (metrics.speed_mbit is not None and metrics.speed_mbit >= 0) else None

    components: List[Tuple[str, float, float]] = [("uptime", up_score, max(0.0, weights.uptime))]
    explanation: List[str] = [f"Доступность по известному времени: {metrics.uptime_pct:.2f}% (оценка {up_score:.1f})"]

    if stab_score is not None:
        components.append(("stability", stab_score, max(0.0, weights.stability)))
        explanation.append(f"Стабильность: {stab_score:.1f}/100")
    if lat_score is not None:
        components.append(("latency", lat_score, max(0.0, weights.latency)))
        explanation.append(f"Медианная задержка {metrics.median_ms:.0f} мс (оценка {lat_score:.1f})")
    if spd_score is not None:
        components.append(("speed", spd_score, max(0.0, weights.speed)))
        explanation.append(f"Скорость {metrics.speed_mbit:.1f} Мбит/с (оценка {spd_score:.1f})")
    else:
        explanation.append("Нет замера скорости: вес перераспределён между доступными метриками")

    if metrics.coverage_pct is not None and metrics.coverage_pct < 100.0:
        explanation.append(f"Покрытие наблюдением: {metrics.coverage_pct:.1f}% (пробелы не штрафуют рейтинг)")

    total_w = sum(w for _, _, w in components)
    if total_w <= 0.0:
        return RatingResult(
            status="insufficient_data",
            score=None,
            breakdown={"uptime": None, "stability": None, "latency": None, "speed": None},
            explanation=["Сумма весов равна нулю."],
        )

    weighted_sum = sum(sc * (w / total_w) for _, sc, w in components)
    return RatingResult(
        status="ok",
        score=round(_clamp(weighted_sum), 1),
        breakdown={
            "uptime": round(up_score, 1),
            "stability": round(stab_score, 1) if stab_score is not None else None,
            "latency": round(lat_score, 1) if lat_score is not None else None,
            "speed": round(spd_score, 1) if spd_score is not None else None,
        },
        explanation=explanation,
    )


@dataclass(frozen=True)
class DegradationResult:
    status: str  # "ok" | "degraded" | "insufficient_data" | "target_mismatch"
    degraded: bool
    reasons: List[str]


def detect_degradation(
    baseline: NodeMetrics,
    current: NodeMetrics,
    *,
    min_samples: int = 10,
    latency_ratio_threshold: float = 1.5,
    latency_abs_delta_ms: float = 40.0,
    uptime_drop_pp: float = 5.0,
) -> DegradationResult:
    """Сравнивает текущее окно с собственной базой ноды на той же цели."""
    if baseline.target and current.target and baseline.target != current.target:
        return DegradationResult("target_mismatch", False, ["Разные контрольные цели"])
    if baseline.sample_count < min_samples or current.sample_count < min_samples:
        return DegradationResult("insufficient_data", False, ["Недостаточно образцов для сравнения с базой"])

    reasons: List[str] = []
    if (
        baseline.median_ms is not None
        and current.median_ms is not None
        and baseline.median_ms > 0
        and current.median_ms >= baseline.median_ms * latency_ratio_threshold
        and (current.median_ms - baseline.median_ms) >= latency_abs_delta_ms
    ):
        reasons.append(
            f"Рост медианной задержки: {baseline.median_ms:.0f} -> {current.median_ms:.0f} мс"
        )

    if (
        baseline.uptime_pct is not None
        and current.uptime_pct is not None
        and (baseline.uptime_pct - current.uptime_pct) >= uptime_drop_pp
    ):
        reasons.append(
            f"Падение доступности: {baseline.uptime_pct:.1f}% -> {current.uptime_pct:.1f}%"
        )

    if reasons:
        return DegradationResult("degraded", True, reasons)
    return DegradationResult("ok", False, ["Показатели в пределах собственной базы"])
