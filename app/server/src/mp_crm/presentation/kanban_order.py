"""Deterministic bounded kanban ordering; DB persistence is a separate adapter."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

from mp_crm.records.errors import fail_conflict, fail_value

if TYPE_CHECKING:
    from uuid import UUID


RANK_STEP = 1_000_000
MAX_ORDERED_RECORDS = 5000


@dataclass(frozen=True, slots=True)
class Placement:
    kind: str = "end"
    record_id: UUID | None = None


def plan_move(
    order: tuple[UUID, ...], moved: UUID, placement: Placement
) -> tuple[UUID, ...]:
    if len(order) > MAX_ORDERED_RECORDS or len(set(order)) != len(order):
        fail_value("Kanban column exceeds the bounded ordering contract")
    if placement.kind not in {"start", "end", "before", "after"}:
        fail_value("Unknown kanban placement")
    relative = placement.kind in {"before", "after"}
    if relative != (placement.record_id is not None) or placement.record_id == moved:
        fail_value("Invalid kanban anchor")
    result = [item for item in order if item != moved]
    if placement.kind == "start":
        index = 0
    elif placement.kind == "end":
        index = len(result)
    else:
        if placement.record_id is None:
            fail_value("A relative kanban placement requires an anchor")
        if placement.record_id not in result:
            fail_conflict("Kanban anchor changed or is no longer in the target column")
        index = result.index(placement.record_id) + (placement.kind == "after")
    result.insert(index, moved)
    if len(result) > MAX_ORDERED_RECORDS:
        fail_value("Kanban column exceeds the bounded ordering contract")
    return tuple(result)
