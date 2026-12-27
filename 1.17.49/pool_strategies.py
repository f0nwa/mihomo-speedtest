#!/usr/bin/env python3
"""Четыре стратегии отбора для «⚡ Быстрого пула» и их сравнение без публикации.

Стратегии (ТЗ, решение 11):
- `speed`: исходная стратегия по скорости (по умолчанию, даёт прежний результат);
- `stability_threshold`: порог доступности (по умолчанию >= 95%), затем скорость;
- `balanced`: сбалансированный рейтинг 0-100 (веса 40/25/20/15);
- `custom_weights`: пользовательские веса `RatingWeights`.

Неполная оценка (`insufficient_data`) никогда не считается нулём и не
вытесняет подтверждённые ноды; при малом пуле или отсутствии истории
оставшиеся слоты безопасно добираются по скорости.
"""

from dataclasses import dataclass
import os
from typing import Dict, List, Optional, Sequence

from monitoring.quality import NodeMetrics, RatingWeights, compute_node_rating


STRATEGIES = ("speed", "stability_threshold", "balanced", "custom_weights")
DEFAULT_STRATEGY = "speed"


def load_selected_strategy(env_path: str) -> str:
    """Читает MONITORING_POOL_STRATEGY из monitoring.env (по умолчанию `speed`)."""
    val = DEFAULT_STRATEGY
    try:
        with open(env_path, "r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                s = line.strip()
                if s.startswith("MONITORING_POOL_STRATEGY="):
                    cand = s.split("=", 1)[1].strip().strip("'\"")
                    if cand in STRATEGIES:
                        val = cand
    except OSError:
        pass
    return val


@dataclass(frozen=True)
class PoolCandidate:
    name: str
    provider: str
    kind: str  # "subscription" | "wg"
    speed_mbit: float
    metrics: Optional[NodeMetrics] = None
    excluded: bool = False
    priority: int = 0


@dataclass(frozen=True)
class StrategyResult:
    strategy: str
    winners: List[str]
    wg_count: int
    providers_used: List[str]
    fallback_used: bool
    notes: List[str]


def select_fast_pool(
    candidates: Sequence[PoolCandidate],
    *,
    top_n: int = 15,
    min_speed_mbit: float = 0.0,
    strategy: str = "speed",
    min_uptime_pct: float = 95.0,
    min_samples: int = 10,
    custom_weights: Optional[RatingWeights] = None,
) -> StrategyResult:
    """Выбирает до `top_n` нод по заданной стратегии без изменения файлов пула."""
    if strategy not in STRATEGIES:
        raise ValueError(f"Неизвестная стратегия отбора: {strategy!r}")

    eligible = [
        c for c in candidates
        if not c.excluded and c.speed_mbit >= min_speed_mbit
    ]
    notes: List[str] = []
    fallback_used = False

    def _by_speed_key(c: PoolCandidate):
        return (-c.speed_mbit, -c.priority, c.name)

    if strategy == "speed":
        ordered = sorted(eligible, key=_by_speed_key)
        picked = ordered[:top_n]
    elif strategy == "stability_threshold":
        verified_stable: List[PoolCandidate] = []
        rest: List[PoolCandidate] = []
        for c in eligible:
            if (
                c.metrics is not None
                and c.metrics.sample_count >= min_samples
                and c.metrics.uptime_pct is not None
                and c.metrics.uptime_pct >= min_uptime_pct
            ):
                verified_stable.append(c)
            else:
                rest.append(c)
        verified_stable.sort(key=_by_speed_key)
        picked = verified_stable[:top_n]
        if len(picked) < top_n and rest:
            fallback_used = True
            notes.append(
                f"Подтверждённых нод >= {min_uptime_pct}%: {len(picked)} из {top_n}; "
                "остаток добран по скорости"
            )
            rest.sort(key=_by_speed_key)
            picked.extend(rest[: top_n - len(picked)])
    else:
        weights = custom_weights if (strategy == "custom_weights" and custom_weights is not None) else RatingWeights()
        rated: List[tuple] = []
        unrated: List[PoolCandidate] = []
        for c in eligible:
            if c.metrics is None:
                unrated.append(c)
                continue
            r = compute_node_rating(c.metrics, weights=weights, min_samples=min_samples)
            if r.status == "ok" and r.score is not None:
                rated.append((r.score, c))
            else:
                unrated.append(c)
        rated.sort(key=lambda item: (-item[0], -item[1].priority, -item[1].speed_mbit, item[1].name))
        picked = [item[1] for item in rated[:top_n]]
        if len(picked) < top_n and unrated:
            fallback_used = True
            notes.append(
                f"Нод с достаточной историей: {len(picked)} из {top_n}; "
                "остаток добран по скорости"
            )
            unrated.sort(key=_by_speed_key)
            picked.extend(unrated[: top_n - len(picked)])

    winners = [c.name for c in picked]
    wg_count = sum(1 for c in picked if c.kind == "wg")
    providers_used = sorted({c.provider for c in picked})
    return StrategyResult(
        strategy=strategy,
        winners=winners,
        wg_count=wg_count,
        providers_used=providers_used,
        fallback_used=fallback_used,
        notes=notes,
    )


def compare_four_strategies(
    candidates: Sequence[PoolCandidate],
    *,
    top_n: int = 15,
    min_speed_mbit: float = 0.0,
    min_uptime_pct: float = 95.0,
    min_samples: int = 10,
    custom_weights: Optional[RatingWeights] = None,
) -> Dict[str, StrategyResult]:
    """Сравнивает все 4 стратегии на одном сохранённом прогоне без публикации."""
    return {
        st: select_fast_pool(
            candidates,
            top_n=top_n,
            min_speed_mbit=min_speed_mbit,
            strategy=st,
            min_uptime_pct=min_uptime_pct,
            min_samples=min_samples,
            custom_weights=custom_weights,
        )
        for st in STRATEGIES
    }
