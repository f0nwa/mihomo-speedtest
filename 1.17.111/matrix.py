#!/usr/bin/env python3
"""Разрешение цепочек Selector, ограниченный подбор альтернатив и матрица совместимости.

Инварианты:
- переключение допустимо только для собственного `Selector` (не shared, не
  URLTest/Fallback/LoadBalance);
- матрица проверяет все адреса группы в пределах лимита кандидатов и времени;
- непроверенные ячейки остаются `unknown` (никогда не `ok`);
- первыми ранжируются кандидаты, прошедшие все адреса группы (`full_ok`),
  затем частичный успех (`partial`), отдельно считаются неизвестные ячейки.
"""

from dataclasses import dataclass
import time
from typing import Callable, Dict, Iterable, List, Optional, Sequence, Set, Tuple


UNSUPPORTED_GROUP_TYPES = {"URLTest", "Fallback", "LoadBalance", "Relay", "Direct", "Reject"}
DEFAULT_SHARED_GROUPS = frozenset({
    "PROXY",
    "GLOBAL",
    "🚀 Авто по пингу",
    "🛡️Fallback-Stable",
    "⚡ Быстрый пул",
})


@dataclass(frozen=True)
class ChainResolution:
    group: str
    is_own_selector: bool
    eligible: bool
    reason: str
    current_now: str
    leaf_node: str
    chain: Tuple[str, ...]
    allowed_candidates: Tuple[str, ...]


def resolve_selector_chain(
    proxies_map: Dict[str, Dict[str, object]],
    group_name: str,
    *,
    shared_groups: Iterable[str] = DEFAULT_SHARED_GROUPS,
    allow_direct: bool = False,
    allow_reject: bool = False,
) -> ChainResolution:
    """Разрешает цепочку от группы до конечного выхода и проверяет допустимость смены."""
    shared_set: Set[str] = set(shared_groups)
    entry = proxies_map.get(group_name)
    if not isinstance(entry, dict):
        return ChainResolution(
            group=group_name,
            is_own_selector=False,
            eligible=False,
            reason="group_not_found",
            current_now="",
            leaf_node="",
            chain=(),
            allowed_candidates=(),
        )

    gtype = str(entry.get("type") or "")
    now = str(entry.get("now") or "")
    all_raw = entry.get("all") if isinstance(entry.get("all"), list) else []

    # Строим полную цепочку до листа с защитой от циклов
    chain: List[str] = [group_name]
    visited: Set[str] = {group_name}
    cur = now
    while cur and cur not in visited:
        chain.append(cur)
        visited.add(cur)
        nxt_obj = proxies_map.get(cur)
        if not isinstance(nxt_obj, dict):
            break
        nxt_now = str(nxt_obj.get("now") or "")
        if not nxt_now:
            break
        cur = nxt_now
    leaf = chain[-1] if len(chain) > 1 else ""

    if gtype != "Selector":
        return ChainResolution(
            group=group_name,
            is_own_selector=False,
            eligible=False,
            reason=f"unsupported_type:{gtype or 'unknown'}",
            current_now=now,
            leaf_node=leaf,
            chain=tuple(chain),
            allowed_candidates=(),
        )

    if group_name in shared_set:
        return ChainResolution(
            group=group_name,
            is_own_selector=False,
            eligible=False,
            reason="shared_selector",
            current_now=now,
            leaf_node=leaf,
            chain=tuple(chain),
            allowed_candidates=(),
        )

    candidates: List[str] = []
    for cand in all_raw:
        cname = str(cand)
        if not cname:
            continue
        if cname.upper() in ("REJECT", "REJECT-DROP") and not allow_reject:
            continue
        if cname.upper() == "DIRECT" and not allow_direct:
            continue
        candidates.append(cname)

    return ChainResolution(
        group=group_name,
        is_own_selector=True,
        eligible=True,
        reason="ok",
        current_now=now,
        leaf_node=leaf,
        chain=tuple(chain),
        allowed_candidates=tuple(candidates),
    )


def chain_changed(prev: ChainResolution, curr: ChainResolution) -> bool:
    """Возвращает True, если цепочка маршрута, текущий выбор или допустимость изменились."""
    return (
        prev.eligible != curr.eligible
        or prev.current_now != curr.current_now
        or prev.chain != curr.chain
    )


@dataclass(frozen=True)
class MatrixCell:
    url: str
    status: str  # "ok" | "fail" | "unknown"
    delay_ms: Optional[int] = None


@dataclass(frozen=True)
class MatrixRow:
    candidate: str
    cells: Tuple[MatrixCell, ...]
    status: str  # "full_ok" | "partial" | "fail" | "unknown"
    ok_count: int
    fail_count: int
    unknown_count: int
    avg_delay_ms: Optional[float]


@dataclass(frozen=True)
class MatrixResult:
    group: str
    urls: Tuple[str, ...]
    rows: Tuple[MatrixRow, ...]
    checked_candidates: int
    total_candidates: int
    unknown_cells: int
    truncated_reason: Optional[str]
    elapsed_s: float


def build_compatibility_matrix(
    *,
    group_name: str,
    urls: Sequence[str],
    candidates: Sequence[str],
    probe_fn: Callable[[str, str], Tuple[str, Optional[int]]],
    max_candidates: int = 10,
    budget_s: float = 15.0,
    cancel_fn: Optional[Callable[[], bool]] = None,
    mono_fn: Callable[[], float] = time.monotonic,
) -> MatrixResult:
    """Строит ограниченную матрицу совместимости `кандидат × адреса группы`."""
    t_start = mono_fn()
    deadline = t_start + max(0.01, float(budget_s))
    url_list = tuple(str(u) for u in urls)
    cand_list = list(candidates)
    total_candidates = len(cand_list)
    limit = max(0, min(int(max_candidates), total_candidates))

    rows: List[MatrixRow] = []
    truncated_reason: Optional[str] = None
    checked_candidates = 0
    total_unknown_cells = 0

    for idx, cand in enumerate(cand_list):
        if idx >= limit:
            truncated_reason = "candidate_limit"
            break
        if cancel_fn is not None and cancel_fn():
            truncated_reason = "cancelled"
            break
        if mono_fn() >= deadline:
            truncated_reason = "time_budget"
            break

        cells: List[MatrixCell] = []
        ok_cnt = 0
        fail_cnt = 0
        unk_cnt = 0
        delay_sum = 0
        delay_cnt = 0

        for url in url_list:
            if cancel_fn is not None and cancel_fn():
                truncated_reason = "cancelled"
                cells.append(MatrixCell(url=url, status="unknown", delay_ms=None))
                unk_cnt += 1
                continue
            if mono_fn() >= deadline:
                truncated_reason = "time_budget"
                cells.append(MatrixCell(url=url, status="unknown", delay_ms=None))
                unk_cnt += 1
                continue

            raw_status, raw_delay = probe_fn(cand, url)
            st = raw_status if raw_status in ("ok", "fail", "unknown") else "unknown"
            d_ms = int(raw_delay) if (st == "ok" and raw_delay is not None and raw_delay > 0) else None
            cells.append(MatrixCell(url=url, status=st, delay_ms=d_ms))
            if st == "ok":
                ok_cnt += 1
                if d_ms is not None:
                    delay_sum += d_ms
                    delay_cnt += 1
            elif st == "fail":
                fail_cnt += 1
            else:
                unk_cnt += 1

        checked_candidates += 1
        total_unknown_cells += unk_cnt
        n_urls = len(url_list)
        if n_urls > 0 and ok_cnt == n_urls:
            row_status = "full_ok"
        elif ok_cnt > 0:
            row_status = "partial"
        elif fail_cnt > 0:
            row_status = "fail"
        else:
            row_status = "unknown"

        avg_d = (delay_sum / float(delay_cnt)) if delay_cnt > 0 else None
        rows.append(
            MatrixRow(
                candidate=cand,
                cells=tuple(cells),
                status=row_status,
                ok_count=ok_cnt,
                fail_count=fail_cnt,
                unknown_count=unk_cnt,
                avg_delay_ms=avg_d,
            )
        )
        if truncated_reason in ("cancelled", "time_budget"):
            break

    # Ранжирование: full_ok -> partial -> unknown -> fail
    order_rank = {"full_ok": 0, "partial": 1, "unknown": 2, "fail": 3}
    rows.sort(
        key=lambda r: (
            order_rank[r.status],
            -r.ok_count,
            r.avg_delay_ms if r.avg_delay_ms is not None else 999999.0,
            r.candidate,
        )
    )

    return MatrixResult(
        group=group_name,
        urls=url_list,
        rows=tuple(rows),
        checked_candidates=checked_candidates,
        total_candidates=total_candidates,
        unknown_cells=total_unknown_cells,
        truncated_reason=truncated_reason,
        elapsed_s=round(max(0.0, mono_fn() - t_start), 3),
    )
